import fs from "node:fs";
import { env, SPEED_PATH, writeJson } from "./config.js";
import type { CrawlCache } from "./crawl.js";
import type { Severity, Finding } from "./diagnose.js";
import { PAGESPEED_STEPS, pagespeedApiKey } from "./keys.js";
import { CATEGORIES, FIELDS, type Failed, MOVES_FIX, type PageSpeedAnswer, readSpeed, saving, seconds, size, type Speed, VISIBLE_SHIFT } from "./lighthouse.js";
import { boundaryFor, cleanHost, siteName } from "./util/web.js";

/**
 * Google's own test of a page, from the PageSpeed Insights API: one visit with Lighthouse (speed, accessibility, best
 * practices, search basics, use by AI agents) and what real Chrome visitors got (LCP / INP / CLS), which counts more when
 * there is any. See SPEC §10.
 */
export interface SpeedResult {
  url: string;
  finalUrl?: string; // when it redirected
  strategy: "mobile" | "desktop";
  fetchedAt: string;
  /** Google's scores out of 100. They are no promise of a place in the results. */
  scores: Speed["scores"];
  lab: {
    performanceScore: number | null; // 0-100
    lcpMs: number | null;
    cls: number | null;
    tbtMs: number | null;
    fcpMs: number | null;
  };
  /** What the lab test counted as the main content, and where the time until it was drawn went. */
  lcpElement: { snippet: string; selector: string; phases: Record<string, number> } | null;
  field: {
    hasData: boolean;
    overall: string | null;
    lcpMs: number | null;
    inpMs: number | null;
    cls: number | null;
    wholeSite?: true; // Google has too few visits to this page and gave those of the whole site
  };
  /** Everything the page made the phone download. */
  weight?: Speed["weight"];
  /** What would make it lighter or quicker, with Google's estimates, the largest first. */
  opportunities: { id: string; title: string; /** In words, with what comes sooner. Empty without an estimate. */ saves: string; savingsMs?: number; savingsBytes?: number; whatToDo: string; places: string[] }[];
  /** What moved while it loaded in the lab test, the largest jump first. */
  moved: Speed["moved"];
  /** Checks outside speed that it failed. */
  failedChecks: Failed[];
  /** What Google mentions without a score, such as security headers. */
  notScored: Speed["unscored"];
  warnings?: string[];
  findings: Finding[];
  /** The measurement before this one, to see whether a change helped. */
  before?: Measured;
  note: string;
}

/** What is kept of one measurement. */
export interface Measured {
  measuredAt: string;
  url: string;
  strategy: "mobile" | "desktop";
  scores: Speed["scores"];
  mainContentMs?: number;
  bytes?: number;
  requests?: number;
  /** How far the page jumped while it loaded, when people can see it, and what moved. */
  shift?: number;
  moved?: string[];
  /** From real Chrome visitors, when Google has enough. */
  people?: Speed["people"];
  wouldHelp: string[];
  failedChecks: string[];
  /** What Google mentions without taking points off, such as security headers. */
  notScored: string[];
  warnings?: string[];
}

interface CruxMetric {
  percentile?: number;
  category?: string;
}

function verdict(metric: "lcp" | "inp" | "cls", value: number): Severity {
  const t = {
    lcp: [2500, 4000],
    inp: [200, 500],
    cls: [0.1, 0.25],
  }[metric];
  if (value <= t[0]) return "good";
  if (value <= t[1]) return "warning";
  return "critical";
}

/** What to do about each phase of the main content's wait, when it is the longest one. */
const PHASE_ADVICE: Record<string, [spentOn: string, whatToDo: string]> = {
  timeToFirstByte: ["waiting for the server's first answer", "Cache the page, serve it from a CDN, or ask your host why it answers slowly."],
  resourceLoadDelay: [
    "before the main image started to download",
    "Put it in the HTML as an <img> with fetchpriority=\"high\", without loading=\"lazy\", and not only in CSS or added by a script.",
  ],
  resourceLoadDuration: ["downloading the main image", "Compress it, serve it in the size it is shown (WebP or AVIF), and use a CDN."],
  elementRenderDelay: [
    "after everything it needs had arrived, before it was shown",
    "Reduce CSS and JavaScript that block rendering, and check that it is not hidden until a script or an animation shows it.",
  ],
};

