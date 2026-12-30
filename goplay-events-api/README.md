# GoGoPlay Events API (Cloudflare Worker)

Real-time sports events API for the **GoGoPlay** Android app, deployed on Cloudflare Workers.
It sits in front of the PlayZ TV (`com.playz.tv` v2.6) upstream, downloads the encrypted `.txt`
payloads, decrypts them in the Worker (Web Crypto AES-CBC), normalizes everything into clean JSON
and resolves stream entries on demand.

| | |
|---|---|
| **Live base URL** | `https://events.nehal.bond` (also `https://goplay-events-api.nehaldiu.workers.dev`) |
| **Worker name** | `goplay-events-api` |
| **Cloudflare account** | `Nehaldiu@gmail.com's Account` (`aa99ddc40153ab1ceab9f2b9f26b2c85`) |
| **Events source** | Cloudflare KV snapshot `EVENTS_KV` (`goplay-events-kv`: `events:snapshot` + `events:meta`), written by GitHub Actions every 5 min only on content change; live upstream is fallback |
| **Upstream (fallback / non-event endpoints)** | `https://india-bs.shop/` (`User-Agent: okhttp/4.12.0`) |
| **Auth** | Open by default. Optional `API_KEY` secret â†’ `X-API-Key` header |
| **Source** | `src/index.js` (ES module Worker, zero npm dependencies) |

**Events endpoints** (`/api/v1/events`, `/events/live`, `/events/upcoming`, `/events/active`,
`/events/{id}`, `/events/{id}/streams`) are served from the active-only Cloudflare KV snapshot:
every request reads KV directly (no Worker memory/Cache API layer), sends `Cache-Control: no-store`,
and includes `meta.cache.layer = "kv"` + `meta.snapshot = { updatedAt, sha, ageMs }` (plus a
`warning` when older than 15 minutes). If the KV snapshot is missing/empty/unreachable, the Worker
falls back to the live upstream (`meta.fallback.active = true`). Other endpoints (`/sports`,
`/tv/*`, `/highlights`, `/categories`, `/channels/*/streams`) remain live-upstream with caching.

> Live snapshot check at **2026-12-20 16:07 UTC (22:07 Dhaka)**: 106 visible events
> (24 live, 55 upcoming, 27 ended), 39 visible sports categories, 110 visible TV categories,
> 36 visible highlights, 39 event categories.

---

## 1. Quick start

```powershell
# Health check (deep=1 also fetches & decrypts events.txt upstream)
curl.exe "https://goplay-events-api.nehaldiu.workers.dev/health?deep=1"

# Everything the Events screen needs: live + upcoming, with Dhaka local fields
curl.exe "https://goplay-events-api.nehaldiu.workers.dev/api/v1/events/active?tz=Asia/Dhaka&limit=500"

# Only live events right now (poll this every 30s while the screen is visible)
curl.exe "https://goplay-events-api.nehaldiu.workers.dev/api/v1/events/live?tz=Asia/Dhaka"

# Streams for an event (use the streamsEndpoint from the event object)
curl.exe "https://goplay-events-api.nehaldiu.workers.dev/api/v1/events/evt_76edca8a6ab7/streams"

# Resolve sp/embed resolvers server-side (best-effort; see Â§6 for IP binding)
curl.exe "https://goplay-events-api.nehaldiu.workers.dev/api/v1/events/evt_76edca8a6ab7/streams?resolve=1"

# Sports categories, their channels, and a channel's streams
curl.exe "https://goplay-events-api.nehaldiu.workers.dev/api/v1/sports"
```

Every response is JSON with CORS `Access-Control-Allow-Origin: *`.

### Response envelope

Success:

```json
{
  "success": true,
  "generatedAt": "2026-12-17T12:59:09.128Z",
  "meta": { "...": "endpoint-specific metadata" },
  "data": [ "...": "array or object" ]
}
```

Error:

```json
{
  "success": false,
  "generatedAt": "2026-12-17T12:59:09.128Z",
  "error": { "code": "EVENT_NOT_FOUND", "message": "Event 'evt_x' not found" }
}
```

| HTTP | Meaning |
|---|---|
| 200 | OK |
| 400 | Bad query parameter / bad id (`INVALID_PARAM`, `INVALID_CHANNEL_ID`, ...) |
| 401 | `UNAUTHORIZED` (only when `API_KEY` secret is configured) |
| 404 | `EVENT_NOT_FOUND`, `SPORT_NOT_FOUND`, `CATEGORY_NOT_FOUND`, `HIGHLIGHT_NOT_FOUND`, `NOT_FOUND` |
| 405 | `METHOD_NOT_ALLOWED` (only `GET`, `HEAD`, `OPTIONS`) |
| 500 | `INTERNAL_ERROR` |
| 503 | `UPSTREAM_UNREACHABLE` on `/health?deep=1` |

