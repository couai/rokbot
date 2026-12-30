package dev.rokbot.app.ui.chat

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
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
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.rokbot.app.data.model.SearchConversationHit
import dev.rokbot.app.data.repo.NormalizedChatItem
import dev.rokbot.app.ui.components.LocalBotTint
import dev.rokbot.app.ui.components.rememberRokBotHaptics
import dev.rokbot.app.ui.components.rokBotSoftShadow
import dev.rokbot.app.ui.theme.RokBotPalette
import dev.rokbot.app.ui.theme.tr
import dev.rokbot.design.tokens.RokBotRadius
import dev.rokbot.design.tokens.RokBotSize
import dev.rokbot.design.tokens.glassStroke
import dev.rokbot.design.tokens.glassSurface

/**
 * Shared highlight state for inline in-chat search (`ChatFindBar`).
 * Consumed by `MessageRenderers` and `RokBotMarkdown` to paint soft-yellow highlights on every
 * match and a strong high-contrast yellow pill on the currently stepped occurrence.
 */
@Immutable
data class ChatFindHighlights(
    val query: String = "",
    val activeEntryId: String? = null,
    val activeOccurrenceIndex: Int = 0
)

val LocalChatFindHighlights = compositionLocalOf { ChatFindHighlights() }

/** A single navigable search match (either from loaded local items or older remote history). */
@Immutable
data class ChatFindMatch(
    val entryId: String,
    val occurrenceInEntry: Int = 0,
    val seq: Long = 0L,
    val timestampMs: Long = 0L,
    val isRemoteOlder: Boolean = false
)

/**
 * Scans loaded transcript items (newest-first to match stepping down/up intuitively) and merges
 * any additional hits returned from `searchConversation` that live in older unloaded pages.
 */
fun buildChatFindMatches(
    query: String,
    normalizedItems: List<NormalizedChatItem>,
    remoteHits: List<SearchConversationHit>
): List<ChatFindMatch> {
    val q = query.trim()
    if (q.isEmpty()) return emptyList()

    val out = mutableListOf<ChatFindMatch>()
    val localEntryIds = HashSet<String>(normalizedItems.size)

    // Chronological order (oldest -> newest), then reverse so index 0 is the most recent match
    val localMatches = mutableListOf<ChatFindMatch>()
    for (item in normalizedItems) {
        localEntryIds.add(item.entryId)
        val text = extractSearchableText(item)
        if (text.isBlank()) continue
        var start = 0
        var occ = 0
        while (start < text.length) {
            val idx = text.indexOf(q, startIndex = start, ignoreCase = true)
            if (idx < 0) break
            localMatches.add(
                ChatFindMatch(
                    entryId = item.entryId,
                    occurrenceInEntry = occ,
                    seq = item.seq,
                    timestampMs = item.timestampMs,
                    isRemoteOlder = false
                )
            )
            occ++
            start = idx + q.length.coerceAtLeast(1)
        }
    }

    // Newest local matches first so index 0 is closest to bottom of chat
    out.addAll(localMatches.asReversed())

    // Append older remote hits not yet present in loaded transcript
    val seenRemote = HashSet<String>()
    for (hit in remoteHits) {
        if (hit.entryId.isBlank() || hit.entryId in localEntryIds) continue
        if (!seenRemote.add(hit.entryId)) continue
        out.add(
            ChatFindMatch(
                entryId = hit.entryId,
                occurrenceInEntry = 0,
                seq = hit.seq ?: 0L,
                timestampMs = hit.effectiveTimestampMs,
                isRemoteOlder = true
            )
        )
    }
    return out
}

private fun extractSearchableText(item: NormalizedChatItem): String = when (item) {
    is NormalizedChatItem.MessageBubble -> {
        val captions = item.attachments.mapNotNull { it.caption?.trim()?.takeIf { c -> c.isNotEmpty() } }
        when {
            captions.isEmpty() -> item.content
            item.content.isBlank() -> captions.joinToString("\n")
            else -> (listOf(item.content) + captions).joinToString("\n")
        }
    }
    is NormalizedChatItem.ReasoningCard -> item.text
    is NormalizedChatItem.ApprovalCard -> listOfNotNull(item.title, item.subtitle, item.detail).joinToString("\n")
    is NormalizedChatItem.FormCard -> item.prompt
    is NormalizedChatItem.UserAttachmentTile -> item.fileName
    is NormalizedChatItem.VoiceCallReceipt -> buildString {
        if (!item.summary.isNullOrBlank()) append(item.summary).append('\n')
        item.turns.forEach { append(it.text).append('\n') }
    }
    else -> ""
}

