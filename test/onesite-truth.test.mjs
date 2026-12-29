// Random small sites, changed at random, with pages and images hidden from either crawl. What is really there is known,
// so every "fixed" and "new" can be checked against it.
import { test } from "node:test";
import assert from "node:assert/strict";
import "../test-support/fake-google.cjs";

const { crawlSite, loadCrawl, loadPreviousCrawl } = await import("../dist/crawl.js");
const { siteAuditCompare } = await import("../dist/siteaudit.js");

const PAGES = ["/a", "/a/", "/b", "/c", "/d", "/e"];
const IMAGES = ["/1.png", "/2.png", "/3.png", "/4.png"];
const TITLES = ["Same", "Same", null, "One", "Two", "Three"];

let seed = Number(process.env.SEED ?? 7920); // the same sites on every run
const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
const chance = (p) => random() < p;
const pick = (list) => list[Math.floor(random() * list.length)];
const some = (list, p) => list.filter(() => chance(p));

const page = () => ({ title: pick(TITLES), noindex: chance(0.08), links: some([...PAGES, "/dead1", "/dead2"], 0.35), images: some(IMAGES, 0.3) });
const HOSTS = ["", "www."];
/** Pages by path (a page, or { to } for a redirect), the size of each image, and what the crawler cannot see this time. */
const hide = (world) => ({ ...world, blocked: some([...PAGES, "/dead1"], 0.12), down: some(PAGES, 0.1), silent: some(IMAGES, 0.2), map: some(PAGES, 0.4).sort(() => random() - 0.5) });
function first() {
  const pages = { "/": { ...page(), title: "Home" } };
  for (const p of some(PAGES, 0.8)) pages[p] = page();
  return { host: pick(HOSTS), pages, kb: Object.fromEntries(IMAGES.map((i) => [i, pick([10, 900])])) };
}
function changed(world) {
  let { host, pages, kb } = structuredClone(world);
  if (chance(0.25)) host = pick(HOSTS); // the whole site moves to or from www
  for (const p of PAGES) {
    const roll = random();
    if (roll < 0.15) delete pages[p];
    else if (roll < 0.3) pages[p] = { to: pick(PAGES.filter((q) => q !== p)) };
    else if (roll < 0.6 && pages[p]) pages[p].title = pick(TITLES);
    else if (roll < 0.7) pages[p] = page();
  }
  if (chance(0.4)) pages["/"].links = some(pages["/"].links, 0.6);
  if (chance(0.4)) kb[pick(IMAGES)] = pick([10, 900]);
  return { host, pages, kb };
}

