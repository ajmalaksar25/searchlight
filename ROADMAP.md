# Searchlight roadmap

Written 29 December 2026. It replaces the June plan for the site crawler, which has shipped (see the git history).

**Goal:** anyone can install Searchlight in a minute, and their own AI agent then does the SEO work: find what is wrong,
fix it, prove it, and keep watching.

**What we compete on.** Many tools audit a page. Few connect it to the owner's own Google data, change the code, and
check the live result. Every item below has to make that loop easier to start, more truthful, or able to run on its own.

## What changed around us in 2026

| Change | What it means for Searchlight |
|---|---|
| Search Console reports clicks and impressions from AI answers, also through its API ([9 Dec](https://developers.google.com/search/blog/2026/12/search-console-api-ai-platforms)) | The first real numbers on AI visibility. No guessing or paid scraping needed for Google. |
| [Google's guide to AI answers](https://developers.google.com/search/docs/fundamentals/ai-optimization-guide): no llms.txt, no special markup, no pages made in bulk for question variants | We dropped the advice that contradicts it. |
| FAQ results are gone | No longer recommended or checked. |
| Three updates from November to December, and a [January 2027 core update](https://status.search.google.com/products/rGHU1u87FJnkP6W2GwMi/history) announced (content evaluation, including freshness) | A before and after must say when an update happened in between. |
| Google Cloud's [Personal mode](https://support.google.com/cloud/answer/15544987) | Your own sign-in client in one step, without the weekly expiry. |
| Search Console has properties for Instagram, YouTube, TikTok and X profiles | A brand's visibility is more than its website. |

## Now: version 0.2

- **AI answers:** `ai_visibility`, `ga_report` preset `ai_assistants`, checks for blocked search crawlers and `nosnippet`.
- **Google updates:** `google_updates`, and a warning in every comparison that spans one.
- **Other engines:** `submit_indexnow` for Bing and others.
- **For marketers:** `client_report` (a file to send or print), `client_profile` and `work_log` to remember each client,
  `account_overview` that shows which sites moved, ready-made prompts, and fix steps for 11 website platforms.
- **Truth:** no grade without evidence, an unfinished crawl is called a sample, and login subdomains no longer distort
  totals.
- **Install:** `searchlight.mcpb` for Claude Desktop, `audit example.com` without an account, plugin for Claude Code, entry in the MCP Registry, a sign-in client
  that is given once and remembered.

## Version 0.5

- **Watch, not just check:** `watch_site` and `searchlight watch` report only what is new since the last run.
- **Freshness that means something:** `fading_pages` lists pages that lose clicks, which searches fell, and sitemaps whose
  dates don't match the pages. It never suggests changing only a date.

## Next, in this order

1. **Analytics in the same click.** Signing in to Search Console no longer needs a Google Cloud project. Analytics does,
   until Google has reviewed that permission for the shared client (a demo video and a written reason). Done when a
   stranger goes from install to a report with visits in it without opening Google Cloud.
2. **Values in structured data.** Today we report what is missing. Also check what is there: dates without a time zone
   where Google asks for one, impossible dates, and addresses that aren't complete. Done when a page with the mistake from
   Google's own warning mail is reported with the corrected value, and correct pages report nothing.
3. **The whole brand.** Put Search Console's profile properties (Instagram, YouTube, TikTok, X) next to the website in
   the client report. They already appear in `account_overview`.
4. **Bing's own data.** Queries, pages and crawl problems from the Bing Webmaster API (free key). Bing's AI report has
   no API yet; add it when it does.
5. **What Google sees after JavaScript.** Compare the page before and after rendering, with an optional browser so that
   the normal install stays small.
6. **Near-duplicate pages.** Find groups of pages that say the same (city pages are the usual case) and advise to merge.

## What we will not do

- Sell an "AI visibility score". Where a platform gives no data, we say so.
- Generate pages in bulk, or advise anything Google's spam policies name.
- Promise rankings, or credit our fixes for a change that a Google update may have caused.
- Run a hosted backend. Data goes from Google to the user's computer.
- Change anything (code, Google settings, submissions) without the user's yes.
- Ask for more Google permissions by default. Writing stays behind `--write` and `--setup`.
- Plan ecommerce event tracking. Installing the tag is ours; deciding what to measure is the owner's.

## How we measure it

- **Install:** time for a new user from the README to the first audit (now one command), and to their own Google data.
- **Truth:** every finding can be reproduced on the live page. A wrong finding is a bug.
- **Result:** the owner's own numbers for real sites, with Google's updates marked.
