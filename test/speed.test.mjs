import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, beforeEach, test } from "node:test";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "searchlight-speed-"));
process.env.SEARCHLIGHT_HOME = home;
delete process.env.SEARCHLIGHT_PAGESPEED_API_KEY;
const { homePage, measuredIn, measureSite, pageSpeed, siteSpeed, speedLines } = await import("../dist/speed.js");
const { siteAudit } = await import("../dist/siteaudit.js");
after(() => fs.rmSync(home, { recursive: true, force: true }));

const answer = ({ at = "https://shop.example/", score = 0.99, main = 1668 } = {}) => ({
  lighthouseResult: {
    finalDisplayedUrl: at,
    categories: { performance: { score }, accessibility: { score: 0.8, auditRefs: [{ id: "color-contrast", weight: 7 }] }, seo: { score: 1, auditRefs: [] } },
    audits: {
      "largest-contentful-paint": { numericValue: main },
      "color-contrast": { score: 0, scoreDisplayMode: "binary", details: { items: [{ node: { snippet: '<a href="/login">' } }] } },
      "render-blocking-insight": { score: 0, metricSavings: { LCP: 0, FCP: 1200 }, details: { items: [{ url: at + "a.css" }] } },
      "image-delivery-insight": { score: 0.5, details: { debugData: { wastedBytes: 154157 }, items: [{ url: at + "big.jpg" }] } },
      "resource-summary": { details: { items: [{ resourceType: "total", transferSize: 842230, requestCount: 63 }] } },
      "has-hsts": { score: 1, title: "Use a strong HSTS policy", details: { items: [{ description: "No `preload` directive found" }] } },
    },
  },
});
let asked;
const google = (reply) => { asked = []; globalThis.fetch = async (url, init) => { asked.push([String(url), init]); return reply(); }; };
beforeEach(() => { fs.rmSync(path.join(home, "speed.json"), { force: true }); delete process.env.SEARCHLIGHT_PAGESPEED_API_KEY; });

test("without a key the test goes through the website, and with one straight to Google", async () => {
  google(() => Response.json(answer()));
  const r = await pageSpeed("https://shop.example/#top");
  assert.equal(asked[0][0], "https://searchlight.ajmalaksar.com/api/speed");
  assert.deepEqual(JSON.parse(asked[0][1].body), { url: "https://shop.example/", strategy: "mobile" });
  assert.deepEqual(r.scores, { speed: 99, accessibility: 80, seo: 100 });
  assert.deepEqual(r.opportunities.map(({ id, saves, savingsMs, savingsBytes }) => [id, saves, savingsMs, savingsBytes]), [
    ["render-blocking-insight", "1.2 seconds until something shows", 1200, undefined], ["image-delivery-insight", "154 KB", undefined, 154157]]);
  assert.deepEqual(r.failedChecks.map(({ id, places }) => [id, places]), [["color-contrast", ['<a href="/login">']]]);
  assert.deepEqual(r.notScored[0].notes, ["No preload directive found"]);
  assert.deepEqual(r.findings.map(({ id, severity }) => [id, severity]), [["speed:checks", "warning"]]);
  assert.match(r.note, /no numbers from real visitors/);

  process.env.SEARCHLIGHT_PAGESPEED_API_KEY = "k";
  await pageSpeed("https://shop.example/", "desktop");
  const url = new URL(asked[1][0]);
  assert.deepEqual([url.host, url.searchParams.get("strategy"), url.searchParams.getAll("category").length, asked[1][1].headers["X-Goog-Api-Key"], url.href.includes("key=")], ["www.googleapis.com", "DESKTOP", 5, "k", false]);
});

