# Events API — GitHub → Cloudflare KV Snapshot Sync (Implementation Plan)

- **Status:** Planned — implementation pending (decision locked on 2026-12-30)
- **Repository:** `nehalDIU/goplay-events-api`
- **Live API:** `https://events.nehal.bond` (Cloudflare Worker `goplay-events-api`, account `aa99ddc40153ab1ceab9f2b9f26b2c85`)
- **Upstream:** `https://india-bs.shop/`

## Goal

GitHub Actions will be the single producer of event data. Every 5 minutes it regenerates
`event.json` + `event.m3u` and commits them to GitHub. When the snapshot **content** actually
changes (`updatedAt` excluded), it is published to Cloudflare KV. The Cloudflare Worker serves
the `events.nehal.bond` events API from that KV snapshot (no Worker/CDN/client cache), with
the live upstream fetch kept only as a fallback when KV is missing/unreachable.

---

## Locked Decisions

| # | Decision | Value |
|---|---|---|
| D1 | Events API data source | **Cloudflare KV snapshot** is the primary and only normal source. Live upstream `india-bs.shop` is used only when KV is missing/empty/unreachable. |
| D2 | GitHub Action cadence | Every 5 minutes (`*/5 * * * *`, `workflow_dispatch`, `repository_dispatch` / cron-job.org). |
| D3 | GitHub files | On every successful run, `event.json` + `event.m3u` are regenerated with fresh timestamps and **committed to GitHub even when no real data changed** (user explicitly wants a commit every 5 minutes). |
| D4 | Cloudflare KV update trigger | Update KV **only when real data changes** — compare canonical content hash (exclude `updatedAt`) against KV's stored `events:meta.sha`. Equal → skip. Different or missing → PUT. (This self-heals a lost/stale KV.) |
| D5 | Event retention | Snapshot contains **active events only** (live + upcoming). No ended-event history. `/events?status=ended` will not return older ended events. |
| D6 | Upstream failure | Workflow **fails** (non-zero exit / red run). `event.json`, `event.m3u`, and KV are left untouched (no overwrite, no commit, no KV push). This is the only exception to the "commit every 5 minutes" rule. |
| D7 | KV write failure | 2 retries, then fail the workflow job. Next scheduled run re-attempts because the hash comparison is against KV, not local git state. |
| D8 | Caching / purge | Events endpoints keep **no cache layer** (no Worker isolate memory cache, no edge/Cache API cache). Read KV on every request. Send `Cache-Control: no-store`. No Cloudflare zone purge API call. Accept KV's ≤60 s global propagation delay. |
| D9 | Stale snapshot | If KV has a snapshot, serve it regardless of age. Upstream fallback happens only when KV is empty/unreachable. Response meta exposes `snapshot.updatedAt`, `snapshot.ageMs`, `snapshot.sha`, with a warning when age > 15 minutes. |
| D10 | Streams endpoint | Serve stream metadata from the snapshot. When `?resolve=1`, re-resolve live at request time; if live resolution fails, fall back to the snapshot's resolved URL. |
| D11 | Non-event endpoints | `/api/v1/sports`, `/tv/*`, `/highlights`, `/categories`, `/channels/*/streams` stay live-upstream (unchanged). |
| D12 | KV read volume | No cache means 1 KV read per events request (~200 KB JSON). Free tier is 100k reads/day. Accept for now; if traffic exceeds it, revisit (paid KV or small cache) later. |
| D13 | Configuration ownership | Agent configures everything using Cloudflare MCP + GitHub MCP/`gh` CLI: KV namespace, scoped API token, GitHub secrets, Worker binding/deploy. Token values are never logged/shown. |

---

## Architecture Flow

```text
                    india-bs.shop (upstream)
                              │
                              ▼
              GitHub Actions  (every 5 minutes)
                              │
              sync-events.mjs (local Worker code, NO KV binding)
                              │
                 upstream success?
                   ├─ no ──► job FAIL; files & KV untouched
                   └─ yes ─►
                        ├─ write event.json + event.m3u (fresh timestamps)
                        │    → git commit + push (every successful run)
                        └─ canonical hash (updatedAt excluded)
                             vs Cloudflare KV events:meta.sha
                             ├─ equal ──► KV write skipped
                             └─ different / missing ──► KV PUT (2 retries)
                                                          fail → job FAIL
                              │
                              ▼
            Cloudflare KV namespace `goplay-events-kv`
              - `events:snapshot` = event.json payload (active events)
              - `events:meta`     = { sha, updatedAt, pushedAt, ... }
                              │
                              ▼
            Cloudflare Worker `goplay-events-api`
              https://events.nehal.bond
                ├─ every events request reads KV (no cache)
                ├─ status (live/upcoming/ended) computed at request time
                ├─ streams: snapshot metadata; ?resolve=1 → live resolve,
                │           fallback to snapshot resolved URL
                ├─ Cache-Control: no-store
                ├─ meta.snapshot = { updatedAt, ageMs, sha, warning? }
                └─ KV missing/error → upstream live fallback (existing path)
```

