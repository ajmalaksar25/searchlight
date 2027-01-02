import { createRequire } from "node:module";
import type { CheerioAPI, CheerioOptions } from "cheerio";
import type { Severity, Finding } from "./diagnose.js";
import { FETCH_TIMEOUT_MS, modificationDay, normKey, PAGE_LIMIT, readText } from "./util/web.js";
import { checkSchemaDates, DATES_FIX, DATES_WHY, type SchemaDate } from "./schemadates.js";
import { detectPlatform, editsInMenus, stepsFor } from "./platforms.js";

const require = createRequire(import.meta.url);

/**
 * On-page audit: fetch a live URL and report fixable issues in the same
 * plain-English "why + what to do" shape as diagnose_site. Covers the on-page,
 * content, social-preview, structured-data, and analytics-tag layers of a
 * professional audit. Generic checks — nothing hardcoded per site. See SPEC §9.
 *
 * The HTML parsing lives in analyzeHtml() so the site crawler (crawl.ts) and the
 * single-page auditor share ONE analyzer. auditPage() adds the fetch + the
 * plain-English findings on top of those signals.
 */
export interface AuditResult {
  url: string;
  finalUrl: string;
  status: number;
  fetchedAt: string;
  score: number | null; // null when the text could not be read
  grade: string | null;
  summary: {
    title: string | null;
    titleLength: number;
    metaDescription: string | null;
    metaDescriptionLength: number;
    canonical: string | null;
    noindex: boolean;
    indexable: boolean;
    h1Count: number;
    wordCount: number;
    framework: string | null;
    platform: string | null;
    analytics: { ga4: string | null; gtm: string | null; universal: string | null };
    jsonLdTypes: string[];
    imagesMissingAlt: number;
    imagesTotal: number;
    internalLinks: number;
    externalLinks: number;
  };
  openGraph: Record<string, string | null>;
  twitter: Record<string, string | null>;
  findings: Finding[];
  /** Only when asked for. */
  text?: PageText;
}

