// Before and after for pages that depend on another address: moved, linked, or sharing a title.
import { test } from "node:test";
import assert from "node:assert/strict";
import { blocked, full, own, twice } from "../test-support/one-site.mjs";

test("a broken link is new only when a page read before gained it", async () => {
  const u = "https://hidden.test/";
  const home = (more = "") => full(`<a href="/a">a</a>${more}` + own(u));
  const a = full('<a href="/missing">m</a>' + own(u + "a"));
  const r = await twice("host:hidden.test", { [u]: home(), [u + "a"]: { status: 503 } }, { [u]: home(), [u + "a"]: a });
  assert.deepEqual(r.get("status:4xx"), { rule: "status:4xx", fixed: 0, new: 0, stillOpen: 0, notCheckedBefore: 1 });
  const added = await twice("host:hidden.test", { [u]: home(), [u + "a"]: full(own(u + "a")) }, { [u]: home(), [u + "a"]: a });
  assert.equal(added.get("status:4xx").new, 1);
});

test("a page that moved with its problem, or is no longer judged, is not fixed", async () => {
  const u = "https://moved.test/";
  const home = (to) => full(`<a href="${to}">x</a>` + own(u));
  const bare = "<meta name='description' content='d'><h1>x</h1>";
  const to = (path) => ({ status: 301, headers: { location: u + path } });
  const same = await twice("host:moved.test", { [u]: home("/old"), [u + "old"]: bare + own(u + "old") }, { [u]: home("/old"), [u + "old"]: to("new"), [u + "new"]: bare + own(u + "new") });
  assert.deepEqual(same.get("title:missing"), { rule: "title:missing", fixed: 0, new: 0, stillOpen: 1 });
  const better = await twice("host:moved.test", { [u]: home("/old"), [u + "old"]: bare + own(u + "old") }, { [u]: home("/old"), [u + "old"]: to("new"), [u + "new"]: full(own(u + "new")) });
  assert.equal(better.get("title:missing").fixed, 1);
  const hidden = await twice("host:moved.test", { [u]: home("/old"), [u + "old"]: bare + own(u + "old") }, { [u]: home("/old"), [u + "old"]: '<meta name="robots" content="noindex">' + bare + own(u + "old") });
  assert.equal(hidden.get("title:missing").notRecrawled, 1);
});

test("a shared title is only fixed when the other page was read too", async () => {
  const u = "https://twins.test/";
  const pages = { [u]: full('<a href="/a">a</a><a href="/b">b</a>' + own(u)), [u + "a"]: full(own(u + "a"), "Same"), [u + "b"]: full(own(u + "b"), "Same") };
  const shut = await twice("host:twins.test", pages, { ...pages, [u + "robots.txt"]: blocked("/b") });
  assert.deepEqual(shut.get("dup:titles"), { rule: "dup:titles", fixed: 0, new: 0, stillOpen: 0, notRecrawled: 2 });
  const fixed = await twice("host:twins.test", pages, { ...pages, [u + "b"]: full(own(u + "b"), "Other") });
  assert.equal(fixed.get("dup:titles").fixed, 2);
});

test("a dead address that is now a stop on the way to another dead one is not fixed", async () => {
  const u = "https://stops.test/";
  const page = { [u]: full('<a href="/a">a</a>' + own(u)) };
  const to = (path) => ({ status: 301, headers: { location: u + path } });
  const r = await twice("host:stops.test", { ...page, [u + "a"]: full('<a href="/b">b</a>' + own(u + "a")) }, { ...page, [u + "a"]: to("b"), [u + "b"]: to("c") });
  assert.equal(r.get("status:4xx").fixed, 0);
});

test("an address that fails in another way is not fixed", async () => {
  const u = "https://worse.test/";
  const page = { [u]: full('<a href="/x">x</a>' + own(u)) };
  const r = await twice("host:worse.test", { ...page, [u + "x"]: { status: 404 } }, { ...page, [u + "x"]: { status: 503 } });
  assert.equal(r.get("status:4xx").fixed, 0);
  assert.equal(r.get("status:4xx").notRecrawled, 1);
});
