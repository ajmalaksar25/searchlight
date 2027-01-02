import type { Finding, Severity } from "./diagnose.js";
import { HEAVY_IMAGE_KB, latestCrawl, loadPreviousCrawl, type Crawl, type CrawlCache, type CrawlRecord } from "./crawl.js";
import { compareCrawls, isHtml, landing, pageDifference, settled } from "./crawlcompare.js";
import { hidesFromAi, OVER_LIMIT_FIX, OVER_LIMIT_WHY, SCRIPT_ONLY_FIX, SCRIPT_ONLY_WHY, UNREADABLE_FIX, UNREADABLE_WHY } from "./audit.js";
import { boundaryFor, normKey, sitesOn, type SiteShare } from "./util/web.js";
import { stepsFor } from "./platforms.js";
import { DATES_FIX, DATES_WHY } from "./schemadates.js";
import { siteSpeed, type SiteSpeed } from "./speed.js";

/**
 * Turns a crawl (crawl.json, produced by crawl_site) into a triaged, site-wide
 * technical-SEO report: status inventory, redirect chains/loops, indexability,
 * canonical health, titles/descriptions/H1/alt text, and the internal-link graph
 * with orphan detection. Findings
 * use the same shape as diagnose_site, ranked by severity then affected-page
 * count ("fix these first"). Pure-crawl signals only — cross-source (sitemap ×
 * GSC × crawl) reconciliation is diagnose_site's job, so the two don't
 * double-count.
 */

export interface SiteAudit {
  siteUrl: string;
  crawledPages: number;
  done: boolean;
  score: number | null;
  grade: string | null;
  headline: string;
  sites?: SiteShare[]; // when the pages belong to more than one site on the domain
  scopeNote?: string;
  platform: string | null; // the website builder most pages come from
  speed?: SiteSpeed; // the last page_speed of the front page; the grade is about the crawl alone
  metrics: {
    total: number;
    htmlPages: number;
    knownUrls: number;
    indexable: number;
    noindex: number;
    redirected: number;
    broken: number; // 4xx + 5xx
    errors: number; // fetch failures (status 0)
    orphans: number | null;
    statusCounts: Record<string, number>;
  };
  graph: {
    nodes: number;
    edges: number;
    orphanSample: string[];
    mostLinked: { url: string; inLinks: number }[];
  };
  findings: Finding[];
}

function pathOf(u: string): string {
  try {
    return new URL(u).pathname;
  } catch {
    return u;
  }
}

const SEV_WEIGHT: Record<Severity, number> = { critical: 3, warning: 2, info: 1, good: 0 };

/** What one rule found: the affected pages, and what a fix needs to know about each. */
export interface Rule {
  finding?: Finding;
  records: CrawlRecord[];
  /** Every address this crawl could judge by this rule. What is not in here says nothing about it, good or bad. */
  checked: CrawlRecord[];
  /** The addresses that make a page fail the rule together, such as all pages with one title. One list per group. */
  partners?: (r: CrawlRecord) => string[];
  detail?: (r: CrawlRecord) => Record<string, unknown>;
}

export interface AffectedPage {
  url: string;
  redirectedFrom?: string[]; // other addresses that redirect here
  linkedFrom: string[]; // pages linking to it, directly or through one of those
  [detail: string]: unknown;
}

export interface RuleAudit extends Partial<Pick<Finding, "severity" | "title" | "why" | "whatToDo" | "steps">> {
  siteUrl: string;
  rule: string;
  total: number;
  offset: number;
  nextOffset?: number; // set when there is more
  pages: AffectedPage[];
  note?: string;
}

const NO_CRAWL = "No crawl data yet — run crawl_site first, then re-run site_audit.";
// One page of a rule list ends at whichever comes first. A single row is never cut.
const PAGE_ROWS = 50;
const PAGE_LINKS = 500;

export function siteAudit(siteUrl: string): SiteAudit & { speed: SiteSpeed } {
  const crawl = latestCrawl(siteUrl), { findings, ...audit } = analyzeCrawl(siteUrl, crawl).audit;
  return { ...audit, speed: siteSpeed(siteUrl, crawl.records), findings };
}

/** For a baseline: how many pages a crawl read, how many addresses each rule affects, and which sites they are on. */
export function pageCheckCounts(siteUrl: string, crawl: Crawl) {
  const { audit, rules } = analyzeCrawl(siteUrl, crawl);
  return {
    pages: audit.metrics.htmlPages,
    affected: Object.fromEntries([...rules].filter(([, { records }]) => records.length).map(([id, { records }]) => [id, records.length])),
  };
}

export interface RuleChange {
  rule: string;
  before: number; // affected addresses in each crawl
  after: number;
  fixed: number;
  new: number;
  stillOpen: number;
  notCheckedBefore?: number; // left out when none
  notRecrawled?: number;
}

