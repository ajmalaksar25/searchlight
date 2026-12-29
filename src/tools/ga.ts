import { z } from "zod";
import { ok, fail } from "../util/result.js";
import {
  AI_ASSISTANTS,
  listProperties,
  runReport,
  gaErrorMessage,
  listMeasurementIds,
  matchProperty,
  noProperty,
  streamFor,
} from "../ga.js";
import { gtagSnippet } from "../provision.js";
import { defaultSite } from "../config.js";
import { cleanHost, siteName } from "../util/web.js";
import { siteUrlOptional, type ToolModule } from "./shared.js";

const gaFail = (e: unknown) => fail(new Error(gaErrorMessage(e)));

export const register: ToolModule = (server, ctx) => {
  server.registerTool(
    "ga_list_properties",
    {
      title: "List Google Analytics 4 properties",
      description:
        "List the GA4 properties the signed-in user can access, with their website URLs — use this to find the " +
        "propertyId for the other ga_* tools and to match a property to a Search Console site.",
      inputSchema: {},
    },
    async () => {
      try {
        return ok(await listProperties());
      } catch (e) {
        return gaFail(e);
      }
    }
  );

  server.registerTool(
    "ga_report",
    {
      title: "GA4 report (traffic / top pages / AI assistants / custom)",
      description:
        "GA4 reporting. For quick cases pass preset 'traffic' (sessions/users/views/engagement by channel — " +
        "'is anyone coming, and from where'), 'top_pages' (most-visited pages) or 'ai_assistants' (visits sent by ChatGPT, " +
        "Perplexity, Claude, Gemini, Copilot and others, by landing page). For custom analysis pass your " +
        "own metrics (and optional dimensions), e.g. metrics ['sessions','totalUsers'], dimensions ['date'].",
      inputSchema: {
        propertyId: z.string().describe("GA4 property ID (digits only). Get it from ga_list_properties."),
        preset: z
          .enum(["traffic", "top_pages", "ai_assistants"])
          .optional()
          .describe("Shortcut that fills metrics+dimensions: 'traffic' = by channel, 'top_pages' = by page, 'ai_assistants' = by assistant and page."),
        metrics: z.array(z.string()).optional().describe("GA4 metric names. Required unless a preset is set."),
        dimensions: z.array(z.string()).optional().describe("GA4 dimension names, e.g. ['date','pagePath']."),
        orderByMetricDesc: z.string().optional().describe("Sort by this metric, descending."),
        host: z.string().optional().describe("Count only visits to this host, with and without www, e.g. 'example.com'. For a property that measures several subdomains."),
        days: z.number().int().min(1).max(365).optional().describe("Lookback window. Default 28."),
        limit: z.number().int().min(1).max(1000).optional().describe("Rows. Default 100."),
      },
    },
    async ({ propertyId, preset, metrics, dimensions, orderByMetricDesc, host: site, days, limit }) => {
      try {
        const host = site && cleanHost(site.replace(/^(host|sc-domain):/i, ""));
        if (site && !host) return fail(new Error(`"${site}" is not a host. Write it as example.com.`));
        if (preset === "traffic") {
          dimensions ??= ["sessionDefaultChannelGroup"];
          metrics ??= ["sessions", "totalUsers", "screenPageViews", "engagementRate"];
          orderByMetricDesc ??= "sessions";
          limit ??= 20;
        } else if (preset === "top_pages") {
          dimensions ??= ["pagePath"];
          metrics ??= ["screenPageViews", "sessions", "engagementRate"];
          orderByMetricDesc ??= "screenPageViews";
          limit ??= 25;
        }
        if (preset === "ai_assistants") {
          const report = await runReport(propertyId, {
            days,
            dimensions: dimensions ?? ["sessionSource", "landingPage"],
            metrics: metrics ?? ["sessions", "totalUsers", "keyEvents"],
            limit: limit ?? 50,
            orderByMetricDesc: orderByMetricDesc ?? "sessions",
            sourceMatches: AI_ASSISTANTS,
            host,
          });
          return ok({
            ...report,
            note:
              "The least it can be: assistants' apps often send no referrer, and those visits count as Direct. Clicks from " +
              "Google's own AI answers count as Google search here; ai_visibility has those.",
          });
        }
        if (!metrics?.length) return fail(new Error("Provide `metrics` (or a `preset`)."));
        return ok(await runReport(propertyId, { days, dimensions, metrics, limit, orderByMetricDesc, host }));
      } catch (e) {
        return gaFail(e);
      }
    }
  );

  server.registerTool(
    "ga_measurement_id",
    {
      title: "Get GA4 Measurement ID (G-XXXX) for a site",
      description:
        "Fetch the gtag Measurement ID(s) of an EXISTING GA4 property so the tag can be installed without anyone " +
        "pasting it by hand. Give a propertyId, or omit it to auto-match the active/default Search Console site to " +
        "its GA4 property by website URL. Returns each web stream's Measurement ID plus a ready-to-paste gtag " +
        "snippet. Read-only.",
      inputSchema: {
        siteUrl: siteUrlOptional,
        propertyId: z
          .string()
          .optional()
          .describe("GA4 property ID (digits only). If omitted, resolved from the site's GA4 property."),
      },
    },
    async ({ siteUrl, propertyId }) => {
      try {
        let resolvedPropertyId = propertyId;
        let displayName: string | undefined;
        // With a property named, the site only helps to pick its stream, so having none is fine.
        const site = siteUrl || !propertyId ? ctx.resolveSite(siteUrl).siteUrl : (ctx.getActiveSite() ?? defaultSite());
        if (!resolvedPropertyId) {
          const { property: prop, candidates } = await matchProperty(site!);
          if (!prop) {
            return ok({
              site,
              found: false,
              hint:
                noProperty(candidates) + " Run ga_list_properties to see what exists, pass an " +
                "explicit propertyId, or create one with create_ga4_property (setup mode).",
            });
          }
          resolvedPropertyId = prop.propertyId;
          displayName = prop.displayName;
        }
        const streams = await listMeasurementIds(resolvedPropertyId);
        if (streams.length === 0) {
          return ok({
            propertyId: resolvedPropertyId,
            displayName,
            found: false,
            hint:
              "This GA4 property has no web data stream (only web streams have a Measurement ID). Add a web stream " +
              "in GA Admin → Data Streams, or use create_ga4_property to provision one.",
          });
        }
        const own = site ? streamFor(streams, site) : undefined;
        // Someone else's tag on this site would send its visits to the wrong place. A lone stream of a property that was
        // asked for by number, with no site known, can only be the one that is meant.
        const stream = own ?? (!site && streams.length === 1 ? streams[0] : undefined);
        if (!stream) {
          return ok({
            propertyId: resolvedPropertyId,
            displayName,
            site,
            found: false,
            streams,
            hint:
              `No web stream of this property has the address of ${site ? siteName(site) : "a site you named"}. Don't install one of these without asking: ` +
              "each belongs to the address in defaultUri. Add a web stream for the site in GA Admin → Data Streams, or pass the siteUrl it is for.",
          });
        }
        const primary = stream.measurementId;
        return ok({
          propertyId: resolvedPropertyId,
          displayName,
          measurementId: primary,
          streams,
          gtagSnippet: gtagSnippet(primary),
          hint: `${primary} is the tag of ${stream.defaultUri || "a stream without an address"}. Install the gtag snippet in the <head>/layout of that site only (consent-gated if you use a consent banner).`,
        });
      } catch (e) {
        return gaFail(e);
      }
    }
  );
};
