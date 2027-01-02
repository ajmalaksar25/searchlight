import { ok, fail } from "../util/result.js";
import { latestCrawl } from "../crawl.js";
import { diagnoseSite } from "../diagnose.js";
import { measureSite } from "../speed.js";
import { siteUrlOptional, type ToolModule } from "./shared.js";

export const register: ToolModule = (server, ctx) => {
  server.registerTool(
    "diagnose_site",
    {
      title: "Diagnose site health (why + what to do)",
      description:
        "A plain-English health report with a grade when pages have been inspected, and findings grouped into " +
        "'fix now' (critical), 'worth improving', 'looks scary but is fine', and 'working' — each with WHY it " +
        "matters and what to do about it. Combines cached coverage with live checks (sitemap + robots " +
        "reachability), 28-day traffic and Google's speed test of the front page. Run refresh_coverage first for the fullest picture.",
      inputSchema: { siteUrl: siteUrlOptional },
    },
    async ({ siteUrl }) => {
      try {
        const { siteUrl: resolved } = ctx.resolveSite(siteUrl);
        const [diagnosis, speed] = await Promise.all([diagnoseSite(resolved), measureSite(resolved, latestCrawl(resolved).records)]);
        return ok({ ...diagnosis, speed });
      } catch (e) {
        return fail(e);
      }
    }
  );
};
