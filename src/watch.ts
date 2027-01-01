import fs from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { gzipSync, gunzipSync } from "node:zlib";
import { hasToken } from "./auth.js";
import { alone } from "./cache.js";
import { reportWindows, type Window } from "./clientreport.js";
import { siteDir } from "./config.js";
import { inspectUrl } from "./coverage.js";
import { watchCrawl, type CrawlRecord } from "./crawl.js";
import { place } from "./crawlcompare.js";
import { allSearchRows, latestFinalDay, runSearchAnalytics } from "./gsc.js";
import { updateCaveat, type UpdateCaveat } from "./ranking.js";
import { pageRuleChanges } from "./siteaudit.js";
import { boundaryFor, normKey, siteName } from "./util/web.js";

const KEEP = 8;
const PRIORITY = [
  "index:dropped", "status:5xx", "status:error", "redirect:loop", "status:4xx", "html:unreadable",
  "index:noindex", "robots:blocked", "traffic:clicks", "redirect:away",
];

interface WatchRun {
  crawl: Awaited<ReturnType<typeof watchCrawl>>;
  indexed: Record<string, boolean>;
  traffic?: Window & { clicks: Record<string, number> };
}

interface Change {
  url: string;
  rule: string;
  from: string;
  to: string;
  whatToDo: string;
}

export interface WatchReport extends UpdateCaveat {
  siteUrl: string;
  headline: string;
  sample: boolean;
  changes: Change[];
  recovered?: string;
}

/** Inspect the pages we just visited. The quota is shared with refresh_coverage, the answers are private to watch. */
async function indexing(siteUrl: string, urls: string[]) {
  const indexed: Record<string, boolean> = {};
  const batchSize = 8; // stay below 600 inspection requests a minute
  for (let i = 0; i < urls.length; i += batchSize) {
    const batch = urls.slice(i, i + batchSize);
    const start = Date.now();
    const results = await Promise.all(batch.map((url) => inspectUrl(siteUrl, url).catch(() => null)));
    if (results.every((r) => !r)) break;
    for (const [j, result] of results.entries()) {
      const verdict = result?.indexStatusResult?.verdict;
      if (verdict === "PASS" || verdict === "FAIL" || verdict === "NEUTRAL") indexed[batch[j]] = verdict === "PASS";
    }
    if (i + batchSize < urls.length) await sleep(Math.max(0, 1000 - (Date.now() - start)));
  }
  return indexed;
}

/** Keep a full week of final numbers. A missing row is not evidence of zero clicks. */
async function traffic(siteUrl: string) {
  const { window } = reportWindows({ days: 7 }, await latestFinalDay(siteUrl));
  const [total, pages] = await Promise.all([
    runSearchAnalytics({ siteUrl, ...window, rowLimit: 1 }),
    allSearchRows({ siteUrl, ...window, dimensions: ["page"] }),
  ]);
  const clicks: Record<string, number> = {};
  const inSite = boundaryFor(siteUrl);
  for (const row of pages) {
    const url = row.keys?.[0];
    if (url && inSite(url) && row.clicks != null) clicks[url] = row.clicks;
  }
  const sum = total.rows?.[0]?.clicks;
  if (sum != null) clicks.total = sum;
  return { ...window, clicks };
}

function status(r: CrawlRecord) {
  if (r.redirectLoop) return "redirect loop";
  if (!r.status) return "no response after two attempts";
  if (r.redirectChain.length) {
    const end = r.error ? " (no response)" : (r.finalStatus ?? 0) >= 400 ? ` (HTTP ${r.finalStatus})` : "";
    return `HTTP ${r.status} redirect to ${r.finalUrl}${end}`;
  }
  if (r.error) return "unreadable HTML";
  return `HTTP ${r.status}`;
}

const moved = (r: CrawlRecord) => r.redirectChain.length > 0 && !r.redirectLoop && place(normKey(r.url)) !== place(normKey(r.finalUrl));
const allowed = ({ crawl }: WatchRun, url: string) => crawl.records[url]?.status === 200 && !crawl.unknownRobots.includes(new URL(url).origin);

