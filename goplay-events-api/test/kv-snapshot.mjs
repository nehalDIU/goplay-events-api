/**
 * Deterministic KV-snapshot tests for the Worker (no network needed).
 * Mocks the EVENTS_KV binding and checks events/streams behavior.
 *
 * Usage: node test/kv-snapshot.mjs
 */
import worker from "../src/index.js";

const ORIGIN = "https://events.nehal.bond";
let passed = 0;
let failed = 0;

function assert(cond, message) {
  if (!cond) {
    failed++;
    console.error("  FAIL:", message);
    throw new Error(message);
  }
  passed++;
}

function makeKv(store) {
  return {
    async get(key) {
      return Object.prototype.hasOwnProperty.call(store, key) ? store[key] : null;
    },
  };
}

async function call(path, env = {}) {
  const req = new Request(ORIGIN + path, { method: "GET" });
  const res = await worker.fetch(req, env, { waitUntil: () => {} });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch (_) {
    // non-json
  }
  return { res, json, text };
}

function section(name) {
  console.log("\n=== " + name + " ===");
}

const now = Date.now();
const iso = (ms) => new Date(ms).toISOString();

const liveStart = now - 10 * 60_000;
const upcomingStart = now + 60 * 60_000;
const endedStart = now - 2 * 60 * 60_000;

const snapshot = {
  updatedAt: iso(now - 60_000),
  source: "https://goplay-events-api.nehaldiu.workers.dev/api/v1/events/active?tz=Asia/Dhaka&limit=500",
  playlist: "event.m3u",
  playlistEntries: 2,
  counts: { total: 3, live: 1, upcoming: 1, ended: 1, unknown: 0 },
  total: 3,
  events: [
    {
      id: "evt_live",
      category: "Football",
      categoryLogo: "https://logo.example/football.png",
      eventName: "Test League",
      teamA: "Team A",
      teamB: "Team B",
      match: "Team A vs Team B",
      teamAFlag: null,
      teamBFlag: null,
      eventLogo: null,
      startTime: iso(liveStart),
      endTime: null,
      openEnded: true,
      endTimeSource: "open-ended-estimate",
      estimatedEndTime: iso(liveStart + 24 * 60 * 60_000),
      date: "30/12/2026",
      time: "10:00:00",
      status: "live",
      isLive: true,
      isHot: true,
      priority: 5,
      strokeColor: "#33FFFFFF",
      streamNames: ["Direct", "SP"],
      hasStreams: true,
      streamsEndpoint: "https://old-origin.example/api/v1/events/evt_live/streams",
      startLocal: "2026-12-30 16:00",
      startLocalIso: "2026-12-30T16:00:00",
      startLocalDate: "2026-12-30",
      startLocalTime: "16:00:00",
      endLocal: "2026-12-31 16:00",
      streams: [
        {
          index: 1,
          name: "Direct",
          type: "direct",
          scheme: 0,
          resolverType: "direct",
          url: "https://cdn.example/live.m3u8",
          headers: { Referer: "https://ref.example" },
          drm: null,
          resolverUrl: null,
          resolverKey: null,
          resolverMethod: null,
          flags: { hasHeader: false, hasVpnDetection: false, customUa: false },
          playable: true,
        },
        {
          index: 2,
          name: "SP",
          type: "sp",
          scheme: 0,
          resolverType: "sp",
          url: "https://snapshot.example/resolved.m3u8",
          headers: { Referer: "https://snap.example" },
          drm: null,
          resolverUrl: "http://127.0.0.1:1/resolver?a=1",
          resolverKey: "playback_url",
          resolverMethod: "GET",
          flags: { hasHeader: true, hasVpnDetection: false, customUa: false },
          playable: true,
        },
      ],
    },
    {
      id: "evt_upcoming",
      category: "Cricket",
      categoryLogo: null,
      eventName: "Test Cup",
      teamA: "Team C",
      teamB: "Team D",
      match: "Team C vs Team D",
      teamAFlag: null,
      teamBFlag: null,
      eventLogo: null,
      startTime: iso(upcomingStart),
      endTime: iso(upcomingStart + 2 * 60 * 60_000),
      openEnded: false,
      endTimeSource: "upstream",
      estimatedEndTime: iso(upcomingStart + 2 * 60 * 60_000),
      date: "30/12/2026",
      time: "12:00:00",
      status: "upcoming",
      isLive: false,
      isHot: false,
      priority: -1,
      strokeColor: null,
      streamNames: [],
      hasStreams: false,
      streamsEndpoint: null,
      streams: [],
    },
    {
      // Was in the snapshot, but its end time has passed by request time.
      id: "evt_now_ended",
      category: "Football",
      categoryLogo: null,
      eventName: "Old League",
      teamA: "Team E",
      teamB: "Team F",
      match: "Team E vs Team F",
      teamAFlag: null,
      teamBFlag: null,
      eventLogo: null,
      startTime: iso(endedStart),
      endTime: iso(endedStart + 60 * 60_000),
      openEnded: false,
      endTimeSource: "upstream",
      estimatedEndTime: iso(now - 60 * 60_000),
      date: "30/12/2026",
      time: "08:00:00",
      status: "upcoming",
      isLive: false,
      isHot: false,
      priority: -1,
      strokeColor: null,
      streamNames: [],
      hasStreams: false,
      streamsEndpoint: null,
      streams: [],
    },
  ],
};

