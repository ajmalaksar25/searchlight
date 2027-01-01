import { createHash, randomUUID } from "node:crypto";
import http from "node:http";
import { URL } from "node:url";
import fs from "node:fs";
import type { auth } from "@googleapis/searchconsole";
import { CLIENT_PATH, CONFIG_DIR, TOKEN_PATH, env, writeJson } from "./config.js";
import { pagespeedApiKey } from "./keys.js";

/**
 * OAuth types are derived from the `@googleapis` packages rather than imported from
 * `google-auth-library`. Installing google-auth-library separately pulls a
 * second copy whose private fields differ from the one they bundle,
 * which breaks assignment into `searchconsole({ auth })`.
 */
type OAuth2 = typeof auth.OAuth2;
export type OAuth2Client = InstanceType<OAuth2>;
export type Credentials = Parameters<OAuth2Client["setCredentials"]>[0];
type AuthUrlOptions = NonNullable<Parameters<OAuth2Client["generateAuthUrl"]>[0]>;

const READONLY_SCOPE = "https://www.googleapis.com/auth/webmasters.readonly";
const WRITE_SCOPE = "https://www.googleapis.com/auth/webmasters";
const ANALYTICS_SCOPE = "https://www.googleapis.com/auth/analytics.readonly";

/** Setup/provisioning mode — registers the tools that create GA4/GTM/verification. */
export function setupEnabled(): boolean {
  return /^(1|true|yes|on)$/i.test(env("ENABLE_SETUP") || "");
}

/**
 * Search Console write tools (sitemap submit/delete, sites.add). Setup mode
 * implies write: provisioning inherently changes things and already requests the
 * full `webmasters` scope, so `--setup` alone must be enough to complete setup —
 * a user shouldn't have to also know to pass `--write`. See SPEC §23.
 */
export function writeEnabled(): boolean {
  return setupEnabled() || /^(1|true|yes|on)$/i.test(env("ENABLE_WRITE") || "");
}

/** Analytics is included by default (one login = GSC + GA). Opt out with SEARCHLIGHT_DISABLE_ANALYTICS. */
function analyticsEnabled(): boolean {
  return !/^(1|true|yes|on)$/i.test(env("DISABLE_ANALYTICS") || "");
}

// Tier-2 setup scopes (only requested when SEARCHLIGHT_ENABLE_SETUP is on). GA4 is
// installed via the direct gtag snippet, so no Tag Manager scopes are requested.
const SETUP_SCOPES = [
  "https://www.googleapis.com/auth/siteverification",
  "https://www.googleapis.com/auth/analytics.edit",
];

export function scopes(): string[] {
  // writeEnabled() already accounts for setup mode (sites.add, sitemap submit).
  const s = [writeEnabled() ? WRITE_SCOPE : READONLY_SCOPE];
  // Google has reviewed Searchlight's own client for Search Console only. Asking it for more shows every user an
  // "unverified app" warning, so Analytics and setup mode need the user's own client.
  if (usesSharedClient()) return s;
  if (analyticsEnabled()) s.push(ANALYTICS_SCOPE);
  if (setupEnabled()) s.push(...SETUP_SCOPES);
  return s;
}

/** The stored token, or null when there is none or it belongs to another client: Google refuses to renew that one. */
function readToken(): string | null {
  try {
    const raw = fs.readFileSync(TOKEN_PATH, "utf8");
    const madeWith = (JSON.parse(raw) as StoredToken).client_id;
    const { clientId, shared } = loadClientCredentials();
    // Tokens from before 0.3 don't say which client they are from. It was never the shared one.
    return (madeWith ? madeWith === clientId : !shared) ? raw : null;
  } catch {
    return null;
  }
}

export function hasToken(): boolean {
  return readToken() !== null;
}

// Search Console grants no profile scope. Separate sign-ins without saving identifying details.
export function accountKey(): string {
  const raw = readToken();
  if (!raw) return "anonymous";
  const token = JSON.parse(raw) as StoredToken;
  return createHash("sha256").update(token.refresh_token || token.access_token || raw).digest("hex").slice(0, 24);
}

/** Scopes actually granted in the stored token (its space-separated `scope` field). */
export function grantedScopes(): string[] {
  try {
    const t = JSON.parse(fs.readFileSync(TOKEN_PATH, "utf8"));
    return typeof t.scope === "string" ? t.scope.split(/\s+/).filter(Boolean) : [];
  } catch {
    return [];
  }
}

export function pageSpeedKeySet(): boolean {
  return Boolean(pagespeedApiKey());
}

