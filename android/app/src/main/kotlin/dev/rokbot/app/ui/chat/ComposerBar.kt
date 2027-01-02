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
import androidx.compose.animation.expandHorizontally
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.scaleIn
import androidx.compose.animation.scaleOut
import androidx.compose.animation.shrinkHorizontally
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
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.Reply
import androidx.compose.material.icons.automirrored.rounded.Undo
import androidx.compose.material.icons.outlined.*
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.BlendMode
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.CompositingStrategy
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.TransformOrigin
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.graphicsLayer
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
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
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
import dev.rokbot.app.data.model.InlineCompletionResponse
import dev.rokbot.app.data.model.SkillItem
import dev.rokbot.app.data.model.SuggestionSettings
import dev.rokbot.app.data.model.SuggestionsResponse
import dev.rokbot.app.data.model.TranscriptEntry
import dev.rokbot.app.data.remote.StreamConnectionState
import dev.rokbot.app.data.repo.ChatRepository
import dev.rokbot.app.data.repo.TranscriptNormalizer
import dev.rokbot.app.ui.components.AgentAvatar
import dev.rokbot.app.ui.components.LocalBotTint
import dev.rokbot.app.ui.components.ShimmerBox
import dev.rokbot.app.ui.components.SquircleShape
import dev.rokbot.app.ui.components.holdBackSwipeWhileDragging
import dev.rokbot.app.ui.components.rememberRokBotHaptics
import dev.rokbot.app.ui.components.rokBotPressScale
import dev.rokbot.app.ui.components.rokBotSoftShadow
import dev.rokbot.app.ui.theme.LocalIsChinese
import dev.rokbot.app.ui.theme.LocalReducedMotion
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

internal enum class ComposerRightAction {
    EDIT,
    SEND,
    STOP
}

internal data class ComposerTrailingControlsState(
    val showVoiceInput: Boolean,
    val showSecondaryStop: Boolean,
    val primaryAction: ComposerRightAction?
)

/**
 * Resolves composer trailing controls so the voice-input (microphone) button stays permanently
 * visible alongside Send / Stop / Edit actions without being hidden or swapped out.
 */
internal fun resolveComposerTrailingControls(
    isEditing: Boolean,
    hasContent: Boolean,
    isRunning: Boolean
): ComposerTrailingControlsState {
    val primaryAction = when {
        isEditing -> ComposerRightAction.EDIT
        hasContent -> ComposerRightAction.SEND
        isRunning -> ComposerRightAction.STOP
        else -> null
    }
    return ComposerTrailingControlsState(
        showVoiceInput = true,
        showSecondaryStop = !isEditing && isRunning && hasContent,
        primaryAction = primaryAction
    )
}

/**
 * Hysteresis decision for switching the composer between compact single-row mode
 * (`[+] [field] [buttons]`) and stacked two-row mode (`[full-width field]` above `[+] ... [buttons]`).
 *
 * - Enters stacked mode when the draft contains an explicit newline or wraps to >= 2 lines.
 * - Remains stacked while line 0 still exceeds `compactFieldWidthPx - unstackMarginPx` to prevent
 *   1-line <-> 2-line layout oscillation when widening the field lets wrapped text fit on one line.
 * - Exits stacked mode when the draft is empty or comfortably fits inside the compact field width.
 */
internal fun resolveComposerStackedMode(
    currentlyStacked: Boolean,
    text: String,
    lineCount: Int,
    firstLineWidthPx: Float,
    compactFieldWidthPx: Int,
    unstackMarginPx: Float
): Boolean {
    if (text.isEmpty()) return false
    if (text.contains('\n')) return true
    if (lineCount >= 2) return true
    if (!currentlyStacked) return false
    if (compactFieldWidthPx <= 0) return true
    val safeThreshold = (compactFieldWidthPx.toFloat() - unstackMarginPx.coerceAtLeast(0f)).coerceAtLeast(0f)
    return firstLineWidthPx > safeThreshold
}

private fun isAsciiWordChar(ch: Char): Boolean =
    (ch in 'a'..'z') || (ch in 'A'..'Z') || (ch in '0'..'9')

/**
 * Appends transcribed speech onto [baseText] without overwriting any existing draft.
 * Inserts a single space only when joining two adjacent ASCII word characters so
 * CJK drafts join naturally and existing trailing spaces/newlines are preserved verbatim.
 */
internal fun mergeDictationDraft(baseText: String, spoken: String): String {
    val cleanSpoken = spoken.trim()
    if (cleanSpoken.isEmpty()) return baseText
    if (baseText.isEmpty()) return cleanSpoken
    val lastChar = baseText.last()
    val firstChar = cleanSpoken.first()
    val needsSpace = !lastChar.isWhitespace() &&
        !firstChar.isWhitespace() &&
        isAsciiWordChar(lastChar) &&
        isAsciiWordChar(firstChar)
    return if (needsSpace) "$baseText $cleanSpoken" else "$baseText$cleanSpoken"
}

internal data class InlineDictationMergeState(
    val effectiveBase: String,
    val lastAppliedText: String? = null,
    val lastInsertedSegment: String = "",
    val lastFullSpoken: String = "",
    val consumedSpokenPrefix: String = ""
)

internal data class InlineDictationMergeResult(
    val updatedText: String,
    val nextState: InlineDictationMergeState,
    val changed: Boolean
)

/**
 * Applies a cumulative streaming or final transcription [newSpoken] directly to the live
 * composer text [currentText] without covering the composer or overwriting existing draft content.
 */