/** Advice from where the lab test lost the time. Null when it did not say. */
function lcpAdvice(phases: Record<string, number>, lcpMs: number | null, redirectMs: number): string | null {
  const seconds = (ms: number) => `${(ms / 1000).toFixed(1)}s`;
  const advice: string[] = [];
  // Its savings are simulated like LCP itself, while the phases are measured: compare each with its own total only.
  const redirects = lcpMs != null && redirectMs >= lcpMs * 0.2;
  if (redirects)
    advice.push(`The address redirects before the page opens, which costs about ${seconds(redirectMs)} of the ${seconds(lcpMs)} in the lab test. Link to the final address, and make it one redirect at most.`);
  const total = Object.values(phases).reduce((sum, ms) => sum + ms, 0);
  const [longest, ms] = Object.entries(phases).sort((a, b) => b[1] - a[1])[0] ?? [];
  const known = longest === undefined ? undefined : PHASE_ADVICE[longest];
  if (known && ms && !(redirects && longest === "timeToFirstByte")) // the redirect is in that phase
    advice.push(`${redirects ? "After that, the" : "The"} longest wait in the lab test was ${known[0]} (${Math.round((ms / total) * 100)}% of the time). ${known[1]}`);
  return advice.join(" ") || null;
}

const OURS = "https://searchlight.ajmalaksar.com/api/speed";
const WAIT_MS = 55_000; // Google takes 10 to 40 seconds, and apps give a tool about a minute

const PRIVATE_NAMES = /\.(local|localhost|localdomain|internal|intranet|private|corp|home|lan|test|invalid|onion|arpa)$/;
const SECRET_WORD = /^(.*token|secret|passw(or)?d|pwd|jwt|signature|sig|otp|auth|credentials?|sid|session(id)?)$/;
const SECRET_NAME = /^(code|key|.*(api|access|private)key|(log|sign)incode|(auth|oauth|oob|otp|reset|verify|verification|invite|access|confirm|confirmation|magic)(code|key|link))$/;
/** Whether an address's parameter can hold a login or a key: "access_token" and "loginCode" can, "country_code" can't. */
function secretName(name: string): boolean {
  const words = name.replace(/([a-z\d])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z\d]+/);
  return words.some((word) => SECRET_WORD.test(word)) || SECRET_NAME.test(words.join(""));
}

/** Google opens the page from outside, so it has to be on the public internet. This also keeps names of private machines at home. */
function publicAddress(text: string): string {
  const url = URL.canParse(text) ? new URL(text) : null;
  const host = url?.hostname.replace(/\.$/, "") ?? "";
  if (!url || !/^https?:$/.test(url.protocol) || url.username || url.password || !/^[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z][a-z0-9-]*$/.test(host) || PRIVATE_NAMES.test(host)) {
    throw new Error("Google can only measure a full address on the public internet, such as https://example.com/about.");
  }
  const secret = [...url.searchParams.keys()].find(secretName);
  if (secret) throw new Error(`This address has "${secret}" in it, which can be a secret, so it was not sent to Google. Use the address without it.`);
  url.hash = "";
  return url.href;
}

/** With the user's own key straight from Google. Without one, through the Searchlight website, which has a key and does not store the address. */
async function askGoogle(url: string, strategy: "mobile" | "desktop"): Promise<PageSpeedAnswer> {
  const key = pagespeedApiKey(), signal = AbortSignal.timeout(WAIT_MS);
  if (key && /[^\x21-\x7e]/.test(key)) throw new Error("The PageSpeed key in your settings has a space, a line break or another character that no key has. Copy it again.");
  let res: Response;
  try {
    if (key) {
      const query = new URLSearchParams({ url, strategy: strategy.toUpperCase(), fields: FIELDS });
      for (const category of CATEGORIES) query.append("category", category);
      res = await fetch(`https://www.googleapis.com/pagespeedonline/v5/runPagespeed?${query}`, { headers: { "X-Goog-Api-Key": key }, signal });
    } else {
      res = await fetch(OURS, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ url, strategy }), signal });
    }
    if (res.ok) return (await res.json()) as PageSpeedAnswer;
  } catch (e) {
    throw new Error(signal.aborted ? "Google took too long to measure this page. Try again in a few minutes." : `Could not reach ${key ? "Google" : "the speed test"}: ${e instanceof Error ? e.message : e}`, { cause: e });
  }
  const body = await res.text().catch(() => "");
  let said = body.slice(0, 200);
  try {
    const { error, reason } = JSON.parse(body);
    said = reason ?? error?.message ?? String(error);
  } catch {
    /* not a JSON error */
  }
  if (key || res.status === 422) throw new Error(`Google could not measure this page (${res.status}): ${said}`);
  if (res.status === 400) throw new Error("Google can only measure a full address on the public internet, such as https://example.com/about.");
  throw new Error(`${res.status === 429 ? "That is more speed tests than the shared key allows in a minute. Wait a minute and try again." : "The shared speed test is not available right now. Try again later."} To be independent of it, use a key of your own.\n${PAGESPEED_STEPS}`);
}