interface ClientCreds {
  clientId: string;
  clientSecret: string;
  /** Searchlight's own client, the same for everyone. Google does not treat a desktop app's client secret as a secret. */
  shared?: boolean;
}

type StoredToken = Credentials & { client_id?: string };

/** Read a client file as Google Cloud lets you download it, or null when it is missing or something else. */
function readClientFile(file: string | URL): ClientCreds | null {
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    const block = raw.installed || raw.web || raw;
    if (block?.client_id && block?.client_secret) {
      return { clientId: block.client_id, clientSecret: block.client_secret };
    }
  } catch {
    /* absent or not JSON */
  }
  return null;
}

/** Keep the user's downloaded client, so neither later sign-ins nor the MCP client's config need its path. */
export function saveClientFile(file: string): void {
  const creds = readClientFile(file);
  if (!creds) {
    throw new Error(
      `${file} is not a Google sign-in client. Download the JSON of an OAuth client of type "Desktop app" from ` +
        "https://console.cloud.google.com/auth/clients and pass its path."
    );
  }
  writeJson(CLIENT_PATH, { installed: { client_id: creds.clientId, client_secret: creds.clientSecret } }, 0o600);
}

/**
 * Resolve the OAuth client credentials (Tier 0 bring-your-own, Tier 1 shared).
 * Precedence (see SPEC §5.5/§5.6):
 *   1. SEARCHLIGHT_OAUTH_CLIENT_ID + SEARCHLIGHT_OAUTH_CLIENT_SECRET
 *   2. SEARCHLIGHT_OAUTH_CREDENTIALS = path to client_secret.json (installed|web block)
 *   3. the client saved by `searchlight login <client_secret.json>`
 *   4. Searchlight's shared client: SEARCHLIGHT_BUNDLED_CLIENT_ID/SECRET, then bundled-client.json, which the
 *      release workflow adds to the npm package and to searchlight.mcpb
 */
function loadClientCredentials(): ClientCreds {
  const id = env("OAUTH_CLIENT_ID");
  const secret = env("OAUTH_CLIENT_SECRET");
  if (id && secret) return { clientId: id, clientSecret: secret };

  const credPath = env("OAUTH_CREDENTIALS");
  const own = (credPath && readClientFile(credPath)) || readClientFile(CLIENT_PATH);
  if (own) return own;

  const bundledId = env("BUNDLED_CLIENT_ID");
  const bundledSecret = env("BUNDLED_CLIENT_SECRET");
  if (bundledId && bundledSecret) return { clientId: bundledId, clientSecret: bundledSecret, shared: true };

  const bundledFile = readClientFile(new URL("../bundled-client.json", import.meta.url)); // package root
  if (bundledFile) return { ...bundledFile, shared: true };

  throw new Error(
    "Signing in needs your own Google sign-in client, once (about 5 minutes, free).\n" + CLIENT_STEPS + "\n" + NO_SIGN_IN
  );
}

/** True if a client config is available without throwing (drives setupState). */
export function clientAvailable(): boolean {
  try {
    loadClientCredentials();
    return true;
  } catch {
    return false;
  }
}

/** True when signing in goes through Searchlight's own client instead of one the user made. */
export function usesSharedClient(): boolean {
  try {
    return loadClientCredentials().shared === true;
  } catch {
    return false;
  }
}

/** Google's client, loaded on first use: every agent session keeps a copy of this server, and most never call Google. */
const loadOAuth2 = async (): Promise<OAuth2> => (await import("@googleapis/searchconsole")).auth.OAuth2;

function newOAuthClient(OAuth2: OAuth2, redirectUri?: string): OAuth2Client {
  const { clientId, clientSecret } = loadClientCredentials();
  return new OAuth2(clientId, clientSecret, redirectUri);
}

function saveToken(tokens: StoredToken): void {
  let existing: StoredToken = {};
  if (fs.existsSync(TOKEN_PATH)) {
    try {
      existing = JSON.parse(fs.readFileSync(TOKEN_PATH, "utf8"));
    } catch {
      /* corrupt file, overwrite */
    }
  }
  // Refresh responses often omit refresh_token; keep the original.
  writeJson(TOKEN_PATH, { ...existing, ...tokens }, 0o600);
}

let cached: { token: string; client: OAuth2Client } | null = null;

/**
 * Returns an authorized OAuth2 client that auto-refreshes and persists tokens.
 * Reused until token.json changes, so a new sign-in (here or in another copy) takes effect at once.
 */
