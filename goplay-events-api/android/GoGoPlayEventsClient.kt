package com.goplay.events

import android.os.Handler
import android.os.Looper
import okhttp3.Call
import okhttp3.Callback
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import org.json.JSONArray
import org.json.JSONObject
import java.io.IOException
import java.net.URLEncoder
import java.util.concurrent.TimeUnit

/**
 * GoGoPlay Events API client (OkHttp + org.json, no extra dependencies).
 *
 * Base URL is the deployed Cloudflare Worker. All times are UTC ISO-8601 in `startTime`;
 * add tz=Asia/Dhaka (default here) to also receive `startLocal` / `startLocalDate`.
 *
 * Polling recommendation:
 *   - Live strip / live screen : getLiveEvents() every 30 seconds while visible
 *   - Events list screen       : getActiveEvents() every 60 seconds while visible
 */
class GoGoPlayEventsClient(
    private val baseUrl: String = DEFAULT_BASE_URL,
    private val apiKey: String? = null,
    client: OkHttpClient? = null,
) {
    companion object {
        const val DEFAULT_BASE_URL = "https://goplay-events-api.nehaldiu.workers.dev"
        const val DEFAULT_TZ = "Asia/Dhaka"
        const val LIVE_POLL_INTERVAL_MS = 30_000L
        const val LIST_POLL_INTERVAL_MS = 60_000L
    }

    fun interface ResultCallback<T> {
        fun onResult(result: Result<T>)
    }

    private val http: OkHttpClient = client ?: OkHttpClient.Builder()
        .connectTimeout(15, TimeUnit.SECONDS)
        .readTimeout(30, TimeUnit.SECONDS)
        .callTimeout(45, TimeUnit.SECONDS)
        .build()

    private val main = Handler(Looper.getMainLooper())

    /* ------------------------------- Events ------------------------------- */

    fun getLiveEvents(tz: String = DEFAULT_TZ, callback: ResultCallback<List<EventItem>>) =
        getEvents(status = "live", tz = tz, callback = callback)

    fun getUpcomingEvents(tz: String = DEFAULT_TZ, callback: ResultCallback<List<EventItem>>) =
        getEvents(status = "upcoming", tz = tz, callback = callback)

    /** Live + upcoming, excludes stale ended events (recommended for the Events screen). */
    fun getActiveEvents(tz: String = DEFAULT_TZ, callback: ResultCallback<List<EventItem>>) =
        getEvents(status = "active", tz = tz, callback = callback)

    fun getEvents(
        status: String = "active",
        tz: String = DEFAULT_TZ,
        category: String? = null,
        callback: ResultCallback<List<EventItem>>,
    ) {
        val query = buildString {
            append("status=").append(enc(status))
            append("&limit=500")
            append("&tz=").append(enc(tz))
            if (!category.isNullOrBlank()) append("&category=").append(enc(category))
        }
        enqueueGet("/api/v1/events?$query", ::parseEvents, callback)
    }

    fun getStreams(eventId: String, resolve: Boolean = false, callback: ResultCallback<List<StreamItem>>) {
        val path = "/api/v1/events/${enc(eventId)}/streams" + if (resolve) "?resolve=1" else ""
        enqueueGet(path, ::parseStreams, callback)
    }

    /* ------------------------------- Sports ------------------------------- */

    fun getSports(callback: ResultCallback<List<SportCategory>>) {
        enqueueGet(
            "/api/v1/sports",
            { json ->
                val arr = json.optJSONArray("data") ?: JSONArray()
                List(arr.length()) { SportCategory.fromJson(arr.getJSONObject(it)) }
            },
            callback,
        )
    }

    fun getSportChannels(sportId: String, callback: ResultCallback<List<ChannelItem>>) {
        enqueueGet(
            "/api/v1/sports/${enc(sportId)}/channels",
            { json ->
                val arr = json.optJSONArray("data") ?: JSONArray()
                List(arr.length()) { ChannelItem.fromJson(arr.getJSONObject(it)) }
            },
            callback,
        )
    }

    fun getChannelStreams(channelId: String, resolve: Boolean = false, callback: ResultCallback<List<StreamItem>>) {
        val path = "/api/v1/channels/${enc(channelId)}/streams" + if (resolve) "?resolve=1" else ""
        enqueueGet(path, ::parseStreams, callback)
    }

    /** Cancel all in-flight calls (e.g. when the screen is destroyed). */
    fun cancelAll() {
        http.dispatcher.cancelAll()
    }

    /* ------------------------------ Internals ----------------------------- */

    private fun <T> enqueueGet(path: String, parser: (JSONObject) -> T, callback: ResultCallback<T>) {
        val builder = Request.Builder()
            .url(baseUrl.trimEnd('/') + path)
            .header("Accept", "application/json")
            .header("User-Agent", "GoGoPlay-Android")
        if (!apiKey.isNullOrBlank()) builder.header("X-API-Key", apiKey)
        http.newCall(builder.build()).enqueue(object : Callback {
            override fun onFailure(call: Call, e: IOException) {
                main.post { callback.onResult(Result.failure(e)) }
            }

            override fun onResponse(call: Call, response: Response) {
                response.use { res ->
                    val body = res.body?.string().orEmpty()
                    val result = runCatching {
                        if (!res.isSuccessful) {
                            val msg = runCatching {
                                JSONObject(body).optJSONObject("error")?.optString("message")
                            }.getOrNull()
                            throw IOException("HTTP ${res.code}: ${msg ?: body.take(200)}")
                        }
                        val json = JSONObject(body)
                        if (!json.optBoolean("success", false)) {
                            throw IOException(json.optJSONObject("error")?.optString("message") ?: "API error")
                        }
                        parser(json)
                    }
                    main.post { callback.onResult(result) }
                }
            }
        })
    }

    private fun parseEvents(json: JSONObject): List<EventItem> {
        val arr = json.optJSONArray("data") ?: JSONArray()
        return List(arr.length()) { EventItem.fromJson(arr.getJSONObject(it)) }
    }

    private fun parseStreams(json: JSONObject): List<StreamItem> {
        val arr = json.optJSONArray("data") ?: JSONArray()
        return List(arr.length()) { StreamItem.fromJson(arr.getJSONObject(it)) }
    }

    private fun enc(value: String): String = URLEncoder.encode(value, "UTF-8").replace("+", "%20")
}

