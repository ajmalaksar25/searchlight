// What could not be read, on the site or at Google, is neither solved nor new. And what belongs to a part of a site is
// not taken for the whole.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { account, blocked, call, full, own, twice, web } from "../test-support/one-site.mjs";

const { crawlSite } = await import("../dist/crawl.js");
const { captureSnapshot, diffSnapshots } = await import("../dist/snapshot.js");
const { writeSiteJson, readSiteJson, takeQuota, quotaUsedToday } = await import("../dist/cache.js");
const { siteDir } = await import("../dist/config.js");
const { refreshCoverage, loadCoverage } = await import("../dist/coverage.js");
const { addWork, workDuring } = await import("../dist/clients.js");
const { matchProperty } = await import("../dist/ga.js");

const to = (location) => ({ status: 301, headers: { location } });
const xml = (body) => ({ body, headers: { "content-type": "text/xml" } });
const map = (...urls) => xml(`<urlset>${urls.map((u) => `<url><loc>${u}</loc></url>`).join("")}</urlset>`);
const index = (...urls) => xml(`<sitemapindex>${urls.map((u) => `<sitemap><loc>${u}</loc></sitemap>`).join("")}</sitemapindex>`);
const noindex = '<meta name="robots" content="noindex">';
const ids = (list = []) => list.map((f) => f.id).sort();

/** Two snapshots, with the site and Google's answers as they are at each. */
async function frozen(site, before, after, { indexed = [], google = [true, true] } = {}) {
  const inspected = (urls) => Object.fromEntries(urls.map((url) => [url, { url, verdict: "PASS", coverageState: "Submitted and indexed", inspectedAt: new Date().toISOString() }]));
  const home = `https://${site.replace(/^\w[\w-]*:/, "").replace(/^\/\/|\/$/g, "")}/`;
  writeSiteJson(site, "coverage.json", inspected([home, ...indexed]));
  const snapshots = [];
  for (const [i, pages] of [before, after].entries()) {
    account([site.replace("host:", "sc-domain:")], (url) => {
      if (!url.includes("/sitemaps")) return undefined;
      if (google[i] instanceof Error) throw google[i];
      return { sitemap: google[i] ? [{ path: `${home}sitemap.xml` }] : [] };
    });
    web(pages);
    await crawlSite(site, { reset: true });
    snapshots.push((await captureSnapshot(site)).snapshot);
  }
  return diffSnapshots(...snapshots);
}
function unproven(report, id) {
  assert.ok(ids(report.issues.unconfirmed).includes(id), JSON.stringify(report.issues));
  assert.ok(!ids([...report.issues.resolved, ...report.issues.new]).includes(id));
  assert.equal(report.healthScore.change, null);
  assert.doesNotMatch(report.headline, /Health (up|down)/);
}

test("an indexed page that now redirects to a dead one is still broken", async () => {
  const u = "https://deadend.test/";
  const page = { [u]: full(own(u)), [u + "sitemap.xml"]: map(u, u + "old") };
  const id = "reconcile:indexed-broken";
  const options = { indexed: [u + "old"] };
  const dead = { ...page, [u + "old"]: { status: 404 } };
  for (const end of [{ status: 404 }, full(noindex), to(u + "new")]) {
    const r = await frozen("host:deadend.test", dead, { ...page, [u + "old"]: to(u + "new"), [u + "new"]: end }, options);
    assert.ok(ids(r.issues.persisting).includes(id), JSON.stringify(r.issues));
  }
  const fixed = await frozen("host:deadend.test", dead, { ...page, [u + "old"]: to(u + "new"), [u + "new"]: full() }, options);
  assert.ok(ids(fixed.issues.resolved).includes(id));
  unproven(await frozen("host:deadend.test", dead, { ...page, [u + "old"]: to("https://elsewhere.test/") }, options), id);
});

