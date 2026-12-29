import Foundation
import Testing
@testable import RokBotCore

@Suite("Mobile Suggestions Timing & Cache Contracts", .serialized)
struct MobileSuggestionsTimingTests {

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

    @Test("loadSuggestionsIfNeeded caches model response, sends locale & prefetch=false, and avoids duplicate fetch")
    @MainActor
    func cachesModelResponseAndSendsLocale() async throws {
        ChatViewModel.clearSuggestionMemoryCache()
        let (session, transport) = try makeSession { req in
            if req.url?.path == "/local/suggestions" {
                let body = """
                {
                  "enabled": true,
                  "aiEnabled": true,
                  "source": "model",
                  "agentId": "bot-sug-1",
                  "quickPhrases": [{"id": "p1", "text": "Status?"}],
                  "aiSuggestions": ["Check logs", "Run tests"],
                  "completionCandidates": ["Check deploy status"]
                }
                """
                return (200, [:], Data(body.utf8))
            }
            return (200, [:], Data("{}".utf8))
        }
        let vm = ChatViewModel(agentId: "bot-sug-1", session: session)
        await vm.loadSuggestionsIfNeeded(force: false, isPrefetch: false)

        #expect(vm.hasDisplayableAISuggestions == true)
        #expect(vm.suggestions.contains { $0.kind == "phrase" && $0.text == "Status?" })
        #expect(vm.suggestions.contains { $0.kind == "ai" && $0.text == "Check logs" })
        #expect(vm.completionCandidates == ["Check deploy status"])

        let reqs = transport.recordedRequests.filter { $0.url?.path == "/local/suggestions" }
        #expect(reqs.count == 1)
        if let bodyData = reqs.first?.httpBody,
           let obj = try JSONSerialization.jsonObject(with: bodyData) as? [String: Any] {
            #expect(obj["prefetch"] == nil || (obj["prefetch"] as? Bool) == false)
            #expect((obj["locale"] as? String)?.isEmpty == false)
        } else {
            Issue.record("Missing /local/suggestions JSON body")
        }

        // Second call hits in-memory cache (no new HTTP request)
        let vm2 = ChatViewModel(agentId: "bot-sug-1", session: session)
        await vm2.loadSuggestionsIfNeeded(force: false, isPrefetch: false)
        #expect(vm2.hasDisplayableAISuggestions == true)
        #expect(transport.recordedRequests.filter { $0.url?.path == "/local/suggestions" }.count == 1)
    }

    @Test("busy response preserves quick phrases, is never cached, and retries when refocused")
    @MainActor
    func busyResponseNotCachedAndPreservesPhrases() async throws {
        ChatViewModel.clearSuggestionMemoryCache()
        let callBox = LockedCounter()
        let (session, _) = try makeSession { req in
            if req.url?.path == "/local/suggestions" {
                let n = callBox.next()
                if n == 1 {
                    let busyBody = """
                    {
                      "enabled": true,
                      "aiEnabled": true,
                      "source": "busy",
                      "agentId": "bot-sug-busy",
                      "quickPhrases": [{"id": "p1", "text": "Keep me"}]
                    }
                    """
                    return (200, [:], Data(busyBody.utf8))
                }
                let readyBody = """
                {
                  "enabled": true,
                  "aiEnabled": true,
                  "source": "model",
                  "agentId": "bot-sug-busy",
                  "quickPhrases": [{"id": "p1", "text": "Keep me"}],
                  "aiSuggestions": ["Next step"]
                }
                """
                return (200, [:], Data(readyBody.utf8))
            }
            return (200, [:], Data("{}".utf8))
        }
        let vm = ChatViewModel(agentId: "bot-sug-busy", session: session)
        vm.suggestionSettings = SuggestionSettings(quickPhrases: [QuickPhrase(id: "p1", text: "Keep me")])
        await vm.loadSuggestionsIfNeeded(force: false, isPrefetch: false)
        // Quick phrases preserved in settings; busy was not cached; no AI chips yet.
        #expect(vm.hasDisplayableAISuggestions == false)
        #expect(vm.suggestionSettings.quickPhrases.map(\.text) == ["Keep me"])

        // Next call actually retries instead of returning a cached busy payload.
        await vm.loadSuggestionsIfNeeded(force: false, isPrefetch: false)
        #expect(vm.hasDisplayableAISuggestions == true)
        #expect(vm.suggestions.contains { $0.text == "Next step" })
    }

