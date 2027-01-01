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
import dev.rokbot.app.CoilImageAuthPolicy
import dev.rokbot.app.RokBotApp
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.io.InputStream
import java.net.URI
import java.net.URLDecoder
import java.util.Locale
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/**
 * Shared download helper for plugin WebViews (Coding Workbench, Agy Remote, LAN previews).
 * Supports http(s) with same-origin-only Bearer auth, data: URLs, and blob: URLs via JS bridge.
 */
object WebViewDownloadHelper {
    private const val JS_BRIDGE_NAME = "RokBotWebDownload"
    internal const val MAX_DOWNLOAD_BYTES = 512L * 1024L * 1024L
    internal const val MAX_IN_MEMORY_DATA_URL_BYTES = 32L * 1024L * 1024L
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
                    handleBlobDownload(webView, url, fileName, safeMime)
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
                            isZh = isZh,
                            extraOrigin = gatewayOrigin
                        )
                    }
                }
                else -> {
                    toast(appCtx, if (isZh) "不支持的下载链接" else "Unsupported download link")
                }
            }
        }
    }

    fun handleBlobDownload(
        webView: WebView,
        blobUrl: String,
        fileName: String,
        mimeType: String
    ) {
        val js = buildBlobDownloadJs(blobUrl, fileName, mimeType)
        webView.post { runCatching { webView.evaluateJavascript(js, null) } }
    }

    internal fun buildBlobDownloadJs(blobUrl: String, fileName: String, mimeType: String): String {
        val quotedUrl = JSONObject.quote(blobUrl)
        val quotedName = JSONObject.quote(fileName)
        val quotedMime = JSONObject.quote(mimeType)
        return """
            (function() {
              fetch($quotedUrl)
                .then(function(r) { return r.blob(); })
                .then(function(blob) {
                  if (!blob || blob.size > $MAX_IN_MEMORY_DATA_URL_BYTES) {
                    window.$JS_BRIDGE_NAME.onError('blob_too_large');
                    return;
                  }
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
    }

    internal fun buildBlobInterceptorJs(): String = """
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
                  if (!blob || blob.size > $MAX_IN_MEMORY_DATA_URL_BYTES) {
                    window.$JS_BRIDGE_NAME.onError('blob_too_large');
                    return;
                  }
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

    fun injectBlobInterceptor(webView: WebView?) {
        if (webView == null) return
        val js = buildBlobInterceptorJs()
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

    internal fun isDataUrlWithinLimit(
        dataUrl: String,
        maxBytes: Long = MAX_IN_MEMORY_DATA_URL_BYTES
    ): Boolean {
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

    internal fun saveDataUrl(
        context: Context,
        dataUrl: String,
        fallbackName: String,
        fallbackMime: String,
        isZh: Boolean
    ): Boolean {
        return try {
            val comma = dataUrl.indexOf(',')
            if (comma <= 5) throw IllegalArgumentException("Invalid data URL")
            if (!isDataUrlWithinLimit(dataUrl, MAX_IN_MEMORY_DATA_URL_BYTES)) {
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
            if (bytes.size.toLong() > MAX_IN_MEMORY_DATA_URL_BYTES) {
                throw IllegalArgumentException("Data URL exceeds size limit")
            }
            val finalName = if (fallbackName.startsWith("download-") && mime != fallbackMime) {
                val ext = MimeTypeMap.getSingleton().getExtensionFromMimeType(mime.lowercase(Locale.US))
                if (!ext.isNullOrBlank()) "download-${System.currentTimeMillis()}.$ext" else fallbackName
            } else fallbackName
            writeBytesToDownloads(context, finalName, mime, bytes, isZh)
            true
        } catch (_: Throwable) {
            toast(context, if (isZh) "下载失败" else "Download failed")
            false
        }
    }

    private fun defaultOkHttpClient(): OkHttpClient =
        runCatching { RokBotApp.instance.okHttpClient }.getOrElse { OkHttpClient() }

    internal fun buildDownloadClient(
        context: Context,
        baseClient: OkHttpClient = defaultOkHttpClient(),
        extraOrigin: String? = null,
        allowedOrigins: Collection<String> = CoilImageAuthPolicy.pairedAllowedOrigins(context, extraOrigin),
        isKnownTailcatLoopback: (String) -> Boolean = { url ->
            CoilImageAuthPolicy.isKnownTailcatLoopback(context, url)
        }
    ): OkHttpClient {
        val configuredBase = baseClient.newBuilder()
            .connectTimeout(15, TimeUnit.SECONDS)
            .readTimeout(60, TimeUnit.SECONDS)
            .followRedirects(true)
            .followSslRedirects(true)
            .build()
        return CoilImageAuthPolicy.buildOriginScopedClient(
            baseClient = configuredBase,
            allowedOrigins = allowedOrigins,
            isKnownTailcatLoopback = isKnownTailcatLoopback,
            blockHttpsDowngradeRedirect = true
        )
    }

    internal fun downloadHttpToDownloads(
        context: Context,
        downloadUrl: String,
        fileName: String,
        mimeType: String,
        userAgent: String?,
        cookie: String?,
        bearerToken: String?,
        isZh: Boolean,
        extraOrigin: String? = null,
        baseClient: OkHttpClient = defaultOkHttpClient(),
        allowedOrigins: Collection<String> = CoilImageAuthPolicy.pairedAllowedOrigins(context, extraOrigin),
        isKnownTailcatLoopback: (String) -> Boolean = { url ->
            CoilImageAuthPolicy.isKnownTailcatLoopback(context, url)
        },
        streamWriter: (resolvedName: String, resolvedMime: String, input: InputStream) -> Unit = { name, mime, input ->
            writeStreamToDownloads(context, name, mime, input, isZh)
        }
    ): Boolean {
        toast(context, if (isZh) "开始下载 $fileName" else "Downloading $fileName")
        return try {
            val client = buildDownloadClient(
                context = context,
                baseClient = baseClient,
                extraOrigin = extraOrigin,
                allowedOrigins = allowedOrigins,
                isKnownTailcatLoopback = isKnownTailcatLoopback
            )
            val reqBuilder = Request.Builder().url(downloadUrl).get()
            if (!userAgent.isNullOrBlank()) reqBuilder.header("User-Agent", userAgent)
            if (!cookie.isNullOrBlank()) reqBuilder.header("Cookie", cookie)
            if (!bearerToken.isNullOrBlank()) reqBuilder.header("Authorization", "Bearer $bearerToken")

            client.newCall(reqBuilder.build()).execute().use { resp ->
                if (!resp.isSuccessful) {
                    throw IllegalStateException("HTTP ${resp.code}")
                }
                val body = resp.body ?: throw IllegalStateException("Empty response body")
                val finalUrl = resp.request.url.toString()
                val contentTypeHeader = resp.header("Content-Type") ?: body.contentType()?.toString()
                val resolvedName = resolveDownloadFileName(
                    finalUrl,
                    resp.header("Content-Disposition"),
                    contentTypeHeader?.substringBefore(';') ?: mimeType
                )
                val resolvedMime = contentTypeHeader?.substringBefore(';')?.trim()?.takeIf { it.isNotEmpty() } ?: mimeType
                body.byteStream().use { input ->
                    streamWriter(resolvedName, resolvedMime, input)
                }
            }
            true
        } catch (_: Throwable) {
            toast(context, if (isZh) "下载失败" else "Download failed")
            false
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

    internal class BlobDownloadBridge(
        private val context: Context,
        private val isZh: Boolean
    ) {
        @JavascriptInterface
        fun saveBase64(dataUrl: String?, fileName: String?, mimeType: String?) {
            if (dataUrl.isNullOrBlank()) return
            if (!isDataUrlWithinLimit(dataUrl, MAX_IN_MEMORY_DATA_URL_BYTES)) {
                toast(context, if (isZh) "文件过大（上限 32 MB）" else "File too large (max 32 MB)")
                return
            }
            val name = fileName?.takeIf { it.isNotBlank() } ?: "download-${System.currentTimeMillis()}"
            val mime = mimeType?.takeIf { it.isNotBlank() } ?: "application/octet-stream"
            ioExecutor.execute { saveDataUrl(context, dataUrl, name, mime, isZh) }
        }

        @JavascriptInterface
        fun onError(code: String?) {
            val msg = if (code == "blob_too_large") {
                if (isZh) "文件过大（上限 32 MB）" else "File too large (max 32 MB)"
            } else {
                if (isZh) "下载失败" else "Download failed"
            }
            toast(context, msg)
        }
    }
}
