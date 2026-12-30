#!/usr/bin/env node
/**
 * Publishes the canonical events snapshot to Cloudflare KV when it changed.
 *
 * Input: repo-root `event.json` (written by scripts/sync-events.mjs).
 *
 *   - Canonical hash = SHA-256 of JSON.stringify({ ...snapshot, updatedAt: null })
 *     (same computation as sync-events.mjs; volatile updatedAt is ignored).
 *   - Reads KV `events:meta` and `events:snapshot`:
 *       * meta.sha === hash AND snapshot exists with the same canonical hash
 *         -> nothing to do, exits 0 ("unchanged — skipped").
 *       * otherwise (changed, key missing, or inconsistent/corrupt KV)
 *         -> PUT events:snapshot, then PUT events:meta.
 *   - Every network call retries twice (3 attempts total); a persistent
 *     failure exits non-zero so the GitHub Actions job fails visibly.
 *
 * Required env (GitHub Actions secrets):
 *   CLOUDFLARE_API_TOKEN     scoped token: Account -> Workers KV Storage: Edit
 *   CLOUDFLARE_ACCOUNT_ID    Cloudflare account ID
 *   EVENTS_KV_NAMESPACE_ID   ID of the `goplay-events-kv` namespace
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const JSON_FILE = path.join(ROOT, "event.json");

const META_KEY = "events:meta";
const SNAPSHOT_KEY = "events:snapshot";
const API_BASE = "https://api.cloudflare.com/client/v4";
const MAX_ATTEMPTS = 3; // initial attempt + 2 retries
const RETRY_BASE_MS = Math.max(0, Number(process.env.KV_RETRY_BASE_MS || "1000") || 1000);

function log(message) {
  console.log(message);
}

function appendSummary(lines) {
  if (process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, lines.join("\n") + "\n");
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function fail(message) {
  console.error(`FAIL: ${message}`);
  appendSummary([
    "",
    "## Cloudflare KV snapshot",
    `- Status: **FAILED**`,
    `- Error: \`${String(message).replace(/\r?\n/g, " ").slice(0, 300)}\``,
  ]);
  process.exit(1);
}

function canonicalHash(snapshot) {
  const canonical = JSON.stringify({ ...snapshot, updatedAt: null });
  return crypto.createHash("sha256").update(canonical).digest("hex");
}

/* -------------------------------------------------------------------------- */
/* Configuration + local snapshot                                             */
/* -------------------------------------------------------------------------- */

const token = String(process.env.CLOUDFLARE_API_TOKEN || "").trim();
const accountId = String(process.env.CLOUDFLARE_ACCOUNT_ID || "").trim();
const namespaceId = String(process.env.EVENTS_KV_NAMESPACE_ID || "").trim();

const missingEnv = [
  ["CLOUDFLARE_API_TOKEN", token],
  ["CLOUDFLARE_ACCOUNT_ID", accountId],
  ["EVENTS_KV_NAMESPACE_ID", namespaceId],
]
  .filter(([, value]) => !value)
  .map(([name]) => name);
if (missingEnv.length) {
  fail(`Missing required environment variable(s): ${missingEnv.join(", ")}`);
}

let snapshotText;
try {
  snapshotText = fs.readFileSync(JSON_FILE, "utf8");
} catch (err) {
  fail(`Cannot read ${JSON_FILE}: ${String(err?.message || err)}`);
}

let snapshot;
try {
  snapshot = JSON.parse(snapshotText);
} catch (err) {
  fail(`event.json is not valid JSON: ${String(err?.message || err)}`);
}
if (!snapshot || typeof snapshot !== "object" || !Array.isArray(snapshot.events)) {
  fail("event.json does not look like an events snapshot (missing events array)");
}

const localSha = canonicalHash(snapshot);
const snapshotBody = JSON.stringify(snapshot);

log(`Local snapshot: ${snapshot.events.length} events, sha=${localSha}`);

/* -------------------------------------------------------------------------- */
/* Cloudflare KV REST calls                                                   */
/* -------------------------------------------------------------------------- */

function valueUrl(key) {
  return `${API_BASE}/accounts/${encodeURIComponent(accountId)}/storage/kv/namespaces/${encodeURIComponent(
    namespaceId
  )}/values/${encodeURIComponent(key)}`;
}

