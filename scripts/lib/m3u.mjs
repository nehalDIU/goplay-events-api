/**
 * Pure helpers for the event M3U playlist.
 *
 * Kept separate from scripts/sync-events.mjs so the playlist format can be
 * tested without hitting the upstream PlayZ feed.
 */

const CANONICAL_HEADERS = {
  "user-agent": "User-Agent",
  "referer": "Referer",
  "referrer": "Referer",
  "origin": "Origin",
  "cookie": "Cookie",
  "accept": "Accept",
  "accept-language": "Accept-Language",
  "authorization": "Authorization",
  "host": "Host",
};

export function sanitizeLine(value) {
  return String(value ?? "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function sanitizeHeaderValue(value) {
  return String(value ?? "").replace(/[\r\n]+/g, " ").trim();
}

function attr(value) {
  return sanitizeLine(value).replace(/"/g, "'");
}

export function isHttpUrl(value) {
  if (!value || typeof value !== "string") return false;
  try {
    const url = new URL(value.trim());
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * Normalize upstream header names/values and drop duplicates/empty entries.
 */
export function cleanHeaders(headers) {
  const out = {};
  if (!headers || typeof headers !== "object") return out;
  const seen = new Set();
  for (const [rawName, rawValue] of Object.entries(headers)) {
    const name = sanitizeLine(rawName);
    const value = sanitizeHeaderValue(rawValue);
    if (!name || !value) continue;
    const lower = name.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    out[CANONICAL_HEADERS[lower] || name] = value;
  }
  return out;
}

function headerValue(headers, lowerName) {
  for (const [name, value] of Object.entries(headers)) {
    if (name.toLowerCase() === lowerName) return value;
  }
  return "";
}

function clearkeyPair(drm) {
  if (!drm || typeof drm !== "object") return null;
  const kid = sanitizeHeaderValue(drm.kid).toLowerCase();
  const key = sanitizeHeaderValue(drm.key).toLowerCase();
  if (!kid || !key) return null;
  return `${kid}:${key}`;
}

function detectManifestType(url, hasDrm) {
  if (hasDrm) return "mpd";
  let pathname = String(url).toLowerCase();
  try {
    pathname = new URL(url).pathname.toLowerCase();
  } catch {
    // fall back to the full string
  }
  if (pathname.endsWith(".mpd") || pathname.includes("/dash/")) return "mpd";
  return "hls";
}

function statusLabel(ev) {
  if (ev.status === "live") return "LIVE";
  if (ev.status === "upcoming") {
    const start = sanitizeLine(ev.startLocal || "");
    return start ? `UPCOMING ${start}` : "UPCOMING";
  }
  return sanitizeLine(ev.status || "EVENT").toUpperCase() || "EVENT";
}

/**
 * Build a universal IPTV M3U playlist from events that already contain
 * normalized `streams` (see scripts/sync-events.mjs).
 *
 * Only streams flagged `playable` with an http(s) URL are included.
 */
export function buildM3u(events, updatedAt = new Date().toISOString()) {
  const lines = [
    '#EXTM3U x-tvg-url=""',
    "#PLAYLIST: PlayZ TV Active Events",
    `#EXT-X-UPDATED: ${sanitizeLine(updatedAt)}`,
    "",
  ];

  const seen = new Set();

  for (const ev of Array.isArray(events) ? events : []) {
    if (!ev || typeof ev !== "object") continue;
    const streams = Array.isArray(ev.streams) ? ev.streams : [];
    if (!streams.length) continue;

    const match =
      sanitizeLine(ev.match || `${ev.teamA || "TBD"} vs ${ev.teamB || "TBD"}`) ||
      sanitizeLine(ev.eventName) ||
      "Event";
    const category = sanitizeLine(ev.category || "Sports") || "Sports";
    const groupTitle = `Live Events - ${category}`;
    const logo = ev.eventLogo || ev.categoryLogo || "";
    const label = statusLabel(ev);
    const eventId = ev.id || "event";

    for (const stream of streams) {
      if (!stream || !stream.playable || !isHttpUrl(stream.url)) continue;
      const url = String(stream.url).trim();
      const dedupeKey = `${eventId}|${url}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);

      const streamName =
        sanitizeLine(stream.name || "") ||
        `Stream ${sanitizeLine(stream.index ?? "")}`.trim();
      const display = `[${label}] ${match} - ${streamName}`;
      const headers = cleanHeaders(stream.headers);

      lines.push(
        `#EXTINF:-1 tvg-id="${attr(ev.id || "")}" tvg-name="${attr(display)}" tvg-logo="${attr(logo)}" group-title="${attr(groupTitle)}", ${display}`
      );

      const ua = headerValue(headers, "user-agent");
      const referer = headerValue(headers, "referer");
      const cookie = headerValue(headers, "cookie");
      const origin = headerValue(headers, "origin");
      if (ua) lines.push(`#EXTVLCOPT:http-user-agent=${sanitizeHeaderValue(ua)}`);
      if (referer) lines.push(`#EXTVLCOPT:http-referrer=${sanitizeHeaderValue(referer)}`);
      if (cookie) lines.push(`#EXTVLCOPT:http-cookie=${sanitizeHeaderValue(cookie)}`);
      if (origin) lines.push(`#EXTVLCOPT:http-origin=${sanitizeHeaderValue(origin)}`);

      const drmPair = clearkeyPair(stream.drm);
      const manifestType = detectManifestType(url, Boolean(drmPair));
      lines.push(`#KODIPROP:inputstream.adaptive.manifest_type=${manifestType}`);
      if (drmPair) {
        lines.push("#KODIPROP:inputstream.adaptive.license_type=org.w3.clearkey");
        lines.push(`#KODIPROP:inputstream.adaptive.license_key=${drmPair}`);
      }

      // Pipe-delimited headers on the URL keep older IPTV players working too.
      const pairs = Object.entries(headers).map(([name, value]) => `${name}=${value}`);
      lines.push(pairs.length && !url.includes("|") ? `${url}|${pairs.join("&")}` : url);
      lines.push("");
    }
  }

  if (lines.length === 4) {
    lines.push("# No playable event streams available", "");
  }

  return lines.join("\n");
}

export function countM3uEntries(text) {
  return (String(text || "").match(/^#EXTINF:-1 /gm) || []).length;
}

export function stripM3uTimestamp(text) {
  return String(text || "").replace(/^#EXT-X-UPDATED:.*(?:\r?\n)?/m, "");
}
