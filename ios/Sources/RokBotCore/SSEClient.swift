import Foundation
import os

// MARK: - SSE Frame & Parser (API_CONTRACT §7)

public struct SSEFrame: Sendable, Equatable {
    public var id: String?
    public var event: String?
    public var data: String
    public var retryMs: Int?

    public init(id: String? = nil, event: String? = nil, data: String, retryMs: Int? = nil) {
        self.id = id
        self.event = event
        self.data = data
        self.retryMs = retryMs
    }
}

/// Incremental SSE wire parser. Handles CRLF/LF, comment keepalives (`:ping`, `: heartbeat`),
/// multi-line `data:`, `id:`, `event:`, `retry:`, and EOF flush.
public struct SSELineParser: Sendable {
    private var currentId: String?
    private var currentEvent: String?
    private var dataLines: [String] = []
    private var pendingRetryMs: Int?

    public init() {}

    /// Feeds one line (without trailing newline) and returns a completed frame on blank line.
    public mutating func feed(line rawLine: String) -> SSEFrame? {
        let line = rawLine.hasSuffix("\r") ? String(rawLine.dropLast()) : rawLine
        if line.isEmpty {
            return flush()
        }
        if line.hasPrefix(":") {
            // Comment / heartbeat line — resets silence watchdog at stream level.
            return nil
        }

        let field: String
        let value: String
        if let colonIdx = line.firstIndex(of: ":") {
            field = String(line[..<colonIdx])
            let after = line.index(after: colonIdx)
            if after < line.endIndex && line[after] == " " {
                value = String(line[line.index(after: after)...])
            } else {
                value = String(line[after...])
            }
        } else {
            field = line
            value = ""
        }

        switch field {
        case "id":
            if !value.contains("\0") {
                currentId = value
            }
        case "event":
            currentEvent = value
        case "data":
            dataLines.append(value)
        case "retry":
            if let ms = Int(value), ms >= 0 {
                pendingRetryMs = ms
            }
        default:
            break
        }
        return nil
    }

    /// Flushes any accumulated frame (called on blank line or EOF).
    public mutating func flush() -> SSEFrame? {
        guard !dataLines.isEmpty || pendingRetryMs != nil else {
            currentEvent = nil
            return nil
        }
        let frame: SSEFrame?
        if dataLines.isEmpty {
            // Pure retry directive without data: still surface retryMs so caller updates backoff.
            frame = SSEFrame(id: currentId, event: currentEvent, data: "", retryMs: pendingRetryMs)
        } else {
            frame = SSEFrame(
                id: currentId,
                event: currentEvent,
                data: dataLines.joined(separator: "\n"),
                retryMs: pendingRetryMs
            )
        }
        currentEvent = nil
        dataLines.removeAll(keepingCapacity: true)
        pendingRetryMs = nil
        return frame
    }
}

public struct SSEBackoffPolicy: Sendable {
    public var baseDelaySeconds: Double
    public var maxDelaySeconds: Double = 30.0
    public var healthyResetSeconds: Double = 60.0

    public init(baseDelaySeconds: Double = 1.0) {
        self.baseDelaySeconds = max(0.1, baseDelaySeconds)
    }

    /// Exponential backoff with full jitter (`API_CONTRACT` §7.1):
    /// `random(0, min(maxDelay, base * 2^attempt))`.
    public func delaySeconds(forAttempt attempt: Int, randomFraction: Double = Double.random(in: 0...1)) -> Double {
        let clampedAttempt = max(0, min(attempt, 10))
        let exp = min(maxDelaySeconds, baseDelaySeconds * pow(2.0, Double(clampedAttempt)))
        let fraction = max(0.0, min(1.0, randomFraction))
        return exp * fraction
    }
}

// MARK: - SSE Event Envelope

public enum SSEConnectionState: String, Sendable, Equatable {
    case disconnected
    case connecting
    case connected
    case paused
}

