package dev.rokbot.app.ui.chat

import android.Manifest
import android.annotation.SuppressLint
import android.content.ContentUris
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaMetadataRetriever
import android.media.MediaRecorder
import android.net.Uri
import android.os.Build
import android.os.SystemClock
import android.provider.MediaStore
import android.provider.Settings
import android.widget.Toast
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.CubicBezierEasing
import androidx.compose.animation.core.MutableTransitionState
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.tween
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.scaleIn
import androidx.compose.animation.scaleOut
import androidx.compose.animation.shrinkVertically
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.content.MediaType
import androidx.compose.foundation.content.ReceiveContentListener
import androidx.compose.foundation.content.consume
import androidx.compose.foundation.content.contentReceiver
import androidx.compose.foundation.content.hasMediaType
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.detectHorizontalDragGestures
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.Reply
import androidx.compose.material.icons.outlined.*
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.TransformOrigin
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.lerp
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.PlatformTextStyle
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.OffsetMapping
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.text.input.TransformedText
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.em
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.compose.ui.window.Popup
import androidx.compose.ui.window.PopupProperties
import androidx.compose.ui.zIndex
import androidx.core.content.ContextCompat
import coil3.compose.AsyncImage
import dev.rokbot.app.data.model.AgentSummary
import dev.rokbot.app.data.model.SkillItem
import dev.rokbot.app.data.model.SuggestionSettings
import dev.rokbot.app.data.model.SuggestionsResponse
import dev.rokbot.app.data.remote.StreamConnectionState
import dev.rokbot.app.data.repo.ChatRepository
import dev.rokbot.app.ui.components.AgentAvatar
import dev.rokbot.app.ui.components.LocalBotTint
import dev.rokbot.app.ui.components.ShimmerBox
import dev.rokbot.app.ui.components.SquircleShape
import dev.rokbot.app.ui.components.holdBackSwipeWhileDragging
import dev.rokbot.app.ui.components.rememberRokBotHaptics
import dev.rokbot.app.ui.components.rokBotPressScale
import dev.rokbot.app.ui.components.rokBotSoftShadow
import dev.rokbot.app.ui.theme.LocalIsChinese
import dev.rokbot.app.ui.theme.RokBotPalette
import dev.rokbot.app.ui.theme.RokBotSandTokens
import dev.rokbot.app.ui.theme.tr
import dev.rokbot.design.tokens.RokBotMotion
import dev.rokbot.design.tokens.RokBotRadius
import dev.rokbot.design.tokens.RokBotSize
import dev.rokbot.design.tokens.RokBotType
import dev.rokbot.design.tokens.glassStroke
import dev.rokbot.design.tokens.glassSurface
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.ByteArrayOutputStream
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.Locale
import java.util.UUID
import kotlin.math.abs

/** 25 MB minus 44-byte WAV header (~13 minutes at 16 kHz mono PCM16). */
private const val MAX_DICTATION_PCM_BYTES = 25 * 1024 * 1024 - 44

data class ComposerAttachmentItem(
    val id: String = UUID.randomUUID().toString(),
    val localUri: String,
    val name: String,
    val size: Long = 0L,
    val mimeType: String? = null,
    val progress: Float = 0f,
    val committedPath: String? = null,
    val error: String? = null,
    val durationMs: Long? = null,
    val width: Int? = null,
    val height: Int? = null
) {
    val isVideo: Boolean
        get() {
            val mime = mimeType?.lowercase(Locale.US).orEmpty()
            if (mime.startsWith("video/")) return true
            val lower = name.lowercase(Locale.US)
            return lower.endsWith(".mp4") || lower.endsWith(".mov") || lower.endsWith(".webm") ||
                lower.endsWith(".mkv") || lower.endsWith(".avi") || lower.endsWith(".m4v")
        }

    val isImageOrVideo: Boolean
        get() {
            if (isVideo) return true
            val mime = mimeType?.lowercase(Locale.US).orEmpty()
            if (mime.startsWith("image/")) return true
            val lower = name.lowercase(Locale.US)
            return lower.endsWith(".png") || lower.endsWith(".jpg") || lower.endsWith(".jpeg") ||
                lower.endsWith(".webp") || lower.endsWith(".gif") || lower.endsWith(".heic")
        }
}

data class QuoteState(
    val entryId: String,
    val excerpt: String,
    val authorName: String? = null
)

data class EditingMessageState(
    val entryId: String,
    val originalText: String
)

data class FailedSendsSummary(
    val count: Int,
    val firstEntryId: String,
    val firstError: String?
)

internal data class ComposerTriggerMatch(
    val prefix: Char,
    val query: String,
    val tokenStart: Int,
    val tokenEnd: Int
)

internal data class ComposerChipRange(
    val start: Int,
    val end: Int,
    val isMention: Boolean
)

/** Caret-aware `@` / `/` / `:` trigger scanner anchored at [cursorEnd] instead of end-of-string. */
internal fun detectComposerTrigger(text: String, cursorEnd: Int): ComposerTriggerMatch? {
    if (text.isEmpty()) return null
    val end = cursorEnd.coerceIn(0, text.length)
    val lineStart = (text.lastIndexOf('\n', (end - 1).coerceAtLeast(0)) + 1).coerceAtLeast(0)
    if (end <= lineStart) return null
    val slice = text.substring(lineStart, end)

    // 1. Check slash trigger (continuous token starting with '/' at start of line or after whitespace)
    val lastWhitespaceInSlice = slice.lastIndexOf(' ').let { sp ->
        maxOf(sp, slice.lastIndexOf('\t'))
    }
    val wordStartInSlice = lastWhitespaceInSlice + 1
    if (wordStartInSlice < slice.length && slice[wordStartInSlice] == '/') {
        return ComposerTriggerMatch(
            prefix = '/',
            query = slice.substring(wordStartInSlice + 1),
            tokenStart = lineStart + wordStartInSlice,
            tokenEnd = end
        )
    }

    // 2. Check ':' emoji trigger (continuous token starting with ':' at start of line or after whitespace)
    if (wordStartInSlice < slice.length && slice[wordStartInSlice] == ':') {
        val emojiQuery = slice.substring(wordStartInSlice + 1)
        if (!emojiQuery.contains(':')) {
            return ComposerTriggerMatch(
                prefix = ':',
                query = emojiQuery,
                tokenStart = lineStart + wordStartInSlice,
                tokenEnd = end
            )
        }
    }

    // 3. Check '@' trigger (supports multi-word bot names; email-safe preceding boundary)
    val lastAtInSlice = slice.lastIndexOf('@')
    if (lastAtInSlice >= 0) {
        val globalAt = lineStart + lastAtInSlice
        val prev = if (globalAt > 0) text[globalAt - 1] else null
        val prevIsAsciiAlnum = prev != null &&
            (prev in 'a'..'z' || prev in 'A'..'Z' || prev in '0'..'9')
        if (!prevIsAsciiAlnum) {
            return ComposerTriggerMatch(
                prefix = '@',
                query = slice.substring(lastAtInSlice + 1),
                tokenStart = globalAt,
                tokenEnd = end
            )
        }
    }
    return null
}

/** Finds valid `@BotName` / `@everyone` mention tokens and `/command` / `/skill` tokens for styling & atomic backspace. */
internal fun findComposerHighlightRanges(
    text: String,
    validMentionNames: Set<String>
): List<ComposerChipRange> {
    if (text.isEmpty() || (text.indexOf('@') < 0 && text.indexOf('/') < 0)) return emptyList()
    val sortedNames = validMentionNames
        .map { it.trim() }
        .filter { it.isNotEmpty() }
        .sortedByDescending { it.length }
    return findComposerHighlightRangesSorted(text, sortedNames)
}

internal fun findComposerHighlightRangesSorted(
    text: String,
    sortedMentionNames: List<String>
): List<ComposerChipRange> {
    if (text.isEmpty() || (text.indexOf('@') < 0 && text.indexOf('/') < 0)) return emptyList()
    val ranges = mutableListOf<ComposerChipRange>()
    val hasAt = text.indexOf('@') >= 0

    var i = 0
    while (i < text.length) {
        val ch = text[i]
        val prev = if (i > 0) text[i - 1] else null
        val atBoundary = prev == null || prev.isWhitespace()
        val emailSafe = prev == null || !(prev in 'a'..'z' || prev in 'A'..'Z' || prev in '0'..'9')
        if (hasAt && ch == '@' && emailSafe && sortedMentionNames.isNotEmpty()) {
            var matchedLen = -1
            for (name in sortedMentionNames) {
                if (text.regionMatches(i + 1, name, 0, name.length, ignoreCase = true)) {
                    val afterIdx = i + 1 + name.length
                    val after = if (afterIdx < text.length) text[afterIdx] else null
                    val validEnd = after == null || after.isWhitespace() ||
                        after in charArrayOf(',', '.', '!', '?', ':', ';', ')', ']', '，', '。', '！', '？')
                    if (validEnd) {
                        matchedLen = 1 + name.length
                        break
                    }
                }
            }
            if (matchedLen > 1) {
                ranges.add(ComposerChipRange(i, i + matchedLen, isMention = true))
                i += matchedLen
                continue
            }
        } else if (ch == '/' && atBoundary) {
            var end = i + 1
            while (end < text.length && !text[end].isWhitespace()) {
                end++
            }
            if (end > i + 1) {
                ranges.add(ComposerChipRange(i, end, isMention = false))
                i = end
                continue
            }
        }
        i++
    }
    return ranges
}

/** Deletes an entire `@BotName` / `@everyone` chip atomically on 1-char Backspace when caret is at token end. */
internal fun tryAtomicChipBackspace(
    prev: TextFieldValue,
    next: TextFieldValue,
    validMentionNames: Set<String>
): TextFieldValue? {
    if (!prev.selection.collapsed || !next.selection.collapsed) return null
    val prevEnd = prev.selection.end
    val nextEnd = next.selection.end
    if (prev.text.length - next.text.length != 1 || nextEnd != prevEnd - 1 || prevEnd <= 0) return null
    if (prev.text.removeRange(nextEnd, prevEnd) != next.text) return null
    val hit = findComposerHighlightRanges(prev.text, validMentionNames)
        .firstOrNull { it.isMention && it.end == prevEnd }
        ?: return null
    val cleaned = prev.text.removeRange(hit.start, hit.end)
    return TextFieldValue(cleaned, TextRange(hit.start))
}

internal class ComposerSyntaxVisualTransformation(
    private val sortedMentionNames: List<String>,
    private val caretEnd: Int,
    private val mentionColor: Color,
    private val skillColor: Color
) : VisualTransformation {
    override fun filter(text: AnnotatedString): TransformedText {
        val raw = text.text
        if (raw.indexOf('@') < 0 && raw.indexOf('/') < 0) {
            return TransformedText(text, OffsetMapping.Identity)
        }
        val ranges = findComposerHighlightRangesSorted(raw, sortedMentionNames)
        if (ranges.isEmpty()) {
            return TransformedText(text, OffsetMapping.Identity)
        }
        val styled = buildAnnotatedString {
            append(raw)
            for (r in ranges) {
                if (r.isMention) {
                    val armed = caretEnd == r.end
                    addStyle(
                        SpanStyle(
                            color = mentionColor,
                            fontWeight = if (armed) FontWeight.Bold else FontWeight.SemiBold
                        ),
                        r.start,
                        r.end
                    )
                } else {
                    addStyle(
                        SpanStyle(
                            color = skillColor,
                            fontWeight = FontWeight.Bold
                        ),
                        r.start,
                        r.end
                    )
                }
            }
        }
        return TransformedText(styled, OffsetMapping.Identity)
    }

    override fun equals(other: Any?): Boolean {
        if (this === other) return true
        if (other !is ComposerSyntaxVisualTransformation) return false
        return caretEnd == other.caretEnd &&
            mentionColor == other.mentionColor &&
            skillColor == other.skillColor &&
            sortedMentionNames == other.sortedMentionNames
    }

    override fun hashCode(): Int {
        var result = sortedMentionNames.hashCode()
        result = 31 * result + caretEnd
        result = 31 * result + mentionColor.hashCode()
        result = 31 * result + skillColor.hashCode()
        return result
    }
}

private enum class ComposerRightAction {
    EDIT,
    SEND,
    STOP,
    DICTATE
}

/** Critically damped shrink spring for composer pill (`dampingRatio = 1.0f, stiffness = 1004.89f`). */
internal val ComposerShrinkSpring = spring<Float>(dampingRatio = 1.0f, stiffness = 1004.89f)

/**
 * Pure wrap-hysteresis height decision for zero-jitter typing (`Δy == 0px`):
 * - Ignores small IME/CJK composing height shifts (`measuredHeightPx - restingHeightPx < thresholdPx`)
 *   where `thresholdPx = maxOf(minHysteresisPx, lineHeightPx * 0.5f)`.
 * - Instant growth (`snap = true`) when a real line wrap occurs.
 * - Critically damped shrink (`snap = false`) when lines are deleted.
 */
internal data class WrapHysteresisDecision(
    val targetHeightPx: Int,
    val snapImmediate: Boolean
)

internal fun evaluateComposerWrapHeight(
    measuredHeightPx: Int,
    currentHeightPx: Int,
    restingHeightPx: Int,
    lineHeightPx: Float,
    minHysteresisPx: Float
): WrapHysteresisDecision {
    val threshold = maxOf(minHysteresisPx, lineHeightPx * 0.5f)
    if (currentHeightPx <= 0 || restingHeightPx <= 0) {
        return WrapHysteresisDecision(measuredHeightPx, snapImmediate = true)
    }
    if (measuredHeightPx > currentHeightPx) {
        if (currentHeightPx <= restingHeightPx && (measuredHeightPx - restingHeightPx) < threshold) {
            return WrapHysteresisDecision(restingHeightPx, snapImmediate = true)
        }
        return WrapHysteresisDecision(measuredHeightPx, snapImmediate = true)
    }
    if (measuredHeightPx < currentHeightPx) {
        val clampedTarget = if (measuredHeightPx <= restingHeightPx) restingHeightPx else measuredHeightPx
        return WrapHysteresisDecision(clampedTarget, snapImmediate = false)
    }
    return WrapHysteresisDecision(currentHeightPx, snapImmediate = true)
}

/**
 * Prefix-slices an active completion string when the user keeps typing along the prediction.
 */
internal fun sliceInlineCompletion(activeFull: String?, newDraft: String): String {
    if (activeFull.isNullOrEmpty() || newDraft.isEmpty()) return ""
    if (!activeFull.startsWith(newDraft) || newDraft.length >= activeFull.length) return ""
    return activeFull.substring(newDraft.length)
}

/** 64-entry LRU cache for inline completions keyed by `(agentId, lastEntryId, draft)`. */
internal class CompletionLruCache(private val maxEntries: Int = 64) {
    private val map = object : LinkedHashMap<String, String>(maxEntries, 0.75f, true) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, String>?): Boolean = size > maxEntries
    }

    fun get(key: String): String? = synchronized(map) { map[key] }
    fun put(key: String, value: String) {
        synchronized(map) { map[key] = value }
    }
    fun size(): Int = synchronized(map) { map.size }
}

enum class SuggestionChipKind {
    PHRASE,
    AI,
    FREQUENT,
    LOCAL_MATCH
}

data class SuggestionChipItem(
    val text: String,
    val kind: SuggestionChipKind
)

/**
 * Guards inline completion eligibility (composer-assist.cjs parity):
 *  - Enabled & chat has history
 *  - >= 2 Unicode code points (trimmed)
 *  - Single-line draft, caret collapsed at end, NOT inside IME composition (`composition == null`)
 *  - Not a `/command`, not inside unclosed code fence or inline code span
 */
fun isInlineCompletionAllowed(
    value: TextFieldValue,
    completionEnabled: Boolean,
    hasHistory: Boolean,
    recentSentTexts: Set<String> = emptySet()
): Boolean {
    if (!completionEnabled || !hasHistory) return false
    if (value.composition != null) return false
    if (!value.selection.collapsed || value.selection.end != value.text.length) return false
    val raw = value.text
    if (raw.trimEnd('\n').contains('\n')) return false
    val trimmed = raw.trim()
    if (trimmed.codePointCount(0, trimmed.length) < 2) return false
    if (trimmed.startsWith("/")) return false
    // Unclosed fenced code block or inline backtick
    if (raw.contains("```") || raw.count { it == '`' } % 2 == 1) return false
    if (trimmed in recentSentTexts) return false
    return true
}

private val ASSISTANT_OFFER_PATTERNS = listOf(
    "要不要我", "需要我帮", "我可以帮你", "我来帮你", "是否需要我", "要我帮你", "请问需要",
    "would you like me", "shall i ", "do you want me to", "can i help", "let me know if you"
)

fun isAssistantOfferPhrase(text: String): Boolean {
    val lower = text.trim().lowercase(Locale.US)
    if (lower.isEmpty()) return false
    return ASSISTANT_OFFER_PATTERNS.any { lower.startsWith(it) || lower.contains(it) }
}

/**
 * Cleans and validates an inline ghost completion string (`voiceSafeCompletion` & `completionFitsDraft`).
 */
