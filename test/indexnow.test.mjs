import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

createRequire(import.meta.url)("../test-support/fake-google.cjs"); // a throwaway home folder
const { submitIndexNow } = await import("../dist/indexnow.js");
const realFetch = globalThis.fetch;
afterEach(() => (globalThis.fetch = realFetch));

const site = "sc-domain:example.com";
const pages = ["https://example.com/a", "https://example.com/b", "https://example.com/a"];

/** Stand-in for the site and for IndexNow; `keyFile` is what the site serves. */
function web(keyFile, status = 200) {
  const posts = [];
  globalThis.fetch = async (url, init) => {
    if (init?.method === "POST") return posts.push({ url, body: JSON.parse(init.body) }), new Response("", { status });
    const body = keyFile(url);
    return new Response(body ?? "", { status: body == null ? 404 : 200 });
  };
  return posts;
}
const correctKey = (url) => new URL(url).pathname.slice(1, -".txt".length);

test("nothing is sent until the key file is live, and the key stays the same", async () => {
  const posts = web(() => null);
  const first = await submitIndexNow(site, pages);
  assert.equal(first.status, "key_file_needed");
  assert.match(first.keyFile.content, /^[a-f0-9]{32}$/);
  assert.equal(first.keyFile.url, `https://example.com/${first.keyFile.content}.txt`);
  web(() => "<html>soft 404</html>");
  assert.deepEqual((await submitIndexNow(site, pages)).keyFile, first.keyFile);
  assert.equal(posts.length, 0);
});

test("changed pages are sent once each", async () => {
  const posts = web(correctKey);
  assert.equal((await submitIndexNow(site, pages)).submitted, 2);
  assert.equal(posts[0].body.host, "example.com");
  assert.deepEqual(posts[0].body.urlList, pages.slice(0, 2));
});

test("a refusal is not reported as success", async () => {
  web(correctKey, 403);
  const r = await submitIndexNow(site, pages);
  assert.equal(r.submitted, 0);
  assert.equal(r.status, "refused");
});

test("other people's URLs and mixed hosts are refused", async () => {
  const posts = web(correctKey);
  await assert.rejects(submitIndexNow(site, ["https://other.com/"]), /Not part of/);
  await assert.rejects(submitIndexNow(site, ["https://example.com/", "https://blog.example.com/"]), /one host/);
  assert.equal(posts.length, 0);
});
