package dev.rokbot.app

import dev.rokbot.app.data.model.AgentSummary
import dev.rokbot.app.data.model.AttachmentRef
import dev.rokbot.app.data.model.ModelSummaryProfile
import dev.rokbot.app.data.remote.HostApiService
import dev.rokbot.app.data.repo.FormFieldSpec
import dev.rokbot.app.ui.chat.buildVoiceMemoKey
import dev.rokbot.app.ui.chat.canShowAdminOAuthRefreshAction
import dev.rokbot.app.ui.chat.resolveCodeBlockControlHighlighted
import dev.rokbot.app.ui.chat.validateStructuredForm
import dev.rokbot.app.ui.chat.validateWidgetStepAnswers
import dev.rokbot.app.ui.connectors.reconcileSelectedBotId
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class Round5TrackCUnitTest {

    @Test
    fun `C1 resolveCodeBlockControlHighlighted highlights active state rather than inverted state`() {
        assertTrue(resolveCodeBlockControlHighlighted(enabled = true))
        assertFalse(resolveCodeBlockControlHighlighted(enabled = false))
    }

    @Test
    fun `C2 reconcileSelectedBotId keeps valid selection across SSE updates and recovers when deleted`() {
        val agents = listOf(
            AgentSummary(id = "bot-1", name = "One"),
            AgentSummary(id = "bot-2", name = "Two")
        )
        // SSE reorders/updates list -> bot-2 remains valid and is NOT reset to bot-1
        val reordered = listOf(
            AgentSummary(id = "bot-2", name = "Two"),
            AgentSummary(id = "bot-1", name = "One")
        )
        assertEquals("bot-2", reconcileSelectedBotId("bot-2", initialAgentId = null, agents = agents))
        assertEquals("bot-2", reconcileSelectedBotId("bot-2", initialAgentId = null, agents = reordered))

        // Blank selection defaults to initialAgentId or first agent
        assertEquals("bot-2", reconcileSelectedBotId("", initialAgentId = "bot-2", agents = agents))
        assertEquals("bot-1", reconcileSelectedBotId("", initialAgentId = null, agents = agents))

        // Deleted bot falls back cleanly
        val withoutBot2 = listOf(AgentSummary(id = "bot-1", name = "One"))
        assertEquals("bot-1", reconcileSelectedBotId("bot-2", initialAgentId = null, agents = withoutBot2))
    }

    @Test
    fun `C2 buildVoiceMemoKey disambiguates text-only memos lacking resolvedPath`() {
        val refA = AttachmentRef(fileName = "voice.mp3")
        val refB = AttachmentRef(fileName = "voice.mp3")

        val keyA = buildVoiceMemoKey("bot-1", refA, transcript = "Hello world", estimatedFallbackMs = 1500L)
        val keyB = buildVoiceMemoKey("bot-1", refB, transcript = "Goodbye world", estimatedFallbackMs = 1500L)
        val keyC = buildVoiceMemoKey("bot-1", refA, transcript = "Hello world", estimatedFallbackMs = 3000L)

        assertNotEquals(keyA, keyB)
        assertNotEquals(keyA, keyC)

        val refWithPath = AttachmentRef(path = "/tmp/audio-42.mp3", fileName = "voice.mp3")
        assertEquals(
            "bot-1:/tmp/audio-42.mp3",
            buildVoiceMemoKey("bot-1", refWithPath, transcript = "Hello world", estimatedFallbackMs = 1500L)
        )
    }

    @Test
    fun `C3 OAuth refresh payload and admin gating behave accurately`() {
        val payload = HostApiService.buildRefreshModelOAuthPayload(profileId = "prof-1", providerId = "prov-1")
        assertEquals("prof-1", payload["profileId"]?.toString()?.trim('"'))
        assertEquals("prov-1", payload["providerId"]?.toString()?.trim('"'))

        val onlyProfile = HostApiService.buildRefreshModelOAuthPayload(profileId = "prof-2", providerId = "  ")
        assertEquals(setOf("profileId"), onlyProfile.keys)

        val expiredOAuth = ModelSummaryProfile(
            id = "oauth-exp",
            providerId = "openai-oauth",
            authType = "oauth",
            oauthStatus = "expired"
        )
        val erroredOAuth = ModelSummaryProfile(
            id = "oauth-err",
            providerId = "openai-oauth",
            authType = "oauth",
            oauthStatus = "error"
        )
        val connectedOAuth = ModelSummaryProfile(
            id = "oauth-ok",
            providerId = "openai-oauth",
            authType = "oauth",
            oauthStatus = "connected",
            oauthExpiresAtMs = Long.MAX_VALUE
        )
        val apiKeyProfile = ModelSummaryProfile(
            id = "api-1",
            providerId = "anthropic",
            authType = "api-key"
        )

        // Admin sees Refresh on expired or errored OAuth only
        assertTrue(canShowAdminOAuthRefreshAction(canEditDefaultRoute = true, profile = expiredOAuth))
        assertTrue(canShowAdminOAuthRefreshAction(canEditDefaultRoute = true, profile = erroredOAuth))
        assertFalse(canShowAdminOAuthRefreshAction(canEditDefaultRoute = true, profile = connectedOAuth))
        assertFalse(canShowAdminOAuthRefreshAction(canEditDefaultRoute = true, profile = apiKeyProfile))

        // Member never sees Refresh even when OAuth is expired
        assertFalse(canShowAdminOAuthRefreshAction(canEditDefaultRoute = false, profile = expiredOAuth))
        assertFalse(canShowAdminOAuthRefreshAction(canEditDefaultRoute = true, profile = expiredOAuth, hasCallback = false))
    }

    @Test
    fun `C4 widget and structured form validation flags empty required answers cleanly`() {
        assertTrue(validateWidgetStepAnswers(multiSelect = false, selectedValues = emptyList(), customText = "   ").isEmpty())
        assertEquals(
            listOf("Custom reply"),
            validateWidgetStepAnswers(multiSelect = false, selectedValues = listOf("ignored"), customText = " Custom reply ")
        )
        assertEquals(
            listOf("Opt A", "Extra"),
            validateWidgetStepAnswers(multiSelect = true, selectedValues = listOf("Opt A", " "), customText = "Extra")
        )

        val fields = listOf(
            FormFieldSpec(id = "name", label = "Name", type = "text", required = true),
            FormFieldSpec(id = "age", label = "Age", type = "number", required = true),
            FormFieldSpec(id = "env", label = "Environment", type = "select", options = listOf("Prod", "Other"), required = true)
        )
        val missingErrors = validateStructuredForm(
            fields = fields,
            textValues = emptyMap(),
            multiValues = emptyMap(),
            boolValues = emptyMap(),
            sliderValues = emptyMap(),
            otherSelectedFlags = mapOf("env" to true),
            otherTextValues = mapOf("env" to "   ")
        )
        assertEquals(setOf("name", "age", "env"), missingErrors.keys)

        val okErrors = validateStructuredForm(
            fields = fields,
            textValues = mapOf("name" to "Ada", "age" to "30"),
            multiValues = emptyMap(),
            boolValues = emptyMap(),
            sliderValues = emptyMap(),
            otherSelectedFlags = mapOf("env" to true),
            otherTextValues = mapOf("env" to "Staging")
        )
        assertTrue(okErrors.isEmpty())
    }
}
