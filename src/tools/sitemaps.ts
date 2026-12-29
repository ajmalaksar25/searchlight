import { assertOnSite, propertyFor, submittedSitemaps } from "../gsc.js";
import { z } from "zod";
import { ok, fail } from "../util/result.js";
import { writeEnabled } from "../auth.js";
import { submitIndexNow } from "../indexnow.js";
import { siteUrlOptional, type ToolModule } from "./shared.js";

export const register: ToolModule = (server, ctx) => {
  server.registerTool(
    "list_sitemaps",
    {
      title: "List sitemaps (or get one)",
      description:
        "List all sitemaps submitted for a property, with processing status and error/warning counts. Pass " +
        "`feedpath` (a full sitemap URL) to get the detailed status for just that one sitemap instead.",
      inputSchema: {
        siteUrl: siteUrlOptional,
        feedpath: z
          .string()
          .optional()
          .describe("Get detailed status for one sitemap by its full URL, e.g. https://example.com/sitemap.xml"),
      },
    },
    async ({ siteUrl, feedpath }) => {
      try {
        const { siteUrl: resolved } = ctx.resolveSite(siteUrl);
        if (feedpath) {
          assertOnSite(resolved, feedpath);
          const gsc = await ctx.gsc();
          const one = await gsc.sitemaps.get({ siteUrl: await propertyFor(resolved), feedpath });
          return ok(one.data);
        }
        return ok(await submittedSitemaps(resolved));
      } catch (e) {
        return fail(e);
      }
    }
  );

  // Write tools register when GSC_ENABLE_WRITE is set OR in setup mode
  // (writeEnabled() folds in setupEnabled()).
  if (!writeEnabled()) return;

  server.registerTool(
    "submit_sitemap",
    {
      title: "Submit sitemap",
      description: "Submit (or resubmit) a sitemap for a property. Requires write scope.",
      inputSchema: {
        siteUrl: siteUrlOptional,
        feedpath: z.string().describe("Full URL of the sitemap to submit."),
      },
    },
    async ({ siteUrl, feedpath }) => {
      try {
        const { siteUrl: resolved } = ctx.resolveSite(siteUrl);
        assertOnSite(resolved, feedpath);
        const gsc = await ctx.gsc();
        await gsc.sitemaps.submit({ siteUrl: await propertyFor(resolved), feedpath });
        return ok({ submitted: feedpath, siteUrl: resolved });
      } catch (e) {
        return fail(e);
      }
    }
  );

  server.registerTool(
    "delete_sitemap",
    {
      title: "Delete sitemap",
      description: "Remove a sitemap from a property. Requires write scope.",
      inputSchema: {
        siteUrl: siteUrlOptional,
        feedpath: z.string().describe("Full URL of the sitemap to delete."),
      },
    },
    async ({ siteUrl, feedpath }) => {
      try {
        const { siteUrl: resolved } = ctx.resolveSite(siteUrl);
        assertOnSite(resolved, feedpath);
        const gsc = await ctx.gsc();
        await gsc.sitemaps.delete({ siteUrl: await propertyFor(resolved), feedpath });
        return ok({ deleted: feedpath, siteUrl: resolved });
      } catch (e) {
        return fail(e);
      }
    }
  );

  server.registerTool(
    "submit_indexnow",
    {
      title: "Tell Bing and others about changed pages (IndexNow)",
      description:
        "Notify Bing and the other IndexNow engines of URLs that were added, changed or removed. Google does not take " +
        "part: use submit_sitemap for Google. The first call sends nothing and returns a small key file to publish on the " +
        "site. Send only URLs that really changed, after the deploy is live. Confirm with the user first.",
      inputSchema: {
        siteUrl: siteUrlOptional,
        urls: z.array(z.string()).min(1).max(10_000).describe("Full URLs that changed, all on one host."),
      },
    },
    async ({ siteUrl, urls }) => {
      try {
        return ok(await submitIndexNow(ctx.resolveSite(siteUrl).siteUrl, urls));
      } catch (e) {
        return fail(e);
      }
    }
  );
};
