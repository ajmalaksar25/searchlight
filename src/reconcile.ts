import type { CrawlCache, CrawlRecord, Robots } from "./crawl.js";
import { place } from "./crawlcompare.js";
import { onePerKey } from "./siteaudit.js";
import { hostOf } from "./traffic.js";
import { normKey, robotsBlocks } from "./util/web.js";

/**
 * The findings no single source can see: what the site's own pages say against its sitemaps, robots.txt and Google's
 * index. Each is a question about one address with three answers, as in crawlcompare.ts: the problem is there, it is
 * not, or nobody can tell, because a page, a sitemap or a robots.txt could not be read.
 */

/** What was read next to the crawl. Kept with a snapshot, so a later one can ask it about any address. */
export interface Evidence {
  /** Every page of this site in the sitemaps that could be read. */
  listed: string[];
  /** The sitemaps and robots.txt files that gave no usable answer. A missing one (404) did answer. */
  unread: string[];
  /** robots.txt rules by host, of the hosts whose file is known. */
  robots: Record<string, Pick<Robots, "disallow" | "allow">>;
  /** The inspected pages, and whether Google lists them. */
  indexed: Record<string, boolean>;
}

type Answer = "bad" | "clear" | "unknown";
const NOWHERE = "nowhere"; // a loop, or a redirect without a target

interface Rule {
  among: (r: Reconciled) => string[];
  judge: (r: Reconciled, url: string) => Answer;
  /** About an address as it stands in a sitemap. */
  listed?: true;
}

const RULES: Record<string, Rule> = {
  "reconcile:sitemap-noindex": {
    listed: true,
    among: (r) => r.evidence.listed,
    judge: (r, url) => {
      const page = r.end(url);
      if (!page || page === NOWHERE) return "unknown";
      return page.noindex ? "bad" : indexable(page) ? "clear" : "unknown";
    },
  },
  "reconcile:sitemap-robots": {
    listed: true,
    among: (r) => r.evidence.listed,
    judge: ({ evidence }, url) => {
      const rules = evidence.robots[hostOf(url)];
      if (!rules) return "unknown";
      const { pathname, search } = new URL(url);
      return robotsBlocks(pathname + search, rules.disallow, rules.allow) ? "bad" : "clear";
    },
  },
  "reconcile:sitemap-non200": {
    listed: true,
    among: (r) => r.evidence.listed,
    judge: (r, url) => {
      const status = r.find(url)?.status;
      return !status ? "unknown" : status >= 300 ? "bad" : "clear";
    },
  },
  "reconcile:canonical-nonindexable": {
    among: (r) => Object.values(r.records).filter((p) => p.canonical).map((p) => p.url),
    judge: (r, url) => {
      const page = r.end(url);
      if (!page || page === NOWHERE || !parsed(page)) return "unknown";
      if (!page.canonical || !URL.canParse(page.canonical, page.finalUrl)) return "clear";
      const named = new URL(page.canonical, page.finalUrl).href;
      return normKey(named) === normKey(page.url) ? "clear" : r.shows(named, page);
    },
  },
  "reconcile:indexed-broken": {
    among: ({ evidence }) => Object.keys(evidence.indexed).filter((url) => evidence.indexed[url]),
    judge: (r, url) => {
      if (r.evidence.indexed[url] === false) return "clear"; // Google does not list it (any more)
      const shown = r.shows(url);
      return shown === "bad" && !r.evidence.indexed[url] ? "unknown" : shown;
    },
  },
};

/** An older version, or an empty answer, leaves a page without these details. */
const parsed = (r: CrawlRecord) => r.status === 200 && (r.metaDescription !== undefined || !(r.contentType ?? "").includes("text/html"));
const indexable = (r: CrawlRecord) => parsed(r) && !r.noindex;
const key = (url: string) => place(normKey(url));

export class Reconciled {
  private readonly byKey: Map<string, CrawlRecord>;
  private readonly listedAs = new Map<string, string[]>();

  constructor(readonly records: CrawlCache, readonly evidence: Evidence) {
    this.byKey = onePerKey(Object.values(records));
    for (const url of evidence.listed) (this.listedAs.get(key(url)) ?? this.listedAs.set(key(url), []).get(key(url))!).push(url);
  }

  find = (url: string): CrawlRecord | undefined => this.records[url] ?? this.byKey.get(normKey(url));

  /** The page an address ends on. Undefined when the crawl did not get to the bottom of it. */
  end(url: string): CrawlRecord | typeof NOWHERE | undefined {
    const r = this.find(url);
    if (!r?.status || r.error) return undefined;
    if (!r.redirectChain.length) return r;
    if (r.redirectLoop || r.finalUrl === r.url) return NOWHERE;
    const page = this.records[r.finalUrl];
    if (page) return page.status && !page.error && !page.redirectChain.length ? page : undefined;
    // Outside this site only the status and the headers were looked at, not what the page itself says.
    return r.finalStatus ? { ...r, status: r.finalStatus, metaDescription: undefined } : undefined;
  }

  /** Whether an address leads to a page Google can show: "bad" when it is broken or set to noindex. */
  shows(url: string, except?: CrawlRecord): Answer {
    const page = this.end(url);
    if (!page) return "unknown";
    if (page === except) return "clear";
    if (page === NOWHERE || page.status >= 400 || page.noindex) return "bad";
    return indexable(page) ? "clear" : "unknown";
  }

  /** The addresses with this problem. */
  bad = (id: string): string[] => RULES[id].among(this).filter((url) => RULES[id].judge(this, url) === "bad");

  /** What this one says about an address that has the problem in `other`. */
  about(id: string, url: string, other: Reconciled): Answer {
    const { listed, judge } = RULES[id];
    if (!listed) return judge(this, url);
    // The sitemap may name it in another spelling by now.
    const own = this.listedAs.get(key(url)) ?? [];
    // Not in a sitemap says something only when every sitemap the other one had was read here.
    if (!own.length && !this.evidence.unread.every((u) => other.evidence.unread.includes(u))) return "unknown";
    // Or it names the address this one redirects to now.
    const names = own.length ? own : (this.listedAs.get(key(this.find(url)?.finalUrl ?? url)) ?? []);
    const answers = names.map((u) => judge(this, u));
    return answers.includes("bad") ? "bad" : answers.includes("unknown") ? "unknown" : "clear";
  }
}

/** Whether a finding that only one of two snapshots has was really solved in between, or really is new. */
export function provenChange(id: string, had: Reconciled, hasNot: Reconciled, since: "gone" | "added"): boolean {
  if (!(id in RULES)) return false;
  const urls = had.bad(id);
  const clear = (url: string) => hasNot.about(id, url, had) === "clear";
  return urls.length > 0 && (since === "gone" ? urls.every(clear) : urls.some(clear));
}
