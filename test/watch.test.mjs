import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { account, blocked, call, full, web } from "../test-support/one-site.mjs";

const { siteDir } = await import("../dist/config.js");
const { crawlSite } = await import("../dist/crawl.js");
const { captureSnapshot } = await import("../dist/snapshot.js");
const { quotaUsedToday } = await import("../dist/cache.js");
const { daysAgo } = await import("../dist/gsc.js");

const watch = (siteUrl, maxPages) => call("watch_site", { siteUrl, maxPages });
const noindex = '<meta name="robots" content="noindex">';
const link = (name) => `<a href="/${name}">${name}</a>`;
const redirect = (location) => ({ status: 301, headers: { location } });

test("watch reports a planted noindex once, then says when it recovers", async () => {
  const u = "https://plant.test/";
  const pages = { [u]: full(link("shop")), [u + "shop"]: full() };
  web(pages);
  const first = await watch(u);
  assert.match(first.headline, /saved a starting point/i);
  assert.deepEqual(first.changes, []);
  assert.deepEqual((await watch(u)).changes, []);
  pages[u + "shop"] += noindex;
  const alert = await watch(u);
  assert.deepEqual(alert.changes.map((c) => c.rule), ["index:noindex"]);
  const [change] = alert.changes;
  assert.equal(change.url, u + "shop");
  assert.match(change.from, /allowed/);
  assert.match(change.to, /noindex/);
  assert.match(change.whatToDo, /remove/i);
  assert.deepEqual((await watch(u)).changes, []);
  pages[u + "shop"] = full();
  const fixed = await watch(u);
  assert.deepEqual(fixed.changes, []);
  assert.match(fixed.recovered, /noindex/i);
  assert.equal((await watch(u)).recovered, undefined);
});

test("only proven changes count, including robots blocks, broken pages, loops and redirects", async () => {
  const u = "https://changes.test/";
  const names = ["private", "moved", "missing", "loop", "untitled", "slow"];
  const pages = { [u]: full(names.map(link).join("")) };
  for (const name of names) pages[u + name] = full();
  web(pages);
  await watch(u);
  Object.assign(pages, {
    [u + "robots.txt"]: blocked("/private"),
    [u + "moved"]: redirect("/other"),
    [u + "other"]: full(),
    [u + "missing"]: { status: 404 },
    [u + "loop"]: redirect("/loop"),
    [u + "untitled"]: "<h1>No title</h1>",
    [u + "slow"]: { fails: true },
  });
  const requests = web(pages);
  const { changes } = await watch(u);
  assert.deepEqual(changes.map((c) => c.rule).sort(), ["redirect:away", "redirect:loop", "robots:blocked", "status:4xx", "status:error"]);
  assert.equal(changes.at(-1).rule, "redirect:away");
  assert.match(changes.at(-1).to, /other/);
  assert.equal(changes.find((c) => c.rule === "status:4xx").to, "HTTP 404");
  assert.ok(changes.every((c) => c.url && c.from && c.to && c.whatToDo));
  assert.ok(!requests.includes(u + "private"));
  for (const name of ["slow", "missing", "loop"]) assert.equal(requests.filter((r) => r === u + name).length, 2);
  assert.deepEqual((await watch(u)).changes, []);
  pages[u + "robots.txt"] = "";
  pages[u + "moved"] = full();
  assert.match((await watch(u)).recovered, /2/);
});

test("a sample proves neither a missing page nor its recovery, but can prove noindex", async () => {
  const u = "https://sample.test/";
  const pages = { [u]: full(link("late")), [u + "late"]: full(noindex) };
  web(pages);
  await watch(u);
  const short = await watch(u, 1);
  assert.equal(short.sample, true);
  assert.match(short.headline, /sample/i);
  assert.deepEqual(short.changes, []);
  assert.equal(short.recovered, undefined);
  pages[u] += noindex;
  const next = await watch(u);
  assert.equal(next.sample, true, "the earlier crawl was also a sample");
  assert.deepEqual(next.changes.map((c) => c.url), [u]);
});

test("a silent robots.txt cannot prove a block was lifted or added. A whole-site block is not downtime", async () => {
  const u = "https://robots.test/";
  const pages = { [u]: full(link("shop")), [u + "shop"]: full() };
  web(pages);
  await watch(u);
  pages[u + "robots.txt"] = blocked("/");
  const locked = await watch(u);
  assert.equal(locked.changes.length, 2);
  assert.ok(locked.changes.every((c) => c.rule === "robots:blocked"));
  pages[u + "robots.txt"] = { status: 503 };
  assert.equal((await watch(u)).recovered, undefined);
  pages[u + "robots.txt"] = blocked("/");
  assert.deepEqual((await watch(u)).changes, []);
  pages[u + "robots.txt"] = { status: 404 };
  assert.match((await watch(u)).recovered, /unblocked/);
});

test("an unlinked page is checked again, but a new link to an existing error is also worth reporting", async () => {
  const u = "https://unlinked.test/";
  const pages = { [u]: full(link("old")), [u + "old"]: full() };
  const asked = web(pages);
  await watch(u);
  pages[u] = full(link("new"));
  delete pages[u + "old"];
  const { changes } = await watch(u);
  assert.deepEqual(changes.map((c) => c.url).sort(), [u + "new", u + "old"]);
  assert.equal(asked.filter((url) => url === u + "old").length, 3);
});

