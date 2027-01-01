import { z } from "zod";
import { ok, fail, round } from "../util/result.js";
import { latestFinalDay, propertyFor, runSearchAnalytics } from "../gsc.js";
import { reportWindows, type Pair } from "../clientreport.js";
import { loadProfile, workDuring } from "../clients.js";
import { updateCaveat } from "../ranking.js";
import { LARGE_CHANGE, MIN_CLICKS, siteTrafficScope } from "../traffic.js";
import { loadConfig, defaultSite, setDefaultSite } from "../config.js";
import { buildDeepLink } from "../deeplinks.js";
import { siteUrlOptional, SITE_URL_DESC, type ToolModule } from "./shared.js";

/** Big enough to look into: a change of a third on numbers that don't swing that much by themselves. */
function movement(clicks: Pair, impressions: Pair): "down" | "up" | "steady" | "too small to judge" | "nothing earlier to compare with" {
  if (impressions.before === null) return "nothing earlier to compare with";
  const share = ({ now, before }: Pair, floor: number) => (Math.max(now, before ?? 0) < floor ? null : (now - before!) / Math.max(before!, 1));
  const moves = [share(clicks, MIN_CLICKS), share(impressions, 1000)].filter((m) => m !== null);
  if (!moves.length) return "too small to judge";
  return moves.some((m) => m <= -LARGE_CHANGE) ? "down" : moves.some((m) => m >= LARGE_CHANGE) ? "up" : "steady";
}

