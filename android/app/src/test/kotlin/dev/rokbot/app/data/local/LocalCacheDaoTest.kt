package dev.rokbot.app.data.local

import android.content.Context
import androidx.room.Room
import androidx.test.core.app.ApplicationProvider
import kotlinx.coroutines.test.runTest
import org.junit.After
import org.junit.Assert.*
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class LocalCacheDaoTest {
    private lateinit var db: LocalCacheDb

    @Before
    fun setUp() {
        val ctx = ApplicationProvider.getApplicationContext<Context>()
        db = Room.inMemoryDatabaseBuilder(ctx, LocalCacheDb::class.java)
            .allowMainThreadQueries()
            .build()
    }

    @After
    fun tearDown() {
        db.close()
    }

    @Test
    fun hostIdIsDeterministic16Hex() {
        val id1 = HostKeyHelper.hostId("http://127.0.0.1:18990", "dev-1")
        val id2 = HostKeyHelper.hostId("http://127.0.0.1:18990", "dev-1")
        val id3 = HostKeyHelper.hostId("http://127.0.0.1:18990", "dev-2")
        assertEquals(16, id1.length)
        assertEquals(id1, id2)
        assertNotEquals(id1, id3)
    }

    @Test
    fun snapshotDraftOutboxAndSectionDaosWork() = runTest {
        val hostId = "abc123"
        db.homeSnapshotDao().upsertSnapshot(
            HomeSnapshotEntity(hostId, "[]", "{}", "Alice", null, 1000L)
        )
        val snap = db.homeSnapshotDao().getSnapshot(hostId)
        assertEquals("Alice", snap?.profileName)

        val draftKey = HostKeyHelper.scopedKey(hostId, "bot-1")
        db.draftDao().upsertDraft(DraftEntity(draftKey, hostId, "bot-1", "hello draft", "e1", "quote", "[]", 2000L))
        assertEquals("hello draft", db.draftDao().getDraft(draftKey)?.text)
        db.draftDao().deleteDraft(draftKey)
        assertNull(db.draftDao().getDraft(draftKey))

        db.outboxDao().upsertItem(
            OutboxItemEntity("o2", hostId, "bot-1", "n2", "second", "[]", "[]", "[]", 0, 0L, null, false, 200L, replyTo = "entry-orig-2")
        )
        db.outboxDao().upsertItem(
            OutboxItemEntity("o1", hostId, "bot-1", "n1", "first", "[]", "[]", "[]", 0, 0L, null, false, 100L)
        )
        val queue = db.outboxDao().getOutboxForAgent(hostId, "bot-1")
        assertEquals(listOf("o1", "o2"), queue.map { it.id })
        assertNull(queue[0].replyTo)
        assertEquals("entry-orig-2", queue[1].replyTo)

        db.sectionCollapseDao().upsertSection(SectionCollapseEntity("$hostId:read", hostId, "read", true))
        assertTrue(db.sectionCollapseDao().getSections(hostId).first().collapsed)
    }

    @Test
    fun transcriptCachePrunesTo30LruChats() = runTest {
        val hostId = "h1"
        for (i in 1..35) {
            db.transcriptCacheDao().upsertTranscript(
                CachedTranscriptEntity("$hostId:a$i", hostId, "a$i", "[]", i.toLong() * 10L)
            )
        }
        db.transcriptCacheDao().pruneLru(hostId)
        assertNull(db.transcriptCacheDao().getTranscript("$hostId:a1"))
        assertNull(db.transcriptCacheDao().getTranscript("$hostId:a5"))
        assertNotNull(db.transcriptCacheDao().getTranscript("$hostId:a6"))
        assertNotNull(db.transcriptCacheDao().getTranscript("$hostId:a35"))
    }
}
