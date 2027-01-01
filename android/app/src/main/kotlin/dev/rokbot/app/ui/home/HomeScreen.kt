package dev.rokbot.app.ui.home

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.os.Build
import android.widget.Toast
import androidx.activity.compose.BackHandler
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.FastOutSlowInEasing
import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.Spring
import androidx.compose.animation.core.StartOffset
import androidx.compose.animation.core.animateDpAsState
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.animateIntOffsetAsState
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.snap
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.scaleIn
import androidx.compose.animation.scaleOut
import androidx.compose.animation.slideInVertically
import androidx.compose.animation.slideOutVertically
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.LocalIndication
import androidx.compose.foundation.LocalOverscrollFactory
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.PressInteraction
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.layout.LazyLayoutCacheWindow
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.KeyboardArrowRight
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.blur
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.layout.onPlaced
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.filter
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.RectangleShape
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.TransformOrigin
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.input.nestedscroll.NestedScrollConnection
import androidx.compose.ui.input.nestedscroll.NestedScrollSource
import androidx.compose.ui.input.nestedscroll.nestedScroll
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.input.pointer.positionChange
import androidx.compose.ui.input.pointer.util.VelocityTracker
import androidx.compose.ui.layout.LayoutCoordinates
import androidx.compose.ui.layout.boundsInWindow
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.unit.Velocity
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.zIndex
import dev.rokbot.app.NativeActivityLauncher
import dev.rokbot.app.data.local.DraftEntity
import dev.rokbot.app.data.local.LocalCacheDb
import dev.rokbot.app.data.local.OutboxItemEntity
import dev.rokbot.app.data.model.AgentSummary
import dev.rokbot.app.data.model.SidebarSection
import dev.rokbot.app.ui.plugins.LucideTerminalIcon
import dev.rokbot.app.data.model.normalizedWorkbenchTabs
import dev.rokbot.app.data.remote.StreamConnectionState
import dev.rokbot.app.data.repo.ChatRepository
import dev.rokbot.app.data.repo.GroupedAgents
import dev.rokbot.app.data.repo.HomeGroupKey
import dev.rokbot.app.data.repo.HomeUiState
import dev.rokbot.app.data.repo.TranscriptNormalizer
import dev.rokbot.app.ui.chat.LocalVoiceCallController
import dev.rokbot.app.ui.chat.MinimizedCallTopBarButton
import dev.rokbot.app.ui.chat.VoiceCallSessionController
import dev.rokbot.app.ui.components.*
import dev.rokbot.app.ui.pairing.PairingScreen
import dev.rokbot.app.ui.plugins.LocalWorkbenchWebViewCache
import dev.rokbot.app.ui.settings.ModelSettingsSubpage
import dev.rokbot.app.ui.theme.LocalIsChinese
import dev.rokbot.app.ui.theme.LocalReducedMotion
import dev.rokbot.app.ui.theme.RokBotPalette
import dev.rokbot.app.ui.theme.TimeFormatter
import dev.rokbot.app.ui.theme.tr
import dev.rokbot.design.tokens.RokBotMotion
import dev.rokbot.design.tokens.RokBotRadius
import dev.rokbot.design.tokens.RokBotSize
import dev.rokbot.design.tokens.glassStroke
import dev.rokbot.design.tokens.glassSurface
import dev.rokbot.design.tokens.RokBotType
import dev.rokbot.nativeapp.AppUpdater
import dev.rokbot.nativeapp.ConnectionHistory
import dev.rokbot.nativeapp.Storage
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlin.math.abs
import kotlin.math.roundToInt
import kotlin.math.sqrt

private val HomeSwipeSpring = spring<Float>(
    dampingRatio = 34f / (2f * sqrt(300f)),
    stiffness = 300f
)
private val HomeElasticReboundSpring = spring<Float>(
    dampingRatio = Spring.DampingRatioNoBouncy,
    stiffness = 420f
)

internal fun computeHomeElasticOverscrollPx(
    rawPullPx: Float,
    maxOffsetPx: Float = 320f,
    resistancePx: Float = 620f
): Float {
    if (rawPullPx == 0f || maxOffsetPx <= 0f || resistancePx <= 0f) return 0f
    val sign = if (rawPullPx > 0f) 1f else -1f
    val mag = abs(rawPullPx)
    return sign * maxOffsetPx * (1f - kotlin.math.exp((-mag / resistancePx).toDouble()).toFloat())
}

internal fun computeHomeElasticStretchScale(
    overscrollPx: Float,
    maxOverscrollPx: Float,
    maxExtraStretch: Float = 0.12f
): Float {
    if (overscrollPx == 0f || maxOverscrollPx <= 0f || maxExtraStretch <= 0f) return 1f
    val fraction = (abs(overscrollPx) / maxOverscrollPx).coerceIn(0f, 1f)
    return 1f + fraction * maxExtraStretch
}

private val HOME_SWIPE_READ_BLUE = Color(0xFF0A84FF)
private val HOME_SWIPE_HIDE_RED = Color(0xFFE5484D)

internal enum class LeadingSwipeOutcome {
    FULL_COMMIT,
    SNAP_OPEN,
    CLOSE
}

internal fun resolveLeadingSwipeOutcome(
    dragPx: Float,
    velocityXPxPerSec: Float,
    leadingArmed: Boolean,
    snapThresholdPx: Float,
    fullSwipeThresholdPx: Float,
    disarmHysteresisPx: Float
): LeadingSwipeOutcome {
    if (dragPx <= 0f) return LeadingSwipeOutcome.CLOSE
    val fullCommit = leadingArmed && dragPx >= (fullSwipeThresholdPx - disarmHysteresisPx)
    if (fullCommit) return LeadingSwipeOutcome.FULL_COMMIT
    val snapOpen = dragPx >= snapThresholdPx || (dragPx >= snapThresholdPx * 0.45f && velocityXPxPerSec >= 550f)
    return if (snapOpen) LeadingSwipeOutcome.SNAP_OPEN else LeadingSwipeOutcome.CLOSE
}

/**
 * Piecewise `[0, 0.4, 1] -> [0.4, 0.86, 1.0]` icon scale interpolation for swipe lane arming.
 */
internal fun interpolateSwipeIconScale(armProgress: Float): Float {
    val p = armProgress.coerceIn(0f, 1f)
    return if (p <= 0.4f) {
        0.4f + (p / 0.4f) * (0.86f - 0.4f)
    } else {
        0.86f + ((p - 0.4f) / 0.6f) * (1.0f - 0.86f)
    }
}

/** Pure section reordering helper for Move up (-1) / Move down (+1). */
internal fun reorderSections(
    sections: List<SidebarSection>,
    sectionId: String,
    delta: Int
): List<SidebarSection> {
    val idx = sections.indexOfFirst { it.id == sectionId }
    if (idx < 0) return sections
    val targetIdx = idx + delta
    if (targetIdx !in sections.indices) return sections
    val mutable = sections.toMutableList()
    val moved = mutable.removeAt(idx)
    mutable.add(targetIdx, moved)
    return mutable
}

/** Pure unread/attention filter matching Home filter pills (`all` | `unread` | `attention`). */
internal fun filterAgentsByUnreadMode(
    agents: List<AgentSummary>,
    filter: String
): List<AgentSummary> {
    return when (filter.lowercase()) {
        "attention" -> agents.filter { TranscriptNormalizer.classifyGroup(it) == HomeGroupKey.PENDING }
        "unread" -> agents.filter {
            val g = TranscriptNormalizer.classifyGroup(it)
            g == HomeGroupKey.UNREAD || g == HomeGroupKey.PENDING
        }
        else -> agents
    }
}

/**
 * Splits visible filtered agents into ordered [pinnedAgents] (shown in [PinnedStrip]) and
 * remaining [unpinnedAgents] for both default Bot-grouping and 4-status grouping modes.
 */
internal fun partitionPinnedAndListAgents(
    filteredAgents: List<AgentSummary>,
    pinnedAgentIds: List<String>
): Pair<List<AgentSummary>, List<AgentSummary>> {
    val visible = filteredAgents.filter { !it.isHiddenFromSidebar }
    if (pinnedAgentIds.isEmpty()) return emptyList<AgentSummary>() to filteredAgents
    val byId = visible.associateBy { it.id }
    val pinned = pinnedAgentIds.mapNotNull { byId[it] }
    if (pinned.isEmpty()) return emptyList<AgentSummary>() to filteredAgents
    val pinnedSet = pinned.map { it.id }.toSet()
    val remaining = filteredAgents.filter { it.id !in pinnedSet }
    return pinned to remaining
}

/**
 * Computes total visible items across [PinnedStrip] and status/list buckets so an all-pinned
 * roster (e.g., 1 bot pinned, 0 unpinned) still renders [PinnedStrip] instead of an empty state.
 */
internal fun computeHomeVisibleCount(
    pinnedCount: Int,
    grouped: GroupedAgents,
    isStatusGroupedMode: Boolean = true,
    hasExplicitBotGroups: Boolean = false,
    flatCount: Int = 0,
    botSectionAgentCount: Int = 0,
): Int = when {
    isStatusGroupedMode ->
        pinnedCount + grouped.pending.size + grouped.running.size + grouped.unread.size + grouped.read.size
    hasExplicitBotGroups ->
        pinnedCount + botSectionAgentCount
    else ->
        pinnedCount + flatCount
}

internal data class UnreadJumpTarget(
    val count: Int,
    val isAttention: Boolean,
    val targetIndex: Int,
    val isAbove: Boolean
)

/**
 * Pure viewport analysis for floating offscreen `UnreadJumpOverlay` pills.
 * [rowGroupKeys] mirrors the LazyColumn item indices (null for headers/footers, HomeGroupKey for Bot rows).
 * Returns `(aboveTarget, belowTarget)`.
 */
internal fun computeUnreadJumpTargets(
    rowGroupKeys: List<HomeGroupKey?>,
    visibleIndices: Set<Int>
): Pair<UnreadJumpTarget?, UnreadJumpTarget?> {
    if (rowGroupKeys.isEmpty() || visibleIndices.isEmpty()) return null to null
    val firstVisible = visibleIndices.minOrNull() ?: return null to null
    val lastVisible = visibleIndices.maxOrNull() ?: return null to null
    return computeUnreadJumpTargetsByRange(rowGroupKeys, firstVisible, lastVisible)
}

internal fun computeUnreadJumpTargetsByRange(
    rowGroupKeys: List<HomeGroupKey?>,
    firstVisible: Int,
    lastVisible: Int
): Pair<UnreadJumpTarget?, UnreadJumpTarget?> {
    if (rowGroupKeys.isEmpty() || firstVisible > lastVisible || lastVisible < 0) return null to null
    val firstVisibleSafe = firstVisible.coerceIn(0, rowGroupKeys.lastIndex)
    val lastVisibleSafe = lastVisible.coerceIn(0, rowGroupKeys.lastIndex)
    var abovePendingCount = 0
    var abovePendingIdx = -1
    var aboveUnreadCount = 0
    var aboveUnreadIdx = -1
    for (i in 0 until firstVisibleSafe) {
        when (rowGroupKeys[i]) {
            HomeGroupKey.PENDING -> {
                abovePendingCount += 1
                abovePendingIdx = i // nearest above viewport
            }
            HomeGroupKey.UNREAD -> {
                aboveUnreadCount += 1
                aboveUnreadIdx = i
            }
            else -> Unit
        }
    }

    var belowPendingCount = 0
    var belowPendingIdx = -1
    var belowUnreadCount = 0
    var belowUnreadIdx = -1
    for (i in (lastVisibleSafe + 1) until rowGroupKeys.size) {
        when (rowGroupKeys[i]) {
            HomeGroupKey.PENDING -> {
                belowPendingCount += 1
                if (belowPendingIdx < 0) belowPendingIdx = i // nearest below viewport
            }
            HomeGroupKey.UNREAD -> {
                belowUnreadCount += 1
                if (belowUnreadIdx < 0) belowUnreadIdx = i
            }
            else -> Unit
        }
    }

    val above = when {
        abovePendingCount > 0 -> UnreadJumpTarget(abovePendingCount, isAttention = true, targetIndex = abovePendingIdx, isAbove = true)
        aboveUnreadCount > 0 -> UnreadJumpTarget(aboveUnreadCount, isAttention = false, targetIndex = aboveUnreadIdx, isAbove = true)
        else -> null
    }
    val below = when {
        belowPendingCount > 0 -> UnreadJumpTarget(belowPendingCount, isAttention = true, targetIndex = belowPendingIdx, isAbove = false)
        belowUnreadCount > 0 -> UnreadJumpTarget(belowUnreadCount, isAttention = false, targetIndex = belowUnreadIdx, isAbove = false)
        else -> null
    }
    return above to below
}

@Stable
class HomeScrollPositionHolder(
    var index: Int = 0,
    var offset: Int = 0
)

