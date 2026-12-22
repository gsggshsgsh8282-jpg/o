# Arabic & Gulf Series — Stremio Addon

A complete, functional Stremio addon specialized in Arabic and Gulf TV series. It ships a curated library built from Wikidata and IMDb metadata (via Cinemeta), plays real, playable streams, attaches Arabic subtitles whenever available, and includes a clean Arabic RTL web interface.

## Features

- **Large library** — 249 Arabic series with 9,421 episodes across 15 countries: Egypt (89), Morocco (30), Kuwait (24), Syria (24), Saudi Arabia (20), Tunisia (18), UAE (10), Iraq (10), Lebanon (9), Jordan (5), Algeria (4), Qatar (2), Palestine (2), Bahrain (1), Libya (1) — plus classic and modern productions.
- **Rich catalogs** — by country (Saudi, Kuwaiti, Emirati, Gulf, Egyptian, Syrian, Lebanese, Maghreb, …), by genre (drama, comedy, action, crime, history, …), by release year (classics through modern), by popularity, plus a dedicated search catalog.
- **Arabic metadata** — Arabic titles, posters, backgrounds, Arabic descriptions, ratings and release dates; full episode lists per season.
- **Arabic + English search** — normalized Arabic matching (ignores diacritics, alef/hamza variants) and English/original title matching.
- **Real streaming** — resolves live sources for the selected episode from Dailymotion (signed HLS/MP4), YouTube (`ytId`, playable in Stremio) and Internet Archive (direct MP4), ranked and scored against the series title, part/season and episode number. Every returned URL is health-probed for liveness before it is offered, and each source carries Stremio `behaviorHints` (`bingeGroup`, `filename`) so playback stays linked to the right episode.
- **Always fresh** — metadata and source caches refresh automatically on a background schedule, re-warming recently viewed series and episodes so new episodes and newly uploaded sources appear without redeploying. A manual `POST /api/refresh` is also available.
- **Arabic subtitles** — Arabic-first subtitle tracks from OpenSubtitles v3 whenever available, with other languages listed after.
- **Web interface** — RTL Arabic UI to browse catalogs, filter, search, open a series, pick a season/episode, play in-browser, copy the install URL, and copy subtitle links.
- **Stremio protocol** — `/manifest.json`, `/catalog/series/{id}.json`, `/meta/series/{id}.json`, `/stream/series/{id}:{s}:{e}.json`, `/subtitles/series/{id}:{s}:{e}.json`.

## Install in Stremio

The addon is deployed and ready to install:

**https://q3kdjlt3c0.dev.ap-jt.com/manifest.json**


