import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, beforeEach, test } from "node:test";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "searchlight-speed-"));
process.env.SEARCHLIGHT_HOME = home;
delete process.env.SEARCHLIGHT_PAGESPEED_API_KEY;
const { homePage, measuredIn, pageSpeed, siteSpeed, speedLines } = await import("../dist/speed.js");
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
  for (const address of ["http://localhost:3000/", "http://192.168.1.5/", "http://nas.local/", "https://intranet/", "http://[::1]/", "https://me:secret@shop.example/", "file:///etc/hosts", "shop.example"]) await assert.rejects(pageSpeed(address), /public internet/, address);
  assert.equal(asked.length, 0);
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
  google(() => Response.json({}));
  await assert.rejects(pageSpeed("https://shop.example/"), /no measurement/);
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
  const lines = speedLines({ measuredAt: "2027-01-02T10:00:00Z", url: "https://shop.example/", strategy: "mobile", scores: { speed: 99, seo: 90 }, mainContentMs: 1100, bytes: 842230, requests: 63, wouldHelp: [], failedChecks: ["No description"] });
  assert.deepEqual(lines, ["https://shop.example/ on a phone, tested by Google on 2027-01-02", "Main content after 1.1 seconds (up to 2.5 is good), 842 KB in 63 files", "Scores out of 100: speed 99, search basics 90", "Google found nothing that would save a noticeable amount", "Failed checks: No description"]);
});
