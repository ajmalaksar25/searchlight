// Before and after once more: what looks like an answer about a page but is not, and two running copies side by side.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { account, blocked, call, full, own, twice, web } from "../test-support/one-site.mjs";

const { crawlSite, loadCrawl } = await import("../dist/crawl.js");
const { siteAudit } = await import("../dist/siteaudit.js");
const { captureSnapshot, diffSnapshots, listSnapshotDates } = await import("../dist/snapshot.js");
const { writeSiteJson, addQuota, quotaUsedToday } = await import("../dist/cache.js");
const { addWork, workDuring } = await import("../dist/clients.js");

const to = (location) => ({ status: 301, headers: { location } });
const map = (...urls) => ({ body: `<urlset>${urls.map((u) => `<url><loc>${u}</loc></url>`).join("")}</urlset>`, headers: { "content-type": "text/xml" } });
const bare = '<img src="/i.png">';

test("a page that moved onto an address that was dead keeps its problems", async () => {
  const u = "https://ontodead.test/";
  const home = { [u]: full('<a href="/a">a</a><a href="/b">b</a>' + own(u)) };
  const r = await twice("host:ontodead.test", { ...home, [u + "a"]: bare }, { ...home, [u + "a"]: to(u + "b"), [u + "b"]: bare });
  for (const id of ["title:missing", "canonical:missing", "meta:missing", "h1:missing", "img:alt"]) assert.deepEqual(r.get(id), { rule: id, fixed: 0, new: 0, stillOpen: 1 });
});

test("the same path on www says nothing about a page that is still linked without it", async () => {
  const u = "https://borrow.test/";
  const page = (more = "") => full(`<a href="/a">a</a>${more}` + own(u));
  for (const status of [200, 404]) {
    const r = await twice("host:borrow.test", { [u]: page() }, { [u]: page('<a href="https://www.borrow.test/a">w</a>'), "https://www.borrow.test/a": { status, body: full() }, [u + "robots.txt"]: blocked("/a") });
    assert.equal(r.get("status:4xx").fixed, 0);
    assert.equal(r.get("status:4xx").notRecrawled, 1);
    assert.equal(r.get("status:4xx").new, status === 404 ? 1 : 0, "the address that is linked now is judged by itself");
  }
});

test("a site that moves to www keeps its broken link, also behind a redirect", async () => {
  const [u, w] = ["https://flip.test/", "https://www.flip.test/"];
  const page = (at) => full('<a href="/a">a</a>' + own(at));
  for (const now of [{}, { [w + "a"]: to(w + "gone") }]) {
    const r = await twice("host:flip.test", { [u]: page(u), [w]: to(u) }, { [w]: page(w), [u]: to(w), ...now });
    assert.equal(r.get("status:4xx").fixed, 0);
  }
});

test("a redirect to a page that gives an error proves nothing", async () => {
  const u = "https://downhill.test/";
  const home = full('<a href="/a">a</a>' + own(u));
  const down = { [u]: home, [u + "a"]: to(u + "down"), [u + "down"]: { status: 503 } };
  const open = { [u]: home, [u + "a"]: full('<a href="/missing">m</a>' + own(u + "a")) };
  assert.equal((await twice("host:downhill.test", down, open)).get("status:4xx").new, 0);
  assert.equal((await twice("host:downhill.test", open, down)).get("status:4xx").fixed, 0);

  const v = "https://pair.test/";
  const pair = { [v]: full('<a href="/a">a</a><a href="/b">b</a>' + own(v)), [v + "a"]: full(own(v + "a"), "Same"), [v + "b"]: full(own(v + "b"), "Same") };
  const r = await twice("host:pair.test", pair, { ...pair, [v + "b"]: to(v + "down"), [v + "down"]: { status: 503 } });
  assert.deepEqual(r.get("dup:titles"), { rule: "dup:titles", fixed: 0, new: 0, stillOpen: 0, notRecrawled: 2 });
});

test("a dead page that now leads off this site is only fixed when it was seen to work there", async () => {
  const [u, w] = ["https://leave.test/", "https://www.leave.test/b"];
  const home = { [u]: full('<a href="/b">b</a>' + own(u)) };
  const dead = await twice(u, home, { ...home, [u + "b"]: to(w), [w]: { status: 404 } });
  assert.equal(dead.get("status:4xx").stillOpen, 1);
  const lives = await twice(u, home, { ...home, [u + "b"]: to(w), [w]: full() });
  assert.equal(lives.get("status:4xx").fixed, 1);
  const elsewhere = await twice(u, home, { ...home, [u + "b"]: to("https://other.test/") });
  assert.equal(elsewhere.get("status:4xx").notRecrawled, 1);
});

