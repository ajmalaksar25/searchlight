import { AI_DATA_START, allSearchRows, daysAgo, latestFinalDay, runSearchAnalytics, type AnalyticsRow } from "./gsc.js";
import { aiTotals } from "./aitraffic.js";
import { AI_ASSISTANTS, matchProperty, noProperty, runReport } from "./ga.js";
import { updateCaveat, type UpdateCaveat } from "./ranking.js";
import { crawlStatus, loadCrawl } from "./crawl.js";
import type { SiteSpeed } from "./speed.js";
import { siteAudit } from "./siteaudit.js";
import { siteTrafficScope, type ExcludedHost } from "./traffic.js";
import { brandTerms, isBrand, loadProfile, workDuring, type WorkEntry } from "./clients.js";
import type { Finding } from "./diagnose.js";
import { oneHost } from "./util/web.js";

/**
 * The numbers behind the report a marketer sends to a client. Every part can be missing (no Analytics, no AI data, no
 * crawl), and a missing part is null with a reason in `missing`, so the report says "not measured" and never "0".
 */
export interface Window {
  startDate: string;
  endDate: string;
}

export interface Pair {
  now: number;
  before: number | null; // null = nothing to compare with
}

/** One number a day, each list as long as its window. `before` is empty when there is nothing to compare with. */
export interface Daily {
  now: number[];
  before: number[];
}

export interface ReportRow {
  name: string;
  title?: string; // of a page, from the crawl
  clicks: Pair;
  impressions: Pair;
}

export interface ReportData {
  siteUrl: string;
  window: Window;
  previous: Window;
  search: { clicks: Pair; impressions: Pair; position: { now: number | null; before: number | null }; clicksLastYear: number | null } | null;
  daily: Daily; // clicks per day
  dailyShown: Daily; // times shown per day, drawn when there are hardly any clicks
  queries: ReportRow[];
  pages: ReportRow[];
  /** Clicks by whether the search named the business. Searches Google hides are in neither. */
  brand: { terms: string[]; guessed: boolean; named: Pair; other: Pair } | null;
  goals: { label: string; all: Pair; fromSearch: Pair }[];
  /** Goals that could not be counted, by their label. */
  goalsNotMeasured: string[];
  /** The Analytics property the numbers came from: worth a look before a client sees them. */
  analytics: { propertyId: string; name?: string } | null;
  keyEventsFound: string[]; // what Analytics counted, to choose goals from
  work: WorkEntry[];
  hostsLeftOut: ExcludedHost[];
  ai: { clicks: Pair; impressions: Pair } | null;
  visits: { all: Pair; fromSearch: Pair; fromAssistants: Pair | null } | null;
  updates: UpdateCaveat;
  /** `tried` counts the addresses that did not open as well. */
  health: { done: boolean; pages: number; tried: number; known: number; crawledAt?: string; findings: Finding[]; total: number } | null;
  speed?: SiteSpeed;
  missing: string[];
}

const DAY = 86_400_000;
export const shift = (day: string, n: number) => new Date(Date.parse(day) + n * DAY).toISOString().slice(0, 10);
export const yearBefore = (day: string) => `${Number(day.slice(0, 4)) - 1}${day.slice(4)}`.replace("-02-29", "-02-28");
export const daysIn = (w: Window) => (Date.parse(w.endDate) - Date.parse(w.startDate)) / DAY + 1;
const lastOfMonth = (month: string) => {
  const [y, m] = month.split("-").map(Number);
  return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
};

/**
 * A calendar month against the one before, or the last N days against the N before. Search Console is a few days behind
 * (`latest`), so a running month ends there and is compared with the same number of days, not with a whole month.
 */
export function reportWindows(opts: { days?: number; month?: string }, latest = daysAgo(2)): { window: Window; previous: Window } {
  if (!opts.month) {
    const days = opts.days ?? 28;
    const startDate = shift(latest, 1 - days);
    return { window: { startDate, endDate: latest }, previous: { startDate: shift(startDate, -days), endDate: shift(startDate, -1) } };
  }
  const startDate = `${opts.month}-01`;
  if (startDate > latest) throw new Error(`Google has no numbers for ${opts.month} yet. The latest day is ${latest}.`);
  const whole = lastOfMonth(opts.month) <= latest;
  const window = { startDate, endDate: whole ? lastOfMonth(opts.month) : latest };
  const before = shift(startDate, -1).slice(0, 7);
  const sameDays = shift(`${before}-01`, daysIn(window) - 1);
  const end = lastOfMonth(before);
  return { window, previous: { startDate: `${before}-01`, endDate: whole || sameDays > end ? end : sameDays } };
}

/** Under this many clicks the report draws how often the site was shown instead. */
export const SMALL_CLICKS = 10;
export const SMALL_IMPRESSIONS = 100;

const num = (rows: AnalyticsRow[] | undefined, field: "clicks" | "impressions") => rows?.[0]?.[field] ?? 0;

