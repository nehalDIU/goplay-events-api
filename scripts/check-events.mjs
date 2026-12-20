#!/usr/bin/env node
/**
 * Scheduled health + live-events check for the GoGoPlay Events API.
 *
 * Used by .github/workflows/events-automation.yml (every 5 minutes) and can
 * also be run locally or triggered on demand.
 *
 * Env:
 *   EVENTS_API_BASE   Override API base URL (default: deployed Worker).
 *   GITHUB_STEP_SUMMARY  If set, appends a Markdown report for GitHub Actions.
 */

const BASE = (
  process.env.EVENTS_API_BASE || "https://goplay-events-api.nehaldiu.workers.dev"
).replace(/\/+$/, "");

function fail(msg) {
  console.error("FAIL: " + msg);
  process.exitCode = 1;
}

async function getJson(path) {
  const url = BASE + path;
  const started = Date.now();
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
  return { url, status: res.status, body, ms };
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

lines.push("## Health");
lines.push(
  `- \`GET /health?deep=1\` -> HTTP ${health.status} (${health.ms} ms) ${
    healthOk ? "✅" : "❌"
  }`
);
if (!healthOk) {
  lines.push(`- Response: \`${JSON.stringify(health.body).slice(0, 300)}\``);
  fail(`health check failed (HTTP ${health.status})`);
}

/* -------------------------------------------------------------------------- */
/* Live events                                                                */
/* -------------------------------------------------------------------------- */

const live = await getJson("/api/v1/events/live?tz=Asia/Dhaka");
const liveOk =
  live.status === 200 &&
  live.body?.success === true &&
  Array.isArray(live.body?.data);
const liveEvents = liveOk ? live.body.data : [];

lines.push("");
lines.push("## Live events");
lines.push(
  `- \`GET /api/v1/events/live?tz=Asia/Dhaka\` -> HTTP ${live.status} (${live.ms} ms), **${liveEvents.length} live** ${
    liveOk ? "✅" : "❌"
  }`
);
if (!liveOk) {
  lines.push(`- Response: \`${JSON.stringify(live.body).slice(0, 300)}\``);
  fail(`live events failed (HTTP ${live.status})`);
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

lines.push("");
lines.push("## Active events");
lines.push(
  `- \`GET /api/v1/events/active?tz=Asia/Dhaka&limit=500\` -> HTTP ${active.status} (${active.ms} ms), **${
    activeOk ? active.body.data.length : "?"
  } events**, counts=${JSON.stringify(counts)} ${activeOk ? "✅" : "❌"}`
);
if (!activeOk) {
  lines.push(`- Response: \`${JSON.stringify(active.body).slice(0, 300)}\``);
  fail(`active events failed (HTTP ${active.status})`);
}

lines.push("");
lines.push(process.exitCode ? "**Result: FAILED**" : "**Result: OK**");

const summary = lines.join("\n");
console.log(summary);

if (process.env.GITHUB_STEP_SUMMARY) {
  const fs = await import("node:fs");
  fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary + "\n");
}
