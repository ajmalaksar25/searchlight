import { FETCH_TIMEOUT_MS } from "./util/web.js";

/**
 * Google's own list of ranking updates (core, spam, Discover), from the feed behind status.search.google.com.
 * Traffic that moved while one was rolling out may have moved because of it, so every before/after says so.
 */
const FEED = "https://status.search.google.com/incidents.json";
const PAGE = "https://status.search.google.com/";
const KEEP_MS = 6 * 3_600_000;

export interface RankingUpdate {
  name: string;
  status: "announced" | "rolling out" | "complete";
  released?: string; // YYYY-MM-DD; absent while only announced
  completed?: string;
  about: string; // Google's own words
  url: string;
}

interface Incident {
  external_desc?: string;
  service_name?: string;
  end?: string | null;
  uri?: string;
  updates?: { when: string; text: string }[];
}

const RELEASED = /^\s*released\b/i;

/** The feed's `begin` is the announcement when Google gave notice, so the release date comes from the update texts. */
function releaseDay(i: Incident): string | undefined {
  const said = i.updates?.filter((u) => RELEASED.test(u.text)).sort((a, b) => a.when.localeCompare(b.when))[0];
  if (!said) return undefined;
  const named = said.text.match(/^[^.]*? on ([A-Z][a-z]+ \d{1,2}, \d{4})/)?.[1]; // "Released the ... on December 2, 2026."
  const day = named ? Date.parse(`${named} UTC`) : NaN;
  return Number.isNaN(day) ? said.when.slice(0, 10) : new Date(day).toISOString().slice(0, 10);
}

/** Newest first. Serving and indexing outages in the same feed are left out. */
export function parseRankingUpdates(feed: unknown): RankingUpdate[] {
  if (!Array.isArray(feed)) throw new Error("Google's status feed has an unexpected shape");
  const updates = (feed as Incident[])
    .filter((i) => i.service_name === "Ranking" && i.external_desc)
    .map((i): RankingUpdate => {
      const completed = i.end?.slice(0, 10);
      const released = releaseDay(i);
      const first = [...(i.updates ?? [])].sort((a, b) => a.when.localeCompare(b.when))[0];
      return {
        name: i.external_desc!,
        status: completed ? "complete" : released ? "rolling out" : "announced",
        ...(released && { released }),
        ...(completed && { completed }),
        about: (first?.text ?? "").replace(/\s*<https?:[^>]*>/g, "").split("\n")[0].slice(0, 400),
        url: PAGE + (i.uri ?? ""),
      };
    });
  return updates.sort((a, b) => (b.released ?? "9999").localeCompare(a.released ?? "9999"));
}

let kept: { at: number; updates: RankingUpdate[] } | null = null;

export async function rankingUpdates(): Promise<RankingUpdate[]> {
  if (kept && Date.now() - kept.at < KEEP_MS) return kept.updates;
  const res = await fetch(FEED, { headers: { "User-Agent": "searchlight" }, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS / 3) });
  if (!res.ok) throw new Error(`Google's status feed answered HTTP ${res.status}`);
  kept = { at: Date.now(), updates: parseRankingUpdates(await res.json()) };
  return kept.updates;
}

/** Updates that were rolling out on any day from `start` to `end` (YYYY-MM-DD). */
export function updatesDuring(updates: RankingUpdate[], start: string, end: string): RankingUpdate[] {
  return updates.filter((u) => u.released && u.released <= end && (u.completed ?? "9999") >= start);
}

export interface UpdateCaveat {
  rankingUpdates?: Pick<RankingUpdate, "name" | "released" | "completed">[];
  caution?: string;
}

/** What to add to a before/after for these days. Empty when nothing rolled out; never fails the comparison itself. */
export async function updateCaveat(start: string, end: string, earlier?: { startDate: string; endDate: string }): Promise<UpdateCaveat> {
  let hits: RankingUpdate[];
  try {
    const updates = await rankingUpdates();
    hits = updatesDuring(updates, start, end);
    if (earlier) hits = [...new Set([...hits, ...updatesDuring(updates, earlier.startDate, earlier.endDate)])];
  } catch {
    return { caution: "Google's list of ranking updates could not be read, so an update in these days would not show here." };
  }
  if (hits.length === 0) return {};
  return {
    rankingUpdates: hits.map(({ name, released, completed }) => ({ name, released, completed })),
    caution:
      `Google was rolling out ${new Intl.ListFormat("en").format(hits.map((u) => `the ${u.name}`))} in these days. ` +
      "Traffic may have moved because of that, so don't credit or blame your own changes for all of it.",
  };
}
