import { assertOnSite, gscClient, allSearchRows, daysAgo, propertyFor, submittedSitemaps } from "./gsc.js";
import { alone, readSiteJson, writeSiteJson, quotaUsedToday, takeQuota } from "./cache.js";
import { boundaryFor, fetchText, extractLocs } from "./util/web.js";

const COVERAGE_UA = "searchlight coverage crawler";

/**
 * Reconstructs the "Page indexing" report the GSC API will not export in bulk.
 * Candidate URLs come from sitemaps + the analytics `page` dimension; each is
 * inspected via the URL Inspection API (2,000/day per property), cached, and
 * bucketed by coverageState. The crawl is resumable across calls and days.
 * See SPEC §7.
 */
export const URL_INSPECTION_DAILY_QUOTA = 2000;
const DAY_MS = 86400000;
const FRESH_MS = 3600000; // never inspect twice within the hour, so a run with maxAgeDays 0 can be resumed
export const DEFAULT_MAX_AGE_DAYS = 30; // re-inspect a URL after this long
const CANDIDATE_TTL_MS = DAY_MS; // refresh the candidate list after 24h
const CANDIDATE_CAP = 50000;

export interface InspectionRecord {
  url: string;
  verdict: string | null; // PASS = on Google
  coverageState: string | null; // e.g. "Crawled - currently not indexed"
  robotsTxtState: string | null;
  indexingState: string | null;
  pageFetchState: string | null;
  googleCanonical: string | null;
  userCanonical: string | null;
  lastCrawlTime: string | null;
  crawledAs: string | null;
  sitemap: string[] | null;
  inspectedAt: string;
}

type CoverageCache = Record<string, InspectionRecord>;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Recursively expand a sitemap (handles sitemap-index files) into page URLs. */
async function fetchSitemapUrls(
  sitemapUrl: string,
  depth: number,
  acc: Set<string>
): Promise<void> {
  if (depth > 2 || acc.size >= CANDIDATE_CAP) return;
  let xml: string;
  try {
    xml = await fetchText(sitemapUrl, COVERAGE_UA);
  } catch {
    return;
  }
  const isIndex = /<sitemapindex[\s>]/i.test(xml);
  const locs = extractLocs(xml);
  if (isIndex) {
    for (const child of locs) {
      if (acc.size >= CANDIDATE_CAP) break;
      await fetchSitemapUrls(child, depth + 1, acc);
    }
  } else {
    for (const u of locs) {
      if (acc.size >= CANDIDATE_CAP) break;
      acc.add(u);
    }
  }
}

/** Union of sitemap URLs and URLs seen in the last ~90 days of analytics. */
export async function collectCandidates(siteUrl: string, deferredSitemaps?: Set<string>, signal?: AbortSignal): Promise<string[]> {
  const set = new Set<string>();
  let sitemapError: unknown;

  try {
    for (const s of await submittedSitemaps(siteUrl, signal)) {
      if (!s.path) continue;
      if (deferredSitemaps) deferredSitemaps.add(s.path); // The live crawler saves its own sitemap queue.
      else await fetchSitemapUrls(s.path, 0, set);
    }
  } catch (e) {
    sitemapError = e; // analytics still contributes
  }

  try {
    signal?.throwIfAborted();
    const rows = await allSearchRows({
      siteUrl,
      startDate: daysAgo(92),
      endDate: daysAgo(2),
      dimensions: ["page"],
    }, signal);
    for (const r of rows) if (r.keys?.[0]) set.add(r.keys[0]);
  } catch (e) {
    if (sitemapError) throw e; // nothing could be read, so don't call it up to date
  }

  return [...set].filter(boundaryFor(siteUrl));
}

/** Google's full answer about one URL, counted against the daily quota of its property like every other inspection. */
export async function inspectUrl(siteUrl: string, inspectionUrl: string, languageCode = "en-US") {
  assertOnSite(siteUrl, inspectionUrl);
  const property = await propertyFor(siteUrl);
  const gsc = await gscClient();
  if (!takeQuota(property, 1, URL_INSPECTION_DAILY_QUOTA)) {
    throw new Error(`Google allows ${URL_INSPECTION_DAILY_QUOTA} inspections a day for ${property}, and today's are used. Try again tomorrow.`);
  }
  const res = await gsc.urlInspection.index.inspect({ requestBody: { siteUrl: property, inspectionUrl, languageCode } });
  return res.data.inspectionResult ?? {};
}

