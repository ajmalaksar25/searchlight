// What two independent reviews of "one site of a domain" found: neighbours touched, counts mixed, and proof claimed without any.
import { test } from "node:test";
import assert from "node:assert/strict";
import { account, blocked, call, image, rule, web } from "../test-support/one-site.mjs";

const { normalizeSite, defaultSite } = await import("../dist/config.js");
const { boundaryFor } = await import("../dist/util/web.js");
const { runSearchAnalytics } = await import("../dist/gsc.js");
const { collectReport } = await import("../dist/clientreport.js");
const { crawlSite, loadCrawl } = await import("../dist/crawl.js");
const { siteAudit, siteAuditCompare } = await import("../dist/siteaudit.js");
const { captureSnapshot, diffSnapshots } = await import("../dist/snapshot.js");
const { addQuota, quotaUsedToday, readSiteJson, writeSiteJson } = await import("../dist/cache.js");

test("a sitemap or page of a neighbour is refused before Google is asked", async () => {
  const calls = account(["sc-domain:parent.test"]);
  const site = { siteUrl: "host:parent.test" };
  const feedpath = "https://shop.parent.test/sitemap.xml";
  for (const [tool, args] of [["delete_sitemap", { feedpath }], ["submit_sitemap", { feedpath }], ["list_sitemaps", { feedpath }], ["inspect_url", { inspectionUrl: feedpath }]]) {
    await assert.rejects(call(tool, { ...site, ...args }), /is not on parent\.test/, tool);
  }
  assert.deepEqual(calls, []);
  await call("delete_sitemap", { ...site, feedpath: "https://www.parent.test/sitemap.xml" });
  await call("delete_sitemap", { siteUrl: "sc-domain:parent.test", feedpath });
  assert.equal(calls.filter((c) => c.url.includes("/sitemaps/")).length, 2);
});

test("a single inspection counts against the shared quota, and stops when it is used up", async () => {
  account(["sc-domain:quota.test"]);
  await call("inspect_url", { siteUrl: "host:quota.test", inspectionUrl: "https://quota.test/" });
  assert.equal(quotaUsedToday("sc-domain:quota.test"), 1);
  addQuota("sc-domain:quota.test", 1999);
  await assert.rejects(call("inspect_url", { siteUrl: "host:quota.test", inspectionUrl: "https://quota.test/" }), /2000 inspections a day/);
});

test("adding up by property is refused for one site", async () => {
  account(["sc-domain:agg.test"]);
  await assert.rejects(runSearchAnalytics({ siteUrl: "host:agg.test", aggregationType: "byProperty" }), /Leave out aggregationType/);
});

test("every spelling of a host is the same site, also as the default", () => {
  const cfg = (defaultSite) => ({ defaultSite, sites: [] });
  for (const typed of ["host:www.can.test", "HOST: https://CAN.test/x?y", "host:can.test/"]) {
    assert.equal(normalizeSite(typed), "host:can.test");
    assert.equal(defaultSite(cfg(typed)), "host:can.test");
  }
  assert.equal(defaultSite(cfg("https://can.test")), "https://can.test", "other forms stay as saved");
  assert.ok(boundaryFor(normalizeSite("host:bücher.test"))("https://www.bücher.test/a"));
  assert.throws(() => normalizeSite("host:"), /Write it as host:example\.com/);
});

