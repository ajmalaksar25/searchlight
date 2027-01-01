import { test } from "node:test";
import assert from "node:assert/strict";
import { account, call, full, web } from "../test-support/one-site.mjs";

const { clickFall } = await import("../dist/watchclicks.js");
const day = 86400000;
const steady = (n, count = 16) => Array(count).fill(n);
const feed = "https://status.search.google.com/incidents.json";

function weeks(t, site) {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2027-01-06T20:00:00Z") });
  const u = "https://" + site + ".test/";
  const pages = { [u]: full(), [feed]: JSON.stringify([{
    service_name: "Ranking", external_desc: "Test\ncore\u001b update", updates: [{ text: "Released the update", when: "2027-01-08" }],
  }]) };
  web(pages);
  let data;
  account([u], (url, body) => {
    if (body?.inspectionUrl) return { inspectionResult: { indexStatusResult: { verdict: "PASS" } } };
    if (!body?.startDate || !body.dimensions.includes("date") || body.dataState === "all") return;
    const year = Date.now() - Date.parse(body.endDate) > 300 * day;
    const series = year ? data.year : data.site;
    const rows = [];
    for (let n = 0; n <= (Date.parse(body.endDate) - Date.parse(body.startDate)) / day; n++) {
      const date = new Date(Date.parse(body.endDate) - n * day).toISOString().slice(0, 10);
      const index = -1 - Math.floor(n / 7);
      if (series?.at(index) == null || (!year && n < data.missing)) continue;
      if (body.dimensions.length === 1) rows.push({ keys: [date], clicks: n % 7 ? 0 : series.at(index) });
      else if (!year) for (const [address, counts] of Object.entries(data.pages ?? {})) {
        const clicks = counts.at(index);
        if (clicks && n % 7 === 0) rows.push({ keys: body.dimensions.map((d) => d === "date" ? date : address), clicks });
      }
    }
    return { rows };
  });
  const run = (site, opts = {}, days = 7) => {
    if (data) t.mock.timers.tick(days * day);
    data = { site, ...opts };
    return call("watch_site", { siteUrl: u });
  };
  return { u, run, pages };
}

