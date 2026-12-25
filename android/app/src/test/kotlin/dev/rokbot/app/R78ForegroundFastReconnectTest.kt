package dev.rokbot.app

import dev.rokbot.app.data.remote.StreamConnectionState
import dev.rokbot.app.data.remote.awaitBackoffOrWakeSeq
import dev.rokbot.app.data.remote.isIntentionalWake
import dev.rokbot.app.data.repo.computeOptimisticLocalStatus
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class R78ForegroundFastReconnectTest {

    @Test
    fun `isIntentionalWake distinguishes wake bump from genuine drop`() {
        assertFalse(isIntentionalWake(seenSeq = 3L, currentSeq = 3L))
        assertTrue(isIntentionalWake(seenSeq = 3L, currentSeq = 4L))
        assertTrue(isIntentionalWake(seenSeq = 0L, currentSeq = 1L))
    }

    @Test
    fun `awaitBackoffOrWakeSeq returns immediately when wake happened before awaiting`() = runBlocking {
        val wakeSeq = MutableStateFlow(5L)
        val startMs = System.nanoTime()
        val woken = awaitBackoffOrWakeSeq(delayMs = 5_000L, seqFlow = wakeSeq, seenSeq = 4L)
        val elapsedMs = (System.nanoTime() - startMs) / 1_000_000L
        assertTrue(woken)
        assertTrue("Expected immediate wake, got ${elapsedMs}ms", elapsedMs < 250L)
    }

    @Test
    fun `awaitBackoffOrWakeSeq wakes mid-sleep immediately on sequence bump`() = runBlocking {
        val wakeSeq = MutableStateFlow(10L)
        val startMs = System.nanoTime()
        val bumper = launch(Dispatchers.Default) {
            delay(40L)
            wakeSeq.value = 11L
        }
        val woken = awaitBackoffOrWakeSeq(delayMs = 5_000L, seqFlow = wakeSeq, seenSeq = 10L)
        bumper.join()
        val elapsedMs = (System.nanoTime() - startMs) / 1_000_000L
        assertTrue(woken)
        assertTrue("Expected fast mid-sleep wake, got ${elapsedMs}ms", elapsedMs < 500L)
    }

    @Test
    fun `awaitBackoffOrWakeSeq returns false when delay elapses with no wake`() = runBlocking {
        val wakeSeq = MutableStateFlow(7L)
        val woken = awaitBackoffOrWakeSeq(delayMs = 30L, seqFlow = wakeSeq, seenSeq = 7L)
        assertFalse(woken)
    }

    @Test
    fun `computeOptimisticLocalStatus stays sending during transient reconnect`() {
        assertEquals("sending", computeOptimisticLocalStatus(false, StreamConnectionState.CONNECTED))
        assertEquals("sending", computeOptimisticLocalStatus(false, StreamConnectionState.CONNECTING))
        assertEquals("sending", computeOptimisticLocalStatus(false, StreamConnectionState.PAUSED_BACKGROUND))
        assertEquals("sending", computeOptimisticLocalStatus(false, StreamConnectionState.RECONNECTING))

        assertEquals("queued", computeOptimisticLocalStatus(false, StreamConnectionState.DISCONNECTED))
        assertEquals("queued", computeOptimisticLocalStatus(true, StreamConnectionState.CONNECTED))
        assertEquals("queued", computeOptimisticLocalStatus(true, StreamConnectionState.CONNECTING))
    }
}
