import type { analyticsadmin_v1beta } from "@googleapis/analyticsadmin";
import type { analyticsdata_v1beta } from "@googleapis/analyticsdata";
import { getAuthClient } from "./auth.js";

/**
 * Google Analytics 4 access — the analytics half of "one login, full analytics".
 * Uses the analytics.readonly scope on the same OAuth client as Search Console.
 * Data API (reporting) + Admin API (discover which GA4 properties the user owns).
 * See SPEC §22.2.
 */
export async function gaData(): Promise<analyticsdata_v1beta.Analyticsdata> {
  const auth = await getAuthClient();
  const { analyticsdata } = await import("@googleapis/analyticsdata");
  return analyticsdata({ version: "v1beta", auth });
}

export async function gaAdmin(): Promise<analyticsadmin_v1beta.Analyticsadmin> {
  const auth = await getAuthClient();
  const { analyticsadmin } = await import("@googleapis/analyticsadmin");
  return analyticsadmin({ version: "v1beta", auth });
}

/** Turn an Analytics API error into a friendly message (commonly: scope not granted). */
export function gaErrorMessage(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  if (/PERMISSION_DENIED|insufficient|forbidden|403|invalid_scope|ACCESS_TOKEN_SCOPE_INSUFFICIENT/i.test(msg)) {
    return (
      "Analytics access isn't granted yet. Enable the 'analytics.readonly' scope on your Google OAuth " +
      "consent screen, then run `searchlight login` again (or the auth_login tool)."
    );
  }
  return msg;
}

export interface GaProperty {
  propertyId: string;
  displayName: string;
  account: string;
  urls: string[];
}

/** List GA4 properties the signed-in user can access, with their website URLs. */
export async function listProperties(): Promise<GaProperty[]> {
  const admin = await gaAdmin();
  const res = await admin.accountSummaries.list({ pageSize: 200 });
  const out: GaProperty[] = [];
  for (const acc of res.data.accountSummaries ?? []) {
    for (const p of acc.propertySummaries ?? []) {
      out.push({
        propertyId: (p.property ?? "").replace("properties/", ""),
        displayName: p.displayName ?? "",
        account: acc.displayName ?? "",
        urls: [],
      });
    }
  }
  for (const p of out) {
    try {
      const streams = await admin.properties.dataStreams.list({ parent: `properties/${p.propertyId}` });
      for (const s of streams.data.dataStreams ?? []) {
        const uri = s.webStreamData?.defaultUri;
        if (uri) p.urls.push(uri);
      }
    } catch {
      /* stream listing optional */
    }
  }
  return out;
}

/** Bare host for matching: strip scheme, path, and a leading www. */
function hostOf(siteUrl: string): string {
  if (siteUrl.startsWith("sc-domain:")) return siteUrl.slice("sc-domain:".length).replace(/^www\./, "");
  try {
    return new URL(siteUrl).host.replace(/^www\./, "");
  } catch {
    return siteUrl.replace(/^www\./, "");
  }
}

export interface MeasurementStream {
  streamId: string;
  displayName: string;
  measurementId: string; // G-XXXXXXX
  defaultUri: string;
}

/** Web data-stream Measurement IDs (G-XXXX) for an existing GA4 property. */
export async function listMeasurementIds(propertyId: string): Promise<MeasurementStream[]> {
  const admin = await gaAdmin();
  const res = await admin.properties.dataStreams.list({ parent: `properties/${propertyId}` });
  const out: MeasurementStream[] = [];
  for (const s of res.data.dataStreams ?? []) {
    const mid = s.webStreamData?.measurementId;
    if (!mid) continue; // only web streams carry a Measurement ID
    out.push({
      streamId: (s.name ?? "").split("/").pop() ?? "",
      displayName: s.displayName ?? "",
      measurementId: mid,
      defaultUri: s.webStreamData?.defaultUri ?? "",
    });
  }
  return out;
}

/** Find the GA4 property whose web stream URL matches a site (host-wise, www-insensitive). */
export async function resolvePropertyForSite(siteUrl: string): Promise<GaProperty | null> {
  const host = hostOf(siteUrl);
  const props = await listProperties();
  const match = props.find((p) =>
    p.urls.some((u) => {
      try {
        return new URL(u).host.replace(/^www\./, "") === host;
      } catch {
        return false;
      }
    })
  );
  return match ?? null;
}

export interface GaReportRow {
  [key: string]: string | number;
}

/** Session sources of AI assistants, as GA4 records them (a host name, or a utm_source such as "chatgpt.com"). */
export const AI_ASSISTANTS =
  "(chatgpt|openai|perplexity|claude\\.ai|gemini\\.google|bard\\.google|copilot|meta\\.ai|grok|deepseek|mistral\\.ai)";

/** Run a GA4 report and flatten rows to plain objects keyed by dimension/metric name. */
export async function runReport(
  propertyId: string,
  opts: { days?: number; range?: { startDate: string; endDate: string }; dimensions?: string[]; metrics: string[]; limit?: number; orderByMetricDesc?: string; sourceMatches?: string }
): Promise<{ rows: GaReportRow[]; totals: GaReportRow }> {
  const data = await gaData();
  const dims = opts.dimensions ?? [];
  const days = opts.days ?? 28;
  const body: analyticsdata_v1beta.Schema$RunReportRequest = {
    // Relative dates are resolved in the property's own time zone; `today` counts as one of the days.
    dateRanges: [opts.range ?? { startDate: days > 1 ? `${days - 1}daysAgo` : "today", endDate: "today" }],
    dimensions: dims.map((name) => ({ name })),
    metrics: opts.metrics.map((name) => ({ name })),
    limit: String(opts.limit ?? 100),
    metricAggregations: ["TOTAL"],
  };
  if (opts.sourceMatches) {
    body.dimensionFilter = {
      filter: { fieldName: "sessionSource", stringFilter: { matchType: "PARTIAL_REGEXP", value: opts.sourceMatches } },
    };
  }
  if (opts.orderByMetricDesc) {
    body.orderBys = [{ metric: { metricName: opts.orderByMetricDesc }, desc: true }];
  }
  const res = await data.properties.runReport({ property: `properties/${propertyId}`, requestBody: body });
  const dimHeaders = (res.data.dimensionHeaders ?? []).map((h) => h.name ?? "");
  const metHeaders = (res.data.metricHeaders ?? []).map((h) => h.name ?? "");
  const flatten = (dimVals: { value?: string | null }[] = [], metVals: { value?: string | null }[] = []) => {
    const o: GaReportRow = {};
    dimHeaders.forEach((h, i) => (o[h] = dimVals[i]?.value ?? ""));
    metHeaders.forEach((h, i) => (o[h] = Number(metVals[i]?.value ?? 0)));
    return o;
  };
  const rows = (res.data.rows ?? []).map((r) => flatten(r.dimensionValues ?? [], r.metricValues ?? []));
  const totalsRow = res.data.totals?.[0];
  const totals = totalsRow ? flatten([], totalsRow.metricValues ?? []) : {};
  return { rows, totals };
}