test("Analytics numbers of one site leave out the neighbours that share its property", async () => {
  const calls = account(["sc-domain:parent.test"], (url) => {
    if (url.includes("accountSummaries")) return { accountSummaries: [{ propertySummaries: [{ property: "properties/7", displayName: "All" }] }] };
    if (url.includes("dataStreams")) return { dataStreams: [{ webStreamData: { defaultUri: "https://parent.test" } }] };
    if (url.includes(":runReport")) return { dimensionHeaders: [{ name: "sessionDefaultChannelGroup" }], metricHeaders: [{ name: "sessions" }], rows: [{ dimensionValues: [{ value: "Direct" }], metricValues: [{ value: "5" }] }] };
  });
  await collectReport("host:parent.test", { days: 28 });
  const reports = calls.filter((c) => c.url.includes(":runReport"));
  assert.equal(reports.length, 6);
  for (const { body } of reports) assert.match(JSON.stringify(body.dimensionFilter), /"hostName","inListFilter":\{"values":\["parent\.test","www\.parent\.test"\]/);
  assert.equal(reports.filter((r) => r.body.dimensionFilter.andGroup?.expressions.length === 2).length, 2, "next to the filter on AI assistants");
  calls.length = 0;
  await collectReport("sc-domain:parent.test", { days: 28 });
  assert.ok(!JSON.stringify(calls).includes("hostName"));
});

test("setup does not take a neighbour's Analytics for this site's", async () => {
  let streams = [["https://shop.parent.test", "G-SHOP"]];
  account(["sc-domain:parent.test"], (url) => {
    if (url.includes("accountSummaries")) return { accountSummaries: [{ propertySummaries: [{ property: "properties/7", displayName: "P" }] }] };
    if (url.includes("dataStreams")) return { dataStreams: streams.map(([defaultUri, measurementId]) => ({ name: "x/1", webStreamData: { defaultUri, measurementId } })) };
  });
  assert.equal((await call("setup_status", { siteUrl: "host:parent.test" })).ga4, null);
  assert.equal((await call("setup_status", { siteUrl: "sc-domain:parent.test" })).ga4.propertyId, "7");
  streams = [...streams, ["https://www.parent.test", "G-MAIN"]];
  assert.equal((await call("ga_measurement_id", { siteUrl: "host:parent.test" })).measurementId, "G-MAIN");
});

test("an image host's robots.txt is read first, also after a redirect, and once", async () => {
  const no = "User-agent: *\nDisallow: /media/";
  const asked = web({
    "https://pics.test/": '<img src="https://cdn.pics-a.test/media/x.png"><img src="https://cdn.pics-a.test/ok/1.png"><img src="https://cdn.pics-a.test/ok/2.png"><img src="/go.png">',
    "https://pics.test/go.png": { status: 302, headers: { location: "https://cdn.pics-b.test/media/y.png" } },
    "https://cdn.pics-a.test/robots.txt": no,
    "https://cdn.pics-a.test/ok/1.png": image(1),
    "https://cdn.pics-a.test/ok/2.png": image(1),
    "https://cdn.pics-b.test/robots.txt": no,
  });
  assert.equal((await crawlSite("https://pics.test/")).done, true);
  assert.deepEqual(asked.filter((u) => u.includes("/media/")), []);
  assert.equal(asked.filter((u) => u === "https://cdn.pics-a.test/robots.txt").length, 1);
  assert.ok(asked.includes("https://cdn.pics-a.test/ok/2.png"));
});

test("robots.txt of an image host cannot lead the crawler into the network", async () => {
  const asked = web({
    "https://trap.test/": '<img src="https://cdn.trap-a.test/x.png"><img src="https://nas.local./x.png">',
    "https://cdn.trap-a.test/robots.txt": { status: 302, headers: { location: "https://10.0.0.9/admin" } },
    "https://cdn.trap-a.test/x.png": image(1),
  });
  await crawlSite("https://trap.test/");
  assert.deepEqual(asked.filter((u) => /10\.0\.0|local/.test(u)), []);
});

test("one slow image cannot keep a crawl from finishing, and is named as not checked", async () => {
  web({ "https://slow.test/": '<img src="/slow.png">', "https://slow.test/slow.png": { hangs: true } });
  const run = () => crawlSite("https://slow.test/", { timeBudgetMs: 700 });
  let p = await run();
  for (let i = 0; i < 2 && !p.done; i++) p = await run();
  assert.equal(p.done, true);
  assert.match(p.note, /1 image did not answer in time/);
});

test("a heavy image that gives no answer later is not called fixed", async () => {
  const url = "https://quiet.test/";
  const pages = { [url]: '<img src="/a.png">', [url + "a.png"]: image(900) };
  web(pages);
  await crawlSite(url);
  pages[url + "a.png"] = { fails: true };
  await crawlSite(url, { reset: true });
  assert.deepEqual(rule(siteAuditCompare(url), "img:heavy"), { rule: "img:heavy", fixed: 0, new: 0, stillOpen: 0, notRecrawled: 1 });
  pages[url + "a.png"] = image(90);
  await crawlSite(url, { reset: true });
  assert.equal(rule(siteAuditCompare(url), "img:heavy"), undefined, "nothing was known just before");

  pages[url + "a.png"] = image(900);
  await crawlSite(url, { reset: true });
  pages[url] = "no image";
  await crawlSite(url, { reset: true });
  assert.equal(rule(siteAuditCompare(url), "img:heavy").fixed, 1, "taken off the page");
});

test("a page that could not be read before has no new problems", async () => {
  const url = "https://back.test/";
  const pages = { [url]: '<title>H</title><a href="/a">a</a>', [url + "a"]: { status: 503 } };
  web(pages);
  await crawlSite(url);
  pages[url] += '<a href="/b">b</a>';
  pages[url + "a"] = pages[url + "b"] = "no title";
  await crawlSite(url, { reset: true });
  const cmp = siteAuditCompare(url);
  assert.deepEqual(rule(cmp, "title:missing"), { rule: "title:missing", fixed: 0, new: 0, stillOpen: 0, notCheckedBefore: 2 });
  assert.equal(rule(cmp, "status:5xx").fixed, 1);
  assert.match(cmp.note, /2 only now/);
});

test("a baseline does not turn a check it could not do into a zero", async () => {
  const url = "https://legacy.test/";
  account(["https://legacy.test/"]);
  web({ [url]: '<title>T</title><img src="/a.png">', [url + "a.png"]: image(900) });
  await crawlSite(url);
  const cache = loadCrawl(url);
  const { images, heavyImages, shareImage, ...old } = cache[url];
  writeSiteJson(url, "crawl.json", { [url]: old });
  const before = (await captureSnapshot(url)).snapshot;
  await crawlSite(url, { reset: true });
  const { pageChecks, headline } = diffSnapshots(before, (await captureSnapshot(url)).snapshot);
  assert.deepEqual(pageChecks.worse, []);
  assert.deepEqual(pageChecks.notComparable, ["social:image", "img:heavy"].map((rule) => ({ rule, before: 0, after: 1, fixed: 0, new: 0, stillOpen: 0, notCheckedBefore: 1 })));
  assert.doesNotMatch(headline, /More pages affected/);
});

test("other pages in the same number are not progress; the same pages under www are", async () => {
  const url = "sc-domain:swap.test";
  const pages = { "https://swap.test/": '<title>H</title><a href="/a">a</a>', "https://swap.test/a": "no title" };
  account([url]);
  web(pages);
  await crawlSite(url);
  const before = (await captureSnapshot(url)).snapshot;
  const compare = async (now) => {
    for (const k of Object.keys(pages)) delete pages[k];
    Object.assign(pages, now);
    await crawlSite(url, { reset: true });
    return diffSnapshots(before, (await captureSnapshot(url)).snapshot);
  };
  const other = await compare({ "https://swap.test/": '<title>H</title><a href="/b">b</a>', "https://swap.test/b": "<title>B</title>" });
  assert.deepEqual(other.pageChecks.improved, []);
  assert.match(other.pageChecks.note, /1 only in the later one, 1 only in the earlier one/);
  assert.doesNotMatch(other.headline, /page check/);
  const moved = await compare({ "https://swap.test/": { status: 301, headers: { location: "https://www.swap.test/" } }, "https://www.swap.test/": '<title>H</title><a href="/a">a</a>', "https://www.swap.test/a": "<title>A</title>" });
  assert.ok(moved.pageChecks.improved.some((r) => r.rule === "title:missing"));
});

test("a baseline that mixes sites says so without any coverage data, and so does the report", async () => {
  const url = "sc-domain:two.test";
  account([url]);
  web({ "https://two.test/": '<title>H</title><a href="https://app.two.test/">app</a>', "https://app.two.test/": "<title>A</title>" });
  await crawlSite(url);
  const saved = await call("snapshot_baseline", { siteUrl: url });
  assert.match(saved.snapshot.scopeNote, /"host:two\.test"/);
  const { snapshot } = await captureSnapshot(url);
  assert.match(diffSnapshots(snapshot, snapshot).scopeNote, /mix 2 sites/);
});

test("www and the bare address only compete when the step between them is temporary", async () => {
  const severity = async (host, first, second) => {
    web({
      [`https://${host}/`]: { status: first, headers: { location: `https://www.${host}/` } },
      [`https://www.${host}/`]: { status: second, headers: { location: `https://www.${host}/en/` } },
      [`https://www.${host}/en/`]: "x",
    });
    await crawlSite(`host:${host}`);
    return siteAudit(`host:${host}`).findings.find((f) => f.id === "canonical:missing").severity;
  };
  assert.equal(await severity("calm-lang.test", 301, 302), "info");
  assert.equal(await severity("torn-lang.test", 302, 301), "warning");
});

test("the 31st image of a page counts too, and a baseline counts pages, not paths", async () => {
  const url = "https://many.test/";
  const small = Array.from({ length: 30 }, (_, i) => `/s${i}.png`);
  const pages = { [url]: `<a href="/p?a">a</a><a href="/p?b">b</a>${[...small, "/big.png"].map((s) => `<img src="${s}">`).join("")}`, [url + "p?a"]: "a", [url + "p?b"]: "b", [url + "big.png"]: image(900) };
  for (const s of small) pages[url.slice(0, -1) + s] = image(1);
  account([url]);
  web(pages);
  await crawlSite(url);
  const { pageChecks } = (await captureSnapshot(url)).snapshot;
  assert.equal(pageChecks.affected["img:heavy"], 1);
  assert.equal(pageChecks.affected["dup:url-params"], 2);
  assert.equal(readSiteJson(url, "crawl-state.json", {}).done, true);
});

// ---------- Google: the right property, the right tag, the shared quota ----------

test("verifying one site asks for the domain property it is read through", async () => {
  const calls = account([], (url, body) => (url.includes("siteVerification") || url.includes("webResource") ? { token: "t", owners: [], ...body } : undefined));
  const site = { siteUrl: "host:prefix.test" };
  const asked = await call("get_verification_token", site);
  assert.deepEqual([asked.method, asked.identifier], ["DNS_TXT", "prefix.test"]);
  const done = await call("verify_site", site);
  assert.match(done.next, /property of type Domain/);
  assert.equal(calls.length, 2);
  await assert.rejects(call("verify_site", { ...site, method: "META" }), /DNS record only/);
  assert.equal(calls.length, 2);
});

test("a neighbour's Analytics tag is never offered for this site", async () => {
  let streams = [["https://shop.parent.test", "G-SHOP"]];
  account(["sc-domain:parent.test"], (url) => {
    if (url.includes("dataStreams")) return { dataStreams: streams.map(([defaultUri, measurementId]) => ({ name: "x/1", webStreamData: { defaultUri, measurementId } })) };
  });
  const refused = await call("ga_measurement_id", { siteUrl: "host:parent.test", propertyId: "7" });
  assert.deepEqual([refused.found, refused.gtagSnippet], [false, undefined]);
  streams = [...streams, ["https://www.parent.test", "G-MAIN"]];
  await call("use_site", { site: "host:parent.test" });
  assert.equal((await call("ga_measurement_id", { propertyId: "7" })).measurementId, "G-MAIN", "the active site picks its stream");
  await call("use_site", { site: "host:elsewhere.test" });
  assert.equal((await call("ga_measurement_id", { propertyId: "7" })).found, false);
  await call("use_site", { site: "host:parent.test" });
  streams = [["https://shop.parent.test", "G-SHOP"]];
  assert.equal((await call("ga_measurement_id", { propertyId: "7" })).found, false, "a lone stream of a neighbour, with a site chosen");
  streams = [["https://parent.test/shop/", "G-SHOP"]];
  assert.equal((await call("ga_measurement_id", { siteUrl: "https://parent.test/blog/", propertyId: "7" })).found, false, "another folder");
  streams = [...streams, ["https://parent.test", "G-ALL"]];
  assert.equal((await call("ga_measurement_id", { siteUrl: "https://parent.test/blog/", propertyId: "7" })).measurementId, "G-ALL");
});

test("inspections side by side cannot pass the shared quota", async () => {
  const calls = account(["sc-domain:race.test"]);
  addQuota("sc-domain:race.test", 1999);
  const results = await Promise.allSettled(["race.test", "shop.race.test"].map((h) => call("inspect_url", { siteUrl: `host:${h}`, inspectionUrl: `https://${h}/` })));
  assert.deepEqual(results.map((r) => r.status).sort(), ["fulfilled", "rejected"]);
  assert.equal(calls.filter((c) => c.url.includes("urlInspection")).length, 1);
  assert.equal(quotaUsedToday("sc-domain:race.test"), 2000);
});

test("a link into Search Console says when it covers the neighbours too", async () => {
  account(["sc-domain:company.test"]);
  const link = await call("gsc_deep_link", { siteUrl: "host:store.company.test", report: "pageIndexing" });
  assert.equal(link.property, "sc-domain:company.test");
  assert.match(link.scopeNote, /covers all of sc-domain:company\.test/);
  assert.equal((await call("gsc_deep_link", { siteUrl: "sc-domain:company.test", report: "pageIndexing" })).scopeNote, undefined);
});

// ---------- images ----------

test("http and https each have their own robots.txt", async () => {
  const asked = web({
    "https://proto.test/": '<img src="http://proto.test/img/x.png">',
    "http://proto.test/robots.txt": blocked("/img"),
    "http://proto.test/img/x.png": image(1),
  });
  await crawlSite("host:proto.test");
  assert.ok(asked.includes("http://proto.test/robots.txt"));
  assert.ok(!asked.includes("http://proto.test/img/x.png"));
});
