# GoGoPlay Android Integration Guide

Connect the **GoGoPlay** Android app to the deployed Cloudflare Worker:

```text
Base URL: https://events.nehal.bond
(also works: https://goplay-events-api.nehaldiu.workers.dev)
```

The Worker already handles the PlayZ encryption/decryption, UTC timestamp conversion, live status
calculation, snapshot serving and stream normalization. GoGoPlay only talks plain HTTPS JSON.
Event endpoints are KV-snapshot driven (`Cache-Control: no-store`); other endpoints use the live
upstream with Worker caching.

---

## 1. Add the client to your app

1. Make sure OkHttp is in your app module `build.gradle.kts` (most Android apps already have it):

   ```kotlin
   dependencies {
       implementation("com.squareup.okhttp3:okhttp:4.12.0")
       // Optional, for playing streams (see §6):
       implementation("androidx.media3:media3-exoplayer:1.5.1")
       implementation("androidx.media3:media3-exoplayer-hls:1.5.1")
       implementation("androidx.media3:media3-exoplayer-dash:1.5.1")
       implementation("androidx.media3:media3-ui:1.5.1")
   }
   ```

2. Copy [`android/GoGoPlayEventsClient.kt`](../android/GoGoPlayEventsClient.kt) into:

   ```text
   app/src/main/java/com/goplay/events/GoGoPlayEventsClient.kt
   ```

   Keep `package com.goplay.events` or change the package declaration to match your module.
   It uses only OkHttp + Android's built-in `org.json` — no Retrofit/Gson/Moshi needed.

3. No manifest changes are required (the base URL is HTTPS; no cleartext permission needed).

> Optional: if you set an `API_KEY` secret on the Worker later, pass it to the client:
> `GoGoPlayEventsClient(apiKey = "your-key")`. It sends `X-API-Key` automatically.

Create one shared instance (e.g. in your `Application` or DI module):

```kotlin
val eventsApi = GoGoPlayEventsClient()
```

---

## 2. Fetching events

