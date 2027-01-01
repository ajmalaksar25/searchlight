import { test } from "node:test";
import assert from "node:assert/strict";
import { analyzeHtml, auditPage, fixFor, readPage } from "../dist/audit.js";

test("analyzeHtml flags invalid JSON-LD, missing required props, and collects hreflang", () => {
  const html = `<html><head>
    <script type="application/ld+json">{ this is not valid json }</script>
    <script type="application/ld+json">{"@type":"Product","description":"a widget"}</script>
    <link rel="alternate" hreflang="fr" href="/fr">
    <link rel="alternate" hreflang="en" href="https://x.com/">
  </head><body><a href="/a">a</a></body></html>`;
  const sig = analyzeHtml(html, { url: "https://x.com/", status: 200 });
  assert.equal(sig.schemaInvalid, 1, "one unparseable JSON-LD block");
  assert.ok(sig.schemaIssues.some((s) => s.includes("Product") && s.includes("name")), "Product missing name flagged");
  assert.equal(sig.hreflang.length, 2);
  assert.equal(sig.hreflang[0].href, "https://x.com/fr", "hreflang href resolved to absolute");
});

test("analyzeHtml: complete schema produces no issues", () => {
  const html = `<script type="application/ld+json">{"@type":"Article","headline":"Hello"}</script>`;
  const sig = analyzeHtml(html, { url: "https://x.com/" });
  assert.equal(sig.schemaInvalid, 0);
  assert.deepEqual(sig.schemaIssues, []);
  assert.ok(sig.jsonLdTypes.includes("Article"));
});

test("analyzeHtml flags a consent banner (so 'no analytics' isn't a false negative)", () => {
  const withCmp = analyzeHtml('<html><head><script src="https://cdn.cookiebot.com/uc.js"></script></head><body></body></html>', { url: "https://x.com/" });
  assert.equal(withCmp.consentHint, true);
  const plain = analyzeHtml("<html><head></head><body>hi</body></html>", { url: "https://x.com/" });
  assert.equal(plain.consentHint, false);
});

