package dev.rokbot.app

import dev.rokbot.app.data.model.QuickPhrase
import dev.rokbot.app.data.model.SuggestionItem
import dev.rokbot.app.data.model.SuggestionsResponse
import dev.rokbot.app.ui.chat.evaluateEmptySuggestionsStripVisibility
import dev.rokbot.app.ui.chat.shouldFetchSuggestionsOnFocus
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class MobileSuggestionsTimingTest {

    @Test
    fun `evaluateEmptySuggestionsStripVisibility keeps quick phrases visible while busy and hides AI shimmer`() {
        val (showStrip, showShimmer) = evaluateEmptySuggestionsStripVisibility(
            isComposerFocused = true,
            suppressUntilRefocus = false,
            isEditing = false,
            draftText = "",
            suggestionsDismissed = false,
            settingsEnabled = true,
            responseEnabled = true,
            isRunning = true,
            aiEnabled = true,
            hasHistory = true,
            isSuggestionsLoading = true,
            hasEmptyModeChips = true
        )
        assertTrue(showStrip)
        assertFalse(showShimmer)
    }

    @Test
    fun `evaluateEmptySuggestionsStripVisibility suppresses shimmer for empty chats`() {
        val (showStrip, showShimmer) = evaluateEmptySuggestionsStripVisibility(
            isComposerFocused = true,
            suppressUntilRefocus = false,
            isEditing = false,
            draftText = "",
            suggestionsDismissed = false,
            settingsEnabled = true,
            responseEnabled = null,
            isRunning = false,
            aiEnabled = true,
            hasHistory = false,
            isSuggestionsLoading = true,
            hasEmptyModeChips = false
        )
        assertFalse(showStrip)
        assertFalse(showShimmer)
    }

    @Test
    fun `evaluateEmptySuggestionsStripVisibility shows shimmer while idle loading with history`() {
        val (showStrip, showShimmer) = evaluateEmptySuggestionsStripVisibility(
            isComposerFocused = true,
            suppressUntilRefocus = false,
            isEditing = false,
            draftText = "",
            suggestionsDismissed = false,
            settingsEnabled = true,
            responseEnabled = null,
            isRunning = false,
            aiEnabled = true,
            hasHistory = true,
            isSuggestionsLoading = true,
            hasEmptyModeChips = false
        )
        assertTrue(showStrip)
        assertTrue(showShimmer)
    }

    @Test
    fun `evaluateEmptySuggestionsStripVisibility gates on focus, suppress, draft, editing, dismiss, and master toggle`() {
        assertEquals(
            false to false,
            evaluateEmptySuggestionsStripVisibility(
                isComposerFocused = false,
                suppressUntilRefocus = false,
                isEditing = false,
                draftText = "",
                suggestionsDismissed = false,
                settingsEnabled = true,
                responseEnabled = true,
                isRunning = false,
                aiEnabled = true,
                hasHistory = true,
                isSuggestionsLoading = false,
                hasEmptyModeChips = true
            )
        )
        assertEquals(
            false to false,
            evaluateEmptySuggestionsStripVisibility(
                isComposerFocused = true,
                suppressUntilRefocus = true,
                isEditing = false,
                draftText = "",
                suggestionsDismissed = false,
                settingsEnabled = true,
                responseEnabled = true,
                isRunning = false,
                aiEnabled = true,
                hasHistory = true,
                isSuggestionsLoading = false,
                hasEmptyModeChips = true
            )
        )
        assertEquals(
            false to false,
            evaluateEmptySuggestionsStripVisibility(
                isComposerFocused = true,
                suppressUntilRefocus = false,
                isEditing = false,
                draftText = "hi",
                suggestionsDismissed = false,
                settingsEnabled = true,
                responseEnabled = true,
                isRunning = false,
                aiEnabled = true,
                hasHistory = true,
                isSuggestionsLoading = false,
                hasEmptyModeChips = true
            )
        )
        assertEquals(
            false to false,
            evaluateEmptySuggestionsStripVisibility(
                isComposerFocused = true,
                suppressUntilRefocus = false,
                isEditing = true,
                draftText = "",
                suggestionsDismissed = false,
                settingsEnabled = true,
                responseEnabled = true,
                isRunning = false,
                aiEnabled = true,
                hasHistory = true,
                isSuggestionsLoading = false,
                hasEmptyModeChips = true
            )
        )
        assertEquals(
            false to false,
            evaluateEmptySuggestionsStripVisibility(
                isComposerFocused = true,
                suppressUntilRefocus = false,
                isEditing = false,
                draftText = "",
                suggestionsDismissed = true,
                settingsEnabled = true,
                responseEnabled = true,
                isRunning = false,
                aiEnabled = true,
                hasHistory = true,
                isSuggestionsLoading = false,
                hasEmptyModeChips = true
            )
        )
        assertEquals(
            false to false,
            evaluateEmptySuggestionsStripVisibility(
                isComposerFocused = true,
                suppressUntilRefocus = false,
                isEditing = false,
                draftText = "",
                suggestionsDismissed = false,
                settingsEnabled = false,
                responseEnabled = true,
                isRunning = false,
                aiEnabled = true,
                hasHistory = true,
                isSuggestionsLoading = false,
                hasEmptyModeChips = true
            )
        )
    }

    @Test
    fun `shouldFetchSuggestionsOnFocus retries busy, error, unavailable, and phrase-only responses`() {
        assertTrue(
            shouldFetchSuggestionsOnFocus(
                isRunning = false,
                draftText = "",
                isBackSwipePreview = false,
                settingsEnabled = true,
                aiEnabled = true,
                hasHistory = true,
                suggestionsDismissed = false,
                currentSuggestions = null
            )
        )
        listOf("busy", "fallback", "model-error", "model-unavailable").forEach { src ->
            assertTrue(
                "Expected refetch for source=$src",
                shouldFetchSuggestionsOnFocus(
                    isRunning = false,
                    draftText = "",
                    isBackSwipePreview = false,
                    settingsEnabled = true,
                    aiEnabled = true,
                    hasHistory = true,
                    suggestionsDismissed = false,
                    currentSuggestions = SuggestionsResponse(source = src)
                )
            )
        }
        val phraseOnlyFallback = SuggestionsResponse(
            source = "empty",
            quickPhrases = listOf(QuickPhrase(id = "p1", text = "Summarize")),
            items = listOf(SuggestionItem(type = "phrase", id = "p1", text = "Summarize"))
        )
        assertTrue(
            shouldFetchSuggestionsOnFocus(
                isRunning = false,
                draftText = "",
                isBackSwipePreview = false,
                settingsEnabled = true,
                aiEnabled = true,
                hasHistory = true,
                suggestionsDismissed = false,
                currentSuggestions = phraseOnlyFallback
            )
        )
        assertFalse(
            shouldFetchSuggestionsOnFocus(
                isRunning = false,
                draftText = "",
                isBackSwipePreview = false,
                settingsEnabled = true,
                aiEnabled = true,
                hasHistory = true,
                suggestionsDismissed = false,
                currentSuggestions = SuggestionsResponse(source = "phrases-only")
            )
        )
        assertFalse(
            shouldFetchSuggestionsOnFocus(
                isRunning = false,
                draftText = "",
                isBackSwipePreview = false,
                settingsEnabled = true,
                aiEnabled = true,
                hasHistory = true,
                suggestionsDismissed = false,
                currentSuggestions = SuggestionsResponse(
                    source = "model",
                    aiSuggestions = listOf("Check deploy status")
                )
            )
        )
        assertFalse(
            shouldFetchSuggestionsOnFocus(
                isRunning = true,
                draftText = "",
                isBackSwipePreview = false,
                settingsEnabled = true,
                aiEnabled = true,
                hasHistory = true,
                suggestionsDismissed = false,
                currentSuggestions = SuggestionsResponse(source = "busy")
            )
        )
        assertFalse(
            shouldFetchSuggestionsOnFocus(
                isRunning = false,
                draftText = "",
                isBackSwipePreview = false,
                settingsEnabled = true,
                aiEnabled = true,
                hasHistory = true,
                suggestionsDismissed = true,
                currentSuggestions = null
            )
        )
    }
}
