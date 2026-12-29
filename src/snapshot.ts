import fs from "node:fs";
import path from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { siteDir } from "./config.js";
import type { Crawl } from "./crawl.js";
import { isHtml, pageDifference } from "./crawlcompare.js";
import { loadCoverage } from "./coverage.js";
import { pageCheckCounts, ruleChanges, sitesInBoth, type RuleChange } from "./siteaudit.js";
import { mixNote, sitesOn, type SiteShare } from "./util/web.js";
import { examineSite, type Diagnosis, type Severity } from "./diagnose.js";
import { provenChange, Reconciled, type Evidence } from "./reconcile.js";

/**
 * Baseline snapshots: freeze a site's health on a given day so before/after is
 * provable. Each snapshot is the headline numbers + a compact finding list
 * derived from diagnoseSite(), stored under
 *   ~/.searchlight/sites/<hash>/snapshots/<YYYY-MM-DD>.json
 * The crawl it was taken from is kept next to it (<key>.crawl.json.gz), because counts alone cannot prove that a page was
 * fixed: only comparing the same page in both crawls can.
 * A later one on the same day gets the time as well (<YYYY-MM-DD>T<HH-MM-SS>.json), so a fix made and checked in one
 * afternoon keeps its "before".
 * progress_report diffs two of them into a plain-English what-changed report.
 * See SPEC §8 (diagnose) — this is its longitudinal companion.
 */

/** One finding as frozen in a snapshot (compact — enough to match & explain). */
export interface SnapshotFinding {
  id: string;
  severity: Severity;
  title: string;
  count?: number;
}

/** What the latest crawl found on the pages themselves: how many each site_audit rule affects. */
export interface PageChecks {
  crawledAt?: string;
  done: boolean;
  pages: number;
  affected: Record<string, number>;
  /** The file with that crawl, in the same folder. */
  crawlFile: string;
}

export interface Snapshot {
  siteUrl: string;
  date: string; // UTC YYYY-MM-DD, the first snapshot of a day has this as its file name
  capturedAt: string; // full ISO timestamp
  scoreVersion?: number; // absent in snapshots that based the grade on the share indexed
  healthScore: number | null;
  grade: string | null;
  hostsLeftOut?: Diagnosis["hostsLeftOut"];
  headline: string;
  metrics: Diagnosis["metrics"];
  issueCounts: {
    fixNow: number;
    worthImproving: number;
    looksScaryButFine: number;
    working: number;
  };
  pageChecks?: PageChecks; // absent without a crawl, and in snapshots of older versions
  /** Set when the numbers mix several sites of one domain. */
  sites?: SiteShare[];
  scopeNote?: string;
  /** The actionable findings (critical + warning), kept for diffing. */
  findings: SnapshotFinding[];
  /** Findings by id that could not be checked, so that their absence says nothing. */
  unchecked?: string[];
}

