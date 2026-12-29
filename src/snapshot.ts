import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { siteDir } from "./config.js";
import { crawlStatus } from "./crawl.js";
import { loadCoverage } from "./coverage.js";
import { pageCheckCounts } from "./siteaudit.js";
import { normKey, sitesOn, type SiteShare } from "./util/web.js";
import { diagnoseSite, type Diagnosis, type Severity } from "./diagnose.js";

/**
 * Baseline snapshots: freeze a site's health on a given day so before/after is
 * provable. Each snapshot is the headline numbers + a compact finding list
 * derived from diagnoseSite(), stored under
 *   ~/.searchlight/sites/<hash>/snapshots/<YYYY-MM-DD>.json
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
  /** On how many more pages a rule could not be settled: an image gave no answer or size, or an older version crawled. */
  notKnown?: Record<string, number>;
  /** A short code per page read, to tell later whether two crawls read the same ones. */
  pageIds: string;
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
}

function todayUTC(): string {
  return new Date().toISOString().slice(0, 10);
}

function snapshotsDir(siteUrl: string): string {
  const dir = path.join(siteDir(siteUrl), "snapshots");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function pageChecks(siteUrl: string): PageChecks | undefined {
  const { urls, affected, notKnown } = pageCheckCounts(siteUrl);
  if (!urls.length) return undefined;
  const { crawledAt, done } = crawlStatus(siteUrl);
  // Moving between www and not, or to https, does not make it another page.
  const code = (url: string) => createHash("sha1").update(normKey(url).replace(/^https?:\/\/(www\.)?/, "")).digest("hex").slice(0, 8);
  return { crawledAt, done, pages: urls.length, affected, ...(Object.keys(notKnown).length && { notKnown }), pageIds: [...new Set(urls.map(code))].sort().join(" ") };
}

function compactFinding(f: { id: string; severity: Severity; title: string; count?: number }): SnapshotFinding {
  return { id: f.id, severity: f.severity, title: f.title, count: f.count };
}

/** Capture the current diagnosis and keep it, next to any earlier snapshot. Returns it with the key it is saved under. */
export async function captureSnapshot(siteUrl: string): Promise<{ key: string; snapshot: Snapshot }> {
  const d = await diagnoseSite(siteUrl);
  const snapshot: Snapshot = {
    siteUrl,
    date: todayUTC(),
    capturedAt: new Date().toISOString(),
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
    pageChecks: pageChecks(siteUrl),
    ...sitesOn(siteUrl, new Set([...Object.keys(loadCoverage(siteUrl)), ...pageCheckCounts(siteUrl).urls])),
    findings: [...d.triage.fixNow, ...d.triage.worthImproving].map(compactFinding),
  };
  const dir = snapshotsDir(siteUrl);
  const taken = (key: string) => fs.existsSync(path.join(dir, `${key}.json`));
  let key = snapshot.date;
  for (let at = Date.parse(snapshot.capturedAt); taken(key); at += 1000) key = new Date(at).toISOString().slice(0, 19).replace(/:/g, "-");
  fs.writeFileSync(path.join(dir, `${key}.json`), JSON.stringify(snapshot, null, 2));
  return { key, snapshot };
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

export interface PageCheckChange {
  rule: string;
  before: number;
  after: number;
}

export interface ProgressReport {
  siteUrl: string;
  from: { date: string; capturedAt: string };
  to: { date: string; capturedAt: string };
  headline: string;
  healthScore: NullableDelta & { grade: { from: string | null; to: string | null } };
  hostsLeftOut: { from: Snapshot["hostsLeftOut"]; to: Snapshot["hostsLeftOut"] };
  scopeNote?: string;
  metrics: {
    indexed: MetricDelta;
    notIndexed: MetricDelta;
    inspected: MetricDelta;
    clicks28d: NullableDelta;
    impressions28d: NullableDelta;
    aiClicks28d: NullableDelta;
    aiImpressions28d: NullableDelta;
  };
  /** How many pages each site_audit rule affected, before and after. */
  pageChecks?: {
    from: Omit<PageChecks, "affected" | "pageIds">;
    to: Omit<PageChecks, "affected" | "pageIds">;
    improved: PageCheckChange[];
    worse: PageCheckChange[];
    unchanged: PageCheckChange[];
    /** Counts that say nothing about the work: the crawls read other pages, or one could not check for this. */
    notComparable?: PageCheckChange[];
    note?: string;
  };
  issues: {
    resolved: SnapshotFinding[]; // in baseline, gone now
    new: SnapshotFinding[]; // not in baseline, present now
    persisting: SnapshotFinding[]; // present in both (the "to" version)
  };
}

function delta(from: number, to: number): MetricDelta {
  return { from, to, change: to - from };
}

function diffPageChecks(from?: PageChecks, to?: PageChecks): ProgressReport["pageChecks"] {
  if (!from || !to) return undefined;
  const all = [...new Set([...Object.keys(from.affected), ...Object.keys(to.affected)])].map((rule) => ({ rule, before: from.affected[rule] ?? 0, after: to.affected[rule] ?? 0 }));
  const head = ({ affected: _, pageIds: __, ...rest }: PageChecks) => rest;
  const [a, b] = [new Set(from.pageIds.split(" ")), new Set(to.pageIds.split(" "))];
  const onlyOne = [...a].filter((id) => !b.has(id)).length + [...b].filter((id) => !a.has(id)).length;
  const samePages = onlyOne <= Math.max(a.size, b.size) / 10;
  // A count that moved no more than the pages it could not settle proves nothing.
  const settled = ({ rule, before, after }: PageCheckChange) => {
    const lost = (to.notKnown?.[rule] ?? 0) - (from.notKnown?.[rule] ?? 0);
    return before === after || (after < before ? before - after > lost : after - before > -lost);
  };
  const comparable = (r: PageCheckChange) => samePages && settled(r);
  const rules = all.filter(comparable);
  const notComparable = all.filter((r) => !comparable(r));
  const note = [
    from.crawledAt === to.crawledAt ? "Both snapshots hold the same crawl, so nothing can have changed. Run crawl_site with reset: true, then snapshot_baseline again." : "",
    from.done && to.done ? "" : "One of the crawls was not finished, so its counts are too low.",
    !onlyOne ? ""
      : samePages ? `${onlyOne} page${onlyOne === 1 ? " was" : "s were"} read by only one of the crawls, so a difference that small can come from that.`
      : `${onlyOne} pages were read by only one of the crawls, so the counts are not compared. site_audit with compare: true compares page by page.`,
    samePages && notComparable.length ? "Under notComparable: image checks that one of the crawls could not finish, so the difference proves nothing." : "",
  ].filter(Boolean).join(" ");
  return {
    from: head(from),
    to: head(to),
    improved: rules.filter((r) => r.after < r.before),
    worse: rules.filter((r) => r.after > r.before),
    unchanged: rules.filter((r) => r.after === r.before),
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

  const resolved = from.findings.filter((f) => !toIds.has(f.id));
  const newly = to.findings.filter((f) => !fromIds.has(f.id));
  const persisting = to.findings.filter((f) => fromIds.has(f.id));

  const sameScoring = from.scoreVersion === to.scoreVersion;
  const health = nullableDelta(from.healthScore, to.healthScore);
  if (!sameScoring) health.change = null;
  const scoreChange = health.change;
  const indexedChange = to.metrics.indexed - from.metrics.indexed;
  // Numbers that leave out different subdomains are not about the same site.
  const counted = (s: Snapshot) => (s.hostsLeftOut ?? []).map((h) => h.host).sort().join();
  const sameHosts = counted(from) === counted(to);
  const traffic = (a?: number | null, b?: number | null): NullableDelta => {
    const d = nullableDelta(a, b);
    return sameHosts ? d : { ...d, change: null };
  };
  const clicks = traffic(from.metrics.clicks28d, to.metrics.clicks28d);

  const parts: string[] = [];
  if (!sameScoring) {
    parts.push("Health grades are not comparable because the scoring method changed");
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
  const checks = diffPageChecks(from.pageChecks, to.pageChecks);
  if (checks?.improved.length) parts.push(`Fewer pages affected in ${checks.improved.length} page check${checks.improved.length > 1 ? "s" : ""}`);
  if (checks?.worse.length) parts.push(`More pages affected in ${checks.worse.length} page check${checks.worse.length > 1 ? "s" : ""}`);
  if (!sameHosts) parts.push("Search traffic is not comparable because different subdomains were left out (hostsLeftOut)");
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
    ...((to.scopeNote ?? from.scopeNote) && { scopeNote: to.scopeNote ?? from.scopeNote }),
    metrics: {
      indexed: delta(from.metrics.indexed, to.metrics.indexed),
      notIndexed: delta(from.metrics.notIndexed, to.metrics.notIndexed),
      inspected: delta(from.metrics.inspected, to.metrics.inspected),
      clicks28d: clicks,
      impressions28d: traffic(from.metrics.impressions28d, to.metrics.impressions28d),
      aiClicks28d: traffic(from.metrics.aiClicks28d, to.metrics.aiClicks28d),
      aiImpressions28d: traffic(from.metrics.aiImpressions28d, to.metrics.aiImpressions28d),
    },
    ...(checks && { pageChecks: checks }),
    issues: { resolved, new: newly, persisting },
  };
}
