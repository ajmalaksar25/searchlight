import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import fake from "../test-support/fake-google.cjs";

const { writeSiteJson } = await import("../dist/cache.js");
const { boundaryFor, crawlSite, loadCrawl } = await import("../dist/crawl.js");
const { siteAudit, siteAuditCompare, siteAuditRule } = await import("../dist/siteaudit.js");
const { siteAuditReport } = await import("../dist/report.js");
const { diagnoseSite } = await import("../dist/diagnose.js");
const { captureSnapshot, diffSnapshots, loadSnapshot } = await import("../dist/snapshot.js");
const { daysAgo } = await import("../dist/gsc.js");

const tools = {};
for (const name of ["sites", "insights", "visibility", "analytics", "crawl"]) {
  const { register } = await import(`../dist/tools/${name}.js`);
  register({ registerTool: (name, _, handler) => (tools[name] = handler) }, {
    resolveSite: (siteUrl) => ({ siteUrl }),
    gsc: (await import("../dist/gsc.js")).gscClient,
  });
}
async function call(name, args = {}) {
  const result = await tools[name](args);
  assert.ok(!result.isError, result.content[0].text);
  return JSON.parse(result.content[0].text);
}
const offline = async () => new Response("", { status: 404 });
globalThis.fetch = offline;
afterEach(() => {
  globalThis.fetch = offline;
  fake.state.api = () => ({});
});

function record(url, extra = {}) {
  return { url, finalUrl: url, status: 200, contentType: "text/html", canonical: url, indexable: true,
    redirectChain: [], internalLinks: [], hreflang: [], ...extra };
}
function saveCrawl(site, records, remaining) {
  writeSiteJson(site, "crawl.json", Object.fromEntries(records.map((r) => [r.url, r])));
  writeSiteJson(site, "crawl-state.json", {
    seededAt: "x", done: !remaining, robots: {}, origins: [],
    frontier: Array.from({ length: remaining }, (_, i) => ({ url: site + "next" + i, depth: 0 })),
  });
}

test("an unfinished crawl cannot establish or clear orphans, even for pages revisited", () => {
  const site = "https://links.test/";
  const page = record(site + "alone");
  saveCrawl(site, [page], 1);
  writeSiteJson(site, "crawl-previous.json", { done: true, records: { [page.url]: page } });
  assert.deepEqual(siteAudit(site).graph.orphanSample, []);
  assert.equal(siteAudit(site).metrics.orphans, null);
  assert.match(siteAuditRule(site, "links:orphan").note, /finish/i);
  assert.ok(!siteAuditCompare(site).rules.some((r) => r.rule === "links:orphan" && r.fixed));
  saveCrawl(site, [page], 0);
  assert.equal(siteAuditCompare(site, "links:orphan").pages[0].change, "stillOpen");
});

test("a redirect-heavy sample shows real pages out of known URLs and gets no grade", () => {
  const site = "https://small.test/";
  const records = Array.from({ length: 25 }, (_, i) => record(site + i, i < 3 ? {} : {
    status: 301, redirectChain: [{ status: 301 }], finalUrl: site + "0", indexable: false,
  }));
  saveCrawl(site, records, 241);
  const { audit, markdown } = siteAuditReport(site);
  assert.equal(audit.grade, null);
  assert.equal(audit.score, null);
  for (const text of [audit.headline, markdown]) {
    assert.match(text, /sample/i);
    assert.match(text, /3 .+266/);
    assert.doesNotMatch(text, /clean|\/100|null|Grade [A-F]\b/i);
  }
  saveCrawl(site, [record(site)], 0);
  assert.equal(siteAudit(site).grade, "A");
  saveCrawl(site, [], 0);
  assert.equal(siteAudit(site).grade, null);
});

test("a sample with enough HTML pages still labels the grade as provisional", () => {
  const site = "https://partial.test/";
  saveCrawl(site, Array.from({ length: 20 }, (_, i) => record(site + i)), 10);
  const { audit, markdown } = siteAuditReport(site);
  assert.match(audit.headline, /sample/i);
  assert.doesNotMatch(markdown, /clean|Orphaned \| 0/);
});

test("signed out with no inspections, the report and saved snapshot do not invent a grade", async () => {
  const site = "https://unsigned.test/";
  const d = await diagnoseSite(site);
  assert.equal(d.healthScore, null);
  assert.equal(d.grade, null);
  assert.match(d.headline, /robots\.txt/i);
  assert.match(d.headline, /no pages|no .*inspections/i);
  assert.doesNotMatch(d.headline, /0 of 0|blocking your pages/i);
  const { key, snapshot: saved } = await captureSnapshot(site);
  const loaded = loadSnapshot(site, key);
  assert.equal(loaded.healthScore, null);
  const diff = diffSnapshots(loaded, { ...saved, healthScore: 80, grade: "B" });
  assert.equal(diff.healthScore.change, null);
  assert.doesNotMatch(diff.headline, /null|Health up/);
  const legacy = { ...saved, healthScore: 50, grade: "D", headline: "0 of 0 inspected pages are indexed." };
  delete legacy.scoreVersion;
  writeSiteJson(site, "snapshots/2025-01-01.json", legacy);
  const old = loadSnapshot(site, "2025-01-01");
  assert.equal(old.healthScore, null);
  assert.equal(old.grade, null);
  assert.doesNotMatch(old.headline, /0 of 0/);
});

