import { AI_DATA_START, allSearchRows, daysAgo, runSearchAnalytics, type SearchAnalyticsArgs } from "./gsc.js";
import { round } from "./util/result.js";
import { loadCrawl } from "./crawl.js";
import { hidesFromAi } from "./audit.js";
import { siteTrafficScope } from "./traffic.js";

/**
 * How a site does inside Google's AI answers (AI Overviews, AI Mode, Discover's AI features), next to its search
 * traffic as a whole. Google gives clicks and impressions by page, country, device and date, and never the queries
 * or a position. Its "overall" numbers already include the AI ones, so the two are never added up.
 */
export interface Traffic {
  clicks: number;
  impressions: number;
  ctr: number;
}

const asTraffic = (r?: { clicks?: number | null; impressions?: number | null }): Traffic => {
  const clicks = r?.clicks ?? 0;
  const impressions = r?.impressions ?? 0;
  return { clicks, impressions, ctr: impressions ? round(clicks / impressions, 4) : 0 };
};

export async function aiTotals(window: SearchAnalyticsArgs): Promise<Traffic> {
  return asTraffic((await runSearchAnalytics({ ...window, scope: "generativeAi", rowLimit: 1 })).rows?.[0]);
}

const dayBefore = (day: string, n: number) => new Date(Date.parse(day) - n * 86_400_000).toISOString().slice(0, 10);

export async function aiVisibility(siteUrl: string, days = 28, limit = 20) {
  const endDate = daysAgo(2);
  const asked = daysAgo(days + 1);
  const startDate = asked < AI_DATA_START ? AI_DATA_START : asked;
  const length = (Date.parse(endDate) - Date.parse(startDate)) / 86_400_000 + 1;
  const previousDates = { startDate: dayBefore(startDate, length), endDate: dayBefore(startDate, 1) };
  const comparable = previousDates.startDate >= AI_DATA_START;
  const { dimensionFilters, hostsLeftOut, previousHostsLeftOut } = await siteTrafficScope(
    siteUrl, { startDate, endDate }, comparable ? previousDates : undefined
  );
  const window = { siteUrl, startDate, endDate, dimensionFilters };
  const before = { siteUrl, ...previousDates, dimensionFilters };

  const [ai, overall, previous, images, discover, aiPages, allPages, countries] = await Promise.all([
    aiTotals(window),
    runSearchAnalytics({ ...window, rowLimit: 1 }).then((r) => asTraffic(r.rows?.[0])),
    comparable ? aiTotals(before) : null,
    aiTotals({ ...window, type: "webMultimodal" }),
    aiTotals({ ...window, type: "discover" }),
    allSearchRows({ ...window, scope: "generativeAi", dimensions: ["page"] }),
    allSearchRows({ ...window, dimensions: ["page"] }),
    runSearchAnalytics({ ...window, scope: "generativeAi", dimensions: ["country"], rowLimit: 5 }),
  ]);

  const byPage = new Map(allPages.map((r) => [r.keys?.[0], r]));
  const inAi = new Set(aiPages.filter((r) => r.impressions).map((r) => r.keys?.[0]));
  const bySeen = <T extends { impressions?: number | null }>(rows: T[]) =>
    [...rows].sort((a, b) => (b.impressions ?? 0) - (a.impressions ?? 0)).slice(0, limit);
  const crawl = loadCrawl(siteUrl);
  const hidden = Object.values(crawl).filter((r) => r.status === 200 && !r.noindex && hidesFromAi(r));

  const notes = ["Google shares no queries and no position for AI answers. `overall` already includes the AI numbers."];
  if (asked < AI_DATA_START) notes.push(`Google's AI numbers start on ${AI_DATA_START}, so the window was shortened.`);
  if (ai.impressions === 0)
    notes.push(
      "No AI answer showed this site in these days. A page needs to be indexed and allowed to show a snippet. Also check " +
        "Search Console → Settings → the Search generative AI control: a site excluded there never appears, and no API reports it."
    );
  else if (ai.impressions < 100) notes.push("Fewer than 100 AI impressions: too few to read anything into the CTR or a change.");

  return {
    siteUrl,
    window: { startDate, endDate, days: length },
    hostsLeftOut,
    previousHostsLeftOut,
    ai,
    previousAi: previous,
    overall,
    aiShareOfImpressions: overall.impressions ? round(ai.impressions / overall.impressions, 4) : null,
    otherSurfaces: { imageAndVisualSearch: images, discover },
    pages: bySeen(aiPages).map((r) => ({ page: r.keys?.[0], ...asTraffic(r), overall: asTraffic(byPage.get(r.keys?.[0])) })),
    countries: (countries.rows ?? []).map((r) => ({ country: r.keys?.[0], ...asTraffic(r) })),
    seenInSearchButNotInAi: bySeen(allPages.filter((r) => !inAi.has(r.keys?.[0]) && !crawl[r.keys?.[0] ?? ""]?.noindex)).map((r) => ({
      page: r.keys?.[0],
      ...asTraffic(r),
      position: r.position == null ? null : round(r.position, 1),
    })),
    keptOutByOwnSettings: hidden.slice(0, limit).map((r) => ({ page: r.url, metaRobots: r.metaRobots, xRobotsTag: r.xRobotsTag })),
    notes,
  };
}
