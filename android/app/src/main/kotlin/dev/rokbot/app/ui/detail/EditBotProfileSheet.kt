package dev.rokbot.app.ui.detail

import android.view.WindowManager
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.relocation.BringIntoViewRequester
import androidx.compose.foundation.relocation.bringIntoViewRequester
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.ArrowBack
import androidx.compose.material.icons.rounded.Check
import androidx.compose.material.icons.rounded.Edit
import androidx.compose.material.icons.rounded.EditNote
import androidx.compose.material.icons.rounded.UnfoldMore
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.onFocusEvent
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.compose.ui.window.DialogWindowProvider
import dev.rokbot.app.data.model.AgentSummary
import dev.rokbot.app.data.model.VoiceOptionsResponse
import dev.rokbot.app.data.model.VoicePreference
import dev.rokbot.app.data.repo.ChatRepository
import dev.rokbot.app.ui.components.*
import dev.rokbot.app.ui.theme.AvatarHelpers
import dev.rokbot.app.ui.theme.LocalIsChinese
import dev.rokbot.app.ui.theme.RokBotPalette
import dev.rokbot.app.ui.theme.tr
import dev.rokbot.design.tokens.RokBotPad
import dev.rokbot.design.tokens.RokBotRadius
import dev.rokbot.design.tokens.RokBotSize
import dev.rokbot.design.tokens.RokBotType
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/** Organic Bot silhouettes, shared 1:1 with iOS/Web (canonical id `tile`; legacy `square` still reads as Tile). */
internal val BOT_PROFILE_SHAPES: List<Pair<String, Pair<String, String>>> = listOf(
    "blob" to ("流体球" to "Blob"),
    "cloud" to ("云朵" to "Cloud"),
    "hex" to ("六边形" to "Hex"),
    "heart" to ("心形" to "Heart"),
    "star" to ("星形" to "Star"),
    "tile" to ("圆角" to "Tile")
)

internal fun normalizeProfileShape(raw: String?): String = normalizeShapeKey(raw)

internal fun hexToColorOrNull(hex: String?): Color? = AvatarHelpers.parseColor(hex)

internal fun colorToProfileHex(color: Color): String = "#%06X".format(color.toArgb() and 0xFFFFFF)

data class BotProfileDraft(
    val name: String,
    val title: String,
    val description: String,
    val voiceId: String? = null,
    val voiceSpeed: Float? = null,
    val voiceChanged: Boolean = false
)

/**
 * Hydrates the voice ID and speed from the Bot's server profile (`agent.voice` / `voiceId` /
 * `voiceSpeed`), falling back to the locally cached per-Bot [VoicePreference] before defaulting
 * to Automatic (`null`) and `1.0f`.
 */
internal fun hydrateBotVoicePreference(
    agent: AgentSummary,
    localPref: VoicePreference?
): Pair<String?, Float> {
    val voiceId = agent.voice?.resolvedId
        ?: agent.voiceId?.takeIf { it.isNotBlank() }
        ?: localPref?.resolvedId
    val rawSpeed = agent.voice?.speed
        ?: agent.voiceSpeed
        ?: localPref?.speed
        ?: 1.0f
    val clampedSpeed = rawSpeed.takeIf { it.isFinite() }?.coerceIn(0.5f, 2.0f) ?: 1.0f
    return voiceId to clampedSpeed
}

/**
 * 1:1 Reference `Edit Bot` / `Edit Group` screen (`ref-09b-edit-bot.png`):
 * - Top bar: `[ < Back | "Edit Bot" | Done (solid black/accent pill) ]` with unsaved-changes guard
 * - Centered 96dp Hero Avatar with floating bottom-right circular pencil badge -> opens [BotAvatarEditorSheet]
 * - `Name` rounded white card
 * - `Appearance` -> `Avatar >` row -> opens [BotAvatarEditorSheet]
 * - `Voice calls` card (`Voice` / `Speed` selectors backed by Host `/local/voice/options` & `/local/voice/preference`)
 * - `Details` card (`Title` & `Instructions`)
 */
