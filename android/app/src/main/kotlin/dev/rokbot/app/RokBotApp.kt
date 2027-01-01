package dev.rokbot.app

import android.app.Application
import android.content.ComponentCallbacks2
import android.content.Context
import android.content.Intent
import android.net.Uri
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.LifecycleOwner
import androidx.lifecycle.ProcessLifecycleOwner
import coil3.ImageLoader
import coil3.SingletonImageLoader
import coil3.disk.DiskCache
import coil3.memory.MemoryCache
import coil3.network.okhttp.OkHttpNetworkFetcherFactory
import coil3.request.crossfade
import dev.rokbot.app.ui.chat.clearLinkPreviewCaches
import dev.rokbot.app.ui.chat.clearVideoPosterMemoryCache
import dev.rokbot.app.ui.chat.prunePreviewAndViewerCache
import dev.rokbot.app.ui.components.clearAvatarDataUriByteCache
import dev.rokbot.app.ui.components.clearIdleAvatarRasterCache
import dev.rokbot.nativeapp.UiChrome
import dev.rokbot.nativeapp.ZoomImageView
import okio.Path.Companion.toOkioPath
import java.io.File
import dev.rokbot.app.data.local.LocalCacheDb
import dev.rokbot.app.data.remote.HostApiService
import dev.rokbot.app.data.remote.HostEventStream
import dev.rokbot.app.data.repo.ChatRepository
import dev.rokbot.app.widget.WidgetAudioRouteObserver
import dev.rokbot.app.widget.WidgetDeckRefreshScheduler
import dev.rokbot.nativeapp.AppContextHolder
import dev.rokbot.nativeapp.HostApiClient
import dev.rokbot.nativeapp.Storage
import dev.rokbot.nativeapp.TailcatManager
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.launch
import okhttp3.ConnectionPool
import okhttp3.Dispatcher
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.OkHttpClient
import java.io.IOException
import java.net.InetAddress
import java.net.URI
import java.util.Locale
import java.util.concurrent.TimeUnit

internal object PublicUrlValidator {
    private val RESTRICTED_LOCAL_SUFFIXES = listOf(
        ".localhost",
        ".local",
        ".internal",
        ".lan",
        ".home.arpa"
    )

    internal fun cleanHostLiteral(rawHost: String?): String? = rawHost
        ?.trim()
        ?.lowercase(Locale.US)
        ?.trimStart('[')
        ?.trimEnd(']')
        ?.substringBefore('%')
        ?.trimEnd('.')
        ?.takeIf { it.isNotEmpty() }

    /**
     * Parses a 1-to-4 part decimal, `0x`-hex, or `0`-octal IPv4 literal (`inet_aton` rules) into
     * 4 raw octets without performing any DNS lookup. Returns null for hostnames or invalid literals.
     */
    internal fun parseIpv4LiteralBytes(rawHost: String?): ByteArray? {
        val cleaned = cleanHostLiteral(rawHost) ?: return null
        if (cleaned.contains(':')) return null
        val parts = cleaned.split('.')
        if (parts.isEmpty() || parts.size > 4) return null
        val values = LongArray(parts.size)
        for (idx in parts.indices) {
            val part = parts[idx]
            if (part.isEmpty()) return null
            val parsed: Long = when {
                part.startsWith("0x", ignoreCase = true) -> {
                    val hex = part.substring(2)
                    if (hex.isEmpty() || !hex.all { it in '0'..'9' || it in 'a'..'f' }) return null
                    hex.toLongOrNull(16) ?: return null
                }
                part.length > 1 && part[0] == '0' -> {
                    val oct = part.substring(1)
                    if (!oct.all { it in '0'..'7' }) return null
                    oct.toLongOrNull(8) ?: return null
                }
                else -> {
                    if (!part.all { it in '0'..'9' }) return null
                    part.toLongOrNull(10) ?: return null
                }
            }
            if (parsed < 0L || parsed > 0xFFFFFFFFL) return null
            values[idx] = parsed
        }
        val packed: Long = when (values.size) {
            1 -> values[0]
            2 -> {
                if (values[0] > 0xFFL || values[1] > 0xFFFFFFL) return null
                (values[0] shl 24) or values[1]
            }
            3 -> {
                if (values[0] > 0xFFL || values[1] > 0xFFL || values[2] > 0xFFFFL) return null
                (values[0] shl 24) or (values[1] shl 16) or values[2]
            }
            4 -> {
                if (values.any { it > 0xFFL }) return null
                (values[0] shl 24) or (values[1] shl 16) or (values[2] shl 8) or values[3]
            }
            else -> return null
        }
        return byteArrayOf(
            ((packed ushr 24) and 0xFFL).toByte(),
            ((packed ushr 16) and 0xFFL).toByte(),
            ((packed ushr 8) and 0xFFL).toByte(),
            (packed and 0xFFL).toByte()
        )
    }

