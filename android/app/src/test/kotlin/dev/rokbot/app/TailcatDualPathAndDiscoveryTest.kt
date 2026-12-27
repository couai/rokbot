package dev.rokbot.app

import dev.rokbot.app.data.model.ConnectStatusResponse
import dev.rokbot.app.data.model.TailcatClientSummary
import dev.rokbot.app.data.remote.HostEventDecoder
import dev.rokbot.app.ui.pairing.ConnectQrParser
import kotlinx.serialization.decodeFromString
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class TailcatDualPathAndDiscoveryTest {

    @Test
    fun connectStatusDecodesTailcatSummaryWhenPresent() {
        val raw = """
            {
              "deviceId": "dev-1",
              "connected": true,
              "needsModel": false,
              "tailcat": {
                "enabled": true,
                "link": "tailcat://connect/tc${"a".repeat(42)}?port=8000",
                "state": "ready",
                "external": true
              }
            }
        """.trimIndent()
        val parsed = HostEventDecoder.json.decodeFromString<ConnectStatusResponse>(raw)
        assertNotNull(parsed.tailcat)
        assertTrue(parsed.tailcat!!.enabled)
        assertEquals("tailcat://connect/tc${"a".repeat(42)}?port=8000", parsed.tailcat!!.link)
        assertEquals("ready", parsed.tailcat!!.state)
        assertTrue(parsed.tailcat!!.external)
    }

    @Test
    fun connectStatusDefaultsTailcatToNullForLegacyHost() {
        val raw = """{"deviceId":"dev-2","connected":true,"needsModel":true}"""
        val parsed = HostEventDecoder.json.decodeFromString<ConnectStatusResponse>(raw)
        assertNull(parsed.tailcat)
        assertTrue(parsed.needsModel)
    }

    @Test
    fun connectStatusDecodesDisabledTailcatSummary() {
        val raw = """
            {
              "deviceId": "dev-3",
              "connected": true,
              "tailcat": {
                "enabled": false
              }
            }
        """.trimIndent()
        val parsed = HostEventDecoder.json.decodeFromString<ConnectStatusResponse>(raw)
        assertEquals(TailcatClientSummary(enabled = false, link = null, state = null, external = false), parsed.tailcat)
        assertFalse(parsed.tailcat!!.enabled)
    }

    @Test
    fun qrParserPreservesTailcatAlongsidePublicUrl() {
        val tc = "tailcat://connect/tc${"b".repeat(42)}?port=8000"
        val uri = "rokbot-local://connect?url=https%3A%2F%2Fprokbot.cosfoc.com&tailcat=${java.net.URLEncoder.encode(tc, "UTF-8")}"
        val parsed = ConnectQrParser.parse(uri)
        assertNotNull(parsed)
        assertEquals("https://prokbot.cosfoc.com", ConnectQrParser.choosePreferredHost(parsed!!))
        assertEquals(tc, parsed.tailcat)
    }
}
