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
  const site = "https://cards.example/";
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
    return pageSpeed("https://cards.example/");
  };
  const delay = { subpart: "elementRenderDelay", duration: 1208.3 };
  const text = await speed([delay]);
  assert.deepEqual(text.lcpElement, { snippet: '<p class="intro">', selector: "main > p", phases: { elementRenderDelay: 1208 } });
  assert.match(text.findings[0].whatToDo, /starts hidden/);
  const image = await speed([delay, { subpart: "resourceLoadDuration", duration: 900 }]);
  assert.match(image.findings[0].whatToDo, /after everything it needs had arrived.*57%.*hidden until/);
});

test("page_speed gives the advice its own numbers point to, and lists no check that passed", async () => {
  process.env.SEARCHLIGHT_PAGESPEED_API_KEY = "k";
  const speed = async (phases, savings, lcp = 2581) => {
    globalThis.fetch = async () => Response.json({
      lighthouseResult: {
        audits: {
          "largest-contentful-paint": { numericValue: lcp },
          "first-contentful-paint": { numericValue: 2400 },
          "lcp-breakdown-insight": {
            details: { items: [
              { type: "table", items: Object.entries(phases).map(([subpart, duration]) => ({ subpart, duration })) },
              { type: "node", snippet: '<img src="/a.webp">', selector: "img" },
            ] },
          },
          ...Object.fromEntries(Object.entries(savings).map(([id, [score, overallSavingsMs]]) => [id, { title: id, score, details: { overallSavingsMs } }])),
        },
      },
    });
    const r = await pageSpeed("https://cards.example/");
    return { ids: r.opportunities.map((o) => o.id), advice: r.findings[0]?.whatToDo };
  };
  const image = { timeToFirstByte: 100, resourceLoadDelay: 1585, resourceLoadDuration: 291, elementRenderDelay: 50 };
  const redirected = await speed(image, { redirects: [0, 1665], "server-response-time": [1, 264], "render-blocking-insight": [0.5, 90], unscored: [null, 80] });
  assert.deepEqual(redirected.ids, ["redirects", "render-blocking-insight", "unscored"]);
  assert.match(redirected.advice, /^The address redirects.*about 1\.7s of the 2\.6s.*After that, the longest wait.*before the main image started to download \(78%/);
  assert.doesNotMatch(redirected.advice, /ompress/);

  assert.match((await speed(image, {})).advice, /^The longest wait .*fetchpriority/);
  assert.match((await speed({ ...image, resourceLoadDuration: 3000 }, { redirects: [0, 200] })).advice, /^The longest wait .*Compress it/);
  assert.match((await speed({ ...image, timeToFirstByte: 3000 }, {})).advice, /server's first answer/);
  const both = (await speed({ ...image, timeToFirstByte: 3000 }, { redirects: [0, 1665] })).advice;
  assert.match(both, /redirects/);
  assert.doesNotMatch(both, /server/, "the redirect is what the server's first answer waited for");
  assert.match((await speed({}, {})).advice, /Optimize the largest image/, "no phases: the general advice");
  assert.deepEqual(await speed(image, { "server-response-time": [1, 264] }, 900), { ids: [], advice: undefined });
});