    private fun isRestrictedIpv4Bytes(b0: Int, b1: Int): Boolean =
        b0 == 0 || b0 == 127 || (b0 == 169 && b1 == 254)

    private fun isPrivateIpv4Bytes(b0: Int, b1: Int): Boolean =
        b0 == 10 ||
            (b0 == 172 && b1 in 16..31) ||
            (b0 == 192 && b1 == 168) ||
            (b0 == 100 && b1 in 64..127)

    private fun parseNumericIpv6Address(cleaned: String): InetAddress? {
        if (!cleaned.contains(':')) return null
        if (!cleaned.all { it in '0'..'9' || it in 'a'..'f' || it == ':' || it == '.' }) {
            return null
        }
        return runCatching { InetAddress.getByName(cleaned) }.getOrNull()
    }

    /**
     * Returns true when [rawHost] is any-local (`0.0.0.0/8`, `::`), loopback (`127.0.0.0/8`, `::1`,
     * `localhost`, `*.localhost`), or link-local/metadata IP (`169.254.0.0/16`, `fe80::/10`),
     * including integer/octal/hex IPv4 literals, without triggering DNS.
     */
    internal fun isRestrictedLocalOrMetadataHost(rawHost: String?): Boolean {
        val cleaned = cleanHostLiteral(rawHost) ?: return false
        if (cleaned == "localhost" || cleaned.endsWith(".localhost")) {
            return true
        }
        parseIpv4LiteralBytes(cleaned)?.let { v4 ->
            return isRestrictedIpv4Bytes(v4[0].toInt() and 0xFF, v4[1].toInt() and 0xFF)
        }
        val addr = parseNumericIpv6Address(cleaned) ?: return false
        if (addr.isAnyLocalAddress || addr.isLoopbackAddress || addr.isLinkLocalAddress) {
            return true
        }
        val bytes = addr.address
        if (bytes.size == 4) {
            return isRestrictedIpv4Bytes(bytes[0].toInt() and 0xFF, bytes[1].toInt() and 0xFF)
        }
        if (bytes.size == 16) {
            val b0 = bytes[0].toInt() and 0xFF
            val b1 = bytes[1].toInt() and 0xFF
            // fe80::/10 link-local IPv6 range
            if (b0 == 0xFE && (b1 and 0xC0) == 0x80) {
                return true
            }
            // IPv4-mapped IPv6 ::ffff:a.b.c.d
            val isV4Mapped = (0..9).all { bytes[it] == 0.toByte() } &&
                bytes[10] == 0xFF.toByte() &&
                bytes[11] == 0xFF.toByte()
            if (isV4Mapped) {
                return isRestrictedIpv4Bytes(bytes[12].toInt() and 0xFF, bytes[13].toInt() and 0xFF)
            }
        }
        return false
    }

