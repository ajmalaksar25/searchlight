import fs from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { accountKey } from "./auth.js";
import { alone, readSiteJson } from "./cache.js";
import { siteDir } from "./config.js";
import { inspectUrl } from "./coverage.js";
import { isGone, watchCrawl, type CrawlRecord } from "./crawl.js";
import { googleDeadline } from "./gsc.js";
import { updateCaveat } from "./ranking.js";
import { siteName } from "./util/web.js";
import { pageKey, watchClicks } from "./watchclicks.js";

// Worst first. Several failures can be different answers to the same question about a page.
const problems = {
  "robots:unavailable": ["file", "Robots file unavailable", "Make robots.txt accessible to search engines."],
  "status:5xx": ["reachable", "Server errors", "Check the server logs and restore the affected pages."],
  "redirect:loop": ["reachable", "Redirect loops", "Point the redirect straight at a working page."],
  "status:4xx": ["reachable", "Broken pages", "Restore the page or update links to its replacement."],
  "html:unreadable": ["reachable", "Unreadable pages", "Check that the server returns readable HTML."],
  "robots:blocked": ["robots", "Blocked by robots.txt", "Remove the matching Disallow rule if this page should be crawled."],
  "index:noindex": ["noindex", "Noindex added", "Remove noindex if this page should appear in search."],
  "redirect:away": ["redirect", "Pages redirected to the home page", "Check the destination and undo any unintended move."],
  "index:dropped": ["indexed", "Dropped out of Google", "Check the indexing reason and canonical in Search Console."],
  "traffic:site": ["clicks", "Site clicks down", "Compare queries and impressions in Search Console."],
  "traffic:clicks": ["clicks", "Page clicks down", "Check which queries lost clicks in Search Console."],
} as const;
type Rule = keyof typeof problems;
const priority = Object.keys(problems) as Rule[];
const date = z.iso.date();
const answer = z.object({ date, bad: z.boolean() });
const example = z.object({ url: z.string(), from: z.string(), to: z.string() });
type Example = z.infer<typeof example>;
const group = z.object({
  rule: z.enum(priority), title: z.string(), whatToDo: z.string(), count: z.number(), pages: z.array(example), date,
});
const schema = z.object({
  version: z.literal(2),
  pages: z.record(z.string(), z.object({
    url: z.url(), seen: date, answers: z.record(z.string(), answer), inspected: z.number().optional(),
  })),
  week: date.optional(),
  robots: z.array(z.string()),
  open: z.record(z.string(), z.object({
    date, url: z.string(), rule: z.enum(priority), to: z.string(), reference: z.number().optional(), level: z.number().optional(),
  })),
  pending: z.array(group),
});
type State = z.infer<typeof schema>;
const limit = 5000;
export const clean = (s: string) => s.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ").trim();
const examples = (urls: string[]) => urls.slice(0, 5).join(", ") + (urls.length > 5 ? ` and ${urls.length - 5} more` : "");

/** A failed write leaves either the current file or its last good copy. */
function history(siteUrl: string, account: string) {
  const folder = "watch/" + account;
  const dir = path.join(siteDir(siteUrl), folder);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "state.json");
  const modified = () => fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs;
  const started = modified();
  const read = (name: string) => schema.safeParse(readSiteJson(siteUrl, folder + "/" + name, null)).data;
  const current = read("state.json");
  const previous = current ?? read("previous.json");
  const state: State = previous ?? { version: 2, pages: {}, pending: [], robots: [], open: {} };
  const warning = current ? "" : previous ? "Used the previous saved state. "
    : fs.readdirSync(dir).length || fs.existsSync(path.join(dir, "..", "state.json")) ? "Could not read the saved state. " : "";
  const save = () => alone(siteUrl, "watch", () => {
    if (accountKey() !== account) throw new Error("Google sign-in changed. Run watch again.");
    if (started !== modified()) throw new Error("Another watch finished meanwhile. Run watch again.");
    const json = JSON.stringify(state);
    if (Buffer.byteLength(json) > 16 * 1024 * 1024) throw new Error("Watch reached its 16 MB state limit. No state saved.");
    fs.writeFileSync(file + ".tmp", json);
    if (current) fs.renameSync(file, path.join(dir, "previous.json"));
    fs.renameSync(file + ".tmp", file);
    // A late reply must never clear another run's findings.
    return () => {
      if (!state.pending.length) return;
      alone(siteUrl, "watch", () => {
        if (fs.readFileSync(file, "utf8") !== json) return;
        fs.writeFileSync(file + ".tmp", JSON.stringify({ ...state, pending: [] }));
        fs.renameSync(file + ".tmp", file);
      });
    };
  });
  return { state, first: !previous, warning, save };
}

