import {
  submittedSitemaps,
  runSearchAnalytics,
  lastDays,
  rowsToObjects,
  type AnalyticsRow,
} from "./gsc.js";
import { loadCoverage, splitCoverage, bucketCoverage } from "./coverage.js";
import { addSitemap, boundaryFor, latestCrawl, type Crawl } from "./crawl.js";
import { Reconciled, type Evidence } from "./reconcile.js";
import type { Steps } from "./platforms.js";
import { candidateHosts, hostOf, liveHost, probeSitemaps, siteTrafficScope, type ExcludedHost } from "./traffic.js";
import { sitesOn, type SiteShare } from "./util/web.js";
import { blockedCrawlers } from "./aicrawlers.js";
import { aiTotals } from "./aitraffic.js";
import { siteSpeed, type SiteSpeed } from "./speed.js";

/**
 * Turns raw GSC/coverage/live signals into a beginner-friendly health report:
 * each finding says what it is, WHY it matters, what to do, and how worried to
 * be. The output is structured so a UI can render it directly. See SPEC §8.
 */
export type Severity = "critical" | "warning" | "info" | "good";

export interface Finding {
  id: string;
  severity: Severity;
  title: string;
  why: string; // plain English, no jargon
  whatToDo: string;
  technical?: string; // for the pros
  fix?: string; // framework-aware code snippet (so any harness gets the fix as data)
  steps?: Steps; // the same fix as clicks in the site's own builder, for people who can't edit code
  count?: number;
  sampleUrls?: string[];
}

export interface Diagnosis {
  siteUrl: string;
  healthScore: number | null;
  grade: string | null;
  hostsLeftOut: ExcludedHost[];
  headline: string;
  sites?: SiteShare[]; // when the inspected pages belong to more than one site on the domain
  scopeNote?: string;
  speed: SiteSpeed; // the last page_speed of the front page; not part of the grade
  metrics: {
    indexed: number;
    notIndexed: number;
    inspected: number;
    knownUrls: number;
    clicks28d: number | null; // null = Search Console could not be read
    impressions28d: number | null;
    aiClicks28d: number | null; // the part of the two above that came from Google's AI answers
    aiImpressions28d: number | null;
    topQueries: string[];
  };
  triage: {
    fixNow: Finding[]; // critical
    worthImproving: Finding[]; // warning
    looksScaryButFine: Finding[]; // info / reassurance
    working: Finding[]; // good
  };
}

/** What "request indexing" can and cannot do. The number is what we saw, as Google publishes none. */
const REQUESTS = "Search Console takes only about ten such requests a day for all your sites together, so start with the pages that matter most. A request makes Google look again. It does not promise a place.";

