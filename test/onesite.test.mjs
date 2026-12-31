import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import google from "../test-support/fake-google.cjs";

const { boundaryFor, sitesOn } = await import("../dist/util/web.js");
const { runSearchAnalytics, propertyFor, submittedSitemaps } = await import("../dist/gsc.js");
const { refreshCoverage, loadCoverage, splitCoverage } = await import("../dist/coverage.js");
const { crawlSite, loadCrawl } = await import("../dist/crawl.js");
const { diagnoseSite } = await import("../dist/diagnose.js");
const { siteAudit, siteAuditCompare } = await import("../dist/siteaudit.js");
const { captureSnapshot, diffSnapshots } = await import("../dist/snapshot.js");
const { quotaUsedToday, readSiteJson, writeSiteJson } = await import("../dist/cache.js");

const realFetch = globalThis.fetch;
beforeEach(() => google.signIn());
afterEach(() => (globalThis.fetch = realFetch));

/** url -> html, or { status, body, headers }. A host nobody serves fails like DNS does. */
function web(pages) {
  const asked = [];
  globalThis.fetch = async (url) => {
    asked.push(String(url));
    if (!Object.keys(pages).some((u) => new URL(u).host === new URL(url).host)) throw new TypeError("fetch failed");
    const p = typeof pages[url] === "string" ? { body: pages[url] } : (pages[url] ?? { status: 404 });
    return new Response(p.body ?? "", { status: p.status ?? 200, headers: { "content-type": "text/html", ...p.headers } });
  };
  return asked;
}

/** A Google account with these properties. Records every call that names one. */
function account(properties, { sitemaps = [], pages = [] } = {}) {
  const calls = [];
  google.state.api = (url, body) => {
    calls.push({ url: decodeURIComponent(url), body });
    if (url.endsWith("/sites")) return { siteEntry: properties.map((siteUrl) => ({ siteUrl, permissionLevel: "siteOwner" })) };
    if (url.includes("/sitemaps")) return { sitemap: sitemaps.map((path) => ({ path })) };
    if (url.includes(":inspect")) return { inspectionResult: { indexStatusResult: { verdict: "PASS", coverageState: "Submitted and indexed" } } };
    if (body?.dimensions?.[0] === "page") return { rows: pages.map((p) => ({ keys: [p], clicks: 1, impressions: 10 })) };
    return { rows: [{ clicks: 1, impressions: 10, position: 3 }] };
  };
  return calls;
}

test("one site covers www and not, and nothing else on the domain", () => {
  const on = boundaryFor("host:a.test");
  assert.deepEqual(["https://a.test/", "https://www.a.test/x", "http://a.test/y"].map(on), [true, true, true]);
  assert.deepEqual(["https://shop.a.test/", "https://nota.test/", "https://a.test.evil.test/", "ftp://a.test/", "x"].map(on), [false, false, false, false, false]);
});

