import dns from "node:dns/promises";
import { BlockList } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { readSiteJson, writeSiteJson } from "./cache.js";
import { collectCandidates } from "./coverage.js";
import { analyzeHtml, hasRobotsDirective, rulesForGoogle, type PageSignals } from "./audit.js";
import type { SchemaDate } from "./schemadates.js";
import { boundaryFor, requestSignal, fetchText, readText, PAGE_LIMIT, extractLocs, modificationDay, parseRobotsGroups, robotsBlocks, siteDomainName } from "./util/web.js";
export { boundaryFor };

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
 * crawl-aware diagnose_site.
 */

const UA = "searchlight site crawler";
const CRAWL_CAP = 5000;
const DEFAULT_MAX_PAGES = 150; // pages fetched per run (resumable)
const CONCURRENCY = 6;
const MAX_REDIRECT_HOPS = 8;
const MAX_IMAGES = 300; // looked at per crawl
const MAX_LINKS = 200; // to other sites, asked per crawl
const MAX_LINKS_KEPT = 100; // to other sites, per page
export const HEAVY_IMAGE_KB = 500;
const IMAGE_HOPS = 3;
const IMAGE_TRIES = 2; // calls that may run out of time on one image before the crawl goes on without it
const MAX_CHILD_SITEMAPS = 1000; // of one sitemap index; Google itself allows 50,000

export interface RedirectHop {
  url: string;
  status: number;
  location: string | null;
}

export interface CrawlRecord {
  url: string; // the URL we requested (graph key)
  status: number; // final status (0 = fetch error)
  finalUrl: string; // where it ended after redirects
  finalStatus?: number; // of a redirect: what the address at the end answered, when it was asked
  redirectChain: RedirectHop[]; // hops before the final response ([] = direct)
  redirectLoop: boolean;
  contentType: string | null;
  xRobotsTag: string | null;
  title: string | null;
  // Set on parsed pages only; absent in crawls saved by an older version.
  metaDescription?: string | null;
  modified?: PageSignals["modified"];
  h1Count?: number;
  scriptOnly?: true; // the HTML came without the page's text
  imagesNoAlt?: string[];
  shareImage?: string | null; // og:image, or twitter:image
  images?: string[];
  tooLarge?: true; // over the size Google reads; only the start was parsed
  brokenShareImage?: { url: string; status: number };
  heavyImages?: { url: string; kb: number }[];
  platform?: string; // the website builder, when recognised
  canonical: string | null;
  metaRobots: string | null;
  noindex: boolean; // meta robots OR X-Robots-Tag
  nofollow: boolean;
  indexable: boolean; // 200 + not noindex + not robots-disallowed
  hreflang: { lang: string; href: string }[];
  schemaInvalid: number; // count of unparseable JSON-LD blocks
  schemaDates?: SchemaDate[]; // absent in crawls from before this check
  internalLinks: string[]; // normalized, same-site (crawl boundary), deduped
  externalLinkCount: number;
  externalLinks?: string[]; // those we can ask about; absent in crawls from before this check
  moreLinks?: true; // it has more of them than we keep
  deadLinks?: { url: string; status: number }[]; // status 0: no site has this name
  depth: number;
  fetchedAt: string;
  error?: string;
}

export type CrawlCache = Record<string, CrawlRecord>;

interface Queued {
  url: string;
  depth: number;
  dates?: [number, string][]; // sitemap index and date, until this address is read
  /** It gave no answer once already. */
  again?: true;
}

interface CrawlState {
  seededAt?: string;
  lastRunAt?: string;
  done: boolean;
  frontier: Queued[];
  /** robots.txt rules (User-agent: *) by origin: http and https each have their own file. */
  robots: RobotsMap;
  origins: string[];
  pendingSeeds?: Seed[];
  sitemapDates?: SitemapDates[];
  /** The images found, with what the server says about each; null until asked. */
  images?: ImageAnswers;
  /** How often a call ran out of time while waiting for an image. */
  imageTries?: Record<string, number>;
  /** The links to other sites, with what each answers; null until asked. */
  links?: LinkAnswers;
  /** What this crawl could not take in, in words, so that "complete" is not claimed for part of a site. */
  leftOut?: string[];
  /** Runs in a row that ended on the same sitemap or robots.txt without getting anywhere. */
  stalled?: number;
}

interface ImageAnswer {
  status: number; // 0 = not known
  kb?: number;
  html?: boolean; // a page or other text instead of a picture
  empty?: true; // a file of 0 bytes
  noAnswer?: true; // asked, but it did not answer in time; otherwise a status of 0 means we may not ask
}
export type ImageAnswers = Record<string, ImageAnswer | null>;

