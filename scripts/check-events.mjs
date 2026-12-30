#!/usr/bin/env node
/**
 * Scheduled health + live-events check for the GoGoPlay Events API.
 *
 * Used by .github/workflows/events-automation.yml (every 5 minutes) and can
 * also be run locally or triggered on demand.
 *
 * Exit codes:
 *   0 = API healthy, OR API reachable but upstream events.txt is unavailable
 *       (reported as DEGRADED; integration tests are skipped by the workflow)
 *   1 = the Worker itself is unreachable or returned an unexpected failure
 *
 * Env:
 *   EVENTS_API_BASE       Override API base URL (default: deployed Worker).
 *   GITHUB_STEP_SUMMARY   If set, appends a Markdown report for GitHub Actions.
 *   GITHUB_OUTPUT         If set, writes `healthy=true|false` for later steps.
 */

import fs from "node:fs";

const BASE = (
  process.env.EVENTS_API_BASE || "https://events.nehal.bond"
).replace(/\/+$/, "");

function fail(msg) {
  console.error("FAIL: " + msg);
  process.exitCode = 1;
}

async function getJson(path) {
  const url = BASE + path;
  const started = Date.now();
  try {
    const res = await fetch(url, {
      headers: {
        "User-Agent": "goplay-events-automation/1.0",
        Accept: "application/json",
      },
    });
    const ms = Date.now() - started;
    let body = null;
    try {
      body = await res.json();
    } catch {
      // non-JSON response
    }
    return { url, status: res.status, body, ms, error: null };
  } catch (err) {
    return {
      url,
      status: 0,
      body: null,
      ms: Date.now() - started,
      error: String(err?.message || err),
    };
  }
}

const lines = [];
lines.push("# GoGoPlay Events API automation");
lines.push("");
lines.push(`- **Run:** ${new Date().toISOString()}`);
lines.push(`- **Trigger:** ${process.env.GITHUB_EVENT_NAME || "manual/local"}`);
lines.push(`- **API:** ${BASE}`);
lines.push("");

/* -------------------------------------------------------------------------- */
/* Health                                                                     */
/* -------------------------------------------------------------------------- */

const health = await getJson("/health?deep=1");
const healthOk =
  health.status === 200 &&
  health.body?.success === true &&
  health.body?.data?.status === "ok";

// The Worker is up but cannot reach the upstream PlayZ feed (e.g. the old
// create-image-ai.fun host returns HTTP 403). Treat that as DEGRADED, not a
// failed run. Real Worker problems (unreachable, 5xx without UPSTREAM_UNREACHABLE)
// still fail the run below.
const upstreamOutage =
  !healthOk &&
  health.status === 503 &&
  health.body?.success === false &&
  (health.body?.error?.code === "UPSTREAM_UNREACHABLE" ||
    health.body?.status === "degraded");

const healthMark = healthOk ? "✅" : upstreamOutage ? "⚠️" : "❌";
lines.push("## Health");
lines.push(
  `- \`GET /health?deep=1\` -> HTTP ${health.status} (${health.ms} ms) ${healthMark}${
    upstreamOutage ? " **DEGRADED — upstream feed unavailable**" : ""
  }`
);
if (!healthOk) {
  const detail = health.error
    ? health.error
    : JSON.stringify(health.body).slice(0, 300);
  lines.push(`- Response: \`${detail}\``);
  if (!upstreamOutage) fail(`health check failed (HTTP ${health.status})`);
}

/* -------------------------------------------------------------------------- */
/* Live events                                                                */
/* -------------------------------------------------------------------------- */

const snapshot = health.body?.data?.snapshot || null;
if (snapshot) {
  lines.push(
    `- Snapshot: exists=${snapshot.exists} updatedAt=${snapshot.updatedAt || "n/a"} sha=${
      snapshot.sha ? String(snapshot.sha).slice(0, 12) : "n/a"
    } ageMs=${snapshot.ageMs ?? "n/a"}${snapshot.warning ? " **WARNING: stale snapshot**" : ""}`
  );
}

const live = await getJson("/api/v1/events/live?tz=Asia/Dhaka");
const liveOk =
  live.status === 200 &&
  live.body?.success === true &&
  Array.isArray(live.body?.data);
const liveEvents = liveOk ? live.body.data : [];
const liveMark = liveOk ? "✅" : upstreamOutage ? "⚠️" : "❌";

lines.push("");
lines.push("## Live events");
lines.push(
  `- \`GET /api/v1/events/live?tz=Asia/Dhaka\` -> HTTP ${live.status} (${live.ms} ms), **${
    liveOk ? `${liveEvents.length} live` : upstreamOutage ? "unavailable (upstream outage)" : "error"
  }** ${liveMark}`
);
if (!liveOk) {
  const detail = live.error ? live.error : JSON.stringify(live.body).slice(0, 300);
  lines.push(`- Response: \`${detail}\``);
  if (!upstreamOutage) fail(`live events failed (HTTP ${live.status})`);
}
for (const ev of liveEvents.slice(0, 10)) {
  lines.push(
    `  - ${ev.eventName || ev.id || "?"} — ${ev.teamA || "?"} vs ${ev.teamB || "?"} (${ev.category || "?"})`
  );
}
if (liveEvents.length > 10) {
  lines.push(`  - …and ${liveEvents.length - 10} more`);
}

/* -------------------------------------------------------------------------- */
/* Active events (live + upcoming)                                            */
/* -------------------------------------------------------------------------- */

const active = await getJson("/api/v1/events/active?tz=Asia/Dhaka&limit=500");
const activeOk =
  active.status === 200 &&
  active.body?.success === true &&
  Array.isArray(active.body?.data);
const counts = active.body?.meta?.counts || null;
const activeMark = activeOk ? "✅" : upstreamOutage ? "⚠️" : "❌";

lines.push("");
lines.push("## Active events");
lines.push(
  `- \`GET /api/v1/events/active?tz=Asia/Dhaka&limit=500\` -> HTTP ${active.status} (${active.ms} ms), **${
    activeOk
      ? `${active.body.data.length} events`
      : upstreamOutage
        ? "unavailable (upstream outage)"
        : "error"
  }**, counts=${JSON.stringify(counts)} ${activeMark}`
);
if (!activeOk) {
  const detail = active.error ? active.error : JSON.stringify(active.body).slice(0, 300);
  lines.push(`- Response: \`${detail}\``);
  if (!upstreamOutage) fail(`active events failed (HTTP ${active.status})`);
}

/* -------------------------------------------------------------------------- */
/* Result                                                                     */
/* -------------------------------------------------------------------------- */

const healthy = healthOk && liveOk && activeOk;
const degraded = !healthy && Boolean(upstreamOutage) && !process.exitCode;

lines.push("");
if (process.exitCode) {
  lines.push("**Result: FAILED**");
} else if (healthy) {
  lines.push("**Result: OK**");
} else if (degraded) {
  lines.push(
    "**Result: DEGRADED — upstream `events.txt` unavailable; run passes and integration tests are skipped**"
  );
} else {
  lines.push("**Result: OK**");
}

const summary = lines.join("\n");
console.log(summary);

if (process.env.GITHUB_STEP_SUMMARY) {
  fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary + "\n");
}
if (process.env.GITHUB_OUTPUT) {
  fs.appendFileSync(process.env.GITHUB_OUTPUT, `healthy=${healthy}\n`);
}