function snapshotsDir(siteUrl: string): string {
  const dir = path.join(siteDir(siteUrl), "snapshots");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function compactFinding(f: { id: string; severity: Severity; title: string; count?: number }): SnapshotFinding {
  return { id: f.id, severity: f.severity, title: f.title, count: f.count };
}

/** The crawl kept with a snapshot, with what else its findings about pages rest on. */
interface KeptCrawl extends Crawl {
  evidence?: Evidence;
}

/** Capture the current diagnosis and keep it, next to any earlier snapshot. Returns it with the key it is saved under. */
export async function captureSnapshot(siteUrl: string): Promise<{ key: string; snapshot: Snapshot }> {
  const { diagnosis: d, crawl, evidence, unchecked } = await examineSite(siteUrl);
  const { pages, affected } = pageCheckCounts(siteUrl, crawl);
  const tried = Object.keys(crawl.records).length > 0;
  const dir = snapshotsDir(siteUrl);
  const capturedAt = new Date().toISOString();
  const snapshotAs = (key: string): Snapshot => ({
    siteUrl,
    date: capturedAt.slice(0, 10),
    capturedAt,
    scoreVersion: 2,
    hostsLeftOut: d.hostsLeftOut,
    healthScore: d.healthScore,
    grade: d.grade,
    headline: d.headline,
    metrics: d.metrics,
    issueCounts: {
      fixNow: d.triage.fixNow.length,
      worthImproving: d.triage.worthImproving.length,
      looksScaryButFine: d.triage.looksScaryButFine.length,
      working: d.triage.working.length,
    },
    // Also when not one page loaded: a site that broke down is what a comparison must show.
    ...(tried && { pageChecks: { crawledAt: crawl.crawledAt, done: crawl.done, pages, affected, crawlFile: `${key}.crawl.json.gz` } }),
    ...sitesOn(siteUrl, new Set([...Object.keys(loadCoverage(siteUrl)), ...Object.values(crawl.records).filter(isHtml).map((r) => r.url)]), Object.keys(crawl.records)),
    findings: [...d.triage.fixNow, ...d.triage.worthImproving].map(compactFinding),
    ...(unchecked.length && { unchecked }),
  });
  let key = capturedAt.slice(0, 10);
  for (let at = Date.parse(capturedAt); ; at += 1000) {
    const snapshot = snapshotAs(key);
    try {
      // "wx" refuses a name that exists, so two captures at the same moment, also by two running copies, are both kept.
      fs.writeFileSync(path.join(dir, `${key}.json`), JSON.stringify(snapshot, null, 2), { flag: "wx" });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      key = new Date(at).toISOString().slice(0, 19).replace(/:/g, "-");
      continue;
    }
    if (tried) fs.writeFileSync(path.join(dir, `${key}.crawl.json.gz`), gzipSync(JSON.stringify({ ...crawl, evidence } satisfies KeptCrawl)));
    return { key, snapshot };
  }
}

/** The snapshots of a site by their key (a date, or a date and time), oldest → newest. */
export function listSnapshotDates(siteUrl: string): string[] {
  const dir = path.join(siteDir(siteUrl), "snapshots");
  let files: string[];
  try {
    files = fs.readdirSync(dir);
  } catch {
    return [];
  }
  return files
    .filter((f) => f.endsWith(".json"))
    .map((f) => f.slice(0, -".json".length))
    .sort();
}

/** Load one snapshot by its key, or null if absent/unreadable. */
export function loadSnapshot(siteUrl: string, date: string): Snapshot | null {
  try {
    const raw = fs.readFileSync(path.join(siteDir(siteUrl), "snapshots", `${date}.json`), "utf8");
    const snapshot = JSON.parse(raw) as Snapshot;
    if (snapshot.scoreVersion === undefined && snapshot.metrics.inspected === 0) {
      snapshot.healthScore = null;
      snapshot.grade = null;
      snapshot.headline = "No pages were inspected for indexing when this snapshot was saved.";
    }
    return snapshot;
  } catch {
    return null;
  }
}

export interface MetricDelta {
  from: number;
  to: number;
  change: number; // to - from
}

/** Like MetricDelta, for numbers that are null when Search Console could not be read. */
export type NullableDelta = { [K in keyof MetricDelta]: number | null };

export interface ProgressReport {
  siteUrl: string;
  from: { date: string; capturedAt: string };
  to: { date: string; capturedAt: string };
  headline: string;
  healthScore: NullableDelta & { grade: { from: string | null; to: string | null } };
  hostsLeftOut: { from: Snapshot["hostsLeftOut"]; to: Snapshot["hostsLeftOut"] };
  sites?: SiteShare[];
  scopeNote?: string;
  metrics: {
    indexed: NullableDelta;
    notIndexed: NullableDelta;
    inspected: NullableDelta;
    clicks28d: NullableDelta;
    impressions28d: NullableDelta;
    aiClicks28d: NullableDelta;
    aiImpressions28d: NullableDelta;
  };
  /** How many pages each site_audit rule affected, before and after. */
  pageChecks?: {
    from: Omit<PageChecks, "affected" | "crawlFile">;
    to: Omit<PageChecks, "affected" | "crawlFile">;
    /** Compared page by page: more pages proven fixed than newly affected, the other way round, or as many. */
    improved: RuleChange[];
    worse: RuleChange[];
    unchanged: RuleChange[];
    /** Nothing proven either way: one of the crawls did not read those pages, or could not check them for this. */
    notComparable?: RuleChange[];
    note?: string;
  };
  issues: {
    resolved: SnapshotFinding[]; // in baseline, gone now
    new: SnapshotFinding[]; // not in baseline, present now
    persisting: SnapshotFinding[]; // present in both (the "to" version)
    /** Gone or new, but one of the two checks could not tell: a page, a sitemap or Google did not answer. Never call these resolved or new. */
    unconfirmed?: SnapshotFinding[];
  };
}

function delta(from: number, to: number): MetricDelta {
  return { from, to, change: to - from };
}

/** The crawl a snapshot was taken from. */
function loadSnapshotCrawl({ siteUrl, pageChecks }: Snapshot): KeptCrawl | null {
  try {
    return JSON.parse(gunzipSync(fs.readFileSync(path.join(siteDir(siteUrl), "snapshots", path.basename(pageChecks!.crawlFile)))).toString("utf8")) as KeptCrawl;
  } catch {
    return null;
  }
}

function diffPageChecks(from: Snapshot, to: Snapshot, before: Crawl | null, after: Crawl | null): ProgressReport["pageChecks"] {
  if (!from.pageChecks || !to.pageChecks) return undefined;
  const head = ({ affected: _, crawlFile: __, ...rest }: PageChecks) => rest;
  const heads = { from: head(from.pageChecks), to: head(to.pageChecks) };
  if (!before || !after) {
    return { ...heads, improved: [], worse: [], unchanged: [], note: "The pages are not compared: the crawl kept with one of these snapshots (.crawl.json.gz) is missing or unreadable." };
  }
  const { onlyBefore, onlyNow } = pageDifference(before, after);
  const rules = ruleChanges(to.siteUrl, before, after);
  const notComparable = rules.filter((r) => !r.fixed && !r.new && !r.stillOpen);
  const compared = rules.filter((r) => !notComparable.includes(r));
  const unproven = rules.some((r) => r.notRecrawled || r.notCheckedBefore);
  const note = [
    from.pageChecks.crawledAt === to.pageChecks.crawledAt ? "Both snapshots hold the same crawl, so nothing can have changed. Run crawl_site with reset: true, then snapshot_baseline again." : "",
    before.done && after.done ? "" : "One of the crawls was not finished, so its counts are too low and orphaned pages are not compared.",
    onlyBefore + onlyNow ? `The crawls did not read the same pages (${onlyNow} only in the later one, ${onlyBefore} only in the earlier one).` : "",
    unproven ? "Report fixed and new, not the difference between before and after: under notRecrawled and notCheckedBefore are pages one of the crawls could not read or check, so nothing is proven about them." : "",
  ].filter(Boolean).join(" ");
  return {
    ...heads,
    improved: compared.filter((r) => r.fixed > r.new),
    worse: compared.filter((r) => r.new > r.fixed),
    unchanged: compared.filter((r) => r.fixed === r.new),
    ...(notComparable.length && { notComparable }),
    ...(note && { note }),
  };
}

/** `undefined`: a snapshot from before we stored that number. */
function nullableDelta(from: number | null = null, to: number | null = null): NullableDelta {
  return from === null || to === null ? { from, to, change: null } : delta(from, to);
}

/**
 * Diff two snapshots into a progress report. `from` is the baseline (earlier),
 * `to` is the later snapshot. Findings are matched by their stable `id`.
 */
export function diffSnapshots(from: Snapshot, to: Snapshot): ProgressReport {
  const fromIds = new Set(from.findings.map((f) => f.id));
  const toIds = new Set(to.findings.map((f) => f.id));

  const [before, after] = [loadSnapshotCrawl(from), loadSnapshotCrawl(to)];
  const reconciled = (kept: KeptCrawl | null) => kept?.evidence && new Reconciled(kept.records, kept.evidence);
  const [was, now] = [reconciled(before), reconciled(after)];
  // Numbers that leave out different subdomains are not about the same site.
  const counted = (s: Snapshot) => (s.hostsLeftOut ?? []).map((h) => h.host).sort().join();
  const sameHosts = counted(from) === counted(to);
  /** Whether both snapshots could tell. What one of them did not get an answer to is neither solved nor new. */
  const proven = ({ id }: SnapshotFinding): boolean => {
    if (from.unchecked?.includes(id) || to.unchecked?.includes(id)) return false;
    if (id.startsWith("coverage:")) return sameHosts;
    if (!id.startsWith("reconcile:")) return true;
    if (!was || !now) return false;
    return fromIds.has(id) ? provenChange(id, was, now, "gone") : provenChange(id, now, was, "added");
  };
  const gone = from.findings.filter((f) => !toIds.has(f.id));
  const added = to.findings.filter((f) => !fromIds.has(f.id));
  const resolved = gone.filter(proven);
  const newly = added.filter(proven);
  const unconfirmed = [...gone, ...added].filter((f) => !proven(f));
  const persisting = to.findings.filter((f) => fromIds.has(f.id));

  const sameScoring = from.scoreVersion === to.scoreVersion;
  const health = nullableDelta(from.healthScore, to.healthScore);
  if (!sameScoring || unconfirmed.length) health.change = null;
  const scoreChange = health.change;
  const compared = (a?: number | null, b?: number | null): NullableDelta => {
    const d = nullableDelta(a, b);
    return sameHosts ? d : { ...d, change: null };
  };
  const indexed = compared(from.metrics.indexed, to.metrics.indexed);
  const indexedChange = indexed.change ?? 0;
  const clicks = compared(from.metrics.clicks28d, to.metrics.clicks28d);

  const zero = (sites: SiteShare[] = []) => sites.map(({ host }) => ({ host, pages: 0 }));
  const all = [...(to.sites ?? []), ...((before && after && sitesInBoth(to.siteUrl, before, after)?.sites) || []), ...zero(from.sites)];
  const sites = all.filter((s, i) => all.findIndex((o) => o.host === s.host) === i);
  const parts: string[] = [];
  if (!sameScoring) {
    parts.push("Health grades are not comparable because the scoring method changed");
  } else if (unconfirmed.length) {
    parts.push(`Health grades are not compared: for ${unconfirmed.length === 1 ? "an issue" : `${unconfirmed.length} issues`} one of the two checks got no answer (unconfirmed)`);
  } else if (scoreChange === null) {
    parts.push("No health comparison is available because at least one report has no grade");
  } else if (scoreChange !== 0) {
    parts.push(`Health ${scoreChange > 0 ? "up" : "down"} ${Math.abs(scoreChange)} pts (${from.healthScore}→${to.healthScore}, grade ${from.grade}→${to.grade})`);
  } else {
    parts.push(`Health unchanged at ${to.healthScore} (grade ${to.grade})`);
  }
  if (indexedChange !== 0) parts.push(`${indexedChange > 0 ? "+" : ""}${indexedChange} indexed pages`);
  if (resolved.length > 0) parts.push(`${resolved.length} issue${resolved.length > 1 ? "s" : ""} resolved`);
  if (newly.length > 0) parts.push(`${newly.length} new issue${newly.length > 1 ? "s" : ""}`);
  const checks = diffPageChecks(from, to, before, after);
  if (checks?.improved.length) parts.push(`Pages fixed in ${checks.improved.length} page check${checks.improved.length > 1 ? "s" : ""}`);
  if (checks?.worse.length) parts.push(`More pages affected in ${checks.worse.length} page check${checks.worse.length > 1 ? "s" : ""}`);
  if (!sameHosts) parts.push("Search traffic and indexed pages are not comparable because different subdomains were left out (hostsLeftOut)");
  if (clicks.change) parts.push(`${clicks.change > 0 ? "+" : ""}${clicks.change} clicks (28d)`);

  const headline =
    parts.length > 1 || scoreChange !== 0 || resolved.length || newly.length || indexedChange
      ? parts.join(". ") + "."
      : `No measurable change between ${from.date} and ${to.date}.`;

  return {
    siteUrl: to.siteUrl,
    from: { date: from.date, capturedAt: from.capturedAt },
    to: { date: to.date, capturedAt: to.capturedAt },
    headline,
    healthScore: { ...health, grade: { from: from.grade, to: to.grade } },
    hostsLeftOut: { from: from.hostsLeftOut, to: to.hostsLeftOut },
    ...(sites.length > 1 && { sites, scopeNote: mixNote(to.siteUrl, sites) }),
    metrics: {
      indexed,
      notIndexed: compared(from.metrics.notIndexed, to.metrics.notIndexed),
      inspected: compared(from.metrics.inspected, to.metrics.inspected),
      clicks28d: clicks,
      impressions28d: compared(from.metrics.impressions28d, to.metrics.impressions28d),
      aiClicks28d: compared(from.metrics.aiClicks28d, to.metrics.aiClicks28d),
      aiImpressions28d: compared(from.metrics.aiImpressions28d, to.metrics.aiImpressions28d),
    },
    ...(checks && { pageChecks: checks }),
    issues: { resolved, new: newly, persisting, ...(unconfirmed.length && { unconfirmed }) },
  };
}
