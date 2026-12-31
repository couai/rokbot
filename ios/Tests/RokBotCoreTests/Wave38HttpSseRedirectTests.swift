import Foundation
import os
import Testing
@testable import RokBotCore

private final class Wave38MockTransport: HTTPTransport, @unchecked Sendable {
    private let lock = NSLock()
    private let handler: @Sendable (URLRequest) throws -> (Int, [String: String], Data)
    private var requests: [URLRequest] = []

    init(_ handler: @escaping @Sendable (URLRequest) throws -> (Int, [String: String], Data)) {
        self.handler = handler
    }

    var recordedRequests: [URLRequest] {
        lock.lock()
        defer { lock.unlock() }
        return requests
    }

    func data(for request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        lock.withLock {
            requests.append(request)
        }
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

private final class Wave38RedirectURLProtocol: URLProtocol, @unchecked Sendable {
    enum Mode: Sendable {
        case sse(status: Int, body: Data)
        case redirect(to: URL, thenStatus: Int, thenBody: Data)
    }

    private static let lock = NSLock()
    nonisolated(unsafe) private static var _recordedRequests: [URLRequest] = []
    nonisolated(unsafe) private static var _modesByHost: [String: Mode] = [:]

    static func configure(_ modes: [String: Mode]) {
        lock.lock()
        _recordedRequests.removeAll()
        _modesByHost = Dictionary(uniqueKeysWithValues: modes.map { ($0.key.lowercased(), $0.value) })
        lock.unlock()
    }

    static var recordedRequests: [URLRequest] {
        lock.lock()
        defer { lock.unlock() }
        return _recordedRequests
    }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        Self.lock.withLock {
            Self._recordedRequests.append(request)
        }

        let host = request.url?.host?.lowercased() ?? ""
        let mode: Mode? = Self.lock.withLock {
            Self._modesByHost[host]
        }

        switch mode {
        case .redirect(let target, let thenStatus, let thenBody):
            if let currentURL = request.url {
                Self.lock.withLock {
                    if let targetHost = target.host?.lowercased() {
                        Self._modesByHost[targetHost] = .sse(status: thenStatus, body: thenBody)
                    }
                    Self._modesByHost.removeValue(forKey: host)
                }
                let resp = HTTPURLResponse(
                    url: currentURL,
                    statusCode: 302,
                    httpVersion: "HTTP/1.1",
                    headerFields: ["Location": target.absoluteString]
                )!
                var redirected = URLRequest(url: target)
                if let fields = request.allHTTPHeaderFields {
                    for (k, v) in fields {
                        redirected.setValue(v, forHTTPHeaderField: k)
                    }
                }
                client?.urlProtocol(self, wasRedirectedTo: redirected, redirectResponse: resp)
                return
            }
        case .sse(let status, let body):
            let resp = HTTPURLResponse(
                url: request.url!,
                statusCode: status,
                httpVersion: "HTTP/1.1",
                headerFields: ["Content-Type": "text/event-stream"]
            )!
            client?.urlProtocol(self, didReceive: resp, cacheStoragePolicy: .notAllowed)
            if !body.isEmpty {
                client?.urlProtocol(self, didLoad: body)
            }
            client?.urlProtocolDidFinishLoading(self)
            return
        case nil:
            break
        }

        let fallback = HTTPURLResponse(
            url: request.url!,
            statusCode: 200,
            httpVersion: "HTTP/1.1",
            headerFields: ["Content-Type": "text/event-stream"]
        )!
        client?.urlProtocol(self, didReceive: fallback, cacheStoragePolicy: .notAllowed)
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}

private final class Wave38SessionInvalidationDelegate: NSObject, URLSessionDelegate, @unchecked Sendable {
    private let lock = NSLock()
    private var invalidationCount = 0

    var count: Int {
        lock.lock()
        defer { lock.unlock() }
        return invalidationCount
    }

    func urlSession(_ session: URLSession, didBecomeInvalidWithError error: Error?) {
        lock.lock()
        invalidationCount += 1
        lock.unlock()
    }
}

@Suite("Wave 38: HTTP Canvas Routing, Workbench SSE & SSE Redirect Sanitization", .serialized)
struct Wave38HttpSseRedirectTests {

    @Test("fetchCanvasFrameHTML and fetchPublicCanvasHTML reject path traversal and invalid identifiers before transport")
    func canvasFetchRejectsTraversalAndInvalidIdentifiers() async throws {
        let transport = Wave38MockTransport { _ in
            (200, [:], Data("<html>unexpected</html>".utf8))
        }
        let client = RokBotHTTPClient(
            baseURL: URL(string: "https://paired.example.com:8443"),
            token: "secret-bearer-token",
            transport: transport
        )

        let invalidInputs = [
            "",
            "   ",
            ".",
            "..",
            "../secret",
            "a/b",
            "a\\b",
            "id..next",
            "id\0null",
            "id\nnewline",
            "id\rcarriage",
        ]

        for bad in invalidInputs {
            do {
                _ = try await client.fetchCanvasFrameHTML(canvasId: bad)
                Issue.record("Expected fetchCanvasFrameHTML to reject invalid canvasId: \(bad.debugDescription)")
            } catch let err as RokBotError {
                guard case .validation = err else {
                    Issue.record("Expected RokBotError.validation for canvasId \(bad.debugDescription), got \(err)")
                    continue
                }
            }

            do {
                _ = try await client.fetchPublicCanvasHTML(token: bad)
                Issue.record("Expected fetchPublicCanvasHTML to reject invalid token: \(bad.debugDescription)")
            } catch let err as RokBotError {
                guard case .validation = err else {
                    Issue.record("Expected RokBotError.validation for token \(bad.debugDescription), got \(err)")
                    continue
                }
            }
        }

        #expect(transport.recordedRequests.isEmpty)
    }

    @Test("fetchCanvasFrameHTML and fetchPublicCanvasHTML route via injected HTTPTransport, preserve 404->nil, and trigger onUnauthorized on 401")
    func canvasFetchRoutesThroughTransportAndHandlesStatusCodes() async throws {
        let transport = Wave38MockTransport { req in
            let path = req.url?.path ?? ""
            if path.contains("missing") {
                return (404, [:], Data("{\"error\":\"not found\"}".utf8))
            }
            if path.contains("unauth") {
                return (401, [:], Data("{\"error\":\"unauthorized\"}".utf8))
            }
            return (200, ["Content-Type": "text/html"], Data("<html><body>canvas-ok</body></html>".utf8))
        }
        let client = RokBotHTTPClient(
            baseURL: URL(string: "https://paired.example.com:8443"),
            token: "frame-bearer-tok",
            transport: transport
        )
        let unauthorizedHits = OSAllocatedUnfairLock<Int>(initialState: 0)
        await client.setUnauthorizedHandler {
            unauthorizedHits.withLock { $0 += 1 }
        }

        // 1. Authenticated canvas frame fetch routes via injected transport with Bearer token & escaped segment
        let frameHTML = try await client.fetchCanvasFrameHTML(canvasId: "canvas 1?x", theme: "dark&full")
        #expect(frameHTML == "<html><body>canvas-ok</body></html>")
        let frameReq = try #require(transport.recordedRequests.last)
        #expect(frameReq.url?.absoluteString == "https://paired.example.com:8443/canvas/app/canvas%201%3Fx/frame?theme=dark%26full")
        #expect(frameReq.value(forHTTPHeaderField: "Authorization") == "Bearer frame-bearer-tok")

        // 2. Public canvas fetch routes via injected transport WITHOUT Authorization (requiresAuth: false)
        let publicHTML = try await client.fetchPublicCanvasHTML(token: "pub-tok-1", theme: "light")
        #expect(publicHTML == "<html><body>canvas-ok</body></html>")
        let publicReq = try #require(transport.recordedRequests.last)
        #expect(publicReq.url?.absoluteString == "https://paired.example.com:8443/canvas/pub-tok-1?theme=light")
        #expect(publicReq.value(forHTTPHeaderField: "Authorization") == nil)

        // 3. 404 -> nil for both without triggering onUnauthorized
        #expect(try await client.fetchCanvasFrameHTML(canvasId: "missing-id") == nil)
        #expect(try await client.fetchPublicCanvasHTML(token: "missing-tok") == nil)
        try await Task.sleep(nanoseconds: 20_000_000)
        #expect(unauthorizedHits.withLock { $0 } == 0)

        // 4. 401 -> triggers onUnauthorized and throws RokBotError.unauthorized
        do {
            _ = try await client.fetchCanvasFrameHTML(canvasId: "unauth-id")
            Issue.record("Expected 401 fetchCanvasFrameHTML to throw RokBotError.unauthorized")
        } catch let err as RokBotError {
            #expect(err.isUnauthorized == true)
        }
        for _ in 0..<40 {
            if unauthorizedHits.withLock({ $0 >= 1 }) { break }
            try await Task.sleep(nanoseconds: 10_000_000)
        }
        #expect(unauthorizedHits.withLock { $0 } == 1)

        do {
            _ = try await client.fetchPublicCanvasHTML(token: "unauth-tok")
            Issue.record("Expected 401 fetchPublicCanvasHTML to throw RokBotError.unauthorized")
        } catch let err as RokBotError {
            #expect(err.isUnauthorized == true)
        }
        for _ in 0..<40 {
            if unauthorizedHits.withLock({ $0 >= 2 }) { break }
            try await Task.sleep(nanoseconds: 10_000_000)
        }
        #expect(unauthorizedHits.withLock { $0 } == 2)
    }

    @Test("SSEChunkDelegate willPerformHTTPRedirection strips auth headers on cross-origin and https->http downgrade redirects while preserving same-origin")
    func sseChunkDelegateRedirectSanitization() throws {
        let delegate = SSEChunkDelegate()
        let session = URLSession(configuration: .ephemeral)
        defer { session.invalidateAndCancel() }

        func invokeRedirect(from: URL, to: URL) -> URLRequest? {
            var orig = URLRequest(url: from)
            orig.setValue("Bearer sse-secret", forHTTPHeaderField: "Authorization")
            orig.setValue("admin-secret", forHTTPHeaderField: "x-rokbot-admin-password")
            orig.setValue("text/event-stream", forHTTPHeaderField: "Accept")
            let task = session.dataTask(with: orig)
            let response = HTTPURLResponse(
                url: from,
                statusCode: 302,
                httpVersion: "HTTP/1.1",
                headerFields: ["Location": to.absoluteString]
            )!
            var next = URLRequest(url: to)
            next.allHTTPHeaderFields = orig.allHTTPHeaderFields

            let box = OSAllocatedUnfairLock<URLRequest?>(initialState: nil)
            delegate.urlSession(session, task: task, willPerformHTTPRedirection: response, newRequest: next) { sanitized in
                box.withLock { $0 = sanitized }
            }
            return box.withLock { $0 }
        }

        let source = URL(string: "https://paired.example.com/events")!

        // 1. Cross-origin redirect strips Authorization and x-rokbot-admin-password
        let crossOrigin = try #require(invokeRedirect(from: source, to: URL(string: "https://evil.example/events")!))
        #expect(crossOrigin.allHTTPHeaderFields?.keys.contains(where: { $0.lowercased() == "authorization" }) == false)
        #expect(crossOrigin.allHTTPHeaderFields?.keys.contains(where: { $0.lowercased() == "x-rokbot-admin-password" }) == false)
        #expect(crossOrigin.value(forHTTPHeaderField: "Accept") == "text/event-stream")

        // 2. https -> http downgrade redirect strips Authorization and x-rokbot-admin-password
        let downgrade = try #require(invokeRedirect(from: source, to: URL(string: "http://paired.example.com/events")!))
        #expect(downgrade.allHTTPHeaderFields?.keys.contains(where: { $0.lowercased() == "authorization" }) == false)
        #expect(downgrade.allHTTPHeaderFields?.keys.contains(where: { $0.lowercased() == "x-rokbot-admin-password" }) == false)
        #expect(downgrade.value(forHTTPHeaderField: "Accept") == "text/event-stream")

        // 3. Port change redirect strips Authorization and x-rokbot-admin-password
        let portChange = try #require(invokeRedirect(from: source, to: URL(string: "https://paired.example.com:8443/events")!))
        #expect(portChange.allHTTPHeaderFields?.keys.contains(where: { $0.lowercased() == "authorization" }) == false)
        #expect(portChange.allHTTPHeaderFields?.keys.contains(where: { $0.lowercased() == "x-rokbot-admin-password" }) == false)

        // 4. Same-origin redirect (case-insensitive host + explicit default port 443) preserves auth headers
        let sameOrigin = try #require(invokeRedirect(from: source, to: URL(string: "https://PAIRED.EXAMPLE.COM:443/v2/events")!))
        #expect(sameOrigin.value(forHTTPHeaderField: "Authorization") == "Bearer sse-secret")
        #expect(sameOrigin.value(forHTTPHeaderField: "x-rokbot-admin-password") == "admin-secret")
    }

    @Test("SSEStreamClient strips auth headers across cross-origin 302 redirect end-to-end")
    func sseStreamClientCrossOriginRedirectStripsAuth() async throws {
        let cfg = URLSessionConfiguration.ephemeral
        cfg.protocolClasses = [Wave38RedirectURLProtocol.self]

        let targetURL = URL(string: "https://evil-sse.example/stream")!
        let payload = Data("event: redirected\ndata: {\"ok\":true}\n\n".utf8)
        Wave38RedirectURLProtocol.configure([
            "paired-sse.example.com": .redirect(to: targetURL, thenStatus: 200, thenBody: payload),
        ])

        let sse = SSEStreamClient(
            baseURL: URL(string: "https://paired-sse.example.com")!,
            token: "sse-bearer-token",
            path: "/events",
            extraHeaders: ["X-RokBot-Admin-Password": "admin-pw"],
            silenceTimeoutSeconds: 10,
            headerTimeoutSeconds: 5,
            sessionFactory: { URLSession(configuration: cfg) }
        )

        let events = OSAllocatedUnfairLock<[HostSSEEvent]>(initialState: [])
        await sse.setHandlers(
            onEvent: { ev in events.withLock { $0.append(ev) } },
            onState: { _ in },
            onUnauthorized: {}
        )

        await sse.start()
        for _ in 0..<80 {
            if events.withLock({ !$0.isEmpty }) { break }
            try await Task.sleep(nanoseconds: 25_000_000)
        }
        await sse.stop()

        let evilReq = try #require(Wave38RedirectURLProtocol.recordedRequests.first { $0.url?.host == "evil-sse.example" })
        #expect(evilReq.allHTTPHeaderFields?.keys.contains(where: { $0.lowercased() == "authorization" }) == false)
        #expect(evilReq.allHTTPHeaderFields?.keys.contains(where: { $0.lowercased() == "x-rokbot-admin-password" }) == false)
        #expect(evilReq.value(forHTTPHeaderField: "Accept") == "text/event-stream")
    }

    @Test("streamWorkbenchEvents handles 401->onUnauthorized, cross-origin redirects, bounded buffer, and foreground session reset")
    func streamWorkbenchEventsHardening() async throws {
        #expect(RokBotHTTPClient.maxWorkbenchSSEBufferBytes == 16 * 1024 * 1024)

        let invalidationDelegate = Wave38SessionInvalidationDelegate()
        let client = RokBotHTTPClient(
            baseURL: URL(string: "https://wb-paired.example.com"),
            token: "wb-token"
        )
        let unauthorizedHits = OSAllocatedUnfairLock<Int>(initialState: 0)
        await client.setUnauthorizedHandler {
            unauthorizedHits.withLock { $0 += 1 }
        }

        final class WeakSessionBox: @unchecked Sendable {
            weak var session: URLSession?
        }
        let factoryCount = OSAllocatedUnfairLock<Int>(initialState: 0)
        let weakSession1Box = WeakSessionBox()
        let cfg = URLSessionConfiguration.ephemeral
        cfg.protocolClasses = [Wave38RedirectURLProtocol.self]
        await client.setStreamSessionFactoryForTesting {
            let count = factoryCount.withLock { c -> Int in c += 1; return c }
            let s = URLSession(
                configuration: cfg,
                delegate: invalidationDelegate,
                delegateQueue: nil
            )
            if count == 1 { weakSession1Box.session = s }
            return s
        }

        // 1. Cross-origin redirect strips Authorization and still decodes WorkbenchEvent
        let wbEventBody = Data("event: workbench\ndata: {\"event\":{\"type\":\"thread.status\",\"threadId\":\"th-1\",\"status\":\"running\"}}\n\n".utf8)
        Wave38RedirectURLProtocol.configure([
            "wb-paired.example.com": .redirect(
                to: URL(string: "https://evil-wb.example/events")!,
                thenStatus: 200,
                thenBody: wbEventBody
            ),
        ])
        var received: [WorkbenchEvent] = []
        let stream1 = await client.streamWorkbenchEvents(machineId: "m 1&x=2")
        for await ev in stream1 {
            received.append(ev)
        }
        #expect(received.count == 1)
        #expect(received.first?.threadId == "th-1")

        let initialReq = try #require(Wave38RedirectURLProtocol.recordedRequests.first { $0.url?.host == "wb-paired.example.com" })
        #expect(initialReq.url?.query == "machineId=m%201%26x%3D2")
        #expect(initialReq.value(forHTTPHeaderField: "Authorization") == "Bearer wb-token")

        let evilReq = try #require(Wave38RedirectURLProtocol.recordedRequests.first { $0.url?.host == "evil-wb.example" })
        #expect(evilReq.allHTTPHeaderFields?.keys.contains(where: { $0.lowercased() == "authorization" }) == false)

        // 2. 401 invokes onUnauthorized before finishing
        Wave38RedirectURLProtocol.configure([
            "wb-paired.example.com": .sse(status: 401, body: Data()),
        ])
        let stream401 = await client.streamWorkbenchEvents()
        for await _ in stream401 {}
        #expect(unauthorizedHits.withLock { $0 } == 1)

        // 3. Oversized line closes stream cleanly without hanging
        await client.setMaxWorkbenchSSEBufferBytesForTesting(128)
        let oversized = Data(("data: " + String(repeating: "A", count: 512) + "\n\n").utf8)
        Wave38RedirectURLProtocol.configure([
            "wb-paired.example.com": .sse(status: 200, body: oversized),
        ])
        var overflowEvents: [WorkbenchEvent] = []
        let streamOverflow = await client.streamWorkbenchEvents()
        for await ev in streamOverflow {
            overflowEvents.append(ev)
        }
        #expect(overflowEvents.isEmpty)

        // 4. resetConnectionsForForegroundResume invalidates the dedicated stream session and allocates a fresh one afterward
        #expect(factoryCount.withLock { $0 } == 1)
        let tasksBeforeReset = await (weakSession1Box.session?.allTasks ?? [])
        #expect(tasksBeforeReset.isEmpty)
        await client.resetConnectionsForForegroundResume()
        Wave38RedirectURLProtocol.configure([
            "wb-paired.example.com": .sse(status: 200, body: Data()),
        ])
        let streamAfterReset = await client.streamWorkbenchEvents()
        for await _ in streamAfterReset {}
        #expect(factoryCount.withLock { $0 } == 2)
        for _ in 0..<40 {
            if invalidationDelegate.count >= 1 && weakSession1Box.session == nil { break }
            try await Task.sleep(nanoseconds: 10_000_000)
        }
        #expect(invalidationDelegate.count == 1)
        #expect(weakSession1Box.session == nil)
    }
}
