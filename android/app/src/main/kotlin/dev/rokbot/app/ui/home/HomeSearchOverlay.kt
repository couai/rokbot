package dev.rokbot.app.ui.home

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.input.nestedscroll.NestedScrollConnection
import androidx.compose.ui.input.nestedscroll.NestedScrollSource
import androidx.compose.ui.input.nestedscroll.nestedScroll
import androidx.compose.ui.layout.boundsInWindow
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.PlatformTextStyle
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.rokbot.app.data.model.AgentSummary
import dev.rokbot.app.data.model.AutomationItem
import dev.rokbot.app.data.model.SearchAgentHit
import dev.rokbot.app.data.model.SearchCoverage
import dev.rokbot.app.data.model.SearchMediaHit
import dev.rokbot.app.data.repo.ChatRepository
import dev.rokbot.app.data.repo.TranscriptNormalizer
import dev.rokbot.app.ui.components.AgentAvatar
import dev.rokbot.app.ui.components.SingleAvatarCore
import dev.rokbot.app.ui.components.rememberRokBotHaptics
import dev.rokbot.app.ui.components.rokBotSoftShadow
import dev.rokbot.app.ui.theme.LocalIsChinese
import dev.rokbot.app.ui.theme.RokBotPalette
import dev.rokbot.app.ui.theme.TimeFormatter
import dev.rokbot.app.ui.theme.tr
import dev.rokbot.design.tokens.RokBotRadius
import dev.rokbot.design.tokens.RokBotSize
import dev.rokbot.design.tokens.RokBotType
import dev.rokbot.design.tokens.glassStroke
import dev.rokbot.design.tokens.glassSurface
import dev.rokbot.nativeapp.Storage
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import java.text.Normalizer
import java.util.Locale

internal enum class HomeSearchFilter(val id: String, val labelZh: String, val labelEn: String) {
    ALL("all", "全部", "All"),
    MESSAGES("messages", "消息", "Messages"),
    BOTS("bots", "Bot", "Bots"),
    GROUPS("groups", "群聊", "Group chats"),
    FILES("files", "文件", "Files"),
    ROUTINES("routines", "定时任务", "Routines"),
    SETTINGS("settings", "设置", "Settings")
}

internal data class RoutineSearchRecord(
    val agent: AgentSummary,
    val automation: AutomationItem
)

@Stable
internal class HomeSearchCacheSnapshot {
    var messageHits by mutableStateOf<List<SearchAgentHit>>(emptyList())
    var messageCoverage by mutableStateOf<SearchCoverage?>(null)
    var messageContinuation by mutableStateOf<String?>(null)
    var answeredMessageQuery by mutableStateOf("")
    var messageError by mutableStateOf<String?>(null)

    var fileHits by mutableStateOf<List<SearchMediaHit>>(emptyList())
    var fileCoverage by mutableStateOf<SearchCoverage?>(null)
    var fileContinuation by mutableStateOf<String?>(null)
    var answeredFileQuery by mutableStateOf("")
    var fileError by mutableStateOf<String?>(null)

    var routines by mutableStateOf<List<RoutineSearchRecord>>(emptyList())
    var routinesLoaded by mutableStateOf(false)

    fun clear() {
        messageHits = emptyList()
        messageCoverage = null
        messageContinuation = null
        answeredMessageQuery = ""
        messageError = null
        fileHits = emptyList()
        fileCoverage = null
        fileContinuation = null
        answeredFileQuery = ""
        fileError = null
        routines = emptyList()
        routinesLoaded = false
    }
}

/**
 * Pure, locale-friendly search normalization, multi-term scoring, and highlight-span extraction
 * matching Android 1.31.0 `SearchScoring` behavior.
 */
internal object SearchScoring {
    private val DIACRITICS_REGEX = Regex("\\p{Mn}+")
    private val WHITESPACE_REGEX = Regex("\\s+")
    private val COMPACT_STRIP_REGEX = Regex("[\\s\\-_/·()（）]+")
    private val CJK_REGEX = Regex("[\\u4e00-\\u9fff]")
    private val WORD_REGEX = Regex("[\\p{L}\\p{N}]+")
    private val SEPARATOR_CHARS = setOf(' ', '\t', '\n', '-', '_', '/', '·', '(', ')', '（', '）', '.', ':', '：', ',')

    private fun isWordBoundaryChar(ch: Char?): Boolean {
        if (ch == null) return true
        return ch in SEPARATOR_CHARS || !ch.isLetterOrDigit()
    }

    fun damerauLevenshtein(a: String, b: String, maxDist: Int): Int {
        val n = a.length
        val m = b.length
        if (kotlin.math.abs(n - m) > maxDist) return maxDist + 1
        if (n == 0) return if (m <= maxDist) m else maxDist + 1
        if (m == 0) return if (n <= maxDist) n else maxDist + 1

        val dp = Array(n + 1) { IntArray(m + 1) }
        for (i in 0..n) dp[i][0] = i
        for (j in 0..m) dp[0][j] = j

        for (i in 1..n) {
            var rowMin = maxDist + 1
            val ca = a[i - 1]
            for (j in 1..m) {
                val cb = b[j - 1]
                val cost = if (ca == cb) 0 else 1
                var v = minOf(
                    dp[i - 1][j] + 1,
                    dp[i][j - 1] + 1,
                    dp[i - 1][j - 1] + cost
                )
                if (i > 1 && j > 1 && ca == b[j - 2] && a[i - 2] == cb) {
                    v = minOf(v, dp[i - 2][j - 2] + 1)
                }
                dp[i][j] = v
                if (v < rowMin) rowMin = v
            }
            if (rowMin > maxDist) return maxDist + 1
        }
        return dp[n][m]
    }

    private data class SubsequenceMatch(
        val positions: List<Int>,
        val span: Int,
        val consecutiveCount: Int,
        val wordStartCount: Int
    )

    private fun findCompactSubsequence(normTarget: String, term: String): SubsequenceMatch? {
        val tLen = normTarget.length
        val qLen = term.length
        if (qLen == 0 || qLen > tLen) return null

        var best: SubsequenceMatch? = null
        var bestScore = Int.MIN_VALUE
        val firstChar = term[0]

        for (start in 0..(tLen - qLen)) {
            if (normTarget[start] != firstChar) continue
            val positions = ArrayList<Int>(qLen)
            positions.add(start)
            var pos = start + 1
            var consecutiveCount = 0
            var wordStartCount = if (isWordBoundaryChar(if (start > 0) normTarget[start - 1] else null)) 1 else 0
            var ok = true

            for (qi in 1 until qLen) {
                val ch = term[qi]
                val prevPos = positions[qi - 1]
                var chosen = -1
                var chosenPriority = -1
                for (i in pos until tLen) {
                    if (normTarget[i] != ch) continue
                    val prevCh = if (i > 0) normTarget[i - 1] else null
                    val priority = when {
                        i == prevPos + 1 -> 3
                        isWordBoundaryChar(prevCh) -> 2
                        else -> 1
                    }
                    if (chosen == -1 || priority > chosenPriority) {
                        chosen = i
                        chosenPriority = priority
                        if (priority == 3) break
                    }
                    if (chosen != -1 && i - prevPos > qLen * 4 + 4) break
                }
                if (chosen == -1) {
                    ok = false
                    break
                }
                if (chosen == prevPos + 1) consecutiveCount += 1
                if (isWordBoundaryChar(if (chosen > 0) normTarget[chosen - 1] else null)) wordStartCount += 1
                positions.add(chosen)
                pos = chosen + 1
            }

            if (!ok) continue
            val span = positions.last() - positions.first() + 1
            val score = wordStartCount * 28 + consecutiveCount * 22 - (span - qLen) * 8
            if (score > bestScore) {
                bestScore = score
                best = SubsequenceMatch(positions, span, consecutiveCount, wordStartCount)
            }
        }
        return best
    }

    private fun passesSubsequenceGate(match: SubsequenceMatch, term: String): Boolean {
        val qLen = term.length
        if (CJK_REGEX.containsMatchIn(term)) {
            return match.span <= qLen * 4 + 2
        }
        if (qLen == 2) {
            return match.wordStartCount == 2 || match.span <= 3
        }
        return (match.wordStartCount >= 2 && match.span <= qLen * 6) ||
            match.span <= qLen * 2 + 2 ||
            (match.consecutiveCount >= qLen - 2 && match.span <= qLen * 3)
    }

