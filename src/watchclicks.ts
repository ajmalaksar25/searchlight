import { z } from "zod";
import { reportWindows } from "./clientreport.js";
import { place } from "./crawlcompare.js";
import { allSearchRows, latestFinalDay, runSearchAnalytics } from "./gsc.js";
import { boundaryFor, normKey } from "./util/web.js";

export const pageKey = (url: string) => place(normKey(url));
const day = 86_400_000;
const date = (ms: number) => new Date(ms).toISOString().slice(0, 10);
export const weekSchema = z.object({
  end: z.iso.date(),
  clicks: z.record(z.string(), z.object({ url: z.string(), count: z.number().nonnegative() })),
});
type Week = z.infer<typeof weekSchema>;

/** Use complete Monday to Sunday weeks so a daily schedule never compares overlapping windows. */
async function readWeek(siteUrl: string, end: string): Promise<Week> {
  const { window } = reportWindows({ days: 7 }, end);
  const [total, rows] = await Promise.all([
    runSearchAnalytics({ siteUrl, ...window, rowLimit: 1 }),
    allSearchRows({ siteUrl, ...window, dimensions: ["page"] }),
  ]);
  const clicks: Week["clicks"] = {};
  const count = total.rows?.[0]?.clicks;
  if (count == null && !rows.length) throw new Error("No search data for this week.");
  if (count != null) clicks.site = { url: siteUrl, count };
  const inSite = boundaryFor(/^https?:/.test(siteUrl) ? "https://" + pageKey(siteUrl) : siteUrl);
  for (const row of rows) {
    const url = row.keys?.[0];
    if (!url || row.clicks == null) throw new Error("Incomplete search results.");
    const id = pageKey(url);
    if (inSite("https://" + id)) (clicks[id] ??= { url, count: 0 }).count += row.clicks;
  }
  return { end, clicks };
}

/** The best four weeks also catch a slow decline that a rolling median would follow down. */
export function clickFall(history: number[], now: number, site: boolean, previous = 0) {
  if (history.length < 2) return;
  const sorted = [...history].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  let reference = Math.max(previous, (sorted[middle] + sorted[sorted.length - 1 - middle]) / 2);
  if (reference < 50) return;
  for (let i = 4; i <= history.length; i++) {
    reference = Math.max(reference, history.slice(i - 4, i).reduce((a, b) => a + b) / 4);
  }
  const bad = reference - now >= Math.max((site ? 0.3 : 0.5) * reference, 3 * Math.sqrt(reference + now));
  return { bad, reference };
}

export async function watchClicks(siteUrl: string, weeks: Week[], open: Record<string, { reference?: number }>) {
  const last = new Date(await latestFinalDay(siteUrl, true));
  const end = date(last.getTime() - last.getUTCDay() * day);
  if (weeks.length && weeks.at(-1)!.end >= end) return;
  const current = await readWeek(siteUrl, end);
  const start = date(Date.parse(weeks[0]?.end ?? end) - 6 * day);
  const ids = new Set([...weeks.flatMap((w) => Object.keys(w.clicks)), ...Object.keys(open).filter((id) => open[id].reference)]);
  const rows = [];
  let year: Week | null | undefined;
  let seasonal = false;
  for (const id of ids) {
    const now = current.clicks[id]?.count ?? 0;
    if (id === "site" && !current.clicks.site) continue;
    const counts = weeks.flatMap((w) => id === "site" && !w.clicks.site ? [] : [w.clicks[id]?.count ?? 0]);
    const change = clickFall(counts, now, id === "site", open[id]?.reference);
    if (!change) continue;
    if (change.bad && year === undefined) year = await readWeek(siteUrl, date(Date.parse(end) - 364 * day)).catch(() => null);
    const then = year?.clicks[id]?.count;
    if (change.bad && then != null && Math.abs(now - then) <= 0.15 * then) {
      seasonal = true;
      continue;
    }
    const url = (current.clicks[id] ?? weeks.find((w) => w.clicks[id])?.clicks[id])?.url ?? id;
    rows.push({ id, url, ...change, from: `${Math.round(change.reference)} weekly clicks`, to: `${now} clicks in the week ending ${end}` });
  }
  weeks.push(current);
  if (weeks.length > 8) weeks.shift();
  return { start, rows, seasonal, missingYear: year === null };
}