public struct HostSSEEvent: Sendable {
    public var id: String?
    public var event: String?
    public var channel: String?
    public var payload: JSONValue
    public var rawData: String
}

// MARK: - AsyncBytes SSE Stream Client

public actor SSEStreamClient {
    public typealias EventHandler = @Sendable (HostSSEEvent) async -> Void
    public typealias StateHandler = @Sendable (SSEConnectionState) async -> Void
    public typealias UnauthorizedHandler = @Sendable () async -> Void

    public static let defaultHeaderTimeoutSeconds: TimeInterval = 8
    public static let defaultMaxLineBufferBytes: Int = 4 * 1024 * 1024
    private let sessionLock: OSAllocatedUnfairLock<URLSession?>
    private let ownsSession: Bool
    private let makeSession: @Sendable () -> URLSession
    private let maxLineBufferBytes: Int
    public nonisolated let headerTimeoutSeconds: TimeInterval
    private var baseURL: URL
    private var token: String
    private let path: String
    private var extraHeaders: [String: String]
    private var lastEventId: String?
    private var backoff: SSEBackoffPolicy
    private var isPaused: Bool = false
    private var isRunning: Bool = false
    private var isConnectedNow: Bool = false
    private var lastActivityDate: Date?
    private var streamGeneration: UInt64 = 0
    private var streamTask: Task<Void, Never>?
    private var onEvent: EventHandler?
    private var onState: StateHandler?
    private var onUnauthorized: UnauthorizedHandler?

    /// Keepalive timeout per `API_CONTRACT` §7.1 (45s silence = dead connection).
    private let silenceTimeoutSeconds: TimeInterval
    private let frameDecoder = JSONDecoder()

    private static func makeDefaultSession() -> URLSession {
        let cfg = URLSessionConfiguration.default
        cfg.timeoutIntervalForRequest = 50
        cfg.timeoutIntervalForResource = 0
        cfg.requestCachePolicy = .reloadIgnoringLocalCacheData
        cfg.httpShouldSetCookies = false
        cfg.httpCookieAcceptPolicy = .never
        cfg.waitsForConnectivity = false
        return URLSession(
            configuration: cfg,
            delegate: RedirectSanitizingSessionDelegate.shared,
            delegateQueue: nil
        )
    }

    public init(
        baseURL: URL,
        token: String,
        path: String,
        extraHeaders: [String: String] = [:],
        initialLastEventId: String? = nil,
        silenceTimeoutSeconds: TimeInterval = 45,
        headerTimeoutSeconds: TimeInterval = SSEStreamClient.defaultHeaderTimeoutSeconds,
        session: URLSession? = nil
    ) {
        self.baseURL = baseURL
        self.token = token
        self.path = path
        self.extraHeaders = extraHeaders
        self.lastEventId = initialLastEventId
        self.backoff = SSEBackoffPolicy(baseDelaySeconds: 1.0)
        self.silenceTimeoutSeconds = silenceTimeoutSeconds
        self.headerTimeoutSeconds = headerTimeoutSeconds
        self.maxLineBufferBytes = Self.defaultMaxLineBufferBytes
        self.makeSession = Self.makeDefaultSession
        if let session {
            self.sessionLock = OSAllocatedUnfairLock(initialState: session)
            self.ownsSession = false
        } else {
            self.sessionLock = OSAllocatedUnfairLock(initialState: Self.makeDefaultSession())
            self.ownsSession = true
        }
    }

    package init(
        baseURL: URL,
        token: String,
        path: String,
        extraHeaders: [String: String] = [:],
        initialLastEventId: String? = nil,
        silenceTimeoutSeconds: TimeInterval = 45,
        headerTimeoutSeconds: TimeInterval = SSEStreamClient.defaultHeaderTimeoutSeconds,
        maxLineBufferBytes: Int = SSEStreamClient.defaultMaxLineBufferBytes,
        sessionFactory: (@Sendable () -> URLSession)? = nil,
        session: URLSession? = nil
    ) {
        self.baseURL = baseURL
        self.token = token
        self.path = path
        self.extraHeaders = extraHeaders
        self.lastEventId = initialLastEventId
        self.backoff = SSEBackoffPolicy(baseDelaySeconds: 1.0)
        self.silenceTimeoutSeconds = silenceTimeoutSeconds
        self.headerTimeoutSeconds = headerTimeoutSeconds
        self.maxLineBufferBytes = max(1, maxLineBufferBytes)
        let factory = sessionFactory ?? Self.makeDefaultSession
        self.makeSession = factory
        if let session {
            self.sessionLock = OSAllocatedUnfairLock(initialState: session)
            self.ownsSession = false
        } else {
            self.sessionLock = OSAllocatedUnfairLock(initialState: factory())
            self.ownsSession = true
        }
    }

    deinit {
        if ownsSession {
            let old = sessionLock.withLock { current -> URLSession? in
                let prev = current
                current = nil
                return prev
            }
            old?.invalidateAndCancel()
        }
    }

    private func currentOrCreateSession() -> URLSession {
        if let existing = sessionLock.withLock({ $0 }) {
            return existing
        }
        let fresh = makeSession()
        sessionLock.withLock { $0 = fresh }
        return fresh
    }

    private func invalidateOwnedSession() {
        guard ownsSession else { return }
        let old = sessionLock.withLock { current -> URLSession? in
            let prev = current
            current = nil
            return prev
        }
        old?.invalidateAndCancel()
    }

    private func rebuildSessionIfOwned() {
        guard ownsSession else { return }
        let fresh = makeSession()
        let old = sessionLock.withLock { current -> URLSession? in
            let prev = current
            current = fresh
            return prev
        }
        old?.invalidateAndCancel()
    }

    public func setHandlers(
        onEvent: @escaping EventHandler,
        onState: @escaping StateHandler,
        onUnauthorized: @escaping UnauthorizedHandler
    ) {
        self.onEvent = onEvent
        self.onState = onState
        self.onUnauthorized = onUnauthorized
    }

    public func updateCredentials(baseURL: URL, token: String) {
        self.baseURL = baseURL
        self.token = token
    }

    public func setExtraHeaders(_ headers: [String: String], reconnect: Bool = false) {
        self.extraHeaders = headers
        if reconnect && isRunning && !isPaused {
            reconnectNow()
        }
    }

    public func start() {
        guard !isRunning else { return }
        isRunning = true
        isPaused = false
        launchLoop()
    }

    public func stop() {
        isRunning = false
        isConnectedNow = false
        streamGeneration &+= 1
        let gen = streamGeneration
        streamTask?.cancel()
        streamTask = nil
        invalidateOwnedSession()
        let handler = onState
        Task { [weak self] in
            guard await self?.isCurrentGeneration(gen) == true else { return }
            await handler?(.disconnected)
        }
    }

    public func pause() {
        isPaused = true
        isConnectedNow = false
        streamGeneration &+= 1
        let gen = streamGeneration
        streamTask?.cancel()
        streamTask = nil
        let handler = onState
        Task { [weak self] in
            guard await self?.isCurrentGeneration(gen) == true else { return }
            await handler?(.paused)
        }
    }

    public func isStale(maxIdleSeconds: TimeInterval = 20, now: Date = Date()) -> Bool {
        guard isConnectedNow, let lastActivityDate else { return true }
        return now.timeIntervalSince(lastActivityDate) >= maxIdleSeconds
    }

    public func resume(resetSession: Bool = false) {
        if resetSession {
            rebuildSessionIfOwned()
        }
        guard isRunning else {
            start()
            return
        }
        isPaused = false
        reconnectNow()
    }

    public func reconnectNow() {
        guard isRunning, !isPaused else { return }
        streamGeneration &+= 1
        streamTask?.cancel()
        streamTask = nil
        launchLoop()
    }

    public func currentLastEventId() -> String? {
        lastEventId
    }

    public func isCurrentGeneration(_ gen: UInt64) -> Bool {
        streamGeneration == gen
    }

    package var isPausedForTesting: Bool {
        isPaused
    }

    package var isRunningForTesting: Bool {
        isRunning
    }

    package var baseURLForTesting: URL {
        baseURL
    }

    private func emitState(_ state: SSEConnectionState, for gen: UInt64) async {
        guard streamGeneration == gen else { return }
        await onState?(state)
    }

    private func launchLoop() {
        let gen = streamGeneration
        streamTask = Task { [weak self] in
            await self?.runLoop(generation: gen)
        }
    }

    private func runLoop(generation gen: UInt64) async {
        var attempt = 0

        while isRunning && !isPaused && !Task.isCancelled && streamGeneration == gen {
            await emitState(.connecting, for: gen)
            let connectedAt = Date()

            do {
                try await streamOnce(generation: gen)
            } catch is CancellationError {
                return
            } catch let err as RokBotError where err.isUnauthorized {
                guard streamGeneration == gen else { return }
                await emitState(.disconnected, for: gen)
                await onUnauthorized?()
                return
            } catch {
                guard isRunning && !isPaused && !Task.isCancelled && streamGeneration == gen else { return }
                // Transient drop or timeout; rebuild session so retries never reuse a zombie socket.
                isConnectedNow = false
                rebuildSessionIfOwned()
            }

            guard isRunning && !isPaused && !Task.isCancelled && streamGeneration == gen else { return }

            if Date().timeIntervalSince(connectedAt) >= backoff.healthyResetSeconds {
                attempt = 0
            }

            let delay = backoff.delaySeconds(forAttempt: attempt)
            attempt += 1
            await emitState(.connecting, for: gen)
            try? await Task.sleep(nanoseconds: UInt64(delay * 1_000_000_000))
        }
    }

    public static func buildStreamURL(baseURL: URL, path: String) -> URL? {
        let trimmedBase = baseURL.absoluteString.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedBase.isEmpty else { return nil }
        let parts = path.split(separator: "?", maxSplits: 1, omittingEmptySubsequences: false)
        let relPath = String(parts[0])
        let query = parts.count > 1 ? String(parts[1]) : nil

        guard var comps = URLComponents(url: baseURL, resolvingAgainstBaseURL: true) else {
            return URL(string: path, relativeTo: baseURL)?.absoluteURL
        }
        let basePath = comps.path
        let normalizedBase = basePath == "/" ? "" : (basePath.hasSuffix("/") ? String(basePath.dropLast()) : basePath)
        let normalizedRel = relPath.hasPrefix("/") ? relPath : "/\(relPath)"
        comps.path = normalizedBase + normalizedRel
        comps.percentEncodedQuery = query
        return comps.url
    }

    private func streamOnce(generation gen: UInt64) async throws {
        guard let url = Self.buildStreamURL(baseURL: baseURL, path: path) else {
            throw RokBotError.invalidURL(path)
        }

        var req = URLRequest(url: url)
        req.httpMethod = "GET"
        req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        req.setValue("text/event-stream", forHTTPHeaderField: "Accept")
        req.setValue("identity", forHTTPHeaderField: "Accept-Encoding")
        req.setValue("no-cache", forHTTPHeaderField: "Cache-Control")
        req.setValue("1", forHTTPHeaderField: "x-sand-slim-avatars")
        req.setValue("rokbot-ios/0.1", forHTTPHeaderField: "x-rokbot-client")
        if let lastId = lastEventId, !lastId.isEmpty {
            req.setValue(lastId, forHTTPHeaderField: "Last-Event-ID")
        }
        for (k, v) in extraHeaders {
            req.setValue(v, forHTTPHeaderField: k)
        }

        let activeSession = currentOrCreateSession()
        let request = req
        let delegate = SSEChunkDelegate()
        let task = activeSession.dataTask(with: request)
        task.delegate = delegate
        task.resume()
        defer {
            task.cancel()
            delegate.cancel()
        }

        let headerTimeoutNs = UInt64(max(1.0, headerTimeoutSeconds) * 1_000_000_000)
        let response: URLResponse = try await withTaskCancellationHandler {
            try await withThrowingTaskGroup(of: URLResponse.self) { group in
                group.addTask {
                    try await delegate.waitForResponse()
                }
                group.addTask {
                    try await Task.sleep(nanoseconds: headerTimeoutNs)
                    throw RokBotError.network("SSE header timeout")
                }
                guard let first = try await group.next() else {
                    group.cancelAll()
                    throw RokBotError.network("SSE header timeout")
                }
                group.cancelAll()
                return first
            }
        } onCancel: {
            delegate.cancel()
            task.cancel()
        }
        guard streamGeneration == gen, !Task.isCancelled else {
            throw CancellationError()
        }
        guard let http = response as? HTTPURLResponse else {
            throw RokBotError.invalidResponse("Non-HTTP response")
        }
        if http.statusCode == 401 {
            throw RokBotError.unauthorized("SSE 401")
        }
        guard (200...299).contains(http.statusCode) else {
            throw RokBotError.httpStatus(http.statusCode, "SSE HTTP \(http.statusCode)")
        }

        isConnectedNow = true
        lastActivityDate = Date()
        await emitState(.connected, for: gen)

        let dataStream = delegate.makeDataStream()
        let watchdog = SilenceWatchdog(timeout: silenceTimeoutSeconds)
        let timedOutByWatchdog = OSAllocatedUnfairLock(initialState: false)
        let readTask = Task {
            try await self.consumeChunks(from: dataStream, watchdog: watchdog, generation: gen)
        }
        let watchdogTask = Task {
            let timedOut = await watchdog.waitForTimeout()
            if timedOut {
                timedOutByWatchdog.withLock { $0 = true }
                delegate.cancel()
                task.cancel()
                readTask.cancel()
            }
        }

        defer {
            isConnectedNow = false
            readTask.cancel()
            watchdogTask.cancel()
        }

        do {
            try await withTaskCancellationHandler {
                try await readTask.value
            } onCancel: {
                delegate.cancel()
                task.cancel()
                readTask.cancel()
                watchdogTask.cancel()
            }
        } catch is CancellationError where !Task.isCancelled && streamGeneration == gen && timedOutByWatchdog.withLock({ $0 }) {
            throw RokBotError.network("SSE silence timeout")
        }
    }

    private func consumeChunks(
        from stream: AsyncThrowingStream<Data, Error>,
        watchdog: SilenceWatchdog,
        generation gen: UInt64
    ) async throws {
        var parser = SSELineParser()
        var lineBuffer = Data()

        for try await chunk in stream {
            if Task.isCancelled || streamGeneration != gen { throw CancellationError() }
            if chunk.isEmpty { continue }
            watchdog.touch()
            lastActivityDate = Date()

            var startIdx = chunk.startIndex
            let endIdx = chunk.endIndex
            while startIdx < endIdx, let nlIdx = chunk[startIdx..<endIdx].firstIndex(of: 0x0A) {
                let lineSegment = chunk[startIdx..<nlIdx]
                if lineBuffer.count + lineSegment.count > maxLineBufferBytes {
                    lineBuffer.removeAll(keepingCapacity: false)
                    throw RokBotError.invalidResponse("SSE line exceeded \(maxLineBufferBytes) bytes")
                }
                let lineData: Data
                if lineBuffer.isEmpty {
                    lineData = Data(lineSegment)
                } else {
                    lineBuffer.append(contentsOf: lineSegment)
                    lineData = lineBuffer
                    lineBuffer.removeAll(keepingCapacity: true)
                }
                let line = String(data: lineData, encoding: .utf8) ?? ""
                if let frame = parser.feed(line: line) {
                    await handleFrame(frame, generation: gen)
                }
                startIdx = chunk.index(after: nlIdx)
            }
            if startIdx < endIdx {
                let remaining = chunk[startIdx..<endIdx]
                if lineBuffer.count + remaining.count > maxLineBufferBytes {
                    lineBuffer.removeAll(keepingCapacity: false)
                    throw RokBotError.invalidResponse("SSE line exceeded \(maxLineBufferBytes) bytes")
                }
                lineBuffer.append(contentsOf: remaining)
            }
        }

        if !lineBuffer.isEmpty, let tail = String(data: lineBuffer, encoding: .utf8) {
            watchdog.touch()
            lastActivityDate = Date()
            if let frame = parser.feed(line: tail) {
                await handleFrame(frame, generation: gen)
            }
        }
        if let trailing = parser.flush() {
            await handleFrame(trailing, generation: gen)
        }
    }

    private func handleFrame(_ frame: SSEFrame, generation gen: UInt64) async {
        guard streamGeneration == gen else { return }
        if let retryMs = frame.retryMs, retryMs > 0 {
            backoff.baseDelaySeconds = Double(retryMs) / 1000.0
        }
        if let id = frame.id, !id.isEmpty {
            lastEventId = id
        }
        guard !frame.data.isEmpty else { return }

        let parsed = (try? frameDecoder.decode(JSONValue.self, from: Data(frame.data.utf8))) ?? .string(frame.data)
        let channel = parsed["channel"]?.text ?? frame.event
        let payload = parsed["payload"] ?? parsed

        let event = HostSSEEvent(
            id: frame.id,
            event: frame.event,
            channel: channel,
            payload: payload,
            rawData: frame.data
        )
        await onEvent?(event)
    }
}

