package dev.rokbot.app

import android.content.Context
import android.os.Looper
import androidx.media3.common.Player
import androidx.media3.exoplayer.ExoPlayer
import androidx.room.Room
import androidx.test.core.app.ApplicationProvider
import dev.rokbot.app.data.local.LocalCacheDb
import dev.rokbot.app.data.model.AttachmentRef
import dev.rokbot.app.data.remote.HostApiService
import dev.rokbot.app.data.remote.HostEventStream
import dev.rokbot.app.data.repo.ChatRepository
import dev.rokbot.app.data.repo.NormalizedChatItem
import dev.rokbot.app.ui.chat.AudioBubbleCoordinator
import dev.rokbot.app.ui.chat.VoiceMemoPlaybackEngine
import dev.rokbot.app.ui.chat.VoiceMemoPlaybackRegistry
import dev.rokbot.app.ui.chat.VoiceMemoSource
import dev.rokbot.app.ui.chat.buildOrderedVoiceMemoSources
import dev.rokbot.app.ui.chat.buildVoiceMemoKey
import dev.rokbot.app.ui.chat.extractVoiceMemoPlaylistSignature
import okhttp3.OkHttpClient
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows
import org.robolectric.annotation.Config
import java.lang.reflect.Proxy
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class Wave48VoiceMemoRebindAndPerfTest {
    private lateinit var context: Context
    private lateinit var db: LocalCacheDb
    private lateinit var repository: ChatRepository

    @Before
    fun setUp() {
        context = ApplicationProvider.getApplicationContext()
        val client = OkHttpClient()
        val api = HostApiService(context, client)
        val stream = HostEventStream(context, client) { null }
        db = Room.inMemoryDatabaseBuilder(context, LocalCacheDb::class.java)
            .allowMainThreadQueries()
            .build()
        repository = ChatRepository(context, api, stream, db)
        AudioBubbleCoordinator.resetForTest()
        AudioBubbleCoordinator.clearEngineHooksForTest()
        VoiceMemoPlaybackEngine.attachCoordinatorHooks()
    }

    @After
    fun tearDown() {
        AudioBubbleCoordinator.clearEngineHooksForTest()
        AudioBubbleCoordinator.resetForTest()
        db.close()
    }

    private fun fakeExoPlayer(
        playing: AtomicBoolean,
        positionMs: AtomicLong,
        durationMs: Long = 6000L
    ): ExoPlayer {
        return Proxy.newProxyInstance(
            ExoPlayer::class.java.classLoader,
            arrayOf(ExoPlayer::class.java)
        ) { _, method, _ ->
            when (method.name) {
                "isPlaying" -> playing.get()
                "getPlayWhenReady" -> playing.get()
                "getPlaybackState" -> Player.STATE_READY
                "getDuration" -> durationMs
                "getCurrentPosition" -> positionMs.get()
                "equals" -> false
                "hashCode" -> 0
                "toString" -> "FakeExoPlayer"
                else -> when (method.returnType) {
                    java.lang.Boolean.TYPE -> false
                    java.lang.Integer.TYPE -> 0
                    java.lang.Long.TYPE -> 0L
                    java.lang.Float.TYPE -> 0f
                    java.lang.Double.TYPE -> 0.0
                    else -> null
                }
            }
        } as ExoPlayer
    }

    @Test
    fun `VoiceMemoPlaybackRegistry rebindKey migrates seekHandler and snapshot without leaking`() {
        val oldKey = "bot-1:e1:voice.mp3:123:5000"
        val newKey = "bot-1:e1:/audio/final.mp3"
        val unrelatedKey = "bot-2:e9:/audio/other.mp3"
        val seekCalls = mutableListOf<Long>()
        val handler: (Long) -> Unit = { pos -> seekCalls += pos }
        val unrelatedHandler: (Long) -> Unit = {}

        VoiceMemoPlaybackRegistry.register(oldKey, handler)
        VoiceMemoPlaybackRegistry.register(unrelatedKey, unrelatedHandler)
        VoiceMemoPlaybackRegistry.updateState(oldKey, isPlaying = true, positionMs = 1500L, durationMs = 5000L)

        // Same-key rebind is a safe no-op
        VoiceMemoPlaybackRegistry.rebindKey(oldKey, oldKey)
        assertEquals(oldKey, VoiceMemoPlaybackRegistry.snapshot.value.activeKey)

        // Rebind migrates seekHandler and snapshot.activeKey while preserving playback metrics
        VoiceMemoPlaybackRegistry.rebindKey(oldKey, newKey)
        val snap = VoiceMemoPlaybackRegistry.snapshot.value
        assertEquals(newKey, snap.activeKey)
        assertTrue(snap.isPlaying)
        assertEquals(1500L, snap.positionMs)
        assertEquals(5000L, snap.durationMs)

        // Old key is removed (no leak), new key handles seeks
        assertFalse(VoiceMemoPlaybackRegistry.seekTo(oldKey, 2100L))
        assertTrue(VoiceMemoPlaybackRegistry.seekTo(newKey, 2100L))
        assertEquals(listOf(2100L), seekCalls)
        assertEquals(2100L, VoiceMemoPlaybackRegistry.snapshot.value.positionMs)

        // Unregistering with the rebound key cleans up completely
        VoiceMemoPlaybackRegistry.unregister(newKey, handler)
        assertFalse(VoiceMemoPlaybackRegistry.seekTo(newKey, 900L))
        assertNull(VoiceMemoPlaybackRegistry.snapshot.value.activeKey)

        // Rebinding when newKey already has a handler does not overwrite newKey and ignores unrelated activeKey
        val existingNewHandlerCalls = mutableListOf<Long>()
        val existingNewHandler: (Long) -> Unit = { existingNewHandlerCalls += it }
        VoiceMemoPlaybackRegistry.register(oldKey, handler)
        VoiceMemoPlaybackRegistry.register(newKey, existingNewHandler)
        VoiceMemoPlaybackRegistry.updateState(unrelatedKey, isPlaying = true, positionMs = 300L, durationMs = 2000L)

        VoiceMemoPlaybackRegistry.rebindKey(oldKey, newKey)
        assertEquals(unrelatedKey, VoiceMemoPlaybackRegistry.snapshot.value.activeKey)
        assertFalse(VoiceMemoPlaybackRegistry.seekTo(oldKey, 500L))
        assertTrue(VoiceMemoPlaybackRegistry.seekTo(newKey, 750L))
        assertEquals(listOf(750L), existingNewHandlerCalls)
        assertEquals(listOf(2100L), seekCalls)

        VoiceMemoPlaybackRegistry.unregister(newKey, existingNewHandler)
        VoiceMemoPlaybackRegistry.unregister(unrelatedKey, unrelatedHandler)
    }

    @Test
    fun `onSourceUpdated rebinds registry and keeps startProgressPolling ticking after synthesizing finalizes`() {
        val synthRef = AttachmentRef(
            kind = "audio",
            fileName = "voice-1.mp3",
            transcript = "Hello world",
            durationMs = 6000L,
            audioStatus = "synthesizing",
            liveStreamUrl = "/api/agents/bot-1/voice-live/e1"
        )
        val synthKey = buildVoiceMemoKey("bot-1", synthRef, "Hello world", 6000L, entryId = "e1")
        val synthSource = VoiceMemoSource(
            memoKey = synthKey,
            agentId = "bot-1",
            entryId = "e1",
            ref = synthRef,
            isUser = false,
            transcript = "Hello world",
            estimatedFallbackMs = 6000L,
            isZh = false,
            repository = repository
        )

        val readyRef = AttachmentRef(
            kind = "audio",
            path = "/api/agents/bot-1/media/voice-1.mp3",
            fileName = "voice-1.mp3",
            transcript = "Hello world",
            durationMs = 6000L
        )
        val readyKey = buildVoiceMemoKey("bot-1", readyRef, "Hello world", 6000L, entryId = "e1")
        assertNotEquals(synthKey, readyKey)
        val readySource = synthSource.copy(memoKey = readyKey, ref = readyRef)

        val playing = AtomicBoolean(true)
        val positionMs = AtomicLong(1100L)
        val testPlayer = fakeExoPlayer(playing = playing, positionMs = positionMs, durationMs = 6000L)
        val seekCalls = mutableListOf<Long>()

        VoiceMemoPlaybackEngine.attachTestPlayerForUnitTest(
            source = synthSource,
            testPlayer = testPlayer,
            seekHandler = { pos -> seekCalls += pos },
            isLive = true
        )

        Shadows.shadowOf(Looper.getMainLooper()).idle()
        assertEquals(synthKey, VoiceMemoPlaybackRegistry.snapshot.value.activeKey)
        assertEquals(1100L, VoiceMemoPlaybackRegistry.snapshot.value.positionMs)

        // Finalize synthesizing -> ready while playback + polling are active
        VoiceMemoPlaybackEngine.onSourceUpdated(context, readySource)

        assertEquals(readyKey, AudioBubbleCoordinator.activeMemoKey.value)
        assertEquals(readyKey, VoiceMemoPlaybackEngine.state.value.activeKey)
        assertEquals(readyKey, VoiceMemoPlaybackRegistry.snapshot.value.activeKey)
        assertFalse(VoiceMemoPlaybackRegistry.seekTo(synthKey, 2000L))
        assertTrue(VoiceMemoPlaybackRegistry.seekTo(readyKey, 2000L))
        assertEquals(listOf(2000L), seekCalls)

        // Advance playback position and let startProgressPolling tick past 80ms delay
        positionMs.set(2450L)
        Shadows.shadowOf(Looper.getMainLooper()).idleFor(120L, TimeUnit.MILLISECONDS)

        assertEquals(2450L, VoiceMemoPlaybackEngine.state.value.positionMs)
        assertEquals(readyKey, VoiceMemoPlaybackRegistry.snapshot.value.activeKey)
        assertEquals(2450L, VoiceMemoPlaybackRegistry.snapshot.value.positionMs)

        // Stop polling before resetForTest and verify cleanup leaves zero registry leaks
        playing.set(false)
        Shadows.shadowOf(Looper.getMainLooper()).idleFor(120L, TimeUnit.MILLISECONDS)
        VoiceMemoPlaybackEngine.resetForTest()

        assertFalse(VoiceMemoPlaybackRegistry.seekTo(readyKey, 100L))
        assertNull(VoiceMemoPlaybackRegistry.snapshot.value.activeKey)
    }

    @Test
    fun `extractVoiceMemoPlaylistSignature avoids rebuilds across SSE streaming tokens`() {
        // Empty / text-only chat returns singleton emptyList()
        val textOnly = listOf(
            NormalizedChatItem.MessageBubble(
                entryId = "t1",
                seq = 1L,
                timestampMs = 100L,
                isUser = false,
                content = "Streaming token 1",
                isStreaming = true,
                author = null,
                senderName = "Bot",
                attachments = emptyList(),
                replyTo = null,
                localStatus = null,
                localError = null,
                clientNonce = null,
                voiceMemo = false
            )
        )
        assertSame(emptyList<Any>(), extractVoiceMemoPlaylistSignature(textOnly))

        val audioRef = AttachmentRef(
            kind = "audio",
            path = "/media/m1.mp3",
            fileName = "m1.mp3",
            mimeType = "audio/mpeg",
            durationMs = 4200L,
            transcript = "Audio transcript"
        )
        val voiceMsg = NormalizedChatItem.MessageBubble(
            entryId = "v1",
            seq = 2L,
            timestampMs = 200L,
            isUser = false,
            content = "Audio transcript",
            isStreaming = false,
            author = null,
            senderName = "Bot",
            attachments = listOf(audioRef),
            replyTo = null,
            localStatus = null,
            localError = null,
            clientNonce = null,
            voiceMemo = true
        )
        val textVoiceMsg = NormalizedChatItem.MessageBubble(
            entryId = "v2",
            seq = 3L,
            timestampMs = 300L,
            isUser = false,
            content = "Text-only fallback memo",
            isStreaming = false,
            author = null,
            senderName = "Bot",
            attachments = emptyList(),
            replyTo = null,
            localStatus = null,
            localError = null,
            clientNonce = null,
            voiceMemo = true
        )
        val userTileFallback = NormalizedChatItem.UserAttachmentTile(
            entryId = "u1",
            seq = 4L,
            timestampMs = 400L,
            filePath = "/local/u1.m4a",
            fileName = "u1.m4a",
            mimeType = "audio/mp4",
            localStatus = null,
            localError = null,
            clientNonce = null,
            durationMs = 3100L,
            transcript = "User voice",
            voiceMemo = true
        )

        var lastSignature = extractVoiceMemoPlaylistSignature(listOf(voiceMsg, textVoiceMsg, userTileFallback, textOnly[0]))
        var lastSources = buildOrderedVoiceMemoSources(lastSignature, "bot-1", isZh = false, repository = repository)
        var buildCount = 1
        assertEquals(3, lastSources.size)

        // Simulate 50 SSE streaming text tokens + non-audio item churn
        for (token in 1..50) {
            val streamedItems = listOf(
                voiceMsg.copy(
                    reactions = mapOf("👍" to listOf("u")),
                    content = "Ignored because ref.transcript is non-blank $token",
                    attachments = listOf(audioRef, AttachmentRef(kind = "image", path = "/img/$token.png"))
                ),
                textVoiceMsg,
                userTileFallback,
                textOnly[0].copy(content = "Streaming token $token")
            )
            val sig = extractVoiceMemoPlaylistSignature(streamedItems)
            assertEquals(lastSignature, sig)
            if (sig != lastSignature) {
                lastSignature = sig
                lastSources = buildOrderedVoiceMemoSources(sig, "bot-1", isZh = false, repository = repository)
                buildCount++
            }
        }
        assertEquals("Plain SSE streaming tokens must never trigger VoiceMemoSource rebuilds", 1, buildCount)

        // Mutating an audio field (e.g. synthesizing -> ready resolvedPath) MUST invalidate signature and rebuild
        val updatedVoiceMsg = voiceMsg.copy(
            attachments = listOf(audioRef.copy(path = "/media/m1_final.mp3"))
        )
        val updatedSig = extractVoiceMemoPlaylistSignature(listOf(updatedVoiceMsg, textVoiceMsg, userTileFallback, textOnly[0]))
        assertNotEquals(lastSignature, updatedSig)
        val rebuiltSources = buildOrderedVoiceMemoSources(updatedSig, "bot-1", isZh = false, repository = repository)
        assertEquals(3, rebuiltSources.size)
        assertTrue(rebuiltSources[0].memoKey.contains("/media/m1_final.mp3"))
    }

    @Test
    fun `loadAndPlay increments loadGeneration once on cold start switch and auto-advance and togglePlay cancels loading`() {
        VoiceMemoPlaybackEngine.resetForTest()
        try {
            val emptyRef1 = AttachmentRef(kind = "audio", fileName = "empty-1.mp3", durationMs = 3000L)
            val emptyRef2 = AttachmentRef(kind = "audio", fileName = "empty-2.mp3", durationMs = 3000L)
            val key1 = buildVoiceMemoKey("bot-1", emptyRef1, null, 3000L, entryId = "e1")
            val key2 = buildVoiceMemoKey("bot-1", emptyRef2, null, 3000L, entryId = "e2")
            val src1 = VoiceMemoSource(
                memoKey = key1,
                agentId = "bot-1",
                entryId = "e1",
                ref = emptyRef1,
                isUser = false,
                transcript = null,
                estimatedFallbackMs = 3000L,
                isZh = false,
                repository = repository
            )
            val src2 = src1.copy(memoKey = key2, entryId = "e2", ref = emptyRef2)

            // 0. Direct single-bump invariant on prepareActiveSlot(bumpGeneration = true)
            //    for cold start, same-key reload, same-key non-bump, and switching to a different memo.
            val baseGen = VoiceMemoPlaybackEngine.currentLoadGenerationForTest()
            val coldSlotGen = VoiceMemoPlaybackEngine.prepareActiveSlot(
                src1,
                waiting = false,
                loading = true,
                bumpGeneration = true
            )
            assertEquals(baseGen + 1L, coldSlotGen)
            assertEquals(coldSlotGen, VoiceMemoPlaybackEngine.currentLoadGenerationForTest())

            val sameKeyBumpGen = VoiceMemoPlaybackEngine.prepareActiveSlot(
                src1,
                waiting = false,
                loading = true,
                bumpGeneration = true
            )
            assertEquals(coldSlotGen + 1L, sameKeyBumpGen)
            assertEquals(sameKeyBumpGen, VoiceMemoPlaybackEngine.currentLoadGenerationForTest())

            val sameKeyNoBumpGen = VoiceMemoPlaybackEngine.prepareActiveSlot(
                src1,
                waiting = false,
                loading = false,
                bumpGeneration = false
            )
            assertEquals(sameKeyBumpGen, sameKeyNoBumpGen)
            assertEquals(sameKeyBumpGen, VoiceMemoPlaybackEngine.currentLoadGenerationForTest())

            val switchSlotGen = VoiceMemoPlaybackEngine.prepareActiveSlot(
                src2,
                waiting = false,
                loading = true,
                bumpGeneration = true
            )
            assertEquals(sameKeyBumpGen + 1L, switchSlotGen)
            assertEquals(switchSlotGen, VoiceMemoPlaybackEngine.currentLoadGenerationForTest())

            // Reset to cold state before end-to-end togglePlay / switch / auto-advance checks.
            AudioBubbleCoordinator.resetForTest()
            VoiceMemoPlaybackEngine.attachCoordinatorHooks()

            // 1. Cold start first click must not drop loadAndPlay result via double generation increment
            //    (previously activeSource evaluated to null, leaving isLoading=true and loadError=null forever).
            VoiceMemoPlaybackEngine.togglePlay(context, src1)
            Shadows.shadowOf(Looper.getMainLooper()).idle()
            assertEquals(src1.memoKey, VoiceMemoPlaybackEngine.state.value.activeKey)
            assertFalse(VoiceMemoPlaybackEngine.state.value.isLoading)
            assertEquals("Unable to load audio", VoiceMemoPlaybackEngine.state.value.loadError)

            // 2. Switching to another voice memo settles cleanly on the first tap (no stuck spinner).
            VoiceMemoPlaybackEngine.togglePlay(context, src2)
            Shadows.shadowOf(Looper.getMainLooper()).idle()
            assertEquals(src2.memoKey, VoiceMemoPlaybackEngine.state.value.activeKey)
            assertFalse(VoiceMemoPlaybackEngine.state.value.isLoading)
            assertEquals("Unable to load audio", VoiceMemoPlaybackEngine.state.value.loadError)

            // 3. Auto-advance from src1 -> src2 (switching = true) settles cleanly instead of getting stuck loading.
            VoiceMemoPlaybackEngine.updatePlaylistSources(context, "bot-1", listOf(src1, src2))
            AudioBubbleCoordinator.updatePlaylistOrder(
                agentId = "bot-1",
                orderedMemos = listOf(src1.memoKey to "e1", src2.memoKey to "e2")
            )
            AudioBubbleCoordinator.setAutoAdvanceEnabled(true)
            VoiceMemoPlaybackEngine.prepareActiveSlot(src1, waiting = false, loading = false)
            AudioBubbleCoordinator.activate(src1.memoKey)
            assertTrue(AudioBubbleCoordinator.onPlaybackEnded(src1.memoKey))
            Shadows.shadowOf(Looper.getMainLooper()).idle()
            assertEquals(src2.memoKey, VoiceMemoPlaybackEngine.state.value.activeKey)
            assertFalse(VoiceMemoPlaybackEngine.state.value.isLoading)
            assertEquals("Unable to load audio", VoiceMemoPlaybackEngine.state.value.loadError)

            // 4. Tapping the active memo while loading cancels loading cleanly and advances generation.
            AudioBubbleCoordinator.activate(src1.memoKey)
            val loadGen = VoiceMemoPlaybackEngine.prepareActiveSlot(
                src1,
                waiting = false,
                loading = true,
                bumpGeneration = true
            )
            assertTrue(VoiceMemoPlaybackEngine.state.value.isLoading)
            VoiceMemoPlaybackEngine.togglePlay(context, src1)
            assertFalse(VoiceMemoPlaybackEngine.state.value.isLoading)
            assertNull(AudioBubbleCoordinator.activeMemoKey.value)
            assertTrue(VoiceMemoPlaybackEngine.currentLoadGenerationForTest() > loadGen)
        } finally {
            VoiceMemoPlaybackEngine.resetForTest()
        }
    }
}
