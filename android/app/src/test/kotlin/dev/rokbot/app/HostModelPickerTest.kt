package dev.rokbot.app

import dev.rokbot.app.data.model.CatalogModelEntry
import dev.rokbot.app.data.model.ModelProviderInfo
import dev.rokbot.app.data.model.ModelSummaryProfile
import dev.rokbot.app.ui.chat.favoriteModelKey
import dev.rokbot.app.ui.chat.filterAndGroupHostModels
import dev.rokbot.app.ui.chat.formatShortContextWindow
import dev.rokbot.app.ui.chat.isProviderGroupExpanded
import dev.rokbot.app.ui.chat.stripProviderNamePrefix
import dev.rokbot.app.ui.connectors.resolveModelBrandKey
import dev.rokbot.app.ui.connectors.resolveProfileBrandKey
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class HostModelPickerTest {
    private val providers = listOf(
        ModelProviderInfo(id = "prov-def", name = "默认服务", baseUrl = "https://relay.example.com/v1"),
        ModelProviderInfo(id = "prov-qwen", name = "Qwen Portal", baseUrl = "https://portal.qwen.ai/v1")
    )

    private val profiles = listOf(
        ModelSummaryProfile(id = "p-ds", name = "ds", providerId = "prov-def", providerName = "默认服务", model = "auto/deepseek-v4.1-flash", contextWindowTokens = 128000),
        ModelSummaryProfile(id = "p-grok", name = "grok4.7", providerId = "prov-def", providerName = "默认服务", model = "auto/grok-4.7", contextWindowTokens = 500000),
        ModelSummaryProfile(id = "p-qwen", name = "Qwen Portal · qwen3-coder", providerId = "prov-qwen", providerName = "Qwen Portal", model = "qwen3-coder-plus", contextWindowTokens = 1048576)
    )

    @Test
    fun formatsShortContextWindowProperly() {
        assertNull(formatShortContextWindow(null))
        assertNull(formatShortContextWindow(0))
        assertEquals("128K", formatShortContextWindow(128000))
        assertEquals("500K", formatShortContextWindow(500000))
        assertEquals("1M", formatShortContextWindow(1000000))
        assertEquals("1.0M", formatShortContextWindow(1048576))
    }

    @Test
    fun stripsProviderPrefixAndResolvesModelBrandUnderGenericRelay() {
        assertEquals("qwen3-coder", stripProviderNamePrefix("Qwen Portal · qwen3-coder", "qwen3-coder", "Qwen Portal"))
        assertEquals("deepseek", resolveProfileBrandKey(model = "auto/deepseek-v4.1-flash", profileName = "ds", providerName = "默认服务"))
        assertEquals("grok", resolveProfileBrandKey(model = "auto/grok-4.7", profileName = "grok4.7", providerName = "默认服务"))
        assertEquals("xai", resolveModelBrandKey(name = "xAI", baseUrl = "https://api.x.ai/v1"))
        assertEquals("claude", resolveModelBrandKey(name = "claude-sonnet-4"))
        assertEquals("anthropic", resolveModelBrandKey(name = "Anthropic Direct"))
        assertEquals("gemini", resolveModelBrandKey(name = "gemini-2.5-pro"))
        assertEquals("google", resolveModelBrandKey(name = "Google AI"))
        assertEquals("kimi", resolveModelBrandKey(name = "kimi-k2"))
        assertEquals("moonshot", resolveModelBrandKey(name = "Moonshot AI"))
        assertEquals("bailian", resolveModelBrandKey(name = "阿里云百炼", baseUrl = "https://dashscope.aliyuncs.com"))
        assertEquals("qwen", resolveModelBrandKey(name = "qwen3-coder-plus"))
        assertEquals("hunyuan", resolveProfileBrandKey(model = "tencent/hy4.1-flash", profileName = "Tencent", providerName = "默认服务"))
        assertEquals("deepseek", resolveProfileBrandKey(model = "deepseek/deepseek-r1", profileName = "R1", providerName = "OpenRouter"))
        assertEquals("openrouter", resolveProfileBrandKey(model = "custom/unknown-model", profileName = "Unknown", providerName = "OpenRouter"))
    }

    @Test
    fun providerGroupsStartCollapsedAndAutoExpandOnFilterOrSearch() {
        assertFalse(isProviderGroupExpanded("prov-def", emptySet(), "all", ""))
        assertTrue(isProviderGroupExpanded("prov-def", setOf("prov-def"), "all", ""))
        assertFalse(isProviderGroupExpanded("prov-qwen", setOf("prov-def"), "all", ""))
        assertTrue(isProviderGroupExpanded("prov-def", emptySet(), "all", "deepseek"))
        assertTrue(isProviderGroupExpanded("prov-def", emptySet(), "fav", ""))
        assertTrue(isProviderGroupExpanded("prov-qwen", emptySet(), "prov-qwen", ""))
        assertFalse(isProviderGroupExpanded("prov-def", emptySet(), "prov-qwen", ""))
    }

    @Test
    fun filtersByScopeFavoritesSearchAndDedupsCatalog() {
        val favs = setOf(favoriteModelKey("prov-def", "auto/grok-4.7"))
        val catalog = mapOf(
            "prov-def" to listOf(
                CatalogModelEntry(id = "auto/grok-4.7", displayName = "grok4.7"),
                CatalogModelEntry(id = "tencent/hy4.1-flash", displayName = "Tencent: Hy4.1 flash")
            )
        )

        val (favGroups, _) = filterAndGroupHostModels(
            profiles = profiles,
            providers = providers,
            catalogByProvider = catalog,
            scope = "fav",
            favorites = favs,
            includeCatalog = true
        )
        assertEquals(1, favGroups.size)
        assertEquals(listOf("p-grok"), favGroups.first().profiles.map { it.id })
        assertTrue(favGroups.first().catalogModels.isEmpty())

        val (allGroups, exact) = filterAndGroupHostModels(
            profiles = profiles,
            providers = providers,
            catalogByProvider = catalog,
            scope = "all",
            query = "hy4.1",
            includeCatalog = true
        )
        assertFalse(exact)
        assertEquals(1, allGroups.size)
        assertEquals(listOf("tencent/hy4.1-flash"), allGroups.first().catalogModels.map { it.id })

        val (_, exactMatch) = filterAndGroupHostModels(
            profiles = profiles,
            providers = providers,
            query = "auto/grok-4.7"
        )
        assertTrue(exactMatch)
    }
}