---

## Detailed Behavior

### 1. GitHub Action (`scripts/sync-events.mjs`)

1. Runs the existing local Worker code (imported directly, **no KV env**) against upstream.
2. On success:
   - Builds `event.json` (active events with resolved streams) and `event.m3u`.
   - **Always writes both files** with the current timestamp (`updatedAt`, `#EXT-X-UPDATED`) —
     even if content is otherwise identical. Workflow commits them every run.
   - Computes canonical snapshot hash: SHA-256 of the JSON with `updatedAt` set to `null`
     (same canonicalization the current change detector uses).
   - Exposes `json_changed`/`m3u_changed` outputs + canonical hash for downstream steps.
3. On upstream failure (HTTP error / parse error / no events):
   - Does **not** write either file.
   - Exits non-zero so the GitHub Actions run is marked failed.

Notes:
- `event.m3u` changes (including timestamp-only) are committed to GitHub but are **not** part
  of the KV snapshot.
- Time-derived fields (`status`, `counts`) are part of the canonical hash; when they change
  between runs, the KV snapshot is updated.
- Active-only filter remains: data source is `/api/v1/events/active` (live + upcoming).

### 2. Publishing to Cloudflare KV (`scripts/push-events-kv.mjs`, new)

- Talks to Cloudflare REST API using `fetch` (no extra npm dependencies):
  - Read `events:meta` from KV → compare `sha` with new canonical hash.
  - If equal → log `unchanged; KV sync skipped`, exit 0.
  - Else → `PUT events:snapshot` (event.json payload) and `PUT events:meta`.
- Retry up to 2 times on network/5xx errors, then exit non-zero (workflow job fails).
- Required env/secrets:
  - `CLOUDFLARE_API_TOKEN` — scoped token with **Account → Workers KV Storage: Edit**
  - `CLOUDFLARE_ACCOUNT_ID` = `aa99ddc40153ab1ceab9f2b9f26b2c85`
  - `EVENTS_KV_NAMESPACE_ID` — id of the new `goplay-events-kv` namespace

### 3. Workflow (`.github/workflows/events-automation.yml`)

- Give the scrape step an `id` (e.g. `sync`) and read its outputs.
- After a successful scrape: commit + push `event.json` / `event.m3u` **every run**
  (remove/relax the current "only commit if changed" guard; files always have new timestamps).
- Then run the Cloudflare KV sync step (hash comparison decides skip vs PUT).
- If the scrape or KV sync fails, the job fails visibly.

### 4. Worker (`goplay-events-api/src/index.js`)

- New KV binding `EVENTS_KV` (see `wrangler.jsonc`).
- Events endpoints (`/api/v1/events`, `/events/live`, `/events/upcoming`, `/events/active`,
  `/events/{id}`, `/events/{id}/streams`) load from KV snapshot:
  - Reconstruct internal event bases from `event.json` events (keep precomputed `id`,
    timestamps, stream metadata).
  - Compute `status`/`isLive` at request time (unchanged logic).
  - Recompute `meta.counts` from snapshot events at request time.
  - Read KV on every request; **no** memory/edge cache writes for these endpoints.
  - Response header: `Cache-Control: no-store` (replaces current `max-age=30...`).
  - `meta.cache.layer = "kv"`; `meta.snapshot = { updatedAt, sha, ageMs, warning? }`
    (warning when age > 15 minutes).
- Streams:
  - Snapshot event's `streams` array is served through the existing `publicStream` shape.
  - `?resolve=1` reconstructs resolver metadata (`resolverUrl`, `resolverKey`,
    `resolverMethod`, `type`) and runs live `resolveStream`; on failure falls back to the
    snapshot's resolved URL if playable.
- Fallback: if KV is missing/empty/read error → use the existing live-upstream loader path.
- `/health?deep=1`: include snapshot info (exists, updatedAt, sha, ageMs) and upstream fallback
  reachability.
- Non-event endpoints (sports, TV, highlights, categories, channels) untouched.

### 5. Cloudflare / GitHub configuration (agent-owned)

