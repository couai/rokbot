package dev.rokbot.app.ui.plugins

import android.content.ContentValues
import android.content.Context
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.os.Handler
import android.os.Looper
import android.provider.MediaStore
import android.util.Base64
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
import android.webkit.MimeTypeMap
import android.webkit.URLUtil
import android.webkit.WebView
import android.widget.Toast
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.URI
import java.net.URL
import java.net.URLDecoder
import java.util.Locale
import java.util.concurrent.Executors

/**
 * Shared download helper for plugin WebViews (Coding Workbench, Agy Remote, LAN previews).
 * Supports http(s) with same-origin-only Bearer auth, data: URLs, and blob: URLs via JS bridge.
 */
object WebViewDownloadHelper {
    private const val JS_BRIDGE_NAME = "RokBotWebDownload"
    internal const val MAX_DOWNLOAD_BYTES = 512L * 1024L * 1024L
    private const val MAX_REDIRECTS = 5
    private val ioExecutor = Executors.newFixedThreadPool(3)
    private val mainHandler = Handler(Looper.getMainLooper())

    fun resolveDownloadFileName(
        url: String,
        contentDisposition: String?,
        mimeType: String?
    ): String {
        // 1. Prefer RFC 5987 filename*=UTF-8''...
        if (!contentDisposition.isNullOrBlank()) {
            val utf8Match = Regex("""filename\*\s*=\s*UTF-8''([^;\s]+)""", RegexOption.IGNORE_CASE)
                .find(contentDisposition)
            if (utf8Match != null) {
                val decoded = runCatching { URLDecoder.decode(utf8Match.groupValues[1], "UTF-8") }.getOrNull()
                if (!decoded.isNullOrBlank()) return sanitizeFileName(decoded)
            }
            val plainMatch = Regex("""filename\s*=\s*"?([^";]+)"?""", RegexOption.IGNORE_CASE)
                .find(contentDisposition)
            if (plainMatch != null) {
                val candidate = plainMatch.groupValues[1].trim()
                if (candidate.isNotBlank()) return sanitizeFileName(candidate)
            }
        }
        // 2. Fall back to URLUtil.guessFileName for non-blob/data URLs
        if (!url.startsWith("blob:", ignoreCase = true) && !url.startsWith("data:", ignoreCase = true)) {
            val guessed = runCatching { URLUtil.guessFileName(url, contentDisposition, mimeType) }.getOrNull()
            if (!guessed.isNullOrBlank() && guessed != "downloadfile.bin") {
                return sanitizeFileName(guessed)
            }
        }
        // 3. Fallback timestamped name with mime extension
        val ext = mimeType?.trim()?.takeIf { it.isNotEmpty() }
            ?.let { MimeTypeMap.getSingleton().getExtensionFromMimeType(it.lowercase(Locale.US)) }
            ?.takeIf { it.isNotBlank() }
            ?: "bin"
        return "download-${System.currentTimeMillis()}.$ext"
    }

    fun shouldAttachBearerAuth(downloadUrl: String, gatewayOriginUrl: String?): Boolean {
        if (gatewayOriginUrl.isNullOrBlank()) return false
        val target = runCatching { URI(downloadUrl) }.getOrNull() ?: return false
        val origin = runCatching { URI(gatewayOriginUrl) }.getOrNull() ?: return false
        if (target.rawUserInfo != null || origin.rawUserInfo != null) return false
        val tScheme = target.scheme?.lowercase(Locale.US) ?: return false
        val oScheme = origin.scheme?.lowercase(Locale.US) ?: return false
        if (tScheme != oScheme || (tScheme != "http" && tScheme != "https")) return false
        val tHost = target.host?.lowercase(Locale.US) ?: return false
        val oHost = origin.host?.lowercase(Locale.US) ?: return false
        if (tHost != oHost) return false
        return effectivePort(tScheme, target.port) == effectivePort(oScheme, origin.port)
    }

