import { hasToken } from "./auth.js";
import { reportWindows, yearBefore, type Window } from "./clientreport.js";
import { latestCrawl, loadPreviousCrawl, type Crawl, type CrawlRecord } from "./crawl.js";
import { allSearchRows, latestFinalDay, round, runSearchAnalytics, type AnalyticsRow, type SearchAnalyticsArgs } from "./gsc.js";
import { place } from "./crawlcompare.js";
import { normKey } from "./util/web.js";
import { updateCaveat } from "./ranking.js";
import { LARGE_CHANGE, MIN_CLICKS, siteTrafficScope } from "./traffic.js";

const DAYS = 90;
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
      if (entries.length >= 5 && counts.get(date)! >= entries.length * 0.9 && modified?.date !== date) {
        reasons.push("At least 90% of dated pages have the same date");
      }
      if (old && old.readOn < readOn && date === readOn && old.lastmod[page] === old.readOn && modified?.date !== date) {
        reasons.push("Matched the day of the crawl twice");
      }
      if (modified && daysBetween(modified.date, date) >= 30) reasons.push("At least 30 days newer than the page says");
      for (const reason of reasons) {
        if (!issues.has(reason)) issues.set(reason, []);
        issues.get(reason)!.push(page);
      }
      if (!dates.has(page)) dates.set(page, []);
      dates.get(page)!.push({ date, sitemap: url, readOn, suspect: !!reasons.length });
    }
    return [...issues].map(([reason, urls]) => ({
      sitemap: url, readOn, reason, count: urls.length,
      examples: urls.slice(0, 3).map((page) => ({
        page, lastmod: lastmod[page], pageModified: edit(crawl.records[page]) ?? "not known",
        ...(old?.lastmod[page] && { previous: { readOn: old.readOn, lastmod: old.lastmod[page] } }),
      })),
    }));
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
function pageGroups(crawl: Crawl) {
  const targets = new Map<string, string>();
  const records = new Map<string, CrawlRecord>();
  for (const r of Object.values(crawl.records)) {
    records.set(spelling(r.url), r);
    if (r.redirectLoop || !r.finalUrl) continue;
    for (const hop of r.redirectChain ?? []) targets.set(spelling(hop.url), spelling(r.finalUrl));
  }
  const record = (url: string) => crawl.records[url] ?? records.get(spelling(url));
  const group = (rows: AnalyticsRow[]) => {
    const pages = new Map<string, Page>();
    for (const { keys, clicks, impressions, position } of rows) {
      const url = keys?.[0];
      if (!url || clicks == null) continue;
      const key = spelling(url);
      const id = targets.get(key) ?? key;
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

function technical(r?: CrawlRecord) {
  if (!r) return;
  if (r.status >= 300 && r.status < 400) return {
    signal: `This address redirects to ${r.finalUrl}.`,
    advice: "Check that the destination works, is indexed and answers the same question. Update links to point straight there.",
  };
  if (r.status >= 400) return {
    signal: `The page returned HTTP ${r.status}.`,
    advice: r.status >= 500 ? "Check the server error and test the page again." : "Check whether the page was removed or moved. Restore it or redirect to its replacement if appropriate.",
  };
  if (r.noindex) return {
    signal: "The page asks Google to leave it out of search (noindex).",
    advice: "Check whether this was intentional. If the page should appear in search, remove noindex and check it in Search Console.",
  };
}

function explain(before: Page, now: Page) {
  if (now.position && before.position && now.impressions && before.impressions) {
    const lost = now.position - before.position;
    if (lost >= (before.position <= 3 ? 0.5 : 2)) return {
      signal: "Average position fell",
      advice: "Compare the results ahead of you for the searches that fell. Correct outdated facts and answer missing questions. If another page on your own site already does that well, merge the useful parts and redirect to it.",
    };
    // How much of the loss would fewer impressions explain at the old click rate?
    const share = (1 - now.impressions / before.impressions) / (1 - now.clicks / before.clicks);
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
  return { signal: "No single reason is clear.", advice: "Check indexing and compare individual searches, countries and devices before editing." };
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
  if (!first || first > preceding.startDate) return { note: "Search Console does not cover a complete earlier period. There is no reliable comparison yet." };

  const { group, record } = pageGroups(crawl);
  const read = async (range: Window) => {
    const [rows, total] = await Promise.all([
      allSearchRows({ ...args, ...range, dimensions: ["page"] }, signal),
      runSearchAnalytics({ ...args, ...range }, signal),
    ]);
    return { range, pages: group(rows), clicks: total.rows?.[0]?.clicks ?? null };
  };
  const [now, prior, year] = await Promise.all([read(current), read(preceding), first <= lastYear.startDate ? read(lastYear).catch(() => null) : null]);
  const main = year?.pages.size ? year : prior;
  if (!main.pages.size || !now.pages.size) return { note: "Search Console has no page data for one period. There is no reliable comparison." };
  const losses = [], missing = [];
  const candidates = new Map(prior.pages);
  for (const [key, page] of year?.pages ?? []) candidates.set(key, page);
  for (const [key, was] of candidates) {
    if (was.clicks < MIN_CLICKS) continue;
    const baseline = year?.pages.has(key) ? year : prior;
    const comparison = baseline === prior ? "preceding 90 days" : "last year";
    const page = was.urls[0];
    const r = record(page);
    const currentPage = now.pages.get(key);
    if (!currentPage) {
      missing.push({ page, comparison, clicksBefore: was.clicks, ...technical(r) });
      continue;
    }
    const clicksLost = was.clicks - currentPage.clicks;
    const fraction = clicksLost / was.clicks;
    if (fraction < LARGE_CHANGE || clicksLost <= 2 * Math.sqrt(was.clicks + currentPage.clicks)) continue;
    const urls = [...new Set([...was.urls, ...currentPage.urls])];
    const lastChange = edit(r);
    const ageDaysAtCrawl = lastChange && r ? daysBetween(lastChange.date, r.fetchedAt) : undefined;
    const similar = baseline.clicks && now.clicks != null && Math.abs(fraction - (1 - now.clicks / baseline.clicks)) <= 0.1;
    losses.push({
      page, comparison, clicksLost, clicks: { before: was.clicks, now: currentPage.clicks },
      impressions: { before: was.impressions, now: currentPage.impressions },
      position: { before: position(was), now: position(currentPage) },
      ...(similar && { siteTrend: "Clicks fell about as much as on the whole site." }),
      lastChange: lastChange ?? "not known", ageDaysAtCrawl,
      ...(ageDaysAtCrawl !== undefined && ageDaysAtCrawl < 180 && { age: "edited recently" }),
      sitemapLastmod: dates.get(r?.url ?? page),
      ...(technical(r) ?? technical(record(currentPage.urls[0])) ?? explain(was, currentPage)),
      urls, previous: baseline.range,
    });
  }
  losses.sort((a, b) => b.clicksLost - a.clicksLost);
  const mixed = main !== prior && losses.some((p) => p.previous === preceding);
  const summary = {
    windows: { current, previous: main.range, ...(mixed && { preceding }),
      comparison: main === prior ? "The preceding 90 days. Seasonal demand can distort the comparison."
        : "The same season last year. Holidays and search habits can shift." + (mixed ? " Pages missing last year use the preceding 90 days, which can reflect seasonal demand." : "") },
    siteClicks: { before: main.clicks, now: now.clicks }, ...(mixed && { precedingSiteClicks: prior.clicks }), hostsLeftOut,
    ...await updateCaveat(mixed ? preceding.startDate : current.startDate, current.endDate, main.range),
    criteria: `At least ${MIN_CLICKS} clicks before, down at least ${LARGE_CHANGE * 100}% and beyond normal counting noise. Age alone cannot explain the loss.`,
    ...(missing.length && { noCurrentRow: { total: missing.length, examples: missing.slice(0, 10), advice: "Check indexing. A missing row does not prove zero clicks." } }),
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
  const age = crawl.crawledAt && daysBetween(crawl.crawledAt, new Date().toISOString());
  const note = [
    !crawl.crawledAt ? "Run crawl_site to check page and sitemap dates."
      : !crawl.sitemapDates ? "This crawl predates date checks. Run crawl_site with reset: true."
      : !crawl.done ? "This crawl is a sample. Continue crawl_site for more pages." : "",
    age && age > 30 ? `The crawl is ${age} days old. Run crawl_site with reset: true to check again.` : "",
  ].filter(Boolean).join(" ") || undefined;
  const search = hasToken()
    ? await declines(siteUrl, crawl, dates, limit, offset).catch((e) => ({ note: `Could not read Search Console. ${(e as Error).message}` }))
    : { note: "Sign in to Search Console to check for lost clicks." };
  return { siteUrl, crawledAt: crawl.crawledAt, note, sitemaps, search, advice: "Changing only the date does not help." };
}
