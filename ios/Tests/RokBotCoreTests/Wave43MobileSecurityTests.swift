import Foundation
import os
import Testing
@testable import RokBotCore

private final class Wave43MockTransport: HTTPTransport, @unchecked Sendable {
    private let requests = OSAllocatedUnfairLock<[URLRequest]>(initialState: [])
    private let handler: @Sendable (URLRequest) throws -> (Int, [String: String], Data)

    init(_ handler: @escaping @Sendable (URLRequest) throws -> (Int, [String: String], Data)) {
        self.handler = handler
    }

    var recordedRequests: [URLRequest] {
        requests.withLock { $0 }
    }

    func data(for request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        requests.withLock { $0.append(request) }
        let (status, headers, data) = try handler(request)
        let resp = HTTPURLResponse(
            url: request.url!,
            statusCode: status,
            httpVersion: "HTTP/1.1",
            headerFields: headers
        )!
        return (data, resp)
    }
}

@Suite("Wave 43D: iOS Deep Link, VoiceCallEngine Origin/TLS/Bounds & URL Escaping Security")
struct Wave43MobileSecurityTests {

    @MainActor
    @Test("External deep links never auto-accept incoming calls or start mic capture; only verified UNUserNotificationCenter token authorizes auto-accept once")
    func externalDeepLinksRequireExplicitTapAndVerifiedTokenIsOneTime() async throws {
        let respondCalls = OSAllocatedUnfairLock<[String]>(initialState: [])
        let transport = Wave43MockTransport { req in
            let path = req.url?.path ?? ""
            if path == "/api/bootstrapSnapshot" {
                return (200, [:], Data(#"{"agents":[{"id":"bot-1","name":"Nova","isGroup":false}]}"#.utf8))
            }
            if path.contains("/local/voice/incoming/") && path.hasSuffix("/respond") {
                let bodyText = req.httpBody.flatMap { String(data: $0, encoding: .utf8) } ?? ""
                respondCalls.withLock { $0.append("\(path):\(bodyText)") }
                return (200, [:], Data(#"{"ok":true}"#.utf8))
            }
            if path == "/local/voice/incoming/active" {
                return (200, [:], Data(#"{"call":null}"#.utf8))
            }
            return (200, [:], Data("{}".utf8))
        }
        let client = RokBotHTTPClient(
            baseURL: URL(string: "https://paired.example.com"),
            token: "test-token",
            transport: transport
        )
        let secrets = InMemorySecretStore()
        let store = try PersistenceStore(databaseURL: nil)
        let session = AppSessionViewModel(http: client, secrets: secrets, store: store)

        // Pair via explicit confirmPendingConnect so session isPaired == true
        session.handleDeepLink(URL(string: "rokbot://connect?url=https%3A%2F%2Fpaired.example.com&token=test-token&auto=1")!)
        await session.confirmPendingConnect()
        #expect(session.isPaired == true)

        // 1. Parser must never mark autoAccept=true from URL query params
        let acceptLink = URL(string: "rokbot://agent/bot-1?incomingCallId=call-1&callAction=accept&voice=1")!
        #expect(RokBotDeepLink.parse(acceptLink) == .incomingCall(agentId: "bot-1", callId: "call-1", autoAccept: false))

        // 2. External deep link with callAction=accept & voice=1 must NOT auto-accept or start voice call
        session.handleDeepLink(acceptLink)
        try await Task.sleep(nanoseconds: 50_000_000)

        #expect(session.activeChatAgentId == "bot-1")
        #expect(session.activeIncomingCall?.callId == "call-1")
        #expect(session.activeIncomingCall?.agentId == "bot-1")
        #expect(session.isVoiceCallPresented == false)
        #expect(session.voiceCall.isCallActive == false)
        #expect(respondCalls.withLock { $0 }.isEmpty)

        // 3. External ?voice=1 deep link opens agent view + confirmation nudge without starting mic capture
        session.declineIncomingCall(try #require(session.activeIncomingCall))
        for _ in 0..<100 {
            if respondCalls.withLock({ $0.contains(where: { $0.contains("/local/voice/incoming/call-1/respond") }) }) {
                break
            }
            try await Task.sleep(nanoseconds: 20_000_000)
        }
        #expect(respondCalls.withLock { $0.contains(where: { $0.contains("/local/voice/incoming/call-1/respond") }) })
        respondCalls.withLock { $0.removeAll() }

        let voiceLink = URL(string: "rokbot://agent/bot-1?voice=1")!
        session.handleDeepLink(voiceLink)
        try await Task.sleep(nanoseconds: 30_000_000)

        #expect(session.activeChatAgentId == "bot-1")
        #expect(session.activeVoiceCallNudge?.agentId == "bot-1")
        #expect(session.isVoiceCallPresented == false)
        #expect(session.voiceCall.isCallActive == false)
        #expect(respondCalls.withLock { $0 }.isEmpty)
        session.dismissVoiceCallNudge()

        // 4. Forged or mismatched verified token must NOT auto-accept
        session.handleDeepLink(acceptLink, verifiedNotificationActionToken: "forged-token")
        let mismatchedToken = AppSessionViewModel.issueVerifiedIncomingCallAcceptToken(agentId: "bot-other", callId: "call-1")
        session.handleDeepLink(acceptLink, verifiedNotificationActionToken: mismatchedToken)
        try await Task.sleep(nanoseconds: 50_000_000)

        #expect(session.isVoiceCallPresented == false)
        #expect(respondCalls.withLock { $0 }.isEmpty)

        // 5. Valid in-process UNUserNotificationCenter token authorizes auto-accept ONCE
        let validToken = AppSessionViewModel.issueVerifiedIncomingCallAcceptToken(agentId: "bot-1", callId: "call-2")
        let notifAcceptLink = URL(string: "rokbot-local://agent/bot-1?voice=1&incomingCallId=call-2")!
        session.handleDeepLink(notifAcceptLink, verifiedNotificationActionToken: validToken)
        for _ in 0..<100 {
            if respondCalls.withLock({ !$0.isEmpty }) {
                break
            }
            try await Task.sleep(nanoseconds: 20_000_000)
        }

        #expect(session.isVoiceCallPresented == true)
        #expect(session.voiceCallAgentId == "bot-1")
        #expect(session.consumePendingIncomingCallId() == "call-2")
        #expect(respondCalls.withLock { $0 }.count == 1)
        #expect(respondCalls.withLock { $0 }.first?.contains("/local/voice/incoming/call-2/respond") == true)

        // End call and ensure replaying the exact same token is rejected
        session.endVoiceCall(showFeedbackIfTurns: false)
        respondCalls.withLock { $0.removeAll() }

        session.handleDeepLink(notifAcceptLink, verifiedNotificationActionToken: validToken)
        for _ in 0..<100 {
            if respondCalls.withLock({ !$0.isEmpty }) {
                break
            }
            try await Task.sleep(nanoseconds: 20_000_000)
        }

        #expect(session.isVoiceCallPresented == false)
        #expect(respondCalls.withLock { $0 }.isEmpty)
    }

    @Test("VoiceCallEngine.validatedWebSocketURL enforces exact origin, no HTTPS->WS downgrade, and /local/voice/realtime path")
    func voiceWebSocketURLValidation() {
        let httpsBase = URL(string: "https://voice.example.com:8443")!
        let httpLoopback = URL(string: "http://127.0.0.1:41234")!

        // Valid exact-origin & relative paths
        #expect(
            VoiceCallEngine.validatedWebSocketURL("wss://voice.example.com:8443/local/voice/realtime", baseURL: httpsBase)?.absoluteString
                == "wss://voice.example.com:8443/local/voice/realtime"
        )
        #expect(
            VoiceCallEngine.validatedWebSocketURL("/local/voice/realtime", baseURL: httpsBase)?.absoluteString
                == "wss://voice.example.com:8443/local/voice/realtime"
        )
        #expect(
            VoiceCallEngine.validatedWebSocketURL("ws://127.0.0.1:41234/local/voice/realtime", baseURL: httpLoopback)?.absoluteString
                == "ws://127.0.0.1:41234/local/voice/realtime"
        )
        #expect(
            VoiceCallEngine.validatedWebSocketURL("/local/voice/realtime", baseURL: httpLoopback)?.absoluteString
                == "ws://127.0.0.1:41234/local/voice/realtime"
        )

        // Reject downgrade, off-origin, port mismatch, userinfo, protocol-relative, and wrong path
        #expect(VoiceCallEngine.validatedWebSocketURL("ws://voice.example.com:8443/local/voice/realtime", baseURL: httpsBase) == nil)
        #expect(VoiceCallEngine.validatedWebSocketURL("http://voice.example.com:8443/local/voice/realtime", baseURL: httpsBase) == nil)
        #expect(VoiceCallEngine.validatedWebSocketURL("wss://evil.example.com:8443/local/voice/realtime", baseURL: httpsBase) == nil)
        #expect(VoiceCallEngine.validatedWebSocketURL("wss://voice.example.com/local/voice/realtime", baseURL: httpsBase) == nil)
        #expect(VoiceCallEngine.validatedWebSocketURL("wss://user:pass@voice.example.com:8443/local/voice/realtime", baseURL: httpsBase) == nil)
        #expect(VoiceCallEngine.validatedWebSocketURL("//evil.example.com/local/voice/realtime", baseURL: httpsBase) == nil)
        #expect(VoiceCallEngine.validatedWebSocketURL("wss://voice.example.com:8443/ws", baseURL: httpsBase) == nil)
        #expect(VoiceCallEngine.validatedWebSocketURL("wss://voice.example.com:8443/local/voice/realtime/../admin", baseURL: httpsBase) == nil)
        #expect(VoiceCallEngine.validatedWebSocketURL("wss://voice.example.com:8443/local/voice/realtime", baseURL: nil) == nil)
    }

    @MainActor
    @Test("VoiceCallEngine uses origin-aware non-shared URLSession whose delegate blocks cross-origin and downgrade redirects")
    func voiceWebSocketUsesOriginAwareSessionAndBlocksUnsafeRedirects() async throws {
        let baseURL = URL(string: "https://paired.example.com:8443")!
        let transport = Wave43MockTransport { req in
            if req.url?.path.contains("/voice/session") == true {
                return (
                    200,
                    [:],
                    Data(#"{"clientSecret":"sec-abc","websocketUrl":"wss://paired.example.com:8443/local/voice/realtime"}"#.utf8)
                )
            }
            return (200, [:], Data("{}".utf8))
        }
        let client = RokBotHTTPClient(baseURL: baseURL, token: "tok", transport: transport)
        let engine = VoiceCallEngine(http: client)
        engine.skipAudioPipelineForTesting = true
        engine.webSocketReceiveForTesting = { _ in
            throw CancellationError()
        }

        await engine.startCall(agentId: "bot-1")
        try await Task.sleep(nanoseconds: 20_000_000)

        let session = try #require(engine.activeWebSocketSessionForTesting)
        #expect(session !== URLSession.shared)
        #expect(session.configuration.requestCachePolicy == .reloadIgnoringLocalCacheData)
        #expect(session.configuration.waitsForConnectivity == false)

        let delegate = try #require(session.delegate as? VoiceCallWebSocketSessionDelegate)
        let sourceURL = URL(string: "wss://paired.example.com:8443/local/voice/realtime")!
        var origReq = URLRequest(url: sourceURL)
        origReq.setValue("xai-client-secret.sec-abc", forHTTPHeaderField: "Sec-WebSocket-Protocol")
        let task = session.dataTask(with: origReq)

        func redirectResult(to target: URL) -> URLRequest? {
            let resp = HTTPURLResponse(url: sourceURL, statusCode: 302, httpVersion: "HTTP/1.1", headerFields: ["Location": target.absoluteString])!
            var next = URLRequest(url: target)
            next.allHTTPHeaderFields = origReq.allHTTPHeaderFields
            let box = OSAllocatedUnfairLock<URLRequest?>(initialState: nil)
            delegate.urlSession(session, task: task, willPerformHTTPRedirection: resp, newRequest: next) { sanitized in
                box.withLock { $0 = sanitized }
            }
            return box.withLock { $0 }
        }

        // Cross-origin, downgrade, port change, and off-path redirects must all be blocked (nil)
        #expect(redirectResult(to: URL(string: "wss://evil.example.com:8443/local/voice/realtime")!) == nil)
        #expect(redirectResult(to: URL(string: "ws://paired.example.com:8443/local/voice/realtime")!) == nil)
        #expect(redirectResult(to: URL(string: "wss://paired.example.com:9443/local/voice/realtime")!) == nil)
        #expect(redirectResult(to: URL(string: "wss://paired.example.com:8443/other/path")!) == nil)

        // Exact same-origin /local/voice/realtime redirect is permitted
        let allowed = redirectResult(to: URL(string: "https://paired.example.com:8443/local/voice/realtime")!)
        #expect(allowed?.url?.absoluteString == "https://paired.example.com:8443/local/voice/realtime")

        _ = engine.stopCall(recordReceipt: false, playChimeSound: false)
    }

    @MainActor
    @Test("VoiceCallEngine bounds mp3Queue total queued bytes and updates accounting on drain and barge-in")
    func voiceMP3QueueIsBoundedByTotalBytes() {
        #expect(VoiceCallEngine.maxMP3QueueBytes == 16 * 1024 * 1024)

        let engine = VoiceCallEngine(http: RokBotHTTPClient())
        engine.maxMP3QueueBytesForTesting = 100
        engine.mp3PlaybackFactoryForTesting = { _ in true }

        // First chunk starts playback immediately (activeMP3DataForTesting != nil, queue stays empty)
        let activeChunk = Data(repeating: 0xAA, count: 40)
        engine.handleServerJSON(#"{"type":"response.audio.mp3","audio":"\#(activeChunk.base64EncodedString())"}"#)
        #expect(engine.activeMP3DataForTesting == activeChunk)
        #expect(engine.pendingMP3QueueCountForTesting == 0)
        #expect(engine.mp3QueueBytesForTesting == 0)

        // Next two 45-byte chunks (90 bytes total) fit under the 100-byte queue limit
        let q1 = Data(repeating: 0xBB, count: 45)
        let q2 = Data(repeating: 0xCC, count: 45)
        let q3Overflow = Data(repeating: 0xDD, count: 20) // 90 + 20 = 110 > 100 -> dropped

        engine.handleServerJSON(#"{"type":"response.audio.mp3","audio":"\#(q1.base64EncodedString())"}"#)
        engine.handleServerJSON(#"{"type":"response.audio.mp3","audio":"\#(q2.base64EncodedString())"}"#)
        engine.handleServerJSON(#"{"type":"response.audio.mp3","audio":"\#(q3Overflow.base64EncodedString())"}"#)

        #expect(engine.pendingMP3QueueCountForTesting == 2)
        #expect(engine.mp3QueueBytesForTesting == 90)

        // Draining q1 reduces mp3QueueBytesForTesting by 45
        engine.finishCurrentMP3ChunkForTesting()
        #expect(engine.activeMP3DataForTesting == q1)
        #expect(engine.pendingMP3QueueCountForTesting == 1)
        #expect(engine.mp3QueueBytesForTesting == 45)

        // Barge-in clears queue and resets byte accounting to 0
        engine.handleServerJSON(#"{"type":"input_audio_buffer.speech_started"}"#)
        #expect(engine.pendingMP3QueueCountForTesting == 0)
        #expect(engine.mp3QueueBytesForTesting == 0)
    }

    @Test("RokBotHTTPClient uses strict urlPathSegmentEscaped for path segments and urlQueryValueEscaped for query values")
    func strictPathSegmentAndQueryEscaping() async throws {
        // Direct helper unit assertions
        let rawSegment = "a/b?c#d&e=f%g+h\n\0i"
        let escapedSegment = RokBotHTTPClient.urlPathSegmentEscaped(rawSegment)
        #expect(escapedSegment.contains("/") == false)
        #expect(escapedSegment.contains("?") == false)
        #expect(escapedSegment.contains("#") == false)
        #expect(escapedSegment.contains("&") == false)
        #expect(escapedSegment.contains("=") == false)
        #expect(escapedSegment.contains("+") == false)
        #expect(escapedSegment.contains("\n") == false)
        #expect(escapedSegment.contains("\0") == false)
        #expect(escapedSegment == "a%2Fb%3Fc%23d%26e%3Df%25g%2Bh%0A%00i")
        #expect(RokBotHTTPClient.urlPathSegmentEscaped(".") == "%2E")
        #expect(RokBotHTTPClient.urlPathSegmentEscaped("..") == "%2E%2E")

        let rawQuery = "UTC&evil=1#frag?x/y+z%20\r\n"
        let escapedQuery = RokBotHTTPClient.urlQueryValueEscaped(rawQuery)
        #expect(escapedQuery == "UTC%26evil%3D1%23frag%3Fx%2Fy%2Bz%2520%0D%0A")

        // End-to-end RokBotHTTPClient caller verification
        let transport = Wave43MockTransport { _ in
            (200, [:], Data(#"{"ok":true,"content":"hi"}"#.utf8))
        }
        let client = RokBotHTTPClient(
            baseURL: URL(string: "https://paired.example.com"),
            token: "tok",
            transport: transport
        )

        try await client.deleteAgentSkill(agentId: "../admin?x=1", skillId: "sk/1#frag&p=2+3")
        let skillReq = try #require(transport.recordedRequests.last)
        #expect(skillReq.url?.absoluteString == "https://paired.example.com/local/agents/..%2Fadmin%3Fx%3D1/skills/sk%2F1%23frag%26p%3D2%2B3")

        try await client.deleteAgentSkill(agentId: "..", skillId: "sk-1")
        let dotdotReq = try #require(transport.recordedRequests.last)
        #expect(dotdotReq.url?.absoluteString == "https://paired.example.com/local/agents/%2E%2E/skills/sk-1")

        _ = try await client.fetchLibraryFileContent(agentId: "bot&role=admin", name: "dir/file?v=1#top")
        let fileReq = try #require(transport.recordedRequests.last)
        #expect(fileReq.url?.absoluteString == "https://paired.example.com/local/files/content?agentId=bot%26role%3Dadmin&name=dir%2Ffile%3Fv%3D1%23top")

        _ = try await client.fetchWidgetDeck(timeZone: "America/New_York&admin=1", context: "a=b+c#d")
        let widgetReq = try #require(transport.recordedRequests.last)
        #expect(widgetReq.url?.absoluteString == "https://paired.example.com/local/widget/deck?tz=America%2FNew_York%26admin%3D1&ctx=a%3Db%2Bc%23d&limit=6")
    }
}
