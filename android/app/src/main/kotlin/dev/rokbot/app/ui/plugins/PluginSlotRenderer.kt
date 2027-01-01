package dev.rokbot.app.ui.plugins

import android.annotation.SuppressLint
import android.app.Activity
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import android.widget.Toast
import androidx.compose.ui.viewinterop.AndroidView
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.compose.ui.window.DialogWindowProvider
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.ArrowBack
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.zIndex
import com.mikepenz.markdown.m3.Markdown
import com.mikepenz.markdown.m3.markdownColor
import com.mikepenz.markdown.m3.markdownTypography
import dev.rokbot.app.data.model.PluginActionResult
import dev.rokbot.app.data.model.PluginI18nText
import dev.rokbot.app.data.model.PluginRuntimeSlotItem
import dev.rokbot.app.data.repo.ChatRepository
import dev.rokbot.app.ui.components.RokBotSwitch
import dev.rokbot.app.ui.components.rememberRokBotHaptics
import dev.rokbot.app.ui.components.selectEffectiveHttpGatewayUrl
import dev.rokbot.app.ui.theme.LocalIsChinese
import dev.rokbot.app.ui.theme.RokBotPalette
import dev.rokbot.app.ui.theme.tr
import dev.rokbot.design.tokens.RokBotRadius
import dev.rokbot.design.tokens.RokBotSize
import dev.rokbot.nativeapp.Storage
import kotlinx.coroutines.launch
import kotlinx.serialization.json.*
import java.net.URI
import java.util.Locale

sealed interface PluginWidget {
    data class StatGrid(
        val title: PluginI18nText?,
        val items: List<StatItem>
    ) : PluginWidget {
        data class StatItem(
            val label: PluginI18nText,
            val value: String,
            val delta: String? = null,
            val tone: String = "default"
        )
    }

    data class KvList(
        val title: PluginI18nText?,
        val items: List<KvItem>
    ) : PluginWidget {
        data class KvItem(
            val key: PluginI18nText,
            val value: String
        )
    }

    data class Progress(
        val label: PluginI18nText,
        val value: Float,
        val max: Float,
        val unit: String? = null,
        val hint: PluginI18nText? = null
    ) : PluginWidget

    data class Tabs(
        val activeTabId: String?,
        val tabs: List<TabEntry>
    ) : PluginWidget {
        data class TabEntry(
            val id: String,
            val label: PluginI18nText,
            val body: PluginWidget
        )
    }

    data class MarkdownCard(
        val title: PluginI18nText?,
        val content: String
    ) : PluginWidget

    data class Form(
        val title: PluginI18nText?,
        val actionId: String,
        val submitLabel: PluginI18nText?,
        val fields: List<Field>
    ) : PluginWidget {
        data class Field(
            val key: String,
            val label: PluginI18nText,
            val type: String,
            val placeholder: String? = null,
            val options: List<String> = emptyList(),
            val defaultValue: String? = null,
            val defaultBool: Boolean = false,
            val required: Boolean = false
        )
    }

    data class ButtonRow(
        val title: PluginI18nText?,
        val buttons: List<ButtonDef>
    ) : PluginWidget {
        data class ButtonDef(
            val id: String,
            val label: PluginI18nText,
            val actionId: String,
            val payload: JsonObject? = null,
            val style: String = "secondary",
            val insertText: String? = null
        )
    }

    data class Unknown(val rawType: String) : PluginWidget
}

private fun JsonElement?.asI18n(): PluginI18nText? {
    if (this == null || this is JsonNull) return null
    if (this is JsonPrimitive) {
        val s = contentOrNull?.trim().orEmpty()
        return if (s.isNotEmpty()) PluginI18nText(zh = s, en = s) else null
    }
    if (this is JsonObject) {
        val zh = (this["zh"] as? JsonPrimitive)?.contentOrNull.orEmpty()
        val en = (this["en"] as? JsonPrimitive)?.contentOrNull.orEmpty()
        if (zh.isNotBlank() || en.isNotBlank()) return PluginI18nText(zh = zh, en = en)
    }
    return null
}

private fun JsonElement?.asStr(): String? = (this as? JsonPrimitive)?.contentOrNull

fun parsePluginWidget(obj: JsonObject?): PluginWidget? {
    if (obj == null) return null
    return when (val type = obj["type"].asStr()?.trim()?.lowercase().orEmpty()) {
        "stat_grid" -> {
            val items = (obj["items"] as? JsonArray).orEmpty().mapNotNull { el ->
                val o = el as? JsonObject ?: return@mapNotNull null
                val label = o["label"].asI18n() ?: return@mapNotNull null
                val value = o["value"].asStr() ?: o["value"]?.toString().orEmpty()
                PluginWidget.StatGrid.StatItem(
                    label = label,
                    value = value,
                    delta = o["delta"].asStr(),
                    tone = o["tone"].asStr() ?: "default"
                )
            }
            PluginWidget.StatGrid(title = obj["title"].asI18n(), items = items)
        }
        "kv_list" -> {
            val items = (obj["items"] as? JsonArray).orEmpty().mapNotNull { el ->
                val o = el as? JsonObject ?: return@mapNotNull null
                val key = o["key"].asI18n() ?: return@mapNotNull null
                val value = o["value"].asStr() ?: o["value"]?.toString().orEmpty()
                PluginWidget.KvList.KvItem(key = key, value = value)
            }
            PluginWidget.KvList(title = obj["title"].asI18n(), items = items)
        }
        "progress" -> {
            val label = obj["label"].asI18n() ?: PluginI18nText(zh = "进度", en = "Progress")
            val value = obj["value"].asStr()?.toFloatOrNull() ?: 0f
            val max = (obj["max"].asStr()?.toFloatOrNull() ?: 100f).coerceAtLeast(1f)
            PluginWidget.Progress(
                label = label,
                value = value,
                max = max,
                unit = obj["unit"].asStr(),
                hint = obj["hint"].asI18n()
            )
        }
        "tabs" -> {
            val tabs = (obj["tabs"] as? JsonArray).orEmpty().mapNotNull { el ->
                val o = el as? JsonObject ?: return@mapNotNull null
                val id = o["id"].asStr() ?: return@mapNotNull null
                val label = o["label"].asI18n() ?: PluginI18nText(id, id)
                val bodyObj = o["body"] as? JsonObject ?: return@mapNotNull null
                val body = parsePluginWidget(bodyObj) ?: return@mapNotNull null
                PluginWidget.Tabs.TabEntry(id = id, label = label, body = body)
            }
            PluginWidget.Tabs(activeTabId = obj["activeTabId"].asStr(), tabs = tabs)
        }
        "markdown" -> {
            PluginWidget.MarkdownCard(
                title = obj["title"].asI18n(),
                content = obj["content"].asStr().orEmpty()
            )
        }
        "form" -> {
            val fields = (obj["fields"] as? JsonArray).orEmpty().mapNotNull { el ->
                val o = el as? JsonObject ?: return@mapNotNull null
                val key = o["key"].asStr() ?: return@mapNotNull null
                val label = o["label"].asI18n() ?: PluginI18nText(key, key)
                val fieldType = o["type"].asStr() ?: "string"
                val options = (o["options"] as? JsonArray).orEmpty().mapNotNull { it.asStr() }
                val defPrim = o["defaultValue"] as? JsonPrimitive
                PluginWidget.Form.Field(
                    key = key,
                    label = label,
                    type = fieldType,
                    placeholder = o["placeholder"].asStr(),
                    options = options,
                    defaultValue = defPrim?.contentOrNull,
                    defaultBool = defPrim?.booleanOrNull ?: false,
                    required = (o["required"] as? JsonPrimitive)?.booleanOrNull == true
                )
            }
            PluginWidget.Form(
                title = obj["title"].asI18n(),
                actionId = obj["actionId"].asStr().orEmpty(),
                submitLabel = obj["submitLabel"].asI18n(),
                fields = fields
            )
        }
        "button_row" -> {
            val buttons = (obj["buttons"] as? JsonArray).orEmpty().mapNotNull { el ->
                val o = el as? JsonObject ?: return@mapNotNull null
                val id = o["id"].asStr() ?: return@mapNotNull null
                val label = o["label"].asI18n() ?: PluginI18nText(id, id)
                PluginWidget.ButtonRow.ButtonDef(
                    id = id,
                    label = label,
                    actionId = o["actionId"].asStr().orEmpty(),
                    payload = o["payload"] as? JsonObject,
                    style = o["style"].asStr() ?: "secondary",
                    insertText = o["insertText"].asStr()
                )
            }
            PluginWidget.ButtonRow(title = obj["title"].asI18n(), buttons = buttons)
        }
        else -> PluginWidget.Unknown(type)
    }
}

