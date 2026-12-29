import { addSitemap, boundaryFor, loadCrawl, parseRobots, type CrawlRecord } from "./crawl.js";
import { allSearchRows, lastDays, type SearchAnalyticsArgs } from "./gsc.js";
import { requestSignal } from "./util/web.js";

type Window = { startDate: string; endDate: string };
export type ExcludedHost = { host: string; impressions: number };

export function hostOf(url: string): string {
  try {
    return new URL(url).host.toLowerCase();
  } catch {
    return "";
  }
}

export function candidateHosts(siteUrl: string): string[] {
  if (!siteUrl.startsWith("sc-domain:")) return [hostOf(siteUrl)].filter(Boolean);
  const domain = siteUrl.slice("sc-domain:".length).toLowerCase();
  return [domain, "www." + domain];
}

async function probe(url: string) {
  try {
    const res = await fetch(url, {
      redirect: "manual",
      headers: { "User-Agent": "searchlight" },
      signal: requestSignal(),
    });
    return { status: res.status, body: res.status === 200 ? await res.text() : "" };
  } catch {
    return { status: 0, body: "" };
  }
}

/** A redirect is reported separately, so every report uses the same readable sitemaps. */
export async function probeSitemaps(host: string) {
  const origin = `https://${host}`;
  const robots = await probe(origin + "/robots.txt");
  const rules = parseRobots(robots.body);
  const urls = new Set([origin + "/sitemap.xml", ...rules.sitemaps]);
  const readable: string[] = [];
  let redirects = false;
  for (const url of urls) {
    const sm = await probe(url);
    if (/<loc>/i.test(sm.body)) readable.push(url);
    else if (sm.status >= 300 && sm.status < 400) redirects = true;
  }
  return { robots, rules, readable, redirects };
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

/** Use the same 28-day test for both periods. Count omitted impressions in each actual reporting window. */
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
    const counts = async (range?: Window) => {
      if (!range) return [];
      const data = range.startDate === recent.startDate && range.endDate === recent.endDate ? rows : await readPages(range);
      const totals = new Map([...hidden].map((host) => [host, 0]));
      for (const row of data) {
        const host = hostOf(row.keys?.[0] ?? "");
        if (hidden.has(host)) totals.set(host, totals.get(host)! + (row.impressions ?? 0));
      }
      return [...totals].map(([host, impressions]) => ({ host, impressions }));
    };
    const [hostsLeftOut, previousHostsLeftOut] = await Promise.all([counts(current), counts(previous)]);
    return {
      dimensionFilters: [...hidden].map((host) => ({ dimension: "page", operator: "notContains", expression: `://${host}/` })),
      hostsLeftOut,
      previousHostsLeftOut,
    };
  } catch {
    return none; // Without traffic evidence we cannot establish that nobody clicked.
  }
}
