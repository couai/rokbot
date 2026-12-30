package dev.rokbot.app.ui.chat

import android.content.Context
import android.os.Build
import androidx.activity.compose.BackHandler
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.Spring
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.snap
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInVertically
import androidx.compose.animation.slideOutVertically
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.GridItemSpan
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.Reply
import androidx.compose.material.icons.automirrored.rounded.VolumeUp
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.BlendMode
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.CompositingStrategy
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.TransformOrigin
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.layout.boundsInWindow
import androidx.compose.ui.layout.layoutId
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.compose.ui.window.DialogWindowProvider
import dev.rokbot.app.data.model.AttachmentRef
import dev.rokbot.app.ui.components.LocalBackSwipeLock
import dev.rokbot.app.ui.components.LocalBotTint
import dev.rokbot.app.ui.components.RokBotHaptics
import dev.rokbot.app.ui.components.SheetSpring
import dev.rokbot.app.ui.components.TactileSpring
import dev.rokbot.app.ui.components.rokBotSoftShadow
import dev.rokbot.app.ui.theme.LocalReducedMotion
import dev.rokbot.app.ui.theme.RokBotPalette
import dev.rokbot.app.ui.theme.tr
import dev.rokbot.design.tokens.RokBotMotion
import dev.rokbot.design.tokens.RokBotRadius
import dev.rokbot.design.tokens.RokBotSize
import dev.rokbot.design.tokens.glassStroke
import dev.rokbot.design.tokens.glassSurface
import dev.rokbot.nativeapp.Storage
import kotlin.math.roundToInt
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/** The 6 quick reactions shown in the floating pill bar (matching ref-06 1:1). */
val QuickReactionEmojis = listOf("👍", "👎", "❤️", "😂", "🎉", "😮")

private data class EmojiEntry(val emoji: String, val keywords: String)

private val EmojiCatalog: List<EmojiEntry> = listOf(
    EmojiEntry("👍", "thumbs up ok good yes 好 赞 棒"),
    EmojiEntry("👎", "thumbs down bad no 踩 差"),
    EmojiEntry("❤️", "heart love like 爱 喜欢 红心"),
    EmojiEntry("😂", "joy laugh funny lol 笑 哈哈 笑哭"),
    EmojiEntry("🎉", "party tada celebrate 庆祝 恭喜 撒花"),
    EmojiEntry("😮", "wow surprised shocked 惊讶 哇"),
    EmojiEntry("🔥", "fire hot lit 火 厉害 牛"),
    EmojiEntry("😢", "cry sad tear 哭 难过"),
    EmojiEntry("🙏", "pray thanks please 谢谢 拜托 感谢"),
    EmojiEntry("👏", "clap bravo applause 鼓掌 棒"),
    EmojiEntry("🤔", "think hmm question 思考 想想"),
    EmojiEntry("😍", "heart eyes love 喜欢 花痴"),
    EmojiEntry("😎", "cool sunglasses 酷 帅"),
    EmojiEntry("🥳", "party celebrate birthday 派对 庆祝"),
    EmojiEntry("💯", "100 perfect hundred 满分 完美"),
    EmojiEntry("✅", "check done ok yes 完成 对勾 确认"),
    EmojiEntry("❌", "cross no cancel wrong 错 取消"),
    EmojiEntry("👀", "eyes look watch 看 关注 盯"),
    EmojiEntry("🚀", "rocket launch ship fast 火箭 起飞 发布"),
    EmojiEntry("💡", "idea bulb light 灵感 想法 主意"),
    EmojiEntry("⭐", "star favorite 星星 收藏"),
    EmojiEntry("🤝", "handshake deal agree 合作 成交 握手"),
    EmojiEntry("😅", "sweat smile awkward 尴尬 汗"),
    EmojiEntry("🙌", "hands celebrate yay 举手 欢呼"),
    EmojiEntry("💪", "muscle strong power 加油 力量"),
    EmojiEntry("🤯", "mind blown shocked 震撼 惊呆"),
    EmojiEntry("😴", "sleep tired zzz 困 睡觉"),
    EmojiEntry("🫡", "salute sir yes 敬礼 收到"),
    EmojiEntry("😭", "sob cry loud 大哭"),
    EmojiEntry("😡", "angry mad 生气 怒"),
    EmojiEntry("🤩", "star struck excited 崇拜 期待"),
    EmojiEntry("🤗", "hug warm 拥抱 抱抱"),
    EmojiEntry("🥹", "tears happy touched 感动"),
    EmojiEntry("😏", "smirk sly 坏笑"),
    EmojiEntry("🙄", "eyeroll meh 白眼 无语"),
    EmojiEntry("😬", "grimace awkward 呲牙"),
    EmojiEntry("🤷", "shrug dunno 无奈 摊手"),
    EmojiEntry("🤦", "facepalm 捂脸"),
    EmojiEntry("👌", "ok fine 可以 没问题"),
    EmojiEntry("✌️", "peace victory 耶 胜利"),
    EmojiEntry("🤞", "fingers crossed luck 祈祷 好运"),
    EmojiEntry("🫰", "finger heart 比心"),
    EmojiEntry("🧠", "brain smart ai 大脑 聪明"),
    EmojiEntry("⚡", "bolt zap fast lightning 闪电 快"),
    EmojiEntry("✨", "sparkles magic ai 闪亮 魔法"),
    EmojiEntry("🎯", "target bullseye goal 目标 精准"),
    EmojiEntry("📌", "pin pushpin 置顶 固定"),
    EmojiEntry("📝", "memo note write 笔记 记录"),
    EmojiEntry("🐛", "bug insect debug 虫子 修复"),
    EmojiEntry("🔧", "wrench tool fix 工具 修复"),
    EmojiEntry("☕", "coffee break 咖啡 休息"),
    EmojiEntry("🍵", "tea drink 茶"),
    EmojiEntry("🍕", "pizza food 披萨"),
    EmojiEntry("🎂", "cake birthday 蛋糕"),
    EmojiEntry("🌟", "glowing star 闪星"),
    EmojiEntry("🌈", "rainbow 彩虹"),
    EmojiEntry("☀️", "sun sunny 太阳 晴天"),
    EmojiEntry("🌙", "moon night 月亮 晚安"),
    EmojiEntry("🎵", "music note 音乐"),
    EmojiEntry("🏆", "trophy win award 奖杯 冠军"),
    EmojiEntry("💎", "gem diamond 钻石 精品"),
    EmojiEntry("🛡️", "shield protect security 保护 安全"),
    EmojiEntry("🫶", "heart hands 比心 爱")
)

