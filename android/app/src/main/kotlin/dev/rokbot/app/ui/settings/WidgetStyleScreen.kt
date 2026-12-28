package dev.rokbot.app.ui.settings

import android.content.Intent
import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.tween
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.LifecycleResumeEffect
import dev.rokbot.app.data.repo.ChatRepository
import dev.rokbot.app.ui.components.*
import dev.rokbot.app.ui.theme.LocalIsChinese
import dev.rokbot.app.ui.theme.RokBotPalette
import dev.rokbot.app.ui.theme.tr
import dev.rokbot.app.widget.*
import dev.rokbot.design.tokens.RokBotRadius

private enum class WidgetPreviewSize(val labelZh: String, val labelEn: String) {
    MEDIUM_4X2("4×2 焦点", "4×2 Focus"),
    COMPACT_4X1("4×1 紧凑", "4×1 Bar"),
    SMALL_2X2("2×2 四格", "2×2 Grid")
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun WidgetStyleSubpage(
    repository: ChatRepository,
    onBack: () -> Unit
) {
    val homeState by repository.homeState.collectAsState()
    val inventoryRev by RokBotSmartWidgetUpdater.inventoryRevision.collectAsState()
    val colors = RokBotPalette
    val context = LocalContext.current
    val isZh = LocalIsChinese.current
    val haptics = rememberRokBotHaptics()

    var style by remember { mutableStateOf(WidgetDeckStore.loadStyle(context)) }
    var previewSize by remember { mutableStateOf(WidgetPreviewSize.MEDIUM_4X2) }
    var previewDarkBackdrop by remember { mutableStateOf(colors.isDark) }
    var previewRotationStep by remember { mutableIntStateOf(0) }
    var placedCount by remember { mutableIntStateOf(RokBotSmartWidgetReceiver.getPlacedWidgetCount(context)) }
    var showManualPinSheet by remember { mutableStateOf(false) }

    LifecycleResumeEffect(Unit) {
        placedCount = RokBotSmartWidgetReceiver.getPlacedWidgetCount(context)
        onPauseOrDispose {}
    }

    LaunchedEffect(inventoryRev) {
        placedCount = RokBotSmartWidgetReceiver.getPlacedWidgetCount(context)
    }

    val basePreviewSnapshot = remember(homeState.agents, homeState.hostSettings.pinnedAgentIds, isZh) {
        val stored = WidgetDeckStore.load(context)
        if (stored != null && stored.isPaired && stored.items.size >= 2) {
            stored
        } else {
            val local = WidgetDeckLocalBuilder.build(
                agents = homeState.agents,
                pinnedIds = homeState.hostSettings.pinnedAgentIds,
                isPaired = homeState.isPaired
            )
            if (local.isPaired && local.items.size >= 2) local else WidgetStylePalette.samplePreviewSnapshot(isZh)
        }
    }
    val canRotatePreview = basePreviewSnapshot.items.size >= 2 && basePreviewSnapshot.items.firstOrNull()?.tier != "attention"
    val previewSnapshot = remember(basePreviewSnapshot, previewRotationStep, canRotatePreview) {
        if (canRotatePreview) basePreviewSnapshot.withRotation(previewRotationStep, manual = true) else basePreviewSnapshot
    }

    fun updateStyle(next: WidgetStyleConfig) {
        val normalized = next.normalized()
        style = normalized
        haptics.tick()
        WidgetDeckStore.saveStyle(context, normalized)
        RokBotSmartWidgetUpdater.requestRefresh(context)
    }

    val effectivePreviewDark = when (style.colorMode) {
        WidgetStyleConfig.COLOR_LIGHT -> false
        WidgetStyleConfig.COLOR_DARK -> true
        else -> previewDarkBackdrop
    }
    val hero = previewSnapshot.resolvedHero ?: WidgetStylePalette.samplePreviewSnapshot(isZh).resolvedHero!!
    val palette = WidgetStylePalette.resolveForScheme(style, hero.avatarColor, forceDark = effectivePreviewDark)

    SubpageScaffold(
        title = tr("桌面小卡片", "Home Screen Widgets"),
        onBack = onBack
    ) {
        Column(
            modifier = Modifier
                .weight(1f)
                .verticalScroll(rememberScrollState()),
            verticalArrangement = Arrangement.spacedBy(14.dp)
        ) {
            Spacer(Modifier.height(2.dp))
            // 1. Live Home Screen Preview Stage
            val stageBrush = if (effectivePreviewDark) {
                Brush.linearGradient(listOf(Color(0xFF141826), Color(0xFF23283D), Color(0xFF0E111A)))
            } else {
                Brush.linearGradient(listOf(Color(0xFFDDE7FA), Color(0xFFEAEEFA), Color(0xFFCFDCEF)))
            }

            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(24.dp))
                    .background(stageBrush)
                    .border(0.8.dp, colors.border, RoundedCornerShape(24.dp))
                    .padding(horizontal = 16.dp, vertical = 16.dp)
            ) {
                Column(
                    modifier = Modifier.fillMaxWidth(),
                    verticalArrangement = Arrangement.spacedBy(14.dp)
                ) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.SpaceBetween
                    ) {
                        Text(
                            text = if (isZh) "12月28日 周一" else "Mon, Dec 28",
                            color = if (effectivePreviewDark) Color(0xD9FFFFFF) else Color(0xCC1E293B),
                            fontSize = 12.sp,
                            fontWeight = FontWeight.Medium
                        )
                        if (style.colorMode == WidgetStyleConfig.COLOR_SYSTEM) {
                            Surface(
                                shape = CircleShape,
                                color = if (effectivePreviewDark) Color(0x33FFFFFF) else Color(0x80FFFFFF),
                                modifier = Modifier
                                    .clip(CircleShape)
                                    .clickable {
                                        haptics.tick()
                                        previewDarkBackdrop = !previewDarkBackdrop
                                    }
                            ) {
                                Row(
                                    modifier = Modifier.padding(horizontal = 8.dp, vertical = 4.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(4.dp)
                                ) {
                                    Icon(
                                        imageVector = if (effectivePreviewDark) Icons.Rounded.DarkMode else Icons.Rounded.LightMode,
                                        contentDescription = null,
                                        tint = if (effectivePreviewDark) Color.White else Color(0xFF1E293B),
                                        modifier = Modifier.size(13.dp)
                                    )
                                    Text(
                                        text = if (effectivePreviewDark) tr("深色预览", "Dark") else tr("浅色预览", "Light"),
                                        color = if (effectivePreviewDark) Color.White else Color(0xFF1E293B),
                                        fontSize = 11.sp,
                                        fontWeight = FontWeight.Medium
                                    )
                                }
                            }
                        } else {
                            Text(
                                text = style.colorModeLabel(isZh),
                                color = if (effectivePreviewDark) Color(0x99FFFFFF) else Color(0x991E293B),
                                fontSize = 11.sp,
                                fontWeight = FontWeight.Medium
                            )
                        }
                    }

                    Box(
                        modifier = Modifier
                            .fillMaxWidth()
                            .heightIn(min = 196.dp),
                        contentAlignment = Alignment.Center
                    ) {
                        when (previewSize) {
                            WidgetPreviewSize.MEDIUM_4X2 -> WidgetPreview4x2(
                                snapshot = previewSnapshot,
                                style = style,
                                palette = palette,
                                isZh = isZh,
                                onCycleHero = if (canRotatePreview) {
                                    {
                                        haptics.tick()
                                        previewRotationStep = (previewRotationStep + 1) % minOf(3, basePreviewSnapshot.items.size)
                                    }
                                } else null
                            )
                            WidgetPreviewSize.COMPACT_4X1 -> WidgetPreview4x1(
                                hero = hero,
                                style = style,
                                palette = palette,
                                isZh = isZh,
                                rotationIndex = previewSnapshot.rotationIndex,
                                rotationTotal = if (canRotatePreview) minOf(3, basePreviewSnapshot.items.size) else 1,
                                onCycleHero = if (canRotatePreview) {
                                    {
                                        haptics.tick()
                                        previewRotationStep = (previewRotationStep + 1) % minOf(3, basePreviewSnapshot.items.size)
                                    }
                                } else null
                            )
                            WidgetPreviewSize.SMALL_2X2 -> WidgetPreview2x2(
                                items = previewSnapshot.wallItems,
                                style = style,
                                palette = palette,
                                isZh = isZh
                            )
                        }
                    }
                }
            }