fun sanitizeGhostCompletion(draft: String, rawCompletion: String): String {
    val clean = rawCompletion.replace(Regex("[\\r\\n]+"), " ").trimEnd()
    if (clean.isBlank()) return ""
    // Reject mid-word English uppercase continuation (e.g. "hel" + "World")
    if (draft.isNotEmpty() && draft.last().isLetter() && draft.last().code < 128 &&
        clean.first().isUpperCase() && clean.first().code < 128
    ) {
        return ""
    }
    // Reject assistant-offer voice leakage unless draft itself started with it
    if (!isAssistantOfferPhrase(draft) && isAssistantOfferPhrase(draft + clean)) {
        return ""
    }
    // Reject completion that restates the draft opening (>= 75% overlap)
    val normDraft = draft.trim().lowercase(Locale.US)
    val normComp = clean.trim().lowercase(Locale.US)
    if (normDraft.length >= 4 && normComp.startsWith(normDraft.take((normDraft.length * 3) / 4))) {
        return ""
    }
    return clean
}

/**
 * Pure local matcher for typing-mode suggestions (`Local-Match mode`, max 3 chips):
 * prefix matches -> substring matches -> ordered-character fuzzy matches.
 */
fun buildLocalMatchCandidates(
    draft: String,
    quickPhrases: List<String>,
    completionCandidates: List<String>,
    maxCount: Int = 3
): List<String> {
    val q = draft.trim()
    if (q.isEmpty()) return emptyList()
    val pool = LinkedHashSet<String>()
    quickPhrases.forEach { if (it.isNotBlank()) pool.add(it.trim()) }
    completionCandidates.forEach { if (it.isNotBlank()) pool.add(it.trim()) }

    val lowerQ = q.lowercase(Locale.US)
    val prefix = mutableListOf<String>()
    val substr = mutableListOf<String>()
    val fuzzy = mutableListOf<String>()

    for (cand in pool) {
        val lowerC = cand.lowercase(Locale.US)
        if (lowerC == lowerQ) continue
        when {
            lowerC.startsWith(lowerQ) -> prefix.add(cand)
            lowerC.contains(lowerQ) -> substr.add(cand)
            isOrderedFuzzyMatch(lowerQ, lowerC) -> fuzzy.add(cand)
        }
    }
    return (prefix + substr + fuzzy).take(maxCount)
}

internal fun isOrderedFuzzyMatch(query: String, target: String): Boolean {
    if (query.length < 2 || query.length >= target.length) return false
    var qi = 0
    for (ch in target) {
        if (ch == query[qi]) {
            qi++
            if (qi == query.length) return true
        }
    }
    return false
}

/**
 * Pure empty-draft suggestions strip visibility rule (old Android `ComposerSuggestionsOverlay` parity):
 * - Quick phrases remain visible on focus even while the Bot is busy (`isRunning == true`).
 * - AI loading shimmers appear only when `!isRunning && isSuggestionsLoading && aiEnabled && hasHistory`.
 */
internal fun evaluateEmptySuggestionsStripVisibility(
    isComposerFocused: Boolean,
    suppressUntilRefocus: Boolean,
    isEditing: Boolean,
    draftText: String,
    suggestionsDismissed: Boolean,
    settingsEnabled: Boolean,
    responseEnabled: Boolean?,
    isRunning: Boolean,
    aiEnabled: Boolean,
    hasHistory: Boolean,
    isSuggestionsLoading: Boolean,
    hasEmptyModeChips: Boolean
): Pair<Boolean, Boolean> {
    val showAiShimmer = !isRunning && isSuggestionsLoading && aiEnabled && hasHistory
    val showStrip = isComposerFocused &&
        !suppressUntilRefocus &&
        !isEditing &&
        draftText.isEmpty() &&
        !suggestionsDismissed &&
        settingsEnabled &&
        responseEnabled != false &&
        (showAiShimmer || hasEmptyModeChips)
    return showStrip to showAiShimmer
}

/**
 * Pure rule determining whether focusing the empty composer should issue a `/local/suggestions` request.
 * Retries `"busy"`, `"model-error"`, `"model-unavailable"`, and phrase-only responses when AI is enabled
 * for a chat with history (matching old Android `ComposerSuggestionsOverlay` and `RBSuggestions.m`).
 */
internal fun shouldFetchSuggestionsOnFocus(
    isRunning: Boolean,
    draftText: String,
    isBackSwipePreview: Boolean,
    settingsEnabled: Boolean,
    aiEnabled: Boolean,
    hasHistory: Boolean,
    suggestionsDismissed: Boolean,
    currentSuggestions: SuggestionsResponse?
): Boolean {
    if (isBackSwipePreview || draftText.isNotEmpty() || !settingsEnabled || suggestionsDismissed) return false
    if (currentSuggestions == null) return true
    if (isRunning) return false
    if (currentSuggestions.source in setOf("busy", "model-error", "model-unavailable")) return true
    if (aiEnabled && hasHistory) {
        val hasAiOrFreq = currentSuggestions.aiSuggestions.isNotEmpty() ||
            currentSuggestions.items.any { it.type != "phrase" && it.type != "quick_phrase" } ||
            currentSuggestions.suggestions.isNotEmpty() ||
            currentSuggestions.frequentSuggestions.isNotEmpty()
        if (!hasAiOrFreq && currentSuggestions.source != "phrases-only") return true
    }
    return false
}

class ComposerFloatingOverlayState {
    var content by mutableStateOf<(@Composable () -> Unit)?>(null)
    var hasVisibleOverlay by mutableStateOf(false)
}

@Composable
fun ComposerFloatingOverlayHost(
    state: ComposerFloatingOverlayState,
    modifier: Modifier = Modifier
) {
    Box(modifier = modifier) {
        state.content?.invoke()
    }
}

@Composable
private fun ComposerWrapHysteresisBox(
    lineHeightPx: Float,
    minHysteresisPx: Float,
    resetKey: Boolean,
    modifier: Modifier = Modifier,
    content: @Composable () -> Unit
) {
    val scope = rememberCoroutineScope()
    var restingHeightPx by remember { mutableIntStateOf(0) }
    var targetHeightPx by remember { mutableIntStateOf(0) }
    val animHeight = remember { Animatable(0f) }
    val heightUpdates = remember {
        kotlinx.coroutines.channels.Channel<Int>(kotlinx.coroutines.channels.Channel.CONFLATED)
    }

    LaunchedEffect(Unit) {
        var animJob: Job? = null
        for (measuredH in heightUpdates) {
            if (restingHeightPx == 0 || (resetKey && measuredH < restingHeightPx)) {
                restingHeightPx = measuredH
                targetHeightPx = measuredH
                animJob?.cancel()
                animHeight.snapTo(measuredH.toFloat())
            } else {
                val decision = evaluateComposerWrapHeight(
                    measuredHeightPx = measuredH,
                    currentHeightPx = targetHeightPx,
                    restingHeightPx = restingHeightPx,
                    lineHeightPx = lineHeightPx,
                    minHysteresisPx = minHysteresisPx
                )
                if (decision.targetHeightPx != targetHeightPx) {
                    targetHeightPx = decision.targetHeightPx
                    animJob?.cancel()
                    if (decision.snapImmediate) {
                        animHeight.snapTo(decision.targetHeightPx.toFloat())
                    } else {
                        animJob = launch {
                            animHeight.animateTo(decision.targetHeightPx.toFloat(), ComposerShrinkSpring)
                        }
                    }
                }
            }
        }
    }

    LaunchedEffect(resetKey) {
        if (resetKey && restingHeightPx > 0 && targetHeightPx != restingHeightPx) {
            heightUpdates.trySend(restingHeightPx)
        }
    }

    Layout(
        content = content,
        modifier = modifier
    ) { measurables, constraints ->
        val placeable = measurables.first().measure(constraints)
        val measuredH = placeable.height
        heightUpdates.trySend(measuredH)
        val curAnim = animHeight.value.toInt()
        val layoutH = when {
            restingHeightPx == 0 -> measuredH.coerceAtLeast(1)
            measuredH > targetHeightPx -> measuredH.coerceAtLeast(1)
            curAnim > 0 -> curAnim.coerceAtLeast(1)
            else -> measuredH.coerceAtLeast(1)
        }
        layout(placeable.width, layoutH) {
            placeable.placeRelative(0, (layoutH - measuredH).coerceAtLeast(0) / 2)
        }
    }
}

internal fun formatComposerPlaceholder(
    agentName: String,
    isGroupChat: Boolean,
    isZh: Boolean
): String {
    val base = if (isZh) "向 $agentName 提问" else "Ask $agentName"
    return if (isGroupChat) {
        if (isZh) "$base · @ 提及成员" else "$base · @ to mention"
    } else {
        base
    }
}

