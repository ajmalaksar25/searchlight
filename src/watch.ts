import fs from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { hasToken } from "./auth.js";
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
  "redirect:offsite": ["redirect", "Pages redirected to another site", "Check who changed this. If it was not you, treat the site as hacked and restore it."],
  "redirect:variant": ["variant", "An address of this site leads to another site", "Check the domain's DNS and redirects. If you did not change them, treat the site as hacked and restore it."],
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
  whole: z.boolean().optional(), // the last run read every page it knew of
  robots: z.array(z.string()),
  open: z.record(z.string(), z.object({
    date, url: z.string(), rule: z.enum(priority), to: z.string(), reference: z.number().optional(), level: z.number().optional(),
  })),
  pending: z.array(group),
});
type State = z.infer<typeof schema>;
const limit = 5000;
const INSPECTIONS = 500;
const RETRIES = 50;
export const clean = (s: string) => s.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ").trim();
const examples = (urls: string[]) => urls.slice(0, 5).join(", ") + (urls.length > 5 ? ` and ${urls.length - 5} more` : "");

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
  const state: State = previous ?? { version: 2, pages: {}, pending: [], robots: [], open: {} };
  const warning = current ? "" : previous ? "Used the previous saved state. "
    : fs.readdirSync(dir).length ? "Could not read the saved state. " : "";
  const save = () => alone(siteUrl, "watch", () => {
    if (started !== modified()) throw new Error("Another watch finished meanwhile. Run watch again.");
    const json = JSON.stringify(state);
    if (Buffer.byteLength(json) > 16 * 1024 * 1024) throw new Error("Watch reached its 16 MB state limit. No state saved.");
    fs.writeFileSync(file + ".tmp", json);
    if (current) fs.copyFileSync(file, path.join(dir, "previous.json"));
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
  const queue = [...urls];
  const first = queue.length;
  let next = 0;
  const worker = async () => {
    while (next < queue.length) {
      const again = next >= first;
      const url = queue[next++];
      const now = Date.now();
      const at = Math.max(now, nextInspection);
      nextInspection = at + 101;
      if (at > now) await sleep(at - now);
      const result = await googleDeadline((signal) => inspectUrl(siteUrl, url, "en-US", signal)).catch((e) => {
        if (again || reason(e) !== "time ran out" || queue.length >= Math.min(first + RETRIES, INSPECTIONS)) onError(e);
        else queue.push(url);
      });
      const verdict = result?.indexStatusResult?.verdict;
      if (verdict === "PASS" || verdict === "FAIL" || verdict === "NEUTRAL") results.set(url, verdict === "PASS");
      else if (result) onError("no verdict");
    }
  };
  await Promise.all(Array.from({ length: Math.min(64, urls.length) }, worker));
  return results;
}

/**
 * Oldest answers first. Problems already open get a third of the places and other known pages the next third: pages that are
 * gone for good must not push out the ones still there, and a big site must not keep new pages out. The rest fill what is left.
 */
function inTurn(ids: string[], open: Set<string>, places: number, last: (id: string) => number) {
  const oldest = [...ids].sort((a, b) => last(a) - last(b));
  const known = oldest.filter((id) => open.has(id));
  const fine = oldest.filter((id) => !open.has(id));
  const share = Math.max(1, Math.floor(places / 3));
  const now = [...known.splice(0, share)];
  now.push(...fine.splice(0, Math.max(1, 2 * share - now.length)));
  return { now, later: [...fine, ...known] };
}

// Names under these belong to different owners: country endings such as co.uk, and website hosts.
const SHARED = /^(com?|net|org|gov|edu|ac)\.[a-z]{2}$|^(vercel|netlify|web|lovable|fly|onrender|replit|framer|streamlit|up\.railway)\.(app|dev|com)$|^(github|webflow|gitlab|ghost|gitbook|readthedocs|bubbleapps)\.io$|^(pages|workers|hashnode)\.dev$|^(myshopify|wordpress|blogspot|wixsite|squarespace|weebly|herokuapp|substack|medium|tumblr|firebaseapp|mystrikingly)\.com$|^(azurewebsites|cloudfront)\.net$|^(notion\.site|framer\.website|carrd\.co|neocities\.org)$/;

/** The other site a page now leads to. Subdomains of the same site are not one. */
function otherSite(r: CrawlRecord) {
  const code = r.finalStatus ?? r.status;
  if (!r.redirectChain.length || r.redirectLoop || code < 300 || code >= 400) return;
  const [from, to] = [r.url, r.finalUrl].map((url) => new URL(url).hostname.replace(/^www\./, ""));
  const parent = from.split(".").slice(1).join(".");
  const sisters = parent.includes(".") && !SHARED.test(parent) && ("." + to).endsWith("." + parent);
  return sisters || ("." + to).endsWith("." + from) || ("." + from).endsWith("." + to) ? undefined : to;
}

export async function watchSite(siteUrl: string, maxPages = 150) {
  const signedIn = hasToken();
  const { state, first, warning, save } = history(siteUrl);
  const checkedAt = new Date().toISOString();
  const today = checkedAt.slice(0, 10);
  const earlier = new Set(Object.keys(state.open).map((key) => key.slice(key.indexOf(":") + 1)));
  const missing = new Set<string>();
  const reasons = new Set<string>();
  const onError = (e: unknown) => { reasons.add(reason(e)); };
  for (const [id, page] of Object.entries(state.pages)) {
    if (!earlier.has(id) && Date.parse(today) - Date.parse(page.seen) >= 365 * 86400000) delete state.pages[id];
  }
  const turns = inTurn(Object.keys(state.pages), earlier, maxPages, (id) => Date.parse(state.pages[id].seen));
  const [now, later] = [turns.now, turns.later].map((ids) => ids.map((id) => state.pages[id].url));
  const crawl = await watchCrawl(siteUrl, maxPages, now, later, signedIn ? onError : undefined);
  if (reasons.size) missing.add("Search Console sources");
  const read = (r: CrawlRecord) => !r.error && (r.finalStatus ?? r.status) === 200;
  if (!crawl.records.some(read)) {
    const statuses = crawl.records.filter((r) => [202, 204, 304, 401, 403, 429].includes(r.finalStatus ?? r.status));
    const elsewhere = crawl.records.map(otherSite).find(Boolean);
    const why = elsewhere ? `It now redirects to ${elsewhere}. If you did not do that, treat the site as hacked.`
      : statuses.length ? "No readable page returned by " + examples(statuses.map((r) => `${r.url} (${r.finalStatus ?? r.status})`)) + "."
      : crawl.records.length ? "Check the server and try again." : "Check the rules in robots.txt.";
    throw new Error(`Could not read any page of ${siteName(siteUrl)}. ${why} No watch state saved.`);
  }

  const added = new Map<string, Example>();
  const recovered: string[] = [];
  const unknownBefore = new Set<string>();
  const report = (id: string, rule: Rule, bad: boolean, eligible: boolean, example: Example, reference?: number, level?: number) => {
    const key = problems[rule][0] + ":" + id;
    const open = state.open[key];
    if (!bad) {
      if (open) {
        recovered.push(`${open.url} (${problems[open.rule][1]})`);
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
    const firstRead = !last && (check === "reachable" || check === "noindex");
    // After a partial run, a page read for the first time can be old. Its problem is then not new.
    const newlyFound = firstRead && !!state.whole;
    if (bad && firstRead && !newlyFound && !first) unknownBefore.add(id);
    if (notify) report(id, rule, bad, last?.bad === false || newlyFound, { url, from: newlyFound ? "first seen" : from, to });
    page.answers[check] = { date: today, bad };
    if (bad && rule !== "redirect:away") delete page.answers.home; // it no longer leads to the home page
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
  const twins = new Map<string, CrawlRecord[]>(); // with and without www: one can work while the other was taken over
  for (const r of crawl.records) {
    const id = pageKey(r.url);
    const other = pages.get(id);
    twins.set(id, [...twins.get(id) ?? [], r]);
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
    const away = otherSite(r);
    if (away) {
      observe(url, "redirect:offsite", true, "direct page", `redirects to ${away}`);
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
    if (home.has(id) && page.answers.redirect?.bad === false) page.answers.home = { date: today, bad: true };
    else {
      delete page.answers.home;
      observe(url, "redirect:away", home.has(id), "direct page", "redirects to the home page");
    }
    if (!r.noindex && r.metaDescription === undefined && r.contentType?.includes("text/html")) {
      unchecked.push(`${url} (empty page)`);
      continue;
    }
    if (id !== pageKey(r.finalUrl) && pages.has(pageKey(r.finalUrl))) continue;
    observe(r.finalUrl, "index:noindex", r.noindex, "indexing allowed", "noindex");
    if (r.status === 200 && !r.noindex) inspect.push(url);
  }
  // One page sent home is usually a choice. Three are reported together, also when they happened or were read weeks apart.
  const sentHome = Object.values(state.pages).filter((p) => p.answers.home && p.answers.redirect?.bad === false);
  if (sentHome.length >= 3) for (const { url } of sentHome) observe(url, "redirect:away", true, "direct page", "redirects to the home page");
  for (const [id, records] of twins) {
    if (records.length < 2 || pages.get(id)?.status !== 200) continue; // one address, or reported as the page itself
    const stray = records.find((r) => otherSite(r));
    const silent = records.find((r) => !read(r));
    if (stray) observe(stray.url, "redirect:variant", true, "this site", `redirects to ${otherSite(stray)}`);
    else if (!silent) observe(pages.get(id)!.url, "redirect:variant", false);
    else if (state.pages[id]?.answers.variant) unchecked.push(`${silent.url} (${(silent.finalStatus ?? silent.status) || "no answer"})`);
  }
  if (unchecked.length) missing.add(examples(unchecked));

  let since: string | undefined;
  let incomplete = !!warning;
  if (signedIn) {
    const byId = new Map(inspect.map((url) => [pageKey(url), url]));
    const order = inTurn([...byId.keys()], earlier, INSPECTIONS, (id) => state.pages[id]?.inspected ?? 0);
    const turn = [...order.now, ...order.later].slice(0, INSPECTIONS).map((id) => byId.get(id)!);
    const [results, traffic] = await Promise.all([
      indexing(siteUrl, turn, onError),
      watchClicks(siteUrl, state.week, moves, state.open, (e) => {
        missing.add("last year's Google clicks");
        onError(e);
      }).catch((e) => { onError(e); return null; }),
    ]);
    const unanswered = turn.length - results.size;
    if (traffic === null && !results.size && turn.length) missing.add("Google clicks and indexing");
    else {
      if (traffic === null) missing.add("Google clicks");
      if (unanswered) missing.add(`Google indexing (${unanswered} page${unanswered === 1 ? "" : "s"})`);
    }
    if (byId.size > turn.length) missing.add(`Google indexing of ${byId.size - turn.length} more pages, which come first next time`);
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

  state.whole = crawl.done;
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
  const old = unknownBefore.size;
  const oldNote = old ? ` ${old} page${old === 1 ? "" : "s"} read for the first time ${old === 1 ? "is" : "are"} broken or set to noindex. That may not be new. Run an audit to see ${old === 1 ? "it" : "them"}.` : "";
  const missed = previous ? ` Includes undelivered findings from ${state.pending[0].date}.` : "";
  const result = {
    siteUrl, checkedAt, headline: warning + headline + sample + oldNote + missed,
    changes: state.pending.sort((a, b) => priority.indexOf(a.rule) - priority.indexOf(b.rule)),
    stillOpen: open.length ? `Still open since ${open.map((s) => s.date).sort()[0]}: ${open.length} (${[...new Set(open.map((s) => problems[s.rule][1]))].join(", ")}). ${examples(open.map((p) => p.url))}.` : undefined,
    recovered: recovered.length ? `Solved ${recovered.length}: ${examples(recovered)}.` : undefined,
    notChecked: missing.size ? `Not checked this time: ${[...missing].join(", ")}.${reasons.size ? " " + [...reasons].join(", ") + "." : ""}` : undefined,
    ...(since && await updateCaveat(since, today)),
  };
  const safe: typeof result = JSON.parse(JSON.stringify(result, (_, value) => typeof value === "string" ? clean(value) : value));
  return { result: safe, incomplete, delivered: save() };
}