@OptIn(ExperimentalFoundationApi::class)
@Composable
fun HomeScreen(
    repository: ChatRepository,
    gatewayUrl: String?,
    onOpenChat: (String) -> Unit,
    onOpenSettings: () -> Unit,
    onOpenSettingsTarget: (SettingsSearchTarget) -> Unit = { onOpenSettings() },
    onOpenConnectors: () -> Unit,
    onOpenWorkbench: (String?) -> Unit = {},
    onOpenPairing: () -> Unit,
    onOpenNotificationSettings: () -> Unit = onOpenSettings,
    onOpenChatEntry: (agentId: String, entryId: String?) -> Unit = { id, _ -> onOpenChat(id) },
    onOpenBotDetail: (String) -> Unit = { onOpenChat(it) },
    onOpenThreads: () -> Unit = {},
    onOpenUpdates: ((autoInstall: Boolean) -> Unit)? = null,
    onOpenDiagnostics: () -> Unit = {},
    scrollPositionHolder: HomeScrollPositionHolder? = null
) {
    val state by repository.homeState.collectAsState()
    val draftsByAgent by repository.draftsByAgent.collectAsState()
    val colors = RokBotPalette
    val isZh = LocalIsChinese.current
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val isBackSwipePreview = LocalIsBackSwipePreview.current
    val haptics = LocalHapticFeedback.current
    val rbHaptics = rememberRokBotHaptics()
    val workbenchWebViewCache = LocalWorkbenchWebViewCache.current
    val listCacheWindow = remember { LazyLayoutCacheWindow(ahead = 280.dp, behind = 200.dp) }
    val listState = rememberLazyListState(
        cacheWindow = listCacheWindow,
        initialFirstVisibleItemIndex = scrollPositionHolder?.index ?: 0,
        initialFirstVisibleItemScrollOffset = scrollPositionHolder?.offset ?: 0
    )
    LaunchedEffect(listState, scrollPositionHolder, isBackSwipePreview) {
        if (!isBackSwipePreview && scrollPositionHolder != null) {
            snapshotFlow { listState.isScrollInProgress }
                .distinctUntilChanged()
                .filter { !it }
                .collect {
                    scrollPositionHolder.index = listState.firstVisibleItemIndex
                    scrollPositionHolder.offset = listState.firstVisibleItemScrollOffset
                }
        }
    }
    DisposableEffect(listState, scrollPositionHolder, isBackSwipePreview) {
        onDispose {
            if (!isBackSwipePreview && scrollPositionHolder != null) {
                scrollPositionHolder.index = listState.firstVisibleItemIndex
                scrollPositionHolder.offset = listState.firstVisibleItemScrollOffset
            }
        }
    }
    val liveGateway by repository.api.liveGatewayUrl.collectAsState()
    val effectiveGatewayUrl = remember(liveGateway, gatewayUrl, state.savedAccounts, state.profile) {
        selectEffectiveHttpGatewayUrl(liveGateway ?: gatewayUrl, Storage.getGatewayUrl(context))
    }

    var plusButtonBounds by remember { mutableStateOf(Rect.Zero) }
    var plusMenuAnchorBounds by remember { mutableStateOf<Rect?>(null) }
    var showCreateBotDialog by remember { mutableStateOf(false) }
    var showCreateGroupSheet by remember { mutableStateOf(false) }
    var showCreateSectionSheet by remember { mutableStateOf(false) }
    var createSectionPreselectedAgentId by remember { mutableStateOf<String?>(null) }
    var editingSection by remember { mutableStateOf<SidebarSection?>(null) }
    var renamingSection by remember { mutableStateOf<SidebarSection?>(null) }
    var deletingSection by remember { mutableStateOf<SidebarSection?>(null) }
    var moveToGroupAgent by remember { mutableStateOf<AgentSummary?>(null) }
    var renamingAgent by remember { mutableStateOf<AgentSummary?>(null) }
    var showNotificationsSheet by remember { mutableStateOf(false) }
    var showAccountSwitcherSheet by remember { mutableStateOf(false) }
    var showAddAccountLogin by remember { mutableStateOf(false) }
    var showModelSettingsOverlay by remember { mutableStateOf(false) }
    var showHiddenBotsSheet by remember { mutableStateOf(false) }
    var showHiddenHelpSheet by remember { mutableStateOf(false) }
    var showFailuresSheet by remember { mutableStateOf(false) }
    var showImportTemplateSheet by remember { mutableStateOf(false) }
    var contextMenuRequest by remember { mutableStateOf<HomeContextMenuRequest?>(null) }
    var deleteConfirmAgent by remember { mutableStateOf<AgentSummary?>(null) }
    var snackbarMessage by remember { mutableStateOf<String?>(null) }
    var activeToast by remember { mutableStateOf<Toast?>(null) }
    val voiceCallController = LocalVoiceCallController.current

    // Full-screen in-place Search state (rememberSaveable + hoisted scroll/snapshot so Back from Chat preserves query & scroll)
    var isSearchActive by rememberSaveable { mutableStateOf(false) }
    var searchQuery by rememberSaveable { mutableStateOf("") }
    var searchFilterId by rememberSaveable { mutableStateOf(HomeSearchFilter.ALL.id) }
    val searchFilter = remember(searchFilterId) {
        HomeSearchFilter.entries.find { it.id == searchFilterId } ?: HomeSearchFilter.ALL
    }
    val searchListState = rememberLazyListState()
    val searchCacheSnapshot = remember { HomeSearchCacheSnapshot() }

    // Observe AppUpdater availability for avatar badge & dismissible update banner
    var updateState by remember { mutableIntStateOf(AppUpdater.state()) }
    var updateInfo by remember { mutableStateOf(AppUpdater.info()) }
    var updateProgress by remember { mutableIntStateOf(AppUpdater.progress()) }
    val dismissedUpdateCode by repository.dismissedUpdateBannerCode.collectAsState()
    var hasAppUpdate by remember {
        mutableStateOf(
            AppUpdater.state().let {
                it == AppUpdater.STATE_AVAILABLE || it == AppUpdater.STATE_DOWNLOADING || it == AppUpdater.STATE_READY
            }
        )
    }
    DisposableEffect(Unit) {
        val listener = Runnable {
            val s = AppUpdater.state()
            updateState = s
            updateInfo = AppUpdater.info()
            updateProgress = AppUpdater.progress()
            hasAppUpdate = s == AppUpdater.STATE_AVAILABLE || s == AppUpdater.STATE_DOWNLOADING || s == AppUpdater.STATE_READY
        }
        AppUpdater.addListener(listener)
        onDispose { AppUpdater.removeListener(listener) }
    }
    val showUpdateBanner = hasAppUpdate && (updateInfo?.availableVersionCode ?: 0L) != dismissedUpdateCode

    val hiddenAgents = remember(state.agents) {
        state.agents.filter { it.isHiddenFromSidebar }
    }
    val workbenchTabs = remember(state.pluginRuntime) {
        state.pluginRuntime?.normalizedWorkbenchTabs().orEmpty()
    }
    LaunchedEffect(state.isPaired) {
        if (state.isPaired && state.pluginRuntime == null) {
            repository.refreshPluginRuntime()
        }
    }
    LaunchedEffect(state.unreadFilter) {
        if (state.unreadFilter != "all") {
            repository.setUnreadFilter("all")
        }
    }
    val filteredAgents = state.agents
    val isFiltered = false
    var openSwipeAgentId by remember { mutableStateOf<String?>(null) }
    val openSwipeAgentIdRef = rememberUpdatedState(openSwipeAgentId)
    LaunchedEffect(listState) {
        snapshotFlow { listState.isScrollInProgress }
            .distinctUntilChanged()
            .collect { scrolling ->
                if (scrolling && openSwipeAgentIdRef.value != null) {
                    openSwipeAgentId = null
                }
            }
    }
    val isListScrollingProvider = remember(listState) { { listState.isScrollInProgress } }
    val hapticsEnabledRef = rememberUpdatedState(state.hapticsEnabled)
    val isZhRef = rememberUpdatedState(isZh)
    val onOpenChatRef = rememberUpdatedState(onOpenChat)
    val pinnedIdsSet = remember(state.hostSettings.pinnedAgentIds) {
        state.hostSettings.pinnedAgentIds.toSet()
    }
    val pinnedIdsSetRef = rememberUpdatedState(pinnedIdsSet)
    val agentsAppearanceKey = remember(state.agents) {
        state.agents.map {
            "${it.id}|${it.name}|${it.avatarUrl.orEmpty()}|${it.avatarVersion.orEmpty()}|${it.avatarColor.orEmpty()}|${it.avatarShape.orEmpty()}|${it.avatarStyle.orEmpty()}|${it.avatarDataUrl?.length ?: 0}|${it.memberIds.joinToString(",")}"
        }
    }
    val groupMembersByAgentId = remember(agentsAppearanceKey) {
        val byId = state.agents.associateBy { it.id }
        val map = HashMap<String, List<AgentSummary>>()
        for (ag in state.agents) {
            if (ag.isGroup && ag.memberIds.isNotEmpty()) {
                map[ag.id] = ag.memberIds.take(4).mapNotNull { byId[it] }
            }
        }
        map
    }
    val agentNamesById = remember(agentsAppearanceKey) {
        state.agents.associate { it.id to it.name }
    }
    val rowActions = remember(repository, scope, haptics) {
        HomeRowActionController(
            onClickAgent = { agentId -> onOpenChatRef.value(agentId) },
            onLongPressAgent = { agent, bounds ->
                if (hapticsEnabledRef.value) {
                    haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                }
                contextMenuRequest = HomeContextMenuRequest(
                    agent = agent,
                    anchorBoundsInWindow = bounds,
                    fromPinnedTile = false
                )
            },
            onSwipeOpenChange = { agentId, open ->
                openSwipeAgentId = if (open) agentId else if (openSwipeAgentId == agentId) null else openSwipeAgentId
            },
            onToggleRead = { agent, groupKey ->
                scope.launch {
                    val makeUnread = !(groupKey == HomeGroupKey.UNREAD || agent.hasUnread || agent.unreadCount > 0)
                    runCatching { repository.setAgentUnread(agent.id, makeUnread) }
                        .onFailure { snackbarMessage = failMsg(isZhRef.value, it) }
                }
            },
            onTogglePin = { agent ->
                val wasPinned = agent.id in pinnedIdsSetRef.value
                scope.launch {
                    runCatching { repository.togglePinAgent(agent.id) }
                        .onSuccess {
                            snackbarMessage = if (wasPinned) zhEn(isZhRef.value, "已取消置顶", "Unpinned") else zhEn(isZhRef.value, "已置顶", "Pinned")
                        }
                        .onFailure { snackbarMessage = failMsg(isZhRef.value, it) }
                }
            },
            onHide = { agent ->
                scope.launch {
                    runCatching { repository.hideAgent(agent.id) }
                        .onSuccess { snackbarMessage = zhEn(isZhRef.value, "已隐藏 ${agent.name}", "${agent.name} hidden") }
                        .onFailure { snackbarMessage = failMsg(isZhRef.value, it) }
                }
            },
            onDelete = { agent -> deleteConfirmAgent = agent },
            onPrewarm = { agentId -> repository.prewarmChat(agentId) }
        )
    }
    LaunchedEffect(repository, isBackSwipePreview) {
        if (isBackSwipePreview) return@LaunchedEffect
        repository.reconnectFeedbackEvents.collect { fb ->
            if (!fb.connected) {
                rbHaptics.reject()
                val detail = fb.detail?.takeIf { it.isNotBlank() }
                val msg = if (detail != null) {
                    zhEn(isZh, "未连接到服务器：$detail", "Could not connect: $detail")
                } else {
                    zhEn(isZh, "仍未连接到服务器", "Still unable to connect to server")
                }
                activeToast?.cancel()
                activeToast = Toast.makeText(context, msg, Toast.LENGTH_LONG).also { it.show() }
            } else {
                rbHaptics.confirm()
                val msg = zhEn(isZh, "已重新连接到服务器", "Reconnected to server")
                activeToast?.cancel()
                activeToast = Toast.makeText(context, msg, Toast.LENGTH_SHORT).also { it.show() }
            }
        }
    }
    val showOfflineFloatingBar = state.isOffline || state.isStaleSnapshot ||
        state.isManualReconnecting || !state.reconnectErrorMessage.isNullOrBlank()
    val hasBanners = state.needsModel || (state.diskPressure?.isActiveWarning == true)

    val isStatusGroupedMode = state.listArrangement == "lastMessage"
    val hasExplicitBotGroups = state.hostSettings.sidebarSections.isNotEmpty()
    val (pinnedAgents, unpinnedFilteredAgents) = remember(filteredAgents, state.hostSettings.pinnedAgentIds) {
        partitionPinnedAndListAgents(filteredAgents, state.hostSettings.pinnedAgentIds)
    }
    val grouped = remember(isStatusGroupedMode, unpinnedFilteredAgents) {
        if (isStatusGroupedMode) TranscriptNormalizer.groupAgents(unpinnedFilteredAgents, emptyList())
        else GroupedAgents(emptyList(), emptyList(), emptyList(), emptyList())
    }
    val flatAgents = remember(isStatusGroupedMode, hasExplicitBotGroups, unpinnedFilteredAgents) {
        if (!isStatusGroupedMode && !hasExplicitBotGroups) TranscriptNormalizer.flatSortAgents(unpinnedFilteredAgents, emptyList())
        else emptyList()
    }
    val botSections = remember(isStatusGroupedMode, hasExplicitBotGroups, unpinnedFilteredAgents, state.hostSettings.sidebarSections, isZh, isFiltered) {
        if (!isStatusGroupedMode && hasExplicitBotGroups) {
            val built = TranscriptNormalizer.buildBotSections(
                agents = unpinnedFilteredAgents,
                pinnedIds = emptyList(),
                sidebarSections = state.hostSettings.sidebarSections,
                pinnedTitle = if (isZh) "置顶" else "Pinned",
                otherTitle = if (isZh) "其他 Bot" else "All Bots"
            ).filter { !it.isPinned }
            if (isFiltered) built.filter { it.agents.isNotEmpty() } else built
        } else {
            emptyList()
        }
    }

    // Mirror displayed LazyColumn row indices -> HomeGroupKey? for accurate UnreadJumpOverlay
    val rowGroupKeys = remember(
        hasBanners,
        isStatusGroupedMode,
        hasExplicitBotGroups,
        pinnedAgents,
        grouped,
        botSections,
        flatAgents,
        state.sectionCollapsed,
        hiddenAgents.size
    ) {
        buildList<HomeGroupKey?> {
            if (hasBanners) add(null)
            if (pinnedAgents.isNotEmpty()) {
                add(null) // PinnedStrip (shown in both default and 4-status modes)
            }
            if (isStatusGroupedMode) {
                val sections = listOf(
                    HomeGroupKey.PENDING to grouped.pending,
                    HomeGroupKey.RUNNING to grouped.running,
                    HomeGroupKey.UNREAD to grouped.unread,
                    HomeGroupKey.READ to grouped.read
                )
                for ((groupKey, itemsList) in sections) {
                    if (itemsList.isEmpty()) continue
                    val collapsed = state.sectionCollapsed[groupKey.name.lowercase()] == true
                    add(null) // stickyHeader
                    if (!collapsed) {
                        repeat(itemsList.size) { add(groupKey) }
                    }
                }
            } else if (hasExplicitBotGroups) {
                for (group in botSections) {
                    val secKey = "bot_${group.id}"
                    val collapsed = (state.sectionCollapsed[secKey] ?: state.sectionCollapsed[group.id]) == true
                    add(null) // stickyHeader
                    if (!collapsed) {
                        if (group.agents.isEmpty() && group.section != null) {
                            add(null) // empty section placeholder row
                        } else {
                            group.agents.forEach { add(TranscriptNormalizer.classifyGroup(it)) }
                        }
                    }
                }
            } else {
                flatAgents.forEach { add(TranscriptNormalizer.classifyGroup(it)) }
            }
            if (hiddenAgents.isNotEmpty() && !isFiltered) {
                add(null) // HiddenChatsSectionRow
            }
        }
    }

    val totalFailedSends = remember(state.outboxCountByAgent, state.trays) {
        state.outboxCountByAgent.values.sum() + state.trays.size
    }

    val openUpdatesPage: (Boolean) -> Unit = { autoInstall ->
        val custom = onOpenUpdates
        if (custom != null) {
            custom(autoInstall)
        } else {
            runCatching {
                context.startActivity(
                    android.content.Intent(context, dev.rokbot.nativeapp.UpdateActivity::class.java).apply {
                        putExtra(dev.rokbot.nativeapp.UpdateActivity.EXTRA_AUTO_INSTALL, autoInstall)
                    }
                )
            }
        }
    }

    val renderHomeBanners: @Composable () -> Unit = {
        HomeBanners(
            state = state,
            onOpenModels = { showModelSettingsOverlay = true }
        )
    }

    val snackbarHostState = remember { SnackbarHostState() }
    LaunchedEffect(snackbarMessage) {
        snackbarMessage?.let {
            snackbarHostState.showSnackbar(it)
            snackbarMessage = null
        }
    }

    val rosterAlphaState = animateFloatAsState(
        targetValue = if (isSearchActive) 0f else 1f,
        animationSpec = tween(160),
        label = "roster_crossfade"
    )
    val reducedMotion = LocalReducedMotion.current
    val peekBlurDp by animateDpAsState(
        targetValue = if (contextMenuRequest != null) 12.dp else 0.dp,
        animationSpec = tween(if (reducedMotion) 0 else 180),
        label = "home_peek_blur"
    )

    Box(modifier = Modifier.fillMaxSize()) {
        // Layer 1: Home Roster (full-bleed list under transparent floating TopBar + BottomBar)
        Scaffold(
            containerColor = colors.bgPaper,
            contentWindowInsets = WindowInsets(0),
            snackbarHost = { SnackbarHost(snackbarHostState) },
            modifier = Modifier
                .graphicsLayer { alpha = rosterAlphaState.value }
                .then(
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && peekBlurDp > 0.1.dp) {
                        Modifier.blur(peekBlurDp)
                    } else {
                        Modifier
                    }
                )
        ) { innerPadding ->
            val statusTop = WindowInsets.statusBars.asPaddingValues().calculateTopPadding()
            val navBottom = WindowInsets.navigationBars.asPaddingValues().calculateBottomPadding()
            val headerBarHeight = 58.dp
            val headerTopInset = statusTop + headerBarHeight
            val updateBannerTopSpace = if (showUpdateBanner) 72.dp else 0.dp
            val bottomInset = maxOf(innerPadding.calculateBottomPadding(), navBottom) + 92.dp +
                (if (showOfflineFloatingBar) 58.dp else 0.dp)

            Box(modifier = Modifier.fillMaxSize()) {
                val density = LocalDensity.current
                val reducedMotion = LocalReducedMotion.current
                val maxOverscrollPx = with(density) { 120.dp.toPx() }
                val resistancePx = with(density) { 220.dp.toPx() }
                val silentRefreshThresholdPx = with(density) { 64.dp.toPx() }
                var overscrollViewportHeightPx by remember { mutableIntStateOf(0) }
                val headerTopContentPx = with(density) { (headerTopInset + 4.dp).toPx() }
                val overscrollOffset = remember { Animatable(0f) }
                val rawPullPxHolder = remember { FloatArray(1) }
                var reboundJob by remember { mutableStateOf<Job?>(null) }
                var lastSilentRefreshAtMs by remember { mutableLongStateOf(0L) }
                var silentRefreshDetentFired by remember { mutableStateOf(false) }

                fun releaseElasticOverscroll() {
                    if (rawPullPxHolder[0] == 0f && overscrollOffset.value == 0f) return
                    val pulledDownPx = overscrollOffset.value
                    rawPullPxHolder[0] = 0f
                    silentRefreshDetentFired = false
                    if (pulledDownPx >= silentRefreshThresholdPx) {
                        val now = System.currentTimeMillis()
                        if (now - lastSilentRefreshAtMs >= 3_000L) {
                            lastSilentRefreshAtMs = now
                            scope.launch { runCatching { repository.refreshHomeFromHost() } }
                        }
                    }
                    reboundJob?.cancel()
                    reboundJob = scope.launch {
                        if (reducedMotion) {
                            overscrollOffset.snapTo(0f)
                        } else {
                            overscrollOffset.animateTo(0f, HomeElasticReboundSpring)
                        }
                    }
                }

                val elasticNestedScroll = remember(maxOverscrollPx, resistancePx, silentRefreshThresholdPx, reducedMotion) {
                    object : NestedScrollConnection {
                        override fun onPreScroll(available: Offset, source: NestedScrollSource): Offset {
                            if (source != NestedScrollSource.UserInput || rawPullPxHolder[0] == 0f || available.y == 0f) {
                                return Offset.Zero
                            }
                            // Only unwind active stretch when dragging back toward 0
                            if ((rawPullPxHolder[0] > 0f && available.y < 0f) || (rawPullPxHolder[0] < 0f && available.y > 0f)) {
                                reboundJob?.cancel()
                                val prevRaw = rawPullPxHolder[0]
                                val nextRaw = prevRaw + available.y
                                val crossedZero = (prevRaw > 0f && nextRaw <= 0f) || (prevRaw < 0f && nextRaw >= 0f)
                                val consumedY = if (crossedZero) -prevRaw else available.y
                                rawPullPxHolder[0] = if (crossedZero) 0f else nextRaw
                                val rubber = computeHomeElasticOverscrollPx(rawPullPxHolder[0], maxOverscrollPx, resistancePx)
                                scope.launch { overscrollOffset.snapTo(rubber) }
                                return Offset(0f, consumedY)
                            }
                            return Offset.Zero
                        }

                        override fun onPostScroll(
                            consumed: Offset,
                            available: Offset,
                            source: NestedScrollSource
                        ): Offset {
                            if (source != NestedScrollSource.UserInput || available.y == 0f) {
                                return Offset.Zero
                            }
                            reboundJob?.cancel()
                            rawPullPxHolder[0] += available.y
                            val rubber = computeHomeElasticOverscrollPx(rawPullPxHolder[0], maxOverscrollPx, resistancePx)
                            if (rubber >= silentRefreshThresholdPx && !silentRefreshDetentFired) {
                                silentRefreshDetentFired = true
                                rbHaptics.tick()
                            } else if (rubber < silentRefreshThresholdPx && silentRefreshDetentFired) {
                                silentRefreshDetentFired = false
                            }
                            scope.launch { overscrollOffset.snapTo(rubber) }
                            return Offset(0f, available.y)
                        }

                        override suspend fun onPreFling(available: Velocity): Velocity {
                            if (rawPullPxHolder[0] != 0f || overscrollOffset.value != 0f) {
                                releaseElasticOverscroll()
                                return available
                            }
                            return Velocity.Zero
                        }
                    }
                }

                Box(
                    modifier = Modifier
                        .fillMaxSize()
                        .onSizeChanged { overscrollViewportHeightPx = it.height }
                        .nestedScroll(elasticNestedScroll)
                        .pointerInput(Unit) {
                            awaitEachGesture {
                                awaitFirstDown(requireUnconsumed = false, pass = PointerEventPass.Final)
                                while (true) {
                                    val event = awaitPointerEvent(PointerEventPass.Final)
                                    if (event.changes.none { it.pressed }) {
                                        releaseElasticOverscroll()
                                        break
                                    }
                                }
                            }
                        }
                ) {
                    val topAnchorFraction = if (overscrollViewportHeightPx > 0) {
                        (headerTopContentPx / overscrollViewportHeightPx.toFloat()).coerceIn(0f, 0.35f)
                    } else {
                        0f
                    }
                    Box(
                        modifier = Modifier
                            .fillMaxSize()
                            .graphicsLayer {
                                val dy = overscrollOffset.value
                                scaleY = computeHomeElasticStretchScale(dy, maxOverscrollPx)
                                transformOrigin = TransformOrigin(0.5f, if (dy >= 0f) topAnchorFraction else 1f)
                            }
                    ) {
                        val visibleCount = computeHomeVisibleCount(
                            pinnedCount = pinnedAgents.size,
                            grouped = grouped,
                            isStatusGroupedMode = isStatusGroupedMode,
                            hasExplicitBotGroups = hasExplicitBotGroups,
                            flatCount = flatAgents.size,
                            botSectionAgentCount = botSections.sumOf { it.agents.size },
                        )
                        when {
                        visibleCount == 0 && !state.isLoading && hiddenAgents.isNotEmpty() -> {
                            Column(
                                modifier = Modifier
                                    .fillMaxSize()
                                    .padding(top = headerTopInset + updateBannerTopSpace + 4.dp, bottom = bottomInset)
                            ) {
                                if (hasBanners) {
                                    renderHomeBanners()
                                }
                                Box(modifier = Modifier.weight(1f).fillMaxWidth()) {
                                    AllHiddenEmptyState(
                                        hiddenCount = hiddenAgents.size,
                                        onShowHidden = { showHiddenBotsSheet = true },
                                        onCreateBot = { showCreateBotDialog = true }
                                    )
                                }
                            }
                        }

                        visibleCount == 0 && !state.isLoading && state.isOffline -> {
                            Column(
                                modifier = Modifier
                                    .fillMaxSize()
                                    .padding(top = headerTopInset + updateBannerTopSpace + 4.dp, bottom = bottomInset)
                            ) {
                                if (hasBanners) {
                                    renderHomeBanners()
                                }
                                Box(modifier = Modifier.weight(1f).fillMaxWidth()) {
                                    OfflineErrorEmptyState(
                                        isReconnecting = state.isManualReconnecting,
                                        errorMessage = state.reconnectErrorMessage,
                                        onRetry = {
                                            rbHaptics.tick()
                                            repository.reconnectNow()
                                        },
                                        onOpenDiagnostics = onOpenDiagnostics
                                    )
                                }
                            }
                        }

                        visibleCount == 0 && !state.isLoading -> {
                            Column(
                                modifier = Modifier
                                    .fillMaxSize()
                                    .padding(top = headerTopInset + updateBannerTopSpace + 4.dp, bottom = bottomInset)
                            ) {
                                if (hasBanners) {
                                    renderHomeBanners()
                                }
                                Box(modifier = Modifier.weight(1f).fillMaxWidth()) {
                                    HomeEmptyState(onCreateBot = { showCreateBotDialog = true })
                                }
                            }
                        }

                        else -> {
                            Box(modifier = Modifier.fillMaxSize()) {
                                CompositionLocalProvider(LocalOverscrollFactory provides null) {
                                LazyColumn(
                                    state = listState,
                                    modifier = Modifier.fillMaxSize(),
                                    contentPadding = PaddingValues(top = headerTopInset + updateBannerTopSpace + 4.dp, bottom = bottomInset)
                                ) {
                                    if (hasBanners) {
                                        item(key = "home_banners", contentType = "home_banners") {
                                            Column(modifier = Modifier.fillMaxWidth()) {
                                                renderHomeBanners()
                                            }
                                        }
                                    }

                                    val collapsedSections = state.sectionCollapsed
                                    if (pinnedAgents.isNotEmpty()) {
                                        item(key = "pinned_strip", contentType = "pinned_strip") {
                                            PinnedStrip(
                                                pinnedAgents = pinnedAgents,
                                                allAgents = state.agents,
                                                mainAgentId = state.mainAgentId,
                                                gatewayUrl = effectiveGatewayUrl,
                                                isOffline = state.isOffline,
                                                onPrewarmAgent = { agent -> repository.prewarmChat(agent.id) },
                                                onClickAgent = { agent ->
                                                    onOpenChat(agent.id)
                                                },
                                                onLongPressAgent = { agent, bounds ->
                                                    if (state.hapticsEnabled) {
                                                        haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                                                    }
                                                    contextMenuRequest = HomeContextMenuRequest(
                                                        agent = agent,
                                                        anchorBoundsInWindow = bounds,
                                                        fromPinnedTile = true
                                                    )
                                                }
                                            )
                                        }
                                    }

                                    if (isStatusGroupedMode) {
                                        val sections = listOf(
                                            Triple(HomeGroupKey.PENDING, grouped.pending, Pair("待处理", "Needs attention")),
                                            Triple(HomeGroupKey.RUNNING, grouped.running, Pair("进行中", "In progress")),
                                            Triple(HomeGroupKey.UNREAD, grouped.unread, Pair("未读", "Unread")),
                                            Triple(HomeGroupKey.READ, grouped.read, Pair("已读", "Read"))
                                        )

                                        for ((groupKey, itemsList, labels) in sections) {
                                            if (itemsList.isEmpty()) continue
                                            val collapsed = collapsedSections[groupKey.name.lowercase()] == true

                                            item(key = "hdr_${groupKey.name}", contentType = "section_header") {
                                                SectionGroupHeader(
                                                    title = if (isZh) labels.first else labels.second,
                                                    count = itemsList.size,
                                                    collapsed = collapsed,
                                                    onToggle = { repository.toggleSectionCollapsed(groupKey, collapsed) }
                                                )
                                            }

                                            if (!collapsed) {
                                                items(
                                                    items = itemsList,
                                                    key = { "agent:${it.id}" },
                                                    contentType = { "agent_row" }
                                                ) { agent ->
                                                    val isPinned = agent.id in pinnedIdsSet
                                                    val draft = draftsByAgent[agent.id]
                                                    val outboxCount = state.outboxCountByAgent[agent.id] ?: 0
                                                    val rowMembers = groupMembersByAgentId[agent.id] ?: emptyList()
                                                    val lastAuthorName = if (agent.isGroup) agent.lastMessageAuthorId?.let { agentNamesById[it] } else null
                                                    HomeAgentRow(
                                                        agent = agent,
                                                        groupKey = groupKey,
                                                        allAgents = rowMembers,
                                                        lastAuthorNameOverride = lastAuthorName,
                                                        gatewayUrl = effectiveGatewayUrl,
                                                        isPinned = isPinned,
                                                        isMain = isMainBot(agent, state.mainAgentId),
                                                        draft = draft,
                                                        outboxCount = outboxCount,
                                                        isOffline = state.isOffline,
                                                        timeZone = state.hostSettings.userTimeZone.takeIf { state.hostSettings.userTimeZoneOverride },
                                                        isSwipeOpen = openSwipeAgentId == agent.id,
                                                        rowActions = rowActions,
                                                        isListScrolling = isListScrollingProvider,
                                                        modifier = Modifier
                                                    )
                                                }
                                            }
                                        }
                                    } else if (hasExplicitBotGroups) {
                                        val allCustomSections = state.hostSettings.sidebarSections
                                        for (group in botSections) {
                                            val secKey = "bot_${group.id}"
                                            val collapsed = (collapsedSections[secKey] ?: collapsedSections[group.id]) == true
                                            val customSec = group.section
                                            val customIdx = if (customSec != null) {
                                                allCustomSections.indexOfFirst { it.id == customSec.id }
                                            } else -1
                                            val canMoveUp = customSec != null && customIdx > 0
                                            val canMoveDown = customSec != null && customIdx >= 0 && customIdx < allCustomSections.lastIndex

                                            item(key = "bot_hdr_${group.id}", contentType = "section_header") {
                                                SectionGroupHeader(
                                                    title = group.name,
                                                    count = group.agents.size,
                                                    collapsed = collapsed,
                                                    alwaysShowCount = false,
                                                    onToggle = {
                                                        repository.toggleCustomSectionCollapsed("bot_${group.id}", collapsed)
                                                    },
                                                    onRenameSection = customSec?.let { sec -> { renamingSection = sec } },
                                                    onEditSectionBots = customSec?.let { sec -> { editingSection = sec } },
                                                    onMoveUp = if (canMoveUp) {
                                                        {
                                                            val reordered = reorderSections(allCustomSections, customSec!!.id, -1)
                                                            scope.launch {
                                                                runCatching { repository.saveSidebarSections(reordered) }
                                                                    .onSuccess { rbHaptics.tick() }
                                                                    .onFailure { snackbarMessage = failMsg(isZh, it) }
                                                            }
                                                        }
                                                    } else null,
                                                    onMoveDown = if (canMoveDown) {
                                                        {
                                                            val reordered = reorderSections(allCustomSections, customSec!!.id, +1)
                                                            scope.launch {
                                                                runCatching { repository.saveSidebarSections(reordered) }
                                                                    .onSuccess { rbHaptics.tick() }
                                                                    .onFailure { snackbarMessage = failMsg(isZh, it) }
                                                            }
                                                        }
                                                    } else null,
                                                    onDeleteSection = customSec?.let { sec -> { deletingSection = sec } }
                                                )
                                            }

                                            if (!collapsed) {
                                                if (group.agents.isEmpty() && customSec != null) {
                                                    item(key = "bot_empty_${group.id}", contentType = "section_empty") {
                                                        Row(
                                                            modifier = Modifier
                                                                .fillMaxWidth()
                                                                .clickable { editingSection = customSec }
                                                                .padding(horizontal = 20.dp, vertical = 10.dp),
                                                            verticalAlignment = Alignment.CenterVertically
                                                        ) {
                                                            Text(
                                                                text = tr("此分组暂无 Bot · 点按添加", "No Bots in this group · Tap to add"),
                                                                color = colors.textMuted,
                                                                fontSize = 13.sp
                                                            )
                                                        }
                                                    }
                                                } else {
                                                    items(
                                                        items = group.agents,
                                                        key = { "bot:${group.id}:${it.id}" },
                                                        contentType = { "agent_row" }
                                                    ) { agent ->
                                                        val groupKey = TranscriptNormalizer.classifyGroup(agent)
                                                        val isPinned = agent.id in pinnedIdsSet
                                                        val draft = draftsByAgent[agent.id]
                                                        val outboxCount = state.outboxCountByAgent[agent.id] ?: 0
                                                        val rowMembers = groupMembersByAgentId[agent.id] ?: emptyList()
                                                        val lastAuthorName = if (agent.isGroup) agent.lastMessageAuthorId?.let { agentNamesById[it] } else null
                                                        HomeAgentRow(
                                                            agent = agent,
                                                            groupKey = groupKey,
                                                            allAgents = rowMembers,
                                                            lastAuthorNameOverride = lastAuthorName,
                                                            gatewayUrl = effectiveGatewayUrl,
                                                            isPinned = isPinned,
                                                            isMain = isMainBot(agent, state.mainAgentId),
                                                            draft = draft,
                                                            outboxCount = outboxCount,
                                                            isOffline = state.isOffline,
                                                            timeZone = state.hostSettings.userTimeZone.takeIf { state.hostSettings.userTimeZoneOverride },
                                                            isSwipeOpen = openSwipeAgentId == agent.id,
                                                            rowActions = rowActions,
                                                            isListScrolling = isListScrollingProvider,
                                                            modifier = Modifier
                                                        )
                                                    }
                                                }
                                            }
                                        }
                                    } else {
                                        items(
                                            items = flatAgents,
                                            key = { "flat:${it.id}" },
                                            contentType = { "agent_row" }
                                        ) { agent ->
                                            val groupKey = TranscriptNormalizer.classifyGroup(agent)
                                            val isPinned = agent.id in pinnedIdsSet
                                            val draft = draftsByAgent[agent.id]
                                            val outboxCount = state.outboxCountByAgent[agent.id] ?: 0
                                            val rowMembers = groupMembersByAgentId[agent.id] ?: emptyList()
                                            val lastAuthorName = if (agent.isGroup) agent.lastMessageAuthorId?.let { agentNamesById[it] } else null
                                            HomeAgentRow(
                                                agent = agent,
                                                groupKey = groupKey,
                                                allAgents = rowMembers,
                                                lastAuthorNameOverride = lastAuthorName,
                                                gatewayUrl = effectiveGatewayUrl,
                                                isPinned = isPinned,
                                                isMain = isMainBot(agent, state.mainAgentId),
                                                draft = draft,
                                                outboxCount = outboxCount,
                                                isOffline = state.isOffline,
                                                timeZone = state.hostSettings.userTimeZone.takeIf { state.hostSettings.userTimeZoneOverride },
                                                isSwipeOpen = openSwipeAgentId == agent.id,
                                                rowActions = rowActions,
                                                isListScrolling = isListScrollingProvider,
                                                modifier = Modifier
                                            )
                                        }
                                    }

                                    if (hiddenAgents.isNotEmpty() && !isFiltered) {
                                        item(key = "hidden_chats_row", contentType = "hidden_chats_row") {
                                            HiddenChatsSectionRow(
                                                count = hiddenAgents.size,
                                                onClick = { showHiddenBotsSheet = true }
                                            )
                                        }
                                    }
                                }
                                }

                                // Floating offscreen unread/attention jump pills (isolated scope so LazyColumn never recomposes on scroll)
                                HomeUnreadJumpPillsOverlay(
                                    listState = listState,
                                    rowGroupKeys = rowGroupKeys,
                                    topPadding = headerTopInset + updateBannerTopSpace + 6.dp,
                                    bottomPadding = bottomInset + 6.dp,
                                    onJump = { idx ->
                                        rbHaptics.tick()
                                        scope.launch {
                                            listState.animateScrollToItem(idx.coerceAtLeast(0))
                                        }
                                    }
                                )
                            }
                        }
                    }
                    }
                }

                // Subtle top PaperFade gradient (transparent floating header — trimmed so cards stay crisp)
                val topFadeBrush = remember(colors.bgPaper) {
                    Brush.verticalGradient(
                        colors = listOf(
                            colors.bgPaper.copy(alpha = 0.94f),
                            colors.bgPaper.copy(alpha = 0.58f),
                            Color.Transparent
                        )
                    )
                }
                Box(
                    modifier = Modifier
                        .align(Alignment.TopCenter)
                        .fillMaxWidth()
                        .height(headerTopInset + 10.dp)
                        .background(topFadeBrush)
                )

                // Transparent Floating Top Bar (Avatar left; Failures/Bell/Plus right)
                Box(
                    modifier = Modifier
                        .align(Alignment.TopCenter)
                        .fillMaxWidth()
                        .padding(top = statusTop)
                ) {
                    HomeTopBar(
                        state = state,
                        hasAppUpdate = hasAppUpdate,
                        failedSendsCount = totalFailedSends,
                        voiceCallController = voiceCallController,
                        onOpenActiveCall = {
                            val callAgentId = voiceCallController?.activeAgent?.id
                            if (!callAgentId.isNullOrBlank()) {
                                onOpenChat(callAgentId)
                            }
                            voiceCallController?.expandSheet()
                        },
                        onAvatarClick = {
                            rbHaptics.tick()
                            onOpenSettings()
                        },
                        onAvatarLongClick = {
                            rbHaptics.tick()
                            showAccountSwitcherSheet = true
                        },
                        onFailuresClick = {
                            rbHaptics.tick()
                            showFailuresSheet = true
                        },
                        onBellClick = {
                            rbHaptics.tick()
                            val nextMode = repository.toggleListArrangement()
                            val msg = if (nextMode == "lastMessage") {
                                zhEn(
                                    isZh,
                                    "会话列表：待处理 → 进行中 → 未读 → 已读（长按铃铛打开通知中心）",
                                    "Chats: needs attention → in progress → unread → read (long-press for notifications)"
                                )
                            } else {
                                zhEn(
                                    isZh,
                                    "会话列表：默认 BOT 分组（长按铃铛打开通知中心）",
                                    "Chats: default Bot grouping (long-press for notifications)"
                                )
                            }
                            activeToast?.cancel()
                            activeToast = Toast.makeText(context, msg, Toast.LENGTH_SHORT).also { it.show() }
                        },
                        onBellLongClick = {
                            rbHaptics.tick()
                            showNotificationsSheet = true
                        },
                        onPlusBoundsChanged = { plusButtonBounds = it },
                        onPlusClick = {
                            rbHaptics.lightClick()
                            contextMenuRequest = null
                            plusMenuAnchorBounds = plusButtonBounds
                        }
                    )
                }

                // Subtle bottom ScrollEdgeFade gradient behind floating bar
                val bottomFadeBrush = remember(colors.bgPaper) {
                    Brush.verticalGradient(
                        colors = listOf(
                            Color.Transparent,
                            colors.bgPaper.copy(alpha = 0.72f),
                            colors.bgPaper.copy(alpha = 0.96f),
                            colors.bgPaper
                        )
                    )
                }
                Box(
                    modifier = Modifier
                        .align(Alignment.BottomCenter)
                        .fillMaxWidth()
                        .height(bottomInset + 4.dp)
                        .background(bottomFadeBrush)
                )

                // Opaque floating Update Ready/Available card cleanly below TopBar (never washed out by PaperFade)
                AnimatedVisibility(
                    visible = showUpdateBanner,
                    enter = fadeIn(tween(200)) + slideInVertically(tween(220)) { -it / 2 },
                    exit = fadeOut(tween(150)) + slideOutVertically(tween(180)) { -it / 2 },
                    modifier = Modifier
                        .align(Alignment.TopCenter)
                        .fillMaxWidth()
                        .padding(top = headerTopInset + 4.dp, start = 16.dp, end = 16.dp)
                        .zIndex(25f)
                ) {
                    HomeUpdateCard(
                        updateState = updateState,
                        updateInfo = updateInfo,
                        updateProgress = updateProgress,
                        onOpenUpdate = { openUpdatesPage(false) },
                        onActionClick = { openUpdatesPage(updateState == AppUpdater.STATE_READY) },
                        onDismiss = {
                            repository.dismissUpdateBanner(updateInfo?.availableVersionCode ?: 0L)
                        }
                    )
                }

                // Opaque floating Offline/Disconnected card cleanly above the bottom search bar
                AnimatedVisibility(
                    visible = showOfflineFloatingBar,
                    enter = fadeIn(tween(200)) + slideInVertically(tween(220)) { it / 2 },
                    exit = fadeOut(tween(150)) + slideOutVertically(tween(180)) { it / 2 },
                    modifier = Modifier
                        .align(Alignment.BottomCenter)
                        .fillMaxWidth()
                        .padding(
                            start = 16.dp,
                            end = 16.dp,
                            bottom = maxOf(innerPadding.calculateBottomPadding(), navBottom) + 74.dp
                        )
                        .zIndex(24f)
                ) {
                    HomeOfflineCard(
                        isReconnecting = state.isManualReconnecting,
                        errorMessage = state.reconnectErrorMessage,
                        onRetryConnect = {
                            rbHaptics.tick()
                            repository.reconnectNow()
                        },
                        onOpenDiagnostics = {
                            rbHaptics.tick()
                            onOpenDiagnostics()
                        },
                        onSwitchAccount = { showAccountSwitcherSheet = true }
                    )
                }

                // Bottom floating bar (Connectors 4-squares+ button + Search pill)
                val isAdminRole = remember(context) {
                    Storage.getAccountRole(context).equals("admin", ignoreCase = true)
                }
                HomeFloatingBottomBar(
                    modifier = Modifier
                        .align(Alignment.BottomCenter)
                        .padding(
                            start = 18.dp,
                            end = 18.dp,
                            bottom = maxOf(innerPadding.calculateBottomPadding(), navBottom) + 14.dp
                        )
                        .zIndex(25f),
                    showConnectors = isAdminRole,
                    showWorkbench = workbenchTabs.isNotEmpty(),
                    onConnectorsClick = onOpenConnectors,
                    onWorkbenchClick = {
                        rbHaptics.tick()
                        onOpenWorkbench(null)
                    },
                    onSearchClick = {
                        rbHaptics.tick()
                        isSearchActive = true
                    }
                )
            }
        }

        // Layer 2: 1:1 Android 1.31.0 Full-Screen In-Place Search Crossfade Overlay
        AnimatedVisibility(
            visible = isSearchActive,
            enter = fadeIn(tween(180)),
            exit = fadeOut(tween(150))
        ) {
            HomeSearchOverlay(
                repository = repository,
                gatewayUrl = gatewayUrl,
                query = searchQuery,
                onQueryChange = { searchQuery = it },
                filter = searchFilter,
                onFilterChange = { searchFilterId = it.id },
                listState = searchListState,
                cacheSnapshot = searchCacheSnapshot,
                onClose = {
                    isSearchActive = false
                    searchQuery = ""
                    searchFilterId = HomeSearchFilter.ALL.id
                    searchCacheSnapshot.clear()
                },
                onOpenAgent = { agentId ->
                    onOpenChat(agentId)
                },
                onOpenMessageHit = { agentId, entryId ->
                    onOpenChatEntry(agentId, entryId)
                },
                onOpenRoutine = { agentId ->
                    onOpenBotDetail(agentId)
                },
                onOpenSetting = { target ->
                    onOpenSettingsTarget(target)
                },
                onLongPressAgent = { agent, bounds ->
                    if (state.hapticsEnabled) {
                        haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                    }
                    plusMenuAnchorBounds = null
                    contextMenuRequest = HomeContextMenuRequest(
                        agent = agent,
                        anchorBoundsInWindow = bounds,
                        fromPinnedTile = false
                    )
                }
            )
        }

        // Layer 3: iOS Peek & Pop style long-press preview card & context menu + Top-Bar '+' Popover
        AndroidSandMenuOverlay(
            request = contextMenuRequest,
            isPinnedFor = { target -> target.id in state.hostSettings.pinnedAgentIds },
            isUnreadFor = { target ->
                TranscriptNormalizer.classifyGroup(target) == HomeGroupKey.UNREAD || target.hasUnread || target.unreadCount > 0
            },
            sections = state.hostSettings.sidebarSections,
            mainAgentId = state.mainAgentId,
            allAgents = state.agents,
            gatewayUrl = effectiveGatewayUrl,
            initialPreviewBubbles = { id -> repository.getPeekPreviewBubblesFromMemory(id, 4) },
            loadPreviewBubbles = { id -> repository.loadPeekPreviewBubbles(id, 4) },
            onOpenChat = { target ->
                contextMenuRequest = null
                repository.primeChatFromMemoryCache(target.id)
                onOpenChat(target.id)
            },
            onDismiss = { contextMenuRequest = null },
            onToggleUnread = { target ->
                val wasUnread = TranscriptNormalizer.classifyGroup(target) == HomeGroupKey.UNREAD || target.hasUnread || target.unreadCount > 0
                contextMenuRequest = null
                scope.launch {
                    runCatching { repository.setAgentUnread(target.id, !wasUnread) }
                        .onFailure { snackbarMessage = failMsg(isZh, it) }
                }
            },
            onTogglePin = { target ->
                val wasPinned = target.id in state.hostSettings.pinnedAgentIds
                contextMenuRequest = null
                scope.launch {
                    runCatching { repository.togglePinAgent(target.id) }
                        .onSuccess {
                            snackbarMessage = if (wasPinned) zhEn(isZh, "已取消置顶", "Unpinned") else zhEn(isZh, "已置顶", "Pinned")
                        }
                        .onFailure { snackbarMessage = failMsg(isZh, it) }
                }
            },
            onToggleMainBot = { target ->
                val wasMain = isMainBot(target, state.mainAgentId)
                contextMenuRequest = null
                scope.launch {
                    runCatching { repository.setMainAgent(if (wasMain) null else target.id) }
                        .onSuccess {
                            rbHaptics.confirm()
                            val msg = if (wasMain) {
                                zhEn(isZh, "已取消主 Bot 标记", "Cleared Main Bot")
                            } else {
                                zhEn(isZh, "已将 ${target.name} 设为主 Bot", "Set ${target.name} as Main Bot")
                            }
                            activeToast?.cancel()
                            activeToast = Toast.makeText(context, msg, Toast.LENGTH_SHORT).also { it.show() }
                        }
                        .onFailure { snackbarMessage = failMsg(isZh, it) }
                }
            },
            onMoveToSection = { target, targetSecId, targetSecName ->
                contextMenuRequest = null
                scope.launch {
                    runCatching { repository.moveAgentToSection(target.id, targetSecId) }
                        .onSuccess {
                            rbHaptics.confirm()
                            val msg = if (targetSecName != null) {
                                zhEn(isZh, "已将 ${target.name} 移入「$targetSecName」", "Moved ${target.name} to \"$targetSecName\"")
                            } else {
                                zhEn(isZh, "已将 ${target.name} 移回其他 Bot", "Moved ${target.name} out of group")
                            }
                            activeToast?.cancel()
                            activeToast = Toast.makeText(context, msg, Toast.LENGTH_SHORT).also { it.show() }
                        }
                        .onFailure { snackbarMessage = failMsg(isZh, it) }
                }
            },
            onCreateNewSection = { target ->
                contextMenuRequest = null
                createSectionPreselectedAgentId = target.id
                showCreateSectionSheet = true
            },
            onRename = { target ->
                contextMenuRequest = null
                renamingAgent = target
            },
            onHide = { target ->
                contextMenuRequest = null
                scope.launch {
                    runCatching { repository.hideAgent(target.id) }
                        .onSuccess { snackbarMessage = zhEn(isZh, "已隐藏 ${target.name}", "${target.name} hidden") }
                        .onFailure { snackbarMessage = failMsg(isZh, it) }
                }
            },
            onCopyId = { target ->
                contextMenuRequest = null
                val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
                cm?.setPrimaryClip(ClipData.newPlainText("Bot ID", target.id))
                rbHaptics.tick()
                activeToast?.cancel()
                activeToast = Toast.makeText(
                    context,
                    zhEn(isZh, "已复制 Bot ID：${target.id}", "Copied Bot ID: ${target.id}"),
                    Toast.LENGTH_SHORT
                ).also { it.show() }
            },
            onDelete = { target ->
                contextMenuRequest = null
                deleteConfirmAgent = target
            }
        )

        val plusMenuItems = remember(isZh) {
            listOf(
                SandMenuActionItem(
                    label = zhEn(isZh, "新建 Bot", "New Bot"),
                    icon = Icons.Rounded.SmartToy,
                    onClick = {
                        plusMenuAnchorBounds = null
                        showCreateBotDialog = true
                    }
                ),
                SandMenuActionItem(
                    label = zhEn(isZh, "导入 Bot 模板", "Import Template"),
                    icon = Icons.Rounded.IosShare,
                    onClick = {
                        plusMenuAnchorBounds = null
                        showImportTemplateSheet = true
                    }
                ),
                SandMenuActionItem(
                    label = zhEn(isZh, "新建群组", "New Group"),
                    icon = Icons.Rounded.Groups,
                    onClick = {
                        plusMenuAnchorBounds = null
                        showCreateGroupSheet = true
                    }
                ),
                SandMenuActionItem(
                    label = zhEn(isZh, "新建分组", "New Section"),
                    icon = Icons.Rounded.ViewAgenda,
                    onClick = {
                        plusMenuAnchorBounds = null
                        createSectionPreselectedAgentId = null
                        showCreateSectionSheet = true
                    }
                )
            )
        }
        AndroidSandMenuOverlay(
            anchorBoundsInWindow = plusMenuAnchorBounds,
            items = plusMenuItems,
            fitsContent = true,
            onDismiss = { plusMenuAnchorBounds = null }
        )
    }

    if (showCreateSectionSheet || editingSection != null) {
        val targetSec = editingSection
        CreateSectionSheet(
            agents = state.agents.filter { !it.isHiddenFromSidebar },
            gatewayUrl = gatewayUrl,
            existingSection = targetSec,
            preselectedAgentIds = targetSec?.agentIds ?: listOfNotNull(createSectionPreselectedAgentId),
            onDismiss = {
                showCreateSectionSheet = false
                editingSection = null
                createSectionPreselectedAgentId = null
            },
            onSave = { sectionName, pickedIds ->
                val secToEdit = targetSec
                showCreateSectionSheet = false
                editingSection = null
                createSectionPreselectedAgentId = null
                scope.launch {
                    runCatching {
                        if (secToEdit == null) {
                            repository.createSidebarSection(sectionName, pickedIds)
                        } else {
                            val updated = state.hostSettings.sidebarSections.map { sec ->
                                if (sec.id == secToEdit.id) {
                                    sec.copy(name = sectionName.trim(), title = sectionName.trim(), agentIds = pickedIds.distinct())
                                } else {
                                    sec.copy(agentIds = sec.agentIds.filterNot { it in pickedIds })
                                }
                            }
                            repository.saveSidebarSections(updated)
                        }
                    }.onSuccess {
                        rbHaptics.confirm()
                        val toastMsg = if (secToEdit == null) {
                            zhEn(isZh, "已创建分组「$sectionName」", "Created section \"$sectionName\"")
                        } else {
                            zhEn(isZh, "已更新分组「$sectionName」", "Updated section \"$sectionName\"")
                        }
                        activeToast?.cancel()
                        activeToast = Toast.makeText(context, toastMsg, Toast.LENGTH_SHORT).also { it.show() }
                    }.onFailure {
                        rbHaptics.reject()
                        snackbarMessage = failMsg(isZh, it)
                    }
                }
            }
        )
    }

    renamingSection?.let { sec ->
        var nextName by remember(sec.id) { mutableStateOf(sec.displayTitle) }
        AlertDialog(
            onDismissRequest = { renamingSection = null },
            containerColor = colors.bgCard,
            title = { Text(tr("重命名分组", "Rename Section"), color = colors.textPrimary) },
            text = {
                OutlinedTextField(
                    value = nextName,
                    onValueChange = { nextName = it.take(32) },
                    label = { Text(tr("分组名称", "Section name")) },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth()
                )
            },
            confirmButton = {
                TextButton(
                    enabled = nextName.isNotBlank(),
                    onClick = {
                        val trimmed = SidebarSection.normalizeTitle(nextName)
                        renamingSection = null
                        if (trimmed.isNotEmpty()) {
                            scope.launch {
                                runCatching { repository.renameSidebarSection(sec.id, trimmed) }
                                    .onSuccess {
                                        rbHaptics.confirm()
                                        activeToast?.cancel()
                                        activeToast = Toast.makeText(
                                            context,
                                            zhEn(isZh, "已重命名为「$trimmed」", "Renamed to \"$trimmed\""),
                                            Toast.LENGTH_SHORT
                                        ).also { it.show() }
                                    }
                                    .onFailure { snackbarMessage = failMsg(isZh, it) }
                            }
                        }
                    }
                ) {
                    Text(tr("保存", "Save"))
                }
            },
            dismissButton = {
                TextButton(onClick = { renamingSection = null }) {
                    Text(tr("取消", "Cancel"), color = colors.textPrimary)
                }
            }
        )
    }

    deletingSection?.let { sec ->
        AlertDialog(
            onDismissRequest = { deletingSection = null },
            containerColor = colors.bgCard,
            title = { Text(tr("删除分组？", "Delete section?"), color = colors.textPrimary) },
            text = {
                Text(
                    tr("将删除分组「${sec.displayTitle}」，其中的 Bot 会回到「其他 Bot」，不会被删除。", "Section \"${sec.displayTitle}\" will be removed. Its Bots stay in \"All Bots\"."),
                    color = colors.textSecondary
                )
            },
            confirmButton = {
                TextButton(onClick = {
                    deletingSection = null
                    scope.launch {
                        runCatching { repository.deleteSidebarSection(sec.id) }
                            .onSuccess {
                                rbHaptics.confirm()
                                activeToast?.cancel()
                                activeToast = Toast.makeText(
                                    context,
                                    zhEn(isZh, "已删除分组「${sec.displayTitle}」", "Deleted section \"${sec.displayTitle}\""),
                                    Toast.LENGTH_SHORT
                                ).also { it.show() }
                            }
                            .onFailure { snackbarMessage = failMsg(isZh, it) }
                    }
                }) {
                    Text(tr("删除", "Delete"), color = colors.danger)
                }
            },
            dismissButton = {
                TextButton(onClick = { deletingSection = null }) {
                    Text(tr("取消", "Cancel"), color = colors.textPrimary)
                }
            }
        )
    }

    renamingAgent?.let { target ->
        var nextName by remember(target.id) { mutableStateOf(target.name) }
        var saving by remember { mutableStateOf(false) }
        AlertDialog(
            onDismissRequest = { if (!saving) renamingAgent = null },
            containerColor = colors.bgCard,
            title = { Text(tr("重命名", "Rename"), color = colors.textPrimary) },
            text = {
                OutlinedTextField(
                    value = nextName,
                    onValueChange = { nextName = it.take(48) },
                    label = { Text(tr("名称", "Name")) },
                    singleLine = true,
                    enabled = !saving,
                    modifier = Modifier.fillMaxWidth()
                )
            },
            confirmButton = {
                TextButton(
                    enabled = nextName.trim().isNotEmpty() && !saving,
                    onClick = {
                        val trimmed = nextName.trim()
                        saving = true
                        scope.launch {
                            runCatching {
                                repository.api.updateAgent(id = target.id, name = trimmed)
                                repository.refreshHomeFromHost()
                            }.onSuccess {
                                saving = false
                                renamingAgent = null
                                rbHaptics.confirm()
                                activeToast?.cancel()
                                activeToast = Toast.makeText(
                                    context,
                                    zhEn(isZh, "已重命名为「$trimmed」", "Renamed to \"$trimmed\""),
                                    Toast.LENGTH_SHORT
                                ).also { it.show() }
                            }.onFailure { err ->
                                saving = false
                                snackbarMessage = failMsg(isZh, err)
                            }
                        }
                    }
                ) {
                    Text(tr("保存", "Save"))
                }
            },
            dismissButton = {
                TextButton(enabled = !saving, onClick = { renamingAgent = null }) {
                    Text(tr("取消", "Cancel"), color = colors.textPrimary)
                }
            }
        )
    }

    moveToGroupAgent?.let { target ->
        MoveToGroupSheet(
            agent = target,
            sections = state.hostSettings.sidebarSections,
            onDismiss = { moveToGroupAgent = null },
            onSelectSection = { targetSecId, targetSecName ->
                moveToGroupAgent = null
                scope.launch {
                    runCatching { repository.moveAgentToSection(target.id, targetSecId) }
                        .onSuccess {
                            rbHaptics.confirm()
                            val msg = if (targetSecName != null) {
                                zhEn(isZh, "已将 ${target.name} 移入「$targetSecName」", "Moved ${target.name} to \"$targetSecName\"")
                            } else {
                                zhEn(isZh, "已将 ${target.name} 移回其他 Bot", "Moved ${target.name} out of group")
                            }
                            activeToast?.cancel()
                            activeToast = Toast.makeText(context, msg, Toast.LENGTH_SHORT).also { it.show() }
                        }
                        .onFailure { snackbarMessage = failMsg(isZh, it) }
                }
            },
            onCreateNewSection = {
                moveToGroupAgent = null
                createSectionPreselectedAgentId = target.id
                showCreateSectionSheet = true
            }
        )
    }

    if (showCreateBotDialog) {
        CreateBotSheet(
            repository = repository,
            onDismiss = { showCreateBotDialog = false },
            onCreated = { id ->
                showCreateBotDialog = false
                onOpenChat(id)
            }
        )
    }

    if (showCreateGroupSheet) {
        CreateGroupSheet(
            repository = repository,
            agents = state.agents,
            gatewayUrl = gatewayUrl,
            onDismiss = { showCreateGroupSheet = false },
            onCreated = { id ->
                showCreateGroupSheet = false
                onOpenChat(id)
            }
        )
    }



    deleteConfirmAgent?.let { target ->
        AlertDialog(
            onDismissRequest = { deleteConfirmAgent = null },
            containerColor = colors.bgCard,
            title = { Text(tr("删除 Bot？", "Delete Bot?"), color = colors.textPrimary) },
            text = {
                Text(
                    tr("将删除 ${target.name} 及其本地缓存。", "This will delete ${target.name} and its conversation history."),
                    color = colors.textSecondary
                )
            },
            confirmButton = {
                TextButton(onClick = {
                    val toDelete = target
                    deleteConfirmAgent = null
                    scope.launch {
                        runCatching { repository.deleteAgent(toDelete.id) }
                            .onSuccess { snackbarMessage = zhEn(isZh, "已删除 ${toDelete.name}", "${toDelete.name} deleted") }
                            .onFailure { snackbarMessage = failMsg(isZh, it) }
                    }
                }) {
                    Text(tr("删除", "Delete"), color = colors.danger)
                }
            },
            dismissButton = {
                TextButton(onClick = { deleteConfirmAgent = null }) {
                    Text(tr("取消", "Cancel"), color = colors.textPrimary)
                }
            }
        )
    }

    if (showHiddenBotsSheet) {
        HiddenBotsSheet(
            hiddenAgents = hiddenAgents,
            allAgents = state.agents,
            gatewayUrl = gatewayUrl,
            onDismiss = { showHiddenBotsSheet = false },
            onShowHelp = { showHiddenHelpSheet = true },
            onOpenChat = { agentId ->
                showHiddenBotsSheet = false
                onOpenChat(agentId)
            },
            onUnhide = { agent ->
                val wasLastHidden = hiddenAgents.size <= 1
                scope.launch {
                    runCatching {
                        repository.unhideAgent(agent.id)
                    }.onSuccess {
                        rbHaptics.confirm()
                        if (wasLastHidden) showHiddenBotsSheet = false
                        activeToast?.cancel()
                        activeToast = Toast.makeText(
                            context,
                            zhEn(isZh, "已恢复显示 ${agent.name}", "Unhid ${agent.name}"),
                            Toast.LENGTH_SHORT
                        ).also { it.show() }
                    }.onFailure {
                        rbHaptics.reject()
                        activeToast?.cancel()
                        activeToast = Toast.makeText(
                            context,
                            failMsg(isZh, it),
                            Toast.LENGTH_LONG
                        ).also { t -> t.show() }
                    }
                }
            }
        )
    }

    if (showHiddenHelpSheet) {
        HiddenChatsHelpSheet(
            hiddenCount = hiddenAgents.size,
            onDismiss = { showHiddenHelpSheet = false }
        )
    }

    if (showImportTemplateSheet) {
        dev.rokbot.app.ui.detail.BotShareSheet(
            agent = null,
            repository = repository,
            gatewayUrl = effectiveGatewayUrl,
            initialTab = 1,
            onDismiss = { showImportTemplateSheet = false },
            onImported = { created ->
                showImportTemplateSheet = false
                if (created.id.isNotBlank()) onOpenChat(created.id)
            }
        )
    }

    if (showFailuresSheet) {
        FailuresCenterSheet(
            repository = repository,
            agents = state.agents,
            gatewayUrl = effectiveGatewayUrl,
            onDismiss = { showFailuresSheet = false },
            onOpenAgent = { agentId ->
                showFailuresSheet = false
                onOpenChat(agentId)
            }
        )
    }

    if (showNotificationsSheet) {
        NotificationHistorySheet(
            repository = repository,
            gatewayUrl = gatewayUrl,
            onDismiss = { showNotificationsSheet = false },
            onOpenAgent = { agentId ->
                showNotificationsSheet = false
                onOpenChat(agentId)
            },
            onOpenNotificationSettings = {
                showNotificationsSheet = false
                onOpenNotificationSettings()
            }
        )
    }

    if (showAccountSwitcherSheet) {
        AccountSwitcherSheet(
            repository = repository,
            state = state,
            onDismiss = { showAccountSwitcherSheet = false },
            onAddNewAccount = {
                showAccountSwitcherSheet = false
                showAddAccountLogin = true
            },
            onSwitched = {
                workbenchWebViewCache?.clearAndDestroy()
                showAccountSwitcherSheet = false
            },
            onSignedOut = {
                workbenchWebViewCache?.clearAndDestroy()
                showAccountSwitcherSheet = false
            },
            onOpenSettings = onOpenSettings
        )
    }

    if (showAddAccountLogin) {
        BackHandler(enabled = !isBackSwipePreview) { showAddAccountLogin = false }
        Surface(
            modifier = Modifier.fillMaxSize(),
            color = colors.bgPaper
        ) {
            PairingScreen(
                repository = repository,
                isModal = true,
                forceLoginForm = true,
                onPairedSuccess = {
                    workbenchWebViewCache?.clearAndDestroy()
                    showAddAccountLogin = false
                    repository.onPairingStateChanged()
                },
                onBack = { showAddAccountLogin = false },
                onOpenAbout = { NativeActivityLauncher.launchAbout(context) }
            )
        }
    }

    if (showModelSettingsOverlay) {
        BackHandler(enabled = !isBackSwipePreview) { showModelSettingsOverlay = false }
        Surface(
            modifier = Modifier.fillMaxSize(),
            color = colors.bgPaper
        ) {
            ModelSettingsSubpage(
                repository = repository,
                onBack = { showModelSettingsOverlay = false }
            )
        }
    }
}

