import fs from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { hasToken } from "./auth.js";
import { alone, readSiteJson } from "./cache.js";
import { siteDir } from "./config.js";
import { inspectUrl } from "./coverage.js";
import { isGone, watchCrawl, type CrawlRecord } from "./crawl.js";
import { updateCaveat } from "./ranking.js";
import { siteName } from "./util/web.js";
import { pageKey, weekSchema, watchClicks } from "./watchclicks.js";

// Worst first. Several failures can be different answers to the same question about a page.
const problems = {
  "robots:unavailable": ["file", "Robots file unavailable", "Make robots.txt accessible to search engines."],
  "status:5xx": ["reachable", "Server errors", "Check the server logs and restore the affected pages."],
  "redirect:loop": ["reachable", "Redirect loops", "Point the redirect straight at a working page."],
  "status:4xx": ["reachable", "Broken pages", "Restore the page or update links to its replacement."],
  "html:unreadable": ["reachable", "Unreadable pages", "Check that the server returns readable HTML."],
  "robots:blocked": ["robots", "Blocked by robots.txt", "Remove the matching Disallow rule if this page should be crawled."],
  "index:noindex": ["noindex", "Noindex added", "Remove noindex if this page should appear in search."],
  "redirect:away": ["redirect", "Pages redirected", "Check the destination and undo any unintended move."],
  "index:dropped": ["indexed", "Dropped out of Google", "Check the indexing reason and canonical in Search Console."],
  "traffic:site": ["clicks", "Site clicks down", "Compare queries and impressions in Search Console."],
  "traffic:clicks": ["clicks", "Page clicks down", "Check which queries lost clicks in Search Console."],
} as const;
type Rule = keyof typeof problems;
const priority = Object.keys(problems) as Rule[];
const date = z.iso.date();
const answer = z.object({ date, bad: z.boolean() });
const schema = z.object({
  version: z.literal(1),
  pages: z.record(z.string(), z.object({ url: z.url(), answers: z.record(z.string(), answer), gone: date.optional() })),
  weeks: z.array(weekSchema).max(8),
  robots: z.array(z.string()),
  open: z.record(z.string(), z.object({ date, url: z.string(), rule: z.enum(priority), reference: z.number().optional() })),
});
type State = z.infer<typeof schema>;
type Example = { url: string; from: string; to: string };

/** A failed write leaves either the current file or its last good copy. */
function history(siteUrl: string) {
  const dir = path.join(siteDir(siteUrl), "watch");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "state.json");
  const modified = () => fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs;
  const started = modified();
  const read = (name: string) => schema.safeParse(readSiteJson(siteUrl, "watch/" + name, null)).data;
  const current = read("state.json");
  const previous = current ?? read("previous.json");
  const state: State = previous ?? { version: 1, pages: {}, weeks: [], robots: [], open: {} };
  const warning = current ? "" : previous ? "Used the previous saved state. "
    : fs.readdirSync(dir).length ? "Could not read the saved state. " : "";
  const save = () => alone(siteUrl, "watch", () => {
    if (started !== modified()) throw new Error("Another watch finished meanwhile. Run watch again.");
    fs.writeFileSync(file + ".tmp", JSON.stringify(state));
    if (current) fs.renameSync(file, path.join(dir, "previous.json"));
    fs.renameSync(file + ".tmp", file);
  });
  return { state, first: !previous, warning, save };
}

// Space starts across concurrent watches. A slow URL holds one worker, never the whole batch.
let nextInspection = 0;
async function indexing(siteUrl: string, urls: string[]) {
  const results = new Map<string, boolean>();
  let next = 0;
  const worker = async () => {
    while (next < Math.min(500, urls.length)) {
      const url = urls[next++];
      const now = Date.now();
      const at = Math.max(now, nextInspection);
      nextInspection = at + 101;
      if (at > now) await sleep(at - now);
      const verdict = (await inspectUrl(siteUrl, url).catch(() => null))?.indexStatusResult?.verdict;
      if (verdict === "PASS" || verdict === "FAIL" || verdict === "NEUTRAL") results.set(url, verdict === "PASS");
    }
  };
  await Promise.all(Array.from({ length: Math.min(64, urls.length) }, worker));
  return results;
}