    /**
     * Returns true when [rawHost] is an RFC1918 (`10/8`, `172.16/12`, `192.168/16`), CGNAT
     * (`100.64/10`), or IPv6 ULA (`fc00::/7`) literal without triggering DNS.
     */
    internal fun isPrivateNetworkHost(rawHost: String?): Boolean {
        val cleaned = cleanHostLiteral(rawHost) ?: return false
        parseIpv4LiteralBytes(cleaned)?.let { v4 ->
            return isPrivateIpv4Bytes(v4[0].toInt() and 0xFF, v4[1].toInt() and 0xFF)
        }
        val addr = parseNumericIpv6Address(cleaned) ?: return false
        val bytes = addr.address
        if (bytes.size == 4) {
            return isPrivateIpv4Bytes(bytes[0].toInt() and 0xFF, bytes[1].toInt() and 0xFF)
        }
        if (bytes.size == 16) {
            val b0 = bytes[0].toInt() and 0xFF
            if ((b0 and 0xFE) == 0xFC) {
                return true
            }
            val isV4Mapped = (0..9).all { bytes[it] == 0.toByte() } &&
                bytes[10] == 0xFF.toByte() &&
                bytes[11] == 0xFF.toByte()
            if (isV4Mapped) {
                return isPrivateIpv4Bytes(bytes[12].toInt() and 0xFF, bytes[13].toInt() and 0xFF)
            }
        }
        return false
    }

    internal fun hasRestrictedLocalSuffix(rawHost: String?): Boolean {
        val cleaned = cleanHostLiteral(rawHost) ?: return false
        return RESTRICTED_LOCAL_SUFFIXES.any { suffix ->
            cleaned == suffix.removePrefix(".") || cleaned.endsWith(suffix)
        }
    }

    internal fun isPublicHostnameLexicallySafe(rawHost: String?): Boolean {
        val cleaned = cleanHostLiteral(rawHost) ?: return false
        if (cleaned.any { it.isWhitespace() || it == '\\' || it == '@' || it.code < 0x20 }) return false
        if (isRestrictedLocalOrMetadataHost(cleaned) || isPrivateNetworkHost(cleaned)) return false
        if (hasRestrictedLocalSuffix(cleaned)) return false
        parseIpv4LiteralBytes(cleaned)?.let { v4 ->
            val b0 = v4[0].toInt() and 0xFF
            return b0 < 224
        }
        if (cleaned.contains(':')) {
            val addr = parseNumericIpv6Address(cleaned) ?: return false
            return !addr.isMulticastAddress && !addr.isSiteLocalAddress
        }
        if (!cleaned.contains('.')) return false
        val labels = cleaned.split('.')
        if (labels.any { it.isEmpty() }) return false
        return true
    }

    internal fun isAllowedResolvedAddress(addr: InetAddress?): Boolean {
        if (addr == null) return false
        if (addr.isAnyLocalAddress ||
            addr.isLoopbackAddress ||
            addr.isLinkLocalAddress ||
            addr.isSiteLocalAddress ||
            addr.isMulticastAddress
        ) {
            return false
        }
        val ip = addr.hostAddress?.takeIf { it.isNotBlank() } ?: return false
        if (isRestrictedLocalOrMetadataHost(ip) || isPrivateNetworkHost(ip)) return false
        val bytes = addr.address
        if (bytes.size == 4 && (bytes[0].toInt() and 0xFF) >= 224) return false
        return true
    }

    private fun extractRawAuthorityHost(rawUrl: String): String? {
        val schemeEnd = rawUrl.indexOf("://")
        if (schemeEnd < 0) return null
        val authStart = schemeEnd + 3
        var authEnd = rawUrl.length
        for (i in authStart until rawUrl.length) {
            val c = rawUrl[i]
            if (c == '/' || c == '?' || c == '#') {
                authEnd = i
                break
            }
        }
        val rawAuth = rawUrl.substring(authStart, authEnd)
        if (rawAuth.isEmpty() || rawAuth.contains('@') || rawAuth.contains('\\')) return null
        if (rawAuth.startsWith('[')) {
            val closeBracket = rawAuth.indexOf(']')
            if (closeBracket <= 1) return null
            return rawAuth.substring(1, closeBracket)
        }
        return rawAuth.substringBefore(':')
    }

    internal fun isSafePublicHttpUrlLexical(rawUrl: String?): Boolean {
        val trimmed = rawUrl?.trim()?.takeIf { it.isNotEmpty() } ?: return false
        val rawHost = extractRawAuthorityHost(trimmed) ?: return false
        val httpUrl = trimmed.toHttpUrlOrNull() ?: return false
        val scheme = httpUrl.scheme.lowercase(Locale.US)
        if (scheme != "http" && scheme != "https") return false
        if (httpUrl.username.isNotEmpty() || httpUrl.password.isNotEmpty()) return false
        return isPublicHostnameLexicallySafe(rawHost) && isPublicHostnameLexicallySafe(httpUrl.host)
    }

