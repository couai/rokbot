package dev.rokbot.app

import dev.rokbot.app.data.model.AgentSummary
import dev.rokbot.app.data.model.AttachmentRef
import dev.rokbot.app.data.model.ModelSummaryProfile
import dev.rokbot.app.data.remote.HostApiService
import dev.rokbot.app.data.repo.FormFieldSpec
import dev.rokbot.app.ui.chat.buildVoiceMemoKey
import dev.rokbot.app.ui.chat.canShowAdminOAuthRefreshAction
import dev.rokbot.app.ui.chat.isOAuthTokenExpired
import dev.rokbot.app.ui.chat.resolveCodeBlockControlHighlighted
import dev.rokbot.app.ui.chat.validateStructuredForm
import dev.rokbot.app.ui.chat.validateWidgetStepAnswers
import dev.rokbot.app.ui.connectors.reconcileSelectedBotId
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class ChallengerR5TrackCTest {

    @Test
    fun `C1 resolveCodeBlockControlHighlighted matches true vs false polarity`() {
        assertTrue(resolveCodeBlockControlHighlighted(enabled = true))
        assertFalse(resolveCodeBlockControlHighlighted(enabled = false))
    }

    @Test
    fun `C2 reconcileSelectedBotId handles empty list, SSE reorder, and deleted selection`() {
        assertEquals("", reconcileSelectedBotId("", initialAgentId = null, agents = emptyList()))
        assertEquals("bot-init", reconcileSelectedBotId("", initialAgentId = "bot-init", agents = emptyList()))

        val list1 = listOf(AgentSummary(id = "a", name = "A"), AgentSummary(id = "b", name = "B"))
        val list2 = listOf(AgentSummary(id = "b", name = "B"), AgentSummary(id = "a", name = "A"))
        assertEquals("b", reconcileSelectedBotId("b", initialAgentId = null, agents = list1))
        assertEquals("b", reconcileSelectedBotId("b", initialAgentId = null, agents = list2))
        assertEquals("a", reconcileSelectedBotId("deleted", initialAgentId = null, agents = list1))
    }

    @Test
    fun `C2 buildVoiceMemoKey prevents collisions for text-only memos and blank resolvedPath`() {
        val blankPathRef = AttachmentRef(path = "   ", fileName = "voice.mp3")
        val nullPathRef = AttachmentRef(path = null, fileName = "voice.mp3")

        val k1 = buildVoiceMemoKey("bot-1", blankPathRef, transcript = "First memo", estimatedFallbackMs = 1200L)
        val k2 = buildVoiceMemoKey("bot-1", nullPathRef, transcript = "Second memo", estimatedFallbackMs = 1200L)
        val k3 = buildVoiceMemoKey("bot-2", blankPathRef, transcript = "First memo", estimatedFallbackMs = 1200L)

        assertNotEquals(k1, k2)
        assertNotEquals(k1, k3)
    }

    @Test
    fun `C3 OAuth expiry detection and admin gating enforce role and status boundaries`() {
        val pastProfile = ModelSummaryProfile(
            id = "p-exp-ts",
            providerId = "prov-1",
            authType = "oauth",
            oauthStatus = "connected",
            oauthExpiresAtMs = 1000L
        )
        assertTrue(isOAuthTokenExpired(pastProfile.authType, pastProfile.oauthStatus, pastProfile.oauthExpiresAtMs, nowMs = 5000L))
        assertTrue(canShowAdminOAuthRefreshAction(canEditDefaultRoute = true, profile = pastProfile))
        assertFalse(canShowAdminOAuthRefreshAction(canEditDefaultRoute = false, profile = pastProfile))

        val payloadOnlyProv = HostApiService.buildRefreshModelOAuthPayload(profileId = null, providerId = "prov-1")
        assertEquals(setOf("providerId"), payloadOnlyProv.keys)
    }

    @Test
    fun `C4 InteractiveFormCard validation rejects whitespace-only required answers and allows optional blanks`() {
        assertTrue(validateWidgetStepAnswers(multiSelect = false, selectedValues = listOf("  ", "\n"), customText = "\t ").isEmpty())

        val fields = listOf(
            FormFieldSpec(id = "req_text", label = "Title", type = "text", required = true),
            FormFieldSpec(id = "req_select", label = "Mode", type = "select", options = listOf("Fast", "Safe"), required = true),
            FormFieldSpec(id = "opt_notes", label = "Notes", type = "textarea", required = false)
        )
        val errors = validateStructuredForm(
            fields = fields,
            textValues = mapOf("req_text" to "   ", "opt_notes" to ""),
            multiValues = emptyMap(),
            boolValues = emptyMap(),
            sliderValues = emptyMap(),
            otherSelectedFlags = emptyMap(),
            otherTextValues = emptyMap()
        )
        assertEquals(setOf("req_text", "req_select"), errors.keys)
    }
}
