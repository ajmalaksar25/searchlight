import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import fake from "../test-support/fake-google.cjs";

const { detectPlatform, stepsFor } = await import("../dist/platforms.js");
const { auditPage } = await import("../dist/audit.js");
const { siteAudit } = await import("../dist/siteaudit.js");
const { writeSiteJson } = await import("../dist/cache.js");
const { reportWindows } = await import("../dist/clientreport.js");
fake.signIn();
const realFetch = globalThis.fetch;
afterEach(() => (globalThis.fetch = realFetch));

const audit = async (html) => {
  globalThis.fetch = async () => new Response(html, { headers: { "content-type": "text/html" } });
  return auditPage("https://shop.test/");
};
const wix = '<html><head><meta name="generator" content="Wix.com Website Builder"/></head><body><a href="/a">a</a></body></html>';

test("a builder is recognised by its own pages, not by its widgets on someone else's site", () => {
  assert.equal(detectPlatform(wix), "Wix");
  assert.equal(detectPlatform('<meta name="generator" content="WordPress 6.9"><!-- This site is optimized with the Yoast SEO plugin -->'), "WordPress with Yoast SEO");
  assert.equal(detectPlatform('<script src="https://sdks.shopifycdn.com/buy-button/latest/buy-button.js"></script><img src="https://static.wixstatic.com/a.jpg">'), null);
  assert.equal(detectPlatform('<script src="//js.hsforms.net/forms/embed/v2.js"></script>'), null);
});

test("a site made in a builder gets menu steps instead of code, and code sites keep the snippet", async () => {
  const built = (await audit(wix)).findings.find((f) => f.id === "title:missing");
  assert.equal(built.steps.platform, "Wix");
  assert.match(built.steps.help, /^https:\/\/support\.wix\.com\//);
  assert.equal(built.fix, undefined);
  const coded = (await audit("<html><body>hi</body></html>")).findings.find((f) => f.id === "title:missing");
  assert.equal(coded.steps, undefined);
  assert.match(coded.fix, /<title>/);
  assert.equal(stepsFor("title:missing", "Drupal"), undefined, "no confirmed path: say nothing");
});

test("a Universal Analytics tag alone counts nothing any more", async () => {
  const ids = async (html) => (await audit(html)).findings.map((f) => f.id).filter((id) => id.startsWith("analytics:"));
  assert.deepEqual(await ids("<script>ga('create', 'UA-12345-1')</script>"), ["analytics:retired"]);
  assert.deepEqual(await ids("<script>ga('create', 'UA-12345-1'); gtag('config', 'G-ABCDEF123')</script>"), []);
});

test("the site audit gives steps for the builder most pages come from, and no A with a critical finding", () => {
  const site = "https://many.test/";
  const page = (i, extra) => [`${site}${i}`, { url: `${site}${i}`, finalUrl: `${site}${i}`, status: 200, contentType: "text/html", title: "t" + i, metaDescription: "d" + i, h1Count: 1,
    canonical: `${site}${i}`, indexable: true, redirectChain: [], internalLinks: [0, 1, 2, 3].map((n) => `${site}${n}`), hreflang: [], platform: "Squarespace", ...extra }];
  writeSiteJson(site, "crawl.json", Object.fromEntries([page(0), page(1, { metaDescription: null }), page(2, { platform: undefined }), page(3, { status: 404 })]));
  writeSiteJson(site, "crawl-state.json", { done: true, frontier: [] });
  const a = siteAudit(site);
  assert.equal(a.platform, "Squarespace");
  assert.equal(a.findings.find((f) => f.id === "meta:missing").steps.platform, "Squarespace");
  assert.equal(a.grade, "B");
});

test("the overview puts sites that moved first and does not call small numbers a fall", async () => {
  const numbers = { "https://steady.test/": [[400, 9000], [390, 9100]], "https://fell.test/": [[40, 3000], [90, 3300]], "https://tiny.test/": [[0, 20], [2, 60]], "https://rose.test/": [[3, 1900], [2, 300]] };
  const { window } = reportWindows({ days: 7 });
  fake.state.api = (url, body) => {
    if (!body) return { siteEntry: [...Object.keys(numbers).map((siteUrl) => ({ siteUrl, permissionLevel: "siteOwner" })), { siteUrl: "https://no.test/", permissionLevel: "siteUnverifiedUser" }] };
    const [clicks, impressions] = numbers[decodeURIComponent(url).match(/sites\/(.*)\/searchAnalytics/)[1]][body.startDate === window.startDate ? 0 : 1];
    return { rows: [{ clicks, impressions, position: 9 }] };
  };
  globalThis.fetch = async () => new Response("[]");
  let overview;
  const { register } = await import("../dist/tools/sites.js");
  register({ registerTool: (name, _, handler) => name === "account_overview" && (overview = handler) }, { gsc: (await import("../dist/gsc.js")).gscClient });
  const { sites } = JSON.parse((await overview({ days: 7 })).content[0].text);
  assert.deepEqual(sites.map((s) => [s.siteUrl.slice(8, -6), s.look]), [["fell", "down"], ["rose", "up"], ["steady", "steady"], ["tiny", "too small to judge"]]);
});