/** Persistent MRU store for `rokbot.emojiRecents`. */
object EmojiRecentsStore {
    private const val PREF_KEY = "rokbot_emoji_recents"
    private const val MAX_RECENTS = 14

    fun load(context: Context): List<String> {
        val raw = runCatching { Storage.getStringPref(context, PREF_KEY, "") }.getOrDefault("")
        if (raw.isBlank()) return emptyList()
        return raw.split("|").map { it.trim() }.filter { it.isNotEmpty() }.distinct().take(MAX_RECENTS)
    }

    fun record(context: Context, emoji: String): List<String> {
        val clean = emoji.trim()
        if (clean.isEmpty()) return load(context)
        val updated = (listOf(clean) + load(context).filterNot { it == clean }).take(MAX_RECENTS)
        runCatching { Storage.setStringPref(context, PREF_KEY, updated.joinToString("|")) }
        return updated
    }
}

/** Shared pointer bridge enabling continuous hold -> slide -> release selection on lifted messages. */
@Stable
class LiftGestureBridge {
    var isTracking by mutableStateOf(false)
    var startWindowPos by mutableStateOf<Offset?>(null)
    var pointerWindowPos by mutableStateOf<Offset?>(null)
    var releaseSeq by mutableIntStateOf(0)

    fun startTracking(windowPos: Offset) {
        startWindowPos = windowPos
        pointerWindowPos = windowPos
        isTracking = true
    }

    fun updatePosition(windowPos: Offset) {
        pointerWindowPos = windowPos
    }

    fun finishTracking(windowPos: Offset?) {
        pointerWindowPos = windowPos
        isTracking = false
        releaseSeq += 1
    }

    fun reset() {
        isTracking = false
        startWindowPos = null
        pointerWindowPos = null
    }
}

/** Requires >= 40.dp continuous pointer travel before Hold-Slide-Release arms/commits. */
internal fun hasPassedLiftSlideThreshold(
    startPos: Offset?,
    currentPos: Offset?,
    thresholdPx: Float
): Boolean {
    if (startPos == null || currentPos == null) return false
    val dx = currentPos.x - startPos.x
    val dy = currentPos.y - startPos.y
    return (dx * dx + dy * dy) >= (thresholdPx * thresholdPx)
}

/** Builds the expanded `focusArea` hit rectangle (`x - 3.dp, y - 20.dp, width + 6.dp, height = 136.dp`). */
internal fun expandReactionFocusArea(
    cellBounds: Rect,
    padXPx: Float,
    padTopPx: Float,
    focusHeightPx: Float
): Rect {
    val top = cellBounds.top - padTopPx
    return Rect(
        left = cellBounds.left - padXPx,
        top = top,
        right = cellBounds.right + padXPx,
        bottom = top + focusHeightPx
    )
}

/** A message lifted by long-press: the item plus its bubble bounds in *screen* coordinates (px). */
data class LongPressTarget(
    val itemKey: String,
    val entryId: String,
    val isUser: Boolean,
    val screenBounds: Rect,
    val reactable: Boolean,
    val bubbleShape: RoundedCornerShape = RoundedCornerShape(20.dp),
    val isSameRunAsPrev: Boolean = false,
    val isSameRunAsNext: Boolean = false,
    val applyOuterShadow: Boolean = true,
    val mediaAttachment: AttachmentRef? = null,
    val mediaTargetKey: String? = null,
    val isMediaOnlyEntry: Boolean = false,
    val captionText: String? = null,
    val captionTargetKey: String? = null,
    val captionSourceEntryId: String? = null
)

data class OverlayAction(
    val id: String,
    val labelZh: String,
    val labelEn: String,
    val icon: ImageVector,
    val destructive: Boolean = false,
    val group: Int = 0
)

/**
 * Full-screen, edge-to-edge long-press overlay (`MessageLiftMenu`, matching `ref-06-chat-longpress.png`):
 *  - Milky translucent blurred glass scrim (RenderEffect blur on API 31+ w/ graceful fallback)
 *  - 300ms / 0.85 spring lift (250ms / 1.0 close; reduced-motion aware)
 *  - 6-emoji reaction pill bar + `+` searchable picker with persisted `emojiRecents`
 *  - Grouped floating glass action card with hairline dividers between logical groups
 */