@Composable
fun EditBotProfileSheet(
    agent: AgentSummary,
    allAgents: List<AgentSummary>,
    gatewayUrl: String?,
    repository: ChatRepository,
    saving: Boolean,
    onDismiss: () -> Unit,
    onOpenAvatarEditor: (AvatarEditorTab) -> Unit,
    onSave: (BotProfileDraft) -> Unit
) {
    val colors = RokBotPalette
    val isZh = LocalIsChinese.current
    val haptics = rememberRokBotHaptics()

    var name by remember(agent.id) { mutableStateOf(agent.name) }
    var title by remember(agent.id) { mutableStateOf(agent.title) }
    var desc by remember(agent.id) { mutableStateOf(agent.description) }

    val initialHydrated = remember(agent.id, agent.voiceId, agent.voiceSpeed, agent.voice) {
        hydrateBotVoicePreference(agent, repository.getBotVoicePreference(agent.id))
    }
    var voiceOptions by remember(agent.id) { mutableStateOf<VoiceOptionsResponse?>(null) }
    var initialVoiceId by remember(agent.id) { mutableStateOf(initialHydrated.first) }
    var initialSpeed by remember(agent.id) { mutableFloatStateOf(initialHydrated.second) }
    var selectedVoiceId by remember(agent.id) { mutableStateOf(initialHydrated.first) }
    var selectedSpeed by remember(agent.id) { mutableFloatStateOf(initialHydrated.second) }

    var showVoiceMenu by remember { mutableStateOf(false) }
    var showSpeedMenu by remember { mutableStateOf(false) }
    var showDiscardAlert by remember { mutableStateOf(false) }
    var showInstructionsMdEditor by remember { mutableStateOf(false) }

    val voiceChanged = !agent.isGroup && (
        selectedVoiceId != initialVoiceId ||
            kotlin.math.abs(selectedSpeed - initialSpeed) > 0.01f
        )

    LaunchedEffect(agent.id, agent.isGroup) {
        if (!agent.isGroup) {
            launch {
                voiceOptions = runCatching { repository.api.getVoiceOptions() }.getOrNull()
            }
            launch {
                val fresh = runCatching { repository.api.getAgent(agent.id) }.getOrNull()
                if (fresh != null && !voiceChanged) {
                    val hydrated = hydrateBotVoicePreference(fresh, repository.getBotVoicePreference(agent.id))
                    initialVoiceId = hydrated.first
                    initialSpeed = hydrated.second
                    selectedVoiceId = hydrated.first
                    selectedSpeed = hydrated.second
                }
            }
        }
    }

    val isDirty = name.trim() != agent.name.trim() ||
        title.trim() != agent.title.trim() ||
        desc.trim() != agent.description.trim() ||
        voiceChanged

    fun requestClose() {
        if (saving) return
        if (isDirty) {
            showDiscardAlert = true
        } else {
            onDismiss()
        }
    }

    val availableSpeeds = remember(voiceOptions) {
        val fromHost = voiceOptions?.speeds.orEmpty().filter { it in 0.5f..2.0f }
        if (fromHost.isNotEmpty()) fromHost else listOf(0.75f, 1.0f, 1.25f, 1.5f)
    }

    val currentVoiceLabel = remember(selectedVoiceId, voiceOptions, isZh) {
        val id = selectedVoiceId
        if (id.isNullOrBlank()) {
            if (isZh) "自动" else "Automatic"
        } else {
            voiceOptions?.voices?.find { it.id == id }?.name?.takeIf { it.isNotBlank() } ?: id
        }
    }

    Dialog(
        onDismissRequest = { requestClose() },
        properties = DialogProperties(
            usePlatformDefaultWidth = false,
            decorFitsSystemWindows = false
        )
    ) {
        val dialogView = LocalView.current
        DisposableEffect(dialogView) {
            (dialogView.parent as? DialogWindowProvider)?.window?.let { w ->
                @Suppress("DEPRECATION")
                w.setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE)
            }
            onDispose {}
        }

        val scope = rememberCoroutineScope()
        val nameBringIntoView = remember { BringIntoViewRequester() }
        val titleBringIntoView = remember { BringIntoViewRequester() }
        val descBringIntoView = remember { BringIntoViewRequester() }

        BackHandler(enabled = !saving) {
            requestClose()
        }

        Surface(
            modifier = Modifier.fillMaxSize(),
            color = colors.bgPaper
        ) {
            Column(
                modifier = Modifier
                    .fillMaxSize()
                    .statusBarsPadding()
                    .windowInsetsPadding(WindowInsets.navigationBars.union(WindowInsets.ime))
            ) {
                // Top Bar: [ < Back | "Edit Bot" | Done ]
                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 16.dp, vertical = 10.dp)
                ) {
                    CircleIconButton(
                        icon = Icons.AutoMirrored.Rounded.ArrowBack,
                        contentDescription = tr("返回", "Back"),
                        onClick = { requestClose() },
                        modifier = Modifier.align(Alignment.CenterStart)
                    )
                    Text(
                        text = if (agent.isGroup) tr("编辑群聊", "Edit Group") else tr("编辑 Bot", "Edit Bot"),
                        color = colors.textPrimary,
                        fontSize = 18.sp,
                        fontWeight = FontWeight.SemiBold,
                        modifier = Modifier.align(Alignment.Center)
                    )
                    Button(
                        enabled = name.isNotBlank() && !saving,
                        onClick = {
                            if (!isDirty) {
                                onDismiss()
                                return@Button
                            }
                            haptics.confirm()
                            onSave(
                                BotProfileDraft(
                                    name = name.trim(),
                                    title = title.trim(),
                                    description = desc.trim(),
                                    voiceId = selectedVoiceId,
                                    voiceSpeed = selectedSpeed,
                                    voiceChanged = voiceChanged
                                )
                            )
                        },
                        shape = RoundedCornerShape(RokBotRadius.pill),
                        contentPadding = PaddingValues(horizontal = 20.dp, vertical = 10.dp),
                        colors = ButtonDefaults.buttonColors(
                            containerColor = colors.accent,
                            contentColor = colors.accentText,
                            disabledContainerColor = colors.accent.copy(alpha = 0.30f),
                            disabledContentColor = colors.accentText.copy(alpha = 0.70f)
                        ),
                        modifier = Modifier.align(Alignment.CenterEnd)
                    ) {
                        if (saving) {
                            CircularProgressIndicator(
                                modifier = Modifier.size(16.dp),
                                strokeWidth = 2.dp,
                                color = colors.accentText
                            )
                        } else {
                            Text(
                                text = tr("完成", "Done"),
                                fontSize = 15.sp,
                                fontWeight = FontWeight.SemiBold
                            )
                        }
                    }
                }

                Column(
                    modifier = Modifier
                        .weight(1f)
                        .fillMaxWidth()
                        .verticalScroll(rememberScrollState())
                        .padding(horizontal = 16.dp)
                ) {
                    Spacer(Modifier.height(10.dp))

                    // Centered 96dp Hero Avatar with circular white pencil badge (1:1 ref-09b)
                    val editAvatarDesc = tr("编辑头像", "Edit avatar")
                    Box(
                        modifier = Modifier.fillMaxWidth(),
                        contentAlignment = Alignment.Center
                    ) {
                        Box(
                            modifier = Modifier
                                .size(RokBotSize.detailAvatar + 12.dp)
                                .clickable(enabled = !saving) {
                                    haptics.tick()
                                    onOpenAvatarEditor(AvatarEditorTab.UPLOAD)
                                }
                                .semantics { contentDescription = editAvatarDesc },
                            contentAlignment = Alignment.Center
                        ) {
                            AgentAvatar(
                                agent = agent,
                                allAgents = allAgents,
                                gatewayUrl = gatewayUrl,
                                size = RokBotSize.detailAvatar,
                                showRunningDot = false,
                                modifier = Modifier.align(Alignment.Center)
                            )
                            Surface(
                                shape = CircleShape,
                                color = colors.bgCard,
                                border = BorderStroke(1.dp, colors.border),
                                shadowElevation = 4.dp,
                                modifier = Modifier
                                    .align(Alignment.BottomEnd)
                                    .padding(2.dp)
                                    .size(34.dp)
                            ) {
                                Box(contentAlignment = Alignment.Center) {
                                    Icon(
                                        imageVector = Icons.Rounded.Edit,
                                        contentDescription = null,
                                        tint = colors.textPrimary,
                                        modifier = Modifier.size(17.dp)
                                    )
                                }
                            }
                        }
                    }

                    Spacer(Modifier.height(10.dp))

                    // Name Section (1:1 ref-09b)
                    SectionLabel(tr("名称", "Name"))
                    InsetGroup {
                        TextField(
                            value = name,
                            onValueChange = { name = it.take(120) },
                            placeholder = {
                                Text(
                                    text = if (agent.isGroup) tr("群聊名称", "Group name") else tr("Bot 名称", "Bot name"),
                                    color = colors.textMuted
                                )
                            },
                            singleLine = true,
                            enabled = !saving,
                            colors = TextFieldDefaults.colors(
                                focusedContainerColor = Color.Transparent,
                                unfocusedContainerColor = Color.Transparent,
                                disabledContainerColor = Color.Transparent,
                                focusedIndicatorColor = Color.Transparent,
                                unfocusedIndicatorColor = Color.Transparent,
                                disabledIndicatorColor = Color.Transparent,
                                focusedTextColor = colors.textPrimary,
                                unfocusedTextColor = colors.textPrimary
                            ),
                            modifier = Modifier
                                .fillMaxWidth()
                                .bringIntoViewRequester(nameBringIntoView)
                                .onFocusEvent { fs ->
                                    if (fs.isFocused) {
                                        scope.launch {
                                            delay(200L)
                                            nameBringIntoView.bringIntoView()
                                        }
                                    }
                                }
                        )
                    }

                    Spacer(Modifier.height(6.dp))

                    // Appearance Section -> Avatar > (1:1 ref-09b)
                    SectionLabel(tr("外观", "Appearance"))
                    InsetGroup {
                        InsetNavRow(
                            title = tr("头像", "Avatar"),
                            enabled = !saving,
                            onClick = {
                                haptics.tick()
                                onOpenAvatarEditor(
                                    if (agent.isGroup) AvatarEditorTab.UPLOAD else AvatarEditorTab.BOT
                                )
                            }
                        )
                    }

                    // Voice calls Section (1:1 ref-09b, Bots only)
                    if (!agent.isGroup) {
                        Spacer(Modifier.height(6.dp))
                        SectionLabel(tr("语音通话", "Voice calls"))
                        InsetGroup {
                            Box {
                                VoicePickerRow(
                                    label = tr("音色", "Voice"),
                                    value = currentVoiceLabel,
                                    enabled = !saving,
                                    onClick = { showVoiceMenu = true }
                                )
                                DropdownMenu(
                                    expanded = showVoiceMenu,
                                    onDismissRequest = { showVoiceMenu = false },
                                    containerColor = colors.bgCard
                                ) {
                                    DropdownMenuItem(
                                        text = { Text(tr("自动", "Automatic"), color = colors.textPrimary) },
                                        trailingIcon = {
                                            if (selectedVoiceId == null) {
                                                Icon(Icons.Rounded.Check, contentDescription = null, tint = colors.accent, modifier = Modifier.size(18.dp))
                                            }
                                        },
                                        onClick = {
                                            showVoiceMenu = false
                                            if (selectedVoiceId != null) {
                                                haptics.tick()
                                                selectedVoiceId = null
                                            }
                                        }
                                    )
                                    voiceOptions?.voices.orEmpty().forEach { option ->
                                        val isPicked = selectedVoiceId == option.id
                                        DropdownMenuItem(
                                            text = {
                                                Text(
                                                    text = option.name.ifBlank { option.id },
                                                    color = colors.textPrimary
                                                )
                                            },
                                            trailingIcon = {
                                                if (isPicked) {
                                                    Icon(Icons.Rounded.Check, contentDescription = null, tint = colors.accent, modifier = Modifier.size(18.dp))
                                                }
                                            },
                                            onClick = {
                                                showVoiceMenu = false
                                                if (selectedVoiceId != option.id) {
                                                    haptics.tick()
                                                    selectedVoiceId = option.id
                                                }
                                            }
                                        )
                                    }
                                }
                            }

                            InsetDivider()

                            Box {
                                VoicePickerRow(
                                    label = tr("语速", "Speed"),
                                    value = formatSpeedLabel(selectedSpeed),
                                    enabled = !saving,
                                    onClick = { showSpeedMenu = true }
                                )
                                DropdownMenu(
                                    expanded = showSpeedMenu,
                                    onDismissRequest = { showSpeedMenu = false },
                                    containerColor = colors.bgCard
                                ) {
                                    availableSpeeds.forEach { spd ->
                                        val isPicked = kotlin.math.abs(selectedSpeed - spd) < 0.01f
                                        DropdownMenuItem(
                                            text = { Text(formatSpeedLabel(spd), color = colors.textPrimary) },
                                            trailingIcon = {
                                                if (isPicked) {
                                                    Icon(Icons.Rounded.Check, contentDescription = null, tint = colors.accent, modifier = Modifier.size(18.dp))
                                                }
                                            },
                                            onClick = {
                                                showSpeedMenu = false
                                                if (!isPicked) {
                                                    haptics.tick()
                                                    selectedSpeed = spd
                                                }
                                            }
                                        )
                                    }
                                }
                            }
                        }
                    }

                    // Role / Title & Instructions section
                    Spacer(Modifier.height(6.dp))
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.SpaceBetween
                    ) {
                        SectionLabel(tr("简介与指令", "Title & Instructions"))
                        TextButton(
                            enabled = !saving,
                            onClick = { showInstructionsMdEditor = true },
                            contentPadding = PaddingValues(horizontal = 8.dp, vertical = 2.dp)
                        ) {
                            Icon(Icons.Rounded.EditNote, contentDescription = null, modifier = Modifier.size(16.dp))
                            Spacer(Modifier.width(4.dp))
                            Text(tr("Markdown 编辑器", "Markdown editor"), fontSize = 12.sp)
                        }
                    }
                    InsetGroup {
                        TextField(
                            value = title,
                            onValueChange = { title = it.take(200) },
                            placeholder = {
                                Text(tr("标题或角色（可选）", "Title or role (optional)"), color = colors.textMuted)
                            },
                            singleLine = true,
                            enabled = !saving,
                            colors = TextFieldDefaults.colors(
                                focusedContainerColor = Color.Transparent,
                                unfocusedContainerColor = Color.Transparent,
                                disabledContainerColor = Color.Transparent,
                                focusedIndicatorColor = Color.Transparent,
                                unfocusedIndicatorColor = Color.Transparent,
                                disabledIndicatorColor = Color.Transparent,
                                focusedTextColor = colors.textPrimary,
                                unfocusedTextColor = colors.textPrimary
                            ),
                            modifier = Modifier
                                .fillMaxWidth()
                                .bringIntoViewRequester(titleBringIntoView)
                                .onFocusEvent { fs ->
                                    if (fs.isFocused) {
                                        scope.launch {
                                            delay(200L)
                                            titleBringIntoView.bringIntoView()
                                        }
                                    }
                                }
                        )
                        InsetDivider()
                        TextField(
                            value = desc,
                            onValueChange = { desc = it.take(8_000) },
                            placeholder = {
                                Text(tr("人设与系统指令（支持 Markdown）", "Persona & instructions (Markdown supported)"), color = colors.textMuted)
                            },
                            minLines = 3,
                            maxLines = 8,
                            enabled = !saving,
                            colors = TextFieldDefaults.colors(
                                focusedContainerColor = Color.Transparent,
                                unfocusedContainerColor = Color.Transparent,
                                disabledContainerColor = Color.Transparent,
                                focusedIndicatorColor = Color.Transparent,
                                unfocusedIndicatorColor = Color.Transparent,
                                disabledIndicatorColor = Color.Transparent,
                                focusedTextColor = colors.textPrimary,
                                unfocusedTextColor = colors.textPrimary
                            ),
                            modifier = Modifier
                                .fillMaxWidth()
                                .bringIntoViewRequester(descBringIntoView)
                                .onFocusEvent { fs ->
                                    if (fs.isFocused) {
                                        scope.launch {
                                            delay(200L)
                                            descBringIntoView.bringIntoView()
                                        }
                                    }
                                }
                        )
                    }

                    Spacer(Modifier.height(28.dp))
                }
            }
        }
    }

    if (showInstructionsMdEditor) {
        BotMarkdownEditorSheet(
            title = tr("指令", "Instructions"),
            subtitle = name.ifBlank { agent.name },
            initialContent = desc,
            maxChars = 8_000,
            placeholder = tr("使用 Markdown 编写 Bot 的人设与指令…", "Write Bot persona & instructions in Markdown…"),
            onDismiss = { showInstructionsMdEditor = false },
            onSave = { next ->
                desc = next.take(8_000)
                showInstructionsMdEditor = false
            }
        )
    }

    if (showDiscardAlert) {
        AlertDialog(
            onDismissRequest = { showDiscardAlert = false },
            containerColor = colors.bgCard,
            title = { Text(tr("放弃未保存的更改？", "Discard changes?"), color = colors.textPrimary) },
            text = {
                Text(
                    tr("你的资料修改尚未保存，离开后将不会生效。", "Your profile edits haven't been saved yet."),
                    color = colors.textSecondary
                )
            },
            confirmButton = {
                TextButton(onClick = {
                    showDiscardAlert = false
                    onDismiss()
                }) {
                    Text(tr("放弃", "Discard"), color = colors.danger)
                }
            },
            dismissButton = {
                TextButton(onClick = { showDiscardAlert = false }) {
                    Text(tr("继续编辑", "Keep editing"))
                }
            }
        )
    }
}