/** Per rule, what changed from one crawl to another. Rules without an affected page in either are left out. */
export function ruleChanges(siteUrl: string, before: Crawl, after: Crawl): RuleChange[] {
  const [was, now] = [before, after].map((crawl) => ({ crawl, rules: analyzeCrawl(siteUrl, crawl).rules }));
  const changes = compareCrawls(siteUrl, was, now);
  return [...now.rules.keys()].flatMap((rule) => {
    const count = { before: was.rules.get(rule)!.records.length, after: now.rules.get(rule)!.records.length };
    if (!count.before && !count.after) return [];
    const c = changes(rule);
    return [{ rule, ...count, fixed: c.fixed.length, new: c.new.length, stillOpen: c.stillOpen.length,
      ...(c.notCheckedBefore.length && { notCheckedBefore: c.notCheckedBefore.length }),
      ...(c.notRecrawled.length && { notRecrawled: c.notRecrawled.length }) }];
  });
}

/** The sites two crawls are about, also one that only the earlier crawl came across. Pages are counted in the later one. */
export function sitesInBoth(siteUrl: string, before: Crawl, after: Crawl) {
  return sitesOn(siteUrl, Object.values(after.records).filter(isHtml).map((r) => r.url), [...Object.keys(before.records), ...Object.keys(after.records)]);
}

function findRule(rules: Map<string, Rule>, rule: string): Rule {
  const hit = rules.get(rule);
  if (!hit) throw new Error(`Unknown rule "${rule}". Valid rules: ${[...rules.keys()].join(", ")}.`);
  return hit;
}

/** One page of affected records, each with its detail and the pages linking to it. */
function pageRows(cache: CrawlCache, records: CrawlRecord[], detail: Rule["detail"], offset: number) {
  // Exact URLs, not normKey: a page linking to /blog does not link to the /blog/ that redirects to it.
  const linkers = new Map<string, string[]>();
  const redirects = new Map<string, string[]>();
  const push = (map: Map<string, string[]>, k: string, v: string) => (map.get(k) ?? map.set(k, []).get(k)!).push(v);
  for (const r of Object.values(cache)) {
    for (const link of r.internalLinks) if (link !== r.url) push(linkers, link, r.url);
    if (r.redirectChain.length > 0 && r.finalUrl !== r.url) push(redirects, r.finalUrl, r.url);
  }

  const pages: AffectedPage[] = [];
  let links = 0;
  for (const r of records.slice(offset)) {
    const redirectedFrom = redirects.get(r.url);
    const linkedFrom = [...new Set([r.url, ...(redirectedFrom ?? [])].flatMap((u) => linkers.get(u) ?? []))];
    if (pages.length === PAGE_ROWS || (pages.length > 0 && links + linkedFrom.length > PAGE_LINKS)) break;
    links += linkedFrom.length;
    pages.push({ url: r.url, ...detail?.(r), ...(redirectedFrom && { redirectedFrom }), linkedFrom });
  }

  const end = offset + pages.length;
  return { total: records.length, offset, nextOffset: end < records.length ? end : undefined, pages };
}

/** Every page affected by one rule (a finding id), from `offset` on. */
export function siteAuditRule(siteUrl: string, rule: string, offset = 0): RuleAudit {
  const crawl = latestCrawl(siteUrl);
  const { audit, rules } = analyzeCrawl(siteUrl, crawl);
  const hit = findRule(rules, rule);
  const { severity, title, why, whatToDo, steps } = hit.finding ?? {};
  const rows = pageRows(crawl.records, hit.records, hit.detail, offset);
  const note = !audit.crawledPages ? audit.headline
    : !audit.done && rule === "links:orphan" ? "Finish the crawl before checking for orphaned pages."
    : !audit.done ? "This is a sample. More affected pages and incoming links may turn up."
    : rows.total === 0 ? "No crawled page is affected by this rule." : undefined;
  return { siteUrl, rule, severity, title, why, whatToDo, steps, ...rows, note };
}

/**
 * Before and after: the latest crawl against the one a reset replaced. Without
 * `rule`, counts per rule; with it, the pages, each marked with what changed.
 */