test("search numbers of one site come from its domain property, filtered to its pages", async () => {
  const calls = account(["https://other.test/", "sc-domain:one.test"]);
  await runSearchAnalytics({ siteUrl: "host:one.test", dimensionFilters: [{ dimension: "country", expression: "are" }] });
  const { url, body } = calls.at(-1);
  assert.match(url, /sites\/sc-domain:one\.test\//);
  const [group] = body.dimensionFilterGroups;
  assert.equal(group.filters.length, 2, "the caller's own filter stays");
  const re = new RegExp(group.filters[1].expression);
  assert.ok(re.test("https://www.one.test/blog") && re.test("http://one.test/"));
  assert.ok(!re.test("https://shop.one.test/") && !re.test("https://oneXtest/"));
});

test("a real property gets no extra filter", async () => {
  const calls = account(["sc-domain:plain.test"]);
  await runSearchAnalytics({ siteUrl: "sc-domain:plain.test" });
  assert.equal(calls.at(-1).body.dimensionFilterGroups, undefined);
  assert.equal(calls.length, 1, "and no lookup");
});

test("the closest property is used, and a missing one is named", async () => {
  account(["sc-domain:deep.test", "sc-domain:blog.deep.test"]);
  assert.equal(await propertyFor("host:en.blog.deep.test"), "sc-domain:blog.deep.test");
  account(["https://prefix.test/", "https://www.prefix.test/"]);
  await assert.rejects(propertyFor("host:prefix.test"), /needs a domain property.*https:\/\/prefix\.test\/ and https:\/\/www\.prefix\.test\//);
  account(["sc-domain:www.narrow.test"]);
  await assert.rejects(propertyFor("host:narrow.test"), /No Search Console property/, "a property of www alone lacks the bare address");
  account(["sc-domain:eep.test"]);
  await assert.rejects(propertyFor("host:other-deep.test"), /No Search Console property of this account contains other-deep\.test/);
});

test("coverage of one site leaves its neighbours alone and counts against the shared quota", async () => {
  web({ "https://www.cov.test/sitemap.xml": "<urlset><loc>https://www.cov.test/a</loc></urlset>" });
  const calls = account(["sc-domain:cov.test"], {
    sitemaps: ["https://www.cov.test/sitemap.xml", "https://shop.cov.test/sitemap.xml"],
    pages: ["https://cov.test/", "https://shop.cov.test/x"],
  });
  assert.equal((await submittedSitemaps("host:cov.test")).length, 1);
  const p = await refreshCoverage("host:cov.test");
  assert.deepEqual(Object.keys(loadCoverage("host:cov.test")).sort(), ["https://cov.test/", "https://www.cov.test/a"]);
  assert.ok(calls.filter((c) => c.url.includes(":inspect")).every((c) => c.body.siteUrl === "sc-domain:cov.test"));
  assert.equal(p.quotaUsedToday, 2);
  assert.equal(quotaUsedToday("sc-domain:cov.test"), 2);
});

test("pages taken down leave the counts, and stay visible while Google lists one", async () => {
  const site = "sc-domain:down.test";
  const at = (p) => "https://down.test/" + p;
  const map = (...paths) => ({ [at("sitemap.xml")]: "<urlset>" + paths.map((p) => `<loc>${at(p)}</loc>`).join("") + "</urlset>" });
  const listed = { sitemaps: [at("sitemap.xml")], pages: [at("")] };
  const nextDay = () => writeSiteJson(site, "meta.json", { ...readSiteJson(site, "meta.json", {}), lastCandidateRefresh: "2026-01-01" });
  const gone = () => splitCoverage(site).noLongerListed.map((r) => r.url);
  account([site], listed);
  web(map("a", "old", "older"));
  assert.equal((await refreshCoverage(site)).totalInspected, 4);
  assert.deepEqual(gone(), []);
  const cache = loadCoverage(site);
  cache[at("old")] = { ...cache[at("old")], verdict: "NEUTRAL", coverageState: "URL is unknown to Google" };
  writeSiteJson(site, "coverage.json", cache);

  nextDay();
  web({ [at("sitemap.xml")]: { status: 503 } });
  assert.equal((await refreshCoverage(site)).noLongerListed, 0, "a sitemap that could not be read proves nothing");
  nextDay();
  web({ [at("sitemap.xml")]: "<html>Back soon</html>" });
  assert.equal((await refreshCoverage(site)).noLongerListed, 0, "nor does another page in its place");

  nextDay();
  web(map("a"));
  const p = await refreshCoverage(site);
  assert.deepEqual([p.totalCandidates, p.totalInspected, p.noLongerListed], [2, 2, 2]);
  assert.deepEqual(gone(), [at("older"), at("old")], "the one Google still lists comes first");
  writeSiteJson(site, "meta.json", { lastCandidateRefresh: new Date().toISOString() });
  assert.deepEqual(gone(), []);
  assert.equal((await refreshCoverage(site)).noLongerListed, 2, "a list saved by an older version is read again at once");
  const { triage, metrics } = await diagnoseSite(site);
  assert.deepEqual([metrics.indexed, metrics.notIndexed, metrics.inspected], [2, 0, 2]);
  const info = triage.looksScaryButFine.find((f) => f.id === "coverage:no-longer-listed");
  assert.match(info.title, /^2 addresses are no longer/);
  assert.match(info.why, /still lists 1 of them/);
  assert.ok(!JSON.stringify(triage).includes("unknown to Google"));

  writeSiteJson(site, "crawl.json", { [at("old")]: { url: at("old"), status: 200, redirectChain: [] } });
  assert.deepEqual(gone(), [at("older"), at("old")], "a crawl from before it was taken down changes nothing");
});

test("a crawl of one site does not wander to a subdomain, and needs no sign-in", async () => {
  web({
    "https://solo.test/": { status: 307, headers: { location: "https://www.solo.test/" } },
    "https://www.solo.test/": '<a href="/a">a</a><a href="https://app.solo.test/">app</a>',
    "https://www.solo.test/a": "a",
    "https://app.solo.test/": "app",
  });
  google.state.api = () => { throw new Error("no account"); };
  assert.equal((await crawlSite("host:solo.test")).done, true);
  assert.deepEqual(Object.keys(loadCrawl("host:solo.test")).sort(), ["https://solo.test/", "https://www.solo.test/", "https://www.solo.test/a"]);
  const audit = siteAudit("host:solo.test");
  assert.equal(audit.scopeNote, undefined);
  const canonical = audit.findings.find((f) => f.id === "canonical:missing");
  assert.equal(canonical.severity, "warning", "www and the bare address compete");
  assert.match(canonical.why, /compete/);
});

test("a missing canonical stays a detail when the site has one address", async () => {
  web({ "https://calm.test/": "x", "https://www.calm.test/": { status: 301, headers: { location: "https://calm.test/" } } });
  await crawlSite("host:calm.test");
  assert.equal(siteAudit("host:calm.test").findings.find((f) => f.id === "canonical:missing").severity, "info");
});

test("a domain that holds several sites says so", () => {
  const mixed = sitesOn("sc-domain:m.test", ["https://m.test/", "https://www.m.test/a", "https://app.m.test/"]);
  assert.deepEqual(mixed.sites, [{ host: "m.test", pages: 2 }, { host: "app.m.test", pages: 1 }]);
  assert.match(mixed.scopeNote, /"host:m\.test"/);
  assert.equal(sitesOn("sc-domain:m.test", ["https://m.test/", "https://www.m.test/a"]), undefined);
  assert.equal(sitesOn("host:m.test", ["https://m.test/", "https://app.m.test/"]), undefined);
});

test("broken share images and heavy images are found, without asking private addresses", async () => {
  const share = (src) => `<meta property="og:image" content="${src}">`;
  const image = (kb) => ({ body: "", headers: { "content-type": "image/png", "content-length": String(kb * 1024) } });
  const asked = web({
    "https://img.test/": `${share("/og?gone")}<img src="/big.png"><img src="/small.png"><img src="/big2.png" srcset="/s.png 1x"><a href="/ok">o</a><a href="/page">p</a>`,
    "https://img.test/ok": `${share("https://cdn.test/og.png")}<img src="http://192.168.1.1/x.png"><img src="https://10.0.0.1/x.png"><img src="https://nas.local/x.png">`,
    "https://img.test/page": share("/"),
    "https://img.test/big.png": image(983),
    "https://img.test/big2.png": image(983),
    "https://img.test/small.png": image(20),
    "https://cdn.test/og.png": { status: 302, headers: { location: "https://10.0.0.2/secret" } },
  });
  assert.equal((await crawlSite("https://img.test/")).done, true);
  const found = Object.fromEntries(siteAudit("https://img.test/").findings.map((f) => [f.id, f.sampleUrls]));
  assert.deepEqual(found["social:image-broken"].sort(), ["https://img.test/", "https://img.test/page"]);
  assert.deepEqual(found["img:heavy"], ["https://img.test/"]);
  assert.deepEqual(loadCrawl("https://img.test/")["https://img.test/"].heavyImages, [{ url: "https://img.test/big.png", kb: 983 }]);
  assert.deepEqual(asked.filter((u) => /192\.168|10\.0\.0|\.local/.test(u)), []);
});

test("pages only the second crawl came across are not called new problems", async () => {
  const pages = { "https://wide.test/": '<title>Home</title><link rel="canonical" href="https://wide.test/">' };
  web(pages);
  account(["sc-domain:wide.test"]);
  await crawlSite("sc-domain:wide.test");
  for (const n of [1, 2, 3]) pages[`https://app.wide.test/${n}`] = "no title";
  account(["sc-domain:wide.test"], { pages: [1, 2, 3].map((n) => `https://app.wide.test/${n}`) });
  await crawlSite("sc-domain:wide.test", { reset: true });
  const cmp = siteAuditCompare("sc-domain:wide.test");
  assert.match(cmp.note, /Don't compare the two grades.*3 only now, 0 only before/);
  assert.deepEqual(cmp.rules.find((r) => r.rule === "title:missing"), { rule: "title:missing", fixed: 0, new: 0, stillOpen: 0, notCheckedBefore: 3 });
});

test("a baseline holds the page checks, and the report shows them before and after", async () => {
  const pages = { "https://proof.test/": '<title>Home</title><a href="/a">a</a>', "https://proof.test/a": "<title>A</title>" };
  web(pages);
  account(["sc-domain:proof.test"]);
  const site = "host:proof.test";
  assert.equal((await captureSnapshot(site)).snapshot.pageChecks, undefined, "no crawl yet");
  await crawlSite(site);
  const before = (await captureSnapshot(site)).snapshot;
  assert.equal(before.pageChecks.affected["canonical:missing"], 2);
  assert.match(diffSnapshots(before, (await captureSnapshot(site)).snapshot).pageChecks.note, /same crawl/);

  for (const url of Object.keys(pages)) pages[url] += `<link rel="canonical" href="${url}">`;
  await crawlSite(site, { reset: true });
  const report = diffSnapshots(before, (await captureSnapshot(site)).snapshot);
  assert.deepEqual(report.pageChecks.improved, [{ rule: "canonical:missing", before: 2, after: 0, fixed: 2, new: 0, stillOpen: 0 }]);
  assert.deepEqual(report.pageChecks.worse, []);
  assert.equal(report.pageChecks.note, undefined);
  assert.match(report.headline, /Pages fixed in 1 page check/);
});

test("a crawl saved before images were checked does not make old images look new", async () => {
  const url = "https://old.test/";
  web({ [url]: '<title>T</title><img src="/big.png">', [url + "big.png"]: { headers: { "content-type": "image/png", "content-length": "900000" } } });
  await crawlSite(url);
  const { images, heavyImages, shareImage, ...old } = loadCrawl(url)[url];
  await crawlSite(url, { reset: true });
  writeSiteJson(url, "crawl-previous.json", { done: true, records: { [url]: old } });
  assert.deepEqual(siteAuditCompare(url).rules.find((r) => r.rule === "img:heavy"), { rule: "img:heavy", fixed: 0, new: 0, stillOpen: 0, notCheckedBefore: 1 });
});
