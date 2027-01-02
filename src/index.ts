#!/usr/bin/env node
import { parseArgs } from "node:util";
import { login, logout, hasToken, saveClientFile, TOKEN_PATH, scopes, grantedScopes, setupState } from "./auth.js";
import { startServer } from "./server.js";
import {
  loadConfig,
  defaultSite,
  addAlias,
  removeAlias,
  setDefaultSite,
  resolveAlias,
} from "./config.js";
import { gscClient } from "./gsc.js";
import { refreshCoverage } from "./coverage.js";
import { crawlSite } from "./crawl.js";
import { siteAudit } from "./siteaudit.js";
import { siteAuditReport } from "./report.js";
import { savePagespeedKey } from "./keys.js";
import { homePage, measuredIn, pageSpeed, speedLines, speedOff, viaOurSite } from "./speed.js";
import { latestCrawl } from "./crawl.js";
import { installSkill } from "./skill-install.js";
import { clean, watchSite } from "./watch.js";

const USAGE = `searchlight - autonomous technical SEO + analytics (MCP server)

Usage:
  searchlight audit <site>     Check a live site now, no sign-in: audit example.com [--max N]
                             audit host:example.com leaves out its other subdomains
                             Google also tests the front page. --no-speed leaves that out
  searchlight speed <page>     Have Google test one page: speed, weight, accessibility, best
                             practices. speed https://example.com/about [--desktop]
  searchlight watch <site>     Report new problems since the last watch [--max N] [--json]
                             Exit 0 quiet, 2 new problems, 3 Google checks incomplete or history lost, 1 failed
  searchlight login [file]     Sign in with Google (opens a browser). For Analytics too, pass
                             your own client_secret JSON file once (see: setup)
  searchlight logout           Remove the stored token
  searchlight status           Show authentication + onboarding status
  searchlight pagespeed-key <key>  Use your own free Google key for that
  searchlight setup            Guided first-run: what to set up next
  searchlight sites            Manage the property registry:
                             sites list
                             sites add <alias> <siteUrl>
                             sites remove <alias>
                             sites default <alias|siteUrl>
  searchlight crawl            Advance the coverage crawl (URL Inspection, schedulable):
                             crawl <alias|siteUrl> [--max N]
                             crawl --all [--max N]
  searchlight crawl-site       Crawl the live site directly (no quota, schedulable):
                             crawl-site <alias|siteUrl> [--max N] [--reset]
  searchlight audit-site       Site-wide technical SEO report from the crawl:
                             audit-site <alias|siteUrl>
  searchlight report           Export the site audit as Markdown (to stdout):
                             report <alias|siteUrl>  > audit.md
  searchlight serve            Start the MCP server over stdio (default)
  searchlight skill install    Install the /searchlight skill into your AI client (--here for this project)

Flags (no env vars needed — pass these in your MCP client's args, e.g.
["serve", "--setup"], and use the same flag when running \`login\`):
  --setup          Enable setup mode (GA4 / GTM / verification provisioning)
  --write          Enable Search Console write tools (sitemap submit/delete)
  --no-analytics   Don't request the Google Analytics scope

Add it to an MCP client by running \`searchlight serve\` (or just \`searchlight\`).`;

function scopeSummary(): string {
  const granted = grantedScopes();
  const list = granted.length ? granted : scopes();
  const names = list.map((s) => s.split("/auth/")[1] ?? s).join(", ");
  return `${list.length} ${granted.length ? "granted" : "configured"} (${names})`;
}

function printStatus(): void {
  const { state, nextStep } = setupState();
  const lines = [
    hasToken() ? "Signed in to Google." : "Not signed in to Google. That is only needed for Search Console and Analytics data: `searchlight audit <site>` works without it.",
    `  Token:    ${TOKEN_PATH}`,
    `  Scopes:   ${scopeSummary()}`,
    `  Default:  ${defaultSite() ?? "(none)"}`,
    `  Setup:    ${state} — ${nextStep}`,
  ];
  console.error(lines.join("\n"));
}

function printSetup(): void {
  const { state, nextStep } = setupState();
  console.error(`Setup state: ${state}\nNext: ${nextStep}`);
}