test("health and issues do not improve because a page could not be read", async () => {
  const u = "https://faint.test/";
  const site = "host:faint.test";
  const open = (url) => (url.includes("/sitemaps") ? { sitemap: [{ path: u + "sitemap.xml" }] } : undefined);
  account(["sc-domain:faint.test"], open);
  const pages = { [u]: full('<a href="/a">a</a>' + own(u)), [u + "a"]: full('<meta name="robots" content="noindex">' + own(u + "a")), [u + "sitemap.xml"]: map(u, u + "a"), [u + "robots.txt"]: `Sitemap: ${u}sitemap.xml` };
  writeSiteJson(site, "coverage.json", { [u]: { url: u, verdict: "PASS", coverageState: "Submitted and indexed", inspectedAt: new Date().toISOString() } });
  web(pages);
  await crawlSite(site);
  const before = (await captureSnapshot(site)).snapshot;
  assert.ok(before.findings.some((f) => f.id === "reconcile:sitemap-noindex"));
  const later = async (a) => {
    pages[u + "a"] = a;
    await crawlSite(site, { reset: true });
    return diffSnapshots(before, (await captureSnapshot(site)).snapshot);
  };
  const lost = await later({ fails: true });
  assert.deepEqual(lost.issues.resolved, []);
  assert.deepEqual(lost.issues.unconfirmed.map((f) => f.id), ["reconcile:sitemap-noindex"]);
  assert.equal(lost.healthScore.change, null);
  assert.doesNotMatch(lost.headline, /Health up|resolved/);
  const done = await later(full(own(u + "a")));
  assert.deepEqual(done.issues.resolved.map((f) => f.id), ["reconcile:sitemap-noindex"]);
  assert.ok(done.healthScore.change > 0);
});

test("robots.txt rules saved by version 0.3 hold when the file cannot be read again", async () => {
  const u = "https://upgrade.test/";
  const site = "host:upgrade.test";
  const asked = web({ [u]: "home", [u + "b"]: "b", [u + "robots.txt"]: { status: 503 } });
  writeSiteJson(site, "crawl.json", loadCrawl(site));
  writeSiteJson(site, "crawl-state.json", { seededAt: "2026-12-01T00:00:00Z", done: false, origins: ["https://upgrade.test"], robots: { "upgrade.test": { disallow: ["/b"], allow: [] } }, frontier: [{ url: u, depth: 0 }, { url: u + "b", depth: 1 }] });
  assert.equal((await crawlSite(site)).skippedByRobots, 1);
  assert.ok(!asked.includes(u + "b"));
});

test("a redirect does not lead past robots.txt, also on another host of the site", async () => {
  const [u, w] = ["https://detour.test/", "https://www.detour.test/"];
  const asked = web({ [u]: '<a href="/a">a</a><a href="/c">c</a>', [u + "a"]: to(u + "b"), [u + "b"]: "b", [u + "c"]: to(w + "x"), [w + "x"]: "x", [u + "robots.txt"]: blocked("/b"), [w + "robots.txt"]: blocked("/x") });
  await crawlSite(u);
  assert.deepEqual(asked.filter((x) => x === u + "b" || x === w + "x"), []);
  assert.equal(asked.filter((x) => x === w + "robots.txt").length, 1);
  assert.equal(loadCrawl(u)[u + "a"].finalUrl, u + "b");
});

test("the order pages are found in changes nothing", async () => {
  const u = "https://order.test/";
  const pages = { [u]: full(own(u)), [u + "a"]: bare, [u + "a/"]: full(own(u + "a/")) };
  const r = await twice("host:order.test", { ...pages, [u + "sitemap.xml"]: map(u + "a", u + "a/") }, { ...pages, [u + "sitemap.xml"]: map(u + "a/", u + "a") });
  assert.deepEqual(r.claims, []);
  assert.equal(r.audit.before.score, r.audit.after.score);
});

test("a link to /a/ counts for that page, also when /a leads elsewhere", async () => {
  const u = "https://spelled.test/";
  web({ [u]: full('<a href="/a/">a</a><a href="/a">old</a>' + own(u)), [u + "a"]: to(u + "b"), [u + "a/"]: full(own(u + "a/")), [u + "b"]: full(own(u + "b")) });
  await crawlSite("host:spelled.test");
  assert.equal(siteAudit("host:spelled.test").metrics.orphans, 0);
});

