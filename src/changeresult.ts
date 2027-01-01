import { daysIn, shift, SMALL_CLICKS, SMALL_IMPRESSIONS, type Window } from "./clientreport.js";
import { workDuring } from "./clients.js";
import { allSearchRows, daysAgo, googleDeadline, latestFinalDay, type AnalyticsRow } from "./gsc.js";
import { updateCaveat } from "./ranking.js";
import { siteTrafficScope } from "./traffic.js";
import { round } from "./util/result.js";
import { boundaryFor } from "./util/web.js";
import { pageKey } from "./watchclicks.js";

interface Options {
  date?: string;
  urls?: string[];
  compareWith?: string[];
  days?: number;
}

function pages(siteUrl: string, options: Options) {
  const prefix = /^https?:/.test(siteUrl);
  const contains = boundaryFor(prefix ? "https://" + pageKey(siteUrl) : siteUrl);
  const onSite = (url: string) => /^https?:\/\//i.test(url) && contains(prefix ? "https://" + pageKey(url) : url);
  const work = workDuring(siteUrl, "0000", "9999").filter((e) => !e.url || onSite(e.url));
  const date = options.date ?? work.filter((e) => e.url).at(-1)?.date;
  if (!date) throw new Error("Give the date the change went live. No work_log entry has a page address for this site.");
  const listed = work.flatMap((e) => e.date === date && e.url ? [e.url] : []);
  const group = (urls: string[]) => {
    const unique = new Map<string, string>();
    for (const url of urls) {
      if (!onSite(url)) throw new Error(`${url} is not on ${siteUrl}. Give a full page address on this site.`);
      unique.set(pageKey(url), url);
    }
    if (unique.size > 20) throw new Error("Choose up to 20 page addresses from work_log.");
    return unique;
  };
  const changed = group(options.urls ?? listed);
  if (!changed.size) throw new Error(`Give the pages you changed. No work_log entry for ${date} has a page address on this site.`);
  const other = options.compareWith && group(options.compareWith);
  for (const [key, url] of other ?? []) {
    if (changed.has(key)) throw new Error(`${url} is in both groups. Choose comparison pages you left alone.`);
  }
  return { date, changed, other, work };
}

function pageFilter(keys: Iterable<string>) {
  const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const patterns = Array.from(keys, (key) => {
    const { host, pathname, search } = new URL("https://" + key);
    return escape(host + pathname) + (pathname === "/" ? "" : "/?") + escape(search);
  });
  return { dimension: "page", operator: "includingRegex", expression: "^https?://(www\\.)?(" + patterns.join("|") + ")$" } as const;
}

function totals(rows: AnalyticsRow[], window: Window, subtract: AnalyticsRow[]) {
  let clicks = 0, impressions = 0, positions = 0;
  function add(row: AnalyticsRow, sign: number) {
    const day = row.keys?.[0];
    if (!day || day < window.startDate || day > window.endDate) return;
    clicks += sign * (row.clicks ?? 0);
    impressions += sign * (row.impressions ?? 0);
    if (row.impressions) positions += sign * row.impressions * (row.position ?? NaN);
  }
  for (const row of rows) add(row, 1);
  for (const row of subtract) add(row, -1);
  const small = clicks < SMALL_CLICKS || impressions < SMALL_IMPRESSIONS;
  return {
    clicks, impressions,
    ctr: small ? null : round(clicks / impressions, 4),
    position: impressions && positions > 0 ? round(positions / impressions, 1) : null,
  };
}

export function compareWeeks(rows: AnalyticsRow[], windows: { before: Window; after: Window }, subtract: AnalyticsRow[] = []) {
  const read = (w: Window) => totals(rows, w, subtract);
  const before = read(windows.before), after = read(windows.after);
  const weeks = [windows.before, windows.after].flatMap((w) =>
    Array.from({ length: daysIn(w) / 7 }, (_, i) => {
      const week = { startDate: shift(w.startDate, i * 7), endDate: shift(w.startDate, i * 7 + 6) };
      return { ...week, ...read(week) };
    })
  );
  const tooSmall = before.ctr === null || after.ctr === null;
  const clicks = after.clicks - before.clicks, impressions = after.impressions - before.impressions;
  const change = {
    clicks, impressions,
    clicksPct: tooSmall ? null : round(100 * clicks / before.clicks, 1),
    impressionsPct: tooSmall ? null : round(100 * impressions / before.impressions, 1),
    ctr: before.ctr === null || after.ctr === null ? null : round(after.ctr - before.ctr, 4),
    position: before.position === null || after.position === null ? null : round(after.position - before.position, 1),
  };
  return { before, after, change, weeks, tooSmall };
}