    @Test("dismissSuggestions only suppresses current state and sendMessage resets dismissal")
    @MainActor
    func dismissAndSendReset() async throws {
        ChatViewModel.clearSuggestionMemoryCache()
        let (session, transport) = try makeSession { req in
            if req.url?.path == "/local/suggestions" {
                let body = """
                {
                  "enabled": true,
                  "aiEnabled": true,
                  "source": "model",
                  "agentId": "bot-sug-dismiss",
                  "quickPhrases": [{"id": "p1", "text": "Ping"}],
                  "aiSuggestions": ["Deploy now"]
                }
                """
                return (200, [:], Data(body.utf8))
            }
            return (200, [:], Data("{}".utf8))
        }
        let vm = ChatViewModel(agentId: "bot-sug-dismiss", session: session)
        await vm.loadSuggestionsIfNeeded(force: false, isPrefetch: false)
        #expect(vm.hasDisplayableAISuggestions == true)

        vm.dismissSuggestions()
        #expect(vm.isSuggestionsDismissed == true)
        #expect(vm.suggestions.isEmpty)

        // Calling non-forced load while dismissed stays suppressed
        let before = transport.recordedRequests.filter { $0.url?.path == "/local/suggestions" }.count
        await vm.loadSuggestionsIfNeeded(force: false, isPrefetch: false)
        #expect(transport.recordedRequests.filter { $0.url?.path == "/local/suggestions" }.count == before)
        #expect(vm.suggestions.isEmpty)

        // Sending a new message clears dismissal immediately
        vm.composerText = "Go ahead"
        await vm.sendMessage()
        #expect(vm.isSuggestionsDismissed == false)
    }

    @Test("ChatTranscriptLayoutRules reserves invariant floating suggestions clearance and lifts jump FAB")
    func transcriptLayoutRulesInvariantClearance() {
        let dockHeight: CGFloat = 76.0
        var heights = Set<CGFloat>()
        for hasOverlay in [false, true] {
            for showActivity in [false, true] {
                let h = ChatTranscriptLayoutRules.computeTranscriptTailHeight(
                    measuredDockHeight: dockHeight,
                    isMultiSelect: false,
                    hasFloatingOverlay: hasOverlay,
                    showActivityIndicator: showActivity
                )
                heights.insert(h)
                #expect(
                    h + ChatTranscriptLayoutRules.transcriptStackBottomPaddingPt
                        == dockHeight + ChatTranscriptLayoutRules.floatingBottomClearancePt
                )
            }
        }
        #expect(heights.count == 1)

