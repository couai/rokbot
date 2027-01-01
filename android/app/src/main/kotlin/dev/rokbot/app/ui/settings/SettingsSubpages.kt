package dev.rokbot.app.ui.settings

import android.Manifest
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.media.MediaPlayer
import android.net.Uri
import android.os.Build
import android.provider.Settings
import android.widget.Toast
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.gestures.detectVerticalDragGestures
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.ArrowBack
import androidx.compose.material.icons.automirrored.rounded.VolumeOff
import androidx.compose.material.icons.automirrored.rounded.VolumeUp
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.zIndex
import kotlin.math.roundToInt
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import dev.rokbot.app.NativeActivityLauncher
import dev.rokbot.app.R
import dev.rokbot.app.data.model.ModelGetResponse
import dev.rokbot.app.data.model.ModelProfileInfo
import dev.rokbot.app.data.model.ModelProviderInfo
import dev.rokbot.app.data.model.ModelSummaryProfile
import dev.rokbot.app.data.model.ModelSummaryResponse
import dev.rokbot.app.data.model.ModelTestResponse
import dev.rokbot.app.data.model.QuickPhrase
import dev.rokbot.app.data.model.SuggestionSettings
import dev.rokbot.app.data.repo.ChatRepository
import dev.rokbot.app.ui.chat.QuickAuthBadge
import dev.rokbot.app.ui.chat.canShowAdminOAuthRefreshAction
import dev.rokbot.app.ui.chat.formatAuthBadgeLabel
import dev.rokbot.app.ui.chat.formatEffortLabel
import dev.rokbot.app.ui.chat.isOAuthTokenExpired
import dev.rokbot.app.ui.components.*
import dev.rokbot.app.ui.connectors.ConnectorsScreen
import dev.rokbot.app.ui.connectors.ModelBrandIcon
import dev.rokbot.app.ui.connectors.resolveModelBrandKey
import dev.rokbot.app.ui.connectors.resolveProfileBrandKey
import dev.rokbot.app.ui.theme.LocalIsChinese
import dev.rokbot.app.ui.theme.RokBotPalette
import dev.rokbot.app.ui.theme.tr
import dev.rokbot.design.tokens.BotAvatarStyle
import dev.rokbot.design.tokens.RokBotRadius
import dev.rokbot.design.tokens.RokBotSize
import dev.rokbot.nativeapp.AppContextHolder
import dev.rokbot.nativeapp.ConnectionHistory
import dev.rokbot.nativeapp.HostProfile
import dev.rokbot.nativeapp.NotificationService
import dev.rokbot.nativeapp.Storage
import kotlinx.coroutines.launch
import kotlinx.serialization.json.add
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import kotlinx.serialization.json.putJsonObject
import java.io.File
import java.time.ZoneId

private const val MAX_QUICK_PHRASE_LEN = 120
internal const val PREF_LANG_VARIANT = "interface_language_variant"

enum class SettingsSubpageRoute(val route: String) {
    APPEARANCE("appearance"),
    LANGUAGE("language"),
    TIMEZONE("timezone"),
    SOUND_PREVIEW("sound_preview"),
    HAPTICS("haptics"),
    AUTO_REVIEW("auto_review"),
    CONNECTORS("connectors"),
    INPUT_SUGGESTIONS("input_suggestions"),
    ACCOUNT_PROFILE("account_profile"),
    MODELS("models"),
    DIAGNOSTICS("diagnostics"),
    WIDGET_STYLE("widget_style")
}

internal fun friendlySoundLabel(soundKey: String, isZh: Boolean): String {
    val norm = soundKey.trim().lowercase().replace('-', '_')
    return when (norm) {
        "ping_1_open_blip", "1_open_blip" -> if (isZh) "轻柔提示音" else "Open Blip"
        "ping_2_tick", "2_tick" -> if (isZh) "清脆滴答" else "Tick"
        "ping_3_double_tick", "3_double_tick" -> if (isZh) "双响提示" else "Double Tick"
        "ping_4_chime_a", "4_chime_a" -> if (isZh) "铃音 A" else "Chime A"
        "ping_5_chime_b", "5_chime_b" -> if (isZh) "铃音 B" else "Chime B"
        "custom" -> if (isZh) "自定义" else "Custom"
        else -> if (isZh) "轻柔提示音" else "Open Blip"
    }
}

@Composable
internal fun friendlySoundLabel(soundKey: String): String {
    val norm = soundKey.trim().lowercase().replace('-', '_')
    return when (norm) {
        "ping_1_open_blip", "1_open_blip" -> tr("轻柔提示音", "Open Blip")
        "ping_2_tick", "2_tick" -> tr("清脆滴答", "Tick")
        "ping_3_double_tick", "3_double_tick" -> tr("双响提示", "Double Tick")
        "ping_4_chime_a", "4_chime_a" -> tr("铃音 A", "Chime A")
        "ping_5_chime_b", "5_chime_b" -> tr("铃音 B", "Chime B")
        "custom" -> tr("自定义", "Custom")
        else -> tr("轻柔提示音", "Open Blip")
    }
}

internal fun soundKeyToHostId(soundKey: String): String {
    val norm = soundKey.trim().lowercase().replace('_', '-')
    return when {
        norm.startsWith("ping-") -> norm
        else -> "ping-1-open-blip"
    }
}

internal fun readEffectiveLanguageKey(context: Context, repoLang: String): String {
    if (repoLang == "auto") return "auto"
    if (repoLang == "zh") {
        val variant = runCatching { Storage.getStringPref(context, PREF_LANG_VARIANT, "") }.getOrDefault("")
        if (variant == "zh-TW") return "zh-TW"
        return "zh-CN"
    }
    return dev.rokbot.nativeapp.Localize.normalizeLocaleCode(repoLang)
}

internal fun friendlyLanguageLabel(langKey: String, isZh: Boolean): String {
    if (langKey == "auto") return if (isZh) "跟随系统" else "System"
    return dev.rokbot.nativeapp.Localize.findEntry(langKey).nativeName
}

@Composable
internal fun friendlyLanguageLabel(langKey: String): String {
    if (langKey == "auto") return tr("跟随系统", "System")
    return dev.rokbot.nativeapp.Localize.findEntry(langKey).nativeName
}

@Composable
internal fun SubpageScaffold(
    title: String,
    onBack: () -> Unit,
    trailingAction: (@Composable RowScope.() -> Unit)? = null,
    content: @Composable ColumnScope.() -> Unit
) {
    val colors = RokBotPalette
    val pageBg = if (colors.isDark) colors.bgPaper else colors.bgSidebar
    Scaffold(containerColor = pageBg) { innerPadding ->
        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(innerPadding)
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
                    text = title,
                    color = colors.textPrimary,
                    fontSize = 19.sp,
                    fontWeight = FontWeight.Bold,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f)
                )
                if (trailingAction != null) {
                    trailingAction()
                }
            }
            content()
        }
    }
}

@Composable
fun AppearanceSubpage(
    repository: ChatRepository,
    onBack: () -> Unit,
    onOpenAvatarStyle: () -> Unit = {},
    onOpenLanguage: () -> Unit = {},
    onOpenHaptics: () -> Unit = {}
) {
    val state by repository.homeState.collectAsState()
    val colors = RokBotPalette
    val context = LocalContext.current
    val isZh = LocalIsChinese.current
    val haptics = rememberRokBotHaptics()
    val options = listOf(
        "auto" to tr("跟随系统", "System"),
        "light" to tr("浅色", "Light"),
        "dark" to tr("深色", "Dark")
    )
    var previewSwatchHex by remember {
        mutableStateOf(
            state.agents.firstOrNull { it.avatarColor.isNotBlank() }?.avatarColor ?: "#10B981"
        )
    }
    val swatches = listOf("#10B981", "#3B82F6", "#8B5CF6", "#F97316", "#EC4899")

    SubpageScaffold(title = tr("外观与交互", "Appearance & Interaction"), onBack = onBack) {
        Column(
            modifier = Modifier
                .weight(1f)
                .verticalScroll(rememberScrollState()),
            verticalArrangement = Arrangement.spacedBy(12.dp)
        ) {
            Spacer(Modifier.height(4.dp))
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(10.dp)
            ) {
                options.forEach { (key, label) ->
                    val selected = state.appearance == key
                    AppearanceMiniChatPreviewCard(
                        mode = key,
                        label = label,
                        selected = selected,
                        onClick = {
                            haptics.tick()
                            repository.setAppearance(key)
                        },
                        modifier = Modifier.weight(1f)
                    )
                }
            }

            SectionLabel(tr("聊天个性化", "Chat Personalization"))
            InsetGroup {
                InsetToggleRow(
                    title = tr("聊天中使用 Bot 主题色", "Bot Color in Chat"),
                    subtitle = tr("使用每个 Bot 的主题色柔和点缀聊天界面", "Tint chat accents subtly with each Bot's color"),
                    checked = state.botColorInChat,
                    leadingIcon = Icons.Rounded.Palette,
                    onCheckedChange = { enabled ->
                        haptics.tick()
                        repository.setBotColorInChat(enabled)
                    }
                )
                InsetDivider()
                val rawTint = runCatching { Color(android.graphics.Color.parseColor(previewSwatchHex)) }
                    .getOrDefault(colors.accent)
                val liveTint by animateColorAsState(
                    targetValue = if (state.botColorInChat) rawTint else colors.textSecondary,
                    label = "botColorPreviewTint"
                )
                Column(
                    modifier = Modifier.padding(14.dp),
                    verticalArrangement = Arrangement.spacedBy(10.dp)
                ) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        Text(
                            text = tr("实时色彩预览", "Live Swatch Preview"),
                            color = colors.textMuted,
                            fontSize = 11.sp,
                            fontWeight = FontWeight.SemiBold
                        )
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            swatches.forEach { hex ->
                                val c = Color(android.graphics.Color.parseColor(hex))
                                val active = previewSwatchHex.equals(hex, ignoreCase = true)
                                Box(
                                    modifier = Modifier
                                        .size(20.dp)
                                        .clip(CircleShape)
                                        .background(c)
                                        .border(
                                            width = if (active) 2.dp else 0.dp,
                                            color = if (active) colors.textPrimary else Color.Transparent,
                                            shape = CircleShape
                                        )
                                        .clickable {
                                            haptics.tick()
                                            previewSwatchHex = hex
                                        }
                                )
                            }
                        }
                    }
                    Surface(
                        shape = RoundedCornerShape(RokBotRadius.input),
                        color = colors.bgSidebar,
                        modifier = Modifier.fillMaxWidth()
                    ) {
                        Column(
                            modifier = Modifier.padding(12.dp),
                            verticalArrangement = Arrangement.spacedBy(8.dp)
                        ) {
                            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                Box(
                                    modifier = Modifier
                                        .size(24.dp)
                                        .clip(CircleShape)
                                        .background(liveTint.copy(alpha = 0.22f)),
                                    contentAlignment = Alignment.Center
                                ) {
                                    Box(
                                        modifier = Modifier
                                            .size(10.dp)
                                            .clip(CircleShape)
                                            .background(liveTint)
                                    )
                                }
                                Surface(
                                    shape = RoundedCornerShape(12.dp),
                                    color = liveTint.copy(alpha = if (state.botColorInChat) 0.14f else 0.08f),
                                    border = BorderStroke(0.8.dp, liveTint.copy(alpha = 0.28f))
                                ) {
                                    Text(
                                        text = tr("已按当前主题色渲染 Bot 气泡", "Previewing live Bot accent tint"),
                                        color = colors.textPrimary,
                                        fontSize = 12.sp,
                                        modifier = Modifier.padding(horizontal = 10.dp, vertical = 6.dp)
                                    )
                                }
                            }
                        }
                    }
                }
            }

            SectionLabel(tr("图标、语言与触感", "Icon, Language & Haptics"))
            InsetGroup {
                val curAvatarStyle = BotAvatarStyle.fromId(state.avatarStyle)
                InsetNavRow(
                    title = tr("Bot 图标样式", "Bot Icon Style"),
                    trailingText = tr(curAvatarStyle.nameZh, curAvatarStyle.nameEn),
                    leadingIcon = Icons.Rounded.Style,
                    onClick = onOpenAvatarStyle
                )
                InsetDivider()
                val effLang = readEffectiveLanguageKey(context, state.language)
                InsetNavRow(
                    title = tr("语言", "Language"),
                    trailingText = friendlyLanguageLabel(effLang),
                    leadingIcon = Icons.Rounded.Translate,
                    onClick = onOpenLanguage
                )
                InsetDivider()
                InsetNavRow(
                    title = tr("触感反馈", "Haptics"),
                    trailingText = if (state.hapticsEnabled) tr("开", "On") else tr("关", "Off"),
                    leadingIcon = Icons.Rounded.Vibration,
                    onClick = onOpenHaptics
                )
            }
            Spacer(Modifier.height(24.dp))
        }
    }
}

@Composable
private fun AppearanceMiniChatPreviewCard(
    mode: String,
    label: String,
    selected: Boolean,
    onClick: () -> Unit,
    modifier: Modifier = Modifier
) {
    val colors = RokBotPalette
    Surface(
        shape = RoundedCornerShape(RokBotRadius.card),
        color = colors.bgPaper,
        border = BorderStroke(
            width = if (selected) 2.dp else 0.8.dp,
            color = if (selected) colors.accent else colors.border
        ),
        modifier = modifier
            .clip(RoundedCornerShape(RokBotRadius.card))
            .clickable(onClick = onClick)
    ) {
        Column(
            modifier = Modifier.padding(8.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(8.dp)
        ) {
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .height(74.dp)
                    .clip(RoundedCornerShape(RokBotRadius.input))
            ) {
                when (mode) {
                    "light" -> MiniPreviewPane(dark = false, modifier = Modifier.fillMaxSize())
                    "dark" -> MiniPreviewPane(dark = true, modifier = Modifier.fillMaxSize())
                    else -> Row(modifier = Modifier.fillMaxSize()) {
                        MiniPreviewPane(dark = false, modifier = Modifier.weight(1f).fillMaxHeight())
                        MiniPreviewPane(dark = true, modifier = Modifier.weight(1f).fillMaxHeight())
                    }
                }
            }
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(4.dp)
            ) {
                if (selected) {
                    Icon(
                        Icons.Rounded.CheckCircle,
                        contentDescription = null,
                        tint = colors.accent,
                        modifier = Modifier.size(14.dp)
                    )
                }
                Text(
                    text = label,
                    color = if (selected) colors.accent else colors.textPrimary,
                    fontSize = 12.sp,
                    fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Medium,
                    maxLines = 1
                )
            }
        }
    }
}

@Composable
private fun MiniPreviewPane(dark: Boolean, modifier: Modifier = Modifier) {
    val bg = if (dark) Color(0xFF141519) else Color(0xFFF6F6F2)
    val botBubble = if (dark) Color(0xFF23252C) else Color(0xFFFFFFFF)
    val userBubble = if (dark) Color(0xFF3A7AFE) else Color(0xFF1A1A1A)
    Column(
        modifier = modifier
            .background(bg)
            .padding(8.dp),
        verticalArrangement = Arrangement.SpaceBetween
    ) {
        Box(
            modifier = Modifier
                .fillMaxWidth(0.75f)
                .height(14.dp)
                .clip(RoundedCornerShape(6.dp))
                .background(botBubble)
        )
        Box(
            modifier = Modifier
                .align(Alignment.End)
                .fillMaxWidth(0.62f)
                .height(14.dp)
                .clip(RoundedCornerShape(6.dp))
                .background(userBubble)
        )
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .height(10.dp)
                .clip(RoundedCornerShape(5.dp))
                .background(botBubble.copy(alpha = 0.7f))
        )
    }
}

@Composable
fun LanguageSubpage(
    repository: ChatRepository,
    onBack: () -> Unit
) {
    val state by repository.homeState.collectAsState()
    val context = LocalContext.current
    val haptics = rememberRokBotHaptics()
    var search by remember { mutableStateOf("") }
    val selectedKey = readEffectiveLanguageKey(context, state.language)
    val allOptions = remember {
        dev.rokbot.nativeapp.Localize.SUPPORTED_LOCALES.map { Triple(it.code, it.nativeName, it.englishName) }
    }
    val filteredOptions = remember(search) {
        val q = search.trim().lowercase()
        if (q.isEmpty()) allOptions
        else allOptions.filter { (code, native, english) ->
            code.lowercase().contains(q) || native.lowercase().contains(q) || english.lowercase().contains(q)
        }
    }
    SubpageScaffold(title = tr("语言", "Language"), onBack = onBack) {
        Spacer(Modifier.height(8.dp))
        OutlinedTextField(
            value = search,
            onValueChange = { search = it },
            singleLine = true,
            leadingIcon = { Icon(Icons.Rounded.Search, contentDescription = null) },
            trailingIcon = {
                if (search.isNotEmpty()) {
                    IconButton(onClick = { search = "" }) {
                        Icon(Icons.Rounded.Close, contentDescription = tr("清除", "Clear"))
                    }
                }
            },
            placeholder = { Text(tr("搜索语言…", "Search languages...")) },
            shape = RoundedCornerShape(RokBotRadius.pill),
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 4.dp, vertical = 6.dp)
        )
        Spacer(Modifier.height(6.dp))
        Column(
            modifier = Modifier
                .weight(1f)
                .verticalScroll(rememberScrollState())
        ) {
            InsetGroup {
                if (search.isBlank()) {
                    InsetNavRow(
                        title = tr("跟随系统", "System"),
                        trailingIcon = if (selectedKey == "auto") Icons.Rounded.Check else null,
                        onClick = {
                            haptics.tick()
                            repository.setLanguage("auto")
                        }
                    )
                }
                filteredOptions.forEachIndexed { idx, (key, nativeName, englishName) ->
                    if (idx > 0 || search.isBlank()) InsetDivider()
                    InsetNavRow(
                        title = nativeName,
                        subtitle = if (nativeName != englishName) englishName else null,
                        trailingIcon = if (selectedKey == key) Icons.Rounded.Check else null,
                        onClick = {
                            haptics.tick()
                            repository.setLanguage(key)
                        }
                    )
                }
            }
            Spacer(Modifier.height(24.dp))
        }
    }
}

@Composable
fun LanguagePickerDialog(
    currentLangKey: String,
    onSelect: (String) -> Unit,
    onDismiss: () -> Unit
) {
    val haptics = rememberRokBotHaptics()
    val colors = RokBotPalette
    var search by remember { mutableStateOf("") }
    val allOptions = remember {
        dev.rokbot.nativeapp.Localize.SUPPORTED_LOCALES.map { Triple(it.code, it.nativeName, it.englishName) }
    }
    val filteredOptions = remember(search) {
        val q = search.trim().lowercase()
        if (q.isEmpty()) allOptions
        else allOptions.filter { (code, native, english) ->
            code.lowercase().contains(q) || native.lowercase().contains(q) || english.lowercase().contains(q)
        }
    }
    AlertDialog(
        onDismissRequest = onDismiss,
        containerColor = colors.bgCard,
        title = { Text(tr("语言", "Language"), color = colors.textPrimary, fontWeight = FontWeight.SemiBold) },
        text = {
            Column(modifier = Modifier.fillMaxWidth().heightIn(max = 420.dp)) {
                OutlinedTextField(
                    value = search,
                    onValueChange = { search = it },
                    singleLine = true,
                    leadingIcon = { Icon(Icons.Rounded.Search, contentDescription = null) },
                    trailingIcon = {
                        if (search.isNotEmpty()) {
                            IconButton(onClick = { search = "" }) {
                                Icon(Icons.Rounded.Close, contentDescription = tr("清除", "Clear"))
                            }
                        }
                    },
                    placeholder = { Text(tr("搜索语言…", "Search languages...")) },
                    shape = RoundedCornerShape(RokBotRadius.pill),
                    modifier = Modifier.fillMaxWidth()
                )
                Spacer(Modifier.height(10.dp))
                LazyColumn(modifier = Modifier.fillMaxWidth().weight(1f, fill = false)) {
                    if (search.isBlank()) {
                        item(key = "auto") {
                            InsetNavRow(
                                title = tr("跟随系统", "System"),
                                trailingIcon = if (currentLangKey == "auto") Icons.Rounded.Check else null,
                                onClick = {
                                    haptics.tick()
                                    onSelect("auto")
                                    onDismiss()
                                }
                            )
                            InsetDivider()
                        }
                    }
                    items(filteredOptions, key = { it.first }) { (key, nativeName, englishName) ->
                        InsetNavRow(
                            title = nativeName,
                            subtitle = if (nativeName != englishName) englishName else null,
                            trailingIcon = if (currentLangKey == key) Icons.Rounded.Check else null,
                            onClick = {
                                haptics.tick()
                                onSelect(key)
                                onDismiss()
                            }
                        )
                        InsetDivider()
                    }
                }
            }
        },
        confirmButton = {
            TextButton(onClick = onDismiss) {
                Text(tr("关闭", "Close"), color = colors.textPrimary)
            }
        }
    )
}

