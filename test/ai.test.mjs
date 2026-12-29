import { test } from "node:test";
import assert from "node:assert/strict";
import { blockedCrawlers } from "../dist/aicrawlers.js";
import { hidesFromAi } from "../dist/audit.js";

test("blocking training crawlers is not reported as leaving AI answers", () => {
  const r = blockedCrawlers("User-agent: GPTBot\nUser-agent: ClaudeBot\nUser-agent: Google-Extended\nDisallow: /");
  assert.deepEqual(r.search, []);
  assert.equal(r.training.length, 3);
  assert.equal(r.googleBlocked, false);
});

test("a crawler without its own group follows the * group", () => {
  const r = blockedCrawlers("User-agent: *\nDisallow: /\n\nUser-agent: Googlebot\nUser-agent: OAI-SearchBot\nAllow: /");
  assert.equal(r.googleBlocked, false);
  assert.ok(!r.search.some((n) => n.includes("OAI-SearchBot")));
  assert.ok(r.search.some((n) => n.includes("PerplexityBot")));
  assert.equal(blockedCrawlers("User-agent: *\nDisallow: /").googleBlocked, true);
  assert.deepEqual(blockedCrawlers("User-agent: *\nDisallow: /admin"), { googleBlocked: false, search: [], training: [] });
});

test("nosnippet and max-snippet:0 keep a page out of AI answers, other limits do not", () => {
  const page = (metaRobots, xRobotsTag = null) => hidesFromAi({ metaRobots, xRobotsTag });
  for (const v of ["nosnippet", "index, NOSNIPPET", "max-snippet:0", "max-snippet: 0, follow"]) assert.ok(page(v), v);
  assert.ok(page(null, "nosnippet"));
  for (const v of [null, "index, follow", "max-snippet:-1", "max-snippet:50", "max-image-preview:large"]) assert.ok(!page(v), String(v));
});