function detectAnalytics(html: string): { ga4: string | null; gtm: string | null; universal: string | null } {
  const ga4 = html.match(/gtag\/js\?id=(G-[A-Z0-9]+)/i)?.[1] ?? html.match(/['"](G-[A-Z0-9]{6,})['"]/)?.[1] ?? null;
  const gtm = html.match(/GTM-[A-Z0-9]+/i)?.[0] ?? null;
  const universal = html.match(/['"](UA-\d{4,}-\d+)['"]/)?.[1] ?? null;
  return { ga4, gtm, universal };
}

function detectFramework(html: string, $: CheerioAPI): string | null {
  if (html.includes("__NEXT_DATA__") || html.includes("/_next/")) return "Next.js";
  if (html.includes("__NUXT__")) return "Nuxt";
  if (/<astro-island|data-astro-/i.test(html)) return "Astro";
  if (html.includes("data-sveltekit")) return "SvelteKit";
  const gen = $('meta[name="generator"]').attr("content");
  if (gen) return gen;
  return null;
}

// Minimal required-property checks for the common rich-result types. Missing any
// of these means the type won't qualify for its rich result in Google.
const SCHEMA_REQUIRED: Record<string, string[]> = {
  Product: ["name"],
  Recipe: ["name", "image"],
  Event: ["name", "startDate", "location"],
  JobPosting: ["title", "datePosted", "description", "hiringOrganization"],
  BreadcrumbList: ["itemListElement"],
  LocalBusiness: ["name", "address"],
  VideoObject: ["name", "thumbnailUrl", "uploadDate"],
  ProfilePage: ["mainEntity"],
  DiscussionForumPosting: ["author", "datePublished"],
  QAPage: ["mainEntity"],
};

/** The time a date stands for, if it's a day that exists: 2020-02-31 and "some day" are no dates. */
function timeOf(date: string): number | undefined {
  const [day, name, year] = /^(?:[a-z]+, *)?(\d{1,2})[ -]([a-z]{3})[a-z]*[ -](\d{2,4})\b/i.exec(date)?.slice(1) ?? [];
  const iso = /^\d{4}-\d\d-\d\d/.exec(date)?.[0];
  const real = iso ? new Date(iso + "T00:00:00Z").toJSON()?.startsWith(iso) : day && new Date(`${day} ${name} ${year} UTC`).getUTCDate() === Number(day);
  return real ? Date.parse(date) : undefined;
}

/** Whether a robots meta/header value sets a directive. `none` means noindex + nofollow, and a page past its `unavailable_after` is out too. */
export function hasRobotsDirective(value: string, directive: "noindex" | "nofollow"): boolean {
  if (new RegExp(`(^|[\\s,;])${directive}(?=[\\s,;]|$)|(^|,)\\s*none\\s*(?=,|$)`, "i").test(value)) return true;
  // "Fri, 25 Jun 2010 15:00:00 GMT" has a comma of its own. Of several dates, one in the past is enough.
  const ends = [...value.matchAll(/(?:^|[\s,;])unavailable_after\s*:\s*([^,]+(?:,\s*\d[^,]*)?)/gi)];
  return directive === "noindex" && ends.some(([, end]) => (timeOf(end.trim()) ?? Infinity) < Date.now());
}

/** The part of an X-Robots-Tag header Google obeys: a rule after another crawler's name ("bingbot: noindex") is not for Google. */
export function rulesForGoogle(header: string | null): string | null {
  let ours = true;
  const kept: string[] = [];
  for (const part of (header ?? "").split(",")) {
    const name = /^\s*([\w-]+)\s*:/.exec(part)?.[1].toLowerCase();
    const forBot = name && !/^(max-|unavailable_after$)/.test(name);
    if (forBot) ours = name === "googlebot";
    if (ours) kept.push((forBot ? part.slice(part.indexOf(":") + 1) : part).trim());
  }
  return kept.filter(Boolean).join(", ") || null;
}

/** `nosnippet` or `max-snippet:0`: Google then shows no text, and may not use the page in AI Overviews or AI Mode. */
export function hidesFromAi(p: { metaRobots: string | null; xRobotsTag: string | null }): boolean {
  return [p.metaRobots, p.xRobotsTag].some((v) => /\bnosnippet\b|\bmax-snippet\s*:\s*0(?!\d)/i.test(v ?? ""));
}

/** Parsed on-page signals shared by auditPage and the site crawler. */
export interface PageSignals {
  title: string | null;
  modified?: { date: string; source: string };
  titleLength: number;
  metaDescription: string | null;
  metaDescriptionLength: number;
  canonical: string | null;
  metaRobots: string | null;
  xRobotsTag: string | null;
  noindex: boolean; // meta robots OR X-Robots-Tag
  nofollow: boolean;
  indexable: boolean; // 200 + not noindex + not robots-disallowed
  h1Count: number;
  hasViewport: boolean;
  htmlLang: string | null;
  framework: string | null;
  platform: string | null; // the website builder, e.g. Wix
  analytics: { ga4: string | null; gtm: string | null; universal: string | null };
  consentHint: boolean; // a consent banner / CMP was detected in the HTML
  openGraph: Record<string, string | null>;
  twitter: Record<string, string | null>;
  jsonLdTypes: string[];
  schemaInvalid: number; // count of JSON-LD blocks that failed to parse
  schemaIssues: string[]; // e.g. 'Product is missing "name"'
  schemaDates: SchemaDate[];
  hreflang: { lang: string; href: string }[];
  imagesTotal: number;
  imagesMissingAlt: number;
  imagesNoAlt: string[]; // src of each image with no alt attribute at all (alt="" marks it decorative)
  imageUrls: string[]; // absolute, of images every visitor downloads as they are (no srcset to pick a smaller one from)
  links: string[]; // ALL unique, fragment-stripped, absolute http(s) links (for the crawler's own boundary)
  internalLinks: string[]; // subset of links that are same-HOST as this page (auditor's notion of internal)
  externalLinkCount: number;
  wordCount: number;
  scriptOnly: boolean; // scripts, but hardly any text
}

export const UNREADABLE_WHY = "The page loads, but its tags are nested so deep that we can't take it apart, so nothing else on it was checked. Browsers stop at 512 levels.";
export const SCRIPT_ONLY_WHY = "The HTML we received has scripts but almost no text, so its headings, text and links were not checked. Google runs JavaScript, sometimes later. Not every other crawler does. Some website builders send Google a complete page and everyone else this one.";
export const SCRIPT_ONLY_FIX = "See what Google gets: in Search Console, paste the address into URL Inspection, click Test live URL, then View tested page. If your text is missing there, send it in the HTML with server-side rendering or prerendering, or ask your website builder how to turn that on.";
export const UNREADABLE_FIX = "Look for a template that opens the same tag again and again without closing it.";
export const OVER_LIMIT_WHY = "Google reads only the first 2 MB of a page's HTML. Text, links and structured data after that point do not count.";
export const OVER_LIMIT_FIX = "Move large blocks of inline data, styles and pictures out of the HTML into files of their own, or split the page.";

const MAX_NESTING = 2000; // Chrome itself stops at 512

/** Chinese, Japanese and Thai don't put spaces between words. Two characters make about one. */
function countWords(text: string): number {
  const joined = /[\u3040-\u30ff\u3400-\u9fff\u0e00-\u0e7f]/g;
  return (text.replace(joined, " ").match(/\S+/g)?.length ?? 0) + Math.ceil((text.match(joined)?.length ?? 0) / 2);
}

/** Parse a page, or throw when its tags are nested so deep that reading it would take minutes or overflow the stack. */
function parsePage(html: string): CheerioAPI {
  const { load } = require("cheerio") as typeof import("cheerio"); // loaded with the first page, not at start
  const { adapter } = require("parse5-htmlparser2-tree-adapter") as typeof import("parse5-htmlparser2-tree-adapter");
  let depth = 0;
  const treeAdapter: typeof adapter = {
    ...adapter,
    onItemPush: () => {
      if (++depth > MAX_NESTING) throw new Error(`The page has more than ${MAX_NESTING} tags nested inside each other`);
    },
    onItemPop: () => void depth--,
  };
  return load(html, { treeAdapter } as CheerioOptions);
}

/**
 * Parse a fetched HTML document into the shared signal set. `opts.status`,
 * `opts.xRobotsTag`, and `opts.robotsDisallowed` let the caller fuse the final
 * indexability verdict (the crawler knows robots.txt; auditPage does not).
 */
export function analyzeHtml(
  html: string,
  opts: { url: string; status?: number; xRobotsTag?: string | null; robotsDisallowed?: boolean }
): PageSignals {
  const $ = parsePage(html);
  const analytics = detectAnalytics(html);
  const framework = detectFramework(html, $);
  const platform = detectPlatform(html, opts.url);
  // A consent banner / CMP means analytics may be consent-gated (loads only after
  // the user accepts), so a static-HTML "no tag" reading can be a false negative.
  const consentHint =
    /cookiebot|onetrust|cookieyes|termly|iubenda|osano|usercentrics|klaro|cookieconsent|cookie-consent|__tcfapi|gtag\(['"]consent|clarity\.ms|consentmanager/i.test(html);

  const title = ($("title").first().text() || "").trim() || null;
  const metaDescription = $('meta[name="description"]').attr("content")?.trim() || null;
  const canonical = $('link[rel="canonical"]').attr("href")?.trim() || null;
  const metaRobots =
    $('meta[name="robots" i], meta[name="googlebot" i]')
      .map((_, el) => $(el).attr("content")?.toLowerCase().trim())
      .get()
      .join(", ") || null;
  const xr = (opts.xRobotsTag || "").toLowerCase();
  const noindex = hasRobotsDirective(metaRobots ?? "", "noindex") || hasRobotsDirective(xr, "noindex");
  const nofollow = hasRobotsDirective(metaRobots ?? "", "nofollow") || hasRobotsDirective(xr, "nofollow");
  const indexable = (opts.status ?? 200) === 200 && !noindex && !opts.robotsDisallowed;

  const h1Count = $("h1").length;
  const hasViewport = $('meta[name="viewport"]').length > 0;
  const htmlLang = $("html").attr("lang") || null;

  const og = (k: string) => $(`meta[property="og:${k}"], meta[name="og:${k}"]`).attr("content")?.trim() || null;
  const openGraph = { title: og("title"), description: og("description"), image: og("image") ?? og("image:url"), url: og("url"), type: og("type") };
  const tw = (k: string) => $(`meta[name="twitter:${k}"], meta[property="twitter:${k}"]`).attr("content")?.trim() || null;
  const twitter = { card: tw("card"), title: tw("title"), image: tw("image") };

  const jsonLdTypes: string[] = [];
  const modified = new Map<string, string>();
  const own = (selector: string) => $(selector).filter((_, el) => belongsToPage(el)).attr("content");
  let published = modificationDay($('meta[property="article:published_time" i]').attr("content") ?? own('meta[itemprop="datePublished" i]'));
  const today = new Date().toISOString().slice(0, 10);
  const remember = (value: unknown, source: string) => {
    const date = modificationDay(value);
    if (date && date <= today && !modified.has(date)) modified.set(date, source);
  };
  const schemaIssues: string[] = [];
  const schemaDates: SchemaDate[] = [];
  let schemaInvalid = 0;
  $('script[type="application/ld+json"]').each((_, el) => {
    let data: unknown;
    try {
      data = JSON.parse($(el).contents().text());
    } catch {
      schemaInvalid++; // broken JSON-LD is silently dropped by Google
      return;
    }
    checkSchemaDates(data, schemaDates);
    const arr = Array.isArray(data) ? data : (data as Record<string, unknown> | null)?.["@graph"] ?? [data];
    for (const node of (Array.isArray(arr) ? arr : [arr]) as Record<string, unknown>[]) {
      if (!node || typeof node !== "object") continue;
      const t = node["@type"];
      const types = [...new Set(Array.isArray(t) ? (t as string[]) : t ? [t as string] : [])];
      for (const ty of types) jsonLdTypes.push(ty);
      const mains = [node.mainEntityOfPage].flat() as ({ "@id"?: string; url?: string } | string | undefined)[];
      const addresses = [node.url, node["@id"], ...mains.map((m) => typeof m === "string" ? m : m?.["@id"] ?? m?.url)];
      const elsewhere = addresses.some((u) => typeof u === "string" && normKey(u, opts.url) !== normKey(opts.url));
      if (!elsewhere && belongsToPage(el) && (!types.length || types.some((ty) => /(Article|Posting|Page|Product|Recipe|HowTo)$/i.test(ty)))) {
        published ??= modificationDay(node.datePublished);
        remember(node.dateModified, "dateModified");
      }
      for (const ty of types) {
        for (const prop of Object.hasOwn(SCHEMA_REQUIRED, ty) ? SCHEMA_REQUIRED[ty] : []) {
          if (!(prop in node)) schemaIssues.push(`${ty} is missing "${prop}"`);
        }
        const person = ty === "ProfilePage" ? node.mainEntity as Record<string, unknown> | undefined : undefined;
        if (person && typeof person === "object" && !person.name && !person.alternateName && !person["@id"]) schemaIssues.push('ProfilePage is missing the "name" in "mainEntity"');
      }
    }
  });

  $('meta[property="article:modified_time" i], meta[name="article:modified_time" i]').each((_, el) => remember($(el).attr("content"), "article:modified_time"));
  remember(own('meta[itemprop="dateModified" i]'), "dateModified");
  if (!modified.size) $("time").slice(0, 32).each((_, el) => {
    const time = $(el);
    const text = edgeText(el).trim();
    if (text.length > 128) return;
    const prop = time.attr("itemprop")?.toLowerCase();
    const label = el.previousSibling ? edgeText(el.previousSibling, true).slice(-40) : "";
    const inline = text.match(/^(?:last\s+)?(?:updated|modified|revised)\b(?:\s+on)?[\s:]*(.*)$/i);
    const labelled = text && (inline || time.hasClass("updated") || /\b(updated|modified|revised)\b(?:\s+on)?[\s:]*$/i.test(label));
    if (!labelled && prop !== "datemodified" && prop !== "datepublished") return;
    if (!belongsToPage(el)) return;
    const value = time.attr("datetime") ?? inline?.[1] ?? text;
    if (prop === "datepublished") published ??= modificationDay(value);
    else remember(value, prop === "datemodified" ? "dateModified" : "time");
  });
  if (published) for (const d of modified.keys()) if (d < published) modified.delete(d);
  const [date] = modified.keys();

  let base = opts.url;
  try {
    base = new URL($("base[href]").attr("href") ?? "", opts.url).href;
  } catch {
    /* unparseable <base>: browsers ignore it too */
  }

  const hreflang: { lang: string; href: string }[] = [];
  $('link[rel="alternate"][hreflang]').each((_, el) => {
    const lang = $(el).attr("hreflang");
    const href = $(el).attr("href");
    if (!lang || !href) return;
    try {
      hreflang.push({ lang, href: new URL(href, base).href });
    } catch {
      /* unparseable hreflang href */
    }
  });

  const imagesTotal = $("img").length;
  const imagesMissingAlt = $("img:not([alt])").length; // alt="" says that a picture is decoration

  const imagesNoAlt = $("img:not([alt])")
    .map((_, el) => $(el).attr("src") || $(el).attr("data-src") || "")
    .get()
    .map((src) => (src.startsWith("data:") ? `${src.slice(0, 40)}…` : src)); // an inline image would be pages of base64

  const imageUrls = new Set<string>();
  $('img[src]:not([srcset]), link[rel="preload"][as="image"][href]:not([imagesrcset])').each((_, el) => {
    const src = $(el).attr("src") ?? $(el).attr("href")!;
    if (!$(el).closest("picture, noscript").length && URL.canParse(src, base)) imageUrls.add(new URL(src, base).href);
  });

  const host = safeHost(opts.url);
  const allLinks = new Set<string>();
  $("a[href]").each((_, el) => {
    const href = $(el).attr("href") || "";
    if (href.startsWith("#") || href.startsWith("mailto:") || href.startsWith("tel:") || href.startsWith("javascript:")) return;
    try {
      const u = new URL(href, base);
      if (u.protocol !== "http:" && u.protocol !== "https:") return;
      if (u.pathname.startsWith("/cdn-cgi/")) return; // Cloudflare's own, like the mail addresses it hides
      u.hash = "";
      allLinks.add(u.href);
    } catch {
      /* unparseable href */
    }
  });
  const internal = [...allLinks].filter((l) => {
    const h = safeHost(l);
    return !!h && !!host && h === host;
  });
  const externalLinkCount = allLinks.size - internal.length;

  const hasScripts = $("script").not('[type="application/ld+json" i]').length > 0;
  $("script, style, noscript, template").remove();
  // Counted piece by piece: pages are often sent without spaces between elements.
  let wordCount = 0;
  for (const open = $("body").toArray() as unknown as Node[]; open.length; ) {
    const { type, data, children } = open.pop()!;
    if (type === "text") wordCount += countWords(data ?? "");
    for (const child of children ?? []) open.push(child);
  }
  const scriptOnly = hasScripts && wordCount < 20;

  return {
    title,
    ...(modified.size === 1 && { modified: { date, source: modified.get(date)! } }),
    titleLength: title?.length ?? 0,
    metaDescription,
    metaDescriptionLength: metaDescription?.length ?? 0,
    canonical,
    metaRobots,
    xRobotsTag: opts.xRobotsTag ?? null,
    noindex,
    nofollow,
    indexable,
    h1Count,
    hasViewport,
    htmlLang,
    framework,
    platform,
    analytics,
    consentHint,
    openGraph,
    twitter,
    jsonLdTypes: [...new Set(jsonLdTypes)],
    schemaInvalid,
    schemaIssues: [...new Set(schemaIssues)],
    schemaDates,
    hreflang,
    imagesTotal,
    imagesMissingAlt,
    imagesNoAlt: [...new Set(imagesNoAlt)],
    imageUrls: [...imageUrls].filter((u) => /^https?:/.test(u)),
    links: [...allLinks],
    internalLinks: internal,
    externalLinkCount,
    wordCount,
    scriptOnly,
  };
}

/**
 * A framework-aware code snippet for a given finding, emitted as DATA so any
 * harness (not just Claude Code) gets a concrete fix. Covers the common on-page
 * findings for Next.js / Astro, with an HTML fallback.
 */
export function fixFor(id: string, framework: string | null): string | undefined {
  const fw = (framework || "").toLowerCase();
  const isNext = fw.includes("next");
  const isAstro = fw.includes("astro");
  switch (id) {
    case "title:missing":
      return isNext
        ? "export const metadata = { title: 'A unique, descriptive page title' };"
        : "<title>A unique, descriptive page title</title>";
    case "meta:missing":
      return isNext
        ? "export const metadata = { description: 'A unique 150-160 character summary of this page.' };"
        : '<meta name="description" content="A unique 150-160 character summary of this page." />';
    case "canonical:missing":
      if (isNext) return "// app/<route>/page.tsx\nexport const metadata = {\n  alternates: { canonical: 'https://example.com/this-path' },\n};";
      if (isAstro) return '<!-- in <head> -->\n<link rel="canonical" href={Astro.url.href} />';
      return '<link rel="canonical" href="https://example.com/this-path" />';
    case "mobile:viewport":
      return isNext
        ? "// Next adds viewport by default; only if you overrode it:\nexport const viewport = { width: 'device-width', initialScale: 1 };"
        : '<meta name="viewport" content="width=device-width, initial-scale=1" />';
    case "html:lang":
      return isNext
        ? "// app/layout.tsx\nreturn <html lang=\"en\">{children}</html>;"
        : '<html lang="en">';
    case "social:image":
      return isNext
        ? "export const metadata = {\n  openGraph: { images: ['/og.png'] },\n  twitter: { card: 'summary_large_image', images: ['/og.png'] },\n};"
        : '<meta property="og:image" content="https://example.com/og.png" />\n<meta name="twitter:image" content="https://example.com/og.png" />';
    case "schema:none":
      return '<script type="application/ld+json">\n{\n  "@context": "https://schema.org",\n  "@type": "Article",\n  "headline": "..."\n}\n</script>';
    default:
      return undefined;
  }
}

export async function auditPage(rawUrl: string, options: { text?: boolean } = {}): Promise<AuditResult> {
  const findings: Finding[] = [];
  const add = (
    severity: Severity,
    id: string,
    title: string,
    why: string,
    whatToDo: string,
    technical?: string
  ) => findings.push({ id, severity, title, why, whatToDo, technical });

  let res: Response;
  let html = "";
  let cut = false;
  let status = 0;
  let finalUrl = rawUrl;
  try {
    res = await fetch(rawUrl, {
      headers: { "User-Agent": "searchlight on-page auditor" },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    status = res.status;
    finalUrl = res.url || rawUrl;
    ({ text: html, cut } = await readText(res, PAGE_LIMIT));
  } catch (e) {
    add(
      "critical",
      "fetch:failed",
      "The page could not be loaded",
      "We couldn't fetch this URL at all, so neither we nor Google can read it.",
      "Check the URL is public and the server is responding.",
      e instanceof Error ? e.message : String(e)
    );
    return emptyResult(rawUrl, finalUrl, status, findings);
  }

  if (status >= 400) {
    add(
      "critical",
      "fetch:status",
      `The page returns HTTP ${status}`,
      "An error status means the page is broken or missing — it can't be indexed.",
      "Fix the server response so the page returns 200.",
    );
    return emptyResult(rawUrl, finalUrl, status, findings);
  }

  const type = res.headers.get("content-type");
  if (type && !/^\s*(text\/(html|plain|xml)|application\/(xhtml\+xml|xml))/i.test(type)) {
    add(
      "info",
      "content:not-a-page",
      "This address is a file, not a web page",
      `It answers with ${type.split(";")[0].trim()}, so there is no title, heading or page text to check.`,
      "Check the address of the page itself.",
    );
    return { ...emptyResult(rawUrl, finalUrl, status, findings), score: null, grade: null };
  }

  let sig: PageSignals;
  try {
    sig = analyzeHtml(html, { url: finalUrl, status, xRobotsTag: rulesForGoogle(res.headers.get("x-robots-tag")) });
  } catch (e) {
    add(
      "critical",
      "html:unreadable",
      "The page's HTML could not be read",
      UNREADABLE_WHY,
      UNREADABLE_FIX,
      e instanceof Error ? e.message : String(e)
    );
    return emptyResult(rawUrl, finalUrl, status, findings);
  }

  if (cut) {
    add("warning", "html:too-large", "The page's HTML is larger than 2 MB", OVER_LIMIT_WHY, OVER_LIMIT_FIX);
  }

  if (sig.scriptOnly) {
    add("warning", "content:script-only", "We received this page without its text", SCRIPT_ONLY_WHY, SCRIPT_ONLY_FIX);
  }

  // --- title ---
  if (!sig.title) {
    add("warning", "title:missing", "No <title> tag", "The title is the clickable headline in Google results — without it Google invents one.", "Add a unique, descriptive <title> (≈50–60 characters).");
  } else if (sig.titleLength > 60) {
    add("info", "title:long", `Title is ${sig.titleLength} characters (Google may truncate)`, "Titles over ~60 characters get cut off in search results.", "Tighten the title to ≈50–60 characters.");
  } else if (sig.titleLength < 15) {
    add("info", "title:short", `Title is very short (${sig.titleLength} chars)`, "A too-short title wastes a ranking and click opportunity.", "Expand it to describe the page in ≈50–60 characters.");
  }

  // --- meta description ---
  if (!sig.metaDescription) {
    add("warning", "meta:missing", "No meta description", "This is the summary text under your title in Google — without it Google picks a random snippet.", "Add a unique 1–2 sentence meta description (≈150–160 characters).");
  } else if (sig.metaDescriptionLength > 165) {
    add("info", "meta:long", `Meta description is ${sig.metaDescriptionLength} chars (may truncate)`, "Descriptions over ~160 characters get cut off.", "Trim to ≈150–160 characters.");
  }

  // --- canonical ---
  if (!sig.canonical) {
    add("warning", "canonical:missing", "No canonical tag", "Without a canonical, Google may treat slightly different URLs as duplicates and pick the wrong one.", "Add a self-referencing <link rel=\"canonical\"> pointing to this page's preferred URL.");
  }

  // --- robots noindex (meta OR X-Robots-Tag header) ---
  if (sig.noindex) {
    const src = hasRobotsDirective(sig.metaRobots ?? "", "noindex") ? `meta robots = "${sig.metaRobots}"` : `X-Robots-Tag = "${sig.xRobotsTag}"`;
    add("critical", "robots:noindex", "This page tells Google to leave it out", "A noindex instruction, or an unavailable_after date that has passed, keeps the page out of search entirely.", "Remove it if you want this page to rank.", src);
  }

  if (!sig.noindex && hidesFromAi(sig)) {
    add("warning", "robots:nosnippet", "This page forbids Google to quote it", "With nosnippet or max-snippet:0, Google shows no description under the link and may not use the page in AI Overviews or AI Mode.", "Remove it if you want the page quoted and cited. To hide one passage only, put data-nosnippet on that element.", [sig.metaRobots, sig.xRobotsTag].filter(Boolean).join(" | "));
  }

  // --- headings ---
  if (sig.h1Count === 0 && !sig.scriptOnly) {
    add("warning", "h1:missing", "No H1 heading", "The H1 is the main on-page heading that tells users and Google what the page is about.", "Add a single, descriptive <h1>.");
  } else if (sig.h1Count > 1) {
    add("info", "h1:multiple", `${sig.h1Count} H1 headings`, "Google copes with several. But one clear main heading helps visitors, and screen readers, see what the page is about.", "If it is easy, keep one H1 and use H2 or H3 for the rest.");
  }

  // --- viewport (mobile) ---
  if (!sig.hasViewport) {
    add("warning", "mobile:viewport", "No mobile viewport tag", "Without it the page won't render well on phones — and Google indexes the mobile version.", 'Add <meta name="viewport" content="width=device-width, initial-scale=1">.');
  }

  // --- lang ---
  if (!sig.htmlLang) {
    add("info", "html:lang", "No language set on <html>", "Helps Google and screen readers know the page's language.", 'Add a lang attribute, e.g. <html lang="en">.');
  }

  // --- Open Graph + Twitter ---
  if (!sig.openGraph.image && !sig.twitter.image) {
    add("warning", "social:image", "No social preview image (Open Graph)", "When your link is shared on X, LinkedIn, Slack, WhatsApp etc. it shows no image — far fewer clicks.", "Add og:image (and twitter:image), ~1200×630px.");
  }
  if (!sig.openGraph.title && !sig.openGraph.description) {
    add("info", "social:tags", "No Open Graph title/description", "Social platforms fall back to guessing your title/description.", "Add og:title and og:description.");
  }

  // --- structured data ---
  if (sig.jsonLdTypes.length === 0 && sig.schemaInvalid === 0) {
    add("info", "schema:none", "No structured data (schema.org)", "Structured data makes a page eligible for rich results, such as prices, ratings or event dates under the link. Google says AI Overviews and AI Mode do not need it.", "Add JSON-LD if a type Google supports fits the page (Article, Product, Event, LocalBusiness, BreadcrumbList, ...). FAQ markup no longer shows anything in Google.");
  }
  if (sig.schemaInvalid > 0) {
    add("warning", "schema:invalid", `${sig.schemaInvalid} structured-data block${sig.schemaInvalid > 1 ? "s are" : " is"} invalid JSON`, "Google silently ignores structured data it can't parse, so you get zero rich-result benefit from it — and don't find out.", "Fix the JSON syntax in your JSON-LD <script> tags (validate with Google's Rich Results Test).");
  }
  if (sig.schemaIssues.length > 0) {
    add("info", "schema:incomplete", `Structured data missing required propert${sig.schemaIssues.length > 1 ? "ies" : "y"}`, "Some schema.org types are missing properties Google requires, so they won't qualify for their rich result.", `Add: ${sig.schemaIssues.slice(0, 4).join("; ")}.`);
  }
  if (sig.schemaDates.length > 0) {
    add("info", "schema:dates", "Dates in the structured data that Google finds incomplete", DATES_WHY, `${DATES_FIX} ${sig.schemaDates.map((d) => `${d.where}: "${d.value}" (${d.problem}) → ${d.use}`).join("; ")}.`);
  }

  // --- images alt ---
  if (sig.imagesMissingAlt > 0) {
    add("info", "img:alt", `${sig.imagesMissingAlt} of ${sig.imagesTotal} images have no alt text`, "Alt text helps Google understand images and is needed for accessibility.", 'Add descriptive alt text to meaningful images, and alt="" to decoration.');
  }

  // --- internal links ---
  if (sig.internalLinks.length < 3 && !sig.scriptOnly) {
    add("info", "links:internal", `Only ${sig.internalLinks.length} internal links`, "Internal links help Google discover and rank your other pages — too few leaves pages orphaned.", "Link to related pages from this one.");
  }

  // --- content depth ---
  if (sig.wordCount < 300 && !sig.scriptOnly) {
    add("info", "content:thin", `Little text in the HTML (~${sig.wordCount} words)`, "Google has no ideal page length, but a page that says little of its own is often left out of the index. If the page shows more text than this, it is added by scripts, and other crawlers may not see it.", "Check that the page answers what a visitor came for with something only you can say. Don't add words for length alone.");
  }

  // --- analytics tag ---
  if (!sig.analytics.ga4 && !sig.analytics.gtm) {
    if (sig.analytics.universal) {
      add("warning", "analytics:retired", "The Google Analytics tag on this page no longer works", "This is a Universal Analytics tag. Google switched that version off in July 2023, so visits may not be counted at all.", "Create a Google Analytics 4 property and put its G- tag in place of the old one. If GA4 is loaded another way, only remove the old tag.", sig.analytics.universal);
    } else if (sig.consentHint) {
      add("info", "analytics:consent-gated", "No analytics tag in the initial HTML (a consent banner was detected)", "A consent/cookie banner is present, so a GA4 tag may load only after the visitor accepts — which a static HTML check like this can't see. It may already be working.", "Verify in a browser: accept the banner, then check for a gtag/collect request in the Network tab (or Tag Assistant). Only add a tag if none fires.");
    } else {
      add("info", "analytics:missing", "No Google Analytics tag found in the HTML", "No GA4/GTM tag is in the served HTML. If you inject it via GTM or client-side JS it may still fire — a static check can't confirm that.", "If the page truly has no analytics, add the GA4 tag (gtag.js). Otherwise verify it fires in the browser (Network tab / Tag Assistant).");
    }
  }

  // --- attach the fix as data: clicks for a website builder, a code snippet for the rest ---
  for (const f of findings) {
    const steps = stepsFor(f.id, sig.platform);
    const fix = editsInMenus(sig.platform) ? undefined : fixFor(f.id, sig.framework);
    if (steps) f.steps = steps;
    if (fix) f.fix = fix;
  }

  // --- score ---
  let score = 100;
  for (const f of findings) score -= f.severity === "critical" ? 15 : f.severity === "warning" ? 6 : 2;
  score = Math.max(0, Math.min(findings.some((f) => f.severity === "critical") ? 84 : 100, score)); // no A with a critical finding
  const grade = score >= 85 ? "A" : score >= 70 ? "B" : score >= 55 ? "C" : score >= 40 ? "D" : "F";

  return {
    url: rawUrl,
    finalUrl,
    status,
    fetchedAt: new Date().toISOString(),
    score: sig.scriptOnly ? null : score,
    grade: sig.scriptOnly ? null : grade,
    summary: {
      title: sig.title,
      titleLength: sig.titleLength,
      metaDescription: sig.metaDescription,
      metaDescriptionLength: sig.metaDescriptionLength,
      canonical: sig.canonical,
      noindex: sig.noindex,
      indexable: sig.indexable,
      h1Count: sig.h1Count,
      wordCount: sig.wordCount,
      framework: sig.framework,
      platform: sig.platform,
      analytics: sig.analytics,
      jsonLdTypes: sig.jsonLdTypes,
      imagesMissingAlt: sig.imagesMissingAlt,
      imagesTotal: sig.imagesTotal,
      internalLinks: sig.internalLinks.length,
      externalLinks: sig.externalLinkCount,
    },
    openGraph: sig.openGraph,
    twitter: sig.twitter,
    findings,
    ...(options.text && { text: pageText(html, finalUrl, cut, sig.scriptOnly) }),
  };
}

function pageText(html: string, url: string, cut: boolean, scriptOnly: boolean): PageText {
  const text = readPage(html, url);
  const missing = scriptOnly ? "The page adds its text with JavaScript, so these are not the words a visitor sees."
    : cut ? "The page is larger than 2 MB and was only read up to there."
    : text.complete ? undefined : `The page is longer. These are its first ${TEXT_LIMIT} characters.`;
  return missing ? { ...text, complete: false, missing } : text;
}

type Tag = { name: string; attribs: Record<string, string>; parent?: unknown };

/** False inside hidden parts, sidebars, comments, related posts, and an article within an article. */
function belongsToPage(el: unknown): boolean {
  let article = false;
  for (let node = el as Tag | undefined; node?.attribs; node = node.parent as Tag | undefined) {
    const a = node.attribs;
    if (node.name === "article" && article) return false;
    article ||= node.name === "article";
    if (/^(aside|nav|template|noscript)$/.test(node.name) || "hidden" in a || a["aria-hidden"] === "true" ||
        /comment|related|sidebar/i.test([a.id, a.class, a.itemprop].join(" ")) || /display\s*:\s*none|visibility\s*:\s*hidden/i.test(a.style)) return false;
  }
  return true;
}

type Node = { type?: string; name?: string; data?: string; attribs?: Record<string, string>; children?: Node[] };

export interface PageText {
  /** The page in reading order: # headings, - list items, [links](address, or the path on the same site), [button: words], (field: words), (picture: words). */
  words: string;
  /** False when the page has more words than these. */
  complete: boolean;
  /** Why words are missing. */
  missing?: string;
}

const TEXT_LIMIT = 20_000; // characters, about 3,000 words
const BLOCKS = /^(address|article|aside|blockquote|body|dd|details|div|dl|dt|fieldset|figcaption|figure|footer|form|h[1-6]|header|hr|legend|li|main|nav|ol|p|pre|section|summary|table|tbody|thead|tr|ul)$/;

/** What a visitor reads on the page, without its menus and footer, so that someone can judge and rewrite it. */
export function readPage(html: string, url: string, limit = TEXT_LIMIT): PageText {
  const $ = parsePage(html);
  const named = $("base[href]").attr("href") ?? "";
  const base = URL.canParse(named, url) ? new URL(named, url).href : url;
  $("script, style, noscript, template, iframe, nav, [role=navigation], [role=contentinfo]").remove();
  $("footer").filter((_, el) => !$(el).closest("article, blockquote, section").length).remove();
  // A closed answer or tab that a button opens is part of the page. A closed window or menu is not.
  const opens = new Set($("[aria-controls]").toArray().flatMap((el) => $(el).attr("aria-controls")!.split(/\s+/)));
  $("[hidden], [aria-hidden=true], [style]").filter((_, el) => {
    const { hidden, style = "", id = "", role = "", "aria-hidden": aria } = el.attribs;
    const closed = (hidden !== undefined && hidden !== "until-found") || aria === "true" || /display\s*:\s*none|visibility\s*:\s*hidden/i.test(style);
    return closed && !(opens.has(id) && !/dialog|menu|listbox/.test(role));
  }).remove();
  $("svg").each((_, el) => void $(el).replaceWith($("<span>").text($(el).attr("aria-label") ?? $(el).children("title").text())));
  const mains = $("main, [role=main]").filter((_, el) => !!$(el).text().trim() && !$(el).parents("main, [role=main]").length);
  const root = mains.length && (mains.find("h1").length || !$("h1").length) ? mains : $("body");

  const lines: string[] = [];
  let line = "", mark = "", size = 0;
  const put = (words: string) => {
    const room = 2 * limit - size; // spaces that fall away later count too
    const more = words.replace(/\s+/g, " ").slice(0, Math.max(0, room));
    const part = /\s$/.test(line) ? more.trimStart() : more;
    line += part;
    size += part.length;
  };
  const end = () => {
    const words = line.replace(/\s+/g, " ").trim();
    if (words) {
      lines.push(mark + words);
      size += mark.length + 1;
      mark = "";
    }
    line = "";
  };
  const start = (kind: string) => {
    end();
    mark = kind;
  };
  // Two words in elements side by side, like a name and a price, look apart on the page. Single letters are an effect.
  const apart = (one?: Node, two?: Node) => !!one?.name && !!two?.name && [one, two].every((el) => edgeText(el, false, 9).trim().length > 1);
  const textOf = (node: Node): string =>
    node.type === "text" ? node.data ?? "" : (node.children ?? []).map((child, i, all) => (apart(all[i - 1], child) ? " " : "") + (child.name === "br" || BLOCKS.test(child.name ?? "") ? ` ${textOf(child)} ` : textOf(child))).join("");
  const where = (href: string) => {
    if (!URL.canParse(href, base)) return href;
    const to = new URL(href, base);
    return to.origin === new URL(url).origin && !to.pathname.startsWith("//") ? to.pathname + to.search + to.hash : to.href;
  };
  const read = (node: Node): void => {
    if (size >= 2 * limit) return;
    if (node.type === "text") put(node.data ?? "");
    const { name, attribs: a = {}, children = [] } = node;
    if (!name) return;
    const inside = () => children.forEach((child, i) => {
      if (apart(children[i - 1], child)) put(" ");
      read(child);
    });
    const label = () => textOf(node).replace(/\s+/g, " ").trim() || a["aria-label"] || $(node as never).find("img[alt]").attr("alt") || a.alt || "";
    if (/^h[1-6]$/.test(name)) start("#".repeat(Number(name[1])) + " ");
    else if (name === "li") start("- ");
    else if (name === "br" && mark) put(" ");
    else if (name === "br" || BLOCKS.test(name)) end();
    if (name === "a" && a.href && !/^\s*javascript:/i.test(a.href)) {
      const words = label();
      if (words) put(` [${words}](${where(a.href)}) `);
    } else if (/^(a|button)$/.test(name) || (name === "input" && /^(submit|button|image)$/i.test(a.type ?? ""))) {
      if (name !== "a" || a.href) put(` [button: ${label() || a.value || "no words"}] `);
      else inside();
    } else if (/^(input|select|textarea)$/.test(name)) {
      const options = $(node as never).find("option");
      const chosen = (options.filter("[selected]").length ? options.filter("[selected]") : options).first().text().trim();
      const field = a["aria-label"] || a.placeholder || a.name || a.type || name;
      if (!/^(hidden|checkbox|radio)$/i.test(a.type ?? "")) put(` (field: ${field}${chosen && `, set to ${chosen}`}) `);
    } else if (name === "img") put(a.alt?.trim() ? ` (picture: ${a.alt.trim()}) ` : "");
    else inside();
    if (name === "td" || name === "th") put(" | ");
    if (BLOCKS.test(name)) start("");
  };
  root.toArray().forEach((node) => read(node as unknown as Node));
  end();
  const all = lines.join("\n");
  return { words: all.slice(0, limit), complete: size < 2 * limit && all.length <= limit };
}

/** The first (or last) characters of an element. Unclosed tags can hold the whole page, so never read all of it. */
function edgeText(el: unknown, fromEnd = false, max = 130): string {
  const open = [el as Node];
  let text = "";
  for (let steps = 0; open.length && text.length < max && steps < 1000; steps++) {
    const { data, children } = open.pop()!;
    if (children) for (const child of fromEnd ? children.slice(-max) : children.slice(0, max).reverse()) open.push(child);
    else if (data) text = fromEnd ? data.slice(-max) + text : text + data.slice(0, max);
  }
  return text;
}

function safeHost(url: string): string | null {
  try {
    return new URL(url).host.toLowerCase();
  } catch {
    return null;
  }
}

function emptyResult(url: string, finalUrl: string, status: number, findings: Finding[]): AuditResult {
  return {
    url,
    finalUrl,
    status,
    fetchedAt: new Date().toISOString(),
    score: 0,
    grade: "F",
    summary: {
      title: null,
      titleLength: 0,
      metaDescription: null,
      metaDescriptionLength: 0,
      canonical: null,
      noindex: false,
      indexable: false,
      h1Count: 0,
      wordCount: 0,
      framework: null,
      platform: null,
      analytics: { ga4: null, gtm: null, universal: null },
      jsonLdTypes: [],
      imagesMissingAlt: 0,
      imagesTotal: 0,
      internalLinks: 0,
      externalLinks: 0,
    },
    openGraph: { title: null, description: null, image: null, url: null, type: null },
    twitter: { card: null, title: null, image: null },
    findings,
  };
}
