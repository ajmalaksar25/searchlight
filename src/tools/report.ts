import { siteName } from "../util/web.js";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { ok, fail } from "../util/result.js";
import { CONFIG_DIR } from "../config.js";
import { addWork, loadProfile, loadWork, removeWork, saveProfile } from "../clients.js";
import { collectReport } from "../clientreport.js";
import { latestCrawl } from "../crawl.js";
import { measureSite } from "../speed.js";
import { autoSummary, opening, renderReport } from "../reporthtml.js";
import { siteUrlOptional, type ToolModule } from "./shared.js";

const DAY = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((d) => new Date(d).toJSON()?.startsWith(d), "not a real date");
const today = () => new Date().toISOString().slice(0, 10);

/** Somewhere a person finds it: Documents, unless the whole of Searchlight was put elsewhere. */
function reportsDir(): string {
  const documents = path.join(os.homedir(), "Documents");
  const moved = process.env.SEARCHLIGHT_HOME || process.env.GSC_MCP_HOME;
  return !moved && fs.existsSync(documents) ? path.join(documents, "Searchlight reports") : path.join(CONFIG_DIR, "reports");
}

/**
 * A name that says whose report it is and for which days. Addresses that look alike once cleaned up (/a/b/ and /a-b/)
 * are kept apart by a short code, so one client's report never lands on another's.
 */
export function reportName(siteUrl: string, { startDate, endDate }: { startDate: string; endDate: string }): string {
  const site = siteName(siteUrl).replace(/[^a-z0-9.-]+/gi, "-");
  const code = siteUrl.startsWith("sc-domain:") ? "" : `-${createHash("sha256").update(siteUrl).digest("hex").slice(0, 6)}`;
  const wholeMonth = startDate.endsWith("-01") && startDate.slice(0, 7) === endDate.slice(0, 7) && new Date(Date.parse(endDate) + 86_400_000).getUTCDate() === 1;
  return `${site}${code}-${wholeMonth ? startDate.slice(0, 7) : `${startDate}-to-${endDate}`}`;
}

/** Never over a file that is there, unless asked: it may be the one already sent. */
function freeFile(dir: string, name: string, replace = false): string {
  for (let i = 1; ; i++) {
    const file = path.join(dir, `${name}${i > 1 ? `-${i}` : ""}.html`);
    if (replace || !fs.existsSync(file)) return file;
  }
}

