package dev.rokbot.app

import com.google.zxing.BarcodeFormat
import com.google.zxing.qrcode.QRCodeWriter
import dev.rokbot.app.ui.pairing.ConnectQrParser
import dev.rokbot.app.ui.pairing.QrCodeDecoder
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ConnectQrParserTest {
    @Test
    fun parsesRokbotConnectUriWithTailcatAndUsername() {
        val raw = "rokbot://connect?url=https%3A%2F%2Fprokbot.cosfoc.com&username=alice&tailcat=tailcat%3A%2F%2Fconnect%2FtcNode123456789012345678901234567890"
        val parsed = ConnectQrParser.parse(raw)
        assertNotNull(parsed)
        assertEquals("https://prokbot.cosfoc.com", parsed!!.url)
        assertEquals("alice", parsed.username)
        assertEquals("tailcat://connect/tcNode123456789012345678901234567890", parsed.tailcat)
        assertEquals("https://prokbot.cosfoc.com", ConnectQrParser.choosePreferredHost(parsed))
    }

    @Test
    fun prefersTailcatWhenUrlIsLoopback() {
        val raw = "rokbot-local://connect?url=http%3A%2F%2F127.0.0.1%3A8000&tailcat=tailcat%3A%2F%2Fconnect%2FtcLoopbackNode12345678901234567890&username=admin"
        val parsed = ConnectQrParser.parse(raw)
        assertNotNull(parsed)
        assertEquals("tailcat://connect/tcLoopbackNode12345678901234567890", ConnectQrParser.choosePreferredHost(parsed!!))
    }

    @Test
    fun parsesRawTailcatLink() {
        val tc = "tailcat://connect/tcRawNode123456789012345678901234567890"
        val parsed = ConnectQrParser.parse(tc)
        assertNotNull(parsed)
        assertEquals(tc, parsed!!.tailcat)
        assertEquals(tc, ConnectQrParser.choosePreferredHost(parsed))
    }

    @Test
    fun normalizesRawHostAdminAndWebUrlsToOrigin() {
        val admin = ConnectQrParser.parse("https://prokbot.cosfoc.com/admin/#/overview")
        assertNotNull(admin)
        assertEquals("https://prokbot.cosfoc.com", admin!!.url)

        val web = ConnectQrParser.parse("http://192.168.1.10:8000/web/login?foo=bar")
        assertNotNull(web)
        assertEquals("http://192.168.1.10:8000", web!!.url)
    }

    @Test
    fun parsesJsonConnectPayloadAndRejectsInvalidStrings() {
        val json = """{"hostUrl":"https://demo.rokbot.dev/admin","user":"bob","password":"secret","auto":1}"""
        val parsed = ConnectQrParser.parse(json)
        assertNotNull(parsed)
        assertEquals("https://demo.rokbot.dev", parsed!!.url)
        assertEquals("bob", parsed.username)
        assertEquals("secret", parsed.password)
        assertTrue(parsed.autoPair)

        assertNull(ConnectQrParser.parse(""))
        assertNull(ConnectQrParser.parse("hello world"))
        assertNull(ConnectQrParser.parse("{}"))
    }

    @Test
    fun roundTripsQrCodeThroughZxingYuvDecoder() {
        val payload = "rokbot://connect?url=https%3A%2F%2Fprokbot.cosfoc.com&username=admin"
        val size = 256
        val matrix = QRCodeWriter().encode(payload, BarcodeFormat.QR_CODE, size, size)
        val yPlane = ByteArray(size * size)
        for (y in 0 until size) {
            for (x in 0 until size) {
                yPlane[y * size + x] = if (matrix.get(x, y)) 0x00.toByte() else 0xFF.toByte()
            }
        }
        val decoded = QrCodeDecoder.decodeYuv(yPlane, size, size, size)
        assertEquals(payload, decoded)
    }
}