test("Search Console history catches the second run. Daily checks don't repeat it. Output has no controls", async (t) => {
  const { run } = weeks(t, "daily");
  const first = await run(steady(1000));
  assert.match(first.headline, /starting point/);
  const drop = await run([...steady(1000), 100], { year: steady(500, 11) });
  assert.deepEqual(drop.changes.map((g) => g.rule), ["traffic:site"]);
  assert.match(drop.changes[0].pages[0].from, /1000/);
  assert.match(drop.caution, /Test.*core.*don't credit or blame/);
  assert.doesNotMatch(drop.caution + drop.rankingUpdates[0].name, /[\p{Cc}\p{Cf}]/u);
  const daily = await run(steady(2000), {}, 1);
  assert.deepEqual(daily.changes, []);
  assert.ok(daily.stillOpen && !daily.recovered);
  assert.ok((await run(steady(1000))).recovered);
});

test("a move combines spellings, preserves a fall, and treats a missing page as zero only on complete days", async (t) => {
  const { run, u, pages } = weeks(t, "spell");
  pages[u] += '<a href="/a">a</a>';
  pages[u + "a"] = full();
  await run(steady(1000));
  pages[u + "a"] = { status: 301, headers: { location: "/b" } };
  pages[u + "b"] = full();
  const opts = { pages: {
    [u + "a"]: [...steady(300), 0], [u + "b"]: [...steady(0), 70],
    [u + "c"]: [...steady(100), 0], ["http://www.spell.test/c/"]: [...steady(100), 200],
    [u + "d\n\u001b"]: [...steady(100), 0],
  } };
  const missed = await run([...steady(1000), 0], { ...opts, missing: 2 });
  assert.match(missed.notChecked, /not judged, 2 days missing/);
  assert.deepEqual(missed.changes, []);
  const r = await run(steady(1000), opts, 0);
  assert.deepEqual(r.changes.map((c) => c.rule), ["traffic:clicks"]);
  const examples = r.changes[0].pages;
  assert.equal(examples.length, 2);
  assert.ok(examples.some((p) => p.url === u + "b" && p.to.startsWith("70 clicks")));
  assert.ok(examples.some((p) => p.to.startsWith("0 clicks")));
  for (const p of examples) assert.doesNotMatch(p.url, /[\p{Cc}\p{Cf}]/u);
});

test("annual adjustment uses the lowest nearby relative dip and never raises the median", () => {
  for (const offset of [0, 1, 2]) {
    const year = steady(500, 11);
    year[8 + offset] = 200;
    const fall = clickFall([...steady(1000), 400], year, true);
    assert.equal(fall.reference, 400);
    assert.equal(fall.bad, false);
    assert.equal(clickFall([...steady(1000), 280], year, true).bad, true);
  }
  const higher = [...steady(1000, 8), 1100, 1150, 1200];
  assert.equal(clickFall([...steady(500), 351], higher, true).bad, false);
  assert.equal(clickFall([...steady(500), 350], higher, true).bad, true);
  assert.equal(clickFall([...steady(500), 250], [], false).bad, true);
  assert.equal(clickFall([...steady(500), 251], [], false).bad, false);
  assert.equal(clickFall([150, 700, 800, 220, 900, 800, 500, 100, 180], [], false).bad, false);
});

test("at least four previous full weeks, only the last eight, and low-volume four-week comparisons", async (t) => {
  const { run } = weeks(t, "history");
  await run([1000]);
  const short = await run([1000, 1000, 1000, 100]);
  assert.match(short.notChecked, /too little history/i);
  assert.deepEqual(short.changes, []);
  assert.equal(clickFall([1000, 1000, 1000, 1000, 100], [], true).bad, true);
  assert.equal(clickFall([...steady(9000), ...steady(100, 8), 75], [], false).reference, 100);
  const low = await run(steady(10));
  assert.match(low.notChecked, /too few clicks to judge/i);
  assert.equal(clickFall([...steady(35, 4), ...steady(14, 4)], [], true).bad, true);
  assert.equal(clickFall([10, 10, 10, 50, 0], [], false).bad, true);
  assert.equal(clickFall([50, 0], [], true).bad, true);
  assert.equal(clickFall([...steady(50), 0], steady(10, 11), true).bad, true);
});

test("a slow slide twelve weeks apart opens once and another 30% below the last alert reopens it", async (t) => {
  const { run } = weeks(t, "slide");
  await run(steady(1000));
  const slide = [...steady(1000, 4), ...steady(800, 8), ...steady(700, 4)];
  const alert = await run(slide);
  assert.match(alert.changes[0].pages[0].to, /4 weeks/);
  assert.deepEqual((await run(slide)).changes, []);
  const weekly = await run([...steady(1000), 400]);
  assert.equal(weekly.changes.length, 1);
  assert.deepEqual((await run([...steady(1000), 281])).changes, []);
  const worse = await run([...steady(1000), 280]);
  assert.equal(worse.changes.length, 1);
  assert.match(worse.changes[0].pages[0].from, /400/);
  assert.deepEqual((await run([...steady(1000), 280])).changes, []);
});

test("a handful of clicks last year says nothing about the season", () => {
  for (const year of [steady(0, 17), steady(1, 17), Array.from({ length: 17 }, (_, i) => i % 3)]) {
    assert.equal(clickFall([...steady(500), 50], year, false).bad, true);
    assert.equal(clickFall([...steady(500), 50], year, true).bad, true);
  }
});

test("small sites need a fall of 40%. A slide that also happened last year is the season", () => {
  assert.equal(clickFall([...steady(20, 12), ...steady(13, 4)], [], true).bad, false);
  assert.equal(clickFall([...steady(20, 12), ...steady(12, 4)], [], true).bad, true);
  const slide = [...steady(1000, 4), ...steady(800, 8), ...steady(700, 4)];
  const seasonal = [...steady(500, 4), ...steady(400, 8), ...steady(350, 5)];
  assert.equal(clickFall(slide, [], true).bad, true);
  assert.equal(clickFall(slide, seasonal, true).bad, false);
  assert.equal(clickFall([...steady(40, 12), ...steady(20, 4)], [...steady(40, 12), ...steady(20, 5)], true).bad, false);
});

test("a site nobody sees any more is an alert, quiet days are zero, a new site is not incomplete", async (t) => {
  const { run } = weeks(t, "gone");
  await run(steady(1000));
  const gone = await run(steady(1000), { missing: 7 });
  assert.deepEqual(gone.changes.map((g) => g.rule), ["traffic:site"]);
  assert.match(gone.changes[0].pages[0].to, /^0 clicks/);
  const fresh = weeks2(t, "fresh");
  await fresh();
  assert.match((await fresh()).notChecked, /none counted yet/);
});

function weeks2(t, site) {
  const u = "https://" + site + ".test/";
  web({ [u]: full(), [feed]: "[]" });
  account([u], (_, body) => body?.inspectionUrl ? { inspectionResult: { indexStatusResult: { verdict: "PASS" } } } : {});
  return () => call("watch_site", { siteUrl: u });
}
