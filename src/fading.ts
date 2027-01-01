import { hasToken } from "./auth.js";
import { reportWindows, yearBefore, type Window } from "./clientreport.js";
import { checkFormerPages, latestCrawl, loadPreviousCrawl, type Crawl, type CrawlRecord } from "./crawl.js";
import { allSearchRows, latestFinalDay, round, runSearchAnalytics, type AnalyticsRow, type SearchAnalyticsArgs } from "./gsc.js";
import { place } from "./crawlcompare.js";
import { normKey } from "./util/web.js";
import { updateCaveat } from "./ranking.js";
import { LARGE_CHANGE, MIN_CLICKS, siteTrafficScope } from "./traffic.js";

const DAYS = 90;
const BIG_LOSS = 100;
const QUIET_DAYS = 7;
const WORTH_A_LOOK = 10; // clicks an old address lost before we ask where it leads
const ageInDays = (date: string) => Math.floor((Date.now() - Date.parse(date)) / 86_400_000);
const daysBetween = (start: string, end: string) => Math.floor((Date.parse(end) - Date.parse(start)) / 86_400_000);

// Older crawls sometimes saved the server's file timestamp.
const edit = (r?: CrawlRecord) => r?.modified?.source === "HTTP Last-Modified" ? undefined : r?.modified;

interface Stamp {
  sitemap: string;
  date: string;
  readOn: string;
  suspect: boolean;
}

/** A date shared by a whole file or following the clock is a reason to check how the file is made. */
function checkSitemaps(crawl: Crawl, previous: Crawl | null) {
  const dates = new Map<string, Stamp[]>();
  const maps = crawl.sitemapDates ?? [];
  const before = new Map(previous?.sitemapDates?.map((m) => [m.url, m]));
  let datedEntries = 0;
  const said = new Set<string>(); // www and the bare domain often serve the same sitemap
  const findings = maps.flatMap(({ url, lastmod, readOn }) => {
    const old = before.get(url);
    const entries = Object.entries(lastmod).filter(([page]) => crawl.records[page]);
    datedEntries += entries.length;
    const counts = new Map<string, number>();
    for (const [, date] of entries) counts.set(date, (counts.get(date) ?? 0) + 1);
    const issues = new Map<string, string[]>();
    for (const [page, date] of entries) {
      const modified = edit(crawl.records[page]);
      const reasons = [];
      if (daysBetween(readOn, date) > 1) reasons.push("In the future when read");
      const shared = entries.length >= 5 && counts.get(date)! >= entries.length * 0.9;
      const recentBatch = (shared || (entries.length > 1 && counts.size === 1)) && daysBetween(date, readOn) <= 7;
      if (shared && !recentBatch && modified?.date !== date) {
        reasons.push("At least 90% of dated pages have the same date");
      }
      const justNow = (day: string | undefined, on: string) => !!day && Math.abs(daysBetween(day, on)) <= 1;
      if (old && old.readOn < readOn && date !== old.lastmod[page] && justNow(date, readOn) && justNow(old.lastmod[page], old.readOn) &&
          modified && modified.date === edit(previous?.records[page])?.date && modified.date < old.readOn) {
        reasons.push("Matched the day of the crawl twice");
      }
      if (!recentBatch && modified && daysBetween(modified.date, date) >= 30) reasons.push("At least 30 days newer than the page says");
      for (const reason of reasons) {
        if (!issues.has(reason)) issues.set(reason, []);
        issues.get(reason)!.push(page);
      }
      if (!dates.has(page)) dates.set(page, []);
      dates.get(page)!.push({ date, sitemap: url, readOn, suspect: false });
    }
    return [...issues].flatMap(([reason, urls]) => {
      if (urls.length === 1 && new URL(urls[0]).pathname === "/") return [];
      for (const page of urls) dates.get(page)!.at(-1)!.suspect = true;
      const same = [reason, ...urls.map((page) => page + " " + lastmod[page])].join("\n");
      if (said.has(same)) return [];
      said.add(same);
      return [{
        sitemap: url, readOn, reason, count: urls.length,
        examples: urls.slice(0, 3).map((page) => ({
          page, lastmod: lastmod[page], pageModified: edit(crawl.records[page]) ?? "not known",
          ...(old?.lastmod[page] && { previous: { readOn: old.readOn, lastmod: old.lastmod[page] } }),
        })),
      }];
    });
  });
  return {
    dates,
    sitemaps: {
      checked: maps.length, datedEntries, findings: findings.slice(0, 20), totalFindings: findings.length,
      ...(!datedEntries && crawl.sitemapDates && { note: "The crawl found no usable sitemap dates for this site." }),
      ...(findings.length && {
        advice: "These dates are to check, not proven wrong. They are right if the content, links or structured data changed on that day: many pages keep their own date for the text alone. Check the edit history. A batch of real edits can share a date. Google uses lastmod when it can verify it is consistently accurate. Use the last significant change to content, links or structured data. Omit the date if you cannot tell.",
        source: "https://developers.google.com/search/docs/crawling-indexing/sitemaps/build-sitemap",
      }),
    },
  };
}

