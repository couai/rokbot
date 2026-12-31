package dev.rokbot.app

import dev.rokbot.app.ui.plugins.WebViewDownloadHelper
import dev.rokbot.app.ui.plugins.isAllowedWorkbenchNavigation
import dev.rokbot.app.ui.plugins.resolvePostMessageTargetOrigin
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.nio.charset.StandardCharsets
import java.util.Base64

class WorkbenchWebViewHardeningTest {

    @Test
    fun `workbench navigation allows only paired host origin and about blank`() {
        val gateway = "https://hub.rokbot.dev"
        assertTrue(isAllowedWorkbenchNavigation("https://hub.rokbot.dev/plugins/agy-remote/", gateway))
        assertTrue(isAllowedWorkbenchNavigation("https://hub.rokbot.dev:443/plugins/coding-workbench/", gateway))
        assertTrue(isAllowedWorkbenchNavigation("about:blank", gateway))

        assertFalse(isAllowedWorkbenchNavigation("https://evil.example/phish", gateway))
        assertFalse(isAllowedWorkbenchNavigation("http://hub.rokbot.dev/plugins/agy-remote/", gateway))
        assertFalse(isAllowedWorkbenchNavigation("https://hub.rokbot.dev:8443/plugins/agy-remote/", gateway))
        assertFalse(isAllowedWorkbenchNavigation("javascript:alert(1)", gateway))
        assertFalse(isAllowedWorkbenchNavigation("file:///etc/hosts", gateway))
        assertFalse(isAllowedWorkbenchNavigation("", gateway))
        assertFalse(isAllowedWorkbenchNavigation(null, gateway))
    }

    @Test
    fun `resolvePostMessageTargetOrigin returns exact origin when known`() {
        assertEquals(
            "https://hub.rokbot.dev",
            resolvePostMessageTargetOrigin("https://hub.rokbot.dev:443/plugins/agy-remote/?ticket=abc", "https://fallback.dev")
        )
        assertEquals(
            "http://127.0.0.1:18990",
            resolvePostMessageTargetOrigin("about:blank", "http://127.0.0.1:18990/plugins/coding-workbench/")
        )
        assertEquals(
            "http://192.168.1.50",
            resolvePostMessageTargetOrigin(null, "http://192.168.1.50:80/")
        )
        assertEquals(
            "*",
            resolvePostMessageTargetOrigin(null, null)
        )
    }

    @Test
    fun `estimateBase64DecodedBytes and isDataUrlWithinLimit enforce cap before Base64 decode`() {
        // 12 bytes -> 16 base64 chars
        val twelveBytesB64 = Base64.getEncoder().encodeToString("123456789012".toByteArray(StandardCharsets.UTF_8))
        assertEquals(12L, WebViewDownloadHelper.estimateBase64DecodedBytes(twelveBytesB64, 100L))
        assertTrue(WebViewDownloadHelper.isDataUrlWithinLimit("data:text/plain;base64,$twelveBytesB64", 12L))
        assertFalse(WebViewDownloadHelper.isDataUrlWithinLimit("data:text/plain;base64,$twelveBytesB64", 11L))

        // 13 bytes -> 20 base64 chars with '=='
        val thirteenBytesB64 = Base64.getEncoder().encodeToString("1234567890123".toByteArray(StandardCharsets.UTF_8))
        assertEquals(13L, WebViewDownloadHelper.estimateBase64DecodedBytes(thirteenBytesB64, 100L))
        assertTrue(WebViewDownloadHelper.isDataUrlWithinLimit("data:application/octet-stream;base64,$thirteenBytesB64", 13L))
        assertFalse(WebViewDownloadHelper.isDataUrlWithinLimit("data:application/octet-stream;base64,$thirteenBytesB64", 12L))

        // Whitespace in base64 payload still accounts accurately (12 bytes = 16 base64 chars)
        val withNewlines = "MTIz\n".repeat(4)
        assertTrue(WebViewDownloadHelper.isDataUrlWithinLimit("data:text/plain;base64,$withNewlines", 12L))
        assertFalse(WebViewDownloadHelper.isDataUrlWithinLimit("data:text/plain;base64,$withNewlines", 11L))

        // Grossly oversized encoded payload fails fast without allocating
        val oversized = "A".repeat(128)
        assertFalse(WebViewDownloadHelper.isDataUrlWithinLimit("data:application/octet-stream;base64,$oversized", 16L))

        // Non-base64 data URL cap
        assertTrue(WebViewDownloadHelper.isDataUrlWithinLimit("data:text/plain,hello", 10L))
        assertFalse(WebViewDownloadHelper.isDataUrlWithinLimit("data:text/plain," + "x".repeat(40), 10L))
    }
}
