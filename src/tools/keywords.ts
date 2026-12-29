import { z } from "zod";
import { ok, fail } from "../util/result.js";
import { keywordIdeas } from "../keywords.js";
import { siteUrlOptional, type ToolModule } from "./shared.js";

export const register: ToolModule = (server, ctx) => {
  server.registerTool(
    "keyword_ideas",
    {
      title: "Keyword ideas and gaps",
      description:
        "Find what people really type into Google around a topic, per country, and which of those phrases no page of the " +
        "site targets yet. Uses Google's public autocomplete (the seeds are sent to it; no key, no search volumes) and " +
        "compares with the titles and addresses from crawl_site, so run that first. For phrases the site already ranks " +
        "for, use find_opportunities.",
      inputSchema: {
        siteUrl: siteUrlOptional,
        seeds: z
          .array(z.string().trim().min(2).max(80))
          .min(1)
          .max(20)
          .describe('Topics in the words a customer would use, e.g. ["wedding invitation website", "e invite"].'),
        countries: z
          .array(z.string().regex(/^[a-z]{2}$/i).toLowerCase())
          .max(5)
          .optional()
          .describe('Two-letter country codes to ask for, e.g. ["in", "ae", "gb"]. Default: Google decides from your connection.'),
        language: z.string().regex(/^[a-z]{2,3}(-[a-z0-9]+)*$/i).optional().describe('Language code, e.g. "en" or "hi". Default "en".'),
      },
    },
    async ({ siteUrl, seeds, countries, language }) => {
      try {
        return ok(await keywordIdeas(ctx.resolveSite(siteUrl).siteUrl, seeds, countries, language));
      } catch (e) {
        return fail(e);
      }
    }
  );
};
