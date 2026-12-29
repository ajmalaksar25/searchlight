import fs from "node:fs";
import { env, KEYS_PATH, writeJson } from "./config.js";

/**
 * PageSpeed Insights / CrUX API keys. Unlike the Searchlight OAuth client these are
 * project-level API keys (not user consent), so they are resolved the same way
 * as the OAuth client: an explicit env var wins, then the key the user saved,
 * then a file bundled with the package (gitignored in source). See SPEC §10.
 */
interface BundledKeys {
  pagespeedApiKey?: string;
  cruxApiKey?: string;
}

function readKeys(file: string | URL): BundledKeys {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return {};
  }
}

const savedKeys = (): BundledKeys => ({ ...readKeys(new URL("../bundled-keys.json", import.meta.url)), ...readKeys(KEYS_PATH) });

const KEY = /^[\w-]{30,}$/;

export function savePagespeedKey(key: string): void {
  if (!KEY.test(key)) throw new Error("That does not look like a Google API key (about 39 letters and digits, usually starting with AIza).");
  writeJson(KEYS_PATH, { ...readKeys(KEYS_PATH), pagespeedApiKey: key }, 0o600);
}

/** Google gives no page speed results without a key, but the key is free and takes no Google sign-in. */
export const PAGESPEED_STEPS = [
  "Google needs a free key to measure page speed (about 2 minutes, no card):",
  "1. Open https://developers.google.com/speed/docs/insights/v5/get-started and press \"Get a Key\".",
  "2. Copy the key into Searchlight's settings in Claude Desktop (PageSpeed key), or run `searchlight pagespeed-key <key>`.",
  "3. Restart the app, then ask again.",
  "Until then, https://pagespeed.web.dev measures one page at a time in the browser, without a key.",
].join("\n");

/** A key from the settings, unless what is there cannot be one: an option left empty can arrive as "false". */
const envKey = (name: string) => [env(name)].find((v) => v && !/^(true|false|null|undefined)$/i.test(v));

/** PageSpeed Insights API key. */
export function pagespeedApiKey(): string | undefined {
  return envKey("PAGESPEED_API_KEY") || savedKeys().pagespeedApiKey || undefined;
}

/** CrUX API key; the PageSpeed key works for it too. */
export function cruxApiKey(): string | undefined {
  return envKey("CRUX_API_KEY") || savedKeys().cruxApiKey || pagespeedApiKey();
}
