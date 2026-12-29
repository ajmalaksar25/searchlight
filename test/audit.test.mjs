import { test } from "node:test";
import assert from "node:assert/strict";
import { analyzeHtml, fixFor } from "../dist/audit.js";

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
