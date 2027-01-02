<div align="center">

# Searchlight

**See how your website does in Google and in AI answers, and get it fixed.**

A free SEO assistant that runs inside Claude. It reads your own Search Console and Analytics, checks every page of
your site, tells you in plain English what to fix, and writes the monthly report for your client.

[Website](https://searchlight.ajmalaksar.com) ·
[Install](#install) ·
[What to ask](#what-to-ask) ·
[Connect Google](#connect-your-google-data) ·
[For developers](#for-developers-the-whole-loop)

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
&nbsp;[![npm](https://img.shields.io/npm/v/@ajmalaksar/searchlight)](https://www.npmjs.com/package/@ajmalaksar/searchlight)
&nbsp;[![Model Context Protocol](https://img.shields.io/badge/MCP-server-111?logo=anthropic)](https://modelcontextprotocol.io)

</div>

<img src="https://raw.githubusercontent.com/ajmalaksar25/searchlight/main/assets/sample-report.png" alt="Sample client report for a made-up bakery: every visit from Google is one dot, set out by day, with the work that was done marked below the days" width="640">

*A report from `client_report`, for a made-up bakery.*

**Nothing installed yet?** Paste one address into the [page check](https://searchlight.ajmalaksar.com/page-check). It tells
you whether something on that page keeps Google away.

- **Runs on your computer.** Your data goes from Google to you. No account with us, no subscription, and your numbers are never sent to us.
- **Says what to do on your platform.** Exact menu steps for WordPress (also with Yoast or Rank Math), Shopify, Wix,
  Squarespace, Webflow, Ghost, HubSpot and Framer, or a fix in the code if your agent can edit it.
- **Remembers each client.** Their name, what counts as a result for them, and the work you did.
- **Honest about small numbers.** It says when there is too little data, when a Google update may be the reason, and
  what it could not measure.

---

## Install

**Let your assistant do it.** Tell Claude, Codex or Grok Build, with your own address in it:

```
Read https://searchlight.ajmalaksar.com/install.txt and set up Searchlight for me. Then check example.com.
```

### Claude Desktop, no terminal needed

1. Download **[searchlight.mcpb](https://github.com/ajmalaksar25/searchlight/releases/latest/download/searchlight.mcpb)**.
2. Open the file and choose **Install**. Leave the settings empty for now.
3. Start a new chat and ask: *"Check example.com with Searchlight."*

### Claude Code

```text
/plugin install searchlight --marketplace ajmalaksar25/searchlight
```

It only reads. To let it make changes too (submit or delete sitemaps, verify a site, create a GA4 property), add this to
`~/.claude/settings.json`, restart Claude Code and sign in again:

```json
{ "env": { "SEARCHLIGHT_ENABLE_SETUP": "1" } }
```

### Other apps

These need [Node.js](https://nodejs.org) 20.18.1 or later.

**Codex**

```bash
codex mcp add searchlight -- npx -y @ajmalaksar/searchlight serve
```

**Grok Build** (Cursor until November 2026). In the terminal:

```bash
grok mcp add searchlight -- npx -y @ajmalaksar/searchlight serve
```

For the desktop app, add this to `~/.cursor/mcp.json` and restart it. The folder kept its old name.

```json
{
  "mcpServers": {
    "searchlight": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "@ajmalaksar/searchlight", "serve"]
    }
  }
}
```

**VS Code** comes with GitHub Copilot. Put the same block in `.mcp.json` in the folder you work in, or in
`~/.copilot/mcp-config.json` to have it everywhere.

**Any other app** that runs local MCP servers takes the same command: `npx -y @ajmalaksar/searchlight serve`.

Add `"--setup"` after `"serve"` to let it submit or delete sitemaps, verify a site and create a GA4 property, always after asking
you. Without it, Searchlight only reads.

### Only the command line

```bash
npx -y @ajmalaksar/searchlight audit example.com
```

---

## What to ask

These also appear as ready-made prompts in apps that show them.

| You want | Ask |
|---|---|
| A first check of a site, without signing in | *Check example.com and tell me what to fix first.* |
| To know which client needs you this week | *Look over all my sites for the last 7 days.* |
| The monthly report | *Make the November report for Harbour Street Bakery.* |
| To explain a drop | *Why did our search traffic fall this month?* |
| To know if AI answers show you | *How often do Google's AI answers show us, and on which pages?* |
| Something to write about | *What should we publish next? We make wedding cakes in Leeds.* |
| Better titles | *Improve this page for the people who search for it: …* |
| A starting point | *Freeze a baseline of www.example.com, without our other subdomains, before we change anything.* |
| Proof that a fix worked | *Compare the site with how it was before we fixed it.* |
| To hear only when something breaks | *Watch example.com and tell me what is new since last time.* |
| Old pages worth updating | *Which of our pages are losing clicks, and which searches did they lose?* |

---

## Connect your Google data

This adds what only Google knows: your queries, what is indexed, and how often AI answers show you.

In a chat, ask *"Connect my Google data"*. Your browser opens, you choose the Google account that has your Search Console
and click **Allow**. From a terminal, it is:

```bash
npx -y @ajmalaksar/searchlight login
```

Searchlight asks to **read** Search Console, nothing else. Your data goes from Google straight to your computer.

### Visits from Google Analytics, and setup mode

These still need your own free Google sign-in client, once, about 5 minutes. Claude takes you through it.

1. In a **new** Google Cloud project, open
   [Personal mode](https://console.cloud.google.com/auth/overview/personal) with the Google account that has your Search
   Console. Create the app with a client of type **Desktop app**, and download its JSON file.
2. In the same project,
   [turn on the APIs](https://console.cloud.google.com/flows/enableapi?apiid=searchconsole.googleapis.com,analyticsdata.googleapis.com,analyticsadmin.googleapis.com,siteverification.googleapis.com).
3. In Claude Desktop, choose that file under **Settings → Extensions → Searchlight**, or tell Claude where the file is, and
   ask it to sign you in. From a terminal:

```bash
npx -y @ajmalaksar/searchlight login ~/Downloads/client_secret_XXXX.json --setup
```

The file is remembered, so you can delete the download. Use `--setup` here only if the server has it too.

> **Signed out every week?** An app of type *External* that is still *in testing* loses its sign-in after 7 days.
> Personal mode does not, but only the account that made it can sign in. For a team, use *Internal* (Google Workspace)
> or publish the External app. See [DEPLOYMENT.md](./DEPLOYMENT.md#oauth-client-credentials).

> Renamed from `gsc-mcp`: the legacy `~/.gsc-mcp` directory and `GSC_*` environment variables
> still resolve, so an existing install keeps working without re-authenticating.

---

## For developers: the whole loop

With your site's code open, Searchlight doesn't stop at the advice: the agent makes the fix, ships it and proves it.

| Step | What it does |
|---|---|
| **Detect** | Reads your Search Console and Analytics data, crawls key pages, finds indexing, canonical, redirect, sitemap, speed and on-page issues. |
| **Explain** | Triages every finding in plain language with a worry-level: fix now, worth improving, or normal and safe to ignore. |
| **Fix** | Edits your repository, framework-aware: canonical and host conflicts, redirect loops, sitemaps, metadata, structured data, the analytics tag. |
| **Deploy** | Commits and ships through your existing pipeline. Edits only count once they are live. |
| **Verify** | Checks the live site again: the redirect resolves, the canonical agrees, the tag is on the page. If your agent has a browser, it can watch the tag fire. |

### Proof

A live run on **zawaaj.in** (a custom Next.js site with a host and canonical conflict and
missing analytics) went from audit **90 → 98** — canonical set, host redirect aligned
(`www → apex`), meta trimmed, GA4 installed and verified firing, sitemap submitted — in about
**50 minutes** (≈25 minutes active; the rest idle waiting on a redeploy). The full annotated run is on the
[website](https://searchlight.ajmalaksar.com/#proof).

> Searchlight automates the diagnosis and the fix. It does **not** design your ecommerce
> event-tracking plan — that part is still a human's job.

---

### The `/searchlight` skill

The skill makes the agent run the full loop instead of you calling raw tools. The Claude Code plugin includes it
(as `/searchlight:searchlight`). For other setups, `npx -y @ajmalaksar/searchlight skill install` adds it as
`/searchlight`. It routes on the first word:

| Command | Does |
|---|---|
| `/searchlight audit [site]` | Read-only diagnosis: detect + explain, triaged. No changes. |
| `/searchlight setup [site]` | The full guided loop: interview → detect → confirm → provision → fix → deploy → verify. |
| `/searchlight fix [site]` | Already audited? Go straight to plan → confirm → fix → deploy → verify. |

It always confirms before any provisioning, code edit, sitemap submit, or deploy.

---

## Tools

To look before you install, [open Searchlight on Glama](https://glama.ai/mcp/servers/ajmalaksar25/searchlight). You can
browse every tool there, see its quality score and test it in the [MCP Inspector](https://glama.ai/mcp/inspector).

| For | Tools |
|---|---|
| Your sites | `list_sites`, `use_site`, `get_active_site`, `set_default_site`, `account_overview` (all sites, what moved) |
| Clients | `client_report`, `client_profile`, `work_log` |
| The site itself, no sign-in | `crawl_site`, `site_audit`, `export_report`, `audit_page`, `page_speed`, `keyword_ideas`, `google_updates`, `watch_site` (more with a sign-in) |
| Google Search | `query_search_analytics`, `find_opportunities`, `compare_periods`, `ai_visibility`, `fading_pages`, `diagnose_site`, `inspect_url`, `coverage_report`, `refresh_coverage`, `list_sitemaps`, `gsc_deep_link` |
| Google Analytics | `ga_report` (presets `traffic`, `top_pages`, `ai_assistants`; `host` for one site of a shared property), `ga_list_properties`, `ga_measurement_id`. A property is matched by its web address. One that covers only a folder, such as `example.com/shop/`, is never taken for the whole site: you choose it |
| Before and after | `change_result`, `snapshot_baseline`, `list_snapshots`, `progress_report` |
| Sign-in | `auth_status`, `auth_login`, `setup_status` |
| Changes, with `--write` or `--setup` | `submit_sitemap`, `delete_sitemap`, `submit_indexnow`, and with `--setup` the GA4 and verification tools |

**`client_report`** writes one HTML file that opens in any browser and prints to PDF: a short summary, every visit
from Google as a dot on its day with the work you did marked below, who already knew the name and who was new, where
they arrived, business results from Analytics, AI answers and the next steps. It never writes over a report that is
already there, and says what it could not measure instead of printing a zero. `client_profile` and `work_log` hold what
it needs to know about each client.

**`keyword_ideas`** asks Google's autocomplete what people type around your topics, per country, and lists the
phrases none of your crawled pages target. It has no search volumes; nothing here does without a paid source.

**`ai_visibility`** shows how often Google's AI Overviews and AI Mode showed your pages, the clicks that brought, which
pages people see in search but not in AI answers, and pages your own settings keep out. The numbers come from Search
Console and start on 18 May 2026. Google shares no queries for them, and ChatGPT, Claude and Perplexity publish no such
numbers at all; for those, `ga_report` with the preset `ai_assistants` counts the visits they send you, and
`diagnose_site` tells you if your robots.txt blocks their search crawlers.

**`watch_site`** tells you only what is new since the last run: pages that stopped working, were blocked from Google or
redirected to another site, and the ones that recovered. The first run saves a starting point. With a sign-in it also
watches your weekly clicks from Google and asks Google about up to 500 pages per run. A site with fewer than 50 clicks in
four weeks is too small to judge by clicks, and it says so. It doesn't start by itself: run `searchlight watch example.com` from
cron or Windows Task Scheduler once a week, or let an AI app with scheduled tasks ask for it.

**`fading_pages`** lists pages that lost many clicks over 90 days, compared with the same days last year when Google has
them, with the searches that fell and the last edit date the page states. It also lists sitemap dates to check because they don't match
the pages. It never suggests changing only a date.

**`change_result`** compares whole weeks of Google Search traffic before and after an edit. Give it the date and page
addresses or let it use the latest pages in `work_log`. It compares them with similar pages you left alone or, roughly,
with the rest of the site. It lists other work and Google updates and says when the numbers are too small to judge.

**`google_updates`** lists Google's core and spam updates with your traffic before and after each one.
`compare_periods` and `progress_report` warn you when an update falls inside the days you compare.

**`submit_indexnow`** tells Bing and the other IndexNow engines which pages changed. Google does not take part.

**`crawl_site` → `site_audit` → `export_report`** crawl your live site directly (no Google
scope, no quota), then produce a triaged, site-wide technical-SEO report (status/redirects/
canonicals/orphans/link-graph/schema/hreflang/titles/meta descriptions/H1/alt text/missing or broken share images/heavy images/links to pages on other sites that are gone/
incomplete dates in structured data/HTML past the 2 MB Google reads)
you can share as Markdown.
`site_audit` with `rule` (a finding id, e.g. `status:4xx`) lists every affected URL of that rule, with
what to fix and the pages linking to it, paged by `offset`. A link to another site counts as dead only when that page answers
404 or 410, or when the site's name no longer exists. A site that refuses the request is never called dead.
For before and after: fix, run `crawl_site` with `reset: true`, then `site_audit` with `compare: true`
for fixed, new and still-open pages per rule. The crawl that `reset` replaced is kept for this. A page is only called
fixed when the new crawl read it again without the problem, and only called new when the earlier one read it without. A
broken link is fixed when every page that had it was read again and none has it. Whatever one of the crawls could not see
(a blocked page, a redirect to a page that gives an error, an image that gave no answer) is listed apart. An image that
gave no answer in either crawl is left out. If the two crawls read different pages, it says not to compare the grades.

**Coverage report** reconstructs the "Page indexing" report the GSC API won't export in bulk:
it gathers candidate URLs from sitemaps and analytics, inspects them within the 2,000/day
per-property quota (resumable, and never the same page twice within an hour), caches the results under `~/.searchlight/sites/`, and buckets
them by index status.

**Baseline & progress** (`snapshot_baseline` → … fix … → `snapshot_baseline` → `progress_report`)
freeze a site's health at a moment (nothing is overwritten, also not on the same day), then diff two of them into a plain-English before→after of
what improved — which issues resolved, which are new, and how score and traffic moved. Finish a `crawl_site` first and
the baseline also keeps that crawl, so the report can compare page by page, with the same proof as `site_audit`. An issue
that is gone only because a page, a sitemap or Google did not answer is listed as unconfirmed, and the health scores are
then not compared.

**One site of a domain:** a domain property mixes every subdomain in one result. Write the site as
`host:example.com` and every tool that takes a site covers only that one, with and without www: its own crawl, coverage,
search numbers and baselines. `host:shop.example.com` does the same for a shop. When a result does mix several sites, it
says so and names them. The daily limit on index checks is Google's, per property, so the sites of one domain share it.
The Google numbers need a domain property (`sc-domain:`) in your Search Console; the crawl needs nothing. Google adds up
one site of a domain page by page, so its impressions can differ a little from the totals of the whole property.
`client_profile` and `work_log` belong to the client: `host:example.com` and `sc-domain:example.com` share them, while
`host:shop.example.com` has its own. A report on one site leaves out work logged for a page of another.

---

## Local-first & private

Searchlight runs as a **local** server. You sign in with your own Google account; the token is
stored only on your device, and your numbers come straight from Google to you. One thing passes through our website: for a
speed test without a key of your own, the page's address goes to Google through searchlight.ajmalaksar.com, which does not
store it. Set `SEARCHLIGHT_NO_SPEED=1` to leave speed out of site checks. Read-only by default; write and provisioning scopes are opt-in, requested only when
you start a setup action. Open source and MIT licensed. See the [Privacy Policy](https://searchlight.ajmalaksar.com/privacy).

---

## CLI

Run `npm install -g @ajmalaksar/searchlight` once, or put `npx -y @ajmalaksar/searchlight` in place of
`searchlight`. From a checkout, it is `node dist/index.js`.

```
searchlight audit <site>     Check a live site now, without signing in
searchlight speed <page>     Have Google test one page: speed, weight, accessibility, best practices
searchlight watch <site>     Report only what is new since the last run (exit code 2: new problems)
searchlight login [file]     Sign in with Google; for Analytics, pass your own client_secret JSON file once
searchlight logout           Remove the stored token
searchlight status           Authentication + onboarding status
searchlight setup            Guided first-run
searchlight sites …          Manage the property registry (list / add / remove / default)
searchlight skill install    Install the /searchlight skill into your AI client (--here for this project)
searchlight serve            Start the MCP server over stdio (default)
```

## How did it go?

We can't see how your check went, so we only know what you tell us. If you checked a site, [tell us in a minute](https://github.com/ajmalaksar25/searchlight/issues/new?template=how-did-it-go.yml) where
you got stuck and what was useful. Leave out addresses and numbers you want to keep private: the page is public.

## Develop

```bash
npm install
npm run build
npm test
```

The server is a tool registry. To add a capability, create `src/tools/<group>.ts` exporting
`register: ToolModule`, then add it to `MODULES` in `src/tools/index.ts`. See [SPEC.md](./SPEC.md)
for the architecture.

## License

MIT © Ajmal Aksar
