import { z } from "zod";
import { ok, fail, round } from "../util/result.js";
import { aiVisibility } from "../aitraffic.js";
import { rankingUpdates, updatesDuring, type RankingUpdate } from "../ranking.js";
import { allSearchRows, daysAgo } from "../gsc.js";
import { hasToken } from "../auth.js";
import { siteTrafficScope } from "../traffic.js";
import { siteUrlOptional, type ToolModule } from "./shared.js";

const EFFECT_DAYS = 14; // whole weeks, so weekdays weigh the same on both sides
const HISTORY_DAYS = 480; // Search Console keeps 16 months

const addDays = (day: string, n: number) => new Date(Date.parse(day) + n * 86_400_000).toISOString().slice(0, 10);

type Day = { clicks: number; impressions: number };

/** Daily averages of the two weeks before the release and the two weeks after the rollout ended. */
function effect(u: RankingUpdate, days: Map<string, Day>, last: string, all: RankingUpdate[]) {
  if (!u.released || !u.completed) return undefined;
  const first = addDays(u.completed, 1);
  const measured = (Date.parse(last) - Date.parse(first)) / 86_400_000 + 1;
  if (measured < 7) return { note: "Too early: Google advises to wait a full week after the rollout before judging it." };
  const average = (start: string, n: number) => {
    const sum = { clicks: 0, impressions: 0 };
    for (let i = 0; i < n; i++) {
      const d = days.get(addDays(start, i)); // Search Console leaves out days without impressions
      sum.clicks += d?.clicks ?? 0;
      sum.impressions += d?.impressions ?? 0;
    }
    return { clicksPerDay: round(sum.clicks / n, 1), impressionsPerDay: round(sum.impressions / n, 1) };
  };
  const after = Math.min(measured, EFFECT_DAYS);
  const start = addDays(u.released, -EFFECT_DAYS);
  // Two core updates a week apart are common, and then neither side is a normal fortnight.
  const others = (from: string, to: string) => updatesDuring(all, from, to).filter((o) => o !== u).map((o) => o.name);
  const mixed = [...new Set([...others(start, addDays(u.released, -1)), ...others(first, addDays(first, after - 1))])];
  return {
    before: average(start, EFFECT_DAYS),
    after: average(first, after),
    daysAfter: after,
    ...(mixed.length && {
      overlaps: mixed,
      note: "Another update was rolling out in the compared days. Compare whole weeks without one: query_search_analytics takes startDate and endDate.",
    }),
  };
}

export const register: ToolModule = (server, ctx) => {
  server.registerTool(
    "ai_visibility",
    {
      title: "Visibility in Google's AI answers",
      description:
        "How often Google's AI Overviews, AI Mode and Discover's AI features showed this site, and how many clicks that " +
        "brought: totals against the previous period and against search as a whole, the pages and countries, pages people " +
        "see in search but not in AI answers, and pages whose own settings (nosnippet) keep them out. From Search Console, " +
        "since 2026-05-18. Google does not share the queries. Other assistants (ChatGPT, Claude, Perplexity) publish no such " +
        "numbers; diagnose_site says whether their crawlers may read the site.",
      inputSchema: {
        siteUrl: siteUrlOptional,
        days: z.number().int().min(1).max(480).optional().describe("Lookback window. Default 28."),
        limit: z.number().int().min(1).max(200).optional().describe("Pages per list. Default 20."),
      },
    },
    async ({ siteUrl, days, limit }) => {
      try {
        return ok(await aiVisibility(ctx.resolveSite(siteUrl).siteUrl, days, limit));
      } catch (e) {
        return fail(e);
      }
    }
  );

  server.registerTool(
    "google_updates",
    {
      title: "Google ranking updates, and what they did to this site",
      description:
        "Google's own list of core, spam and Discover updates of about the last year, including announced ones that are " +
        "still to come. For a signed-in site, adds clicks and impressions per day before the release and after the rollout, " +
        "to answer 'did the last update hit us?'. Needs no sign-in for the list alone.",
      inputSchema: { siteUrl: siteUrlOptional },
    },
    async ({ siteUrl }) => {
      try {
        const updates = await rankingUpdates();
        let site: string | undefined;
        try {
          site = hasToken() ? ctx.resolveSite(siteUrl).siteUrl : undefined;
        } catch {
          /* no site chosen: the list is still useful */
        }
        if (!site) {
          return ok({ updates, hint: "Sign in and pass siteUrl to see what each update did to that site." });
        }
        const last = daysAgo(2);
        const window = { startDate: daysAgo(HISTORY_DAYS), endDate: last };
        const { dimensionFilters, hostsLeftOut } = await siteTrafficScope(site, window);
        const rows = await allSearchRows({ siteUrl: site, ...window, dimensionFilters, dimensions: ["date"] });
        const days = new Map(rows.map((r) => [r.keys?.[0] ?? "", { clicks: r.clicks ?? 0, impressions: r.impressions ?? 0 }]));
        return ok({
          siteUrl: site,
          window,
          hostsLeftOut,
          updates: updates.map((u) => ({ ...u, effect: effect(u, days, last, updates) })),
          note:
            "Averages per day over up to 14 days on each side. They show what happened around an update, not that it was the " +
            "cause: season, your own changes and overlapping updates move them too.",
        });
      } catch (e) {
        return fail(e);
      }
    }
  );
};
