package dev.rokbot.app.ui.home

import androidx.activity.compose.BackHandler
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.snap
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInHorizontally
import androidx.compose.animation.slideOutHorizontally
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.KeyboardArrowLeft
import androidx.compose.material.icons.automirrored.rounded.KeyboardArrowRight
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.TransformOrigin
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.boundsInWindow
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.rokbot.app.data.model.AgentSummary
import dev.rokbot.app.data.model.SidebarSection
import dev.rokbot.app.data.repo.PeekPreviewBubble
import dev.rokbot.app.data.repo.TranscriptNormalizer
import dev.rokbot.app.ui.components.AgentAvatar
import dev.rokbot.app.ui.components.rememberRokBotHaptics
import dev.rokbot.app.ui.components.rokBotSoftShadow
import dev.rokbot.app.ui.theme.LocalReducedMotion
import dev.rokbot.app.ui.theme.RokBotPalette
import dev.rokbot.app.ui.theme.tr
import dev.rokbot.design.tokens.glassStroke
import dev.rokbot.design.tokens.glassSurface
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlin.math.roundToInt

internal const val SAND_MENU_SHRINK_OUT_MS = 160
internal const val SAND_MENU_UNMOUNT_MS = 200L

internal enum class SandMenuPage {
    ROOT,
    MOVE_TO,
    MORE
}

internal data class HomeContextMenuRequest(
    val agent: AgentSummary,
    val anchorBoundsInWindow: Rect,
    val fromPinnedTile: Boolean
)

internal data class SandMenuActionItem(
    val label: String,
    val icon: ImageVector,
    val badgeText: String? = null,
    val tint: Color? = null,
    val onClick: () -> Unit
)

internal fun isMainBot(agent: AgentSummary, mainAgentId: String? = null): Boolean =
    if (!mainAgentId.isNullOrBlank()) {
        agent.id == mainAgentId
    } else {
        agent.isMain ||
            agent.id == "main" ||
            agent.origin.equals("system", ignoreCase = true) ||
            agent.origin.equals("main", ignoreCase = true) ||
            agent.origin.equals("default", ignoreCase = true)
    }

/**
 * Pure placement math for [AndroidSandMenuOverlay]:
 * - `10.dp` gap from trigger
 * - `12.dp` screen edge margin + safe-area top/bottom insets (statusBars + navigationBars/ime)
 * - Optional start/end alignment by anchor half-width
 * - auto-flips above/below (`roomBelow` vs `roomAbove`)
 */
internal fun computeSandMenuOffset(
    containerSize: IntSize,
    anchorLocal: Rect,
    menuSize: IntSize,
    gapPx: Float,
    edgeMarginPx: Float,
    safeTopPx: Float = edgeMarginPx,
    safeBottomPx: Float = edgeMarginPx,
    alignByAnchorHalfWidth: Boolean = false
): Pair<IntOffset, Boolean> {
    if (containerSize.width <= 0 || containerSize.height <= 0) {
        return IntOffset(edgeMarginPx.roundToInt(), safeTopPx.roundToInt()) to true
    }
    val w = menuSize.width.toFloat().coerceAtLeast(1f)
    val h = menuSize.height.toFloat().coerceAtLeast(1f)
    val maxX = (containerSize.width - edgeMarginPx - w).coerceAtLeast(edgeMarginPx)
    val wideAnchor = anchorLocal.width >= containerSize.width * 0.65f
    val effectiveAlignByEdge = alignByAnchorHalfWidth && !wideAnchor
    val preferredX = if (effectiveAlignByEdge) {
        if (anchorLocal.center.x <= containerSize.width / 2f) {
            anchorLocal.left
        } else {
            anchorLocal.right - w
        }
    } else {
        anchorLocal.center.x - w / 2f
    }
    val x = preferredX.coerceIn(edgeMarginPx, maxX)

    val roomBelow = containerSize.height - (anchorLocal.bottom + gapPx + safeBottomPx)
    val roomAbove = anchorLocal.top - gapPx - safeTopPx
    val placeBelow = roomBelow >= h || roomBelow >= roomAbove

    val maxY = (containerSize.height - safeBottomPx - h).coerceAtLeast(safeTopPx)
    val rawY = if (placeBelow) {
        anchorLocal.bottom + gapPx
    } else {
        anchorLocal.top - gapPx - h
    }
    val y = rawY.coerceIn(safeTopPx, maxY)
    return IntOffset(x.roundToInt(), y.roundToInt()) to placeBelow
}

