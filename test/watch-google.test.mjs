import { test } from "node:test";
import assert from "node:assert/strict";
import google from "../test-support/fake-google.cjs";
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
  assert.equal(urls.length, 3);
  assert.equal(new Set(urls).size, 3);
  assert.deepEqual(alert.changes.find((g) => g.rule === "index:dropped").pages.map((p) => p.url), [u + "shop"]);
  assert.ok(calls.filter(({ body }) => body?.inspectionUrl).every(({ body }) => body.siteUrl === "sc-domain:inspect.test"));
  const later = await watch(site);
  assert.deepEqual(later.changes.flatMap((g) => g.pages.map((p) => p.url)), [u + "other"]);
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
  const drop = await watch("host:move.test");
  assert.deepEqual(drop.changes.map((g) => g.rule), ["index:dropped"]);
  assert.equal(drop.changes[0].pages[0].url, w + "ok");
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
  assert.match(report.notChecked, /indexing of 5 more pages/);
});

test("a stalled inspection and stalled analytics time out separately, leaving other answers intact", async (t) => {
  const u = "https://slow.test/";
  web({ [u]: full(link("a")), [u + "a"]: full() });
  let stall = false;
  account([u], (url, body) => {
    if (stall && (body?.inspectionUrl === u || body?.startDate)) return new Promise(() => {});
    if (body?.inspectionUrl) return pass(!stall);
  });
  await watch(u);
  const timer = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (fn, ms, ...args) => timer(fn, ms === 20000 ? 10 : ms, ...args));
  stall = true;
  const r = await Promise.race([watch(u), new Promise((resolve) => timer(resolve, 500, {}))]);
  assert.match(r.notChecked, /time ran out/i);
  assert.match(r.notChecked, /Google clicks/);
  assert.equal(r.changes[0].pages[0].url, u + "a");
});

test("an inspection that times out once is asked again", async (t) => {
  const u = "https://hiccup.test/";
  web({ [u]: full(link("a")), [u + "a"]: full() });
  let asked = 0;
  account([u], (_, body) => {
    if (body?.inspectionUrl === u && asked++ === 0) return new Promise(() => {});
    if (body?.inspectionUrl) return pass(true);
  });
  const timer = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (fn, ms, ...args) => timer(fn, ms === 20000 ? 50 : ms, ...args));
  const r = await watch(u);
  assert.equal(asked, 2);
  assert.doesNotMatch(r.notChecked, /indexing|time ran out/i);
});

test("signing in again keeps the history and reads the property with the new account", async () => {
  const u = "https://switch.test/";
  const site = "host:switch.test";
  const pages = { [u]: full() };
  web(pages);
  account(["sc-domain:switch.test"], () => undefined);
  await watch(site);
  pages[u] += noindex;
  google.signIn({ access_token: "other", refresh_token: "other" });
  const calls = account([]);
  const again = await watch(site);
  assert.equal(again.changes[0].rule, "index:noindex");
  assert.match(again.notChecked, /no permission/i);
  assert.ok(calls.some(({ url }) => url.endsWith("/sites")));
});

test("inspections start with open issues then rotate through the oldest answers", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2027-01-01") });
  const u = "https://rotate.test/";
  const names = Array.from({ length: 502 }, (_, i) => String(i));
  web({ [u]: full(names.map(link).join("")), ...Object.fromEntries(names.map((n) => [u + n, full()])) });
  const inspected = [];
  let drop = false;
  account([u], (url, body) => {
    if (!body?.inspectionUrl) return;
    inspected.push(body.inspectionUrl);
    return pass(!drop || body.inspectionUrl !== u + "12");
  });
  await watch(u, 503);
  assert.equal(inspected.length, 500);
  const first = new Set(inspected.splice(0));
  drop = true;
  t.mock.timers.tick(86400000);
  await watch(u, 503);
  assert.ok(inspected.slice(0, 3).every((url) => !first.has(url)));
  assert.equal(new Set([...first, ...inspected]).size, 503);
  inspected.length = 0;
  t.mock.timers.tick(86400000);
  await watch(u, 503);
  assert.equal(inspected[0], u + "12");
});

for (const stale of [true, false]) test("uncollected results after " + (stale ? "a day" : "changing maxPages") + " carry a date and start a fresh check", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2027-01-01") });
  const u = "https://background-" + stale + ".test/";
  const pages = { [u]: full(link("shop")), [u + "shop"]: full() };
  const requests = web(pages);
  await watch(u);
  pages[u] += noindex;
  const timer = globalThis.setTimeout;
  const clock = t.mock.method(globalThis, "setTimeout", (fn, ms, ...args) => timer(fn, ms >= 40000 ? 0 : ms, ...args));
  assert.match((await watch(u)).headline, /Still checking/);
  clock.mock.restore();
  await new Promise((resolve) => timer(resolve, 100));
  pages[u] = full(link("shop"));
  requests.length = 0;
  if (stale) t.mock.timers.tick(25 * 3600000);
  const r = await watch(u, stale ? undefined : 1);
  assert.ok(requests.includes(u));
  assert.match(JSON.stringify(r.changes), /2027-01-01/);
  assert.equal(r.changes[0].rule, "index:noindex");
  assert.match(r.recovered, /solved/i);
  if (!stale) assert.match(r.headline, /Checked 1 page/);
});

test("asking again never goes past 500 inspections", async (t) => {
  const u = "https://quota.test/";
  const names = Array.from({ length: 504 }, (_, i) => "p" + i);
  web({ [u]: full(names.map(link).join("")), ...Object.fromEntries(names.map((n) => [u + n, full()])) });
  let calls = 0;
  account([u], (_, body) => {
    if (!body?.inspectionUrl) return;
    return calls++ ? pass(true) : new Promise(() => {});
  });
  const timer = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (fn, ms, ...args) => timer(fn, ms === 20000 ? 50 : ms, ...args));
  await watch(u, 505);
  assert.equal(calls, 500);
});