export async function pageSpeed(address: string, strategy: "mobile" | "desktop" = "mobile"): Promise<SpeedResult> {
  const url = publicAddress(address);
  const answer = await askGoogle(url, strategy);
  const data: any = answer;
  const speed = readSpeed(answer);
  if (!URL.canParse(speed.url ?? "")) speed.url = undefined;
  const failure = answer.lighthouseResult?.runtimeError;
  if (failure?.code && failure.code !== "NO_ERROR") throw new Error(`Google could not measure this page: ${failure.message ?? failure.code}`);
  if (speed.times.main === undefined && !Object.keys(speed.scores).length) throw new Error("Google sent no measurement for this page. Try again in a few minutes.");

  const audits = data.lighthouseResult?.audits ?? {};
  const { times, people } = speed;
  const lab = { performanceScore: speed.scores.speed ?? null, lcpMs: times.main ?? null, cls: times.shift ?? null, tbtMs: times.blocked ?? null, fcpMs: times.first ?? null };

  const lcpItems: any[] = audits["lcp-breakdown-insight"]?.details?.items ?? [];
  const node = lcpItems.find((i) => i.type === "node");
  const phases: Record<string, number> = Object.fromEntries(
    (lcpItems.find((i) => i.type === "table")?.items ?? []).map((i: any) => [i.subpart, Math.round(i.duration)])
  );
  const lcpElement = node ? { snippet: String(node.snippet), selector: String(node.selector), phases } : null;
  // No download of its own means text: it was in the HTML and still came late.
  const lateText =
    lcpElement && !("resourceLoadDuration" in phases) && lab.lcpMs != null && lab.fcpMs != null && lab.lcpMs > lab.fcpMs * 1.5;

  const opportunities: SpeedResult["opportunities"] = speed.improve.map(({ id, title, fix, ms, until, bytes, places }) => ({
    id, title, saves: saving({ ms, until, bytes }), ...(ms && { savingsMs: ms }), ...(bytes && { savingsBytes: bytes }), whatToDo: fix, places,
  }));

  const field = {
    hasData: Boolean(people), overall: people?.verdict ?? null, lcpMs: people?.main ?? null, inpMs: people?.input ?? null, cls: people?.shift ?? null,
    ...(people?.whole && { wholeSite: true as const }),
  };

  // --- findings: real visitors of this page count first, then the lab test ---
  const findings: Finding[] = [];
  const add = (sev: Severity, id: string, title: string, why: string, whatToDo: string) =>
    findings.push({ id, severity: sev, title, why, whatToDo });
  const own = people?.whole ? undefined : people;
  const from = (real: number | undefined) => (real === undefined ? "a lab test" : "real users");

  const lcpVal = own?.main ?? lab.lcpMs;
  if (lcpVal != null) {
    const v = verdict("lcp", lcpVal);
    if (v !== "good")
      add(v, "cwv:lcp", `Largest Contentful Paint is slow (${(lcpVal / 1000).toFixed(1)}s, from ${from(own?.main)})`,
        "LCP is how long until the main content appears. Slow loads lose visitors and hurt ranking." +
          (lcpElement ? ` In the lab test the main content was ${lcpElement.snippet}` : ""),
        lateText
          ? "That is text, and other parts of the page were drawn long before it. Check whether it starts hidden (an entrance animation from opacity 0, or a script that shows it) and make it visible from the first paint."
          : lcpAdvice(phases, lab.lcpMs, opportunities.find((o) => o.id === "redirects")?.savingsMs ?? 0) ??
            "Optimize the largest image/hero (compress, preload), reduce render-blocking CSS/JS, and use a CDN.");
  }
  const inp = people?.input;
  if (inp !== undefined) {
    const v = verdict("inp", inp);
    if (v !== "good")
      add(v, "cwv:inp", `Interaction delay is high (INP ${inp}ms, from real users${people?.whole ? " of the whole site, not of this page alone" : ""})`,
        "INP measures how quickly the page responds to taps and clicks. It is one of Google's three page experience measures.",
        "Reduce heavy JavaScript and long tasks on the main thread.");
  }
  const clsVal = own?.shift ?? lab.cls;
  const what = speed.moved.length ? ` In the lab test this moved most: ${speed.moved[0].place}${speed.moved[0].cause ? ` (${speed.moved[0].cause})` : ""}` : "";
  if (clsVal != null) {
    const v = verdict("cls", clsVal);
    if (v !== "good")
      add(v, "cwv:cls", `Layout shifts as it loads (CLS ${clsVal}, from ${from(own?.shift)})`,
        "CLS measures content jumping around while the page loads, which makes people tap the wrong thing." + what, MOVES_FIX);
  }
  if (lab.cls != null && lab.cls >= VISIBLE_SHIFT && !findings.some((f) => f.id === "cwv:cls"))
    add("info", "speed:jump", `Part of the page moves while it loads (${lab.cls} in a lab test, and up to 0.1 is good)`,
      (lab.cls > 0.1 ? "The numbers from real visitors are good, so it may only show on a slow phone or a first visit." : "Google takes few or no points off for this, so the score can be 100 while visitors still see a jump.") + what, MOVES_FIX);
  if (lab.performanceScore != null && lab.performanceScore < 50) {
    const top = opportunities.slice(0, 2).map(named).join("; ");
    add("warning", "speed:score", `Low performance score (${lab.performanceScore}/100 in lab)`,
      "Overall the page is slow to load in testing, which hurts both conversions and ranking.",
      top ? `Biggest wins: ${top}.` : "Work through the PageSpeed Insights opportunities for this URL.");
  }

  if (speed.failed.length) {
    const matters = speed.failed.some((f) => f.group === "seo" || f.group === "accessibility");
    add(matters ? "warning" : "info", "speed:checks", `${speed.failed.length} of Google's other checks failed: ${speed.failed.slice(0, 4).map((f) => f.title).join("; ")}`,
      "The same test looks at accessibility, best practices, search basics and use by AI agents. These are about how well people and programs can use the page.",
      "Work through failedChecks: each has what to do and where on the page it is.");
  }

  const result: SpeedResult = {
    url, ...(speed.url && speed.url !== url && { finalUrl: speed.url }), strategy, fetchedAt: new Date().toISOString(), scores: speed.scores, lab, lcpElement, field,
    weight: speed.weight, opportunities, moved: speed.moved, failedChecks: speed.failed, notScored: speed.unscored, ...(speed.warnings.length && { warnings: speed.warnings }), findings,
    note: "One test differs a little from the next, so don't call a small change an improvement. Savings are Google's estimates. Leave small ones alone when the page is fast already, and don't promise a better place in Google for a higher score." +
      (people ? "" : " There are no numbers from real visitors: Google publishes them only for pages that enough people open in Chrome."),
  };
  const before = (result.before = remember(url, measuredIn(result)));
  const slower = before && slowerThan(before, measuredIn(result));
  if (slower)
    add("warning", "speed:slower", `Slower than on ${before.measuredAt.slice(0, 10)}: ${slower}`,
      "Something that was added or changed since then may have made the page slower.",
      "Run page_speed once more, because a single test can be off. If it stays, compare before.wouldHelp with opportunities, and look at what changed on the site since that day.");
  return result;
}