private fun zhEn(isZh: Boolean, zh: String, en: String): String = if (isZh) zh else en

private fun failMsg(isZh: Boolean, err: Throwable): String =
    (if (isZh) "操作失败：" else "Action failed: ") + (err.message ?: if (isZh) "未知错误" else "unknown error")

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun HomeTopBar(
    state: HomeUiState,
    hasAppUpdate: Boolean,
    failedSendsCount: Int,
    voiceCallController: VoiceCallSessionController? = null,
    onOpenActiveCall: () -> Unit = {},
    onAvatarClick: () -> Unit,
    onAvatarLongClick: () -> Unit,
    onFailuresClick: () -> Unit,
    onBellClick: () -> Unit,
    onBellLongClick: () -> Unit,
    onPlusBoundsChanged: (Rect) -> Unit,
    onPlusClick: () -> Unit
) {
    val colors = RokBotPalette
    val context = LocalContext.current
    val accountDesc = tr("账号", "Account")

    Row(
        modifier = Modifier
            .fillMaxWidth()
            .padding(start = 18.dp, end = 18.dp, top = 6.dp, bottom = 8.dp),
        verticalAlignment = Alignment.CenterVertically
    ) {
        // User Avatar with crisp 1dp outer border ring + optional update dot + Account accessibility label
        val avatarInteraction = remember { MutableInteractionSource() }
        Box(
            modifier = Modifier
                .sizeIn(minWidth = RokBotSize.minTouchTarget, minHeight = RokBotSize.minTouchTarget)
                .semantics { contentDescription = accountDesc },
            contentAlignment = Alignment.Center
        ) {
            Surface(
                shape = CircleShape,
                color = colors.glassSurface,
                border = BorderStroke(1.dp, colors.glassStroke),
                shadowElevation = 0.dp,
                tonalElevation = 0.dp,
                modifier = Modifier
                    .size(RokBotSize.circleButton)
                    .rokBotPressScale(pressedScale = 0.95f, interactionSource = avatarInteraction)
                    .rokBotSoftShadow(isCircle = true)
                    .clip(CircleShape)
                    .combinedClickable(
                        interactionSource = avatarInteraction,
                        indication = null,
                        onClick = onAvatarClick,
                        onLongClick = onAvatarLongClick
                    )
            ) {
                val profileUrl = state.profile.avatarDataUrl?.takeIf { it.isNotBlank() }
                Box(
                    modifier = Modifier
                        .fillMaxSize()
                        .padding(2.dp)
                        .clip(CircleShape)
                ) {
                    val deviceId = remember(context) { Storage.getDeviceId(context) ?: "user" }
                    val fallbackDisplayName = remember(context) { Storage.getAccountDisplayName(context) ?: "Me" }
                    SingleAvatarCore(
                        id = deviceId,
                        name = state.profile.displayName.ifBlank { fallbackDisplayName },
                        avatarUrl = profileUrl,
                        size = RokBotSize.circleButton - 4.dp
                    )
                }
            }
            if (hasAppUpdate) {
                Box(
                    modifier = Modifier
                        .align(Alignment.TopEnd)
                        .padding(3.dp)
                        .size(11.dp)
                        .clip(CircleShape)
                        .background(colors.bgPaper)
                        .padding(1.5.dp)
                        .clip(CircleShape)
                        .background(colors.blueAccent)
                )
            }
        }

        Spacer(Modifier.weight(1f))

        if (voiceCallController != null && voiceCallController.shouldShowMinimizedButton()) {
            val activeCallee = state.agents.firstOrNull { it.id == voiceCallController.activeAgent?.id } ?: voiceCallController.activeAgent
            MinimizedCallTopBarButton(
                elapsedSec = voiceCallController.elapsedSec,
                phase = voiceCallController.phase,
                isMuted = voiceCallController.isMuted,
                onClick = onOpenActiveCall,
                agent = activeCallee
            )
            Spacer(Modifier.width(6.dp))
        }

        if (failedSendsCount > 0) {
            CircleIconButton(
                icon = Icons.Rounded.ErrorOutline,
                contentDescription = tr("发送失败队列", "Failed sends"),
                tint = colors.danger,
                badgeCount = failedSendsCount,
                onClick = onFailuresClick
            )
            Spacer(Modifier.width(4.dp))
        }

        NotificationBellButton(
            groupedMode = state.listArrangement == "lastMessage",
            unreadCount = state.unreadNotificationCount,
            onClick = onBellClick,
            onLongClick = onBellLongClick
        )
        Spacer(Modifier.width(4.dp))
        CircleIconButton(
            icon = Icons.Rounded.Add,
            contentDescription = tr("新建", "New"),
            onClick = onPlusClick,
            modifier = Modifier.onGloballyPositioned { onPlusBoundsChanged(it.boundsInWindow()) }
        )
    }
}