export const register: ToolModule = (server, ctx) => {
  server.registerTool(
    "list_sites",
    {
      title: "List sites",
      description:
        "List every Search Console property the signed-in user can access, with permission level, " +
        "any registered alias, and which property is currently active / default.",
      inputSchema: {},
    },
    async () => {
      try {
        const gsc = await ctx.gsc();
        const res = await gsc.sites.list();
        const cfg = loadConfig();
        const def = defaultSite(cfg);
        const active = ctx.getActiveSite();
        const aliasOf = (url: string) =>
          cfg.sites.find((s) => s.siteUrl === url)?.alias;
        const entries = (res.data.siteEntry ?? []).map((s) => ({
          siteUrl: s.siteUrl,
          permissionLevel: s.permissionLevel,
          alias: s.siteUrl ? aliasOf(s.siteUrl) ?? null : null,
          active: s.siteUrl === active,
          default: s.siteUrl === def,
        }));
        return ok({ count: entries.length, sites: entries });
      } catch (e) {
        return fail(e);
      }
    }
  );

  server.registerTool(
    "use_site",
    {
      title: "Switch active site",
      description:
        "Set the active property for this session, so later tool calls can omit siteUrl. " +
        'Accepts a property URL or a registered alias (e.g. "blog"). The primary way to switch context.',
      inputSchema: { site: z.string().describe(SITE_URL_DESC) },
    },
    async ({ site }) => {
      try {
        const siteUrl = ctx.setActiveSite(site);
        return ok({ activeSite: siteUrl, note: "Later calls can omit siteUrl." });
      } catch (e) {
        return fail(e);
      }
    }
  );

  server.registerTool(
    "get_active_site",
    {
      title: "Get active site",
      description:
        "Report which property tool calls currently target, and whether it came from the session, the default, or none.",
      inputSchema: {},
    },
    async () => {
      try {
        const r = ctx.resolveSite();
        return ok({ siteUrl: r.siteUrl, source: r.source });
      } catch {
        return ok({
          siteUrl: null,
          source: "none",
          hint: "No active or default site. Call use_site or set_default_site.",
        });
      }
    }
  );

  server.registerTool(
    "set_default_site",
    {
      title: "Set default site",
      description:
        "Persist the default property to config.json (survives restarts). Used when a call omits siteUrl " +
        "and no session site is set. Accepts a property URL or alias.",
      inputSchema: { site: z.string().describe(SITE_URL_DESC) },
    },
    async ({ site }) => {
      try {
        const cfg = setDefaultSite(site);
        return ok({ defaultSite: cfg.defaultSite });
      } catch (e) {
        return fail(e);
      }
    }
  );

  server.registerTool(
    "account_overview",
    {
      title: "Account overview (all sites)",
      description:
        "Every Search Console property at once: clicks and impressions against the period before, with the sites that " +
        "moved enough to matter first. Use it for a weekly look over all clients (days: 7). Sites with too little " +
        "search traffic to judge are marked, not ranked as falling.",
      inputSchema: {
        days: z.number().int().min(1).max(240).optional().describe("Length of the period, compared with the one before it. Default 28."),
      },
    },
    async ({ days }) => {
      try {
        const gsc = await ctx.gsc();
        const res = await gsc.sites.list();
        const cfg = loadConfig();
        const sites = (res.data.siteEntry ?? []).filter((s) => s.siteUrl && s.permissionLevel !== "siteUnverifiedUser").map((s) => s.siteUrl!);
        const read = async (siteUrl: string) => {
          const { window, previous } = reportWindows({ days }, await latestFinalDay(siteUrl));
          const { dimensionFilters, hostsLeftOut } = await siteTrafficScope(siteUrl, window, previous);
          const totals = async (range: typeof window) => (await runSearchAnalytics({ siteUrl, ...range, dimensionFilters, rowLimit: 1 })).rows?.[0];
          const [now, before] = await Promise.all([totals(window), totals(previous)]);
          const clicks = { now: now?.clicks ?? 0, before: before?.impressions ? (before.clicks ?? 0) : null };
          const impressions = { now: now?.impressions ?? 0, before: before?.impressions || null };
          return {
            siteUrl,
            window,
            alias: cfg.sites.find((s) => s.siteUrl === siteUrl)?.alias ?? null,
            client: loadProfile(siteUrl).client ?? null,
            look: movement(clicks, impressions),
            clicks,
            impressions,
            ctr: round(now?.ctr ?? 0, 4),
            position: now?.position ? round(now.position, 1) : null,
            workLogged: workDuring(siteUrl, window.startDate, window.endDate).length,
            ...(hostsLeftOut.length && { hostsLeftOut }),
          };
        };
        const { window, previous } = reportWindows({ days });
        const [rows, update] = await Promise.all([
          Promise.all(sites.map((siteUrl) => read(siteUrl).catch((e) => ({ siteUrl, error: e instanceof Error ? e.message : String(e) })))),
          updateCaveat(previous.startDate, window.endDate),
        ]);
        const order = ["down", "up", "steady", "nothing earlier to compare with", "too small to judge"];
        const rank = (r: (typeof rows)[number]) => ("look" in r ? order.indexOf(r.look) : -1);
        rows.sort((a, b) => rank(a) - rank(b) || ("clicks" in b ? b.clicks.now : 0) - ("clicks" in a ? a.clicks.now : 0));
        return ok({
          window,
          previous,
          ...update,
          sites: rows,
          ...(rows.some((r) => "look" in r && ["down", "up"].includes(r.look)) && { next: "For a site marked down or up, compare_periods shows which pages and searches moved." }),
        });
      } catch (e) {
        return fail(e);
      }
    }
  );

  server.registerTool(
    "gsc_deep_link",
    {
      title: "Deep link to Search Console UI",
      description:
        "Return the exact Search Console UI URL for a report the API does not expose " +
        "(removals, manual actions, security issues, page-indexing, crawl stats). Hand this to the user to act on.",
      inputSchema: {
        siteUrl: siteUrlOptional,
        report: z
          .enum(["removals", "manualActions", "securityIssues", "pageIndexing", "crawlStats", "overview"])
          .describe("Which Search Console report to open. 'crawlStats' = Settings → Crawl stats (Googlebot crawl volume/response, UI-only)."),
      },
    },
    async ({ siteUrl, report }) => {
      try {
        const { siteUrl: resolved } = ctx.resolveSite(siteUrl);
        const property = await propertyFor(resolved);
        return ok({
          siteUrl: resolved,
          report,
          url: buildDeepLink(property, report),
          ...(property !== resolved && { property, scopeNote: `This page of Search Console covers all of ${property}, not only ${resolved}. Look for the rows of that site, and check before changing anything: it applies to its neighbours too.` }),
        });
      } catch (e) {
        return fail(e);
      }
    }
  );
};
