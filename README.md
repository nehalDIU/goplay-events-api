# GoGoPlay Events API + PlayZ TV Helper

Public workspace for the **GoGoPlay Events API** (Cloudflare Worker) and the **PlayZ TV
scraper/helper** (`playz_live.py`). A GitHub Actions automation scrapes the active PlayZ TV
events (live + upcoming) every 5 minutes and publishes:

- [`event.json`](event.json) — all active events with resolved stream metadata (committed every run)
- [`event.m3u`](event.m3u) — a ready-to-play IPTV M3U playlist of those events/streams (committed every run)
- **Cloudflare KV snapshot** (`goplay-events-kv`: `events:snapshot` + `events:meta`) — updated only
  when the canonical snapshot content changes (`updatedAt` excluded). The Worker serves the
  `events.nehal.bond` events API from this KV snapshot (no cache, `Cache-Control: no-store`), with
  live `india-bs.shop` upstream only as a fallback when KV is missing/empty/unreachable.

| Project | What it is |
|---|---|
| [`event.json`](event.json) | Latest active PlayZ TV events (live + upcoming) with stream info, refreshed every 5 minutes. |
| [`event.m3u`](event.m3u) | Latest playable M3U playlist (live events + upcoming matches), refreshed every 5 minutes. |
| [`goplay-events-api/`](goplay-events-api/README.md) | Cloudflare Worker that decrypts and normalizes PlayZ TV sports events into a clean JSON API for the GoGoPlay Android app. Live at <https://goplay-events-api.nehaldiu.workers.dev>. |
| [`playz_live.py`](playz_live.py) | Python CLI helper to list PlayZ TV live/upcoming events, resolve streams, and play them with ffplay/mpv/VLC. |
| [`.github/workflows/events-automation.yml`](.github/workflows/events-automation.yml) | GitHub Actions automation: scrapes events and refreshes `event.json` + `event.m3u` every 5 minutes. |

## Repository layout

```
.
├── .github/workflows/events-automation.yml   # 5-minute GitHub Actions automation
├── event.json                                # Latest active events + streams
├── event.m3u                                 # Latest event M3U playlist
├── goplay-events-api/                        # Cloudflare Worker (events API source)
│   ├── src/index.js                          # Worker source (decrypt + normalize)
│   ├── test/run-local.mjs                    # Local integration tests
│   ├── android/GoGoPlayEventsClient.kt       # Android client
│   ├── docs/ANDROID_INTEGRATION.md           # Android integration guide
│   ├── README.md                             # Full API documentation
│   ├── package.json
│   └── wrangler.jsonc
├── playz_live.py                             # PlayZ TV Python helper
├── scripts/sync-events.mjs                   # Scraper: writes event.json + event.m3u + canonical hash
├── scripts/push-events-kv.mjs                # Publishes snapshot to Cloudflare KV only when content changed
├── scripts/lib/m3u.mjs                       # M3U generator/helpers
├── docs/EVENTS_KV_SNAPSHOT_PLAN.md           # Architecture + locked decisions for the KV snapshot pipeline
└── README.md
```

## Quick start

**Use the M3U playlist** in VLC, TiviMate, OTT Navigator, Kodi, or any IPTV player
(open as a network URL):

```text
https://raw.githubusercontent.com/nehalDIU/goplay-events-api/main/event.m3u
```

```powershell
curl.exe "https://raw.githubusercontent.com/nehalDIU/goplay-events-api/main/event.m3u"
```

**Read the latest events JSON:**

```text
https://raw.githubusercontent.com/nehalDIU/goplay-events-api/main/event.json
```

```powershell
curl.exe "https://raw.githubusercontent.com/nehalDIU/goplay-events-api/main/event.json"
```

`event.json` shape:

```json
{
  "updatedAt": "2026-12-20T16:00:00.000Z",
  "source": "https://goplay-events-api.nehaldiu.workers.dev/api/v1/events/active?tz=Asia/Dhaka&limit=500",
  "playlist": "event.m3u",
  "playlistEntries": 120,
  "counts": { "total": 74, "live": 5, "upcoming": 52, "ended": 17, "unknown": 0 },
  "total": 57,
  "events": [
    {
      "id": "evt_...",
      "category": "Football",
      "eventName": "Serie A",
      "match": "Atalanta vs Roma",
      "status": "live",
      "startTime": "2026-12-20T20:00:00.000Z",
      "startLocal": "2026-12-21 02:00",
      "streams": [
        {
          "index": 1,
          "name": "HD",
          "type": "direct",
          "url": "https://...",
          "headers": { "User-Agent": "okhttp/4.12.0", "Referer": "https://..." },
          "drm": null,
          "playable": true
        }
      ]
    }
  ]
}
```

**Run the scraper locally (same as the automation):**

```powershell
node scripts/sync-events.mjs
```

**M3U format:** each entry has `#EXTINF` (`tvg-id`, `tvg-name`, `tvg-logo`,
`group-title="Live Events - <category>"`), `#EXTVLCOPT` headers, `#KODIPROP` manifest/ClearKey
tags, and a pipe-delimited header suffix on the URL for older players. Only resolved
playable streams are included.

**Playback notes:**