    fun fuzzyScoreTerm(target: String, rawTerm: String): Int {
        val normTarget = normalize(target)
        val term = normalize(rawTerm)
        if (normTarget.isEmpty() || term.isEmpty()) return 0

        if (normTarget == term) return 1000
        if (normTarget.startsWith(term)) return 750

        var searchFrom = 0
        var firstSubIdx = -1
        while (searchFrom < normTarget.length) {
            val idx = normTarget.indexOf(term, searchFrom)
            if (idx < 0) break
            if (firstSubIdx == -1) firstSubIdx = idx
            if (idx == 0 || isWordBoundaryChar(normTarget[idx - 1])) return 560
            searchFrom = idx + 1
        }
        if (firstSubIdx >= 0) return 400

        val compact = COMPACT_STRIP_REGEX.replace(normTarget, "")
        val compactTerm = COMPACT_STRIP_REGEX.replace(term, "")
        if (compactTerm.isNotEmpty() && compact.isNotEmpty()) {
            if (compact == compactTerm) return 720
            if (compact.startsWith(compactTerm)) return 520
            if (compact.contains(compactTerm)) return 360
        }

        if (term.length >= 2) {
            val sub = findCompactSubsequence(normTarget, term)
            if (sub != null && passesSubsequenceGate(sub, term)) {
                val raw = 160 + sub.wordStartCount * 28 + sub.consecutiveCount * 22 - (sub.span - term.length) * 8
                return raw.coerceIn(120, 320)
            }
        }

        if (term.length >= 4 && !CJK_REGEX.containsMatchIn(term)) {
            val maxDist = if (term.length >= 7) 2 else 1
            val words = WORD_REGEX.findAll(normTarget).map { it.value }.toList()
            val candidates = if (compact.length <= term.length + maxDist + 2) words + compact else words
            var bestTypo = 0

            for (w in candidates) {
                if (kotlin.math.abs(w.length - term.length) <= maxDist) {
                    if (term.length == 4 && w.isNotEmpty() && w[0] != term[0]) continue
                    val d = damerauLevenshtein(term, w, maxDist)
                    if (d <= maxDist) {
                        val s = (if (d == 1) 150 else 100) + (if (w.isNotEmpty() && w[0] == term[0]) 20 else 0)
                        if (s > bestTypo) bestTypo = s
                    }
                }
                if (term.length >= 5 && w.length > term.length && w[0] == term[0]) {
                    val d = damerauLevenshtein(term, w.substring(0, term.length), 1)
                    if (d <= 1 && 130 > bestTypo) bestTypo = 130
                }
            }
            if (bestTypo > 0) return bestTypo
        }

        return 0
    }

    fun fuzzyScoreFields(fields: List<Pair<String, Int>>, query: String): Int {
        val terms = tokenize(query)
        if (terms.isEmpty()) return 1
        if (fields.isEmpty()) return 0

        var total = 0
        var allInPrimary = true
        for (term in terms) {
            var bestForTerm = 0
            for (i in fields.indices) {
                val (text, weight) = fields[i]
                if (text.isEmpty()) continue
                val s = fuzzyScoreTerm(text, term)
                if (i == 0 && s <= 0) allInPrimary = false
                val weighted = s * weight
                if (weighted > bestForTerm) bestForTerm = weighted
            }
            if (bestForTerm <= 0) return 0
            total += bestForTerm
        }
        val avg = total / terms.size
        return if (allInPrimary && fields[0].first.isNotEmpty()) avg + 500 else avg
    }

    fun findFuzzyHighlightRanges(text: String, query: String): List<IntRange> {
        val terms = tokenize(query)
        if (text.isEmpty() || terms.isEmpty()) return emptyList()

        val normChars = StringBuilder(text.length)
        val indexMap = IntArray(text.length * 4)
        var mapLen = 0
        for (i in text.indices) {
            val piece = Normalizer.normalize(text[i].toString(), Normalizer.Form.NFKD)
            for (ch in piece) {
                if (Character.getType(ch) == Character.NON_SPACING_MARK.toInt()) continue
                if (mapLen < indexMap.size) {
                    normChars.append(ch.lowercaseChar())
                    indexMap[mapLen++] = i
                }
            }
        }
        val normText = normChars.toString()
        if (normText.isEmpty()) return emptyList()

        val rawRanges = mutableListOf<IntRange>()
        for (term in terms) {
            var foundAny = false
            var start = 0
            while (start < normText.length) {
                val found = normText.indexOf(term, start)
                if (found < 0) break
                foundAny = true
                val endNorm = (found + term.length - 1).coerceAtMost(mapLen - 1)
                val origStart = indexMap[found]
                val origEnd = indexMap[endNorm]
                if (origStart in text.indices && origEnd in origStart until text.length) {
                    rawRanges.add(origStart..origEnd)
                }
                start = found + term.length.coerceAtLeast(1)
            }
            if (!foundAny && term.length >= 2) {
                val sub = findCompactSubsequence(normText, term)
                if (sub != null && passesSubsequenceGate(sub, term)) {
                    for (p in sub.positions) {
                        if (p in 0 until mapLen) {
                            val origIdx = indexMap[p]
                            if (origIdx in text.indices) {
                                rawRanges.add(origIdx..origIdx)
                            }
                        }
                    }
                }
            }
        }
        if (rawRanges.isEmpty()) return emptyList()
        rawRanges.sortBy { it.first }
        val merged = mutableListOf<IntRange>()
        var current = rawRanges[0]
        for (i in 1 until rawRanges.size) {
            val next = rawRanges[i]
            if (next.first <= current.last + 1) {
                current = current.first..maxOf(current.last, next.last)
            } else {
                merged.add(current)
                current = next
            }
        }
        merged.add(current)
        return merged
    }

    fun rankSettings(
        items: List<SettingsSearchItem> = SettingsSearchCatalog.allItems,
        query: String,
        isMember: Boolean,
        isZh: Boolean
    ): List<SettingsSearchItem> {
        val visible = if (isMember) items.filter { !it.hideForMember } else items
        val terms = tokenize(query)
        if (terms.isEmpty()) {
            return visible.filter { it.isSection }
        }
        return visible.mapIndexedNotNull { idx, item ->
            val fields = buildList {
                add((if (isZh) item.titleZh else item.titleEn) to 6)
                add((if (isZh) item.titleEn else item.titleZh) to 5)
                for (kw in item.keywords) add(kw to 4)
                add((if (isZh) item.subtitleZh else item.subtitleEn) to 2)
                add((if (isZh) item.subtitleEn else item.subtitleZh) to 2)
                add((if (isZh) item.sectionZh else item.sectionEn) to 2)
                add((if (isZh) item.sectionEn else item.sectionZh) to 2)
            }
            val score = fuzzyScoreFields(fields, query)
            if (score > 0) Triple(item, score, idx) else null
        }.sortedWith(compareByDescending<Triple<SettingsSearchItem, Int, Int>> { it.second }.thenBy { it.third })
            .map { it.first }
    }

    fun normalize(raw: String): String {
        if (raw.isBlank()) return ""
        val decomposed = Normalizer.normalize(raw, Normalizer.Form.NFKD)
        val stripped = DIACRITICS_REGEX.replace(decomposed, "")
        return WHITESPACE_REGEX.replace(stripped.lowercase(Locale.ROOT), " ").trim()
    }

    fun tokenize(query: String): List<String> {
        val norm = normalize(query)
        if (norm.isEmpty()) return emptyList()
        return norm.split(' ').filter { it.isNotEmpty() }.distinct()
    }

    fun isSameQuery(a: String?, b: String?): Boolean = normalize(a.orEmpty()) == normalize(b.orEmpty())

    /**
     * Scores a single normalized target string against query terms.
     * Every term must be present; higher scores favor exact, prefix, and word-boundary hits.
     */
    fun score(target: String, terms: List<String>): Int {
        if (terms.isEmpty()) return 1
        val norm = normalize(target)
        if (norm.isEmpty()) return 0
        var total = 0
        for (term in terms) {
            val idx = norm.indexOf(term)
            if (idx < 0) return 0
            total += when {
                norm == term -> 1000
                idx == 0 -> 600
                !norm[idx - 1].isLetterOrDigit() -> 400
                else -> 200
            }
        }
        return total / terms.size
    }

    /**
     * Scores across weighted fields while also allowing multi-term queries split across fields
     * (e.g. matching Bot name + description).
     */
    fun scoreFields(fields: List<Pair<String, Int>>, terms: List<String>): Int {
        if (terms.isEmpty()) return 1
        var best = 0
        for ((text, weight) in fields) {
            val s = score(text, terms)
            if (s > 0) {
                best = maxOf(best, s * weight)
            }
        }
        if (best > 0) return best
        val combined = fields.joinToString(" ") { it.first }
        return score(combined, terms)
    }

    fun rankAgents(
        agents: List<AgentSummary>,
        pinnedIds: List<String>,
        query: String,
        filter: HomeSearchFilter
    ): List<AgentSummary> {
        val scoped = when (filter) {
            HomeSearchFilter.BOTS -> agents.filter { !it.isGroup }
            HomeSearchFilter.GROUPS -> agents.filter { it.isGroup }
            HomeSearchFilter.ALL -> agents
            else -> emptyList()
        }
        val pinOrder = pinnedIds.withIndex().associate { it.value to it.index }
        val terms = tokenize(query)
        if (terms.isEmpty()) {
            return scoped.sortedWith(Comparator { a, b ->
                val ha = if (a.isHiddenFromSidebar) 1 else 0
                val hb = if (b.isHiddenFromSidebar) 1 else 0
                if (ha != hb) return@Comparator ha.compareTo(hb)
                val pa = pinOrder[a.id]
                val pb = pinOrder[b.id]
                when {
                    pa != null && pb != null -> pa.compareTo(pb)
                    pa != null -> -1
                    pb != null -> 1
                    else -> b.sortTimestamp.compareTo(a.sortTimestamp)
                }
            })
        }
        return scoped.mapNotNull { agent ->
            val fields = listOf(
                agent.name to 4,
                agent.title to 2,
                agent.description to 1,
                agent.id to 1
            )
            val s = scoreFields(fields, terms).let { if (it > 0) it else fuzzyScoreFields(fields, query) }
            if (s > 0) agent to s else null
        }.sortedWith(Comparator { (a, sa), (b, sb) ->
            if (sa != sb) return@Comparator sb.compareTo(sa)
            val pa = pinOrder[a.id]
            val pb = pinOrder[b.id]
            when {
                pa != null && pb != null -> pa.compareTo(pb)
                pa != null -> -1
                pb != null -> 1
                else -> b.sortTimestamp.compareTo(a.sortTimestamp)
            }
        }).map { it.first }
    }