const spelling = (url: string) => place(normKey(url));

/** A page and every address that leads to it count as one. Weight positions by impressions. */
function pageGroups(crawl: Crawl) {
  const aliases = new Map<string, CrawlRecord>();
  const separate = new Map<string, string[]>(); // /store and /store/ can be two pages that each call themselves the real one
  for (const r of Object.values(crawl.records)) {
    const key = spelling(r.url);
    if (r.status === 200 && r.canonical && URL.canParse(r.canonical, r.url) && new URL(r.canonical, r.url).href === r.url) {
      separate.set(key, [...(separate.get(key) ?? []), r.url]);
    }
    if (!aliases.has(key) || r.status === 200) aliases.set(key, r);
  }
  const record = (url: string) => crawl.records[url] ?? aliases.get(spelling(url));
  const keyFor = (url: string) => {
    const r = record(url);
    const end = r?.redirectChain?.length && !r.redirectLoop ? r.finalUrl : url;
    const twins = separate.get(spelling(end)) ?? [];
    return twins.length > 1 && twins.includes(end) ? end : spelling(end);
  };
  const group = (rows: AnalyticsRow[]) => {
    const pages = new Map<string, Page>();
    for (const { keys, clicks, impressions, position } of rows) {
      const url = keys?.[0];
      if (!url || clicks == null) continue;
      const id = keyFor(url);
      const p = pages.get(id) ?? { urls: [], most: 0, clicks: 0, impressions: 0, position: 0 };
      const n = impressions ?? 0;
      p.urls.push(url);
      p.clicks += clicks;
      p.most = Math.max(p.most, clicks);
      if (p.most === clicks) p.urls.unshift(p.urls.pop()!); // the busiest address names the page
      if (n) p.position = position && p.position != null ? (p.position * p.impressions + position * n) / (p.impressions + n) : null;
      p.impressions += n;
      pages.set(id, p);
    }
    return pages;
  };
  /** Not crawled, while another spelling of it is and calls itself the real one: this can be a page of its own. */
  const unread = (url: string) => !crawl.records[url] && separate.has(spelling(url));
  return { record, group, unread };
}

interface Page {
  urls: string[];
  most: number;
  clicks: number;
  impressions: number;
  position: number | null;
}

function diagnosis(r: CrawlRecord | undefined, records: Crawl["records"], blocked: boolean, before: Page, now?: Page) {
  const check = "Check the live address in Search Console and run crawl_site again before editing.";
  if (r?.redirectLoop) return { signal: "The address redirects in a loop.", advice: "Make the redirect go directly to a working page." };
  const moved = !!r?.redirectChain?.length && spelling(r.finalUrl) !== spelling(r.url);
  const prefix = moved ? `This address redirects to ${r.finalUrl}. ` : "";
  const end = r?.redirectChain?.length ? records[r.finalUrl] ?? (moved ? undefined : r) : r;
  const status = end?.status ?? r?.finalStatus;
  if (moved && !end && status === 200) return {
    signal: prefix + "That is outside the site we checked.", advice: "Open it and check that it answers the same question. Searchlight reads one site at a time.",
  };
  if (!status || end?.error) {
    const why = blocked ? "robots.txt blocks this check." : !status && r?.error ? "The connection failed." : "Run crawl_site to check it.";
    return { signal: prefix + "Page not checked. " + why, advice: check };
  }
  if ([401, 403, 429].includes(status)) return { signal: prefix + `Our check was refused (HTTP ${status}).`, advice: check };
  if (status >= 400) return {
    signal: prefix + `The page returned HTTP ${status}.`,
    advice: status >= 500 ? "Check the server error and test the page again." : "Check whether the page was removed or moved. Restore it or redirect to its replacement if appropriate.",
  };
  if (end?.noindex) return {
    signal: prefix + "The page asks Google to leave it out of search (noindex).",
    advice: "Check whether this was intentional. If the page should appear in search, remove noindex and check it in Search Console.",
  };
  const canonical = end?.canonical && URL.canParse(end.canonical, end.url) ? new URL(end.canonical, end.url).href : null;
  if (canonical && end && normKey(canonical) !== normKey(end.url)) return {
    canonical, signal: prefix + `The page names ${canonical} as its canonical.`,
    advice: "Check which address Google chose and whether it should show that page instead.",
  };
  const reason = now ? explain(before, now) : { signal: "Google no longer reports this page.", advice: check };
  if (!moved) return reason;
  return { signal: prefix + reason.signal, advice: "Check whether the destination answers the same question and update links to point straight there." };
}

