/**
 * GoGoPlay Events API - Cloudflare Worker
 *
 * Real-time adapter in front of the PlayZ TV (com.playz.tv v2.6) endpoints.
 * Fetches the encrypted .txt payloads, decrypts them, normalizes them into a
 * clean JSON API and resolves stream entries (direct / sp / embed / ClearKey).
 *
 * Deploy:  wrangler deploy   (or upload src/index.js as an ES module Worker)
 */

// Live PlayZ upstream discovered from the app's Firebase Remote Config
// (the previous create-image-ai.fun host is blocked by Cloudflare with HTTP 403).
const UPSTREAM_BASE = "https://india-bs.shop/";
const UPSTREAM_UA = "okhttp/4.12.0";

// Reversed from libnative-lib.so (Px.app) for this APK signing certificate.
const KEY_ASCII = "cz14RStkN01PVE5w";
const IV_ASCII = "WTlEvckd2UR41sdk";

const API_VERSION = "v1";
const SERVICE_NAME = "goplay-events-api";

// Cache lifetimes (milliseconds)
const TTL_EVENTS = 45_000;
const TTL_STREAMS = 30_000;
const TTL_CHANNELS = 300_000;
const TTL_STATIC = 300_000;
const STALE_FALLBACK_MS = 30 * 60_000;

// Events snapshot published by GitHub Actions to Cloudflare KV.
// Event endpoints read KV on every request (no memory/edge cache) and respond
// with Cache-Control: no-store; live upstream is only a fallback when KV is
// missing/empty/unreachable.
const KV_SNAPSHOT_KEY = "events:snapshot";
const KV_META_KEY = "events:meta";
const SNAPSHOT_STALE_MS = 15 * 60_000;

// PlayZ's own app never marks an event as ended unless upstream supplies
// end_date/end_time. To mirror that while still expiring zombie entries,
// open-ended events stay live for up to 24 hours after their start.
const OPEN_ENDED_DURATION_MS = 24 * 60 * 60_000;

const ALLOWED_ROOT_FILES = new Set([
  "events.txt",
  "event_cats.txt",
  "sports.txt",
  "categories.txt",
  "highlights.txt",
]);

const ALLOWED_PATH_PREFIXES = ["pro/", "channels/", "prohighighlts/"];
const SAFE_PATH_RE = /^[A-Za-z0-9._~!$&'()*+,;=:@%/-]+$/;

class ApiError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

/* -------------------------------------------------------------------------- */
/*  HTTP helpers                                                              */
/* -------------------------------------------------------------------------- */

function jsonResponse(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Accept, Cache-Control, X-API-Key, If-None-Match",
      "Access-Control-Expose-Headers": "ETag",
      "X-Content-Type-Options": "nosniff",
      ...extraHeaders,
    },
  });
}

function ok(data, meta = {}, status = 200, extraHeaders = {}) {
  return jsonResponse(
    {
      success: true,
      generatedAt: new Date().toISOString(),
      meta,
      data,
    },
    status,
    extraHeaders
  );
}

function fail(status, code, message, details, extraHeaders = {}) {
  return jsonResponse(
    {
      success: false,
      generatedAt: new Date().toISOString(),
      error: { code, message, ...(details ? { details } : {}) },
    },
    status,
    extraHeaders
  );
}

function assertSafeUpstreamPath(path, kind = "any") {
  const clean = String(path || "").replace(/^\/+/, "");
  if (!clean || clean.includes("..") || clean.includes("\\") || !SAFE_PATH_RE.test(clean)) {
    throw new ApiError(400, "INVALID_PATH", "Unsafe upstream path");
  }
  const root = clean.split("/")[0];
  const isAllowedRoot = ALLOWED_ROOT_FILES.has(clean);
  const isAllowedPrefix = ALLOWED_PATH_PREFIXES.some((p) => clean.startsWith(p) && clean.endsWith(".txt"));
  if (kind === "streamFile") {
    if (!(clean.startsWith("pro/") || clean.startsWith("prohighighlts/")) || !clean.endsWith(".txt")) {
      throw new ApiError(400, "INVALID_STREAM_PATH", "Unsafe stream file path");
    }
    return clean;
  }
  if (kind === "channelsFile") {
    if (!clean.startsWith("channels/") || !clean.endsWith(".txt")) {
      throw new ApiError(400, "INVALID_CHANNELS_PATH", "Unsafe channels file path");
    }
    return clean;
  }
  if (!isAllowedRoot && !isAllowedPrefix) {
    throw new ApiError(400, "INVALID_PATH", `Path not allowed: ${root}`);
  }
  return clean;
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 25_000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function fetchUpstreamText(path) {
  const clean = assertSafeUpstreamPath(path);
  const url = new URL(UPSTREAM_BASE + clean);
  // Bypass upstream CDN stale copies; our own cache handles politeness.
  url.searchParams.set("_ts", String(Math.floor(Date.now() / 10_000)));
  const res = await fetchWithTimeout(
    url.toString(),
    {
      method: "GET",
      headers: {
        "User-Agent": UPSTREAM_UA,
        Accept: "*/*",
        "Cache-Control": "no-cache",
        Pragma: "no-cache",
      },
      cf: { cacheTtl: 0, cacheEverything: false },
      redirect: "follow",
    },
    25_000
  );
  if (!res.ok) {
    throw new Error(`Upstream ${clean} returned HTTP ${res.status}`);
  }
  return await res.text();
}

/* -------------------------------------------------------------------------- */
/*  Crypto (Px.app)                                                           */
/* -------------------------------------------------------------------------- */

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const KEY_BYTES = encoder.encode(KEY_ASCII);
const IV_BYTES = encoder.encode(IV_ASCII);
let cryptoKeyPromise = null;

function getCryptoKey() {
  if (!cryptoKeyPromise) {
    cryptoKeyPromise = crypto.subtle.importKey("raw", KEY_BYTES, { name: "AES-CBC" }, false, ["decrypt"]);
  }
  return cryptoKeyPromise;
}

function base64ToBytes(b64) {
  const normalized = String(b64 || "")
    .trim()
    .replace(/-/g, "+")
    .replace(/_/g, "/");
  const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
  const bin = atob(padded);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function bytesToLatin1(bytes) {
  let s = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    s += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return s;
}

function swapPairsAndReverseBytes(bytes) {
  for (let i = 0; i + 1 < bytes.length; i += 2) {
    const t = bytes[i];
    bytes[i] = bytes[i + 1];
    bytes[i + 1] = t;
  }
  bytes.reverse();
  return bytes;
}

function swapPairsAndReverseAscii(str) {
  const bytes = new Uint8Array(str.length);
  for (let i = 0; i < str.length; i++) bytes[i] = str.charCodeAt(i);
  swapPairsAndReverseBytes(bytes);
  return bytesToLatin1(bytes);
}

async function decryptCipherBytesPx(cipherBytes) {
  if (!cipherBytes.length || cipherBytes.length % 16 !== 0) {
    throw new Error("Decrypted ciphertext length is not a positive multiple of 16");
  }
  const key = await getCryptoKey();
  const plainBuf = await crypto.subtle.decrypt({ name: "AES-CBC", iv: IV_BYTES }, key, cipherBytes);
  return decoder.decode(plainBuf);
}

/**
 * Reverse of PlayZ TV payload encryption (two formats are live at once):
 *
 *  Classic (e.g. event_cats.txt):
 *    Base64 -> swap adjacent bytes -> reverse -> Base64 -> AES-128-CBC
 *
 *  Interceptor-wrapped (current events/categories/sports/highlights):
 *    swap adjacent chars -> reverse -> Base64 -> strip "BA@GB" trailer
 *    -> classic pipeline above (AES-128-CBC with certificate-derived key)
 */
async function decryptPayload(rawText) {
  const trimmed = String(rawText || "").trim();
  if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
    return trimmed;
  }

  try {
    const bytes = swapPairsAndReverseBytes(base64ToBytes(trimmed));
    const cipherBytes = base64ToBytes(bytesToLatin1(bytes));
    return await decryptCipherBytesPx(cipherBytes);
  } catch (classicErr) {
    try {
      const mid = bytesToLatin1(base64ToBytes(swapPairsAndReverseAscii(trimmed)));
      if (!mid.endsWith("BA@GB")) throw new Error("Missing BA@GB trailer");
      const stage1 = mid.slice(0, -5);
      const bytes = swapPairsAndReverseBytes(base64ToBytes(stage1));
      const cipherBytes = base64ToBytes(bytesToLatin1(bytes));
      return await decryptCipherBytesPx(cipherBytes);
    } catch (_) {
      throw classicErr;
    }
  }
}

async function fetchDecryptedJson(path) {
  const encrypted = await fetchUpstreamText(path);
  const plain = await decryptPayload(encrypted);
  return JSON.parse(plain.replace(/^\uFEFF/, "").trim());
}

/* -------------------------------------------------------------------------- */
/*  Caching (isolate memory + in-flight coalescing + Cloudflare Cache API)    */
/* -------------------------------------------------------------------------- */

const memoryCache = new Map();

function cacheRequest(key) {
  return new Request(`https://playz-api-cache.internal/${API_VERSION}/${key}`, { method: "GET" });
}

async function cachedJson(key, ttlMs, loader, ctx) {
  const now = Date.now();
  const mem = memoryCache.get(key);
  if (mem && now < mem.expiresAt) {
    return { value: mem.value, cache: "memory", storedAt: mem.storedAt };
  }

  if (typeof caches !== "undefined" && caches.default) {
    try {
      const hit = await caches.default.match(cacheRequest(key));
      if (hit) {
        const value = await hit.json();
        memoryCache.set(key, { value, storedAt: now, expiresAt: now + ttlMs });
        return { value, cache: "edge", storedAt: now };
      }
    } catch (_) {
      // Cache API is best-effort (e.g. local dev / tests)
    }
  }

  try {
    const value = await loader();
    const storedAt = Date.now();
    memoryCache.set(key, { value, storedAt, expiresAt: storedAt + ttlMs });
    if (memoryCache.size > 250) {
      const oldest = memoryCache.keys().next().value;
      if (oldest !== undefined) memoryCache.delete(oldest);
    }
    if (ctx && typeof caches !== "undefined" && caches.default) {
      try {
        const resp = new Response(JSON.stringify(value), {
          headers: {
            "Content-Type": "application/json",
            "Cache-Control": `public, max-age=${Math.max(1, Math.ceil(ttlMs / 1000))}`,
          },
        });
        ctx.waitUntil(caches.default.put(cacheRequest(key), resp).catch(() => {}));
      } catch (_) {
        // ignore cache write errors
      }
    }
    return { value, cache: "miss", storedAt };
  } catch (err) {
    if (mem && now - mem.storedAt < STALE_FALLBACK_MS) {
      return {
        value: mem.value,
        cache: "stale-memory",
        storedAt: mem.storedAt,
        warning: String((err && err.message) || err),
      };
    }
    throw err;
  }
}

/* -------------------------------------------------------------------------- */
/*  Small utilities                                                           */
/* -------------------------------------------------------------------------- */

function sha256Hex(str) {
  return crypto.subtle
    .digest("SHA-256", encoder.encode(str))
    .then((buf) => Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, "0")).join(""));
}