function manageSites(args: string[]): void {
  const sub = args[0];
  const cfg = loadConfig();
  switch (sub) {
    case undefined:
    case "list": {
      console.error(`Default: ${defaultSite(cfg) ?? "(none)"}`);
      if (!cfg.sites.length) {
        console.error("No aliases registered. Add one: searchlight sites add <alias> <siteUrl>");
        return;
      }
      for (const s of cfg.sites) console.error(`  ${s.alias} -> ${s.siteUrl}`);
      return;
    }
    case "add": {
      const [alias, siteUrl] = [args[1], args[2]];
      if (!alias || !siteUrl) throw new Error("Usage: searchlight sites add <alias> <siteUrl>");
      addAlias(alias, siteUrl);
      console.error(`Added alias ${alias} -> ${siteUrl}`);
      return;
    }
    case "remove": {
      const alias = args[1];
      if (!alias) throw new Error("Usage: searchlight sites remove <alias>");
      removeAlias(alias);
      console.error(`Removed alias ${alias}`);
      return;
    }
    case "default": {
      const site = args[1];
      if (!site) throw new Error("Usage: searchlight sites default <alias|siteUrl>");
      const next = setDefaultSite(site);
      console.error(`Default site set to ${next.defaultSite}`);
      return;
    }
    default:
      throw new Error(`Unknown sites subcommand: ${sub}\n\n${USAGE}`);
  }
}

function manageSkill(args: string[]): void {
  const sub = args[0] ?? "install";
  if (sub !== "install") {
    throw new Error(`Unknown skill subcommand: ${sub}\n\nUsage: searchlight skill install [--here]`);
  }
  const here = args.includes("--here") || args.includes("--local");
  const { target, files } = installSkill({ here });
  console.error(`Installed the searchlight skill (${files.join(", ")}) to:\n  ${target}`);
  console.error(`\nUse it in your AI client: /searchlight   (or /searchlight audit | setup | fix)`);
}