/** In words, when a page lost more than tests differ among themselves. */
function slowerThan(before: Measured, now: Measured): string | undefined {
  const [score, was] = [now.scores.speed, before.scores.speed], [main, earlier] = [now.mainContentMs, before.mainContentMs];
  if (main !== undefined && earlier !== undefined && main >= earlier * 1.5 && main - earlier >= 1000) return `the main content takes ${seconds(main)}, and took ${seconds(earlier)}`;
  return score !== undefined && was !== undefined && was - score >= 15 ? `${score} of 100 for speed, and was ${was}` : undefined;
}

const named = ({ title, saves }: SpeedResult["opportunities"][number]) => `${title}${saves && ` (about ${saves})`}`;

export const measuredIn = (r: SpeedResult): Measured => ({
  measuredAt: r.fetchedAt, url: r.finalUrl ?? r.url, strategy: r.strategy, scores: r.scores, mainContentMs: r.lab.lcpMs ?? undefined, bytes: r.weight?.bytes, requests: r.weight?.requests,
  ...(r.lab.cls != null && r.lab.cls >= VISIBLE_SHIFT && { shift: r.lab.cls, moved: r.moved.map(({ place }) => place) }),
  ...(r.field.hasData && { people: { verdict: r.field.overall ?? "", whole: !!r.field.wholeSite, main: r.field.lcpMs ?? undefined, input: r.field.inpMs ?? undefined, shift: r.field.cls ?? undefined } }),
  wouldHelp: r.opportunities.slice(0, 5).map(named), failedChecks: r.failedChecks.map((f) => f.title), notScored: r.notScored.map((n) => n.title), ...(r.warnings && { warnings: r.warnings }),
});

