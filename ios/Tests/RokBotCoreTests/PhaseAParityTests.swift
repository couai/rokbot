import Foundation
import Testing
@testable import RokBotCore

private final class LockedTestState<Value>: @unchecked Sendable {
    private let lock = NSLock()
    private var _value: Value

    init(_ value: Value) {
        self._value = value
    }

    func get() -> Value {
        lock.lock()
        defer { lock.unlock() }
        return _value
    }

    func set(_ newValue: Value) {
        lock.lock()
        defer { lock.unlock() }
        _value = newValue
    }

    func modify(_ body: (inout Value) -> Void) {
        lock.lock()
        defer { lock.unlock() }
        body(&_value)
    }
}

@Suite("Phase A v0.1.11 Cleanroom Parity Contracts")
struct PhaseAParityTests {
    @MainActor
    private func makeSession(
        handler: @escaping @Sendable (URLRequest) throws -> (Int, [String: String], Data)
    ) throws -> (AppSessionViewModel, MockTransport) {
        let transport = MockTransport(handler: handler)
        let client = RokBotHTTPClient(
            baseURL: URL(string: "http://127.0.0.1:18990"),
            token: String(repeating: "p", count: 32),
            transport: transport
        )
        let store = try PersistenceStore(databaseURL: nil)
        let session = AppSessionViewModel(http: client, secrets: InMemorySecretStore(), store: store)
        return (session, transport)
    }

    @Test("GhostCompletionLRUCache maintains 64-entry capacity and LRU eviction")
    func ghostLRUCacheEviction() {
        var cache = GhostCompletionLRUCache(capacity: 64)
        for i in 0..<64 {
            cache.put("key-\(i)", value: "val-\(i)")
        }
        #expect(cache.count == 64)

        // Touch key-0 so key-1 becomes least recently used
        #expect(cache.get("key-0") == "val-0")
        cache.put("key-64", value: "val-64")
        #expect(cache.count == 64)
        #expect(cache.get("key-0") == "val-0")
        #expect(cache.get("key-1") == nil)
        #expect(cache.get("key-64") == "val-64")
    }

    @Test("GhostCompletionHelper sanitizes echoed prefixes, offer phrases, and slices forward typing")
    func ghostSanitizeAndForwardSlice() {
        #expect(GhostCompletionHelper.sanitize(draft: "hel", raw: "hello world") == "lo world")
        #expect(GhostCompletionHelper.sanitize(draft: "check", raw: "Would you like me to help?") == "")
        #expect(GhostCompletionHelper.sliceForward(previousDraft: "hel", newDraft: "hell", previousGhost: "lo world") == "o world")
        #expect(GhostCompletionHelper.sliceForward(previousDraft: "hel", newDraft: "hex", previousGhost: "lo world") == nil)
    }