@Composable
fun ComposerBar(
    agent: AgentSummary,
    allAgents: List<AgentSummary>,
    gatewayUrl: String? = null,
    isRunning: Boolean,
    textValue: TextFieldValue,
    onTextChange: (TextFieldValue) -> Unit,
    quote: QuoteState?,
    onClearQuote: () -> Unit,
    onClickQuote: () -> Unit = {},
    editingState: EditingMessageState? = null,
    onCancelEdit: () -> Unit = {},
    onConfirmEdit: () -> Unit = {},
    failedSends: FailedSendsSummary? = null,
    onRetryAllFailed: () -> Unit = {},
    onDiscardAllFailed: () -> Unit = {},
    onJumpToFailed: (String) -> Unit = {},
    attachments: List<ComposerAttachmentItem>,
    onAddAttachment: (Uri) -> Unit,
    onRemoveAttachment: (String) -> Unit,
    onRetryAttachment: (String) -> Unit = {},
    onPreviewImage: (String) -> Unit = {},
    onPreviewAttachment: ((ComposerAttachmentItem) -> Unit)? = null,
    onMarkupAttachment: ((ComposerAttachmentItem) -> Unit)? = null,
    suggestions: SuggestionsResponse?,
    suggestionSettings: SuggestionSettings = SuggestionSettings(),
    recentSentTexts: Set<String> = emptySet(),
    isSuggestionsLoading: Boolean,
    suggestionsDismissed: Boolean,
    onDismissSuggestions: () -> Unit,
    onTapSuggestionSend: (String, Boolean, List<String>) -> Unit,
    onLongPressSuggestionInsert: (String) -> Unit = {},
    onTapLocalMatchFill: (String) -> Unit = {},
    inlineCompletion: String,
    onAcceptInlineCompletion: () -> Unit,
    onDismissInlineCompletion: () -> Unit = {},
    onComposerFocused: () -> Unit = {},
    onSend: () -> Unit,
    onDirectSendText: (String) -> Unit = {},
    onStopRun: () -> Unit,
    onOpenVoiceCall: () -> Unit,
    focusRequester: FocusRequester,
    repository: ChatRepository,
    imePaddingEnabled: Boolean = true,
    connectionState: StreamConnectionState = StreamConnectionState.CONNECTED,
    onReconnect: () -> Unit = {},
    floatingOverlayState: ComposerFloatingOverlayState? = null,
    hasHistory: Boolean = true,
    conversationTurnKey: String = ""
) {
    val colors = RokBotPalette
    val botTint = LocalBotTint.current
    val isZh = LocalIsChinese.current
    val context = LocalContext.current
    val density = LocalDensity.current
    val focusManager = LocalFocusManager.current
    val keyboardController = LocalSoftwareKeyboardController.current
    val scope = rememberCoroutineScope()
    val haptics = rememberRokBotHaptics()
    val primaryAccent = if (botTint.enabled) botTint.strong else colors.accent
    val primaryAccentInk = if (botTint.enabled) botTint.onSolid else colors.accentText
    val cursorColor = if (botTint.enabled) botTint.strong else colors.blueAccent

    val isImeVisible = WindowInsets.ime.getBottom(density) > 0
    var showAttachSheet by remember { mutableStateOf(false) }
    var showExpandedEditor by remember { mutableStateOf(false) }
    var isComposerFocused by remember(agent.id) { mutableStateOf(false) }
    var suppressSuggestionsUntilRefocus by remember(agent.id) { mutableStateOf(false) }
    var dismissedMatchDraft by remember(agent.id) { mutableStateOf<String?>(null) }
    var wasImeVisible by remember(agent.id) { mutableStateOf(isImeVisible) }
    var lastFocusDispatchMs by remember(agent.id) { mutableLongStateOf(0L) }
    var prevRunning by remember(agent.id) { mutableStateOf(isRunning) }
    var dismissedTriggerToken by remember(agent.id) { mutableStateOf<String?>(null) }
    var showMicPermissionDeniedBanner by remember { mutableStateOf(false) }
    var agentSkills by remember(agent.id) { mutableStateOf<List<SkillItem>>(emptyList()) }

    val latestOnComposerFocused by rememberUpdatedState(onComposerFocused)
    fun dispatchComposerFocused(clearSuppression: Boolean) {
        if (clearSuppression) {
            suppressSuggestionsUntilRefocus = false
        }
        val nowMs = SystemClock.uptimeMillis()
        if (nowMs - lastFocusDispatchMs < 120L) return
        lastFocusDispatchMs = nowMs
        latestOnComposerFocused()
    }

    LaunchedEffect(isImeVisible) {
        if (wasImeVisible && !isImeVisible) {
            suppressSuggestionsUntilRefocus = false
            if (isComposerFocused) {
                runCatching { focusManager.clearFocus(force = true) }
            }
        } else if (!wasImeVisible && isImeVisible && isComposerFocused) {
            dispatchComposerFocused(clearSuppression = true)
        }
        wasImeVisible = isImeVisible
    }

    LaunchedEffect(agent.id, conversationTurnKey) {
        suppressSuggestionsUntilRefocus = false
    }

    LaunchedEffect(isRunning) {
        if (prevRunning && !isRunning) {
            suppressSuggestionsUntilRefocus = false
        }
        prevRunning = isRunning
    }

    LaunchedEffect(textValue.text) {
        if (dismissedMatchDraft != null && textValue.text != dismissedMatchDraft) {
            dismissedMatchDraft = null
        }
    }

    LaunchedEffect(agent.id) {
        agentSkills = runCatching { repository.api.listAgentSkills(agent.id) }.getOrDefault(emptyList())
    }

    // Dictation state (Tap-to-Dictate, Hold >= 200ms, Slide <= -50dp Left Cancel, Slide <= -50dp Up Lock)
    var isDictating by remember { mutableStateOf(false) }
    var isHoldDictating by remember { mutableStateOf(false) }
    var isDictationLocked by remember { mutableStateOf(false) }
    var isDictationPaused by remember { mutableStateOf(false) }
    var isTranscribing by remember { mutableStateOf(false) }
    var dictationElapsedSec by remember { mutableIntStateOf(0) }
    var dictationRmsLevel by remember { mutableFloatStateOf(0f) }
    var dictationCancelMix by remember { mutableFloatStateOf(0f) }
    var dictationLockMix by remember { mutableFloatStateOf(0f) }
    val dictationRmsHistory = remember { mutableStateListOf<Float>() }
    var dictationSendImmediately by remember { mutableStateOf(false) }
    var dictationCancelled by remember { mutableStateOf(false) }
    var dictationJob by remember { mutableStateOf<Job?>(null) }
    var pendingStartDictationAfterPerm by remember { mutableStateOf(false) }

    val latestTextValue by rememberUpdatedState(textValue)
    val latestOnTextChange by rememberUpdatedState(onTextChange)
    val latestOnDirectSend by rememberUpdatedState(onDirectSendText)
    val latestOnAddAttachment by rememberUpdatedState(onAddAttachment)

    val photoPicker = rememberLauncherForActivityResult(ActivityResultContracts.PickMultipleVisualMedia()) { uris ->
        uris.forEach(onAddAttachment)
    }
    val filePicker = rememberLauncherForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) { uris ->
        uris.forEach(onAddAttachment)
    }
    var cameraUri by remember { mutableStateOf<Uri?>(null) }
    val cameraLauncher = rememberLauncherForActivityResult(ActivityResultContracts.TakePicture()) { success ->
        val uri = cameraUri
        cameraUri = null
        if (uri != null) {
            if (success) {
                onAddAttachment(uri)
            } else {
                // Clean up unused MediaStore URI when user cancels camera capture
                runCatching { context.contentResolver.delete(uri, null, null) }
            }
        }
    }

    val micPermLauncher = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        if (granted && pendingStartDictationAfterPerm) {
            pendingStartDictationAfterPerm = false
            showMicPermissionDeniedBanner = false
            dictationCancelled = false
            dictationSendImmediately = false
            isDictationLocked = false
            isDictationPaused = false
            dictationLockMix = 0f
            dictationCancelMix = 0f
            dictationRmsHistory.clear()
            isDictating = true
        } else {
            pendingStartDictationAfterPerm = false
            if (!granted) {
                haptics.reject()
                showMicPermissionDeniedBanner = true
            }
        }
    }

    fun startDictation(holdMode: Boolean) {
        val ok = ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED
        if (!ok) {
            pendingStartDictationAfterPerm = true
            micPermLauncher.launch(Manifest.permission.RECORD_AUDIO)
            return
        }
        showMicPermissionDeniedBanner = false
        dictationCancelled = false
        dictationSendImmediately = false
        dictationCancelMix = 0f
        dictationLockMix = 0f
        dictationElapsedSec = 0
        dictationRmsLevel = 0f
        dictationRmsHistory.clear()
        isHoldDictating = holdMode
        isDictationLocked = !holdMode
        isDictationPaused = false
        isDictating = true
    }

    fun cancelDictation() {
        dictationCancelled = true
        dictationSendImmediately = false
        isDictating = false
        isHoldDictating = false
        isDictationLocked = false
        isDictationPaused = false
        dictationJob?.cancel()
        dictationJob = null
        isTranscribing = false
        dictationCancelMix = 0f
        dictationLockMix = 0f
        dictationRmsLevel = 0f
        dictationRmsHistory.clear()
    }

    fun stopDictation(sendDirect: Boolean) {
        dictationCancelled = false
        dictationSendImmediately = sendDirect
        dictationLockMix = 0f
        dictationCancelMix = 0f
        isHoldDictating = false
        isDictationLocked = false
        isDictationPaused = false
        isDictating = false
    }

    DisposableEffect(agent.id) {
        onDispose {
            dictationJob?.cancel()
            dictationJob = null
        }
    }

    LaunchedEffect(isDictating, isDictationPaused) {
        if (isDictating && !isDictationPaused) {
            while (isActive && isDictating && !isDictationPaused) {
                delay(1000L)
                dictationElapsedSec++
            }
        }
    }

    LaunchedEffect(isDictating, isDictationPaused) {
        if (isDictating) {
            while (isActive && isDictating) {
                val sample = if (isDictationPaused) 0.05f else dictationRmsLevel.coerceIn(0.05f, 1f)
                dictationRmsHistory.add(sample)
                if (dictationRmsHistory.size > 28) {
                    dictationRmsHistory.removeAt(0)
                }
                delay(65L)
            }
        }
    }

    LaunchedEffect(isDictating) {
        if (isDictating) {
            dictationJob?.cancel()
            dictationJob = scope.launch(Dispatchers.IO) {
                var hitSizeCap = false
                val dictationBaseText = latestTextValue.text
                val lang = if (isZh) "zh" else null
                var partialJob: kotlinx.coroutines.Job? = null
                val lastPartialBytes = java.util.concurrent.atomic.AtomicInteger(0)
                val lastPartialText = java.util.concurrent.atomic.AtomicReference("")
                val pcmBytes = try {
                    recordDictationPcm16(
                        sampleRate = 16_000,
                        keepRecording = { isDictating && !dictationCancelled },
                        isPaused = { isDictationPaused },
                        onLevel = { lvl -> dictationRmsLevel = lvl },
                        onSnapshot = { snap ->
                            if (partialJob?.isActive != true && isDictating && !dictationCancelled) {
                                partialJob = scope.launch(Dispatchers.IO) {
                                    runCatching {
                                        repository.api.transcribeAudio(wrapWavHeader(snap, 16_000), "audio/wav", lang)
                                    }.onSuccess { res ->
                                        val t = res.text.trim()
                                        if (t.isNotBlank() && isDictating && !dictationCancelled) {
                                            lastPartialBytes.set(snap.size)
                                            lastPartialText.set(t)
                                            val combined = if (dictationBaseText.isBlank()) t else "${dictationBaseText.trimEnd()} $t"
                                            withContext(Dispatchers.Main) {
                                                latestOnTextChange(TextFieldValue(combined, TextRange(combined.length)))
                                            }
                                        }
                                    }
                                }
                            }
                        },
                        onSizeLimitReached = {
                            hitSizeCap = true
                            scope.launch(Dispatchers.Main) {
                                isDictating = false
                                isHoldDictating = false
                                Toast.makeText(
                                    context,
                                    if (isZh) "录音太长，请分段输入。" else "Recording too long. Dictate in shorter parts.",
                                    Toast.LENGTH_SHORT
                                ).show()
                            }
                        }
                    )
                } catch (e: CancellationException) {
                    partialJob?.cancel()
                    throw e
                } catch (e: Throwable) {
                    partialJob?.cancel()
                    withContext(Dispatchers.Main) {
                        isDictating = false
                        isHoldDictating = false
                        haptics.reject()
                        Toast.makeText(
                            context,
                            e.message ?: if (isZh) "麦克风录音失败" else "Microphone recording failed",
                            Toast.LENGTH_SHORT
                        ).show()
                    }
                    return@launch
                }

                partialJob?.cancel()
                if (dictationCancelled) {
                    withContext(Dispatchers.Main) {
                        latestOnTextChange(TextFieldValue(dictationBaseText, TextRange(dictationBaseText.length)))
                    }
                    return@launch
                }
                if (pcmBytes.size < 1600) {
                    withContext(Dispatchers.Main) {
                        haptics.reject()
                        Toast.makeText(
                            context,
                            if (isZh) "未检测到语音输入" else "No speech captured",
                            Toast.LENGTH_SHORT
                        ).show()
                    }
                    return@launch
                }

                val sendNow = dictationSendImmediately && !hitSizeCap
                val cachedPartialText = lastPartialText.get()
                if (pcmBytes.size == lastPartialBytes.get() && cachedPartialText.isNotBlank()) {
                    withContext(Dispatchers.Main) {
                        haptics.confirm()
                        val combined = if (dictationBaseText.isBlank()) cachedPartialText else "${dictationBaseText.trimEnd()} $cachedPartialText"
                        if (sendNow) latestOnDirectSend(combined)
                        else latestOnTextChange(TextFieldValue(combined, TextRange(combined.length)))
                    }
                    return@launch
                }

                withContext(Dispatchers.Main) { isTranscribing = true }
                val wav = wrapWavHeader(pcmBytes, 16_000)
                runCatching { repository.api.transcribeAudio(wav, "audio/wav", lang) }
                    .onSuccess { res ->
                        withContext(Dispatchers.Main) {
                            isTranscribing = false
                            val transcribed = res.text.trim()
                            if (transcribed.isBlank()) {
                                haptics.reject()
                                Toast.makeText(
                                    context,
                                    if (isZh) "未能识别语音内容" else "Could not transcribe audio",
                                    Toast.LENGTH_SHORT
                                ).show()
                            } else if (sendNow) {
                                haptics.confirm()
                                val combined = if (dictationBaseText.isBlank()) {
                                    transcribed
                                } else {
                                    "${dictationBaseText.trimEnd()} $transcribed"
                                }
                                latestOnDirectSend(combined)
                            } else {
                                haptics.confirm()
                                val combined = if (dictationBaseText.isBlank()) {
                                    transcribed
                                } else {
                                    "${dictationBaseText.trimEnd()} $transcribed"
                                }
                                latestOnTextChange(TextFieldValue(combined, TextRange(combined.length)))
                            }
                        }
                    }
                    .onFailure { err ->
                        if (err is CancellationException) return@onFailure
                        withContext(Dispatchers.Main) {
                            isTranscribing = false
                            haptics.reject()
                            Toast.makeText(
                                context,
                                err.message ?: if (isZh) "语音转写失败" else "Transcription failed",
                                Toast.LENGTH_SHORT
                            ).show()
                        }
                    }
            }
        }
    }

    // Caret-aware @ or / mention trigger scanning from selection.end
    val triggerMatch = remember(textValue.text, textValue.selection.end) {
        detectComposerTrigger(textValue.text, textValue.selection.end)
    }
    val rawTriggerToken = remember(triggerMatch) {
        triggerMatch?.let { "${it.prefix}${it.query}" }.orEmpty()
    }
    LaunchedEffect(rawTriggerToken) {
        if (dismissedTriggerToken != null && rawTriggerToken != dismissedTriggerToken) {
            dismissedTriggerToken = null
        }
    }
    val activeTrigger = remember(triggerMatch, rawTriggerToken, dismissedTriggerToken) {
        if (triggerMatch == null || rawTriggerToken == dismissedTriggerToken) {
            null
        } else {
            triggerMatch.prefix.toString() to triggerMatch.query
        }
    }

    BackHandler(enabled = showAttachSheet) {
        showAttachSheet = false
    }
    BackHandler(enabled = !showAttachSheet && activeTrigger != null) {
        dismissedTriggerToken = rawTriggerToken
    }

    val groupMemberIds = remember(agent.isGroup, agent.memberIds) {
        if (agent.isGroup) agent.memberIds.toSet() else emptySet()
    }
    val groupMembers = remember(agent.isGroup, agent.memberIds, allAgents) {
        if (!agent.isGroup) emptyList()
        else agent.memberIds.mapNotNull { id -> allAgents.find { it.id == id && !it.isGroup } }
    }
    // Strictly scope @ candidates in group chats to roomMembers (never leak non-members)
    val orderedMentionAgents = remember(agent.isGroup, groupMembers, allAgents) {
        val nonGroup = allAgents.filter { !it.isGroup }
        if (agent.isGroup) groupMembers else nonGroup
    }
    val validMentionNames = remember(orderedMentionAgents, agent.isGroup) {
        buildSet {
            orderedMentionAgents.forEach { bot ->
                if (bot.name.isNotBlank()) add(bot.name.trim())
                if (bot.id.isNotBlank()) add(bot.id.trim())
            }
            if (agent.isGroup && orderedMentionAgents.size >= 2) {
                add("everyone")
            }
        }
    }
    val sortedMentionNames = remember(validMentionNames) {
        validMentionNames.sortedByDescending { it.length }
    }

    // Build focus-gated suggestions (empty-draft Quick Phrases + AI/Frequent OR typing Local-Match chips)
    val effectiveQuickPhrases = remember(suggestions, suggestionSettings) {
        val fromResp = suggestions?.quickPhrases?.mapNotNull { it.text.trim().takeIf { t -> t.isNotEmpty() } }.orEmpty()
        val fromSettings = suggestionSettings.quickPhrases.mapNotNull { it.text.trim().takeIf { t -> t.isNotEmpty() } }
        (fromResp.ifEmpty { fromSettings }).distinct()
    }

    val emptyModeChips = remember(suggestions, suggestionSettings, effectiveQuickPhrases, isRunning, recentSentTexts) {
        if (!suggestionSettings.enabled || suggestions?.enabled == false) return@remember emptyList()
        val out = mutableListOf<SuggestionChipItem>()
        val seen = LinkedHashSet<String>()
        // 1. Quick phrases always shown first (even while Bot is busy!)
        effectiveQuickPhrases.forEach { p ->
            if (seen.add(p)) out.add(SuggestionChipItem(p, SuggestionChipKind.PHRASE))
        }
        // 2. AI smart replies (hidden while busy, filtered for assistant-offer voice & recentSent)
        if (!isRunning && suggestionSettings.aiEnabled && suggestions != null) {
            val aiRaw = buildList {
                addAll(suggestions.aiSuggestions)
                if (isEmpty()) {
                    suggestions.items.filter { it.type != "phrase" && it.type != "quick_phrase" }.forEach { add(it.text) }
                    addAll(suggestions.suggestions)
                }
            }
            var aiAdded = 0
            for (raw in aiRaw) {
                val clean = raw.trim()
                if (clean.isEmpty() || clean in recentSentTexts || isAssistantOfferPhrase(clean)) continue
                if (seen.add(clean)) {
                    out.add(SuggestionChipItem(clean, SuggestionChipKind.AI))
                    aiAdded++
                    if (aiAdded >= 3) break
                }
            }
            // 3. Frequent user habits filling up to 3 non-phrase slots
            if (aiAdded < 3) {
                for (raw in suggestions.frequentSuggestions) {
                    val clean = raw.trim()
                    if (clean.isEmpty() || clean in recentSentTexts) continue
                    if (seen.add(clean)) {
                        out.add(SuggestionChipItem(clean, SuggestionChipKind.FREQUENT))
                        aiAdded++
                        if (aiAdded >= 3) break
                    }
                }
            }
        }
        out
    }

    val localMatchChips = remember(textValue.text, suggestionSettings, effectiveQuickPhrases, suggestions, inlineCompletion) {
        if (!suggestionSettings.enabled || !suggestionSettings.localCompletionEnabled) return@remember emptyList()
        if (textValue.text.isBlank() || inlineCompletion.isNotBlank()) return@remember emptyList()
        buildLocalMatchCandidates(
            draft = textValue.text,
            quickPhrases = effectiveQuickPhrases,
            completionCandidates = suggestions?.completionCandidates.orEmpty(),
            maxCount = 3
        ).map { SuggestionChipItem(it, SuggestionChipKind.LOCAL_MATCH) }
    }

    val (showEmptySuggestionsStrip, showAiLoadingShimmer) = evaluateEmptySuggestionsStripVisibility(
        isComposerFocused = isComposerFocused,
        suppressUntilRefocus = suppressSuggestionsUntilRefocus,
        isEditing = editingState != null,
        draftText = textValue.text,
        suggestionsDismissed = suggestionsDismissed,
        settingsEnabled = suggestionSettings.enabled,
        responseEnabled = suggestions?.enabled,
        isRunning = isRunning,
        aiEnabled = suggestionSettings.aiEnabled,
        hasHistory = hasHistory,
        isSuggestionsLoading = isSuggestionsLoading,
        hasEmptyModeChips = emptyModeChips.isNotEmpty()
    )

    val showLocalMatchStrip = isComposerFocused &&
        editingState == null &&
        activeTrigger == null &&
        textValue.text != dismissedMatchDraft &&
        localMatchChips.isNotEmpty()

    val bottomInsets = if (imePaddingEnabled) {
        WindowInsets.navigationBars.union(WindowInsets.ime)
    } else {
        WindowInsets.navigationBars
    }

    val showAcceptChip = inlineCompletion.isNotBlank() && editingState == null && !isDictating
    val hasFloatingOverlay = activeTrigger != null || showAcceptChip ||
        showEmptySuggestionsStrip || showLocalMatchStrip

    val overlayComposable: @Composable () -> Unit = {
        val slideOffsetPx = with(density) { 3.dp.roundToPx() }
        AnimatedVisibility(
            visible = hasFloatingOverlay,
            enter = fadeIn(tween(RokBotMotion.suggestionBarFadeMs)) +
                androidx.compose.animation.slideInVertically(tween(RokBotMotion.suggestionBarFadeMs)) { slideOffsetPx },
            exit = fadeOut(tween(RokBotMotion.suggestionBarFadeMs)) +
                androidx.compose.animation.slideOutVertically(tween(RokBotMotion.suggestionBarFadeMs)) { slideOffsetPx }
        ) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .zIndex(4f),
                verticalArrangement = Arrangement.spacedBy(4.dp)
            ) {
                if (activeTrigger != null && triggerMatch != null) {
                    if (activeTrigger.first == ":") {
                        EmojiAutocompletePopupCard(
                            query = activeTrigger.second,
                            onPickEmoji = { entry ->
                                val start = triggerMatch.tokenStart.coerceIn(0, textValue.text.length)
                                val end = triggerMatch.tokenEnd.coerceIn(start, textValue.text.length)
                                val before = textValue.text.substring(0, start)
                                val after = textValue.text.substring(end)
                                val updated = "$before${entry.emoji}$after"
                                val newCaret = (before.length + entry.emoji.length).coerceAtMost(updated.length)
                                onTextChange(TextFieldValue(updated, TextRange(newCaret)))
                            }
                        )
                    } else {
                        MentionSuggestionMenu(
                            prefix = activeTrigger.first,
                            query = activeTrigger.second,
                            isGroupChat = agent.isGroup,
                            agents = orderedMentionAgents,
                            allAgents = allAgents,
                            gatewayUrl = gatewayUrl,
                            groupMemberIds = groupMemberIds,
                            skills = agentSkills,
                            onPick = { replacement ->
                                val start = triggerMatch.tokenStart.coerceIn(0, textValue.text.length)
                                val end = triggerMatch.tokenEnd.coerceIn(start, textValue.text.length)
                                val before = textValue.text.substring(0, start)
                                val after = textValue.text.substring(end)
                                if (replacement == "/call" && !agent.isGroup) {
                                    val updated = (before + after).trimEnd()
                                    onTextChange(TextFieldValue(updated, TextRange(before.length.coerceAtMost(updated.length))))
                                    onOpenVoiceCall()
                                } else {
                                    val suffix = if (after.startsWith(" ") || after.startsWith("\n")) "" else " "
                                    val updated = "$before$replacement$suffix$after"
                                    val newCaret = (before.length + replacement.length + suffix.length).coerceAtMost(updated.length)
                                    onTextChange(TextFieldValue(updated, TextRange(newCaret)))
                                }
                            }
                        )
                    }
                }

                if (showAcceptChip) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp)
                    ) {
                        Surface(
                            onClick = {
                                haptics.tick()
                                onAcceptInlineCompletion()
                            },
                            shape = RoundedCornerShape(13.dp),
                            color = colors.bgCard,
                            border = BorderStroke(RokBotSize.border, colors.border),
                            modifier = Modifier
                                .height(26.dp)
                                .weight(1f, fill = false)
                                .widthIn(max = 260.dp)
                        ) {
                            Row(
                                modifier = Modifier.padding(horizontal = 10.dp),
                                verticalAlignment = Alignment.CenterVertically
                            ) {
                                Text(
                                    text = tr("⇥ 补全", "⇥ Accept"),
                                    color = colors.textSecondary,
                                    fontSize = 11.5.sp,
                                    fontWeight = FontWeight.SemiBold
                                )
                                Spacer(Modifier.width(6.dp))
                                Text(
                                    text = inlineCompletion.trim(),
                                    color = colors.textMuted,
                                    fontSize = 12.sp,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis
                                )
                            }
                        }
                        IconButton(
                            onClick = onDismissInlineCompletion,
                            modifier = Modifier.size(24.dp)
                        ) {
                            Icon(
                                Icons.Rounded.Close,
                                contentDescription = tr("忽略补全", "Dismiss completion"),
                                tint = colors.textMuted,
                                modifier = Modifier.size(14.dp)
                            )
                        }
                    }
                }

                if (showEmptySuggestionsStrip || showLocalMatchStrip) {
                    val activeChips = if (showLocalMatchStrip) localMatchChips else emptyModeChips
                    val allShownTexts = remember(activeChips) { activeChips.map { it.text } }
                    Box(modifier = Modifier.fillMaxWidth()) {
                        SuggestionsBarRow(
                            chips = activeChips,
                            isLocalMatchMode = showLocalMatchStrip,
                            isLoading = showEmptySuggestionsStrip && showAiLoadingShimmer,
                            onTap = { chip ->
                                haptics.tick()
                                if (chip.kind == SuggestionChipKind.LOCAL_MATCH) {
                                    onTapLocalMatchFill(chip.text)
                                } else {
                                    suppressSuggestionsUntilRefocus = true
                                    onTapSuggestionSend(chip.text, chip.kind == SuggestionChipKind.PHRASE, allShownTexts)
                                }
                            },
                            onLongPress = { chip ->
                                haptics.lightClick()
                                suppressSuggestionsUntilRefocus = true
                                onLongPressSuggestionInsert(chip.text)
                            },
                            onDismiss = {
                                if (showLocalMatchStrip) {
                                    dismissedMatchDraft = textValue.text
                                } else {
                                    suppressSuggestionsUntilRefocus = true
                                    onDismissSuggestions()
                                }
                            }
                        )
                    }
                }
            }
        }
    }

    if (floatingOverlayState != null) {
        SideEffect {
            if (hasFloatingOverlay) {
                floatingOverlayState.content = overlayComposable
                if (!floatingOverlayState.hasVisibleOverlay) {
                    floatingOverlayState.hasVisibleOverlay = true
                }
            } else {
                if (floatingOverlayState.hasVisibleOverlay) {
                    floatingOverlayState.hasVisibleOverlay = false
                }
                if (floatingOverlayState.content != null) {
                    floatingOverlayState.content = null
                }
            }
        }
        DisposableEffect(floatingOverlayState) {
            onDispose {
                floatingOverlayState.content = null
                floatingOverlayState.hasVisibleOverlay = false
            }
        }
    }

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .windowInsetsPadding(bottomInsets)
            .padding(horizontal = 12.dp, vertical = 8.dp)
    ) {
        if (floatingOverlayState == null && (hasFloatingOverlay || (suggestionSettings.enabled && emptyModeChips.isNotEmpty() && !suggestionsDismissed))) {
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .defaultMinSize(minHeight = 36.dp)
                    .padding(bottom = 2.dp)
                    .zIndex(4f),
                contentAlignment = Alignment.BottomStart
            ) {
                if (hasFloatingOverlay) {
                    overlayComposable()
                }
            }
        }

        // Offline / Reconnecting Retry banner above composer
        val showOfflineBanner = connectionState == StreamConnectionState.DISCONNECTED ||
            connectionState == StreamConnectionState.RECONNECTING
        AnimatedVisibility(visible = showOfflineBanner) {
            OfflineReconnectBanner(
                isReconnecting = connectionState == StreamConnectionState.RECONNECTING,
                onRetry = {
                    haptics.tick()
                    onReconnect()
                }
            )
        }

        // Mic-denied Open Settings banner
        AnimatedVisibility(visible = showMicPermissionDeniedBanner) {
            MicPermissionDeniedBanner(
                onOpenSettings = {
                    showMicPermissionDeniedBanner = false
                    runCatching {
                        val intent = Intent(
                            Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                            Uri.fromParts("package", context.packageName, null)
                        ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                        context.startActivity(intent)
                    }
                },
                onDismiss = { showMicPermissionDeniedBanner = false }
            )
        }

        // Sticky Failed-Sends Banner above composer
        AnimatedVisibility(visible = failedSends != null && failedSends.count > 0) {
            failedSends?.let { fs ->
                FailedSendsBanner(
                    summary = fs,
                    onJump = { onJumpToFailed(fs.firstEntryId) },
                    onRetryAll = {
                        haptics.tick()
                        onRetryAllFailed()
                    },
                    onDiscardAll = {
                        haptics.tick()
                        onDiscardAllFailed()
                    }
                )
            }
        }

        // Edit Mode banner
        AnimatedVisibility(visible = editingState != null) {
            editingState?.let { ed ->
                Surface(
                    shape = RoundedCornerShape(12.dp),
                    color = colors.bgSurface2,
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(bottom = 6.dp)
                ) {
                    Row(
                        modifier = Modifier.padding(horizontal = 12.dp, vertical = 7.dp),
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        Box(
                            modifier = Modifier
                                .width(3.dp)
                                .height(26.dp)
                                .background(cursorColor, RoundedCornerShape(2.dp))
                        )
                        Spacer(Modifier.width(8.dp))
                        Column(modifier = Modifier.weight(1f)) {
                            Text(
                                text = tr("正在编辑消息", "Editing message"),
                                color = cursorColor,
                                fontSize = 11.5.sp,
                                fontWeight = FontWeight.SemiBold
                            )
                            Text(
                                text = ed.originalText.lineSequence().firstOrNull().orEmpty(),
                                color = colors.textSecondary,
                                fontSize = 12.5.sp,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis
                            )
                        }
                        IconButton(onClick = onCancelEdit, modifier = Modifier.size(24.dp)) {
                            Icon(Icons.Rounded.Close, contentDescription = tr("取消编辑", "Cancel edit"), tint = colors.textMuted, modifier = Modifier.size(16.dp))
                        }
                    }
                }
            }
        }

        // Permanent parent Box wrapping normal composer & DictationPillBar overlay
        // so the mic pointerInput gesture host NEVER unmounts on startDictation(holdMode = true)!
        val hasContent = textValue.text.isNotBlank() || attachments.isNotEmpty()
        val canSend = if (editingState != null) {
            textValue.text.isNotBlank()
        } else {
            hasContent && attachments.all { it.error == null }
        }
        val showSendButton = editingState != null || hasContent
        val textLayoutResultRef = remember { arrayOfNulls<TextLayoutResult>(1) }
        var showExpandEditorButton by remember { mutableStateOf(false) }
        var fieldContainerWidthPx by remember { mutableIntStateOf(0) }
        val lineHeightPx = with(density) { 24.sp.toPx() }
        val wrapHysteresisPx = with(density) { 12.dp.toPx() }
        val minGhostSpacePx = with(density) { 20.dp.toPx() }
        val effectiveCaretEndForSyntax = if (textValue.text.indexOf('@') >= 0 && textValue.selection.collapsed) {
            textValue.selection.end
        } else {
            -1
        }
        val syntaxVisualTransformation = remember(sortedMentionNames, effectiveCaretEndForSyntax, colors.blueAccent) {
            ComposerSyntaxVisualTransformation(
                sortedMentionNames = sortedMentionNames,
                caretEnd = effectiveCaretEndForSyntax,
                mentionColor = colors.blueAccent,
                skillColor = Color(0xFFFF9800)
            )
        }
        val receiveContentListener = remember {
            ReceiveContentListener { transferableContent ->
                if (!transferableContent.hasMediaType(MediaType.Image)) {
                    return@ReceiveContentListener transferableContent
                }
                val clipData = transferableContent.clipEntry.clipData
                var consumedAny = false
                for (idx in 0 until clipData.itemCount) {
                    val itemUri = clipData.getItemAt(idx)?.uri ?: continue
                    val mime = runCatching { context.contentResolver.getType(itemUri) }.getOrNull()
                    if (mime == null || mime.startsWith("image/", ignoreCase = true)) {
                        latestOnAddAttachment(itemUri)
                        consumedAny = true
                    }
                }
                if (consumedAny) {
                    transferableContent.consume { item -> item.uri != null }
                } else {
                    transferableContent
                }
            }
        }
        val showDictationOverlay = isDictating || isTranscribing

        Box(modifier = Modifier.fillMaxWidth()) {
            Surface(
                shape = RoundedCornerShape(23.dp),
                color = colors.glassSurface,
                border = BorderStroke(1.dp, colors.glassStroke),
                shadowElevation = 0.dp,
                tonalElevation = 0.dp,
                modifier = Modifier
                    .fillMaxWidth()
                    .graphicsLayer { alpha = if (showDictationOverlay) 0f else 1f }
                    .then(if (showDictationOverlay) Modifier else Modifier.rokBotSoftShadow(shapeRadiusDp = 23.dp))
            ) {
                Column(modifier = Modifier.fillMaxWidth()) {
                    AnimatedVisibility(
                        visible = quote != null && editingState == null,
                        enter = expandVertically(
                            animationSpec = tween(240, easing = CubicBezierEasing(0.33f, 1f, 0.68f, 1f))
                        ) + fadeIn(tween(180)),
                        exit = shrinkVertically(
                            animationSpec = tween(200, easing = CubicBezierEasing(0.33f, 1f, 0.68f, 1f))
                        ) + fadeOut(tween(140))
                    ) {
                        quote?.let { q ->
                            ComposerInlineQuotePill(
                                quote = q,
                                onClick = {
                                    haptics.tick()
                                    onClickQuote()
                                },
                                onDismiss = {
                                    haptics.tick()
                                    onClearQuote()
                                }
                            )
                        }
                    }

                    // Staged attachment tray placed directly inside the glass composer box
                    AnimatedVisibility(
                        visible = attachments.isNotEmpty() && editingState == null,
                        enter = expandVertically(
                            animationSpec = tween(220, easing = CubicBezierEasing(0.33f, 1f, 0.68f, 1f))
                        ) + fadeIn(tween(160)),
                        exit = shrinkVertically(
                            animationSpec = tween(180, easing = CubicBezierEasing(0.33f, 1f, 0.68f, 1f))
                        ) + fadeOut(tween(120))
                    ) {
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .holdBackSwipeWhileDragging()
                                .horizontalScroll(rememberScrollState())
                                .padding(
                                    start = 10.dp,
                                    end = 10.dp,
                                    top = if (quote != null) 4.dp else 10.dp,
                                    bottom = 4.dp
                                ),
                            horizontalArrangement = Arrangement.spacedBy(8.dp)
                        ) {
                            attachments.forEach { att ->
                                val isImage = att.mimeType?.startsWith("image/", ignoreCase = true) == true ||
                                    Regex("\\.(png|jpe?g|webp|gif|heic|bmp)$", RegexOption.IGNORE_CASE).containsMatchIn(att.name)
                                StagedAttachmentCard(
                                    att = att,
                                    onRemove = { onRemoveAttachment(att.id) },
                                    onRetry = { onRetryAttachment(att.id) },
                                    onMarkup = if (isImage && !att.isVideo && att.localUri.isNotBlank() && onMarkupAttachment != null) {
                                        { onMarkupAttachment(att) }
                                    } else null,
                                    onPreview = {
                                        if (onPreviewAttachment != null) {
                                            onPreviewAttachment(att)
                                        } else {
                                            if (isImage && att.localUri.isNotBlank()) {
                                                onPreviewImage(att.localUri)
                                            }
                                        }
                                    }
                                )
                            }
                        }
                    }

                    ComposerWrapHysteresisBox(
                        lineHeightPx = lineHeightPx,
                        minHysteresisPx = wrapHysteresisPx,
                        resetKey = textValue.text.isEmpty(),
                        modifier = Modifier.fillMaxWidth()
                    ) {
                    Row(
                        modifier = Modifier
                            .defaultMinSize(minHeight = 46.dp)
                            .padding(horizontal = 8.dp, vertical = 5.dp),
                        verticalAlignment = Alignment.Bottom
                    ) {
                        // Leading + attach button locked in 36.dp container
                        if (editingState == null) {
                            Box(modifier = Modifier.size(36.dp)) {
                                val attachInteraction = remember { MutableInteractionSource() }
                                Surface(
                                    onClick = {
                                        haptics.tick()
                                        showAttachSheet = !showAttachSheet
                                    },
                                    interactionSource = attachInteraction,
                                    shape = CircleShape,
                                    color = colors.bgSurface2,
                                    modifier = Modifier
                                        .size(36.dp)
                                        .rokBotPressScale(pressedScale = 0.92f, interactionSource = attachInteraction)
                                ) {
                                    Box(contentAlignment = Alignment.Center) {
                                        Icon(
                                            imageVector = Icons.Rounded.Add,
                                            contentDescription = tr("添加附件", "Attach"),
                                            tint = colors.textPrimary,
                                            modifier = Modifier.size(20.dp)
                                        )
                                    }
                                }

                                if (showAttachSheet) {
                                    val attachPopTransition = remember {
                                        MutableTransitionState(false).apply { targetState = true }
                                    }
                                    val popupOffsetY = -with(density) { 54.dp.roundToPx() }
                                    Popup(
                                        alignment = Alignment.BottomStart,
                                        offset = IntOffset(0, popupOffsetY),
                                        onDismissRequest = { showAttachSheet = false },
                                        properties = PopupProperties(focusable = true)
                                    ) {
                                        androidx.compose.animation.AnimatedVisibility(
                                            visibleState = attachPopTransition,
                                            enter = fadeIn(tween(150)) + scaleIn(
                                                initialScale = 0.88f,
                                                transformOrigin = TransformOrigin(0.14f, 1f),
                                                animationSpec = tween(170, easing = CubicBezierEasing(0.22f, 1f, 0.36f, 1f))
                                            ),
                                            exit = fadeOut(tween(110)) + scaleOut(
                                                targetScale = 0.90f,
                                                transformOrigin = TransformOrigin(0.14f, 1f),
                                                animationSpec = tween(110)
                                            )
                                        ) {
                                            AttachPopoverCard(
                                                onPickRecentPhoto = { uri ->
                                                    showAttachSheet = false
                                                    onAddAttachment(uri)
                                                },
                                                onPickPhotos = {
                                                    showAttachSheet = false
                                                    photoPicker.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageAndVideo))
                                                },
                                                onTakePhoto = {
                                                    showAttachSheet = false
                                                    val values = ContentValues().apply {
                                                        put(MediaStore.Images.Media.DISPLAY_NAME, "rokbot_${System.currentTimeMillis()}.jpg")
                                                        put(MediaStore.Images.Media.MIME_TYPE, "image/jpeg")
                                                    }
                                                    val photoUri = context.contentResolver.insert(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, values)
                                                    if (photoUri != null) {
                                                        cameraUri = photoUri
                                                        runCatching { cameraLauncher.launch(photoUri) }
                                                    }
                                                },
                                                onChooseFile = {
                                                    showAttachSheet = false
                                                    filePicker.launch(arrayOf("*/*"))
                                                }
                                            )
                                        }
                                    }
                                }
                            }
                            Spacer(Modifier.width(10.dp))
                        } else {
                            Spacer(Modifier.width(6.dp))
                        }

                        // Text field with caret-measured single-line ghost completion overlay (NEVER wraps BasicTextField)
                        val textBoxInteraction = remember { MutableInteractionSource() }
                        @Suppress("DEPRECATION")
                        val inputTextStyle = remember(colors.textPrimary) {
                            TextStyle(
                                color = colors.textPrimary,
                                fontSize = 17.sp,
                                lineHeight = 24.sp,
                                letterSpacing = 0.01.em,
                                platformStyle = PlatformTextStyle(includeFontPadding = false)
                            )
                        }
                        Box(
                            modifier = Modifier
                                .weight(1f)
                                .heightIn(max = 240.dp)
                                .pointerInput(agent.id) {
                                    awaitEachGesture {
                                        awaitFirstDown(pass = PointerEventPass.Initial)
                                        if (showAttachSheet) showAttachSheet = false
                                        if (isComposerFocused) {
                                            dispatchComposerFocused(clearSuppression = true)
                                        }
                                    }
                                }
                                .clickable(
                                    interactionSource = textBoxInteraction,
                                    indication = null
                                ) {
                                    if (showAttachSheet) showAttachSheet = false
                                    runCatching { focusRequester.requestFocus() }
                                    keyboardController?.show()
                                }
                                .pointerInput(inlineCompletion) {
                                    if (inlineCompletion.isNotBlank()) {
                                        detectHorizontalDragGestures { _, dragAmount ->
                                            if (dragAmount > 24f) {
                                                haptics.tick()
                                                onAcceptInlineCompletion()
                                            }
                                        }
                                    }
                                },
                            contentAlignment = Alignment.CenterStart
                        ) {
                            BasicTextField(
                                value = textValue,
                                onValueChange = { next ->
                                    val atomic = tryAtomicChipBackspace(textValue, next, validMentionNames)
                                    onTextChange(atomic ?: next)
                                },
                                textStyle = inputTextStyle,
                                visualTransformation = syntaxVisualTransformation,
                                cursorBrush = SolidColor(cursorColor),
                                maxLines = 12,
                                onTextLayout = {
                                    textLayoutResultRef[0] = it
                                    val shouldShow = it.lineCount >= 4
                                    if (showExpandEditorButton != shouldShow) {
                                        showExpandEditorButton = shouldShow
                                    }
                                },
                                decorationBox = { innerTextField ->
                                    Box(
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .onSizeChanged { fieldContainerWidthPx = it.width }
                                            .defaultMinSize(minHeight = 36.dp)
                                            .padding(
                                                top = 4.dp,
                                                bottom = 4.dp,
                                                end = if (showExpandEditorButton) 30.dp else 0.dp
                                            ),
                                        contentAlignment = Alignment.CenterStart
                                    ) {
                                        if (textValue.text.isEmpty()) {
                                            Text(
                                                text = formatComposerPlaceholder(
                                                    agentName = agent.name,
                                                    isGroupChat = agent.isGroup,
                                                    isZh = isZh
                                                ),
                                                style = inputTextStyle.copy(color = colors.textMuted),
                                                maxLines = 1,
                                                overflow = TextOverflow.Ellipsis
                                            )
                                        }
                                        innerTextField()

                                        // Full-width single-line ghost suffix overlay measured from trailing caret (caretX);
                                        // padding(start = caretXDp) precedes clickable so taps on gray ghost text accept
                                        // immediately while taps on typed text still pass through to BasicTextField.
                                        val layout = textLayoutResultRef[0]
                                        val canDrawGhost = layout != null &&
                                            inlineCompletion.isNotBlank() &&
                                            editingState == null &&
                                            textValue.composition == null &&
                                            textValue.selection.collapsed &&
                                            textValue.selection.end == textValue.text.length &&
                                            !textValue.text.contains('\n') &&
                                            layout.lineCount <= 1
                                        if (canDrawGhost && layout != null) {
                                            val cursorRect = runCatching {
                                                layout.getCursorRect(textValue.selection.end.coerceIn(0, textValue.text.length))
                                            }.getOrNull()
                                            val caretX = cursorRect?.right ?: 0f
                                            val endPadPx = if (showExpandEditorButton) with(density) { 30.dp.toPx() } else 0f
                                            val availableWidthPx = maxOf(
                                                fieldContainerWidthPx.toFloat() - endPadPx,
                                                layout.size.width.toFloat()
                                            )
                                            val remainingPx = availableWidthPx - caretX
                                            if (remainingPx >= minGhostSpacePx) {
                                                val caretXDp = with(density) { caretX.toDp() }
                                                val ghostInteraction = remember { MutableInteractionSource() }
                                                Box(
                                                    modifier = Modifier
                                                        .fillMaxWidth()
                                                        .padding(start = caretXDp)
                                                        .defaultMinSize(minHeight = 32.dp)
                                                        .clickable(
                                                            interactionSource = ghostInteraction,
                                                            indication = null
                                                        ) {
                                                            haptics.tick()
                                                            onAcceptInlineCompletion()
                                                        }
                                                        .clipToBounds(),
                                                    contentAlignment = Alignment.CenterStart
                                                ) {
                                                    Text(
                                                        text = inlineCompletion,
                                                        style = inputTextStyle.copy(color = colors.textMuted.copy(alpha = 0.65f)),
                                                        softWrap = false,
                                                        maxLines = 1,
                                                        overflow = TextOverflow.Ellipsis
                                                    )
                                                }
                                            }
                                        }
                                    }
                                },
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .contentReceiver(receiveContentListener)
                                    .focusRequester(focusRequester)
                                    .onFocusChanged { fs ->
                                        val wasFocused = isComposerFocused
                                        isComposerFocused = fs.isFocused
                                        if (fs.isFocused && !wasFocused) {
                                            dispatchComposerFocused(clearSuppression = true)
                                        } else if (!fs.isFocused) {
                                            suppressSuggestionsUntilRefocus = false
                                        }
                                    }
                                    .onPreviewKeyEvent { ev ->
                                        if (ev.type == KeyEventType.KeyDown && inlineCompletion.isNotBlank() && activeTrigger == null) {
                                            when (ev.key) {
                                                Key.Tab, Key.DirectionRight -> {
                                                    if (textValue.selection.collapsed && textValue.selection.end == textValue.text.length) {
                                                        onAcceptInlineCompletion()
                                                        true
                                                    } else false
                                                }
                                                Key.Escape -> {
                                                    onDismissInlineCompletion()
                                                    true
                                                }
                                                else -> false
                                            }
                                        } else false
                                    }
                            )

                            if (showExpandEditorButton) {
                                IconButton(
                                    onClick = {
                                        haptics.tick()
                                        showExpandedEditor = true
                                    },
                                    modifier = Modifier
                                        .align(Alignment.TopEnd)
                                        .size(26.dp)
                                ) {
                                    Icon(
                                        imageVector = Icons.Rounded.OpenInFull,
                                        contentDescription = tr("展开编辑", "Expand editor"),
                                        tint = colors.textMuted,
                                        modifier = Modifier.size(15.dp)
                                    )
                                }
                            }
                        }

                        Spacer(Modifier.width(8.dp))

                        // When running with typed content, keep dedicated Stop (■) visible alongside Send/Queue (↑)
                        if (isRunning && hasContent && editingState == null) {
                            val stopInteraction = remember { MutableInteractionSource() }
                            Box(modifier = Modifier.size(36.dp)) {
                                Surface(
                                    onClick = {
                                        haptics.tick()
                                        onStopRun()
                                    },
                                    interactionSource = stopInteraction,
                                    shape = CircleShape,
                                    color = colors.bgSurface2,
                                    modifier = Modifier
                                        .size(36.dp)
                                        .rokBotPressScale(pressedScale = 0.92f, interactionSource = stopInteraction)
                                ) {
                                    Box(contentAlignment = Alignment.Center) {
                                        Icon(
                                            imageVector = Icons.Rounded.Stop,
                                            contentDescription = tr("停止", "Stop"),
                                            tint = colors.textPrimary,
                                            modifier = Modifier.size(18.dp)
                                        )
                                    }
                                }
                            }
                            Spacer(Modifier.width(6.dp))
                        }

                        // Trailing control locked in fixed 36.dp container (opacity/scale swap only, zero SizeTransform)
                        val rightAction = when {
                            editingState != null -> ComposerRightAction.EDIT
                            showSendButton -> ComposerRightAction.SEND
                            isRunning -> ComposerRightAction.STOP
                            else -> ComposerRightAction.DICTATE
                        }
                        val actionMorphSpring = remember { spring<Float>(dampingRatio = 0.80f, stiffness = 500f) }
                        Box(modifier = Modifier.size(36.dp)) {
                            AnimatedContent(
                                targetState = rightAction,
                                transitionSpec = {
                                    (scaleIn(initialScale = 0.82f, animationSpec = actionMorphSpring) + fadeIn(actionMorphSpring))
                                        .togetherWith(scaleOut(targetScale = 0.82f, animationSpec = actionMorphSpring) + fadeOut(actionMorphSpring))
                                },
                                label = "composer_right_action"
                            ) { action ->
                                when (action) {
                                    ComposerRightAction.EDIT -> {
                                        val editInteraction = remember { MutableInteractionSource() }
                                        Surface(
                                            onClick = {
                                                if (canSend) {
                                                    haptics.confirm()
                                                    onConfirmEdit()
                                                }
                                            },
                                            interactionSource = editInteraction,
                                            shape = CircleShape,
                                            color = if (canSend) primaryAccent else colors.bgSurface2,
                                            modifier = Modifier
                                                .size(36.dp)
                                                .rokBotPressScale(enabled = canSend, pressedScale = 0.92f, interactionSource = editInteraction)
                                        ) {
                                            Box(contentAlignment = Alignment.Center) {
                                                Icon(
                                                    imageVector = Icons.Rounded.Check,
                                                    contentDescription = tr("保存编辑", "Save edit"),
                                                    tint = if (canSend) primaryAccentInk else colors.textMuted,
                                                    modifier = Modifier.size(20.dp)
                                                )
                                            }
                                        }
                                    }
                                    ComposerRightAction.SEND -> {
                                        val sendInteraction = remember { MutableInteractionSource() }
                                        Surface(
                                            onClick = {
                                                if (canSend) {
                                                    haptics.tick()
                                                    onSend()
                                                }
                                            },
                                            interactionSource = sendInteraction,
                                            shape = CircleShape,
                                            color = if (canSend) primaryAccent else colors.bgSurface2,
                                            modifier = Modifier
                                                .size(36.dp)
                                                .rokBotPressScale(enabled = canSend, pressedScale = 0.92f, interactionSource = sendInteraction)
                                        ) {
                                            Box(contentAlignment = Alignment.Center) {
                                                Icon(
                                                    imageVector = Icons.Rounded.ArrowUpward,
                                                    contentDescription = tr("发送", "Send"),
                                                    tint = if (canSend) primaryAccentInk else colors.textMuted,
                                                    modifier = Modifier.size(20.dp)
                                                )
                                            }
                                        }
                                    }
                                    ComposerRightAction.STOP -> {
                                        val stopInteraction = remember { MutableInteractionSource() }
                                        Surface(
                                            onClick = {
                                                haptics.tick()
                                                onStopRun()
                                            },
                                            interactionSource = stopInteraction,
                                            shape = CircleShape,
                                            color = primaryAccent,
                                            modifier = Modifier
                                                .size(36.dp)
                                                .rokBotPressScale(pressedScale = 0.92f, interactionSource = stopInteraction)
                                        ) {
                                            Box(contentAlignment = Alignment.Center) {
                                                Icon(
                                                    imageVector = Icons.Rounded.Stop,
                                                    contentDescription = tr("停止", "Stop"),
                                                    tint = primaryAccentInk,
                                                    modifier = Modifier.size(18.dp)
                                                )
                                            }
                                        }
                                    }
                                    ComposerRightAction.DICTATE -> {
                                        val cancelThresholdPx = with(density) { 50.dp.toPx() }
                                        val lockThresholdPx = with(density) { 50.dp.toPx() }
                                        Surface(
                                            shape = CircleShape,
                                            color = colors.bgSurface2,
                                            modifier = Modifier
                                                .size(36.dp)
                                                .rokBotPressScale(pressedScale = 0.92f)
                                                .clip(CircleShape)
                                                .pointerInput(Unit) {
                                                    awaitEachGesture {
                                                        val down = awaitFirstDown(requireUnconsumed = false)
                                                        var holdStarted = false
                                                        var cancelled = false
                                                        var locked = false
                                                        var tickedCancel = false
                                                        var totalDragX = 0f
                                                        var totalDragY = 0f

                                                        val holdTimer = scope.launch {
                                                            delay(200L)
                                                            holdStarted = true
                                                            haptics.tick()
                                                            startDictation(holdMode = true)
                                                        }

                                                        try {
                                                            while (true) {
                                                                val event = awaitPointerEvent()
                                                                val change = event.changes.firstOrNull { it.id == down.id } ?: break
                                                                if (!change.pressed) {
                                                                    break
                                                                }
                                                                if (holdStarted && !locked) {
                                                                    val dx = change.position.x - change.previousPosition.x
                                                                    val dy = change.position.y - change.previousPosition.y
                                                                    totalDragX += dx
                                                                    totalDragY += dy
                                                                    val absX = abs(totalDragX)
                                                                    val absY = abs(totalDragY)
                                                                    if (totalDragY <= -lockThresholdPx && absY > absX) {
                                                                        locked = true
                                                                        isDictationLocked = true
                                                                        isHoldDictating = false
                                                                        dictationCancelMix = 0f
                                                                        dictationLockMix = 1f
                                                                        haptics.confirm()
                                                                        break
                                                                    }
                                                                    val cMix = if (totalDragX < 0f && absX >= absY) {
                                                                        ((-totalDragX) / cancelThresholdPx).coerceIn(0f, 1f)
                                                                    } else {
                                                                        0f
                                                                    }
                                                                    val lMix = if (totalDragY < 0f && absY > absX) {
                                                                        ((-totalDragY) / lockThresholdPx).coerceIn(0f, 1f)
                                                                    } else {
                                                                        0f
                                                                    }
                                                                    dictationCancelMix = cMix
                                                                    dictationLockMix = lMix
                                                                    if (cMix >= 1f && !tickedCancel) {
                                                                        tickedCancel = true
                                                                        cancelled = true
                                                                        haptics.heavyClick()
                                                                    } else if (cMix < 0.72f) {
                                                                        tickedCancel = false
                                                                        cancelled = false
                                                                    }
                                                                }
                                                            }
                                                        } finally {
                                                            holdTimer.cancel()
                                                        }

                                                        if (!locked) {
                                                            if (holdStarted) {
                                                                when {
                                                                    cancelled || dictationCancelMix >= 0.9f -> cancelDictation()
                                                                    else -> stopDictation(sendDirect = false)
                                                                }
                                                            } else {
                                                                haptics.tick()
                                                                startDictation(holdMode = false)
                                                            }
                                                        }
                                                    }
                                                }
                                        ) {
                                            Box(contentAlignment = Alignment.Center) {
                                                Icon(
                                                    imageVector = Icons.Rounded.Mic,
                                                    contentDescription = tr("语音输入", "Dictate"),
                                                    tint = colors.textPrimary,
                                                    modifier = Modifier.size(19.dp)
                                                )
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                    }
                }
            }

            // Overlay DictationPillBar inside the SAME parent Box so normal composer & mic pointerInput never unmount
            androidx.compose.animation.AnimatedVisibility(
                visible = showDictationOverlay,
                enter = fadeIn(tween(150)),
                exit = fadeOut(tween(150)),
                modifier = Modifier
                    .align(Alignment.BottomCenter)
                    .fillMaxWidth()
            ) {
                DictationPillBar(
                    isRecording = isDictating,
                    isTranscribing = isTranscribing,
                    isLocked = isDictationLocked,
                    isPaused = isDictationPaused,
                    elapsedSec = dictationElapsedSec,
                    rmsLevel = dictationRmsLevel,
                    rmsHistory = dictationRmsHistory,
                    cancelMix = dictationCancelMix,
                    lockMix = dictationLockMix,
                    isHoldMode = isHoldDictating,
                    primaryAccent = primaryAccent,
                    primaryAccentInk = primaryAccentInk,
                    onTogglePause = {
                        haptics.tick()
                        isDictationPaused = !isDictationPaused
                    },
                    onCancel = {
                        haptics.tick()
                        cancelDictation()
                    },
                    onStopInsert = {
                        haptics.tick()
                        stopDictation(sendDirect = false)
                    },
                    onStopSend = {
                        haptics.tick()
                        stopDictation(sendDirect = true)
                    }
                )
            }
        }

        if (showExpandedEditor) {
            ComposerEditorSheet(
                agent = agent,
                textValue = textValue,
                onTextChange = { next ->
                    val atomic = tryAtomicChipBackspace(textValue, next, validMentionNames)
                    onTextChange(atomic ?: next)
                },
                visualTransformation = syntaxVisualTransformation,
                canSend = canSend,
                primaryAccent = primaryAccent,
                primaryAccentInk = primaryAccentInk,
                cursorColor = cursorColor,
                onDismiss = { showExpandedEditor = false },
                onSend = {
                    showExpandedEditor = false
                    onSend()
                }
            )
        }
    }
}

@Composable
private fun AttachPopoverCard(
    onPickRecentPhoto: (Uri) -> Unit,
    onPickPhotos: () -> Unit,
    onTakePhoto: () -> Unit,
    onChooseFile: () -> Unit
) {
    val colors = RokBotPalette
    val sand = RokBotSandTokens
    Surface(
        shape = SquircleShape(22.dp),
        color = sand.surfaceElevated,
        border = BorderStroke(1.dp, sand.hairlineRing),
        shadowElevation = 0.dp,
        tonalElevation = 0.dp,
        modifier = Modifier
            .widthIn(min = 232.dp, max = 276.dp)
            .rokBotSoftShadow(shapeRadiusDp = 22.dp)
    ) {
        Column(modifier = Modifier.padding(vertical = 8.dp)) {
            RecentPhotosFan(
                onSelectPhoto = onPickRecentPhoto,
                modifier = Modifier.padding(horizontal = 12.dp, vertical = 6.dp)
            )
            HorizontalDivider(
                color = colors.border,
                modifier = Modifier.padding(horizontal = 12.dp, vertical = 2.dp)
            )
            AttachPopoverRow(
                icon = Icons.Outlined.PhotoLibrary,
                label = tr("照片或视频", "Photo or video"),
                onClick = onPickPhotos
            )
            AttachPopoverRow(
                icon = Icons.Outlined.PhotoCamera,
                label = tr("拍照", "Take photo"),
                onClick = onTakePhoto
            )
            AttachPopoverRow(
                icon = Icons.Outlined.Folder,
                label = tr("选择文件", "Choose file"),
                onClick = onChooseFile
            )
        }
    }
}

private fun requiredRecentPhotoPermissions(): Array<String> {
    return when {
        Build.VERSION.SDK_INT >= 34 -> arrayOf(
            Manifest.permission.READ_MEDIA_IMAGES,
            Manifest.permission.READ_MEDIA_VISUAL_USER_SELECTED
        )
        Build.VERSION.SDK_INT >= 33 -> arrayOf(Manifest.permission.READ_MEDIA_IMAGES)
        else -> arrayOf(Manifest.permission.READ_EXTERNAL_STORAGE)
    }
}

private fun hasRecentPhotoAccess(context: Context): Boolean {
    val fullGranted = if (Build.VERSION.SDK_INT >= 33) {
        ContextCompat.checkSelfPermission(context, Manifest.permission.READ_MEDIA_IMAGES) == PackageManager.PERMISSION_GRANTED
    } else {
        ContextCompat.checkSelfPermission(context, Manifest.permission.READ_EXTERNAL_STORAGE) == PackageManager.PERMISSION_GRANTED
    }
    if (fullGranted) return true
    if (Build.VERSION.SDK_INT >= 34) {
        return ContextCompat.checkSelfPermission(
            context,
            Manifest.permission.READ_MEDIA_VISUAL_USER_SELECTED
        ) == PackageManager.PERMISSION_GRANTED
    }
    return false
}

private suspend fun queryRecentPhotoUris(context: Context, limit: Int = 8): List<Uri> =
    withContext(Dispatchers.IO) {
        runCatching {
            val uris = ArrayList<Uri>(limit)
            val projection = arrayOf(MediaStore.Images.Media._ID)
            val sortOrder = "${MediaStore.Images.Media.DATE_ADDED} DESC"
            context.contentResolver.query(
                MediaStore.Images.Media.EXTERNAL_CONTENT_URI,
                projection,
                null,
                null,
                sortOrder
            )?.use { cursor ->
                val idCol = cursor.getColumnIndexOrThrow(MediaStore.Images.Media._ID)
                while (cursor.moveToNext() && uris.size < limit) {
                    val id = cursor.getLong(idCol)
                    uris.add(ContentUris.withAppendedId(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, id))
                }
            }
            uris
        }.getOrDefault(emptyList())
    }

/**
 * Fanned quick-access strip of recent MediaStore photos inside the `+` attachment popover.
 */
@Composable
private fun RecentPhotosFan(
    onSelectPhoto: (Uri) -> Unit,
    modifier: Modifier = Modifier
) {
    val context = LocalContext.current
    val colors = RokBotPalette
    val haptics = rememberRokBotHaptics()
    var hasAccess by remember { mutableStateOf(hasRecentPhotoAccess(context)) }
    var recentUris by remember { mutableStateOf<List<Uri>>(emptyList()) }

    val permissionLauncher = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.RequestMultiplePermissions()
    ) {
        hasAccess = hasRecentPhotoAccess(context)
    }

    LaunchedEffect(hasAccess) {
        recentUris = if (hasAccess) queryRecentPhotoUris(context, limit = 8) else emptyList()
    }

    if (!hasAccess) {
        Surface(
            onClick = {
                haptics.detent()
                permissionLauncher.launch(requiredRecentPhotoPermissions())
            },
            shape = SquircleShape(12.dp),
            color = colors.bgSurface2,
            modifier = modifier.fillMaxWidth()
        ) {
            Row(
                modifier = Modifier.padding(horizontal = 10.dp, vertical = 9.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp)
            ) {
                Icon(
                    imageVector = Icons.Outlined.Collections,
                    contentDescription = null,
                    tint = colors.textSecondary,
                    modifier = Modifier.size(18.dp)
                )
                Text(
                    text = tr("授权显示最近照片", "Show recent photos"),
                    color = colors.textPrimary,
                    fontSize = 12.5.sp,
                    fontWeight = FontWeight.Medium,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis
                )
            }
        }
        return
    }

    if (recentUris.isEmpty()) return

    Column(
        modifier = modifier.fillMaxWidth(),
        verticalArrangement = Arrangement.spacedBy(6.dp)
    ) {
        Text(
            text = tr("最近照片", "Recent photos"),
            color = colors.textMuted,
            fontSize = 11.sp,
            fontWeight = FontWeight.SemiBold
        )
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .horizontalScroll(rememberScrollState()),
            horizontalArrangement = Arrangement.spacedBy((-10).dp),
            verticalAlignment = Alignment.CenterVertically
        ) {
            recentUris.forEachIndexed { idx, uri ->
                val fanAngle = when (idx) {
                    0 -> -4.5f
                    1 -> -1.5f
                    2 -> 2.0f
                    else -> 4.5f
                }
                Box(
                    modifier = Modifier
                        .size(54.dp)
                        .graphicsLayer { rotationZ = fanAngle }
                        .clip(SquircleShape(12.dp))
                        .background(colors.bgSurface2)
                        .clickable {
                            haptics.detent()
                            onSelectPhoto(uri)
                        }
                ) {
                    AsyncImage(
                        model = uri,
                        contentDescription = null,
                        contentScale = ContentScale.Crop,
                        modifier = Modifier.fillMaxSize()
                    )
                }
            }
        }
    }
}

@Composable
private fun AttachPopoverRow(
    icon: ImageVector,
    label: String,
    onClick: () -> Unit
) {
    val colors = RokBotPalette
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .height(46.dp)
            .clickable(onClick = onClick)
            .padding(horizontal = 16.dp),
        verticalAlignment = Alignment.CenterVertically
    ) {
        Icon(
            imageVector = icon,
            contentDescription = null,
            tint = colors.textSecondary,
            modifier = Modifier.size(20.dp)
        )
        Spacer(Modifier.width(13.dp))
        Text(
            text = label,
            color = colors.textPrimary,
            fontSize = 15.5.sp,
            fontWeight = FontWeight.Normal,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis
        )
    }
}