function reason(e: unknown) {
  const error = String(e);
  if (/invalid_grant|unauthenticated|401/i.test(error)) return "Google sign-in expired. Sign in again";
  if (/permission|403|no search console property|needs a domain property/i.test(error)) return "no permission";
  if (/timeout|time ran out|aborted/i.test(error)) return "time ran out";
  if (/quota|429|used|limit/i.test(error)) return "Google request limit reached";
  return "Google did not answer";
}

// Space starts across concurrent watches. A slow URL holds one worker, never the whole batch.
let nextInspection = 0;
async function indexing(siteUrl: string, urls: string[], onError: (e: unknown) => void) {
  const results = new Map<string, boolean>();
  let next = 0;
  const worker = async () => {
    while (next < Math.min(500, urls.length)) {
      const url = urls[next++];
      const now = Date.now();
      const at = Math.max(now, nextInspection);
      nextInspection = at + 101;
      if (at > now) await sleep(at - now);
      const result = await googleDeadline((signal) => inspectUrl(siteUrl, url, "en-US", signal)).catch(onError);
      const verdict = result?.indexStatusResult?.verdict;
      if (verdict === "PASS" || verdict === "FAIL" || verdict === "NEUTRAL") results.set(url, verdict === "PASS");
      else if (result) onError("no verdict");
    }
  };
  await Promise.all(Array.from({ length: Math.min(64, urls.length) }, worker));
  return results;
}