function explain(before: Page, now: Page) {
  const unclear = { signal: "No single reason is clear.", advice: "Check indexing and compare individual searches, countries and devices before editing." };
  if (now.position && before.position && now.impressions && before.impressions) {
    const lost = now.position - before.position;
    const shown = now.impressions / before.impressions;
    const rateChange = (now.clicks / before.clicks) / shown;
    if (shown >= 2) return unclear; // shown for more searches, so the average position says little
    if (lost >= (before.position <= 3 ? 0.5 : 2)) return rateChange >= 0.95 ? unclear : {
      signal: "Average position fell",
      advice: "Compare the results ahead of you for the searches that fell. Correct outdated facts and answer missing questions. If another page on your own site already does that well, merge the useful parts and redirect to it.",
    };
    // How much of the loss would fewer impressions explain at the old click rate?
    const share = (1 - shown) / (1 - now.clicks / before.clicks);
    if (Math.abs(lost) <= 1 && share >= 2 / 3) return {
      signal: "Fewer impressions at a similar position explain most of the loss. Demand may have fallen.",
      advice: "Check seasonal interest in these searches and whether people use new words for the topic. Retire the page only if the offer has ended and the page no longer helps anyone.",
    };
    if (Math.abs(lost) <= 1 && share <= 1 / 3) {
      const rate = (p: Page) => (p.clicks / p.impressions).toLocaleString("en", { style: "percent", maximumSignificantDigits: 3 });
      return {
        signal: `Click rate fell from ${rate(before)} to ${rate(now)} at a similar position. Changes in impressions explain little of the loss.`,
        advice: "Look at the title and description Google shows for these searches, and what else appears above the link. Make the benefit clear and deliver it on the page.",
      };
    }
  }
  return unclear;
}

type Filters = NonNullable<SearchAnalyticsArgs["dimensionFilters"]>;
const position = (r: AnalyticsRow) => r.position ? round(r.position, 1) : null;

async function fallingQueries(siteUrl: string, urls: string[], filters: Filters, current: Window, previous: Window, signal: AbortSignal) {
  const expression = urls.length === 1 ? urls[0] : "^(" + urls.map((u) => u.replace(/[.*+?^$(){}|[\]\\]/g, "\\$&")).join("|") + ")$";
  const read = (range: Window) => allSearchRows({
    siteUrl, ...range, dimensions: ["query"],
    dimensionFilters: [...filters, { dimension: "page", operator: urls.length === 1 ? "equals" : "includingRegex", expression }],
  }, signal);
  const [now, before] = await Promise.all([read(current), read(previous)]);
  const byQuery = new Map(now.map((r) => [r.keys?.[0], r]));
  const numbers = (r: AnalyticsRow) => ({ clicks: r.clicks, impressions: r.impressions ?? null, position: position(r) });
  const fallen = [], missing = [];
  for (const r of before) {
    const query = r.keys?.[0];
    if (!query || !r.clicks) continue;
    const row = byQuery.get(query);
    if (row?.clicks == null) missing.push({ query, before: numbers(r), now: "no longer reported by Google" });
    else if (row.clicks < r.clicks) fallen.push({ query, before: numbers(r), now: numbers(row), clicksLost: r.clicks - row.clicks });
  }
  return [...fallen.sort((a, b) => b.clicksLost - a.clicksLost).slice(0, 3), ...missing.slice(0, 3)];
}

interface Small {
  page: string;
  clicks: { before: number; now: number | null };
  clicksLost: number;
}

