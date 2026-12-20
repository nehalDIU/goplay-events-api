#!/usr/bin/env node
/**
 * Updates event.json with the current active PlayZ TV events (live + upcoming).
 *
 * Runs inside the GitHub Actions automation every 5 minutes (and can be run
 * locally). It uses the Worker's decrypt + normalize code locally
 * (goplay-events-api/src/index.js) — no Cloudflare deployment is needed.
 *
 * If the upstream feed is unavailable, event.json is left unchanged and the
 * script exits 0 with a DEGRADED report so the workflow doesn't fail.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import worker from "../goplay-events-api/src/index.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT_FILE = path.join(ROOT, "event.json");
const API_URL =
  process.env.EVENTS_API_URL ||
  "https://goplay-events-api.nehaldiu.workers.dev/api/v1/events/active?tz=Asia/Dhaka&limit=500";

function writeSummary(md) {
  console.log(md);
  if (process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, md + "\n");
  }
}

async function fetchEvents() {
  const target = new URL(API_URL);
  const req = new Request("https://events.local" + target.pathname + target.search, {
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

const now = new Date().toISOString();
let result;
try {
  result = await fetchEvents();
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
    [err.code, err.message, err.details].filter(Boolean).join(" — ") ||
    "HTTP " + result.status;
  const prev = fs.existsSync(OUT_FILE)
    ? JSON.parse(fs.readFileSync(OUT_FILE, "utf8"))
    : null;

  writeSummary(
    [
      "## Update event.json",
      `- Time: ${now}`,
      "- Status: **DEGRADED — upstream events feed unavailable**",
      `- Reason: \`${reason}\``,
      `- event.json: unchanged${
        prev?.updatedAt
          ? ` (last updated ${prev.updatedAt}, ${prev.total ?? 0} events)`
          : " (not yet populated)"
      }`,
    ].join("\n")
  );
  process.exit(0);
}

const events = result.json.data;
const counts = result.json.meta?.counts || {};
const output = {
  updatedAt: now,
  source: API_URL,
  counts,
  total: events.length,
  events,
};

const prev = fs.existsSync(OUT_FILE)
  ? JSON.parse(fs.readFileSync(OUT_FILE, "utf8"))
  : null;
const changed = !prev || JSON.stringify(prev.events) !== JSON.stringify(events);

if (changed) {
  fs.writeFileSync(OUT_FILE, JSON.stringify(output, null, 2) + "\n");
  console.log(`event.json updated: ${events.length} events`);
} else {
  console.log(`event.json unchanged: ${events.length} events`);
}

if (process.env.GITHUB_OUTPUT) {
  fs.appendFileSync(process.env.GITHUB_OUTPUT, `changed=${changed}\n`);
}

writeSummary(
  [
    "## Update event.json",
    `- Time: ${now}`,
    "- Status: **OK**",
    `- Events: **${events.length}** (counts: \`${JSON.stringify(counts)}\`)`,
    `- event.json: ${changed ? "**updated**" : "unchanged"}`,
  ].join("\n")
);
