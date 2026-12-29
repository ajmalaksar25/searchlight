import { z } from "zod";
import { ok, fail } from "../util/result.js";
import {
  captureSnapshot,
  listSnapshotDates,
  loadSnapshot,
  diffSnapshots,
} from "../snapshot.js";
import { updateCaveat } from "../ranking.js";
import { siteUrlOptional, type ToolModule } from "./shared.js";

/**
 * Baseline snapshots + progress reports. Capture freezes today's health so a
 * later run can prove before→after. progress_report diffs two snapshots into a
 * plain-English what-changed report. Backed by src/snapshot.ts.
 */
export const register: ToolModule = (server, ctx) => {
  server.registerTool(
    "snapshot_baseline",
    {
      title: "Freeze a baseline snapshot of site health",
      description:
        "Capture today's diagnosis (health score if available, indexed counts, 28-day traffic, and issues) " +
        "as a dated snapshot under the local cache. Run this BEFORE making changes so you have a baseline, then " +
        "again after them, the same day or later. Nothing is overwritten. Then progress_report shows what improved. " +
        "Run crawl_site (until done) and refresh_coverage first: the snapshot then also holds how many pages each site_audit " +
        "check affects. On a domain with several subdomains, pass host:example.com to freeze one site on its own.",
      inputSchema: { siteUrl: siteUrlOptional },
    },
    async ({ siteUrl }) => {
      try {
        const { siteUrl: resolved } = ctx.resolveSite(siteUrl);
        const { key, snapshot } = await captureSnapshot(resolved);
        const { pageIds: _, ...pageChecks } = snapshot.pageChecks ?? { pageIds: "" }; // thousands of codes nobody reads
        return ok({
          saved: key,
          snapshot: { ...snapshot, ...(snapshot.pageChecks && { pageChecks }) },
          ...(!snapshot.pageChecks && { missing: "No crawl yet, so the page checks (titles, canonicals, broken links) are not in this snapshot. Run crawl_site until done, then snapshot_baseline again, before changing anything." }),
          hint: "Baseline saved. Make your fixes, then run snapshot_baseline again and progress_report to see the delta.",
        });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "list_snapshots",
    {
      title: "List saved baseline snapshots",
      description:
        "List the saved snapshots of this property (oldest→newest) by date, and by date and time when a day has several, " +
        "so you can pick two to diff with progress_report.",
      inputSchema: { siteUrl: siteUrlOptional },
    },
    async ({ siteUrl }) => {
      try {
        const { siteUrl: resolved } = ctx.resolveSite(siteUrl);
        const dates = listSnapshotDates(resolved);
        return ok({
          siteUrl: resolved,
          count: dates.length,
          dates,
          hint:
            dates.length === 0
              ? "No snapshots yet. Run snapshot_baseline to capture one."
              : dates.length === 1
                ? "Only one snapshot — capture another after making changes, then run progress_report."
                : "Run progress_report to diff the oldest and newest (or pass specific from/to dates).",
        });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "progress_report",
    {
      title: "Progress report (diff two baseline snapshots)",
      description:
        "Compare two snapshots and report health changes when both grades use the same method, indexed/traffic " +
        "deltas, how many pages each page check affects before and after, and which issues were RESOLVED, which are NEW, and which PERSIST. Defaults to oldest→newest; pass " +
        "from/to (from list_snapshots) to compare specific ones. This is how before→after is proven.",
      inputSchema: {
        siteUrl: siteUrlOptional,
        from: z
          .string()
          .optional()
          .describe("Baseline, as listed by list_snapshots. A date alone means the first of that day. Defaults to the OLDEST snapshot."),
        to: z
          .string()
          .optional()
          .describe("The later one to compare with. A date alone means the last of that day. Defaults to the NEWEST snapshot."),
      },
    },
    async ({ siteUrl, from, to }) => {
      try {
        const { siteUrl: resolved } = ctx.resolveSite(siteUrl);
        const dates = listSnapshotDates(resolved);
        if (dates.length < 2 && !(from && to)) {
          return ok({
            siteUrl: resolved,
            hint: `Need at least two snapshots to compare (have ${dates.length}). Run snapshot_baseline now and again later, then re-run progress_report.`,
            dates,
          });
        }
        const fromDate = from ? (dates.find((d) => d.startsWith(from)) ?? from) : dates[0];
        const toDate = to ? (dates.filter((d) => d.startsWith(to)).pop() ?? to) : dates[dates.length - 1];
        if (fromDate === toDate) {
          return fail(new Error(`from and to are the same snapshot (${fromDate}). Pick two different snapshots.`));
        }
        const fromSnap = loadSnapshot(resolved, fromDate);
        const toSnap = loadSnapshot(resolved, toDate);
        if (!fromSnap) return fail(new Error(`No snapshot found for ${fromDate}. Available: ${dates.join(", ") || "none"}.`));
        if (!toSnap) return fail(new Error(`No snapshot found for ${toDate}. Available: ${dates.join(", ") || "none"}.`));
        // The first snapshot's traffic is that of the 28 days before it, so an update then blurs the comparison too.
        const trafficStart = new Date(Date.parse(fromSnap.date) - 30 * 86_400_000).toISOString().slice(0, 10);
        return ok({ ...diffSnapshots(fromSnap, toSnap), ...(await updateCaveat(trafficStart, toSnap.date)) });
      } catch (e) {
        return fail(e);
      }
    },
  );
};
