import { z } from "zod";
import { ok, fail } from "../util/result.js";
import {
  runSearchAnalytics,
  rowsToObjects,
  lastDays,
  DIMENSIONS,
  FILTER_OPERATORS,
  type AnalyticsRow,
} from "../gsc.js";
import { siteUrlOptional, type ToolModule } from "./shared.js";

export const register: ToolModule = (server, ctx) => {
  server.registerTool(
    "query_search_analytics",
    {
      title: "Query search analytics",
      description:
        "The core Search Console performance query. Returns clicks, impressions, CTR and average position, " +
        "broken down by the dimensions you request, over a date range. For quick cases pass preset " +
        "'top_queries' or 'top_pages' with days — no need to set dimensions/dates yourself.",
      inputSchema: {
        siteUrl: siteUrlOptional,
        preset: z
          .enum(["top_queries", "top_pages"])
          .optional()
          .describe("Shortcut: 'top_queries' groups by query, 'top_pages' by page (both ranked by clicks). Sets dimensions for you."),
        days: z
          .number()
          .int()
          .min(1)
          .max(480)
          .optional()
          .describe("Convenience lookback: sets the date range to the last N days. Ignored if startDate is given."),
        startDate: z.string().optional().describe("YYYY-MM-DD. Defaults to a 28-day window."),
        endDate: z
          .string()
          .optional()
          .describe("YYYY-MM-DD. Defaults to 2 days ago (GSC data lags ~2 days)."),
        dimensions: z
          .array(z.enum(DIMENSIONS))
          .optional()
          .describe(
            "Group results by these. Omit for site-wide totals (or use preset). brandedClassification splits searches " +
              "for your name from the rest; hour covers the last 10 days."
          ),
        type: z
          .enum(["web", "image", "video", "news", "discover", "googleNews", "webMultimodal"])
          .optional()
          .describe("Search type. Defaults to web. webMultimodal is Lens, Circle to Search and image uploads."),
        scope: z
          .enum(["overall", "generativeAi"])
          .optional()
          .describe(
            "'generativeAi' returns only what came from AI Overviews, AI Mode and Discover's AI features (from " +
              "2026-05-18 on, no query dimension, no position; type web, webMultimodal or discover). 'overall' (default) already includes it."
          ),
        dimensionFilters: z
          .array(
            z.object({
              dimension: z.enum(DIMENSIONS),
              operator: z.enum(FILTER_OPERATORS).optional(),
              expression: z.string(),
            })
          )
          .optional()
          .describe("AND-combined filters, e.g. filter page contains '/blog/'."),
        rowLimit: z.number().int().min(1).max(25000).optional().describe("Default 1000."),
        startRow: z.number().int().min(0).optional().describe("For pagination. Default 0."),
        aggregationType: z.enum(["auto", "byPage", "byProperty"]).optional(),
        dataState: z
          .enum(["final", "all", "hourly_all"])
          .optional()
          .describe("'all' includes fresh, not-yet-finalized data. Grouping by hour uses 'hourly_all' by itself."),
      },
    },
    async (args) => {
      try {
        const { siteUrl } = ctx.resolveSite(args.siteUrl);
        let dims = (args.dimensions as string[]) ?? [];
        if (dims.length === 0 && args.preset) dims = args.preset === "top_pages" ? ["page"] : ["query"];
        const startDate = args.startDate ?? (args.days ? lastDays(args.days).startDate : undefined);
        const endDate = args.endDate ?? (args.days ? lastDays(args.days).endDate : undefined);
        const data = await runSearchAnalytics({
          siteUrl,
          startDate,
          endDate,
          dimensions: dims.length ? (dims as (typeof DIMENSIONS)[number][]) : undefined,
          type: args.type,
          scope: args.scope,
          dimensionFilters: args.dimensionFilters,
          rowLimit: args.rowLimit,
          startRow: args.startRow,
          aggregationType: args.aggregationType,
          dataState: args.dataState ?? (dims.includes("hour") ? "hourly_all" : undefined),
        });
        return ok({
          siteUrl,
          rowCount: data.rows?.length ?? 0,
          rows: rowsToObjects(dims, data.rows as AnalyticsRow[]),
        });
      } catch (e) {
        return fail(e);
      }
    }
  );
};
