package dev.rokbot.app

import android.content.Context
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.dp
import androidx.test.core.app.ApplicationProvider
import dev.rokbot.app.data.model.AgentSummary
import dev.rokbot.app.data.model.AutomationItem
import dev.rokbot.app.data.model.HostSettings
import dev.rokbot.app.data.model.PendingAction
import dev.rokbot.app.data.model.SearchAgentHit
import dev.rokbot.app.data.model.SearchMediaHit
import dev.rokbot.app.data.model.SidebarSection
import dev.rokbot.app.data.remote.HostEventDecoder
import dev.rokbot.app.data.repo.GroupedAgents
import dev.rokbot.app.data.repo.HomeGroupKey
import dev.rokbot.app.data.repo.TranscriptNormalizer
import dev.rokbot.app.ui.home.CreateBotColors
import dev.rokbot.app.ui.home.CreateBotShapes
import dev.rokbot.app.ui.home.CreateBotSwatches
import dev.rokbot.app.ui.home.GroupAvatarGeometry
import dev.rokbot.app.ui.home.HomeSearchFilter
import dev.rokbot.app.ui.home.RoutineSearchRecord
import dev.rokbot.app.ui.home.SearchScoring
import dev.rokbot.app.ui.home.computeHomeVisibleCount
import dev.rokbot.app.ui.home.computeSandMenuOffset
import dev.rokbot.app.ui.home.computeUnreadJumpTargets
import dev.rokbot.app.ui.home.filterAgentsByUnreadMode
import dev.rokbot.app.ui.home.isMainBot
import dev.rokbot.app.ui.home.partitionPinnedAndListAgents
import dev.rokbot.app.ui.home.reorderSections
import dev.rokbot.app.ui.theme.AvatarHelpers
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class HomeSearchAndSectionTest {

    @Test
    fun `SearchScoring normalizes diacritics, scores multi-term prefixes, and extracts merged highlight ranges`() {
        assertEquals("cafe resume", SearchScoring.normalize("  Café   Résumé  "))
        assertEquals(listOf("rok", "bot"), SearchScoring.tokenize("Rok   bot rok"))
        assertTrue(SearchScoring.isSameQuery("  RokBot ", "rokbot"))
        assertFalse(SearchScoring.isSameQuery("rok", "rokbot"))

        val exactScore = SearchScoring.score("RokBot", listOf("rokbot"))
        val prefixScore = SearchScoring.score("RokBot Assistant", listOf("rok"))
        val boundaryScore = SearchScoring.score("My RokBot", listOf("rok"))
        val subScore = SearchScoring.score("MyRokBot", listOf("rok"))
        val missScore = SearchScoring.score("Design Critic", listOf("rok"))

        assertTrue(exactScore > prefixScore)
        assertTrue(prefixScore > boundaryScore)
        assertTrue(boundaryScore > subScore)
        assertTrue(subScore > 0)
        assertEquals(0, missScore)

        val ranges = SearchScoring.findHighlightRanges("Café résumé for RokBot", "cafe rok")
        assertEquals(2, ranges.size)
        assertEquals("Café", "Café résumé for RokBot".substring(ranges[0]))
        assertEquals("Rok", "Café résumé for RokBot".substring(ranges[1]))

        // Adjacent overlapping tokens merge cleanly
        val merged = SearchScoring.findHighlightRanges("RokBot", "rok bot")
        assertEquals(listOf(0..5), merged)
    }

    @Test
    fun `SearchScoring ranks Bots including hidden, Groups, and Routines cleanly`() {
        val botA = AgentSummary(id = "a", name = "RokBot", description = "Cleanroom assistant", updatedAtMs = 100L)
        val botB = AgentSummary(id = "b", name = "Release Ops", description = "Monitors rokbot rollouts", updatedAtMs = 300L, isHiddenFromSidebar = true)
        val group = AgentSummary(id = "g", name = "Product Trio", isGroup = true, updatedAtMs = 200L)

        // Resting state (blank query) orders visible pinned/recent before hidden
        val restingAll = SearchScoring.rankAgents(listOf(botA, botB, group), listOf("a"), "", HomeSearchFilter.ALL)
        assertEquals(listOf("a", "g", "b"), restingAll.map { it.id })

        // Bots filter excludes groups, includes hidden Bot matching query
        val botMatches = SearchScoring.rankAgents(listOf(botA, botB, group), emptyList(), "rok", HomeSearchFilter.BOTS)
        assertEquals(listOf("a", "b"), botMatches.map { it.id })

        // Groups filter returns only groups
        val groupMatches = SearchScoring.rankAgents(listOf(botA, botB, group), emptyList(), "trio", HomeSearchFilter.GROUPS)
        assertEquals(listOf("g"), groupMatches.map { it.id })

        // Routine search matches name, bot name, and cron
        val r1 = RoutineSearchRecord(botA, AutomationItem(id = "r1", name = "Morning Brief", cron = "0 9 * * *", enabled = true))
        val r2 = RoutineSearchRecord(botB, AutomationItem(id = "r2", name = "Deploy Check", cron = "*/15 * * * *", enabled = false))
        assertEquals(listOf("r1"), SearchScoring.rankRoutines(listOf(r1, r2), "morning").map { it.automation.id })
        assertEquals(listOf("r2"), SearchScoring.rankRoutines(listOf(r1, r2), "release").map { it.automation.id })
    }

    @Test
    fun `SearchScoring formats direction-aware message titles and deduplicates paged hits`() {
        val directBot = AgentSummary(id = "b1", name = "RokBot", isGroup = false)
        val groupChat = AgentSummary(id = "g1", name = "Product Trio", isGroup = true)

        assertEquals("RokBot to you", SearchScoring.formatMessageHitTitle(SearchAgentHit(agentId = "b1", role = "assistant"), directBot, false))
        assertEquals("You to RokBot", SearchScoring.formatMessageHitTitle(SearchAgentHit(agentId = "b1", role = "user"), directBot, false))
        assertEquals("In Product Trio", SearchScoring.formatMessageHitTitle(SearchAgentHit(agentId = "g1", role = "assistant"), groupChat, false))
        assertEquals("You in Product Trio", SearchScoring.formatMessageHitTitle(SearchAgentHit(agentId = "g1", role = "user"), groupChat, false))

        assertEquals("RokBot 发给你", SearchScoring.formatMessageHitTitle(SearchAgentHit(agentId = "b1", role = "assistant"), directBot, true))
        assertEquals("你发给 RokBot", SearchScoring.formatMessageHitTitle(SearchAgentHit(agentId = "b1", role = "user"), directBot, true))
        assertEquals("在 Product Trio 中", SearchScoring.formatMessageHitTitle(SearchAgentHit(agentId = "g1", role = "assistant"), groupChat, true))
        assertEquals("你在 Product Trio 中", SearchScoring.formatMessageHitTitle(SearchAgentHit(agentId = "g1", role = "user"), groupChat, true))

        val m1 = SearchAgentHit(agentId = "b1", entryId = "e1", snippet = "hello")
        val m2 = SearchAgentHit(agentId = "b1", entryId = "e2", snippet = "world")
        assertEquals(2, SearchScoring.dedupMessageHits(listOf(m1), listOf(m1, m2)).size)

        val f1 = SearchMediaHit(agentId = "b1", entryId = "e1", path = "/a.pdf", fileName = "a.pdf")
        val f2 = SearchMediaHit(agentId = "b1", entryId = "e2", path = "/b.pdf", fileName = "b.pdf")
        assertEquals(2, SearchScoring.dedupFileHits(listOf(f1), listOf(f1, f2)).size)
    }

    @Test
    fun `reorderSections moves sections cleanly within bounds`() {
        val s1 = SidebarSection(id = "s1", name = "Alpha")
        val s2 = SidebarSection(id = "s2", name = "Beta")
        val s3 = SidebarSection(id = "s3", name = "Gamma")
        val list = listOf(s1, s2, s3)

        assertEquals(listOf("s2", "s1", "s3"), reorderSections(list, "s2", -1).map { it.id })
        assertEquals(listOf("s1", "s3", "s2"), reorderSections(list, "s2", +1).map { it.id })
        // Out of bounds no-op
        assertEquals(listOf("s1", "s2", "s3"), reorderSections(list, "s1", -1).map { it.id })
        assertEquals(listOf("s1", "s2", "s3"), reorderSections(list, "s3", +1).map { it.id })
    }

    @Test
    fun `unread filter and offscreen UnreadJumpOverlay targets prioritize attention over unread`() {
        val pendingBot = AgentSummary(id = "p1", name = "Pending", pendingAction = PendingAction("approval", 10L))
        val unreadBot = AgentSummary(id = "u1", name = "Unread", hasUnread = true, unreadCount = 2)
        val readBot = AgentSummary(id = "r1", name = "Read", hasUnread = false, unreadCount = 0)
        val all = listOf(pendingBot, unreadBot, readBot)

        assertEquals(3, filterAgentsByUnreadMode(all, "all").size)
        assertEquals(listOf("p1", "u1"), filterAgentsByUnreadMode(all, "unread").map { it.id })
        assertEquals(listOf("p1"), filterAgentsByUnreadMode(all, "attention").map { it.id })

        val rows: List<HomeGroupKey?> = listOf(
            null, // 0: header
            HomeGroupKey.PENDING, // 1: offscreen above
            HomeGroupKey.UNREAD,  // 2: offscreen above
            HomeGroupKey.READ,    // 3: visible
            HomeGroupKey.READ,    // 4: visible
            HomeGroupKey.UNREAD,  // 5: offscreen below
            HomeGroupKey.UNREAD   // 6: offscreen below
        )
        val (above, below) = computeUnreadJumpTargets(rows, setOf(3, 4))
        assertNotNull(above)
        assertTrue(above!!.isAttention)
        assertEquals(1, above.count)
        assertEquals(1, above.targetIndex)
        assertTrue(above.isAbove)

        assertNotNull(below)
        assertFalse(below!!.isAttention)
        assertEquals(2, below.count)
        assertEquals(5, below.targetIndex)
        assertFalse(below.isAbove)
    }

    @Test
    fun `CreateBotSheet uses 12 spectrum-ordered named colors and 20 organic shapes`() {
        assertEquals(12, CreateBotSwatches.size)
        assertEquals(20, CreateBotShapes.size)
        assertEquals(
            listOf("black", "brown", "red", "orange", "yellow", "lemon", "green", "cyan", "blue", "violet", "magenta", "gray"),
            CreateBotSwatches.map { it.id }
        )
        assertTrue(CreateBotColors.none { (id, _) -> id.startsWith("#") })
        for (swatch in CreateBotSwatches) {
            assertEquals(swatch.id, AvatarHelpers.canonicalColorId(swatch.id))
        }
    }

    @Test
    fun `GroupAvatarGeometry and AndroidSandMenuOverlay placement math are exact`() {
        assertEquals(68f, GroupAvatarGeometry.itemDiameter(100.dp, 2).value, 0.01f)
        assertEquals(58f, GroupAvatarGeometry.itemDiameter(100.dp, 3).value, 0.01f)
        assertEquals(56.28f, GroupAvatarGeometry.itemDiameter(100.dp, 4).value, 0.01f)
        assertEquals(2f * (96f / 36f), GroupAvatarGeometry.cutoutDp(96.dp).value, 0.01f)

        assertTrue(isMainBot(AgentSummary(id = "main", origin = "user")))
        assertTrue(isMainBot(AgentSummary(id = "bot-1", origin = "system")))
        assertFalse(isMainBot(AgentSummary(id = "bot-2", origin = "user")))

        // Auto-flip below when room below is sufficient
        val (belowOffset, placedBelow) = computeSandMenuOffset(
            containerSize = IntSize(1080, 2000),
            anchorLocal = Rect(100f, 200f, 980f, 360f),
            menuSize = IntSize(500, 400),
            gapPx = 20f,
            edgeMarginPx = 24f
        )
        assertTrue(placedBelow)
        assertEquals(380, belowOffset.y)

        // Auto-flip above when anchor is near bottom edge
        val (aboveOffset, placedBelowBottom) = computeSandMenuOffset(
            containerSize = IntSize(1080, 2000),
            anchorLocal = Rect(100f, 1700f, 980f, 1860f),
            menuSize = IntSize(500, 400),
            gapPx = 20f,
            edgeMarginPx = 24f
        )
        assertFalse(placedBelowBottom)
        assertEquals(IntOffset(290, 1280), aboveOffset)
    }

    @Test
    fun `rokbot_nav_state SharedPreferences stores pending jump agent and entry IDs`() {
        val ctx = ApplicationProvider.getApplicationContext<Context>()
        val prefs = ctx.getSharedPreferences("rokbot_nav_state", Context.MODE_PRIVATE)
        prefs.edit()
            .putString("pending_jump_agent_id", "bot-42")
            .putString("pending_jump_entry_id", "entry-99")
            .apply()

        assertEquals("bot-42", prefs.getString("pending_jump_agent_id", null))
        assertEquals("entry-99", prefs.getString("pending_jump_entry_id", null))
    }

    @Test
    fun `partitionPinnedAndListAgents separates pinned strip items and preserves visibleCount for all-pinned rosters`() {
        val mainBot = AgentSummary(id = "main", name = "RokBot", origin = "system")
        val otherBot = AgentSummary(id = "bot-2", name = "Writer", isHiddenFromSidebar = false)
        val hiddenPinned = AgentSummary(id = "bot-3", name = "Hidden", isHiddenFromSidebar = true)

        // All-pinned single-bot roster (e.g. PLJ110 with RokBot pinned in 4-status mode)
        val (pinnedSingle, unpinnedSingle) = partitionPinnedAndListAgents(
            filteredAgents = listOf(mainBot),
            pinnedAgentIds = listOf("main")
        )
        assertEquals(listOf("main"), pinnedSingle.map { it.id })
        assertTrue(unpinnedSingle.isEmpty())
        val groupedSingle = TranscriptNormalizer.groupAgents(unpinnedSingle, emptyList())
        assertEquals(1, computeHomeVisibleCount(pinnedSingle.size, groupedSingle))

        // Mixed pinned + unpinned roster excludes pinned and hidden items cleanly
        val (pinnedMixed, unpinnedMixed) = partitionPinnedAndListAgents(
            filteredAgents = listOf(mainBot, otherBot, hiddenPinned),
            pinnedAgentIds = listOf("bot-3", "main")
        )
        assertEquals(listOf("main"), pinnedMixed.map { it.id })
        assertEquals(listOf("bot-2", "bot-3"), unpinnedMixed.map { it.id })
        val groupedMixed = TranscriptNormalizer.groupAgents(unpinnedMixed, emptyList())
        assertEquals(2, computeHomeVisibleCount(pinnedMixed.size, groupedMixed))

        // Regression test (#627): default official flat mode & explicit bot-groups mode pass empty grouped buckets
        val emptyGrouped = GroupedAgents(emptyList(), emptyList(), emptyList(), emptyList())
        assertEquals(
            2,
            computeHomeVisibleCount(
                pinnedCount = 0,
                grouped = emptyGrouped,
                isStatusGroupedMode = false,
                hasExplicitBotGroups = false,
                flatCount = 2
            )
        )
        assertEquals(
            3,
            computeHomeVisibleCount(
                pinnedCount = 0,
                grouped = emptyGrouped,
                isStatusGroupedMode = false,
                hasExplicitBotGroups = true,
                botSectionAgentCount = 3
            )
        )
        assertEquals(
            0,
            computeHomeVisibleCount(
                pinnedCount = 0,
                grouped = emptyGrouped,
                isStatusGroupedMode = false,
                hasExplicitBotGroups = false,
                flatCount = 0
            )
        )
        assertEquals(
            0,
            computeHomeVisibleCount(
                pinnedCount = 0,
                grouped = emptyGrouped,
                isStatusGroupedMode = false,
                hasExplicitBotGroups = true,
                botSectionAgentCount = 0
            )
        )
    }

    @Test
    fun `HostSettings decodes string userTimeZoneOverride values without dropping pinnedAgentIds or sidebarSections`() {
        val rawEmpty = """
            {
              "pinnedAgentIds": ["bot-e805f2ab-05f"],
              "sidebarSections": [{"id": "sec-rd-team", "title": "研发团队", "name": "研发团队", "agentIds": ["bot-cf688ea2-12e"]}],
              "userTimeZone": "Asia/Shanghai",
              "userTimeZoneOverride": ""
            }
        """.trimIndent()
        val parsedEmpty = HostEventDecoder.json.decodeFromString<HostSettings>(rawEmpty)
        assertEquals(listOf("bot-e805f2ab-05f"), parsedEmpty.pinnedAgentIds)
        assertEquals(1, parsedEmpty.sidebarSections.size)
        assertFalse(parsedEmpty.userTimeZoneOverride)

        val rawTz = """
            {
              "pinnedAgentIds": ["main"],
              "userTimeZoneOverride": "America/New_York"
            }
        """.trimIndent()
        val parsedTz = HostEventDecoder.json.decodeFromString<HostSettings>(rawTz)
        assertTrue(parsedTz.userTimeZoneOverride)
        assertEquals(listOf("main"), parsedTz.pinnedAgentIds)
    }
}
