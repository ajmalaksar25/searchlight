import { readSiteJson, writeSiteJson } from "./cache.js";
import { collectCandidates } from "./coverage.js";
import { analyzeHtml, hasRobotsDirective } from "./audit.js";
import { FETCH_TIMEOUT_MS, fetchText, extractLocs, parseRobotsGroups, robotsBlocks } from "./util/web.js";

/**
 * Direct-fetch recursive site crawler. Unlike coverage.ts (which inspects URLs
 * through the GSC URL-Inspection quota), this fetches the live site itself over
 * HTTP — no Google scope, no quota — and follows internal links to build a
 * site-wide picture: per-URL status, the FULL redirect chain (captured with a
 * manual-redirect loop, not the auto-following fetch), response headers
 * (so X-Robots-Tag is free), the parsed on-page signals, and the internal-link
 * graph. It seeds from the live /sitemap.xml + robots.txt Sitemap: directives +
 * homepage (so a fresh, never-submitted site isn't thin) unioned with the
 * GSC-derived candidate set when available. Bounded + resumable across calls so
 * long crawls advance in batches (mirrors refreshCoverage). Feeds site_audit and
 * crawl-aware diagnose_site. See ROADMAP §P1.
 */

const UA = "searchlight site crawler";
const CRAWL_CAP = 5000; // ceiling on total pages per site (may overshoot by <CONCURRENCY)
const DEFAULT_MAX_PAGES = 150; // pages fetched per run (resumable)
const CONCURRENCY = 6;
const MAX_REDIRECT_HOPS = 8;

export interface RedirectHop {
  url: string;
  status: number;
  location: string | null;
}

export interface CrawlRecord {
  url: string; // the URL we requested (graph key)
  status: number; // final status (0 = fetch error)
  finalUrl: string; // where it ended after redirects
  redirectChain: RedirectHop[]; // hops before the final response ([] = direct)
  redirectLoop: boolean;
  contentType: string | null;
  xRobotsTag: string | null;
  title: string | null;
  // Set on parsed pages only; absent in crawls saved by an older version.
  metaDescription?: string | null;
  h1Count?: number;
  imagesNoAlt?: string[];
  canonical: string | null;
  metaRobots: string | null;
  noindex: boolean; // meta robots OR X-Robots-Tag
  nofollow: boolean;
  indexable: boolean; // 200 + not noindex + not robots-disallowed
  hreflang: { lang: string; href: string }[];
  schemaInvalid: number; // count of unparseable JSON-LD blocks
  internalLinks: string[]; // normalized, same-site (crawl boundary), deduped
  externalLinkCount: number;
  depth: number;
  fetchedAt: string;
  error?: string;
}

export type CrawlCache = Record<string, CrawlRecord>;

