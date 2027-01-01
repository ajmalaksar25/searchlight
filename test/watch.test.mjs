import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { blocked, call, full, web } from "../test-support/one-site.mjs";

const { siteDir } = await import("../dist/config.js");
const { crawlSite } = await import("../dist/crawl.js");
const { captureSnapshot } = await import("../dist/snapshot.js");
const watch = (siteUrl, maxPages) => call("watch_site", { siteUrl, maxPages });
const noindex = '<meta name="robots" content="noindex">';
const redirect = (location) => ({ status: 301, headers: { location } });
const link = (name) => `<a href="/${name}">${name}</a>`;
const week = 7 * 86400000;
const stateFile = (u) => path.join(siteDir(u), "watch", "state.json");
const rules = (r) => r.changes.map((g) => g.rule);

test("a sample and a refusal do not erase the last answer or the date a problem opened", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2027-01-01") });
  const u = "https://plant.test/";
  const pages = { [u]: full(link("shop")), [u + "shop"]: full(), [u + "old"]: full(noindex) };
  pages[u] += link("old");
  web(pages);
  const first = await watch(u);
  assert.match(first.headline, /Saved a starting point.*Problems already there are not listed.*audit/);
  assert.deepEqual(first.changes, []);
  pages[u + "old"] = full();
  assert.equal((await watch(u)).recovered, undefined);
  const short = await watch(u, 1);
  assert.match(short.headline, /Checked 1 page\. This site has more/);
  pages[u + "shop"] = full(noindex);
  const alert = await watch(u);
  assert.deepEqual(rules(alert), ["index:noindex"]);
  assert.equal(alert.changes[0].pages[0].url, u + "shop");
  t.mock.timers.tick(week);
  for (const status of [401, 403, 429]) {
    pages[u + "shop"] = { status };
    const r = await watch(u);
    assert.match(r.notChecked, new RegExp(String(status)));
    assert.match(r.stillOpen, /2027-01-01/);
    assert.deepEqual(r.changes, []);
    assert.equal(r.recovered, undefined);
  }
  pages[u + "shop"] = full(noindex);
  assert.deepEqual((await watch(u)).changes, []);
  pages[u + "shop"] = full();
  assert.match((await watch(u)).recovered, /shop/);
  assert.equal((await watch(u)).stillOpen, undefined);
});

test("groups real problems, shows five examples and names only the pages that recovered", async () => {
  const u = "https://groups.test/";
  const names = ["a", "b", "c", "d", "e", "f", "g", "loop", "moved", "block"];
  const pages = { [u]: full(names.map(link).join("")) };
  for (const n of names) pages[u + n] = full();
  web(pages);
  await watch(u);
  for (const n of names.slice(0, 7)) pages[u + n] = { status: 404 };
  pages[u + "robots.txt"] = blocked("/block");
  pages[u + "loop"] = redirect("/loop");
  pages[u + "moved"] = redirect("/");
  const alert = await watch(u);
  assert.deepEqual(rules(alert), ["redirect:loop", "status:4xx", "robots:blocked"]);
  const broken = alert.changes[1];
  assert.equal(broken.count, 7);
  assert.equal(broken.pages.length, 5);
  assert.match(broken.pages[0].to, /not found \(404\)/i);
  assert.ok(alert.changes.every((c) => c.whatToDo && c.pages.every((p) => p.url && p.from && p.to)));
  for (const n of names.slice(0, 7)) pages[u + n] = full();
  const fixed = await watch(u);
  assert.equal(fixed.recovered.match(/https:/g).length, 5);
  assert.match(fixed.stillOpen, /2.*(loop|block)/);
});

test("robots.txt has to fail twice. A missing file lifts a block, a silent one proves nothing", async () => {
  const u = "https://robots.test/";
  const pages = { [u]: full(link("shop")), [u + "shop"]: full() };
  web(pages);
  await watch(u);
  pages[u + "robots.txt"] = { status: 503 };
  const once = await watch(u);
  assert.match(once.notChecked, /robots.txt/);
  assert.deepEqual(once.changes, []);
  assert.deepEqual(rules(await watch(u)), ["robots:unavailable"]);
  assert.deepEqual((await watch(u)).changes, []);
  pages[u + "robots.txt"] = blocked("/shop");
  const r = await watch(u);
  assert.match(r.recovered, /robots.txt/);
  assert.deepEqual(rules(r), ["robots:blocked"]);
  pages[u + "robots.txt"] = { fails: true };
  assert.equal((await watch(u)).recovered, undefined);
  delete pages[u + "robots.txt"];
  assert.match((await watch(u)).recovered, /shop/);
});