const meta = {
  sha: "abc123deadbeef",
  updatedAt: snapshot.updatedAt,
  pushedAt: snapshot.updatedAt,
  total: 3,
  counts: snapshot.counts,
};

const kv = makeKv({
  "events:snapshot": JSON.stringify(snapshot),
  "events:meta": JSON.stringify(meta),
});
const env = { EVENTS_KV: kv };

section("KV snapshot: events list + meta");
{
  const active = await call("/api/v1/events/active?tz=Asia/Dhaka&limit=500", env);
  assert(active.res.status === 200 && active.json.success === true, "events/active 200");
  assert(
    active.res.headers.get("cache-control") === "no-store",
    "events/active Cache-Control: no-store"
  );
  assert(active.res.headers.get("etag") === null, "events/active has no ETag");
  assert(active.json.meta.cache.layer === "kv", "meta.cache.layer is kv");
  const snapMeta = active.json.meta.snapshot;
  assert(snapMeta && snapMeta.sha === "abc123deadbeef", "meta.snapshot.sha");
  assert(snapMeta.updatedAt === snapshot.updatedAt, "meta.snapshot.updatedAt");
  assert(typeof snapMeta.ageMs === "number" && snapMeta.ageMs >= 50_000, "meta.snapshot.ageMs");
  assert(!snapMeta.warning, "fresh snapshot has no warning");
  assert(
    active.json.data.map((e) => e.id).join(",") === "evt_live,evt_upcoming",
    "active filters out request-time ended event"
  );
  assert(
    active.json.data.every((e) => e.status !== "ended"),
    "active statuses only live/upcoming"
  );
  assert(active.json.meta.counts.live === 1 && active.json.meta.counts.upcoming === 1, "counts live/upcoming");
  assert(active.json.meta.counts.ended === 1 && active.json.meta.counts.total === 3, "counts ended/total recomputed");
  assert(active.json.meta.pagination.total === 2, "pagination total after active filter");
  const liveEv = active.json.data.find((e) => e.id === "evt_live");
  assert(liveEv.status === "live" && liveEv.isLive === true, "live status computed at request time");
  assert(
    liveEv.streamsEndpoint === `${ORIGIN}/api/v1/events/evt_live/streams`,
    "streamsEndpoint uses request origin"
  );
  assert(liveEv.startLocal && liveEv.startLocalDate, "tz fields present");
  assert(!("streams" in liveEv), "snapshot event.streams not leaked in list response");

  const all = await call("/api/v1/events?limit=500", env);
  assert(all.json.data.length === 3, "events?status=all returns 3 snapshot events");
  const ended = all.json.data.find((e) => e.id === "evt_now_ended");
  assert(ended && ended.status === "ended", "request-time ended status");
  assert(all.json.meta.counts.ended === 1, "counts ended");
  assert(all.res.headers.get("cache-control") === "no-store", "events no-store");

  const live = await call("/api/v1/events/live", env);
  assert(live.json.data.length === 1 && live.json.data[0].id === "evt_live", "events/live");

  const upcoming = await call("/api/v1/events/upcoming", env);
  assert(upcoming.json.data.length === 1 && upcoming.json.data[0].id === "evt_upcoming", "events/upcoming");

  const detail = await call("/api/v1/events/evt_live?tz=Asia/Dhaka", env);
  assert(detail.res.status === 200 && detail.json.data.id === "evt_live", "event detail from KV");
  assert(detail.res.headers.get("cache-control") === "no-store", "detail no-store");
  assert(detail.json.meta.cache.layer === "kv" && detail.json.meta.snapshot.sha === "abc123deadbeef", "detail KV meta");

  const missing = await call("/api/v1/events/evt_missing", env);
  assert(missing.res.status === 404 && missing.json.error.code === "EVENT_NOT_FOUND", "unknown event 404 (no upstream fallback)");
  assert(missing.res.headers.get("cache-control") === "no-store", "event 404 also no-store");
  const missingStreams = await call("/api/v1/events/evt_missing/streams", env);
  assert(missingStreams.res.status === 404 && missingStreams.res.headers.get("cache-control") === "no-store", "streams 404 no-store");
  const badParam = await call("/api/v1/events/active?limit=abc", env);
  assert(badParam.res.status === 400 && badParam.res.headers.get("cache-control") === "no-store", "event 400 no-store");
}

