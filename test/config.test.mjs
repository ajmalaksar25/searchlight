import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import "../test-support/fake-google.cjs"; // a temporary SEARCHLIGHT_HOME

const { resolveAlias, normalizeSite, defaultSite, siteDir } = await import("../dist/config.js");

const cfg = {
  defaultSite: undefined,
  sites: [
    { alias: "blog", siteUrl: "sc-domain:example.com" },
    { alias: "shop", siteUrl: "https://shop.example.com/" },
  ],
};

test("resolveAlias maps a known alias to its property", () => {
  assert.equal(resolveAlias("blog", cfg), "sc-domain:example.com");
});

test("resolveAlias is case-insensitive", () => {
  assert.equal(resolveAlias("BLOG", cfg), "sc-domain:example.com");
});

test("resolveAlias passes through a non-alias unchanged", () => {
  assert.equal(resolveAlias("https://other.example/", cfg), "https://other.example/");
});

test("a site can be typed the way people write it", () => {
  for (const typed of ["example.com", "www.Example.com", "example.com/", " sc-domain:Example.com "]) {
    assert.equal(normalizeSite(typed), "sc-domain:example.com", typed);
  }
  assert.equal(normalizeSite("https://example.com"), "https://example.com/");
  assert.equal(normalizeSite("example.com/blog/"), "https://example.com/blog/");
  assert.equal(normalizeSite("sc-creator-profile:abc"), "sc-creator-profile:abc");
  assert.throws(() => resolveAlias("blgo", cfg), /not a site or a saved alias.*blog, shop/);
});

test("defaultSite prefers config over nothing", () => {
  assert.equal(defaultSite({ defaultSite: "sc-domain:a.com", sites: [] }), "sc-domain:a.com");
});

test("siteDir is stable and namespaced per property", () => {
  assert.equal(siteDir("sc-domain:example.com"), siteDir("sc-domain:example.com"));
  assert.notEqual(siteDir("sc-domain:example.com"), siteDir("https://shop.example.com/"));
});

test("a site saved by 0.1 without its slash keeps its crawls and snapshots", () => {
  const old = siteDir("https://legacy.test"); // the folder 0.1 used
  assert.notEqual(siteDir("https://legacy.test/"), old);
  fs.mkdirSync(old, { recursive: true });
  assert.equal(siteDir("https://legacy.test/"), old);
});

test("host: names one site, with or without www, however it is typed", () => {
  for (const typed of ["host:example.com", "HOST:www.Example.com", "host:https://www.example.com/blog?x=1"]) {
    assert.equal(normalizeSite(typed), "host:example.com", typed);
  }
  assert.notEqual(siteDir("host:example.com"), siteDir("sc-domain:example.com"));
});
