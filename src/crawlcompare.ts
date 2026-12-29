import { loadKnown, weightKnown, type Crawl, type CrawlRecord } from "./crawl.js";
import type { Rule } from "./siteaudit.js";
import { boundaryFor, normKey } from "./util/web.js";

/**
 * What changed between two crawls, page by page and rule by rule. Each crawl gives one of three answers about a page:
 * the problem is there, it is not, or this crawl cannot tell (the page was not read, an image gave no answer, the other
 * page it was compared with is missing). Only "there, then not" is a fix and only "not, then there" is new. Whatever one
 * of the crawls cannot tell is listed apart, never counted either way.
 */

/** One crawl with what site_audit made of it. */
export interface Audited {
  crawl: Crawl;
  rules: Map<string, Rule>;
}

export interface RuleChanges {
  stillOpen: CrawlRecord[];
  new: CrawlRecord[];
  notCheckedBefore: CrawlRecord[];
  fixed: CrawlRecord[];
  notRecrawled: CrawlRecord[];
}

/** The rules that need an answer from the image's server, with the images a page has. */
const IMAGE_RULES: Record<string, { on: (r: CrawlRecord) => string[] | undefined; known: typeof loadKnown }> = {
  "social:image-broken": { on: (r) => r.images && (r.shareImage ? [r.shareImage] : []), known: loadKnown },
  "img:heavy": { on: (r) => r.images, known: weightKnown },
};

export const isHtml = (r: CrawlRecord): boolean => r.status === 200 && (r.contentType ?? "").includes("text/html");
const redirects = (r: CrawlRecord) => r.redirectChain.length > 0;
const isGone = (r: CrawlRecord) => r.status === 404 || r.status === 410;

/** Whether the crawl got to the bottom of an address: it answered, is gone for good, or leads somewhere that was read too. */
export function settled(r: CrawlRecord | undefined, records: Crawl["records"], inSite: (u: string) => boolean): boolean {
  if (!r || r.error || r.redirectLoop) return false;
  if (!redirects(r)) return (r.status >= 200 && r.status < 300) || isGone(r);
  if (r.finalUrl === r.url) return false; // a redirect without a target
  return !inSite(r.finalUrl) || (records[r.finalUrl]?.status ?? 0) > 0;
}

/** An address without protocol and www. A site that moves between those keeps its pages. */
const place = (url: string) => url.replace(/^https?:\/\/(www\.)?/i, "");

/** Pages read by only one of the two crawls. */
export function pageDifference(before: Crawl, after: Crawl): { onlyBefore: number; onlyNow: number } {
  const pages = ({ records }: Crawl) => new Set(Object.values(records).filter(isHtml).map((r) => place(normKey(r.url))));
  const [was, now] = [pages(before), pages(after)];
  return { onlyBefore: [...was].filter((p) => !now.has(p)).length, onlyNow: [...now].filter((p) => !was.has(p)).length };
}

class Side {
  readonly records: Crawl["records"];
  private readonly sets = new Map<string, { bad: Set<CrawlRecord>; checked: Set<CrawlRecord> }>();
  private readonly byKey = new Map<string, CrawlRecord[]>();
  private readonly byPlace = new Map<string, CrawlRecord[]>();
  private readonly leadingTo = new Map<string, CrawlRecord[]>();

  constructor(readonly audited: Audited, private readonly inSite: (u: string) => boolean) {
    this.records = audited.crawl.records;
    const push = (map: Map<string, CrawlRecord[]>, key: string, r: CrawlRecord) => (map.get(key) ?? map.set(key, []).get(key)!).push(r);
    for (const r of Object.values(this.records)) {
      push(this.byKey, normKey(r.url), r);
      push(this.byPlace, place(r.url), r);
      // Every stop of a redirect is in use, also one that was only passed through.
      for (const url of new Set([...r.internalLinks, ...r.redirectChain.map((h) => h.url), ...(redirects(r) ? [r.finalUrl] : [])])) if (url !== r.url) push(this.leadingTo, url, r);
    }
  }

  rule(id: string) {
    const { records, checked } = this.audited.rules.get(id)!;
    return this.sets.get(id) ?? this.sets.set(id, { bad: new Set(records), checked: new Set(checked) }).get(id)!;
  }
  spellings = (url: string) => this.byKey.get(normKey(url)) ?? [];
  twins = (url: string) => (this.byPlace.get(place(url)) ?? []).filter((r) => r.url !== url);
  sources = (url: string) => this.leadingTo.get(url) ?? [];
  settled = (url: string) => settled(this.records[url], this.records, this.inSite);
  unknownImages(id: string, r: CrawlRecord): string[] | undefined {
    const { on, known } = IMAGE_RULES[id];
    return on(r)?.filter((url) => !known(this.audited.crawl.images?.[url]));
  }
}