/* -------------------------------------------------------------------------- */
/*  Models                                                                    */
/* -------------------------------------------------------------------------- */

data class EventItem(
    val id: String,
    val category: String,
    val categoryLogo: String?,
    val eventName: String,
    val teamA: String,
    val teamB: String,
    val match: String,
    val teamAFlag: String?,
    val teamBFlag: String?,
    val eventLogo: String?,
    val startTime: String,
    val endTime: String?,
    val estimatedEndTime: String?,
    val status: String,       // "live" | "upcoming" | "ended" | "unknown"
    val isLive: Boolean,
    val isHot: Boolean,
    val priority: Int,
    val strokeColor: String?,
    val streamNames: List<String>,
    val hasStreams: Boolean,
    val streamsEndpoint: String?,
    val startLocal: String?,
    val startLocalDate: String?,
    val endLocal: String?,
) {
    companion object {
        fun fromJson(o: JSONObject): EventItem = EventItem(
            id = o.str("id"),
            category = o.str("category"),
            categoryLogo = o.strOrNull("categoryLogo"),
            eventName = o.str("eventName"),
            teamA = o.str("teamA"),
            teamB = o.str("teamB"),
            match = o.str("match"),
            teamAFlag = o.strOrNull("teamAFlag"),
            teamBFlag = o.strOrNull("teamBFlag"),
            eventLogo = o.strOrNull("eventLogo"),
            startTime = o.str("startTime"),
            endTime = o.strOrNull("endTime"),
            estimatedEndTime = o.strOrNull("estimatedEndTime"),
            status = o.str("status"),
            isLive = o.optBoolean("isLive", false),
            isHot = o.optBoolean("isHot", false),
            priority = o.optInt("priority", -1),
            strokeColor = o.strOrNull("strokeColor"),
            streamNames = o.optJSONArray("streamNames")?.let { arr ->
                List(arr.length()) { arr.optString(it) }.filter { it.isNotBlank() }
            } ?: emptyList(),
            hasStreams = o.optBoolean("hasStreams", false),
            streamsEndpoint = o.strOrNull("streamsEndpoint"),
            startLocal = o.strOrNull("startLocal"),
            startLocalDate = o.strOrNull("startLocalDate"),
            endLocal = o.strOrNull("endLocal"),
        )
    }
}

