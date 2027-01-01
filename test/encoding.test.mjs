import { test } from "node:test";
import assert from "node:assert/strict";
import { readText } from "../dist/util/web.js";

const read = async (bytes, type = "text/html", limit = 1e6) => (await readText(new Response(new Blob([bytes]).stream(), { headers: { "content-type": type } }), limit)).text;
const cyrillic = Uint8Array.from([0xd2, 0xee, 0xf0, 0xf2]); // "Торт" in windows-1251
const join = (...parts) => Buffer.concat(parts.map((part) => Buffer.from(part)));

test("a page is read in the encoding it is sent in", async () => {
  assert.match(await read(cyrillic, "text/html; charset=windows-1251"), /Торт/);
  assert.match(await read(join('<meta charset="windows-1251"><title>', cyrillic)), /Торт/);
  assert.match(await read(join('<meta charset="unicode"><title>Cafés')), /Cafés/, "a page that names UTF-16 and isn't");
  assert.match(await read(join([0xef, 0xbb, 0xbf], "Cafés"), "text/html; charset=windows-1252"), /^Cafés/);
  assert.match(await read(join("Cafés"), "text/html; charset=nonsense"), /Cafés/);
  assert.equal(await read(new Uint8Array()), "");
});

test("letters survive at the edges of parts and of the limit", async () => {
  const text = "é".repeat(5000), bytes = Buffer.from(text);
  const parts = new ReadableStream({ start(c) { for (let i = 0; i < bytes.length; i += 777) c.enqueue(new Uint8Array(bytes.subarray(i, i + 777))); c.close(); } });
  assert.equal((await readText(new Response(parts), 1e6)).text, text);
  assert.deepEqual([(await readText(new Response(bytes), 1000)).text.length, (await readText(new Response(bytes), 1000)).cut], [500, true]);
});
