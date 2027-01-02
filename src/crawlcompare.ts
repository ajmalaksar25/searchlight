import { isGone, linkKnown, loadKnown, weightKnown, type Crawl, type CrawlRecord } from "./crawl.js";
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

/** The rules that need an answer from another server, with what a page has there. */
const IMAGE_RULES: Record<string, { on: (r: CrawlRecord) => string[] | undefined; known: (crawl: Crawl, url: string) => boolean }> = {
  "social:image-broken": { on: (r) => r.images && (r.shareImage ? [r.shareImage] : []), known: ({ images }, url) => loadKnown(images?.[url]) },
  "img:heavy": { on: (r) => r.images, known: ({ images }, url) => weightKnown(images?.[url]) },
  "links:dead": { on: (r) => (r.moreLinks ? undefined : r.externalLinks), known: ({ links }, url) => linkKnown(links?.[url]) },
};

export const isHtml = (r: CrawlRecord): boolean => r.status === 200 && (r.contentType ?? "").includes("text/html");
const redirects = (r: CrawlRecord) => r.redirectChain.length > 0;
const answers = (status: number) => (status >= 200 && status < 300) || isGone(status);

/** Whether the crawl got to the bottom of an address: it answered, is gone for good, or leads to a page that did. */
export function settled(r: CrawlRecord | undefined, records: Crawl["records"], inSite: (u: string) => boolean): boolean {
  if (!r || r.error || r.redirectLoop) return false;
  if (!redirects(r)) return answers(r.status);
  if (r.finalUrl === r.url) return false; // a redirect without a target
  if (!inSite(r.finalUrl)) return r.finalStatus === undefined || answers(r.finalStatus);
  const target = records[r.finalUrl];
  return !!target && !target.error && !redirects(target) && answers(target.status);
}

/**
 * The page a link ends on, as a key for all its spellings. A link to a redirect credits its target, or that would look
 * orphaned. What the exact address did comes first: /a/ can be a page while /a redirects somewhere else. Null when it
 * ends on an address that does not work while another spelling does: that link never reaches the page.
 */
export function landing(records: Crawl["records"]): (link: string) => string | null {
  const all = Object.values(records);
  const leads = new Map(all.filter(redirects).map((r) => [normKey(r.url), normKey(r.finalUrl)]));
  const pages = new Set(all.filter(isHtml).map((r) => normKey(r.url)));
  return (link) => {
    const exact = records[link];
    if (!exact) return leads.get(normKey(link)) ?? normKey(link);
    const key = normKey(exact.finalUrl);
    const end = redirects(exact) ? records[exact.finalUrl] : exact;
    return end && !redirects(end) && end.status !== 200 && pages.has(key) ? null : key;
  };
}

/** An address without protocol and www. A site that moves between those keeps its pages. */
export const place = (url: string) => url.replace(/^https?:\/\/(www\.)?/i, "");

/** How many pages only one of the two crawls read. An address served with and without www is two pages. */
export function pageDifference(before: Crawl, after: Crawl): { onlyBefore: number; onlyNow: number } {
  const difference = new Map<string, number>();
  const count = ({ records }: Crawl, step: number) => {
    for (const r of Object.values(records)) if (isHtml(r)) difference.set(place(normKey(r.url)), (difference.get(place(normKey(r.url))) ?? 0) + step);
  };
  count(before, -1);
  count(after, 1);
  const n = [...difference.values()];
  return { onlyBefore: -n.reduce((sum, d) => sum + Math.min(d, 0), 0), onlyNow: n.reduce((sum, d) => sum + Math.max(d, 0), 0) };
}

class Side {
  readonly records: Crawl["records"];
  private readonly sets = new Map<string, { bad: Set<CrawlRecord>; checked: Set<CrawlRecord> }>();
  private readonly leadingTo = new Map<string, CrawlRecord[]>();
  private readonly unreadIn = new Map<string[], string[]>();
  private linked?: Map<string, { page: string; link: string }[]>;

  constructor(readonly audited: Audited, private readonly inSite: (u: string) => boolean) {
    this.records = audited.crawl.records;
    for (const r of Object.values(this.records)) {
      // Every stop of a redirect is in use, also one that was only passed through.
      for (const url of new Set([...r.internalLinks, ...r.redirectChain.map((h) => h.url), ...(redirects(r) ? [r.finalUrl] : [])])) {
        if (url !== r.url) (this.leadingTo.get(url) ?? this.leadingTo.set(url, []).get(url)!).push(r);
      }
    }
  }

  rule(id: string) {
    const { records, checked } = this.audited.rules.get(id)!;
    return this.sets.get(id) ?? this.sets.set(id, { bad: new Set(records), checked: new Set(checked) }).get(id)!;
  }
  sources = (url: string) => this.leadingTo.get(url) ?? [];
  settled = (url: string) => settled(this.records[url], this.records, this.inSite);

  /** The same address with or without www, when this crawl saw the home page of its host lead there: the site moved. */
  movedTo(url: string): string | undefined {
    const { origin } = new URL(url);
    const home = this.records[`${origin}/`];
    if (!home || !redirects(home)) return undefined;
    const to = new URL(home.finalUrl).origin;
    return to !== origin && place(to) === place(origin) ? to + url.slice(origin.length) : undefined;
  }