1. Open Stremio (desktop, web at https://web.stremio.com, or mobile).
2. Go to **Addons** and paste the addon URL into the search field, or paste the `stremio://` link into Stremio.
3. Press **Install**.
4. Open the **المسلسلات العربية والخليجية** catalog group in the board.

Install URL formats:

- Addon URL: `https://q3kdjlt3c0.dev.ap-jt.com/manifest.json`
- Direct link: `stremio://q3kdjlt3c0.dev.ap-jt.com/manifest.json`
- Stremio Web: `https://web.stremio.com/#/addons?addon=https%3A%2F%2Fq3kdjlt3c0.dev.ap-jt.com%2Fmanifest.json`

The same commands work from the terminal: `npx stremio-addon-client` or simply paste the addon URL in Stremio's Add-ons search box.

The web UI at https://q3kdjlt3c0.dev.ap-jt.com/ shows the exact live URLs with one-click copy buttons, and lets you test playback before installing.

> **Subtitles note:** subtitle tracks are aggregated from the public OpenSubtitles v3 service and Arabic tracks are always listed first. A track is offered whenever that service has one for the episode; if an episode has none, the addon (and the web UI) says so and you can still use Stremio's built-in subtitle search or automatic translation.

## Local development

Requires Node.js 20+.

```bash
npm install
npm run build      # validates the client assets and stamps build-info.json
npm test           # starts the server on a scratch port and runs 25 protocol checks
npm start          # http://0.0.0.0:3000
```

Rebuild the library from source (Wikidata SPARQL + Cinemeta):

```bash
npm run library                    # uses the cached Wikidata rows when present
BUILD_REFRESH_WIKIDATA=1 npm run library
```

The build script writes `data/library.json`. Curated Arabic synopses for iconic series live in `data/curated.json`.

## Project layout

```
server.mjs              Express server: Stremio protocol, REST API, static UI
lib/arabic.mjs          Arabic normalization, title matching, episode-number parsing
lib/genres.mjs          Genre + country taxonomy
lib/providers.mjs       Keyless clients: Cinemeta, Dailymotion, YouTube, Internet Archive, OpenSubtitles v3
lib/health.mjs          Liveness probes for HLS, direct MP4 and YouTube streams
lib/library.mjs         In-memory index, catalogs, search, Stremio meta builder
lib/streams.mjs         Episode stream resolution, verification and ranking
lib/refresh.mjs         Background metadata/source refresh scheduler
lib/subtitles.mjs       Arabic-first subtitle aggregation
scripts/build-library.mjs  Wikidata + Cinemeta library builder
scripts/build-client.mjs   Build validation
scripts/verify.mjs         End-to-end protocol check used by `npm test`
public/                 RTL Arabic UI (index.html, styles.css, app.js, logo, background)
data/library.json       Generated library (249 series, 9,421 episodes)
```

## Providers

All integrations are keyless and require no accounts:

- **Cinemeta** (`v3-cinemeta.strem.io`) — metadata, posters, ratings, episode lists.
- **Dailymotion** — episode search and signed HLS/MP4 playback URLs.
- **YouTube** — episode search and `ytId` streams rendered by Stremio, verified through oEmbed.
- **Internet Archive** (`archive.org`) — public-domain/uploaded Arabic series episodes as direct MP4 files.
- **OpenSubtitles v3** (`opensubtitles-v3.strem.io`) — subtitle tracks, Arabic prioritized.

Only publicly accessible, playable media is returned. DRM-protected subscription platforms (Shahid, Netflix, OSN, etc.) are intentionally not listed because they cannot play inside Stremio without credentials/DRM.
- **Wikidata** — reference metadata used at library build time only.

## License

MIT

## Torrent providers (authorized sources only)

The addon ships no bundled torrent indexers or scraped torrent sites. The torrent layer activates only when the operator configures feeds they are authorized to query (for example a self-hosted catalogue, licensed distributor feed, or self-hosted Torznab endpoint).

Set `TORRENT_PROVIDERS_JSON` to a JSON array of provider objects:

```bash
TORRENT_PROVIDERS_JSON='[{"id":"my-feed","name":"My Authorized Feed","type":"json","baseUrl":"https://feed.example/api","searchUrl":"https://feed.example/api/search?q={query}&s={season}&e={episode}","resultsPath":"results","ttlMs":600000,"maxResults":40,"priority":5},{"id":"my-torznab","name":"My Torznab","type":"torznab","baseUrl":"https://torznab.example","searchUrl":"https://torznab.example/api?t=search&q={query}","apiKeyEnv":"TORRENT_API_KEY","timeoutMs":8000}]'
```

Supported provider fields:

- `type`: `json` or `torznab` (Torznab RSS with `torznab:attr` fields).
- `searchUrl` with `{query}`, `{season}`, `{episode}` placeholders, or `baseUrl` plus `searchParam`/`seasonParam`/`episodeParam`.
- `resultsPath` for JSON responses (defaults to common paths such as `results`, `items`, `torrents`, `data`).
- `apiKeyEnv`, optional `apiKeyQuery` or `apiKeyHeader`/`apiKeyPrefix` for credentials stored in Settings → Environment variables (never commit keys).
- `maxResults`, `timeoutMs`, `ttlMs`, `priority`, optional `headers`.
- `TORRENT_ALLOW_INTERNAL=1` only when testing against a local fixture feed. By default private/internal hosts are blocked.
- `AUTO_REFRESH=0` can disable the background refresh scheduler in tests.

Torrent results are normalized into Stremio stream objects with `infoHash` and `fileIdx` so Stremio downloads and plays while downloading. The addon matches release names to series, season and episode, extracts 480p/720p/1080p/4K quality, file size, seeders/leechers, language and source type, validates trackers/magnet links, ranks by seeders then quality, and exposes provider status at `/api/torrent/providers`, `/api/config` (`streaming.torrent`) and `/health`. The player UI includes torrent source-type, provider and quality filters plus metadata badges and magnet links. Existing catalog and direct streaming providers remain unchanged.