---

## 2. Endpoints

Base path: `https://goplay-events-api.nehaldiu.workers.dev/api/v1`

| Method | Endpoint | What it returns |
|---|---|---|
| GET | `/events` | Visible events with computed status. See filters below. |
| GET | `/events/live` | Shortcut: `status=live` |
| GET | `/events/upcoming` | Shortcut: `status=upcoming` |
| GET | `/events/active` | Shortcut: `status=live,upcoming` (excludes stale ended events) |
| GET | `/events/{id}` | One event (optional `?tz=Asia/Dhaka`) |
| GET | `/events/{id}/streams` | Stream list for the event; add `?resolve=1` to resolve `sp`/`embed` resolvers |
| GET | `/categories` | Event categories + logos (`[{name, logo}]`, 39 items) |
| GET | `/sports` | Sports channel categories (39 visible / 49 total) |
| GET | `/sports/{id}/channels` | Channels of a custom sports category (e.g. "Sports" â†’ 157 visible channels) |
| GET | `/channels/{id}/streams` | Streams for a channel returned by a channels endpoint |
| GET | `/tv/categories` | General TV categories (107 visible / 172 total) |
| GET | `/tv/categories/{id}/channels` | Channels of a custom TV category |
| GET | `/highlights` | Match highlights (58 visible / 62 total) |
| GET | `/highlights/{id}/streams` | Streams for a highlight |
| GET | `/health` | Worker health; `?deep=1` checks upstream reachability (`/health` is outside `/api/v1` too) |
| GET | `/` | API index / self-documentation JSON |

### 2.1 `GET /events` query parameters

| Param | Example | Description |
|---|---|---|
| `status` | `live`, `upcoming`, `ended`, `active`, `all`, or comma list `live,upcoming` | Default `all`. `active` = live + upcoming. |
| `category` | `Football` or `Football,Cricket` | Case-insensitive exact match. |
| `date` | `2026-12-17` or `17/12/2026` | Filters on start date. With `tz`, matches the local date; without `tz`, matches UTC date. |
| `from` / `to` | `2026-12-17` or ISO timestamp | Inclusive start-time range. Date-only `from` = 00:00:00.000Z, `to` = 23:59:59.999Z. |
| `q` | `madrid` | Case-insensitive search in `eventName`, `teamA`, `teamB`, `category`. |
| `hot` | `1` / `true` | Only events flagged `isHot`. |
| `tz` | `Asia/Dhaka` | Adds `startLocal`, `startLocalIso`, `startLocalDate`, `startLocalTime`, `endLocal` to each event and sets `meta.timezone`. |
| `limit` | `100` (default, max 500) | Page size. |
| `offset` | `0` | Pagination offset. |

`meta` for list endpoints looks like:

```json
{
  "apiVersion": "v1",
  "timezone": "Asia/Dhaka",
  "sourceTimezone": "UTC",
  "now": "2026-12-17T12:59:09.128Z",
  "counts": { "total": 74, "live": 5, "upcoming": 52, "ended": 17, "unknown": 0 },
  "filters": { "status": "active", "category": null, "date": null, "from": null, "to": null, "q": null, "hot": null },
  "pagination": { "total": 57, "returned": 57, "limit": 500, "offset": 0 },
  "cache": { "layer": "kv", "dataAgeMs": 42310 },
  "snapshot": {
    "updatedAt": "2026-12-30T10:30:00.000Z",
    "sha": "9228d8dcfa2b...",
    "ageMs": 42310
  }
}
```

`counts` is global across all visible events in the source (no filters applied), so the app can
show badge counts; `pagination.total` is the count after filters. When KV is unavailable and the
Worker falls back to live upstream, `meta` instead contains `cache.layer` (`memory`/`miss`/...)
and `fallback: { active: true, source: "upstream", reason }`; `meta.snapshot` is absent. When
`meta.snapshot.ageMs > 15 minutes`, `meta.snapshot.stale = true` and both `meta.snapshot.warning`
and `meta.warning` are set.

### 2.2 Event object

