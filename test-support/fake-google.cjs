// Test stand-in for Google and the browser: no test may reach either.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const childProcess = require("node:child_process");
const { EventEmitter } = require("node:events");
const { auth } = require("@googleapis/searchconsole"); // every @googleapis package shares this client

// SEARCHLIGHT_TEST_HOME: a second copy that shares the data of the first.
const home = process.env.SEARCHLIGHT_TEST_HOME || fs.mkdtempSync(path.join(os.tmpdir(), "searchlight-test-"));
process.env.SEARCHLIGHT_HOME = home;
process.env.SEARCHLIGHT_OAUTH_CLIENT_ID = "test-client";
process.env.SEARCHLIGHT_OAUTH_CLIENT_SECRET = "test-secret";
const tokenPath = path.join(home, "token.json");
const signIn = (token = { access_token: "a", refresh_token: "r" }) =>
  fs.writeFileSync(tokenPath, JSON.stringify(token), { mode: 0o600 });

// Every Google API call goes through OAuth2.request; answer it with `state.api(url, body, client)`.
const state = { api: () => ({}), opened: [] };
auth.OAuth2.prototype.request = async function (opts) {
  const body = typeof opts.data === "string" ? JSON.parse(opts.data) : opts.data;
  return { data: (await state.api(String(opts.url), body, this)) ?? {}, status: 200, headers: {} };
};

// `open` starts the browser with child_process.spawn.
childProcess.spawn = (command, args) => {
  state.opened.push([command, ...args].join(" "));
  const child = new EventEmitter();
  child.unref = () => {};
  // On Windows `open` waits for its PowerShell launcher to close, not just to start.
  setImmediate(() => (child.emit("spawn"), child.emit("close", 0)));
  return child;
};

// The crawler waits between requests to spare a real server. There is none here.
const timers = require("node:timers/promises");
const wait = timers.setTimeout;
timers.setTimeout = (ms, ...rest) => wait(Math.min(ms, 1), ...rest);
require("node:module").syncBuiltinESMExports();

module.exports = { home, tokenPath, signIn, state };