internal fun applyInlineDictationTranscript(
    currentText: String,
    state: InlineDictationMergeState,
    newSpoken: String
): InlineDictationMergeResult {
    val cleanSpoken = newSpoken.trim()
    if (cleanSpoken.isEmpty()) {
        return InlineDictationMergeResult(currentText, state, changed = false)
    }

    // 1. First transcript update in this recording session: append onto the live draft text.
    if (state.lastAppliedText == null) {
        val merged = mergeDictationDraft(currentText, cleanSpoken)
        return InlineDictationMergeResult(
            updatedText = merged,
            nextState = InlineDictationMergeState(
                effectiveBase = currentText,
                lastAppliedText = merged,
                lastInsertedSegment = cleanSpoken,
                lastFullSpoken = cleanSpoken,
                consumedSpokenPrefix = ""
            ),
            changed = merged != currentText
        )
    }

    val activeSpoken = if (state.consumedSpokenPrefix.isNotEmpty()) {
        when {
            cleanSpoken.startsWith(state.consumedSpokenPrefix) ->
                cleanSpoken.removePrefix(state.consumedSpokenPrefix).trim()
            state.effectiveBase.contains(cleanSpoken) -> ""
            else -> cleanSpoken
        }
    } else {
        cleanSpoken
    }

    // 2. Normal streaming progression (no manual edits since previous applied update).
    if (currentText == state.lastAppliedText) {
        if (activeSpoken.isEmpty()) {
            return InlineDictationMergeResult(
                updatedText = currentText,
                nextState = state.copy(lastFullSpoken = cleanSpoken),
                changed = false
            )
        }
        val merged = mergeDictationDraft(state.effectiveBase, activeSpoken)
        return InlineDictationMergeResult(
            updatedText = merged,
            nextState = state.copy(
                lastAppliedText = merged,
                lastInsertedSegment = activeSpoken,
                lastFullSpoken = cleanSpoken
            ),
            changed = merged != currentText
        )
    }

    // 3. User cleared the draft mid-dictation: re-anchor cleanly on empty draft.
    if (currentText.isEmpty()) {
        val segment = if (
            state.lastFullSpoken.isNotEmpty() &&
            cleanSpoken.startsWith(state.lastFullSpoken)
        ) {
            cleanSpoken.removePrefix(state.lastFullSpoken).trim()
        } else {
            cleanSpoken
        }
        if (segment.isEmpty()) {
            return InlineDictationMergeResult(
                updatedText = "",
                nextState = InlineDictationMergeState(
                    effectiveBase = "",
                    lastAppliedText = "",
                    lastInsertedSegment = "",
                    lastFullSpoken = cleanSpoken,
                    consumedSpokenPrefix = cleanSpoken
                ),
                changed = false
            )
        }
        val prefix = if (segment != cleanSpoken) state.lastFullSpoken else ""
        return InlineDictationMergeResult(
            updatedText = segment,
            nextState = InlineDictationMergeState(
                effectiveBase = "",
                lastAppliedText = segment,
                lastInsertedSegment = segment,
                lastFullSpoken = cleanSpoken,
                consumedSpokenPrefix = prefix
            ),
            changed = true
        )
    }

    // 4. User edited the prefix before the dictated tail while leaving the dictated tail intact.
    if (state.lastInsertedSegment.isNotEmpty() && currentText.endsWith(state.lastInsertedSegment)) {
        val rawBase = currentText.removeSuffix(state.lastInsertedSegment)
        val normalizedBase = if (
            rawBase.endsWith(" ") &&
            state.lastAppliedText == "${state.effectiveBase} ${state.lastInsertedSegment}"
        ) {
            rawBase.dropLast(1)
        } else {
            rawBase
        }
        val segment = activeSpoken.ifEmpty { cleanSpoken }
        val merged = mergeDictationDraft(normalizedBase, segment)
        return InlineDictationMergeResult(
            updatedText = merged,
            nextState = state.copy(
                effectiveBase = normalizedBase,
                lastAppliedText = merged,
                lastInsertedSegment = segment,
                lastFullSpoken = cleanSpoken
            ),
            changed = merged != currentText
        )
    }

    // 5. User typed extra characters after the last partial transcript: append only the new spoken delta.
    if (state.lastFullSpoken.isNotEmpty() && cleanSpoken.startsWith(state.lastFullSpoken)) {
        val delta = cleanSpoken.removePrefix(state.lastFullSpoken).trim()
        if (delta.isEmpty()) {
            return InlineDictationMergeResult(currentText, state, changed = false)
        }
        val merged = mergeDictationDraft(currentText, delta)
        return InlineDictationMergeResult(
            updatedText = merged,
            nextState = InlineDictationMergeState(
                effectiveBase = currentText,
                lastAppliedText = merged,
                lastInsertedSegment = delta,
                lastFullSpoken = cleanSpoken,
                consumedSpokenPrefix = state.lastFullSpoken
            ),
            changed = merged != currentText
        )
    }

    // 6. General manual edit fallback: if previous dictated segment still appears, update it in place;
    // otherwise append without overwriting the user's draft.
    if (state.lastInsertedSegment.isNotEmpty()) {
        val idx = currentText.lastIndexOf(state.lastInsertedSegment)
        if (idx >= 0) {
            val segment = activeSpoken.ifEmpty { cleanSpoken }
            val updated = currentText.substring(0, idx) + segment + currentText.substring(idx + state.lastInsertedSegment.length)
            return InlineDictationMergeResult(
                updatedText = updated,
                nextState = state.copy(
                    lastAppliedText = updated,
                    lastInsertedSegment = segment,
                    lastFullSpoken = cleanSpoken
                ),
                changed = updated != currentText
            )
        }
    }

    val segment = activeSpoken.ifEmpty { cleanSpoken }
    val merged = mergeDictationDraft(currentText, segment)
    return InlineDictationMergeResult(
        updatedText = merged,
        nextState = InlineDictationMergeState(
            effectiveBase = currentText,
            lastAppliedText = merged,
            lastInsertedSegment = segment,
            lastFullSpoken = cleanSpoken,
            consumedSpokenPrefix = state.consumedSpokenPrefix
        ),
        changed = merged != currentText
    )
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

/**
 * Guards real-time AI typing suggestions eligibility:
 *  - Master & AI switches enabled, not editing/dictating
 *  - >= 2 Unicode code points (trimmed), NOT inside IME composition (`composition == null`)
 *  - Collapsed caret, not inside an active `@` / `/` / `:` trigger menu, not `/command` or unclosed code span
 */
fun isTypingSuggestionsAllowed(
    value: TextFieldValue,
    enabled: Boolean,
    aiEnabled: Boolean,
    isEditing: Boolean = false,
    isDictating: Boolean = false,
    recentSentTexts: Set<String> = emptySet()
): Boolean {
    if (!enabled || !aiEnabled || isEditing || isDictating) return false
    if (value.composition != null) return false
    if (!value.selection.collapsed) return false
    val raw = value.text
    val trimmed = raw.trim()
    if (trimmed.codePointCount(0, trimmed.length) < 2) return false
    if (trimmed.startsWith("/")) return false
    if (detectComposerTrigger(raw, value.selection.end) != null) return false
    if (raw.contains("```") || raw.count { it == '`' } % 2 == 1) return false
    if (trimmed in recentSentTexts) return false
    return true
}

internal data class TypingAssistTransition(
    val textChanged: Boolean,
    val compositionJustEnded: Boolean,
    val selectionChanged: Boolean,
    val isComposingNow: Boolean,
    val shouldCancelPending: Boolean,
    val shouldEvaluateTyping: Boolean
)

/**
 * Evaluates a `TextFieldValue` update for IME composition end, cursor moves, and draft edits so
 * committing CJK IME composition (even when `next.text == prev.text`) triggers real-time AI assist.
 */
internal fun evaluateTypingAssistTransition(
    prev: TextFieldValue,
    next: TextFieldValue
): TypingAssistTransition {
    val textChanged = next.text != prev.text
    val wasComposing = prev.composition != null
    val isComposingNow = next.composition != null
    val compositionJustEnded = wasComposing && !isComposingNow
    val selectionChanged = next.selection != prev.selection
    val shouldCancelPending = isComposingNow || textChanged || compositionJustEnded || selectionChanged
    val shouldEvaluateTyping = !isComposingNow && (textChanged || compositionJustEnded || selectionChanged)
    return TypingAssistTransition(
        textChanged = textChanged,
        compositionJustEnded = compositionJustEnded,
        selectionChanged = selectionChanged,
        isComposingNow = isComposingNow,
        shouldCancelPending = shouldCancelPending,
        shouldEvaluateTyping = shouldEvaluateTyping
    )
}

internal fun isCompletionCacheable(res: InlineCompletionResponse): Boolean =
    res.enabled && res.completion.isNotBlank() && res.source in setOf("model", "habit")

internal fun isTypingSuggestionsCacheable(res: SuggestionsResponse): Boolean =
    res.enabled && res.source == "model" && res.aiSuggestions.isNotEmpty()

internal fun shouldApplyAsyncCompletionResponse(
    requestSeq: Long,
    currentSeq: Long,
    targetAgentId: String,
    activeAgentId: String,
    targetEpoch: Long,
    currentEpoch: Long,
    targetDraft: String,
    currentValue: TextFieldValue,
    isEditing: Boolean,
    isDictating: Boolean,
    responseText: String
): Boolean {
    if (requestSeq != currentSeq) return false
    if (targetAgentId != activeAgentId || targetEpoch != currentEpoch) return false
    if (isEditing || isDictating) return false
    if (currentValue.text != targetDraft || currentValue.composition != null) return false
    if (!currentValue.selection.collapsed || currentValue.selection.end != currentValue.text.length) return false
    if (responseText.isNotEmpty() && responseText != targetDraft) return false
    return true
}

internal fun shouldApplyAsyncTypingSuggestionsResponse(
    requestSeq: Long,
    currentSeq: Long,
    targetAgentId: String,
    activeAgentId: String,
    targetEpoch: Long,
    currentEpoch: Long,
    targetDraft: String,
    targetTurnKey: String,
    currentTurnKey: String,
    currentValue: TextFieldValue,
    isEditing: Boolean,
    isDictating: Boolean,
    responseAgentId: String?,
    responseDraft: String?
): Boolean {
    if (requestSeq != currentSeq) return false
    if (targetAgentId != activeAgentId || targetEpoch != currentEpoch) return false
    if (targetTurnKey != currentTurnKey) return false
    if (isEditing || isDictating) return false
    if (currentValue.text != targetDraft || currentValue.composition != null) return false
    if (!currentValue.selection.collapsed) return false
    if (!responseAgentId.isNullOrBlank() && responseAgentId != targetAgentId) return false
    if (!responseDraft.isNullOrBlank() && responseDraft != targetDraft) return false
    return true
}

private val DEDUPE_EDGE_PUNCT_REGEX = Regex("""^[`"'「『]+|[`"'」』.,!?;:，。！？、；：~…]+$""")

internal fun normalizeSuggestionDedupeKey(raw: String): String {
    return raw
        .replace(Regex("\\s+"), " ")
        .trim()
        .lowercase(Locale.US)
        .replace(DEDUPE_EDGE_PUNCT_REGEX, "")
        .trim()
}

internal fun dedupeDiverseSuggestionChips(
    candidates: List<SuggestionChipItem>,
    draft: String = "",
    inlineCompletion: String = "",
    recentSentTexts: Set<String> = emptySet(),
    removedTexts: Set<String> = emptySet(),
    maxCount: Int = 6
): List<SuggestionChipItem> {
    val blocked = LinkedHashSet<String>()
    normalizeSuggestionDedupeKey(draft).takeIf { it.isNotEmpty() }?.let { blocked.add(it) }
    if (inlineCompletion.isNotBlank()) {
        normalizeSuggestionDedupeKey(draft + inlineCompletion).takeIf { it.isNotEmpty() }?.let { blocked.add(it) }
    }
    recentSentTexts.forEach { normalizeSuggestionDedupeKey(it).takeIf { k -> k.isNotEmpty() }?.let { k -> blocked.add(k) } }
    removedTexts.forEach { normalizeSuggestionDedupeKey(it).takeIf { k -> k.isNotEmpty() }?.let { k -> blocked.add(k) } }

    val keptKeys = mutableListOf<String>()
    val out = mutableListOf<SuggestionChipItem>()
    for (chip in candidates) {
        val clean = chip.text.replace(Regex("\\s+"), " ").trim()
        if (clean.isEmpty() || isAssistantOfferPhrase(clean)) continue
        val key = normalizeSuggestionDedupeKey(clean)
        if (key.isEmpty() || key in blocked) continue
        val isNearDup = keptKeys.any { existing ->
            existing == key ||
                (key.length >= 6 && existing.startsWith(key) && existing.length - key.length <= 2) ||
                (existing.length >= 6 && key.startsWith(existing) && key.length - existing.length <= 2)
        }
        if (isNearDup) continue
        keptKeys.add(key)
        out.add(chip.copy(text = clean))
        if (out.size >= maxCount) break
    }
    return out
}

private val STABLE_VISIBLE_DIALOGUE_KINDS = setOf(
    "message",
    "send-message",
    "agent-message",
    "user-attachment",
    "form",
    "widget"
)

/**
 * Extracts a stable snapshot of settled visible dialogue entries so streaming deltas,
 * tool-call progress entries, and branched messages never cause typing-suggestion cache churn
 * or request storms while a main turn is executing.
 */
internal fun extractStableVisibleContextEntries(entries: List<TranscriptEntry>): List<TranscriptEntry> {
    if (entries.isEmpty()) return emptyList()
    return entries.filter { e ->
        if (e.branched == true || e.isStreaming == true || e.streaming == true) return@filter false
        if (e.kind !in STABLE_VISIBLE_DIALOGUE_KINDS) return@filter false
        if (e.kind == "message" && e.role == "system") return@filter false
        true
    }
}

internal fun resolveStableLastDialogueEntryId(entries: List<TranscriptEntry>): String =
    extractStableVisibleContextEntries(entries).lastOrNull()?.id.orEmpty()

internal fun buildStableTypingTurnKey(
    entries: List<TranscriptEntry>,
    quoteEntryId: String?,
    quoteExcerpt: String?
): String {
    val last = extractStableVisibleContextEntries(entries).lastOrNull()
    val msgSig = if (last != null) {
        val textLen = last.content?.length ?: last.message?.toString()?.length ?: 0
        "${last.id}:${last.editedAtMs ?: 0L}:$textLen"
    } else {
        ""
    }
    return "$msgSig|${quoteEntryId.orEmpty()}|${quoteExcerpt.orEmpty()}"
}

internal fun shouldRefreshTypingOnSettle(
    typingResponse: SuggestionsResponse?,
    isInlineCompletionEmpty: Boolean
): Boolean {
    if (typingResponse == null) return true
    if (typingResponse.source in setOf("busy", "saturated", "model-error", "model-unavailable")) return true
    if (isInlineCompletionEmpty && typingResponse.aiSuggestions.isEmpty()) return true
    return false
}

internal fun buildTypingSuggestionChips(
    draft: String,
    suggestionSettings: SuggestionSettings,
    typingResponse: SuggestionsResponse?,
    fallbackSuggestions: SuggestionsResponse?,
    effectiveQuickPhrases: List<String>,
    isRunning: Boolean,
    inlineCompletion: String,
    recentSentTexts: Set<String>,
    removedSuggestionTexts: Set<String>
): List<SuggestionChipItem> {
    if (!suggestionSettings.enabled) return emptyList()
    if (typingResponse?.enabled == false) return emptyList()
    if (draft.isBlank()) return emptyList()

    val candidates = mutableListOf<SuggestionChipItem>()
    val respSource = typingResponse?.source.orEmpty()
    // Decoupled from main-turn `isRunning`: only treat Host-reported saturation/error/disabled as fallback.
    val isAiUnavailableOrFallback = respSource in setOf("busy", "saturated", "model-error", "model-unavailable", "disabled")

    // 1. Real-time AI suggestions for current (context, draft) even while Bot executes main turn
    if (!isAiUnavailableOrFallback && suggestionSettings.aiEnabled && typingResponse != null) {
        typingResponse.aiSuggestions.take(3).forEach { raw ->
            candidates.add(SuggestionChipItem(raw, SuggestionChipKind.AI))
        }
    }

    // 2. Local match fallback / complement (quickPhrases + habit completionCandidates + frequentSuggestions)
    val poolCandidates = buildList {
        addAll(typingResponse?.completionCandidates.orEmpty())
        addAll(fallbackSuggestions?.completionCandidates.orEmpty())
        if (suggestionSettings.learningEnabled) {
            addAll(typingResponse?.frequentSuggestions.orEmpty())
            addAll(fallbackSuggestions?.frequentSuggestions.orEmpty())
        }
    }
    if (suggestionSettings.localCompletionEnabled) {
        buildLocalMatchCandidates(
            draft = draft,
            quickPhrases = effectiveQuickPhrases,
            completionCandidates = poolCandidates,
            maxCount = 4
        ).forEach { match ->
            candidates.add(SuggestionChipItem(match, SuggestionChipKind.LOCAL_MATCH))
        }
    }

    // 3. Saturated/offline/error fallback: also surface substring-matching frequent user habits if learning is enabled
    if ((isAiUnavailableOrFallback || isRunning && typingResponse == null) && suggestionSettings.learningEnabled) {
        val q = draft.trim().lowercase(Locale.US)
        val freqPool = (typingResponse?.frequentSuggestions.orEmpty() + fallbackSuggestions?.frequentSuggestions.orEmpty())
        for (raw in freqPool) {
            val clean = raw.trim()
            if (clean.isNotEmpty() && clean.lowercase(Locale.US).contains(q)) {
                candidates.add(SuggestionChipItem(clean, SuggestionChipKind.FREQUENT))
            }
        }
    }

    return dedupeDiverseSuggestionChips(
        candidates = candidates,
        draft = draft,
        inlineCompletion = inlineCompletion,
        recentSentTexts = recentSentTexts,
        removedTexts = removedSuggestionTexts,
        maxCount = 4
    )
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
    if (currentSuggestions.source in setOf("busy", "fallback", "model-error", "model-unavailable")) return true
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

internal enum class FloatingSuggestionSwipeAction {
    NONE,
    DRAGGING,
    DISMISS
}

internal data class FloatingSuggestionSwipeDecision(
    val action: FloatingSuggestionSwipeAction,
    val translationYPx: Float,
    val alpha: Float
)

/**
 * Pure downward-swipe-to-dismiss arbitration for the floating suggestions strip:
 * - Yields completely to taps, upward drags, and horizontal scrolling (`|dx| >= |dy|`).
 * - Activates only on clear downward drag (`dy > touchSlopPx && dy > |dx| * 1.4f`),
 *   giving damped vertical tracking + alpha fade and dismissing on release past `dismissThresholdPx`.
 */
internal fun evaluateFloatingSuggestionSwipeDismiss(
    totalDxPx: Float,
    totalDyPx: Float,
    touchSlopPx: Float,
    dismissThresholdPx: Float,
    released: Boolean
): FloatingSuggestionSwipeDecision {
    val effectiveSlop = touchSlopPx.coerceAtLeast(1f)
    val effectiveThreshold = dismissThresholdPx.coerceAtLeast(effectiveSlop)
    if (totalDyPx <= effectiveSlop || totalDyPx <= abs(totalDxPx) * 1.4f) {
        return FloatingSuggestionSwipeDecision(
            action = FloatingSuggestionSwipeAction.NONE,
            translationYPx = 0f,
            alpha = 1f
        )
    }
    val dragPx = (totalDyPx - effectiveSlop).coerceAtLeast(0f)
    if (released) {
        return if (dragPx >= effectiveThreshold) {
            FloatingSuggestionSwipeDecision(
                action = FloatingSuggestionSwipeAction.DISMISS,
                translationYPx = effectiveThreshold,
                alpha = 0f
            )
        } else {
            FloatingSuggestionSwipeDecision(
                action = FloatingSuggestionSwipeAction.NONE,
                translationYPx = 0f,
                alpha = 1f
            )
        }
    }
    val dampedTranslation = dragPx.coerceAtMost(effectiveThreshold * 1.5f)
    val progress = (dampedTranslation / effectiveThreshold).coerceIn(0f, 1f)
    return FloatingSuggestionSwipeDecision(
        action = FloatingSuggestionSwipeAction.DRAGGING,
        translationYPx = dampedTranslation,
        alpha = (1f - progress * 0.55f).coerceIn(0.45f, 1f)
    )
}

internal data class SuggestionRowSwipeDecision(
    val action: FloatingSuggestionSwipeAction,
    val translationXPx: Float,
    val alpha: Float
)

/**
 * Pure left-swipe-to-remove arbitration for an individual suggestion option row:
 * - Yields to vertical list scrolling (`|dy| >= |dx|`) and rightward drags (`dx >= 0`).
 * - Activates on clear leftward drag (`-dx > touchSlopPx && -dx > |dy| * 1.4f`) and removes on release past threshold.
 */
internal fun evaluateSuggestionRowSwipeRemove(
    totalDxPx: Float,
    totalDyPx: Float,
    touchSlopPx: Float,
    removeThresholdPx: Float,
    released: Boolean
): SuggestionRowSwipeDecision {
    val effectiveSlop = touchSlopPx.coerceAtLeast(1f)
    val effectiveThreshold = removeThresholdPx.coerceAtLeast(effectiveSlop)
    val leftDx = -totalDxPx
    if (leftDx <= effectiveSlop || leftDx <= abs(totalDyPx) * 1.4f) {
        return SuggestionRowSwipeDecision(
            action = FloatingSuggestionSwipeAction.NONE,
            translationXPx = 0f,
            alpha = 1f
        )
    }
    val dragPx = (leftDx - effectiveSlop).coerceAtLeast(0f)
    if (released) {
        return if (dragPx >= effectiveThreshold) {
            SuggestionRowSwipeDecision(
                action = FloatingSuggestionSwipeAction.DISMISS,
                translationXPx = -effectiveThreshold,
                alpha = 0f
            )
        } else {
            SuggestionRowSwipeDecision(
                action = FloatingSuggestionSwipeAction.NONE,
                translationXPx = 0f,
                alpha = 1f
            )
        }
    }
    val dampedTranslation = -dragPx.coerceAtMost(effectiveThreshold * 1.4f)
    val progress = (dragPx / effectiveThreshold).coerceIn(0f, 1f)
    return SuggestionRowSwipeDecision(
        action = FloatingSuggestionSwipeAction.DRAGGING,
        translationXPx = dampedTranslation,
        alpha = (1f - progress * 0.65f).coerceIn(0.35f, 1f)
    )
}

/**
 * Pure upward-swipe-to-remove arbitration for an individual pill on the horizontal suggestions strip:
 * - Yields to horizontal scrolling (`|dx| >= |dy|`) and downward bar-dismiss drags (`dy >= 0`).
 * - Activates on clear upward drag (`-dy > touchSlopPx && -dy > |dx| * 1.3f`) and removes on release past threshold.
 */
internal fun evaluateFloatingSuggestionChipSwipeRemove(
    totalDxPx: Float,
    totalDyPx: Float,
    touchSlopPx: Float,
    dismissThresholdPx: Float,
    released: Boolean
): FloatingSuggestionSwipeDecision {
    val effectiveSlop = touchSlopPx.coerceAtLeast(1f)
    val effectiveThreshold = dismissThresholdPx.coerceAtLeast(effectiveSlop)
    val upDy = -totalDyPx
    if (upDy <= effectiveSlop || upDy <= abs(totalDxPx) * 1.3f) {
        return FloatingSuggestionSwipeDecision(
            action = FloatingSuggestionSwipeAction.NONE,
            translationYPx = 0f,
            alpha = 1f
        )
    }
    val dragPx = (upDy - effectiveSlop).coerceAtLeast(0f)
    if (released) {
        return if (dragPx >= effectiveThreshold) {
            FloatingSuggestionSwipeDecision(
                action = FloatingSuggestionSwipeAction.DISMISS,
                translationYPx = -effectiveThreshold,
                alpha = 0f
            )
        } else {
            FloatingSuggestionSwipeDecision(
                action = FloatingSuggestionSwipeAction.NONE,
                translationYPx = 0f,
                alpha = 1f
            )
        }
    }
    val dampedTranslation = -dragPx.coerceAtMost(effectiveThreshold * 1.4f)
    val progress = (dragPx / effectiveThreshold).coerceIn(0f, 1f)
    return FloatingSuggestionSwipeDecision(
        action = FloatingSuggestionSwipeAction.DRAGGING,
        translationYPx = dampedTranslation,
        alpha = (1f - progress * 0.75f).coerceIn(0.25f, 1f)
    )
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

/**
 * Single-tree adaptive composer layout keeping `leading`, `field`, and `trailing` permanently
 * mounted so toggling between compact single-row mode and stacked two-row mode never unmounts
 * `BasicTextField`, drops keyboard focus, or interrupts IME composition.
 */
@Composable
private fun ComposerAdaptiveInputLayout(
    stacked: Boolean,
    onCompactFieldWidthMeasured: (Int) -> Unit,
    modifier: Modifier = Modifier,
    leading: @Composable () -> Unit,
    field: @Composable () -> Unit,
    trailing: @Composable () -> Unit
) {
    val density = LocalDensity.current
    val minRowHeightPx = with(density) { 36.dp.roundToPx() }
    val leadingWithIconGapPx = with(density) { 10.dp.roundToPx() }
    val editLeadingGapPx = with(density) { 6.dp.roundToPx() }
    val trailingGapPx = with(density) { 8.dp.roundToPx() }
    val stackedFieldHorizontalInsetPx = with(density) { 8.dp.roundToPx() }
    val stackedFieldTopPaddingPx = with(density) { 4.dp.roundToPx() }
    val stackedRowGapPx = with(density) { 6.dp.roundToPx() }

    Layout(
        content = {
            Box { leading() }
            Box { field() }
            Box { trailing() }
        },
        modifier = modifier
    ) { measurables, constraints ->
        val maxW = constraints.maxWidth
        val loose = constraints.copy(minWidth = 0, minHeight = 0)
        val leadingPlaceable = measurables[0].measure(loose)
        val trailingPlaceable = measurables[2].measure(loose)
        val leadingGapPx = if (leadingPlaceable.width > 0) leadingWithIconGapPx else editLeadingGapPx
        val compactFieldMaxW = (maxW - leadingPlaceable.width - leadingGapPx - trailingGapPx - trailingPlaceable.width)
            .coerceAtLeast(1)
        onCompactFieldWidthMeasured(compactFieldMaxW)

        if (!stacked) {
            val fieldPlaceable = measurables[1].measure(
                loose.copy(minWidth = compactFieldMaxW, maxWidth = compactFieldMaxW)
            )
            val rowHeight = maxOf(
                minRowHeightPx,
                leadingPlaceable.height,
                fieldPlaceable.height,
                trailingPlaceable.height
            )
            layout(maxW, rowHeight) {
                leadingPlaceable.placeRelative(0, rowHeight - leadingPlaceable.height)
                fieldPlaceable.placeRelative(
                    leadingPlaceable.width + leadingGapPx,
                    rowHeight - fieldPlaceable.height
                )
                trailingPlaceable.placeRelative(
                    (maxW - trailingPlaceable.width).coerceAtLeast(0),
                    rowHeight - trailingPlaceable.height
                )
            }
        } else {
            val stackedFieldW = (maxW - stackedFieldHorizontalInsetPx * 2).coerceAtLeast(1)
            val fieldPlaceable = measurables[1].measure(
                loose.copy(minWidth = stackedFieldW, maxWidth = stackedFieldW)
            )
            val actionRowTop = stackedFieldTopPaddingPx + fieldPlaceable.height + stackedRowGapPx
            val actionRowHeight = maxOf(
                minRowHeightPx,
                leadingPlaceable.height,
                trailingPlaceable.height
            )
            val totalHeight = actionRowTop + actionRowHeight
            layout(maxW, totalHeight) {
                fieldPlaceable.placeRelative(stackedFieldHorizontalInsetPx, stackedFieldTopPaddingPx)
                leadingPlaceable.placeRelative(
                    0,
                    actionRowTop + (actionRowHeight - leadingPlaceable.height) / 2
                )
                trailingPlaceable.placeRelative(
                    (maxW - trailingPlaceable.width).coerceAtLeast(0),
                    actionRowTop + (actionRowHeight - trailingPlaceable.height) / 2
                )
            }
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
    typingSuggestions: SuggestionsResponse? = null,
    suggestionSettings: SuggestionSettings = SuggestionSettings(),
    recentSentTexts: Set<String> = emptySet(),
    isSuggestionsLoading: Boolean,
    isTypingSuggestionsLoading: Boolean = false,
    suggestionsDismissed: Boolean,
    onDismissSuggestions: () -> Unit,
    onTapSuggestionSend: (String, Boolean, List<String>) -> Unit,
    onTapSuggestionFill: (String, Boolean, List<String>) -> Unit = { _, _, _ -> },
    onRefreshSuggestions: (List<String>) -> Unit = {},
    onRefreshTypingSuggestions: (List<String>) -> Unit = {},
    onDismissSingleSuggestion: (String, List<String>) -> Unit = { _, _ -> },
    onLongPressSuggestionInsert: (String) -> Unit = {},
    onTapLocalMatchFill: (String) -> Unit = {},
    inlineCompletion: String,
    onAcceptInlineCompletion: () -> Unit,
    onDismissInlineCompletion: () -> Unit = {},
    onComposerFocused: () -> Unit = {},
    onComposerFocusChanged: (Boolean) -> Unit = {},
    onSend: () -> Unit,
    onDirectSendText: (String) -> Unit = {},
    onStopRun: () -> Unit,
    onOpenVoiceCall: () -> Unit,
    focusRequester: FocusRequester,
    repository: ChatRepository,
    imePaddingEnabled: Boolean = true,
    connectionState: StreamConnectionState = StreamConnectionState.CONNECTED,
    onReconnect: () -> Unit = {},
    isManualReconnecting: Boolean = false,
    reconnectError: String? = null,
    onOpenDiagnostics: (() -> Unit)? = null,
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
    var undoSuggestionSnapshot by remember(agent.id) { mutableStateOf<Pair<String, String>?>(null) }
    var removedSuggestionTexts by remember(agent.id, conversationTurnKey) { mutableStateOf<Set<String>>(emptySet()) }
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

    LaunchedEffect(suggestions) {
        removedSuggestionTexts = emptySet()
    }

    LaunchedEffect(textValue.text) {
        if (textValue.text.isEmpty() && undoSuggestionSnapshot != null) {
            undoSuggestionSnapshot = null
        }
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

    // Inline dictation state (tap Mic to start/stop; recognized text streams directly into the composer)
    var isDictating by remember { mutableStateOf(false) }
    var isTranscribing by remember { mutableStateOf(false) }
    var dictationAborted by remember { mutableStateOf(false) }
    var dictationJob by remember { mutableStateOf<Job?>(null) }
    var pendingStartDictationAfterPerm by remember { mutableStateOf(false) }

    val latestTextValue by rememberUpdatedState(textValue)
    val latestOnTextChange by rememberUpdatedState(onTextChange)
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
            dictationAborted = false
            isDictating = true
        } else {
            pendingStartDictationAfterPerm = false
            if (!granted) {
                haptics.reject()
                showMicPermissionDeniedBanner = true
            }
        }
    }

    fun startDictation() {
        val ok = ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED
        if (!ok) {
            pendingStartDictationAfterPerm = true
            micPermLauncher.launch(Manifest.permission.RECORD_AUDIO)
            return
        }
        showMicPermissionDeniedBanner = false
        dictationAborted = false
        isDictating = true
    }

    fun stopDictation() {
        dictationAborted = false
        isDictating = false
    }

    fun abortDictationKeepDraft() {
        dictationAborted = true
        isDictating = false
        isTranscribing = false
        dictationJob?.cancel()
        dictationJob = null
    }

    DisposableEffect(agent.id) {
        onDispose {
            dictationAborted = true
            isDictating = false
            isTranscribing = false
            dictationJob?.cancel()
            dictationJob = null
        }
    }

    LaunchedEffect(isDictating) {
        if (isDictating) {
            dictationJob?.cancel()
            dictationJob = scope.launch(Dispatchers.IO) {
                val lang = if (isZh) "zh" else null
                var partialJob: kotlinx.coroutines.Job? = null
                val lastPartialBytes = java.util.concurrent.atomic.AtomicInteger(0)
                val lastPartialText = java.util.concurrent.atomic.AtomicReference("")
                var mergeState = InlineDictationMergeState(effectiveBase = latestTextValue.text)

                suspend fun applyTranscriptOnMain(transcript: String, isFinal: Boolean): Boolean =
                    withContext(Dispatchers.Main) {
                        if (dictationAborted) return@withContext false
                        if (!isFinal && !isDictating) return@withContext false
                        val current = latestTextValue.text
                        val result = applyInlineDictationTranscript(current, mergeState, transcript)
                        mergeState = result.nextState
                        if (result.changed) {
                            latestOnTextChange(
                                TextFieldValue(result.updatedText, TextRange(result.updatedText.length))
                            )
                        }
                        result.nextState.lastAppliedText != null
                    }

                val pcmBytes = try {
                    recordDictationPcm16(
                        sampleRate = 16_000,
                        keepRecording = { isDictating && !dictationAborted },
                        onLevel = {},
                        onSnapshot = { snap ->
                            if (partialJob?.isActive != true && isDictating && !dictationAborted) {
                                partialJob = scope.launch(Dispatchers.IO) {
                                    runCatching {
                                        repository.api.transcribeAudio(wrapWavHeader(snap, 16_000), "audio/wav", lang)
                                    }.onSuccess { res ->
                                        val t = res.text.trim()
                                        if (t.isNotBlank() && isDictating && !dictationAborted) {
                                            lastPartialBytes.set(snap.size)
                                            lastPartialText.set(t)
                                            applyTranscriptOnMain(t, isFinal = false)
                                        }
                                    }
                                }
                            }
                        },
                        onSizeLimitReached = {
                            scope.launch(Dispatchers.Main) {
                                isDictating = false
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
                if (dictationAborted) {
                    return@launch
                }
                if (pcmBytes.size < 1600) {
                    withContext(Dispatchers.Main) {
                        if (mergeState.lastAppliedText == null) {
                            haptics.reject()
                            Toast.makeText(
                                context,
                                if (isZh) "未检测到语音输入" else "No speech captured",
                                Toast.LENGTH_SHORT
                            ).show()
                        }
                    }
                    return@launch
                }

                val cachedPartialText = lastPartialText.get()
                if (pcmBytes.size == lastPartialBytes.get() && cachedPartialText.isNotBlank()) {
                    applyTranscriptOnMain(cachedPartialText, isFinal = true)
                    withContext(Dispatchers.Main) { haptics.confirm() }
                    return@launch
                }

                withContext(Dispatchers.Main) { isTranscribing = true }
                val wav = wrapWavHeader(pcmBytes, 16_000)
                runCatching { repository.api.transcribeAudio(wav, "audio/wav", lang) }
                    .onSuccess { res ->
                        val transcribed = res.text.trim()
                        if (transcribed.isNotBlank()) {
                            applyTranscriptOnMain(transcribed, isFinal = true)
                        }
                        withContext(Dispatchers.Main) {
                            isTranscribing = false
                            if (dictationAborted) return@withContext
                            if (transcribed.isBlank() && mergeState.lastAppliedText == null) {
                                haptics.reject()
                                Toast.makeText(
                                    context,
                                    if (isZh) "未能识别语音内容" else "Could not transcribe audio",
                                    Toast.LENGTH_SHORT
                                ).show()
                            } else if (transcribed.isNotBlank()) {
                                haptics.confirm()
                            }
                        }
                    }
                    .onFailure { err ->
                        if (err is CancellationException) return@onFailure
                        withContext(Dispatchers.Main) {
                            isTranscribing = false
                            if (dictationAborted) return@withContext
                            if (mergeState.lastAppliedText == null) {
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

    val activeEmptyModeChips = remember(emptyModeChips, removedSuggestionTexts) {
        if (removedSuggestionTexts.isEmpty()) emptyModeChips
        else emptyModeChips.filterNot { it.text in removedSuggestionTexts }
    }

    val isShowingFilledSuggestion = undoSuggestionSnapshot != null &&
        undoSuggestionSnapshot?.second == textValue.text &&
        textValue.text.isNotEmpty()
    val filledFromTypingDraft = undoSuggestionSnapshot?.first?.takeIf { isShowingFilledSuggestion && it.isNotEmpty() }
    val activeTypingQueryDraft = filledFromTypingDraft ?: textValue.text

    val typingModeChips = remember(
        activeTypingQueryDraft,
        suggestionSettings,
        effectiveQuickPhrases,
        typingSuggestions,
        suggestions,
        isRunning,
        inlineCompletion,
        recentSentTexts,
        removedSuggestionTexts
    ) {
        if (activeTypingQueryDraft.isBlank()) return@remember emptyList()
        buildTypingSuggestionChips(
            draft = activeTypingQueryDraft,
            suggestionSettings = suggestionSettings,
            typingResponse = typingSuggestions,
            fallbackSuggestions = suggestions,
            effectiveQuickPhrases = effectiveQuickPhrases,
            isRunning = isRunning,
            inlineCompletion = inlineCompletion,
            recentSentTexts = recentSentTexts,
            removedSuggestionTexts = removedSuggestionTexts
        )
    }
    val hasTypingAiChips = remember(typingModeChips) {
        typingModeChips.any { it.kind == SuggestionChipKind.AI }
    }

    val (rawShowEmptySuggestionsStrip, showAiLoadingShimmer) = evaluateEmptySuggestionsStripVisibility(
        isComposerFocused = isComposerFocused,
        suppressUntilRefocus = suppressSuggestionsUntilRefocus,
        isEditing = editingState != null,
        draftText = if (isShowingFilledSuggestion && filledFromTypingDraft == null) "" else textValue.text,
        suggestionsDismissed = suggestionsDismissed,
        settingsEnabled = suggestionSettings.enabled,
        responseEnabled = suggestions?.enabled,
        isRunning = isRunning,
        aiEnabled = suggestionSettings.aiEnabled,
        hasHistory = hasHistory,
        isSuggestionsLoading = isSuggestionsLoading,
        hasEmptyModeChips = activeEmptyModeChips.isNotEmpty()
    )
    val showEmptySuggestionsStrip = rawShowEmptySuggestionsStrip && activeTrigger == null

    val showTypingSuggestionsStrip = isComposerFocused &&
        editingState == null &&
        !isDictating &&
        activeTrigger == null &&
        (isShowingFilledSuggestion || (textValue.composition == null && textValue.selection.collapsed)) &&
        activeTypingQueryDraft.isNotBlank() &&
        activeTypingQueryDraft != dismissedMatchDraft &&
        suggestionSettings.enabled &&
        typingSuggestions?.enabled != false &&
        typingModeChips.isNotEmpty()

    val bottomInsets = if (imePaddingEnabled) {
        WindowInsets.navigationBars.union(WindowInsets.ime)
    } else {
        WindowInsets.navigationBars
    }

    val showAcceptChip = inlineCompletion.isNotBlank() && editingState == null && !isDictating
    val hasFloatingOverlay = activeTrigger != null || showAcceptChip ||
        showEmptySuggestionsStrip || showTypingSuggestionsStrip

    val overlayComposable: @Composable () -> Unit = {
        val reducedMotion = LocalReducedMotion.current
        val enterSlideOffsetPx = with(density) { 8.dp.roundToPx() }
        val exitSlideOffsetPx = with(density) { 6.dp.roundToPx() }
        val overlayVisible = floatingOverlayState?.hasVisibleOverlay ?: hasFloatingOverlay
        val enterAnim = if (reducedMotion) {
            fadeIn(tween(120))
        } else {
            fadeIn(tween(180)) +
                androidx.compose.animation.slideInVertically(
                    tween(200, easing = CubicBezierEasing(0.22f, 1f, 0.36f, 1f))
                ) { enterSlideOffsetPx } +
                scaleIn(
                    initialScale = 0.96f,
                    transformOrigin = TransformOrigin(0.5f, 1f),
                    animationSpec = tween(190, easing = CubicBezierEasing(0.22f, 1f, 0.36f, 1f))
                )
        }
        val exitAnim = if (reducedMotion) {
            fadeOut(tween(100))
        } else {
            fadeOut(tween(140)) +
                androidx.compose.animation.slideOutVertically(
                    tween(150, easing = CubicBezierEasing(0.4f, 0f, 1f, 1f))
                ) { exitSlideOffsetPx } +
                scaleOut(
                    targetScale = 0.96f,
                    transformOrigin = TransformOrigin(0.5f, 1f),
                    animationSpec = tween(140)
                )
        }
        AnimatedVisibility(
            visible = overlayVisible,
            enter = enterAnim,
            exit = exitAnim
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
                        modifier = Modifier
                            .fillMaxWidth()
                            .height(34.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.SpaceBetween
                    ) {
                        val acceptInteraction = remember { MutableInteractionSource() }
                        Surface(
                            onClick = {
                                if (overlayVisible) {
                                    haptics.tick()
                                    onAcceptInlineCompletion()
                                }
                            },
                            enabled = overlayVisible,
                            interactionSource = acceptInteraction,
                            shape = RoundedCornerShape(RokBotRadius.pill),
                            color = colors.glassSurface,
                            border = BorderStroke(1.dp, colors.glassStroke),
                            shadowElevation = 0.dp,
                            tonalElevation = 0.dp,
                            modifier = Modifier
                                .height(28.dp)
                                .weight(1f, fill = false)
                                .widthIn(max = 264.dp)
                                .padding(end = 6.dp)
                                .rokBotSoftShadow(shapeRadiusDp = 14.dp, blurRadius = 8.dp, alpha = 0.08f)
                                .rokBotPressScale(enabled = overlayVisible, pressedScale = 0.95f, interactionSource = acceptInteraction)
                        ) {
                            Row(
                                modifier = Modifier.padding(horizontal = 11.dp),
                                verticalAlignment = Alignment.CenterVertically
                            ) {
                                Text(
                                    text = tr("⇥ 补全", "⇥ Accept"),
                                    color = colors.textPrimary.copy(alpha = 0.88f),
                                    fontSize = 11.5.sp,
                                    fontWeight = FontWeight.SemiBold
                                )
                                Spacer(Modifier.width(6.dp))
                                Text(
                                    text = inlineCompletion.trim(),
                                    color = colors.textSecondary,
                                    fontSize = 12.sp,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis
                                )
                            }
                        }
                        FloatingDismissPillButton(
                            contentDescription = tr("忽略补全", "Dismiss completion"),
                            enabled = overlayVisible,
                            onClick = {
                                haptics.tick()
                                onDismissInlineCompletion()
                            }
                        )
                    }
                }

                if (showEmptySuggestionsStrip || showTypingSuggestionsStrip) {
                    val activeChips = if (showTypingSuggestionsStrip) typingModeChips else activeEmptyModeChips
                    val isLocalOnlyStrip = showTypingSuggestionsStrip && !hasTypingAiChips
                    val isStripLoading = if (showTypingSuggestionsStrip) {
                        isTypingSuggestionsLoading
                    } else {
                        (showEmptySuggestionsStrip && showAiLoadingShimmer) || isSuggestionsLoading
                    }
                    val allShownTexts = remember(activeChips) { activeChips.map { it.text } }
                    val fillChipIntoInput: (SuggestionChipItem) -> Unit = { chip ->
                        val cur = textValue.text
                        val undoBase = if (undoSuggestionSnapshot?.second == cur) {
                            undoSuggestionSnapshot!!.first
                        } else {
                            cur
                        }
                        undoSuggestionSnapshot = undoBase to chip.text
                        if (chip.kind == SuggestionChipKind.LOCAL_MATCH) {
                            onTapLocalMatchFill(chip.text)
                        } else {
                            onTapSuggestionFill(chip.text, chip.kind == SuggestionChipKind.PHRASE, allShownTexts)
                        }
                    }
                    val suggestionOnDirectSend: (SuggestionChipItem) -> Unit = { chip ->
                        haptics.confirm()
                        undoSuggestionSnapshot = null
                        suppressSuggestionsUntilRefocus = true
                        onTapSuggestionSend(
                            chip.text,
                            chip.kind == SuggestionChipKind.PHRASE,
                            allShownTexts
                        )
                    }
                    val suggestionOnTap: (SuggestionChipItem) -> Unit = { chip ->
                        if (chip.kind == SuggestionChipKind.PHRASE) {
                            suggestionOnDirectSend(chip)
                        } else {
                            haptics.tick()
                            fillChipIntoInput(chip)
                        }
                    }
                    val suggestionOnRemove: (SuggestionChipItem) -> Unit = { chip ->
                        haptics.tick()
                        removedSuggestionTexts = removedSuggestionTexts + chip.text
                        if (undoSuggestionSnapshot?.second == chip.text) {
                            undoSuggestionSnapshot = null
                        }
                        onDismissSingleSuggestion(chip.text, allShownTexts)
                    }
                    val suggestionOnUndo: () -> Unit = {
                        haptics.tick()
                        val prev = undoSuggestionSnapshot?.first ?: ""
                        undoSuggestionSnapshot = null
                        onTextChange(TextFieldValue(prev, TextRange(prev.length)))
                    }
                    val suggestionOnRefresh: () -> Unit = {
                        haptics.tick()
                        if (showTypingSuggestionsStrip) {
                            val exclude = typingModeChips
                                .filter { it.kind == SuggestionChipKind.AI }
                                .map { it.text }
                            onRefreshTypingSuggestions(exclude)
                        } else {
                            val exclude = emptyModeChips
                                .filter { it.kind != SuggestionChipKind.PHRASE }
                                .map { it.text }
                            onRefreshSuggestions(exclude)
                        }
                    }
                    val suggestionOnDismiss: () -> Unit = {
                        haptics.tick()
                        if (showTypingSuggestionsStrip) {
                            dismissedMatchDraft = activeTypingQueryDraft
                        } else {
                            suppressSuggestionsUntilRefocus = true
                            onDismissSuggestions()
                        }
                    }
                    if (suggestionSettings.displayStyle == "popover") {
                        SuggestionsSelectPopup(
                            chips = activeChips,
                            isLocalMatchMode = isLocalOnlyStrip,
                            isLoading = isStripLoading,
                            filledChipText = if (isShowingFilledSuggestion) undoSuggestionSnapshot?.second else null,
                            canUndo = undoSuggestionSnapshot != null,
                            interactive = overlayVisible,
                            onTap = suggestionOnTap,
                            onDirectSend = suggestionOnDirectSend,
                            onRemove = suggestionOnRemove,
                            onUndoFill = suggestionOnUndo,
                            onRefresh = suggestionOnRefresh,
                            onDismiss = suggestionOnDismiss
                        )
                    } else {
                        SuggestionsStripBar(
                            chips = activeChips,
                            isLocalMatchMode = isLocalOnlyStrip,
                            isLoading = isStripLoading,
                            filledChipText = if (isShowingFilledSuggestion) undoSuggestionSnapshot?.second else null,
                            canUndo = undoSuggestionSnapshot != null,
                            interactive = overlayVisible,
                            onTap = suggestionOnTap,
                            onDirectSend = suggestionOnDirectSend,
                            onRemove = suggestionOnRemove,
                            onUndoFill = suggestionOnUndo,
                            onRefresh = suggestionOnRefresh,
                            onDismiss = suggestionOnDismiss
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
            } else if (floatingOverlayState.hasVisibleOverlay) {
                floatingOverlayState.hasVisibleOverlay = false
            }
        }
        LaunchedEffect(floatingOverlayState, hasFloatingOverlay) {
            if (!hasFloatingOverlay && floatingOverlayState.content != null) {
                delay(maxOf(RokBotMotion.suggestionBarFadeMs.toLong(), 160L) + 50L)
                floatingOverlayState.content = null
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
            connectionState == StreamConnectionState.RECONNECTING ||
            isManualReconnecting ||
            !reconnectError.isNullOrBlank()
        AnimatedVisibility(visible = showOfflineBanner) {
            OfflineReconnectBanner(
                isReconnecting = connectionState == StreamConnectionState.RECONNECTING || isManualReconnecting,
                isManualReconnecting = isManualReconnecting,
                errorMessage = reconnectError,
                onRetry = {
                    haptics.tick()
                    onReconnect()
                },
                onOpenDiagnostics = onOpenDiagnostics?.let { openDiag ->
                    {
                        haptics.tick()
                        openDiag()
                    }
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

        // Composer surface stays permanently visible and interactive (including during inline dictation)
        val hasContent = textValue.text.isNotBlank() || attachments.isNotEmpty()
        val canSend = if (editingState != null) {
            textValue.text.isNotBlank()
        } else {
            hasContent && attachments.all { it.error == null }
        }
        val trailingControls = resolveComposerTrailingControls(
            isEditing = editingState != null,
            hasContent = hasContent,
            isRunning = isRunning
        )
        val textLayoutResultRef = remember { arrayOfNulls<TextLayoutResult>(1) }
        var showExpandEditorButton by remember { mutableStateOf(false) }
        var fieldContainerWidthPx by remember { mutableIntStateOf(0) }
        var isStackedLayout by remember(agent.id) { mutableStateOf(false) }
        var compactFieldWidthPx by remember { mutableIntStateOf(0) }
        val unstackMarginPx = with(density) { 16.dp.toPx() }
        val lineHeightPx = with(density) { 24.sp.toPx() }
        val wrapHysteresisPx = with(density) { 12.dp.toPx() }
        val minGhostSpacePx = with(density) { 20.dp.toPx() }

        LaunchedEffect(textValue.text, compactFieldWidthPx) {
            if (textValue.text.isEmpty()) {
                if (isStackedLayout) isStackedLayout = false
            } else if (textValue.text.contains('\n')) {
                if (!isStackedLayout) isStackedLayout = true
            } else if (isStackedLayout) {
                val layout = textLayoutResultRef[0]
                if (layout != null && layout.layoutInput.text.text == textValue.text) {
                    val firstLineW = if (layout.lineCount > 0) layout.getLineRight(0) else 0f
                    val nextStacked = resolveComposerStackedMode(
                        currentlyStacked = isStackedLayout,
                        text = textValue.text,
                        lineCount = layout.lineCount,
                        firstLineWidthPx = firstLineW,
                        compactFieldWidthPx = compactFieldWidthPx,
                        unstackMarginPx = unstackMarginPx
                    )
                    if (isStackedLayout != nextStacked) {
                        isStackedLayout = nextStacked
                    }
                }
            }
        }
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
        val composerBorderColor by animateColorAsState(
            targetValue = if (isDictating) colors.danger.copy(alpha = 0.55f) else colors.glassStroke,
            label = "composer_border_color"
        )

        Box(modifier = Modifier.fillMaxWidth()) {
            Surface(
                shape = RoundedCornerShape(23.dp),
                color = colors.glassSurface,
                border = BorderStroke(1.dp, composerBorderColor),
                shadowElevation = 0.dp,
                tonalElevation = 0.dp,
                modifier = Modifier
                    .fillMaxWidth()
                    .rokBotSoftShadow(shapeRadiusDp = 23.dp)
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
                        ComposerAdaptiveInputLayout(
                            stacked = isStackedLayout,
                            onCompactFieldWidthMeasured = { w ->
                                if (compactFieldWidthPx != w) compactFieldWidthPx = w
                            },
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(horizontal = 8.dp, vertical = 5.dp),
                            leading = {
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
                                }
                            },
                            field = {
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
                                        .fillMaxWidth()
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
                                            val firstLineW = if (it.lineCount > 0) it.getLineRight(0) else 0f
                                            val nextStacked = resolveComposerStackedMode(
                                                currentlyStacked = isStackedLayout,
                                                text = it.layoutInput.text.text,
                                                lineCount = it.lineCount,
                                                firstLineWidthPx = firstLineW,
                                                compactFieldWidthPx = compactFieldWidthPx,
                                                unstackMarginPx = unstackMarginPx
                                            )
                                            if (isStackedLayout != nextStacked) {
                                                isStackedLayout = nextStacked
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
                                                        text = if (isDictating) {
                                                            tr("正在聆听…", "Listening…")
                                                        } else {
                                                            formatComposerPlaceholder(
                                                                agentName = agent.name,
                                                                isGroupChat = agent.isGroup,
                                                                isZh = isZh
                                                            )
                                                        },
                                                        style = inputTextStyle.copy(
                                                            color = if (isDictating) {
                                                                colors.danger.copy(alpha = 0.8f)
                                                            } else {
                                                                colors.textMuted
                                                            }
                                                        ),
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
                                                if (fs.isFocused != wasFocused) {
                                                    onComposerFocusChanged(fs.isFocused)
                                                }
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
                            },
                            trailing = {
                                Row(verticalAlignment = Alignment.CenterVertically) {
                                    val actionMorphSpring = remember { spring<Float>(dampingRatio = 0.80f, stiffness = 500f) }
                                    val actionRevealSpec = remember { spring<androidx.compose.ui.unit.IntSize>(dampingRatio = 1.0f, stiffness = 520f) }

                                    // Permanent Voice Input (Mic) button — always visible to the left of Send/Stop/Edit.
                                    // Tap to toggle inline recording; recognized speech appends directly into the input box.
                                    if (trailingControls.showVoiceInput) {
                                        val micInteraction = remember { MutableInteractionSource() }
                                        val micBgColor by animateColorAsState(
                                            targetValue = if (isDictating) colors.danger else colors.bgSurface2,
                                            label = "composer_mic_bg"
                                        )
                                        val micPulseAlpha = if (isDictating) {
                                            val pulseTransition = rememberInfiniteTransition(label = "composer_mic_pulse")
                                            val animatedAlpha by pulseTransition.animateFloat(
                                                initialValue = 1f,
                                                targetValue = 0.68f,
                                                animationSpec = infiniteRepeatable(tween(620), RepeatMode.Reverse),
                                                label = "composer_mic_pulse_alpha"
                                            )
                                            animatedAlpha
                                        } else {
                                            1f
                                        }
                                        Box(modifier = Modifier.size(36.dp)) {
                                            Surface(
                                                onClick = {
                                                    when {
                                                        isDictating -> {
                                                            haptics.tick()
                                                            stopDictation()
                                                        }
                                                        isTranscribing -> Unit
                                                        else -> {
                                                            haptics.tick()
                                                            startDictation()
                                                        }
                                                    }
                                                },
                                                interactionSource = micInteraction,
                                                shape = CircleShape,
                                                color = micBgColor.copy(alpha = micPulseAlpha),
                                                modifier = Modifier
                                                    .size(36.dp)
                                                    .rokBotPressScale(
                                                        enabled = !isTranscribing,
                                                        pressedScale = 0.92f,
                                                        interactionSource = micInteraction
                                                    )
                                            ) {
                                                Box(contentAlignment = Alignment.Center) {
                                                    if (isTranscribing && !isDictating) {
                                                        CircularProgressIndicator(
                                                            modifier = Modifier.size(16.dp),
                                                            strokeWidth = 2.dp,
                                                            color = primaryAccent
                                                        )
                                                    } else {
                                                        Icon(
                                                            imageVector = Icons.Rounded.Mic,
                                                            contentDescription = if (isDictating) {
                                                                tr("停止语音输入", "Stop dictation")
                                                            } else {
                                                                tr("语音输入", "Dictate")
                                                            },
                                                            tint = if (isDictating) Color.White else colors.textPrimary,
                                                            modifier = Modifier.size(19.dp)
                                                        )
                                                    }
                                                }
                                            }
                                        }
                                    }

                                    // When running with typed content, keep dedicated Stop (■) visible alongside Mic and Send/Queue (↑)
                                    AnimatedVisibility(
                                        visible = trailingControls.showSecondaryStop,
                                        enter = fadeIn(actionMorphSpring) + expandHorizontally(
                                            animationSpec = actionRevealSpec,
                                            expandFrom = Alignment.End
                                        ),
                                        exit = fadeOut(actionMorphSpring) + shrinkHorizontally(
                                            animationSpec = actionRevealSpec,
                                            shrinkTowards = Alignment.End
                                        )
                                    ) {
                                        Row(verticalAlignment = Alignment.CenterVertically) {
                                            Spacer(Modifier.width(6.dp))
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
                                        }
                                    }

                                    // Trailing Send / Stop / Edit control shown to the right of Mic when active
                                    var lastPrimaryAction by remember { mutableStateOf<ComposerRightAction?>(null) }
                                    if (trailingControls.primaryAction != null) {
                                        lastPrimaryAction = trailingControls.primaryAction
                                    }
                                    AnimatedVisibility(
                                        visible = trailingControls.primaryAction != null,
                                        enter = fadeIn(actionMorphSpring) + expandHorizontally(
                                            animationSpec = actionRevealSpec,
                                            expandFrom = Alignment.End
                                        ),
                                        exit = fadeOut(actionMorphSpring) + shrinkHorizontally(
                                            animationSpec = actionRevealSpec,
                                            shrinkTowards = Alignment.End
                                        )
                                    ) {
                                        val activePrimary = trailingControls.primaryAction ?: lastPrimaryAction ?: ComposerRightAction.SEND
                                        Row(verticalAlignment = Alignment.CenterVertically) {
                                            Spacer(Modifier.width(6.dp))
                                            Box(modifier = Modifier.size(36.dp)) {
                                                AnimatedContent(
                                                    targetState = activePrimary,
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
                                                                        if (isDictating || isTranscribing) abortDictationKeepDraft()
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
                                                                        if (isDictating || isTranscribing) abortDictationKeepDraft()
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
                                                    }
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        )
                    }
                }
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
                    if (isDictating || isTranscribing) abortDictationKeepDraft()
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
    isManualReconnecting: Boolean = false,
    errorMessage: String? = null,
    onRetry: () -> Unit,
    onOpenDiagnostics: (() -> Unit)? = null
) {
    val colors = RokBotPalette
    val hasError = !isManualReconnecting && !errorMessage.isNullOrBlank()
    val bgColor = when {
        hasError && colors.isDark -> Color(0xFF2A1919)
        hasError -> Color(0xFFFFF5F5)
        colors.isDark -> Color(0xFF262017)
        else -> Color(0xFFFFFBF2)
    }
    val borderColor = when {
        hasError && colors.isDark -> Color(0xFF6B2D2D)
        hasError -> Color(0xFFF0B4B4)
        colors.isDark -> Color(0xFF5A4522)
        else -> Color(0xFFEBD2A0)
    }
    val accentTone = if (hasError) colors.danger else colors.warning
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
            when {
                isReconnecting -> CircularProgressIndicator(
                    modifier = Modifier.size(15.dp),
                    strokeWidth = 2.dp,
                    color = colors.warning
                )
                hasError -> Icon(
                    imageVector = Icons.Rounded.ErrorOutline,
                    contentDescription = null,
                    tint = colors.danger,
                    modifier = Modifier.size(17.dp)
                )
                else -> Icon(
                    imageVector = Icons.Rounded.CloudOff,
                    contentDescription = null,
                    tint = colors.warning,
                    modifier = Modifier.size(17.dp)
                )
            }
            Spacer(Modifier.width(8.dp))
            Column(modifier = Modifier.weight(1f)) {
                Text(
                    text = when {
                        isReconnecting -> tr("正在重新连接服务器…", "Reconnecting to server…")
                        hasError -> tr("仍未连接到服务器", "Still not connected")
                        else -> tr("无法连接到服务器", "Unable to connect to server")
                    },
                    color = colors.textPrimary,
                    fontSize = 12.5.sp,
                    fontWeight = FontWeight.Medium,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis
                )
                if (hasError) {
                    Text(
                        text = errorMessage.orEmpty(),
                        color = colors.danger,
                        fontSize = 11.sp,
                        lineHeight = 14.sp,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis
                    )
                }
            }
            if (onOpenDiagnostics != null) {
                Spacer(Modifier.width(6.dp))
                Text(
                    text = tr("诊断", "Diag"),
                    color = colors.blueAccent,
                    fontSize = 12.sp,
                    fontWeight = FontWeight.SemiBold,
                    modifier = Modifier
                        .clip(RoundedCornerShape(8.dp))
                        .clickable(onClick = onOpenDiagnostics)
                        .padding(horizontal = 5.dp, vertical = 4.dp)
                )
            }
            Spacer(Modifier.width(6.dp))
            Surface(
                onClick = onRetry,
                enabled = !isManualReconnecting,
                shape = RoundedCornerShape(RokBotRadius.pill),
                color = if (isManualReconnecting) accentTone.copy(alpha = 0.55f) else accentTone,
                modifier = Modifier.heightIn(min = 30.dp)
            ) {
                Box(
                    modifier = Modifier.padding(horizontal = 12.dp, vertical = 5.dp),
                    contentAlignment = Alignment.Center
                ) {
                    Text(
                        text = if (isManualReconnecting) tr("重连中…", "Retrying…") else tr("重试", "Retry"),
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

/**
 * Floating frosted circular dismiss button paired with floating suggestions / completion strips.
 * Keeps a comfortable 32.dp hit target while remaining crisp over scrolled message bubbles.
 */
@Composable
private fun FloatingDismissPillButton(
    contentDescription: String,
    enabled: Boolean,
    onClick: () -> Unit,
    modifier: Modifier = Modifier
) {
    val colors = RokBotPalette
    val interaction = remember { MutableInteractionSource() }
    Box(
        modifier = modifier
            .size(32.dp)
            .semantics { this.contentDescription = contentDescription },
        contentAlignment = Alignment.Center
    ) {
        Surface(
            onClick = { if (enabled) onClick() },
            enabled = enabled,
            interactionSource = interaction,
            shape = CircleShape,
            color = colors.glassSurface,
            border = BorderStroke(1.dp, colors.glassStroke),
            shadowElevation = 0.dp,
            tonalElevation = 0.dp,
            modifier = Modifier
                .size(28.dp)
                .rokBotSoftShadow(isCircle = true, blurRadius = 8.dp, alpha = 0.08f)
                .rokBotPressScale(enabled = enabled, pressedScale = 0.90f, interactionSource = interaction)
        ) {
            Box(contentAlignment = Alignment.Center) {
                Icon(
                    imageVector = Icons.Rounded.Close,
                    contentDescription = null,
                    tint = colors.textSecondary,
                    modifier = Modifier.size(14.dp)
                )
            }
        }
    }
}

/**
 * Compact horizontal pill strip mode (`displayStyle == "strip"`, default).
 * Keeps non-blocking single-row scroll, tap-to-fill with Undo (tap highlighted pill again to undo),
 * double-tap direct send, long-press full-text preview dialog, upward-swipe single-pill removal,
 * inline tail refresh ghost chip, and a single quiet borderless dismiss button (plus swipe-down).
 */
@Composable
private fun SuggestionsStripBar(
    chips: List<SuggestionChipItem>,
    isLocalMatchMode: Boolean,
    isLoading: Boolean,
    filledChipText: String? = null,
    canUndo: Boolean = false,
    interactive: Boolean = true,
    onTap: (SuggestionChipItem) -> Unit,
    onDirectSend: (SuggestionChipItem) -> Unit = {},
    onRemove: (SuggestionChipItem) -> Unit = {},
    onUndoFill: () -> Unit = {},
    onRefresh: () -> Unit = {},
    onDismiss: () -> Unit
) {
    val colors = RokBotPalette
    val density = LocalDensity.current
    val scope = rememberCoroutineScope()
    val haptics = rememberRokBotHaptics()
    val scrollState = rememberScrollState()
    val latestOnDismiss by rememberUpdatedState(onDismiss)
    val latestOnRemove by rememberUpdatedState(onRemove)
    val dragOffsetY = remember { Animatable(0f) }
    var dragAlpha by remember { mutableFloatStateOf(1f) }
    val dismissThresholdPx = with(density) { 22.dp.toPx() }
    val removeThresholdPx = with(density) { 42.dp.toPx() }
    var previewChip by remember { mutableStateOf<SuggestionChipItem?>(null) }
    var showSkeletonsAfterGrace by remember(isLoading) { mutableStateOf(false) }
    LaunchedEffect(isLoading) {
        if (isLoading) {
            delay(140L)
            showSkeletonsAfterGrace = true
        } else {
            showSkeletonsAfterGrace = false
        }
    }
    LaunchedEffect(chips) {
        if (chips.isEmpty()) {
            previewChip = null
        } else if (previewChip != null && chips.none { it.text == previewChip?.text }) {
            previewChip = null
        }
    }
    LaunchedEffect(interactive) {
        if (interactive) {
            dragOffsetY.snapTo(0f)
            dragAlpha = 1f
        }
    }

    previewChip?.let { activePreview ->
        SuggestionFullPreviewDialog(
            chip = activePreview,
            onDismiss = { previewChip = null },
            onFill = {
                previewChip = null
                onTap(activePreview)
            },
            onDirectSend = {
                previewChip = null
                onDirectSend(activePreview)
            },
            onRemove = {
                previewChip = null
                onRemove(activePreview)
            }
        )
    }

    val swipeDismissModifier = if (interactive) {
        Modifier.pointerInput(dismissThresholdPx) {
            val touchSlop = viewConfiguration.touchSlop
            awaitEachGesture {
                val down = awaitFirstDown(requireUnconsumed = false, pass = PointerEventPass.Initial)
                var totalDx = 0f
                var totalDy = 0f
                var lockedDown = false
                while (true) {
                    val event = awaitPointerEvent(pass = PointerEventPass.Initial)
                    val change = event.changes.firstOrNull { it.id == down.id } ?: break
                    if (!change.pressed) {
                        if (lockedDown) {
                            change.consume()
                            val rel = evaluateFloatingSuggestionSwipeDismiss(
                                totalDxPx = totalDx,
                                totalDyPx = totalDy,
                                touchSlopPx = touchSlop,
                                dismissThresholdPx = dismissThresholdPx,
                                released = true
                            )
                            if (rel.action == FloatingSuggestionSwipeAction.DISMISS) {
                                latestOnDismiss()
                            } else {
                                dragAlpha = 1f
                                scope.launch { dragOffsetY.animateTo(0f, spring(dampingRatio = 0.82f, stiffness = 520f)) }
                            }
                        }
                        break
                    }
                    totalDx += change.position.x - change.previousPosition.x
                    totalDy += change.position.y - change.previousPosition.y
                    if (!lockedDown) {
                        if (abs(totalDx) > touchSlop && abs(totalDx) >= abs(totalDy)) break
                        val probe = evaluateFloatingSuggestionSwipeDismiss(
                            totalDxPx = totalDx,
                            totalDyPx = totalDy,
                            touchSlopPx = touchSlop,
                            dismissThresholdPx = dismissThresholdPx,
                            released = false
                        )
                        if (probe.action == FloatingSuggestionSwipeAction.DRAGGING) {
                            lockedDown = true
                            change.consume()
                            dragAlpha = probe.alpha
                            scope.launch { dragOffsetY.snapTo(probe.translationYPx) }
                        }
                    } else {
                        change.consume()
                        val dec = evaluateFloatingSuggestionSwipeDismiss(
                            totalDxPx = totalDx,
                            totalDyPx = totalDy,
                            touchSlopPx = touchSlop,
                            dismissThresholdPx = dismissThresholdPx,
                            released = false
                        )
                        dragAlpha = dec.alpha
                        scope.launch { dragOffsetY.snapTo(dec.translationYPx) }
                    }
                }
            }
        }
    } else Modifier

    @Composable
    fun stripPill(chip: SuggestionChipItem) {
        val isFilled = filledChipText == chip.text
        val chipOffsetY = remember(chip.text) { Animatable(0f) }
        var chipAlpha by remember(chip.text) { mutableFloatStateOf(1f) }
        val chipSwipeUpModifier = if (interactive) {
            Modifier.pointerInput(chip.text, removeThresholdPx) {
                val touchSlop = viewConfiguration.touchSlop
                awaitEachGesture {
                    val down = awaitFirstDown(requireUnconsumed = false, pass = PointerEventPass.Initial)
                    var totalDx = 0f
                    var totalDy = 0f
                    var lockedUp = false
                    while (true) {
                        val event = awaitPointerEvent(pass = PointerEventPass.Initial)
                        val change = event.changes.firstOrNull { it.id == down.id } ?: break
                        if (!change.pressed) {
                            if (lockedUp) {
                                change.consume()
                                val rel = evaluateFloatingSuggestionChipSwipeRemove(
                                    totalDxPx = totalDx,
                                    totalDyPx = totalDy,
                                    touchSlopPx = touchSlop,
                                    dismissThresholdPx = removeThresholdPx,
                                    released = true
                                )
                                if (rel.action == FloatingSuggestionSwipeAction.DISMISS) {
                                    latestOnRemove(chip)
                                } else {
                                    chipAlpha = 1f
                                    scope.launch { chipOffsetY.animateTo(0f, spring(dampingRatio = 0.82f, stiffness = 520f)) }
                                }
                            }
                            break
                        }
                        totalDx += change.position.x - change.previousPosition.x
                        totalDy += change.position.y - change.previousPosition.y
                        if (!lockedUp) {
                            if (abs(totalDx) > touchSlop && abs(totalDx) >= abs(totalDy)) break
                            if (totalDy > touchSlop && totalDy > abs(totalDx) * 1.4f) break
                            val probe = evaluateFloatingSuggestionChipSwipeRemove(
                                totalDxPx = totalDx,
                                totalDyPx = totalDy,
                                touchSlopPx = touchSlop,
                                dismissThresholdPx = removeThresholdPx,
                                released = false
                            )
                            if (probe.action == FloatingSuggestionSwipeAction.DRAGGING) {
                                lockedUp = true
                                change.consume()
                                chipAlpha = probe.alpha
                                scope.launch { chipOffsetY.snapTo(probe.translationYPx) }
                            }
                        } else {
                            change.consume()
                            val dec = evaluateFloatingSuggestionChipSwipeRemove(
                                totalDxPx = totalDx,
                                totalDyPx = totalDy,
                                touchSlopPx = touchSlop,
                                dismissThresholdPx = removeThresholdPx,
                                released = false
                            )
                            chipAlpha = dec.alpha
                            scope.launch { chipOffsetY.snapTo(dec.translationYPx) }
                        }
                    }
                }
            }
        } else Modifier

        Surface(
            shape = RoundedCornerShape(RokBotRadius.pill),
            color = if (isFilled) colors.blueAccent.copy(alpha = 0.14f) else colors.glassSurface,
            border = BorderStroke(
                1.dp,
                if (isFilled) colors.blueAccent.copy(alpha = 0.6f) else colors.glassStroke
            ),
            modifier = Modifier
                .height(28.dp)
                .widthIn(max = 240.dp)
                .alpha(chipAlpha)
                .graphicsLayer { translationY = chipOffsetY.value }
                .then(chipSwipeUpModifier)
                .rokBotSoftShadow(shapeRadiusDp = 14.dp, blurRadius = 8.dp, alpha = 0.08f)
                .clip(RoundedCornerShape(RokBotRadius.pill))
                .combinedClickable(
                    enabled = interactive,
                    onClick = {
                        if (isFilled) {
                            onUndoFill()
                        } else {
                            onTap(chip)
                        }
                    },
                    onLongClick = {
                        haptics.tick()
                        previewChip = chip
                    },
                    onDoubleClick = {
                        onDirectSend(chip)
                    }
                )
        ) {
            Row(
                modifier = Modifier.padding(horizontal = 11.dp),
                verticalAlignment = Alignment.CenterVertically
            ) {
                val leadingIcon = when {
                    isFilled -> Icons.Rounded.Check
                    chip.kind == SuggestionChipKind.PHRASE -> Icons.Rounded.Bolt
                    chip.kind == SuggestionChipKind.AI -> Icons.Rounded.AutoAwesome
                    chip.kind == SuggestionChipKind.FREQUENT -> Icons.Rounded.History
                    else -> Icons.Rounded.SubdirectoryArrowRight
                }
                Icon(
                    imageVector = leadingIcon,
                    contentDescription = null,
                    tint = if (isFilled || chip.kind == SuggestionChipKind.PHRASE) colors.blueAccent else colors.textMuted,
                    modifier = Modifier.size(13.dp)
                )
                Spacer(Modifier.width(4.dp))
                Text(
                    text = chip.text,
                    color = colors.textPrimary,
                    fontSize = 12.5.sp,
                    lineHeight = 17.sp,
                    fontWeight = FontWeight.Medium,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis
                )
            }
        }
    }

    Row(
        modifier = Modifier
            .fillMaxWidth()
            .height(36.dp)
            .graphicsLayer {
                translationY = dragOffsetY.value
                alpha = dragAlpha
            },
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.SpaceBetween
    ) {
        Row(
            modifier = Modifier
                .weight(1f, fill = false)
                .padding(end = 2.dp)
                .then(swipeDismissModifier)
                .then(if (interactive) Modifier.holdBackSwipeWhileDragging() else Modifier)
                .horizontalScroll(scrollState, enabled = interactive)
                .padding(vertical = 4.dp),
            horizontalArrangement = Arrangement.spacedBy(6.dp),
            verticalAlignment = Alignment.CenterVertically
        ) {
            if (isLoading && chips.isEmpty() && showSkeletonsAfterGrace) {
                listOf(84.dp, 114.dp, 72.dp).forEach { w ->
                    ShimmerBox(modifier = Modifier.width(w).height(28.dp))
                }
            } else {
                chips.forEach { chip -> stripPill(chip) }
                if (!isLocalMatchMode && chips.isNotEmpty()) {
                    val refreshCd = tr("换一批建议", "Refresh suggestions")
                    Row(
                        modifier = Modifier
                            .height(28.dp)
                            .clip(RoundedCornerShape(RokBotRadius.pill))
                            .clickable(enabled = interactive && !isLoading) { onRefresh() }
                            .padding(horizontal = 8.dp)
                            .semantics { contentDescription = refreshCd },
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(4.dp)
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.Refresh,
                            contentDescription = null,
                            tint = colors.textMuted,
                            modifier = Modifier.size(13.dp)
                        )
                        Text(
                            text = tr("换一批", "Refresh"),
                            color = colors.textMuted,
                            fontSize = 11.5.sp,
                            fontWeight = FontWeight.Medium,
                            maxLines = 1
                        )
                    }
                }
            }
        }
        Row(
            horizontalArrangement = Arrangement.spacedBy(2.dp),
            verticalAlignment = Alignment.CenterVertically
        ) {
            if (canUndo) {
                Surface(
                    onClick = { if (interactive) onUndoFill() },
                    enabled = interactive,
                    shape = RoundedCornerShape(RokBotRadius.pill),
                    color = colors.glassSurface,
                    border = BorderStroke(1.dp, colors.glassStroke),
                    modifier = Modifier.height(28.dp)
                ) {
                    Row(
                        modifier = Modifier.padding(horizontal = 8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(3.dp)
                    ) {
                        Icon(
                            imageVector = Icons.AutoMirrored.Rounded.Undo,
                            contentDescription = tr("撤销填入", "Undo fill"),
                            tint = colors.textSecondary,
                            modifier = Modifier.size(13.dp)
                        )
                        Text(
                            text = tr("撤销", "Undo"),
                            color = colors.textSecondary,
                            fontSize = 11.sp,
                            fontWeight = FontWeight.Medium
                        )
                    }
                }
            }
            val dismissCd = tr("关闭建议", "Dismiss suggestions")
            Box(
                modifier = Modifier
                    .size(28.dp)
                    .clip(CircleShape)
                    .clickable(enabled = interactive) {
                        previewChip = null
                        onDismiss()
                    }
                    .semantics { contentDescription = dismissCd },
                contentAlignment = Alignment.Center
            ) {
                Icon(
                    imageVector = Icons.Rounded.Close,
                    contentDescription = null,
                    tint = colors.textMuted.copy(alpha = 0.78f),
                    modifier = Modifier.size(15.dp)
                )
            }
        }
    }
}

@Composable
private fun SuggestionFullPreviewDialog(
    chip: SuggestionChipItem,
    onDismiss: () -> Unit,
    onFill: () -> Unit,
    onDirectSend: () -> Unit,
    onRemove: () -> Unit
) {
    val colors = RokBotPalette
    val kindLabel = when (chip.kind) {
        SuggestionChipKind.PHRASE -> tr("快捷短语 · 点击即发送", "Quick phrase · sends on tap")
        SuggestionChipKind.FREQUENT -> tr("常用回复 · 点击填入编辑", "Frequent · fills input")
        SuggestionChipKind.LOCAL_MATCH -> tr("匹配建议 · 点击填入编辑", "Match · fills input")
        SuggestionChipKind.AI -> tr("智能建议 · 点击填入编辑", "AI suggestion · fills input")
    }
    Dialog(onDismissRequest = onDismiss) {
        Surface(
            shape = RoundedCornerShape(16.dp),
            color = colors.bgCard,
            border = BorderStroke(1.dp, colors.border),
            modifier = Modifier.fillMaxWidth()
        ) {
            Column(
                modifier = Modifier.padding(14.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp)
            ) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    Text(
                        text = kindLabel,
                        color = colors.textMuted,
                        fontSize = 11.5.sp,
                        fontWeight = FontWeight.Medium
                    )
                    Icon(
                        imageVector = Icons.Rounded.Close,
                        contentDescription = tr("关闭预览", "Close preview"),
                        tint = colors.textMuted,
                        modifier = Modifier
                            .size(18.dp)
                            .clickable(onClick = onDismiss)
                    )
                }
                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .heightIn(max = 180.dp)
                        .verticalScroll(rememberScrollState())
                ) {
                    Text(
                        text = chip.text,
                        color = colors.textPrimary,
                        fontSize = 14.sp,
                        lineHeight = 20.sp
                    )
                }
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.End),
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    Surface(
                        onClick = onRemove,
                        shape = RoundedCornerShape(RokBotRadius.pill),
                        color = colors.bgSurface2
                    ) {
                        Text(
                            text = tr("移除", "Remove"),
                            color = colors.textMuted,
                            fontSize = 12.sp,
                            fontWeight = FontWeight.Medium,
                            modifier = Modifier.padding(horizontal = 12.dp, vertical = 7.dp)
                        )
                    }
                    if (chip.kind != SuggestionChipKind.PHRASE) {
                        Surface(
                            onClick = onFill,
                            shape = RoundedCornerShape(RokBotRadius.pill),
                            color = colors.bgSurface2
                        ) {
                            Text(
                                text = tr("填入编辑", "Fill input"),
                                color = colors.textPrimary,
                                fontSize = 12.sp,
                                fontWeight = FontWeight.Medium,
                                modifier = Modifier.padding(horizontal = 12.dp, vertical = 7.dp)
                            )
                        }
                    }
                    Surface(
                        onClick = onDirectSend,
                        shape = RoundedCornerShape(RokBotRadius.pill),
                        color = colors.blueAccent
                    ) {
                        Text(
                            text = tr("立即发送", "Send now"),
                            color = Color.White,
                            fontSize = 12.sp,
                            fontWeight = FontWeight.SemiBold,
                            modifier = Modifier.padding(horizontal = 12.dp, vertical = 7.dp)
                        )
                    }
                }
            }
        }
    }
}

/**
 * Lightweight upward `<select>`-style Suggestions Popover anchored above the composer.
 * Displays full wrapped text with no ellipsis truncation, supports tap-to-fill with Undo,
 * inline direct-send & remove icon buttons, swipe-left per-row removal, and swipe-down
 * header dismissal.
 */
@Composable
private fun SuggestionsSelectPopup(
    chips: List<SuggestionChipItem>,
    isLocalMatchMode: Boolean,
    isLoading: Boolean,
    filledChipText: String? = null,
    canUndo: Boolean = false,
    interactive: Boolean = true,
    onTap: (SuggestionChipItem) -> Unit,
    onDirectSend: (SuggestionChipItem) -> Unit = {},
    onRemove: (SuggestionChipItem) -> Unit = {},
    onUndoFill: () -> Unit = {},
    onRefresh: () -> Unit = {},
    onDismiss: () -> Unit
) {
    val colors = RokBotPalette
    val density = LocalDensity.current
    val scope = rememberCoroutineScope()
    val latestOnDismiss by rememberUpdatedState(onDismiss)
    val latestOnRemove by rememberUpdatedState(onRemove)
    val dragOffsetY = remember { Animatable(0f) }
    var dragAlpha by remember { mutableFloatStateOf(1f) }
    val dismissThresholdPx = with(density) { 22.dp.toPx() }
    val removeThresholdPx = with(density) { 42.dp.toPx() }
    var showSkeletonsAfterGrace by remember(isLoading) { mutableStateOf(false) }
    LaunchedEffect(isLoading) {
        if (isLoading) {
            delay(140L)
            showSkeletonsAfterGrace = true
        } else {
            showSkeletonsAfterGrace = false
        }
    }
    LaunchedEffect(interactive) {
        if (interactive) {
            dragOffsetY.snapTo(0f)
            dragAlpha = 1f
        }
    }

    val headerSwipeDismissModifier = if (interactive) {
        Modifier.pointerInput(dismissThresholdPx) {
            val touchSlop = viewConfiguration.touchSlop
            awaitEachGesture {
                val down = awaitFirstDown(requireUnconsumed = false, pass = PointerEventPass.Initial)
                var totalDx = 0f
                var totalDy = 0f
                var lockedAxis = 0
                var lastDecision = FloatingSuggestionSwipeDecision(
                    action = FloatingSuggestionSwipeAction.NONE,
                    translationYPx = 0f,
                    alpha = 1f
                )
                while (true) {
                    val event = awaitPointerEvent(pass = PointerEventPass.Initial)
                    val change = event.changes.firstOrNull { it.id == down.id } ?: break
                    if (!change.pressed) {
                        if (lockedAxis == 2) {
                            change.consume()
                            val releaseDecision = evaluateFloatingSuggestionSwipeDismiss(
                                totalDxPx = totalDx,
                                totalDyPx = totalDy,
                                touchSlopPx = touchSlop,
                                dismissThresholdPx = dismissThresholdPx,
                                released = true
                            )
                            if (releaseDecision.action == FloatingSuggestionSwipeAction.DISMISS) {
                                latestOnDismiss()
                            } else {
                                dragAlpha = 1f
                                scope.launch {
                                    dragOffsetY.animateTo(0f, spring(dampingRatio = 0.82f, stiffness = 520f))
                                }
                            }
                        }
                        break
                    }
                    totalDx += change.position.x - change.previousPosition.x
                    totalDy += change.position.y - change.previousPosition.y
                    if (lockedAxis == 0) {
                        if (abs(totalDx) > touchSlop && abs(totalDx) >= abs(totalDy)) {
                            lockedAxis = 1
                        } else if (totalDy < -touchSlop && abs(totalDy) > abs(totalDx)) {
                            lockedAxis = 1
                        } else {
                            val probe = evaluateFloatingSuggestionSwipeDismiss(
                                totalDxPx = totalDx,
                                totalDyPx = totalDy,
                                touchSlopPx = touchSlop,
                                dismissThresholdPx = dismissThresholdPx,
                                released = false
                            )
                            if (probe.action == FloatingSuggestionSwipeAction.DRAGGING) {
                                lockedAxis = 2
                                lastDecision = probe
                                change.consume()
                                dragAlpha = probe.alpha
                                scope.launch { dragOffsetY.snapTo(probe.translationYPx) }
                            }
                        }
                    } else if (lockedAxis == 2) {
                        change.consume()
                        val decision = evaluateFloatingSuggestionSwipeDismiss(
                            totalDxPx = totalDx,
                            totalDyPx = totalDy,
                            touchSlopPx = touchSlop,
                            dismissThresholdPx = dismissThresholdPx,
                            released = false
                        )
                        lastDecision = decision
                        dragAlpha = decision.alpha
                        scope.launch { dragOffsetY.snapTo(decision.translationYPx) }
                    }
                }
                if (lockedAxis == 2 && lastDecision.action != FloatingSuggestionSwipeAction.DISMISS && dragOffsetY.value != 0f) {
                    dragAlpha = 1f
                    scope.launch {
                        dragOffsetY.animateTo(0f, spring(dampingRatio = 0.82f, stiffness = 520f))
                    }
                }
            }
        }
    } else Modifier

    Surface(
        shape = RoundedCornerShape(16.dp),
        color = colors.glassSurface,
        border = BorderStroke(1.dp, colors.glassStroke),
        shadowElevation = 0.dp,
        tonalElevation = 0.dp,
        modifier = Modifier
            .fillMaxWidth()
            .padding(bottom = 4.dp)
            .graphicsLayer {
                translationY = dragOffsetY.value
                alpha = dragAlpha
            }
            .rokBotSoftShadow(shapeRadiusDp = 16.dp, blurRadius = 12.dp, alpha = 0.08f)
    ) {
        Column(modifier = Modifier.fillMaxWidth()) {
            // Slim micro-header (swipe down to dismiss)
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .then(headerSwipeDismissModifier)
                    .padding(horizontal = 10.dp, vertical = 5.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween
            ) {
                Text(
                    text = if (isLocalMatchMode) tr("匹配建议", "Matches") else tr("智能建议", "Suggestions"),
                    color = colors.textMuted,
                    fontSize = 11.sp,
                    fontWeight = FontWeight.Medium
                )
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(2.dp)
                ) {
                    if (canUndo) {
                        Row(
                            modifier = Modifier
                                .clip(RoundedCornerShape(6.dp))
                                .clickable(enabled = interactive) { onUndoFill() }
                                .padding(horizontal = 6.dp, vertical = 2.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(3.dp)
                        ) {
                            Icon(
                                imageVector = Icons.AutoMirrored.Rounded.Undo,
                                contentDescription = tr("撤销填入", "Undo fill"),
                                tint = colors.textSecondary,
                                modifier = Modifier.size(13.dp)
                            )
                            Text(
                                text = tr("撤销", "Undo"),
                                color = colors.textSecondary,
                                fontSize = 11.sp,
                                fontWeight = FontWeight.Medium
                            )
                        }
                    }
                    if (!isLocalMatchMode && chips.isNotEmpty()) {
                        val refreshCd = tr("换一批建议", "Refresh suggestions")
                        Box(
                            modifier = Modifier
                                .size(24.dp)
                                .clip(RoundedCornerShape(6.dp))
                                .clickable(enabled = interactive && !isLoading) { onRefresh() }
                                .semantics { contentDescription = refreshCd },
                            contentAlignment = Alignment.Center
                        ) {
                            Icon(
                                imageVector = Icons.Rounded.Refresh,
                                contentDescription = null,
                                tint = colors.textMuted.copy(alpha = if (isLoading) 0.45f else 1f),
                                modifier = Modifier.size(14.dp)
                            )
                        }
                    }
                    val dismissCd = tr("关闭建议", "Dismiss suggestions")
                    Box(
                        modifier = Modifier
                            .size(24.dp)
                            .clip(RoundedCornerShape(6.dp))
                            .clickable(enabled = interactive) { onDismiss() }
                            .semantics { contentDescription = dismissCd },
                        contentAlignment = Alignment.Center
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.Close,
                            contentDescription = null,
                            tint = colors.textMuted,
                            modifier = Modifier.size(14.dp)
                        )
                    }
                }
            }

            HorizontalDivider(thickness = 0.5.dp, color = colors.border.copy(alpha = 0.45f))

            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(max = 220.dp)
                    .verticalScroll(rememberScrollState())
                    .padding(4.dp),
                verticalArrangement = Arrangement.spacedBy(2.dp)
            ) {
                if (isLoading && chips.isEmpty() && showSkeletonsAfterGrace) {
                    listOf(0.76f, 0.58f, 0.84f).forEach { frac ->
                        ShimmerBox(
                            modifier = Modifier
                                .fillMaxWidth(frac)
                                .padding(horizontal = 6.dp, vertical = 2.dp)
                                .height(24.dp)
                        )
                    }
                } else {
                    chips.forEach { chip ->
                        val isFilled = filledChipText == chip.text
                        val rowOffsetX = remember(chip.text) { Animatable(0f) }
                        var rowSwipeAlpha by remember(chip.text) { mutableFloatStateOf(1f) }
                        val rowSwipeModifier = if (interactive) {
                            Modifier.pointerInput(chip.text, removeThresholdPx) {
                                val touchSlop = viewConfiguration.touchSlop
                                awaitEachGesture {
                                    val down = awaitFirstDown(requireUnconsumed = false, pass = PointerEventPass.Initial)
                                    var totalDx = 0f
                                    var totalDy = 0f
                                    var lockedLeft = false
                                    var yielded = false
                                    while (true) {
                                        val ev = awaitPointerEvent(pass = PointerEventPass.Initial)
                                        val ch = ev.changes.firstOrNull { it.id == down.id } ?: break
                                        if (!ch.pressed) {
                                            if (lockedLeft) {
                                                ch.consume()
                                                val rel = evaluateSuggestionRowSwipeRemove(
                                                    totalDxPx = totalDx,
                                                    totalDyPx = totalDy,
                                                    touchSlopPx = touchSlop,
                                                    removeThresholdPx = removeThresholdPx,
                                                    released = true
                                                )
                                                if (rel.action == FloatingSuggestionSwipeAction.DISMISS) {
                                                    latestOnRemove(chip)
                                                } else {
                                                    rowSwipeAlpha = 1f
                                                    scope.launch {
                                                        rowOffsetX.animateTo(0f, spring(dampingRatio = 0.82f, stiffness = 520f))
                                                    }
                                                }
                                            }
                                            break
                                        }
                                        totalDx += ch.position.x - ch.previousPosition.x
                                        totalDy += ch.position.y - ch.previousPosition.y
                                        if (!lockedLeft && !yielded) {
                                            if (abs(totalDy) > touchSlop && abs(totalDy) >= abs(totalDx)) {
                                                yielded = true
                                            } else if (totalDx > touchSlop && totalDx > abs(totalDy)) {
                                                yielded = true
                                            } else {
                                                val probe = evaluateSuggestionRowSwipeRemove(
                                                    totalDxPx = totalDx,
                                                    totalDyPx = totalDy,
                                                    touchSlopPx = touchSlop,
                                                    removeThresholdPx = removeThresholdPx,
                                                    released = false
                                                )
                                                if (probe.action == FloatingSuggestionSwipeAction.DRAGGING) {
                                                    lockedLeft = true
                                                    ch.consume()
                                                    rowSwipeAlpha = probe.alpha
                                                    scope.launch { rowOffsetX.snapTo(probe.translationXPx) }
                                                }
                                            }
                                        } else if (lockedLeft) {
                                            ch.consume()
                                            val dec = evaluateSuggestionRowSwipeRemove(
                                                totalDxPx = totalDx,
                                                totalDyPx = totalDy,
                                                touchSlopPx = touchSlop,
                                                removeThresholdPx = removeThresholdPx,
                                                released = false
                                            )
                                            rowSwipeAlpha = dec.alpha
                                            scope.launch { rowOffsetX.snapTo(dec.translationXPx) }
                                        }
                                    }
                                }
                            }
                        } else Modifier

                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .alpha(rowSwipeAlpha)
                                .graphicsLayer { translationX = rowOffsetX.value }
                                .then(rowSwipeModifier)
                                .clip(RoundedCornerShape(10.dp))
                                .background(
                                    if (isFilled) colors.blueAccent.copy(alpha = 0.12f)
                                    else Color.Transparent
                                )
                                .clickable(enabled = interactive) { onTap(chip) }
                                .padding(start = 8.dp, end = 4.dp, top = 7.dp, bottom = 7.dp),
                            verticalAlignment = Alignment.Top,
                            horizontalArrangement = Arrangement.spacedBy(6.dp)
                        ) {
                            val leadingIcon = when {
                                isFilled -> Icons.Rounded.Check
                                chip.kind == SuggestionChipKind.PHRASE -> Icons.Rounded.Bolt
                                chip.kind == SuggestionChipKind.AI -> Icons.Rounded.AutoAwesome
                                chip.kind == SuggestionChipKind.FREQUENT -> Icons.Rounded.History
                                else -> Icons.Rounded.SubdirectoryArrowRight
                            }
                            Icon(
                                imageVector = leadingIcon,
                                contentDescription = null,
                                tint = when {
                                    isFilled || chip.kind == SuggestionChipKind.PHRASE -> colors.blueAccent
                                    else -> colors.textMuted
                                },
                                modifier = Modifier
                                    .padding(top = 2.dp)
                                    .size(14.dp)
                            )
                            Text(
                                text = chip.text,
                                color = colors.textPrimary,
                                fontSize = 13.sp,
                                lineHeight = 18.sp,
                                fontWeight = if (isFilled) FontWeight.Medium else FontWeight.Normal,
                                maxLines = Int.MAX_VALUE,
                                modifier = Modifier.weight(1f)
                            )
                            val sendCd = tr("直接发送", "Send directly")
                            val removeCd = tr("移除此建议", "Remove suggestion")
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(1.dp)
                            ) {
                                if (chip.kind != SuggestionChipKind.PHRASE) {
                                    Box(
                                        modifier = Modifier
                                            .size(26.dp)
                                            .clip(RoundedCornerShape(6.dp))
                                            .clickable(enabled = interactive) { onDirectSend(chip) }
                                            .semantics { contentDescription = sendCd },
                                        contentAlignment = Alignment.Center
                                    ) {
                                        Icon(
                                            imageVector = Icons.Rounded.ArrowUpward,
                                            contentDescription = null,
                                            tint = colors.textMuted.copy(alpha = 0.72f),
                                            modifier = Modifier.size(14.dp)
                                        )
                                    }
                                }
                                Box(
                                    modifier = Modifier
                                        .size(26.dp)
                                        .clip(RoundedCornerShape(6.dp))
                                        .clickable(enabled = interactive) { onRemove(chip) }
                                        .semantics { contentDescription = removeCd },
                                    contentAlignment = Alignment.Center
                                ) {
                                    Icon(
                                        imageVector = Icons.Rounded.Close,
                                        contentDescription = null,
                                        tint = colors.textMuted.copy(alpha = 0.65f),
                                        modifier = Modifier.size(13.dp)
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
                    if (out.size() - lastSnapBytes >= 16_000 && now - lastSnapMs >= 900L) {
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
    val botTint = LocalBotTint.current
    val cleanedExcerpt = remember(quote.excerpt) {
        TranscriptNormalizer.stripMarkdownForPreview(quote.excerpt).ifBlank { quote.excerpt }
    }
    val quoteText = remember(quote.authorName, cleanedExcerpt, colors.textSecondary, colors.textMuted) {
        buildAnnotatedString {
            val author = quote.authorName?.takeIf { it.isNotBlank() }
            if (author != null) {
                withStyle(SpanStyle(color = colors.textSecondary, fontWeight = FontWeight.Medium)) {
                    append("$author: ")
                }
            }
            withStyle(SpanStyle(color = colors.textMuted)) {
                append(cleanedExcerpt)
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
                tint = if (botTint.enabled) botTint.strong else colors.textMuted,
                modifier = Modifier.size(12.dp)
            )
            Spacer(Modifier.width(5.dp))
            Text(
                text = quoteText,
                fontSize = 12.sp,
                lineHeight = 16.sp,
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
