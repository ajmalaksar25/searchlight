import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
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
    if (body.startDate === "2025-10-01") return { rows: year };
    return { rows: current ? now : before };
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
  traffic([row("", 90)], []);
  assert.match((await report()).search.note, /no reliable comparison/);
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

test("zero clicks with impressions is a loss. An absent page or missing position cannot establish why", async () => {
  web({ [feed]: "[]", [root]: modified("2023-05-01") });
  await crawlSite(root, { reset: true });
  traffic([row("", 80), row("missing", 400)], [row("", 0, 800, null)]);
  const { search } = await report({ limit: 1 });
  assert.equal(search.total, 1);
  assert.equal(search.pages[0].clicksLost, 80);
  assert.match(search.pages[0].signal, /no single reason/i);
  assert.equal(search.noCurrentRow.examples[0].page, root + "missing");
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
    [root]: modified("2021-12-31"),
    [sitemap]: xml({ "": "2026-12-01", later: "2028-02-01", invalid: "2026-01-12T04:00:00", missing: null, unvisited: "2025-01-01" }),
  });
  await crawlSite(root, { reset: true, maxPages: 2 });
  const { note, sitemaps } = await report();
  assert.match(note, /sample/);
  assert.equal(sitemaps.datedEntries, 2);
  assert.equal(readSiteJson(root, "crawl-state.json").sitemapDates[0].lastmod[root + "unvisited"], undefined);
  const newer = sitemaps.findings.find((f) => /newer/.test(f.reason));
  assert.deepEqual(newer.examples[0], { page: root, lastmod: "2026-12-01", pageModified: { date: "2021-12-31", source: "article:modified_time" } });
  assert.equal(sitemaps.findings.find((f) => /future/.test(f.reason)).examples[0].page, root + "later");
  await crawlSite(root);
  assert.equal((await report()).sitemaps.datedEntries, 3);
});

test("today on one crawl is fine. Following the day of two crawls is worth checking", async (t) => {
  logout();
  const pages = { [root]: "home", [sitemap]: xml({ "": "2027-01-01", guide: "2024-01-01" }) };
  web(pages);
  await crawlSite(root, { reset: true });
  assert.deepEqual((await report()).sitemaps.findings, []);
  t.mock.timers.tick(86400000);
  pages[sitemap] = xml({ "": "2027-01-02", guide: "2024-01-01" });
  await crawlSite(root, { reset: true });
  t.mock.timers.tick(86400000);
  const { sitemaps } = await report();
  assert.equal(sitemaps.findings.length, 1);
  assert.match(sitemaps.findings[0].reason, /crawl twice/);
  assert.equal(sitemaps.findings[0].examples[0].previous.lastmod, "2027-01-01");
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
  assert.match(search.windows.comparison, /seasonal/i);
  assert.equal(calls.filter(({ body }) => body?.dimensions[0] === "date" && !body.dataState).length, 1);
  read("2026-07-04");
  const missing = (await report()).search;
  assert.match(missing.note, /complete/i);
  assert.equal(missing.pages, undefined);
});

test("a new page uses the preceding period even if the rest of the site has last year", async () => {
  await garden({ a: "guide", b: "second" });
  const calls = traffic([row("a", 20), row("b", 110)], [row("a", 10), row("b", 10)], { year: [row("a", 150)] });
  const { search } = await report();
  assert.deepEqual(search.pages.map((p) => [p.clicksLost, p.comparison]), [[140, "last year"], [100, "preceding 90 days"]]);
  assert.ok(calls.some(({ body }) => body?.dimensions[0] === "query" && body.startDate === "2026-07-03" && body.dimensionFilterGroups[0].filters[0].expression === root + "b"));
});

test("a fall of half a place in the top three matters. Separate demand, click rate and mixed changes", async () => {
  await garden({});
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

test("sitemap times may omit seconds and dates one day ahead allow for time zones", async () => {
  logout();
  web({ [root]: "home", [sitemap]: xml({ a: "2024-02-15T06:00+01:00", b: "2027-01-02", c: "2027-01-03" }) });
  await crawlSite(root, { reset: true });
  const { sitemaps } = await report();
  assert.equal(sitemaps.datedEntries, 3);
  assert.deepEqual(sitemaps.findings[0].examples.map((e) => e.page), [root + "c"]);
});
