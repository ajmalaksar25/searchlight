import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { account, call, web } from "../test-support/one-site.mjs";

const { addWork } = await import("../dist/clients.js");
const siteUrl = "host:garden.test";
const root = "https://garden.test/";
const roses = root + "roses", lawns = root + "lawns";
const date = "2026-12-10";
const result = (args) => call("change_result", { siteUrl, date, urls: [roses], days: 7, ...args });
const update = (name, when, end) => ({ service_name: "Ranking", external_desc: name, end, updates: [{ when, text: "Released today" }] });

beforeEach((t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2027-01-01T12:00Z") });
  web({ "https://status.search.google.com/incidents.json": JSON.stringify([
    update("winter", "2026-11-20", "2026-12-03"), update("one day", date, date), update("later", "2026-12-18"),
  ]) });
});

function traffic(data, incomplete = "2026-12-30") {
  return account(["sc-domain:garden.test"], (url, body) => {
    if (!url.includes("searchAnalytics/query")) return;
    assert.deepEqual(body.dimensions, ["date"]);
    if (body.dataState === "all") return { metadata: { firstIncompleteDate: incomplete } };
    assert.equal(body.dataState, "final");
    assert.equal(body.aggregationType, "byPage");
    const filters = body.dimensionFilterGroups[0].filters;
    const days = new Map();
    for (const [day, page, clicks, impressions, position] of data) {
      if (day < body.startDate || day > body.endDate) continue;
      if (!filters.every((f) => f.dimension === "page" && f.operator === "includingRegex" && new RegExp(f.expression).test(page))) continue;
      const row = days.get(day) ?? { keys: [day], clicks: 0, impressions: 0, position: 0 };
      row.clicks += clicks;
      row.position = (row.position * row.impressions + position * impressions) / (row.impressions + impressions);
      row.impressions += impressions;
      days.set(day, row);
    }
    return { rows: [...days.values()] };
  });
}

const sample = [
  ["2026-12-03", "http://www.garden.test/roses/", 10, 100, 8],
  ["2026-12-09", roses, 10, 300, 4],
  [date, roses, 1000, 1000, 1],
  ["2026-12-11", roses, 30, 500, 3],
  ["2026-12-03", lawns, 100, 1000, 6],
  ["2026-12-17", lawns, 110, 1000, 7],
  ["2026-12-03", "https://shop.garden.test/", 200, 2000, 5],
];

test("the same whole weeks, with the edit day left out and a rough comparison by subtraction", async () => {
  const calls = traffic(sample);
  const r = await result();
  assert.deepEqual(r.windows, {
    before: { startDate: "2026-12-03", endDate: "2026-12-09" },
    after: { startDate: "2026-12-11", endDate: "2026-12-17" },
  });
  assert.deepEqual(r.changed.before, { clicks: 20, impressions: 400, ctr: 0.05, position: 5 });
  assert.deepEqual(r.changed.after, { clicks: 30, impressions: 500, ctr: 0.06, position: 3 });
  assert.deepEqual(r.changed.change, { clicks: 10, impressions: 100, ctr: 0.01, position: -2, clicksPct: 50, impressionsPct: 25 });
  assert.deepEqual(r.comparison.before, { clicks: 100, impressions: 1000, ctr: 0.1, position: 6 });
  assert.deepEqual(r.comparison.after, { clicks: 110, impressions: 1000, ctr: 0.11, position: 7 });
  assert.equal(r.comparison.change.clicksPct, 10);
  assert.deepEqual(r.comparison.weeks.map((w) => w.clicks), [100, 110]);
  assert.match(r.comparison.note, /rough comparison/);
  assert.match(r.verdict, /rose 50%.*rose 10%.*better than the rest of the site.*does not prove/);
  assert.doesNotMatch(r.verdict, /caused/i);
  assert.deepEqual(r.alsoHappened.rankingUpdates.map((u) => u.name), ["one day", "winter"]);
  assert.match(r.alsoHappened.caution, /rolling out/);
  for (const { url, body } of calls.filter((c) => c.body?.dimensions)) {
    assert.ok(url.includes("sc-domain:garden.test"));
    assert.ok(body.dimensionFilterGroups[0].filters.some((f) => !new RegExp(f.expression).test("https://shop.garden.test/")));
  }
});

test("less than 28 days available, empty days and even a whole quiet week still count", async () => {
  traffic([...sample, ["2026-12-26", roses, 90, 500, 1], ["2026-12-24", lawns, 20, 300, 5]]);
  const r = await result({ days: undefined });
  assert.equal(r.days, 14);
  assert.match(r.note, /28.*14 days on each side/);
  assert.equal(r.latestFinalDay, "2026-12-29");
  assert.deepEqual(r.changed.weeks.map((w) => [w.startDate, w.endDate, w.clicks]), [
    ["2026-11-26", "2026-12-02", 0], ["2026-12-03", "2026-12-09", 20],
    ["2026-12-11", "2026-12-17", 30], ["2026-12-18", "2026-12-24", 0],
  ]);
  assert.equal(r.changed.weeks[0].position, null);
  assert.equal(r.changed.weeks[0].ctr, null);
  assert.equal(r.comparison.after.clicks, 130);
});

test("under a week of final data gives a return date allowing for Google's delay", async () => {
  const calls = traffic([], "2026-12-27");
  const r = await result({ date: "2026-12-20" });
  assert.equal(r.changed, undefined);
  assert.equal(r.comparison, undefined);
  assert.equal(r.checkAgain, "2027-01-02");
  assert.match(r.verdict, /full week.*2027-01-02/);
  assert.equal(calls.filter((c) => c.body?.dimensions).length, 1);
});

