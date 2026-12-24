package dev.rokbot.app

import dev.rokbot.nativeapp.ModelsActivity
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class ModelsActivitySummaryTest {

    @Test
    fun `parseSummaryState grants read-only default and keeps profiles and botRoutes for member`() {
        val summary = JSONObject(
            """
            {
              "ok": true,
              "revision": "12",
              "canEditDefaultRoute": false,
              "defaultRoute": {"profileId": "p-claude", "effort": "medium"},
              "botRoutes": {
                "bot-1": {"profileId": "p-codex", "effort": "high"}
              },
              "profiles": [
                {
                  "id": "p-codex",
                  "name": "GPT-5.4 Codex",
                  "providerId": "openai-oauth",
                  "providerName": "OpenAI Codex (OAuth)",
                  "model": "gpt-5.4",
                  "authType": "oauth",
                  "efforts": ["low", "medium", "high", "xhigh"]
                },
                {
                  "id": "p-claude",
                  "name": "Claude Sonnet 4.6",
                  "providerId": "anthropic",
                  "providerName": "Anthropic",
                  "model": "claude-sonnet-4-6",
                  "authType": "api-key",
                  "efforts": ["low", "high"]
                }
              ]
            }
            """.trimIndent()
        )

        val memberState = ModelsActivity.parseSummaryState(summary, "member")
        assertFalse(memberState.canEditDefaultRoute)
        assertEquals(2, memberState.profiles.length())
        assertNotNull(memberState.defaultRoute)
        assertEquals("p-claude", memberState.defaultRoute?.optString("profileId"))
        assertEquals("p-codex", memberState.botRoutes.optJSONObject("bot-1")?.optString("profileId"))

        val adminSummary = JSONObject(summary.toString()).put("canEditDefaultRoute", true)
        val adminState = ModelsActivity.parseSummaryState(adminSummary, "admin")
        assertTrue(adminState.canEditDefaultRoute)
        assertEquals(2, adminState.profiles.length())
    }

    @Test
    fun `shouldUseLegacyFallback only triggers on 404 or 501`() {
        assertTrue(ModelsActivity.shouldUseLegacyFallback(404))
        assertTrue(ModelsActivity.shouldUseLegacyFallback(501))
        assertFalse(ModelsActivity.shouldUseLegacyFallback(403))
        assertFalse(ModelsActivity.shouldUseLegacyFallback(400))
        assertFalse(ModelsActivity.shouldUseLegacyFallback(500))
    }

    @Test
    fun `formatBotSwitchNotice reports immediate vs next_turn and host default reset`() {
        val immediate = JSONObject(
            """{"ok":true,"applied":"immediate","wasBusy":false,"route":{"profileId":"p-codex","effort":"high"}}"""
        )
        assertEquals("Switched to GPT-5.4 Codex", ModelsActivity.formatBotSwitchNotice(immediate, "GPT-5.4 Codex", false))
        assertEquals("已切换至 GPT-5.4 Codex", ModelsActivity.formatBotSwitchNotice(immediate, "GPT-5.4 Codex", true))

        val nextTurn = JSONObject(
            """{"ok":true,"applied":"next_turn","wasBusy":true,"route":{"profileId":"p-codex","effort":"high"}}"""
        )
        assertEquals("Applied for next turn", ModelsActivity.formatBotSwitchNotice(nextTurn, "GPT-5.4 Codex", false))
        assertEquals("已设为下轮生效", ModelsActivity.formatBotSwitchNotice(nextTurn, "GPT-5.4 Codex", true))

        val cleared = JSONObject("""{"ok":true,"applied":"immediate","wasBusy":false,"route":null}""")
        assertEquals("Switched to Host Default", ModelsActivity.formatBotSwitchNotice(cleared, null, false))
    }

    @Test
    fun `resolveProfileProviderName uses summary providerName or falls back to providers array`() {
        val summaryProfile = JSONObject(
            """{"id":"p1","providerId":"prov-1","providerName":"OpenAI Codex (OAuth)"}"""
        )
        assertEquals("OpenAI Codex (OAuth)", ModelsActivity.resolveProfileProviderName(summaryProfile, JSONArray()))

        val legacyProfile = JSONObject("""{"id":"p2","providerId":"prov-2"}""")
        val providers = JSONArray().put(JSONObject("""{"id":"prov-2","name":"Anthropic Direct"}"""))
        assertEquals("Anthropic Direct", ModelsActivity.resolveProfileProviderName(legacyProfile, providers))
    }
}
