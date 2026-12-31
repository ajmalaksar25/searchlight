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

const noNetwork = async () => new Response("", { status: 404 });
globalThis.fetch = noNetwork;
afterEach(() => {
  globalThis.fetch = noNetwork;
  fake.state.api = () => ({});
});
const days = ({ startDate, endDate }) => (Date.parse(endDate) - Date.parse(startDate)) / 86400000 + 1;
const isQuery = (url) => url.includes("searchAnalytics/query");

test("'last N days' windows hold exactly N days", async () => {
  const bodies = [];
  fake.state.api = (url, body) => {
    if (isQuery(url) && body.dataState !== "all") bodies.push(body); // "all" only asks how far Google has counted
    return url.endsWith("/sites") ? { siteEntry: [{ siteUrl: "sc-domain:a.test" }] } : {};
  };
  await call("query_search_analytics", { siteUrl: "sc-domain:a.test", days: 7 });
  await call("query_search_analytics", { siteUrl: "sc-domain:a.test" });
  await call("find_opportunities", { siteUrl: "sc-domain:a.test", days: 90 });
  await call("account_overview");
  assert.deepEqual(bodies.map(days), [7, 28, 90, 28, 28]); // the overview also reads the period before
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

test("ga_report counts only visits that AI assistants sent", async () => {
  let asked;
  fake.state.api = (_url, body) => ((asked = body), { rows: [], totals: [] });
  await call("ga_report", { propertyId: "1", preset: "ai_assistants" });
  const { fieldName, stringFilter } = asked.dimensionFilter.filter;
  assert.equal(fieldName, "sessionSource");
  const matches = (source) => new RegExp(stringFilter.value).test(source);
  for (const s of ["chatgpt.com", "perplexity.ai", "claude.ai", "gemini.google.com", "copilot.microsoft.com"]) assert.ok(matches(s), s);
  for (const s of ["google", "bing", "(direct)", "claudette.fr", "mail.google.com"]) assert.ok(!matches(s), s);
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
  const { snapshot: before } = await captureSnapshot(site);
  fake.state.api = () => {
    throw new Error("backend error");
  };
  const d = await diagnoseSite(site);
  assert.equal(d.metrics.clicks28d, null);
  assert.ok(!d.triage.looksScaryButFine.some((f) => f.id === "traffic:low"));
  const diff = diffSnapshots(before, (await captureSnapshot(site)).snapshot);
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

const signInHost = (site, clicks) => {
  const old = "2020-01-01T00:00:00Z";
  const page = (url, extra) => [url, { url, status: 200, finalUrl: url, redirectChain: [], internalLinks: [], ...extra }];
  globalThis.fetch = async () => new Response("", { status: 404 });
  writeSiteJson(site, "crawl.json", Object.fromEntries([
    page("https://shop.test/", { noindex: false }),
    page("https://login.shop.test/in", { noindex: true }),
  ]));
  const seen = (url) => [url, { url, verdict: "PASS", coverageState: "Submitted and indexed", inspectedAt: old }];
  writeSiteJson(site, "coverage.json", Object.fromEntries([seen("https://shop.test/"), seen("https://login.shop.test/in")]));
  const totals = [];
  fake.state.api = (url, body) => {
    if (!isQuery(url)) return {};
    if (body.dimensions?.[0] === "page")
      return { rows: [{ keys: ["https://login.shop.test/in"], clicks, impressions: 900 }] };
    totals.push(JSON.stringify(body.dimensionFilterGroups ?? null));
    return { rows: [{ keys: ["q"], clicks: 1, impressions: 50 }] };
  };
  return totals;
};

test("diagnose_site keeps a sign-in subdomain nobody clicks out of the counts and the traffic", async () => {
  const totals = signInHost("sc-domain:shop.test", 0);
  const d = await diagnoseSite("sc-domain:shop.test");
  const all = Object.values(d.triage).flat();
  assert.equal(all.find((f) => f.id === "coverage:Submitted and indexed").count, 1);
  assert.match(all.find((f) => f.id === "host:left-out:login.shop.test").title, /900 impressions/);
  assert.ok(!all.some((f) => f.id === "reconcile:indexed-broken"));
  assert.ok(totals.length > 0 && totals.every((f) => f.includes("notContains") && f.includes("://login.shop.test/")));
});

test("diagnose_site still reports a noindex subdomain that people do click", async () => {
  signInHost("sc-domain:shop.test", 3);
  const all = Object.values((await diagnoseSite("sc-domain:shop.test")).triage).flat();
  assert.equal(all.find((f) => f.id === "coverage:Submitted and indexed").count, 2);
  assert.ok(all.some((f) => f.id === "reconcile:indexed-broken"));
  assert.ok(!all.some((f) => f.id.startsWith("host:left-out")));
});

test("refresh_coverage inspects old answers again, also for pages that left the sitemap", async () => {
  const site = "sc-domain:aged.test";
  const at = (daysOld) => new Date(Date.now() - daysOld * 86400000).toISOString();
  const url = (name) => `https://aged.test/${name}`;
  const reset = () => {
    writeSiteJson(site, "meta.json", { lastCandidateRefresh: at(0), candidatesComplete: true });
    writeSiteJson(site, "candidates.json", [url("new"), url("fresh")]);
    writeSiteJson(site, "coverage.json", Object.fromEntries(
      [["fresh", 2], ["gone", 45]].map(([n, d]) => [url(n), { url: url(n), verdict: "PASS", coverageState: "x", inspectedAt: at(d) }])
    ));
  };
  const inspected = [];
  fake.state.api = (_url, body) => {
    if (body?.inspectionUrl) inspected.push(body.inspectionUrl);
    return { inspectionResult: { indexStatusResult: { verdict: "NEUTRAL", coverageState: "Page with redirect" } } };
  };
  reset();
  await call("refresh_coverage", { siteUrl: site });
  assert.deepEqual(inspected.splice(0).sort(), [url("gone"), url("new")]);
  reset();
  await call("refresh_coverage", { siteUrl: site, maxAgeDays: 0 });
  assert.deepEqual(inspected.splice(0).sort(), [url("fresh"), url("gone"), url("new")]);
  await call("refresh_coverage", { siteUrl: site, maxAgeDays: 0 });
  assert.deepEqual(inspected, []);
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

test("ai_visibility asks for the AI scope, next to search as a whole, and never before Google has data", async () => {
  const site = "sc-domain:ai.test";
  const bodies = [];
  fake.state.api = (_url, body) => {
    bodies.push(body);
    const ai = body.scope === "generativeAi";
    if (body.dimensions?.[0] === "page")
      return { rows: (ai ? ["/a"] : ["/a", "/b"]).map((p) => ({ keys: [`https://ai.test${p}`], clicks: 1, impressions: ai ? 20 : 200, position: ai ? undefined : 4 })) };
    if (body.dimensions?.[0] === "country") return { rows: [{ keys: ["ind"], clicks: 1, impressions: 20 }] };
    return { rows: [{ clicks: ai ? 2 : 10, impressions: ai ? 40 : 400 }] };
  };
  const r = await call("ai_visibility", { siteUrl: site, days: 480 });
  assert.equal(r.window.startDate, "2026-05-18");
  assert.equal(r.previousAi, null, "there is no earlier period to compare with");
  assert.ok(bodies.every((b) => b.startDate >= "2026-05-18"));
  assert.ok(bodies.every((b) => b.scope !== "generativeAi" || !b.dimensions?.includes("query")));
  assert.deepEqual(r.ai, { clicks: 2, impressions: 40, ctr: 0.05 });
  assert.equal(r.aiShareOfImpressions, 0.1);
  assert.deepEqual(r.pages[0], { page: "https://ai.test/a", clicks: 1, impressions: 20, ctr: 0.05, overall: { clicks: 1, impressions: 200, ctr: 0.005 } });
  assert.deepEqual(r.seenInSearchButNotInAi.map((p) => p.page), ["https://ai.test/b"]);
});

test("query_search_analytics passes the AI scope on, and hourly data when grouping by hour", async () => {
  const bodies = [];
  fake.state.api = (_url, body) => void bodies.push(body);
  await call("query_search_analytics", { siteUrl: "sc-domain:a.test", scope: "generativeAi", type: "discover" });
  await call("query_search_analytics", { siteUrl: "sc-domain:a.test", dimensions: ["hour"], days: 2 });
  assert.equal(bodies[0].scope, "generativeAi");
  assert.equal(bodies[1].dataState, "hourly_all");
  assert.ok(!("scope" in bodies[1]));
});

test("a Google update during the compared days is named, and google_updates measures it", async () => {
  const day = (n) => daysAgo(n);
  // The first call of a run is remembered for hours, so this is the only test with a feed.
  const update = (name, released, ended) => ({
    service_name: "Ranking", external_desc: name, end: `${day(ended)}T09:00:00+00:00`, uri: "incidents/x",
    updates: [{ when: `${day(released)}T09:00:00+00:00`, text: `Released the ${name}, which applies globally.` }],
  });
  globalThis.fetch = async () => Response.json([update("Test core update", 30, 20), update("Earlier update", 60, 40)]);
  fake.state.api = (_url, body) =>
    body.dimensions?.[0] === "date"
      ? { rows: Array.from({ length: 60 }, (_, i) => ({ keys: [day(i + 2)], clicks: i + 2 > 30 ? 10 : 4, impressions: 100 })) }
      : { rows: [{ keys: ["q"], clicks: 1, impressions: 10 }] };
  const compared = await call("compare_periods", { siteUrl: "sc-domain:a.test", days: 28 });
  assert.equal(compared.rankingUpdates[0].name, "Test core update");
  assert.match(compared.caution, /don't credit or blame/);
  const { effect } = (await call("google_updates", { siteUrl: "sc-domain:a.test" })).updates[0];
  assert.deepEqual([effect.before.clicksPerDay, effect.after.clicksPerDay, effect.daysAfter], [10, 4, 14]);
  assert.deepEqual(effect.overlaps, ["Earlier update"], "the fortnight before isn't a normal one if another update ran in it");
  assert.equal((await call("compare_periods", { siteUrl: "sc-domain:a.test", days: 5 })).caution, undefined);
});

test("diagnose_site separates search traffic from AI traffic, and flags robots.txt that shuts Google out", async () => {
  globalThis.fetch = async (url) =>
    String(url).endsWith("/robots.txt") ? new Response("User-agent: *\nDisallow: /") : new Response("", { status: 404 });
  fake.state.api = (url, body) => (isQuery(url) ? { rows: [{ keys: ["q"], clicks: body.scope ? 3 : 9, impressions: body.scope ? 30 : 90 }] } : {});
  const d = await diagnoseSite("sc-domain:shut.test");
  assert.deepEqual([d.metrics.clicks28d, d.metrics.aiClicks28d, d.metrics.aiImpressions28d], [9, 3, 30]);
  assert.ok(d.triage.fixNow.some((f) => f.id === "robots:google-blocked"));
  assert.ok(d.triage.worthImproving.some((f) => f.id === "ai:blocked-crawlers"));
  assert.ok(!Object.values(d.triage).flat().some((f) => f.id === "ai:llms-txt"), "Google ignores llms.txt");
});

test("only the assistants themselves count as assistants", async () => {
  const { AI_ASSISTANTS } = await import("../dist/ga.js");
  const matches = (s) => new RegExp(AI_ASSISTANTS).test(s);
  for (const s of ["chatgpt.com", "www.perplexity.ai", "claude.ai", "perplexity"]) assert.ok(matches(s), s);
  for (const s of ["grokking.example", "mychatgptblog.example", "github-copilot-newsletter", "claude.ai.example"]) assert.ok(!matches(s), s);
});

test("a hidden subdomain that had visitors in a compared period stays in the numbers", async () => {
  const { siteTrafficScope } = await import("../dist/traffic.js");
  const page = (url, noindex) => ({ url, status: 200, noindex });
  const evidence = { crawled: [page("https://moved.test/", false), page("https://shop.moved.test/", true)], sitemapPages: new Set() };
  const month = (m, end) => ({ startDate: `2026-${m}-01`, endDate: `2026-${m}-${end}` });
  const october = { clicks: 200 };
  fake.state.api = (url, body) => (body.startDate === "2026-10-01" ? { rows: [{ keys: ["https://shop.moved.test/x"], impressions: 900, ...october }] } : {});
  const scope = () => siteTrafficScope("sc-domain:moved.test", month("11", 30), month("10", 31), evidence);
  assert.deepEqual((await scope()).hostsLeftOut, []);
  october.clicks = 0;
  assert.deepEqual((await scope()).hostsLeftOut.map((h) => h.host), ["shop.moved.test"]);
});

test("robots.txt that is refused is harmless, one that is overloaded is urgent", async () => {
  const check = async (status) => {
    globalThis.fetch = async (url) => new Response("", { status: String(url).endsWith("/robots.txt") ? status : 200 });
    return (await diagnoseSite(`https://r${status}.test/`)).triage;
  };
  assert.ok(!(await check(403)).fixNow.some((f) => f.id.startsWith("robots:")));
  for (const status of [429, 503]) assert.ok((await check(status)).fixNow.some((f) => f.id.startsWith("robots:")), String(status));
});

test("robots.txt is read where the site really lives", async () => {
  globalThis.fetch = async (url) => {
    const { host, pathname } = new URL(url);
    if (host === "lives.test") return new Response("", { status: 301, headers: { location: `https://www.lives.test${pathname}` } });
    return new Response(pathname === "/robots.txt" ? "User-agent: Googlebot\nDisallow: /" : "<html></html>");
  };
  assert.ok((await diagnoseSite("sc-domain:lives.test")).triage.fixNow.some((f) => f.id.startsWith("robots:")));
});

test("the overview has nothing to say about a site that is new", async () => {
  fake.state.api = (url, body) => {
    if (!body) return { siteEntry: [{ siteUrl: "https://fresh.test/", permissionLevel: "siteOwner" }] };
    return isQuery(url) && body.endDate === daysAgo(2) ? { rows: [{ clicks: 100, impressions: 1500 }] } : {};
  };
  const [row] = (await call("account_overview", { days: 7 })).sites;
  assert.equal(row.look, "nothing earlier to compare with");
  assert.equal(row.clicks.before, null);
});

test("an agency's many Analytics properties are looked up together", async () => {
  const { listProperties } = await import("../dist/ga.js");
  let open = 0, most = 0;
  fake.state.api = async (url) => {
    if (url.includes("accountSummaries")) return { accountSummaries: [{ propertySummaries: Array.from({ length: 45 }, (_, i) => ({ property: `properties/${i + 1}` })) }] };
    most = Math.max(most, ++open);
    await new Promise((r) => setTimeout(r, 5));
    open--;
    return { dataStreams: [{ webStreamData: { defaultUri: `https://p${url.match(/properties\/(\d+)/)[1]}.test` } }] };
  };
  const all = await listProperties();
  assert.ok(all.every((p) => p.urls[0] === `https://p${p.propertyId}.test`));
  assert.equal(most, 10);
});
