// Copies the version of package.json into the plugin and the MCP Registry entry.
// `npm version` runs it; with --check it only fails when they differ.
import fs from "node:fs";

const { version } = JSON.parse(fs.readFileSync("package.json", "utf8"));
for (const file of ["plugin/.claude-plugin/plugin.json", "server.json"]) {
  const before = fs.readFileSync(file, "utf8");
  const after = before
    .replace(/("version":\s*")[^"]*"/g, `$1${version}"`)
    .replace(/(@ajmalaksar\/searchlight@)[\d.]+/g, `$1${version}`); // the plugin names the exact package it runs
  if (after === before) continue;
  if (process.argv.includes("--check")) throw new Error(`${file} is not at ${version}: run node scripts/sync-version.mjs`);
  fs.writeFileSync(file, after);
}
