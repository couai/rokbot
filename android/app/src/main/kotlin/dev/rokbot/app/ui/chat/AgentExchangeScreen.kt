package dev.rokbot.app.ui.chat

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.KeyboardArrowLeft
import androidx.compose.material.icons.rounded.Lock
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.zIndex
import kotlinx.coroutines.launch
import dev.rokbot.app.data.model.AgentSummary
import dev.rokbot.app.data.repo.AgentExchangeMessage
import dev.rokbot.app.data.repo.ChatRepository
import dev.rokbot.app.data.repo.TranscriptNormalizer
import dev.rokbot.app.ui.components.AgentAvatar
import dev.rokbot.app.ui.components.LocalIsBackSwipePreview
import dev.rokbot.app.ui.components.RouteScrollRegistry
import dev.rokbot.app.ui.components.RokBotLivingAvatar
import dev.rokbot.app.ui.components.RokBotHaptics
import dev.rokbot.app.ui.theme.LocalIsChinese
import dev.rokbot.app.ui.theme.RokBotPalette
import dev.rokbot.app.ui.theme.tr
import dev.rokbot.app.ui.theme.TimeFormatter

private const val EXCHANGE_GROUP_WINDOW_MS = 5 * 60 * 1000L

private sealed interface ExchangeRow {
    val key: String

    data class TimestampDivider(
        override val key: String,
        val label: String
    ) : ExchangeRow

    data class MessageRow(
        override val key: String,
        val message: AgentExchangeMessage,
        val isRunStart: Boolean,
        val isRunEnd: Boolean
    ) : ExchangeRow
}

/**
 * Full-screen read-only Bot-to-Bot exchange screen matching the original APK `ThreadScreen`
 * (Screenshot 3):
 * - Floating circular `<` back button (46dp) + floating overlapping dual-avatar glass pill
 *   `[self 30dp][peer 30dp]` (overlap -11dp, no text inside pill).
 * - ALL messages (both self and peer) rendered as left-aligned grey bubbles with bottom-left
 *   20dp sender avatar and 12sp sender name above the first bubble of each consecutive author run.
 * - Centered timestamp dividers (5 min gap).
 * - Centered floating bottom frosted pill `🔒 只读` (40dp height, 13dp lock icon).
 */