    fun rankRoutines(routines: List<RoutineSearchRecord>, query: String): List<RoutineSearchRecord> {
        val terms = tokenize(query)
        if (terms.isEmpty()) {
            return routines.sortedWith(
                compareByDescending<RoutineSearchRecord> { it.automation.enabled }
                    .thenBy { it.automation.name.lowercase(Locale.ROOT) }
            )
        }
        return routines.mapNotNull { rec ->
            val fields = listOf(
                rec.automation.name to 4,
                rec.agent.name to 2,
                rec.automation.cron to 2,
                rec.automation.prompt to 1
            )
            val s = scoreFields(fields, terms).let { if (it > 0) it else fuzzyScoreFields(fields, query) }
            if (s > 0) rec to s else null
        }.sortedByDescending { it.second }.map { it.first }
    }

    /**
     * Finds merged, case- & diacritic-insensitive highlight ranges in the original [text].
     */
    fun findHighlightRanges(text: String, query: String): List<IntRange> {
        val terms = tokenize(query)
        if (text.isEmpty() || terms.isEmpty()) return emptyList()

        // Build normalized character buffer + map from normalized index back to original text index.
        val normChars = StringBuilder(text.length)
        val indexMap = IntArray(text.length * 4)
        var mapLen = 0
        for (i in text.indices) {
            val piece = Normalizer.normalize(text[i].toString(), Normalizer.Form.NFKD)
            for (ch in piece) {
                if (Character.getType(ch) == Character.NON_SPACING_MARK.toInt()) continue
                if (mapLen < indexMap.size) {
                    normChars.append(ch.lowercaseChar())
                    indexMap[mapLen++] = i
                }
            }
        }
        val normText = normChars.toString()
        if (normText.isEmpty()) return emptyList()

        val rawRanges = mutableListOf<IntRange>()
        for (term in terms) {
            var start = 0
            while (start < normText.length) {
                val found = normText.indexOf(term, start)
                if (found < 0) break
                val endNorm = (found + term.length - 1).coerceAtMost(mapLen - 1)
                val origStart = indexMap[found]
                val origEnd = indexMap[endNorm]
                if (origStart in text.indices && origEnd in origStart until text.length) {
                    rawRanges.add(origStart..origEnd)
                }
                start = found + term.length.coerceAtLeast(1)
            }
        }
        if (rawRanges.isEmpty()) return emptyList()
        rawRanges.sortBy { it.first }
        val merged = mutableListOf<IntRange>()
        var current = rawRanges[0]
        for (i in 1 until rawRanges.size) {
            val next = rawRanges[i]
            if (next.first <= current.last + 1) {
                current = current.first..maxOf(current.last, next.last)
            } else {
                merged.add(current)
                current = next
            }
        }
        merged.add(current)
        return merged
    }

    fun formatMessageHitTitle(hit: SearchAgentHit, agent: AgentSummary?, isZh: Boolean): String {
        val botName = agent?.name?.takeIf { it.isNotBlank() }
            ?: hit.agentName?.takeIf { it.isNotBlank() }
            ?: hit.agentId.ifBlank { "Bot" }
        val isUser = hit.role.equals("user", ignoreCase = true)
        val isGroup = agent?.isGroup == true
        return when {
            isGroup && isUser -> if (isZh) "你在 $botName 中" else "You in $botName"
            isGroup -> if (isZh) "在 $botName 中" else "In $botName"
            isUser -> if (isZh) "你发给 $botName" else "You to $botName"
            else -> if (isZh) "$botName 发给你" else "$botName to you"
        }
    }

    fun dedupMessageHits(existing: List<SearchAgentHit>, incoming: List<SearchAgentHit>): List<SearchAgentHit> {
        val seen = LinkedHashMap<String, SearchAgentHit>()
        for (hit in existing + incoming) {
            val key = "${hit.agentId}:${hit.entryId ?: hit.seq?.toString() ?: hit.snippet.hashCode()}"
            if (key !in seen) seen[key] = hit
        }
        return seen.values.toList()
    }

    fun dedupFileHits(existing: List<SearchMediaHit>, incoming: List<SearchMediaHit>): List<SearchMediaHit> {
        val seen = LinkedHashMap<String, SearchMediaHit>()
        for (hit in existing + incoming) {
            val key = "${hit.agentId}:${hit.entryId}:${hit.path.ifBlank { hit.fileName }}"
            if (key !in seen) seen[key] = hit
        }
        return seen.values.toList()
    }
}

internal fun buildHighlightedText(
    text: String,
    query: String,
    highlightColor: Color,
    normalColor: Color,
    highlightWeight: FontWeight = FontWeight.SemiBold
): AnnotatedString {
    val ranges = SearchScoring.findFuzzyHighlightRanges(text, query)
    if (ranges.isEmpty()) {
        return AnnotatedString(text)
    }
    return buildAnnotatedString {
        var cursor = 0
        for (range in ranges) {
            if (range.first > cursor) {
                withStyle(SpanStyle(color = normalColor)) {
                    append(text.substring(cursor, range.first))
                }
            }
            withStyle(SpanStyle(color = highlightColor, fontWeight = highlightWeight)) {
                append(text.substring(range.first, range.last + 1))
            }
            cursor = range.last + 1
        }
        if (cursor < text.length) {
            withStyle(SpanStyle(color = normalColor)) {
                append(text.substring(cursor))
            }
        }
    }
}

/**
 * 1:1 Android 1.31.0 full-screen in-place Search overlay (`ref-04-search-resting.png`, `ref-04b-search-active.png`).
 *
 * - Top: horizontal scrollable FilterChipBar (`All`, `Messages`, `Bots`, `Group chats`, `Files`, `Routines`)
 * - Middle: live dual search results (0ms local Bots/Groups/Routines + 250ms debounced server Messages/Files)
 * - Bottom: anchored Search pill with inline gray `x` clear button + separate circular `X` close button (`imePadding()`)
 */