test("watched pages beat new sitemap entries, the home page goes first, and images are skipped", async () => {
  const u = "https://queue.test/";
  const pages = { [u]: full(link("shop") + '<img src="/picture.png">'), [u + "shop"]: full() };
  const asked = web(pages);
  await watch(u);
  assert.ok(!asked.includes(u + "picture.png"));
  pages[u + "sitemap.xml"] = `<urlset><loc>${u}new</loc></urlset>`;
  pages[u + "shop"] = full(noindex);
  asked.length = 0;
  assert.deepEqual(rules(await watch(u, 2)), ["index:noindex"]);
  assert.deepEqual(asked.filter((s) => !s.endsWith(".xml") && !s.endsWith(".txt")), [u, u + "shop"]);
});

test("retry after the other pages, including at the page limit. Keep checking a page that still fails", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2027-01-01") });
  const u = "https://retry.test/";
  const pages = { [u]: full(link("a") + link("b")), [u + "a"]: full(), [u + "b"]: full(link("c")), [u + "c"]: full() };
  web(pages);
  const fetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (url, opts) => {
    if (url === u + "a" && !requests.includes(url)) {
      requests.push(url);
      return new Response("", { status: 503 });
    }
    requests.push(url);
    return fetch(url, opts);
  };
  await watch(u, 4);
  assert.ok(requests.lastIndexOf(u + "a") > requests.indexOf(u + "c"));
  pages[u] = full(link("b"));
  delete pages[u + "a"];
  assert.deepEqual(rules(await watch(u)), ["status:4xx"]);
  for (let i = 1; i <= 5; i++) {
    t.mock.timers.tick(week);
    requests.length = 0;
    const repeat = await watch(u);
    assert.ok(requests.includes(u + "a"));
    assert.match(repeat.stillOpen, /retry.test\/a/);
    assert.deepEqual(repeat.changes, []);
  }
  pages[u + "a"] = full();
  assert.match((await watch(u)).recovered, /solved.*retry.test\/a/i);
});

test("failed runs leave the watch state, baselines, and a half-finished crawl intact", async () => {
  const u = "https://separate.test/";
  const pages = { [u]: full(link("b")), [u + "b"]: full() };
  web(pages);
  await crawlSite(u);
  await captureSnapshot(u);
  await crawlSite(u, { reset: true, maxPages: 1 });
  await captureSnapshot(u);
  const evidence = async () => [
    await call("list_snapshots", { siteUrl: u }), await call("progress_report", { siteUrl: u }),
    ...["crawl.json", "crawl-state.json", "crawl-previous.json"].map((f) => fs.readFileSync(path.join(siteDir(u), f))),
  ];
  const before = await evidence();
  await watch(u);
  const saved = fs.readFileSync(stateFile(u));
  for (const failure of [{ fails: true }, { status: 503 }, { status: 403 }, { status: 404 }]) {
    const asked = web({ [u]: failure, [u + "b"]: failure });
    await assert.rejects(watch(u), /no page|could not read/i);
    assert.equal(asked.filter((r) => r === u).length, 2);
    assert.deepEqual(fs.readFileSync(stateFile(u)), saved);
  }
  pages[u + "b"] += noindex;
  web(pages);
  assert.deepEqual(rules(await watch(u)), ["index:noindex"]);
  assert.deepEqual(await evidence(), before);
});

test("damaged state falls back to the previous file. Two invalid versions start over with a warning", async () => {
  const u = "https://damaged.test/";
  const pages = { [u]: full() };
  web(pages);
  await watch(u);
  await watch(u);
  const dir = path.dirname(stateFile(u));
  assert.equal(fs.readdirSync(dir).length, 2);
  fs.writeFileSync(stateFile(u), "{");
  pages[u] += noindex;
  assert.deepEqual(rules(await watch(u)), ["index:noindex"]);
  for (const f of fs.readdirSync(dir)) fs.writeFileSync(path.join(dir, f), '{"version":0}');
  const reset = await watch(u);
  assert.match(reset.headline, /could not read|damaged|older/i);
  assert.match(reset.headline, /starting point/);
  assert.deepEqual(reset.changes, []);
});