@Composable
private fun UnreadFilterBar(
    activeFilter: String,
    unreadCount: Int,
    attentionCount: Int,
    unreadNotificationCount: Int = 0,
    onSelectFilter: (String) -> Unit,
    onMarkAllRead: (() -> Unit)? = null,
    onOpenNotifications: () -> Unit = {}
) {
    val colors = RokBotPalette
    val isZh = LocalIsChinese.current
    val options = buildList {
        add(Triple("all", if (isZh) "全部" else "All", 0))
        add(Triple("unread", if (isZh) "未读" else "Unread", unreadCount))
        if (attentionCount > 0 || activeFilter == "attention") {
            add(Triple("attention", if (isZh) "待处理" else "Needs attention", attentionCount))
        }
    }

    Row(
        modifier = Modifier
            .fillMaxWidth()
            .horizontalScroll(rememberScrollState())
            .padding(horizontal = 18.dp, vertical = 4.dp),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
        verticalAlignment = Alignment.CenterVertically
    ) {
        options.forEach { (id, label, badge) ->
            val isSelected = activeFilter == id
            val fullText = if (badge > 0) "$label · $badge" else label
            Surface(
                onClick = { onSelectFilter(id) },
                shape = RoundedCornerShape(RokBotRadius.pill),
                color = if (isSelected) colors.accent else colors.bgSurface2,
                modifier = Modifier
                    .height(30.dp)
                    .semantics { selected = isSelected }
            ) {
                Box(
                    modifier = Modifier.padding(horizontal = 12.dp),
                    contentAlignment = Alignment.Center
                ) {
                    Text(
                        text = fullText,
                        color = if (isSelected) colors.accentText else colors.textSecondary,
                        fontSize = 13.sp,
                        fontWeight = if (isSelected) FontWeight.SemiBold else FontWeight.Medium,
                        maxLines = 1
                    )
                }
            }
        }
        if (unreadCount > 0 && onMarkAllRead != null) {
            Surface(
                onClick = onMarkAllRead,
                shape = RoundedCornerShape(RokBotRadius.pill),
                color = HOME_SWIPE_READ_BLUE.copy(alpha = if (colors.isDark) 0.22f else 0.12f),
                border = BorderStroke(RokBotSize.border, HOME_SWIPE_READ_BLUE.copy(alpha = 0.35f)),
                modifier = Modifier.height(30.dp)
            ) {
                Row(
                    modifier = Modifier.padding(horizontal = 11.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(4.dp)
                ) {
                    Icon(
                        imageVector = Icons.Rounded.DoneAll,
                        contentDescription = null,
                        tint = HOME_SWIPE_READ_BLUE,
                        modifier = Modifier.size(14.dp)
                    )
                    Text(
                        text = tr("全部已读", "Mark all read"),
                        color = HOME_SWIPE_READ_BLUE,
                        fontSize = 12.5.sp,
                        fontWeight = FontWeight.SemiBold,
                        maxLines = 1
                    )
                }
            }
        }
        if (unreadNotificationCount > 0) {
            Surface(
                onClick = onOpenNotifications,
                shape = RoundedCornerShape(RokBotRadius.pill),
                color = colors.warning.copy(alpha = if (colors.isDark) 0.2f else 0.14f),
                border = BorderStroke(RokBotSize.border, colors.warning.copy(alpha = 0.45f)),
                modifier = Modifier.height(30.dp)
            ) {
                Row(
                    modifier = Modifier.padding(horizontal = 11.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(4.dp)
                ) {
                    Icon(
                        imageVector = Icons.Rounded.NotificationsNone,
                        contentDescription = null,
                        tint = colors.warning,
                        modifier = Modifier.size(14.dp)
                    )
                    Text(
                        text = tr("通知 · $unreadNotificationCount", "Alerts · $unreadNotificationCount"),
                        color = colors.warning,
                        fontSize = 12.5.sp,
                        fontWeight = FontWeight.SemiBold,
                        maxLines = 1
                    )
                }
            }
        }
    }
}

@Composable
private fun BoxScope.UnreadJumpOverlay(
    aboveTarget: UnreadJumpTarget?,
    belowTarget: UnreadJumpTarget?,
    topPadding: androidx.compose.ui.unit.Dp,
    bottomPadding: androidx.compose.ui.unit.Dp,
    onJump: (Int) -> Unit
) {
    AnimatedVisibility(
        visible = aboveTarget != null,
        enter = fadeIn(tween(160)) + scaleIn(initialScale = 0.9f),
        exit = fadeOut(tween(140)) + scaleOut(targetScale = 0.9f),
        modifier = Modifier
            .align(Alignment.TopCenter)
            .padding(top = topPadding)
    ) {
        aboveTarget?.let { target ->
            UnreadJumpPill(target = target, onClick = { onJump(target.targetIndex) })
        }
    }

    AnimatedVisibility(
        visible = belowTarget != null,
        enter = fadeIn(tween(160)) + scaleIn(initialScale = 0.9f),
        exit = fadeOut(tween(140)) + scaleOut(targetScale = 0.9f),
        modifier = Modifier
            .align(Alignment.BottomCenter)
            .padding(bottom = bottomPadding)
    ) {
        belowTarget?.let { target ->
            UnreadJumpPill(target = target, onClick = { onJump(target.targetIndex) })
        }
    }
}

@Composable
private fun UnreadJumpPill(
    target: UnreadJumpTarget,
    onClick: () -> Unit
) {
    val colors = RokBotPalette
    val isZh = LocalIsChinese.current
    val bgColor = if (target.isAttention) colors.warning else colors.blueAccent
    val label = when {
        target.isAttention -> if (isZh) "${target.count} 项待处理" else if (target.count == 1) "Needs attention" else "${target.count} need attention"
        else -> if (isZh) "${target.count} 条未读" else "${target.count} unread"
    }
    Surface(
        onClick = onClick,
        shape = CircleShape,
        color = bgColor,
        shadowElevation = 0.dp,
        tonalElevation = 0.dp,
        modifier = Modifier.rokBotSoftShadow(shapeRadiusDp = 22.dp)
    ) {
        Row(
            modifier = Modifier.padding(horizontal = 13.dp, vertical = 7.dp),
            verticalAlignment = Alignment.CenterVertically
        ) {
            Text(
                text = label,
                color = Color.White,
                fontSize = 13.sp,
                fontWeight = FontWeight.SemiBold,
                maxLines = 1
            )
            Spacer(Modifier.width(4.dp))
            Icon(
                imageVector = if (target.isAbove) Icons.Rounded.KeyboardArrowUp else Icons.Rounded.KeyboardArrowDown,
                contentDescription = null,
                tint = Color.White,
                modifier = Modifier.size(16.dp)
            )
        }
    }
}

@Composable
private fun HomeUpdateCard(
    updateState: Int,
    updateInfo: dev.rokbot.nativeapp.UpdateManager.UpdateManifestInfo?,
    updateProgress: Int,
    onOpenUpdate: () -> Unit,
    onActionClick: () -> Unit,
    onDismiss: () -> Unit
) {
    val colors = RokBotPalette
    val verName = updateInfo?.availableVersionName?.takeIf { it.isNotBlank() } ?: ""
    val deltaBadge = if (updateInfo?.hasDelta == true && updateInfo.deltaSize > 0) {
        dev.rokbot.nativeapp.UpdateManager.formatBytes(updateInfo.deltaSize)
    } else null
    val title = when (updateState) {
        AppUpdater.STATE_READY -> if (verName.isNotEmpty()) {
            tr("新版本 v$verName 已就绪", "Update v$verName ready")
        } else {
            tr("新版本已就绪", "Update ready")
        }
        AppUpdater.STATE_DOWNLOADING -> if (verName.isNotEmpty()) {
            tr("正在下载 v$verName", "Downloading v$verName")
        } else {
            tr("正在下载更新", "Downloading update")
        }
        else -> if (verName.isNotEmpty()) {
            tr("发现新版本 v$verName", "Update v$verName available")
        } else {
            tr("发现 RokBot 新版本", "RokBot update available")
        }
    }
    val subtitle = when (updateState) {
        AppUpdater.STATE_READY -> tr("点击立即安装更新", "Tap to install now")
        AppUpdater.STATE_DOWNLOADING -> if (updateProgress in 0..100) {
            tr("已下载 $updateProgress%", "$updateProgress% downloaded")
        } else {
            tr("后台下载中…", "Downloading in background…")
        }
        else -> if (deltaBadge != null) {
            tr("增量包 $deltaBadge · 点击查看", "Delta $deltaBadge · Tap to view")
        } else {
            tr("点击查看更新说明", "Tap to view release notes")
        }
    }
    val actionLabel = when (updateState) {
        AppUpdater.STATE_READY -> tr("安装", "Install")
        AppUpdater.STATE_DOWNLOADING -> tr("查看", "View")
        else -> tr("更新", "Update")
    }

    Surface(
        onClick = onOpenUpdate,
        color = colors.bgCardOpaque,
        shadowElevation = 0.dp,
        tonalElevation = 0.dp,
        shape = SquircleShape(16.dp),
        border = BorderStroke(1.dp, colors.border),
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = 56.dp)
            .rokBotSoftShadow(shapeRadiusDp = 16.dp, offsetY = 4.dp, blurRadius = 16.dp, alpha = 0.12f)
    ) {
        Row(
            modifier = Modifier.padding(start = 12.dp, end = 6.dp, top = 10.dp, bottom = 10.dp),
            verticalAlignment = Alignment.CenterVertically
        ) {
            Box(
                modifier = Modifier
                    .size(36.dp)
                    .clip(CircleShape)
                    .background(colors.bgSurface2),
                contentAlignment = Alignment.Center
            ) {
                when (updateState) {
                    AppUpdater.STATE_READY -> Icon(
                        imageVector = Icons.Rounded.CheckCircle,
                        contentDescription = null,
                        tint = colors.success,
                        modifier = Modifier.size(20.dp)
                    )
                    AppUpdater.STATE_DOWNLOADING -> CircularProgressIndicator(
                        modifier = Modifier.size(18.dp),
                        strokeWidth = 2.dp,
                        color = colors.textPrimary
                    )
                    else -> Icon(
                        imageVector = Icons.Rounded.SystemUpdate,
                        contentDescription = null,
                        tint = colors.textPrimary,
                        modifier = Modifier.size(19.dp)
                    )
                }
            }
            Spacer(Modifier.width(10.dp))
            Column(modifier = Modifier.weight(1f)) {
                Text(
                    text = title,
                    color = colors.textPrimary,
                    fontSize = 13.5.sp,
                    fontWeight = FontWeight.SemiBold,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis
                )
                Text(
                    text = subtitle,
                    color = colors.textSecondary,
                    fontSize = 11.5.sp,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis
                )
            }
            Spacer(Modifier.width(8.dp))
            Surface(
                onClick = onActionClick,
                shape = RoundedCornerShape(RokBotRadius.pill),
                color = colors.accent,
                modifier = Modifier.heightIn(min = 34.dp)
            ) {
                Box(
                    modifier = Modifier.padding(horizontal = 13.dp, vertical = 6.dp),
                    contentAlignment = Alignment.Center
                ) {
                    Text(
                        text = actionLabel,
                        color = colors.accentText,
                        fontSize = 12.5.sp,
                        fontWeight = FontWeight.SemiBold,
                        maxLines = 1
                    )
                }
            }
            IconButton(
                onClick = onDismiss,
                modifier = Modifier.size(32.dp)
            ) {
                Icon(
                    imageVector = Icons.Rounded.Close,
                    contentDescription = tr("关闭", "Dismiss"),
                    tint = colors.textMuted,
                    modifier = Modifier.size(16.dp)
                )
            }
        }
    }
}

@Composable
private fun HomeOfflineCard(
    isReconnecting: Boolean = false,
    errorMessage: String? = null,
    onRetryConnect: () -> Unit,
    onOpenDiagnostics: () -> Unit = {},
    onSwitchAccount: () -> Unit
) {
    val colors = RokBotPalette
    val hasError = !isReconnecting && !errorMessage.isNullOrBlank()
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
        color = bgColor,
        shadowElevation = 0.dp,
        tonalElevation = 0.dp,
        shape = SquircleShape(14.dp),
        border = BorderStroke(1.dp, borderColor),
        modifier = Modifier
            .fillMaxWidth()
            .rokBotSoftShadow(shapeRadiusDp = 14.dp, offsetY = 3.dp, blurRadius = 14.dp, alpha = 0.12f)
    ) {
        Column(
            modifier = Modifier.padding(horizontal = 12.dp, vertical = 10.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp)
        ) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                modifier = Modifier.fillMaxWidth()
            ) {
                when {
                    isReconnecting -> CircularProgressIndicator(
                        modifier = Modifier.size(16.dp),
                        strokeWidth = 2.dp,
                        color = colors.warning
                    )
                    hasError -> Icon(
                        imageVector = Icons.Rounded.ErrorOutline,
                        contentDescription = null,
                        tint = colors.danger,
                        modifier = Modifier.size(18.dp)
                    )
                    else -> Icon(
                        imageVector = Icons.Rounded.WifiOff,
                        contentDescription = null,
                        tint = colors.warning,
                        modifier = Modifier.size(18.dp)
                    )
                }
                Spacer(Modifier.width(8.dp))
                Column(modifier = Modifier.weight(1f)) {
                    Text(
                        text = when {
                            isReconnecting -> tr("正在重连服务器…", "Reconnecting…")
                            hasError -> tr("仍未连接到服务器", "Still not connected")
                            else -> tr("未连接到服务器", "Not connected to server")
                        },
                        color = colors.textPrimary,
                        fontSize = 13.sp,
                        fontWeight = FontWeight.Medium,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis
                    )
                    if (hasError) {
                        Text(
                            text = errorMessage.orEmpty(),
                            color = colors.danger,
                            fontSize = 11.5.sp,
                            lineHeight = 15.sp,
                            maxLines = 2,
                            overflow = TextOverflow.Ellipsis
                        )
                    }
                }
                Spacer(Modifier.width(8.dp))
                Surface(
                    onClick = onRetryConnect,
                    enabled = !isReconnecting,
                    shape = RoundedCornerShape(RokBotRadius.pill),
                    color = if (isReconnecting) accentTone.copy(alpha = 0.55f) else accentTone,
                    modifier = Modifier.heightIn(min = 30.dp)
                ) {
                    Box(
                        modifier = Modifier.padding(horizontal = 11.dp, vertical = 5.dp),
                        contentAlignment = Alignment.Center
                    ) {
                        Text(
                            text = if (isReconnecting) tr("重连中…", "Retrying…") else tr("重试", "Retry"),
                            color = Color.White,
                            fontSize = 12.sp,
                            fontWeight = FontWeight.SemiBold,
                            maxLines = 1
                        )
                    }
                }
                if (!hasError) {
                    Spacer(Modifier.width(4.dp))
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
                    Text(
                        text = tr("切换", "Switch"),
                        color = colors.textSecondary,
                        fontSize = 12.sp,
                        fontWeight = FontWeight.SemiBold,
                        modifier = Modifier
                            .clip(RoundedCornerShape(8.dp))
                            .clickable(onClick = onSwitchAccount)
                            .padding(horizontal = 5.dp, vertical = 4.dp)
                    )
                }
            }
            if (hasError) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.End,
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    Text(
                        text = tr("运行诊断", "Run Diagnostics"),
                        color = colors.blueAccent,
                        fontSize = 12.sp,
                        fontWeight = FontWeight.SemiBold,
                        modifier = Modifier
                            .clip(RoundedCornerShape(8.dp))
                            .clickable(onClick = onOpenDiagnostics)
                            .padding(horizontal = 8.dp, vertical = 3.dp)
                    )
                    Spacer(Modifier.width(6.dp))
                    Text(
                        text = tr("切换账号", "Switch Account"),
                        color = colors.textSecondary,
                        fontSize = 12.sp,
                        fontWeight = FontWeight.SemiBold,
                        modifier = Modifier
                            .clip(RoundedCornerShape(8.dp))
                            .clickable(onClick = onSwitchAccount)
                            .padding(horizontal = 8.dp, vertical = 3.dp)
                    )
                }
            }
        }
    }
}