type Group = ReturnType<typeof compareWeeks>;

function verdict(changed: Group, comparison: Group | null, single: boolean, rough: boolean) {
  const subject = single ? "the changed page" : "the changed pages";
  const other = rough ? "the rest of the site" : "the comparison pages";
  const a = changed.change.clicksPct, b = comparison?.change.clicksPct;
  if (a === null || !comparison || b == null) {
    const n = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;
    const counts = (g: Group) => `${n(g.before.clicks, "click")} from ${n(g.before.impressions, "impression")} before and ${n(g.after.clicks, "click")} from ${n(g.after.impressions, "impression")} after`;
    const start = `Google recorded ${counts(changed)} for ${subject}.`;
    const next = comparison && (comparison.before.impressions || comparison.after.impressions)
      ? `It recorded ${counts(comparison)} for ${other}.`
      : `There are no usable figures for ${other}.`;
    const end = a === null ? `The numbers for ${subject} are too small to judge whether the change helped.`
      : "Without a reliable comparison, we cannot tell whether the change helped.";
    return `${start} ${next} ${end}`;
  }
  const movement = (g: Group, p: number) => {
    if (!g.change.clicks) return `held steady at ${g.before.clicks}`;
    const amount = p ? `${Math.abs(p)}%` : "less than 0.1%";
    return `${g.change.clicks > 0 ? "rose" : "fell"} ${amount}, from ${g.before.clicks} to ${g.after.clicks}`;
  };
  const relative = a === b ? "The two moved by almost the same share, so there is no sign that the edit made a difference." :
    `${single ? "The page" : "The pages"} did ${a > b ? "better" : "worse"} than ${other}, but that does not prove the edit made a difference.`;
  return `Clicks to ${subject} ${movement(changed, a)}. Clicks to ${other} ${movement(comparison, b)}. ` +
    relative;
}

export async function changeResult(siteUrl: string, options: Options) {
  const { date, changed, other, work } = pages(siteUrl, options);
  const requested = options.days ?? 28;
  const latest = await googleDeadline((signal) => latestFinalDay(siteUrl, true, signal));
  const available = daysIn({ startDate: shift(date, 1), endDate: latest });
  const days = Math.min(requested, Math.floor(available / 7) * 7);
  const details = { siteUrl, date, urls: [...changed.values()], latestFinalDay: latest };
  if (days < 7) {
    const checkAgain = shift(daysAgo(0), 7 - available);
    return { ...details, checkAgain, verdict: `Google has not finished counting a full week after the change. Check again on ${checkAgain}.` };
  }
  const before = { startDate: shift(date, -days), endDate: shift(date, -1) };
  const after = { startDate: shift(date, 1), endDate: shift(date, days) };
  const windows = { before, after };
  const { dimensionFilters } = await siteTrafficScope(siteUrl, after, before);
  // Daily page totals include searches Google hides. Count the whole site by page too, so we can subtract.
  const read = (group?: Map<string, string>) => allSearchRows({
    siteUrl, startDate: before.startDate, endDate: after.endDate, dimensions: ["date"], dataState: "final",
    aggregationType: "byPage", dimensionFilters: group ? [...dimensionFilters, pageFilter(group.keys())] : dimensionFilters,
  }, undefined, true);
  const [rows, others, updates] = await Promise.all([read(changed), read(other), updateCaveat(before.startDate, after.endDate)]);
  const result = compareWeeks(rows, windows);
  const compared = compareWeeks(others, windows, other ? [] : rows);
  const comparison = compared.weeks.some((w) => w.clicks < 0 || w.impressions < 0) ? null : compared;
  const alsoHappened = {
    ...updates,
    work: work.filter((e) => e.date >= before.startDate && e.date <= after.endDate && !(e.date === date && e.url && changed.has(pageKey(e.url)))),
  };
  return {
    ...details, days, windows,
    ...(days < requested && { note: `Google has finished fewer than ${requested} days since the change. We compared ${days} days on each side to keep whole weeks.` }),
    changed: result,
    comparison: comparison ? {
      ...(other ? { urls: [...other.values()] } : { note: "The rest of the site is a rough comparison. We subtracted the changed pages from the site total." }),
      ...comparison,
    } : { note: "Google reported less traffic for the whole site than for the changed pages. We could not estimate the rest." },
    verdict: verdict(result, comparison, changed.size === 1, !other),
    alsoHappened,
  };
}
