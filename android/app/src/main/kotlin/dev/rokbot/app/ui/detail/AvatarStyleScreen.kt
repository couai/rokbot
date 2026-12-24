package dev.rokbot.app.ui.detail

import android.widget.Toast
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.ArrowBack
import androidx.compose.material.icons.rounded.Check
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.rokbot.app.data.repo.ChatRepository
import dev.rokbot.app.ui.components.*
import dev.rokbot.app.ui.theme.AvatarHelpers
import dev.rokbot.app.ui.theme.LocalIsChinese
import dev.rokbot.app.ui.theme.RokBotPalette
import dev.rokbot.app.ui.theme.tr
import dev.rokbot.design.tokens.BotAvatarStyle
import dev.rokbot.design.tokens.RokBotRadius
import dev.rokbot.design.tokens.RokBotSize
import kotlinx.coroutines.launch

/**
 * Global Default Bot Icon Style screen (Settings -> "Bot Icon Style").
 * Also supports direct per-Bot deep links (`agentId != null`) with canonical named color IDs,
 * unified shape normalization, and single-write persistence (no duplicate network calls).
 */
@Composable
fun AvatarStyleScreen(
    repository: ChatRepository,
    agentId: String? = null,
    onBack: () -> Unit
) {
    val state by repository.homeState.collectAsState()
    val colors = RokBotPalette
    val isZh = LocalIsChinese.current
    val context = LocalContext.current
    val scope = rememberCoroutineScope()

    val targetAgent = remember(state.agents, agentId) {
        agentId?.let { id -> state.agents.find { it.id == id } }
    }
    val hasCustomPhoto = remember(targetAgent?.avatarUrl, targetAgent?.avatarDataUrl) {
        !targetAgent?.avatarUrl.isNullOrBlank() || !targetAgent?.avatarDataUrl.isNullOrBlank()
    }

    var selectedStyle by remember(state.avatarStyle, targetAgent?.avatarStyle) {
        mutableStateOf(
            BotAvatarStyle.fromId(
                targetAgent?.avatarStyle?.takeIf { it.isNotBlank() } ?: state.avatarStyle
            )
        )
    }
    var selectedShape by remember(targetAgent?.avatarShape) {
        mutableStateOf(normalizeShapeKey(targetAgent?.avatarShape))
    }
    var selectedColorId by remember(targetAgent?.avatarColor, targetAgent?.id) {
        mutableStateOf(
            AvatarHelpers.canonicalColorId(targetAgent?.avatarColor)
                ?: AvatarHelpers.canonicalColorId(
                    colorToProfileHex(AvatarHelpers.colorFor(agentId ?: "rokbot"))
                )
                ?: "blue"
        )
    }

    val selectedSwatch = remember(selectedColorId) {
        AvatarHelpers.swatchFor(selectedColorId) ?: AvatarHelpers.corePalette.first()
    }
    val selectedColor = if (colors.isDark) selectedSwatch.darkColor else selectedSwatch.color

    val haptics = rememberRokBotHaptics()

    /**
     * Single-write per-Bot appearance persistence (no duplicate `patchAgentAppearance` calls).
     * Clears any masking custom photo when the user explicitly selects an organic style/shape/color.
     */
    fun persistAppearance(style: BotAvatarStyle, shape: String, colorId: String, revert: () -> Unit) {
        val id = agentId ?: return
        scope.launch {
            val result = runCatching {
                repository.api.patchAgentAppearance(
                    id = id,
                    avatarStyle = style.id,
                    avatarShape = shape,
                    avatarColor = colorId
                ) ?: error(if (isZh) "Host 未接受修改" else "Host rejected the change")
                if (hasCustomPhoto) {
                    runCatching { repository.api.setAgentAvatarBytes(id, "") }
                }
            }
            result.onSuccess {
                haptics.confirm()
                runCatching {
                    repository.updateAgentAppearance(
                        agentId = id,
                        avatarStyle = style.id,
                        avatarShape = shape,
                        avatarColor = colorId,
                        clearCustomAvatar = hasCustomPhoto,
                        skipNetwork = true
                    )
                }
            }.onFailure { err ->
                haptics.reject()
                revert()
                Toast.makeText(
                    context,
                    (if (isZh) "外观保存失败: " else "Couldn't save appearance: ") + (err.message ?: ""),
                    Toast.LENGTH_LONG
                ).show()
            }
        }
    }

    val previewShapes = remember {
        listOf(
            "blob" to (AvatarHelpers.swatchFor("blue")?.color ?: Color(0xFF1084FE)),
            "cloud" to (AvatarHelpers.swatchFor("violet")?.color ?: Color(0xFF9159FE)),
            "hex" to (AvatarHelpers.swatchFor("orange")?.color ?: Color(0xFFFF6700)),
            "heart" to (AvatarHelpers.swatchFor("magenta")?.color ?: Color(0xFFFF309B))
        )
    }

    Scaffold(containerColor = colors.bgPaper) { innerPadding ->
        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(innerPadding)
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 16.dp)
        ) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(vertical = 10.dp),
                verticalAlignment = Alignment.CenterVertically
            ) {
                CircleIconButton(
                    icon = Icons.AutoMirrored.Rounded.ArrowBack,
                    contentDescription = tr("返回", "Back"),
                    onClick = onBack
                )
                Spacer(Modifier.width(12.dp))
                Text(
                    text = if (targetAgent != null) {
                        "${targetAgent.name} · ${tr("外观样式", "Appearance")}"
                    } else {
                        tr("Bot 图标样式", "Bot Icon Style")
                    },
                    color = colors.textPrimary,
                    fontSize = 19.sp,
                    fontWeight = FontWeight.Bold
                )
            }

            Spacer(Modifier.height(6.dp))

            // Elevated live animated preview stage: 4-shape showcase for Global Settings, single hero for per-Bot
            Surface(
                shape = RoundedCornerShape(RokBotRadius.card),
                color = colors.bgCard,
                border = BorderStroke(RokBotSize.border, colors.border),
                modifier = Modifier.fillMaxWidth()
            ) {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 16.dp, vertical = 20.dp),
                    horizontalAlignment = Alignment.CenterHorizontally
                ) {
                    if (targetAgent != null) {
                        RokBotLivingAvatar(
                            id = "stage_bot_${targetAgent.id}",
                            style = selectedStyle,
                            shapeKey = selectedShape,
                            baseColor = selectedColor,
                            size = 88.dp,
                            isActive = true
                        )
                    } else {
                        Row(
                            horizontalArrangement = Arrangement.spacedBy(16.dp),
                            verticalAlignment = Alignment.CenterVertically
                        ) {
                            previewShapes.forEachIndexed { idx, (shapeKey, shapeColor) ->
                                RokBotLivingAvatar(
                                    id = "stage_${selectedStyle.id}_$shapeKey",
                                    style = selectedStyle,
                                    shapeKey = shapeKey,
                                    baseColor = shapeColor,
                                    size = 54.dp,
                                    isActive = idx == 0
                                )
                            }
                        }
                    }

                    Spacer(Modifier.height(14.dp))
                    Text(
                        text = if (isZh) selectedStyle.nameZh else selectedStyle.nameEn,
                        color = colors.textPrimary,
                        fontSize = 18.sp,
                        fontWeight = FontWeight.Bold
                    )
                    Spacer(Modifier.height(4.dp))
                    Text(
                        text = if (isZh) selectedStyle.subtitleZh else selectedStyle.subtitleEn,
                        color = colors.textSecondary,
                        fontSize = 13.sp,
                        textAlign = TextAlign.Center
                    )
                }
            }

            SectionLabel(tr("样式", "Style"))

            InsetGroup {
                BotAvatarStyle.all.forEachIndexed { idx, item ->
                    if (idx > 0) InsetDivider()
                    val isSelected = item == selectedStyle
                    val rowPreviewShape = when (item) {
                        BotAvatarStyle.orb -> "blob"
                        BotAvatarStyle.chassis -> "blob"
                        BotAvatarStyle.antenna -> "cloud"
                        BotAvatarStyle.visor -> "hex"
                        BotAvatarStyle.pixel -> "star"
                        BotAvatarStyle.official -> "blob"
                    }
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .defaultMinSize(minHeight = 68.dp)
                            .clickable {
                                val previous = selectedStyle
                                selectedStyle = item
                                if (agentId == null) {
                                    repository.setAvatarStyle(item.id)
                                    haptics.confirm()
                                    Toast.makeText(
                                        context,
                                        (if (isZh) "已应用：" else "Applied: ") + (if (isZh) item.nameZh else item.nameEn),
                                        Toast.LENGTH_SHORT
                                    ).show()
                                } else {
                                    haptics.tick()
                                    persistAppearance(item, selectedShape, selectedColorId) { selectedStyle = previous }
                                }
                            }
                            .padding(horizontal = 16.dp, vertical = 10.dp),
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        RokBotLivingAvatar(
                            id = "picker_${item.id}",
                            style = item,
                            shapeKey = rowPreviewShape,
                            baseColor = item.accent,
                            size = 42.dp,
                            isActive = isSelected
                        )
                        Spacer(Modifier.width(14.dp))
                        Column(modifier = Modifier.weight(1f)) {
                            Row(verticalAlignment = Alignment.CenterVertically) {
                                Text(
                                    text = if (isZh) item.nameZh else item.nameEn,
                                    color = colors.textPrimary,
                                    fontSize = 16.sp,
                                    fontWeight = FontWeight.Medium
                                )
                                if (item.isDefault) {
                                    Spacer(Modifier.width(6.dp))
                                    Surface(
                                        shape = RoundedCornerShape(8.dp),
                                        color = colors.bgSurface2
                                    ) {
                                        Text(
                                            text = tr("默认", "Default"),
                                            color = colors.textSecondary,
                                            fontSize = 11.sp,
                                            fontWeight = FontWeight.SemiBold,
                                            modifier = Modifier.padding(horizontal = 6.dp, vertical = 2.dp)
                                        )
                                    }
                                }
                            }
                            Spacer(Modifier.height(2.dp))
                            Text(
                                text = if (isZh) item.subtitleZh else item.subtitleEn,
                                color = colors.textSecondary,
                                fontSize = 13.sp
                            )
                        }
                        if (isSelected) {
                            Icon(
                                imageVector = Icons.Rounded.Check,
                                contentDescription = tr("已选", "Selected"),
                                tint = colors.accent,
                                modifier = Modifier.size(20.dp)
                            )
                        }
                    }
                }
            }

            if (agentId != null && targetAgent?.isGroup != true) {
                SectionLabel(tr("轮廓与配色", "Shape & Accent"))
                InsetGroup {
                    Column(modifier = Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(14.dp)) {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.SpaceBetween
                        ) {
                            BOT_PROFILE_SHAPES.forEach { (key, labels) ->
                                val active = selectedShape == key
                                Column(
                                    horizontalAlignment = Alignment.CenterHorizontally,
                                    modifier = Modifier
                                        .clip(RoundedCornerShape(12.dp))
                                        .clickable {
                                            val previous = selectedShape
                                            selectedShape = key
                                            haptics.tick()
                                            persistAppearance(selectedStyle, key, selectedColorId) { selectedShape = previous }
                                        }
                                        .padding(6.dp)
                                ) {
                                    Box(
                                        modifier = Modifier
                                            .size(40.dp)
                                            .clip(CircleShape)
                                            .background(if (active) colors.bgSurface2 else Color.Transparent)
                                            .then(
                                                if (active) Modifier.border(1.5.dp, colors.accent, CircleShape) else Modifier
                                            ),
                                        contentAlignment = Alignment.Center
                                    ) {
                                        RokBotLivingAvatar(
                                            id = "shape_$key",
                                            style = selectedStyle,
                                            shapeKey = key,
                                            baseColor = selectedColor,
                                            size = 32.dp
                                        )
                                    }
                                    Spacer(Modifier.height(4.dp))
                                    Text(
                                        text = tr(labels.first, labels.second),
                                        color = if (active) colors.textPrimary else colors.textMuted,
                                        fontSize = 11.sp,
                                        fontWeight = if (active) FontWeight.SemiBold else FontWeight.Normal
                                    )
                                }
                            }
                        }

                        HorizontalDivider(thickness = RokBotSize.divider, color = colors.border)

                        // Canonical 7 core named swatches from AvatarHelpers (zero Tailwind hex mismatch)
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.SpaceEvenly,
                            verticalAlignment = Alignment.CenterVertically
                        ) {
                            AvatarHelpers.corePalette.forEach { swatch ->
                                val fill = if (colors.isDark) swatch.darkColor else swatch.color
                                val isColorPicked = selectedColorId == swatch.id
                                val checkTint = if (fill.luminance() > 0.65f) Color.Black else Color.White
                                val swatchDesc = tr(swatch.labelZh, swatch.labelEn)
                                Box(
                                    modifier = Modifier
                                        .size(44.dp)
                                        .clip(CircleShape)
                                        .clickable {
                                            val previous = selectedColorId
                                            selectedColorId = swatch.id
                                            haptics.tick()
                                            persistAppearance(selectedStyle, selectedShape, swatch.id) { selectedColorId = previous }
                                        }
                                        .semantics { contentDescription = swatchDesc },
                                    contentAlignment = Alignment.Center
                                ) {
                                    if (isColorPicked) {
                                        Box(
                                            modifier = Modifier
                                                .size(38.dp)
                                                .border(2.dp, colors.textMuted.copy(alpha = 0.72f), CircleShape)
                                        )
                                    }
                                    Box(
                                        modifier = Modifier
                                            .size(28.dp)
                                            .clip(CircleShape)
                                            .background(fill),
                                        contentAlignment = Alignment.Center
                                    ) {
                                        if (isColorPicked) {
                                            Icon(
                                                imageVector = Icons.Rounded.Check,
                                                contentDescription = null,
                                                tint = checkTint,
                                                modifier = Modifier.size(15.dp)
                                            )
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }

            Spacer(Modifier.height(10.dp))
            Text(
                text = if (targetAgent != null) {
                    tr(
                        "仅作用于「${targetAgent.name}」的灵动图标外观。若此 Bot 曾设置自定义照片，切换灵动外观后将恢复显示有机形象。",
                        "Applies to \"${targetAgent.name}\" only. Selecting an organic look replaces any custom uploaded photo."
                    )
                } else {
                    tr(
                        "作用于 App 内所有未单独定制的 Bot 图标：Bot 列表、对话页、Bot 详情、搜索与通知。默认采用「流体光球」样式，也可随时切换为 Grok Bot 样式。",
                        "Applies as the default across Bot list, chats, Bot detail, search, and notifications. Defaults to Fluid Orb, or switch to Grok Bot Style anytime."
                    )
                },
                color = colors.textMuted,
                fontSize = 12.sp,
                lineHeight = 17.sp,
                modifier = Modifier.padding(horizontal = 4.dp)
            )
            Spacer(Modifier.height(28.dp))
        }
    }
}