const FORMER_LIMIT = 50;
const looked = new Map<string, { at: number; records: Crawl["records"]; blocked: Set<string> }>();

/** Look up old addresses once per half hour, so the next page of results shows the same list. */
async function former(siteUrl: string, crawl: Crawl, ask: string[], signal: AbortSignal) {
  const key = [siteUrl, crawl.crawledAt, ...ask].join("\n");
  let known = looked.get(key);
  if (!known || Date.now() - known.at > 1_800_000) {
    const records = { ...crawl.records };
    const blocked = await checkFormerPages(siteUrl, records, ask, AbortSignal.any([signal, AbortSignal.timeout(10_000)]));
    known = { at: Date.now(), records, blocked };
    looked.clear(); // one list at a time is enough for paging
    looked.set(key, known);
  }
  for (const [url, r] of Object.entries(known.records)) crawl.records[url] ??= r;
  return known.blocked;
}

async function compare(siteUrl: string, crawl: Crawl, dates: Map<string, Stamp[]>, signal: AbortSignal) {
  const { window: current, previous: preceding } = reportWindows({ days: DAYS }, await latestFinalDay(siteUrl));
  const lastYear = reportWindows({ days: DAYS }, yearBefore(current.endDate)).window;
  const { dimensionFilters, hostsLeftOut } = await siteTrafficScope(siteUrl, current, { startDate: lastYear.startDate, endDate: preceding.endDate });
  const args = { siteUrl, dimensionFilters };
  const history = await allSearchRows({ ...args, startDate: lastYear.startDate, endDate: current.endDate, dimensions: ["date"] }, signal);
  const first = history.map((r) => r.keys?.[0]).sort()[0];
  // Google leaves out days on which a small site was not shown, so a few missing days don't mean the site is newer.
  const covers = (range: Window) => !!first && daysBetween(range.startDate, first) <= QUIET_DAYS;
  if (!covers(preceding)) return { note: `Google's numbers for this site start ${first ? `on ${first}` : "later"}. Comparing two periods of ${DAYS} days needs numbers from ${preceding.startDate}.` };

  const notes = new Set<string>();
  const read = async (range: Window) => {
    const [rows, total] = await Promise.all([
      allSearchRows({ ...args, ...range, dimensions: ["page"] }, signal),
      // The list does not need the site's total, so a slow answer must not hold it up.
      Promise.race([runSearchAnalytics({ ...args, ...range }, signal), new Promise<null>((done) => { setTimeout(done, 15_000, null).unref(); })]).catch(() => null),
    ]);
    if (!total) notes.add("Google did not give the site's total in time.");
    const clicks = total?.rows?.[0]?.clicks ?? null;
    if (rows.length >= 50_000) notes.add("Google returned at least 50,000 rows.");
    if (clicks && rows.reduce((n, r) => n + (r.clicks ?? 0), 0) < 0.95 * clicks) {
      notes.add("Page clicks fall short of the site total.");
    }
    return { range, rows, clicks };
  };
  const [now, prior, year] = await Promise.all([read(current), read(preceding), covers(lastYear) ? read(lastYear).catch(() => null) : null]);
  if (notes.size) notes.add("Some pages may be missing.");
  const main = year?.rows.length ? year : prior;
  const matters = (before: number, after: number) => before - after > 2 * Math.sqrt(before + after);
  const counts = (before: number, after: number) => before >= MIN_CLICKS && matters(before, after) &&
    ((before - after) / before >= LARGE_CHANGE || before - after >= BIG_LOSS);
  const weigh = () => {
    const { group, record, unread } = pageGroups(crawl);
    const [pages, previous, annual] = [now.rows, prior.rows, year?.rows ?? []].map(group);
    const fallen = [], recent: Small[] = [], small: Small[] = [], other = { before: 0, now: 0 };
    for (const key of new Set([...annual.keys(), ...previous.keys(), ...pages.keys()])) {
      const row = pages.get(key);
      const useYear = !!annual.get(key)?.clicks;
      const was = useYear ? annual.get(key)! : previous.get(key);
      const after = row?.clicks ?? 0;
      if (was && counts(was.clicks, after)) {
        fallen.push({ was, row, useYear, clicksLost: was.clicks - after });
        continue;
      }
      other.before += (main === prior ? previous : annual).get(key)?.clicks ?? 0;
      other.now += after;
      const line = (p: Page) => ({ page: p.urls[0], clicks: { before: p.clicks, now: row?.clicks ?? null }, clicksLost: p.clicks - after });
      const before = previous.get(key);
      if (useYear && before && counts(before.clicks, after)) recent.push(line(before));
      else if (was && matters(was.clicks, after)) small.push(line(was));
    }
    for (const list of [fallen, recent, small]) list.sort((a, b) => b.clicksLost - a.clicksLost);
    return { fallen, recent, small, other, record, unread };
  };

  // An old address that is not in the crawl may have moved. Look before calling its clicks lost.
  let result = weigh();
  // Small ones count too, because several can lead to one page.
  const byUrl = (rows: AnalyticsRow[] = []) => new Map(rows.map((r) => [r.keys?.[0], r.clicks ?? 0]));
  const [nowBy, priorBy, yearBy] = [now.rows, prior.rows, year?.rows].map(byUrl);
  const lost = (url: string) => Math.max(priorBy.get(url) ?? 0, yearBy.get(url) ?? 0) - (nowBy.get(url) ?? 0);
  // Against each period on its own: a gain on last year must not disappear behind a steady last quarter.
  const change = (url: string) => Math.max(...[priorBy, ...(year ? [yearBy] : [])].map((before) => Math.abs((before.get(url) ?? 0) - (nowBy.get(url) ?? 0))));
  const absent = [...new Set([...priorBy.keys(), ...yearBy.keys(), ...nowBy.keys()])]
    .filter((url): url is string => !!url && !crawl.records[url] && (lost(url) >= WORTH_A_LOOK || (change(url) >= WORTH_A_LOOK && result.unread(url))))
    .sort((a, b) => change(b) - change(a));
  const blocked = crawl.crawledAt && absent.length ? await former(siteUrl, crawl, absent.slice(0, FORMER_LIMIT), signal) : new Set<string>();
  const followed = absent.filter((url) => crawl.records[url] || blocked.has(url)).length;
  if (absent.length) result = weigh();
  const { fallen, recent, small, other, record } = result;
  const losses = fallen.map(({ was, row, useYear, clicksLost }) => {
    if (!row) notes.add("For missing rows, clicks lost means the clicks previously reported. Current clicks are unknown.");
    const baseline = useYear ? year! : prior;
    const page = was.urls[0];
    const r = blocked.has(page) ? undefined : record(page);
    const urls = [...new Set([...was.urls, ...(row?.urls ?? [])])];
    const redirected = urls.filter((url) => url !== page && crawl.records[url]?.redirectChain?.length && spelling(url) !== spelling(page));
    const lastChange = edit(r);
    const ageDaysAtCrawl = lastChange && r ? daysBetween(lastChange.date, r.fetchedAt) : undefined;
    const similar = row && baseline.clicks && now.clicks != null && Math.abs(clicksLost / was.clicks - (1 - now.clicks / baseline.clicks)) <= 0.1;
    return {
      page, comparison: useYear ? "last year" : "preceding 90 days", clicksLost, clicks: { before: was.clicks, now: row?.clicks ?? null },
      impressions: { before: was.impressions, now: row?.impressions ?? null },
      position: { before: position(was), now: row ? position(row) : null },
      ...(redirected.length && { includes: `Clicks of ${redirected.length} old address${redirected.length === 1 ? "" : "es"} that now lead${redirected.length === 1 ? "s" : ""} to the same page.` }),
      ...(similar && { siteTrend: "Clicks fell about as much as on the whole site." }),
      lastChange: lastChange ?? "not known", ageDaysAtCrawl,
      ...(r?.fetchedAt && { checkedDaysAgo: ageInDays(r.fetchedAt) }),
      ...(lastChange && ageInDays(lastChange.date) < 180 && { age: "edited recently" }),
      sitemapLastmod: dates.get(r?.url ?? page),
      ...diagnosis(r, crawl.records, blocked.has(page), was, row),
      urls, previous: baseline.range,
    };
  });
  const unchecked = fallen.filter(({ was: { urls: [url] } }) => {
    const r = record(url);
    return !r?.status || r.error || [401, 403, 429].includes(r.status);
  }).length;
  if (crawl.crawledAt && followed < absent.length) notes.add(`We could follow ${followed} of ${absent.length} addresses that are not in the crawl. Pages in this list that were not checked may have moved.`);
  const mixed = main !== prior && losses.some((p) => p.previous === preceding);
  const why = !covers(lastYear) ? `Google's numbers for this site start on ${first}, so last year can't be compared.`
    : !year ? "Could not read last year's numbers." : "Google returned no pages last year.";
  const summary = {
    windows: { current, previous: main.range, ...(mixed && { preceding }),
      comparison: main === prior ? `${why} Using the preceding 90 days. Seasonal demand can distort the comparison.`
        : "The same season last year. Holidays and search habits can shift." + (mixed ? " Pages without enough clicks last year use the preceding 90 days, which can reflect seasonal demand." : "") },
    siteClicks: { before: main.clicks, now: now.clicks }, ...(mixed && { precedingSiteClicks: prior.clicks }), hostsLeftOut,
    ...await updateCaveat(mixed ? preceding.startDate : current.startDate, current.endDate, main.range),
    criteria: `At least ${MIN_CLICKS} clicks before and a loss of at least ${LARGE_CHANGE * 100}% or ${BIG_LOSS} clicks, and more than chance explains.`,
    otherPages: `All ${fallen.length ? "other " : ""}pages together went from ${other.before.toLocaleString("en")} to ${other.now.toLocaleString("en")} clicks.`,
    ...(small.length && { largestFallsAmongOthers: small.slice(0, 3) }),
    ...(recent.length && { recentFalls: {
      note: `${recent.length} page${recent.length === 1 ? "" : "s"} did not fall enough against last year to be listed, but fell from the preceding 90 days. That can be the season.`,
      pages: recent.slice(0, 3),
    } }),
    unchecked, note: [...notes].join(" ") || undefined,
  };
  return { summary, losses, current, dimensionFilters };
}