@Composable
fun MessageLongPressOverlay(
    target: LongPressTarget,
    reactedEmojis: Set<String>,
    actions: List<OverlayAction>,
    onDismiss: () -> Unit,
    onReact: (String) -> Unit,
    onAction: (String) -> Unit,
    liftBridge: LiftGestureBridge? = null,
    inlineMode: Boolean = false,
    preview: @Composable () -> Unit
) {
    val colors = RokBotPalette
    val context = LocalContext.current
    val view = LocalView.current
    val density = LocalDensity.current
    val reducedMotion = LocalReducedMotion.current
    val scope = rememberCoroutineScope()
    val backSwipeLock = LocalBackSwipeLock.current
    DisposableEffect(backSwipeLock) {
        if (backSwipeLock != null) backSwipeLock.overlayLockCount += 1
        onDispose {
            if (backSwipeLock != null) backSwipeLock.overlayLockCount = (backSwipeLock.overlayLockCount - 1).coerceAtLeast(0)
        }
    }

    var entered by remember { mutableStateOf(false) }
    var exiting by remember { mutableStateOf(false) }
    var showPicker by remember { mutableStateOf(false) }
    var recents by remember { mutableStateOf(EmojiRecentsStore.load(context)) }
    val emojiBounds = remember { mutableStateMapOf<String, Rect>() }
    val actionBounds = remember { mutableStateMapOf<String, Rect>() }
    var hoveredEmoji by remember { mutableStateOf<String?>(null) }
    var hoveredActionId by remember { mutableStateOf<String?>(null) }
    LaunchedEffect(Unit) { entered = true }

    // MessageLiftMenu scrim (#00000026 light / #00000080 dark) + spring enter (0.85, 380) / critically damped close (1.0, 460)
    val scrimColor = Color.Black
    val scrimTarget = if (colors.isDark) 0x80 / 255f else 0x26 / 255f
    val enterSpring = remember { spring<Float>(dampingRatio = 0.85f, stiffness = 380f) }
    val exitSpring = remember { spring<Float>(dampingRatio = 1.0f, stiffness = 460f) }
    val scrimAlpha by animateFloatAsState(
        targetValue = if (entered && !exiting) scrimTarget else 0f,
        animationSpec = if (reducedMotion) snap() else if (exiting) exitSpring else enterSpring,
        label = "overlay_scrim"
    )
    val liftScale by animateFloatAsState(
        targetValue = when {
            !entered -> if (reducedMotion) 1f else 0.96f
            exiting -> if (reducedMotion) 1f else 0.98f
            else -> 1.03f
        },
        animationSpec = if (reducedMotion) snap() else if (exiting) exitSpring else enterSpring,
        label = "overlay_lift"
    )
    val chromeAlpha by animateFloatAsState(
        targetValue = if (entered && !exiting) 1f else 0f,
        animationSpec = if (reducedMotion) snap() else if (exiting) exitSpring else enterSpring,
        label = "overlay_chrome"
    )
    val cardScale by animateFloatAsState(
        targetValue = if (entered && !exiting) 1f else 0.92f,
        animationSpec = if (reducedMotion) snap() else if (exiting) exitSpring else enterSpring,
        label = "overlay_card"
    )
    val bubbleTopProgress by animateFloatAsState(
        targetValue = if (entered && !exiting) 1f else 0f,
        animationSpec = if (reducedMotion) snap() else if (exiting) exitSpring else enterSpring,
        label = "overlay_bubble_top"
    )

    fun close(immediate: Boolean = false, after: () -> Unit = {}) {
        if (exiting) return
        exiting = true
        after()
        if (immediate || reducedMotion) {
            onDismiss()
        } else {
            scope.launch {
                delay(180L)
                onDismiss()
            }
        }
    }

    fun pickReaction(emoji: String) {
        RokBotHaptics.emojiPop(view)
        recents = EmojiRecentsStore.record(context, emoji)
        showPicker = false
        close(immediate = true) { onReact(emoji) }
    }

    // Track continuous hold-slide-release pointer position (armed only after >= 40.dp travel)
    val slideCommitThresholdPx = with(density) { 40.dp.toPx() }
    val focusPadXPx = with(density) { 3.dp.toPx() }
    val focusPadTopPx = with(density) { 20.dp.toPx() }
    val focusHeightPx = with(density) { 136.dp.toPx() }
    var slideArmed by remember(target.itemKey) { mutableStateOf(false) }

    LaunchedEffect(liftBridge?.pointerWindowPos, liftBridge?.isTracking) {
        val pos = liftBridge?.pointerWindowPos
        if (liftBridge == null || !liftBridge.isTracking || pos == null || exiting) {
            return@LaunchedEffect
        }
        if (!slideArmed) {
            slideArmed = hasPassedLiftSlideThreshold(liftBridge.startWindowPos, pos, slideCommitThresholdPx)
            if (!slideArmed) return@LaunchedEffect
        }
        val nextEmoji = if (target.reactable) {
            emojiBounds.entries
                .filter { (_, r) -> expandReactionFocusArea(r, focusPadXPx, focusPadTopPx, focusHeightPx).contains(pos) }
                .minByOrNull { (_, r) -> kotlin.math.abs(pos.x - r.center.x) }
                ?.key
        } else null
        val nextAction = if (nextEmoji == null) {
            actionBounds.entries.firstOrNull { (_, r) -> r.contains(pos) }?.key
        } else null
        if (nextEmoji != hoveredEmoji || nextAction != hoveredActionId) {
            hoveredEmoji = nextEmoji
            hoveredActionId = nextAction
            if (nextEmoji != null || nextAction != null) {
                RokBotHaptics.selection(view)
            }
        }
    }

    val initialReleaseSeq = remember { liftBridge?.releaseSeq ?: 0 }
    LaunchedEffect(liftBridge?.releaseSeq) {
        val seq = liftBridge?.releaseSeq ?: 0
        if (seq > initialReleaseSeq && !exiting) {
            val em = if (slideArmed) hoveredEmoji else null
            val act = if (slideArmed) hoveredActionId else null
            hoveredEmoji = null
            hoveredActionId = null
            slideArmed = false
            liftBridge?.reset()
            when {
                em == "__more__" -> {
                    RokBotHaptics.selection(view)
                    showPicker = true
                }
                em != null -> pickReaction(em)
                act != null -> {
                    RokBotHaptics.menuSelect(view)
                    close(immediate = true) { onAction(act) }
                }
            }
        }
    }

    @Composable
    fun OverlaySurfaceContent(originView: android.view.View) {
        var hostOrigin by remember {
            val loc = IntArray(2)
            originView.getLocationOnScreen(loc)
            mutableStateOf(Offset(loc[0].toFloat(), loc[1].toFloat()))
        }
        val localBounds = remember(target, hostOrigin) {
            target.screenBounds.translate(-hostOrigin.x, -hostOrigin.y)
        }

        val safeInsets = WindowInsets.safeDrawing
        val safeTopPx = safeInsets.getTop(density) + with(density) { 8.dp.roundToPx() }
        val safeBottomPx = safeInsets.getBottom(density) + with(density) { 12.dp.roundToPx() }
        val gapPx = with(density) { 10.dp.roundToPx() }
        val marginPx = with(density) { 12.dp.roundToPx() }

        val veilProgress = (scrimAlpha / scrimTarget.coerceAtLeast(0.01f)).coerceIn(0f, 1f)
        val paperVeilAlpha = if (SupportsBackdropBlur) {
            if (colors.isDark) 0.24f else 0.18f
        } else {
            0.86f
        }
        Box(
            modifier = Modifier
                .fillMaxSize()
                .background(colors.bgPaper.copy(alpha = paperVeilAlpha * veilProgress))
                .background(scrimColor.copy(alpha = scrimAlpha))
                .clickable(
                    interactionSource = remember { MutableInteractionSource() },
                    indication = null
                ) { if (showPicker) showPicker = false else close() }
                .onGloballyPositioned {
                    val loc = IntArray(2)
                    originView.getLocationOnScreen(loc)
                    val next = Offset(loc[0].toFloat(), loc[1].toFloat())
                    if (next != hostOrigin) hostOrigin = next
                }
        ) {
            Layout(
                modifier = Modifier.fillMaxSize(),
                content = {
                    Box(Modifier.layoutId("emoji").graphicsLayer { alpha = chromeAlpha }) {
                        if (target.reactable) {
                            EmojiReactionPillBar(
                                reacted = reactedEmojis,
                                visible = entered && !exiting,
                                reducedMotion = reducedMotion,
                                hoveredEmoji = hoveredEmoji,
                                onEmojiBounds = { em, rect -> emojiBounds[em] = rect },
                                onPick = ::pickReaction,
                                onExpand = {
                                    RokBotHaptics.menuSelect(view)
                                    showPicker = true
                                }
                            )
                        }
                    }
                    val bubbleScrollState = rememberScrollState()
                    val botTint = LocalBotTint.current
                    val bubbleFillColor = when {
                        target.isUser && botTint.enabled -> botTint.strong
                        target.isUser -> colors.userBubble
                        else -> colors.assistantBubble
                    }
                    Box(
                        Modifier
                            .layoutId("bubble")
                            .heightIn(max = 360.dp)
                            .graphicsLayer {
                                scaleX = liftScale
                                scaleY = liftScale
                                transformOrigin = TransformOrigin(if (target.isUser) 1f else 0f, 0.5f)
                            }
                            .then(
                                if (target.applyOuterShadow) {
                                    Modifier.shadow(
                                        elevation = (12.dp * veilProgress).coerceAtLeast(0.dp),
                                        shape = target.bubbleShape,
                                        clip = false,
                                        ambientColor = Color.Black.copy(alpha = if (colors.isDark) 0.42f else 0.14f),
                                        spotColor = Color.Black.copy(alpha = if (colors.isDark) 0.52f else 0.18f)
                                    )
                                } else {
                                    Modifier
                                }
                            )
                    ) {
                        Box(
                            Modifier
                                .fillMaxWidth()
                                .clip(target.bubbleShape)
                                .then(
                                    if (bubbleScrollState.maxValue > 0) {
                                        Modifier
                                            .graphicsLayer {
                                                compositingStrategy = CompositingStrategy.Offscreen
                                            }
                                            .drawWithContent {
                                                drawContent()
                                                val remainingPx = (bubbleScrollState.maxValue - bubbleScrollState.value).toFloat()
                                                if (remainingPx > 0f) {
                                                    // Softly fade out the fade itself as scroll reaches the bottom
                                                    val edgeFactor = (remainingPx / 16.dp.toPx()).coerceIn(0f, 1f)
                                                    val fadePx = 36.dp.toPx().coerceAtMost(size.height * 0.35f)
                                                    val startY = (size.height - fadePx).coerceAtLeast(0f)
                                                    drawRect(
                                                        brush = Brush.verticalGradient(
                                                            0.0f to Color.Transparent,
                                                            0.38f to bubbleFillColor.copy(alpha = 0.35f * edgeFactor),
                                                            0.72f to bubbleFillColor.copy(alpha = 0.78f * edgeFactor),
                                                            1.0f to bubbleFillColor.copy(alpha = edgeFactor),
                                                            startY = startY,
                                                            endY = size.height
                                                        ),
                                                        topLeft = Offset(0f, startY),
                                                        size = Size(size.width, fadePx),
                                                        blendMode = BlendMode.SrcAtop
                                                    )
                                                }
                                            }
                                    } else {
                                        Modifier
                                    }
                                )
                                .pointerInput(target.itemKey, actions) {
                                    val touchSlopSq = viewConfiguration.touchSlop * viewConfiguration.touchSlop
                                    awaitEachGesture {
                                        val down = awaitFirstDown(requireUnconsumed = false)
                                        var movedTooFar = false
                                        var triggered = false
                                        val timerJob = if (actions.any { it.id == OverlayActions.SelectText.id }) {
                                            scope.launch {
                                                delay(320L)
                                                if (!movedTooFar && !exiting) {
                                                    triggered = true
                                                    RokBotHaptics.confirm(view)
                                                    close(immediate = true) { onAction("select_text") }
                                                }
                                            }
                                        } else null
                                        try {
                                            while (true) {
                                                val event = awaitPointerEvent()
                                                val ch = event.changes.firstOrNull { it.id == down.id } ?: break
                                                if (!ch.pressed) break
                                                val delta = ch.position - down.position
                                                if (delta.x * delta.x + delta.y * delta.y > touchSlopSq) {
                                                    movedTooFar = true
                                                    timerJob?.cancel()
                                                }
                                                if (triggered) break
                                            }
                                        } finally {
                                            timerJob?.cancel()
                                        }
                                    }
                                }
                                .clickable(
                                    interactionSource = remember { MutableInteractionSource() },
                                    indication = null
                                ) { /* swallow taps on lifted preview */ }
                        ) {
                            Box(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .verticalScroll(bubbleScrollState)
                            ) {
                                preview()
                            }
                        }
                    }
                    Box(
                        Modifier
                            .layoutId("card")
                            .graphicsLayer {
                                alpha = chromeAlpha
                                scaleX = cardScale
                                scaleY = cardScale
                                transformOrigin = TransformOrigin(if (target.isUser) 1f else 0f, 0f)
                            }
                    ) {
                        if (actions.isNotEmpty()) {
                            FrostedActionCard(
                                actions = actions,
                                hoveredActionId = hoveredActionId,
                                onActionBounds = { id, rect -> actionBounds[id] = rect },
                                onAction = { id ->
                                    RokBotHaptics.menuSelect(view)
                                    close(immediate = true) { onAction(id) }
                                }
                            )
                        }
                    }
                }
            ) { measurables, constraints ->
                val width = constraints.maxWidth
                val height = constraints.maxHeight
                val maxCardHeight = (height - safeTopPx - safeBottomPx - with(density) { 180.dp.roundToPx() })
                    .coerceAtLeast(with(density) { 180.dp.roundToPx() })
                val loose = Constraints(maxWidth = (width - marginPx * 2).coerceAtLeast(0), maxHeight = height)
                val cardConstraints = Constraints(
                    maxWidth = (width - marginPx * 2).coerceAtLeast(0),
                    maxHeight = maxCardHeight
                )
                val emojiP = measurables.first { it.layoutId == "emoji" }.measure(loose)
                val cardP = measurables.first { it.layoutId == "card" }.measure(cardConstraints)

                val bubbleW = localBounds.width.toInt().coerceIn(1, width)
                val maxBubbleClampPx = with(density) { 360.dp.roundToPx() }
                val availableForBubble = (height - safeTopPx - safeBottomPx - emojiP.height - cardP.height - gapPx * 2)
                    .coerceAtLeast(with(density) { 68.dp.roundToPx() })
                val bubbleP = measurables.first { it.layoutId == "bubble" }.measure(
                    Constraints(
                        minWidth = bubbleW,
                        maxWidth = bubbleW,
                        minHeight = 0,
                        maxHeight = minOf(localBounds.height.toInt().coerceAtLeast(1), availableForBubble, maxBubbleClampPx)
                    )
                )

                val emojiBlock = if (emojiP.height > 0) emojiP.height + gapPx else 0
                val cardBlock = if (cardP.height > 0) cardP.height + gapPx else 0
                val minTop = safeTopPx + emojiBlock
                val maxTop = (height - safeBottomPx - cardBlock - bubbleP.height).coerceAtLeast(minTop)
                val fittedTop = localBounds.top.coerceIn(minTop.toFloat(), maxTop.toFloat())
                val bubbleTop = (localBounds.top + (fittedTop - localBounds.top) * bubbleTopProgress).roundToInt()
                val bubbleLeft = localBounds.left.toInt().coerceIn(0, (width - bubbleW).coerceAtLeast(0))

                fun sideX(childW: Int): Int {
                    val raw = if (target.isUser) bubbleLeft + bubbleW - childW else bubbleLeft
                    return raw.coerceIn(marginPx, (width - marginPx - childW).coerceAtLeast(marginPx))
                }

                layout(width, height) {
                    bubbleP.place(bubbleLeft, bubbleTop)
                    emojiP.place(sideX(emojiP.width), bubbleTop - emojiBlock)
                    cardP.place(sideX(cardP.width), bubbleTop + bubbleP.height + gapPx)
                }
            }

            // Searchable expanded emoji picker sheet with Recents
            AnimatedVisibility(
                visible = showPicker && !exiting,
                enter = slideInVertically(spring(dampingRatio = 0.85f, stiffness = Spring.StiffnessMediumLow)) { it } + fadeIn(),
                exit = slideOutVertically(tween(160)) { it } + fadeOut(tween(120)),
                modifier = Modifier.align(Alignment.BottomCenter)
            ) {
                EmojiGridPickerSheet(
                    reacted = reactedEmojis,
                    recents = recents,
                    onPick = ::pickReaction,
                    onClose = { showPicker = false }
                )
            }
        }
    }

    if (inlineMode) {
        BackHandler(enabled = !exiting) {
            if (showPicker) showPicker = false else close()
        }
        OverlaySurfaceContent(originView = view)
    } else {
        Dialog(
            onDismissRequest = { close() },
            properties = DialogProperties(
                usePlatformDefaultWidth = false,
                decorFitsSystemWindows = false,
                dismissOnBackPress = true,
                dismissOnClickOutside = false
            )
        ) {
            val dialogView = LocalView.current
            SideEffect {
                (dialogView.parent as? DialogWindowProvider)?.window?.let { w ->
                    w.setDimAmount(0f)
                    w.setLayout(android.view.ViewGroup.LayoutParams.MATCH_PARENT, android.view.ViewGroup.LayoutParams.MATCH_PARENT)
                }
            }
            OverlaySurfaceContent(originView = dialogView)
        }
    }
}

