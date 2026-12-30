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
import dev.rokbot.app.ui.components.clearAvatarDataUriByteCache
import dev.rokbot.app.ui.components.clearIdleAvatarRasterCache
import dev.rokbot.nativeapp.UiChrome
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
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.asSharedFlow
import okhttp3.ConnectionPool
import okhttp3.Dispatcher
import okhttp3.OkHttpClient
import java.util.concurrent.TimeUnit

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
        val authClient = okHttpClient.newBuilder()
            .dispatcher(imageDispatcher)
            .connectionPool(ConnectionPool(8, 2, TimeUnit.MINUTES))
            .addInterceptor { chain ->
                val req = chain.request()
                val token = Storage.getToken(context)
                val next = if (!token.isNullOrBlank() && req.header("Authorization") == null) {
                    req.newBuilder()
                        .header("Authorization", "Bearer $token")
                        .build()
                } else {
                    req
                }
                chain.proceed(next)
            }
            .build()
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
