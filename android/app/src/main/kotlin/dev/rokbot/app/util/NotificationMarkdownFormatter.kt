package dev.rokbot.app.util

import android.graphics.Typeface
import android.text.SpannableStringBuilder
import android.text.Spanned
import android.text.style.StrikethroughSpan
import android.text.style.StyleSpan
import android.text.style.TypefaceSpan
import dev.rokbot.app.data.repo.TranscriptNormalizer

/**
 * Formats agent Markdown previews into Android [Spanned] text for system notification banners
 * (`setContentText`) and expanded `BigTextStyle` views (`bigText`).
 *
 * Uses only `ParcelableSpan` subclasses (`StyleSpan`, `TypefaceSpan`, `StrikethroughSpan`)
 * so spans survive `Notification` `RemoteViews` IPC across Android versions and OEMs,
 * handles half-truncated Markdown from 200-character host previews, and falls back safely
 * to plain text if formatting fails.
 */
object NotificationMarkdownFormatter {
    private val THINK_BLOCK_REGEX = Regex("(?is)<think>.*?(?:</think>|$)")
    private val BR_TAG_REGEX = Regex("(?i)<br\\s*/?>")
    private val FENCE_LINE_REGEX = Regex("^\\s*```.*$")
    private val INLINE_FENCE_REGEX = Regex("^\\s*```([^`]+)```\\s*$")
    private val HORIZONTAL_RULE_REGEX = Regex("^\\s{0,3}(?:[-*_]\\s*){3,}$")
    private val HEADING_REGEX = Regex("^\\s{0,3}#{1,6}\\s+(.+)$")
    private val UNORDERED_LIST_REGEX = Regex("^(\\s{0,4})[-*+]\\s+(.+)$")
    private val ORDERED_LIST_REGEX = Regex("^(\\s{0,4})(\\d+)[.)]\\s+(.+)$")
    private val BLOCKQUOTE_REGEX = Regex("^\\s{0,3}>\\s?(.*)$")
    private val MULTI_NEWLINE_REGEX = Regex("\n{3,}")

    private const val MAX_EXPANDED_CHARS = 600
    private const val MAX_COLLAPSED_CHARS = 240

    @JvmStatic
    fun formatExpanded(raw: String?): CharSequence {
        if (raw.isNullOrBlank()) return ""
        return runCatching {
            val formatted = renderExpandedSpanned(raw)
            if (formatted.isBlank()) {
                val plainFallback = raw.replace(THINK_BLOCK_REGEX, " ").replace(Regex("\\s+"), " ").trim()
                if (plainFallback.isEmpty()) "" else plainFallback
            } else {
                truncateCleanly(formatted, MAX_EXPANDED_CHARS)
            }
        }.getOrElse {
            TranscriptNormalizer.stripMarkdownForPreview(raw).ifBlank { raw.trim() }
        }
    }

    @JvmStatic
    fun formatCollapsed(raw: String?): CharSequence {
        if (raw.isNullOrBlank()) return ""
        return runCatching {
            val expanded = renderExpandedSpanned(raw)
            if (expanded.isBlank()) {
                val plainFallback = raw.replace(THINK_BLOCK_REGEX, " ").replace(Regex("\\s+"), " ").trim()
                return@runCatching if (plainFallback.isEmpty()) "" else truncateCleanly(plainFallback, MAX_COLLAPSED_CHARS)
            }
            val collapsed = collapseNewlines(expanded)
            truncateCleanly(collapsed, MAX_COLLAPSED_CHARS)
        }.getOrElse {
            TranscriptNormalizer.stripMarkdownForPreview(raw).ifBlank { raw.trim() }
        }
    }