export async function watchSite(siteUrl: string, maxPages = 150) {
  const account = accountKey();
  const signedIn = account !== "anonymous";
  const { state, first, warning, save } = history(siteUrl, account);
  const checkedAt = new Date().toISOString();
  const today = checkedAt.slice(0, 10);
  const earlier = new Set(Object.keys(state.open).map((key) => key.slice(key.indexOf(":") + 1)));
  const missing = new Set<string>();
  const reasons = new Set<string>();
  const onError = (e: unknown) => { reasons.add(reason(e)); };
  const byAge = (a: string, b: string) => Number(earlier.has(b)) - Number(earlier.has(a)) ||
    (state.pages[a]?.inspected ?? 0) - (state.pages[b]?.inspected ?? 0);
  for (const [id, page] of Object.entries(state.pages)) {
    if (!earlier.has(id) && Date.parse(today) - Date.parse(page.seen) >= 365 * 86400000) delete state.pages[id];
  }
  const urls = Object.keys(state.pages).sort(byAge).map((id) => state.pages[id].url);
  const crawl = await watchCrawl(siteUrl, maxPages, urls, signedIn ? onError : undefined);
  if (reasons.size) missing.add("Search Console sources");
  const read = (r: CrawlRecord) => !r.error && (r.finalStatus ?? r.status) === 200;
  if (!crawl.records.some(read)) {
    const statuses = crawl.records.filter((r) => [202, 204, 304, 401, 403, 429].includes(r.finalStatus ?? r.status));
    const why = statuses.length ? "No readable page returned by " + examples(statuses.map((r) => `${r.url} (${r.finalStatus ?? r.status})`)) + "."
      : crawl.records.length ? "Check the server and try again." : "Check the rules in robots.txt.";
    throw new Error(`Could not read any page of ${siteName(siteUrl)}. ${why} No watch state saved.`);
  }

  const added = new Map<string, Example>();
  const recovered: string[] = [];
  const report = (id: string, rule: Rule, bad: boolean, eligible: boolean, example: Example, reference?: number, level?: number) => {
    const key = problems[rule][0] + ":" + id;
    const open = state.open[key];
    if (!bad) {
      if (open) {
        recovered.push(open.url);
        delete state.open[key];
      }
      return;
    }
    if (first || (!open && !eligible)) return;
    if (open?.rule === rule && !(open.level && level !== undefined && 10 * level <= open.level * 7)) return;
    if (open && level === undefined) example.from = open.to;
    state.open[key] = { rule, date: today, url: example.url, to: example.to, reference, level };
    added.set(key, example);
  };
  const remember = (url: string) => state.pages[pageKey(url)] ??= { url, answers: {}, seen: today };
  const observe = (url: string, rule: Rule, bad: boolean, from = "", to = "", notify = true) => {
    const id = pageKey(url);
    const page = remember(url);
    const check = problems[rule][0];
    const last = page.answers[check];
    const newlyFound = !last && (check === "reachable" || check === "noindex");
    if (notify) report(id, rule, bad, last?.bad === false || newlyFound, { url, from: newlyFound ? "first seen" : from, to });
    page.answers[check] = { date: today, bad };
  };

  const origins = new Set([...crawl.records.map((r) => r.url), ...crawl.blocked].map((url) => new URL(url).origin));
  const failed = [];
  for (const origin of origins) {
    const url = origin + "/robots.txt";
    const unavailable = !!crawl.robots[origin]?.unknown;
    if (unavailable) {
      failed.push(origin);
      missing.add(url + " (unavailable)");
    }
    report(url, "robots:unavailable", unavailable, state.robots.includes(origin), { url, from: "one failed check", to: "unavailable twice" });
  }
  state.robots = failed;

  const pages = new Map<string, CrawlRecord>();
  const moves = new Map<string, string>();
  const moved = new Set<string>();
  const home = new Set<string>();
  const destinations = new Set<string>();
  for (const r of crawl.records) {
    const id = pageKey(r.url);
    const other = pages.get(id);
    if (!other || (r.status === 200 && (other.status !== 200 || r.url === state.pages[id]?.url))) pages.set(id, r);
    if (!r.redirectChain.length) continue;
    const target = pageKey(r.finalUrl);
    if (target === id) continue;
    if (r.finalStatus && r.finalStatus >= 400 && !state.pages[target]) destinations.add(target);
    if (!read(r)) continue;
    if (new URL(r.finalUrl).pathname === "/") {
      home.add(id);
      continue;
    }
    moves.set(id, r.finalUrl);
    const before = state.pages[id]?.answers.indexed;
    const after = remember(r.finalUrl);
    if (before && !after.answers.indexed) {
      after.answers.indexed = before;
      moved.add(target);
    }
    for (const check of ["indexed", "noindex", "clicks"]) {
      const old = check + ":" + id;
      const key = check + ":" + target;
      if (!state.open[old] || state.open[key]) continue;
      state.open[key] = { ...state.open[old], url: r.finalUrl };
      delete state.open[old];
      earlier.add(target);
    }
  }
  for (const url of crawl.blocked) {
    const id = pageKey(url);
    if (!state.pages[id] || (pages.has(id) && pages.get(id)!.finalUrl !== url)) continue;
    pages.delete(id);
    observe(url, "robots:blocked", true, "crawling allowed", "blocked");
  }
  const inspect: string[] = [];
  const unchecked: string[] = [];
  const massRedirect = [...home].filter((id) => state.pages[id]?.answers.redirect?.bad === false).length >= 3;
  for (const [id, r] of pages) {
    if (destinations.has(id) && !read(r)) continue;
    const { url } = r;
    const page = remember(url);
    page.seen = today;
    const code = r.finalStatus ?? r.status;
    if (!crawl.robots[new URL(url).origin]?.unknown) observe(url, "robots:blocked", false);
    if (r.redirectLoop) {
      observe(url, "redirect:loop", true, "reachable", "redirect loop");
      continue;
    }
    if (!code || [401, 403, 429].includes(code) || (code !== 200 && code < 400) || (r.error && r.redirectChain.length)) {
      const why = !code || r.error ? "no answer" : code === 429 ? "too many requests" :
        [401, 403].includes(code) ? "no permission" : "no page returned";
      unchecked.push(`${url} (${why}${code ? ", " + code : ""})`);
      continue;
    }
    if (url !== page.url) moved.add(id);
    page.url = url;
    if (code >= 400) {
      const why = code >= 500 ? "server error" : isGone(code) ? "page not found" : "page error";
      const end = r.redirectChain.length ? `redirect to ${r.finalUrl}, ` : "";
      observe(url, code >= 500 ? "status:5xx" : "status:4xx", true, "reachable", `${end}${why} (${code})`);
      continue;
    }
    if (r.error) {
      observe(url, "html:unreadable", true, "readable", "unreadable HTML");
      continue;
    }
    observe(url, "status:4xx", false);
    observe(url, "redirect:away", home.has(id), "direct page", `redirects to ${r.finalUrl}`, !home.has(id) || massRedirect);
    if (!r.noindex && r.metaDescription === undefined && r.contentType?.includes("text/html")) {
      unchecked.push(`${url} (empty page)`);
      continue;
    }
    if (id !== pageKey(r.finalUrl) && pages.has(pageKey(r.finalUrl))) continue;
    observe(r.finalUrl, "index:noindex", r.noindex, "indexing allowed", "noindex");
    if (r.status === 200 && !r.noindex) inspect.push(url);
  }
  if (unchecked.length) missing.add(examples(unchecked));

  let since: string | undefined;
  let incomplete = !!warning;
  if (signedIn) {
    inspect.sort((a, b) => byAge(pageKey(a), pageKey(b)));
    const [results, traffic] = await Promise.all([
      indexing(siteUrl, inspect, onError),
      watchClicks(siteUrl, state.week, moves, state.open, (e) => {
        missing.add("last year's Google clicks");
        onError(e);
      }).catch((e) => { onError(e); return null; }),
    ]);
    if (traffic === null && !results.size && inspect.length) missing.add("Google clicks and indexing");
    else {
      if (traffic === null) missing.add("Google clicks");
      if (results.size < inspect.length) missing.add(`Google indexing (${inspect.length - results.size} pages)`);
    }
    if (inspect.length > 500) reasons.add("500 inspection limit reached");
    for (const [url, indexed] of results) {
      const id = pageKey(url);
      const page = state.pages[id];
      const last = page.answers.indexed;
      // A move gives Google one run to catch up. Keep the previous verdict until then.
      if (!indexed && moved.has(id)) continue;
      page.inspected = Date.parse(checkedAt);
      observe(url, "index:dropped", !indexed, "indexed by Google", "no longer indexed");
      if (added.has("indexed:" + id) && last && (!since || last.date < since)) since = last.date;
    }
    if (traffic?.note) missing.add(traffic.note);
    if (traffic?.incomplete || reasons.size) incomplete = true;
    if (traffic?.end) {
      state.week = traffic.end;
      for (const row of traffic.rows) {
        report(row.id, row.id === "site" ? "traffic:site" : "traffic:clicks", row.bad, true, row, row.reference, row.count);
        if (added.has("clicks:" + row.id) && (!since || traffic.start < since)) since = traffic.start;
      }
    }
  } else missing.add("Google clicks and indexing (not signed in)");

  const ids = Object.keys(state.pages);
  if (ids.length >= limit) {
    missing.add("watch history reached the 5000-page limit");
    const keep = new Set(Object.values(state.open).map((p) => pageKey(p.url)));
    const remove = ids.filter((id) => !keep.has(id)).sort((a, b) => state.pages[a].seen.localeCompare(state.pages[b].seen));
    for (const id of remove.slice(0, ids.length - limit)) delete state.pages[id];
    if (Object.keys(state.pages).length > limit) throw new Error("Open problems exceed the 5000-page limit. No watch state saved.");
  }
  const previous = state.pending.length;
  for (const rule of priority) {
    const group = [...added].filter(([id]) => state.open[id].rule === rule);
    if (!group.length) continue;
    const [, title, whatToDo] = problems[rule];
    const pages = group.slice(0, 5).map(([, { url, from, to }]) => ({ url, from, to }));
    state.pending.push({ rule, title, whatToDo, count: group.length, pages, date: today });
  }
  const open = Object.entries(state.open).filter(([id]) => !added.has(id)).map(([, issue]) => issue);
  const name = siteName(siteUrl);
  const headline = first ? `Saved a starting point for ${name}. Problems already there are not listed. Run an audit to see them.`
    : added.size ? `${added.size} new issue${added.size === 1 ? "" : "s"} on ${name}.` : `No new issues for ${name}.`;
  const count = crawl.records.length;
  const sample = crawl.done ? "" : ` Checked ${count} page${count === 1 ? "" : "s"}. This site has more.`;
  const missed = previous ? ` Includes undelivered findings from ${state.pending[0].date}.` : "";
  const result = {
    siteUrl, checkedAt, headline: warning + headline + sample + missed,
    changes: state.pending.sort((a, b) => priority.indexOf(a.rule) - priority.indexOf(b.rule)),
    stillOpen: open.length ? `Still open since ${open.map((s) => s.date).sort()[0]}: ${open.length} (${[...new Set(open.map((s) => problems[s.rule][1]))].join(", ")}). ${examples(open.map((p) => p.url))}.` : undefined,
    recovered: recovered.length ? `Solved ${recovered.length}: ${examples(recovered)}.` : undefined,
    notChecked: missing.size ? `Not checked this time: ${[...missing].join(", ")}.${reasons.size ? " " + [...reasons].join(", ") + "." : ""}` : undefined,
    ...(since && await updateCaveat(since, today)),
  };
  const safe: typeof result = JSON.parse(JSON.stringify(result, (_, value) => typeof value === "string" ? clean(value) : value));
  return { result: safe, incomplete, delivered: save() };
}
