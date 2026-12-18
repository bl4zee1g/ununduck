# ununduck

Alternative to [unduck](https://github.com/t3dotgg/unduck) using [Kagi's bang list](https://github.com/kagisearch/bangs).
A service worker resolves `!bangs` on the device and answers the search navigation with a 302,
so after the first visit no page loads and the server doesn't have to be reachable.
Queries with no known bang go to Brave Search by default; each device can pick Google, DuckDuckGo, Ecosia, Qwant, Bing or Startpage on the landing page.

- Bangs: `kagisearch/bangs` `data/bangs.json`. Kagi-only entries are dropped: everything in
  `kagi_bangs.json`, and any bang whose domain or URL is `kagi.com` / `*.kagi.com` or relative. The only exception to this is !kagi.
- Multi-argument bangs (`x` regex): `!xec CHF USD 100`, `!rsr linux arch wiki`.
- Bang anywhere in the query: `rust traits !g`. A bare `!gh` opens the site's homepage.
- Once a device's cached bangs are over 30 days old, a search still redirects from the cache
  immediately and refreshes `bangs.json` in the background.
- Visiting the site itself shows how many bangs the device has, whether the server has a newer
  list, and an "Update bangs" button.
- Favicon: drop a PNG at `www/favicon.png`. Without one, the tab simply has no icon.
- Custom bangs: add entries to `custom-bangs.json` (a JSON array, same format as Kagi's entries, e.g.
  `{"t": "mdn", "u": "https://developer.mozilla.org/en-US/search?q={{{s}}}", "d": "developer.mozilla.org"}`).
  They are merged in ahead of Kagi's list, so a custom bang wins over a Kagi bang with the same trigger.
  Run `bin/update-bangs.sh` to publish the change to `www/bangs.json`.
- Discover a bang from a site: `bun run bin/add-bang.ts <url>` reads the page's OpenSearch
  description metadata (`<link rel="search" type="application/opensearchdescription+xml">`) or, failing
  that, its HTML GET search form, then writes the bang to `custom-bangs.json` and runs
  `bin/update-bangs.sh`. Options: `--trigger <bang>`, `--replace`, `--dry-run`, `--json`,
  `--no-publish`. The trigger defaults to the site's domain label (`https://www.example.com` → `!example`).
- Browser auto-discovery: `www/opensearch.xml` is an OpenSearch description document and the landing
  page links it with `rel="search"`, so browsers can offer to add ununduck as a search engine from
  that metadata. It uses `https://search.bl4zee.dev/?q={searchTerms}`; change the hostname there if
  you self-host it elsewhere.
- Server: a weekly systemd timer pulls the bang repo and rewrites `www/bangs.json`; a small Bun
  server serves `www/` on `127.0.0.1:1338`; nginx terminates TLS and proxies to it.

## Install

Requires `git`, `jq`, `bun`, `nginx`. Everything runs as your own user (systemd _user_ units).
Paths below assume the project is at `~/data/ununduck`.

```sh
bun run <path to ununduck/bin/serve.ts>
```

Now just check the site, it tells you what to set as your default search engine :)