```json
{
  "id": "evt_76edca8a6ab7",
  "category": "Football",
  "categoryLogo": "https://cat-logo.pages.dev/football-shite.png",
  "eventName": "ASEAN Club Championship",
  "teamA": "Shan United",
  "teamB": "Port FC",
  "match": "Shan United vs Port FC",
  "teamAFlag": "https://...",
  "teamBFlag": "https://...",
  "eventLogo": "https://...",
  "startTime": "2026-12-17T11:30:00.000Z",
  "endTime": "2026-12-17T13:50:00.000Z",
  "estimatedEndTime": "2026-12-17T13:50:00.000Z",
  "date": "17/12/2026",
  "time": "11:30:00",
  "status": "live",
  "isLive": true,
  "isHot": false,
  "priority": -1,
  "strokeColor": "#33FFFFFF",
  "streamNames": ["PlayZ TV Live", "FAST HD", "HD STREAM [BK["],
  "hasStreams": true,
  "streamsEndpoint": "https://goplay-events-api.nehaldiu.workers.dev/api/v1/events/evt_76edca8a6ab7/streams",
  "startLocal": "2026-12-17 17:30",
  "startLocalIso": "2026-12-17T17:30:00",
  "startLocalDate": "2026-12-17",
  "startLocalTime": "17:30:00",
  "endLocal": "2026-12-17 19:50"
}
```

Important details:

- **`startTime` / `endTime` are UTC ISO-8601.** Upstream `date` (`DD/MM/YYYY`) + `time` (`HH:MM:SS`)
  are UTC (verified against real kickoff times). They are converted to `...Z` timestamps, so
  Android can format to the device timezone. `date` / `time` / `endDate` / `endTimeRaw` preserve
  the raw upstream values.
- **`status`** is computed at request time: `upcoming`, `live`, `ended` (or `unknown` if the date
  is invalid). `estimatedEndTime` = upstream `end_date`/`end_time` when present. When upstream has
  **no end time** (`openEnded: true`, `endTime: null`, `endTimeSource: "open-ended-estimate"`), the
  PlayZ app never marks the event ended â€” it stays `live` from kickoff for up to 24 hours
  (e.g. Test cricket "South Africa vs England" started 08:00 UTC with no end time, so it remains
  live all day like in the main PlayZ app).
- **`eventName`** is the league/tournament/event name from upstream; **`match`** is `teamA vs teamB`
  (or just `teamA` when both are identical, e.g. "Darts vs Darts"). Use `eventName` as the subtitle
  and `match` as the title, or combine them.
- **`streamNames`** comes from upstream `link_names` and may be empty even when `hasStreams=true`
  and the stream file contains a `PlayZ TV Live` resolver entry. Always call `streamsEndpoint` for
  streams; do not rely on `streamNames` to decide playability.
- `streamsEndpoint` is absolute and can be passed directly to `GoGoPlayEventsClient` or OkHttp.

### 2.3 `GET /events/{id}/streams`

Returns the event's streams from the Cloudflare KV snapshot (the snapshot stores resolved stream
metadata captured by the GitHub Actions sync; fallback live upstream mode reads the encrypted
`pro/...txt` file directly).

Query: `resolve=1` (optional) â†’ re-resolves `sp`/`embed`/`resolver` streams live at request
time. If live resolution fails, the snapshot's last resolved URL (top-level `url`) is kept as
fallback and `resolved.ok = false` reports the live error.

```json
{
  "index": 1,
  "name": "PlayZ TV Live",
  "type": "sp",
  "scheme": 0,
  "url": null,
  "headers": {},
  "drm": null,
  "resolverUrl": "https://ppv.ppprb.workers.dev/?q=U2hhbiUyMFVuaXRlZCUyMHZzJTIwUG9ydCUyMEZD",
  "resolverKey": "playback_url",
  "resolverMethod": "GET",
  "flags": { "hasHeader": false, "hasVpnDetection": false, "customUa": false }
}
```

With `?resolve=1` each stream gets a `resolved` object, and when the top-level `url` was empty it
is filled with the resolved URL (plus `headers` and `"isResolved": true`):

```json
{
  "index": 1,
  "name": "PlayZ TV Live",
  "type": "sp",
  "url": "http://193.47.62.59/hls/FRRRAAA.m3u8",
  "headers": {
    "Referer": "http://www.fawanews.sc/",
    "Origin": "http://www.fawanews.sc",
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) ..."
  },
  "resolved": {
    "ok": true,
    "resolverType": "sp",
    "url": "http://193.47.62.59/hls/FRRRAAA.m3u8",
    "headers": { "Referer": "...", "Origin": "...", "User-Agent": "..." }
  }
}
```

