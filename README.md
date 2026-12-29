<div align="center">

# Searchlight

**Technical SEO that fixes itself.**

An autonomous technical-SEO and analytics agent, delivered as a Model Context Protocol (MCP)
server. Point it at your site: it finds what's broken, explains it in plain language, fixes it
in your repository, deploys, and verifies the fix is live.

[Website](https://searchlight.ajmalaksar.com) ·
[The `/searchlight` skill](#the-searchlight-skill) ·
[Quickstart](#quickstart) ·
[Tools](#tools)

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
&nbsp;[![Model Context Protocol](https://img.shields.io/badge/MCP-server-111?logo=anthropic)](https://modelcontextprotocol.io)
&nbsp;![Node](https://img.shields.io/badge/node-%E2%89%A520.18.1-3c873a.svg)

</div>

---

## The loop

Most SEO tools stop at the diagnosis. Searchlight runs the whole loop and proves the last step.

| Step | What it does |
|---|---|
| **Detect** | Reads your Search Console and Analytics data, crawls key pages, finds indexing, canonical, redirect, sitemap, speed and on-page issues. |
| **Explain** | Triages every finding in plain language with a worry-level: fix now, worth improving, or normal and safe to ignore. |
| **Fix** | Edits your repository, framework-aware: canonical and host conflicts, redirect loops, sitemaps, metadata, structured data, the analytics tag. |
| **Deploy** | Commits and ships through your existing pipeline. Edits only count once they are live. |
| **Verify** | Re-audits the live site and confirms the fix in a real browser: the redirect resolves, the tag fires, the canonical agrees. |

### Proof

A live run on **zawaaj.in** (a custom Next.js site with a host and canonical conflict and
missing analytics) went from audit **90 → 98** — canonical set, host redirect aligned
(`www → apex`), meta trimmed, GA4 installed and verified firing, sitemap submitted — in about
**50 minutes** (≈25 minutes active; the rest idle waiting on a redeploy), versus a 4–6 hour
manual baseline for a skilled developer. The full annotated run is on the
[website](https://searchlight.ajmalaksar.com/#proof).

> Searchlight automates the diagnosis and the fix. It does **not** design your ecommerce
> event-tracking plan — that part is still a human's job.

---

## Quickstart

Needs Node.js 20.18.1 or later.

### 1. Check a site now: no account, nothing to set up

```bash
npx -y @ajmalaksar/searchlight audit example.com
```

It reads the live site and lists what is broken, worst first, with the fix for each.

### 2. Add it to your AI client

**Claude Code**, as a plugin (the server and the `/searchlight` skill together):

```text
/plugin install searchlight --marketplace ajmalaksar25/searchlight
```

**Any other MCP client** (Codex, Cursor, Claude Desktop, …):

```json
{
  "mcpServers": {
    "searchlight": {
      "command": "npx",
      "args": ["-y", "@ajmalaksar/searchlight", "serve", "--setup"]
    }
  }
}
```

Then ask: *"audit example.com with Searchlight"*. In Claude Code: `/searchlight:searchlight audit example.com`.

`--setup` lets it submit sitemaps, verify a site and create a GA4 property, always after asking you. Leave it out for
read-only access.

### 3. Add your Google data (once, about 5 minutes)

This adds what only Google knows: your queries, what is indexed, how often AI answers show you, and visits.
You use your own free Google sign-in client, so your data goes from Google straight to your computer.

1. In a **new** Google Cloud project, open
   [Personal mode](https://console.cloud.google.com/auth/overview/personal) with the Google account that has your Search
   Console. Create the app with a client of type **Desktop app**, and download its JSON file.
2. In the same project,
   [turn on the APIs](https://console.cloud.google.com/flows/enableapi?apiid=searchconsole.googleapis.com,analyticsdata.googleapis.com,analyticsadmin.googleapis.com,siteverification.googleapis.com).
3. Sign in, or give your agent the path of the file and ask it to log you in:

```bash
npx -y @ajmalaksar/searchlight login ~/Downloads/client_secret_XXXX.json --setup
```

The file is remembered, so you can delete the download. Use `--setup` here if you use it in step 2.

> **Signed out every week?** An app of type *External* that is still *in testing* loses its sign-in after 7 days.
> Personal mode does not, but only the account that made it can sign in. For a team, use *Internal* (Google Workspace)
> or publish the External app. See [DEPLOYMENT.md](./DEPLOYMENT.md#oauth-client-credentials).

> Renamed from `gsc-mcp`: the legacy `~/.gsc-mcp` directory and `GSC_*` environment variables
> still resolve, so an existing install keeps working without re-authenticating.

---

## The `/searchlight` skill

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

`auth_status`, `auth_login`, `list_sites`, `use_site`, `get_active_site`, `set_default_site`,
`account_overview`, `gsc_deep_link`, `query_search_analytics` (presets: `top_queries`/`top_pages`),
`find_opportunities`, `compare_periods`, `ai_visibility`, `google_updates`, `keyword_ideas`, `inspect_url`,
`coverage_report`, `refresh_coverage`, `crawl_site`, `site_audit`, `export_report`, `diagnose_site`, `audit_page`, `page_speed`,
`snapshot_baseline`, `list_snapshots`, `progress_report`, `ga_list_properties`,
`ga_measurement_id`, `ga_report` (presets: `traffic`/`top_pages`/`ai_assistants`), `list_sitemaps`.
With `--write` / `--setup`: `submit_sitemap`, `delete_sitemap`, `submit_indexnow`, and the GA4 / verification
provisioning tools.

**`keyword_ideas`** asks Google's autocomplete what people type around your topics, per country, and lists the
phrases none of your crawled pages target. It has no search volumes; nothing here does without a paid source.

**Without a Google sign-in**: `crawl_site`, `site_audit`, `export_report`, `audit_page`, `keyword_ideas` and the list in
`google_updates`.

**`ai_visibility`** shows how often Google's AI Overviews and AI Mode showed your pages, the clicks that brought, which
pages people see in search but not in AI answers, and pages your own settings keep out. The numbers come from Search
Console and start on 18 May 2026. Google shares no queries for them, and ChatGPT, Claude and Perplexity publish no such
numbers at all; for those, `ga_report` with the preset `ai_assistants` counts the visits they send you, and
`diagnose_site` tells you if your robots.txt blocks their search crawlers.

**`google_updates`** lists Google's core and spam updates with your traffic before and after each one.
`compare_periods` and `progress_report` warn you when an update falls inside the days you compare.

**`submit_indexnow`** tells Bing and the other IndexNow engines which pages changed. Google does not take part.

**`crawl_site` → `site_audit` → `export_report`** crawl your live site directly (no Google
scope, no quota), then produce a triaged, site-wide technical-SEO report (status/redirects/
canonicals/orphans/link-graph/schema/hreflang/titles/meta descriptions/H1/alt text) you can share as Markdown.
`site_audit` with `rule` (a finding id, e.g. `status:4xx`) lists every affected URL of that rule, with
what to fix and the pages linking to it, paged by `offset`.
For before and after: fix, run `crawl_site` with `reset: true`, then `site_audit` with `compare: true`
for fixed, new and still-open pages per rule. The crawl that `reset` replaced is kept for this.

**Coverage report** reconstructs the "Page indexing" report the GSC API won't export in bulk:
it gathers candidate URLs from sitemaps and analytics, inspects them within the 2,000/day
per-property quota (resumable), caches the results under `~/.searchlight/sites/`, and buckets
them by index status.

**Baseline & progress** (`snapshot_baseline` → … fix … → `snapshot_baseline` → `progress_report`)
freeze a site's health on a given day, then diff two days into a plain-English before→after of
what improved — which issues resolved, which are new, and how score and traffic moved.

---

## Local-first & private

Searchlight runs as a **local** server. You sign in with your own Google account; the token is
stored only on your device. There is no hosted backend and no data warehouse — each person runs
their own. Read-only by default; write and provisioning scopes are opt-in, requested only when
you start a setup action. Open source and MIT licensed. See the [Privacy Policy](https://searchlight.ajmalaksar.com/privacy).

---

## CLI

Run `npm install -g @ajmalaksar/searchlight` once, or put `npx -y @ajmalaksar/searchlight` in place of
`searchlight`. From a checkout, it is `node dist/index.js`.

```
searchlight audit <site>     Check a live site now, without signing in
searchlight login [file]     Sign in with Google; the first time, pass the client_secret JSON file
searchlight logout           Remove the stored token
searchlight status           Authentication + onboarding status
searchlight setup            Guided first-run
searchlight sites …          Manage the property registry (list / add / remove / default)
searchlight skill install    Install the /searchlight skill into your AI client (--here for this project)
searchlight serve            Start the MCP server over stdio (default)
```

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