test("a page that redirects to www is not fixed there without a look", async () => {
  const [u, w] = ["https://outward.test/", "https://www.outward.test/a"];
  const bare = { status: 200, body: "<p>text</p>" };
  const home = { [u]: full('<a href="/a">a</a>' + own(u)) };
  for (const there of [{ status: 404 }, bare, full()]) {
    const r = await twice(u, { ...home, [u + "a"]: bare }, { ...home, [u + "a"]: to(w), [w]: there });
    for (const id of ["title:missing", "meta:missing", "h1:missing"]) assert.deepEqual(r.get(id), { rule: id, fixed: 0, new: 0, stillOpen: 0, notRecrawled: 1 });
  }
});

test("a sitemap that cannot be read does not empty itself", async () => {
  const u = "https://partmap.test/";
  const site = "host:partmap.test";
  const id = "reconcile:sitemap-noindex";
  const pages = { [u]: full('<a href="/p">p</a>' + own(u)), [u + "p"]: full(noindex + own(u + "p")), [u + "sitemap.xml"]: index(u + "pages.xml", u + "posts.xml"), [u + "pages.xml"]: map(u), [u + "posts.xml"]: map(u + "p") };
  const lost = [{ status: 503 }, { fails: true }, { body: "<html>We will be back</html>" }];
  for (const answer of lost) {
    unproven(await frozen(site, pages, { ...pages, [u + "posts.xml"]: answer }), id);
    unproven(await frozen(site, { ...pages, [u + "posts.xml"]: answer }, pages), id);
  }
  // The whole sitemap, or the robots.txt that names it.
  const named = { ...pages, [u + "sitemap.xml"]: { status: 404 }, [u + "map.xml"]: pages[u + "sitemap.xml"], [u + "robots.txt"]: `Sitemap: ${u}map.xml` };
  unproven(await frozen(site, named, { ...named, [u + "map.xml"]: { status: 503 } }), id);
  unproven(await frozen(site, named, { ...named, [u + "robots.txt"]: { status: 503 } }), id);
  for (const answer of [map(), map(u), { status: 404 }]) {
    const r = await frozen(site, pages, { ...pages, [u + "posts.xml"]: answer });
    assert.ok(ids(r.issues.resolved).includes(id), "taken out of the sitemap");
  }
  // A sitemap that never could be read hides nothing the first one had.
  const always = { ...pages, [u + "sitemap.xml"]: index(u + "pages.xml", u + "posts.xml", u + "broken.xml"), [u + "broken.xml"]: { status: 503 } };
  assert.ok(ids((await frozen(site, always, { ...always, [u + "posts.xml"]: map(u) })).issues.resolved).includes(id));
});

test("a page listed under another host or spelling is the same page", async () => {
  const [u, w] = ["https://relist.test/", "https://www.relist.test/"];
  const before = { [u]: full('<a href="/p">p</a>' + own(u)), [u + "p"]: full(noindex), [w]: to(u), [u + "sitemap.xml"]: map(u + "p") };
  const after = { [w]: full('<a href="/p">p</a>' + own(w)), [w + "p"]: { fails: true }, [u]: to(w), [w + "sitemap.xml"]: map(w + "p"), [u + "sitemap.xml"]: { status: 404 } };
  unproven(await frozen("host:relist.test", before, after), "reconcile:sitemap-noindex");
});

test("robots.txt that gives no answer lifts no block", async () => {
  const u = "https://shutmap.test/";
  const pages = { [u]: full(own(u)), [u + "sitemap.xml"]: map(u, u + "b"), [u + "b"]: full(), [u + "robots.txt"]: blocked("/b") };
  const site = "host:shutmap.test";
  unproven(await frozen(site, pages, { ...pages, [u + "robots.txt"]: { status: 503 } }), "reconcile:sitemap-robots");
  assert.ok(ids((await frozen(site, pages, { ...pages, [u + "robots.txt"]: "" })).issues.resolved).includes("reconcile:sitemap-robots"));
  const closed = { ...pages, [u + "robots.txt"]: blocked("/") };
  unproven(await frozen(site, closed, { ...closed, [u + "robots.txt"]: { fails: true } }), "robots:google-blocked");
});