/** `noSite`: the name leads to no server at all. */
type LinkAnswer = { status: number; noAnswer?: true; noSite?: true };
export type LinkAnswers = Record<string, LinkAnswer | null>;
const isDead = (a: LinkAnswer) => !!a.noSite || a.status === 404 || a.status === 410;
/** Whether it is settled if a link is dead. A refusal, a server error or a link we may not open leaves it open. */
export const linkKnown = (a?: LinkAnswer | null): boolean => !!a && (isDead(a) || (a.status >= 200 && a.status < 300));
/** Buttons to share the page itself: a new address on every page, and nothing to check. */
const SHARE_BUTTON = /^https:\/\/((www|m)\.)?(facebook\.com\/(sharer|share\.php|dialog)|(twitter|x)\.com\/(intent|share)|linkedin\.com\/(share|cws)|pinterest\.[a-z.]+\/pin\/create|reddit\.com\/submit|wa\.me\/|api\.whatsapp\.com\/|t\.me\/share|news\.ycombinator\.com\/submitlink|threads\.(net|com)\/intent|bsky\.app\/intent)/i;

/** Whether the server's answer settles if an image loads. A refusal (401, 403, 429) may be meant for crawlers only. */
export const loadKnown = (a?: ImageAnswer | null): boolean => !!a && (a.status === 200 || a.status === 404 || a.status === 410 || a.status >= 500);
/** Whether it settles how heavy the image is. */
export const weightKnown = (a?: ImageAnswer | null): boolean => loadKnown(a) && (a!.status !== 200 || !!a!.html || !!a!.empty || a!.kb !== undefined);

type Seed =
  | { kind: "robots"; origin: string }
  | { kind: "google" }
  | { kind: "sitemap"; url: string; depth: number };

interface SitemapDates {
  url: string;
  readOn: string;
  lastmod: Record<string, string>;
}

interface Sitemap {
  pages: string[];
  children: string[];
  more: number; // child sitemaps beyond the limit
  valid: boolean; // false for a web page or other text at this address
  lastmod?: Record<string, string>;
}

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

const hostOf = (url: string): string | null => (URL.canParse(url) ? new URL(url).host : null);
const originOf = (url: string): string => (URL.canParse(url) ? new URL(url).origin : "");