@Composable
fun TimezoneSubpage(
    repository: ChatRepository,
    onBack: () -> Unit
) {
    val state by repository.homeState.collectAsState()
    val context = LocalContext.current
    val isZh = LocalIsChinese.current
    val haptics = rememberRokBotHaptics()
    val scope = rememberCoroutineScope()
    var search by remember { mutableStateOf("") }
    var saving by remember { mutableStateOf(false) }

    val allZones = remember { ZoneId.getAvailableZoneIds().sorted() }
    val currentZone = state.hostSettings.userTimeZone.ifBlank { ZoneId.systemDefault().id }
    val filteredZones = remember(search, currentZone) {
        if (search.isBlank()) {
            // Pin currently selected timezone at top, followed by all IANA timezones (no 60-item cap).
            if (currentZone in allZones) {
                listOf(currentZone) + allZones.filterNot { it == currentZone }
            } else {
                allZones
            }
        } else {
            allZones.filter { it.contains(search.trim(), ignoreCase = true) }
        }
    }

    SubpageScaffold(title = tr("时区", "Time zone"), onBack = onBack) {
        InsetGroup {
            InsetToggleRow(
                title = tr("自动设置时区", "Set time zone automatically"),
                subtitle = tr("Bot 的电脑跟随本设备时区", "Your Bot's computer follows this device's time zone"),
                checked = !state.hostSettings.userTimeZoneOverride,
                enabled = !saving,
                onCheckedChange = { auto ->
                    val tz = ZoneId.systemDefault().id
                    saving = true
                    scope.launch {
                        runCatching {
                            repository.updateHostSettingsPatch(buildJsonObject {
                                put("userTimeZoneOverride", !auto)
                                if (auto) put("userTimeZone", tz)
                            })
                        }.onSuccess {
                            haptics.confirm()
                        }.onFailure { err ->
                            haptics.reject()
                            Toast.makeText(
                                context,
                                (if (isZh) "更新时区失败：" else "Failed to update time zone: ") + (err.message ?: ""),
                                Toast.LENGTH_LONG
                            ).show()
                        }
                        saving = false
                    }
                }
            )
        }
        Spacer(Modifier.height(12.dp))
        OutlinedTextField(
            value = search,
            onValueChange = { search = it },
            placeholder = { Text(tr("搜索 IANA 时区…", "Search IANA time zone…")) },
            leadingIcon = { Icon(Icons.Rounded.Search, contentDescription = null) },
            trailingIcon = {
                if (search.isNotEmpty()) {
                    IconButton(onClick = { search = "" }) {
                        Icon(Icons.Rounded.Close, contentDescription = tr("清除", "Clear"))
                    }
                }
            },
            singleLine = true,
            enabled = state.hostSettings.userTimeZoneOverride,
            shape = RoundedCornerShape(RokBotRadius.pill),
            modifier = Modifier.fillMaxWidth()
        )
        Spacer(Modifier.height(10.dp))
        LazyColumn(modifier = Modifier.weight(1f)) {
            items(filteredZones, key = { it }, contentType = { "timezone_row" }) { zone ->
                val selected = currentZone == zone
                InsetNavRow(
                    title = zone,
                    trailingIcon = if (selected) Icons.Rounded.Check else null,
                    enabled = state.hostSettings.userTimeZoneOverride && !saving,
                    onClick = {
                        saving = true
                        scope.launch {
                            runCatching {
                                repository.updateHostSettingsPatch(buildJsonObject {
                                    put("userTimeZoneOverride", true)
                                    put("userTimeZone", zone)
                                })
                            }.onSuccess {
                                haptics.confirm()
                                Toast.makeText(
                                    context,
                                    if (isZh) "已设置时区：$zone" else "Time zone set to $zone",
                                    Toast.LENGTH_SHORT
                                ).show()
                            }.onFailure { err ->
                                haptics.reject()
                                Toast.makeText(
                                    context,
                                    (if (isZh) "保存时区失败：" else "Failed to save time zone: ") + (err.message ?: ""),
                                    Toast.LENGTH_LONG
                                ).show()
                            }
                            saving = false
                        }
                    }
                )
                InsetDivider()
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun SoundPreviewSubpage(
    repository: ChatRepository,
    onBack: () -> Unit,
    onOpenPushSettings: () -> Unit = {}
) {
    val state by repository.homeState.collectAsState()
    val colors = RokBotPalette
    val context = LocalContext.current
    val isZh = LocalIsChinese.current
    val scope = rememberCoroutineScope()
    val haptics = rememberRokBotHaptics()
    var notifFreq by remember { mutableStateOf(repository.getCachedNotifFrequency()) }
    var showNotifFreqSheet by remember { mutableStateOf(false) }
    var savingNotif by remember { mutableStateOf(false) }
    var savingFreq by remember { mutableStateOf(false) }
    var sendingTestPush by remember { mutableStateOf(false) }
    var testPushPill by remember { mutableStateOf<Pair<Boolean, String>?>(null) }
    val notificationPermLauncher = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.RequestPermission()
    ) { /* Result is reflected via OS notification settings / NotificationService. */ }
    var activePlayer by remember { mutableStateOf<MediaPlayer?>(null) }
    var playingSoundKey by remember { mutableStateOf<String?>(null) }
    var customSoundName by remember {
        mutableStateOf(
            Storage.getStringPref(context, NotificationService.PREF_CUSTOM_SOUND_NAME, "").orEmpty()
        )
    }
    var hasCustomSound by remember {
        mutableStateOf(NotificationService.getCustomSoundFile(context) != null)
    }

    LaunchedEffect(Unit) {
        runCatching { repository.api.getNotificationSettings() }
            .onSuccess {
                notifFreq = it.frequency
                repository.syncNotificationSettingsFromHost(it)
            }
    }

    fun toastError(zhPrefix: String, enPrefix: String, err: Throwable) {
        haptics.reject()
        val prefix = if (isZh) zhPrefix else enPrefix
        val detail = err.message?.takeIf { it.isNotBlank() }
        Toast.makeText(context, if (detail != null) "$prefix: $detail" else prefix, Toast.LENGTH_LONG).show()
    }

    DisposableEffect(Unit) {
        onDispose {
            activePlayer?.release()
            playingSoundKey = null
        }
    }

    fun playCustomPreview() {
        val file = NotificationService.getCustomSoundFile(context) ?: return
        runCatching {
            activePlayer?.release()
            playingSoundKey = NotificationService.SOUND_KEY_CUSTOM
            val mp = MediaPlayer().apply {
                setDataSource(file.absolutePath)
                setOnCompletionListener { finished ->
                    finished.release()
                    if (activePlayer === finished) activePlayer = null
                    if (playingSoundKey == NotificationService.SOUND_KEY_CUSTOM) playingSoundKey = null
                }
                prepare()
                start()
            }
            activePlayer = mp
        }.onFailure {
            playingSoundKey = null
            Toast.makeText(
                context,
                if (isZh) "无法播放该音频文件" else "Could not play custom audio",
                Toast.LENGTH_SHORT
            ).show()
        }
    }

    val customSoundPicker = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.OpenDocument()
    ) { uri: Uri? ->
        if (uri == null) return@rememberLauncherForActivityResult
        scope.launch {
            val saved = kotlinx.coroutines.withContext(kotlinx.coroutines.Dispatchers.IO) {
                runCatching {
                    val cr = context.contentResolver
                    var displayName = if (isZh) "自定义提示音" else "Custom sound"
                    cr.query(uri, arrayOf(android.provider.OpenableColumns.DISPLAY_NAME), null, null, null)?.use { c ->
                        if (c.moveToFirst()) {
                            val idx = c.getColumnIndex(android.provider.OpenableColumns.DISPLAY_NAME)
                            if (idx >= 0) {
                                c.getString(idx)?.takeIf { it.isNotBlank() }?.let { displayName = it }
                            }
                        }
                    }
                    val mime = cr.getType(uri).orEmpty().lowercase()
                    val ext = when {
                        displayName.contains('.') -> displayName.substringAfterLast('.').lowercase().replace(Regex("[^a-z0-9]"), "").take(8)
                        mime.contains("mpeg") || mime.contains("mp3") -> "mp3"
                        mime.contains("ogg") -> "ogg"
                        mime.contains("mp4") || mime.contains("m4a") -> "m4a"
                        else -> "wav"
                    }.ifBlank { "wav" }

                    val maxBytes = 5L * 1024L * 1024L
                    val dir = java.io.File(context.filesDir, "notification_sounds").apply { mkdirs() }
                    val outFile = java.io.File(dir, "custom_${System.currentTimeMillis()}.$ext")
                    var total = 0L
                    try {
                        cr.openInputStream(uri)?.use { input ->
                            java.io.FileOutputStream(outFile).use { output ->
                                val buf = ByteArray(16 * 1024)
                                while (true) {
                                    val read = input.read(buf)
                                    if (read <= 0) break
                                    total += read
                                    if (total > maxBytes) {
                                        throw IllegalArgumentException(
                                            if (isZh) "音频文件不能超过 5MB" else "Audio file must be under 5 MB"
                                        )
                                    }
                                    output.write(buf, 0, read)
                                }
                            }
                        } ?: error(if (isZh) "无法读取音频文件" else "Could not read audio file")
                        if (total <= 0L) {
                            error(if (isZh) "音频文件为空" else "Audio file is empty")
                        }
                    } catch (err: Throwable) {
                        runCatching { outFile.delete() }
                        throw err
                    }
                    // Delete previous custom sound file(s)
                    dir.listFiles()?.forEach { f ->
                        if (f.absolutePath != outFile.absolutePath) runCatching { f.delete() }
                    }
                    val prevRev = Storage.getStringPref(context, NotificationService.PREF_CUSTOM_SOUND_REV, "1")
                        ?.toLongOrNull() ?: 1L
                    Storage.setStringPref(context, NotificationService.PREF_CUSTOM_SOUND_PATH, outFile.absolutePath)
                    Storage.setStringPref(context, NotificationService.PREF_CUSTOM_SOUND_NAME, displayName)
                    Storage.setStringPref(context, NotificationService.PREF_CUSTOM_SOUND_REV, (prevRev + 1L).toString())
                    displayName
                }
            }
            saved.onSuccess { name ->
                customSoundName = name
                hasCustomSound = true
                repository.setSelectedSound(NotificationService.SOUND_KEY_CUSTOM)
                runCatching { NotificationService.createChannels(context) }
                haptics.confirm()
                playCustomPreview()
            }.onFailure { err ->
                haptics.reject()
                Toast.makeText(
                    context,
                    err.message ?: if (isZh) "导入自定义提示音失败" else "Failed to import custom sound",
                    Toast.LENGTH_LONG
                ).show()
            }
        }
    }

    val sounds = listOf(
        Triple("ping_1_open_blip", R.raw.ping_1_open_blip, friendlySoundLabel("ping_1_open_blip")),
        Triple("ping_2_tick", R.raw.ping_2_tick, friendlySoundLabel("ping_2_tick")),
        Triple("ping_3_double_tick", R.raw.ping_3_double_tick, friendlySoundLabel("ping_3_double_tick")),
        Triple("ping_4_chime_a", R.raw.ping_4_chime_a, friendlySoundLabel("ping_4_chime_a")),
        Triple("ping_5_chime_b", R.raw.ping_5_chime_b, friendlySoundLabel("ping_5_chime_b"))
    )

    SubpageScaffold(title = tr("通知与音效", "Notifications & Sound"), onBack = onBack) {
        Column(
            modifier = Modifier
                .weight(1f)
                .verticalScroll(rememberScrollState())
        ) {
            SectionLabel(tr("通知设置", "Notification Preferences"))
            InsetGroup {
                InsetToggleRow(
                    title = tr("通知", "Notifications"),
                    checked = state.hostSettings.notifications.isEnabled,
                    leadingIcon = Icons.Rounded.NotificationsNone,
                    enabled = !savingNotif,
                    onCheckedChange = { enabled ->
                        if (enabled && Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
                            ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
                        ) {
                            notificationPermLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
                        }
                        savingNotif = true
                        scope.launch {
                            runCatching {
                                repository.setGlobalNotificationsEnabled(enabled)
                            }.onSuccess {
                                haptics.confirm()
                            }.onFailure { err ->
                                toastError("更新通知开关失败", "Failed to update notifications", err)
                            }
                            savingNotif = false
                        }
                    }
                )
                InsetDivider()
                InsetNavRow(
                    title = tr("通知频率", "Frequency"),
                    trailingText = when (notifFreq) {
                        "task-complete" -> tr("仅任务完成", "Task complete only")
                        "attention-only", "action-needed" -> tr("仅需处理", "Needs attention only")
                        else -> tr("每条回复", "Every reply")
                    },
                    leadingIcon = Icons.Rounded.FilterList,
                    enabled = !savingFreq,
                    onClick = { showNotifFreqSheet = true }
                )
                InsetDivider()
                InsetNavRow(
                    title = tr("推送方式", "Push provider"),
                    leadingIcon = Icons.Rounded.NotificationsActive,
                    onClick = onOpenPushSettings
                )
                InsetDivider()
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clickable(enabled = !sendingTestPush) {
                            haptics.tick()
                            sendingTestPush = true
                            testPushPill = null
                            scope.launch {
                                runCatching { repository.api.sendTestPush() }
                                    .onSuccess {
                                        haptics.confirm()
                                        testPushPill = true to (if (isZh) "已发送 ✓" else "Sent ✓")
                                    }
                                    .onFailure { err ->
                                        haptics.reject()
                                        testPushPill = false to humanizePushError(err.message.orEmpty(), isZh)
                                    }
                                sendingTestPush = false
                            }
                        }
                        .padding(horizontal = 16.dp, vertical = 14.dp),
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    Icon(
                        imageVector = Icons.Rounded.Send,
                        contentDescription = null,
                        tint = colors.textSecondary,
                        modifier = Modifier.size(20.dp)
                    )
                    Spacer(Modifier.width(12.dp))
                    Text(
                        text = tr("发送测试推送", "Send test push"),
                        color = colors.textPrimary,
                        fontSize = 15.sp,
                        modifier = Modifier.weight(1f)
                    )
                    if (sendingTestPush) {
                        CircularProgressIndicator(
                            modifier = Modifier.size(16.dp),
                            color = colors.accent,
                            strokeWidth = 2.dp
                        )
                    } else if (testPushPill != null) {
                        val (ok, msg) = testPushPill!!
                        Surface(
                            shape = RoundedCornerShape(RokBotRadius.pill),
                            color = (if (ok) colors.success else colors.danger).copy(alpha = 0.14f)
                        ) {
                            Text(
                                text = msg,
                                color = if (ok) colors.success else colors.danger,
                                fontSize = 11.sp,
                                fontWeight = FontWeight.SemiBold,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                                modifier = Modifier.padding(horizontal = 10.dp, vertical = 4.dp)
                            )
                        }
                    } else {
                        Icon(
                            imageVector = Icons.Rounded.ChevronRight,
                            contentDescription = null,
                            tint = colors.textMuted,
                            modifier = Modifier.size(18.dp)
                        )
                    }
                }
            }

            SectionLabel(tr("音效", "Sound"))
            InsetGroup {
                InsetToggleRow(
                    title = tr("播放通知提示音", "Play Notification Sound"),
                    subtitle = tr("关闭后新消息通知将以静音方式送达", "Deliver notifications silently when turned off"),
                    checked = state.playNotificationSound,
                    leadingIcon = if (state.playNotificationSound) Icons.AutoMirrored.Rounded.VolumeUp else Icons.AutoMirrored.Rounded.VolumeOff,
                    onCheckedChange = { enabled ->
                        if (!enabled) {
                            runCatching { activePlayer?.stop() }
                            runCatching { activePlayer?.release() }
                            activePlayer = null
                            playingSoundKey = null
                        }
                        repository.setPlayNotificationSound(enabled)
                        runCatching { NotificationService.createChannels(context) }
                        scope.launch {
                            runCatching {
                                repository.api.updateNotificationSettings(
                                    frequency = repository.getCachedNotifFrequency(),
                                    playSound = enabled
                                )
                            }
                        }
                    }
                )
            }
            SectionLabel(tr("提示音", "Sound"))
            InsetGroup {
                sounds.forEachIndexed { idx, (key, resId, label) ->
                    if (idx > 0) InsetDivider()
                    val selected = state.selectedSoundResName == key
                    val isPlaying = playingSoundKey == key
                    InsetNavRow(
                        title = label,
                        leadingIcon = if (isPlaying) Icons.AutoMirrored.Rounded.VolumeUp else Icons.Rounded.MusicNote,
                        trailingText = when {
                            isPlaying -> tr("播放中…", "Playing…")
                            selected -> tr("已选", "Selected")
                            else -> tr("试听", "Play")
                        },
                        trailingIcon = when {
                            isPlaying -> Icons.Rounded.GraphicEq
                            selected -> Icons.Rounded.Check
                            else -> Icons.Rounded.PlayArrow
                        },
                        enabled = state.playNotificationSound,
                        onClick = {
                            haptics.tick()
                            repository.setSelectedSound(key)
                            runCatching { NotificationService.createChannels(context) }
                            runCatching {
                                activePlayer?.release()
                                playingSoundKey = key
                                activePlayer = MediaPlayer.create(context, resId)?.apply {
                                    setOnCompletionListener { mp ->
                                        mp.release()
                                        if (activePlayer === mp) activePlayer = null
                                        if (playingSoundKey == key) playingSoundKey = null
                                    }
                                    start()
                                }
                            }.onFailure {
                                playingSoundKey = null
                            }
                            scope.launch {
                                runCatching {
                                    repository.api.updateNotificationSettings(
                                        frequency = repository.getCachedNotifFrequency(),
                                        sound = soundKeyToHostId(key)
                                    )
                                }
                            }
                        }
                    )
                }
            }
            SectionLabel(tr("自定义提示音", "Custom Sound"))
            InsetGroup {
                if (hasCustomSound) {
                    val selected = state.selectedSoundResName == NotificationService.SOUND_KEY_CUSTOM
                    val isPlaying = playingSoundKey == NotificationService.SOUND_KEY_CUSTOM
                    InsetNavRow(
                        title = customSoundName.ifBlank { tr("自定义提示音", "Custom sound") },
                        leadingIcon = if (isPlaying) Icons.AutoMirrored.Rounded.VolumeUp else Icons.Rounded.AudioFile,
                        trailingText = when {
                            isPlaying -> tr("播放中…", "Playing…")
                            selected -> tr("已选", "Selected")
                            else -> tr("试听", "Play")
                        },
                        trailingIcon = when {
                            isPlaying -> Icons.Rounded.GraphicEq
                            selected -> Icons.Rounded.Check
                            else -> Icons.Rounded.PlayArrow
                        },
                        enabled = state.playNotificationSound,
                        onClick = {
                            haptics.tick()
                            repository.setSelectedSound(NotificationService.SOUND_KEY_CUSTOM)
                            runCatching { NotificationService.createChannels(context) }
                            playCustomPreview()
                        }
                    )
                    InsetDivider()
                }
                InsetNavRow(
                    title = if (hasCustomSound) tr("更换自定义音频…", "Replace custom audio…") else tr("选择自定义音频…", "Choose custom audio…"),
                    leadingIcon = Icons.Rounded.UploadFile,
                    enabled = state.playNotificationSound,
                    onClick = {
                        haptics.lightClick()
                        customSoundPicker.launch(arrayOf("audio/*"))
                    }
                )
                if (hasCustomSound) {
                    InsetDivider()
                    InsetNavRow(
                        title = tr("清除自定义提示音", "Clear custom sound"),
                        leadingIcon = Icons.Rounded.DeleteOutline,
                        titleColor = RokBotPalette.danger,
                        trailingIcon = null,
                        onClick = {
                            haptics.tick()
                            runCatching {
                                activePlayer?.release()
                                activePlayer = null
                                playingSoundKey = null
                                val dir = java.io.File(context.filesDir, "notification_sounds")
                                dir.listFiles()?.forEach { runCatching { it.delete() } }
                            }
                            Storage.setStringPref(context, NotificationService.PREF_CUSTOM_SOUND_PATH, "")
                            Storage.setStringPref(context, NotificationService.PREF_CUSTOM_SOUND_NAME, "")
                            hasCustomSound = false
                            customSoundName = ""
                            if (state.selectedSoundResName == NotificationService.SOUND_KEY_CUSTOM) {
                                repository.setSelectedSound("ping_1_open_blip")
                                runCatching { NotificationService.createChannels(context) }
                                scope.launch {
                                    runCatching {
                                        repository.api.updateNotificationSettings(
                                            frequency = repository.getCachedNotifFrequency(),
                                            sound = soundKeyToHostId("ping_1_open_blip")
                                        )
                                    }
                                }
                            }
                        }
                    )
                }
            }
            Spacer(Modifier.height(24.dp))
        }
    }

    if (showNotifFreqSheet) {
        ModalBottomSheet(
            onDismissRequest = { showNotifFreqSheet = false },
            containerColor = colors.bgHeader,
            shape = RoundedCornerShape(topStart = RokBotRadius.sheet, topEnd = RokBotRadius.sheet)
        ) {
            Column(modifier = Modifier.padding(horizontal = 16.dp, vertical = 8.dp)) {
                Text(
                    text = tr("通知频率", "Notification Frequency"),
                    color = colors.textPrimary,
                    fontSize = 18.sp,
                    fontWeight = FontWeight.Bold,
                    modifier = Modifier.padding(bottom = 12.dp)
                )
                InsetGroup {
                    val options = listOf(
                        Triple("every-reply", tr("每条回复", "Every reply"), tr("Bot 每次回复都提醒", "Notify on every Bot reply")),
                        Triple("task-complete", tr("仅任务完成", "Task complete only"), tr("仅在长任务或回合完成时提醒", "Notify only when a task completes")),
                        Triple("attention-only", tr("仅需处理", "Needs attention only"), tr("仅在需要你审批或回答时提醒", "Notify only for approvals or questions"))
                    )
                    options.forEachIndexed { idx, (key, label, sub) ->
                        if (idx > 0) InsetDivider()
                        val selected = notifFreq == key || (key == "attention-only" && notifFreq == "action-needed")
                        InsetNavRow(
                            title = label,
                            subtitle = sub,
                            trailingIcon = if (selected) Icons.Rounded.Check else null,
                            onClick = {
                                haptics.tick()
                                showNotifFreqSheet = false
                                val previous = notifFreq
                                notifFreq = key
                                savingFreq = true
                                scope.launch {
                                    runCatching { repository.api.updateNotificationSettings(frequency = key) }
                                        .onSuccess {
                                            notifFreq = it.frequency
                                            repository.syncNotificationSettingsFromHost(it)
                                            haptics.confirm()
                                        }
                                        .onFailure { err ->
                                            notifFreq = previous
                                            toastError("更新通知频率失败", "Failed to update notification frequency", err)
                                        }
                                    savingFreq = false
                                }
                            }
                        )
                    }
                }
                Spacer(Modifier.height(24.dp))
            }
        }
    }
}

@Composable
fun HapticsSubpage(
    repository: ChatRepository,
    onBack: () -> Unit
) {
    val state by repository.homeState.collectAsState()
    val haptics = rememberRokBotHaptics()
    SubpageScaffold(title = tr("触感反馈", "Haptics"), onBack = onBack) {
        Spacer(Modifier.height(8.dp))
        InsetGroup {
            InsetToggleRow(
                title = tr("启用触感反馈", "Enable haptic feedback"),
                subtitle = tr("长按消息、开关切换与滑动引用时触发震动反馈", "Vibrate on long-press, switches, and swipe-to-quote"),
                checked = state.hapticsEnabled,
                onCheckedChange = { enabled ->
                    repository.setHapticsEnabled(enabled)
                    if (enabled) haptics.heavyClick()
                }
            )
            InsetDivider()
            InsetNavRow(
                title = tr("测试长按触感", "Test long-press pulse"),
                leadingIcon = Icons.Rounded.Vibration,
                trailingIcon = null,
                enabled = state.hapticsEnabled,
                onClick = { if (state.hapticsEnabled) haptics.heavyClick() }
            )
            InsetDivider()
            InsetNavRow(
                title = tr("测试滑动阈值触感", "Test quote threshold tick"),
                leadingIcon = Icons.Rounded.TouchApp,
                trailingIcon = null,
                enabled = state.hapticsEnabled,
                onClick = { if (state.hapticsEnabled) haptics.tick() }
            )
        }
    }
}

internal fun canManageHighRiskCommandApproval(accountRole: String): Boolean =
    accountRole.equals("admin", ignoreCase = true)

@Composable
fun AutoReviewRulesSubpage(
    repository: ChatRepository,
    onBack: () -> Unit
) {
    val state by repository.homeState.collectAsState()
    val colors = RokBotPalette
    val context = LocalContext.current
    val isZh = LocalIsChinese.current
    val haptics = rememberRokBotHaptics()
    val scope = rememberCoroutineScope()
    var newAllowRule by remember { mutableStateOf("") }
    var newBlockRule by remember { mutableStateOf("") }
    var saving by remember { mutableStateOf(false) }
    var pendingDeleteRule by remember { mutableStateOf<Pair<Boolean, String>?>(null) } // (isAllow, ruleText)

    val rules = state.hostSettings.autoReviewInstructions
    val perm = state.hostSettings.localToolPermission
    val accountRole = remember(state.profile.role, state.isPaired) {
        state.profile.role?.takeIf { it.isNotBlank() } ?: Storage.getAccountRole(context).orEmpty()
    }
    val isAdmin = canManageHighRiskCommandApproval(accountRole)
    val highRiskApproval = state.hostSettings.highRiskCommandApprovalEnabled

    fun savePatch(
        enabled: Boolean = rules.isEnabled,
        allow: List<String> = rules.allowInstructions,
        block: List<String> = rules.blockInstructions,
        toolPerm: String = perm,
        highRiskApprovalEnabled: Boolean = highRiskApproval,
        onError: (() -> Unit)? = null
    ) {
        if (saving) return
        saving = true
        scope.launch {
            runCatching {
                repository.updateHostSettingsPatch(buildJsonObject {
                    put("localToolPermission", toolPerm)
                    if (isAdmin) {
                        put("highRiskCommandApprovalEnabled", highRiskApprovalEnabled)
                    }
                    putJsonObject("autoReviewInstructions") {
                        put("isEnabled", enabled)
                        putJsonArray("allowInstructions") { allow.forEach { add(it) } }
                        putJsonArray("blockInstructions") { block.forEach { add(it) } }
                    }
                })
            }.onSuccess {
                haptics.confirm()
            }.onFailure { err ->
                haptics.reject()
                onError?.invoke()
                Toast.makeText(
                    context,
                    (if (isZh) "保存规则失败：" else "Failed to save rules: ") + (err.message ?: ""),
                    Toast.LENGTH_LONG
                ).show()
            }
            saving = false
        }
    }

    SubpageScaffold(title = tr("自动审查", "Auto Review"), onBack = onBack) {
        Column(modifier = Modifier.verticalScroll(rememberScrollState())) {
            Spacer(Modifier.height(8.dp))
            InsetGroup {
                InsetToggleRow(
                    title = tr("启用自动审查", "Enable auto-review"),
                    checked = rules.isEnabled,
                    enabled = !saving,
                    onCheckedChange = { savePatch(enabled = it) }
                )
                if (isAdmin) {
                    InsetDivider()
                    InsetToggleRow(
                        title = tr("高危命令二次审批", "High-risk command approval"),
                        subtitle = tr(
                            "仅管理员 · 拦截 rm -rf、sudo 等命令（关闭后仅对管理员生效，成员仍受保护）",
                            "Admin only · Confirm rm -rf, sudo, etc. (disabling affects admins only; members remain protected)"
                        ),
                        checked = highRiskApproval,
                        enabled = !saving,
                        onCheckedChange = { savePatch(highRiskApprovalEnabled = it) }
                    )
                }
            }
            SectionLabel(tr("本地工具权限", "Local tool permission"))
            InsetGroup {
                listOf(
                    "always" to tr("始终允许", "Always allow"),
                    "ask" to tr("每次询问", "Ask every time"),
                    "never" to tr("禁止", "Never")
                ).forEachIndexed { idx, (key, label) ->
                    if (idx > 0) InsetDivider()
                    InsetNavRow(
                        title = label,
                        trailingIcon = if (perm == key) Icons.Rounded.Check else null,
                        enabled = !saving,
                        onClick = { savePatch(toolPerm = key) }
                    )
                }
            }

            SectionLabel(tr("允许规则", "Allow rules"))
            InsetGroup {
                rules.allowInstructions.forEachIndexed { idx, rule ->
                    if (idx > 0) InsetDivider()
                    RuleDeletableRow(
                        text = rule,
                        enabled = !saving,
                        onRequestDelete = { pendingDeleteRule = true to rule }
                    )
                }
                Row(
                    modifier = Modifier.fillMaxWidth().padding(12.dp),
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    OutlinedTextField(
                        value = newAllowRule,
                        onValueChange = { newAllowRule = it },
                        placeholder = { Text(tr("新增允许规则…", "Add allow rule…")) },
                        singleLine = true,
                        enabled = !saving,
                        shape = RoundedCornerShape(RokBotRadius.input),
                        modifier = Modifier.weight(1f)
                    )
                    Spacer(Modifier.width(8.dp))
                    Button(
                        enabled = !saving && newAllowRule.isNotBlank(),
                        shape = RoundedCornerShape(RokBotRadius.pill),
                        colors = ButtonDefaults.buttonColors(containerColor = colors.accent, contentColor = colors.accentText),
                        onClick = {
                            val r = newAllowRule.trim()
                            newAllowRule = ""
                            savePatch(
                                allow = rules.allowInstructions + r,
                                onError = { newAllowRule = r }
                            )
                        }
                    ) { Text(tr("添加", "Add")) }
                }
            }

            SectionLabel(tr("拦截规则", "Block rules"))
            InsetGroup {
                rules.blockInstructions.forEachIndexed { idx, rule ->
                    if (idx > 0) InsetDivider()
                    RuleDeletableRow(
                        text = rule,
                        enabled = !saving,
                        onRequestDelete = { pendingDeleteRule = false to rule }
                    )
                }
                Row(
                    modifier = Modifier.fillMaxWidth().padding(12.dp),
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    OutlinedTextField(
                        value = newBlockRule,
                        onValueChange = { newBlockRule = it },
                        placeholder = { Text(tr("新增拦截规则…", "Add block rule…")) },
                        singleLine = true,
                        enabled = !saving,
                        shape = RoundedCornerShape(RokBotRadius.input),
                        modifier = Modifier.weight(1f)
                    )
                    Spacer(Modifier.width(8.dp))
                    Button(
                        enabled = !saving && newBlockRule.isNotBlank(),
                        shape = RoundedCornerShape(RokBotRadius.pill),
                        colors = ButtonDefaults.buttonColors(containerColor = colors.accent, contentColor = colors.accentText),
                        onClick = {
                            val r = newBlockRule.trim()
                            newBlockRule = ""
                            savePatch(
                                block = rules.blockInstructions + r,
                                onError = { newBlockRule = r }
                            )
                        }
                    ) { Text(tr("添加", "Add")) }
                }
            }
            Spacer(Modifier.height(24.dp))
        }
    }

    pendingDeleteRule?.let { (isAllow, ruleText) ->
        AlertDialog(
            onDismissRequest = { pendingDeleteRule = null },
            containerColor = colors.bgCard,
            title = { Text(tr("删除此规则？", "Delete this rule?"), color = colors.textPrimary) },
            text = {
                Text(
                    text = ruleText,
                    color = colors.textSecondary,
                    fontSize = 14.sp
                )
            },
            confirmButton = {
                TextButton(onClick = {
                    pendingDeleteRule = null
                    if (isAllow) {
                        savePatch(allow = rules.allowInstructions - ruleText)
                    } else {
                        savePatch(block = rules.blockInstructions - ruleText)
                    }
                }) {
                    Text(tr("删除", "Delete"), color = colors.danger)
                }
            },
            dismissButton = {
                TextButton(onClick = { pendingDeleteRule = null }) {
                    Text(tr("取消", "Cancel"), color = colors.textSecondary)
                }
            }
        )
    }
}

@Composable
private fun RuleDeletableRow(
    text: String,
    enabled: Boolean,
    onRequestDelete: () -> Unit
) {
    val colors = RokBotPalette
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .defaultMinSize(minHeight = 48.dp)
            .padding(start = 16.dp, end = 6.dp, top = 6.dp, bottom = 6.dp),
        verticalAlignment = Alignment.CenterVertically
    ) {
        Text(
            text = text,
            color = colors.textPrimary,
            fontSize = 15.sp,
            modifier = Modifier.weight(1f)
        )
        IconButton(
            onClick = onRequestDelete,
            enabled = enabled,
            modifier = Modifier.size(44.dp)
        ) {
            Icon(
                imageVector = Icons.Rounded.Close,
                contentDescription = tr("删除规则", "Delete rule"),
                tint = colors.danger,
                modifier = Modifier.size(18.dp)
            )
        }
    }
}

