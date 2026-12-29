import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import fake from "../test-support/fake-google.cjs";

const { writeSiteJson } = await import("../dist/cache.js");
const { reportWindows, collectReport } = await import("../dist/clientreport.js");
const { renderReport, autoSummary, periodText } = await import("../dist/reporthtml.js");
const { saveProfile, loadProfile, isBrand, brandTerms, loadWork } = await import("../dist/clients.js");
const { register } = await import("../dist/tools/report.js");
fake.signIn();

const tools = {};
register({ registerTool: (name, _, handler) => (tools[name] = handler) }, { resolveSite: (siteUrl) => ({ siteUrl }) });
const call = async (name, args) => {
  const result = await tools[name](args);
  if (result.isError) throw new Error(result.content[0].text);
  return JSON.parse(result.content[0].text);
};
const nothing = async () => new Response("", { status: 404 });
globalThis.fetch = nothing;
afterEach(() => (fake.state.api = () => ({})));

const SITE = "https://harbourstreetbakery.test/";
const page = (p) => `${SITE}${p}`;

/** Google's answers for a small bakery: `now` is November 2026, `was` October, plus the year before. */
function bakery(url, body) {
  if (url.includes("/searchAnalytics/query")) {
    const at = body.startDate === "2026-11-01" ? "now" : body.startDate === "2026-10-01" ? "was" : "yearAgo";
    if (JSON.stringify(body).includes("generativeAi")) return { rows: at === "now" ? [{ clicks: 6, impressions: 240 }] : [{ clicks: 2, impressions: 90 }] };
    const totals = { now: [214, 6120, 14.2], was: [163, 5010, 16.8], yearAgo: [97, 2900, 21] }[at];
    const row = (keys, clicks, impressions) => ({ keys, clicks, impressions });
    if (body.dimensions?.includes("date")) {
      return { rows: Array.from({ length: 30 }, (_, i) => row([`${body.startDate.slice(0, 8)}${String(i + 1).padStart(2, "0")}`], Math.round(totals[0] / 30 + 3 * Math.sin(i)), 200)) };
    }
    if (body.dimensions?.includes("query")) {
      return { rows: at === "now"
        ? [row(["harbour street bakery"], 61, 190), row(["sourdough near me"], 34, 900), row(["birthday cake <order>"], 22, 640)]
        : [row(["harbour street bakery"], 58, 180), row(["sourdough near me"], 12, 700)] };
    }
    if (body.dimensions?.includes("page")) {
      return { rows: at === "now" ? [row([page("")], 92, 2100), row([page("birthday-cakes")], 55, 1900)] : [row([page("")], 88, 2000), row([page("birthday-cakes")], 21, 900)] };
    }
    return { rows: [{ clicks: totals[0], impressions: totals[1], position: totals[2] }] };
  }
  if (url.includes(":runReport")) {
    const now = body.dateRanges[0].startDate === "2026-11-01";
    const dims = body.dimensions.map((d) => d.name);
    const rows = body.dimensionFilter ? [[[], now ? 9 : 3]]
      : dims.includes("eventName") ? [[["order_form", "Organic Search"], now ? 11 : 6], [["order_form", "Direct"], 4], [["scroll", "Direct"], 0]]
      : [[["Organic Search"], now ? 190 : 150], [["Direct"], 80]];
    return {
      dimensionHeaders: dims.map((name) => ({ name })), metricHeaders: body.metrics,
      rows: rows.map(([d, v]) => ({ dimensionValues: d.map((value) => ({ value })), metricValues: [{ value: String(v) }] })),
    };
  }
  return {};
}

test("a running month is compared with the same number of days", () => {
  assert.deepEqual(reportWindows({ month: "2026-12" }, "2026-12-10"), {
    window: { startDate: "2026-12-01", endDate: "2026-12-10" },
    previous: { startDate: "2026-11-01", endDate: "2026-11-10" },
  });
  // A finished month against the whole month before, whatever their lengths.
  assert.deepEqual(reportWindows({ month: "2026-03" }, "2026-12-10").previous, { startDate: "2026-02-01", endDate: "2026-02-28" });
  // 30 days of March have no 30 February to match.
  assert.equal(reportWindows({ month: "2026-03" }, "2026-03-30").previous.endDate, "2026-02-28");
  assert.deepEqual(reportWindows({ days: 7 }, "2026-12-10"), {
    window: { startDate: "2026-12-04", endDate: "2026-12-10" },
    previous: { startDate: "2026-11-27", endDate: "2026-12-03" },
  });
  assert.throws(() => reportWindows({ month: "2027-01" }, "2026-12-10"), /no numbers for 2027-01 yet/);
  assert.equal(periodText({ startDate: "2025-12-15", endDate: "2026-01-11" }), "15 December 2025 to 11 January 2026");
});

test("brand searches match without spaces or accents, and a short domain name is not guessed", () => {
  assert.ok(isBrand("Harbour Street Bakery hours", ["harbourstreetbakery"]));
  assert.ok(isBrand("café nero", ["Cafe Nero"]));
  assert.ok(!isBrand("bakery near me", ["harbourstreetbakery"]));
  assert.deepEqual(brandTerms("https://www.abc.test/"), { terms: [], guessed: true });
});

