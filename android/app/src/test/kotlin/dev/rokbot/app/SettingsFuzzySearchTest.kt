package dev.rokbot.app

import dev.rokbot.app.ui.home.HomeSearchFilter
import dev.rokbot.app.ui.home.SearchScoring
import dev.rokbot.app.ui.home.SettingsSearchTarget
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class SettingsFuzzySearchTest {

    @Test
    fun `HomeSearchFilter exposes SETTINGS tab`() {
        assertTrue(HomeSearchFilter.entries.contains(HomeSearchFilter.SETTINGS))
        assertEquals("settings", HomeSearchFilter.SETTINGS.id)
    }

    @Test
    fun `fuzzy scoring supports typos, acronyms, CJK subsequences, and noise rejection`() {
        assertTrue(SearchScoring.fuzzyScoreTerm("Time zone", "timezone") > 0)
        assertTrue(SearchScoring.fuzzyScoreTerm("Time Zone", "tz") > 0)
        assertTrue(SearchScoring.fuzzyScoreTerm("Notification", "notfication") > 0)
        assertTrue(SearchScoring.fuzzyScoreTerm("Theme", "tehme") > 0)
        assertTrue(SearchScoring.fuzzyScoreTerm("开启流式回答", "流回答") > 0)
        assertTrue(SearchScoring.fuzzyScoreTerm("免打扰时段", "免打时") > 0)
        assertTrue(SearchScoring.fuzzyScoreTerm("自动审查", "自审查") > 0)
        assertEquals(0, SearchScoring.fuzzyScoreTerm("Appearance", "zzz-no-hit"))
        assertEquals(1, SearchScoring.damerauLevenshtein("tehme", "theme", 1))
    }

    @Test
    fun `findFuzzyHighlightRanges returns merged exact and subsequence ranges`() {
        assertEquals(listOf(5..8), SearchScoring.findFuzzyHighlightRanges("Time zone", "zone"))
        assertEquals(listOf(2..2, 4..5), SearchScoring.findFuzzyHighlightRanges("开启流式回答", "流回答"))
        assertTrue(SearchScoring.findFuzzyHighlightRanges("Appearance", "zzz").isEmpty())
    }

    @Test
    fun `rankSettings matches fuzzy queries, pinyin aliases, and enforces member gating`() {
        val themeHits = SearchScoring.rankSettings(query = "zhuti", isMember = false, isZh = true)
        assertTrue(themeHits.any { it.id == "appearance" })

        val tzHits = SearchScoring.rankSettings(query = "tmzn", isMember = true, isZh = false)
        assertTrue(tzHits.any { it.id == "timezone" })

        val streamHits = SearchScoring.rankSettings(query = "流回答", isMember = true, isZh = true)
        assertTrue(streamHits.any { it.id == "suggestions.streaming" })
        val streamTarget = streamHits.first { it.id == "suggestions.streaming" }.target
        assertTrue(streamTarget is SettingsSearchTarget.Subpage)

        val autoReviewHits = SearchScoring.rankSettings(query = "自审查", isMember = false, isZh = true)
        assertTrue(autoReviewHits.any { it.id == "autoreview" })

        // Member role hides admin-only settings
        val memberAll = SearchScoring.rankSettings(query = "", isMember = true, isZh = true).map { it.id }
        assertFalse(memberAll.contains("models"))
        assertFalse(memberAll.contains("autoreview"))
        assertFalse(memberAll.contains("plugins"))
        assertFalse(memberAll.contains("connectors"))
        assertFalse(memberAll.contains("coding-workbench"))
        assertFalse(memberAll.contains("migrate"))
        assertFalse(memberAll.contains("diagnostics"))
        assertTrue(memberAll.contains("vault"))
        assertTrue(memberAll.contains("appearance"))

        assertTrue(SearchScoring.rankSettings(query = "miyao", isMember = true, isZh = true).any { it.id == "vault" })
        assertTrue(SearchScoring.rankSettings(query = "bianji", isMember = false, isZh = true).any { it.id == "vault" })
        assertTrue(SearchScoring.rankSettings(query = "bianji", isMember = true, isZh = true).any { it.id == "vault" })

        // Noise rejection
        assertTrue(SearchScoring.rankSettings(query = "zzz-no-hit-xyz", isMember = false, isZh = true).isEmpty())

        // Widget style settings searchable in Chinese and English
        val widgetZh = SearchScoring.rankSettings(query = "小卡片", isMember = true, isZh = true)
        assertTrue(widgetZh.any { it.id == "appearance.widgetStyle" })
        val widgetEn = SearchScoring.rankSettings(query = "widget", isMember = true, isZh = false)
        assertTrue(widgetEn.any { it.id == "appearance.widgetStyle" })
    }
}
