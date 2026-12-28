@file:OptIn(ExperimentalMaterial3Api::class, ExperimentalLayoutApi::class)

package dev.rokbot.app.ui.chat

import android.content.Context
import android.widget.Toast
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.AutoAwesome
import androidx.compose.material.icons.rounded.Check
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.GridView
import androidx.compose.material.icons.rounded.Groups
import androidx.compose.material.icons.rounded.KeyboardArrowDown
import androidx.compose.material.icons.rounded.Refresh
import androidx.compose.material.icons.rounded.Search
import androidx.compose.material.icons.rounded.Star
import androidx.compose.material.icons.rounded.StarOutline
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.VerticalDivider
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.rokbot.app.data.model.CatalogModelEntry
import dev.rokbot.app.data.model.ModelProviderInfo
import dev.rokbot.app.data.model.ModelSummaryProfile
import dev.rokbot.app.data.model.ModelSummaryResponse
import dev.rokbot.app.data.model.RouteInfo
import dev.rokbot.app.data.model.SetBotModelRouteResponse
import dev.rokbot.app.ui.components.SquircleSheetShape
import dev.rokbot.app.ui.components.holdBackSwipeWhileDragging
import dev.rokbot.app.ui.components.rememberRokBotHaptics
import dev.rokbot.app.ui.connectors.ModelBrandIcon
import dev.rokbot.app.ui.connectors.resolveModelBrandKey
import dev.rokbot.app.ui.connectors.resolveProfileBrandKey
import dev.rokbot.app.ui.theme.LocalIsChinese
import dev.rokbot.app.ui.theme.RokBotPalette
import dev.rokbot.app.ui.theme.RokBotSandTokens
import dev.rokbot.app.ui.theme.tr
import dev.rokbot.design.tokens.RokBotRadius
import dev.rokbot.design.tokens.RokBotSize
import kotlinx.coroutines.launch

data class EffectiveBotModelState(
    val isGroup: Boolean,
    val activeProfile: ModelSummaryProfile?,
    val defaultProfile: ModelSummaryProfile?,
    val activeRoute: RouteInfo?,
    val isOverridden: Boolean,
    val activeEffort: String,
    val supportedEfforts: List<String>,
    val authType: String,
    val displayLabel: String
)

data class HostModelPickerGroup(
    val providerId: String,
    val providerName: String,
    val providerBaseUrl: String = "",
    val profiles: List<ModelSummaryProfile> = emptyList(),
    val catalogModels: List<CatalogModelEntry> = emptyList()
)

object ModelFavoritesStore {
    private const val PREFS_NAME = "rokbot_model_prefs"
    const val KEY_FAVORITES = "rokbot_fav_models_v1"

    fun load(context: Context): Set<String> {
        val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        return prefs.getStringSet(KEY_FAVORITES, emptySet())?.toSet().orEmpty()
    }

    fun toggle(context: Context, favKey: String): Set<String> {
        val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        val current = prefs.getStringSet(KEY_FAVORITES, emptySet())?.toMutableSet() ?: mutableSetOf()
        if (!current.add(favKey)) {
            current.remove(favKey)
        }
        prefs.edit().putStringSet(KEY_FAVORITES, current).apply()
        return current.toSet()
    }
}

fun favoriteModelKey(providerId: String, model: String): String = "$providerId::$model"

fun isProviderGroupExpanded(
    providerId: String,
    expandedProviderIds: Set<String>,
    scope: String,
    searchQuery: String
): Boolean {
    if (searchQuery.trim().isNotEmpty()) return true
    if (scope == "fav") return true
    if (scope != "all" && scope == providerId) return true
    return providerId in expandedProviderIds
}

fun formatShortContextWindow(tokens: Int?): String? {
    val n = tokens ?: return null
    if (n <= 0) return null
    if (n >= 1_000_000) {
        return if (n % 1_000_000 == 0) {
            "${n / 1_000_000}M"
        } else {
            String.format(java.util.Locale.US, "%.1fM", n / 1_000_000.0)
        }
    }
    return "${Math.round(n / 1000.0)}K"
}

fun stripProviderNamePrefix(profileName: String, model: String, providerName: String): String {
    val nm = profileName.ifBlank { model }
    val prefix = "$providerName · "
    return if (providerName.isNotBlank() && nm.startsWith(prefix)) {
        nm.removePrefix(prefix)
    } else {
        nm.ifBlank { model }
    }
}

fun filterAndGroupHostModels(
    profiles: List<ModelSummaryProfile>,
    providers: List<ModelProviderInfo> = emptyList(),
    catalogByProvider: Map<String, List<CatalogModelEntry>> = emptyMap(),
    scope: String = "all",
    query: String = "",
    favorites: Set<String> = emptySet(),
    includeCatalog: Boolean = false
): Pair<List<HostModelPickerGroup>, Boolean> {
    val q = query.trim().lowercase()
    val provMeta = linkedMapOf<String, Pair<String, String>>()
    providers.forEach { p ->
        provMeta[p.id] = p.name.ifBlank { p.id } to p.baseUrl
    }
    profiles.forEach { pr ->
        val pid = pr.providerId.ifBlank { "default" }
        if (!provMeta.containsKey(pid)) {
            provMeta[pid] = pr.providerName.ifBlank { pid } to ""
        }
    }

    val profsByProv = profiles.groupBy { it.providerId.ifBlank { "default" } }
    val groups = mutableListOf<HostModelPickerGroup>()
    var exactMatch = false

    for ((pid, meta) in provMeta) {
        if (scope != "all" && scope != "fav" && scope != pid) continue
        val (pName, pBaseUrl) = meta
        val pProfs = profsByProv[pid].orEmpty()
        val seenModels = mutableSetOf<String>()
        val matchedProfs = mutableListOf<ModelSummaryProfile>()

        for (pr in pProfs) {
            seenModels.add(pr.model)
            val fk = favoriteModelKey(pid, pr.model)
            if (scope == "fav" && fk !in favorites) continue
            val disp = stripProviderNamePrefix(pr.name, pr.model, pName)
            if (q.isNotEmpty()) {
                val hay = "$disp ${pr.model} $pName $pid ${pr.accountLabel.orEmpty()}".lowercase()
                if (!hay.contains(q)) continue
            }
            if (q.isNotEmpty() && pr.model.lowercase() == q) exactMatch = true
            matchedProfs.add(pr)
        }

        val matchedCatalog = mutableListOf<CatalogModelEntry>()
        if (includeCatalog) {
            var extraShown = 0
            for (m in catalogByProvider[pid].orEmpty()) {
                if (m.hidden || (m.modality.isNotBlank() && m.modality != "chat")) continue
                if (m.id in seenModels) continue
                if (q.isEmpty() && extraShown >= 24) break
                val fk = favoriteModelKey(pid, m.id)
                if (scope == "fav" && fk !in favorites) continue
                val disp = m.displayName.ifBlank { m.id }
                if (q.isNotEmpty()) {
                    val hay = "$disp ${m.id} $pName".lowercase()
                    if (!hay.contains(q)) continue
                }
                if (q.isNotEmpty() && m.id.lowercase() == q) exactMatch = true
                matchedCatalog.add(m)
                extraShown += 1
            }
        }

        if (matchedProfs.isNotEmpty() || matchedCatalog.isNotEmpty()) {
            groups.add(
                HostModelPickerGroup(
                    providerId = pid,
                    providerName = pName,
                    providerBaseUrl = pBaseUrl,
                    profiles = matchedProfs,
                    catalogModels = matchedCatalog
                )
            )
        }
    }

    return groups to exactMatch
}