    private fun effectivePort(scheme: String, port: Int): Int =
        if (port > 0) port else if (scheme == "https") 443 else 80

    private fun sanitizeFileName(raw: String): String {
        val stripped = raw.replace(Regex("""[\\/:*?"<>|\r\n\t]+"""), "_").trim(' ', '.')
        return stripped.ifBlank { "download-${System.currentTimeMillis()}" }.take(140)
    }

    fun syncJsBridge(
        context: Context,
        webView: WebView,
        isZh: Boolean,
        enabled: Boolean
    ) {
        val appCtx = context.applicationContext
        runCatching {
            webView.removeJavascriptInterface(JS_BRIDGE_NAME)
            if (enabled) {
                webView.addJavascriptInterface(
                    BlobDownloadBridge(appCtx, isZh),
                    JS_BRIDGE_NAME
                )
            }
        }
    }

    fun attach(
        context: Context,
        webView: WebView,
        gatewayUrlProvider: () -> String?,
        authTokenProvider: () -> String?,
        isZh: Boolean,
        enableJsBridge: Boolean = true
    ) {
        val appCtx = context.applicationContext
        syncJsBridge(appCtx, webView, isZh, enableJsBridge)
        webView.setDownloadListener { url, userAgent, contentDisposition, mimeType, _ ->
            if (url.isNullOrBlank()) return@setDownloadListener
            val safeMime = mimeType?.trim()?.takeIf { it.isNotEmpty() } ?: "application/octet-stream"
            val fileName = resolveDownloadFileName(url, contentDisposition, safeMime)
            when {
                url.startsWith("data:", ignoreCase = true) -> {
                    ioExecutor.execute {
                        saveDataUrl(appCtx, url, fileName, safeMime, isZh)
                    }
                }
                url.startsWith("blob:", ignoreCase = true) -> {
                    val quotedUrl = JSONObject.quote(url)
                    val quotedName = JSONObject.quote(fileName)
                    val quotedMime = JSONObject.quote(safeMime)
                    val js = """
                        (function() {
                          fetch($quotedUrl)
                            .then(function(r) { return r.blob(); })
                            .then(function(blob) {
                              var reader = new FileReader();
                              reader.onloadend = function() {
                                window.$JS_BRIDGE_NAME.saveBase64(reader.result || '', $quotedName, blob.type || $quotedMime);
                              };
                              reader.readAsDataURL(blob);
                            })
                            .catch(function() {
                              window.$JS_BRIDGE_NAME.onError('blob_fetch_failed');
                            });
                        })();
                    """.trimIndent()
                    webView.post { runCatching { webView.evaluateJavascript(js, null) } }
                }
                url.startsWith("http://", ignoreCase = true) || url.startsWith("https://", ignoreCase = true) -> {
                    val gatewayOrigin = gatewayUrlProvider()
                    val token = authTokenProvider()
                    val cookie = runCatching { CookieManager.getInstance().getCookie(url) }.getOrNull()
                    ioExecutor.execute {
                        downloadHttpToDownloads(
                            context = appCtx,
                            downloadUrl = url,
                            fileName = fileName,
                            mimeType = safeMime,
                            userAgent = userAgent,
                            cookie = cookie,
                            bearerToken = if (shouldAttachBearerAuth(url, gatewayOrigin)) token else null,
                            isZh = isZh
                        )
                    }
                }
                else -> {
                    toast(appCtx, if (isZh) "不支持的下载链接" else "Unsupported download link")
                }
            }
        }
    }