@Composable
internal fun HomeSearchOverlay(
    repository: ChatRepository,
    gatewayUrl: String?,
    query: String,
    onQueryChange: (String) -> Unit,
    filter: HomeSearchFilter,
    onFilterChange: (HomeSearchFilter) -> Unit,
    listState: LazyListState = rememberLazyListState(),
    cacheSnapshot: HomeSearchCacheSnapshot = remember { HomeSearchCacheSnapshot() },
    onClose: () -> Unit,
    onOpenAgent: (agentId: String) -> Unit,
    onOpenMessageHit: (agentId: String, entryId: String?) -> Unit,
    onOpenRoutine: (agentId: String) -> Unit,
    onOpenSetting: (SettingsSearchTarget) -> Unit = {},
    onLongPressAgent: (agent: AgentSummary, anchorBoundsInWindow: Rect) -> Unit = { _, _ -> }
) {
    val state by repository.homeState.collectAsState()
    val colors = RokBotPalette
    val isZh = LocalIsChinese.current
    val context = androidx.compose.ui.platform.LocalContext.current
    val isMember = remember(state.profile.role) {
        val role = state.profile.role?.takeIf { it.isNotBlank() } ?: Storage.getAccountRole(context).orEmpty()
        role.equals("member", ignoreCase = true)
    }
    val scope = rememberCoroutineScope()
    val haptics = rememberRokBotHaptics()
    val focusRequester = remember { FocusRequester() }
    val focusManager = LocalFocusManager.current
    val keyboardController = LocalSoftwareKeyboardController.current

    val timeZone = state.hostSettings.userTimeZone.takeIf { state.hostSettings.userTimeZoneOverride }

    // Server search state backed by hoisted snapshot so returning from Chat preserves results & scroll
    var isLoadingMessages by remember { mutableStateOf(false) }
    var isLoadingOlderMessages by remember { mutableStateOf(false) }
    var isLoadingFiles by remember { mutableStateOf(false) }
    var isLoadingOlderFiles by remember { mutableStateOf(false) }
    var isLoadingRoutines by remember { mutableStateOf(false) }

    var retryNonce by remember { mutableIntStateOf(0) }

    BackHandler(onBack = {
        keyboardController?.hide()
        focusManager.clearFocus()
        onClose()
    })

    // Auto-focus search input only on fresh open (returning from Chat with query/results preserves scroll)
    LaunchedEffect(Unit) {
        if (query.isEmpty() && cacheSnapshot.messageHits.isEmpty() && cacheSnapshot.fileHits.isEmpty()) {
            delay(80)
            runCatching { focusRequester.requestFocus() }
            keyboardController?.show()
        }
    }

    // Dismiss software keyboard cleanly when user drags the result list
    val dismissKeyboardOnDrag = remember(keyboardController, focusManager) {
        object : NestedScrollConnection {
            override fun onPreScroll(available: Offset, source: NestedScrollSource): Offset {
                if (source == NestedScrollSource.UserInput && kotlin.math.abs(available.y) > 2f) {
                    keyboardController?.hide()
                    focusManager.clearFocus()
                }
                return Offset.Zero
            }
        }
    }

    // Lazy-load automations (routines) across active direct Bots
    LaunchedEffect(filter, query, state.agents.size) {
        if (cacheSnapshot.routinesLoaded) return@LaunchedEffect
        val needsRoutines = filter == HomeSearchFilter.ROUTINES ||
            (filter == HomeSearchFilter.ALL && query.isNotBlank())
        if (!needsRoutines) return@LaunchedEffect
        isLoadingRoutines = true
        val directBots = state.agents.filter { !it.isGroup }.take(12)
        val collected = coroutineScope {
            directBots.map { bot ->
                async {
                    runCatching { repository.api.getAgentAutomations(bot.id) }
                        .getOrDefault(emptyList())
                        .map { RoutineSearchRecord(bot, it) }
                }
            }.awaitAll().flatten()
        }
        cacheSnapshot.routines = collected
        cacheSnapshot.routinesLoaded = true
        isLoadingRoutines = false
    }

    // Debounced 250ms server search pipeline with stale-query protection + snapshot reuse
    LaunchedEffect(query, filter, retryNonce) {
        val trimmed = query.trim()
        val needsMessages = trimmed.isNotEmpty() && (filter == HomeSearchFilter.ALL || filter == HomeSearchFilter.MESSAGES)
        val needsFiles = (trimmed.isNotEmpty() && (filter == HomeSearchFilter.ALL || filter == HomeSearchFilter.FILES)) ||
            (trimmed.isEmpty() && filter == HomeSearchFilter.FILES)

        if (trimmed.isEmpty()) {
            cacheSnapshot.messageHits = emptyList()
            cacheSnapshot.messageCoverage = null
            cacheSnapshot.messageContinuation = null
            cacheSnapshot.messageError = null
            cacheSnapshot.answeredMessageQuery = ""
            isLoadingMessages = false
            if (filter != HomeSearchFilter.FILES) {
                cacheSnapshot.fileHits = emptyList()
                cacheSnapshot.fileCoverage = null
                cacheSnapshot.fileContinuation = null
                cacheSnapshot.fileError = null
                cacheSnapshot.answeredFileQuery = ""
                isLoadingFiles = false
            }
        }

        if (!needsMessages && !needsFiles) return@LaunchedEffect

        val queryNorm = SearchScoring.normalize(trimmed)
        val fetchMessagesNow = needsMessages && (retryNonce > 0 || cacheSnapshot.answeredMessageQuery != queryNorm)
        val fetchFilesNow = needsFiles && (retryNonce > 0 || cacheSnapshot.answeredFileQuery != queryNorm)
        if (!fetchMessagesNow && !fetchFilesNow) return@LaunchedEffect

        if (trimmed.isNotEmpty()) {
            delay(250)
        }

        coroutineScope {
            val msgJob = if (fetchMessagesNow) {
                async {
                    isLoadingMessages = true
                    cacheSnapshot.messageError = null
                    try {
                        val resp = repository.api.searchMessages(query = trimmed, limit = 30)
                        if (SearchScoring.isSameQuery(queryNorm, query)) {
                            cacheSnapshot.messageHits = SearchScoring.dedupMessageHits(emptyList(), resp.resolvedMatches)
                            cacheSnapshot.messageCoverage = resp.coverage
                            cacheSnapshot.messageContinuation = resp.effectiveContinuation
                            cacheSnapshot.answeredMessageQuery = queryNorm
                        }
                    } catch (e: CancellationException) {
                        throw e
                    } catch (e: Throwable) {
                        if (SearchScoring.isSameQuery(queryNorm, query)) {
                            cacheSnapshot.messageError = e.message ?: "unavailable"
                            cacheSnapshot.answeredMessageQuery = queryNorm
                        }
                    } finally {
                        isLoadingMessages = false
                    }
                }
            } else null

            val fileJob = if (fetchFilesNow) {
                async {
                    isLoadingFiles = true
                    cacheSnapshot.fileError = null
                    try {
                        val resp = repository.api.searchMedia(query = trimmed.ifBlank { null }, limit = 40)
                        if (SearchScoring.isSameQuery(queryNorm, query)) {
                            cacheSnapshot.fileHits = SearchScoring.dedupFileHits(emptyList(), resp.resolvedMatches)
                            cacheSnapshot.fileCoverage = resp.coverage
                            cacheSnapshot.fileContinuation = resp.effectiveContinuation
                            cacheSnapshot.answeredFileQuery = queryNorm
                        }
                    } catch (e: CancellationException) {
                        throw e
                    } catch (e: Throwable) {
                        if (SearchScoring.isSameQuery(queryNorm, query)) {
                            cacheSnapshot.fileError = e.message ?: "unavailable"
                            cacheSnapshot.answeredFileQuery = queryNorm
                        }
                    } finally {
                        isLoadingFiles = false
                    }
                }
            } else null

            msgJob?.await()
            fileJob?.await()
        }
    }

    fun loadOlderMessages() {
        val cursor = cacheSnapshot.messageContinuation ?: return
        val trimmed = query.trim()
        if (trimmed.isEmpty() || isLoadingOlderMessages) return
        val queryNorm = SearchScoring.normalize(trimmed)
        isLoadingOlderMessages = true
        scope.launch {
            try {
                val resp = repository.api.searchMessages(query = trimmed, limit = 30, continuation = cursor)
                if (SearchScoring.isSameQuery(queryNorm, query)) {
                    cacheSnapshot.messageHits = SearchScoring.dedupMessageHits(cacheSnapshot.messageHits, resp.resolvedMatches)
                    cacheSnapshot.messageCoverage = resp.coverage
                    cacheSnapshot.messageContinuation = resp.effectiveContinuation
                }
            } catch (_: Throwable) {
                // Keep existing results visible
            } finally {
                isLoadingOlderMessages = false
            }
        }
    }

    fun loadOlderFiles() {
        val cursor = cacheSnapshot.fileContinuation ?: return
        val trimmed = query.trim()
        if (isLoadingOlderFiles) return
        val queryNorm = SearchScoring.normalize(trimmed)
        isLoadingOlderFiles = true
        scope.launch {
            try {
                val resp = repository.api.searchMedia(query = trimmed.ifBlank { null }, limit = 40, continuation = cursor)
                if (SearchScoring.isSameQuery(queryNorm, query)) {
                    cacheSnapshot.fileHits = SearchScoring.dedupFileHits(cacheSnapshot.fileHits, resp.resolvedMatches)
                    cacheSnapshot.fileCoverage = resp.coverage
                    cacheSnapshot.fileContinuation = resp.effectiveContinuation
                }
            } catch (_: Throwable) {
                // Keep existing results visible
            } finally {
                isLoadingOlderFiles = false
            }
        }
    }

    // Instant 0ms local search results
    val localAgents by remember(state.agents, state.hostSettings.pinnedAgentIds, query, filter) {
        derivedStateOf {
            SearchScoring.rankAgents(
                agents = state.agents,
                pinnedIds = state.hostSettings.pinnedAgentIds,
                query = query,
                filter = filter
            )
        }
    }

    val localRoutines by remember(cacheSnapshot.routines, query, filter) {
        derivedStateOf {
            if (filter == HomeSearchFilter.ROUTINES || (filter == HomeSearchFilter.ALL && query.isNotBlank())) {
                SearchScoring.rankRoutines(cacheSnapshot.routines, query)
            } else emptyList()
        }
    }

    val localSettings by remember(query, filter, isMember, isZh) {
        derivedStateOf {
            when (filter) {
                HomeSearchFilter.SETTINGS -> SearchScoring.rankSettings(query = query, isMember = isMember, isZh = isZh)
                HomeSearchFilter.ALL -> if (query.isNotBlank()) {
                    SearchScoring.rankSettings(query = query, isMember = isMember, isZh = isZh).take(6)
                } else emptyList()
                else -> emptyList()
            }
        }
    }

    val agentsById = remember(state.agents) { state.agents.associateBy { it.id } }
    val normalizedLiveQuery = remember(query) { SearchScoring.normalize(query) }
    val hasActiveQuery = normalizedLiveQuery.isNotEmpty()
    val messagesFresh = !hasActiveQuery || cacheSnapshot.answeredMessageQuery == normalizedLiveQuery
    val filesFresh = cacheSnapshot.answeredFileQuery == normalizedLiveQuery

    val displayedMessages = if (hasActiveQuery && (filter == HomeSearchFilter.ALL || filter == HomeSearchFilter.MESSAGES)) {
        cacheSnapshot.messageHits
    } else emptyList()

    val displayedFiles = if ((filter == HomeSearchFilter.FILES) || (hasActiveQuery && filter == HomeSearchFilter.ALL)) {
        cacheSnapshot.fileHits
    } else emptyList()

    val totalResultCount = localAgents.size + localSettings.size + displayedMessages.size + displayedFiles.size + localRoutines.size
    val isAwaitingFreshServer = when (filter) {
        HomeSearchFilter.MESSAGES -> hasActiveQuery && (isLoadingMessages || !messagesFresh)
        HomeSearchFilter.FILES -> isLoadingFiles || !filesFresh
        HomeSearchFilter.ALL -> hasActiveQuery && (isLoadingMessages || isLoadingFiles || !messagesFresh || !filesFresh)
        HomeSearchFilter.ROUTINES -> isLoadingRoutines && !cacheSnapshot.routinesLoaded
        else -> false
    }

    Box(
        modifier = Modifier
            .fillMaxSize()
            .background(colors.bgPaper)
            .windowInsetsPadding(WindowInsets.navigationBars.union(WindowInsets.ime))
    ) {
        Column(
            modifier = Modifier
                .fillMaxSize()
                .statusBarsPadding()
        ) {
            // Top horizontal scrollable FilterChipBar (1:1 ref-04 / ref-04b)
            SearchFilterChipBar(
                selectedFilter = filter,
                onSelect = { next ->
                    haptics.tick()
                    onFilterChange(next)
                }
            )

            Box(
                modifier = Modifier
                    .weight(1f)
                    .fillMaxWidth()
            ) {
                val showEmptyHero = totalResultCount == 0 && !isAwaitingFreshServer
                val showInitialSpinner = totalResultCount == 0 && isAwaitingFreshServer

                when {
                    showInitialSpinner -> {
                        Box(
                            modifier = Modifier
                                .fillMaxSize()
                                .padding(bottom = 84.dp),
                            contentAlignment = Alignment.Center
                        ) {
                            CircularProgressIndicator(
                                color = colors.textSecondary,
                                strokeWidth = 2.2.dp,
                                modifier = Modifier.size(28.dp)
                            )
                        }
                    }

                    showEmptyHero -> {
                        SearchEmptyOrErrorView(
                            filter = filter,
                            hasActiveQuery = hasActiveQuery,
                            messageError = cacheSnapshot.messageError,
                            fileError = cacheSnapshot.fileError,
                            messageCoverage = cacheSnapshot.messageCoverage,
                            messageContinuation = cacheSnapshot.messageContinuation,
                            isLoadingOlder = isLoadingOlderMessages,
                            onSearchOlder = { loadOlderMessages() },
                            onRetry = { retryNonce += 1 },
                            onClearSearch = { onQueryChange("") },
                            modifier = Modifier
                                .fillMaxSize()
                                .padding(bottom = 84.dp)
                        )
                    }

                    else -> {
                        LazyColumn(
                            state = listState,
                            modifier = Modifier
                                .fillMaxSize()
                                .nestedScroll(dismissKeyboardOnDrag),
                            contentPadding = PaddingValues(top = 4.dp, bottom = 92.dp)
                        ) {
                            // 1. Bots & Group chats (instant 0ms local matches — first in All, resting list when blank)
                            if (localAgents.isNotEmpty()) {
                                if (filter == HomeSearchFilter.ALL) {
                                    item(key = "s_hdr_bots", contentType = "search_header") {
                                        SearchSectionHeader(title = tr("Bot", "Bots"))
                                    }
                                }
                                items(
                                    items = localAgents,
                                    key = { "s_agent:${it.id}" },
                                    contentType = { "search_agent" }
                                ) { agent ->
                                    SearchAgentResultRow(
                                        agent = agent,
                                        allAgents = state.agents,
                                        gatewayUrl = gatewayUrl,
                                        query = query,
                                        showTypeLabel = filter == HomeSearchFilter.ALL,
                                        timeZone = timeZone,
                                        onClick = {
                                            keyboardController?.hide()
                                            onOpenAgent(agent.id)
                                        },
                                        onLongClick = { bounds ->
                                            keyboardController?.hide()
                                            focusManager.clearFocus()
                                            onLongPressAgent(agent, bounds)
                                        }
                                    )
                                }
                            }

                            // 1.5 Settings items (instant 0ms fuzzy local matches)
                            if (localSettings.isNotEmpty()) {
                                if (filter == HomeSearchFilter.ALL) {
                                    item(key = "s_hdr_settings", contentType = "search_header") {
                                        SearchSectionHeader(title = tr("设置", "Settings"))
                                    }
                                }
                                items(
                                    items = localSettings,
                                    key = { "s_setting:${it.id}" },
                                    contentType = { "search_setting" }
                                ) { setting ->
                                    SearchSettingResultRow(
                                        item = setting,
                                        query = query,
                                        onClick = {
                                            keyboardController?.hide()
                                            focusManager.clearFocus()
                                            onOpenSetting(setting.target)
                                        }
                                    )
                                }
                            }

                            // 2. Server Message hits
                            if (displayedMessages.isNotEmpty()) {
                                if (filter == HomeSearchFilter.ALL) {
                                    item(key = "s_hdr_messages", contentType = "search_header") {
                                        SearchSectionHeader(title = tr("消息", "Messages"))
                                    }
                                }
                                items(
                                    items = displayedMessages,
                                    key = { "s_msg:${it.agentId}:${it.entryId ?: it.seq ?: it.snippet.hashCode()}" },
                                    contentType = { "search_message" }
                                ) { hit ->
                                    val agent = agentsById[hit.agentId]
                                    SearchMessageResultRow(
                                        hit = hit,
                                        agent = agent,
                                        allAgents = state.agents,
                                        gatewayUrl = gatewayUrl,
                                        query = query,
                                        showTypeLabel = filter == HomeSearchFilter.ALL,
                                        timeZone = timeZone,
                                        onClick = {
                                            keyboardController?.hide()
                                            onOpenMessageHit(hit.agentId, hit.entryId)
                                        }
                                    )
                                }
                            }

                            // 3. Server File / Media hits
                            if (displayedFiles.isNotEmpty()) {
                                if (filter == HomeSearchFilter.ALL) {
                                    item(key = "s_hdr_files", contentType = "search_header") {
                                        SearchSectionHeader(title = tr("文件", "Files"))
                                    }
                                }
                                items(
                                    items = displayedFiles,
                                    key = { "s_file:${it.agentId}:${it.entryId}:${it.path.ifBlank { it.fileName }}" },
                                    contentType = { "search_file" }
                                ) { hit ->
                                    val agent = agentsById[hit.agentId]
                                    SearchFileResultRow(
                                        hit = hit,
                                        agentName = agent?.name?.takeIf { it.isNotBlank() }
                                            ?: hit.agentName?.takeIf { it.isNotBlank() }
                                            ?: hit.agentId,
                                        query = query,
                                        showTypeLabel = filter == HomeSearchFilter.ALL,
                                        timeZone = timeZone,
                                        onClick = {
                                            keyboardController?.hide()
                                            onOpenMessageHit(hit.agentId, hit.entryId.takeIf { it.isNotBlank() })
                                        }
                                    )
                                }
                            }

                            // 4. Local Routines / Automations
                            if (localRoutines.isNotEmpty()) {
                                if (filter == HomeSearchFilter.ALL) {
                                    item(key = "s_hdr_routines", contentType = "search_header") {
                                        SearchSectionHeader(title = tr("定时任务", "Routines"))
                                    }
                                }
                                items(
                                    items = localRoutines,
                                    key = { "s_routine:${it.agent.id}:${it.automation.id}" },
                                    contentType = { "search_routine" }
                                ) { rec ->
                                    SearchRoutineResultRow(
                                        record = rec,
                                        query = query,
                                        onClick = {
                                            keyboardController?.hide()
                                            onOpenRoutine(rec.agent.id)
                                        }
                                    )
                                }
                            }

                            // 5. Coverage / Pagination footer ("Search older" or "Searched recent messages")
                            val showMsgCoverage = hasActiveQuery &&
                                (filter == HomeSearchFilter.ALL || filter == HomeSearchFilter.MESSAGES) &&
                                cacheSnapshot.messageCoverage != null &&
                                (cacheSnapshot.messageCoverage?.kind == "resumable" || cacheSnapshot.messageCoverage?.kind == "recent")
                            if (showMsgCoverage) {
                                item(key = "s_msg_coverage", contentType = "search_coverage") {
                                    SearchCoverageNoteRow(
                                        coverage = cacheSnapshot.messageCoverage!!,
                                        hasContinuation = !cacheSnapshot.messageContinuation.isNullOrBlank(),
                                        isLoading = isLoadingOlderMessages,
                                        onLoadOlder = { loadOlderMessages() }
                                    )
                                }
                            }

                            val showFileCoverage = (filter == HomeSearchFilter.FILES) &&
                                cacheSnapshot.fileCoverage != null &&
                                (cacheSnapshot.fileCoverage?.kind == "resumable" || cacheSnapshot.fileCoverage?.kind == "recent")
                            if (showFileCoverage) {
                                item(key = "s_file_coverage", contentType = "search_coverage") {
                                    SearchCoverageNoteRow(
                                        coverage = cacheSnapshot.fileCoverage!!,
                                        hasContinuation = !cacheSnapshot.fileContinuation.isNullOrBlank(),
                                        isLoading = isLoadingOlderFiles,
                                        onLoadOlder = { loadOlderFiles() }
                                    )
                                }
                            }

                            // Resilient server fallback note when local Bots matched even though server search failed
                            if (filter == HomeSearchFilter.ALL && hasActiveQuery && (cacheSnapshot.messageError != null || cacheSnapshot.fileError != null)) {
                                item(key = "s_partial_error", contentType = "search_error") {
                                    Row(
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .clickable { retryNonce += 1 }
                                            .padding(horizontal = 20.dp, vertical = 14.dp),
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.Center
                                    ) {
                                        Icon(
                                            imageVector = Icons.Rounded.CloudOff,
                                            contentDescription = null,
                                            tint = colors.textMuted,
                                            modifier = Modifier.size(15.dp)
                                        )
                                        Spacer(Modifier.width(6.dp))
                                        Text(
                                            text = tr("消息搜索暂不可用 · 点按重试", "Message search unavailable · Tap to retry"),
                                            color = colors.textMuted,
                                            fontSize = 13.sp
                                        )
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }

        // Subtle bottom edge fade behind bottom search bar
        Box(
            modifier = Modifier
                .align(Alignment.BottomCenter)
                .fillMaxWidth()
                .height(92.dp)
                .background(
                    Brush.verticalGradient(
                        colors = listOf(
                            Color.Transparent,
                            colors.bgPaper.copy(alpha = 0.90f),
                            colors.bgPaper
                        )
                    )
                )
        )

        // Bottom-anchored active Search bar + separate circular X button (1:1 ref-04 / ref-04b)
        Row(
            modifier = Modifier
                .align(Alignment.BottomCenter)
                .fillMaxWidth()
                .padding(start = 16.dp, end = 16.dp, bottom = 14.dp),
            verticalAlignment = Alignment.CenterVertically
        ) {
            Surface(
                shape = RoundedCornerShape(RokBotRadius.pill),
                color = colors.glassSurface,
                border = BorderStroke(1.dp, colors.glassStroke),
                shadowElevation = 0.dp,
                tonalElevation = 0.dp,
                modifier = Modifier
                    .weight(1f)
                    .height(48.dp)
                    .rokBotSoftShadow(shapeRadiusDp = 24.dp)
            ) {
                Row(
                    modifier = Modifier
                        .fillMaxSize()
                        .padding(start = 16.dp, end = 10.dp),
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    Icon(
                        imageVector = Icons.Rounded.Search,
                        contentDescription = null,
                        tint = colors.textPrimary,
                        modifier = Modifier.size(20.dp)
                    )
                    Spacer(Modifier.width(10.dp))
                    val searchBoxInteraction = remember { MutableInteractionSource() }
                    Box(
                        modifier = Modifier
                            .weight(1f)
                            .fillMaxHeight()
                            .clickable(
                                interactionSource = searchBoxInteraction,
                                indication = null
                            ) {
                                runCatching { focusRequester.requestFocus() }
                                keyboardController?.show()
                            },
                        contentAlignment = Alignment.CenterStart
                    ) {
                        BasicTextField(
                            value = query,
                            onValueChange = onQueryChange,
                            singleLine = true,
                            textStyle = TextStyle(
                                color = colors.textPrimary,
                                fontSize = 16.sp,
                                lineHeight = 20.sp,
                                fontWeight = FontWeight.Normal,
                                platformStyle = PlatformTextStyle(includeFontPadding = false)
                            ),
                            cursorBrush = SolidColor(colors.blueAccent),
                            keyboardOptions = KeyboardOptions(
                                capitalization = KeyboardCapitalization.None,
                                autoCorrectEnabled = false,
                                imeAction = ImeAction.Search
                            ),
                            keyboardActions = KeyboardActions(
                                onSearch = {
                                    keyboardController?.hide()
                                    focusManager.clearFocus()
                                }
                            ),
                            decorationBox = { innerTextField ->
                                Box(
                                    modifier = Modifier.fillMaxSize(),
                                    contentAlignment = Alignment.CenterStart
                                ) {
                                    if (query.isEmpty()) {
                                        Text(
                                            text = tr("搜索", "Search"),
                                            color = colors.textMuted,
                                            fontSize = 16.sp,
                                            lineHeight = 20.sp,
                                            maxLines = 1,
                                            style = TextStyle(
                                                platformStyle = PlatformTextStyle(includeFontPadding = false)
                                            )
                                        )
                                    }
                                    innerTextField()
                                }
                            },
                            modifier = Modifier
                                .fillMaxWidth()
                                .fillMaxHeight()
                                .focusRequester(focusRequester)
                        )
                    }
                    if (isAwaitingFreshServer && totalResultCount > 0) {
                        CircularProgressIndicator(
                            color = colors.textMuted,
                            strokeWidth = 1.8.dp,
                            modifier = Modifier
                                .padding(end = 6.dp)
                                .size(16.dp)
                        )
                    }
                    if (query.isNotEmpty()) {
                        val clearDesc = tr("清除搜索", "Clear search")
                        Box(
                            modifier = Modifier
                                .size(28.dp)
                                .clip(CircleShape)
                                .clickable {
                                    haptics.tick()
                                    onQueryChange("")
                                }
                                .semantics { contentDescription = clearDesc },
                            contentAlignment = Alignment.Center
                        ) {
                            Box(
                                modifier = Modifier
                                    .size(20.dp)
                                    .clip(CircleShape)
                                    .background(colors.textMuted.copy(alpha = 0.55f)),
                                contentAlignment = Alignment.Center
                            ) {
                                Icon(
                                    imageVector = Icons.Rounded.Close,
                                    contentDescription = null,
                                    tint = colors.bgCard,
                                    modifier = Modifier.size(13.dp)
                                )
                            }
                        }
                    }
                }
            }

            Spacer(Modifier.width(10.dp))

            val closeDesc = tr("关闭搜索", "Close search")
            Surface(
                onClick = {
                    haptics.tick()
                    keyboardController?.hide()
                    focusManager.clearFocus()
                    onClose()
                },
                shape = CircleShape,
                color = colors.glassSurface,
                border = BorderStroke(1.dp, colors.glassStroke),
                shadowElevation = 0.dp,
                tonalElevation = 0.dp,
                modifier = Modifier
                    .size(48.dp)
                    .rokBotSoftShadow(isCircle = true)
                    .semantics { contentDescription = closeDesc }
            ) {
                Box(contentAlignment = Alignment.Center) {
                    Icon(
                        imageVector = Icons.Rounded.Close,
                        contentDescription = null,
                        tint = colors.textPrimary,
                        modifier = Modifier.size(22.dp)
                    )
                }
            }
        }
    }
}

@Composable
private fun SearchFilterChipBar(
    selectedFilter: HomeSearchFilter,
    onSelect: (HomeSearchFilter) -> Unit
) {
    val colors = RokBotPalette
    val isZh = LocalIsChinese.current
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .horizontalScroll(rememberScrollState())
            .padding(horizontal = 16.dp, vertical = 10.dp),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
        verticalAlignment = Alignment.CenterVertically
    ) {
        HomeSearchFilter.entries.forEach { item ->
            val isSelected = item == selectedFilter
            val label = if (isZh) item.labelZh else item.labelEn
            Surface(
                onClick = { onSelect(item) },
                shape = RoundedCornerShape(RokBotRadius.pill),
                color = if (isSelected) colors.accent else colors.bgSurface2,
                modifier = Modifier
                    .height(36.dp)
                    .semantics { selected = isSelected }
            ) {
                Box(
                    modifier = Modifier.padding(horizontal = 15.dp),
                    contentAlignment = Alignment.Center
                ) {
                    Text(
                        text = label,
                        color = if (isSelected) colors.accentText else colors.textPrimary,
                        fontSize = 14.sp,
                        fontWeight = if (isSelected) FontWeight.SemiBold else FontWeight.Medium,
                        maxLines = 1
                    )
                }
            }
        }
    }
}

@Composable
private fun SearchSectionHeader(title: String) {
    val colors = RokBotPalette
    Text(
        text = title,
        color = colors.textMuted,
        fontSize = RokBotType.sectionLabelSize,
        fontWeight = RokBotType.sectionLabelWeight,
        maxLines = 1,
        modifier = Modifier
            .fillMaxWidth()
            .padding(start = 18.dp, end = 18.dp, top = 12.dp, bottom = 4.dp)
    )
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun SearchAgentResultRow(
    agent: AgentSummary,
    allAgents: List<AgentSummary>,
    gatewayUrl: String?,
    query: String,
    showTypeLabel: Boolean,
    timeZone: String?,
    onClick: () -> Unit,
    onLongClick: (Rect) -> Unit
) {
    val colors = RokBotPalette
    val isZh = LocalIsChinese.current
    val name = agent.name.ifBlank { agent.id }
    val subtitleRaw = remember(agent.isGroup, agent.description, agent.title, isZh) {
        if (agent.isGroup) {
            if (isZh) "群聊" else "Group chat"
        } else {
            TranscriptNormalizer.stripMarkdownForPreview(
                agent.description.ifBlank { agent.title }
            ).ifBlank { if (isZh) "AI 助手" else "AI assistant" }
        }
    }
    var anchorBounds by remember(agent.id) { mutableStateOf(Rect.Zero) }

    Row(
        modifier = Modifier
            .fillMaxWidth()
            .onGloballyPositioned { anchorBounds = it.boundsInWindow() }
            .combinedClickable(
                onClick = onClick,
                onLongClick = { onLongClick(anchorBounds) }
            )
            .defaultMinSize(minHeight = 78.dp)
            .padding(horizontal = 18.dp, vertical = 11.dp),
        verticalAlignment = Alignment.CenterVertically
    ) {
        AgentAvatar(
            agent = agent,
            allAgents = allAgents,
            gatewayUrl = gatewayUrl,
            size = RokBotSize.listAvatar
        )
        Spacer(Modifier.width(14.dp))
        Column(modifier = Modifier.weight(1f)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Row(
                    modifier = Modifier.weight(1f),
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    val nameText = remember(name, query, colors.textPrimary) {
                        buildHighlightedText(
                            text = name,
                            query = query,
                            highlightColor = colors.textPrimary,
                            normalColor = colors.textPrimary,
                            highlightWeight = FontWeight.Bold
                        )
                    }
                    Text(
                        text = nameText,
                        color = colors.textPrimary,
                        fontSize = RokBotType.listTitleSize,
                        fontWeight = RokBotType.listTitleWeight,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f, fill = false)
                    )
                    if (agent.isHiddenFromSidebar) {
                        Spacer(Modifier.width(6.dp))
                        Surface(
                            shape = RoundedCornerShape(6.dp),
                            color = colors.bgSurface2
                        ) {
                            Text(
                                text = tr("已隐藏", "Hidden"),
                                color = colors.textMuted,
                                fontSize = 11.sp,
                                fontWeight = FontWeight.Medium,
                                modifier = Modifier.padding(horizontal = 6.dp, vertical = 2.dp)
                            )
                        }
                    }
                }
                val trailing = remember(showTypeLabel, agent.isGroup, agent.sortTimestamp, isZh, timeZone) {
                    when {
                        showTypeLabel -> if (agent.isGroup) {
                            if (isZh) "群聊" else "Group chat"
                        } else "Bot"
                        agent.sortTimestamp > 0L -> TimeFormatter.formatListTimestamp(agent.sortTimestamp, isZh, timeZone)
                        else -> ""
                    }
                }
                if (trailing.isNotEmpty()) {
                    Spacer(Modifier.width(8.dp))
                    Text(
                        text = trailing,
                        color = colors.textMuted,
                        fontSize = RokBotType.timestampSize,
                        maxLines = 1
                    )
                }
            }
            Spacer(Modifier.height(3.dp))
            val subtitleText = remember(subtitleRaw, query, colors.textPrimary, colors.textSecondary) {
                buildHighlightedText(
                    text = subtitleRaw,
                    query = query,
                    highlightColor = colors.textPrimary,
                    normalColor = colors.textSecondary
                )
            }
            Text(
                text = subtitleText,
                color = colors.textSecondary,
                fontSize = RokBotType.listPreviewSize,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis
            )
        }
    }
}

@Composable
private fun SearchMessageResultRow(
    hit: SearchAgentHit,
    agent: AgentSummary?,
    allAgents: List<AgentSummary>,
    gatewayUrl: String?,
    query: String,
    showTypeLabel: Boolean,
    timeZone: String?,
    onClick: () -> Unit
) {
    val colors = RokBotPalette
    val isZh = LocalIsChinese.current
    val title = remember(hit, agent, isZh) {
        SearchScoring.formatMessageHitTitle(hit, agent, isZh)
    }
    val cleanSnippet = remember(hit.snippet) {
        TranscriptNormalizer.stripMarkdownForPreview(hit.snippet)
    }

    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clickable(onClick = onClick)
            .defaultMinSize(minHeight = 78.dp)
            .padding(horizontal = 18.dp, vertical = 11.dp),
        verticalAlignment = Alignment.CenterVertically
    ) {
        if (agent != null) {
            AgentAvatar(
                agent = agent,
                allAgents = allAgents,
                gatewayUrl = gatewayUrl,
                size = RokBotSize.listAvatar
            )
        } else {
            Box(
                modifier = Modifier
                    .size(RokBotSize.listAvatar)
                    .clip(CircleShape)
            ) {
                SingleAvatarCore(
                    id = hit.agentId.ifBlank { "bot" },
                    name = hit.agentName?.ifBlank { "Bot" } ?: "Bot",
                    avatarUrl = null,
                    size = RokBotSize.listAvatar
                )
            }
        }
        Spacer(Modifier.width(14.dp))
        Column(modifier = Modifier.weight(1f)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(
                    text = title,
                    color = colors.textPrimary,
                    fontSize = RokBotType.listTitleSize,
                    fontWeight = RokBotType.listTitleWeight,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f)
                )
                val trailing = remember(showTypeLabel, hit.effectiveTimestampMs, isZh, timeZone) {
                    when {
                        showTypeLabel -> if (isZh) "消息" else "Message"
                        hit.effectiveTimestampMs > 0L -> TimeFormatter.formatListTimestamp(hit.effectiveTimestampMs, isZh, timeZone)
                        else -> ""
                    }
                }
                if (trailing.isNotEmpty()) {
                    Spacer(Modifier.width(8.dp))
                    Text(
                        text = trailing,
                        color = colors.textMuted,
                        fontSize = RokBotType.timestampSize,
                        maxLines = 1
                    )
                }
            }
            Spacer(Modifier.height(3.dp))
            val snippetText = remember(cleanSnippet, hit.snippet, query, colors.textPrimary, colors.textSecondary) {
                buildHighlightedText(
                    text = cleanSnippet.ifBlank { hit.snippet },
                    query = query,
                    highlightColor = colors.textPrimary,
                    normalColor = colors.textSecondary
                )
            }
            Text(
                text = snippetText,
                color = colors.textSecondary,
                fontSize = RokBotType.listPreviewSize,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis
            )
        }
    }
}

@Composable
private fun SearchFileResultRow(
    hit: SearchMediaHit,
    agentName: String,
    query: String,
    showTypeLabel: Boolean,
    timeZone: String?,
    onClick: () -> Unit
) {
    val colors = RokBotPalette
    val isZh = LocalIsChinese.current
    val fileName = hit.fileName.ifBlank { hit.path.substringAfterLast('/').ifBlank { tr("文件", "File") } }
    val kindLower = hit.kind.lowercase(Locale.ROOT)
    val mimeLower = hit.mimeType.lowercase(Locale.ROOT)
    val icon: ImageVector = when {
        kindLower == "image" || mimeLower.startsWith("image/") -> Icons.Rounded.Image
        kindLower == "video" || mimeLower.startsWith("video/") -> Icons.Rounded.Videocam
        kindLower == "audio" || mimeLower.startsWith("audio/") -> Icons.Rounded.AudioFile
        else -> Icons.Rounded.Description
    }
    val kindLabel = when {
        kindLower == "image" || mimeLower.startsWith("image/") -> tr("图片", "Image")
        kindLower == "video" || mimeLower.startsWith("video/") -> tr("视频", "Video")
        kindLower == "audio" || mimeLower.startsWith("audio/") -> tr("音频", "Audio")
        else -> tr("文件", "File")
    }

    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clickable(onClick = onClick)
            .defaultMinSize(minHeight = 78.dp)
            .padding(horizontal = 18.dp, vertical = 11.dp),
        verticalAlignment = Alignment.CenterVertically
    ) {
        HomeRowTile(icon = icon)
        Spacer(Modifier.width(14.dp))
        Column(modifier = Modifier.weight(1f)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(
                    text = buildHighlightedText(
                        text = fileName,
                        query = query,
                        highlightColor = colors.textPrimary,
                        normalColor = colors.textPrimary,
                        highlightWeight = FontWeight.Bold
                    ),
                    color = colors.textPrimary,
                    fontSize = RokBotType.listTitleSize,
                    fontWeight = RokBotType.listTitleWeight,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f)
                )
                val trailing = when {
                    showTypeLabel -> tr("文件", "File")
                    hit.effectiveTimestampMs > 0L -> TimeFormatter.formatListTimestamp(hit.effectiveTimestampMs, isZh, timeZone)
                    else -> ""
                }
                if (trailing.isNotEmpty()) {
                    Spacer(Modifier.width(8.dp))
                    Text(
                        text = trailing,
                        color = colors.textMuted,
                        fontSize = RokBotType.timestampSize,
                        maxLines = 1
                    )
                }
            }
            Spacer(Modifier.height(3.dp))
            Text(
                text = "$agentName · $kindLabel",
                color = colors.textSecondary,
                fontSize = RokBotType.listPreviewSize,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis
            )
        }
    }
}

