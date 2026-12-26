import { test, mock, afterEach } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import fake from "../test-support/fake-google.cjs";

const { buildServer } = await import("../dist/server.js");
const { daysAgo } = await import("../dist/gsc.js");
const { diagnoseSite } = await import("../dist/diagnose.js");
const { diffSnapshots, captureSnapshot } = await import("../dist/snapshot.js");
const { writeSiteJson } = await import("../dist/cache.js");

fake.signIn();
const client = new Client({ name: "t", version: "0" });
const [a, b] = InMemoryTransport.createLinkedPair();
await Promise.all([buildServer().connect(a), client.connect(b)]);
async function call(name, args = {}) {
  const r = await client.callTool({ name, arguments: args });
  const text = r.content[0].text;
  return r.isError ? { error: text } : JSON.parse(text);
}

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  fake.state.api = () => ({});
});
const days = ({ startDate, endDate }) => (Date.parse(endDate) - Date.parse(startDate)) / 86400000 + 1;
const isQuery = (url) => url.includes("searchAnalytics/query");

test("'last N days' windows hold exactly N days", async () => {
  const bodies = [];
  fake.state.api = (url, body) => {
    if (isQuery(url)) bodies.push(body);
    return url.endsWith("/sites") ? { siteEntry: [{ siteUrl: "sc-domain:a.test" }] } : {};
  };
  await call("query_search_analytics", { siteUrl: "sc-domain:a.test", days: 7 });
  await call("query_search_analytics", { siteUrl: "sc-domain:a.test" });
  await call("find_opportunities", { siteUrl: "sc-domain:a.test", days: 90 });
  await call("account_overview");
  assert.deepEqual(bodies.map(days), [7, 28, 90, 28]);
});

test("daysAgo counts in Pacific time, the zone Search Console dates use", () => {
  mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-03-10T03:00:00Z") }); // still 9 March in California
  try {
    assert.equal(daysAgo(2), "2026-03-07");
  } finally {
    mock.timers.reset();
  }
});

test("compare_periods totals come from site-wide queries, not the visible rows", async () => {
  fake.state.api = (_url, body) =>
    body.dimensions?.length
      ? { rows: [{ keys: ["q"], clicks: 3, impressions: 10 }] }
      : { rows: [{ clicks: 100, impressions: 900 }] }; // includes queries Google hides
  const r = await call("compare_periods", { siteUrl: "sc-domain:a.test" });
  assert.deepEqual(r.totals.clicks, { current: 100, previous: 100 });
  assert.deepEqual(r.totals.impressions, { current: 900, previous: 900 });
});

test("rows past the first 25,000 are read", async () => {
  fake.state.api = (_url, body) => {
    const left = Math.max(0, 25001 - body.startRow);
    return {
      rows: Array.from({ length: Math.min(left, body.rowLimit) }, (_, i) => {
        const n = body.startRow + i;
        return { keys: [`q${n}`], clicks: 0, impressions: n === 25000 ? 5000 : 1, ctr: 0, position: 8 };
      }),
    };
  };
  const r = await call("find_opportunities", { siteUrl: "sc-domain:a.test" });
  assert.equal(r.opportunities[0]?.query, "q25000");
});

test("ga_report asks for N days in the property's own time zone", async () => {
  const ranges = [];
  fake.state.api = (_url, body) => void ranges.push(body.dateRanges[0]);
  await call("ga_report", { propertyId: "1", preset: "traffic", days: 7 });
  await call("ga_report", { propertyId: "1", preset: "traffic", days: 1 });
  assert.deepEqual(ranges, [
    { startDate: "6daysAgo", endDate: "today" },
    { startDate: "today", endDate: "today" },
  ]);
});

test("a failed traffic read is not reported as zero clicks", async () => {
  globalThis.fetch = async () => new Response("", { status: 404 });
  const site = "sc-domain:down.test";
  fake.state.api = (url) => (isQuery(url) ? { rows: [{ clicks: 500, impressions: 9000, keys: ["q"] }] } : {});
  const before = await captureSnapshot(site);
  fake.state.api = () => {
    throw new Error("backend error");
  };
  const d = await diagnoseSite(site);
  assert.equal(d.metrics.clicks28d, null);
  assert.ok(!d.triage.looksScaryButFine.some((f) => f.id === "traffic:low"));
  const diff = diffSnapshots(before, await captureSnapshot(site));
  assert.equal(diff.metrics.clicks28d.change, null);
  assert.doesNotMatch(diff.headline, /clicks/);
});

test("diagnose_site finds the sitemap named in robots.txt and checks the pages behind an index", async () => {
  const pages = {
    "https://wp.test/robots.txt": "User-agent: *\nDisallow: /secret\nSitemap: https://wp.test/sitemap_index.xml",
    "https://wp.test/sitemap_index.xml": "<sitemapindex><sitemap><loc>https://wp.test/posts.xml</loc></sitemap></sitemapindex>",
    "https://wp.test/posts.xml": "<urlset><url><loc>https://wp.test/secret/a</loc></url></urlset>",
  };
  globalThis.fetch = async (url) => new Response(pages[url] ?? "", { status: pages[url] ? 200 : 404 });
  writeSiteJson("https://wp.test/", "crawl.json", {
    "https://wp.test/": { url: "https://wp.test/", status: 200, finalUrl: "https://wp.test/", redirectChain: [], internalLinks: [] },
  });
  const found = (await diagnoseSite("https://wp.test/")).triage.fixNow.map((f) => f.id);
  assert.deepEqual(found, ["reconcile:sitemap-robots"]);
});

test("refresh_coverage reports a property it cannot read instead of 'up to date'", async () => {
  fake.state.api = () => {
    throw new Error("User does not have sufficient permission for site");
  };
  assert.match((await call("refresh_coverage", { siteUrl: "sc-domain:notmine.test" })).error ?? "", /sufficient permission/);
});

test("coverage_report counts known URLs that were never inspected", async () => {
  const site = "sc-domain:moved.test";
  writeSiteJson(site, "candidates.json", ["https://moved.test/new"]);
  writeSiteJson(site, "coverage.json", { "https://moved.test/old": { url: "https://moved.test/old", verdict: "PASS", coverageState: "x" } });
  assert.equal((await call("coverage_report", { siteUrl: site })).coverage.pending, 1);
});

test("setup_status matches GA4 with or without www, and an unverified site is not verified", async () => {
  fake.state.api = (url) => {
    if (url.endsWith("/sites")) return { siteEntry: [{ siteUrl: "https://www.shop.test/", permissionLevel: "siteUnverifiedUser" }] };
    if (url.includes("accountSummaries")) return { accountSummaries: [{ propertySummaries: [{ property: "properties/9" }] }] };
    if (url.includes("dataStreams")) return { dataStreams: [{ webStreamData: { defaultUri: "https://shop.test" } }] };
  };
  const r = await call("setup_status", { siteUrl: "https://www.shop.test/" });
  assert.equal(r.ga4?.propertyId, "9");
  assert.equal(r.gscVerified, false);
});

test("an expired sign-in tells the user to sign in again", async () => {
  fake.state.api = () => {
    throw new Error("invalid_grant");
  };
  assert.match((await call("list_sites")).error, /auth_login/);
});
