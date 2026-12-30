package dev.rokbot.app

import android.app.Notification
import android.app.NotificationManager
import android.content.Context
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import androidx.test.core.app.ApplicationProvider
import dev.rokbot.app.data.remote.HostEventStream
import dev.rokbot.nativeapp.HostApiClient
import dev.rokbot.nativeapp.NotificationService
import dev.rokbot.nativeapp.Storage
import dev.rokbot.nativeapp.TailcatManager
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import okio.Buffer
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import java.io.Closeable
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class BackgroundNotificationReliabilityTest {
    private lateinit var context: Context

    @Before
    fun setUp() {
        context = ApplicationProvider.getApplicationContext()
        TailcatManager.get().clear()
        Storage.clearCredentials(context)
        resetCachedToken()
    }

    @After
    fun tearDown() {
        TailcatManager.get().clear()
        Storage.clearCredentials(context)
        resetCachedToken()
        HostApiClient.setSharedOkHttpClient(null)
    }

    private fun seedPairedCredentials(gatewayUrl: String, token: String, deviceId: String) {
        val prefs = context.getSharedPreferences("dev.rokbot.nativeapp.prefs", Context.MODE_PRIVATE)
        val fakeCipher = "test-cipher-$token"
        prefs.edit()
            .putString("token", fakeCipher)
            .putString("gatewayUrl", gatewayUrl)
            .putString("deviceId", deviceId)
            .putBoolean("tailcatEnabled", false)
            .remove("notificationCursor")
            .remove("seenNotificationIds")
            .remove("notificationsSeeded")
            .commit()
        val cipherField = Storage::class.java.getDeclaredField("sCachedTokenCiphertext").apply { isAccessible = true }
        val plainField = Storage::class.java.getDeclaredField("sCachedTokenPlaintext").apply { isAccessible = true }
        cipherField.set(null, fakeCipher)
        plainField.set(null, token)
    }

    private fun seedDualPathCredentials(httpGatewayUrl: String, tailcatLink: String, token: String, deviceId: String) {
        val prefs = context.getSharedPreferences("dev.rokbot.nativeapp.prefs", Context.MODE_PRIVATE)
        val fakeCipher = "test-cipher-$token"
        prefs.edit()
            .putString("token", fakeCipher)
            .putString("gatewayUrl", httpGatewayUrl)
            .putString("reportedGatewayUrl", httpGatewayUrl)
            .putString("tailcatLink", tailcatLink)
            .putBoolean("tailcatEnabled", true)
            .putBoolean("preferTailcat", false)
            .putString("deviceId", deviceId)
            .remove("notificationCursor")
            .remove("seenNotificationIds")
            .remove("notificationsSeeded")
            .commit()
        val cipherField = Storage::class.java.getDeclaredField("sCachedTokenCiphertext").apply { isAccessible = true }
        val plainField = Storage::class.java.getDeclaredField("sCachedTokenPlaintext").apply { isAccessible = true }
        cipherField.set(null, fakeCipher)
        plainField.set(null, token)
    }

    private fun resetCachedToken() {
        val cipherField = Storage::class.java.getDeclaredField("sCachedTokenCiphertext").apply { isAccessible = true }
        val plainField = Storage::class.java.getDeclaredField("sCachedTokenPlaintext").apply { isAccessible = true }
        cipherField.set(null, null)
        plainField.set(null, null)
    }

    private fun invokeShouldRestartForForegroundChange(
        lastDesired: Boolean,
        lastSent: Boolean,
        target: Boolean,
        workerAlive: Boolean
    ): Boolean {
        val method = NotificationService::class.java.getDeclaredMethod(
            "shouldRestartForForegroundChange",
            Boolean::class.javaPrimitiveType,
            Boolean::class.javaPrimitiveType,
            Boolean::class.javaPrimitiveType,
            Boolean::class.javaPrimitiveType
        )
        method.isAccessible = true
        return method.invoke(null, lastDesired, lastSent, target, workerAlive) as Boolean
    }

    @Test
    fun manifestDeclaresRemoteMessagingForNotificationService() {
        val pm = context.packageManager
        val pkgInfo = pm.getPackageInfo(
            context.packageName,
            PackageManager.GET_PERMISSIONS or PackageManager.GET_SERVICES
        )
        val requestedPerms = pkgInfo.requestedPermissions?.toSet().orEmpty()
        assertTrue(
            "Manifest must declare FOREGROUND_SERVICE_REMOTE_MESSAGING",
            requestedPerms.contains("android.permission.FOREGROUND_SERVICE_REMOTE_MESSAGING")
        )
        val svcInfo = pkgInfo.services?.firstOrNull { it.name == NotificationService::class.java.name }
        assertNotNull("NotificationService must be declared in AndroidManifest.xml", svcInfo)
        val fgsType = svcInfo!!.foregroundServiceType
        assertTrue(
            "NotificationService must include FOREGROUND_SERVICE_TYPE_REMOTE_MESSAGING",
            (fgsType and ServiceInfo.FOREGROUND_SERVICE_TYPE_REMOTE_MESSAGING) != 0
        )
        assertEquals(
            "NotificationService must not use FOREGROUND_SERVICE_TYPE_DATA_SYNC",
            0,
            fgsType and ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC
        )
    }

    @Test
    fun shouldRestartForForegroundChange_catchesUnsentTransitionAndDeadWorker() {
        assertFalse(invokeShouldRestartForForegroundChange(lastDesired = true, lastSent = true, target = true, workerAlive = true))
        assertFalse(invokeShouldRestartForForegroundChange(lastDesired = false, lastSent = false, target = false, workerAlive = true))
        assertTrue(invokeShouldRestartForForegroundChange(lastDesired = true, lastSent = true, target = false, workerAlive = true))
        assertTrue(invokeShouldRestartForForegroundChange(lastDesired = false, lastSent = false, target = true, workerAlive = true))
        assertTrue(invokeShouldRestartForForegroundChange(lastDesired = false, lastSent = true, target = false, workerAlive = true))
        assertTrue(invokeShouldRestartForForegroundChange(lastDesired = true, lastSent = false, target = true, workerAlive = true))
        assertTrue(invokeShouldRestartForForegroundChange(lastDesired = true, lastSent = true, target = true, workerAlive = false))
        assertTrue(invokeShouldRestartForForegroundChange(lastDesired = false, lastSent = false, target = false, workerAlive = false))
    }

    @Test
    fun openSseStream_usesOkHttp_parsesEvents_followsSameOriginRedirect_omitsForegroundWhenFalse_andCancelsCleanly() {
        val server = MockWebServer()
        val seenRequests = CopyOnWriteArrayList<RecordedRequest>()
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                seenRequests.add(request)
                return when (request.path) {
                    "/notifications/events-bg" -> {
                        val body = Buffer().writeUtf8(
                            ": heartbeat\n\n" +
                                "id: n-1\n" +
                                "event: notification\n" +
                                "data: {\"title\":\"Hello\",\"body\":\"Bg\"}\n\n"
                        )
                        MockResponse()
                            .setResponseCode(200)
                            .setHeader("Content-Type", "text/event-stream")
                            .setChunkedBody(body, 32)
                    }
                    "/notifications/events-fg" -> {
                        val body = Buffer().writeUtf8(
                            "id: n-2\n" +
                                "event: notification\n" +
                                "data: {\"title\":\"Hi\",\"body\":\"Fg\"}\n\n"
                        )
                        MockResponse()
                            .setResponseCode(200)
                            .setHeader("Content-Type", "text/event-stream")
                            .setChunkedBody(body, 64)
                    }
                    "/notifications/redirect" -> {
                        MockResponse()
                            .setResponseCode(302)
                            .setHeader("Location", server.url("/notifications/events-bg").toString())
                    }
                    "/notifications/unauthorized" -> {
                        MockResponse()
                            .setResponseCode(401)
                            .setHeader("Content-Type", "application/json")
                            .setBody("{\"error\":\"unauthorized\"}")
                    }
                    "/notifications/hang" -> {
                        MockResponse()
                            .setResponseCode(200)
                            .setHeader("Content-Type", "text/event-stream")
                            .setBodyDelay(3, TimeUnit.SECONDS)
                            .setBody("id: never\nevent: notification\ndata: {}\n\n")
                    }
                    else -> MockResponse().setResponseCode(404)
                }
            }
        }
        server.start()
        val executor = Executors.newSingleThreadExecutor()
        try {
            val baseUrl = server.url("").toString().trimEnd('/')

            // 1. Background stream omits X-RokBot-Foreground, sends Auth & Last-Event-ID, parses SSE after heartbeat
            val bgEvents = mutableListOf<Triple<String?, String?, String>>()
            val bgConnected = AtomicInteger(0)
            HostApiClient.openSseStream(
                baseUrl,
                "tok-bg",
                "/notifications/events-bg",
                "cursor-1",
                false,
                { true },
                object : HostApiClient.SseListener {
                    override fun onConnected() { bgConnected.incrementAndGet() }
                    override fun onEvent(id: String?, event: String?, data: String?) {
                        bgEvents.add(Triple(id, event, data.orEmpty()))
                    }
                }
            )
            assertEquals(1, bgConnected.get())
            assertEquals(1, bgEvents.size)
            assertEquals("n-1", bgEvents[0].first)
            assertEquals("notification", bgEvents[0].second)
            assertTrue(bgEvents[0].third.contains("\"Bg\""))

            val bgReq = seenRequests.first { it.path == "/notifications/events-bg" }
            assertEquals("Bearer tok-bg", bgReq.getHeader("Authorization"))
            assertEquals("cursor-1", bgReq.getHeader("Last-Event-ID"))
            assertNull("Background SSE must omit X-RokBot-Foreground", bgReq.getHeader("X-RokBot-Foreground"))

            // 2. Foreground stream sends X-RokBot-Foreground: 1
            val fgEvents = mutableListOf<String?>()
            HostApiClient.openSseStream(
                baseUrl,
                "tok-fg",
                "/notifications/events-fg",
                null,
                true,
                { true },
                object : HostApiClient.SseListener {
                    override fun onConnected() {}
                    override fun onEvent(id: String?, event: String?, data: String?) { fgEvents.add(id) }
                }
            )
            assertEquals(listOf("n-2"), fgEvents)
            val fgReq = seenRequests.first { it.path == "/notifications/events-fg" }
            assertEquals("1", fgReq.getHeader("X-RokBot-Foreground"))

            // 3. Same-origin 302 redirect succeeds and preserves Authorization
            seenRequests.clear()
            val redirectEvents = mutableListOf<String?>()
            HostApiClient.openSseStream(
                baseUrl,
                "tok-redir",
                "/notifications/redirect",
                "cursor-r",
                false,
                { true },
                object : HostApiClient.SseListener {
                    override fun onConnected() {}
                    override fun onEvent(id: String?, event: String?, data: String?) { redirectEvents.add(id) }
                }
            )
            assertEquals(listOf("n-1"), redirectEvents)
            val followed = seenRequests.first { it.path == "/notifications/events-bg" }
            assertEquals("Bearer tok-redir", followed.getHeader("Authorization"))
            assertNull(followed.getHeader("X-RokBot-Foreground"))

            // 4. 401 throws HostApiClient.ApiException with statusCode 401
            try {
                HostApiClient.openSseStream(
                    baseUrl,
                    "tok-bad",
                    "/notifications/unauthorized",
                    null,
                    false,
                    { true },
                    object : HostApiClient.SseListener {
                        override fun onConnected() {}
                        override fun onEvent(id: String?, event: String?, data: String?) {}
                    }
                )
                fail("Expected ApiException(401)")
            } catch (e: HostApiClient.ApiException) {
                assertEquals(401, e.statusCode)
            }

            // 5. closeHandle.close() cancels an in-flight stream promptly
            val openedLatch = CountDownLatch(1)
            val exitedLatch = CountDownLatch(1)
            val handleRef = AtomicReference<Closeable?>()
            executor.submit {
                try {
                    HostApiClient.openSseStream(
                        baseUrl,
                        "tok-hang",
                        "/notifications/hang",
                        null,
                        false,
                        { true },
                        object : HostApiClient.SseListener {
                            override fun onOpening(stream: Closeable) {
                                handleRef.set(stream)
                                openedLatch.countDown()
                            }
                            override fun onConnected() {}
                            override fun onEvent(id: String?, event: String?, data: String?) {}
                        }
                    )
                } catch (_: Throwable) {
                    // Expected cancellation exception
                } finally {
                    exitedLatch.countDown()
                }
            }
            assertTrue("Stream should invoke onOpening", openedLatch.await(3, TimeUnit.SECONDS))
            Thread.sleep(100)
            val closeStartNs = System.nanoTime()
            handleRef.get()?.close()
            assertTrue("Closing handle should unblock openSseStream promptly", exitedLatch.await(3, TimeUnit.SECONDS))
            val unblockMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - closeStartNs)
            assertTrue("Expected cancellation well before 3s body delay, got ${unblockMs}ms", unblockMs < 1500L)
        } finally {
            executor.shutdownNow()
            server.shutdown()
        }
    }

    @Test
    fun seedNotifications_selectsNewestCursorForDescAndAscAndPreservesNewestOnTrim() {
        val deviceId = "dev-seed-test"
        seedPairedCredentials("http://127.0.0.1:18990", "tok-seed", deviceId)

        // DESC order with timestamps
        val descArr = JSONArray()
            .put(JSONObject().put("id", "newest").put("createdAt", "2026-12-29T10:00:00Z"))
            .put(JSONObject().put("id", "mid").put("createdAt", "2026-12-29T09:00:00Z"))
            .put(JSONObject().put("id", "oldest").put("createdAt", "2026-12-29T08:00:00Z"))
        Storage.seedNotifications(context, deviceId, descArr)
        assertEquals("newest", Storage.getNotificationCursor(context))

        // DESC order without timestamps
        seedPairedCredentials("http://127.0.0.1:18990", "tok-seed", deviceId)
        val noTsArr = JSONArray()
            .put(JSONObject().put("id", "newest-no-ts"))
            .put(JSONObject().put("id", "mid-no-ts"))
            .put(JSONObject().put("id", "oldest-no-ts"))
        Storage.seedNotifications(context, deviceId, noTsArr)
        assertEquals("newest-no-ts", Storage.getNotificationCursor(context))

        // ASC order with numeric timestamps
        seedPairedCredentials("http://127.0.0.1:18990", "tok-seed", deviceId)
        val ascArr = JSONArray()
            .put(JSONObject().put("id", "oldest").put("createdAtMs", 1000L))
            .put(JSONObject().put("id", "mid").put("createdAtMs", 2000L))
            .put(JSONObject().put("id", "newest").put("createdAtMs", 3000L))
        Storage.seedNotifications(context, deviceId, ascArr)
        assertEquals("newest", Storage.getNotificationCursor(context))

        // >256 DESC items: cursor is newest (id-299), newest is retained in seen ring, oldest (id-0) is evicted
        seedPairedCredentials("http://127.0.0.1:18990", "tok-seed", deviceId)
        val largeDesc = JSONArray()
        for (i in 299 downTo 0) {
            largeDesc.put(JSONObject().put("id", "id-$i").put("createdAtMs", 10000L + i))
        }
        Storage.seedNotifications(context, deviceId, largeDesc)
        assertEquals("id-299", Storage.getNotificationCursor(context))
        assertFalse("Newest id-299 must remain deduplicated", Storage.acceptNotification(context, deviceId, "id-299", false))
        assertTrue("Oldest id-0 should have been evicted from 256-entry ring", Storage.acceptNotification(context, deviceId, "id-0", false))
    }

    @Test
    fun createChannels_enablesVibrationAndPublicLockscreen_andShowNotificationPostsWithAlertFlags() {
        val nm = context.getSystemService(NotificationManager::class.java)!!
        Storage.setStringPref(context, "play_notification_sound", "1")
        Storage.setStringPref(context, "notification_sound_key", "ping_1_open_blip")
        NotificationService.createChannels(context)

        val msgChannelId = NotificationService.activeChannelId(context, false)
        val attChannelId = NotificationService.activeChannelId(context, true)
        val msgChannel = nm.getNotificationChannel(msgChannelId)
        val attChannel = nm.getNotificationChannel(attChannelId)

        assertNotNull(msgChannel)
        assertNotNull(attChannel)
        assertEquals(NotificationManager.IMPORTANCE_HIGH, msgChannel!!.importance)
        assertEquals(NotificationManager.IMPORTANCE_HIGH, attChannel!!.importance)
        assertTrue(msgChannel.shouldVibrate())
        assertTrue(attChannel.shouldVibrate())
        assertEquals(Notification.VISIBILITY_PUBLIC, msgChannel.lockscreenVisibility)
        assertEquals(Notification.VISIBILITY_PUBLIC, attChannel.lockscreenVisibility)
        assertTrue(NotificationService.isMessageChannelAlerting(context))

        val item = JSONObject()
            .put("id", "notif-1")
            .put("type", "reply")
            .put("agentId", "main")
            .put("title", "RokBot")
            .put("body", "Background reply")
            .put("deepLink", "rokbot-local://agent/main")
        NotificationService.showNotification(context, item)

        assertNotNull("Active channel must not be deleted on showNotification", nm.getNotificationChannel(msgChannelId))
        val posted = shadowOf(nm).allNotifications
        assertEquals(1, posted.size)
        val notif = posted[0]
        assertEquals(msgChannelId, notif.channelId)
        assertEquals(Notification.VISIBILITY_PUBLIC, notif.visibility)
        assertEquals(0, notif.flags and Notification.FLAG_ONLY_ALERT_ONCE)
    }

    @Test
    fun hostEventStream_pausesNotificationsLoopInBackground_andConnectsWithForegroundHeaderInForeground() {
        val server = MockWebServer()
        val notifRequests = CopyOnWriteArrayList<RecordedRequest>()
        val fgNotifLatch = CountDownLatch(1)
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val path = request.path.orEmpty()
                if (path.startsWith("/notifications/events")) {
                    notifRequests.add(request)
                    if (request.getHeader("x-rokbot-foreground") == "1") {
                        fgNotifLatch.countDown()
                    }
                    return MockResponse()
                        .setResponseCode(200)
                        .setHeader("Content-Type", "text/event-stream")
                        .setBodyDelay(2, TimeUnit.SECONDS)
                        .setBody(": heartbeat\n\n")
                }
                if (path.startsWith("/events")) {
                    return MockResponse()
                        .setResponseCode(200)
                        .setHeader("Content-Type", "text/event-stream")
                        .setBodyDelay(2, TimeUnit.SECONDS)
                        .setBody(":ping\n\n")
                }
                return MockResponse().setResponseCode(404)
            }
        }
        server.start()
        val baseUrl = server.url("").toString().trimEnd('/')
        seedPairedCredentials(baseUrl, "tok-stream", "dev-stream")
        val stream = HostEventStream(context, OkHttpClient()) { baseUrl }
        try {
            stream.start()
            Thread.sleep(400)
            assertEquals("Must make zero /notifications/events requests in background", 0, notifRequests.size)

            stream.setForeground(true)
            assertTrue("Should connect /notifications/events in foreground", fgNotifLatch.await(5, TimeUnit.SECONDS))
            val fgReq = notifRequests.first()
            assertEquals("1", fgReq.getHeader("x-rokbot-foreground"))

            stream.setForeground(false)
            Thread.sleep(250)
            val countAfterPause = notifRequests.size
            Thread.sleep(600)
            assertEquals(
                "Must not reconnect /notifications/events while paused in background",
                countAfterPause,
                notifRequests.size
            )
        } finally {
            stream.stop()
            server.shutdown()
        }
    }

    @Test
    fun openLiveSseStream_intentionalCancelAndApiExceptionSkipFailover_genuineIoErrorTriggersIt() {
        val server = MockWebServer()
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                return when (request.path) {
                    "/notifications/hang" -> MockResponse()
                        .setResponseCode(200)
                        .setHeader("Content-Type", "text/event-stream")
                        .setBodyDelay(5, TimeUnit.SECONDS)
                        .setBody(": heartbeat\n\n")
                    "/notifications/401" -> MockResponse()
                        .setResponseCode(401)
                        .setHeader("Content-Type", "application/json")
                        .setBody("{\"error\":\"unauthorized\"}")
                    else -> MockResponse().setResponseCode(404)
                }
            }
        }
        server.start()
        val executor = Executors.newSingleThreadExecutor()
        try {
            val baseUrl = server.url("").toString().trimEnd('/')
            val fakeTailcatLink = "tailcat://connect/tc" + "a".repeat(40) + "?port=8000"
            seedDualPathCredentials(baseUrl, fakeTailcatLink, "tok-dual", "dev-dual")
            TailcatManager.get().clearDirectFallbackUnhealthy()
            TailcatManager.get().clearFallback()

            // 1. Intentional cancellation (active.isActive() == false) must NOT mark direct HTTPS unhealthy
            val activeFlag = AtomicBoolean(true)
            val openedLatch = CountDownLatch(1)
            val doneLatch = CountDownLatch(1)
            val streamRef = AtomicReference<Closeable?>()
            executor.submit {
                try {
                    HostApiClient.openLiveSseStream(
                        context,
                        "/notifications/hang",
                        null,
                        true,
                        { activeFlag.get() },
                        object : HostApiClient.SseListener {
                            override fun onOpening(stream: Closeable) {
                                streamRef.set(stream)
                                openedLatch.countDown()
                            }
                            override fun onConnected() {}
                            override fun onEvent(id: String?, event: String?, data: String?) {}
                        }
                    )
                } catch (_: Throwable) {
                    // Expected cancel IOException
                } finally {
                    doneLatch.countDown()
                }
            }
            assertTrue("SSE stream should open", openedLatch.await(3, TimeUnit.SECONDS))
            activeFlag.set(false)
            streamRef.get()?.close()
            assertTrue("SSE stream should exit promptly on cancel", doneLatch.await(3, TimeUnit.SECONDS))
            assertFalse(
                "Intentional cancel must not mark direct HTTPS fallback unhealthy",
                TailcatManager.get().isDirectFallbackUnhealthy
            )
            assertFalse(
                "Intentional cancel must not activate Tailcat fallback",
                TailcatManager.get().isFallbackActive
            )

            // 2. ApiException (401) must NOT trigger failover
            try {
                HostApiClient.openLiveSseStream(
                    context,
                    "/notifications/401",
                    null,
                    false,
                    { true },
                    object : HostApiClient.SseListener {
                        override fun onConnected() {}
                        override fun onEvent(id: String?, event: String?, data: String?) {}
                    }
                )
                fail("Expected ApiException(401)")
            } catch (e: HostApiClient.ApiException) {
                assertEquals(401, e.statusCode)
            }
            assertFalse(
                "HTTP 401 ApiException must not mark direct HTTPS fallback unhealthy",
                TailcatManager.get().isDirectFallbackUnhealthy
            )

            // 3. Genuine IOException while still active SHOULD trigger failover marking
            val deadUrl = "http://127.0.0.1:${server.port}/"
            server.shutdown()
            seedDualPathCredentials(deadUrl, fakeTailcatLink, "tok-dual", "dev-dual")
            TailcatManager.get().clearDirectFallbackUnhealthy()
            try {
                HostApiClient.openLiveSseStream(
                    context,
                    "/notifications/hang",
                    null,
                    false,
                    { true },
                    object : HostApiClient.SseListener {
                        override fun onConnected() {}
                        override fun onEvent(id: String?, event: String?, data: String?) {}
                    }
                )
                fail("Expected IOException against closed server")
            } catch (_: java.io.IOException) {
                // Expected transport failure
            }
            assertTrue(
                "Genuine IOException while active should trigger failover recovery",
                TailcatManager.get().isDirectFallbackUnhealthy || TailcatManager.get().isFallbackActive
            )
        } finally {
            executor.shutdownNow()
            runCatching { server.shutdown() }
        }
    }

    @Test
    fun seedNotifications_emptyArrayMarksSeeded_andOnNotificationsClearedKeepsSeededWithoutCursor() {
        val deviceId = "dev-empty-seed"
        seedPairedCredentials("http://127.0.0.1:18990", "tok-empty", deviceId)
        assertFalse(Storage.isNotificationsSeeded(context))
        assertNull(Storage.getNotificationCursor(context))

        Storage.seedNotifications(context, deviceId, JSONArray())
        assertTrue("Empty initial seed must still mark notifications as seeded", Storage.isNotificationsSeeded(context))
        assertNull(Storage.getNotificationCursor(context))

        // Seeding non-empty sets cursor and stays seeded
        Storage.seedNotifications(
            context,
            deviceId,
            JSONArray().put(JSONObject().put("id", "n-100").put("createdAtMs", 5000L))
        )
        assertEquals("n-100", Storage.getNotificationCursor(context))
        assertTrue(Storage.isNotificationsSeeded(context))

        // Clearing removes cursor while staying seeded so new notifications are never swallowed
        Storage.onNotificationsCleared(context)
        assertNull(Storage.getNotificationCursor(context))
        assertTrue(Storage.isNotificationsSeeded(context))
        assertTrue(Storage.acceptNotification(context, deviceId, "n-101", true))
        assertEquals("n-101", Storage.getNotificationCursor(context))
    }

    @Test
    fun createChannels_usesV3AndDeletesStaleV2Channels() {
        val nm = context.getSystemService(NotificationManager::class.java)!!
        nm.createNotificationChannel(
            android.app.NotificationChannel(
                "messages_v2_ping_1_open_blip",
                "RokBot Messages",
                NotificationManager.IMPORTANCE_HIGH
            )
        )
        nm.createNotificationChannel(
            android.app.NotificationChannel(
                "attention_v2_ping_1_open_blip",
                "RokBot Attention",
                NotificationManager.IMPORTANCE_HIGH
            )
        )

        Storage.setStringPref(context, "play_notification_sound", "1")
        Storage.setStringPref(context, "notification_sound_key", "ping_1_open_blip")
        NotificationService.createChannels(context)

        val msgId = NotificationService.activeChannelId(context, false)
        val attId = NotificationService.activeChannelId(context, true)
        assertEquals("messages_v3_ping_1_open_blip", msgId)
        assertEquals("attention_v3_ping_1_open_blip", attId)
        assertNull(nm.getNotificationChannel("messages_v2_ping_1_open_blip"))
        assertNull(nm.getNotificationChannel("attention_v2_ping_1_open_blip"))
        assertNotNull(nm.getNotificationChannel(msgId))
        assertNotNull(nm.getNotificationChannel(attId))
    }
}
