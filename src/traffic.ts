import { addSitemap, boundaryFor, isGone, isSitemap, loadCrawl, parseRobots, type CrawlRecord } from "./crawl.js";
import { allSearchRows, lastDays, type AnalyticsRow, type SearchAnalyticsArgs } from "./gsc.js";
import { PAGE_LIMIT, readText, requestSignal, siteDomainName } from "./util/web.js";

type Window = { startDate: string; endDate: string };
export type ExcludedHost = { host: string; impressions: number };

// The same threshold for calling out a change on a page and on a whole site.
export const MIN_CLICKS = 30;
export const LARGE_CHANGE = 0.33;

export function hostOf(url: string): string {
  try {
    return new URL(url).host.toLowerCase();
  } catch {
    return "";
  }
}

export function candidateHosts(siteUrl: string): string[] {
  const domain = siteDomainName(siteUrl);
  if (!domain) return [hostOf(siteUrl)].filter(Boolean);
  return [domain, "www." + domain];
}

async function probe(url: string) {
  try {
    const res = await fetch(url, {
      redirect: "manual",
      headers: { "User-Agent": "searchlight" },
      signal: requestSignal(),
    });
    const location = res.headers.get("location");
    const movedTo = res.status >= 300 && res.status < 400 && location && URL.canParse(location, url) ? new URL(location, url).host.toLowerCase() : undefined;
    return { status: res.status, body: res.status === 200 ? (await readText(res, PAGE_LIMIT)).text : "", movedTo };
  } catch {
    return { status: 0, body: "" };
  }
}

/** The address the site really lives on: the one its home page forwards to, or the one that answers. */
export async function liveHost(hosts: string[]): Promise<string> {
  const home = await probe(`https://${hosts[0]}/`);
  if (home.movedTo && hosts.includes(home.movedTo)) return home.movedTo;
  return home.status || hosts.length < 2 ? hosts[0] : hosts[1];
}

/** A redirect is reported separately, so every report uses the same readable sitemaps. */
export async function probeSitemaps(host: string) {
  const origin = `https://${host}`;
  const robots = await probe(origin + "/robots.txt");
  const rules = parseRobots(robots.body);
  const urls = new Set([origin + "/sitemap.xml", ...rules.sitemaps]);
  const readable: string[] = [];
  /** Whether the file is known: read, or refused or missing, which Google takes for a file without rules. */
  const robotsKnown = robots.status === 200 || (robots.status >= 400 && robots.status < 500 && robots.status !== 429);
  const unread = robotsKnown ? [] : [origin + "/robots.txt"]; // it can name more sitemaps
  let redirects = false;
  let silent = !robots.status; // something here got no answer at all
  for (const url of urls) {
    const sm = await probe(url);
    if (/<loc>/i.test(sm.body)) readable.push(url);
    else {
      if (sm.status >= 300 && sm.status < 400) redirects = true;
      if (!isGone(sm.status) && !isSitemap(sm.body)) unread.push(url);
      silent ||= !sm.status;
    }
  }
  return { robots, robotsKnown, rules, readable, redirects, unread, silent };
}

async function liveSitemapPages(siteUrl: string) {
  const pages = new Set<string>();
  const inSite = boundaryFor(siteUrl);
  await Promise.all(candidateHosts(siteUrl).map(async (host) => {
    const { readable } = await probeSitemaps(host);
    for (const url of readable) await addSitemap(url, pages, inSite);
  }));
  return pages;
}

/**
 * Hosts to leave out of the numbers: hidden from Google on purpose, and clicked by nobody in the last 28 days or in the
 * periods compared. A shop that was hidden last week still had its visitors last month.
 */
export async function siteTrafficScope(
  siteUrl: string,
  current: Window,
  previous?: Window,
  evidence?: { crawled: CrawlRecord[]; sitemapPages: Set<string> }
): Promise<{
  dimensionFilters: NonNullable<SearchAnalyticsArgs["dimensionFilters"]>;
  hostsLeftOut: ExcludedHost[];
  previousHostsLeftOut: ExcludedHost[];
}> {
  const none = { dimensionFilters: [], hostsLeftOut: [], previousHostsLeftOut: [] };
  if (!siteUrl.startsWith("sc-domain:")) return none;
  const read = (evidence?.crawled ?? Object.values(loadCrawl(siteUrl))).filter((r) => r.status === 200);
  const hidden = new Set(read.map((r) => hostOf(r.url)).filter(Boolean));
  for (const host of candidateHosts(siteUrl)) hidden.delete(host);
  for (const r of read) if (!r.noindex) hidden.delete(hostOf(r.url));
  if (!hidden.size) return none;
  const pages = evidence?.sitemapPages ?? await liveSitemapPages(siteUrl);
  for (const url of pages) hidden.delete(hostOf(url));
  if (!hidden.size) return none;

  const recent = lastDays(28);
  const readPages = (range: Window) => allSearchRows({ siteUrl, ...range, dimensions: ["page"] });
  try {
    const rows = await readPages(recent);
    for (const row of rows) if (row.clicks) hidden.delete(hostOf(row.keys?.[0] ?? ""));
    if (!hidden.size) return none;
    const [now, before] = await Promise.all([current, previous].map((range) =>
      !range ? [] : range.startDate === recent.startDate && range.endDate === recent.endDate ? rows : readPages(range)));
    for (const row of [...now, ...before]) if (row.clicks) hidden.delete(hostOf(row.keys?.[0] ?? ""));
    if (!hidden.size) return none;
    const counts = (data: AnalyticsRow[]) => {
      const totals = new Map([...hidden].map((host) => [host, 0]));
      for (const row of data) {
        const host = hostOf(row.keys?.[0] ?? "");
        if (hidden.has(host)) totals.set(host, totals.get(host)! + (row.impressions ?? 0));
      }
      return [...totals].map(([host, impressions]) => ({ host, impressions }));
    };
    return {
      dimensionFilters: [...hidden].map((host) => ({ dimension: "page", operator: "notContains", expression: `://${host}/` })),
      hostsLeftOut: counts(now),
      previousHostsLeftOut: previous ? counts(before) : [],
    };
  } catch {
    return none; // Without traffic evidence we cannot establish that nobody clicked.
  }
}