@Composable
fun AgentExchangeScreen(
    agentId: String,
    peerAgentId: String,
    peerName: String,
    repository: ChatRepository,
    gatewayUrl: String?,
    onBack: () -> Unit,
    onOpenPeerChat: ((String) -> Unit)? = null,
    scrollRegistry: RouteScrollRegistry? = null
) {
    val homeState by repository.homeState.collectAsState()
    val colors = RokBotPalette
    val isZh = LocalIsChinese.current
    val isBackSwipePreview = LocalIsBackSwipePreview.current
    val hostView = androidx.compose.ui.platform.LocalView.current
    val scope = rememberCoroutineScope()
    val density = LocalDensity.current
    val jumpThresholdPx = remember(density) { with(density) { 320.dp.toPx() } }
    val timeZone = homeState.hostSettings.userTimeZone.takeIf { homeState.hostSettings.userTimeZoneOverride }
    val scrollKey = "exchange:$agentId:$peerAgentId"

    val selfAgent = remember(homeState.agents, agentId) {
        homeState.agents.find { it.id == agentId }
    }
    val peerAgent = remember(homeState.agents, peerAgentId, peerName) {
        homeState.agents.find { it.id == peerAgentId || (peerName.isNotBlank() && it.name == peerName) }
    }
    val displaySelfName = selfAgent?.name?.takeIf { it.isNotBlank() } ?: agentId
    val displayPeerName = peerAgent?.name?.takeIf { it.isNotBlank() } ?: peerName.ifBlank { peerAgentId }

    val limitSteps = remember { listOf(50, 150, 300) }
    var limitStep by remember(agentId, peerAgentId) { mutableIntStateOf(0) }
    val activeLimit = limitSteps.getOrElse(limitStep) { 300 }

    val initialMessages = remember(agentId, peerAgentId) {
        val cachedExchange = repository.getCachedAgentExchange(agentId, peerAgentId)
        if (cachedExchange.isNotEmpty()) {
            cachedExchange
        } else {
            val cachedTranscript = repository.getCachedTranscriptEntries(agentId)
            val localEntries = TranscriptNormalizer.filterAgentExchangeEntries(
                entries = cachedTranscript,
                selfAgentId = agentId,
                peerAgentId = peerAgentId,
                peerName = displayPeerName
            )
            TranscriptNormalizer.extractAgentExchangeMessages(
                entries = localEntries,
                selfAgentId = agentId,
                selfAgentName = displaySelfName,
                peerAgentId = peerAgentId,
                peerName = displayPeerName,
                allAgents = homeState.agents
            )
        }
    }

    var messages by remember(agentId, peerAgentId) { mutableStateOf(initialMessages) }
    var isLoading by remember(agentId, peerAgentId) { mutableStateOf(initialMessages.isEmpty()) }
    var errorMsg by remember(agentId, peerAgentId) { mutableStateOf<String?>(null) }
    var hasMoreServer by remember(agentId, peerAgentId) { mutableStateOf(false) }

    LaunchedEffect(agentId, peerAgentId, activeLimit, isBackSwipePreview) {
        if (isBackSwipePreview) return@LaunchedEffect
        if (messages.isEmpty()) {
            isLoading = true
        }
        errorMsg = null
        runCatching {
            repository.api.getAgentExchange(
                agentId = agentId,
                peerAgentId = peerAgentId,
                limit = activeLimit
            )
        }.onSuccess { remoteEntries ->
            val parsed = TranscriptNormalizer.extractAgentExchangeMessages(
                entries = remoteEntries,
                selfAgentId = agentId,
                selfAgentName = displaySelfName,
                peerAgentId = peerAgentId,
                peerName = displayPeerName,
                allAgents = homeState.agents
            )
            if (parsed.isNotEmpty()) {
                if (parsed != messages) {
                    messages = parsed
                }
                repository.putCachedAgentExchange(agentId, peerAgentId, parsed)
            } else if (messages.isEmpty()) {
                messages = emptyList()
            }
            hasMoreServer = remoteEntries.size >= activeLimit && limitStep < limitSteps.lastIndex
        }.onFailure { err ->
            if (messages.isEmpty()) {
                errorMsg = err.message ?: if (isZh) "加载协作记录失败" else "Failed to load exchange"
            }
        }
        isLoading = false
    }

    val rows = remember(messages, isZh, timeZone) {
        val out = mutableListOf<ExchangeRow>()
        var lastTs = 0L
        for (i in messages.indices) {
            val m = messages[i]
            val prev = messages.getOrNull(i - 1)
            val next = messages.getOrNull(i + 1)

            val showTimestamp = m.timestampMs > 0L &&
                (lastTs <= 0L || m.timestampMs - lastTs > EXCHANGE_GROUP_WINDOW_MS)
            if (showTimestamp) {
                out.add(
                    ExchangeRow.TimestampDivider(
                        key = "ts_${m.id}_$i",
                        label = TimeFormatter.formatSeparatorTimestamp(m.timestampMs, isZh, timeZone)
                    )
                )
            }
            if (m.timestampMs > 0L) {
                lastTs = m.timestampMs
            }

            val sameAsPrev = prev != null &&
                !showTimestamp &&
                prev.senderId == m.senderId &&
                (m.timestampMs <= 0L || prev.timestampMs <= 0L || (m.timestampMs - prev.timestampMs) in 0L..EXCHANGE_GROUP_WINDOW_MS)

            val nextShowsTimestamp = next != null &&
                next.timestampMs > 0L &&
                m.timestampMs > 0L &&
                next.timestampMs - m.timestampMs > EXCHANGE_GROUP_WINDOW_MS

            val sameAsNext = next != null &&
                !nextShowsTimestamp &&
                next.senderId == m.senderId &&
                (next.timestampMs <= 0L || m.timestampMs <= 0L || (next.timestampMs - m.timestampMs) in 0L..EXCHANGE_GROUP_WINDOW_MS)

            out.add(
                ExchangeRow.MessageRow(
                    key = "msg_${m.id}_$i",
                    message = m,
                    isRunStart = !sameAsPrev,
                    isRunEnd = !sameAsNext
                )
            )
        }
        out
    }

    val savedListPos = remember(scrollKey, scrollRegistry) {
        scrollRegistry?.getListPosition(scrollKey) ?: (0 to 0)
    }
    val listState = rememberLazyListState(
        initialFirstVisibleItemIndex = savedListPos.first,
        initialFirstVisibleItemScrollOffset = savedListPos.second
    )
    var didRestoreScroll by remember(scrollKey) { mutableStateOf(savedListPos.first > 0 || savedListPos.second > 0) }
    LaunchedEffect(listState, scrollRegistry, scrollKey, isBackSwipePreview) {
        if (!isBackSwipePreview && scrollRegistry != null) {
            snapshotFlow { listState.firstVisibleItemIndex to listState.firstVisibleItemScrollOffset }
                .collect { (idx, off) -> scrollRegistry.setListPosition(scrollKey, idx, off) }
        }
    }
    DisposableEffect(listState, scrollRegistry, scrollKey, isBackSwipePreview) {
        onDispose {
            if (!isBackSwipePreview && scrollRegistry != null) {
                scrollRegistry.setListPosition(scrollKey, listState.firstVisibleItemIndex, listState.firstVisibleItemScrollOffset)
            }
        }
    }
    LaunchedEffect(rows.size, hasMoreServer) {
        if (!didRestoreScroll && rows.isNotEmpty() && limitStep == 0) {
            val tailIndex = (if (hasMoreServer) 1 else 0) + rows.size
            listState.scrollToItem(tailIndex)
            didRestoreScroll = true
        }
    }

    val showJumpToBottom by remember(listState, jumpThresholdPx) {
        derivedStateOf {
            val layout = listState.layoutInfo
            val lastVisible = layout.visibleItemsInfo.lastOrNull()
            val avgSize = if (layout.visibleItemsInfo.isNotEmpty()) {
                layout.visibleItemsInfo.sumOf { it.size }.toFloat() / layout.visibleItemsInfo.size
            } else {
                0f
            }
            ChatTranscriptLayoutRules.isForwardListScrolledPastBottomThreshold(
                canScrollForward = listState.canScrollForward,
                totalItemsCount = layout.totalItemsCount,
                lastVisibleIndex = lastVisible?.index ?: -1,
                lastVisibleBottomOffset = if (lastVisible != null) lastVisible.offset + lastVisible.size else 0,
                viewportEndContentOffset = layout.viewportEndOffset - layout.afterContentPadding,
                averageVisibleItemSizePx = avgSize,
                thresholdPx = jumpThresholdPx,
                hasTailAnchor = true
            )
        }
    }

    Box(
        modifier = Modifier
            .fillMaxSize()
            .background(colors.bgPaper)
    ) {
        // Scrollable transcript list
        when {
            isLoading && rows.isEmpty() -> {
                Box(
                    modifier = Modifier.fillMaxSize(),
                    contentAlignment = Alignment.Center
                ) {
                    CircularProgressIndicator(
                        modifier = Modifier.size(28.dp),
                        color = colors.textSecondary,
                        strokeWidth = 2.5.dp
                    )
                }
            }
            errorMsg != null && rows.isEmpty() -> {
                Box(
                    modifier = Modifier
                        .fillMaxSize()
                        .padding(horizontal = 24.dp),
                    contentAlignment = Alignment.Center
                ) {
                    Text(
                        text = errorMsg.orEmpty(),
                        color = colors.textSecondary,
                        fontSize = 14.sp
                    )
                }
            }
            rows.isEmpty() -> {
                Box(
                    modifier = Modifier.fillMaxSize(),
                    contentAlignment = Alignment.Center
                ) {
                    Text(
                        text = tr("暂无协作对话记录", "No messages yet"),
                        color = colors.textMuted,
                        fontSize = 14.sp
                    )
                }
            }
            else -> {
                LazyColumn(
                    state = listState,
                    modifier = Modifier.fillMaxSize(),
                    contentPadding = PaddingValues(
                        top = 92.dp,
                        bottom = 96.dp,
                        start = 14.dp,
                        end = 14.dp
                    ),
                    verticalArrangement = Arrangement.spacedBy(0.dp)
                ) {
                    if (hasMoreServer) {
                        item(key = "show_earlier") {
                            Box(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .padding(bottom = 12.dp),
                                contentAlignment = Alignment.Center
                            ) {
                                Surface(
                                    shape = CircleShape,
                                    color = colors.assistantBubble,
                                    modifier = Modifier.clickable {
                                        limitStep = (limitStep + 1).coerceAtMost(limitSteps.lastIndex)
                                    }
                                ) {
                                    Text(
                                        text = tr("显示更早消息", "Show earlier"),
                                        color = colors.textSecondary,
                                        fontSize = 12.sp,
                                        fontWeight = FontWeight.Medium,
                                        modifier = Modifier.padding(horizontal = 14.dp, vertical = 6.dp)
                                    )
                                }
                            }
                        }
                    }

                    itemsIndexed(
                        items = rows,
                        key = { _, row -> row.key }
                    ) { _, row ->
                        when (row) {
                            is ExchangeRow.TimestampDivider -> {
                                Box(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .padding(top = 18.dp, bottom = 12.dp),
                                    contentAlignment = Alignment.Center
                                ) {
                                    Text(
                                        text = row.label,
                                        color = colors.textMuted,
                                        fontSize = 12.sp,
                                        style = TextStyle(fontFeatureSettings = "tnum")
                                    )
                                }
                            }

                            is ExchangeRow.MessageRow -> {
                                val m = row.message
                                val senderBot: AgentSummary? = if (m.isFromPeer) peerAgent else selfAgent
                                val senderFallbackId = if (m.isFromPeer) peerAgentId else agentId
                                val senderName = m.senderName.ifBlank {
                                    if (m.isFromPeer) displayPeerName else displaySelfName
                                }
                                Column(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .padding(
                                            top = if (row.isRunStart) 10.dp else 3.dp,
                                            bottom = if (row.isRunEnd) 2.dp else 0.dp
                                        ),
                                    horizontalAlignment = Alignment.Start
                                ) {
                                    if (row.isRunStart) {
                                        Text(
                                            text = senderName,
                                            color = colors.textSecondary,
                                            fontSize = 12.sp,
                                            fontWeight = FontWeight.Normal,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis,
                                            modifier = Modifier.padding(start = 30.dp, bottom = 4.dp)
                                        )
                                    }

                                    Row(
                                        verticalAlignment = Alignment.Bottom,
                                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                                        modifier = Modifier.fillMaxWidth()
                                    ) {
                                        if (row.isRunEnd) {
                                            if (senderBot != null) {
                                                AgentAvatar(
                                                    agent = senderBot,
                                                    allAgents = homeState.agents,
                                                    gatewayUrl = gatewayUrl,
                                                    size = 20.dp,
                                                    showRunningDot = false
                                                )
                                            } else {
                                                RokBotLivingAvatar(id = senderFallbackId, size = 20.dp)
                                            }
                                        } else {
                                            Spacer(modifier = Modifier.width(20.dp))
                                        }

                                        Box(
                                            modifier = Modifier
                                                .widthIn(max = 310.dp)
                                                .clip(RoundedCornerShape(18.dp))
                                                .background(colors.assistantBubble)
                                                .padding(horizontal = 14.dp, vertical = 10.dp)
                                        ) {
                                            RokBotMarkdown(
                                                content = m.content,
                                                textColor = colors.assistantBubbleText,
                                                isStreaming = false,
                                                entryId = m.id,
                                                allAgents = homeState.agents,
                                                gatewayUrl = gatewayUrl
                                            )
                                        }
                                    }
                                }
                            }
                        }
                    }

                    item(key = "exchange_tail_anchor") {
                        Spacer(Modifier.height(1.dp))
                    }
                }
            }
        }

        // Floating top chrome: circular `<` back button + overlapping dual-avatar pill (no text)
        Row(
            modifier = Modifier
                .align(Alignment.TopStart)
                .statusBarsPadding()
                .padding(horizontal = 16.dp, vertical = 10.dp)
                .zIndex(10f),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp)
        ) {
            Surface(
                modifier = Modifier
                    .size(46.dp)
                    .shadow(elevation = 6.dp, shape = CircleShape, ambientColor = Color.Black.copy(alpha = 0.08f), spotColor = Color.Black.copy(alpha = 0.12f))
                    .clip(CircleShape)
                    .clickable {
                        RokBotHaptics.tick(hostView)
                        onBack()
                    },
                shape = CircleShape,
                color = colors.bgCard.copy(alpha = 0.94f),
                border = BorderStroke(0.5.dp, colors.border.copy(alpha = 0.5f))
            ) {
                Box(contentAlignment = Alignment.Center) {
                    Icon(
                        imageVector = Icons.AutoMirrored.Rounded.KeyboardArrowLeft,
                        contentDescription = tr("返回", "Back"),
                        tint = colors.textPrimary,
                        modifier = Modifier.size(26.dp)
                    )
                }
            }

            Surface(
                modifier = Modifier
                    .height(46.dp)
                    .shadow(elevation = 6.dp, shape = CircleShape, ambientColor = Color.Black.copy(alpha = 0.08f), spotColor = Color.Black.copy(alpha = 0.12f))
                    .clip(CircleShape)
                    .then(
                        if (onOpenPeerChat != null) {
                            Modifier.clickable {
                                RokBotHaptics.tick(hostView)
                                onOpenPeerChat(peerAgentId)
                            }
                        } else {
                            Modifier
                        }
                    ),
                shape = CircleShape,
                color = colors.bgCard.copy(alpha = 0.94f),
                border = BorderStroke(0.5.dp, colors.border.copy(alpha = 0.5f))
            ) {
                Box(
                    modifier = Modifier.padding(horizontal = 10.dp),
                    contentAlignment = Alignment.Center
                ) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy((-11).dp)
                    ) {
                        if (selfAgent != null) {
                            AgentAvatar(
                                agent = selfAgent,
                                allAgents = homeState.agents,
                                gatewayUrl = gatewayUrl,
                                size = 30.dp,
                                showRunningDot = false
                            )
                        } else {
                            RokBotLivingAvatar(id = agentId, size = 30.dp)
                        }
                        Box(
                            modifier = Modifier
                                .size(34.dp)
                                .clip(CircleShape)
                                .background(colors.bgPaper)
                                .border(2.dp, colors.bgPaper, CircleShape)
                                .padding(2.dp),
                            contentAlignment = Alignment.Center
                        ) {
                            if (peerAgent != null) {
                                AgentAvatar(
                                    agent = peerAgent,
                                    allAgents = homeState.agents,
                                    gatewayUrl = gatewayUrl,
                                    size = 30.dp,
                                    showRunningDot = false
                                )
                            } else {
                                RokBotLivingAvatar(id = peerAgentId, size = 30.dp)
                            }
                        }
                    }
                }
            }
        }

        // Floating bottom jump-to-bottom button above the read-only pill
        BackUnreadButton(
            visible = !isBackSwipePreview && rows.isNotEmpty() && showJumpToBottom,
            arrivalCount = 0,
            unreadCount = 0,
            isZh = isZh,
            onJumpToFirstArrival = {},
            onJumpToBottom = {
                scope.launch {
                    val tailIndex = (listState.layoutInfo.totalItemsCount - 1).coerceAtLeast(0)
                    val lastVis = listState.layoutInfo.visibleItemsInfo.lastOrNull()?.index ?: 0
                    if (tailIndex - lastVis > 25) {
                        listState.scrollToItem((tailIndex - 12).coerceAtLeast(0))
                    }
                    listState.animateScrollToItem(tailIndex)
                }
            },
            modifier = Modifier
                .align(Alignment.BottomCenter)
                .navigationBarsPadding()
                .padding(bottom = 68.dp)
                .zIndex(10f)
        )

        // Floating bottom center frosted pill: 🔒 只读
        Box(
            modifier = Modifier
                .align(Alignment.BottomCenter)
                .navigationBarsPadding()
                .padding(bottom = 16.dp)
                .zIndex(10f)
        ) {
            Surface(
                shape = CircleShape,
                color = colors.bgCard.copy(alpha = 0.92f),
                border = BorderStroke(0.5.dp, colors.border.copy(alpha = 0.55f)),
                modifier = Modifier
                    .height(40.dp)
                    .shadow(
                        elevation = 8.dp,
                        shape = CircleShape,
                        ambientColor = Color.Black.copy(alpha = 0.08f),
                        spotColor = Color.Black.copy(alpha = 0.14f)
                    )
            ) {
                Row(
                    modifier = Modifier.padding(horizontal = 16.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp)
                ) {
                    Icon(
                        imageVector = Icons.Rounded.Lock,
                        contentDescription = null,
                        tint = colors.textSecondary,
                        modifier = Modifier.size(13.dp)
                    )
                    Text(
                        text = tr("只读", "Read-only"),
                        color = colors.textSecondary,
                        fontSize = 13.sp,
                        fontWeight = FontWeight.Medium
                    )
                }
            }
        }
    }
}