internal data class QuickPhraseDragResult(
    val updatedSettings: SuggestionSettings? = null,
    val swapped: Boolean = false
)

internal data class QuickPhraseCommitPlan(
    val reordered: List<QuickPhrase>,
    val rollbackSnapshot: SuggestionSettings
)

internal class QuickPhraseReorderController {
    var draggingPhraseId: String? = null
        private set
    var dragOffsetY: Float = 0f
        private set
    var dragStartSnapshot: SuggestionSettings? = null
        private set
    private var workingPhrases: List<QuickPhrase>? = null

    fun onDragStart(phraseId: String, currentSettings: SuggestionSettings) {
        draggingPhraseId = phraseId
        dragOffsetY = 0f
        dragStartSnapshot = currentSettings
        workingPhrases = currentSettings.quickPhrases
    }

    fun onVerticalDrag(
        phraseId: String,
        liveSettings: SuggestionSettings,
        dragAmount: Float,
        rowStepPx: Float
    ): QuickPhraseDragResult {
        if (draggingPhraseId != phraseId || rowStepPx <= 0f) {
            return QuickPhraseDragResult()
        }
        dragOffsetY += dragAmount
        val threshold = rowStepPx * 0.65f
        val curList = (workingPhrases ?: liveSettings.quickPhrases).toMutableList()
        var curIdx = curList.indexOfFirst { it.id == phraseId }
        if (curIdx < 0) return QuickPhraseDragResult()

        var swapped = false
        while (dragOffsetY > threshold && curIdx < curList.lastIndex) {
            val item = curList.removeAt(curIdx)
            curList.add(curIdx + 1, item)
            curIdx += 1
            dragOffsetY -= rowStepPx
            swapped = true
        }
        while (dragOffsetY < -threshold && curIdx > 0) {
            val item = curList.removeAt(curIdx)
            curList.add(curIdx - 1, item)
            curIdx -= 1
            dragOffsetY += rowStepPx
            swapped = true
        }
        if (!swapped) return QuickPhraseDragResult()

        val immutable = curList.toList()
        workingPhrases = immutable
        return QuickPhraseDragResult(
            updatedSettings = liveSettings.copy(quickPhrases = immutable),
            swapped = true
        )
    }

    fun onDragEnd(liveSettings: SuggestionSettings): QuickPhraseCommitPlan? {
        val snap = dragStartSnapshot
        val finalPhrases = workingPhrases ?: liveSettings.quickPhrases
        reset()
        if (snap == null) return null
        if (finalPhrases.map { it.id } == snap.quickPhrases.map { it.id }) {
            return null
        }
        return QuickPhraseCommitPlan(
            reordered = finalPhrases,
            rollbackSnapshot = snap
        )
    }

    fun onDragCancel(): SuggestionSettings? {
        val snap = dragStartSnapshot
        reset()
        return snap
    }

    fun reset() {
        draggingPhraseId = null
        dragOffsetY = 0f
        dragStartSnapshot = null
        workingPhrases = null
    }
}

/**
 * Native Compose Input Suggestions subpage (`SettingsSubpageRoute.INPUT_SUGGESTIONS`),
 * matching `ref-12-input-suggestions.png` 1:1 with unified monochrome [InsetToggleRow] / [RokBotSwitch].
 */