export const register: ToolModule = (server, ctx) => {
  server.registerTool(
    "client_profile",
    {
      title: "What to remember about a client",
      description:
        "Show or change what Searchlight remembers for one site: the client's name, who prepares the reports, brand colour, " +
        "words that name the business (to tell brand searches from new customers), the GA4 property and the key events that " +
        "count as a result. Kept per site on this computer. Without fields it only shows them; an empty value forgets one.",
      inputSchema: {
        siteUrl: siteUrlOptional,
        client: z.string().max(120).optional().describe("The client's name as it should appear in reports."),
        preparedBy: z.string().max(120).optional().describe("Whose name goes on the report."),
        accent: z.string().regex(/^(#[0-9a-fA-F]{6})?$/).optional().describe("The client's brand colour, e.g. #1a5fb4."),
        brandTerms: z.array(z.string().min(2)).max(30).optional().describe("The business name and common misspellings."),
        gaPropertyId: z.string().regex(/^\d*$/).optional().describe("GA4 property ID, when the wrong one is matched."),
        goals: z
          .array(z.object({ event: z.string(), label: z.string() }))
          .max(8)
          .optional()
          .describe("GA4 key events that matter, with plain words, e.g. {event: 'generate_lead', label: 'Enquiries'}. Ask the client; don't guess."),
        notes: z.string().max(2000).optional().describe("Anything worth knowing next time."),
      },
    },
    async ({ siteUrl, ...change }) => {
      try {
        const { siteUrl: resolved } = ctx.resolveSite(siteUrl);
        const changed = Object.values(change).some((v) => v !== undefined);
        return ok({ siteUrl: resolved, profile: changed ? saveProfile(resolved, change) : loadProfile(resolved) });
      } catch (e) {
        return fail(e);
      }
    }
  );

  server.registerTool(
    "work_log",
    {
      title: "Log work done for a site",
      description:
        "Keep a dated list of what was done for a site (a new page, better titles, a campaign, a redesign), so reports can " +
        "list it and later changes can be matched to it. Add entries as work happens. Without entries it shows the list.",
      inputSchema: {
        siteUrl: siteUrlOptional,
        add: z
          .array(z.object({ what: z.string().min(3).max(300), date: DAY.optional().describe("YYYY-MM-DD. Default today."), url: z.string().optional() }))
          .max(50)
          .optional()
          .describe("Work to add, in words a client understands, with the page's full address as url when it is about one page: the report marks that page. Only what someone told you was done, or you did."),
        remove: z.object({ date: DAY, what: z.string() }).optional().describe("One entry to take out, exactly as listed."),
      },
    },
    async ({ siteUrl, add, remove }) => {
      try {
        const { siteUrl: resolved } = ctx.resolveSite(siteUrl);
        if (remove) removeWork(resolved, remove);
        if (add?.length) addWork(resolved, add.map((e) => ({ date: e.date ?? today(), what: e.what, ...(e.url && { url: e.url }) })));
        const work = loadWork(resolved);
        return ok({ siteUrl: resolved, total: work.length, latest: work.slice(-50).reverse() });
      } catch (e) {
        return fail(e);
      }
    }
  );

  server.registerTool(
    "client_report",
    {
      title: "Client report (a file to send or print)",
      description:
        "Write a plain-language search report as one HTML file in the client's colour, for a client who is not technical. Every " +
        "visit from Google is drawn as a dot on its day, with the work done marked underneath; then business results, who came, " +
        "where they landed, AI answers, website health and next steps. Opens in any browser and prints to three A4 pages or so. Works with whatever is connected and says what was not measured. Returns the file's path and the " +
        "numbers in it. Call it with preview: true first, agree the summary and next steps with the person, then write it.",
      inputSchema: {
        siteUrl: siteUrlOptional,
        month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).optional().describe("A calendar month, YYYY-MM, compared with the month before."),
        days: z.number().int().min(7).max(180).optional().describe("Instead of a month: the last N days against the N before. Default 28."),
        preview: z.boolean().optional().describe("Only return the numbers, write no file."),
        summary: z
          .string()
          .max(900)
          .optional()
          .describe("2 or 3 sentences under the headline, which the report writes itself (`headline` in the preview; don't repeat it): what else happened, whether it matters, what is uncertain. Only claims the numbers support."),
        workDone: z.array(z.string().max(300)).max(12).optional().describe("Work not in work_log yet. Never invent any."),
        nextSteps: z
          .array(z.object({ what: z.string().max(300), who: z.string().max(60).optional() }))
          .max(6)
          .optional()
          .describe("What happens next and who does it. What the client must do goes on the first page: give their name, or 'you', as who."),
        folder: z.string().optional().describe("Where to save. Default: Documents/Searchlight reports."),
        replace: z.boolean().optional().describe("Write over the report already made for the same days. Default: keep it and add a new file."),
      },
    },
    async ({ siteUrl, month, days, preview, summary, workDone, nextSteps, folder, replace }) => {
      try {
        const { siteUrl: resolved } = ctx.resolveSite(siteUrl);
        const [data, speed] = await Promise.all([collectReport(resolved, { month, days }), measureSite(resolved, latestCrawl(resolved).records)]);
        data.speed = speed;
        const profile = loadProfile(resolved);
        const host = siteName(resolved);
        const ask = [
          !profile.client && "The client's name (client_profile), or the report uses the domain.",
          !profile.preparedBy && "Whose name goes on the report (client_profile).",
          data.brand?.guessed && `Whether "${data.brand.terms.join('", "')}" is how people name this business (client_profile brandTerms). It is guessed from the domain.`,
          data.analytics?.name && `Whether the Analytics property "${data.analytics.name}" (${data.analytics.propertyId}) is this client's. It was matched by address; save the right one as gaPropertyId (client_profile).`,
          !data.goals.length && data.keyEventsFound.length && `Which of these count as a result for the business (client_profile goals): ${data.keyEventsFound.join(", ")}.`,
          !data.work.length && !workDone?.length && "What work was done in this period.",
          !nextSteps?.length && "What happens next, and who does it.",
        ].filter(Boolean);
        const { daily, dailyShown, ...numbers } = data;
        if (preview) return ok({ headline: opening(data, profile.client || host).text, suggestedSummary: autoSummary(data, profile.client || host), askFirst: ask, ...numbers });

        const dir = folder ?? reportsDir();
        fs.mkdirSync(dir, { recursive: true });
        const file = freeFile(dir, reportName(resolved, data.window), replace);
        fs.writeFileSync(file, renderReport(data, profile, { summary, workDone, nextSteps }));
        return ok({
          file,
          open: pathToFileURL(file).href,
          tell: "Give the person the path, and that printing from the browser makes a PDF. Say what was not measured.",
          stillOpen: ask,
          notMeasured: [...data.missing, ...("notMeasured" in speed ? [`The speed of the front page. ${speed.notMeasured}`] : [])],
          ...numbers,
        });
      } catch (e) {
        return fail(e);
      }
    }
  );
};
