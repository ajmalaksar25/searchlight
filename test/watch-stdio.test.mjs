import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const siteUrl = "https://x.test/";
const args = ["--import", new URL("../test-support/watch-site.mjs", import.meta.url).href,
  fileURLToPath(new URL("../dist/index.js", import.meta.url))];

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "sl-watch-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = { ...process.env, SEARCHLIGHT_HOME: home, SEARCHLIGHT_TEST_HOME: home };
  const mode = (s) => fs.writeFileSync(path.join(home, "mode"), s);
  mode("first");
  const cli = (s, ...input) => new Promise((resolve) => {
    mode(s);
    execFile(process.execPath, [...args, ...input], { env }, (e, stdout, stderr) =>
      resolve({ code: e?.code ?? 0, stdout: stdout.trim(), stderr }));
  });
  const mcp = async () => {
    const client = new Client({ name: "watch-test", version: "1" });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [...args, "serve"], env, stderr: "ignore" }));
    const run = async (s, signal) => {
      mode(s);
      const result = await client.callTool({ name: "watch_site", arguments: { siteUrl } }, undefined, { signal });
      assert.ok(!result.isError, result.content[0].text);
      return JSON.parse(result.content[0].text);
    };
    return { run, close: () => client.close() };
  };
  return { cli, mcp, home, files: () => fs.readdirSync(home, { recursive: true }).filter((f) => f.endsWith("state.json")).map((f) => path.join(home, f)) };
}

for (const mode of ["missed", "cancel"]) test(mode + " a reply, then restart the MCP server and collect the findings once", async (t) => {
  const { mcp, files, home } = fixture(t);
  const first = await mcp();
  try {
    await first.run("ok");
    if (mode === "missed") assert.match((await first.run(mode)).headline, /Still checking/);
    else {
      const controller = new AbortController();
      const cancelled = assert.rejects(first.run(mode, controller.signal));
      for (let i = 0; i < 100 && !fs.existsSync(path.join(home, "started")); i++) await wait(20);
      controller.abort();
      await cancelled;
    }
    for (let i = 0; i < 100 && !fs.readFileSync(files()[0], "utf8").includes("index:noindex"); i++) await wait(50);
    assert.match(fs.readFileSync(files()[0], "utf8"), /index:noindex/);
  } finally { await first.close(); }
  const second = await mcp();
  try {
    const replay = await second.run("bad");
    assert.equal(replay.changes.length, 2);
    assert.deepEqual((await second.run("bad")).changes, []);
  } finally { await second.close(); }
});

const sequence = ["first", "quiet", "bad", "open", "fixed", "expired"];
test("CLI reports failures to check, lost history, and new problems with distinct exit codes", async (t) => {
  const { cli, files } = fixture(t);
  const run = (s) => cli(s, "watch", siteUrl);
  const codes = [];
  for (const s of sequence) {
    const { code, stdout } = await run(s);
    if (process.env.WATCH_DEMO) t.diagnostic(code + " " + stdout);
    codes.push(code);
  }
  assert.deepEqual(codes, [0, 0, 2, 0, 0, 3]);
  assert.equal((await run("both")).code, 2);
  fs.writeFileSync(files()[0], "{");
  assert.equal((await run("fixed")).code, 3);
  assert.match((await cli("ok", "--help")).stderr, /0 .*2 .*3 .*1 /);
});

test("real MCP reports the same sequence and includes the reason for incomplete coverage", async (t) => {
  const { mcp } = fixture(t);
  const server = await mcp();
  try {
    const reports = [];
    for (const s of sequence) {
      const r = await server.run(s);
      if (process.env.WATCH_DEMO) t.diagnostic(JSON.stringify(r));
      reports.push(r);
    }
    assert.deepEqual(reports.map((r) => r.changes.length), [0, 0, 2, 0, 0, 0]);
    assert.equal(Date.parse(reports[1].checkedAt) - Date.parse(reports[0].checkedAt), 7 * 86400000);
    assert.match(reports[3].stillOpen, /x.test\/a/);
    assert.match(reports[4].recovered, /solved/i);
    assert.match(reports[5].notChecked, /expired/i);
  } finally { await server.close(); }
});
