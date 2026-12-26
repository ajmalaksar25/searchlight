import { randomUUID } from "node:crypto";
import http from "node:http";
import { URL } from "node:url";
import fs from "node:fs";
import type { auth } from "@googleapis/searchconsole";
import { CONFIG_DIR, TOKEN_PATH, env, writeJson } from "./config.js";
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
  if (analyticsEnabled()) s.push(ANALYTICS_SCOPE);
  if (setupEnabled()) s.push(...SETUP_SCOPES);
  return s;
}

export function hasToken(): boolean {
  return fs.existsSync(TOKEN_PATH);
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
}

/**
 * Read the bundled Tier-1 client shipped with the package (gitignored in source,
 * included in the npm tarball). Lives at the package root, one level above dist/.
 */
function readBundledClientFile(): ClientCreds | null {
  try {
    const raw = JSON.parse(
      fs.readFileSync(new URL("../bundled-client.json", import.meta.url), "utf8")
    );
    const block = raw.installed || raw.web || raw;
    if (block?.client_id && block?.client_secret) {
      return { clientId: block.client_id, clientSecret: block.client_secret };
    }
  } catch {
    /* no bundled client present */
  }
  return null;
}

/**
 * Resolve the OAuth client credentials (Tier 0 bring-your-own, Tier 1 bundled).
 * Precedence (see SPEC §5.5/§5.6):
 *   1. SEARCHLIGHT_OAUTH_CLIENT_ID + SEARCHLIGHT_OAUTH_CLIENT_SECRET
 *   2. SEARCHLIGHT_OAUTH_CREDENTIALS = path to client_secret.json (installed|web block)
 *   3. bundled Tier-1 client: SEARCHLIGHT_BUNDLED_CLIENT_ID/SECRET, then bundled-client.json
 */
function loadClientCredentials(): ClientCreds {
  const id = env("OAUTH_CLIENT_ID");
  const secret = env("OAUTH_CLIENT_SECRET");
  if (id && secret) return { clientId: id, clientSecret: secret };

  const credPath = env("OAUTH_CREDENTIALS");
  if (credPath && fs.existsSync(credPath)) {
    const raw = JSON.parse(fs.readFileSync(credPath, "utf8"));
    const block = raw.installed || raw.web || raw;
    if (block?.client_id && block?.client_secret) {
      return { clientId: block.client_id, clientSecret: block.client_secret };
    }
  }

  const bundledId = env("BUNDLED_CLIENT_ID");
  const bundledSecret = env("BUNDLED_CLIENT_SECRET");
  if (bundledId && bundledSecret) return { clientId: bundledId, clientSecret: bundledSecret };

  const bundledFile = readBundledClientFile();
  if (bundledFile) return bundledFile;

  throw new Error(
    "Missing OAuth client credentials. Set SEARCHLIGHT_OAUTH_CLIENT_ID and SEARCHLIGHT_OAUTH_CLIENT_SECRET, " +
      "or set SEARCHLIGHT_OAUTH_CREDENTIALS to the path of the client_secret JSON downloaded from Google Cloud."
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

/** Google's client, loaded on first use: every agent session keeps a copy of this server, and most never call Google. */
const loadOAuth2 = async (): Promise<OAuth2> => (await import("@googleapis/searchconsole")).auth.OAuth2;

function newOAuthClient(OAuth2: OAuth2, redirectUri?: string): OAuth2Client {
  const { clientId, clientSecret } = loadClientCredentials();
  return new OAuth2(clientId, clientSecret, redirectUri);
}

function saveToken(tokens: Credentials): void {
  let existing: Credentials = {};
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
  if (!hasToken()) {
    throw new Error(
      "Not authenticated. Run `searchlight login`, or ask me to log you in (the auth_login tool)."
    );
  }
  const OAuth2 = await loadOAuth2();
  const token = fs.readFileSync(TOKEN_PATH, "utf8");
  if (cached?.token === token) return cached.client;
  const client = newOAuthClient(OAuth2);
  client.setCredentials(JSON.parse(token) as Credentials);
  client.on("tokens", (t) => saveToken(t));
  cached = { token, client };
  return client;
}

export interface LoginResult {
  ok: true;
  tokenPath: string;
  scope: string;
  refreshToken: boolean;
  warning?: string;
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

  const authUrl = client.generateAuthUrl({
    access_type: "offline",
    prompt: "consent",
    scope: scopes(),
    state,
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
      res.end(
        code && !err
          ? "<h2>Searchlight connected &#10003;</h2><p>You can close this tab.</p>"
          : `<h2>Authorization failed: ${err ?? "no code"}</h2><p>You can close this tab.</p>`
      );
    });
  });

  const done = codePromise.then((code) => finishLogin(client, code)).finally(() => {
    pending = null;
    server.close();
    server.closeAllConnections();
  });
  done.catch(() => {}); // whoever awaits `done` still sees the error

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

async function finishLogin(client: OAuth2Client, code: string): Promise<LoginResult> {
  const { tokens } = await client.getToken(code);
  saveToken(tokens);

  const warning = tokens.refresh_token
    ? undefined
    : "Google did not return a refresh token. Remove this app's access at " +
      "https://myaccount.google.com/permissions and log in again.";
  if (warning) console.error("\nWarning: " + warning);
  const granted = tokens.scope?.split(/\s+/) ?? scopes(); // the user may untick some on the consent screen
  console.error(`\n✓ Authenticated. Token stored at ${TOKEN_PATH}`);
  console.error(`  Scopes granted (${granted.length}): ${granted.map((s) => s.split("/auth/")[1] ?? s).join(", ")}`);

  return {
    ok: true,
    tokenPath: TOKEN_PATH,
    scope: granted.join(" "),
    refreshToken: Boolean(tokens.refresh_token),
    warning,
  };
}

/** Sign in and wait for the user to finish (the CLI `login` command). */
export async function login(): Promise<LoginResult> {
  return (await startLogin()).done;
}

export function logout(): void {
  if (fs.existsSync(TOKEN_PATH)) fs.rmSync(TOKEN_PATH);
}

export type SetupState =
  | "needs_oauth_client"
  | "needs_login"
  | "needs_pagespeed_key"
  | "ready";

/** Where the user is in onboarding, plus a one-line next step. */
export function setupState(): { state: SetupState; nextStep: string } {
  if (!clientAvailable()) {
    return {
      state: "needs_oauth_client",
      nextStep:
        "Set SEARCHLIGHT_OAUTH_CLIENT_ID and SEARCHLIGHT_OAUTH_CLIENT_SECRET (or SEARCHLIGHT_OAUTH_CREDENTIALS). " +
        "Run `searchlight setup` for a guided walkthrough.",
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
      state: "needs_pagespeed_key",
      nextStep:
        "Optional: set SEARCHLIGHT_PAGESPEED_API_KEY to enable page-speed / Core Web Vitals tools.",
    };
  }
  return { state: "ready", nextStep: "All set." };
}

export { TOKEN_PATH, CONFIG_DIR };
