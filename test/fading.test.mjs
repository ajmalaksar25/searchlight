import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { account, call, web } from "../test-support/one-site.mjs";

const { crawlSite, loadCrawl } = await import("../dist/crawl.js");
const { logout } = await import("../dist/auth.js");
const { writeSiteJson } = await import("../dist/cache.js");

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

function traffic(before, now, { year = before, queries } = {}) {
  return account(["sc-domain:garden.test"], (url, body) => {
    if (!url.includes("searchAnalytics/query")) return;
    if (body.dataState === "all") return { metadata: { firstIncompleteDate: "2026-12-30" } };
    const current = body.startDate === "2026-10-01";
    if (body.dimensions[0] === "query") {
      const page = body.dimensionFilterGroups[0].filters.find((f) => f.operator === "equals")?.expression;
      return { rows: queries?.(page, current) ?? [] };
    }
    if (body.startDate === "2025-10-01") {
      if (year instanceof Error) throw year;
      return { rows: year };
    }
    return { rows: current ? now : before };
  });
}

test("a host's older pages by clicks lost, the searches on each page and updates in either period only", async () => {
  const siteUrl = "host:garden.test";
  web({
    [feed]: JSON.stringify([update("winter", "2026-12-03"), update("summer", "2026-07-05"), update("last autumn", "2025-11-03")]),
    [root]: "home",
    [sitemap]: xml({ roses: "2026-11-01", bulbs: "2024-06-20", lawns: null, new: null, small: null, steady: null }),
    [root + "roses"]: '<script type="application/ld+json">{"@graph":[{"@type":"Organization","dateModified":"2026-12-25"},{"@type":"Article","dateModified":"2024-02-07T10:00:00Z"}]}</script>',
    [root + "bulbs"]: modified("2024-06-20"),
    [root + "lawns"]: '<p>Last updated <time datetime="2024-05-12">12 May</time></p>',
    [root + "new"]: modified("2026-11-30"),
    [root + "small"]: modified("2024-01-01"),
    [root + "steady"]: modified("2024-01-01"),
  });
  await crawlSite(siteUrl, { reset: true });
  const calls = traffic(
    [row("lawns", 60), row("bulbs", 100), row("roses", 140), row("new", 500), row("small", 29), row("steady", 150)],
    [row("roses", 30, 700, 10), row("lawns", 25, 995, 4.2), row("bulbs", 35, 350, 4.1), row("small", 0), row("steady", 148), row("new", 2)],
    { queries: (page, now) => [
      { keys: ["grow " + page.slice(root.length)], clicks: now ? 5 : 28 },
      { keys: ["tools"], clicks: now ? 9 : 6 },
      ...(!now ? [{ keys: ["no longer shown"], clicks: 30 }] : []),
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
  assert.match(roses.advice, /merge/i);
  assert.deepEqual(bulbs.lastChange, { date: "2024-06-20", source: "article:modified_time" });
  assert.match(bulbs.signal, /demand may have fallen/i);
  assert.match(bulbs.advice, /seasonal.*retire/i);
  assert.deepEqual(lawns.lastChange, { date: "2024-05-12", source: "time" });
  assert.match(lawns.signal, /click rate fell from 6% to 2.51%.*impressions/i);
  assert.match(lawns.advice, /title and description/i);
  assert.match(advice, /Changing only the date does not help/);
  for (const p of search.pages) {
    assert.deepEqual(p.fallingQueries, [{ query: "grow " + p.page.slice(root.length), before: 28, now: 5, clicksLost: 23 }]);
  }
  const requests = calls.filter(({ body }) => body?.dimensions);
  assert.equal(requests.filter(({ body }) => body.dimensions[0] === "query").length, 6);
  for (const { body, url } of requests) {
    assert.ok(url.includes("sc-domain:garden.test"));
    assert.ok(body.dimensionFilterGroups[0].filters.some((f) => f.operator === "includingRegex" && !new RegExp(f.expression).test("https://shop.garden.test/")));
  }
});

test("no year-ago rows means the preceding 90 days and a warning about seasons", async () => {
  web({
    [root]: "home", [feed]: "[]", [sitemap]: xml({ file: null, article: "2023-02-15T06:00:00+01:00", event: "2027-01-02" }),
    [root + "file"]: { body: "guide", headers: { "last-modified": "Sun, 01 Jan 2023 00:00:00 GMT" } },
    [root + "article"]: "article",
    [root + "event"]: '<time datetime="2021-01-01">Published in 2021</time><time hidden class="updated" datetime="2022-04-01">hidden</time>' +
      modified("2025-02-30"),
  });
  await crawlSite(root, { reset: true });
  traffic([row("file", 60), row("article", 30), row("event", 100)], [row("file", 5), row("article", 20), row("event", 2)], { year: [] });
  const { search } = await report();
  assert.deepEqual(search.windows.previous, { startDate: "2026-07-03", endDate: "2026-09-30" });
  assert.match(search.windows.comparison, /preceding 90 days.*seasonal/i);
  assert.deepEqual(search.pages[0].lastChange, { date: "2023-01-01", source: "HTTP Last-Modified" });
  assert.deepEqual(search.pages[1].lastChange, { date: "2023-02-15", source: "sitemap lastmod" });
  assert.equal(search.ageUnknown.pages[0].page, root + "event");
  assert.equal(search.ageUnknown.pages[0].lastChange, "not known");
});

test("a saved crawl from before date checks still loads. Failed reads do not turn into zero clicks", async () => {
  web({ [feed]: "[]" });
  writeSiteJson(root, "crawl.json", { [root]: { url: root, status: 200, title: "Old guide", fetchedAt: "2025-01-01" } });
  writeSiteJson(root, "crawl-state.json", { lastRunAt: "2025-01-01", frontier: [], done: true });
  traffic([row("", 90)], [row("", 30)], { year: new Error("history expired"), queries: () => { throw new Error("unavailable"); } });
  const result = await report();
  assert.equal(loadCrawl(root)[root].title, "Old guide");
  assert.match(result.note, /reset: true/);
  assert.deepEqual(result.sitemaps.findings, []);
  assert.equal(result.search.ageUnknown.pages[0].lastChange, "not known");
  assert.match(result.search.ageUnknown.pages[0].fallingQueries, /could not return/);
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
  assert.deepEqual(search.pages.map((p) => p.lastChange), [{ source: "time", date: "2024-03-02" }]);
  assert.deepEqual(search.ageUnknown.pages.map((p) => p.lastChange), ["not known", "not known"]);
});

test("zero clicks with impressions is a loss. An absent page or missing position cannot establish why", async () => {
  web({ [feed]: "[]", [root]: modified("2023-05-01") });
  await crawlSite(root, { reset: true });
  traffic([row("", 80), row("missing", 400)], [row("", 0, 800, null)]);
  const { search } = await report({ limit: 1 });
  assert.equal(search.total, 1);
  assert.equal(search.pages[0].clicksLost, 80);
  assert.match(search.pages[0].signal, /do not point to one reason/);
  assert.deepEqual(search.noCurrentRow.examples, [{ page: root + "missing", clicksBefore: 400 }]);
});

test("signed out, a sitemap index keeps each child's dates separate and leaves an honest file quiet", async () => {
  logout();
  const bad = root + "bad.xml";
  const good = root + "good.xml";
  const asked = web({
    [root]: "home",
    [sitemap]: `<sitemapindex><sitemap><loc>${good}</loc><lastmod>2099-01-01</lastmod></sitemap><sitemap><loc>${bad}</loc></sitemap></sitemapindex>`,
    [good]: xml({ a: "2024-03-09", b: "2025-07-12", c: "2027-01-01" }),
    [bad]: xml({ d: "2024-03-10", e: "2024-03-10", f: "2024-03-10" }),
    [root + "a"]: modified("2024-03-09"), [root + "b"]: modified("2025-07-12"), [root + "c"]: modified("2027-01-01"),
  });
  await crawlSite(root, { reset: true });
  const count = asked.length;
  const { search, sitemaps } = await report();
  assert.match(search.note, /sign in/i);
  assert.equal(asked.length, count);
  assert.equal(sitemaps.checked, 2);
  assert.equal(sitemaps.datedEntries, 6);
  assert.equal(sitemaps.findings.length, 1);
  assert.equal(sitemaps.findings[0].sitemap, bad);
  assert.match(sitemaps.findings[0].reason, /same date/);
  assert.equal(sitemaps.findings[0].count, 3);
  assert.match(sitemaps.source, /developers.google.com\/search\/docs\/.*build-sitemap/);
});

test("future dates and dates much newer than a page are reported with their own evidence even in a sample", async () => {
  logout();
  web({
    [root]: modified("2021-12-31"),
    [sitemap]: xml({ "": "2026-12-01", later: "2028-02-01", invalid: "2026-01-12T04:00:00", missing: null }),
  });
  await crawlSite(root, { reset: true, maxPages: 1 });
  const { note, sitemaps } = await report();
  assert.match(note, /sample/);
  assert.equal(sitemaps.datedEntries, 2);
  const newer = sitemaps.findings.find((f) => /newer/.test(f.reason));
  assert.deepEqual(newer.examples[0], { page: root, lastmod: "2026-12-01", pageModified: { date: "2021-12-31", source: "article:modified_time" } });
  assert.equal(sitemaps.findings.find((f) => /future/.test(f.reason)).examples[0].page, root + "later");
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
