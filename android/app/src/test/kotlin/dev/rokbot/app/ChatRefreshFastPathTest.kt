package dev.rokbot.app

import dev.rokbot.app.data.model.TranscriptEntry
import dev.rokbot.app.data.model.TranscriptWindowResponse
import dev.rokbot.app.data.remote.HostHttpException
import dev.rokbot.app.data.repo.removeCachedTranscriptEntries
import dev.rokbot.app.data.repo.shouldFallbackTranscriptRpc
import dev.rokbot.app.data.repo.upsertCachedTranscriptEntry
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.IOException
import java.net.SocketTimeoutException

class ChatRefreshFastPathTest {

    @Test
    fun upsertCachedTranscriptEntry_appendsSortsUpdatesCapsAndIgnoresLocal() {
        val e1 = TranscriptEntry(id = "e1", kind = "message", seq = 1L, timestampMs = 100L, role = "assistant", text = "first")
        val e2 = TranscriptEntry(id = "e2", kind = "message", seq = 2L, timestampMs = 200L, role = "assistant", text = "second")
        val e1Updated = e1.copy(text = "first-edited")
        val local = TranscriptEntry(id = "local-1", kind = "message", seq = 99L, timestampMs = 999L, role = "user", text = "optimistic")

        var list = emptyList<TranscriptEntry>()
        list = upsertCachedTranscriptEntry(list, e2, maxEntries = 2)
        list = upsertCachedTranscriptEntry(list, e1, maxEntries = 2)
        assertEquals(listOf("e1", "e2"), list.map { it.id })

        list = upsertCachedTranscriptEntry(list, e1Updated, maxEntries = 2)
        assertEquals("first-edited", list.first().text)

        list = upsertCachedTranscriptEntry(list, local, maxEntries = 2)
        assertEquals(listOf("e1", "e2"), list.map { it.id })

        val e3 = TranscriptEntry(id = "e3", kind = "message", seq = 3L, timestampMs = 300L, role = "assistant", text = "third")
        list = upsertCachedTranscriptEntry(list, e3, maxEntries = 2)
        assertEquals(listOf("e2", "e3"), list.map { it.id })
    }

    @Test
    fun removeCachedTranscriptEntries_dropsMatchingIdsOnly() {
        val e1 = TranscriptEntry(id = "e1", kind = "message", seq = 1L, timestampMs = 100L)
        val e2 = TranscriptEntry(id = "e2", kind = "message", seq = 2L, timestampMs = 200L)
        val result = removeCachedTranscriptEntries(listOf(e1, e2), listOf("e1", "missing"))
        assertEquals(listOf("e2"), result.map { it.id })
    }

    @Test
    fun shouldFallbackTranscriptRpc_skipsWaterfallOnTransportErrors() {
        assertFalse(
            shouldFallbackTranscriptRpc(
                err = SocketTimeoutException("timeout"),
                window = null,
                expectsHistory = true,
                isUnsupported = false
            )
        )
        assertFalse(
            shouldFallbackTranscriptRpc(
                err = IOException("connection reset"),
                window = null,
                expectsHistory = true,
                isUnsupported = false
            )
        )
        assertTrue(
            shouldFallbackTranscriptRpc(
                err = HostHttpException(404, "unknown gateway method"),
                window = null,
                expectsHistory = true,
                isUnsupported = true
            )
        )
        assertTrue(
            shouldFallbackTranscriptRpc(
                err = null,
                window = TranscriptWindowResponse(entries = emptyList()),
                expectsHistory = true,
                isUnsupported = false
            )
        )
        assertFalse(
            shouldFallbackTranscriptRpc(
                err = null,
                window = TranscriptWindowResponse(entries = emptyList()),
                expectsHistory = false,
                isUnsupported = false
            )
        )
    }
}
