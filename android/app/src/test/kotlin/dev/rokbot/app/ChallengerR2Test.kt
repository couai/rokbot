package dev.rokbot.app

import dev.rokbot.app.data.model.VoiceCallNudgeEvent
import dev.rokbot.app.ui.chat.buildSandboxedPreviewHtml
import dev.rokbot.app.ui.chat.shouldShowVoiceCallNudge
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ChallengerR2Test {

    @Test
    fun `Probe 3 (Android) shouldShowVoiceCallNudge suppresses matching agentId or callId`() {
        val nudge = VoiceCallNudgeEvent(
            agentId = "bot-a",
            callId = "call-100",
            reason = "transfer",
            label = "Join Voice"
        )
        assertFalse(shouldShowVoiceCallNudge(nudge, currentAgentId = "bot-a", isVoiceCallActiveForAgent = true, activeCallId = null))
        assertFalse(shouldShowVoiceCallNudge(nudge, currentAgentId = "bot-a", isVoiceCallActiveForAgent = false, activeCallId = "call-100"))
        assertTrue(shouldShowVoiceCallNudge(nudge, currentAgentId = "bot-a", isVoiceCallActiveForAgent = false, activeCallId = "call-999"))
    }

    @Test
    fun `Probe 4 (Android) buildSandboxedPreviewHtml enforces strict CSP and strips script tags and unquoted event handlers`() {
        val adversarial = "<svg onload=alert(1)><script>alert(1)</script><foreignObject><body onload=alert(1)></foreignObject></style><script>alert(2)</script>"
        val html = buildSandboxedPreviewHtml(adversarial, isSvg = true, isDark = true)
        assertTrue(html.contains("Content-Security-Policy"))
        assertTrue(html.contains("default-src 'none'"))
        assertFalse("Expected <script> tags to be stripped from preview HTML", html.contains("<script", ignoreCase = true))
        assertFalse("Expected unquoted onload= handler to be stripped from preview HTML", Regex("\\bonload\\s*=", RegexOption.IGNORE_CASE).containsMatchIn(html))
    }
}
