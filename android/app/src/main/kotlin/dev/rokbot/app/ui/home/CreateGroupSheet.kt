package dev.rokbot.app.ui.home

import android.view.WindowManager
import android.widget.Toast
import androidx.activity.compose.BackHandler
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInHorizontally
import androidx.compose.animation.slideOutHorizontally
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.ArrowBack
import androidx.compose.material.icons.rounded.Check
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.Groups
import androidx.compose.material.icons.rounded.Search
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.DialogWindowProvider
import dev.rokbot.app.data.model.AgentSummary
import dev.rokbot.app.data.repo.ChatRepository
import dev.rokbot.app.ui.components.AgentAvatar
import dev.rokbot.app.ui.components.LocalAvatarStyle
import dev.rokbot.app.ui.components.RokBotLivingAvatar
import dev.rokbot.app.ui.components.normalizeShapeKey
import dev.rokbot.app.ui.components.rememberRokBotHaptics
import dev.rokbot.app.ui.theme.AvatarHelpers
import dev.rokbot.app.ui.theme.LocalIsChinese
import dev.rokbot.app.ui.theme.RokBotPalette
import dev.rokbot.app.ui.theme.tr
import dev.rokbot.design.tokens.BotAvatarStyle
import dev.rokbot.design.tokens.RokBotRadius
import dev.rokbot.design.tokens.RokBotSize
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

private const val GROUP_MIN_MEMBERS = 2
private const val GROUP_MAX_MEMBERS = 6

/** Exact Cleanroom 1.31.0 GroupAvatarGeometry ratios for overlapping group avatars. */
internal object GroupAvatarGeometry {
    const val RATIO_2_UP = 0.68f
    const val RATIO_3_UP = 0.58f
    const val RATIO_4_UP = 0.5628f

    fun cutoutDp(frameDp: Dp): Dp = (2f * (frameDp.value / 36f)).dp