export async function watchSite(siteUrl: string, maxPages = 150) {
  const { state, first, warning, save } = history(siteUrl);
  const today = new Date().toISOString().slice(0, 10);
  for (const [id, p] of Object.entries(state.pages)) {
    if (p.gone && Date.parse(today) - Date.parse(p.gone) > 28 * 86400000) {
      delete state.pages[id];
      delete state.open[id];
    }
  }
  const crawl = await watchCrawl(siteUrl, maxPages, Object.values(state.pages).map((p) => p.url));
  const read = (r: CrawlRecord) => !r.error && (r.finalStatus ?? r.status) === 200;
  if (!crawl.records.some(read)) {
    const reason = crawl.records.length ? "Check the server and try again." : "Check the rules in robots.txt.";
    throw new Error(`Could not read any page of ${siteName(siteUrl)}. ${reason} No watch state saved.`);
  }

  const added = new Map<string, Example>();
  const recovered = new Map<string, string>();
  const missing = new Set<string>();
  const report = (id: string, rule: Rule, bad: boolean, wasGood: boolean, example: Example, reference?: number) => {
    const open = state.open[id];
    if (!bad) {
      if (open && problems[open.rule][0] === problems[rule][0]) {
        recovered.set(id, open.url);
        delete state.open[id];
      }
      return;
    }
    if (!wasGood || (open && priority.indexOf(open.rule) <= priority.indexOf(rule))) return;
    recovered.delete(id);
    state.open[id] = { rule, date: today, url: example.url, reference };
    added.set(id, example);
  };
  const observe = (url: string, rule: Rule, bad: boolean, from = "", to = "") => {
    const id = pageKey(url);
    const page = state.pages[id] ??= { url, answers: {} };
    const check = problems[rule][0];
    report(id, rule, bad, page.answers[check]?.bad === false, { url, from, to });
    page.answers[check] = { date: today, bad };
  };

  const origins = new Set([...crawl.records.map((r) => r.url), ...crawl.blocked].map((url) => new URL(url).origin));
  const failed = [];
  for (const origin of origins) {
    const url = origin + "/robots.txt";
    const unavailable = !!crawl.robots[origin]?.unknown;
    if (unavailable) {
      failed.push(origin);
      missing.add(url);
    }
    report(url, "robots:unavailable", unavailable, state.robots.includes(origin), { url, from: "one failed check", to: "unavailable twice" });
  }
  state.robots = failed;

  const pages = new Map<string, CrawlRecord>();
  for (const r of crawl.records) {
    const id = pageKey(r.url);
    const other = pages.get(id);
    if (!other || (r.status === 200 && other.status !== 200) || (r.status === 200 && r.url === state.pages[id]?.url)) pages.set(id, r);
  }
  for (const url of crawl.blocked) {
    const id = pageKey(url);
    const source = pages.get(id);
    if (source && source.finalUrl !== url) continue;
    pages.delete(id);
    observe(url, "robots:blocked", true, "crawling allowed", "blocked");
  }
  const inspect = [];
  const moved = new Set<string>();
  for (const [id, r] of pages) {
    const { url } = r;
    const page = state.pages[id] ??= { url, answers: {} };
    const code = r.finalStatus ?? r.status;
    if (!crawl.robots[new URL(url).origin]?.unknown) observe(url, "robots:blocked", false);
    if (!code || [401, 403, 429].includes(code) || (r.error && r.redirectChain.length)) {
      missing.add(code && !r.error ? `pages refusing access (${code})` : "pages that did not answer");
      continue;
    }
    if (url !== page.url) moved.add(id);
    page.url = url;
    if (r.redirectLoop) {
      observe(url, "redirect:loop", true, "reachable", "redirect loop");
      continue;
    }
    if (code >= 400) {
      const why = code >= 500 ? "server error" : isGone(code) ? "page not found" : "page error";
      const end = r.redirectChain.length ? `redirect to ${r.finalUrl}, ` : "";
      observe(url, code >= 500 ? "status:5xx" : "status:4xx", true, "reachable", `${end}${why} (${code})`);
      if (isGone(code)) page.gone ??= today;
      continue;
    }
    if (r.error) {
      observe(url, "html:unreadable", true, "readable", "unreadable HTML");
      continue;
    }
    if (read(r)) {
      delete page.gone;
      observe(url, "status:4xx", false);
    }
    const destination = pageKey(r.finalUrl);
    observe(url, "redirect:away", id !== destination, "direct page", `redirects to ${r.finalUrl}`);
    if (id !== destination) moved.add(destination);
    if (id !== destination || !read(r)) continue;
    if (!r.noindex && r.metaDescription === undefined && r.contentType?.includes("text/html")) {
      missing.add("indexing instructions on empty pages");
      continue;
    }
    observe(r.finalUrl, "index:noindex", r.noindex, "indexing allowed", "noindex");
    if (r.status === 200 && !r.noindex) inspect.push(url);
  }

  let seasonal = false;
  let expired = false;
  let since: string | undefined;
  if (hasToken()) {
    const [results, traffic] = await Promise.all([
      indexing(siteUrl, inspect),
      watchClicks(siteUrl, state.weeks, state.open).catch((e) => {
        expired = String(e).includes("invalid_grant");
        return null;
      }),
    ]);
    if (traffic === null && !results.size && inspect.length) missing.add("Google clicks and indexing");
    else {
      if (traffic === null) missing.add("Google clicks");
      if (results.size < inspect.length) missing.add(`Google indexing (${inspect.length - results.size} pages)`);
    }
    for (const [url, indexed] of results) {
      const id = pageKey(url);
      const last = state.pages[id].answers.indexed;
      if (!indexed && moved.has(id)) delete state.pages[id].answers.indexed;
      observe(url, "index:dropped", !indexed, "indexed by Google", "no longer indexed");
      if (added.has(id) && last && (!since || last.date < since)) since = last.date;
    }
    if (traffic) {
      seasonal = traffic.seasonal;
      if (traffic.missingYear) missing.add("the same week last year");
      for (const row of traffic.rows) {
        if (row.bad && (moved.has(row.id) || Object.values(state.pages[row.id]?.answers ?? {}).some((a) => a.bad))) continue;
        report(row.id, row.id === "site" ? "traffic:site" : "traffic:clicks", row.bad, true, row, row.reference);
        if (row.bad && added.has(row.id) && (!since || traffic.start < since)) since = traffic.start;
      }
    }
  } else missing.add("Google clicks and indexing");

  const changes = priority.flatMap((rule) => {
    const group = [...added].filter(([id]) => state.open[id].rule === rule);
    if (!group.length) return [];
    const [, title, whatToDo] = problems[rule];
    const pages = group.slice(0, 5).map(([, { url, from, to }]) => ({ url, from, to }));
    return [{ rule, title, whatToDo, count: group.length, pages }];
  });
  const earlier = Object.entries(state.open).filter(([id]) => !added.has(id)).map(([, issue]) => issue);
  const name = siteName(siteUrl);
  const headline = first ? `Saved a starting point for ${name}. Problems already there are not listed. Run an audit to see them.`
    : added.size ? `${added.size} new issue${added.size === 1 ? "" : "s"} on ${name}.` : `No new issues for ${name}.`;
  const count = crawl.records.length;
  const sample = crawl.done ? "" : ` Checked ${count} page${count === 1 ? "" : "s"}. This site has more.`;
  const result = {
    siteUrl, headline: warning + headline + sample, changes,
    stillOpen: earlier.length ? `Still open since ${earlier.map((s) => s.date).sort()[0]}: ${earlier.length} (${[...new Set(earlier.map((s) => problems[s.rule][1]))].join(", ")}).` : undefined,
    recovered: recovered.size ? `Recovered ${recovered.size}: ${[...recovered.values()].slice(0, 5).join(", ")}.` : undefined,
    seasonal: seasonal ? "Clicks are about the same as last year." : undefined,
    notChecked: missing.size ? `Not checked this time: ${[...missing].join(", ")}.${expired ? " Sign in again." : ""}` : undefined,
    ...(since && await updateCaveat(since, today)),
  };
  save();
  return result;
}