@Composable
private fun VoicePickerRow(
    label: String,
    value: String,
    enabled: Boolean,
    onClick: () -> Unit
) {
    val colors = RokBotPalette
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .defaultMinSize(minHeight = RokBotSize.rowMin)
            .clickable(enabled = enabled, onClick = onClick)
            .padding(
                start = RokBotPad.rowLeft,
                top = RokBotPad.rowTop,
                end = RokBotPad.rowRight,
                bottom = RokBotPad.rowBottom
            ),
        verticalAlignment = Alignment.CenterVertically
    ) {
        Text(
            text = label,
            color = colors.textPrimary,
            fontSize = RokBotType.navRowSize,
            fontWeight = RokBotType.navRowWeight,
            modifier = Modifier.weight(1f)
        )
        Text(
            text = value,
            color = colors.textMuted,
            fontSize = 15.sp,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis
        )
        Spacer(Modifier.width(4.dp))
        Icon(
            imageVector = Icons.Rounded.UnfoldMore,
            contentDescription = null,
            tint = colors.textMuted,
            modifier = Modifier.size(18.dp)
        )
    }
}

private fun formatSpeedLabel(speed: Float): String {
    val roundedInt = speed.toInt()
    return if (kotlin.math.abs(speed - roundedInt.toFloat()) < 0.001f) {
        "${roundedInt}x"
    } else {
        "${speed.toString().trimEnd('0').trimEnd('.')}x"
    }
}