@Composable
private fun HomeBanners(
    state: HomeUiState,
    onOpenModels: () -> Unit
) {
    val colors = RokBotPalette

    AnimatedVisibility(visible = state.needsModel) {
        Surface(
            onClick = onOpenModels,
            color = colors.bgCardOpaque,
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 16.dp, vertical = 4.dp),
            shape = SquircleShape(RokBotRadius.card),
            border = BorderStroke(RokBotSize.border, colors.warning.copy(alpha = 0.55f))
        ) {
            Row(
                modifier = Modifier.padding(horizontal = 14.dp, vertical = 10.dp),
                verticalAlignment = Alignment.CenterVertically
            ) {
                Icon(
                    imageVector = Icons.Rounded.AutoAwesome,
                    contentDescription = null,
                    tint = colors.warning,
                    modifier = Modifier.size(18.dp)
                )
                Spacer(Modifier.width(10.dp))
                Text(
                    text = tr("尚未配置模型", "Model not configured"),
                    color = colors.textPrimary,
                    fontSize = 14.sp,
                    modifier = Modifier.weight(1f)
                )
                Text(
                    text = tr("去配置", "Configure"),
                    color = colors.blueAccent,
                    fontSize = 14.sp,
                    fontWeight = FontWeight.SemiBold
                )
            }
        }
    }

    val activeDiskPressure = state.diskPressure?.takeIf { it.isActiveWarning }
    var dismissedDiskBannerKey by remember { mutableStateOf<String?>(null) }
    val showDiskBanner = activeDiskPressure != null &&
        dismissedDiskBannerKey != "${activeDiskPressure.level}:${activeDiskPressure.freeBytes}"

    activeDiskPressure?.takeIf { showDiskBanner }?.let { dp ->
        val isCritical = dp.level == "critical"
        val diskBg = when {
            isCritical && colors.isDark -> Color(0xFF2B1B1C)
            isCritical -> Color(0xFFFFF5F5)
            colors.isDark -> Color(0xFF262017)
            else -> Color(0xFFFFFBF2)
        }
        val diskBorder = when {
            isCritical && colors.isDark -> Color(0xFF633235)
            isCritical -> Color(0xFFF3C5C5)
            colors.isDark -> Color(0xFF5A4522)
            else -> Color(0xFFEBD2A0)
        }
        Surface(
            color = diskBg,
            border = BorderStroke(1.dp, diskBorder),
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 16.dp, vertical = 4.dp),
            shape = SquircleShape(12.dp)
        ) {
            Row(
                modifier = Modifier.padding(start = 14.dp, end = 6.dp, top = 6.dp, bottom = 6.dp),
                verticalAlignment = Alignment.CenterVertically
            ) {
                Icon(
                    imageVector = Icons.Rounded.Storage,
                    contentDescription = null,
                    tint = if (dp.level == "critical") colors.danger else colors.warning,
                    modifier = Modifier.size(16.dp)
                )
                Spacer(Modifier.width(8.dp))
                val freeMb = (dp.freeBytes / (1024 * 1024)).coerceAtLeast(0L)
                val sizeLabel = if (freeMb > 0L) {
                    tr("云端存储空间偏低（剩余 ${freeMb} MB）", "Box disk space low (${freeMb} MB free)")
                } else {
                    tr("云端存储空间偏低", "Box disk space low")
                }
                Text(
                    text = sizeLabel,
                    color = colors.textPrimary,
                    fontSize = 13.sp,
                    modifier = Modifier.weight(1f)
                )
                IconButton(
                    onClick = { dismissedDiskBannerKey = "${dp.level}:${dp.freeBytes}" },
                    modifier = Modifier.size(28.dp)
                ) {
                    Icon(
                        imageVector = Icons.Rounded.Close,
                        contentDescription = tr("关闭", "Dismiss"),
                        tint = colors.textSecondary,
                        modifier = Modifier.size(15.dp)
                    )
                }
            }
        }
    }
}

/**
 * Clean 1.31.0 sentence-case section header (`ref-02-home-status.png`):
 * - Zero folder icons anywhere
 * - Title normalized to 32-char limit with `weight(1f, fill = false)` & `Ellipsis`
 * - Decoupled subtle count + rotating chevron (`-90° ↔ 0°`) + optional `…` menu button so count & chevron NEVER get ellipsized away
 */