interface CrawlState {
  seededAt?: string;
  lastRunAt?: string;
  done: boolean;
  frontier: { url: string; depth: number }[];
  /** robots.txt rules (User-agent: *) keyed by origin host. */
  robots: RobotsMap;
  origins: string[];
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------- URL helpers ----------

function normalize(href: string, base: string): string | null {
  try {
    const u = new URL(href, base);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    u.hash = "";
    return u.href;
  } catch {
    return null;
  }
}

function hostOf(url: string): string | null {
  try {
    return new URL(url).host.toLowerCase();
  } catch {
    return null;
  }
}

/** Same-site predicate. URL-prefix props => same host; domain props => host or any subdomain. */
function boundaryFor(siteUrl: string): (url: string) => boolean {
  if (siteUrl.startsWith("sc-domain:")) {
    const d = siteUrl.slice("sc-domain:".length).toLowerCase();
    return (url) => {
      const h = hostOf(url);
      return !!h && (h === d || h.endsWith("." + d));
    };
  }
  let host = "";
  let prefix = "/";
  try {
    const u = new URL(siteUrl);
    host = u.host.toLowerCase();
    prefix = u.pathname; // path-scoped URL-prefix props stay within their path
  } catch {
    return () => false;
  }
  return (url) => {
    if (hostOf(url) !== host) return false;
    if (prefix === "/") return true;
    try {
      return new URL(url).pathname.startsWith(prefix);
    } catch {
      return false;
    }
  };
}

function originsFor(siteUrl: string): string[] {
  if (siteUrl.startsWith("sc-domain:")) {
    const d = siteUrl.slice("sc-domain:".length);
    return [`https://${d}`, `https://www.${d}`];
  }
  try {
    return [new URL(siteUrl).origin];
  } catch {
    return [];
  }
}

// ---------- robots.txt (simplified: User-agent: * group only) ----------

export interface Robots {
  disallow: string[];
  allow: string[];
  sitemaps: string[];
}

/** Disallow/Allow paths of the `*` group + every Sitemap: directive. */
export function parseRobots(text: string): Robots {
  const { disallow, allow } = parseRobotsGroups(text)["*"] ?? { disallow: [], allow: [] };
  const sitemaps = [...text.matchAll(/^\s*sitemap\s*:\s*([^\s#]+)/gim)].map((m) => m[1]);
  return { disallow, allow, sitemaps };
}

type RobotsMap = Record<string, { disallow: string[]; allow: string[] }>;

function isDisallowed(url: string, robots: RobotsMap): boolean {
  const h = hostOf(url);
  const rules = h ? robots[h] : undefined;
  if (!rules?.disallow.length) return false;
  let path: string;
  try {
    const u = new URL(url);
    path = u.pathname + u.search;
  } catch {
    return false;
  }
  return robotsBlocks(path, rules.disallow, rules.allow);
}

// ---------- fetch helpers ----------

/** Fetch an origin's robots.txt, remember its rules, and return its sitemaps. Throws if unreadable. */
async function loadRobots(origin: string, robots: RobotsMap): Promise<string[]> {
  const host = hostOf(origin) ?? origin;
  robots[host] = { disallow: [], allow: [] };
  const { disallow, allow, sitemaps } = parseRobots(await fetchText(origin + "/robots.txt", UA));
  robots[host] = { disallow, allow };
  return sitemaps;
}

/** Fetch a sitemap (one level of sitemap-index expansion) and add same-site page URLs. */
export async function addSitemap(sitemapUrl: string, into: Set<string>, inSite: (u: string) => boolean): Promise<void> {
  let xml: string;
  try {
    xml = await fetchText(sitemapUrl, UA);
  } catch {
    return;
  }
  const add = (locs: string[]) => {
    for (const loc of locs) {
      const u = normalize(loc, sitemapUrl);
      if (u && inSite(u)) into.add(u);
    }
  };
  const locs = extractLocs(xml);
  if (/<sitemapindex[\s>]/i.test(xml)) {
    for (const child of locs.slice(0, 50)) {
      let childXml: string;
      try {
        childXml = await fetchText(child, UA);
      } catch {
        continue;
      }
      add(extractLocs(childXml));
    }
  } else {
    add(locs);
  }
}

interface FetchResult {
  status: number;
  finalUrl: string;
  chain: RedirectHop[];
  loop: boolean;
  contentType: string | null;
  xRobotsTag: string | null;
  body: string;
  error?: string;
}

/** Host without `www.`: www <-> apex redirects belong to the site even on a URL-prefix property. */
const bareHost = (url: string) => hostOf(url)?.replace(/^www\./, "");

/**
 * Fetch a URL following redirects MANUALLY so the full hop chain is captured.
 * A hop that leaves the site is recorded, not requested.
 */
async function fetchFollowing(url: string, inSite: (u: string) => boolean): Promise<FetchResult> {
  const chain: RedirectHop[] = [];
  let current = url;
  const failed = (e: unknown): FetchResult => ({
    status: 0,
    finalUrl: current,
    chain,
    loop: false,
    contentType: null,
    xRobotsTag: null,
    body: "",
    error: e instanceof Error ? e.message : String(e),
  });
  for (let i = 0; i <= MAX_REDIRECT_HOPS; i++) {
    let res: Response;
    try {
      res = await fetch(current, {
        redirect: "manual",
        headers: { "User-Agent": UA },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
    } catch (e) {
      return failed(e);
    }
    const status = res.status;
    const contentType = res.headers.get("content-type");
    const xRobotsTag = res.headers.get("x-robots-tag");
    if (status >= 300 && status < 400) {
      const location = res.headers.get("location");
      chain.push({ url: current, status, location });
      const next = location ? normalize(location, current) : null;
      if (!next) return { status, finalUrl: current, chain, loop: false, contentType, xRobotsTag, body: "" };
      if (chain.some((h) => h.url === next)) {
        // genuine cycle (self-redirect or A->B->A)
        return { status, finalUrl: next, chain, loop: true, contentType, xRobotsTag, body: "" };
      }
      if (!inSite(next) && bareHost(next) !== bareHost(url)) {
        return { status, finalUrl: next, chain, loop: false, contentType, xRobotsTag, body: "" };
      }
      current = next;
      continue;
    }
    const isHtml = !!contentType && contentType.includes("text/html");
    let body = "";
    try {
      if (isHtml) body = await res.text();
      else await res.body?.cancel(); // don't download PDFs, images, ...
    } catch (e) {
      return failed(e);
    }
    return { status, finalUrl: current, chain, loop: false, contentType, xRobotsTag, body };
  }
  // exhausted MAX_REDIRECT_HOPS without a cycle: a long unresolved chain, not a loop
  return { status: 0, finalUrl: current, chain, loop: false, contentType: null, xRobotsTag: null, body: "" };
}

// ---------- per-URL processing ----------

function analyze(
  requestUrl: string,
  depth: number,
  fr: FetchResult,
  inSite: (u: string) => boolean
): CrawlRecord {
  const redirected = fr.chain.length > 0;
  const xr = (fr.xRobotsTag || "").toLowerCase();
  const rec: CrawlRecord = {
    url: requestUrl,
    // A redirect record reflects that THIS url redirects (its hop status), not the
    // final page's 200 — the final page's content is recorded under finalUrl, which
    // is enqueued and crawled separately. Prevents double-counting the target.
    status: redirected ? fr.chain[0].status : fr.status,
    finalUrl: fr.finalUrl,
    redirectChain: fr.chain,
    redirectLoop: fr.loop,
    contentType: fr.contentType,
    xRobotsTag: fr.xRobotsTag,
    title: null,
    canonical: null,
    metaRobots: null,
    noindex: hasRobotsDirective(xr, "noindex"), // header applies even to non-HTML / non-200
    nofollow: hasRobotsDirective(xr, "nofollow"),
    indexable: false,
    hreflang: [],
    schemaInvalid: 0,
    internalLinks: [],
    externalLinkCount: 0,
    depth,
    fetchedAt: new Date().toISOString(),
    error: fr.error,
  };

  // Only parse content for a direct (non-redirected) 200. The crawler already
  // skipped robots-disallowed URLs before fetching, so robotsDisallowed is false.
  if (!redirected && fr.status === 200 && fr.body) {
    const sig = analyzeHtml(fr.body, { url: fr.finalUrl, status: fr.status, xRobotsTag: fr.xRobotsTag });
    rec.title = sig.title;
    rec.metaDescription = sig.metaDescription;
    rec.h1Count = sig.h1Count;
    rec.imagesNoAlt = sig.imagesNoAlt;
    rec.canonical = sig.canonical;
    rec.metaRobots = sig.metaRobots;
    rec.noindex = sig.noindex;
    rec.nofollow = sig.nofollow;
    rec.indexable = sig.indexable;
    rec.hreflang = sig.hreflang;
    rec.schemaInvalid = sig.schemaInvalid;
    // Re-filter ALL links through the crawl boundary (broader than same-host for domain props).
    rec.internalLinks = sig.links.filter(inSite);
    rec.externalLinkCount = sig.links.length - rec.internalLinks.length;
  }
  return rec;
}

// ---------- public API ----------

export function loadCrawl(siteUrl: string): CrawlCache {
  return readSiteJson<CrawlCache>(siteUrl, "crawl.json", {});
}

/** When the latest crawl last ran, and whether it visited everything it found. */
export function crawlStatus(siteUrl: string): { crawledAt?: string; done: boolean } {
  const state = readSiteJson<CrawlState | null>(siteUrl, "crawl-state.json", null);
  return { crawledAt: state?.lastRunAt, done: !!state?.done && state.frontier.length === 0 };
}

export interface PreviousCrawl {
  crawledAt?: string;
  done: boolean;
  records: CrawlCache;
}

export function loadPreviousCrawl(siteUrl: string): PreviousCrawl | null {
  return readSiteJson<PreviousCrawl | null>(siteUrl, "crawl-previous.json", null);
}

/** Keep the crawl a reset is about to replace, to compare against. A half-done one never replaces a finished one. */
function keepPrevious(siteUrl: string): void {
  const records = loadCrawl(siteUrl);
  const status = crawlStatus(siteUrl);
  if (Object.keys(records).length === 0 || (!status.done && loadPreviousCrawl(siteUrl)?.done)) return;
  writeSiteJson(siteUrl, "crawl-previous.json", { ...status, records });
}

export interface CrawlProgress {
  siteUrl: string;
  seededThisRun: boolean;
  crawledThisRun: number;
  totalCrawled: number;
  frontierRemaining: number;
  done: boolean;
  skippedByRobots: number;
  errors: number;
  statusCounts: Record<string, number>;
  redirectsFound: number;
  note: string;
}

export interface CrawlOptions {
  maxPages?: number; // pages to fetch THIS run
  reset?: boolean; // discard prior crawl + start fresh
}

/** Advance (or start) the crawl by up to maxPages this run. Resumable across calls. */
export async function crawlSite(siteUrl: string, opts: CrawlOptions = {}): Promise<CrawlProgress> {
  const maxPages = Math.max(1, Math.min(opts.maxPages ?? DEFAULT_MAX_PAGES, CRAWL_CAP));
  const inSite = boundaryFor(siteUrl);

  let state = opts.reset
    ? null
    : readSiteJson<CrawlState | null>(siteUrl, "crawl-state.json", null);
  let cache: CrawlCache = opts.reset ? {} : loadCrawl(siteUrl);

  let seededThisRun = false;
  if (!state || !state.seededAt) {
    // --- seed: direct (homepage + sitemap + robots Sitemap:) ∪ GSC candidates ---
    const seeds = new Set<string>();
    const robots: RobotsMap = {};
    const origins = originsFor(siteUrl);
    if (!siteUrl.startsWith("sc-domain:")) seeds.add(siteUrl); // path-scoped prefix root
    for (const o of origins) {
      let sitemaps: string[] = [];
      try {
        sitemaps = await loadRobots(o, robots);
      } catch (e) {
        // fetch throws TypeError when it can't connect: the guessed www host doesn't exist.
        if (o !== origins[0] && e instanceof TypeError) continue;
      }
      seeds.add(o + "/");
      for (const sm of sitemaps) await addSitemap(sm, seeds, inSite);
      await addSitemap(o + "/sitemap.xml", seeds, inSite);
    }
    try {
      for (const u of await collectCandidates(siteUrl)) seeds.add(normalize(u, siteUrl) ?? u);
    } catch {
      /* GSC unavailable — direct seeds still drive the crawl */
    }
    const frontier = [...seeds].filter(inSite).map((url) => ({ url, depth: 0 }));
    state = { seededAt: new Date().toISOString(), done: false, frontier, robots, origins };
    cache = {};
    seededThisRun = true;
  }

  const queued = new Set(state.frontier.map((f) => f.url));
  let crawledThisRun = 0;
  let skippedByRobots = 0;
  let errors = 0;
  let total = Object.keys(cache).length; // running count (avoids O(n) recompute per batch)

  while (state.frontier.length > 0 && crawledThisRun < maxPages && total < CRAWL_CAP) {
    const batch: { url: string; depth: number }[] = [];
    while (state.frontier.length > 0 && batch.length < CONCURRENCY && crawledThisRun + batch.length < maxPages) {
      const item = state.frontier.shift()!;
      queued.delete(item.url);
      if (cache[item.url]) continue; // already crawled
      const host = hostOf(item.url);
      if (host && !state.robots[host]) await loadRobots(new URL(item.url).origin, state.robots).catch(() => {});
      if (isDisallowed(item.url, state.robots)) {
        skippedByRobots++;
        continue;
      }
      batch.push(item);
    }
    if (batch.length === 0) continue;

    const t0 = Date.now();
    const results = await Promise.all(
      batch.map((item) => fetchFollowing(item.url, inSite).then((fr) => analyze(item.url, item.depth, fr, inSite)))
    );
    for (const rec of results) {
      if (!cache[rec.url]) total++;
      cache[rec.url] = rec;
      crawledThisRun++;
      if (rec.status === 0) errors++;
      // enqueue freshly discovered internal links (and the resolved finalUrl)
      const discovered = rec.nofollow ? [] : rec.internalLinks;
      const next = rec.redirectChain.length > 0 && inSite(rec.finalUrl) ? [rec.finalUrl, ...discovered] : discovered;
      for (const link of next) {
        if (cache[link] || queued.has(link)) continue;
        if (total + queued.size >= CRAWL_CAP) break;
        state.frontier.push({ url: link, depth: rec.depth + 1 });
        queued.add(link);
      }
    }
    const elapsed = Date.now() - t0;
    if (state.frontier.length > 0 && crawledThisRun < maxPages && elapsed < 600) await sleep(600 - elapsed);
  }

  const capped = state.frontier.length > 0 && total >= CRAWL_CAP;
  state.done = state.frontier.length === 0 || capped;
  state.lastRunAt = new Date().toISOString();
  if (opts.reset) keepPrevious(siteUrl);
  writeSiteJson(siteUrl, "crawl.json", cache);
  writeSiteJson(siteUrl, "crawl-state.json", state);

  // summary
  const statusCounts: Record<string, number> = {};
  let redirectsFound = 0;
  for (const r of Object.values(cache)) {
    const k = r.status === 0 ? "error" : `${Math.floor(r.status / 100)}xx`;
    statusCounts[k] = (statusCounts[k] ?? 0) + 1;
    if (r.redirectChain.length > 0) redirectsFound++;
  }

  return {
    siteUrl,
    seededThisRun,
    crawledThisRun,
    totalCrawled: Object.keys(cache).length,
    frontierRemaining: state.frontier.length,
    done: state.done,
    skippedByRobots,
    errors,
    statusCounts,
    redirectsFound,
    note: capped
      ? `Stopped at the ${CRAWL_CAP}-page limit — ${state.frontier.length} URLs were not crawled.`
      : state.done
      ? `Crawl complete — ${Object.keys(cache).length} pages.`
      : `${state.frontier.length} URLs still queued — run crawl_site again to continue (up to ${CRAWL_CAP} pages total).`,
  };
}
