#!/usr/bin/env node
/**
 * Scrapes current active PlayZ TV events (live + upcoming) using the local
 * Worker code (goplay-events-api/src/index.js) and writes:
 *
 *   - event.json : all active events with resolved stream metadata
 *   - event.m3u  : ready-to-play IPTV playlist of resolved streams
 *
 * Runs inside the GitHub Actions automation every 5 minutes (and can be run
 * locally). No Cloudflare deployment is needed.
 *
 * If the upstream feed is unavailable, both files are left unchanged and the
 * script exits 0 with a DEGRADED report so the workflow doesn't fail.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import worker from "../goplay-events-api/src/index.js";
import {
  buildM3u,
  cleanHeaders,
  countM3uEntries,
  isHttpUrl,
  stripM3uTimestamp,
} from "./lib/m3u.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const JSON_FILE = path.join(ROOT, "event.json");
const M3U_FILE = path.join(ROOT, "event.m3u");
const API_URL =
  process.env.EVENTS_API_URL ||
  "https://goplay-events-api.nehaldiu.workers.dev/api/v1/events/active?tz=Asia/Dhaka&limit=500";
const STREAM_CONCURRENCY = Math.max(
  1,
  Number.parseInt(process.env.EVENT_STREAM_CONCURRENCY || "4", 10) || 4
);

function writeSummary(md) {
  console.log(md);
  if (process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, md + "\n");
  }
}

function writeOutput(lines) {
  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(process.env.GITHUB_OUTPUT, lines.join("\n") + "\n");
  }
}

function readIfExists(file) {
  try {
    return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
  } catch {
    return null;
  }
}

async function callWorker(apiPath) {
  const target = new URL(apiPath, "https://events.local");
  const req = new Request(target.origin + target.pathname + target.search, {
    method: "GET",
    headers: { Accept: "application/json" },
  });
  // env.DEBUG exposes the root error message (e.g. upstream HTTP 403).
  const res = await worker.fetch(req, { DEBUG: "1" }, { waitUntil: () => {} });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // non-JSON response
  }
  return { status: res.status, json };
}

function normalizeStream(s) {
  const resolved = s.resolved && typeof s.resolved === "object" ? s.resolved : null;
  const resolvedOk = Boolean(resolved && resolved.ok);
  const resolvedUrl =
    resolvedOk && isHttpUrl(resolved.url) ? String(resolved.url).trim() : null;
  const directUrl = isHttpUrl(s.url) ? String(s.url).trim() : null;
  const url = resolvedUrl || directUrl || null;

  const baseHeaders =
    s.headers && typeof s.headers === "object" && !Array.isArray(s.headers) ? s.headers : {};
  const resolvedHeaders =
    resolvedOk && resolved.headers && typeof resolved.headers === "object" && !Array.isArray(resolved.headers)
      ? resolved.headers
      : {};
  // Resolver-returned headers win over base stream headers (canonical names).
  const headers = url
    ? { ...cleanHeaders(baseHeaders), ...cleanHeaders(resolvedHeaders) }
    : {};

  const drm = s.drm && typeof s.drm === "object" ? s.drm : null;
  const out = {
    index: Number.isFinite(s.index) ? s.index : null,
    name: String(s.name ?? "Stream").trim() || "Stream",
    type: s.type ?? null,
    resolverType: resolved?.resolverType ?? null,
    url,
    headers,
    drm,
    resolverUrl: s.resolverUrl ?? null,
    resolverKey: s.resolverKey ?? null,
    resolverMethod: s.resolverMethod ?? null,
    flags: s.flags ?? null,
    playable: Boolean(url),
  };
  if (s.audio !== undefined) out.audio = s.audio;
  if (s.tag !== undefined) out.tag = s.tag;
  if (!url) out.error = String(resolved?.error || "No playable URL");
  return out;
}

async function fetchEventStreams(ev) {
  if (!ev || !ev.hasStreams || !ev.id) return { streams: [], error: null };
  const r = await callWorker(
    `/api/v1/events/${encodeURIComponent(ev.id)}/streams?resolve=1`
  );
  if (r.status !== 200 || r.json?.success !== true || !Array.isArray(r.json?.data)) {
    const err = r.json?.error;
    const reason = err
      ? [err.code, err.message].filter(Boolean).join(" - ")
      : `HTTP ${r.status}`;
    return { streams: [], error: reason };
  }
  return { streams: r.json.data.map(normalizeStream), error: null };
}

async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const workers = Array.from(
    { length: Math.min(Math.max(1, limit), items.length) },
    async () => {
      while (next < items.length) {
        const index = next++;
        results[index] = await fn(items[index], index);
      }
    }
  );
  await Promise.all(workers);
  return results;
}

const now = new Date().toISOString();
const prevJsonText = readIfExists(JSON_FILE);
const prevM3uText = readIfExists(M3U_FILE);
let prevJson = null;
try {
  prevJson = prevJsonText ? JSON.parse(prevJsonText) : null;
} catch {
  prevJson = null;
}

/* -------------------------------------------------------------------------- */
/* Fetch events                                                               */
/* -------------------------------------------------------------------------- */