@Composable
private fun OfflineReconnectBanner(
    isReconnecting: Boolean,
    onRetry: () -> Unit
) {
    val colors = RokBotPalette
    val bgColor = if (colors.isDark) Color(0xFF262017) else Color(0xFFFFFBF2)
    val borderColor = if (colors.isDark) Color(0xFF5A4522) else Color(0xFFEBD2A0)
    Surface(
        shape = SquircleShape(14.dp),
        color = bgColor,
        border = BorderStroke(1.dp, borderColor),
        shadowElevation = 0.dp,
        tonalElevation = 0.dp,
        modifier = Modifier
            .fillMaxWidth()
            .padding(bottom = 8.dp)
            .zIndex(6f)
            .rokBotSoftShadow(shapeRadiusDp = 14.dp, offsetY = 2.dp, blurRadius = 10.dp, alpha = 0.10f)
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 12.dp, vertical = 9.dp),
            verticalAlignment = Alignment.CenterVertically
        ) {
            if (isReconnecting) {
                CircularProgressIndicator(
                    modifier = Modifier.size(15.dp),
                    strokeWidth = 2.dp,
                    color = colors.warning
                )
            } else {
                Icon(
                    imageVector = Icons.Rounded.CloudOff,
                    contentDescription = null,
                    tint = colors.warning,
                    modifier = Modifier.size(17.dp)
                )
            }
            Spacer(Modifier.width(8.dp))
            Text(
                text = if (isReconnecting) tr("正在重新连接服务器…", "Reconnecting to server…")
                else tr("无法连接到服务器", "Unable to connect to server"),
                color = colors.textPrimary,
                fontSize = 12.5.sp,
                fontWeight = FontWeight.Medium,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f)
            )
            Spacer(Modifier.width(8.dp))
            Surface(
                onClick = onRetry,
                shape = RoundedCornerShape(RokBotRadius.pill),
                color = colors.warning,
                modifier = Modifier.heightIn(min = 30.dp)
            ) {
                Box(
                    modifier = Modifier.padding(horizontal = 12.dp, vertical = 5.dp),
                    contentAlignment = Alignment.Center
                ) {
                    Text(
                        text = tr("重试", "Retry"),
                        color = Color.White,
                        fontSize = 12.sp,
                        fontWeight = FontWeight.SemiBold
                    )
                }
            }
        }
    }
}