/**
 * Shared anchored popover shell with:
 * - Retained last request during `160ms` `shrinkOut` exit (`scale * 0.85f` + `alpha -> 0f`), unmounting at `200ms`
 * - Enter spring `0.35 -> 1.0f` (`dampingRatio = 0.8f`) anchored to trigger corner
 * - Hidden (`alpha = 0f`) until `onSizeChanged` completes (zero frame-1 jump)
 * - Clamping against `statusBars` + `navigationBars`/`ime` + `12.dp` inset
 * - Auto-dismiss on IME toggle or window resize
 */
@Composable
private fun <T : Any> SandMenuOverlayShell(
    request: T?,
    requestKey: (T) -> Any,
    anchorOf: (T) -> Rect,
    fitsContent: Boolean = false,
    onBackOverride: (() -> Boolean)? = null,
    onDismiss: () -> Unit,
    content: @Composable (activeRequest: T, isExiting: Boolean) -> Unit
) {
    val colors = RokBotPalette
    val density = LocalDensity.current
    val reducedMotion = LocalReducedMotion.current

    var retainedRequest by remember { mutableStateOf<T?>(null) }
    var isExiting by remember { mutableStateOf(false) }

    if (request != null) {
        if (retainedRequest != request || isExiting) {
            retainedRequest = request
            isExiting = false
        }
    } else if (retainedRequest != null && !isExiting) {
        isExiting = true
    }

    val activeRequest = retainedRequest ?: return
    val activeKey = remember(activeRequest) { requestKey(activeRequest) }

    LaunchedEffect(isExiting, activeKey) {
        if (isExiting) {
            delay(if (reducedMotion) 40L else SAND_MENU_UNMOUNT_MS)
            retainedRequest = null
            isExiting = false
        }
    }

    var containerSize by remember { mutableStateOf(IntSize.Zero) }
    var containerOriginInWindow by remember { mutableStateOf(androidx.compose.ui.geometry.Offset.Zero) }
    var menuSize by remember(activeKey) { mutableStateOf(IntSize.Zero) }
    val hasMeasured = menuSize.width > 0 && menuSize.height > 0 && containerSize.width > 0 && containerSize.height > 0

    val scaleAnim = remember(activeKey) { Animatable(0.35f) }
    val alphaAnim = remember(activeKey) { Animatable(0f) }

    LaunchedEffect(hasMeasured, isExiting, activeKey, reducedMotion) {
        if (!hasMeasured) return@LaunchedEffect
        if (isExiting) {
            if (reducedMotion) {
                scaleAnim.snapTo(0.85f)
                alphaAnim.snapTo(0f)
            } else {
                val exitTargetScale = (scaleAnim.value * 0.85f).coerceAtLeast(0.35f)
                launch { scaleAnim.animateTo(exitTargetScale, tween(SAND_MENU_SHRINK_OUT_MS)) }
                launch { alphaAnim.animateTo(0f, tween(SAND_MENU_SHRINK_OUT_MS)) }
            }
        } else {
            if (reducedMotion) {
                scaleAnim.snapTo(1f)
                alphaAnim.snapTo(1f)
            } else {
                launch {
                    scaleAnim.animateTo(
                        targetValue = 1f,
                        animationSpec = spring(dampingRatio = 0.8f, stiffness = 460f)
                    )
                }
                launch { alphaAnim.animateTo(1f, tween(130)) }
            }
        }
    }

    val statusTopPx = WindowInsets.statusBars.getTop(density).toFloat()
    val navBottomPx = WindowInsets.navigationBars.getBottom(density).toFloat()
    val imeBottomPx = WindowInsets.ime.getBottom(density).toFloat()
    val imeVisible = imeBottomPx > 0f

    var initialImeVisible by remember(activeKey) { mutableStateOf<Boolean?>(null) }
    LaunchedEffect(imeVisible, activeKey) {
        val init = initialImeVisible
        if (init == null) {
            initialImeVisible = imeVisible
        } else if (init != imeVisible && !isExiting) {
            onDismiss()
        }
    }

    var initialContainerSize by remember(activeKey) { mutableStateOf<IntSize?>(null) }
    LaunchedEffect(containerSize, activeKey) {
        if (containerSize.width > 0 && containerSize.height > 0) {
            val init = initialContainerSize
            if (init == null) {
                initialContainerSize = containerSize
            } else if (init != containerSize && !isExiting) {
                onDismiss()
            }
        }
    }

    BackHandler(enabled = !isExiting) {
        if (onBackOverride?.invoke() != true) {
            onDismiss()
        }
    }

    val anchorLocal = remember(activeRequest, containerOriginInWindow) {
        anchorOf(activeRequest).translate(-containerOriginInWindow.x, -containerOriginInWindow.y)
    }
    val gapPx = with(density) { 10.dp.toPx() }
    val edgeMarginPx = with(density) { 12.dp.toPx() }
    val safeTopPx = statusTopPx + edgeMarginPx
    val safeBottomPx = maxOf(navBottomPx, imeBottomPx) + edgeMarginPx
    val (offset, placedBelow) = remember(
        containerSize,
        anchorLocal,
        menuSize,
        gapPx,
        edgeMarginPx,
        safeTopPx,
        safeBottomPx
    ) {
        computeSandMenuOffset(
            containerSize = containerSize,
            anchorLocal = anchorLocal,
            menuSize = menuSize,
            gapPx = gapPx,
            edgeMarginPx = edgeMarginPx,
            safeTopPx = safeTopPx,
            safeBottomPx = safeBottomPx,
            alignByAnchorHalfWidth = true
        )
    }

    val maxAllowedWidth = with(density) {
        val avail = (containerSize.width - edgeMarginPx * 2f).toDp()
        if (containerSize.width > 0) avail.coerceIn(200.dp, 360.dp) else 268.dp
    }
    val wideAnchor = containerSize.width > 0 && anchorLocal.width >= containerSize.width * 0.65f
    val alignEnd = containerSize.width > 0 && anchorLocal.center.x > containerSize.width / 2f
    val pivotX = if (wideAnchor) {
        0.5f
    } else if (menuSize.width > 0) {
        val cornerX = if (alignEnd) anchorLocal.right else anchorLocal.left
        ((cornerX - offset.x) / menuSize.width.toFloat()).coerceIn(0f, 1f)
    } else if (alignEnd) {
        1f
    } else {
        0f
    }

    val widthModifier = if (fitsContent) {
        Modifier.width(IntrinsicSize.Max).widthIn(min = 188.dp, max = maxAllowedWidth.coerceAtMost(276.dp))
    } else {
        Modifier.width(maxAllowedWidth.coerceAtMost(276.dp).coerceAtLeast(248.dp))
    }

    Box(
        modifier = Modifier
            .fillMaxSize()
            .onGloballyPositioned { coords ->
                containerSize = coords.size
                containerOriginInWindow = coords.boundsInWindow().topLeft
            }
            .then(
                if (!isExiting) {
                    Modifier.pointerInput(activeKey) {
                        detectTapGestures { onDismiss() }
                    }
                } else {
                    Modifier
                }
            )
    ) {
        Surface(
            shape = RoundedCornerShape(22.dp),
            color = colors.glassSurface,
            border = BorderStroke(1.dp, colors.glassStroke),
            shadowElevation = 0.dp,
            tonalElevation = 0.dp,
            modifier = Modifier
                .offset { offset }
                .then(widthModifier)
                .heightIn(max = 420.dp)
                .onSizeChanged { menuSize = it }
                .graphicsLayer {
                    scaleX = scaleAnim.value
                    scaleY = scaleAnim.value
                    alpha = if (hasMeasured) alphaAnim.value else 0f
                    transformOrigin = TransformOrigin(pivotX, if (placedBelow) 0f else 1f)
                }
                .rokBotSoftShadow(shapeRadiusDp = 22.dp)
                .pointerInput(activeKey) {
                    detectTapGestures { /* consume taps inside menu */ }
                }
        ) {
            content(activeRequest, isExiting)
        }
    }
}

