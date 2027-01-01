package dev.rokbot.app

import android.content.Intent
import android.webkit.CookieManager
import android.webkit.WebSettings
import android.webkit.WebView
import dev.rokbot.app.ui.chat.wrapCanvasSandboxedHtml
import dev.rokbot.app.ui.detail.CANVAS_SANDBOX_BASE_URL
import dev.rokbot.app.widget.WidgetAvatarBitmapRenderer
import dev.rokbot.nativeapp.CanvasActivity
import dev.rokbot.nativeapp.PluginWorkbenchActivity
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotSame
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import java.io.File

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class Wave64AndroidHardeningTest {

    @Before
    fun setUp() {
        WidgetAvatarBitmapRenderer.clearCacheForTest()
    }

    @After
    fun tearDown() {
        WidgetAvatarBitmapRenderer.clearCacheForTest()
    }

    private fun resolveAppMainFile(relPath: String): File {
        val direct = File(relPath)
        if (direct.exists()) return direct
        val fromRoot = File("app/$relPath")
        if (fromRoot.exists()) return fromRoot
        return direct
    }

    private fun invokeCanvasModelWithMetaCsp(html: String?): String {
        val clazz = Class.forName("dev.rokbot.nativeapp.CanvasModel")
        val method = clazz.getDeclaredMethod("withMetaCsp", String::class.java).apply { isAccessible = true }
        return method.invoke(null, html) as String
    }

    // -------------------------------------------------------------------------
    // P1 #1: CanvasPreviewCard & wrapCanvasSandboxedHtml parity
    // -------------------------------------------------------------------------

    @Test
    fun `P1-1 MessageRenderers wrapCanvasSandboxedHtml strips base and competing CSP and injects inside head`() {
        val evil = """
            <!doctype html>
            <html>
            <HEAD lang="en" data-x="1">
              <base href="https://evil.example/">
              <meta http-equiv="Content-Security-Policy" content="default-src * 'unsafe-eval'">
              <meta http-equiv="&#67;ontent-Security-Policy-Report-Only" content="connect-src *">
            </HEAD>
            <body><p>preview</p></body>
            </html>
        """.trimIndent()

        val wrapped = wrapCanvasSandboxedHtml(evil)
        assertFalse(wrapped.contains("https://evil.example/", ignoreCase = true))
        assertFalse(wrapped.contains("unsafe-eval", ignoreCase = true))
        assertFalse(wrapped.contains("connect-src *", ignoreCase = true))
        assertFalse(wrapped.contains("Content-Security-Policy-Report-Only", ignoreCase = true))

        val headCloseIdx = wrapped.indexOf("<HEAD lang=\"en\" data-x=\"1\">") + "<HEAD lang=\"en\" data-x=\"1\">".length
        val cspIdx = wrapped.indexOf("<meta http-equiv=\"Content-Security-Policy\"")
        assertTrue("CSP meta tag should be injected immediately after <HEAD ...>", cspIdx == headCloseIdx)
        assertTrue(wrapped.contains("default-src 'none'"))
        assertTrue(wrapped.contains("connect-src 'none'"))
        assertTrue(wrapped.contains("base-uri 'none'"))
        assertTrue(wrapped.contains("frame-src 'none'"))
        assertTrue(wrapped.contains("worker-src 'none'"))
        assertTrue(wrapped.contains("object-src 'none'"))
        assertTrue(wrapped.contains("form-action 'none'"))
    }

    @Test
    fun `P1-1 MessageRenderers wrapCanvasSandboxedHtml preserves nonce script-src when present`() {
        val framed = "<html><Head><title>x</title></Head><body><script nonce=\"AbCdEfGh1234\">ok()</script></body></html>"
        val wrapped = wrapCanvasSandboxedHtml(framed)
        assertTrue(wrapped.contains("script-src 'nonce-AbCdEfGh1234'"))
        assertTrue(wrapped.indexOf("<meta http-equiv=\"Content-Security-Policy\"") > wrapped.indexOf("<Head>"))
    }

    @Test
    fun `P1-1 CanvasPreviewCard configures hardened WebView settings and CANVAS_SANDBOX_BASE_URL`() {
        val file = resolveAppMainFile("src/main/kotlin/dev/rokbot/app/ui/chat/MessageRenderers.kt")
        assertTrue("MessageRenderers.kt must exist at ${file.path}", file.exists())
        val source = file.readText()
        val cardStart = source.indexOf("fun CanvasPreviewCard(")
        val cardEnd = source.indexOf("internal fun wrapCanvasSandboxedHtml(")
        assertTrue(cardStart >= 0 && cardEnd > cardStart)
        val cardBody = source.substring(cardStart, cardEnd)

        assertEquals("https://canvas.rokbot.invalid/", CANVAS_SANDBOX_BASE_URL)
        assertTrue(cardBody.contains("CANVAS_SANDBOX_BASE_URL"))
        assertFalse("CanvasPreviewCard must not load with about:blank base URL", cardBody.contains("loadDataWithBaseURL(\"about:blank\""))
        assertTrue(cardBody.contains("settings.blockNetworkLoads = true"))
        assertTrue(cardBody.contains("settings.databaseEnabled = false"))
        assertTrue(cardBody.contains("settings.allowFileAccessFromFileURLs = false"))
        assertTrue(cardBody.contains("settings.allowUniversalAccessFromFileURLs = false"))
        assertTrue(cardBody.contains("settings.setGeolocationEnabled(false)"))
        assertTrue(cardBody.contains("settings.setSupportMultipleWindows(false)"))
        assertTrue(cardBody.contains("settings.javaScriptCanOpenWindowsAutomatically = false"))
        assertTrue(cardBody.contains("setAcceptThirdPartyCookies(this, false)"))
        assertTrue(cardBody.contains("isAllowedInlineCanvasResourceUrl("))
    }

    // -------------------------------------------------------------------------
    // P1 #4: CanvasModel.withMetaCsp & CanvasActivity WebView hardening
    // -------------------------------------------------------------------------

    @Test
    fun `P1-4 CanvasModel withMetaCsp strips base and attacker CSP and matches case-insensitive head with attrs`() {
        val evil = """
            <!doctype html>
            <html>
            <Head lang="zh-CN">
              <BASE href="https://attacker.invalid/assets/">
              <meta http-equiv="Content-Security-Policy" content="default-src * 'unsafe-inline' 'unsafe-eval'">
              <meta http-equiv="&#x43;ontent-Security-Policy" content="script-src *">
            </Head>
            <body><script nonce="NonceValue9988">console.log(1)</script></body>
            </html>
        """.trimIndent()

        val wrapped = invokeCanvasModelWithMetaCsp(evil)
        assertFalse(wrapped.contains("https://attacker.invalid/", ignoreCase = true))
        assertFalse(wrapped.contains("unsafe-eval", ignoreCase = true))
        assertFalse(wrapped.contains("script-src *", ignoreCase = true))

        val headTag = "<Head lang=\"zh-CN\">"
        val expectedInsertIdx = wrapped.indexOf(headTag) + headTag.length
        val actualMetaIdx = wrapped.indexOf("<meta http-equiv=\"Content-Security-Policy\"")
        assertEquals(expectedInsertIdx, actualMetaIdx)
        assertTrue(wrapped.contains("script-src 'nonce-NonceValue9988'"))
        assertTrue(wrapped.contains("default-src 'none'"))
        assertTrue(wrapped.contains("base-uri 'none'"))
        assertTrue(wrapped.contains("connect-src 'none'"))

        // Without nonce, script-src stays 'none'
        val noNonce = invokeCanvasModelWithMetaCsp("<HTML><HEAD><title>t</title></HEAD><body>hi</body></HTML>")
        assertTrue(noNonce.contains("script-src 'none'"))
        assertTrue(noNonce.indexOf("<meta http-equiv=\"Content-Security-Policy\"") == noNonce.indexOf("<HEAD>") + "<HEAD>".length)
    }

    @Test
    fun `P1-4 CanvasActivity hardens file URL access and disables third-party cookies`() {
        val intent = Intent().putExtra(CanvasActivity.EXTRA_CANVAS_ID, "canvas_123456")
        val controller = Robolectric.buildActivity(CanvasActivity::class.java, intent).create()
        val activity = controller.get()
        try {
            val webField = CanvasActivity::class.java.getDeclaredField("web").apply { isAccessible = true }
            val web = webField.get(activity) as WebView
            val ws: WebSettings = web.settings
            assertTrue(ws.javaScriptEnabled)
            assertTrue(ws.blockNetworkLoads)
            assertFalse(ws.domStorageEnabled)
            assertFalse(ws.databaseEnabled)
            assertFalse(ws.allowFileAccess)
            assertFalse(ws.allowContentAccess)
            @Suppress("DEPRECATION")
            assertFalse(ws.allowFileAccessFromFileURLs)
            @Suppress("DEPRECATION")
            assertFalse(ws.allowUniversalAccessFromFileURLs)
            assertFalse(ws.supportMultipleWindows())
            assertFalse(ws.javaScriptCanOpenWindowsAutomatically)
            assertFalse(CookieManager.getInstance().acceptThirdPartyCookies(web))
        } finally {
            controller.destroy()
        }
    }

    // -------------------------------------------------------------------------
    // P2 #2: HandoffBannerView inline VNC WebView hardening
    // -------------------------------------------------------------------------

    @Test
    fun `P2-2 HandoffBannerView inline VNC WebView hardens settings and overrides WebResourceRequest navigation`() {
        val file = resolveAppMainFile("src/main/kotlin/dev/rokbot/app/ui/chat/MessageRenderers.kt")
        assertTrue("MessageRenderers.kt must exist at ${file.path}", file.exists())
        val source = file.readText()
        val bannerStart = source.indexOf("fun HandoffBannerView(")
        assertTrue(bannerStart >= 0)
        val bannerBody = source.substring(bannerStart)

        assertTrue(bannerBody.contains("settings.allowFileAccessFromFileURLs = false"))
        assertTrue(bannerBody.contains("settings.allowUniversalAccessFromFileURLs = false"))
        assertTrue(bannerBody.contains("settings.setGeolocationEnabled(false)"))
        assertTrue(bannerBody.contains("settings.setSupportMultipleWindows(false)"))
        assertTrue(bannerBody.contains("settings.javaScriptCanOpenWindowsAutomatically = false"))
        assertTrue(bannerBody.contains("override fun shouldOverrideUrlLoading("))
        assertTrue(bannerBody.contains("request: WebResourceRequest?"))
        assertTrue(bannerBody.contains("url: String?"))
        assertTrue(bannerBody.contains("setAcceptThirdPartyCookies(this, false)"))
    }

    // -------------------------------------------------------------------------
    // P2 #4: PluginWorkbenchActivity disables allowContentAccess
    // -------------------------------------------------------------------------

    @Test
    fun `P2-4 PluginWorkbenchActivity disables allowContentAccess`() {
        val controller = Robolectric.buildActivity(PluginWorkbenchActivity::class.java).create()
        val activity = controller.get()
        try {
            val webField = PluginWorkbenchActivity::class.java.getDeclaredField("mWebView").apply { isAccessible = true }
            val web = webField.get(activity) as WebView
            val ws = web.settings
            assertFalse(ws.allowFileAccess)
            assertFalse(ws.allowContentAccess)
            assertFalse(ws.databaseEnabled)
            assertFalse(ws.supportMultipleWindows())
            assertFalse(ws.javaScriptCanOpenWindowsAutomatically)
        } finally {
            controller.destroy()
        }
    }

    // -------------------------------------------------------------------------
    // P2 #5: WidgetAvatarBitmapRenderer bounded LRU cache
    // -------------------------------------------------------------------------

    @Test
    fun `P2-5 WidgetAvatarBitmapRenderer reuses cached bitmap for identical key and separates distinct keys`() {
        val first = WidgetAvatarBitmapRenderer.render(
            shapeKey = "cloud",
            colorKey = "blue",
            statusKind = "running",
            sizePx = 96,
            isDark = true,
            ringColorArgb = 0xFF1E1E22.toInt()
        )
        val second = WidgetAvatarBitmapRenderer.render(
            shapeKey = "cloud",
            colorKey = "blue",
            statusKind = "running",
            sizePx = 96,
            isDark = true,
            ringColorArgb = 0xFF1E1E22.toInt()
        )
        assertSame("Expected cache hit to return same Bitmap instance", first, second)
        assertFalse(first.isRecycled)

        // Clamped sizePx resolves to same safeSize (32..256), so 16 and 32 hit the same entry
        val clamped1 = WidgetAvatarBitmapRenderer.render("cloud", "blue", "none", 16, false, 0)
        val clamped2 = WidgetAvatarBitmapRenderer.render("cloud", "blue", "none", 32, false, 0)
        assertSame(clamped1, clamped2)

        // Distinct tuple fields produce distinct bitmaps
        val diffStatus = WidgetAvatarBitmapRenderer.render("cloud", "blue", "pending", 96, true, 0xFF1E1E22.toInt())
        val diffTheme = WidgetAvatarBitmapRenderer.render("cloud", "blue", "running", 96, false, 0xFF1E1E22.toInt())
        val diffRing = WidgetAvatarBitmapRenderer.render("cloud", "blue", "running", 96, true, 0xFF000000.toInt())
        assertNotSame(first, diffStatus)
        assertNotSame(first, diffTheme)
        assertNotSame(first, diffRing)
    }

    @Test
    fun `P2-5 WidgetAvatarBitmapRenderer cache is bounded and does not recycle evicted bitmaps`() {
        val maxBytes = WidgetAvatarBitmapRenderer.cacheMaxByteSizeForTest()
        assertTrue("Expected positive bounded cache size", maxBytes in 1..(4 * 1024 * 1024))

        // Each 256x256 ARGB_8888 bitmap is 262,144 bytes; rendering 16 distinct keys (> 4 MiB) must evict older entries
        val rendered = (0 until 16).map { idx ->
            WidgetAvatarBitmapRenderer.render(
                shapeKey = "cloud",
                colorKey = "blue",
                statusKind = "running",
                sizePx = 256,
                isDark = idx % 2 == 0,
                ringColorArgb = idx
            )
        }

        assertTrue(
            "Cache byte size (${WidgetAvatarBitmapRenderer.cacheByteSizeForTest()}) must remain <= $maxBytes",
            WidgetAvatarBitmapRenderer.cacheByteSizeForTest() <= maxBytes
        )
        // Evicted bitmaps must NOT be recycled because Glance/Compose providers may still draw them
        rendered.forEach { bmp ->
            assertFalse("Evicted cached bitmap must never be recycled", bmp.isRecycled)
        }

        // Oldest entry (idx = 0) should have been evicted so re-rendering allocates a new Bitmap
        val reRenderedFirst = WidgetAvatarBitmapRenderer.render(
            shapeKey = "cloud",
            colorKey = "blue",
            statusKind = "running",
            sizePx = 256,
            isDark = true,
            ringColorArgb = 0
        )
        assertNotSame(rendered.first(), reRenderedFirst)
    }
}
