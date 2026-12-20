# GoGoPlay Events API + PlayZ TV Helper

Public workspace for the **GoGoPlay Events API** (Cloudflare Worker) and the **PlayZ TV
live-events helper** (`playz_live.py`).

| Project | What it is |
|---|---|
| [`goplay-events-api/`](goplay-events-api/README.md) | Cloudflare Worker that decrypts and normalizes PlayZ TV sports events into a clean JSON API for the GoGoPlay Android app. Live at <https://goplay-events-api.nehaldiu.workers.dev>. |
| [`playz_live.py`](playz_live.py) | Python CLI helper to list PlayZ TV live/upcoming events, resolve streams, and play them with ffplay/mpv/VLC. |
| [`.github/workflows/events-automation.yml`](.github/workflows/events-automation.yml) | GitHub Actions automation (every 5 minutes + external trigger support). |

## Repository layout

```
.
├── .github/workflows/events-automation.yml   # 5-minute GitHub Actions automation
├── goplay-events-api/                        # Cloudflare Worker (events API)
│   ├── src/index.js                          # Worker source
│   ├── test/run-local.mjs                    # Local integration tests
│   ├── android/GoGoPlayEventsClient.kt       # Android client
│   ├── docs/ANDROID_INTEGRATION.md           # Android integration guide
│   ├── README.md                             # Full API documentation
│   ├── package.json
│   └── wrangler.jsonc
├── playz_live.py                             # PlayZ TV Python helper
├── scripts/check-events.mjs                  # Probe used by the automation
└── README.md
```

## Quick start

**Events API** — see [`goplay-events-api/README.md`](goplay-events-api/README.md) for the
full endpoint reference.

```powershell
# Health check
curl.exe "https://goplay-events-api.nehaldiu.workers.dev/health?deep=1"

# Live events now (Dhaka time)
curl.exe "https://goplay-events-api.nehaldiu.workers.dev/api/v1/events/live?tz=Asia/Dhaka"

# Live + upcoming events
curl.exe "https://goplay-events-api.nehaldiu.workers.dev/api/v1/events/active?tz=Asia/Dhaka&limit=500"
```

**PlayZ helper**

```powershell
pip install pycryptodome
python playz_live.py live
python playz_live.py streams 1
```

**Local checks (same as the automation)**

```powershell
node scripts/check-events.mjs
cd goplay-events-api
node test/run-local.mjs
```

## GitHub automation

Workflow: `.github/workflows/events-automation.yml`

- **Schedule:** `*/5 * * * *` (UTC; every 5 minutes — GitHub's minimum cron interval).
- **Manual:** Actions tab → *Events API Automation* → *Run workflow*.
- **External trigger:** `repository_dispatch` or `workflow_dispatch` via the GitHub API.
- **What it does:** probes `/health?deep=1`, `/api/v1/events/live`, and
  `/api/v1/events/active`, writes a Markdown summary to the run page, then runs the
  Worker integration tests (`goplay-events-api/test/run-local.mjs`) when the upstream feed
  is healthy. If the upstream `events.txt` is unavailable, the run reports **DEGRADED**
  and still succeeds (integration tests are skipped), so upstream outages don't spam
  failed runs; real Worker failures still fail the run.

### Triggering every 5 minutes with cron-job.org

GitHub's built-in scheduler can be delayed by several minutes and is disabled on repos
with 60 days of no activity. To force a run on time, use a free
[cron-job.org](https://cron-job.org) job that calls the GitHub API:

1. GitHub → **Settings → Developer settings → Personal access tokens**:
   - Classic token with scopes **`repo`** + **`workflow`** (or)
   - Fine-grained token limited to this repository with **Actions: Read and write**.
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
