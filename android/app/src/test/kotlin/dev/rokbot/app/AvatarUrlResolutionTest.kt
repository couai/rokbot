package dev.rokbot.app

import dev.rokbot.app.data.model.AgentSummary
import dev.rokbot.app.ui.components.resolveAvatarUrl
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class AvatarUrlResolutionTest {

    @Test
    fun `prefers avatarDataUrl over remote paths`() {
        val dataUrl = "data:image/png;base64,iVBORw0KGgo="
        val agent = AgentSummary(
            id = "bot-1",
            name = "Bot",
            avatarDataUrl = dataUrl,
            avatarUrl = "/avatars/bot-1",
            avatarVersion = "3"
        )
        assertEquals(dataUrl, resolveAvatarUrl(agent, "https://host.example"))
    }

    @Test
    fun `resolves relative avatarUrl with gateway and appends version`() {
        val agent = AgentSummary(
            id = "bot-2",
            name = "Bot",
            avatarUrl = "/avatars/bot-2",
            avatarVersion = "12"
        )
        assertEquals(
            "https://host.example/avatars/bot-2?v=12",
            resolveAvatarUrl(agent, "https://host.example/")
        )
    }

    @Test
    fun `keeps absolute avatarUrl and avoids duplicating v param`() {
        val agent = AgentSummary(
            id = "bot-3",
            name = "Bot",
            avatarUrl = "https://cdn.example/a.png?v=9",
            avatarVersion = "10"
        )
        assertEquals(
            "https://cdn.example/a.png?v=9",
            resolveAvatarUrl(agent, "https://host.example")
        )
    }

    @Test
    fun `synthesizes slim avatar endpoint from id and avatarVersion`() {
        val agent = AgentSummary(
            id = "bot 4",
            name = "Bot",
            avatarUrl = null,
            avatarDataUrl = null,
            avatarVersion = "5"
        )
        assertEquals(
            "https://host.example/avatars/bot%204?v=5",
            resolveAvatarUrl(agent, "https://host.example/")
        )
    }

    @Test
    fun `returns null when version is zero and no url exists`() {
        val agent = AgentSummary(
            id = "bot-5",
            name = "Bot",
            avatarUrl = null,
            avatarDataUrl = null,
            avatarVersion = "0"
        )
        assertNull(resolveAvatarUrl(agent, "https://host.example"))
    }
}