test("new bad pages, a different failure, and independent checks survive across weeks", async () => {
  const u = "https://new.test/";
  const pages = { [u]: full(link("blocked")), [u + "blocked"]: full() };
  web(pages);
  await watch(u);
  pages[u] += link("hidden") + link("bad");
  pages[u + "robots.txt"] = blocked("/blocked");
  pages[u + "hidden"] = full(noindex);
  pages[u + "bad"] = { status: 503 };
  assert.deepEqual(rules(await watch(u)), ["status:5xx", "robots:blocked", "index:noindex"]);
  pages[u + "bad"] = { status: 404 };
  delete pages[u + "robots.txt"];
  pages[u + "blocked"] = full(noindex);
  const change = await watch(u);
  assert.deepEqual(rules(change), ["status:4xx", "index:noindex"]);
  assert.match(change.changes[0].pages[0].from, /503/);
  assert.equal(change.changes[1].pages[0].url, u + "blocked");
  assert.match(change.recovered, /blocked/);
  assert.deepEqual((await watch(u)).changes, []);
});

test("a move to a working page is quiet, a group of new redirects to the home page is not", async () => {
  const u = "https://move-group.test/";
  const names = ["a", "b", "c", "old"];
  const pages = { [u]: full(names.map(link).join("")) };
  for (const n of names) pages[u + n] = full();
  web(pages);
  await watch(u);
  pages[u + "old"] = redirect("/new");
  pages[u + "new"] = full();
  assert.deepEqual((await watch(u)).changes, []);
  for (const n of names.slice(0, 3)) pages[u + n] = redirect("/");
  const r = await watch(u);
  assert.equal(r.changes[0].count, 3);
  assert.match(r.changes[0].title, /home page/i);
  assert.deepEqual((await watch(u)).changes, []);
});

test("still open lists five addresses and a count. Linked failures do not expire", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2027-01-01") });
  const u = "https://keep.test/";
  const names = ["a", "b", "c", "d", "e", "f", "g"];
  const pages = { [u]: full(names.map(link).join("")) };
  for (const n of names) pages[u + n] = full();
  web(pages);
  await watch(u);
  for (const n of names) pages[u + n] = { status: 404 };
  await watch(u);
  t.mock.timers.tick(week * 54);
  const open = await watch(u);
  assert.equal(open.stillOpen.match(/https:/g).length, 5);
  assert.match(open.stillOpen, /2 more/);
  assert.match(open.stillOpen, /2027-01-01/);
});

test("202, 204 and 304 name the unchecked address and the reason, without losing the finding", async () => {
  const u = "https://empty.test/";
  const pages = { [u]: full(link("shop")), [u + "shop"]: full() };
  web(pages);
  const fetch = globalThis.fetch;
  let status;
  globalThis.fetch = (url, opts) => status && url === u + "shop" ? new Response(null, { status }) : fetch(url, opts);
  await watch(u);
  pages[u + "shop"] += noindex;
  await watch(u);
  for (status of [202, 204, 304]) {
    const r = await watch(u);
    assert.match(r.notChecked, /empty.test\/shop/);
    assert.match(r.notChecked, new RegExp(String(status)));
    assert.match(r.stillOpen, /shop/);
  }
});

test("blocked and year-old unseen addresses cannot displace a new page. The state limit is visible", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2027-01-01") });
  const u = "https://limit.test/";
  const pages = { [u]: full(link("older")), [u + "older"]: full(), [u + "robots.txt"]: blocked("/private") };
  web(pages);
  await watch(u);
  t.mock.timers.tick(week * 54);
  pages[u] = full(Array.from({ length: 5002 }, (_, i) => link("private/" + i)).join("") + link("new"));
  pages[u + "new"] = full(noindex);
  const result = await watch(u, 2);
  assert.equal(result.changes[0].pages[0].url, u + "new");
  const state = JSON.parse(fs.readFileSync(stateFile(u)));
  assert.ok(Object.keys(state.pages).length <= 2);
  const page = Object.values(state.pages)[0];
  for (let i = 0; i < 4998; i++) state.pages["limit.test/" + i] = { ...page, url: u + i };
  fs.writeFileSync(stateFile(u), JSON.stringify(state));
  assert.match(JSON.stringify(await watch(u, 2)), /limit of 5000|5000.page limit/i);
});

