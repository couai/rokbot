package dev.rokbot.app.ui.chat

import androidx.compose.foundation.layout.Spacer
import androidx.compose.ui.draw.drawWithCache
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import java.util.Locale

/**
 * 17 distinct folded-page file kinds for [FileKindIcon] & [FileAttachmentCardView].
 */
enum class FileKind(
    val badge: String,
    val accent: Color,
    val foldTint: Color,
    val surfaceTint: Color
) {
    PDF("PDF", Color(0xFFE5484D), Color(0xFFF3B0B2), Color(0xFFFFF0F0)),
    PPT("PPT", Color(0xFFF76B15), Color(0xFFFAC29E), Color(0xFFFFF4EC)),
    XLS("XLS", Color(0xFF30A46C), Color(0xFFA3DEC1), Color(0xFFEDF9F2)),
    CSV("CSV", Color(0xFF12A594), Color(0xFF9DE0D6), Color(0xFFECFAF7)),
    DOCX("DOC", Color(0xFF0090FF), Color(0xFF9AD1FF), Color(0xFFEEF7FF)),
    AUDIO("AUD", Color(0xFF8E4EC6), Color(0xFFD0B2EA), Color(0xFFF6EEFC)),
    VIDEO("VID", Color(0xFF5B5BD6), Color(0xFFB7B7F0), Color(0xFFF1F1FD)),
    ARCHIVE("ZIP", Color(0xFFE59500), Color(0xFFF5D491), Color(0xFFFFF8E7)),
    JSON("JSON", Color(0xFF0797B9), Color(0xFF97D9E9), Color(0xFFECF9FC)),
    CODE("CODE", Color(0xFF0D9488), Color(0xFF94D7D0), Color(0xFFECFAF8)),
    MARKDOWN("MD", Color(0xFF3E63DD), Color(0xFFACBDF4), Color(0xFFF0F4FE)),
    TXT("TXT", Color(0xFF6E6E73), Color(0xFFC4C4C8), Color(0xFFF5F5F7)),
    HTML("HTML", Color(0xFFE54D2E), Color(0xFFF5B2A3), Color(0xFFFFF0ED)),
    CONFIG("CFG", Color(0xFFAB4ABA), Color(0xFFDFB3E5), Color(0xFFFAF0FC)),
    IMAGE("IMG", Color(0xFFE93D82), Color(0xFFF7ABC9), Color(0xFFFFEFF5)),
    FONT("FONT", Color(0xFFAD7F58), Color(0xFFDFC7B3), Color(0xFFFAF5F0)),
    GENERIC("FILE", Color(0xFF8D8D93), Color(0xFFD1D1D6), Color(0xFFF4F4F6))
}

fun classifyFileKind(fileName: String, mimeType: String? = null): FileKind {
    val ext = fileName.substringAfterLast('.', "").lowercase(Locale.US)
    val mime = mimeType?.lowercase(Locale.US).orEmpty()
    return when {
        ext == "pdf" || mime == "application/pdf" -> FileKind.PDF
        ext in setOf("ppt", "pptx", "key", "odp") || mime.contains("presentation") -> FileKind.PPT
        ext in setOf("xls", "xlsx", "numbers", "ods") || mime.contains("spreadsheet") || mime.contains("excel") -> FileKind.XLS
        ext in setOf("csv", "tsv") || mime == "text/csv" || mime == "text/tab-separated-values" -> FileKind.CSV
        ext in setOf("doc", "docx", "pages", "odt", "rtf") || mime.contains("wordprocessing") || mime.contains("msword") -> FileKind.DOCX
        ext in setOf("mp3", "m4a", "wav", "ogg", "aac", "flac", "opus", "wma") || mime.startsWith("audio/") -> FileKind.AUDIO
        ext in setOf("mp4", "mov", "webm", "mkv", "avi", "m4v", "mpeg", "mpg", "ogv") || mime.startsWith("video/") -> FileKind.VIDEO
        ext in setOf("zip", "tar", "gz", "tgz", "bz2", "xz", "7z", "rar", "jar") || mime.contains("zip") || mime.contains("compressed") -> FileKind.ARCHIVE
        ext in setOf("json", "jsonl", "ndjson") || mime == "application/json" -> FileKind.JSON
        ext in setOf("html", "htm", "xhtml") || mime == "text/html" -> FileKind.HTML
        ext in setOf("md", "markdown", "mdx") || mime == "text/markdown" -> FileKind.MARKDOWN
        ext in setOf("yaml", "yml", "toml", "ini", "conf", "env", "properties", "xml", "plist") || mime == "application/xml" || mime == "text/xml" -> FileKind.CONFIG
        ext in setOf(
            "kt", "kts", "java", "swift", "m", "mm", "c", "cc", "cpp", "h", "hpp",
            "js", "mjs", "cjs", "ts", "tsx", "jsx", "py", "rb", "go", "rs",
            "sh", "bash", "zsh", "sql", "css", "scss", "dart", "php", "lua", "r"
        ) -> FileKind.CODE
        ext in setOf("png", "jpg", "jpeg", "webp", "gif", "heic", "heif", "bmp", "svg", "ico", "tiff") || mime.startsWith("image/") -> FileKind.IMAGE
        ext in setOf("ttf", "otf", "woff", "woff2") || mime.startsWith("font/") -> FileKind.FONT
        ext in setOf("txt", "log", "text", "out") || mime.startsWith("text/plain") -> FileKind.TXT
        else -> FileKind.GENERIC
    }
}