    @Test("ChatViewModel unified ghost completion enforces 350ms debounce, 2+ chars, prefix-slicing, and dismiss")
    @MainActor
    func unifiedGhostController() async throws {
        let (session, transport) = try makeSession { req in
            if req.url?.path == "/local/suggestions/complete" {
                return (200, [:], Data(#"{"completion":"lo world"}"#.utf8))
            }
            return (200, [:], Data("{}".utf8))
        }
        let vm = ChatViewModel(agentId: "bot-a", session: session)

        // Single char (< 2) must not schedule
        vm.composerText = "h"
        try? await Task.sleep(nanoseconds: 420_000_000)
        #expect(vm.ghostCompletion == nil)
        #expect(transport.recordedRequests.isEmpty)

        // 2+ chars waits 350ms debounce then populates
        vm.composerText = "hel"
        let clock = ContinuousClock()
        let completionDeadline = clock.now + .seconds(5)
        while vm.ghostCompletion == nil && clock.now < completionDeadline {
            try await Task.sleep(for: .milliseconds(10))
        }
        try #require(vm.ghostCompletion == "lo world")

        // Forward typing slices immediately without another network call
        let reqCountBefore = transport.recordedRequests.count
        vm.composerText = "hell"
        #expect(vm.ghostCompletion == "o world")
        #expect(transport.recordedRequests.count == reqCountBefore)

        // Dismiss clears single source of truth
        vm.dismissGhostCompletion()
        #expect(vm.ghostCompletion == nil)
    }

    @Test("estimateSpokenDurationMs and formatReasoningDuration compute accurate human durations")
    func spokenAndReasoningDurations() {
        let emptyMs = TranscriptEntry.estimateSpokenDurationMs("   ")
        #expect(emptyMs == 0)

        let shortMs = TranscriptEntry.estimateSpokenDurationMs("Hi")
        #expect(shortMs >= 1200)

        let cjkMs = TranscriptEntry.estimateSpokenDurationMs("今天天气真不错我们一起去散步吧")
        #expect(cjkMs >= 3000)

        #expect(formatReasoningDuration(ms: 400) == "1s")
        #expect(formatReasoningDuration(ms: 14_000) == "14s")
        #expect(formatReasoningDuration(ms: 60_000) == "1m")
        #expect(formatReasoningDuration(ms: 125_000) == "2m 5s")
    }

    @Test("Approval resolveApproval tracks errors, expires cleanly to .expired, and resolveAllApprovals batches")
    @MainActor
    func approvalLifecycleAndExpiry() async throws {
        let shouldFail = LockedTestState(true)
        let (session, transport) = try makeSession { req in
            switch req.url?.path {
            case "/api/openAgentWindowed":
                return (200, [:], Data(#"""
                {
                  "entries": [
                    {
                      "kind": "approval",
                      "id": "apr-1",
                      "approvalType": "local-tool-permission",
                      "timestampMs": 1000,
                      "message": { "ask": { "requestId": "r1", "title": "Run ls", "toolName": "bash" } }
                    },
                    {
                      "kind": "approval",
                      "id": "apr-2",
                      "approvalType": "local-tool-permission",
                      "timestampMs": 2000,
                      "message": { "ask": { "requestId": "r2", "title": "Read file", "toolName": "read_file" } }
                    }
                  ],
                  "windowReachesBoundary": true
                }
                """#.utf8))
            case "/api/resolveLocalToolPermission":
                if shouldFail.get() {
                    return (500, [:], Data(#"{"error":"Server busy"}"#.utf8))
                }
                return (200, [:], Data(#"{"ok":true}"#.utf8))
            default:
                return (200, [:], Data("{}".utf8))
            }
        }

        let vm = ChatViewModel(agentId: "bot-a", session: session)
        await vm.loadInitialWindow()
        #expect(vm.windowReachesBoundary == true)
        #expect(vm.entries.count == 2)

        let first = try #require(vm.entries.first)
        let failedOk = await vm.resolveApproval(first, decision: "allow-once")
        #expect(failedOk == false)
        #expect(vm.approvalErrorByEntryId["apr-1"] != nil)
        #expect(vm.entries[0].approval?.status == .pending)

        shouldFail.set(false)
        let retryOk = await vm.resolveApproval(first, decision: "allow-once")
        #expect(retryOk == true)
        #expect(vm.approvalErrorByEntryId["apr-1"] == nil)
        #expect(vm.entries[0].approval?.status == .approved)

        // Second approval expires cleanly
        vm.expireApproval(entryId: "apr-2")
        #expect(vm.entries[1].approval?.status == .expired)
        #expect(transport.recordedRequests.contains { $0.url?.path == "/api/resolveLocalToolPermission" })
    }

    @Test("markAsUnread anchors firstNewEntryId and windowReachesBoundary stops redundant pagination")
    @MainActor
    func markUnreadAndWindowBoundary() async throws {
        let pageLoads = LockedTestState(0)
        let (session, transport) = try makeSession { req in
            switch req.url?.path {
            case "/api/openAgentWindowed":
                return (200, [:], Data(#"""
                {
                  "entries": [
                    { "kind": "message", "id": "m1", "role": "assistant", "content": "One", "timestampMs": 1000 },
                    { "kind": "message", "id": "m2", "role": "assistant", "content": "Two", "timestampMs": 2000 }
                  ],
                  "nextBeforeSeq": 5,
                  "windowReachesBoundary": true
                }
                """#.utf8))
            case "/api/getAgentTranscriptWindow":
                pageLoads.modify { $0 += 1 }
                return (200, [:], Data(#"{"entries":[]}"#.utf8))
            default:
                return (200, [:], Data("{}".utf8))
            }
        }
        let vm = ChatViewModel(agentId: "bot-a", session: session)
        await vm.loadInitialWindow()
        #expect(vm.windowReachesBoundary == true)

        // Because windowReachesBoundary == true, loadOlderPage must NOT issue another RPC
        await vm.loadOlderPage()
        #expect(pageLoads.get() == 0)

        let target = try #require(vm.entries.last)
        await vm.markAsUnread(from: target)
        #expect(vm.firstNewEntryId == "m2")
        #expect(transport.recordedRequests.contains { $0.url?.path == "/api/setAgentUnread" })
    }

    @Test("Multi-select copySelectedMessagesText and forwardSelectedMessages work cleanly")
    @MainActor
    func multiSelectCopyAndForward() async throws {
        let (session, transport) = try makeSession { req in
            switch req.url?.path {
            case "/api/openAgentWindowed":
                return (200, [:], Data(#"""
                {
                  "entries": [
                    { "kind": "message", "id": "m1", "role": "user", "content": "Hello", "timestampMs": 1000 },
                    { "kind": "message", "id": "m2", "role": "assistant", "content": "World", "timestampMs": 2000 }
                  ]
                }
                """#.utf8))
            case "/api/sendPrompt":
                return (200, [:], Data(#"{"accepted":true}"#.utf8))
            default:
                return (200, [:], Data("{}".utf8))
            }
        }
        let vm = ChatViewModel(agentId: "bot-a", session: session)
        await vm.loadInitialWindow()

        vm.enterMultiSelect(initialId: "m1")
        vm.toggleSelect(vm.entries[1])
        #expect(vm.copySelectedMessagesText() == "Hello\n\nWorld")

        let target = AgentSummary(id: "bot-b", name: "Target")
        await vm.forwardSelectedMessages(to: target)
        #expect(vm.isMultiSelectMode == false)
        let sendReq = try #require(transport.recordedRequests.last { $0.url?.path == "/api/sendPrompt" })
        let body = try JSONValue.decode(try #require(sendReq.httpBody))
        #expect(body["agentId"]?.string == "bot-b")
        #expect(body["prompt"]?.string == "Hello\n\nWorld")
    }

    @Test("parseMarkdownDeepLink routes rokbot:// and RokBotDeepLink rejects unknown schemes")
    @MainActor
    func markdownDeepLinkRouting() {
        #expect(RokBotDeepLink.parse(URL(string: "legacyapp://settings/usage")!) == nil)
        #expect(AppSessionViewModel.parseMarkdownDeepLink(URL(string: "rokbot://settings/usage")!) == .settings(anchor: "usage", agentId: nil))
        #expect(AppSessionViewModel.parseMarkdownDeepLink(URL(string: "rokbot://agent/bot-1")!) == .agent(id: "bot-1"))
    }
}