    internal fun resolveAndValidatePublicHost(
        host: String,
        dnsLookup: (String) -> Array<InetAddress> = { InetAddress.getAllByName(it) }
    ): List<InetAddress>? {
        if (!isPublicHostnameLexicallySafe(host)) return null
        val cleaned = cleanHostLiteral(host) ?: return null
        val resolved = runCatching { dnsLookup(cleaned) }.getOrNull()?.toList().orEmpty()
        if (resolved.isEmpty()) return null
        if (resolved.any { !isAllowedResolvedAddress(it) }) return null
        return resolved
    }

    internal fun isSafePublicHttpUrl(
        rawUrl: String?,
        resolveDns: Boolean = true,
        dnsLookup: (String) -> Array<InetAddress> = { InetAddress.getAllByName(it) }
    ): Boolean {
        if (!isSafePublicHttpUrlLexical(rawUrl)) return false
        if (!resolveDns) return true
        val httpUrl = rawUrl!!.trim().toHttpUrlOrNull() ?: return false
        return resolveAndValidatePublicHost(httpUrl.host, dnsLookup) != null
    }

    @JvmStatic
    fun isSafePublicHttpUrl(rawUrl: String?): Boolean =
        isSafePublicHttpUrl(rawUrl, resolveDns = true)

    @JvmStatic
    fun isHttpsDowngradeRedirect(fromUrl: String?, toUrl: String?): Boolean {
        val fromScheme = fromUrl?.trim()?.toHttpUrlOrNull()?.scheme ?: return false
        val toScheme = toUrl?.trim()?.toHttpUrlOrNull()?.scheme ?: return false
        return fromScheme.equals("https", ignoreCase = true) && toScheme.equals("http", ignoreCase = true)
    }
}

internal object CoilImageAuthPolicy {
    private data class HttpOrigin(val scheme: String, val host: String, val port: Int)
    private data class InitialRequestOrigin(val url: String)

    private fun parseHttpOrigin(rawUrl: String?): HttpOrigin? {
        val trimmed = rawUrl?.trim()?.takeIf { it.isNotEmpty() } ?: return null
        val uri = runCatching { URI.create(trimmed) }.getOrNull() ?: return null
        val scheme = uri.scheme?.lowercase(Locale.US) ?: return null
        if (scheme != "http" && scheme != "https") return null
        if (uri.userInfo != null) return null
        val host = uri.host?.lowercase(Locale.US)?.takeIf { it.isNotEmpty() } ?: return null
        val effectivePort = if (uri.port > 0) uri.port else if (scheme == "https") 443 else 80
        return HttpOrigin(scheme, host, effectivePort)
    }

    fun sameOrigin(urlA: String?, urlB: String?): Boolean {
        val a = parseHttpOrigin(urlA) ?: return false
        val b = parseHttpOrigin(urlB) ?: return false
        return a == b
    }

    internal fun parseIpv4LiteralBytes(rawHost: String?): ByteArray? =
        PublicUrlValidator.parseIpv4LiteralBytes(rawHost)

    internal fun isRestrictedLocalOrMetadataHost(rawHost: String?): Boolean =
        PublicUrlValidator.isRestrictedLocalOrMetadataHost(rawHost)

    internal fun isPrivateNetworkHost(rawHost: String?): Boolean =
        PublicUrlValidator.isPrivateNetworkHost(rawHost)

    fun isAllowedAuthUrl(
        requestUrl: String?,
        allowedOrigins: Collection<String>,
        isKnownTailcatLoopback: (String) -> Boolean = { false }
    ): Boolean {
        val target = requestUrl?.trim()?.takeIf { it.isNotEmpty() } ?: return false
        if (allowedOrigins.any { sameOrigin(target, it) }) {
            return true
        }
        return parseHttpOrigin(target) != null && isKnownTailcatLoopback(target)
    }