@Composable
fun InputSuggestionsSubpage(
    repository: ChatRepository,
    onBack: () -> Unit
) {
    val state by repository.homeState.collectAsState()
    val colors = RokBotPalette
    val context = LocalContext.current
    val isZh = LocalIsChinese.current
    val haptics = rememberRokBotHaptics()
    val scope = rememberCoroutineScope()

    val settings = state.suggestionSettings
    val latestSettings by rememberUpdatedState(settings)
    var isSyncing by remember { mutableStateOf(false) }
    var isMutating by remember { mutableStateOf(false) }
    var offlineError by remember { mutableStateOf<String?>(null) }

    var newPhraseText by remember { mutableStateOf("") }
    var inlineEditingId by remember { mutableStateOf<String?>(null) }
    var editDraft by remember { mutableStateOf("") }
    var showClearHabitsConfirm by remember { mutableStateOf(false) }
    val snackbarHostState = remember { SnackbarHostState() }
    val reorderController = remember { QuickPhraseReorderController() }
    var draggingPhraseId by remember { mutableStateOf<String?>(null) }
    var dragOffsetY by remember { mutableFloatStateOf(0f) }
    var pendingDeleteIds by remember { mutableStateOf<Set<String>>(emptySet()) }

    fun loadSettings() {
        if (isSyncing) return
        isSyncing = true
        scope.launch {
            repository.refreshSuggestionSettings()
                .onSuccess {
                    offlineError = null
                }
                .onFailure { err ->
                    offlineError = err.message?.takeIf { it.isNotBlank() }
                        ?: if (isZh) "无法连接 Host，当前显示本地缓存" else "Host unreachable — showing cached settings"
                }
            isSyncing = false
        }
    }

    LaunchedEffect(Unit) { loadSettings() }

    val writesEnabled = offlineError == null && !isMutating
    val latestWritesEnabled by rememberUpdatedState(writesEnabled)

    fun mutateSettings(
        optimistic: SuggestionSettings,
        call: suspend () -> SuggestionSettings
    ) {
        val previous = settings
        isMutating = true
        repository.updateSuggestionSettingsLocal(optimistic)
        scope.launch {
            runCatching { call() }
                .onSuccess { updated ->
                    offlineError = null
                    repository.updateSuggestionSettingsLocal(updated)
                    repository.invalidateSuggestionsAndRefresh()
                }
                .onFailure { err ->
                    haptics.reject()
                    repository.updateSuggestionSettingsLocal(previous)
                    Toast.makeText(
                        context,
                        (if (isZh) "保存失败：" else "Save failed: ") + (err.message ?: ""),
                        Toast.LENGTH_LONG
                    ).show()
                }
            isMutating = false
        }
    }

    fun addQuickPhrase() {
        val cleaned = newPhraseText.replace(Regex("\\s+"), " ").trim().take(MAX_QUICK_PHRASE_LEN)
        if (cleaned.isEmpty() || !writesEnabled) return
        isMutating = true
        scope.launch {
            runCatching { repository.api.addQuickPhrase(cleaned) }
                .onSuccess { res ->
                    haptics.confirm()
                    newPhraseText = ""
                    repository.updateSuggestionSettingsLocal(
                        settings.copy(quickPhrases = res.quickPhrases, updatedAt = res.updatedAt)
                    )
                    repository.invalidateSuggestionsAndRefresh()
                }
                .onFailure { err ->
                    haptics.reject()
                    Toast.makeText(
                        context,
                        (if (isZh) "添加失败：" else "Add failed: ") + (err.message ?: ""),
                        Toast.LENGTH_LONG
                    ).show()
                }
            isMutating = false
        }
    }

    fun reorderPhrase(index: Int, delta: Int) {
        val target = index + delta
        val list = settings.quickPhrases
        if (!writesEnabled || target !in list.indices) return
        val reordered = list.toMutableList().apply {
            val item = removeAt(index)
            add(target, item)
        }
        val previous = settings
        isMutating = true
        haptics.tick()
        repository.updateSuggestionSettingsLocal(settings.copy(quickPhrases = reordered))
        scope.launch {
            runCatching { repository.api.reorderQuickPhrases(reordered.map { it.id }) }
                .onSuccess { res ->
                    if (res.quickPhrases.isNotEmpty()) {
                        repository.updateSuggestionSettingsLocal(
                            settings.copy(quickPhrases = res.quickPhrases, updatedAt = res.updatedAt)
                        )
                    }
                    repository.invalidateSuggestionsAndRefresh()
                }
                .onFailure { err ->
                    haptics.reject()
                    repository.updateSuggestionSettingsLocal(previous)
                    Toast.makeText(
                        context,
                        (if (isZh) "排序失败：" else "Reorder failed: ") + (err.message ?: ""),
                        Toast.LENGTH_SHORT
                    ).show()
                }
            isMutating = false
        }
    }

    fun deletePhraseWithUndo(phrase: QuickPhrase) {
        if (!writesEnabled) return
        val previous = settings
        val filtered = settings.quickPhrases.filterNot { it.id == phrase.id }
        pendingDeleteIds = pendingDeleteIds + phrase.id
        repository.updateSuggestionSettingsLocal(settings.copy(quickPhrases = filtered))
        haptics.destructiveConfirm()
        scope.launch {
            val result = snackbarHostState.showSnackbar(
                message = if (isZh) "已删除「${phrase.text}」" else "Deleted \"${phrase.text}\"",
                actionLabel = if (isZh) "撤销" else "Undo",
                duration = SnackbarDuration.Short
            )
            if (result == SnackbarResult.ActionPerformed) {
                pendingDeleteIds = pendingDeleteIds - phrase.id
                repository.updateSuggestionSettingsLocal(previous)
                haptics.tick()
                return@launch
            }
            isMutating = true
            runCatching { repository.api.deleteQuickPhrase(phrase.id) }
                .onSuccess { res ->
                    val nextList = if (res.quickPhrases.isNotEmpty() || previous.quickPhrases.size <= 1) {
                        res.quickPhrases
                    } else {
                        previous.quickPhrases.filterNot { it.id == phrase.id }
                    }
                    repository.updateSuggestionSettingsLocal(
                        settings.copy(quickPhrases = nextList, updatedAt = res.updatedAt)
                    )
                    repository.invalidateSuggestionsAndRefresh()
                }
                .onFailure { err ->
                    haptics.reject()
                    repository.updateSuggestionSettingsLocal(previous)
                    Toast.makeText(
                        context,
                        (if (isZh) "删除失败：" else "Delete failed: ") + (err.message ?: ""),
                        Toast.LENGTH_LONG
                    ).show()
                }
            pendingDeleteIds = pendingDeleteIds - phrase.id
            isMutating = false
        }
    }

    fun commitInlineEdit(phrase: QuickPhrase) {
        val cleaned = editDraft.replace(Regex("\\s+"), " ").trim().take(MAX_QUICK_PHRASE_LEN)
        if (cleaned.isEmpty() || cleaned == phrase.text) {
            inlineEditingId = null
            return
        }
        isMutating = true
        scope.launch {
            runCatching { repository.api.updateQuickPhrase(phrase.id, cleaned) }
                .onSuccess { res ->
                    haptics.confirm()
                    inlineEditingId = null
                    repository.updateSuggestionSettingsLocal(
                        settings.copy(quickPhrases = res.quickPhrases, updatedAt = res.updatedAt)
                    )
                    repository.invalidateSuggestionsAndRefresh()
                }
                .onFailure { err ->
                    haptics.reject()
                    Toast.makeText(
                        context,
                        (if (isZh) "更新失败：" else "Update failed: ") + (err.message ?: ""),
                        Toast.LENGTH_LONG
                    ).show()
                }
            isMutating = false
        }
    }

    fun commitReorderedList(reordered: List<QuickPhrase>, previous: SuggestionSettings) {
        isMutating = true
        scope.launch {
            runCatching { repository.api.reorderQuickPhrases(reordered.map { it.id }) }
                .onSuccess { res ->
                    if (res.quickPhrases.isNotEmpty()) {
                        repository.updateSuggestionSettingsLocal(
                            latestSettings.copy(quickPhrases = res.quickPhrases, updatedAt = res.updatedAt)
                        )
                    }
                    repository.invalidateSuggestionsAndRefresh()
                }
                .onFailure { err ->
                    haptics.reject()
                    repository.updateSuggestionSettingsLocal(previous)
                    Toast.makeText(
                        context,
                        (if (isZh) "排序失败：" else "Reorder failed: ") + (err.message ?: ""),
                        Toast.LENGTH_SHORT
                    ).show()
                }
            isMutating = false
        }
    }

    Box(modifier = Modifier.fillMaxSize()) {
    SubpageScaffold(
        title = tr("对话与流式", "Chat & Streaming"),
        onBack = onBack,
        trailingAction = {
            if (isSyncing) {
                Box(
                    modifier = Modifier.size(40.dp),
                    contentAlignment = Alignment.Center
                ) {
                    CircularProgressIndicator(
                        modifier = Modifier.size(18.dp),
                        strokeWidth = 2.dp,
                        color = colors.textPrimary
                    )
                }
            } else {
                CircleIconButton(
                    icon = Icons.Rounded.Refresh,
                    contentDescription = tr("刷新", "Refresh"),
                    onClick = { loadSettings() }
                )
            }
        }
    ) {
        Column(
            modifier = Modifier
                .weight(1f)
                .verticalScroll(rememberScrollState())
        ) {
            if (offlineError != null) {
                Surface(
                    shape = RoundedCornerShape(RokBotRadius.card),
                    color = colors.danger.copy(alpha = if (colors.isDark) 0.16f else 0.08f),
                    border = BorderStroke(RokBotSize.border, colors.danger.copy(alpha = 0.35f)),
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(top = 4.dp, bottom = 8.dp)
                ) {
                    Row(
                        modifier = Modifier.padding(horizontal = 14.dp, vertical = 12.dp),
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.CloudOff,
                            contentDescription = null,
                            tint = colors.danger,
                            modifier = Modifier.size(20.dp)
                        )
                        Spacer(Modifier.width(10.dp))
                        Column(modifier = Modifier.weight(1f)) {
                            Text(
                                text = tr("无法连接 Host（显示缓存）", "Host unreachable (cached)"),
                                color = colors.textPrimary,
                                fontSize = 13.5.sp,
                                fontWeight = FontWeight.SemiBold
                            )
                            Text(
                                text = offlineError.orEmpty(),
                                color = colors.textSecondary,
                                fontSize = 12.sp,
                                maxLines = 2,
                                overflow = TextOverflow.Ellipsis
                            )
                        }
                        Spacer(Modifier.width(8.dp))
                        Button(
                            onClick = { loadSettings() },
                            enabled = !isSyncing,
                            shape = RoundedCornerShape(RokBotRadius.pill),
                            colors = ButtonDefaults.buttonColors(
                                containerColor = colors.accent,
                                contentColor = colors.accentText
                            ),
                            contentPadding = PaddingValues(horizontal = 14.dp, vertical = 6.dp)
                        ) {
                            Text(tr("重试", "Retry"), fontSize = 12.5.sp, fontWeight = FontWeight.SemiBold)
                        }
                    }
                }
            }

            // Section 0: Chat Replies (Streaming)
            SectionLabel(tr("对话回复", "Chat Replies"))
            InsetGroup {
                InsetToggleRow(
                    title = tr("流式回答", "Streaming replies"),
                    subtitle = tr(
                        "开启后边生成边显示，关闭则完成后一次性展示（默认关闭）",
                        "Stream replies live as they generate (default off)"
                    ),
                    checked = state.streamingReplies,
                    leadingIcon = Icons.Rounded.GraphicEq,
                    onCheckedChange = { enabled ->
                        haptics.tick()
                        repository.setStreamingReplies(enabled)
                    }
                )
            }

            // Section 1: Switches
            SectionLabel(tr("开关", "Switches"))
            InsetGroup {
                InsetToggleRow(
                    title = tr("输入建议", "Input Suggestions"),
                    subtitle = tr(
                        "输入框聚焦时显示常用语与智能建议（自定义常用语点击直接发送，AI 建议点击填入编辑）",
                        "Show quick phrases and smart replies on focus (quick phrases send on tap; AI suggestions fill input)"
                    ),
                    checked = settings.enabled,
                    enabled = writesEnabled,
                    onCheckedChange = { next ->
                        mutateSettings(settings.copy(enabled = next)) {
                            repository.api.updateSuggestionSettings(enabled = next)
                        }
                    }
                )
                InsetDivider()
                val styleEnabled = writesEnabled && settings.enabled
                val currentStyle = if (settings.displayStyle == "popover") "popover" else "strip"
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .alpha(if (styleEnabled) 1f else 0.5f)
                        .padding(horizontal = 16.dp, vertical = 12.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp)
                ) {
                    Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                        Text(
                            text = tr("展示样式", "Display style"),
                            color = colors.textPrimary,
                            fontSize = 15.sp,
                            fontWeight = FontWeight.Medium
                        )
                        Text(
                            text = tr(
                                "默认横滑胶囊条（不遮挡对话），也可切换为向上轻量弹框",
                                "Default horizontal scrollable pill strip (non-blocking), or switch to an upward popover list"
                            ),
                            color = colors.textSecondary,
                            fontSize = 12.5.sp,
                            lineHeight = 17.sp
                        )
                    }
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(RokBotRadius.pill))
                            .background(colors.bgSurface2)
                            .border(0.5.dp, colors.border, RoundedCornerShape(RokBotRadius.pill))
                            .padding(3.dp),
                        horizontalArrangement = Arrangement.spacedBy(3.dp)
                    ) {
                        listOf(
                            "strip" to tr("横滑浮条", "Horizontal strip"),
                            "popover" to tr("向上弹框", "Upward popover")
                        ).forEach { (styleId, label) ->
                            val selected = currentStyle == styleId
                            Box(
                                modifier = Modifier
                                    .weight(1f)
                                    .height(32.dp)
                                    .clip(RoundedCornerShape(RokBotRadius.pill))
                                    .background(if (selected) colors.bgCard else Color.Transparent)
                                    .clickable(enabled = styleEnabled) {
                                        if (!selected) {
                                            haptics.tick()
                                            mutateSettings(settings.copy(displayStyle = styleId)) {
                                                repository.api.updateSuggestionSettings(displayStyle = styleId)
                                            }
                                        }
                                    },
                                contentAlignment = Alignment.Center
                            ) {
                                Text(
                                    text = label,
                                    color = if (selected) colors.textPrimary else colors.textSecondary,
                                    fontSize = 12.5.sp,
                                    fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Medium,
                                    maxLines = 1
                                )
                            }
                        }
                    }
                }
                InsetDivider()
                InsetToggleRow(
                    title = tr("AI 生成建议", "AI-Generated Suggestions"),
                    subtitle = tr(
                        "根据当前对话上下文由模型自动生成回复建议",
                        "Generate contextual replies from conversation history"
                    ),
                    checked = settings.aiEnabled,
                    enabled = writesEnabled && settings.enabled,
                    onCheckedChange = { next ->
                        mutateSettings(settings.copy(aiEnabled = next)) {
                            repository.api.updateSuggestionSettings(aiEnabled = next)
                        }
                    }
                )
                InsetDivider()
                InsetToggleRow(
                    title = tr("输入补全", "Inline Completion"),
                    subtitle = tr(
                        "输入时以灰色文字预测后续内容，点按补全即可采用",
                        "Predict the rest of your message in gray while typing; tap to accept"
                    ),
                    checked = settings.completionEnabled,
                    enabled = writesEnabled,
                    onCheckedChange = { next ->
                        mutateSettings(settings.copy(completionEnabled = next)) {
                            repository.api.updateSuggestionSettings(completionEnabled = next)
                        }
                    }
                )
            }

            // Section 2: Personalization (both gated on master settings.enabled!)
            SectionLabel(tr("个性化", "Personalization"))
            InsetGroup {
                InsetToggleRow(
                    title = tr("根据习惯学习", "Learn From My Habits"),
                    subtitle = tr(
                        "参考你常发的话和点选记录，让建议更像你会说的话；仅保存在你的 Host 上",
                        "Use the messages you often send and the suggestions you pick; stored only on your Host"
                    ),
                    checked = settings.learningEnabled,
                    enabled = writesEnabled && settings.enabled,
                    onCheckedChange = { next ->
                        mutateSettings(settings.copy(learningEnabled = next)) {
                            repository.api.updateSuggestionSettings(learningEnabled = next)
                        }
                    }
                )
                InsetDivider()
                InsetToggleRow(
                    title = tr("本地补全", "Local Completion"),
                    subtitle = tr(
                        "输入时匹配常用语和你常发的话，点按填入输入框",
                        "While typing, match quick phrases and your frequent messages; tap to fill the input"
                    ),
                    checked = settings.localCompletionEnabled,
                    enabled = writesEnabled && settings.enabled,
                    onCheckedChange = { next ->
                        mutateSettings(settings.copy(localCompletionEnabled = next)) {
                            repository.api.updateSuggestionSettings(localCompletionEnabled = next)
                        }
                    }
                )
            }

            Spacer(Modifier.height(12.dp))
            OutlinedButton(
                onClick = { showClearHabitsConfirm = true },
                enabled = writesEnabled,
                shape = RoundedCornerShape(RokBotRadius.pill),
                border = BorderStroke(RokBotSize.border, colors.border),
                colors = ButtonDefaults.outlinedButtonColors(
                    containerColor = colors.bgCard,
                    contentColor = colors.textPrimary
                ),
                contentPadding = PaddingValues(horizontal = 18.dp, vertical = 10.dp)
            ) {
                Text(
                    text = tr("清空学习记录", "Clear Learned Habits"),
                    fontSize = 14.sp,
                    fontWeight = FontWeight.SemiBold
                )
            }

            // Section 3: Quick Phrases
            SectionLabel(tr("自定义常用语", "Quick Phrases"))
            Text(
                text = tr(
                    "常用语显示在 AI 建议之前，在所有设备间同步。空会话仅显示常用语。",
                    "Shown before AI suggestions and synced across devices. Empty chats only show quick phrases."
                ),
                color = colors.textSecondary,
                fontSize = 13.sp,
                lineHeight = 18.sp,
                modifier = Modifier.padding(start = 4.dp, end = 4.dp, bottom = 10.dp)
            )

            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically
            ) {
                OutlinedTextField(
                    value = newPhraseText,
                    onValueChange = { if (it.length <= MAX_QUICK_PHRASE_LEN) newPhraseText = it },
                    placeholder = {
                        Text(
                            text = tr("输入常用语，例如：继续、总结一下", "Add a quick phrase, e.g. Continue"),
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis
                        )
                    },
                    singleLine = true,
                    enabled = writesEnabled,
                    keyboardOptions = KeyboardOptions(imeAction = ImeAction.Done),
                    keyboardActions = KeyboardActions(onDone = { addQuickPhrase() }),
                    shape = RoundedCornerShape(16.dp),
                    modifier = Modifier.weight(1f)
                )
                Spacer(Modifier.width(8.dp))
                Button(
                    onClick = { addQuickPhrase() },
                    enabled = writesEnabled && newPhraseText.trim().isNotEmpty(),
                    shape = RoundedCornerShape(RokBotRadius.pill),
                    colors = ButtonDefaults.buttonColors(
                        containerColor = colors.accent,
                        contentColor = colors.accentText
                    ),
                    contentPadding = PaddingValues(horizontal = 18.dp, vertical = 12.dp),
                    modifier = Modifier.heightIn(min = 48.dp)
                ) {
                    Text(tr("添加", "Add"), fontWeight = FontWeight.SemiBold, fontSize = 14.sp)
                }
            }

            Spacer(Modifier.height(12.dp))
            InsetGroup {
                if (settings.quickPhrases.isEmpty()) {
                    Text(
                        text = tr("暂未添加常用语", "No quick phrases yet"),
                        color = colors.textMuted,
                        fontSize = 13.5.sp,
                        textAlign = TextAlign.Center,
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(vertical = 20.dp, horizontal = 16.dp)
                    )
                } else {
                    val density = LocalDensity.current
                    val rowStepPx = with(density) { 56.dp.toPx() }

                    settings.quickPhrases.forEachIndexed { idx, phrase ->
                        key(phrase.id) {
                        if (idx > 0) InsetDivider()
                        val isDragging = draggingPhraseId == phrase.id
                        val isInlineEditing = inlineEditingId == phrase.id
                        val dismissState = rememberSwipeToDismissBoxState(
                            confirmValueChange = { value ->
                                if (value == SwipeToDismissBoxValue.EndToStart && writesEnabled && !isInlineEditing) {
                                    deletePhraseWithUndo(phrase)
                                    true
                                } else {
                                    false
                                }
                            }
                        )

                        SwipeToDismissBox(
                            state = dismissState,
                            enableDismissFromStartToEnd = false,
                            enableDismissFromEndToStart = writesEnabled && !isInlineEditing && draggingPhraseId == null,
                            backgroundContent = {
                                Box(
                                    modifier = Modifier
                                        .fillMaxSize()
                                        .background(colors.danger.copy(alpha = 0.9f))
                                        .padding(horizontal = 16.dp),
                                    contentAlignment = Alignment.CenterEnd
                                ) {
                                    Icon(
                                        imageVector = Icons.Rounded.DeleteOutline,
                                        contentDescription = tr("删除", "Delete"),
                                        tint = Color.White
                                    )
                                }
                            }
                        ) {
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .zIndex(if (isDragging) 10f else 0f)
                                    .offset { IntOffset(0, if (isDragging) dragOffsetY.roundToInt() else 0) }
                                    .background(if (isDragging) colors.bgSurface2 else colors.bgPaper)
                                    .defaultMinSize(minHeight = 56.dp)
                                    .padding(start = 8.dp, end = 4.dp, top = 4.dp, bottom = 4.dp),
                                verticalAlignment = Alignment.CenterVertically
                            ) {
                                Icon(
                                    imageVector = Icons.Rounded.DragIndicator,
                                    contentDescription = tr("拖动排序", "Drag to reorder"),
                                    tint = colors.textMuted,
                                    modifier = Modifier
                                        .size(32.dp)
                                        .padding(6.dp)
                                        .pointerInput(phrase.id, settings.quickPhrases.size, writesEnabled) {
                                            if (!latestWritesEnabled) return@pointerInput
                                            detectVerticalDragGestures(
                                                onDragStart = {
                                                    reorderController.onDragStart(phrase.id, latestSettings)
                                                    draggingPhraseId = phrase.id
                                                    dragOffsetY = 0f
                                                    haptics.tick()
                                                },
                                                onDragEnd = {
                                                    val plan = reorderController.onDragEnd(latestSettings)
                                                    draggingPhraseId = null
                                                    dragOffsetY = 0f
                                                    if (plan != null) {
                                                        commitReorderedList(plan.reordered, plan.rollbackSnapshot)
                                                    }
                                                },
                                                onDragCancel = {
                                                    val snap = reorderController.onDragCancel()
                                                    draggingPhraseId = null
                                                    dragOffsetY = 0f
                                                    if (snap != null) {
                                                        repository.updateSuggestionSettingsLocal(snap)
                                                    }
                                                },
                                                onVerticalDrag = { change, dragAmount ->
                                                    change.consume()
                                                    val result = reorderController.onVerticalDrag(
                                                        phraseId = phrase.id,
                                                        liveSettings = latestSettings,
                                                        dragAmount = dragAmount,
                                                        rowStepPx = rowStepPx
                                                    )
                                                    dragOffsetY = reorderController.dragOffsetY
                                                    if (result.swapped && result.updatedSettings != null) {
                                                        repository.updateSuggestionSettingsLocal(result.updatedSettings)
                                                        haptics.tick()
                                                    }
                                                }
                                            )
                                        }
                                )
                                if (isInlineEditing) {
                                    OutlinedTextField(
                                        value = editDraft,
                                        onValueChange = { if (it.length <= MAX_QUICK_PHRASE_LEN) editDraft = it },
                                        singleLine = true,
                                        enabled = !isMutating,
                                        keyboardOptions = KeyboardOptions(imeAction = ImeAction.Done),
                                        keyboardActions = KeyboardActions(onDone = { commitInlineEdit(phrase) }),
                                        shape = RoundedCornerShape(RokBotRadius.input),
                                        modifier = Modifier
                                            .weight(1f)
                                            .padding(vertical = 2.dp)
                                    )
                                    IconButton(
                                        onClick = { commitInlineEdit(phrase) },
                                        enabled = !isMutating && editDraft.trim().isNotEmpty(),
                                        modifier = Modifier.size(40.dp)
                                    ) {
                                        Icon(
                                            imageVector = Icons.Rounded.Check,
                                            contentDescription = tr("保存", "Save"),
                                            tint = colors.accent,
                                            modifier = Modifier.size(20.dp)
                                        )
                                    }
                                    IconButton(
                                        onClick = { inlineEditingId = null },
                                        enabled = !isMutating,
                                        modifier = Modifier.size(40.dp)
                                    ) {
                                        Icon(
                                            imageVector = Icons.Rounded.Close,
                                            contentDescription = tr("取消", "Cancel"),
                                            tint = colors.textMuted,
                                            modifier = Modifier.size(20.dp)
                                        )
                                    }
                                } else {
                                    Text(
                                        text = phrase.text,
                                        color = colors.textPrimary,
                                        fontSize = 14.5.sp,
                                        maxLines = 2,
                                        overflow = TextOverflow.Ellipsis,
                                        modifier = Modifier
                                            .weight(1f)
                                            .clickable(enabled = writesEnabled) {
                                                inlineEditingId = phrase.id
                                                editDraft = phrase.text
                                            }
                                            .padding(vertical = 6.dp)
                                    )
                                    IconButton(
                                        onClick = {
                                            inlineEditingId = phrase.id
                                            editDraft = phrase.text
                                        },
                                        enabled = writesEnabled,
                                        modifier = Modifier.size(40.dp)
                                    ) {
                                        Icon(
                                            imageVector = Icons.Rounded.Edit,
                                            contentDescription = tr("编辑", "Edit"),
                                            tint = colors.textSecondary.copy(alpha = if (writesEnabled) 1f else 0.35f),
                                            modifier = Modifier.size(18.dp)
                                        )
                                    }
                                    IconButton(
                                        onClick = { deletePhraseWithUndo(phrase) },
                                        enabled = writesEnabled,
                                        modifier = Modifier.size(40.dp)
                                    ) {
                                        Icon(
                                            imageVector = Icons.Rounded.DeleteOutline,
                                            contentDescription = tr("删除", "Delete"),
                                            tint = colors.danger.copy(alpha = if (writesEnabled) 1f else 0.35f),
                                            modifier = Modifier.size(19.dp)
                                        )
                                    }
                                }
                            }
                        }
                        }
                    }
                }
            }

            Spacer(Modifier.height(32.dp))
        }
    }

    if (showClearHabitsConfirm) {
        AlertDialog(
            onDismissRequest = { if (!isMutating) showClearHabitsConfirm = false },
            containerColor = colors.bgCard,
            title = { Text(tr("清空学习记录？", "Clear Learned Habits?"), color = colors.textPrimary) },
            text = {
                Text(
                    text = tr(
                        "将删除 Host 上为每个 Bot 学到的常用说法和点选记录，常用语不受影响。",
                        "Deletes the habits and pick history learned for every Bot on your Host. Quick phrases are kept."
                    ),
                    color = colors.textSecondary
                )
            },
            confirmButton = {
                TextButton(
                    enabled = !isMutating,
                    onClick = {
                        isMutating = true
                        scope.launch {
                            runCatching { repository.api.clearSuggestionHabits() }
                                .onSuccess {
                                    showClearHabitsConfirm = false
                                    haptics.confirm()
                                    repository.invalidateSuggestionsAndRefresh()
                                    Toast.makeText(
                                        context,
                                        if (isZh) "已清空学习记录" else "Learned habits cleared",
                                        Toast.LENGTH_SHORT
                                    ).show()
                                }
                                .onFailure { err ->
                                    haptics.reject()
                                    Toast.makeText(
                                        context,
                                        (if (isZh) "清空失败：" else "Clear failed: ") + (err.message ?: ""),
                                        Toast.LENGTH_LONG
                                    ).show()
                                }
                            isMutating = false
                        }
                    }
                ) {
                    Text(tr("清空", "Clear"), color = colors.danger)
                }
            },
            dismissButton = {
                TextButton(enabled = !isMutating, onClick = { showClearHabitsConfirm = false }) {
                    Text(tr("取消", "Cancel"), color = colors.textSecondary)
                }
            }
        )
    }

    SnackbarHost(
        hostState = snackbarHostState,
        modifier = Modifier
            .align(Alignment.BottomCenter)
            .navigationBarsPadding()
            .padding(16.dp)
    )
    }
}

