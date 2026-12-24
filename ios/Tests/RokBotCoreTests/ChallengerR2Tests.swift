import Foundation
import Testing
@testable import RokBotCore

@Suite("Challenger R2 iOS Probes")
struct ChallengerR2Tests {
    @Test("Probe 5 (iOS): MermaidDiagramParser handles empty, comments, unclosed brackets, malformed arrows, and multi-line labels without crashing")
    func adversarialMermaidInputs() {
        let empty = MermaidDiagramParser.parse("")
        #expect(empty.nodes.isEmpty)
        #expect(empty.edges.isEmpty)

        let commentsOnly = MermaidDiagramParser.parse("%% comment 1\n   %% comment 2\n")
        #expect(commentsOnly.nodes.isEmpty)
        #expect(commentsOnly.edges.isEmpty)

        let unclosedBrackets = """
        flowchart TD
            A[Unclosed label --> B((Missing close
            C{Unclosed diamond
            D[(Unclosed db
            E][
        """
        let unclosedGraph = MermaidDiagramParser.parse(unclosedBrackets)
        #expect(unclosedGraph.kind == .flowchart)

        let malformedArrows = """
        flowchart LR
            A -->
            --> B
            A -.->
            A ---
            A -->|unclosed label B
            A --  --> B
            A -. missingArrow
            A ==> B
        """
        let malformedGraph = MermaidDiagramParser.parse(malformedArrows)
        #expect(malformedGraph.kind == .flowchart)
        #expect(malformedGraph.edges.contains { $0.fromId == "A" && $0.toId == "B" })

        let multiLineAndSpecial = """
        flowchart TD
            A["Multi<br/>Line"] -->|ok| B[Next]
            A[Line 1
            Line 2] --> C[End]
            C --> C
        """
        let multiGraph = MermaidDiagramParser.parse(multiLineAndSpecial)
        #expect(multiGraph.nodes.contains { $0.id == "C" })
        #expect(multiGraph.edges.contains { $0.fromId == "C" && $0.toId == "C" })

        let malformedSequence = """
        sequenceDiagram
            participant U as User
            U->> : Missing target
            ->>H: Missing source
            U->>H: Valid: with: colons
        """
        let seqGraph = MermaidDiagramParser.parse(malformedSequence)
        #expect(seqGraph.kind == .sequence)
        #expect(seqGraph.edges.count == 1)
        #expect(seqGraph.edges[0].label == "Valid: with: colons")
    }

    @Test("Probe 3 (iOS): AppSessionViewModel suppresses voice-call-nudge when active call matches agentId or callId across all active call states")
    @MainActor
    func voiceCallNudgeActiveCallDedupe() async throws {
        let transport = MockTransport { _ in (200, [:], Data("{}".utf8)) }
        let client = RokBotHTTPClient(
            baseURL: URL(string: "http://127.0.0.1:18990"),
            token: String(repeating: "x", count: 32),
            transport: transport
        )
        let store = try PersistenceStore(databaseURL: nil)
        let session = AppSessionViewModel(http: client, secrets: InMemorySecretStore(), store: store)
        session.setPairedForTesting(true)

        for activeState in [VoiceCallState.connecting, .listening, .userSpeaking, .botSpeaking] {
            session.voiceCall.setCallIdentityForTesting(agentId: "bot-a", callId: "call-1", state: activeState)
            await session.handleMainSSE(HostSSEEvent(
                id: "e1",
                channel: "voice-call-nudge",
                payload: .object(["agentId": .string("bot-a"), "callId": .string("call-2")]),
                rawData: "{}"
            ))
            #expect(session.activeVoiceCallNudge == nil)

            await session.handleMainSSE(HostSSEEvent(
                id: "e2",
                channel: "voice-call-nudge",
                payload: .object(["agentId": .string("bot-b"), "callId": .string("call-1")]),
                rawData: "{}"
            ))
            #expect(session.activeVoiceCallNudge == nil)
        }

        // Ended state allows nudge again
        session.voiceCall.setCallIdentityForTesting(agentId: "bot-a", callId: "call-1", state: .ended)
        await session.handleMainSSE(HostSSEEvent(
            id: "e3",
            channel: "voice-call-nudge",
            payload: .object(["agentId": .string("bot-a"), "callId": .string("call-9")]),
            rawData: "{}"
        ))
        #expect(session.activeVoiceCallNudge?.agentId == "bot-a")
    }
}
