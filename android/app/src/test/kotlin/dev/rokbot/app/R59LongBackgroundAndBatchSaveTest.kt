package dev.rokbot.app

import dev.rokbot.app.data.remote.HostApiService
import dev.rokbot.app.data.remote.SSE_HEADER_TIMEOUT_MS
import dev.rokbot.app.data.remote.SSE_READ_TIMEOUT_SECONDS
import dev.rokbot.app.data.repo.LONG_BACKGROUND_THRESHOLD_MS
import dev.rokbot.app.data.repo.isLongBackgroundResume
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.EOFException
import java.net.SocketException

class R59LongBackgroundAndBatchSaveTest {

    @Test
    fun isLongBackgroundResume_detectsThresholdAccurately() {
        assertEquals(30_000L, LONG_BACKGROUND_THRESHOLD_MS)
        assertFalse(isLongBackgroundResume(0L, 60_000L))
        assertFalse(isLongBackgroundResume(10_000L, 10_000L + LONG_BACKGROUND_THRESHOLD_MS - 1L))
        assertTrue(isLongBackgroundResume(10_000L, 10_000L + LONG_BACKGROUND_THRESHOLD_MS))
        assertTrue(isLongBackgroundResume(10_000L, 10_000L + 120_000L))
    }

    @Test
    fun sseTimeouts_areBoundedAgainstHalfOpenSockets() {
        assertTrue(SSE_HEADER_TIMEOUT_MS in 2_000L..10_000L)
        assertTrue(SSE_READ_TIMEOUT_SECONDS in 30L..90L)
    }

    @Test
    fun bootstrapReads_areRetrySafeOnTransportErrors() {
        assertTrue(HostApiService.isSafeToRetryOnTransportFailure("POST", "/api/listAgents", SocketException("reset")))
        assertTrue(HostApiService.isSafeToRetryOnTransportFailure("POST", "/api/getHostSettings", EOFException("eof")))
        assertTrue(HostApiService.isSafeToRetryOnTransportFailure("GET", "/connect/status", EOFException("eof")))
        assertTrue(HostApiService.isSafeToRetryOnTransportFailure("GET", "/health", SocketException("closed")))
    }
}