/**
 * Native Compose Account Profile subpage (`SettingsSubpageRoute.ACCOUNT_PROFILE`) with:
 * - Centered 88dp circular avatar + edit badge + upload spinner
 * - "Change profile photo" action sheet (Take photo / Choose from Photos / conditional Remove photo / Cancel)
 * - Shared [AdjustPhotoScreen] interactive cropper -> `PUT /local/profile`
 * - Display Name editor + Change Password dialog
 */
@Composable
fun AccountProfileSubpage(
    repository: ChatRepository,
    onBack: () -> Unit,
    onOpenPairing: () -> Unit = {},
    onOpenManageDevices: () -> Unit = {}
) {
    val state by repository.homeState.collectAsState()
    val colors = RokBotPalette
    val context = LocalContext.current
    val isZh = LocalIsChinese.current
    val haptics = rememberRokBotHaptics()
    val scope = rememberCoroutineScope()

    val profile = state.profile
    val storedName = remember { Storage.getAccountDisplayName(context).orEmpty() }
    val username = remember(profile.username) {
        profile.username?.takeIf { it.isNotBlank() } ?: Storage.getAccountUsername(context).orEmpty()
    }
    val role = remember(profile.role) {
        profile.role?.takeIf { it.isNotBlank() } ?: Storage.getAccountRole(context).orEmpty()
    }
    val gatewayUrl = remember(profile.hostName, state.savedAccounts) {
        Storage.getGatewayUrl(context).orEmpty()
    }
    val hostLabel = remember(profile.hostName) {
        val raw = profile.hostName?.takeIf { it.isNotBlank() }
            ?: HostProfile.hostName(context)?.takeIf { it.isNotBlank() }
            ?: gatewayUrl
        raw.replace(Regex("\\b[A-Za-z]+\\s+Bot\\s+Host\\b", RegexOption.IGNORE_CASE), "RokBot Host")
    }

    var displayName by remember(profile.displayName) {
        mutableStateOf(profile.displayName.ifBlank { storedName })
    }
    var uploadingAvatar by remember { mutableStateOf(false) }
    var savingName by remember { mutableStateOf(false) }
    var showPhotoSheet by remember { mutableStateOf(false) }
    var pendingCropUri by remember { mutableStateOf<Uri?>(null) }
    var pendingCameraUri by remember { mutableStateOf<Uri?>(null) }
    var showCameraPermissionRationale by remember { mutableStateOf(false) }
    var showChangePassword by remember { mutableStateOf(false) }
    var showRevokeConfirm by remember { mutableStateOf(false) }
    var revokingDevice by remember { mutableStateOf(false) }

    val takePictureLauncher = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.TakePicture()
    ) { success ->
        val uri = pendingCameraUri
        if (success && uri != null) {
            pendingCropUri = uri
        } else {
            pendingCameraUri = null
        }
    }

    fun launchCameraCapture() {
        runCatching {
            val dir = File(context.cacheDir, "camera_avatars").apply { mkdirs() }
            val file = File(dir, "profile_${System.currentTimeMillis()}.jpg")
            val uri = FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", file)
            pendingCameraUri = uri
            takePictureLauncher.launch(uri)
        }.onFailure { err ->
            Toast.makeText(
                context,
                (if (isZh) "无法启动相机：" else "Couldn't open camera: ") + (err.message ?: ""),
                Toast.LENGTH_LONG
            ).show()
        }
    }

    val cameraPermissionLauncher = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.RequestPermission()
    ) { granted ->
        if (granted) {
            launchCameraCapture()
        } else {
            showCameraPermissionRationale = true
        }
    }

    val visualMediaLauncher = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.PickVisualMedia()
    ) { uri ->
        if (uri != null) pendingCropUri = uri
    }

    val getContentLauncher = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.GetContent()
    ) { uri ->
        if (uri != null) pendingCropUri = uri
    }

    fun launchPhotoPicker() {
        runCatching {
            visualMediaLauncher.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly))
        }.onFailure {
            runCatching { getContentLauncher.launch("image/*") }
                .onFailure { err ->
                    Toast.makeText(
                        context,
                        (if (isZh) "无法打开相册：" else "Couldn't open photos: ") + (err.message ?: ""),
                        Toast.LENGTH_LONG
                    ).show()
                }
        }
    }

    fun requestCameraOrLaunch() {
        val granted = ContextCompat.checkSelfPermission(context, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED
        if (granted) {
            launchCameraCapture()
        } else {
            cameraPermissionLauncher.launch(Manifest.permission.CAMERA)
        }
    }

    // Full-screen AdjustPhotoScreen when user picked/captured an image
    pendingCropUri?.let { uri ->
        AdjustPhotoScreen(
            imageUri = uri,
            onDismiss = { pendingCropUri = null },
            onChooseAnother = {
                pendingCropUri = null
                launchPhotoPicker()
            },
            onConfirm = { pngBase64, previewBitmap ->
                if (!previewBitmap.isRecycled) previewBitmap.recycle()
                pendingCropUri = null
                uploadingAvatar = true
                val dataUrl = "data:image/png;base64,$pngBase64"
                scope.launch {
                    runCatching {
                        repository.updateProfile(
                            displayName = displayName.trim().takeIf { it.isNotBlank() },
                            avatarDataUrl = dataUrl
                        )
                    }.onSuccess {
                        haptics.confirm()
                        Toast.makeText(context, if (isZh) "头像已更新" else "Profile photo updated", Toast.LENGTH_SHORT).show()
                    }.onFailure { err ->
                        haptics.reject()
                        Toast.makeText(
                            context,
                            (if (isZh) "上传头像失败：" else "Failed to upload photo: ") + (err.message ?: ""),
                            Toast.LENGTH_LONG
                        ).show()
                    }
                    uploadingAvatar = false
                }
            }
        )
        return
    }

    val avatarUrl = profile.avatarDataUrl?.takeIf { it.isNotBlank() }
    val avatarLabel = displayName.ifBlank { profile.displayName.ifBlank { username.ifBlank { "RokBot" } } }

    SubpageScaffold(title = tr("账号与安全", "Account & Security"), onBack = onBack) {
        Column(
            modifier = Modifier
                .weight(1f)
                .verticalScroll(rememberScrollState()),
            horizontalAlignment = Alignment.CenterHorizontally
        ) {
            Spacer(Modifier.height(14.dp))

            // Centered 88dp circular avatar with bottom-right edit badge + upload spinner
            Box(
                modifier = Modifier
                    .size(92.dp)
                    .semantics { contentDescription = "account_profile_avatar" }
                    .clickable(enabled = !uploadingAvatar) { showPhotoSheet = true },
                contentAlignment = Alignment.Center
            ) {
                Box(
                    modifier = Modifier
                        .size(88.dp)
                        .clip(CircleShape)
                ) {
                    SingleAvatarCore(
                        id = Storage.getDeviceId(context) ?: "user",
                        name = avatarLabel,
                        avatarUrl = avatarUrl,
                        size = 88.dp
                    )
                    if (uploadingAvatar) {
                        Box(
                            modifier = Modifier
                                .fillMaxSize()
                                .background(Color.Black.copy(alpha = 0.45f)),
                            contentAlignment = Alignment.Center
                        ) {
                            CircularProgressIndicator(
                                modifier = Modifier.size(28.dp),
                                strokeWidth = 2.5.dp,
                                color = Color.White
                            )
                        }
                    }
                }
                Box(
                    modifier = Modifier
                        .align(Alignment.BottomEnd)
                        .size(30.dp)
                        .clip(CircleShape)
                        .background(colors.accent)
                        .border(2.dp, colors.bgPaper, CircleShape),
                    contentAlignment = Alignment.Center
                ) {
                    Icon(
                        imageVector = Icons.Rounded.Edit,
                        contentDescription = tr("更换头像", "Change profile photo"),
                        tint = colors.accentText,
                        modifier = Modifier.size(15.dp)
                    )
                }
            }

            Spacer(Modifier.height(10.dp))
            Text(
                text = tr("点击头像更换照片", "Tap avatar to change photo"),
                color = colors.textSecondary,
                fontSize = 12.5.sp
            )

            // Account identity metadata: @username + Admin/Member pill + Host
            if (username.isNotBlank() || role.isNotBlank()) {
                Spacer(Modifier.height(10.dp))
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp)
                ) {
                    if (username.isNotBlank()) {
                        Text(
                            text = "@$username",
                            color = colors.textSecondary,
                            fontSize = 13.5.sp,
                            fontWeight = FontWeight.Medium
                        )
                    }
                    if (role.isNotBlank()) {
                        val isAdmin = role.equals("admin", ignoreCase = true)
                        Surface(
                            shape = RoundedCornerShape(RokBotRadius.pill),
                            color = if (isAdmin) colors.accent.copy(alpha = 0.12f) else colors.bgSurface2,
                            border = BorderStroke(RokBotSize.border, colors.border)
                        ) {
                            Text(
                                text = if (isAdmin) tr("管理员", "Admin") else tr("成员", "Member"),
                                color = colors.textPrimary,
                                fontSize = 11.5.sp,
                                fontWeight = FontWeight.SemiBold,
                                modifier = Modifier.padding(horizontal = 10.dp, vertical = 3.dp)
                            )
                        }
                    }
                }
            }
            if (hostLabel.isNotBlank()) {
                Spacer(Modifier.height(4.dp))
                Text(
                    text = hostLabel,
                    color = colors.textMuted,
                    fontSize = 12.sp,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis
                )
            }

            Spacer(Modifier.height(18.dp))

            // Display Name Editor Card
            SectionLabel(tr("显示名称", "Display Name"))
            InsetGroup {
                Column(
                    modifier = Modifier.padding(14.dp),
                    verticalArrangement = Arrangement.spacedBy(12.dp)
                ) {
                    OutlinedTextField(
                        value = displayName,
                        onValueChange = { if (it.length <= 60) displayName = it },
                        placeholder = { Text(tr("输入显示名称", "Enter display name")) },
                        singleLine = true,
                        enabled = !savingName,
                        shape = RoundedCornerShape(RokBotRadius.input),
                        modifier = Modifier.fillMaxWidth()
                    )
                    Button(
                        onClick = {
                            val trimmed = displayName.trim()
                            if (trimmed.isEmpty()) {
                                Toast.makeText(context, if (isZh) "名称不能为空" else "Display name cannot be empty", Toast.LENGTH_SHORT).show()
                                return@Button
                            }
                            savingName = true
                            scope.launch {
                                runCatching { repository.updateProfile(displayName = trimmed) }
                                    .onSuccess {
                                        haptics.confirm()
                                        Toast.makeText(context, if (isZh) "资料已保存" else "Profile saved", Toast.LENGTH_SHORT).show()
                                    }
                                    .onFailure { err ->
                                        haptics.reject()
                                        Toast.makeText(
                                            context,
                                            (if (isZh) "保存失败：" else "Save failed: ") + (err.message ?: ""),
                                            Toast.LENGTH_LONG
                                        ).show()
                                    }
                                savingName = false
                            }
                        },
                        enabled = !savingName && displayName.trim().isNotEmpty(),
                        shape = RoundedCornerShape(RokBotRadius.pill),
                        colors = ButtonDefaults.buttonColors(
                            containerColor = colors.accent,
                            contentColor = colors.accentText
                        ),
                        modifier = Modifier
                            .fillMaxWidth()
                            .height(46.dp)
                    ) {
                        if (savingName) {
                            CircularProgressIndicator(
                                modifier = Modifier.size(16.dp),
                                strokeWidth = 2.dp,
                                color = colors.accentText
                            )
                            Spacer(Modifier.width(8.dp))
                        }
                        Text(
                            text = if (savingName) tr("保存中…", "Saving…") else tr("保存资料", "Save Profile"),
                            fontWeight = FontWeight.SemiBold,
                            fontSize = 14.5.sp
                        )
                    }
                }
            }

            // Security / Change Password & Devices
            SectionLabel(tr("安全与设备", "Security & Devices"))
            InsetGroup {
                InsetNavRow(
                    title = tr("修改密码", "Change Password"),
                    subtitle = tr("修改当前账号的 Host 登录密码", "Update your Host account password"),
                    leadingIcon = Icons.Rounded.Key,
                    onClick = { showChangePassword = true }
                )
                InsetDivider()
                InsetNavRow(
                    title = tr("管理已登录设备", "Manage Devices"),
                    subtitle = tr("查看并撤销账号下的其他设备会话", "Inspect & revoke signed-in devices"),
                    leadingIcon = Icons.Rounded.Devices,
                    onClick = onOpenManageDevices
                )
                InsetDivider()
                InsetNavRow(
                    title = tr("撤销本设备", "Revoke this device"),
                    leadingIcon = Icons.Rounded.PhonelinkErase,
                    titleColor = colors.danger,
                    trailingIcon = null,
                    enabled = !revokingDevice,
                    onClick = { showRevokeConfirm = true }
                )
            }

            Spacer(Modifier.height(32.dp))
        }
    }

    if (showPhotoSheet) {
        ModalBottomSheet(
            onDismissRequest = { showPhotoSheet = false },
            containerColor = colors.bgHeader,
            shape = RoundedCornerShape(topStart = RokBotRadius.sheet, topEnd = RokBotRadius.sheet)
        ) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 16.dp, vertical = 6.dp)
            ) {
                Text(
                    text = tr("更换头像", "Change profile photo"),
                    color = colors.textPrimary,
                    fontSize = 18.sp,
                    fontWeight = FontWeight.Bold,
                    modifier = Modifier.padding(bottom = 12.dp)
                )
                InsetGroup {
                    InsetNavRow(
                        title = tr("拍照", "Take photo"),
                        leadingIcon = Icons.Rounded.PhotoCamera,
                        onClick = {
                            showPhotoSheet = false
                            requestCameraOrLaunch()
                        }
                    )
                    InsetDivider()
                    InsetNavRow(
                        title = tr("从相册选择", "Choose from Photos"),
                        leadingIcon = Icons.Rounded.PhotoLibrary,
                        onClick = {
                            showPhotoSheet = false
                            launchPhotoPicker()
                        }
                    )
                    if (avatarUrl != null) {
                        InsetDivider()
                        InsetNavRow(
                            title = tr("移除头像", "Remove photo"),
                            leadingIcon = Icons.Rounded.DeleteOutline,
                            titleColor = colors.danger,
                            trailingIcon = null,
                            onClick = {
                                showPhotoSheet = false
                                uploadingAvatar = true
                                scope.launch {
                                    runCatching { repository.deleteProfileAvatar() }
                                        .onSuccess {
                                            haptics.confirm()
                                            Toast.makeText(context, if (isZh) "已移除头像" else "Profile photo removed", Toast.LENGTH_SHORT).show()
                                        }
                                        .onFailure { err ->
                                            haptics.reject()
                                            Toast.makeText(
                                                context,
                                                (if (isZh) "移除失败：" else "Remove failed: ") + (err.message ?: ""),
                                                Toast.LENGTH_LONG
                                            ).show()
                                        }
                                    uploadingAvatar = false
                                }
                            }
                        )
                    }
                }
                Spacer(Modifier.height(10.dp))
                OutlinedButton(
                    onClick = { showPhotoSheet = false },
                    shape = RoundedCornerShape(RokBotRadius.pill),
                    border = BorderStroke(RokBotSize.border, colors.border),
                    colors = ButtonDefaults.outlinedButtonColors(
                        containerColor = colors.bgCard,
                        contentColor = colors.textPrimary
                    ),
                    modifier = Modifier
                        .fillMaxWidth()
                        .height(46.dp)
                ) {
                    Text(tr("取消", "Cancel"), fontWeight = FontWeight.Medium)
                }
                Spacer(Modifier.height(24.dp))
            }
        }
    }

    if (showCameraPermissionRationale) {
        AlertDialog(
            onDismissRequest = { showCameraPermissionRationale = false },
            containerColor = colors.bgCard,
            title = { Text(tr("需要相机权限", "Camera Permission Needed"), color = colors.textPrimary) },
            text = {
                Text(
                    text = tr("请在系统设置中允许 RokBot 使用相机，以拍摄头像照片。", "Allow Camera permission in system settings to take a profile photo."),
                    color = colors.textSecondary
                )
            },
            confirmButton = {
                TextButton(onClick = {
                    showCameraPermissionRationale = false
                    runCatching {
                        val intent = Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS).apply {
                            data = Uri.fromParts("package", context.packageName, null)
                        }
                        context.startActivity(intent)
                    }
                }) {
                    Text(tr("前往设置", "Open Settings"), color = colors.textPrimary)
                }
            },
            dismissButton = {
                TextButton(onClick = { showCameraPermissionRationale = false }) {
                    Text(tr("取消", "Cancel"), color = colors.textSecondary)
                }
            }
        )
    }

    if (showChangePassword) {
        ChangePasswordDialog(
            repository = repository,
            onDismiss = { showChangePassword = false }
        )
    }

    if (showRevokeConfirm) {
        AlertDialog(
            onDismissRequest = { if (!revokingDevice) showRevokeConfirm = false },
            containerColor = colors.bgCard,
            title = { Text(tr("撤销本设备？", "Revoke this device?"), color = colors.textPrimary) },
            text = {
                Text(
                    tr(
                        "将向 Host 申请立即注销设备令牌，注销后需重新登录。",
                        "Requests the Host to invalidate this device token immediately. You'll need to sign in again."
                    ),
                    color = colors.textSecondary
                )
            },
            confirmButton = {
                TextButton(
                    enabled = !revokingDevice,
                    onClick = {
                        haptics.destructiveConfirm()
                        revokingDevice = true
                        scope.launch {
                            runCatching { repository.api.revokeDevice() }
                            revokingDevice = false
                            showRevokeConfirm = false
                            ConnectionHistory.forgetCurrent(context)
                            Storage.clearCredentials(context)
                            AppContextHolder.onPairingChanged()
                        }
                    }
                ) {
                    Text(tr("撤销", "Revoke"), color = colors.danger)
                }
            },
            dismissButton = {
                TextButton(enabled = !revokingDevice, onClick = { showRevokeConfirm = false }) {
                    Text(tr("取消", "Cancel"), color = colors.textSecondary)
                }
            }
        )
    }
}

@Composable
fun ConnectorsSubpage(
    repository: ChatRepository,
    onBack: () -> Unit
) {
    ConnectorsScreen(
        repository = repository,
        onBack = onBack
    )
}

private data class ScenarioMeta(val key: String, val zh: String, val en: String)

