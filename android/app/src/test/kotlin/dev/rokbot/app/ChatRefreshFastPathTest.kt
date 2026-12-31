package dev.rokbot.app

import dev.rokbot.app.data.model.TranscriptEntry
import dev.rokbot.app.data.model.TranscriptWindowResponse
import dev.rokbot.app.data.remote.HostHttpException
import dev.rokbot.app.data.remote.decodeSendPromptResponseLenient
import dev.rokbot.app.data.repo.applyDeleteRollback
import dev.rokbot.app.data.repo.mergeRefreshedTranscriptWindow
import dev.rokbot.app.data.repo.prepareDeleteRollback
import dev.rokbot.app.data.repo.removeCachedTranscriptEntries
import dev.rokbot.app.data.repo.shouldFallbackTranscriptRpc
import dev.rokbot.app.data.repo.shouldReconcileOptimisticEntry
import dev.rokbot.app.data.repo.sortTranscriptEntries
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

    @Test
    fun decodeSendPromptResponseLenient_skipsMalformedEntriesWithoutFailing200() {
        val raw = """
            {"accepted":true,"entries":[
              {"kind":"message","id":"e1","seq":1,"timestampMs":1000,"role":"user","content":"hi","clientNonce":"n1"},
              42,
              null,
              {"kind":"user-attachment","id":"att-1","seq":2,"timestampMs":1001,"file_path":"/tmp/a","file_name":"a.txt","clientNonce":"n1"}
            ]}
        """.trimIndent()
        val decoded = decodeSendPromptResponseLenient(raw)
        assertTrue(decoded.accepted)
        assertEquals(listOf("e1", "att-1"), decoded.entries.map { it.id })
    }

    @Test
    fun decodeSendPromptResponseLenient_acceptanceStatusFallsBackToUnaccepted() {
        val malformed = listOf(
            "",
            "   ",
            "<html><body>proxy error</body></html>",
            "true",
            "[1,2,3]",
            "{}",
            """{"entries":[]}""",
            """{"accepted":{"nested":true}}"""
        )
        malformed.forEach { raw ->
            val decoded = decodeSendPromptResponseLenient(raw, defaultAccepted = false)
            assertFalse("expected unaccepted for raw=$raw", decoded.accepted)
            assertTrue("expected no entries for raw=$raw", decoded.entries.isEmpty())
        }

        val accepted = decodeSendPromptResponseLenient(
            """{"accepted":true,"entries":[{"kind":"message","id":"e1","seq":1,"timestampMs":1000,"role":"user","content":"hi","clientNonce":"n1"}]}""",
            defaultAccepted = false
        )
        assertTrue(accepted.accepted)
        assertEquals(listOf("e1"), accepted.entries.map { it.id })

        val explicitFalse = decodeSendPromptResponseLenient("""{"accepted":false}""", defaultAccepted = true)
        assertFalse(explicitFalse.accepted)
    }

    @Test
    fun decodeSendPromptResponseLenient_sendPromptDefaultStaysLenient() {
        listOf("", "<html>proxy 200</html>", "[]", "{}", """{"entries":[]}""").forEach { raw ->
            val decoded = decodeSendPromptResponseLenient(raw)
            assertTrue("expected accepted by default for raw=$raw", decoded.accepted)
        }
        assertTrue(decodeSendPromptResponseLenient("""{"accepted":true}""", defaultAccepted = true).accepted)
    }

    @Test
    fun shouldReconcileOptimisticEntry_requiresMessageForTextAndAllowsAttachmentForPureAttachment() {
        val textLocal = TranscriptEntry(
            kind = "message", id = "local-1", seq = 0L, timestampMs = 1000L,
            role = "user", content = "hello", clientNonce = "n1"
        )
        val attachment = TranscriptEntry(
            kind = "user-attachment", id = "att-1", seq = 1L, timestampMs = 1000L, clientNonce = "n1"
        )
        val userMessage = TranscriptEntry(
            kind = "message", id = "u-1", seq = 2L, timestampMs = 1001L, role = "user", content = "hello", clientNonce = "n1"
        )
        assertFalse(shouldReconcileOptimisticEntry(textLocal, attachment))
        assertTrue(shouldReconcileOptimisticEntry(textLocal, userMessage))

        val pureAttachmentLocal = textLocal.copy(content = "", attachments = emptyList())
        assertTrue(shouldReconcileOptimisticEntry(pureAttachmentLocal, attachment))
        assertTrue(shouldReconcileOptimisticEntry(pureAttachmentLocal, userMessage))
        assertFalse(shouldReconcileOptimisticEntry(textLocal, userMessage.copy(clientNonce = "other")))
    }

    @Test
    fun sortTranscriptEntries_placesOptimisticUserBubbleByTimestampAndKeepsVcallOrder() {
        val serverUser = TranscriptEntry(kind = "message", id = "s1", seq = 1L, timestampMs = 1000L, role = "user", content = "a")
        val bot = TranscriptEntry(kind = "message", id = "s2", seq = 2L, timestampMs = 2000L, role = "assistant", content = "b")
        val local = TranscriptEntry(kind = "message", id = "local-1", seq = 0L, timestampMs = 1500L, role = "user", content = "pending")
        val coldLocal = TranscriptEntry(kind = "message", id = "local-2", seq = 0L, timestampMs = 5000L, role = "user", content = "cold")
        val sameMsLocal = TranscriptEntry(kind = "message", id = "local-3", seq = 0L, timestampMs = 2000L, role = "user", content = "same")
        val vcall = TranscriptEntry(kind = "voice-call", id = "local-vcall-1", seq = 5L, timestampMs = 500L, clientNonce = "call")

        val mid = sortTranscriptEntries(listOf(bot, local, serverUser))
        assertEquals(listOf("s1", "local-1", "s2"), mid.map { it.id })

        val cold = sortTranscriptEntries(listOf(bot, serverUser, coldLocal))
        assertEquals(listOf("s1", "s2", "local-2"), cold.map { it.id })

        val sameMs = sortTranscriptEntries(listOf(serverUser, bot, sameMsLocal))
        assertEquals(listOf("s1", "local-3", "s2"), sameMs.map { it.id })

        val withVcall = sortTranscriptEntries(listOf(bot, vcall, serverUser))
        assertEquals(listOf("s1", "s2", "local-vcall-1"), withVcall.map { it.id })
    }

    @Test
    fun mergeRefreshedTranscriptWindow_doesNotReconcileTextBubbleOnAttachmentFirstArrival() {
        val local = TranscriptEntry(
            kind = "message", id = "local-1", seq = 0L, timestampMs = 1500L,
            role = "user", content = "hello", clientNonce = "n1"
        )
        val attachment = TranscriptEntry(
            kind = "user-attachment", id = "att-1", seq = 3L, timestampMs = 1400L, clientNonce = "n1"
        )
        val (partial, _) = mergeRefreshedTranscriptWindow(
            existingEntries = listOf(local),
            freshWindowEntries = listOf(attachment),
            existingNextBeforeSeq = null,
            freshNextBeforeSeq = null,
            fetchStartRevision = 1L,
            entryRevisions = mapOf("local-1" to 2L),
            removedRevisions = emptyMap(),
            inFlightNonces = emptySet()
        )
        assertEquals(listOf("att-1", "local-1"), partial.map { it.id })

        val message = TranscriptEntry(
            kind = "message", id = "u-1", seq = 4L, timestampMs = 1501L,
            role = "user", content = "hello", clientNonce = "n1"
        )
        val (reconciled, _) = mergeRefreshedTranscriptWindow(
            existingEntries = listOf(local),
            freshWindowEntries = listOf(attachment, message),
            existingNextBeforeSeq = null,
            freshNextBeforeSeq = null,
            fetchStartRevision = 1L,
            entryRevisions = mapOf("local-1" to 2L)
        )
        assertEquals(listOf("att-1", "u-1"), reconciled.map { it.id })
    }

    @Test
    fun deleteMessagesRollback_isolatesCrossChatAndPreservesNewerEntriesInSameChat() {
        val s1 = TranscriptEntry(kind = "message", id = "s1", seq = 1L, timestampMs = 1000L, role = "user", content = "one")
        val s2 = TranscriptEntry(kind = "message", id = "s2", seq = 2L, timestampMs = 2000L, role = "assistant", content = "new")
        val local1 = TranscriptEntry(
            kind = "message", id = "local-1", seq = 0L, timestampMs = 1500L,
            role = "user", content = "pending", clientNonce = "n1"
        )
        val b1 = TranscriptEntry(kind = "message", id = "b1", seq = 1L, timestampMs = 3000L, role = "assistant", content = "b")
        val pendingA = linkedMapOf("s1" to s1, "local-1" to local1)
        val tableA = hashMapOf("a" to linkedMapOf("local-1" to local1))
        val plan = prepareDeleteRollback("a", listOf("s1", "local-1"), "a", pendingA, tableA)
        assertTrue(pendingA.isEmpty())
        assertFalse(tableA["a"]?.containsKey("local-1") == true)

        val pendingB = linkedMapOf("b1" to b1)
        val cache = hashMapOf<String, List<TranscriptEntry>>()
        val outcome = applyDeleteRollback(plan, "b", pendingB, tableA, cache)
        assertEquals(emptyList<String>(), outcome.restoredActiveIds)
        assertEquals(listOf("b1"), pendingB.keys.toList())
        assertFalse(pendingB.containsKey("s1") || pendingB.containsKey("local-1"))
        assertTrue(tableA["a"]!!.containsKey("local-1"))
        assertEquals(listOf("s1"), cache["a"]!!.map { it.id })
        assertEquals(listOf("s1"), outcome.inactiveTail!!.map { it.id })

        val pendingSame = linkedMapOf("s2" to s2)
        val tableSame = hashMapOf<String, LinkedHashMap<String, TranscriptEntry>>()
        val planSame = prepareDeleteRollback("a", listOf("s1", "local-1"), "a", linkedMapOf("s1" to s1, "s2" to s2, "local-1" to local1), tableSame)
        val outcomeSame = applyDeleteRollback(
            planSame, "a", pendingSame, tableSame, hashMapOf()
        )
        assertEquals(setOf("s1", "local-1"), pendingSame.keys.filter { it in setOf("s1", "local-1") }.toSet())
        assertTrue(pendingSame.containsKey("s2"))
        assertEquals(listOf("s2", "s1", "local-1"), pendingSame.keys.toList())
        assertEquals(setOf("s1", "local-1"), outcomeSame.restoredActiveIds.toSet())
        assertTrue(tableSame["a"]!!.containsKey("local-1"))
    }
}