@Composable
private fun SearchRoutineResultRow(
    record: RoutineSearchRecord,
    query: String,
    onClick: () -> Unit
) {
    val colors = RokBotPalette
    val auto = record.automation
    val botName = record.agent.name.ifBlank { record.agent.id }
    val subtitle = buildString {
        append(botName)
        if (auto.cron.isNotBlank()) {
            append(" · ")
            append(auto.cron)
        }
        if (!auto.enabled) {
            append(" · ")
            append(tr("已暂停", "Paused"))
        }
    }

    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clickable(onClick = onClick)
            .defaultMinSize(minHeight = 78.dp)
            .padding(horizontal = 18.dp, vertical = 11.dp),
        verticalAlignment = Alignment.CenterVertically
    ) {
        HomeRowTile(icon = Icons.Rounded.Schedule)
        Spacer(Modifier.width(14.dp))
        Column(modifier = Modifier.weight(1f)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(
                    text = buildHighlightedText(
                        text = auto.name.ifBlank { tr("定时任务", "Routine") },
                        query = query,
                        highlightColor = colors.textPrimary,
                        normalColor = colors.textPrimary,
                        highlightWeight = FontWeight.Bold
                    ),
                    color = colors.textPrimary,
                    fontSize = RokBotType.listTitleSize,
                    fontWeight = RokBotType.listTitleWeight,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f)
                )
                Spacer(Modifier.width(8.dp))
                Text(
                    text = tr("定时任务", "Routine"),
                    color = colors.textMuted,
                    fontSize = RokBotType.timestampSize,
                    maxLines = 1
                )
            }
            Spacer(Modifier.height(3.dp))
            Text(
                text = buildHighlightedText(
                    text = subtitle,
                    query = query,
                    highlightColor = colors.textPrimary,
                    normalColor = colors.textSecondary
                ),
                color = colors.textSecondary,
                fontSize = RokBotType.listPreviewSize,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis
            )
        }
    }
}