- Direct/HLS streams play in normal IPTV players. ClearKey DASH streams need a
  ClearKey-capable player (e.g. TiviMate/OTT Navigator/Kodi with adaptive inputstream);
  plain VLC/ffplay cannot decrypt CENC DASH.
- `sp`/`embed` resolver streams are resolved best-effort during the GitHub Actions run.
  IP-bound `sp` URLs or short-lived tokens may expire or be tied to the runner's IP;
  direct/HLS entries are the most reliable. The playlist refreshes every 5 minutes.
- This repository is public, so the stream URLs/headers written to `event.json` and
  `event.m3u` are publicly readable.

**Events API endpoints** (full reference in [`goplay-events-api/README.md`](goplay-events-api/README.md)).
Custom domain: `https://events.nehal.bond` (also `https://goplay-events-api.nehaldiu.workers.dev`):

```powershell
curl.exe "https://events.nehal.bond/health?deep=1"
curl.exe "https://events.nehal.bond/api/v1/events/live?tz=Asia/Dhaka"
curl.exe "https://events.nehal.bond/api/v1/events/active?tz=Asia/Dhaka&limit=500"
```

**PlayZ helper**

```powershell
pip install pycryptodome
python playz_live.py live
python playz_live.py streams 1
```

## GitHub automation (`Update event.json and event.m3u`)

Workflow: `.github/workflows/events-automation.yml`

- **Schedule:** `*/5 * * * *` (UTC; every 5 minutes — GitHub's minimum cron interval).
- **Manual:** Actions tab → *Update event.json and event.m3u* → *Run workflow*.
- **External trigger:** `workflow_dispatch` or `repository_dispatch` via the GitHub API.
- **What it does:**
  1. Runs `node scripts/sync-events.mjs`.
  2. The script imports the Worker's decrypt/normalize code locally
     (`goplay-events-api/src/index.js`, **without** an `EVENTS_KV` binding), fetches
     `/api/v1/events/active?tz=Asia/Dhaka&limit=500`, keeps only live + upcoming events
     (active-only snapshot), and resolves streams via `/api/v1/events/{id}/streams?resolve=1`.
  3. It **always** rewrites `event.json` + `event.m3u` with a fresh timestamp and emits a
     canonical snapshot hash (SHA-256 of `event.json` with `updatedAt` set to `null`).
  4. The workflow commits and pushes both files on every successful run
     (`chore: update event.json and event.m3u [skip ci]`) — even when only the timestamp changed.
  5. Then `node scripts/push-events-kv.mjs` compares that hash with Cloudflare KV's
     `events:meta.sha` (and verifies `events:snapshot` matches). If equal, KV is skipped; if
     different/missing/inconsistent, it PUTs `events:snapshot` + `events:meta` (2 retries on
     failure, then the job fails).
  6. If the upstream feed is unavailable or returns no active events, `sync-events.mjs` exits
     non-zero: the run fails (red) and neither `event.json`/`event.m3u` nor KV is changed.
- **Required GitHub Actions secrets** (set on the repo):
  `CLOUDFLARE_API_TOKEN` (scoped **Account → Workers KV Storage: Edit**),
  `CLOUDFLARE_ACCOUNT_ID`, `EVENTS_KV_NAMESPACE_ID` (`goplay-events-kv`).
- **Tuning (optional):** `EVENT_STREAM_CONCURRENCY` controls how many events resolve streams
  in parallel (default `4`).

### Triggering every 5 minutes with cron-job.org

GitHub's built-in scheduler can be delayed by several minutes and is disabled on repos
with 60 days of no activity. To force a run on time, use a free
[cron-job.org](https://cron-job.org) job that calls the GitHub API:

1. GitHub → **Settings → Developer settings → Personal access tokens**:
   - Classic token with scopes **`repo`** + **`workflow`** (or)
   - Fine-grained token limited to this repository with **Actions: Read and write**,
     **Contents: Read and write**.
2. Create a cron-job.org job:
   - **URL:** `https://api.github.com/repos/nehalDIU/goplay-events-api/actions/workflows/events-automation.yml/dispatches`
   - **Schedule:** every 5 minutes
   - **Request method:** `POST`
   - **Headers:**
     - `Authorization: Bearer <YOUR_GITHUB_TOKEN>`
     - `Accept: application/vnd.github+json`
     - `X-GitHub-Api-Version: 2022-11-28`
     - `Content-Type: application/json`
   - **Request body (raw JSON):** `{"ref":"main"}`
3. Save and enable. A successful trigger returns HTTP **204 No Content** and a new run
   appears in the Actions tab within a few seconds.

Alternative (repository dispatch): `POST https://api.github.com/repos/nehalDIU/goplay-events-api/dispatches`
with body `{"event_type":"cron-refresh"}` and the same headers.

> **Upstream notice:** PlayZ TV's current live upstream is `https://india-bs.shop/`
> (used by the Worker and the GitHub Actions sync as the fallback/source); older hosts
> (`adsaddaa.shop`, `create-image-ai.fun`) are dead or blocked. The Worker supports both the
> current interceptor-wrapped `.txt` payloads and the classic payload format still used by
> `event_cats.txt`.
