import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { analyzeHtml } from "../dist/audit.js";

const dates = (...blocks) => analyzeHtml(blocks.map((b) => `<script type="application/ld+json">${JSON.stringify(b)}</script>`).join(""), { url: "https://x.com/" }).schemaDates;
const one = (value, type = "BlogPosting", field = "dateModified") => dates({ "@type": type, [field]: value })[0];

test("the date from Google's own warning mail is found, with the value to paste", () => {
  assert.deepEqual(dates({ "@context": "https://schema.org", "@type": "ProfilePage", dateModified: "2027-01-01", mainEntity: { "@type": "Person", name: "A" } }), [
    { where: "ProfilePage dateModified", value: "2027-01-01", problem: "no time and no time zone", use: "2027-01-01T12:00:00+00:00" },
  ]);
  assert.equal(one("2027-01-01T08:00:00").use, "2027-01-01T08:00:00+00:00");
  assert.equal(one("2027-01-01T08:00").use, "2027-01-01T08:00:00+00:00");
});

test("complete dates are left alone", () => {
  for (const v of ["2027-01-01T00:00:00Z", "2027-01-01T08:00+05:30", "2027-01-01T08:00:00.123+00:00", "2027-01-01T08:00:00+0530", "2027-01-01T08:00+0530", " 2024-02-29T08:00:00-05:00 "]) assert.equal(one(v), undefined, v);
});

test("dates that do not exist or are not ISO 8601 are found", () => {
  for (const v of ["2027-02-30", "2027-13-01T00:00:00Z", "January 1, 2027", "01/02/2027", "2027-01-01 08:00:00", "-0001-11-30T00:00:00+00:00", "2027", "20270101"]) assert.match(one(v)?.problem ?? "", /ISO 8601/, v);
  assert.equal(one("").problem, "empty");
  assert.equal(one("May 29, 2025").use, "2025-05-29T12:00:00+00:00");
  assert.equal(one("29 May 2025", "Recipe", "datePublished").use, "2025-05-29");
  assert.equal(one("2027-01-01 08:00:00").use, "2027-01-01T08:00:00+00:00");
  assert.equal(one("2027-01-01 08:00:00+05:30").use, "2027-01-01T08:00:00+05:30");
  for (const v of ["01/02/2027", "Foo 31, 2027", "2027-02-30 08:00:00", "February 29, 2025", "31 April 2026"]) assert.match(one(v).use, /^a date like/, v);
});

test("a bare day is fine where Google accepts it, a date that does not exist is not", () => {
  for (const [type, field] of [["Event", "startDate"], ["JobPosting", "datePosted"], ["Recipe", "datePublished"]]) {
    assert.equal(one("2027-01-01", type, field), undefined, type);
    assert.equal(one("2027-01-01T19:00", type, field), undefined, type);
    assert.match(one("2027-02-30", type, field).problem, /ISO 8601/);
  }
  assert.equal(one("2027-01-01", "Organization", "foundingDate"), undefined);
  assert.equal(one("2027-01-01", "toString", "length"), undefined);
});

test("nested items are read, and the same mistake counts once", () => {
  const comments = Array.from({ length: 500 }, () => ({ "@type": "Comment", datePublished: "2026-01-01" }));
  const found = dates({ "@graph": [{ "@type": ["Article", "TechArticle"], datePublished: "2026-01-01", comment: comments, video: { "@type": "VideoObject", uploadDate: "2026-01-01" } }] });
  assert.deepEqual(found.map((f) => f.where), ["Article datePublished", "VideoObject uploadDate", "Comment datePublished"]);
  const live = dates({ "@type": "VideoObject", uploadDate: "2027-01-01T08:00:00Z", publication: { "@type": "BroadcastEvent", startDate: "2027-01-01", endDate: "2027-01-01T09:00:00Z" } });
  assert.deepEqual(live.map((f) => f.where), ["BroadcastEvent startDate"]);
});

test("odd structured data never breaks the page check", () => {
  for (const v of [null, 5, "x", [], [null], { "@type": null }, { "@type": ["Article", 5], datePublished: 20270101 }, { "@type": "Article", datePublished: null, dateModified: ["2027-01-01"] }]) assert.deepEqual(dates(v), []);
  assert.equal(one("x".repeat(5000)).value.length, 60);
  assert.deepEqual(dates({ "@type": Array(200_000).fill("Thing") }), []);
});

test("only what Google requires is called missing", () => {
  const issues = (b) => analyzeHtml(`<script type="application/ld+json">${JSON.stringify(b)}</script>`, { url: "https://x.com/" }).schemaIssues;
  assert.deepEqual(issues({ "@type": "Article" }), []);
  assert.deepEqual(issues({ "@type": "ProfilePage" }), ['ProfilePage is missing "mainEntity"']);
  assert.deepEqual(issues({ "@type": "ProfilePage", mainEntity: { "@type": "Person" } }), ['ProfilePage is missing the "name" in "mainEntity"']);
  assert.deepEqual(issues({ "@type": "ProfilePage", mainEntity: { "@id": "#me" } }), []);
  assert.deepEqual(issues({ "@type": "ProfilePage", mainEntity: { "@type": "Person", alternateName: "@alex" } }), []);
});

test("the site audit lists the pages with the value and the correction, and an older crawl is not proof of a new mistake", async () => {
  process.env.SEARCHLIGHT_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "sl-dates-"));
  const { writeSiteJson } = await import("../dist/cache.js");
  const { siteAudit, siteAuditRule, ruleChanges } = await import("../dist/siteaudit.js");
  const site = "https://dates.example/";
  const page = (p, more) => [site + p, { url: site + p, finalUrl: site + p, status: 200, contentType: "text/html", title: p, metaDescription: "d", redirectChain: [], internalLinks: [], hreflang: [], schemaInvalid: 0, ...more }];
  const wrong = dates({ "@type": "ProfilePage", dateModified: "2027-01-01" });
  writeSiteJson(site, "crawl.json", Object.fromEntries([page("", { schemaDates: wrong }), page("good", { schemaDates: [] }), page("old", {})]));
  const finding = siteAudit(site).findings.find((f) => f.id === "schema:dates");
  assert.equal(finding.severity, "info");
  assert.deepEqual(finding.sampleUrls, [site]);
  assert.ok(JSON.stringify(siteAuditRule(site, "schema:dates")).includes('"problem":"no time and no time zone"'));
  const crawl = (extra) => ({ records: Object.fromEntries([page("", extra)]), done: true });
  const change = ruleChanges(site, crawl({}), crawl({ schemaDates: wrong })).find((c) => c.rule === "schema:dates");
  assert.equal(change.new, 0);
  assert.equal(change.notCheckedBefore, 1);
  assert.match(finding.technical, /ProfilePage dateModified is "2027-01-01", use 2027-01-01T12:00:00\+00:00/);
});