@Composable
private fun EmojiReactionPillBar(
    reacted: Set<String>,
    visible: Boolean,
    reducedMotion: Boolean,
    hoveredEmoji: String? = null,
    onEmojiBounds: (String, Rect) -> Unit = { _, _ -> },
    onPick: (String) -> Unit,
    onExpand: () -> Unit
) {
    val colors = RokBotPalette
    val botTint = LocalBotTint.current
    val activeBg = if (botTint.enabled) botTint.pale else colors.blueAccent.copy(alpha = 0.16f)

    Surface(
        shape = CircleShape,
        color = colors.glassSurface,
        border = BorderStroke(1.dp, colors.glassStroke),
        shadowElevation = 0.dp,
        tonalElevation = 0.dp,
        modifier = Modifier.rokBotSoftShadow(shapeRadiusDp = 25.dp)
    ) {
        Row(
            modifier = Modifier.padding(horizontal = 10.dp, vertical = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(3.dp)
        ) {
            QuickReactionEmojis.forEachIndexed { index, emoji ->
                StaggeredPop(index = index, visible = visible, reducedMotion = reducedMotion) {
                    val active = emoji in reacted
                    val isHovered = hoveredEmoji == emoji
                    val hoverScale by animateFloatAsState(
                        targetValue = if (isHovered) 1.5f else 1f,
                        animationSpec = RokBotMotion.TactileSpring,
                        label = "emoji_hover_scale"
                    )
                    val hoverAlpha = if (hoveredEmoji != null && !isHovered) 0.7f else 1f
                    Box(
                        modifier = Modifier
                            .size(38.dp)
                            .onGloballyPositioned { coords -> onEmojiBounds(emoji, coords.boundsInWindow()) }
                            .graphicsLayer {
                                scaleX = hoverScale
                                scaleY = hoverScale
                                alpha = hoverAlpha
                            }
                            .clip(CircleShape)
                            .background(if (active || isHovered) activeBg else Color.Transparent)
                            .clickable { onPick(emoji) },
                        contentAlignment = Alignment.Center
                    ) {
                        Text(emoji, fontSize = 23.sp)
                    }
                }
            }
            StaggeredPop(index = QuickReactionEmojis.size, visible = visible, reducedMotion = reducedMotion) {
                val isMoreHovered = hoveredEmoji == "__more__"
                val moreScale by animateFloatAsState(
                    targetValue = if (isMoreHovered) 1.32f else 1f,
                    animationSpec = RokBotMotion.TactileSpring,
                    label = "emoji_more_hover"
                )
                Box(
                    modifier = Modifier
                        .padding(start = 2.dp)
                        .size(34.dp)
                        .onGloballyPositioned { coords -> onEmojiBounds("__more__", coords.boundsInWindow()) }
                        .graphicsLayer {
                            scaleX = moreScale
                            scaleY = moreScale
                        }
                        .clip(CircleShape)
                        .background(if (isMoreHovered) activeBg else colors.bgSurface2)
                        .clickable(onClick = onExpand),
                    contentAlignment = Alignment.Center
                ) {
                    Icon(
                        Icons.Rounded.AddReaction,
                        contentDescription = tr("更多表情", "More reactions"),
                        tint = colors.textSecondary,
                        modifier = Modifier.size(19.dp)
                    )
                }
            }
        }
    }
}

/** Staggered spring pop-in (20ms stagger). */
@Composable
private fun StaggeredPop(index: Int, visible: Boolean, reducedMotion: Boolean, content: @Composable () -> Unit) {
    val scale = remember { Animatable(if (reducedMotion) 1f else 0.35f) }
    val alpha = remember { Animatable(if (reducedMotion) 1f else 0f) }
    LaunchedEffect(visible, reducedMotion) {
        if (reducedMotion) {
            scale.snapTo(if (visible) 1f else 0f)
            alpha.snapTo(if (visible) 1f else 0f)
        } else if (visible) {
            delay(20L * index)
            launch { alpha.animateTo(1f, tween(120)) }
            scale.animateTo(1f, spring(dampingRatio = 0.66f, stiffness = 460f))
        } else {
            launch { alpha.animateTo(0f, tween(100)) }
            scale.animateTo(0.6f, tween(100))
        }
    }
    Box(
        Modifier.graphicsLayer {
            scaleX = scale.value
            scaleY = scale.value
            this.alpha = alpha.value
        }
    ) { content() }
}

/**
 * Grouped floating glass action card matching `ref-06-chat-longpress.png` (leading icon on left,
 * label on right, hairline dividers separating logical action groups).
 */
@Composable
private fun FrostedActionCard(
    actions: List<OverlayAction>,
    hoveredActionId: String? = null,
    onActionBounds: (String, Rect) -> Unit = { _, _ -> },
    onAction: (String) -> Unit
) {
    val colors = RokBotPalette
    val grouped = remember(actions) {
        actions.groupBy { it.group }
            .toSortedMap()
            .values
            .filter { it.isNotEmpty() }
    }
    Surface(
        shape = RoundedCornerShape(32.dp),
        color = colors.glassSurface,
        border = BorderStroke(1.dp, colors.glassStroke),
        shadowElevation = 0.dp,
        tonalElevation = 0.dp,
        modifier = Modifier
            .width(238.dp)
            .rokBotSoftShadow(shapeRadiusDp = 32.dp)
    ) {
        Column(
            modifier = Modifier
                .verticalScroll(rememberScrollState())
                .padding(vertical = 6.dp)
        ) {
            grouped.forEachIndexed { idx, groupItems ->
                if (idx > 0) {
                    HorizontalDivider(
                        modifier = Modifier.padding(vertical = 4.dp, horizontal = 16.dp),
                        thickness = 0.5.dp,
                        color = colors.border
                    )
                }
                groupItems.forEach { a ->
                    ActionRow(
                        action = a,
                        isHovered = hoveredActionId == a.id,
                        onBounds = { rect -> onActionBounds(a.id, rect) },
                        onAction = onAction
                    )
                }
            }
        }
    }
}

@Composable
private fun ActionRow(
    action: OverlayAction,
    isHovered: Boolean = false,
    onBounds: (Rect) -> Unit = {},
    onAction: (String) -> Unit
) {
    val colors = RokBotPalette
    val tint = if (action.destructive) colors.danger else colors.textPrimary
    val hoverBg = when {
        !isHovered -> Color.Transparent
        action.destructive -> colors.danger.copy(alpha = if (colors.isDark) 0.22f else 0.12f)
        else -> colors.blueAccent.copy(alpha = if (colors.isDark) 0.20f else 0.11f)
    }
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .onGloballyPositioned { coords -> onBounds(coords.boundsInWindow()) }
            .background(hoverBg)
            .clickable { onAction(action.id) }
            .padding(horizontal = 16.dp, vertical = 11.dp),
        verticalAlignment = Alignment.CenterVertically
    ) {
        Box(
            modifier = Modifier.size(24.dp),
            contentAlignment = Alignment.Center
        ) {
            Icon(action.icon, contentDescription = null, tint = tint, modifier = Modifier.size(20.dp))
        }
        Spacer(Modifier.width(12.dp))
        Text(
            text = tr(action.labelZh, action.labelEn),
            color = tint,
            fontSize = 15.sp,
            fontWeight = FontWeight.Medium,
            modifier = Modifier.weight(1f)
        )
    }
}