const KEEP = 5, KEEP_PAGES = 300;
type Log = Record<string, Measured[]>; // by device and address, the newest last

const texts = (list: unknown) => Array.isArray(list) && list.every((one) => typeof one === "string");
const whole = (m: Partial<Measured> | null) => !!m && typeof m.url === "string" && URL.canParse(m.url) && typeof m.measuredAt === "string" && !Number.isNaN(Date.parse(m.measuredAt)) && typeof m.scores === "object" && !!m.scores &&
  [m.wouldHelp, m.failedChecks, m.notScored, m.moved ?? [], m.warnings ?? []].every(texts) && [m.mainContentMs, m.bytes, m.shift, m.people?.main].every((n) => n === undefined || typeof n === "number");

/** What is kept. Anything damaged is left out, so that it can't break a site check. */
function readLog(): Log {
  try {
    const kept = Object.entries(JSON.parse(fs.readFileSync(SPEED_PATH, "utf8")) as Record<string, unknown>);
    return Object.fromEntries(kept.filter(([key]) => URL.canParse(key.slice(key.indexOf(" ") + 1))).map(([key, all]) => [key, Array.isArray(all) ? all.filter(whole) : []]));
  } catch {
    return {};
  }
}

/** Keeps a measurement, and returns the one before it of the same page: an address can lead somewhere else than last time. */
function remember(url: string, measured: Measured): Measured | undefined {
  const log = readLog(), key = `${measured.strategy} ${url}`, earlier = log[key] ?? [];
  delete log[key]; // the page measured last goes to the end
  const pages = Object.entries({ ...log, [key]: [...earlier, measured].slice(-KEEP) }).slice(-KEEP_PAGES);
  try {
    writeJson(SPEED_PATH, Object.fromEntries(pages));
  } catch {
    /* the measurement is still good when it can't be kept */
  }
  return earlier.filter((m) => m.url === measured.url).at(-1);
}

const plainHome = (siteUrl: string) => (/^https?:/i.test(siteUrl) ? siteUrl : `https://${siteName(siteUrl)}/`);

/** A site's front page: where it ended in the crawl, unless that is another site or a login, or else its plain address. */
export function homePage(siteUrl: string, records: CrawlCache = {}): string {
  const home = plainHome(siteUrl), end = records[home]?.finalUrl;
  return end && URL.canParse(end) && !new URL(end).search && boundaryFor(siteUrl)(end) ? end : home;
}

/** Whether page_speed goes through the Searchlight website. */
export const viaOurSite = () => !pagespeedApiKey();

/** The setting that leaves speed out of site checks. page_speed still works when it is asked for. */
export const speedOff = () => !!env("NO_SPEED");

export type SiteSpeed = (Measured & { note?: string }) | { notMeasured: string };
const DAY = 86_400_000, OLD_DAYS = 30, FRESH_DAYS = 7, AGAIN_MS = 5 * 60_000;
const age = (m: Measured) => Date.now() - Date.parse(m.measuredAt);

