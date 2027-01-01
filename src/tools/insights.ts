import { z } from "zod";
import { ok, fail, round } from "../util/result.js";
import { runSearchAnalytics, allSearchRows, rowsToObjects, lastDays, latestFinalDay } from "../gsc.js";
import { reportWindows } from "../clientreport.js";
import { changeResult } from "../changeresult.js";
import { fadingPages } from "../fading.js";
import { updateCaveat } from "../ranking.js";
import { siteTrafficScope } from "../traffic.js";
import { siteUrlOptional, type ToolModule } from "./shared.js";

export const register: ToolModule = (server, ctx) => {
  server.registerTool(
    "find_opportunities",
    {
      title: "Find SEO opportunities",
      description:
        "Surface actionable wins: 'striking distance' rows ranked between positions 5-20 (small gains can push " +
        "them to page one) and high-impression / low-CTR rows (the listing shows but few click). Returns a ranked, " +
        "deduped list with a reason for each.",
      inputSchema: {
        siteUrl: siteUrlOptional,
        dimension: z.enum(["query", "page"]).optional().describe("Analyze by query or page. Default query."),
        days: z.number().int().min(7).max(480).optional().describe("Lookback window. Default 90."),
        minImpressions: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe("Ignore rows below this impression count. Default 50."),
        limit: z.number().int().min(1).max(200).optional().describe("Opportunities to return. Default 25."),
      },
    },
    async ({ siteUrl, dimension, days, minImpressions, limit }) => {
      try {
        const { siteUrl: resolved } = ctx.resolveSite(siteUrl);
        const dim = dimension ?? "query";
        const minImp = minImpressions ?? 50;
        const window = lastDays(days ?? 90);
        const { dimensionFilters, hostsLeftOut } = await siteTrafficScope(resolved, window);
        const data = await allSearchRows({
          siteUrl: resolved,
          ...window,
          dimensionFilters,
          dimensions: [dim],
        });
        const rows = rowsToObjects([dim], data).filter(
          (r) => (r.impressions as number) >= minImp
        );
        const scored = rows.map((r) => {
          const pos = r.position as number;
          const ctr = r.ctr as number;
          const imp = r.impressions as number;
          const reasons: string[] = [];
          let score = 0;
          if (pos >= 5 && pos <= 20) {
            reasons.push(`striking distance (avg position ${pos})`);
            score += imp * (21 - pos);
          }
          if (pos <= 10 && ctr < 0.02 && imp >= minImp * 2) {
            reasons.push(`low CTR ${(ctr * 100).toFixed(1)}% despite ranking on page one`);
            score += imp * 5;
          }
          return { ...r, opportunityScore: round(score), reasons };
        });
        const ranked = scored
          .filter((r) => r.reasons.length > 0)
          .sort((a, b) => b.opportunityScore - a.opportunityScore)
          .slice(0, limit ?? 25);
        const largest = data.reduce((max, r) => Math.max(max, r.impressions ?? 0), 0);
        const label = data.length === 1 ? dim : dim === "query" ? "queries" : "pages";
        const summary = `Search Console returned ${data.length} ${label}. The minimum is ${minImp} impressions.` +
          (data.length ? ` The highest count was ${largest}.` : "");
        const reason = !largest ? "Try a longer period or check again once the site appears in search."
          : !rows.length ? `None reached the minimum. Try minImpressions of ${Math.max(1, Math.floor(largest / 2))} for early signals.`
          : "None of the qualifying results ranked 5–20 or had a click rate below 2% in the top ten with at least twice the minimum impressions.";
        return ok({
          siteUrl: resolved,
          hostsLeftOut,
          analyzed: rows.length,
          opportunities: ranked,
          note: !ranked.length ? `${summary} ${reason}` :
            "For positions 5–20, improve the page or link to it from related pages. For low click rates, review the title and description.",
        });
      } catch (e) {
        return fail(e);
      }
    }
  );

  server.registerTool(
    "fading_pages",
    {
      title: "Find pages losing clicks and check sitemap dates",
      description:
        "Run crawl_site first. Check sitemap lastmod dates even when signed out. With Search Console, find pages " +
        "losing clicks over 90 days, their last stated edits, which searches fell and what to review. Compares with last year when available.",
      inputSchema: {
        siteUrl: siteUrlOptional,
        limit: z.number().int().min(1).max(20).optional().describe("Pages to explain by clicks lost. Default 10."),
        offset: z.number().int().min(0).optional().describe("Use nextOffset to see more pages."),
      },
    },
    async ({ siteUrl, limit, offset }) => {
      try {
        return ok(await fadingPages(ctx.resolveSite(siteUrl).siteUrl, limit, offset));
      } catch (e) {
        return fail(e);
      }
    }
  );

  server.registerTool(
    "change_result",
    {
      title: "Did a page change help?",
      description: "Compare whole weeks of Google Search traffic before and after a change, skipping the day it went live. No saved snapshot needed.",
      annotations: { readOnlyHint: true },
      inputSchema: {
        siteUrl: siteUrlOptional,
        urls: z.array(z.httpUrl()).min(1).max(20).optional().describe(
          "Full page addresses. Group pages that moved clicks between each other. Defaults to the pages in work_log for that day."
        ),
        date: z.iso.date().optional().describe("Day the change went live, YYYY-MM-DD. Defaults to the latest work_log entry with a page address."),
        compareWith: z.array(z.httpUrl()).min(1).max(20).optional().describe("Full addresses of similar pages you left alone. Defaults to the rest of the site."),
        days: z.literal([7, 14, 28, 56]).optional().describe("Days on each side. Default 28."),
      },
    },
    async ({ siteUrl, ...options }) => {
      try {
        return ok(await changeResult(ctx.resolveSite(siteUrl).siteUrl, options));
      } catch (e) {
        return fail(e);
      }
    }
  );

  server.registerTool(
    "compare_periods",
    {
      title: "Compare periods",
      description:
        "Compare the most recent N days against the preceding N days. Returns total clicks/impressions deltas " +
        "plus the biggest gainers and losers for the chosen dimension, and names any Google ranking update that was " +
        "rolling out in either window.",
      inputSchema: {
        siteUrl: siteUrlOptional,
        dimension: z.enum(["query", "page"]).optional().describe("Default query."),
        days: z.number().int().min(1).max(240).optional().describe("Length of each window. Default 28."),
        limit: z.number().int().min(1).max(100).optional().describe("Movers per direction. Default 10."),
      },
    },
    async ({ siteUrl, dimension, days, limit }) => {
      try {
        const { siteUrl: resolved } = ctx.resolveSite(siteUrl);
        const dim = dimension ?? "query";
        const n = days ?? 28;
        const top = limit ?? 10;
        const { window: current, previous } = reportWindows({ days: n }, await latestFinalDay(resolved));
        const { dimensionFilters, hostsLeftOut, previousHostsLeftOut } = await siteTrafficScope(resolved, current, previous);
        const curWindow = { siteUrl: resolved, ...current, dimensionFilters };
        const prevWindow = { siteUrl: resolved, ...previous, dimensionFilters };
        // Totals need their own queries: Google leaves rare queries out of the per-query rows,
        // and counts an impression once per page in the per-page rows.
        const [cur, prev, curTotal, prevTotal, caveat] = await Promise.all([
          allSearchRows({ ...curWindow, dimensions: [dim] }),
          allSearchRows({ ...prevWindow, dimensions: [dim] }),
          runSearchAnalytics(curWindow),
          runSearchAnalytics(prevWindow),
          updateCaveat(previous.startDate, current.endDate),
        ]);

        const curRows = rowsToObjects([dim], cur);
        const prevRows = rowsToObjects([dim], prev);
        const prevMap = new Map(prevRows.map((r) => [r[dim] as string, r]));
        const curMap = new Map(curRows.map((r) => [r[dim] as string, r]));
        const keys = new Set<string>([...prevMap.keys(), ...curMap.keys()]);

        const movers = [...keys].map((k) => {
          const c = curMap.get(k);
          const p = prevMap.get(k);
          const cClicks = (c?.clicks as number) ?? 0;
          const pClicks = (p?.clicks as number) ?? 0;
          return {
            [dim]: k,
            clicks: cClicks,
            clicksPrev: pClicks,
            clicksDelta: cClicks - pClicks,
            position: (c?.position as number) ?? null,
            positionPrev: (p?.position as number) ?? null,
          };
        });

        const total = (field: "clicks" | "impressions") => ({
          current: curTotal.rows?.[0]?.[field] ?? 0,
          previous: prevTotal.rows?.[0]?.[field] ?? 0,
        });
        const totals = { clicks: total("clicks"), impressions: total("impressions") };

        return ok({
          siteUrl: resolved,
          windows: { current: [current.startDate, current.endDate], previous: [previous.startDate, previous.endDate] },
          hostsLeftOut,
          previousHostsLeftOut,
          totals,
          ...(!totals.impressions.previous && { note: "Google has nothing for the earlier period, so this is not growth: there is nothing to compare with." }),
          ...caveat,
          gainers: movers.filter((m) => m.clicksDelta > 0).sort((a, b) => b.clicksDelta - a.clicksDelta).slice(0, top),
          losers: movers.filter((m) => m.clicksDelta < 0).sort((a, b) => a.clicksDelta - b.clicksDelta).slice(0, top),
        });
      } catch (e) {
        return fail(e);
      }
    }
  );
};
