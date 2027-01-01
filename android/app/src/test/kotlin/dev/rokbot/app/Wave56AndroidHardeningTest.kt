package dev.rokbot.app

import android.graphics.Bitmap
import dev.rokbot.app.ui.chat.PdfPageHandle
import dev.rokbot.app.ui.chat.PdfRendererHandle
import dev.rokbot.app.ui.chat.SafePdfRendererSession
import dev.rokbot.app.ui.detail.CANVAS_SANDBOX_BASE_URL
import dev.rokbot.app.ui.detail.isAllowedCanvasNavigation
import dev.rokbot.app.ui.detail.isAllowedInlineCanvasResourceUrl
import dev.rokbot.app.ui.detail.wrapCanvasSandboxedHtml
import dev.rokbot.app.ui.plugins.buildWorkbenchTabUrl
import dev.rokbot.app.ui.plugins.stripTicketQueryParam
import dev.rokbot.nativeapp.ComputerViewerActivity
import dev.rokbot.nativeapp.PluginWorkbenchActivity
import dev.rokbot.nativeapp.VncAssetCache
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import java.io.ByteArrayInputStream
import java.io.IOException
import java.io.InputStream
import java.io.SequenceInputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.util.Collections
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class Wave56AndroidHardeningTest {

    // -------------------------------------------------------------------------
    // P1: CanvasScreen sandboxed HTML execution & navigation / resource guards
    // -------------------------------------------------------------------------

    @Test
    fun `P1 canvas sandbox base url uses isolated invalid origin`() {
        assertEquals("https://canvas.rokbot.invalid/", CANVAS_SANDBOX_BASE_URL)
    }

    @Test
    fun `P1 wrapCanvasSandboxedHtml injects strict CSP and strips base and attacker CSP`() {
        val evil = """
            <!doctype html>
            <html>
            <head lang="en">
              <base href="https://evil.example/">
              <meta http-equiv="Content-Security-Policy" content="default-src * 'unsafe-eval'">
              <meta http-equiv="&#67;ontent-Security-Policy" content="connect-src *">
            </head>
            <body><script>window.ok=true;</script></body>
            </html>
        """.trimIndent()

        val wrapped = wrapCanvasSandboxedHtml(evil, isDark = true)
        assertFalse(wrapped.contains("https://evil.example/", ignoreCase = true))
        assertFalse(wrapped.contains("unsafe-eval", ignoreCase = true))
        assertFalse(wrapped.contains("connect-src *", ignoreCase = true))
        assertTrue(wrapped.contains("<meta http-equiv=\"Content-Security-Policy\" content=\""))
        assertTrue(wrapped.contains("default-src 'none'"))
        assertTrue(wrapped.contains("script-src 'unsafe-inline'"))
        assertTrue(wrapped.contains("connect-src 'none'"))
        assertTrue(wrapped.contains("frame-src 'none'"))
        assertTrue(wrapped.contains("form-action 'none'"))
        assertTrue(wrapped.contains("base-uri 'none'"))
        assertTrue(wrapped.contains("color-scheme:dark"))
    }

    @Test
    fun `P1 wrapCanvasSandboxedHtml preserves nonce script-src when script nonce is present`() {
        val framed = "<html><head></head><body><script nonce=\"AbCdEfGh1234\">console.log(1)</script></body></html>"
        val wrapped = wrapCanvasSandboxedHtml(framed, isDark = false)
        assertTrue(wrapped.contains("script-src 'nonce-AbCdEfGh1234'"))
        assertTrue(wrapped.contains("color-scheme:light"))
    }

    @Test
    fun `P1 inline canvas resource and navigation guards reject non-about and non-data URLs`() {
        val gw = "https://hub.rokbot.dev"
        assertTrue(isAllowedInlineCanvasResourceUrl("about:blank"))
        assertTrue(isAllowedInlineCanvasResourceUrl("ABOUT:srcdoc"))
        assertTrue(isAllowedInlineCanvasResourceUrl("data:image/png;base64,AAAA"))
        assertTrue(isAllowedInlineCanvasResourceUrl("DATA:text/plain,hello"))

        assertFalse(isAllowedInlineCanvasResourceUrl(null))
        assertFalse(isAllowedInlineCanvasResourceUrl(""))
        assertFalse(isAllowedInlineCanvasResourceUrl("https://hub.rokbot.dev/api/secret"))
        assertFalse(isAllowedInlineCanvasResourceUrl("http://127.0.0.1:8080/"))
        assertFalse(isAllowedInlineCanvasResourceUrl("file:///etc/passwd"))
        assertFalse(isAllowedInlineCanvasResourceUrl("content://com.android.providers/1"))
        assertFalse(isAllowedInlineCanvasResourceUrl("javascript:alert(1)"))

        // Even gateway URLs must be rejected when rendering inline HTML
        assertFalse(isAllowedCanvasNavigation("https://hub.rokbot.dev/api/secret", gw, null, isInlineHtml = true))
        assertFalse(isAllowedCanvasNavigation("https://canvas.rokbot.invalid/sub", gw, null, isInlineHtml = true))
        assertFalse(isAllowedCanvasNavigation("javascript:alert(1)", gw, null, isInlineHtml = true))
        assertTrue(isAllowedCanvasNavigation("about:blank", gw, null, isInlineHtml = true))
        assertTrue(isAllowedCanvasNavigation("data:text/plain,hi", gw, null, isInlineHtml = true))

        // App-URL mode continues to allow same-origin gateway navigation
        assertTrue(isAllowedCanvasNavigation("https://hub.rokbot.dev/assets/chart.js", gw, null, isInlineHtml = false))
    }

    // -------------------------------------------------------------------------
    // P1: PdfDocumentPreviewer SafePdfRendererSession close race guard
    // -------------------------------------------------------------------------

    @Test
    fun `P1 SafePdfRendererSession synchronizes close against active render and guards closed state`() {
        val renderStarted = CountDownLatch(1)
        val allowRenderFinish = CountDownLatch(1)
        val closedDuringRender = AtomicBoolean(false)
        val rendererClosed = AtomicBoolean(false)
        val openPageCalls = AtomicInteger(0)
        val closeCalls = AtomicInteger(0)

        val handle = object : PdfRendererHandle {
            override val pageCount: Int get() = 3
            override fun openPage(index: Int): PdfPageHandle {
                openPageCalls.incrementAndGet()
                return object : PdfPageHandle {
                    override val width: Int = 540
                    override val height: Int = 720
                    override fun render(bitmap: Bitmap) {
                        renderStarted.countDown()
                        assertTrue(allowRenderFinish.await(5, TimeUnit.SECONDS))
                        if (rendererClosed.get()) {
                            closedDuringRender.set(true)
                        }
                    }
                    override fun close() = Unit
                }
            }
            override fun close() {
                closeCalls.incrementAndGet()
                rendererClosed.set(true)
            }
        }

        val session = SafePdfRendererSession(null, handle)
        assertEquals(3, session.pageCount)

        val pool = Executors.newFixedThreadPool(2)
        try {
            val renderFuture = pool.submit<Bitmap?> { session.renderPage(0) }
            assertTrue(renderStarted.await(5, TimeUnit.SECONDS))

            val closeFinished = CountDownLatch(1)
            val closeFuture = pool.submit {
                session.close()
                closeFinished.countDown()
            }

            // close() must wait for the active render to exit the synchronized lock
            assertFalse(closeFinished.await(150, TimeUnit.MILLISECONDS))
            allowRenderFinish.countDown()

            val rendered = renderFuture.get(5, TimeUnit.SECONDS)
            closeFuture.get(5, TimeUnit.SECONDS)

            assertNotNull(rendered)
            assertFalse(rendered!!.isRecycled)
            assertFalse("Renderer must never close while render() is executing", closedDuringRender.get())
            assertTrue(session.isSessionClosed())
            assertEquals(0, session.pageCount)

            // Subsequent renders and repeated closes are safe no-ops
            val afterCloseOpenCalls = openPageCalls.get()
            assertNull(session.renderPage(1))
            assertEquals(afterCloseOpenCalls, openPageCalls.get())
            session.close()
            assertEquals(1, closeCalls.get())
        } finally {
            pool.shutdownNow()
        }
    }

    // -------------------------------------------------------------------------
    // P2: External ticket query parameter stripping
    // -------------------------------------------------------------------------

    @Test
    fun `P2 stripTicketQueryParam removes ticket in all positions and preserves other params`() {
        assertEquals(
            "https://hub.rokbot.dev/plugins/agy-remote/",
            stripTicketQueryParam("https://hub.rokbot.dev/plugins/agy-remote/?ticket=secret-123")
        )
        assertEquals(
            "https://hub.rokbot.dev/plugins/agy-remote/#section",
            stripTicketQueryParam("https://hub.rokbot.dev/plugins/agy-remote/?ticket=secret-123#section")
        )
        assertEquals(
            "https://hub.rokbot.dev/plugins/agy-remote/?theme=dark&lang=zh",
            stripTicketQueryParam("https://hub.rokbot.dev/plugins/agy-remote/?ticket=secret&theme=dark&lang=zh")
        )
        assertEquals(
            "https://hub.rokbot.dev/plugins/agy-remote/?theme=dark&lang=zh#top",
            stripTicketQueryParam("https://hub.rokbot.dev/plugins/agy-remote/?theme=dark&ticket=secret&lang=zh#top")
        )
        assertEquals(
            "https://hub.rokbot.dev/plugins/agy-remote/?theme=dark&lang=zh",
            stripTicketQueryParam("https://hub.rokbot.dev/plugins/agy-remote/?theme=dark&lang=zh&TICKET=upper&%74icket=encoded")
        )
        assertEquals(
            "https://hub.rokbot.dev/plugins/agy-remote/?a=hello%20world",
            stripTicketQueryParam("https://hub.rokbot.dev/plugins/agy-remote/?a=hello%20world")
        )
    }

    @Test
    fun `P2 buildWorkbenchTabUrl omits ticket when ticket is null`() {
        val url = buildWorkbenchTabUrl(
            baseGatewayUrl = "https://hub.rokbot.dev",
            pluginId = "agy-remote",
            tabBasePath = "/plugins/agy-remote/",
            ticketUrl = null,
            ticket = null,
            themeParam = "dark",
            langParam = "en"
        )
        assertNotNull(url)
        assertFalse(url!!.contains("ticket="))
        assertTrue(url.contains("theme=dark"))
    }

    // -------------------------------------------------------------------------
    // P2: Bounded VNC chunked/body/header reads & VncAssetCache validation
    // -------------------------------------------------------------------------

    @Test
    fun `P2 ComputerViewerActivity readChunkedBody enforces bounds and rejects negative or malformed chunks`() {
        // Negative chunk size
        assertThrows(IOException::class.java) {
            ComputerViewerActivity.readChunkedBody("-1\r\n0\r\n\r\n".byteInputStream(Charsets.ISO_8859_1))
        }
        // Plus-prefixed chunk size
        assertThrows(IOException::class.java) {
            ComputerViewerActivity.readChunkedBody("+3\r\nabc\r\n0\r\n\r\n".byteInputStream(Charsets.ISO_8859_1))
        }
        // Invalid hex chunk size
        assertThrows(IOException::class.java) {
            ComputerViewerActivity.readChunkedBody("zz\r\n0\r\n\r\n".byteInputStream(Charsets.ISO_8859_1))
        }
        // Single chunk exceeding MAX_VNC_CHUNK_BYTES
        val overSingleChunkHex = Integer.toHexString(ComputerViewerActivity.MAX_VNC_CHUNK_BYTES + 1)
        assertThrows(IOException::class.java) {
            ComputerViewerActivity.readChunkedBody("$overSingleChunkHex\r\nabc".byteInputStream(Charsets.ISO_8859_1))
        }
        // Header line exceeding MAX_VNC_CHUNK_HEADER_LINE_BYTES
        val longExt = "3;" + "x".repeat(ComputerViewerActivity.MAX_VNC_CHUNK_HEADER_LINE_BYTES + 8) + "\r\nabc\r\n0\r\n\r\n"
        assertThrows(IOException::class.java) {
            ComputerViewerActivity.readChunkedBody(longExt.byteInputStream(Charsets.ISO_8859_1))
        }
        // Truncated terminator / malformed terminator
        assertThrows(IOException::class.java) {
            ComputerViewerActivity.readChunkedBody("3\r\nabc".byteInputStream(Charsets.ISO_8859_1))
        }
        assertThrows(IOException::class.java) {
            ComputerViewerActivity.readChunkedBody("3\r\nabcXY0\r\n\r\n".byteInputStream(Charsets.ISO_8859_1))
        }
        // Valid chunked body with chunk extension
        val ok = ComputerViewerActivity.readChunkedBody("3;ext=1\r\nabc\r\n2\r\nde\r\n0\r\n\r\n".byteInputStream(Charsets.ISO_8859_1))
        assertArrayEquals("abcde".toByteArray(), ok)
    }

    @Test
    fun `P2 ComputerViewerActivity readChunkedBody enforces total MAX_VNC_BODY_BYTES across multiple chunks`() {
        val chunkSize = ComputerViewerActivity.MAX_VNC_CHUNK_BYTES
        val chunkHex = Integer.toHexString(chunkSize)
        val fourMegs = ByteArray(chunkSize) { 'a'.code.toByte() }
        val chunkHeader = "$chunkHex\r\n".toByteArray(Charsets.ISO_8859_1)
        val chunkFooter = "\r\n".toByteArray(Charsets.ISO_8859_1)
        val parts = ArrayList<InputStream>()
        // 5 chunks * 4 MiB = 20 MiB > 16 MiB (MAX_VNC_BODY_BYTES); 5th chunk header triggers exception immediately
        repeat(5) {
            parts.add(ByteArrayInputStream(chunkHeader))
            parts.add(ByteArrayInputStream(fourMegs))
            parts.add(ByteArrayInputStream(chunkFooter))
        }
        parts.add(ByteArrayInputStream("0\r\n\r\n".toByteArray(Charsets.ISO_8859_1)))
        val stream = SequenceInputStream(Collections.enumeration(parts))
        assertThrows(IOException::class.java) {
            ComputerViewerActivity.readChunkedBody(stream)
        }
    }

    @Test
    fun `P2 ComputerViewerActivity readAllBytes and readHttpHeaderBlock enforce bounds`() {
        val overBody = ByteArray(ComputerViewerActivity.MAX_VNC_BODY_BYTES + 1)
        assertThrows(IOException::class.java) {
            ComputerViewerActivity.readAllBytes(ByteArrayInputStream(overBody))
        }

        val overHeaderLine = ("GET /" + "a".repeat(ComputerViewerActivity.MAX_VNC_HEADER_LINE_BYTES + 8) + " HTTP/1.1\r\n\r\n")
            .byteInputStream(Charsets.ISO_8859_1)
        assertThrows(IOException::class.java) {
            ComputerViewerActivity.readHttpHeaderBlock(overHeaderLine, 65536)
        }

        val overBlock = ("GET / HTTP/1.1\r\nX-Big: " + "b".repeat(200) + "\r\n\r\n").byteInputStream(Charsets.ISO_8859_1)
        assertThrows(IOException::class.java) {
            ComputerViewerActivity.readHttpHeaderBlock(overBlock, 64)
        }
    }

    @Test
    fun `P2 VncAssetCache read and readBody reject negative and oversized lengths`() {
        assertThrows(IOException::class.java) {
            VncAssetCache.read("HTTP/1.1 200 OK\r\nContent-Length: -5\r\n\r\n".byteInputStream(Charsets.ISO_8859_1))
        }
        assertThrows(IOException::class.java) {
            val huge = ComputerViewerActivity.MAX_VNC_BODY_BYTES + 1
            VncAssetCache.read("HTTP/1.1 200 OK\r\nContent-Length: $huge\r\n\r\n".byteInputStream(Charsets.ISO_8859_1))
        }
        assertThrows(IOException::class.java) {
            VncAssetCache.read("HTTP/1.1 200 OK\r\nContent-Length: 999999999999\r\n\r\n".byteInputStream(Charsets.ISO_8859_1))
        }
        assertThrows(IOException::class.java) {
            VncAssetCache.read("HTTP/1.1 200 OK\r\nContent-Length: 4\r\nContent-Length: 8\r\n\r\nabcd".byteInputStream(Charsets.ISO_8859_1))
        }
        assertThrows(IOException::class.java) {
            VncAssetCache.read("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n-2\r\nab\r\n0\r\n\r\n".byteInputStream(Charsets.ISO_8859_1))
        }
        assertThrows(IOException::class.java) {
            val overUnknown = ByteArray(ComputerViewerActivity.MAX_VNC_BODY_BYTES + 1)
            VncAssetCache.readBody(ByteArrayInputStream(overUnknown), -1)
        }
    }

    // -------------------------------------------------------------------------
    // P2: Bounded proxy ExecutorService & active socket shutdown lifecycle
    // -------------------------------------------------------------------------

    @Test
    fun `P2 proxy bounded executor and socket tracking close active sockets on shutdown`() {
        val exec = ComputerViewerActivity.newBoundedProxyExecutor("TestProxyConn")
        assertTrue(exec is ThreadPoolExecutor)
        assertEquals(32, (exec as ThreadPoolExecutor).maximumPoolSize)

        val acceptExec = ComputerViewerActivity.newProxyAcceptExecutor("TestProxyAccept")
        val server = ServerSocket(0, 8, InetAddress.getByName("127.0.0.1"))
        val clientSide = Socket("127.0.0.1", server.localPort)
        val acceptedSide = server.accept()
        val tracked = ConcurrentHashMap.newKeySet<Socket>()

        assertTrue(ComputerViewerActivity.trackProxySocket(tracked, clientSide, true))
        assertTrue(ComputerViewerActivity.trackProxySocket(tracked, acceptedSide, true))
        assertEquals(2, tracked.size)

        ComputerViewerActivity.shutdownProxyResources(server, acceptExec, exec, tracked)

        assertTrue(server.isClosed)
        assertTrue(clientSide.isClosed)
        assertTrue(acceptedSide.isClosed)
        assertTrue(tracked.isEmpty())
        assertTrue(acceptExec.isShutdown)
        assertTrue(exec.isShutdown)

        // Tracking after shutdown immediately closes and does not retain
        val lateServer = ServerSocket(0, 8, InetAddress.getByName("127.0.0.1"))
        try {
            val lateSocket = Socket("127.0.0.1", lateServer.localPort)
            assertFalse(ComputerViewerActivity.trackProxySocket(tracked, lateSocket, false))
            assertTrue(lateSocket.isClosed)
            assertTrue(tracked.isEmpty())
        } finally {
            lateServer.close()
        }
    }

    @Test
    fun `P2 PluginWorkbenchActivity and ComputerViewerActivity stopLoopbackProxy shuts down proxy resources`() {
        val wbController = Robolectric.buildActivity(PluginWorkbenchActivity::class.java).create()
        val wb = wbController.get()
        val wbPortField = PluginWorkbenchActivity::class.java.getDeclaredField("mProxyPort").apply { isAccessible = true }
        val wbPort = wbPortField.getInt(wb)
        assertTrue("Expected bound loopback port, got $wbPort", wbPort > 0)
        val wbExecField = PluginWorkbenchActivity::class.java.getDeclaredField("mProxyExecutor").apply { isAccessible = true }
        val wbExec = wbExecField.get(wb) as ThreadPoolExecutor
        assertFalse(wbExec.isShutdown)
        wbController.destroy()
        assertTrue(wbExec.isShutdown)

        val cvController = Robolectric.buildActivity(ComputerViewerActivity::class.java).create()
        val cv = cvController.get()
        val cvPortField = ComputerViewerActivity::class.java.getDeclaredField("mProxyPort").apply { isAccessible = true }
        val cvPort = cvPortField.getInt(cv)
        assertTrue("Expected bound VNC loopback port, got $cvPort", cvPort > 0)
        val cvExecField = ComputerViewerActivity::class.java.getDeclaredField("mProxyExecutor").apply { isAccessible = true }
        val cvExec = cvExecField.get(cv) as ThreadPoolExecutor
        assertFalse(cvExec.isShutdown)
        cvController.destroy()
        assertTrue(cvExec.isShutdown)
    }
}
