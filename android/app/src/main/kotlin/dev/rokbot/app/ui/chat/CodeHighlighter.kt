package dev.rokbot.app.ui.chat

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight

object CodeHighlighter {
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
        val baseColor = if (isDark) Color(0xFFE4E4E7) else Color(0xFF1E293B)
        val kwColor = if (isDark) Color(0xFFC084FC) else Color(0xFF7C3AED)
        val strColor = if (isDark) Color(0xFF4ADE80) else Color(0xFF15803D)
        val numColor = if (isDark) Color(0xFFFBBF24) else Color(0xFFB45309)
        val commentColor = if (isDark) Color(0xFF71717A) else Color(0xFF94A3B8)
        val typeColor = if (isDark) Color(0xFF60A5FA) else Color(0xFF2563EB)

        return buildAnnotatedString {
            append(code)
            addStyle(SpanStyle(color = baseColor), 0, code.length)

            var i = 0
            val n = code.length
            val isHashCommentLang = lang.lowercase() in setOf("py", "python", "sh", "bash", "zsh", "yaml", "yml", "toml", "rb", "ruby")

            while (i < n) {
                val c = code[i]
                // Line comments // or #
                if ((c == '/' && i + 1 < n && code[i + 1] == '/') ||
                    (isHashCommentLang && c == '#')
                ) {
                    val end = code.indexOf('\n', i).let { if (it < 0) n else it }
                    addStyle(SpanStyle(color = commentColor, fontStyle = FontStyle.Italic), i, end)
                    i = end
                    continue
                }
                // Block comments /* ... */
                if (c == '/' && i + 1 < n && code[i + 1] == '*') {
                    val end = code.indexOf("*/", i + 2).let { if (it < 0) n else it + 2 }
                    addStyle(SpanStyle(color = commentColor, fontStyle = FontStyle.Italic), i, end)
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
                    addStyle(SpanStyle(color = strColor), i, j)
                    i = j
                    continue
                }
                // Numbers
                if (c.isDigit() && (i == 0 || !code[i - 1].isLetterOrDigit())) {
                    var j = i + 1
                    while (j < n && (code[j].isLetterOrDigit() || code[j] == '.' || code[j] == '_')) j++
                    addStyle(SpanStyle(color = numColor), i, j)
                    i = j
                    continue
                }
                // Identifiers / keywords / PascalCase types
                if (c.isLetter() || c == '_') {
                    var j = i + 1
                    while (j < n && (code[j].isLetterOrDigit() || code[j] == '_')) j++
                    val word = code.substring(i, j)
                    if (word in keywords) {
                        addStyle(SpanStyle(color = kwColor, fontWeight = FontWeight.SemiBold), i, j)
                    } else if (word.first().isUpperCase() && word.any { it.isLowerCase() }) {
                        addStyle(SpanStyle(color = typeColor), i, j)
                    }
                    i = j
                    continue
                }
                i++
            }
        }
    }
}