async function declines(siteUrl: string, crawl: Crawl, dates: Map<string, Stamp[]>, limit: number, offset: number) {
  const signal = AbortSignal.timeout(40_000);
  const expired = new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
  const data = await Promise.race([compare(siteUrl, crawl, dates, signal), expired]);
  if (!data) return { note: "Search Console did not return the comparison within 40 seconds." };
  if (!data.losses) return data;
  const { summary, losses, current, dimensionFilters } = data;
  const rows = losses.slice(offset, offset + limit);
  const details = new Map<string, Awaited<ReturnType<typeof fallingQueries>>>();
  for (let i = 0; i < rows.length && !signal.aborted; i += 5) {
    const batch = rows.slice(i, i + 5).map(async ({ page, urls, previous }) => {
      const queries = await fallingQueries(siteUrl, urls, dimensionFilters, current, previous, signal).catch(() => null);
      if (queries) details.set(page, queries);
    });
    await Promise.race([Promise.all(batch), expired]);
  }
  return {
    ...summary, total: losses.length, ...(offset + limit < losses.length && { nextOffset: offset + limit }),
    pages: rows.map(({ urls, previous, ...row }) => ({ ...row, ...(urls.length > 1 && { addresses: urls }), fallingQueries: details.get(row.page) })),
    missingSearchDetail: rows.filter((r) => !details.has(r.page)).map((r) => r.page),
    queryNote: "Up to three falling searches and three no longer reported per page. Google hides some searches.",
  };
}

export async function fadingPages(siteUrl: string, limit = 10, offset = 0) {
  const crawl = latestCrawl(siteUrl);
  const { dates, sitemaps } = checkSitemaps(crawl, loadPreviousCrawl(siteUrl));
  const crawledAt = Object.values(crawl.records).map((r) => r.fetchedAt).sort()[0];
  const age = crawledAt && ageInDays(crawledAt);
  const note = [
    !crawl.crawledAt ? "Run crawl_site to check page and sitemap dates."
      : !crawl.sitemapDates ? "This crawl predates date checks. Run crawl_site with reset: true."
      : !crawl.done ? "This crawl is a sample. Continue crawl_site for more pages." : "",
    age && age > 30 ? `The crawl is ${age} days old. Run crawl_site with reset: true to check again.` : "",
  ].filter(Boolean).join(" ") || undefined;
  const search = hasToken()
    ? await declines(siteUrl, crawl, dates, limit, offset).catch((e) => ({ note: `Could not read Search Console. ${(e as Error).message}` }))
    : { note: "Sign in to Search Console to check for lost clicks." };
  return { siteUrl, crawledAt, note, sitemaps, search, advice: "Changing only the date does not help." };
}