/**
 * Cleanroom folded-page vector icon with 17 distinct color-coded file categories.
 */
@Composable
fun FileKindIcon(
    fileName: String,
    mimeType: String? = null,
    size: Dp = 44.dp,
    modifier: Modifier = Modifier
) {
    val kind = remember(fileName, mimeType) { classifyFileKind(fileName, mimeType) }
    val scaleFactor = size.value / 44f

    Box(
        modifier = modifier.size(size),
        contentAlignment = Alignment.Center
    ) {
        Spacer(
            modifier = Modifier
                .size(size)
                .drawWithCache {
                    val w = this.size.width
                    val h = this.size.height
                    val docL = w * 0.14f
                    val docR = w * 0.86f
                    val docT = h * 0.08f
                    val docB = h * 0.92f
                    val fold = w * 0.24f
                    val r = w * 0.11f

                    val pagePath = Path().apply {
                        moveTo(docL + r, docT)
                        lineTo(docR - fold, docT)
                        lineTo(docR, docT + fold)
                        lineTo(docR, docB - r)
                        quadraticTo(docR, docB, docR - r, docB)
                        lineTo(docL + r, docB)
                        quadraticTo(docL, docB, docL, docB - r)
                        lineTo(docL, docT + r)
                        quadraticTo(docL, docT, docL + r, docT)
                        close()
                    }
                    val pageStroke = Stroke(width = (1.1f * scaleFactor).dp.toPx())
                    val pageStrokeColor = kind.accent.copy(alpha = 0.28f)

                    // Dog-ear folded corner
                    val cornerPath = Path().apply {
                        moveTo(docR - fold, docT)
                        lineTo(docR - fold, docT + fold - (r * 0.35f))
                        quadraticTo(docR - fold, docT + fold, docR - fold + (r * 0.35f), docT + fold)
                        lineTo(docR, docT + fold)
                        close()
                    }

                    // Subtle colored ribbon pill near bottom of page
                    val pillW = (docR - docL) * 0.82f
                    val pillH = h * 0.28f
                    val pillL = (w - pillW) * 0.5f
                    val pillT = docB - pillH - h * 0.10f
                    val pillTopLeft = Offset(pillL, pillT)
                    val pillSize = Size(pillW, pillH)
                    val pillCorner = CornerRadius(pillH * 0.32f, pillH * 0.32f)

                    // Decorative subtle lines or icon accent at top-left
                    val lineColor = kind.accent.copy(alpha = 0.45f)
                    val strokeW = (1.4f * scaleFactor).dp.toPx()
                    val line1Start = Offset(docL + w * 0.12f, docT + h * 0.24f)
                    val line1End = Offset(docR - fold - w * 0.06f, docT + h * 0.24f)
                    val line2Start = Offset(docL + w * 0.12f, docT + h * 0.36f)
                    val line2End = Offset(docR - w * 0.14f, docT + h * 0.36f)

                    onDrawBehind {
                        drawPath(path = pagePath, color = kind.surfaceTint)
                        drawPath(path = pagePath, color = pageStrokeColor, style = pageStroke)
                        drawPath(path = cornerPath, color = kind.foldTint)
                        drawRoundRect(
                            color = kind.accent,
                            topLeft = pillTopLeft,
                            size = pillSize,
                            cornerRadius = pillCorner
                        )
                        drawLine(
                            color = lineColor,
                            start = line1Start,
                            end = line1End,
                            strokeWidth = strokeW,
                            cap = StrokeCap.Round
                        )
                        drawLine(
                            color = lineColor,
                            start = line2Start,
                            end = line2End,
                            strokeWidth = strokeW,
                            cap = StrokeCap.Round
                        )
                    }
                }
        )

        val labelSize = (8.5f * scaleFactor).coerceIn(6.5f, 14f).sp
        Text(
            text = kind.badge,
            color = Color.White,
            fontSize = labelSize,
            fontWeight = FontWeight.Bold,
            lineHeight = labelSize,
            modifier = Modifier
                .align(Alignment.BottomCenter)
                .padding(bottom = size * 0.17f)
        )
    }
}