async function inspectOne(siteUrl: string, url: string): Promise<InspectionRecord> {
  const gsc = await gscClient();
  const res = await gsc.urlInspection.index.inspect({
    requestBody: { siteUrl: await propertyFor(siteUrl), inspectionUrl: url },
  });
  const r = res.data.inspectionResult?.indexStatusResult ?? {};
  return {
    url,
    verdict: r.verdict ?? null,
    coverageState: r.coverageState ?? null,
    robotsTxtState: r.robotsTxtState ?? null,
    indexingState: r.indexingState ?? null,
    pageFetchState: r.pageFetchState ?? null,
    googleCanonical: r.googleCanonical ?? null,
    userCanonical: r.userCanonical ?? null,
    lastCrawlTime: r.lastCrawlTime ?? null,
    crawledAs: r.crawledAs ?? null,
    sitemap: r.sitemap ?? null,
    inspectedAt: new Date().toISOString(),
  };
}

export function loadCoverage(siteUrl: string): CoverageCache {
  return readSiteJson<CoverageCache>(siteUrl, "coverage.json", {});
}

export interface RefreshProgress {
  siteUrl: string;
  inspectedThisRun: number;
  errors: number;
  totalCandidates: number;
  totalInspected: number;
  pendingAfter: number;
  quotaUsedToday: number;
  quotaPerDay: number;
  quotaRemaining: number;
  candidatesRefreshed: boolean;
  note: string;
}

const IN_WORK = "inspecting.json"; // the addresses some run is asking Google about, with the time it started
const IN_WORK_MS = 2 * 60_000; // after that the run was stopped halfway

interface SiteMeta {
  lastCandidateRefresh?: string;
  lastInspectRefresh?: string;
}

/**
 * Advance the crawl by up to `maxUrls`, within today's quota. Resumable. Inspects new URLs first, then every cached
 * one older than `maxAgeDays`, also when it has left the sitemap and analytics: its old answer still counts in the report.
 */
