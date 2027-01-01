package dev.rokbot.app

import android.app.NotificationManager
import android.content.BroadcastReceiver
import android.content.ClipDescription
import android.content.Context
import android.content.ContextWrapper
import android.content.Intent
import android.os.Looper
import androidx.test.core.app.ApplicationProvider
import dev.rokbot.app.ui.detail.CANVAS_SANDBOX_BASE_URL
import dev.rokbot.app.ui.detail.isAllowedCanvasNavigation
import dev.rokbot.app.ui.detail.isAllowedInlineCanvasResourceUrl
import dev.rokbot.app.ui.detail.wrapCanvasSandboxedHtml
import dev.rokbot.app.ui.settings.buildSensitiveSecretClipData
import dev.rokbot.nativeapp.AppContextHolder
import dev.rokbot.nativeapp.ComputerViewerActivity
import dev.rokbot.nativeapp.NotificationService
import dev.rokbot.nativeapp.PushManager
import dev.rokbot.nativeapp.Storage
import dev.rokbot.nativeapp.TailcatManager
import dev.rokbot.nativeapp.UnifiedPushReceiver
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNotSame
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows
import org.robolectric.annotation.Config
import org.robolectric.shadow.api.Shadow
import org.robolectric.shadows.ShadowBroadcastPendingResult
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.PipedInputStream
import java.io.PipedOutputStream
import java.nio.charset.StandardCharsets
import java.util.concurrent.CountDownLatch
import java.util.concurrent.ExecutorService
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class Wave63AndroidHardeningTest {

    private lateinit var context: Context

    @Before
    fun setUp() {
        context = ApplicationProvider.getApplicationContext()
        runCatching { (context as? RokBotApp)?.eventStream?.stop() }
        context.getSharedPreferences("dev.rokbot.nativeapp.prefs", Context.MODE_PRIVATE).edit().clear().commit()
        context.getSharedPreferences("rokbot_native", Context.MODE_PRIVATE).edit().clear().commit()
        resetCachedToken()
        resetPushManagerSingleton()
        TailcatManager.get().clear()
        TailcatManager.get().clearFallback()
        TailcatManager.get().clearDirectFallbackUnhealthy()
        AppContextHolder.setViewingAgentId(null)
    }

    @After
    fun tearDown() {
        runCatching { (context as? RokBotApp)?.eventStream?.stop() }
        Storage.clearCredentials(context)
        resetCachedToken()
        resetPushManagerSingleton()
        TailcatManager.get().clear()
        TailcatManager.get().clearFallback()
        TailcatManager.get().clearDirectFallbackUnhealthy()
        AppContextHolder.setViewingAgentId(null)
    }

    private fun resetCachedToken() {
        val cipherField = Storage::class.java.getDeclaredField("sCachedTokenCiphertext").apply { isAccessible = true }
        val plainField = Storage::class.java.getDeclaredField("sCachedTokenPlaintext").apply { isAccessible = true }
        cipherField.set(null, null)
        plainField.set(null, null)
    }

    private fun resetPushManagerSingleton() {
        val instanceField = PushManager::class.java.getDeclaredField("sInstance").apply { isAccessible = true }
        instanceField.set(null, null)
    }

    private fun resolveAppMainFile(relPath: String): File {
        val direct = File(relPath)
        if (direct.exists()) return direct
        val fromRoot = File("app/$relPath")
        if (fromRoot.exists()) return fromRoot
        return direct
    }

    private fun newPendingResult(): BroadcastReceiver.PendingResult {
        val ctor = BroadcastReceiver.PendingResult::class.java.getDeclaredConstructor(
            Int::class.javaPrimitiveType,
            String::class.java,
            android.os.Bundle::class.java,
            Int::class.javaPrimitiveType,
            Boolean::class.javaPrimitiveType,
            Boolean::class.javaPrimitiveType,
            android.os.IBinder::class.java,
            Int::class.javaPrimitiveType,
            Int::class.javaPrimitiveType
        ).apply { isAccessible = true }
        return ctor.newInstance(0, null, null, 0, false, false, null, 0, 0)
    }

    private fun isPendingFinished(pending: BroadcastReceiver.PendingResult): Boolean {
        val shadowPending = Shadow.extract<ShadowBroadcastPendingResult>(pending)
        return shadowPending.future.isDone
    }

    // ---- 1. P1 #1: IncomingCallActionReceiver guarantees pending.finish() ----

    @Test
    fun `P1-1 IncomingCallActionReceiver finishes discarded and rejected PendingResults without ANR`() {
        val exec = NotificationService.IncomingCallActionReceiver.createDeclineExecutor(1, 1, 2)
        try {
            val task1Started = CountDownLatch(1)
            val releaseTask1 = CountDownLatch(1)
            val task3Done = CountDownLatch(1)
            val task4Done = CountDownLatch(1)

            val p1 = newPendingResult()
            val p2 = newPendingResult()
            val p3 = newPendingResult()
            val p4 = newPendingResult()

            val r1 = NotificationService.IncomingCallActionReceiver.PendingFinishRunnable(p1) {
                task1Started.countDown()
                releaseTask1.await(3, TimeUnit.SECONDS)
            }
            val r2 = NotificationService.IncomingCallActionReceiver.PendingFinishRunnable(p2) {}
            val r3 = NotificationService.IncomingCallActionReceiver.PendingFinishRunnable(p3) {
                task3Done.countDown()
            }
            val r4 = NotificationService.IncomingCallActionReceiver.PendingFinishRunnable(p4) {
                task4Done.countDown()
            }

            exec.execute(r1)
            assertTrue("Task 1 should start on worker thread", task1Started.await(2, TimeUnit.SECONDS))
            // Fill queue (capacity 2)
            exec.execute(r2)
            exec.execute(r3)
            assertFalse("Queued p2 not finished before overflow", isPendingFinished(p2))

            // Overflow queue -> DiscardOldest must finish p2 immediately
            exec.execute(r4)
            assertTrue("Evicted oldest queued task p2 MUST have pending.finish() called", isPendingFinished(p2))

            releaseTask1.countDown()
            assertTrue("Task 3 should finish", task3Done.await(2, TimeUnit.SECONDS))
            assertTrue("Task 4 should finish", task4Done.await(2, TimeUnit.SECONDS))

            // Wait briefly for finally blocks to complete
            val deadline = System.currentTimeMillis() + 2_000L
            while ((!isPendingFinished(p1) || !isPendingFinished(p3) || !isPendingFinished(p4))
                && System.currentTimeMillis() < deadline
            ) {
                Thread.sleep(10)
            }

            assertTrue("p1 finished", isPendingFinished(p1))
            assertTrue("p2 finished", isPendingFinished(p2))
            assertTrue("p3 finished", isPendingFinished(p3))
            assertTrue("p4 finished", isPendingFinished(p4))

            // Calling finishPending again must be idempotent (no IllegalStateException)
            r2.finishPending()
            r4.finishPending()
        } finally {
            exec.shutdownNow()
        }

        // Shutdown executor must also finish any rejected PendingResult
        val shutdownExec = NotificationService.IncomingCallActionReceiver.createDeclineExecutor(1, 1, 2)
        shutdownExec.shutdownNow()
        val pShutdown = newPendingResult()
        val rShutdown = NotificationService.IncomingCallActionReceiver.PendingFinishRunnable(pShutdown) {}
        shutdownExec.execute(rShutdown)
        assertTrue("Rejected task on shutdown executor must call pending.finish()", isPendingFinished(pShutdown))
    }

    // ---- 2. P1 #2: UnifiedPushReceiver bounded daemon executor + appCtx + pending.finish() ----

    @Test
    fun `P1-2 UnifiedPushReceiver uses bounded daemon executor and always finishes PendingResult`() {
        val execField = UnifiedPushReceiver::class.java.getDeclaredField("MESSAGE_EXECUTOR").apply {
            isAccessible = true
        }
        val prodExec = execField.get(null) as ThreadPoolExecutor
        assertEquals(4, prodExec.maximumPoolSize)
        assertEquals(32, prodExec.queue.size + prodExec.queue.remainingCapacity())

        val testExec = UnifiedPushReceiver.createMessageExecutor(1, 1, 1)
        try {
            val workerBusy = CountDownLatch(1)
            val releaseWorker = CountDownLatch(1)
            val p1 = newPendingResult()
            val p2 = newPendingResult()
            val p3 = newPendingResult()
            val sawDaemonThread = AtomicBoolean(false)

            // Saturate worker thread
            testExec.execute {
                sawDaemonThread.set(Thread.currentThread().isDaemon && Thread.currentThread().name == "rokbot-unifiedpush")
                workerBusy.countDown()
                releaseWorker.await(3, TimeUnit.SECONDS)
            }
            assertTrue(workerBusy.await(2, TimeUnit.SECONDS))
            assertTrue("Executor must use daemon threads named rokbot-unifiedpush", sawDaemonThread.get())

            // Fill queue (capacity 1)
            UnifiedPushReceiver.dispatchActionMessage(testExec, context, "{}", p1)
            // Overflow -> AbortPolicy triggers catch and finishes p2 immediately
            UnifiedPushReceiver.dispatchActionMessage(testExec, context, "{}", p2)
            assertTrue("Overflow rejected task p2 must call pending.finish() immediately", isPendingFinished(p2))

            releaseWorker.countDown()
            val deadline = System.currentTimeMillis() + 2_000L
            while (!isPendingFinished(p1) && System.currentTimeMillis() < deadline) {
                Thread.sleep(10)
            }
            assertTrue("Queued task p1 must finish", isPendingFinished(p1))

            // Null or shutdown executor also safely finishes pending
            UnifiedPushReceiver.dispatchActionMessage(null, context, "{}", p3)
            assertTrue("Null executor must finish pending", isPendingFinished(p3))
        } finally {
            testExec.shutdownNow()
        }

        val pShutdown = newPendingResult()
        UnifiedPushReceiver.dispatchActionMessage(testExec, context, "{}", pShutdown)
        assertTrue("Shutdown executor must finish pending", isPendingFinished(pShutdown))
    }

    @Test
    fun `P1-2 UnifiedPushReceiver onReceive uses applicationContext and delivers message`() {
        val mockServer = MockWebServer()
        mockServer.enqueue(newMockAgentsResponse())
        mockServer.start()
        try {
            val baseUrl = mockServer.url("").toString().trimEnd('/')
            val prefs = context.getSharedPreferences("dev.rokbot.nativeapp.prefs", Context.MODE_PRIVATE)
            val token = "up-wave63-token"
            val fakeCipher = "test-cipher-$token"
            prefs.edit()
                .putString("token", fakeCipher)
                .putString("gatewayUrl", baseUrl)
                .putString("deviceId", "dev-wave63-up")
                .commit()
            Storage::class.java.getDeclaredField("sCachedTokenCiphertext").apply { isAccessible = true }.set(null, fakeCipher)
            Storage::class.java.getDeclaredField("sCachedTokenPlaintext").apply { isAccessible = true }.set(null, token)
            Storage.setPushProvider(context, "unifiedpush")
            val instanceToken = Storage.getOrCreateUnifiedPushInstance(context)

            // Pass a distinct ContextWrapper whose applicationContext is the app context
            val wrappedContext = object : ContextWrapper(context) {
                override fun getApplicationContext(): Context = context
            }
            val nm = context.getSystemService(NotificationManager::class.java)
            nm.cancelAll()

            val intent = Intent(UnifiedPushReceiver.ACTION_MESSAGE).apply {
                putExtra("token", instanceToken)
                putExtra(
                    "bytesMessage",
                    """{"id":"wave63-up-1","type":"reply","agentId":"main","title":"RokBot","body":"Wave 63"}"""
                        .toByteArray(StandardCharsets.UTF_8)
                )
            }
            UnifiedPushReceiver().onReceive(wrappedContext, intent)

            val deadline = System.currentTimeMillis() + 3_000L
            while (Shadows.shadowOf(nm).getAllNotifications().isEmpty() && System.currentTimeMillis() < deadline) {
                Shadows.shadowOf(Looper.getMainLooper()).idle()
                Thread.sleep(15)
            }
            Shadows.shadowOf(Looper.getMainLooper()).idle()
            assertEquals(1, Shadows.shadowOf(nm).getAllNotifications().size)
        } finally {
            mockServer.shutdown()
        }
    }

    private fun newMockAgentsResponse(): MockResponse =
        MockResponse().setResponseCode(200).setBody("""{"agents":[]}""")

    // ---- 3. P1 #3: ComputerViewerActivity isolates WS pump executor & returns 503 before 101 ----

    @Test
    fun `P1-3 ComputerViewerActivity isolates mWsPumpExecutor and shuts it down on destroy`() {
        val controller = Robolectric.buildActivity(ComputerViewerActivity::class.java).create()
        val activity = controller.get()

        val proxyExecField = ComputerViewerActivity::class.java.getDeclaredField("mProxyExecutor").apply {
            isAccessible = true
        }
        val wsExecField = ComputerViewerActivity::class.java.getDeclaredField("mWsPumpExecutor").apply {
            isAccessible = true
        }

        val proxyExec = proxyExecField.get(activity) as ThreadPoolExecutor
        val wsExec = wsExecField.get(activity) as ThreadPoolExecutor
        assertNotNull(proxyExec)
        assertNotNull(wsExec)
        assertNotSame("WS pump executor must be isolated from mProxyExecutor", proxyExec, wsExec)
        assertFalse(proxyExec.isShutdown)
        assertFalse(wsExec.isShutdown)

        controller.destroy()
        assertTrue(proxyExec.isShutdown)
        assertTrue(wsExec.isShutdown)
    }

    @Test
    fun `P1-3 relayUpgradedWebSocket returns 503 before writing 101 when WS pump executor is exhausted or shut down`() {
        val headers101 = "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n"
            .toByteArray(StandardCharsets.ISO_8859_1)

        // Null executor -> 503, no 101
        val nullOut = ByteArrayOutputStream()
        assertFalse(
            ComputerViewerActivity.relayUpgradedWebSocket(
                null,
                headers101,
                ByteArrayInputStream(ByteArray(0)),
                nullOut,
                ByteArrayInputStream(ByteArray(0)),
                ByteArrayOutputStream()
            )
        )
        val nullResp = nullOut.toString(StandardCharsets.ISO_8859_1.name())
        assertTrue(nullResp.startsWith("HTTP/1.1 503 Service Unavailable"))
        assertFalse(nullResp.contains("101 Switching Protocols"))

        // Saturated bounded executor (max=1) -> 503 before writing 101
        val saturatedExec = ThreadPoolExecutor(
            0, 1, 30L, TimeUnit.SECONDS, java.util.concurrent.SynchronousQueue()
        )
        val holdBusy = CountDownLatch(1)
        val workerStarted = CountDownLatch(1)
        try {
            saturatedExec.submit {
                workerStarted.countDown()
                holdBusy.await(3, TimeUnit.SECONDS)
            }
            assertTrue(workerStarted.await(2, TimeUnit.SECONDS))

            val saturatedOut = ByteArrayOutputStream()
            assertFalse(
                ComputerViewerActivity.relayUpgradedWebSocket(
                    saturatedExec,
                    headers101,
                    ByteArrayInputStream(ByteArray(0)),
                    saturatedOut,
                    ByteArrayInputStream(ByteArray(0)),
                    ByteArrayOutputStream()
                )
            )
            val saturatedResp = saturatedOut.toString(StandardCharsets.ISO_8859_1.name())
            assertTrue("Expected 503 when WS pump executor is exhausted, got: $saturatedResp", saturatedResp.startsWith("HTTP/1.1 503 Service Unavailable"))
            assertFalse("Must never write 101 after rejection", saturatedResp.contains("101 Switching Protocols"))
        } finally {
            holdBusy.countDown()
            saturatedExec.shutdownNow()
        }

        // Healthy executor -> writes 101 and relays both directions
        val healthyExec: ExecutorService = ComputerViewerActivity.newBoundedProxyExecutor("TestWsPump")
        try {
            val clientIn = ByteArrayInputStream("ping".toByteArray(StandardCharsets.UTF_8))
            val upstreamOut = ByteArrayOutputStream()
            val upstreamWriter = PipedOutputStream()
            val upstreamIn = PipedInputStream(upstreamWriter)
            val clientOut = PipedOutputStream()
            val clientReader = PipedInputStream(clientOut)

            val relayDone = CountDownLatch(1)
            val ok = AtomicBoolean(false)
            Thread {
                ok.set(
                    ComputerViewerActivity.relayUpgradedWebSocket(
                        healthyExec,
                        headers101,
                        clientIn,
                        clientOut,
                        upstreamIn,
                        upstreamOut
                    )
                )
                clientOut.close()
                relayDone.countDown()
            }.start()

            // Wait for clientIn -> upstreamOut pump to deliver "ping" while tunnel is still open
            val deadline = System.currentTimeMillis() + 2_000L
            while (upstreamOut.size() < 4 && System.currentTimeMillis() < deadline) {
                Thread.sleep(10)
            }
            assertEquals("ping", upstreamOut.toString(StandardCharsets.UTF_8.name()))

            // Send server payload back and close upstream to end relay cleanly
            upstreamWriter.write("pong".toByteArray(StandardCharsets.UTF_8))
            upstreamWriter.flush()
            upstreamWriter.close()

            val receivedByClient = clientReader.readBytes().toString(StandardCharsets.ISO_8859_1)
            assertTrue(relayDone.await(2, TimeUnit.SECONDS))
            assertTrue(ok.get())
            assertTrue(receivedByClient.startsWith("HTTP/1.1 101 Switching Protocols"))
            assertTrue(receivedByClient.endsWith("pong"))
        } finally {
            healthyExec.shutdownNow()
        }
    }

    // ---- 4. P1 #4: CanvasScreen removes process-wide CookieManager.setAcceptCookie ----

    @Test
    fun `P1-4 CanvasScreen does not mutate process-wide CookieManager setAcceptCookie`() {
        val canvasFile = resolveAppMainFile("src/main/kotlin/dev/rokbot/app/ui/detail/CanvasScreen.kt")
        assertTrue("CanvasScreen.kt must exist at ${canvasFile.path}", canvasFile.exists())
        val source = canvasFile.readText()
        assertFalse(
            "CanvasScreen must not call process-wide CookieManager.getInstance().setAcceptCookie(...)",
            source.contains("setAcceptCookie(")
        )
        assertTrue(
            "CanvasScreen must keep per-WebView setAcceptThirdPartyCookies(..., false)",
            source.contains("setAcceptThirdPartyCookies(")
        )
        assertTrue(
            "CanvasScreen must keep CANVAS_SANDBOX_BASE_URL isolation",
            source.contains("CANVAS_SANDBOX_BASE_URL")
        )

        // Verify inline sandbox guards remain intact
        assertEquals("https://canvas.rokbot.invalid/", CANVAS_SANDBOX_BASE_URL)
        assertFalse(isAllowedInlineCanvasResourceUrl("https://hub.rokbot.dev/api/secret"))
        assertFalse(isAllowedCanvasNavigation("https://hub.rokbot.dev/api/secret", "https://hub.rokbot.dev", null, isInlineHtml = true))
        assertTrue(wrapCanvasSandboxedHtml("<p>hi</p>", isDark = true).contains("default-src 'none'"))
    }

    // ---- 5. P2 #1: Vault clipboard marks revealed secret as EXTRA_IS_SENSITIVE ----

    @Test
    fun `P2-1 buildSensitiveSecretClipData marks EXTRA_IS_SENSITIVE true on API 33+`() {
        val clip = buildSensitiveSecretClipData("OPENAI_API_KEY", "sk-test-secret-value")
        assertEquals("OPENAI_API_KEY", clip.description.label.toString())
        assertEquals(1, clip.itemCount)
        assertEquals("sk-test-secret-value", clip.getItemAt(0).text.toString())
        val extras = clip.description.extras
        assertNotNull("Expected PersistableBundle extras on API 33+", extras)
        assertTrue(extras!!.getBoolean(ClipDescription.EXTRA_IS_SENSITIVE, false))
    }

    @Test
    @Config(sdk = [31])
    fun `P2-1 buildSensitiveSecretClipData safely builds ClipData below API 33`() {
        val clip = buildSensitiveSecretClipData("LEGACY_KEY", "secret-31")
        assertEquals("LEGACY_KEY", clip.description.label.toString())
        assertEquals("secret-31", clip.getItemAt(0).text.toString())
    }
}