export async function getAuthClient(): Promise<OAuth2Client> {
  const token = readToken();
  if (token === null) {
    throw new Error(
      `Not signed in to Google. Run \`searchlight login\`, or ask me to log you in (the auth_login tool). ${NO_SIGN_IN}`
    );
  }
  const OAuth2 = await loadOAuth2();
  if (cached?.token === token) return cached.client;
  const client = newOAuthClient(OAuth2);
  client.setCredentials(JSON.parse(token) as Credentials);
  client.on("tokens", (t) => {
    if (readToken() === token) saveToken(t);
  });
  cached = { token, client };
  return client;
}

export interface LoginResult {
  ok: true;
  tokenPath: string;
  scope: string;
  refreshToken: boolean;
  warning?: string;
  note?: string;
}

export interface PendingLogin {
  authUrl: string;
  browserOpened: boolean;
  /** Settles when the user finishes (or declines) in the browser. */
  done: Promise<LoginResult>;
  /** The local callback server; unref() it when the wait must not keep the process alive. */
  server: http.Server;
}

let pending: Promise<PendingLogin> | null = null;

const PRIVACY_URL = "https://searchlight.ajmalaksar.com/privacy";
/** Shown before the sign-in; Google asks for a clear privacy notice inside the app. */
export const PRIVACY_NOTICE =
  "Google sends your data straight to this computer. Searchlight's makers never receive it. " +
  `The AI app you use reads the results you ask for. Privacy policy: ${PRIVACY_URL}`;

/** The page Google sends the browser back to. */
function callbackPage(error?: string): string {
  const [title, text] = error
    ? ["Searchlight is not connected", `Google answered: ${error.replace(/[^\w .-]/g, "")}. Go back to your AI app to try again.`]
    : ["Searchlight is connected", "You can close this tab and go back to your AI app."];
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${title}</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#ffcf24;color:#16140f;text-wrap:pretty;font:18px/1.55 system-ui,sans-serif}
main{max-width:33rem;padding:2rem}h1{font-size:2.5rem;line-height:1.1;margin:0 0 1rem;text-wrap:balance}h2{font-size:1.125rem;margin:2.5rem 0 .25rem}p{margin:0 0 .75rem}a{color:inherit}</style>
<main><h1>${title}</h1><p>${text}</p>
<h2>Your data</h2><p>Google sends it straight to this computer. Searchlight's makers never receive it. The AI app you use reads the results you ask for.</p>
<p><a href="${PRIVACY_URL}">Read the privacy policy</a> or <a href="https://myaccount.google.com/connections">remove access</a> at any time.</p></main></html>`;
}

/**
 * Start a browser sign-in using a localhost loopback redirect, or join the one
 * already waiting. Logs go to stderr only (stdout is the MCP channel).
 */
export function startLogin(): Promise<PendingLogin> {
  pending ??= beginLogin().catch((e) => {
    pending = null;
    throw e;
  });
  return pending;
}

async function beginLogin(): Promise<PendingLogin> {
  loadClientCredentials(); // fail before opening a port
  const OAuth2 = await loadOAuth2();
  const server = http.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  const redirectUri = `http://127.0.0.1:${port}/callback`;
  const client = newOAuthClient(OAuth2, redirectUri);
  const state = randomUUID(); // only our own sign-in may complete this callback
  // PKCE: a code caught on its way back is worthless without this sign-in's verifier, which never leaves this process.
  const { codeVerifier, codeChallenge } = await client.generateCodeVerifierAsync();

  const authUrl = client.generateAuthUrl({
    access_type: "offline",
    prompt: "consent",
    scope: scopes(),
    state,
    code_challenge: codeChallenge,
    code_challenge_method: "S256" as AuthUrlOptions["code_challenge_method"],
  });

  const codePromise = new Promise<string>((resolve, reject) => {
    server.on("request", (req, res) => {
      const u = new URL(req.url ?? "/", redirectUri);
      if (u.pathname !== "/callback" || u.searchParams.get("state") !== state) {
        res.statusCode = 404;
        res.end();
        return;
      }
      const code = u.searchParams.get("code");
      const err = u.searchParams.get("error");
      // Settle once the page is delivered, because settling closes the server.
      res.on("close", () => (code && !err ? resolve(code) : reject(new Error(err ?? "No authorization code returned"))));
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end(callbackPage(code && !err ? undefined : (err ?? "no code")));
    });
  });

  const done = codePromise.then((code) => finishLogin(client, code, codeVerifier)).finally(() => {
    pending = null;
    server.close();
    server.closeAllConnections();
  });
  done.catch(() => {}); // whoever awaits `done` still sees the error

  console.error("\n" + PRIVACY_NOTICE);
  console.error("\nOpening your browser for Google sign-in...");
  console.error("If it does not open, paste this URL into your browser:\n");
  console.error(authUrl + "\n");
  const { default: open } = await import("open");
  const browserOpened = await open(authUrl).then(
    () => true,
    () => false
  );
  return { authUrl, browserOpened, done, server };
}