Stream `type` values:

| `type` | Meaning | How to play |
|---|---|---|
| `direct` | `url` already present | Use `url` + `headers`. `.m3u8` = HLS, `.mpd` = DASH, `.flv` = FLV/HTTP stream. |
| `sp` | Stream-server resolver (`tokenApi.type = "sp"`) | GET `resolverUrl` (encode spaces), read JSON key `link_key` (usually `playback_url`). Value may be URL-encoded and may contain `\|referer=...&user-agent=...`. Or use `?resolve=1`. |
| `embed` | Embed page (`tokenApi.type = "embed"`) | Load `resolverUrl` in a WebView, or try `?resolve=1` (best-effort extraction; most embed pages are obfuscated HTML and need a WebView). |
| `resolver` | Other `tokenApi` type | Same resolver pattern. |
| `unavailable` / `unknown` | No usable URL / token | Skip. |

Other stream fields:

- `drm`: `{ "kid": "...", "key": "...", "type": "clearkey", "raw": "kid:key" }` or `null`.
  Non-null means the DASH stream is CENC-encrypted with ClearKey.
- `flags`: `hasHeader`, `hasVpnDetection`, `customUa` from upstream (UI hints only).
- `audio`, `tag` are passed through when upstream includes them.

### 2.4 Categories, sports, channels, highlights

- `GET /categories` â†’ `data: [{ "name": "American football", "logo": "https://..." }, ...]` (39).
- `GET /sports` â†’ visible sports categories by default (`?includeHidden=1` for all 49):

```json
{
  "id": "sp_Y2hhbm5lbHMvVTNCdmNuUnpJREUzTmpjd01EY3dNamMxTmpjLnR4dA",
  "name": "Sports",
  "logo": "https://...",
  "type": "custom",
  "visible": true,
  "hasHeader": false,
  "hasVpnDetection": false,
  "customUa": false,
  "xorKey": "",
  "m3uUrl": null,
  "channelsEndpoint": "https://goplay-events-api.nehaldiu.workers.dev/api/v1/sports/sp_.../channels"
}
```

  - `type: "custom"` â†’ call `channelsEndpoint` to get channels, then each channel's `streamsEndpoint`.
  - `type: "m3u"` â†’ `m3uUrl` is an external M3U playlist URL; `channelsEndpoint` returns
    `data: []` with `meta.m3uUrl` (or call `/sports/{id}/channels` anyway to get the URL).

- `GET /sports/{id}/channels` â†’ `data: [{ id: "ch_...", name: "Willow", logo, visible, isPlaylist, streamNames, streamsEndpoint }]`.
- `GET /tv/categories` â†’ same item shape as `/sports`, with `channelsEndpoint` pointing at
  `/api/v1/tv/categories/{id}/channels` for `custom` items.
- `GET /tv/categories/{id}/channels` â†’ same channel list as `/sports/{id}/channels`.
- `GET /channels/{id}/streams` â†’ same stream list as `/events/{id}/streams` (supports `?resolve=1`).
- `GET /highlights` â†’ visible highlights, newest first:
  `{ id, category, eventName, teamA, teamB, teamAScore, teamBScore, eventLogo, teamAFlag, teamBFlag, date, time, startTime, streamNames, hasStreams, streamsEndpoint }`.
  Filter with `?category=Football`, `?q=...`, `?includeHidden=1`.
- `GET /highlights/{id}/streams` â†’ stream list for a highlight (`prohighighlts/...txt`).

---

## 3. Architecture / real-time workflow