test("pages that are gone for good never push out the ones still there", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2027-01-01") });
  const u = "https://churn.test/";
  const pages = { [u]: full() };
  const asked = web(pages);
  let next = 0;
  let live = [];
  const turnover = (n) => {
    for (const name of live.splice(0, n)) pages[u + name] = { status: 404 };
    for (let i = 0; i < n; i++) live.push("p" + next++);
    for (const name of live) pages[u + name] ??= full();
    pages[u] = full(live.map(link).join(""));
  };
  turnover(8);
  await watch(u, 12);
  for (let i = 0; i < 12; i++) {
    t.mock.timers.tick(week);
    turnover(1);
    if (i === 9) asked.length = 0;
    await watch(u, 12);
  }
  // Twelve are gone and eight are there. Three runs of twelve read every page that was there all along.
  for (const name of live.slice(0, 5)) assert.ok(asked.includes(u + name), name);
  for (const name of live.slice(0, 6)) pages[u + name] = full(noindex);
  const found = new Set();
  for (let i = 0; i < 3; i++) {
    t.mock.timers.tick(week);
    for (const c of (await watch(u, 12)).changes) if (c.rule === "index:noindex") for (const p of c.pages) found.add(p.url);
  }
  assert.ok(found.size >= 5, [...found].join());
});

test("a page sent to another site is an alert, and so is a whole site", async () => {
  const u = "https://hacked.test/";
  const pages = { [u]: full(link("off") + link("go") + link("docs")), [u + "off"]: full(), [u + "docs"]: full(), [u + "go"]: redirect("https://partner.test/?x") };
  web(pages);
  assert.deepEqual((await watch(u)).changes, []);
  pages[u + "off"] = redirect("https://casino.test/win");
  pages[u + "docs"] = redirect("https://docs.hacked.test/");
  const r = await watch(u);
  assert.deepEqual(rules(r), ["redirect:offsite"]);
  assert.deepEqual(r.changes[0].pages, [{ url: u + "off", from: "direct page", to: "redirects to casino.test" }]);
  pages[u + "off"] = full();
  assert.match((await watch(u)).recovered, /off \(Pages redirected to another site\)/);
  pages[u] = redirect("https://casino.test/");
  for (const name of ["off", "docs", "go"]) delete pages[u + name];
  await assert.rejects(watch("https://hacked.test/", 1), /now redirects to casino\.test/);
});

test("three pages sent home over three weeks are reported together", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2027-01-01") });
  const u = "https://home.test/";
  const names = ["a", "b", "c", "d"];
  const pages = { [u]: full(names.map(link).join("")), ...Object.fromEntries(names.map((n) => [u + n, full()])) };
  pages[u + "d"] = redirect("/");
  web(pages);
  await watch(u);
  const seen = [];
  for (const n of names.slice(0, 3)) {
    t.mock.timers.tick(week);
    pages[u + n] = redirect("/");
    seen.push((await watch(u)).changes[0]?.count ?? 0);
  }
  assert.deepEqual(seen, [0, 0, 3]);
});

test("open problems leave places for pages nobody has read yet", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2027-01-01") });
  for (const sitemap of [false, true]) {
    const u = `https://places-${sitemap}.test/`;
    const names = ["a", "b", "c", "d", "e", "new", "later"];
    const pages = { [u]: full(sitemap ? "" : names.map(link).join("")), ...Object.fromEntries(names.map((n) => [u + n, full()])) };
    if (sitemap) pages[u + "sitemap.xml"] = `<urlset>${names.map((n) => `<url><loc>${u + n}</loc></url>`).join("")}</urlset>`;
    const asked = web(pages);
    await watch(u, 6);
    for (const key of Object.keys(pages)) if (!key.endsWith("xml")) pages[key] = pages[key] + noindex;
    for (let i = 0; i < 3; i++) {
      t.mock.timers.tick(week);
      await watch(u, 6);
    }
    for (const n of names) assert.ok(asked.includes(u + n), `${n}, sitemap ${sitemap}`);
  }
});

test("a working www address does not hide that the other one leads away", async () => {
  const site = "sc-domain:variant.test";
  const pages = { "https://variant.test/": full('<a href="https://www.variant.test/">www</a>'), "https://www.variant.test/": full('<a href="https://variant.test/">home</a>') };
  web(pages);
  assert.deepEqual((await watch(site)).changes, []);
  assert.deepEqual((await watch(site)).changes, []);
  for (const from of ["https://variant.test/", "https://www.variant.test/"]) {
    const before = pages[from];
    pages[from] = redirect("https://off.test/");
    const r = await watch(site);
    assert.deepEqual(rules(r), ["redirect:variant"]);
    assert.match(r.changes[0].pages[0].to, /off\.test/);
    assert.deepEqual((await watch(site)).changes, []);
    pages[from] = before;
    assert.match((await watch(site)).recovered, /another site/);
  }
});