function b64urlEncode(str) {
  const bytes = encoder.encode(String(str));
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function b64urlDecode(str) {
  const norm = String(str || "").replace(/-/g, "+").replace(/_/g, "/");
  const padded = norm + "=".repeat((4 - (norm.length % 4)) % 4);
  const bin = atob(padded);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return decoder.decode(bytes);
}

function parseBoolParam(value, defaultValue = false) {
  if (value === null || value === undefined || value === "") return defaultValue;
  return ["1", "true", "yes", "on"].includes(String(value).toLowerCase());
}

function asIntParam(value, name, { min = 0, max = 1_000_000, defaultValue = null } = {}) {
  if (value === null || value === undefined || value === "") return defaultValue;
  if (!/^-?\d+$/.test(String(value))) {
    throw new ApiError(400, "INVALID_PARAM", `'${name}' must be an integer`);
  }
  const n = Number(value);
  if (n < min || n > max) {
    throw new ApiError(400, "INVALID_PARAM", `'${name}' must be between ${min} and ${max}`);
  }
  return n;
}

/**
 * Upstream date/time values are UTC (verified against real kickoff times):
 *   date: "DD/MM/YYYY", time: "HH:MM:SS" -> epoch milliseconds (UTC)
 */
function parseUpstreamUtcMs(dateStr, timeStr) {
  if (!dateStr) return null;
  const dm = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(String(dateStr).trim());
  if (!dm) return null;
  const day = Number(dm[1]);
  const month = Number(dm[2]);
  const year = Number(dm[3]);
  const tm = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(String(timeStr || "00:00:00").trim());
  if (!tm) return null;
  const hour = Number(tm[1]);
  const minute = Number(tm[2]);
  const second = Number(tm[3] || 0);
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) return null;
  const ms = Date.UTC(year, month - 1, day, hour, minute, second);
  const check = new Date(ms);
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) return null;
  return ms;
}

function isoOrNull(ms) {
  return ms === null || ms === undefined ? null : new Date(ms).toISOString();
}

function normalizeDateParamToIsoDate(value) {
  const s = String(value || "").trim();
  let m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(s);
  if (m) return `${m[3]}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}`;
  throw new ApiError(400, "INVALID_PARAM", "'date' must be YYYY-MM-DD or DD/MM/YYYY");
}

function parseBoundaryParam(value, isEnd) {
  const s = String(value || "").trim();
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (dateOnly) {
    const y = Number(dateOnly[1]);
    const mo = Number(dateOnly[2]) - 1;
    const d = Number(dateOnly[3]);
    return isEnd ? Date.UTC(y, mo, d, 23, 59, 59, 999) : Date.UTC(y, mo, d, 0, 0, 0, 0);
  }
  let candidate = s;
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(candidate)) candidate += "Z";
  const ms = Date.parse(candidate);
  if (!Number.isFinite(ms)) {
    throw new ApiError(400, "INVALID_PARAM", "Invalid ISO date/time boundary");
  }
  return ms;
}

const FIXED_TZ_OFFSETS_MS = {
  UTC: 0,
  "Etc/UTC": 0,
  "Asia/Dhaka": 6 * 3600_000,
};
const tzFormatters = new Map();

function getTzFormatter(tz) {
  let fmt = tzFormatters.get(tz);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-CA", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    });
    if (tzFormatters.size >= 50) {
      const oldest = tzFormatters.keys().next().value;
      if (oldest !== undefined) tzFormatters.delete(oldest);
    }
    tzFormatters.set(tz, fmt);
  }
  return fmt;
}

function isValidTimeZone(tz) {
  if (tz in FIXED_TZ_OFFSETS_MS) return true;
  try {
    getTzFormatter(tz);
    return true;
  } catch (_) {
    return false;
  }
}

function pad2(n) {
  return n < 10 ? "0" + n : String(n);
}

