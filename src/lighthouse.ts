/**
 * Reads what Google's PageSpeed Insights says about a page. The tool and the website share this file: keep both copies the same.
 * https://github.com/ajmalaksar25/searchlight/blob/main/src/lighthouse.ts
 */

/** The parts of Google's answer that are read here, without the full-page screenshot. Google refuses anything narrower. */
export const FIELDS = "loadingExperience(overall_category,metrics,origin_fallback),lighthouseResult(finalDisplayedUrl,runWarnings,runtimeError,categories,audits)";
export const CATEGORIES = ["PERFORMANCE", "ACCESSIBILITY", "BEST_PRACTICES", "SEO", "AGENTIC_BROWSING"];

export type Group = "speed" | "accessibility" | "bestPractices" | "seo" | "aiAgents";
const GROUPS: [Group, string][] = [["speed", "performance"], ["accessibility", "accessibility"], ["bestPractices", "best-practices"], ["seo", "seo"], ["aiAgents", "agentic-browsing"]];

/** Something that would make the page lighter or quicker. `ms` is Google's estimate of the time it saves, and `until` what comes that much sooner. */
export interface Improvement { id: string; title: string; fix: string; ms?: number; until?: "main" | "first" | "free"; bytes?: number; places: string[] }
export interface Failed { id: string; group: Group; title: string; fix: string; places: string[] }
export interface Speed {
  url?: string;
  /** Out of 100. A group that Google didn't measure is missing. */
  scores: Partial<Record<Group, number>>;
  /** From one visit on a test device, in milliseconds. `shift` has no unit. */
  times: { first?: number; main?: number; filled?: number; blocked?: number; shift?: number };
  weight?: { bytes: number; requests: number; kinds: { kind: string; bytes: number; requests: number }[]; heaviest: { url: string; bytes: number; unused?: number }[] };
  /** What three in four real Chrome visitors had or better in the last 28 days. `whole` when Google only knows the site as a whole. */
  people?: { verdict: string; whole: boolean; main?: number; input?: number; shift?: number };
  improve: Improvement[];
  /** What moved while the page loaded, the largest jump first. `cause` when Google found one. */
  moved: { shift: number; place: string; cause?: string }[];
  failed: Failed[];
  /** What Google mentions without taking points off. */
  unscored: { id: string; title: string; notes: string[] }[];
  warnings: string[];
}

interface Audit {
  title?: string; description?: string; score?: number | null; scoreDisplayMode?: string; numericValue?: number; metricSavings?: Record<string, number>;
  details?: { items?: unknown; nodes?: { name?: string; encodedBytes?: number; resourceBytes?: number; unusedBytes?: number }[]; overallSavingsMs?: number; overallSavingsBytes?: number; debugData?: { wastedBytes?: number } };
}
interface FieldMetric { percentile?: number; category?: string }
export interface PageSpeedAnswer {
  loadingExperience?: { overall_category?: string; origin_fallback?: boolean; metrics?: Record<string, FieldMetric | undefined> };
  lighthouseResult?: {
    finalDisplayedUrl?: string; runWarnings?: unknown[]; runtimeError?: { code?: string; message?: string };
    categories?: Record<string, { score?: number | null; auditRefs?: { id: string; weight?: number }[] } | undefined>;
    audits?: Record<string, Audit | undefined>;
  };
}

/** A score of 100 allows a jump of up to 0.1. From here on people can see it. */
export const VISIBLE_SHIFT = 0.02;
export const MOVES_FIX = "Give pictures, ads and embeds their width and height, so that their place is kept. If a large part of the page moved, look for something above it that comes or goes when the scripts start, such as a banner or a widget: keep its place free, or put it after the content.";

