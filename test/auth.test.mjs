import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

// Real child processes are needed below, so keep spawn from before the stub.
const realSpawn = spawn;
const fake = createRequire(import.meta.url)("../test-support/fake-google.cjs");
const google = await import("@googleapis/searchconsole");
const auth = await import("../dist/auth.js");
const { gscClient } = await import("../dist/gsc.js");
const root = fileURLToPath(new URL("..", import.meta.url));

afterEach(() => fs.rmSync(fake.tokenPath, { force: true }));

/** Start a sign-in and return the URL it sent the browser to. */
async function beginLogin() {
  const log = console.error;
  const lines = [];
  console.error = (s) => lines.push(String(s));
  const done = auth.login();
  done.catch(() => {});
  try {
    for (;;) {
      const line = lines.find((l) => l.startsWith("https://accounts.google.com"));
      if (line) {
        const url = new URL(line.trim());
        return { done, url, state: url.searchParams.get("state"), callback: url.searchParams.get("redirect_uri") };
      }
      await new Promise((r) => setTimeout(r, 5));
    }
  } finally {
    console.error = log;
  }
}
const refused = (url) =>
  new Promise((resolve) => {
    const s = net.connect(Number(new URL(url).port), "127.0.0.1");
    s.on("error", () => resolve(true));
    s.on("connect", () => (s.destroy(), resolve(false)));
  });

test("sign-in ignores a callback it did not start", { timeout: 10000 }, async () => {
  const codes = [];
  google.auth.OAuth2.prototype.getToken = async ({ code, codeVerifier }) => (codes.push([code, codeVerifier]), { tokens: { access_token: "a", refresh_token: "r", scope: "s1" } });
  const { done, url, state, callback } = await beginLogin();
  assert.equal((await fetch(`${callback}?code=someone-elses`)).status, 404);
  const page = await (await fetch(`${callback}?code=mine&state=${state}`)).text();
  assert.match(page, /Searchlight is connected[\s\S]*searchlight\.ajmalaksar\.com\/privacy/, "the page links the privacy policy");
  const result = await done;
  assert.equal(codes.length, 1);
  const [code, verifier] = codes[0];
  assert.equal(code, "mine");
  assert.equal(createHash("sha256").update(verifier).digest("base64url"), url.searchParams.get("code_challenge"), "PKCE");
  assert.equal(result.scope, "s1", "reports what Google granted, not what was asked for");
});

test("the client file given at the first sign-in is remembered", () => {
  const keep = process.env.SEARCHLIGHT_OAUTH_CLIENT_ID;
  delete process.env.SEARCHLIGHT_OAUTH_CLIENT_ID;
  const file = `${fake.home}/client_secret_download.json`;
  const saved = `${fake.home}/client.json`;
  try {
    fs.writeFileSync(file, JSON.stringify({ installed: { client_id: "mine", client_secret: "s" } }));
    auth.saveClientFile(file);
    fs.rmSync(file); // people clean up their downloads
    assert.equal(auth.clientAvailable(), true);
    assert.equal(JSON.parse(fs.readFileSync(saved)).installed.client_id, "mine");
    if (process.platform !== "win32") assert.equal(fs.statSync(saved).mode & 0o777, 0o600);
    fs.writeFileSync(file, "{}");
    assert.throws(() => auth.saveClientFile(file), /Desktop app/);
    assert.equal(JSON.parse(fs.readFileSync(saved)).installed.client_id, "mine", "a wrong file replaces nothing");
  } finally {
    process.env.SEARCHLIGHT_OAUTH_CLIENT_ID = keep;
    fs.rmSync(saved, { force: true });
  }
});

test("a client file chosen in Claude Desktop is kept after the first sign-in", { timeout: 10000 }, async () => {
  const { SEARCHLIGHT_OAUTH_CLIENT_ID: id } = process.env;
  const file = `${fake.home}/chosen.json`;
  fs.writeFileSync(file, JSON.stringify({ installed: { client_id: "chosen", client_secret: "s" } }));
  delete process.env.SEARCHLIGHT_OAUTH_CLIENT_ID;
  process.env.SEARCHLIGHT_OAUTH_CREDENTIALS = file;
  try {
    google.auth.OAuth2.prototype.getToken = async () => ({ tokens: { access_token: "a", refresh_token: "r", scope: "s1" } });
    const { done, state, callback } = await beginLogin();
    await fetch(`${callback}?code=mine&state=${state}`);
    await done;
    fs.rmSync(file);
    assert.equal(auth.clientAvailable(), true);
  } finally {
    process.env.SEARCHLIGHT_OAUTH_CLIENT_ID = id;
    delete process.env.SEARCHLIGHT_OAUTH_CREDENTIALS;
    fs.rmSync(`${fake.home}/client.json`, { force: true });
  }
});

