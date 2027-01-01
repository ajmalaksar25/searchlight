import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { account, call, full, web } from "../test-support/one-site.mjs";

const { clickFall } = await import("../dist/watchclicks.js");
const { siteDir } = await import("../dist/config.js");
const day = 86400000;
const feed = "https://status.search.google.com/incidents.json";

function weeks(t, site) {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2027-01-06T20:00:00Z") });
  const u = `https://${site}.test/`;
  const pages = { [u]: full(), [feed]: JSON.stringify([{
    service_name: "Ranking", external_desc: "Test core update", updates: [{ text: "Released the update", when: "2027-01-08" }],
  }]) };
  web(pages);
  let latest, previousYear;
  const calls = account([u], (url, body) => {
    if (body?.inspectionUrl) return { inspectionResult: { indexStatusResult: { verdict: "PASS" } } };
    if (!body?.startDate || Date.parse(body.endDate) - Date.parse(body.startDate) !== 6 * day) return;
    const row = Date.now() - Date.parse(body.endDate) > 300 * day ? previousYear : latest;
    if (!row) throw new Error("No data");
    if (!body.dimensions.length) return { rows: [{ clicks: row.total }] };
    return { rows: Object.entries(row.pages).map(([url, clicks]) => ({ keys: [url], clicks })) };
  });
  const run = (total, counts = {}, lastYear, days = 7) => {
    if (latest) t.mock.timers.tick(days * day);
    latest = { total, pages: counts };
    previousYear = lastYear;
    return call("watch_site", { siteUrl: u });
  };
  return { u, run, calls };
}

test("two earlier finalized weeks are needed. Daily checks cannot judge the same week twice", async (t) => {
  const { run, calls } = weeks(t, "daily");
  await run(1200);
  assert.deepEqual((await run(800)).changes, []);
  const drop = await run(700);
  assert.deepEqual(drop.changes.map((g) => g.rule), ["traffic:site"]);
  assert.match(drop.changes[0].pages[0].from, /1000/);
  assert.match(drop.caution, /Test core update.*don't credit or blame/);
  const daily = await run(2000, {}, undefined, 1);
  assert.deepEqual(daily.changes, []);
  assert.ok(daily.stillOpen && !daily.recovered);
  const totals = calls.filter(({ body }) => body?.dimensions?.length === 0 && body.endDate >= "2027-01-01");
  assert.deepEqual(totals.map(({ body }) => body.endDate), ["2027-01-03", "2027-01-10", "2027-01-17"]);
  assert.ok((await run(1000)).recovered);
});

test("a page missing from complete results has zero. Moved spellings add up, and a failed week proves nothing", async (t) => {
  const { u, run } = weeks(t, "zero");
  const before = { [u + "a"]: 150, [u + "b"]: 220, "http://www.zero.test/b/": 180, [u + "small"]: 25 };
  await run(1000, before);
  await run(1000, before);
  const missed = await run(undefined);
  assert.match(missed.notChecked, /Google clicks/);
  assert.deepEqual(missed.changes, []);
  const drop = await run(850, { "https://www.zero.test/b/": 400 });
  assert.deepEqual(drop.changes.map((c) => c.rule), ["traffic:clicks"]);
  assert.deepEqual(drop.changes[0].pages.map((p) => p.url), [u + "a"]);
  assert.match(drop.changes[0].pages[0].to, /^0 clicks/);
});

test("a seasonal fall in both the site and a page is explained instead of counted", async (t) => {
  const { run, u } = weeks(t, "season");
  await run(1200, { [u]: 600 });
  await run(1250, { [u]: 580 });
  const seasonal = await run(550, { [u]: 220 }, { total: 560, pages: { [u]: 210 } });
  assert.deepEqual(seasonal.changes, []);
  assert.match(seasonal.seasonal, /about the same as last year/i);
});

test("the best four weeks catch a slow decline and only eight weeks are kept", async (t) => {
  const { run, u } = weeks(t, "slow");
  for (const n of [1000, 1000, 1000, 1000, 930, 870, 810, 760, 710]) assert.deepEqual((await run(n)).changes, []);
  const drop = await run(680);
  assert.deepEqual(drop.changes.map((g) => g.rule), ["traffic:site"]);
  const state = JSON.parse(fs.readFileSync(path.join(siteDir(u), "watch", "state.json")));
  assert.equal(state.weeks.length, 8);
});

test("the page and site thresholds reject small numbers and ordinary variation", () => {
  assert.ok(!clickFall([49, 49], 0, true));
  assert.ok(!clickFall([450, 5, 5, 5], 0, false));
  assert.equal(clickFall([60, 60], 40, true).bad, false);
  assert.equal(clickFall([400, 400], 201, false).bad, false);
  assert.equal(clickFall([400, 400], 200, false).bad, true);
  assert.equal(clickFall([500, 500], 351, true).bad, false);
  assert.equal(clickFall([500, 500], 350, true).bad, true);
});

test("30 quiet pages with 60 to 600 clicks and 10% standard deviation alert in under 5% of weeks", (t) => {
  let seed = 37, alarms = 0;
  const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32;
  const normal = () => Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random());
  const history = Array.from({ length: 31 }, () => []);
  for (let week = 0; week < 1008; week++) {
    const clicks = Array.from({ length: 30 }, (_, i) => Math.round((60 + i * 540 / 29) * (1 + 0.1 * normal())));
    clicks.push(clicks.reduce((a, b) => a + b));
    if (week >= 8 && clicks.some((n, i) => clickFall(history[i], n, i === 30).bad)) alarms++;
    clicks.forEach((n, i) => history[i] = [...history[i], n].slice(-8));
  }
  t.diagnostic(`${alarms} of 1000 quiet weeks alerted`);
  assert.ok(alarms < 50);
});
