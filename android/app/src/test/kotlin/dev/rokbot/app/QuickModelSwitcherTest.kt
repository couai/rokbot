package dev.rokbot.app

import dev.rokbot.app.data.model.ModelProviderInfo
import dev.rokbot.app.data.model.ModelSummaryProfile
import dev.rokbot.app.data.model.ModelSummaryResponse
import dev.rokbot.app.data.model.RouteInfo
import dev.rokbot.app.data.model.SetBotModelRouteResponse
import dev.rokbot.app.data.model.SetDefaultModelRouteResponse
import dev.rokbot.app.data.remote.HostEventDecoder
import dev.rokbot.app.ui.chat.filterQuickModelProfiles
import dev.rokbot.app.ui.chat.formatAuthBadgeLabel
import dev.rokbot.app.ui.chat.formatEffortLabel
import dev.rokbot.app.ui.chat.formatModelSwitchNotice
import dev.rokbot.app.ui.chat.groupQuickModelProfilesByProvider
import dev.rokbot.app.ui.chat.isOAuthTokenExpired
import dev.rokbot.app.ui.chat.resolveEffectiveBotModelState
import dev.rokbot.app.ui.chat.resolveEffortForProfileSwitch
import kotlinx.serialization.decodeFromString
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class QuickModelSwitcherTest {

    private val json = HostEventDecoder.json

    private val oauthProfile = ModelSummaryProfile(
        id = "prof-codex",
        name = "GPT-5.4 Codex",
        providerId = "prov-openai-oauth",
        providerName = "OpenAI Codex (OAuth)",
        model = "gpt-5.4",
        authType = "oauth",
        efforts = listOf("low", "medium", "high", "xhigh"),
        contextWindowTokens = 272000,
        summaryThresholdTokens = 200000
    )

    private val apiProfile = ModelSummaryProfile(
        id = "prof-claude",
        name = "Claude Sonnet 4.6",
        providerId = "prov-anthropic",
        providerName = "Anthropic",
        model = "claude-sonnet-4-6",
        authType = "api-key",
        efforts = listOf("low", "high"),
        contextWindowTokens = 200000
    )

    private val summary = ModelSummaryResponse(
        ok = true,
        revision = "17",
        defaultRoute = RouteInfo(profileId = "prof-claude", effort = "default"),
        botRoutes = mapOf(
            "bot-1" to RouteInfo(profileId = "prof-codex", effort = "high")
        ),
        profiles = listOf(oauthProfile, apiProfile),
        canEditDefaultRoute = false
    )

    @Test
    fun `decodes model summary and bot switch response DTOs cleanly`() {
        val rawSummary = """
            {
              "ok": true,
              "revision": "9",
              "defaultRoute": {"profileId": "p1", "effort": "medium"},
              "botRoutes": {"main": {"profileId": "p2", "effort": "xhigh"}},
              "profiles": [
                {
                  "id": "p2",
                  "name": "GPT-5.4",
                  "providerId": "openai-oauth",
                  "providerName": "Codex",
                  "model": "gpt-5.4",
                  "authType": "oauth",
                  "accountLabel": "alice@codex.dev",
                  "oauthStatus": "expired",
                  "oauthExpiresAtMs": 1700000000000,
                  "efforts": ["low", "medium", "high", "xhigh"],
                  "contextWindowTokens": 272000,
                  "summaryThresholdTokens": 200000
                }
              ],
              "canEditDefaultRoute": true
            }
        """.trimIndent()
        val parsed = json.decodeFromString<ModelSummaryResponse>(rawSummary)
        assertTrue(parsed.canEditDefaultRoute)
        assertEquals("9", parsed.revision)
        assertEquals("medium", parsed.defaultRoute?.effort)
        assertEquals("oauth", parsed.profiles.first().authType)
        assertEquals("alice@codex.dev", parsed.profiles.first().accountLabel)
        assertEquals("expired", parsed.profiles.first().oauthStatus)
        assertEquals(1700000000000L, parsed.profiles.first().oauthExpiresAtMs)
        assertEquals(listOf("low", "medium", "high", "xhigh"), parsed.profiles.first().efforts)

        val switchResp = json.decodeFromString<SetBotModelRouteResponse>(
            """{"ok":true,"agentId":"main","applied":"next_turn","wasBusy":true,"route":{"profileId":"p2","effort":"high"},"revision":"10"}"""
        )
        assertTrue(switchResp.wasBusy)
        assertEquals("next_turn", switchResp.applied)
        assertEquals("high", switchResp.route?.effort)

        val defResp = json.decodeFromString<SetDefaultModelRouteResponse>(
            """{"ok":true,"defaultRoute":{"profileId":"p1","effort":"default"},"revision":"11"}"""
        )
        assertEquals("p1", defResp.defaultRoute?.profileId)

        val oauthProv = json.decodeFromString<ModelProviderInfo>(
            """{"id":"oa","name":"Codex","authType":"oauth","oauthProviderId":"openai-codex","accountLabel":"user@example.com","oauthStatus":"connected","oauthExpiresAtMs":1800000000000}"""
        )
        assertEquals("oauth", oauthProv.authType)
        assertEquals("connected", oauthProv.oauthStatus)

        val legacyCfg = json.parseToJsonElement(
            """
            {
              "ok": true,
              "canConfigureModel": true,
              "reload": { "revision": "12" },
              "config": {
                "providers": [{ "id": "p-local", "name": "Local", "authType": "none" }],
                "profiles": [{ "id": "prof-fast", "name": "Fast Voice", "providerId": "p-local", "model": "qwen-fast" }],
                "defaultRoute": { "profileId": "prof-fast", "effort": "default" },
                "botRoutes": {},
                "botVoiceRoutes": { "main": { "profileId": "prof-fast", "effort": "minimal" } },
                "scenarioRoutes": { "voiceCall": { "profileId": "prof-fast", "effort": "low" } }
              }
            }
            """.trimIndent()
        ) as kotlinx.serialization.json.JsonObject
        val synthesized = dev.rokbot.app.data.remote.synthesizeModelSummaryFromLegacy(legacyCfg, json)
        assertEquals("prof-fast", synthesized.voiceCallRoute?.profileId)
        assertEquals("low", synthesized.voiceCallRoute?.effort)
        assertEquals("prof-fast", synthesized.botVoiceRoutes["main"]?.profileId)
        assertEquals("minimal", synthesized.botVoiceRoutes["main"]?.effort)
    }

    @Test
    fun `resolveEffectiveBotModelState distinguishes override, inherited default, and group chat`() {
        val overridden = resolveEffectiveBotModelState("bot-1", isGroup = false, summary = summary, isZh = false)
        assertFalse(overridden.isGroup)
        assertTrue(overridden.isOverridden)
        assertEquals("prof-codex", overridden.activeProfile?.id)
        assertEquals("high", overridden.activeEffort)
        assertEquals("oauth", overridden.authType)
        assertEquals("GPT-5.4 Codex", overridden.displayLabel)

        val inherited = resolveEffectiveBotModelState("bot-2", isGroup = false, summary = summary, isZh = false)
        assertFalse(inherited.isGroup)
        assertFalse(inherited.isOverridden)
        assertEquals("prof-claude", inherited.activeProfile?.id)
        assertEquals("default", inherited.activeEffort)
        assertEquals("api-key", inherited.authType)

        val groupEn = resolveEffectiveBotModelState("grp-1", isGroup = true, summary = summary, isZh = false)
        assertTrue(groupEn.isGroup)
        assertNull(groupEn.activeProfile)
        assertEquals("Per-speaker model", groupEn.displayLabel)

        val groupZh = resolveEffectiveBotModelState("grp-1", isGroup = true, summary = summary, isZh = true)
        assertEquals("按发言 Bot 决定模型", groupZh.displayLabel)
    }

    @Test
    fun `filter and grouping match name, model id, provider, and auth badge`() {
        assertEquals(2, filterQuickModelProfiles(summary.profiles, "").size)
        assertEquals(listOf(oauthProfile), filterQuickModelProfiles(summary.profiles, "oauth"))
        assertEquals(listOf(apiProfile), filterQuickModelProfiles(summary.profiles, "sonnet"))
        assertEquals(listOf(apiProfile), filterQuickModelProfiles(summary.profiles, "api"))

        val grouped = groupQuickModelProfilesByProvider(summary.profiles)
        assertEquals(2, grouped.size)
        assertEquals("OpenAI Codex (OAuth)", grouped[0].first)
        assertEquals("Anthropic", grouped[1].first)
    }

    @Test
    fun `effort fallback and switch notices match immediate vs next_turn semantics`() {
        assertEquals("high", resolveEffortForProfileSwitch("high", apiProfile))
        assertEquals("default", resolveEffortForProfileSwitch("xhigh", apiProfile))
        assertEquals("default", resolveEffortForProfileSwitch("high", null))

        assertEquals("OAuth", formatAuthBadgeLabel("oauth"))
        assertEquals("API", formatAuthBadgeLabel("api-key"))
        assertEquals("Auto", formatEffortLabel("default", isZh = false))
        assertEquals("自动", formatEffortLabel("default", isZh = true))

        val immediate = SetBotModelRouteResponse(
            ok = true,
            agentId = "bot-1",
            applied = "immediate",
            wasBusy = false,
            route = RouteInfo("prof-codex", "high"),
            revision = "18"
        )
        assertEquals("Switched to GPT-5.4 Codex", formatModelSwitchNotice(immediate, "GPT-5.4 Codex", isZh = false))
        assertEquals("已切换至 GPT-5.4 Codex", formatModelSwitchNotice(immediate, "GPT-5.4 Codex", isZh = true))

        val nextTurn = immediate.copy(applied = "next_turn", wasBusy = true)
        assertEquals("Applied for next turn", formatModelSwitchNotice(nextTurn, "GPT-5.4 Codex", isZh = false))
        assertEquals("已设为下轮生效", formatModelSwitchNotice(nextTurn, "GPT-5.4 Codex", isZh = true))

        val resetToDefault = immediate.copy(route = null)
        assertEquals("Switched to Host Default", formatModelSwitchNotice(resetToDefault, null, isZh = false))
    }

    @Test
    fun `oauth account label and expiration checks detect expired and error states`() {
        assertEquals("OAuth · user@example.com", formatAuthBadgeLabel("oauth", "user@example.com"))
        assertEquals("OAuth", formatAuthBadgeLabel("oauth", "  "))
        assertEquals("API", formatAuthBadgeLabel("api-key", "ignored@example.com"))

        assertTrue(isOAuthTokenExpired("oauth", "expired", null, nowMs = 1_000L))
        assertTrue(isOAuthTokenExpired("oauth", "error", null, nowMs = 1_000L))
        assertTrue(isOAuthTokenExpired("oauth", "connected", 900L, nowMs = 1_000L))
        assertFalse(isOAuthTokenExpired("oauth", "connected", 2_000L, nowMs = 1_000L))
        assertFalse(isOAuthTokenExpired("api-key", "expired", 100L, nowMs = 1_000L))
    }
}
