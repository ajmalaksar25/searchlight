import { z } from "zod";
import { ok, fail } from "../util/result.js";
import { crawlSite, latestCrawl } from "../crawl.js";
import { measureSite } from "../speed.js";
import { siteAudit, siteAuditRule, siteAuditCompare } from "../siteaudit.js";
import { siteAuditReport } from "../report.js";
import { siteUrlOptional, type ToolModule } from "./shared.js";

/**
 * Direct-fetch site crawler. Fetches the live site over HTTP (no Google scope,
 * no URL-Inspection quota) and follows internal links to build a site-wide map:
 * per-URL status, full redirect chains, response headers (X-Robots-Tag),
 * on-page signals, and the internal-link graph. Bounded + resumable. Feeds
 * site_audit and crawl-aware diagnose_site. Backed by src/crawl.ts.
 */
export const register: ToolModule = (server, ctx) => {
  server.registerTool(
    "crawl_site",
    {
      title: "Crawl the live site (direct fetch, no quota)",
      description:
        "Crawl the actual website over HTTP — independent of the Search Console URL-Inspection quota and needing " +
        "no Google scope. Seeds from the live sitemap + robots.txt + homepage (so a fresh, never-submitted site " +
        "still gets crawled) and follows internal links, capturing each URL's status, FULL redirect chain, " +
        "X-Robots-Tag, canonical/meta-robots/title, and internal links. Bounded per call and resumable — call " +
        "again to continue where it left off. Obeys robots.txt and a concurrency cap. Run this before site_audit.",
      inputSchema: {
        siteUrl: siteUrlOptional,
        timeBudgetSeconds: z.number().positive().max(50).optional().describe("Seconds to spend on this call. Default 40. Progress is saved."),
        maxPages: z
          .number()
          .int()
          .min(1)
          .max(5000)
          .optional()
          .describe("Pages to fetch this run. Default 150 (resumable — call again to continue)."),
        reset: z
          .boolean()
          .optional()
          .describe("Start a fresh crawl, e.g. after fixes. The replaced one is kept for site_audit compare. Default false (resume)."),
      },
    },
    async ({ siteUrl, maxPages, reset, timeBudgetSeconds = 40 }) => {
      try {
        const { siteUrl: resolved } = ctx.resolveSite(siteUrl);
        const progress = await crawlSite(resolved, { maxPages, reset, timeBudgetMs: Math.ceil(timeBudgetSeconds * 1000) });
        return ok(progress);
      } catch (e) {
        return fail(e);
      }
    }
  );

  server.registerTool(
    "site_audit",
    {
      title: "Site-wide technical SEO audit (from the crawl)",
      description:
        "Turn the crawl (run crawl_site first) into a triaged, site-wide report: status inventory (4xx/5xx), " +
        "redirect chains/loops and 301-vs-302 guidance, noindex pages, canonical health (missing, host/protocol " +
        "split, trailing-slash), titles and meta descriptions (missing, duplicate, too long), H1 and image alt " +
        "text, and the internal-link graph with ORPHAN detection. Findings are ranked by " +
        "severity then affected-page count ('fix these first'). Pass `rule` (a finding id) to get EVERY affected URL " +
        "of that one finding, with what to fix and the pages linking to it. After fixing, run crawl_site with " +
        "reset: true and pass `compare: true` for fixed / new / still-open per rule. Read-only: reads the local crawl " +
        "cache. `speed` is Google's test of the front page (speed, weight, accessibility, best practices). It is made here " +
        "when there is none from this week, which takes about 20 seconds.",
      inputSchema: {
        siteUrl: siteUrlOptional,
        rule: z.string().optional().describe('A finding id from this audit, e.g. "status:4xx": list every affected URL.'),
        offset: z.number().int().min(0).optional().describe("With `rule`: start here. Use the nextOffset of the last answer."),
        compare: z.boolean().optional().describe("Compare the latest crawl with the one the last reset replaced."),
      },
    },
    async ({ siteUrl, rule, offset, compare }) => {
      try {
        const { siteUrl: resolved } = ctx.resolveSite(siteUrl);
        if (compare) return ok(siteAuditCompare(resolved, rule, offset));
        if (rule) return ok(siteAuditRule(resolved, rule, offset));
        const audit = siteAudit(resolved);
        if (audit.crawledPages) audit.speed = await measureSite(resolved, latestCrawl(resolved).records);
        const first = audit.findings[0];
        return ok(
          first
            ? { ...audit, hint: `sampleUrls are examples. For every affected URL and the pages linking to it, call site_audit with a finding's id as rule, e.g. rule: "${first.id}".` }
            : audit
        );
      } catch (e) {
        return fail(e);
      }
    }
  );

  server.registerTool(
    "export_report",
    {
      title: "Export the site audit as a shareable Markdown report",
      description:
        "Format the crawl's site_audit into a single, copy-paste Markdown report (for a founder, developer, or " +
        "client): grade when available, metrics, and every finding with its fix and examples. Run crawl_site first. " +
        "Returns Markdown text ready to paste into a doc, issue, or email.",
      inputSchema: { siteUrl: siteUrlOptional },
    },
    async ({ siteUrl }) => {
      try {
        const { siteUrl: resolved } = ctx.resolveSite(siteUrl);
        return ok(siteAuditReport(resolved).markdown);
      } catch (e) {
        return fail(e);
      }
    }
  );
};