fun resolveEffectiveBotModelState(
    agentId: String,
    isGroup: Boolean,
    summary: ModelSummaryResponse?,
    isZh: Boolean = false
): EffectiveBotModelState {
    if (isGroup) {
        return EffectiveBotModelState(
            isGroup = true,
            activeProfile = null,
            defaultProfile = null,
            activeRoute = null,
            isOverridden = false,
            activeEffort = "default",
            supportedEfforts = emptyList(),
            authType = "api-key",
            displayLabel = if (isZh) "按发言 Bot 决定模型" else "Per-speaker model"
        )
    }
    val profiles = summary?.profiles.orEmpty()
    val defaultRoute = summary?.defaultRoute
    val botRoute = summary?.botRoutes?.get(agentId)?.takeIf { it.profileId.isNotBlank() }
    val activeRoute = botRoute ?: defaultRoute
    val defaultProfile = profiles.firstOrNull { it.id == defaultRoute?.profileId }
    val activeProfile = profiles.firstOrNull { it.id == activeRoute?.profileId } ?: defaultProfile
    val isOverridden = botRoute != null
    val activeEffort = activeRoute?.effort?.takeIf { it.isNotBlank() } ?: "default"
    val supportedEfforts = activeProfile?.efforts.orEmpty()
    val authType = activeProfile?.authType?.ifBlank { "api-key" } ?: "api-key"
    val displayLabel = activeProfile?.let { p ->
        p.name.ifBlank { p.model }.ifBlank { p.id }
    } ?: if (isZh) "Host 默认" else "Host Default"
    return EffectiveBotModelState(
        isGroup = false,
        activeProfile = activeProfile,
        defaultProfile = defaultProfile,
        activeRoute = activeRoute,
        isOverridden = isOverridden,
        activeEffort = activeEffort,
        supportedEfforts = supportedEfforts,
        authType = authType,
        displayLabel = displayLabel
    )
}

fun filterQuickModelProfiles(
    profiles: List<ModelSummaryProfile>,
    query: String
): List<ModelSummaryProfile> {
    val needle = query.trim().lowercase()
    if (needle.isEmpty()) return profiles
    return profiles.filter { profile ->
        profile.name.lowercase().contains(needle) ||
            profile.model.lowercase().contains(needle) ||
            profile.providerName.lowercase().contains(needle) ||
            profile.providerId.lowercase().contains(needle) ||
            (profile.accountLabel?.lowercase()?.contains(needle) == true) ||
            formatAuthBadgeLabel(profile.authType, profile.accountLabel).lowercase().contains(needle)
    }
}

fun groupQuickModelProfilesByProvider(
    profiles: List<ModelSummaryProfile>
): List<Pair<String, List<ModelSummaryProfile>>> {
    if (profiles.isEmpty()) return emptyList()
    val grouped = linkedMapOf<String, MutableList<ModelSummaryProfile>>()
    for (profile in profiles) {
        val label = profile.providerName.ifBlank { profile.providerId }.ifBlank { "Models" }
        grouped.getOrPut(label) { mutableListOf() }.add(profile)
    }
    return grouped.entries.map { it.key to it.value.toList() }
}

fun resolveEffortForProfileSwitch(
    currentEffort: String,
    nextProfile: ModelSummaryProfile?
): String {
    if (nextProfile == null) return "default"
    val clean = currentEffort.ifBlank { "default" }
    if (clean == "default") return "default"
    return if (nextProfile.efforts.contains(clean)) clean else "default"
}

fun isOAuthTokenExpired(
    authType: String?,
    oauthStatus: String?,
    oauthExpiresAtMs: Long?,
    nowMs: Long = System.currentTimeMillis()
): Boolean {
    if (!authType.equals("oauth", ignoreCase = true)) return false
    if (oauthStatus.equals("expired", ignoreCase = true) || oauthStatus.equals("error", ignoreCase = true)) {
        return true
    }
    return oauthExpiresAtMs != null && oauthExpiresAtMs > 0L && oauthExpiresAtMs <= nowMs
}

fun canShowAdminOAuthRefreshAction(
    canEditDefaultRoute: Boolean,
    profile: ModelSummaryProfile,
    hasCallback: Boolean = true
): Boolean =
    canEditDefaultRoute &&
        hasCallback &&
        isOAuthTokenExpired(profile.authType, profile.oauthStatus, profile.oauthExpiresAtMs)

fun formatAuthBadgeLabel(authType: String?, accountLabel: String? = null): String {
    if (!authType.equals("oauth", ignoreCase = true)) return "API"
    val cleanLabel = accountLabel?.trim().orEmpty()
    return if (cleanLabel.isNotEmpty()) "OAuth · $cleanLabel" else "OAuth"
}

fun formatEffortLabel(effort: String, isZh: Boolean): String = when (effort.lowercase()) {
    "", "default" -> if (isZh) "自动" else "Auto"
    "none" -> if (isZh) "关" else "Off"
    "minimal" -> if (isZh) "极低" else "Min"
    "low" -> if (isZh) "低" else "Low"
    "medium" -> if (isZh) "中" else "Med"
    "high" -> if (isZh) "高" else "High"
    "xhigh" -> if (isZh) "极高" else "XHigh"
    "max" -> if (isZh) "最大" else "Max"
    "ultra" -> if (isZh) "超高" else "Ultra"
    "persistent" -> if (isZh) "持久" else "Persistent"
    else -> effort
}