test("low indexing without a blocker is visible separately from technical health", async () => {
  fake.signIn();
  const site = "https://new.test/";
  const coverage = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [site + i, {
    url: site + i, verdict: i ? "NEUTRAL" : "PASS",
    coverageState: i ? "Discovered - currently not indexed" : "Submitted and indexed",
  }]));
  writeSiteJson(site, "coverage.json", coverage);
  globalThis.fetch = async () => new Response(`<loc>${site}</loc>`);
  const d = await diagnoseSite(site);
  assert.equal(d.triage.fixNow.length, 0);
  assert.ok(d.healthScore >= 70);
  assert.match(d.headline, /1 of 8/);
  assert.match(d.headline, /no .*block/i);
  const { snapshot: now } = await captureSnapshot(site);
  const old = { ...now, healthScore: 12, grade: "F" };
  delete old.scoreVersion;
  const diff = diffSnapshots(old, now);
  assert.equal(diff.healthScore.change, null);
  assert.match(diff.headline, /scoring|not comparable/i);
  globalThis.fetch = offline;
  assert.doesNotMatch((await diagnoseSite(site)).headline, /blocking your pages/i);
  coverage[site + 1].coverageState = "Not found (404)";
  writeSiteJson(site, "coverage.json", coverage);
  assert.match((await diagnoseSite(site)).headline, /1 .*blocking your pages/i);
});

test("path prefixes match whole segments with either trailing slash, including redirects", async () => {
  const site = "https://paths.test/showcase";
  for (const root of [site, site + "/"]) {
    const inside = boundaryFor(root);
    for (const suffix of ["", "/", "/x"]) assert.ok(inside(site + suffix));
    assert.equal(inside(site + "_x"), false);
  }
  const requested = [];
  globalThis.fetch = async (url) => {
    requested.push(url);
    return url === site ? new Response("", { status: 301, headers: { location: "/showcase_x" } }) : offline();
  };
  await crawlSite(site);
  assert.ok(!requested.includes(site + "_x"));
});

test("a shared sitemap and earlier inspections outside the path cannot create blockers", async () => {
  const site = "https://paths.test/showcase/";
  const other = "https://paths.test/search/";
  saveCrawl(site, [record(site)], 0);
  writeSiteJson(site, "coverage.json", { [other]: { url: other, coverageState: "Blocked by robots.txt" } });
  globalThis.fetch = async (url) => new Response(url.endsWith("robots.txt")
    ? "User-agent: *\nDisallow: /search/"
    : `<loc>${other}</loc><loc>${site}</loc>`);
  assert.deepEqual((await diagnoseSite(site)).triage.fixNow, []);
});

test("site totals, queries, AI and trends use the same exclusion and report its size per period", async () => {
  fake.signIn();
  const siteUrl = "sc-domain:shop.test";
  const host = "login.shop.test";
  const login = `https://${host}/`;
  saveCrawl(siteUrl, [record(login, { noindex: true })], 0);
  fake.state.api = (url, body) => {
    if (url.endsWith("/sites")) return { siteEntry: [{ siteUrl }] };
    if (!body) return {};
    const filtered = body.dimensionFilterGroups?.[0].filters.some((f) => f.expression === `://${host}/` && f.operator === "notContains");
    if (!filtered && body.dimensions[0] === "page")
      return { rows: [{ keys: [login], clicks: 0, impressions: body.endDate === daysAgo(2) ? 863 : 700 }] };
    return { rows: [{ keys: [filtered ? "shop" : "login"], impressions: filtered ? 178 : 1041, position: 8 }] };
  };
  const diagnosis = await diagnoseSite(siteUrl);
  const compared = await call("compare_periods", { siteUrl });
  const overview = (await call("account_overview")).sites[0];
  const opportunities = await call("find_opportunities", { siteUrl });
  const ai = await call("ai_visibility", { siteUrl });
  assert.deepEqual([diagnosis.metrics.impressions28d, compared.totals.impressions.current,
    compared.totals.impressions.previous, overview.impressions.now, ai.overall.impressions], Array(5).fill(178));
  assert.equal(opportunities.opportunities[0].query, "shop");
  globalThis.fetch = async (url) => String(url).includes("incidents") ? Response.json([]) : offline();
  const updates = await call("google_updates", { siteUrl });
  for (const r of [diagnosis, overview, opportunities, ai, compared, updates])
    assert.deepEqual(r.hostsLeftOut, [{ host, impressions: 863 }]);
  assert.deepEqual(compared.previousHostsLeftOut, [{ host, impressions: 700 }]);
  const raw = await call("query_search_analytics", { siteUrl, dimensions: ["query"] });
  assert.equal(raw.rows[0].impressions, 1041);
  globalThis.fetch = async () => new Response(`<loc>${login}</loc>`);
  assert.equal((await call("account_overview")).sites[0].impressions.now, 1041);
  // The same redirect must not make a sitemap count for only one report.
  globalThis.fetch = async (url, options) => String(url).endsWith("sitemap.xml") && options.redirect === "manual"
    ? new Response("", { status: 301, headers: { location: "/sitemap-new.xml" } })
    : new Response(`<loc>${login}</loc>`);
  assert.equal((await call("account_overview")).sites[0].impressions.now, (await diagnoseSite(siteUrl)).metrics.impressions28d);
});