test("when Google does not answer, a sitemap was neither submitted nor taken back", async () => {
  const u = "https://asleep.test/";
  const pages = { [u]: full(own(u)), [u + "sitemap.xml"]: map(u) };
  const down = new Error("backendError");
  const id = "sitemap:not-submitted";
  unproven(await frozen("host:asleep.test", pages, pages, { google: [false, down] }), id);
  unproven(await frozen("host:asleep.test", pages, pages, { google: [down, false] }), id);
  assert.ok(ids((await frozen("host:asleep.test", pages, pages, { google: [false, true] })).issues.resolved).includes(id));
});

test("a site that did not answer at all has not lost its sitemap", async () => {
  const u = "https://offline.test/";
  const pages = { [u]: full(own(u)), [u + "sitemap.xml"]: map(u) };
  unproven(await frozen("host:offline.test", pages, { [u]: { fails: true }, [u + "sitemap.xml"]: { fails: true }, [u + "robots.txt"]: { fails: true } }), "sitemap:unreadable");
  assert.ok(ids((await frozen("host:offline.test", pages, { [u]: pages[u] })).issues.new).includes("sitemap:unreadable"));
});

test("a canonical is not newly wrong because the page it names can now be read", async () => {
  const u = "https://target.test/";
  const id = "reconcile:canonical-nonindexable";
  const pages = (b, canonical = u + "b") => ({ [u]: full('<a href="/a">a</a><a href="/b">b</a>' + own(u)), [u + "a"]: full(own(canonical)), [u + "b"]: b, [u + "sitemap.xml"]: map(u) });
  const hidden = full(noindex);
  unproven(await frozen("host:target.test", pages({ fails: true }), pages(hidden)), id);
  unproven(await frozen("host:target.test", pages(hidden), pages({ fails: true })), id);
  assert.ok(ids((await frozen("host:target.test", pages(full()), pages(hidden))).issues.new).includes(id));
  assert.ok(ids((await frozen("host:target.test", pages(hidden), pages(hidden, u + "a"))).issues.resolved).includes(id));
});

test("a link that never reaches the page does not end its being an orphan", async () => {
  const u = "https://slashlink.test/";
  const page = (more = "") => ({ [u]: full(more + own(u)), [u + "leaf"]: full(own(u + "leaf")), [u + "sitemap.xml"]: map(u + "leaf") });
  const link = '<a href="/leaf/">l</a>';
  for (const more of [{}, { [u + "leaf/"]: { status: 503 } }, { [u + "robots.txt"]: blocked("/leaf/") }]) {
    const r = await twice("host:slashlink.test", page(), { ...page(link), ...more });
    assert.equal(r.get("links:orphan").fixed, 0);
    const back = await twice("host:slashlink.test", { ...page(link), ...more }, page());
    assert.equal(back.get("links:orphan").new, 0);
  }
  assert.equal((await twice("host:slashlink.test", page(), { ...page(link), [u + "leaf/"]: to(u + "leaf") })).get("links:orphan").fixed, 1);
});

test("a broken link taken away while the site moves to www is fixed", async () => {
  const [u, w] = ["https://movefix.test/", "https://www.movefix.test/"];
  const before = { [u]: full('<a href="/a">a</a>' + own(u)), [u + "a"]: full('<a href="/dead">d</a>' + own(u + "a")), [w]: to(u) };
  const after = (a) => ({ [w]: full('<a href="/a">a</a>' + own(w)), [w + "a"]: a, [u]: to(w) });
  assert.equal((await twice("host:movefix.test", before, after(full(own(w + "a"))))).get("status:4xx").fixed, 1);
  assert.equal((await twice("host:movefix.test", before, after({ status: 503 }))).get("status:4xx").fixed, 0);
});