/** The common ones in plain words. The others keep Google's. */
const WORDS: Record<string, [title: string, fix: string]> = {
  "image-delivery-insight": ["Lighter pictures", "Make them no larger than they’re shown, and save them as WebP or AVIF if they aren’t yet."],
  "unused-javascript": ["Less unused code", "Load a script only on the pages and at the moment that need it, and remove add-ons you no longer use."],
  "unused-css-rules": ["Less unused styling", "Leave out the style rules this page doesn’t use."],
  "legacy-javascript-insight": ["Less code for old browsers", "Build the scripts for current browsers. Extra code for very old ones is sent to everybody."],
  "duplicated-javascript-insight": ["Code sent only once", "The same library arrives more than once. Keep one copy."],
  "render-blocking-insight": ["Fewer files before the first view", "Load what the first view doesn’t need later: scripts with defer, and styles after the page is drawn."],
  "cache-insight": ["Files kept for the next visit", "Let browsers keep files that don’t change for a year, so that returning visitors don’t download them again."],
  "document-latency-insight": ["A quicker answer from the server", "Cache the page close to visitors, send it compressed, and avoid redirects before it."],
  "server-response-time": ["A quicker answer from the server", "Cache the page close to visitors, or look for slow database requests."],
  "redirects": ["No detours before the page", "Link straight to the final address."],
  "total-byte-weight": ["A lighter page", "Start with the heaviest files."],
  "font-display-insight": ["Text that shows while its font loads", "Use font-display: swap."],
  "mainthread-work-breakdown": ["Less work for the phone", "Scripts keep the phone busy. Send less of them, or run them later."],
  "bootup-time": ["Less work for the phone", "Scripts keep the phone busy. Send less of them, or run them later."],
  "color-contrast": ["Text that’s hard to read", "The colour of some words is too close to the one behind them. Make one darker or lighter."],
  "image-alt": ["Pictures without alt text", "Describe each picture in its alt text, or mark it as decoration with an empty one."],
  "link-name": ["Links without words", "Give links that are only an icon or a picture a name that a screen reader can say."],
  "button-name": ["Buttons without words", "Give buttons that are only an icon a name that a screen reader can say."],
  "label": ["Form fields without a label", "Give every field a label that says what to fill in."],
  "link-in-text-block": ["Links that look like the text around them", "Underline them, so that they don’t depend on colour alone."],
  "landmark-one-main": ["No main part marked", "Put the page’s own content inside a <main> element."],
  "heading-order": ["Headings out of order", "Go down one level at a time, from h1 to h2 to h3."],
  "html-has-lang": ["No language given", "Say which language the page is in, for example <html lang=\"en\">."],
  "target-size": ["Links and buttons too close together", "Make them at least 24 pixels high and wide, or leave more space between them."],
  "meta-viewport": ["Zooming is switched off", "Remove user-scalable=no and maximum-scale from the viewport tag."],
  "meta-description": ["No description", "Add a meta description: one or two sentences about the page for the search results."],
  "document-title": ["No title", "Add a <title> that says what the page is about."],
  "crawlable-anchors": ["Links Google can’t follow", "Give links a real address in href, not a script."],
  "link-text": ["Links that only say “click here”", "Say where the link leads in its own words."],
  "is-crawlable": ["Google is told to stay away", "A noindex or robots.txt rule keeps this page out of Google. Remove it if the page should be found."],
  "errors-in-console": ["Errors in the browser", "Something on the page fails when it loads. The browser’s console shows what."],
  "is-on-https": ["Not everything comes over https", "Load every file over https."],
  "deprecations": ["Outdated browser features", "The page uses features that browsers will remove."],
  "cumulative-layout-shift": ["Content that jumps while the page loads", MOVES_FIX],
  "aria-roles": ["Roles that don’t exist", "A role attribute has a value that screen readers don’t know. Use a real one, or plain HTML."],
  "aria-allowed-attr": ["Labels that don’t fit their element", "Some aria- attributes aren’t allowed on the element they’re on. Remove them or use the right role."],
  "agent-accessibility-tree": ["Hard to use for AI agents", "Parts of the page have names or roles that a program can’t understand. Fixing them helps screen readers too."],
};
/** Google's own words, without links and code marks. */
const plain = (text = "") => text.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/`/g, "").replace(/\s*(Learn (more|how)\b[^.]*|[^.]*\blearn more\b[^.]*)\.?\s*$/i, "").trim();
const words = (id: string, audit: Audit) => WORDS[id] ? { title: WORDS[id][0], fix: WORDS[id][1] } : { title: plain(audit.title) || id, fix: plain(audit.description) };

type Item = { url?: unknown; node?: { snippet?: unknown }; source?: { url?: unknown }; sourceLocation?: { url?: unknown }; description?: unknown; value?: unknown; element?: unknown; issue?: unknown; severity?: unknown; directive?: unknown; items?: unknown; score?: unknown; cause?: unknown; subItems?: unknown };
const items = (audit?: Audit) => (Array.isArray(audit?.details?.items) ? audit.details.items.filter((item): item is Item => !!item && typeof item === "object") : []);
const text = (value: unknown, limit = 200) => (typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, limit) : "");
/** Where on the page, or in which file. This is text from the page itself. */
const places = (audit?: Audit, limit = 3): string[] => [...new Set(items(audit)
  .flatMap((item) => (item.value && typeof item.value === "object" ? items({ details: item.value as Audit["details"] }) : [item]))
  .map((item) => text(item.url) || text(item.node?.snippet) || text(item.source?.url) || text(item.sourceLocation?.url) || text(item.element)).filter(Boolean))].slice(0, limit);

const UNSCORED = ["csp-xss", "has-hsts", "clickjacking-mitigation", "origin-isolation", "trusted-types-xss", "long-tasks", "non-composited-animations"];
const KINDS: Record<string, string> = { image: "pictures", script: "scripts", font: "fonts", stylesheet: "styles", document: "the page itself", media: "video and sound", other: "other", "third-party": "" };
const number = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : undefined);
const round = (value: unknown) => { const n = number(value); return n === undefined ? undefined : Math.round(n); };

export function readSpeed({ loadingExperience: field, lighthouseResult: result }: PageSpeedAnswer): Speed {
  const audits = result?.audits ?? {}, scores: Speed["scores"] = {}, failed: Failed[] = [], seen = new Set<string>();
  for (const [group, key] of GROUPS) {
    const category = result?.categories?.[key], score = number(category?.score);
    if (score === undefined) continue;
    scores[group] = Math.round(score * 100);
    if (group !== "speed") for (const ref of category?.auditRefs ?? []) {
      const id = ref?.id, audit = audits[id];
      if (!audit || !ref.weight || number(audit.score) === undefined || audit.score! >= 0.9 || seen.has(id)) continue;
      seen.add(id);
      failed.push({ id, group, ...words(id, audit), places: places(audit) });
    }
  }

  const improve: Improvement[] = [];
  for (const [id, audit] of Object.entries(audits)) {
    if (!audit || (number(audit.score) ?? 0) >= 0.9 || seen.has(id)) continue;
    const { details, metricSavings: saves } = audit;
    const times = [["main", Math.max(details?.overallSavingsMs ?? 0, saves?.LCP ?? 0)], ["first", saves?.FCP ?? 0], ["free", saves?.TBT ?? 0]] as const;
    const [until, ms] = times.map(([what, time]) => [what, Math.round(time)] as const).find(([, time]) => time >= 50) ?? [undefined, 0], bytes = Math.round(details?.overallSavingsBytes ?? details?.debugData?.wastedBytes ?? 0);
    if (ms >= 50 || bytes >= 10_240 || id === "total-byte-weight") improve.push({ id, ...words(id, audit), ...(ms && { ms, until }), ...(bytes >= 1024 && { bytes }), places: places(audit) });
  }
  const main = (one: Improvement) => (one.until === "main" ? one.ms! : 0);
  improve.sort((a, b) => main(b) - main(a) || (b.ms ?? 0) - (a.ms ?? 0) || (b.bytes ?? 0) - (a.bytes ?? 0));

  const sizes = (items(audits["resource-summary"]) as { resourceType?: string; transferSize?: number; requestCount?: number }[]).map((item) => ({ type: item.resourceType ?? "", bytes: item.transferSize ?? 0, requests: item.requestCount ?? 0 }));
  const total = sizes.find((size) => size.type === "total"), scripts = audits["script-treemap-data"]?.details?.nodes ?? [];
  const value = (id: string) => round(audits[id]?.numericValue), people = (id: string) => number(field?.metrics?.[id]?.percentile), shifted = people("CUMULATIVE_LAYOUT_SHIFT_SCORE"), shift = number(audits["cumulative-layout-shift"]?.numericValue);
  return {
    url: result?.finalDisplayedUrl, scores,
    times: { first: value("first-contentful-paint"), main: value("largest-contentful-paint"), filled: value("speed-index"), blocked: value("total-blocking-time"), shift: shift === undefined ? undefined : Math.round(shift * 1000) / 1000 },
    weight: total && {
      bytes: total.bytes, requests: total.requests,
      kinds: sizes.filter((size) => size.bytes && KINDS[size.type]).map(({ type, bytes, requests }) => ({ kind: KINDS[type], bytes, requests })).sort((a, b) => b.bytes - a.bytes),
      heaviest: (items(audits["network-requests"]) as { url?: string; transferSize?: number }[]).map((file) => ({ url: text(file.url, 300), bytes: file.transferSize ?? 0 })).filter((file) => file.url && file.bytes)
        .sort((a, b) => b.bytes - a.bytes).slice(0, 5).map((file) => {
          const script = scripts.find((one) => one?.name === file.url);
          return { ...file, ...(script?.unusedBytes && script.resourceBytes && { unused: Math.round((script.unusedBytes / script.resourceBytes) * 100) / 100 }) };
        }),
    },
    people: field?.overall_category && field.metrics && Object.keys(field.metrics).length ? {
      verdict: field.overall_category, whole: !!field.origin_fallback, main: people("LARGEST_CONTENTFUL_PAINT_MS"), input: people("INTERACTION_TO_NEXT_PAINT"), shift: shifted === undefined ? undefined : shifted / 100,
    } : undefined,
    improve, failed,
    moved: items(audits["layout-shifts"]).map((item) => {
      const cause = items({ details: item.subItems as Audit["details"] }).map((one) => plain(text(one.cause))).find(Boolean);
      return { shift: Math.round((number(item.score) ?? 0) * 1000) / 1000, place: text(item.node?.snippet), ...(cause && { cause }) };
    }).filter((one) => one.place && one.shift >= 0.01).sort((a, b) => b.shift - a.shift).slice(0, 3),
    unscored: UNSCORED.flatMap((id) => {
      const notes = items(audits[id]).map((item) => plain(text(item.description)) || text(item.url) || text(item.node?.snippet)).filter(Boolean);
      return notes.length ? [{ id, title: plain(audits[id]!.title), notes: [...new Set(notes)].slice(0, 5) }] : [];
    }),
    warnings: (result?.runWarnings ?? []).map((warning) => plain(text(warning, 300))).filter(Boolean),
  };
}

/** "842 KB" or "3.1 MB", counted the way file managers do. */
export const size = (bytes: number) => (bytes < 999_500 ? `${Math.max(1, Math.round(bytes / 1000)).toLocaleString("en")} KB` : `${(bytes / 1_000_000).toFixed(1)} MB`);
/** "1.1 seconds" */
export const seconds = (ms: number) => { const s = Number((ms / 1000).toFixed(1)); return `${s} ${s === 1 ? "second" : "seconds"}`; };
const UNTIL = { main: "", first: " until something shows", free: " of waiting for scripts" };
/** What one improvement would save, in Google's estimate. Time is time until the main part shows, unless it says otherwise. */
export const saving = ({ ms, until = "main", bytes }: Pick<Improvement, "ms" | "until" | "bytes">) => [ms && seconds(ms) + UNTIL[until], bytes && size(bytes)].filter(Boolean).join(" and ");