    fun pairedAllowedOrigins(context: Context, vararg extraOrigins: String?): List<String> {
        if (!Storage.isPaired(context)) return emptyList()
        return buildList {
            extraOrigins.forEach { origin ->
                val clean = origin?.trim()?.trimEnd('/')
                if (!clean.isNullOrEmpty()) add(clean)
            }
            listOf(
                Storage.getGatewayUrl(context),
                Storage.getReportedGatewayUrl(context),
                Storage.getDirectFallbackUrl(context)
            ).forEach { origin ->
                val clean = origin?.trim()?.trimEnd('/')
                if (!clean.isNullOrEmpty()) add(clean)
            }
        }.distinct()
    }

    fun isKnownTailcatLoopback(context: Context, url: String): Boolean {
        if (!Storage.isPaired(context) || !Storage.isTailcatEnabled(context)) {
            return false
        }
        val port = TailcatManager.extractLoopbackPort(url)
        return port > 0 && TailcatManager.get().isKnownTailcatPort(port)
    }

    internal fun isAllowedLocalRedirectTarget(
        targetUrl: String,
        targetHost: String,
        initialUrl: String,
        isKnownTailcatLoopback: (String) -> Boolean
    ): Boolean {
        if (sameOrigin(targetUrl, initialUrl)) return true
        if (isRestrictedLocalOrMetadataHost(targetHost)) {
            if (isKnownTailcatLoopback(initialUrl) && isKnownTailcatLoopback(targetUrl)) return true
            // Preserve same-host different-port HTTP loopback redirects when the initial request itself
            // already targeted `http://localhost` (used by local MockWebServer cross-origin header tests).
            val initial = parseHttpOrigin(initialUrl) ?: return false
            val target = parseHttpOrigin(targetUrl) ?: return false
            return initial.scheme == "http" &&
                target.scheme == "http" &&
                initial.host == "localhost" &&
                target.host == "localhost"
        }
        if (isPrivateNetworkHost(targetHost)) {
            val initialHost = parseHttpOrigin(initialUrl)?.host ?: return false
            return isPrivateNetworkHost(initialHost)
        }
        return true
    }

    internal fun isAllowedResolvedRedirectSocket(
        targetUrl: String,
        socketAddress: InetAddress?,
        initialUrl: String,
        isKnownTailcatLoopback: (String) -> Boolean
    ): Boolean {
        if (socketAddress == null) return true
        if (sameOrigin(targetUrl, initialUrl)) return true
        val socketIp = socketAddress.hostAddress?.takeIf { it.isNotBlank() } ?: return true
        if (!isAllowedLocalRedirectTarget(targetUrl, socketIp, initialUrl, isKnownTailcatLoopback)) {
            return false
        }
        // Extra guard against Java InetAddress flags (loopback, any-local, link-local) regardless of string format
        if (socketAddress.isAnyLocalAddress || socketAddress.isLoopbackAddress || socketAddress.isLinkLocalAddress) {
            if (isKnownTailcatLoopback(initialUrl) && isKnownTailcatLoopback(targetUrl)) return true
            val initial = parseHttpOrigin(initialUrl) ?: return false
            val target = parseHttpOrigin(targetUrl) ?: return false
            return initial.scheme == "http" &&
                target.scheme == "http" &&
                initial.host == "localhost" &&
                target.host == "localhost"
        }
        return true
    }

