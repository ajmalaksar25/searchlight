import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import fake from "../test-support/fake-google.cjs";

const { keywordIdeas, keyWords } = await import("../dist/keywords.js");
const { pageSpeed } = await import("../dist/speed.js");
const { writeSiteJson } = await import("../dist/cache.js");
void fake; // points the cache at a temporary folder

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});
const suggestions = (answer) => {
  globalThis.fetch = async (url) => {
    const q = new URL(url).searchParams;
    return new Response(JSON.stringify([q.get("q"), answer(q.get("q"), q.get("gl"))]), {
      headers: { "content-type": "text/javascript; charset=UTF-8" },
    });
  };
};

test("keyWords drops filler and folds a plural", () => {
  assert.deepEqual(keyWords("How to make Wedding Cards for Business"), ["make", "wedding", "card", "business"]);
  assert.deepEqual(keyWords("शादी का कार्ड"), ["शादी", "का", "कार्ड"]);
});

test("keyword_ideas splits what people search into covered and gaps, most repeated first", async () => {
  const site = "https://cards.test/";
  const page = (path, title, indexable = true) => [site + path, { url: site + path, title, indexable, status: 200 }];
  writeSiteJson(site, "crawl.json", Object.fromEntries([
    page("city", "Wedding cards online in one big city"),
    page("cards", "Wedding cards online"),
    page("video", "Wedding video invitation", false),
    page("%E0%A4%A", "Broken address"),
  ]));
  suggestions((q, gl) => (gl === "in" ? ["wedding card online", "wedding video invitation"] : ["wedding video invitation"]));
  const r = await keywordIdeas(site, ["wedding"], ["in", "ae"]);
  assert.deepEqual(r.covered.map((i) => [i.phrase, i.coveredBy]), [["wedding card online", site + "cards"]]);
  assert.deepEqual(r.gaps.map((i) => [i.phrase, i.countries]), [["wedding video invitation", ["in", "ae"]]]);
  assert.deepEqual(r.missingWords, [{ word: "invitation", phrases: 1 }, { word: "video", phrases: 1 }]);
});

test("without a crawl keyword_ideas gives the phrases and calls nothing a gap", async () => {
  suggestions(() => ["one two"]);
  const r = await keywordIdeas("https://uncrawled.test/", ["one"]);
  assert.equal(r.gaps, null);
  assert.deepEqual(r.ideas.map((i) => i.phrase), ["one two"]);
});

test("keyword_ideas reports what failed, and fails when nothing could be read", async () => {
  globalThis.fetch = async (url) =>
    url.includes("bad") ? new Response("", { status: 429 }) : new Response('["ok",["ok go"]]');
  assert.match((await keywordIdeas("https://uncrawled.test/", ["ok", "bad"])).failed[0], /bad: Google answered 429/);
  await assert.rejects(keywordIdeas("https://uncrawled.test/", ["bad"]), /No suggestions could be read/);
});

test("page_speed names the main content and says when text is shown late", async () => {
  process.env.SEARCHLIGHT_PAGESPEED_API_KEY = "k";
  const answer = (table) => ({
    lighthouseResult: {
      audits: {
        "largest-contentful-paint": { numericValue: 7100 },
        "first-contentful-paint": { numericValue: 1000 },
        "lcp-breakdown-insight": {
          details: { items: [{ type: "table", items: table }, { type: "node", snippet: '<p class="intro">', selector: "main > p" }] },
        },
      },
    },
  });
  const speed = async (table) => {
    globalThis.fetch = async () => Response.json(answer(table));
    return pageSpeed("https://cards.test/");
  };
  const delay = { subpart: "elementRenderDelay", duration: 1208.3 };
  const text = await speed([delay]);
  assert.deepEqual(text.lcpElement, { snippet: '<p class="intro">', selector: "main > p", phases: { elementRenderDelay: 1208 } });
  assert.match(text.findings[0].whatToDo, /starts hidden/);
  const image = await speed([delay, { subpart: "resourceLoadDuration", duration: 900 }]);
  assert.match(image.findings[0].whatToDo, /Optimize the largest image/);
});