async function getValue(key) {
  const url = valueUrl(key);
  let lastErr;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      const res = await fetch(url, {
        method: "GET",
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/json, text/plain, */*",
        },
      });
      if (res.status === 404) return null;
      if (res.status === 200) return await res.text();
      const body = await res.text().catch(() => "");
      lastErr = new Error(
        `KV GET ${key} failed: HTTP ${res.status}${body ? ` - ${body.slice(0, 200)}` : ""}`
      );
    } catch (err) {
      lastErr = new Error(`KV GET ${key} failed: ${String(err?.message || err)}`);
    }
    if (attempt < MAX_ATTEMPTS) {
      console.warn(`${lastErr.message} (attempt ${attempt}/${MAX_ATTEMPTS})`);
      await sleep(RETRY_BASE_MS * attempt);
    }
  }
  throw lastErr;
}

async function putValue(key, body) {
  const url = valueUrl(key);
  let lastErr;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      const res = await fetch(url, {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body,
      });
      const text = await res.text().catch(() => "");
      let parsed = null;
      try {
        parsed = text ? JSON.parse(text) : null;
      } catch {
        parsed = null;
      }
      if (res.ok && (!parsed || parsed.success !== false)) return;
      const detail =
        (Array.isArray(parsed?.errors) &&
          parsed.errors
            .map((e) => e?.message || e?.code)
            .filter(Boolean)
            .join("; ")) ||
        text.slice(0, 200);
      lastErr = new Error(
        `KV PUT ${key} failed: HTTP ${res.status}${detail ? ` - ${detail}` : ""}`
      );
    } catch (err) {
      lastErr = new Error(`KV PUT ${key} failed: ${String(err?.message || err)}`);
    }
    if (attempt < MAX_ATTEMPTS) {
      console.warn(`${lastErr.message} (attempt ${attempt}/${MAX_ATTEMPTS})`);
      await sleep(RETRY_BASE_MS * attempt);
    }
  }
  throw lastErr;
}

/* -------------------------------------------------------------------------- */
/* Compare + update                                                           */
/* -------------------------------------------------------------------------- */

let remoteMeta = null;
let remoteSnapshot = null;
try {
  const [metaText, remoteSnapshotText] = await Promise.all([
    getValue(META_KEY),
    getValue(SNAPSHOT_KEY),
  ]);
  if (metaText) {
    try {
      remoteMeta = JSON.parse(metaText);
    } catch {
      console.warn(`KV ${META_KEY} contains invalid JSON; treating as missing`);
      remoteMeta = null;
    }
  }
  if (remoteSnapshotText !== null) {
    remoteSnapshot = remoteSnapshotText;
  }
} catch (err) {
  fail(String(err?.message || err));
}

let remoteSha = null;
let remoteSnapshotSha = null;
if (remoteMeta && typeof remoteMeta === "object" && typeof remoteMeta.sha === "string") {
  remoteSha = remoteMeta.sha;
}
if (remoteSnapshot !== null) {
  try {
    remoteSnapshotSha = canonicalHash(JSON.parse(remoteSnapshot));
  } catch {
    remoteSnapshotSha = null;
  }
}

const metaMatches = remoteSha === localSha;
const snapshotMatches = remoteSnapshotSha === localSha;

if (metaMatches && snapshotMatches) {
  log(`KV snapshot unchanged (sha=${localSha}) — skipped`);
  appendSummary([
    "",
    "## Cloudflare KV snapshot",
    `- Status: **unchanged — skipped**`,
    `- Hash: \`${localSha}\``,
    `- Events: ${snapshot.events.length}`,
  ]);
  process.exit(0);
}

if (!metaMatches || !snapshotMatches) {
  const reasons = [];
  if (remoteMeta === null) reasons.push(`${META_KEY} missing/unreadable`);
  else if (!metaMatches) reasons.push(`${META_KEY}.sha differs`);
  if (remoteSnapshot === null) reasons.push(`${SNAPSHOT_KEY} missing`);
  else if (!snapshotMatches) reasons.push(`${SNAPSHOT_KEY} content differs`);
  log(`KV update required: ${reasons.join(", ")}`);
}

const pushedAt = new Date().toISOString();
const remoteMetaOut = {
  sha: localSha,
  updatedAt: snapshot.updatedAt || null,
  pushedAt,
  total: Number.isFinite(snapshot.total) ? snapshot.total : snapshot.events.length,
  counts: snapshot.counts || null,
  playlistEntries: snapshot.playlistEntries ?? null,
  source: snapshot.source || null,
  updatedBy: "github-actions",
};

try {
  await putValue(SNAPSHOT_KEY, snapshotBody);
  log(`KV ${SNAPSHOT_KEY} updated (${Buffer.byteLength(snapshotBody)} bytes)`);
  await putValue(META_KEY, JSON.stringify(remoteMetaOut));
  log(`KV ${META_KEY} updated (sha=${localSha})`);
} catch (err) {
  fail(String(err?.message || err));
}

log(`KV snapshot published: sha=${localSha}, events=${snapshot.events.length}`);
appendSummary([
  "",
  "## Cloudflare KV snapshot",
  `- Status: **updated**`,
  `- Hash: \`${localSha}\` (previous: ${remoteSha ? `\`${remoteSha}\`` : "none"})`,
  `- Events: ${snapshot.events.length}`,
  `- Pushed at: ${pushedAt}`,
]);
