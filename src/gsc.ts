import type { searchconsole_v1 } from "@googleapis/searchconsole";
import { getAuthClient } from "./auth.js";
import { round } from "./util/result.js";
import { boundaryFor, oneHost } from "./util/web.js";

/**
 * An authorized Search Console v1 client. The auth client type derives from the same package (see auth.ts), so it
 * assigns cleanly here without a google-auth-library version clash.
 */
export async function gscClient(): Promise<searchconsole_v1.Searchconsole> {
  const auth = await getAuthClient();
  const { searchconsole } = await import("@googleapis/searchconsole");
  return searchconsole({ version: "v1", auth });
}

const PROPERTY_TTL_MS = 60_000;
const found = new Map<string, { at: number; property: string }>();

/**
 * The Search Console property to ask about a site. Usually the site itself; for "host:example.com" the smallest property
 * that contains it.
 */
export async function propertyFor(siteUrl: string): Promise<string> {
  const host = oneHost(siteUrl);
  if (!host) return siteUrl;
  const hit = found.get(siteUrl);
  if (hit && Date.now() - hit.at < PROPERTY_TTL_MS) return hit.property;
  const res = await (await gscClient()).sites.list();
  const mine = (res.data.siteEntry ?? []).filter((s) => s.siteUrl && s.permissionLevel !== "siteUnverifiedUser").map((s) => s.siteUrl!);
  const domains = mine
    .filter((p) => p.startsWith("sc-domain:") && `.${host}`.endsWith("." + p.slice("sc-domain:".length).toLowerCase()))
    .sort((a, b) => b.length - a.length);
  // A URL-prefix property holds only one spelling of the address, so it comes second.
  const property = domains[0] ?? ["https://www.", "https://", "http://www.", "http://"].map((p) => `${p}${host}/`).find((p) => mine.includes(p));
  if (!property) throw new Error(`No Search Console property of this account contains ${host}. Call list_sites to see which ones it has.`);
  found.set(siteUrl, { at: Date.now(), property });
  return property;
}

/** The sitemaps submitted for a site. Those of its neighbours on the same property are left out. */
export async function submittedSitemaps(siteUrl: string, signal?: AbortSignal): Promise<searchconsole_v1.Schema$WmxSitemap[]> {
  const gsc = await gscClient();
  const res = await gsc.sitemaps.list({ siteUrl: await propertyFor(siteUrl) }, { signal });
  const all = res.data.sitemap ?? [];
  return oneHost(siteUrl) ? all.filter((s) => s.path && boundaryFor(siteUrl)(s.path)) : all;
}