```
GitHub Actions (every 5 minutes)
  scripts/sync-events.mjs (local Worker code, no KV binding -> live upstream)
    ├─ upstream unavailable/no active events -> job FAILS, files & KV untouched
    └─ success -> rewrite event.json + event.m3u (fresh timestamps)
                  canonical hash (updatedAt excluded)
                    ├─ == KV events:meta.sha (and snapshot matches) -> skip KV
                    └─ different / missing -> PUT events:snapshot + events:meta (2 retries)
                  commit + push event.json + event.m3u every run
                              │
                              ▼
Cloudflare KV namespace goplay-events-kv
  events:snapshot = event.json payload (active events only, resolved streams)
  events:meta     = { sha, updatedAt, pushedAt, total, counts, ... }
                              │
GoGoPlay Android app          │
        │  HTTPS GET (JSON, CORS *)  Cache-Control: no-store for events
        ▼
Cloudflare Worker  events.nehal.bond  (goplay-events-api)
        ├─ /api/v1/events* + /events/{id}/streams
        │    └─ read KV on EVERY request (no memory/edge cache); status/counts
        │       computed at request time; streams from snapshot metadata;
        │       ?resolve=1 re-resolves live, snapshot URL fallback on error
        │       └─ KV missing/empty/unreachable -> live upstream fallback
        └─ /sports, /tv/*, /highlights, /categories, /channels/*/streams
             └─ live upstream with memory/edge cache (unchanged)
                              │
                              ▼  HTTPS GET, User-Agent: okhttp/4.12.0, cache-busted
https://india-bs.shop/{events.txt | event_cats.txt | sports.txt |
                       categories.txt | highlights.txt |
                       pro/*.txt | channels/*.txt | prohighighlts/*.txt}
        │  encrypted text/plain (current interceptor-wrapped format or classic
        │  Base64 transform, both AES-128-CBC with certificate-derived key)
        ▼
Worker decrypts with Web Crypto (same Px.app algorithm), parses JSON,
normalizes field names, converts naive UTC date/time -> ISO-8601 UTC,
computes upcoming/live/ended status, and returns clean JSON
        └─ streams: parses `url|headers`, ClearKey `kid:key`, tokenApi sp/embed
```

Real-time behavior:

- **Events endpoints run from the KV snapshot** produced by GitHub Actions every 5 minutes.
  There is no push/websocket and no Worker/edge/client cache for these endpoints: each request
  reads KV directly and sends `Cache-Control: no-store`. Status (`live`/`upcoming`/`ended`) is
  recomputed on every request from `startTime`/`estimatedEndTime`, so kickoff/end transitions are
  accurate between syncs. KV propagation is up to ~60 seconds.
- KV is updated only when real snapshot content changes (`updatedAt` excluded from the canonical
  SHA-256 hash stored in `events:meta.sha`). The snapshot is **active-only** (live + upcoming);
  ended-event history is not retained. If the snapshot is old, it is still served with
  `meta.snapshot.ageMs` and a `warning` once older than 15 minutes.
- If the KV snapshot is missing/empty/unreachable, event endpoints fall back to live upstream:
  `events.txt` is cached for **15 seconds** in isolate memory + Cloudflare Cache API; stream files
  (`pro/...`) for **30 seconds**; static lists for **5 minutes**; on upstream failure the last
  in-memory copy is served for up to 30 minutes (`meta.cache.layer = "stale-memory"` and
  `meta.warning`). `meta.fallback.active = true` indicates fallback mode.
- Streams for events come from the snapshot metadata (already-resolved URLs + headers). With
  `?resolve=1`, the Worker reconstructs the `tokenApi` resolver metadata and re-resolves live; if
  that fails it keeps the snapshot URL. Non-event streams (`/channels/*/streams`,
  `/highlights/*/streams`) stay live-upstream and cached 30 seconds.
- Recommended app polling: **30s** for `/events/live` and **60s** for `/events/active` while the
  screen is visible.
- Response headers for events/streams are `Cache-Control: no-store` (no ETag/304); other endpoints
  stay cached (`public, max-age=60...`, `/categories` 300s).

### Encryption (already implemented in the Worker)

Reverse-engineered from `libnative-lib.so` (`Px.app`) + OkHttp interceptor `Lnf/b.b`
and the APK signing certificate. Two payload formats are currently served by the same host
and the Worker auto-detects both:

1. **Classic format** (`event_cats.txt`): standard Base64 decode â†’ swap adjacent bytes â†’
   reverse bytes â†’ standard Base64 decode.
2. **Interceptor-wrapped format** (`events.txt`, `categories.txt`, `sports.txt`,
   `highlights.txt`): swap adjacent characters â†’ reverse string â†’ standard Base64 decode â†’
   verify and strip the trailing `BA@GB` marker â†’ apply the classic pipeline to the result.
3. AES-128-CBC decrypt + PKCS#7 unpad.
4. Key: `cz14RStkN01PVE5w` (derived from `SHA-256(META-INF/PLAYZ-AL.RSA cert DER)` â†’ Base64 â†’
   reverse â†’ swap adjacent pairs â†’ Base64 â†’ first 16 bytes); IV: `WTlEvckd2UR41sdk`.
5. The key is derived from this APK's signing certificate. If PlayZ TV re-signs the APK, the key
   and ciphertext change; update `KEY_ASCII` in `src/index.js` then redeploy.

---

