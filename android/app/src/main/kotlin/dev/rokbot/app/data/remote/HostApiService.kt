package dev.rokbot.app.data.remote

import android.content.Context
import android.util.Base64
import dev.rokbot.app.BuildConfig
import dev.rokbot.app.CoilImageAuthPolicy
import dev.rokbot.app.PublicUrlValidator
import dev.rokbot.app.RokBotApp
import dev.rokbot.app.data.model.*
import dev.rokbot.nativeapp.HostApiClient
import dev.rokbot.nativeapp.Storage
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.awaitClose
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.sync.withPermit
import kotlinx.coroutines.withContext
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.*
import okhttp3.Call
import okhttp3.EventListener
import okhttp3.Headers
import okhttp3.MediaType
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody
import okhttp3.RequestBody.Companion.toRequestBody
import okio.BufferedSink
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.io.InputStream
import java.net.InetAddress
import java.net.URI
import java.net.URLEncoder
import java.nio.charset.Charset
import java.nio.charset.StandardCharsets
import java.util.Locale
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicReference

data class StreamRequestSpec(
    val url: String,
    val headers: Map<String, String> = emptyMap(),
    val fallbackUrl: String? = null
)

class HostHttpException(
    val statusCode: Int,
    override val message: String
) : IOException("HTTP $statusCode: $message") {
    val isPermanentClientError: Boolean
        get() = statusCode in setOf(400, 403, 404, 413)
    val isUnauthorized: Boolean
        get() = statusCode == 401
}

internal fun decodeSendPromptResponseLenient(
    raw: String,
    defaultAccepted: Boolean = true
): SendPromptResponse {
    if (raw.isBlank()) return SendPromptResponse(accepted = defaultAccepted)
    val root = runCatching { HostEventDecoder.json.parseToJsonElement(raw) }.getOrNull()
    val obj = root as? JsonObject ?: return SendPromptResponse(accepted = defaultAccepted)
    val accepted = (obj["accepted"] as? JsonPrimitive)?.let { primitive ->
        primitive.booleanOrNull ?: when (primitive.contentOrNull?.trim()?.lowercase()) {
            "0", "false", "no", "" -> false
            else -> true
        }
    } ?: defaultAccepted
    val nonce = (obj["nonce"] as? JsonPrimitive)?.contentOrNull?.takeIf { it.isNotBlank() }
    val messageId = (obj["messageId"] as? JsonPrimitive)?.contentOrNull?.takeIf { it.isNotBlank() }
    val entries = (obj["entries"] as? JsonArray)?.mapIndexedNotNull { index, element ->
        runCatching { HostEventDecoder.decodeTranscriptEntryLenient(element, index) }
            .onFailure { err -> android.util.Log.w("HostApiService", "skip malformed admitted entry[$index]: ${err.message}") }
            .getOrNull()
    }.orEmpty()
    return SendPromptResponse(
        accepted = accepted,
        nonce = nonce,
        messageId = messageId,
        entries = entries
    )
}

internal fun isHttpGatewayUrl(url: String?): Boolean {
    val clean = url?.trim()?.takeIf { it.isNotEmpty() } ?: return false
    return clean.startsWith("http://", ignoreCase = true) ||
        clean.startsWith("https://", ignoreCase = true)
}

internal fun buildAuthenticatedStreamHeaders(
    targetUrl: String,
    token: String?,
    allowedOrigins: Collection<String>,
    isKnownTailcatLoopback: (String) -> Boolean = { false }
): Map<String, String> {
    val cleanToken = token?.takeIf { it.isNotBlank() } ?: return emptyMap()
    return if (CoilImageAuthPolicy.isAllowedAuthUrl(targetUrl, allowedOrigins, isKnownTailcatLoopback)) {
        mapOf("Authorization" to "Bearer $cleanToken")
    } else {
        emptyMap()
    }
}

internal fun buildUpdateMemoryItemPayload(
    category: String? = null,
    status: String? = null,
    title: String? = null,
    content: String? = null,
    pinned: Boolean? = null
): JsonObject = buildJsonObject {
    if (!category.isNullOrBlank()) put("category", category)
    if (!status.isNullOrBlank()) put("status", status)
    if (title != null) put("title", title)
    if (content != null) put("content", content)
    if (pinned != null) put("pinned", pinned)
}

internal fun buildUpdateAgentMemoryPolicyPayload(
    learnEnabled: Boolean? = null,
    sharedMemoryAccess: String? = null,
    externalProviderEnabled: Boolean? = null
): JsonObject = buildJsonObject {
    if (learnEnabled != null) put("learnEnabled", learnEnabled)
    if (!sharedMemoryAccess.isNullOrBlank()) put("sharedMemoryAccess", sharedMemoryAccess)
    if (externalProviderEnabled != null) put("externalProviderEnabled", externalProviderEnabled)
}

internal fun buildUpdateVaultSecretPayload(
    name: String? = null,
    value: String? = null,
    scope: String? = null,
    agentId: String? = null,
    envVarName: String? = null,
    clearEnvVarName: Boolean = false,
    description: String? = null
): JsonObject = buildJsonObject {
    if (name != null) put("name", name)
    if (!value.isNullOrEmpty()) put("value", value)
    if (scope != null) {
        put("scope", scope)
        if (scope == "global") put("agentId", JsonNull)
    }
    if (scope != "global" && agentId != null) put("agentId", agentId)
    if (clearEnvVarName || (envVarName != null && envVarName.isBlank())) {
        put("envVarName", JsonNull)
    } else if (envVarName != null) {
        put("envVarName", envVarName.trim())
    }
    if (description != null) put("description", description)
}

internal fun buildResolveApprovalRpc(
    agentId: String,
    entryId: String,
    approvalType: String,
    decision: String,
    requestId: String? = null,
    extraPayload: JsonObject? = null
): Pair<String, JsonObject> {
    val effectiveRequestId = requestId?.takeIf { it.isNotBlank() }
        ?: extraPayload?.get("requestId")?.str?.takeIf { it.isNotBlank() }
        ?: entryId
    val method = when (approvalType) {
        "credential-request" -> "resolveCredentialRequest"
        "local-tool-permission" -> "resolveLocalToolPermission"
        "connector-grant" -> "resolveConnectorGrant"
        "virtual-card-approval" -> "resolveVirtualCardApproval"
        "x-money-challenge" -> "resolveXMoneyChallenge"
        else -> "resolveAutoReviewApproval"
    }
    val mappedDecision = when (method) {
        "resolveAutoReviewApproval" -> when (decision) {
            "allow-once" -> "allow"
            else -> decision
        }
        "resolveLocalToolPermission",
        "resolveConnectorGrant",
        "resolveVirtualCardApproval" -> when (decision) {
            "allow" -> "allow-once"
            else -> decision
        }
        else -> decision
    }
    val legacyResolution = when (method) {
        "resolveAutoReviewApproval" -> when (decision) {
            "deny", "denied" -> "denied"
            "always" -> "always"
            else -> "approved"
        }
        "resolveLocalToolPermission" -> when (decision) {
            "allow", "allow-once" -> "allow-once"
            "deny", "denied" -> "deny"
            "always" -> "always"
            "never" -> "never"
            else -> "allow-once"
        }
        "resolveConnectorGrant" -> when (decision) {
            "deny", "denied", "skipped" -> "skipped"
            "always", "always_this_bot" -> "always_this_bot"
            "always_all_team_bots" -> "always_all_team_bots"
            else -> "allowed"
        }
        "resolveVirtualCardApproval" -> when (decision) {
            "deny", "denied" -> "denied"
            "failed" -> "failed"
            "expired" -> "expired"
            else -> "approved"
        }
        "resolveCredentialRequest" -> when (decision) {
            "deny", "denied" -> "denied"
            else -> "approved"
        }
        else -> if (decision == "deny" || decision == "denied") "denied" else "approved"
    }
    val payload = buildJsonObject {
        put("agentId", agentId)
        put("entryId", entryId)
        put("requestId", effectiveRequestId)
        put("decision", mappedDecision)
        put("resolution", legacyResolution)
        extraPayload?.forEach { (k, v) ->
            if (k != "agentId" && k != "entryId" && k != "requestId" && k != "decision" && k != "resolution") {
                put(k, v)
            }
        }
    }
    return method to payload
}

internal fun synthesizeModelSummaryFromLegacy(
    rawResp: JsonObject,
    json: Json = Json { ignoreUnknownKeys = true; isLenient = true; coerceInputValues = true }
): ModelSummaryResponse {
    val cfg = rawResp["config"] as? JsonObject ?: rawResp
    val providersArr = cfg["providers"] as? JsonArray ?: JsonArray(emptyList())
    val profilesArr = cfg["profiles"] as? JsonArray ?: JsonArray(emptyList())
    val providerById = mutableMapOf<String, JsonObject>()
    providersArr.forEach { elem ->
        val obj = elem as? JsonObject ?: return@forEach
        val pid = obj["id"]?.str?.takeIf { it.isNotBlank() } ?: return@forEach
        providerById[pid] = obj
    }
    val summaryProfiles = profilesArr.mapNotNull { elem ->
        val p = elem as? JsonObject ?: return@mapNotNull null
        val id = p["id"]?.str?.takeIf { it.isNotBlank() } ?: return@mapNotNull null
        val providerId = p["providerId"]?.str.orEmpty()
        val model = p["model"]?.str.orEmpty()
        val name = p["name"]?.str?.takeIf { it.isNotBlank() } ?: model.ifBlank { id }
        val prov = providerById[providerId]
        val efforts = (p["efforts"] as? JsonArray)
            ?.mapNotNull { (it as? JsonPrimitive)?.content?.takeIf { s -> s.isNotBlank() } }
            ?: emptyList()
        ModelSummaryProfile(
            id = id,
            name = name,
            providerId = providerId,
            providerName = prov?.get("name")?.str?.takeIf { it.isNotBlank() } ?: providerId,
            model = model,
            authType = prov?.get("authType")?.str?.takeIf { it.isNotBlank() } ?: "api-key",
            accountLabel = prov?.get("accountLabel")?.str,
            oauthStatus = prov?.get("oauthStatus")?.str,
            oauthExpiresAtMs = prov?.get("oauthExpiresAtMs")?.longVal,
            efforts = efforts,
            contextWindowTokens = p["contextWindowTokens"]?.intVal,
            summaryThresholdTokens = p["summaryThresholdTokens"]?.intVal
        )
    }
    val defaultRoute = (cfg["defaultRoute"] as? JsonObject)?.let {
        runCatching { json.decodeFromJsonElement<RouteInfo>(it) }.getOrNull()
    }
    val botRoutes = mutableMapOf<String, RouteInfo>()
    (cfg["botRoutes"] as? JsonObject)?.forEach { (agentId, routeElem) ->
        val routeObj = routeElem as? JsonObject ?: return@forEach
        runCatching { json.decodeFromJsonElement<RouteInfo>(routeObj) }.getOrNull()?.let {
            botRoutes[agentId] = it
        }
    }
    val voiceCallRoute = ((cfg["scenarioRoutes"] as? JsonObject)?.get("voiceCall") as? JsonObject)?.let {
        runCatching { json.decodeFromJsonElement<RouteInfo>(it) }.getOrNull()
    }
    val botVoiceRoutes = mutableMapOf<String, RouteInfo>()
    (cfg["botVoiceRoutes"] as? JsonObject)?.forEach { (agentId, routeElem) ->
        val routeObj = routeElem as? JsonObject ?: return@forEach
        runCatching { json.decodeFromJsonElement<RouteInfo>(routeObj) }.getOrNull()?.let {
            botVoiceRoutes[agentId] = it
        }
    }
    val revision = (rawResp["reload"] as? JsonObject)?.get("revision")?.str ?: "0"
    val canConfigure = rawResp["canConfigureModel"]?.boolVal ?: false
    val okFlag = rawResp["ok"]?.boolVal ?: true
    return ModelSummaryResponse(
        ok = okFlag,
        revision = revision,
        defaultRoute = defaultRoute,
        botRoutes = botRoutes,
        voiceCallRoute = voiceCallRoute,
        botVoiceRoutes = botVoiceRoutes,
        profiles = summaryProfiles,
        canEditDefaultRoute = canConfigure
    )
}

private fun coerceLegacyEffort(
    profileId: String,
    requestedEffort: String?,
    profiles: JsonArray
): String {
    val valid = profiles
        .firstOrNull { (it as? JsonObject)?.get("id")?.str == profileId }
        ?.let { (it as? JsonObject)?.get("efforts") as? JsonArray }
        ?.mapNotNull { (it as? JsonPrimitive)?.content?.takeIf { s -> s.isNotBlank() } }
        ?.toSet()
        .orEmpty()
    val candidate = requestedEffort?.trim().orEmpty()
    return if (candidate.isNotEmpty() && (candidate == "default" || valid.isEmpty() || candidate in valid)) {
        candidate
    } else {
        "default"
    }
}