@Composable
private fun MicPermissionDeniedBanner(
    onOpenSettings: () -> Unit,
    onDismiss: () -> Unit
) {
    val colors = RokBotPalette
    val bgColor = if (colors.isDark) Color(0xFF2B1B1C) else Color(0xFFFFF5F5)
    val borderColor = if (colors.isDark) Color(0xFF633235) else Color(0xFFF3C5C5)
    Surface(
        shape = SquircleShape(14.dp),
        color = bgColor,
        border = BorderStroke(1.dp, borderColor),
        shadowElevation = 0.dp,
        tonalElevation = 0.dp,
        modifier = Modifier
            .fillMaxWidth()
            .padding(bottom = 8.dp)
            .zIndex(6f)
            .rokBotSoftShadow(shapeRadiusDp = 14.dp, offsetY = 2.dp, blurRadius = 10.dp, alpha = 0.10f)
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 10.dp, vertical = 7.dp),
            verticalAlignment = Alignment.CenterVertically
        ) {
            Icon(
                imageVector = Icons.Rounded.MicOff,
                contentDescription = null,
                tint = colors.danger,
                modifier = Modifier.size(17.dp)
            )
            Spacer(Modifier.width(8.dp))
            Text(
                text = tr("需要麦克风权限才能语音输入", "Microphone permission required for dictation"),
                color = colors.textPrimary,
                fontSize = 12.sp,
                fontWeight = FontWeight.Medium,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f)
            )
            Spacer(Modifier.width(6.dp))
            Surface(
                onClick = onOpenSettings,
                shape = RoundedCornerShape(RokBotRadius.pill),
                color = colors.danger
            ) {
                Text(
                    text = tr("打开设置", "Open Settings"),
                    color = Color.White,
                    fontSize = 11.5.sp,
                    fontWeight = FontWeight.SemiBold,
                    modifier = Modifier.padding(horizontal = 10.dp, vertical = 4.dp)
                )
            }
            Spacer(Modifier.width(4.dp))
            IconButton(onClick = onDismiss, modifier = Modifier.size(24.dp)) {
                Icon(Icons.Rounded.Close, contentDescription = null, tint = colors.danger, modifier = Modifier.size(15.dp))
            }
        }
    }
}

