import { randomBytes } from "node:crypto";
import { readSiteJson, writeSiteJson } from "./cache.js";
import { boundaryFor } from "./crawl.js";
import { FETCH_TIMEOUT_MS, PAGE_LIMIT, readText } from "./util/web.js";

/**
 * IndexNow tells Bing and the other engines in the scheme which URLs changed, so they need not wait for a recrawl.
 * Google does not take part. Ownership is a key in a text file on the site, so no account is needed.
 * https://www.indexnow.org/documentation
 */
const ENDPOINT = "https://api.indexnow.org/indexnow"; // passes the URLs on to every participating engine
const MAX_URLS = 10_000;

const MEANING: Record<number, string> = {
  200: "Received. That is not a promise to index them.",
  202: "Received. The engines still have to check the key file.",
  400: "Refused: the request was not valid.",
  403: "Refused: the engines could not confirm the key file. Is it reachable without a login or a bot check?",
  422: "Refused: a URL is not on this host, or the key does not fit.",
  429: "Refused: too many requests. Wait before you send more, and send only URLs that changed.",
};

function keyFor(siteUrl: string): string {
  const saved = readSiteJson<{ key?: string }>(siteUrl, "indexnow.json", {}).key;
  if (saved) return saved;
  const key = randomBytes(16).toString("hex");
  writeSiteJson(siteUrl, "indexnow.json", { key });
  return key;
}

async function keyIsLive(keyUrl: string, key: string): Promise<boolean> {
  try {
    const res = await fetch(keyUrl, { redirect: "manual", signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    return res.status === 200 && (await readText(res, PAGE_LIMIT)).text.trim() === key;
  } catch {
    return false;
  }
}

/** Submit changed URLs. Until the key file is live, sends nothing and returns the file to publish. */
export async function submitIndexNow(siteUrl: string, urls: string[]) {
  const list = [...new Set(urls)];
  const onSite = boundaryFor(siteUrl);
  const foreign = list.filter((u) => !onSite(u));
  if (foreign.length) throw new Error(`Not part of ${siteUrl}: ${foreign.slice(0, 5).join(", ")}`);
  const origins = new Set(list.map((u) => new URL(u).origin));
  if (origins.size !== 1) throw new Error(`Send one host at a time, this list has: ${[...origins].join(", ") || "none"}`);
  if (list.length > MAX_URLS) throw new Error(`At most ${MAX_URLS} URLs per call.`);

  const [origin] = origins;
  const key = keyFor(siteUrl);
  const keyUrl = `${origin}/${key}.txt`;
  if (!(await keyIsLive(keyUrl, key))) {
    return {
      submitted: 0,
      status: "key_file_needed",
      keyFile: { url: keyUrl, content: key },
      nextStep: `Nothing was sent. Publish a plain text file at ${keyUrl} that holds only the key (in most frameworks: public/${key}.txt), deploy, then call this again. It is needed once per host.`,
    };
  }
  const res = await fetch(ENDPOINT, {
    method: "POST",
    headers: { "Content-Type": "application/json; charset=utf-8" },
    body: JSON.stringify({ host: new URL(origin).host, key, urlList: list }),
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  const accepted = res.status === 200 || res.status === 202;
  return {
    submitted: accepted ? list.length : 0,
    status: accepted ? "received" : "refused",
    httpStatus: res.status,
    meaning: MEANING[res.status] ?? "Unexpected answer; try again later.",
  };
}