type Answer = { is: "bad"; as: CrawlRecord } | { is: "clear" } | { is: "unknown" };
const CLEAR: Answer = { is: "clear" };
const UNKNOWN: Answer = { is: "unknown" };

export function compareCrawls(siteUrl: string, before: Audited, after: Audited): (id: string) => RuleChanges {
  const inSite = boundaryFor(siteUrl);
  const was = new Side(before, inSite);
  const now = new Side(after, inSite);

  /**
   * An address `there` never came across, though `here` did. Silence is proof when that crawl finished, nothing in it
   * leads to the address, and it did read the pages that lead there in the other crawl: all of them to say a link is
   * gone, one of them to say a link was added.
   */
  const leftOut = (url: string, here: Side, there: Side): boolean => {
    if (!there.audited.crawl.done || there.records[url] || there.sources(url).length) return false;
    const sources = here.sources(url);
    return there === now
      ? sources.length > 0 && sources.every((s) => there.settled(s.url))
      : sources.some((s) => there.settled(s.url) && !isGone(there.records[s.url]));
  };

  /** What `there` says about a page that has the problem in `here`. */
  const ask = (id: string, r: CrawlRecord, here: Side, there: Side): Answer => {
    const { bad, checked } = there.rule(id);
    const aboutTheAddress = /^(status|redirect):/.test(id);
    const exact = there.records[r.url];
    // Stands in for this page only when the other crawl did not have it as a page of its own already.
    const free = (t: CrawlRecord) => !here.records[t.url] || redirects(here.records[t.url]);

    if (id.startsWith("redirect:")) return !exact ? (leftOut(r.url, here, there) ? CLEAR : UNKNOWN) : bad.has(exact) ? { is: "bad", as: exact } : checked.has(exact) ? CLEAR : UNKNOWN;

    if (exact && redirects(exact)) {
      if (!there.settled(r.url)) return UNKNOWN;
      const target = there.records[exact.finalUrl];
      if (!target) return CLEAR; // it left the site
      if (bad.has(target) && (aboutTheAddress || free(target))) return { is: "bad", as: target };
      return bad.has(target) || checked.has(target) ? evidence(id, r, target, here, there) : UNKNOWN;
    }
    const twins = there.twins(r.url).filter(free);
    // /a and /a/ are judged as one page by most rules, so the answer about a page that was read can stand under the other.
    const seen = (aboutTheAddress ? [exact ?? twins.find((t) => bad.has(t)) ?? twins[0]] : [exact, ...(exact && isHtml(exact) ? there.spellings(r.url) : []), ...twins])
      .find((c) => c && (bad.has(c) || checked.has(c)));
    if (!seen) return !exact && (aboutTheAddress || id.startsWith("dup:url-")) && leftOut(r.url, here, there) ? CLEAR : UNKNOWN;
    return bad.has(seen) ? { is: "bad", as: seen } : evidence(id, r, seen, here, there);
  };

  /** The page was read without the problem. Is that enough, or does the rule also depend on an image or another page? */
  const evidence = (id: string, r: CrawlRecord, seen: CrawlRecord, here: Side, there: Side): Answer => {
    if (id in IMAGE_RULES) {
      // An image nothing is known about may be the bad one under a new address. One that was silent both times is no news.
      const silentHere = new Set(here.unknownImages(id, r));
      const silent = there.unknownImages(id, seen);
      if (!silent || silent.some((url) => !silentHere.has(url))) return UNKNOWN;
    }
    const partners = here.audited.rules.get(id)!.partners?.(r) ?? [];
    return partners.every((url) => there.settled(url) || leftOut(url, here, there)) ? CLEAR : UNKNOWN;
  };

  return (id) => {
    const changes: RuleChanges = { stillOpen: [], new: [], notCheckedBefore: [], fixed: [], notRecrawled: [] };
    const open = new Set<CrawlRecord>();
    for (const r of was.rule(id).bad) {
      const answer = ask(id, r, was, now);
      if (answer.is === "bad") open.add(answer.as);
      else changes[answer.is === "clear" ? "fixed" : "notRecrawled"].push(r);
    }
    for (const r of now.rule(id).bad) {
      const answer = open.has(r) ? null : ask(id, r, now, was);
      // Without links to it any more, or only because the page that has the link could not be read this time?
      const lostSight = id === "links:orphan" && was.sources(r.url).some((s) => !now.settled(s.url));
      changes[!answer || answer.is === "bad" ? "stillOpen" : answer.is === "clear" && !lostSight ? "new" : "notCheckedBefore"].push(r);
    }
    return changes;
  };
}