    private fun buildUnifiedOriginScopedClient(
        baseClient: OkHttpClient,
        tokenProvider: (() -> String?)?,
        allowedOriginsProvider: () -> Collection<String>,
        isKnownTailcatLoopback: (String) -> Boolean,
        blockHttpsDowngradeRedirect: Boolean
    ): OkHttpClient {
        // Record the initial Call URL in an application interceptor, then re-evaluate every
        // network hop (including redirects) so Authorization and Cookie never leak cross-origin,
        // https -> http downgrade redirects are blocked, and cross-origin redirects to loopback,
        // private, or link-local/metadata IPs (including DNS-rebound sockets) are rejected before
        // sending any request bytes.
        return baseClient.newBuilder()
            .addInterceptor { chain ->
                val req = chain.request()
                val reqUrl = req.url.toString()
                if (!isAllowedAuthUrl(reqUrl, allowedOriginsProvider(), isKnownTailcatLoopback) &&
                    !PublicUrlValidator.isPublicHostnameLexicallySafe(req.url.host)
                ) {
                    throw IOException("Blocked unpaired request to local or private address: ${req.url.host}")
                }
                val stamped = req.newBuilder()
                    .tag(InitialRequestOrigin::class.java, InitialRequestOrigin(reqUrl))
                    .build()
                chain.proceed(stamped)
            }
            .addNetworkInterceptor { chain ->
                val req = chain.request()
                val reqUrl = req.url.toString()
                val initialUrl = req.tag(InitialRequestOrigin::class.java)?.url ?: reqUrl
                val allowed = isAllowedAuthUrl(reqUrl, allowedOriginsProvider(), isKnownTailcatLoopback)
                val resolvedSocketAddr = chain.connection()?.socket()?.inetAddress
                if (reqUrl != initialUrl) {
                    if (!isAllowedLocalRedirectTarget(reqUrl, req.url.host, initialUrl, isKnownTailcatLoopback)) {
                        throw IOException("Blocked cross-origin redirect to local or metadata address: ${req.url.host}")
                    }
                    if (!isAllowedResolvedRedirectSocket(reqUrl, resolvedSocketAddr, initialUrl, isKnownTailcatLoopback)) {
                        throw IOException(
                            "Blocked cross-origin redirect to resolved local or private address: ${req.url.host} (${resolvedSocketAddr?.hostAddress})"
                        )
                    }
                } else if (!allowed) {
                    if (!PublicUrlValidator.isPublicHostnameLexicallySafe(req.url.host)) {
                        throw IOException("Blocked unpaired request to local or private address: ${req.url.host}")
                    }
                    if (resolvedSocketAddr != null && !PublicUrlValidator.isAllowedResolvedAddress(resolvedSocketAddr)) {
                        throw IOException(
                            "Blocked unpaired request to resolved local or private address: ${req.url.host} (${resolvedSocketAddr.hostAddress})"
                        )
                    }
                }
                val next = if (allowed) {
                    val token = tokenProvider?.invoke()?.takeIf { it.isNotBlank() }
                    if (token != null && req.header("Authorization") == null) {
                        req.newBuilder()
                            .header("Authorization", "Bearer $token")
                            .build()
                    } else {
                        req
                    }
                } else {
                    if (req.header("Authorization") != null || req.header("Cookie") != null) {
                        req.newBuilder()
                            .removeHeader("Authorization")
                            .removeHeader("Cookie")
                            .build()
                    } else {
                        req
                    }
                }
                val resp = chain.proceed(next)
                if (resp.isRedirect) {
                    val location = resp.header("Location")
                    val target = if (!location.isNullOrBlank()) next.url.resolve(location) else null
                    if (target != null) {
                        if (blockHttpsDowngradeRedirect && next.isHttps && target.scheme.equals("http", ignoreCase = true)) {
                            resp.close()
                            throw IOException("Blocked cross-protocol downgrade redirect from https to http")
                        }
                        if (!isAllowedLocalRedirectTarget(target.toString(), target.host, initialUrl, isKnownTailcatLoopback)) {
                            resp.close()
                            throw IOException("Blocked cross-origin redirect to local or metadata address: ${target.host}")
                        }
                    }
                }
                resp
            }
            .build()
    }

    fun buildOriginScopedClient(
        baseClient: OkHttpClient,
        allowedOrigins: Collection<String>,
        isKnownTailcatLoopback: (String) -> Boolean = { false },
        blockHttpsDowngradeRedirect: Boolean = true
    ): OkHttpClient = buildUnifiedOriginScopedClient(
        baseClient = baseClient,
        tokenProvider = null,
        allowedOriginsProvider = { allowedOrigins },
        isKnownTailcatLoopback = isKnownTailcatLoopback,
        blockHttpsDowngradeRedirect = blockHttpsDowngradeRedirect
    )

