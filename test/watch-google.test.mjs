import { test } from "node:test";
import assert from "node:assert/strict";
import { account, call, full, web } from "../test-support/one-site.mjs";

const { quotaUsedToday } = await import("../dist/cache.js");
const watch = (siteUrl, maxPages) => call("watch_site", { siteUrl, maxPages });
const pass = (on) => ({ inspectionResult: { indexStatusResult: { verdict: on ? "PASS" : "NEUTRAL" } } });
const link = (page) => `<a href="${page}">page</a>`;
const redirect = (location) => ({ status: 301, headers: { location } });
const noindex = '<meta name="robots" content="noindex">';

test("Google going silent does not lose the last inspection. Only the cause is reported", async () => {
  const u = "https://inspect.test/";
  const site = "host:inspect.test";
  const pages = { [u]: full(["shop", "hidden", "moved", "dead"].map(link).join("")) };
  for (const name of ["shop", "hidden", "moved", "dead"]) pages[u + name] = full();
  web(pages);
  let state = "on";
  const calls = account(["sc-domain:inspect.test"], (url, body) => {
    if (state === "unavailable" && !url.endsWith("/sites")) throw new Error("invalid_grant");
    if (url.includes(":inspect")) return pass(state === "on" || body.inspectionUrl === u);
  });
  await watch(site);
  assert.equal(quotaUsedToday("sc-domain:inspect.test"), 5);
  state = "unavailable";
  const missed = await watch(site);
  assert.match(missed.notChecked, /Google clicks.*indexing.*Sign in again/);
  assert.deepEqual(missed.changes, []);
  state = "off";
  pages[u + "hidden"] += noindex;
  pages[u + "moved"] = redirect("/other");
  pages[u + "other"] = full();
  pages[u + "dead"] = { status: 410 };
  const alert = await watch(site);
  const urls = alert.changes.flatMap((g) => g.pages.map((p) => p.url));
  assert.equal(urls.length, 4);
  assert.equal(new Set(urls).size, 4);
  assert.deepEqual(alert.changes.find((g) => g.rule === "index:dropped").pages.map((p) => p.url), [u + "shop"]);
  assert.ok(calls.filter(({ body }) => body?.inspectionUrl).every(({ body }) => body.siteUrl === "sc-domain:inspect.test"));
  state = "on";
  assert.match((await watch(site)).recovered, /shop/);
});

test("www, HTTPS and a trailing slash keep a page's noindex history. A redirect ending in 404 is broken", async () => {
  const u = "http://move.test/";
  const w = "https://www.move.test/";
  const pages = { ["https://move.test/"]: redirect(u), [u]: full(link("shop") + link("gone") + link("ok")), [u + "shop"]: full(), [u + "gone"]: full(), [u + "ok"]: full() };
  let moved = false;
  account(["sc-domain:move.test"], (url, body) => url.includes(":inspect") ? pass(!moved || body.inspectionUrl === u) : undefined);
  web(pages);
  await watch("host:move.test");
  moved = true;
  Object.assign(pages, {
    [u + "shop"]: redirect(w + "shop/"), [w + "shop/"]: full(noindex),
    [u + "ok"]: redirect(w + "ok"), [w + "ok"]: full(),
    [u + "gone"]: redirect(w + "gone"), [w + "gone"]: { status: 404 },
    [w]: redirect(u),
  });
  const r = await watch("host:move.test");
  assert.deepEqual(r.changes.map((g) => g.rule), ["status:4xx", "index:noindex"]);
  assert.match(r.changes[0].pages[0].to, /redirect.*not found \(404\)/);
  assert.equal(r.changes[1].pages[0].url, w + "shop/");
  assert.deepEqual((await watch("host:move.test")).changes, []);
});

test("a URL prefix still sees noindex on a page that moved to www", async () => {
  const u = "https://prefix.test/";
  const to = "https://www.prefix.test/shop/";
  const pages = { [u]: full(link("shop")), [u + "shop"]: full() };
  web(pages);
  await watch(u);
  pages[u + "shop"] = redirect(to);
  pages[to] = full(noindex);
  const result = await watch(u);
  assert.deepEqual(result.changes.map((g) => g.rule), ["index:noindex"]);
  assert.equal(result.changes[0].pages[0].url, to);
});

test("two callers share the running check, get an answer before 45 s, and collect the same finished run", async (t) => {
  const u = "https://wait.test/";
  const requests = web({ [u]: full() });
  const fetch = globalThis.fetch;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  globalThis.fetch = async (url, opts) => {
    if (url === u) await gate;
    return fetch(url, opts);
  };
  const timer = globalThis.setTimeout;
  const deadlines = [];
  const clock = t.mock.method(globalThis, "setTimeout", (fn, ms, ...args) => {
    if (ms >= 40000) deadlines.push(ms);
    return timer(fn, ms >= 40000 ? 30 : ms, ...args);
  });
  const waits = Promise.all([watch(u), watch(u)]);
  timer(release, 150);
  for (const result of await waits) assert.match(result.headline, /Still checking. Call watch_site again in a minute/);
  assert.ok(deadlines.length && Math.max(...deadlines) <= 45000);
  clock.mock.restore();
  release();
  await new Promise((resolve) => timer(resolve, 200));
  assert.match((await watch(u)).headline, /starting point/);
  assert.equal(requests.filter((r) => r === u).length, 1);
  assert.match((await watch(u)).headline, /No new/);
});

test("a slow inspection does not hold up the next 499 and no run spends more than 500", async () => {
  const u = "https://pool.test/";
  const names = Array.from({ length: 504 }, (_, i) => String(i));
  web({ [u]: full(names.map(link).join("")), ...Object.fromEntries(names.map((n) => [u + n, full()])) });
  let calls = 0;
  let finish;
  account([u], (url) => {
    if (!url.includes(":inspect")) return;
    if (++calls === 1) return new Promise((resolve) => { finish = () => resolve(pass(true)); });
    if (calls === 500) finish();
    return pass(true);
  });
  const report = await watch(u, 505);
  assert.equal(calls, 500);
  assert.equal(quotaUsedToday(u), 500);
  assert.match(report.notChecked, /indexing.*5 pages/);
});