/**
 * Applies inline yellow search highlight spans on top of an existing [AnnotatedString].
 */
fun applyFindHighlights(
    base: AnnotatedString,
    query: String,
    isActiveEntry: Boolean,
    activeOccurrenceIndex: Int
): AnnotatedString {
    val q = query.trim()
    if (q.isEmpty() || base.text.isEmpty()) return base
    val text = base.text
    var firstIdx = text.indexOf(q, ignoreCase = true)
    if (firstIdx < 0) return base

    val softBg = Color(0x55FACC15)
    val strongBg = Color(0xFFFACC15)
    val strongInk = Color(0xFF111111)

    return buildAnnotatedString {
        append(base)
        var start = 0
        var occ = 0
        while (start < text.length) {
            val idx = text.indexOf(q, startIndex = start, ignoreCase = true)
            if (idx < 0) break
            val end = (idx + q.length).coerceAtMost(text.length)
            val isCurrent = isActiveEntry && occ == activeOccurrenceIndex
            addStyle(
                style = if (isCurrent) {
                    SpanStyle(background = strongBg, color = strongInk, fontWeight = FontWeight.SemiBold)
                } else {
                    SpanStyle(background = softBg)
                },
                start = idx,
                end = end
            )
            occ++
            start = idx + q.length.coerceAtLeast(1)
        }
    }
}

/**
 * Top-docked inline find bar replacing the old obscuring `SearchInChatSheet` modal.
 * Keeps the transcript 100% visible and interactive while stepping through matches (`1 / N`).
 */