private val MODEL_SCENARIO_LIST = listOf(
    ScenarioMeta("suggestions", "输入框建议", "Input suggestions"),
    ScenarioMeta("summarization", "上下文压缩", "Context summarization"),
    ScenarioMeta("memoryExtraction", "记忆提取", "Memory extraction"),
    ScenarioMeta("autoReview", "自动审核", "Auto review"),
    ScenarioMeta("subagent", "子 Agent 执行", "Subagent execution"),
    ScenarioMeta("automation", "定时任务", "Automations"),
    ScenarioMeta("proactive", "主动互动", "Proactive check-ins"),
    ScenarioMeta("voiceCall", "语音通话", "Voice call")
)

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ModelSettingsSubpage(
    repository: ChatRepository,
    onBack: () -> Unit
) {
    val state by repository.homeState.collectAsState()
    val colors = RokBotPalette
    val context = LocalContext.current
    val isZh = LocalIsChinese.current
    val haptics = rememberRokBotHaptics()
    val scope = rememberCoroutineScope()

    val role = remember(state.profile.role, state.isPaired) {
        state.profile.role?.takeIf { it.isNotBlank() } ?: Storage.getAccountRole(context).orEmpty()
    }
    val isAdmin = role.equals("admin", ignoreCase = true)

    var summaryResp by remember { mutableStateOf<ModelSummaryResponse?>(state.modelSummary) }
    var modelResp by remember { mutableStateOf<ModelGetResponse?>(null) }
    var isLoading by remember { mutableStateOf(state.modelSummary == null) }
    var loadError by remember { mutableStateOf<String?>(null) }
    var busyProfileId by remember { mutableStateOf<String?>(null) }
    var testingProfileId by remember { mutableStateOf<String?>(null) }
    var refreshingOAuthProfileId by remember { mutableStateOf<String?>(null) }
    var testResults by remember { mutableStateOf<Map<String, ModelTestResponse>>(emptyMap()) }
    var heroTestStatus by remember { mutableStateOf<Pair<Boolean, String>?>(null) }
    var scenariosExpanded by remember { mutableStateOf(false) }
    var activeScenarioPicker by remember { mutableStateOf<ScenarioMeta?>(null) }
    var botModelsExpanded by remember { mutableStateOf(false) }
    var activeBotModelPicker by remember { mutableStateOf<dev.rokbot.app.data.model.AgentSummary?>(null) }
    var activeBotVoiceModelPicker by remember { mutableStateOf<dev.rokbot.app.data.model.AgentSummary?>(null) }
    var showDefaultModelPicker by remember { mutableStateOf(false) }
    var modelSearchQuery by remember { mutableStateOf("") }
    var modelScopeFilter by remember { mutableStateOf("all") }
    var expandedProviderIds by remember { mutableStateOf<Set<String>>(emptySet()) }
    var favoriteModels by remember { mutableStateOf(dev.rokbot.app.ui.chat.ModelFavoritesStore.load(context)) }
    var catalogByProvider by remember { mutableStateOf<Map<String, List<dev.rokbot.app.data.model.CatalogModelEntry>>>(emptyMap()) }
    var switchingBotModel by remember { mutableStateOf(false) }
    var botModelSwitchError by remember { mutableStateOf<String?>(null) }

    fun reload() {
        scope.launch {
            isLoading = true
            val sumRes = runCatching { repository.refreshModelSummary() ?: repository.api.getModelSummary() }
            sumRes.onSuccess { summary ->
                summaryResp = summary
                loadError = null
                if (summary.canEditDefaultRoute || isAdmin || summary.profiles.isNotEmpty()) {
                    modelResp = runCatching { repository.api.getModelConfig() }.getOrNull()
                }
            }.onFailure { err ->
                // Fallback to /local/model for legacy Hosts or members with allowModelSwitch
                val cfgRes = runCatching { repository.api.getModelConfig() }
                cfgRes.onSuccess {
                    modelResp = it
                    loadError = null
                }.onFailure {
                    loadError = err.message ?: (if (isZh) "无法加载模型配置" else "Failed to load model config")
                }
            }
            isLoading = false
        }
    }

    LaunchedEffect(Unit) { reload() }

    LaunchedEffect(modelResp?.config?.providers) {
        val provs = modelResp?.config?.providers.orEmpty()
        provs.forEach { prov ->
            if (prov.id.isNotBlank() && !catalogByProvider.containsKey(prov.id)) {
                val items = repository.api.fetchModelCatalogModels(prov.id)
                if (items.isNotEmpty()) {
                    catalogByProvider = catalogByProvider + (prov.id to items)
                }
            }
        }
    }

    val effectiveSummary = summaryResp ?: state.modelSummary
    val canEditDefault = effectiveSummary?.canEditDefaultRoute ?: isAdmin
    val providers = modelResp?.config?.providers.orEmpty()
    val providerById = remember(providers) { providers.associateBy { it.id } }
    val summaryProfiles = remember(effectiveSummary, modelResp, providerById) {
        val fromSummary = effectiveSummary?.profiles.orEmpty()
        if (fromSummary.isNotEmpty()) {
            fromSummary
        } else {
            modelResp?.config?.profiles.orEmpty().map { p ->
                val prov = providerById[p.providerId]
                ModelSummaryProfile(
                    id = p.id,
                    name = p.name,
                    providerId = p.providerId,
                    providerName = prov?.name ?: p.providerId,
                    model = p.model,
                    authType = prov?.authType ?: "api-key",
                    accountLabel = prov?.accountLabel,
                    oauthStatus = prov?.oauthStatus,
                    oauthExpiresAtMs = prov?.oauthExpiresAtMs,
                    efforts = p.efforts,
                    contextWindowTokens = p.contextWindowTokens,
                    summaryThresholdTokens = p.summaryThresholdTokens
                )
            }
        }
    }
    val defaultRoute = effectiveSummary?.defaultRoute ?: modelResp?.config?.defaultRoute
    val defaultProfileId = defaultRoute?.profileId.orEmpty()
    val activeEffort = defaultRoute?.effort?.ifBlank { "default" } ?: "default"
    val defaultProfile = summaryProfiles.firstOrNull { it.id == defaultProfileId }
    val defaultProvider = defaultProfile?.let { providerById[it.providerId] }
    val scenarioRoutes = modelResp?.config?.scenarioRoutes.orEmpty()
    val customScenarioCount = MODEL_SCENARIO_LIST.count { !scenarioRoutes[it.key]?.profileId.isNullOrBlank() }

    fun runProfileTest(profId: String, fromHero: Boolean) {
        if (!canEditDefault || testingProfileId != null) return
        testingProfileId = profId
        if (fromHero) heroTestStatus = null
        scope.launch {
            val res = runCatching { repository.api.testModelProfile(profId) }
            res.onSuccess { resp ->
                testResults = testResults + (profId to resp)
                if (fromHero || profId == defaultProfileId) {
                    val preview = resp.replyPreview?.takeIf { it.isNotBlank() }
                        ?: resp.reply?.takeIf { it.isNotBlank() }
                        ?: resp.model.orEmpty()
                    val msg = if (resp.ok) {
                        if (isZh) "响应正常 (${resp.latencyMs}ms)${if (preview.isNotBlank()) " · $preview" else ""}"
                        else "OK (${resp.latencyMs}ms)${if (preview.isNotBlank()) " · $preview" else ""}"
                    } else {
                        resp.error ?: resp.message ?: if (isZh) "模型测试未通过" else "Model test failed"
                    }
                    heroTestStatus = resp.ok to msg
                }
                if (resp.ok) haptics.confirm() else haptics.reject()
            }.onFailure { err ->
                val msg = err.message ?: (if (isZh) "测试失败" else "Test failed")
                testResults = testResults + (profId to ModelTestResponse(ok = false, error = msg))
                if (fromHero || profId == defaultProfileId) heroTestStatus = false to msg
                haptics.reject()
            }
            testingProfileId = null
        }
    }

    fun switchDefault(profileId: String, effort: String) {
        if (!canEditDefault || busyProfileId != null) return
        busyProfileId = profileId
        scope.launch {
            val res = repository.switchDefaultModelRoute(profileId, effort)
            val ok = if (res.isSuccess) {
                true
            } else {
                repository.api.setDefaultModelRoute(profileId, effort)
            }
            busyProfileId = null
            if (ok) {
                haptics.confirm()
                reload()
            } else {
                haptics.reject()
                Toast.makeText(context, if (isZh) "更新模型配置失败" else "Failed to update model config", Toast.LENGTH_SHORT).show()
            }
        }
    }

    fun triggerOAuthRefresh(prof: ModelSummaryProfile) {
        if (!canEditDefault || refreshingOAuthProfileId != null) return
        refreshingOAuthProfileId = prof.id
        haptics.tick()
        scope.launch {
            val res = runCatching {
                repository.api.refreshModelOAuth(
                    profileId = prof.id,
                    providerId = prof.providerId.takeIf { it.isNotBlank() }
                )
            }
            refreshingOAuthProfileId = null
            res.onSuccess { ok ->
                if (ok) {
                    haptics.confirm()
                    Toast.makeText(
                        context,
                        if (isZh) "OAuth 授权已刷新" else "OAuth credentials refreshed",
                        Toast.LENGTH_SHORT
                    ).show()
                    reload()
                } else {
                    haptics.reject()
                    Toast.makeText(
                        context,
                        if (isZh) "OAuth 刷新未成功，请前往 /admin/#models 重新授权" else "OAuth refresh failed — re-auth in /admin/#models",
                        Toast.LENGTH_LONG
                    ).show()
                }
            }.onFailure { err ->
                haptics.reject()
                val detail = err.message?.takeIf { it.isNotBlank() }
                val msg = if (detail != null) {
                    if (isZh) "刷新失败：$detail（如授权已失效请前往 /admin/#models）"
                    else "Refresh failed: $detail (re-auth in /admin/#models if revoked)"
                } else {
                    if (isZh) "OAuth 刷新失败，请前往 /admin/#models 重新授权"
                    else "OAuth refresh failed — re-auth in /admin/#models"
                }
                Toast.makeText(context, msg, Toast.LENGTH_LONG).show()
            }
        }
    }

    val refreshAngleState: State<Float>? = if (isLoading) {
        val refreshSpin = rememberInfiniteTransition(label = "models_settings_refresh")
        refreshSpin.animateFloat(
            initialValue = 0f,
            targetValue = 360f,
            animationSpec = infiniteRepeatable(
                animation = tween(durationMillis = 850, easing = LinearEasing),
                repeatMode = RepeatMode.Restart
            ),
            label = "models_settings_refresh_angle"
        )
    } else {
        null
    }
    SubpageScaffold(
        title = tr("模型", "Models"),
        onBack = onBack,
        trailingAction = {
            IconButton(
                onClick = { haptics.tick(); reload() },
                enabled = !isLoading
            ) {
                Icon(
                    Icons.Rounded.Refresh,
                    contentDescription = tr("刷新", "Refresh"),
                    tint = colors.textSecondary,
                    modifier = Modifier.graphicsLayer { rotationZ = refreshAngleState?.value ?: 0f }
                )
            }
        }
    ) {
        Column(
            modifier = Modifier
                .weight(1f)
                .verticalScroll(rememberScrollState()),
            verticalArrangement = Arrangement.spacedBy(12.dp)
        ) {
            if (loadError != null) {
                Surface(
                    shape = RoundedCornerShape(14.dp),
                    color = colors.danger.copy(alpha = 0.1f),
                    border = BorderStroke(RokBotSize.border, colors.danger.copy(alpha = 0.35f)),
                    modifier = Modifier.fillMaxWidth()
                ) {
                    Row(modifier = Modifier.padding(12.dp), verticalAlignment = Alignment.CenterVertically) {
                        Text(loadError.orEmpty(), color = colors.danger, fontSize = 13.sp, modifier = Modifier.weight(1f))
                        TextButton(onClick = { reload() }) { Text(tr("重试", "Retry"), color = colors.textPrimary) }
                    }
                }
            }

            if (!canEditDefault && !isLoading) {
                Surface(
                    shape = RoundedCornerShape(14.dp),
                    color = colors.bgSurface2,
                    border = BorderStroke(RokBotSize.border, colors.border),
                    modifier = Modifier.fillMaxWidth()
                ) {
                    Row(
                        modifier = Modifier.padding(12.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(10.dp)
                    ) {
                        Icon(Icons.Rounded.Info, contentDescription = null, tint = colors.textPrimary, modifier = Modifier.size(18.dp))
                        Text(
                            text = tr(
                                "当前账号可查看 Host 默认模型与可用模型档案；修改默认路由需管理员权限，你仍可在 Bot 详情设置中为单个 Bot 切换模型。",
                                "You can view the Host default model and available profiles. Changing the default route requires admin access; you can still switch models per bot inside Bot Settings."
                            ),
                            color = colors.textSecondary,
                            fontSize = 12.5.sp,
                            lineHeight = 17.sp
                        )
                    }
                }
            }

            // 1. Hero Active Model Card
            val heroProviderName = defaultProvider?.name ?: defaultProfile?.providerName.orEmpty()
            val heroBrandId = resolveProfileBrandKey(
                model = defaultProfile?.model.orEmpty(),
                profileName = defaultProfile?.name.orEmpty(),
                providerName = heroProviderName,
                providerBaseUrl = defaultProvider?.baseUrl.orEmpty(),
                oauthProviderId = defaultProvider?.oauthProviderId.orEmpty()
            )
            val heroContextLabel = dev.rokbot.app.ui.chat.formatShortContextWindow(defaultProfile?.contextWindowTokens)
            InsetGroup {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(16.dp),
                    verticalArrangement = Arrangement.spacedBy(12.dp)
                ) {
                    // Identity row (full width, no crammed trailing buttons)
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        ModelBrandIcon(
                            brandKey = heroBrandId,
                            fallbackLabel = defaultProfile?.name?.ifBlank { defaultProfile.model } ?: heroProviderName.ifBlank { "AI" },
                            size = 46.dp,
                            framed = true,
                            isProviderFallback = defaultProfile == null
                        )
                        Spacer(Modifier.width(12.dp))
                        Column(
                            modifier = Modifier.weight(1f),
                            verticalArrangement = Arrangement.spacedBy(3.dp)
                        ) {
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(6.dp)
                            ) {
                                Text(tr("当前默认模型", "Active Default"), color = colors.textMuted, fontSize = 11.5.sp)
                                Surface(
                                    shape = RoundedCornerShape(RokBotRadius.pill),
                                    color = if (defaultProfile != null) colors.success.copy(alpha = 0.14f) else colors.warning.copy(alpha = 0.14f)
                                ) {
                                    Row(
                                        modifier = Modifier.padding(horizontal = 7.dp, vertical = 2.dp),
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.spacedBy(4.dp)
                                    ) {
                                        Box(
                                            modifier = Modifier
                                                .size(5.dp)
                                                .clip(CircleShape)
                                                .background(if (defaultProfile != null) colors.success else colors.warning)
                                        )
                                        Text(
                                            text = if (defaultProfile != null) tr("已就绪", "Active") else tr("未指定", "Unset"),
                                            color = if (defaultProfile != null) colors.success else colors.warning,
                                            fontSize = 10.5.sp,
                                            fontWeight = FontWeight.SemiBold
                                        )
                                    }
                                }
                                if (!heroContextLabel.isNullOrBlank()) {
                                    Surface(
                                        shape = RoundedCornerShape(RokBotRadius.pill),
                                        color = colors.bgSurface2
                                    ) {
                                        Text(
                                            text = heroContextLabel,
                                            color = colors.textSecondary,
                                            fontSize = 10.sp,
                                            fontWeight = FontWeight.Medium,
                                            modifier = Modifier.padding(horizontal = 6.dp, vertical = 2.dp)
                                        )
                                    }
                                }
                                defaultProfile?.let {
                                    QuickAuthBadge(
                                        authType = it.authType,
                                        accountLabel = it.accountLabel,
                                        oauthStatus = it.oauthStatus,
                                        oauthExpiresAtMs = it.oauthExpiresAtMs
                                    )
                                }
                            }
                            Text(
                                text = defaultProfile?.let {
                                    dev.rokbot.app.ui.chat.stripProviderNamePrefix(it.name, it.model, heroProviderName)
                                } ?: if (summaryProfiles.isNotEmpty() || modelResp?.configured == true) {
                                    tr("已配置", "Configured")
                                } else {
                                    tr("尚未配置默认模型", "Not configured")
                                },
                                color = colors.textPrimary,
                                fontSize = 17.5.sp,
                                fontWeight = FontWeight.Bold,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis
                            )
                            val subLine = listOfNotNull(
                                heroProviderName.takeIf { it.isNotBlank() },
                                defaultProfile?.model?.takeIf { it.isNotBlank() }
                            ).joinToString(" · ")
                            if (subLine.isNotBlank()) {
                                Text(
                                    text = subLine,
                                    color = colors.textSecondary,
                                    fontSize = 12.sp,
                                    fontFamily = FontFamily.Monospace,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis
                                )
                            }
                        }
                    }

                    // Balanced full-width action row
                    if (defaultProfile != null && canEditDefault) {
                        val isHeroTesting = testingProfileId == defaultProfile.id
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.spacedBy(8.dp)
                        ) {
                            Surface(
                                onClick = { haptics.tick(); showDefaultModelPicker = true },
                                shape = RoundedCornerShape(12.dp),
                                color = colors.accent,
                                modifier = Modifier.weight(1f).height(38.dp)
                            ) {
                                Row(
                                    modifier = Modifier.fillMaxSize().padding(horizontal = 12.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.Center
                                ) {
                                    Icon(
                                        Icons.Rounded.SwapHoriz,
                                        contentDescription = null,
                                        tint = colors.accentText,
                                        modifier = Modifier.size(16.dp)
                                    )
                                    Spacer(Modifier.width(6.dp))
                                    Text(
                                        text = tr("切换模型", "Switch Model"),
                                        color = colors.accentText,
                                        fontSize = 13.sp,
                                        fontWeight = FontWeight.SemiBold,
                                        maxLines = 1
                                    )
                                }
                            }
                            Surface(
                                onClick = { if (!isHeroTesting) { haptics.tick(); runProfileTest(defaultProfile.id, fromHero = true) } },
                                shape = RoundedCornerShape(12.dp),
                                color = colors.bgSurface2,
                                border = BorderStroke(0.75.dp, colors.border),
                                modifier = Modifier.height(38.dp)
                            ) {
                                Row(
                                    modifier = Modifier.padding(horizontal = 14.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.Center
                                ) {
                                    if (isHeroTesting) {
                                        CircularProgressIndicator(
                                            modifier = Modifier.size(13.dp),
                                            strokeWidth = 1.6.dp,
                                            color = colors.textPrimary
                                        )
                                    } else {
                                        Icon(
                                            Icons.Rounded.Bolt,
                                            contentDescription = null,
                                            tint = colors.textPrimary,
                                            modifier = Modifier.size(15.dp)
                                        )
                                    }
                                    Spacer(Modifier.width(5.dp))
                                    Text(
                                        text = if (isHeroTesting) tr("测试中…", "Testing…") else tr("测试连通", "Test"),
                                        color = colors.textPrimary,
                                        fontSize = 13.sp,
                                        fontWeight = FontWeight.Medium,
                                        maxLines = 1
                                    )
                                }
                            }
                        }
                    }

                    // Stacked Reasoning Effort Pills (shows all effort options)
                    val heroEffortChoices = remember(defaultProfile) {
                        val raw = defaultProfile?.efforts.orEmpty()
                        val list = if (raw.isNotEmpty()) raw else listOf("low", "medium", "high")
                        (listOf("default") + list).distinct()
                    }
                    if (defaultProfile != null && canEditDefault) {
                        InsetDivider()
                        Column(
                            modifier = Modifier.fillMaxWidth(),
                            verticalArrangement = Arrangement.spacedBy(8.dp)
                        ) {
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.SpaceBetween
                            ) {
                                Text(
                                    tr("推理强度", "Reasoning effort"),
                                    color = colors.textSecondary,
                                    fontSize = 12.sp,
                                    fontWeight = FontWeight.Medium
                                )
                                Text(
                                    formatEffortLabel(activeEffort, isZh),
                                    color = colors.textMuted,
                                    fontSize = 11.5.sp,
                                    fontWeight = FontWeight.Medium
                                )
                            }
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .clip(RoundedCornerShape(12.dp))
                                    .background(colors.bgSurface2)
                                    .holdBackSwipeWhileDragging()
                                    .horizontalScroll(rememberScrollState())
                                    .padding(3.dp),
                                horizontalArrangement = Arrangement.spacedBy(3.dp)
                            ) {
                                heroEffortChoices.forEach { efKey ->
                                    val selected = activeEffort == efKey
                                    Surface(
                                        onClick = {
                                            if (!selected) {
                                                haptics.tick()
                                                switchDefault(defaultProfile.id, efKey)
                                            }
                                        },
                                        shape = RoundedCornerShape(9.dp),
                                        color = if (selected) colors.bgCard else Color.Transparent,
                                        border = if (selected) BorderStroke(0.6.dp, colors.border.copy(alpha = 0.7f)) else null
                                    ) {
                                        Text(
                                            text = formatEffortLabel(efKey, isZh),
                                            color = if (selected) colors.textPrimary else colors.textMuted,
                                            fontSize = 12.sp,
                                            fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Medium,
                                            maxLines = 1,
                                            modifier = Modifier.padding(horizontal = 12.dp, vertical = 6.dp)
                                        )
                                    }
                                }
                            }
                        }
                    }

                    heroTestStatus?.let { (ok, msg) ->
                        val bannerColor = if (ok) colors.success else colors.danger
                        Surface(
                            shape = RoundedCornerShape(10.dp),
                            color = bannerColor.copy(alpha = 0.11f),
                            modifier = Modifier.fillMaxWidth()
                        ) {
                            Row(
                                modifier = Modifier.padding(horizontal = 10.dp, vertical = 8.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(7.dp)
                            ) {
                                Icon(
                                    imageVector = if (ok) Icons.Rounded.CheckCircle else Icons.Rounded.ErrorOutline,
                                    contentDescription = null,
                                    tint = bannerColor,
                                    modifier = Modifier.size(15.dp)
                                )
                                Text(
                                    text = msg,
                                    color = bannerColor,
                                    fontSize = 12.sp,
                                    maxLines = 2,
                                    overflow = TextOverflow.Ellipsis,
                                    modifier = Modifier.weight(1f)
                                )
                            }
                        }
                    }
                }
            }

            // 2. Provider-Grouped Collapsible Model Cards with official vendor icons
            if (summaryProfiles.isNotEmpty()) {
                val (filteredGroups, _) = remember(summaryProfiles, providers, modelScopeFilter, modelSearchQuery, favoriteModels) {
                    dev.rokbot.app.ui.chat.filterAndGroupHostModels(
                        profiles = summaryProfiles,
                        providers = providers,
                        scope = modelScopeFilter,
                        query = modelSearchQuery,
                        favorites = favoriteModels,
                        includeCatalog = false
                    )
                }
                val railProvItems = remember(summaryProfiles, providers) {
                    val map = linkedMapOf<String, Triple<String, String, String>>()
                    providers.forEach {
                        map[it.id] = Triple(it.name.ifBlank { it.id }, it.baseUrl, it.oauthProviderId.orEmpty())
                    }
                    summaryProfiles.forEach { p ->
                        val pid = p.providerId.ifBlank { "default" }
                        if (!map.containsKey(pid)) {
                            map[pid] = Triple(p.providerName.ifBlank { pid }, "", "")
                        }
                    }
                    map.entries.map { (id, meta) -> Triple(id, meta.first, meta.second to meta.third) }
                }
                val favCount = remember(summaryProfiles, favoriteModels) {
                    summaryProfiles.count { p ->
                        val pid = p.providerId.ifBlank { "default" }
                        dev.rokbot.app.ui.chat.favoriteModelKey(pid, p.model) in favoriteModels
                    }
                }
                val canToggleAll = modelSearchQuery.isBlank() && modelScopeFilter == "all" && filteredGroups.isNotEmpty()
                val allExpanded = canToggleAll && filteredGroups.all { it.providerId in expandedProviderIds }
                val activeRowBg = if (colors.isDark) {
                    Color(0xFF818CF8).copy(alpha = 0.13f)
                } else {
                    Color(0xFF4F46E5).copy(alpha = 0.055f)
                }
                val activeBarColor = if (colors.isDark) Color(0xFF818CF8) else Color(0xFF4F46E5)

                val expiredOAuthProfiles = remember(summaryProfiles) {
                    summaryProfiles.filter { isOAuthTokenExpired(it.authType, it.oauthStatus, it.oauthExpiresAtMs) }
                }
                if (expiredOAuthProfiles.isNotEmpty()) {
                    val targetOAuthProfile = expiredOAuthProfiles.first()
                    val isRefreshingBanner = refreshingOAuthProfileId == targetOAuthProfile.id
                    Surface(
                        shape = RoundedCornerShape(14.dp),
                        color = colors.warning.copy(alpha = if (colors.isDark) 0.16f else 0.10f),
                        border = BorderStroke(RokBotSize.border, colors.warning.copy(alpha = 0.40f)),
                        modifier = Modifier.fillMaxWidth()
                    ) {
                        Row(
                            modifier = Modifier.padding(12.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(10.dp)
                        ) {
                            Icon(Icons.Rounded.WarningAmber, contentDescription = null, tint = colors.warning, modifier = Modifier.size(18.dp))
                            Text(
                                text = if (canEditDefault) {
                                    tr(
                                        "检测到 OAuth 模型授权已过期或异常，可点击右侧刷新或前往 Host 管理后台 (/admin/#models) 重新授权。",
                                        "OAuth authorization has expired for a model profile. Refresh now or re-auth in Host Admin (/admin/#models)."
                                    )
                                } else {
                                    tr(
                                        "检测到 OAuth 模型授权已过期或异常，请前往 Host 管理后台 (/admin/#models) 重新授权。",
                                        "OAuth authorization has expired for a model profile. Re-authenticate in Host Admin (/admin/#models)."
                                    )
                                },
                                color = colors.warning,
                                fontSize = 12.5.sp,
                                lineHeight = 17.sp,
                                modifier = Modifier.weight(1f)
                            )
                            if (canEditDefault) {
                                Surface(
                                    onClick = { triggerOAuthRefresh(targetOAuthProfile) },
                                    enabled = refreshingOAuthProfileId == null,
                                    shape = RoundedCornerShape(RokBotRadius.pill),
                                    color = colors.warning.copy(alpha = if (colors.isDark) 0.28f else 0.18f),
                                    border = BorderStroke(RokBotSize.border, colors.warning.copy(alpha = 0.45f))
                                ) {
                                    Text(
                                        text = if (isRefreshingBanner) "…" else tr("刷新", "Refresh"),
                                        color = colors.warning,
                                        fontSize = 11.5.sp,
                                        fontWeight = FontWeight.SemiBold,
                                        modifier = Modifier.padding(horizontal = 10.dp, vertical = 5.dp)
                                    )
                                }
                            }
                        }
                    }
                }

                // Header row with count pill & expand/collapse all toggle
                Row(
                    modifier = Modifier.fillMaxWidth().padding(horizontal = 4.dp, vertical = 2.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp)
                ) {
                    Text(
                        text = tr("可用模型", "Available Models"),
                        color = colors.textSecondary,
                        fontSize = 13.sp,
                        fontWeight = FontWeight.SemiBold
                    )
                    Surface(
                        shape = RoundedCornerShape(RokBotRadius.pill),
                        color = colors.bgSurface2
                    ) {
                        Text(
                            text = "${summaryProfiles.size}",
                            color = colors.textMuted,
                            fontSize = 11.sp,
                            fontWeight = FontWeight.Medium,
                            modifier = Modifier.padding(horizontal = 7.dp, vertical = 1.dp)
                        )
                    }
                    Spacer(Modifier.weight(1f))
                    if (canToggleAll) {
                        Text(
                            text = if (allExpanded) tr("收起全部", "Collapse all") else tr("展开全部", "Expand all"),
                            color = colors.textSecondary,
                            fontSize = 12.sp,
                            fontWeight = FontWeight.Medium,
                            modifier = Modifier
                                .clip(RoundedCornerShape(8.dp))
                                .clickable {
                                    haptics.tick()
                                    expandedProviderIds = if (allExpanded) {
                                        emptySet()
                                    } else {
                                        filteredGroups.map { it.providerId }.toSet()
                                    }
                                }
                                .padding(horizontal = 6.dp, vertical = 3.dp)
                        )
                    }
                }

                // Search bar
                Surface(
                    shape = RoundedCornerShape(14.dp),
                    color = colors.bgCard,
                    border = BorderStroke(0.75.dp, colors.border),
                    modifier = Modifier.fillMaxWidth().height(42.dp)
                ) {
                    Row(
                        modifier = Modifier.fillMaxWidth().padding(horizontal = 13.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp)
                    ) {
                        Icon(Icons.Rounded.Search, contentDescription = null, tint = colors.textMuted, modifier = Modifier.size(17.dp))
                        Box(modifier = Modifier.weight(1f)) {
                            if (modelSearchQuery.isEmpty()) {
                                Text(tr("筛选，或输入任意模型 ID...", "Filter, or enter any model ID..."), color = colors.textMuted, fontSize = 13.5.sp)
                            }
                            androidx.compose.foundation.text.BasicTextField(
                                value = modelSearchQuery,
                                onValueChange = { modelSearchQuery = it },
                                singleLine = true,
                                textStyle = androidx.compose.ui.text.TextStyle(color = colors.textPrimary, fontSize = 13.5.sp),
                                cursorBrush = androidx.compose.ui.graphics.SolidColor(colors.textPrimary),
                                modifier = Modifier.fillMaxWidth()
                            )
                        }
                        if (modelSearchQuery.isNotEmpty()) {
                            Icon(
                                Icons.Rounded.Close,
                                contentDescription = tr("清空", "Clear"),
                                tint = colors.textMuted,
                                modifier = Modifier.size(17.dp).clip(CircleShape).clickable { modelSearchQuery = "" }
                            )
                        }
                    }
                }

                // Horizontal filter chips with bare official icons + provider labels
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .holdBackSwipeWhileDragging()
                        .horizontalScroll(rememberScrollState()),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp)
                ) {
                    val allActive = modelScopeFilter == "all"
                    Surface(
                        onClick = { haptics.tick(); modelScopeFilter = "all" },
                        shape = RoundedCornerShape(10.dp),
                        color = if (allActive) colors.accent else colors.bgCard,
                        border = if (allActive) null else BorderStroke(0.75.dp, colors.border),
                        modifier = Modifier.height(34.dp)
                    ) {
                        Row(
                            modifier = Modifier.padding(horizontal = 11.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(5.dp)
                        ) {
                            Icon(
                                Icons.Rounded.GridView,
                                contentDescription = null,
                                tint = if (allActive) colors.accentText else colors.textSecondary,
                                modifier = Modifier.size(14.dp)
                            )
                            Text(
                                tr("全部", "All"),
                                color = if (allActive) colors.accentText else colors.textSecondary,
                                fontSize = 12.sp,
                                fontWeight = if (allActive) FontWeight.SemiBold else FontWeight.Medium,
                                maxLines = 1
                            )
                        }
                    }
                    val favActive = modelScopeFilter == "fav"
                    Surface(
                        onClick = { haptics.tick(); modelScopeFilter = "fav" },
                        shape = RoundedCornerShape(10.dp),
                        color = if (favActive) colors.accent else colors.bgCard,
                        border = if (favActive) null else BorderStroke(0.75.dp, colors.border),
                        modifier = Modifier.height(34.dp)
                    ) {
                        Row(
                            modifier = Modifier.padding(horizontal = 11.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(5.dp)
                        ) {
                            Icon(
                                if (favActive) Icons.Rounded.Star else Icons.Rounded.StarOutline,
                                contentDescription = null,
                                tint = if (favActive) colors.accentText else colors.textSecondary,
                                modifier = Modifier.size(14.dp)
                            )
                            Text(
                                if (favCount > 0) "${tr("收藏", "Favorites")} $favCount" else tr("收藏", "Favorites"),
                                color = if (favActive) colors.accentText else colors.textSecondary,
                                fontSize = 12.sp,
                                fontWeight = if (favActive) FontWeight.SemiBold else FontWeight.Medium,
                                maxLines = 1
                            )
                        }
                    }
                    if (railProvItems.isNotEmpty()) {
                        Box(
                            modifier = Modifier
                                .padding(horizontal = 2.dp)
                                .width(1.dp)
                                .height(18.dp)
                                .background(colors.border)
                        )
                    }
                    railProvItems.forEach { (pid, pLabel, urls) ->
                        val (pBase, pOAuthId) = urls
                        val active = modelScopeFilter == pid
                        Surface(
                            onClick = {
                                haptics.tick()
                                modelScopeFilter = if (active) "all" else pid
                            },
                            shape = RoundedCornerShape(10.dp),
                            color = colors.bgCard,
                            border = BorderStroke(
                                width = if (active) 1.2.dp else 0.75.dp,
                                color = if (active) colors.accent else colors.border
                            ),
                            modifier = Modifier.height(34.dp)
                        ) {
                            Row(
                                modifier = Modifier.padding(horizontal = 10.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(6.dp)
                            ) {
                                ModelBrandIcon(
                                    brandKey = resolveModelBrandKey(pLabel, pBase, pOAuthId),
                                    fallbackLabel = pLabel,
                                    size = 15.dp,
                                    framed = false,
                                    isProviderFallback = true
                                )
                                Text(
                                    text = pLabel,
                                    color = if (active) colors.textPrimary else colors.textSecondary,
                                    fontSize = 12.sp,
                                    fontWeight = if (active) FontWeight.SemiBold else FontWeight.Medium,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                    modifier = Modifier.widthIn(max = 108.dp)
                                )
                            }
                        }
                    }
                }

                if (filteredGroups.isEmpty()) {
                    InsetGroup {
                        Text(
                            text = if (modelScopeFilter == "fav") tr("暂无收藏模型，点击右侧星标收藏", "No favorite models yet") else tr("无匹配模型", "No matching models"),
                            color = colors.textMuted,
                            fontSize = 13.sp,
                            modifier = Modifier.fillMaxWidth().padding(18.dp)
                        )
                    }
                }

                filteredGroups.forEach { group ->
                    val prov = providerById[group.providerId]
                    val pName = group.providerName
                    val items = group.profiles
                    val provOAuthId = prov?.oauthProviderId.orEmpty()
                    val provBrandId = resolveModelBrandKey(pName, group.providerBaseUrl, provOAuthId)
                    val sampleItem = items.firstOrNull()
                    val groupAuthType = sampleItem?.authType ?: prov?.authType ?: "api-key"
                    val activeInGroup = items.firstOrNull { it.id == defaultProfileId }
                    val isGroupOAuth = groupAuthType.equals("oauth", ignoreCase = true)
                    val hasExpiredInGroup = items.any { isOAuthTokenExpired(it.authType, it.oauthStatus, it.oauthExpiresAtMs) }
                    val isExpanded = dev.rokbot.app.ui.chat.isProviderGroupExpanded(
                        providerId = group.providerId,
                        expandedProviderIds = expandedProviderIds,
                        scope = modelScopeFilter,
                        searchQuery = modelSearchQuery
                    )
                    val lockedOpen = modelSearchQuery.isNotBlank() || modelScopeFilter != "all"
                    val chevronDeg by animateFloatAsState(
                        targetValue = if (isExpanded) 180f else 0f,
                        label = "prov_chevron_${group.providerId}"
                    )
                    val countText = if (isZh) "${items.size} 个模型" else "${items.size} models"
                    val metaText = if (prov != null && prov.apiFormat.isNotBlank()) {
                        "$countText · ${prov.apiFormat}"
                    } else {
                        countText
                    }

                    InsetGroup {
                        // Collapsible provider accordion header
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clickable(enabled = !lockedOpen) {
                                    haptics.tick()
                                    expandedProviderIds = if (group.providerId in expandedProviderIds) {
                                        expandedProviderIds - group.providerId
                                    } else {
                                        expandedProviderIds + group.providerId
                                    }
                                }
                                .padding(horizontal = 14.dp, vertical = 12.dp),
                            verticalAlignment = Alignment.CenterVertically
                        ) {
                            ModelBrandIcon(
                                brandKey = provBrandId,
                                fallbackLabel = pName,
                                size = 32.dp,
                                framed = true,
                                isProviderFallback = true
                            )
                            Spacer(Modifier.width(10.dp))
                            Column(
                                modifier = Modifier.weight(1f),
                                verticalArrangement = Arrangement.spacedBy(2.dp)
                            ) {
                                Row(
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(6.dp)
                                ) {
                                    Text(
                                        text = pName,
                                        color = colors.textPrimary,
                                        fontSize = 14.5.sp,
                                        fontWeight = FontWeight.SemiBold,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                        modifier = Modifier.weight(1f, fill = false)
                                    )
                                    Surface(
                                        shape = RoundedCornerShape(RokBotRadius.pill),
                                        color = colors.bgSurface2
                                    ) {
                                        Text(
                                            text = "${items.size}",
                                            color = colors.textMuted,
                                            fontSize = 10.5.sp,
                                            fontWeight = FontWeight.Medium,
                                            modifier = Modifier.padding(horizontal = 6.dp, vertical = 1.dp)
                                        )
                                    }
                                }
                                Row(
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(6.dp)
                                ) {
                                    Text(
                                        text = metaText,
                                        color = colors.textMuted,
                                        fontSize = 11.5.sp,
                                        maxLines = 1
                                    )
                                    if (activeInGroup != null) {
                                        val activeDisp = dev.rokbot.app.ui.chat.stripProviderNamePrefix(
                                            activeInGroup.name,
                                            activeInGroup.model,
                                            pName
                                        )
                                        Row(
                                            verticalAlignment = Alignment.CenterVertically,
                                            horizontalArrangement = Arrangement.spacedBy(4.dp),
                                            modifier = Modifier.weight(1f, fill = false)
                                        ) {
                                            Box(
                                                modifier = Modifier
                                                    .size(5.dp)
                                                    .clip(CircleShape)
                                                    .background(colors.success)
                                            )
                                            Text(
                                                text = if (isZh) "当前: $activeDisp" else "Active: $activeDisp",
                                                color = colors.success,
                                                fontSize = 11.sp,
                                                fontWeight = FontWeight.Medium,
                                                maxLines = 1,
                                                overflow = TextOverflow.Ellipsis
                                            )
                                        }
                                    }
                                }
                            }
                            Spacer(Modifier.width(8.dp))
                            if (isGroupOAuth || hasExpiredInGroup) {
                                QuickAuthBadge(
                                    authType = groupAuthType,
                                    accountLabel = sampleItem?.accountLabel ?: prov?.accountLabel,
                                    oauthStatus = sampleItem?.oauthStatus ?: prov?.oauthStatus,
                                    oauthExpiresAtMs = sampleItem?.oauthExpiresAtMs ?: prov?.oauthExpiresAtMs
                                )
                                Spacer(Modifier.width(4.dp))
                            }
                            if (!lockedOpen) {
                                Icon(
                                    imageVector = Icons.Rounded.KeyboardArrowDown,
                                    contentDescription = if (isExpanded) tr("收起", "Collapse") else tr("展开", "Expand"),
                                    tint = colors.textMuted,
                                    modifier = Modifier
                                        .size(20.dp)
                                        .graphicsLayer { rotationZ = chevronDeg }
                                )
                            }
                        }

                        AnimatedVisibility(visible = isExpanded) {
                            Column(modifier = Modifier.fillMaxWidth()) {
                                items.forEach { prof ->
                                    InsetDivider()
                                    val isDefault = prof.id == defaultProfileId
                                    val testRes = testResults[prof.id]
                                    val isTesting = testingProfileId == prof.id
                                    val isSwitching = busyProfileId == prof.id
                                    val isProfOAuth = prof.authType.equals("oauth", ignoreCase = true)
                                    val ctxLabel = dev.rokbot.app.ui.chat.formatShortContextWindow(prof.contextWindowTokens)
                                    val dispName = dev.rokbot.app.ui.chat.stripProviderNamePrefix(prof.name, prof.model, pName)
                                    val fk = dev.rokbot.app.ui.chat.favoriteModelKey(group.providerId, prof.model)
                                    val isFav = fk in favoriteModels
                                    val itemBrand = resolveProfileBrandKey(
                                        model = prof.model,
                                        profileName = prof.name,
                                        providerName = pName,
                                        providerBaseUrl = group.providerBaseUrl,
                                        oauthProviderId = provOAuthId
                                    )
                                    Box(
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .background(if (isDefault) activeRowBg else Color.Transparent)
                                            .clickable(enabled = canEditDefault && !isDefault && busyProfileId == null) {
                                                haptics.tick()
                                                switchDefault(prof.id, activeEffort)
                                            }
                                    ) {
                                        if (isDefault) {
                                            Box(
                                                modifier = Modifier
                                                    .align(Alignment.CenterStart)
                                                    .width(3.dp)
                                                    .height(34.dp)
                                                    .clip(RoundedCornerShape(topEnd = 3.dp, bottomEnd = 3.dp))
                                                    .background(activeBarColor)
                                            )
                                        }
                                        Row(
                                            modifier = Modifier
                                                .fillMaxWidth()
                                                .padding(start = 14.dp, end = 6.dp, top = 10.dp, bottom = 10.dp),
                                            verticalAlignment = Alignment.CenterVertically
                                        ) {
                                            ModelBrandIcon(
                                                brandKey = itemBrand,
                                                fallbackLabel = dispName,
                                                size = 30.dp,
                                                framed = true
                                            )
                                            Spacer(Modifier.width(10.dp))
                                            Column(
                                                modifier = Modifier.weight(1f),
                                                verticalArrangement = Arrangement.spacedBy(2.dp)
                                            ) {
                                                Row(
                                                    verticalAlignment = Alignment.CenterVertically,
                                                    horizontalArrangement = Arrangement.spacedBy(6.dp)
                                                ) {
                                                    Text(
                                                        text = dispName,
                                                        color = colors.textPrimary,
                                                        fontSize = 14.sp,
                                                        fontWeight = if (isDefault) FontWeight.SemiBold else FontWeight.Medium,
                                                        maxLines = 1,
                                                        overflow = TextOverflow.Ellipsis,
                                                        modifier = Modifier.weight(1f, fill = false)
                                                    )
                                                    if (isDefault || isSwitching) {
                                                        Surface(
                                                            shape = RoundedCornerShape(6.dp),
                                                            color = colors.success.copy(alpha = 0.14f)
                                                        ) {
                                                            Text(
                                                                text = if (isSwitching) "…" else tr("默认", "Default"),
                                                                color = colors.success,
                                                                fontSize = 10.sp,
                                                                fontWeight = FontWeight.SemiBold,
                                                                modifier = Modifier.padding(horizontal = 6.dp, vertical = 1.dp)
                                                            )
                                                        }
                                                    }
                                                    if (!ctxLabel.isNullOrBlank()) {
                                                        Surface(
                                                            shape = RoundedCornerShape(6.dp),
                                                            color = colors.bgSurface2
                                                        ) {
                                                            Text(
                                                                text = ctxLabel,
                                                                color = colors.textSecondary,
                                                                fontSize = 10.sp,
                                                                fontWeight = FontWeight.Medium,
                                                                modifier = Modifier.padding(horizontal = 5.dp, vertical = 1.dp)
                                                            )
                                                        }
                                                    }
                                                    if (isProfOAuth) {
                                                        QuickAuthBadge(
                                                            authType = prof.authType,
                                                            accountLabel = prof.accountLabel,
                                                            oauthStatus = prof.oauthStatus,
                                                            oauthExpiresAtMs = prof.oauthExpiresAtMs
                                                        )
                                                    }
                                                }
                                                Text(
                                                    text = prof.model,
                                                    color = colors.textMuted,
                                                    fontSize = 11.5.sp,
                                                    fontFamily = FontFamily.Monospace,
                                                    maxLines = 1,
                                                    overflow = TextOverflow.Ellipsis
                                                )
                                            }
                                            if (canEditDefault) {
                                                Spacer(Modifier.width(6.dp))
                                                if (canShowAdminOAuthRefreshAction(canEditDefault, prof, hasCallback = true)) {
                                                    val isRefreshingRow = refreshingOAuthProfileId == prof.id
                                                    Surface(
                                                        onClick = { triggerOAuthRefresh(prof) },
                                                        enabled = refreshingOAuthProfileId == null,
                                                        shape = RoundedCornerShape(RokBotRadius.pill),
                                                        color = colors.warning.copy(alpha = if (colors.isDark) 0.22f else 0.14f)
                                                    ) {
                                                        Text(
                                                            text = if (isRefreshingRow) "…" else tr("刷新", "Refresh"),
                                                            color = colors.warning,
                                                            fontSize = 11.sp,
                                                            fontWeight = FontWeight.SemiBold,
                                                            modifier = Modifier.padding(horizontal = 8.dp, vertical = 4.dp)
                                                        )
                                                    }
                                                    Spacer(Modifier.width(4.dp))
                                                }
                                                if (testRes != null) {
                                                    Surface(
                                                        shape = RoundedCornerShape(RokBotRadius.pill),
                                                        color = (if (testRes.ok) colors.success else colors.danger).copy(alpha = 0.12f)
                                                    ) {
                                                        Text(
                                                            text = if (testRes.ok) "${testRes.latencyMs}ms" else tr("失败", "Err"),
                                                            color = if (testRes.ok) colors.success else colors.danger,
                                                            fontSize = 10.5.sp,
                                                            fontWeight = FontWeight.SemiBold,
                                                            modifier = Modifier.padding(horizontal = 6.dp, vertical = 3.dp)
                                                        )
                                                    }
                                                    Spacer(Modifier.width(4.dp))
                                                }
                                                Surface(
                                                    onClick = { if (!isTesting) { haptics.tick(); runProfileTest(prof.id, fromHero = false) } },
                                                    shape = RoundedCornerShape(RokBotRadius.pill),
                                                    color = colors.bgSurface2,
                                                    border = BorderStroke(0.6.dp, colors.border)
                                                ) {
                                                    Text(
                                                        text = if (isTesting) "…" else tr("测试", "Test"),
                                                        color = colors.textSecondary,
                                                        fontSize = 11.sp,
                                                        fontWeight = FontWeight.Medium,
                                                        modifier = Modifier.padding(horizontal = 9.dp, vertical = 4.dp)
                                                    )
                                                }
                                            }
                                            IconButton(
                                                onClick = {
                                                    haptics.tick()
                                                    favoriteModels = dev.rokbot.app.ui.chat.ModelFavoritesStore.toggle(context, fk)
                                                },
                                                modifier = Modifier.size(34.dp)
                                            ) {
                                                Icon(
                                                    imageVector = if (isFav) Icons.Rounded.Star else Icons.Rounded.StarOutline,
                                                    contentDescription = if (isFav) tr("取消收藏", "Unfavorite") else tr("收藏", "Favorite"),
                                                    tint = if (isFav) Color(0xFFF59E0B) else colors.textMuted.copy(alpha = 0.5f),
                                                    modifier = Modifier.size(18.dp)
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

            // 3. Collapsible Scenario Routing (Admin only)
            if (canEditDefault && modelResp != null) {
                InsetGroup {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clickable {
                                haptics.tick()
                                scenariosExpanded = !scenariosExpanded
                            }
                            .padding(horizontal = 14.dp, vertical = 13.dp),
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        Icon(Icons.Rounded.Tune, contentDescription = null, tint = colors.textSecondary, modifier = Modifier.size(18.dp))
                        Spacer(Modifier.width(10.dp))
                        Text(
                            text = tr("场景专属路由", "Scenario Routes"),
                            color = colors.textPrimary,
                            fontSize = 14.sp,
                            fontWeight = FontWeight.SemiBold,
                            modifier = Modifier.weight(1f)
                        )
                        Surface(shape = RoundedCornerShape(RokBotRadius.pill), color = colors.bgSurface2) {
                            Text(
                                text = if (customScenarioCount > 0) {
                                    if (isZh) "$customScenarioCount 项自定义" else "$customScenarioCount custom"
                                } else tr("全部沿用默认", "All default"),
                                color = colors.textMuted,
                                fontSize = 11.sp,
                                modifier = Modifier.padding(horizontal = 8.dp, vertical = 3.dp)
                            )
                        }
                        Spacer(Modifier.width(6.dp))
                        Icon(
                            imageVector = if (scenariosExpanded) Icons.Rounded.ExpandLess else Icons.Rounded.ExpandMore,
                            contentDescription = null,
                            tint = colors.textMuted,
                            modifier = Modifier.size(18.dp)
                        )
                    }
                    AnimatedVisibility(visible = scenariosExpanded) {
                        Column(modifier = Modifier.fillMaxWidth()) {
                            MODEL_SCENARIO_LIST.forEach { sc ->
                                InsetDivider()
                                val curPid = scenarioRoutes[sc.key]?.profileId.orEmpty()
                                val curProf = summaryProfiles.firstOrNull { it.id == curPid }
                                InsetNavRow(
                                    title = tr(sc.zh, sc.en),
                                    subtitle = curProf?.name?.ifBlank { curProf.model }
                                        ?: if (sc.key == "voiceCall") tr("跟随 Bot 模型", "Follow Bot model") else tr("沿用默认主模型", "Follow primary model"),
                                    leadingIcon = Icons.Rounded.Route,
                                    trailingText = if (curProf != null) tr("更换", "Change") else null,
                                    enabled = canEditDefault,
                                    onClick = {
                                        haptics.tick()
                                        activeScenarioPicker = sc
                                    }
                                )
                            }
                        }
                    }
                }
            }

            // 4. Collapsible Per-Bot Model Routing Management
            val configurableBots = remember(state.agents) { state.agents.filter { !it.isGroup } }
            if (configurableBots.isNotEmpty()) {
                val botRoutesMap = effectiveSummary?.botRoutes.orEmpty()
                val botVoiceRoutesMap = effectiveSummary?.botVoiceRoutes ?: modelResp?.config?.botVoiceRoutes.orEmpty()
                val globalVoicePid = effectiveSummary?.voiceCallRoute?.profileId ?: scenarioRoutes["voiceCall"]?.profileId.orEmpty()
                val overrideCount = configurableBots.count {
                    !botRoutesMap[it.id]?.profileId.isNullOrBlank() ||
                        !botVoiceRoutesMap[it.id]?.profileId.isNullOrBlank()
                }
                InsetGroup {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clickable {
                                haptics.tick()
                                botModelsExpanded = !botModelsExpanded
                            }
                            .padding(horizontal = 14.dp, vertical = 13.dp),
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        Icon(Icons.Rounded.SmartToy, contentDescription = null, tint = colors.textSecondary, modifier = Modifier.size(18.dp))
                        Spacer(Modifier.width(10.dp))
                        Text(
                            text = tr("Bot 专属模型", "Per-Bot Models"),
                            color = colors.textPrimary,
                            fontSize = 14.sp,
                            fontWeight = FontWeight.SemiBold,
                            modifier = Modifier.weight(1f)
                        )
                        Surface(shape = RoundedCornerShape(RokBotRadius.pill), color = colors.bgSurface2) {
                            Text(
                                text = if (overrideCount > 0) {
                                    if (isZh) "$overrideCount 个专属" else "$overrideCount custom"
                                } else tr("全部跟随默认", "All default"),
                                color = colors.textMuted,
                                fontSize = 11.sp,
                                modifier = Modifier.padding(horizontal = 8.dp, vertical = 3.dp)
                            )
                        }
                        Spacer(Modifier.width(6.dp))
                        Icon(
                            imageVector = if (botModelsExpanded) Icons.Rounded.ExpandLess else Icons.Rounded.ExpandMore,
                            contentDescription = null,
                            tint = colors.textMuted,
                            modifier = Modifier.size(18.dp)
                        )
                    }
                    AnimatedVisibility(visible = botModelsExpanded) {
                        val effectiveGw = remember(state.savedAccounts, state.profile) {
                            Storage.getGatewayUrl(context)?.takeIf { it.isNotBlank() }
                        }
                        Column(modifier = Modifier.fillMaxWidth()) {
                            configurableBots.forEach { bot ->
                                InsetDivider()
                                val route = botRoutesMap[bot.id]
                                val isOverridden = !route?.profileId.isNullOrBlank()
                                val prof = if (isOverridden) {
                                    summaryProfiles.firstOrNull { it.id == route?.profileId }
                                } else defaultProfile
                                val effLabel = route?.effort?.takeIf { it.isNotBlank() && it != "default" }
                                    ?.let { " · ${dev.rokbot.app.ui.chat.formatEffortLabel(it, isZh)}" }.orEmpty()
                                val subLabel = if (isOverridden) {
                                    tr("专属 · ${prof?.name?.ifBlank { prof.model } ?: route?.profileId.orEmpty()}$effLabel",
                                        "Custom · ${prof?.name?.ifBlank { prof.model } ?: route?.profileId.orEmpty()}$effLabel")
                                } else {
                                    tr("跟随默认 (${prof?.name?.ifBlank { prof.model } ?: "—"})",
                                        "Default (${prof?.name?.ifBlank { prof.model } ?: "—"})")
                                }
                                Row(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .clickable {
                                            haptics.tick()
                                            botModelSwitchError = null
                                            activeBotModelPicker = bot
                                        }
                                        .padding(horizontal = 14.dp, vertical = 10.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(10.dp)
                                ) {
                                    AgentAvatar(
                                        agent = bot,
                                        allAgents = state.agents,
                                        gatewayUrl = effectiveGw,
                                        size = 34.dp,
                                        showRunningDot = false
                                    )
                                    Column(modifier = Modifier.weight(1f)) {
                                        Text(
                                            text = bot.name.ifBlank { bot.id },
                                            color = colors.textPrimary,
                                            fontSize = 14.sp,
                                            fontWeight = FontWeight.Medium,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis
                                        )
                                        Text(
                                            text = subLabel,
                                            color = if (isOverridden) colors.textSecondary else colors.textMuted,
                                            fontSize = 12.sp,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis
                                        )
                                    }
                                    if (isOverridden) {
                                        Surface(
                                            shape = RoundedCornerShape(RokBotRadius.pill),
                                            color = colors.accent.copy(alpha = if (colors.isDark) 0.16f else 0.08f)
                                        ) {
                                            Text(
                                                text = tr("专属", "Custom"),
                                                color = colors.textPrimary,
                                                fontSize = 10.sp,
                                                fontWeight = FontWeight.SemiBold,
                                                modifier = Modifier.padding(horizontal = 6.dp, vertical = 2.dp)
                                            )
                                        }
                                    }
                                    Icon(
                                        imageVector = Icons.Rounded.ChevronRight,
                                        contentDescription = null,
                                        tint = colors.textMuted,
                                        modifier = Modifier.size(18.dp)
                                    )
                                }
                                val voiceRoute = botVoiceRoutesMap[bot.id]
                                val voicePid = voiceRoute?.profileId.orEmpty()
                                val voiceProf = if (voicePid.isNotBlank()) summaryProfiles.firstOrNull { it.id == voicePid } else null
                                val voiceSubLabel = voiceProf?.name?.ifBlank { voiceProf.model }
                                    ?: if (globalVoicePid.isNotBlank()) tr("跟随全局通话模型", "Follow global voice model") else tr("跟随 Bot 模型", "Follow Bot model")
                                Row(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .clickable {
                                            haptics.tick()
                                            activeBotVoiceModelPicker = bot
                                        }
                                        .padding(start = 58.dp, end = 14.dp, top = 2.dp, bottom = 10.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(8.dp)
                                ) {
                                    Icon(
                                        imageVector = Icons.Rounded.Phone,
                                        contentDescription = null,
                                        tint = colors.textMuted,
                                        modifier = Modifier.size(14.dp)
                                    )
                                    Text(
                                        text = tr("语音通话模型", "Voice call model"),
                                        color = colors.textSecondary,
                                        fontSize = 12.sp,
                                        modifier = Modifier.weight(1f)
                                    )
                                    Text(
                                        text = voiceSubLabel,
                                        color = if (voiceProf != null) colors.textPrimary else colors.textMuted,
                                        fontSize = 11.5.sp,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis
                                    )
                                    Icon(
                                        imageVector = Icons.Rounded.ChevronRight,
                                        contentDescription = null,
                                        tint = colors.textMuted,
                                        modifier = Modifier.size(15.dp)
                                    )
                                }
                            }
                        }
                    }
                }
            }

            Text(
                text = tr(
                    "新增服务商、API Key 与免费预设模型请在 Host 管理后台（/admin/）中配置。",
                    "Providers, API keys, and free presets are managed in Host Admin (/admin/)."
                ),
                color = colors.textMuted,
                fontSize = 12.sp,
                lineHeight = 17.sp,
                modifier = Modifier.padding(horizontal = 6.dp, vertical = 2.dp)
            )

            Spacer(Modifier.height(24.dp))
        }
    }

    if (showDefaultModelPicker) {
        dev.rokbot.app.ui.chat.HostModelPickerSheet(
            title = tr("选择默认模型", "Select Default Model"),
            profiles = summaryProfiles,
            providers = providers,
            catalogByProvider = catalogByProvider,
            selectedProfileId = defaultProfileId.ifBlank { null },
            defaultProfileId = defaultProfileId.ifBlank { null },
            allowInherit = false,
            showEffort = defaultProfile != null,
            activeEffort = activeEffort,
            supportedEfforts = defaultProfile?.efforts.orEmpty(),
            isBusy = busyProfileId != null,
            canEditDefaultRoute = canEditDefault,
            onSelectProfile = { profileId, effort ->
                if (!profileId.isNullOrBlank()) {
                    showDefaultModelPicker = false
                    switchDefault(profileId, effort)
                }
            },
            onSelectEffort = { effort ->
                if (defaultProfileId.isNotBlank()) {
                    switchDefault(defaultProfileId, effort)
                }
            },
            onEnableCustomModel = if (canEditDefault && modelResp != null) {
                { pvId, mdId, disp, ctx ->
                    val newPid = repository.api.enableCustomModelProfile(pvId, mdId, disp, ctx)
                    if (!newPid.isNullOrBlank()) {
                        showDefaultModelPicker = false
                        switchDefault(newPid, "default")
                    }
                }
            } else null,
            onRefresh = { reload() },
            onRefreshOAuth = { prof ->
                runCatching {
                    repository.api.refreshModelOAuth(
                        profileId = prof.id,
                        providerId = prof.providerId.takeIf { it.isNotBlank() }
                    )
                    Unit
                }.onSuccess { reload() }
            },
            onDismiss = { showDefaultModelPicker = false }
        )
    }

    activeBotModelPicker?.let { bot ->
        val botModelState = dev.rokbot.app.ui.chat.resolveEffectiveBotModelState(
            agentId = bot.id,
            isGroup = false,
            summary = effectiveSummary,
            isZh = isZh
        )
        dev.rokbot.app.ui.chat.QuickModelSwitcherSheet(
            agentName = bot.name.ifBlank { bot.id },
            summary = effectiveSummary,
            state = botModelState,
            isBusy = switchingBotModel,
            errorMessage = botModelSwitchError,
            providers = providers,
            catalogByProvider = catalogByProvider,
            onEnableCustomModel = if (canEditDefault && modelResp != null) {
                { pvId, mdId, disp, ctx ->
                    val newPid = repository.api.enableCustomModelProfile(pvId, mdId, disp, ctx)
                    if (!newPid.isNullOrBlank()) {
                        repository.switchBotModelRoute(bot.id, newPid, "default")
                        reload()
                        activeBotModelPicker = null
                    }
                }
            } else null,
            onSelectProfile = { profileId, effort ->
                if (switchingBotModel) return@QuickModelSwitcherSheet
                switchingBotModel = true
                botModelSwitchError = null
                scope.launch {
                    val res = repository.switchBotModelRoute(bot.id, profileId, effort)
                    switchingBotModel = false
                    res.onSuccess { resp ->
                        val targetName = effectiveSummary?.profiles
                            ?.firstOrNull { it.id == profileId }
                            ?.let { it.name.ifBlank { it.model } }
                        Toast.makeText(
                            context,
                            dev.rokbot.app.ui.chat.formatModelSwitchNotice(resp, targetName, isZh),
                            Toast.LENGTH_SHORT
                        ).show()
                        summaryResp = repository.homeState.value.modelSummary
                        activeBotModelPicker = null
                    }.onFailure { err ->
                        botModelSwitchError = err.message ?: if (isZh) "切换失败" else "Switch failed"
                    }
                }
            },
            onSelectEffort = { effort ->
                val currentPid = botModelState.activeProfile?.id ?: return@QuickModelSwitcherSheet
                if (switchingBotModel) return@QuickModelSwitcherSheet
                switchingBotModel = true
                botModelSwitchError = null
                scope.launch {
                    val res = repository.switchBotModelRoute(bot.id, currentPid, effort)
                    switchingBotModel = false
                    res.onSuccess { resp ->
                        Toast.makeText(
                            context,
                            dev.rokbot.app.ui.chat.formatModelSwitchNotice(resp, botModelState.displayLabel, isZh),
                            Toast.LENGTH_SHORT
                        ).show()
                        summaryResp = repository.homeState.value.modelSummary
                    }.onFailure { err ->
                        botModelSwitchError = err.message ?: if (isZh) "更新失败" else "Update failed"
                    }
                }
            },
            onRefresh = { reload() },
            onDismiss = {
                botModelSwitchError = null
                activeBotModelPicker = null
            },
            canEditDefaultRoute = canEditDefault,
            onRefreshOAuth = { prof ->
                runCatching {
                    repository.api.refreshModelOAuth(
                        profileId = prof.id,
                        providerId = prof.providerId.takeIf { it.isNotBlank() }
                    )
                    Unit
                }.onSuccess { reload() }
            }
        )
    }

    activeBotVoiceModelPicker?.let { bot ->
        val botVoiceRoutesMap = effectiveSummary?.botVoiceRoutes ?: modelResp?.config?.botVoiceRoutes.orEmpty()
        val globalVoicePid = effectiveSummary?.voiceCallRoute?.profileId ?: scenarioRoutes["voiceCall"]?.profileId.orEmpty()
        val botCustomPid = effectiveSummary?.botRoutes?.get(bot.id)?.profileId.orEmpty()
        val currentVoicePid = botVoiceRoutesMap[bot.id]?.profileId.orEmpty()
        dev.rokbot.app.ui.chat.HostModelPickerSheet(
            title = tr("语音通话模型", "Voice Call Model"),
            subtitleTag = bot.name.ifBlank { bot.id },
            profiles = summaryProfiles,
            providers = providers,
            catalogByProvider = catalogByProvider,
            selectedProfileId = currentVoicePid.ifBlank { null },
            defaultProfileId = botCustomPid.ifBlank { globalVoicePid }.ifBlank { defaultProfileId }.ifBlank { null },
            allowInherit = true,
            inheritTitle = if (globalVoicePid.isNotBlank()) tr("跟随全局通话模型", "Follow global voice model") else tr("跟随 Bot 模型", "Follow Bot model"),
            showEffort = false,
            onSelectProfile = { profileId, _ ->
                activeBotVoiceModelPicker = null
                scope.launch {
                    val res = repository.switchBotVoiceModelRoute(bot.id, profileId)
                    res.onSuccess {
                        summaryResp = repository.homeState.value.modelSummary
                        haptics.confirm()
                        Toast.makeText(
                            context,
                            if (profileId.isNullOrBlank()) {
                                if (isZh) "已恢复跟随 Bot/全局通话模型" else "Voice call model reset to inherit"
                            } else {
                                if (isZh) "已更新语音通话模型，下一句生效" else "Voice call model updated for next turn"
                            },
                            Toast.LENGTH_SHORT
                        ).show()
                    }.onFailure { err ->
                        haptics.reject()
                        Toast.makeText(
                            context,
                            err.message ?: if (isZh) "切换失败" else "Switch failed",
                            Toast.LENGTH_SHORT
                        ).show()
                    }
                }
            },
            onRefresh = { reload() },
            onDismiss = { activeBotVoiceModelPicker = null }
        )
    }

    activeScenarioPicker?.let { scenario ->
        val currentPid = scenarioRoutes[scenario.key]?.profileId.orEmpty()
        dev.rokbot.app.ui.chat.HostModelPickerSheet(
            title = tr("选择「${scenario.zh}」模型", "Model for ${scenario.en}"),
            profiles = summaryProfiles,
            providers = providers,
            catalogByProvider = catalogByProvider,
            selectedProfileId = currentPid.ifBlank { null },
            defaultProfileId = defaultProfileId.ifBlank { null },
            allowInherit = true,
            inheritTitle = if (scenario.key == "voiceCall") tr("跟随 Bot 模型", "Follow Bot model") else tr("沿用默认路由", "Follow default route"),
            showEffort = false,
            onSelectProfile = { profileId, _ ->
                val targetKey = scenario.key
                activeScenarioPicker = null
                scope.launch {
                    if (repository.api.setScenarioModelRoute(targetKey, profileId)) {
                        haptics.confirm()
                        reload()
                    } else haptics.reject()
                }
            },
            onEnableCustomModel = if (canEditDefault && modelResp != null) {
                { pvId, mdId, disp, ctx ->
                    val newPid = repository.api.enableCustomModelProfile(pvId, mdId, disp, ctx)
                    if (!newPid.isNullOrBlank()) {
                        val targetKey = scenario.key
                        activeScenarioPicker = null
                        if (repository.api.setScenarioModelRoute(targetKey, newPid)) {
                            haptics.confirm()
                            reload()
                        } else haptics.reject()
                    }
                }
            } else null,
            onRefresh = { reload() },
            onDismiss = { activeScenarioPicker = null }
        )
    }
}
