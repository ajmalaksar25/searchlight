import { parseRobotsGroups, robotsBlocks } from "./util/web.js";

/**
 * What robots.txt means for each AI company, from their own crawler pages. Two kinds that are easy to confuse:
 * a `search` crawler decides whether you can appear in an assistant's answers, a `training` one only whether your
 * text may train future models. Fetchers that ignore robots.txt (ChatGPT-User, Perplexity-User) are left out.
 */
const CRAWLERS: { token: string; name: string; kind: "search" | "training" }[] = [
  { token: "bingbot", name: "Bing and Copilot (bingbot)", kind: "search" },
  { token: "oai-searchbot", name: "ChatGPT search (OAI-SearchBot)", kind: "search" },
  { token: "claude-searchbot", name: "Claude search (Claude-SearchBot)", kind: "search" },
  { token: "claude-user", name: "Claude opening pages for a user (Claude-User)", kind: "search" },
  { token: "perplexitybot", name: "Perplexity (PerplexityBot)", kind: "search" },
  { token: "gptbot", name: "OpenAI (GPTBot)", kind: "training" },
  { token: "claudebot", name: "Anthropic (ClaudeBot)", kind: "training" },
  { token: "google-extended", name: "Gemini apps (Google-Extended)", kind: "training" },
  { token: "applebot-extended", name: "Apple (Applebot-Extended)", kind: "training" },
  { token: "ccbot", name: "Common Crawl (CCBot)", kind: "training" },
];

export interface CrawlerAccess {
  googleBlocked: boolean;
  search: string[]; // blocked from the home page
  training: string[];
}

/** Which crawlers robots.txt keeps out. A crawler without its own group follows `User-agent: *`. */
export function blockedCrawlers(robotsTxt: string): CrawlerAccess {
  const groups = parseRobotsGroups(robotsTxt);
  const blocked = (token: string) => {
    const g = groups[token] ?? groups["*"];
    return !!g && robotsBlocks("/", g.disallow, g.allow);
  };
  const names = (kind: string) => CRAWLERS.filter((c) => c.kind === kind && blocked(c.token)).map((c) => c.name);
  return { googleBlocked: blocked("googlebot"), search: names("search"), training: names("training") };
}
