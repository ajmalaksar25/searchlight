import fs from "node:fs";
import path from "node:path";
import { siteDir, writeJson } from "./config.js";

/**
 * Generic per-site cache IO + a daily quota ledger.
 *
 * Each property gets a folder under ~/.searchlight/sites/<hash>/ holding small JSON
 * files (candidates.json, coverage.json, quota.json, meta.json). The coverage
 * crawler (coverage.ts) is the main client.
 */
export function readSiteJson<T>(siteUrl: string, file: string, fallback: T): T {
  try {
    return JSON.parse(fs.readFileSync(path.join(siteDir(siteUrl), file), "utf8")) as T;
  } catch {
    return fallback;
  }
}

export function writeSiteJson(siteUrl: string, file: string, data: unknown): void {
  writeJson(path.join(siteDir(siteUrl), file), data);
}

function todayUTC(): string {
  return new Date().toISOString().slice(0, 10);
}

/** URL Inspection calls used today for this property (resets at UTC midnight). */
export function quotaUsedToday(siteUrl: string): number {
  const q = readSiteJson<Record<string, number>>(siteUrl, "quota.json", {});
  return q[todayUTC()] ?? 0;
}

const LEFT_BEHIND_MS = 5000; // by a copy that was stopped halfway
const GIVE_UP_MS = 8000;

/** Do something no other running copy of Searchlight may do at the same moment. It must be quick. */
export function alone<T>(siteUrl: string, name: string, work: () => T): T {
  const lock = path.join(siteDir(siteUrl), `${name}.lock`);
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  const start = Date.now();
  for (;;) {
    try {
      fs.mkdirSync(lock);
      break;
    } catch (e) {
      // Windows says EPERM while another copy is just removing it.
      if (!["EEXIST", "EPERM"].includes((e as NodeJS.ErrnoException).code ?? "") || !fs.existsSync(path.dirname(lock))) throw e;
      if (Date.now() - start > GIVE_UP_MS) {
        throw new Error(`Could not get hold of ${lock}. Check that this folder can be written to and that no other copy of Searchlight hangs, then try again.`, { cause: e });
      }
      try {
        const since = fs.statSync(lock, { throwIfNoEntry: false })?.mtimeMs;
        if (since !== undefined && Date.now() - since > LEFT_BEHIND_MS) fs.rmSync(lock, { recursive: true, force: true });
      } catch {
        /* the next try decides */
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
    }
  }
  try {
    return work();
  } finally {
    fs.rmSync(lock, { recursive: true, force: true });
  }
}

/**
 * Take up to `n` URL Inspection calls from today's per-property quota, before making them, and say how many there were
 * left to take. Checking and taking is one step, so calls that run side by side, also in two running copies,
 * cannot use the same one.
 */
export function takeQuota(siteUrl: string, n: number, limit: number): number {
  return alone(siteUrl, "quota", () => {
    const granted = Math.max(0, Math.min(n, limit - quotaUsedToday(siteUrl)));
    if (granted) addQuota(siteUrl, granted);
    return granted;
  });
}

/** Record `n` URL Inspection calls against today's per-property quota. */
export function addQuota(siteUrl: string, n: number): void {
  const q = readSiteJson<Record<string, number>>(siteUrl, "quota.json", {});
  const day = todayUTC();
  q[day] = (q[day] ?? 0) + n;
  // keep the ledger small: drop entries older than ~10 days
  for (const k of Object.keys(q)) {
    if (k < day && Date.parse(day) - Date.parse(k) > 10 * 86400000) delete q[k];
  }
  writeSiteJson(siteUrl, "quota.json", q);
}
