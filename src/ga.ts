import { oneHost, siteDomainName } from "./util/web.js";
import type { analyticsadmin_v1beta } from "@googleapis/analyticsadmin";
import type { analyticsdata_v1beta } from "@googleapis/analyticsdata";
import { getAuthClient, usesSharedClient, OWN_CLIENT_FOR_ANALYTICS } from "./auth.js";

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
    if (usesSharedClient()) return OWN_CLIENT_FOR_ANALYTICS;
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
  // Each takes about a second, and an agency can have a hundred: one by one would outlast the 60 seconds a client waits.
  const queue = [...out];
  const next = async (): Promise<void> => {
    const p = queue.shift();
    if (!p) return;
    try {
      const streams = await admin.properties.dataStreams.list({ parent: `properties/${p.propertyId}` }, { retry: true });
      for (const s of streams.data.dataStreams ?? []) {
        const uri = s.webStreamData?.defaultUri;
        if (uri) p.urls.push(uri);
      }
    } catch {
      /* stream listing optional */
    }
    return next();
  };
  await Promise.all(Array.from({ length: 10 }, next));
  return out;
}

/** Bare host for matching: strip scheme, path, and a leading www. */
function hostOf(siteUrl: string): string {
  const domain = siteDomainName(siteUrl);
  if (domain) return domain.replace(/^www\./, "");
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

const pathOf = (url: string) => (URL.canParse(url) ? new URL(url).pathname.replace(/\/+$/, "") : "");

/** Whether a stream's address is that folder or one around it. One for /shop/ says nothing about the rest of a site. */
const holds = (streamUrl: string, folder: string) => `${folder}/`.startsWith(`${pathOf(streamUrl)}/`);

/** The stream that belongs to a site by its address (www or not): of its own folder, or else of the folder around it. */
export function streamFor(streams: MeasurementStream[], siteUrl: string): MeasurementStream | undefined {
  const onHost = streams.filter((s) => URL.canParse(s.defaultUri) && hostOf(s.defaultUri) === hostOf(siteUrl));
  const folder = siteDomainName(siteUrl) ? "" : pathOf(siteUrl);
  return onHost.filter((s) => holds(s.defaultUri, folder)).sort((a, b) => pathOf(b.defaultUri).length - pathOf(a.defaultUri).length)[0];
}

/** Whether a property measures a site. A domain takes in its subdomains; one host does not. */
export function measures(property: GaProperty, siteUrl: string): boolean {
  const host = hostOf(siteUrl);
  const folder = siteDomainName(siteUrl) ? "" : pathOf(siteUrl);
  return property.urls.some((u) => (hostOf(u) === host && holds(u, folder)) || (!oneHost(siteUrl) && hostOf(u).endsWith("." + host)));
}

/**
 * The GA4 property of a site, by the address of its web streams (www or not). One host can hold several clients
 * (example.com/a/ and example.com/b/), so a property is only picked when it is the one that fits: `property` is null
 * when none does, and also when several do, with those in `candidates` to ask about.
 */
export async function matchProperty(siteUrl: string): Promise<{ property: GaProperty | null; candidates: GaProperty[] }> {
  const host = hostOf(siteUrl);
  const path = siteDomainName(siteUrl) ? "" : pathOf(siteUrl);
  const onHost = (await listProperties())
    .map((p) => ({ p, paths: p.urls.filter((u) => URL.canParse(u) && hostOf(u) === host).map(pathOf) }))
    .filter((m) => m.paths.length);
  const exact = onHost.filter((m) => m.paths.includes(path));
  // One of a folder misses the rest of the site, and one of the whole site counts the other folders too: ask.
  if (exact.length === 1) return { property: exact[0].p, candidates: [] };
  return { property: null, candidates: (exact.length ? exact : onHost).map((m) => m.p) };
}

/** Why no property was picked, in words that say what to do. */
export function noProperty(candidates: GaProperty[]): string {
  return candidates.length
    ? `It is not clear which Google Analytics property belongs to this site: ${candidates.map((p) => `"${p.displayName}" (${p.propertyId})`).join(", ")}. Ask, then save its number as gaPropertyId with client_profile.`
    : "No Google Analytics property matches this site.";
}

export interface GaReportRow {
  [key: string]: string | number;
}

/**
 * Session sources of AI assistants, as GA4 records them: a whole host name, or a utm_source such as "perplexity". Whole
 * names only, so that a newsletter called "github-copilot-news" is not counted.
 */
export const AI_ASSISTANTS =
  "^(([a-z0-9-]+\\.)*(chatgpt\\.com|chat\\.openai\\.com|perplexity\\.ai|claude\\.ai|gemini\\.google\\.com|bard\\.google\\.com|" +
  "copilot\\.microsoft\\.com|copilot\\.cloud\\.microsoft|copilot\\.com|meta\\.ai|grok\\.com|deepseek\\.com|mistral\\.ai)|" +
  "chatgpt|openai|perplexity|claude|gemini|copilot|grok|deepseek|mistral)$";

/** Run a GA4 report and flatten rows to plain objects keyed by dimension/metric name. */
export async function runReport(
  propertyId: string,
  opts: { days?: number; range?: { startDate: string; endDate: string }; dimensions?: string[]; metrics: string[]; limit?: number; orderByMetricDesc?: string; sourceMatches?: string; host?: string | null }
): Promise<{
  rows: GaReportRow[];
  totals: GaReportRow;
  /** Google Analytics left out small numbers to protect visitors, so a count can be too low and an empty answer is not a zero. */
  heldBack?: true;
}> {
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
  const filters: analyticsdata_v1beta.Schema$FilterExpression[] = [];
  if (opts.sourceMatches) filters.push({ filter: { fieldName: "sessionSource", stringFilter: { matchType: "PARTIAL_REGEXP", value: opts.sourceMatches } } });
  // One property often counts several subdomains.
  if (opts.host) filters.push({ filter: { fieldName: "hostName", inListFilter: { values: [opts.host, "www." + opts.host] } } });
  if (filters.length) body.dimensionFilter = filters.length === 1 ? filters[0] : { andGroup: { expressions: filters } };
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
  const meta = res.data.metadata;
  return { rows, totals, ...((meta?.subjectToThresholding || (!rows.length && meta?.emptyReason)) && { heldBack: true as const }) };
}