package final class SSEChunkDelegate: NSObject, URLSessionDataDelegate, @unchecked Sendable {
    package override init() {
        super.init()
    }

    private struct State {
        var response: URLResponse?
        var responseError: Error?
        var responseContinuation: CheckedContinuation<URLResponse, Error>?
        var streamContinuation: AsyncThrowingStream<Data, Error>.Continuation?
        var bufferedChunks: [Data] = []
        var completed = false
        var completionError: Error?
    }

    private let lock = OSAllocatedUnfairLock(initialState: State())

    func waitForResponse() async throws -> URLResponse {
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (cont: CheckedContinuation<URLResponse, Error>) in
                enum Action {
                    case resumeValue(URLResponse)
                    case resumeError(Error)
                    case stored
                }
                let action: Action = lock.withLock { state in
                    if let resp = state.response {
                        return .resumeValue(resp)
                    }
                    if let err = state.responseError {
                        return .resumeError(err)
                    }
                    if state.completed {
                        return .resumeError(state.completionError ?? RokBotError.network("SSE closed before headers"))
                    }
                    state.responseContinuation = cont
                    return .stored
                }
                switch action {
                case .resumeValue(let resp):
                    cont.resume(returning: resp)
                case .resumeError(let err):
                    cont.resume(throwing: err)
                case .stored:
                    break
                }
            }
        } onCancel: {
            cancel()
        }
    }

    func makeDataStream() -> AsyncThrowingStream<Data, Error> {
        AsyncThrowingStream { continuation in
            let replay: ([Data], Bool, Error?) = lock.withLock { state in
                state.streamContinuation = continuation
                let chunks = state.bufferedChunks
                state.bufferedChunks.removeAll(keepingCapacity: false)
                return (chunks, state.completed, state.completionError)
            }
            for chunk in replay.0 {
                continuation.yield(chunk)
            }
            if replay.1 {
                if let err = replay.2 {
                    continuation.finish(throwing: err)
                } else {
                    continuation.finish()
                }
            }
            continuation.onTermination = { [weak self] _ in
                self?.lock.withLock { state in
                    state.streamContinuation = nil
                }
            }
        }
    }

    func cancel() {
        let pending: (CheckedContinuation<URLResponse, Error>?, AsyncThrowingStream<Data, Error>.Continuation?) = lock.withLock { state in
            state.completed = true
            let err = CancellationError()
            state.responseError = state.responseError ?? err
            state.completionError = state.completionError ?? err
            let rCont = state.responseContinuation
            let sCont = state.streamContinuation
            state.responseContinuation = nil
            state.streamContinuation = nil
            state.bufferedChunks.removeAll(keepingCapacity: false)
            return (rCont, sCont)
        }
        pending.0?.resume(throwing: CancellationError())
        pending.1?.finish(throwing: CancellationError())
    }

    package func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        completionHandler: @escaping (URLRequest?) -> Void
    ) {
        completionHandler(
            RedirectSanitizingSessionDelegate.sanitizedRedirectRequest(
                for: task,
                response: response,
                newRequest: request
            )
        )
    }

    package func urlSession(
        _ session: URLSession,
        dataTask: URLSessionDataTask,
        didReceive response: URLResponse,
        completionHandler: @escaping (URLSession.ResponseDisposition) -> Void
    ) {
        let cont: CheckedContinuation<URLResponse, Error>? = lock.withLock { state in
            state.response = response
            let c = state.responseContinuation
            state.responseContinuation = nil
            return c
        }
        cont?.resume(returning: response)
        completionHandler(.allow)
    }

    package func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        guard !data.isEmpty else { return }
        let cont: AsyncThrowingStream<Data, Error>.Continuation? = lock.withLock { state in
            if let sCont = state.streamContinuation {
                return sCont
            }
            if !state.completed {
                state.bufferedChunks.append(data)
            }
            return nil
        }
        cont?.yield(data)
    }

    package func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        let pending: (CheckedContinuation<URLResponse, Error>?, AsyncThrowingStream<Data, Error>.Continuation?) = lock.withLock { state in
            state.completed = true
            state.completionError = error
            if state.response == nil && state.responseError == nil {
                state.responseError = error ?? RokBotError.network("SSE closed before headers")
            }
            let rCont = state.responseContinuation
            let sCont = state.streamContinuation
            state.responseContinuation = nil
            state.streamContinuation = nil
            return (rCont, sCont)
        }
        if let rCont = pending.0 {
            rCont.resume(throwing: error ?? RokBotError.network("SSE closed before headers"))
        }
        if let sCont = pending.1 {
            if let error {
                sCont.finish(throwing: error)
            } else {
                sCont.finish()
            }
        }
    }
}

package final class SilenceWatchdog: Sendable {
    private let timeout: Duration
    private let clock = ContinuousClock()
    private let lastActivity: OSAllocatedUnfairLock<ContinuousClock.Instant>

    package init(timeout: TimeInterval) {
        self.timeout = .milliseconds(max(100, Int(timeout * 1000)))
        self.lastActivity = OSAllocatedUnfairLock(initialState: ContinuousClock().now)
    }

    package func touch() {
        let now = clock.now
        lastActivity.withLock { $0 = now }
    }

    /// Returns `true` when the silence timeout expires, or `false` if cancelled cleanly.
    package func waitForTimeout() async -> Bool {
        while !Task.isCancelled {
            let last = lastActivity.withLock { $0 }
            let elapsed = last.duration(to: clock.now)
            if elapsed >= timeout {
                return true
            }
            let remaining = timeout - elapsed
            let sleepDuration = remaining > .milliseconds(200) ? remaining : .milliseconds(200)
            do {
                try await clock.sleep(for: sleepDuration)
            } catch {
                return false
            }
        }
        return false
    }
}