    fun injectBlobInterceptor(webView: WebView?) {
        if (webView == null) return
        val js = """
            (function() {
              if (window.__rokbotBlobDlPatched) return;
              window.__rokbotBlobDlPatched = true;
              document.addEventListener('click', function(ev) {
                var el = ev.target;
                while (el && el.tagName !== 'A') el = el.parentElement;
                if (!el) return;
                var href = el.getAttribute('href') || '';
                if (href.indexOf('blob:') !== 0 || !el.hasAttribute('download')) return;
                if (!window.$JS_BRIDGE_NAME) return;
                ev.preventDefault();
                var fname = el.getAttribute('download') || ('download-' + Date.now());
                fetch(href).then(function(r) { return r.blob(); }).then(function(blob) {
                  var reader = new FileReader();
                  reader.onloadend = function() {
                    window.$JS_BRIDGE_NAME.saveBase64(reader.result || '', fname, blob.type || 'application/octet-stream');
                  };
                  reader.readAsDataURL(blob);
                }).catch(function() {
                  window.$JS_BRIDGE_NAME.onError('blob_fetch_failed');
                });
              }, true);
            })();
        """.trimIndent()
        runCatching { webView.evaluateJavascript(js, null) }
    }

    internal fun estimateBase64DecodedBytes(payload: String, maxBytes: Long = MAX_DOWNLOAD_BYTES): Long {
        val len = payload.length
        // Reject grossly oversized encoded strings (even with whitespace) before scanning.
        if (len.toLong() > maxBytes.saturatingMultiply(2L) + 16L) {
            return maxBytes + 1L
        }
        var nonWs = 0L
        var trailingPadding = 0
        for (i in 0 until len) {
            val c = payload[i]
            if (c == ' ' || c == '\n' || c == '\r' || c == '\t') continue
            nonWs += 1L
        }
        if (nonWs == 0L) return 0L
        var idx = len - 1
        while (idx >= 0 && trailingPadding < 2) {
            val c = payload[idx]
            idx -= 1
            if (c == ' ' || c == '\n' || c == '\r' || c == '\t') continue
            if (c == '=') {
                trailingPadding += 1
            } else {
                break
            }
        }
        val decoded = (nonWs * 3L) / 4L - trailingPadding
        return decoded.coerceAtLeast(0L)
    }

    private fun Long.saturatingMultiply(factor: Long): Long {
        if (this <= 0L || factor <= 0L) return 0L
        return if (this > Long.MAX_VALUE / factor) Long.MAX_VALUE else this * factor
    }

    internal fun isDataUrlWithinLimit(dataUrl: String, maxBytes: Long = MAX_DOWNLOAD_BYTES): Boolean {
        val comma = dataUrl.indexOf(',')
        if (comma <= 5) return false
        val header = dataUrl.substring(5, comma)
        val payload = dataUrl.substring(comma + 1)
        val isBase64 = header.contains(";base64", ignoreCase = true)
        return if (isBase64) {
            estimateBase64DecodedBytes(payload, maxBytes) <= maxBytes
        } else {
            payload.length.toLong() <= maxBytes.saturatingMultiply(3L)
        }
    }

    private fun saveDataUrl(
        context: Context,
        dataUrl: String,
        fallbackName: String,
        fallbackMime: String,
        isZh: Boolean
    ) {
        try {
            val comma = dataUrl.indexOf(',')
            if (comma <= 5) throw IllegalArgumentException("Invalid data URL")
            if (!isDataUrlWithinLimit(dataUrl, MAX_DOWNLOAD_BYTES)) {
                throw IllegalArgumentException("Data URL exceeds size limit")
            }
            val header = dataUrl.substring(5, comma)
            val payload = dataUrl.substring(comma + 1)
            val mime = header.substringBefore(';').takeIf { it.contains('/') } ?: fallbackMime
            val isBase64 = header.contains(";base64", ignoreCase = true)
            val bytes = if (isBase64) {
                Base64.decode(payload, Base64.DEFAULT)
            } else {
                URLDecoder.decode(payload, "UTF-8").toByteArray(Charsets.UTF_8)
            }
            if (bytes.size.toLong() > MAX_DOWNLOAD_BYTES) {
                throw IllegalArgumentException("Data URL exceeds size limit")
            }
            val finalName = if (fallbackName.startsWith("download-") && mime != fallbackMime) {
                val ext = MimeTypeMap.getSingleton().getExtensionFromMimeType(mime.lowercase(Locale.US))
                if (!ext.isNullOrBlank()) "download-${System.currentTimeMillis()}.$ext" else fallbackName
            } else fallbackName
            writeBytesToDownloads(context, finalName, mime, bytes, isZh)
        } catch (_: Throwable) {
            toast(context, if (isZh) "下载失败" else "Download failed")
        }
    }