function formatInTimeZone(ms, tz) {
  if (ms === null || ms === undefined) return null;
  const fixedOffset = FIXED_TZ_OFFSETS_MS[tz];
  if (fixedOffset !== undefined) {
    const d = new Date(ms + fixedOffset);
    const date = `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
    const hour = pad2(d.getUTCHours());
    const min = pad2(d.getUTCMinutes());
    const sec = pad2(d.getUTCSeconds());
    const time = `${hour}:${min}:${sec}`;
    return { date, time, local: `${date} ${hour}:${min}`, isoOffset: `${date}T${time}` };
  }
  const parts = getTzFormatter(tz).formatToParts(new Date(ms));
  let year = "0000", month = "00", day = "00", hour = "00", minute = "00", second = "00";
  for (const p of parts) {
    if (p.type === "year") year = p.value;
    else if (p.type === "month") month = p.value;
    else if (p.type === "day") day = p.value;
    else if (p.type === "hour") hour = p.value === "24" ? "00" : p.value;
    else if (p.type === "minute") minute = p.value;
    else if (p.type === "second") second = p.value;
  }
  const date = `${year}-${month}-${day}`;
  const time = `${hour}:${minute}:${second}`;
  return { date, time, local: `${date} ${hour}:${minute}`, isoOffset: `${date}T${time}` };
}

function fnv1aHex(str) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

/* -------------------------------------------------------------------------- */
/*  Stream normalization                                                      */
/* -------------------------------------------------------------------------- */

function parseHeaderSuffix(suffix) {
  const headers = {};
  if (!suffix) return headers;
  const parts = String(suffix).split(
    /&(?=(?:referer|referrer|user-agent|origin|cookie|host|authorization|accept|accept-language|x-[a-z0-9-]+)=)/i
  );
  for (const part of parts) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    let key = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    const kl = key.toLowerCase();
    if (kl === "referer" || kl === "referrer") key = "Referer";
    else if (kl === "user-agent") key = "User-Agent";
    else if (kl === "origin") key = "Origin";
    else if (kl === "cookie") key = "Cookie";
    else if (kl === "host") key = "Host";
    else if (kl === "authorization") key = "Authorization";
    else if (kl === "accept") key = "Accept";
    else if (kl === "accept-language") key = "Accept-Language";
    if (key && value) headers[key] = value;
  }
  return headers;
}

function splitUrlAndHeaders(link) {
  const raw = String(link || "").trim();
  const idx = raw.indexOf("|");
  if (idx === -1) return { url: raw, headers: {} };
  return { url: raw.slice(0, idx).trim(), headers: parseHeaderSuffix(raw.slice(idx + 1)) };
}

function parseDrm(api) {
  const raw = typeof api === "string" ? api.trim() : "";
  if (!raw) return null;
  const idx = raw.indexOf(":");
  if (idx <= 0) return { raw, kid: null, key: null, type: "unknown" };
  return {
    raw,
    kid: raw.slice(0, idx).trim().toLowerCase() || null,
    key: raw.slice(idx + 1).trim().toLowerCase() || null,
    type: "clearkey",
  };
}

function normalizeRawStream(s) {
  const name = String(s.name ?? "Stream").trim() || "Stream";
  const rawLink = typeof s.link === "string" ? s.link.trim() : "";
  let tokenApi = null;
  const rawToken = s.tokenApi;
  if (rawToken) {
    try {
      const parsed = typeof rawToken === "string" ? JSON.parse(rawToken) : rawToken;
      if (parsed && typeof parsed === "object") tokenApi = parsed;
    } catch (_) {
      tokenApi = null;
    }
  }
  if (tokenApi && !tokenApi.api && !tokenApi.type) tokenApi = null;

  let type = "unavailable";
  let url = null;
  let headers = {};

  if (tokenApi) {
    type = tokenApi.type === "sp" ? "sp" : tokenApi.type === "embed" ? "embed" : "resolver";
    if (/^https?:\/\//i.test(rawLink)) {
      const p = splitUrlAndHeaders(rawLink);
      url = p.url;
      headers = p.headers;
    }
  } else if (/^https?:\/\//i.test(rawLink)) {
    const p = splitUrlAndHeaders(rawLink);
    type = "direct";
    url = p.url;
    headers = p.headers;
  } else if (rawLink && !["ok", "okokja", "null", "none"].includes(rawLink.toLowerCase())) {
    type = "unknown";
  }

  const out = {
    name,
    type,
    scheme: typeof s.scheme === "number" ? s.scheme : null,
    url,
    headers,
    drm: parseDrm(s.api),
    tokenApi,
    resolverUrl: tokenApi && tokenApi.api ? String(tokenApi.api).trim() : null,
    resolverKey: tokenApi && tokenApi.link_key ? String(tokenApi.link_key) : null,
    resolverMethod: tokenApi && tokenApi.request_type ? String(tokenApi.request_type).toUpperCase() : null,
    flags: {
      hasHeader: Boolean(s.hasHeader),
      hasVpnDetection: Boolean(s.hasVpnDetection),
      customUa: Boolean(s.customUa),
    },
  };
  if (s.audio !== undefined && s.audio !== null && s.audio !== "") out.audio = s.audio;
  if (s.tag !== undefined && s.tag !== null && s.tag !== "") out.tag = s.tag;
  return out;
}

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

async function fetchResolver(tokenApi, timeoutMs = 15_000) {
  const key = tokenApi && tokenApi.link_key ? String(tokenApi.link_key) : "playback_url";
  const rawUrl = tokenApi && tokenApi.api ? String(tokenApi.api).trim() : "";
  if (!/^https?:\/\//i.test(rawUrl)) throw new Error("Resolver URL is not http(s)");
  let url;
  try {
    url = new URL(rawUrl).toString(); // encodes spaces in query values
  } catch (_) {
    throw new Error("Resolver URL is invalid");
  }
  const method = String((tokenApi && tokenApi.request_type) || "get").toLowerCase() === "post" ? "POST" : "GET";
  const res = await fetchWithTimeout(
    url,
    {
      method,
      headers: {
        "User-Agent": UPSTREAM_UA,
        Accept: "*/*",
        "Cache-Control": "no-cache",
      },
    },
    timeoutMs
  );
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Resolver HTTP ${res.status}`);
  }

  let value = null;
  // 1) JSON response
  try {
    const obj = JSON.parse(text);
    if (obj && typeof obj === "object") {
      if (typeof obj[key] === "string") value = obj[key];
      else if (obj.data && typeof obj.data[key] === "string") value = obj.data[key];
      else if (typeof obj.url === "string") value = obj.url;
    }
  } catch (_) {
    // not JSON
  }
  // 2) JS / HTML response: look for "key":"value" / 'key':'value' / key=value
  if (!value) {
    const re = new RegExp(`["']?${escapeRegExp(key)}["']?\\s*[:=]\\s*["']([^"']+)["']`, "i");
    const m = re.exec(text);
    if (m) value = m[1].replace(/\\\//g, "/").replace(/\\u0026/g, "&");
  }
  // 3) plain-text URL response
  if (!value) {
    const trimmed = text.trim();
    if (/^https?:\/\//i.test(trimmed) && trimmed.length < 4096) value = trimmed;
  }
  if (!value || (tokenApi && tokenApi.default_string && value === tokenApi.default_string)) {
    throw new Error(`Resolver response did not contain '${key}'`);
  }
  let candidate = String(value).trim();
  if (/^https?%3A/i.test(candidate)) {
    try {
      candidate = decodeURIComponent(candidate);
    } catch (_) {
      // keep as-is
    }
  }
  const parsed = splitUrlAndHeaders(candidate);
  if (!/^https?:\/\//i.test(parsed.url)) {
    throw new Error(`Resolver returned a non-http URL for '${key}'`);
  }
  return { url: parsed.url, headers: parsed.headers };
}

async function resolveStream(stream) {
  if (!stream.tokenApi) {
    if (stream.type === "direct" && stream.url) {
      return { ok: true, resolverType: "direct", url: stream.url, headers: stream.headers || {} };
    }
    return { ok: false, resolverType: stream.type || "unavailable", error: "Stream has no tokenApi resolver" };
  }
  if (stream.type === "embed") {
    // Attempt a best-effort extraction (works for JSON-ish embed pages).
    // Most embed pages are obfuscated HTML and must be rendered client-side.
    try {
      const resolved = await fetchResolver(stream.tokenApi, 10_000);
      return { ok: true, ...resolved, resolverType: "embed" };
    } catch (err) {
      return {
        ok: false,
        resolverType: "embed",
        error: `Embed page could not be extracted server-side; open ${stream.resolverUrl} in a WebView (${String(
          (err && err.message) || err
        )})`,
      };
    }
  }
  try {
    const resolved = await fetchResolver(stream.tokenApi, 15_000);
    return { ok: true, ...resolved, resolverType: stream.type };
  } catch (err) {
    return { ok: false, resolverType: stream.type, error: String((err && err.message) || err) };
  }
}

/* -------------------------------------------------------------------------- */
/*  Data loaders                                                              */
/* -------------------------------------------------------------------------- */

async function loadEventCats(ctx) {
  const res = await cachedJson(
    "event_cats.v1",
    TTL_STATIC,
    async () => {
      const obj = await fetchDecryptedJson("event_cats.txt");
      if (!obj || typeof obj !== "object" || Array.isArray(obj)) return {};
      return obj;
    },
    ctx
  );
  return res;
}

async function loadEventsBase(ctx) {
  return await cachedJson(
    "events.v2",
    TTL_EVENTS,
    async () => {
      const [raw, catsRes] = await Promise.all([fetchDecryptedJson("events.txt"), loadEventCats(ctx)]);
      const cats = catsRes.value || {};
      const arr = Array.isArray(raw) ? raw : [];
      const bases = [];
      for (const item of arr) {
        try {
          const ev = item && typeof item === "object" && "event" in item ? JSON.parse(item.event) : item;
          if (!ev || typeof ev !== "object") continue;
          const category = String(ev.category ?? "Other").trim() || "Other";
          const startMs = parseUpstreamUtcMs(ev.date, ev.time ?? "00:00:00");
          let endMs =
            ev.end_date && ev.end_time ? parseUpstreamUtcMs(ev.end_date, ev.end_time) : null;
          if (endMs !== null && startMs !== null && endMs <= startMs) endMs = null;
          const openEnded = startMs !== null && endMs === null;
          const estimatedEndMs = startMs !== null ? endMs ?? startMs + OPEN_ENDED_DURATION_MS : null;
          const teamA = String(ev.teamAName ?? "").trim();
          const teamB = String(ev.teamBName ?? "").trim();
          const streamNames = Array.isArray(ev.link_names)
            ? ev.link_names.map((x) => String(x).trim()).filter(Boolean)
            : [];
          bases.push({
            id: null,
            visible: ev.visible !== false,
            category,
            categoryLogo: cats[category] ?? cats[ev.category] ?? null,
            eventName: String(ev.eventName ?? "").trim(),
            teamA,
            teamB,
            match: teamA === teamB ? teamA : `${teamA} vs ${teamB}`,
            teamAFlag: ev.teamAFlag || null,
            teamBFlag: ev.teamBFlag || null,
            eventLogo: ev.eventLogo || null,
            startMs,
            endMs,
            openEnded,
            estimatedEndMs,
            startTime: isoOrNull(startMs),
            endTime: isoOrNull(endMs),
            estimatedEndTime: isoOrNull(estimatedEndMs),
            endTimeSource: endMs !== null ? "upstream" : openEnded ? "open-ended-estimate" : null,
            date: ev.date ?? null,
            time: ev.time ?? null,
            endDate: ev.end_date ?? null,
            endTimeRaw: ev.end_time ?? null,
            isHot: Boolean(ev.isHot),
            priority: Number.isFinite(ev.priority) ? ev.priority : -1,
            strokeColor: ev.strokeColor ?? null,
            streamNames,
            hasStreams: Boolean(ev.links),
            streamsPath: ev.links || null,
          });
        } catch (_) {
          // skip malformed event entry
        }
      }

      // Stable sort by kickoff (unknown dates at the end) then deterministic IDs.
      bases.sort((a, b) => {
        const av = a.startMs === null ? Number.MAX_SAFE_INTEGER : a.startMs;
        const bv = b.startMs === null ? Number.MAX_SAFE_INTEGER : b.startMs;
        if (av !== bv) return av - bv;
        return String(a.eventName).localeCompare(String(b.eventName));
      });

      const used = new Set();
      await Promise.all(
        bases.map(async (b) => {
          const basis = [b.streamsPath || "", b.eventName, b.teamA, b.teamB, b.date, b.time].join("|");
          let id = "evt_" + (await sha256Hex(basis)).slice(0, 12);
          if (used.has(id)) {
            let n = 2;
            while (used.has(`${id}-${n}`)) n++;
            id = `${id}-${n}`;
          }
          used.add(id);
          b.id = id;
        })
      );
      return bases;
    },
    ctx
  );
}

function loadSports(ctx) {
  return cachedJson(
    "sports.v1",
    TTL_STATIC,
    async () => {
      const raw = await fetchDecryptedJson("sports.txt");
      const arr = Array.isArray(raw) ? raw : [];
      const out = [];
      for (const item of arr) {
        try {
          const obj = typeof item === "string" ? JSON.parse(item) : item && "cat" in item ? JSON.parse(item.cat) : item;
          if (!obj || typeof obj !== "object") continue;
          const name = String(obj.name ?? "").trim();
          const type = String(obj.type ?? "unknown").trim().toLowerCase();
          const api = obj.api ? String(obj.api).trim() : "";
          const id = "sp_" + b64urlEncode(api || name);
          out.push({
            id,
            name,
            logo: obj.logo || null,
            type,
            visible: obj.visible !== false,
            api,
            m3uUrl: type === "m3u" && /^https?:\/\//i.test(api) ? api : null,
            hasHeader: Boolean(obj.hasHeader),
            hasVpnDetection: Boolean(obj.hasVpnDetection),
            customUa: Boolean(obj.customUa),
            xorKey: obj.xorKey ?? "",
          });
        } catch (_) {
          // skip malformed
        }
      }
      return out;
    },
    ctx
  );
}

function loadTvCategories(ctx) {
  return cachedJson(
    "tv_categories.v1",
    TTL_STATIC,
    async () => {
      const raw = await fetchDecryptedJson("categories.txt");
      const arr = Array.isArray(raw) ? raw : [];
      const out = [];
      for (const item of arr) {
        try {
          const obj = typeof item === "string" ? JSON.parse(item) : item && "cat" in item ? JSON.parse(item.cat) : item;
          if (!obj || typeof obj !== "object") continue;
          const name = String(obj.name ?? "").trim();
          const type = String(obj.type ?? "unknown").trim().toLowerCase();
          const api = obj.api ? String(obj.api).trim() : "";
          const id = "tv_" + b64urlEncode(api || name);
          out.push({
            id,
            name,
            logo: obj.logo || null,
            type,
            visible: obj.visible !== false,
            api,
            m3uUrl: type === "m3u" && /^https?:\/\//i.test(api) ? api : null,
            hasHeader: Boolean(obj.hasHeader),
            hasVpnDetection: Boolean(obj.hasVpnDetection),
            customUa: Boolean(obj.customUa),
            xorKey: obj.xorKey ?? "",
          });
        } catch (_) {
          // skip malformed
        }
      }
      return out;
    },
    ctx
  );
}

function loadHighlights(ctx) {
  return cachedJson(
    "highlights.v1",
    TTL_STATIC,
    async () => {
      const raw = await fetchDecryptedJson("highlights.txt");
      const arr = Array.isArray(raw) ? raw : [];
      const out = [];
      const used = new Set();
      for (const item of arr) {
        try {
          const obj =
            typeof item === "string" ? JSON.parse(item) : item && "highlight" in item ? JSON.parse(item.highlight) : item;
          if (!obj || typeof obj !== "object") continue;
          const startMs = parseUpstreamUtcMs(obj.date, obj.time ?? "00:00:00");
          const basis = [obj.links || "", obj.eventName, obj.teamAName, obj.teamBName, obj.date].join("|");
          let id = "hl_" + (await sha256Hex(basis)).slice(0, 12);
          if (used.has(id)) {
            let n = 2;
            while (used.has(`${id}-${n}`)) n++;
            id = `${id}-${n}`;
          }
          used.add(id);
          out.push({
            id,
            visible: obj.visible !== false,
            category: String(obj.category ?? "").trim(),
            eventName: String(obj.eventName ?? "").trim(),
            teamA: String(obj.teamAName ?? "").trim(),
            teamB: String(obj.teamBName ?? "").trim(),
            teamAScore: obj.teamAGoals ?? null,
            teamBScore: obj.teamBGoals ?? null,
            eventLogo: obj.eventLogo || null,
            teamAFlag: obj.teamAFlag || null,
            teamBFlag: obj.teamBFlag || null,
            date: obj.date ?? null,
            time: obj.time ?? null,
            startMs,
            startTime: isoOrNull(startMs),
            streamNames: Array.isArray(obj.link_names) ? obj.link_names.map((x) => String(x).trim()).filter(Boolean) : [],
            hasStreams: Boolean(obj.links),
            streamsPath: obj.links || null,
            priority: Number.isFinite(obj.priority) ? obj.priority : -1,
          });
        } catch (_) {
          // skip malformed
        }
      }
      out.sort((a, b) => {
        const av = a.startMs === null ? 0 : a.startMs;
        const bv = b.startMs === null ? 0 : b.startMs;
        return bv - av;
      });
      return out;
    },
    ctx
  );
}

function normalizeChannels(raw) {
  const arr = Array.isArray(raw) ? raw : [];
  const out = [];
  for (const item of arr) {
    try {
      const obj =
        typeof item === "string" ? JSON.parse(item) : item && "channel" in item ? JSON.parse(item.channel) : item;
      if (!obj || typeof obj !== "object") continue;
      const name = String(obj.name ?? "").trim();
      const links = obj.links ? String(obj.links).trim() : null;
      const streamNames = Array.isArray(obj.link_names)
        ? obj.link_names.map((x) => String(x).trim()).filter(Boolean)
        : [];
      out.push({
        name,
        logo: obj.logo || null,
        visible: obj.visible !== false,
        isPlaylist: Boolean(obj.is_playlist),
        streamNames,
        streamsPath: links,
        _id: links ? "ch_" + b64urlEncode(links) : null,
      });
    } catch (_) {
      // skip malformed channel
    }
  }
  return out;
}

async function loadChannelsFile(path, ctx) {
  const clean = assertSafeUpstreamPath(path, "channelsFile");
  const res = await cachedJson(
    "channels:" + clean,
    TTL_CHANNELS,
    async () => normalizeChannels(await fetchDecryptedJson(clean)),
    ctx
  );
  return res;
}

async function loadStreamsFile(path, ctx) {
  const clean = assertSafeUpstreamPath(path, "streamFile");
  const ttl = clean.startsWith("pro/") ? TTL_STREAMS : TTL_STATIC;
  const res = await cachedJson(
    "streams.v1:" + clean,
    ttl,
    async () => {
      const raw = await fetchDecryptedJson(clean);
      const arr = Array.isArray(raw) ? raw : [];
      return arr.filter((s) => s && typeof s === "object").map((s) => normalizeRawStream(s));
    },
    ctx
  );
  return res;
}

/* -------------------------------------------------------------------------- */
/*  GitHub Actions snapshot (Cloudflare KV)                                   */
/* -------------------------------------------------------------------------- */

function parseIsoMs(value) {
  if (value === null || value === undefined || value === "") return null;
  const ms = Date.parse(String(value));
  return Number.isFinite(ms) ? ms : null;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

async function readKvSnapshot(env) {
  const kv = env && env.EVENTS_KV;
  if (!kv || typeof kv.get !== "function") {
    return { ok: false, exists: false, reason: "EVENTS_KV binding is not configured" };
  }
  let rawSnapshot;
  let rawMeta;
  try {
    [rawSnapshot, rawMeta] = await Promise.all([kv.get(KV_SNAPSHOT_KEY), kv.get(KV_META_KEY)]);
  } catch (err) {
    return {
      ok: false,
      exists: false,
      reason: `KV read failed: ${String((err && err.message) || err)}`,
    };
  }
  if (rawSnapshot === null || rawSnapshot === undefined || rawSnapshot === "") {
    return { ok: false, exists: false, reason: "KV snapshot missing" };
  }
  let snapshot;
  try {
    snapshot = typeof rawSnapshot === "string" ? JSON.parse(rawSnapshot) : rawSnapshot;
  } catch (err) {
    return {
      ok: false,
      exists: true,
      reason: `KV snapshot is not valid JSON: ${String((err && err.message) || err)}`,
    };
  }
  if (!isPlainObject(snapshot) || !Array.isArray(snapshot.events)) {
    return { ok: false, exists: true, reason: "KV snapshot has an invalid shape" };
  }
  let meta = null;
  if (rawMeta !== null && rawMeta !== undefined && rawMeta !== "") {
    try {
      const parsed = typeof rawMeta === "string" ? JSON.parse(rawMeta) : rawMeta;
      if (isPlainObject(parsed)) meta = parsed;
    } catch (_) {
      meta = null;
    }
  }
  return { ok: true, exists: true, snapshot, meta };
}

function snapshotStreamsOf(ev) {
  return Array.isArray(ev && ev.streams)
    ? ev.streams.filter((s) => s && typeof s === "object")
    : [];
}

function snapshotEventToBase(ev) {
  if (!isPlainObject(ev)) return null;
  const id = ev.id === null || ev.id === undefined ? "" : String(ev.id);
  if (!id) return null;
  const startMs = parseIsoMs(ev.startTime);
  const endMs = parseIsoMs(ev.endTime);
  const estimatedEndMs =
    parseIsoMs(ev.estimatedEndTime) ??
    (startMs !== null ? endMs ?? startMs + OPEN_ENDED_DURATION_MS : endMs);
  const openEnded =
    ev.openEnded !== undefined ? Boolean(ev.openEnded) : startMs !== null && endMs === null;
  const teamA = String(ev.teamA ?? "").trim();
  const teamB = String(ev.teamB ?? "").trim();
  const streams = snapshotStreamsOf(ev);
  const streamNames = Array.isArray(ev.streamNames)
    ? ev.streamNames.map((x) => String(x).trim()).filter(Boolean)
    : [];
  const fallbackMatch = teamA === teamB ? teamA : `${teamA} vs ${teamB}`;
  return {
    id,
    visible: true,
    category: String(ev.category ?? "Other").trim() || "Other",
    categoryLogo: ev.categoryLogo ?? null,
    eventName: String(ev.eventName ?? "").trim(),
    teamA,
    teamB,
    match: String(ev.match ?? "").trim() || fallbackMatch,
    teamAFlag: ev.teamAFlag ?? null,
    teamBFlag: ev.teamBFlag ?? null,
    eventLogo: ev.eventLogo ?? null,
    startMs,
    endMs,
    openEnded,
    estimatedEndMs,
    startTime: ev.startTime ?? isoOrNull(startMs),
    endTime: ev.endTime !== undefined ? ev.endTime : isoOrNull(endMs),
    estimatedEndTime: ev.estimatedEndTime ?? isoOrNull(estimatedEndMs),
    endTimeSource:
      ev.endTimeSource || (endMs !== null ? "upstream" : openEnded ? "open-ended-estimate" : null),
    date: ev.date ?? null,
    time: ev.time ?? null,
    isHot: Boolean(ev.isHot),
    priority: Number.isFinite(ev.priority) ? ev.priority : -1,
    strokeColor: ev.strokeColor ?? null,
    streamNames,
    hasStreams: ev.hasStreams !== undefined ? Boolean(ev.hasStreams) : streams.length > 0,
    streamsPath: ev.streamsPath || null,
    snapshotStreams: streams,
  };
}

function snapshotMetaFor(source, now) {
  if (!source || source.mode !== "kv") return null;
  const info = source.snapshot || {};
  const updatedAt = info.updatedAt || null;
  const updatedAtMs = parseIsoMs(updatedAt);
  const ageMs = updatedAtMs !== null ? Math.max(0, now - updatedAtMs) : null;
  const snapshot = {
    updatedAt,
    sha: info.sha || null,
    ageMs,
  };
  if (ageMs !== null && ageMs > SNAPSHOT_STALE_MS) {
    snapshot.stale = true;
    snapshot.warning = `KV snapshot is older than ${Math.round(
      SNAPSHOT_STALE_MS / 60_000
    )} minutes (last published ${updatedAt})`;
  }
  return snapshot;
}

function eventsSourceMeta(source, now) {
  if (source.mode === "kv") {
    const snapshot = snapshotMetaFor(source, now);
    const meta = {
      cache: { layer: "kv", dataAgeMs: snapshot ? snapshot.ageMs : null },
      snapshot,
    };
    if (snapshot && snapshot.warning) meta.warning = snapshot.warning;
    return meta;
  }
  const meta = {
    cache: {
      layer: source.cacheLayer,
      dataAgeMs: source.storedAt ? Math.max(0, now - source.storedAt) : 0,
    },
    fallback: {
      active: true,
      source: "upstream",
      reason: source.fallbackReason || "KV snapshot unavailable",
    },
  };
  if (source.warning) meta.warning = source.warning;
  return meta;
}

async function loadEventsSource(env, ctx) {
  const read = await readKvSnapshot(env);
  if (read.ok) {
    const bases = [];
    const seen = new Set();
    for (const ev of read.snapshot.events) {
      const base = snapshotEventToBase(ev);
      if (!base || seen.has(base.id)) continue;
      seen.add(base.id);
      bases.push(base);
    }
    if (bases.length) {
      const meta = read.meta || {};
      return {
        value: bases,
        mode: "kv",
        cacheLayer: "kv",
        storedAt: null,
        snapshot: {
          updatedAt: String(meta.updatedAt || read.snapshot.updatedAt || "") || null,
          sha: meta.sha ? String(meta.sha) : null,
        },
        warning: null,
      };
    }
    read.reason = "KV snapshot contains no valid events";
  }
  const res = await loadEventsBase(ctx);
  return {
    value: res.value,
    mode: "upstream",
    cacheLayer: res.cache,
    storedAt: res.storedAt,
    warning: res.warning || null,
    fallbackReason: read.reason || "KV snapshot unavailable",
  };
}

async function inspectKvSnapshot(env, now) {
  const info = {
    configured: Boolean(env && env.EVENTS_KV),
    exists: false,
    valid: false,
    events: 0,
    updatedAt: null,
    sha: null,
    ageMs: null,
  };
  const read = await readKvSnapshot(env);
  if (!read.ok) {
    info.exists = Boolean(read.exists);
    info.error = read.reason || "KV snapshot unavailable";
    return info;
  }
  const meta = read.meta || {};
  const updatedAt = String(meta.updatedAt || read.snapshot.updatedAt || "") || null;
  const updatedAtMs = parseIsoMs(updatedAt);
  const ageMs = updatedAtMs !== null ? Math.max(0, now - updatedAtMs) : null;
  info.exists = true;
  info.events = Array.isArray(read.snapshot.events) ? read.snapshot.events.length : 0;
  info.valid = info.events > 0;
  info.updatedAt = updatedAt;
  info.sha = meta.sha ? String(meta.sha) : null;
  info.ageMs = ageMs;
  if (ageMs !== null && ageMs > SNAPSHOT_STALE_MS) {
    info.stale = true;
    info.warning = `KV snapshot is older than ${Math.round(SNAPSHOT_STALE_MS / 60_000)} minutes`;
  }
  return info;
}

/* -------------------------------------------------------------------------- */
/*  Presenters                                                                */
/* -------------------------------------------------------------------------- */

const eventsByIdCache = new WeakMap();

function findVisibleEventById(events, id) {
  const list = Array.isArray(events) ? events : [];
  let byId = eventsByIdCache.get(list);
  if (!byId) {
    byId = new Map();
    for (const e of list) {
      if (e && e.visible) byId.set(e.id, e);
    }
    eventsByIdCache.set(list, byId);
  }
  return byId.get(id) || null;
}

function computeEventStatus(base, now) {
  const startMs = base.startMs;
  if (startMs === null) return "unknown";
  if (now < startMs) return "upcoming";
  if (base.estimatedEndMs !== null && now <= base.estimatedEndMs) return "live";
  return "ended";
}

function publicEvent(base, now, origin, tz) {
  const startMs = base.startMs;
  const effectiveEndMs = base.estimatedEndMs;
  const status = computeEventStatus(base, now);
  const item = {
    id: base.id,
    category: base.category,
    categoryLogo: base.categoryLogo,
    eventName: base.eventName,
    teamA: base.teamA,
    teamB: base.teamB,
    match: base.match,
    teamAFlag: base.teamAFlag,
    teamBFlag: base.teamBFlag,
    eventLogo: base.eventLogo,
    startTime: base.startTime,
    endTime: base.endTime,
    openEnded: Boolean(base.openEnded),
    endTimeSource: base.endTimeSource || (base.endTime ? "upstream" : null),
    estimatedEndTime: base.estimatedEndTime,
    date: base.date,
    time: base.time,
    status,
    isLive: status === "live",
    isHot: base.isHot,
    priority: base.priority,
    strokeColor: base.strokeColor,
    streamNames: base.streamNames,
    hasStreams: base.hasStreams,
    streamsEndpoint: base.hasStreams ? `${origin}/api/${API_VERSION}/events/${base.id}/streams` : null,
  };
  if (tz) {
    const s = formatInTimeZone(startMs, tz);
    const e = formatInTimeZone(effectiveEndMs, tz);
    item.startLocal = s ? s.local : null;
    item.startLocalIso = s ? s.isoOffset : null;
    item.startLocalDate = s ? s.date : null;
    item.startLocalTime = s ? s.time : null;
    item.endLocal = e ? e.local : null;
  }
  return item;
}

function publicStream(s, index) {
  const out = {
    index,
    name: s.name,
    type: s.type,
    scheme: s.scheme,
    url: s.url,
    headers: s.headers || {},
    drm: s.drm,
    resolverUrl: s.resolverUrl,
    resolverKey: s.resolverKey,
    resolverMethod: s.resolverMethod,
    flags: s.flags,
  };
  if (s.audio !== undefined) out.audio = s.audio;
  if (s.tag !== undefined) out.tag = s.tag;
  return out;
}

/* -------------------------------------------------------------------------- */
/*  Route handlers                                                            */
/* -------------------------------------------------------------------------- */

function getAuthChecked(request, env, url) {
  const expected = env && env.API_KEY ? String(env.API_KEY) : "";
  if (!expected) return;
  const provided = request.headers.get("X-API-Key") || url.searchParams.get("api_key") || "";
  if (provided !== expected) {
    throw new ApiError(401, "UNAUTHORIZED", "Missing or invalid API key");
  }
}

async function handleEvents(request, env, ctx, url, forcedStatus = null) {
  getAuthChecked(request, env, url);
  const p = url.searchParams;
  const origin = url.origin;
  const tzParam = p.get("tz");
  const tz = tzParam ? String(tzParam).trim() : null;
  if (tz && !isValidTimeZone(tz)) {
    throw new ApiError(400, "INVALID_PARAM", `Invalid IANA timezone: ${tz}`);
  }
  const statusParam = forcedStatus || (p.get("status") || "all").trim().toLowerCase();
  let statusFilter = null;
  if (statusParam && statusParam !== "all") {
    const tokens = new Set();
    for (const rawToken of statusParam.split(",")) {
      const token = rawToken.trim().toLowerCase();
      if (!token) continue;
      if (token === "active") {
        tokens.add("live");
        tokens.add("upcoming");
      } else if (["live", "upcoming", "ended"].includes(token)) {
        tokens.add(token);
      } else {
        throw new ApiError(400, "INVALID_PARAM", "'status' must be live, upcoming, ended, active, all or a comma list");
      }
    }
    statusFilter = tokens;
  }
  const categoryParams = (p.get("category") || "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const q = (p.get("q") || "").trim().toLowerCase();
  const dateFilter = p.get("date") ? normalizeDateParamToIsoDate(p.get("date")) : null;
  const fromMs = p.get("from") ? parseBoundaryParam(p.get("from"), false) : null;
  const toMs = p.get("to") ? parseBoundaryParam(p.get("to"), true) : null;
  const hotOnly = parseBoolParam(p.get("hot"), false);
  const limit = asIntParam(p.get("limit"), "limit", { min: 1, max: 500, defaultValue: 100 });
  const offset = asIntParam(p.get("offset"), "offset", { min: 0, max: 100_000, defaultValue: 0 });

  const source = await loadEventsSource(env, ctx);
  const allVisible = (source.value || []).filter((e) => e.visible);
  const now = Date.now();

  // Global counts (all visible events)
  const globalCounts = { total: allVisible.length, live: 0, upcoming: 0, ended: 0, unknown: 0 };
  for (const e of allVisible) {
    const st = computeEventStatus(e, now);
    if (st in globalCounts) globalCounts[st]++;
  }

  const filtered = [];
  for (const base of allVisible) {
    const pub = publicEvent(base, now, origin, tz);
    if (statusFilter && !statusFilter.has(pub.status)) continue;
    if (categoryParams.length && !categoryParams.includes(pub.category.toLowerCase())) continue;
    if (hotOnly && !pub.isHot) continue;
    if (q) {
      const hay = `${pub.eventName} ${pub.teamA} ${pub.teamB} ${pub.category}`.toLowerCase();
      if (!hay.includes(q)) continue;
    }
    if (pub.startTime === null) {
      if (dateFilter || fromMs !== null || toMs !== null) continue;
    } else if (dateFilter) {
      const localDate = tz ? pub.startLocalDate : pub.startTime.slice(0, 10);
      if (localDate !== dateFilter) continue;
    }
    if (fromMs !== null || toMs !== null) {
      const ms = base.startMs;
      if (ms === null) continue;
      if (fromMs !== null && ms < fromMs) continue;
      if (toMs !== null && ms > toMs) continue;
    }
    filtered.push(pub);
  }

  const totalFiltered = filtered.length;
  const page = filtered.slice(offset, offset + limit);

  return ok(page, {
    apiVersion: API_VERSION,
    timezone: tz || "UTC",
    sourceTimezone: "UTC",
    now: new Date(now).toISOString(),
    counts: globalCounts,
    filters: {
      status: statusParam,
      category: categoryParams.length ? categoryParams : null,
      date: dateFilter,
      from: fromMs !== null ? new Date(fromMs).toISOString() : null,
      to: toMs !== null ? new Date(toMs).toISOString() : null,
      q: q || null,
      hot: hotOnly || null,
    },
    pagination: { total: totalFiltered, returned: page.length, limit, offset },
    ...eventsSourceMeta(source, now),
  }, 200, { "Cache-Control": "no-store" });
}

async function handleEventDetail(request, env, ctx, url, id) {
  getAuthChecked(request, env, url);
  const tzParam = url.searchParams.get("tz");
  const tz = tzParam ? String(tzParam).trim() : null;
  if (tz && !isValidTimeZone(tz)) throw new ApiError(400, "INVALID_PARAM", `Invalid IANA timezone: ${tz}`);
  const source = await loadEventsSource(env, ctx);
  const base = findVisibleEventById(source.value, id);
  if (!base) throw new ApiError(404, "EVENT_NOT_FOUND", `Event '${id}' not found`);
  const now = Date.now();
  return ok(publicEvent(base, now, url.origin, tz), {
    apiVersion: API_VERSION,
    timezone: tz || "UTC",
    sourceTimezone: "UTC",
    now: new Date(now).toISOString(),
    ...eventsSourceMeta(source, now),
  }, 200, { "Cache-Control": "no-store" });
}

async function respondStreams(request, env, ctx, url, streamsPath, extraMeta = {}) {
  getAuthChecked(request, env, url);
  if (!streamsPath) {
    return ok([], { apiVersion: API_VERSION, returned: 0, ...extraMeta, note: "No stream file for this item" });
  }
  const resolve = parseBoolParam(url.searchParams.get("resolve"), false);
  const streamsRes = await loadStreamsFile(streamsPath, ctx);
  const now = Date.now();
  const items = streamsRes.value || [];
  const data = items.map((s, i) => publicStream(s, i + 1));
  if (resolve) {
    const resolved = await Promise.all(items.map((s) => resolveStream(s)));
    resolved.forEach((r, i) => {
      data[i].resolved = r;
      if (r.ok && !data[i].url) {
        // Convenience: expose resolved URL at top level too (still flagged by resolved.ok).
        data[i].url = r.url;
        data[i].headers = r.headers || {};
        data[i].isResolved = true;
      }
    });
  }
  return ok(data, {
    apiVersion: API_VERSION,
    now: new Date(now).toISOString(),
    returned: data.length,
    resolved: resolve,
    cache: { layer: streamsRes.cache, dataAgeMs: Math.max(0, now - streamsRes.storedAt) },
    ...extraMeta,
  }, 200, { "Cache-Control": "no-store" });
}

function snapshotStreamToInternal(s, fallbackIndex) {
  const type = s && s.type ? String(s.type) : "unavailable";
  const resolverUrl = s && s.resolverUrl ? String(s.resolverUrl) : null;
  const resolverKey = s && s.resolverKey ? String(s.resolverKey) : null;
  const resolverMethod = s && s.resolverMethod ? String(s.resolverMethod) : null;
  let tokenApi = null;
  if (resolverUrl && (type === "sp" || type === "embed" || type === "resolver")) {
    tokenApi = { api: resolverUrl, type };
    if (resolverKey) tokenApi.link_key = resolverKey;
    if (resolverMethod) tokenApi.request_type = resolverMethod;
  }
  const out = {
    index: Number.isFinite(s && s.index) ? s.index : fallbackIndex,
    name: String((s && s.name) ?? "Stream").trim() || "Stream",
    type,
    scheme: s && s.scheme !== undefined ? s.scheme : null,
    url: s && s.url ? String(s.url) : null,
    headers: isPlainObject(s && s.headers) ? s.headers : {},
    drm: (s && s.drm) ?? null,
    tokenApi,
    resolverUrl,
    resolverKey,
    resolverMethod,
    flags: (s && s.flags) ?? null,
  };
  if (s && s.audio !== undefined) out.audio = s.audio;
  if (s && s.tag !== undefined) out.tag = s.tag;
  return out;
}

async function respondSnapshotStreams(request, env, ctx, url, base, source, extraMeta = {}) {
  const resolve = parseBoolParam(url.searchParams.get("resolve"), false);
  const now = Date.now();
  const snapshotStreams = Array.isArray(base.snapshotStreams) ? base.snapshotStreams : [];
  const items = snapshotStreams.map((s, i) => snapshotStreamToInternal(s, i + 1));
  const data = items.map((s, i) => publicStream(s, i + 1));
  if (resolve) {
    const resolved = await Promise.all(items.map((s) => resolveStream(s)));
    resolved.forEach((r, i) => {
      data[i].resolved = r;
      if (r && r.ok) {
        // Fresh live resolution wins over the URL captured at sync time.
        data[i].url = r.url;
        data[i].headers = r.headers || {};
        data[i].isResolved = true;
      }
      // On live-resolution failure the snapshot's resolved URL (data[i].url) stays.
    });
  }
  return ok(data, {
    apiVersion: API_VERSION,
    now: new Date(now).toISOString(),
    returned: data.length,
    resolved: resolve,
    ...eventsSourceMeta(source, now),
    ...extraMeta,
  }, 200, { "Cache-Control": "no-store" });
}

async function handleEventStreams(request, env, ctx, url, id) {
  getAuthChecked(request, env, url);
  const source = await loadEventsSource(env, ctx);
  const base = findVisibleEventById(source.value, id);
  if (!base) throw new ApiError(404, "EVENT_NOT_FOUND", `Event '${id}' not found`);
  const eventMeta = {
    event: {
      id: base.id,
      category: base.category,
      eventName: base.eventName,
      match: base.match,
      startTime: base.startTime,
      endTime: base.estimatedEndTime,
      status: computeEventStatus(base, Date.now()),
    },
  };
  if (source.mode === "kv") {
    return await respondSnapshotStreams(request, env, ctx, url, base, source, eventMeta);
  }
  return await respondStreams(request, env, ctx, url, base.streamsPath, {
    ...eventMeta,
    fallback: {
      active: true,
      source: "upstream",
      reason: source.fallbackReason || "KV snapshot unavailable",
    },
    ...(source.warning ? { warning: source.warning } : {}),
  });
}

async function handleSports(request, env, ctx, url) {
  getAuthChecked(request, env, url);
  const includeHidden = parseBoolParam(url.searchParams.get("includeHidden"), false);
  const sportsRes = await loadSports(ctx);
  const all = sportsRes.value || [];
  const visible = all.filter((s) => s.visible);
  const list = (includeHidden ? all : visible).map((s) => ({
    id: s.id,
    name: s.name,
    logo: s.logo,
    type: s.type,
    visible: s.visible,
    hasHeader: s.hasHeader,
    hasVpnDetection: s.hasVpnDetection,
    customUa: s.customUa,
    xorKey: s.xorKey,
    m3uUrl: s.m3uUrl,
    channelsEndpoint: s.type === "custom" && s.api ? `${url.origin}/api/${API_VERSION}/sports/${s.id}/channels` : null,
  }));
  return ok(list, {
    apiVersion: API_VERSION,
    counts: { total: all.length, visible: visible.length, hidden: all.length - visible.length, returned: list.length },
    cache: { layer: sportsRes.cache },
  }, 200, { "Cache-Control": "public, max-age=60, stale-while-revalidate=300" });
}

async function handleSportsChannels(request, env, ctx, url, id) {
  getAuthChecked(request, env, url);
  const includeHidden = parseBoolParam(url.searchParams.get("includeHidden"), false);
  const sportsRes = await loadSports(ctx);
  const sport = (sportsRes.value || []).find((s) => s.id === id);
  if (!sport) throw new ApiError(404, "SPORT_NOT_FOUND", `Sport category '${id}' not found`);
  if (sport.type !== "custom" || !sport.api) {
    return ok([], {
      apiVersion: API_VERSION,
      sport: { id: sport.id, name: sport.name, type: sport.type },
      type: sport.type,
      m3uUrl: sport.m3uUrl,
      returned: 0,
      note: "This sport category is an external M3U playlist; load m3uUrl directly on the client.",
    });
  }
  const chRes = await loadChannelsFile(sport.api, ctx);
  const all = chRes.value || [];
  const visible = all.filter((c) => c.visible);
  const list = (includeHidden ? all : visible)
    .filter((c) => c.streamsPath)
    .map((c) => ({
      id: c._id,
      name: c.name,
      logo: c.logo,
      visible: c.visible,
      isPlaylist: c.isPlaylist,
      streamNames: c.streamNames,
      streamsEndpoint: `${url.origin}/api/${API_VERSION}/channels/${c._id}/streams`,
    }));
  return ok(list, {
    apiVersion: API_VERSION,
    sport: { id: sport.id, name: sport.name, type: sport.type },
    counts: { total: all.length, visible: visible.length, returned: list.length },
    cache: { layer: chRes.cache },
  }, 200, { "Cache-Control": "public, max-age=60, stale-while-revalidate=300" });
}

async function handleChannelStreams(request, env, ctx, url, id) {
  getAuthChecked(request, env, url);
  let path;
  try {
    if (!String(id || "").startsWith("ch_")) throw new Error("missing prefix");
    path = b64urlDecode(String(id).slice(3));
  } catch (_) {
    throw new ApiError(400, "INVALID_CHANNEL_ID", "Channel id is not valid");
  }
  assertSafeUpstreamPath(path, "streamFile");
  return await respondStreams(request, env, ctx, url, path, {});
}

async function handleTvCategories(request, env, ctx, url) {
  getAuthChecked(request, env, url);
  const includeHidden = parseBoolParam(url.searchParams.get("includeHidden"), false);
  const catsRes = await loadTvCategories(ctx);
  const all = catsRes.value || [];
  const visible = all.filter((c) => c.visible);
  const list = (includeHidden ? all : visible).map((c) => ({
    id: c.id,
    name: c.name,
    logo: c.logo,
    type: c.type,
    visible: c.visible,
    hasHeader: c.hasHeader,
    hasVpnDetection: c.hasVpnDetection,
    customUa: c.customUa,
    xorKey: c.xorKey,
    m3uUrl: c.m3uUrl,
    channelsEndpoint: c.type === "custom" && c.api ? `${url.origin}/api/${API_VERSION}/tv/categories/${c.id}/channels` : null,
  }));
  return ok(list, {
    apiVersion: API_VERSION,
    counts: { total: all.length, visible: visible.length, hidden: all.length - visible.length, returned: list.length },
    cache: { layer: catsRes.cache },
  }, 200, { "Cache-Control": "public, max-age=60, stale-while-revalidate=300" });
}

async function handleTvCategoryChannels(request, env, ctx, url, id) {
  getAuthChecked(request, env, url);
  const includeHidden = parseBoolParam(url.searchParams.get("includeHidden"), false);
  const catsRes = await loadTvCategories(ctx);
  const cat = (catsRes.value || []).find((c) => c.id === id);
  if (!cat) throw new ApiError(404, "CATEGORY_NOT_FOUND", `TV category '${id}' not found`);
  if (cat.type !== "custom" || !cat.api) {
    return ok([], {
      apiVersion: API_VERSION,
      category: { id: cat.id, name: cat.name, type: cat.type },
      type: cat.type,
      m3uUrl: cat.m3uUrl,
      returned: 0,
      note: "This TV category is an external M3U playlist; load m3uUrl directly on the client.",
    });
  }
  const chRes = await loadChannelsFile(cat.api, ctx);
  const all = chRes.value || [];
  const visible = all.filter((c) => c.visible);
  const list = (includeHidden ? all : visible)
    .filter((c) => c.streamsPath)
    .map((c) => ({
      id: c._id,
      name: c.name,
      logo: c.logo,
      visible: c.visible,
      isPlaylist: c.isPlaylist,
      streamNames: c.streamNames,
      streamsEndpoint: `${url.origin}/api/${API_VERSION}/channels/${c._id}/streams`,
    }));
  return ok(list, {
    apiVersion: API_VERSION,
    category: { id: cat.id, name: cat.name, type: cat.type },
    counts: { total: all.length, visible: visible.length, returned: list.length },
    cache: { layer: chRes.cache },
  }, 200, { "Cache-Control": "public, max-age=60, stale-while-revalidate=300" });
}

async function handleHighlights(request, env, ctx, url) {
  getAuthChecked(request, env, url);
  const includeHidden = parseBoolParam(url.searchParams.get("includeHidden"), false);
  const category = (url.searchParams.get("category") || "").trim().toLowerCase();
  const q = (url.searchParams.get("q") || "").trim().toLowerCase();
  const hlRes = await loadHighlights(ctx);
  const all = hlRes.value || [];
  const visible = all.filter((h) => h.visible);
  const list = (includeHidden ? all : visible)
    .filter((h) => !category || h.category.toLowerCase() === category)
    .filter((h) => !q || `${h.eventName} ${h.teamA} ${h.teamB} ${h.category}`.toLowerCase().includes(q))
    .map((h) => ({
      id: h.id,
      category: h.category,
      eventName: h.eventName,
      teamA: h.teamA,
      teamB: h.teamB,
      teamAScore: h.teamAScore,
      teamBScore: h.teamBScore,
      eventLogo: h.eventLogo,
      teamAFlag: h.teamAFlag,
      teamBFlag: h.teamBFlag,
      date: h.date,
      time: h.time,
      startTime: h.startTime,
      streamNames: h.streamNames,
      hasStreams: h.hasStreams,
      streamsEndpoint: h.hasStreams ? `${url.origin}/api/${API_VERSION}/highlights/${h.id}/streams` : null,
    }));
  return ok(list, {
    apiVersion: API_VERSION,
    counts: { total: all.length, visible: visible.length, returned: list.length },
    cache: { layer: hlRes.cache },
  }, 200, { "Cache-Control": "public, max-age=60, stale-while-revalidate=300" });
}

async function handleHighlightStreams(request, env, ctx, url, id) {
  getAuthChecked(request, env, url);
  const hlRes = await loadHighlights(ctx);
  const h = (hlRes.value || []).find((x) => x.visible && x.id === id);
  if (!h) throw new ApiError(404, "HIGHLIGHT_NOT_FOUND", `Highlight '${id}' not found`);
  return await respondStreams(request, env, ctx, url, h.streamsPath, {
    highlight: { id: h.id, category: h.category, eventName: h.eventName, teamA: h.teamA, teamB: h.teamB },
  });
}

async function handleCategories(ctx, env, request, url) {
  getAuthChecked(request, env, url);
  const catsRes = await loadEventCats(ctx);
  const obj = catsRes.value || {};
  const data = Object.keys(obj)
    .sort((a, b) => a.localeCompare(b))
    .map((name) => ({ name, logo: obj[name] }));
  return ok(data, {
    apiVersion: API_VERSION,
    returned: data.length,
    cache: { layer: catsRes.cache },
  }, 200, { "Cache-Control": "public, max-age=300" });
}

async function handleHealth(request, env, ctx, url) {
  const deep = parseBoolParam(url.searchParams.get("deep"), false);
  const health = {
    status: "ok",
    service: SERVICE_NAME,
    apiVersion: API_VERSION,
    time: new Date().toISOString(),
    upstreamBase: UPSTREAM_BASE,
  };
  if (deep) {
    const now = Date.now();
    const snapshot = await inspectKvSnapshot(env, now);
    health.snapshot = snapshot;
    health.eventsSource = snapshot.valid ? "kv-snapshot" : "upstream-live";
    try {
      const res = await loadEventsBase(ctx);
      const visible = (res.value || []).filter((e) => e.visible);
      health.upstream = { reachable: true, visibleEvents: visible.length, cache: res.cache };
    } catch (err) {
      return jsonResponse(
        {
          ...health,
          success: false,
          status: "degraded",
          upstream: { reachable: false },
          error: { code: "UPSTREAM_UNREACHABLE", message: String((err && err.message) || err) },
        },
        503
      );
    }
  }
  return ok(health, { apiVersion: API_VERSION });
}

function apiIndex(origin) {
  return {
    name: "GoGoPlay Events API",
    version: API_VERSION,
    description:
      "Sports events API for GoGoPlay. Events endpoints are served from the GitHub Actions-maintained Cloudflare KV snapshot (active events only) with live PlayZ TV upstream fallback; sports/TV/highlights stay live upstream. All upstream date/time values are interpreted as UTC.",
    baseUrl: `${origin}/api/${API_VERSION}`,
    endpoints: [
      { method: "GET", path: `/api/${API_VERSION}/events`, description: "List visible events. Query: status=all|live|upcoming|ended|active (comma list allowed), category, date, from, to, q, hot, tz, limit, offset. Default status=all." },
      { method: "GET", path: `/api/${API_VERSION}/events/live`, description: "Shortcut for status=live." },
      { method: "GET", path: `/api/${API_VERSION}/events/upcoming`, description: "Shortcut for status=upcoming." },
      { method: "GET", path: `/api/${API_VERSION}/events/active`, description: "Shortcut for status=live,upcoming (live + upcoming, excludes stale ended events)." },
      { method: "GET", path: `/api/${API_VERSION}/events/{id}`, description: "Single event detail (optional ?tz=Asia/Dhaka)." },
      { method: "GET", path: `/api/${API_VERSION}/events/{id}/streams`, description: "Stream list for an event. Add ?resolve=1 to resolve sp/embed tokenApi URLs server-side (IP-bound URLs should be resolved client-side)." },
      { method: "GET", path: `/api/${API_VERSION}/categories`, description: "Event categories with logo URLs." },
      { method: "GET", path: `/api/${API_VERSION}/sports`, description: "Sports channel categories (custom + m3u)." },
      { method: "GET", path: `/api/${API_VERSION}/sports/{id}/channels`, description: "Channel list for a custom sport category." },
      { method: "GET", path: `/api/${API_VERSION}/channels/{id}/streams`, description: "Streams for a channel returned by /sports/{id}/channels or /tv/categories/{id}/channels." },
      { method: "GET", path: `/api/${API_VERSION}/tv/categories`, description: "General TV categories (custom + m3u)." },
      { method: "GET", path: `/api/${API_VERSION}/tv/categories/{id}/channels`, description: "Channel list for a custom TV category." },
      { method: "GET", path: `/api/${API_VERSION}/highlights`, description: "Match highlights (visible by default)." },
      { method: "GET", path: `/api/${API_VERSION}/highlights/{id}/streams`, description: "Streams for a highlight." },
      { method: "GET", path: `/health`, description: "Health check; ?deep=1 also tests upstream connectivity." },
    ],
    notes: [
      "All times in upstream data are UTC (since date/time are naive strings). Use ?tz=Asia/Dhaka on events endpoints for Dhaka local fields, or convert ISO-8601 startTime in your Android app.",
      "Event status is computed at request time as upcoming/live/ended using end_date/end_time when present, otherwise a category-based duration estimate (estimatedEndTime).",
      "Events endpoints read the active-only Cloudflare KV snapshot on every request with Cache-Control: no-store; meta.cache.layer='kv' and meta.snapshot={updatedAt,sha,ageMs}. If KV is missing/empty/unreachable they fall back to live upstream and meta.fallback is set.",
      "Event streams come from the snapshot; ?resolve=1 re-resolves sp/embed/resolver streams live and keeps the snapshot's resolved URL if live resolution fails.",
      "Auth: set an API_KEY secret on the Worker to require X-API-Key (currently open if not configured).",
    ],
  };
}

/* -------------------------------------------------------------------------- */
/*  Router                                                                    */
/* -------------------------------------------------------------------------- */

async function route(request, env, ctx) {
  const url = new URL(request.url);
  const method = request.method.toUpperCase();
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const api = `/api/${API_VERSION}`;

  if (path === "/" || path === "/api" || path === "/api/" || path === api) {
    return jsonResponse({ success: true, ...apiIndex(url.origin) }, 200, { "Cache-Control": "public, max-age=300" });
  }
  if (path === "/health" || path === `${api}/health`) {
    return await handleHealth(request, env, ctx, url);
  }

  if (path === `${api}/categories` || path === `${api}/event-categories`) {
    return await handleCategories(ctx, env, request, url);
  }

  if (path === `${api}/events` || path === `${api}/live` || path === "/live") {
    return await handleEvents(request, env, ctx, url, null);
  }
  if (path === `${api}/events/live`) return await handleEvents(request, env, ctx, url, "live");
  if (path === `${api}/events/upcoming`) return await handleEvents(request, env, ctx, url, "upcoming");
  if (path === `${api}/events/active`) return await handleEvents(request, env, ctx, url, "active");

  let m = new RegExp(`^${api}/events/([^/]+)/streams$`).exec(path);
  if (m) return await handleEventStreams(request, env, ctx, url, decodeURIComponent(m[1]));

  m = new RegExp(`^${api}/events/([^/]+)$`).exec(path);
  if (m) return await handleEventDetail(request, env, ctx, url, decodeURIComponent(m[1]));

  if (path === `${api}/sports`) return await handleSports(request, env, ctx, url);
  m = new RegExp(`^${api}/sports/([^/]+)/channels$`).exec(path);
  if (m) return await handleSportsChannels(request, env, ctx, url, decodeURIComponent(m[1]));

  if (path === `${api}/tv/categories`) return await handleTvCategories(request, env, ctx, url);
  m = new RegExp(`^${api}/tv/categories/([^/]+)/channels$`).exec(path);
  if (m) return await handleTvCategoryChannels(request, env, ctx, url, decodeURIComponent(m[1]));

  m = new RegExp(`^${api}/channels/([^/]+)/streams$`).exec(path);
  if (m) return await handleChannelStreams(request, env, ctx, url, decodeURIComponent(m[1]));

  if (path === `${api}/highlights`) return await handleHighlights(request, env, ctx, url);
  m = new RegExp(`^${api}/highlights/([^/]+)/streams$`).exec(path);
  if (m) return await handleHighlightStreams(request, env, ctx, url, decodeURIComponent(m[1]));

  throw new ApiError(404, "NOT_FOUND", `No route for ${method} ${url.pathname}`);
}

export default {
  async fetch(request, env = {}, ctx = {}) {
    const method = request.method.toUpperCase();
    const url = new URL(request.url);
    // Events snapshot endpoints must never be cached, including error/404 responses.
    const isEventsPath = new RegExp(`^/api/${API_VERSION}/events(?:/|$)`).test(url.pathname);
    const eventErrorHeaders = isEventsPath ? { "Cache-Control": "no-store" } : {};

    if (method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type, Accept, Cache-Control, X-API-Key, If-None-Match",
          "Access-Control-Expose-Headers": "ETag",
          "Access-Control-Max-Age": "86400",
        },
      });
    }
    if (!["GET", "HEAD"].includes(method)) {
      return fail(405, "METHOD_NOT_ALLOWED", "Only GET and OPTIONS are supported", undefined, eventErrorHeaders);
    }

    // Provide ctx.waitUntil fallback for local invocations.
    const context = ctx && typeof ctx.waitUntil === "function" ? ctx : { waitUntil: () => {}, passThroughOnException: () => {} };

    try {
      const res = await route(request, env, context);
      if (method === "HEAD") {
        return new Response(null, { status: res.status, headers: res.headers });
      }
      return res;
    } catch (err) {
      if (err instanceof ApiError) {
        return fail(err.status, err.code, err.message, err.details, eventErrorHeaders);
      }
      console.error("Unhandled error", err && err.stack ? err.stack : err);
      return fail(
        500,
        "INTERNAL_ERROR",
        "Unexpected server error",
        env && env.DEBUG ? String((err && err.message) || err) : undefined,
        eventErrorHeaders
      );
    }
  },
};