export function siteAuditCompare(siteUrl: string, rule?: string, offset = 0) {
  const previous = loadPreviousCrawl(siteUrl);
  const latest = latestCrawl(siteUrl);
  const after = analyzeCrawl(siteUrl, latest);
  if (rule) findRule(after.rules, rule);
  if (!previous) {
    return { siteUrl, note: "Nothing to compare yet. Fix things, run crawl_site with reset: true, then compare: the replaced crawl is kept." };
  }
  const before = analyzeCrawl(siteUrl, previous);
  const { onlyNow, onlyBefore } = pageDifference(previous, latest);
  const notes = [
    onlyNow + onlyBefore ? `Don't compare the two grades: the crawls did not read the same pages (${onlyNow} only now, ${onlyBefore} only before). The counts per rule do hold.` : "",
    latest.done ? "" : "The new crawl is not finished: run crawl_site (without reset) until done.",
    previous.done ? "" : "The earlier crawl was not finished, so for some pages it cannot tell whether a problem is new.",
    previous.done && latest.done ? "" : "Orphaned pages can only be compared after two complete crawls.",
  ].filter(Boolean);
  const head = {
    siteUrl,
    before: { crawledAt: previous.crawledAt, pages: before.audit.crawledPages, score: before.audit.score, grade: before.audit.grade },
    after: { crawledAt: latest.crawledAt, pages: after.audit.crawledPages, score: after.audit.score, grade: after.audit.grade },
    ...sitesInBoth(siteUrl, previous, latest),
    note: notes.join(" ") || undefined,
  };

  if (!rule) {
    const rules = ruleChanges(siteUrl, previous, latest).map(({ before: _, after: __, ...counts }) => counts);
    return {
      ...head,
      rules,
      ...(latest.done && rules.some((r) => "notRecrawled" in r) && { notRecrawled: "Had the problem before, and the new crawl cannot tell: it did not come across the page or could not open it (removed, no longer linked, or blocked), an image gave no answer, or the page it clashed with was not read. Don't call them fixed without checking." }),
      ...(rules.some((r) => "notCheckedBefore" in r) && { notCheckedBefore: "Have the problem now, and the earlier crawl cannot tell: it did not read the page or could not check it for this. They may have been like this all along." }),
      hint: "For the pages behind a count, call site_audit with compare: true and that rule.",
    };
  }

  const c = compareCrawls(siteUrl, { crawl: previous, rules: before.rules }, { crawl: latest, rules: after.rules })(rule);
  // The order rows are listed in: open ones first.
  const change = new Map<CrawlRecord, string>(Object.entries(c).flatMap(([name, recs]) => recs.map((r: CrawlRecord) => [r, name] as const)));
  const detail = after.rules.get(rule)!.detail;
  const open = (r: CrawlRecord) => ["new", "stillOpen", "notCheckedBefore"].includes(change.get(r)!);
  const rows = pageRows(latest.records, [...change.keys()], (r) => ({ change: change.get(r), ...(open(r) ? detail?.(r) : {}) }), offset);
  return { ...head, rule, ...rows };
}

const canonicalOf = (r: CrawlRecord) => (r.canonical && URL.canParse(r.canonical, r.finalUrl) ? new URL(r.canonical, r.finalUrl).href : null);

/** One record for all spellings of an address: a page, the one its canonical names. Never up to the order they were found in. */
export function onePerKey(records: CrawlRecord[]): Map<string, CrawlRecord> {
  const rank = (r: CrawlRecord) => (isHtml(r) ? 0 : 2) + (canonicalOf(r) === r.url ? 0 : 1);
  const best = new Map<string, CrawlRecord>();
  for (const r of records) {
    const known = best.get(normKey(r.url));
    if (!known || rank(r) < rank(known) || (rank(r) === rank(known) && r.url < known.url)) best.set(normKey(r.url), r);
  }
  return best;
}

