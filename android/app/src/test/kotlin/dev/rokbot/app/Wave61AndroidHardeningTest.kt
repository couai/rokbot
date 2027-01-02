package dev.rokbot.app

import android.app.Service
import android.content.ContentProvider
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.database.Cursor
import android.graphics.Bitmap
import android.net.Uri
import android.os.Looper
import android.os.ParcelFileDescriptor
import android.provider.MediaStore
import android.webkit.WebView
import androidx.room.Room
import androidx.test.core.app.ApplicationProvider
import dev.rokbot.app.data.local.LocalCacheDb
import dev.rokbot.app.data.local.SavedAccountStore
import dev.rokbot.app.data.model.AgyMachineInfo
import dev.rokbot.app.data.model.AttachmentRef
import dev.rokbot.app.data.model.WorkbenchProxyMachineInfo
import dev.rokbot.app.data.remote.HostApiService
import dev.rokbot.app.data.remote.HostEventStream
import dev.rokbot.app.data.repo.ChatRepository
import dev.rokbot.app.ui.chat.InlineFaviconCache
import dev.rokbot.app.ui.chat.MAX_PREVIEW_DOWNLOAD_BYTES
import dev.rokbot.app.ui.chat.VoiceMemoTranscriptCache
import dev.rokbot.app.ui.chat.buildVoiceMemoTranscriptCacheKey
import dev.rokbot.app.ui.chat.downloadAttachmentToCacheWithProgress
import dev.rokbot.app.ui.chat.saveMediaFileToDevice
import dev.rokbot.app.ui.plugins.CachedWorkbenchEntry
import dev.rokbot.app.ui.plugins.WebViewDownloadHelper
import dev.rokbot.app.ui.plugins.WorkbenchWebViewCache
import dev.rokbot.app.ui.plugins.WorkbenchWebViewCallbacks
import dev.rokbot.nativeapp.ConnectionHistory
import dev.rokbot.nativeapp.PluginWorkbenchActivity
import dev.rokbot.nativeapp.Storage
import dev.rokbot.nativeapp.TailcatManager
import dev.rokbot.nativeapp.UpdateDownloadService
import dev.rokbot.nativeapp.UpdateManager
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.setMain
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.After
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows
import org.robolectric.annotation.Config
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileOutputStream
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class Wave61AndroidHardeningTest {

    private lateinit var context: Context
    private val testMainDispatcher = UnconfinedTestDispatcher()

    @Before
    fun setUp() {
        Dispatchers.setMain(testMainDispatcher)
        context = ApplicationProvider.getApplicationContext()
        runCatching { (context as? RokBotApp)?.eventStream?.stop() }
        context.getSharedPreferences("dev.rokbot.nativeapp.prefs", Context.MODE_PRIVATE).edit().clear().commit()
        context.getSharedPreferences("rokbot_native", Context.MODE_PRIVATE).edit().clear().commit()
        resetCachedToken()
        TailcatManager.get().clear()
        TailcatManager.get().clearFallback()
        TailcatManager.get().clearDirectFallbackUnhealthy()
        VoiceMemoTranscriptCache.clear()
        InlineFaviconCache.clear()
    }

    @After
    fun tearDown() {
        runCatching { (context as? RokBotApp)?.eventStream?.stop() }
        Storage.clearCredentials(context)
        resetCachedToken()
        TailcatManager.get().clear()
        TailcatManager.get().clearFallback()
        TailcatManager.get().clearDirectFallbackUnhealthy()
        VoiceMemoTranscriptCache.clear()
        InlineFaviconCache.clear()
        Dispatchers.resetMain()
    }

    private fun resetCachedToken() {
        val cipherField = Storage::class.java.getDeclaredField("sCachedTokenCiphertext").apply { isAccessible = true }
        val plainField = Storage::class.java.getDeclaredField("sCachedTokenPlaintext").apply { isAccessible = true }
        cipherField.set(null, null)
        plainField.set(null, null)
    }

    private fun seedPairedCredentials(
        gatewayUrl: String,
        token: String,
        deviceId: String = "dev-wave61",
        username: String = "admin",
        userId: String = "uid-admin",
        role: String = "admin",
        directFallbackUrl: String? = null,
        tailcatLink: String? = null,
        tailcatEnabled: Boolean = false,
        preferTailcat: Boolean = false
    ) {
        val prefs = context.getSharedPreferences("dev.rokbot.nativeapp.prefs", Context.MODE_PRIVATE)
        val fakeCipher = "test-cipher-$token"
        prefs.edit()
            .putString("token", fakeCipher)
            .putString("gatewayUrl", gatewayUrl)
            .putString("deviceId", deviceId)
            .putString("accountUsername", username)
            .putString("accountUserId", userId)
            .putString("accountRole", role)
            .putBoolean("tailcatEnabled", tailcatEnabled)
            .putBoolean("preferTailcat", preferTailcat)
            .apply {
                if (directFallbackUrl != null) putString("reportedGatewayUrl", directFallbackUrl) else remove("reportedGatewayUrl")
                if (tailcatLink != null) putString("tailcatLink", tailcatLink) else remove("tailcatLink")
            }
            .commit()
        val cipherField = Storage::class.java.getDeclaredField("sCachedTokenCiphertext").apply { isAccessible = true }
        val plainField = Storage::class.java.getDeclaredField("sCachedTokenPlaintext").apply { isAccessible = true }
        cipherField.set(null, fakeCipher)
        plainField.set(null, token)
    }

    private fun resolveAppMainFile(relPath: String): File {
        val direct = File(relPath)
        if (direct.exists()) return direct
        val fromRoot = File("app/$relPath")
        if (fromRoot.exists()) return fromRoot
        return direct
    }

    // ---- 1. P1 #1: Streaming saveMediaFileToDevice & bounded content:// copy ----

    @Test
    fun `P1-1 saveMediaFileToDevice streams file chunks to MediaStore and FilePreviewSheet avoids readBytes`() = runBlocking {
        val fakeMediaStoreDir = File.createTempFile("wave61-ms-", ".dir").apply {
            delete()
            mkdirs()
        }
        val writtenFiles = mutableListOf<File>()
        val fakeProvider = object : ContentProvider() {
            override fun onCreate(): Boolean = true
            override fun query(u: Uri, p: Array<out String>?, s: String?, sa: Array<out String>?, so: String?): Cursor? = null
            override fun getType(uri: Uri): String? = "application/octet-stream"
            override fun insert(uri: Uri, values: ContentValues?): Uri {
                val out = File(fakeMediaStoreDir, "item_${writtenFiles.size}.bin")
                writtenFiles.add(out)
                return Uri.parse("content://media/external/downloads/${writtenFiles.size - 1}")
            }
            override fun delete(uri: Uri, selection: String?, selectionArgs: Array<out String>?): Int = 1
            override fun update(uri: Uri, values: ContentValues?, selection: String?, selectionArgs: Array<out String>?): Int = 1
            override fun openFile(uri: Uri, mode: String): ParcelFileDescriptor {
                val idx = uri.lastPathSegment?.toIntOrNull() ?: 0
                val target = writtenFiles[idx]
                return ParcelFileDescriptor.open(
                    target,
                    ParcelFileDescriptor.MODE_CREATE or ParcelFileDescriptor.MODE_READ_WRITE or ParcelFileDescriptor.MODE_TRUNCATE
                )
            }
        }
        val providerInfo = android.content.pm.ProviderInfo().apply { authority = MediaStore.AUTHORITY }
        fakeProvider.attachInfo(context, providerInfo)
        org.robolectric.shadows.ShadowContentResolver.registerProviderInternal(MediaStore.AUTHORITY, fakeProvider)

        val srcFile = File.createTempFile("wave61-stream-", ".bin")
        try {
            val payload = ByteArray(256 * 1024) { idx -> ((idx * 31) and 0xFF).toByte() }
            FileOutputStream(srcFile).use { it.write(payload) }

            val ok = saveMediaFileToDevice(context, srcFile, "large-report.bin", "application/octet-stream")
            assertTrue("saveMediaFileToDevice must stream successfully", ok)
            assertEquals(1, writtenFiles.size)
            assertArrayEquals(payload, writtenFiles[0].readBytes())

            val missingOk = saveMediaFileToDevice(
                context,
                File(srcFile.parentFile, "does-not-exist.bin"),
                "missing.bin",
                "application/octet-stream"
            )
            assertFalse("Missing file must return false cleanly", missingOk)

            val previewSrc = resolveAppMainFile("src/main/kotlin/dev/rokbot/app/ui/chat/FilePreviewSheet.kt").readText()
            val saveStart = previewSrc.indexOf("fun saveFileToDownloads()")
            val saveEnd = previewSrc.indexOf("fun openExternally()", startIndex = saveStart)
            assertTrue(saveStart > 0 && saveEnd > saveStart)
            val saveBody = previewSrc.substring(saveStart, saveEnd)
            assertTrue("saveFileToDownloads must call saveMediaFileToDevice", saveBody.contains("saveMediaFileToDevice("))
            assertFalse("saveFileToDownloads must not allocate full-file readBytes()", saveBody.contains("readBytes()"))
        } finally {
            srcFile.delete()
            fakeMediaStoreDir.deleteRecursively()
        }
    }

    @Test
    fun `P1-1 downloadAttachmentToCacheWithProgress bounds content URI stream copy and cleans up overflow`() = runBlocking {
        assertEquals(WebViewDownloadHelper.MAX_DOWNLOAD_BYTES, MAX_PREVIEW_DOWNLOAD_BYTES)
        val db = Room.inMemoryDatabaseBuilder(context, LocalCacheDb::class.java).allowMainThreadQueries().build()
        val api = HostApiService(context, OkHttpClient(), gatewayUrlProvider = { "https://host.example.test" })
        val stream = HostEventStream(context, OkHttpClient()) { "https://host.example.test" }
        val repo = ChatRepository(context, api, stream, db)

        try {
            val shadowCr = Shadows.shadowOf(context.contentResolver)

            // 1. Within cap -> succeeds and leaves no .tmp file
            val okUri = Uri.parse("content://com.example.docs/file/small.txt")
            val okPayload = "hello-bounded-stream".toByteArray()
            shadowCr.registerInputStream(okUri, ByteArrayInputStream(okPayload))
            val okCached = downloadAttachmentToCacheWithProgress(
                context = context,
                ref = AttachmentRef(path = okUri.toString(), fileName = "small.txt", sizeBytes = okPayload.size.toLong()),
                agentId = "main",
                repository = repo,
                onProgress = { _, _ -> },
                maxBytes = 1024L
            )
            assertNotNull(okCached)
            assertArrayEquals(okPayload, okCached!!.readBytes())
            assertFalse(File(context.cacheDir, "${okCached.name}_.tmp").exists())
            okCached.delete()

            // 2. Exceeds cap -> aborts, returns null, leaves neither dest nor .tmp behind
            val bigUri = Uri.parse("content://com.example.docs/file/oversized.bin")
            val bigPayload = ByteArray(2048) { 0x5A }
            shadowCr.registerInputStream(bigUri, ByteArrayInputStream(bigPayload))
            val preCount = context.cacheDir.listFiles()?.count { it.name.startsWith("preview_") } ?: 0
            val rejected = downloadAttachmentToCacheWithProgress(
                context = context,
                ref = AttachmentRef(path = bigUri.toString(), fileName = "oversized.bin", sizeBytes = bigPayload.size.toLong()),
                agentId = "main",
                repository = repo,
                onProgress = { _, _ -> },
                maxBytes = 1024L
            )
            assertNull("Oversized content:// stream must be rejected", rejected)
            val postPreviewFiles = context.cacheDir.listFiles()?.filter { it.name.startsWith("preview_") }.orEmpty()
            assertEquals("No partial preview or .tmp files may remain after cap abort", preCount, postPreviewFiles.size)
        } finally {
            stream.stop()
            db.close()
        }
    }

    // ---- 2. P1 #2: WorkbenchWebViewCache cleared on same-Host switch & sign-out ----

    @Test
    fun `P1-2 WorkbenchWebViewCache clears on same-Host accountKey change, and MainActivity observes accountSwitchEpoch and !paired`() = runBlocking {
        val cache = WorkbenchWebViewCache()
        val wv = WebView(context)
        cache.put(
            CachedWorkbenchEntry(
                tabId = "coding-workbench",
                contextWrapper = android.content.MutableContextWrapper(context),
                webView = wv,
                callbacks = WorkbenchWebViewCallbacks(),
                gatewayUrl = "https://same-host.example.test",
                pluginId = "coding-workbench",
                targetKey = "m1"
            )
        )
        cache.cachedAgyMachines = listOf(AgyMachineInfo(machineId = "m1", label = "Admin Box", hubOnline = true))
        cache.cachedWbMachines = listOf(WorkbenchProxyMachineInfo(machineId = "m1", label = "Admin Box", hubOnline = true))

        cache.ensureGateway("https://same-host.example.test", "https://same-host.example.test|admin|dev-a")
        assertNotNull(cache.get("coding-workbench"))
        assertNotNull(cache.cachedAgyMachines)

        // Switching to a different account on the SAME gatewayUrl must destroy cached WebView and machines
        cache.ensureGateway("https://same-host.example.test", "https://same-host.example.test|member|dev-b")
        assertNull(cache.get("coding-workbench"))
        assertNull(cache.cachedAgyMachines)
        assertNull(cache.cachedWbMachines)

        // Verify MainActivity & HomeScreen wiring
        val mainActivitySrc = resolveAppMainFile("src/main/kotlin/dev/rokbot/app/MainActivity.kt").readText()
        assertTrue(
            "MainActivity LaunchedEffect(rootConfig.isPaired) !paired branch must clear workbenchWebViewCache",
            mainActivitySrc.contains("workbenchWebViewCache.clearAndDestroy()\n                    resolvedGateway = null") ||
                mainActivitySrc.contains("workbenchWebViewCache.clearAndDestroy()")
        )
        assertTrue(
            "MainActivity must observe repository.accountSwitchEpoch to clear workbenchWebViewCache",
            mainActivitySrc.contains("repository.accountSwitchEpoch.collectAsState()") &&
                mainActivitySrc.contains("LaunchedEffect(accountSwitchEpoch)")
        )
        val homeSrc = resolveAppMainFile("src/main/kotlin/dev/rokbot/app/ui/home/HomeScreen.kt").readText()
        assertTrue(
            "HomeScreen AccountSwitcherSheet callbacks must clear workbenchWebViewCache",
            homeSrc.contains("workbenchWebViewCache?.clearAndDestroy()")
        )
    }

    // ---- 3. P1 #3 & P2 #3: Per-agent maps, VoiceMemoTranscriptCache, InlineFaviconCache, shared_images ----

    @Suppress("UNCHECKED_CAST")
    private fun seedAllEightPerAgentMaps(repo: ChatRepository, agentId: String) {
        fun <K, V> putMap(fieldName: String, key: K, value: V) {
            val f = ChatRepository::class.java.getDeclaredField(fieldName).apply { isAccessible = true }
            (f.get(repo) as MutableMap<K, V>)[key] = value
        }
        putMap("agentThreadCountsCache", agentId, mapOf("main" to 3))
        putMap("prewarmTimestamps", agentId, 123456L)
        putMap("tailPrefetchTimestamps", agentId, 123456L)
        putMap("lastMarkReadSentAt", agentId, 123456L)
        putMap("lastUserTaskHints", agentId, "Secret admin prompt")
        putMap("inMemoryDismissedKeys", agentId, "e1|")

        val sugResp = dev.rokbot.app.data.model.SuggestionsResponse(
            agentId = agentId,
            suggestions = listOf("Run prod deploy")
        )
        val cachedSugCls = Class.forName("dev.rokbot.app.data.repo.ChatRepository\$CachedSuggestions")
        val ctor = cachedSugCls.getDeclaredConstructor(
            String::class.java,
            String::class.java,
            String::class.java,
            dev.rokbot.app.data.model.SuggestionsResponse::class.java,
            java.lang.Long.TYPE
        ).apply { isAccessible = true }
        val entry = ctor.newInstance("k", agentId, "e1", sugResp, System.currentTimeMillis())
        putMap("suggestionsCache", "k", entry)
        putMap("suggestionsByAgentLatest", agentId, entry)
    }

    @Test
    fun `P1-3 P2-3 switchSavedAccount and !paired clear all 8 per-agent maps, VoiceMemoTranscriptCache, InlineFaviconCache, and shared_images`() = runBlocking {
        val db = Room.inMemoryDatabaseBuilder(context, LocalCacheDb::class.java).allowMainThreadQueries().build()
        var repo: ChatRepository? = null
        try {
            val sameHost = "https://shared-host.example.test"
            // Account 1 (admin)
            seedPairedCredentials(sameHost, "tok-admin", deviceId = "dev-admin", username = "admin", userId = "uid-admin", role = "admin")
            val adminEntry = ConnectionHistory.recordCurrent(context)!!
            SavedAccountStore.upsertCurrent(context)

            // Account 2 (member) on the SAME host
            seedPairedCredentials(sameHost, "tok-member", deviceId = "dev-member", username = "member", userId = "uid-member", role = "member")
            val memberEntry = ConnectionHistory.recordCurrent(context)!!
            SavedAccountStore.upsertCurrent(context)

            val api = HostApiService(context, OkHttpClient(), gatewayUrlProvider = { sameHost })
            val stream = HostEventStream(context, OkHttpClient()) { sameHost }
            val createdRepo = ChatRepository(context, api, stream, db)
            repo = createdRepo

            // 1. Scoped cache keys differentiate hosts/identities
            val kA = ChatRepository.buildScopedSuggestionCacheKey("https://h1.test", "id1", "main", "e1|", "en")
            val kB = ChatRepository.buildScopedSuggestionCacheKey("https://h2.test", "id2", "main", "e1|", "en")
            assertNotEquals(kA, kB)
            val vkA = buildVoiceMemoTranscriptCacheKey("https://h1.test", "main", AttachmentRef(path = "/a.m4a"))
            val vkB = buildVoiceMemoTranscriptCacheKey("https://h2.test", "main", AttachmentRef(path = "/a.m4a"))
            assertNotEquals(vkA, vkB)

            fun seedVolatileCaches() {
                seedAllEightPerAgentMaps(createdRepo, "main")
                VoiceMemoTranscriptCache.put(vkA, "Admin confidential transcript")
                val tinyPngDataUrl =
                    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII="
                InlineFaviconCache.seedFromDataUrl("https://intranet.example.test/page", tinyPngDataUrl)
                assertTrue(InlineFaviconCache.hasFreshEntry("https://intranet.example.test"))
                val sharedDir = File(context.cacheDir, "shared_images").apply { mkdirs() }
                File(sharedDir, "leaked.png").writeText("secret-image-bytes")
            }

            // 2. Direct clearPersistentWebViewAndMediaCaches clears VoiceMemoTranscriptCache, InlineFaviconCache, shared_images
            seedVolatileCaches()
            ChatRepository.clearPersistentWebViewAndMediaCaches(context)
            Shadows.shadowOf(Looper.getMainLooper()).idle()
            assertNull(VoiceMemoTranscriptCache.get(vkA))
            assertFalse(InlineFaviconCache.hasFreshEntry("https://intranet.example.test"))
            assertFalse(File(context.cacheDir, "shared_images").exists())

            // 3. switchSavedAccount bumps accountSwitchEpoch and clears all 8 maps + volatile caches
            seedVolatileCaches()
            assertTrue(createdRepo.perAgentCacheCountsForTest().values.all { it > 0 })
            val beforeEpoch = createdRepo.accountSwitchEpoch.value
            val switchRes = createdRepo.switchSavedAccount(memberEntry.id)
            Shadows.shadowOf(Looper.getMainLooper()).idle()
            assertTrue(switchRes.isSuccess)
            assertEquals(beforeEpoch + 1L, createdRepo.accountSwitchEpoch.value)
            createdRepo.perAgentCacheCountsForTest().forEach { (name, count) ->
                assertEquals("$name must be cleared on switchSavedAccount", 0, count)
            }
            assertNull(VoiceMemoTranscriptCache.get(vkA))
            assertFalse(InlineFaviconCache.hasFreshEntry("https://intranet.example.test"))
            assertFalse(File(context.cacheDir, "shared_images").exists())

            // 4. !paired branch in onPairingStateChanged clears all 8 maps
            seedVolatileCaches()
            Storage.clearCredentials(context)
            createdRepo.onPairingStateChanged()
            createdRepo.perAgentCacheCountsForTest().forEach { (name, count) ->
                assertEquals("$name must be cleared when unpaired", 0, count)
            }
            assertNotNull(adminEntry)
        } finally {
            repo?.closeAndAwait()
            db.close()
        }
    }

    // ---- 4. P2 #1: UpdateDownloadService retry concurrency & START_NOT_STICKY ----

    @Test
    fun `P2-1 UpdateDownloadService returns START_NOT_STICKY and never spawns concurrent stageFromInfoAsync`() {
        val svc = Robolectric.buildService(UpdateDownloadService::class.java).create().get()
        val ctor = UpdateManager.UpdateManifestInfo::class.java.declaredConstructors.first { it.parameterCount == 22 }
            .apply { isAccessible = true }
        val info = ctor.newInstance(
            "0.2.0", 1L, "abc", "cert",
            "0.2.1", 2L, "0.2.1", "", "", "", "",
            "0".repeat(64), "https://updates.example.test/app.apk", 1024L,
            false, "", "", -1L, false, null, "https://updates.example.test/android.json", "{}"
        ) as UpdateManager.UpdateManifestInfo
        val pendingField = UpdateDownloadService::class.java.getDeclaredField("sPendingInfo").apply { isAccessible = true }
        val runningField = UpdateDownloadService::class.java.getDeclaredField("sRunning").apply { isAccessible = true }
        pendingField.set(null, info)
        runningField.set(null, true)
        try {
            val resWhileRunning = svc.onStartCommand(Intent(context, UpdateDownloadService::class.java), 0, 1)
            assertEquals(Service.START_NOT_STICKY, resWhileRunning)

            pendingField.set(null, null)
            val resNoInfo = svc.onStartCommand(Intent(context, UpdateDownloadService::class.java), 0, 2)
            assertEquals(Service.START_NOT_STICKY, resNoInfo)
        } finally {
            runningField.set(null, false)
            pendingField.set(null, null)
        }

        // Case A: hung attempt (finished == false past inactivity timeout) must NOT spawn a concurrent retry
        context.getSharedPreferences("dev.rokbot.nativeapp.prefs", Context.MODE_PRIVATE)
            .edit().putBoolean("autoDownloadUpdates", true).commit()
        val hungLaunches = AtomicInteger(0)
        val hungActive = AtomicInteger(0)
        val hungMaxConcurrent = AtomicInteger(0)
        val hungErrors = AtomicInteger(0)
        UpdateDownloadService.runWithRetry(
            context,
            info,
            { _, _, _ ->
                hungLaunches.incrementAndGet()
                val cur = hungActive.incrementAndGet()
                hungMaxConcurrent.updateAndGet { maxOf(it, cur) }
                // Never calls onReady/onError -> simulates slow/hung transfer past timeout
            },
            60L,
            60L,
            0L,
            object : UpdateDownloadService.StageProgressSink {
                override fun onProgress(message: String?, progressPercent: Int) {}
                override fun onReady(app: Context?, manifestInfo: UpdateManager.UpdateManifestInfo?, stagedApk: File?) {}
                override fun onError(app: Context?, message: String?) { hungErrors.incrementAndGet() }
            }
        )
        assertEquals("Must not spawn a second concurrent stageFromInfoAsync while prior attempt is active", 1, hungLaunches.get())
        assertEquals(1, hungMaxConcurrent.get())
        assertEquals(1, hungErrors.get())

        // Case B: slow attempt emitting onStage ticks past inactivityTimeout completes cleanly without retry
        val activeProgressLaunches = AtomicInteger(0)
        val readyCalled = CountDownLatch(1)
        UpdateDownloadService.runWithRetry(
            context,
            info,
            { _, _, cb ->
                activeProgressLaunches.incrementAndGet()
                Thread {
                    Thread.sleep(35L)
                    cb.onStage("Downloading 40%", 40)
                    Thread.sleep(35L)
                    cb.onStage("Downloading 80%", 80)
                    Thread.sleep(35L)
                    cb.onReady(File(context.cacheDir, "ready.apk"), "0.2.1", false, 1024L, 1024L, "")
                }.start()
            },
            70L,
            500L,
            0L,
            object : UpdateDownloadService.StageProgressSink {
                override fun onProgress(message: String?, progressPercent: Int) {}
                override fun onReady(app: Context?, manifestInfo: UpdateManager.UpdateManifestInfo?, stagedApk: File?) {
                    readyCalled.countDown()
                }
                override fun onError(app: Context?, message: String?) {}
            }
        )
        assertTrue(readyCalled.await(1, TimeUnit.SECONDS))
        assertEquals(1, activeProgressLaunches.get())

        // Case C: failed attempt (finished == true) retries sequentially with max concurrency == 1
        val seqLaunches = AtomicInteger(0)
        val seqActive = AtomicInteger(0)
        val seqMaxConcurrent = AtomicInteger(0)
        val seqReady = CountDownLatch(1)
        UpdateDownloadService.runWithRetry(
            context,
            info,
            { _, _, cb ->
                val attempt = seqLaunches.incrementAndGet()
                val cur = seqActive.incrementAndGet()
                seqMaxConcurrent.updateAndGet { maxOf(it, cur) }
                Thread {
                    Thread.sleep(15L)
                    seqActive.decrementAndGet()
                    if (attempt == 1) {
                        cb.onError("transient socket reset")
                    } else {
                        cb.onReady(File(context.cacheDir, "ready2.apk"), "0.2.1", false, 1024L, 1024L, "")
                    }
                }.start()
            },
            500L,
            1000L,
            0L,
            object : UpdateDownloadService.StageProgressSink {
                override fun onProgress(message: String?, progressPercent: Int) {}
                override fun onReady(app: Context?, manifestInfo: UpdateManager.UpdateManifestInfo?, stagedApk: File?) {
                    seqReady.countDown()
                }
                override fun onError(app: Context?, message: String?) {}
            }
        )
        assertTrue(seqReady.await(1, TimeUnit.SECONDS))
        assertEquals(2, seqLaunches.get())
        assertEquals(1, seqMaxConcurrent.get())
    }

    // ---- 5. P2 #2: PluginWorkbenchActivity effective HTTP URL & download parity ----

    @Test
    fun `P2-2 PluginWorkbenchActivity resolves effective HTTP gateway URL for tailcat and shares RFC 5987 & blob download handling`() {
        // 1. Raw tailcat:// without active tunnel or direct fallback returns null (never opens tailcat:// in external browser)
        seedPairedCredentials(
            gatewayUrl = "tailcat://connect/tcExampleNode1234567890123456789012?port=8000",
            token = "tok-wb",
            tailcatLink = "tailcat://connect/tcExampleNode1234567890123456789012?port=8000",
            tailcatEnabled = true,
            preferTailcat = true
        )
        assertNull(PluginWorkbenchActivity.resolveEffectiveHttpGatewayUrl(context))
        assertNull(PluginWorkbenchActivity.buildExternalBrowserUri(context, "coding-workbench", "", "", false, false))

        // 2. With directFallbackUrl when preferTailcat is false -> resolves direct HTTPS URL
        seedPairedCredentials(
            gatewayUrl = "tailcat://connect/tcExampleNode1234567890123456789012?port=8000",
            token = "tok-wb",
            directFallbackUrl = "https://direct.example.test/",
            tailcatLink = "tailcat://connect/tcExampleNode1234567890123456789012?port=8000",
            tailcatEnabled = true,
            preferTailcat = false
        )
        assertEquals("https://direct.example.test", PluginWorkbenchActivity.resolveEffectiveHttpGatewayUrl(context))
        val directUri = PluginWorkbenchActivity.buildExternalBrowserUri(context, "coding-agents", "", "m1", false, false)
        assertNotNull(directUri)
        assertTrue(directUri.toString().startsWith("https://direct.example.test/plugin-ui/coding-agents/"))

        // 3. Active Tailcat tunnel session -> resolves http://127.0.0.1:<port> even when gatewayUrl is tailcat://
        val activeField = TailcatManager::class.java.getDeclaredField("active").apply { isAccessible = true }
        activeField.set(
            TailcatManager.get(),
            TailcatManager.TunnelSession(1, "http://127.0.0.1:19420", "tailcat://connect/tcExampleNode1234567890123456789012?port=8000", "{}", "direct")
        )
        seedPairedCredentials(
            gatewayUrl = "tailcat://connect/tcExampleNode1234567890123456789012?port=8000",
            token = "tok-wb",
            directFallbackUrl = "https://direct.example.test",
            tailcatLink = "tailcat://connect/tcExampleNode1234567890123456789012?port=8000",
            tailcatEnabled = true,
            preferTailcat = true
        )
        assertEquals("http://127.0.0.1:19420", PluginWorkbenchActivity.resolveEffectiveHttpGatewayUrl(context))
        val tcUri = PluginWorkbenchActivity.buildExternalBrowserUri(context, "coding-agents", "", "m1", true, true)
        assertTrue(tcUri.toString().startsWith("http://127.0.0.1:19420/plugin-ui/coding-agents/"))

        // 4. Shared WebViewDownloadHelper RFC 5987 filename*=UTF-8'' decoding
        val resolvedName = PluginWorkbenchActivity.resolveDownloadListenerFileName(
            "http://127.0.0.1:41234/plugin-ui/coding-agents/api/download",
            "attachment; filename=\"fallback.bin\"; filename*=UTF-8''%E6%B5%8B%E8%AF%95%E6%8A%A5%E5%91%8A.pdf",
            "application/pdf"
        )
        assertEquals("测试报告.pdf", resolvedName)

        // 5. PluginWorkbenchActivity wires blob interceptor & JS bridge while preserving proxy cookie/origin auth
        val pwaSrc = resolveAppMainFile("src/main/java/dev/rokbot/nativeapp/PluginWorkbenchActivity.java").readText()
        assertTrue(pwaSrc.contains("WebViewDownloadHelper.INSTANCE.syncJsBridge("))
        assertTrue(pwaSrc.contains("WebViewDownloadHelper.INSTANCE.handleBlobDownload("))
        assertTrue(pwaSrc.contains("WebViewDownloadHelper.INSTANCE.injectBlobInterceptor("))
        assertTrue(pwaSrc.contains("CoilImageAuthPolicy.INSTANCE.isAllowedAuthUrl("))
    }
}
