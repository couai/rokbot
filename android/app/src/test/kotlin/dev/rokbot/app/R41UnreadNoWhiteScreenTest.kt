package dev.rokbot.app

import dev.rokbot.app.ui.chat.shouldMaskTranscriptForInitialScroll
import dev.rokbot.app.ui.chat.shouldShowInitialChatLoadingSpinner
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class R41UnreadNoWhiteScreenTest {

    @Test
    fun `shouldMaskTranscriptForInitialScroll never masks cached rows waiting for unread divider`() {
        assertFalse(
            shouldMaskTranscriptForInitialScroll(
                expectsUnreadAnchorOnEntry = true,
                initialScrollSettled = false,
                isBackSwipePreview = false,
                hasShownNonEmptyTranscript = false,
                displayRowsCount = 12,
                lazyDividerIdx = -1
            )
        )
        assertFalse(
            shouldMaskTranscriptForInitialScroll(
                expectsUnreadAnchorOnEntry = true,
                initialScrollSettled = false,
                isBackSwipePreview = false,
                hasShownNonEmptyTranscript = false,
                displayRowsCount = 12,
                lazyDividerIdx = 0
            )
        )
    }

    @Test
    fun `shouldMaskTranscriptForInitialScroll masks only for the single snap frame when unread divider exists`() {
        assertTrue(
            shouldMaskTranscriptForInitialScroll(
                expectsUnreadAnchorOnEntry = true,
                initialScrollSettled = false,
                isBackSwipePreview = false,
                hasShownNonEmptyTranscript = false,
                displayRowsCount = 12,
                lazyDividerIdx = 4
            )
        )
        // Once transcript has been shown non-empty, arriving new messages must never flash white
        assertFalse(
            shouldMaskTranscriptForInitialScroll(
                expectsUnreadAnchorOnEntry = true,
                initialScrollSettled = false,
                isBackSwipePreview = false,
                hasShownNonEmptyTranscript = true,
                displayRowsCount = 12,
                lazyDividerIdx = 4
            )
        )
        assertFalse(
            shouldMaskTranscriptForInitialScroll(
                expectsUnreadAnchorOnEntry = true,
                initialScrollSettled = true,
                isBackSwipePreview = false,
                hasShownNonEmptyTranscript = false,
                displayRowsCount = 12,
                lazyDividerIdx = 4
            )
        )
        assertFalse(
            shouldMaskTranscriptForInitialScroll(
                expectsUnreadAnchorOnEntry = false,
                initialScrollSettled = false,
                isBackSwipePreview = false,
                hasShownNonEmptyTranscript = false,
                displayRowsCount = 12,
                lazyDividerIdx = 4
            )
        )
        assertFalse(
            shouldMaskTranscriptForInitialScroll(
                expectsUnreadAnchorOnEntry = true,
                initialScrollSettled = false,
                isBackSwipePreview = true,
                hasShownNonEmptyTranscript = false,
                displayRowsCount = 12,
                lazyDividerIdx = 4
            )
        )
    }

    @Test
    fun `shouldShowInitialChatLoadingSpinner shows only while empty before server settles`() {
        assertTrue(
            shouldShowInitialChatLoadingSpinner(
                chatAgentId = "bot-a",
                targetAgentId = "bot-a",
                isLoadingInitial = false,
                hasLoadedServerWindow = false,
                openChatFinished = false,
                displayRowsCount = 0
            )
        )
        assertTrue(
            shouldShowInitialChatLoadingSpinner(
                chatAgentId = "other",
                targetAgentId = "bot-a",
                isLoadingInitial = false,
                hasLoadedServerWindow = true,
                openChatFinished = true,
                displayRowsCount = 0
            )
        )
        assertFalse(
            shouldShowInitialChatLoadingSpinner(
                chatAgentId = "bot-a",
                targetAgentId = "bot-a",
                isLoadingInitial = true,
                hasLoadedServerWindow = false,
                openChatFinished = false,
                displayRowsCount = 3
            )
        )
        assertFalse(
            shouldShowInitialChatLoadingSpinner(
                chatAgentId = "bot-a",
                targetAgentId = "bot-a",
                isLoadingInitial = false,
                hasLoadedServerWindow = true,
                openChatFinished = false,
                displayRowsCount = 0
            )
        )
    }
}