test("names of private machines stay at home", async () => {
  google(() => Response.json(answer()));
  for (const address of ["http://localhost:3000/", "http://192.168.1.5/", "http://nas.local/", "https://printer.home.arpa/", "https://wiki.corp/", "https://wiki.internal./", "https://intranet/", "http://[::1]/", "https://me:secret@shop.example/", "file:///etc/hosts", "shop.example"]) await assert.rejects(pageSpeed(address), /public internet/, address);
  for (const address of ["https://shop.example/?token=abc", "https://shop.example/cb?code=abc", "https://shop.example/?accessToken=abc", "https://shop.example/?login_code=abc", "https://shop.example/?oobCode=abc", "https://shop.example/?otp=abc", "https://shop.example/?X-Amz-Signature=abc"]) await assert.rejects(pageSpeed(address), (e) => /can be a secret/.test(e.message) && !e.message.includes("abc"), address);
  assert.equal(asked.length, 0);
  await pageSpeed("https://shop.example/?state=CA&secretary=x&country_code=in&author=y&postcode=z");
  assert.equal(asked.length, 1);
  process.env.SEARCHLIGHT_PAGESPEED_API_KEY = "AIza-one\nAIza-two";
  await assert.rejects(pageSpeed("https://shop.example/"), (e) => /Copy it again/.test(e.message) && !e.message.includes("AIza"));
  assert.equal(asked.length, 1);
});

test("says why there is no measurement", async () => {
  for (const [status, body, said] of [
    [422, { error: "page", reason: "Lighthouse returned error: NO_FCP" }, /could not measure this page.*NO_FCP/],
    [429, { error: "busy" }, /Wait a minute.*\n.*key of your own/s], [503, { error: "google" }, /not available right now.*pagespeed-key/s],
  ]) {
    google(() => Response.json(body, { status }));
    await assert.rejects(pageSpeed("https://shop.example/"), said);
  }
  google(() => { throw new TypeError("fetch failed"); });
  await assert.rejects(pageSpeed("https://shop.example/"), /Could not reach the speed test: fetch failed/);
  for (const empty of [{}, { lighthouseResult: { audits: {} } }]) {
    google(() => Response.json(empty));
    await assert.rejects(pageSpeed("https://shop.example/"), /no measurement/);
  }
  assert.equal(fs.existsSync(path.join(home, "speed.json")), false);
});

