// A made-up web, a made-up Google account and the real tools, for the tests about one site of a domain.
import { beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import google from "./fake-google.cjs";

process.env.SEARCHLIGHT_ENABLE_WRITE = "1";
process.env.SEARCHLIGHT_ENABLE_SETUP = "1";
const { ToolContext } = await import("../dist/context.js");
const { crawlSite } = await import("../dist/crawl.js");
const { siteAuditCompare } = await import("../dist/siteaudit.js");
const { captureSnapshot, diffSnapshots } = await import("../dist/snapshot.js");

const handlers = {};
const ctx = new ToolContext(); // one session, as in the server
for (const file of ["sitemaps", "inspection", "setup", "ga", "snapshot", "sites", "coverage", "insights"]) {
  (await import(`../dist/tools/${file}.js`)).register({ registerTool: (name, _, handler) => (handlers[name] = handler) }, ctx);
}
export const call = async (name, args) => {
  const result = await handlers[name](args);
  if (result.isError) throw new Error(result.content[0].text);
  return JSON.parse(result.content[0].text);
};

const realFetch = globalThis.fetch;
beforeEach(() => google.signIn());
afterEach(() => ((globalThis.fetch = realFetch), (google.state.api = () => ({}))));

/** url -> html, { status, body, headers }, or { hangs: true }. A host nobody serves fails like DNS does. */
export function web(pages) {
  const asked = [];
  globalThis.fetch = async (url, { signal } = {}) => {
    asked.push(String(url));
    const p = typeof pages[url] === "string" ? { body: pages[url] } : (pages[url] ?? { status: 404 });
    if (p.hangs) {
      // An open connection keeps Node running, a timeout signal alone does not: Node 20 and 22 would stop here.
      const open = setInterval(() => {}, 1000);
      return new Promise((_, reject) => signal.addEventListener("abort", () => (clearInterval(open), reject(signal.reason)), { once: true }));
    }
    if (p.fails || !Object.keys(pages).some((u) => new URL(u).host === new URL(url).host)) throw new TypeError("fetch failed");
    return new Response(p.body ?? "", { status: p.status ?? 200, headers: { "content-type": "text/html", ...p.headers } });
  };
  return asked;
}
export const image = (kb) => ({ headers: { "content-type": "image/png", "content-length": String(kb * 1024) } });

export function account(properties, more = () => undefined) {
  const calls = [];
  google.state.api = (url, body) => {
    calls.push({ url: decodeURIComponent(url), body });
    return more(url, body) ?? (url.endsWith("/sites") ? { siteEntry: properties.map((siteUrl) => ({ siteUrl, permissionLevel: "siteOwner" })) } : {});
  };
  return calls;
}
export const rule = (cmp, id) => cmp.rules.find((r) => r.rule === id);

/** Crawl and freeze `before`, change the site to `after`, crawl and freeze again. Gives what both comparisons say. */
export async function twice(site, before, after, { finish = true } = {}) {
  account([site.replace("host:", "sc-domain:")]);
  const pages = { ...before };
  web(pages);
  await crawlSite(site, { reset: true });
  const first = (await captureSnapshot(site)).snapshot;
  for (const k of Object.keys(pages)) delete pages[k];
  Object.assign(pages, after);
  await crawlSite(site, { reset: true, ...(!finish && { maxPages: 1 }) });
  const report = diffSnapshots(first, (await captureSnapshot(site)).snapshot);
  const { pageChecks } = report;
  const all = [...pageChecks.improved, ...pageChecks.worse, ...pageChecks.unchanged, ...(pageChecks.notComparable ?? [])];
  const audit = siteAuditCompare(site);
  // The two tools must never disagree.
  for (const { before: _, after: __, ...r } of all) assert.deepEqual(rule(audit, r.rule), r);
  return { report, pageChecks, audit, get: (id) => rule(audit, id), claims: [...pageChecks.improved, ...pageChecks.worse].map((r) => r.rule) };
}
export const full = (body = "", title = "") => `<title>${title || Math.random()}</title><meta name="description" content="${Math.random()}"><h1>x</h1>${body}`;
export const own = (url) => `<link rel="canonical" href="${url}">`;
export const blocked = (path) => ({ body: `User-agent: *\nDisallow: ${path}` });