@Composable
private fun EmojiGridPickerSheet(
    reacted: Set<String>,
    recents: List<String>,
    onPick: (String) -> Unit,
    onClose: () -> Unit
) {
    val colors = RokBotPalette
    val botTint = LocalBotTint.current
    val activeBg = if (botTint.enabled) botTint.pale else colors.blueAccent.copy(alpha = 0.16f)
    var searchQuery by remember { mutableStateOf("") }

    val filteredCatalog = remember(searchQuery) {
        val q = searchQuery.trim()
        if (q.isEmpty()) EmojiCatalog
        else EmojiCatalog.filter { it.emoji.contains(q) || it.keywords.contains(q, ignoreCase = true) }
    }
    // If user typed/pasted a raw emoji directly into search box that isn't in catalog, let them tap it!
    val customTypedEmoji = remember(searchQuery) {
        val t = searchQuery.trim()
        if (t.isNotEmpty() && t.length <= 8 && t.any { Character.getType(it) == Character.SURROGATE.toInt() || it.code > 0x2000 }) {
            t
        } else null
    }

    Surface(
        shape = RoundedCornerShape(topStart = 26.dp, topEnd = 26.dp),
        color = colors.bgHeader,
        shadowElevation = 20.dp,
        modifier = Modifier
            .fillMaxWidth()
            .clickable(
                interactionSource = remember { MutableInteractionSource() },
                indication = null
            ) { /* consume */ }
    ) {
        Column(
            modifier = Modifier
                .navigationBarsPadding()
                .imePadding()
                .padding(horizontal = 16.dp, vertical = 10.dp)
        ) {
            Box(
                modifier = Modifier
                    .align(Alignment.CenterHorizontally)
                    .size(width = 36.dp, height = 4.dp)
                    .clip(CircleShape)
                    .background(colors.border)
            )
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(top = 10.dp, bottom = 8.dp),
                verticalAlignment = Alignment.CenterVertically
            ) {
                Text(
                    tr("选择表情回应", "Pick a reaction"),
                    color = colors.textPrimary,
                    fontSize = 16.sp,
                    fontWeight = FontWeight.SemiBold,
                    modifier = Modifier.weight(1f)
                )
                Box(
                    modifier = Modifier
                        .size(30.dp)
                        .clip(CircleShape)
                        .background(colors.bgSurface2)
                        .clickable(onClick = onClose),
                    contentAlignment = Alignment.Center
                ) {
                    Icon(Icons.Rounded.Close, contentDescription = tr("关闭", "Close"), tint = colors.textSecondary, modifier = Modifier.size(16.dp))
                }
            }

            // Search / custom emoji input pill
            Surface(
                shape = RoundedCornerShape(RokBotRadius.pill),
                color = colors.bgCard,
                border = BorderStroke(RokBotSize.border, colors.border),
                modifier = Modifier
                    .fillMaxWidth()
                    .height(38.dp)
                    .padding(bottom = 2.dp)
            ) {
                Row(
                    modifier = Modifier
                        .fillMaxSize()
                        .padding(horizontal = 12.dp),
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    Icon(Icons.Rounded.Search, contentDescription = null, tint = colors.textMuted, modifier = Modifier.size(17.dp))
                    Spacer(Modifier.width(8.dp))
                    Box(modifier = Modifier.weight(1f), contentAlignment = Alignment.CenterStart) {
                        if (searchQuery.isEmpty()) {
                            Text(
                                text = tr("搜索或输入任意表情…", "Search or type any emoji…"),
                                color = colors.textMuted,
                                fontSize = 13.5.sp
                            )
                        }
                        BasicTextField(
                            value = searchQuery,
                            onValueChange = { searchQuery = it },
                            singleLine = true,
                            textStyle = TextStyle(color = colors.textPrimary, fontSize = 14.sp),
                            cursorBrush = SolidColor(colors.blueAccent),
                            modifier = Modifier.fillMaxWidth()
                        )
                    }
                    if (customTypedEmoji != null) {
                        Surface(
                            onClick = { onPick(customTypedEmoji) },
                            shape = RoundedCornerShape(RokBotRadius.pill),
                            color = colors.accent
                        ) {
                            Text(
                                text = customTypedEmoji,
                                fontSize = 15.sp,
                                modifier = Modifier.padding(horizontal = 10.dp, vertical = 2.dp)
                            )
                        }
                    } else if (searchQuery.isNotEmpty()) {
                        Box(
                            modifier = Modifier
                                .size(20.dp)
                                .clip(CircleShape)
                                .background(colors.bgSurface2)
                                .clickable { searchQuery = "" },
                            contentAlignment = Alignment.Center
                        ) {
                            Icon(Icons.Rounded.Close, contentDescription = null, tint = colors.textSecondary, modifier = Modifier.size(13.dp))
                        }
                    }
                }
            }

            Spacer(Modifier.height(6.dp))

            LazyVerticalGrid(
                columns = GridCells.Fixed(7),
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(max = 280.dp),
                contentPadding = PaddingValues(vertical = 4.dp)
            ) {
                if (searchQuery.isBlank() && recents.isNotEmpty()) {
                    item(span = { GridItemSpan(7) }) {
                        Text(
                            text = tr("最近使用", "Recent"),
                            color = colors.textMuted,
                            fontSize = 11.5.sp,
                            fontWeight = FontWeight.Medium,
                            modifier = Modifier.padding(start = 4.dp, top = 2.dp, bottom = 4.dp)
                        )
                    }
                    items(recents, key = { "recent_$it" }) { emoji ->
                        val active = emoji in reacted
                        Box(
                            modifier = Modifier
                                .padding(3.dp)
                                .aspectRatio(1f)
                                .clip(RoundedCornerShape(14.dp))
                                .background(if (active) activeBg else Color.Transparent)
                                .clickable { onPick(emoji) },
                            contentAlignment = Alignment.Center
                        ) {
                            Text(emoji, fontSize = 25.sp)
                        }
                    }
                    item(span = { GridItemSpan(7) }) {
                        Text(
                            text = tr("全部表情", "All emojis"),
                            color = colors.textMuted,
                            fontSize = 11.5.sp,
                            fontWeight = FontWeight.Medium,
                            modifier = Modifier.padding(start = 4.dp, top = 8.dp, bottom = 4.dp)
                        )
                    }
                }

                items(filteredCatalog, key = { "cat_${it.emoji}" }) { entry ->
                    val active = entry.emoji in reacted
                    Box(
                        modifier = Modifier
                            .padding(3.dp)
                            .aspectRatio(1f)
                            .clip(RoundedCornerShape(14.dp))
                            .background(if (active) activeBg else Color.Transparent)
                            .clickable { onPick(entry.emoji) },
                        contentAlignment = Alignment.Center
                    ) {
                        Text(entry.emoji, fontSize = 25.sp)
                    }
                }
            }
            Spacer(Modifier.height(8.dp))
        }
    }
}