@Composable
fun ChatFindBar(
    query: String,
    onQueryChange: (String) -> Unit,
    currentIndex: Int,
    totalMatches: Int,
    isSearchingOlder: Boolean,
    onStepPrevious: () -> Unit, // ↑ older match
    onStepNext: () -> Unit,     // ↓ newer match
    onClose: () -> Unit,
    modifier: Modifier = Modifier
) {
    val colors = RokBotPalette
    val botTint = LocalBotTint.current
    val haptics = rememberRokBotHaptics()
    val focusRequester = remember { FocusRequester() }

    LaunchedEffect(Unit) {
        runCatching { focusRequester.requestFocus() }
    }

    Surface(
        color = colors.glassSurface,
        border = BorderStroke(1.dp, colors.glassStroke),
        shadowElevation = 0.dp,
        tonalElevation = 0.dp,
        modifier = modifier
            .fillMaxWidth()
            .rokBotSoftShadow(shapeRadiusDp = 0.dp, offsetY = 2.dp, blurRadius = 12.dp, alpha = 0.05f)
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 10.dp, vertical = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp)
        ) {
            // Pill search field
            Surface(
                shape = RoundedCornerShape(RokBotRadius.pill),
                color = colors.bgCard,
                border = BorderStroke(RokBotSize.border, colors.border),
                modifier = Modifier
                    .weight(1f)
                    .height(38.dp)
            ) {
                Row(
                    modifier = Modifier
                        .fillMaxSize()
                        .padding(horizontal = 10.dp),
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    Icon(
                        imageVector = Icons.Rounded.Search,
                        contentDescription = null,
                        tint = colors.textMuted,
                        modifier = Modifier.size(18.dp)
                    )
                    Spacer(Modifier.width(6.dp))
                    Box(
                        modifier = Modifier.weight(1f),
                        contentAlignment = Alignment.CenterStart
                    ) {
                        if (query.isEmpty()) {
                            Text(
                                text = tr("查找聊天记录…", "Find in chat…"),
                                color = colors.textMuted,
                                fontSize = 14.sp,
                                maxLines = 1
                            )
                        }
                        BasicTextField(
                            value = query,
                            onValueChange = onQueryChange,
                            singleLine = true,
                            textStyle = TextStyle(
                                color = colors.textPrimary,
                                fontSize = 14.sp
                            ),
                            cursorBrush = SolidColor(if (botTint.enabled) botTint.strong else colors.blueAccent),
                            keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search),
                            keyboardActions = KeyboardActions(onSearch = {
                                if (totalMatches > 0) {
                                    haptics.tick()
                                    onStepPrevious()
                                }
                            }),
                            modifier = Modifier
                                .fillMaxWidth()
                                .focusRequester(focusRequester)
                                .onPreviewKeyEvent { ev ->
                                    if (ev.type == KeyEventType.KeyDown && ev.key == Key.Escape) {
                                        haptics.tick()
                                        onClose()
                                        true
                                    } else {
                                        false
                                    }
                                }
                        )
                    }

                    if (isSearchingOlder) {
                        Spacer(Modifier.width(4.dp))
                        CircularProgressIndicator(
                            modifier = Modifier.size(14.dp),
                            strokeWidth = 1.8.dp,
                            color = colors.textMuted
                        )
                    }

                    if (query.isNotBlank()) {
                        Spacer(Modifier.width(6.dp))
                        val ordinal = if (totalMatches > 0) currentIndex + 1 else 0
                        Text(
                            text = "$ordinal / $totalMatches",
                            color = if (totalMatches == 0 && !isSearchingOlder) colors.danger else colors.textMuted,
                            fontSize = 12.sp,
                            fontWeight = FontWeight.Medium,
                            style = TextStyle(fontFeatureSettings = "tnum")
                        )
                        Spacer(Modifier.width(4.dp))
                        Box(
                            modifier = Modifier
                                .size(20.dp)
                                .clip(CircleShape)
                                .background(colors.bgSurface2)
                                .clickable { onQueryChange("") },
                            contentAlignment = Alignment.Center
                        ) {
                            Icon(
                                imageVector = Icons.Rounded.Close,
                                contentDescription = tr("清除", "Clear"),
                                tint = colors.textSecondary,
                                modifier = Modifier.size(13.dp)
                            )
                        }
                    }
                }
            }

            // Up (older match) & Down (newer match) steppers
            val canStep = totalMatches > 0
            Surface(
                onClick = {
                    if (canStep) {
                        haptics.tick()
                        onStepPrevious()
                    }
                },
                enabled = canStep,
                shape = CircleShape,
                color = colors.bgCard,
                border = BorderStroke(RokBotSize.border, colors.border),
                modifier = Modifier.size(34.dp)
            ) {
                Box(contentAlignment = Alignment.Center) {
                    Icon(
                        imageVector = Icons.Rounded.KeyboardArrowUp,
                        contentDescription = tr("上一条匹配", "Previous match"),
                        tint = if (canStep) colors.textPrimary else colors.textMuted.copy(alpha = 0.4f),
                        modifier = Modifier.size(20.dp)
                    )
                }
            }

            Surface(
                onClick = {
                    if (canStep) {
                        haptics.tick()
                        onStepNext()
                    }
                },
                enabled = canStep,
                shape = CircleShape,
                color = colors.bgCard,
                border = BorderStroke(RokBotSize.border, colors.border),
                modifier = Modifier.size(34.dp)
            ) {
                Box(contentAlignment = Alignment.Center) {
                    Icon(
                        imageVector = Icons.Rounded.KeyboardArrowDown,
                        contentDescription = tr("下一条匹配", "Next match"),
                        tint = if (canStep) colors.textPrimary else colors.textMuted.copy(alpha = 0.4f),
                        modifier = Modifier.size(20.dp)
                    )
                }
            }

            // Done button
            TextButton(
                onClick = {
                    haptics.tick()
                    onClose()
                },
                contentPadding = PaddingValues(horizontal = 8.dp, vertical = 0.dp),
                modifier = Modifier.height(34.dp)
            ) {
                Text(
                    text = tr("完成", "Done"),
                    color = if (botTint.enabled) botTint.strong else colors.blueAccent,
                    fontSize = 14.sp,
                    fontWeight = FontWeight.SemiBold
                )
            }
        }
    }
}
