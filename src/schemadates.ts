import { z } from "zod";

/**
 * Dates in structured data, checked against Google's page for each type (read 1 January 2027, linked from
 * https://developers.google.com/search/docs/appearance/structured-data/search-gallery). Where it asks for a date and a
 * time, Search Console reports a bare day as 'Invalid datetime value' and as missing a time zone.
 */
const edits = ["datePublished", "dateModified"];
const TIME_NEEDED: Record<string, string[]> = {
  ProfilePage: ["dateCreated", "dateModified"],
  Article: edits, NewsArticle: edits, BlogPosting: edits,
  DiscussionForumPosting: edits, SocialMediaPosting: edits, Comment: edits, Question: edits, Answer: edits,
  VideoObject: ["uploadDate", "expires"],
  BroadcastEvent: ["startDate", "endDate"],
};
/** Google accepts a bare day here, and takes the time zone of an event from its place. */
const DAY_ENOUGH: Record<string, string[]> = {
  Event: ["startDate", "endDate"],
  JobPosting: ["datePosted", "validThrough"],
  Recipe: ["datePublished"],
};

export interface SchemaDate { where: string; value: string; problem: string; use: string }

const day = z.iso.date(), zoned = z.iso.datetime({ offset: true }), local = z.iso.datetime({ local: true });
const is = (format: z.ZodType, text: string) => format.safeParse(text).success;
const MAX = 10; // different ones per page

function problemWith(value: string, timeNeeded: boolean): Pick<SchemaDate, "problem" | "use"> | undefined {
  // Seconds may be left out, and PHP writes +0530: no proof that Google minds either.
  const text = value.trim().replace(/(T\d\d:\d\d)(?=Z|[+-]|$)/, "$1:00").replace(/([+-]\d\d)(\d\d)$/, (all, h, m, at) => at > 10 ? `${h}:${m}` : all);
  if (is(zoned, text)) return;
  if (is(day, text)) return timeNeeded ? { problem: "no time and no time zone", use: `${text}T12:00:00+00:00` } : undefined;
  if (is(local, text)) return timeNeeded ? { problem: "no time zone", use: `${text}+00:00` } : undefined;
  // With the month as a word or only the T missing, the meaning is certain. 01/02/2027 could be two different days.
  const spelled = /^([a-z]{3,9}\.? \d{1,2},? \d{4}|\d{1,2} [a-z]{3,9}\.? \d{4})$/i.test(text) ? Date.parse(`${text} UTC`) : NaN;
  const exists = new Date(spelled).getUTCDate() === Number(text.match(/\b\d{1,2}\b/)?.[0]); // February 30 would become March 2
  const meant = !exists ? text.replace(/^(\S+) +(?=\d\d:)/, "$1T") : new Date(spelled).toISOString().slice(0, 10);
  const known = [day, zoned, local].some((format) => is(format, meant));
  const use = known ? problemWith(meant, timeNeeded)?.use ?? meant : timeNeeded ? "a date like 2027-01-31T12:00:00+00:00" : "a date like 2027-01-31";
  return { problem: text ? "not a complete date in the ISO 8601 format" : "empty", use };
}

/** Problem dates in one JSON-LD block, also inside nested items. The same problem in the same field counts once. */
export function checkSchemaDates(data: unknown, found: SchemaDate[]): void {
  const todo = [data];
  for (let i = 0; i < todo.length && i < 20_000 && found.length < MAX; i++) {
    const node = todo[i];
    if (!node || typeof node !== "object") continue;
    for (const child of Object.values(node)) if (child && typeof child === "object") todo.push(child);
    if (Array.isArray(node)) continue;
    const fields = node as Record<string, unknown>;
    for (const type of [fields["@type"]].flat()) {
      if (typeof type !== "string") continue;
      const timeNeeded = Object.hasOwn(TIME_NEEDED, type);
      for (const name of timeNeeded ? TIME_NEEDED[type] : Object.hasOwn(DAY_ENOUGH, type) ? DAY_ENOUGH[type] : []) {
        const value = fields[name];
        const wrong = typeof value === "string" && problemWith(value, timeNeeded);
        const where = `${type} ${name}`;
        if (!wrong || found.length >= MAX || found.some((f) => f.where === where && f.problem === wrong.problem)) continue;
        found.push({ where, value: value.slice(0, 60), ...wrong });
      }
    }
  }
}

export const DATES_WHY = "Google reads these dates only in the ISO 8601 format. For articles, profiles, forum posts and videos it also asks for a time and a time zone. It reports them in Search Console as \"Invalid datetime value\", \"missing a timezone\" or \"not in ISO 8601 format\". A missing time or time zone is a small thing: it doesn't keep a page out of Google. A date Google can't read at all can cost the page its rich result.";
export const DATES_FIX = "Replace each value with its `use`, with the real time and your own time zone if it has them. If you only know the day, noon keeps it the same day almost everywhere. Keep it the same as the date people see on the page.";