/** Standard grouped overlay actions (matching ref-06 grouping + RokBot Round 7 action matrix). */
object OverlayActions {
    // Group -1: Media-specific actions (shown only when long-pressing an image or video)
    val ViewImage = OverlayAction("view_image", "查看大图", "View image", Icons.Rounded.OpenInFull, group = -1)
    val PlayVideo = OverlayAction("play_video", "播放视频", "Play video", Icons.Rounded.PlayArrow, group = -1)
    val ShareMedia = OverlayAction("share_media", "分享", "Share", Icons.Rounded.Share, group = 1)

    // Group 0: Reply & Threading / Unread / Copy table
    val Reply = OverlayAction("reply", "引用回复", "Reply", Icons.AutoMirrored.Rounded.Reply, group = 0)
    val MarkUnread = OverlayAction("mark_unread", "标为未读", "Mark as unread", Icons.Rounded.MarkChatUnread, group = 0)
    val BranchThread = OverlayAction("branch", "从此处分支对话", "Branch thread", Icons.Rounded.CallSplit, group = 0)
    val CopyTable = OverlayAction("copy_table", "复制表格", "Copy table", Icons.Rounded.TableChart, group = 0)
    val CopyMarkdown = OverlayAction("copy_markdown", "复制 Markdown", "Copy Markdown", Icons.Rounded.Code, group = 0)

