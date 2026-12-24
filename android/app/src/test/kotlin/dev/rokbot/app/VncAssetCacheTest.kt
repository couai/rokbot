package dev.rokbot.app

import dev.rokbot.nativeapp.ComputerViewerActivity
import dev.rokbot.nativeapp.VncAssetCache
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.IOException
import java.util.concurrent.Callable
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

class VncAssetCacheTest {
    private fun read(raw: String) = VncAssetCache.read(raw.byteInputStream(Charsets.ISO_8859_1))

    private val ok = "HTTP/1.1 200 OK\r\nContent-Type: text/javascript\r\nSet-Cookie: rokbot_vnc_fork=old\r\nContent-Length: 4\r\n\r\nabcd"

    @Test
    fun `only noVNC's own files are cached, never the page, its settings or the socket`() {
        listOf("/vnc/fork/app/ui.js", "/vnc/desktop/core/rfb.js", "/vnc/fork/vendor/pako/lib/zlib/inflate.js")
            .forEach { assertTrue(it, VncAssetCache.isAssetPath(it)) }
        listOf("/vnc/fork/vnc.html", "/vnc/fork/websockify", "/vnc/fork/defaults.json", "/vnc/fork/", "/app/ui.js")
            .forEach { assertFalse(it, VncAssetCache.isAssetPath(it)) }
    }

    @Test
    fun `a reload during loading shares the running fetch`() {
        val cache = VncAssetCache()
        val fetches = AtomicInteger()
        val started = CountDownLatch(1)
        val release = CountDownLatch(1)
        val pool = Executors.newFixedThreadPool(4)
        val fetch = Callable {
            fetches.incrementAndGet()
            started.countDown()
            release.await(5, TimeUnit.SECONDS)
            read(ok)
        }
        try {
            val first = pool.submit(Callable { cache.get("ui.js", fetch) })
            assertTrue(started.await(5, TimeUnit.SECONDS))
            val reloads = List(3) { pool.submit(Callable { cache.get("ui.js", fetch) }) }
            release.countDown()
            (reloads + first).forEach {
                assertArrayEquals("abcd".toByteArray(), it.get(5, TimeUnit.SECONDS).body)
            }
            cache.get("ui.js", fetch)
            assertEquals(1, fetches.get())
        } finally {
            pool.shutdownNow()
        }
    }

    @Test
    fun `failed and non-200 answers are fetched again`() {
        val cache = VncAssetCache()
        assertThrows(IOException::class.java) { cache.get("ui.js") { throw IOException("stalled") } }
        val missing = cache.get("ui.js") { read("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n") }
        assertTrue(String(missing.head).startsWith("HTTP/1.1 404"))
        assertArrayEquals("abcd".toByteArray(), cache.get("ui.js") { read(ok) }.body)
    }

    @Test
    fun `a replayed file carries no old ticket cookie and the right length`() {
        val chunked = read("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nContent-Encoding: gzip\r\n\r\n3\r\nabc\r\n1\r\nd\r\n0\r\n\r\n")
        assertEquals("abcd", String(chunked.body))
        assertEquals("HTTP/1.1 200 OK\r\nContent-Encoding: gzip\r\nContent-Length: 4\r\n\r\n", String(chunked.head))
        assertFalse(String(read(ok).head).contains("Set-Cookie", ignoreCase = true))
    }

    @Test
    fun `a cut response is an error, not a broken module`() {
        assertThrows(IOException::class.java) { read("HTTP/1.1 200 OK\r\nContent-Length: 10\r\n\r\nabc") }
        assertThrows(IOException::class.java) { read("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n8\r\nabc") }
        assertThrows(IOException::class.java) { read("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nabc\r\n") }
        assertThrows(IOException::class.java) { read("") }
    }

    @Test
    fun `files are fetched again after ten minutes`() {
        val cache = VncAssetCache()
        var fetches = 0
        val load = { now: Long -> cache.onPageLoad(now); cache.get("ui.js") { fetches++; read(ok) } }
        load(1_000_000)
        load(1_000_000 + 9 * 60_000)
        assertEquals(1, fetches)
        load(1_000_000 + 10 * 60_000)
        assertEquals(2, fetches)
    }

    @Test
    fun `first load is connecting, only a lost connection is reconnecting`() {
        assertEquals("connecting", ComputerViewerActivity.viewerPhase("disconnected"))
        listOf("connected", "reconnecting", "reconnected", "error", "").forEach {
            assertEquals(it, ComputerViewerActivity.viewerPhase(it))
        }
    }
}