@Composable
private fun FailedSendsBanner(
    summary: FailedSendsSummary,
    onJump: () -> Unit,
    onRetryAll: () -> Unit,
    onDiscardAll: () -> Unit
) {
    val colors = RokBotPalette
    val bgColor = if (colors.isDark) Color(0xFF2B1B1C) else Color(0xFFFFF5F5)
    val borderColor = if (colors.isDark) Color(0xFF633235) else Color(0xFFF3C5C5)
    Surface(
        shape = SquircleShape(14.dp),
        color = bgColor,
        border = BorderStroke(1.dp, borderColor),
        shadowElevation = 0.dp,
        tonalElevation = 0.dp,
        modifier = Modifier
            .fillMaxWidth()
            .padding(bottom = 8.dp)
            .zIndex(6f)
            .rokBotSoftShadow(shapeRadiusDp = 14.dp, offsetY = 2.dp, blurRadius = 10.dp, alpha = 0.10f)
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .clickable(onClick = onJump)
                .padding(horizontal = 10.dp, vertical = 8.dp),
            verticalAlignment = Alignment.CenterVertically
        ) {
            Icon(
                imageVector = Icons.Rounded.ErrorOutline,
                contentDescription = null,
                tint = colors.danger,
                modifier = Modifier.size(18.dp)
            )
            Spacer(Modifier.width(8.dp))
            Column(modifier = Modifier.weight(1f)) {
                Text(
                    text = if (summary.count == 1) {
                        tr("1 条消息发送失败", "1 message failed to send")
                    } else {
                        tr("${summary.count} 条消息发送失败", "${summary.count} messages failed to send")
                    },
                    color = colors.danger,
                    fontSize = 12.5.sp,
                    fontWeight = FontWeight.SemiBold,
                    maxLines = 1
                )
                if (!summary.firstError.isNullOrBlank()) {
                    Text(
                        text = summary.firstError,
                        color = colors.textSecondary,
                        fontSize = 11.sp,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis
                    )
                }
            }
            Spacer(Modifier.width(6.dp))
            Surface(
                onClick = onRetryAll,
                shape = RoundedCornerShape(RokBotRadius.pill),
                color = colors.danger
            ) {
                Text(
                    text = tr("全部重试", "Retry All"),
                    color = Color.White,
                    fontSize = 11.5.sp,
                    fontWeight = FontWeight.SemiBold,
                    modifier = Modifier.padding(horizontal = 10.dp, vertical = 5.dp)
                )
            }
            Spacer(Modifier.width(4.dp))
            IconButton(
                onClick = onDiscardAll,
                modifier = Modifier.size(26.dp)
            ) {
                Icon(
                    imageVector = Icons.Rounded.Close,
                    contentDescription = tr("放弃", "Discard"),
                    tint = colors.danger,
                    modifier = Modifier.size(16.dp)
                )
            }
        }
    }
}

@Composable
private fun StagedAttachmentCard(
    att: ComposerAttachmentItem,
    onRemove: () -> Unit,
    onRetry: () -> Unit,
    onMarkup: (() -> Unit)? = null,
    onPreview: () -> Unit
) {
    val colors = RokBotPalette
    val context = LocalContext.current
    val hasError = !att.error.isNullOrBlank()

    if (att.isImageOrVideo) {
        val videoThumb by produceState<ImageBitmap?>(initialValue = null, key1 = att.localUri, key2 = att.isVideo) {
            value = if (att.isVideo && att.localUri.isNotBlank()) {
                extractLocalVideoThumbnail(context, att.localUri)
            } else {
                null
            }
        }
        val videoDurationMs by produceState<Long?>(initialValue = att.durationMs, key1 = att.localUri, key2 = att.isVideo, key3 = att.durationMs) {
            value = att.durationMs ?: if (att.isVideo && att.localUri.isNotBlank()) {
                extractLocalVideoDurationMs(context, att.localUri)
            } else {
                null
            }
        }
        Box(
            modifier = Modifier
                .size(74.dp)
                .clip(SquircleShape(13.dp))
                .background(colors.bgSurface2)
                .clickable { if (hasError) onRetry() else onPreview() }
        ) {
            if (att.isVideo) {
                val thumb = videoThumb
                if (thumb != null) {
                    Image(
                        bitmap = thumb,
                        contentDescription = att.name,
                        contentScale = ContentScale.Crop,
                        modifier = Modifier.fillMaxSize()
                    )
                } else {
                    Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                        Icon(
                            imageVector = Icons.Rounded.Videocam,
                            contentDescription = att.name,
                            tint = colors.textMuted,
                            modifier = Modifier.size(26.dp)
                        )
                    }
                }
                if (!hasError && att.committedPath != null) {
                    Box(
                        modifier = Modifier
                            .align(Alignment.Center)
                            .size(26.dp)
                            .clip(CircleShape)
                            .background(Color.Black.copy(alpha = 0.56f)),
                        contentAlignment = Alignment.Center
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.PlayArrow,
                            contentDescription = null,
                            tint = Color.White,
                            modifier = Modifier.size(16.dp)
                        )
                    }
                }
                val dur = videoDurationMs
                if (dur != null && dur > 0L) {
                    StagedVideoDurationPill(
                        durationMs = dur,
                        modifier = Modifier
                            .align(Alignment.BottomStart)
                            .padding(5.dp)
                    )
                }
            } else {
                AsyncImage(
                    model = att.localUri,
                    contentDescription = att.name,
                    contentScale = ContentScale.Crop,
                    modifier = Modifier.fillMaxSize()
                )
            }
            if (hasError) {
                Box(
                    modifier = Modifier
                        .fillMaxSize()
                        .background(colors.danger.copy(alpha = 0.72f)),
                    contentAlignment = Alignment.Center
                ) {
                    Column(horizontalAlignment = Alignment.CenterHorizontally) {
                        Icon(Icons.Rounded.Refresh, contentDescription = null, tint = Color.White, modifier = Modifier.size(20.dp))
                        Text(tr("重试", "Retry"), color = Color.White, fontSize = 10.5.sp, fontWeight = FontWeight.SemiBold)
                    }
                }
            } else if (att.committedPath == null) {
                Box(
                    modifier = Modifier
                        .fillMaxSize()
                        .background(Color.Black.copy(alpha = 0.42f)),
                    contentAlignment = Alignment.Center
                ) {
                    CircularProgressIndicator(
                        progress = { att.progress.coerceIn(0.05f, 1f) },
                        modifier = Modifier.size(26.dp),
                        strokeWidth = 2.5.dp,
                        color = Color.White
                    )
                }
            }
            RemoveAttachmentBadge(onClick = onRemove, modifier = Modifier.align(Alignment.TopEnd))
            if (onMarkup != null && !hasError) {
                Surface(
                    onClick = onMarkup,
                    shape = CircleShape,
                    color = Color.Black.copy(alpha = 0.56f),
                    modifier = Modifier
                        .align(Alignment.BottomEnd)
                        .padding(5.dp)
                        .size(24.dp)
                ) {
                    Box(contentAlignment = Alignment.Center) {
                        Icon(
                            imageVector = Icons.Rounded.Edit,
                            contentDescription = tr("涂鸦裁剪", "Markup"),
                            tint = Color.White,
                            modifier = Modifier.size(13.dp)
                        )
                    }
                }
            }
        }
    } else {
        // Non-media file card (`74.dp` height, concentric `13.dp` squircle, `FileKindIcon`, tap to preview)
        Box(
            modifier = Modifier
                .widthIn(min = 152.dp, max = 208.dp)
                .height(74.dp)
        ) {
            Surface(
                onClick = { if (hasError) onRetry() else onPreview() },
                shape = SquircleShape(13.dp),
                color = if (hasError) colors.danger.copy(alpha = 0.12f) else colors.bgCard,
                border = BorderStroke(RokBotSize.border, if (hasError) colors.danger else colors.border),
                modifier = Modifier.fillMaxSize()
            ) {
                Row(
                    modifier = Modifier
                        .fillMaxSize()
                        .padding(start = 10.dp, end = 22.dp, top = 8.dp, bottom = 8.dp),
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    Box(
                        modifier = Modifier
                            .size(40.dp)
                            .clip(RoundedCornerShape(10.dp))
                            .background(if (hasError) colors.danger.copy(alpha = 0.16f) else colors.bgSurface2),
                        contentAlignment = Alignment.Center
                    ) {
                        when {
                            hasError -> Icon(Icons.Rounded.Refresh, contentDescription = null, tint = colors.danger, modifier = Modifier.size(18.dp))
                            att.committedPath == null -> CircularProgressIndicator(
                                progress = { att.progress.coerceIn(0.05f, 1f) },
                                modifier = Modifier.size(20.dp),
                                strokeWidth = 2.dp,
                                color = colors.blueAccent
                            )
                            else -> FileKindIcon(
                                fileName = att.name,
                                mimeType = att.mimeType,
                                size = 34.dp
                            )
                        }
                    }
                    Spacer(Modifier.width(9.dp))
                    Column(modifier = Modifier.weight(1f)) {
                        Text(
                            text = att.name,
                            color = colors.textPrimary,
                            fontSize = 12.sp,
                            lineHeight = 15.sp,
                            fontWeight = FontWeight.Medium,
                            maxLines = 2,
                            overflow = TextOverflow.Ellipsis
                        )
                        Spacer(Modifier.height(2.dp))
                        Text(
                            text = when {
                                hasError -> tr("上传失败 · 点按重试", "Failed · Tap retry")
                                att.size > 0L -> formatFileSizeShort(att.size)
                                att.committedPath == null -> tr("上传中…", "Uploading…")
                                else -> tr("已就绪", "Ready")
                            },
                            color = if (hasError) colors.danger else colors.textMuted,
                            fontSize = 10.5.sp,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis
                        )
                    }
                }
            }
            RemoveAttachmentBadge(onClick = onRemove, modifier = Modifier.align(Alignment.TopEnd))
        }
    }
}