test("a failed page gets a second chance, even at the page limit", async () => {
  const u = "https://flaky.test/";
  const pages = { [u]: full(link("a") + link("b")), [u + "a"]: full(), [u + "b"]: full() };
  web(pages);
  await watch(u);
  for (const status of [503, 404]) {
    let hits = 0;
    const fetch = globalThis.fetch;
    globalThis.fetch = async (url, opts) => url === u + "a" && !hits++ ? new Response("", { status }) : fetch(url, opts);
    assert.deepEqual((await watch(u, 2)).changes, []);
    assert.equal(hits, 2);
    globalThis.fetch = fetch;
  }
  pages[u + "a"] = { status: 503 };
  assert.equal((await watch(u)).changes[0].to, "HTTP 503");
});

test("watch keeps its own history and leaves baseline comparisons and unfinished crawl evidence alone", async () => {
  const u = "https://separate.test/";
  const pages = { [u]: full(link("b")), [u + "b"]: full() };
  web(pages);
  await crawlSite(u);
  await captureSnapshot(u);
  await crawlSite(u, { reset: true, maxPages: 1 });
  await captureSnapshot(u);
  const list = () => call("list_snapshots", { siteUrl: u });
  const progress = () => call("progress_report", { siteUrl: u });
  const evidence = () => ["crawl.json", "crawl-state.json", "crawl-previous.json"].map((f) => fs.readFileSync(path.join(siteDir(u), f)));
  const before = [await list(), await progress(), evidence()];
  for (let i = 0; i < 12; i++) await watch(u);
  const dir = path.join(siteDir(u), "watch");
  const files = fs.readdirSync(dir);
  assert.ok(files.length > 1 && files.length < 12);
  for (const failure of [{ fails: true }, { status: 503 }]) {
    const asked = web({ [u]: failure, [u + "b"]: failure });
    await assert.rejects(watch(u), /site did not answer/i);
    assert.equal(asked.filter((r) => r === u).length, 2);
    assert.deepEqual(fs.readdirSync(dir), files);
  }
  pages[u + "b"] += noindex;
  web(pages);
  assert.deepEqual((await watch(u)).changes.map((c) => c.url), [u + "b"]);
  assert.deepEqual([await list(), await progress(), evidence()], before);
});

test("fresh inspections use the right property and quota. Unknown and missing verdicts prove nothing", async () => {
  const u = "https://indexed.test/";
  const site = "host:indexed.test";
  const property = "sc-domain:indexed.test";
  web({ [u]: full(link("shop") + link("unknown") + link("silent")), [u + "shop"]: full(), [u + "unknown"]: full(), [u + "silent"]: full() });
  let lost = false;
  const calls = account([property], (url, body) => {
    if (!url.includes(":inspect")) return;
    if (lost && body.inspectionUrl.endsWith("/silent")) throw new Error("no answer");
    if (lost && body.inspectionUrl.endsWith("/unknown")) return {};
    const verdict = lost && body.inspectionUrl.endsWith("/shop") ? "NEUTRAL" : "PASS";
    return { inspectionResult: { indexStatusResult: { verdict } } };
  });
  await watch(site);
  lost = true;
  const { changes } = await watch(site);
  assert.deepEqual(changes.map((c) => [c.url, c.rule]), [[u + "shop", "index:dropped"]]);
  assert.equal(quotaUsedToday(property), 8);
  assert.ok(calls.filter(({ url }) => url.includes(":inspect")).every(({ body }) => body.siteUrl === property));
  assert.deepEqual((await watch(site)).changes, []);
  lost = false;
  assert.match((await watch(site)).recovered, /shop.*indexed/);
});

test("watch ignores small falls and missing rows. A large fall names the page and the overlapping update", async () => {
  const u = "https://search.test/";
  const feed = "https://status.search.google.com/incidents.json";
  const pages = { [feed]: JSON.stringify([{
    service_name: "Ranking", external_desc: "Test core update",
    updates: [{ text: "Released the test core update", when: daysAgo(11) }],
    end: daysAgo(10),
  }]), [u]: full() };
  for (const page of ["quiet", "small", "lost", "missing"]) pages[u + page] = full();
  const asked = web(pages);
  let earlier = true;
  const calls = account([u], (_url, body) => {
    if (body?.dataState === "all") return { metadata: { firstIncompleteDate: daysAgo(earlier ? 8 : 1) } };
    if (body?.dimensions?.[0] === "page") {
      const counts = earlier ? { quiet: 500, small: 8, lost: 300, missing: 200 } : { quiet: 480, small: 0, lost: 60 };
      return { rows: Object.entries(counts).map(([name, clicks]) => ({ keys: [u + name], clicks })) };
    }
    if (body?.dimensions) return { rows: [{ clicks: earlier ? 1008 : 540 }] };
  });
  await watch(u);
  earlier = false;
  const alert = await watch(u);
  assert.deepEqual(alert.changes.map((c) => c.url), [u + "lost"]);
  assert.match(alert.changes[0].from, /300 clicks/);
  assert.match(alert.changes[0].to, /60 clicks/);
  assert.match(alert.caution, /Test core update.*don't credit or blame/);
  assert.ok(asked.includes(feed));
  assert.ok(calls.some(({ body }) => body?.startDate === daysAgo(15) && body?.endDate === daysAgo(9)));
  assert.deepEqual((await watch(u)).changes, []);
});

test("a site-wide click drop is reported only with enough data and a real answer", async () => {
  const u = "https://totals.test/";
  web({ [u]: full() });
  let clicks = 5;
  account([u], (_url, body) => {
    if (!body?.dimensions?.length) return { rows: clicks == null ? [] : [{ clicks }] };
  });
  for (const count of [25, 0, 60, 42, 5000, 4600, null, 1000]) {
    clicks = count;
    assert.deepEqual((await watch(u)).changes, []);
  }
  clicks = 100;
  const { changes } = await watch(u);
  assert.deepEqual(changes.map((c) => c.rule), ["traffic:clicks"]);
  assert.match(changes[0].from, /1000 site clicks/);
});
