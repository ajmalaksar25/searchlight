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
      if (old && old.readOn < readOn && date === readOn && old.lastmod[page] === old.readOn &&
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
        advice: "Check the edit history. A batch of real edits can share a date. Google uses lastmod when it can verify it is consistently accurate. Use the last significant change to content, links or structured data. Omit the date if you cannot tell.",
        source: "https://developers.google.com/search/docs/crawling-indexing/sitemaps/build-sitemap",
      }),
    },
  };
}

const spelling = (url: string) => place(normKey(url));

/** Count the same destination once, including its old addresses. Weight positions by impressions. */
function pageGroups(crawl: Crawl, clicked: Map<string, number>) {
  const aliases = new Map<string, CrawlRecord>();
  for (const r of Object.values(crawl.records)) {
    const key = spelling(r.url);
    if (!aliases.has(key) || r.status === 200) aliases.set(key, r);
  }
  const record = (url: string) => crawl.records[url] ?? aliases.get(spelling(url));
  const established = new Set<string>();
  for (const [url, clicks] of clicked) if (clicks >= MIN_CLICKS) established.add(spelling(url));
  const keyFor = (url: string) => {
    const r = record(url);
    const key = spelling(url);
    if (!r?.redirectChain?.length || r.redirectLoop) return key;
    const end = spelling(r.finalUrl);
    // A redirect to an established page cannot take credit for that page's own traffic.
    return end !== key && established.has(end) ? r.url : end;
  };
  const group = (rows: AnalyticsRow[]) => {
    const pages = new Map<string, Page>();
    for (const { keys, clicks, impressions, position } of rows) {
      const url = keys?.[0];
      if (!url || clicks == null) continue;
      const id = keyFor(url);
      const p = pages.get(id) ?? { urls: [], clicks: 0, impressions: 0, position: 0 };
      const n = impressions ?? 0;
      p.urls.push(url);
      p.clicks += clicks;
      if (n) p.position = position && p.position != null ? (p.position * p.impressions + position * n) / (p.impressions + n) : null;
      p.impressions += n;
      pages.set(id, p);
    }
    return pages;
  };
  return { record, group };
}

interface Page {
  urls: string[];
  clicks: number;
  impressions: number;
  position: number | null;
}