@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun SectionGroupHeader(
    title: String,
    count: Int,
    collapsed: Boolean,
    onToggle: () -> Unit,
    alwaysShowCount: Boolean = false,
    trailingActionLabel: String? = null,
    onTrailingAction: (() -> Unit)? = null,
    onRenameSection: (() -> Unit)? = null,
    onEditSectionBots: (() -> Unit)? = null,
    onMoveUp: (() -> Unit)? = null,
    onMoveDown: (() -> Unit)? = null,
    onDeleteSection: (() -> Unit)? = null
) {
    val colors = RokBotPalette
    val isZh = LocalIsChinese.current
    val displayTitle = remember(title) { SidebarSection.normalizeTitle(title).ifBlank { title.trim() } }
    val showCount = collapsed || alwaysShowCount
    val hasMenu = onRenameSection != null || onEditSectionBots != null || onMoveUp != null || onMoveDown != null || onDeleteSection != null
    val reducedMotion = LocalReducedMotion.current
    var showMenu by remember { mutableStateOf(false) }
    val rotation by animateFloatAsState(
        targetValue = if (collapsed) 0f else 90f,
        animationSpec = if (reducedMotion) snap() else tween(durationMillis = if (collapsed) 200 else 240),
        label = "chevron_rot"
    )
    val a11yLabel = if (isZh) {
        "$displayTitle，$count 个会话"
    } else {
        "$displayTitle, $count ${if (count == 1) "chat" else "chats"}"
    }

    Surface(
        color = Color.Transparent,
        modifier = Modifier
            .fillMaxWidth()
            .semantics { contentDescription = a11yLabel }
            .combinedClickable(
                onClick = onToggle,
                onLongClick = if (hasMenu) ({ showMenu = true }) else null
            )
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(start = 20.dp, end = 12.dp, top = 10.dp, bottom = 6.dp),
            verticalAlignment = Alignment.CenterVertically
        ) {
            // Decoupled cluster inside weight(1f): count + chevron are measured first so title ellipsizes cleanly before them
            Row(
                modifier = Modifier.weight(1f),
                verticalAlignment = Alignment.CenterVertically
            ) {
                Text(
                    text = displayTitle,
                    color = colors.textMuted,
                    fontSize = 14.sp,
                    fontWeight = FontWeight.Medium,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f, fill = false)
                )
                if (showCount) {
                    Spacer(Modifier.width(6.dp))
                    Text(
                        text = count.toString(),
                        color = colors.textMuted.copy(alpha = 0.78f),
                        fontSize = 12.sp,
                        fontWeight = FontWeight.Normal,
                        maxLines = 1,
                        softWrap = false
                    )
                }
                Spacer(Modifier.width(4.dp))
                Icon(
                    imageVector = Icons.AutoMirrored.Rounded.KeyboardArrowRight,
                    contentDescription = if (collapsed) "Collapsed" else "Expanded",
                    tint = colors.textMuted,
                    modifier = Modifier
                        .size(16.dp)
                        .rotate(rotation)
                )
            }
            if (!trailingActionLabel.isNullOrBlank() && onTrailingAction != null) {
                Surface(
                    onClick = onTrailingAction,
                    shape = RoundedCornerShape(RokBotRadius.pill),
                    color = HOME_SWIPE_READ_BLUE.copy(alpha = if (colors.isDark) 0.22f else 0.11f),
                    border = BorderStroke(RokBotSize.border, HOME_SWIPE_READ_BLUE.copy(alpha = 0.35f)),
                    modifier = Modifier.height(26.dp)
                ) {
                    Box(
                        modifier = Modifier.padding(horizontal = 10.dp),
                        contentAlignment = Alignment.Center
                    ) {
                        Text(
                            text = trailingActionLabel,
                            color = HOME_SWIPE_READ_BLUE,
                            fontSize = 11.5.sp,
                            fontWeight = FontWeight.SemiBold,
                            maxLines = 1
                        )
                    }
                }
            }
            if (hasMenu) {
                Spacer(Modifier.width(4.dp))
                Box {
                    IconButton(
                        onClick = { showMenu = true },
                        modifier = Modifier.size(28.dp)
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.MoreHoriz,
                            contentDescription = tr("管理分组", "Manage section"),
                            tint = colors.textMuted,
                            modifier = Modifier.size(18.dp)
                        )
                    }
                    DropdownMenu(
                        expanded = showMenu,
                        onDismissRequest = { showMenu = false },
                        containerColor = colors.bgCard
                    ) {
                        onRenameSection?.let { rename ->
                            DropdownMenuItem(
                                text = { Text(tr("重命名分组", "Rename section")) },
                                leadingIcon = { Icon(Icons.Rounded.Edit, contentDescription = null) },
                                onClick = {
                                    showMenu = false
                                    rename()
                                }
                            )
                        }
                        onEditSectionBots?.let { editBots ->
                            DropdownMenuItem(
                                text = { Text(tr("管理分组 Bot", "Edit Bots in section")) },
                                leadingIcon = { Icon(Icons.Rounded.Checklist, contentDescription = null) },
                                onClick = {
                                    showMenu = false
                                    editBots()
                                }
                            )
                        }
                        onMoveUp?.let { up ->
                            DropdownMenuItem(
                                text = { Text(tr("上移分组", "Move up")) },
                                leadingIcon = { Icon(Icons.Rounded.ArrowUpward, contentDescription = null) },
                                onClick = {
                                    showMenu = false
                                    up()
                                }
                            )
                        }
                        onMoveDown?.let { down ->
                            DropdownMenuItem(
                                text = { Text(tr("下移分组", "Move down")) },
                                leadingIcon = { Icon(Icons.Rounded.ArrowDownward, contentDescription = null) },
                                onClick = {
                                    showMenu = false
                                    down()
                                }
                            )
                        }
                        onDeleteSection?.let { del ->
                            DropdownMenuItem(
                                text = { Text(tr("删除分组", "Delete section"), color = colors.danger) },
                                leadingIcon = { Icon(Icons.Rounded.DeleteOutline, contentDescription = null, tint = colors.danger) },
                                onClick = {
                                    showMenu = false
                                    del()
                                }
                            )
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun HiddenChatsSectionRow(
    count: Int,
    onClick: () -> Unit
) {
    val colors = RokBotPalette
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clickable(onClick = onClick)
            .padding(horizontal = 20.dp, vertical = 14.dp),
        verticalAlignment = Alignment.CenterVertically
    ) {
        Icon(
            imageVector = Icons.Rounded.VisibilityOff,
            contentDescription = null,
            tint = colors.textMuted,
            modifier = Modifier.size(18.dp)
        )
        Spacer(Modifier.width(10.dp))
        Text(
            text = tr("已隐藏的 Bot", "Hidden Bots"),
            color = colors.textMuted,
            fontSize = 14.sp,
            fontWeight = FontWeight.Medium,
            modifier = Modifier.weight(1f)
        )
        Text(
            text = count.toString(),
            color = colors.textMuted,
            fontSize = 13.sp
        )
        Spacer(Modifier.width(4.dp))
        Icon(
            imageVector = Icons.AutoMirrored.Rounded.KeyboardArrowRight,
            contentDescription = null,
            tint = colors.textMuted,
            modifier = Modifier.size(18.dp)
        )
    }
}

private val PinnedTileClipShape = RoundedCornerShape(18.dp)

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun PinnedStrip(
    pinnedAgents: List<AgentSummary>,
    allAgents: List<AgentSummary>,
    mainAgentId: String? = null,
    gatewayUrl: String?,
    isOffline: Boolean,
    onPrewarmAgent: (AgentSummary) -> Unit = {},
    onClickAgent: (AgentSummary) -> Unit,
    onLongPressAgent: (AgentSummary, Rect) -> Unit
) {
    val colors = RokBotPalette
    val density = LocalDensity.current
    val reducedMotion = LocalReducedMotion.current
    val tileHeightDp = 136.dp
    val rowGapDp = 8.dp
    val config = LocalConfiguration.current
    val initialWidthPx = with(density) { (config.screenWidthDp.dp - 24.dp).coerceAtLeast(1.dp).toPx() }
    var containerWidthPx by remember(initialWidthPx) { mutableFloatStateOf(initialWidthPx) }

    Box(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 12.dp, vertical = 12.dp)
            .onSizeChanged { sz ->
                if (sz.width > 0 && containerWidthPx != sz.width.toFloat()) {
                    containerWidthPx = sz.width.toFloat()
                }
            }
    ) {
        val totalRows = ((pinnedAgents.size + 2) / 3).coerceAtLeast(1)
        val totalHeightDp = tileHeightDp * totalRows + rowGapDp * (totalRows - 1).coerceAtLeast(0)
        val maxWidthDp = with(density) { containerWidthPx.toDp() }
        val slotWidthDp = maxWidthDp / 3f
        val slotWidthPx = containerWidthPx / 3f
        val rowHeightPx = with(density) { tileHeightDp.toPx() }
        val rowGapPx = with(density) { rowGapDp.toPx() }

        Box(
            modifier = Modifier
                .fillMaxWidth()
                .height(totalHeightDp)
        ) {
            pinnedAgents.forEachIndexed { idx, agent ->
                key(agent.id) {
                    val rowIdx = idx / 3
                    val colIdx = idx % 3
                    val itemsInRow = minOf(3, pinnedAgents.size - rowIdx * 3)
                    val rowStartX = (containerWidthPx - itemsInRow * slotWidthPx) / 2f
                    val targetOffset = IntOffset(
                        x = (rowStartX + colIdx * slotWidthPx).roundToInt(),
                        y = (rowIdx * (rowHeightPx + rowGapPx)).roundToInt()
                    )
                    val animatedOffset by animateIntOffsetAsState(
                        targetValue = targetOffset,
                        animationSpec = if (reducedMotion) {
                            snap()
                        } else {
                            spring(dampingRatio = 1.0f, stiffness = 1000f)
                        },
                        label = "pinned_slot_glide_${agent.id}"
                    )

                    val groupKey = TranscriptNormalizer.classifyGroup(agent)
                    val showUnreadDot = TranscriptNormalizer.shouldShowUnreadDot(agent, groupKey)
                    val mainBot = isMainBot(agent, mainAgentId ?: allAgents.firstOrNull { it.isMain }?.id)
                    val coordsRef = remember(agent.id) { arrayOfNulls<LayoutCoordinates>(1) }
                    val tileInteraction = remember(agent.id) { MutableInteractionSource() }
                    LaunchedEffect(tileInteraction, agent.id) {
                        tileInteraction.interactions.collect { interaction ->
                            if (interaction is PressInteraction.Press) {
                                onPrewarmAgent(agent)
                            }
                        }
                    }

                    Column(
                        modifier = Modifier
                            .offset { animatedOffset }
                            .width(slotWidthDp)
                            .height(tileHeightDp)
                            .onPlaced { coordsRef[0] = it }
                            .rokBotPressScale(pressedScale = 0.96f, interactionSource = tileInteraction)
                            .clip(PinnedTileClipShape)
                            .combinedClickable(
                                interactionSource = tileInteraction,
                                indication = null,
                                onClick = {
                                    onPrewarmAgent(agent)
                                    onClickAgent(agent)
                                },
                                onLongClick = {
                                    val bounds = coordsRef[0]?.takeIf { it.isAttached }?.boundsInWindow() ?: Rect.Zero
                                    onLongPressAgent(agent, bounds)
                                }
                            )
                            .padding(horizontal = 4.dp, vertical = 4.dp),
                        horizontalAlignment = Alignment.CenterHorizontally
                    ) {
                        Box(
                            modifier = Modifier.size(96.dp),
                            contentAlignment = Alignment.Center
                        ) {
                            AgentAvatar(
                                agent = agent,
                                allAgents = if (agent.isGroup) allAgents else emptyList(),
                                gatewayUrl = gatewayUrl,
                                size = 96.dp,
                                showRunningDot = false,
                                dimmed = isOffline
                            )

                            if (mainBot) {
                                // 22.dp #FF9800 notched main star (right: 3.dp, bottom: 3.dp)
                                Box(
                                    modifier = Modifier
                                        .align(Alignment.BottomEnd)
                                        .padding(end = 3.dp, bottom = 3.dp)
                                        .size(22.dp)
                                        .clip(CircleShape)
                                        .background(colors.bgPaper)
                                        .padding(2.dp)
                                        .clip(CircleShape)
                                        .background(Color(0xFFFF9800)),
                                    contentAlignment = Alignment.Center
                                ) {
                                    Icon(
                                        imageVector = Icons.Rounded.Star,
                                        contentDescription = null,
                                        tint = Color.White,
                                        modifier = Modifier.size(12.dp)
                                    )
                                }
                            }
                        }

                        Spacer(Modifier.height(6.dp))

                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(horizontal = 4.dp),
                            horizontalArrangement = Arrangement.Center,
                            verticalAlignment = Alignment.CenterVertically
                        ) {
                            Text(
                                text = agent.name.ifBlank { agent.id },
                                color = colors.textPrimary,
                                fontSize = 13.sp,
                                fontWeight = FontWeight.Medium,
                                textAlign = TextAlign.Center,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                                modifier = Modifier.weight(1f, fill = false)
                            )
                            if (showUnreadDot) {
                                Spacer(Modifier.width(5.dp))
                                Box(
                                    modifier = Modifier
                                        .size(10.dp)
                                        .clip(CircleShape)
                                        .background(colors.blueAccent)
                                )
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun TypingDots(
    mode: String,
    color: Color,
    reducedMotion: Boolean,
    modifier: Modifier = Modifier
) {
    val isTypingMode = mode == "typing"
    val staggerMs = if (isTypingMode) 150 else 220
    val pulseMs = if (isTypingMode) 300 else 520
    val periodMs = (pulseMs * 2 + staggerMs * 2).coerceAtLeast(600)
    val cycleState: State<Float>? = if (!reducedMotion) {
        val transition = rememberInfiniteTransition(label = "typing_dots_$mode")
        transition.animateFloat(
            initialValue = 0f,
            targetValue = 1f,
            animationSpec = infiniteRepeatable(
                animation = tween(durationMillis = periodMs, easing = LinearEasing),
                repeatMode = RepeatMode.Restart
            ),
            label = "dot_cycle_$mode"
        )
    } else {
        null
    }

    Row(
        modifier = modifier,
        horizontalArrangement = Arrangement.spacedBy(4.dp),
        verticalAlignment = Alignment.CenterVertically
    ) {
        for (i in 0 until 3) {
            val phaseOffset = (i * staggerMs).toFloat() / periodMs.toFloat()
            Box(
                modifier = Modifier
                    .size(5.dp)
                    .graphicsLayer {
                        if (cycleState == null) {
                            scaleX = 1f
                            scaleY = 1f
                            alpha = 0.80f
                        } else {
                            val raw = ((cycleState.value - phaseOffset) % 1f + 1f) % 1f
                            val wave = (kotlin.math.sin(raw * 2.0 * kotlin.math.PI) * 0.5 + 0.5).toFloat()
                            val p = FastOutSlowInEasing.transform(wave)
                            val dotScale = 0.80f + 0.22f * p
                            scaleX = dotScale
                            scaleY = dotScale
                            alpha = 0.34f + 0.66f * p
                        }
                    }
                    .clip(CircleShape)
                    .background(color)
            )
        }
    }
}

@Composable
private fun ActivityLabel(
    text: String,
    color: Color,
    reducedMotion: Boolean,
    modifier: Modifier = Modifier
) {
    AnimatedContent(
        targetState = text,
        transitionSpec = {
            if (reducedMotion) {
                fadeIn(snap()) togetherWith fadeOut(snap())
            } else {
                (slideInVertically(tween(220, easing = FastOutSlowInEasing)) { it / 2 } + fadeIn(tween(200))) togetherWith
                    (slideOutVertically(tween(180)) { -it / 2 } + fadeOut(tween(150)))
            }
        },
        modifier = modifier,
        label = "activity_label"
    ) { label ->
        Text(
            text = label,
            color = color,
            fontSize = RokBotType.listPreviewSize,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis
        )
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun BoxScope.HomeUnreadJumpPillsOverlay(
    listState: LazyListState,
    rowGroupKeys: List<HomeGroupKey?>,
    topPadding: Dp,
    bottomPadding: Dp,
    onJump: (Int) -> Unit
) {
    val jumpTargets by remember(rowGroupKeys, listState) {
        derivedStateOf {
            val visibleItems = listState.layoutInfo.visibleItemsInfo
            if (visibleItems.isEmpty() || rowGroupKeys.isEmpty()) {
                null to null
            } else {
                var minIdx = Int.MAX_VALUE
                var maxIdx = Int.MIN_VALUE
                for (info in visibleItems) {
                    val idx = info.index
                    if (idx < minIdx) minIdx = idx
                    if (idx > maxIdx) maxIdx = idx
                }
                computeUnreadJumpTargetsByRange(rowGroupKeys, minIdx, maxIdx)
            }
        }
    }
    UnreadJumpOverlay(
        aboveTarget = jumpTargets.first,
        belowTarget = jumpTargets.second,
        topPadding = topPadding,
        bottomPadding = bottomPadding,
        onJump = onJump
    )
}

@Stable
private class HomeRowActionController(
    val onClickAgent: (String) -> Unit,
    val onLongPressAgent: (AgentSummary, Rect) -> Unit,
    val onSwipeOpenChange: (String, Boolean) -> Unit,
    val onToggleRead: (AgentSummary, HomeGroupKey) -> Unit,
    val onTogglePin: (AgentSummary) -> Unit,
    val onHide: (AgentSummary) -> Unit,
    val onDelete: (AgentSummary) -> Unit,
    val onPrewarm: (String) -> Unit
)

@Composable
private fun HomeAgentRow(
    agent: AgentSummary,
    groupKey: HomeGroupKey,
    allAgents: List<AgentSummary>,
    lastAuthorNameOverride: String? = null,
    gatewayUrl: String?,
    isPinned: Boolean,
    isMain: Boolean = false,
    draft: DraftEntity?,
    outboxCount: Int,
    isOffline: Boolean,
    timeZone: String?,
    isSwipeOpen: Boolean,
    rowActions: HomeRowActionController,
    isListScrolling: () -> Boolean = { false },
    modifier: Modifier = Modifier
) {
    val colors = RokBotPalette
    val isZh = LocalIsChinese.current
    val rowHeightDp = 80.dp
    val reducedMotion = LocalReducedMotion.current
    val density = LocalDensity.current
    val hostView = LocalView.current
    val scope = rememberCoroutineScope()
    val coordsRef = remember { arrayOfNulls<LayoutCoordinates>(1) }
    val rowInteraction = remember { MutableInteractionSource() }
    val isUnread = groupKey == HomeGroupKey.UNREAD || agent.hasUnread || agent.unreadCount > 0
    val showUnreadDot = TranscriptNormalizer.shouldShowUnreadDot(agent, groupKey)

    val leadingSnapPx = with(density) { 80.dp.toPx() }
    val trailingSnapPx = with(density) { 148.dp.toPx() }
    val fullSwipeThresholdPx = with(density) { 176.dp.toPx() }
    val disarmHysteresisPx = with(density) { 14.dp.toPx() }
    val offsetX = remember { Animatable(0f) }
    var leadingArmed by remember { mutableStateOf(false) }

    val latestAgent by rememberUpdatedState(agent)
    val latestGroupKey by rememberUpdatedState(groupKey)
    val latestReducedMotion by rememberUpdatedState(reducedMotion)
    val latestIsListScrolling by rememberUpdatedState(isListScrolling)
    val latestRowActions by rememberUpdatedState(rowActions)
    val latestLeadingSnapPx by rememberUpdatedState(leadingSnapPx)
    val latestTrailingSnapPx by rememberUpdatedState(trailingSnapPx)
    val latestFullSwipeThresholdPx by rememberUpdatedState(fullSwipeThresholdPx)
    val latestDisarmHysteresisPx by rememberUpdatedState(disarmHysteresisPx)

    val onSwipeOpenChange: (Boolean) -> Unit = remember {
        { open -> latestRowActions.onSwipeOpenChange(latestAgent.id, open) }
    }
    val onClick: () -> Unit = remember {
        { latestRowActions.onClickAgent(latestAgent.id) }
    }
    val onLongPressWithBounds: (Rect) -> Unit = remember {
        { bounds -> latestRowActions.onLongPressAgent(latestAgent, bounds) }
    }
    val onToggleRead: () -> Unit = remember {
        { latestRowActions.onToggleRead(latestAgent, latestGroupKey) }
    }
    val onTogglePin: () -> Unit = remember {
        { latestRowActions.onTogglePin(latestAgent) }
    }
    val onHide: () -> Unit = remember {
        { latestRowActions.onHide(latestAgent) }
    }
    val onPrewarm: () -> Unit = remember {
        { latestRowActions.onPrewarm(latestAgent.id) }
    }

    val showLeadingSwipe by remember { derivedStateOf { offsetX.value > 0.5f } }
    val showTrailingSwipe by remember { derivedStateOf { offsetX.value < -0.5f } }
    val boundAgentIdRef = remember { arrayOf(agent.id) }
    SideEffect {
        if (boundAgentIdRef[0] != agent.id) {
            boundAgentIdRef[0] = agent.id
            if (offsetX.value != 0f) {
                scope.launch { offsetX.snapTo(0f) }
            }
            if (leadingArmed) leadingArmed = false
        }
    }
    LaunchedEffect(isSwipeOpen) {
        if (!isSwipeOpen && kotlin.math.abs(offsetX.value) > 0.5f) {
            if (latestReducedMotion) offsetX.snapTo(0f) else offsetX.animateTo(0f, HomeSwipeSpring)
            leadingArmed = false
        }
    }

    // Spring-damped AgentSwipeRow: leading Read/Unread (#0A84FF) + trailing Pin & Hide (#E5484D)
    Box(
        modifier = modifier
            .fillMaxWidth()
            .height(rowHeightDp)
            .then(if (showLeadingSwipe || showTrailingSwipe) Modifier.clip(RectangleShape) else Modifier)
            .pointerInput(Unit) {
                val touchSlop = viewConfiguration.touchSlop
                awaitEachGesture {
                    val down = awaitFirstDown(requireUnconsumed = false)
                    val startOffset = offsetX.value
                    var totalDx = 0f
                    var totalDy = 0f
                    var horizontalLocked = false
                    var yieldedToVertical = false
                    val velocityTracker = VelocityTracker()
                    velocityTracker.addPosition(down.uptimeMillis, down.position)
                    val lSnap = latestLeadingSnapPx
                    val tSnap = latestTrailingSnapPx
                    val fullThresh = latestFullSwipeThresholdPx
                    val disarmHyst = latestDisarmHysteresisPx
                    val rMotion = latestReducedMotion

                    while (true) {
                        val event = awaitPointerEvent()
                        val change = event.changes.firstOrNull { it.id == down.id } ?: break
                        if (!change.pressed) break
                        val delta = change.positionChange()
                        totalDx += delta.x
                        totalDy += delta.y
                        velocityTracker.addPosition(change.uptimeMillis, change.position)

                        if (!horizontalLocked && !yieldedToVertical) {
                            val absX = kotlin.math.abs(totalDx)
                            val absY = kotlin.math.abs(totalDy)
                            if (absY > touchSlop && absY > absX * 0.9f) {
                                yieldedToVertical = true
                                break
                            }
                            if (absX > touchSlop && absX > absY * 1.1f) {
                                horizontalLocked = true
                                onSwipeOpenChange(true)
                            }
                        }
                        if (horizontalLocked) {
                            change.consume()
                            val target = (startOffset + totalDx).coerceIn(
                                -tSnap * 1.12f,
                                fullThresh * 1.12f
                            )
                            val wasArmed = leadingArmed
                            val nowArmed = if (wasArmed) {
                                target >= (fullThresh - disarmHyst)
                            } else {
                                target >= fullThresh
                            }
                            if (nowArmed != wasArmed) {
                                leadingArmed = nowArmed
                                RokBotHaptics.tick(hostView)
                            }
                            scope.launch { offsetX.snapTo(target) }
                        }
                    }

                    if (horizontalLocked) {
                        val vx = velocityTracker.calculateVelocity().x
                        val cur = offsetX.value
                        if (cur > 0f) {
                            when (resolveLeadingSwipeOutcome(
                                dragPx = cur,
                                velocityXPxPerSec = vx,
                                leadingArmed = leadingArmed,
                                snapThresholdPx = lSnap,
                                fullSwipeThresholdPx = fullThresh,
                                disarmHysteresisPx = disarmHyst
                            )) {
                                LeadingSwipeOutcome.FULL_COMMIT -> {
                                    RokBotHaptics.confirm(hostView)
                                    leadingArmed = false
                                    onToggleRead()
                                    onSwipeOpenChange(false)
                                    scope.launch {
                                        if (rMotion) offsetX.snapTo(0f) else offsetX.animateTo(0f, HomeSwipeSpring)
                                    }
                                }
                                LeadingSwipeOutcome.SNAP_OPEN -> {
                                    leadingArmed = false
                                    onSwipeOpenChange(true)
                                    scope.launch {
                                        if (rMotion) offsetX.snapTo(lSnap) else offsetX.animateTo(lSnap, HomeSwipeSpring)
                                    }
                                }
                                LeadingSwipeOutcome.CLOSE -> {
                                    leadingArmed = false
                                    onSwipeOpenChange(false)
                                    scope.launch {
                                        if (rMotion) offsetX.snapTo(0f) else offsetX.animateTo(0f, HomeSwipeSpring)
                                    }
                                }
                            }
                        } else {
                            leadingArmed = false
                            val openTrailing = cur <= -tSnap * 0.45f || vx <= -550f
                            onSwipeOpenChange(openTrailing)
                            val target = if (openTrailing) -tSnap else 0f
                            scope.launch {
                                if (rMotion) offsetX.snapTo(target) else offsetX.animateTo(target, HomeSwipeSpring)
                            }
                        }
                    }
                }
            }
    ) {
        if (showLeadingSwipe) {
            Box(
                modifier = Modifier
                    .fillMaxHeight()
                    .width(with(density) { leadingSnapPx.toDp() })
                    .align(Alignment.CenterStart)
                    .background(HOME_SWIPE_READ_BLUE)
                    .graphicsLayer {
                        val cur = offsetX.value.coerceAtLeast(0f)
                        scaleX = (cur / leadingSnapPx).coerceIn(0f, 1.4f)
                        transformOrigin = TransformOrigin(0f, 0.5f)
                    }
                    .clickable {
                        RokBotHaptics.confirm(hostView)
                        onToggleRead()
                        onSwipeOpenChange(false)
                        scope.launch {
                            if (reducedMotion) offsetX.snapTo(0f) else offsetX.animateTo(0f, HomeSwipeSpring)
                        }
                    },
                contentAlignment = Alignment.Center
            ) {
                Column(
                    horizontalAlignment = Alignment.CenterHorizontally,
                    modifier = Modifier.graphicsLayer {
                        val leadingProgress = (offsetX.value / leadingSnapPx).coerceIn(0f, 1f)
                        val iconScale = interpolateSwipeIconScale(leadingProgress)
                        scaleX = iconScale
                        scaleY = iconScale
                    }
                ) {
                    Icon(
                        imageVector = if (isUnread) Icons.Rounded.MarkChatRead else Icons.Rounded.MarkChatUnread,
                        contentDescription = if (isUnread) tr("标为已读", "Mark read") else tr("标为未读", "Mark unread"),
                        tint = Color.White,
                        modifier = Modifier.size(20.dp)
                    )
                    Spacer(Modifier.height(2.dp))
                    Text(
                        text = if (isUnread) tr("已读", "Read") else tr("未读", "Unread"),
                        color = Color.White,
                        fontSize = 11.sp,
                        fontWeight = FontWeight.SemiBold,
                        maxLines = 1
                    )
                }
            }
        }
        if (showTrailingSwipe) {
            Row(
                modifier = Modifier
                    .fillMaxHeight()
                    .width(with(density) { trailingSnapPx.toDp() })
                    .align(Alignment.CenterEnd)
                    .graphicsLayer {
                        val revealedPx = (-offsetX.value).coerceAtLeast(0f)
                        translationX = (trailingSnapPx - revealedPx).coerceAtLeast(0f)
                    }
            ) {
                Box(
                    modifier = Modifier
                        .weight(1f)
                        .fillMaxHeight()
                        .background(colors.bgSurface2)
                        .clickable {
                            RokBotHaptics.tick(hostView)
                            onTogglePin()
                            onSwipeOpenChange(false)
                            scope.launch {
                                if (reducedMotion) offsetX.snapTo(0f) else offsetX.animateTo(0f, HomeSwipeSpring)
                            }
                        },
                    contentAlignment = Alignment.Center
                ) {
                    Column(
                        horizontalAlignment = Alignment.CenterHorizontally,
                        modifier = Modifier.graphicsLayer {
                            val trailingProgress = ((-offsetX.value) / trailingSnapPx).coerceIn(0f, 1f)
                            val iconScale = interpolateSwipeIconScale(trailingProgress)
                            scaleX = iconScale
                            scaleY = iconScale
                        }
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.PushPin,
                            contentDescription = if (isPinned) tr("取消置顶", "Unpin") else tr("置顶", "Pin"),
                            tint = colors.textPrimary,
                            modifier = Modifier.size(18.dp)
                        )
                        Spacer(Modifier.height(2.dp))
                        Text(
                            text = if (isPinned) tr("取消", "Unpin") else tr("置顶", "Pin"),
                            color = colors.textPrimary,
                            fontSize = 11.sp,
                            fontWeight = FontWeight.SemiBold,
                            maxLines = 1
                        )
                    }
                }
                Box(
                    modifier = Modifier
                        .weight(1f)
                        .fillMaxHeight()
                        .background(HOME_SWIPE_HIDE_RED)
                        .clickable {
                            RokBotHaptics.tick(hostView)
                            onHide()
                            onSwipeOpenChange(false)
                            scope.launch {
                                if (reducedMotion) offsetX.snapTo(0f) else offsetX.animateTo(0f, HomeSwipeSpring)
                            }
                        },
                    contentAlignment = Alignment.Center
                ) {
                    Column(
                        horizontalAlignment = Alignment.CenterHorizontally,
                        modifier = Modifier.graphicsLayer {
                            val trailingProgress = ((-offsetX.value) / trailingSnapPx).coerceIn(0f, 1f)
                            val iconScale = interpolateSwipeIconScale(trailingProgress)
                            scaleX = iconScale
                            scaleY = iconScale
                        }
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.VisibilityOff,
                            contentDescription = tr("隐藏", "Hide"),
                            tint = Color.White,
                            modifier = Modifier.size(18.dp)
                        )
                        Spacer(Modifier.height(2.dp))
                        Text(
                            text = tr("隐藏", "Hide"),
                            color = Color.White,
                            fontSize = 11.sp,
                            fontWeight = FontWeight.SemiBold,
                            maxLines = 1
                        )
                    }
                }
            }
        }

        // Foreground row content: 80.dp height, 48.dp avatar, 10.dp unread red dot, marginH=12, padStart=8, padEnd=10, gap=14
        LaunchedEffect(rowInteraction) {
            rowInteraction.interactions.collect { interaction ->
                if (interaction is PressInteraction.Press) {
                    delay(150L)
                    if (!latestIsListScrolling()) {
                        onPrewarm()
                    }
                }
            }
        }
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .height(rowHeightDp)
                .offset { IntOffset(offsetX.value.roundToInt(), 0) }
                .onPlaced { coordsRef[0] = it }
                .rokBotPressScale(pressedScale = 0.985f, interactionSource = rowInteraction)
                .background(colors.bgPaper)
                .combinedClickable(
                    interactionSource = rowInteraction,
                    indication = null,
                    onClick = {
                        if (kotlin.math.abs(offsetX.value) > 4f) {
                            onSwipeOpenChange(false)
                            scope.launch {
                                if (reducedMotion) offsetX.snapTo(0f) else offsetX.animateTo(0f, HomeSwipeSpring)
                            }
                        } else {
                            onPrewarm()
                            onClick()
                        }
                    },
                    onLongClick = {
                        if (kotlin.math.abs(offsetX.value) <= 4f) {
                            val bounds = coordsRef[0]?.takeIf { it.isAttached }?.boundsInWindow() ?: Rect.Zero
                            onLongPressWithBounds(bounds)
                        }
                    }
                )
                .padding(horizontal = 12.dp)
                .padding(start = 8.dp, end = 10.dp),
            verticalAlignment = Alignment.CenterVertically
        ) {
            Box {
                AgentAvatar(
                    agent = agent,
                    allAgents = allAgents,
                    gatewayUrl = gatewayUrl,
                    size = 48.dp,
                    showRunningDot = false,
                    dimmed = isOffline
                )
                if (isMain) {
                    NotchedMainAgentStar(
                        notchBackground = colors.bgPaper,
                        modifier = Modifier.align(Alignment.BottomEnd)
                    )
                }
            }

            Spacer(Modifier.width(14.dp))

            Column(modifier = Modifier.weight(1f)) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    if (isPinned) {
                        Icon(
                            imageVector = Icons.Rounded.PushPin,
                            contentDescription = null,
                            tint = colors.textMuted,
                            modifier = Modifier
                                .size(14.dp)
                                .padding(end = 4.dp)
                        )
                    }
                    Text(
                        text = agent.name.ifBlank { agent.id },
                        color = colors.textPrimary,
                        fontSize = RokBotType.listTitleSize,
                        fontWeight = RokBotType.listTitleWeight,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f)
                    )
                    Spacer(Modifier.width(8.dp))
                    val formattedTime = remember(agent.sortTimestamp, isZh, timeZone) {
                        TimeFormatter.formatListTimestamp(agent.sortTimestamp, isZh, timeZone)
                    }
                    Text(
                        text = formattedTime,
                        color = colors.textMuted,
                        fontSize = RokBotType.timestampSize
                    )
                }

                Spacer(Modifier.height(3.dp))

                Row(verticalAlignment = Alignment.CenterVertically) {
                    val draftText = draft?.text
                    if (!draftText.isNullOrBlank()) {
                        val draftAnnotated = remember(draftText, isZh, colors.danger, colors.textSecondary, colors.textPrimary, colors.bgSurface2) {
                            buildAnnotatedString {
                                withStyle(SpanStyle(color = colors.danger, fontWeight = FontWeight.Medium)) {
                                    append(if (isZh) "[草稿] " else "[Draft] ")
                                }
                                append(
                                    buildRichPreviewAnnotatedString(
                                        raw = draftText,
                                        baseColor = colors.textSecondary,
                                        strongColor = colors.textPrimary,
                                        codeBg = colors.bgSurface2
                                    )
                                )
                            }
                        }
                        Text(
                            text = draftAnnotated,
                            fontSize = RokBotType.listPreviewSize,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.weight(1f)
                        )
                    } else if (groupKey == HomeGroupKey.RUNNING || agent.isRunning || agent.isComposingMessage || TranscriptNormalizer.hasActiveBackgroundWork(agent)) {
                        val preview = remember(
                            agent.id, agent.activeProgress, agent.lastMessagePreview, agent.isComposingMessage, isZh
                        ) {
                            buildAgentPreview(agent, HomeGroupKey.RUNNING, allAgents, isZh)
                        }
                        ActivityLabel(
                            text = preview,
                            color = colors.textSecondary,
                            reducedMotion = reducedMotion,
                            modifier = Modifier.weight(1f)
                        )
                    } else {
                        val lastAuthorId = if (agent.isGroup) agent.lastMessageAuthorId else null
                        val fallbackAuthorName = remember(lastAuthorId, allAgents) {
                            if (lastAuthorId != null) allAgents.find { it.id == lastAuthorId }?.name else null
                        }
                        val lastAuthorName = lastAuthorNameOverride ?: fallbackAuthorName
                        val parsedPreview = remember(
                            agent.id, groupKey, agent.pendingAction, agent.lastMessagePreview,
                            agent.lastEntry, agent.title, agent.description, isZh
                        ) {
                            TranscriptNormalizer.parseRichPreview(agent, groupKey, allAgents, isZh)
                        }
                        val baseColor = if (groupKey == HomeGroupKey.PENDING) colors.warning else colors.textSecondary
                        val previewBody = parsedPreview.body
                        val hasInlineStyleMarkers = remember(previewBody) {
                            previewBody.contains("**") ||
                                previewBody.contains('`') ||
                                previewBody.contains("~~") ||
                                previewBody.contains("__")
                        }
                        val richPreview = remember(previewBody, hasInlineStyleMarkers, baseColor, colors.textPrimary, colors.bgSurface2) {
                            if (!hasInlineStyleMarkers) null
                            else buildRichPreviewAnnotatedString(
                                raw = previewBody,
                                baseColor = baseColor,
                                strongColor = colors.textPrimary,
                                codeBg = colors.bgSurface2,
                                alreadyNormalized = true
                            )
                        }
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(4.dp),
                            modifier = Modifier.weight(1f)
                        ) {
                            if (!lastAuthorName.isNullOrBlank()) {
                                Text(
                                    text = "$lastAuthorName:",
                                    color = baseColor,
                                    fontSize = RokBotType.listPreviewSize,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis
                                )
                            }
                            parsedPreview.mediaKind?.let { mk ->
                                val (icon, label) = when (mk) {
                                    TranscriptNormalizer.PreviewMediaKind.VOICE ->
                                        Icons.Rounded.GraphicEq to (if (isZh) "语音" else "Voice")
                                    TranscriptNormalizer.PreviewMediaKind.VOICE_CALL ->
                                        Icons.Rounded.Phone to (if (isZh) "通话" else "Call")
                                    TranscriptNormalizer.PreviewMediaKind.IMAGE ->
                                        Icons.Rounded.Image to (if (isZh) "图片" else "Photo")
                                    TranscriptNormalizer.PreviewMediaKind.VIDEO ->
                                        Icons.Rounded.Videocam to (if (isZh) "视频" else "Video")
                                    TranscriptNormalizer.PreviewMediaKind.FILE ->
                                        Icons.Rounded.AttachFile to (if (isZh) "文件" else "File")
                                }
                                val badgeText = if ((parsedPreview.mediaCount ?: 1) > 1) "$label ×${parsedPreview.mediaCount}" else label
                                Row(
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(3.dp),
                                    modifier = Modifier
                                        .clip(RoundedCornerShape(5.dp))
                                        .background(colors.bgSurface2)
                                        .padding(horizontal = 5.dp, vertical = 1.dp)
                                ) {
                                    Icon(
                                        imageVector = icon,
                                        contentDescription = null,
                                        tint = colors.textPrimary,
                                        modifier = Modifier.size(11.dp)
                                    )
                                    Text(
                                        text = badgeText,
                                        color = colors.textPrimary,
                                        fontSize = 10.5.sp,
                                        fontWeight = FontWeight.Medium,
                                        maxLines = 1
                                    )
                                }
                            }
                            parsedPreview.toneTags.forEach { tone ->
                                Box(
                                    modifier = Modifier
                                        .clip(RoundedCornerShape(4.dp))
                                        .background(colors.bgSurface2.copy(alpha = 0.75f))
                                        .padding(horizontal = 4.5.dp, vertical = 0.5.dp)
                                ) {
                                    Text(
                                        text = tone,
                                        color = colors.textSecondary,
                                        fontSize = 10.5.sp,
                                        fontStyle = FontStyle.Italic,
                                        maxLines = 1
                                    )
                                }
                            }
                            if (previewBody.isNotEmpty()) {
                                if (richPreview != null) {
                                    Text(
                                        text = richPreview,
                                        color = baseColor,
                                        fontSize = RokBotType.listPreviewSize,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                        modifier = Modifier.weight(1f)
                                    )
                                } else {
                                    Text(
                                        text = previewBody,
                                        color = baseColor,
                                        fontSize = RokBotType.listPreviewSize,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                        modifier = Modifier.weight(1f)
                                    )
                                }
                            }
                        }
                    }

                    if (outboxCount > 0) {
                        Spacer(Modifier.width(6.dp))
                        Icon(
                            imageVector = Icons.Rounded.ErrorOutline,
                            contentDescription = null,
                            tint = colors.danger,
                            modifier = Modifier.size(16.dp)
                        )
                    } else if (showUnreadDot) {
                        Spacer(Modifier.width(8.dp))
                        Box(
                            modifier = Modifier
                                .size(10.dp)
                                .clip(CircleShape)
                                .background(colors.blueAccent)
                        )
                    }
                }
            }
        }
    }
}

private val richPreviewAnnotatedCache = android.util.LruCache<String, AnnotatedString>(256)

private fun buildRichPreviewAnnotatedString(
    raw: String,
    baseColor: Color,
    strongColor: Color,
    codeBg: Color,
    alreadyNormalized: Boolean = false
): AnnotatedString {
    val cacheKey = "${if (alreadyNormalized) '1' else '0'}|${baseColor.value}|${strongColor.value}|${codeBg.value}|$raw"
    synchronized(richPreviewAnnotatedCache) {
        richPreviewAnnotatedCache.get(cacheKey)?.let { return it }
    }
    val tokens = TranscriptNormalizer.parseInlineRichTokens(raw, alreadyNormalized = alreadyNormalized)
    val built = if (tokens.isEmpty()) AnnotatedString(raw.replace('\n', ' ')) else buildAnnotatedString {
        tokens.forEach { tok ->
            when (tok.kind) {
                TranscriptNormalizer.RichPreviewSpanKind.TEXT ->
                    withStyle(SpanStyle(color = baseColor)) { append(tok.text) }
                TranscriptNormalizer.RichPreviewSpanKind.BOLD ->
                    withStyle(SpanStyle(color = strongColor, fontWeight = FontWeight.SemiBold)) { append(tok.text) }
                TranscriptNormalizer.RichPreviewSpanKind.ITALIC ->
                    withStyle(SpanStyle(color = baseColor, fontStyle = FontStyle.Italic)) { append(tok.text) }
                TranscriptNormalizer.RichPreviewSpanKind.CODE ->
                    withStyle(
                        SpanStyle(
                            color = strongColor,
                            background = codeBg,
                            fontFamily = FontFamily.Monospace
                        )
                    ) { append(tok.text) }
                TranscriptNormalizer.RichPreviewSpanKind.STRIKE ->
                    withStyle(SpanStyle(color = baseColor, textDecoration = TextDecoration.LineThrough)) { append(tok.text) }
            }
        }
    }
    synchronized(richPreviewAnnotatedCache) {
        richPreviewAnnotatedCache.put(cacheKey, built)
    }
    return built
}

private fun buildAgentPreview(
    agent: AgentSummary,
    groupKey: HomeGroupKey,
    allAgents: List<AgentSummary>,
    isZh: Boolean,
    preserveInlineMarkdown: Boolean = false
): String {
    fun formatSnippet(s: String): String =
        if (preserveInlineMarkdown) TranscriptNormalizer.normalizeInlineRichPreview(s)
        else TranscriptNormalizer.stripMarkdownForPreview(s)

    if (groupKey == HomeGroupKey.PENDING) {
        val kind = agent.pendingAction?.kind
        return when (kind) {
            "approval" -> if (isZh) "需要你审批操作" else "Approval required"
            "question" -> if (isZh) "等待你回答问题" else "Waiting for your answer"
            else -> if (isZh) "需要你的确认" else "Needs your attention"
        }
    }
    if (groupKey == HomeGroupKey.RUNNING) {
        val prog = agent.activeProgress?.workersPreview?.firstOrNull()?.activity?.takeIf { it.isNotBlank() }
            ?: agent.activeProgress?.currentStep?.takeIf { it.isNotBlank() }
            ?: agent.activeProgress?.title?.takeIf { it.isNotBlank() }
            ?: agent.activeProgress?.summary?.takeIf { it.isNotBlank() }
        if (!prog.isNullOrBlank()) return TranscriptNormalizer.stripMarkdownForPreview(prog)
        val streamingPreview = agent.lastMessagePreview?.let { TranscriptNormalizer.stripMarkdownForPreview(it) }
        if (!streamingPreview.isNullOrBlank()) return "$streamingPreview…"
        if (agent.isComposingMessage) return if (isZh) "正在输入…" else "Typing…"
        return if (isZh) "正在处理…" else "Working…"
    }

    val memberPrefix = if (agent.isGroup && !agent.lastMessageAuthorId.isNullOrBlank()) {
        val memberName = allAgents.find { it.id == agent.lastMessageAuthorId }?.name
        if (!memberName.isNullOrBlank()) "$memberName: " else ""
    } else ""

    val le = agent.lastEntry
    if (le != null) {
        if (le.kind == "text" && !le.text.isNullOrBlank()) {
            return memberPrefix + formatSnippet(le.text)
        }
        if (le.kind == "attachment") {
            val count = le.count ?: 1
            val firstKind = le.kinds.firstOrNull()?.kind ?: "file"
            val label = when (firstKind) {
                "image" -> if (isZh) "[图片]" else "[Image]"
                "video" -> if (isZh) "[视频]" else "[Video]"
                "audio" -> if (isZh) "[语音]" else "[Audio]"
                else -> if (isZh) "[文件]" else "[File]"
            }
            return memberPrefix + if (count > 1) "$label ×$count" else label
        }
    }
    val raw = agent.lastMessagePreview?.takeIf { it.isNotBlank() }
        ?: agent.title.takeIf { it.isNotBlank() }
        ?: agent.description.takeIf { it.isNotBlank() }
        ?: (if (isZh) "开始对话" else "Start a conversation")
    return memberPrefix + formatSnippet(raw).ifBlank { raw.replace('\n', ' ') }
}

@Composable
private fun HomeEmptyState(onCreateBot: () -> Unit) {
    val colors = RokBotPalette
    Column(
        modifier = Modifier
            .fillMaxSize()
            .padding(32.dp),
        verticalArrangement = Arrangement.Center,
        horizontalAlignment = Alignment.CenterHorizontally
    ) {
        Surface(
            shape = CircleShape,
            color = colors.bgSurface2,
            modifier = Modifier.size(72.dp)
        ) {
            Box(contentAlignment = Alignment.Center) {
                Icon(
                    imageVector = Icons.Rounded.SmartToy,
                    contentDescription = null,
                    tint = colors.textSecondary,
                    modifier = Modifier.size(34.dp)
                )
            }
        }
        Spacer(Modifier.height(16.dp))
        Text(
            text = tr("还没有 Bot", "No Bots yet"),
            color = colors.textPrimary,
            fontSize = 18.sp,
            fontWeight = FontWeight.SemiBold
        )
        Spacer(Modifier.height(18.dp))
        Button(
            onClick = onCreateBot,
            shape = RoundedCornerShape(RokBotRadius.pill),
            colors = ButtonDefaults.buttonColors(
                containerColor = colors.accent,
                contentColor = colors.accentText
            ),
            contentPadding = PaddingValues(horizontal = 24.dp, vertical = 12.dp)
        ) {
            Text(tr("新建 Bot", "New Bot"), fontWeight = FontWeight.SemiBold)
        }
    }
}

@Composable
private fun AllHiddenEmptyState(
    hiddenCount: Int,
    onShowHidden: () -> Unit,
    onCreateBot: () -> Unit
) {
    val colors = RokBotPalette
    Column(
        modifier = Modifier
            .fillMaxSize()
            .padding(32.dp),
        verticalArrangement = Arrangement.Center,
        horizontalAlignment = Alignment.CenterHorizontally
    ) {
        Surface(
            shape = CircleShape,
            color = colors.bgSurface2,
            modifier = Modifier.size(68.dp)
        ) {
            Box(contentAlignment = Alignment.Center) {
                Icon(
                    imageVector = Icons.Rounded.VisibilityOff,
                    contentDescription = null,
                    tint = colors.textSecondary,
                    modifier = Modifier.size(30.dp)
                )
            }
        }
        Spacer(Modifier.height(14.dp))
        Text(
            text = tr("所有 Bot 都已隐藏（$hiddenCount）", "All Bots are hidden ($hiddenCount)"),
            color = colors.textPrimary,
            fontSize = 17.sp,
            fontWeight = FontWeight.SemiBold
        )
        Spacer(Modifier.height(16.dp))
        Button(
            onClick = onShowHidden,
            shape = RoundedCornerShape(RokBotRadius.pill),
            colors = ButtonDefaults.buttonColors(
                containerColor = colors.accent,
                contentColor = colors.accentText
            )
        ) {
            Text(tr("查看已隐藏的 Bot", "Show hidden Bots"), fontWeight = FontWeight.SemiBold)
        }
        Spacer(Modifier.height(8.dp))
        TextButton(onClick = onCreateBot) {
            Text(tr("新建 Bot", "New Bot"), color = colors.textSecondary)
        }
    }
}

@Composable
private fun FilteredEmptyState(
    filter: String,
    onShowAll: () -> Unit
) {
    val colors = RokBotPalette
    val title = if (filter == "attention") {
        tr("没有待处理的 Bot", "No Bots need attention")
    } else {
        tr("没有未读会话", "No unread Bots")
    }
    Column(
        modifier = Modifier
            .fillMaxSize()
            .padding(32.dp),
        verticalArrangement = Arrangement.Center,
        horizontalAlignment = Alignment.CenterHorizontally
    ) {
        Icon(
            imageVector = Icons.Rounded.CheckCircleOutline,
            contentDescription = null,
            tint = colors.textMuted,
            modifier = Modifier.size(44.dp)
        )
        Spacer(Modifier.height(12.dp))
        Text(text = title, color = colors.textPrimary, fontSize = 16.sp, fontWeight = FontWeight.SemiBold)
        Spacer(Modifier.height(14.dp))
        OutlinedButton(
            onClick = onShowAll,
            shape = RoundedCornerShape(RokBotRadius.pill),
            border = BorderStroke(RokBotSize.border, colors.border)
        ) {
            Text(tr("显示全部", "Show all"), color = colors.textPrimary)
        }
    }
}

@Composable
private fun OfflineErrorEmptyState(
    isReconnecting: Boolean = false,
    errorMessage: String? = null,
    onRetry: () -> Unit,
    onOpenDiagnostics: () -> Unit = {}
) {
    val colors = RokBotPalette
    val hasError = !isReconnecting && !errorMessage.isNullOrBlank()
    Column(
        modifier = Modifier
            .fillMaxSize()
            .padding(32.dp),
        verticalArrangement = Arrangement.Center,
        horizontalAlignment = Alignment.CenterHorizontally
    ) {
        if (isReconnecting) {
            CircularProgressIndicator(
                modifier = Modifier.size(36.dp),
                strokeWidth = 3.dp,
                color = colors.warning
            )
        } else {
            Icon(
                imageVector = if (hasError) Icons.Rounded.ErrorOutline else Icons.Rounded.WarningAmber,
                contentDescription = null,
                tint = if (hasError) colors.danger else colors.warning,
                modifier = Modifier.size(44.dp)
            )
        }
        Spacer(Modifier.height(12.dp))
        Text(
            text = when {
                isReconnecting -> tr("正在重连服务器…", "Reconnecting to Host…")
                hasError -> tr("仍无法连接到 Host", "Still unable to reach Host")
                else -> tr("无法加载 Bot 列表", "Couldn't load Bots")
            },
            color = colors.textPrimary,
            fontSize = 17.sp,
            fontWeight = FontWeight.SemiBold
        )
        if (hasError) {
            Spacer(Modifier.height(6.dp))
            Text(
                text = errorMessage.orEmpty(),
                color = colors.danger,
                fontSize = 13.sp,
                textAlign = TextAlign.Center
            )
        }
        Spacer(Modifier.height(14.dp))
        Button(
            onClick = onRetry,
            enabled = !isReconnecting,
            shape = RoundedCornerShape(RokBotRadius.pill),
            colors = ButtonDefaults.buttonColors(containerColor = colors.accent, contentColor = colors.accentText)
        ) {
            Text(
                if (isReconnecting) tr("重连中…", "Retrying…") else tr("重试", "Try again"),
                fontWeight = FontWeight.SemiBold
            )
        }
        Spacer(Modifier.height(8.dp))
        OutlinedButton(
            onClick = onOpenDiagnostics,
            shape = RoundedCornerShape(RokBotRadius.pill),
            border = BorderStroke(RokBotSize.border, colors.border)
        ) {
            Text(tr("运行诊断", "Run Diagnostics"), color = colors.textPrimary)
        }
    }
}

@Composable
private fun HomeFloatingBottomBar(
    modifier: Modifier = Modifier,
    showConnectors: Boolean = true,
    showWorkbench: Boolean = false,
    onConnectorsClick: () -> Unit,
    onWorkbenchClick: () -> Unit = {},
    onSearchClick: () -> Unit
) {
    val colors = RokBotPalette
    val connectInteraction = remember { MutableInteractionSource() }
    val workbenchInteraction = remember { MutableInteractionSource() }
    val searchInteraction = remember { MutableInteractionSource() }
    Row(
        modifier = modifier.fillMaxWidth(),
        verticalAlignment = Alignment.CenterVertically
    ) {
        if (showConnectors) {
        val connectDesc = tr("连接应用", "Connect apps")
        Surface(
            onClick = onConnectorsClick,
            interactionSource = connectInteraction,
            shape = CircleShape,
            color = colors.glassSurface,
            border = BorderStroke(1.dp, colors.glassStroke),
            shadowElevation = 0.dp,
            tonalElevation = 0.dp,
            modifier = Modifier
                .size(44.dp)
                .rokBotPressScale(pressedScale = 0.95f, interactionSource = connectInteraction)
                .rokBotSoftShadow(isCircle = true)
                .semantics { contentDescription = connectDesc }
        ) {
            Box(contentAlignment = Alignment.Center) {
                Canvas(modifier = Modifier.size(20.dp)) {
                    val strokeW = 1.8.dp.toPx()
                    val sq = size.minDimension * 0.36f
                    val r = CornerRadius(2.5.dp.toPx(), 2.5.dp.toPx())
                    val gap = size.minDimension * 0.56f
                    drawRoundRect(
                        color = colors.textPrimary,
                        topLeft = Offset(size.width * 0.08f, size.height * 0.08f),
                        size = Size(sq, sq),
                        cornerRadius = r,
                        style = Stroke(width = strokeW)
                    )
                    drawRoundRect(
                        color = colors.textPrimary,
                        topLeft = Offset(gap, size.height * 0.08f),
                        size = Size(sq, sq),
                        cornerRadius = r,
                        style = Stroke(width = strokeW)
                    )
                    drawRoundRect(
                        color = colors.textPrimary,
                        topLeft = Offset(size.width * 0.08f, gap),
                        size = Size(sq, sq),
                        cornerRadius = r,
                        style = Stroke(width = strokeW)
                    )
                    val cx = gap + sq / 2f
                    val cy = gap + sq / 2f
                    val arm = sq * 0.48f
                    drawLine(
                        color = colors.textPrimary,
                        start = Offset(cx - arm, cy),
                        end = Offset(cx + arm, cy),
                        strokeWidth = strokeW,
                        cap = StrokeCap.Round
                    )
                    drawLine(
                        color = colors.textPrimary,
                        start = Offset(cx, cy - arm),
                        end = Offset(cx, cy + arm),
                        strokeWidth = strokeW,
                        cap = StrokeCap.Round
                    )
                }
            }
        }
        Spacer(Modifier.width(10.dp))
        }
        if (showWorkbench) {
            val workbenchDesc = tr("工作台", "Workbench")
            Surface(
                onClick = onWorkbenchClick,
                interactionSource = workbenchInteraction,
                shape = CircleShape,
                color = colors.glassSurface,
                border = BorderStroke(1.dp, colors.glassStroke),
                shadowElevation = 0.dp,
                tonalElevation = 0.dp,
                modifier = Modifier
                    .size(44.dp)
                    .rokBotPressScale(pressedScale = 0.95f, interactionSource = workbenchInteraction)
                    .rokBotSoftShadow(isCircle = true)
                    .semantics { contentDescription = workbenchDesc }
            ) {
                Box(contentAlignment = Alignment.Center) {
                    Icon(
                        imageVector = LucideTerminalIcon,
                        contentDescription = null,
                        tint = colors.textPrimary,
                        modifier = Modifier.size(20.dp)
                    )
                }
            }
            Spacer(Modifier.width(10.dp))
        }
        Surface(
            onClick = onSearchClick,
            interactionSource = searchInteraction,
            shape = CircleShape,
            color = colors.glassSurface,
            border = BorderStroke(1.dp, colors.glassStroke),
            shadowElevation = 0.dp,
            tonalElevation = 0.dp,
            modifier = Modifier
                .weight(1f)
                .height(44.dp)
                .rokBotPressScale(pressedScale = 0.97f, interactionSource = searchInteraction)
                .rokBotSoftShadow(shapeRadiusDp = 22.dp)
        ) {
            Row(
                modifier = Modifier.padding(horizontal = 16.dp),
                verticalAlignment = Alignment.CenterVertically
            ) {
                Icon(
                    imageVector = Icons.Rounded.Search,
                    contentDescription = null,
                    tint = colors.textPrimary,
                    modifier = Modifier.size(20.dp)
                )
                Spacer(Modifier.width(10.dp))
                Text(
                    text = tr("搜索", "Search"),
                    color = colors.textMuted,
                    fontSize = 15.sp
                )
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun CreateSectionSheet(
    agents: List<AgentSummary>,
    gatewayUrl: String?,
    existingSection: SidebarSection? = null,
    preselectedAgentIds: List<String> = emptyList(),
    onDismiss: () -> Unit,
    onSave: (name: String, agentIds: List<String>) -> Unit
) {
    val colors = RokBotPalette
    val haptics = rememberRokBotHaptics()
    val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)
    var sectionName by remember(existingSection?.id) { mutableStateOf(existingSection?.displayTitle.orEmpty()) }
    val selectedIds = remember(existingSection?.id, preselectedAgentIds) {
        mutableStateListOf<String>().apply { addAll(preselectedAgentIds.distinct()) }
    }

    ModalBottomSheet(
        onDismissRequest = onDismiss,
        sheetState = sheetState,
        containerColor = colors.bgHeader,
        shape = SquircleSheetShape(RokBotRadius.sheet)
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .fillMaxHeight(0.84f)
                .padding(horizontal = 16.dp)
                .imePadding()
        ) {
            Text(
                text = if (existingSection == null) tr("新建分组", "New Section") else tr("编辑分组", "Edit Section"),
                color = colors.textPrimary,
                fontSize = 19.sp,
                fontWeight = FontWeight.Bold,
                modifier = Modifier.padding(horizontal = 4.dp, vertical = 6.dp)
            )
            OutlinedTextField(
                value = sectionName,
                onValueChange = { sectionName = it.take(32) },
                label = { Text(tr("分组名称 *", "Section name *")) },
                placeholder = { Text(tr("例如：研发助手、日常效率", "e.g. Engineering, Daily")) },
                singleLine = true,
                shape = RoundedCornerShape(RokBotRadius.input),
                modifier = Modifier.fillMaxWidth()
            )
            SectionLabel(
                tr("选择要包含的 Bot（已选 ${selectedIds.size}）", "Include Bots (${selectedIds.size} selected)"),
                modifier = Modifier.padding(top = 12.dp)
            )
            Surface(
                shape = SquircleShape(RokBotRadius.card),
                color = colors.bgCard,
                border = BorderStroke(RokBotSize.border, colors.border),
                modifier = Modifier
                    .fillMaxWidth()
                    .weight(1f)
                    .padding(top = 6.dp)
            ) {
                if (agents.isEmpty()) {
                    Box(modifier = Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                        Text(tr("暂无可选 Bot", "No Bots available"), color = colors.textMuted, fontSize = 14.sp)
                    }
                } else {
                    LazyColumn(modifier = Modifier.blockModalSheetBottomBounce()) {
                        items(agents, key = { it.id }) { agent ->
                            val picked = agent.id in selectedIds
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .clickable {
                                        haptics.tick()
                                        if (picked) selectedIds.remove(agent.id) else selectedIds.add(agent.id)
                                    }
                                    .padding(horizontal = 14.dp, vertical = 10.dp),
                                verticalAlignment = Alignment.CenterVertically
                            ) {
                                AgentAvatar(
                                    agent = agent,
                                    allAgents = agents,
                                    gatewayUrl = gatewayUrl,
                                    size = 38.dp
                                )
                                Spacer(Modifier.width(12.dp))
                                Column(modifier = Modifier.weight(1f)) {
                                    Text(
                                        text = agent.name.ifBlank { agent.id },
                                        color = colors.textPrimary,
                                        fontSize = 15.sp,
                                        fontWeight = FontWeight.Medium,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis
                                    )
                                    if (agent.title.isNotBlank()) {
                                        Text(
                                            text = agent.title,
                                            color = colors.textSecondary,
                                            fontSize = 12.sp,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis
                                        )
                                    }
                                }
                                Box(
                                    modifier = Modifier
                                        .size(24.dp)
                                        .clip(CircleShape)
                                        .background(if (picked) colors.blueAccent else colors.bgSurface2),
                                    contentAlignment = Alignment.Center
                                ) {
                                    if (picked) {
                                        Icon(Icons.Rounded.Check, contentDescription = null, tint = Color.White, modifier = Modifier.size(16.dp))
                                    }
                                }
                            }
                        }
                    }
                }
            }
            Spacer(Modifier.height(12.dp))
            Button(
                onClick = {
                    val trimmed = SidebarSection.normalizeTitle(sectionName)
                    if (trimmed.isNotEmpty()) onSave(trimmed, selectedIds.toList())
                },
                enabled = sectionName.isNotBlank(),
                shape = RoundedCornerShape(RokBotRadius.pill),
                colors = ButtonDefaults.buttonColors(containerColor = colors.accent, contentColor = colors.accentText),
                modifier = Modifier
                    .fillMaxWidth()
                    .height(50.dp)
            ) {
                Text(
                    text = if (existingSection == null) tr("创建分组", "Create Section") else tr("保存分组", "Save Section"),
                    fontWeight = FontWeight.SemiBold
                )
            }
            Spacer(Modifier.height(20.dp))
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun MoveToGroupSheet(
    agent: AgentSummary,
    sections: List<SidebarSection>,
    onDismiss: () -> Unit,
    onSelectSection: (sectionId: String?, sectionName: String?) -> Unit,
    onCreateNewSection: () -> Unit
) {
    val colors = RokBotPalette
    val currentSectionId = sections.find { agent.id in it.agentIds }?.id
    ModalBottomSheet(
        onDismissRequest = onDismiss,
        containerColor = colors.bgHeader,
        shape = SquircleSheetShape(RokBotRadius.sheet)
    ) {
        Column(modifier = Modifier.padding(horizontal = 16.dp, vertical = 8.dp)) {
            Text(
                text = tr("移入分组 · ${agent.name}", "Move ${agent.name} to Group"),
                color = colors.textPrimary,
                fontSize = 18.sp,
                fontWeight = FontWeight.Bold,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.padding(horizontal = 6.dp, vertical = 8.dp)
            )
            InsetGroup {
                InsetNavRow(
                    title = tr("其他 Bot（不分组）", "All Bots (Ungrouped)"),
                    leadingIcon = Icons.Rounded.ViewAgenda,
                    trailingIcon = if (currentSectionId == null) Icons.Rounded.Check else null,
                    onClick = { onSelectSection(null, null) }
                )
                sections.forEach { sec ->
                    InsetDivider()
                    InsetNavRow(
                        title = sec.displayTitle.ifBlank { sec.id },
                        trailingText = "${sec.agentIds.size}",
                        leadingIcon = Icons.Rounded.BookmarkBorder,
                        trailingIcon = if (currentSectionId == sec.id) Icons.Rounded.Check else null,
                        onClick = { onSelectSection(sec.id, sec.displayTitle) }
                    )
                }
                InsetDivider()
                InsetNavRow(
                    title = tr("新建分组并移入…", "New section & move…"),
                    leadingIcon = Icons.Rounded.Add,
                    titleColor = colors.blueAccent,
                    onClick = onCreateNewSection
                )
            }
            Spacer(Modifier.height(24.dp))
        }
    }
}



@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun HiddenBotsSheet(
    hiddenAgents: List<AgentSummary>,
    allAgents: List<AgentSummary>,
    gatewayUrl: String?,
    onDismiss: () -> Unit,
    onShowHelp: () -> Unit = {},
    onOpenChat: (String) -> Unit,
    onUnhide: (AgentSummary) -> Unit
) {
    val colors = RokBotPalette
    ModalBottomSheet(
        onDismissRequest = onDismiss,
        containerColor = colors.bgHeader,
        shape = SquircleSheetShape(RokBotRadius.sheet)
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 16.dp, vertical = 8.dp)
        ) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 4.dp, vertical = 8.dp),
                verticalAlignment = Alignment.CenterVertically
            ) {
                Text(
                    text = tr("已隐藏的 Bot", "Hidden Bots"),
                    color = colors.textPrimary,
                    fontSize = 19.sp,
                    fontWeight = FontWeight.Bold,
                    modifier = Modifier.weight(1f)
                )
                IconButton(onClick = onShowHelp) {
                    Icon(
                        imageVector = Icons.Rounded.HelpOutline,
                        contentDescription = tr("隐藏说明", "Hidden Bots help"),
                        tint = colors.textSecondary
                    )
                }
            }
            if (hiddenAgents.isEmpty()) {
                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(vertical = 32.dp),
                    contentAlignment = Alignment.Center
                ) {
                    Text(tr("没有已隐藏的 Bot", "No hidden Bots"), color = colors.textMuted, fontSize = 14.sp)
                }
            } else {
                InsetGroup {
                    hiddenAgents.forEachIndexed { idx, agent ->
                        if (idx > 0) InsetDivider()
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clickable { onOpenChat(agent.id) }
                                .padding(horizontal = 14.dp, vertical = 10.dp),
                            verticalAlignment = Alignment.CenterVertically
                        ) {
                            AgentAvatar(
                                agent = agent,
                                allAgents = allAgents,
                                gatewayUrl = gatewayUrl,
                                size = 40.dp
                            )
                            Spacer(Modifier.width(12.dp))
                            Column(modifier = Modifier.weight(1f)) {
                                Text(
                                    text = agent.name.ifBlank { agent.id },
                                    color = colors.textPrimary,
                                    fontSize = 15.sp,
                                    fontWeight = FontWeight.Medium,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis
                                )
                                if (agent.title.isNotBlank()) {
                                    Text(
                                        text = agent.title,
                                        color = colors.textSecondary,
                                        fontSize = 12.sp,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis
                                    )
                                }
                            }
                            TextButton(onClick = { onUnhide(agent) }) {
                                Text(tr("恢复显示", "Unhide"), color = colors.blueAccent, fontWeight = FontWeight.SemiBold)
                            }
                        }
                    }
                }
            }
            Spacer(Modifier.height(24.dp))
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun FailedSendsSheet(
    repository: ChatRepository,
    agents: List<AgentSummary>,
    gatewayUrl: String?,
    onDismiss: () -> Unit,
    onOpenAgent: (String) -> Unit
) {
    val colors = RokBotPalette
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val haptics = rememberRokBotHaptics()
    var items by remember { mutableStateOf<List<OutboxItemEntity>>(emptyList()) }
    var loading by remember { mutableStateOf(true) }

    suspend fun reload() {
        loading = true
        val hostId = repository.refreshHostId()
        items = withContext(Dispatchers.IO) {
            runCatching { LocalCacheDb.getInstance(context).outboxDao().getOutbox(hostId) }
                .getOrDefault(emptyList())
        }
        loading = false
    }

    LaunchedEffect(Unit) { reload() }

    ModalBottomSheet(
        onDismissRequest = onDismiss,
        containerColor = colors.bgHeader,
        shape = SquircleSheetShape(RokBotRadius.sheet)
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 16.dp, vertical = 8.dp)
        ) {
            Text(
                text = tr("未发送成功的消息", "Failed Sends"),
                color = colors.textPrimary,
                fontSize = 19.sp,
                fontWeight = FontWeight.Bold,
                modifier = Modifier.padding(horizontal = 4.dp, vertical = 8.dp)
            )
            when {
                loading -> {
                    Box(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(vertical = 28.dp),
                        contentAlignment = Alignment.Center
                    ) {
                        CircularProgressIndicator(strokeWidth = 2.dp, modifier = Modifier.size(24.dp))
                    }
                }

                items.isEmpty() -> {
                    Box(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(vertical = 28.dp),
                        contentAlignment = Alignment.Center
                    ) {
                        Text(tr("暂无发送失败的消息", "No failed messages"), color = colors.textMuted, fontSize = 14.sp)
                    }
                }

                else -> {
                    InsetGroup {
                        items.forEachIndexed { idx, outbox ->
                            if (idx > 0) InsetDivider()
                            val agent = agents.find { it.id == outbox.agentId }
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .clickable { onOpenAgent(outbox.agentId) }
                                    .padding(horizontal = 14.dp, vertical = 10.dp),
                                verticalAlignment = Alignment.CenterVertically
                            ) {
                                if (agent != null) {
                                    AgentAvatar(agent = agent, allAgents = agents, gatewayUrl = gatewayUrl, size = 36.dp)
                                    Spacer(Modifier.width(10.dp))
                                }
                                Column(modifier = Modifier.weight(1f)) {
                                    Text(
                                        text = agent?.name ?: outbox.agentId,
                                        color = colors.textPrimary,
                                        fontSize = 15.sp,
                                        fontWeight = FontWeight.SemiBold,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis
                                    )
                                    Text(
                                        text = outbox.prompt.ifBlank { tr("[附件消息]", "[Attachment]") },
                                        color = colors.textSecondary,
                                        fontSize = 13.sp,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis
                                    )
                                    if (!outbox.lastError.isNullOrBlank()) {
                                        Text(
                                            text = outbox.lastError,
                                            color = colors.danger,
                                            fontSize = 12.sp,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis
                                        )
                                    }
                                }
                                IconButton(onClick = {
                                    haptics.tick()
                                    scope.launch {
                                        runCatching { repository.retryFailedMessage("local-${outbox.id}") }
                                        reload()
                                    }
                                }) {
                                    Icon(Icons.Rounded.Refresh, contentDescription = tr("重试", "Retry"), tint = colors.blueAccent)
                                }
                                IconButton(onClick = {
                                    haptics.tick()
                                    scope.launch {
                                        runCatching { repository.discardFailedMessage("local-${outbox.id}") }
                                        reload()
                                    }
                                }) {
                                    Icon(Icons.Rounded.DeleteOutline, contentDescription = tr("丢弃", "Discard"), tint = colors.danger)
                                }
                            }
                        }
                    }
                }
            }
            Spacer(Modifier.height(24.dp))
        }
    }
}