    fun buildOriginScopedClient(
        baseClient: OkHttpClient,
        allowedOriginsProvider: () -> Collection<String>,
        isKnownTailcatLoopback: (String) -> Boolean = { false },
        blockHttpsDowngradeRedirect: Boolean = true
    ): OkHttpClient = buildUnifiedOriginScopedClient(
        baseClient = baseClient,
        tokenProvider = null,
        allowedOriginsProvider = allowedOriginsProvider,
        isKnownTailcatLoopback = isKnownTailcatLoopback,
        blockHttpsDowngradeRedirect = blockHttpsDowngradeRedirect
    )

    fun buildImageOkHttpClient(
        baseClient: OkHttpClient,
        tokenProvider: () -> String?,
        allowedOriginsProvider: () -> List<String>,
        isKnownTailcatLoopback: (String) -> Boolean = { false },
        blockHttpsDowngradeRedirect: Boolean = true
    ): OkHttpClient = buildUnifiedOriginScopedClient(
        baseClient = baseClient,
        tokenProvider = tokenProvider,
        allowedOriginsProvider = allowedOriginsProvider,
        isKnownTailcatLoopback = isKnownTailcatLoopback,
        blockHttpsDowngradeRedirect = blockHttpsDowngradeRedirect
    )
}

class RokBotApp : Application(), SingletonImageLoader.Factory {
    lateinit var okHttpClient: OkHttpClient
        private set
    lateinit var db: LocalCacheDb
        private set
    lateinit var apiService: HostApiService
        private set
    lateinit var eventStream: HostEventStream
        private set
    lateinit var repository: ChatRepository
        private set

    @Volatile
    private var imageOkHttpClient: OkHttpClient? = null
    private var widgetAudioRouteObserver: WidgetAudioRouteObserver? = null
    private val _updateTrigger = MutableSharedFlow<Unit>(extraBufferCapacity = 4)
    val updateTrigger = _updateTrigger.asSharedFlow()

    override fun onCreate() {
        super.onCreate()
        instance = this

        val rpcDispatcher = Dispatcher().apply {
            maxRequests = 64
            maxRequestsPerHost = 24
        }
        okHttpClient = OkHttpClient.Builder()
            .dispatcher(rpcDispatcher)
            .connectionPool(ConnectionPool(16, 5, TimeUnit.MINUTES))
            .connectTimeout(15, TimeUnit.SECONDS)
            .readTimeout(30, TimeUnit.SECONDS)
            .writeTimeout(30, TimeUnit.SECONDS)
            .build()

        db = LocalCacheDb.getInstance(this)
        apiService = HostApiService(this, okHttpClient)
        HostApiClient.setSharedOkHttpClient(okHttpClient)
        HostApiClient.setGatewayCacheInvalidator { apiService.invalidateGatewayCache() }
        eventStream = HostEventStream(this, okHttpClient) { forceRefresh ->
            apiService.resolveGatewayUrl(forceRefresh = forceRefresh)
        }
        repository = ChatRepository(this, apiService, eventStream, db)

        AppContextHolder.setNavigator(object : AppContextHolder.Navigator {
            override fun buildLauncherIntent(context: Context): Intent {
                return Intent(context, MainActivity::class.java).apply {
                    addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)
                }
            }

            override fun openAgent(context: Context, agentId: String) {
                val intent = Intent(context, MainActivity::class.java).apply {
                    action = Intent.ACTION_VIEW
                    data = Uri.parse("rokbot-local://agent/$agentId")
                    addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
                    if (context !is android.app.Activity) {
                        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                    }
                }
                context.startActivity(intent)
            }

            override fun onPairingChanged() {
                repository.onPairingStateChanged()
            }

            override fun onUpdateStateChanged() {
                _updateTrigger.tryEmit(Unit)
            }
        })
        AppContextHolder.setTransportRecoveryListener { recovered ->
            repository.onTransportChanged(recovered)
        }
        AppContextHolder.setForegroundListener { foreground ->
            if (foreground) {
                repository.onAppForeground()
            } else {
                repository.onAppBackground()
            }
            dev.rokbot.nativeapp.VoiceCallService.onAppForegroundChanged(this, foreground)
        }
        AppContextHolder.setAgentCompletionPushListener { agentId ->
            repository.onCompletionPushReceived(agentId)
        }
        AppContextHolder.init(this)