function diagnosis(r: CrawlRecord | undefined, records: Crawl["records"], blocked: boolean, before: Page, now?: Page) {
  const check = "Check the live address in Search Console and run crawl_site again before editing.";
  if (r?.redirectLoop) return { signal: "The address redirects in a loop.", advice: "Make the redirect go directly to a working page." };
  const moved = r?.redirectChain?.length;
  const prefix = moved ? `This address redirects to ${r.finalUrl}. ` : "";
  const end = moved ? records[r.finalUrl] : r;
  const status = end?.status ?? r?.finalStatus;
  if (!status || end?.error || (moved && !end && status === 200)) {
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
    if (shown >= 5) return unclear;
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
      runSearchAnalytics({ ...args, ...range }, signal),
    ]);
    const clicks = total.rows?.[0]?.clicks ?? null;
    if (rows.length >= 50_000) notes.add("Google returned at least 50,000 rows.");
    if (clicks && rows.reduce((n, r) => n + (r.clicks ?? 0), 0) < 0.95 * clicks) {
      notes.add("Page clicks fall short of the site total.");
    }
    return { range, rows, clicks };
  };
  const [now, prior, year] = await Promise.all([read(current), read(preceding), covers(lastYear) ? read(lastYear).catch(() => null) : null]);
  if (notes.size) notes.add("Some pages may be missing.");
  const main = year?.rows.length ? year : prior;
  const clicked = new Map<string, number>();
  for (const { keys, clicks } of [...(year?.rows ?? []), ...prior.rows]) {
    const url = keys?.[0];
    if (url && clicks) clicked.set(url, Math.max(clicks, clicked.get(url) ?? 0));
  }
  const absent = [...clicked.keys()].filter((url) => !crawl.records[url]).sort((a, b) => clicked.get(b)! - clicked.get(a)!);
  const budget = AbortSignal.any([signal, AbortSignal.timeout(20_000)]);
  const blocked = crawl.crawledAt && absent.length ? await checkFormerPages(siteUrl, crawl.records, absent, budget) : new Set<string>();
  const unchecked = [...clicked.keys()].filter((url) => {
    const r = crawl.records[url];
    return !r?.status || r.error || [401, 403, 429].includes(r.status);
  }).length;

  const { group, record } = pageGroups(crawl, clicked);
  const currentPages = group(now.rows);
  const previous = group(prior.rows);
  const annual = group(year?.rows ?? []);
  const losses = [];
  const small: { page: string; clicks: { before: number; now: number | null }; clicksLost: number }[] = [];
  for (const key of new Set([...annual.keys(), ...previous.keys()])) {
    const annualPage = annual.get(key);
    const precedingPage = previous.get(key);
    const useYear = annualPage && (annualPage.clicks >= MIN_CLICKS || !precedingPage?.clicks);
    const was = useYear ? annualPage : precedingPage;
    if (!was?.clicks) continue;
    const baseline = useYear ? year! : prior;
    const row = currentPages.get(key);
    const clicksLost = was.clicks - (row?.clicks ?? 0);
    if (clicksLost <= 0) continue;
    if (!row) notes.add("For missing rows, clicks lost means the clicks previously reported. Current clicks are unknown.");
    const fraction = clicksLost / was.clicks;
    if (was.clicks < MIN_CLICKS || (fraction < LARGE_CHANGE && clicksLost < BIG_LOSS) || clicksLost <= 2 * Math.sqrt(was.clicks + (row?.clicks ?? 0))) {
      small.push({ page: was.urls[0], clicks: { before: was.clicks, now: row?.clicks ?? null }, clicksLost });
      continue;
    }
    const page = was.urls[0];
    const r = blocked.has(page) ? undefined : record(page);
    const urls = [...new Set([...was.urls, ...(row?.urls ?? [])])];
    const lastChange = edit(r);
    const ageDaysAtCrawl = lastChange && r ? daysBetween(lastChange.date, r.fetchedAt) : undefined;
    const similar = row && baseline.clicks && now.clicks != null && Math.abs(fraction - (1 - now.clicks / baseline.clicks)) <= 0.1;
    losses.push({
      page, comparison: useYear ? "last year" : "preceding 90 days", clicksLost, clicks: { before: was.clicks, now: row?.clicks ?? null },
      impressions: { before: was.impressions, now: row?.impressions ?? null },
      position: { before: position(was), now: row ? position(row) : null },
      ...(similar && { siteTrend: "Clicks fell about as much as on the whole site." }),
      lastChange: lastChange ?? "not known", ageDaysAtCrawl,
      ...(r?.fetchedAt && { checkedDaysAgo: ageInDays(r.fetchedAt) }),
      ...(lastChange && ageInDays(lastChange.date) < 180 && { age: "edited recently" }),
      sitemapLastmod: dates.get(r?.url ?? page),
      ...diagnosis(r, crawl.records, blocked.has(page), was, row),
      urls, previous: baseline.range,
    });
  }
  losses.sort((a, b) => b.clicksLost - a.clicksLost);
  small.sort((a, b) => b.clicksLost - a.clicksLost);
  const smallClicks = small.reduce((n, p) => n + p.clicksLost, 0);
  const mixed = main !== prior && losses.some((p) => p.previous === preceding);
  const why = !covers(lastYear) ? `Google's numbers for this site start on ${first}, so last year can't be compared.`
    : !year ? "Could not read last year's numbers." : "Google returned no pages last year.";
  const summary = {
    windows: { current, previous: main.range, ...(mixed && { preceding }),
      comparison: main === prior ? `${why} Using the preceding 90 days. Seasonal demand can distort the comparison.`
        : "The same season last year. Holidays and search habits can shift." + (mixed ? " Pages without enough clicks last year use the preceding 90 days, which can reflect seasonal demand." : "") },
    siteClicks: { before: main.clicks, now: now.clicks }, ...(mixed && { precedingSiteClicks: prior.clicks }), hostsLeftOut,
    ...await updateCaveat(mixed ? preceding.startDate : current.startDate, current.endDate, main.range),
    criteria: `At least ${MIN_CLICKS} clicks before and a loss of at least ${LARGE_CHANGE * 100}% or ${BIG_LOSS} clicks. The loss must also exceed 2 times the square root of both click counts added together.`,
    smallerLosses: `${small.length.toLocaleString("en")} smaller page${small.length === 1 ? "" : "s"} lost ${smallClicks.toLocaleString("en")} clicks${small.length === 1 ? "" : " together"}.`,
    ...(small.length && { largestOfThese: small.slice(0, 3) }),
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