let result;
try {
  const target = new URL(API_URL);
  result = await callWorker(target.pathname + target.search);
} catch (err) {
  result = { status: 0, json: null, error: String(err?.message || err) };
}

const success =
  result.status === 200 &&
  result.json?.success === true &&
  Array.isArray(result.json?.data);

if (!success) {
  const err = result.json?.error || {};
  const reason =
    result.error ||
    [err.code, err.message, err.details].filter(Boolean).join(" - ") ||
    "HTTP " + result.status;
  const prevEvents = prevJson?.total ?? 0;
  const prevEntries = prevM3uText ? countM3uEntries(prevM3uText) : 0;

  writeSummary(
    [
      "## Update event.json + event.m3u",
      `- Time: ${now}`,
      "- Status: **DEGRADED - upstream events feed unavailable**",
      `- Reason: \`${reason}\``,
      `- event.json: unchanged${
        prevJson?.updatedAt
          ? ` (last updated ${prevJson.updatedAt}, ${prevEvents} events)`
          : " (not yet populated)"
      }`,
      `- event.m3u: unchanged${
        prevM3uText && prevEntries > 0
          ? ` (${prevEntries} entries)`
          : " (not yet populated)"
      }`,
    ].join("\n")
  );
  writeOutput(["changed=false", "healthy=false"]);
  process.exit(0);
}

/* -------------------------------------------------------------------------- */
/* Resolve streams + write JSON + M3U                                         */
/* -------------------------------------------------------------------------- */

const rawEvents = result.json.data;
const streamResults = await mapLimit(rawEvents, STREAM_CONCURRENCY, async (ev) => {
  try {
    return await fetchEventStreams(ev);
  } catch (err) {
    return { streams: [], error: String(err?.message || err) };
  }
});

let streamErrors = 0;
const apiOrigin = new URL(API_URL).origin;
const events = rawEvents.map((ev, i) => {
  const res = streamResults[i] || { streams: [], error: "missing stream result" };
  if (res.error) streamErrors++;
  const streamsEndpoint =
    ev.streamsEndpoint && ev.id
      ? `${apiOrigin}/api/v1/events/${encodeURIComponent(ev.id)}/streams`
      : ev.streamsEndpoint;
  return {
    ...ev,
    ...(streamsEndpoint ? { streamsEndpoint } : {}),
    streams: res.streams || [],
    ...(res.error ? { streamsError: res.error } : {}),
  };
});

const counts = result.json.meta?.counts || {};
const totalStreams = events.reduce((n, ev) => n + ev.streams.length, 0);
const playableStreams = events.reduce(
  (n, ev) => n + ev.streams.filter((s) => s.playable).length,
  0
);
const eventsWithPlayable = events.filter((ev) =>
  ev.streams.some((s) => s.playable)
).length;

const m3uText = buildM3u(events, now);
const playlistEntries = countM3uEntries(m3uText);

const output = {
  updatedAt: now,
  source: API_URL,
  playlist: "event.m3u",
  playlistEntries,
  counts,
  total: events.length,
  events,
};

const comparableJson = (obj) =>
  obj ? JSON.stringify({ ...obj, updatedAt: null }) : null;
const jsonChanged = !prevJson || comparableJson(prevJson) !== comparableJson(output);

const normalizeM3u = (text) =>
  stripM3uTimestamp(String(text || ""))
    .replace(/\r\n/g, "\n")
    .trim();
const m3uChanged =
  prevM3uText === null || normalizeM3u(prevM3uText) !== normalizeM3u(m3uText);

if (jsonChanged) {
  fs.writeFileSync(JSON_FILE, JSON.stringify(output, null, 2) + "\n");
  console.log(`event.json updated: ${events.length} events, ${playableStreams} playable streams`);
} else {
  console.log(`event.json unchanged: ${events.length} events, ${playableStreams} playable streams`);
}

if (m3uChanged) {
  fs.writeFileSync(M3U_FILE, m3uText);
  console.log(`event.m3u updated: ${playlistEntries} entries`);
} else {
  console.log(`event.m3u unchanged: ${playlistEntries} entries`);
}

writeOutput([
  `changed=${jsonChanged || m3uChanged}`,
  "healthy=true",
  `events=${events.length}`,
  `playlist_entries=${playlistEntries}`,
]);

writeSummary(
  [
    "## Update event.json + event.m3u",
    `- Time: ${now}`,
    "- Status: **OK**",
    `- Events: **${events.length}** (counts: \`${JSON.stringify(counts)}\`)`,
    `- Streams: **${playableStreams} playable** / ${totalStreams} total across ${eventsWithPlayable} events${
      streamErrors ? `, ${streamErrors} stream file(s) failed` : ""
    }`,
    `- event.json: ${jsonChanged ? "**updated**" : "unchanged"}`,
    `- event.m3u: ${m3uChanged ? `**updated** (${playlistEntries} entries)` : `unchanged (${playlistEntries} entries)`}`,
  ].join("\n")
);
