package dev.rokbot.app

import dev.rokbot.app.data.remote.HostApiService
import dev.rokbot.app.data.remote.HostHttpException
import dev.rokbot.app.data.remote.StreamConnectionState
import dev.rokbot.app.data.remote.computeSseReconnectDelayMs
import dev.rokbot.app.data.remote.shouldEmitReconnectingState
import dev.rokbot.app.data.repo.FOREGROUND_OFFLINE_GRACE_MS
import dev.rokbot.app.data.repo.computeEffectiveOfflineState
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.EOFException
import java.net.ConnectException
import java.net.SocketException
import java.net.SocketTimeoutException

class R42ForegroundReconnectTest {

    @Test
    fun `computeEffectiveOfflineState honors foreground resume grace window`() {
        val resumeAt = 10_000L
        assertFalse(computeEffectiveOfflineState(StreamConnectionState.CONNECTED, resumeAt + 20_000L, resumeAt))
        assertFalse(computeEffectiveOfflineState(StreamConnectionState.CONNECTING, resumeAt + 20_000L, resumeAt))
        assertFalse(computeEffectiveOfflineState(StreamConnectionState.PAUSED_BACKGROUND, resumeAt + 20_000L, resumeAt))

        assertFalse(computeEffectiveOfflineState(StreamConnectionState.RECONNECTING, resumeAt + 500L, resumeAt))
        assertFalse(computeEffectiveOfflineState(StreamConnectionState.DISCONNECTED, resumeAt + FOREGROUND_OFFLINE_GRACE_MS - 1L, resumeAt))

        assertTrue(computeEffectiveOfflineState(StreamConnectionState.RECONNECTING, resumeAt + FOREGROUND_OFFLINE_GRACE_MS, resumeAt))
        assertTrue(computeEffectiveOfflineState(StreamConnectionState.DISCONNECTED, resumeAt + 15_000L, resumeAt))
        assertTrue(computeEffectiveOfflineState(StreamConnectionState.RECONNECTING, 50_000L, 0L))
    }

    @Test
    fun `shouldEmitReconnectingState stays connecting on first failure then switches to reconnecting`() {
        assertFalse(shouldEmitReconnectingState(0))
        assertFalse(shouldEmitReconnectingState(1))
        assertTrue(shouldEmitReconnectingState(2))
        assertTrue(shouldEmitReconnectingState(5))
    }

    @Test
    fun `computeSseReconnectDelayMs retries fast on first attempt and caps exponential backoff`() {
        assertEquals(400L, computeSseReconnectDelayMs(1, 1000L, 0.0))
        assertEquals(700L, computeSseReconnectDelayMs(1, 1000L, 1.0))

        assertEquals(500L, computeSseReconnectDelayMs(2, 1000L, 0.0))
        assertEquals(1000L, computeSseReconnectDelayMs(2, 1000L, 1.0))

        val highMin = computeSseReconnectDelayMs(20, 1000L, 0.0)
        val highMax = computeSseReconnectDelayMs(20, 1000L, 1.0)
        assertEquals(15_000L, highMin)
        assertEquals(30_000L, highMax)
    }

    @Test
    fun `isSafeToRetryOnTransportFailure retries idempotent reads and connect errors only`() {
        assertTrue(HostApiService.isSafeToRetryOnTransportFailure("GET", "/local/status", SocketException("reset")))
        assertTrue(HostApiService.isSafeToRetryOnTransportFailure("POST", "/api/listAgents", EOFException("eof")))
        assertTrue(HostApiService.isSafeToRetryOnTransportFailure("POST", "/api/getHostSettings", SocketException("broken pipe")))
        assertTrue(HostApiService.isSafeToRetryOnTransportFailure("POST", "/api/openAgentWindowed", EOFException("eof")))
        assertTrue(HostApiService.isSafeToRetryOnTransportFailure("POST", "/api/searchConversation", SocketTimeoutException("timeout")))
        assertTrue(HostApiService.isSafeToRetryOnTransportFailure("POST", "/api/sendPrompt", ConnectException("refused")))

        assertFalse(HostApiService.isSafeToRetryOnTransportFailure("POST", "/api/sendPrompt", SocketTimeoutException("timeout")))
        assertFalse(HostApiService.isSafeToRetryOnTransportFailure("POST", "/api/sendPrompt", EOFException("eof")))
        assertFalse(HostApiService.isSafeToRetryOnTransportFailure("GET", "/local/status", HostHttpException(401, "Unauthorized")))
    }
}
