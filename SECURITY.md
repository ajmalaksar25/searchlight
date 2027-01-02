# Security

Searchlight runs on your computer. There is no account and no telemetry, and no server of ours sees your Google data. Found a problem? See
[the last section](#report-a-problem).

## What it asks Google for

| You sign in with | Mode | Google permissions |
|---|---|---|
| Searchlight's sign-in (the default) | normal | Read Search Console: `webmasters.readonly` |
| | `--write` or `--setup` | Read and change Search Console: `webmasters` |
| Your own Google client | normal | `webmasters.readonly`, `analytics.readonly` |
| | `--write` | `webmasters`, `analytics.readonly` |
| | `--setup` | The same as `--write`, plus `siteverification` and `analytics.edit` |

- Reading is the default. The tools that change something in your Google account exist only with `--write` or `--setup`.
- `--setup` includes `--write`. Use it only to verify a site or create an Analytics property.
- `--no-analytics` leaves Analytics out. Nothing ever asks for Google Tag Manager.
- Google gives Searchlight a refresh token, so you don't have to sign in every hour.

`scopes()` in [src/auth.ts](src/auth.ts) decides this.

**To end access:** run `searchlight logout`, which deletes the token from your computer, and remove Searchlight at
<https://myaccount.google.com/permissions>, which makes the token useless everywhere.

## What is saved on your computer

Everything is in `~/.searchlight`, or `~/.gsc-mcp` if you started with an early version. `SEARCHLIGHT_HOME` moves it.

| File | What is in it |
|---|---|
| `token.json` | Your Google token. Treat it like a password. |
| `client.json`, `keys.json` | Your own Google client and PageSpeed key, if you gave one |
| `config.json` | Your sites and their short names |
| `speed.json` | The last speed tests of each page |
| `sites/<code>/` | Per site: which pages Google has, crawls, what `watch` saw last time, earlier snapshots, client details and the work log |

Client reports go to `Documents/Searchlight reports`, or wherever you ask.

On Mac and Linux only the first three are readable by you alone. The rest follows your system's default, so on a computer
you share, run `chmod 700 ~/.searchlight`. On Windows your user folder's own permissions apply.

## Who it talks to

| Who | When | What they get |
|---|---|---|
| Google Search Console and Analytics | You ask about your data | The site, dates and pages you ask about |
| The website you name | An audit or a crawl | Ordinary page requests, without any sign-in |
| Hosts of images on that website | A crawl | A request for the image |
| Websites it links to | A crawl | Requests for the linked pages, up to 200 in all, and for their `robots.txt` |
| Google PageSpeed Insights | You ask for a site check or for speed, with a PageSpeed key of your own | The page's address and your key |
| `searchlight.ajmalaksar.com` | The same, without a key of your own. `SEARCHLIGHT_NO_SPEED=1` keeps it out of site checks | The page's address. It asks Google with our key. We count that a test was made, without the address |
| Google's search suggestions | You ask for keyword ideas | The words you start from |
| Google's Search Status page | A question that involves Google updates | Nothing about you or your site |
| IndexNow (Bing and others) | You ask to submit pages | The addresses you submit |

Your token goes only to Google. Your AI app sees the answers, under its own privacy settings.
The [privacy page](https://searchlight.ajmalaksar.com/privacy) says the same for people who don't read code.

**Crawling.** It follows `robots.txt`, asks for at most 6 pages at a time and 150 per run, stops at 5,000 per site, and gives
up on a page after 30 seconds. It calls itself `searchlight`. It asks for images and linked
pages on other hosts only over https. It looks the name up first and leaves it alone when it leads to your own
network. It doesn't open a linked page when that site's `robots.txt` forbids it, or can't be read because the server fails.

**Text from websites is not trusted.** A page can contain sentences meant to steer an AI. Searchlight returns page text as
data, but your AI app reads it, so check before you let it act on something it found on a page.

## The sign-in that ships with Searchlight

`bundled-client.json` is the Google client everyone uses unless they bring their own. The release workflow puts it in the
npm package and in `searchlight.mcpb`. It is not in this repository. Anyone who installs Searchlight can read it.

A desktop app cannot hide its client secret, and Google
[does not treat it as one](https://developers.google.com/identity/protocols/oauth2#installed). It opens nobody's data: each
person still approves on Google's own screen, and the token stays on their computer. What remains is that someone could copy
it and show Google's screen under Searchlight's name. These limit that:

- Google sends a desktop sign-in back only to the same computer, and every sign-in uses PKCE and a one-time `state`.
- Searchlight asks this client for Search Console only. If you are asked for anything else under its name, or without having
  started a sign-in yourself, decline.
- Its Google Cloud project holds nothing else and has no billing account. Abuse can cost people quota, not money or data.
- If it is abused, a new release replaces it and everyone signs in again.

No other key or secret is in the package.

## Report a problem

Please don't open a public issue. Use **Report a vulnerability** on this repository's **Security** tab, or write to
ajmalaksar25@gmail.com. Say which version, the steps and what could happen. Leave out real passwords, tokens and other
people's data.
