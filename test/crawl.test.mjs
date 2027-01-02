import dns from "node:dns/promises";
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import "../test-support/fake-google.cjs";

const { crawlSite, loadCrawl, parseRobots } = await import("../dist/crawl.js");
const { siteAudit, siteAuditRule, siteAuditCompare } = await import("../dist/siteaudit.js");
const { siteAuditReport } = await import("../dist/report.js");
const { analyzeHtml, auditPage } = await import("../dist/audit.js");
const { extractLocs, robotsBlocks, robotsMatchLen } = await import("../dist/util/web.js");
const { writeSiteJson } = await import("../dist/cache.js");

const realFetch = globalThis.fetch;
const realTimeout = AbortSignal.timeout;
const servers = [];
afterEach(() => {
  globalThis.fetch = realFetch;
  AbortSignal.timeout = realTimeout;
  for (const s of servers.splice(0)) {
    s.closeAllConnections();
    s.close();
  }
});

/** Local site: path -> html string, or (req, res) handler. Returns its base URL. */
async function site(pages) {
  const server = http.createServer((req, res) => {
    const page = pages[req.url];
    if (typeof page === "function") return page(req, res);
    res.writeHead(page === undefined ? 404 : 200, { "content-type": "text/html" });
    res.end(page ?? "missing");
  });
  server.keepAliveTimeout = 60_000; // parsing a huge page can outlast the default of 5 s
  servers.push(server);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${server.address().port}/`;
}

/** Replace fetch with url -> { status, body, headers }; unknown hosts fail like DNS does. */
/** No test asks real name servers: every name leads to a public address, unless a test says otherwise. */
dns.lookup = async () => [{ address: "93.184.215.14", family: 4 }];
let nameServers = "ENOTFOUND";
dns.Resolver.prototype.resolve4 = async () => { throw Object.assign(new Error("dns"), { code: nameServers }); };

function fakeWeb(pages) {
  const requested = [];
  globalThis.fetch = async (url) => {
    requested.push(String(url));
    const hosts = Object.keys(pages).map((u) => new URL(u).host);
    if (!hosts.includes(new URL(url).host)) throw new TypeError("fetch failed");
    const p = pages[url] ?? { status: 404 };
    return new Response(p.body ?? "", { status: p.status ?? 200, headers: { "content-type": "text/html", ...p.headers } });
  };
  return requested;
}
const ids = (audit) => audit.findings.map((f) => f.id);

test("a page whose JSON-LD is `null` does not abort the crawl", async () => {
  const url = await site({ "/": '<script type="application/ld+json">null</script><a href="/b">b</a>', "/b": "b" });
  const p = await crawlSite(url);
  assert.equal(p.totalCrawled, 2);
});

test("a page that never finishes is recorded as an error and the crawl completes", { timeout: 20000 }, async () => {
  AbortSignal.timeout = () => realTimeout.call(AbortSignal, 300);
  const url = await site({
    "/": '<a href="/slow">s</a>',
    "/slow": (_req, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      res.write("<p>");
    },
  });
  const p = await crawlSite(url);
  assert.equal(p.done, true);
  assert.equal(loadCrawl(url)[url + "slow"].status, 0);
});

test("a linked PDF is not reported as a page without a canonical", async () => {
  const url = await site({
    "/": '<link rel="canonical" href="/"><title>Home</title><a href="/a.pdf">pdf</a>',
    "/a.pdf": (_req, res) => res.writeHead(200, { "content-type": "application/pdf" }).end("%PDF"),
  });
  await crawlSite(url);
  assert.ok(!ids(siteAudit(url)).includes("canonical:missing"));
});

test("a sitemap that lists the bare host does not create a duplicate homepage", async () => {
  const pages = { "/": "<title>Home</title>" };
  const url = await site(pages);
  pages["/sitemap.xml"] = `<urlset><url><loc>${url.slice(0, -1)}</loc></url></urlset>`;
  assert.equal((await crawlSite(url)).totalCrawled, 1);
  assert.ok(!ids(siteAudit(url)).includes("dup:url-variants"));
});

test("a page whose only internal link is its own is still an orphan", async () => {
  const pages = { "/": "home", "/lonely": '<a href="/lonely">permalink</a>' };
  const url = await site(pages);
  pages["/sitemap.xml"] = `<urlset><url><loc>${url}lonely</loc></url></urlset>`;
  await crawlSite(url);
  assert.deepEqual(siteAudit(url).graph.orphanSample, [url + "lonely"]);
});

test("a redirect that leaves the site is recorded but the other host is not requested", async () => {
  let hits = 0;
  const other = await site({ "/internal": (_req, res) => { hits++; res.end("secret"); } });
  const url = await site({
    "/": '<a href="/out">out</a>',
    "/out": (_req, res) => res.writeHead(302, { location: other + "internal" }).end(),
  });
  await crawlSite(url);
  assert.equal(hits, 0);
  assert.equal(loadCrawl(url)[url + "out"].finalUrl, other + "internal");
});

test("a www/apex redirect loop is still detected on a URL-prefix property", async () => {
  fakeWeb({
    "https://loop.test/": { status: 301, headers: { location: "https://www.loop.test/" } },
    "https://www.loop.test/": { status: 301, headers: { location: "https://loop.test/" } },
  });
  await crawlSite("https://loop.test/");
  assert.ok(ids(siteAudit("https://loop.test/")).includes("redirect:loop"));
});

test("robots.txt of a subdomain reached by a link is obeyed", async () => {
  const requested = fakeWeb({
    "https://sub.test/": { body: '<a href="https://blog.sub.test/private/x">x</a>' },
    "https://www.sub.test/": {},
    "https://blog.sub.test/robots.txt": { body: "User-agent: *\nDisallow: /private/" },
    "https://blog.sub.test/private/x": { body: "x" },
  });
  const p = await crawlSite("sc-domain:sub.test");
  assert.equal(p.skippedByRobots, 1);
  assert.ok(!requested.includes("https://blog.sub.test/private/x"));
});

test("a domain property without a www host gets no fetch error for it", async () => {
  fakeWeb({ "https://nowww.test/": { body: "home" } });
  assert.equal((await crawlSite("sc-domain:nowww.test")).errors, 0);
});

test("reaching the page limit ends the crawl instead of asking to run it again", async () => {
  const url = "https://big.test/";
  const cache = {};
  for (let i = 0; i < 5000; i++) cache[`${url}${i}`] = { url: `${url}${i}`, status: 200, redirectChain: [] };
  writeSiteJson(url, "crawl.json", cache);
  writeSiteJson(url, "crawl-state.json", { seededAt: "x", done: false, robots: {}, origins: [], frontier: [{ url: url + "more", depth: 1 }] });
  const p = await crawlSite(url);
  assert.equal(p.done, true);
  assert.doesNotMatch(p.note, /run crawl_site again/);
});

test("parseRobots applies rules shared by `*` and a named crawler", () => {
  const r = parseRobots("User-agent: *\nUser-agent: Googlebot\nDisallow: /private\nSitemap: https://x.com/s.xml # main");
  assert.deepEqual(r, { disallow: ["/private"], allow: [], sitemaps: ["https://x.com/s.xml"] });
});

test("robots rules: `$` anchors the last match, and wildcards count towards rule length", () => {
  assert.ok(robotsMatchLen("/a.pdf/b.pdf", "/*.pdf$") >= 0);
  assert.ok(robotsMatchLen("/a/b/", "/*/$") >= 0);
  assert.equal(robotsMatchLen("/ab", "/a$"), -1);
  // Google's own example: /page.htm with "allow: /page" and "disallow: /*.htm" is blocked.
  assert.equal(robotsBlocks("/page.htm", ["/*.htm"], ["/page"]), true);
});

test("robots rules: the same path in another spelling, and a crawler's name with a version", async () => {
  for (const [rule, path] of [["/café", "/caf%C3%A9"], ["/caf%c3%a9", "/caf%C3%A9"], ["/a%7Eb", "/a~b"], ["/a b", "/a%20b"]]) assert.equal(robotsBlocks(path, [rule]), true, rule);
  assert.equal(robotsBlocks("/a/b", ["/a%2Fb"]), false, "an encoded slash is not a slash");
  const { blockedCrawlers } = await import("../dist/aicrawlers.js");
  for (const name of ["Googlebot*", "Googlebot/1.2"]) assert.equal(blockedCrawlers(`User-agent: *\nDisallow: /\n\nUser-agent: ${name}\nAllow: /`).googleBlocked, false, name);
  assert.equal(blockedCrawlers("User-agent: *\nAllow: /\n\nUser-agent: Googlebot-News\nDisallow: /").googleBlocked, false);
});

test("links resolve against <base href>", () => {
  const sig = analyzeHtml('<base href="/"><a href="about">a</a>', { url: "https://x.com/blog/post" });
  assert.deepEqual(sig.links, ["https://x.com/about"]);
});

test("noindex is read from `none`, uppercase names and the googlebot tag", () => {
  const noindex = (html, xRobotsTag) => analyzeHtml(html, { url: "https://x.com/", xRobotsTag }).noindex;
  assert.equal(noindex('<meta name="robots" content="none">'), true);
  assert.equal(noindex('<meta name="ROBOTS" content="NOINDEX">'), true);
  assert.equal(noindex('<meta name="robots" content="index"><meta name="googlebot" content="noindex">'), true);
  assert.equal(noindex("", "none"), true);
  assert.equal(noindex('<meta name="robots" content="index, max-image-preview:none">'), false);
});

test("extractLocs reads CDATA-wrapped URLs", () => {
  assert.deepEqual(extractLocs("<loc><![CDATA[https://x.com/a]]></loc><loc> https://x.com/b </loc>"), ["https://x.com/a", "https://x.com/b"]);
});

test("one rule lists every affected URL with what is needed to fix it", async () => {
  const url = await site({
    "/": '<a href="/gone">g</a><a href="/a">a</a><a href="/old">o</a><a href="/blog">blog</a>',
    "/a": '<title>Same</title><a href="/gone">g</a><a href="/blog/">slash</a>',
    "/b": "<title>Same</title>",
    "/old": (_req, res) => res.writeHead(301, { location: "/gone2" }).end(),
    "/blog/": (_req, res) => res.writeHead(302, { location: "/blog" }).end(),
    "/blog": '<a href="/b">b</a>',
  });
  await crawlSite(url);
  const broken = siteAuditRule(url, "status:4xx");
  assert.equal(broken.total, 2);
  const byUrl = Object.fromEntries(broken.pages.map((p) => [p.url, p]));
  assert.equal(byUrl[url + "gone"].status, 404);
  assert.deepEqual(byUrl[url + "gone"].linkedFrom.sort(), [url, url + "a"]);
  // reached only through a redirect: the linking page and the old address are both named
  assert.deepEqual(byUrl[url + "gone2"].redirectedFrom, [url + "old"]);
  assert.deepEqual(byUrl[url + "gone2"].linkedFrom, [url]);
  // links to the page a slash variant redirects to are not links to the variant
  assert.deepEqual(siteAuditRule(url, "redirect:temporary").pages[0].linkedFrom, [url + "a"]);
  assert.deepEqual(siteAuditRule(url, "dup:titles").pages.map((p) => p.title), ["Same", "Same"]);
});

test("a long rule list is paged by offset and states the total", () => {
  const url = "https://long.test/";
  const rec = (path, extra) => [url + path, { url: url + path, finalUrl: url + path, status: 200, contentType: "text/html", redirectChain: [], internalLinks: [], hreflang: [], schemaInvalid: 0, ...extra }];
  const links = Array.from({ length: 120 }, (_, i) => url + i);
  writeSiteJson(url, "crawl.json", Object.fromEntries([rec("", { internalLinks: links }), ...links.map((_, i) => rec(String(i), { status: 404 }))]));
  const seen = [];
  for (let offset = 0; offset !== undefined; ) {
    const r = siteAuditRule(url, "status:4xx", offset);
    assert.equal(r.total, 120);
    seen.push(...r.pages.map((p) => p.url));
    offset = r.nextOffset;
  }
  assert.deepEqual(seen, links);
});

test("a rule with nothing to report says so, and an unknown rule lists the valid ones", async () => {
  const url = await site({ "/": "home" });
  await crawlSite(url);
  assert.equal(siteAuditRule(url, "status:5xx").total, 0);
  assert.throws(() => siteAuditRule(url, "nope"), /status:4xx.*links:orphan/);
});

test("on-page rules come from the crawled pages and skip pages that are not indexable", async () => {
  const page = (head, body = "<h1>h</h1>") => `<head>${head}</head><body>${body}</body>`;
  const good = (t, d) => `<title>${t}</title><meta name="description" content="${d}">`;
  const long = "A title that goes on and on until it is well past sixty characters long";
  const paths = ["bare", "long", "d1", "d2", "noindex", "copy", "moved"];
  const url = await site({
    "/": page(good("Home", "home"), "<h1>h</h1>" + paths.map((p) => `<a href="/${p}">x</a>`).join("")),
    "/bare": page("", '<img src="/a.png"><img src="/deco.png" alt=""><img src="/b.png" alt="B">'),
    "/long": page(good(long, "long"), "<h1>a</h1><h1>b</h1>"),
    "/d1": page(good("One", "same")),
    "/d2": page(good("Two", "Same")),
    "/noindex": page('<meta name="robots" content="noindex">', '<img src="/x.png">'),
    "/copy": page('<link rel="canonical" href="/d1">', '<img src="/x.png">'),
    "/moved": (_req, res) => res.writeHead(301, { location: "/d1" }).end(),
  });
  let requests = 0;
  globalThis.fetch = (...args) => (requests++, realFetch(...args));
  await crawlSite(url);
  const crawled = requests;

  const affected = (rule) => siteAuditRule(url, rule).pages.map((p) => p.url.slice(url.length)).sort();
  assert.deepEqual(affected("title:missing"), ["bare"]);
  assert.deepEqual(affected("title:long"), ["long"]);
  assert.deepEqual(affected("meta:missing"), ["bare"]);
  assert.deepEqual(affected("meta:duplicate"), ["d1", "d2"]);
  assert.deepEqual(affected("h1:missing"), ["bare"]);
  assert.deepEqual(affected("h1:multiple"), ["long"]);
  assert.deepEqual(affected("img:alt"), ["bare"]);
  assert.deepEqual(affected("dup:titles"), []);
  assert.deepEqual(siteAuditRule(url, "img:alt").pages[0].images, ["/a.png"]);
  assert.equal(siteAuditRule(url, "title:long").pages[0].title, long);
  assert.equal(siteAuditRule(url, "meta:duplicate").pages[0].metaDescription.toLowerCase(), "same");
  assert.match(siteAuditReport(url).markdown, /no meta description/);
  assert.equal(requests, crawled, "auditing makes no requests");
});

test("a site that arrives without its text gets no grade and no missing headings", async () => {
  const shell = '<title>App</title><div id="root"></div><script src="/a.js"></script>';
  const links = '<h1>h</h1><p>' + "word ".repeat(30) + '</p><a href="/a">a</a><a href="/b">b</a>';
  const url = await site({ "/": links, "/a": shell, "/b": shell });
  await crawlSite(url);
  const { audit } = siteAuditReport(url);
  assert.equal(audit.grade, null);
  assert.match(audit.headline, /most pages came without their text/);
  assert.equal(siteAuditRule(url, "content:script-only").total, 2);
  assert.ok(!audit.findings.some((f) => f.id === "h1:missing"));
});

test("a canonical that only names another host does not hide a page's problems", async () => {
  const url = await site({ "/": '<link rel="canonical" href="https://elsewhere.test/">' });
  await crawlSite(url);
  assert.equal(siteAuditRule(url, "title:missing").total, 1);
});

test("a crawl saved before these rules existed is not reported as missing everything", () => {
  const url = "https://old.test/";
  writeSiteJson(url, "crawl.json", { [url]: { url, finalUrl: url, status: 200, contentType: "text/html", title: "Old", redirectChain: [], internalLinks: [], hreflang: [], schemaInvalid: 0 } });
  assert.deepEqual(ids(siteAudit(url)).filter((id) => /^(meta|h1|img):/.test(id)), []);
});

test("comparing two crawls gives fixed, new and still-open pages per rule", async () => {
  const pages = { "/": '<a href="/a">a</a><a href="/gone">g</a><a href="/still">s</a>', "/a": "<title>A</title>" };
  const url = await site(pages);
  await crawlSite(url);
  assert.match(siteAuditCompare(url).note, /reset: true/);

  pages["/gone"] = "back";
  pages["/a"] = '<title>A</title><a href="/broke">b</a>';
  await crawlSite(url, { reset: true });
  const all = siteAuditCompare(url);
  assert.deepEqual(all.rules.find((r) => r.rule === "status:4xx"), { rule: "status:4xx", fixed: 1, new: 1, stillOpen: 1 });
  const rows = siteAuditCompare(url, "status:4xx").pages.map((p) => [p.change, p.url.slice(url.length), p.status, p.linkedFrom.length]);
  assert.deepEqual(rows.sort(), [["fixed", "gone", undefined, 1], ["new", "broke", 404, 1], ["stillOpen", "still", 404, 1]]);
});

test("a half-done new crawl neither calls unvisited pages fixed nor replaces the finished one", async () => {
  const url = await site({ "/": '<a href="/gone">g</a>' });
  await crawlSite(url);
  await crawlSite(url, { reset: true, maxPages: 1 });
  await crawlSite(url, { reset: true, maxPages: 1 });
  const cmp = siteAuditCompare(url);
  assert.deepEqual(cmp.rules.find((r) => r.rule === "status:4xx"), { rule: "status:4xx", fixed: 0, new: 0, stillOpen: 0, notRecrawled: 1 });
  assert.match(cmp.note, /not finished/);
  await crawlSite(url);
  assert.equal(siteAuditCompare(url, "status:4xx").pages[0].change, "stillOpen");
});

test("the most-linked list holds pages, not files such as calendar downloads", () => {
  const url = "https://files.test/";
  const rec = (path, contentType, internalLinks = []) => [url + path, {
    url: url + path, finalUrl: url + path, status: 200, contentType, title: path, redirectChain: [], internalLinks, hreflang: [], schemaInvalid: 0,
  }];
  writeSiteJson(url, "crawl.json", Object.fromEntries([
    rec("", "text/html", [url + "event.ics", url + "a"]),
    rec("a", "text/html; charset=utf-8", [url + "event.ics"]),
    rec("event.ics", "text/calendar"),
  ]));
  assert.deepEqual(siteAudit(url).graph.mostLinked.map((p) => p.url), ["https://files.test/a"]);
});

test("a page the new crawl did not open is not called fixed", async () => {
  const pages = { "/": '<title>Home</title><a href="/offer">o</a>', "/offer": "no title" };
  const url = await site(pages);
  await crawlSite(url);
  pages["/robots.txt"] = "User-agent: *\nDisallow: /offer";
  await crawlSite(url, { reset: true });
  assert.deepEqual(siteAuditCompare(url, "title:missing").pages.map((p) => p.change), ["notRecrawled"]);
});

test("many blocked links do not crowd out the pages that are allowed", async () => {
  const blocked = Array.from({ length: 5000 }, (_, i) => `<a href="/no/${i}">x</a>`).join("");
  const url = await site({ "/": `${blocked}<a href="/wanted">w</a>`, "/wanted": "w", "/robots.txt": "User-agent: *\nDisallow: /no" });
  await crawlSite(url);
  assert.ok(loadCrawl(url)[`${url}wanted`]);
});

test("every sitemap of a long index is read", async () => {
  const url = "https://many.test/";
  const maps = Array.from({ length: 60 }, (_, i) => `<sitemap><loc>${url}map${i}</loc></sitemap>`).join("");
  fakeWeb({ [url]: { body: "home" }, [`${url}last`]: { body: "last" }, [`${url}sitemap.xml`]: { body: `<sitemapindex>${maps}</sitemapindex>` },
    ...Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`${url}map${i}`, { body: `<urlset><loc>${url}${i === 59 ? "last" : ""}</loc></urlset>` }])) });
  await crawlSite(url);
  assert.ok(loadCrawl(url)[`${url}last`]);
});

test("a crawl that gets nowhere says to allow more time", async () => {
  const url = "https://slow.test/";
  globalThis.fetch = (u, { signal }) => {
    if (!String(u).endsWith("sitemap.xml")) return Promise.resolve(new Response("", { status: String(u) === url ? 200 : 404 }));
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => resolve(new Response(`<urlset><loc>${url}more</loc></urlset>`)), 400);
      signal.addEventListener("abort", () => (clearTimeout(t), reject(signal.reason)));
    });
  };
  const notes = [];
  for (let i = 0; i < 3; i++) notes.push((await crawlSite(url, { timeBudgetMs: 60 })).note);
  assert.ok(notes.some((n) => /timeBudgetSeconds/.test(n)), notes.join(" / "));
});

test("a page that drops one connection is asked again before it is called broken", async () => {
  const asked = {};
  const drops = (times) => (req, res) => {
    asked[req.url] = (asked[req.url] ?? 0) + 1;
    if (asked[req.url] <= times) return req.socket.destroy();
    res.writeHead(200, { "content-type": "text/html" }).end("ok");
  };
  const url = await site({ "/": '<a href="/once">a</a><a href="/dead">b</a>', "/once": drops(1), "/dead": drops(Infinity) });
  let p;
  for (let i = 0; i < 6 && !p?.done; i++) p = await crawlSite(url, { maxPages: 1 }); // also across separate calls
  assert.equal(p.done, true);
  assert.equal(loadCrawl(url)[`${url}once`].status, 200);
  assert.deepEqual(siteAuditRule(url, "status:error").pages.map((p) => p.url), [`${url}dead`]);
  assert.equal(asked["/once"], 2);
  assert.ok(asked["/dead"] >= 2);
});

test("a page over 2 MB is read as far as Google reads it, and reported", async () => {
  const big = "<title>Big</title>" + "<p>word</p>".repeat(200_000) + '<a href="/late">past the limit</a>';
  const url = await site({ "/": '<a href="/big">b</a>', "/big": big });
  await crawlSite(url);
  assert.equal(loadCrawl(url)[url + "big"].title, "Big");
  assert.ok(!(url + "late" in loadCrawl(url)));
  assert.deepEqual(siteAudit(url).findings.find((f) => f.id === "html:too-large").sampleUrls, [url + "big"]);
  assert.ok(ids(await auditPage(url + "big")).includes("html:too-large"));
  assert.ok(!ids(await auditPage(url)).includes("html:too-large"));
});

test("a page with endless nested tags is reported, quickly, and does not stop the crawl", { timeout: 20000 }, async () => {
  const url = await site({ "/": '<a href="/deep">d</a><a href="/ok">o</a>', "/deep": "<title>Deep</title>" + "<div>".repeat(100_000), "/ok": "<title>Fine</title>" + "<div>".repeat(400) });
  const p = await crawlSite(url);
  assert.equal(p.done, true);
  assert.equal(loadCrawl(url)[url + "ok"].title, "Fine");
  const { findings } = siteAudit(url);
  assert.deepEqual(findings.find((f) => f.id === "html:unreadable").sampleUrls, [url + "deep"]);
  assert.ok(!findings.find((f) => f.id === "title:missing")?.sampleUrls.includes(url + "deep"));
  assert.ok(ids(await auditPage(url + "deep")).includes("html:unreadable"));
});

test("links to pages on other sites that are gone are found, and only those", async () => {
  const gone = Object.assign(new TypeError("fetch failed"), { cause: { code: "ENOTFOUND", hostname: "closed.test" } });
  const pages = {
    "https://links.test/": '<title>Home</title><a href="/two">2</a><a href="https://other.test/gone">a</a><a href="https://other.test/fine">b</a><a href="https://other.test/no">c</a><a href="https://closed.test/">d</a><a href="https://other.test/moved">e</a><a href="https://other.test/private/x">f</a><a href="https://silent.test/">g</a><a href="https://twitter.com/intent/tweet?url=x">h</a><a href="https://10.0.0.1/x">i</a><a href="https://nas.local/">j</a>',
    "https://links.test/two": '<title>Two</title><a href="https://other.test/fine">b</a>',
    "https://other.test/robots.txt": { body: "User-agent: *\nDisallow: /private/" },
    "https://other.test/fine": { body: "x" },
    "https://other.test/no": { status: 403 },
    "https://other.test/moved": { status: 301, headers: { location: "https://other.test/gone" } },
  };
  for (const [url, page] of Object.entries(pages)) if (typeof page === "string") pages[url] = { body: page };
  const asked = fakeWeb(pages), answer = globalThis.fetch;
  globalThis.fetch = async (url, init) => { if (String(url).startsWith("https://closed.test/")) throw gone; return answer(url, init); };
  assert.equal((await crawlSite("https://links.test/")).done, true);
  const rule = siteAuditRule("https://links.test/", "links:dead");
  assert.deepEqual(rule.pages.map((p) => p.url), ["https://links.test/"]);
  assert.deepEqual(rule.pages[0].links, [{ url: "https://other.test/gone", status: 404 }, { url: "https://closed.test/", status: 0 }, { url: "https://other.test/moved", status: 404 }]);
  assert.match(siteAudit("https://links.test/").findings.find((f) => f.id === "links:dead").title, /1 page links to 3 pages on other sites that are gone/);
  assert.deepEqual(asked.filter((u) => /private|twitter|10\.0\.0|\.local/.test(u)), []);
  assert.equal(asked.filter((u) => u === "https://other.test/fine").length, 1, "asked once, however many pages link to it");

  // Mended on the site, and one that gives no answer this time.
  pages["https://links.test/"] = { body: '<title>Home</title><a href="/two">2</a><a href="https://other.test/fine">b</a>' };
  await crawlSite("https://links.test/", { reset: true });
  const change = siteAuditCompare("https://links.test/").rules.find((r) => r.rule === "links:dead");
  assert.deepEqual([change.fixed, change.new, change.stillOpen], [1, 0, 0]);
});

test("a link is not called dead, or fixed, on a guess", async (t) => {
  const lost = (hostname) => Object.assign(new TypeError("fetch failed"), { cause: { code: "ENOTFOUND", hostname } });
  let links, status = 404, robots = { status: 404 };
  const asked = [], look = dns.lookup;
  t.after(() => { dns.lookup = look; nameServers = "ENOTFOUND"; });
  globalThis.fetch = async (url) => {
    const { host, pathname } = new URL(url);
    asked.push(String(url));
    if (host === "guess.test") return pathname === "/" ? new Response("<title>Home</title>" + links.map((l) => `<a href="${l}">x</a>`).join(""), { headers: { "content-type": "text/html" } }) : new Response("", { status: 404 });
    if (host === "closed.test") throw lost(host);
    return pathname === "/robots.txt" ? new Response(robots.body ?? "", { status: robots.status ?? 200 }) : new Response("", { status });
  };
  const dead = async () => { await crawlSite("https://guess.test/", { reset: true }); return siteAuditRule("https://guess.test/", "links:dead").pages.flatMap((p) => p.links.map((l) => l.url)); };
  const change = () => { const r = siteAuditCompare("https://guess.test/").rules.find((r) => r.rule === "links:dead"); return r && [r.fixed, r.new, r.stillOpen]; };

  links = ["https://closed.test/"];
  nameServers = "ECONNREFUSED"; // no connection: nobody said that the name is gone
  assert.deepEqual(await dead(), []);
  nameServers = "ENOTFOUND";
  assert.deepEqual(await dead(), links);

  links = ["https://other.test/a"];
  assert.deepEqual(await dead(), links);
  for (const answer of [403, 429, 503]) {
    status = 404; await dead();
    status = answer; assert.deepEqual(await dead(), []);
    assert.ok(!change()?.[0], answer + " does not say that the link works");
  }
  status = 404; await dead();
  status = 200; await dead();
  assert.equal(change()[0], 1);

  status = 404; asked.length = 0;
  for (const rules of [{ body: "User-agent: *\nAllow: /\n\nUser-agent: Searchlight\nDisallow: /" }, { status: 503 }]) { robots = rules; assert.deepEqual(await dead(), []); }
  assert.ok(!asked.includes("https://other.test/a"), "robots.txt says no, or nobody knows");
  robots = { status: 403 };
  assert.deepEqual(await dead(), links);

  dns.lookup = async () => [{ address: "93.184.215.14", family: 4 }, { address: "192.168.1.20", family: 4 }];
  asked.length = 0;
  assert.deepEqual(await dead(), []);
  assert.ok(asked.every((u) => u.startsWith("https://guess.test/")), "a public name can lead into the own network");
  dns.lookup = look;

  // A dead link that moves past the last one we keep is not mended.
  const many = (n) => Array.from({ length: n }, (_, i) => "https://fine.test/" + i);
  const before = globalThis.fetch;
  globalThis.fetch = async (url, init) => (new URL(url).host === "fine.test" && !String(url).endsWith("robots.txt") ? new Response("") : before(url, init));
  links = [...many(99), "https://other.test/a"];
  assert.deepEqual(await dead(), ["https://other.test/a"]);
  links = [...many(100), "https://other.test/a"];
  assert.deepEqual(await dead(), []);
  assert.ok(!change()?.[0]);
});

test("pages without a picture for previews, and overlong descriptions, are found across the site", async () => {
  const url = await site({
    "/": `<title>Home</title><meta property="og:image" content="/og.png"><meta name="description" content="${"word ".repeat(40)}"><a href="/a">a</a>`,
    "/a": "<title>A</title><meta name=\"description\" content=\"Short.\"><a href='/b'>b</a><a href='/c'>c</a>",
    "/b": "<title>B</title><meta name=\"twitter:image\" content=\"/og.png\">",
    "/c": "<title>C</title><meta property=\"og:image:url\" content=\"/og.png\">",
    "/og.png": (_req, res) => res.writeHead(200, { "content-type": "image/png" }).end("x"),
  });
  await crawlSite(url);
  assert.deepEqual(siteAuditRule(url, "social:image").pages.map((p) => p.url), [url + "a"]);
  assert.deepEqual(siteAuditRule(url, "meta:long").pages.map((p) => p.url), [url]);
});
