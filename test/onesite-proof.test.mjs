// Before and after: "fixed" and "new" are only said when both crawls prove it, by both tools alike.
import { test } from "node:test";
import assert from "node:assert/strict";
import { account, blocked, full, image, own, twice, web } from "../test-support/one-site.mjs";

const { crawlSite } = await import("../dist/crawl.js");
const { siteAudit } = await import("../dist/siteaudit.js");
const { captureSnapshot, diffSnapshots } = await import("../dist/snapshot.js");

test("another page's silent image does not turn a heavy one into a fix", async () => {
  const u = "https://imgswap.test/";
  const home = full(`<a href="/a">a</a><a href="/b">b</a>`);
  const base = { [u]: home, [u + "a"]: full('<img src="/a.png">'), [u + "b"]: full('<img src="/b.png">') };
  const r = await twice("host:imgswap.test", { ...base, [u + "a.png"]: image(800), [u + "b.png"]: { fails: true } }, { ...base, [u + "a.png"]: { fails: true }, [u + "b.png"]: image(10) });
  assert.deepEqual(r.get("img:heavy"), { rule: "img:heavy", fixed: 0, new: 0, stillOpen: 0, notRecrawled: 1 });
  assert.deepEqual(r.claims, []);
});

test("a broken link the second crawl may not follow is not fixed; one taken off every page is", async () => {
  const u = "https://deadlink.test/";
  const page = full('<a href="/dead">d</a>' + own(u));
  const kept = await twice("host:deadlink.test", { [u]: page }, { [u]: page, [u + "robots.txt"]: blocked("/dead") });
  assert.equal(kept.get("status:4xx").notRecrawled, 1);
  assert.deepEqual(kept.claims, []);

  const v = "https://unlinked.test/";
  const removed = await twice("host:unlinked.test", { [v]: full('<a href="/dead">d</a>' + own(v)) }, { [v]: full(own(v)) });
  assert.equal(removed.get("status:4xx").fixed, 1);
  assert.deepEqual(removed.pageChecks.improved.map((r) => r.rule), ["status:4xx"]);
});

test("one page shut out among ten is no improvement, and the grades are not compared", async () => {
  const u = "https://tenth.test/";
  const pages = { [u]: full(Array.from({ length: 9 }, (_, i) => `<a href="/${i}">x</a>`).join("") + own(u)) };
  for (let i = 0; i < 9; i++) pages[u + i] = i ? full(own(u + i)) : "nothing";
  const r = await twice("host:tenth.test", pages, { ...pages, [u + "robots.txt"]: blocked("/0") });
  assert.deepEqual(r.claims, []);
  assert.equal(r.get("title:missing").notRecrawled, 1);
  assert.match(r.audit.note, /Don't compare the two grades.*0 only now, 1 only before/);
});

test("a picture swapped for one that gives no answer is not fixed", async () => {
  const u = "https://version.test/";
  const page = (v) => full(`<meta property="og:image" content="/og.png?v=${v}"><img src="/hero.png?v=${v}"><img src="/nosize.png">` + own(u));
  const noSize = { headers: { "content-type": "image/png" } };
  const before = { [u]: page(1), [u + "og.png?v=1"]: { status: 404 }, [u + "hero.png?v=1"]: image(800), [u + "nosize.png"]: noSize };
  const silent = await twice("host:version.test", before, { [u]: page(2), [u + "og.png?v=2"]: { fails: true }, [u + "hero.png?v=2"]: { fails: true }, [u + "nosize.png"]: noSize });
  assert.deepEqual(silent.claims, []);
  for (const id of ["social:image-broken", "img:heavy"]) assert.equal(silent.get(id).notRecrawled, 1, id);
  // A picture whose size was unknown both times is no reason to doubt the others.
  const good = await twice("host:version.test", before, { [u]: page(3), [u + "og.png?v=3"]: image(20), [u + "hero.png?v=3"]: image(20), [u + "nosize.png"]: noSize });
  for (const id of ["social:image-broken", "img:heavy"]) assert.equal(good.get(id).fixed, 1, id);
});

test("an unfinished crawl clears no orphan", async () => {
  const u = "https://orphan.test/";
  const map = { body: `<urlset><url><loc>${u}alone</loc></url></urlset>`, headers: { "content-type": "text/xml" } };
  const pages = { [u]: full(own(u)), [u + "alone"]: full(own(u + "alone")), [u + "sitemap.xml"]: map };
  const r = await twice("host:orphan.test", pages, pages, { finish: false });
  assert.deepEqual(r.claims, []);
  assert.equal(r.get("links:orphan").notRecrawled, 1);
  const linked = await twice("host:orphan.test", pages, { ...pages, [u]: full('<a href="/alone">a</a>' + own(u)) });
  assert.equal(linked.get("links:orphan").fixed, 1);
});

test("a page is not newly orphaned because the page that links to it could not be read", async () => {
  const u = "https://hub.test/";
  const map = { body: `<urlset><url><loc>${u}leaf</loc></url></urlset>`, headers: { "content-type": "text/xml" } };
  const pages = { [u]: full('<a href="/hub">h</a>' + own(u)), [u + "hub"]: full('<a href="/leaf">l</a>' + own(u + "hub")), [u + "leaf"]: full(own(u + "leaf")), [u + "sitemap.xml"]: map };
  const r = await twice("host:hub.test", pages, { ...pages, [u + "hub"]: { status: 503 } });
  assert.equal(r.get("links:orphan").new, 0);
  assert.equal(r.get("links:orphan").notCheckedBefore, 1);
});

test("snapshots whose crawl file is gone are not compared", async () => {
  const site = "host:lost.test";
  account(["sc-domain:lost.test"]);
  web({ "https://lost.test/": "x" });
  await crawlSite(site);
  const { snapshot } = await captureSnapshot(site);
  const lost = { ...snapshot, pageChecks: { ...snapshot.pageChecks, crawlFile: "gone.crawl.json.gz" } };
  const { pageChecks } = diffSnapshots(lost, snapshot);
  assert.match(pageChecks.note, /missing or unreadable/);
  assert.deepEqual([pageChecks.improved, pageChecks.worse], [[], []]);
});

test("a site that only shows up in broken addresses still counts as mixed in", async () => {
  const url = "sc-domain:company.test";
  account([url]);
  web({ "https://company.test/": '<title>H</title><a href="https://shop.company.test/missing">s</a>', "https://shop.company.test/missing": { status: 404 } });
  await crawlSite(url);
  assert.match(siteAudit(url).scopeNote, /"host:company\.test"/);
  const { snapshot } = await captureSnapshot(url);
  assert.deepEqual(snapshot.sites, [{ host: "company.test", pages: 1 }, { host: "shop.company.test", pages: 0 }]);
  assert.deepEqual(diffSnapshots(snapshot, snapshot).sites, snapshot.sites);
});

test("a share image of no bytes is broken", async () => {
  const u = "https://hollow.test/";
  const page = { [u]: full('<meta property="og:image" content="/og.png">' + own(u)) };
  const r = await twice("host:hollow.test", { ...page, [u + "og.png"]: { status: 404 } }, { ...page, [u + "og.png"]: image(0) });
  assert.deepEqual(r.get("social:image-broken"), { rule: "social:image-broken", fixed: 0, new: 0, stillOpen: 1 });
});
