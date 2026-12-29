import type { ClientProfile } from "./clients.js";
import type { Pair, ReportData, ReportRow, Window } from "./clientreport.js";

/**
 * The client report as one printable HTML file: no scripts, no outside files, so it can be mailed, printed to PDF or
 * opened years later. The reader is the client, not the marketer, so words are plain, a missing number is said in a
 * sentence, and what only the marketer needs to know stays in the tool's answer.
 */
export interface ReportText {
  summary?: string;
  workDone?: string[];
  nextSteps?: { what: string; who?: string }[];
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const n = (x: number) => new Intl.NumberFormat("en-GB").format(x);
const plural = (x: number, one: string, many = `${one}s`) => `${n(x)} ${x === 1 ? one : many}`;
const day = (d: string, opts: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat("en-GB", { ...opts, timeZone: "UTC" }).format(new Date(d));

export function periodText({ startDate: a, endDate: b }: Window): string {
  const full: Intl.DateTimeFormatOptions = { day: "numeric", month: "long", year: "numeric" };
  const start = a.slice(0, 7) === b.slice(0, 7) ? { day: "numeric" as const } : a.slice(0, 4) === b.slice(0, 4) ? { day: "numeric" as const, month: "long" as const } : full;
  return `${day(a, start)} to ${day(b, full)}`;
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
  "hreflang:non-reciprocal": ["Language versions not linked both ways", "Google may show visitors the wrong language."],
  "canonical:host": ["Two addresses for the same page", "Google has to guess which address is the real one."],
  "dup:url-variants": ["The same page at several addresses", "Google may split its attention between the copies."],
  "title:missing": ["Pages without a title", "The title is the headline people click in Google."],
  "meta:missing": ["Pages without a description", "Without a short summary, Google picks a piece of text from the page itself."],
  "h1:missing": ["Pages without a main heading", "A clear heading tells visitors and Google what the page is about."],
  "links:orphan": ["Pages nothing links to", "Visitors can't reach these pages from the rest of the website, and Google finds them late."],
};

function change(p: Pair): string {
  if (p.before === null) return "Nothing earlier to compare with";
  const d = p.now - p.before;
  return d === 0 ? `Same as before (${n(p.before)})` : `${d > 0 ? "Up" : "Down"} ${n(Math.abs(d))} (was ${n(p.before)})`;
}

const stat = (label: string, value: string, delta: string, explain: string) =>
  `<div class="stat-item"><dt>${esc(label)}</dt><dd class="stat-value">${value}</dd><dd class="stat-delta">${esc(delta)}</dd><dd class="stat-explain">${esc(explain)}</dd></div>`;

const section = (id: string, title: string, body: string) =>
  `<section class="section" aria-labelledby="${id}"><h2 id="${id}">${title}</h2>\n${body}\n</section>`;

const empty = (text: string) => `<p class="empty-note">${text}</p>`;

function table(first: string, rows: ReportRow[], id: string, name: (r: ReportRow) => string): string {
  const body = rows.map((r) => {
    const d = r.clicks.before === null ? null : r.clicks.now - r.clicks.before;
    return `<tr><td>${name(r)}</td><td class="num">${n(r.clicks.now)}</td><td class="num">${n(r.impressions.now)}</td>${d === null ? "" : `<td class="num">${d > 0 ? "+" : d < 0 ? "-" : ""}${n(Math.abs(d))}</td>`}</tr>`;
  });
  const change = rows[0].clicks.before === null ? "" : '<th scope="col" class="num">Clicks, change</th>';
  return `<div class="table-wrap"><table class="data-table" aria-labelledby="${id}"><thead><tr><th scope="col">${first}</th><th scope="col" class="num">Clicks</th><th scope="col" class="num">Times shown</th>${change}</tr></thead><tbody>${body.join("")}</tbody></table></div>`;
}

/** Clicks per day: this period as the accent line, the one before as a dashed grey one, both named at their end. */
function chart(data: ReportData): string {
  const { now, before } = data.daily;
  const top = Math.max(...now, ...before);
  const step = [1, 2, 5].flatMap((k) => [k, k * 10, k * 100, k * 1000, k * 10000]).sort((a, b) => a - b).find((k) => k * 4 >= top) ?? Math.ceil(top / 4);
  const max = step * Math.max(1, Math.ceil(top / step));
  const [x0, x1, y0, y1] = [34, 384, 174, 18];
  const days = Math.max(now.length, before.length, 2);
  const x = (i: number) => x0 + ((x1 - x0) * i) / (days - 1);
  const y = (v: number) => y0 - ((y0 - y1) * v) / max;
  const line = (v: number[]) => v.map((c, i) => `${x(i).toFixed(1)},${y(c).toFixed(1)}`).join(" ");
  const sum = (v: number[]) => v.reduce((a, b) => a + b, 0);

  const ticks = Array.from({ length: max / step + 1 }, (_, i) => i * step)
    .map((v) => `<line x1="${x0}" x2="${x1}" y1="${y(v)}" y2="${y(v)}" stroke="${v ? "#e4e0d9" : "#bdb7ae"}"/><text x="${x0 - 7}" y="${y(v) + 4}" text-anchor="end">${n(v)}</text>`);
  const start = Date.parse(data.window.startDate);
  const marks = [0, 0.25, 0.5, 0.75, 1].map((f) => Math.round(f * (now.length - 1)));
  const dates = [...new Set(marks)].map((i, k, all) =>
    `<text x="${x(i).toFixed(1)}" y="196" text-anchor="${k === 0 ? "start" : k === all.length - 1 ? "end" : "middle"}">${day(new Date(start + i * 86_400_000).toISOString(), { day: "numeric", month: "short" })}</text>`
  );

  // Two labels of two lines each: keep them apart, in the order in which the lines end.
  const ends = [y(now.at(-1)!), before.length ? y(before.at(-1)!) : 0];
  let labels = [...ends];
  if (before.length && Math.abs(ends[0] - ends[1]) < 38) {
    const mid = Math.min(Math.max((ends[0] + ends[1]) / 2, 42), 146);
    const nowOnTop = ends[0] <= ends[1];
    labels = nowOnTop ? [mid - 19, mid + 19] : [mid + 19, mid - 19];
  }
  const label = (at: number, name: string, clicks: number, strong: boolean) =>
    `<text x="394" y="${(at - 2).toFixed(1)}" font-size="13" font-weight="600" fill="${strong ? "#1a1917" : "#57534e"}">${name}</text><text x="394" y="${(at + 13).toFixed(1)}">${plural(clicks, "click")}</text>`;

  return `<figure class="chart"><svg viewBox="0 0 490 206" role="img" aria-labelledby="chart-t chart-d" xmlns="http://www.w3.org/2000/svg">
<title id="chart-t">Clicks from Google per day, ${periodText(data.window)}</title>
<desc id="chart-d">${plural(sum(now), "click")} in this period, at most ${n(Math.max(...now))} in a day.${before.length ? ` ${plural(sum(before), "click")} in the period before, at most ${n(Math.max(...before))} in a day.` : ""}</desc>
<g fill="#57534e" stroke-width="1" font-size="12">${[...ticks, ...dates].join("").replace(/<text/g, '<text stroke="none"')}</g>
${before.length ? `<polyline fill="none" stroke="#8a857e" stroke-width="1.6" stroke-dasharray="4 3" stroke-linejoin="round" points="${line(before)}"/>` : ""}
<polyline class="chart-current" fill="none" stroke-width="2.4" stroke-linejoin="round" stroke-linecap="round" points="${line(now)}"/>
<circle class="chart-current-dot" cx="${x(now.length - 1).toFixed(1)}" cy="${ends[0].toFixed(1)}" r="3.8"/>
<g fill="#57534e" font-size="12">${label(labels[0], "This period", data.search!.clicks.now, true)}${before.length ? label(labels[1], "Before", data.search!.clicks.before ?? sum(before), false) : ""}</g>
</svg></figure>`;
}

function readable(path: string): string {
  try {
    return decodeURI(path);
  } catch {
    return path;
  }
}

const SMALL_CLICKS = 10;
const SMALL_IMPRESSIONS = 100;

/** The opening lines when nobody wrote them. Only what the numbers say, never a cause. */
export function autoSummary(data: ReportData, client: string): string {
  const s = data.search;
  if (!s) return `This report covers the health of the ${client} website. Google's search numbers were not available for it.`;
  const { clicks, impressions } = s;
  if (!impressions.now) return `Google did not show ${client} in search results in this period.`;
  const was = clicks.before === null ? "" : clicks.now === clicks.before ? ", the same as in the period before" : `, ${clicks.now > clicks.before ? "up" : "down"} from ${n(clicks.before)} in the period before`;
  const small = clicks.now < SMALL_CLICKS || impressions.now < SMALL_IMPRESSIONS ? " These numbers are still too small to show a trend." : "";
  return `Google showed ${client} ${plural(impressions.now, "time")}, which led to ${plural(clicks.now, "click")}${was}.${small}`;
}

export function renderReport(data: ReportData, profile: ClientProfile, text: ReportText = {}): string {
  const site = data.siteUrl.replace(/^sc-domain:|^https?:\/\//g, "").replace(/\/$/, "");
  const client = profile.client || site;
  const s = data.search;
  const accent = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(profile.accent ?? "") ? profile.accent! : "#8f4722";
  const parts: string[] = [];

  parts.push(section("summary", "The short version", `<p class="summary-text">${esc(text.summary || autoSummary(data, client))}</p>`));

  // --- search results ---
  if (s) {
    const enough = s.clicks.now >= SMALL_CLICKS;
    const pos = (v: number | null) => (v === null ? null : Math.round(v * 10) / 10);
    const [p, was] = [pos(s.position.now), pos(s.position.before)];
    const moved = p === null || was === null || s.clicks.before === null ? "Nothing earlier to compare with"
      : p === was ? `Same as before (${was})` : `${p < was ? "Better" : "Lower"} by ${Math.abs(p - was).toFixed(1)} (was ${was})`;
    const updates = data.updates.rankingUpdates ?? [];
    parts.push(section("clicks", "Clicks from Google", [
      enough ? chart(data) : empty("There are too few clicks to draw a useful line yet."),
      `<dl class="stats">${stat("Clicks", n(s.clicks.now), change(s.clicks), "Times someone went from Google to the website.")}${stat("Times shown", n(s.impressions.now), change(s.impressions), "How often a link to the website appeared in Google.")}${p === null ? "" : stat("Average position", String(p), moved, "Typical place in the results. Lower is closer to the top.")}</dl>`,
      s.clicksLastYear !== null && s.clicksLastYear > 0 ? `<p class="quiet-note">In the same days a year earlier: ${plural(s.clicksLastYear, "click")}.</p>` : "",
      data.brand && data.brand.named.now + data.brand.other.now >= SMALL_CLICKS
        ? `<p class="quiet-note">Where Google names the search, ${plural(data.brand.named.now, "click")} came from people who looked for the business by name and ${n(data.brand.other.now)} from people who did not${data.brand.other.before === null ? "" : ` (${n(data.brand.other.before)} before)`}.</p>`
        : "",
      ...updates.map((u) => `<aside class="note" aria-label="Google update">Google was rolling out its ${esc(u.name)} ${u.completed ? `from ${periodText({ startDate: u.released!, endDate: u.completed })}` : `from ${day(u.released!, { day: "numeric", month: "long", year: "numeric" })}, and it had not finished when this report was made`}. Part of any change may come from that.</aside>`),
    ].join("\n")));
  } else {
    parts.push(section("clicks", "Clicks from Google", empty("Google's search numbers were not available for this report.")));
  }

  // --- results for the business ---
  if (data.goals.length) {
    const rows = data.goals.map((g) => `<tr><td>${esc(g.label)}</td><td class="num">${n(g.all.now)}</td><td class="num">${n(g.fromSearch.now)}</td><td class="num">${g.all.before === null ? "Not measured" : n(g.all.before)}</td></tr>`);
    parts.push(section("goals", "What it brought the business", `<div class="table-wrap"><table class="data-table" aria-labelledby="goals"><thead><tr><th scope="col">Result</th><th scope="col" class="num">This period</th><th scope="col" class="num">Of these, from search engines</th><th scope="col" class="num">Period before</th></tr></thead><tbody>${rows.join("")}</tbody></table></div>`));
  }

  // --- work ---
  const work = [...data.work.map((w) => w.what), ...(text.workDone ?? [])].filter((w, i, all) => all.indexOf(w) === i);
  parts.push(section("work", "What we did", work.length ? `<ul class="work-list">${work.map((w) => `<li>${esc(w)}</li>`).join("")}</ul>` : empty("No work was recorded for this period.")));

  // --- searches and pages ---
  if (s) {
    parts.push(section("searches", "What people searched for", data.queries.length
      ? table("Search", data.queries, "searches", (r) => esc(r.name))
      : empty("Google keeps searches private when very few people make them, so there is no list for this period.")));
    if (data.pages.length) {
      const name = (r: ReportRow) => {
        const url = URL.canParse(r.name) ? new URL(r.name) : null;
        const where = url ? (url.host.replace(/^www\./, "") === site.split("/")[0] ? "" : url.host) + readable(url.pathname) : r.name;
        const title = url?.pathname === "/" && !url.search && where === "/" ? "Home page" : r.title;
        return title && where !== "/" ? `${esc(title)} <span class="page-path">${esc(where)}</span>` : esc(title ?? where);
      };
      parts.push(section("pages", "Pages that brought people in", table("Page", data.pages, "pages", name)));
    }
  }

  // --- AI answers ---
  const ai: string[] = [];
  if (data.ai?.impressions.now) {
    ai.push(stat("Shown in Google's AI answers", n(data.ai.impressions.now), change(data.ai.impressions), "Times AI Overviews or AI Mode showed a link to the website."));
    ai.push(stat("Clicks from them", n(data.ai.clicks.now), change(data.ai.clicks), "Already part of the clicks from Google above."));
  }
  if (data.visits?.fromAssistants.now) ai.push(stat("Visits from AI assistants", n(data.visits.fromAssistants.now), change(data.visits.fromAssistants), "From ChatGPT, Perplexity and others. Some hide where a visit came from, so this is the least it can be."));
  const said = [
    data.ai === null ? "Google's numbers on AI answers were not available for this period." : data.ai.impressions.now ? "Google does not say which questions these were." : "Google reported no AI answers that showed this website in this period.",
    data.visits === null ? "Visits from ChatGPT and other assistants were not measured." : data.visits.fromAssistants.now ? "" : "Google Analytics recorded no visits from ChatGPT or other assistants.",
  ].filter(Boolean).join(" ");
  parts.push(section("ai", "In AI answers", ai.length ? `<dl class="stats">${ai.join("")}</dl><p class="quiet-note">${said}</p>` : empty(said)));

  // --- health ---
  const h = data.health;
  if (!h) parts.push(section("health", "Health of the website", empty("The website's pages were not checked for this report.")));
  else {
    const read = h.done ? `We read all ${plural(h.pages, "page")} we could find.` : `We read ${plural(h.pages, "page")} so far, out of at least ${n(h.known)} addresses, so this is a sample.`;
    const status = h.total ? `${h.total} ${h.total === 1 ? "thing needs" : "things need"} attention.` : "We found nothing that needs attention.";
    const items = h.findings.map((f) => {
      const [title, why] = CLIENT_WORDS[f.id] ?? [f.title, f.why];
      return `<li class="issue"><div class="issue-head"><span class="issue-title">${esc(title)}</span>${f.count ? `<span class="issue-count">${plural(f.count, "page")}</span>` : ""}</div><p>${esc(why)}</p></li>`;
    });
    parts.push(section("health", "Health of the website", `<p class="lead-status">${read} ${status}</p>${items.length ? `<ul class="issues">${items.join("")}</ul>` : ""}`));
  }

  // --- next ---
  if (text.nextSteps?.length) {
    parts.push(section("next", "What happens next", `<ol class="steps">${text.nextSteps.map((t) => `<li><span>${esc(t.what)}</span>${t.who ? `<span class="step-owner">${esc(t.who)}</span>` : ""}</li>`).join("")}</ol>`));
  }

  const sources = [
    s || data.ai ? "Clicks, times shown, positions and AI answers come from Google Search Console." : "",
    data.visits ? "Visits and results come from Google Analytics, which only counts visitors who allow it." : "",
    h ? "The health check comes from reading the website's own pages." : "",
  ].filter(Boolean).join(" ");
  const caveat = s ? "Google's search numbers arrive about 2 days late, and Google hides searches made by very few people, so the tables do not add up to the totals." : "";

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Search report: ${esc(client)}, ${periodText(data.window)}</title>
<style>:root{--accent:${accent}}${CSS}</style>
</head>
<body>
<article class="report" aria-labelledby="title">
<header class="report-head">
<p class="eyebrow">Search report</p>
<h1 id="title">${esc(client)}</h1>
<dl class="meta"><div><dt>Website</dt><dd>${esc(site)}</dd></div><div><dt>Period</dt><dd>${periodText(data.window)}${s?.clicks.before === null || !s ? "" : `, compared with ${periodText(data.previous)}`}</dd></div>${profile.preparedBy ? `<div><dt>Prepared by</dt><dd>${esc(profile.preparedBy)}</dd></div>` : ""}</dl>
</header>
${parts.join("\n")}
<footer class="small-print"><h2>Where the numbers come from</h2><p>${sources} ${caveat}</p></footer>
</article>
</body>
</html>
`;
}

const CSS = `
:root {
  --ink: #1a1917;
  --muted: #57534e;
  --rule: #d6d2cb;
  --rule-soft: #eae7e1;
  --paper: #ffffff;
  --canvas: #f4f2ee;
  --font-serif: "Iowan Old Style", "Palatino Linotype", "Book Antiqua", Georgia, serif;
  --font-sans: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
}
* { box-sizing: border-box; }
body {
  margin: 0;
  padding: 36px 20px 64px;
  background: var(--canvas);
  color: var(--ink);
  font-family: var(--font-sans);
  font-size: 15px;
  line-height: 1.55;
  -webkit-font-smoothing: antialiased;
}
.report {
  max-width: 720px;
  margin: 0 auto 48px;
  padding: 44px 52px;
  background: var(--paper);
  border: 1px solid var(--rule);
}
.report-head {
  padding-top: 16px;
  border-top: 3px solid var(--accent);
}
.eyebrow, .meta dt, .small-print h2 {
  margin: 0 0 3px;
  font-family: var(--font-sans);
  font-size: 0.72rem;
  font-weight: 600;
  letter-spacing: 0.07em;
  text-transform: uppercase;
  color: var(--muted);
}
.eyebrow { margin-bottom: 6px; }
h1 {
  margin: 0 0 20px;
  font-family: var(--font-serif);
  font-size: 1.85rem;
  font-weight: 400;
  line-height: 1.2;
  letter-spacing: -0.01em;
}
h2 {
  margin: 0 0 12px;
  font-family: var(--font-serif);
  font-size: 1.15rem;
  font-weight: 600;
  line-height: 1.3;
}
p { margin: 0 0 10px; }
p:last-child { margin-bottom: 0; }
.meta {
  display: grid;
  grid-template-columns: 1.15fr 1.35fr 0.7fr;
  gap: 12px 20px;
  margin: 0;
  padding-top: 14px;
  border-top: 1px solid var(--rule);
}
.meta dd {
  margin: 0;
  font-size: 0.875rem;
  overflow-wrap: anywhere;
}
.section {
  margin-top: 28px;
  padding-top: 22px;
  border-top: 1px solid var(--rule-soft);
}
.summary-text {
  padding-left: 16px;
  border-left: 3px solid var(--accent);
  font-family: var(--font-serif);
  font-size: 1.08rem;
  line-height: 1.6;
}
.chart { margin: 0 0 18px; }
.chart svg { display: block; width: 100%; height: auto; }
.chart-current {
  stroke: var(--accent);
  stroke: color-mix(in srgb, var(--accent) 84%, var(--ink));
}
.chart-current-dot {
  fill: var(--accent);
  fill: color-mix(in srgb, var(--accent) 84%, var(--ink));
}
.stats {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 16px 24px;
  margin: 0;
  font-variant-numeric: tabular-nums;
}
.chart + .stats, .empty-note + .stats {
  margin-top: 16px;
  padding-top: 14px;
  border-top: 1px solid var(--rule-soft);
}
.stat-item dt { margin-bottom: 2px; font-size: 0.78rem; font-weight: 600; color: var(--muted); }
.stat-value { margin: 0 0 2px; font-family: var(--font-serif); font-size: 1.55rem; line-height: 1.2; }
.stat-delta { margin: 0 0 6px; font-size: 0.8125rem; font-weight: 600; }
.stat-explain { margin: 0; font-size: 0.8125rem; line-height: 1.45; color: var(--muted); }
.note {
  margin: 24px 0 0;
  padding: 12px 0 12px 14px;
  border-left: 2px solid var(--muted);
  font-size: 0.875rem;
}
.quiet-note, .empty-note { margin: 12px 0 0; font-size: 0.875rem; color: var(--muted); }
.empty-note { margin-top: 0; }
.table-wrap { overflow-x: auto; }
.data-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 0.875rem;
  font-variant-numeric: tabular-nums;
}
.data-table th {
  padding: 0 6px 8px;
  border-bottom: 1.5px solid var(--ink);
  font-size: 0.75rem;
  font-weight: 600;
  text-align: left;
  vertical-align: bottom;
  color: var(--muted);
}
.data-table td {
  padding: 8px 6px;
  border-bottom: 1px solid var(--rule-soft);
  vertical-align: top;
}
.data-table th:first-child, .data-table td:first-child { padding-left: 0; }
.data-table th:last-child, .data-table td:last-child { padding-right: 0; }
.data-table .num { text-align: right; }
.data-table td.num { white-space: nowrap; }
.page-path { display: block; font-size: 0.78rem; color: var(--muted); overflow-wrap: anywhere; }
.lead-status { margin: 0 0 14px; font-weight: 600; }
.issues, .work-list, .steps { margin: 0; padding: 0; list-style: none; }
.issue { padding: 10px 0; border-top: 1px solid var(--rule-soft); }
.issue-head {
  display: flex;
  justify-content: space-between;
  align-items: baseline;
  gap: 12px;
  margin-bottom: 4px;
}
.issue-title { font-weight: 600; }
.issue-count { font-size: 0.8125rem; font-variant-numeric: tabular-nums; white-space: nowrap; color: var(--muted); }
.issue p { font-size: 0.875rem; color: var(--muted); }
.work-list { padding-left: 18px; list-style: disc; }
.work-list li { margin-bottom: 6px; }
.work-list li:last-child { margin-bottom: 0; }
.steps { counter-reset: step; }
.steps li {
  counter-increment: step;
  display: grid;
  grid-template-columns: 22px 1fr auto;
  gap: 4px 16px;
  align-items: baseline;
  padding: 9px 0;
  border-top: 1px solid var(--rule-soft);
}
.steps li::before { content: counter(step) "."; font-weight: 600; font-variant-numeric: tabular-nums; }
.step-owner { font-size: 0.78rem; font-weight: 600; white-space: nowrap; color: var(--muted); }
.small-print {
  margin-top: 28px;
  padding-top: 18px;
  border-top: 1px solid var(--rule);
  font-size: 0.8125rem;
  line-height: 1.5;
  color: var(--muted);
}
.small-print h2 { margin-bottom: 8px; }
@media (max-width: 640px) {
  body { padding: 0; background: var(--paper); }
  .report { margin: 0; padding: 24px 16px 32px; border: 0; }
  h1 { font-size: 1.5rem; }
  .meta, .stats { grid-template-columns: 1fr; gap: 12px; }
  .stat-item + .stat-item { padding-top: 12px; border-top: 1px solid var(--rule-soft); }
  .steps li { grid-template-columns: 22px 1fr; }
  .step-owner { grid-column: 2; }
}
@page { size: A4; margin: 15mm 16mm 17mm; }
@media print {
  body {
    padding: 0;
    background: #ffffff;
    font-size: 9.5pt;
    line-height: 1.45;
    -webkit-print-color-adjust: exact;
    print-color-adjust: exact;
  }
  .report { max-width: none; margin: 0; padding: 0; border: 0; }
  .section { margin-top: 16pt; padding-top: 12pt; }
  h1, h2 { break-after: avoid; }
  .chart, .stats, .note, .issue, .steps li, .small-print, tr { break-inside: avoid; }
  thead { display: table-header-group; }
}
`;