/** The most clicked (or most shown) rows of this period, each with its own numbers from the period before. */
function topRows(now: AnalyticsRow[], before: AnalyticsRow[], comparable: boolean, limit: number, by: "clicks" | "impressions"): ReportRow[] {
  const was = new Map(before.map((r) => [r.keys?.[0], r]));
  return [...now]
    .sort((a, b) => (b[by] ?? 0) - (a[by] ?? 0) || (b.impressions ?? 0) - (a.impressions ?? 0))
    .slice(0, limit)
    .map((r) => {
      const p = was.get(r.keys?.[0]);
      const pair = (f: "clicks" | "impressions"): Pair => ({ now: r[f] ?? 0, before: comparable ? (p?.[f] ?? 0) : null });
      return { name: r.keys?.[0] ?? "", clicks: pair("clicks"), impressions: pair("impressions") };
    });
}

const perDay = (rows: AnalyticsRow[], w: Window, field: "clicks" | "impressions"): number[] => {
  const byDay = new Map(rows.map((r) => [r.keys?.[0], r[field] ?? 0]));
  return Array.from({ length: daysIn(w) }, (_, i) => byDay.get(shift(w.startDate, i)) ?? 0);
};

const reason = (e: unknown) => (e instanceof Error ? e.message : String(e)).split("\n")[0];