@Composable
private fun HomeRowTile(icon: ImageVector) {
    val colors = RokBotPalette
    Surface(
        shape = RoundedCornerShape(14.dp),
        color = colors.bgSurface2,
        modifier = Modifier.size(RokBotSize.listAvatar)
    ) {
        Box(contentAlignment = Alignment.Center) {
            Icon(
                imageVector = icon,
                contentDescription = null,
                tint = colors.textSecondary,
                modifier = Modifier.size(22.dp)
            )
        }
    }
}

@Composable
private fun SearchCoverageNoteRow(
    coverage: SearchCoverage,
    hasContinuation: Boolean,
    isLoading: Boolean,
    onLoadOlder: () -> Unit
) {
    val colors = RokBotPalette
    val resumable = coverage.kind == "resumable" && hasContinuation
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .then(if (resumable && !isLoading) Modifier.clickable(onClick = onLoadOlder) else Modifier)
            .padding(horizontal = 20.dp, vertical = 14.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.Center
    ) {
        if (resumable) {
            if (isLoading) {
                CircularProgressIndicator(
                    color = colors.textSecondary,
                    strokeWidth = 2.dp,
                    modifier = Modifier.size(16.dp)
                )
            } else {
                Icon(
                    imageVector = Icons.Rounded.History,
                    contentDescription = null,
                    tint = colors.blueAccent,
                    modifier = Modifier.size(17.dp)
                )
            }
            Spacer(Modifier.width(8.dp))
            Text(
                text = if (isLoading) tr("正在搜索更早的消息…", "Searching older…") else tr("搜索更早的消息", "Search older"),
                color = if (isLoading) colors.textMuted else colors.blueAccent,
                fontSize = 14.sp,
                fontWeight = FontWeight.Medium
            )
        } else {
            Text(
                text = tr("已搜索近期消息", "Searched recent messages"),
                color = colors.textMuted,
                fontSize = 13.sp
            )
        }
    }
}