export async function refreshCoverage(
  siteUrl: string,
  maxUrls = 100,
  maxAgeDays = DEFAULT_MAX_AGE_DAYS
): Promise<RefreshProgress> {
  const readMeta = () => readSiteJson<SiteMeta>(siteUrl, "meta.json", {});
  const saveMeta = (change: SiteMeta) => alone(siteUrl, "coverage", () => writeSiteJson(siteUrl, "meta.json", { ...readMeta(), ...change }));
  const meta = readMeta();
  let candidates = readSiteJson<string[]>(siteUrl, "candidates.json", []);
  let candidatesRefreshed = false;
  const candAge = meta.lastCandidateRefresh
    ? Date.now() - Date.parse(meta.lastCandidateRefresh)
    : Infinity;
  if (candidates.length === 0 || candAge > CANDIDATE_TTL_MS) {
    candidates = await collectCandidates(siteUrl);
    writeSiteJson(siteUrl, "candidates.json", candidates);
    saveMeta({ lastCandidateRefresh: new Date().toISOString() });
    candidatesRefreshed = true;
  }

  const property = await propertyFor(siteUrl); // Google counts per property, also when several sites share one
  const tried = new Set<string>(); // in this run
  const due = (cache: CoverageCache): string[] => {
    const now = Date.now();
    return [...new Set([...candidates, ...Object.keys(cache)])]
      .map((url) => ({ url, age: cache[url] ? now - Date.parse(cache[url].inspectedAt) : Infinity }))
      .filter(({ age }) => age > Math.max(maxAgeDays * DAY_MS, FRESH_MS))
      .sort((a, b) => (a.age === b.age ? 0 : b.age - a.age))
      .map(({ url }) => url);
  };
  /** Save what came back and pick the next addresses. One step, as another run may be busy with the same site. */
  const saveAndPick = (answers: InspectionRecord[], asked: string[], n: number): string[] =>
    alone(siteUrl, "coverage", () => {
      const cache = loadCoverage(siteUrl);
      for (const rec of answers) cache[rec.url] = rec;
      if (answers.length) writeSiteJson(siteUrl, "coverage.json", cache);
      const since = Date.now() - IN_WORK_MS;
      const inWork = Object.fromEntries(Object.entries(readSiteJson<Record<string, number>>(siteUrl, IN_WORK, {})).filter(([u, at]) => at > since && !asked.includes(u)));
      const next = n > 0 ? due(cache).filter((u) => !tried.has(u) && !(u in inWork)).slice(0, n) : [];
      for (const u of next) inWork[u] = Date.now();
      if (next.length || asked.length) writeSiteJson(siteUrl, IN_WORK, inWork);
      return next;
    });

  let inspected = 0;
  let errors = 0;
  const batchSize = 8;
  let wanted = saveAndPick([], [], Math.min(batchSize, maxUrls));
  while (wanted.length) {
    const batch = wanted.slice(0, takeQuota(property, wanted.length, URL_INSPECTION_DAILY_QUOTA)); // attempts count, not answers
    const t0 = Date.now();
    const results = await Promise.all(batch.map((u) => inspectOne(siteUrl, u).catch(() => null)));
    const answers = results.filter((rec) => rec !== null);
    for (const u of batch) tried.add(u);
    inspected += answers.length;
    errors += batch.length - answers.length;
    const usedUp = batch.length < wanted.length; // also by another run meanwhile
    const next = saveAndPick(answers, wanted, usedUp ? 0 : Math.min(batchSize, maxUrls - tried.size));
    const elapsed = Date.now() - t0;
    if (next.length && elapsed < 1000) await sleep(1000 - elapsed); // stay under 600/min
    wanted = next;
  }
  saveMeta({ lastInspectRefresh: new Date().toISOString() });
  const cache = loadCoverage(siteUrl);

  const usedNow = quotaUsedToday(property);
  const pendingAfter = due(cache).length;
  return {
    siteUrl,
    inspectedThisRun: inspected,
    errors,
    totalCandidates: candidates.length,
    totalInspected: Object.keys(cache).length,
    pendingAfter,
    quotaUsedToday: usedNow,
    quotaPerDay: URL_INSPECTION_DAILY_QUOTA,
    quotaRemaining: Math.max(0, URL_INSPECTION_DAILY_QUOTA - usedNow),
    candidatesRefreshed,
    note:
      pendingAfter > 0
        ? `${pendingAfter} URLs still pending — run refresh_coverage again to resume (up to ${URL_INSPECTION_DAILY_QUOTA}/day per site).`
        : "Coverage is fully up to date.",
  };
}

export interface CoverageBucket {
  state: string;
  count: number;
  sampleUrls: string[];
}

/** Group cached inspections into the Page-indexing buckets GSC shows. */
export function bucketCoverage(cache: CoverageCache): {
  totals: { indexed: number; notIndexed: number; totalInspected: number };
  buckets: CoverageBucket[];
} {
  const records = Object.values(cache);
  const byState = new Map<string, InspectionRecord[]>();
  let indexed = 0;
  let notIndexed = 0;
  for (const r of records) {
    const state = r.coverageState ?? "Unknown";
    if (!byState.has(state)) byState.set(state, []);
    byState.get(state)!.push(r);
    if (r.verdict === "PASS") indexed++;
    else notIndexed++;
  }
  const buckets = [...byState.entries()]
    .map(([state, recs]) => ({
      state,
      count: recs.length,
      sampleUrls: recs.slice(0, 10).map((x) => x.url),
    }))
    .sort((a, b) => b.count - a.count);
  return { totals: { indexed, notIndexed, totalInspected: records.length }, buckets };
}

export function pagesInBucket(
  cache: CoverageCache,
  state: string,
  limit: number,
  startRow: number
): { state: string; total: number; rows: InspectionRecord[] } {
  const all = Object.values(cache).filter((r) => (r.coverageState ?? "Unknown") === state);
  return { state, total: all.length, rows: all.slice(startRow, startRow + limit) };
}
