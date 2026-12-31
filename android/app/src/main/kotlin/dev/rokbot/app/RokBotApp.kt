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
import okhttp3.OkHttpClient
import java.net.URI
import java.util.Locale
import java.util.concurrent.TimeUnit

internal object CoilImageAuthPolicy {
    private data class HttpOrigin(val scheme: String, val host: String, val port: Int)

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

    fun buildOriginScopedClient(
        baseClient: OkHttpClient,
        allowedOrigins: Collection<String>,
        isKnownTailcatLoopback: (String) -> Boolean = { false }
    ): OkHttpClient {
        // Re-evaluate every network hop (including redirects) so Authorization never leaks cross-origin.
        return baseClient.newBuilder()
            .addNetworkInterceptor { chain ->
                val req = chain.request()
                val reqUrl = req.url.toString()
                val next = if (!isAllowedAuthUrl(reqUrl, allowedOrigins, isKnownTailcatLoopback) &&
                    req.header("Authorization") != null
                ) {
                    req.newBuilder()
                        .removeHeader("Authorization")
                        .build()
                } else {
                    req
                }
                chain.proceed(next)
            }
            .build()
    }

    fun buildImageOkHttpClient(
        baseClient: OkHttpClient,
        tokenProvider: () -> String?,
        allowedOriginsProvider: () -> List<String>,
        isKnownTailcatLoopback: (String) -> Boolean = { false }
    ): OkHttpClient {
        // Use a network interceptor so every hop (including redirects) is re-evaluated
        // against the paired Host origin and never leaks Authorization cross-origin.
        return baseClient.newBuilder()
            .addNetworkInterceptor { chain ->
                val req = chain.request()
                val reqUrl = req.url.toString()
                val allowed = isAllowedAuthUrl(reqUrl, allowedOriginsProvider(), isKnownTailcatLoopback)
                val next = if (allowed) {
                    val token = tokenProvider()?.takeIf { it.isNotBlank() }
                    if (token != null && req.header("Authorization") == null) {
                        req.newBuilder()
                            .header("Authorization", "Bearer $token")
                            .build()
                    } else {
                        req
                    }
                } else {
                    if (req.header("Authorization") != null) {
                        req.newBuilder()
                            .removeHeader("Authorization")
                            .build()
                    } else {
                        req
                    }
                }
                chain.proceed(next)
            }
            .build()
    }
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