## 4. Stream playback notes

- **HTTP headers** from upstream (`url|Referer=...&user-agent=...`) are already split into `url`
  and `headers` by the Worker. Send them with the manifest and media requests.
- **`sp` resolution**: `resolverUrl` sometimes contains unencoded spaces (e.g.
  `?q=WWE Monday Night RAW`). Encode spaces as `%20` before calling. Response is JSON with
  `playback_url`, which may be URL-encoded (`https%3A%2F%2F...`) and may include
  `|referer=...&user-agent=...`. Decode, split on `|`, send the headers.
- **IP binding**: `sp` playback URLs often contain `ip=<caller-ip>&token=...`, and Hotstar-style
  links carry `Cookie=hdntl=exp=...~hmac=...`. For reliable playback resolve these **on the
  Android device** (so `ip` = the device's IP). `?resolve=1` is convenient for quick tests and
  non-IP-bound resolvers, but Cloudflare's egress IP is used when the Worker resolves it.
- **ClearKey DRM**: streams with `drm != null` and a `.mpd` URL are encrypted DASH. Stock
  `ffplay`/VLC cannot decode CENC. Use Shaka Player in a WebView (`clearKeys: {kid: key}`),
  a ClearKey-capable Media3/ExoPlayer setup, or simply prefer a non-DRM stream when one exists
  (most events also have direct HLS / `sp` HLS streams).
- **Tokens expire**: re-fetch the stream list when playback returns 403/410; the Worker caches
  stream files only 30s.

---

## 5. Optional API key

The API is open right now (no key). To restrict it later:

1. Set a secret on the Worker named `API_KEY` (Cloudflare dashboard â†’ Workers â†’ `goplay-events-api`
   â†’ Settings â†’ Variables and Secrets, or `wrangler secret put API_KEY`).
2. Clients must send `X-API-Key: <value>` (or `?api_key=<value>`).

`/api/v1/*` endpoints and `/health` enforce it when `env.API_KEY` exists; `/` stays open.

---

## 6. Project layout

```
goplay-events-api/
â”œâ”€â”€ src/index.js                  # Worker source (router, crypto, loaders, presenters)
â”œâ”€â”€ wrangler.jsonc                # Wrangler config for redeploys
â”œâ”€â”€ package.json                  # npm test / dev / deploy scripts
â”œâ”€â”€ test/run-local.mjs            # Local integration test against live upstream (109 assertions)
â”œâ”€â”€ android/GoGoPlayEventsClient.kt  # Drop-in OkHttp + org.json client for Android
â”œâ”€â”€ docs/ANDROID_INTEGRATION.md   # Step-by-step GoGoPlay integration guide
â””â”€â”€ README.md
```

Local test (hits the live upstream from Node, no deploy needed):

```powershell
cd D:\Poject\@REA\goplay-events-api
node test/run-local.mjs
```

Redeploy with Wrangler (needs `wrangler login` for account `aa99ddc40153ab1ceab9f2b9f26b2c85`):

```powershell
cd D:\Poject\@REA\goplay-events-api
npx wrangler deploy
```

Or upload through Cloudflare MCP (`workers_legacy_scripts_content_update` with
`main_module: "index.js"`), then ensure the KV binding exists via
`workers_legacy_scripts_scriptAndVersionSettings_edit` with
`{ type: "kv_namespace", name: "EVENTS_KV", namespace_id: "4782e849ee2645ffb379a39c7fe7e017" }`
(currently configured on the live Worker).

---

## 7. Connect the GoGoPlay Android app

See **[`docs/ANDROID_INTEGRATION.md`](docs/ANDROID_INTEGRATION.md)** and the ready-to-use
[`android/GoGoPlayEventsClient.kt`](android/GoGoPlayEventsClient.kt).

Short version:

1. Add OkHttp (`com.squareup.okhttp3:okhttp:4.12.0`) if not already present.
2. Copy `android/GoGoPlayEventsClient.kt` into the app module (keep package `com.goplay.events` or
   change it).
3. Create one client: `val eventsApi = GoGoPlayEventsClient()`.
4. Events screen: `eventsApi.getActiveEvents { ... }` and poll every 60s.
   Live strip: `eventsApi.getLiveEvents { ... }` and poll every 30s.
5. Streams: `eventsApi.getStreams(event.id) { ... }` â†’ play `direct` streams with ExoPlayer/Media3
   using `url` + `headers`; resolve `sp` on device or with `resolve = true`; handle ClearKey as
   described in the Android guide.