    private fun downloadHttpToDownloads(
        context: Context,
        downloadUrl: String,
        fileName: String,
        mimeType: String,
        userAgent: String?,
        cookie: String?,
        bearerToken: String?,
        isZh: Boolean
    ) {
        toast(context, if (isZh) "开始下载 $fileName" else "Downloading $fileName")
        var conn: HttpURLConnection? = null
        try {
            var currentUrl = downloadUrl
            var currentCookie = cookie
            var currentBearer = bearerToken
            var code = 0
            for (hop in 0..MAX_REDIRECTS) {
                conn = (URL(currentUrl).openConnection() as HttpURLConnection).apply {
                    connectTimeout = 15_000
                    readTimeout = 60_000
                    instanceFollowRedirects = false
                    if (!userAgent.isNullOrBlank()) setRequestProperty("User-Agent", userAgent)
                    if (!currentCookie.isNullOrBlank()) setRequestProperty("Cookie", currentCookie)
                    if (!currentBearer.isNullOrBlank()) setRequestProperty("Authorization", "Bearer $currentBearer")
                }
                code = conn.responseCode
                if (code in listOf(301, 302, 303, 307, 308)) {
                    val loc = conn.getHeaderField("Location")
                    conn.disconnect()
                    if (loc.isNullOrBlank() || hop == MAX_REDIRECTS) {
                        throw IllegalStateException("Redirect failed: HTTP $code")
                    }
                    val nextUrl = URL(URL(currentUrl), loc).toString()
                    if (!shouldAttachBearerAuth(nextUrl, currentUrl)) {
                        currentBearer = null
                        currentCookie = null
                    }
                    currentUrl = nextUrl
                    continue
                }
                break
            }
            if (code !in 200..299 || conn == null) {
                throw IllegalStateException("HTTP $code")
            }
            val resolvedName = resolveDownloadFileName(
                currentUrl,
                conn.getHeaderField("Content-Disposition"),
                conn.contentType?.substringBefore(';') ?: mimeType
            )
            val resolvedMime = conn.contentType?.substringBefore(';')?.trim()?.takeIf { it.isNotEmpty() } ?: mimeType
            conn.inputStream.use { input ->
                writeStreamToDownloads(context, resolvedName, resolvedMime, input, isZh)
            }
        } catch (_: Throwable) {
            toast(context, if (isZh) "下载失败" else "Download failed")
        } finally {
            runCatching { conn?.disconnect() }
        }
    }

