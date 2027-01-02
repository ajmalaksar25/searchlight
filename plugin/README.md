# Searchlight

Searchlight is an SEO assistant for your own websites and your clients'. It checks every page of a site, reads your own
Google Search Console and Google Analytics, says what matters in plain English, and writes a monthly report you can send
to a client. If you have the site's code open, it can also fix what it finds and check the live site afterwards.

## Try it

- *Check example.com and tell me what to fix first.* Works straight away, without an account.
- *Why did our search traffic fall this month?* Needs your Google sign-in.
- *Make the November report for Harbour Street Bakery.* Needs your Google sign-in.

`/searchlight:searchlight audit example.com` runs the full check and changes nothing.

## What it needs

[Node.js](https://nodejs.org) 20.18.1 or later. To read your Search Console numbers, ask Claude to "connect my Google data"
and click Allow. Google Analytics needs your own free Google sign-in client, which takes about 5 minutes, once.
[The guide](https://searchlight.ajmalaksar.com/connect-search-console-to-claude) has every step.

## What it can change

Nothing, by default. To let it submit sitemaps, verify a site or create an Analytics property, set
`SEARCHLIGHT_ENABLE_SETUP` to `1` and sign in again. It asks before each change.

## Privacy

Searchlight runs on your computer. It asks Google for your numbers with your own sign-in,
and keeps that sign-in, its crawls and your client notes in a folder on your computer until you delete them. It also opens
the pages of the website you ask it to check. If you use them, keyword ideas go to Google and new
addresses to IndexNow. For a speed test the page's address goes to Google, through our website when you have no Google
key of your own. We keep none of it. What Claude reads to answer you is handled by Anthropic. The full
[privacy policy](https://searchlight.ajmalaksar.com/privacy) says who to contact.

## Help

[Report a problem](https://github.com/ajmalaksar25/searchlight/issues). The code is open, under the MIT licence.

## Install

In Claude Code 2.1.275 or later:

```
/plugin install searchlight --marketplace ajmalaksar25/searchlight
```