function compare(siteUrl: string, before: WatchRun, after: WatchRun) {
  const changes: Change[] = [];
  const fixed: { url: string; reason: string }[] = [];
  const was = before.crawl.records;
  const now = after.crawl.records;
  for (const c of pageRuleChanges(siteUrl, before.crawl, after.crawl)) {
    const noindex = c.rule === "index:noindex";
    if (!noindex && c.rule !== "status:error" && c.finding.severity !== "critical") continue;
    for (const r of c.new) {
      const prev = was[r.url];
      const from = noindex ? "indexing allowed" : prev ? status(prev) : "no broken link";
      const to = noindex ? "noindex" : status(r);
      const whatToDo = noindex ? "Remove noindex if this page should appear in search." : c.finding.whatToDo;
      changes.push({ url: r.url, rule: c.rule, from, to, whatToDo });
    }
    for (const { url } of c.fixed) {
      if (now[url]?.status === 200 && !now[url].error) fixed.push({ url, reason: noindex ? "noindex removed" : "reachable again" });
    }
  }

  for (const url of after.crawl.blocked) {
    if (allowed(before, url)) changes.push({
      url, rule: "robots:blocked", from: "crawling allowed", to: "blocked by robots.txt",
      whatToDo: "Remove the matching Disallow rule if this page should be crawled.",
    });
  }
  for (const url of before.crawl.blocked) if (allowed(after, url)) fixed.push({ url, reason: "unblocked" });

  for (const [url, indexed] of Object.entries(after.indexed)) {
    if (before.indexed[url] === true && !indexed) changes.push({
      url, rule: "index:dropped", from: "indexed by Google", to: "not indexed by Google",
      whatToDo: "Inspect this URL in Search Console and check the indexing reason and canonical.",
    });
    if (before.indexed[url] === false && indexed) fixed.push({ url, reason: "now indexed" });
  }

  const broken = new Set(changes.filter((c) => c.rule.startsWith("status:")).map((c) => c.url));
  for (const [url, page] of Object.entries(now)) {
    const prev = was[url];
    if (!prev) continue;
    if (prev.status === 200 && moved(page) && !broken.has(url)) changes.push({
      url, rule: "redirect:away", from: status(prev), to: status(page),
      whatToDo: "Check the destination. Restore this page if the move was unintended.",
    });
    if (moved(prev) && page.status === 200) fixed.push({ url, reason: "redirect removed" });
  }

  if (before.traffic && after.traffic) {
    for (const [key, from] of Object.entries(before.traffic.clicks)) {
      const to = after.traffic.clicks[key];
      // Require both a substantial fall and a gap larger than ordinary variation in two counts.
      if (to == null || from < 50 || from - to < Math.max(0.25 * from, 3 * Math.sqrt(from + to))) continue;
      if (key === "total" && changes.some((c) => c.rule === "traffic:clicks")) continue;
      const unit = key === "total" ? "site clicks" : "clicks";
      changes.push({
        url: key === "total" ? siteUrl : key, rule: "traffic:clicks",
        from: `${from} ${unit} in the week ending ${before.traffic.endDate}`, to: `${to} ${unit} in the week ending ${after.traffic.endDate}`,
        whatToDo: "Compare queries and impressions in Search Console before changing the site.",
      });
    }
  }
  changes.sort((a, b) => PRIORITY.indexOf(a.rule) - PRIORITY.indexOf(b.rule));
  if (!fixed.length) return { changes };
  const who = fixed.length === 1 ? fixed[0].url : `${fixed.length} issues`;
  const reasons = new Set(fixed.map((f) => f.reason));
  return { changes, recovered: `Recovered ${who} (${[...reasons].join(", ")}).` };
}

/** Compare only with a completed watch run, never with a user's crawl or baseline. */
export async function watchSite(siteUrl: string, maxPages = 150): Promise<WatchReport> {
  const dir = path.join(siteDir(siteUrl), "watch");
  fs.mkdirSync(dir, { recursive: true });
  const history = () => fs.readdirSync(dir).filter((f) => /^\d+\.json\.gz$/.test(f)).sort();
  const files = history();
  const last = files.at(-1);
  const before: WatchRun | undefined = last && JSON.parse(gunzipSync(fs.readFileSync(path.join(dir, last))).toString());
  const urls = before ? [...Object.keys(before.crawl.records), ...before.crawl.blocked] : [];
  const crawl = await watchCrawl(siteUrl, maxPages, urls);
  const pages = Object.values(crawl.records);
  const answered = pages.some((r) => {
    const code = r.finalStatus ?? r.status;
    return code && code < 500 && code !== 429 && !(r.redirectChain.length && r.error);
  });
  if (!answered && (pages.length || !crawl.blocked.length)) {
    throw new Error(`${siteName(siteUrl)}: the site did not answer after two attempts. Check the server and try again. No watch run saved.`);
  }
  const after: WatchRun = { crawl, indexed: {} };
  if (hasToken()) {
    [after.indexed, after.traffic] = await Promise.all([
      indexing(siteUrl, [...Object.keys(crawl.records), ...crawl.blocked].slice(0, maxPages)),
      traffic(siteUrl).catch(() => undefined),
    ]);
  }
  const result = before ? compare(siteUrl, before, after) : { changes: [] };
  const { changes } = result;
  const sample = !crawl.done || before?.crawl.done === false;
  const name = siteName(siteUrl);
  const headline = !before ? `Saved a starting point for ${name}.`
    : changes.length ? `${changes.length} new issue${changes.length === 1 ? "" : "s"} on ${name}.` : `No new issues for ${name}.`;
  const report: WatchReport = { siteUrl, headline: headline + (sample ? " Sample only." : ""), sample, ...result };
  const clicks = changes.some((c) => c.rule === "traffic:clicks");
  const dropped = changes.some((c) => c.rule === "index:dropped");
  if (before && (clicks || dropped)) {
    const start = clicks ? before.traffic!.startDate : before.crawl.crawledAt!.slice(0, 10);
    const end = dropped ? crawl.crawledAt!.slice(0, 10) : after.traffic!.endDate;
    Object.assign(report, await updateCaveat(start, end));
  }

  const bytes = gzipSync(JSON.stringify(after));
  alone(siteUrl, "watch", () => {
    if (history().at(-1) !== last) throw new Error("Another watch finished meanwhile. Run watch again.");
    const at = Math.max(Date.now(), parseInt(last ?? "0", 10) + 1);
    const file = path.join(dir, `${at}.json.gz`);
    fs.writeFileSync(file + ".tmp", bytes);
    fs.renameSync(file + ".tmp", file);
    for (const old of [...files, path.basename(file)].slice(0, -KEEP)) fs.unlinkSync(path.join(dir, old));
  });
  return report;
}
