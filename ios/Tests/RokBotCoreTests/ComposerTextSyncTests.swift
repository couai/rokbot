import Foundation
import Testing
@testable import RokBotCore

#if canImport(UIKit)
import UIKit
#endif

@Suite("Composer Text Sync, IME & Highlight Regressions", .serialized)
struct ComposerTextSyncTests {

    @MainActor
    private func makeSession(
        handler: @escaping @Sendable (URLRequest) throws -> (Int, [String: String], Data)
    ) throws -> (AppSessionViewModel, MockTransport) {
        let transport = MockTransport(handler: handler)
        let client = RokBotHTTPClient(
            baseURL: URL(string: "http://127.0.0.1:18990"),
            token: String(repeating: "s", count: 32),
            transport: transport
        )
        let store = try PersistenceStore(databaseURL: nil)
        let session = AppSessionViewModel(http: client, secrets: InMemorySecretStore(), store: store)
        return (session, transport)
    }

    @Test("Editor typing never bumps composerExternalRevision, even when ghost completion arrives mid-typing")
    @MainActor
    func editorTypingAndGhostArrivalDoNotBumpExternalRevision() async throws {
        let (session, _) = try makeSession { req in
            if req.url?.path == "/local/suggestions/complete" {
                return (200, [:], Data(#"{"completion":"lo world"}"#.utf8))
            }
            return (200, [:], Data("{}".utf8))
        }
        let vm = ChatViewModel(agentId: "bot-sync-1", session: session)
        let initialRev = vm.composerExternalRevision

        // Simulate rapid keystrokes coming from UITextView.
        vm.updateComposerTextFromEditor("h")
        vm.updateComposerTextFromEditor("he")
        vm.updateComposerTextFromEditor("hel")
        #expect(vm.composerExternalRevision == initialRev)

        // Wait for async ghost completion response (Bot input suggestion).
        let clock = ContinuousClock()
        let deadline = clock.now + .seconds(3)
        while vm.ghostCompletion == nil && clock.now < deadline {
            try await Task.sleep(for: .milliseconds(10))
        }
        #expect(vm.ghostCompletion == "lo world")
        // Ghost completion arrival must NOT trigger an external text writeback to UITextView.
        #expect(vm.composerExternalRevision == initialRev)

        // User keeps typing (and even backspaces) after ghost arrived; revision stays unchanged.
        vm.updateComposerTextFromEditor("hell")
        vm.updateComposerTextFromEditor("hel")
        #expect(vm.composerText == "hel")
        #expect(vm.composerExternalRevision == initialRev)

        // Accepting ghost completion IS an external mutation and bumps composerExternalRevision.
        vm.acceptGhostCompletion()
        #expect(vm.composerText == "hello world")
        #expect(vm.composerExternalRevision == initialRev + 1)

        // Tapping a suggestion chip or clearing on send also bumps composerExternalRevision.
        vm.tapSuggestion(SuggestionChip(id: "s1", text: "Check logs", kind: "ai"))
        #expect(vm.composerText == "Check logs")
        #expect(vm.composerExternalRevision == initialRev + 2)
    }

    @Test("ComposerExternalSyncTracker blocks stale SwiftUI snapshots and honors external/caret updates and bot switches")
    @MainActor
    func externalSyncTrackerStateMachine() throws {
        let (session, _) = try makeSession { _ in (200, [:], Data("{}".utf8)) }
        let vmA = ChatViewModel(agentId: "bot-a", session: session)
        let vmB = ChatViewModel(agentId: "bot-b", session: session)

        var tracker = ComposerExternalSyncTracker(
            editorIdentity: ObjectIdentifier(vmA),
            externalTextRevision: vmA.composerExternalRevision,
            caretRequestRevision: 0
        )

        // 1. Stale SwiftUI updateUIView triggered by height/ghost/suggestion strip re-render during typing:
        let staleDuringTyping = tracker.evaluateUpdate(
            editorIdentity: ObjectIdentifier(vmA),
            externalTextRevision: vmA.composerExternalRevision,
            caretRequestRevision: 0,
            incomingText: "你",
            requestedCaretUTF16Offset: 1
        )
        #expect(staleDuringTyping.shouldReplaceText == false)
        #expect(staleDuringTyping.shouldUpdateCaret == false)

        // 2. Explicit caret + text update (e.g. insertMention in the middle of a sentence):
        vmA.composerText = "Hello @Alice world"
        let mentionAction = tracker.evaluateUpdate(
            editorIdentity: ObjectIdentifier(vmA),
            externalTextRevision: vmA.composerExternalRevision,
            caretRequestRevision: 1,
            incomingText: vmA.composerText,
            requestedCaretUTF16Offset: 13
        )
        #expect(mentionAction.shouldReplaceText == true)
        #expect(mentionAction.shouldUpdateCaret == true)
        #expect(mentionAction.targetCaretUTF16Offset == 13)

        // 3. External text update without explicit caret request (e.g. acceptGhostCompletion) moves caret to end:
        vmA.composerText = "Hello @Alice world!"
        let ghostAction = tracker.evaluateUpdate(
            editorIdentity: ObjectIdentifier(vmA),
            externalTextRevision: vmA.composerExternalRevision,
            caretRequestRevision: 1,
            incomingText: vmA.composerText,
            requestedCaretUTF16Offset: 13
        )
        #expect(ghostAction.shouldReplaceText == true)
        #expect(ghostAction.shouldUpdateCaret == true)
        #expect(ghostAction.targetCaretUTF16Offset == (vmA.composerText as NSString).length)

        // 4. Switching bots (new ChatViewModel with composerExternalRevision == 0) forces sync:
        let switchAction = tracker.evaluateUpdate(
            editorIdentity: ObjectIdentifier(vmB),
            externalTextRevision: vmB.composerExternalRevision,
            caretRequestRevision: 1,
            incomingText: vmB.composerText,
            requestedCaretUTF16Offset: 13
        )
        #expect(switchAction.shouldReplaceText == true)
        #expect(switchAction.shouldUpdateCaret == true)
        #expect(switchAction.targetCaretUTF16Offset == 0)
    }

    @Test("ComposerHighlightEngine handles @mention, /slash, email boundaries, and date slashes")
    func highlightRangesExtraction() {
        let text = "Hi @小助手 email alice@example.com date 2026/12/31 /compact end"
        let ns = text as NSString
        let ranges = ComposerHighlightEngine.highlightRanges(in: text)
        let tokens = ranges.map { ns.substring(with: $0) }
        #expect(tokens == ["@小助手", "/compact"])
    }

    @Test("safeUTF16CaretOffset never splits surrogate pairs or composed emoji clusters")
    func safeUTF16CaretBoundary() {
        let text = "👋你好👨‍👩‍👧‍👦!"
        // "👋" spans 0..<2
        #expect(ComposerHighlightEngine.safeUTF16CaretOffset(in: text, desiredUTF16Offset: 0) == 0)
        #expect(ComposerHighlightEngine.safeUTF16CaretOffset(in: text, desiredUTF16Offset: 1) == 2)
        #expect(ComposerHighlightEngine.safeUTF16CaretOffset(in: text, desiredUTF16Offset: 2) == 2)
        // "你" (2..<3), "好" (3..<4)
        #expect(ComposerHighlightEngine.safeUTF16CaretOffset(in: text, desiredUTF16Offset: 3) == 3)
        #expect(ComposerHighlightEngine.safeUTF16CaretOffset(in: text, desiredUTF16Offset: 4) == 4)
        // Family emoji spans 4..<15
        #expect(ComposerHighlightEngine.safeUTF16CaretOffset(in: text, desiredUTF16Offset: 6) == 15)
        // Clamps out-of-bounds
        #expect(ComposerHighlightEngine.safeUTF16CaretOffset(in: text, desiredUTF16Offset: 999) == (text as NSString).length)
        #expect(ComposerHighlightEngine.safeUTF16CaretOffset(in: text, desiredUTF16Offset: -3) == 0)
    }

    #if canImport(UIKit)
    @Test("UIKit UITextView in-place highlighter preserves markedTextRange and selection without resetting attributedText")
    @MainActor
    func uikitTextViewPreservesMarkedTextAndCaret() {
        let tv = UITextView()
        let baseFont = UIFont.systemFont(ofSize: 17)
        let boldFont = UIFont.systemFont(ofSize: 17, weight: .semibold)
        let textColor = UIColor.label
        let accentColor = UIColor.systemBlue

        tv.font = baseFont
        tv.textColor = textColor
        tv.typingAttributes = [.font: baseFont, .foregroundColor: textColor]
        tv.text = "2026/12/31 你好"
        tv.selectedRange = NSRange(location: 13, length: 0)

        // Plain/date text needs zero textStorage edits and must not move caret.
        let editedPlain = ComposerTextHighlighter.applyAttributesIfNeeded(
            to: tv,
            accentColor: accentColor,
            textColor: textColor,
            baseFont: baseFont,
            boldFont: boldFont
        )
        #expect(editedPlain == false)
        #expect(tv.selectedRange == NSRange(location: 13, length: 0))

        // Typing @alice updates attributes in place and keeps caret intact.
        tv.text = "Hello @alice world"
        ComposerTextSelectionHelper.setCaretIfNeeded(tv, utf16Offset: 12)
        let editedMention = ComposerTextHighlighter.applyAttributesIfNeeded(
            to: tv,
            accentColor: accentColor,
            textColor: textColor,
            baseFont: baseFont,
            boldFont: boldFont
        )
        #expect(editedMention == true)
        #expect(ComposerTextSelectionHelper.currentCaretUTF16Offset(in: tv) == 12)

        // Second pass with no changes is a no-op.
        let editedAgain = ComposerTextHighlighter.applyAttributesIfNeeded(
            to: tv,
            accentColor: accentColor,
            textColor: textColor,
            baseFont: baseFont,
            boldFont: boldFont
        )
        #expect(editedAgain == false)

        // Active IME markedText must never be interrupted by attribute application.
        tv.setMarkedText("nihao", selectedRange: NSRange(location: 5, length: 0))
        #expect(tv.markedTextRange != nil)
        let editedWhileComposing = ComposerTextHighlighter.applyAttributesIfNeeded(
            to: tv,
            accentColor: accentColor,
            textColor: textColor,
            baseFont: baseFont,
            boldFont: boldFont
        )
        #expect(editedWhileComposing == false)
        #expect(tv.markedTextRange != nil)
    }
    #endif
}