class HostApiService(
    private val context: Context,
    val okHttpClient: OkHttpClient,
    private val gatewayUrlProvider: (() -> String?)? = null,
    private val tokenProvider: (() -> String?)? = null,
    private val transferGatewayUrlsProvider: (() -> Pair<String?, String?>)? = null
) {
    private val json = HostEventDecoder.json
    private val jsonMediaType = "application/json; charset=utf-8".toMediaType()
    private val completionCallLock = Any()
    @Volatile
    private var activeCompletionCall: Call? = null
    private val typingSuggestionsCallLock = Any()
    @Volatile
    private var activeTypingSuggestionsCall: Call? = null
    private val gatewayLock = Mutex()
    private val recoveryMutex = Mutex()
    private val foregroundEvictLock = Any()
    private val activeInteractiveCalls = ConcurrentHashMap.newKeySet<Call>()
    private val activeTranscriptCalls = ConcurrentHashMap.newKeySet<Call>()
    private val fastTranscriptClient: OkHttpClient = okHttpClient.newBuilder()
        .connectTimeout(5, TimeUnit.SECONDS)
        .readTimeout(8, TimeUnit.SECONDS)
        .build()
    private val fastRetryClient: OkHttpClient = okHttpClient.newBuilder()
        .connectTimeout(6, TimeUnit.SECONDS)
        .readTimeout(12, TimeUnit.SECONDS)
        .build()
    private val timeoutClients = ConcurrentHashMap<Long, OkHttpClient>()

    internal fun clientForTimeout(timeoutSeconds: Long): OkHttpClient {
        if (timeoutSeconds == 30L) return okHttpClient
        timeoutClients[timeoutSeconds]?.let { return it }
        val built = okHttpClient.newBuilder()
            .readTimeout(timeoutSeconds, TimeUnit.SECONDS)
            .build()
        return if (timeoutClients.size < 16) {
            timeoutClients.putIfAbsent(timeoutSeconds, built) ?: built
        } else {
            built
        }
    }
    @Volatile
    private var cachedResolvedGateway: String? = null
    @Volatile
    private var cachedResolvedAtMs: Long = 0L
    private val _liveGatewayUrl = MutableStateFlow<String?>(null)
    val liveGatewayUrl: StateFlow<String?> = _liveGatewayUrl.asStateFlow()
    @Volatile
    private var lastForegroundEvictAtMs: Long = 0L
    @Volatile
    private var lastRecoveryAtMs: Long = 0L

    suspend fun resolveGatewayUrl(forceRefresh: Boolean = false): String? = withContext(Dispatchers.IO) {
        gatewayUrlProvider?.let {
            val provided = it()?.trimEnd('/')?.takeIf { u -> u.isNotBlank() }
            if (isHttpGatewayUrl(provided)) {
                _liveGatewayUrl.value = provided
            }
            return@withContext provided
        }
        if (!Storage.isPaired(context)) {
            _liveGatewayUrl.value = null
            return@withContext null
        }
        val now = System.currentTimeMillis()
        if (!forceRefresh && cachedResolvedGateway != null && now - cachedResolvedAtMs < 15_000L) {
            return@withContext cachedResolvedGateway
        }
        gatewayLock.withLock {
            val freshNow = System.currentTimeMillis()
            if (!forceRefresh && cachedResolvedGateway != null && freshNow - cachedResolvedAtMs < 15_000L) {
                return@withLock cachedResolvedGateway
            }
            val resolved = runCatching { dev.rokbot.nativeapp.GatewayEndpointRouter.resolveGatewayBaseUrl(context) }.getOrNull()
                ?.trimEnd('/')
                ?.takeIf { isHttpGatewayUrl(it) }
                ?: Storage.getDirectFallbackUrl(context).trimEnd('/').takeIf { isHttpGatewayUrl(it) }
                ?: Storage.getGatewayUrl(context)?.trimEnd('/')?.takeIf { isHttpGatewayUrl(it) }
            if (resolved != null) {
                cachedResolvedGateway = resolved
                cachedResolvedAtMs = System.currentTimeMillis()
                _liveGatewayUrl.value = resolved
            } else {
                cachedResolvedGateway = null
                cachedResolvedAtMs = 0L
            }
            resolved
        }
    }

    fun invalidateGatewayCache() {
        cachedResolvedGateway = null
        cachedResolvedAtMs = 0L
        directTransferReachableUntilByBase.clear()
    }

    fun clearLiveGatewayUrl() {
        invalidateGatewayCache()
        _liveGatewayUrl.value = null
    }

    fun cancelInFlightInteractiveCalls() {
        val snapshot = activeInteractiveCalls.toList()
        activeInteractiveCalls.clear()
        activeTranscriptCalls.clear()
        for (call in snapshot) {
            runCatching { call.cancel() }
        }
    }

    /**
     * Cancels only in-flight transcript RPCs (used by refreshActiveChat) so sibling
     * Home/status requests in performForegroundResumeRefresh are never aborted.
     */
    fun cancelInFlightTranscriptCalls() {
        val snapshot = activeTranscriptCalls.toList()
        for (call in snapshot) {
            activeTranscriptCalls.remove(call)
            activeInteractiveCalls.remove(call)
            runCatching { call.cancel() }
        }
    }

    fun onAppForeground() {
        ensureForegroundConnectionsEvicted()
    }

    fun ensureForegroundConnectionsEvicted() {
        synchronized(foregroundEvictLock) {
            val now = System.currentTimeMillis()
            if (now - lastForegroundEvictAtMs in 0L until 1_000L) {
                return
            }
            lastForegroundEvictAtMs = now
            invalidateGatewayCache()
            runCatching { okHttpClient.connectionPool.evictAll() }
            runCatching { RokBotApp.evictImageConnections() }
        }
    }

    suspend fun prepareTransportForForegroundResume(
        longBackground: Boolean,
        forceProbe: Boolean = longBackground,
        cancelInFlight: Boolean = false
    ): String? = withContext(Dispatchers.IO) {
        recoveryMutex.withLock {
            if (cancelInFlight) {
                cancelInFlightInteractiveCalls()
            }
            var routeChangedOrRestarted = false
            if (gatewayUrlProvider == null &&
                dev.rokbot.nativeapp.TailcatManager.shouldUseTailcatRoute(
                    Storage.isTailcatEnabled(context),
                    Storage.isPreferTailcat(context),
                    Storage.getDirectFallbackUrl(context)
                ) &&
                (longBackground || forceProbe)
            ) {
                runCatching {
                    val tm = dev.rokbot.nativeapp.TailcatManager.get()
                    tm.resetRecoveryBackoff()
                    if (!tm.isFallbackActive()) {
                        val res = tm.ensureReadyForForeground(context, longBackground)
                        if (!res.reachable && Storage.getDirectFallbackUrl(context).isNotBlank()) {
                            tm.markFallbackActive(20_000L)
                            routeChangedOrRestarted = true
                        } else if (res.restarted || res.portChanged) {
                            routeChangedOrRestarted = true
                        }
                    }
                }
            }
            if (routeChangedOrRestarted || !isHttpGatewayUrl(cachedResolvedGateway)) {
                invalidateGatewayCache()
                runCatching { okHttpClient.connectionPool.evictAll() }
                runCatching { RokBotApp.evictImageConnections() }
            }
            val resolved = resolveGatewayUrl(forceRefresh = routeChangedOrRestarted)?.trimEnd('/')
            lastRecoveryAtMs = System.currentTimeMillis()
            resolved
        }
    }

    private suspend fun recoverTransportAndRefreshGateway(failedBase: String? = null): String? = recoveryMutex.withLock {
        val now = System.currentTimeMillis()
        if (failedBase == null && now - lastRecoveryAtMs in 0L until 1_500L && !cachedResolvedGateway.isNullOrBlank()) {
            return@withLock cachedResolvedGateway?.trimEnd('/')
        }
        invalidateGatewayCache()
        runCatching { okHttpClient.connectionPool.evictAll() }
        val resolved = if (gatewayUrlProvider == null) {
            runCatching {
                dev.rokbot.nativeapp.GatewayEndpointRouter.recoverAfterTransportFailure(context, failedBase)
            }.getOrNull()?.trimEnd('/')?.takeIf { isHttpGatewayUrl(it) }
                ?: resolveGatewayUrl(forceRefresh = true)?.trimEnd('/')
        } else {
            resolveGatewayUrl(forceRefresh = true)?.trimEnd('/')
        }
        if (resolved != null) {
            cachedResolvedGateway = resolved
            cachedResolvedAtMs = System.currentTimeMillis()
            _liveGatewayUrl.value = resolved
        }
        lastRecoveryAtMs = System.currentTimeMillis()
        resolved
    }

    fun currentGatewayUrl(): String? =
        gatewayUrlProvider?.invoke()?.trimEnd('/')?.takeIf { it.isNotBlank() }
            ?: cachedResolvedGateway
            ?: Storage.getGatewayUrl(context)?.trimEnd('/')?.takeIf { it.isNotBlank() }

    // ---- Health & Connection ----

    suspend fun getHealthWithRoute(gatewayUrl: String? = null): Pair<HealthResponse, String?> = withContext(Dispatchers.IO) {
        var resolvedBase = (gatewayUrl ?: resolveGatewayUrl())?.trimEnd('/') ?: throw HostHttpException(0, "Not paired")
        for (attempt in 0..1) {
            val client = if (attempt == 0) fastTranscriptClient else fastRetryClient
            val req = Request.Builder().url("$resolvedBase/health").get().build()
            val call = client.newCall(req)
            activeInteractiveCalls.add(call)
            val completionHandle = currentCoroutineContext()[Job]?.invokeOnCompletion { cause ->
                if (cause != null) runCatching { call.cancel() }
            }
            try {
                return@withContext call.execute().use { resp ->
                    val route = resp.header("X-RokBot-Route")
                    val bodyStr = resp.body?.string().orEmpty()
                    if (!resp.isSuccessful) throw HostHttpException(resp.code, parseErrorMessage(resp.code, bodyStr))
                    json.decodeFromString<HealthResponse>(bodyStr) to route
                }
            } catch (e: IOException) {
                if (call.isCanceled()) throw e
                if (e is HostHttpException || gatewayUrl != null || attempt > 0) {
                    if (e !is HostHttpException && gatewayUrl == null) {
                        runCatching { dev.rokbot.nativeapp.TailcatManager.get().onRequestFailure(context) }
                    }
                    throw e
                }
                resolvedBase = recoverTransportAndRefreshGateway(resolvedBase) ?: throw e
            } finally {
                completionHandle?.dispose()
                activeInteractiveCalls.remove(call)
            }
        }
        throw HostHttpException(0, "Health check failed")
    }

    suspend fun getConnectStatus(): ConnectStatusResponse = getJson("/connect/status", fastInteractive = true)
    suspend fun getLocalStatus(): LocalStatusResponse = getJson("/local/status")

    suspend fun getWidgetDeck(
        timeZone: String = java.util.TimeZone.getDefault().id,
        context: String = "default",
        limit: Int = 6
    ): dev.rokbot.app.widget.WidgetDeckSnapshot? = runCatching {
        val qTz = encodeSegment(timeZone)
        val qCtx = encodeSegment(context)
        val clamped = limit.coerceIn(1, 12)
        getJson<dev.rokbot.app.widget.WidgetDeckSnapshot>("/local/widget/deck?tz=$qTz&ctx=$qCtx&limit=$clamped")
    }.getOrNull()
    suspend fun getHostStatus(): HostStatusResponse = rpc("getHostStatus", JsonObject(emptyMap()))
    suspend fun getHostSettings(): HostSettings = rpc("getHostSettings", JsonObject(emptyMap()), fastInteractive = true)

    suspend fun setHostSettings(patch: JsonObject): HostSettings {
        val raw = rpcRaw("setHostSettings", patch)
        val obj = runCatching { json.parseToJsonElement(raw) as? JsonObject }.getOrNull()
        val hasKnownSettingsKey = obj != null && obj.keys.any {
            it == "notifications" ||
                it == "autoReviewInstructions" ||
                it == "localToolPermission" ||
                it == "localToolPermissionByMachineId" ||
                it == "highRiskCommandApprovalEnabled" ||
                it == "pinnedAgentIds" ||
                it == "sidebarSections" ||
                it == "userTimeZone" ||
                it == "mainAgentId"
        }
        return if (hasKnownSettingsKey) {
            json.decodeFromJsonElement<HostSettings>(obj!!)
        } else {
            getHostSettings()
        }
    }

    // ---- Agents & Groups ----

    suspend fun listAgents(): List<AgentSummary> = withContext(Dispatchers.IO) {
        val raw = rpcRaw("listAgents", JsonObject(emptyMap()), fastInteractive = true)
        val elem = json.parseToJsonElement(raw)
        val arr = when {
            elem is JsonArray -> elem
            elem is JsonObject && elem["agents"] is JsonArray -> elem["agents"]!!.jsonArray
            elem is JsonObject && elem["items"] is JsonArray -> elem["items"]!!.jsonArray
            else -> null
        }
        if (arr != null) {
            arr.mapNotNull { item -> HostEventDecoder.decodeAgentSummaryLenient(item) }
        } else {
            val wrapped = runCatching { json.decodeFromJsonElement<AgentsEnvelope>(elem).agents }.getOrNull()
            wrapped ?: emptyList()
        }
    }

    suspend fun getAgent(id: String): AgentSummary = withContext(Dispatchers.IO) {
        val raw = rpcRaw("getAgent", buildJsonObject { put("id", id) })
        val elem = json.parseToJsonElement(raw)
        HostEventDecoder.decodeAgentSummaryLenient(elem)
            ?: throw HostHttpException(502, "Invalid agent response for $id")
    }

    suspend fun getSessionProjection(agentId: String): SessionProjection? = withContext(Dispatchers.IO) {
        runCatching {
            val raw = rpcRaw("getSessionProjection", buildJsonObject { put("agentId", agentId) })
            val elem = json.parseToJsonElement(raw)
            val env = runCatching { json.decodeFromJsonElement<SessionProjectionEnvelope>(elem) }.getOrNull()
            if (env?.projection != null) return@runCatching env.projection
            val obj = elem as? JsonObject ?: return@runCatching null
            val projElem = obj["projection"] ?: obj
            runCatching { json.decodeFromJsonElement<SessionProjection>(projElem) }.getOrNull()
        }.getOrNull()
    }

    suspend fun resolvePlanMode(agentId: String, decision: String, feedback: String = ""): Boolean =
        withContext(Dispatchers.IO) {
            runCatching {
                rpcRaw(
                    "resolvePlanMode",
                    buildJsonObject {
                        put("agentId", agentId)
                        put("decision", decision)
                        if (feedback.isNotBlank()) put("feedback", feedback)
                    }
                )
                true
            }.getOrDefault(false)
        }

    suspend fun controlAgentGoal(agentId: String, action: String): Boolean =
        withContext(Dispatchers.IO) {
            runCatching {
                rpcRaw(
                    "controlAgentGoal",
                    buildJsonObject {
                        put("agentId", agentId)
                        put("action", action)
                    }
                )
                true
            }.getOrDefault(false)
        }

    suspend fun createAgent(
        name: String,
        title: String? = null,
        description: String? = null,
        avatarShape: String? = null,
        avatarColor: String? = null,
        avatarStyle: String? = null,
        instructions: String? = null
    ): CreateAgentResponse = rpc(
        "createAgent",
        buildJsonObject {
            put("name", name)
            put("title", title?.trim().orEmpty())
            put("description", description?.trim().orEmpty())
            if (!avatarShape.isNullOrBlank()) put("avatarShape", avatarShape)
            if (!avatarColor.isNullOrBlank()) put("avatarColor", avatarColor)
            if (!avatarStyle.isNullOrBlank()) put("avatarStyle", avatarStyle)
            if (!instructions.isNullOrBlank()) put("instructions", instructions)
        }
    )

    suspend fun createAgentFromTemplate(
        templateId: String,
        name: String? = null,
        title: String? = null,
        description: String? = null,
        instructions: String? = null,
        avatarShape: String? = null,
        avatarColor: String? = null,
        avatarStyle: String? = null
    ): CreateAgentResponse = rpc(
        "createAgentFromTemplate",
        buildJsonObject {
            put("templateId", templateId)
            if (!name.isNullOrBlank()) put("name", name)
            if (!title.isNullOrBlank()) put("title", title)
            if (!description.isNullOrBlank()) put("description", description)
            if (!instructions.isNullOrBlank()) put("instructions", instructions)
            if (!avatarShape.isNullOrBlank()) put("avatarShape", avatarShape)
            if (!avatarColor.isNullOrBlank()) put("avatarColor", avatarColor)
            if (!avatarStyle.isNullOrBlank()) put("avatarStyle", avatarStyle)
        }
    )

    suspend fun createGroup(
        name: String?,
        memberAgentIds: List<String>,
        description: String? = null
    ): CreateAgentResponse = rpc(
        "createGroup",
        buildJsonObject {
            if (!name.isNullOrBlank()) put("name", name)
            if (!description.isNullOrBlank()) put("description", description)
            putJsonArray("memberAgentIds") { memberAgentIds.forEach { add(it) } }
        }
    )

    suspend fun duplicateAgent(id: String): AgentSummary {
        val raw = rpcRaw("duplicateAgent", buildJsonObject { put("id", id) })
        val obj = json.parseToJsonElement(raw).jsonObject
        val agentElem = obj["agent"] ?: obj
        return json.decodeFromJsonElement(agentElem)
    }

    suspend fun updateAgent(
        id: String,
        name: String? = null,
        title: String? = null,
        description: String? = null,
        avatarStyle: String? = null,
        avatarShape: String? = null,
        avatarColor: String? = null
    ): AgentSummary {
        return rpc(
            "updateAgent",
            buildJsonObject {
                put("id", id)
                putJsonObject("profile") {
                    if (name != null) put("name", name)
                    if (title != null) put("title", title)
                    if (description != null) put("description", description)
                    if (avatarStyle != null) put("avatarStyle", avatarStyle)
                    if (avatarShape != null) put("avatarShape", avatarShape)
                    if (avatarColor != null) put("avatarColor", avatarColor)
                }
            }
        )
    }

    suspend fun patchAgentAppearance(
        id: String,
        avatarStyle: String? = null,
        avatarShape: String? = null,
        avatarColor: String? = null
    ): AgentSummary? {
        val patchBody = buildJsonObject {
            if (avatarStyle != null) put("avatarStyle", avatarStyle)
            if (avatarShape != null) put("avatarShape", avatarShape)
            if (avatarColor != null) put("avatarColor", avatarColor)
        }
        return runCatching {
            val raw = requestRaw("PATCH", "/local/agents/${encodeSegment(id)}", patchBody.toString(), 15L)
            val elem = json.parseToJsonElement(raw)
            val target = (elem as? JsonObject)?.get("agent") ?: elem
            json.decodeFromJsonElement<AgentSummary>(target)
        }.getOrElse {
            runCatching {
                updateAgent(
                    id = id,
                    avatarStyle = avatarStyle,
                    avatarShape = avatarShape,
                    avatarColor = avatarColor
                )
            }.getOrNull()
        }
    }

    suspend fun setAgentAvatarBytes(id: String, pngBase64: String): AgentSummary {
        return rpc("setAgentAvatarBytes", buildJsonObject {
            put("id", id)
            put("pngBase64", pngBase64)
        })
    }

    suspend fun deleteAgents(ids: List<String>): DeleteAgentsResponse {
        val raw = rpcRaw(
            "deleteAgents",
            buildJsonObject {
                putJsonArray("ids") { ids.forEach { add(it) } }
            },
            timeoutSeconds = 60L
        )
        val trimmed = raw.trim()
        if (trimmed.isEmpty() || trimmed == "null") return DeleteAgentsResponse()
        return runCatching { json.decodeFromString<DeleteAgentsResponse>(trimmed) }
            .getOrDefault(DeleteAgentsResponse())
    }

    suspend fun setGroupMembers(id: String, memberAgentIds: List<String>): AgentWrapperResponse {
        return rpc("setGroupMembers", buildJsonObject {
            put("id", id)
            putJsonArray("memberAgentIds") { memberAgentIds.forEach { add(it) } }
        })
    }

    suspend fun markAgentRead(id: String) {
        rpcUnit("markAgentRead", buildJsonObject { put("id", id) })
    }

    suspend fun setAgentUnread(id: String, unread: Boolean) {
        rpcUnit("setAgentUnread", buildJsonObject {
            put("id", id)
            put("isUnread", unread)
            put("unread", unread)
        })
    }

    suspend fun setAgentHiddenFromSidebar(id: String, hidden: Boolean) {
        rpcUnit("setAgentHiddenFromSidebar", buildJsonObject {
            put("id", id)
            put("isHidden", hidden)
            put("hidden", hidden)
        })
    }

    suspend fun setAgentNotifyOnUpdates(id: String, enabled: Boolean) {
        rpcUnit("setAgentNotifyOnUpdates", buildJsonObject {
            put("id", id)
            put("isEnabled", enabled)
            put("enabled", enabled)
        })
    }

    suspend fun markAgentViewed(id: String) {
        rpcUnit("markAgentViewed", buildJsonObject { put("id", id) })
    }

    suspend fun markAllAgentsRead() {
        try {
            postJsonRaw("/local/agents/read-all", JsonObject(emptyMap()))
        } catch (e: HostHttpException) {
            if (e.statusCode == 404 || e.statusCode == 501) {
                rpcUnit("markAllAgentsRead", JsonObject(emptyMap()))
            } else {
                throw e
            }
        }
    }

    suspend fun searchAgents(
        query: String,
        limit: Int = 30,
        continuation: String? = null
    ): SearchAgentsResponse {
        return rpc<SearchAgentsResponse>("searchAgents", buildJsonObject {
            put("query", query)
            put("limit", limit)
            if (!continuation.isNullOrBlank()) {
                put("continuation", continuation)
                put("cursor", continuation)
            }
        }).normalized()
    }

    suspend fun searchMessages(
        query: String,
        agentId: String? = null,
        limit: Int = 30,
        continuation: String? = null,
        includeBots: Boolean = true
    ): SearchAgentsResponse {
        val payload = buildJsonObject {
            put("query", query)
            put("limit", limit)
            put("includeBots", includeBots)
            if (!agentId.isNullOrBlank()) put("agentId", agentId)
            if (!continuation.isNullOrBlank()) {
                put("continuation", continuation)
                put("cursor", continuation)
            }
        }
        return try {
            rpc<SearchAgentsResponse>("searchMessages", payload).normalized()
        } catch (e: HostHttpException) {
            val msg = e.message.orEmpty()
            val isMissingMethod = e.statusCode in setOf(404, 405, 501) ||
                msg.contains("unknown gateway method", ignoreCase = true) ||
                msg.contains("unknown-method", ignoreCase = true)
            if (isMissingMethod) {
                rpc<SearchAgentsResponse>("searchAgents", payload).normalized()
            } else {
                throw e
            }
        }
    }

    suspend fun searchMedia(
        query: String? = null,
        agentId: String? = null,
        limit: Int = 40,
        continuation: String? = null
    ): SearchMediaResponse {
        return try {
            rpc<SearchMediaResponse>("searchMedia", buildJsonObject {
                if (!query.isNullOrBlank()) put("query", query)
                if (!agentId.isNullOrBlank()) put("agentId", agentId)
                put("limit", limit)
                if (!continuation.isNullOrBlank()) {
                    put("continuation", continuation)
                    put("cursor", continuation)
                }
            }).normalized()
        } catch (e: HostHttpException) {
            val msg = e.message.orEmpty()
            val isMissingMethod = e.statusCode in setOf(404, 405, 501) ||
                msg.contains("unknown gateway method", ignoreCase = true) ||
                msg.contains("unknown-method", ignoreCase = true)
            if (isMissingMethod) {
                SearchMediaResponse()
            } else {
                throw e
            }
        }
    }

    suspend fun searchConversation(
        agentId: String,
        query: String,
        limit: Int = 50,
        beforeSeq: Long? = null
    ): SearchConversationResponse {
        return rpc<SearchConversationResponse>("searchConversation", buildJsonObject {
            put("agentId", agentId)
            put("query", query)
            put("limit", limit)
            if (beforeSeq != null) put("beforeSeq", beforeSeq)
        }).normalized()
    }

    // ---- Transcript ----

    suspend fun openAgentWindowed(id: String, beforeSeq: Long? = null, limit: Int = 80): TranscriptWindowResponse {
        val raw = rpcRaw("openAgentWindowed", buildJsonObject {
            put("id", id)
            if (beforeSeq != null) put("beforeSeq", beforeSeq)
            put("limit", limit)
        }, timeoutSeconds = 10L, fastInteractive = true, isTranscriptCall = true)
        return HostEventDecoder.decodeTranscriptWindowLenient(raw)
    }

    suspend fun getAgentTranscriptWindow(id: String, beforeSeq: Long? = null, limit: Int = 80): TranscriptWindowResponse {
        val raw = rpcRaw("getAgentTranscriptWindow", buildJsonObject {
            put("id", id)
            if (beforeSeq != null) put("beforeSeq", beforeSeq)
            put("limit", limit)
        }, timeoutSeconds = 10L, fastInteractive = true, isTranscriptCall = true)
        return HostEventDecoder.decodeTranscriptWindowLenient(raw)
    }

    suspend fun getAgentTranscriptTail(id: String, beforeSeq: Long? = null, limit: Int = 80): TranscriptWindowResponse {
        val raw = rpcRaw("getAgentTranscriptTail", buildJsonObject {
            put("id", id)
            if (beforeSeq != null) put("beforeSeq", beforeSeq)
            put("limit", limit)
        }, timeoutSeconds = 10L, fastInteractive = true, isTranscriptCall = true)
        return HostEventDecoder.decodeTranscriptWindowLenient(raw)
    }

    suspend fun getAgentTranscript(id: String): TranscriptWindowResponse {
        val raw = rpcRaw("getAgentTranscript", buildJsonObject {
            put("id", id)
        })
        return HostEventDecoder.decodeTranscriptWindowLenient(raw)
    }

    // ---- Sending & Run Control ----

    suspend fun sendPrompt(
        agentId: String,
        clientNonce: String,
        prompt: String,
        attachmentPaths: List<String> = emptyList(),
        attachmentNames: List<String> = emptyList(),
        replyTo: String? = null
    ): SendPromptResponse {
        val raw = rpcRaw("sendPrompt", buildJsonObject {
            put("agentId", agentId)
            put("clientNonce", clientNonce)
            put("prompt", prompt)
            if (attachmentPaths.isNotEmpty()) {
                putJsonArray("attachmentPaths") { attachmentPaths.forEach { add(it) } }
            }
            if (attachmentNames.isNotEmpty()) {
                putJsonArray("attachmentNames") { attachmentNames.forEach { add(it) } }
            }
            if (!replyTo.isNullOrBlank()) {
                put("replyTo", replyTo)
            }
            put("directAddressedAcceptance", true)
        })
        return decodeSendPromptResponseLenient(raw, defaultAccepted = true)
    }

    suspend fun promptAcceptanceStatus(agentId: String?, clientNonce: String): SendPromptResponse? {
        return try {
            val raw = rpcRaw("promptAcceptanceStatus", buildJsonObject {
                if (!agentId.isNullOrBlank()) put("agentId", agentId)
                put("clientNonce", clientNonce)
            })
            decodeSendPromptResponseLenient(raw, defaultAccepted = false)
        } catch (e: HostHttpException) {
            if (e.statusCode == 404) null else throw e
        }
    }

    suspend fun interruptAgentRun(id: String) {
        rpcUnit("interruptAgentRun", buildJsonObject { put("id", id) })
    }

    suspend fun startFreshConversation(id: String) {
        rpcUnit("startFreshConversation", buildJsonObject { put("id", id) })
    }

    suspend fun editMessage(
        agentId: String,
        entryId: String,
        content: String,
        rerun: Boolean = true
    ): EditMessageResponse {
        val payload = buildJsonObject {
            put("agentId", agentId)
            put("entryId", entryId)
            put("content", content)
            put("rerun", rerun)
        }
        return try {
            rpc("editMessage", payload)
        } catch (e: HostHttpException) {
            if (e.statusCode == 404 || e.statusCode == 501) {
                postJson("/local/messages/edit", payload)
            } else {
                throw e
            }
        }
    }

    suspend fun regenerateMessage(
        agentId: String,
        entryId: String? = null
    ): RegenerateMessageResponse {
        val payload = buildJsonObject {
            put("agentId", agentId)
            if (!entryId.isNullOrBlank()) put("entryId", entryId)
        }
        return try {
            rpc("regenerateMessage", payload)
        } catch (e: HostHttpException) {
            if (e.statusCode == 404 || e.statusCode == 501) {
                postJson("/local/messages/regenerate", payload)
            } else {
                throw e
            }
        }
    }

    suspend fun branchConversation(
        agentId: String,
        toEntryId: String,
        name: String? = null
    ): BranchConversationResponse {
        val payload = buildJsonObject {
            put("id", agentId)
            put("agentId", agentId)
            put("toEntryId", toEntryId)
            if (!name.isNullOrBlank()) put("name", name)
        }
        return try {
            rpc("branchConversation", payload)
        } catch (e: HostHttpException) {
            if (e.statusCode == 404 || e.statusCode == 501) {
                postJson("/local/conversations/branch", payload)
            } else {
                throw e
            }
        }
    }

    suspend fun rollBackConversation(agentId: String, toEntryId: String) {
        rpcUnit("rollBackConversation", buildJsonObject {
            put("id", agentId)
            put("toEntryId", toEntryId)
        })
    }

    suspend fun getLinkPreview(url: String, cacheOnly: Boolean = false): LinkPreviewResponse {
        val hostRes = runCatching {
            postJson<LinkPreviewResponse>(
                "/local/link-preview",
                buildJsonObject {
                    put("url", url)
                    if (cacheOnly) put("cacheOnly", true)
                },
                timeoutSeconds = 8L
            )
        }.getOrNull()
        val hostPreview = hostRes?.preview?.takeIf {
            it.title.isNotBlank() || it.description.isNotBlank() || !it.imageDataUrl.isNullOrBlank()
        }
        if (hostPreview != null) {
            return hostRes
        }
        if (cacheOnly) {
            return hostRes ?: LinkPreviewResponse(ok = true, cached = false, preview = null)
        }
        // Fallback: fetch OG metadata directly on client (essential for old Host without /local/link-preview)
        return fetchLinkPreviewDirect(url)
    }

    internal fun buildDirectLinkPreviewClient(
        baseClient: OkHttpClient = okHttpClient,
        dnsLookup: (String) -> Array<InetAddress> = { InetAddress.getAllByName(it) }
    ): OkHttpClient {
        val boundedBase = baseClient.newBuilder()
            .followRedirects(false)
            .followSslRedirects(false)
            .connectTimeout(6, TimeUnit.SECONDS)
            .readTimeout(8, TimeUnit.SECONDS)
            .dns(
                object : okhttp3.Dns {
                    override fun lookup(hostname: String): List<InetAddress> {
                        return PublicUrlValidator.resolveAndValidatePublicHost(hostname, dnsLookup)
                            ?: throw java.net.UnknownHostException("Blocked non-public link preview host: $hostname")
                    }
                }
            )
            .build()
        return CoilImageAuthPolicy.buildOriginScopedClient(
            baseClient = boundedBase,
            allowedOrigins = emptyList(),
            blockHttpsDowngradeRedirect = true
        )
    }

    internal suspend fun fetchLinkPreviewDirect(rawUrl: String): LinkPreviewResponse = withContext(Dispatchers.IO) {
        val preview = runCatching {
            val browserUa = "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Mobile Safari/537.36 RokBot-LinkPreview/1.0"
            val directClient = buildDirectLinkPreviewClient()

            fun readLimited(body: okhttp3.ResponseBody, maxBytes: Int): ByteArray? {
                val contentLen = body.contentLength()
                if (contentLen > maxBytes) return null
                val out = java.io.ByteArrayOutputStream()
                val buf = ByteArray(8192)
                var total = 0
                body.byteStream().use { input ->
                    while (true) {
                        val n = input.read(buf)
                        if (n < 0) break
                        total += n
                        if (total > maxBytes) return null
                        out.write(buf, 0, n)
                    }
                }
                return out.toByteArray()
            }

            fun fetchWithRedirects(startUrl: String, accept: String, maxBytes: Int, referer: String? = null): Triple<URI, String, ByteArray>? {
                var current = runCatching { URI(startUrl) }.getOrNull() ?: return null
                for (hop in 0..5) {
                    val currentStr = current.toString()
                    if (!PublicUrlValidator.isSafePublicHttpUrlLexical(currentStr)) return null
                    val reqB = Request.Builder()
                        .url(currentStr)
                        .header("User-Agent", browserUa)
                        .header("Accept", accept)
                        .header("Accept-Language", "zh-CN,zh;q=0.9,en;q=0.8")
                        .get()
                    if (!referer.isNullOrBlank()) reqB.header("Referer", referer)
                    directClient.newCall(reqB.build()).execute().use { resp ->
                        if (resp.code in setOf(301, 302, 303, 307, 308)) {
                            val loc = resp.header("Location") ?: return null
                            val nextUri = runCatching { current.resolve(loc) }.getOrNull() ?: return null
                            val nextStr = nextUri.toString()
                            if (PublicUrlValidator.isHttpsDowngradeRedirect(currentStr, nextStr)) return null
                            if (!PublicUrlValidator.isSafePublicHttpUrlLexical(nextStr)) return null
                            current = nextUri
                            return@use
                        }
                        if (!resp.isSuccessful) return null
                        val body = resp.body ?: return null
                        val ct = resp.header("Content-Type").orEmpty()
                        val bytes = readLimited(body, maxBytes) ?: return null
                        return Triple(current, ct, bytes)
                    }
                }
                return null
            }

            val htmlHit = fetchWithRedirects(
                rawUrl.trim(),
                "text/html,application/xhtml+xml;q=0.9,*/*;q=0.1",
                512 * 1024
            ) ?: return@runCatching null
            val (finalUri, contentType, bytes) = htmlHit
            val mime = contentType.substringBefore(';').trim().lowercase()
            if (mime.isNotEmpty() && !mime.contains("html") && !mime.contains("xhtml")) return@runCatching null

            val headerCharset = Regex("""charset\s*=\s*["']?([a-zA-Z0-9_-]+)""", RegexOption.IGNORE_CASE)
                .find(contentType)?.groupValues?.getOrNull(1)?.lowercase()
            val latinSniff = String(bytes, 0, minOf(bytes.size, 2048), Charsets.ISO_8859_1)
            val metaCharset = Regex("""<meta[^>]+charset\s*=\s*["']?([a-zA-Z0-9_-]+)""", RegexOption.IGNORE_CASE)
                .find(latinSniff)?.groupValues?.getOrNull(1)?.lowercase()
            val charsetName = when (headerCharset ?: metaCharset ?: "utf-8") {
                "gbk", "gb2312", "gb18030" -> "GB18030"
                else -> headerCharset ?: metaCharset ?: "UTF-8"
            }
            val html = String(bytes, runCatching { Charset.forName(charsetName) }.getOrDefault(Charsets.UTF_8))

            fun decodeEntities(s: String): String = s
                .replace("&amp;", "&")
                .replace("&lt;", "<")
                .replace("&gt;", ">")
                .replace("&quot;", "\"")
                .replace("&#39;", "'")
                .replace("&apos;", "'")
                .replace("&nbsp;", " ")
                .replace(Regex("""&#x([0-9a-fA-F]+);""")) { m ->
                    m.groupValues[1].toIntOrNull(16)?.let { runCatching { String(Character.toChars(it)) }.getOrNull() } ?: m.value
                }
                .replace(Regex("""&#(\d+);""")) { m ->
                    m.groupValues[1].toIntOrNull()?.let { runCatching { String(Character.toChars(it)) }.getOrNull() } ?: m.value
                }

            fun attrOf(tag: String, name: String): String? =
                Regex("""\b$name\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))""", RegexOption.IGNORE_CASE)
                    .find(tag)?.let { m -> m.groupValues[1].ifEmpty { m.groupValues[2].ifEmpty { m.groupValues[3] } } }

            val metaMap = LinkedHashMap<String, String>()
            for (m in Regex("""<meta\b[^>]*>""", RegexOption.IGNORE_CASE).findAll(html)) {
                val tag = m.value
                val key = (attrOf(tag, "property") ?: attrOf(tag, "name"))?.trim()?.lowercase() ?: continue
                val content = attrOf(tag, "content")?.let { decodeEntities(it).trim() } ?: continue
                if (content.isNotEmpty() && key !in metaMap) metaMap[key] = content
            }
            var canonicalRaw: String? = null
            for (m in Regex("""<link\b[^>]*>""", RegexOption.IGNORE_CASE).findAll(html)) {
                val tag = m.value
                val relTokens = attrOf(tag, "rel")?.lowercase()?.split(Regex("""\s+""")).orEmpty()
                val href = attrOf(tag, "href")?.let { decodeEntities(it).trim() }?.takeIf { it.isNotEmpty() } ?: continue
                if ("canonical" in relTokens && canonicalRaw == null) canonicalRaw = href
            }
            val titleTag = Regex("""<title\b[^>]*>([\s\S]*?)</title>""", RegexOption.IGNORE_CASE)
                .find(html)?.groupValues?.getOrNull(1)?.let { decodeEntities(it) }.orEmpty()
            val title = (metaMap["og:title"] ?: metaMap["twitter:title"] ?: titleTag)
                .replace(Regex("""\s+"""), " ").trim().take(512)
            val gateTitles = setOf("验证", "安全验证", "环境异常", "人机验证", "行为验证", "请完成验证", "just a moment...", "attention required!", "verify you are human")
            val lowerPath = finalUri.path.orEmpty().lowercase()
            if (title.isBlank() || title.lowercase() in gateTitles || lowerPath.contains("captcha") || lowerPath.contains("wappoc_appmsg")) {
                return@runCatching null
            }
            val desc = (metaMap["og:description"] ?: metaMap["description"] ?: metaMap["twitter:description"].orEmpty())
                .replace(Regex("""\s+"""), " ").trim().take(2048)
            val siteName = (metaMap["og:site_name"] ?: metaMap["application-name"] ?: finalUri.host.orEmpty())
                .replace(Regex("""\s+"""), " ").trim().take(256)
            fun resolveRel(raw: String?): String? = raw?.let {
                runCatching { finalUri.resolve(it).toString() }.getOrNull()?.takeIf { u ->
                    u.startsWith("http://", true) || u.startsWith("https://", true)
                }
            }
            val canonicalUrl = resolveRel(canonicalRaw) ?: finalUri.toString()
            val imageUrl = resolveRel(metaMap["og:image:secure_url"] ?: metaMap["og:image"] ?: metaMap["og:image:url"] ?: metaMap["twitter:image"] ?: metaMap["twitter:image:src"])
            val faviconCandidates = buildList {
                addAll(dev.rokbot.app.ui.chat.FaviconDecoder.extractHeadIconCandidates(html, finalUri.toString()))
                add("${finalUri.scheme}://${finalUri.authority}/favicon.ico")
            }.distinct()

            fun fetchDataUrl(assetUrl: String?, maxBytes: Int): String? {
                if (assetUrl.isNullOrBlank()) return null
                val hit = fetchWithRedirects(
                    assetUrl,
                    "image/png,image/jpeg,image/webp,image/gif,image/avif,image/x-icon,image/*;q=0.8",
                    maxBytes,
                    referer = finalUri.toString()
                ) ?: return null
                val imgMime = hit.second.substringBefore(';').trim().lowercase()
                if (imgMime.isEmpty() || imgMime == "image/svg+xml" || !imgMime.startsWith("image/")) return null
                val normMime = if (imgMime == "image/jpg") "image/jpeg" else imgMime
                return "data:$normMime;base64,${Base64.encodeToString(hit.third, Base64.NO_WRAP)}"
            }

            val imgData = fetchDataUrl(imageUrl, 1536 * 1024)
            val favData = faviconCandidates.take(4).firstNotNullOfOrNull { fetchDataUrl(it, 128 * 1024) }
            LinkPreviewData(
                url = rawUrl.trim(),
                canonicalUrl = canonicalUrl,
                title = title,
                description = desc,
                siteName = siteName,
                hostname = finalUri.host.orEmpty(),
                imageDataUrl = imgData,
                faviconDataUrl = favData,
                fetchedAt = System.currentTimeMillis()
            )
        }.getOrNull()
        LinkPreviewResponse(ok = true, cached = false, preview = preview)
    }

    /**
     * Toggles (or explicitly adds/removes) the current user's [emoji] reaction on a transcript entry.
     * Host persists `reactions` on the entry and broadcasts SSE `transcript` `updated`.
     */
    suspend fun reactToMessage(
        agentId: String,
        entryId: String,
        emoji: String,
        action: String = "toggle"
    ): ReactToMessageResponse {
        val raw = rpcRaw("reactToMessage", buildJsonObject {
            put("agentId", agentId)
            put("entryId", entryId)
            put("emoji", emoji)
            put("action", action)
        })
        if (raw.isBlank() || raw.trim() == "null") {
            throw HostHttpException(501, "reactToMessage not supported by this Host")
        }
        return json.decodeFromString(raw)
    }

    suspend fun voteFeedback(agentId: String, entryId: String, vote: String?) {
        rpcUnit("voteFeedback", buildJsonObject {
            put("agentId", agentId)
            put("entryId", entryId)
            if (vote.isNullOrBlank() || vote == "null") put("vote", JsonNull) else put("vote", vote)
        })
    }

    // ---- Cards: Approvals, Widgets, Forms, Secrets ----

    suspend fun resolveApproval(
        agentId: String,
        entryId: String,
        approvalType: String,
        decision: String,
        extraPayload: JsonObject? = null,
        requestId: String? = null
    ) {
        if (approvalType == "credential-request") {
            val secretVal = extraPayload?.get("value")?.str
            if (!secretVal.isNullOrBlank()) {
                submitSecret(agentId, entryId, secretVal)
                return
            }
        }
        val (method, payload) = buildResolveApprovalRpc(
            agentId = agentId,
            entryId = entryId,
            approvalType = approvalType,
            decision = decision,
            requestId = requestId,
            extraPayload = extraPayload
        )
        rpcUnit(method, payload)
    }

    suspend fun respondToWidget(agentId: String, entryId: String, value: JsonElement) {
        rpcUnit("respondToWidget", buildJsonObject {
            put("agentId", agentId)
            put("entryId", entryId)
            put("value", value)
        })
    }

    suspend fun dismissWidget(agentId: String, entryId: String) {
        rpcUnit("dismissWidget", buildJsonObject {
            put("agentId", agentId)
            put("entryId", entryId)
        })
    }

    suspend fun submitUserForm(agentId: String, entryId: String, values: JsonObject) {
        rpcUnit("submitUserForm", buildJsonObject {
            put("agentId", agentId)
            put("entryId", entryId)
            put("values", values)
        })
    }

    suspend fun dismissUserForm(agentId: String, entryId: String) {
        rpcUnit("dismissUserForm", buildJsonObject {
            put("agentId", agentId)
            put("entryId", entryId)
        })
    }

    suspend fun submitSecret(agentId: String, entryId: String, value: String) {
        rpcUnit("submitSecret", buildJsonObject {
            put("agentId", agentId)
            put("entryId", entryId)
            put("value", value)
        })
    }

    // ---- Attachments ----

    private val binaryUploadSupportByBase = ConcurrentHashMap<String, Boolean>()
    private val idempotentUploadSupportByBase = ConcurrentHashMap<String, Boolean>()
    private val octetStreamMediaType = "application/octet-stream".toMediaType()

    internal fun normalizeUploadBaseKey(baseUrl: String): String =
        baseUrl.trim().trimEnd('/').lowercase(Locale.US)

    internal fun isIdempotentUploadHeaderEnabled(headers: Headers): Boolean {
        val values = headers.values("X-RokBot-Upload-Idempotent")
        return values.any { raw ->
            raw.split(',').any { token ->
                val v = token.trim().lowercase(Locale.US)
                v == "1" || v == "true"
            }
        }
    }

    private fun isRetryableProxyUploadStatus(code: Int): Boolean =
        code == 408 || code == 429 || code == 502 || code == 503 || code == 504

    /**
     * Resolves `(primaryBase, fallbackBase)` for bulk file transfers.
     * When Tailcat is active over a rate-limited DERP relay (not P2P direct) and a direct HTTP(S)
     * fallback URL is configured and healthy, prefers direct HTTP(S) for bulk transfers and keeps
     * the Tailcat loopback URL as fallback.
     */
    internal suspend fun resolveTransferGatewayUrls(): Pair<String?, String?> {
        transferGatewayUrlsProvider?.let { return it() }
        val activeBase = resolveGatewayUrl()?.trimEnd('/')
        if (gatewayUrlProvider != null) {
            return activeBase to null
        }
        val direct = Storage.getDirectFallbackUrl(context).trim().trimEnd('/').takeIf { isHttpGatewayUrl(it) }
        if (activeBase != null && direct != null && !activeBase.equals(direct, ignoreCase = true)) {
            val host = runCatching { URI.create(activeBase).host }.getOrNull().orEmpty()
            if (dev.rokbot.nativeapp.GatewayEndpointRouter.isLoopbackHost(host)) {
                val tm = dev.rokbot.nativeapp.TailcatManager.get()
                val path = runCatching { tm.getTransportPath(context) }.getOrDefault("unknown")
                if (!"direct".equals(path, ignoreCase = true) && !tm.isDirectFallbackUnhealthy()) {
                    return direct to activeBase
                }
            }
        }
        return activeBase to null
    }

    @Volatile
    internal var uploadReadTimeoutMsOverride: Long? = null

    internal fun createUploadClient(
        hasFallback: Boolean,
        sentByCall: ConcurrentHashMap<Call, AtomicBoolean>
    ): OkHttpClient {
        val effectiveReadTimeoutMs = uploadReadTimeoutMsOverride ?: UPLOAD_CHUNK_READ_TIMEOUT_MS
        return okHttpClient.newBuilder()
            .connectTimeout(if (hasFallback) 4 else 15, TimeUnit.SECONDS)
            .readTimeout(effectiveReadTimeoutMs, TimeUnit.MILLISECONDS)
            .writeTimeout(UPLOAD_CHUNK_WRITE_TIMEOUT_MS, TimeUnit.MILLISECONDS)
            .eventListenerFactory {
                object : EventListener() {
                    override fun requestHeadersStart(call: Call) {
                        sentByCall[call]?.set(true)
                    }
                }
            }
            .build()
    }

    private fun oneShotBody(
        bytes: ByteArray,
        mediaType: MediaType,
        onBytesWritten: ((Int) -> Unit)? = null
    ): RequestBody = object : RequestBody() {
        override fun contentType(): MediaType = mediaType
        override fun contentLength(): Long = bytes.size.toLong()
        override fun isOneShot(): Boolean = true
        override fun writeTo(sink: BufferedSink) {
            if (onBytesWritten == null || bytes.isEmpty()) {
                sink.write(bytes)
                return
            }
            val step = 16 * 1024
            var pos = 0
            while (pos < bytes.size) {
                val len = minOf(step, bytes.size - pos)
                sink.write(bytes, pos, len)
                pos += len
                onBytesWritten(len)
            }
        }
    }

    private suspend fun uploadChunkWithFallback(
        base: String,
        token: String,
        agentId: String,
        uploadId: String,
        sanitizedName: String,
        offset: Long,
        totalSize: Long,
        slice: ByteArray,
        client: OkHttpClient,
        sentByCall: ConcurrentHashMap<Call, AtomicBoolean>,
        sentFlag: AtomicBoolean,
        onWriteProgress: ((Float) -> Unit)? = null
    ): UploadChunkResponse {
        val cleanBase = base.trimEnd('/')
        val cacheKey = normalizeUploadBaseKey(cleanBase)
        if (binaryUploadSupportByBase[cacheKey] != false) {
            val q = buildString {
                append("agentId=").append(encodeSegment(agentId))
                append("&uploadId=").append(encodeSegment(uploadId))
                append("&filename=").append(encodeSegment(sanitizedName))
                append("&offset=").append(offset)
                append("&totalSize=").append(totalSize)
            }
            var binaryWritten = 0L
            val binaryBody = oneShotBody(
                slice,
                octetStreamMediaType,
                onBytesWritten = if (onWriteProgress != null && totalSize > 0L) {
                    { delta ->
                        binaryWritten += delta.toLong()
                        val frac = (binaryWritten.toFloat() / totalSize.toFloat()) * SINGLE_CHUNK_WRITE_PROGRESS_WEIGHT
                        onWriteProgress(frac.coerceIn(0f, SINGLE_CHUNK_WRITE_PROGRESS_WEIGHT))
                    }
                } else {
                    null
                }
            )
            val req = Request.Builder()
                .url("$cleanBase/local/attachments/upload?$q")
                .header("Authorization", "Bearer $token")
                .header("x-rokbot-client", "rokbot-android-native/${BuildConfig.VERSION_NAME}")
                .post(binaryBody)
                .build()
            sentFlag.set(false)
            val call = client.newCall(req)
            sentByCall[call] = sentFlag
            try {
                call.execute().use { resp ->
                    val bodyStr = resp.body?.string().orEmpty()
                    if (resp.isSuccessful) {
                        binaryUploadSupportByBase[cacheKey] = true
                        if (isIdempotentUploadHeaderEnabled(resp.headers)) {
                            idempotentUploadSupportByBase[cacheKey] = true
                        } else {
                            idempotentUploadSupportByBase.putIfAbsent(cacheKey, false)
                        }
                        return json.decodeFromString(bodyStr)
                    }
                    if (resp.code == 404 || resp.code == 405 || resp.code == 501) {
                        binaryUploadSupportByBase[cacheKey] = false
                        idempotentUploadSupportByBase[cacheKey] = false
                    } else {
                        throw HostHttpException(resp.code, parseErrorMessage(resp.code, bodyStr))
                    }
                }
            } finally {
                sentByCall.remove(call)
            }
        }
        val b64 = Base64.encodeToString(slice, Base64.NO_WRAP)
        val jsonBody = buildJsonObject {
            put("agentId", agentId)
            put("uploadId", uploadId)
            put("filename", sanitizedName)
            put("offset", offset)
            put("totalSize", totalSize)
            put("bytesBase64", b64)
        }.toString()
        val jsonBytes = jsonBody.toByteArray(StandardCharsets.UTF_8)
        var jsonWritten = 0L
        val jsonRequestBody = oneShotBody(
            jsonBytes,
            jsonMediaType,
            onBytesWritten = if (onWriteProgress != null && jsonBytes.isNotEmpty()) {
                { delta ->
                    jsonWritten += delta.toLong()
                    val frac = (jsonWritten.toFloat() / jsonBytes.size.toFloat()) * SINGLE_CHUNK_WRITE_PROGRESS_WEIGHT
                    onWriteProgress(frac.coerceIn(0f, SINGLE_CHUNK_WRITE_PROGRESS_WEIGHT))
                }
            } else {
                null
            }
        )
        val req = Request.Builder()
            .url("$cleanBase/api/uploadAttachmentChunk")
            .header("Authorization", "Bearer $token")
            .header("x-rokbot-client", "rokbot-android-native/${BuildConfig.VERSION_NAME}")
            .post(jsonRequestBody)
            .build()
        sentFlag.set(false)
        val call = client.newCall(req)
        sentByCall[call] = sentFlag
        try {
            call.execute().use { resp ->
                val bodyStr = resp.body?.string().orEmpty()
                if (!resp.isSuccessful) {
                    throw HostHttpException(resp.code, parseErrorMessage(resp.code, bodyStr))
                }
                if (isIdempotentUploadHeaderEnabled(resp.headers)) {
                    idempotentUploadSupportByBase[cacheKey] = true
                } else {
                    idempotentUploadSupportByBase.putIfAbsent(cacheKey, false)
                }
                return json.decodeFromString(bodyStr)
            }
        } finally {
            sentByCall.remove(call)
        }
    }

    suspend fun uploadAttachmentChunked(
        agentId: String,
        filename: String,
        totalSize: Long,
        streamProvider: () -> InputStream,
        uploadId: String = UUID.randomUUID().toString(),
        onProgress: (Float) -> Unit
    ): String = withContext(Dispatchers.IO) {
        val sanitizedName = sanitizeUploadFilename(filename)
        val token = tokenProvider?.invoke() ?: Storage.getToken(context) ?: throw HostHttpException(401, "Missing token")
        val startDeviceId = if (gatewayUrlProvider == null) Storage.getDeviceId(context)?.trim().orEmpty() else ""
        val startDirectFallback = if (gatewayUrlProvider == null) {
            Storage.getDirectFallbackUrl(context)?.trim()?.trimEnd('/').orEmpty()
        } else {
            ""
        }

        fun accountMismatchReason(): String? {
            if (gatewayUrlProvider != null) return null
            if (Storage.getToken(context) != token) return "token-mismatch"
            val curDeviceId = Storage.getDeviceId(context)?.trim().orEmpty()
            if (startDeviceId.isNotEmpty() && curDeviceId != startDeviceId) return "device-mismatch"
            val curDirect = Storage.getDirectFallbackUrl(context)?.trim()?.trimEnd('/').orEmpty()
            if (startDirectFallback.isNotEmpty() && curDirect.isNotEmpty() &&
                !curDirect.equals(startDirectFallback, ignoreCase = true)
            ) {
                return "direct-url-mismatch"
            }
            return null
        }

        val (primaryBase, fallbackBase) = resolveTransferGatewayUrls()
        var activeBase = (primaryBase ?: throw HostHttpException(0, "Not paired")).trimEnd('/')
        val sentByCall = ConcurrentHashMap<Call, AtomicBoolean>()
        val uploadClient = createUploadClient(hasFallback = fallbackBase != null, sentByCall = sentByCall)

        val chunkSize = 2 * 1024 * 1024
        val isSingleChunk = totalSize in 1L..chunkSize.toLong()
        val committedRef = AtomicReference<String?>(null)
        val progressLock = Any()
        var uploadedBytes = 0L
        var lastReportedProgress = 0f

        fun emitProgressMonotonic(fraction: Float) {
            val next = synchronized(progressLock) {
                val clamped = fraction.coerceIn(0f, 1f)
                if (clamped > lastReportedProgress) {
                    lastReportedProgress = clamped
                    clamped
                } else {
                    null
                }
            }
            if (next != null) {
                onProgress(next)
            }
        }

        fun reportProgress(addedBytes: Int) {
            val next = synchronized(progressLock) {
                uploadedBytes += addedBytes.toLong()
                if (totalSize > 0L) {
                    val frac = (uploadedBytes.toFloat() / totalSize.toFloat()).coerceIn(0f, 1f)
                    if (frac > lastReportedProgress) {
                        lastReportedProgress = frac
                        frac
                    } else {
                        null
                    }
                } else {
                    null
                }
            }
            if (next != null) {
                onProgress(next)
            }
        }

        // Probe first chunk (or upload entire <=2MiB file) on activeBase so unreachable direct fallback
        // flips cleanly to Tailcat before fanning out concurrent workers.
        val inflight = Semaphore(4)
        val baseMutex = Mutex()
        var usedDirectFallback = false

        suspend fun recoverUploadBase(failedBase: String): String? = baseMutex.withLock {
            if (accountMismatchReason() != null) {
                return@withLock null
            }
            val cleanFailed = failedBase.trimEnd('/')
            val current = activeBase.trimEnd('/')
            if (!current.equals(cleanFailed, ignoreCase = true)) {
                return@withLock current
            }
            if (fallbackBase != null && !fallbackBase.trimEnd('/').equals(cleanFailed, ignoreCase = true) && !usedDirectFallback) {
                usedDirectFallback = true
                dev.rokbot.nativeapp.TailcatManager.get().markDirectFallbackUnhealthy(20_000L)
                activeBase = fallbackBase.trimEnd('/')
                return@withLock activeBase
            }
            if (gatewayUrlProvider != null) {
                return@withLock null
            }
            val recovered = recoverTransportAndRefreshGateway(cleanFailed)?.trimEnd('/')
            if (accountMismatchReason() != null) {
                return@withLock null
            }
            if (!recovered.isNullOrBlank()) {
                activeBase = recovered
                return@withLock activeBase
            }
            null
        }

        suspend fun sendChunkWithRecovery(
            chunkOffset: Long,
            slice: ByteArray,
            isParallel: Boolean
        ): UploadChunkResponse {
            val isCommittingSequentialChunk = chunkOffset + slice.size >= totalSize
            val writeProgressCb: ((Float) -> Unit)? = if (isSingleChunk && !isParallel) {
                { frac -> emitProgressMonotonic(frac) }
            } else {
                null
            }
            for (attempt in 0..1) {
                accountMismatchReason()?.let { reason ->
                    throw IOException("Active account changed during upload ($reason)")
                }
                val useBase = baseMutex.withLock { activeBase.trimEnd('/') }
                val sentFlag = AtomicBoolean(false)
                try {
                    return uploadChunkWithFallback(
                        useBase, token, agentId, uploadId, sanitizedName,
                        chunkOffset, totalSize, slice, uploadClient, sentByCall, sentFlag,
                        onWriteProgress = writeProgressCb
                    )
                } catch (e: IOException) {
                    val isRetryableHttp = e is HostHttpException && isRetryableProxyUploadStatus(e.statusCode)
                    if ((e is HostHttpException && !isRetryableHttp) || attempt > 0) throw e
                    // Parallel chunks can complete out-of-order range merging; otherwise only the
                    // final (or single-chunk) request commits. Require explicit server replay support
                    // before retrying any sent request that may already have committed.
                    val mayCommit = isParallel || isCommittingSequentialChunk
                    val replayConfirmed = idempotentUploadSupportByBase[normalizeUploadBaseKey(useBase)] == true
                    if (sentFlag.get() && mayCommit && !replayConfirmed) {
                        throw e
                    }
                    val recovered = recoverUploadBase(useBase)
                    if (recovered == null) {
                        accountMismatchReason()?.let { reason ->
                            throw IOException("Active account changed during upload ($reason)", e)
                        }
                        if (!replayConfirmed && sentFlag.get()) {
                            throw e
                        }
                        delay(150L)
                    }
                }
            }
            throw IOException("Upload chunk failed")
        }

        coroutineScope {
            streamProvider().use { input ->
                var offset = 0L
                var firstChunk = true
                while (true) {
                    ensureActive()
                    val buf = ByteArray(chunkSize)
                    var readTotal = 0
                    while (readTotal < chunkSize) {
                        val r = input.read(buf, readTotal, chunkSize - readTotal)
                        if (r < 0) break
                        readTotal += r
                    }
                    if (readTotal <= 0 && offset > 0L) break
                    val slice = if (readTotal == buf.size) buf else buf.copyOf(readTotal)
                    val chunkOffset = offset
                    offset += readTotal

                    if (firstChunk) {
                        firstChunk = false
                        val resp = sendChunkWithRecovery(chunkOffset, slice, isParallel = false)
                        reportProgress(readTotal)
                        if (!resp.committedPath.isNullOrBlank()) {
                            committedRef.set(resp.committedPath)
                            break
                        }
                        if (readTotal == 0) break
                    } else if (binaryUploadSupportByBase[normalizeUploadBaseKey(baseMutex.withLock { activeBase })] != true) {
                        // Legacy Hosts without /local/attachments/upload expect sequential RPC chunks ordered by offset.
                        val resp = sendChunkWithRecovery(chunkOffset, slice, isParallel = false)
                        reportProgress(readTotal)
                        if (!resp.committedPath.isNullOrBlank()) {
                            committedRef.set(resp.committedPath)
                            break
                        }
                        if (readTotal == 0) break
                    } else {
                        inflight.acquire()
                        launch {
                            try {
                                val resp = sendChunkWithRecovery(chunkOffset, slice, isParallel = true)
                                reportProgress(readTotal)
                                if (!resp.committedPath.isNullOrBlank()) {
                                    committedRef.set(resp.committedPath)
                                }
                            } finally {
                                inflight.release()
                            }
                        }
                        if (readTotal == 0) break
                    }
                }
            }
        }
        committedRef.get() ?: throw HostHttpException(500, "Upload completed without committedPath")
    }

    suspend fun readAttachmentImage(path: String): String {
        val resp: ReadAttachmentImageResponse = rpc(
            "readAttachmentImage",
            buildJsonObject { put("path", path) }
        )
        return resp.dataUrl
    }

    suspend fun readConnectAttachment(fileUrl: String): String {
        val raw = requestRaw(
            method = "POST",
            path = "/connect/attachment",
            jsonBody = buildJsonObject { put("url", fileUrl) }.toString(),
            timeoutSeconds = 45L
        )
        val obj = json.parseToJsonElement(raw).jsonObject
        return obj["dataUrl"]?.jsonPrimitive?.contentOrNull.orEmpty()
    }

    suspend fun readAttachmentText(agentId: String, path: String, maxBytes: Int = 65536): ReadAttachmentTextResponse {
        return rpc("readAttachmentText", buildJsonObject {
            put("agentId", agentId)
            put("path", path)
            put("maxBytes", maxBytes)
        })
    }

    fun currentHostStorageKey(): String {
        val raw = Storage.getGatewayUrl(context)?.trim()?.trimEnd('/').orEmpty()
        return raw.ifEmpty {
            gatewayUrlProvider?.invoke()?.trim()?.trimEnd('/').orEmpty().ifEmpty { "default" }
        }
    }

    suspend fun readAttachmentChunk(
        agentId: String,
        path: String,
        offset: Long,
        length: Int = 512 * 1024
    ): ReadAttachmentChunkResponse {
        return rpc(
            "readAttachmentChunk",
            buildJsonObject {
                put("agentId", agentId)
                put("path", path)
                put("offset", offset)
                put("length", length)
            }
        )
    }

    fun attachmentStreamUrl(
        gatewayUrl: String,
        agentId: String,
        path: String,
        download: Boolean = false,
        maxWidth: Int? = null
    ): String {
        val base = gatewayUrl.trimEnd('/')
        val qAgent = URLEncoder.encode(agentId, "UTF-8")
        val qPath = URLEncoder.encode(path, "UTF-8")
        val suffix = buildString {
            if (download) append("&download=1")
            if (!download && maxWidth != null && maxWidth >= 128) append("&w=$maxWidth")
        }
        return "$base/local/attachments/stream?agentId=$qAgent&path=$qPath$suffix"
    }

    private enum class StreamProbeOutcome { SUPPORTED, UNSUPPORTED, UNREACHABLE }

    private val attachmentStreamSupportByBase = ConcurrentHashMap<String, Boolean>()
    private val directTransferReachableUntilByBase = ConcurrentHashMap<String, Long>()
    private val streamProbeClient: OkHttpClient by lazy {
        okHttpClient.newBuilder()
            .connectTimeout(6, TimeUnit.SECONDS)
            .readTimeout(8, TimeUnit.SECONDS)
            .writeTimeout(8, TimeUnit.SECONDS)
            .build()
    }

    internal fun invalidateDirectTransferReachability(url: String?) {
        val raw = url?.trim()?.takeIf { it.isNotBlank() } ?: run {
            directTransferReachableUntilByBase.clear()
            return
        }
        val key = runCatching {
            val u = URI.create(raw)
            val scheme = u.scheme ?: return@runCatching null
            val authority = u.rawAuthority ?: return@runCatching null
            "$scheme://$authority"
        }.getOrNull() ?: raw.trimEnd('/')
        directTransferReachableUntilByBase.remove(key)
    }

    fun markAttachmentStreamUnsupported(baseUrl: String?) {
        val clean = baseUrl?.trimEnd('/')?.takeIf { it.isNotBlank() } ?: return
        attachmentStreamSupportByBase[clean] = false
        directTransferReachableUntilByBase.remove(clean)
    }

    private suspend fun probeAttachmentStream(
        base: String,
        token: String,
        agentId: String,
        path: String,
        requireFreshReachability: Boolean
    ): StreamProbeOutcome = withContext(Dispatchers.IO) {
        val cleanBase = base.trimEnd('/')
        val cachedSupport = attachmentStreamSupportByBase[cleanBase]
        if (cachedSupport == false) return@withContext StreamProbeOutcome.UNSUPPORTED
        if (cachedSupport == true) {
            if (!requireFreshReachability) return@withContext StreamProbeOutcome.SUPPORTED
            val validUntil = directTransferReachableUntilByBase[cleanBase] ?: 0L
            if (System.currentTimeMillis() < validUntil) {
                return@withContext StreamProbeOutcome.SUPPORTED
            }
        }
        val client = if (requireFreshReachability) streamProbeClient else okHttpClient
        runCatching {
            val req = Request.Builder()
                .url(attachmentStreamUrl(cleanBase, agentId, path))
                .header("Authorization", "Bearer $token")
                .header("Range", "bytes=0-0")
                .get()
                .build()
            client.newCall(req).execute().use { resp ->
                when (resp.code) {
                    404, 405, 501 -> {
                        attachmentStreamSupportByBase[cleanBase] = false
                        directTransferReachableUntilByBase.remove(cleanBase)
                        StreamProbeOutcome.UNSUPPORTED
                    }
                    in 200..299 -> {
                        attachmentStreamSupportByBase[cleanBase] = true
                        if (requireFreshReachability) {
                            directTransferReachableUntilByBase[cleanBase] = System.currentTimeMillis() + 15_000L
                        }
                        StreamProbeOutcome.SUPPORTED
                    }
                    else -> {
                        directTransferReachableUntilByBase.remove(cleanBase)
                        StreamProbeOutcome.UNREACHABLE
                    }
                }
            }
        }.getOrElse {
            directTransferReachableUntilByBase.remove(cleanBase)
            StreamProbeOutcome.UNREACHABLE
        }
    }

    suspend fun attachmentStreamSpec(
        agentId: String,
        path: String,
        download: Boolean = false,
        maxWidth: Int? = null
    ): StreamRequestSpec? = withContext(Dispatchers.IO) {
        val trimmed = path.trim()
        if (trimmed.isEmpty()) return@withContext null
        val token = tokenProvider?.invoke() ?: Storage.getToken(context)
        val (primaryBase, fallbackBase) = resolveTransferGatewayUrls()
        val base = primaryBase?.trimEnd('/')
        if (trimmed.startsWith("http://", ignoreCase = true) || trimmed.startsWith("https://", ignoreCase = true)) {
            val allowedOrigins = buildList {
                primaryBase?.trimEnd('/')?.takeIf { it.isNotBlank() }?.let { add(it) }
                fallbackBase?.trimEnd('/')?.takeIf { it.isNotBlank() }?.let { add(it) }
                if (gatewayUrlProvider == null && transferGatewayUrlsProvider == null) {
                    addAll(CoilImageAuthPolicy.pairedAllowedOrigins(context, liveGatewayUrl.value))
                }
            }.distinct()
            val tailcatCheck: (String) -> Boolean = { url ->
                gatewayUrlProvider == null && CoilImageAuthPolicy.isKnownTailcatLoopback(context, url)
            }
            val isPairedTarget = CoilImageAuthPolicy.isAllowedAuthUrl(
                requestUrl = trimmed,
                allowedOrigins = allowedOrigins,
                isKnownTailcatLoopback = tailcatCheck
            )
            // Lexical safety gate avoids blocking DNS/offline test flakiness in spec construction;
            // downloadStreamToFile / Coil / ExoPlayer still enforce live DNS + socket IP validation on connect.
            if (!isPairedTarget && !PublicUrlValidator.isSafePublicHttpUrl(trimmed, resolveDns = false)) {
                return@withContext null
            }
            val headers = buildAuthenticatedStreamHeaders(
                targetUrl = trimmed,
                token = token,
                allowedOrigins = allowedOrigins,
                isKnownTailcatLoopback = tailcatCheck
            )
            return@withContext StreamRequestSpec(trimmed, headers)
        }
        if (base.isNullOrBlank() || token.isNullOrBlank()) return@withContext null
        val fb = fallbackBase?.trimEnd('/')?.takeIf { it.isNotBlank() }
        val hasFallback = fb != null
        when (probeAttachmentStream(base, token, agentId, trimmed, requireFreshReachability = hasFallback)) {
            StreamProbeOutcome.SUPPORTED -> return@withContext StreamRequestSpec(
                url = attachmentStreamUrl(base, agentId, trimmed, download, maxWidth),
                headers = mapOf("Authorization" to "Bearer $token"),
                fallbackUrl = fb?.let { attachmentStreamUrl(it, agentId, trimmed, download, maxWidth) }
            )
            StreamProbeOutcome.UNREACHABLE -> {
                if (hasFallback) {
                    dev.rokbot.nativeapp.TailcatManager.get().markDirectFallbackUnhealthy(20_000L)
                }
            }
            StreamProbeOutcome.UNSUPPORTED -> Unit
        }
        if (fb != null && probeAttachmentStream(fb, token, agentId, trimmed, requireFreshReachability = false) == StreamProbeOutcome.SUPPORTED) {
            return@withContext StreamRequestSpec(
                url = attachmentStreamUrl(fb, agentId, trimmed, download, maxWidth),
                headers = mapOf("Authorization" to "Bearer $token")
            )
        }
        null
    }

    /**
     * Streams an attachment via Legacy Host `readAttachmentChunk` RPC directly into `destFile`
     * without buffering the entire file in RAM. Tries raw, stripped, and `file://` path variants.
     */
    suspend fun downloadAttachmentChunksToFile(
        agentId: String,
        path: String,
        destFile: File,
        onProgress: ((downloadedBytes: Long, totalBytes: Long) -> Unit)? = null
    ): String? = withContext(Dispatchers.IO) {
        val trimmed = path.trim()
        if (trimmed.isEmpty()) return@withContext null
        val stripped = if (trimmed.startsWith("file://", ignoreCase = true)) {
            trimmed.removePrefix("file://").removePrefix("FILE://")
        } else {
            trimmed
        }
        val candidates = listOf(trimmed, stripped, "file://$stripped").distinct().filter { it.isNotBlank() }
        destFile.parentFile?.mkdirs()
        val tmp = File(destFile.parentFile, "${destFile.name}.part")
        for (candidate in candidates) {
            val ok = runCatching<String?> {
                var offset = 0L
                var expectedTotal = -1L
                var mime = "application/octet-stream"
                FileOutputStream(tmp).use { output ->
                    while (true) {
                        val res: ReadAttachmentChunkResponse = rpc(
                            "readAttachmentChunk",
                            buildJsonObject {
                                put("agentId", agentId)
                                put("path", candidate)
                                put("offset", offset)
                                put("length", 2 * 1024 * 1024)
                            }
                        )
                        mime = res.mime
                        if (res.totalSize >= 0L) expectedTotal = res.totalSize
                        val decoded = Base64.decode(res.bytesBase64, Base64.DEFAULT)
                        if (decoded.isEmpty()) break
                        output.write(decoded)
                        offset += decoded.size
                        onProgress?.invoke(offset, res.totalSize)
                        if (offset >= res.totalSize) break
                    }
                    output.flush()
                }
                if (tmp.length() <= 0L && expectedTotal != 0L) {
                    tmp.delete()
                    return@runCatching null
                }
                if (destFile.exists()) destFile.delete()
                val moved = tmp.renameTo(destFile) || run {
                    tmp.copyTo(destFile, overwrite = true)
                    tmp.delete()
                    true
                }
                if (moved) mime else null
            }.getOrNull()
            if (ok != null) return@withContext ok
            runCatching { tmp.delete() }
        }
        null
    }

    suspend fun downloadStreamToFile(spec: StreamRequestSpec, destFile: File): Boolean = withContext(Dispatchers.IO) {
        val tmp = File(destFile.parentFile, "${destFile.name}.part")
        val (primaryBase, fallbackBase) = resolveTransferGatewayUrls()
        val allowedOrigins = buildList {
            primaryBase?.trimEnd('/')?.takeIf { it.isNotBlank() }?.let { add(it) }
            fallbackBase?.trimEnd('/')?.takeIf { it.isNotBlank() }?.let { add(it) }
            if (gatewayUrlProvider == null && transferGatewayUrlsProvider == null) {
                addAll(CoilImageAuthPolicy.pairedAllowedOrigins(context, liveGatewayUrl.value))
            }
        }.distinct()
        val callClient = CoilImageAuthPolicy.buildOriginScopedClient(
            baseClient = okHttpClient,
            allowedOrigins = allowedOrigins,
            isKnownTailcatLoopback = { targetUrl ->
                gatewayUrlProvider == null && CoilImageAuthPolicy.isKnownTailcatLoopback(context, targetUrl)
            },
            blockHttpsDowngradeRedirect = true
        )
        fun attemptDownload(url: String): Boolean? {
            return try {
                val reqBuilder = Request.Builder().url(url).get()
                spec.headers.forEach { (k, v) -> reqBuilder.header(k, v) }
                callClient.newCall(reqBuilder.build()).execute().use { resp ->
                    if (!resp.isSuccessful) {
                        return if (resp.code >= 500) null else false
                    }
                    val body = resp.body ?: return null
                    destFile.parentFile?.mkdirs()
                    body.byteStream().use { input ->
                        FileOutputStream(tmp).use { output ->
                            input.copyTo(output, bufferSize = 64 * 1024)
                        }
                    }
                    if (destFile.exists()) destFile.delete()
                    val moved = tmp.renameTo(destFile) || run {
                        tmp.copyTo(destFile, overwrite = true)
                        tmp.delete()
                        true
                    }
                    moved
                }
            } catch (_: IOException) {
                runCatching { tmp.delete() }
                null
            } catch (_: Throwable) {
                runCatching { tmp.delete() }
                false
            }
        }
        val first = attemptDownload(spec.url)
        if (first == true) return@withContext true
        val fallback = spec.fallbackUrl
        if (!fallback.isNullOrBlank()) {
            invalidateDirectTransferReachability(spec.url)
            if (first == null) {
                dev.rokbot.nativeapp.TailcatManager.get().markDirectFallbackUnhealthy(20_000L)
            }
            return@withContext attemptDownload(fallback) == true
        }
        false
    }

    suspend fun readAttachmentBytes(agentId: String, path: String): Pair<ByteArray, String> = withContext(Dispatchers.IO) {
        val trimmed = path.trim()
        val stripped = if (trimmed.startsWith("file://", ignoreCase = true)) {
            trimmed.removePrefix("file://").removePrefix("FILE://")
        } else {
            trimmed
        }
        val candidates = listOf(trimmed, stripped, "file://$stripped").distinct().filter { it.isNotBlank() }
        var lastError: Throwable? = null
        for (candidate in candidates) {
            try {
                var offset = 0L
                val chunks = mutableListOf<ByteArray>()
                var mime = "application/octet-stream"
                while (true) {
                    val res: ReadAttachmentChunkResponse = rpc(
                        "readAttachmentChunk",
                        buildJsonObject {
                            put("agentId", agentId)
                            put("path", candidate)
                            put("offset", offset)
                            put("length", 512 * 1024)
                        }
                    )
                    mime = res.mime
                    val decoded = Base64.decode(res.bytesBase64, Base64.DEFAULT)
                    if (decoded.isEmpty()) break
                    chunks.add(decoded)
                    offset += decoded.size
                    if (offset >= res.totalSize) break
                }
                val out = ByteArray(chunks.sumOf { it.size })
                var pos = 0
                for (c in chunks) {
                    System.arraycopy(c, 0, out, pos, c.size)
                    pos += c.size
                }
                return@withContext out to mime
            } catch (e: Throwable) {
                lastError = e
            }
        }
        throw lastError ?: IllegalStateException("Unable to read attachment: $path")
    }

    // ---- Delete messages ----

    suspend fun listDeletableMessages(agentId: String, limit: Int = 200): List<DeletableMessage> {
        val res = postJson<DeleteMessagesListResponse>(
            "/local/messages/list",
            buildJsonObject {
                put("agentId", agentId)
                put("limit", limit.coerceIn(1, 500))
            }
        )
        return res.messages
    }

    suspend fun deleteMessages(agentId: String, ids: List<String>): DeleteMessagesResponse {
        return postJson(
            "/local/messages/delete",
            buildJsonObject {
                put("agentId", agentId)
                putJsonArray("ids") { ids.forEach { add(it) } }
            }
        )
    }

    // ---- Suggestions & Completion ----

    suspend fun fetchSuggestions(
        agentId: String,
        lastEntryId: String? = null,
        locale: String? = null,
        prefetch: Boolean = false,
        quotes: List<Pair<String, String>> = emptyList(),
        refresh: Boolean = false,
        excludeSuggestions: List<String> = emptyList(),
        draft: String? = null
    ): SuggestionsResponse {
        return postJson(
            "/local/suggestions",
            buildJsonObject {
                put("agentId", agentId)
                if (!lastEntryId.isNullOrBlank()) put("lastEntryId", lastEntryId)
                if (!locale.isNullOrBlank()) put("locale", locale)
                if (prefetch) put("prefetch", true)
                if (refresh) put("refresh", true)
                if (!draft.isNullOrBlank()) put("draft", draft)
                if (excludeSuggestions.isNotEmpty()) {
                    putJsonArray("excludeSuggestions") {
                        excludeSuggestions.forEach { add(it) }
                    }
                }
                if (quotes.isNotEmpty()) {
                    putJsonArray("quotes") {
                        quotes.forEach { (id, text) ->
                            addJsonObject {
                                put("id", id)
                                put("text", text)
                            }
                        }
                    }
                }
            }
        )
    }

    suspend fun fetchTypingSuggestions(
        agentId: String,
        draft: String,
        lastEntryId: String? = null,
        locale: String? = null,
        quotes: List<Pair<String, String>> = emptyList(),
        refresh: Boolean = false,
        excludeSuggestions: List<String> = emptyList()
    ): SuggestionsResponse = withContext(Dispatchers.IO) {
        val base = resolveGatewayUrl()?.trimEnd('/') ?: throw HostHttpException(0, "Not paired")
        val token = tokenProvider?.invoke() ?: Storage.getToken(context) ?: throw HostHttpException(401, "Missing token")
        val payload = buildJsonObject {
            put("agentId", agentId)
            put("draft", draft)
            if (!lastEntryId.isNullOrBlank()) put("lastEntryId", lastEntryId)
            if (!locale.isNullOrBlank()) put("locale", locale)
            if (refresh) put("refresh", true)
            if (excludeSuggestions.isNotEmpty()) {
                putJsonArray("excludeSuggestions") {
                    excludeSuggestions.forEach { add(it) }
                }
            }
            if (quotes.isNotEmpty()) {
                putJsonArray("quotes") {
                    quotes.forEach { (id, text) ->
                        addJsonObject {
                            put("id", id)
                            put("text", text)
                        }
                    }
                }
            }
        }.toString()
        val req = Request.Builder()
            .url("$base/local/suggestions")
            .header("Authorization", "Bearer $token")
            .post(payload.toRequestBody(jsonMediaType))
            .build()
        val call = okHttpClient.newCall(req)
        synchronized(typingSuggestionsCallLock) {
            activeTypingSuggestionsCall?.cancel()
            activeTypingSuggestionsCall = call
        }
        val cancelHandle = currentCoroutineContext()[Job]?.invokeOnCompletion {
            call.cancel()
        }
        try {
            call.execute().use { resp ->
                val bodyStr = resp.body?.string().orEmpty()
                if (!resp.isSuccessful) throw HostHttpException(resp.code, parseErrorMessage(resp.code, bodyStr))
                json.decodeFromString<SuggestionsResponse>(bodyStr)
            }
        } finally {
            cancelHandle?.dispose()
            synchronized(typingSuggestionsCallLock) {
                if (activeTypingSuggestionsCall === call) activeTypingSuggestionsCall = null
            }
        }
    }

    fun cancelTypingSuggestions() {
        synchronized(typingSuggestionsCallLock) {
            activeTypingSuggestionsCall?.cancel()
            activeTypingSuggestionsCall = null
        }
    }

    suspend fun getSuggestionSettings(): SuggestionSettings = getJson("/local/suggestions/settings")

    suspend fun updateSuggestionSettings(
        enabled: Boolean? = null,
        aiEnabled: Boolean? = null,
        completionEnabled: Boolean? = null,
        learningEnabled: Boolean? = null,
        localCompletionEnabled: Boolean? = null,
        displayStyle: String? = null
    ): SuggestionSettings {
        return putJson("/local/suggestions/settings", buildJsonObject {
            if (enabled != null) put("enabled", enabled)
            if (aiEnabled != null) put("aiEnabled", aiEnabled)
            if (completionEnabled != null) put("completionEnabled", completionEnabled)
            if (learningEnabled != null) put("learningEnabled", learningEnabled)
            if (localCompletionEnabled != null) put("localCompletionEnabled", localCompletionEnabled)
            if (displayStyle != null) put("displayStyle", displayStyle)
        })
    }

    suspend fun addQuickPhrase(text: String): QuickPhrasesResponse {
        return postJson("/local/suggestions/phrases", buildJsonObject { put("text", text) })
    }

    suspend fun updateQuickPhrase(id: String, text: String): QuickPhrasesResponse {
        return putJson("/local/suggestions/phrases/${encodeSegment(id)}", buildJsonObject { put("text", text) })
    }

    suspend fun deleteQuickPhrase(id: String): QuickPhrasesResponse {
        val raw = requestRaw("DELETE", "/local/suggestions/phrases/${encodeSegment(id)}", null, 20L)
        return runCatching { json.decodeFromString<QuickPhrasesResponse>(raw) }.getOrDefault(QuickPhrasesResponse())
    }

    suspend fun reorderQuickPhrases(ids: List<String>): QuickPhrasesResponse {
        return putJson("/local/suggestions/phrases/reorder", buildJsonObject {
            putJsonArray("ids") { ids.forEach { add(it) } }
        })
    }

    suspend fun clearSuggestionHabits() {
        requestRaw("DELETE", "/local/suggestions/habits", null, 20L)
    }

    suspend fun postSuggestionFeedback(agentId: String, action: String, text: String, shown: List<String>) {
        runCatching {
            postJsonRaw(
                "/local/suggestions/feedback",
                buildJsonObject {
                    put("agentId", agentId)
                    put("action", action)
                    put("text", text)
                    putJsonArray("shown") { shown.forEach { add(it) } }
                }
            )
        }
    }

    suspend fun fetchInlineCompletion(agentId: String, text: String, locale: String? = null): InlineCompletionResponse =
        withContext(Dispatchers.IO) {
            val base = resolveGatewayUrl()?.trimEnd('/') ?: throw HostHttpException(0, "Not paired")
            val token = tokenProvider?.invoke() ?: Storage.getToken(context) ?: throw HostHttpException(401, "Missing token")
            val payload = buildJsonObject {
                put("agentId", agentId)
                put("text", text)
                if (!locale.isNullOrBlank()) put("locale", locale)
            }.toString()
            val req = Request.Builder()
                .url("$base/local/suggestions/complete")
                .header("Authorization", "Bearer $token")
                .post(payload.toRequestBody(jsonMediaType))
                .build()
            val call = okHttpClient.newCall(req)
            synchronized(completionCallLock) {
                activeCompletionCall?.cancel()
                activeCompletionCall = call
            }
            val cancelHandle = currentCoroutineContext()[Job]?.invokeOnCompletion {
                call.cancel()
            }
            try {
                call.execute().use { resp ->
                    val bodyStr = resp.body?.string().orEmpty()
                    if (!resp.isSuccessful) throw HostHttpException(resp.code, parseErrorMessage(resp.code, bodyStr))
                    json.decodeFromString<InlineCompletionResponse>(bodyStr)
                }
            } finally {
                cancelHandle?.dispose()
                synchronized(completionCallLock) {
                    if (activeCompletionCall === call) activeCompletionCall = null
                }
            }
        }

    fun cancelInlineCompletion() {
        synchronized(completionCallLock) {
            activeCompletionCall?.cancel()
            activeCompletionCall = null
        }
    }

    // ---- Notifications & Device ----

    suspend fun getNotifications(): List<NotificationItem> = getJson("/notifications")

    /** DELETE /notifications — clears the whole notification history for the current user. */
    suspend fun deleteNotifications(): Int {
        val raw = requestRaw("DELETE", "/notifications", null, 20L)
        return runCatching { json.parseToJsonElement(raw).jsonObject["cleared"]?.intVal }.getOrNull() ?: 0
    }

    /** POST /notifications/read-all — acknowledges every notification as read. */
    suspend fun markNotificationsReadAll() {
        postJsonRaw("/notifications/read-all", JsonObject(emptyMap()))
    }

    /** POST /local/device/push/test — asks the Host to deliver a test notification to this device. */
    suspend fun sendTestPush(agentId: String? = null) {
        postJsonRaw("/local/device/push/test", buildJsonObject {
            if (!agentId.isNullOrBlank()) put("agentId", agentId)
            put("bypassForeground", true)
        })
    }

    suspend fun getNotificationSettings(): NotificationSettingsResponse = getJson("/local/notification-settings")

    suspend fun updateNotificationSettings(
        frequency: String? = null,
        sound: String? = null,
        playSound: Boolean? = null
    ): NotificationSettingsResponse {
        return putJson("/local/notification-settings", buildJsonObject {
            if (!frequency.isNullOrBlank()) put("frequency", frequency)
            if (!sound.isNullOrBlank()) put("sound", sound)
            if (playSound != null) put("playSound", playSound)
        })
    }

    suspend fun revokeDevice() {
        postJsonRaw("/local/device/revoke", JsonObject(emptyMap()))
    }

    suspend fun listMyDevices(): List<DeviceInfo> {
        val raw = getRaw("/local/devices")
        val elem = json.parseToJsonElement(raw)
        return when (elem) {
            is JsonArray -> json.decodeFromJsonElement<List<DeviceInfo>>(elem)
            is JsonObject -> {
                val arr = elem["devices"] as? JsonArray ?: elem["items"] as? JsonArray ?: JsonArray(emptyList())
                arr.mapNotNull { runCatching { json.decodeFromJsonElement<DeviceInfo>(it) }.getOrNull() }
            }
            else -> emptyList()
        }
    }

    suspend fun revokeMyDevice(deviceId: String) {
        postJsonRaw("/local/devices/${encodeSegment(deviceId)}/revoke", JsonObject(emptyMap()))
    }

    suspend fun changePassword(
        currentPassword: String,
        newPassword: String,
        revokeOtherDevices: Boolean = false
    ): ChangePasswordResponse {
        return postJson("/local/account/password", buildJsonObject {
            put("currentPassword", currentPassword)
            put("newPassword", newPassword)
            if (revokeOtherDevices) put("revokeOtherDevices", true)
        })
    }

    // ---- Bot detail, Automations, Context, Forever Box, Avatar ----

    suspend fun getForeverBoxStatus(agentId: String): ForeverBoxStatus {
        return rpc("getForeverBoxStatus", buildJsonObject { put("id", agentId) })
    }

    suspend fun ensureForeverBox(agentId: String): ForeverBoxStatus {
        return rpc("ensureForeverBox", buildJsonObject { put("id", agentId) }, timeoutSeconds = 65L)
    }

    suspend fun getAgentAutomations(agentId: String): List<AutomationItem> {
        return rpc("getAgentAutomations", buildJsonObject { put("id", agentId) })
    }

    suspend fun setAgentAutomationEnabled(agentId: String, automationId: String, enabled: Boolean) {
        rpcUnit("setAgentAutomationEnabled", buildJsonObject {
            put("id", agentId)
            put("automationId", automationId)
            put("enabled", enabled)
        })
    }

    suspend fun runAgentAutomationNow(agentId: String, automationId: String) {
        rpcUnit("runAgentAutomationNow", buildJsonObject {
            put("id", agentId)
            put("automationId", automationId)
        })
    }

    suspend fun createAgentAutomation(
        agentId: String,
        name: String,
        cron: String = "",
        prompt: String,
        triggerType: String = "cron",
        unattendedPolicy: String? = null
    ): AutomationItem {
        val cleanTrigger = triggerType.trim().lowercase().takeIf { it == "webhook" } ?: "cron"
        val cleanPolicy = unattendedPolicy?.trim()?.takeIf { it.isNotEmpty() }
        return rpc("createAgentAutomation", buildJsonObject {
            put("id", agentId)
            putJsonObject("automation") {
                put("name", name)
                put("triggerType", cleanTrigger)
                put("cron", if (cleanTrigger == "webhook") "" else cron)
                put("prompt", prompt)
                put("enabled", true)
                if (cleanPolicy != null) put("unattendedPolicy", cleanPolicy)
            }
        })
    }

    suspend fun updateAgentAutomation(
        agentId: String,
        automationId: String,
        name: String? = null,
        cron: String? = null,
        prompt: String? = null,
        enabled: Boolean? = null,
        triggerType: String? = null,
        unattendedPolicy: String? = null
    ): AutomationItem {
        val cleanTrigger = triggerType?.trim()?.lowercase()?.takeIf { it == "cron" || it == "webhook" }
        val cleanPolicy = unattendedPolicy?.trim()?.takeIf { it.isNotEmpty() }
        return rpc("updateAgentAutomation", buildJsonObject {
            put("id", agentId)
            putJsonObject("automation") {
                put("id", automationId)
                if (name != null) put("name", name)
                if (cleanTrigger != null) put("triggerType", cleanTrigger)
                if (cron != null) put("cron", if (cleanTrigger == "webhook") "" else cron)
                if (prompt != null) put("prompt", prompt)
                if (enabled != null) put("enabled", enabled)
                if (cleanPolicy != null) put("unattendedPolicy", cleanPolicy)
            }
        })
    }

    suspend fun getAutomationWebhookCredential(
        agentId: String,
        automationId: String
    ): AutomationWebhookCredential {
        return rpc("getAutomationWebhookCredential", buildJsonObject {
            put("id", agentId)
            put("automationId", automationId)
        })
    }

    suspend fun getAutomationRuns(
        agentId: String,
        automationId: String,
        limit: Int = 10
    ): List<RoutineRunRecord> {
        val safeLimit = limit.coerceIn(1, 50)
        val raw = runCatching {
            getRaw("/local/agents/${encodeSegment(agentId)}/automations/${encodeSegment(automationId)}/runs?limit=$safeLimit")
        }.getOrElse { err ->
            if (err is HostHttpException && (err.statusCode == 404 || err.statusCode == 501)) {
                runCatching {
                    rpcRaw("getAgentAutomationRuns", buildJsonObject {
                        put("id", agentId)
                        put("automationId", automationId)
                        put("limit", safeLimit)
                    })
                }.getOrNull() ?: return emptyList()
            } else {
                throw err
            }
        }
        val elem = runCatching { json.parseToJsonElement(raw) }.getOrNull() ?: return emptyList()
        val arr = when (elem) {
            is JsonArray -> elem
            is JsonObject -> (elem["runs"] as? JsonArray)
                ?: (elem["items"] as? JsonArray)
                ?: (elem["history"] as? JsonArray)
                ?: JsonArray(emptyList())
            else -> JsonArray(emptyList())
        }
        return arr.mapNotNull { runCatching { json.decodeFromJsonElement<RoutineRunRecord>(it) }.getOrNull() }
            .take(safeLimit)
    }

    suspend fun getAgentMemory(agentId: String): BotMemoryResponse {
        val raw = try {
            getRaw("/local/agents/${encodeSegment(agentId)}/memory")
        } catch (e: HostHttpException) {
            if (e.statusCode == 404 || e.statusCode == 405 || e.statusCode == 501) {
                try {
                    getRaw("/local/memory?agentId=${encodeSegment(agentId)}")
                } catch (e2: HostHttpException) {
                    if (e2.statusCode == 404 || e2.statusCode == 405 || e2.statusCode == 501) {
                        return fallbackMemoryFromContext(agentId)
                    }
                    throw e2
                }
            } else {
                throw e
            }
        }
        val elem = runCatching { json.parseToJsonElement(raw) }.getOrNull() ?: return BotMemoryResponse(agentId = agentId)
        val obj = (elem as? JsonObject) ?: return BotMemoryResponse(agentId = agentId, content = elem.str.orEmpty())
        val target = obj["memory"] as? JsonObject ?: obj
        val decoded = runCatching { json.decodeFromJsonElement<BotMemoryResponse>(target) }
            .getOrElse {
                BotMemoryResponse(
                    agentId = agentId,
                    content = target["content"]?.str ?: target["text"]?.str ?: target["profile"]?.str.orEmpty()
                )
            }
        return decoded.copy(content = decoded.content.ifBlank { decoded.profile })
    }

    private suspend fun fallbackMemoryFromContext(agentId: String): BotMemoryResponse {
        val ctx = runCatching {
            getRaw("/local/context/${encodeSegment(agentId)}?includeItems=true&category=system")
        }.getOrNull() ?: return BotMemoryResponse(agentId = agentId, readOnly = true, source = "context_fallback")
        val extracted = extractMemoryFromContextJson(ctx)
        return BotMemoryResponse(
            agentId = agentId,
            content = extracted,
            readOnly = true,
            source = "context_fallback"
        )
    }

    suspend fun updateAgentMemory(agentId: String, content: String): BotMemoryResponse {
        val body = buildJsonObject {
            put("agentId", agentId)
            put("content", content)
        }
        val raw = try {
            requestRaw("PUT", "/local/agents/${encodeSegment(agentId)}/memory", body.toString(), 20L)
        } catch (e: HostHttpException) {
            if (e.statusCode == 404 || e.statusCode == 405 || e.statusCode == 501) {
                try {
                    requestRaw("PUT", "/local/memory", body.toString(), 20L)
                } catch (e2: HostHttpException) {
                    if (e2.statusCode == 404 || e2.statusCode == 405 || e2.statusCode == 501) {
                        throw HostHttpException(
                            e2.statusCode,
                            "当前连接的旧版 Host 暂不支持直接编辑 Bot 记忆，请升级 Host"
                        )
                    }
                    throw e2
                }
            } else {
                throw e
            }
        }
        val elem = runCatching { json.parseToJsonElement(raw) }.getOrNull()
        val target = (elem as? JsonObject)?.let { it["memory"] as? JsonObject ?: it }
        return target?.let { runCatching { json.decodeFromJsonElement<BotMemoryResponse>(it) }.getOrNull() }
            ?: BotMemoryResponse(agentId = agentId, content = content, updatedAtMs = System.currentTimeMillis())
    }

    suspend fun getSharedUserMemory(): BotMemoryResponse {
        val raw = getRaw("/local/memory")
        val elem = runCatching { json.parseToJsonElement(raw) }.getOrNull() ?: return BotMemoryResponse()
        val obj = elem as? JsonObject ?: return BotMemoryResponse(content = elem.str.orEmpty())
        val target = obj["memory"] as? JsonObject ?: obj
        val decoded = runCatching { json.decodeFromJsonElement<BotMemoryResponse>(target) }
            .getOrElse { BotMemoryResponse(content = target["content"]?.str ?: target["profile"]?.str.orEmpty()) }
        return decoded.copy(content = decoded.content.ifBlank { decoded.profile })
    }

    suspend fun updateSharedUserMemory(content: String): BotMemoryResponse {
        val body = buildJsonObject { put("content", content) }
        val raw = requestRaw("PUT", "/local/memory", body.toString(), 20L)
        val elem = runCatching { json.parseToJsonElement(raw) }.getOrNull()
        val target = (elem as? JsonObject)?.let { it["memory"] as? JsonObject ?: it }
        return target?.let { runCatching { json.decodeFromJsonElement<BotMemoryResponse>(it) }.getOrNull() }
            ?: BotMemoryResponse(content = content, updatedAtMs = System.currentTimeMillis())
    }

    suspend fun createMemoryItem(
        scope: String = "agent",
        agentId: String? = null,
        category: String = "fact",
        content: String,
        title: String? = null,
        pinned: Boolean = false
    ): BotMemoryEntry {
        val body = buildJsonObject {
            put("scope", scope)
            if (scope == "agent" && !agentId.isNullOrBlank()) put("agentId", agentId)
            put("category", category)
            put("content", content)
            if (!title.isNullOrBlank()) put("title", title)
            put("pinned", pinned)
        }
        val raw = requestRaw("POST", "/local/memory/items", body.toString(), 20L)
        val obj = runCatching { json.parseToJsonElement(raw) }.getOrNull() as? JsonObject
        val target = obj?.get("item") as? JsonObject ?: obj
        return target?.let { runCatching { json.decodeFromJsonElement<BotMemoryEntry>(it) }.getOrNull() }
            ?: throw HostHttpException(500, "Invalid memory item response")
    }

    suspend fun updateMemoryItem(
        id: String,
        category: String? = null,
        status: String? = null,
        title: String? = null,
        content: String? = null,
        pinned: Boolean? = null
    ): BotMemoryEntry {
        val body = buildUpdateMemoryItemPayload(category, status, title, content, pinned)
        val raw = requestRaw("PATCH", "/local/memory/items/${encodeSegment(id)}", body.toString(), 20L)
        val obj = runCatching { json.parseToJsonElement(raw) }.getOrNull() as? JsonObject
        val target = obj?.get("item") as? JsonObject ?: obj
        return target?.let { runCatching { json.decodeFromJsonElement<BotMemoryEntry>(it) }.getOrNull() }
            ?: throw HostHttpException(500, "Invalid memory item response")
    }

    suspend fun deleteMemoryItem(id: String) {
        requestRaw("DELETE", "/local/memory/items/${encodeSegment(id)}", null, 20L)
    }

    suspend fun extractAgentMemory(agentId: String): MemoryExtractResponse {
        val raw = requestRaw("POST", "/local/agents/${encodeSegment(agentId)}/memory/extract", "{}", 45L)
        val obj = runCatching { json.parseToJsonElement(raw) }.getOrNull()
        return obj?.let { runCatching { json.decodeFromJsonElement<MemoryExtractResponse>(it) }.getOrNull() }
            ?: MemoryExtractResponse(ok = true)
    }

    suspend fun setAgentMemoryLearnEnabled(agentId: String, enabled: Boolean): Boolean {
        return updateAgentMemoryPolicy(agentId, learnEnabled = enabled).learnEnabled
    }

    suspend fun updateAgentMemoryPolicy(
        agentId: String,
        learnEnabled: Boolean? = null,
        sharedMemoryAccess: String? = null,
        externalProviderEnabled: Boolean? = null
    ): dev.rokbot.app.data.model.AgentMemoryPolicy {
        val body = buildUpdateAgentMemoryPolicyPayload(learnEnabled, sharedMemoryAccess, externalProviderEnabled)
        val raw = requestRaw("PATCH", "/local/agents/${encodeSegment(agentId)}/memory/settings", body.toString(), 20L)
        val obj = runCatching { json.parseToJsonElement(raw) }.getOrNull() as? JsonObject
        val polObj = obj?.get("policy") as? JsonObject
        if (polObj != null) {
            return runCatching { json.decodeFromJsonElement<dev.rokbot.app.data.model.AgentMemoryPolicy>(polObj) }
                .getOrElse {
                    dev.rokbot.app.data.model.AgentMemoryPolicy(
                        learnEnabled = obj["learnEnabled"]?.jsonPrimitive?.booleanOrNull ?: learnEnabled ?: false,
                        sharedMemoryAccess = sharedMemoryAccess ?: "read_write",
                        externalProviderEnabled = externalProviderEnabled ?: true
                    )
                }
        }
        return dev.rokbot.app.data.model.AgentMemoryPolicy(
            learnEnabled = obj?.get("learnEnabled")?.jsonPrimitive?.booleanOrNull ?: learnEnabled ?: false,
            sharedMemoryAccess = sharedMemoryAccess ?: "read_write",
            externalProviderEnabled = externalProviderEnabled ?: true
        )
    }

    suspend fun runMemoryDream(agentId: String? = null): MemoryDreamResponse {
        val body = buildJsonObject {
            put("force", true)
            if (!agentId.isNullOrBlank()) put("agentId", agentId)
        }
        val raw = requestRaw("POST", "/local/memory/dream", body.toString(), 60L)
        val obj = runCatching { json.parseToJsonElement(raw) }.getOrNull()
        return obj?.let { runCatching { json.decodeFromJsonElement<MemoryDreamResponse>(it) }.getOrNull() }
            ?: MemoryDreamResponse(ok = true)
    }

    suspend fun getAgentExchange(
        agentId: String,
        peerAgentId: String,
        limit: Int = 60,
        peerName: String = ""
    ): List<TranscriptEntry> {
        val boundedLimit = limit.coerceIn(1, 200)
        val raw = try {
            rpcRaw("getAgentExchange", buildJsonObject {
                put("id", agentId)
                put("agentId", agentId)
                put("peerAgentId", peerAgentId)
                put("limit", boundedLimit)
            })
        } catch (e: HostHttpException) {
            val msg = e.message.orEmpty()
            val isLegacyMissing = e.statusCode in setOf(400, 404, 405, 501) ||
                msg.contains("unknown gateway method", ignoreCase = true) ||
                msg.contains("unknown-method", ignoreCase = true)
            if (!isLegacyMissing) throw e
            return fetchAgentExchangeFromTranscripts(
                agentId = agentId,
                peerAgentId = peerAgentId,
                peerName = peerName,
                limit = boundedLimit
            )
        }
        if (raw.isBlank() || raw.trim() == "null") return emptyList()
        val elem = runCatching { json.parseToJsonElement(raw) }.getOrNull() ?: return emptyList()
        val arr = when (elem) {
            is JsonArray -> elem
            is JsonObject -> (elem["entries"] as? JsonArray)
                ?: (elem["exchange"] as? JsonArray)
                ?: (elem["items"] as? JsonArray)
                ?: (elem["messages"] as? JsonArray)
                ?: JsonArray(emptyList())
            else -> JsonArray(emptyList())
        }
        return arr.mapNotNull { runCatching { json.decodeFromJsonElement<TranscriptEntry>(it) }.getOrNull() }
    }

    private suspend fun fetchTranscriptEntriesForExchange(agentId: String, fetchLimit: Int): List<TranscriptEntry> {
        val tail = runCatching { getAgentTranscriptTail(agentId, limit = fetchLimit).entries }.getOrDefault(emptyList())
        if (tail.isNotEmpty()) return tail
        val window = runCatching { getAgentTranscriptWindow(agentId, limit = fetchLimit).entries }.getOrDefault(emptyList())
        if (window.isNotEmpty()) return window
        return runCatching { getAgentTranscript(agentId).entries }.getOrDefault(emptyList())
    }

    private suspend fun fetchAgentExchangeFromTranscripts(
        agentId: String,
        peerAgentId: String,
        peerName: String,
        limit: Int
    ): List<TranscriptEntry> {
        val fetchLimit = maxOf(limit * 4, 200)
        val selfEntries = fetchTranscriptEntriesForExchange(agentId, fetchLimit)
        val selfMatched = dev.rokbot.app.data.repo.TranscriptNormalizer.filterAgentExchangeEntries(
            entries = selfEntries,
            selfAgentId = agentId,
            peerAgentId = peerAgentId,
            peerName = peerName,
            fromPeerPerspective = false
        )
        if (selfMatched.isNotEmpty()) {
            return selfMatched.takeLast(limit)
        }
        if (peerAgentId.isNotBlank() && peerAgentId != agentId) {
            val peerEntries = fetchTranscriptEntriesForExchange(peerAgentId, maxOf(limit * 3, 150))
            val peerMatched = dev.rokbot.app.data.repo.TranscriptNormalizer.filterAgentExchangeEntries(
                entries = peerEntries,
                selfAgentId = agentId,
                peerAgentId = peerAgentId,
                peerName = peerName,
                fromPeerPerspective = true
            ).map { entry ->
                dev.rokbot.app.data.repo.TranscriptNormalizer.normalizeExchangeEntryFromPeerPerspective(
                    entry = entry,
                    selfAgentId = agentId,
                    peerAgentId = peerAgentId,
                    peerName = peerName
                )
            }
            if (peerMatched.isNotEmpty()) {
                return peerMatched.takeLast(limit)
            }
        }
        return emptyList()
    }

    suspend fun deleteAgentAutomation(agentId: String, automationId: String) {
        rpcUnit("deleteAgentAutomation", buildJsonObject {
            put("id", agentId)
            put("automationId", automationId)
        })
    }

    suspend fun getAgentWorkflows(agentId: String): List<WorkflowItem> {
        return rpc("getAgentWorkflows", buildJsonObject { put("id", agentId) })
    }

    suspend fun listAgentSkills(agentId: String): List<SkillItem> {
        val raw = runCatching { getRaw("/local/skills?agentId=${encodeSegment(agentId)}") }.getOrNull()
        if (raw != null) {
            val elem = json.parseToJsonElement(raw)
            val arr = when (elem) {
                is JsonArray -> elem
                is JsonObject -> elem["items"] as? JsonArray ?: elem["skills"] as? JsonArray ?: JsonArray(emptyList())
                else -> JsonArray(emptyList())
            }
            val parsed = arr.mapNotNull { runCatching { json.decodeFromJsonElement<SkillItem>(it) }.getOrNull() }
            if (parsed.isNotEmpty()) return parsed
        }
        val workflows = runCatching { getAgentWorkflows(agentId) }.getOrDefault(emptyList())
        return workflows.map {
            SkillItem(
                id = it.id,
                name = it.name,
                description = it.description,
                publishedByCurrentUser = it.publishedByCurrentUser
            )
        }
    }

    suspend fun updateSkillContent(agentId: String, skillId: String, name: String, content: String): Boolean {
        val patchOk = runCatching {
            requestRaw("PUT", "/local/skills/${encodeSegment(skillId)}", buildJsonObject {
                put("agentId", agentId)
                put("name", name)
                put("content", content)
            }.toString(), 20L)
        }.isSuccess
        if (patchOk) return true
        return runCatching {
            rpcUnit("createAgentWorkflow", buildJsonObject {
                put("id", agentId)
                put("name", name)
                put("content", content)
            })
        }.isSuccess
    }

    suspend fun getSkillRevisions(skillId: String): List<SkillRevision> {
        val raw = runCatching { getRaw("/local/skills/${encodeSegment(skillId)}/revisions") }.getOrNull()
            ?: return emptyList()
        val elem = json.parseToJsonElement(raw)
        val arr = when (elem) {
            is JsonArray -> elem
            is JsonObject -> elem["revisions"] as? JsonArray ?: elem["items"] as? JsonArray ?: JsonArray(emptyList())
            else -> JsonArray(emptyList())
        }
        return arr.mapNotNull { runCatching { json.decodeFromJsonElement<SkillRevision>(it) }.getOrNull() }
    }

    suspend fun restoreSkillRevision(skillId: String, revisionId: String): Boolean {
        return runCatching {
            postJsonRaw("/local/skills/${encodeSegment(skillId)}/restore", buildJsonObject {
                put("revisionId", revisionId)
            })
        }.isSuccess
    }

    suspend fun getModelSummary(): ModelSummaryResponse {
        return try {
            getJson("/local/model/summary")
        } catch (e: HostHttpException) {
            if (e.statusCode == 404 || e.statusCode == 405 || e.statusCode == 501) {
                val rawResp = getModelConfigRaw() ?: return ModelSummaryResponse(ok = false)
                synthesizeModelSummaryFromLegacy(rawResp, json)
            } else {
                throw e
            }
        }
    }

    suspend fun refreshModelOAuth(
        profileId: String?,
        providerId: String? = null
    ): Boolean {
        val body = buildRefreshModelOAuthPayload(profileId = profileId, providerId = providerId)
        val raw = postJsonRaw("/local/model/oauth/refresh", body)
        if (raw.isBlank()) return true
        val parsedOk = runCatching {
            json.parseToJsonElement(raw).jsonObject["ok"]?.jsonPrimitive?.booleanOrNull
        }.getOrNull()
        return parsedOk != false
    }

    suspend fun switchBotModelRoute(
        agentId: String,
        profileId: String?,
        effort: String? = null
    ): SetBotModelRouteResponse {
        val body = buildJsonObject {
            if (profileId.isNullOrBlank()) {
                put("profileId", JsonNull)
            } else {
                put("profileId", profileId)
            }
            if (!effort.isNullOrBlank()) {
                put("effort", effort)
            }
        }
        return try {
            postJson("/local/agents/${encodeSegment(agentId)}/model", body)
        } catch (e: HostHttpException) {
            if (e.statusCode != 404 && e.statusCode != 405 && e.statusCode != 501) throw e
            val rawResp = getModelConfigRaw() ?: throw e
            val currentCfg = rawResp["config"] as? JsonObject ?: rawResp
            val providers = currentCfg["providers"] as? JsonArray ?: JsonArray(emptyList())
            val profiles = currentCfg["profiles"] as? JsonArray ?: JsonArray(emptyList())
            val existingBotRoutes = (currentCfg["botRoutes"] as? JsonObject)?.toMutableMap() ?: mutableMapOf()
            var nextRouteObj: JsonObject? = null
            var nextRouteModel: RouteInfo? = null
            if (profileId.isNullOrBlank()) {
                existingBotRoutes.remove(agentId)
            } else {
                val existing = existingBotRoutes[agentId] as? JsonObject
                val coercedEffort = coerceLegacyEffort(
                    profileId = profileId,
                    requestedEffort = effort ?: existing?.get("effort")?.str,
                    profiles = profiles
                )
                val fallbacks = existing?.get("fallbacks") as? JsonArray ?: JsonArray(emptyList())
                nextRouteObj = buildJsonObject {
                    put("profileId", profileId)
                    put("effort", coercedEffort)
                    put("fallbacks", fallbacks)
                }
                existingBotRoutes[agentId] = nextRouteObj
                nextRouteModel = runCatching { json.decodeFromJsonElement<RouteInfo>(nextRouteObj) }.getOrNull()
            }
            val isMemberScope = rawResp["scope"]?.str.equals("member", ignoreCase = true)
            val saveBody = if (isMemberScope) {
                buildJsonObject { put("botRoutes", JsonObject(existingBotRoutes)) }
            } else {
                buildJsonObject {
                    put("version", currentCfg["version"]?.intVal ?: 1)
                    put("providers", providers)
                    put("profiles", profiles)
                    currentCfg["defaultRoute"]?.let { put("defaultRoute", it) }
                    put("botRoutes", JsonObject(existingBotRoutes))
                    currentCfg["botVoiceRoutes"]?.let { put("botVoiceRoutes", it) }
                    currentCfg["scenarioRoutes"]?.let { put("scenarioRoutes", it) }
                    currentCfg["adaptiveRouting"]?.let { put("adaptiveRouting", it) }
                    if (rawResp["routingMigrated"]?.boolVal == true) {
                        put("migrateLegacyRouting", true)
                    }
                }
            }
            val saved = putJson<JsonElement>("/local/model", saveBody) as? JsonObject
            val rev = (saved?.get("reload") as? JsonObject)?.get("revision")?.str
                ?: (rawResp["reload"] as? JsonObject)?.get("revision")?.str
                ?: "0"
            SetBotModelRouteResponse(
                ok = true,
                agentId = agentId,
                applied = "next_turn",
                wasBusy = false,
                route = nextRouteModel,
                revision = rev
            )
        }
    }

    suspend fun switchBotVoiceModelRoute(
        agentId: String,
        profileId: String?,
        effort: String? = null
    ): SetBotVoiceModelRouteResponse {
        val body = buildJsonObject {
            if (profileId.isNullOrBlank()) {
                put("profileId", JsonNull)
            } else {
                put("profileId", profileId)
            }
            if (!effort.isNullOrBlank()) {
                put("effort", effort)
            }
        }
        return try {
            postJson("/local/agents/${encodeSegment(agentId)}/voice-model", body)
        } catch (e: HostHttpException) {
            if (e.statusCode != 404 && e.statusCode != 405 && e.statusCode != 501) throw e
            val rawResp = getModelConfigRaw() ?: throw e
            val currentCfg = rawResp["config"] as? JsonObject ?: rawResp
            val providers = currentCfg["providers"] as? JsonArray ?: JsonArray(emptyList())
            val profiles = currentCfg["profiles"] as? JsonArray ?: JsonArray(emptyList())
            val existingVoiceRoutes = (currentCfg["botVoiceRoutes"] as? JsonObject)?.toMutableMap() ?: mutableMapOf()
            var nextRouteObj: JsonObject? = null
            var nextRouteModel: RouteInfo? = null
            if (profileId.isNullOrBlank()) {
                existingVoiceRoutes.remove(agentId)
            } else {
                val existing = existingVoiceRoutes[agentId] as? JsonObject
                val coercedEffort = coerceLegacyEffort(
                    profileId = profileId,
                    requestedEffort = effort ?: existing?.get("effort")?.str,
                    profiles = profiles
                )
                nextRouteObj = buildJsonObject {
                    put("profileId", profileId)
                    put("effort", coercedEffort)
                }
                existingVoiceRoutes[agentId] = nextRouteObj
                nextRouteModel = runCatching { json.decodeFromJsonElement<RouteInfo>(nextRouteObj) }.getOrNull()
            }
            val saveBody = buildJsonObject {
                put("version", currentCfg["version"]?.intVal ?: 1)
                put("providers", providers)
                put("profiles", profiles)
                currentCfg["defaultRoute"]?.let { put("defaultRoute", it) }
                currentCfg["botRoutes"]?.let { put("botRoutes", it) }
                put("botVoiceRoutes", JsonObject(existingVoiceRoutes))
                currentCfg["scenarioRoutes"]?.let { put("scenarioRoutes", it) }
                currentCfg["adaptiveRouting"]?.let { put("adaptiveRouting", it) }
                if (rawResp["routingMigrated"]?.boolVal == true) {
                    put("migrateLegacyRouting", true)
                }
            }
            val saved = putJson<JsonElement>("/local/model", saveBody) as? JsonObject
            val rev = (saved?.get("reload") as? JsonObject)?.get("revision")?.str
                ?: (rawResp["reload"] as? JsonObject)?.get("revision")?.str
                ?: "0"
            SetBotVoiceModelRouteResponse(
                ok = true,
                agentId = agentId,
                route = nextRouteModel,
                revision = rev
            )
        }
    }

    suspend fun switchDefaultModelRoute(
        profileId: String?,
        effort: String? = null
    ): SetDefaultModelRouteResponse {
        val body = buildJsonObject {
            if (profileId.isNullOrBlank()) {
                put("profileId", JsonNull)
            } else {
                put("profileId", profileId)
            }
            if (!effort.isNullOrBlank()) {
                put("effort", effort)
            }
        }
        return try {
            postJson("/local/model/default-route", body)
        } catch (e: HostHttpException) {
            if (e.statusCode != 404 && e.statusCode != 405 && e.statusCode != 501) throw e
            val rawResp = getModelConfigRaw() ?: throw e
            val currentCfg = rawResp["config"] as? JsonObject ?: rawResp
            val providers = currentCfg["providers"] as? JsonArray ?: JsonArray(emptyList())
            val profiles = currentCfg["profiles"] as? JsonArray ?: JsonArray(emptyList())
            var nextDefaultObj: JsonObject? = null
            var nextDefaultModel: RouteInfo? = null
            if (!profileId.isNullOrBlank()) {
                val existing = currentCfg["defaultRoute"] as? JsonObject
                val coercedEffort = coerceLegacyEffort(
                    profileId = profileId,
                    requestedEffort = effort ?: existing?.get("effort")?.str,
                    profiles = profiles
                )
                val fallbacks = existing?.get("fallbacks") as? JsonArray ?: JsonArray(emptyList())
                nextDefaultObj = buildJsonObject {
                    put("profileId", profileId)
                    put("effort", coercedEffort)
                    put("fallbacks", fallbacks)
                }
                nextDefaultModel = runCatching { json.decodeFromJsonElement<RouteInfo>(nextDefaultObj) }.getOrNull()
            }
            val isMemberScope = rawResp["scope"]?.str.equals("member", ignoreCase = true)
            val saveBody = if (isMemberScope) {
                buildJsonObject {
                    put("userDefaultRoute", nextDefaultObj ?: JsonNull)
                }
            } else {
                buildJsonObject {
                    put("version", currentCfg["version"]?.intVal ?: 1)
                    put("providers", providers)
                    put("profiles", profiles)
                    put("defaultRoute", nextDefaultObj ?: JsonNull)
                    currentCfg["botRoutes"]?.let { put("botRoutes", it) }
                    currentCfg["botVoiceRoutes"]?.let { put("botVoiceRoutes", it) }
                    currentCfg["scenarioRoutes"]?.let { put("scenarioRoutes", it) }
                    currentCfg["adaptiveRouting"]?.let { put("adaptiveRouting", it) }
                    if (rawResp["routingMigrated"]?.boolVal == true) {
                        put("migrateLegacyRouting", true)
                    }
                }
            }
            val saved = putJson<JsonElement>("/local/model", saveBody) as? JsonObject
            val rev = (saved?.get("reload") as? JsonObject)?.get("revision")?.str
                ?: (rawResp["reload"] as? JsonObject)?.get("revision")?.str
                ?: "0"
            SetDefaultModelRouteResponse(
                ok = true,
                defaultRoute = nextDefaultModel,
                revision = rev
            )
        }
    }

    suspend fun getModelConfigRaw(): JsonObject? {
        return runCatching { json.parseToJsonElement(getRaw("/local/model")).jsonObject }.getOrNull()
    }

    suspend fun setBotModelRoute(agentId: String, profileId: String?, effort: String = "default"): Boolean {
        return runCatching {
            switchBotModelRoute(agentId, profileId, effort)
        }.isSuccess
    }

    suspend fun getContextInspection(agentId: String): ContextInspectionResponse {
        return getJson("/local/context/${encodeSegment(agentId)}?includeItems=0")
    }

    suspend fun compactContext(agentId: String): JsonObject {
        return postJson("/local/context/${encodeSegment(agentId)}/compact", buildJsonObject { put("force", true) })
    }

    suspend fun getModelConfig(): ModelGetResponse {
        return try {
            getJson("/local/model")
        } catch (e: HostHttpException) {
            if (e.statusCode == 404 || e.statusCode == 405 || e.statusCode == 501) {
                ModelGetResponse(ok = false)
            } else {
                throw e
            }
        }
    }

    suspend fun getProfile(): ProfileResponse {
        val raw = getRaw("/local/profile")
        val elem = json.parseToJsonElement(raw)
        val target = (elem as? JsonObject)?.get("profile") ?: elem
        return json.decodeFromJsonElement(target)
    }

    suspend fun updateProfile(
        displayName: String? = null,
        avatarDataUrl: String? = null,
        includeAvatarNull: Boolean = false
    ): ProfileResponse {
        val raw = requestRaw("PUT", "/local/profile", buildJsonObject {
            if (displayName != null) put("displayName", displayName)
            if (avatarDataUrl != null) {
                put("avatarDataUrl", avatarDataUrl)
            } else if (includeAvatarNull) {
                put("avatarDataUrl", JsonNull)
            }
        }.toString(), 30L)
        val elem = json.parseToJsonElement(raw)
        val target = (elem as? JsonObject)?.get("profile") ?: elem
        return json.decodeFromJsonElement(target)
    }

    suspend fun deleteProfileAvatar(): ProfileResponse {
        return try {
            val raw = requestRaw("DELETE", "/local/profile/avatar", null, 20L)
            val elem = json.parseToJsonElement(raw)
            val target = (elem as? JsonObject)?.get("profile") ?: elem
            json.decodeFromJsonElement(target)
        } catch (e: HostHttpException) {
            if (e.statusCode == 404 || e.statusCode == 405 || e.statusCode == 501) {
                updateProfile(displayName = null, avatarDataUrl = null, includeAvatarNull = true)
            } else {
                throw e
            }
        }
    }

    suspend fun generateAvatar(prompt: String, agentId: String? = null): AvatarGenerateResponse {
        val trimmed = prompt.trim()
        return postJson<AvatarGenerateResponse>(
            "/local/avatar/generate",
            buildJsonObject {
                put("subject", trimmed)
                put("prompt", trimmed)
                put("aspectRatio", "1:1")
                if (!agentId.isNullOrBlank()) put("agentId", agentId)
            },
            timeoutSeconds = 200L
        ).normalized()
    }

    // ---- Library Pins & Docs ----

    suspend fun listLibraryPins(agentId: String): List<LibraryPin> {
        val raw = getRaw("/local/library/pins?agentId=${encodeSegment(agentId)}")
        val elem = json.parseToJsonElement(raw)
        val arr = when (elem) {
            is JsonArray -> elem
            is JsonObject -> elem["pins"] as? JsonArray ?: elem["items"] as? JsonArray ?: JsonArray(emptyList())
            else -> JsonArray(emptyList())
        }
        return arr.mapNotNull { runCatching { json.decodeFromJsonElement<LibraryPin>(it) }.getOrNull() }
    }

    suspend fun setLibraryPin(
        agentId: String,
        targetKind: String,
        targetId: String,
        pinned: Boolean,
        title: String? = null,
        subtitle: String? = null
    ): LibraryPinsResponse {
        return putJson("/local/library/pins", buildJsonObject {
            put("agentId", agentId)
            put("targetKind", targetKind)
            put("targetId", targetId)
            put("pinned", pinned)
            if (!title.isNullOrBlank()) put("title", title)
            if (!subtitle.isNullOrBlank()) put("subtitle", subtitle)
        })
    }

    suspend fun deleteLibraryPin(pinId: String) {
        requestRaw("DELETE", "/local/library/pins/${encodeSegment(pinId)}", null, 20L)
    }

    suspend fun listLibraryDocs(agentId: String): List<LibraryDoc> {
        val raw = getRaw("/local/docs?agentId=${encodeSegment(agentId)}")
        val elem = json.parseToJsonElement(raw)
        val arr = when (elem) {
            is JsonArray -> elem
            is JsonObject -> elem["docs"] as? JsonArray ?: elem["items"] as? JsonArray ?: JsonArray(emptyList())
            else -> JsonArray(emptyList())
        }
        return arr.mapNotNull { runCatching { json.decodeFromJsonElement<LibraryDoc>(it) }.getOrNull() }
    }

    suspend fun getLibraryDoc(docId: String): LibraryDoc? {
        val raw = getRaw("/local/docs/${encodeSegment(docId)}")
        val elem = json.parseToJsonElement(raw)
        val target = (elem as? JsonObject)?.get("doc") ?: elem
        return runCatching { json.decodeFromJsonElement<LibraryDoc>(target) }.getOrNull()
    }

    suspend fun createLibraryDoc(
        agentId: String,
        title: String,
        content: String,
        format: String = "markdown"
    ): LibraryDoc? {
        val res = postJson<LibraryDocResponse>("/local/docs", buildJsonObject {
            put("agentId", agentId)
            put("title", title)
            put("content", content)
            put("format", format)
        })
        return res.doc
    }

    suspend fun updateLibraryDoc(
        docId: String,
        title: String? = null,
        content: String? = null
    ): LibraryDoc? {
        val res = putJson<LibraryDocResponse>("/local/docs/${encodeSegment(docId)}", buildJsonObject {
            if (title != null) put("title", title)
            if (content != null) put("content", content)
        })
        return res.doc
    }

    suspend fun deleteLibraryDoc(docId: String) {
        requestRaw("DELETE", "/local/docs/${encodeSegment(docId)}", null, 20L)
    }

    suspend fun listLibraryFiles(agentId: String): LocalFilesResponse {
        return getJson("/local/files?agentId=${encodeSegment(agentId)}")
    }

    suspend fun uploadLibraryFile(
        agentId: String,
        name: String,
        contentType: String,
        bytes: ByteArray
    ): LocalFileItem {
        val b64 = Base64.encodeToString(bytes, Base64.NO_WRAP)
        val raw = postJsonRaw(
            "/local/files",
            buildJsonObject {
                put("agentId", agentId)
                put("name", name)
                put("contentType", contentType.ifBlank { "application/octet-stream" })
                put("bytesBase64", b64)
            },
            timeoutSeconds = 60L
        )
        val elem = runCatching { json.parseToJsonElement(raw) }.getOrNull()
        val obj = (elem as? JsonObject)?.let { it["file"] as? JsonObject ?: it }
        return obj?.let { runCatching { json.decodeFromJsonElement<LocalFileItem>(it) }.getOrNull() }
            ?: LocalFileItem(name = name, sizeBytes = bytes.size.toLong(), contentType = contentType)
    }

    suspend fun deleteLibraryFile(agentId: String, name: String) {
        requestRaw(
            "DELETE",
            "/local/files",
            buildJsonObject {
                put("agentId", agentId)
                put("name", name)
            }.toString(),
            20L
        )
    }

    fun libraryFileContentUrl(gatewayUrl: String, agentId: String, name: String): String {
        val base = gatewayUrl.trimEnd('/')
        return "$base/local/files/content?agentId=${encodeSegment(agentId)}&name=${encodeSegment(name)}"
    }

    suspend fun getComputers(): ComputersListResponse = getJson("/local/computers")

    suspend fun getUsageReportJson(pathAndQuery: String): JsonObject {
        val raw = getRaw(pathAndQuery)
        return json.parseToJsonElement(raw).jsonObject
    }

    suspend fun getUsageReportText(pathAndQuery: String): String = getRaw(pathAndQuery)

    suspend fun startConnectorOAuth(connectorId: String, accountKey: String? = null): JsonObject {
        return postJson(
            "/local/connectors/${encodeSegment(connectorId)}/authorize",
            buildJsonObject {
                put("returnTo", "client")
                if (!accountKey.isNullOrBlank()) put("accountKey", accountKey)
            }
        )
    }

    // ---- Audio & Realtime Voice ----

    suspend fun transcribeAudio(audioBytes: ByteArray, mimeType: String = "audio/wav", language: String? = null): AudioTranscriptionResponse {
        val b64 = Base64.encodeToString(audioBytes, Base64.NO_WRAP)
        return postJson(
            "/local/audio/transcriptions",
            buildJsonObject {
                put("audioBase64", b64)
                put("mimeType", mimeType)
                if (!language.isNullOrBlank()) put("language", language)
            },
            timeoutSeconds = 125L
        )
    }

    suspend fun synthesizeSpeech(text: String, voiceId: String? = null, agentId: String? = null): Pair<ByteArray, String> =
        withContext(Dispatchers.IO) {
            val base = resolveGatewayUrl()?.trimEnd('/') ?: throw HostHttpException(0, "Not paired")
            val token = tokenProvider?.invoke() ?: Storage.getToken(context) ?: throw HostHttpException(401, "Missing token")
            val payload = buildJsonObject {
                put("text", text)
                if (!voiceId.isNullOrBlank()) put("voiceId", voiceId)
                if (!agentId.isNullOrBlank()) put("agentId", agentId)
            }.toString()
            val req = Request.Builder()
                .url("$base/local/audio/speech")
                .header("Authorization", "Bearer $token")
                .post(payload.toRequestBody(jsonMediaType))
                .build()
            okHttpClient.newBuilder().readTimeout(60, TimeUnit.SECONDS).build().newCall(req).execute().use { resp ->
                if (!resp.isSuccessful) {
                    val errStr = resp.body?.string().orEmpty()
                    throw HostHttpException(resp.code, parseErrorMessage(resp.code, errStr))
                }
                val contentType = resp.header("Content-Type") ?: "audio/mpeg"
                val raw = resp.body?.bytes() ?: ByteArray(0)
                if (contentType.contains("application/json", ignoreCase = true)) {
                    val parsed = json.decodeFromString<AudioSpeechJsonResponse>(String(raw, StandardCharsets.UTF_8))
                    Base64.decode(parsed.audio, Base64.DEFAULT) to parsed.mimeType
                } else {
                    raw to contentType
                }
            }
        }

    suspend fun resolveAuthenticatedStreamSpec(rawUrl: String): StreamRequestSpec? {
        val trimmed = rawUrl.trim()
        if (trimmed.isEmpty()) return null
        val base = resolveGatewayUrl()?.trimEnd('/')
        val token = tokenProvider?.invoke() ?: Storage.getToken(context)
        val fullUrl = when {
            trimmed.startsWith("http://", ignoreCase = true) || trimmed.startsWith("https://", ignoreCase = true) -> trimmed
            base.isNullOrBlank() -> return null
            trimmed.startsWith("/") -> "$base$trimmed"
            else -> "$base/$trimmed"
        }
        val allowedOrigins = if (gatewayUrlProvider != null) {
            listOfNotNull(base?.takeIf { it.isNotBlank() })
        } else {
            CoilImageAuthPolicy.pairedAllowedOrigins(context, base, liveGatewayUrl.value)
        }
        val headers = buildAuthenticatedStreamHeaders(
            targetUrl = fullUrl,
            token = token,
            allowedOrigins = allowedOrigins,
            isKnownTailcatLoopback = { url ->
                gatewayUrlProvider == null && CoilImageAuthPolicy.isKnownTailcatLoopback(context, url)
            }
        )
        return StreamRequestSpec(fullUrl, headers)
    }

    suspend fun createSpeechStreamSpec(
        text: String,
        voiceId: String? = null,
        agentId: String? = null
    ): StreamRequestSpec? = withContext(Dispatchers.IO) {
        try {
            val resp: AudioStreamTicketResponse = postJson(
                "/local/audio/speech/stream",
                buildJsonObject {
                    put("text", text)
                    if (!voiceId.isNullOrBlank()) put("voiceId", voiceId)
                    if (!agentId.isNullOrBlank()) put("agentId", agentId)
                },
                timeoutSeconds = 30L
            )
            if (resp.streamUrl.isBlank()) return@withContext null
            resolveAuthenticatedStreamSpec(resp.streamUrl)
        } catch (e: HostHttpException) {
            if (e.statusCode == 404 || e.statusCode == 405 || e.statusCode == 501) {
                null
            } else {
                throw e
            }
        }
    }

    suspend fun createVoiceSession(
        agentId: String,
        voiceId: String? = null,
        speed: Float? = null,
        incomingCallId: String? = null
    ): VoiceSessionResponse {
        val cleanVoiceId = voiceId?.trim()?.takeIf { it.isNotEmpty() }
        val nonDefaultSpeed = speed?.takeIf { it in 0.5f..2.0f }
        val cleanIncomingId = incomingCallId?.trim()?.takeIf { it.isNotEmpty() }
        return postJson("/local/voice/session", buildJsonObject {
            put("agentId", agentId)
            put("audioProcessing", "native-aec-v1")
            if (cleanIncomingId != null) put("incomingCallId", cleanIncomingId)
            if (cleanVoiceId != null || nonDefaultSpeed != null) {
                putJsonObject("voice") {
                    if (cleanVoiceId != null) put("id", cleanVoiceId)
                    if (nonDefaultSpeed != null) put("speed", nonDefaultSpeed)
                }
            }
        })
    }

    suspend fun getActiveIncomingCall(): IncomingVoiceCallEvent? {
        val raw = runCatching { requestRaw("GET", "/local/voice/incoming", null, 15L) }.getOrNull() ?: return null
        val root = runCatching { json.parseToJsonElement(raw).jsonObject }.getOrNull() ?: return null
        val obj = root["call"] as? JsonObject ?: return null
        val status = obj["status"]?.jsonPrimitive?.contentOrNull
        if (status != "ringing") return null
        val callId = obj["callId"]?.jsonPrimitive?.contentOrNull?.takeIf { it.isNotBlank() } ?: return null
        val agentId = obj["agentId"]?.jsonPrimitive?.contentOrNull?.takeIf { it.isNotBlank() } ?: return null
        val nowMs = System.currentTimeMillis()
        return IncomingVoiceCallEvent(
            callId = callId,
            agentId = agentId,
            agentName = obj["agentName"]?.jsonPrimitive?.contentOrNull,
            agentTitle = obj["agentTitle"]?.jsonPrimitive?.contentOrNull,
            avatarColor = obj["avatarColor"]?.jsonPrimitive?.contentOrNull,
            avatarShape = obj["avatarShape"]?.jsonPrimitive?.contentOrNull,
            avatarStyle = obj["avatarStyle"]?.jsonPrimitive?.contentOrNull,
            avatarUrl = obj["avatarUrl"]?.jsonPrimitive?.contentOrNull,
            reason = obj["reason"]?.jsonPrimitive?.contentOrNull,
            openingLine = obj["openingLine"]?.jsonPrimitive?.contentOrNull,
            urgent = obj["urgent"]?.jsonPrimitive?.booleanOrNull ?: false,
            createdAtMs = obj["createdAtMs"]?.jsonPrimitive?.longOrNull ?: nowMs,
            expiresAtMs = obj["expiresAtMs"]?.jsonPrimitive?.longOrNull ?: (nowMs + 45_000L)
        )
    }

    suspend fun respondIncomingCall(callId: String, action: String): Boolean = runCatching {
        requestRaw(
            "POST",
            "/local/voice/incoming/${java.net.URLEncoder.encode(callId, "UTF-8")}/respond",
            buildJsonObject { put("action", action) }.toString(),
            15L
        )
        true
    }.getOrDefault(false)

    suspend fun getVoiceOptions(): VoiceOptionsResponse = getJson("/local/voice/options")

    suspend fun setVoicePreference(
        agentId: String,
        voiceId: String?,
        speed: Float?
    ): VoicePreferenceResponse {
        val cleanVoiceId = voiceId?.trim()?.takeIf { it.isNotEmpty() }
        val raw = requestRaw("PUT", "/local/voice/preference", buildJsonObject {
            put("agentId", agentId)
            putJsonObject("voice") {
                if (cleanVoiceId != null) put("id", cleanVoiceId) else put("id", "")
                if (speed != null) put("speed", speed)
            }
        }.toString(), 20L)
        return runCatching { json.decodeFromString<VoicePreferenceResponse>(raw) }
            .getOrDefault(VoicePreferenceResponse(ok = true, applied = false))
    }

    suspend fun replayVoiceTurn(
        agentId: String,
        speaker: String,
        text: String,
        voiceId: String? = null,
        speed: Float? = null,
        callId: String? = null
    ): VoiceReplayResponse {
        val cleanVoiceId = voiceId?.trim()?.takeIf { it.isNotEmpty() }
        return postJson("/local/voice/replay", buildJsonObject {
            put("agentId", agentId)
            put("speaker", speaker)
            put("text", text.trim())
            if (!callId.isNullOrBlank()) put("callId", callId)
            if (cleanVoiceId != null || speed != null) {
                putJsonObject("voice") {
                    if (cleanVoiceId != null) put("id", cleanVoiceId)
                    if (speed != null) put("speed", speed)
                }
            }
        }, timeoutSeconds = 60L)
    }

    suspend fun createVoiceReplayStreamSpec(
        agentId: String,
        speaker: String,
        text: String,
        voiceId: String? = null,
        speed: Float? = null,
        callId: String? = null
    ): Pair<StreamRequestSpec, AudioStreamTicketResponse>? = withContext(Dispatchers.IO) {
        val cleanVoiceId = voiceId?.trim()?.takeIf { it.isNotEmpty() }
        try {
            val resp: AudioStreamTicketResponse = postJson(
                "/local/voice/replay/stream",
                buildJsonObject {
                    put("agentId", agentId)
                    put("speaker", speaker)
                    put("text", text.trim())
                    if (!callId.isNullOrBlank()) put("callId", callId)
                    if (cleanVoiceId != null || speed != null) {
                        putJsonObject("voice") {
                            if (cleanVoiceId != null) put("id", cleanVoiceId)
                            if (speed != null) put("speed", speed)
                        }
                    }
                },
                timeoutSeconds = 60L
            )
            if (resp.streamUrl.isBlank()) return@withContext null
            val spec = resolveAuthenticatedStreamSpec(resp.streamUrl) ?: return@withContext null
            spec to resp
        } catch (e: HostHttpException) {
            val msg = e.message.orEmpty()
            val isCacheExpired = e.statusCode == 404 &&
                (msg.contains("cache_expired", ignoreCase = true) || msg.contains("expired", ignoreCase = true))
            if (isCacheExpired && speaker.equals("user", ignoreCase = true)) {
                throw e
            }
            if (e.statusCode == 404 || e.statusCode == 405 || e.statusCode == 501) {
                null
            } else {
                throw e
            }
        }
    }

    suspend fun retryVoiceMemo(agentId: String, entryId: String): Boolean {
        val raw = requestRaw("POST", "/local/voice/memo/retry", buildJsonObject {
            put("agentId", agentId)
            put("entryId", entryId)
        }.toString(), 30L)
        return runCatching {
            val obj = json.parseToJsonElement(raw) as? JsonObject
            obj?.get("ok")?.jsonPrimitive?.booleanOrNull ?: true
        }.getOrDefault(true)
    }

    suspend fun getVoiceCall(
        agentId: String,
        callId: String? = null
    ): VoiceCallRecord? {
        val raw = postJsonRaw("/api/getVoiceCall", buildJsonObject {
            put("id", agentId)
            if (!callId.isNullOrBlank()) put("callId", callId)
        })
        return parseVoiceCallResponse(raw, callId)
    }

    suspend fun recordVoiceCall(
        agentId: String,
        callId: String? = null,
        startedAtMs: Long,
        endedAtMs: Long,
        durationMs: Long,
        turns: List<VoiceCallTurn> = emptyList(),
        summary: String? = null,
        ending: String? = null
    ): RecordVoiceCallResponse {
        return rpc("recordVoiceCall", buildJsonObject {
            put("id", agentId)
            put("agentId", agentId)
            if (!callId.isNullOrBlank()) put("callId", callId)
            put("startedAtMs", startedAtMs)
            put("endedAtMs", endedAtMs)
            put("durationMs", durationMs)
            if (!summary.isNullOrBlank()) put("summary", summary)
            if (!ending.isNullOrBlank()) put("ending", ending)
            if (turns.isNotEmpty()) {
                putJsonArray("turns") {
                    turns.forEach { t ->
                        addJsonObject {
                            if (t.id.isNotBlank()) put("id", t.id)
                            put("speaker", t.speaker)
                            put("text", t.text)
                            put("atMs", t.effectiveTimestampMs)
                            put("timestampMs", t.effectiveTimestampMs)
                        }
                    }
                }
            }
        })
    }

    suspend fun submitVoiceCallFeedback(
        agentId: String,
        callId: String? = null,
        rating: String,
        comment: String? = null,
        durationMs: Long = 0L
    ): Boolean {
        return runCatching {
            postJsonRaw(
                "/local/voice/feedback",
                buildJsonObject {
                    put("agentId", agentId)
                    if (!callId.isNullOrBlank()) put("callId", callId)
                    put("rating", rating)
                    if (!comment.isNullOrBlank()) put("comment", comment.trim())
                    put("durationMs", durationMs)
                }
            )
            true
        }.getOrDefault(false)
    }

    // ---- Probe & Connectors ----

    suspend fun probeHealth(baseUrl: String): Result<HealthResponse> = withContext(Dispatchers.IO) {
        runCatching {
            val clean = baseUrl.trim().trimEnd('/')
            val req = Request.Builder().url("$clean/health").get().build()
            okHttpClient.newBuilder()
                .connectTimeout(4, TimeUnit.SECONDS)
                .readTimeout(4, TimeUnit.SECONDS)
                .build()
                .newCall(req)
                .execute()
                .use { resp ->
                    val bodyStr = resp.body?.string().orEmpty()
                    if (!resp.isSuccessful) throw HostHttpException(resp.code, parseErrorMessage(resp.code, bodyStr))
                    json.decodeFromString<HealthResponse>(bodyStr)
                }
        }
    }

    suspend fun listConnectors(): List<ConnectorInfo> = withContext(Dispatchers.IO) {
        val raw = runCatching { getRaw("/local/connectors") }.getOrNull()
        if (raw != null) {
            val elem = json.parseToJsonElement(raw)
            val arr = when (elem) {
                is JsonArray -> elem
                is JsonObject -> elem["connectors"] as? JsonArray
                    ?: elem["servers"] as? JsonArray
                    ?: elem["items"] as? JsonArray
                    ?: JsonArray(emptyList())
                else -> JsonArray(emptyList())
            }
            return@withContext arr.mapNotNull { runCatching { json.decodeFromJsonElement<ConnectorInfo>(it) }.getOrNull() }
        }
        emptyList()
    }

    suspend fun listAvailableMcpServers(): List<ConnectorInfo> = withContext(Dispatchers.IO) {
        val raw = runCatching {
            postJsonRaw("/local/mobile-rpc/GetAvailableMcpServers", JsonObject(emptyMap()))
        }.getOrNull() ?: runCatching { rpcRaw("getMcpCatalog", JsonObject(emptyMap())) }.getOrNull()
        if (raw != null) {
            val elem = json.parseToJsonElement(raw)
            val arr = (elem as? JsonObject)?.let {
                it["servers"] as? JsonArray ?: it["connectors"] as? JsonArray ?: it["items"] as? JsonArray
            } ?: (elem as? JsonArray) ?: JsonArray(emptyList())
            return@withContext arr.mapNotNull { runCatching { json.decodeFromJsonElement<ConnectorInfo>(it) }.getOrNull() }
        }
        emptyList()
    }

    suspend fun installCustomMcpConnector(
        name: String,
        url: String,
        transport: String = "http",
        description: String = "",
        headersJson: String = ""
    ): Result<ConnectorInfo> = runCatching {
        val body = buildJsonObject {
            put("name", name)
            put("url", url)
            put("transport", transport)
            put("kind", transport)
            if (description.isNotBlank()) put("description", description)
            if (headersJson.isNotBlank()) put("headers", headersJson)
        }
        val raw = runCatching { postJsonRaw("/local/connectors", body) }
            .getOrElse { rpcRaw("installMcpEntry", body) }
        val elem = json.parseToJsonElement(raw)
        val obj = (elem as? JsonObject)?.get("connector") ?: elem
        runCatching { json.decodeFromJsonElement<ConnectorInfo>(obj) }
            .getOrDefault(ConnectorInfo(id = name.lowercase(), name = name, url = url, transport = transport, connected = true, installed = true))
    }

    suspend fun toggleConnectorEnabled(connectorId: String, enabled: Boolean): Boolean {
        val body = buildJsonObject {
            put("id", connectorId)
            put("connectorId", connectorId)
            put("enabled", enabled)
        }
        return runCatching { postJsonRaw("/local/connectors/${encodeSegment(connectorId)}/toggle", body) }.isSuccess ||
            runCatching { postJsonRaw("/local/mobile-rpc/ToggleMcpServer", body) }.isSuccess
    }

    suspend fun removeConnector(connectorId: String): Boolean {
        return runCatching { requestRaw("DELETE", "/local/connectors/${encodeSegment(connectorId)}", null, 20L) }.isSuccess ||
            runCatching { rpcUnit("removeMcpServer", buildJsonObject { put("id", connectorId) }) }.isSuccess
    }

    suspend fun testConnectorConnection(connectorId: String, url: String? = null): Result<String> = runCatching {
        val body = buildJsonObject {
            put("id", connectorId)
            put("serverId", connectorId)
            if (!url.isNullOrBlank()) put("url", url)
        }
        val raw = runCatching { postJsonRaw("/local/connectors/${encodeSegment(connectorId)}/test", body) }
            .getOrElse { postJsonRaw("/local/mobile-rpc/CheckHttpMcpStatus", body) }
        val obj = runCatching { json.parseToJsonElement(raw).jsonObject }.getOrNull()
        obj?.get("message")?.str ?: obj?.get("status")?.str ?: "OK"
    }

    suspend fun listConnectorAccounts(connectorId: String): List<ConnectorAccount> {
        val res: ConnectorAccountsResponse = getJson("/local/connectors/${encodeSegment(connectorId)}/accounts")
        return res.accounts
    }

    suspend fun addConnectorAccount(
        connectorId: String,
        label: String,
        email: String? = null,
        apiKey: String? = null,
        setDefault: Boolean = false
    ): ConnectorAccount? {
        val res: ConnectorAccountResponse = postJson(
            "/local/connectors/${encodeSegment(connectorId)}/accounts",
            buildJsonObject {
                if (label.isNotBlank()) put("label", label)
                if (!email.isNullOrBlank()) put("email", email)
                if (!apiKey.isNullOrBlank()) put("apiKey", apiKey) else put("demo", true)
                if (setDefault) put("setDefault", true)
            }
        )
        return res.account
    }

    suspend fun updateConnectorAccount(
        connectorId: String,
        accountId: String,
        label: String? = null,
        makeDefault: Boolean = false
    ): ConnectorAccount? {
        val raw = requestRaw(
            "PATCH",
            "/local/connectors/${encodeSegment(connectorId)}/accounts/${encodeSegment(accountId)}",
            buildJsonObject {
                if (!label.isNullOrBlank()) put("label", label)
                if (makeDefault) put("isDefault", true)
            }.toString(),
            20L
        )
        return runCatching { json.decodeFromString<ConnectorAccountResponse>(raw).account }.getOrNull()
    }

    suspend fun removeConnectorAccount(connectorId: String, accountId: String) {
        requestRaw(
            "DELETE",
            "/local/connectors/${encodeSegment(connectorId)}/accounts/${encodeSegment(accountId)}",
            null,
            20L
        )
    }

    suspend fun listConnectorTools(connectorId: String): List<ConnectorToolItem> {
        val raw = runCatching {
            getRaw("/local/connectors/${encodeSegment(connectorId)}/tools")
        }.getOrNull() ?: runCatching {
            rpcRaw("listMcpServerTools", buildJsonObject { put("serverId", connectorId) })
        }.getOrNull() ?: return emptyList()
        val elem = runCatching { json.parseToJsonElement(raw) }.getOrNull() ?: return emptyList()
        val arr = (elem as? JsonObject)?.let { it["tools"] as? JsonArray ?: it["items"] as? JsonArray }
            ?: (elem as? JsonArray) ?: JsonArray(emptyList())
        return arr.mapNotNull { runCatching { json.decodeFromJsonElement<ConnectorToolItem>(it) }.getOrNull() }
    }

    suspend fun getBotToolPermissions(agentId: String): BotToolPermissions {
        val raw = requestRaw(
            "GET",
            "/local/agents/${encodeSegment(agentId)}/tool-permissions",
            null,
            20L
        )
        return decodeBotToolPermissionsResponse(raw, agentId)
            ?: BotToolPermissions(agentId = agentId)
    }

    suspend fun putBotToolPermissions(
        agentId: String,
        permissions: BotToolPermissions
    ): BotToolPermissions {
        val body = buildJsonObject {
            put("agentId", agentId)
            put("defaultLevel", permissions.defaultLevel)
            putJsonObject("tools") {
                permissions.tools.forEach { (k, v) -> put(k, v) }
            }
            putJsonObject("connectors") {
                permissions.connectors.forEach { (k, v) -> put(k, v) }
            }
        }
        val raw = requestRaw(
            "PUT",
            "/local/agents/${encodeSegment(agentId)}/tool-permissions",
            body.toString(),
            20L
        )
        return decodeBotToolPermissionsResponse(raw, agentId)
            ?: permissions.copy(agentId = agentId)
    }

    suspend fun setBotConnectorToolPermission(
        agentId: String,
        connectorId: String,
        toolName: String,
        permission: String
    ): Boolean {
        val body = buildJsonObject {
            put("agentId", agentId)
            put("serverId", connectorId)
            put("connectorId", connectorId)
            put("toolName", toolName)
            put("permission", permission)
        }
        val primary = runCatching {
            val raw = requestRaw(
                "PUT",
                "/local/agents/${encodeSegment(agentId)}/tool-permissions",
                body.toString(),
                20L
            )
            val parsed = decodeBotToolPermissionsResponse(raw, agentId)
            parsed != null || raw.isBlank()
        }.getOrDefault(false)
        if (primary) return true
        return runCatching { postJsonRaw("/local/mobile-rpc/SetRokBotMcpToolPermissions", body) }.isSuccess ||
            runCatching {
                rpcUnit("toggleMcpToolDisabled", buildJsonObject {
                    put("serverId", connectorId)
                    put("toolName", toolName)
                    put("disabled", permission == "deny")
                })
            }.isSuccess
    }

    suspend fun getCuaDriverStatus(): CuaDriverStatus {
        val compRaw = runCatching { getRaw("/local/computers") }.getOrNull()
        val compObj = compRaw?.let { runCatching { json.parseToJsonElement(it).jsonObject }.getOrNull() }
        if (compObj != null && (compObj.containsKey("computerControlEnabled") || compObj.containsKey("cuaPluginEnabled"))) {
            val enabled = compObj["computerControlEnabled"]?.boolVal ?: compObj["cuaPluginEnabled"]?.boolVal ?: true
            val list = compObj["computers"] as? JsonArray
            val first = list?.firstOrNull { (it as? JsonObject)?.get("connected")?.boolVal == true } as? JsonObject
                ?: list?.firstOrNull() as? JsonObject
            val mName = first?.get("label")?.str ?: first?.get("hostname")?.str ?: "Desktop"
            val anyConnected = list?.any { (it as? JsonObject)?.get("connected")?.boolVal == true } ?: false
            return CuaDriverStatus(
                available = true,
                installed = true,
                enabled = enabled,
                connected = anyConnected,
                version = "2.0.0",
                machineName = mName,
                capabilities = listOf("cua", "cua-v2", "screen", "input", "accessibility"),
                permissionMode = "ask"
            )
        }
        val raw = runCatching { getRaw("/local/plugins") }.getOrNull() ?: return CuaDriverStatus()
        val elem = runCatching { json.parseToJsonElement(raw).jsonObject }.getOrNull() ?: return CuaDriverStatus()
        val machines = elem["machines"] as? JsonArray ?: return CuaDriverStatus()
        for (m in machines) {
            val mObj = m as? JsonObject ?: continue
            val mName = mObj["hostname"]?.str ?: mObj["machineId"]?.str ?: "Desktop"
            val mConnected = mObj["connected"]?.boolVal ?: false
            val plugins = mObj["plugins"] as? JsonArray ?: continue
            for (p in plugins) {
                val pObj = p as? JsonObject ?: continue
                val id = pObj["id"]?.str.orEmpty()
                if (id == "cua" || id == "cua-driver") {
                    return CuaDriverStatus(
                        available = true,
                        installed = true,
                        enabled = pObj["enabled"]?.boolVal ?: false,
                        connected = mConnected || (pObj["running"]?.boolVal ?: false),
                        version = pObj["version"]?.str.orEmpty(),
                        machineName = mName,
                        capabilities = listOf("screen", "mouse", "keyboard", "windows"),
                        permissionMode = "ask"
                    )
                }
            }
        }
        return CuaDriverStatus(available = true, installed = false, enabled = false, connected = false)
    }

    suspend fun toggleCuaDriver(enabled: Boolean): Boolean {
        return runCatching {
            patchJsonRaw("/local/computers/cua/settings", buildJsonObject {
                put("enabled", enabled)
            })
        }.isSuccess || runCatching {
            postJsonRaw("/local/plugins/marketplace/toggle", buildJsonObject {
                put("pluginId", "cua-driver")
                put("enabled", enabled)
            })
        }.isSuccess || runCatching {
            postJsonRaw("/local/plugins/marketplace/install", buildJsonObject {
                put("pluginId", "cua-driver")
            })
        }.isSuccess
    }

    suspend fun updateComputerCuaEnabled(computerId: String, enabled: Boolean): Boolean {
        return runCatching {
            patchJsonRaw("/local/computers/${encodeSegment(computerId)}", buildJsonObject {
                put("cuaEnabled", enabled)
            })
        }.isSuccess
    }

    suspend fun emergencyStopComputer(computerId: String, reason: String = "android"): Boolean {
        return runCatching {
            postJsonRaw("/local/computers/${encodeSegment(computerId)}/cua/stop", buildJsonObject {
                put("reason", reason)
            })
        }.isSuccess
    }

    data class ComputerScreenshotResult(
        val ok: Boolean,
        val screenshotBase64: String? = null,
        val mimeType: String? = null,
        val width: Int? = null,
        val height: Int? = null,
        val error: String? = null
    )

    suspend fun captureComputerScreenshot(computerId: String): ComputerScreenshotResult {
        return runCatching {
            val raw = postJsonRaw("/local/computers/${encodeSegment(computerId)}/cua", buildJsonObject {
                put("action", "computer_observe")
                put("format", "jpeg")
                put("quality", 80)
            })
            val obj = json.parseToJsonElement(raw).jsonObject
            val nested = obj["data"] as? JsonObject
            val ok = obj["ok"]?.jsonPrimitive?.booleanOrNull ?: true
            val error = obj["error"]?.jsonPrimitive?.contentOrNull
            val rawDataUrl = obj["dataUrl"]?.jsonPrimitive?.contentOrNull
                ?: nested?.get("dataUrl")?.jsonPrimitive?.contentOrNull
            val b64 = obj["screenshotBase64"]?.jsonPrimitive?.contentOrNull
                ?: nested?.get("screenshotBase64")?.jsonPrimitive?.contentOrNull
                ?: rawDataUrl?.substringAfter(',', missingDelimiterValue = "")?.takeIf { it.isNotBlank() }
            val mime = obj["mimeType"]?.jsonPrimitive?.contentOrNull
                ?: nested?.get("mimeType")?.jsonPrimitive?.contentOrNull
                ?: "image/jpeg"
            val w = obj["width"]?.jsonPrimitive?.intOrNull ?: nested?.get("width")?.jsonPrimitive?.intOrNull
            val h = obj["height"]?.jsonPrimitive?.intOrNull ?: nested?.get("height")?.jsonPrimitive?.intOrNull
            ComputerScreenshotResult(
                ok = ok,
                screenshotBase64 = b64,
                mimeType = mime,
                width = w,
                height = h,
                error = error
            )
        }.getOrElse { err ->
            ComputerScreenshotResult(ok = false, error = err.message)
        }
    }

    suspend fun testComputerObserve(computerId: String): Boolean =
        captureComputerScreenshot(computerId).ok

    // ---- Unified Plugin Platform ----

    suspend fun getPluginRuntime(agentId: String = "main"): PluginRuntimeResponse {
        val cleanAgent = agentId.trim().ifBlank { "main" }
        return getJson("/local/plugins/runtime?agentId=${encodeSegment(cleanAgent)}")
    }

    suspend fun listPluginMarketplace(
        query: String = "",
        category: String = "all"
    ): PluginMarketplaceResponse {
        val q = encodeSegment(query.trim())
        val cat = encodeSegment(category.trim().ifBlank { "all" })
        val resp: PluginMarketplaceResponse = getJson("/local/plugins/marketplace?q=$q&category=$cat")
        val hiddenIds = setOf(
            "hello-world",
            "workspace-notes",
            "quick-translate",
            "ui-aurora-theme",
            "prompt-studio",
            "workspace-metrics"
        )
        // Legacy hosts omit `enabled` on marketplace entries and may have stale marketplace caches;
        // merge per-machine state and metadata from /local/plugins.
        val machineStateByPlugin = mutableMapOf<String, Pair<Boolean, String?>>()
        val machineMetaByPlugin = mutableMapOf<String, MarketplacePluginItem>()
        val pluginsRaw = runCatching { getRaw("/local/plugins") }.getOrNull()
        if (!pluginsRaw.isNullOrBlank()) {
            runCatching {
                val root = json.parseToJsonElement(pluginsRaw).jsonObject
                val machines = root["machines"]?.jsonArray.orEmpty()
                for (mEl in machines) {
                    val mObj = mEl as? JsonObject ?: continue
                    val mid = mObj["machineId"]?.jsonPrimitive?.contentOrNull?.takeIf { it.isNotBlank() }
                    val list = mObj["plugins"]?.jsonArray.orEmpty()
                    for (pEl in list) {
                        val pObj = pEl as? JsonObject ?: continue
                        val pid = pObj["id"]?.jsonPrimitive?.contentOrNull ?: continue
                        if (pid in hiddenIds || pid.startsWith("mcp-") || pid == "cua-driver") continue
                        val pEnabled = pObj["enabled"]?.jsonPrimitive?.booleanOrNull ?: continue
                        val prev = machineStateByPlugin[pid]
                        if (prev == null || (!prev.first && pEnabled)) {
                            machineStateByPlugin[pid] = pEnabled to mid
                        }
                        if (pid !in machineMetaByPlugin) {
                            fun i18nOf(el: JsonElement?, fallback: String): PluginI18nText {
                                return when (el) {
                                    is JsonObject -> PluginI18nText(
                                        zh = el["zh"]?.jsonPrimitive?.contentOrNull ?: el["en"]?.jsonPrimitive?.contentOrNull ?: fallback,
                                        en = el["en"]?.jsonPrimitive?.contentOrNull ?: el["zh"]?.jsonPrimitive?.contentOrNull ?: fallback
                                    )
                                    is JsonPrimitive -> {
                                        val s = el.contentOrNull ?: fallback
                                        PluginI18nText(zh = s, en = s)
                                    }
                                    else -> PluginI18nText(zh = fallback, en = fallback)
                                }
                            }
                            machineMetaByPlugin[pid] = MarketplacePluginItem(
                                id = pid,
                                name = i18nOf(pObj["name"], pid),
                                description = i18nOf(pObj["description"], ""),
                                version = pObj["version"]?.jsonPrimitive?.contentOrNull?.ifBlank { "1.0.0" } ?: "1.0.0",
                                author = pObj["author"]?.jsonPrimitive?.contentOrNull ?: "Community",
                                icon = pObj["icon"]?.jsonPrimitive?.contentOrNull ?: "puzzle",
                                category = pObj["category"]?.jsonPrimitive?.contentOrNull ?: "development",
                                builtin = pObj["builtin"]?.jsonPrimitive?.booleanOrNull ?: false,
                                installed = true,
                                enabled = pEnabled,
                                machineId = mid,
                                hasUi = pObj["ui"] is JsonObject || (pObj["hasUi"]?.jsonPrimitive?.booleanOrNull == true)
                            )
                        }
                    }
                }
            }
        }
        val cleaned = resp.items
            .filterNot { it.id in hiddenIds }
            .map { item ->
                val state = machineStateByPlugin[item.id]
                val effectiveInstalled = item.installed || state != null
                val effectiveEnabled = state?.first ?: item.enabled
                val renamed = if (item.id == "coding-agents") {
                    item.copy(
                        name = PluginI18nText(zh = "编码工作台", en = "Coding Workbench"),
                        description = PluginI18nText(
                            zh = "在本机并行驱动 Codex、Claude Code、Antigravity 编码会话：Git Worktree 隔离、实时流式输出、命令/文件改动审批、行级 Diff 与内置终端，可在手机端接力。",
                            en = "Run local Codex, Claude Code, and Antigravity coding sessions in parallel with Git Worktree isolation, live streaming, command/file approvals, inline diff review, built-in terminal, and mobile handoff."
                        )
                    )
                } else item
                renamed.copy(
                    installed = effectiveInstalled,
                    enabled = effectiveEnabled,
                    machineId = state?.second ?: item.machineId
                )
            }
            .toMutableList()
        val existingIds = cleaned.mapTo(mutableSetOf()) { it.id }
        for ((pid, synthetic) in machineMetaByPlugin) {
            if (pid !in existingIds) {
                val state = machineStateByPlugin[pid]
                cleaned.add(
                    synthetic.copy(
                        enabled = state?.first ?: synthetic.enabled,
                        machineId = state?.second ?: synthetic.machineId
                    )
                )
            }
        }
        return resp.copy(items = cleaned)
    }

    suspend fun installMarketplacePlugin(pluginId: String): PluginMutationResponse {
        return postJson("/local/plugins/marketplace/install", buildJsonObject {
            put("pluginId", pluginId)
        })
    }

    suspend fun uninstallMarketplacePlugin(pluginId: String): PluginMutationResponse {
        return postJson("/local/plugins/marketplace/uninstall", buildJsonObject {
            put("pluginId", pluginId)
        })
    }

    suspend fun toggleMarketplacePlugin(
        pluginId: String,
        enabled: Boolean,
        machineId: String? = null
    ): PluginMutationResponse {
        return postJson("/local/plugins/marketplace/toggle", buildJsonObject {
            put("pluginId", pluginId)
            put("enabled", enabled)
            if (!machineId.isNullOrBlank()) put("machineId", machineId)
        })
    }

    suspend fun updatePluginConfig(pluginId: String, config: JsonObject): PluginMutationResponse {
        val raw = requestRaw(
            "PATCH",
            "/local/plugins/${encodeSegment(pluginId)}/config",
            buildJsonObject { put("config", config) }.toString(),
            20L
        )
        return json.decodeFromString(raw)
    }

    suspend fun createCustomPlugin(manifest: JsonObject, enabled: Boolean = true): PluginMutationResponse {
        return postJson("/local/plugins/custom", buildJsonObject {
            put("manifest", manifest)
            put("enabled", enabled)
        })
    }

    suspend fun issuePluginUiTicket(pluginId: String): Pair<String, String>? {
        val raw = runCatching {
            postJsonRaw("/local/plugins/ui-ticket", buildJsonObject {
                put("pluginId", pluginId)
            })
        }.getOrNull() ?: return null
        return runCatching {
            val obj = json.parseToJsonElement(raw).jsonObject
            val ticket = obj["ticket"]?.jsonPrimitive?.contentOrNull.orEmpty()
            val url = obj["uiUrl"]?.jsonPrimitive?.contentOrNull
                ?: obj["url"]?.jsonPrimitive?.contentOrNull
                ?: ""
            if (ticket.isBlank() && url.isBlank()) null else ticket to url
        }.getOrNull()
    }

    suspend fun executePluginAction(
        pluginId: String,
        actionId: String? = null,
        slotId: String? = null,
        agentId: String? = null,
        payload: JsonObject? = null
    ): PluginActionResult {
        return postJson("/local/plugins/${encodeSegment(pluginId)}/action", buildJsonObject {
            if (!actionId.isNullOrBlank()) put("actionId", actionId)
            if (!slotId.isNullOrBlank()) put("slotId", slotId)
            if (!agentId.isNullOrBlank()) put("agentId", agentId)
            if (payload != null) put("payload", payload)
        })
    }

    // ---- AGY Remote & Coding Workbench ----

    suspend fun listAgyMachines(): List<AgyMachineInfo> {
        return runCatching {
            val raw = getRaw("/local/plugins/agy-remote/machines")
            val obj = json.parseToJsonElement(raw).jsonObject
            val arr = obj["machines"] as? JsonArray ?: return@runCatching emptyList()
            arr.mapNotNull { runCatching { json.decodeFromJsonElement<AgyMachineInfo>(it) }.getOrNull() }
        }.getOrDefault(emptyList())
    }

    suspend fun getAgyLanPorts(machineId: String? = null): List<AgyLanPortItem> {
        return runCatching {
            val payload = if (!machineId.isNullOrBlank()) {
                buildJsonObject { put("machineId", machineId) }
            } else null
            val res = executePluginAction(
                pluginId = "agy-remote",
                actionId = "lan.ports",
                payload = payload
            )
            val arr = (res.data as? JsonObject)?.get("ports") as? JsonArray ?: return@runCatching emptyList()
            arr.mapNotNull { runCatching { json.decodeFromJsonElement<AgyLanPortItem>(it) }.getOrNull() }
        }.getOrDefault(emptyList())
    }

    suspend fun toggleAgyCaffeinate(enabled: Boolean, machineId: String? = null): Boolean {
        val payload = buildJsonObject {
            put("enabled", enabled)
            if (!machineId.isNullOrBlank()) put("machineId", machineId)
        }
        val res = executePluginAction(
            pluginId = "agy-remote",
            actionId = "caffeinate",
            payload = payload
        )
        return (res.data as? JsonObject)?.get("enabled")?.jsonPrimitive?.booleanOrNull ?: enabled
    }

    suspend fun listWorkbenchProxyMachines(): List<WorkbenchProxyMachineInfo> {
        return runCatching {
            val raw = getRaw("/local/plugins/coding-workbench/proxy-machines")
            val obj = json.parseToJsonElement(raw).jsonObject
            val arr = obj["machines"] as? JsonArray ?: return emptyList()
            arr.mapNotNull { runCatching { json.decodeFromJsonElement<WorkbenchProxyMachineInfo>(it) }.getOrNull() }
        }.getOrDefault(emptyList())
    }

    suspend fun listWorkbenchMachines(): List<WorkbenchMachineInfo> {
        val raw = getRaw("/local/plugins/coding-workbench/machines")
        val obj = json.parseToJsonElement(raw).jsonObject
        val arr = obj["machines"] as? JsonArray ?: return emptyList()
        return arr.mapNotNull { runCatching { json.decodeFromJsonElement<WorkbenchMachineInfo>(it) }.getOrNull() }
    }

    suspend fun getWorkbenchSnapshot(machineId: String? = null): WorkbenchSnapshot {
        val qs = if (!machineId.isNullOrBlank()) "?machineId=${encodeSegment(machineId)}" else ""
        val raw = getRaw("/local/plugins/coding-workbench/snapshot$qs")
        return json.decodeFromString(raw)
    }

    suspend fun detectWorkbenchEngines(machineId: String? = null, force: Boolean = true): List<WorkbenchEngineInfo> {
        val raw = postJsonRaw("/local/plugins/coding-workbench/detect-engines", buildJsonObject {
            put("force", force)
            if (!machineId.isNullOrBlank()) put("machineId", machineId)
        })
        val arr = json.parseToJsonElement(raw).jsonObject["engines"] as? JsonArray ?: return emptyList()
        return arr.mapNotNull { runCatching { json.decodeFromJsonElement<WorkbenchEngineInfo>(it) }.getOrNull() }
    }

    suspend fun browseWorkbenchDirectory(path: String? = null, machineId: String? = null): WorkbenchBrowseResult {
        val parts = mutableListOf<String>()
        if (!machineId.isNullOrBlank()) parts.add("machineId=${encodeSegment(machineId)}")
        if (!path.isNullOrBlank()) parts.add("path=${encodeSegment(path)}")
        val qs = if (parts.isEmpty()) "" else "?${parts.joinToString("&")}"
        val raw = getRaw("/local/plugins/coding-workbench/browse$qs")
        return json.decodeFromString(raw)
    }

    suspend fun addWorkbenchProject(dirPath: String, machineId: String? = null): WorkbenchProject? {
        val raw = postJsonRaw("/local/plugins/coding-workbench/projects", buildJsonObject {
            put("dirPath", dirPath)
            if (!machineId.isNullOrBlank()) put("machineId", machineId)
        })
        val proj = json.parseToJsonElement(raw).jsonObject["project"] ?: return null
        return runCatching { json.decodeFromJsonElement<WorkbenchProject>(proj) }.getOrNull()
    }

    suspend fun removeWorkbenchProject(projectId: String, machineId: String? = null) {
        val qs = if (!machineId.isNullOrBlank()) "?machineId=${encodeSegment(machineId)}" else ""
        requestRaw("DELETE", "/local/plugins/coding-workbench/projects/${encodeSegment(projectId)}$qs", null, 20L)
    }

    suspend fun createWorkbenchThread(
        projectId: String,
        title: String? = null,
        engine: String = "codex",
        model: String? = null,
        effort: String? = null,
        permissionMode: String = "acceptEdits",
        useWorktree: Boolean = false,
        machineId: String? = null
    ): WorkbenchThread? {
        val raw = postJsonRaw("/local/plugins/coding-workbench/threads", buildJsonObject {
            put("projectId", projectId)
            put("engine", engine)
            put("permissionMode", permissionMode)
            put("useWorktree", useWorktree)
            if (!title.isNullOrBlank()) put("title", title)
            if (!model.isNullOrBlank()) put("model", model)
            if (!effort.isNullOrBlank()) put("effort", effort)
            if (!machineId.isNullOrBlank()) put("machineId", machineId)
        })
        val thread = json.parseToJsonElement(raw).jsonObject["thread"] ?: return null
        return runCatching { json.decodeFromJsonElement<WorkbenchThread>(thread) }.getOrNull()
    }

    suspend fun deleteWorkbenchThread(threadId: String, machineId: String? = null) {
        val qs = if (!machineId.isNullOrBlank()) "?machineId=${encodeSegment(machineId)}" else ""
        requestRaw("DELETE", "/local/plugins/coding-workbench/threads/${encodeSegment(threadId)}$qs", null, 20L)
    }

    suspend fun sendWorkbenchTurn(
        threadId: String,
        prompt: String,
        engine: String,
        model: String? = null,
        effort: String? = null,
        permissionMode: String,
        machineId: String? = null
    ) {
        postJsonRaw("/local/plugins/coding-workbench/threads/${encodeSegment(threadId)}/turn", buildJsonObject {
            put("prompt", prompt)
            put("engine", engine)
            put("permissionMode", permissionMode)
            if (!model.isNullOrBlank()) put("model", model)
            if (!effort.isNullOrBlank()) put("effort", effort)
            if (!machineId.isNullOrBlank()) put("machineId", machineId)
        })
    }

    suspend fun interruptWorkbenchThread(threadId: String, machineId: String? = null) {
        postJsonRaw("/local/plugins/coding-workbench/threads/${encodeSegment(threadId)}/interrupt", buildJsonObject {
            if (!machineId.isNullOrBlank()) put("machineId", machineId)
        })
    }

    suspend fun resolveWorkbenchApproval(
        approvalId: String,
        decision: String,
        machineId: String? = null
    ): Boolean {
        val raw = postJsonRaw("/local/plugins/coding-workbench/approvals/${encodeSegment(approvalId)}", buildJsonObject {
            put("decision", decision)
            if (!machineId.isNullOrBlank()) put("machineId", machineId)
        })
        return json.parseToJsonElement(raw).jsonObject["resolved"]?.jsonPrimitive?.booleanOrNull ?: false
    }

    suspend fun getWorkbenchDiff(threadId: String, machineId: String? = null): List<WorkbenchDiffFile> {
        val qs = if (!machineId.isNullOrBlank()) "?machineId=${encodeSegment(machineId)}" else ""
        val raw = getRaw("/local/plugins/coding-workbench/threads/${encodeSegment(threadId)}/diff$qs")
        val arr = json.parseToJsonElement(raw).jsonObject["diffs"] as? JsonArray ?: return emptyList()
        return arr.mapNotNull { runCatching { json.decodeFromJsonElement<WorkbenchDiffFile>(it) }.getOrNull() }
    }

    suspend fun discardWorkbenchFile(
        threadId: String,
        filePath: String,
        machineId: String? = null
    ): List<WorkbenchDiffFile> {
        val raw = postJsonRaw("/local/plugins/coding-workbench/threads/${encodeSegment(threadId)}/discard", buildJsonObject {
            put("filePath", filePath)
            if (!machineId.isNullOrBlank()) put("machineId", machineId)
        })
        val arr = json.parseToJsonElement(raw).jsonObject["diffs"] as? JsonArray ?: return emptyList()
        return arr.mapNotNull { runCatching { json.decodeFromJsonElement<WorkbenchDiffFile>(it) }.getOrNull() }
    }

    suspend fun commitWorkbench(threadId: String, message: String, machineId: String? = null): String {
        val raw = postJsonRaw("/local/plugins/coding-workbench/threads/${encodeSegment(threadId)}/commit", buildJsonObject {
            put("message", message)
            if (!machineId.isNullOrBlank()) put("machineId", machineId)
        })
        return json.parseToJsonElement(raw).jsonObject["commit"]?.jsonPrimitive?.contentOrNull.orEmpty()
    }

    suspend fun runWorkbenchCommand(
        threadId: String,
        command: String,
        machineId: String? = null
    ): WorkbenchItem? {
        val raw = postJsonRaw("/local/plugins/coding-workbench/threads/${encodeSegment(threadId)}/command", buildJsonObject {
            put("command", command)
            if (!machineId.isNullOrBlank()) put("machineId", machineId)
        })
        val itemEl = json.parseToJsonElement(raw).jsonObject["item"] ?: return null
        return runCatching { json.decodeFromJsonElement<WorkbenchItem>(itemEl) }.getOrNull()
    }

    fun streamWorkbenchEvents(machineId: String? = null): kotlinx.coroutines.flow.Flow<WorkbenchEvent> =
        kotlinx.coroutines.flow.callbackFlow {
            val base = resolveGatewayUrl(forceRefresh = false)?.trimEnd('/')
            val token = tokenProvider?.invoke() ?: Storage.getToken(context)
            if (base.isNullOrBlank() || token.isNullOrBlank()) {
                close()
                return@callbackFlow
            }
            val qs = if (!machineId.isNullOrBlank()) "?machineId=${encodeSegment(machineId)}" else ""
            val sseClient = okHttpClient.newBuilder().readTimeout(0, TimeUnit.SECONDS).build()
            val req = Request.Builder()
                .url("$base/local/plugins/coding-workbench/events$qs")
                .header("Authorization", "Bearer $token")
                .header("Accept", "text/event-stream")
                .get()
                .build()
            val call = sseClient.newCall(req)
            val thread = Thread {
                try {
                    call.execute().use { resp ->
                        if (!resp.isSuccessful) {
                            close()
                            return@use
                        }
                        val source = resp.body?.source() ?: run {
                            close()
                            return@use
                        }
                        val parser = SseLineParser()
                        while (!call.isCanceled()) {
                            val line = source.readUtf8Line() ?: break
                            val out = parser.feedLine(line)
                            if (out is SseParserOutput.Frame) {
                                val f = out.frame
                                if (f.event == null || f.event == "workbench") {
                                    runCatching {
                                        val obj = json.parseToJsonElement(f.data).jsonObject
                                        val evEl = obj["event"] ?: return@runCatching
                                        val ev = json.decodeFromJsonElement<WorkbenchEvent>(evEl)
                                        trySend(ev)
                                    }
                                }
                            }
                        }
                    }
                } catch (_: Throwable) {
                    // closed or cancelled
                } finally {
                    close()
                }
            }
            thread.isDaemon = true
            thread.start()
            awaitClose {
                call.cancel()
            }
        }

    suspend fun listPluginRegistries(): List<PluginRegistryItem> {
        val raw = getRaw("/local/plugins/marketplace/registries")
        val obj = json.parseToJsonElement(raw).jsonObject
        val arr = obj["registries"] as? JsonArray ?: JsonArray(emptyList())
        return arr.mapNotNull { runCatching { json.decodeFromJsonElement<PluginRegistryItem>(it) }.getOrNull() }
    }

    suspend fun addPluginRegistry(url: String, name: String): List<PluginRegistryItem> {
        val raw = postJsonRaw("/local/plugins/marketplace/registries", buildJsonObject {
            put("url", url.trim())
            put("name", name.trim().ifBlank { "Custom" })
        })
        val obj = json.parseToJsonElement(raw).jsonObject
        val arr = obj["registries"] as? JsonArray ?: JsonArray(emptyList())
        return arr.mapNotNull { runCatching { json.decodeFromJsonElement<PluginRegistryItem>(it) }.getOrNull() }
    }

    suspend fun removePluginRegistry(url: String): List<PluginRegistryItem> {
        val raw = postJsonRaw("/local/plugins/marketplace/registries/remove", buildJsonObject {
            put("url", url)
        })
        val obj = json.parseToJsonElement(raw).jsonObject
        val arr = obj["registries"] as? JsonArray ?: JsonArray(emptyList())
        return arr.mapNotNull { runCatching { json.decodeFromJsonElement<PluginRegistryItem>(it) }.getOrNull() }
    }

    suspend fun getUpdatesOverview(refresh: Boolean = false): AdminUpdatesOverviewResponse {
        val path = if (refresh) "/local/updates/overview?refresh=1" else "/local/updates/overview"
        val raw = getRaw(path)
        return json.decodeFromString(raw)
    }

    suspend fun applyHostUpdate(): RemoteUpdateActionResponse {
        return postJson("/local/updates/apply-host", buildJsonObject { })
    }

    suspend fun applyWebUpdate(): RemoteUpdateActionResponse {
        return postJson("/local/updates/apply-web", buildJsonObject { })
    }

    suspend fun applyComputerUpdate(
        computerId: String,
        targetVersion: String? = null
    ): RemoteUpdateActionResponse {
        return postJson(
            "/local/updates/computers/${encodeSegment(computerId)}/apply",
            buildJsonObject {
                if (!targetVersion.isNullOrBlank()) put("targetVersion", targetVersion)
                put("autoRestart", true)
            }
        )
    }

    // ---- Free / Local Model Presets & Default Model ----

    suspend fun getModelPresets(): List<FreeModelPreset> {
        return getJson<FreeModelPresetsResponse>("/local/models/presets").presets
    }

    suspend fun quickConnectModelPreset(
        presetId: String,
        apiKey: String? = null,
        model: String? = null,
        baseUrl: String? = null,
        setAsDefault: Boolean = true
    ): QuickConnectResponse {
        return postJson("/local/models/quick-connect", buildJsonObject {
            put("presetId", presetId)
            if (!apiKey.isNullOrBlank()) put("apiKey", apiKey.trim())
            if (!model.isNullOrBlank()) put("model", model.trim())
            if (!baseUrl.isNullOrBlank()) put("baseUrl", baseUrl.trim())
            put("setAsDefault", setAsDefault)
        })
    }

    suspend fun setDefaultModelRoute(profileId: String, effort: String = "default"): Boolean {
        try {
            switchDefaultModelRoute(profileId, effort)
            return true
        } catch (e: HostHttpException) {
            if (e.statusCode != 404 && e.statusCode != 501) return false
        } catch (_: Throwable) {
            return false
        }
        val rawResp = getModelConfigRaw() ?: return false
        val currentCfg = rawResp["config"] as? JsonObject ?: rawResp
        val providers = currentCfg["providers"] as? JsonArray ?: return false
        val profiles = currentCfg["profiles"] as? JsonArray ?: return false
        val nextCfg = buildJsonObject {
            put("version", currentCfg["version"]?.intVal ?: 1)
            put("providers", providers)
            put("profiles", profiles)
            putJsonObject("defaultRoute") {
                put("profileId", profileId)
                put("effort", effort)
            }
            currentCfg["botRoutes"]?.let { put("botRoutes", it) }
            currentCfg["botVoiceRoutes"]?.let { put("botVoiceRoutes", it) }
            currentCfg["scenarioRoutes"]?.let { put("scenarioRoutes", it) }
        }
        return runCatching {
            putJson<JsonElement>("/local/model", nextCfg)
        }.isSuccess
    }

    suspend fun testModelProfile(profileId: String): ModelTestResponse {
        return postJson("/local/model/test", buildJsonObject {
            put("profileId", profileId)
        })
    }

    suspend fun setScenarioModelRoute(
        scenarioKey: String,
        profileId: String?,
        effort: String = "default"
    ): Boolean {
        val rawResp = getModelConfigRaw() ?: return false
        val currentCfg = rawResp["config"] as? JsonObject ?: rawResp
        val providers = currentCfg["providers"] as? JsonArray ?: return false
        val profiles = currentCfg["profiles"] as? JsonArray ?: return false
        val prevScenarios = currentCfg["scenarioRoutes"] as? JsonObject
        val nextCfg = buildJsonObject {
            put("version", currentCfg["version"]?.intVal ?: 1)
            put("providers", providers)
            put("profiles", profiles)
            currentCfg["defaultRoute"]?.let { put("defaultRoute", it) }
            currentCfg["botRoutes"]?.let { put("botRoutes", it) }
            currentCfg["botVoiceRoutes"]?.let { put("botVoiceRoutes", it) }
            putJsonObject("scenarioRoutes") {
                prevScenarios?.forEach { (k, v) ->
                    if (k != scenarioKey) put(k, v)
                }
                if (!profileId.isNullOrBlank()) {
                    putJsonObject(scenarioKey) {
                        put("profileId", profileId)
                        put("effort", effort)
                    }
                }
            }
        }
        return runCatching {
            putJson<JsonElement>("/local/model", nextCfg)
        }.isSuccess
    }

    suspend fun fetchModelCatalogModels(providerId: String): List<CatalogModelEntry> {
        if (providerId.isBlank()) return emptyList()
        return runCatching {
            val resp = postJson<JsonObject>(
                "/local/model/catalog",
                buildJsonObject { put("providerId", providerId) }
            )
            val arr = resp["models"] as? JsonArray ?: return@runCatching emptyList()
            val out = mutableListOf<CatalogModelEntry>()
            val seen = mutableSetOf<String>()
            arr.forEach { el ->
                when (el) {
                    is JsonPrimitive -> {
                        val id = el.content.trim()
                        if (id.isNotEmpty() && seen.add(id)) {
                            out.add(CatalogModelEntry(id = id, displayName = id))
                        }
                    }
                    is JsonObject -> {
                        val id = ((el["id"] as? JsonPrimitive)?.contentOrNull ?: (el["model"] as? JsonPrimitive)?.contentOrNull).orEmpty().trim()
                        val modality = (el["modality"] as? JsonPrimitive)?.contentOrNull ?: "chat"
                        val hidden = (el["hidden"] as? JsonPrimitive)?.booleanOrNull == true
                        if (id.isEmpty() || modality != "chat" || hidden || !seen.add(id)) return@forEach
                        val name = ((el["displayName"] as? JsonPrimitive)?.contentOrNull ?: (el["name"] as? JsonPrimitive)?.contentOrNull).orEmpty().ifBlank { id }
                        val ctx = el["contextWindowTokens"]?.intVal ?: 128000
                        out.add(
                            CatalogModelEntry(
                                id = id,
                                displayName = name,
                                contextWindowTokens = ctx.coerceAtLeast(1000),
                                modality = modality,
                                hidden = false
                            )
                        )
                    }
                    else -> Unit
                }
            }
            out
        }.getOrDefault(emptyList())
    }

    suspend fun enableCustomModelProfile(
        providerId: String,
        modelId: String,
        displayName: String? = null,
        contextWindowTokens: Int = 128000
    ): String? {
        val cleanModel = modelId.trim()
        if (cleanModel.isEmpty() || providerId.isBlank()) return null
        val rawResp = getModelConfigRaw() ?: return null
        val currentCfg = rawResp["config"] as? JsonObject ?: rawResp
        val providers = currentCfg["providers"] as? JsonArray ?: return null
        val profiles = currentCfg["profiles"] as? JsonArray ?: return null

        val existingIds = mutableSetOf<String>()
        for (el in profiles) {
            val obj = el as? JsonObject ?: continue
            val pid = (obj["id"] as? JsonPrimitive)?.contentOrNull.orEmpty()
            if (pid.isNotEmpty()) existingIds.add(pid)
            if ((obj["providerId"] as? JsonPrimitive)?.contentOrNull == providerId &&
                (obj["model"] as? JsonPrimitive)?.contentOrNull == cleanModel
            ) {
                return pid.ifBlank { null }
            }
        }

        val slug = cleanModel.lowercase()
            .replace(Regex("[^a-z0-9]+"), "-")
            .trim('-')
            .take(40)
            .ifBlank { "model" }
        var newId = "prof-$slug"
        var suffix = 2
        while (newId in existingIds) {
            newId = "prof-$slug-${suffix++}"
        }

        val nextProfiles = buildJsonArray {
            profiles.forEach { add(it) }
            add(buildJsonObject {
                put("id", newId)
                put("name", displayName?.trim()?.takeIf { it.isNotEmpty() } ?: cleanModel)
                put("providerId", providerId)
                put("model", cleanModel)
                put("contextWindowTokens", contextWindowTokens.coerceAtLeast(1000))
                putJsonArray("efforts") {
                    add("default")
                    add("low")
                    add("medium")
                    add("high")
                }
            })
        }

        val nextCfg = buildJsonObject {
            put("version", currentCfg["version"]?.intVal ?: 1)
            put("providers", providers)
            put("profiles", nextProfiles)
            currentCfg["defaultRoute"]?.let { put("defaultRoute", it) }
            currentCfg["botRoutes"]?.let { put("botRoutes", it) }
            currentCfg["botVoiceRoutes"]?.let { put("botVoiceRoutes", it) }
            currentCfg["scenarioRoutes"]?.let { put("scenarioRoutes", it) }
        }
        return if (runCatching { putJson<JsonElement>("/local/model", nextCfg) }.isSuccess) {
            newId
        } else {
            null
        }
    }

    suspend fun listWebhooks(agentId: String? = null): List<WebhookRecord> {
        val suffix = agentId?.trim()?.takeIf { it.isNotBlank() }?.let { "?agentId=${encodeSegment(it)}" }.orEmpty()
        return getJson<WebhooksListResponse>("/local/webhooks$suffix").webhooks
    }

    suspend fun createWebhook(
        name: String,
        agentId: String? = null,
        direction: String = "both",
        targetUrl: String = "",
        events: List<String> = emptyList(),
        enabled: Boolean = true
    ): WebhookCreateResponse {
        return postJson("/local/webhooks", buildJsonObject {
            put("name", name.trim())
            if (!agentId.isNullOrBlank()) put("agentId", agentId.trim())
            put("direction", direction)
            if (targetUrl.isNotBlank()) put("targetUrl", targetUrl.trim())
            if (events.isNotEmpty()) {
                putJsonArray("events") { events.forEach { add(it) } }
            }
            put("enabled", enabled)
        })
    }

    suspend fun updateWebhook(
        id: String,
        name: String? = null,
        direction: String? = null,
        targetUrl: String? = null,
        events: List<String>? = null,
        enabled: Boolean? = null
    ): WebhookUpdateResponse {
        val raw = requestRaw(
            "PATCH",
            "/local/webhooks/${encodeSegment(id)}",
            buildJsonObject {
                if (name != null) put("name", name.trim())
                if (direction != null) put("direction", direction)
                if (targetUrl != null) put("targetUrl", targetUrl.trim())
                if (events != null) putJsonArray("events") { events.forEach { add(it) } }
                if (enabled != null) put("enabled", enabled)
            }.toString(),
            20L
        )
        return json.decodeFromString(raw)
    }

    suspend fun deleteWebhook(id: String) {
        requestRaw("DELETE", "/local/webhooks/${encodeSegment(id)}", null, 20L)
    }

    suspend fun testWebhook(id: String): WebhookTestResponse {
        return postJson("/local/webhooks/${encodeSegment(id)}/test", JsonObject(emptyMap()))
    }

    suspend fun getWebhookLogs(id: String): List<WebhookDeliveryLog> {
        return getJson<WebhookLogsResponse>("/local/webhooks/${encodeSegment(id)}/logs").logs
    }

    // ---- Cross-device Agent Drafts ----

    suspend fun getAgentDraft(agentId: String): AgentDraftResponse {
        val raw = requestRaw("GET", "/local/agents/${encodeSegment(agentId)}/draft", null, 15L)
        if (raw.isBlank()) return AgentDraftResponse(ok = true, agentId = agentId)
        return json.decodeFromString<AgentDraftResponse>(raw)
    }

    suspend fun saveAgentDraft(
        agentId: String,
        text: String,
        replyTo: String? = null
    ): AgentDraftResponse {
        val body = buildJsonObject {
            put("text", text)
            if (!replyTo.isNullOrBlank()) {
                put("replyTo", replyTo)
            } else {
                put("replyTo", JsonNull)
            }
        }
        val raw = requestRaw("PUT", "/local/agents/${encodeSegment(agentId)}/draft", body.toString(), 15L)
        if (raw.isBlank()) return AgentDraftResponse(ok = true, agentId = agentId, text = text, replyTo = replyTo)
        return json.decodeFromString<AgentDraftResponse>(raw)
    }

    suspend fun clearAgentDraft(agentId: String): Boolean {
        return runCatching {
            requestRaw("DELETE", "/local/agents/${encodeSegment(agentId)}/draft", null, 15L)
        }.isSuccess
    }

    // ---- Wave 5 Deep Parity Endpoints ----

    suspend fun transferVoiceCall(
        callId: String,
        fromAgentId: String,
        toAgentId: String,
        reason: String? = null,
        turns: List<VoiceCallTurn>? = null
    ): VoiceTransferResponse {
        return postJson(
            "/local/voice/transfer",
            buildJsonObject {
                put("callId", callId)
                put("fromAgentId", fromAgentId)
                put("toAgentId", toAgentId)
                if (!reason.isNullOrBlank()) put("reason", reason)
                if (!turns.isNullOrEmpty()) {
                    putJsonArray("turns") {
                        turns.forEach { t ->
                            addJsonObject {
                                put("id", t.id)
                                put("speaker", t.speaker)
                                put("text", t.text)
                                put("timestampMs", t.effectiveTimestampMs)
                            }
                        }
                    }
                }
            }
        )
    }

    suspend fun getAutomationRunsPage(
        automationId: String,
        cursor: String? = null,
        limit: Int = 20
    ): AutomationRunsPage {
        val safeLimit = limit.coerceIn(1, 100)
        val q = buildString {
            append("?limit=$safeLimit")
            if (!cursor.isNullOrBlank()) append("&cursor=${encodeSegment(cursor)}")
        }
        return getJson("/local/automations/${encodeSegment(automationId)}/runs$q")
    }

    suspend fun rerunAutomation(automationId: String) {
        postJsonRaw("/local/automations/${encodeSegment(automationId)}/rerun", JsonObject(emptyMap()))
    }

    suspend fun rerunAutomationFromCard(automationId: String) {
        try {
            postJsonRaw("/local/automations/${encodeSegment(automationId)}/rerun", JsonObject(emptyMap()))
        } catch (e: HostHttpException) {
            if (e.statusCode == 404 || e.statusCode == 501) {
                rpcUnit("AutomationsService/RerunFromCard", buildJsonObject {
                    put("automationId", automationId)
                })
            } else {
                throw e
            }
        }
    }

    suspend fun getActivityInbox(
        status: String? = null,
        agentId: String? = null,
        limit: Int = 50
    ): ActivityInboxResponse {
        val safeLimit = limit.coerceIn(1, 200)
        val params = buildList {
            add("limit=$safeLimit")
            if (!status.isNullOrBlank()) add("status=${encodeSegment(status.trim())}")
            if (!agentId.isNullOrBlank()) add("agentId=${encodeSegment(agentId.trim())}")
        }.joinToString("&")
        return try {
            getJson("/local/activity-inbox?$params")
        } catch (e: HostHttpException) {
            if (e.statusCode == 404 || e.statusCode == 501) {
                rpc("listActivityInbox", buildJsonObject {
                    put("limit", safeLimit)
                    if (!status.isNullOrBlank()) put("status", status.trim())
                    if (!agentId.isNullOrBlank()) put("agentId", agentId.trim())
                })
            } else {
                throw e
            }
        }
    }

    suspend fun markAllActivityInboxRead() {
        try {
            postJsonRaw("/local/activity-inbox/read-all", JsonObject(emptyMap()))
        } catch (e: HostHttpException) {
            if (e.statusCode == 404 || e.statusCode == 501) {
                rpcUnit("markActivityRead", JsonObject(emptyMap()))
            } else {
                throw e
            }
        }
    }

    suspend fun setActivityInboxState(
        itemId: String,
        state: String,
        resolution: String? = null
    ) {
        val body = buildJsonObject {
            put("state", state)
            if (!resolution.isNullOrBlank()) put("resolution", resolution)
        }
        try {
            postJsonRaw("/local/activity-inbox/${encodeSegment(itemId)}/state", body)
        } catch (e: HostHttpException) {
            if (e.statusCode == 404 || e.statusCode == 501) {
                when (state) {
                    "resolved" -> rpcUnit("resolveActivityItem", buildJsonObject {
                        put("id", itemId)
                        if (!resolution.isNullOrBlank()) put("resolution", resolution)
                    })
                    "read" -> rpcUnit("markActivityRead", buildJsonObject {
                        put("id", itemId)
                    })
                    else -> throw e
                }
            } else {
                throw e
            }
        }
    }

    suspend fun createLocalAutomation(
        agentId: String,
        name: String,
        triggerType: String,
        cron: String = "",
        timeZone: String? = null,
        prompt: String,
        triggerDescription: String? = null,
        eventTrigger: JsonObject? = null,
        unattendedPolicy: String? = null,
        enabled: Boolean = true
    ): AutomationItem {
        val cleanPolicy = unattendedPolicy?.trim()?.takeIf { it.isNotEmpty() }
        val raw = postJsonRaw(
            "/local/automations",
            buildJsonObject {
                put("agentId", agentId)
                put("name", name)
                put("triggerType", triggerType)
                if (triggerType == "cron") put("cron", cron)
                if (!timeZone.isNullOrBlank()) put("timeZone", timeZone)
                if (!triggerDescription.isNullOrBlank()) put("triggerDescription", triggerDescription)
                if (eventTrigger != null) put("eventTrigger", eventTrigger)
                if (cleanPolicy != null) put("unattendedPolicy", cleanPolicy)
                put("prompt", prompt)
                put("enabled", enabled)
            }
        )
        val obj = json.parseToJsonElement(raw).jsonObject
        val autoElem = obj["automation"] ?: obj
        return json.decodeFromJsonElement(autoElem)
    }

    suspend fun updateLocalAutomation(
        automationId: String,
        name: String? = null,
        triggerType: String? = null,
        cron: String? = null,
        timeZone: String? = null,
        prompt: String? = null,
        triggerDescription: String? = null,
        eventTrigger: JsonObject? = null,
        unattendedPolicy: String? = null,
        enabled: Boolean? = null
    ): AutomationItem {
        val cleanPolicy = unattendedPolicy?.trim()?.takeIf { it.isNotEmpty() }
        val raw = requestRaw(
            "PATCH",
            "/local/automations/${encodeSegment(automationId)}",
            buildJsonObject {
                if (name != null) put("name", name)
                if (triggerType != null) put("triggerType", triggerType)
                if (cron != null) put("cron", cron)
                if (timeZone != null) put("timeZone", timeZone)
                if (triggerDescription != null) put("triggerDescription", triggerDescription)
                if (eventTrigger != null) put("eventTrigger", eventTrigger)
                if (cleanPolicy != null) put("unattendedPolicy", cleanPolicy)
                if (prompt != null) put("prompt", prompt)
                if (enabled != null) put("enabled", enabled)
            }.toString(),
            30L
        )
        val obj = json.parseToJsonElement(raw).jsonObject
        val autoElem = obj["automation"] ?: obj
        return json.decodeFromJsonElement(autoElem)
    }

    suspend fun getUnifiedLibrary(
        agentId: String? = null,
        kind: String = "all",
        query: String = "",
        sort: String = "recent",
        limit: Int = 50,
        cursor: String? = null
    ): UnifiedLibraryResponse {
        val params = buildList {
            if (!agentId.isNullOrBlank()) add("agentId=${encodeSegment(agentId)}")
            add("kind=${encodeSegment(kind)}")
            if (query.isNotBlank()) add("q=${encodeSegment(query)}")
            add("sort=${encodeSegment(sort)}")
            add("limit=${limit.coerceIn(1, 200)}")
            if (!cursor.isNullOrBlank()) add("cursor=${encodeSegment(cursor)}")
        }
        return getJson("/local/library?${params.joinToString("&")}")
    }

    suspend fun listLibraryLinks(agentId: String? = null): List<LibraryLinkItem> {
        val q = if (!agentId.isNullOrBlank()) "?agentId=${encodeSegment(agentId)}" else ""
        return getJson<LibraryLinksResponse>("/local/library/links$q").links
    }

    suspend fun createLibraryLink(
        agentId: String,
        url: String,
        title: String = "",
        description: String = ""
    ): LibraryLinkItem {
        val raw = postJsonRaw(
            "/local/library/links",
            buildJsonObject {
                put("agentId", agentId)
                put("url", url)
                if (title.isNotBlank()) put("title", title)
                if (description.isNotBlank()) put("description", description)
            }
        )
        val obj = json.parseToJsonElement(raw).jsonObject
        val elem = obj["link"] ?: obj
        return json.decodeFromJsonElement(elem)
    }

    suspend fun deleteLibraryLink(id: String) {
        requestRaw("DELETE", "/local/library/links/${encodeSegment(id)}", null, 20L)
    }

    suspend fun listLibraryPages(agentId: String? = null): List<LibraryPageItem> {
        val q = if (!agentId.isNullOrBlank()) "?agentId=${encodeSegment(agentId)}" else ""
        return getJson<LibraryPagesResponse>("/local/library/pages$q").pages
    }

    suspend fun createLibraryPage(
        agentId: String,
        title: String,
        content: String,
        isPublic: Boolean = false
    ): LibraryPageItem {
        val raw = postJsonRaw(
            "/local/library/pages",
            buildJsonObject {
                put("agentId", agentId)
                put("title", title)
                put("content", content)
                put("public", isPublic)
            }
        )
        val obj = json.parseToJsonElement(raw).jsonObject
        val elem = obj["page"] ?: obj
        return json.decodeFromJsonElement(elem)
    }

    suspend fun updateLibraryPage(pageId: String, title: String, content: String) {
        requestRaw(
            "PATCH",
            "/local/library/pages/${encodeSegment(pageId)}",
            buildJsonObject {
                put("title", title)
                put("content", content)
            }.toString(),
            20L
        )
    }

    suspend fun deleteLibraryPage(pageId: String) {
        requestRaw("DELETE", "/local/library/pages/${encodeSegment(pageId)}", null, 20L)
    }

    suspend fun listCanvases(agentId: String? = null): List<CanvasItem> {
        val q = if (!agentId.isNullOrBlank()) "?agentId=${encodeSegment(agentId)}" else ""
        return getJson<CanvasesListResponse>("/local/canvases$q").canvases
    }

    suspend fun getCanvas(canvasId: String): CanvasItem? {
        return getJson<CanvasEnvelope>("/local/canvases/${encodeSegment(canvasId)}").canvas
    }

    suspend fun setCanvasVisibility(canvasId: String, visibility: String): CanvasItem? {
        val raw = postJsonRaw(
            "/local/canvases/${encodeSegment(canvasId)}/visibility",
            buildJsonObject { put("visibility", visibility) }
        )
        return runCatching { json.decodeFromString<CanvasEnvelope>(raw).canvas }.getOrNull()
    }

    suspend fun getSkillDiff(
        skillId: String,
        fromVersion: Int? = null,
        toVersion: Int? = null
    ): SkillDiffResponse {
        val params = buildList {
            if (fromVersion != null) add("fromVersion=$fromVersion")
            if (toVersion != null) add("toVersion=$toVersion")
        }
        val q = if (params.isEmpty()) "" else "?${params.joinToString("&")}"
        return getJson("/local/skills/${encodeSegment(skillId)}/diff$q")
    }

    suspend fun updateSkillWithVersion(
        skillId: String,
        name: String,
        description: String?,
        content: String,
        expectedVersion: Int?
    ): JsonObject {
        val raw = requestRaw(
            "PUT",
            "/local/skills/${encodeSegment(skillId)}",
            buildJsonObject {
                put("name", name)
                if (description != null) put("description", description)
                put("content", content)
                if (expectedVersion != null) put("expectedVersion", expectedVersion)
            }.toString(),
            30L
        )
        return json.parseToJsonElement(raw).jsonObject
    }

    suspend fun listSkillReviews(agentId: String? = null, status: String? = null): List<SkillReviewItem> {
        val params = buildList {
            if (!agentId.isNullOrBlank()) add("agentId=${encodeSegment(agentId)}")
            if (!status.isNullOrBlank()) add("status=${encodeSegment(status)}")
        }
        val q = if (params.isEmpty()) "" else "?${params.joinToString("&")}"
        return getJson<SkillReviewsResponse>("/local/skills/reviews$q").reviews
    }

    suspend fun approveSkillReview(reviewId: String): SkillReviewItem? {
        val raw = postJsonRaw("/local/skills/reviews/${encodeSegment(reviewId)}/approve", JsonObject(emptyMap()))
        val obj = runCatching { json.parseToJsonElement(raw).jsonObject }.getOrNull()
        return obj?.get("review")?.let { runCatching { json.decodeFromJsonElement<SkillReviewItem>(it) }.getOrNull() }
    }

    suspend fun rejectSkillReview(reviewId: String): SkillReviewItem? {
        val raw = postJsonRaw("/local/skills/reviews/${encodeSegment(reviewId)}/reject", JsonObject(emptyMap()))
        val obj = runCatching { json.parseToJsonElement(raw).jsonObject }.getOrNull()
        return obj?.get("review")?.let { runCatching { json.decodeFromJsonElement<SkillReviewItem>(it) }.getOrNull() }
    }

    suspend fun listBotTemplates(): List<BotTemplateItem> {
        return getJson<BotTemplatesResponse>("/local/templates").templates
    }

    suspend fun exportBotTemplate(
        agentId: String,
        name: String? = null,
        description: String? = null,
        isPublic: Boolean = true
    ): BotTemplateExportResponse {
        return postJson(
            "/local/templates/export",
            buildJsonObject {
                put("agentId", agentId)
                if (!name.isNullOrBlank()) put("name", name)
                if (!description.isNullOrBlank()) put("description", description)
                put("public", isPublic)
            }
        )
    }

    suspend fun importBotTemplate(
        templateId: String? = null,
        shareId: String? = null,
        templateJson: JsonObject? = null,
        name: String? = null
    ): AgentSummary? {
        val raw = postJsonRaw(
            "/local/templates/import",
            buildJsonObject {
                if (!templateId.isNullOrBlank()) put("templateId", templateId)
                if (!shareId.isNullOrBlank()) put("shareId", shareId)
                if (templateJson != null) put("template", templateJson)
                if (!name.isNullOrBlank()) put("name", name)
            }
        )
        val obj = runCatching { json.parseToJsonElement(raw).jsonObject }.getOrNull()
        return obj?.get("agent")?.let { runCatching { json.decodeFromJsonElement<AgentSummary>(it) }.getOrNull() }
    }

    suspend fun deleteBotTemplate(templateId: String) {
        requestRaw("DELETE", "/local/templates/${encodeSegment(templateId)}", null, 20L)
    }

    suspend fun getMainAgentId(): String? {
        val raw = getRaw("/local/main-agent")
        val obj = runCatching { json.parseToJsonElement(raw).jsonObject }.getOrNull() ?: return null
        return obj["mainAgentId"]?.str?.takeIf { it.isNotBlank() }
    }

    suspend fun setMainAgentId(agentId: String?): String? {
        val normalized = agentId?.trim()?.takeIf { it.isNotBlank() }
        return try {
            val raw = requestRaw(
                "PUT",
                "/local/main-agent",
                buildJsonObject {
                    if (normalized == null) put("agentId", JsonNull) else put("agentId", normalized)
                }.toString(),
                20L
            )
            val obj = runCatching { json.parseToJsonElement(raw).jsonObject }.getOrNull() ?: return normalized
            obj["mainAgentId"]?.str?.takeIf { it.isNotBlank() }
        } catch (e: HostHttpException) {
            if (e.statusCode in setOf(404, 405, 501)) {
                val updated = setHostSettings(
                    buildJsonObject {
                        if (normalized == null) put("mainAgentId", JsonNull) else put("mainAgentId", normalized)
                    }
                )
                updated.mainAgentId?.takeIf { it.isNotBlank() } ?: normalized
            } else {
                throw e
            }
        }
    }

    suspend fun listTrays(): List<TrayItem> {
        return getJson<TraysResponse>("/local/trays").trays
    }

    suspend fun dismissTray(trayId: String) {
        postJsonRaw("/local/trays/${encodeSegment(trayId)}/dismiss", JsonObject(emptyMap()))
    }

    suspend fun clearTrays() {
        requestRaw("DELETE", "/local/trays", null, 20L)
    }

    suspend fun listThreads(agentId: String? = null): List<ThreadSummaryItem> {
        val q = if (!agentId.isNullOrBlank()) "?agentId=${encodeSegment(agentId)}" else ""
        return getJson<ThreadsResponse>("/local/threads$q").threads
    }

    suspend fun markTasksSeen(agentId: String? = null) {
        postJsonRaw(
            "/local/tasks/seen",
            buildJsonObject {
                if (!agentId.isNullOrBlank()) put("agentId", agentId)
            }
        )
    }

    suspend fun listVaultSecrets(scope: String? = null, agentId: String? = null): List<VaultSecretItem> {
        val params = buildList {
            if (!scope.isNullOrBlank()) add("scope=${encodeSegment(scope)}")
            if (!agentId.isNullOrBlank()) add("agentId=${encodeSegment(agentId)}")
        }
        val q = if (params.isEmpty()) "" else "?${params.joinToString("&")}"
        return getJson<VaultSecretsResponse>("/local/secrets$q").secrets
    }

    suspend fun createVaultSecret(
        name: String,
        value: String,
        scope: String = "global",
        agentId: String? = null,
        envVarName: String? = null,
        description: String = ""
    ): VaultSecretItem {
        val raw = postJsonRaw(
            "/local/secrets",
            buildJsonObject {
                put("name", name)
                put("value", value)
                put("scope", scope)
                if (scope == "agent" && !agentId.isNullOrBlank()) put("agentId", agentId)
                if (!envVarName.isNullOrBlank()) put("envVarName", envVarName)
                if (description.isNotBlank()) put("description", description)
            }
        )
        val obj = json.parseToJsonElement(raw).jsonObject
        return json.decodeFromJsonElement(obj["secret"] ?: obj)
    }

    suspend fun updateVaultSecret(
        secretId: String,
        name: String? = null,
        value: String? = null,
        scope: String? = null,
        agentId: String? = null,
        envVarName: String? = null,
        clearEnvVarName: Boolean = false,
        description: String? = null
    ): VaultSecretItem {
        val raw = requestRaw(
            "PATCH",
            "/local/secrets/${encodeSegment(secretId)}",
            buildUpdateVaultSecretPayload(
                name = name,
                value = value,
                scope = scope,
                agentId = agentId,
                envVarName = envVarName,
                clearEnvVarName = clearEnvVarName,
                description = description
            ).toString(),
            20L
        )
        val obj = json.parseToJsonElement(raw).jsonObject
        return json.decodeFromJsonElement(obj["secret"] ?: obj)
    }

    suspend fun deleteVaultSecret(secretId: String) {
        requestRaw("DELETE", "/local/secrets/${encodeSegment(secretId)}", null, 20L)
    }

    suspend fun revealVaultSecret(secretId: String): String {
        return postJson<VaultSecretRevealResponse>("/local/secrets/${encodeSegment(secretId)}/reveal", JsonObject(emptyMap())).value
    }

    // ---- Core HTTP helpers ----

    private suspend inline fun <reified T> rpc(
        method: String,
        args: JsonObject,
        timeoutSeconds: Long = 30L,
        fastInteractive: Boolean = false
    ): T {
        val raw = rpcRaw(method, args, timeoutSeconds, fastInteractive)
        return json.decodeFromString(raw)
    }

    private suspend fun rpcUnit(method: String, args: JsonObject) {
        rpcRaw(method, args)
    }

    private suspend fun rpcRaw(
        method: String,
        args: JsonObject,
        timeoutSeconds: Long = 30L,
        fastInteractive: Boolean = false,
        isTranscriptCall: Boolean = false
    ): String =
        requestRaw("POST", "/api/$method", args.toString(), timeoutSeconds, fastInteractive, isTranscriptCall)

    private suspend inline fun <reified T> getJson(path: String, fastInteractive: Boolean = false): T {
        val raw = getRaw(path, fastInteractive)
        return json.decodeFromString(raw)
    }

    private suspend fun getRaw(path: String, fastInteractive: Boolean = false): String =
        requestRaw("GET", path, null, 30L, fastInteractive)

    private suspend inline fun <reified T> postJson(path: String, body: JsonObject, timeoutSeconds: Long = 30L): T {
        val raw = postJsonRaw(path, body, timeoutSeconds)
        return json.decodeFromString(raw)
    }

    private suspend fun postJsonRaw(path: String, body: JsonObject, timeoutSeconds: Long = 30L): String =
        requestRaw("POST", path, body.toString(), timeoutSeconds)

    private suspend fun patchJsonRaw(path: String, body: JsonObject, timeoutSeconds: Long = 30L): String =
        requestRaw("PATCH", path, body.toString(), timeoutSeconds)

    private suspend inline fun <reified T> putJson(path: String, body: JsonObject): T {
        val raw = requestRaw("PUT", path, body.toString(), 30L)
        return json.decodeFromString(raw)
    }

    private suspend fun requestRaw(
        method: String,
        path: String,
        jsonBody: String?,
        timeoutSeconds: Long,
        fastInteractive: Boolean = false,
        isTranscriptCall: Boolean = false
    ): String =
        withContext(Dispatchers.IO) {
            val token = tokenProvider?.invoke() ?: Storage.getToken(context) ?: throw HostHttpException(401, "Missing token")
            var base = resolveGatewayUrl(forceRefresh = false)?.trimEnd('/') ?: throw HostHttpException(0, "Not paired")
            for (attempt in 0..1) {
                val client = when {
                    fastInteractive && attempt == 0 -> fastTranscriptClient
                    fastInteractive -> fastRetryClient
                    else -> clientForTimeout(timeoutSeconds)
                }
                val reqBuilder = Request.Builder()
                    .url("$base$path")
                    .header("Authorization", "Bearer $token")
                    .header("x-sand-slim-avatars", "1")
                    .header("x-rokbot-client", "rokbot-android-native/${BuildConfig.VERSION_NAME}")
                val bodyBytes = (jsonBody ?: "{}").toByteArray(StandardCharsets.UTF_8)
                val reqBody = if (isSafeToRetryOnTransportFailure(method, path, IOException())) {
                    bodyBytes.toRequestBody(jsonMediaType)
                } else {
                    oneShotBody(bodyBytes, jsonMediaType)
                }
                when (method) {
                    "GET" -> reqBuilder.get()
                    "POST" -> reqBuilder.post(reqBody)
                    "PUT" -> reqBuilder.put(reqBody)
                    "DELETE" -> reqBuilder.delete(if (jsonBody != null) reqBody else null)
                    else -> reqBuilder.method(method, reqBody)
                }
                val call = client.newCall(reqBuilder.build())
                if (fastInteractive) {
                    activeInteractiveCalls.add(call)
                }
                if (isTranscriptCall) {
                    activeTranscriptCalls.add(call)
                }
                val completionHandle = currentCoroutineContext()[Job]?.invokeOnCompletion { cause ->
                    if (cause != null) runCatching { call.cancel() }
                }
                try {
                    return@withContext call.execute().use { resp ->
                        val bodyStr = resp.body?.string().orEmpty()
                        if (!resp.isSuccessful) {
                            if (resp.code == 401) {
                                invalidateGatewayCache()
                            }
                            throw HostHttpException(resp.code, parseErrorMessage(resp.code, bodyStr))
                        }
                        runCatching { dev.rokbot.nativeapp.TailcatManager.get().onHealthyTraffic() }
                        bodyStr
                    }
                } catch (e: IOException) {
                    if (e is HostHttpException) throw e
                    if (call.isCanceled()) throw e
                    if (attempt == 0 && isSafeToRetryOnTransportFailure(method, path, e)) {
                        base = recoverTransportAndRefreshGateway(base) ?: throw e
                        continue
                    }
                    if (isLoopbackFailureWithDirectFallback(base, e)) {
                        runCatching { dev.rokbot.nativeapp.TailcatManager.get().markFallbackActive(20_000L) }
                        invalidateGatewayCache()
                    }
                    runCatching { dev.rokbot.nativeapp.TailcatManager.get().onRequestFailure(context) }
                    throw e
                } finally {
                    completionHandle?.dispose()
                    if (fastInteractive) {
                        activeInteractiveCalls.remove(call)
                    }
                    if (isTranscriptCall) {
                        activeTranscriptCalls.remove(call)
                    }
                }
            }
            throw HostHttpException(0, "Request failed")
        }

    private fun isLoopbackFailureWithDirectFallback(base: String, err: IOException): Boolean {
        if (gatewayUrlProvider != null || err is HostHttpException) return false
        val direct = Storage.getDirectFallbackUrl(context)
        if (direct.isBlank()) return false
        val host = runCatching { URI.create(base).host }.getOrNull().orEmpty()
        return dev.rokbot.nativeapp.GatewayEndpointRouter.isLoopbackHost(host)
    }

    fun parseErrorMessage(code: Int, rawBody: String): String {
        if (rawBody.isNotBlank()) {
            runCatching {
                val obj = json.parseToJsonElement(rawBody).jsonObject
                val errElem = obj["error"]
                when (errElem) {
                    is JsonPrimitive -> return errElem.content
                    is JsonObject -> errElem["error"]?.str?.let { return it }
                    else -> Unit
                }
                obj["message"]?.str?.let { return it }
            }
        }
        return when (code) {
            401 -> "Unauthorized (401)"
            403 -> "Permission denied (403)"
            404 -> "Not found (404)"
            413 -> "Payload too large (413)"
            429 -> "Rate limited (429)"
            else -> "Request failed ($code)"
        }
    }

    private fun sanitizeUploadFilename(raw: String): String {
        val cleaned = raw.replace(Regex("[/\\\\\\u0000-\\u001F]"), "_").trim()
        val safe = if (cleaned.isEmpty() || cleaned == "." || cleaned == "..") "attachment.bin" else cleaned
        return safe.take(220)
    }

    private fun encodeSegment(value: String): String =
        URLEncoder.encode(value, StandardCharsets.UTF_8.name()).replace("+", "%20")

    companion object {
        internal const val UPLOAD_CHUNK_READ_TIMEOUT_MS = 30_000L
        internal const val UPLOAD_CHUNK_WRITE_TIMEOUT_MS = 60_000L
        private const val SINGLE_CHUNK_WRITE_PROGRESS_WEIGHT = 0.85f

        internal fun isSafeToRetryOnTransportFailure(method: String, path: String, err: Throwable): Boolean {
            if (err is HostHttpException) return false
            if (err !is IOException) return false
            if (method.equals("GET", ignoreCase = true) || method.equals("HEAD", ignoreCase = true)) return true
            if (err is java.net.ConnectException) return true
            val normalizedPath = path.substringBefore('?')
            return normalizedPath.startsWith("/api/list") ||
                normalizedPath.startsWith("/api/get") ||
                normalizedPath == "/api/openAgentWindowed" ||
                normalizedPath.startsWith("/api/search")
        }

        fun buildRefreshModelOAuthPayload(
            profileId: String? = null,
            providerId: String? = null
        ): JsonObject = buildJsonObject {
            profileId?.trim()?.takeIf { it.isNotEmpty() }?.let { put("profileId", it) }
            providerId?.trim()?.takeIf { it.isNotEmpty() }?.let { put("providerId", it) }
        }

        private val MEMORY_XML_BLOCK_REGEX = Regex(
            "<(memory|agent_memory|bot_memory|user_memory|long_term_memory)>([\\s\\S]*?)</\\1>",
            RegexOption.IGNORE_CASE
        )

        private val MEMORY_HEADING_REGEX = Regex(
            "^(#{1,3})\\s*(?:(?:Memory|Long[- ]term Memory|Persistent Memory|Agent Memory|Bot Memory|User Memory)\\b|记忆|长期记忆|持久记忆)[^\\n]*$",
            setOf(RegexOption.IGNORE_CASE, RegexOption.MULTILINE)
        )

        fun extractMemoryFromSystemPrompt(systemText: String): String {
            if (systemText.isBlank()) return ""
            val sections = LinkedHashSet<String>()
            for (m in MEMORY_XML_BLOCK_REGEX.findAll(systemText)) {
                val inner = m.groupValues[2].trim()
                if (inner.isNotBlank()) sections.add(inner)
            }
            if (sections.isNotEmpty()) {
                return sections.joinToString("\n\n")
            }
            for (m in MEMORY_HEADING_REGEX.findAll(systemText)) {
                val level = m.groupValues[1].length
                val start = m.range.first
                val afterHeading = (m.range.last + 1).coerceAtMost(systemText.length)
                val rest = systemText.substring(afterHeading)
                val nextHeading = Regex("^#{1,$level}\\s+", RegexOption.MULTILINE).find(rest)
                val end = if (nextHeading != null) afterHeading + nextHeading.range.first else systemText.length
                val chunk = systemText.substring(start, end).trim()
                if (chunk.isNotBlank()) sections.add(chunk)
            }
            return sections.joinToString("\n\n")
        }

        fun extractMemoryFromContextJson(rawJson: String): String {
            val root = runCatching {
                HostEventDecoder.json.parseToJsonElement(rawJson) as? JsonObject
            }.getOrNull() ?: return ""
            val items = (root["items"] as? JsonArray)
                ?: (root["context"] as? JsonObject)?.get("items") as? JsonArray
                ?: return ""
            val systemTexts = mutableListOf<String>()
            for (el in items) {
                val obj = el as? JsonObject ?: continue
                val cat = obj["category"]?.str.orEmpty()
                if (cat.isNotBlank() && !cat.equals("system", ignoreCase = true)) continue
                val content = obj["content"]?.str ?: obj["text"]?.str.orEmpty()
                if (content.isNotBlank()) systemTexts.add(content)
            }
            return extractMemoryFromSystemPrompt(systemTexts.joinToString("\n\n"))
        }

        fun decodeBotToolPermissionsResponse(
            raw: String,
            fallbackAgentId: String = ""
        ): BotToolPermissions? {
            if (raw.isBlank()) return null
            return runCatching {
                val parsed = HostEventDecoder.json.decodeFromString<BotToolPermissionsResponse>(raw)
                if (!parsed.ok) return null
                parsed.resolve(fallbackAgentId)
            }.getOrNull()
        }

        internal fun parseVoiceCallResponse(
            raw: String,
            requestedCallId: String? = null
        ): VoiceCallRecord? {
            val trimmed = raw.trim()
            if (trimmed.isEmpty() || trimmed == "null") return null
            val elem = runCatching { HostEventDecoder.json.parseToJsonElement(trimmed) }.getOrNull()
                ?: return null
            val obj = elem as? JsonObject ?: return null

            fun decodeRecord(target: JsonObject): VoiceCallRecord? {
                val direct = runCatching {
                    HostEventDecoder.json.decodeFromJsonElement<VoiceCallRecord>(target)
                }.getOrNull()
                val rawTurns = (target["turns"] as? JsonArray)?.mapIndexedNotNull { idx, te ->
                    val tObj = te as? JsonObject ?: return@mapIndexedNotNull null
                    val text = tObj["text"]?.str ?: tObj["content"]?.str ?: return@mapIndexedNotNull null
                    val atMs = tObj["atMs"]?.longVal ?: 0L
                    VoiceCallTurn(
                        id = tObj["id"]?.str ?: "${requestedCallId ?: "vc"}-t$idx",
                        speaker = tObj["speaker"]?.str ?: tObj["role"]?.str ?: "assistant",
                        text = text,
                        atMs = atMs,
                        timestampMs = tObj["timestampMs"]?.longVal ?: atMs,
                        hasCachedAudio = tObj["hasCachedAudio"]?.boolVal == true
                    )
                }.orEmpty()
                val callId = direct?.callId?.takeIf { it.isNotBlank() }
                    ?: direct?.id?.takeIf { it.isNotBlank() }
                    ?: target["callId"]?.str?.takeIf { it.isNotBlank() }
                    ?: target["id"]?.str?.takeIf { it.isNotBlank() }
                    ?: requestedCallId.orEmpty()
                val turns = if (direct != null && direct.turns.isNotEmpty()) direct.turns else rawTurns
                val startedAt = direct?.startedAtMs?.takeIf { it > 0L } ?: target["startedAtMs"]?.longVal ?: 0L
                val endedAt = direct?.endedAtMs?.takeIf { it > 0L } ?: target["endedAtMs"]?.longVal ?: 0L
                val durationMs = direct?.durationMs?.takeIf { it > 0L } ?: target["durationMs"]?.longVal
                    ?: if (startedAt > 0L && endedAt > startedAt) endedAt - startedAt else 0L
                return VoiceCallRecord(
                    callId = callId,
                    id = direct?.id?.takeIf { it.isNotBlank() } ?: target["id"]?.str.orEmpty(),
                    durationMs = durationMs,
                    startedAtMs = startedAt,
                    endedAtMs = endedAt,
                    ending = direct?.ending ?: target["ending"]?.str,
                    description = direct?.description ?: target["description"]?.str,
                    summary = direct?.summary ?: target["summary"]?.str,
                    turnCount = direct?.turnCount ?: target["turnCount"]?.longVal?.toInt(),
                    turns = turns
                )
            }

            // Native Host wrapper: { active, callId?, startedAt?, lastCall }
            if (obj.containsKey("lastCall") || (obj.containsKey("active") && !obj.containsKey("turns") && !obj.containsKey("callId"))) {
                val last = obj["lastCall"] as? JsonObject ?: return null
                val lastId = last["callId"]?.str?.takeIf { it.isNotBlank() }
                    ?: last["id"]?.str?.takeIf { it.isNotBlank() }
                if (!requestedCallId.isNullOrBlank() && !lastId.isNullOrBlank() && lastId != requestedCallId) {
                    return null
                }
                return decodeRecord(last)
            }

            // Optional { call: { ... } } wrapper
            val nestedCall = obj["call"] as? JsonObject
            if (nestedCall != null && obj["turns"] !is JsonArray) {
                return decodeRecord(nestedCall)
            }

            // Legacy Host direct object: { callId, startedAtMs, endedAtMs, durationMs, ending, turns }
            return decodeRecord(obj)
        }
    }
}