    fun itemDiameter(frameDp: Dp, memberCount: Int): Dp = when {
        memberCount <= 1 -> frameDp * 0.84f
        memberCount == 2 -> frameDp * RATIO_2_UP
        memberCount == 3 -> frameDp * RATIO_3_UP
        else -> frameDp * RATIO_4_UP
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun CreateGroupSheet(
    repository: ChatRepository,
    agents: List<AgentSummary>,
    gatewayUrl: String?,
    onDismiss: () -> Unit,
    onCreated: (groupId: String) -> Unit
) {
    val colors = RokBotPalette
    val isZh = LocalIsChinese.current
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val haptics = rememberRokBotHaptics()
    val focusManager = LocalFocusManager.current
    val candidates = remember(agents) { agents.filter { !it.isGroup && it.id.isNotBlank() } }
    var step by remember { mutableIntStateOf(1) } // 1 = member picker, 2 = preview + name
    var memberQuery by remember { mutableStateOf("") }
    var name by remember { mutableStateOf("") }
    val selectedIds = remember { mutableStateListOf<String>() }
    var creating by remember { mutableStateOf(false) }
    val sheetState = rememberModalBottomSheetState(
        skipPartiallyExpanded = true,
        confirmValueChange = { !creating }
    )

    val selectedAgents = remember(selectedIds.toList(), candidates) {
        selectedIds.mapNotNull { id -> candidates.find { it.id == id } }
    }
    val filteredCandidates = remember(candidates, memberQuery) {
        val q = memberQuery.trim().lowercase()
        if (q.isEmpty()) candidates
        else candidates.filter {
            it.name.lowercase().contains(q) ||
                it.title.lowercase().contains(q) ||
                it.id.lowercase().contains(q)
        }
    }
    val autoName = selectedAgents.take(3).joinToString(if (isZh) "、" else ", ") { it.name.ifBlank { it.id } }
    val canProceed = selectedIds.size in GROUP_MIN_MEMBERS..GROUP_MAX_MEMBERS && !creating

    fun submitGroup() {
        if (!canProceed) return
        creating = true
        haptics.tick()
        focusManager.clearFocus()
        val members = selectedIds.toList()
        scope.launch {
            runCatching {
                repository.createGroup(name.trim().ifBlank { null }, members)
            }.onSuccess { created ->
                haptics.confirm()
                creating = false
                val label = created.name.ifBlank { autoName.ifBlank { created.id } }
                Toast.makeText(
                    context,
                    if (isZh) "已创建群组「$label」" else "Created group \"$label\"",
                    Toast.LENGTH_SHORT
                ).show()
                onCreated(created.id)
            }.onFailure { err ->
                creating = false
                haptics.reject()
                Toast.makeText(
                    context,
                    (if (isZh) "创建群组失败：" else "Failed to create group: ") + (err.message ?: "unknown"),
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
        shape = RoundedCornerShape(topStart = RokBotRadius.sheet, topEnd = RokBotRadius.sheet)
    ) {
        BackHandler(enabled = creating) { /* Lock dismiss while creating */ }
        val dialogView = LocalView.current
        DisposableEffect(dialogView) {
            (dialogView.parent as? DialogWindowProvider)?.window?.let { w ->
                @Suppress("DEPRECATION")
                w.setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE)
            }
            onDispose {}
        }

        if (step == 2) {
            BackHandler(enabled = !creating) { step = 1 }
        }

        Column(
            modifier = Modifier
                .fillMaxWidth()
                .fillMaxHeight(0.95f)
                .windowInsetsPadding(WindowInsets.navigationBars.union(WindowInsets.ime))
        ) {
            // Top bar: Step 1 -> Title + Close; Step 2 -> "<" Back + Title + Close
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 16.dp, vertical = 14.dp)
            ) {
                if (step == 2) {
                    IconButton(
                        onClick = { if (!creating) step = 1 },
                        enabled = !creating,
                        modifier = Modifier
                            .align(Alignment.CenterStart)
                            .size(34.dp)
                            .clip(CircleShape)
                            .background(colors.bgSurface2)
                    ) {
                        Icon(
                            imageVector = Icons.AutoMirrored.Rounded.ArrowBack,
                            contentDescription = tr("返回", "Back"),
                            tint = colors.textPrimary,
                            modifier = Modifier.size(18.dp)
                        )
                    }
                }
                Text(
                    text = tr("新建群组", "New Group"),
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

            AnimatedContent(
                targetState = step,
                transitionSpec = {
                    val dir = if (targetState > initialState) 1 else -1
                    (slideInHorizontally { dir * it / 3 } + fadeIn()) togetherWith
                        (slideOutHorizontally { -dir * it / 3 } + fadeOut())
                },
                modifier = Modifier
                    .weight(1f)
                    .fillMaxWidth(),
                label = "create_group_step"
            ) { currentStep ->
                if (currentStep == 1) {
                    // Step 1: Searchable member picker (min=2, max=6)
                    Column(
                        modifier = Modifier
                            .fillMaxSize()
                            .padding(horizontal = 16.dp)
                    ) {
                        OutlinedTextField(
                            value = memberQuery,
                            onValueChange = { memberQuery = it },
                            placeholder = { Text(tr("搜索 Bot…", "Search Bots…")) },
                            leadingIcon = { Icon(Icons.Rounded.Search, contentDescription = null) },
                            trailingIcon = {
                                if (memberQuery.isNotEmpty()) {
                                    IconButton(onClick = {
                                        haptics.tick()
                                        memberQuery = ""
                                    }) {
                                        Icon(Icons.Rounded.Close, contentDescription = tr("清除", "Clear"))
                                    }
                                }
                            },
                            singleLine = true,
                            keyboardOptions = KeyboardOptions(
                                autoCorrectEnabled = false,
                                imeAction = ImeAction.Search
                            ),
                            shape = RoundedCornerShape(RokBotRadius.pill),
                            modifier = Modifier.fillMaxWidth()
                        )

                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(horizontal = 4.dp, vertical = 10.dp),
                            verticalAlignment = Alignment.CenterVertically
                        ) {
                            Text(
                                text = tr("选择成员", "Select members"),
                                color = colors.textSecondary,
                                fontSize = 13.sp,
                                fontWeight = FontWeight.SemiBold,
                                modifier = Modifier.weight(1f)
                            )
                            Text(
                                text = tr(
                                    "${selectedIds.size} / $GROUP_MAX_MEMBERS（至少 $GROUP_MIN_MEMBERS 个）",
                                    "${selectedIds.size} / $GROUP_MAX_MEMBERS (min $GROUP_MIN_MEMBERS)"
                                ),
                                color = if (selectedIds.size < GROUP_MIN_MEMBERS) colors.textMuted else colors.success,
                                fontSize = 12.sp,
                                fontWeight = FontWeight.Medium
                            )
                        }

                        if (candidates.size < GROUP_MIN_MEMBERS) {
                            Box(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .weight(1f),
                                contentAlignment = Alignment.Center
                            ) {
                                Text(
                                    text = tr("至少需要 2 个 Bot 才能创建群组，请先新建 Bot。", "You need at least 2 Bots to create a group. Create a Bot first."),
                                    color = colors.textMuted,
                                    fontSize = 14.sp,
                                    textAlign = TextAlign.Center
                                )
                            }
                        } else {
                            Surface(
                                shape = RoundedCornerShape(RokBotRadius.card),
                                color = colors.bgCard,
                                border = BorderStroke(RokBotSize.border, colors.border),
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .weight(1f)
                            ) {
                                if (filteredCandidates.isEmpty()) {
                                    Box(modifier = Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                                        Text(tr("没有匹配的 Bot", "No matching Bots"), color = colors.textMuted, fontSize = 14.sp)
                                    }
                                } else {
                                    LazyColumn {
                                        items(filteredCandidates, key = { it.id }) { agent ->
                                            val selected = agent.id in selectedIds
                                            val atLimit = !selected && selectedIds.size >= GROUP_MAX_MEMBERS
                                            Row(
                                                modifier = Modifier
                                                    .fillMaxWidth()
                                                    .clickable(enabled = !creating) {
                                                        if (selected) {
                                                            haptics.tick()
                                                            selectedIds.remove(agent.id)
                                                        } else if (atLimit) {
                                                            haptics.reject()
                                                            Toast.makeText(
                                                                context,
                                                                if (isZh) "群组最多 $GROUP_MAX_MEMBERS 个 Bot" else "A group can have at most $GROUP_MAX_MEMBERS Bots",
                                                                Toast.LENGTH_SHORT
                                                            ).show()
                                                        } else {
                                                            haptics.tick()
                                                            selectedIds.add(agent.id)
                                                        }
                                                    }
                                                    .padding(horizontal = 14.dp, vertical = 11.dp),
                                                verticalAlignment = Alignment.CenterVertically
                                            ) {
                                                AgentAvatar(
                                                    agent = agent,
                                                    allAgents = agents,
                                                    gatewayUrl = gatewayUrl,
                                                    size = 42.dp,
                                                    dimmed = atLimit
                                                )
                                                Spacer(Modifier.width(12.dp))
                                                Column(modifier = Modifier.weight(1f)) {
                                                    Text(
                                                        text = agent.name.ifBlank { agent.id },
                                                        color = if (atLimit) colors.textMuted else colors.textPrimary,
                                                        fontSize = 15.5.sp,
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
                                                SelectionDot(selected = selected)
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                } else {
                    // Step 2: 96.dp live overlapping ChannelAvatarPreview + auto-focused centered 22.sp NameField
                    val nameFocusRequester = remember { FocusRequester() }
                    LaunchedEffect(Unit) {
                        delay(160L)
                        runCatching { nameFocusRequester.requestFocus() }
                    }

                    Column(
                        modifier = Modifier
                            .fillMaxSize()
                            .padding(horizontal = 24.dp),
                        horizontalAlignment = Alignment.CenterHorizontally
                    ) {
                        Spacer(Modifier.height(28.dp))
                        ChannelAvatarPreview(
                            members = selectedAgents,
                            size = 96.dp,
                            cutoutColor = colors.bgHeader
                        )
                        Spacer(Modifier.height(20.dp))

                        // Auto-focused centered 22.sp semibold NameField
                        Box(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(horizontal = 12.dp, vertical = 6.dp),
                            contentAlignment = Alignment.Center
                        ) {
                            if (name.isEmpty()) {
                                Text(
                                    text = autoName.ifBlank { tr("群组名称", "Group name") },
                                    color = colors.textMuted,
                                    fontSize = 22.sp,
                                    fontWeight = FontWeight.SemiBold,
                                    textAlign = TextAlign.Center,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis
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
                                    onDone = { if (canProceed) submitGroup() else focusManager.clearFocus() }
                                ),
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .focusRequester(nameFocusRequester)
                            )
                        }

                        Spacer(Modifier.height(8.dp))
                        Text(
                            text = tr(
                                "${selectedAgents.size} 位成员 · ${selectedAgents.joinToString("、") { it.name.ifBlank { it.id } }}",
                                "${selectedAgents.size} members · ${selectedAgents.joinToString(", ") { it.name.ifBlank { it.id } }}"
                            ),
                            color = colors.textSecondary,
                            fontSize = 13.sp,
                            textAlign = TextAlign.Center,
                            maxLines = 2,
                            overflow = TextOverflow.Ellipsis
                        )
                    }
                }
            }

            // Sticky 48.dp footer button ("Next" on Step 1, "Create" on Step 2)
            Surface(
                color = colors.bgHeader,
                modifier = Modifier.fillMaxWidth()
            ) {
                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 18.dp, vertical = 12.dp)
                ) {
                    if (step == 1) {
                        Button(
                            onClick = {
                                haptics.tick()
                                step = 2
                            },
                            enabled = canProceed,
                            shape = RoundedCornerShape(RokBotRadius.pill),
                            colors = ButtonDefaults.buttonColors(
                                containerColor = colors.accent,
                                contentColor = colors.accentText
                            ),
                            modifier = Modifier
                                .fillMaxWidth()
                                .height(48.dp)
                        ) {
                            Text(tr("下一步", "Next"), fontWeight = FontWeight.SemiBold, fontSize = 16.sp)
                        }
                    } else {
                        val hasCustomName = name.trim().isNotEmpty()
                        val ctaBg by animateColorAsState(
                            targetValue = if (hasCustomName) colors.accent else colors.bgSurface2,
                            label = "group_cta_bg"
                        )
                        val ctaFg by animateColorAsState(
                            targetValue = if (hasCustomName) colors.accentText else colors.textPrimary,
                            label = "group_cta_fg"
                        )
                        Button(
                            onClick = { submitGroup() },
                            enabled = canProceed,
                            shape = RoundedCornerShape(RokBotRadius.pill),
                            colors = ButtonDefaults.buttonColors(
                                containerColor = ctaBg,
                                contentColor = ctaFg
                            ),
                            modifier = Modifier
                                .fillMaxWidth()
                                .height(48.dp)
                        ) {
                            if (creating) {
                                CircularProgressIndicator(
                                    color = ctaFg,
                                    strokeWidth = 2.dp,
                                    modifier = Modifier.size(18.dp)
                                )
                                Spacer(Modifier.width(10.dp))
                                Text(tr("创建中…", "Creating…"), fontWeight = FontWeight.SemiBold, fontSize = 16.sp)
                            } else {
                                Text(
                                    text = if (hasCustomName) tr("创建", "Create") else tr("跳过", "Skip"),
                                    fontWeight = FontWeight.SemiBold,
                                    fontSize = 16.sp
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
private fun SelectionDot(selected: Boolean) {
    val colors = RokBotPalette
    Box(
        modifier = Modifier
            .size(24.dp)
            .clip(CircleShape)
            .background(if (selected) colors.blueAccent else colors.bgSurface2),
        contentAlignment = Alignment.Center
    ) {
        if (selected) {
            Icon(Icons.Rounded.Check, contentDescription = null, tint = Color.White, modifier = Modifier.size(16.dp))
        }
    }
}

/**
 * 96.dp live overlapping ChannelAvatarPreview using exact GroupAvatarGeometry:
 * 2-up = 0.68, 3-up = 0.58, 4-up = 0.5628, +N overflow, cutout = 2*(F/36).
 */
@Composable
internal fun ChannelAvatarPreview(
    members: List<AgentSummary>,
    size: Dp = 96.dp,
    cutoutColor: Color = RokBotPalette.bgHeader
) {
    val colors = RokBotPalette
    val globalStyle = LocalAvatarStyle.current
    val count = members.size
    val cutout = GroupAvatarGeometry.cutoutDp(size)
    val itemDia = GroupAvatarGeometry.itemDiameter(size, count)

    Box(
        modifier = Modifier.size(size),
        contentAlignment = Alignment.Center
    ) {
        when {
            count == 0 -> {
                Box(
                    modifier = Modifier
                        .size(size)
                        .clip(CircleShape)
                        .background(colors.bgSurface2),
                    contentAlignment = Alignment.Center
                ) {
                    Icon(
                        Icons.Rounded.Groups,
                        contentDescription = null,
                        tint = colors.textMuted,
                        modifier = Modifier.size(size * 0.45f)
                    )
                }
            }
            count == 1 -> {
                OverlappingMemberOrb(members[0], globalStyle, itemDia, cutout, cutoutColor)
            }
            count == 2 -> {
                val shift = (size - itemDia)
                Box(modifier = Modifier.size(size)) {
                    Box(modifier = Modifier.offset(x = 0.dp, y = 0.dp)) {
                        OverlappingMemberOrb(members[0], globalStyle, itemDia, cutout, cutoutColor)
                    }
                    Box(modifier = Modifier.offset(x = shift, y = shift)) {
                        OverlappingMemberOrb(members[1], globalStyle, itemDia, cutout, cutoutColor)
                    }
                }
            }
            count == 3 -> {
                val side = size - itemDia
                Box(modifier = Modifier.size(size)) {
                    Box(modifier = Modifier.offset(x = side / 2f, y = 0.dp)) {
                        OverlappingMemberOrb(members[0], globalStyle, itemDia, cutout, cutoutColor)
                    }
                    Box(modifier = Modifier.offset(x = 0.dp, y = side)) {
                        OverlappingMemberOrb(members[1], globalStyle, itemDia, cutout, cutoutColor)
                    }
                    Box(modifier = Modifier.offset(x = side, y = side)) {
                        OverlappingMemberOrb(members[2], globalStyle, itemDia, cutout, cutoutColor)
                    }
                }
            }
            else -> {
                val side = size - itemDia
                val overflow = count - 3
                val positions = listOf(
                    0.dp to 0.dp,
                    side to 0.dp,
                    0.dp to side,
                    side to side
                )
                Box(modifier = Modifier.size(size)) {
                    if (count == 4) {
                        members.take(4).forEachIndexed { idx, m ->
                            val (ox, oy) = positions[idx]
                            Box(modifier = Modifier.offset(x = ox, y = oy)) {
                                OverlappingMemberOrb(m, globalStyle, itemDia, cutout, cutoutColor)
                            }
                        }
                    } else {
                        members.take(3).forEachIndexed { idx, m ->
                            val (ox, oy) = positions[idx]
                            Box(modifier = Modifier.offset(x = ox, y = oy)) {
                                OverlappingMemberOrb(m, globalStyle, itemDia, cutout, cutoutColor)
                            }
                        }
                        // 4th slot: +N badge
                        Box(
                            modifier = Modifier
                                .offset(x = side, y = side)
                                .size(itemDia)
                                .clip(CircleShape)
                                .background(cutoutColor)
                                .padding(cutout)
                                .clip(CircleShape)
                                .background(colors.bgSurface2)
                                .border(1.dp, colors.border, CircleShape),
                            contentAlignment = Alignment.Center
                        ) {
                            Text(
                                text = "+$overflow",
                                color = colors.textPrimary,
                                fontSize = (itemDia.value * 0.34f).sp,
                                fontWeight = FontWeight.Bold
                            )
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun OverlappingMemberOrb(
    agent: AgentSummary,
    globalStyle: BotAvatarStyle,
    diameter: Dp,
    cutout: Dp,
    cutoutColor: Color
) {
    val style = BotAvatarStyle.fromId(agent.avatarStyle?.takeIf { it.isNotBlank() } ?: globalStyle.id)
    val color = remember(agent.id, agent.avatarColor) { previewAgentColor(agent) }
    val shape = remember(agent.id, agent.avatarShape) { previewShapeKey(agent) }
    Box(
        modifier = Modifier
            .size(diameter)
            .clip(CircleShape)
            .background(cutoutColor)
            .padding(cutout),
        contentAlignment = Alignment.Center
    ) {
        RokBotLivingAvatar(
            id = agent.id,
            style = style,
            shapeKey = shape,
            baseColor = color,
            size = (diameter - cutout * 2).coerceAtLeast(12.dp)
        )
    }
}

@Composable
internal fun GroupLivePreview(members: List<AgentSummary>, size: Dp) {
    ChannelAvatarPreview(members = members, size = size)
}

internal fun previewAgentColor(agent: AgentSummary): Color {
    return AvatarHelpers.parseColor(agent.avatarColor) ?: AvatarHelpers.colorFor(agent.id)
}

internal fun previewShapeKey(agent: AgentSummary): String {
    val clean = agent.avatarShape.trim().lowercase()
    if (clean.isNotEmpty()) return normalizeShapeKey(clean)
    val shapes = listOf("blob", "cloud", "hex", "heart")
    return shapes[kotlin.math.abs(agent.id.hashCode()) % shapes.size]
}