const worlds = new Map();
globalThis.fetch = async (url) => {
  const { host, pathname: p } = new URL(url);
  const name = host.replace(/^www\./, "");
  const world = worlds.get(name);
  if (!world || world.silent.includes(p)) throw new TypeError("fetch failed");
  const answer = (body, headers) => new Response(body, { headers: { "content-type": "text/html", ...headers } });
  if (host !== world.host + name) return new Response("", { status: 301, headers: { location: `https://${world.host}${name}${p}` } });
  if (p === "/sitemap.xml") return answer(`<urlset>${world.map.map((m) => `<url><loc>https://${host}${m}</loc></url>`).join("")}</urlset>`);
  if (p === "/robots.txt") return answer(["User-agent: *", ...world.blocked.map((b) => `Disallow: ${b}$`)].join("\n"));
  if (p in world.kb) return answer("", { "content-type": "image/png", "content-length": String(world.kb[p] * 1024) });
  const it = world.pages[p];
  if (!it || world.down.includes(p)) return new Response("", { status: it ? 503 : 404 });
  if (it.to) return new Response("", { status: 301, headers: { location: it.to } });
  return answer([
    it.title && `<title>${it.title}</title>`, it.noindex && '<meta name="robots" content="noindex">', `<meta name="description" content="d">`,
    ...it.links.map((l) => `<a href="${l}">l</a>`), ...it.images.map((i) => `<img alt="a" src="${i}">`),
  ].filter(Boolean).join(""));
};

/** The page an address really ends on, or null when it leads nowhere. */
function endOf({ pages }, p) {
  for (let hops = 0; hops < 9; hops++) {
    if (!pages[p]) return null;
    if (!pages[p].to) return p;
    p = pages[p].to;
  }
  return null;
}
const hasProblem = {
  "title:missing": (world, end) => !world.pages[end].title,
  "img:heavy": (world, end) => world.pages[end].images.some((i) => world.kb[i] > 500 && !world.neverSized.includes(i)),
};

test("on random sites, nothing is called fixed or new that is not", async () => {
  let claims = 0;
  const mistakes = [];
  const counted = {};
  await Promise.all(Array.from({ length: Number(process.env.WORLDS ?? 200) }, async (_, i) => {
    const site = `host:w${i}.test`;
    const before = hide(first());
    const after = hide(changed(before));
    // An image that gave no answer in either crawl is left out of the comparison, as the README says.
    before.neverSized = after.neverSized = IMAGES.filter((image) => before.silent.includes(image) && after.silent.includes(image));
    worlds.set(`w${i}.test`, before);
    await crawlSite(site);
    worlds.set(`w${i}.test`, after);
    await crawlSite(site, { reset: true });
    const said = (id) => siteAuditCompare(site, id).pages.filter((r) => ["fixed", "new"].includes(r.change)).map((r) => ({ ...r, path: new URL(r.url).pathname }));
    const wrong = (id, r) => mistakes.push([`${id} ${r.change} ${r.path}`, ...[before, after].map((w) => JSON.stringify(w))].join("\n"));

    for (const id of Object.keys(hasProblem)) for (const r of said(id)) {
      claims++;
      const [there, here] = r.change === "fixed" ? [after, before] : [before, after];
      const end = endOf(there, r.path);
      // An address that now leads to a page that had the problem already is one page less with it.
      const merged = end !== r.path && endOf(here, end) === end;
      if (end && !merged && hasProblem[id](there, end)) wrong(id, r);
    }

    // Problems between two pages. A claim is about the pages that crawl opened, and those that had it with this page before.
    const opened = (records) => Object.values(records).filter((r) => r.status === 200).map((r) => new URL(r.url).pathname);
    const [openedBefore, openedNow] = [opened(loadPreviousCrawl(site).records), opened(loadCrawl(site))];
    const serves = (world, p) => !!world.pages[p] && !world.pages[p].to;
    const bare = (p) => p.replace(/(.)\/$/, "$1");
    // /a/ is judged as /a wherever both open: that they are two is a finding of its own.
    const judged = (world, p) => serves(world, p) && !world.pages[p].noindex && !(p === "/a/" && serves(world, "/a"));
    const between = {
      "dup:titles": (world, p, q) => bare(p) !== bare(q) && judged(world, p) && judged(world, q) && !!world.pages[p].title && world.pages[p].title === world.pages[q].title,
      "dup:url-variants": (world, p, q) => q !== p && bare(p) === bare(q) && serves(world, p) && serves(world, q),
    };
    // Nobody gets past an address that is shut, down or missing, Google neither. /a/ can be missing while /a works.
    const followed = (world, l) => !world.blocked.includes(l) && !world.down.includes(l) && (!world.pages[l]?.to || followed(world, world.pages[l].to));
    const linked = (world, q, p) => bare(q) !== bare(p) && serves(world, q) && world.pages[q].links.some((l) => bare((followed(world, l) && endOf(world, l)) || "") === bare(p));
    for (const id of [...Object.keys(between), "links:orphan"]) for (const r of said(id)) {
      claims++;
      counted[id] = (counted[id] ?? 0) + 1;
      const [there, here, openedThere, openedHere] = r.change === "fixed" ? [after, before, openedNow, openedBefore] : [before, after, openedBefore, openedNow];
      const end = endOf(there, r.path);
      if (!end || (end !== r.path && endOf(here, end) === end)) continue;
      const all = [...new Set([...openedThere, ...openedHere])];
      const has = id === "links:orphan"
        // An orphan is a page without any link: "fixed" needs one that was not there before, "new" that all are gone.
        ? r.change === "fixed" ? !openedNow.some((q) => linked(after, q, end)) || openedBefore.some((q) => linked(before, q, r.path)) : !openedBefore.some((q) => linked(before, q, end)) || all.some((q) => linked(after, q, r.path) && (openedNow.includes(q) || linked(before, q, end)))
        : all.some((q) => between[id](there, end, q) && (openedThere.includes(q) || between[id](here, r.path, q)));
      if (has) wrong(id, r);
    }

    // A broken link counts on the pages a crawl read. "Fixed" also looks at the pages that had it before.
    const read = (records) => new Set(Object.values(records).filter((r) => r.status >= 200 && r.status < 400).map((r) => new URL(r.url).pathname));
    const [readBefore, readNow] = [read(loadPreviousCrawl(site).records), read(loadCrawl(site))];
    const leadsTo = (world, q, p) => world.pages[q]?.links?.includes(p) || world.pages[q]?.to === p;
    for (const r of said("status:4xx")) {
      claims++;
      const [there, sources] = r.change === "fixed"
        ? [after, [...readNow, ...[...readBefore].filter((q) => leadsTo(before, q, r.path))]]
        : [before, [...readBefore]];
      if (!endOf(there, r.path) && sources.some((q) => leadsTo(there, q, r.path))) wrong("status:4xx", r);
    }
  }));
  assert.equal(mistakes.length, 0, `${mistakes.length} of ${claims} claims are wrong, such as:\n${mistakes.slice(0, 3).join("\n\n")}`);
  assert.equal(Object.keys(counted).length, 3, JSON.stringify(counted));
  assert.ok(claims > 50, `only ${claims} claims to check`);
});
