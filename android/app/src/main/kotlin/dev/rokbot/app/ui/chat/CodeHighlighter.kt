package dev.rokbot.app.ui.chat

import android.util.LruCache
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight

object CodeHighlighter {
    private const val MAX_CACHE_CODE_LEN = 24_000
    private val cache = LruCache<String, AnnotatedString>(192)

    private val hashCommentLangs = setOf("py", "python", "sh", "bash", "zsh", "yaml", "yml", "toml", "rb", "ruby")

    private val darkBaseStyle = SpanStyle(color = Color(0xFFE4E4E7))
    private val lightBaseStyle = SpanStyle(color = Color(0xFF1E293B))
    private val darkKwStyle = SpanStyle(color = Color(0xFFC084FC), fontWeight = FontWeight.SemiBold)
    private val lightKwStyle = SpanStyle(color = Color(0xFF7C3AED), fontWeight = FontWeight.SemiBold)
    private val darkStrStyle = SpanStyle(color = Color(0xFF4ADE80))
    private val lightStrStyle = SpanStyle(color = Color(0xFF15803D))
    private val darkNumStyle = SpanStyle(color = Color(0xFFFBBF24))
    private val lightNumStyle = SpanStyle(color = Color(0xFFB45309))
    private val darkCommentStyle = SpanStyle(color = Color(0xFF71717A), fontStyle = FontStyle.Italic)
    private val lightCommentStyle = SpanStyle(color = Color(0xFF94A3B8), fontStyle = FontStyle.Italic)
    private val darkTypeStyle = SpanStyle(color = Color(0xFF60A5FA))
    private val lightTypeStyle = SpanStyle(color = Color(0xFF2563EB))

    private val keywords = setOf(
        "fun", "val", "var", "class", "object", "interface", "enum", "sealed", "data",
        "override", "private", "public", "internal", "protected", "suspend", "inline",
        "return", "if", "else", "when", "for", "while", "do", "break", "continue",
        "try", "catch", "finally", "throw", "import", "package", "as", "is", "in",
        "function", "const", "let", "async", "await", "export", "default", "from",
        "type", "struct", "impl", "fn", "pub", "mut", "use", "mod", "match",
        "def", "elif", "lambda", "with", "yield", "pass", "raise", "except",
        "true", "false", "null", "nil", "None", "True", "False", "this", "self", "super",
        "SELECT", "FROM", "WHERE", "INSERT", "UPDATE", "DELETE", "JOIN", "ORDER", "BY"
    )

    fun highlight(code: String, lang: String, isDark: Boolean): AnnotatedString {
        val normLang = lang.lowercase()
        val cacheKey = if (code.length <= MAX_CACHE_CODE_LEN) {
            "${if (isDark) 1 else 0}|$normLang|${code.length}|${code.hashCode()}"
        } else {
            null
        }
        if (cacheKey != null) {
            val cached = synchronized(cache) { cache.get(cacheKey) }
            if (cached != null && cached.text == code) {
                return cached
            }
        }

        val baseStyle = if (isDark) darkBaseStyle else lightBaseStyle
        val kwStyle = if (isDark) darkKwStyle else lightKwStyle
        val strStyle = if (isDark) darkStrStyle else lightStrStyle
        val numStyle = if (isDark) darkNumStyle else lightNumStyle
        val commentStyle = if (isDark) darkCommentStyle else lightCommentStyle
        val typeStyle = if (isDark) darkTypeStyle else lightTypeStyle

        val result = buildAnnotatedString {
            append(code)
            addStyle(baseStyle, 0, code.length)

            var i = 0
            val n = code.length
            val isHashCommentLang = normLang in hashCommentLangs

            while (i < n) {
                val c = code[i]
                // Line comments // or #
                if ((c == '/' && i + 1 < n && code[i + 1] == '/') ||
                    (isHashCommentLang && c == '#')
                ) {
                    val end = code.indexOf('\n', i).let { if (it < 0) n else it }
                    addStyle(commentStyle, i, end)
                    i = end
                    continue
                }
                // Block comments /* ... */
                if (c == '/' && i + 1 < n && code[i + 1] == '*') {
                    val end = code.indexOf("*/", i + 2).let { if (it < 0) n else it + 2 }
                    addStyle(commentStyle, i, end)
                    i = end
                    continue
                }
                // Strings "..." or '...' or `...`
                if (c == '"' || c == '\'' || c == '`') {
                    val quote = c
                    var j = i + 1
                    while (j < n) {
                        if (code[j] == '\\' && j + 1 < n) {
                            j += 2
                            continue
                        }
                        if (code[j] == quote) {
                            j++
                            break
                        }
                        if (code[j] == '\n' && quote != '`') break
                        j++
                    }
                    addStyle(strStyle, i, j)
                    i = j
                    continue
                }
                // Numbers
                if (c.isDigit() && (i == 0 || !code[i - 1].isLetterOrDigit())) {
                    var j = i + 1
                    while (j < n && (code[j].isLetterOrDigit() || code[j] == '.' || code[j] == '_')) j++
                    addStyle(numStyle, i, j)
                    i = j
                    continue
                }
                // Identifiers / keywords / PascalCase types
                if (c.isLetter() || c == '_') {
                    var j = i + 1
                    while (j < n && (code[j].isLetterOrDigit() || code[j] == '_')) j++
                    val word = code.substring(i, j)
                    if (word in keywords) {
                        addStyle(kwStyle, i, j)
                    } else if (word.first().isUpperCase() && word.any { it.isLowerCase() }) {
                        addStyle(typeStyle, i, j)
                    }
                    i = j
                    continue
                }
                i++
            }
        }
        if (cacheKey != null) {
            synchronized(cache) { cache.put(cacheKey, result) }
        }
        return result
    }
}