            // Size Selector Pills
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(8.dp)
            ) {
                WidgetPreviewSize.entries.forEach { size ->
                    val active = previewSize == size
                    Surface(
                        shape = RoundedCornerShape(RokBotRadius.pill),
                        color = if (active) colors.accent else colors.bgCard,
                        border = if (active) null else BorderStroke(0.8.dp, colors.border),
                        modifier = Modifier
                            .weight(1f)
                            .clip(RoundedCornerShape(RokBotRadius.pill))
                            .clickable {
                                haptics.tick()
                                previewSize = size
                            }
                    ) {
                        Box(
                            modifier = Modifier.padding(vertical = 8.dp),
                            contentAlignment = Alignment.Center
                        ) {
                            Text(
                                text = if (isZh) size.labelZh else size.labelEn,
                                color = if (active) colors.accentText else colors.textPrimary,
                                fontSize = 12.5.sp,
                                fontWeight = if (active) FontWeight.SemiBold else FontWeight.Medium
                            )
                        }
                    }
                }
            }

            // 2. Quick Add to Home Screen Card
            Surface(
                shape = RoundedCornerShape(RokBotRadius.card),
                color = colors.bgCard,
                border = BorderStroke(0.8.dp, colors.border),
                modifier = Modifier.fillMaxWidth()
            ) {
                Column(
                    modifier = Modifier.padding(14.dp),
                    verticalArrangement = Arrangement.spacedBy(10.dp)
                ) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(10.dp)
                    ) {
                        Surface(
                            shape = CircleShape,
                            color = colors.bgSurface2,
                            modifier = Modifier.size(34.dp)
                        ) {
                            Box(contentAlignment = Alignment.Center) {
                                Icon(
                                    imageVector = Icons.Rounded.Widgets,
                                    contentDescription = null,
                                    tint = colors.textPrimary,
                                    modifier = Modifier.size(18.dp)
                                )
                            }
                        }
                        Column(modifier = Modifier.weight(1f)) {
                            Text(
                                text = if (placedCount > 0) {
                                    tr("桌面已添加 $placedCount 张", "$placedCount on Home Screen")
                                } else {
                                    tr("尚未添加到桌面", "Not added yet")
                                },
                                color = colors.textPrimary,
                                fontSize = 14.5.sp,
                                fontWeight = FontWeight.SemiBold
                            )
                            Text(
                                text = tr("修改外观后桌面卡片会实时同步更新", "Style changes sync to placed widgets instantly"),
                                color = colors.textSecondary,
                                fontSize = 12.sp
                            )
                        }
                    }

                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(8.dp)
                    ) {
                        Button(
                            onClick = {
                                haptics.confirm()
                                val pinned = RokBotSmartWidgetReceiver.requestPinSmartWidget(context)
                                if (!pinned) {
                                    showManualPinSheet = true
                                }
                            },
                            shape = RoundedCornerShape(RokBotRadius.pill),
                            colors = ButtonDefaults.buttonColors(
                                containerColor = colors.accent,
                                contentColor = colors.accentText
                            ),
                            modifier = Modifier
                                .weight(1f)
                                .height(42.dp)
                        ) {
                            Icon(
                                imageVector = Icons.Rounded.AddToHomeScreen,
                                contentDescription = null,
                                modifier = Modifier.size(17.dp)
                            )
                            Spacer(Modifier.width(6.dp))
                            Text(
                                text = if (placedCount > 0) {
                                    tr("再添加一张到桌面", "Add Another")
                                } else {
                                    tr("一键添加到桌面", "Add to Home Screen")
                                },
                                fontSize = 13.5.sp,
                                fontWeight = FontWeight.SemiBold
                            )
                        }

                        OutlinedButton(
                            onClick = {
                                haptics.lightClick()
                                showManualPinSheet = true
                            },
                            shape = RoundedCornerShape(RokBotRadius.pill),
                            border = BorderStroke(0.8.dp, colors.border),
                            modifier = Modifier.height(42.dp)
                        ) {
                            Text(
                                text = tr("指引", "Guide"),
                                color = colors.textPrimary,
                                fontSize = 13.sp,
                                fontWeight = FontWeight.Medium
                            )
                        }
                    }
                }
            }

            // 3. Surface Style Preset Cards
            SectionLabel(tr("卡片风格", "Card Style"))
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(10.dp)
            ) {
                val presets = listOf(
                    Triple(WidgetStyleConfig.SURFACE_MINIMAL, tr("纯净极简", "Minimal"), hero.avatarColor),
                    Triple(WidgetStyleConfig.SURFACE_TINTED, tr("柔色氛围", "Tinted"), hero.avatarColor),
                    Triple(WidgetStyleConfig.SURFACE_MONOCHROME, tr("墨黑质感", "Ink"), hero.avatarColor)
                )
                presets.forEach { (presetKey, label, colorKey) ->
                    val selected = style.surfaceStyle == presetKey
                    val presetPal = WidgetStylePalette.resolveForScheme(
                        style.copy(surfaceStyle = presetKey),
                        colorKey,
                        forceDark = effectivePreviewDark
                    )
                    Surface(
                        shape = RoundedCornerShape(16.dp),
                        color = colors.bgCard,
                        border = BorderStroke(
                            width = if (selected) 2.dp else 0.8.dp,
                            color = if (selected) colors.textPrimary else colors.border
                        ),
                        modifier = Modifier
                            .weight(1f)
                            .clip(RoundedCornerShape(16.dp))
                            .clickable { updateStyle(style.copy(surfaceStyle = presetKey)) }
                    ) {
                        Column(
                            modifier = Modifier.padding(10.dp),
                            horizontalAlignment = Alignment.CenterHorizontally,
                            verticalArrangement = Arrangement.spacedBy(8.dp)
                        ) {
                            Box(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .height(44.dp)
                                    .clip(RoundedCornerShape(10.dp))
                                    .background(Color(presetPal.cardBgArgb))
                                    .border(0.8.dp, Color(presetPal.borderArgb), RoundedCornerShape(10.dp))
                                    .padding(6.dp)
                            ) {
                                Row(
                                    modifier = Modifier.fillMaxSize(),
                                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                                    verticalAlignment = Alignment.CenterVertically
                                ) {
                                    Box(
                                        modifier = Modifier
                                            .size(16.dp)
                                            .clip(CircleShape)
                                            .background(Color(WidgetStylePalette.resolveAccentArgb(colorKey, effectivePreviewDark)))
                                    )
                                    Column(
                                        modifier = Modifier.weight(1f),
                                        verticalArrangement = Arrangement.spacedBy(3.dp)
                                    ) {
                                        Box(
                                            modifier = Modifier
                                                .fillMaxWidth(0.75f)
                                                .height(5.dp)
                                                .clip(RoundedCornerShape(3.dp))
                                                .background(Color(presetPal.textPrimaryArgb).copy(alpha = 0.72f))
                                        )
                                        Box(
                                            modifier = Modifier
                                                .fillMaxWidth()
                                                .height(5.dp)
                                                .clip(RoundedCornerShape(3.dp))
                                                .background(Color(presetPal.tileBgArgb))
                                        )
                                    }
                                }
                            }
                            Text(
                                text = label,
                                color = colors.textPrimary,
                                fontSize = 12.sp,
                                fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Medium,
                                maxLines = 1
                            )
                        }
                    }
                }
            }

            // 4. Color Mode & Layout Density
            SectionLabel(tr("明暗与密度", "Appearance & Density"))
            InsetGroup {
                Column(
                    modifier = Modifier.padding(14.dp),
                    verticalArrangement = Arrangement.spacedBy(12.dp)
                ) {
                    Text(
                        text = tr("明暗模式", "Color Mode"),
                        color = colors.textSecondary,
                        fontSize = 12.sp,
                        fontWeight = FontWeight.Medium
                    )
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(8.dp)
                    ) {
                        listOf(
                            WidgetStyleConfig.COLOR_SYSTEM to tr("跟随系统", "System"),
                            WidgetStyleConfig.COLOR_LIGHT to tr("始终浅色", "Light"),
                            WidgetStyleConfig.COLOR_DARK to tr("始终深色", "Dark")
                        ).forEach { (key, label) ->
                            SegmentedChoicePill(
                                label = label,
                                selected = style.colorMode == key,
                                modifier = Modifier.weight(1f),
                                onClick = { updateStyle(style.copy(colorMode = key)) }
                            )
                        }
                    }

                    Text(
                        text = tr("排版密度", "Layout Density"),
                        color = colors.textSecondary,
                        fontSize = 12.sp,
                        fontWeight = FontWeight.Medium
                    )
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(8.dp)
                    ) {
                        listOf(
                            WidgetStyleConfig.DENSITY_COMFORTABLE to tr("舒展", "Standard"),
                            WidgetStyleConfig.DENSITY_COMPACT to tr("紧致", "Compact")
                        ).forEach { (key, label) ->
                            SegmentedChoicePill(
                                label = label,
                                selected = style.density == key,
                                modifier = Modifier.weight(1f),
                                onClick = { updateStyle(style.copy(density = key)) }
                            )
                        }
                    }
                }
            }

            // 5. Display & Smart Behavior Toggles
            SectionLabel(tr("内容与智能行为", "Content & Smart Behavior"))
            InsetGroup {
                WidgetStyleToggleRow(
                    title = tr("显示快捷语音按钮", "Show Voice Button"),
                    subtitle = tr("在 4×2 / 4×1 卡片右侧保留一键语音入口", "Keep quick voice call button on wide widgets"),
                    checked = style.showVoiceButton,
                    onCheckedChange = { updateStyle(style.copy(showVoiceButton = it)) }
                )
                InsetDivider()
                WidgetStyleToggleRow(
                    title = tr("显示消息预览", "Show Message Preview"),
                    subtitle = tr("隐藏后仅展示 Bot 名称与实时状态", "Hide snippet text for an ultra-minimal look"),
                    checked = style.showPreview,
                    onCheckedChange = { updateStyle(style.copy(showPreview = it)) }
                )
                InsetDivider()
                WidgetStyleToggleRow(
                    title = tr("自动轮换焦点卡片", "Auto-Rotate Focus Card"),
                    subtitle = tr("多任务并行或空闲时自动轮换，也可轻触卡片指示点手动切换", "Rotates top Bots when multitasking or idle; tap dots on widget to switch anytime"),
                    checked = style.autoRotate,
                    onCheckedChange = { updateStyle(style.copy(autoRotate = it)) }
                )
            }

            Spacer(Modifier.height(24.dp))
        }
    }

    if (showManualPinSheet) {
        ModalBottomSheet(
            onDismissRequest = { showManualPinSheet = false },
            containerColor = colors.bgCard
        ) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 20.dp)
                    .padding(bottom = 28.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp)
            ) {
                Text(
                    text = tr("手动添加小卡片到桌面", "Add Widget Manually"),
                    color = colors.textPrimary,
                    fontSize = 18.sp,
                    fontWeight = FontWeight.Bold
                )
                ManualGuideStep(1, tr("长按手机桌面空白处，点击「小组件 / Widgets」", "Touch and hold an empty space on your Home Screen, then tap Widgets"))
                ManualGuideStep(2, tr("找到「RokBot」，选择「RokBot 智能焦点」", "Find RokBot and choose RokBot Smart Focus"))
                ManualGuideStep(3, tr("拖到桌面后可自由拉伸为 4×2、4×1 或 2×2 尺寸", "Drop it and resize freely between 4×2, 4×1, and 2×2"))
                Spacer(Modifier.height(4.dp))
                Button(
                    onClick = {
                        showManualPinSheet = false
                        runCatching {
                            val homeIntent = Intent(Intent.ACTION_MAIN).apply {
                                addCategory(Intent.CATEGORY_HOME)
                                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                            }
                            context.startActivity(homeIntent)
                        }
                    },
                    shape = RoundedCornerShape(RokBotRadius.pill),
                    colors = ButtonDefaults.buttonColors(
                        containerColor = colors.accent,
                        contentColor = colors.accentText
                    ),
                    modifier = Modifier
                        .fillMaxWidth()
                        .height(44.dp)
                ) {
                    Text(
                        text = tr("前往桌面", "Go to Home Screen"),
                        fontSize = 14.sp,
                        fontWeight = FontWeight.SemiBold
                    )
                }
            }
        }
    }
}

