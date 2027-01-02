import { seconds } from "./lighthouse.js";
import { siteName } from "./util/web.js";
import { isBrand, type ClientProfile } from "./clients.js";
import { SMALL_CLICKS, SMALL_IMPRESSIONS, type Pair, type ReportData, type ReportRow, type Window } from "./clientreport.js";
import { field, palette, tally, unitFor } from "./reportdraw.js";
import { fontFor } from "./reportfont.js";

/**
 * The client report as one printable HTML file: no scripts, no outside files, so it can be mailed, printed to PDF or
 * opened years later. The reader is the client, not the marketer.
 *
 * One idea carries it: every visit from Google is a dot. The opening shows the month as dots on their days, with the
 * work pinned underneath; the same dots then stand by who came and by where they landed. The first sentence is the
 * result that matters most to the business. A missing number is said in a sentence, never shown as 0.
 */
export interface ReportText {
  summary?: string;
  workDone?: string[];
  nextSteps?: { what: string; who?: string }[];
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const n = (x: number) => new Intl.NumberFormat("en-GB").format(x);
const plural = (x: number, one: string, many = `${one}s`) => `${n(x)} ${x === 1 ? one : many}`;
const DAY = 86_400_000;
const day = (d: string, opts: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat("en-GB", { ...opts, timeZone: "UTC" }).format(new Date(d));

export function periodText({ startDate: a, endDate: b }: Window): string {
  const full: Intl.DateTimeFormatOptions = { day: "numeric", month: "long", year: "numeric" };
  const start = a.slice(0, 7) === b.slice(0, 7) ? { day: "numeric" as const } : a.slice(0, 4) === b.slice(0, 4) ? { day: "numeric" as const, month: "long" as const } : full;
  return `${day(a, start)} to ${day(b, full)}`;
}

/** What the two periods are called: by their month when both are one whole month, else by their days. */
interface Names {
  title: string;
  now: string;
  before: string;
  inNow: string;
  inBefore: string;
}
function names({ window: w, previous: p }: ReportData): Names {
  const whole = (x: Window) => x.startDate.endsWith("-01") && x.startDate.slice(0, 7) === x.endDate.slice(0, 7) && new Date(Date.parse(x.endDate) + DAY).getUTCDate() === 1;
  if (!whole(w) || !whole(p)) {
    const days = (x: Window) => Math.round((Date.parse(x.endDate) - Date.parse(x.startDate)) / DAY) + 1;
    const short = (x: Window) => `${day(x.startDate, { day: "numeric", month: "short" })} to ${day(x.endDate, { day: "numeric", month: "short" })}`;
    return { title: periodText(w), now: short(w), before: short(p), inNow: `in these ${days(w)} days`, inBefore: `in the ${days(p)} days before` };
  }
  const [now, before] = [w, p].map((x) => day(x.startDate, { month: "long" }));
  return { title: day(w.startDate, { month: "long", year: "numeric" }), now, before, inNow: `in ${now}`, inBefore: `in ${before}` };
}

/** Fixed words for what the client reads; findings themselves are written for whoever fixes them. */
const CLIENT_WORDS: Record<string, [string, string]> = {
  "status:4xx": ["Links that lead nowhere", "People and Google follow these links and find no page."],
  "status:5xx": ["Pages that fail to load", "The website answers with an error, so nobody can read these pages."],
  "status:error": ["Pages that did not answer", "We could not open these addresses when we checked."],
  "redirect:loop": ["Pages that never open", "These addresses send visitors round in a circle."],
  "redirect:chain": ["Detours between pages", "Old addresses take several jumps to reach the right page, which slows visitors down."],
  "index:noindex": ["Pages hidden from Google", "These pages ask Google to leave them out. That is right for some pages, and lost visitors for others."],
  "index:nosnippet": ["Pages Google may not quote", "A setting stops Google from showing a description or using the page in AI answers."],
  "schema:invalid": ["Broken background data", "Extra details meant for Google contain a mistake, so Google ignores them."],
  "schema:dates": ["Incomplete dates in the background data", "Google cannot fully read these dates. A small fix."],
  "hreflang:non-reciprocal": ["Language versions not linked both ways", "Google may show visitors the wrong language."],
  "canonical:host": ["Two addresses for the same page", "Google has to guess which address is the real one."],
  "dup:url-variants": ["The same page at several addresses", "Google may split its attention between the copies."],
  "title:missing": ["Pages without a title", "The title is the headline people click in Google."],
  "meta:missing": ["Pages without a description", "Without a short summary, Google picks a piece of text from the page itself."],
  "content:script-only": ["Pages we received without their text", "The text is added by scripts. Google can run them, but other search and AI tools may see an empty page."],
  "h1:missing": ["Pages without a main heading", "A clear heading tells visitors and Google what the page is about."],
  "links:orphan": ["Pages nothing links to", "Visitors can't reach these pages from the rest of the website, and Google finds them late."],
};

const TOO_SMALL = "These numbers are still too small to show a trend.";

const lower = (label: string) => (/^[A-Z][a-z]/.test(label) ? label[0].toLowerCase() + label.slice(1) : label);
const clientName = (data: ReportData, profile: ClientProfile) => profile.client || siteName(data.siteUrl);

/** The first sentence: a result for the business before a visit, a visit before being shown. Only what was counted. */
export function opening(data: ReportData, client: string): { text: string; about: "goal" | "visits" | "shown" | "other" } {
  const { inNow, inBefore } = names(data);
  const than = (p: Pair) => (p.before === null ? "" : p.now === p.before ? `, the same as ${inBefore}` : `, ${p.now > p.before ? "up" : "down"} from ${n(p.before)}`);
  const goal = data.goals.find((g) => g.fromSearch.now + (g.fromSearch.before ?? 0) > 0);
  if (goal) {
    const { label, fromSearch: p } = goal;
    return { about: "goal", text: p.now === 1 ? `${label} from search ${inNow}: 1${than(p)}.` : `${n(p.now)} ${lower(label)} came from search ${inNow}${than(p)}.` };
  }
  const s = data.search;
  if (s && s.clicks.now >= SMALL_CLICKS) return { about: "visits", text: `${n(s.clicks.now)} visits came from Google ${inNow}${than(s.clicks)}.` };
  if (s?.impressions.now) return { about: "shown", text: `Google showed ${client} ${plural(s.impressions.now, "time")} ${inNow}${than(s.impressions)}.` };
  if (s) return { about: "other", text: `Google did not show ${client} ${inNow}.` };
  const h = data.health;
  if (h && !h.pages) return { about: "other", text: `The ${client} website did not open when we checked it.` };
  return { about: "other", text: h ? `We read ${plural(h.pages, "page")} and found ${h.total ? plural(h.total, "thing") : "nothing"} to put right.` : `${client} in search` };
}

/** The opening lines when nobody wrote them. Only what the numbers say, never a cause. */
export function autoSummary(data: ReportData, client: string): string {
  const s = data.search;
  if (!s) return `This report covers the health of the ${client} website. Google's search numbers were not available for it.`;
  const { clicks, impressions } = s;
  if (!impressions.now) return `Google did not show ${client} in search results in this period.`;
  const was = clicks.before === null ? "" : clicks.now === clicks.before ? ", the same as in the period before" : `, ${clicks.now > clicks.before ? "up" : "down"} from ${n(clicks.before)} in the period before`;
  const small = clicks.now < SMALL_CLICKS || impressions.now < SMALL_IMPRESSIONS ? ` ${TOO_SMALL}` : "";
  return `Google showed ${client} ${plural(impressions.now, "time")}, which led to ${plural(clicks.now, "visit")}${was}.${small}`;
}

/** The two periods as dots on their days, with the work and Google's own changes under the days they happened. */
function month(data: ReportData, called: Names, pins: { no: number; date: string }[]): string {
  const s = data.search!;
  const shown = s.clicks.now < SMALL_CLICKS;
  const total = shown ? s.impressions : s.clicks;
  const daily = shown ? data.dailyShown : data.daily;
  const step = Math.max(daily.now.length, daily.before.length) > 45 ? 7 : 1;
  const grouped = (v: number[]) => Array.from({ length: Math.ceil(v.length / step) }, (_, i) => v.slice(i * step, (i + 1) * step).reduce((a, b) => a + b, 0));
  const [now, before] = [grouped(daily.now), grouped(daily.before)];
  const wide = step === 1 ? 1 : 2;
  const columns = Math.max(now.length, before.length, step === 1 ? 26 : 13);
  const top = Math.max(...now, ...before, 1);
  const unit = unitFor(top, 15 * wide);
  const rows = Math.max(4, Math.ceil(Math.ceil(top / unit) / wide));
  const [one, many] = shown ? ["time Google showed you", "times Google showed you"] : ["visit from Google", "visits from Google"];

  // An update that ran through both periods is named once, under the one it filled most.
  const daysOf = (u: { released?: string; completed?: string }, w: Window) =>
    (Math.min(Date.parse(u.completed ?? "9999"), Date.parse(w.endDate)) - Math.max(Date.parse(u.released ?? "9999"), Date.parse(w.startDate))) / DAY + 1;

  const half = (cls: "now" | "was", name: string, sum: number, values: number[], w: Window) => {
    const at = (date: string) => Math.min(100, Math.max(0, (((Date.parse(date) - Date.parse(w.startDate)) / DAY + 0.5) / step / columns) * 100));
    const last: number[] = []; // how far each row of pins is filled
    const marks = cls === "was" ? [] : pins.map(({ no, date }) => {
      const x = at(date);
      const free = last.findIndex((l) => x - l > 8);
      const row = free < 0 ? last.length : free;
      last[row] = x;
      return `<span class="pin" style="left:${x.toFixed(1)}%;top:${row * 26}px">${no}</span>`;
    });
    const updates = [...(data.updates.rankingUpdates ?? [])].sort((a, b) => (a.released ?? "").localeCompare(b.released ?? "")).filter((u) => daysOf(u, w) > 0 && daysOf(u, w) >= daysOf(u, w === data.window ? data.previous : data.window)).map((u) => {
      const from = Math.min(97, at(u.released!)), to = Math.max(from + 3, at(u.completed && u.completed < w.endDate ? u.completed : w.endDate));
      const side = from > 45 ? "text-align:right" : `padding-left:${from.toFixed(1)}%`; // the words start or end with their line
      return `<p class="google" style="${side}"><i style="margin-left:${from > 45 ? from.toFixed(1) : 0}%;width:${(from > 45 ? to - from : ((to - from) / (100 - from)) * 100).toFixed(1)}%"></i>Google was changing how it ranks websites (${esc(u.name)})</p>`;
    });
    return `<div class="half ${cls}"><p class="count"><b>${n(sum)}</b> ${name}</p>${field(values, { unit, rows, columns, wide, cls, label: `${name}: ${plural(sum, one, many)}` })}<div class="under">${marks.length ? `<div class="pins" style="height:${last.length * 26}px">${marks.join("")}</div>` : ""}${updates.join("")}</div></div>`;
  };

  const key = [
    `Each dot is ${unit === 1 ? `one ${one}` : `${n(unit)} ${many}`}, on its ${step === 1 ? "day" : "week"}.`,
    shown ? `${s.clicks.now ? n(s.clicks.now) : "None"} of them became a visit${s.clicks.before === null ? "" : `, ${n(s.clicks.before)} ${called.inBefore}`}.` : "",
    !shown && s.clicksLastYear ? `The same days a year earlier had ${n(s.clicksLastYear)}.` : "",
  ].filter(Boolean).join(" ");
  return `<div class="month${before.length ? "" : " alone"}">${before.length ? half("was", called.before, total.before ?? 0, before, data.previous) : ""}${half("now", called.now, total.now, now, data.window)}</div>
<p class="key">${key}</p>`;
}

const was = (before: number | null) => (before === null ? "" : `<small>was ${n(before)}</small>`);

function readable(address: string): string {
  try {
    return decodeURI(address);
  } catch {
    return address;
  }
}

export function renderReport(data: ReportData, profile: ClientProfile, text: ReportText = {}): string {
  const site = siteName(data.siteUrl);
  const client = clientName(data, profile);
  const called = names(data);
  const s = data.search;
  const few = !!s && s.clicks.now < SMALL_CLICKS;
  const metric = few ? "impressions" : "clicks";
  const first = opening(data, client);
  const lead = text.summary || (first.about === "goal" ? autoSummary(data, client) : few && s.impressions.now ? TOO_SMALL : "");

  const work = data.work.map((w, i) => ({ ...w, no: i + 1 }));
  const alsoDone = (text.workDone ?? []).filter((w, i, all) => all.indexOf(w) === i && !work.some((x) => x.what === w));
  const parts: string[] = [];
  const section = (id: string, title: string, body: string) => parts.push(`<section aria-labelledby="${id}"><h2 id="${id}">${title}</h2>\n${body}\n</section>`);
  const say = (words: string) => `<p class="say">${words}</p>`;

  // --- what waits for the client: on the first page, as it is the one thing they have to do ---
  const isClient = (who = "") => !!who.trim() && [who, client].map((x) => x.trim().toLowerCase()).some((x, i, [a, b]) => a === "you" || (i ? a : b).includes(x));
  const asks = (text.nextSteps ?? []).filter((t) => isClient(t.who));
  if (asks.length) section("ask", "What we need from you", `<ul class="ask">${asks.map((t) => `<li>${esc(t.what)}</li>`).join("")}</ul>`);

  // --- what was done ---
  section("work", "What we did", work.length + alsoDone.length
    ? `<ol class="work">${work.map((w) => `<li><b class="no">${w.no}</b><p>${esc(w.what)}</p><time datetime="${w.date}">${day(w.date, { day: "numeric", month: "short" })}</time></li>`).join("")}${alsoDone.map((w) => `<li><b class="no plain"></b><p>${esc(w)}</p></li>`).join("")}</ol>`
    : say("No work was written down for this period."));

  // --- what it brought the business ---
  if (data.goals.length) {
    section("goals", "What it brought you", `<ul class="figures">${data.goals.map((g) =>
      `<li><b class="big">${n(g.all.now)}</b><p>${esc(g.label)}<small>${g.all.before === null ? "Not measured before" : `${n(g.all.before)} ${called.inBefore}`}</small><small>${n(g.fromSearch.now)} from search${g.fromSearch.before === null ? "" : `, ${n(g.fromSearch.before)} before`}</small></p></li>`).join("")}</ul>${data.goalsNotMeasured.length ? `<p class="key after">Not measured: ${esc(data.goalsNotMeasured.map(lower).join(", "))}.</p>` : ""}`);
  } else if (data.goalsNotMeasured.length) section("goals", "What it brought you", say(`${esc(data.goalsNotMeasured.join(", "))}: not measured in this period.`));

  // --- who came, and what they typed ---
  const typed = (rows: ReportRow[]) => (rows.length ? `<ul class="typed">${rows.map((q) => `<li><span>${esc(q.name)}</span><b>${n(q[metric].now)}</b>${was(q[metric].before)}</li>`).join("")}</ul>` : "");
  const key = (unit: number, fewer: boolean) =>
    `<p class="key"><span><i class="k was"></i>As many as ${called.inBefore}</span><span><i class="k now"></i>More</span>${fewer ? '<span><i class="k gone"></i>Fewer</span>' : ""}${unit > 1 ? `<span>Each dot is ${n(unit)} visits</span>` : ""}</p>`;
  let explained = false; // the key is said once
  const { brand } = data;
  if (s && !few && brand && brand.named.now + brand.other.now >= SMALL_CLICKS) {
    const { named, other, terms } = brand;
    const unit = unitFor(Math.max(named.now, other.now, named.before ?? 0, other.before ?? 0), 160);
    const group = (label: string, p: Pair, rows: ReportRow[]) => `<div><p class="big">${n(p.now)}</p><p class="what">${label}${was(p.before)}</p>${tally(p.now, p.before, unit, 11)}${typed(rows)}</div>`;
    const hidden = s.clicks.now - named.now - other.now;
    explained = named.before !== null;
    section("who", "Who came", `${explained ? key(unit, named.now < named.before! || other.now < other.before!) : ""}<div class="groups">${group("searched without your name", other, data.queries.filter((q) => !isBrand(q.name, terms)))}${group("searched for your name", named, data.queries.filter((q) => isBrand(q.name, terms)))}</div>${hidden > 0 ? `<p class="key after">Google does not say what was typed before the other ${plural(hidden, "visit")}. It hides searches that very few people make.</p>` : ""}`);
  } else if (s && data.queries.length) section("searches", few ? "Searches that showed you" : "What they typed", typed(data.queries));
  else if (s?.impressions.now) section("searches", "What they typed", say("Google keeps searches private when very few people make them, so there is no list for this period."));

  // --- where they landed ---
  if (s && data.pages.length) {
    const unit = unitFor(Math.max(...data.pages.flatMap((p) => [p[metric].now, p[metric].before ?? 0])), 150);
    const rows = data.pages.map((p) => {
      const url = URL.canParse(p.name) ? new URL(p.name) : null;
      const where = url ? (url.host.replace(/^www\./, "") === site.replace(/^www\./, "").split("/")[0] ? "" : url.host) + readable(url.pathname + url.search) : p.name;
      const title = where === "/" ? "Home page" : p.title?.split(/\s[|–—]\s/)[0]; // without the site's own name
      const done = work.filter((w) => w.url === p.name).map((w) => ` <i class="no">${w.no}</i>`).join("");
      const { now, before } = p[metric];
      return `<li><div class="name"><b>${esc(title ?? where)}</b>${done}${title && where !== "/" ? `<small>${esc(where)}</small>` : ""}</div>${tally(now, before, unit, 9)}<p class="fig"><b>${n(now)}</b>${was(before)}</p></li>`;
    });
    const fewer = data.pages.some((p) => p[metric].now < (p[metric].before ?? 0));
    section("pages", few ? "Pages Google showed" : "Where they landed", `${explained || few || data.pages[0].clicks.before === null ? "" : key(unit, fewer)}<ul class="rows">${rows.join("")}</ul>`);
  }

  // --- being seen ---
  if (s) {
    const compared = s.impressions.before !== null;
    const row = (what: string, note: string, p: { now: number; before: number | null }, show = n) =>
      `<tr><th scope="row">${what}<small>${note}</small></th><td><b>${show(p.now)}</b></td>${compared ? `<td>${p.before === null ? "<small>Not measured</small>" : show(p.before)}</td>` : ""}</tr>`;
    const one = (v: number) => (Math.round(v * 10) / 10).toFixed(1);
    const { ai, visits } = data;
    const rows = [
      few ? row("Visits from Google", "Someone clicked through to the website", s.clicks) : row("Times Google showed you", "A link to the website was on the page of results", s.impressions),
      s.position.now === null ? "" : row("Usual place in the results", "1 is the top, so lower is better", { now: s.position.now, before: s.position.before }, one),
      ai?.impressions.now ? row("Times in Google's AI answers", ai.clicks.now ? `${n(ai.clicks.now)} led to a visit, counted above as well` : "None led to a visit", ai.impressions) : "",
      visits?.fromAssistants?.now ? row("Visits from ChatGPT and other assistants", "At least. Some hide where a visit came from", visits.fromAssistants) : "",
    ];
    const not = [
      ai === null ? "Google's numbers on AI answers were not available for this period." : ai.impressions.now ? "" : "Google reported no AI answers that showed this website.",
      !visits?.fromAssistants ? "Visits from ChatGPT and other assistants were not measured." : visits.fromAssistants.now ? "" : "Google Analytics recorded no visits from ChatGPT or other assistants.",
    ].filter(Boolean).join(" ");
    section("seen", "How often you were seen", `<table><thead><tr><td></td><th scope="col">${called.now}</th>${compared ? `<th scope="col">${called.before}</th>` : ""}</tr></thead><tbody>${rows.join("")}</tbody></table>${not ? `<p class="key after">${not}</p>` : ""}`);
  } else section("seen", "How often you were seen", say("Google's search numbers were not available for this report."));

  // --- the website itself ---
  const speedLine = (m: ReportData["speed"]) => !m || "notMeasured" in m || m.note || m.mainContentMs === undefined ? ""
    : `<p class="key after">${esc(`On ${day(m.measuredAt, { day: "numeric", month: "long" })} Google opened ${new URL(m.url).pathname === "/" ? "the front page" : m.url} on a test ${m.strategy === "mobile" ? "phone" : "computer"}. The main part showed after ${seconds(m.mainContentMs)}. Google calls up to 2.5 seconds good.`)}</p>`;
  const h = data.health;
  if (!h) section("health", "The website itself", say("The website's pages were not checked for this report.") + speedLine(data.speed));
  else {
    const when = h.crawledAt && Date.parse(h.crawledAt) ? `On ${day(h.crawledAt, { day: "numeric", month: "long" })} we` : "We";
    const read = !h.pages ? `${when} tried ${plural(h.tried, "address", "addresses")} and no page opened.`
      : h.done ? `${when} read all ${plural(h.pages, "page")} we could find.` : `${when} read ${plural(h.pages, "page")} so far, out of at least ${n(h.known)}.`;
    const items = h.findings.map((f) => {
      const [title, why] = CLIENT_WORDS[f.id] ?? [f.title, f.why];
      return `<li>${f.count ? `<b class="big">${n(f.count)}</b>` : ""}<p>${esc(title)}<small>${esc(why)}</small></p></li>`;
    });
    section("health", "The website itself", say(`${read} ${items.length ? "This is what to put right." : "Nothing needs attention."}`) + (items.length ? `<ul class="figures">${items.join("")}</ul>` : "") + speedLine(data.speed));
  }

  // --- what comes next ---
  const steps = (text.nextSteps ?? []).filter((t) => !isClient(t.who));
  const one = steps.every((t) => t.who && t.who === steps[0].who) && steps[0]?.who; // one person is named once, in the heading
  const next = steps.length
    ? `<section class="next" aria-labelledby="next"><h2 id="next">${one ? `What ${esc(one)} does next` : "What happens next"}</h2><ul>${steps.map((t) => `<li>${esc(t.what)}${t.who && !one ? `<small>${esc(t.who)}</small>` : ""}</li>`).join("")}</ul></section>`
    : "";

  const sources = [
    s ? "A visit is one click on the website in Google's results. Visits, times shown, places and AI answers come from Google Search Console, which is a few days behind." : "",
    s && data.hostsLeftOut.length ? `Not counted: ${data.hostsLeftOut.map((h) => h.host).join(", ")}, which asks Google to leave it out and had no visits from search.` : "",
    data.visits ? "Results and visits from assistants come from Google Analytics, which only counts visitors who allow it." : "",
  ].filter(Boolean).join(" ");

  const colours = Object.entries(palette(/^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(profile.accent ?? "") ? profile.accent! : NO_COLOUR)).map(([k, v]) => `--${k}:${v}`).join(";");
  const body = `<article aria-labelledby="title">
<header>
<p class="top"><b>${esc(client)}</b><span>Search report, ${called.title}${profile.preparedBy ? `, by ${esc(profile.preparedBy)}` : ""}</span></p>
<h1 id="title">${esc(first.text)}</h1>
${lead ? `<p class="lead">${esc(lead)}</p>` : ""}
${s?.impressions.now ? month(data, called, work) : ""}
</header>
<div class="body">
${parts.join("\n")}
</div>
${next}
${sources ? `<footer>${sources}</footer>` : ""}
</article>`;
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Search report: ${esc(client)}, ${called.title}</title>
<style>${fontFor(body)}
:root{${colours}}${CSS}</style>
</head>
<body>
${body}
</body>
</html>
`;
}

/** For a client whose colour nobody gave. */
const NO_COLOUR = "#1d2430";

const CSS = `
* { box-sizing: border-box; }
body {
  margin: 0;
  background: #e9eaec;
  color: #16181d;
  font: 400 16px/1.5 Figtree, system-ui, -apple-system, "Segoe UI", sans-serif;
  font-variant-numeric: tabular-nums;
  text-wrap: pretty;
  -webkit-font-smoothing: antialiased;
  -webkit-print-color-adjust: exact;
  print-color-adjust: exact;
}
p, h1, h2, h3, ul, ol { margin: 0; padding: 0; }
ul, ol { list-style: none; }
b { font-weight: 650; }
small { display: block; font-size: 14px; font-weight: 400; line-height: 1.4; color: #5c626d; }
article { max-width: 860px; margin: 0 auto; background: #fff; }
header, .next { background: var(--ground); color: var(--on); }
header, .body, .next, footer { padding-left: 64px; padding-right: 64px; }

header { padding-top: 36px; padding-bottom: 44px; }
.top { display: flex; justify-content: space-between; gap: 24px; font-size: 15px; }
.top span { color: var(--soft); }
h1 {
  margin: 64px 0 24px;
  font-size: 54px;
  font-weight: 560;
  line-height: 1.04;
  letter-spacing: -0.032em;
  font-variant-numeric: proportional-nums;
  text-wrap: balance;
  overflow-wrap: anywhere;
}
.lead { max-width: 36em; font-size: 18px; }

svg { display: block; max-width: 100%; height: auto; fill: none; stroke-linecap: round; overflow: visible; }
.month { display: grid; grid-template-columns: 1fr 1fr; gap: 0 14px; margin-top: 52px; }
.month.alone { grid-template-columns: 1fr; }
.count { font-size: 15px; line-height: 1.2; }
.count b { display: block; font-size: 30px; font-weight: 560; letter-spacing: -0.02em; }
.half.was .count { color: var(--soft); }
.field { width: 100%; margin-top: 10px; }
.field .was { stroke: var(--was); }
.field .now { stroke: var(--on); }
.under { padding-top: 8px; }
.pins { position: relative; }
.pin, .no { border-radius: 50%; font-weight: 700; font-style: normal; text-align: center; }
.pin { position: absolute; width: 22px; margin-left: -11px; background: var(--on); color: var(--ground); font-size: 13px; line-height: 22px; }
.google { margin-top: 8px; font-size: 13px; line-height: 1.35; color: var(--soft); }
.google i { display: block; height: 3px; margin-bottom: 5px; border-radius: 2px; background: var(--was); }
.key { font-size: 14px; color: #5c626d; }
header .key { margin-top: 18px; color: var(--soft); }

section { padding-top: 60px; }
h2 { margin-bottom: 20px; font-size: 30px; font-weight: 600; line-height: 1.1; letter-spacing: -0.025em; }
.say { font-size: 18px; }
.big { font-size: 56px; font-weight: 560; line-height: 0.9; letter-spacing: -0.04em; font-variant-numeric: proportional-nums; }

.ask li { font-size: 24px; font-weight: 600; color: var(--mark); line-height: 1.25; letter-spacing: -0.015em; overflow-wrap: anywhere; }
.ask li + li { margin-top: 8px; }
.work li { display: grid; grid-template-columns: 24px 1fr auto; gap: 16px; align-items: baseline; padding: 7px 0; }
.work p { font-size: 18px; line-height: 1.4; overflow-wrap: anywhere; }
.work time { font-size: 15px; color: #5c626d; }
.no { display: inline-block; width: 24px; background: var(--mark); color: #fff; font-size: 14px; line-height: 24px; }
.no.plain { width: 8px; height: 8px; justify-self: center; align-self: center; }

.figures, .groups { display: grid; grid-template-columns: 1fr 1fr; gap: 32px 40px; }
.figures li { display: flex; gap: 18px; align-items: flex-start; font-weight: 600; line-height: 1.35; }
.say + .figures { margin-top: 24px; }

.body .key { display: flex; flex-wrap: wrap; gap: 4px 22px; }
.k { display: inline-block; width: 10px; height: 10px; margin-right: 7px; border-radius: 50%; }
.k.was { background: var(--pale); }
.k.now { background: var(--mark); }
.k.gone { border: 1.5px solid var(--mark); }
.key + .groups { margin-top: 26px; }
.key.after { margin-top: 24px; }
.tally .was { stroke: var(--pale); }
.tally .now { stroke: var(--mark); }
.gone { stroke: var(--mark); stroke-width: 1.2; }
.what { margin: 10px 0 18px; font-size: 18px; font-weight: 600; line-height: 1.35; }
.what small { display: inline; margin-left: 8px; }
.tally + .typed { margin-top: 22px; }
.typed li { display: flex; align-items: baseline; gap: 10px; padding: 4px 0; }
.typed span { flex: 1; overflow-wrap: anywhere; }
.typed small { min-width: 58px; text-align: right; }

.rows { margin-top: -6px; }
.key + .rows { margin-top: 10px; }
.rows li { display: grid; grid-template-columns: minmax(0, 1fr) 270px 88px; gap: 20px; align-items: center; padding: 12px 0; }
.name { line-height: 1.35; overflow-wrap: anywhere; }
.name .no { width: 20px; margin-left: 4px; font-size: 12px; line-height: 20px; vertical-align: 1px; }
.fig { line-height: 1.2; text-align: right; white-space: nowrap; }
.fig b { font-size: 22px; letter-spacing: -0.02em; }

table { width: 100%; border-collapse: collapse; }
th, td { padding: 10px 0; font-weight: 400; text-align: right; vertical-align: baseline; }
tbody th { font-weight: 600; line-height: 1.35; text-align: left; }
thead th { padding: 0; font-size: 14px; color: #5c626d; }
th[scope="col"] { width: 120px; }
td { font-size: 18px; color: #5c626d; }
td b { font-size: 22px; letter-spacing: -0.02em; color: #16181d; }

.next { margin-top: 64px; padding-top: 52px; padding-bottom: 56px; }
.next ul { display: grid; grid-template-columns: 1fr 1fr; gap: 24px 40px; }
.next li { font-size: 20px; font-weight: 500; line-height: 1.35; overflow-wrap: anywhere; }
.next small { margin-top: 4px; font-size: 15px; color: var(--soft); }
footer { padding-top: 28px; padding-bottom: 48px; font-size: 13px; color: #5c626d; }

@media (max-width: 640px) {
  header, .body, .next, footer { padding-left: 20px; padding-right: 20px; }
  header { padding-top: 22px; padding-bottom: 32px; }
  .top { flex-direction: column; gap: 0; }
  h1 { margin: 44px 0 18px; font-size: 38px; }
  .lead, .say, .work p, .next li { font-size: 17px; }
  .ask li { font-size: 21px; }
  .month, .figures, .groups, .next ul { grid-template-columns: minmax(0, 1fr); gap: 28px; }
  .month { margin-top: 36px; }
  section { padding-top: 48px; }
  h2 { font-size: 26px; }
  .rows li { grid-template-columns: minmax(0, 1fr) auto; gap: 8px 16px; }
  .rows .tally { grid-row: 2; grid-column: 1 / -1; }
  th[scope="col"] { width: 84px; }
  .next { margin-top: 48px; padding-top: 40px; padding-bottom: 44px; }
}

@page { size: A4; margin: 14mm 0; }
@page :first { margin-top: 0; }
@media print {
  body { background: #fff; font-size: 11pt; }
  article { max-width: none; }
  header, .body, .next, footer { padding-left: 16mm; padding-right: 16mm; }
  header { padding-top: 12mm; padding-bottom: 9mm; }
  h1 { margin-top: 12mm; font-size: 50px; }
  .month { margin-top: 9mm; }
  h2 { margin-bottom: 4mm; break-after: avoid; }
  section { padding-top: 11mm; break-inside: avoid; }
  li, tr, .month { break-inside: avoid; }
  .rows li { padding: 7px 0; }
  th, td { padding: 6px 0; }
  .key + .groups { margin-top: 20px; }
  .next { margin-top: 12mm; padding-top: 10mm; padding-bottom: 11mm; }
  footer { padding-top: 6mm; padding-bottom: 0; }
}
`;