test("coverage runs side by side keep each other's answers and ask nothing twice", async () => {
  const site = "sc-domain:sideby.test";
  const urls = Array.from({ length: 6 }, (_, i) => `https://sideby.test/${i}`);
  writeSiteJson(site, "candidates.json", urls);
  writeSiteJson(site, "meta.json", { lastCandidateRefresh: new Date().toISOString(), candidatesComplete: true });
  const asked = [];
  let release;
  const held = new Promise((resolve) => (release = resolve));
  account([site], (url, body) => {
    if (!url.includes("urlInspection")) return undefined;
    asked.push(body.inspectionUrl);
    const answer = { inspectionResult: { indexStatusResult: { verdict: "PASS", coverageState: "Submitted and indexed" } } };
    return asked.length === 1 ? held.then(() => answer) : answer;
  });
  const slow = refreshCoverage(site, 1);
  while (!asked.length) await new Promise((r) => setTimeout(r, 5));
  const quick = await refreshCoverage(site, 2);
  assert.equal(quick.inspectedThisRun, 2);
  release();
  const last = await slow;
  assert.equal(last.totalInspected, 3);
  assert.equal(last.pendingAfter, 3);
  assert.equal(Object.keys(loadCoverage(site)).length, 3);
  assert.equal(new Set(asked).size, asked.length);
  assert.equal(quotaUsedToday(site), 3);
  assert.equal((await refreshCoverage(site, 100)).pendingAfter, 0);
  assert.equal(asked.length, 6);
  assert.deepEqual(readSiteJson(site, "inspecting.json", null), {});
});

test("Analytics of one folder is not offered for the whole site, nor for another folder", async () => {
  account([], (url) => {
    if (url.includes("accountSummaries")) return { accountSummaries: [{ propertySummaries: [{ property: "properties/7", displayName: "Shop" }] }] };
    if (url.includes("dataStreams")) return { dataStreams: [{ name: "x/1", webStreamData: { defaultUri: "https://acme.test/shop/", measurementId: "G-SHOP" } }] };
  });
  for (const site of ["host:acme.test", "sc-domain:acme.test", "https://acme.test/", "https://acme.test/blog/"]) {
    const { property, candidates } = await matchProperty(site);
    assert.equal(property, null, site);
    assert.deepEqual(candidates.map((p) => p.propertyId), ["7"]);
    const tag = await call("ga_measurement_id", { siteUrl: site });
    assert.equal(tag.found, false);
    assert.equal(tag.gtagSnippet, undefined);
    assert.equal((await call("ga_measurement_id", { siteUrl: site, propertyId: "7" })).found, false);
    const setup = await call("setup_status", { siteUrl: site });
    assert.equal(setup.ga4, null);
    assert.match(setup.gaps.join(), /No GA4 property/);
  }
  assert.equal((await call("ga_measurement_id", { siteUrl: "https://acme.test/shop/" })).measurementId, "G-SHOP");
  assert.equal((await call("setup_status", { siteUrl: "https://acme.test/shop/" })).ga4.propertyId, "7");
});

test("a report on one address leaves out work on another subdomain too", () => {
  const day = "2026-11-01";
  addWork("sc-domain:firm.test", [{ date: day, what: "Shop", url: "https://shop.firm.test/p" }, { date: day, what: "Main", url: "https://www.firm.test/a" }, { date: day, what: "All" }]);
  for (const site of ["https://firm.test/", "https://www.firm.test/", "host:firm.test"]) {
    assert.deepEqual(workDuring(site, day, day).map((e) => e.what).sort(), ["All", "Main"], site);
  }
  assert.equal(workDuring("sc-domain:firm.test", day, day).length, 3);
});

test("a folder that cannot be locked gives an error instead of hanging", { timeout: 40000 }, async () => {
  const script = `
    const fs = (await import("node:fs")).default;
    const { takeQuota } = await import(${JSON.stringify(new URL("../dist/cache.js", import.meta.url).href)});
    const [make, now] = [fs.mkdirSync, Date.now];
    let later = 0;
    Date.now = () => now() + (later += 500);
    fs.mkdirSync = (dir, ...rest) => { if (String(dir).endsWith(".lock")) throw Object.assign(new Error("no"), { code: "EPERM" }); return make(dir, ...rest); };
    try { takeQuota("sc-domain:locked.test", 1, 10); } catch (e) { console.log(e.message); }`;
  const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", script], { env: process.env });
  assert.match(stdout, /can be written to/);
  // One left behind by a copy that was stopped is cleared away.
  const lock = path.join(siteDir("sc-domain:stale.test"), "quota.lock");
  fs.mkdirSync(lock, { recursive: true });
  const longAgo = new Date(Date.now() - 60_000);
  fs.utimesSync(lock, longAgo, longAgo);
  assert.equal(takeQuota("sc-domain:stale.test", 1, 10), 1);
});
