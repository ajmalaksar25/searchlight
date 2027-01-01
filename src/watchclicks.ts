import { place } from "./crawlcompare.js";
import { allSearchRows, googleDeadline, latestFinalDay } from "./gsc.js";
import { boundaryFor, normKey } from "./util/web.js";

export const pageKey = (url: string) => place(normKey(url));
const day = 86_400_000;
const date = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const sum = (a: number[]) => a.reduce((n, v) => n + v, 0);
const median = (a: number[]) => {
  const sorted = [...a].sort((a, b) => a - b);
  const mid = Math.floor(a.length / 2);
  return (sorted[mid] + sorted[a.length - 1 - mid]) / 2;
};

// Compare the size of the seasonal dip, even if the site has grown since last year.
function seasonalRatio(year: number[]) {
  let ratio = 1;
  for (let i = year.length - 3; i < year.length; i++) {
    const prior = year.slice(Math.max(0, i - 8), i).filter(Number.isFinite);
    if (prior.length < 4 || !Number.isFinite(year[i])) continue;
    const base = median(prior);
    if (base > 0) ratio = Math.min(ratio, year[i] / base);
  }
  return ratio;
}

type Open = { reference?: number; level?: number; url: string };
export function clickFall(weeks: number[], year: number[], site: boolean, open?: Open) {
  const prior = weeks.slice(-9, -1).filter(Number.isFinite);
  const now = weeks.at(-1)!;
  if (!Number.isFinite(now)) return;
  if (now === 0 && weeks.at(-2)! >= 50) return { bad: true, reference: weeks.at(-2)!, count: now, span: 1 };
  if (prior.length < 4) return;
  const typical = median(prior);
  let count = now;
  let reference = typical * seasonalRatio(year);
  let span = 1;
  const zero = now === 0 && typical >= 50;
  const recent = weeks.slice(-4);
  const before = weeks.slice(-8, -4);
  const old = weeks.slice(-16, -12);
  const complete = (a: number[]) => a.length === 4 && a.every(Number.isFinite);
  if (zero) reference = typical;
  else if (typical < 50 && (!open || (open.reference ?? 0) < 50)) {
    if (!complete(recent) || !complete(before) || Math.max(sum(before), sum(recent)) < 50) return;
    reference = sum(before) / 4;
    count = sum(recent) / 4;
    span = 4;
  }
  // Use a wider margin for a page, where hundreds of comparisons can share one report.
  const mean = sum(prior) / prior.length;
  const swing = Math.sqrt(sum(prior.map((n) => (n - mean) ** 2)) / (prior.length - 1));
  let bad = zero || (reference > 0 && count * 10 <= reference * (site ? 7 : 5) &&
    (site || (reference - count) * Math.sqrt(span) >= 3.5 * Math.max(swing, Math.sqrt(reference))));
  if (site && !bad && complete(old) && complete(recent) && sum(old) >= 50 && 10 * sum(recent) <= 7 * sum(old)) {
    reference = sum(old) / 4;
    count = sum(recent) / 4;
    span = 4;
    bad = true;
  }
  if (open?.reference) {
    reference = open.reference;
    bad ||= count * 10 <= reference * (site ? 7 : 5);
  }
  return { bad, count, reference, span };
}

// A missing page can mean zero. A missing date for the whole property cannot.
async function readWeeks(siteUrl: string, end: number, length: number, moves: Map<string, string>) {
  const query = { siteUrl, startDate: date(end - (7 * length - 1) * day), endDate: date(end), dataState: "final" as const };
  const [days, pages] = await Promise.all([
    allSearchRows({ ...query, dimensions: ["date"] }, undefined, true),
    allSearchRows({ ...query, dimensions: ["date", "page"] }, undefined, true),
  ]);
  const totals = new Map(days.filter((d) => d.clicks != null).map((d) => [d.keys?.[0], d.clicks!]));
  const missing: number[] = [];
  const site: number[] = [];
  for (let w = length - 1; w >= 0; w--) {
    const counts = Array.from({ length: 7 }, (_, i) => totals.get(date(end - (7 * w + i) * day)) ?? NaN);
    site.push(sum(counts));
    missing.push(counts.filter(Number.isNaN).length);
  }
  const rows = new Map([["site", { url: siteUrl, counts: site }]]);
  const empty = () => site.map((n) => n * 0);
  const inSite = boundaryFor(/^https?:/.test(siteUrl) ? "https://" + pageKey(siteUrl) : siteUrl);
  for (const row of pages) {
    const [d, address] = row.keys ?? [];
    if (!address || !d || row.clicks == null) throw new Error("Incomplete search results");
    const url = moves.get(pageKey(address)) ?? address;
    const id = pageKey(url);
    if (!inSite("https://" + id)) continue;
    if (!rows.has(id)) rows.set(id, { url, counts: empty() });
    rows.get(id)!.counts[length - 1 - Math.floor((end - Date.parse(d)) / (7 * day))] += row.clicks;
  }
  return { rows, missing, empty };
}

export async function watchClicks(siteUrl: string, lastWeek: string | undefined, moves: Map<string, string>,
  open: Record<string, Open>, onError: (e: unknown) => void) {
  const last = new Date(await googleDeadline((signal) => latestFinalDay(siteUrl, true, signal)));
  const sunday = last.getTime() - last.getUTCDay() * day;
  const end = date(sunday);
  if (lastWeek && lastWeek >= end) return;
  const current = await readWeeks(siteUrl, sunday, 16, moves);
  const missing = current.missing.at(-1)!;
  if (missing) return { incomplete: true, note: `Google clicks not judged, ${missing} day${missing === 1 ? "" : "s"} missing` };
  const year = await readWeeks(siteUrl, sunday - 51 * 7 * day, 11, moves).catch(onError);
  for (const [key, issue] of Object.entries(open)) {
    if (!key.startsWith("clicks:")) continue;
    const id = key.slice(7);
    if (!current.rows.has(id)) current.rows.set(id, { url: issue.url, counts: current.empty() });
  }
  const rows = [];
  let note;
  for (const [id, { url, counts }] of current.rows) {
    const previous = open["clicks:" + id];
    const change = clickFall(counts, year?.rows.get(id)?.counts ?? [], id === "site", previous);
    if (!change) {
      if (id === "site") note = counts.slice(-9, -1).filter(Number.isFinite).length < 4 ? "Too little history to judge clicks" : "Too few clicks to judge";
      continue;
    }
    if (!change.bad && !previous) continue;
    const { count, reference, span } = change;
    const period = span === 1 ? "the week" : "4 weeks";
    rows.push({ id, url, ...change,
      from: `${Math.round((previous?.level ?? reference) * span)} clicks`,
      to: `${Math.round(count * span)} clicks in ${period} ending ${end}` });
  }
  return { end, start: date(sunday - 27 * day), rows, note };
}