- Create KV namespace `goplay-events-kv` via Cloudflare MCP.
  (Existing `goplay-edge-kv` belongs to another app; do not reuse.)
- Create scoped API token (Account → Workers KV Storage: Edit) via Cloudflare MCP.
- Set GitHub repo secrets via `gh` / GitHub MCP:
  `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `EVENTS_KV_NAMESPACE_ID`.
- Add KV binding to `goplay-events-api/wrangler.jsonc` and deploy the Worker once.

---

## Files to Change

| File | Change |
|---|---|
| `scripts/sync-events.mjs` | Always write files on success; non-zero exit on upstream failure; emit canonical hash + outputs |
| `scripts/push-events-kv.mjs` | **New** — compare hash with KV, PUT snapshot/meta, retries, skip logic |
| `.github/workflows/events-automation.yml` | Step ids, always-commit after success, conditional/per-run KV sync step, secrets env |
| `goplay-events-api/src/index.js` | KV snapshot loader for events + streams; no cache + `no-store`; snapshot meta; fallback; health update |
| `goplay-events-api/wrangler.jsonc` | Add `EVENTS_KV` namespace binding |
| `docs/EVENTS_KV_SNAPSHOT_PLAN.md` | This document |
| `README.md` / `goplay-events-api/README.md` | Update architecture/notes after implementation |

---

## Implementation Checklist

- [ ] Create KV namespace `goplay-events-kv`
- [ ] Create scoped Cloudflare API token (Account → Workers KV Storage: Edit)
- [ ] Set GitHub secrets (`CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `EVENTS_KV_NAMESPACE_ID`)
- [ ] Update `scripts/sync-events.mjs` (always write/commit, fail on upstream error, canonical hash)
- [ ] Add `scripts/push-events-kv.mjs` (hash compare, PUT, retries, skip)
- [ ] Update `.github/workflows/events-automation.yml`
- [ ] Update Worker events + streams loaders to read KV; remove caching for these endpoints; add `no-store` + snapshot meta + fallback
- [ ] Add `EVENTS_KV` binding in `wrangler.jsonc`
- [ ] Deploy Worker
- [ ] Trigger workflow and run verification below
- [ ] Update README docs

---

## Verification Plan

1. **No data change run:** manual `workflow_dispatch` → GitHub receives timestamp-only commit;
   KV sync log says `unchanged — skipped`.
2. **Hash parity:** `event.json` canonical hash (excluding `updatedAt`) == KV `events:meta.sha`.
3. **Real change run:** upstream change (or first push) → KV snapshot/meta updated; API reflects
   new events.
4. **API from KV:** `GET https://events.nehal.bond/api/v1/events/active` →
   `meta.cache.layer == "kv"`, `meta.snapshot` present, `Cache-Control: no-store`, data matches
   `event.json` active events.
5. **Streams:** `/api/v1/events/{id}/streams` from snapshot; `?resolve=1` resolves live with
   snapshot fallback.
6. **Fallback:** with KV missing/error → upstream live path still serves (test locally or via
   temporary KV key removal).
7. **Upstream failure:** simulated/broken upstream → workflow fails, files and KV unchanged.
8. **Stale snapshot:** old `updatedAt` in snapshot → served with `meta.snapshot.warning`.

---

## Out of Scope / Future

- Ended-event history in the snapshot (D5).
- Moving non-event endpoints (sports/TV/highlights/categories/channels) to snapshot storage.
- Serving `event.m3u` from Cloudflare (`events.nehal.bond`).
- Cache layers / Cloudflare zone purge API (D8).
- KV read-quota optimization if traffic exceeds free tier (D12).
- Notifying owner beyond GitHub Actions failed-run status on failures.

---

## Baseline / Context (as of 2026-12-30, before this implementation)

- `goplay-events-api/src/index.js` has `UPSTREAM_BASE = "https://india-bs.shop/"` (fixed from
  dead `adsaddaa.shop` in commit `95c31a4`).
- Current GitHub Action only writes/commits `event.json` + `event.m3u` when content changed
  (excluding timestamps) and runs the local Worker code without KV.
- Current Worker serves events live from upstream with in-memory/edge caching
  (events 45 s, streams 30 s) and `Cache-Control: public, max-age=30, stale-while-revalidate=30`;
  Worker has no KV binding and no cron trigger.
- GitHub repo currently has no Actions secrets.
- Cloudflare account has existing KV namespaces `portfolio-kv-cache` and `goplay-edge-kv`
  (used by another project — do not reuse).
- Current API counts snapshot: 78 visible events total, 72 active (2 live + 70 upcoming),
  6 ended.