@Composable
private fun StagedVideoDurationPill(
    durationMs: Long,
    modifier: Modifier = Modifier
) {
    Surface(
        shape = RoundedCornerShape(8.dp),
        color = Color.Black.copy(alpha = 0.65f),
        modifier = modifier
    ) {
        Text(
            text = formatDurationSeconds(durationMs),
            color = Color.White,
            fontSize = 10.5.sp,
            fontWeight = FontWeight.Medium,
            style = TextStyle(fontFeatureSettings = "tnum"),
            modifier = Modifier.padding(horizontal = 6.dp, vertical = 2.dp)
        )
    }
}

@Composable
private fun ComposerEditorSheet(
    agent: AgentSummary,
    textValue: TextFieldValue,
    onTextChange: (TextFieldValue) -> Unit,
    visualTransformation: VisualTransformation,
    canSend: Boolean,
    primaryAccent: Color,
    primaryAccentInk: Color,
    cursorColor: Color,
    onDismiss: () -> Unit,
    onSend: () -> Unit
) {
    val colors = RokBotPalette
    val haptics = rememberRokBotHaptics()
    val focusReq = remember { FocusRequester() }
    LaunchedEffect(Unit) {
        delay(80L)
        runCatching { focusReq.requestFocus() }
    }
    Dialog(
        onDismissRequest = onDismiss,
        properties = DialogProperties(usePlatformDefaultWidth = false, decorFitsSystemWindows = false)
    ) {
        Surface(
            color = colors.bgPaper,
            modifier = Modifier
                .fillMaxSize()
                .statusBarsPadding()
                .navigationBarsPadding()
                .imePadding()
        ) {
            Column(modifier = Modifier.fillMaxSize()) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 14.dp, vertical = 10.dp),
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    Text(
                        text = tr("编辑消息 · ${agent.name}", "Compose · ${agent.name}"),
                        color = colors.textPrimary,
                        fontSize = 16.sp,
                        fontWeight = FontWeight.SemiBold,
                        modifier = Modifier.weight(1f)
                    )
                    IconButton(onClick = {
                        haptics.tick()
                        onDismiss()
                    }) {
                        Icon(
                            imageVector = Icons.Rounded.CloseFullscreen,
                            contentDescription = tr("收起", "Collapse"),
                            tint = colors.textSecondary
                        )
                    }
                }
                HorizontalDivider(thickness = RokBotSize.divider, color = colors.borderSubtle)
                Box(
                    modifier = Modifier
                        .weight(1f)
                        .fillMaxWidth()
                        .padding(16.dp)
                ) {
                    @Suppress("DEPRECATION")
                    val style = TextStyle(
                        color = colors.textPrimary,
                        fontSize = 16.sp,
                        lineHeight = 24.sp,
                        platformStyle = PlatformTextStyle(includeFontPadding = false)
                    )
                    BasicTextField(
                        value = textValue,
                        onValueChange = onTextChange,
                        textStyle = style,
                        visualTransformation = visualTransformation,
                        cursorBrush = SolidColor(cursorColor),
                        decorationBox = { inner ->
                            Box(modifier = Modifier.fillMaxSize()) {
                                if (textValue.text.isEmpty()) {
                                    Text(
                                        text = formatComposerPlaceholder(
                                            agentName = agent.name,
                                            isGroupChat = agent.isGroup,
                                            isZh = LocalIsChinese.current
                                        ),
                                        style = style.copy(color = colors.textMuted)
                                    )
                                }
                                inner()
                            }
                        },
                        modifier = Modifier
                            .fillMaxSize()
                            .focusRequester(focusReq)
                    )
                }
                HorizontalDivider(thickness = RokBotSize.divider, color = colors.borderSubtle)
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 16.dp, vertical = 10.dp),
                    horizontalArrangement = Arrangement.End,
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    Button(
                        onClick = {
                            haptics.tick()
                            onSend()
                        },
                        enabled = canSend,
                        shape = RoundedCornerShape(RokBotRadius.pill),
                        colors = ButtonDefaults.buttonColors(
                            containerColor = primaryAccent,
                            contentColor = primaryAccentInk
                        )
                    ) {
                        Icon(Icons.Rounded.ArrowUpward, contentDescription = null, modifier = Modifier.size(18.dp))
                        Spacer(Modifier.width(6.dp))
                        Text(tr("发送", "Send"), fontWeight = FontWeight.SemiBold)
                    }
                }
            }
        }
    }
}
@Composable
private fun RemoveAttachmentBadge(onClick: () -> Unit, modifier: Modifier = Modifier) {
    Surface(
        onClick = onClick,
        shape = CircleShape,
        color = Color.Black.copy(alpha = 0.65f),
        modifier = modifier
            .padding(3.dp)
            .size(20.dp)
    ) {
        Box(contentAlignment = Alignment.Center) {
            Icon(Icons.Rounded.Close, contentDescription = "Remove", tint = Color.White, modifier = Modifier.size(13.dp))
        }
    }
}

