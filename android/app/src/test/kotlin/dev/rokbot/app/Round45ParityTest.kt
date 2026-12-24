package dev.rokbot.app

import dev.rokbot.app.data.remote.HostApiService
import dev.rokbot.app.ui.chat.MD_LINK_REGEX
import dev.rokbot.app.ui.chat.extractSandMessageId
import dev.rokbot.app.ui.chat.extractSkillLinkTarget
import dev.rokbot.app.ui.components.RouteScrollRegistry
import dev.rokbot.app.ui.detail.applyMarkdownSnippet
import dev.rokbot.app.ui.detail.stripMarkdownForSubtitle
import dev.rokbot.nativeapp.ComputerViewerActivity
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.input.TextFieldValue
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class Round45ParityTest {

    @Test
    fun `vnc url normalization preserves leading slash and repairs stripped socket path`() {
        assertEquals(
            "/vnc/desktop/websockify?token=1&ticket=abc",
            ComputerViewerActivity.normalizeVncDoubleSlashTarget("//vnc/desktop/websockify?token=1&ticket=abc")
        )
        assertTrue(ComputerViewerActivity.targetCarriesVncTicket("/vnc/desktop/websockify?ticket=xyz"))
        assertFalse(ComputerViewerActivity.targetCarriesVncTicket("/vnc/desktop/vnc.html"))

        val enforced = ComputerViewerActivity.enforceVncQueryParams(
            "https://host.example/vnc/desktop/vnc.html?path=%2Fvnc%2Fdesktop%2Fwebsockify&host=evil&port=9999&encrypt=1",
            false,
            "scale",
            "trackpad"
        )
        assertTrue("expected leading slash preserved in path=: $enforced", enforced.contains("path=%2Fvnc%2Fdesktop%2Fwebsockify"))
        assertFalse(enforced.contains("host=evil"))
        assertFalse(enforced.contains("port=9999"))
        assertTrue(enforced.contains("encrypt=0"))
        assertTrue(enforced.contains("pointer_mode=trackpad"))

        val collapsed = ComputerViewerActivity.enforceVncQueryParams(
            "/vnc/fork/vnc.html?path=%2F%2Fvnc%2Ffork%2Fwebsockify",
            true,
            "scale"
        )
        assertTrue("expected double slash collapsed: $collapsed", collapsed.contains("path=%2Fvnc%2Ffork%2Fwebsockify"))

        val repaired = ComputerViewerActivity.enforceVncQueryParams(
            "/vnc/fork/vnc.html?path=vnc%2Ffork%2Fwebsockify%3Ftoken%3D9",
            true,
            "scale"
        )
        assertTrue("expected missing leading slash repaired: $repaired", repaired.contains("path=%2Fvnc%2Ffork%2Fwebsockify%3Ftoken%3D9"))

        val bare = ComputerViewerActivity.enforceVncQueryParams(
            "/vnc/desktop/vnc.html?path=websockify",
            false,
            "scale"
        )
        assertTrue("expected bare websockify unchanged: $bare", bare.contains("path=websockify"))
    }

    @Test
    fun `vnc html patches inject VideoDecoder guard before modules and are idempotent`() {
        val raw = "<!DOCTYPE html><html><head lang=\"en\"><script type=\"module\" src=\"app/ui.js\"></script></head><body></body></html>"
        val bridge = "<script id=\"rokbot-vnc-embed-bridge\"></script>"
        val patched = ComputerViewerActivity.injectVncHtmlPatches(raw, bridge)
        val guardIdx = patched.indexOf("delete window.VideoDecoder")
        val uiIdx = patched.indexOf("<script type=\"module\" src=\"app/ui.js\">")
        val bridgeIdx = patched.indexOf("rokbot-vnc-embed-bridge")
        val headCloseIdx = patched.indexOf("</head>")
        assertTrue("VideoDecoder guard must precede ui.js", guardIdx in 0 until uiIdx)
        assertTrue("bridge must precede </head>", bridgeIdx in 0 until headCloseIdx)

        val repatched = ComputerViewerActivity.injectVncHtmlPatches(patched, bridge)
        assertEquals(1, repatched.split("rokbot-vnc-no-h264").size - 1)
        assertEquals(1, repatched.split("rokbot-vnc-embed-bridge").size - 1)
    }

    @Test
    fun `shouldAutoBootBox wakes absent and stopped states without looping`() {
        assertTrue(ComputerViewerActivity.shouldAutoBootBox("absent", "", false, false))
        assertTrue(ComputerViewerActivity.shouldAutoBootBox("stopped", "", false, false))
        assertTrue(ComputerViewerActivity.shouldAutoBootBox("unknown", "absent", false, false))
        assertFalse(ComputerViewerActivity.shouldAutoBootBox("absent", "", true, false))
        assertFalse(ComputerViewerActivity.shouldAutoBootBox("absent", "", false, true))
        assertFalse(ComputerViewerActivity.shouldAutoBootBox("running", "running", false, false))
    }

    @Test
    fun `skill and message link parsers handle official sand schemes`() {
        val wf = extractSkillLinkTarget("sand-workflow:skill-1797430731067")
        assertNotNull(wf)
        assertNull(wf!!.agentId)
        assertEquals("skill-1797430731067", wf.skillId)

        val sk = extractSkillLinkTarget("sand-skill:bot-1/my-skill")
        assertNotNull(sk)
        assertEquals("bot-1", sk!!.agentId)
        assertEquals("my-skill", sk.skillId)

        val skOnly = extractSkillLinkTarget("sand-skill:solo-skill")
        assertNotNull(skOnly)
        assertNull(skOnly!!.agentId)
        assertEquals("solo-skill", skOnly.skillId)

        assertEquals("entry-99", extractSandMessageId("sand-msg:entry-99"))
        assertNull(extractSkillLinkTarget("https://example.com"))

        val m = MD_LINK_REGEX.find("我先按[琉璃剧场开发规范](sand-workflow:skill-1797430731067)核对")
        assertNotNull(m)
        assertEquals("琉璃剧场开发规范", m!!.groupValues[1])
        assertEquals("sand-workflow:skill-1797430731067", m.groupValues[2])

        val mail = MD_LINK_REGEX.find("[联系](mailto:hi@rokbot.dev)")
        assertNotNull(mail)
        assertEquals("mailto:hi@rokbot.dev", mail!!.groupValues[2])
    }

    @Test
    fun `route scroll registry stores and clears scroll positions`() {
        val reg = RouteScrollRegistry()
        reg.setOffset("settings", 420)
        assertEquals(420, reg.getOffset("settings"))
        reg.setListPosition("exchange:a:b", 3, 18)
        assertEquals(3 to 18, reg.getListPosition("exchange:a:b"))
        reg.clear()
        assertEquals(0, reg.getOffset("settings"))
        assertEquals(0 to 0, reg.getListPosition("exchange:a:b"))
    }

    @Test
    fun `markdown helpers format snippets and strip punctuation for subtitles`() {
        val bolded = applyMarkdownSnippet(TextFieldValue("hello", TextRange(0, 5)), "**", "**", "text")
        assertEquals("**hello**", bolded.text)
        assertEquals("重要规则 立即执行", stripMarkdownForSubtitle("## **重要规则** `立即执行`"))
    }

    @Test
    fun `legacy host memory extraction reads memory section from system prompt and context json`() {
        val extracted = HostApiService.extractMemoryFromSystemPrompt(
            "System intro\n\n## Long-Term Memory\n- Prefers concise Chinese.\n\n## Available Tools\nnone"
        )
        assertTrue("expected memory extracted: $extracted", extracted.contains("Prefers concise Chinese."))

        val fromCtx = HostApiService.extractMemoryFromContextJson(
            """{"items":[{"role":"system","content":"# Instructions\nHi\n\n## 长期记忆\n- 喜欢黑白主题\n\n## Tools\nx"}]}"""
        )
        assertTrue("expected context memory extracted: $fromCtx", fromCtx.contains("喜欢黑白主题"))
    }
}
