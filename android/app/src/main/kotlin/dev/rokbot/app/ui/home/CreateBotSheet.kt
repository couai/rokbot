package dev.rokbot.app.ui.home

import android.widget.Toast
import androidx.activity.compose.BackHandler
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.animateDpAsState
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.tween
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.LocalOverscrollFactory
import androidx.compose.foundation.ScrollState
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.AutoAwesome
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.ExpandLess
import androidx.compose.material.icons.rounded.ExpandMore
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.translate
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.lerp
import androidx.compose.ui.unit.sp
import dev.rokbot.app.data.model.BotTemplateItem
import dev.rokbot.app.data.repo.ChatRepository
import dev.rokbot.app.ui.components.RokBotLivingAvatar
import dev.rokbot.app.ui.components.blockModalSheetBottomBounce
import kotlinx.coroutines.delay
import dev.rokbot.app.ui.components.buildCanonicalShapePath
import dev.rokbot.app.ui.components.rememberRokBotHaptics
import dev.rokbot.app.ui.components.rokBotPressScale
import dev.rokbot.app.ui.theme.AvatarColorSwatch
import dev.rokbot.app.ui.theme.AvatarHelpers
import dev.rokbot.app.ui.theme.LocalIsChinese
import dev.rokbot.app.ui.theme.RokBotPalette
import dev.rokbot.app.ui.theme.tr
import dev.rokbot.design.tokens.BotAvatarStyle
import dev.rokbot.design.tokens.RokBotRadius
import dev.rokbot.design.tokens.RokBotSize
import kotlinx.coroutines.launch

/** 20 canonical organic silhouettes (4 rows x 5 per row, 60×60.dp icon-only cell, Fluid Orb #1 official). */
internal val CreateBotShapes: List<Triple<String, String, String>> = listOf(
    Triple("blob", "流体", "Blob"),
    Triple("cloud", "云朵", "Cloud"),
    Triple("square", "方糖", "Square"),
    Triple("sparkle", "星芒", "Sparkle"),
    Triple("clover", "四叶", "Clover"),
    Triple("heart", "心形", "Heart"),
    Triple("flower", "花瓣", "Flower"),
    Triple("teardrop", "水滴", "Drop"),
    Triple("tablet", "胶囊", "Tablet"),
    Triple("wedge", "三角", "Wedge"),
    Triple("house", "小屋", "House"),
    Triple("star", "星形", "Star"),
    Triple("hex", "六边形", "Hex"),
    Triple("squircle", "鹅卵方", "Squircle"),
    Triple("pebble", "鹅卵石", "Pebble"),
    Triple("shield", "盾牌", "Shield"),
    Triple("gem", "晶石", "Gem"),
    Triple("dome", "穹顶", "Dome"),
    Triple("leaf", "嫩叶", "Leaf"),
    Triple("egg", "蛋形", "Egg")
)

/** 2×6 spectrum-ordered 12 ROKBOT_COLORS. */
private val SPECTRUM_COLOR_ORDER = listOf(
    "black", "brown", "red", "orange", "yellow", "lemon",
    "green", "cyan", "blue", "violet", "magenta", "gray"
)

internal val CreateBotSwatches: List<AvatarColorSwatch> = SPECTRUM_COLOR_ORDER.mapNotNull { id ->
    AvatarHelpers.swatchFor(id)
}

internal val CreateBotColors: List<Pair<String, Color>> =
    CreateBotSwatches.map { it.id to it.color }

private const val COLOR_FOLD_MS = 220

internal fun computeCreateBotRestAvatarSizeDp(availableHeightDp: Float): Float {
    if (availableHeightDp <= 0f) return 168f
    return (availableHeightDp - 400f).coerceIn(96f, 168f)
}

internal data class BotPersonaPreset(
    val id: String,
    val nameZh: String,
    val nameEn: String,
    val title: String,
    val instructions: String,
    val shape: String,
    val colorId: String,
    val isSavedTemplate: Boolean = false
)