@Composable
private fun SegmentedChoicePill(
    label: String,
    selected: Boolean,
    modifier: Modifier = Modifier,
    onClick: () -> Unit
) {
    val colors = RokBotPalette
    Surface(
        shape = RoundedCornerShape(RokBotRadius.input),
        color = if (selected) colors.textPrimary else colors.bgSidebar,
        modifier = modifier
            .clip(RoundedCornerShape(RokBotRadius.input))
            .clickable(onClick = onClick)
    ) {
        Box(
            modifier = Modifier.padding(vertical = 8.dp),
            contentAlignment = Alignment.Center
        ) {
            Text(
                text = label,
                color = if (selected) colors.bgCard else colors.textPrimary,
                fontSize = 12.5.sp,
                fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Medium,
                maxLines = 1
            )
        }
    }
}

@Composable
private fun WidgetStyleToggleRow(
    title: String,
    subtitle: String,
    checked: Boolean,
    onCheckedChange: (Boolean) -> Unit
) {
    val colors = RokBotPalette
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clickable { onCheckedChange(!checked) }
            .padding(horizontal = 16.dp, vertical = 12.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp)
    ) {
        Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(title, color = colors.textPrimary, fontSize = 15.sp, fontWeight = FontWeight.Medium)
            Text(subtitle, color = colors.textSecondary, fontSize = 12.sp)
        }
        RokBotSwitch(checked = checked, onCheckedChange = onCheckedChange)
    }
}