test("group the old and new page, match literal addresses only and compare with chosen pages", async () => {
  const moved = root + "new+(1)?a=b?c";
  traffic([...sample,
    ["2026-12-11", "http://www.garden.test/new+(1)/?a=b?c", 20, 500, 7],
    ["2026-12-11", root + "new+(1)?a=b", 300, 500, 1],
    ["2026-12-11", root + "roses/other", 400, 500, 1],
  ]);
  const r = await result({ urls: [roses, moved, roses + "/"], compareWith: ["http://www.garden.test/lawns/"] });
  assert.equal(r.urls.length, 2);
  assert.equal(r.changed.after.clicks, 50);
  assert.equal(r.changed.after.position, 5);
  assert.equal(r.comparison.after.clicks, 110);
  assert.deepEqual(r.comparison.urls, ["http://www.garden.test/lawns/"]);
  assert.match(r.verdict, /comparison pages/);
  assert.doesNotMatch(r.verdict, /rest of the site/);
});

test("small counts on either side give no percentage change or verdict about success", async () => {
  for (const [clicks, impressions] of [[9, 100], [10, 99], [0, 0]]) {
    for (const [before, after] of [["2026-12-03", "2026-12-11"], ["2026-12-11", "2026-12-03"]]) {
      traffic([[before, roses, 10, 100, 1], ...(impressions ? [[after, roses, clicks, impressions, 1]] : [])]);
      const r = await result();
      assert.equal(r.changed.tooSmall, true);
      assert.equal(r.changed.change.clicksPct, null);
      assert.equal(r.changed.change.impressionsPct, null);
      assert.equal(r.changed.change.ctr, null);
      assert.match(r.verdict, /too small to judge/);
      assert.ok(r.verdict.includes(`${clicks} clicks from ${impressions} impressions after`));
      assert.doesNotMatch(r.verdict, /%/);
    }
  }
});

test("no other pages means no claim of a relative gain, even at the exact thresholds", async () => {
  traffic([["2026-12-09", roses, 10, 100, 1], ["2026-12-11", roses, 20, 150, 1]]);
  const r = await result();
  assert.equal(r.changed.tooSmall, false);
  assert.equal(r.comparison.change.clicksPct, null);
  assert.match(r.verdict, /no usable figures/);
  assert.doesNotMatch(r.verdict, /better|worse/);
});

test("use the latest work with a page on this site, or the given day, and show other work only", async () => {
  traffic(sample);
  const other = { date, what: "Started a sale" };
  const earlier = { date: "2026-12-03", what: "Edited the lawn guide", url: lawns };
  addWork(siteUrl, [
    earlier, { date, what: "Updated roses", url: roses }, { date, what: "Moved roses", url: root + "old" }, other,
    { date: "2026-12-15", what: "Shop edit", url: "https://shop.garden.test/" },
    { date: "2026-12-24", what: "Closed for the holidays" },
  ]);
  const r = await call("change_result", { siteUrl, days: 7 });
  assert.equal(r.date, date);
  assert.deepEqual(r.urls, [roses, root + "old"]);
  assert.deepEqual(r.alsoHappened.work, [earlier, other]);
  assert.deepEqual((await result({ date: earlier.date, urls: undefined })).urls, [lawns]);
  assert.equal((await result()).alsoHappened.work.length, 3);
});

test("missing work, overlapping groups and off-site pages fail before reading Google", async () => {
  const calls = traffic([]);
  await assert.rejects(call("change_result", { siteUrl: "host:empty.test" }), /Give the date/);
  await assert.rejects(result({ date: "2026-11-05", urls: undefined }), /Give the pages/);
  await assert.rejects(result({ compareWith: ["http://www.garden.test/roses/"] }), /both groups/);
  await assert.rejects(result({ urls: ["https://shop.garden.test/"] }), /not on/);
  await assert.rejects(result({ compareWith: ["https://other.test/"] }), /not on/);
  assert.equal(calls.length, 0);
});

test("a fall against steady pages is reported without assigning blame", async () => {
  traffic([
    ["2026-12-03", roses, 50, 500, 4], ["2026-12-11", roses, 25, 500, 4],
    ["2026-12-03", lawns, 70, 500, 4], ["2026-12-11", lawns, 70, 500, 4],
  ]);
  const r = await result({ compareWith: [lawns] });
  assert.match(r.verdict, /fell 50%.*held steady at 70.*worse than the comparison pages.*does not prove/);
});

test("a site total below the page count cannot be used as a comparison", async () => {
  account(["sc-domain:garden.test"], (_, body) => {
    if (!body || body.dataState === "all") return;
    const clicks = body.dimensionFilterGroups[0].filters.length === 2 ? 30 : 20;
    return { rows: ["2026-12-03", "2026-12-11"].map((day) => ({ keys: [day], clicks, impressions: 300, position: 4 })) };
  });
  const r = await result();
  assert.equal(r.comparison.change, undefined);
  assert.match(r.comparison.note, /could not estimate/);
  assert.doesNotMatch(r.verdict, /better|worse/);
});

test("one click and one impression are written as one", async () => {
  traffic([["2026-12-11", roses, 1, 1, 1]]);
  assert.match((await result()).verdict, /0 clicks from 0 impressions before and 1 click from 1 impression after/);
});