/**
 * iOS Peek & Pop style long-press focus overlay for Bot rows and pinned tiles:
 * - Soft dimmed backdrop (with background blur applied in HomeScreen on API 31+)
 * - Elevated live chat preview card showing the Bot's last 4 cached bubbles (tap to open chat)
 * - Stacked rounded glass action menu card keeping ROOT / MOVE_TO / MORE pages & haptics
 *
 * NOTE: [computeSandMenuOffset], [SandMenuOverlayShell], and the top-bar `+` popover overload
 * below remain untouched for existing callers and unit tests.
 */
@Composable
internal fun AndroidSandMenuOverlay(
    request: HomeContextMenuRequest?,
    isPinnedFor: (AgentSummary) -> Boolean,
    isUnreadFor: (AgentSummary) -> Boolean,
    sections: List<SidebarSection>,
    mainAgentId: String? = null,
    allAgents: List<AgentSummary> = emptyList(),
    gatewayUrl: String? = null,
    initialPreviewBubbles: (String) -> List<PeekPreviewBubble> = { emptyList() },
    loadPreviewBubbles: suspend (String) -> List<PeekPreviewBubble> = { emptyList() },
    onOpenChat: ((AgentSummary) -> Unit)? = null,
    fitsContent: Boolean = false,
    onDismiss: () -> Unit,
    onToggleUnread: (AgentSummary) -> Unit,
    onTogglePin: (AgentSummary) -> Unit,
    onToggleMainBot: (AgentSummary) -> Unit = {},
    onMoveToSection: (agent: AgentSummary, sectionId: String?, sectionName: String?) -> Unit,
    onCreateNewSection: (AgentSummary) -> Unit,
    onRename: (AgentSummary) -> Unit,
    onHide: (AgentSummary) -> Unit,
    onCopyId: (AgentSummary) -> Unit,
    onDelete: (AgentSummary) -> Unit
) {
    val colors = RokBotPalette
    val haptics = rememberRokBotHaptics()
    val reducedMotion = LocalReducedMotion.current
    val destructiveRed = if (colors.isDark) Color(0xFFFF9592) else Color(0xFFCE2C31)

    var retainedRequest by remember { mutableStateOf<HomeContextMenuRequest?>(null) }
    var isExiting by remember { mutableStateOf(false) }

    if (request != null) {
        if (retainedRequest != request || isExiting) {
            retainedRequest = request
            isExiting = false
        }
    } else if (retainedRequest != null && !isExiting) {
        isExiting = true
    }

    val activeRequest = retainedRequest ?: return
    val activeKey = remember(activeRequest) { "${activeRequest.agent.id}:${activeRequest.fromPinnedTile}" }

    LaunchedEffect(isExiting, activeKey) {
        if (isExiting) {
            delay(if (reducedMotion) 40L else SAND_MENU_UNMOUNT_MS)
            retainedRequest = null
            isExiting = false
        }
    }

    var page by remember { mutableStateOf(SandMenuPage.ROOT) }
    LaunchedEffect(activeRequest.agent.id) {
        page = SandMenuPage.ROOT
    }

    val scaleAnim = remember(activeKey) { Animatable(0.88f) }
    val alphaAnim = remember(activeKey) { Animatable(0f) }

    LaunchedEffect(isExiting, activeKey, reducedMotion) {
        if (isExiting) {
            if (reducedMotion) {
                scaleAnim.snapTo(0.92f)
                alphaAnim.snapTo(0f)
            } else {
                launch { scaleAnim.animateTo(0.90f, tween(SAND_MENU_SHRINK_OUT_MS)) }
                launch { alphaAnim.animateTo(0f, tween(SAND_MENU_SHRINK_OUT_MS)) }
            }
        } else {
            if (reducedMotion) {
                scaleAnim.snapTo(1f)
                alphaAnim.snapTo(1f)
            } else {
                launch {
                    scaleAnim.animateTo(
                        targetValue = 1f,
                        animationSpec = spring(dampingRatio = 0.78f, stiffness = 440f)
                    )
                }
                launch { alphaAnim.animateTo(1f, tween(150)) }
            }
        }
    }

    BackHandler(enabled = !isExiting) {
        if (page != SandMenuPage.ROOT) {
            page = SandMenuPage.ROOT
        } else {
            onDismiss()
        }
    }

    var containerSize by remember { mutableStateOf(IntSize.Zero) }
    var containerOriginInWindow by remember { mutableStateOf(androidx.compose.ui.geometry.Offset.Zero) }
    val anchorLocal = remember(activeRequest, containerOriginInWindow) {
        activeRequest.anchorBoundsInWindow.translate(-containerOriginInWindow.x, -containerOriginInWindow.y)
    }
    val alignMenuEnd = containerSize.width > 0 &&
        anchorLocal.width < containerSize.width * 0.65f &&
        anchorLocal.center.x > containerSize.width / 2f

    val agent = activeRequest.agent
    val mainBot = remember(agent.id, agent.origin, agent.isMain, mainAgentId) { isMainBot(agent, mainAgentId) }
    val isPinned = isPinnedFor(agent)
    val isUnread = isUnreadFor(agent)
    val currentSectionId = remember(agent.id, sections) {
        sections.find { agent.id in it.agentIds }?.id
    }

    var previewBubbles by remember(agent.id) {
        mutableStateOf(initialPreviewBubbles(agent.id))
    }
    LaunchedEffect(agent.id) {
        val loaded = loadPreviewBubbles(agent.id)
        if (loaded.isNotEmpty() || previewBubbles.isEmpty()) {
            previewBubbles = loaded
        }
    }

    val scrimAlpha = (if (colors.isDark) 0.48f else 0.28f) * alphaAnim.value

    Box(
        modifier = Modifier
            .fillMaxSize()
            .background(Color.Black.copy(alpha = scrimAlpha))
            .onGloballyPositioned { coords ->
                containerSize = coords.size
                containerOriginInWindow = coords.boundsInWindow().topLeft
            }
            .then(
                if (!isExiting) {
                    Modifier.pointerInput(activeKey) {
                        detectTapGestures { onDismiss() }
                    }
                } else {
                    Modifier
                }
            ),
        contentAlignment = Alignment.Center
    ) {
        Column(
            modifier = Modifier
                .fillMaxSize()
                .statusBarsPadding()
                .navigationBarsPadding()
                .padding(horizontal = 16.dp, vertical = 14.dp),
            verticalArrangement = Arrangement.Center,
            horizontalAlignment = Alignment.CenterHorizontally
        ) {
            Column(
                modifier = Modifier
                    .widthIn(max = 340.dp)
                    .fillMaxWidth()
                    .graphicsLayer {
                        scaleX = scaleAnim.value
                        scaleY = scaleAnim.value
                        alpha = alphaAnim.value
                        transformOrigin = TransformOrigin(0.5f, 0.5f)
                    },
                horizontalAlignment = if (alignMenuEnd) Alignment.End else Alignment.Start
            ) {
                BotChatPeekPreviewCard(
                    agent = agent,
                    allAgents = allAgents,
                    gatewayUrl = gatewayUrl,
                    bubbles = previewBubbles,
                    enabled = !isExiting && onOpenChat != null,
                    onClick = {
                        haptics.menuSelect()
                        onOpenChat?.invoke(agent)
                    }
                )

                Spacer(Modifier.height(10.dp))

                Surface(
                    shape = RoundedCornerShape(20.dp),
                    color = colors.glassSurface,
                    border = BorderStroke(1.dp, colors.glassStroke),
                    shadowElevation = 0.dp,
                    tonalElevation = 0.dp,
                    modifier = Modifier
                        .then(
                            if (fitsContent) {
                                Modifier.width(IntrinsicSize.Max).widthIn(min = 208.dp, max = 276.dp)
                            } else {
                                Modifier.widthIn(min = 256.dp, max = 276.dp).fillMaxWidth(0.82f)
                            }
                        )
                        .heightIn(max = 340.dp)
                        .rokBotSoftShadow(shapeRadiusDp = 20.dp)
                        .pointerInput(activeKey) {
                            detectTapGestures { /* consume taps inside menu */ }
                        }
                ) {
                    AnimatedContent(
                        targetState = page,
                        transitionSpec = {
                            val forward = targetState != SandMenuPage.ROOT
                            (slideInHorizontally { if (forward) it / 3 else -it / 3 } + fadeIn(tween(150))) togetherWith
                                (slideOutHorizontally { if (forward) -it / 3 else it / 3 } + fadeOut(tween(120)))
                        },
                        label = "sand_menu_page"
                    ) { currentPage ->
                        Column(
                            modifier = Modifier
                                .fillMaxWidth()
                                .verticalScroll(rememberScrollState())
                                .padding(vertical = 4.dp)
                        ) {
                            when (currentPage) {
                                SandMenuPage.ROOT -> {
                                    SandMenuRow(
                                        label = if (isUnread) tr("标为已读", "Mark Read") else tr("标为未读", "Mark Unread"),
                                        icon = if (isUnread) Icons.Rounded.MarkChatRead else Icons.Rounded.MarkChatUnread,
                                        enabled = !isExiting,
                                        onClick = {
                                            haptics.menuSelect()
                                            onToggleUnread(agent)
                                        }
                                    )
                                    SandMenuDivider()
                                    if (activeRequest.fromPinnedTile) {
                                        SandMenuRow(
                                            label = tr("取消置顶", "Unpin"),
                                            icon = Icons.Rounded.PushPin,
                                            enabled = !isExiting,
                                            onClick = {
                                                haptics.menuSelect()
                                                onTogglePin(agent)
                                            }
                                        )
                                        if (!agent.isGroup) {
                                            SandMenuDivider()
                                            SandMenuRow(
                                                label = if (mainBot) tr("取消主 Bot", "Unset Main Bot") else tr("设为主 Bot", "Set as Main Bot"),
                                                icon = if (mainBot) Icons.Rounded.Star else Icons.Rounded.StarOutline,
                                                tint = if (mainBot) colors.semanticAmber else colors.textPrimary,
                                                enabled = !isExiting,
                                                onClick = {
                                                    haptics.menuSelect()
                                                    onToggleMainBot(agent)
                                                }
                                            )
                                        }
                                    } else {
                                        SandMenuRow(
                                            label = if (isPinned) tr("取消置顶", "Unpin") else tr("置顶", "Pin"),
                                            icon = Icons.Rounded.PushPin,
                                            enabled = !isExiting,
                                            onClick = {
                                                haptics.menuSelect()
                                                onTogglePin(agent)
                                            }
                                        )
                                        if (!agent.isGroup) {
                                            SandMenuDivider()
                                            SandMenuRow(
                                                label = if (mainBot) tr("取消主 Bot", "Unset Main Bot") else tr("设为主 Bot", "Set as Main Bot"),
                                                icon = if (mainBot) Icons.Rounded.Star else Icons.Rounded.StarOutline,
                                                tint = if (mainBot) colors.semanticAmber else colors.textPrimary,
                                                enabled = !isExiting,
                                                onClick = {
                                                    haptics.menuSelect()
                                                    onToggleMainBot(agent)
                                                }
                                            )
                                        }
                                        SandMenuDivider()
                                        SandMenuRow(
                                            label = tr("移入分组", "Move to"),
                                            icon = Icons.Rounded.LowPriority,
                                            hasSubmenu = true,
                                            enabled = !isExiting,
                                            onClick = {
                                                haptics.tick()
                                                page = SandMenuPage.MOVE_TO
                                            }
                                        )
                                    }
                                    SandMenuDivider()
                                    SandMenuRow(
                                        label = tr("重命名", "Rename"),
                                        icon = Icons.Rounded.Edit,
                                        enabled = !isExiting,
                                        onClick = {
                                            haptics.menuSelect()
                                            onRename(agent)
                                        }
                                    )
                                    SandMenuDivider()
                                    SandMenuRow(
                                        label = tr("隐藏", "Hide"),
                                        icon = Icons.Rounded.VisibilityOff,
                                        tint = destructiveRed,
                                        enabled = !isExiting,
                                        onClick = {
                                            haptics.menuSelect()
                                            onHide(agent)
                                        }
                                    )
                                    SandMenuDivider()
                                    SandMenuRow(
                                        label = tr("更多", "More"),
                                        icon = Icons.Rounded.MoreHoriz,
                                        hasSubmenu = true,
                                        enabled = !isExiting,
                                        onClick = {
                                            haptics.tick()
                                            page = SandMenuPage.MORE
                                        }
                                    )
                                }

                                SandMenuPage.MOVE_TO -> {
                                    SandMenuSubheader(
                                        title = tr("移入分组", "Move to"),
                                        onBack = {
                                            haptics.tick()
                                            page = SandMenuPage.ROOT
                                        }
                                    )
                                    SandMenuDivider(insetStart = 0.dp)
                                    SandMenuRow(
                                        label = tr("其他 Bot（不分组）", "All Bots (Ungrouped)"),
                                        icon = if (currentSectionId == null) Icons.Rounded.Check else Icons.Rounded.ViewAgenda,
                                        tint = if (currentSectionId == null) colors.blueAccent else colors.textPrimary,
                                        enabled = !isExiting,
                                        onClick = {
                                            haptics.menuSelect()
                                            onMoveToSection(agent, null, null)
                                        }
                                    )
                                    sections.forEach { sec ->
                                        SandMenuDivider()
                                        val selected = currentSectionId == sec.id
                                        SandMenuRow(
                                            label = sec.displayTitle.ifBlank { sec.id },
                                            icon = if (selected) Icons.Rounded.Check else Icons.Rounded.BookmarkBorder,
                                            tint = if (selected) colors.blueAccent else colors.textPrimary,
                                            enabled = !isExiting,
                                            onClick = {
                                                haptics.menuSelect()
                                                onMoveToSection(agent, sec.id, sec.displayTitle)
                                            }
                                        )
                                    }
                                    SandMenuDivider()
                                    SandMenuRow(
                                        label = tr("新建分组并移入…", "New section…"),
                                        icon = Icons.Rounded.Add,
                                        tint = colors.blueAccent,
                                        enabled = !isExiting,
                                        onClick = {
                                            haptics.menuSelect()
                                            onCreateNewSection(agent)
                                        }
                                    )
                                }

                                SandMenuPage.MORE -> {
                                    SandMenuSubheader(
                                        title = tr("更多", "More"),
                                        onBack = {
                                            haptics.tick()
                                            page = SandMenuPage.ROOT
                                        }
                                    )
                                    SandMenuDivider(insetStart = 0.dp)
                                    SandMenuRow(
                                        label = tr("复制 ID", "Copy ID"),
                                        icon = Icons.Rounded.ContentCopy,
                                        enabled = !isExiting,
                                        onClick = {
                                            haptics.menuSelect()
                                            onCopyId(agent)
                                        }
                                    )
                                    if (!mainBot) {
                                        SandMenuDivider()
                                        SandMenuRow(
                                            label = tr("删除", "Delete"),
                                            icon = Icons.Rounded.DeleteOutline,
                                            tint = destructiveRed,
                                            enabled = !isExiting,
                                            onClick = {
                                                haptics.menuSelect()
                                                onDelete(agent)
                                            }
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

@Composable
private fun BotChatPeekPreviewCard(
    agent: AgentSummary,
    allAgents: List<AgentSummary>,
    gatewayUrl: String?,
    bubbles: List<PeekPreviewBubble>,
    enabled: Boolean,
    onClick: () -> Unit
) {
    val colors = RokBotPalette
    val subtitle = when {
        agent.isRunning -> tr("正在处理…", "Working…")
        agent.isGroup -> tr("群聊 · ${agent.memberIds.size} 位成员", "Group · ${agent.memberIds.size} members")
        agent.title.isNotBlank() -> agent.title
        else -> "RokBot"
    }

    Surface(
        shape = RoundedCornerShape(22.dp),
        color = colors.bgPaper,
        border = BorderStroke(1.dp, colors.glassStroke),
        shadowElevation = 0.dp,
        tonalElevation = 0.dp,
        modifier = Modifier
            .fillMaxWidth()
            .rokBotSoftShadow(shapeRadiusDp = 22.dp, offsetY = 10.dp, blurRadius = 28.dp, alpha = 0.24f)
            .clickable(enabled = enabled, onClick = onClick)
    ) {
        Column(modifier = Modifier.fillMaxWidth()) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .background(colors.bgHeader)
                    .padding(horizontal = 14.dp, vertical = 10.dp),
                verticalAlignment = Alignment.CenterVertically
            ) {
                AgentAvatar(
                    agent = agent,
                    allAgents = allAgents,
                    gatewayUrl = gatewayUrl,
                    size = 32.dp
                )
                Spacer(Modifier.width(10.dp))
                Column(modifier = Modifier.weight(1f)) {
                    Text(
                        text = agent.name.ifBlank { "RokBot" },
                        color = colors.textPrimary,
                        fontSize = 15.sp,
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
                Icon(
                    imageVector = Icons.AutoMirrored.Rounded.KeyboardArrowRight,
                    contentDescription = tr("打开对话", "Open chat"),
                    tint = colors.textMuted,
                    modifier = Modifier.size(18.dp)
                )
            }

            HorizontalDivider(thickness = 0.6.dp, color = colors.border)

            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(min = 128.dp, max = 216.dp)
                    .background(colors.bgPaper)
                    .padding(12.dp),
                verticalArrangement = if (bubbles.isEmpty()) Arrangement.Center else Arrangement.spacedBy(8.dp)
            ) {
                if (bubbles.isEmpty()) {
                    val fallback = remember(agent.lastMessagePreview, agent.lastEntry) {
                        val raw = agent.lastMessagePreview ?: agent.lastEntry?.text.orEmpty()
                        TranscriptNormalizer.stripMarkdownForPreview(raw)
                    }
                    if (fallback.isBlank()) {
                        Box(
                            modifier = Modifier.fillMaxWidth(),
                            contentAlignment = Alignment.Center
                        ) {
                            Text(
                                text = tr("暂无最近消息", "No recent messages"),
                                color = colors.textMuted,
                                fontSize = 13.5.sp
                            )
                        }
                    } else {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.Start
                        ) {
                            Box(
                                modifier = Modifier
                                    .widthIn(max = 264.dp)
                                    .background(colors.assistantBubble, RoundedCornerShape(16.dp))
                                    .padding(horizontal = 12.dp, vertical = 9.dp)
                            ) {
                                Text(
                                    text = fallback,
                                    color = colors.textPrimary,
                                    fontSize = 14.sp,
                                    lineHeight = 19.sp,
                                    maxLines = 5,
                                    overflow = TextOverflow.Ellipsis
                                )
                            }
                        }
                    }
                } else {
                    bubbles.forEach { bubble ->
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = if (bubble.isUser) Arrangement.End else Arrangement.Start
                        ) {
                            Box(
                                modifier = Modifier
                                    .widthIn(max = 252.dp)
                                    .background(
                                        color = if (bubble.isUser) colors.userBubble else colors.assistantBubble,
                                        shape = RoundedCornerShape(14.dp)
                                    )
                                    .padding(horizontal = 11.dp, vertical = 7.dp)
                            ) {
                                Text(
                                    text = bubble.text,
                                    color = if (bubble.isUser) colors.userBubbleText else colors.assistantBubbleText,
                                    fontSize = 13.5.sp,
                                    lineHeight = 18.sp,
                                    maxLines = 3,
                                    overflow = TextOverflow.Ellipsis
                                )
                            }
                        }
                    }
                }
            }
        }
    }
}

/**
 * Fits-content anchored action popover (used by Home top-bar `+` menu).
 */
@Composable
internal fun AndroidSandMenuOverlay(
    anchorBoundsInWindow: Rect?,
    items: List<SandMenuActionItem>,
    fitsContent: Boolean = true,
    onDismiss: () -> Unit
) {
    val haptics = rememberRokBotHaptics()
    val colors = RokBotPalette

    SandMenuOverlayShell(
        request = anchorBoundsInWindow,
        requestKey = { "action_popover" },
        anchorOf = { it },
        fitsContent = fitsContent,
        onDismiss = onDismiss
    ) { _, isExiting ->
        Column(
            modifier = Modifier
                .then(if (fitsContent) Modifier.width(IntrinsicSize.Max) else Modifier.fillMaxWidth())
                .verticalScroll(rememberScrollState())
                .padding(vertical = 4.dp)
        ) {
            items.forEachIndexed { idx, item ->
                if (idx > 0) SandMenuDivider()
                SandMenuRow(
                    label = item.label,
                    icon = item.icon,
                    tint = item.tint ?: colors.textPrimary,
                    badgeText = item.badgeText,
                    fitsContent = fitsContent,
                    enabled = !isExiting,
                    onClick = {
                        haptics.menuSelect()
                        item.onClick()
                    }
                )
            }
        }
    }
}

@Composable
private fun SandMenuSubheader(
    title: String,
    onBack: () -> Unit
) {
    val colors = RokBotPalette
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = 48.dp)
            .clickable(onClick = onBack)
            .padding(horizontal = 16.dp, vertical = 10.dp),
        verticalAlignment = Alignment.CenterVertically
    ) {
        Icon(
            imageVector = Icons.AutoMirrored.Rounded.KeyboardArrowLeft,
            contentDescription = tr("返回", "Back"),
            tint = colors.textPrimary,
            modifier = Modifier.size(20.dp)
        )
        Spacer(Modifier.width(8.dp))
        Text(
            text = title,
            color = colors.textPrimary,
            fontSize = 15.sp,
            fontWeight = FontWeight.SemiBold,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis
        )
    }
}

@Composable
private fun SandMenuRow(
    label: String,
    icon: ImageVector,
    tint: Color = RokBotPalette.textPrimary,
    hasSubmenu: Boolean = false,
    badgeText: String? = null,
    fitsContent: Boolean = false,
    enabled: Boolean = true,
    onClick: () -> Unit
) {
    val colors = RokBotPalette
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = 48.dp)
            .clickable(enabled = enabled, onClick = onClick)
            .padding(horizontal = 22.dp, vertical = 10.dp),
        verticalAlignment = Alignment.CenterVertically
    ) {
        Icon(
            imageVector = icon,
            contentDescription = null,
            tint = tint,
            modifier = Modifier.size(20.dp)
        )
        Spacer(Modifier.width(12.dp))
        Text(
            text = label,
            color = tint,
            fontSize = 15.sp,
            fontWeight = FontWeight.Normal,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = if (fitsContent) Modifier.weight(1f, fill = false) else Modifier.weight(1f)
        )
        if (!badgeText.isNullOrBlank()) {
            Spacer(Modifier.width(10.dp))
            Text(
                text = badgeText,
                color = colors.blueAccent,
                fontSize = 13.sp,
                fontWeight = FontWeight.SemiBold,
                maxLines = 1
            )
        }
        if (hasSubmenu) {
            Spacer(Modifier.width(8.dp))
            Icon(
                imageVector = Icons.AutoMirrored.Rounded.KeyboardArrowRight,
                contentDescription = null,
                tint = colors.textMuted,
                modifier = Modifier.size(18.dp)
            )
        }
    }
}

@Composable
private fun SandMenuDivider(insetStart: androidx.compose.ui.unit.Dp = 54.dp) {
    HorizontalDivider(
        modifier = Modifier.padding(start = insetStart),
        thickness = 0.6.dp,
        color = RokBotPalette.borderSubtle
    )
}