section("KV snapshot: streams (metadata + resolve fallback)");
{
  const streams = await call("/api/v1/events/evt_live/streams", env);
  assert(streams.res.status === 200 && streams.json.success === true, "streams 200");
  assert(streams.res.headers.get("cache-control") === "no-store", "streams no-store");
  assert(streams.json.meta.cache.layer === "kv", "streams meta.cache.layer kv");
  assert(streams.json.meta.snapshot.sha === "abc123deadbeef", "streams meta.snapshot.sha");
  assert(streams.json.meta.resolved === false && streams.json.meta.returned === 2, "streams meta resolved false");
  assert(streams.json.meta.event.id === "evt_live" && streams.json.meta.event.status === "live", "streams meta.event");
  assert(streams.json.data[0].type === "direct" && streams.json.data[0].url === "https://cdn.example/live.m3u8", "direct stream metadata");
  assert(streams.json.data[0].headers.Referer === "https://ref.example", "direct stream headers");
  assert(streams.json.data[1].type === "sp", "sp stream type");
  assert(streams.json.data[1].url === "https://snapshot.example/resolved.m3u8", "snapshot resolved URL served");
  assert(streams.json.data[1].resolverUrl === "http://127.0.0.1:1/resolver?a=1", "resolverUrl present");
  assert(streams.json.data[1].resolverKey === "playback_url", "resolverKey present");
  assert(streams.json.data[1].resolverMethod === "GET", "resolverMethod present");
  assert(streams.json.data[1].scheme === 0, "scheme preserved");

  const resolved = await call("/api/v1/events/evt_live/streams?resolve=1", env);
  assert(resolved.res.status === 200 && resolved.json.meta.resolved === true, "resolve=1 200");
  const direct = resolved.json.data[0];
  assert(direct.resolved && direct.resolved.ok === true && direct.resolved.resolverType === "direct", "direct re-resolve ok");
  assert(direct.isResolved === true && direct.url === "https://cdn.example/live.m3u8", "direct resolved fields");
  const sp = resolved.json.data[1];
  assert(sp.resolved && sp.resolved.ok === false, "failed live SP resolve reported");
  assert(
    sp.url === "https://snapshot.example/resolved.m3u8" && !sp.isResolved,
    "snapshot resolved URL kept as fallback when live resolve fails"
  );
  assert(sp.headers.Referer === "https://snap.example", "snapshot headers kept on fallback");
}

section("KV snapshot: stale warning");
{
  const oldUpdatedAt = iso(now - 20 * 60_000);
  const staleKv = makeKv({
    "events:snapshot": JSON.stringify({ ...snapshot, updatedAt: oldUpdatedAt }),
    "events:meta": JSON.stringify({ ...meta, updatedAt: oldUpdatedAt }),
  });
  const r = await call("/api/v1/events/active", { EVENTS_KV: staleKv });
  assert(r.res.status === 200 && r.json.meta.cache.layer === "kv", "stale snapshot still served from KV");
  assert(r.json.meta.snapshot.stale === true, "stale flag");
  assert(
    typeof r.json.meta.snapshot.warning === "string" &&
      r.json.meta.snapshot.warning.includes("older than 15 minutes"),
    "stale warning in meta.snapshot"
  );
  assert(r.json.meta.warning === r.json.meta.snapshot.warning, "stale warning mirrored in meta.warning");
}

// Upstream fallback (no KV binding / missing / unreadable KV) is exercised
// end-to-end by test/run-local.mjs, which runs without an EVENTS_KV binding.

console.log(`\nRESULT: ${passed} assertions passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