internal fun resolvePluginIcon(name: String?): ImageVector = when (name?.trim()?.lowercase()) {
    "palette", "theme", "color" -> Icons.Rounded.Palette
    "sparkles", "magic" -> Icons.Rounded.AutoAwesome
    "wand" -> Icons.Rounded.AutoFixHigh
    "chart", "metrics", "stats" -> Icons.Rounded.BarChart
    "languages", "translate" -> Icons.Rounded.Translate
    "download", "export" -> Icons.Rounded.Download
    "webhook" -> Icons.Rounded.Webhook
    "monitor", "desktop" -> Icons.Rounded.DesktopMac
    "terminal", "code" -> Icons.Rounded.Code
    "bolt", "zap" -> Icons.Rounded.Bolt
    else -> Icons.Rounded.Extension
}

val LocalOpenWorkbenchHandler = staticCompositionLocalOf<((tabId: String?, machineId: String?, conversationId: String?, prompt: String?) -> Unit)?> { null }

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun PluginSlotHost(
    slotName: String,
    repository: ChatRepository,
    agentId: String = "main",
    modifier: Modifier = Modifier,
    onInsertText: ((String) -> Unit)? = null
) {
    val homeState by repository.homeState.collectAsState()
    val slotItems = remember(homeState.pluginRuntime, slotName) {
        homeState.pluginRuntime?.slots?.get(slotName).orEmpty()
    }
    if (slotItems.isEmpty()) return

    val context = LocalContext.current
    val isZh = LocalIsChinese.current
    val colors = RokBotPalette
    val haptics = rememberRokBotHaptics()
    val scope = rememberCoroutineScope()
    val openWorkbenchHandler = LocalOpenWorkbenchHandler.current
    val liveGateway by repository.api.liveGatewayUrl.collectAsState()
    val effectiveGatewayOrigin = remember(liveGateway, context) {
        selectEffectiveHttpGatewayUrl(
            liveGateway ?: repository.api.currentGatewayUrl(),
            Storage.getGatewayUrl(context)
        )
    }

    val widgetOverrides = remember(slotName, agentId) { mutableStateMapOf<String, JsonObject>() }
    var sheetWidgetState by remember { mutableStateOf<Triple<String, PluginI18nText, JsonObject>?>(null) }
    var webPanelState by remember { mutableStateOf<Pair<String, String>?>(null) }
    var busySlotKey by remember { mutableStateOf<String?>(null) }

    fun handleActionResult(
        pluginId: String,
        title: PluginI18nText,
        slotKey: String?,
        openInSheet: Boolean,
        result: PluginActionResult
    ) {
        result.toast?.resolve(isZh)?.takeIf { it.isNotBlank() }?.let { msg ->
            Toast.makeText(context, msg, Toast.LENGTH_SHORT).show()
        }
        if (!result.insertText.isNullOrBlank()) {
            onInsertText?.invoke(result.insertText)
        }
        val openWb = result.openWorkbenchTab
        if (openWb != null && openWorkbenchHandler != null) {
            val targetTab = openWb.tabId.takeIf { it.isNotBlank() } ?: openWb.pluginId?.takeIf { it.isNotBlank() } ?: pluginId
            openWorkbenchHandler(targetTab, openWb.machineId, openWb.conversationId, openWb.prompt)
        } else {
            val rawPanelUrl = result.openPanelUrl?.trim().orEmpty()
            if (rawPanelUrl.isNotEmpty()) {
                scope.launch {
                    val base = selectEffectiveHttpGatewayUrl(
                        repository.api.currentGatewayUrl(),
                        repository.api.resolveGatewayUrl()
                    ) ?: selectEffectiveHttpGatewayUrl(null, Storage.getGatewayUrl(context))
                    val resolved = validateAndResolveOpenPanelUrl(rawPanelUrl, base)
                    if (resolved == null) {
                        Toast.makeText(
                            context,
                            if (isZh) "无效的插件面板链接" else "Invalid plugin panel URL",
                            Toast.LENGTH_SHORT
                        ).show()
                        return@launch
                    }
                    val themeParam = if (colors.isDark) "dark" else "light"
                    val langParam = if (isZh) "zh" else "en"
                    val withTheme = runCatching {
                        val u = Uri.parse(resolved)
                        val b = u.buildUpon()
                        if (u.getQueryParameter("theme") == null) b.appendQueryParameter("theme", themeParam)
                        if (u.getQueryParameter("hostTheme") == null) b.appendQueryParameter("hostTheme", themeParam)
                        if (u.getQueryParameter("lang") == null) b.appendQueryParameter("lang", langParam)
                        b.build().toString()
                    }.getOrDefault(resolved)
                    webPanelState = title.resolve(isZh).ifBlank { pluginId } to withTheme
                }
            }
        }
        if (result.widget != null) {
            val widgetType = result.widget["type"]?.jsonPrimitive?.contentOrNull
            if (openInSheet || slotKey == null || widgetType == "markdown") {
                sheetWidgetState = Triple(pluginId, title, result.widget)
            } else {
                widgetOverrides[slotKey] = result.widget
            }
        }
        scope.launch { repository.refreshPluginRuntime(agentId) }
    }

    fun dispatchPluginAction(
        pluginId: String,
        title: PluginI18nText,
        slotDefId: String?,
        slotKey: String?,
        actionId: String,
        payload: JsonObject?,
        openInSheet: Boolean
    ) {
        if (busySlotKey != null) return
        busySlotKey = slotKey ?: pluginId
        scope.launch {
            runCatching {
                repository.api.executePluginAction(
                    pluginId = pluginId,
                    actionId = actionId,
                    slotId = slotDefId,
                    agentId = agentId,
                    payload = payload
                )
            }.onSuccess { res ->
                haptics.confirm()
                handleActionResult(pluginId, title, slotKey, openInSheet, res)
            }.onFailure { err ->
                haptics.reject()
                Toast.makeText(
                    context,
                    err.message ?: (if (isZh) "插件动作执行失败" else "Plugin action failed"),
                    Toast.LENGTH_SHORT
                ).show()
            }
            busySlotKey = null
        }
    }

    when (slotName) {
        "chat.header.actions" -> {
            Row(
                modifier = modifier,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                verticalAlignment = Alignment.CenterVertically
            ) {
                slotItems.forEach { item ->
                    val slotKey = "${item.pluginId}:${item.slotDefId}"
                    val colors = RokBotPalette
                    Surface(
                        onClick = {
                            item.actionId?.let { aid ->
                                dispatchPluginAction(
                                    pluginId = item.pluginId,
                                    title = item.title,
                                    slotDefId = item.slotDefId,
                                    slotKey = slotKey,
                                    actionId = aid,
                                    payload = null,
                                    openInSheet = true
                                )
                            }
                        },
                        shape = CircleShape,
                        color = colors.bgCard,
                        border = BorderStroke(RokBotSize.border, colors.borderSubtle),
                        shadowElevation = 0.dp,
                        tonalElevation = 0.dp,
                        modifier = Modifier.size(40.dp)
                    ) {
                        Box(contentAlignment = Alignment.Center) {
                            if (busySlotKey == slotKey) {
                                CircularProgressIndicator(strokeWidth = 2.dp, modifier = Modifier.size(16.dp))
                            } else {
                                Icon(
                                    imageVector = resolvePluginIcon(item.icon),
                                    contentDescription = item.title.resolve(isZh),
                                    tint = colors.textPrimary,
                                    modifier = Modifier.size(19.dp)
                                )
                            }
                        }
                    }
                }
            }
        }
        "chat.composer.actions" -> {
            val colors = RokBotPalette
            Row(
                modifier = modifier
                    .fillMaxWidth()
                    .horizontalScroll(rememberScrollState())
                    .padding(horizontal = 14.dp, vertical = 4.dp),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalAlignment = Alignment.CenterVertically
            ) {
                slotItems.forEach { item ->
                    val slotKey = "${item.pluginId}:${item.slotDefId}"
                    Surface(
                        onClick = {
                            item.actionId?.let { aid ->
                                dispatchPluginAction(
                                    pluginId = item.pluginId,
                                    title = item.title,
                                    slotDefId = item.slotDefId,
                                    slotKey = slotKey,
                                    actionId = aid,
                                    payload = null,
                                    openInSheet = true
                                )
                            }
                        },
                        shape = RoundedCornerShape(RokBotRadius.pill),
                        color = colors.bgSurface2,
                        border = BorderStroke(RokBotSize.border, colors.border)
                    ) {
                        Row(
                            modifier = Modifier.padding(horizontal = 11.dp, vertical = 6.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(5.dp)
                        ) {
                            if (busySlotKey == slotKey) {
                                CircularProgressIndicator(strokeWidth = 1.8.dp, modifier = Modifier.size(13.dp))
                            } else {
                                Icon(
                                    imageVector = resolvePluginIcon(item.icon),
                                    contentDescription = null,
                                    tint = colors.textPrimary,
                                    modifier = Modifier.size(14.dp)
                                )
                            }
                            Text(
                                text = item.title.resolve(isZh),
                                color = colors.textPrimary,
                                fontSize = 12.sp,
                                fontWeight = FontWeight.Medium,
                                maxLines = 1
                            )
                        }
                    }
                }
            }
        }
        else -> {
            Column(
                modifier = modifier.fillMaxWidth(),
                verticalArrangement = Arrangement.spacedBy(8.dp)
            ) {
                slotItems.forEach { item ->
                    val slotKey = "${item.pluginId}:${item.slotDefId}"
                    val effectiveWidgetJson = widgetOverrides[slotKey] ?: item.widget
                    val colors = RokBotPalette
                    when (item.kind) {
                        "badge" -> {
                            Surface(
                                onClick = {
                                    item.actionId?.let { aid ->
                                        dispatchPluginAction(
                                            pluginId = item.pluginId,
                                            title = item.title,
                                            slotDefId = item.slotDefId,
                                            slotKey = slotKey,
                                            actionId = aid,
                                            payload = null,
                                            openInSheet = false
                                        )
                                    }
                                },
                                shape = RoundedCornerShape(14.dp),
                                color = colors.bgCard,
                                border = BorderStroke(RokBotSize.border, colors.border),
                                modifier = Modifier.fillMaxWidth()
                            ) {
                                Column(modifier = Modifier.padding(horizontal = 13.dp, vertical = 9.dp)) {
                                    Row(
                                        modifier = Modifier.fillMaxWidth(),
                                        verticalAlignment = Alignment.CenterVertically
                                    ) {
                                        Icon(
                                            imageVector = resolvePluginIcon(item.icon),
                                            contentDescription = null,
                                            tint = colors.textPrimary,
                                            modifier = Modifier.size(16.dp)
                                        )
                                        Spacer(Modifier.width(8.dp))
                                        Text(
                                            text = item.title.resolve(isZh),
                                            color = colors.textPrimary,
                                            fontSize = 13.sp,
                                            fontWeight = FontWeight.SemiBold,
                                            modifier = Modifier.weight(1f)
                                        )
                                        val badge = item.badgeText?.resolve(isZh)
                                        if (!badge.isNullOrBlank()) {
                                            Surface(
                                                shape = RoundedCornerShape(RokBotRadius.pill),
                                                color = colors.accent
                                            ) {
                                                Text(
                                                    text = badge,
                                                    color = colors.accentText,
                                                    fontSize = 11.sp,
                                                    fontWeight = FontWeight.SemiBold,
                                                    modifier = Modifier.padding(horizontal = 8.dp, vertical = 2.dp)
                                                )
                                            }
                                        }
                                    }
                                    val parsed = remember(effectiveWidgetJson) { parsePluginWidget(effectiveWidgetJson) }
                                    if (parsed != null) {
                                        Spacer(Modifier.height(8.dp))
                                        PluginWidgetRenderer(
                                            widget = parsed,
                                            isBusy = busySlotKey == slotKey,
                                            onInsertText = onInsertText,
                                            onExecuteAction = { aid, payload ->
                                                dispatchPluginAction(item.pluginId, item.title, item.slotDefId, slotKey, aid, payload, false)
                                            }
                                        )
                                    }
                                }
                            }
                        }
                        "button" -> {
                            Surface(
                                onClick = {
                                    item.actionId?.let { aid ->
                                        dispatchPluginAction(item.pluginId, item.title, item.slotDefId, slotKey, aid, null, true)
                                    }
                                },
                                shape = RoundedCornerShape(RokBotRadius.card),
                                color = colors.bgCard,
                                border = BorderStroke(RokBotSize.border, colors.border),
                                modifier = Modifier.fillMaxWidth()
                            ) {
                                Row(
                                    modifier = Modifier.padding(horizontal = 14.dp, vertical = 11.dp),
                                    verticalAlignment = Alignment.CenterVertically
                                ) {
                                    Icon(
                                        imageVector = resolvePluginIcon(item.icon),
                                        contentDescription = null,
                                        tint = colors.textPrimary,
                                        modifier = Modifier.size(18.dp)
                                    )
                                    Spacer(Modifier.width(10.dp))
                                    Text(
                                        text = item.title.resolve(isZh),
                                        color = colors.textPrimary,
                                        fontSize = 14.sp,
                                        fontWeight = FontWeight.SemiBold,
                                        modifier = Modifier.weight(1f)
                                    )
                                    Icon(Icons.Rounded.ChevronRight, contentDescription = null, tint = colors.textMuted)
                                }
                            }
                        }
                        else -> {
                            val parsed = remember(effectiveWidgetJson) { parsePluginWidget(effectiveWidgetJson) }
                            if (parsed != null) {
                                Surface(
                                    shape = RoundedCornerShape(RokBotRadius.card),
                                    color = colors.bgCard,
                                    border = BorderStroke(RokBotSize.border, colors.border),
                                    modifier = Modifier.fillMaxWidth()
                                ) {
                                    Column(modifier = Modifier.padding(14.dp)) {
                                        Row(
                                            modifier = Modifier.fillMaxWidth(),
                                            verticalAlignment = Alignment.CenterVertically
                                        ) {
                                            Icon(
                                                imageVector = resolvePluginIcon(item.icon),
                                                contentDescription = null,
                                                tint = colors.textPrimary,
                                                modifier = Modifier.size(15.dp)
                                            )
                                            Spacer(Modifier.width(6.dp))
                                            Text(
                                                text = item.pluginName.resolve(isZh).ifBlank { item.title.resolve(isZh) },
                                                color = colors.textMuted,
                                                fontSize = 11.5.sp,
                                                fontWeight = FontWeight.SemiBold,
                                                maxLines = 1,
                                                overflow = TextOverflow.Ellipsis,
                                                modifier = Modifier.weight(1f)
                                            )
                                        }
                                        Spacer(Modifier.height(8.dp))
                                        PluginWidgetRenderer(
                                            widget = parsed,
                                            isBusy = busySlotKey == slotKey,
                                            onInsertText = onInsertText,
                                            onExecuteAction = { aid, payload ->
                                                dispatchPluginAction(item.pluginId, item.title, item.slotDefId, slotKey, aid, payload, false)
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

    sheetWidgetState?.let { (pluginId, title, widgetJson) ->
        val parsed = remember(widgetJson) { parsePluginWidget(widgetJson) }
        if (parsed != null) {
            ModalBottomSheet(
                onDismissRequest = { sheetWidgetState = null },
                containerColor = RokBotPalette.bgHeader,
                shape = RoundedCornerShape(topStart = RokBotRadius.sheet, topEnd = RokBotRadius.sheet)
            ) {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .verticalScroll(rememberScrollState())
                        .padding(horizontal = 16.dp, vertical = 8.dp)
                ) {
                    Text(
                        text = title.resolve(isZh).ifBlank { pluginId },
                        color = RokBotPalette.textPrimary,
                        fontSize = 18.sp,
                        fontWeight = FontWeight.Bold,
                        modifier = Modifier.padding(bottom = 12.dp)
                    )
                    PluginWidgetRenderer(
                        widget = parsed,
                        isBusy = busySlotKey != null,
                        onInsertText = { txt ->
                            onInsertText?.invoke(txt)
                            sheetWidgetState = null
                        },
                        onExecuteAction = { aid, payload ->
                            dispatchPluginAction(pluginId, title, null, null, aid, payload, true)
                        }
                    )
                    Spacer(Modifier.height(24.dp))
                }
            }
        }
    }

    webPanelState?.let { (panelTitle, panelUrl) ->
        PluginWebPanelDialog(
            title = panelTitle,
            url = panelUrl,
            gatewayOrigin = effectiveGatewayOrigin,
            authToken = Storage.getToken(context)?.takeIf { it.isNotBlank() },
            onDismiss = { webPanelState = null }
        )
    }
}

internal fun isValidHttpOrHttpsPanelUrl(url: String?): Boolean {
    val trimmed = url?.trim().orEmpty()
    if (trimmed.isEmpty()) return false
    if (trimmed.any { it == '\r' || it == '\n' || it == '\t' }) return false
    val uri = runCatching { URI(trimmed) }.getOrNull() ?: return false
    val scheme = uri.scheme?.lowercase(Locale.US) ?: return false
    if (scheme != "http" && scheme != "https") return false
    if (uri.rawUserInfo != null) return false
    return !uri.host.isNullOrBlank()
}

internal fun extractHttpOrigin(url: String?): String? {
    val trimmed = url?.trim().orEmpty()
    if (trimmed.isEmpty()) return null
    val uri = runCatching { URI(trimmed) }.getOrNull() ?: return null
    val scheme = uri.scheme?.lowercase(Locale.US) ?: return null
    if (scheme != "http" && scheme != "https") return null
    if (uri.rawUserInfo != null) return null
    val host = uri.host?.takeIf { it.isNotBlank() } ?: return null
    val port = uri.port
    val portPart = if (port > 0 && !((scheme == "https" && port == 443) || (scheme == "http" && port == 80))) {
        ":$port"
    } else ""
    return "$scheme://$host$portPart"
}

internal fun validateAndResolveOpenPanelUrl(
    rawPanelUrl: String?,
    gatewayBaseUrl: String?
): String? {
    val trimmed = rawPanelUrl?.trim().orEmpty()
    if (trimmed.isEmpty()) return null
    if (trimmed.any { it == '\r' || it == '\n' || it == '\t' }) return null
    if (trimmed.startsWith("//")) return null

    val hasExplicitScheme = run {
        val colon = trimmed.indexOf(':')
        if (colon <= 0) false
        else {
            val beforeColon = trimmed.substring(0, colon)
            beforeColon.all { it.isLetterOrDigit() || it == '+' || it == '-' || it == '.' }
        }
    }

    val candidate = if (hasExplicitScheme) {
        trimmed
    } else {
        val base = gatewayBaseUrl?.trim()?.trimEnd('/')?.takeIf { isValidHttpOrHttpsPanelUrl(it) }
            ?: return null
        if (trimmed.startsWith("/")) "$base$trimmed" else "$base/$trimmed"
    }

    return candidate.takeIf { isValidHttpOrHttpsPanelUrl(it) }
}

internal fun isAllowedPluginPanelNavigation(
    targetUrl: String?,
    gatewayOrigin: String?,
    initialPanelUrl: String?
): Boolean {
    val trimmed = targetUrl?.trim().orEmpty()
    if (trimmed.isEmpty()) return false
    if (trimmed.equals("about:blank", ignoreCase = true)) return true
    if (!isValidHttpOrHttpsPanelUrl(trimmed)) return false

    val isTrustedGatewayPanel = !gatewayOrigin.isNullOrBlank() &&
        !initialPanelUrl.isNullOrBlank() &&
        WebViewDownloadHelper.shouldAttachBearerAuth(initialPanelUrl, gatewayOrigin)

    return if (isTrustedGatewayPanel) {
        WebViewDownloadHelper.shouldAttachBearerAuth(trimmed, gatewayOrigin)
    } else {
        val initialOrigin = extractHttpOrigin(initialPanelUrl) ?: return false
        WebViewDownloadHelper.shouldAttachBearerAuth(trimmed, initialOrigin)
    }
}

internal fun buildPluginPanelHeaders(
    panelUrl: String?,
    gatewayOrigin: String?,
    authToken: String?
): Map<String, String> {
    val token = authToken?.trim()?.takeIf { it.isNotEmpty() } ?: return emptyMap()
    if (!isValidHttpOrHttpsPanelUrl(panelUrl)) return emptyMap()
    return if (WebViewDownloadHelper.shouldAttachBearerAuth(panelUrl!!, gatewayOrigin)) {
        mapOf("Authorization" to "Bearer $token")
    } else {
        emptyMap()
    }
}

internal fun shouldEnablePluginPanelDownloadBridge(
    panelUrl: String?,
    gatewayOrigin: String?
): Boolean {
    if (!isValidHttpOrHttpsPanelUrl(panelUrl)) return false
    return WebViewDownloadHelper.shouldAttachBearerAuth(panelUrl!!, gatewayOrigin)
}

@SuppressLint("SetJavaScriptEnabled")
@Composable
fun PluginWebPanelDialog(
    title: String,
    url: String,
    onDismiss: () -> Unit,
    authToken: String? = null,
    gatewayOrigin: String? = null
) {
    val context = LocalContext.current
    val colors = RokBotPalette
    val isZh = LocalIsChinese.current
    val validInitialUrl = remember(url) { isValidHttpOrHttpsPanelUrl(url) }
    val resolvedGatewayOrigin = remember(gatewayOrigin, context) {
        gatewayOrigin?.trim()?.takeIf { it.isNotEmpty() }
            ?: selectEffectiveHttpGatewayUrl(null, Storage.getGatewayUrl(context))
    }
    val trustedGatewayPanel = remember(url, resolvedGatewayOrigin) {
        shouldEnablePluginPanelDownloadBridge(url, resolvedGatewayOrigin)
    }
    var isLoading by remember(url) { mutableStateOf(validInitialUrl) }
    var pageCommitted by remember(url) { mutableStateOf(!validInitialUrl) }
    var errorMsg by remember(url) {
        mutableStateOf<String?>(
            if (validInitialUrl) null else if (isZh) "无效的面板链接" else "Invalid panel URL"
        )
    }
    var canGoBack by remember(url) { mutableStateOf(false) }
    var currentUrl by remember(url) { mutableStateOf(if (validInitialUrl) url else "") }
    var webViewRef by remember { mutableStateOf<WebView?>(null) }
    val initialHeaders = remember(url, resolvedGatewayOrigin, authToken) {
        buildPluginPanelHeaders(url, resolvedGatewayOrigin, authToken)
    }
    val latestGatewayOrigin by rememberUpdatedState(resolvedGatewayOrigin)
    val latestPanelUrl by rememberUpdatedState(url)
    val latestAuthToken by rememberUpdatedState(authToken)
    val latestIsZh by rememberUpdatedState(isZh)
    val latestTrustedGatewayPanel by rememberUpdatedState(trustedGatewayPanel)
    LaunchedEffect(url) {
        if (!validInitialUrl) return@LaunchedEffect
        kotlinx.coroutines.delay(4_500L)
        if (!pageCommitted && errorMsg == null) {
            pageCommitted = true
            isLoading = false
        }
    }
    Dialog(
        onDismissRequest = onDismiss,
        properties = DialogProperties(usePlatformDefaultWidth = false, dismissOnBackPress = false)
    ) {
        val dialogWindow = (androidx.compose.ui.platform.LocalView.current.parent as? DialogWindowProvider)?.window
        SideEffect {
            dialogWindow?.setBackgroundDrawable(android.graphics.drawable.ColorDrawable(colors.bgPaper.toArgb()))
        }
        androidx.activity.compose.BackHandler(enabled = true) {
            val wv = webViewRef
            if (wv != null && wv.canGoBack()) {
                wv.goBack()
                canGoBack = wv.canGoBack()
            } else {
                onDismiss()
            }
        }
        Surface(
            modifier = Modifier.fillMaxSize(),
            color = colors.bgPaper
        ) {
            Column(modifier = Modifier.fillMaxSize().statusBarsPadding().navigationBarsPadding()) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .height(48.dp)
                        .zIndex(2f)
                        .background(colors.bgPaper)
                        .padding(horizontal = 8.dp),
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    if (canGoBack) {
                        IconButton(onClick = {
                            webViewRef?.let { wv ->
                                if (wv.canGoBack()) {
                                    wv.goBack()
                                    canGoBack = wv.canGoBack()
                                }
                            }
                        }) {
                            Icon(Icons.AutoMirrored.Rounded.ArrowBack, contentDescription = tr("后退", "Back"), tint = colors.textPrimary)
                        }
                    }
                    IconButton(onClick = onDismiss) {
                        Icon(Icons.Rounded.Close, contentDescription = tr("关闭", "Close"), tint = colors.textPrimary)
                    }
                    Text(
                        text = title,
                        color = colors.textPrimary,
                        fontSize = 16.sp,
                        fontWeight = FontWeight.SemiBold,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f)
                    )
                    IconButton(onClick = {
                        val candidate = currentUrl.ifBlank { url }
                        if (isValidHttpOrHttpsPanelUrl(candidate)) {
                            val safeCandidate = stripTicketQueryParam(candidate)
                            runCatching {
                                val intent = Intent(Intent.ACTION_VIEW, Uri.parse(safeCandidate)).apply {
                                    putExtra("dev.rokbot.nativeapp.ALLOW_EXTERNAL", true)
                                    if (context !is Activity) {
                                        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                                    }
                                }
                                context.startActivity(intent)
                            }
                        }
                    }) {
                        Icon(Icons.Rounded.OpenInBrowser, contentDescription = tr("在浏览器打开", "Open in browser"), tint = colors.textPrimary)
                    }
                }
                HorizontalDivider(color = colors.borderSubtle, thickness = 0.5.dp, modifier = Modifier.zIndex(2f))
                if (isLoading) {
                    LinearProgressIndicator(
                        modifier = Modifier.fillMaxWidth().height(2.dp).zIndex(2f),
                        color = colors.blueAccent,
                        trackColor = Color.Transparent
                    )
                }
                Box(modifier = Modifier.weight(1f).fillMaxWidth().clipToBounds().background(colors.bgPaper).imePadding()) {
                    if (errorMsg != null) {
                        Column(
                            modifier = Modifier.align(Alignment.Center).padding(24.dp),
                            horizontalAlignment = Alignment.CenterHorizontally,
                            verticalArrangement = Arrangement.spacedBy(10.dp)
                        ) {
                            Text(errorMsg.orEmpty(), color = colors.textMuted, fontSize = 13.sp)
                            OutlinedButton(onClick = {
                                errorMsg = null
                                pageCommitted = false
                                isLoading = true
                                webViewRef?.reload()
                            }) {
                                Text(tr("重试", "Retry"))
                            }
                        }
                    } else {
                        AndroidView(
                            modifier = Modifier.fillMaxSize(),
                            factory = { ctx ->
                                val wv = WebView(ctx).apply {
                                    webViewRef = this
                                    layoutParams = FrameLayout.LayoutParams(
                                        ViewGroup.LayoutParams.MATCH_PARENT,
                                        ViewGroup.LayoutParams.MATCH_PARENT
                                    )
                                    setBackgroundColor(colors.bgPaper.toArgb())
                                    settings.javaScriptEnabled = true
                                    settings.domStorageEnabled = true
                                    settings.databaseEnabled = true
                                    settings.cacheMode = WebSettings.LOAD_DEFAULT
                                    settings.allowFileAccess = false
                                    settings.allowContentAccess = false
                                    @Suppress("DEPRECATION")
                                    settings.allowFileAccessFromFileURLs = false
                                    @Suppress("DEPRECATION")
                                    settings.allowUniversalAccessFromFileURLs = false
                                    settings.mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
                                    settings.mediaPlaybackRequiresUserGesture = false
                                    settings.useWideViewPort = true
                                    settings.loadWithOverviewMode = true
                                    settings.setSupportZoom(true)
                                    settings.builtInZoomControls = true
                                    settings.displayZoomControls = false
                                    CookieManager.getInstance().setAcceptCookie(true)
                                    CookieManager.getInstance().setAcceptThirdPartyCookies(this, false)
                                    WebViewDownloadHelper.attach(
                                        context = ctx,
                                        webView = this,
                                        gatewayUrlProvider = { latestGatewayOrigin },
                                        authTokenProvider = { latestAuthToken },
                                        isZh = latestIsZh,
                                        enableJsBridge = latestTrustedGatewayPanel
                                    )
                                    webViewClient = object : WebViewClient() {
                                        override fun shouldOverrideUrlLoading(
                                            view: WebView?,
                                            request: WebResourceRequest?
                                        ): Boolean {
                                            val uri = request?.url ?: return true
                                            val urlStr = uri.toString()
                                            if (isAllowedPluginPanelNavigation(urlStr, latestGatewayOrigin, latestPanelUrl)) {
                                                return false
                                            }
                                            val scheme = uri.scheme?.lowercase(Locale.US)
                                            if (request.isForMainFrame && request.hasGesture() &&
                                                (scheme == "http" || scheme == "https") &&
                                                isValidHttpOrHttpsPanelUrl(urlStr)
                                            ) {
                                                runCatching {
                                                    val safeUri = Uri.parse(stripTicketQueryParam(urlStr))
                                                    val intent = Intent(Intent.ACTION_VIEW, safeUri).apply {
                                                        putExtra("dev.rokbot.nativeapp.ALLOW_EXTERNAL", true)
                                                        if (ctx !is Activity) {
                                                            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                                                        }
                                                    }
                                                    ctx.startActivity(intent)
                                                }
                                            }
                                            return true
                                        }

                                        override fun onPageCommitVisible(view: WebView?, pageUrl: String?) {
                                            pageCommitted = true
                                            canGoBack = view?.canGoBack() == true
                                            if (!pageUrl.isNullOrBlank()) currentUrl = pageUrl
                                        }

                                        override fun onPageFinished(view: WebView?, pageUrl: String?) {
                                            super.onPageFinished(view, pageUrl)
                                            isLoading = false
                                            pageCommitted = true
                                            canGoBack = view?.canGoBack() == true
                                            if (!pageUrl.isNullOrBlank()) currentUrl = pageUrl
                                            if (latestTrustedGatewayPanel) {
                                                WebViewDownloadHelper.injectBlobInterceptor(view)
                                            }
                                            runCatching { CookieManager.getInstance().flush() }
                                        }

                                        override fun doUpdateVisitedHistory(view: WebView?, pageUrl: String?, isReload: Boolean) {
                                            canGoBack = view?.canGoBack() == true
                                            if (!pageUrl.isNullOrBlank()) currentUrl = pageUrl
                                        }

                                        override fun onReceivedError(
                                            view: WebView?,
                                            request: WebResourceRequest?,
                                            error: WebResourceError?
                                        ) {
                                            if (request?.isForMainFrame != true) return
                                            val desc = error?.description?.toString().orEmpty()
                                            if (desc.contains("ERR_ABORTED", ignoreCase = true)) return
                                            isLoading = false
                                            pageCommitted = true
                                            errorMsg = desc.ifBlank { if (isZh) "页面加载失败，请重试。" else "Failed to load page." }
                                        }

                                        override fun onRenderProcessGone(
                                            view: WebView?,
                                            detail: RenderProcessGoneDetail?
                                        ): Boolean {
                                            webViewRef = null
                                            runCatching { view?.destroy() }
                                            isLoading = false
                                            pageCommitted = true
                                            errorMsg = if (isZh) "渲染进程已退出，请关闭后重试。" else "Renderer exited. Please retry."
                                            return true
                                        }
                                    }
                                    webChromeClient = object : WebChromeClient() {
                                        override fun onProgressChanged(view: WebView?, newProgress: Int) {
                                            if (newProgress >= 80 && !pageCommitted) pageCommitted = true
                                            if (newProgress >= 100) isLoading = false
                                        }
                                    }
                                    tag = url
                                    if (initialHeaders.isNotEmpty()) {
                                        loadUrl(url, initialHeaders)
                                    } else {
                                        loadUrl(url)
                                    }
                                }
                                FrameLayout(ctx).apply {
                                    clipChildren = true
                                    clipToPadding = true
                                    layoutParams = ViewGroup.LayoutParams(
                                        ViewGroup.LayoutParams.MATCH_PARENT,
                                        ViewGroup.LayoutParams.MATCH_PARENT
                                    )
                                    addView(wv)
                                }
                            },
                            update = { container ->
                                val view = (container.getChildAt(0) as? WebView) ?: return@AndroidView
                                WebViewDownloadHelper.syncJsBridge(
                                    context = container.context,
                                    webView = view,
                                    isZh = isZh,
                                    enabled = trustedGatewayPanel
                                )
                                if (view.tag != url && validInitialUrl) {
                                    view.tag = url
                                    isLoading = true
                                    pageCommitted = false
                                    errorMsg = null
                                    currentUrl = url
                                    if (initialHeaders.isNotEmpty()) {
                                        view.loadUrl(url, initialHeaders)
                                    } else {
                                        view.loadUrl(url)
                                    }
                                }
                            }
                        )
                    }
                    if (!pageCommitted && errorMsg == null) {
                        Box(
                            modifier = Modifier.fillMaxSize().background(colors.bgPaper),
                            contentAlignment = Alignment.Center
                        ) {
                            CircularProgressIndicator(modifier = Modifier.size(22.dp), strokeWidth = 2.2.dp)
                        }
                    }
                }
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun PluginActionResultSheet(
    pluginId: String,
    title: String,
    widgetJson: JsonObject,
    repository: ChatRepository,
    agentId: String,
    onInsertText: ((String) -> Unit)? = null,
    onDismiss: () -> Unit
) {
    val isZh = LocalIsChinese.current
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val haptics = rememberRokBotHaptics()
    var activeWidgetJson by remember(widgetJson) { mutableStateOf(widgetJson) }
    var busy by remember { mutableStateOf(false) }
    val parsed = remember(activeWidgetJson) { parsePluginWidget(activeWidgetJson) }

    if (parsed != null) {
        ModalBottomSheet(
            onDismissRequest = onDismiss,
            containerColor = RokBotPalette.bgHeader,
            shape = RoundedCornerShape(topStart = RokBotRadius.sheet, topEnd = RokBotRadius.sheet)
        ) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .verticalScroll(rememberScrollState())
                    .padding(horizontal = 16.dp, vertical = 8.dp)
            ) {
                Text(
                    text = title,
                    color = RokBotPalette.textPrimary,
                    fontSize = 18.sp,
                    fontWeight = FontWeight.Bold,
                    modifier = Modifier.padding(bottom = 12.dp)
                )
                PluginWidgetRenderer(
                    widget = parsed,
                    isBusy = busy,
                    onInsertText = { txt ->
                        onInsertText?.invoke(txt)
                        onDismiss()
                    },
                    onExecuteAction = { aid, payload ->
                        if (busy) return@PluginWidgetRenderer
                        busy = true
                        scope.launch {
                            runCatching {
                                repository.api.executePluginAction(
                                    pluginId = pluginId,
                                    actionId = aid,
                                    agentId = agentId,
                                    payload = payload
                                )
                            }.onSuccess { res ->
                                haptics.confirm()
                                res.toast?.resolve(isZh)?.takeIf { it.isNotBlank() }?.let { msg ->
                                    Toast.makeText(context, msg, Toast.LENGTH_SHORT).show()
                                }
                                if (!res.insertText.isNullOrBlank()) {
                                    onInsertText?.invoke(res.insertText)
                                    onDismiss()
                                }
                                if (res.widget != null) {
                                    activeWidgetJson = res.widget
                                }
                                repository.refreshPluginRuntime(agentId)
                            }.onFailure { err ->
                                haptics.reject()
                                Toast.makeText(context, err.message ?: (if (isZh) "执行失败" else "Failed"), Toast.LENGTH_SHORT).show()
                            }
                            busy = false
                        }
                    }
                )
                Spacer(Modifier.height(24.dp))
            }
        }
    }
}

@Composable
fun PluginWidgetRenderer(
    widget: PluginWidget,
    isBusy: Boolean = false,
    onInsertText: ((String) -> Unit)? = null,
    onExecuteAction: (actionId: String, payload: JsonObject?) -> Unit
) {
    val colors = RokBotPalette
    val isZh = LocalIsChinese.current
    val context = LocalContext.current

    when (widget) {
        is PluginWidget.StatGrid -> {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                widget.title?.resolve(isZh)?.takeIf { it.isNotBlank() }?.let { t ->
                    Text(t, color = colors.textPrimary, fontSize = 14.sp, fontWeight = FontWeight.SemiBold)
                }
                val rows = widget.items.chunked(2)
                rows.forEach { pair ->
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(8.dp)
                    ) {
                        pair.forEach { item ->
                            val toneColor = when (item.tone) {
                                "accent" -> colors.accent
                                "success" -> colors.success
                                "warn" -> colors.warning
                                else -> colors.textPrimary
                            }
                            Surface(
                                shape = RoundedCornerShape(12.dp),
                                color = colors.bgSurface2,
                                border = BorderStroke(RokBotSize.border, colors.border),
                                modifier = Modifier.weight(1f)
                            ) {
                                Column(modifier = Modifier.padding(horizontal = 12.dp, vertical = 10.dp)) {
                                    Text(
                                        text = item.label.resolve(isZh),
                                        color = colors.textSecondary,
                                        fontSize = 11.5.sp,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis
                                    )
                                    Spacer(Modifier.height(3.dp))
                                    Text(
                                        text = item.value,
                                        color = toneColor,
                                        fontSize = 18.sp,
                                        fontWeight = FontWeight.Bold,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis
                                    )
                                    if (!item.delta.isNullOrBlank()) {
                                        Text(
                                            text = item.delta,
                                            color = colors.textMuted,
                                            fontSize = 11.sp,
                                            maxLines = 1
                                        )
                                    }
                                }
                            }
                        }
                        if (pair.size == 1) Spacer(Modifier.weight(1f))
                    }
                }
            }
        }

        is PluginWidget.KvList -> {
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                widget.title?.resolve(isZh)?.takeIf { it.isNotBlank() }?.let { t ->
                    Text(t, color = colors.textPrimary, fontSize = 14.sp, fontWeight = FontWeight.SemiBold)
                }
                widget.items.forEachIndexed { idx, item ->
                    if (idx > 0) HorizontalDivider(color = colors.borderSubtle)
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(vertical = 4.dp),
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        Text(
                            text = item.key.resolve(isZh),
                            color = colors.textSecondary,
                            fontSize = 13.sp,
                            modifier = Modifier.weight(1f)
                        )
                        Text(
                            text = item.value,
                            color = colors.textPrimary,
                            fontSize = 13.sp,
                            fontWeight = FontWeight.Medium,
                            fontFamily = FontFamily.Monospace
                        )
                    }
                }
            }
        }

        is PluginWidget.Progress -> {
            val ratio = (widget.value / widget.max).coerceIn(0f, 1f)
            val pct = (ratio * 100f).toInt()
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    Text(
                        text = widget.label.resolve(isZh),
                        color = colors.textPrimary,
                        fontSize = 13.5.sp,
                        fontWeight = FontWeight.SemiBold,
                        modifier = Modifier.weight(1f)
                    )
                    val unitSuffix = widget.unit?.let { " $it" }.orEmpty()
                    Text(
                        text = "${widget.value.toInt()} / ${widget.max.toInt()}$unitSuffix ($pct%)",
                        color = colors.textPrimary,
                        fontSize = 12.sp,
                        fontWeight = FontWeight.SemiBold
                    )
                }
                LinearProgressIndicator(
                    progress = { ratio },
                    color = colors.accent,
                    trackColor = colors.bgSurface2,
                    modifier = Modifier
                        .fillMaxWidth()
                        .height(6.dp)
                        .clip(CircleShape)
                )
                widget.hint?.resolve(isZh)?.takeIf { it.isNotBlank() }?.let { h ->
                    Text(h, color = colors.textMuted, fontSize = 11.5.sp)
                }
            }
        }

        is PluginWidget.Tabs -> {
            var activeId by remember(widget) {
                mutableStateOf(widget.activeTabId ?: widget.tabs.firstOrNull()?.id)
            }
            val currentTab = widget.tabs.firstOrNull { it.id == activeId } ?: widget.tabs.firstOrNull()
            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .horizontalScroll(rememberScrollState()),
                    horizontalArrangement = Arrangement.spacedBy(6.dp)
                ) {
                    widget.tabs.forEach { tab ->
                        val selected = tab.id == currentTab?.id
                        FilterChip(
                            selected = selected,
                            onClick = { activeId = tab.id },
                            label = { Text(tab.label.resolve(isZh), fontSize = 12.sp) },
                            shape = RoundedCornerShape(RokBotRadius.pill)
                        )
                    }
                }
                if (currentTab != null) {
                    PluginWidgetRenderer(
                        widget = currentTab.body,
                        isBusy = isBusy,
                        onInsertText = onInsertText,
                        onExecuteAction = onExecuteAction
                    )
                }
            }
        }

        is PluginWidget.MarkdownCard -> {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    Text(
                        text = widget.title?.resolve(isZh).orEmpty(),
                        color = colors.textPrimary,
                        fontSize = 14.sp,
                        fontWeight = FontWeight.SemiBold,
                        modifier = Modifier.weight(1f)
                    )
                    IconButton(
                        onClick = {
                            val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
                            cm?.setPrimaryClip(ClipData.newPlainText("plugin_markdown", widget.content))
                            Toast.makeText(context, if (isZh) "已复制内容" else "Copied", Toast.LENGTH_SHORT).show()
                        },
                        modifier = Modifier.size(32.dp)
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.ContentCopy,
                            contentDescription = tr("复制", "Copy"),
                            tint = colors.textSecondary,
                            modifier = Modifier.size(16.dp)
                        )
                    }
                }
                Surface(
                    shape = RoundedCornerShape(12.dp),
                    color = colors.bgSurface2,
                    modifier = Modifier.fillMaxWidth()
                ) {
                    Box(modifier = Modifier.padding(12.dp)) {
                        Markdown(
                            content = widget.content,
                            colors = markdownColor(
                                text = colors.textPrimary,
                                codeBackground = colors.bgCodeBlock,
                                inlineCodeBackground = colors.bgCodeBlock
                            ),
                            typography = markdownTypography(
                                h1 = MaterialTheme.typography.titleMedium.copy(fontSize = 17.sp, lineHeight = 22.sp, fontWeight = FontWeight.SemiBold),
                                h2 = MaterialTheme.typography.titleSmall.copy(fontSize = 15.5.sp, lineHeight = 21.sp, fontWeight = FontWeight.SemiBold),
                                h3 = MaterialTheme.typography.titleSmall.copy(fontSize = 14.sp, lineHeight = 20.sp, fontWeight = FontWeight.SemiBold),
                                h4 = MaterialTheme.typography.bodyMedium.copy(fontSize = 13.5.sp, lineHeight = 19.sp, fontWeight = FontWeight.SemiBold),
                                text = MaterialTheme.typography.bodyMedium.copy(fontSize = 13.5.sp, lineHeight = 20.sp),
                                bullet = MaterialTheme.typography.bodyMedium.copy(fontSize = 13.5.sp, lineHeight = 20.sp),
                                code = MaterialTheme.typography.bodySmall.copy(fontSize = 12.sp, lineHeight = 17.sp, fontFamily = FontFamily.Monospace)
                            )
                        )
                    }
                }
            }
        }

        is PluginWidget.Form -> {
            val textValues = remember(widget) {
                mutableStateMapOf<String, String>().apply {
                    widget.fields.forEach { f ->
                        if (f.type != "boolean") {
                            put(f.key, f.defaultValue ?: f.options.firstOrNull().orEmpty())
                        }
                    }
                }
            }
            val boolValues = remember(widget) {
                mutableStateMapOf<String, Boolean>().apply {
                    widget.fields.forEach { f ->
                        if (f.type == "boolean") put(f.key, f.defaultBool)
                    }
                }
            }

            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                widget.title?.resolve(isZh)?.takeIf { it.isNotBlank() }?.let { t ->
                    Text(t, color = colors.textPrimary, fontSize = 14.5.sp, fontWeight = FontWeight.SemiBold)
                }
                widget.fields.forEach { field ->
                    when (field.type) {
                        "boolean" -> {
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                verticalAlignment = Alignment.CenterVertically
                            ) {
                                Text(
                                    text = field.label.resolve(isZh),
                                    color = colors.textPrimary,
                                    fontSize = 13.5.sp,
                                    modifier = Modifier.weight(1f)
                                )
                                RokBotSwitch(
                                    checked = boolValues[field.key] == true,
                                    onCheckedChange = { boolValues[field.key] = it }
                                )
                            }
                        }
                        "select" -> {
                            Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                                Text(field.label.resolve(isZh), color = colors.textSecondary, fontSize = 12.sp)
                                Row(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .horizontalScroll(rememberScrollState()),
                                    horizontalArrangement = Arrangement.spacedBy(6.dp)
                                ) {
                                    field.options.forEach { opt ->
                                        val selected = textValues[field.key] == opt
                                        FilterChip(
                                            selected = selected,
                                            onClick = { textValues[field.key] = opt },
                                            label = { Text(opt, fontSize = 12.sp) },
                                            shape = RoundedCornerShape(RokBotRadius.pill)
                                        )
                                    }
                                }
                            }
                        }
                        else -> {
                            OutlinedTextField(
                                value = textValues[field.key].orEmpty(),
                                onValueChange = { textValues[field.key] = it },
                                label = { Text(field.label.resolve(isZh)) },
                                placeholder = field.placeholder?.let { { Text(it) } },
                                keyboardOptions = KeyboardOptions(
                                    keyboardType = if (field.type == "number") KeyboardType.Decimal else KeyboardType.Text
                                ),
                                shape = RoundedCornerShape(RokBotRadius.input),
                                modifier = Modifier.fillMaxWidth()
                            )
                        }
                    }
                }
                Button(
                    onClick = {
                        val payload = buildJsonObject {
                            widget.fields.forEach { f ->
                                when (f.type) {
                                    "boolean" -> put(f.key, boolValues[f.key] == true)
                                    "number" -> {
                                        val num = textValues[f.key]?.toDoubleOrNull()
                                        if (num != null) put(f.key, num)
                                    }
                                    else -> put(f.key, textValues[f.key].orEmpty())
                                }
                            }
                        }
                        onExecuteAction(widget.actionId, payload)
                    },
                    enabled = !isBusy,
                    shape = RoundedCornerShape(RokBotRadius.pill),
                    colors = ButtonDefaults.buttonColors(
                        containerColor = colors.accent,
                        contentColor = colors.accentText
                    ),
                    modifier = Modifier.fillMaxWidth()
                ) {
                    if (isBusy) {
                        CircularProgressIndicator(strokeWidth = 2.dp, modifier = Modifier.size(16.dp), color = colors.accentText)
                        Spacer(Modifier.width(8.dp))
                    }
                    Text(widget.submitLabel?.resolve(isZh) ?: tr("提交", "Submit"), fontWeight = FontWeight.SemiBold)
                }
            }
        }

        is PluginWidget.ButtonRow -> {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                widget.title?.resolve(isZh)?.takeIf { it.isNotBlank() }?.let { t ->
                    Text(t, color = colors.textPrimary, fontSize = 14.sp, fontWeight = FontWeight.SemiBold)
                }
                FlowRow(
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp)
                ) {
                    widget.buttons.forEach { btn ->
                        val container = when (btn.style) {
                            "primary" -> colors.accent
                            "danger" -> colors.danger
                            else -> colors.bgSurface2
                        }
                        val content = when (btn.style) {
                            "primary" -> colors.accentText
                            "danger" -> Color.White
                            else -> colors.textPrimary
                        }
                        Surface(
                            onClick = {
                                if (!btn.insertText.isNullOrBlank() && onInsertText != null) {
                                    onInsertText(btn.insertText)
                                } else {
                                    onExecuteAction(btn.actionId, btn.payload)
                                }
                            },
                            shape = RoundedCornerShape(RokBotRadius.pill),
                            color = container,
                            border = if (btn.style == "secondary") BorderStroke(RokBotSize.border, colors.border) else null
                        ) {
                            Text(
                                text = btn.label.resolve(isZh),
                                color = content,
                                fontSize = 13.sp,
                                fontWeight = FontWeight.SemiBold,
                                modifier = Modifier.padding(horizontal = 13.dp, vertical = 8.dp)
                            )
                        }
                    }
                }
            }
        }

        is PluginWidget.Unknown -> {
            Text(
                text = tr("不支持的插件组件：${widget.rawType}", "Unsupported plugin widget: ${widget.rawType}"),
                color = colors.textMuted,
                fontSize = 12.sp
            )
        }
    }
}