test("two addresses of one page are not merged because one is no longer linked", async () => {
  const u = "https://spare.test/";
  const same = full(own(u + "a"), "Same");
  const pages = { [u + "a"]: same, [u + "a/"]: same, [u + "p?1"]: same, [u + "p?2"]: same };
  const home = (...paths) => ({ [u]: full(paths.map((p) => `<a href="/${p}">x</a>`).join("") + own(u)) });
  const hidden = await twice("host:spare.test", { ...pages, ...home("a", "a/", "p?1", "p?2") }, { ...pages, ...home("a", "p?1") });
  for (const id of ["dup:url-variants", "dup:url-params"]) assert.deepEqual(hidden.get(id), { rule: id, fixed: 0, new: 0, stillOpen: 0, notRecrawled: 2 });
  const merged = await twice("host:spare.test", { ...pages, ...home("a", "a/") }, { ...pages, ...home("a", "a/"), [u + "a/"]: to(u + "a") });
  assert.equal(merged.get("dup:url-variants").fixed, 2);
});

test("a page served with and without www counts twice in what was read", async () => {
  const [u, w] = ["https://both.test/", "https://www.both.test/"];
  const pages = { [u]: full(`<a href="/a">a</a><a href="${w}a">w</a>` + own(u)), [w]: to(u), [u + "a"]: "poor", [w + "a"]: full(own(w + "a")) };
  const r = await twice("host:both.test", pages, { ...pages, [u + "robots.txt"]: blocked("/a") });
  assert.match(r.audit.note, /Don't compare the two grades.*0 only now, 1 only before/);
});

test("a language page that is gone does not make its links mutual", async () => {
  const u = "https://langs.test/";
  const lang = (href) => `<link rel="alternate" hreflang="fr" href="${href}">`;
  const page = (a) => ({ [u]: full('<a href="/a">a</a><a href="/b">b</a>' + own(u)), [u + "a"]: full(a + own(u + "a")) });
  const before = { ...page(lang(u + "b")), [u + "b"]: full(own(u + "b")) };
  const id = "hreflang:non-reciprocal";
  for (const b of [{ status: 404 }, to(u + "d")]) {
    const r = await twice("host:langs.test", before, { ...page(lang(u + "b")), [u + "b"]: b, [u + "d"]: full(own(u + "d")) });
    assert.deepEqual(r.get(id), { rule: id, fixed: 0, new: 0, stillOpen: 0, notRecrawled: 1 });
  }
  assert.equal((await twice("host:langs.test", before, { ...before, [u + "b"]: full(lang(u + "a") + own(u + "b")) })).get(id).fixed, 1);
  assert.equal((await twice("host:langs.test", before, { ...before, ...page("") })).get(id).fixed, 1, "the link was taken away");
});

test("an orphan needs a read page for both its loss and its gain", async () => {
  const u = "https://hubs.test/";
  const home = (more = "") => full('<a href="/hub">h</a>' + more + own(u));
  const pages = { [u]: home(), [u + "leaf"]: full(own(u + "leaf")), [u + "leaf/"]: to(u + "leaf"), [u + "sitemap.xml"]: map(u + "leaf") };
  const up = { ...pages, [u + "hub"]: full('<a href="/leaf/">l</a>' + own(u + "hub")) };
  const down = { ...pages, [u + "hub"]: { status: 503 } };
  assert.equal((await twice("host:hubs.test", up, down)).get("links:orphan").notCheckedBefore, 1);
  assert.equal((await twice("host:hubs.test", down, up)).get("links:orphan").notRecrawled, 1);
  const unlinked = { ...up, [u + "hub"]: full(own(u + "hub")) };
  assert.equal((await twice("host:hubs.test", up, unlinked)).get("links:orphan").new, 1);
  assert.equal((await twice("host:hubs.test", unlinked, up)).get("links:orphan").fixed, 1);
  const added = { ...unlinked, [u]: home('<a href="/fresh">f</a>'), [u + "fresh"]: full('<a href="/leaf">l</a>' + own(u + "fresh")) };
  assert.equal((await twice("host:hubs.test", unlinked, added)).get("links:orphan").fixed, 1, "a page made for it");
});

test("a share image without a stated size must hold something, and be a picture", async () => {
  const u = "https://nolength.test/";
  const page = { [u]: full('<meta property="og:image" content="/og.png">' + own(u)) };
  const answer = async (body, type) => (await twice("host:nolength.test", page, { ...page, [u + "og.png"]: { body, headers: { "content-type": type } } })).get("social:image-broken");
  assert.equal((await answer("", "image/png")).stillOpen, 1);
  assert.equal((await answer("Not found", "text/plain")).stillOpen, 1);
  assert.equal((await answer("PNG", "image/png")).fixed, 1);
});

test("a site that broke down altogether shows up in the report", async () => {
  const u = "https://collapse.test/";
  const pages = { [u]: full('<a href="/a">a</a>' + own(u)), [u + "a"]: full(own(u + "a")) };
  const r = await twice("host:collapse.test", pages, { [u]: { status: 404 }, [u + "sitemap.xml"]: map(u + "a"), [u + "a"]: { status: 503 } });
  assert.equal(r.pageChecks.to.pages, 0);
  assert.deepEqual(r.claims.sort(), ["status:4xx", "status:5xx"]);
});

test("the sites of both crawls are named", async () => {
  const site = "sc-domain:mixed.test";
  const u = "https://mixed.test/";
  const home = (sub) => ({ [u]: full(`<a href="https://${sub}.mixed.test/">s</a>` + own(u)), [`https://${sub}.mixed.test/`]: full() });
  const r = await twice(site, home("shop"), home("blog"));
  for (const said of [r.report, r.audit]) {
    assert.deepEqual(said.sites.map((s) => s.host).sort(), ["blog.mixed.test", "mixed.test", "shop.mixed.test"]);
    assert.match(said.scopeNote, /mix 3 sites/);
  }
});

test("a canonical that differs by a slash is told from one that differs by its query", async () => {
  const u = "https://slashes.test/";
  web({ [u]: full('<a href="/a">a</a><a href="/b?1">b</a>' + own(u)), [u + "a"]: full(own(u + "a/")), [u + "b?1"]: full(own(u + "b?2")) });
  await crawlSite("host:slashes.test");
  assert.deepEqual(siteAudit("host:slashes.test").findings.find((f) => f.id === "canonical:slash").sampleUrls, [u + "a"]);
});

test("the quota is unknown, not zero, when Google cannot say which property counts", async () => {
  const site = "host:nameless.test";
  addQuota("sc-domain:nameless.test", 2000);
  writeSiteJson(site, "coverage.json", { "https://nameless.test/": { url: "https://nameless.test/", verdict: "PASS", coverageState: "x", inspectedAt: "2026-12-01" } });
  account([], () => { throw new Error("offline"); });
  assert.equal((await call("coverage_report", { siteUrl: site })).cache.quotaUsedToday, null);
});

test("a report on one site leaves out work on a page of its neighbour", () => {
  addWork("sc-domain:trade.test", [{ date: "2026-11-01", what: "Shop", url: "https://shop.trade.test/x" }, { date: "2026-11-01", what: "Main", url: "https://www.trade.test/" }, { date: "2026-11-02", what: "All" }]);
  assert.deepEqual(workDuring("host:trade.test", "2026-11-01", "2026-11-30").map((e) => e.what), ["Main", "All"]);
  assert.equal(workDuring("sc-domain:trade.test", "2026-11-01", "2026-11-30").length, 3);
});

test("two running copies share the quota, and keep both their snapshots", { timeout: 60000 }, async () => {
  const [site, property] = ["host:twocopies.test", "sc-domain:twocopies.test"];
  web({ "https://twocopies.test/": full() });
  await crawlSite(site);
  addQuota(property, 1990);
  const dist = new URL("../dist/", import.meta.url).href;
  const support = new URL("../test-support/one-site.mjs", import.meta.url).href;
  const script = `
    const { account, web } = await import(${JSON.stringify(support)});
    const { captureSnapshot } = await import("${dist}snapshot.js");
    const { takeQuota } = await import("${dist}cache.js");
    const google = (await import(${JSON.stringify(new URL("../test-support/fake-google.cjs", import.meta.url).href)})).default;
    google.signIn(); account(["${property}"]); web({ "https://twocopies.test/": "x" });
    await new Promise((r) => setTimeout(r, Number(process.argv[1]) - Date.now()));
    let took = 0;
    for (let i = 0; i < 20; i++) took += takeQuota("${property}", 1, 2000);
    const { key } = await captureSnapshot("${site}");
    console.log("RESULT" + JSON.stringify({ took, key }));`;
  const start = String(Date.now() + 4000);
  const runs = await Promise.all([1, 2, 3].map(() => promisify(execFile)(process.execPath, ["--input-type=module", "-e", script, start], { env: { ...process.env, SEARCHLIGHT_TEST_HOME: process.env.SEARCHLIGHT_HOME } })));
  const said = runs.map(({ stdout }) => JSON.parse(/RESULT(.*)/.exec(stdout)[1]));
  assert.equal(said.reduce((sum, r) => sum + r.took, 0), 10);
  assert.equal(quotaUsedToday(property), 2000);
  assert.equal(new Set(said.map((r) => r.key)).size, 3);
  assert.deepEqual(listSnapshotDates(site), said.map((r) => r.key).sort());
});