function originsFor(siteUrl: string): string[] {
  const d = siteDomainName(siteUrl);
  if (d) {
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
  const sitemaps = [...text.matchAll(/^[ \t\uFEFF]*sitemap[ \t]*:[ \t]*([^\s#]+)/gim)].map((m) => m[1]);
  return { disallow, allow, sitemaps };
}

type RobotsMap = Record<string, { disallow: string[]; allow: string[]; unknown?: true }>;

function isDisallowed(url: string, robots: RobotsMap): boolean {
  const rules = robots[originOf(url)];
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
async function loadRobots(origin: string, robots: RobotsMap, budget?: AbortSignal): Promise<string[]> {
  try {
    const { disallow, allow, sitemaps } = parseRobots(await fetchText(origin + "/robots.txt", UA, budget));
    robots[origin] = { disallow, allow };
    return sitemaps;
  } catch (e) {
    // Version 0.3 kept the rules by host. A crawl it left half done must not lose them to one failed request.
    const code = (e as { status?: number }).status;
    const known = code && code >= 400 && code < 500 && ![401, 403, 429].includes(code);
    if (!budget?.aborted) robots[origin] = robots[new URL(origin).host] ?? { disallow: [], allow: [], ...(!known && { unknown: true }) };
    throw e;
  }
}

async function readSitemap(url: string, budget?: AbortSignal, inSite?: (url: string) => boolean): Promise<Sitemap> {
  const xml = await fetchText(url, UA, budget);
  const locs = extractLocs(xml).map((loc) => normalize(loc, url)).filter((u): u is string => !!u);
  if (/<sitemapindex[\s>]/i.test(xml)) {
    return { pages: [], children: locs.slice(0, MAX_CHILD_SITEMAPS), more: Math.max(0, locs.length - MAX_CHILD_SITEMAPS), valid: true };
  }
  const lastmod: Record<string, string> = {};
  if (inSite && /<lastmod>/i.test(xml)) {
    // Match within one entry. A missing date must not shift every date that follows it.
    for (const entry of xml.split(/<url(?=[\s>])/i)) {
      if (!/<\/url>/i.test(entry)) continue;
      const date = modificationDay(/<lastmod>([^<]+)<\/lastmod>/i.exec(entry)?.[1], true);
      if (!date) continue;
      const [loc] = extractLocs(entry);
      const page = loc && normalize(loc, url);
      if (page && inSite(page)) lastmod[page] = date;
    }
  }
  return { pages: locs, children: [], more: 0, valid: isSitemap(xml), lastmod };
}

export const isGone = (status?: number): boolean => status === 404 || status === 410;
export const isSitemap = (body: string): boolean => /<(\w+:)?(urlset|sitemapindex|loc)[\s>]/i.test(body);

/**
 * Fetch a sitemap (one level of sitemap-index expansion) and add same-site page URLs. Returns the ones that could not be
 * read: their pages are unknown. One that is gone has no pages.
 */
export async function addSitemap(sitemapUrl: string, into: Set<string>, inSite: (u: string) => boolean): Promise<string[]> {
  const queue = [sitemapUrl];
  const unread: string[] = [];
  for (const url of queue) {
    const map = await readSitemap(url).catch((e: { status?: number }) => {
      if (!isGone(e.status)) unread.push(url);
      return null;
    });
    if (!map) continue;
    if (!map.valid) unread.push(url);
    if (url === sitemapUrl && queue.length === 1) queue.push(...map.children);
    for (const page of map.pages) if (inSite(page)) into.add(page);
  }
  return unread;
}

interface FetchResult {
  status: number;
  landed?: number; // the status at the end, when that address was asked
  finalUrl: string;
  chain: RedirectHop[];
  loop: boolean;
  contentType: string | null;
  xRobotsTag: string | null;
  body: string;
  cut?: boolean; // the page went on after `body`
  error?: string;
}

/** Host without `www.`: www <-> apex redirects belong to the site even on a URL-prefix property. */
const bareHost = (url: string) => hostOf(url)?.replace(/^www\./, "");

/**
 * Fetch a URL following redirects MANUALLY so the full hop chain is captured.
 * A hop that leaves the site, or that robots.txt keeps us out of, is recorded, not requested.
 */
async function fetchFollowing(url: string, inSite: (u: string) => boolean, mayRead: (u: string) => Promise<boolean>, budget?: AbortSignal): Promise<FetchResult> {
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
        signal: requestSignal(budget),
      });
    } catch (e) {
      return failed(e);
    }
    const status = res.status;
    const contentType = res.headers.get("content-type");
    const xRobotsTag = rulesForGoogle(res.headers.get("x-robots-tag"));
    if (status >= 300 && status < 400) {
      const location = res.headers.get("location");
      chain.push({ url: current, status, location });
      const next = location ? normalize(location, current) : null;
      if (!next) return { status, finalUrl: current, chain, loop: false, contentType, xRobotsTag, body: "" };
      if (chain.some((h) => h.url === next)) {
        // genuine cycle (self-redirect or A->B->A)
        return { status, finalUrl: next, chain, loop: true, contentType, xRobotsTag, body: "" };
      }
      // Allow www/apex changes only when the new path is still in scope.
      const sameHost = new URL(next);
      sameHost.host = new URL(url).host;
      if (!inSite(next) && (bareHost(next) !== bareHost(url) || !inSite(sameHost.href))) {
        return { status, finalUrl: next, chain, loop: false, contentType, xRobotsTag, body: "" };
      }
      if (!(await mayRead(next))) return { status, finalUrl: next, chain, loop: false, contentType, xRobotsTag, body: "" };
      current = next;
      continue;
    }
    const isHtml = !!contentType && contentType.includes("text/html");
    let body = "";
    let cut = false;
    try {
      if (isHtml) ({ text: body, cut } = await readText(res, PAGE_LIMIT));
      else await res.body?.cancel(); // don't download PDFs, images, ...
    } catch (e) {
      return failed(e);
    }
    return { status, landed: status, finalUrl: current, chain, loop: false, contentType, xRobotsTag, body, cut };
  }
  // exhausted MAX_REDIRECT_HOPS without a cycle: a long unresolved chain, not a loop
  return { status: 0, finalUrl: current, chain, loop: false, contentType: null, xRobotsTag: null, body: "" };
}

// ---------- images and links on other sites ----------

/** Pictures often live on another host. Ask there too, but never on this computer or its network. */
function publicHost(url: string): boolean {
  const u = new URL(url);
  const host = u.hostname.replace(/\.$/, "");
  // https only: a public name that points into the network then fails on its certificate.
  return u.protocol === "https:" && host.includes(".") && !/^[\d.]+$|^\[|\.(local|localhost|internal|lan|home|arpa)$/i.test(host);
}

const PRIVATE = new BlockList();
for (const [net, bits] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.168.0.0", 16]] as const) PRIVATE.addSubnet(net, bits, "ipv4");
for (const [net, bits] of [["::", 127], ["fc00::", 7], ["fe80::", 10]] as const) PRIVATE.addSubnet(net, bits, "ipv6");

/** Whether a name leads to this computer or its network. One that cannot be looked up cannot be asked either. */
async function leadsInside(host: string, signal: AbortSignal): Promise<boolean> {
  const stopped = new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  const found = await Promise.race([dns.lookup(host, { all: true }).catch(() => []), stopped]);
  return found.some(({ address, family }) => PRIVATE.check(address, family === 6 ? "ipv6" : "ipv4"));
}

/** Whether a request failed because this very name led nowhere, and not one that a redirect on the way leads to. */
function nameFailed(e: unknown, host: string): boolean {
  const cause = e instanceof Error ? (e.cause as { code?: string; hostname?: string } | undefined) : undefined;
  return cause?.code === "ENOTFOUND" && cause.hostname === host;
}

/** Whether the name servers say that there is no such name. Without a connection they say nothing, and then nobody knows. */
async function noSuchName(host: string): Promise<boolean> {
  const code = await new dns.Resolver({ timeout: 2000, tries: 2 }).resolve4(host).then(() => "", (e) => (e as { code?: string }).code);
  return code === "ENOTFOUND";
}

/** What answers for an address, a few redirects on. Every address on the way must be allowed before it is asked. */
async function askFor(url: string, allowed: (u: string) => boolean | Promise<boolean>, budget?: AbortSignal): Promise<Response | null> {
  let current = url;
  for (let hop = 0; hop <= IMAGE_HOPS; hop++) {
    if (!(await allowed(current))) return null;
    const res = await fetch(current, { redirect: "manual", headers: { "User-Agent": UA }, signal: requestSignal(budget) });
    const next = res.status >= 300 && res.status < 400 ? normalize(res.headers.get("location") ?? "", current) : null;
    if (!next) return res;
    await res.body?.cancel();
    current = next;
  }
  return null;
}

/** Ask about the images and the links to other sites not looked at yet, and note on each page which are broken, heavy or dead. */
async function checkOutside(state: CrawlState, cache: CrawlCache, inSite: (u: string) => boolean, budget?: AbortSignal): Promise<void> {
  const images = (state.images ??= {});
  const tries = (state.imageTries ??= {});
  const pages = Object.values(cache);
  let left = false;
  for (const r of pages) {
    for (const url of [r.shareImage, ...(r.images ?? [])]) {
      if (!url || url in images) continue;
      if (Object.keys(images).length < MAX_IMAGES) images[url] = null;
      else left = true;
    }
  }
  const note = `Only the first ${MAX_IMAGES} images were checked.`;
  if (left && !state.leftOut?.includes(note)) (state.leftOut ??= []).push(note);

  const links = (state.links ??= {});
  let more = false;
  for (const url of pages.flatMap((r) => r.externalLinks ?? [])) {
    if (url in links) continue;
    if (Object.keys(links).length < MAX_LINKS) links[url] = null;
    else more = true;
  }
  const pageNote = `On a page with more than ${MAX_LINKS_KEPT} links to other sites, only the first ${MAX_LINKS_KEPT} were checked.`;
  if (pages.some((r) => r.moreLinks) && !state.leftOut?.includes(pageNote)) (state.leftOut ??= []).push(pageNote);
  const linkNote = `Only the first ${MAX_LINKS} links to other sites were checked.`;
  if (more && !state.leftOut?.includes(linkNote)) (state.leftOut ??= []).push(linkNote);

  const rules = new Map<string, Promise<void>>(); // one request for robots.txt, however many images wait for it
  const hosts = new Map<string, Promise<boolean>>();
  const outside = async (url: string) => {
    if (inSite(url)) return true;
    if (!publicHost(url)) return false;
    const { hostname } = new URL(url);
    if (!hosts.has(hostname)) hosts.set(hostname, leadsInside(hostname, requestSignal(budget)));
    return !(await hosts.get(hostname));
  };
  /** The rules for us, or else those for everyone. No file means no rules; a server that fails to show it gets no visit. */
  const readRules = async (origin: string) => {
    let nobody = false; // a name without a server has no rules either, and the link itself is asked next
    const res = await askFor(origin + "/robots.txt", outside, budget).catch((e) => { nobody = nameFailed(e, new URL(origin).hostname); return null; });
    const text = nobody ? "" : res?.status === 200 ? await readText(res, PAGE_LIMIT).then((r) => r.text, () => null) : res && res.status < 500 && res.status !== 429 ? "" : null;
    if (res?.status !== 200) await res?.body?.cancel();
    const groups = parseRobotsGroups(text ?? "");
    const mine = text === null ? { disallow: ["/"], allow: [], unknown: true as const } : groups.searchlight ?? groups["*"] ?? { disallow: [], allow: [] };
    if (!budget?.aborted) state.robots[origin] = mine;
  };
  const allowed = async (url: string) => {
    if (!(await outside(url))) return false;
    const { origin } = new URL(url);
    if (!state.robots[origin]) {
      if (!rules.has(origin)) rules.set(origin, readRules(origin));
      await rules.get(origin);
      budget?.throwIfAborted();
    }
    return !isDisallowed(url, state.robots);
  };
  /** The status, type and size of an image, from the headers. Only when those name no size, whether there is anything in it. */
  const ask = async (url: string): Promise<ImageAnswer> => {
    const res = await askFor(url, allowed, budget);
    if (!res) return { status: 0 };
    const length = res.headers.get("content-length");
    const bytes = Number(length);
    let empty = length?.trim() === "0";
    if (res.status === 200 && length === null) {
      const reader = res.body?.getReader();
      let first = await reader?.read();
      while (first && !first.done && !first.value.length) first = await reader!.read();
      empty = first?.done ?? true;
      await reader?.cancel();
    } else await res.body?.cancel();
    const type = res.headers.get("content-type");
    return {
      status: res.status,
      ...(bytes > 0 && { kb: Math.round(bytes / 1024) }),
      ...(empty && { empty: true as const }),
      ...(type && /^\s*(text\/|application\/(json|xhtml|xml))/i.test(type) && { html: true }),
    };
  };

  const askLink = async (url: string): Promise<LinkAnswer> => {
    try {
      const res = await askFor(url, allowed, budget);
      await res?.body?.cancel();
      return { status: res?.status ?? 0 };
    } catch (e) {
      const { hostname } = new URL(url);
      return nameFailed(e, hostname) && (await noSuchName(hostname)) ? { status: 0, noSite: true } : { status: 0, noAnswer: true };
    }
  };

  const askAll = async <A extends { noAnswer?: true }>(answers: Record<string, A | null>, askOne: (url: string) => Promise<A>) => {
    const waiting = Object.keys(answers).filter((url) => !answers[url]);
    for (let i = 0; i < waiting.length && !budget?.aborted; i += CONCURRENCY) {
      await Promise.all(waiting.slice(i, i + CONCURRENCY).map(async (url) => {
        const answer = await askOne(url);
        // Cut off by the time limit: ask again next time, but one slow server must not keep the crawl from finishing.
        if (answer.noAnswer && budget?.aborted && (tries[url] = (tries[url] ?? 0) + 1) < IMAGE_TRIES) return;
        answers[url] = answer;
      }));
    }
  };
  await askAll(images, (url) => ask(url).catch((): ImageAnswer => ({ status: 0, noAnswer: true })));
  await askAll(links, askLink);

  for (const r of pages) {
    const share = r.shareImage && images[r.shareImage];
    const broken = share && ([404, 410].includes(share.status) || share.status >= 500 || (share.status === 200 && (share.html || share.empty)));
    if (broken) r.brokenShareImage = { url: r.shareImage!, status: share.status };
    const heavy = (r.images ?? []).flatMap((url) => (images[url]?.status === 200 && !images[url].html && (images[url].kb ?? 0) > HEAVY_IMAGE_KB ? [{ url, kb: images[url].kb! }] : []));
    if (heavy.length) r.heavyImages = heavy;
    const dead = (r.externalLinks ?? []).flatMap((url) => (links[url] && isDead(links[url]) ? [{ url, status: links[url].status }] : []));
    if (dead.length) r.deadLinks = dead;
  }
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
    ...(redirected && fr.landed !== undefined && { finalStatus: fr.landed }),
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
    let sig: PageSignals;
    try {
      sig = analyzeHtml(fr.body, { url: fr.finalUrl, status: fr.status, xRobotsTag: fr.xRobotsTag });
    } catch (e) {
      rec.error = e instanceof Error ? e.message : String(e);
      return rec;
    }
    if (fr.cut) rec.tooLarge = true;
    rec.title = sig.title;
    if (sig.modified) rec.modified = sig.modified;
    rec.metaDescription = sig.metaDescription;
    rec.h1Count = sig.h1Count;
    if (sig.scriptOnly) rec.scriptOnly = true;
    rec.imagesNoAlt = sig.imagesNoAlt;
    rec.images = sig.imageUrls;
    const share = sig.openGraph.image ?? sig.twitter.image;
    rec.shareImage = share && normalize(share, fr.finalUrl);
    if (sig.platform) rec.platform = sig.platform;
    rec.canonical = sig.canonical;
    rec.metaRobots = sig.metaRobots;
    rec.noindex = sig.noindex;
    rec.nofollow = sig.nofollow;
    rec.indexable = sig.indexable;
    rec.hreflang = sig.hreflang;
    rec.schemaInvalid = sig.schemaInvalid;
    rec.schemaDates = sig.schemaDates;
    // Re-filter ALL links through the crawl boundary (broader than same-host for domain props).
    rec.internalLinks = sig.links.filter(inSite);
    const outside = sig.links.filter((url) => !inSite(url));
    rec.externalLinkCount = outside.length;
    const toCheck = outside.filter((url) => publicHost(url) && !SHARE_BUTTON.test(url));
    rec.externalLinks = toCheck.slice(0, MAX_LINKS_KEPT);
    if (toCheck.length > MAX_LINKS_KEPT) rec.moreLinks = true;
  }
  return rec;
}

// ---------- public API ----------

export function loadCrawl(siteUrl: string): CrawlCache {
  return readSiteJson<CrawlCache>(siteUrl, "crawl.json", {});
}

/** When the latest crawl last ran, and whether it visited everything it found. */
function statusOf(state: CrawlState | null) {
  const remaining = state?.frontier.length ?? 0;
  return { crawledAt: state?.lastRunAt, done: !!state?.done && !remaining && !state.pendingSeeds?.length, remaining };
}

export function crawlStatus(siteUrl: string) {
  return statusOf(readSiteJson<CrawlState | null>(siteUrl, "crawl-state.json", null));
}

/** A crawl with all that a later comparison needs. */
export interface Crawl {
  crawledAt?: string;
  done: boolean;
  remaining?: number;
  records: CrawlCache;
  images?: ImageAnswers; // what the servers said about the images on its pages
  links?: LinkAnswers; // and about its links to other sites
  sitemapDates?: SitemapDates[];
}

export function latestCrawl(siteUrl: string): Crawl {
  const state = readSiteJson<CrawlState | null>(siteUrl, "crawl-state.json", null);
  return { ...statusOf(state), records: loadCrawl(siteUrl), images: state?.images, links: state?.links, sitemapDates: state?.sitemapDates };
}

export function loadPreviousCrawl(siteUrl: string): Crawl | null {
  return readSiteJson<Crawl | null>(siteUrl, "crawl-previous.json", null);
}

/** Keep the crawl a reset is about to replace, to compare against. A half-done one never replaces a finished one. */
function keepPrevious(siteUrl: string): void {
  const crawl = latestCrawl(siteUrl);
  if (Object.keys(crawl.records).length === 0 || (!crawl.done && loadPreviousCrawl(siteUrl)?.done)) return;
  writeSiteJson(siteUrl, "crawl-previous.json", crawl);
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
  timeBudgetMs?: number; // unlimited unless the caller sets a deadline
}

const seedUrl = (s: Seed) => (s.kind === "sitemap" ? s.url : s.kind === "robots" ? `${s.origin}/robots.txt` : "Search Console");

/** Save the remaining sitemap files as well as the pages they supplied. */
async function seedCrawl(siteUrl: string, state: CrawlState, inSite: (u: string) => boolean, budget?: AbortSignal, onError?: (e: unknown) => void) {
  const pending = state.pendingSeeds;
  if (!pending?.length) return;
  const seeds = new Map(state.frontier.map((item) => [item.url, item]));
  const add = (url: string) => {
    if (inSite(url) && !seeds.has(url)) seeds.set(url, { url, depth: 0 });
  };
  const maps = new Set(pending.flatMap((s) => s.kind === "sitemap" ? [s.url] : []));
  const enqueue = (url: string, depth = 0) => {
    if (maps.has(url)) return;
    maps.add(url);
    pending.push({ kind: "sitemap", url, depth });
  };
  while (pending.length && !budget?.aborted) {
    const seed = pending[0];
    if (seed.kind === "robots") {
      let sitemaps: string[] = [];
      let missing = false;
      try {
        sitemaps = await loadRobots(seed.origin, state.robots, budget);
      } catch (e) {
        missing = seed.origin !== state.origins[0] && e instanceof TypeError;
      }
      if (budget?.aborted) break;
      if (!missing) {
        add(seed.origin + "/");
        for (const url of sitemaps) enqueue(url);
        enqueue(seed.origin + "/sitemap.xml");
      }
    } else if (seed.kind === "google") {
      const sitemaps = new Set<string>();
      // A Google client may still be signing in when the HTTP request is cancelled.
      const request = collectCandidates(siteUrl, sitemaps, budget, [], onError).catch(() => []);
      const candidates = await (budget ? Promise.race([
        request,
        new Promise<string[]>((resolve) => budget.addEventListener("abort", () => resolve([]), { once: true })),
      ]) : request);
      if (budget?.aborted) break;
      for (const url of sitemaps) enqueue(url);
      for (const url of candidates) add(normalize(url, siteUrl) ?? url);
    } else {
      const map = await readSitemap(seed.url, budget, inSite).catch(() => null);
      if (budget?.aborted) break;
      if (map) {
        for (const url of map.pages) add(url);
        if (map.valid && map.lastmod && map.pages.some(inSite)) {
          const index = (state.sitemapDates ??= []).push({ url: seed.url, readOn: new Date().toISOString().slice(0, 10), lastmod: {} }) - 1;
          for (const [url, date] of Object.entries(map.lastmod)) {
            const item = seeds.get(url);
            if (item) (item.dates ??= []).push([index, date]);
          }
        }
        if (seed.depth < 2) for (const url of map.children) enqueue(url, seed.depth + 1);
        if (map.more) (state.leftOut ??= []).push(`${map.more} more sitemaps listed in ${seed.url} were not read.`);
      }
    }
    pending.shift();
  }
  state.frontier = [...seeds.values()];
}

function permissionCheck(robots: RobotsMap, budget?: AbortSignal) {
  const asking = new Map<string, Promise<unknown>>(); // one request for robots.txt, however many pages wait for it
  return async (url: string): Promise<boolean> => {
    const origin = originOf(url);
    if (origin && !robots[origin]) {
      if (!asking.has(origin)) asking.set(origin, loadRobots(origin, robots, budget).catch(() => {}));
      await asking.get(origin);
    }
    return !isDisallowed(url, robots);
  };
}

/** Check former landing pages without changing the saved crawl or following their links. */
export async function checkFormerPages(siteUrl: string, records: CrawlCache, urls: string[], budget: AbortSignal) {
  const inSite = boundaryFor(siteUrl);
  const mayRead = permissionCheck({}, budget);
  const blocked = new Set<string>();
  for (let i = 0; i < urls.length && !budget.aborted; i += CONCURRENCY) {
    const start = Date.now();
    await Promise.all(urls.slice(i, i + CONCURRENCY).map(async (url) => {
      if (records[url] || !inSite(url)) return;
      if (!(await mayRead(url))) return void blocked.add(url);
      if (budget.aborted) return;
      const one = AbortSignal.any([budget, AbortSignal.timeout(5_000)]); // a silent address must not use up everyone's time
      const fr = await fetchFollowing(url, inSite, mayRead, one);
      if (one.aborted) return;
      records[url] = analyze(url, 0, fr, inSite);
      if (fr.landed && fr.chain.length && inSite(fr.finalUrl) && !records[fr.finalUrl]) {
        records[fr.finalUrl] = analyze(fr.finalUrl, 0, { ...fr, chain: [] }, inSite);
      }
    }));
    const wait = 600 - (Date.now() - start);
    if (wait > 0 && i + CONCURRENCY < urls.length) await sleep(wait, undefined, { signal: budget }).catch(() => {});
  }
  return blocked;
}

async function runCrawl(siteUrl: string, opts: CrawlOptions, watchUrls?: string[], later: string[] = [], onError?: (e: unknown) => void) {
  const budget = opts.timeBudgetMs === undefined ? undefined : AbortSignal.timeout(opts.timeBudgetMs);
  const maxPages = Math.max(1, Math.min(opts.maxPages ?? DEFAULT_MAX_PAGES, CRAWL_CAP));
  const inSite = boundaryFor(siteUrl);

  let state = opts.reset
    ? null
    : readSiteJson<CrawlState | null>(siteUrl, "crawl-state.json", null);
  let cache: CrawlCache = opts.reset ? {} : loadCrawl(siteUrl);

  let seededThisRun = false;
  if (!state || !state.seededAt) {
    const origins = originsFor(siteUrl);
    const pendingSeeds: Seed[] = origins.map((origin) => ({ kind: "robots", origin }));
    if (!watchUrls || onError) pendingSeeds.push({ kind: "google" });
    const frontier = watchUrls
      ? [siteDomainName(siteUrl) ? origins[0] + "/" : siteUrl, ...watchUrls].map((url) => ({ url, depth: 0 }))
      : siteDomainName(siteUrl) ? [] : [{ url: siteUrl, depth: 0 }];
    state = { seededAt: new Date().toISOString(), done: false, frontier, robots: {}, origins, pendingSeeds, sitemapDates: [] };
    cache = {};
    seededThisRun = true;
  }
  const waitingFor = !seededThisRun && state.pendingSeeds?.length ? seedUrl(state.pendingSeeds[0]) : null;
  await seedCrawl(siteUrl, state, inSite, budget, onError);
  state.stalled = budget?.aborted && state.pendingSeeds?.length && seedUrl(state.pendingSeeds[0]) === waitingFor ? (state.stalled ?? 0) + 1 : 0;
  // Known pages whose turn comes last. A link or a sitemap must not move them ahead of pages nobody has read yet.
  const waiting = new Set(later);
  waiting.delete(state.frontier[0]?.url);
  state.frontier = state.frontier.filter(({ url }) => inSite(url) && !cache[url] && !waiting.has(url));
  const queued = new Set(state.frontier.map((f) => f.url));
  let crawledThisRun = 0;
  const skipped = new Set<string>(); // by robots.txt
  let errors = 0;
  let total = Object.keys(cache).length; // running count (avoids O(n) recompute per batch)

  const { robots } = state;
  const mayRead = permissionCheck(robots, budget);

  const retries: Queued[] = [];
  while (!budget?.aborted && (state.frontier.length || retries.length || later.length) && crawledThisRun < maxPages && total < CRAWL_CAP) {
    if (!state.frontier.length && later.length) {
      waiting.clear();
      for (const url of later.splice(0)) if (inSite(url) && !cache[url] && !queued.has(url)) {
        state.frontier.push({ url, depth: 0 });
        queued.add(url);
      }
    }
    // Reserve the failed pages' places and give the server time to recover.
    if (retries.length && (!state.frontier.length || crawledThisRun + retries.length >= maxPages)) {
      await sleep(3000);
      state.frontier.unshift(...retries.splice(0));
    }
    const batch: Queued[] = [];
    const batchSize = Math.min(CONCURRENCY, maxPages - crawledThisRun - retries.length, CRAWL_CAP - total);
    while (state.frontier.length && batch.length < batchSize) {
      const item = state.frontier[0];
      const allowed = await mayRead(item.url);
      if (budget?.aborted) break; // its robots.txt may not have been read
      state.frontier.shift();
      if (!allowed) {
        queued.delete(item.url);
        skipped.add(item.url);
        continue;
      }
      batch.push(item);
    }
    if (batch.length === 0) continue;

    const t0 = Date.now();
    const results = await Promise.all(batch.map(async (item) => {
      if (budget?.aborted) return null;
      const fr = await fetchFollowing(item.url, inSite, mayRead, budget);
      if (budget?.aborted) return null;
      const rec = analyze(item.url, item.depth, fr, inSite);
      // A move to www can take the landing page outside a URL-prefix property.
      if (watchUrls && fr.chain.length && fr.status === 200 && fr.body) {
        const end = analyze(fr.finalUrl, item.depth, { ...fr, chain: [] }, inSite);
        rec.noindex = end.noindex;
        rec.metaDescription = end.metaDescription;
      }
      return rec;
    }));
    // A budget interruption isn't a fetch error. Keep these URLs queued at their original depth.
    state.frontier.unshift(...batch.filter((_, i) => !results[i]));
    for (const [i, rec] of results.entries()) {
      if (!rec) continue;
      const failed = !rec.status || rec.status >= 400 || (rec.finalStatus ?? 0) >= 400 || rec.redirectLoop;
      if (!batch[i].again && (rec.error || (watchUrls && failed))) {
        const retry = { ...batch[i], again: true as const };
        if (watchUrls) retries.push(retry);
        else state.frontier.push(retry);
        continue;
      }
      queued.delete(rec.url);
      if (!cache[rec.url]) total++;
      cache[rec.url] = rec;
      for (const [index, date] of batch[i].dates ?? []) state.sitemapDates![index].lastmod[rec.url] = date;
      crawledThisRun++;
      if (rec.status === 0) errors++;
      // enqueue freshly discovered internal links (and the resolved finalUrl)
      const discovered = rec.nofollow ? [] : rec.internalLinks;
      const next = rec.redirectChain.length > 0 && inSite(rec.finalUrl) ? [rec.finalUrl, ...discovered] : discovered;
      for (const link of next) {
        if (cache[link] || queued.has(link) || waiting.has(link)) continue;
        // Left here, or thousands of blocked addresses would fill the queue and push out pages that can be read.
        if (isDisallowed(link, state.robots)) {
          skipped.add(link);
          continue;
        }
        if (total + queued.size > CRAWL_CAP) break; // retain an overflow URL so a capped crawl stays a sample
        state.frontier.push({ url: link, depth: rec.depth + 1 });
        queued.add(link);
      }
    }
    const elapsed = Date.now() - t0;
    if (!budget?.aborted && state.frontier.length && crawledThisRun < maxPages && elapsed < 600) {
      await sleep(600 - elapsed, undefined, { signal: budget }).catch(() => {});
    }
  }

  const capped = state.frontier.length > 0 && total >= CRAWL_CAP;
  if (capped) for (const item of state.frontier) delete item.dates;
  const allRead = !state.pendingSeeds?.length && !later.length && (state.frontier.length === 0 || capped);
  if (allRead && !watchUrls) await checkOutside(state, cache, inSite, budget);
  const unasked = (answers: ImageAnswers | LinkAnswers = {}) => (allRead ? Object.values(answers).filter((answer) => !answer).length : 0);
  const imagesLeft = unasked(state.images), linksLeft = unasked(state.links);
  const silent = allRead ? Object.values(state.images ?? {}).filter((answer) => answer?.noAnswer).length : 0;
  state.done = allRead && !imagesLeft && !linksLeft;
  state.lastRunAt = new Date().toISOString();
  return { state, cache, skipped, capped, imagesLeft, linksLeft, silent, seededThisRun, crawledThisRun, errors, timedOut: budget?.aborted };
}

/** A fresh, in-memory crawl. Even a stopped watch cannot replace a saved crawl or its queue. */
export async function watchCrawl(siteUrl: string, maxPages: number, urls: string[], later: string[], onError?: (e: unknown) => void) {
  const { state, cache, skipped, capped } = await runCrawl(siteUrl, { reset: true, maxPages }, urls, [...later], onError);
  return { records: Object.values(cache), blocked: skipped, robots: state.robots, done: state.done && !capped };
}

/** Advance (or start) the crawl by up to maxPages this run. Resumable across calls. */
export async function crawlSite(siteUrl: string, opts: CrawlOptions = {}): Promise<CrawlProgress> {
  const { state, cache, skipped, capped, imagesLeft, linksLeft, silent, seededThisRun, crawledThisRun, errors, timedOut } = await runCrawl(siteUrl, opts);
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
    skippedByRobots: skipped.size,
    errors,
    statusCounts,
    redirectsFound,
    note: imagesLeft || linksLeft
      ? `Every page is read. Call crawl_site again to check the last ${[imagesLeft && `${imagesLeft} image${imagesLeft === 1 ? "" : "s"}`, linksLeft && `${linksLeft} link${linksLeft === 1 ? "" : "s"} to other sites`].filter(Boolean).join(" and ")}.`
      : capped
      ? `Stopped at the ${CRAWL_CAP}-page limit — ${state.frontier.length} URLs were not crawled.`
      : state.done
      ? [`Crawl complete — ${Object.keys(cache).length} pages.`, ...(state.leftOut ?? []), ...(silent ? [`${silent} image${silent === 1 ? "" : "s"} did not answer in time, so nothing is known about ${silent === 1 ? "it" : "them"}.`] : [])].join(" ")
      : state.stalled
      ? `No progress: ${seedUrl(state.pendingSeeds![0])} takes longer to load than this call allows. Call crawl_site again with a larger timeBudgetSeconds (up to 50).`
      : `${timedOut ? "Time limit reached. " : ""}Progress saved. Call crawl_site again to continue: ` +
        `${state.frontier.length} page${state.frontier.length === 1 ? "" : "s"} left${state.pendingSeeds?.length ? " so far. Still discovering URLs" : ""}.`,
  };
}