export async function collectReport(
  siteUrl: string,
  opts: { days?: number; month?: string }
): Promise<ReportData> {
  const { window, previous } = reportWindows(opts, await latestFinalDay(siteUrl));
  const missing: string[] = [];
  const profile = loadProfile(siteUrl);
  const { dimensionFilters, hostsLeftOut } = await siteTrafficScope(siteUrl, window, previous);
  const now = { siteUrl, ...window, dimensionFilters };
  const before = { siteUrl, ...previous, dimensionFilters };
  const lastYear = { ...now, startDate: yearBefore(window.startDate), endDate: yearBefore(window.endDate) };

  const search = Promise.all([
    runSearchAnalytics(now),
    runSearchAnalytics(before),
    allSearchRows({ ...now, dimensions: ["date"] }),
    allSearchRows({ ...before, dimensions: ["date"] }),
    allSearchRows({ ...now, dimensions: ["query"] }),
    allSearchRows({ ...before, dimensions: ["query"] }),
    allSearchRows({ ...now, dimensions: ["page"] }),
    allSearchRows({ ...before, dimensions: ["page"] }),
    // Google keeps 16 months, and answers an older window with an error.
    runSearchAnalytics(lastYear).catch(() => null),
  ]).catch((e) => (missing.push(`Search Console could not be read: ${reason(e)}`), null));

  const ai = (async () => {
    if (window.startDate < AI_DATA_START) return null;
    const [a, b] = await Promise.all([aiTotals(now), previous.startDate >= AI_DATA_START ? aiTotals(before) : null]);
    return {
      clicks: { now: a.clicks, before: b?.clicks ?? null },
      impressions: { now: a.impressions, before: b?.impressions ?? null },
    };
  })().catch((e) => (missing.push(`Google's AI numbers could not be read: ${reason(e)}`), null));

  let goals: ReportData["goals"] = [];
  let goalsNotMeasured: string[] = (profile.goals ?? []).map((g) => g.label); // until Analytics has answered
  let keyEventsFound: string[] = [];
  let analytics: ReportData["analytics"] = null;
  const visits = (async () => {
    let id = profile.gaPropertyId;
    if (id) analytics = { propertyId: id };
    else {
      const { property, candidates } = await matchProperty(siteUrl);
      if (!property) {
        missing.push(noProperty(candidates));
        return null;
      }
      id = property.propertyId;
      analytics = { propertyId: id, name: property.displayName };
    }
    const host = oneHost(siteUrl);
    const read = async (range: Window) => {
      const [channels, assistants, events] = await Promise.all([
        runReport(id, { range, host, dimensions: ["sessionDefaultChannelGroup"], metrics: ["sessions"] }),
        runReport(id, { range, host, metrics: ["sessions"], sourceMatches: AI_ASSISTANTS }),
        runReport(id, { range, host, dimensions: ["eventName", "sessionDefaultChannelGroup"], metrics: ["keyEvents"], limit: 1000 }),
      ]);
      const count = (r: { sessions?: string | number } | undefined) => Number(r?.sessions ?? 0);
      return {
        all: channels.rows.reduce((n, r) => n + count(r), 0),
        fromSearch: count(channels.rows.find((r) => r.sessionDefaultChannelGroup === "Organic Search")),
        fromAssistants: assistants.rows.reduce((n, r) => n + count(r), 0),
        assistantsHeldBack: assistants.heldBack && !assistants.rows.length,
        events: events.rows.filter((r) => Number(r.keyEvents) > 0),
        eventsHeldBack: events.heldBack,
      };
    };
    const [a, b] = await Promise.all([read(window), read(previous)]);
    // An empty period means Analytics was not installed or not working then, not that nobody came.
    if (!a.all) {
      missing.push("Google Analytics recorded no visits at all in this period, so it was probably not installed or not working.");
      return null;
    }
    const pair = (k: "all" | "fromSearch"): Pair => ({ now: a[k], before: b.all ? b[k] : null });
    const events = (from: typeof a, event: string, onlySearch: boolean) =>
      from.events
        .filter((r) => r.eventName === event && (!onlySearch || r.sessionDefaultChannelGroup === "Organic Search"))
        .reduce((n, r) => n + Number(r.keyEvents), 0);
    const goal = (event: string, onlySearch: boolean): Pair => {
      const before = events(b, event, onlySearch);
      return { now: events(a, event, onlySearch), before: !b.all || (b.eventsHeldBack && !before) ? null : before };
    };
    keyEventsFound = [...new Set(a.events.map((r) => String(r.eventName)))];
    const counted = (profile.goals ?? []).map((g) => ({ label: g.label, all: goal(g.event, false), fromSearch: goal(g.event, true) }));
    goals = counted.filter((g) => g.all.now || !a.eventsHeldBack);
    goalsNotMeasured = counted.filter((g) => !goals.includes(g)).map((g) => g.label);
    if (a.eventsHeldBack || a.assistantsHeldBack) {
      missing.push("Google Analytics leaves small numbers out of this property's reports to protect visitors, so results and visits can be higher than counted here.");
    }
    return {
      all: pair("all"),
      fromSearch: pair("fromSearch"),
      fromAssistants: a.assistantsHeldBack ? null : { now: a.fromAssistants, before: !b.all || b.assistantsHeldBack ? null : b.fromAssistants },
    };
  })().catch((e) => (missing.push(`Google Analytics could not be read: ${reason(e)}`), null));

  const [s, aiPart, visitPart, updates] = await Promise.all([search, ai, visits, updateCaveat(previous.startDate, window.endDate)]);

  const audit = siteAudit(siteUrl);
  const titles = loadCrawl(siteUrl);
  const attention = audit.findings.filter((f) => f.severity === "critical" || f.severity === "warning");
  if (!audit.crawledPages) missing.push("The site has not been crawled yet.");

  const impressionsBefore = s ? num(s[1].rows, "impressions") : 0;
  const comparable = impressionsBefore > 0;
  const was = (n: number): number | null => (comparable ? n : null);
  if (s && !comparable && aiPart) aiPart.clicks.before = aiPart.impressions.before = null;
  const { terms, guessed } = brandTerms(siteUrl, profile);
  const clicksWhere = (rows: AnalyticsRow[], brand: boolean) =>
    rows.filter((r) => isBrand(r.keys?.[0] ?? "", terms) === brand).reduce((n, r) => n + (r.clicks ?? 0), 0);
  const by = s && num(s[0].rows, "clicks") < SMALL_CLICKS ? "impressions" : "clicks";
  const daily = (field: "clicks" | "impressions"): Daily => ({
    now: s ? perDay(s[2], window, field) : [],
    before: s && comparable ? perDay(s[3], previous, field) : [],
  });
  return {
    siteUrl,
    window,
    previous,
    search: s && {
      clicks: { now: num(s[0].rows, "clicks"), before: was(num(s[1].rows, "clicks")) },
      impressions: { now: num(s[0].rows, "impressions"), before: was(impressionsBefore) },
      position: { now: s[0].rows?.[0]?.position ?? null, before: s[1].rows?.[0]?.position ?? null },
      clicksLastYear: s[8]?.rows?.[0] ? num(s[8].rows, "clicks") : null,
    },
    daily: daily("clicks"),
    dailyShown: daily("impressions"),
    queries: s ? topRows(s[4], s[5], comparable, 8, by) : [],
    pages: s ? topRows(s[6], s[7], comparable, 6, by).map((r) => ({ ...r, title: titles[r.name]?.title ?? undefined })) : [],
    brand: s && terms.length
      ? {
          terms,
          guessed,
          named: { now: clicksWhere(s[4], true), before: was(clicksWhere(s[5], true)) },
          other: { now: clicksWhere(s[4], false), before: was(clicksWhere(s[5], false)) },
        }
      : null,
    goals,
    goalsNotMeasured,
    analytics,
    keyEventsFound,
    work: workDuring(siteUrl, window.startDate, window.endDate),
    hostsLeftOut,
    ai: aiPart,
    visits: visitPart,
    updates,
    health: audit.crawledPages
      ? { done: audit.done, pages: audit.metrics.htmlPages, tried: audit.crawledPages, crawledAt: crawlStatus(siteUrl).crawledAt, known: audit.metrics.knownUrls, findings: attention.slice(0, 5), total: attention.length }
      : null,
    speed: audit.speed,
    missing,
  };
}