async function finishLogin(client: OAuth2Client, code: string, codeVerifier: string): Promise<LoginResult> {
  const { tokens } = await client.getToken({ code, codeVerifier });
  // A new sign-in must not inherit the previous account's refresh token.
  writeJson(TOKEN_PATH, { ...tokens, client_id: client._clientId }, 0o600);
  // The sign-in works, so keep its client: the file named in Claude Desktop's settings may be deleted or moved.
  const file = env("OAUTH_CREDENTIALS");
  if (file && readClientFile(file) && !(env("OAUTH_CLIENT_ID") && env("OAUTH_CLIENT_SECRET"))) saveClientFile(file);

  const warning = tokens.refresh_token
    ? undefined
    : "Google did not return a refresh token. Remove this app's access at " +
      "https://myaccount.google.com/permissions and log in again.";
  if (warning) console.error("\nWarning: " + warning);
  const note = usesSharedClient() && (analyticsEnabled() || setupEnabled()) ? OWN_CLIENT_FOR_ANALYTICS : undefined;
  const granted = tokens.scope?.split(/\s+/) ?? scopes(); // the user may untick some on the consent screen
  console.error(`\n✓ Authenticated. Token stored at ${TOKEN_PATH}`);
  console.error(`  Scopes granted (${granted.length}): ${granted.map((s) => s.split("/auth/")[1] ?? s).join(", ")}`);

  return {
    ok: true,
    tokenPath: TOKEN_PATH,
    scope: granted.join(" "),
    refreshToken: Boolean(tokens.refresh_token),
    warning,
    note,
  };
}

/** Sign in and wait for the user to finish (the CLI `login` command). */
export async function login(): Promise<LoginResult> {
  return (await startLogin()).done;
}

export function logout(): void {
  if (fs.existsSync(TOKEN_PATH)) fs.rmSync(TOKEN_PATH);
}

/** What a new user does in Google Cloud. Personal mode has no weekly expiry, unlike an External app in testing. */
export const CLIENT_STEPS = [
  "1. Open https://console.cloud.google.com/auth/overview/personal in a new Google Cloud project, signed in with the",
  "   account that has your Search Console. Create the app in Personal mode, with a client of type Desktop app.",
  "2. Download the client's JSON file.",
  "3. In the same project, turn on the Google APIs:",
  "   https://console.cloud.google.com/flows/enableapi?apiid=searchconsole.googleapis.com,analyticsdata.googleapis.com,analyticsadmin.googleapis.com,siteverification.googleapis.com",
  "4. Run `searchlight login <path to that file>`, or give me the path (the auth_login tool). It is remembered.",
].join("\n");

/** Why a user with Search Console connected sees no Analytics. */
export const OWN_CLIENT_FOR_ANALYTICS =
  "This sign-in covers Search Console. Analytics, and setup mode, need your own Google sign-in client for now, once " +
  "(about 5 minutes, free):\n" + CLIENT_STEPS;

export const NO_SIGN_IN =
  "Without signing in you can already use crawl_site, site_audit, export_report, audit_page, keyword_ideas and google_updates.";

export type SetupState =
  | "needs_oauth_client"
  | "needs_login"
  | "ready";

/** Where the user is in onboarding, plus a one-line next step. */
export function setupState(): { state: SetupState; nextStep: string } {
  if (!clientAvailable()) {
    return {
      state: "needs_oauth_client",
      nextStep:
        `${NO_SIGN_IN} For Search Console and Analytics data, create a Google sign-in client once:\n${CLIENT_STEPS}`,
    };
  }
  if (!hasToken()) {
    return {
      state: "needs_login",
      nextStep: "Sign in: run `searchlight login`, or ask me to log you in (auth_login).",
    };
  }
  if (!pageSpeedKeySet()) {
    return {
      state: "ready",
      nextStep:
        "Ready. Optional: a free Google key adds page speed (run `searchlight pagespeed-key <key>`; page_speed has the steps).",
    };
  }
  return { state: "ready", nextStep: "All set." };
}

export { TOKEN_PATH, CONFIG_DIR };