test("Searchlight's shared client asks for Search Console only, and its token is not used with another client", { timeout: 10000 }, async () => {
  const { SEARCHLIGHT_OAUTH_CLIENT_ID: id } = process.env;
  const names = () => auth.scopes().map((s) => s.split("/auth/")[1]);
  assert.deepEqual(names(), ["webmasters.readonly", "analytics.readonly"], "the user's own client also reads Analytics");
  delete process.env.SEARCHLIGHT_OAUTH_CLIENT_ID;
  process.env.SEARCHLIGHT_BUNDLED_CLIENT_ID = "shared";
  process.env.SEARCHLIGHT_BUNDLED_CLIENT_SECRET = "s";
  try {
    assert.deepEqual(names(), ["webmasters.readonly"]);
    process.env.SEARCHLIGHT_ENABLE_SETUP = "1";
    assert.deepEqual(names(), ["webmasters"]);
    delete process.env.SEARCHLIGHT_ENABLE_SETUP;

    fake.signIn(); // made before 0.3, so with the user's own client
    assert.equal(auth.hasToken(), false);
    google.auth.OAuth2.prototype.getToken = async () => ({ tokens: { access_token: "a", refresh_token: "r", scope: "s1" } });
    const { done, state, callback } = await beginLogin();
    await fetch(`${callback}?code=mine&state=${state}`);
    assert.match((await done).note, /Analytics/);
    assert.equal(auth.hasToken(), true);

    process.env.SEARCHLIGHT_OAUTH_CLIENT_ID = id; // the user's own client wins, and needs its own sign-in
    assert.equal(auth.usesSharedClient(), false);
    assert.equal(auth.hasToken(), false);
    await assert.rejects(auth.getAuthClient(), /Not signed in/);
  } finally {
    process.env.SEARCHLIGHT_OAUTH_CLIENT_ID = id;
    delete process.env.SEARCHLIGHT_ENABLE_SETUP;
    delete process.env.SEARCHLIGHT_BUNDLED_CLIENT_ID;
    delete process.env.SEARCHLIGHT_BUNDLED_CLIENT_SECRET;
  }
});

test("a declined sign-in closes its local server", { timeout: 10000 }, async () => {
  const { done, state, callback } = await beginLogin();
  const page = await (await fetch(`${callback}?error=access_denied%3Cb%3E&state=${state}`)).text();
  assert.match(page, /not connected[\s\S]*Google answered: access_deniedb\./, "nothing from the address is run as HTML");
  await assert.rejects(done, /access_denied/);
  assert.equal(await refused(callback), true);
});

test("signing in again replaces the client the tools already use", async () => {
  fake.signIn({ access_token: "old", refresh_token: "old" });
  await gscClient();
  fake.signIn({ access_token: "new", refresh_token: "new" });
  let used;
  fake.state.api = (_url, _body, client) => void (used = client.credentials.refresh_token);
  await (await gscClient()).sites.list();
  assert.equal(used, "new");
});

test("saving a token tightens a file that was readable by others", { skip: process.platform === "win32" }, async () => {
  fake.signIn();
  fs.chmodSync(fake.tokenPath, 0o644);
  (await auth.getAuthClient()).emit("tokens", { access_token: "b" });
  assert.equal(fs.statSync(fake.tokenPath).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(fs.readFileSync(fake.tokenPath)), { access_token: "b", refresh_token: "r" });
});

test("another running copy never reads a half-written token", async () => {
  fake.signIn({ access_token: "a", refresh_token: "r", pad: "x".repeat(200000) });
  const client = await auth.getAuthClient();
  const write = fs.writeFileSync;
  let torn = 0;
  // Look at token.json the way a second process would, at the moment the write opens its file.
  fs.writeFileSync = (file, ...rest) => {
    const fd = fs.openSync(file, "w", 0o600);
    fs.closeSync(fd);
    try {
      JSON.parse(fs.readFileSync(fake.tokenPath, "utf8"));
    } catch {
      torn++;
    }
    return write(file, ...rest);
  };
  try {
    client.emit("tokens", { access_token: "b" });
  } finally {
    fs.writeFileSync = write;
  }
  assert.equal(torn, 0);
});

/**
 * Run the real server with a fake browser and call auth_login. Closes stdin once
 * `until(stdout, stderr)` holds; resolves with what it printed and its exit code.
 */
function serveLogin(until, { browserFails = false } = {}) {
  const script = `
    require(${JSON.stringify(root + "test-support/fake-google.cjs")});
    ${browserFails ? `require("node:child_process").spawn = () => { throw new Error("no browser"); }; require("node:module").syncBuiltinESMExports();` : ""}
    process.argv[2] = "serve";
    import(${JSON.stringify(new URL("../dist/index.js", import.meta.url).href)});`;
  const child = realSpawn(process.execPath, ["-e", script, "x"], { cwd: root });
  const send = (m) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
  let out = "";
  let err = "";
  const check = () => until(out, err) && child.stdin.end();
  child.stdout.on("data", (d) => ((out += d), check()));
  child.stderr.on("data", (d) => ((err += d), check()));
  send({ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } } });
  send({ method: "notifications/initialized" });
  send({ id: 2, method: "tools/call", params: { name: "auth_login", arguments: {} } });
  return new Promise((resolve) => {
    const timer = setTimeout(() => child.kill(), 10000);
    child.on("exit", (code) => (clearTimeout(timer), resolve({ code, out })));
  });
}

test("the server exits with its client even while a sign-in is waiting", { timeout: 20000 }, async () => {
  const { code } = await serveLogin((_out, err) => err.includes("https://accounts.google.com"));
  assert.equal(code, 0);
});

test("auth_login hands back the sign-in link when no browser can be opened", { timeout: 20000 }, async () => {
  const answer = (out) => out.split("\n").find((l) => l.includes('"id":2'));
  const { out } = await serveLogin(answer, { browserFails: true });
  for (const line of out.trim().split("\n")) JSON.parse(line); // stdout is JSON-RPC only
  assert.match(answer(out) ?? "", /https:\/\/accounts\.google\.com/);
});