internal val BuiltInBotPersonaPresets: List<BotPersonaPreset> = listOf(
    BotPersonaPreset(
        id = "general",
        nameZh = "全能助手",
        nameEn = "All-round Assistant",
        title = "All-round Assistant",
        instructions = "You are a concise, dependable personal assistant. Proactively clarify ambiguity only when needed, verify facts before claiming them, and deliver actionable results.",
        shape = "blob",
        colorId = "blue"
    ),
    BotPersonaPreset(
        id = "code-review",
        nameZh = "代码审查",
        nameEn = "Code Reviewer",
        title = "Code Reviewer",
        instructions = "You are a principal software engineer specializing in code review, correctness, security edge cases, and clean architecture. Highlight real bugs before style nits.",
        shape = "hex",
        colorId = "cyan"
    ),
    BotPersonaPreset(
        id = "writing",
        nameZh = "写作润色",
        nameEn = "Writing Polisher",
        title = "Writing Polisher",
        instructions = "You are a sharp editor and technical writer. Tighten prose for clarity, preserve the author's voice, and suggest concrete structural improvements.",
        shape = "sparkle",
        colorId = "violet"
    ),
    BotPersonaPreset(
        id = "research",
        nameZh = "调研分析",
        nameEn = "Research Analyst",
        title = "Research Analyst",
        instructions = "You are a methodical research analyst. Break complex topics into verified claims, compare trade-offs with tables, and cite primary evidence.",
        shape = "clover",
        colorId = "green"
    )
)

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun CreateBotSheet(
    repository: ChatRepository,
    onDismiss: () -> Unit,
    onCreated: (agentId: String) -> Unit
) {
    val colors = RokBotPalette
    val isZh = LocalIsChinese.current
    val context = LocalContext.current
    val density = LocalDensity.current
    val focusManager = LocalFocusManager.current
    val scope = rememberCoroutineScope()
    val haptics = rememberRokBotHaptics()
    val homeState by repository.homeState.collectAsState()
    val globalAvatarStyle = remember(homeState.avatarStyle) {
        BotAvatarStyle.entries.find { it.id == homeState.avatarStyle } ?: BotAvatarStyle.defaultStyle
    }

    var name by remember { mutableStateOf("") }
    var description by remember { mutableStateOf("") }
    var botTitle by remember { mutableStateOf<String?>(null) }
    var instructions by remember { mutableStateOf("") }
    var selectedTemplateId by remember { mutableStateOf<String?>(null) }
    var instructionsExpanded by remember { mutableStateOf(false) }
    var savedTemplates by remember { mutableStateOf<List<BotTemplateItem>>(emptyList()) }
    var shape by remember { mutableStateOf("blob") }
    val defaultBlueIndex = remember { CreateBotSwatches.indexOfFirst { it.id == "blue" }.coerceAtLeast(0) }
    var colorIndex by remember { mutableIntStateOf(defaultBlueIndex) }
    var creating by remember { mutableStateOf(false) }
    val nameFocusRequester = remember { FocusRequester() }

    LaunchedEffect(Unit) {
        delay(180)
        runCatching { nameFocusRequester.requestFocus() }
    }

    LaunchedEffect(Unit) {
        savedTemplates = runCatching { repository.api.listBotTemplates() }.getOrDefault(emptyList())
    }

    val personaOptions = remember(savedTemplates) {
        val fromSaved = savedTemplates.map { tpl ->
            BotPersonaPreset(
                id = tpl.id,
                nameZh = tpl.name,
                nameEn = tpl.name,
                title = tpl.title.ifBlank { tpl.name },
                instructions = tpl.instructions,
                shape = tpl.avatarShape?.takeIf { it.isNotBlank() } ?: "blob",
                colorId = tpl.avatarColor?.takeIf { it.isNotBlank() } ?: "blue",
                isSavedTemplate = true
            )
        }
        BuiltInBotPersonaPresets + fromSaved
    }

    val sheetState = rememberModalBottomSheetState(
        skipPartiallyExpanded = true,
        confirmValueChange = { !creating }
    )

    val activeSwatch = CreateBotSwatches.getOrElse(colorIndex) { CreateBotSwatches.first() }
    val activeColor = if (colors.isDark) activeSwatch.darkColor else activeSwatch.color
    val canSubmit = name.trim().isNotEmpty() && !creating

    fun submit() {
        if (!canSubmit) return
        creating = true
        haptics.tick()
        focusManager.clearFocus()
        scope.launch {
            runCatching {
                repository.createBot(
                    name = name.trim(),
                    title = botTitle?.takeIf { it.isNotBlank() },
                    description = description.trim().takeIf { it.isNotEmpty() },
                    avatarShape = shape,
                    avatarColor = activeSwatch.id,
                    avatarStyle = null,
                    instructions = instructions.trim().takeIf { it.isNotEmpty() },
                    templateId = selectedTemplateId
                )
            }.onSuccess { created ->
                haptics.confirm()
                creating = false
                onCreated(created.id)
            }.onFailure { err ->
                creating = false
                haptics.reject()
                Toast.makeText(
                    context,
                    (if (isZh) "创建失败：" else "Create failed: ") + (err.message ?: "unknown"),
                    Toast.LENGTH_LONG
                ).show()
            }
        }
    }

    ModalBottomSheet(
        onDismissRequest = { if (!creating) onDismiss() },
        sheetState = sheetState,
        dragHandle = null,
        containerColor = colors.bgHeader,
        shape = RoundedCornerShape(topStart = RokBotRadius.sheet, topEnd = RokBotRadius.sheet),
        contentWindowInsets = { WindowInsets(0) }
    ) {
        BackHandler(enabled = creating) { /* Lock dismiss while creating */ }

        // Continuous IME + scroll driven shrink: restSize (<= 168.dp) -> 64.dp
        val imeBottomPx = WindowInsets.ime.getBottom(density).toFloat()
        val imeTargetPx = WindowInsets.imeAnimationTarget.getBottom(density).toFloat()
        var maxObservedImePx by remember { mutableFloatStateOf(with(density) { 260.dp.toPx() }) }
        LaunchedEffect(imeBottomPx, imeTargetPx) {
            val peak = maxOf(imeBottomPx, imeTargetPx)
            if (peak > maxObservedImePx) {
                maxObservedImePx = peak
            }
        }
        val imeProgress = if (maxObservedImePx > 0f) {
            (imeBottomPx / maxObservedImePx).coerceIn(0f, 1f)
        } else 0f
        val bodyScrollState = rememberScrollState()

        Column(
            modifier = Modifier
                .fillMaxWidth()
                .fillMaxHeight(0.95f)
                .windowInsetsPadding(WindowInsets.navigationBars.union(WindowInsets.ime))
        ) {
            // Header: "New Bot" + "x" close
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 16.dp, vertical = 14.dp)
            ) {
                Text(
                    text = tr("新建 Bot", "New Bot"),
                    color = colors.textPrimary,
                    fontSize = 18.sp,
                    fontWeight = FontWeight.Bold,
                    modifier = Modifier.align(Alignment.Center)
                )
                IconButton(
                    onClick = { if (!creating) onDismiss() },
                    enabled = !creating,
                    modifier = Modifier
                        .align(Alignment.CenterEnd)
                        .size(34.dp)
                        .clip(CircleShape)
                        .background(colors.bgSurface2)
                ) {
                    Icon(
                        imageVector = Icons.Rounded.Close,
                        contentDescription = tr("关闭", "Close"),
                        tint = colors.textPrimary,
                        modifier = Modifier.size(18.dp)
                    )
                }
            }

            // Strictly 3 body blocks: 1. Live Avatar -> 2. Centered NameField -> 3. CharacterPicker
            // Layer 1 (full-height invariant scroll container) keeps maxValue and touch origin constant
            // while Layer 2 (overlaid pinned shrinking avatar header) collapses smoothly on scroll/IME.
            BoxWithConstraints(
                modifier = Modifier
                    .weight(1f)
                    .fillMaxWidth()
            ) {
                var maxUnconstrainedHeightDp by remember { mutableFloatStateOf(0f) }
                if (maxHeight.value > maxUnconstrainedHeightDp) {
                    maxUnconstrainedHeightDp = maxHeight.value
                }
                val restSize = remember(maxUnconstrainedHeightDp) {
                    computeCreateBotRestAvatarSizeDp(maxUnconstrainedHeightDp).dp
                }
                val expandedHeaderHeight = restSize + 24.dp // 12.dp top + 12.dp bottom
                val collapsedHeaderHeight = 64.dp + 10.dp   // 4.dp top + 6.dp bottom

                // Layer 1: full-height invariant scroll container (overscroll disabled so it doesn't
                // stretch underneath the unstretched pinned avatar header; bottom fling absorbed so
                // Material3 ModalBottomSheet's spring settle() never bounces at the bottom edge).
                CompositionLocalProvider(LocalOverscrollFactory provides null) {
                    Column(
                        modifier = Modifier
                            .fillMaxSize()
                            .blockModalSheetBottomBounce()
                            .verticalScroll(bodyScrollState)
                            .padding(horizontal = 18.dp),
                        horizontalAlignment = Alignment.CenterHorizontally
                    ) {
                        // Height depends ONLY on restSize and imeProgress — NEVER on scrollProgress/bodyScrollState.value!
                        Spacer(Modifier.height(lerp(expandedHeaderHeight, collapsedHeaderHeight, imeProgress)))

                    // Block 2: Centered 22.sp semibold NameField directly below avatar
                    Box(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 24.dp, vertical = 6.dp),
                        contentAlignment = Alignment.Center
                    ) {
                        if (name.isEmpty()) {
                            Text(
                                text = tr("输入 Bot 名称", "Bot name"),
                                color = colors.textMuted,
                                fontSize = 22.sp,
                                fontWeight = FontWeight.SemiBold,
                                textAlign = TextAlign.Center
                            )
                        }
                        BasicTextField(
                            value = name,
                            onValueChange = { if (!creating) name = it.take(48) },
                            enabled = !creating,
                            singleLine = true,
                            textStyle = TextStyle(
                                color = colors.textPrimary,
                                fontSize = 22.sp,
                                fontWeight = FontWeight.SemiBold,
                                textAlign = TextAlign.Center
                            ),
                            cursorBrush = SolidColor(colors.blueAccent),
                            keyboardOptions = KeyboardOptions(
                                capitalization = KeyboardCapitalization.Words,
                                autoCorrectEnabled = false,
                                imeAction = ImeAction.Done
                            ),
                            keyboardActions = KeyboardActions(
                                onDone = { if (canSubmit) submit() else focusManager.clearFocus() }
                            ),
                            modifier = Modifier
                                .fillMaxWidth()
                                .focusRequester(nameFocusRequester)
                        )
                    }

                    Spacer(Modifier.height(8.dp))
                    Surface(
                        onClick = {
                            haptics.tick()
                            instructionsExpanded = !instructionsExpanded
                        },
                        shape = RoundedCornerShape(RokBotRadius.pill),
                        color = colors.bgSurface2.copy(alpha = 0.7f),
                        modifier = Modifier.align(Alignment.CenterHorizontally)
                    ) {
                        Row(
                            modifier = Modifier.padding(horizontal = 11.dp, vertical = 5.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(4.dp)
                        ) {
                            Text(
                                text = if (instructions.isNotBlank()) {
                                    tr("人设与指令（已填）", "Role & Instructions (set)")
                                } else {
                                    tr("人设与指令（可选）", "Role & Instructions (optional)")
                                },
                                color = colors.textSecondary,
                                fontSize = 11.5.sp,
                                fontWeight = FontWeight.Medium
                            )
                            Icon(
                                imageVector = if (instructionsExpanded) Icons.Rounded.ExpandLess else Icons.Rounded.ExpandMore,
                                contentDescription = null,
                                tint = colors.textMuted,
                                modifier = Modifier.size(15.dp)
                            )
                        }
                    }
                    AnimatedVisibility(visible = instructionsExpanded) {
                        Column(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(top = 8.dp),
                            verticalArrangement = Arrangement.spacedBy(8.dp)
                        ) {
                            OutlinedTextField(
                                value = description,
                                onValueChange = { if (!creating && it.length <= 200) description = it },
                                enabled = !creating,
                                singleLine = true,
                                label = { Text(tr("一句话简介（可选）", "Short description (optional)"), fontSize = 12.sp) },
                                placeholder = { Text(tr("展示在 Bot 详情中的简短说明", "Shown in Bot details"), fontSize = 12.5.sp) },
                                shape = RoundedCornerShape(14.dp),
                                modifier = Modifier.fillMaxWidth()
                            )
                            OutlinedTextField(
                                value = instructions,
                                onValueChange = { if (!creating && it.length <= 2000) instructions = it },
                                enabled = !creating,
                                label = { Text(tr("系统指令 / 人设", "System Instructions / Persona"), fontSize = 12.sp) },
                                placeholder = { Text(tr("描述 Bot 的角色定位、回复风格或专注领域…", "Describe role, tone, or specialty…"), fontSize = 12.5.sp) },
                                minLines = 2,
                                maxLines = 4,
                                shape = RoundedCornerShape(14.dp),
                                modifier = Modifier.fillMaxWidth()
                            )
                        }
                    }

                    Spacer(Modifier.height(14.dp))

                    // Block 3: CharacterPicker (shapes + 2x6 spectrum ROKBOT_COLORS)
                    Column(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(12.dp)
                    ) {
                        // 13 shapes: 5 per row, 60x60.dp cell, borderless silhouette + carved halo ring
                        Column(
                            modifier = Modifier.fillMaxWidth(),
                            verticalArrangement = Arrangement.spacedBy(8.dp),
                            horizontalAlignment = Alignment.CenterHorizontally
                        ) {
                            CreateBotShapes.chunked(5).forEach { rowShapes ->
                                Row(
                                    modifier = Modifier.fillMaxWidth(),
                                    horizontalArrangement = Arrangement.SpaceEvenly
                                ) {
                                    rowShapes.forEach { (key, zh, en) ->
                                        ShapeGridCell(
                                            shapeKey = key,
                                            avatarStyle = globalAvatarStyle,
                                            label = if (isZh) zh else en,
                                            selected = shape == key,
                                            tint = activeColor,
                                            carveColor = colors.bgHeader,
                                            onClick = {
                                                haptics.tick()
                                                shape = key
                                            }
                                        )
                                    }
                                    repeat(5 - rowShapes.size) {
                                        Spacer(Modifier.size(60.dp))
                                    }
                                }
                            }
                        }

                        // 2x6 spectrum-ordered 12 ROKBOT_COLORS: 44.dp cell, 26.dp dot / 34.dp ring, 220ms fold
                        Column(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(top = 4.dp, bottom = 12.dp),
                            verticalArrangement = Arrangement.spacedBy(8.dp)
                        ) {
                            CreateBotSwatches.chunked(6).forEachIndexed { rowIdx, rowSwatches ->
                                Row(
                                    modifier = Modifier.fillMaxWidth(),
                                    horizontalArrangement = Arrangement.SpaceEvenly
                                ) {
                                    rowSwatches.forEachIndexed { colIdx, swatch ->
                                        val idx = rowIdx * 6 + colIdx
                                        val selected = idx == colorIndex
                                        val swatchColor = if (colors.isDark) swatch.darkColor else swatch.color
                                        val ringSize by animateDpAsState(
                                            targetValue = if (selected) 34.dp else 26.dp,
                                            animationSpec = tween(COLOR_FOLD_MS),
                                            label = "swatch_ring"
                                        )
                                        val ringColor by animateColorAsState(
                                            targetValue = if (selected) colors.textPrimary else Color.Transparent,
                                            animationSpec = tween(COLOR_FOLD_MS),
                                            label = "swatch_ring_color"
                                        )
                                        val interaction = remember(swatch.id) { MutableInteractionSource() }
                                        Box(
                                            modifier = Modifier
                                                .size(44.dp)
                                                .rokBotPressScale(pressedScale = 0.92f, interactionSource = interaction)
                                                .clickable(
                                                    interactionSource = interaction,
                                                    indication = null
                                                ) {
                                                    haptics.tick()
                                                    colorIndex = idx
                                                },
                                            contentAlignment = Alignment.Center
                                        ) {
                                            Box(
                                                modifier = Modifier
                                                    .size(ringSize)
                                                    .border(BorderStroke(2.dp, ringColor), CircleShape),
                                                contentAlignment = Alignment.Center
                                            ) {
                                                Box(
                                                    modifier = Modifier
                                                        .size(26.dp)
                                                        .clip(CircleShape)
                                                        .background(swatchColor)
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

                // Layer 2: isolated pinned shrinking avatar header (reads scrollState here so scrolling
                // never recomposes Layer 1's BasicTextField, shape grid, or color swatches).
                CreateBotPinnedAvatarHeader(
                    bodyScrollState = bodyScrollState,
                    imeProgress = imeProgress,
                    restSize = restSize,
                    expandedHeaderHeight = expandedHeaderHeight,
                    collapsedHeaderHeight = collapsedHeaderHeight,
                    globalAvatarStyle = globalAvatarStyle,
                    shape = shape,
                    activeColor = activeColor,
                    creating = creating,
                    modifier = Modifier.align(Alignment.TopCenter)
                )
            }

            // Sticky full-width 48.dp accent "Create" solidFooter
            Surface(
                color = colors.bgHeader,
                modifier = Modifier.fillMaxWidth()
            ) {
                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 18.dp, vertical = 12.dp)
                ) {
                    Button(
                        onClick = { submit() },
                        enabled = canSubmit,
                        shape = RoundedCornerShape(RokBotRadius.pill),
                        colors = ButtonDefaults.buttonColors(
                            containerColor = colors.accent,
                            contentColor = colors.accentText
                        ),
                        modifier = Modifier
                            .fillMaxWidth()
                            .height(48.dp)
                    ) {
                        if (creating) {
                            CircularProgressIndicator(
                                color = colors.accentText,
                                strokeWidth = 2.dp,
                                modifier = Modifier.size(18.dp)
                            )
                            Spacer(Modifier.width(10.dp))
                            Text(tr("创建中…", "Creating…"), fontWeight = FontWeight.SemiBold, fontSize = 16.sp)
                        } else {
                            Text(tr("创建", "Create"), fontWeight = FontWeight.SemiBold, fontSize = 16.sp)
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun CreateBotPinnedAvatarHeader(
    bodyScrollState: ScrollState,
    imeProgress: Float,
    restSize: Dp,
    expandedHeaderHeight: Dp,
    collapsedHeaderHeight: Dp,
    globalAvatarStyle: BotAvatarStyle,
    shape: String,
    activeColor: Color,
    creating: Boolean,
    modifier: Modifier = Modifier
) {
    val colors = RokBotPalette
    val density = LocalDensity.current
    val scrollCollapseRangePx = with(density) {
        (expandedHeaderHeight - collapsedHeaderHeight).toPx().coerceAtLeast(1f)
    }
    val scrollProgress by remember(bodyScrollState, scrollCollapseRangePx) {
        derivedStateOf {
            (bodyScrollState.value.toFloat() / scrollCollapseRangePx).coerceIn(0f, 1f)
        }
    }
    val collapseProgress = maxOf(imeProgress, scrollProgress).coerceIn(0f, 1f)
    val slotSize = lerp(restSize, 64.dp, collapseProgress)
    val headerTopPad = lerp(12.dp, 4.dp, collapseProgress)
    val headerBottomPad = lerp(12.dp, 6.dp, collapseProgress)
    val gpuScale = (slotSize.value / 168f).coerceIn(0.35f, 1f)

    Column(
        modifier = modifier.fillMaxWidth(),
        horizontalAlignment = Alignment.CenterHorizontally
    ) {
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .background(colors.bgHeader)
                .padding(top = headerTopPad, bottom = headerBottomPad),
            contentAlignment = Alignment.Center
        ) {
            Box(
                modifier = Modifier.size(slotSize),
                contentAlignment = Alignment.Center
            ) {
                Box(
                    modifier = Modifier
                        .requiredSize(168.dp)
                        .graphicsLayer {
                            scaleX = gpuScale
                            scaleY = gpuScale
                        },
                    contentAlignment = Alignment.Center
                ) {
                    RokBotLivingAvatar(
                        id = "new-bot-preview",
                        style = globalAvatarStyle,
                        shapeKey = shape,
                        baseColor = activeColor,
                        size = 168.dp,
                        isActive = creating
                    )
                }
            }
        }
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .height(12.dp)
                .background(
                    Brush.verticalGradient(
                        colors = listOf(colors.bgHeader, colors.bgHeader.copy(alpha = 0f))
                    )
                )
        )
    }
}

@Composable
private fun ShapeGridCell(
    shapeKey: String,
    avatarStyle: BotAvatarStyle,
    label: String,
    selected: Boolean,
    tint: Color,
    carveColor: Color,
    onClick: () -> Unit
) {
    val ringAlpha by animateFloatAsState(
        targetValue = if (selected) 1f else 0f,
        animationSpec = tween(COLOR_FOLD_MS),
        label = "shape_halo_alpha"
    )
    val interaction = remember(shapeKey) { MutableInteractionSource() }
    Box(
        modifier = Modifier
            .size(60.dp)
            .semantics { contentDescription = label }
            .rokBotPressScale(pressedScale = 0.94f, interactionSource = interaction)
            .clickable(
                interactionSource = interaction,
                indication = null,
                onClick = onClick
            ),
        contentAlignment = Alignment.Center
    ) {
        if (ringAlpha > 0.01f) {
            Canvas(modifier = Modifier.size(54.dp)) {
                val haloRadius = size.minDimension / 2f - 1.5.dp.toPx()
                drawCircle(
                    color = tint.copy(alpha = ringAlpha),
                    radius = haloRadius,
                    style = Stroke(width = 2.dp.toPx())
                )
                drawCircle(
                    color = carveColor.copy(alpha = ringAlpha),
                    radius = haloRadius - 2.dp.toPx(),
                    style = Stroke(width = 2.dp.toPx())
                )
            }
        }
        RokBotLivingAvatar(
            id = "shape-$shapeKey",
            style = avatarStyle,
            shapeKey = shapeKey,
            baseColor = tint,
            size = 42.dp,
            isActive = false,
            animateIdleOrb = selected
        )
    }
}