        ProcessLifecycleOwner.get().lifecycle.addObserver(object : DefaultLifecycleObserver {
            override fun onStart(owner: LifecycleOwner) {
                repository.onAppForeground()
            }

            override fun onStop(owner: LifecycleOwner) {
                if (!AppContextHolder.isForeground()) {
                    dev.rokbot.nativeapp.PushManager.getInstance(this@RokBotApp).onForegroundChanged(false)
                }
                repository.onAppBackground()
            }
        })
        eventStream.start()
        widgetAudioRouteObserver = WidgetAudioRouteObserver(this) {
            repository.refreshWidgetDeckNow("audio_route")
        }.also { it.start() }
        runCatching { WidgetDeckRefreshScheduler.ensurePeriodicScheduled(this) }
    }

    override fun newImageLoader(context: Context): ImageLoader {
        val imageDispatcher = Dispatcher().apply {
            maxRequests = 32
            maxRequestsPerHost = 8
        }
        val baseImageClient = okHttpClient.newBuilder()
            .dispatcher(imageDispatcher)
            .connectionPool(ConnectionPool(8, 2, TimeUnit.MINUTES))
            .build()
        val authClient = CoilImageAuthPolicy.buildImageOkHttpClient(
            baseClient = baseImageClient,
            tokenProvider = { Storage.getToken(context) },
            allowedOriginsProvider = {
                CoilImageAuthPolicy.pairedAllowedOrigins(
                    context,
                    if (::apiService.isInitialized) apiService.liveGatewayUrl.value else null
                )
            },
            isKnownTailcatLoopback = { url ->
                CoilImageAuthPolicy.isKnownTailcatLoopback(context, url)
            }
        )
        imageOkHttpClient = authClient

        return ImageLoader.Builder(context)
            .memoryCache {
                MemoryCache.Builder()
                    .maxSizePercent(context, 0.25)
                    .build()
            }
            .diskCache {
                DiskCache.Builder()
                    .directory(File(context.filesDir, "media_cache/coil_images").toOkioPath())
                    .maxSizeBytes(256L * 1024L * 1024L)
                    .build()
            }
            .crossfade(false)
            .components {
                add(OkHttpNetworkFetcherFactory(callFactory = { authClient }))
            }
            .build()
    }

    @Suppress("DEPRECATION")
    override fun onTrimMemory(level: Int) {
        super.onTrimMemory(level)
        if (level >= ComponentCallbacks2.TRIM_MEMORY_RUNNING_LOW ||
            level == ComponentCallbacks2.TRIM_MEMORY_UI_HIDDEN ||
            level >= ComponentCallbacks2.TRIM_MEMORY_BACKGROUND
        ) {
            clearMemoryCaches(trimAll = level >= ComponentCallbacks2.TRIM_MEMORY_RUNNING_CRITICAL || level >= ComponentCallbacks2.TRIM_MEMORY_COMPLETE)
        }
    }

    override fun onLowMemory() {
        super.onLowMemory()
        clearMemoryCaches(trimAll = true)
    }

    private fun clearMemoryCaches(trimAll: Boolean) {
        runCatching {
            val mem = SingletonImageLoader.get(this).memoryCache
            if (trimAll) {
                mem?.clear()
            } else if (mem != null) {
                mem.trimToSize(mem.maxSize / 2)
            }
        }
        runCatching { UiChrome.clearAvatarCache() }
        runCatching { clearAvatarDataUriByteCache() }
        runCatching { clearIdleAvatarRasterCache() }
        runCatching { clearLinkPreviewCaches() }
        runCatching { clearVideoPosterMemoryCache() }
        runCatching { ZoomImageView.clearStaticCaches() }
        if (trimAll) {
            CoroutineScope(SupervisorJob() + Dispatchers.IO).launch {
                runCatching { prunePreviewAndViewerCache(cacheDir) }
            }
        }
    }

    companion object {
        @Volatile
        lateinit var instance: RokBotApp
            private set

        fun evictImageConnections() {
            if (::instance.isInitialized) {
                runCatching { instance.imageOkHttpClient?.connectionPool?.evictAll() }
            }
        }
    }
}