test("the report joins searches, business results, work and AI, and escapes what others wrote", async () => {
  fake.state.api = bakery;
  await call("client_profile", {
    siteUrl: SITE, client: "Harbour Street Bakery & Co", preparedBy: "Sam <script>", accent: "#1a5fb4", gaPropertyId: "123",
    brandTerms: ["harbour street"], goals: [{ event: "order_form", label: "Cake orders" }],
  });
  await call("work_log", { siteUrl: SITE, add: [{ date: "2026-11-05", what: "New birthday cake page" }, { date: "2026-08-01", what: "Too old for this report" }] });
  writeSiteJson(SITE, "crawl-state.json", { done: true, frontier: [], lastRunAt: "x" });
  writeSiteJson(SITE, "crawl.json", Object.fromEntries(["", "birthday-cakes"].map((p) => [page(p), {
    url: page(p), finalUrl: page(p), status: 200, contentType: "text/html", title: p ? "Birthday cakes" : null, canonical: page(p), indexable: true,
    redirectChain: [], internalLinks: [page("birthday-cakes")], hreflang: [],
  }])));

  const preview = await call("client_report", { siteUrl: SITE, month: "2026-11", preview: true });
  assert.equal(preview.file, undefined);
  assert.match(preview.suggestedSummary, /6,120 times, which led to 214 clicks, up from 163/);
  assert.deepEqual(preview.goals, [{ label: "Cake orders", all: { now: 15, before: 10 }, fromSearch: { now: 11, before: 6 } }]);
  assert.deepEqual(preview.brand.named, { now: 61, before: 58 });
  assert.deepEqual(preview.visits.fromAssistants, { now: 9, before: 3 });
  assert.equal(preview.search.clicksLastYear, 97);
  assert.equal(preview.daily, undefined, "the daily series is for the chart, not for the conversation");

  const made = await call("client_report", {
    siteUrl: SITE, month: "2026-11", workDone: ["Shorter page titles"],
    nextSteps: [{ what: "Send photos of the new cakes", who: "Harbour Street Bakery" }],
  });
  assert.equal(path.dirname(made.file), path.join(fake.home, "reports"));
  const html = fs.readFileSync(made.file, "utf8");
  if (process.env.KEEP_REPORT) fs.copyFileSync(made.file, process.env.KEEP_REPORT);
  for (const text of ["Harbour Street Bakery &#38; Co", "Cake orders", "New birthday cake page", "Shorter page titles", "Send photos", "Birthday cakes <span", "<td>Home page</td>", "birthday cake &#60;order&#62;", "#1a5fb4", "a year earlier: 97 clicks"]) {
    assert.ok(html.includes(text), text);
  }
  assert.ok(!html.includes("<script"));
  assert.ok(!html.includes("Too old"));
  assert.ok(!/undefined|NaN|null/.test(html));
});

test("what was not measured is said, and never shown as zero", async () => {
  const site = "https://empty.test/";
  fake.state.api = (url) => {
    if (url.includes("/searchAnalytics/query")) throw new Error("User does not have sufficient permission");
    return {};
  };
  const data = await collectReport(site, { days: 28 });
  assert.equal(data.search, null);
  assert.equal(data.visits, null);
  assert.equal(data.health, null);
  assert.ok(data.missing.some((m) => /Search Console could not be read: .*permission/.test(m)));
  const html = renderReport(data, {});
  assert.match(html, /search numbers were not available/);
  assert.match(html, /were not checked for this report/);
  assert.ok(!html.includes('class="stat-value"'));
  assert.match(autoSummary(data, "Empty"), /not available/);
});

test("a new site has nothing to compare with instead of endless growth", async () => {
  const { startDate } = reportWindows({ days: 7 }).window;
  fake.state.api = (url, body) => (url.includes("/searchAnalytics/query") && body.startDate === startDate && !body.dimensions?.length ? { rows: [{ clicks: 3, impressions: 40, position: 30 }] } : {});
  const data = await collectReport("https://new.test/", { days: 7 });
  assert.deepEqual(data.search.clicks, { now: 3, before: null });
  const html = renderReport(data, {});
  assert.ok(!/Up 3/.test(html));
  assert.match(html, /too few clicks to draw/);
});

test("work is logged once, removed exactly, and stays with its own site", async () => {
  const a = "https://a.test/", b = "https://b.test/";
  await call("work_log", { siteUrl: a, add: [{ what: "Rewrote titles", date: "2026-11-01" }] });
  await call("work_log", { siteUrl: a, add: [{ what: "Rewrote titles", date: "2026-11-01" }] });
  assert.equal(loadWork(a).length, 1);
  assert.equal(loadWork(b).length, 0);
  await assert.rejects(call("work_log", { siteUrl: a, remove: { what: "Rewrote", date: "2026-11-01" } }), /No entry/);
  assert.equal((await call("work_log", { siteUrl: a, remove: { what: "Rewrote titles", date: "2026-11-01" } })).total, 0);
  // The same site written another way is the same client; a folder of its own is not.
  saveProfile("sc-domain:C.test", { client: "C" });
  assert.equal(loadProfile("https://www.c.test/").client, "C");
  assert.equal(loadProfile("https://c.test/shop/").client, undefined);
  saveProfile(a, { client: "A", notes: "x" });
  assert.deepEqual(saveProfile(a, { client: "" }), { notes: "x" });
});