test("a move to a sister subdomain is not another site, unless other people own the sisters", async () => {
  for (const [from, to, alert] of [["shop.family.test", "docs.family.test", false], ["shop.family.test", "family.test", false], ["mine.github.io", "theirs.github.io", true], ["mine.co.uk", "theirs.co.uk", true], ["mine.substack.com", "theirs.substack.com", true], ["mine.azurewebsites.net", "theirs.azurewebsites.net", true]]) {
    const u = `https://${from}/`;
    const pages = { [u]: full(link("x")), [u + "x"]: full() };
    web(pages);
    await watch(u);
    pages[u + "x"] = redirect(`https://${to}/x`);
    assert.deepEqual(rules(await watch(u)), alert ? ["redirect:offsite"] : [], from + " to " + to);
  }
});

test("an address that stops answering is not solved, and says it was not checked", async () => {
  const site = "sc-domain:silent.test";
  const bare = "https://silent.test/", www = "https://www.silent.test/";
  const pages = { [bare]: full(`<a href="${www}">www</a>`), [www]: full(`<a href="${bare}">home</a>`) };
  web(pages);
  await watch(site);
  pages[bare] = redirect("https://off.test/");
  assert.deepEqual(rules(await watch(site)), ["redirect:variant"]);
  pages[bare] = { fails: true };
  const r = await watch(site);
  assert.equal(r.recovered, undefined);
  assert.match(r.stillOpen, /another site/);
  assert.match(r.notChecked, /https:\/\/silent\.test\/ \(no answer\)/);
  pages[bare] = full(`<a href="${www}">www</a>`);
  assert.match((await watch(site)).recovered, /another site/);
});

test("a page that broke after it was sent home does not count as sent home", async () => {
  const u = "https://left-home.test/";
  const pages = { [u]: full(["a", "b", "c", "d"].map(link).join("")), ...Object.fromEntries(["a", "b", "c", "d"].map((n) => [u + n, full()])) };
  web(pages);
  await watch(u);
  pages[u + "a"] = redirect("/");
  assert.deepEqual((await watch(u)).changes, []);
  pages[u + "a"] = { status: 404 };
  pages[u + "b"] = redirect("/");
  assert.deepEqual(rules(await watch(u)), ["status:4xx"]);
  pages[u + "c"] = redirect("/");
  assert.deepEqual((await watch(u)).changes, []);
  pages[u + "d"] = redirect("/");
  assert.equal((await watch(u)).changes[0].count, 3);
});

test("pages sent home add up when each is read in a different week", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2027-01-01") });
  const u = "https://slow-home.test/";
  const names = ["a", "b", "c", "d", "e", "f", "g", "h"];
  const pages = { [u]: full(names.map(link).join("")), ...Object.fromEntries(names.map((n) => [u + n, full()])) };
  web(pages);
  await watch(u, 9);
  const counts = [];
  for (let i = 0; i < 9; i++) {
    if (i < 3) pages[u + ["c", "f", "h"][i]] = redirect("/");
    t.mock.timers.tick(week);
    for (const c of (await watch(u, 6)).changes) counts.push([c.rule, c.count]);
  }
  assert.deepEqual(counts, [["redirect:away", 3]]);
});

test("on a site bigger than the page limit, old problems on pages read for the first time are not called new", async () => {
  const u = "https://rota.test/";
  const names = ["a", "b", "c", "d", "e", "f"];
  const pages = { [u]: full(names.map(link).join("")) };
  for (const n of names) pages[u + n] = full();
  for (const n of ["e", "f"]) pages[u + n] = full(noindex);
  web(pages);
  await watch(u, 4);
  let noted = 0;
  for (let run = 0; run < 4; run++) {
    const r = await watch(u, 4);
    assert.deepEqual(r.changes, [], r.headline);
    noted += +(r.headline.match(/(\d) pages? read for the first time/)?.[1] ?? 0);
  }
  assert.equal(noted, 2);
  // A page known from before still counts, also in a partial run.
  pages[u + "a"] = full(noindex);
  const found = [];
  for (let run = 0; run < 4; run++) found.push(...(await watch(u, 4)).changes.flatMap((g) => g.pages));
  assert.deepEqual(found.map((p) => p.url), [u + "a"]);
});

test("after a run over the whole site, a new page with noindex is new", async () => {
  const u = "https://whole.test/";
  const pages = { [u]: full(link("a")), [u + "a"]: full() };
  web(pages);
  await watch(u);
  pages[u] = full(link("a") + link("fresh"));
  pages[u + "fresh"] = full(noindex);
  const r = await watch(u);
  assert.deepEqual(r.changes[0].pages[0], { url: u + "fresh", from: "first seen", to: "noindex" });
  assert.doesNotMatch(r.headline, /first time/);
});
