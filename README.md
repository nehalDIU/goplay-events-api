# GoGoPlay Events API + PlayZ TV Helper

Public workspace for the **GoGoPlay Events API** (Cloudflare Worker) and the **PlayZ TV
live-events helper** (`playz_live.py`), plus a GitHub Actions automation that keeps
[`event.json`](event.json) updated with the latest PlayZ TV active events (live + upcoming).

| Project | What it is |
|---|---|
| [`event.json`](event.json) | Latest active PlayZ TV events (live + upcoming), refreshed by GitHub Actions every 5 minutes. |
| [`goplay-events-api/`](goplay-events-api/README.md) | Cloudflare Worker that decrypts and normalizes PlayZ TV sports events into a clean JSON API for the GoGoPlay Android app. Live at <https://goplay-events-api.nehaldiu.workers.dev>. |
| [`playz_live.py`](playz_live.py) | Python CLI helper to list PlayZ TV live/upcoming events, resolve streams, and play them with ffplay/mpv/VLC. |
| [`.github/workflows/events-automation.yml`](.github/workflows/events-automation.yml) | GitHub Actions automation: refreshes `event.json` every 5 minutes. |

## Repository layout

```
.
├── .github/workflows/events-automation.yml   # 5-minute GitHub Actions automation
├── event.json                                # Latest active events (updated every 5 min)
├── goplay-events-api/                        # Cloudflare Worker (events API source)
│   ├── src/index.js                          # Worker source (decrypt + normalize)
│   ├── test/run-local.mjs                    # Local integration tests
│   ├── android/GoGoPlayEventsClient.kt       # Android client
│   ├── docs/ANDROID_INTEGRATION.md           # Android integration guide
│   ├── README.md                             # Full API documentation
│   ├── package.json
│   └── wrangler.jsonc
├── playz_live.py                             # PlayZ TV Python helper
├── scripts/sync-events.mjs                   # Fetches events and writes event.json
└── README.md
```

## Quick start

**Read the latest events JSON (static, updated every 5 minutes):**

```powershell
curl.exe "https://raw.githubusercontent.com/nehalDIU/goplay-events-api/main/event.json"
```

`event.json` shape:

```json
{
  "updatedAt": "2026-12-20T15:40:00.000Z",
  "source": "https://goplay-events-api.nehaldiu.workers.dev/api/v1/events/active?tz=Asia/Dhaka&limit=500",
  "counts": { "total": 74, "live": 5, "upcoming": 52, "ended": 17 },
  "total": 57,
  "events": [ { "id": "evt_...", "status": "live" } ]
}
```

**Run the updater locally (same as the automation):**

```powershell
node scripts/sync-events.mjs
```

**Events API endpoints** (full reference in [`goplay-events-api/README.md`](goplay-events-api/README.md)):

```powershell
curl.exe "https://goplay-events-api.nehaldiu.workers.dev/health?deep=1"
curl.exe "https://goplay-events-api.nehaldiu.workers.dev/api/v1/events/live?tz=Asia/Dhaka"
curl.exe "https://goplay-events-api.nehaldiu.workers.dev/api/v1/events/active?tz=Asia/Dhaka&limit=500"
```

**PlayZ helper**

```powershell
pip install pycryptodome
python playz_live.py live
python playz_live.py streams 1
```

## GitHub automation (`Update event.json`)

Workflow: `.github/workflows/events-automation.yml`

- **Schedule:** `*/5 * * * *` (UTC; every 5 minutes — GitHub's minimum cron interval).
- **Manual:** Actions tab → *Update event.json* → *Run workflow*.
- **External trigger:** `workflow_dispatch` or `repository_dispatch` via the GitHub API.
- **What it does:**
  1. Runs `node scripts/sync-events.mjs`.
  2. The script imports the Worker's decrypt/normalize code locally
     (`goplay-events-api/src/index.js`), fetches `/api/v1/events/active?tz=Asia/Dhaka&limit=500`
     and gets the live + upcoming events. **No Cloudflare deployment is needed.**
  3. If the events changed, it writes `event.json` and the workflow commits & pushes it
     (`chore: update event.json [skip ci]`). If nothing changed, no commit is made.
  4. If the upstream feed is unavailable, the run stays green and reports **DEGRADED**;
     `event.json` keeps its last good data until upstream recovers.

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

> **Upstream notice:** PlayZ's current upstream domain (`create-image-ai.fun`) is blocked
> by Cloudflare (HTTP 403). Until PlayZ provides a working upstream domain and
> `UPSTREAM_BASE` in `goplay-events-api/src/index.js` is updated, runs report **DEGRADED**
> and `event.json` keeps its last good data.