function analyzeCrawl(siteUrl: string, crawl: Crawl): { audit: SiteAudit; rules: Map<string, Rule> } {
  const { records: cache, ...status } = crawl;
  const records = Object.values(cache);
  const inSite = boundaryFor(siteUrl);

  // --- internal-link graph (in-degree) ---
  const byKey = onePerKey(records);
  const endOf = landing(cache);
  const inDegree = new Map<string, number>();
  let edges = 0;
  for (const r of records) {
    for (const link of r.internalLinks) {
      const k = endOf(link);
      edges++;
      if (k && k !== normKey(r.url)) inDegree.set(k, (inDegree.get(k) ?? 0) + 1); // a self-link doesn't un-orphan a page
    }
  }
  const files = new Set(
    records.filter((r) => r.contentType && !r.contentType.includes("text/html")).map((r) => normKey(r.url))
  );
  const mostLinked = [...inDegree.entries()]
    .filter(([url]) => !files.has(url))
    .map(([url, inLinks]) => ({ url, inLinks }))
    .sort((a, b) => b.inLinks - a.inLinks)
    .slice(0, 10);

  const unreadable = records.filter((r) => isHtml(r) && r.error);
  const html200 = records.filter((r) => isHtml(r) && !r.error);
  // An older version, or an empty answer, leaves a page without these details.
  const parsed = html200.filter((r) => r.metaDescription !== undefined);
  const answered = records.filter((r) => settled(r, cache, inSite));

  // orphans: reachable 200 HTML pages nothing links to (excludes homepages at path "/")
  const orphans = status.done ? html200.filter(
    (r) => pathOf(r.url) !== "/" && normKey(r.url) !== normKey(siteUrl) && !inDegree.has(normKey(r.url))
  ) : [];

  const built = new Map<string, number>();
  for (const { platform } of html200) if (platform) built.set(platform, (built.get(platform) ?? 0) + 1);
  const platform = [...built].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;

  const findings: Finding[] = [];
  const rules = new Map<string, Rule>();
  /** Register a rule; it becomes a finding only when a page is affected. */
  const add = (
    severity: Severity,
    id: string,
    recs: CrawlRecord[],
    title: string,
    why: string,
    whatToDo: string,
    checked: CrawlRecord[],
    opts: { technical?: string; detail?: Rule["detail"]; partners?: Rule["partners"]; urls?: string[] } = {} // urls: when the finding counts something other than pages
  ) => {
    const urls = opts.urls ?? recs.map((r) => r.url);
    const finding: Finding | undefined = urls.length
      ? { id, severity, title, why, whatToDo, technical: opts.technical, count: urls.length, sampleUrls: urls.slice(0, 10) }
      : undefined;
    const steps = finding && stepsFor(id, platform);
    if (steps) finding.steps = steps;
    if (finding) findings.push(finding);
    rules.set(id, { finding, records: recs, checked, detail: opts.detail, partners: opts.partners });
  };

  // --- status inventory ---
  // The end of a redirect has a record of its own, unless it lies outside this site: then only this address tells.
  const statusOf = (r: CrawlRecord) => (r.finalStatus !== undefined && !inSite(r.finalUrl) ? r.finalStatus : r.status);
  const s4 = records.filter((r) => statusOf(r) >= 400 && statusOf(r) < 500);
  const s5 = records.filter((r) => statusOf(r) >= 500);
  const errs = records.filter((r) => r.status === 0);
  add("critical", "status:4xx", s4, `${s4.length} page${s4.length > 1 ? "s" : ""} return a 4xx error`, "Linked pages that return 'not found' or similar can't be indexed and waste crawl budget — and users hit dead ends.", "Fix or remove the links to these URLs, or restore the pages so they return 200.", answered, { detail: (r) => ({ status: statusOf(r) }) });
  add("critical", "status:5xx", s5, `${s5.length} page${s5.length > 1 ? "s" : ""} return a 5xx server error`, "Server errors make pages unreachable for Google and visitors — persistent 5xx can get pages dropped from the index.", "Investigate the server errors on these URLs and make them return 200.", answered, { detail: (r) => ({ status: statusOf(r) }) });
  add("warning", "status:error", errs, `${errs.length} URL${errs.length > 1 ? "s" : ""} could not be fetched`, "These didn't respond at all (DNS/timeout/connection) during the crawl, so neither we nor Google could read them.", "Check these URLs load in a browser; if they're dead, remove the links pointing to them.", answered, { detail: (r) => ({ error: r.error }) });

  // --- redirects ---
  const hops = (r: CrawlRecord) => ({ status: r.status, hops: r.redirectChain.map((h) => ({ url: h.url, status: h.status })), finalUrl: r.finalUrl, error: r.error });
  const loops = records.filter((r) => r.redirectLoop);
  const longChains = records.filter((r) => !r.redirectLoop && r.redirectChain.length > 1);
  const tempRedirects = records.filter((r) => r.redirectChain.some((h) => h.status === 302 || h.status === 307));
  add("critical", "html:unreadable", unreadable, `${unreadable.length} page${unreadable.length > 1 ? "s have" : " has"} HTML that could not be read`, UNREADABLE_WHY, UNREADABLE_FIX, records.filter(isHtml), { detail: (r) => ({ error: r.error }) });
  const tooLarge = parsed.filter((r) => r.tooLarge);
  add("warning", "html:too-large", tooLarge, `${tooLarge.length} page${tooLarge.length > 1 ? "s have" : " has"} more than 2 MB of HTML`, OVER_LIMIT_WHY, OVER_LIMIT_FIX, parsed);
  add("critical", "redirect:loop", loops, `${loops.length} URL${loops.length > 1 ? "s" : ""} redirect in a loop`, "A redirect loop never resolves — the page is completely unreachable for Google and users.", "Fix the redirect target so it lands on a single working URL that returns 200.", answered, { detail: hops });
  add("warning", "redirect:chain", longChains, `${longChains.length} URL${longChains.length > 1 ? "s" : ""} redirect through 2+ hops`, "Each extra hop slows the page and Google may stop following long chains, so link equity leaks.", "Collapse each chain to a single hop that goes straight to the final 200 URL.", answered, { technical: longChains[0] && `e.g. ${longChains[0].url} -> ${longChains[0].redirectChain.length} hops -> ${longChains[0].finalUrl}`, detail: hops });
  add("info", "redirect:temporary", tempRedirects, `${tempRedirects.length} redirect${tempRedirects.length > 1 ? "s use" : " uses"} a temporary (302/307) status`, "A 302/307 tells Google the move is temporary, so it keeps the OLD URL indexed. If the move is permanent that's the wrong signal.", "If the redirect is permanent, change it to a 301 so Google transfers ranking to the new URL.", answered, { detail: hops });

  // --- indexability ---
  const noidx = records.filter((r) => r.status === 200 && r.noindex);
  add("warning", "index:noindex", noidx, `${noidx.length} crawlable page${noidx.length > 1 ? "s have" : " has"} a noindex instruction`, "These pages load fine but tell Google to keep them out of search (via meta robots or X-Robots-Tag). Fine if intentional, a silent traffic leak if not.", "Confirm each of these should be hidden; remove the noindex from any that should rank.", records.filter((r) => r.status === 200 && (!isHtml(r) || r.metaDescription !== undefined)), { detail: (r) => ({ metaRobots: r.metaRobots, xRobotsTag: r.xRobotsTag }) });

  const noSnippet = records.filter((r) => r.status === 200 && !r.noindex && hidesFromAi(r));
  add("warning", "index:nosnippet", noSnippet, `${noSnippet.length} page${noSnippet.length > 1 ? "s forbid" : " forbids"} Google to quote ${noSnippet.length > 1 ? "them" : "it"}`, "With nosnippet or max-snippet:0, Google shows no description under the link and may not use the page in AI Overviews or AI Mode.", "Remove it from pages you want quoted and cited. To hide one passage only, put data-nosnippet on that element.", parsed.filter((r) => !r.noindex), { detail: (r) => ({ metaRobots: r.metaRobots, xRobotsTag: r.xRobotsTag }) });

  // --- structured data validity ---
  const invalidSchema = records.filter((r) => r.schemaInvalid > 0);
  add("warning", "schema:invalid", invalidSchema, `${invalidSchema.length} page${invalidSchema.length > 1 ? "s have" : " has"} invalid structured data`, "Google silently ignores JSON-LD it can't parse, so these pages get zero rich-result benefit and you never see an error.", "Fix the JSON syntax in the structured-data scripts (validate with Google's Rich Results Test).", parsed, { detail: (r) => ({ invalidBlocks: r.schemaInvalid }) });
  const oddDates = parsed.filter((r) => r.schemaDates?.length);
  add("info", "schema:dates", oddDates, `${oddDates.length} page${oddDates.length > 1 ? "s have" : " has"} dates in the structured data that Google finds incomplete`, DATES_WHY, DATES_FIX, parsed.filter((r) => r.schemaDates), { technical: oddDates[0] && `e.g. ${oddDates[0].url}: ${oddDates[0].schemaDates![0].where} is "${oddDates[0].schemaDates![0].value}", use ${oddDates[0].schemaDates![0].use}`, detail: (r) => ({ dates: r.schemaDates }) });

  // --- hreflang reciprocity (only when hreflang is used) ---
  const alternate = (href: string) => cache[href] ?? byKey.get(normKey(href));
  const lacksReturn = (r: CrawlRecord, href: string) => {
    const target = alternate(href);
    if (!target || !isHtml(target) || normKey(target.url) === normKey(r.url)) return false;
    return !target.hreflang.some((back) => normKey(back.href) === normKey(r.url));
  };
  // A language page of this site that is gone or was not read does not point back, and does not show that all is well.
  const opened = new Set(parsed);
  const hreflangKnown = parsed.filter((r) => r.hreflang.every((e) => !inSite(e.href) || opened.has(alternate(e.href)!)));
  const nonReciprocal = records.filter((r) => r.status === 200 && r.hreflang.some((e) => lacksReturn(r, e.href)));
  add("warning", "hreflang:non-reciprocal", nonReciprocal, `${nonReciprocal.length} page${nonReciprocal.length > 1 ? "s have" : " has"} a non-reciprocal hreflang link`, "hreflang must be mutual: if page A points to B as a language alternate, B must point back to A. One-way hreflang is ignored by Google, so your international pages don't get connected.", "Add the return hreflang link on each target page (every alternate should list all the others, including itself).", hreflangKnown, { detail: (r) => ({ noReturnLinkFrom: r.hreflang.filter((e) => lacksReturn(r, e.href)).map((e) => e.href) }) });

  // --- canonical health ---
  const missingCanon = html200.filter((r) => !r.canonical);
  // Hosts whose www and bare address compete: both answer, or one forwards to the other only "for now".
  const bare = (url: string) => (URL.canParse(url) ? new URL(url).host.replace(/^www\./, "") : "");
  const served = new Set(html200.map((r) => new URL(r.url).host));
  const competing = new Set([
    ...[...served].filter((h) => h.startsWith("www.") && served.has(h.slice(4))).map((h) => h.slice(4)),
    ...tempRedirects.flatMap((r) => r.redirectChain.flatMap(({ url, status }, i) => {
      const to = r.redirectChain[i + 1]?.url ?? r.finalUrl;
      return [302, 307].includes(status) && bare(url) === bare(to) && new URL(url).host !== new URL(to).host ? [bare(url)] : [];
    })),
  ]);
  const canonMatters = missingCanon.some((r) => competing.has(bare(r.url)));
  const hostProtoMismatch: CrawlRecord[] = [];
  const slashMismatch: CrawlRecord[] = [];
  for (const r of html200) {
    if (!r.canonical) continue;
    let canon: URL, self: URL;
    try {
      canon = new URL(r.canonical, r.finalUrl);
      self = new URL(r.url);
    } catch {
      continue;
    }
    if (canon.host !== self.host || canon.protocol !== self.protocol) {
      hostProtoMismatch.push(r);
    } else if (canon.pathname !== self.pathname && canon.search === self.search && normKey(canon.href) === normKey(self.href)) {
      slashMismatch.push(r); // same path, differs only by trailing slash
    }
  }
  add(canonMatters ? "warning" : "info", "canonical:missing", missingCanon, `${missingCanon.length} page${missingCanon.length > 1 ? "s have" : " has"} no canonical tag`, "Without a canonical, Google may treat URL variants (slashes, params, www) as duplicates and pick the wrong one." + (canonMatters ? " Here the address with www and the one without compete, so Google has to choose between them for every page." : ""), "Add a self-referencing canonical to each page.", parsed);
  add("warning", "canonical:host", hostProtoMismatch, `${hostProtoMismatch.length} page${hostProtoMismatch.length > 1 ? "s point" : " points"} their canonical at a different host/protocol`, "This is the www-vs-apex / http-vs-https canonical split — if the live redirect and the canonical disagree, Google sees duplicates and may index the wrong URL.", "Make the canonical host+protocol match the one you actually redirect to.", parsed, { technical: hostProtoMismatch[0] && `e.g. ${hostProtoMismatch[0].url} -> canonical ${hostProtoMismatch[0].canonical}`, detail: (r) => ({ canonical: r.canonical }) });
  add("info", "canonical:slash", slashMismatch, `${slashMismatch.length} canonical${slashMismatch.length > 1 ? "s differ" : " differs"} from the live URL only by a trailing slash`, "A canonical that doesn't exactly match the URL Google crawled adds a small ambiguity Google has to resolve.", "Make the canonical string exactly match the served URL (with or without the trailing slash, consistently).", parsed, { detail: (r) => ({ canonical: r.canonical }) });

  // --- duplicate URL variants (same page at slash/case variants) ---
  const byNorm = new Map<string, CrawlRecord[]>();
  for (const r of html200) {
    const k = normKey(r.url);
    (byNorm.get(k) ?? byNorm.set(k, []).get(k)!).push(r);
  }
  const variants = new Map([...byNorm].filter(([, a]) => a.length >= 2).map(([k, a]) => [k, a.map((r) => r.url)]));
  const variantDups = [...variants.values()].flat().map((url) => cache[url]);
  add("warning", "dup:url-variants", variantDups, `${variantDups.length} URLs are duplicate variants of another page`, "The same page is reachable at more than one URL (trailing-slash or case variants). Google splits ranking signals across them unless one canonical wins.", "Pick one URL form, 301 the variants to it, and make canonicals agree.", parsed, { partners: (r) => variants.get(normKey(r.url))!, detail: (r) => ({ variants: variants.get(normKey(r.url))!.filter((url) => url !== r.url) }) });

  // --- URL-parameter duplication ---
  const byPath = new Map<string, Set<string>>();
  for (const r of html200) {
    try {
      const u = new URL(r.url);
      if (!u.search) continue;
      const p = u.origin + u.pathname;
      (byPath.get(p) ?? byPath.set(p, new Set()).get(p)!).add(r.url);
    } catch {
      /* skip */
    }
  }
  const paramPaths = [...byPath].filter(([, s]) => s.size >= 2).map(([p, s]): [string, string[]] => [p, [...s]]);
  const paramGroup = new Map(paramPaths);
  const paramPages = paramPaths.flatMap(([, urls]) => urls.map((u) => cache[u]));
  add("info", "dup:url-params", paramPages, `${paramPaths.length} path${paramPaths.length > 1 ? "s have" : " has"} multiple URL-parameter variants`, "The same page crawled under different query strings can create near-duplicate URLs — wasting crawl budget and splitting signals.", "Canonicalize parameterized URLs to the clean version, or handle parameters consistently (consistent order, drop tracking params).", parsed, { partners: (r) => paramGroup.get(new URL(r.url).origin + new URL(r.url).pathname)!, urls: paramPaths.map(([p]) => p), detail: (r) => ({ path: new URL(r.url).pathname }) });

  // --- on-page: only pages Google would index under this address ---
  const htmlByKey = new Map(html200.map((r) => [normKey(r.url), r]));
  const canonicalElsewhere = (r: CrawlRecord) => {
    if (!r.canonical) return false;
    try {
      const canon = new URL(r.canonical, r.finalUrl);
      const self = new URL(r.url);
      if (normKey(canon.href) === normKey(self.href)) return false;
      if (htmlByKey.has(normKey(canon.href))) return true; // the page it names is checked instead
      // Only the host or protocol differs and that copy wasn't crawled: this one is the page to fix.
      return normKey(self.origin + canon.pathname + canon.search) !== normKey(self.href);
    } catch {
      return false;
    }
  };
  // one record per page: slash/case variants are reported by dup:url-variants
  const onPage = [...onePerKey(html200.filter((r) => !r.noindex && !canonicalElsewhere(r))).values()];
  const sharing = (text: (r: CrawlRecord) => string | null | undefined) => {
    const groups = new Map<string, CrawlRecord[]>();
    for (const r of onPage) {
      const t = (text(r) || "").trim().toLowerCase();
      if (!t) continue;
      (groups.get(t) ?? groups.set(t, []).get(t)!).push(r);
    }
    const shared = [...groups.values()].filter((a) => a.length >= 2);
    const groupOf = new Map(shared.flatMap((group) => {
      const urls = group.map((r) => r.url);
      return group.map((r) => [r, urls] as const);
    }));
    return { pages: shared.flat(), partners: (r: CrawlRecord) => groupOf.get(r)! }; // each group stays together
  };
  // A page hidden from Google, or whose canonical names another, is not judged: that is not the same as being fine.
  const judged = onPage.filter((r) => r.metaDescription !== undefined);
  const n = (recs: CrawlRecord[], one: string, many: string) => `${recs.length} page${recs.length > 1 ? `s ${many}` : ` ${one}`}`;

  const noTitle = onPage.filter((r) => !r.title);
  add("warning", "title:missing", noTitle, n(noTitle, "has no <title>", "have no <title>"), "The title is the clickable headline in Google results — without it Google invents one.", "Add a unique, descriptive <title> (≈50–60 characters) to each page.", judged);
  const longTitle = onPage.filter((r) => (r.title?.length ?? 0) > 60);
  add("info", "title:long", longTitle, n(longTitle, "has a title over 60 characters", "have a title over 60 characters"), "Titles over ~60 characters get cut off in search results.", "Tighten each title to ≈50–60 characters.", judged, { detail: (r) => ({ title: r.title, length: r.title!.length }) });
  const { pages: dupTitlePages, partners: titlePartners } = sharing((r) => r.title);
  add("info", "dup:titles", dupTitlePages, `${dupTitlePages.length} pages share a <title> with another page`, "Identical titles suggest near-duplicate or thin pages, and give Google no way to tell them apart in results.", "Give each page a unique, descriptive title reflecting its specific content.", judged, { partners: titlePartners, detail: (r) => ({ title: r.title }) });
  const noMeta = onPage.filter((r) => r.metaDescription === null);
  add("warning", "meta:missing", noMeta, n(noMeta, "has no meta description", "have no meta description"), "This is the summary text under your title in Google — without it Google picks a random snippet.", "Add a unique 1–2 sentence meta description (≈150–160 characters) to each page.", judged);
  const { pages: dupMeta, partners: metaPartners } = sharing((r) => r.metaDescription);
  add("info", "meta:duplicate", dupMeta, `${dupMeta.length} pages share a meta description with another page`, "A repeated description tells searchers nothing about which page they are looking at, and Google tends to replace it.", "Write a separate description for each page.", judged, { partners: metaPartners, detail: (r) => ({ metaDescription: r.metaDescription }) });
  const longMeta = onPage.filter((r) => (r.metaDescription?.length ?? 0) > 160);
  add("info", "meta:long", longMeta, n(longMeta, "has a description over 160 characters", "have a description over 160 characters"), "Google cuts a long description off, often in the middle of a sentence.", "Say the most important thing first, in about 150 to 160 characters.", judged, { detail: (r) => ({ metaDescription: r.metaDescription, length: r.metaDescription!.length }) });
  const scriptOnly = onPage.filter((r) => r.scriptOnly);
  add("warning", "content:script-only", scriptOnly, `We received ${n(scriptOnly, "without its text", "without their text")}`, SCRIPT_ONLY_WHY, SCRIPT_ONLY_FIX, judged);

  const noH1 = onPage.filter((r) => r.h1Count === 0 && !r.scriptOnly);
  add("warning", "h1:missing", noH1, n(noH1, "has no H1 heading", "have no H1 heading"), "The H1 is the main on-page heading that tells users and Google what the page is about.", "Add a single, descriptive <h1> to each page.", judged.filter((r) => !r.scriptOnly));
  const manyH1 = onPage.filter((r) => (r.h1Count ?? 0) > 1);
  add("info", "h1:multiple", manyH1, n(manyH1, "has several H1 headings", "have several H1 headings"), "Google copes with several. But one clear main heading helps visitors, and screen readers, see what the page is about.", "If it is easy, keep one H1 per page and use H2 or H3 for the rest.", judged, { detail: (r) => ({ h1Count: r.h1Count }) });
  const noAlt = onPage.filter((r) => r.imagesNoAlt?.length);
  add("info", "img:alt", noAlt, n(noAlt, "has images without alt text", "have images without alt text"), "Alt text helps Google understand images and is needed for accessibility.", 'Describe each meaningful image in its alt attribute; use alt="" for decorative ones.', judged, { detail: (r) => ({ images: r.imagesNoAlt }) });

  const noShare = onPage.filter((r) => r.shareImage === null && !r.scriptOnly);
  add("info", "social:image", noShare, n(noShare, "has no picture for link previews", "have no picture for link previews"), "Shared on WhatsApp, LinkedIn or Slack, the link shows only text, and fewer people open it.", "Add an og:image tag with a picture of about 1200 by 630 pixels. One picture for the whole site is a good start.", judged.filter((r) => r.shareImage !== undefined && !r.scriptOnly));
  const badShare = onPage.filter((r) => r.brokenShareImage);
  add("warning", "social:image-broken", badShare, n(badShare, "has a share image that does not load", "have a share image that does not load"), "The page names a picture for link previews, but its address gives an error, a web page or an empty file. Shared on LinkedIn, X or WhatsApp, the link shows no picture.", "Open the address in the og:image tag and make it return the image.", judged, { detail: (r) => ({ image: r.brokenShareImage }) });
  const heavy = onPage.filter((r) => r.heavyImages?.length);
  add("warning", "img:heavy", heavy, n(heavy, `loads an image over ${HEAVY_IMAGE_KB} KB`, `load an image over ${HEAVY_IMAGE_KB} KB`), "Every visitor downloads the full file, however small it is shown. On a phone that delays the page.", "Resize it to the size it is shown at, save it as WebP or AVIF, and offer smaller versions with srcset.", judged, { detail: (r) => ({ images: r.heavyImages }) });

  const deadLinks = onPage.filter((r) => r.deadLinks?.length);
  const deadCount = new Set(deadLinks.flatMap((r) => r.deadLinks!.map(({ url }) => url))).size;
  add("warning", "links:dead", deadLinks, `${n(deadLinks, "links", "link")} to ${deadCount === 1 ? "a page on another site that is" : `${deadCount} pages on other sites that are`} gone`, "Visitors who follow the link land on an error. Often the page moved, its site closed, or it is private, such as a GitHub repository only you can see.", "Open each link in a private window, as a few sites turn programs away with the same answer. Then point it at the new address or take it out.", judged.filter((r) => r.externalLinks), { technical: deadLinks[0] && `e.g. ${deadLinks[0].url} -> ${deadLinks[0].deadLinks![0].url}`, detail: (r) => ({ links: r.deadLinks }) });

  // --- orphans ---
  add("warning", "links:orphan", orphans, `${orphans.length} page${orphans.length > 1 ? "s are" : " is"} orphaned (no internal links found)`, "We found no links to these pages from other pages we read. That makes them harder for Google to discover.", "Add internal links to these pages from related, well-linked pages.", status.done ? html200 : []);

  // --- rank: severity, then affected-page count ---
  findings.sort((a, b) => SEV_WEIGHT[b.severity] - SEV_WEIGHT[a.severity] || (b.count ?? 0) - (a.count ?? 0));

  // --- metrics + score ---
  const statusCounts: Record<string, number> = {};
  for (const r of records) {
    const k = r.status === 0 ? "error" : `${Math.floor(r.status / 100)}xx`;
    statusCounts[k] = (statusCounts[k] ?? 0) + 1;
  }
  const metrics = {
    total: records.length,
    htmlPages: html200.length,
    knownUrls: records.length + (status.remaining ?? 0),
    indexable: records.filter((r) => r.indexable).length,
    noindex: noidx.length,
    redirected: records.filter((r) => r.redirectChain.length > 0).length,
    broken: s4.length + s5.length,
    errors: errs.length,
    orphans: status.done ? orphans.length : null,
    statusCounts,
  };

  let score = 100;
  for (const f of findings) score -= (f.severity === "critical" ? 12 : f.severity === "warning" ? 5 : 1) * Math.min(3, Math.ceil((f.count ?? 1) / 5));
  score = Math.max(0, Math.min(findings.some((f) => f.severity === "critical") ? 84 : 100, score)); // no A with a critical finding
  const grade = score >= 85 ? "A" : score >= 70 ? "B" : score >= 55 ? "C" : score >= 40 ? "D" : "F";

  const critical = findings.filter((f) => f.severity === "critical");
  // Require ten HTML pages for a sample so a few redirects can't earn an A. A finished site can be smaller.
  const mostlyUnread = html200.filter((r) => r.scriptOnly).length > html200.length / 2;
  const canGrade = !mostlyUnread && html200.length >= (status.done ? 1 : 10);
  const read = `Read ${html200.length} HTML page${html200.length === 1 ? "" : "s"} out of ${metrics.knownUrls} known URLs.`;
  const scope = status.done ? "" : " This is a sample. The crawl is unfinished.";
  const result = critical.length
    ? `${critical.length} critical issue${critical.length > 1 ? "s" : ""} found.`
    : findings.length ? `${findings.length} thing${findings.length > 1 ? "s" : ""} worth improving.`
    : canGrade ? "No issues found on the pages read." : "";
  const headline = metrics.knownUrls === 0 ? NO_CRAWL
    : [read + scope, result, canGrade ? "" : mostlyUnread ? "No grade, because most pages came without their text." : "Too few pages to grade."].filter(Boolean).join(" ");

  const audit: SiteAudit = {
    siteUrl,
    crawledPages: records.length,
    done: status.done,
    score: canGrade ? score : null,
    grade: canGrade ? grade : null,
    headline,
    ...sitesOn(siteUrl, html200.map((r) => r.url), records.map((r) => r.url)),
    platform,
    metrics,
    graph: { nodes: records.length, edges, orphanSample: orphans.slice(0, 10).map((r) => r.url), mostLinked },
    findings,
  };
  return { audit, rules };
}