fun formatModelSwitchNotice(
    response: SetBotModelRouteResponse,
    targetProfileName: String?,
    isZh: Boolean
): String {
    if (response.applied == "next_turn" || response.wasBusy) {
        return if (isZh) "已设为下轮生效" else "Applied for next turn"
    }
    val clearedToDefault = response.route == null || response.route.profileId.isBlank()
    if (clearedToDefault) {
        return if (isZh) "已切换至 Host 默认" else "Switched to Host Default"
    }
    val label = targetProfileName?.takeIf { it.isNotBlank() } ?: response.route?.profileId.orEmpty()
    return if (label.isNotBlank()) {
        if (isZh) "已切换至 $label" else "Switched to $label"
    } else {
        if (isZh) "模型已切换" else "Model updated"
    }
}

private val HostIndigoLight = Color(0xFF4F46E5)
private val HostIndigoDark = Color(0xFFA5B4FC)

@Composable
fun QuickModelTriggerChip(
    state: EffectiveBotModelState,
    isSwitching: Boolean,
    statusNotice: String?,
    onClick: () -> Unit,
    modifier: Modifier = Modifier
) {
    val colors = RokBotPalette
    val sand = RokBotSandTokens
    val isZh = LocalIsChinese.current
    val isOAuth = state.authType.equals("oauth", ignoreCase = true)

    Row(
        modifier = modifier
            .fillMaxWidth()
            .padding(horizontal = 14.dp, vertical = 2.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp)
    ) {
        Surface(
            onClick = { if (!state.isGroup && !isSwitching) onClick() },
            enabled = !state.isGroup,
            shape = RoundedCornerShape(RokBotRadius.pill),
            color = if (state.isGroup) {
                sand.quaternaryFill.copy(alpha = 0.65f)
            } else {
                sand.surfaceElevated.copy(alpha = 0.92f)
            },
            border = BorderStroke(RokBotSize.border, sand.hairlineRing),
            modifier = Modifier
                .height(28.dp)
                .semantics {
                    contentDescription = if (state.isGroup) "quick_model_switcher_group_disabled" else "quick_model_switcher_trigger"
                }
        ) {
            Row(
                modifier = Modifier.padding(horizontal = 10.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(5.dp)
            ) {
                if (isSwitching) {
                    CircularProgressIndicator(
                        modifier = Modifier.size(12.dp),
                        strokeWidth = 1.6.dp,
                        color = colors.textPrimary
                    )
                } else if (!state.isGroup && state.activeProfile != null) {
                    ModelBrandIcon(
                        brandKey = resolveProfileBrandKey(
                            model = state.activeProfile.model,
                            profileName = state.activeProfile.name,
                            providerName = state.activeProfile.providerName
                        ),
                        fallbackLabel = state.activeProfile.name.ifBlank { state.activeProfile.model },
                        size = 15.dp,
                        framed = false
                    )
                } else {
                    Icon(
                        imageVector = if (state.isGroup) Icons.Rounded.Groups else Icons.Rounded.AutoAwesome,
                        contentDescription = null,
                        tint = if (state.isGroup) colors.textMuted else if (state.isOverridden) colors.textPrimary else colors.textSecondary,
                        modifier = Modifier.size(13.dp)
                    )
                }
                Text(
                    text = state.displayLabel,
                    color = if (state.isGroup) colors.textMuted else colors.textPrimary,
                    fontSize = 11.5.sp,
                    fontWeight = FontWeight.Medium,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.widthIn(max = 160.dp)
                )
                if (!state.isGroup && state.activeProfile != null) {
                    val activeP = state.activeProfile
                    QuickAuthBadge(
                        authType = state.authType,
                        isOAuth = isOAuth,
                        accountLabel = activeP.accountLabel,
                        oauthStatus = activeP.oauthStatus,
                        oauthExpiresAtMs = activeP.oauthExpiresAtMs
                    )
                }
                if (!state.isGroup && state.activeEffort != "default") {
                    Surface(
                        shape = RoundedCornerShape(RokBotRadius.pill),
                        color = colors.bgSurface2
                    ) {
                        Text(
                            text = formatEffortLabel(state.activeEffort, isZh),
                            color = colors.textPrimary,
                            fontSize = 10.sp,
                            fontWeight = FontWeight.SemiBold,
                            modifier = Modifier.padding(horizontal = 5.dp, vertical = 1.dp)
                        )
                    }
                }
                if (!state.isGroup) {
                    Icon(
                        imageVector = Icons.Rounded.KeyboardArrowDown,
                        contentDescription = null,
                        tint = colors.textMuted,
                        modifier = Modifier.size(14.dp)
                    )
                }
            }
        }

        AnimatedVisibility(
            visible = !statusNotice.isNullOrBlank(),
            enter = fadeIn(tween(150)),
            exit = fadeOut(tween(180))
        ) {
            Surface(
                shape = RoundedCornerShape(RokBotRadius.pill),
                color = colors.bgSurface2,
                border = BorderStroke(RokBotSize.border, colors.border)
            ) {
                Text(
                    text = statusNotice.orEmpty(),
                    color = colors.textPrimary,
                    fontSize = 10.5.sp,
                    fontWeight = FontWeight.Medium,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.padding(horizontal = 8.dp, vertical = 3.dp)
                )
            }
        }
    }
}

@Composable
fun QuickAuthBadge(
    authType: String,
    isOAuth: Boolean = authType.equals("oauth", ignoreCase = true),
    accountLabel: String? = null,
    oauthStatus: String? = null,
    oauthExpiresAtMs: Long? = null,
    onClickExpired: (() -> Unit)? = null
) {
    val colors = RokBotPalette
    val context = LocalContext.current
    val isZh = LocalIsChinese.current
    val haptics = rememberRokBotHaptics()
    val expired = isOAuth && isOAuthTokenExpired(authType, oauthStatus, oauthExpiresAtMs)
    val bg = when {
        expired -> colors.warning.copy(alpha = if (colors.isDark) 0.22f else 0.14f)
        isOAuth -> colors.accent.copy(alpha = if (colors.isDark) 0.16f else 0.08f)
        else -> colors.bgSurface2
    }
    val fg = when {
        expired -> colors.warning
        isOAuth -> colors.textPrimary
        else -> colors.textMuted
    }
    Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(4.dp)
    ) {
        Surface(
            shape = RoundedCornerShape(RokBotRadius.pill),
            color = bg
        ) {
            Text(
                text = formatAuthBadgeLabel(authType, accountLabel),
                color = fg,
                fontSize = 9.5.sp,
                fontWeight = FontWeight.SemiBold,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier
                    .widthIn(max = 136.dp)
                    .padding(horizontal = 5.dp, vertical = 1.dp)
            )
        }
        if (expired) {
            Surface(
                onClick = {
                    haptics.tick()
                    if (onClickExpired != null) {
                        onClickExpired()
                    } else {
                        Toast.makeText(
                            context,
                            if (isZh) "OAuth 授权已过期，请在 Host 管理后台 (/admin/#models) 重新授权" else "OAuth expired — re-auth in Host Admin (/admin/#models)",
                            Toast.LENGTH_SHORT
                        ).show()
                    }
                },
                shape = RoundedCornerShape(RokBotRadius.pill),
                color = colors.danger.copy(alpha = if (colors.isDark) 0.24f else 0.12f),
                border = BorderStroke(RokBotSize.border, colors.danger.copy(alpha = 0.40f))
            ) {
                Text(
                    text = tr("已过期", "Expired"),
                    color = colors.danger,
                    fontSize = 9.5.sp,
                    fontWeight = FontWeight.Bold,
                    maxLines = 1,
                    modifier = Modifier.padding(horizontal = 5.dp, vertical = 1.dp)
                )
            }
        }
    }
}