async function crawl(args: string[]): Promise<void> {
  const all = args.includes("--all");
  const maxIdx = args.indexOf("--max");
  const max = maxIdx >= 0 ? Math.max(1, parseInt(args[maxIdx + 1] ?? "100", 10) || 100) : 100;
  const positional: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--max") {
      i++;
      continue;
    }
    if (args[i] === "--all") continue;
    positional.push(args[i]);
  }

  let sites: string[];
  if (all) {
    const gsc = await gscClient();
    const res = await gsc.sites.list();
    sites = (res.data.siteEntry ?? []).map((s) => s.siteUrl).filter((u): u is string => Boolean(u));
  } else {
    const target = positional[0];
    if (!target) {
      throw new Error("Usage: searchlight crawl <alias|siteUrl> [--max N]  |  searchlight crawl --all [--max N]");
    }
    sites = [resolveAlias(target)];
  }

  for (const siteUrl of sites) {
    console.error(`\nCrawling ${siteUrl} (max ${max})...`);
    try {
      const p = await refreshCoverage(siteUrl, max);
      console.error(
        `  inspected ${p.inspectedThisRun}, errors ${p.errors}, pending ${p.pendingAfter}, quota ${p.quotaUsedToday}/${p.quotaPerDay}`
      );
      console.error(`  ${p.note}`);
    } catch (e) {
      console.error(`  Error: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}

async function watchCmd(args: string[]): Promise<void> {
  if (args.includes("--help")) return console.error(USAGE);
  const { positionals, values: { json, max } } = parseArgs({
    args: args.map(clean), allowPositionals: true, options: { json: { type: "boolean" }, max: { type: "string" } },
  });
  const maxPages = max === undefined ? undefined : Number(max);
  if (positionals.length !== 1 || (maxPages !== undefined && (!Number.isInteger(maxPages) || maxPages < 1 || maxPages > 5000))) {
    throw new Error("Usage: searchlight watch <alias|siteUrl|host:example.com> [--max N] [--json]");
  }
  let siteUrl = positionals[0];
  try {
    siteUrl = clean(resolveAlias(siteUrl));
    console.error(`Checking ${siteUrl}...`);
    const { result, incomplete, delivered } = await watchSite(siteUrl, maxPages);
    const lines = result.changes.flatMap((c) => [
      `${c.title} (${c.count})${c.date === result.checkedAt.slice(0, 10) ? "" : " on " + c.date}. ${c.whatToDo}`,
      ...c.pages.map((p) => `  ${p.url}: ${p.from} -> ${p.to}`),
    ]);
    const output = json ? JSON.stringify(result, null, 2) :
      [result.headline, ...lines, result.stillOpen, result.recovered, result.caution, result.notChecked].filter(Boolean)
        .join(!lines.length && !result.stillOpen && !result.recovered ? " " : "\n");
    await new Promise<void>((resolve, reject) => process.stdout.write(output + "\n", (e) => e ? reject(e) : resolve()));
    process.exitCode = result.changes.length ? 2 : incomplete ? 3 : 0;
    delivered();
  } catch (e) {
    const error = clean(e instanceof Error ? e.message : String(e));
    console.log(json ? JSON.stringify({ siteUrl, error }) : error);
    process.exitCode = 1;
  }
}

async function crawlSiteCmd(args: string[]): Promise<void> {
  const all = args.includes("--all");
  const reset = args.includes("--reset");
  const maxIdx = args.indexOf("--max");
  const max = maxIdx >= 0 ? Math.max(1, parseInt(args[maxIdx + 1] ?? "150", 10) || 150) : 150;
  const positional = args.filter((a, i) => !a.startsWith("--") && args[i - 1] !== "--max");

  let sites: string[];
  if (all) {
    const gsc = await gscClient();
    const res = await gsc.sites.list();
    sites = (res.data.siteEntry ?? []).map((s) => s.siteUrl).filter((u): u is string => Boolean(u));
  } else {
    const target = positional[0];
    if (!target) {
      throw new Error("Usage: searchlight crawl-site <alias|siteUrl> [--max N] [--reset]  |  crawl-site --all [--max N]");
    }
    sites = [resolveAlias(target)];
  }

  for (const siteUrl of sites) {
    console.error(`\nCrawling site ${siteUrl} (max ${max}${reset ? ", reset" : ""})...`);
    try {
      const p = await crawlSite(siteUrl, { maxPages: max, reset });
      console.error(
        `  crawled ${p.crawledThisRun} (total ${p.totalCrawled}), queued ${p.frontierRemaining}, ` +
          `redirects ${p.redirectsFound}, robots-skipped ${p.skippedByRobots}, errors ${p.errors}`
      );
      console.error(`  status: ${JSON.stringify(p.statusCounts)}`);
      console.error(`  ${p.note.replace(/Call crawl_site again/, `Run the same command again${reset ? " without --reset" : ""}`)}`);
    } catch (e) {
      console.error(`  Error: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}

function auditSiteCmd(args: string[], fixes = false): void {
  const target = args.find((a) => !a.startsWith("--"));
  if (!target) throw new Error("Usage: searchlight audit-site <alias|siteUrl>  (run crawl-site first)");
  const a = siteAudit(resolveAlias(target));
  console.error(`\n${a.siteUrl} — site audit${a.score === null ? "" : ` (${a.grade}, ${a.score}/100)`}`);
  console.error(`  ${a.headline}`);
  if (a.scopeNote) console.error(`  ${a.scopeNote}`);
  console.error(`  ${a.metrics.htmlPages} pages read | ${a.metrics.indexable} indexable | ${a.metrics.broken} broken | ${a.metrics.orphans ?? "not yet known how many"} orphaned`);
  if (a.findings.length) {
    console.error("  Findings (worst first):");
    for (const f of a.findings) {
      console.error(`   [${f.severity}] ${f.title}`);
      const pages = (f.sampleUrls ?? []).slice(0, 3);
      const more = (f.count ?? 0) - pages.length;
      if (fixes && pages.length) console.error(`      Pages: ${pages.join(", ")}${more > 0 ? ` and ${more} more` : ""}`);
      if (fixes) console.error(`      Fix: ${f.whatToDo}${f.steps ? `\n      In ${f.steps.platform}: ${f.steps.steps}` : ""}`);
    }
  }
}

/** Google's test of one page. What the audit also says in one line is told here with the places to fix. */
async function speedCmd(url: string, strategy: "mobile" | "desktop" = "mobile"): Promise<void> {
  console.error(`\nGoogle is testing ${url} on a ${strategy === "mobile" ? "phone" : "computer"}. That takes about 20 seconds.${viaOurSite() ? "\n  (The address goes to Google through searchlight.ajmalaksar.com, which does not store it.)" : ""}`);
  const r = await pageSpeed(url, strategy);
  for (const line of speedLines(measuredIn(r))) console.error(`  ${line}`);
  for (const { title, whatToDo, places } of [...r.opportunities, ...r.failedChecks.map(({ title, fix, places }) => ({ title, whatToDo: fix, places }))]) {
    console.error(`   ${title}\n      Fix: ${whatToDo}${places.length ? `\n      Where: ${places.join("\n             ")}` : ""}`);
  }
  for (const { title, notes } of r.notScored) console.error(`   ${title} (no points off)\n      ${notes.join("\n      ")}`);
  if (r.before) console.error(`  Before, on ${r.before.measuredAt.slice(0, 10)}: ${speedLines(r.before).slice(1, 3).join(". ")}`);
}

/** The first thing a new user can run: crawl and audit in one go, without a Google account. */
async function auditCmd(args: string[]): Promise<void> {
  await crawlSiteCmd(args);
  const rest = args.filter((a, i) => args[i - 1] !== "--max");
  auditSiteCmd(rest, true);
  if (!args.includes("--no-speed") && !speedOff()) {
    const siteUrl = resolveAlias(rest.find((a) => !a.startsWith("--"))!);
    await speedCmd(homePage(siteUrl, latestCrawl(siteUrl).records)).catch((e) => console.error(`  Not measured: ${e instanceof Error ? e.message : e}`));
  }
  if (!hasToken()) {
    console.error(
      "\nNot checked here: what Google knows (searches, indexing, AI answers). " +
        "To add Google's numbers, ask your assistant to connect your Google data, or run: npx -y @ajmalaksar/searchlight login"
    );
  }
  console.error("\nHow did it go? We can't see it from here, so tell us: https://github.com/ajmalaksar25/searchlight/issues/new?template=how-did-it-go.yml");
}

/**
 * Parse global flags (an easier alternative to env vars — usable in an MCP
 * client's args array, e.g. ["serve", "--setup"]) and apply them by setting the
 * matching env var, then return argv with those flags removed.
 */
function applyGlobalFlags(argv: string[]): string[] {
  const rest: string[] = [];
  for (const a of argv) {
    switch (a) {
      case "--setup":
      case "--enable-setup":
        process.env.SEARCHLIGHT_ENABLE_SETUP = "1";
        break;
      case "--write":
      case "--enable-write":
        process.env.SEARCHLIGHT_ENABLE_WRITE = "1";
        break;
      case "--no-analytics":
        process.env.SEARCHLIGHT_DISABLE_ANALYTICS = "1";
        break;
      default:
        rest.push(a);
    }
  }
  return rest;
}

async function main(): Promise<void> {
  const argv = applyGlobalFlags(process.argv.slice(2));
  const cmd = argv[0];
  switch (cmd) {
    case "login": {
      if (argv[1]) saveClientFile(argv[1]);
      const { note } = await login();
      if (note) console.error("\n" + note);
      break;
    }
    case "pagespeed-key":
      if (!argv[1]) throw new Error("Usage: searchlight pagespeed-key <key>");
      savePagespeedKey(argv[1]);
      console.error("Saved. Restart your AI app to use it.");
      break;
    case "speed": {
      const page = argv.slice(1).find((a) => !a.startsWith("--"));
      if (!page) throw new Error("Usage: searchlight speed <page> [--desktop]");
      await speedCmd(/^https?:\/\//i.test(page) ? page : `https://${page}`, argv.includes("--desktop") ? "desktop" : "mobile");
      break;
    }
    case "logout":
      logout();
      console.error("Logged out. Token removed.");
      break;
    case "status":
      printStatus();
      break;
    case "setup":
      printSetup();
      break;
    case "sites":
      manageSites(argv.slice(1));
      break;
    case "crawl":
      await crawl(argv.slice(1));
      break;
    case "crawl-site":
      await crawlSiteCmd(argv.slice(1));
      break;
    case "watch":
      await watchCmd(argv.slice(1));
      break;
    case "audit":
      await auditCmd(argv.slice(1));
      break;
    case "audit-site":
      auditSiteCmd(argv.slice(1));
      break;
    case "report": {
      const target = argv.slice(1).find((a) => !a.startsWith("--"));
      if (!target) throw new Error("Usage: searchlight report <alias|siteUrl>  (run crawl-site first)");
      process.stdout.write(siteAuditReport(resolveAlias(target)).markdown + "\n");
      break;
    }
    case "skill":
      manageSkill(argv.slice(1));
      break;
    case "-h":
    case "--help":
    case "help":
      console.error(USAGE);
      break;
    case undefined:
    case "serve":
      await startServer();
      break;
    default:
      console.error(`Unknown command: ${cmd}\n\n${USAGE}`);
      process.exit(1);
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : String(e));
  process.exit(1);
});