// How each coverageState reads to a human + how worried to be.
const STATE_MAP: Record<string, { severity: Severity; why: string; whatToDo: string }> = {
  "Submitted and indexed": {
    severity: "good",
    why: "This page is on Google and was found via your sitemap. This is the goal.",
    whatToDo: "Nothing — it's working.",
  },
  "Indexed, not submitted in sitemap": {
    severity: "good",
    why: "On Google, but Google found it on its own rather than from your sitemap.",
    whatToDo: "Add it to your sitemap so Google tracks it reliably.",
  },
  "URL is unknown to Google": {
    severity: "warning",
    why: "Google has never even seen this page — it hasn't been discovered, so it can't rank.",
    whatToDo: `Make sure it's in a sitemap Google can actually read, and link to it from other pages. ${REQUESTS}`,
  },
  "Crawled - currently not indexed": {
    severity: "warning",
    why: "Google looked at the page but decided not to index it — usually the content is thin, too similar to another page, or low value.",
    whatToDo: "Make the page more substantial and unique, add internal links to it, then request indexing. " + REQUESTS,
  },
  "Discovered - currently not indexed": {
    severity: "warning",
    why: "Google knows the page exists but hasn't bothered to crawl it yet — often a quality or crawl-budget signal.",
    whatToDo: `Strengthen internal links and content quality; request indexing for the important ones. ${REQUESTS}`,
  },
  "Page indexed without content": {
    severity: "warning",
    why: "Google lists the address but could not read anything on it, so it can only guess what the page is about. Usually the server blocks Google, or the page is empty until its scripts run.",
    whatToDo: "Open the page in Search Console's live test to see what Google sees, then send the text in the HTML itself.",
  },
  "Page with redirect": {
    severity: "info",
    why: "This URL just forwards to another one (e.g. the non-www version forwarding to www). This is normal and usually fine.",
    whatToDo: "Nothing to worry about, as long as the page it forwards to is indexed.",
  },
  "Redirect error": {
    severity: "critical",
    why: "The forwarding is BROKEN — it loops or points somewhere invalid, so Google (and visitors) can't load the page at all.",
    whatToDo: "Fix the redirect so the URL lands on a single working page (one hop, returns 200).",
  },
  "Duplicate without user-selected canonical": {
    severity: "warning",
    why: "Google found near-identical versions of this page and had to guess which is the 'real' one.",
    whatToDo: "Add a self-referencing canonical tag so you tell Google which URL is the real one.",
  },
  "Not found (404)": {
    severity: "critical",
    why: "A URL you told Google about doesn't exist — it returns 'page not found'.",
    whatToDo: "Either restore the page or remove the dead URL from your sitemap.",
  },
  "Soft 404": {
    severity: "warning",
    why: "The page loads but looks empty/error-like to Google, so it's treated as missing.",
    whatToDo: "Add real content, or return a proper 404 if it should be gone.",
  },
  "Blocked by robots.txt": {
    severity: "critical",
    why: "Your own robots.txt file is telling Google not to look at this page.",
    whatToDo: "Remove the blocking rule in robots.txt if this page should be public.",
  },
  "Excluded by 'noindex' tag": {
    severity: "warning",
    why: "The page has a 'noindex' instruction telling Google to keep it out of search.",
    whatToDo: "Remove the noindex tag if you want this page to rank.",
  },
  "Server error (5xx)": {
    severity: "critical",
    why: "The page returned a server error when Google tried to crawl it, so it couldn't be read or indexed. Persistent 5xx gets pages dropped.",
    whatToDo: "Fix the server error so the URL returns 200, then request indexing.",
  },
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A diagnosis with what it rests on, so that a later one can be compared with it without guessing. */
export interface Examined {
  diagnosis: Diagnosis;
  crawl: Crawl;
  evidence: Evidence;
  /** Findings by id that could not be checked this time. That they are missing does not mean all is well. */
  unchecked: string[];
}

export const diagnoseSite = async (siteUrl: string): Promise<Diagnosis> => (await examineSite(siteUrl)).diagnosis;

export async function examineSite(siteUrl: string): Promise<Examined> {
  const findings: Finding[] = [];
  const unchecked: string[] = [];

  // --- live checks: sitemap + robots reachability ---
  const hosts = candidateHosts(siteUrl);
  let sitemapRedirects = false;
  const readableSitemaps: string[] = [];
  const unread: string[] = []; // sitemaps and robots.txt files
  const robotsRules: Evidence["robots"] = {};
  let answered = false; // one host at least answered everything we asked
  const robotsBodies: Record<string, string> = {};
  for (const host of hosts) {
    const { robots: rb, robotsKnown, rules, readable, redirects, unread: unreadHere, silent } = await probeSitemaps(host);
    if (robotsKnown) robotsRules[host] = { disallow: rules.disallow, allow: rules.allow };
    unread.push(...unreadHere);
    answered ||= !silent;
    if (!rb.status) unchecked.push(`robots:${host}`);
    robotsBodies[host] = rb.body;
    readableSitemaps.push(...readable);
    sitemapRedirects ||= redirects;
    if (rb.status === 401 || rb.status === 403) {
      findings.push({
        id: `robots:${host}`,
        severity: "info",
        title: `robots.txt on ${host} is refused (HTTP ${rb.status})`,
        why: "Google treats this as if there were no robots.txt, so it may still read the whole site. Any rules in the file are not seen, though.",
        whatToDo: `Nothing, if you have no rules. Otherwise make https://${host}/robots.txt open for everyone.`,
        technical: `Status ${rb.status} on robots.txt for ${host}.`,
      });
    } else if (rb.status === 429 || rb.status >= 500) {
      findings.push({
        id: `robots:${host}`,
        severity: "critical",
        title: `robots.txt on ${host} returns HTTP ${rb.status}`,
        why: `Google reads robots.txt before crawling. While it answers ${rb.status}, Google stops reading ${host}, and pages can drop out of search if it lasts.`,
        whatToDo: `Make https://${host}/robots.txt return 200 (an empty 'User-agent: *' / 'Allow: /' is fine), or remove the subdomain if unused.`,
        technical: `Status ${rb.status} on robots.txt for ${host}.`,
      });
    }
    await sleep(50);
  }
  if (!readableSitemaps.length) {
    if (!answered) unchecked.push("sitemap:unreadable");
    findings.push({
      id: "sitemap:unreadable",
      severity: sitemapRedirects ? "warning" : "critical",
      title: sitemapRedirects ? "Your sitemap redirects instead of loading" : "No readable sitemap found",
      why: sitemapRedirects
        ? "Your /sitemap.xml forwards somewhere instead of returning the list directly. Google often won't follow that, so your pages stay undiscovered."
        : "We couldn't find a sitemap Google can read. Without it, Google may never find most of your pages.",
      whatToDo: sitemapRedirects
        ? "Make /sitemap.xml return the list directly (HTTP 200), or submit the exact URL it redirects to in Search Console."
        : "Create a sitemap, make sure /sitemap.xml returns 200, and submit it in Search Console.",
    });
  }

  // --- submitted-sitemap check (GSC) ---
  try {
    if ((await submittedSitemaps(siteUrl)).length === 0) {
      findings.push({
        id: "sitemap:not-submitted",
        severity: "warning",
        title: "No sitemap submitted to Search Console",
        why: "Even if a sitemap exists on your site, Google tracks it best when you submit it here.",
        whatToDo: "Submit your sitemap URL in Search Console → Sitemaps.",
      });
    }
  } catch {
    unchecked.push("sitemap:not-submitted");
  }

  // --- cross-source reconciliation (only when a crawl exists) ---
  // site_audit owns pure-crawl findings; here we ONLY reconcile crawl × sitemap ×
  // robots × GSC — mismatches no single source can see. Degrades to a no-op when
  // crawl_site hasn't run, so diagnose_site is unchanged without a crawl.
  const inSite = boundaryFor(siteUrl);
  const crawl = latestCrawl(siteUrl);
  const crawlRecs = Object.values(crawl.records).filter((r) => inSite(r.url));
  const sitemapPages = new Set<string>();
  if (crawlRecs.length > 0) for (const u of readableSitemaps) unread.push(...(await addSitemap(u, sitemapPages, inSite)));
  const dates = lastDays(28);
  const { hostsLeftOut, dimensionFilters } = await siteTrafficScope(siteUrl, dates, undefined, { crawled: crawlRecs, sitemapPages });
  const left = new Set(hostsLeftOut.map((r) => r.host));
  // --- coverage findings (from cache) ---
  const allCoverage = loadCoverage(siteUrl);
  const counted = (url: string) => inSite(url) && !left.has(hostOf(url));
  const split = splitCoverage(siteUrl);
  const cov = Object.fromEntries(Object.entries(split.current).filter(([url]) => counted(url)));
  const noLongerListed = split.noLongerListed.filter((c) => counted(c.url));
  const { totals, buckets } = bucketCoverage(cov);
  for (const b of buckets) {
    const map = STATE_MAP[b.state] ?? {
      severity: "info" as Severity,
      why: "Google reports this status for these URLs.",
      whatToDo: "Inspect a sample URL for details.",
    };
    findings.push({
      id: `coverage:${b.state}`,
      severity: map.severity,
      title: `${b.count} ${b.count === 1 ? "page" : "pages"}: ${b.state}`,
      why: map.why,
      whatToDo: map.whatToDo,
      count: b.count,
      sampleUrls: b.sampleUrls,
    });
  }
  if (noLongerListed.length) {
    const n = noLongerListed.length;
    const indexed = noLongerListed.filter((c) => c.verdict === "PASS").length;
    findings.push({
      id: "coverage:no-longer-listed",
      severity: "info",
      title: `${n} ${n === 1 ? "address is" : "addresses are"} no longer in your sitemaps or search results`,
      why:
        "They were inspected earlier. Now they are in no sitemap submitted to Search Console and Google showed none of them in the last 90 days, so they do not count in the numbers above. That is normal for pages you took down." +
        (indexed ? ` Google still lists ${indexed} of them.` : " Google lists none of them."),
      whatToDo:
        "If you took them down, let each one redirect to the page that replaces it, or answer 404 or 410. If one is still a page people should find, put it in a submitted sitemap.",
      count: n,
      sampleUrls: noLongerListed.slice(0, 10).map((c) => c.url),
    });
  }
  if (totals.totalInspected === 0 && !noLongerListed.length) {
    findings.push({
      id: "coverage:empty",
      severity: "info",
      title: "Coverage not gathered yet",
      why: "We haven't inspected your pages yet, so we can't tell which are indexed.",
      whatToDo: "Run refresh_coverage (or 'refresh coverage for this site').",
    });
  }
  for (const { host, impressions: omitted } of hostsLeftOut) {
    const stillIndexed = Object.values(allCoverage).filter((c) => c.verdict === "PASS" && hostOf(c.url) === host);
    findings.push({
      id: `host:left-out:${host}`,
      severity: "info",
      title: `${host} is counted separately (${omitted} impressions, 0 clicks in 28 days)`,
      why:
        "Every page we read on this subdomain asks Google to leave it out. We found it in none of the sitemaps we read, and nobody clicked it in search. That is normal for a login or app address, so it does not count in the numbers above." +
        (stillIndexed.length ? " Google still lists it, and drops it after its next visits." : ""),
      whatToDo:
        "Nothing, if it is a login or app address. If people should find it in search, remove its noindex and add it to a sitemap." +
        (stillIndexed.length ? " To take it out of Google sooner, use the Removals tool in Search Console." : ""),
      count: stillIndexed.length,
      sampleUrls: stillIndexed.slice(0, 10).map((c) => c.url),
    });
  }

  const evidence: Evidence = {
    listed: [...sitemapPages],
    unread: [...new Set(unread)],
    robots: robotsRules,
    indexed: Object.fromEntries([...Object.values(cov), ...noLongerListed].map((c) => [c.url, c.verdict === "PASS"])),
  };
  if (crawlRecs.length > 0) {
    const reconciled = new Reconciled(Object.fromEntries(crawlRecs.map((r) => [r.url, r])), evidence);
    const noidxInSitemap = reconciled.bad("reconcile:sitemap-noindex");
    if (noidxInSitemap.length) {
      findings.push({
        id: "reconcile:sitemap-noindex",
        severity: "warning",
        title: `${noidxInSitemap.length} sitemap URL${noidxInSitemap.length > 1 ? "s are" : " is"} set to noindex`,
        why: "You're telling Google to index these (via the sitemap) and to NOT index them (via noindex) at the same time — a contradictory signal that wastes crawl budget.",
        whatToDo: "Either remove the noindex (if they should rank) or drop them from the sitemap (if they shouldn't).",
        count: noidxInSitemap.length,
        sampleUrls: noidxInSitemap.slice(0, 10),
      });
    }

    const blocked = reconciled.bad("reconcile:sitemap-robots");
    if (blocked.length) {
      findings.push({
        id: "reconcile:sitemap-robots",
        severity: "critical",
        title: `${blocked.length} sitemap URL${blocked.length > 1 ? "s are" : " is"} blocked by robots.txt`,
        why: "Your sitemap lists these pages, but robots.txt keeps Google from reading their content.",
        whatToDo: "Remove the robots.txt Disallow for these paths, or drop them from the sitemap.",
        count: blocked.length,
        sampleUrls: blocked.slice(0, 10),
      });
    }

    const sitemapNon200 = reconciled.bad("reconcile:sitemap-non200");
    if (sitemapNon200.length) {
      findings.push({
        id: "reconcile:sitemap-non200",
        severity: "warning",
        title: `${sitemapNon200.length} sitemap URL${sitemapNon200.length > 1 ? "s" : ""} redirect or return an error`,
        why: "A sitemap should list only final, canonical URLs that return 200. Entries that redirect or return 4xx/5xx waste crawl budget and send Google mixed signals about which URL is the real one.",
        whatToDo: "Replace each with its final 200 destination, or remove it from the sitemap.",
        count: sitemapNon200.length,
        sampleUrls: sitemapNon200.slice(0, 10),
      });
    }

    const canonBad = reconciled.bad("reconcile:canonical-nonindexable");
    if (canonBad.length) {
      findings.push({
        id: "reconcile:canonical-nonindexable",
        severity: "warning",
        title: `${canonBad.length} page${canonBad.length > 1 ? "s" : ""} canonicalize to a non-indexable URL`,
        why: "These pages point their canonical at a URL that is itself noindexed or broken — so Google is told the 'real' version is one it can't index, and may drop both.",
        whatToDo: "Point the canonical at a live, indexable URL (usually the page itself).",
        count: canonBad.length,
        sampleUrls: canonBad.slice(0, 10),
      });
    }

    const indexedBroken = reconciled.bad("reconcile:indexed-broken");
    if (indexedBroken.length) {
      findings.push({
        id: "reconcile:indexed-broken",
        severity: "critical",
        title: `${indexedBroken.length} page${indexedBroken.length > 1 ? "s" : ""} Google has indexed ${indexedBroken.length > 1 ? "are" : "is"} now broken or noindexed`,
        why: "Google still lists these, but the live page now returns an error or says noindex — they'll fall out of search and users may hit dead pages.",
        whatToDo: "Restore the pages (or remove the noindex); if intentionally gone, 301 them to a relevant live page.",
        count: indexedBroken.length,
        sampleUrls: indexedBroken.slice(0, 10),
      });
    }
  }

  // --- who robots.txt keeps out ---
  const primaryHost = await liveHost(hosts);
  if (!robotsRules[primaryHost]) unchecked.push("robots:google-blocked", "ai:blocked-crawlers");
  const access = blockedCrawlers(robotsBodies[primaryHost] ?? "");
  if (access.googleBlocked) {
    findings.push({
      id: "robots:google-blocked",
      severity: "critical",
      title: `robots.txt on ${primaryHost} keeps Google out of the home page`,
      why: "Google may not read the page most of your links lead to, so it can't see what the site is about or find the pages behind it.",
      whatToDo: "Remove the 'Disallow: /' that applies to Googlebot (or to 'User-agent: *'). It is often left over from a test site.",
    });
  }
  if (access.search.length) {
    const n = access.search.length;
    findings.push({
      id: "ai:blocked-crawlers",
      severity: "warning",
      title: `robots.txt blocks ${n} crawler${n > 1 ? "s" : ""} that AI assistants search with`,
      why: `${access.search.join(", ")} may not read the site, so those assistants can hardly show or link it when someone asks about what you do.`,
      whatToDo: "Allow these crawlers if you want to appear in their answers. They are separate from the crawlers that collect training text, which can stay blocked.",
      count: n,
    });
  }
  if (access.training.length) {
    findings.push({
      id: "ai:training-blocked",
      severity: "info",
      title: `robots.txt opts out of AI training (${access.training.length} crawler${access.training.length > 1 ? "s" : ""})`,
      why:
        `${access.training.join(", ")}: this keeps your text out of future models. It does not remove you from Google Search, AI Overviews, AI Mode or ChatGPT search.` +
        (access.training.some((n) => n.includes("Google-Extended")) ? " Google-Extended does also keep the Gemini app from looking you up." : ""),
      whatToDo: "Nothing, if you meant it.",
      count: access.training.length,
    });
  }

  // --- traffic ---
  let clicks: number | null = null;
  let impressions: number | null = null;
  let aiClicks: number | null = null;
  let aiImpressions: number | null = null;
  let topQueries: string[] = [];
  const window = { siteUrl, ...dates, dimensionFilters };
  try {
    const tot = await runSearchAnalytics({ ...window, rowLimit: 1 });
    const t = tot.rows?.[0];
    clicks = t?.clicks ?? 0;
    impressions = t?.impressions ?? 0;
    const q = await runSearchAnalytics({
      ...window,
      dimensions: ["query"],
      rowLimit: 5,
    });
    topQueries = rowsToObjects(["query"], q.rows as AnalyticsRow[]).map((r) => String(r.query));
  } catch (e) {
    if (clicks === null)
      findings.push({
        id: "traffic:unavailable",
        severity: "info",
        title: "Search traffic could not be read",
        why: "Search Console did not answer, so this report has no click or impression numbers.",
        whatToDo: "Check auth_status, and that this Google account can open the property.",
        technical: e instanceof Error ? e.message : String(e),
      });
  }
  if (clicks !== null) {
    try {
      ({ clicks: aiClicks, impressions: aiImpressions } = await aiTotals(window));
    } catch {
      /* the numbers stay null: not read, which is not the same as none */
    }
  }
  if (impressions !== null && impressions < 10) {
    findings.push({
      id: "traffic:low",
      severity: "info",
      title: `Almost no one is finding you in search yet (${clicks} clicks / ${impressions} impressions in 28 days)`,
      why: "New sites and pages with little search demand can have very few impressions.",
      whatToDo: "Check whether Google lists your most important pages, then look at the searches they appear for.",
    });
  }

  // --- score + triage ---
  // Grade actionable findings. Google's coverage is a separate outcome, especially on a new site.
  const critical = findings.filter((f) => f.severity === "critical");
  const warnings = findings.filter((f) => f.severity === "warning");
  const blockers = critical.filter((f) => [
    "coverage:Redirect error", "coverage:Not found (404)", "coverage:Server error (5xx)", "reconcile:indexed-broken",
  ].includes(f.id)).length;
  const crawlBlock = critical.find((f) => [
    "robots:google-blocked", "reconcile:sitemap-robots", "coverage:Blocked by robots.txt",
  ].includes(f.id));
  // No A with a critical finding, and at most a C while Google can't reach pages.
  const cap = blockers || crawlBlock ? 69 : critical.length ? 84 : 100;
  const score = totals.totalInspected ? Math.max(0, Math.min(cap, 100 - critical.length * 12 - warnings.length * 4)) : null;
  const grade = score === null ? null : score >= 85 ? "A" : score >= 70 ? "B" : score >= 55 ? "C" : score >= 40 ? "D" : "F";
  const checked = score === null
    ? `Checked robots.txt and sitemaps. ${clicks === null ? "Search traffic was unavailable. " : ""}No pages were inspected for indexing, so there is no grade.`
    : `Google lists ${totals.indexed} of ${totals.totalInspected} inspected pages${totals.indexed < totals.totalInspected / 2 ? " so far" : ""}.`;
  const status = blockers
    ? `${blockers} issue${blockers === 1 ? " is" : "s are"} blocking your pages from Google.`
    : crawlBlock ? `Google cannot read some pages. ${crawlBlock.title}.`
    : critical.length ? `Check this first — ${critical[0].title}.`
    : score === null ? "" : "No indexing blockers found in these checks.";
  const headline = [checked, status].filter(Boolean).join(" ");

  const diagnosis: Diagnosis = {
    siteUrl,
    healthScore: score,
    hostsLeftOut,
    grade,
    headline,
    ...sitesOn(siteUrl, Object.keys(cov)),
    speed: siteSpeed(siteUrl, crawl.records),
    metrics: {
      indexed: totals.indexed,
      notIndexed: totals.notIndexed,
      inspected: totals.totalInspected,
      knownUrls: Object.keys(cov).length,
      clicks28d: clicks,
      impressions28d: impressions,
      aiClicks28d: aiClicks,
      aiImpressions28d: aiImpressions,
      topQueries,
    },
    triage: {
      fixNow: critical,
      worthImproving: warnings,
      looksScaryButFine: findings.filter((f) => f.severity === "info"),
      working: findings.filter((f) => f.severity === "good"),
    },
  };
  return { diagnosis, crawl, evidence, unchecked };
}