@Composable
private fun DictationPillBar(
    isRecording: Boolean,
    isTranscribing: Boolean,
    isLocked: Boolean,
    isPaused: Boolean,
    elapsedSec: Int,
    rmsLevel: Float,
    rmsHistory: List<Float>,
    cancelMix: Float,
    lockMix: Float,
    isHoldMode: Boolean,
    primaryAccent: Color,
    primaryAccentInk: Color,
    onTogglePause: () -> Unit,
    onCancel: () -> Unit,
    onStopInsert: () -> Unit,
    onStopSend: () -> Unit
) {
    val colors = RokBotPalette
    val pulseTransition = rememberInfiniteTransition(label = "dictation_dot_pulse")
    val pulseAlpha by pulseTransition.animateFloat(
        initialValue = 1f,
        targetValue = 0.32f,
        animationSpec = infiniteRepeatable(tween(620), RepeatMode.Reverse),
        label = "dot_alpha"
    )
    val cancelTint by animateColorAsState(
        targetValue = if (cancelMix > 0.25f) colors.danger else colors.bgSurface2,
        label = "dictation_cancel_bg"
    )
    val surfaceBg = if (cancelMix > 0f) {
        lerp(colors.glassSurface, colors.danger.copy(alpha = 0.22f), cancelMix.coerceIn(0f, 1f))
    } else {
        colors.glassSurface
    }
    val pillBorderColor by animateColorAsState(
        targetValue = if (cancelMix > 0.35f) {
            colors.danger.copy(alpha = 0.65f)
        } else {
            colors.glassStroke
        },
        label = "dictation_border"
    )

    Surface(
        shape = RoundedCornerShape(23.dp),
        color = surfaceBg,
        border = BorderStroke(1.dp, pillBorderColor),
        shadowElevation = 0.dp,
        tonalElevation = 0.dp,
        modifier = Modifier
            .fillMaxWidth()
            .rokBotSoftShadow(shapeRadiusDp = 23.dp)
    ) {
        Row(
            modifier = Modifier
                .defaultMinSize(minHeight = 46.dp)
                .padding(horizontal = 8.dp, vertical = 5.dp),
            verticalAlignment = Alignment.CenterVertically
        ) {
            // Left Delete / Cancel button
            val cancelInteraction = remember { MutableInteractionSource() }
            Surface(
                onClick = onCancel,
                interactionSource = cancelInteraction,
                shape = CircleShape,
                color = cancelTint,
                modifier = Modifier
                    .size(36.dp)
                    .rokBotPressScale(pressedScale = 0.92f, interactionSource = cancelInteraction)
            ) {
                Box(contentAlignment = Alignment.Center) {
                    Icon(
                        imageVector = if (isLocked) Icons.Rounded.DeleteOutline else Icons.Rounded.Close,
                        contentDescription = tr("取消录音", "Cancel dictation"),
                        tint = if (cancelMix > 0.25f) Color.White else colors.textPrimary,
                        modifier = Modifier.size(19.dp)
                    )
                }
            }

            Spacer(Modifier.width(10.dp))

            // Center pulsing red dot + M:SS timer + rolling waveform
            Row(
                modifier = Modifier.weight(1f),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp)
            ) {
                if (isTranscribing) {
                    CircularProgressIndicator(
                        modifier = Modifier.size(16.dp),
                        strokeWidth = 2.dp,
                        color = primaryAccent
                    )
                    Text(
                        text = tr("正在识别语音…", "Transcribing…"),
                        color = colors.textSecondary,
                        fontSize = 14.sp,
                        fontWeight = FontWeight.Medium
                    )
                } else {
                    Box(
                        modifier = Modifier
                            .size(6.dp)
                            .clip(CircleShape)
                            .background(
                                if (isPaused) colors.textMuted else colors.danger.copy(alpha = pulseAlpha)
                            )
                    )
                    Text(
                        text = "%d:%02d".format(elapsedSec / 60, elapsedSec % 60),
                        color = colors.textSecondary,
                        fontSize = 13.sp,
                        fontWeight = FontWeight.Medium,
                        style = TextStyle(fontFeatureSettings = "tnum")
                    )
                    DictationWaveformBars(
                        level = if (isPaused) 0f else rmsLevel,
                        history = rmsHistory,
                        accent = when {
                            cancelMix > 0.45f -> colors.danger
                            isPaused -> colors.textMuted
                            else -> colors.textPrimary.copy(alpha = 0.72f)
                        }
                    )
                    if (isHoldMode && !isLocked) {
                        val hintText = when {
                            cancelMix > 0.65f -> tr("松开取消", "Release to cancel")
                            lockMix > 0.3f -> tr("↑ 上滑锁定", "↑ Lock hands-free")
                            else -> tr("← 取消 · ↑ 锁定", "← Cancel · ↑ Lock")
                        }
                        val hintColor = when {
                            cancelMix > 0.65f -> colors.danger
                            lockMix > 0.3f -> primaryAccent
                            else -> colors.textMuted
                        }
                        Text(
                            text = hintText,
                            color = hintColor,
                            fontSize = 11.5.sp,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis
                        )
                    }
                }
            }

            if (isRecording && !isTranscribing) {
                if (isLocked || !isHoldMode) {
                    Spacer(Modifier.width(6.dp))
                    // Pause / Resume toggle
                    val pauseInteraction = remember { MutableInteractionSource() }
                    Surface(
                        onClick = onTogglePause,
                        interactionSource = pauseInteraction,
                        shape = CircleShape,
                        color = colors.bgSurface2,
                        modifier = Modifier
                            .size(36.dp)
                            .rokBotPressScale(pressedScale = 0.92f, interactionSource = pauseInteraction)
                    ) {
                        Box(contentAlignment = Alignment.Center) {
                            Icon(
                                imageVector = if (isPaused) Icons.Rounded.Mic else Icons.Rounded.Pause,
                                contentDescription = if (isPaused) tr("继续", "Resume") else tr("暂停", "Pause"),
                                tint = if (isPaused) primaryAccent else colors.textPrimary,
                                modifier = Modifier.size(19.dp)
                            )
                        }
                    }
                }
                Spacer(Modifier.width(6.dp))
                // Stop & Insert into input
                val insertInteraction = remember { MutableInteractionSource() }
                Surface(
                    onClick = onStopInsert,
                    interactionSource = insertInteraction,
                    shape = CircleShape,
                    color = colors.bgSurface2,
                    modifier = Modifier
                        .size(36.dp)
                        .rokBotPressScale(pressedScale = 0.92f, interactionSource = insertInteraction)
                ) {
                    Box(contentAlignment = Alignment.Center) {
                        Icon(
                            imageVector = Icons.Rounded.Check,
                            contentDescription = tr("转为文字", "Insert text"),
                            tint = colors.textPrimary,
                            modifier = Modifier.size(19.dp)
                        )
                    }
                }
                Spacer(Modifier.width(6.dp))
                // Stop & Send immediately
                val stopSendInteraction = remember { MutableInteractionSource() }
                Surface(
                    onClick = onStopSend,
                    interactionSource = stopSendInteraction,
                    shape = CircleShape,
                    color = primaryAccent,
                    modifier = Modifier
                        .size(36.dp)
                        .rokBotPressScale(pressedScale = 0.92f, interactionSource = stopSendInteraction)
                ) {
                    Box(contentAlignment = Alignment.Center) {
                        Icon(
                            imageVector = Icons.Rounded.ArrowUpward,
                            contentDescription = tr("转写并发送", "Transcribe and send"),
                            tint = primaryAccentInk,
                            modifier = Modifier.size(19.dp)
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun DictationWaveformBars(
    level: Float,
    history: List<Float>,
    accent: Color
) {
    val barCount = 14
    Row(
        horizontalArrangement = Arrangement.spacedBy(2.dp),
        verticalAlignment = Alignment.CenterVertically,
        modifier = Modifier.height(20.dp)
    ) {
        for (idx in 0 until barCount) {
            val histIdx = history.size - barCount + idx
            val sample = if (histIdx >= 0 && histIdx < history.size) history[histIdx] else (level * 0.35f)
            val targetH = (3.5f + 15.5f * sample.coerceIn(0.05f, 1f)).coerceIn(3.5f, 19f)
            val animH by animateFloatAsState(targetValue = targetH, animationSpec = tween(70), label = "dict_bar_$idx")
            Box(
                modifier = Modifier
                    .width(2.dp)
                    .height(animH.dp)
                    .clip(RoundedCornerShape(1.5.dp))
                    .background(accent)
            )
        }
    }
}

/**
 * Focus-gated Suggestions Strip (`32.dp` bar, `26.dp` chip, `13.dp` radius, `12.sp`, `maxWidth = 200.dp`,
 * `140ms` skeleton grace delay, and zero fade-blink on local-match keystrokes).
 */
@Composable
private fun SuggestionsBarRow(
    chips: List<SuggestionChipItem>,
    isLocalMatchMode: Boolean,
    isLoading: Boolean,
    onTap: (SuggestionChipItem) -> Unit,
    onLongPress: (SuggestionChipItem) -> Unit,
    onDismiss: () -> Unit
) {
    val colors = RokBotPalette
    var showSkeletonsAfterGrace by remember(isLoading) { mutableStateOf(false) }
    var hadSkeletons by remember { mutableStateOf(false) }
    LaunchedEffect(isLoading) {
        if (isLoading) {
            delay(140L)
            showSkeletonsAfterGrace = true
            hadSkeletons = true
        } else {
            showSkeletonsAfterGrace = false
        }
    }
    LaunchedEffect(chips, isLoading) {
        if (!isLoading && chips.isNotEmpty() && hadSkeletons) {
            delay((chips.size * RokBotMotion.chipStaggerMs + RokBotMotion.chipFadeInMs).toLong())
            hadSkeletons = false
        }
    }

    Row(
        modifier = Modifier
            .fillMaxWidth()
            .height(32.dp),
        verticalAlignment = Alignment.CenterVertically
    ) {
        Row(
            modifier = Modifier
                .weight(1f)
                .holdBackSwipeWhileDragging()
                .horizontalScroll(rememberScrollState()),
            horizontalArrangement = Arrangement.spacedBy(6.dp),
            verticalAlignment = Alignment.CenterVertically
        ) {
            chips.forEachIndexed { idx, chip ->
                val shouldStaggerReveal = hadSkeletons &&
                    !isLocalMatchMode &&
                    chip.kind != SuggestionChipKind.LOCAL_MATCH &&
                    chip.kind != SuggestionChipKind.PHRASE
                val chipAlpha = if (!shouldStaggerReveal) {
                    1f
                } else {
                    var visible by remember(chip.text) { mutableStateOf(false) }
                    LaunchedEffect(chip.text) {
                        delay(idx * RokBotMotion.chipStaggerMs.toLong())
                        visible = true
                    }
                    val anim by animateFloatAsState(
                        targetValue = if (visible) 1f else 0f,
                        animationSpec = tween(RokBotMotion.chipFadeInMs),
                        label = "chip_fade"
                    )
                    anim
                }
                Surface(
                    shape = RoundedCornerShape(13.dp),
                    color = colors.bgCard,
                    border = BorderStroke(RokBotSize.border, colors.border),
                    modifier = Modifier
                        .alpha(chipAlpha)
                        .height(26.dp)
                        .widthIn(max = 200.dp)
                        .clip(RoundedCornerShape(13.dp))
                        .combinedClickable(
                            onClick = { onTap(chip) },
                            onLongClick = { onLongPress(chip) }
                        )
                ) {
                    Row(
                        modifier = Modifier.padding(horizontal = 10.dp),
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        val leadingIcon = when (chip.kind) {
                            SuggestionChipKind.PHRASE -> Icons.Rounded.Bolt
                            SuggestionChipKind.AI -> Icons.Rounded.AutoAwesome
                            SuggestionChipKind.FREQUENT -> Icons.Rounded.History
                            SuggestionChipKind.LOCAL_MATCH -> Icons.Rounded.SubdirectoryArrowRight
                        }
                        Icon(
                            imageVector = leadingIcon,
                            contentDescription = null,
                            tint = colors.textMuted,
                            modifier = Modifier.size(13.dp)
                        )
                        Spacer(Modifier.width(4.dp))
                        Text(
                            text = chip.text,
                            color = colors.textSecondary,
                            fontSize = 12.sp,
                            fontWeight = FontWeight.Medium,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis
                        )
                    }
                }
            }

            if (isLoading && showSkeletonsAfterGrace) {
                val shimmerWidths = remember { listOf(86.dp, 118.dp, 72.dp) }
                shimmerWidths.forEachIndexed { idx, w ->
                    var showShimmer by remember { mutableStateOf(false) }
                    LaunchedEffect(idx) {
                        delay(idx * 120L)
                        showShimmer = true
                    }
                    if (showShimmer) {
                        ShimmerBox(modifier = Modifier.width(w).height(26.dp))
                    }
                }
            }
        }

        Spacer(Modifier.width(4.dp))
        IconButton(onClick = onDismiss, modifier = Modifier.size(26.dp)) {
            Icon(
                Icons.Rounded.Close,
                contentDescription = tr("关闭建议", "Dismiss suggestions"),
                tint = colors.textSecondary,
                modifier = Modifier.size(16.dp)
            )
        }
    }
}

internal data class MentionPopupResolution(
    val showEveryone: Boolean,
    val agents: List<AgentSummary>,
    val showNoMatches: Boolean,
    val shouldDisplay: Boolean
)

/**
 * Resolves `@` popup items cleanly:
 * - Prepend `@everyone` ONLY when `isGroupChat && agents.size >= 2`
 * - Multi-word unmatched queries auto-hide (`shouldDisplay = false`)
 * - Single-word unmatched queries show `"No matches"` (`showNoMatches = true`)
 */
internal fun resolveMentionPopup(
    query: String,
    isGroupChat: Boolean,
    agents: List<AgentSummary>
): MentionPopupResolution {
    val cleanQuery = query.trim()
    val showEveryone = isGroupChat && agents.size >= 2 &&
        (cleanQuery.isEmpty() || "everyone".contains(cleanQuery, ignoreCase = true) || "所有人".contains(cleanQuery))
    val matchedAgents = agents.filter {
        cleanQuery.isEmpty() ||
            it.name.contains(cleanQuery, ignoreCase = true) ||
            it.id.contains(cleanQuery, ignoreCase = true)
    }.take(6)

    if (showEveryone || matchedAgents.isNotEmpty()) {
        return MentionPopupResolution(
            showEveryone = showEveryone,
            agents = matchedAgents,
            showNoMatches = false,
            shouldDisplay = true
        )
    }
    val isMultiWord = query.any { it.isWhitespace() }
    return if (isMultiWord) {
        MentionPopupResolution(
            showEveryone = false,
            agents = emptyList(),
            showNoMatches = false,
            shouldDisplay = false
        )
    } else {
        MentionPopupResolution(
            showEveryone = false,
            agents = emptyList(),
            showNoMatches = true,
            shouldDisplay = true
        )
    }
}

@Composable
private fun MentionSuggestionMenu(
    prefix: String,
    query: String,
    isGroupChat: Boolean,
    agents: List<AgentSummary>,
    allAgents: List<AgentSummary>,
    gatewayUrl: String?,
    groupMemberIds: Set<String>,
    skills: List<SkillItem> = emptyList(),
    onPick: (String) -> Unit
) {
    val colors = RokBotPalette
    val isZh = LocalIsChinese.current
    val mentionResolution = remember(prefix, query, isGroupChat, agents) {
        if (prefix == "@") resolveMentionPopup(query, isGroupChat, agents) else null
    }
    val commandCandidates = remember(prefix, query, isGroupChat, skills, isZh) {
        if (prefix != "@") {
            val builtIn = buildList {
                if (!isGroupChat) {
                    add(Triple("/call", if (isZh) "发起语音通话" else "Start voice call", false))
                }
                add(Triple("/compact", if (isZh) "压缩上下文" else "Compact context", false))
                add(Triple("/fresh", if (isZh) "开启新对话" else "Start fresh conversation", false))
                add(Triple("/computer", if (isZh) "打开电脑视图" else "Open computer viewer", false))
                add(Triple("/search", if (isZh) "搜索对话" else "Search conversation", false))
            }
            val skillCmds = skills.mapNotNull { sk ->
                val rawSlug = (sk.name.takeIf { it.isNotBlank() } ?: sk.id)
                    .trim()
                    .replace(Regex("\\s+"), "-")
                if (rawSlug.isEmpty()) return@mapNotNull null
                val cmd = "/$rawSlug"
                val desc = sk.description?.trim().orEmpty().ifBlank { sk.name }
                Triple(cmd, desc, true)
            }
            (builtIn + skillCmds)
                .distinctBy { it.first.lowercase(Locale.US) }
                .filter { (cmd, desc, _) ->
                    query.isBlank() ||
                        cmd.contains(query, ignoreCase = true) ||
                        desc.contains(query, ignoreCase = true)
                }
                .take(8)
        } else emptyList()
    }
    if (prefix == "@" && mentionResolution?.shouldDisplay != true) return
    if (prefix != "@" && commandCandidates.isEmpty()) return

    Surface(
        shape = RoundedCornerShape(22.dp),
        color = colors.glassSurface,
        border = BorderStroke(1.dp, colors.glassStroke),
        shadowElevation = 0.dp,
        tonalElevation = 0.dp,
        modifier = Modifier
            .fillMaxWidth()
            .padding(bottom = 6.dp)
            .rokBotSoftShadow(shapeRadiusDp = 22.dp)
    ) {
        Column {
            if (prefix == "@" && mentionResolution != null) {
                val showEveryone = mentionResolution.showEveryone
                val agentCandidates = mentionResolution.agents
                if (mentionResolution.showNoMatches) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 16.dp, vertical = 12.dp),
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        Text(
                            text = tr("无匹配成员", "No matches"),
                            color = colors.textMuted,
                            fontSize = 14.sp,
                            fontWeight = FontWeight.Medium
                        )
                    }
                }
                if (showEveryone) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clickable { onPick("@everyone") }
                            .padding(horizontal = 14.dp, vertical = 10.dp),
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        Box(
                            modifier = Modifier
                                .size(24.dp)
                                .clip(CircleShape)
                                .background(colors.bgSurface2),
                            contentAlignment = Alignment.Center
                        ) {
                            Icon(
                                imageVector = Icons.Rounded.Groups,
                                contentDescription = null,
                                tint = colors.textSecondary,
                                modifier = Modifier.size(16.dp)
                            )
                        }
                        Spacer(Modifier.width(10.dp))
                        Text("everyone", color = colors.textPrimary, fontWeight = FontWeight.Medium, fontSize = 15.sp)
                    }
                    if (agentCandidates.isNotEmpty()) {
                        HorizontalDivider(
                            modifier = Modifier.padding(start = 48.dp),
                            thickness = RokBotSize.divider,
                            color = colors.borderSubtle
                        )
                    }
                }
                agentCandidates.forEachIndexed { idx, bot ->
                    val token = "@${bot.name.ifBlank { bot.id }}"
                    val isMember = bot.id in groupMemberIds
                    if (idx > 0) {
                        HorizontalDivider(
                            modifier = Modifier.padding(start = 48.dp),
                            thickness = RokBotSize.divider,
                            color = colors.borderSubtle
                        )
                    }
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clickable { onPick(token) }
                            .padding(horizontal = 14.dp, vertical = 10.dp),
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        AgentAvatar(
                            agent = bot,
                            allAgents = allAgents,
                            gatewayUrl = gatewayUrl,
                            size = 24.dp
                        )
                        Spacer(Modifier.width(10.dp))
                        Text(bot.name.ifBlank { bot.id }, color = colors.textPrimary, fontWeight = FontWeight.Medium, fontSize = 15.sp)
                        if (isMember) {
                            Spacer(Modifier.width(6.dp))
                            Surface(
                                shape = RoundedCornerShape(RokBotRadius.pill),
                                color = colors.blueAccent.copy(alpha = 0.14f)
                            ) {
                                Text(
                                    text = tr("群成员", "Member"),
                                    color = colors.blueAccent,
                                    fontSize = 10.sp,
                                    fontWeight = FontWeight.SemiBold,
                                    modifier = Modifier.padding(horizontal = 6.dp, vertical = 1.dp)
                                )
                            }
                        }
                        if (bot.title.isNotBlank()) {
                            Spacer(Modifier.width(8.dp))
                            Text(bot.title, color = colors.textMuted, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        }
                    }
                }
            } else {
                commandCandidates.forEachIndexed { idx, (token, desc, isSkill) ->
                    if (idx > 0) {
                        HorizontalDivider(
                            modifier = Modifier.padding(start = 14.dp),
                            thickness = RokBotSize.divider,
                            color = colors.borderSubtle
                        )
                    }
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clickable { onPick(token) }
                            .padding(horizontal = 14.dp, vertical = 10.dp),
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        Text(
                            text = token,
                            color = if (isSkill) Color(0xFFFF9800) else colors.textPrimary,
                            fontWeight = FontWeight.SemiBold,
                            fontSize = 14.sp
                        )
                        if (isSkill) {
                            Spacer(Modifier.width(6.dp))
                            Surface(
                                shape = RoundedCornerShape(RokBotRadius.pill),
                                color = Color(0xFFFF9800).copy(alpha = 0.14f)
                            ) {
                                Text(
                                    text = tr("技能", "Skill"),
                                    color = Color(0xFFFF9800),
                                    fontSize = 10.sp,
                                    fontWeight = FontWeight.SemiBold,
                                    modifier = Modifier.padding(horizontal = 6.dp, vertical = 1.dp)
                                )
                            }
                        }
                        if (desc.isNotBlank()) {
                            Spacer(Modifier.width(10.dp))
                            Text(desc, color = colors.textMuted, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        }
                    }
                }
            }
        }
    }
}

private fun iconForFileMime(mimeType: String?, name: String) = when {
    mimeType?.contains("pdf", ignoreCase = true) == true || name.endsWith(".pdf", true) -> Icons.Rounded.PictureAsPdf
    mimeType?.startsWith("audio/", ignoreCase = true) == true || name.endsWith(".mp3", true) || name.endsWith(".wav", true) -> Icons.Rounded.AudioFile
    mimeType?.contains("zip", ignoreCase = true) == true || name.endsWith(".zip", true) || name.endsWith(".tar", true) -> Icons.Rounded.FolderZip
    else -> Icons.Rounded.Description
}

private fun formatFileSizeShort(bytes: Long): String {
    if (bytes <= 0L) return ""
    val kb = bytes / 1024.0
    if (kb < 1024.0) return "%.0f KB".format(kb.coerceAtLeast(1.0))
    val mb = kb / 1024.0
    return "%.1f MB".format(mb)
}

@SuppressLint("MissingPermission")
private suspend fun recordDictationPcm16(
    sampleRate: Int,
    keepRecording: () -> Boolean,
    isPaused: () -> Boolean = { false },
    onLevel: (Float) -> Unit,
    onSnapshot: ((ByteArray) -> Unit)? = null,
    onSizeLimitReached: () -> Unit
): ByteArray {
    val minBuf = AudioRecord.getMinBufferSize(sampleRate, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT)
    if (minBuf <= 0) error("AudioRecord unsupported")
    val recorder = AudioRecord(
        MediaRecorder.AudioSource.VOICE_RECOGNITION,
        sampleRate,
        AudioFormat.CHANNEL_IN_MONO,
        AudioFormat.ENCODING_PCM_16BIT,
        maxOf(minBuf, sampleRate)
    )
    if (recorder.state != AudioRecord.STATE_INITIALIZED) {
        recorder.release()
        error("AudioRecord failed to initialize")
    }
    val out = ByteArrayOutputStream()
    val buf = ByteArray(2048)
    var lastSnapMs = System.currentTimeMillis()
    var lastSnapBytes = 0
    try {
        recorder.startRecording()
        while (currentCoroutineContext().isActive && keepRecording()) {
            val read = recorder.read(buf, 0, buf.size)
            if (isPaused()) {
                onLevel(0f)
                continue
            }
            if (read > 0) {
                if (out.size() + read > MAX_DICTATION_PCM_BYTES) {
                    val remaining = (MAX_DICTATION_PCM_BYTES - out.size()).coerceAtLeast(0)
                    if (remaining > 0) out.write(buf, 0, remaining)
                    onSizeLimitReached()
                    break
                }
                out.write(buf, 0, read)
                var peak = 0
                var i = 0
                while (i + 1 < read) {
                    val sample = ((buf[i + 1].toInt() shl 8) or (buf[i].toInt() and 0xFF)).toShort().toInt()
                    peak = maxOf(peak, abs(sample))
                    i += 2
                }
                onLevel((peak / 32768f).coerceIn(0f, 1f))
                if (onSnapshot != null) {
                    val now = System.currentTimeMillis()
                    if (out.size() - lastSnapBytes >= 16_000 && now - lastSnapMs >= 1200L) {
                        lastSnapBytes = out.size()
                        lastSnapMs = now
                        onSnapshot(out.toByteArray())
                    }
                }
            }
        }
    } finally {
        onLevel(0f)
        runCatching {
            recorder.stop()
            recorder.release()
        }
    }
    return out.toByteArray()
}

private fun wrapWavHeader(pcmData: ByteArray, sampleRate: Int): ByteArray {
    val totalDataLen = pcmData.size + 36
    val byteRate = sampleRate * 2
    val header = ByteBuffer.allocate(44).order(ByteOrder.LITTLE_ENDIAN).apply {
        put("RIFF".toByteArray())
        putInt(totalDataLen)
        put("WAVE".toByteArray())
        put("fmt ".toByteArray())
        putInt(16)
        putShort(1.toShort())
        putShort(1.toShort())
        putInt(sampleRate)
        putInt(byteRate)
        putShort(2.toShort())
        putShort(16.toShort())
        put("data".toByteArray())
        putInt(pcmData.size)
    }.array()
    return header + pcmData
}

/**
 * Extracts a crisp first-frame thumbnail for a queued local video `content://` or file path
 * so pre-send composer attachments never render as blank gray tiles.
 */
private suspend fun extractLocalVideoThumbnail(
    context: Context,
    rawUri: String
): ImageBitmap? = withContext(Dispatchers.IO) {
    runCatching {
        val retriever = MediaMetadataRetriever()
        try {
            if (rawUri.startsWith("content://", ignoreCase = true) || rawUri.startsWith("file://", ignoreCase = true)) {
                retriever.setDataSource(context, Uri.parse(rawUri))
            } else {
                retriever.setDataSource(rawUri)
            }
            val raw = retriever.getFrameAtTime(100_000L, MediaMetadataRetriever.OPTION_CLOSEST_SYNC)
                ?: retriever.getFrameAtTime(0L, MediaMetadataRetriever.OPTION_CLOSEST_SYNC)
                ?: retriever.frameAtTime
                ?: return@runCatching null
            val maxDim = maxOf(raw.width, raw.height)
            val scaled = if (maxDim > 256 && raw.width > 0 && raw.height > 0) {
                val ratio = 256f / maxDim.toFloat()
                val w = (raw.width * ratio).toInt().coerceAtLeast(1)
                val h = (raw.height * ratio).toInt().coerceAtLeast(1)
                Bitmap.createScaledBitmap(raw, w, h, true).also {
                    if (it !== raw) raw.recycle()
                }
            } else {
                raw
            }
            scaled.asImageBitmap()
        } finally {
            runCatching { retriever.release() }
        }
    }.getOrNull()
}

private suspend fun extractLocalVideoDurationMs(
    context: Context,
    rawUri: String
): Long? = withContext(Dispatchers.IO) {
    runCatching {
        val retriever = MediaMetadataRetriever()
        try {
            if (rawUri.startsWith("content://", ignoreCase = true) || rawUri.startsWith("file://", ignoreCase = true)) {
                retriever.setDataSource(context, Uri.parse(rawUri))
            } else {
                retriever.setDataSource(rawUri)
            }
            retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION)?.toLongOrNull()
        } finally {
            runCatching { retriever.release() }
        }
    }.getOrNull()
}

@Composable
private fun ComposerInlineQuotePill(
    quote: QuoteState,
    onClick: () -> Unit,
    onDismiss: () -> Unit
) {
    val colors = RokBotPalette
    val quoteText = remember(quote.authorName, quote.excerpt, colors.textSecondary, colors.textMuted) {
        buildAnnotatedString {
            val author = quote.authorName?.takeIf { it.isNotBlank() }
            if (author != null) {
                withStyle(SpanStyle(color = colors.textSecondary, fontWeight = FontWeight.Medium)) {
                    append("$author: ")
                }
            }
            withStyle(SpanStyle(color = colors.textMuted)) {
                append(quote.excerpt)
            }
        }
    }

    Box(
        modifier = Modifier
            .fillMaxWidth()
            .padding(start = 14.dp, end = 10.dp, top = 8.dp, bottom = 2.dp)
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .clip(RoundedCornerShape(8.dp))
                .clickable(onClick = onClick)
                .padding(vertical = 2.dp),
            verticalAlignment = Alignment.CenterVertically
        ) {
            Icon(
                imageVector = Icons.AutoMirrored.Rounded.Reply,
                contentDescription = null,
                tint = colors.textMuted,
                modifier = Modifier.size(12.dp)
            )
            Spacer(Modifier.width(5.dp))
            Text(
                text = quoteText,
                fontSize = 11.5.sp,
                lineHeight = 15.sp,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f)
            )
            Spacer(Modifier.width(4.dp))
            Box(
                modifier = Modifier
                    .size(20.dp)
                    .clip(CircleShape)
                    .clickable(onClick = onDismiss),
                contentAlignment = Alignment.Center
            ) {
                Icon(
                    imageVector = Icons.Rounded.Close,
                    contentDescription = tr("取消引用", "Clear quote"),
                    tint = colors.textMuted,
                    modifier = Modifier.size(13.dp)
                )
            }
        }
    }
}
