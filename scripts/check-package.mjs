// Installs the npm tarball the way a user would: `npm pack`, install it in an
// empty folder without our lockfile, start `serve` over stdio and list the tools.
// Run after `npm run build`.
import { execSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "searchlight-package-"));
const [{ filename }] = JSON.parse(execSync(`npm pack --json --pack-destination "${dir}"`, { encoding: "utf8" }));
execSync("npm init -y", { cwd: dir, stdio: "ignore" });
execSync(`npm install "./${filename}"`, { cwd: dir, stdio: "inherit" });

const client = new Client({ name: "check-package", version: "0" });
await client.connect(
  new StdioClientTransport({
    command: path.join(dir, "node_modules/.bin/searchlight"),
    args: ["serve"],
    cwd: dir,
    env: { PATH: process.env.PATH, HOME: dir },
  })
);
const { tools } = await client.listTools();
await client.close();
if (!tools.some((t) => t.name === "auth_status")) throw new Error("the installed package lists no auth_status tool");
console.log(`${filename}: ${tools.length} tools`);