/** The last measurement of a site's front page, on a phone if there is one. Nothing is measured here. */
export function siteSpeed(siteUrl: string, records?: CrawlCache): SiteSpeed {
  const inSite = boundaryFor(siteUrl), home = homePage(siteUrl, records);
  const page = (url: string) => new URL(url).protocol + cleanHost(url) + new URL(url).pathname + new URL(url).search;
  const last = Object.entries(readLog()).flatMap(([key, all]) => all.slice(-1).filter((m) => inSite(m.url) && [key.slice(key.indexOf(" ") + 1), m.url].some((url) => page(url) === page(home))))
    .sort((a, b) => (a.strategy === b.strategy ? b.measuredAt.localeCompare(a.measuredAt) : a.strategy === "mobile" ? -1 : 1))[0];
  if (!last) return { notMeasured: `Speed, page weight and accessibility of the front page are not measured yet. Call page_speed with ${home}: it needs no key and takes about 20 seconds.` };
  return age(last) > OLD_DAYS * DAY ? { ...last, note: "This measurement is more than a month old. Call page_speed again before you rely on it." } : last;
}

const tried = new Map<string, { at: number; result: Promise<SiteSpeed> }>();

/** For a site check: the front page's measurement of this week, or a new one. Never throws, and doesn't ask again within minutes. */
export async function measureSite(siteUrl: string, records?: CrawlCache): Promise<SiteSpeed> {
  const known = siteSpeed(siteUrl, records), home = homePage(siteUrl, records);
  if ("measuredAt" in known && known.strategy === "mobile" && age(known) < FRESH_DAYS * DAY) return known;
  if (speedOff()) return "measuredAt" in known ? known : { notMeasured: "Speed tests are switched off in the settings (SEARCHLIGHT_NO_SPEED)." };
  const key = `${siteUrl} ${home}`, last = tried.get(key);
  if (last && Date.now() - last.at < AGAIN_MS) return last.result;
  const result = pageSpeed(home).then(measuredIn).then(
    (m): SiteSpeed => (boundaryFor(siteUrl)(m.url) ? m : { notMeasured: `The front page forwards to ${new URL(m.url).host}, which is not part of this site.` }),
    (e): SiteSpeed => {
      const why = e instanceof Error ? e.message : String(e);
      return "measuredAt" in known ? { ...known, note: `From an earlier day. A new test didn't work: ${why}` } : { notMeasured: why };
    },
  );
  tried.set(key, { at: Date.now(), result });
  return result;
}

/** A measurement in a few lines, for the terminal and the Markdown report. */
export function speedLines(m: Measured): string[] {
  const { speed, accessibility, bestPractices, seo, aiAgents } = m.scores;
  const scores = Object.entries({ speed, accessibility, "best practices": bestPractices, "search basics": seo, "AI agents": aiAgents }).filter(([, score]) => score !== undefined).map(([name, score]) => `${name} ${score}`);
  return [
    `${m.url} on a ${m.strategy === "mobile" ? "phone" : "computer"}, tested by Google on ${m.measuredAt.slice(0, 10)}`,
    m.mainContentMs === undefined ? "" : `Main content after ${seconds(m.mainContentMs)} (up to 2.5 is good)${m.bytes ? `, ${size(m.bytes)} in ${m.requests} files` : ""}`,
    scores.length ? `Scores out of 100: ${scores.join(", ")}` : "",
    m.people?.main === undefined ? "" : `Real visitors${m.people.whole ? " of the whole site" : ""}: main content after ${seconds(m.people.main)} or sooner for three in four`,
    m.wouldHelp.length ? `Would help: ${m.wouldHelp.join("; ")}` : speed === undefined ? "" : "Google found nothing that would save a noticeable amount",
    m.shift === undefined ? "" : `Moves while it loads: ${m.shift} (up to 0.1 is good)${m.moved?.length ? `, mostly ${m.moved[0]}` : ""}`,
    m.failedChecks.length ? `Failed checks: ${m.failedChecks.join("; ")}` : "",
    m.notScored.length ? `Mentioned by Google without taking points off: ${m.notScored.join("; ")}` : "",
    ...(m.warnings ?? []).map((warning) => `Google warns: ${warning}`),
  ].filter(Boolean);
}
