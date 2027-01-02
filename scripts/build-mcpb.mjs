// Builds searchlight.mcpb, the file Claude Desktop installs with a double click: dist/, production packages and a
// manifest that lists what the server really offers. Run after `npm run build`; the release attaches the result.
import { execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const MCPB = "@anthropic-ai/mcpb@2.1.2";
const root = process.cwd();
const stage = path.join(root, "build", "mcpb");
const out = path.join(root, "build", "searchlight.mcpb");
const pkg = JSON.parse(fs.readFileSync("package.json", "utf8"));

fs.rmSync(stage, { recursive: true, force: true });
fs.mkdirSync(stage, { recursive: true });
for (const d of ["dist", "licenses"]) fs.cpSync(d, path.join(stage, d), { recursive: true });
for (const f of ["package.json", "package-lock.json", "LICENSE", "bundled-client.json"]) if (fs.existsSync(f)) fs.copyFileSync(f, path.join(stage, f));
fs.copyFileSync("assets/icon.png", path.join(stage, "icon.png"));
execSync("npm ci --omit=dev --ignore-scripts --no-audit --no-fund", { cwd: stage, stdio: "inherit" });

// More than half of node_modules is source maps, TypeScript sources and docs that never run.
for (const entry of fs.readdirSync(stage, { recursive: true, withFileTypes: true })) {
  if (entry.isFile() && /(\.map|\.[cm]?ts|\.md|\.markdown)$/i.test(entry.name) && !/licen[cs]e/i.test(entry.name)) {
    fs.rmSync(path.join(entry.parentPath, entry.name));
  }
}

const env = { PATH: process.env.PATH, SEARCHLIGHT_HOME: path.join(stage, "..", "mcpb-home"), SEARCHLIGHT_ENABLE_WRITE: "${user_config.allow_changes}" };
const client = new Client({ name: "build-mcpb", version: "0" });
await client.connect(new StdioClientTransport({ command: process.execPath, args: [path.join(stage, "dist/index.js"), "serve"], env }));
const { tools } = await client.listTools();
await client.close();

const manifest = {
  manifest_version: "0.3",
  name: "searchlight",
  display_name: "Searchlight",
  version: pkg.version,
  description: "Check how your website does in Google and AI answers, and get told what to fix, in plain English.",
  long_description:
    "Searchlight reads your own Search Console and Analytics, checks every page of your site, and explains what matters and how to fix it on WordPress, Shopify, Wix and others. It also makes a monthly report you can send to a client.\n\n" +
    "Checking a site needs no account. For your Search Console numbers, ask Claude to \"connect my Google data\" and click Allow. Analytics needs your own free Google sign-in for now, and Claude takes you through it. Your data stays on this computer, apart from what Claude reads to answer you.",
  author: { name: pkg.author, url: pkg.homepage },
  repository: { type: "git", url: "https://github.com/ajmalaksar25/searchlight.git" },
  homepage: pkg.homepage,
  documentation: "https://github.com/ajmalaksar25/searchlight#readme",
  support: pkg.bugs.url,
  icon: "icon.png",
  server: {
    type: "node",
    entry_point: "dist/index.js",
    mcp_config: {
      command: "node",
      args: ["${__dirname}/dist/index.js", "serve"],
      env: {
        SEARCHLIGHT_OAUTH_CREDENTIALS: "${user_config.google_client}",
        SEARCHLIGHT_PAGESPEED_API_KEY: "${user_config.pagespeed_key}",
        SEARCHLIGHT_ENABLE_WRITE: "${user_config.allow_changes}",
      },
    },
  },
  tools: tools.map((t) => ({ name: t.name, description: t.title ?? t.name })),
  tools_generated: true, // allowing changes adds the ones that write
  prompts_generated: true,
  keywords: ["seo", "search console", "analytics", "ai overviews", "marketing"],
  license: pkg.license,
  privacy_policies: [`${pkg.homepage}/privacy`],
  compatibility: { platforms: ["darwin", "win32", "linux"], runtimes: { node: pkg.engines.node } },
  user_config: {
    google_client: {
      type: "file",
      title: "Google sign-in file (optional)",
      description: "Only for Analytics: the JSON file from your own Google Cloud project. Search Console works without it.",
      required: false,
    },
    pagespeed_key: {
      type: "string",
      title: "PageSpeed key (optional)",
      description: "Your own free Google key for page speed. Without it the page's address goes to Google through searchlight.ajmalaksar.com.",
      sensitive: true,
      required: false,
    },
    allow_changes: {
      type: "boolean",
      title: "Allow changes in Search Console",
      description: "Lets Claude submit and delete sitemaps in Search Console and tell Bing about new pages, after asking you. Off: Searchlight only reads.",
      default: false,
      required: false,
    },
  },
};
fs.writeFileSync(path.join(stage, "manifest.json"), JSON.stringify(manifest, null, 2));

execSync(`npx -y ${MCPB} validate "${path.join(stage, "manifest.json")}"`, { stdio: "inherit" });
fs.rmSync(out, { force: true });
execSync(`npx -y ${MCPB} pack "${stage}" "${out}"`, { stdio: ["ignore", "ignore", "inherit"] });
console.log(`${out}: ${(fs.statSync(out).size / 1e6).toFixed(1)} MB, ${tools.length} tools`);