/** YYYY-MM-DD for `n` days before today in Pacific time, the zone Search Console dates use. */
export function daysAgo(n: number): string {
  const today = new Date().toLocaleDateString("sv-SE", { timeZone: "America/Los_Angeles" });
  const d = new Date(`${today}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - n);
  return d.toISOString().slice(0, 10);
}

/** The last `n` days Search Console has data for (it lags ~2 days), both ends included. */
export function lastDays(n: number): { startDate: string; endDate: string } {
  return { startDate: daysAgo(n + 1), endDate: daysAgo(2) };
}

/**
 * The last day Search Console has finished counting for a site: usually 2 days ago, sometimes longer. Without this, days
 * Google is still working on would read as days without visitors.
 */
export async function latestFinalDay(siteUrl: string): Promise<string> {
  const usual = daysAgo(2);
  const data = await runSearchAnalytics({ siteUrl, startDate: daysAgo(9), endDate: daysAgo(0), dimensions: ["date"], dataState: "all" }).catch(() => null);
  // The API answers in camelCase; its documentation writes first_incomplete_date.
  const meta = data?.metadata as { firstIncompleteDate?: string; first_incomplete_date?: string } | undefined;
  const open = meta?.firstIncompleteDate ?? meta?.first_incomplete_date;
  if (!open) return usual;
  const last = new Date(Date.parse(open) - 86_400_000).toISOString().slice(0, 10);
  return last < usual ? last : usual;
}

export interface AnalyticsRow {
  keys?: string[] | null;
  clicks?: number | null;
  impressions?: number | null;
  ctr?: number | null;
  position?: number | null; // absent for Discover, Google News and generative AI
}

/** Flatten GSC rows into plain objects keyed by the requested dimensions. */
export function rowsToObjects(
  dimensions: string[],
  rows: AnalyticsRow[] | undefined
): Record<string, unknown>[] {
  return (rows ?? []).map((r) => {
    const o: Record<string, unknown> = {};
    dimensions.forEach((d, i) => {
      o[d] = r.keys?.[i];
    });
    o.clicks = r.clicks ?? 0;
    o.impressions = r.impressions ?? 0;
    o.ctr = round(r.ctr ?? 0, 4);
    if (r.position != null) o.position = round(r.position, 1);
    return o;
  });
}

export const DIMENSIONS = [
  "query",
  "page",
  "country",
  "device",
  "searchAppearance",
  "date",
  "hour",
  "brandedClassification",
] as const;

export const FILTER_OPERATORS = [
  "equals",
  "notEquals",
  "contains",
  "notContains",
  "includingRegex",
  "excludingRegex",
] as const;

export type Dimension = (typeof DIMENSIONS)[number];
export type FilterOperator = (typeof FILTER_OPERATORS)[number];

export interface SearchAnalyticsArgs {
  siteUrl: string;
  startDate?: string;
  endDate?: string;
  dimensions?: Dimension[];
  type?: "web" | "image" | "video" | "news" | "discover" | "googleNews" | "webMultimodal";
  /** "generativeAi": only AI Overviews, AI Mode and Discover's AI features. No position, no queries, from AI_DATA_START on. */
  scope?: "overall" | "generativeAi";
  dimensionFilters?: {
    dimension: Dimension;
    operator?: FilterOperator;
    expression: string;
  }[];
  rowLimit?: number;
  startRow?: number;
  aggregationType?: "auto" | "byPage" | "byProperty";
  dataState?: "final" | "all" | "hourly_all";
}

/** The first day Google has generative AI numbers for. */
export const AI_DATA_START = "2026-05-18";

/** Run a Search Analytics query, mapping our args onto the GSC request body. */
export async function runSearchAnalytics(
  args: SearchAnalyticsArgs,
  signal?: AbortSignal
): Promise<searchconsole_v1.Schema$SearchAnalyticsQueryResponse> {
  const gsc = await gscClient();
  const dimensions = args.dimensions ?? [];
  // `scope` is newer than the types of @googleapis/searchconsole.
  const requestBody: searchconsole_v1.Schema$SearchAnalyticsQueryRequest & { scope?: string } = {
    startDate: args.startDate ?? daysAgo(29),
    endDate: args.endDate ?? daysAgo(2),
    dimensions,
    rowLimit: args.rowLimit ?? 1000,
    startRow: args.startRow ?? 0,
  };
  if (args.type) requestBody.type = args.type;
  if (args.scope) requestBody.scope = args.scope;
  if (args.aggregationType) requestBody.aggregationType = args.aggregationType;
  if (args.dataState) requestBody.dataState = args.dataState;
  const host = oneHost(args.siteUrl);
  const filters = [
    ...(args.dimensionFilters ?? []),
    ...(host ? [{ dimension: "page" as const, operator: "includingRegex" as const, expression: `^https?://(www\\.)?${host.replace(/\./g, "\\.")}/` }] : []),
  ];
  if (filters.length) {
    requestBody.dimensionFilterGroups = [
      {
        groupType: "and",
        filters: filters.map((f) => ({
          dimension: f.dimension,
          operator: f.operator ?? "equals",
          expression: f.expression,
        })),
      },
    ];
  }
  const res = await gsc.searchanalytics.query({ siteUrl: await propertyFor(args.siteUrl), requestBody }, { signal });
  return res.data;
}

const MAX_ROWS = 25000; // the most Search Console returns per request

/** Every row of a query, read page by page. */
export async function allSearchRows(args: Omit<SearchAnalyticsArgs, "rowLimit" | "startRow">, signal?: AbortSignal): Promise<AnalyticsRow[]> {
  const rows: AnalyticsRow[] = [];
  for (;;) {
    signal?.throwIfAborted();
    const page = (await runSearchAnalytics({ ...args, rowLimit: MAX_ROWS, startRow: rows.length }, signal)).rows ?? [];
    rows.push(...page);
    if (page.length < MAX_ROWS) return rows;
  }
}

export { round };
