/**
 * Local integration test for the Worker (runs directly on Node 18+ without wrangler).
 * Usage: node test/run-local.mjs
 */
import worker from "../src/index.js";

const ORIGIN = "https://goplay-events-api.nehaldiu.workers.dev";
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

async function call(path, { method = "GET", headers = {} } = {}) {
  const req = new Request(ORIGIN + path, { method, headers });
  const res = await worker.fetch(req, {}, { waitUntil: () => {} });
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

/* -------------------------------------------------------------------------- */

section("Health + index");
{
  const { res, json } = await call("/health");
  console.log("health:", res.status, JSON.stringify(json).slice(0, 180));
  assert(res.status === 200 && json.success && json.data.status === "ok", "health ok");

  const idx = await call("/");
  assert(idx.res.status === 200 && idx.json.success && Array.isArray(idx.json.endpoints), "index ok");
  console.log("index endpoints:", idx.json.endpoints.length);

  const pre = await call("/api/v1/events", { method: "OPTIONS" });
  assert(pre.res.status === 204 && pre.res.headers.get("Access-Control-Allow-Origin") === "*", "CORS preflight");
}

section("Events (live upstream: fetch + decrypt + normalize)");
let allEvents = [];
{
  const { res, json } = await call("/api/v1/events?limit=500");
  assert(res.status === 200 && json.success, "events 200");
  allEvents = json.data;
  console.log("counts:", JSON.stringify(json.meta.counts));
  console.log("meta.pagination:", JSON.stringify(json.meta.pagination), "cache:", JSON.stringify(json.meta.cache));
  assert(allEvents.length > 50, "expected > 50 visible events, got " + allEvents.length);
  assert(new Set(allEvents.map((e) => e.id)).size === allEvents.length, "event ids unique");

  const sample =
    allEvents.find((e) => e.teamA === "Atalanta") ||
    allEvents.find((e) => e.category === "Football") ||
    allEvents[0];
  assert(sample, "sample event found");
  console.log("sample:", JSON.stringify({
    id: sample.id,
    category: sample.category,
    eventName: sample.eventName,
    match: sample.match,
    date: sample.date,
    time: sample.time,
    startTime: sample.startTime,
    endTime: sample.endTime,
    estimatedEndTime: sample.estimatedEndTime,
    status: sample.status,
    streamsEndpoint: sample.streamsEndpoint,
  }, null, 2));
  const [sd, sm, sy] = sample.date.split("/").map(Number);
  const [sh, smi, ssec] = sample.time.split(":").map(Number);
  const expectedStart = new Date(Date.UTC(sy, sm - 1, sd, sh, smi, ssec)).toISOString();
  assert(sample.startTime === expectedStart, `upstream date/time treated as UTC (${sample.date} ${sample.time} -> ${expectedStart})`);
  if (sample.category === "Football") {
    assert(sample.categoryLogo, "Football logo loaded from event_cats.txt (classic payload format)");
  }

  // Verify status computation on every event
  const now = Date.now();
  for (const e of allEvents) {
    const start = Date.parse(e.startTime);
    const end = Date.parse(e.estimatedEndTime);
    const expect = now < start ? "upcoming" : now <= end ? "live" : "ended";
    assert(e.status === expect, `status mismatch for ${e.id}: ${e.status} != ${expect}`);
  }
  console.log("all statuses verified at", new Date(now).toISOString());
}

section("Events filters / shortcuts / timezone");
{
  const live = await call("/api/v1/events/live");
  assert(live.res.status === 200 && live.json.data.every((e) => e.status === "live"), "events/live only live");
  console.log("live count:", live.json.data.length, live.json.data.slice(0, 3).map((e) => `${e.match} [${e.startTime}]`).join(" | "));

  const active = await call("/api/v1/events/active?tz=Asia/Dhaka&limit=500");
  assert(active.res.status === 200, "events/active 200");
  assert(active.json.data.every((e) => e.status !== "ended"), "active excludes ended");
  console.log("active count (live+upcoming):", active.json.data.length, "tz:", active.json.meta.timezone);
  const first = active.json.data[0];
  console.log("active sample:", JSON.stringify({ match: first.match, startTime: first.startTime, startLocal: first.startLocal, startLocalDate: first.startLocalDate, status: first.status }));
  assert(first.startLocal && first.startLocalDate, "tz local fields present");

  const etag = active.res.headers.get("ETag");
  assert(etag && etag.startsWith('W/"'), "ETag present on events/active");
  const notMod = await call("/api/v1/events/active?tz=Asia/Dhaka&limit=500", {
    headers: { "If-None-Match": etag },
  });
  assert(notMod.res.status === 304 && notMod.text === "", "If-None-Match -> 304 Not Modified");

  const football = await call("/api/v1/events?status=active&category=Football&tz=Asia/Dhaka&limit=500");
  assert(football.json.data.every((e) => e.category === "Football" && e.status !== "ended"), "category + active filter");

  const todayLocal = await call(`/api/v1/events?date=${first.startLocalDate}&tz=Asia/Dhaka&limit=500`);
  assert(todayLocal.res.status === 200 && todayLocal.json.data.length > 0 && todayLocal.json.data.every((e) => e.startLocalDate === first.startLocalDate), "date + tz filter");

  const search = await call("/api/v1/events?q=arsenal&limit=500");
  assert(search.res.status === 200, "search 200");
  console.log("search 'arsenal':", search.json.data.length);

  const sampleUtcDate = allEvents.find((e) => e.startTime)?.startTime.slice(0, 10);
  const range = await call(`/api/v1/events?from=${sampleUtcDate}&to=${sampleUtcDate}&limit=500`);
  assert(range.res.status === 200 && range.json.data.length > 0 && range.json.data.every((e) => e.startTime.startsWith(sampleUtcDate)), "from/to filter");
  console.log("UTC date", sampleUtcDate, "count:", range.json.data.length);

  const paged = await call("/api/v1/events?limit=5&offset=2");
  assert(paged.json.data.length === 5 && paged.json.meta.pagination.offset === 2, "pagination");

  const badStatus = await call("/api/v1/events?status=bogus");
  assert(badStatus.res.status === 400 && badStatus.json.error.code === "INVALID_PARAM", "bad status -> 400");
  const badTz = await call("/api/v1/events?tz=Not/AZone");
  assert(badTz.res.status === 400 && badTz.json.error.code === "INVALID_PARAM", "bad tz -> 400");
  const notFound = await call("/api/v1/events/evt_doesnotexist");
  assert(notFound.res.status === 404 && notFound.json.error.code === "EVENT_NOT_FOUND", "unknown event -> 404");
}

section("Event detail + streams (direct, DRM, sp, embed)");
let targetEvent = null;
{
  // Pick an event with a resolver stream (sp) and one with direct streams.
  const sample = allEvents.find((e) => e.streamsEndpoint);
  const detail = await call(`/api/v1/events/${sample.id}?tz=Asia/Dhaka`);
  assert(detail.res.status === 200 && detail.json.data.id === sample.id, "event detail");
  targetEvent = detail.json.data;

  const streams = await call(`/api/v1/events/${targetEvent.id}/streams`);
  assert(streams.res.status === 200 && streams.json.success, "streams 200");
  console.log(`streams for ${targetEvent.match}: ${streams.json.data.length}`);
  for (const s of streams.json.data.slice(0, 4)) {
    console.log("  ", JSON.stringify({ index: s.index, name: s.name, type: s.type, url: s.url ? s.url.slice(0, 80) : null, drm: s.drm && s.drm.kid ? "kid:key" : null, resolverUrl: s.resolverUrl ? s.resolverUrl.slice(0, 70) : null, headers: Object.keys(s.headers) }));
  }
}

section("Event streams with SP resolution");
{
  // Find an event that has an sp resolver (e.g. Cádiz vs Sporting Gijón, or any with sp).
  const candidates = allEvents.filter((e) => e.streamsEndpoint);
  let spResolvedShown = false;
  for (const ev of candidates.slice(0, 25)) {
    const r = await call(`/api/v1/events/${ev.id}/streams`);
    const sp = (r.json.data || []).filter((s) => s.type === "sp");
    if (!sp.length) continue;
    console.log("event with sp:", ev.match, "| streams:", r.json.data.length, "| sp:", sp.length);
    const resolved = await call(`/api/v1/events/${ev.id}/streams?resolve=1`);
    const rs = resolved.json.data.find((s) => s.type === "sp" && s.resolved);
    assert(rs && rs.resolved, "resolved field present");
    console.log("  resolved:", JSON.stringify(rs.resolved).slice(0, 240));
    spResolvedShown = true;
    break;
  }
  console.log("sp resolver exercised:", spResolvedShown);
}

section("Event with embed streams");
{
  const candidates = allEvents.filter((e) => e.streamsEndpoint);
  let embedShown = false;
  for (const ev of candidates.slice(0, 60)) {
    if (embedShown) break;
    const r = await call(`/api/v1/events/${ev.id}/streams`);
    const em = (r.json.data || []).filter((s) => s.type === "embed");
    if (!em.length) continue;
    console.log("event with embed:", ev.eventName, "|", ev.match, "| embed count:", em.length);
    console.log("  ", JSON.stringify({ name: em[0].name, type: em[0].type, resolverUrl: em[0].resolverUrl, resolverKey: em[0].resolverKey, flags: em[0].flags }));
    embedShown = true;
  }
  console.log("embed stream found:", embedShown);
}

section("Event categories");
{
  const { res, json } = await call("/api/v1/categories");
  assert(res.status === 200 && json.data.length >= 30, "categories");
  console.log("categories:", json.data.length, "e.g.", json.data.slice(0, 3).map((c) => c.name).join(", "));
}

section("Sports categories + channels + streams");
{
  const sports = await call("/api/v1/sports");
  assert(sports.res.status === 200 && sports.json.data.length >= 30, "sports list");
  console.log("sports:", JSON.stringify(sports.json.meta.counts));
  const custom = sports.json.data.find((s) => s.type === "custom" && s.channelsEndpoint);
  assert(custom, "custom sport found");
  console.log("custom sport:", custom.name, custom.id);

  const channels = await call(new URL(custom.channelsEndpoint).pathname);
  assert(channels.res.status === 200 && channels.json.data.length > 0, "sport channels");
  console.log("channels in", custom.name, ":", channels.json.meta.counts, "first:", channels.json.data[0].name);
  const ch = channels.json.data[0];
  const chStreams = await call(new URL(ch.streamsEndpoint).pathname);
  assert(chStreams.res.status === 200 && chStreams.json.data.length > 0, "channel streams");
  console.log("streams for channel", ch.name, ":", chStreams.json.data.length, "first:", chStreams.json.data[0].name, chStreams.json.data[0].type);

  const m3u = sports.json.data.find((s) => s.type === "m3u");
  if (m3u) {
    const m3uPath = m3u.channelsEndpoint ? new URL(m3u.channelsEndpoint).pathname : `/api/v1/sports/${m3u.id}/channels`;
    const r = await call(m3uPath);
    assert(r.res.status === 200 && r.json.meta.m3uUrl, "m3u sport returns m3uUrl");
    console.log("m3u sport:", m3u.name, "->", String(r.json.meta.m3uUrl).slice(0, 70));
  }
}

section("TV categories + channels");
{
  const cats = await call("/api/v1/tv/categories");
  assert(cats.res.status === 200 && cats.json.data.length > 50, "tv categories");
  console.log("tv categories:", JSON.stringify(cats.json.meta.counts));
  const custom = cats.json.data.find((c) => c.type === "custom" && c.channelsEndpoint);
  assert(custom, "custom tv category");
  const channels = await call(new URL(custom.channelsEndpoint).pathname);
  assert(channels.res.status === 200 && channels.json.data.length > 0, "tv channels");
  console.log("tv category:", custom.name, "channels:", channels.json.data.length, "first:", channels.json.data[0].name);
}

section("Highlights");
{
  const { res, json } = await call("/api/v1/highlights");
  assert(res.status === 200 && json.data.length > 20, "highlights");
  console.log("highlights:", JSON.stringify(json.meta.counts), "first:", json.data[0].eventName, "|", json.data[0].teamA, json.data[0].teamAScore, "-", json.data[0].teamBScore, json.data[0].teamB);
  const hl = json.data.find((h) => h.streamsEndpoint);
  const streams = await call(new URL(hl.streamsEndpoint).pathname);
  assert(streams.res.status === 200 && streams.json.data.length > 0, "highlight streams");
  console.log("highlight streams for", hl.eventName, ":", streams.json.data.length);
}

section("Sanity: decryption parity & no upstream plaintext leak");
{
  const { text } = await call("/api/v1/events?limit=2");
  assert(!text.includes("cz14RStkN01PVE5w") && !text.includes("WTlEvckd2UR41sdk"), "key/iv not exposed");
  const bad = await call("/api/v1/nope");
  assert(bad.res.status === 404 && bad.json.error.code === "NOT_FOUND", "unknown route 404");
  const post = await call("/api/v1/events", { method: "POST" });
  assert(post.res.status === 405, "POST -> 405");
}

console.log(`\nRESULT: ${passed} assertions passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
