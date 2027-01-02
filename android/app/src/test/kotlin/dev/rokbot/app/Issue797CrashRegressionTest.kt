package dev.rokbot.app

import android.content.Context
import android.database.sqlite.SQLiteBlobTooBigException
import androidx.room.Room
import androidx.test.core.app.ApplicationProvider
import dev.rokbot.app.data.local.CachedTranscriptEntity
import dev.rokbot.app.data.local.HomeSnapshotEntity
import dev.rokbot.app.data.local.HostKeyHelper
import dev.rokbot.app.data.local.LocalCacheDb
import dev.rokbot.app.data.model.AgentSummary
import dev.rokbot.app.data.model.HostSettings
import dev.rokbot.app.data.model.TranscriptEntry
import dev.rokbot.app.data.remote.HostApiService
import dev.rokbot.app.data.remote.HostEventStream
import dev.rokbot.app.data.repo.ChatRepository
import dev.rokbot.app.data.repo.MAX_ROOM_CACHE_JSON_BYTES
import dev.rokbot.app.data.repo.NormalizedChatItem
import dev.rokbot.app.data.repo.TranscriptNormalizer
import dev.rokbot.app.data.repo.buildBoundedHomeSnapshotEntity
import dev.rokbot.app.data.repo.encodeBoundedTranscriptTailJson
import dev.rokbot.app.ui.chat.ChatRowModel
import dev.rokbot.app.ui.chat.ChatTranscriptLayoutRules
import dev.rokbot.nativeapp.AppContextHolder
import dev.rokbot.nativeapp.Storage
import kotlinx.coroutines.runBlocking
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class Issue797CrashRegressionTest {

    private lateinit var context: Context
    private lateinit var db: LocalCacheDb

    @Before
    fun setUp() {
        context = ApplicationProvider.getApplicationContext()
        runCatching { (context as? RokBotApp)?.eventStream?.stop() }
        context.getSharedPreferences("dev.rokbot.nativeapp.prefs", Context.MODE_PRIVATE).edit().clear().commit()
        context.getSharedPreferences("rokbot_native", Context.MODE_PRIVATE).edit().clear().commit()
        resetCachedToken()
        setAppForegroundCount(1)
        db = Room.inMemoryDatabaseBuilder(context, LocalCacheDb::class.java)
            .allowMainThreadQueries()
            .build()
    }

    @After
    fun tearDown() {
        runCatching { (context as? RokBotApp)?.eventStream?.stop() }
        setAppForegroundCount(0)
        Storage.clearCredentials(context)
        resetCachedToken()
        db.close()
    }

    private fun resetCachedToken() {
        val cipherField = Storage::class.java.getDeclaredField("sCachedTokenCiphertext").apply { isAccessible = true }
        val plainField = Storage::class.java.getDeclaredField("sCachedTokenPlaintext").apply { isAccessible = true }
        cipherField.set(null, null)
        plainField.set(null, null)
    }

    private fun setAppForegroundCount(count: Int) {
        val field = AppContextHolder::class.java.getDeclaredField("sStartedCount").apply { isAccessible = true }
        field.setInt(null, count)
    }

    private fun seedPairedCredentials(gatewayUrl: String, token: String = "token-797-0123456789") {
        val prefs = context.getSharedPreferences("dev.rokbot.nativeapp.prefs", Context.MODE_PRIVATE)
        val fakeCipher = "test-cipher-$token"
        prefs.edit()
            .putString("token", fakeCipher)
            .putString("gatewayUrl", gatewayUrl)
            .putString("deviceId", "dev-797")
            .commit()
        val cipherField = Storage::class.java.getDeclaredField("sCachedTokenCiphertext").apply { isAccessible = true }
        val plainField = Storage::class.java.getDeclaredField("sCachedTokenPlaintext").apply { isAccessible = true }
        cipherField.set(null, fakeCipher)
        plainField.set(null, token)
    }

    @Test
    fun stableTranscriptRowKey_sameFilenameAttachmentsSharingClientNonceRemainUnique() {
        val sharedNonce = "nonce-batch-797"
        val entries = listOf(
            TranscriptEntry(
                kind = "user-attachment",
                id = "att-1",
                seq = 1L,
                timestampMs = 1_000L,
                filePath = "/data/agents/bot/uploads/1/report.pdf",
                fileName = "report.pdf",
                mimeType = "application/pdf",
                clientNonce = sharedNonce,
                batchId = "batch-1"
            ),
            TranscriptEntry(
                kind = "user-attachment",
                id = "att-2",
                seq = 2L,
                timestampMs = 2_000L,
                filePath = "/data/agents/bot/uploads/2/report.pdf",
                fileName = "report.pdf",
                mimeType = "application/pdf",
                clientNonce = sharedNonce,
                batchId = "batch-1"
            )
        )
        val normalized = TranscriptNormalizer.normalizeTranscript(entries)
        assertEquals(2, normalized.size)
        val keys = normalized.map { ChatTranscriptLayoutRules.stableTranscriptRowKey(it) }
        assertEquals(2, keys.distinct().size)
        assertEquals(listOf("uatt:att-1", "uatt:att-2"), keys)
    }

    @Test
    fun ensureUniqueRowKeys_disambiguatesCollisionsAndPreservesUniqueList() {
        val b1 = NormalizedChatItem.MessageBubble(
            entryId = "u-1",
            seq = 1L,
            timestampMs = 1_000L,
            isUser = true,
            content = "first",
            isStreaming = false,
            author = null,
            senderName = null,
            attachments = emptyList(),
            replyTo = null,
            localStatus = null,
            localError = null,
            clientNonce = "dup-nonce"
        )
        val b2 = b1.copy(entryId = "u-2", seq = 2L, content = "second")
        val uniqueRows = listOf<ChatRowModel>(
            ChatRowModel.TimestampHeader(key = "ts_1", label = "10:00"),
            ChatRowModel.EntryRow(item = b1, showGroupAuthor = false)
        )
        assertSame(uniqueRows, ChatTranscriptLayoutRules.ensureUniqueRowKeys(uniqueRows))

        val collidingRows = listOf<ChatRowModel>(
            ChatRowModel.TimestampHeader(key = "ts_dup", label = "10:00"),
            ChatRowModel.EntryRow(item = b1, showGroupAuthor = false),
            ChatRowModel.TimestampHeader(key = "ts_dup", label = "10:05"),
            ChatRowModel.EntryRow(item = b2, showGroupAuthor = false)
        )
        val deduped = ChatTranscriptLayoutRules.ensureUniqueRowKeys(collidingRows)
        val dedupedKeys = deduped.map { it.key }
        assertEquals(dedupedKeys.size, dedupedKeys.distinct().size)
        assertEquals(listOf("ts_dup", "msg-nonce:dup-nonce", "ts_dup#2", "msg:u-2"), dedupedKeys)
    }

    @Test
    fun encodeBoundedTranscriptTailJson_capsUnderBudgetAndHandlesSingleOversizedEntry() {
        val chunk = "A".repeat(40_000)
        val tail = (1..80).map { idx ->
            TranscriptEntry(
                kind = "message",
                id = "big-$idx",
                seq = idx.toLong(),
                timestampMs = idx * 1_000L,
                role = "assistant",
                content = chunk
            )
        }
        val encoded = encodeBoundedTranscriptTailJson(tail, maxUtf8Bytes = MAX_ROOM_CACHE_JSON_BYTES)
        assertNotNull(encoded)
        assertTrue(encoded!!.toByteArray(Charsets.UTF_8).size <= MAX_ROOM_CACHE_JSON_BYTES)
        assertTrue(encoded.contains("big-80"))

        val singleHuge = listOf(
            TranscriptEntry(
                kind = "message",
                id = "huge-1",
                seq = 1L,
                timestampMs = 1_000L,
                role = "assistant",
                content = "B".repeat(MAX_ROOM_CACHE_JSON_BYTES + 10_000)
            )
        )
        assertNull(encodeBoundedTranscriptTailJson(singleHuge, maxUtf8Bytes = MAX_ROOM_CACHE_JSON_BYTES))
    }

    @Test
    fun buildBoundedHomeSnapshotEntity_stripsAvatarsWhenOverBudget() {
        val bigAvatar = "data:image/png;base64," + "X".repeat(800_000)
        val agents = listOf(
            AgentSummary(id = "a1", name = "Bot 1", avatarDataUrl = bigAvatar),
            AgentSummary(id = "a2", name = "Bot 2", avatarDataUrl = bigAvatar)
        )
        val entity = buildBoundedHomeSnapshotEntity(
            hostId = "h1",
            agents = agents,
            hostSettings = HostSettings(),
            profileName = "Demo",
            profileAvatarUrl = bigAvatar,
            savedAt = 1234L,
            maxUtf8Bytes = 100_000
        )
        assertNotNull(entity)
        assertNull(entity!!.profileAvatarUrl)
        assertTrue(!entity.agentsJson.contains(bigAvatar))
    }

    @Test
    fun openChat_and_prewarm_recoverGracefullyWhenRoomTranscriptReadThrowsBlobTooBig() = runBlocking {
        val server = MockWebServer()
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val path = request.path.orEmpty()
                return when {
                    path.startsWith("/api/openAgentWindowed") ||
                        path.startsWith("/api/getAgentTranscriptWindow") ||
                        path.startsWith("/api/getAgentTranscriptTail") ->
                        MockResponse().setResponseCode(200).setBody(
                            """{"entries":[{"kind":"message","id":"srv-1","seq":1,"timestampMs":1000,"role":"assistant","content":"ok"}],"nextBeforeSeq":null,"threadCounts":{}}"""
                        )
                    path.startsWith("/api/listAgents") ->
                        MockResponse().setResponseCode(200).setBody("""{"agents":[]}""")
                    path.startsWith("/api/getHostSettings") ->
                        MockResponse().setResponseCode(200).setBody("{}")
                    else -> MockResponse().setResponseCode(200).setBody("{}")
                }
            }
        }
        server.start()
        val gateway = server.url("").toString().trimEnd('/')
        seedPairedCredentials(gateway)

        val api = HostApiService(context, OkHttpClient())
        val stream = HostEventStream(context, OkHttpClient()) { gateway }
        val throwingDb = object : LocalCacheDb() {
            override fun homeSnapshotDao() = object : dev.rokbot.app.data.local.HomeSnapshotDao {
                override suspend fun getSnapshot(hostId: String): HomeSnapshotEntity? {
                    throw SQLiteBlobTooBigException("Row too big to fit into CursorWindow requiredPos=0, totalRows=1")
                }
                override suspend fun upsertSnapshot(entity: HomeSnapshotEntity) =
                    db.homeSnapshotDao().upsertSnapshot(entity)
                override suspend fun deleteForHost(hostId: String) =
                    db.homeSnapshotDao().deleteForHost(hostId)
            }
            override fun draftDao() = db.draftDao()
            override fun outboxDao() = db.outboxDao()
            override fun sectionCollapseDao() = db.sectionCollapseDao()
            override fun createInvalidationTracker() = db.invalidationTracker
            override fun clearAllTables() = db.clearAllTables()
            override fun transcriptCacheDao() = object : dev.rokbot.app.data.local.TranscriptCacheDao {
                override suspend fun getTranscript(cacheKey: String): CachedTranscriptEntity? {
                    throw SQLiteBlobTooBigException("Row too big to fit into CursorWindow requiredPos=0, totalRows=1")
                }
                override suspend fun upsertTranscript(entity: CachedTranscriptEntity) =
                    db.transcriptCacheDao().upsertTranscript(entity)
                override suspend fun deleteTranscript(cacheKey: String) =
                    db.transcriptCacheDao().deleteTranscript(cacheKey)
                override suspend fun deleteForHost(hostId: String) =
                    db.transcriptCacheDao().deleteForHost(hostId)
                override suspend fun pruneLru(hostId: String) =
                    db.transcriptCacheDao().pruneLru(hostId)
            }
        }
        val repo = ChatRepository(context, api, stream, throwingDb)
        try {
            val hostId = repo.refreshHostId()
            db.homeSnapshotDao().upsertSnapshot(
                HomeSnapshotEntity(
                    hostId = hostId,
                    agentsJson = "[]",
                    hostSettingsJson = "{}",
                    profileName = "Demo",
                    profileAvatarUrl = null,
                    savedAt = 1_000L
                )
            )
            // Must not throw SQLiteBlobTooBigException when reading Home snapshot cache
            repo.loadSnapshotThenRefresh()
            assertNull(db.homeSnapshotDao().getSnapshot(hostId))

            val key = HostKeyHelper.scopedKey(hostId, "bot-big")
            db.transcriptCacheDao().upsertTranscript(
                CachedTranscriptEntity(
                    cacheKey = key,
                    hostId = hostId,
                    agentId = "bot-big",
                    entriesJson = "[]",
                    updatedAt = 1_000L
                )
            )
            // Must not throw SQLiteBlobTooBigException
            val peek = repo.loadPeekPreviewBubbles("bot-big")
            assertTrue(peek.isEmpty())
            assertNull(db.transcriptCacheDao().getTranscript(key))

            repo.openChat("bot-big")
            assertEquals(listOf("srv-1"), repo.chatState.value.entries.map { it.id })
        } finally {
            repo.closeBlockingForTest()
            server.shutdown()
        }
    }
}
