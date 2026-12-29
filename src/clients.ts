import { cleanHost, siteName } from "./util/web.js";
import { alone, readSiteJson, writeSiteJson } from "./cache.js";

/**
 * What Searchlight remembers about one client: who the report is for, what counts as a result for that business, and
 * the work done. Kept per site, so one client's name or goals can never end up in another's report.
 */
export interface ClientProfile {
  client?: string;
  preparedBy?: string;
  accent?: string; // the client's brand colour, #rrggbb
  gaPropertyId?: string;
  /** Words that mean the searcher already knew the business, e.g. its name and common misspellings. */
  brandTerms?: string[];
  /** Analytics key events that are a result for this business, with the words the client uses for them. */
  goals?: { event: string; label: string }[];
  notes?: string;
}

export interface WorkEntry {
  date: string; // YYYY-MM-DD
  what: string;
  url?: string;
}

/**
 * One client whichever way the site is written: sc-domain:a.com, host:a.com, https://a.com/ and https://www.a.com/ are the
 * same business. Its shop on shop.a.com can be a client of its own: host:shop.a.com.
 */
function clientKey(siteUrl: string): string {
  const address = siteUrl.replace(/^sc-domain:|^host:|^https?:\/\//i, "").replace(/^www\./i, "").replace(/\/+$/, "");
  const [host, ...path] = address.split("/");
  return `client:${[host.toLowerCase(), ...path].join("/")}`;
}

const PROFILE = "client.json";
const WORK = "work.json";

export const loadProfile = (siteUrl: string): ClientProfile => readSiteJson<ClientProfile>(clientKey(siteUrl), PROFILE, {});

/** Change only what is given. An empty value ("" or []) forgets that field. */
export function saveProfile(siteUrl: string, change: ClientProfile): ClientProfile {
  const given = Object.fromEntries(Object.entries(change).filter(([, v]) => v !== undefined));
  return alone(clientKey(siteUrl), "client", () => {
    const merged = { ...loadProfile(siteUrl), ...given };
    const profile = Object.fromEntries(Object.entries(merged).filter(([, v]) => v.length)) as ClientProfile;
    writeSiteJson(clientKey(siteUrl), PROFILE, profile);
    return profile;
  });
}

export const loadWork = (siteUrl: string): WorkEntry[] => readSiteJson<WorkEntry[]>(clientKey(siteUrl), WORK, []);

export function addWork(siteUrl: string, entries: WorkEntry[]): WorkEntry[] {
  return alone(clientKey(siteUrl), "client", () => {
    const known = loadWork(siteUrl);
    const fresh = entries.filter((e) => !known.some((k) => k.date === e.date && k.what === e.what));
    const all = [...known, ...fresh].sort((a, b) => a.date.localeCompare(b.date));
    writeSiteJson(clientKey(siteUrl), WORK, all);
    return all;
  });
}

export function removeWork(siteUrl: string, entry: Pick<WorkEntry, "date" | "what">): WorkEntry[] {
  return alone(clientKey(siteUrl), "client", () => {
    const all = loadWork(siteUrl);
    const kept = all.filter((e) => !(e.date === entry.date && e.what === entry.what));
    if (kept.length === all.length) throw new Error("No entry with that date and text. work_log without entries lists them.");
    writeSiteJson(clientKey(siteUrl), WORK, kept);
    return kept;
  });
}

/**
 * The work done in a period. The log is shared with the whole domain, so a report on one site leaves out what was done to
 * a page of its neighbour. With www or without is the same site.
 */
export function workDuring(siteUrl: string, start: string, end: string): WorkEntry[] {
  const host = siteUrl.startsWith("sc-domain:") ? null : cleanHost(siteUrl.replace(/^host:/, ""));
  return loadWork(siteUrl).filter((e) => e.date >= start && e.date <= end && (!e.url || !host || cleanHost(e.url) === host));
}

const squash = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[^\p{L}\p{N}]/gu, "");

/** The brand words to use: the saved ones, or else the domain's own name, which is a guess worth confirming. */
export function brandTerms(siteUrl: string, profile = loadProfile(siteUrl)): { terms: string[]; guessed: boolean } {
  if (profile.brandTerms?.length) return { terms: profile.brandTerms, guessed: false };
  const host = siteName(siteUrl).split("/")[0].replace(/^www\./, "");
  const name = host.split(".")[0];
  return { terms: name.length >= 4 ? [name] : [], guessed: true };
}

const words = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[\p{M}'’]/gu, "").match(/[\p{L}\p{N}]+/gu) ?? [];
const UNSPACED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}]/u; // written without spaces

/**
 * "harbour street bakery hours" is a brand search for "harbourstreetbakery": spaces and accents don't count. Whole words
 * do, so the brand "Art" is not in "party supplies". A name of several words may run on: "harbourstreetbakery".
 */
export function isBrand(query: string, terms: string[]): boolean {
  const typed = words(query);
  return terms.some((term) => {
    const name = squash(term);
    if (!name) return false;
    if (UNSPACED.test(term)) return squash(query).includes(name);
    const runsOn = words(term).length > 1;
    return typed.some((_, i) => {
      let joined = "";
      for (let j = i; j < typed.length && joined.length < name.length; j++) joined += typed[j];
      return joined === name || (runsOn && joined.startsWith(name));
    });
  });
}
