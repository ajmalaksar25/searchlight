import { z } from "zod";
import { ok, fail } from "../util/result.js";
import { pageSpeed } from "../speed.js";
import type { ToolModule } from "./shared.js";

export const register: ToolModule = (server, ctx) => {
  void ctx;
  server.registerTool(
    "page_speed",
    {
      title: "Page speed & Core Web Vitals",
      description:
        "Have Google test a public page (PageSpeed Insights): scores for speed, accessibility, best practices, SEO basics " +
        "and use by AI agents; Core Web Vitals (LCP, INP, CLS) from the test and from real visitors when there are enough; " +
        "page weight and heaviest files; what would help, with estimated savings; every failed check with where it is; and " +
        "the measurement before this one. Part of every site check, also when the site looks fine. Takes about 20 seconds. Without a key " +
        "of the user's own, the page's address goes to Google through searchlight.ajmalaksar.com, which does not store it.",
      inputSchema: {
        url: z.string().describe("The full public URL to test."),
        strategy: z
          .enum(["mobile", "desktop"])
          .optional()
          .describe("Device profile. Default mobile (Google indexes mobile-first)."),
      },
    },
    async ({ url, strategy }) => {
      try {
        return ok(await pageSpeed(url, strategy ?? "mobile"));
      } catch (e) {
        return fail(e);
      }
    }
  );
};