@Composable
private fun ManualGuideStep(num: Int, text: String) {
    val colors = RokBotPalette
    Row(
        modifier = Modifier.fillMaxWidth(),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp)
    ) {
        Surface(
            shape = CircleShape,
            color = colors.bgSurface2,
            modifier = Modifier.size(26.dp)
        ) {
            Box(contentAlignment = Alignment.Center) {
                Text("$num", color = colors.textPrimary, fontSize = 13.sp, fontWeight = FontWeight.Bold)
            }
        }
        Text(text, color = colors.textPrimary, fontSize = 14.sp, modifier = Modifier.weight(1f))
    }
}

@Composable
private fun WidgetPreviewRotationControl(
    rotationIndex: Int,
    rotationTotal: Int,
    palette: WidgetResolvedPalette,
    onClick: () -> Unit
) {
    if (rotationTotal < 2) return
    val safeIdx = rotationIndex.coerceIn(0, rotationTotal - 1)
    Row(
        modifier = Modifier
            .clip(RoundedCornerShape(10.dp))
            .background(Color(palette.tileBgArgb))
            .clickable(onClick = onClick)
            .padding(horizontal = 7.dp, vertical = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(3.dp)
    ) {
        for (i in 0 until rotationTotal) {
            val active = i == safeIdx
            Box(
                modifier = Modifier
                    .width(if (active) 10.dp else 4.dp)
                    .height(4.dp)
                    .clip(RoundedCornerShape(2.dp))
                    .background(Color(if (active) palette.textPrimaryArgb else palette.textMutedArgb))
            )
        }
        Text(
            text = "›",
            color = Color(palette.textSecondaryArgb),
            fontSize = 10.sp,
            fontWeight = FontWeight.Bold
        )
    }
}

@Composable
private fun WidgetPreview4x2(
    snapshot: WidgetDeckSnapshot,
    style: WidgetStyleConfig,
    palette: WidgetResolvedPalette,
    isZh: Boolean,
    onCycleHero: (() -> Unit)? = null
) {
    val hero = snapshot.resolvedHero ?: return
    val quickJump = snapshot.resolvedQuickJump
    val isCompact = style.isCompact
    val cardBg by animateColorAsState(Color(palette.cardBgArgb), tween(180), label = "wCard")
    val tileBg by animateColorAsState(Color(palette.tileBgArgb), tween(180), label = "wTile")

    val heroBmp = remember(hero.avatarShape, hero.avatarColor, hero.statusKind, palette.isDark, palette.cardBgArgb) {
        WidgetAvatarBitmapRenderer.render(
            shapeKey = hero.avatarShape,
            colorKey = hero.avatarColor,
            statusKind = hero.statusKind,
            sizePx = 128,
            isDark = palette.isDark,
            ringColorArgb = palette.cardBgArgb
        ).asImageBitmap()
    }

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .height(if (isCompact) 186.dp else 218.dp)
            .clip(RoundedCornerShape(22.dp))
            .background(cardBg)
            .border(0.8.dp, Color(palette.borderArgb), RoundedCornerShape(22.dp))
            .padding(horizontal = if (isCompact) 11.dp else 14.dp, vertical = if (isCompact) 10.dp else 13.dp),
        verticalArrangement = Arrangement.spacedBy(if (isCompact) 8.dp else 10.dp)
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .weight(1f),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(if (isCompact) 10.dp else 12.dp)
        ) {
            Image(
                bitmap = heroBmp,
                contentDescription = hero.name,
                modifier = Modifier.size(if (isCompact) 44.dp else 52.dp)
            )
            Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp)
                ) {
                    Text(
                        text = hero.name,
                        color = Color(palette.textPrimaryArgb),
                        fontSize = if (isCompact) 15.5.sp else 16.5.sp,
                        fontWeight = FontWeight.Bold,
                        maxLines = 1
                    )
                    Text(
                        text = hero.displayReason(isZh),
                        color = previewStatusColor(hero.statusKind, palette),
                        fontSize = 12.sp,
                        fontWeight = FontWeight.Medium,
                        maxLines = 1
                    )
                }
                if (style.showPreview) {
                    Text(
                        text = hero.displayPreview(isZh),
                        color = Color(palette.textSecondaryArgb),
                        fontSize = if (isCompact) 12.sp else 12.5.sp,
                        lineHeight = 16.sp,
                        maxLines = if (isCompact) 1 else 2,
                        overflow = TextOverflow.Ellipsis
                    )
                }
            }
            if (onCycleHero != null && snapshot.items.size >= 2) {
                WidgetPreviewRotationControl(
                    rotationIndex = snapshot.rotationIndex,
                    rotationTotal = minOf(3, snapshot.items.size),
                    palette = palette,
                    onClick = onCycleHero
                )
            }
            if (style.showVoiceButton && hero.voiceEnabled) {
                Box(
                    modifier = Modifier
                        .size(if (isCompact) 32.dp else 36.dp)
                        .clip(CircleShape)
                        .background(tileBg),
                    contentAlignment = Alignment.Center
                ) {
                    Icon(
                        imageVector = Icons.Rounded.Mic,
                        contentDescription = null,
                        tint = Color(palette.textPrimaryArgb),
                        modifier = Modifier.size(if (isCompact) 16.dp else 18.dp)
                    )
                }
            }
        }

        if (quickJump.isNotEmpty()) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .weight(1.1f),
                horizontalArrangement = Arrangement.spacedBy(if (isCompact) 6.dp else 8.dp)
            ) {
                quickJump.take(3).forEach { item ->
                    val miniBmp = remember(item.avatarShape, item.avatarColor, item.statusKind, palette.isDark, palette.tileBgArgb) {
                        WidgetAvatarBitmapRenderer.render(
                            shapeKey = item.avatarShape,
                            colorKey = item.avatarColor,
                            statusKind = item.statusKind,
                            sizePx = 96,
                            isDark = palette.isDark,
                            ringColorArgb = palette.tileBgArgb
                        ).asImageBitmap()
                    }
                    Column(
                        modifier = Modifier
                            .weight(1f)
                            .fillMaxHeight()
                            .clip(RoundedCornerShape(if (isCompact) 14.dp else 16.dp))
                            .background(tileBg)
                            .padding(horizontal = 6.dp, vertical = 4.dp),
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.Center
                    ) {
                        Image(
                            bitmap = miniBmp,
                            contentDescription = item.name,
                            modifier = Modifier.size(if (isCompact) 26.dp else 30.dp)
                        )
                        Spacer(Modifier.height(2.dp))
                        Text(
                            text = item.name,
                            color = Color(palette.textPrimaryArgb),
                            fontSize = if (isCompact) 11.5.sp else 12.5.sp,
                            lineHeight = 14.sp,
                            fontWeight = FontWeight.Medium,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis
                        )
                        Text(
                            text = item.compactStatusLabel(isZh),
                            color = if (item.statusKind == "idle") Color(palette.textMutedArgb) else previewStatusColor(item.statusKind, palette),
                            fontSize = 10.sp,
                            lineHeight = 12.sp,
                            maxLines = 1
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun WidgetPreview4x1(
    hero: WidgetDeckItem,
    style: WidgetStyleConfig,
    palette: WidgetResolvedPalette,
    isZh: Boolean,
    rotationIndex: Int = 0,
    rotationTotal: Int = 1,
    onCycleHero: (() -> Unit)? = null
) {
    val isCompact = style.isCompact
    val cardBg by animateColorAsState(Color(palette.cardBgArgb), tween(180), label = "w41Card")
    val tileBg by animateColorAsState(Color(palette.tileBgArgb), tween(180), label = "w41Tile")
    val heroBmp = remember(hero.avatarShape, hero.avatarColor, hero.statusKind, palette.isDark, palette.cardBgArgb) {
        WidgetAvatarBitmapRenderer.render(
            shapeKey = hero.avatarShape,
            colorKey = hero.avatarColor,
            statusKind = hero.statusKind,
            sizePx = 112,
            isDark = palette.isDark,
            ringColorArgb = palette.cardBgArgb
        ).asImageBitmap()
    }

    Row(
        modifier = Modifier
            .fillMaxWidth()
            .height(if (isCompact) 76.dp else 94.dp)
            .clip(RoundedCornerShape(22.dp))
            .background(cardBg)
            .border(0.8.dp, Color(palette.borderArgb), RoundedCornerShape(22.dp))
            .padding(horizontal = if (isCompact) 10.dp else 12.dp, vertical = if (isCompact) 7.dp else 10.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp)
    ) {
        Image(
            bitmap = heroBmp,
            contentDescription = hero.name,
            modifier = Modifier.size(if (isCompact) 38.dp else 44.dp)
        )
        Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp)
            ) {
                Text(
                    text = hero.name,
                    color = Color(palette.textPrimaryArgb),
                    fontSize = if (isCompact) 14.5.sp else 15.5.sp,
                    fontWeight = FontWeight.Bold,
                    maxLines = 1
                )
                Text(
                    text = hero.displayReason(isZh),
                    color = previewStatusColor(hero.statusKind, palette),
                    fontSize = 11.5.sp,
                    fontWeight = FontWeight.Medium,
                    maxLines = 1
                )
            }
            if (style.showPreview) {
                Text(
                    text = hero.displayPreview(isZh),
                    color = Color(palette.textSecondaryArgb),
                    fontSize = 12.sp,
                    maxLines = if (isCompact) 1 else 2,
                    overflow = TextOverflow.Ellipsis
                )
            }
        }
        if (onCycleHero != null && rotationTotal >= 2) {
            WidgetPreviewRotationControl(
                rotationIndex = rotationIndex,
                rotationTotal = rotationTotal,
                palette = palette,
                onClick = onCycleHero
            )
        }
        if (style.showVoiceButton && hero.voiceEnabled) {
            Box(
                modifier = Modifier
                    .size(if (isCompact) 32.dp else 34.dp)
                    .clip(CircleShape)
                    .background(tileBg),
                contentAlignment = Alignment.Center
            ) {
                Icon(
                    imageVector = Icons.Rounded.Mic,
                    contentDescription = null,
                    tint = Color(palette.textPrimaryArgb),
                    modifier = Modifier.size(16.dp)
                )
            }
        }
    }
}

@Composable
private fun WidgetPreview2x2(
    items: List<WidgetDeckItem>,
    style: WidgetStyleConfig,
    palette: WidgetResolvedPalette,
    isZh: Boolean
) {
    val isCompact = style.isCompact
    val cardBg by animateColorAsState(Color(palette.cardBgArgb), tween(180), label = "w22Card")
    val tileBg by animateColorAsState(Color(palette.tileBgArgb), tween(180), label = "w22Tile")
    val gap = if (isCompact) 6.dp else 8.dp
    val topRow = items.take(2)
    val bottomRow = items.drop(2).take(2)

    Column(
        modifier = Modifier
            .width(172.dp)
            .height(if (isCompact) 186.dp else 212.dp)
            .clip(RoundedCornerShape(22.dp))
            .background(cardBg)
            .border(0.8.dp, Color(palette.borderArgb), RoundedCornerShape(22.dp))
            .padding(if (isCompact) 8.dp else 10.dp),
        verticalArrangement = Arrangement.spacedBy(gap)
    ) {
        listOf(topRow, bottomRow).filter { it.isNotEmpty() }.forEach { rowItems ->
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .weight(1f),
                horizontalArrangement = Arrangement.spacedBy(gap)
            ) {
                rowItems.forEach { item ->
                    val bmp = remember(item.avatarShape, item.avatarColor, item.statusKind, palette.isDark, palette.tileBgArgb) {
                        WidgetAvatarBitmapRenderer.render(
                            shapeKey = item.avatarShape,
                            colorKey = item.avatarColor,
                            statusKind = item.statusKind,
                            sizePx = 96,
                            isDark = palette.isDark,
                            ringColorArgb = palette.tileBgArgb
                        ).asImageBitmap()
                    }
                    Column(
                        modifier = Modifier
                            .weight(1f)
                            .fillMaxHeight()
                            .clip(RoundedCornerShape(if (isCompact) 14.dp else 16.dp))
                            .background(tileBg)
                            .padding(horizontal = 4.dp, vertical = if (isCompact) 4.dp else 6.dp),
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.Center
                    ) {
                        Image(
                            bitmap = bmp,
                            contentDescription = item.name,
                            modifier = Modifier.size(if (isCompact) 32.dp else 38.dp)
                        )
                        Spacer(Modifier.height(if (isCompact) 2.dp else 4.dp))
                        Text(
                            text = item.name,
                            color = Color(palette.textPrimaryArgb),
                            fontSize = if (isCompact) 12.sp else 12.5.sp,
                            fontWeight = FontWeight.Medium,
                            maxLines = 1
                        )
                        Text(
                            text = item.compactStatusLabel(isZh),
                            color = if (item.statusKind == "idle") Color(palette.textMutedArgb) else previewStatusColor(item.statusKind, palette),
                            fontSize = 10.sp,
                            maxLines = 1
                        )
                    }
                }
                if (rowItems.size == 1) Spacer(Modifier.weight(1f))
            }
        }
    }
}

private fun previewStatusColor(statusKind: String, palette: WidgetResolvedPalette): Color = when (statusKind) {
    "pending" -> Color(palette.pendingArgb)
    "running" -> Color(palette.runningArgb)
    "unread" -> Color(palette.unreadArgb)
    else -> Color(palette.textMutedArgb)
}