All events endpoints support `tz=Asia/Dhaka` (the client's default). Every event contains:

- `startTime` — UTC ISO-8601 (`"2026-12-17T11:30:00.000Z"`) — use this for sorting/formatting
- `startLocal`, `startLocalDate`, `startLocalTime`, `endLocal` — ready Dhaka strings when `tz` is sent
- `status` — `"live"`, `"upcoming"`, `"ended"` (computed by the Worker at request time)
- `isLive`, `isHot`, `category`, `categoryLogo`, `eventName`, `teamA`, `teamB`, `match`, flags, logos
- `streamNames`, `hasStreams`, `streamsEndpoint`

### Events screen (live + upcoming)

```kotlin
eventsApi.getActiveEvents { result ->
    result.onSuccess { events ->
        // events: List<EventItem>, sorted by kickoff time ascending
        // e.g. group by status or startLocalDate in your adapter
        renderEvents(events)
    }.onFailure { error ->
        showError(error.message)
    }
}
```

`getActiveEvents()` calls `/api/v1/events/active?limit=500&tz=Asia/Dhaka` — it returns all visible
`live` + `upcoming` events and hides the stale `visible=true` past events.

### Live strip / "Live Now" section

```kotlin
eventsApi.getLiveEvents { result ->
    result.onSuccess { liveEvents -> renderLive(liveEvents) }
          .onFailure { error -> showError(error.message) }
}
```

### Other helpers

```kotlin
eventsApi.getUpcomingEvents { /* ... */ }
eventsApi.getEvents(status = "upcoming", category = "Football") { /* ... */ }
```

For filtering by date locally, either filter the returned list by `startLocalDate` (Dhaka) /
`startTime` (UTC), or call the API with a date filter:

```text
GET /api/v1/events?status=active&tz=Asia/Dhaka&date=2026-12-17&limit=500
```

### Polling in real time

The API has no push/websocket; poll while the screen is visible. Event endpoints are served from
the GitHub Actions-maintained KV snapshot (updated every 5 minutes, no HTTP/Worker cache), so
30–60s polling is cheap and safe; status transitions are still computed at request time.

```kotlin
class LiveEventsActivity : AppCompatActivity() {
    private val api = GoGoPlayEventsClient()
    private val handler = Handler(Looper.getMainLooper())

    private val pollLive = object : Runnable {
        override fun run() {
            api.getLiveEvents { result ->
                result.onSuccess { events -> renderLive(events) }
                      .onFailure { error -> showError(error.message) }
            }
            handler.postDelayed(this, GoGoPlayEventsClient.LIVE_POLL_INTERVAL_MS) // 30s
        }
    }

    private val pollList = object : Runnable {
        override fun run() {
            api.getActiveEvents { result ->
                result.onSuccess { events -> renderEvents(events) }
                      .onFailure { error -> showError(error.message) }
            }
            handler.postDelayed(this, GoGoPlayEventsClient.LIST_POLL_INTERVAL_MS) // 60s
        }
    }

    override fun onStart() {
        super.onStart()
        handler.post(pollLive)
        handler.post(pollList)
    }

    override fun onStop() {
        handler.removeCallbacks(pollLive)
        handler.removeCallbacks(pollList)
        api.cancelAll()
        super.onStop()
    }
}
```

Notes:

- The Worker recomputes `status` on every request, so an event becomes `live` as soon as its
  `startTime` passes, even between snapshot updates.
- The KV snapshot is refreshed by GitHub Actions every 5 minutes (KV propagation up to ~60s), so
  new upstream events can take a few minutes to appear; polling every 30–60s is ideal.
- Responses carry `meta.snapshot = { updatedAt, sha, ageMs }` (and `warning` if older than 15
  minutes). Values are served stale until the next successful sync; `meta.fallback.active = true`
  means KV was unavailable and the Worker used live upstream.
- Call `cancelAll()` in `onStop()`/`onDestroy()` to avoid leaks.

---

## 3. Event detail + streams

When the user taps an event, fetch its stream list using the event's `streamsEndpoint` path:

```kotlin
eventsApi.getStreams(event.id) { result ->
    result.onSuccess { streams ->
        // StreamItem list, in upstream order
        renderStreamChoices(streams)
    }.onFailure { error -> showError(error.message) }
}
```

The call hits `GET /api/v1/events/{id}/streams`, which returns the streams captured in the KV
snapshot (resolved URLs + headers), with `Cache-Control: no-store`. Add `?resolve=1` to ask the
Worker to re-resolve `sp`/`embed`/`resolver` streams live at request time; if that fails the
snapshot's resolved URL is kept as fallback. The Android client keeps preferring
`resolved.url` when `resolved.ok` is true and otherwise uses top-level `url`. Each `StreamItem` has:

| Field | Use |
|---|---|
| `name` | Display name (e.g. "PlayZ TV Live", "FAST HD", "WILLOW - AQ") |
| `type` | `direct`, `sp`, `embed`, `resolver`, `unavailable`, `unknown` |
| `url` | Playable URL for `direct` streams (for others `null` unless resolved) |
| `headers` | HTTP headers to send with the stream (Referer, User-Agent, Cookie, ...) |
| `drmKid` / `drmKey` | Non-null = ClearKey-encrypted DASH (`.mpd`) |
| `resolverUrl` / `resolverKey` / `resolverMethod` | For `sp` / `embed` streams |
| `playbackUrl` / `playbackHeaders` | String property getters: resolved URL when `resolve=true`, else `url` |
| `isDrmProtected` | `true` when ClearKey KID/KEY is present |

### Choosing a stream

1. Prefer a **non-DRM `direct`** stream (HLS `.m3u8` / plain DASH `.mpd` / `.flv`). Most events have
   at least one.
2. Otherwise prefer an **`sp`** stream (HLS resolved through a JSON endpoint) — resolve it on the
   device (see §4) or server-side (`resolve = true`).
3. Otherwise use a **DRM `direct`** stream with ClearKey support (see §6).
4. `embed` streams are web pages; load `resolverUrl` in a WebView (or try `resolve = true`).

---

## 4. Resolving `sp` streams (recommended: on device)

`sp` streams (`tokenApi.type = "sp"`) resolve via an HTTP `GET` to `resolverUrl`, which returns
JSON such as:

```json
{
  "success": true,
  "source": 7,
  "playback_url": "https%3A%2F%2Fkhala.futvivosk.com%2Fglobal%2Fdisney2%2Findex.m3u8%3Fip%3D...%26token%3D...|referer=https://streamxhd1.com/live1.php?stream=disney2&user-agent=Mozilla/5.0 ..."
}
```

Playback URLs can be **IP-bound** (`?ip=<caller-ip>&token=...`). Resolve on the device so the `ip`
in the URL belongs to the phone's connection. Quick helper:

```kotlin
private val http = OkHttpClient()

fun resolveSpOnDevice(
    stream: StreamItem,
    callback: (Result<Pair<String, Map<String, String>>>) -> Unit,
) {
    val resolverUrl = stream.resolverUrl
    if (resolverUrl.isNullOrBlank()) {
        callback(Result.failure(IOException("No resolverUrl")))
        return
    }
    // Upstream resolver URLs can contain raw spaces (e.g. ?q=WWE Monday Night RAW)
    val request = Request.Builder()
        .url(resolverUrl.replace(" ", "%20"))
        .header("User-Agent", "okhttp/4.12.0")
        .build()
    http.newCall(request).enqueue(object : Callback {
        override fun onFailure(call: Call, e: IOException) = callback(Result.failure(e))

        override fun onResponse(call: Call, response: Response) {
            response.use { res ->
                val result = runCatching {
                    val body = res.body?.string().orEmpty()
                    if (!res.isSuccessful) error("Resolver HTTP ${res.code}")
                    val key = stream.resolverKey ?: "playback_url"
                    val obj = JSONObject(body)
                    if (!obj.optBoolean("success", true)) error("Resolver reported failure")
                    var value = obj.optString(key)
                    if (value.isBlank()) error("Resolver missing '$key'")
                    if (value.startsWith("http%3A", ignoreCase = true)) {
                        value = URLDecoder.decode(value, "UTF-8")
                    }
                    val sep = value.indexOf('|')
                    val url = if (sep >= 0) value.substring(0, sep).trim() else value.trim()
                    val headers = if (sep >= 0) parseHeaderSuffix(value.substring(sep + 1)) else emptyMap()
                    url to headers
                }
                callback(result)
            }
        }
    })
}

fun parseHeaderSuffix(suffix: String): Map<String, String> {
    val headers = linkedMapOf<String, String>()
    val parts = suffix.split(
        Regex("&(?=(?:referer|referrer|user-agent|origin|cookie|host|authorization|x-[a-z0-9-]+)=)", RegexOption.IGNORE_CASE)
    )
    for (part in parts) {
        val i = part.indexOf('=')
        if (i <= 0) continue
        val rawKey = part.substring(0, i).trim()
        val value = part.substring(i + 1).trim()
        val key = when (rawKey.lowercase()) {
            "referer", "referrer" -> "Referer"
            "user-agent" -> "User-Agent"
            "origin" -> "Origin"
            "cookie" -> "Cookie"
            "host" -> "Host"
            "authorization" -> "Authorization"
            else -> rawKey
        }
        if (value.isNotEmpty()) headers[key] = value
    }
    return headers
}
```

Alternatively, ask the Worker to resolve everything server-side:

```kotlin
eventsApi.getStreams(event.id, resolve = true) { result ->
    result.onSuccess { streams ->
        // streams where resolvedOk == true now have playbackUrl (top-level url is filled too)
        val playable = streams.firstOrNull { it.playbackUrl != null && !it.isDrmProtected }
    }
}
```

> Use `resolve = true` for convenience/testing. If an `sp` URL contains `ip=...` and playback fails
> with 403 from the phone, fall back to `resolveSpOnDevice()`.

For `embed` streams: load `stream.resolverUrl` in a WebView (enable JS and DOM storage). Some embed
pages are obfuscated HTML that only works in a browser/WebView; `?resolve=1` can extract simple
ones but is best-effort.

---

## 5. Timezone handling

- Upstream times are UTC. The Worker returns `startTime` / `endTime` / `estimatedEndTime` as UTC
  ISO-8601.
- If you pass `tz=Asia/Dhaka` (the client does by default), each event also has
  `startLocal` (`"2026-12-17 17:30"`), `startLocalDate` (`"2026-12-17"`), `startLocalTime`,
  `endLocal`.
- If you prefer device-local formatting, parse `startTime` and convert:

```kotlin
val start = OffsetDateTime.parse(event.startTime).atZoneSameInstant(ZoneId.systemDefault())
val label = start.format(DateTimeFormatter.ofPattern("dd MMM, hh:mm a"))
```

---

## 6. Playing streams with ExoPlayer / Media3

### Direct / HLS / resolved `sp` stream (no DRM)

```kotlin
fun playStream(context: Context, url: String, headers: Map<String, String>): ExoPlayer {
    val httpFactory = DefaultHttpDataSource.Factory()
        .setDefaultRequestProperties(headers)
        .setAllowCrossProtocolRedirects(true)

    val player = ExoPlayer.Builder(context)
        .setMediaSourceFactory(DefaultMediaSourceFactory(httpFactory))
        .build()

    player.setMediaItem(MediaItem.fromUri(url))
    player.prepare()
    player.play()
    return player
}
```

Call it with:

```kotlin
val url = stream.playbackUrl ?: return
if (stream.isDrmProtected) {
    playClearKeyInWebView(stream)   // see below
} else {
    player = playStream(context, url, stream.playbackHeaders)
}
```

- `.m3u8` → HLS (Media3 HLS module)
- `.mpd` without `drm` → plain DASH
- `.flv` → FLV over HTTP (Media3 supports it; some streams may be large)
- If the server rejects requests, make sure `stream.playbackHeaders` (Referer/User-Agent/Cookie) are
  sent; Media3's `DefaultHttpDataSource.Factory` applies them to manifests and segments.

### ClearKey DASH (streams with `drmKid` + `drmKey`)

ClearKey is a simple `kid:key` pair. The easiest robust path on Android is **Shaka Player in a
WebView** (the same clear-key configuration works for all ClearKey DASH streams):

```kotlin
fun playClearKeyInWebView(webView: WebView, stream: StreamItem) {
    val kid = stream.drmKid ?: return
    val key = stream.drmKey ?: return
    val url = stream.playbackUrl ?: return
    webView.settings.javaScriptEnabled = true
    webView.settings.domStorageEnabled = true
    webView.settings.mediaPlaybackRequiresUserGesture = false

    val headersJs = stream.playbackHeaders.entries.joinToString(",") { (k, v) ->
        """"${k.replace("\\", "\\\\").replace("\"", "\\\"")}": "${v.replace("\\", "\\\\").replace("\"", "\\\"")}""""
    }

    val html = """
        <!DOCTYPE html><html><head><meta charset="utf-8">
        <script src="https://cdn.jsdelivr.net/npm/shaka-player@4.12.6/dist/shaka-player.compiled.js"></script>
        </head><body style="margin:0;background:#000">
        <video id="video" style="width:100%;height:100%" controls autoplay playsinline></video>
        <script>
          const player = new shaka.Player();
          player.attach(document.getElementById('video'));
          player.configure({ drm: { clearKeys: { '$kid': '$key' } } });
          player.getNetworkingEngine().registerRequestFilter((type, request) => {
            const headers = { $headersJs };
            for (const k in headers) request.headers[k] = headers[k];
          });
          player.load('$url').catch(e => console.error(e));
        </script></body></html>
    """.trimIndent()

    webView.loadDataWithBaseURL("https://localhost/", html, "text/html", "UTF-8", null)
}
```

If you prefer native playback, use Media3 with a ClearKey DRM implementation or implement the
ClearKey license response (`{"keys":[{"kty":"oct","kid":"...","k":"..."}],"type":"temporary"}`) via
`LocalMediaDrmCallback`; otherwise simply prefer the non-DRM streams that most events expose.

> `ffplay` / VLC cannot play ClearKey CENC DASH; the Android app should not hand DRM `.mpd` URLs to
> a plain video view.

---

## 7. Sports section (channels)

The sports data is available through the same client:

```kotlin
eventsApi.getSports { result ->
    result.onSuccess { sports ->
        // SportCategory(id, name, logo, type, m3uUrl, channelsEndpoint)
        // type == "custom" -> call getSportChannels(sport.id)
        // type == "m3u"    -> load sport.m3uUrl playlist directly
    }
}
```

For a custom sports category (e.g. **Sports**, 157 visible channels):

```kotlin
eventsApi.getSportChannels(sport.id) { result ->
    result.onSuccess { channels ->
        // ChannelItem(id, name, logo, streamNames, streamsEndpoint)
    }
}

// On channel tap:
eventsApi.getChannelStreams(channel.id) { result ->
    result.onSuccess { streams ->
        // same StreamItem handling as events (§3–§6)
    }
}
```

For `m3u` categories, `sport.m3uUrl` is an external `.m3u` playlist. Parse `#EXTINF` lines on the
client (or use a player/parser library) and play the entries with your normal HLS player.

TV categories work the same way for GoGoPlay's Live TV tab if needed:

- `GET /api/v1/tv/categories` (or `/api/v1/tv/categories?includeHidden=1` for all 172)
- custom items → `GET /api/v1/tv/categories/{id}/channels` → `GET /api/v1/channels/{id}/streams`
- m3u items → load `m3uUrl`

---

## 8. Retrofit (if GoGoPlay already uses Retrofit)

If you prefer Retrofit over the bundled OkHttp client, add:

```kotlin
interface GoGoPlayEventsApi {
    @GET("api/v1/events")
    suspend fun getEvents(
        @Query("status") status: String = "active",
        @Query("tz") tz: String = "Asia/Dhaka",
        @Query("limit") limit: Int = 500,
        @Query("category") category: String? = null,
    ): EventsResponse

    @GET("api/v1/events/{id}/streams")
    suspend fun getStreams(
        @Path("id") id: String,
        @Query("resolve") resolve: Int = 0,
    ): StreamsResponse
}
```

Use `baseUrl("https://goplay-events-api.nehaldiu.workers.dev/")` (trailing slash is required by
Retrofit). Map `data` and the fields shown in §2.2/§2.3 into your DTOs; `meta` can be ignored or
used for `counts`/`cache`.

---

## 9. Checklist for GoGoPlay

- [ ] Copy `GoGoPlayEventsClient.kt` (`package com.goplay.events`).
- [ ] Add `OkHttp` dependency (and Media3 if using native ExoPlayer).
- [ ] Use `GoGoPlayEventsClient()` with default base URL
      `https://goplay-events-api.nehaldiu.workers.dev`.
- [ ] Events screen → `getActiveEvents()` + poll every 60s while visible.
- [ ] Live section → `getLiveEvents()` + poll every 30s while visible.
- [ ] Event tap → `getStreams(event.id)` → prefer non-DRM direct, then `sp` (resolve on device),
      then embed/ClearKey.
- [ ] Stream playback → ExoPlayer with `url` + `headers`; ClearKey → WebView/Shaka.
- [ ] Sports tab → `getSports()` → `getSportChannels(id)` → `getChannelStreams(channelId)`.
- [ ] Handle errors (HTTP 4xx/5xx JSON `error.message`) and stop polling in `onStop()`.

---

## 10. Troubleshooting

| Symptom | Fix |
|---|---|
| `EVENT_NOT_FOUND` (404) | Event ids are regenerated from the upstream event data; refresh the list and use the new `id`. |
| Stream list empty | The event has no `links` file yet (`streamsEndpoint` is `null`); refresh events later. |
| Playback 403/410 | Stream tokens/cookies expire or are IP-bound. Re-fetch `/streams` and resolve `sp` on the device. |
| `sp` resolver returns nothing | Make sure spaces in `resolverUrl` are encoded (`%20`); check `resolverKey` (`playback_url`). |
| `embed` stream black screen | Embed pages are obfuscated HTML; open `resolverUrl` in a WebView with JS enabled rather than server-side extraction. |
| ClearKey stream won't play in ExoPlayer | Use Shaka Player in a WebView or a ClearKey-capable Media3 setup; or pick a non-DRM stream. |
| Wrong time shown | Use `startTime` (UTC ISO) and convert to local, or pass `tz=Asia/Dhaka` and use `startLocal`. |
| 401 UNAUTHORIZED | An `API_KEY` secret is configured on the Worker; pass the same key to `GoGoPlayEventsClient(apiKey = "...")`. |
| 503 on `/health?deep=1` | Upstream `india-bs.shop` is unreachable/changed (or KV snapshot missing and upstream down); check Worker logs and the upstream host. |