    private fun writeStreamToDownloads(
        context: Context,
        fileName: String,
        mimeType: String,
        input: InputStream,
        isZh: Boolean
    ) {
        val safeName = sanitizeFileName(fileName)
        val buffer = ByteArray(16 * 1024)
        var total = 0L
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            val resolver = context.contentResolver
            val values = ContentValues().apply {
                put(MediaStore.Downloads.DISPLAY_NAME, safeName)
                put(MediaStore.Downloads.MIME_TYPE, mimeType)
                put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS)
                put(MediaStore.Downloads.IS_PENDING, 1)
            }
            val uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
                ?: throw IllegalStateException("MediaStore insert failed")
            try {
                resolver.openOutputStream(uri)?.use { out ->
                    while (true) {
                        val n = input.read(buffer)
                        if (n < 0) break
                        total += n
                        if (total > MAX_DOWNLOAD_BYTES) throw IllegalStateException("File too large")
                        out.write(buffer, 0, n)
                    }
                    out.flush()
                } ?: throw IllegalStateException("OutputStream null")
                values.clear()
                values.put(MediaStore.Downloads.IS_PENDING, 0)
                resolver.update(uri, values, null, null)
            } catch (err: Throwable) {
                runCatching { resolver.delete(uri, null, null) }
                throw err
            }
        } else {
            @Suppress("DEPRECATION")
            val dir = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS)
            if (!dir.exists()) dir.mkdirs()
            val target = uniqueFile(dir, safeName)
            try {
                FileOutputStream(target).use { out ->
                    while (true) {
                        val n = input.read(buffer)
                        if (n < 0) break
                        total += n
                        if (total > MAX_DOWNLOAD_BYTES) throw IllegalStateException("File too large")
                        out.write(buffer, 0, n)
                    }
                    out.flush()
                }
            } catch (err: Throwable) {
                runCatching { target.delete() }
                throw err
            }
        }
        toast(context, if (isZh) "已保存到下载目录：$safeName" else "Saved to Downloads: $safeName")
    }

    private fun writeBytesToDownloads(
        context: Context,
        fileName: String,
        mimeType: String,
        bytes: ByteArray,
        isZh: Boolean
    ) {
        val safeName = sanitizeFileName(fileName)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            val resolver = context.contentResolver
            val values = ContentValues().apply {
                put(MediaStore.Downloads.DISPLAY_NAME, safeName)
                put(MediaStore.Downloads.MIME_TYPE, mimeType)
                put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS)
                put(MediaStore.Downloads.IS_PENDING, 1)
            }
            val uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
                ?: throw IllegalStateException("MediaStore insert failed")
            try {
                resolver.openOutputStream(uri)?.use { out ->
                    out.write(bytes)
                    out.flush()
                } ?: throw IllegalStateException("OutputStream null")
                values.clear()
                values.put(MediaStore.Downloads.IS_PENDING, 0)
                resolver.update(uri, values, null, null)
            } catch (err: Throwable) {
                runCatching { resolver.delete(uri, null, null) }
                throw err
            }
        } else {
            @Suppress("DEPRECATION")
            val dir = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS)
            if (!dir.exists()) dir.mkdirs()
            val target = uniqueFile(dir, safeName)
            FileOutputStream(target).use { out ->
                out.write(bytes)
                out.flush()
            }
        }
        toast(context, if (isZh) "已保存到下载目录：$safeName" else "Saved to Downloads: $safeName")
    }

    private fun uniqueFile(dir: File, name: String): File {
        var candidate = File(dir, name)
        if (!candidate.exists()) return candidate
        val dot = name.lastIndexOf('.')
        val stem = if (dot > 0) name.substring(0, dot) else name
        val ext = if (dot > 0) name.substring(dot) else ""
        var i = 1
        while (candidate.exists() && i < 1000) {
            candidate = File(dir, "$stem ($i)$ext")
            i += 1
        }
        return candidate
    }

    private fun toast(context: Context, msg: String) {
        mainHandler.post {
            runCatching { Toast.makeText(context, msg, Toast.LENGTH_SHORT).show() }
        }
    }

    private class BlobDownloadBridge(
        private val context: Context,
        private val isZh: Boolean
    ) {
        @JavascriptInterface
        fun saveBase64(dataUrl: String?, fileName: String?, mimeType: String?) {
            if (dataUrl.isNullOrBlank()) return
            if (!isDataUrlWithinLimit(dataUrl, MAX_DOWNLOAD_BYTES)) {
                toast(context, if (isZh) "下载失败" else "Download failed")
                return
            }
            val name = fileName?.takeIf { it.isNotBlank() } ?: "download-${System.currentTimeMillis()}"
            val mime = mimeType?.takeIf { it.isNotBlank() } ?: "application/octet-stream"
            ioExecutor.execute { saveDataUrl(context, dataUrl, name, mime, isZh) }
        }

        @JavascriptInterface
        fun onError(code: String?) {
            toast(context, if (isZh) "下载失败" else "Download failed")
        }
    }
}