test("fixFor emits framework-aware snippets", () => {
  assert.match(fixFor("canonical:missing", "Next.js"), /alternates:\s*\{\s*canonical/);
  assert.match(fixFor("canonical:missing", "Astro"), /Astro\.url\.href/);
  assert.match(fixFor("canonical:missing", null), /<link rel="canonical"/);
  assert.equal(fixFor("links:orphan", "Next.js"), undefined, "no snippet for non-code findings");
});

test("analyzeHtml handles @graph arrays and array @type", () => {
  const html = `<script type="application/ld+json">{"@graph":[{"@type":["WebSite"],"name":"S"},{"@type":"Product"}]}</script>`;
  const sig = analyzeHtml(html, { url: "https://x.com/" });
  assert.ok(sig.jsonLdTypes.includes("WebSite") && sig.jsonLdTypes.includes("Product"));
  assert.ok(sig.schemaIssues.some((s) => s.includes("Product") && s.includes("name")), "Product missing name flagged");
});

test("a rule for another crawler is not read as one for Google", async () => {
  const { rulesForGoogle } = await import("../dist/audit.js");
  assert.equal(rulesForGoogle("bingbot: noindex, nosnippet"), null);
  assert.equal(rulesForGoogle("bingbot: noindex, googlebot: none"), "none");
  assert.equal(rulesForGoogle("max-snippet: 0, noindex"), "max-snippet: 0, noindex");
  assert.equal(rulesForGoogle("unavailable_after: 25 Jun 2027 15:00:00 PST"), "unavailable_after: 25 Jun 2027 15:00:00 PST");
  assert.equal(rulesForGoogle(null), null);
});

test("noindex counts as a whole word, and so does an end date that has passed", async () => {
  const { hasRobotsDirective } = await import("../dist/audit.js");
  for (const out of ["noindex", "nofollow, noindex", "noindex nofollow", "none", "unavailable_after: 2020-09-21", "max-snippet:5, unavailable_after: Fri, 25 Jun 2010 15:00:00 GMT", "unavailable_after: 2099-01-01, unavailable_after: 25-Jun-2010 15:00:00 EST"]) assert.equal(hasRobotsDirective(out, "noindex"), true, out);
  for (const fine of ["", "x-noindex-suffix", "max-image-preview: none", "unavailable_after: 2999-01-01", "unavailable_after: some day", "unavailable_after: 2020-02-31", "x-unavailable_after: 2010-01-01"]) assert.equal(hasRobotsDirective(fine, "noindex"), false, fine);
  assert.equal(hasRobotsDirective("unavailable_after: 2020-09-21", "nofollow"), false);
});

test("a page whose text is added by scripts is named, without judging what was not received", async () => {
  const shell = '<title>Pottery classes for beginners</title><meta name="description" content="d"><div id="root"></div><script type="module" src="/a.js"></script>';
  const text = "<p>" + "clay ".repeat(20) + "</p>";
  const scriptOnly = (html) => analyzeHtml(html, { url: "https://x.com/" }).scriptOnly;
  assert.equal(scriptOnly(shell), true);
  assert.equal(scriptOnly(shell + "<noscript>" + text + "</noscript>"), true);
  assert.equal(scriptOnly(shell + text), false);
  assert.equal(scriptOnly("<p>Short page</p>"), false, "no scripts, so this is all there is");
  assert.equal(scriptOnly('<p>Short page</p><script type="application/ld+json">{}</script>'), false);

  const real = globalThis.fetch;
  globalThis.fetch = async () => new Response(shell, { headers: { "content-type": "text/html" } });
  try {
    const r = await auditPage("https://x.com/");
    assert.deepEqual([r.score, r.grade], [null, null]);
    const ids = r.findings.map((f) => f.id);
    assert.equal(ids[0], "content:script-only");
    for (const id of ["h1:missing", "links:internal", "content:thin"]) assert.ok(!ids.includes(id), id);
    assert.ok(ids.includes("canonical:missing"), "what is in the head is still checked");
  } finally {
    globalThis.fetch = real;
  }
});

test("readPage gives the words a visitor reads, in order, with where they can go", () => {
  const html = `<body><header><nav><a href="/">Home</a></nav></header>
    <h1><span>Wedding cakes</span><span>made to order</span></h1>
    <p>From <b>£200</b>.<br>Ask <i>u</i><i>s</i>!</p><p hidden>Secret</p><script>var x = 1</script>
    <ul><li>Vanilla</li><li>Lemon <svg aria-label="new"></svg></li></ul>
    <a href="/book"><div>Book</div>a tasting</a> <a href="https://other.example/x">Reviews</a> <a href="#top"><img alt="Cake on a stand"></a>
    <form><input type="hidden" name="t"><input type="email" placeholder="Your email"><input type="checkbox" name="ok"><button>Send</button></form>
    <footer>© Us</footer></body>`;
  assert.deepEqual(readPage(html, "https://x.com/cakes"), { complete: true, words: [
    "# Wedding cakes made to order", "From £200.", "Ask us!", "- Vanilla", "- Lemon new",
    "[Book a tasting](/book) [Reviews](https://other.example/x) [Cake on a stand](/cakes#top)", "(field: Your email) [button: Send]",
  ].join("\n") });
  assert.equal(readPage("<body><nav>Menu</nav><main><p>Only this</p></main><p>Not this</p></body>", "https://x.com/").words, "Only this");
  assert.equal(readPage('<base href="/shop/"><main><a href="cakes">Cakes</a></main>', "https://x.com/").words, "[Cakes](/shop/cakes)");
  assert.equal(readPage("<body><header><h1>Cakes</h1></header><main><p>Order</p></main></body>", "https://x.com/").words, "# Cakes\nOrder", "a heading above main counts");
  const long = readPage("<p>" + "word ".repeat(9000) + "</p><p>end</p>", "https://x.com/");
  assert.deepEqual([long.complete, long.words.length], [false, 20_000]);
});

test("readPage leaves out what a visitor can't see, and keeps what a press opens", () => {
  const words = (html) => readPage(html, "https://x.com/").words;
  assert.equal(words("<main hidden>Coming soon</main><main>Open now</main>"), "Open now");
  assert.equal(words("<main><script>let a = 1</script></main><article>Open now</article>"), "Open now");
  assert.equal(words('<main><nav>Menu</nav><p>Cakes</p><p style="display: none">£1</p><p style="visibility:hidden">£2</p><footer>Us</footer></main>'), "Cakes");
  assert.equal(words('<button aria-controls="a">Do you deliver?</button><div id="a" hidden>Yes, in London.</div><button aria-controls="m">Ask</button><div id="m" role="dialog" hidden>Window</div>'),
    "[button: Do you deliver?]\nYes, in London.\n[button: Ask]");
  assert.equal(words("<blockquote>Lovely<footer>Ada</footer></blockquote>"), "Lovely\nAda");
});

test("readPage keeps addresses, choices and words as they are", () => {
  const words = (html) => readPage(html, "https://x.com/").words;
  assert.equal(words('<a href="https://x.com//store.example/path">Shop</a>'), "[Shop](https://x.com//store.example/path)");
  assert.equal(words('<a href="javascript:void(0)">Open</a>'), "[button: Open]");
  assert.equal(words('<a href="/terms"><h2>Terms</h2>Read before buying</a>'), "[Terms Read before buying](/terms)");
  assert.equal(words('<select name="plan"><option>Pro</option><option selected>Free tier</option></select><button><img alt="Checkout"></button>'), "(field: plan, set to Free tier) [button: Checkout]");
  const label = "word ".repeat(100).trim();
  assert.equal(words(`<a href="/a">${label}</a>`), `[${label}](/a)`, "a long link keeps all its words");
});

test("readPage says when words are missing, and stops in time", () => {
  assert.equal(readPage(`<p>${"a".repeat(20_000)}</p>`, "https://x.com/").complete, true);
  assert.equal(readPage(`<p>${"a".repeat(20_000)}</p><p>more</p>`, "https://x.com/").complete, false);
  const many = readPage(`<base href="/${"b".repeat(500)}/">${'<a href="c">d</a>'.repeat(20_000)}`, "https://x.com/");
  assert.deepEqual([many.complete, many.words.length], [false, 20_000]);
});

test("auditPage with text says why words are missing, and doesn't read a file as a page", async () => {
  const real = globalThis.fetch;
  const answer = (body, type = "text/html") => void (globalThis.fetch = async () => new Response(body, { headers: { "content-type": type } }));
  try {
    answer('<div id="root"></div><script src="/a.js"></script>');
    let r = await auditPage("https://x.com/", { text: true });
    assert.equal(r.text.complete, false);
    assert.match(r.text.missing, /JavaScript/);
    answer(`<h1>Cakes</h1><!--${"x".repeat(2_100_000)}-->`);
    r = await auditPage("https://x.com/", { text: true });
    assert.equal(r.text.complete, false);
    answer('{"price":53}', "application/json");
    r = await auditPage("https://x.com/p.json", { text: true });
    assert.deepEqual([r.text, r.score, r.findings.map((f) => f.id)], [undefined, null, ["content:not-a-page"]]);
  } finally {
    globalThis.fetch = real;
  }
});

test("words in elements without a space between them are counted one by one", () => {
  const html = "<html><body><h1><span>Starts with</span><span>ready data</span></h1><p>Two words</p><p>and <b>three</b> more</p><script>not these words</script></body></html>";
  assert.equal(analyzeHtml(html, { url: "https://x.com/" }).wordCount, 9);
});

test("decoration, hidden mail addresses and languages without spaces", () => {
  const html = '<html><body><img src="a.png" alt=""><img src="b.png"><a href="/cdn-cgi/l/email-protection#ab">[email protected]</a><a href="/shop">店</a><p>美味しいケーキの店です。</p></body></html>';
  const sig = analyzeHtml(html, { url: "https://x.com/" });
  assert.equal(sig.imagesMissingAlt, 1);
  assert.deepEqual(sig.links, ["https://x.com/shop"]);
  assert.ok(sig.wordCount >= 7, String(sig.wordCount));
});