data class StreamItem(
    val index: Int,
    val name: String,
    val type: String,          // "direct" | "sp" | "embed" | "resolver" | "unavailable" | "unknown"
    val scheme: Int?,
    val url: String?,
    val headers: Map<String, String>,
    val drmKid: String?,
    val drmKey: String?,
    val resolverUrl: String?,
    val resolverKey: String?,
    val resolverMethod: String?,
    val resolvedOk: Boolean?,
    val resolvedUrl: String?,
    val resolvedHeaders: Map<String, String>,
    val resolvedError: String?,
    val hasVpnDetection: Boolean,
    val customUa: Boolean,
) {
    /** ClearKey DASH: pass drmKid/drmKey to Shaka Player or a ClearKey-capable player. */
    val isDrmProtected: Boolean get() = !drmKid.isNullOrBlank() && !drmKey.isNullOrBlank()

    /** URL ready for playback (resolved URL when resolve=true was used, otherwise direct URL). */
    val playbackUrl: String? get() = resolvedUrl?.takeIf { resolvedOk == true } ?: url

    val playbackHeaders: Map<String, String>
        get() = if (resolvedOk == true && resolvedHeaders.isNotEmpty()) resolvedHeaders else headers

    companion object {
        fun fromJson(o: JSONObject): StreamItem {
            val drm = o.optJSONObject("drm")
            val flags = o.optJSONObject("flags")
            val resolved = o.optJSONObject("resolved")
            return StreamItem(
                index = o.optInt("index", 0),
                name = o.str("name"),
                type = o.str("type"),
                scheme = if (o.isNull("scheme")) null else o.optInt("scheme"),
                url = o.strOrNull("url"),
                headers = o.optJSONObject("headers").toHeaderMap(),
                drmKid = drm?.strOrNull("kid"),
                drmKey = drm?.strOrNull("key"),
                resolverUrl = o.strOrNull("resolverUrl"),
                resolverKey = o.strOrNull("resolverKey"),
                resolverMethod = o.strOrNull("resolverMethod"),
                resolvedOk = resolved?.optBoolean("ok"),
                resolvedUrl = resolved?.strOrNull("url"),
                resolvedHeaders = resolved?.optJSONObject("headers").toHeaderMap(),
                resolvedError = resolved?.strOrNull("error"),
                hasVpnDetection = flags?.optBoolean("hasVpnDetection", false) ?: false,
                customUa = flags?.optBoolean("customUa", false) ?: false,
            )
        }
    }
}

data class SportCategory(
    val id: String,
    val name: String,
    val logo: String?,
    val type: String,          // "custom" | "m3u"
    val m3uUrl: String?,
    val channelsEndpoint: String?,
) {
    companion object {
        fun fromJson(o: JSONObject): SportCategory = SportCategory(
            id = o.str("id"),
            name = o.str("name"),
            logo = o.strOrNull("logo"),
            type = o.str("type"),
            m3uUrl = o.strOrNull("m3uUrl"),
            channelsEndpoint = o.strOrNull("channelsEndpoint"),
        )
    }
}

data class ChannelItem(
    val id: String,
    val name: String,
    val logo: String?,
    val streamNames: List<String>,
    val streamsEndpoint: String?,
) {
    companion object {
        fun fromJson(o: JSONObject): ChannelItem = ChannelItem(
            id = o.str("id"),
            name = o.str("name"),
            logo = o.strOrNull("logo"),
            streamNames = o.optJSONArray("streamNames")?.let { arr ->
                List(arr.length()) { arr.optString(it) }.filter { it.isNotBlank() }
            } ?: emptyList(),
            streamsEndpoint = o.strOrNull("streamsEndpoint"),
        )
    }
}

/* ------------------------------ JSON helpers ------------------------------ */

private fun JSONObject.str(key: String): String = if (isNull(key)) "" else optString(key)

private fun JSONObject.strOrNull(key: String): String? =
    if (isNull(key)) null else optString(key).takeIf { it.isNotEmpty() }

private fun JSONObject?.toHeaderMap(): Map<String, String> {
    if (this == null) return emptyMap()
    val out = LinkedHashMap<String, String>()
    val it = keys()
    while (it.hasNext()) {
        val k = it.next()
        out[k] = optString(k)
    }
    return out
}
