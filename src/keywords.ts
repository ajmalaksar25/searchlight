import { loadCrawl } from "./crawl.js";
import { FETCH_TIMEOUT_MS } from "./util/web.js";

/**
 * What people type into Google around a topic, and whether a page of the site already answers it. The phrases come
 * from Google's autocomplete. That endpoint is public but undocumented, so it can change or refuse requests, and it
 * gives no search volumes: a phrase in the list is one Google suggests, which says nothing about how often it is searched.
 */
const SUGGEST_URL = "https://suggestqueries.google.com/complete/search";
const CONCURRENCY = 4;

export interface KeywordIdea {
  phrase: string;
  seeds: string[];
  countries: string[];
  /** The crawled page whose title and address hold every word of the phrase; null means no page targets it. */
  coveredBy: string | null;
}

export interface KeywordIdeas {
  siteUrl: string;
  /** Phrases no crawled page targets, the ones that came up most often first. Null without a crawl. */
  gaps: KeywordIdea[] | null;
  covered: KeywordIdea[] | null;
  /** Words that no title or address uses at all, with the number of gaps they appear in: the themes the site misses. */
  missingWords?: { word: string; phrases: number }[];
  /** Every phrase, only when there is no crawl to compare with. */
  ideas?: KeywordIdea[];
  pagesCompared: number;
  failed: string[];
  note: string;
}

const FILLER = new Set(["a", "an", "and", "the", "of", "for", "in", "on", "to", "by", "with", "or", "is", "how"]);

/** Words that carry the meaning, with a plain English plural folded into the singular. */
export function keyWords(text: string): string[] {
  const words = text.toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];
  return words.filter((w) => !FILLER.has(w)).map((w) => (/[^s]s$/.test(w) && w.length > 3 ? w.slice(0, -1) : w));
}

function readablePath(url: string): string {
  const { pathname } = new URL(url);
  try {
    return decodeURIComponent(pathname);
  } catch {
    return pathname;
  }
}

async function suggest(seed: string, country: string | undefined, language: string): Promise<string[]> {
  const params = new URLSearchParams({ client: "firefox", hl: language, q: seed });
  if (country) params.set("gl", country);
  const res = await fetch(`${SUGGEST_URL}?${params}`, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`Google answered ${res.status}`);
  const charset = /charset=([\w-]+)/i.exec(res.headers.get("content-type") ?? "")?.[1] ?? "utf-8";
  const [, phrases] = JSON.parse(new TextDecoder(charset).decode(await res.arrayBuffer()));
  if (!Array.isArray(phrases)) throw new Error("Google's answer had an unknown form");
  return phrases.map(String);
}

export async function keywordIdeas(
  siteUrl: string,
  seeds: string[],
  countries: string[] = [],
  language = "en"
): Promise<KeywordIdeas> {
  const jobs = seeds.flatMap((seed) => (countries.length ? countries : [undefined]).map((country) => ({ seed, country })));
  const found = new Map<string, { seeds: Set<string>; countries: Set<string> }>();
  const failed: string[] = [];
  const next = jobs[Symbol.iterator]();
  const work = async () => {
    for (const { seed, country } of next) {
      try {
        for (const phrase of await suggest(seed, country, language)) {
          const seen = found.get(phrase) ?? { seeds: new Set(), countries: new Set() };
          seen.seeds.add(seed);
          if (country) seen.countries.add(country);
          found.set(phrase, seen);
        }
      } catch (e) {
        failed.push(`${seed}${country ? ` (${country})` : ""}: ${e instanceof Error ? e.message : e}`);
      }
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, work));
  if (jobs.length > 0 && failed.length === jobs.length) throw new Error(`No suggestions could be read. ${failed[0]}`);

  const pages = Object.values(loadCrawl(siteUrl))
    .filter((r) => r.indexable && r.title)
    .map((r) => ({ url: r.url, words: new Set(keyWords(`${r.title} ${readablePath(r.url)}`)) }))
    .sort((x, y) => x.words.size - y.words.size); // the page with the fewest other words is the closest match
  const ideas: KeywordIdea[] = [...found].map(([phrase, seen]) => {
    const words = keyWords(phrase);
    return {
      phrase,
      seeds: [...seen.seeds],
      countries: [...seen.countries],
      coveredBy: pages.find((p) => words.every((w) => p.words.has(w)))?.url ?? null,
    };
  });
  const weight = (i: KeywordIdea) => i.seeds.length * Math.max(1, i.countries.length);
  ideas.sort((x, y) => weight(y) - weight(x) || x.phrase.localeCompare(y.phrase));

  const source = "Phrases come from Google autocomplete: people search for them, but it does not say how often.";
  const base = { siteUrl, pagesCompared: pages.length, failed };
  if (pages.length === 0)
    return { ...base, gaps: null, covered: null, ideas, note: `${source} Run crawl_site first to see which ones your pages already target.` };
  const gaps = ideas.filter((i) => !i.coveredBy);
  const used = new Set(pages.flatMap((p) => [...p.words]));
  const missing = new Map<string, number>();
  for (const { phrase } of gaps)
    for (const word of new Set(keyWords(phrase))) if (!used.has(word)) missing.set(word, (missing.get(word) ?? 0) + 1);
  return {
    ...base,
    missingWords: [...missing]
      .map(([word, phrases]) => ({ word, phrases }))
      .sort((x, y) => y.phrases - x.phrases || x.word.localeCompare(y.word))
      .slice(0, 15),
    gaps,
    covered: ideas.filter((i) => i.coveredBy),
    note:
      `${source} A gap means no single page has all its words in the title and address. ` +
      "Pick the gaps that fit what the site really offers, and answer several close ones on one page.",
  };
}