        #expect(
            ChatTranscriptLayoutRules.computeTranscriptTailHeight(
                measuredDockHeight: dockHeight,
                isMultiSelect: true,
                hasFloatingOverlay: true,
                showActivityIndicator: true
            ) == 16.0
        )

        #expect(
            ChatTranscriptLayoutRules.computeJumpFabBottomPadding(
                measuredDockHeight: dockHeight,
                hasFloatingOverlay: false
            ) == dockHeight + 12.0
        )
        #expect(
            ChatTranscriptLayoutRules.computeJumpFabBottomPadding(
                measuredDockHeight: dockHeight,
                hasFloatingOverlay: true
            ) == dockHeight + ChatTranscriptLayoutRules.floatingBottomClearancePt
        )
    }

    @Test("fallback response is never cached, refresh forwards excludeSuggestions, and tapSuggestion fills without sending")
    @MainActor
    func fallbackNotCachedRefreshAndTapFills() async throws {
        ChatViewModel.clearSuggestionMemoryCache()
        let callBox = LockedCounter()
        let (session, transport) = try makeSession { req in
            if req.url?.path == "/local/suggestions" {
                let n = callBox.next()
                if n == 1 {
                    let fb = """
                    {
                      "enabled": true,
                      "aiEnabled": true,
                      "source": "fallback",
                      "agentId": "bot-sug-fb",
                      "quickPhrases": [],
                      "aiSuggestions": ["Generic fallback"]
                    }
                    """
                    return (200, [:], Data(fb.utf8))
                }
                if n == 2 {
                    let model = """
                    {
                      "enabled": true,
                      "aiEnabled": true,
                      "source": "model",
                      "agentId": "bot-sug-fb",
                      "quickPhrases": [],
                      "aiSuggestions": ["Context aware A", "Context aware B"]
                    }
                    """
                    return (200, [:], Data(model.utf8))
                }
                let refreshed = """
                {
                  "enabled": true,
                  "aiEnabled": true,
                  "source": "model",
                  "agentId": "bot-sug-fb",
                  "quickPhrases": [],
                  "aiSuggestions": ["Refreshed C"]
                }
                """
                return (200, [:], Data(refreshed.utf8))
            }
            return (200, [:], Data("{}".utf8))
        }

        let vm = ChatViewModel(agentId: "bot-sug-fb", session: session)
        await vm.loadSuggestionsIfNeeded(force: false, isPrefetch: false)
        #expect(vm.lastSuggestionSource == "fallback")
        #expect(vm.suggestions.map(\.text) == ["Generic fallback"])

        // Second non-forced load must NOT hit cache for fallback
        await vm.loadSuggestionsIfNeeded(force: false, isPrefetch: false)
        #expect(vm.lastSuggestionSource == "model")
        #expect(vm.suggestions.map(\.text) == ["Context aware A", "Context aware B"])

        // Refresh sends refresh=true and excludeSuggestions
        await vm.loadSuggestionsIfNeeded(
            force: true,
            isPrefetch: false,
            refresh: true,
            excludeSuggestions: ["Context aware A", "Context aware B"]
        )
        #expect(vm.suggestions.map(\.text) == ["Refreshed C"])
        let reqs = transport.recordedRequests.filter { $0.url?.path == "/local/suggestions" }
        #expect(reqs.count == 3)
        if let bodyData = reqs.last?.httpBody,
           let obj = try JSONSerialization.jsonObject(with: bodyData) as? [String: Any] {
            #expect((obj["refresh"] as? Bool) == true)
            #expect((obj["excludeSuggestions"] as? [String]) == ["Context aware A", "Context aware B"])
        } else {
            Issue.record("Missing refresh payload")
        }

        // tapSuggestion only fills composerText without sending a prompt
        if let chip = vm.suggestions.first {
            vm.tapSuggestion(chip)
        }
        #expect(vm.composerText == "Refreshed C")
        let promptReqs = transport.recordedRequests.filter { $0.url?.path == "/local/prompt" }
        #expect(promptReqs.isEmpty)
    }

    @Test("ChatTranscriptLayoutRules.shouldShowJumpToBottom enforces overflow, threshold, and bottomInset")
    func shouldShowJumpToBottomRules() {
        // Content fits within viewport (+ min overflow guard)
        #expect(
            !ChatTranscriptLayoutRules.shouldShowJumpToBottom(
                contentHeight: 640,
                viewportHeight: 600,
                contentOffsetY: 0
            )
        )
        // At bottom
        #expect(
            !ChatTranscriptLayoutRules.shouldShowJumpToBottom(
                contentHeight: 1600,
                viewportHeight: 600,
                contentOffsetY: 1000
            )
        )
        // Scrolled up exactly threshold (220pt) -> still hidden
        #expect(
            !ChatTranscriptLayoutRules.shouldShowJumpToBottom(
                contentHeight: 1600,
                viewportHeight: 600,
                contentOffsetY: 780
            )
        )
        // Scrolled up past threshold (> 220pt) -> shown
        #expect(
            ChatTranscriptLayoutRules.shouldShowJumpToBottom(
                contentHeight: 1600,
                viewportHeight: 600,
                contentOffsetY: 779
            )
        )
        // bottomInset increases effective bottom distance
        #expect(
            ChatTranscriptLayoutRules.shouldShowJumpToBottom(
                contentHeight: 1600,
                viewportHeight: 600,
                contentOffsetY: 810,
                bottomInset: 40 // dist = 1600 + 40 - 600 - 810 = 230 > 220
            )
        )
        #expect(
            !ChatTranscriptLayoutRules.shouldShowJumpToBottom(
                contentHeight: 1600,
                viewportHeight: 600,
                contentOffsetY: 810,
                bottomInset: 0 // dist = 190 <= 220
            )
        )
    }
}

private final class LockedCounter: @unchecked Sendable {
    private let lock = NSLock()
    private var value = 0

    func next() -> Int {
        lock.lock()
        defer { lock.unlock() }
        value += 1
        return value
    }
}