  /** Whether this crawl got to the bottom of a page of the other one, also under the host the site moved to. */
  read(url: string): boolean {
    const at = this.records[url] ? url : this.movedTo(url);
    return !!at && this.settled(at);
  }

  /** The addresses of a group that this crawl did not get to the bottom of. Kept, as a whole site can share one title. */
  unread(group: string[]): string[] {
    return this.unreadIn.get(group) ?? this.unreadIn.set(group, group.filter((url) => !this.settled(url))).get(group)!;
  }

  /** The links that keep a page from being an orphan, counted as site_audit does: any spelling, also through a redirect. */
  linksTo(url: string): { page: string; link: string }[] {
    if (!this.linked) {
      this.linked = new Map();
      const endOf = landing(this.records);
      for (const r of Object.values(this.records)) for (const link of r.internalLinks) {
        const to = endOf(link);
        if (to && to !== normKey(r.url)) (this.linked.get(to) ?? this.linked.set(to, []).get(to)!).push({ page: r.url, link });
      }
    }
    return this.linked.get(normKey(url)) ?? [];
  }

  unknownImages(id: string, r: CrawlRecord): string[] | undefined {
    const { on, known } = IMAGE_RULES[id];
    return on(r)?.filter((url) => !known(this.audited.crawl, url));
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
    const names = [url, there.movedTo(url)].filter((u) => u !== undefined);
    if (!there.audited.crawl.done || names.some((u) => there.records[u] || there.sources(u).length)) return false;
    const sources = here.sources(url);
    return there === now
      ? sources.length > 0 && sources.every((s) => there.read(s.url))
      : sources.some((s) => there.read(s.url) && !isGone(there.records[s.url]?.status));
  };

  /**
   * What `there` says about a page that has the problem in `here`. Only the address itself can answer, the page it now
   * redirects to, or its twin on the host the whole site moved to. Another address with the same path proves nothing.
   */
  const ask = (id: string, r: CrawlRecord, here: Side, there: Side): Answer => {
    const { bad, checked } = there.rule(id);
    const exact = there.records[r.url];
    if (exact && bad.has(exact)) return { is: "bad", as: exact };
    if (id.startsWith("redirect:")) return exact ? (checked.has(exact) ? CLEAR : UNKNOWN) : leftOut(r.url, here, there) ? CLEAR : UNKNOWN;

    const aboutTheAddress = id.startsWith("status:");
    const found = exact ?? (there.sources(r.url).length ? undefined : there.records[there.movedTo(r.url) ?? ""]);
    if (!found) return aboutTheAddress && leftOut(r.url, here, there) ? CLEAR : UNKNOWN;
    const page = redirects(found) && !bad.has(found) ? there.records[found.finalUrl] : found;
    // Another address stands in for this page only when the other crawl did not have it as a page of its own already.
    const free = !page || page === exact || !here.records[page.url] || !isHtml(here.records[page.url]);
    if (page && bad.has(page) && (aboutTheAddress || free)) return { is: "bad", as: page };
    if (page === found) return free && checked.has(page) ? evidence(id, r, page, here, there) : UNKNOWN;
    if (!there.settled(found.url)) return UNKNOWN;
    // It left the site: whether the address works is known when it was opened, what the page there says is not.
    if (!page) return aboutTheAddress && found.finalStatus !== undefined && !isGone(found.finalStatus) ? CLEAR : UNKNOWN;
    return bad.has(page) || checked.has(page) ? evidence(id, r, page, here, there) : UNKNOWN;
  };

  /** The page was read without the problem. Is that enough, or does the rule also depend on an image or another page? */
  const evidence = (id: string, r: CrawlRecord, seen: CrawlRecord, here: Side, there: Side): Answer => {
    if (id in IMAGE_RULES) {
      // An image nothing is known about may be the bad one under a new address. One that was silent both times is no news.
      const silentHere = new Set(here.unknownImages(id, r));
      const silent = there.unknownImages(id, seen);
      if (!silent || silent.some((url) => !silentHere.has(url))) return UNKNOWN;
    }
    if (id === "links:orphan") {
      // A link counts as added or removed when the other crawl read the page it is on, and every step from there. For an
      // added one, that crawl may also have had no link to the page it is on. Either way one link must be sure to reach
      // the page: it names the very address, or was followed. Another spelling may be blocked, or lead nowhere.
      const sure = (by: Side, url: string) => ({ link }: { link: string }) => link === url || !!by.records[link];
      const steps = (by: Side, link: string) => (by.records[link] ? by.settled(link) : !by.sources(link).length);
      const proven = there === now
        ? now.linksTo(seen.url).filter(sure(now, seen.url)).some(({ page, link }) => (was.read(page) || leftOut(page, now, was)) && steps(was, link))
        : was.linksTo(seen.url).some(sure(was, seen.url)) && was.linksTo(seen.url).every(({ page, link }) => now.read(page) && steps(now, link));
      return proven ? CLEAR : UNKNOWN;
    }
    const group = here.audited.rules.get(id)!.partners?.(r);
    return !group || there.unread(group).every((url) => url === r.url) ? CLEAR : UNKNOWN;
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
      changes[!answer || answer.is === "bad" ? "stillOpen" : answer.is === "clear" ? "new" : "notCheckedBefore"].push(r);
    }
    return changes;
  };
}