test("an empty opportunity list gives the threshold, row count, largest count and a useful next step", async () => {
  fake.signIn();
  fake.state.api = () => ({ rows: [3, 7].map((impressions) => ({ keys: ["small"], impressions, position: 9 })) });
  const r = await call("find_opportunities", { siteUrl: "https://quiet.test/" });
  assert.deepEqual(r.opportunities, []);
  assert.match(r.note, /2 queries/);
  assert.match(r.note, /50/);
  assert.match(r.note, /7/);
  assert.match(r.note, /minImpressions.*[1-7]/);
});

test("budget interruption preserves completed pages and requeues an unfinished fetch without an error", async () => {
  const site = "https://slow.test/";
  saveCrawl(site, [], 2);
  let slow = true;
  globalThis.fetch = async (url, { signal }) => {
    if (slow && url.endsWith("next1")) await new Promise((resolve) => {
      const timer = setTimeout(resolve, 500);
      signal.addEventListener("abort", () => { clearTimeout(timer); resolve(); });
    });
    return new Response("<title>Page</title>", { headers: { "content-type": "text/html" } });
  };
  const p = await crawlSite(site, { timeBudgetMs: 100 });
  assert.equal(p.done, false);
  assert.equal(p.errors, 0);
  assert.match(p.note, /call crawl_site again to continue.*1 page left/i);
  assert.deepEqual(Object.keys(loadCrawl(site)), [site + "next0"]);
  slow = false;
  const resumed = await crawlSite(site);
  assert.equal(resumed.done, true);
  assert.equal(resumed.crawledThisRun, 1);
  assert.equal(resumed.totalCrawled, 2);
});

test("the MCP budget also saves the place in a sitemap index and retries only the interrupted child", async () => {
  const siteUrl = "https://seed.test/";
  const requests = [];
  let slow = true;
  globalThis.fetch = async (url, { signal }) => {
    requests.push(url);
    if (url.endsWith("sitemap.xml")) return new Response(`<sitemapindex><loc>${siteUrl}a.xml</loc><loc>${siteUrl}b.xml</loc></sitemapindex>`);
    if (slow && url.endsWith("b.xml")) await new Promise((resolve) => {
      const timer = setTimeout(resolve, 600);
      signal.addEventListener("abort", () => { clearTimeout(timer); resolve(); });
    });
    if (url.endsWith(".xml")) return new Response(`<loc>${url.slice(0, -4)}</loc>`);
    return new Response("ok", { headers: { "content-type": "text/html" } });
  };
  const p = await call("crawl_site", { siteUrl, timeBudgetSeconds: 0.2 });
  assert.equal(p.done, false);
  assert.match(p.note, /call crawl_site again/i);
  slow = false;
  assert.equal((await call("crawl_site", { siteUrl })).done, true);
  assert.equal(requests.filter((u) => u.endsWith("a.xml")).length, 1);
  assert.deepEqual(Object.keys(loadCrawl(siteUrl)).sort(), [siteUrl, siteUrl + "a", siteUrl + "b"]);
});

test("a slow Google call cannot hold the tool open after its budget", async () => {
  fake.signIn();
  let finished = false;
  fake.state.api = async () => {
    await new Promise((resolve) => setTimeout(resolve, 500));
    finished = true;
    return {};
  };
  const siteUrl = "https://waiting.test/";
  const p = await call("crawl_site", { siteUrl, timeBudgetSeconds: 0.1 });
  assert.equal(finished, false);
  assert.equal(p.done, false);
  fake.state.api = () => ({});
  assert.equal((await crawlSite(siteUrl)).done, true);
});
