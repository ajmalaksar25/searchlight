import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

test("signed out CLI watches an alias across processes, with results on stdout and distinct exit codes", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "searchlight-watch-"));
  let directive = "";
  let down = false;
  const server = http.createServer((req, res) => {
    if (down) return res.writeHead(503).end();
    if (req.url === "/") return res.writeHead(200, { "content-type": "text/html" }).end('<a href="/shop">Shop</a>');
    if (req.url === "/shop") return res.writeHead(200, { "content-type": "text/html" }).end("<title>Shop</title>" + directive);
    res.writeHead(404).end();
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
    fs.rmSync(home, { recursive: true, force: true });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const siteUrl = `http://127.0.0.1:${server.address().port}/`;
  fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ sites: [{ alias: "shop", siteUrl }] }));
  const cli = fileURLToPath(new URL("../dist/index.js", import.meta.url));
  const run = (...args) => new Promise((resolve) => {
    execFile(process.execPath, [cli, "watch", "shop", "--max", "2", ...args],
      { env: { ...process.env, SEARCHLIGHT_HOME: home } },
      (err, stdout, stderr) => resolve({ code: err?.code ?? 0, stdout: stdout.trim(), stderr }));
  });
  const first = await run("--json");
  assert.equal(first.code, 0, first.stderr);
  assert.match(first.stderr, /Checking/);
  assert.deepEqual(JSON.parse(first.stdout).changes, []);
  const quiet = await run();
  assert.equal(quiet.code, 0);
  assert.match(quiet.stdout, /^No new issues for [^\n]+\. Not checked this time: Google clicks and indexing \(not signed in\)\.$/);
  directive = '<meta name="robots" content="noindex">';
  const alert = await run();
  assert.equal(alert.code, 2);
  assert.ok(alert.stdout.includes(siteUrl + "shop"));
  assert.match(alert.stdout, /Remove noindex[\s\S]*allowed -> noindex/);
  const repeat = await run("--json");
  assert.equal(repeat.code, 0);
  assert.deepEqual(JSON.parse(repeat.stdout).changes, []);
  assert.match(JSON.parse(repeat.stdout).stillOpen, /Still open since \d{4}-\d\d-\d\d/);
  down = true;
  const start = Date.now();
  const failed = await run("--json");
  assert.equal(failed.code, 1);
  assert.ok(Date.now() - start >= 2900, "wait before retrying an outage");
  assert.match(JSON.parse(failed.stdout).error, /could not read any page/i);
});