@Composable
private fun SearchEmptyOrErrorView(
    filter: HomeSearchFilter,
    hasActiveQuery: Boolean,
    messageError: String?,
    fileError: String?,
    messageCoverage: SearchCoverage?,
    messageContinuation: String?,
    isLoadingOlder: Boolean,
    onSearchOlder: () -> Unit,
    onRetry: () -> Unit,
    onClearSearch: () -> Unit = {},
    modifier: Modifier = Modifier
) {
    val colors = RokBotPalette
    val serverFailed = when (filter) {
        HomeSearchFilter.MESSAGES -> hasActiveQuery && messageError != null
        HomeSearchFilter.FILES -> fileError != null
        HomeSearchFilter.ALL -> hasActiveQuery && messageError != null && fileError != null
        else -> false
    }

    val icon: ImageVector
    val title: String
    val subtitle: String?
    val showRetry: Boolean
    val showSearchOlder: Boolean

    when {
        serverFailed -> {
            icon = Icons.Rounded.SearchOff
            title = tr("搜索暂不可用", "Search unavailable")
            subtitle = tr("请稍后再试。", "Try again in a moment.")
            showRetry = true
            showSearchOlder = false
        }

        !hasActiveQuery -> {
            showRetry = false
            showSearchOlder = false
            when (filter) {
                HomeSearchFilter.MESSAGES -> {
                    icon = Icons.Rounded.Search
                    title = tr("搜索消息", "Search messages")
                    subtitle = tr("输入关键词查找聊天记录", "Type keywords to search conversations")
                }
                HomeSearchFilter.BOTS -> {
                    icon = Icons.Rounded.SmartToy
                    title = tr("还没有 Bot", "No Bots yet")
                    subtitle = null
                }
                HomeSearchFilter.GROUPS -> {
                    icon = Icons.Rounded.Groups
                    title = tr("还没有群聊", "No group chats yet")
                    subtitle = null
                }
                HomeSearchFilter.FILES -> {
                    icon = Icons.Rounded.Description
                    title = tr("还没有文件", "No files yet")
                    subtitle = tr("输入文件名可搜索共享文件", "Type a filename to search shared files")
                }
                HomeSearchFilter.ROUTINES -> {
                    icon = Icons.Rounded.Schedule
                    title = tr("还没有定时任务", "No routines yet")
                    subtitle = null
                }
                HomeSearchFilter.SETTINGS -> {
                    icon = Icons.Rounded.Settings
                    title = tr("搜索设置项", "Search settings")
                    subtitle = tr("输入关键词、拼音或简写快速直达设置", "Type a keyword, pinyin, or abbreviation to jump to a setting")
                }
                HomeSearchFilter.ALL -> {
                    icon = Icons.Rounded.Search
                    title = tr("搜索 Bot、消息、文件或设置", "Search Bots, messages, files, or settings")
                    subtitle = null
                }
            }
        }

        else -> {
            val isPartialCoverage = (filter == HomeSearchFilter.ALL || filter == HomeSearchFilter.MESSAGES) &&
                (messageCoverage?.kind == "recent" || messageCoverage?.kind == "resumable")
            icon = Icons.Rounded.Search
            title = if (isPartialCoverage) {
                tr("近期消息中无匹配项", "No matches in recent messages")
            } else {
                tr("没有匹配的结果", "No matches")
            }
            subtitle = if (isPartialCoverage && !messageContinuation.isNullOrBlank()) {
                tr("可以继续向更早的历史记录搜索", "You can search further back in history")
            } else null
            showRetry = false
            showSearchOlder = isPartialCoverage && !messageContinuation.isNullOrBlank()
        }
    }

    Column(
        modifier = modifier.padding(horizontal = 32.dp),
        verticalArrangement = Arrangement.Center,
        horizontalAlignment = Alignment.CenterHorizontally
    ) {
        Surface(
            shape = CircleShape,
            color = colors.bgSurface2,
            modifier = Modifier.size(60.dp)
        ) {
            Box(contentAlignment = Alignment.Center) {
                Icon(
                    imageVector = icon,
                    contentDescription = null,
                    tint = colors.textMuted,
                    modifier = Modifier.size(26.dp)
                )
            }
        }
        Spacer(Modifier.height(14.dp))
        Text(
            text = title,
            color = colors.textPrimary,
            fontSize = 16.sp,
            fontWeight = FontWeight.SemiBold,
            textAlign = TextAlign.Center
        )
        if (!subtitle.isNullOrBlank()) {
            Spacer(Modifier.height(6.dp))
            Text(
                text = subtitle,
                color = colors.textSecondary,
                fontSize = 14.sp,
                textAlign = TextAlign.Center
            )
        }
        if (showSearchOlder) {
            Spacer(Modifier.height(16.dp))
            OutlinedButton(
                onClick = onSearchOlder,
                enabled = !isLoadingOlder,
                shape = RoundedCornerShape(RokBotRadius.pill),
                border = BorderStroke(RokBotSize.border, colors.border)
            ) {
                if (isLoadingOlder) {
                    CircularProgressIndicator(strokeWidth = 2.dp, modifier = Modifier.size(16.dp))
                    Spacer(Modifier.width(8.dp))
                } else {
                    Icon(Icons.Rounded.History, contentDescription = null, modifier = Modifier.size(18.dp))
                    Spacer(Modifier.width(6.dp))
                }
                Text(tr("搜索更早的消息", "Search older"))
            }
        }
        if (showRetry) {
            Spacer(Modifier.height(16.dp))
            Button(
                onClick = onRetry,
                shape = RoundedCornerShape(RokBotRadius.pill),
                colors = ButtonDefaults.buttonColors(
                    containerColor = colors.accent,
                    contentColor = colors.accentText
                )
            ) {
                Text(tr("重试", "Try again"), fontWeight = FontWeight.SemiBold)
            }
        }
        if (hasActiveQuery) {
            Spacer(Modifier.height(12.dp))
            OutlinedButton(
                onClick = onClearSearch,
                shape = RoundedCornerShape(RokBotRadius.pill),
                border = BorderStroke(RokBotSize.border, colors.border)
            ) {
                Text(
                    text = tr("清除搜索", "Clear search"),
                    color = colors.textSecondary,
                    fontWeight = FontWeight.Medium
                )
            }
        }
    }
}