    // Group 1: Copy / Select / Media / Read
    val Copy = OverlayAction("copy", "复制", "Copy", Icons.Rounded.ContentCopy, group = 1)
    val CopyLink = OverlayAction("copy_link", "复制链接", "Copy link", Icons.Rounded.Link, group = 1)
    val SelectText = OverlayAction("select_text", "选择文本", "Select text", Icons.Rounded.TextFields, group = 1)
    val ReadAloud = OverlayAction("read", "朗读", "Read aloud", Icons.AutoMirrored.Rounded.VolumeUp, group = 1)
    val CopyImage = OverlayAction("copy_image", "复制图片", "Copy image", Icons.Rounded.Image, group = 1)
    val SaveMedia = OverlayAction("save_media", "保存媒体", "Save media", Icons.Rounded.Download, group = 1)
    val OpenFullScreen = OverlayAction("open_fullscreen", "全屏阅读", "Open full screen", Icons.Rounded.OpenInFull, group = 1)

    // Group 2: Edit / Regenerate / Resend / Cancel
    val Edit = OverlayAction("edit", "编辑消息", "Edit message", Icons.Rounded.Edit, group = 2)
    val Regenerate = OverlayAction("regenerate", "重新生成", "Regenerate", Icons.Rounded.Refresh, group = 2)
    val Resend = OverlayAction("resend", "重新发送", "Resend", Icons.Rounded.Refresh, group = 2)
    val CancelSend = OverlayAction("cancel_send", "取消发送", "Cancel send", Icons.Rounded.CancelScheduleSend, group = 2)

    // Group 3: Select / Destructive Delete (paired in bottom section matching orig-android-longpress-emoji.png)
    val Select = OverlayAction("select", "多选", "Select", Icons.Rounded.Checklist, group = 3)
    val Delete = OverlayAction("delete", "删除", "Delete", Icons.Rounded.DeleteOutline, destructive = true, group = 3)
}

/** API 31+ supports RenderEffect-backed `Modifier.blur`. */
val SupportsBackdropBlur: Boolean get() = Build.VERSION.SDK_INT >= Build.VERSION_CODES.S
