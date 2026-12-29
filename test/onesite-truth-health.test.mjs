// Random small sites again, now for the issues of a baseline: pages against sitemaps, robots.txt and Google's index, with
// any of those out of reach at random. What is really there is known, so every "resolved" and "new" can be checked.
import { test } from "node:test";
import assert from "node:assert/strict";
import google from "../test-support/fake-google.cjs";

const { crawlSite } = await import("../dist/crawl.js");
const { writeSiteJson } = await import("../dist/cache.js");
const { captureSnapshot, diffSnapshots } = await import("../dist/snapshot.js");
google.signIn();

const PAGES = ["/a", "/b", "/c", "/d", "/e"];
let seed = Number(process.env.SEED ?? 4711);
const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
const chance = (p) => random() < p;
const pick = (list) => list[Math.floor(random() * list.length)];
const some = (list, p) => list.filter(() => chance(p));

const page = () => ({ noindex: chance(0.2), canonical: chance(0.3) ? pick(PAGES) : null });
/** Two child sitemaps, what robots.txt forbids, and what is out of reach this time. */
const hide = (w) => {
  const clean = chance(0.3);
  const off = (list, p) => (clean ? [] : some(list, p));
  return { ...w, silent: off([...PAGES, "/robots.txt", "/sitemap.xml", "/1.xml", "/2.xml"], 0.12), down: off(["/1.xml", "/2.xml", "/robots.txt"], 0.08), googleDown: !clean && chance(0.15) };
};
const first = () => ({
  host: pick(["", "www."]),
  pages: Object.fromEntries([["/", { noindex: false, canonical: null }], ...some(PAGES, 0.8).map((p) => [p, page()])]),
  maps: { "/1.xml": some(PAGES, 0.4), "/2.xml": some(PAGES, 0.4) },
  blocked: some(PAGES, 0.1),
  submitted: chance(0.6),
});
function changed(world) {
  const w = structuredClone(world);
  if (chance(0.2)) w.host = pick(["", "www."]);
  for (const p of PAGES) {
    const roll = random();
    if (roll < 0.15) delete w.pages[p];
    else if (roll < 0.3) w.pages[p] = { to: pick(PAGES.filter((q) => q !== p)) };
    else if (roll < 0.45) w.pages[p] = page();
  }
  for (const m of Object.keys(w.maps)) if (chance(0.3)) w.maps[m] = some(PAGES, 0.4);
  if (chance(0.2)) w.blocked = some(PAGES, 0.1);
  if (chance(0.3)) w.submitted = !w.submitted;
  return w;
}

const worlds = new Map();
const bareName = (host) => host.replace(/^www\./, "");
globalThis.fetch = async (url) => {
  const { host, pathname: p } = new URL(url);
  const w = worlds.get(bareName(host));
  if (!w || w.silent.includes(p)) throw new TypeError("fetch failed");
  const at = `https://${w.host}${bareName(host)}`;
  const answer = (body, type = "text/html") => new Response(body, { headers: { "content-type": type } });
  if (`https://${host}` !== at) return new Response("", { status: 301, headers: { location: at + p } });
  if (w.down.includes(p)) return new Response("", { status: 503 });
  if (p === "/robots.txt") return answer(["User-agent: *", ...w.blocked.map((b) => `Disallow: ${b}$`)].join("\n"), "text/plain");
  if (p === "/sitemap.xml") return answer(`<sitemapindex>${Object.keys(w.maps).map((m) => `<sitemap><loc>${at}${m}</loc></sitemap>`).join("")}</sitemapindex>`, "text/xml");
  if (w.maps[p]) return answer(`<urlset>${w.maps[p].map((m) => `<url><loc>${at}${m}</loc></url>`).join("")}</urlset>`, "text/xml");
  const it = w.pages[p];
  if (!it) return new Response("", { status: 404 });
  if (it.to) return new Response("", { status: 301, headers: { location: it.to } });
  const links = p === "/" ? PAGES.map((l) => `<a href="${l}">l</a>`).join("") : "";
  return answer(`<title>${p}</title><meta name="description" content="d">${it.noindex ? '<meta name="robots" content="noindex">' : ""}${it.canonical ? `<link rel="canonical" href="${at}${it.canonical}">` : ""}<h1>x</h1>${links}`);
};
google.state.api = (url) => {
  const w = worlds.get(/([\w-]+\.test)/.exec(decodeURIComponent(url))?.[1]);
  if (url.endsWith("/sites")) return { siteEntry: [...worlds.keys()].map((name) => ({ siteUrl: `sc-domain:${name}`, permissionLevel: "siteOwner" })) };
  if (!url.includes("/sitemaps")) return {};
  if (w.googleDown) throw new Error("backendError");
  const name = [...worlds].find(([, o]) => o === w)[0];
  return { sitemap: w.submitted ? [{ path: `https://${w.host}${name}/sitemap.xml` }] : [] };
};

