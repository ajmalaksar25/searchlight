import { Worker } from "node:worker_threads";
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import google from "../test-support/fake-google.cjs";
import { account, call, web } from "../test-support/one-site.mjs";

const { crawlSite, loadCrawl } = await import("../dist/crawl.js");
const { analyzeHtml } = await import("../dist/audit.js");
const { logout } = await import("../dist/auth.js");
const { readSiteJson, writeSiteJson } = await import("../dist/cache.js");

const root = "https://garden.test/";
const sitemap = root + "sitemap.xml";
const feed = "https://status.search.google.com/incidents.json";
const report = (args) => call("fading_pages", { siteUrl: root, ...args });
const xml = (pages) => "<urlset>" + Object.entries(pages).map(([page, date]) =>
  `<url><loc>${root + page}</loc>${date ? `<lastmod>${date}</lastmod>` : ""}</url>`).join("") + "</urlset>";
const modified = (date) => `<meta property="article:modified_time" content="${date}">`;
const row = (page, clicks, impressions = 1000, position = 4) => ({ keys: [root + page], clicks, impressions, position });
const update = (name, when) => ({ service_name: "Ranking", external_desc: name, end: when, updates: [{ when, text: "Released today" }] });

beforeEach((t) => t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2027-01-01T12:00Z") }));

function traffic(before, now, { year = before, queries, first = "2025-10-01", totals } = {}) {
  return account(["sc-domain:garden.test"], (url, body) => {
    if (!url.includes("searchAnalytics/query")) return;
    if (body.dataState === "all") return { metadata: { firstIncompleteDate: "2026-12-30" } };
    if (body.dimensions[0] === "date") return { rows: [{ keys: [first], impressions: 1 }] };
    const current = body.startDate === "2026-10-01";
    if (body.dimensions[0] === "query") {
      const page = body.dimensionFilterGroups[0].filters.find((f) => f.operator === "equals")?.expression;
      return Promise.resolve(queries?.(page, current, body) ?? []).then((rows) => ({ rows }));
    }
    if (!body.dimensions.length) return { rows: [{ clicks: totals?.[body.startDate] ?? (current ? 6500 : 7000) }] };
    const rows = current ? now : body.startDate === "2025-10-01" ? year : before;
    if (rows instanceof Error) throw rows;
    return { rows: rows.slice(body.startRow, body.startRow + body.rowLimit) };
  });
}

async function garden(pages) {
  web({ [feed]: "[]", [root]: "home", [sitemap]: xml(Object.fromEntries(Object.keys(pages).map((p) => [p, null]))),
    ...Object.fromEntries(Object.entries(pages).map(([p, html]) => [root + p, html])) });
  await crawlSite(root, { reset: true });
}

test("a host's pages by clicks lost, the searches on each page and updates in either period only", async () => {
  const siteUrl = "host:garden.test";
  web({
    [feed]: JSON.stringify([update("winter", "2026-12-03"), update("summer", "2026-07-05"), update("last autumn", "2025-11-03")]),
    [root]: "home",
    [sitemap]: xml({ roses: "2026-11-01", bulbs: "2024-06-20", lawns: null, small: null, steady: null }),
    [root + "roses"]: '<script type="application/ld+json">{"@graph":[{"@type":"Organization","dateModified":"2026-12-25"},{"@type":"Article","dateModified":"2024-02-07T10:00:00Z"}]}</script>',
    [root + "bulbs"]: modified("2024-06-20"),
    [root + "lawns"]: '<p>Last updated <time datetime="2024-05-12">12 May</time></p>',
    [root + "small"]: modified("2024-01-01"),
    [root + "steady"]: modified("2024-01-01"),
  });
  await crawlSite(siteUrl, { reset: true });
  const calls = traffic(
    [row("lawns", 60), row("bulbs", 100), row("roses", 140), row("small", 29), row("steady", 150)],
    [row("roses", 30, 700, 10), row("lawns", 25, 995, 4.2), row("bulbs", 35, 350, 4.1), row("small", 0), row("steady", 148)],
    { queries: (page, now) => [
      { keys: ["grow " + page.slice(root.length)], clicks: now ? 5 : 28 },
      { keys: ["tools"], clicks: now ? 9 : 6 },
    ] },
  );
  const { search, sitemaps, advice } = await report({ siteUrl });
  assert.deepEqual(search.windows.current, { startDate: "2026-10-01", endDate: "2026-12-29" });
  assert.deepEqual(search.windows.previous, { startDate: "2025-10-01", endDate: "2025-12-29" });
  assert.match(search.windows.comparison, /season last year/i);
  assert.deepEqual(search.rankingUpdates.map((u) => u.name), ["winter", "last autumn"]);
  assert.match(search.caution, /Traffic may have moved/);
  assert.deepEqual(search.pages.map((p) => p.clicksLost), [110, 65, 35]);
  const [roses, bulbs, lawns] = search.pages;
  assert.deepEqual(roses.lastChange, { date: "2024-02-07", source: "dateModified" });
  assert.equal(roses.sitemapLastmod[0].suspect, true);
  assert.equal(sitemaps.findings[0].examples[0].page, roses.page);
  assert.match(roses.signal, /average position fell/i);
  assert.match(roses.advice, /another page on your own site.*merge/i);
  assert.deepEqual(bulbs.lastChange, { date: "2024-06-20", source: "article:modified_time" });
  assert.match(bulbs.signal, /demand may have fallen/i);
  assert.match(bulbs.advice, /seasonal.*retire/i);
  assert.deepEqual(lawns.lastChange, { date: "2024-05-12", source: "time" });
  assert.match(lawns.signal, /click rate fell from 6% to 2.51%.*impressions/i);
  assert.match(lawns.advice, /title and description/i);
  assert.match(advice, /Changing only the date does not help/);
  for (const p of search.pages) {
    assert.deepEqual(p.fallingQueries.map((q) => [q.query, q.clicksLost]), [["grow " + p.page.slice(root.length), 23]]);
  }
  const requests = calls.filter(({ body }) => body?.dimensions);
  assert.equal(requests.filter(({ body }) => body.dimensions[0] === "query").length, 6);
  for (const { body, url } of requests) {
    assert.ok(url.includes("sc-domain:garden.test"));
    assert.ok(body.dimensionFilterGroups[0].filters.some((f) => f.operator === "includingRegex" && !new RegExp(f.expression).test("https://shop.garden.test/")));
  }
});

test("a server timestamp and a sitemap date cannot establish an edit", async () => {
  web({
    [root]: "home", [feed]: "[]", [sitemap]: xml({ file: null, article: "2023-02-15T06:00:00+01:00", event: "2027-01-02" }),
    [root + "file"]: { body: "guide", headers: { "last-modified": "Sun, 01 Jan 2023 00:00:00 GMT" } },
    [root + "article"]: "article",
    [root + "event"]: '<time datetime="2021-01-01">Published in 2021</time><time hidden class="updated" datetime="2022-04-01">hidden</time>' +
      modified("2025-02-30"),
  });
  await crawlSite(root, { reset: true });
  traffic([row("file", 60), row("article", 80), row("event", 100)], [row("file", 5), row("article", 20), row("event", 2)], { year: [], first: "2026-01-01" });
  const { search } = await report();
  assert.deepEqual(search.windows.previous, { startDate: "2026-07-03", endDate: "2026-09-30" });
  assert.match(search.windows.comparison, /preceding 90 days.*seasonal/i);
  assert.deepEqual(search.pages.map((p) => p.lastChange), ["not known", "not known", "not known"]);
  assert.equal(search.pages.find((p) => p.page.endsWith("/article")).sitemapLastmod[0].date, "2023-02-15");
  assert.equal(loadCrawl(root)[root + "file"].modified, undefined);
});

test("a saved crawl from before date checks still loads. Failed reads do not turn into zero clicks", async () => {
  web({ [feed]: "[]" });
  writeSiteJson(root, "crawl.json", { [root]: { url: root, status: 200, title: "Old guide", fetchedAt: "2025-01-01" } });
  writeSiteJson(root, "crawl-state.json", { lastRunAt: "2025-01-01", frontier: [], done: true });
  traffic([row("", 90)], [row("", 30)], { first: "2026-02-10", queries: () => { throw new Error("unavailable"); } });
  const result = await report();
  assert.equal(loadCrawl(root)[root].title, "Old guide");
  assert.match(result.note, /reset: true/);
  assert.deepEqual(result.sitemaps.findings, []);
  assert.equal(result.search.pages[0].lastChange, "not known");
  assert.deepEqual(result.search.missingSearchDetail, [root]);
  assert.match(result.note, /730 days old/);
  assert.match(result.search.windows.comparison, /preceding/);
});

test("conflicting edit dates and hidden or unrelated dates cannot establish a page's age", async () => {
  web({
    [root]: "home", [feed]: "[]", [sitemap]: xml({ conflict: "2025-01-01", hidden: null, guide: null }),
    [root + "conflict"]: {
      body: modified("2025-01-01") + '<script type="application/ld+json">{"dateModified":"2024-01-01"}</script>',
      headers: { "last-modified": "Sun, 01 Jan 2023 00:00:00 GMT" },
    },
    [root + "hidden"]: '<div style="display: none"><time class="updated">2022-01-01</time></div>' +
      '<script type="application/ld+json">{"@type":"Article","url":"https://other.test/","dateModified":"2024-02-12"}</script>',
    [root + "guide"]: "<time>Updated 2024-03-02</time>",
  });
  await crawlSite(root, { reset: true });
  const pages = ["conflict", "hidden", "guide"];
  traffic(pages.map((p) => row(p, 100)), pages.map((p) => row(p, 20)));
  const { search } = await report();
  assert.deepEqual(search.pages.map((p) => p.lastChange), ["not known", "not known", { source: "time", date: "2024-03-02" }]);
});

test("missing rows and measured zeros share ordering and pagination but keep distinct labels", async () => {
  web({ [feed]: "[]", [root]: modified("2023-05-01") });
  await crawlSite(root, { reset: true });
  traffic([row("", 80), row("missing", 400)], [row("", 0, 800, null)]);
  const { search } = await report({ limit: 1 });
  assert.equal(search.total, 2);
  assert.equal(search.pages[0].clicksLost, 400);
  assert.equal(search.pages[0].clicks.now, null);
  assert.match(search.note, /missing|no longer reported/i);
  const next = (await report({ limit: 1, offset: search.nextOffset })).search;
  assert.equal(next.pages[0].clicks.now, 0);
  assert.equal(next.pages[0].clicksLost, 80);
  assert.match(next.pages[0].signal, /no single reason/i);
});

test("signed out, a sitemap index keeps each child's dates separate and leaves an honest file quiet", async () => {
  logout();
  const bad = root + "bad.xml";
  const good = root + "good.xml";
  const asked = web({
    [root]: "home",
    [sitemap]: `<sitemapindex><sitemap><loc>${good}</loc><lastmod>2099-01-01</lastmod></sitemap><sitemap><loc>${bad}</loc></sitemap></sitemapindex>`,
    [good]: xml({ a: "2024-03-09", b: "2025-07-12", c: "2027-01-01" }),
    [bad]: xml({ d: "2024-03-10", e: "2024-03-10", f: "2024-03-10", g: "2024-03-10", h: "2024-03-10" }),
    [root + "a"]: modified("2024-03-09"), [root + "b"]: modified("2025-07-12"), [root + "c"]: modified("2027-01-01"),
  });
  await crawlSite(root, { reset: true });
  const count = asked.length;
  const { search, sitemaps } = await report();
  assert.match(search.note, /sign in/i);
  assert.equal(asked.length, count);
  assert.equal(sitemaps.checked, 2);
  assert.equal(sitemaps.datedEntries, 8);
  assert.equal(sitemaps.findings.length, 1);
  assert.equal(sitemaps.findings[0].sitemap, bad);
  assert.match(sitemaps.findings[0].reason, /same date/);
  assert.equal(sitemaps.findings[0].count, 5);
  assert.match(sitemaps.source, /developers.google.com\/search\/docs\/.*build-sitemap/);
});

test("future dates and dates much newer than a page are reported with their own evidence even in a sample", async () => {
  logout();
  web({
    [root]: "home", [root + "guide"]: modified("2021-12-31"),
    [sitemap]: xml({ guide: "2026-12-01", later: "2028-02-01", invalid: "2026-01-12T04:00:00", missing: null, unvisited: "2025-01-01" }),
  });
  await crawlSite(root, { reset: true, maxPages: 3 });
  const { note, sitemaps } = await report();
  assert.match(note, /sample/);
  assert.equal(sitemaps.datedEntries, 2);
  assert.equal(readSiteJson(root, "crawl-state.json").sitemapDates[0].lastmod[root + "unvisited"], undefined);
  const newer = sitemaps.findings.find((f) => /newer/.test(f.reason));
  assert.deepEqual(newer.examples[0], { page: root + "guide", lastmod: "2026-12-01", pageModified: { date: "2021-12-31", source: "article:modified_time" } });
  assert.equal(sitemaps.findings.find((f) => /future/.test(f.reason)).examples[0].page, root + "later");
  await crawlSite(root);
  assert.equal((await report()).sitemaps.datedEntries, 3);
});

test("today on one crawl is fine. Following the day of two crawls is worth checking", async (t) => {
  logout();
  const pages = { [root]: "home", [root + "guide"]: modified("2026-12-25"), [sitemap]: xml({ "": "2027-01-01", guide: "2027-01-01" }) };
  web(pages);
  await crawlSite(root, { reset: true });
  assert.deepEqual((await report()).sitemaps.findings, []);
  t.mock.timers.tick(86400000);
  pages[sitemap] = xml({ "": "2027-01-02", guide: "2027-01-02" });
  await crawlSite(root, { reset: true });
  t.mock.timers.tick(86400000);
  const { sitemaps } = await report();
  assert.equal(sitemaps.findings.length, 1);
  assert.match(sitemaps.findings[0].reason, /crawl twice/);
  assert.equal(sitemaps.findings[0].examples[0].previous.lastmod, "2027-01-01");
  assert.equal(sitemaps.findings[0].count, 1);
  assert.equal(sitemaps.findings[0].examples[0].page, root + "guide");
});

test("the biggest losses come first regardless of the age of the page", async () => {
  await garden({ fresh: modified("2026-12-12"), old: modified("2022-10-06"), unknown: "no date" });
  traffic([row("old", 90), row("fresh", 300), row("unknown", 200)], [row("old", 40), row("fresh", 10), row("unknown", 30)]);
  const { search } = await report({ limit: 2 });
  assert.equal(search.total, 3);
  assert.deepEqual(search.pages.map((p) => p.clicksLost), [290, 170]);
  assert.equal(search.pages[0].age, "edited recently");
  assert.equal(search.pages[1].lastChange, "not known");
  assert.equal((await report({ limit: 2, offset: search.nextOffset })).search.pages[0].clicksLost, 50);
});

test("page dates take priority over time tags and cannot predate publication", () => {
  const edit = (html) => analyzeHtml(html, { url: root }).modified?.date;
  const ld = (date) => `<script type="application/ld+json">{"@type":"Article","datePublished":"2024-05-01","dateModified":"${date}"}</script>`;
  assert.equal(edit(ld("2024-06-10") + "<time>Updated 2025-01-01</time>"), "2024-06-10");
  assert.equal(edit(ld("2023-02-01")), undefined);
  assert.equal(edit(modified("2024-05-07") + "<time>Updated 2026-02-01</time>"), "2024-05-07");
});

for (const area of ["aside", 'div class="comments"', 'section id="related-posts"', "article"]) {
  test(`ignore updates inside ${area} within an article`, () => {
    const html = `<article><${area}><time class="updated">2024-07-05</time></${area.split(" ")[0]}></article>`;
    assert.equal(analyzeHtml(html, { url: root }).modified?.date, undefined);
  });
}

const move = (to) => ({ status: 301, headers: { location: root + to } });

test("combine moved pages and URL spellings before looking for losses", async () => {
  await garden({ old: move("new"), new: "guide", bulbs: "bulbs", roses: "roses" });
  const www = (name, n) => ({ ...row(name, n), keys: ["http://www.garden.test/" + name] });
  traffic([row("old", 140), row("bulbs", 140), www("roses", 90), row("roses", 70, 3000, 8)], [
    row("old", 2), row("new", 138), row("bulbs", 5), www("bulbs", 135), row("roses", 60),
  ]);
  const { search } = await report();
  assert.deepEqual(search.pages.map((p) => p.clicksLost), [100]);
  assert.equal(search.pages[0].position.before, 7);
  assert.equal(search.pages[0].impressions.before, 4000);
});

test("redirects, noindex and HTTP errors come before content advice", async () => {
  const pages = { move: move("target"), hidden: '<meta name="robots" content="noindex">', lost: { status: 404 }, error: { status: 503 } };
  await garden({ ...pages, target: "here" });
  traffic(Object.keys(pages).map((p) => row(p, 100)), [row("target", 10), row("hidden", 20), row("lost", 30), row("error", 40)]);
  const { search } = await report();
  assert.deepEqual(search.pages.map((p) => p.clicksLost), [90, 80, 70, 60]);
  for (const [i, cause] of [/redirect.*target/i, /noindex/i, /404/, /503/].entries()) {
    assert.match(search.pages[i].signal, cause);
    assert.doesNotMatch(search.pages[i].advice, /title|outdated facts/);
  }
});

test("partial history uses the full preceding period and no incomplete comparison", async () => {
  await garden({ a: "guide" });
  const read = (first) => traffic([row("a", 90)], [row("a", 15)], { first, year: [row("a", 500)] });
  const calls = read("2025-10-11");
  const { search } = await report();
  assert.equal(search.pages[0].clicksLost, 75);
  assert.match(search.windows.comparison, /start on 2025-10-11.*last year.*seasonal/i);
  assert.equal(calls.filter(({ body }) => body?.dimensions[0] === "date" && !body.dataState).length, 1);
  read("2026-07-12");
  const missing = (await report()).search;
  assert.match(missing.note, /start on 2026-07-12.*from 2026-07-03/i);
  assert.equal(missing.pages, undefined);
});

test("a few quiet days at the start of a period do not stop the comparison", async () => {
  await garden({ a: "guide" });
  const read = (first) => traffic([row("a", 90)], [row("a", 15)], { first, year: [row("a", 500)] });
  read("2026-07-06");
  assert.equal((await report()).search.pages[0].clicksLost, 75);
  read("2025-10-04");
  assert.equal((await report()).search.pages[0].clicksLost, 485);
});

test("a new page uses the preceding period even if the rest of the site has last year", async () => {
  await garden({ a: "guide", b: "second" });
  const calls = traffic([row("a", 20), row("b", 110)], [row("a", 10), row("b", 10)], { year: [row("a", 150)] });
  const { search } = await report();
  assert.deepEqual(search.pages.map((p) => [p.clicksLost, p.comparison]), [[140, "last year"], [100, "preceding 90 days"]]);
  assert.ok(calls.some(({ body }) => body?.dimensions[0] === "query" && body.startDate === "2026-07-03" && body.dimensionFilterGroups[0].filters[0].expression === root + "b"));
});

test("a fall of half a place in the top three matters. Separate demand, click rate and mixed changes", async () => {
  await garden({ rank: "rank", demand: "demand", rate: "rate", mixed: "mixed" });
  traffic(["rank", "demand", "rate", "mixed"].map((p) => row(p, 100, 1000, 2)),
    [row("rank", 40, 1000, 2.5), row("demand", 40, 500, 2), row("rate", 40, 850, 2), row("mixed", 40, 700, 2)]);
  const { pages } = (await report()).search;
  assert.match(pages[0].signal, /position fell/i);
  assert.match(pages[1].signal, /demand/i);
  assert.match(pages[2].signal, /click rate/i);
  assert.match(pages[3].signal, /no single reason/i);
});

test("a large percentage can still be too small a loss to tell", async () => {
  await garden({});
  traffic([row("a", 30), row("b", 30)], [row("a", 20), row("b", 15)]);
  assert.deepEqual((await report()).search.pages.map((p) => p.clicksLost), [15]);
});

test("show the whole site's change using Google's totals and mark similar page falls", async () => {
  await garden({});
  traffic([row("a", 100), row("b", 100)], [row("a", 10), row("b", 51)], { totals: { "2025-10-01": 3000, "2026-10-01": 1500 } });
  const { search } = await report();
  assert.deepEqual(search.siteClicks, { before: 3000, now: 1500 });
  assert.equal(search.pages[0].siteTrend, undefined);
  assert.match(search.pages[1].siteTrend, /whole site/);
});

test("searches keep both sets of numbers. Missing rows are labelled, never counted as zero", async () => {
  await garden({ a: "guide" });
  const term = (query, clicks, impressions, position) => ({ keys: [query], clicks, impressions, position });
  traffic([row("a", 100)], [row("a", 15)], { queries: (_, now) =>
    now ? [term("roses", 4, 72, 3.5)] : [term("roses", 35, 150, 1.5), term("red roses", 18, 120, 2)] });
  const queries = (await report()).search.pages[0].fallingQueries;
  assert.deepEqual(queries[0].before, { clicks: 35, impressions: 150, position: 1.5 });
  assert.deepEqual(queries[0].now, { clicks: 4, impressions: 72, position: 3.5 });
  assert.equal(queries[1].now, "no longer reported by Google");
  assert.equal(queries[1].before.clicks, 18);
  assert.equal(queries[1].clicksLost, undefined);
});

test("look up five pages together, at most ten by default", async () => {
  await garden({});
  const pages = Array.from({ length: 12 }, (_, i) => String(i));
  const active = new Set();
  let peak = 0;
  traffic(pages.map((p) => row(p, 100)), pages.map((p) => row(p, 20)), { queries: async (page) => {
    active.add(page);
    peak = Math.max(peak, active.size);
    await new Promise(setImmediate);
    active.delete(page);
    return [];
  } });
  const { search } = await report();
  assert.equal(peak, 5);
  assert.equal(search.pages.length, 10);
  assert.equal(search.nextOffset, 10);
});

test("the 40 second deadline preserves results and names pages missing search detail", async (t) => {
  await garden({});
  const deadline = new AbortController();
  const timeout = AbortSignal.timeout;
  t.mock.method(AbortSignal, "timeout", (ms) => ms === 40000 ? deadline.signal : timeout(ms));
  traffic([row("a", 100), row("b", 100)], [row("a", 10), row("b", 20)], { queries: async (page) => {
    if (page.endsWith("/b")) {
      setImmediate(() => deadline.abort());
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return [];
  } });
  const { search } = await report();
  assert.deepEqual(search.missingSearchDetail, [root + "b"]);
  assert.deepEqual(search.pages[0].fallingQueries, []);
});

test("two thousand time tags under 300 parents take less than a second", () => {
  const html = "<div>".repeat(300) + "<time>2023-01-01</time>".repeat(2000) + "</div>".repeat(300);
  const start = performance.now();
  assert.equal(analyzeHtml(html, { url: root }).modified, undefined);
  const ms = performance.now() - start;
  assert.ok(ms < 1000, `time tags took ${ms} ms`);
});

test("eight thousand unclosed sitemap entries take less than a second", async () => {
  logout();
  web({ [root]: "home", [sitemap]: "<urlset>" + "<url><lastmod>2024-01-01</lastmod>".repeat(8000) });
  const start = performance.now();
  await crawlSite(root, { reset: true });
  const ms = performance.now() - start;
  assert.ok(ms < 1000, `unclosed entries took ${ms} ms`);
});

test("90% among dated pages counts. Matching edits, fewer than five dates and undated URLs stay quiet", async () => {
  logout();
  const stamp = "2024-02-15";
  const entries = Array.from({ length: 9 }, (_, i) => ["p" + i, stamp]);
  const pages = { [root]: "home", [sitemap]: xml({ ...Object.fromEntries(entries), one: "2024-02-16", empty: null }) };
  web(pages);
  await crawlSite(root, { reset: true });
  assert.equal((await report()).sitemaps.findings[0].count, 9);
  for (const [p] of entries) pages[root + p] = modified(stamp);
  await crawlSite(root, { reset: true });
  assert.deepEqual((await report()).sitemaps.findings, []);
  pages[sitemap] = xml({ a: stamp, b: stamp, c: stamp, d: stamp });
  await crawlSite(root, { reset: true });
  assert.deepEqual((await report()).sitemaps.findings, []);
});

test("the same sitemap at two addresses is reported once", async () => {
  logout();
  const dates = xml({ a: "2026-12-29", b: "2026-12-30" });
  web({ [root]: "home", [root + "a"]: modified("2024-01-01"), [root + "b"]: modified("2024-01-01"),
    [root + "robots.txt"]: `Sitemap: ${sitemap}\nSitemap: ${root}map.xml`, [sitemap]: dates, [root + "map.xml"]: dates });
  await crawlSite(root, { reset: true });
  const { sitemaps } = await report();
  assert.equal(sitemaps.checked, 2);
  assert.equal(sitemaps.totalFindings, 1);
  assert.equal(sitemaps.findings[0].count, 2);
});

test("sitemap times may omit seconds and dates one day ahead allow for time zones", async () => {
  logout();
  web({ [root]: "home", [sitemap]: xml({ a: "2024-02-15T06:00+01:00", b: "2027-01-02", c: "2027-01-03" }) });
  await crawlSite(root, { reset: true });
  const { sitemaps } = await report();
  assert.equal(sitemaps.datedEntries, 3);
  assert.deepEqual(sitemaps.findings[0].examples.map((e) => e.page), [root + "c"]);
});

test("report large absolute losses and what all other pages did together", async () => {
  await garden({ big: "big" });
  const rows = (n) => Array.from({ length: 500 }, (_, i) => row("guide" + i, n));
  traffic([row("big", 10000), ...rows(29)], [row("big", 7000), ...rows(0)]);
  const { search } = await report();
  assert.equal(search.pages[0].clicksLost, 3000);
  assert.match(search.otherPages, /from 14,500 to 0 clicks/);
  assert.equal(search.largestFallsAmongOthers.length, 3);
  assert.deepEqual(search.largestFallsAmongOthers[0], { page: root + "guide0", clicks: { before: 29, now: 0 }, clicksLost: 29 });
  assert.match(search.criteria, /30.*33%.*100.*chance/);
});

test("a page above last year is named apart when it fell from the preceding 90 days", async () => {
  await garden({ a: "guide", b: "product" });
  traffic([row("a", 5000), row("b", 90)], [row("a", 100)], { year: [row("a", 5), row("b", 60)] });
  const { search } = await report();
  assert.deepEqual(search.pages.map((p) => [p.clicksLost, p.comparison]), [[60, "last year"]]);
  assert.match(search.recentFalls.note, /1 page did not fall enough against last year.*can be the season/);
  assert.deepEqual(search.recentFalls.pages, [{ page: root + "a", clicks: { before: 5000, now: 100 }, clicksLost: 4900 }]);
  traffic([row("a", 5000)], []);
  assert.equal((await report()).search.pages[0].clicksLost, 5000);
});

test("the destination's existing traffic cannot hide a redirect loss", async () => {
  await garden({ old: move("") });
  traffic([row("", 1000), row("old", 300)], [row("", 1000)]);
  const { search } = await report();
  assert.deepEqual(search.pages.map((p) => [p.page, p.clicksLost]), [[root, 300]]);
  assert.match(search.pages[0].includes, /1 old address that now leads/);
});

test("a separate live slash address wins over a redirect on the other spelling", async () => {
  await garden({ a: move("b"), "a/": "separate", b: "moved" });
  traffic([row("a", 300), row("a/", 200)], [row("b", 300), row("a/", 50)]);
  const { pages } = (await report()).search;
  assert.equal(pages[0].page, root + "a/");
  assert.equal(pages[0].clicksLost, 150);
  assert.doesNotMatch(pages[0].signal, /redirect/);
});

test("a capped result or a short page sum warns that pages may be missing", async () => {
  await garden({ a: "guide" });
  const rows = Array.from({ length: 50000 }, (_, i) => row(i ? "p" + i : "a", i ? 0 : 10));
  traffic([row("a", 100)], rows, { totals: { "2026-10-01": 10, "2025-10-01": 100, "2026-07-03": 100 } });
  assert.match((await report()).search.note, /50,000.*pages may be missing/i);
  traffic([row("a", 100)], [row("a", 10)]);
  assert.match((await report()).search.note, /site total.*pages may be missing/i);
});

test("a failed year-ago request explains the switch", async () => {
  await garden({ a: "guide" });
  traffic([row("a", 100)], [row("a", 10)], { year: new Error("failed") });
  const { search } = await report();
  assert.match(search.windows.comparison, /could not read.*last year/i);
  assert.equal(search.pages[0].comparison, "preceding 90 days");
});

test("resuming a finished crawl cannot make stale evidence look new", async (t) => {
  t.mock.timers.setTime(Date.parse("2026-05-01T12:00Z"));
  await garden({ a: modified("2026-04-30") });
  t.mock.timers.tick(245 * 86400000);
  assert.equal((await crawlSite(root)).crawledThisRun, 0);
  traffic([row("a", 100)], [row("a", 10)]);
  const { note, search } = await report();
  assert.match(note, /245 days old/);
  assert.equal(search.pages[0].checkedDaysAgo, 245);
  assert.equal(search.pages[0].age, undefined);
});

test("unknown, blocked and refused pages do not get advice about the content", async () => {
  const domain = "https://unchecked.test/";
  web({ [domain]: "home", [feed]: "[]" });
  traffic([row("a", 100)], [row("a", 10)]);
  const missing = (await report({ siteUrl: domain })).search.pages[0];
  assert.match(missing.signal, /not checked/i);
  assert.match(missing.advice, /crawl_site/);
  const asked = web({ [root]: "home", [root + "robots.txt"]: "User-agent: *\nDisallow: /private",
    [root + "fail"]: { fails: true }, [root + "deny"]: { status: 403 }, [root + "wait"]: { status: 429 } });
  await crawlSite(root, { reset: true });
  const paths = ["private", "fail", "deny", "wait"];
  traffic(paths.map((p) => row(p, 100)), paths.map((p) => row(p, 15)));
  const { search } = await report();
  assert.ok(!asked.includes(root + "private"));
  for (const p of search.pages) {
    assert.match(p.signal, /not checked|check was refused/i);
    assert.doesNotMatch(p.advice, /removed|title|content/i);
  }
  assert.match(search.pages[0].signal, /robots.txt/);
  assert.equal(search.unchecked, 4);
});

test("redirect evidence includes broken, hidden and looping destinations and a corroborated ranking drop", async () => {
  await garden({ broken: move("gone"), hidden: move("secret"), secret: '<meta name="robots" content="noindex">',
    loop: move("loop"), old: move("new"), new: "guide" });
  const urls = ["broken", "hidden", "loop", "old"];
  traffic(urls.map((p) => row(p, 150)), ["gone", "secret", "loop", "new"].map((p) => row(p, 20, 1000, 9)));
  const { pages } = (await report()).search;
  for (const [i, match] of [/redirect.*404/i, /redirect.*noindex/i, /loop/i, /redirect.*position fell/i].entries()) assert.match(pages[i].signal, match);
});

test("read old addresses in order of clicks, include a different canonical, and leave the saved crawl untouched", async () => {
  const asked = web({ [root]: "home", [root + "big"]: '<link rel="canonical" href="/instead">', [root + "small"]: "text" });
  await crawlSite(root, { reset: true });
  traffic([row("small", 50), row("big", 500)], [row("small", 10), row("big", 10)]);
  const { search } = await report();
  assert.deepEqual(asked.filter((u) => /big|small/.test(u)), [root + "big", root + "small"]);
  assert.equal(search.pages[0].canonical, root + "instead");
  assert.equal(search.unchecked, 0);
  assert.equal(loadCrawl(root)[root + "big"], undefined);
});

test("an old address still appears when its live check runs out of time", async (t) => {
  await garden({});
  const timeout = AbortSignal.timeout;
  t.mock.method(AbortSignal, "timeout", (ms) => ms === 10_000 ? AbortSignal.abort() : timeout(ms));
  traffic([row("archive", 200)], []);
  const { search } = await report();
  assert.equal(search.unchecked, 1);
  assert.equal(search.pages[0].clicksLost, 200);
  assert.match(search.pages[0].signal, /not checked/i);
  assert.match(search.pages[0].advice, /crawl_site/);
});

test("edits on another mainEntityOfPage do not belong to this page", () => {
  for (const other of [root + "other", { "@id": "/other" }]) {
    const data = { "@type": "Article", mainEntityOfPage: other, dateModified: "2025-01-01" };
    assert.equal(analyzeHtml(`<script type="application/ld+json">${JSON.stringify(data)}</script>`, { url: root }).modified, undefined);
  }
});

test("a stable click rate or a huge shift in impressions makes position inconclusive", async () => {
  await garden({ stable: "guide", shift: "topic" });
  traffic([row("stable", 100, 1000, 5), row("shift", 100, 1000, 5)], [row("stable", 40, 400, 7.1), row("shift", 40, 20000, 7.1)]);
  for (const p of (await report()).search.pages) assert.match(p.signal, /no single reason/i);
});

test("a recent shared launch date is quiet and a home page alone never triggers a warning", async () => {
  const pages = { [root]: modified("2023-01-01"), [sitemap]: xml({ "": "2026-11-01" }) };
  web(pages);
  await crawlSite(root, { reset: true });
  traffic([row("", 120)], [row("", 10)]);
  const { search, sitemaps } = await report();
  assert.deepEqual(sitemaps.findings, []);
  assert.equal(search.pages[0].sitemapLastmod[0].suspect, false);
  logout();
  pages[sitemap] = xml(Object.fromEntries(["a", "b", "c", "d", "e"].map((p) => [p, "2026-12-29"])));
  await crawlSite(root, { reset: true });
  assert.deepEqual((await report()).sitemaps.findings, []);
});

for (const tag of ["time", "loc"]) {
  test(`two MB of whitespace in ${tag} takes under a second`, async (t) => {
    const module = new URL(tag === "time" ? "../dist/audit.js" : "../dist/util/web.js", import.meta.url);
    const worker = new Worker(`
      const { parentPort } = require("node:worker_threads");
      import("${module.href}").then(({ analyzeHtml, extractLocs }) => {
        const run = analyzeHtml ? (text) => analyzeHtml("<time>updated" + text + "x\\ny</time>", { url: "${root}" }).modified
          : (text) => extractLocs("<loc>" + text)[0];
        run(" ");
        parentPort.postMessage("ready");
        const start = performance.now();
        parentPort.postMessage({ result: run(" ".repeat(2 * 1024 * 1024)), ms: performance.now() - start });
      });
    `, { eval: true });
    t.after(() => worker.terminate());
    const { result, ms } = await new Promise((resolve, reject) => {
      worker.on("error", reject);
      worker.once("message", () => {
        const timer = setTimeout(() => reject(new Error("parser took over 1 second")), 1000);
        worker.once("message", (r) => { clearTimeout(timer); resolve(r); });
      });
    });
    assert.equal(result, undefined);
    assert.ok(ms < 1000);
  });
}

test("a moved page that keeps its clicks is not a loss", async () => {
  const posts = Object.fromEntries(Array.from({ length: 30 }, (_, i) => ["blog/" + i, i]));
  await garden({ "2024/guide": move("guide"), guide: "guide", two: move("one"), one: "one",
    ...Object.fromEntries(Object.keys(posts).flatMap((p) => [["old-" + p, move(p)], [p, "post"]])) });
  const all = (from, to) => [row("2024/guide", from[0]), row("guide", to[0]), row("one", from[1] + to[1]), row("two", from[2]),
    ...Object.keys(posts).flatMap((p) => [row("old-" + p, from[3]), row(p, to[3])])].filter((r) => r.clicks);
  traffic(all([1000, 1000, 300, 200], [0, 0, 0, 0]), all([0, 0, 0, 0], [1000, 1300, 0, 200]));
  const { search } = await report();
  assert.equal(search.total, 0);
  assert.equal(search.largestFallsAmongOthers, undefined);
  assert.equal(search.otherPages, "All pages together went from 8,300 to 8,300 clicks.");
});

test("old addresses missing from the crawl are followed before their clicks count as lost", async () => {
  const pages = { [feed]: "[]", [root]: "home", [sitemap]: xml({ guide: null }), [root + "guide"]: "guide", [root + "gone"]: { status: 404 } };
  web({ ...pages, [root + "old"]: move("guide") });
  await crawlSite(root, { reset: true });
  traffic([row("old", 1000), row("gone", 200)], [row("guide", 1000)]);
  const { search } = await report();
  assert.deepEqual(search.pages.map((p) => [p.page, p.clicksLost]), [[root + "gone", 200]]);
  assert.match(search.pages[0].signal, /404/);
});

test("one silent address does not stop the others, and the next page of results shows the same list", async () => {
  const names = ["hangs", "a", "b", "c", "d"];
  const pages = { [feed]: "[]", [root]: "home", [sitemap]: xml({}), ...Object.fromEntries(names.map((n) => [root + n, "text"])), [root + "hangs"]: { hangs: true } };
  web(pages);
  await crawlSite(root, { reset: true });
  const asked = web(pages);
  traffic(names.map((n, i) => row(n, 500 - i)), []);
  const first = (await report({ limit: 2 })).search;
  assert.equal(first.unchecked, 1);
  assert.match(first.pages[0].signal, /not checked/i);
  const second = (await report({ limit: 2, offset: first.nextOffset })).search;
  const third = (await report({ limit: 2, offset: second.nextOffset })).search;
  assert.deepEqual([first, second, third].flatMap((s) => s.pages.map((p) => p.page)), names.map((n) => root + n));
  assert.equal(asked.filter((u) => u === root + "a").length, 1);
});

test("look up at most 50 old addresses and say so", async () => {
  await garden({});
  const names = Array.from({ length: 70 }, (_, i) => "p" + i);
  const asked = web({ [feed]: "[]", [root]: "home", ...Object.fromEntries(names.map((n) => [root + n, "text"])) });
  traffic(names.map((n, i) => row(n, 500 - i)), []);
  const { search } = await report();
  assert.equal(asked.filter((u) => /\/p\d+$/.test(u)).length, 50);
  assert.equal(search.unchecked, 20);
  assert.match(search.note, /follow 50 of 70 addresses/);
});

test("a page's own JSON-LD counts when it lists its addresses or carries its own @id", () => {
  for (const extra of [{ mainEntityOfPage: [{ "@id": root }] }, { "@id": root + "#article" }]) {
    const data = { "@type": "Article", dateModified: "2025-01-01", ...extra };
    assert.equal(analyzeHtml(`<script type="application/ld+json">${JSON.stringify(data)}</script>`, { url: root }).modified?.date, "2025-01-01");
  }
  const other = { "@type": "Article", "@id": root + "other", dateModified: "2025-01-01" };
  assert.equal(analyzeHtml(`<script type="application/ld+json">${JSON.stringify(other)}</script>`, { url: root }).modified, undefined);
});

test("unclosed time tags cost no more than unclosed spans", () => {
  const ms = (tag) => {
    const start = performance.now();
    analyzeHtml(`<${tag}>${"x ".repeat(500)}`.repeat(1900), { url: root });
    return performance.now() - start;
  };
  ms("b");
  const [span, time] = [ms("span"), ms("time")];
  assert.ok(time < span * 3 + 500, `time ${time} ms, span ${span} ms`);
});

test("a slow total never hides the list", async (t) => {
  await garden({ a: "guide" });
  const timer = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (fn, ms, ...args) => {
    if (ms !== 15000) return timer(fn, ms, ...args);
    timer(fn, 5, ...args);
    return { unref() {} }; // the open request would keep the process alive, the fake one does not
  });
  const calls = traffic([row("a", 500)], [row("a", 5)]);
  const answer = google.state.api;
  google.state.api = (url, body) => body?.dimensions?.length === 0 && body.startDate === "2026-07-03" ? new Promise(() => {}) : answer(url, body);
  const { search } = await report();
  assert.ok(calls.length);
  assert.equal(search.pages[0].clicksLost, 495);
});

test("several small old addresses that lead to one page add up to a loss", async () => {
  await garden({ guide: "guide" });
  const names = ["a", "b", "c", "d"];
  web({ [feed]: "[]", [root]: "home", [root + "guide"]: "guide", ...Object.fromEntries(names.map((n) => [root + n, move("guide")])) });
  traffic([row("guide", 100), ...names.map((n) => row(n, 25))], [row("guide", 100)]);
  const { search } = await report();
  assert.deepEqual(search.pages.map((p) => [p.page, p.clicks.before, p.clicks.now]), [[root + "guide", 200, 100]]);
  assert.match(search.pages[0].includes, /4 old addresses/);
});

test("two live pages that differ only by a slash stay apart when each calls itself the real one", async () => {
  const own = (path) => `<link rel="canonical" href="${root + path}">`;
  await garden({ store: own("store"), "store/": own("store/"), blog: own("blog/"), "blog/": own("blog/") });
  traffic([row("store", 500), row("store/", 10), row("blog", 500), row("blog/", 10)], [row("store/", 510), row("blog/", 510)]);
  assert.deepEqual((await report()).search.pages.map((p) => [p.page, p.clicksLost]), [[root + "store", 500]]);
});

test("a second spelling that was not crawled is read before its clicks are added to the first", async () => {
  const own = (path) => `<link rel="canonical" href="${root + path}">`;
  await garden({ "store/": own("store/") });
  web({ [root]: "home", [root + "store/"]: own("store/"), [root + "store"]: own("store") });
  traffic([row("store/", 500)], [row("store", 500)]);
  assert.deepEqual((await report()).search.pages.map((p) => [p.page, p.clicksLost]), [[root + "store/", 500]]);
});

test("a gain on last year on the second spelling is seen, even when the last quarter was steady", async () => {
  const own = (path) => `<link rel="canonical" href="${root + path}">`;
  await garden({ "store/": own("store/") });
  web({ [root]: "home", [root + "store/"]: own("store/"), [root + "store"]: own("store") });
  traffic([row("store/", 20), row("store", 400)], [row("store/", 20), row("store", 400)], { year: [row("store/", 400), row("store", 20)] });
  assert.deepEqual((await report()).search.pages.map((p) => [p.page, p.clicksLost]), [[root + "store/", 380]]);
});

test("the sum of the other pages uses one period", async () => {
  await garden({ a: "a", b: "b" });
  traffic([row("a", 200), row("b", 1000)], [row("a", 1000), row("b", 910)], { year: [row("a", 1000)] });
  assert.equal((await report()).search.otherPages, "All pages together went from 1,000 to 1,910 clicks.");
});

test("a sidebar article's dates do not belong to the page", () => {
  const meta = (date) => `<meta itemprop="dateModified" content="${date}">`;
  const date = (html) => analyzeHtml(html, { url: root }).modified?.date;
  assert.equal(date(`<aside><article>${meta("2023-01-01")}</article></aside><article>${meta("2026-05-01")}</article>`), "2026-05-01");
  const ld = (date) => `<script type="application/ld+json">{"@type":"Article","dateModified":"${date}"}</script>`;
  assert.equal(date(`<aside>${ld("2024-02-03")}</aside><article>text</article>`), undefined);
  assert.equal(date(`<article>${ld("2024-02-03")}</article>`), "2024-02-03");
  assert.equal(date(`<div class="sidebar">${meta("2023-01-01")}</div><p>text</p>`), undefined);
});
