import { hasToken } from "./auth.js";
import { reportWindows, yearBefore, type Window } from "./clientreport.js";
import { latestCrawl, loadPreviousCrawl, type Crawl } from "./crawl.js";
import { allSearchRows, latestFinalDay, round, type AnalyticsRow, type SearchAnalyticsArgs } from "./gsc.js";
import { updateCaveat } from "./ranking.js";
import { LARGE_CHANGE, MIN_CLICKS, siteTrafficScope } from "./traffic.js";

const DAYS = 90;
const OLD_DAYS = 180;
const daysBetween = (start: string, end: string) => Math.floor((Date.parse(end) - Date.parse(start)) / 86_400_000);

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
  const findings = maps.flatMap(({ url, lastmod, readOn, pages }) => {
    const old = before.get(url);
    const entries = Object.entries(lastmod);
    datedEntries += entries.length;
    const same = pages >= 3 && pages === entries.length && new Set(Object.values(lastmod)).size === 1 &&
      entries.some(([page, date]) => crawl.records[page]?.modified?.date !== date);
    const issues = new Map<string, string[]>();
    for (const [page, date] of entries) {
      const modified = crawl.records[page]?.modified;
      const reasons = [];
      if (date > readOn) reasons.push("In the future when read");
      if (same) reasons.push("Every page checked has the same date");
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
        page, lastmod: lastmod[page], pageModified: crawl.records[page]?.modified ?? "not known",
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

function age(crawl: Crawl, page: string, stamps: Stamp[]) {
  const record = crawl.records[page];
  const sitemap = stamps[0];
  const reliable = record?.modified !== null && sitemap && stamps.every((s) => !s.suspect && s.date === sitemap.date);
  const change = record?.modified ?? (reliable ? { date: sitemap.date, source: "sitemap lastmod" } : undefined);
  const readOn = record?.modified ? record.fetchedAt : sitemap?.readOn;
  return {
    lastChange: change ?? "not known",
    ageDaysAtCrawl: change && readOn ? daysBetween(change.date, readOn) : undefined,
    ...(stamps.length && { sitemapLastmod: stamps }),
  };
}

function explain(before: AnalyticsRow, now: AnalyticsRow) {
  if (now.position && before.position && now.impressions && before.impressions) {
    const lost = now.position - before.position;
    const shown = now.impressions / before.impressions;
    if (lost >= 2) return {
      signal: "Average position fell",
      advice: "Compare the results now ahead of you for the searches that fell. Correct outdated facts and answer missing questions. If another page already does that well, merge the useful parts and redirect to it.",
    };
    if (Math.abs(lost) <= 1 && shown <= 0.8) return {
      signal: "Fewer impressions at a similar position. Demand may have fallen.",
      advice: "Check seasonal interest in these searches and whether people use new words for the topic. Retire the page only if the offer has ended and the page no longer helps anyone.",
    };
    if (Math.abs(lost) <= 1 && shown >= 0.9 && shown <= 1.1) {
      const rate = (r: AnalyticsRow) => (r.clicks! / r.impressions!).toLocaleString("en", { style: "percent", maximumSignificantDigits: 3 });
      return {
        signal: `Click rate fell from ${rate(before)} to ${rate(now)} at a similar position and number of impressions.`,
        advice: "Look at the title and description Google shows for these searches, and what else appears above the link. Make the benefit clear and deliver it on the page.",
      };
    }
  }
  return {
    signal: "The numbers do not point to one reason",
    advice: "Check indexing and compare the individual searches, countries and devices before editing.",
  };
}

async function fallingQueries(siteUrl: string, page: string, filters: SearchAnalyticsArgs["dimensionFilters"], current: Window, previous: Window) {
  const read = (range: Window) => allSearchRows({
    siteUrl, ...range, dimensions: ["query"],
    dimensionFilters: [...(filters ?? []), { dimension: "page", operator: "equals", expression: page }],
  });
  try {
    const [now, before] = await Promise.all([read(current), read(previous)]);
    const clicks = new Map(now.map((r) => [r.keys?.[0], r.clicks]));
    // Google hides some searches. A missing row is not evidence of zero clicks.
    return before.flatMap((r) => {
      const query = r.keys?.[0];
      const count = clicks.get(query);
      if (!query || count == null || !r.clicks || r.clicks <= count) return [];
      return [{ query, before: r.clicks, now: count, clicksLost: r.clicks - count }];
    }).sort((a, b) => b.clicksLost - a.clicksLost).slice(0, 3);
  } catch {
    return null;
  }
}

async function declines(siteUrl: string, crawl: Crawl, dates: Map<string, Stamp[]>, limit: number) {
  const { window: current, previous: preceding } = reportWindows({ days: DAYS }, await latestFinalDay(siteUrl));
  const lastYear = reportWindows({ days: DAYS }, yearBefore(current.endDate)).window;
  const baseline = async (previous: Window) => {
    const scope = await siteTrafficScope(siteUrl, current, previous);
    const read = (range: Window) => allSearchRows({ siteUrl, ...range, dimensions: ["page"], dimensionFilters: scope.dimensionFilters });
    return { previous, scope, read, before: await read(previous) };
  };
  const year = await baseline(lastYear).catch(() => null);
  const { previous, scope, read, before } = year?.before.some((r) => r.impressions) ? year : await baseline(preceding);
  const now = await read(current);
  const windows = {
    current, previous,
    comparison: previous === lastYear
      ? "The same season last year. Holidays and search habits can still shift."
      : `The preceding ${DAYS} days. Last year's numbers were unavailable, so seasonal demand can distort the comparison.`,
  };
  if (!before.some((r) => r.impressions) || !now.some((r) => r.impressions)) {
    return { windows, note: "Search Console has no impressions for one of these periods. There is no reliable comparison." };
  }

  const currentPages = new Map(now.map((r) => [r.keys?.[0], r]));
  const missing = [];
  const losses = [];
  for (const was of before) {
    const page = was.keys?.[0];
    if (!page || !was.clicks || was.clicks < MIN_CLICKS) continue;
    const row = currentPages.get(page);
    if (row?.clicks == null) {
      missing.push({ page, clicksBefore: was.clicks });
      continue;
    }
    const clicksLost = was.clicks - row.clicks;
    if (clicksLost / was.clicks < LARGE_CHANGE) continue;
    const evidence = age(crawl, page, dates.get(page) ?? []);
    if (evidence.ageDaysAtCrawl !== undefined && evidence.ageDaysAtCrawl < OLD_DAYS) continue;
    const position = (r: AnalyticsRow) => r.position ? round(r.position, 1) : null;
    losses.push({
      page, clicksLost, clicks: { before: was.clicks, now: row.clicks },
      impressions: { before: was.impressions, now: row.impressions },
      position: { before: position(was), now: position(row) },
      ...evidence, ...explain(was, row),
    });
  }
  losses.sort((a, b) => b.clicksLost - a.clicksLost);
  const dated = losses.filter((r) => r.ageDaysAtCrawl !== undefined);
  const unknown = losses.filter((r) => r.ageDaysAtCrawl === undefined);
  const withQueries = async (rows: typeof dated) => {
    const result = [];
    for (const row of rows) {
      const queries = await fallingQueries(siteUrl, row.page, scope.dimensionFilters, current, previous);
      result.push({ ...row, fallingQueries: queries ?? "Search Console could not return this page's searches." });
    }
    return result;
  };
  return {
    windows, hostsLeftOut: scope.hostsLeftOut, previousHostsLeftOut: scope.previousHostsLeftOut,
    ...await updateCaveat(current.startDate, current.endDate, previous),
    criteria: `At least ${MIN_CLICKS} clicks before, down at least ${LARGE_CHANGE * 100}%. Pages with a reported edit at least ${OLD_DAYS} days before the crawl appear first. Server and sitemap dates can reflect a rebuild. Age alone cannot explain the loss.`,
    total: dated.length, pages: await withQueries(dated.slice(0, limit)),
    ageUnknown: { total: unknown.length, pages: await withQueries(unknown.slice(0, Math.max(0, limit - dated.length))) },
    ...(missing.length && { noCurrentRow: { total: missing.length, examples: missing.slice(0, 3), advice: "Check indexing. A missing page row does not prove zero clicks." } }),
    queryNote: "Only searches reported in both periods can show a measured loss. Google hides some searches.",
  };
}

export async function fadingPages(siteUrl: string, limit = 10) {
  const crawl = latestCrawl(siteUrl);
  const { dates, sitemaps } = checkSitemaps(crawl, loadPreviousCrawl(siteUrl));
  const note = !crawl.crawledAt ? "Run crawl_site to check page and sitemap dates."
    : !crawl.sitemapDates ? "This crawl predates date checks. Run crawl_site with reset: true."
    : !crawl.done ? "This crawl is a sample. Continue crawl_site for more pages." : undefined;
  const search = hasToken()
    ? await declines(siteUrl, crawl, dates, limit).catch((e) => ({ note: `Could not read Search Console. ${(e as Error).message}` }))
    : { note: "Sign in to Search Console to check for lost clicks." };
  return { siteUrl, crawledAt: crawl.crawledAt, note, sitemaps, search, advice: "Changing only the date does not help." };
}