@Composable
private fun SearchSettingResultRow(
    item: SettingsSearchItem,
    query: String,
    onClick: () -> Unit
) {
    val colors = RokBotPalette
    val isZh = LocalIsChinese.current
    val title = if (isZh) item.titleZh else item.titleEn
    val subtitle = if (isZh) item.subtitleZh else item.subtitleEn
    val sectionLabel = if (isZh) item.sectionZh else item.sectionEn
    val icon = when (item.iconKey) {
        "account" -> Icons.Rounded.Person
        "switch_account" -> Icons.Rounded.SwitchAccount
        "palette" -> Icons.Rounded.Palette
        "widgets" -> Icons.Rounded.Widgets
        "language" -> Icons.Rounded.Language
        "haptics" -> Icons.Rounded.Vibration
        "sparkles" -> Icons.Rounded.AutoAwesome
        "bolt" -> Icons.Rounded.Bolt
        "checklist" -> Icons.Rounded.Checklist
        "notifications" -> Icons.Rounded.NotificationsNone
        "memory" -> Icons.Rounded.Memory
        "chart" -> Icons.Rounded.BarChart
        "shield" -> Icons.Rounded.VerifiedUser
        "key" -> Icons.Rounded.Key
        "extension" -> Icons.Rounded.Extension
        "hub" -> Icons.Rounded.Hub
        "terminal" -> Icons.Rounded.Terminal
        "computer" -> Icons.Rounded.Computer
        "device_tools" -> Icons.Rounded.PermDeviceInformation
        "migrate" -> Icons.Rounded.MoveToInbox
        "globe" -> Icons.Rounded.Public
        "diagnostics" -> Icons.Rounded.NetworkCheck
        "update" -> Icons.Rounded.SystemUpdate
        "info" -> Icons.Rounded.Info
        else -> Icons.Rounded.Settings
    }

    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clickable(onClick = onClick)
            .defaultMinSize(minHeight = 68.dp)
            .padding(horizontal = 18.dp, vertical = 10.dp),
        verticalAlignment = Alignment.CenterVertically
    ) {
        Surface(
            shape = CircleShape,
            color = colors.bgSurface2,
            modifier = Modifier.size(44.dp)
        ) {
            Box(contentAlignment = Alignment.Center) {
                Icon(
                    imageVector = icon,
                    contentDescription = null,
                    tint = colors.textPrimary,
                    modifier = Modifier.size(21.dp)
                )
            }
        }
        Spacer(Modifier.width(14.dp))
        Column(modifier = Modifier.weight(1f)) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically
            ) {
                Text(
                    text = buildHighlightedText(
                        text = title,
                        query = query,
                        highlightColor = colors.blueAccent,
                        normalColor = colors.textPrimary,
                        highlightWeight = FontWeight.Bold
                    ),
                    fontSize = 15.5.sp,
                    fontWeight = FontWeight.SemiBold,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f)
                )
                Spacer(Modifier.width(8.dp))
                Text(
                    text = sectionLabel,
                    color = colors.textMuted,
                    fontSize = 12.sp,
                    maxLines = 1
                )
            }
            Spacer(Modifier.height(2.dp))
            Text(
                text = buildHighlightedText(
                    text = subtitle,
                    query = query,
                    highlightColor = colors.textPrimary,
                    normalColor = colors.textSecondary,
                    highlightWeight = FontWeight.SemiBold
                ),
                fontSize = 13.sp,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis
            )
        }
    }
}