    private fun renderExpandedSpanned(raw: String): SpannableStringBuilder {
        val preCleaned = raw
            .replace("\r\n", "\n")
            .replace('\r', '\n')
            .replace(THINK_BLOCK_REGEX, " ")
            .replace(BR_TAG_REGEX, "\n")
            .replace(MULTI_NEWLINE_REGEX, "\n\n")

        val lines = preCleaned.split('\n')
        val out = SpannableStringBuilder()
        var inCodeFence = false
        var pendingBlankLine = false

        fun appendLineBreakIfNeeded() {
            if (out.isEmpty()) return
            if (pendingBlankLine) {
                if (out[out.length - 1] != '\n') out.append('\n')
                out.append('\n')
                pendingBlankLine = false
            } else if (out[out.length - 1] != '\n') {
                out.append('\n')
            }
        }

        for (idx in lines.indices) {
            val line = lines[idx]
            val trimmed = line.trim()
            val isLastLine = idx == lines.lastIndex

            val inlineFence = if (!inCodeFence) INLINE_FENCE_REGEX.matchEntire(line) else null
            if (inlineFence != null) {
                val codeText = inlineFence.groupValues[1].trim()
                if (codeText.isNotEmpty()) {
                    appendLineBreakIfNeeded()
                    val start = out.length
                    out.append(codeText)
                    out.setSpan(TypefaceSpan("monospace"), start, out.length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
                }
                continue
            }

            if (FENCE_LINE_REGEX.matches(line)) {
                inCodeFence = !inCodeFence
                continue
            }

            if (inCodeFence) {
                appendLineBreakIfNeeded()
                val start = out.length
                out.append(line)
                if (out.length > start) {
                    out.setSpan(TypefaceSpan("monospace"), start, out.length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
                }
                continue
            }

            if (trimmed.isEmpty()) {
                if (out.isNotEmpty()) pendingBlankLine = true
                continue
            }

            if (HORIZONTAL_RULE_REGEX.matches(line)) {
                continue
            }

            val headingMatch = HEADING_REGEX.matchEntire(line)
            if (headingMatch != null) {
                val content = headingMatch.groupValues[1].trim()
                if (content.isNotEmpty()) {
                    appendLineBreakIfNeeded()
                    val start = out.length
                    appendInlineMarkdown(out, content, isLastLine)
                    if (out.length > start) {
                        out.setSpan(StyleSpan(Typeface.BOLD), start, out.length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
                    }
                }
                continue
            }

            val ulMatch = UNORDERED_LIST_REGEX.matchEntire(line)
            if (ulMatch != null) {
                val indent = if (ulMatch.groupValues[1].length >= 2) "  " else ""
                val content = ulMatch.groupValues[2].trimStart()
                if (content.isNotEmpty()) {
                    appendLineBreakIfNeeded()
                    out.append(indent).append("• ")
                    appendInlineMarkdown(out, content, isLastLine)
                }
                continue
            }

            val olMatch = ORDERED_LIST_REGEX.matchEntire(line)
            if (olMatch != null) {
                val indent = if (olMatch.groupValues[1].length >= 2) "  " else ""
                val num = olMatch.groupValues[2]
                val content = olMatch.groupValues[3].trimStart()
                if (content.isNotEmpty()) {
                    appendLineBreakIfNeeded()
                    out.append(indent).append(num).append(". ")
                    appendInlineMarkdown(out, content, isLastLine)
                }
                continue
            }

            val quoteMatch = BLOCKQUOTE_REGEX.matchEntire(line)
            if (quoteMatch != null) {
                val content = quoteMatch.groupValues[1].trimStart()
                if (content.isNotEmpty()) {
                    appendLineBreakIfNeeded()
                    appendInlineMarkdown(out, content, isLastLine)
                }
                continue
            }

            val normalizedLine = line.trim()
            if (normalizedLine.isNotEmpty()) {
                appendLineBreakIfNeeded()
                appendInlineMarkdown(out, normalizedLine, isLastLine)
            }
        }

        trimBoundaryWhitespace(out)
        return out
    }

    private fun collapseNewlines(expanded: SpannableStringBuilder): SpannableStringBuilder {
        val sb = SpannableStringBuilder(expanded)
        var i = 0
        while (i < sb.length) {
            if (sb[i] == '\n') {
                var end = i + 1
                while (end < sb.length && (sb[end] == '\n' || sb[end] == ' ' || sb[end] == '\t')) {
                    end++
                }
                var start = i
                while (start > 0 && (sb[start - 1] == ' ' || sb[start - 1] == '\t')) {
                    start--
                }
                sb.replace(start, end, " ")
                i = start + 1
            } else {
                i++
            }
        }
        trimBoundaryWhitespace(sb)
        return sb
    }

    private fun trimBoundaryWhitespace(sb: SpannableStringBuilder) {
        while (sb.isNotEmpty() && sb[0].isWhitespace()) {
            sb.delete(0, 1)
        }
        while (sb.isNotEmpty() && sb[sb.length - 1].isWhitespace()) {
            sb.delete(sb.length - 1, sb.length)
        }
    }

    private fun truncateCleanly(text: CharSequence, maxChars: Int): CharSequence {
        if (text.length <= maxChars) return text
        var cut = (maxChars - 1).coerceAtLeast(1)
        if (cut > 0 && Character.isHighSurrogate(text[cut - 1])) {
            cut--
        }
        while (cut > 0 && text[cut - 1].isWhitespace()) {
            cut--
        }
        if (cut == 0) cut = maxChars - 1
        return if (text is SpannableStringBuilder) {
            val copy = SpannableStringBuilder(text.subSequence(0, cut))
            copy.append('…')
            copy
        } else {
            text.subSequence(0, cut).toString() + "…"
        }
    }

    private fun appendInlineMarkdown(
        out: SpannableStringBuilder,
        text: String,
        isLastLine: Boolean
    ) {
        var i = 0
        val len = text.length
        while (i < len) {
            val ch = text[i]

            // Backslash escape for Markdown punctuation
            if (ch == '\\' && i + 1 < len && text[i + 1] in charArrayOf('*', '_', '`', '[', ']', '~', '\\')) {
                out.append(text[i + 1])
                i += 2
                continue
            }

            // Inline code `...`
            if (ch == '`') {
                val close = text.indexOf('`', i + 1)
                if (close > i + 1) {
                    val start = out.length
                    out.append(text, i + 1, close)
                    out.setSpan(TypefaceSpan("monospace"), start, out.length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
                    i = close + 1
                    continue
                } else if (close == i + 1) {
                    i += 2
                    continue
                } else if (isLastLine) {
                    if (i + 1 < len) {
                        val start = out.length
                        out.append(text, i + 1, len)
                        out.setSpan(TypefaceSpan("monospace"), start, out.length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
                    }
                    break
                }
            }

            // Image ![alt](url) or truncated ![alt](url
            if (ch == '!' && i + 1 < len && text[i + 1] == '[') {
                val closeBracket = text.indexOf(']', i + 2)
                if (closeBracket >= i + 2 && text.getOrNull(closeBracket + 1) == '(') {
                    val closeParen = findClosingParen(text, closeBracket + 2)
                    val alt = text.substring(i + 2, closeBracket)
                    if (closeParen >= 0) {
                        if (alt.isNotEmpty()) out.append(alt)
                        i = closeParen + 1
                        continue
                    } else if (isLastLine) {
                        if (alt.isNotEmpty()) out.append(alt)
                        break
                    }
                }
            }

            // Link [text](url) or truncated [text](url
            if (ch == '[') {
                val closeBracket = text.indexOf(']', i + 1)
                if (closeBracket > i + 1 && text.getOrNull(closeBracket + 1) == '(') {
                    val closeParen = findClosingParen(text, closeBracket + 2)
                    val linkLabel = text.substring(i + 1, closeBracket)
                    if (closeParen >= 0) {
                        appendInlineMarkdown(out, linkLabel, isLastLine = false)
                        i = closeParen + 1
                        continue
                    } else if (isLastLine) {
                        appendInlineMarkdown(out, linkLabel, isLastLine = false)
                        break
                    }
                }
            }

            // Bold + Italic ***...***
            if (text.startsWith("***", i)) {
                val close = findClosingMarker(text, i + 3, "***")
                if (close > i + 3) {
                    val start = out.length
                    appendInlineMarkdown(out, text.substring(i + 3, close), isLastLine = false)
                    if (out.length > start) {
                        out.setSpan(StyleSpan(Typeface.BOLD_ITALIC), start, out.length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
                    }
                    i = close + 3
                    continue
                } else if (isLastLine) {
                    if (i + 3 < len) {
                        val start = out.length
                        appendInlineMarkdown(out, text.substring(i + 3), isLastLine = true)
                        if (out.length > start) {
                            out.setSpan(StyleSpan(Typeface.BOLD_ITALIC), start, out.length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
                        }
                    }
                    break
                }
            }

            // Bold **...**
            if (text.startsWith("**", i)) {
                val close = findClosingDoubleStar(text, i + 2)
                if (close > i + 2) {
                    val start = out.length
                    appendInlineMarkdown(out, text.substring(i + 2, close), isLastLine = false)
                    if (out.length > start) {
                        out.setSpan(StyleSpan(Typeface.BOLD), start, out.length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
                    }
                    i = close + 2
                    continue
                } else if (isLastLine) {
                    if (i + 2 < len) {
                        val start = out.length
                        appendInlineMarkdown(out, text.substring(i + 2), isLastLine = true)
                        if (out.length > start) {
                            out.setSpan(StyleSpan(Typeface.BOLD), start, out.length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
                        }
                    }
                    break
                }
            }

            // Bold __...__ (intraword underscores preserved)
            if (text.startsWith("__", i) &&
                text.getOrNull(i - 1) != '_' &&
                text.getOrNull(i + 2) != '_' &&
                isValidUnderscoreOpener(text, i, 2)
            ) {
                val close = findClosingUnderscore(text, i + 2, 2)
                if (close > i + 2) {
                    val start = out.length
                    appendInlineMarkdown(out, text.substring(i + 2, close), isLastLine = false)
                    if (out.length > start) {
                        out.setSpan(StyleSpan(Typeface.BOLD), start, out.length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
                    }
                    i = close + 2
                    continue
                } else if (isLastLine && i + 2 == len) {
                    break
                } else if (isLastLine && !text.substring(i + 2).contains('_')) {
                    val start = out.length
                    appendInlineMarkdown(out, text.substring(i + 2), isLastLine = true)
                    if (out.length > start) {
                        out.setSpan(StyleSpan(Typeface.BOLD), start, out.length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
                    }
                    break
                }
            }

            // Strikethrough ~~...~~
            if (text.startsWith("~~", i)) {
                val close = findClosingMarker(text, i + 2, "~~")
                if (close > i + 2) {
                    val start = out.length
                    appendInlineMarkdown(out, text.substring(i + 2, close), isLastLine = false)
                    if (out.length > start) {
                        out.setSpan(StrikethroughSpan(), start, out.length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
                    }
                    i = close + 2
                    continue
                } else if (isLastLine) {
                    if (i + 2 < len) {
                        val start = out.length
                        appendInlineMarkdown(out, text.substring(i + 2), isLastLine = true)
                        if (out.length > start) {
                            out.setSpan(StrikethroughSpan(), start, out.length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
                        }
                    }
                    break
                }
            }

            // Italic *...* (skip arithmetic like `2 * 3`)
            if (ch == '*' && text.getOrNull(i - 1) != '*' && text.getOrNull(i + 1) != '*') {
                val prevWs = i == 0 || text[i - 1].isWhitespace()
                val nextWs = i + 1 >= len || text[i + 1].isWhitespace()
                if (!(prevWs && nextWs)) {
                    val close = findClosingSingleStar(text, i + 1)
                    if (close > i + 1) {
                        val start = out.length
                        appendInlineMarkdown(out, text.substring(i + 1, close), isLastLine = false)
                        if (out.length > start) {
                            out.setSpan(StyleSpan(Typeface.ITALIC), start, out.length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
                        }
                        i = close + 1
                        continue
                    } else if (isLastLine) {
                        if (i + 1 == len) {
                            break
                        }
                        if (prevWs && !nextWs) {
                            val start = out.length
                            appendInlineMarkdown(out, text.substring(i + 1), isLastLine = true)
                            if (out.length > start) {
                                out.setSpan(StyleSpan(Typeface.ITALIC), start, out.length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
                            }
                            break
                        }
                    }
                }
            }

            // Italic _..._ (intraword underscores preserved)
            if (ch == '_' &&
                text.getOrNull(i - 1) != '_' &&
                text.getOrNull(i + 1) != '_' &&
                isValidUnderscoreOpener(text, i, 1)
            ) {
                val close = findClosingUnderscore(text, i + 1, 1)
                if (close > i + 1) {
                    val start = out.length
                    appendInlineMarkdown(out, text.substring(i + 1, close), isLastLine = false)
                    if (out.length > start) {
                        out.setSpan(StyleSpan(Typeface.ITALIC), start, out.length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
                    }
                    i = close + 1
                    continue
                } else if (isLastLine && i + 1 == len) {
                    break
                }
            }

            out.append(ch)
            i++
        }
    }

    private fun findClosingParen(text: String, from: Int): Int {
        var depth = 1
        var idx = from
        while (idx < text.length) {
            when (text[idx]) {
                '(' -> depth++
                ')' -> {
                    depth--
                    if (depth == 0) return idx
                }
            }
            idx++
        }
        return -1
    }

    private fun findClosingMarker(text: String, from: Int, marker: String): Int {
        var idx = from
        while (idx <= text.length - marker.length) {
            if (text.startsWith(marker, idx)) return idx
            idx++
        }
        return -1
    }

    private fun findClosingDoubleStar(text: String, from: Int): Int {
        var idx = from
        while (idx <= text.length - 2) {
            if (text.startsWith("***", idx)) {
                // Allow the inner single `*` to close an inner italic span (e.g. `**hello *world***`)
                return idx + 1
            }
            if (text.startsWith("**", idx)) {
                return idx
            }
            idx++
        }
        return -1
    }

    private fun findClosingSingleStar(text: String, from: Int): Int {
        var idx = from
        while (idx < text.length) {
            if (text[idx] == '*' && text.getOrNull(idx - 1) != '*' && text.getOrNull(idx + 1) != '*') {
                val prevWs = text[idx - 1].isWhitespace()
                if (!prevWs) return idx
            }
            idx++
        }
        return -1
    }

    private fun isWordOrUnderscore(ch: Char?): Boolean =
        ch != null && (ch.isLetterOrDigit() || ch == '_')

    private fun isValidUnderscoreOpener(text: String, index: Int, len: Int): Boolean {
        val prev = text.getOrNull(index - 1)
        val next = text.getOrNull(index + len)
        if (isWordOrUnderscore(prev)) return false
        return next != null && !next.isWhitespace() && next != '_'
    }

    private fun isValidUnderscoreCloser(text: String, index: Int, len: Int): Boolean {
        val prev = text.getOrNull(index - 1)
        val next = text.getOrNull(index + len)
        if (prev == null || prev.isWhitespace() || prev == '_') return false
        return !isWordOrUnderscore(next)
    }

    private fun findClosingUnderscore(text: String, from: Int, len: Int): Int {
        val marker = if (len == 2) "__" else "_"
        var idx = from
        while (idx <= text.length - len) {
            if (text.startsWith(marker, idx) &&
                text.getOrNull(idx - 1) != '_' &&
                text.getOrNull(idx + len) != '_' &&
                isValidUnderscoreCloser(text, idx, len)
            ) {
                return idx
            }
            idx++
        }
        return -1
    }
}