test("keeps the last measurements, compares with the one before, and shows them in the audit", async () => {
  assert.match(siteAudit("sc-domain:shop.example").speed.notMeasured, /page_speed with https:\/\/shop\.example\//);
  google(() => Response.json(answer({ score: 0.62, main: 9973 })));
  assert.equal((await pageSpeed("https://shop.example/")).before, undefined);
  google(() => Response.json(answer()));
  const second = await pageSpeed("https://shop.example/");
  assert.deepEqual([second.before.scores.speed, second.before.mainContentMs], [62, 9973]);
  for (const at of ["https://shop.example/a/deep/page", "https://blog.shop.example/", "https://other.example/"]) { google(() => Response.json(answer({ at }))); await pageSpeed(at); }
  await pageSpeed("https://shop.example/", "desktop");
  const last = siteAudit("sc-domain:shop.example").speed;
  assert.deepEqual([last.url, last.strategy, last.scores.speed, last.failedChecks], ["https://shop.example/", "mobile", 99, ["Text that’s hard to read"]]);
  assert.deepEqual(last, measuredIn(second));
  assert.equal(siteSpeed("host:blog.shop.example").url, "https://blog.shop.example/");
  assert.ok("notMeasured" in siteSpeed("https://shop.example/other/"));
  for (let i = 0; i < 6; i++) await pageSpeed("https://shop.example/a");
  const file = path.join(home, "speed.json"), log = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(log["mobile https://shop.example/a"].length, 5);
  log["mobile https://shop.example/"][1].measuredAt = "2026-01-01T00:00:00.000Z";
  fs.writeFileSync(file, JSON.stringify(log));
  assert.match(siteSpeed("sc-domain:shop.example").note, /more than a month old/);
});

test("a measurement in words", () => {
  assert.equal(homePage("sc-domain:shop.example"), "https://shop.example/");
  assert.equal(homePage("host:shop.example", { "https://shop.example/": { finalUrl: "https://www.shop.example/en" } }), "https://www.shop.example/en");
  for (const out of ["https://login.example/", "https://shop.example/login?code=1"]) assert.equal(homePage("host:shop.example", { "https://shop.example/": { finalUrl: out } }), "https://shop.example/");
  const lines = speedLines({ measuredAt: "2027-01-02T10:00:00Z", url: "https://shop.example/", strategy: "mobile", scores: { speed: 99, seo: 90 }, mainContentMs: 1100, bytes: 842230, requests: 63, wouldHelp: [], failedChecks: ["No description"], notScored: ["Use a strong HSTS policy"], people: { verdict: "FAST", whole: true, main: 1900 }, warnings: ["The page took long to load"] });
  assert.deepEqual(lines, ["https://shop.example/ on a phone, tested by Google on 2027-01-02", "Main content after 1.1 seconds (up to 2.5 is good), 842 KB in 63 files", "Scores out of 100: speed 99, search basics 90", "Real visitors of the whole site: main content after 1.9 seconds or sooner for three in four", "Google found nothing that would save a noticeable amount", "Failed checks: No description", "Mentioned by Google without taking points off: Use a strong HSTS policy", "Google warns: The page took long to load"]);
});

test("a site check measures the front page itself, once a week, and goes on when it can't", async () => {
  google(() => Response.json(answer({ at: "https://blog.fresh.example/x" })));
  await pageSpeed("https://blog.fresh.example/x");
  assert.ok("notMeasured" in siteSpeed("sc-domain:fresh.example"), "another page is not the front page");
  google(() => Response.json(answer({ at: "https://fresh.example/en" })));
  const [a, b] = await Promise.all([measureSite("sc-domain:fresh.example"), measureSite("sc-domain:fresh.example")]);
  assert.deepEqual([a.url, b.url, asked.length], ["https://fresh.example/en", "https://fresh.example/en", 1]);
  await measureSite("sc-domain:fresh.example");
  assert.equal(asked.length, 1);
  assert.equal(siteSpeed("sc-domain:fresh.example").notScored[0], "Use a strong HSTS policy");
  google(() => Response.json(answer({ at: "https://fresh.example/fr" })));
  assert.equal((await pageSpeed("https://fresh.example/")).before, undefined, "it led to another page than last time");

  google(() => Response.json({ error: "google" }, { status: 503 }));
  assert.match((await measureSite("sc-domain:down.example")).notMeasured, /not available right now/);
  await measureSite("sc-domain:down.example");
  assert.equal(asked.length, 1, "doesn't wait for a broken service twice");
  google(() => Response.json(answer({ at: "https://login.elsewhere.example/" })));
  assert.match((await measureSite("sc-domain:away.example")).notMeasured, /login\.elsewhere\.example, which is not part/);
  google(() => Response.json(answer({ at: "https://blog.two.example/" })));
  assert.equal((await measureSite("sc-domain:two.example")).url, "https://blog.two.example/");
  assert.match((await measureSite("host:two.example")).notMeasured, /not part of this site/);
  google(() => Response.json(answer({ at: "not a URL" })));
  assert.equal((await measureSite("sc-domain:odd.example")).url, "https://odd.example/");
  google(() => Response.json(answer({ at: "https://moved.example/old" })));
  await measureSite("https://moved.example/sub/");
  assert.ok("notMeasured" in siteSpeed("https://moved.example/sub/", { "https://moved.example/sub/": { finalUrl: "https://moved.example/sub/new" } }), "the crawl found another front page since");
  process.env.SEARCHLIGHT_NO_SPEED = "1";
  assert.match((await measureSite("sc-domain:off.example")).notMeasured, /switched off/);
  delete process.env.SEARCHLIGHT_NO_SPEED;
  assert.equal(asked.length, 1);
});

test("a damaged file doesn't break a site check", async () => {
  const file = path.join(home, "speed.json");
  for (const text of ["null", "{", '{"unrelated":{}}', '{"mobile https://shop.example/":[null,{"url":"x"},{"url":"https://shop.example/","measuredAt":2026,"scores":{},"wouldHelp":[],"failedChecks":[],"notScored":[]},{"url":"https://shop.example/","measuredAt":"2027-01-01","scores":{},"wouldHelp":[],"failedChecks":[],"notScored":[],"warnings":"x"}]}']) {
    fs.writeFileSync(file, text);
    assert.ok("notMeasured" in siteAudit("sc-domain:shop.example").speed, text);
    google(() => Response.json(answer()));
    assert.equal((await pageSpeed("https://shop.example/")).before, undefined);
  }
});

test("numbers of the whole site are not told as this page's", async () => {
  const people = (metrics) => ({ loadingExperience: { overall_category: "SLOW", origin_fallback: true, metrics } });
  google(() => Response.json({ ...answer(), ...people({ LARGEST_CONTENTFUL_PAINT_MS: { percentile: 6000 }, INTERACTION_TO_NEXT_PAINT: { percentile: 600 } }) }));
  const r = await pageSpeed("https://shop.example/");
  assert.deepEqual(r.findings.map((f) => f.id), ["cwv:inp", "speed:checks"]);
  assert.match(r.findings[0].title, /whole site, not of this page/);
  google(() => Response.json({ ...answer({ main: 5500 }), loadingExperience: { overall_category: "FAST", metrics: { INTERACTION_TO_NEXT_PAINT: { percentile: 90 } } } }));
  assert.match((await pageSpeed("https://shop.example/")).findings[0].title, /5\.5s, from a lab test/);
});

test("a jump people can see is told even at a score of 100, with what moved", async () => {
  const jump = (shift, parts) => { const a = answer({ score: 1 }); a.lighthouseResult.audits["cumulative-layout-shift"] = { score: 1, numericValue: shift }; a.lighthouseResult.audits["layout-shifts"] = { score: 0, details: { items: parts } }; return a; };
  const main = { score: 0.0568, node: { snippet: '<div id="main-content">' } };
  google(() => Response.json(jump(0.0568, [{ score: 0.004, node: { snippet: "<p>" } }, main])));
  const r = await pageSpeed("https://shop.example/");
  assert.deepEqual(r.moved, [{ shift: 0.057, place: '<div id="main-content">' }]);
  const told = r.findings.find((f) => f.id === "speed:jump");
  assert.equal(told.severity, "info");
  assert.match(told.why, /score can be 100.*<div id="main-content">/);
  assert.match(speedLines(measuredIn(r)).join("\n"), /Moves while it loads: 0\.057 .*<div id="main-content">/);

  google(() => Response.json(jump(0.3, [{ ...main, score: 0.3, subItems: { items: [{ cause: "Web font loaded" }] } }])));
  const bad = await pageSpeed("https://shop.example/");
  assert.deepEqual(bad.findings.filter((f) => /cls|jump/.test(f.id)).map((f) => f.id), ["cwv:cls"]);
  assert.match(bad.findings.find((f) => f.id === "cwv:cls").why, /\(Web font loaded\)/);

  const good = jump(0.35, [{ ...main, score: 0.35 }]);
  good.loadingExperience = { overall_category: "FAST", metrics: { CUMULATIVE_LAYOUT_SHIFT_SCORE: { percentile: 3 } } };
  google(() => Response.json(good));
  const lab = (await pageSpeed("https://shop.example/")).findings.find((f) => f.id === "speed:jump");
  assert.match(lab.why, /^The numbers from real visitors are good/);

  google(() => Response.json(jump(0.004, [{ ...main, score: 0.004 }])));
  const still = await pageSpeed("https://shop.example/");
  assert.ok(!still.findings.some((f) => /cls|jump/.test(f.id)));
  assert.equal(measuredIn(still).shift, undefined);
});

test("a page that got slower is told, and the usual difference between tests is not", async () => {
  const then = async (...runs) => { fs.rmSync(path.join(home, "speed.json"), { force: true }); let r; for (const run of runs) { google(() => Response.json(answer(run))); r = await pageSpeed("https://shop.example/"); } return r.findings.find((f) => f.id === "speed:slower")?.title; };
  assert.equal(await then({ score: 0.7, main: 3000 }), undefined);
  assert.equal(await then({ score: 0.95, main: 1700 }, { score: 0.86, main: 2200 }), undefined);
  assert.match(await then({ score: 0.9, main: 2000 }, { score: 0.72, main: 2400 }), /72 of 100 for speed, and was 90/);
  assert.match(await then({ score: 0.95, main: 1700 }, { score: 0.9, main: 2900 }), /takes 2\.9 seconds, and took 1\.7 seconds/);
  assert.equal(await then({ score: 0.72, main: 2900 }, { score: 0.95, main: 1700 }), undefined);
});