/** Where an address ends, "loop" or "dead". */
function endOf({ pages }, p) {
  for (let hops = 0; hops < 9; hops++) {
    if (!pages[p]) return "dead";
    if (!pages[p].to) return p;
    p = pages[p].to;
  }
  return "loop";
}
const listed = (w, p) => Object.values(w.maps).flat().includes(p);
const hidden = (w, p) => !!w.pages[endOf(w, p)]?.noindex;
const broken = (w, p) => !w.pages[endOf(w, p)] || hidden(w, p);
const TRUTH = {
  "reconcile:sitemap-noindex": (w, p) => listed(w, p) && hidden(w, p),
  "reconcile:sitemap-non200": (w, p) => listed(w, p) && (!w.pages[p] || !!w.pages[p].to),
  "reconcile:sitemap-robots": (w, p) => listed(w, p) && w.blocked.includes(p),
  "reconcile:canonical-nonindexable": (w, p) => {
    const at = w.pages[endOf(w, p)];
    return !!at?.canonical && at.canonical !== endOf(w, p) && endOf(w, at.canonical) !== endOf(w, p) && broken(w, at.canonical);
  },
  "reconcile:indexed-broken": (w, p, indexed) => indexed.includes(p) && broken(w, p),
};
// What the crawler came to see. A robots.txt that does not answer blocks nothing.
const out = (w, p) => w.silent.includes(p) || w.down.includes(p);
const opened = (w, p) => !w.silent.includes(p) && (out(w, "/robots.txt") || !w.blocked.includes(p));
const reached = (w, p) => endOf(w, p) !== "loop" && opened(w, p) && (!w.pages[p]?.to || reached(w, w.pages[p].to));
const mapRead = (w, p) => !out(w, "/sitemap.xml") && Object.keys(w.maps).some((m) => w.maps[m].includes(p) && !out(w, m));
const SEEN = {
  "reconcile:sitemap-noindex": (w, p) => mapRead(w, p) && reached(w, p),
  "reconcile:sitemap-non200": (w, p) => mapRead(w, p) && opened(w, p),
  "reconcile:sitemap-robots": (w, p) => mapRead(w, p) && !out(w, "/robots.txt"),
  "reconcile:canonical-nonindexable": (w, p) => reached(w, p) && reached(w, w.pages[endOf(w, p)].canonical),
  "reconcile:indexed-broken": reached,
};

test("on random sites, no issue is called resolved or new that is not", async () => {
  let claims = 0;
  const [mistakes, counted, unsure] = [[], {}, { clean: 0, all: 0 }];
  await Promise.all(Array.from({ length: Number(process.env.WORLDS ?? 150) }, async (_, i) => {
    const [name, site] = [`h${i}.test`, `host:h${i}.test`];
    const before = hide(first());
    const after = hide(changed(before));
    const indexed = some(PAGES, 0.4);
    const inspected = Object.fromEntries(["", "www."].flatMap((h) => ["/", ...PAGES].map((p) => {
      const url = `https://${h}${name}${p}`;
      const on = h === before.host && (p === "/" || indexed.includes(p));
      return [url, { url, verdict: on ? "PASS" : "NEUTRAL", coverageState: on ? "Submitted and indexed" : "x", inspectedAt: new Date().toISOString() }];
    })));
    const snapshots = [];
    for (const world of [before, after]) {
      worlds.set(name, world);
      writeSiteJson(site, "coverage.json", inspected);
      await crawlSite(site, { reset: true });
      snapshots.push((await captureSnapshot(site)).snapshot);
    }
    const { issues, healthScore } = diffSnapshots(...snapshots);
    const wrong = (what) => mistakes.push([what, ...[before, after].map((w) => JSON.stringify(w)), JSON.stringify(indexed)].join("\n"));
    if (issues.unconfirmed && healthScore.change !== null) wrong("health compared");
    const quiet = [before, after].every((w) => !w.silent.length && !w.down.length && !w.googleDown);
    unsure[quiet ? "clean" : "all"] += issues.unconfirmed?.length ?? 0;
    for (const [change, list] of [["resolved", issues.resolved], ["new", issues.new]]) for (const { id } of list) {
      claims++;
      if (id.startsWith("robots:h") || id.startsWith("robots:www")) continue;
      counted[id] = (counted[id] ?? 0) + 1;
      const [had, hasNot] = change === "resolved" ? [before, after] : [after, before];
      if (id === "sitemap:not-submitted" && (hasNot.googleDown || had.submitted || !hasNot.submitted)) wrong(`${change} ${id}`);
      if (!TRUTH[id]) continue;
      const real = PAGES.filter((p) => TRUTH[id](had, p, indexed) && SEEN[id](had, p));
      const still = real.filter((p) => TRUTH[id](hasNot, p, indexed));
      if (change === "resolved" ? still.length : real.length && still.length === real.length) wrong(`${change} ${id} ${still}`);
    }
  }));
  if (process.env.WORLDS) console.log(JSON.stringify({ claims, counted, unsure }));
  assert.equal(mistakes.length, 0, `${mistakes.length} of ${claims} claims are wrong, such as:\n${mistakes.slice(0, 3).join("\n\n")}`);
  for (const id of [...Object.keys(TRUTH), "sitemap:not-submitted"]) assert.ok(counted[id] > 3, `${id}: ${counted[id]} claims to check`);
});
