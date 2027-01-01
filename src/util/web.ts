import { z } from "zod";

/**
 * Shared web-fetch + sitemap parsing helpers. Used by both coverage.ts (which
 * seeds URL-Inspection candidates from sitemaps) and crawl.ts (the direct-fetch
 * crawler) so the sitemap/loc parsing lives in exactly one place.
 */

/** A page that has not finished by now counts as a fetch error, so one stuck URL can't hang a run. */
export const FETCH_TIMEOUT_MS = 30_000;

/** A single request must fit both its own timeout and the remaining crawl budget. */
export function requestSignal(budget?: AbortSignal) {
  const timeout = AbortSignal.timeout(FETCH_TIMEOUT_MS);
  return budget ? AbortSignal.any([budget, timeout]) : timeout;
}

const MB = 1024 * 1024;
/** Googlebot reads this much of a page and ignores the rest. */
export const PAGE_LIMIT = 2 * MB;
/** The sitemap protocol allows no larger file. */
const SITEMAP_LIMIT = 50 * MB;

/** Decodes as a browser does: a mark at the start wins, then the encoding the server names, then the one the document names, then UTF-8. */
function decoderFor(start: Uint8Array, type: string | null): TextDecoder {
  const known = (name?: string) => {
    try {
      return name ? new TextDecoder(name) : undefined;
    } catch {
      return undefined; // not an encoding
    }
  };
  const mark = start[0] === 0xff && start[1] === 0xfe ? "utf-16le" : start[0] === 0xfe && start[1] === 0xff ? "utf-16be" : start[0] === 0xef && start[1] === 0xbb && start[2] === 0xbf ? "utf-8" : undefined;
  const sent = known(mark ?? /charset=["']?([\w-]+)/i.exec(type ?? "")?.[1]);
  if (sent) return sent;
  const inside = known(/<(?:meta[^>]+charset|\?xml[^>]+encoding)\s*=\s*["']?([\w-]+)/i.exec(new TextDecoder("latin1").decode(start))?.[1]);
  return inside && !inside.encoding.startsWith("utf-16") ? inside : new TextDecoder(); // a tag that can be read here isn't in UTF-16
}

/** The start of a response as text, and whether there was more than `limit` bytes of it. */
export async function readText(res: Response, limit: number): Promise<{ text: string; cut: boolean }> {
  const reader = res.body?.getReader();
  let decoder: TextDecoder | undefined;
  let held: Uint8Array = new Uint8Array(); // until there is enough to see the encoding
  let text = "";
  let left = limit;
  const take = (bytes: Uint8Array, last: boolean) => {
    if (!decoder) {
      held = held.length ? Buffer.concat([held, bytes]) : bytes;
      if (held.length < 2048 && !last) return;
      decoder = decoderFor(held.subarray(0, 2048), res.headers.get("content-type"));
      bytes = held;
    }
    text += decoder.decode(bytes, { stream: !last });
  };
  for (let part = await reader?.read(); part && !part.done; part = await reader!.read()) {
    if (part.value.length > left) {
      take(part.value.subarray(0, left), true);
      await reader!.cancel();
      return { text, cut: true };
    }
    left -= part.value.length;
    take(part.value, false);
  }
  take(new Uint8Array(), true);
  return { text, cut: false };
}

/** GET a URL as text, throwing on a non-2xx status. Caller supplies the UA. */
export async function fetchText(url: string, userAgent: string, budget?: AbortSignal): Promise<string> {
  const res = await fetch(url, {
    headers: { "User-Agent": userAgent },
    signal: requestSignal(budget),
  });
  if (!res.ok) throw Object.assign(new Error(`fetch ${url} -> ${res.status}`), { status: res.status });
  const { text, cut } = await readText(res, SITEMAP_LIMIT);
  if (cut) throw new Error(`fetch ${url} -> larger than 50 MB`);
  return text;
}

/** A host name as it stands in URLs: "Bücher.de" is "xn--bcher-kva.de". "" when it is not one. */
export function urlHost(input: string): string {
  const address = "https://" + input.trim().replace(/^https?:\/\//i, "");
  return URL.canParse(address) ? new URL(address).host : "";
}

export const cleanHost = (input: string): string => urlHost(input).replace(/^www\./, "");

/**
 * "host:example.com" is one site on its own: that host with and without www, and none of its other subdomains. Search
 * Console has no such property, so its numbers are read from the property that contains it (see gsc.ts).
 */
export const oneHost = (siteUrl: string): string | null => (siteUrl.startsWith("host:") ? siteUrl.slice("host:".length) : null);

/** The site's bare name when it is a domain property or a single host; null for a URL prefix. */
export const siteDomainName = (siteUrl: string): string | null =>
  oneHost(siteUrl) ?? (siteUrl.startsWith("sc-domain:") ? siteUrl.slice("sc-domain:".length).toLowerCase() : null);

/** A site as people read it, without the prefix that says what kind it is. */
export const siteName = (siteUrl: string): string => siteUrl.replace(/^(sc-domain:|host:|https?:\/\/)/i, "").replace(/\/+$/, "");

export interface SiteShare {
  host: string;
  pages: number;
}

/**
 * The separate sites behind the results for a domain property, largest first, when there is more than one. `others` are
 * addresses that count in the results without being a page that was read, such as a broken link.
 */
export function sitesOn(siteUrl: string, urls: Iterable<string>, others: Iterable<string> = []): { sites: SiteShare[]; scopeNote: string } | undefined {
  if (!siteUrl.startsWith("sc-domain:")) return undefined;
  const pages = new Map<string, number>();
  const add = (url: string, n: number) => {
    if (!URL.canParse(url)) return;
    const host = new URL(url).host.replace(/^www\./, "");
    pages.set(host, (pages.get(host) ?? 0) + n);
  };
  for (const url of urls) add(url, 1);
  for (const url of others) add(url, 0);
  if (pages.size < 2) return undefined;
  const sites = [...pages].map(([host, n]) => ({ host, pages: n })).sort((a, b) => b.pages - a.pages);
  return { sites, scopeNote: mixNote(siteUrl, sites) };
}

export function mixNote(siteUrl: string, sites: SiteShare[]): string {
  const main = siteUrl.slice("sc-domain:".length);
  const example = sites.some((s) => s.host === main) ? main : sites[0].host;
  return `These results mix ${sites.length} sites on one domain. To judge one on its own, or to prove a before and after, use siteUrl "host:${example}".`;
}

/** Match whole path segments, with either spelling of a prefix's trailing slash. */
export function boundaryFor(siteUrl: string): (url: string) => boolean {
  const only = oneHost(siteUrl);
  if (only) {
    return (url) => {
      if (!URL.canParse(url)) return false;
      const u = new URL(url);
      return (u.protocol === "http:" || u.protocol === "https:") && (u.host === only || u.host === "www." + only);
    };
  }
  const domain = siteUrl.startsWith("sc-domain:") ? siteUrl.slice("sc-domain:".length).toLowerCase() : null;
  let root: URL;
  try {
    root = new URL(domain ? "https://" + domain : siteUrl);
  } catch {
    return () => false;
  }
  const prefix = root.pathname.replace(/\/+$/, "");
  return (url) => {
    try {
      const u = new URL(url);
      if (u.protocol !== "http:" && u.protocol !== "https:") return false;
      if (domain) return u.hostname === domain || u.hostname.endsWith("." + domain);
      return u.host === root.host && (u.pathname === prefix || u.pathname.startsWith(prefix + "/"));
    } catch {
      return false;
    }
  };
}

export function decodeEntities(s: string): string {
  return s
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

/** Extract and entity-decode every <loc> URL from a sitemap or sitemap-index XML body. */
export function extractLocs(xml: string): string[] {
  const out: string[] = [];
  for (const entry of xml.split(/<loc>/i).slice(1)) {
    const end = entry.search(/<\/loc>/i);
    if (end < 0) continue;
    const raw = entry.slice(0, end).trim();
    const loc = raw.startsWith("<![CDATA[") && raw.endsWith("]]>") ? raw.slice(9, -3).trim() : raw;
    if (loc && !loc.includes("<")) out.push(decodeEntities(loc));
  }
  return out;
}

const day = z.iso.date();
const timestamp = z.iso.datetime({ offset: true });
const localTime = z.iso.datetime({ local: true });

/** A sitemap timestamp needs a time zone. Pages sometimes give local time only. */
export function modificationDay(value: unknown, sitemap = false): string | undefined {
  if (typeof value !== "string" || value.length > 128) return;
  const text = value.trim().replace(/(T\d\d:\d\d)(?=Z|[+-]|$)/, "$1:00");
  if (day.safeParse(text).success) return text;
  if (timestamp.safeParse(text).success) return new Date(text).toJSON()?.slice(0, 10);
  if (!sitemap && localTime.safeParse(text).success) return text.slice(0, 10);
}

/**
 * Match a URL path against one robots.txt rule value, honoring `*` (any run) and
 * a trailing `$` (end anchor). Returns the rule's specificity (its length, as
 * Google counts it) on a match, or -1 on no match. Rules are prefix-anchored unless they
 * start with `*`. This replaces the naive `startsWith` that treated `/*.pdf` as
 * `/` and blocked entire sites.
 */
export function robotsMatchLen(path: string, rule: string): number {
  if (!rule) return -1;
  const anchored = rule.endsWith("$");
  const parts = (anchored ? rule.slice(0, -1) : rule).split("*");
  let idx = 0;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    const atEnd = anchored && i === parts.length - 1;
    // The first part is anchored at the start, a `$` part at the end, the rest match anywhere.
    const at = i === 0 ? 0 : atEnd ? path.length - part.length : path.indexOf(part, idx);
    if (at < idx || !path.startsWith(part, at)) return -1;
    idx = at + part.length;
  }
  if (anchored && idx !== path.length) return -1;
  return rule.length;
}

/**
 * Parse robots.txt into per-user-agent groups (lowercased UA -> rules). Unlike the
 * `*`-only parseRobots, this keeps every group so specific bots (e.g. GPTBot) can
 * be checked. Consecutive User-agent lines share the following directive block.
 */
export function parseRobotsGroups(text: string): Record<string, { disallow: string[]; allow: string[] }> {
  const groups: Record<string, { disallow: string[]; allow: string[] }> = {};
  let current: string[] = [];
  let sawDirective = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/#.*/, "").trim();
    if (!line) continue;
    const idx = line.indexOf(":");
    if (idx < 0) continue;
    const field = line.slice(0, idx).trim().toLowerCase();
    const val = line.slice(idx + 1).trim();
    if (field === "user-agent") {
      if (sawDirective) {
        current = [];
        sawDirective = false;
      }
      // Only the name counts: Googlebot/2.1 and Googlebot* are Googlebot.
      const ua = val.startsWith("*") ? "*" : val.match(/^[a-z_-]*/i)![0].toLowerCase();
      current.push(ua);
      groups[ua] ??= { disallow: [], allow: [] };
    } else if (field === "disallow" && current.length) {
      sawDirective = true;
      if (val) for (const ua of current) groups[ua].disallow.push(val);
    } else if (field === "allow" && current.length) {
      sawDirective = true;
      if (val) for (const ua of current) groups[ua].allow.push(val);
    }
  }
  return groups;
}

/** One spelling for a path: letters outside plain ASCII as %XX, in capitals, and nothing written as %XX that needn't be. */
function spell(path: string): string {
  return path
    .replace(/%[0-9a-f]{2}/gi, (code) => {
      const sign = String.fromCharCode(parseInt(code.slice(1), 16));
      return /[\w.~-]/.test(sign) ? sign : code.toUpperCase();
    })
    .replace(/[^\x21-\x7e]+/g, encodeURIComponent);
}

/** True if robots.txt blocks `path`. Longest-match wins; Allow wins ties (Google's rule). */
export function robotsBlocks(path: string, disallow: string[], allow: string[] = []): boolean {
  let d = -1;
  let a = -1;
  const asked = spell(path);
  for (const r of disallow) d = Math.max(d, robotsMatchLen(asked, spell(r)));
  for (const r of allow) a = Math.max(a, robotsMatchLen(asked, spell(r)));
  if (d < 0) return false; // nothing disallows it
  return a < d; // blocked only if no equal-or-more-specific Allow
}

/**
 * Canonical comparison/graph key for a URL: lowercased host, no fragment, and no
 * trailing slash (except root). Lets sitemap URLs, canonicals, and crawl records
 * be matched despite trailing-slash/case differences. Query is preserved.
 */
export function normKey(u: string, base?: string): string {
  try {
    const url = new URL(u, base);
    url.hash = "";
    url.hostname = url.hostname.toLowerCase();
    if (url.pathname.length > 1 && url.pathname.endsWith("/")) url.pathname = url.pathname.slice(0, -1);
    return url.href;
  } catch {
    return u;
  }
}