@Composable
fun HostModelPickerSheet(
    title: String,
    profiles: List<ModelSummaryProfile>,
    providers: List<ModelProviderInfo> = emptyList(),
    catalogByProvider: Map<String, List<CatalogModelEntry>> = emptyMap(),
    selectedProfileId: String?,
    defaultProfileId: String?,
    allowInherit: Boolean = true,
    inheritTitle: String? = null,
    inheritSubtitle: String? = null,
    showEffort: Boolean = false,
    activeEffort: String = "default",
    supportedEfforts: List<String> = emptyList(),
    isBusy: Boolean = false,
    isLoading: Boolean = false,
    errorMessage: String? = null,
    subtitleTag: String? = null,
    canEditDefaultRoute: Boolean = false,
    onSelectProfile: (profileId: String?, effort: String) -> Unit,
    onSelectEffort: ((effort: String) -> Unit)? = null,
    onEnableCustomModel: (suspend (providerId: String, modelId: String, displayName: String, contextWindowTokens: Int) -> Unit)? = null,
    onRefresh: (() -> Unit)? = null,
    onRefreshOAuth: (suspend (ModelSummaryProfile) -> Result<Unit>)? = null,
    onDismiss: () -> Unit
) {
    val colors = RokBotPalette
    val isZh = LocalIsChinese.current
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val haptics = rememberRokBotHaptics()
    val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)

    var searchQuery by remember { mutableStateOf("") }
    var activeScope by remember { mutableStateOf("all") }
    var favorites by remember { mutableStateOf(ModelFavoritesStore.load(context)) }
    var enablingKey by remember { mutableStateOf<String?>(null) }
    var refreshingOAuthProfileId by remember { mutableStateOf<String?>(null) }
    var oauthRefreshNotice by remember { mutableStateOf<Pair<Boolean, String>?>(null) }

    val indigoFg = if (colors.isDark) HostIndigoDark else HostIndigoLight
    val indigoBg = if (colors.isDark) Color(0xFF818CF8).copy(alpha = 0.20f) else HostIndigoLight.copy(alpha = 0.11f)
    val rowSelBg = if (colors.isDark) Color(0xFF818CF8).copy(alpha = 0.16f) else HostIndigoLight.copy(alpha = 0.09f)

    val railProviders = remember(profiles, providers) {
        val map = linkedMapOf<String, Pair<String, String>>()
        providers.forEach { map[it.id] = it.name.ifBlank { it.id } to it.baseUrl }
        profiles.forEach { p ->
            val pid = p.providerId.ifBlank { "default" }
            if (!map.containsKey(pid)) map[pid] = p.providerName.ifBlank { pid } to ""
        }
        map.entries.map { Triple(it.key, it.value.first, it.value.second) }
    }

    val (groups, exactMatch) = remember(profiles, providers, catalogByProvider, activeScope, searchQuery, favorites, onEnableCustomModel) {
        filterAndGroupHostModels(
            profiles = profiles,
            providers = providers,
            catalogByProvider = catalogByProvider,
            scope = activeScope,
            query = searchQuery,
            favorites = favorites,
            includeCatalog = onEnableCustomModel != null
        )
    }

    val defaultProfile = remember(profiles, defaultProfileId) {
        if (defaultProfileId.isNullOrBlank()) null else profiles.firstOrNull { it.id == defaultProfileId }
    }

    val rawQuery = searchQuery.trim()
    val customTargetProvider = remember(railProviders, activeScope) {
        if (railProviders.isEmpty()) null
        else if (activeScope != "all" && activeScope != "fav") {
            railProviders.firstOrNull { it.first == activeScope }
        } else {
            railProviders.firstOrNull { !it.third.startsWith("demo://") } ?: railProviders.first()
        }
    }
    val showCustomAddRow = rawQuery.isNotEmpty() && !exactMatch && onEnableCustomModel != null && customTargetProvider != null

    fun triggerOAuthRefresh(prof: ModelSummaryProfile) {
        val cb = onRefreshOAuth ?: return
        if (!canEditDefaultRoute || refreshingOAuthProfileId != null) return
        refreshingOAuthProfileId = prof.id
        oauthRefreshNotice = null
        haptics.tick()
        scope.launch {
            val res = cb(prof)
            refreshingOAuthProfileId = null
            res.onSuccess {
                haptics.confirm()
                val msg = if (isZh) "OAuth 授权已刷新" else "OAuth credentials refreshed"
                oauthRefreshNotice = true to msg
                Toast.makeText(context, msg, Toast.LENGTH_SHORT).show()
                onRefresh?.invoke()
            }.onFailure { err ->
                haptics.reject()
                val msg = err.message?.takeIf { it.isNotBlank() }
                    ?: if (isZh) "OAuth 刷新失败" else "OAuth refresh failed"
                oauthRefreshNotice = false to msg
                Toast.makeText(context, msg, Toast.LENGTH_LONG).show()
            }
        }
    }

    @Composable
    fun ScopeIconButton(
        selected: Boolean,
        label: String? = null,
        onClick: () -> Unit,
        content: @Composable () -> Unit
    ) {
        Surface(
            onClick = { haptics.tick(); onClick() },
            shape = RoundedCornerShape(9.dp),
            color = if (selected) indigoBg else Color.Transparent,
            modifier = if (label != null) Modifier.height(34.dp) else Modifier.size(36.dp)
        ) {
            Row(
                modifier = if (label != null) Modifier.padding(horizontal = 10.dp) else Modifier,
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(5.dp, Alignment.CenterHorizontally)
            ) {
                content()
                if (label != null) {
                    Text(
                        text = label,
                        color = if (selected) indigoFg else colors.textSecondary,
                        fontSize = 12.sp,
                        fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Medium,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.widthIn(max = 92.dp)
                    )
                }
            }
        }
    }

    @Composable
    fun ModelListPane(modifier: Modifier = Modifier) {
        LazyColumn(
            modifier = modifier,
            contentPadding = PaddingValues(horizontal = 8.dp, vertical = 6.dp),
            verticalArrangement = Arrangement.spacedBy(2.dp)
        ) {
            oauthRefreshNotice?.let { (ok, msg) ->
                item(key = "oauth_notice") {
                    val c = if (ok) colors.success else colors.danger
                    Surface(
                        shape = RoundedCornerShape(10.dp),
                        color = c.copy(alpha = 0.12f),
                        modifier = Modifier.fillMaxWidth().padding(bottom = 4.dp)
                    ) {
                        Text(msg, color = c, fontSize = 11.5.sp, modifier = Modifier.padding(horizontal = 10.dp, vertical = 7.dp))
                    }
                }
            }

            if (!errorMessage.isNullOrBlank()) {
                item(key = "err_banner") {
                    Surface(
                        shape = RoundedCornerShape(10.dp),
                        color = colors.danger.copy(alpha = 0.12f),
                        modifier = Modifier.fillMaxWidth().padding(bottom = 4.dp)
                    ) {
                        Text(errorMessage, color = colors.danger, fontSize = 12.sp, modifier = Modifier.padding(horizontal = 10.dp, vertical = 7.dp))
                    }
                }
            }

            if (allowInherit && rawQuery.isEmpty() && activeScope == "all") {
                item(key = "inherit_default_row") {
                    val isInheritSelected = selectedProfileId.isNullOrBlank()
                    val sub = inheritSubtitle ?: defaultProfile?.let {
                        "${stripProviderNamePrefix(it.name, it.model, it.providerName)} · ${it.model}"
                    } ?: tr("自动继承当前主模型", "Inherit primary model")
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .heightIn(min = 48.dp)
                            .clip(RoundedCornerShape(10.dp))
                            .background(if (isInheritSelected) rowSelBg else Color.Transparent)
                            .clickable(enabled = !isBusy) {
                                haptics.tick()
                                onSelectProfile(null, "default")
                            }
                            .padding(horizontal = 10.dp, vertical = 8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp)
                    ) {
                        Text(
                            text = inheritTitle ?: tr("沿用默认路由", "Follow default route"),
                            color = colors.textSecondary,
                            fontSize = 13.5.sp,
                            fontWeight = FontWeight.Medium,
                            maxLines = 1
                        )
                        Text(
                            text = sub,
                            color = colors.textMuted,
                            fontSize = 11.5.sp,
                            fontFamily = FontFamily.Monospace,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.weight(1f)
                        )
                        if (isInheritSelected) {
                            Icon(Icons.Rounded.Check, contentDescription = null, tint = indigoFg, modifier = Modifier.size(16.dp))
                        }
                    }
                }
            }

            if (isLoading && profiles.isEmpty()) {
                item(key = "loading") {
                    Row(
                        modifier = Modifier.fillMaxWidth().padding(vertical = 26.dp),
                        horizontalArrangement = Arrangement.Center,
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        CircularProgressIndicator(modifier = Modifier.size(18.dp), strokeWidth = 2.dp)
                        Spacer(Modifier.width(8.dp))
                        Text(tr("正在加载可用模型…", "Loading available models…"), color = colors.textMuted, fontSize = 13.sp)
                    }
                }
            } else if (groups.isEmpty() && !showCustomAddRow) {
                item(key = "empty") {
                    Text(
                        text = when {
                            activeScope == "fav" -> tr("暂无收藏模型，点击右侧星标收藏", "No favorite models yet")
                            profiles.isEmpty() -> tr("Host 尚未配置可用模型", "No model profiles configured yet")
                            else -> tr("无匹配模型", "No matching models")
                        },
                        color = colors.textMuted,
                        fontSize = 13.sp,
                        modifier = Modifier.fillMaxWidth().padding(vertical = 24.dp, horizontal = 12.dp)
                    )
                }
            } else {
                groups.forEach { group ->
                    item(key = "hdr_${group.providerId}") {
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(start = 10.dp, end = 10.dp, top = 8.dp, bottom = 3.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(6.dp)
                        ) {
                            ModelBrandIcon(
                                brandKey = resolveModelBrandKey(group.providerName, group.providerBaseUrl),
                                fallbackLabel = group.providerName,
                                size = 22.dp,
                                framed = true,
                                isProviderFallback = true
                            )
                            Text(
                                text = group.providerName,
                                color = colors.textMuted,
                                fontSize = 11.5.sp,
                                fontWeight = FontWeight.SemiBold,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis
                            )
                        }
                    }

                    items(group.profiles, key = { "prof_${group.providerId}_${it.id}" }) { prof ->
                        val isSelected = selectedProfileId == prof.id
                        val isDefault = !defaultProfileId.isNullOrBlank() && prof.id == defaultProfileId
                        val disp = stripProviderNamePrefix(prof.name, prof.model, group.providerName)
                        val isOAuthIssue = isOAuthTokenExpired(prof.authType, prof.oauthStatus, prof.oauthExpiresAtMs)
                        val badgeTxt = when {
                            isDefault -> tr("默认", "Default")
                            prof.authType.equals("oauth", ignoreCase = true) -> formatAuthBadgeLabel(prof.authType, prof.accountLabel)
                            else -> formatShortContextWindow(prof.contextWindowTokens)
                        }
                        val fk = favoriteModelKey(group.providerId, prof.model)
                        val isFav = fk in favorites
                        val nextEffort = resolveEffortForProfileSwitch(activeEffort, prof)

                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .heightIn(min = 50.dp)
                                .clip(RoundedCornerShape(10.dp))
                                .background(if (isSelected) rowSelBg else Color.Transparent)
                                .clickable(enabled = !isBusy) {
                                    haptics.tick()
                                    onSelectProfile(prof.id, nextEffort)
                                }
                                .padding(start = 10.dp, end = 4.dp, top = 7.dp, bottom = 7.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp)
                        ) {
                            ModelBrandIcon(
                                brandKey = resolveProfileBrandKey(
                                    model = prof.model,
                                    profileName = prof.name,
                                    providerName = group.providerName,
                                    providerBaseUrl = group.providerBaseUrl
                                ),
                                fallbackLabel = disp,
                                size = 28.dp,
                                framed = true
                            )
                            Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(1.dp)) {
                                Row(
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(6.dp)
                                ) {
                                    Text(
                                        text = disp,
                                        color = colors.textPrimary,
                                        fontSize = 13.5.sp,
                                        fontWeight = if (isSelected) FontWeight.SemiBold else FontWeight.Medium,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                        modifier = Modifier.weight(1f, fill = false)
                                    )
                                    if (!badgeTxt.isNullOrBlank()) {
                                        Surface(
                                            shape = RoundedCornerShape(6.dp),
                                            color = if (isOAuthIssue) colors.danger.copy(alpha = 0.14f) else indigoBg
                                        ) {
                                            Text(
                                                text = badgeTxt,
                                                color = if (isOAuthIssue) colors.danger else indigoFg,
                                                fontSize = 10.sp,
                                                fontWeight = FontWeight.Medium,
                                                maxLines = 1,
                                                overflow = TextOverflow.Ellipsis,
                                                modifier = Modifier
                                                    .widthIn(max = 96.dp)
                                                    .padding(horizontal = 5.dp, vertical = 1.dp)
                                            )
                                        }
                                    }
                                    if (isOAuthIssue) {
                                        Surface(
                                            shape = RoundedCornerShape(6.dp),
                                            color = colors.warning.copy(alpha = 0.18f)
                                        ) {
                                            Text(
                                                text = tr("已过期", "Expired"),
                                                color = colors.warning,
                                                fontSize = 9.5.sp,
                                                fontWeight = FontWeight.SemiBold,
                                                modifier = Modifier.padding(horizontal = 5.dp, vertical = 1.dp)
                                            )
                                        }
                                    }
                                }
                                Text(
                                    text = prof.model,
                                    color = colors.textMuted,
                                    fontSize = 11.sp,
                                    fontFamily = FontFamily.Monospace,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis
                                )
                            }
                            if (canShowAdminOAuthRefreshAction(canEditDefaultRoute, prof, onRefreshOAuth != null)) {
                                val isRef = refreshingOAuthProfileId == prof.id
                                Surface(
                                    onClick = { triggerOAuthRefresh(prof) },
                                    enabled = refreshingOAuthProfileId == null,
                                    shape = RoundedCornerShape(RokBotRadius.pill),
                                    color = colors.warning.copy(alpha = 0.16f)
                                ) {
                                    Text(
                                        text = if (isRef) "…" else tr("刷新", "Refresh"),
                                        color = colors.warning,
                                        fontSize = 10.5.sp,
                                        fontWeight = FontWeight.SemiBold,
                                        modifier = Modifier.padding(horizontal = 7.dp, vertical = 3.dp)
                                    )
                                }
                            }
                            IconButton(
                                onClick = {
                                    haptics.tick()
                                    favorites = ModelFavoritesStore.toggle(context, fk)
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

                    items(group.catalogModels, key = { "cat_${group.providerId}_${it.id}" }) { m ->
                        val disp = m.displayName.ifBlank { m.id }
                        val fk = favoriteModelKey(group.providerId, m.id)
                        val isFav = fk in favorites
                        val isEnabling = enablingKey == fk
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .heightIn(min = 50.dp)
                                .clip(RoundedCornerShape(10.dp))
                                .clickable(enabled = !isBusy && enablingKey == null && onEnableCustomModel != null) {
                                    val cb = onEnableCustomModel ?: return@clickable
                                    haptics.tick()
                                    enablingKey = fk
                                    scope.launch {
                                        cb(group.providerId, m.id, disp, m.contextWindowTokens)
                                        enablingKey = null
                                    }
                                }
                                .padding(start = 10.dp, end = 4.dp, top = 7.dp, bottom = 7.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp)
                        ) {
                            ModelBrandIcon(
                                brandKey = resolveProfileBrandKey(
                                    model = m.id,
                                    profileName = disp,
                                    providerName = group.providerName,
                                    providerBaseUrl = group.providerBaseUrl
                                ),
                                fallbackLabel = disp,
                                size = 28.dp,
                                framed = true
                            )
                            Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(1.dp)) {
                                Row(
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(6.dp)
                                ) {
                                    Text(
                                        text = disp,
                                        color = colors.textPrimary,
                                        fontSize = 13.5.sp,
                                        fontWeight = FontWeight.Medium,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                        modifier = Modifier.weight(1f, fill = false)
                                    )
                                    Surface(shape = RoundedCornerShape(6.dp), color = indigoBg) {
                                        Text(
                                            text = if (isEnabling) "…" else tr("+ 启用", "+ Add"),
                                            color = indigoFg,
                                            fontSize = 10.sp,
                                            fontWeight = FontWeight.Medium,
                                            modifier = Modifier.padding(horizontal = 5.dp, vertical = 1.dp)
                                        )
                                    }
                                }
                                Text(
                                    text = m.id,
                                    color = colors.textMuted,
                                    fontSize = 11.sp,
                                    fontFamily = FontFamily.Monospace,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis
                                )
                            }
                            IconButton(
                                onClick = {
                                    haptics.tick()
                                    favorites = ModelFavoritesStore.toggle(context, fk)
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

            if (showCustomAddRow && customTargetProvider != null && onEnableCustomModel != null) {
                item(key = "custom_model_hdr") {
                    Text(
                        text = tr("自定义模型 ID", "Custom model ID"),
                        color = colors.textMuted,
                        fontSize = 11.5.sp,
                        fontWeight = FontWeight.SemiBold,
                        modifier = Modifier.padding(start = 10.dp, top = 10.dp, bottom = 3.dp)
                    )
                }
                item(key = "custom_model_row") {
                    val fk = favoriteModelKey(customTargetProvider.first, rawQuery)
                    val isEnabling = enablingKey == fk
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .heightIn(min = 48.dp)
                            .clip(RoundedCornerShape(10.dp))
                            .clickable(enabled = !isBusy && enablingKey == null) {
                                haptics.tick()
                                enablingKey = fk
                                scope.launch {
                                    onEnableCustomModel(customTargetProvider.first, rawQuery, rawQuery, 128000)
                                    enablingKey = null
                                }
                            }
                            .padding(horizontal = 10.dp, vertical = 8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp)
                    ) {
                        Surface(shape = RoundedCornerShape(6.dp), color = indigoBg) {
                            Text(
                                text = if (isEnabling) "…" else tr("+ 添加", "+ Use"),
                                color = indigoFg,
                                fontSize = 10.sp,
                                fontWeight = FontWeight.Medium,
                                modifier = Modifier.padding(horizontal = 6.dp, vertical = 2.dp)
                            )
                        }
                        Column(modifier = Modifier.weight(1f)) {
                            Text(
                                text = tr("使用自定义模型 ID: \"$rawQuery\"", "Use custom model ID: \"$rawQuery\""),
                                color = colors.textPrimary,
                                fontSize = 13.sp,
                                fontWeight = FontWeight.Medium,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis
                            )
                            Text(
                                text = customTargetProvider.second,
                                color = colors.textMuted,
                                fontSize = 11.sp,
                                maxLines = 1
                            )
                        }
                    }
                }
            }
        }
    }

    ModalBottomSheet(
        onDismissRequest = onDismiss,
        sheetState = sheetState,
        containerColor = colors.bgCard,
        shape = SquircleSheetShape()
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .navigationBarsPadding()
                .heightIn(min = 320.dp, max = 600.dp)
        ) {
            // Sheet Title Header
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(start = 16.dp, end = 8.dp, bottom = 6.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp)
            ) {
                Text(
                    text = title,
                    color = colors.textPrimary,
                    fontSize = 16.sp,
                    fontWeight = FontWeight.Bold,
                    maxLines = 1
                )
                if (!subtitleTag.isNullOrBlank()) {
                    Text(
                        text = "· $subtitleTag",
                        color = colors.textMuted,
                        fontSize = 12.5.sp,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f)
                    )
                } else {
                    Spacer(Modifier.weight(1f))
                }
                if (onRefresh != null) {
                    val refreshSpin = rememberInfiniteTransition(label = "mp_refresh")
                    val angle by refreshSpin.animateFloat(
                        initialValue = 0f,
                        targetValue = 360f,
                        animationSpec = infiniteRepeatable(tween(850, easing = LinearEasing), RepeatMode.Restart),
                        label = "mp_refresh_angle"
                    )
                    IconButton(onClick = { haptics.tick(); onRefresh() }, enabled = !isBusy, modifier = Modifier.size(34.dp)) {
                        Icon(
                            imageVector = Icons.Rounded.Refresh,
                            contentDescription = tr("刷新模型列表", "Refresh models"),
                            tint = colors.textSecondary,
                            modifier = Modifier.size(18.dp).graphicsLayer { rotationZ = if (isBusy || isLoading) angle else 0f }
                        )
                    }
                }
                IconButton(onClick = onDismiss, modifier = Modifier.size(34.dp)) {
                    Icon(Icons.Rounded.Close, contentDescription = tr("关闭", "Close"), tint = colors.textMuted, modifier = Modifier.size(18.dp))
                }
            }

            // Sticky Search Bar (exact Host placeholder)
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .height(42.dp)
                    .padding(horizontal = 14.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp)
            ) {
                Icon(Icons.Rounded.Search, contentDescription = null, tint = colors.textMuted, modifier = Modifier.size(17.dp))
                Box(modifier = Modifier.weight(1f)) {
                    if (searchQuery.isEmpty()) {
                        Text(
                            text = if (onEnableCustomModel != null) {
                                tr("筛选，或输入任意模型 ID...", "Filter, or enter any model ID...")
                            } else {
                                tr("筛选模型或服务商...", "Filter models or providers...")
                            },
                            color = colors.textMuted,
                            fontSize = 13.5.sp
                        )
                    }
                    BasicTextField(
                        value = searchQuery,
                        onValueChange = { searchQuery = it },
                        singleLine = true,
                        textStyle = TextStyle(color = colors.textPrimary, fontSize = 13.5.sp),
                        cursorBrush = SolidColor(colors.textPrimary),
                        modifier = Modifier.fillMaxWidth()
                    )
                }
                if (searchQuery.isNotEmpty()) {
                    Icon(
                        imageVector = Icons.Rounded.Close,
                        contentDescription = tr("清空", "Clear"),
                        tint = colors.textMuted,
                        modifier = Modifier.size(16.dp).clip(CircleShape).clickable { searchQuery = "" }
                    )
                }
            }
            HorizontalDivider(color = colors.border.copy(alpha = 0.65f))

            // Responsive Body: horizontal provider bar on phone, left 52dp vertical rail on tablet
            BoxWithConstraints(modifier = Modifier.fillMaxWidth().weight(1f, fill = false)) {
                val useVerticalRail = maxWidth >= 560.dp
                if (useVerticalRail) {
                    Row(modifier = Modifier.fillMaxWidth().heightIn(max = 460.dp)) {
                        Column(
                            modifier = Modifier
                                .width(52.dp)
                                .fillMaxHeight()
                                .verticalScroll(rememberScrollState())
                                .padding(vertical = 8.dp),
                            horizontalAlignment = Alignment.CenterHorizontally,
                            verticalArrangement = Arrangement.spacedBy(4.dp)
                        ) {
                            ScopeIconButton(selected = activeScope == "all", onClick = { activeScope = "all" }) {
                                Icon(Icons.Rounded.GridView, contentDescription = tr("全部", "All"), tint = if (activeScope == "all") indigoFg else colors.textSecondary, modifier = Modifier.size(18.dp))
                            }
                            ScopeIconButton(selected = activeScope == "fav", onClick = { activeScope = "fav" }) {
                                Icon(
                                    if (activeScope == "fav") Icons.Rounded.Star else Icons.Rounded.StarOutline,
                                    contentDescription = tr("收藏", "Favorites"),
                                    tint = if (activeScope == "fav") indigoFg else colors.textSecondary,
                                    modifier = Modifier.size(18.dp)
                                )
                            }
                            if (railProviders.isNotEmpty()) {
                                HorizontalDivider(modifier = Modifier.width(24.dp).padding(vertical = 2.dp), color = colors.border)
                            }
                            railProviders.forEach { (pid, pName, pBaseUrl) ->
                                ScopeIconButton(selected = activeScope == pid, onClick = { activeScope = pid }) {
                                    ModelBrandIcon(
                                        brandKey = resolveModelBrandKey(pName, pBaseUrl),
                                        fallbackLabel = pName,
                                        size = 18.dp,
                                        framed = false,
                                        isProviderFallback = true
                                    )
                                }
                            }
                        }
                        VerticalDivider(color = colors.border.copy(alpha = 0.65f))
                        ModelListPane(modifier = Modifier.weight(1f).fillMaxHeight())
                    }
                } else {
                    Column(modifier = Modifier.fillMaxWidth()) {
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .holdBackSwipeWhileDragging()
                                .horizontalScroll(rememberScrollState())
                                .padding(horizontal = 10.dp, vertical = 7.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(4.dp)
                        ) {
                            ScopeIconButton(selected = activeScope == "all", label = tr("全部", "All"), onClick = { activeScope = "all" }) {
                                Icon(Icons.Rounded.GridView, contentDescription = null, tint = if (activeScope == "all") indigoFg else colors.textSecondary, modifier = Modifier.size(16.dp))
                            }
                            ScopeIconButton(selected = activeScope == "fav", label = tr("收藏", "Favorites"), onClick = { activeScope = "fav" }) {
                                Icon(
                                    if (activeScope == "fav") Icons.Rounded.Star else Icons.Rounded.StarOutline,
                                    contentDescription = null,
                                    tint = if (activeScope == "fav") indigoFg else colors.textSecondary,
                                    modifier = Modifier.size(16.dp)
                                )
                            }
                            if (railProviders.isNotEmpty()) {
                                Box(modifier = Modifier.width(1.dp).height(18.dp).background(colors.border))
                            }
                            railProviders.forEach { (pid, pName, pBaseUrl) ->
                                ScopeIconButton(
                                    selected = activeScope == pid,
                                    label = pName,
                                    onClick = { activeScope = pid }
                                ) {
                                    ModelBrandIcon(
                                        brandKey = resolveModelBrandKey(pName, pBaseUrl),
                                        fallbackLabel = pName,
                                        size = 15.dp,
                                        framed = false,
                                        isProviderFallback = true
                                    )
                                }
                            }
                        }
                        HorizontalDivider(color = colors.border.copy(alpha = 0.65f))
                        ModelListPane(modifier = Modifier.fillMaxWidth().heightIn(max = 380.dp))
                    }
                }
            }

            // Optional Reasoning Effort Footer
            if (showEffort && supportedEfforts.isNotEmpty() && onSelectEffort != null) {
                HorizontalDivider(color = colors.border.copy(alpha = 0.65f))
                val allOptions = remember(supportedEfforts) { (listOf("default") + supportedEfforts).distinct() }
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 14.dp, vertical = 9.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp)
                ) {
                    Text(tr("推理强度", "Effort"), color = colors.textMuted, fontSize = 12.sp, fontWeight = FontWeight.Medium)
                    Row(
                        modifier = Modifier
                            .weight(1f)
                            .holdBackSwipeWhileDragging()
                            .horizontalScroll(rememberScrollState()),
                        horizontalArrangement = Arrangement.spacedBy(5.dp)
                    ) {
                        allOptions.forEach { eff ->
                            val selected = activeEffort == eff
                            Surface(
                                onClick = { if (!selected && !isBusy) { haptics.tick(); onSelectEffort(eff) } },
                                enabled = !isBusy,
                                shape = RoundedCornerShape(RokBotRadius.pill),
                                color = if (selected) colors.accent else colors.bgSurface2
                            ) {
                                Text(
                                    text = formatEffortLabel(eff, isZh),
                                    color = if (selected) colors.accentText else colors.textPrimary,
                                    fontSize = 11.5.sp,
                                    fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Medium,
                                    modifier = Modifier.padding(horizontal = 10.dp, vertical = 5.dp)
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
fun QuickModelSwitcherSheet(
    agentName: String,
    summary: ModelSummaryResponse?,
    state: EffectiveBotModelState,
    isBusy: Boolean,
    errorMessage: String?,
    onSelectProfile: (profileId: String?, effort: String) -> Unit,
    onSelectEffort: (effort: String) -> Unit,
    onRefresh: () -> Unit,
    onDismiss: () -> Unit,
    canEditDefaultRoute: Boolean = false,
    providers: List<ModelProviderInfo> = emptyList(),
    catalogByProvider: Map<String, List<CatalogModelEntry>> = emptyMap(),
    onEnableCustomModel: (suspend (providerId: String, modelId: String, displayName: String, contextWindowTokens: Int) -> Unit)? = null,
    onRefreshOAuth: (suspend (ModelSummaryProfile) -> Result<Unit>)? = null
) {
    HostModelPickerSheet(
        title = tr("选择模型", "Select Model"),
        subtitleTag = agentName.takeIf { it.isNotBlank() },
        profiles = summary?.profiles.orEmpty(),
        providers = providers,
        catalogByProvider = catalogByProvider,
        selectedProfileId = if (state.isOverridden) state.activeRoute?.profileId else null,
        defaultProfileId = summary?.defaultRoute?.profileId,
        allowInherit = true,
        inheritTitle = tr("沿用默认路由", "Follow default route"),
        inheritSubtitle = state.defaultProfile?.let { p ->
            "${stripProviderNamePrefix(p.name, p.model, p.providerName)} · ${p.model}"
        },
        showEffort = state.supportedEfforts.isNotEmpty(),
        activeEffort = state.activeEffort,
        supportedEfforts = state.supportedEfforts,
        isBusy = isBusy,
        isLoading = summary == null,
        errorMessage = errorMessage,
        canEditDefaultRoute = canEditDefaultRoute,
        onSelectProfile = onSelectProfile,
        onSelectEffort = onSelectEffort,
        onEnableCustomModel = onEnableCustomModel,
        onRefresh = onRefresh,
        onRefreshOAuth = onRefreshOAuth,
        onDismiss = onDismiss
    )
}
