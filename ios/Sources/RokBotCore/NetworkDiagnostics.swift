import Foundation

// MARK: - Mobile 4-Category Network Diagnostics & Speedtest

public struct DiagnosticCategoryResult: Sendable, Equatable {
    public var ok: Bool
    public var status: Int?
    public var latencyMs: Int
    public var detail: String

    public init(ok: Bool, status: Int? = nil, latencyMs: Int, detail: String) {
        self.ok = ok
        self.status = status
        self.latencyMs = latencyMs
        self.detail = detail
    }
}

public struct LatencyDiagnosticResult: Sendable, Equatable {
    public var ok: Bool
    public var latencyMs: Int
    public var detail: String
    public var samplesMs: [Int]
    public var minMs: Int
    public var avgMs: Int
    public var maxMs: Int
    public var jitterMs: Int
    public var route: String

    public init(
        ok: Bool,
        latencyMs: Int,
        detail: String,
        samplesMs: [Int],
        minMs: Int,
        avgMs: Int,
        maxMs: Int,
        jitterMs: Int,
        route: String
    ) {
        self.ok = ok
        self.latencyMs = latencyMs
        self.detail = detail
        self.samplesMs = samplesMs
        self.minMs = minMs
        self.avgMs = avgMs
        self.maxMs = maxMs
        self.jitterMs = jitterMs
        self.route = route
    }
}

public struct SpeedtestReport: Sendable, Equatable {
    public var ok: Bool
    public var rttMs: Int
    public var downloadMbps: Double?
    public var uploadMbps: Double?
    public var error: String?

    public init(ok: Bool, rttMs: Int, downloadMbps: Double?, uploadMbps: Double?, error: String? = nil) {
        self.ok = ok
        self.rttMs = rttMs
        self.downloadMbps = downloadMbps
        self.uploadMbps = uploadMbps
        self.error = error
    }
}

public struct NetworkDiagnosticsReport: Sendable, Equatable {
    public var ok: Bool
    public var timestampMs: Int64
    public var gatewayUrl: String?
    public var route: String
    public var sseState: String
    public var hostVersion: String?
    public var api: DiagnosticCategoryResult
    public var sse: DiagnosticCategoryResult
    public var voiceWs: DiagnosticCategoryResult
    public var latency: LatencyDiagnosticResult

    public init(
        ok: Bool,
        timestampMs: Int64,
        gatewayUrl: String?,
        route: String,
        sseState: String,
        hostVersion: String?,
        api: DiagnosticCategoryResult,
        sse: DiagnosticCategoryResult,
        voiceWs: DiagnosticCategoryResult,
        latency: LatencyDiagnosticResult
    ) {
        self.ok = ok
        self.timestampMs = timestampMs
        self.gatewayUrl = gatewayUrl
        self.route = route
        self.sseState = sseState
        self.hostVersion = hostVersion
        self.api = api
        self.sse = sse
        self.voiceWs = voiceWs
        self.latency = latency
    }
}

public enum RokBotNetworkDiagnostics {

    public static func redact(_ raw: String) -> String {
        guard !raw.isEmpty else { return raw }
        var out = raw
        if let bearerRegex = try? NSRegularExpression(pattern: #"(?i)\bbearer\s+[A-Za-z0-9._~+/=-]+"#) {
            out = bearerRegex.stringByReplacingMatches(
                in: out,
                range: NSRange(out.startIndex..., in: out),
                withTemplate: "Bearer <redacted>"
            )
        }
        if let kvRegex = try? NSRegularExpression(pattern: #"(?i)\b(token|privkey|discokey|psk|nodekey|secret|password)([:=])[^\s,;'"&}]+"#) {
            out = kvRegex.stringByReplacingMatches(
                in: out,
                range: NSRange(out.startIndex..., in: out),
                withTemplate: "$1$2<redacted>"
            )
        }
        if let blobRegex = try? NSRegularExpression(pattern: #"[A-Za-z0-9+/_-]{48,}={0,2}"#) {
            out = blobRegex.stringByReplacingMatches(
                in: out,
                range: NSRange(out.startIndex..., in: out),
                withTemplate: "<redacted>"
            )
        }
        return out
    }

    public static func run(
        http: RokBotHTTPClient,
        sseState: SSEConnectionState,
        routeMode: String?,
        sseProbe: (@Sendable (URL, String?) async -> DiagnosticCategoryResult)? = nil
    ) async -> NetworkDiagnosticsReport {
        let baseURL = await http.currentBaseURL()
        let token = await http.currentToken()
        let effectiveRoute = (routeMode?.isEmpty == false) ? routeMode! : "direct"
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)

        guard let baseURL else {
            let missing = DiagnosticCategoryResult(ok: false, status: nil, latencyMs: 0, detail: "No Host URL configured")
            return NetworkDiagnosticsReport(
                ok: false,
                timestampMs: nowMs,
                gatewayUrl: nil,
                route: effectiveRoute,
                sseState: sseState.rawValue,
                hostVersion: nil,
                api: missing,
                sse: DiagnosticCategoryResult(ok: false, status: nil, latencyMs: 0, detail: "Skipped (Host not configured)"),
                voiceWs: DiagnosticCategoryResult(ok: false, status: nil, latencyMs: 0, detail: "Skipped (Host not configured)"),
                latency: LatencyDiagnosticResult(
                    ok: false,
                    latencyMs: 0,
                    detail: "Host not configured",
                    samplesMs: [],
                    minMs: 0,
                    avgMs: 0,
                    maxMs: 0,
                    jitterMs: 0,
                    route: effectiveRoute
                )
            )
        }

        // 1. API probe (GET /local/speedtest/ping, fallback GET /health on 404; check /connect/status on 2xx)
        let apiStart = DispatchTime.now().uptimeNanoseconds
        var useHealthForLatency = false
        var hostVersion: String?
        let apiRes: DiagnosticCategoryResult
        do {
            let (_, resp) = try await http.diagnosticRawRequest(
                method: "GET",
                path: "/local/speedtest/ping",
                timeout: 5,
                requiresAuth: true
            )
            let elapsed = elapsedMs(since: apiStart)
            if (200...299).contains(resp.statusCode) {
                apiRes = await checkConnectAuthStatus(http: http, token: token, latencyMs: elapsed, endpoint: "/local/speedtest/ping")
            } else if resp.statusCode == 404 {
                useHealthForLatency = true
                let (res, ver) = await probeHealthEndpoint(http: http, token: token, startNs: apiStart)
                apiRes = res
                hostVersion = ver
            } else {
                apiRes = DiagnosticCategoryResult(
                    ok: false,
                    status: resp.statusCode,
                    latencyMs: elapsed,
                    detail: "HTTP \(resp.statusCode) (/local/speedtest/ping)"
                )
            }
        } catch {
            let elapsed = elapsedMs(since: apiStart)
            apiRes = DiagnosticCategoryResult(
                ok: false,
                status: nil,
                latencyMs: elapsed,
                detail: redact(error.localizedDescription)
            )
        }

        if hostVersion == nil && apiRes.ok {
            hostVersion = await fetchHostVersion(http: http)
        }

        // 2. SSE probe
        let sseRes: DiagnosticCategoryResult
        if let sseProbe {
            sseRes = await sseProbe(baseURL, token)
        } else {
            sseRes = await defaultSSEProbe(baseURL: baseURL, token: token, liveState: sseState)
        }

        // 3. Voice WS readiness probe
        let voiceStart = DispatchTime.now().uptimeNanoseconds
        let voiceRes: DiagnosticCategoryResult
        do {
            let (data, resp) = try await http.diagnosticRawRequest(
                method: "GET",
                path: "/local/voice/status",
                timeout: 5,
                requiresAuth: true
            )
            let elapsed = elapsedMs(since: voiceStart)
            if (200...299).contains(resp.statusCode) {
                let json = try? JSONValue.decode(data)
                let available = json?["available"]?.bool
                    ?? json?["configured"]?.bool
                    ?? json?["enabled"]?.bool
                    ?? json?["ok"]?.bool
                    ?? true
                voiceRes = DiagnosticCategoryResult(
                    ok: available,
                    status: resp.statusCode,
                    latencyMs: elapsed,
                    detail: available ? "Voice ready (HTTP \(resp.statusCode))" : "Voice not configured on Host"
                )
            } else {
                voiceRes = DiagnosticCategoryResult(
                    ok: false,
                    status: resp.statusCode,
                    latencyMs: elapsed,
                    detail: "Voice endpoint HTTP \(resp.statusCode)"
                )
            }
        } catch {
            let elapsed = elapsedMs(since: voiceStart)
            voiceRes = DiagnosticCategoryResult(
                ok: false,
                status: nil,
                latencyMs: elapsed,
                detail: redact(error.localizedDescription)
            )
        }

        // 4. Latency multi-sample probe (3 sequential pings)
        let latencyPath = useHealthForLatency ? "/health" : "/local/speedtest/ping"
        var samples: [Int] = []
        for _ in 0..<3 {
            let s = DispatchTime.now().uptimeNanoseconds
            do {
                let (_, resp) = try await http.diagnosticRawRequest(
                    method: "GET",
                    path: latencyPath,
                    timeout: 4,
                    requiresAuth: latencyPath != "/health"
                )
                if (200...499).contains(resp.statusCode) {
                    samples.append(elapsedMs(since: s))
                }
            } catch {
                // skip failed sample
            }
        }
        let minMs = samples.min() ?? 0
        let maxMs = samples.max() ?? 0
        let avgMs = samples.isEmpty ? 0 : Int((Double(samples.reduce(0, +)) / Double(samples.count)).rounded())
        let jitterMs = samples.count > 1 ? maxMs - minMs : 0
        let latencyRes = LatencyDiagnosticResult(
            ok: !samples.isEmpty,
            latencyMs: avgMs,
            detail: samples.isEmpty
                ? "All latency ping probes failed"
                : "\(effectiveRoute) · avg \(avgMs)ms (min \(minMs)ms, max \(maxMs)ms, jitter \(jitterMs)ms)",
            samplesMs: samples,
            minMs: minMs,
            avgMs: avgMs,
            maxMs: maxMs,
            jitterMs: jitterMs,
            route: effectiveRoute
        )

        return NetworkDiagnosticsReport(
            ok: apiRes.ok && sseRes.ok && latencyRes.ok,
            timestampMs: Int64(Date().timeIntervalSince1970 * 1000),
            gatewayUrl: baseURL.absoluteString,
            route: effectiveRoute,
            sseState: sseState.rawValue,
            hostVersion: hostVersion,
            api: apiRes,
            sse: sseRes,
            voiceWs: voiceRes,
            latency: latencyRes
        )
    }

    public static func runSpeedtest(http: RokBotHTTPClient) async -> SpeedtestReport {
        var samples: [Int] = []
        var lastError: String?
        var pingPath = "/local/speedtest/ping"

        for _ in 0..<3 {
            let s = DispatchTime.now().uptimeNanoseconds
            do {
                let (_, resp) = try await http.diagnosticRawRequest(
                    method: "GET",
                    path: pingPath,
                    timeout: 4,
                    requiresAuth: pingPath != "/health"
                )
                if resp.statusCode == 404 && pingPath != "/health" {
                    pingPath = "/health"
                    let (_, hResp) = try await http.diagnosticRawRequest(
                        method: "GET",
                        path: "/health",
                        timeout: 4,
                        requiresAuth: false
                    )
                    if (200...299).contains(hResp.statusCode) {
                        samples.append(elapsedMs(since: s))
                    } else {
                        lastError = "HTTP \(hResp.statusCode)"
                    }
                } else if (200...299).contains(resp.statusCode) {
                    samples.append(elapsedMs(since: s))
                } else {
                    lastError = "HTTP \(resp.statusCode)"
                }
            } catch {
                lastError = redact(error.localizedDescription)
            }
        }

        guard !samples.isEmpty else {
            return SpeedtestReport(ok: false, rttMs: 0, downloadMbps: nil, uploadMbps: nil, error: lastError ?? "Ping failed")
        }

        let sorted = samples.sorted()
        let medianRtt = sorted[sorted.count / 2]

        // Download 512 KiB
        var downloadMbps: Double?
        let dlTarget = 512 * 1024
        let dlStart = DispatchTime.now().uptimeNanoseconds
        if let (dlData, dlResp) = try? await http.diagnosticRawRequest(
            method: "GET",
            path: "/local/speedtest/download?bytes=\(dlTarget)",
            timeout: 8,
            requiresAuth: true
        ), (200...299).contains(dlResp.statusCode), !dlData.isEmpty {
            downloadMbps = roundMbps(bytes: dlData.count, elapsedMs: elapsedMs(since: dlStart))
        }

        // Upload 256 KiB
        var uploadMbps: Double?
        let ulSize = 256 * 1024
        let payload = Data(repeating: 0x5A, count: ulSize)
        let ulStart = DispatchTime.now().uptimeNanoseconds
        if let (_, ulResp) = try? await http.diagnosticRawRequest(
            method: "POST",
            path: "/local/speedtest/upload",
            body: payload,
            contentType: "application/octet-stream",
            timeout: 8,
            requiresAuth: true
        ), (200...299).contains(ulResp.statusCode) {
            uploadMbps = roundMbps(bytes: ulSize, elapsedMs: elapsedMs(since: ulStart))
        }

        return SpeedtestReport(ok: true, rttMs: medianRtt, downloadMbps: downloadMbps, uploadMbps: uploadMbps, error: nil)
    }

    public static func formatReportText(
        _ report: NetworkDiagnosticsReport,
        speedtest: SpeedtestReport?,
        appVersion: String,
        deviceId: String?
    ) -> String {
        var lines: [String] = []
        lines.append("RokBot iOS Diagnostics (v\(appVersion))")
        lines.append("Time: \(ISO8601DateFormatter().string(from: Date(timeIntervalSince1970: Double(report.timestampMs) / 1000)))")
        lines.append("Overall: \(report.ok ? "OK" : "FAIL")")
        lines.append("Host: \(redact(report.gatewayUrl ?? "—"))")
        lines.append("Route: \(report.route)")
        lines.append("SSE State: \(report.sseState)")
        if let hv = report.hostVersion, !hv.isEmpty {
            lines.append("Host Version: \(hv)")
        }
        if let deviceId, !deviceId.isEmpty {
            lines.append("Device ID: \(deviceId)")
        }
        lines.append("")
        lines.append("[4-Category Probes]")
        lines.append("- API: \(report.api.ok ? "OK" : "FAIL") (\(report.api.latencyMs)ms) \(redact(report.api.detail))")
        lines.append("- SSE: \(report.sse.ok ? "OK" : "FAIL") (\(report.sse.latencyMs)ms) \(redact(report.sse.detail))")
        lines.append("- Voice WS: \(report.voiceWs.ok ? "OK" : "FAIL") (\(report.voiceWs.latencyMs)ms) \(redact(report.voiceWs.detail))")
        lines.append("- Latency: \(report.latency.ok ? "OK" : "FAIL") (\(report.latency.latencyMs)ms) \(redact(report.latency.detail))")
        if let st = speedtest {
            lines.append("")
            lines.append("[Speedtest]")
            if st.ok {
                lines.append("- Ping: \(st.rttMs) ms")
                lines.append("- Download: \(st.downloadMbps.map { "\($0) Mbps" } ?? "—")")
                lines.append("- Upload: \(st.uploadMbps.map { "\($0) Mbps" } ?? "—")")
            } else {
                lines.append("- Failed: \(redact(st.error ?? "unknown"))")
            }
        }
        return redact(lines.joined(separator: "\n"))
    }

    // MARK: - Private helpers

    private static func elapsedMs(since startNs: UInt64) -> Int {
        let now = DispatchTime.now().uptimeNanoseconds
        let delta = now > startNs ? now - startNs : 0
        return max(1, Int(delta / 1_000_000))
    }

    private static func roundMbps(bytes: Int, elapsedMs: Int) -> Double {
        let safeMs = max(1, elapsedMs)
        let raw = (Double(bytes) * 8.0) / (Double(safeMs) * 1000.0)
        return (raw * 100.0).rounded() / 100.0
    }

    private static func checkConnectAuthStatus(
        http: RokBotHTTPClient,
        token: String?,
        latencyMs: Int,
        endpoint: String
    ) async -> DiagnosticCategoryResult {
        guard let token, !token.isEmpty else {
            return DiagnosticCategoryResult(ok: true, status: 200, latencyMs: latencyMs, detail: "HTTP 200 (\(endpoint))")
        }
        do {
            let (_, resp) = try await http.diagnosticRawRequest(
                method: "GET",
                path: "/connect/status",
                timeout: 4,
                requiresAuth: true
            )
            if resp.statusCode == 401 || resp.statusCode == 403 {
                return DiagnosticCategoryResult(
                    ok: false,
                    status: resp.statusCode,
                    latencyMs: latencyMs,
                    detail: "Auth rejected (HTTP \(resp.statusCode) on /connect/status)"
                )
            }
            if (200...299).contains(resp.statusCode) {
                return DiagnosticCategoryResult(
                    ok: true,
                    status: resp.statusCode,
                    latencyMs: latencyMs,
                    detail: "HTTP 200 (\(endpoint) · auth OK)"
                )
            }
            return DiagnosticCategoryResult(ok: true, status: 200, latencyMs: latencyMs, detail: "HTTP 200 (\(endpoint))")
        } catch {
            return DiagnosticCategoryResult(ok: true, status: 200, latencyMs: latencyMs, detail: "HTTP 200 (\(endpoint))")
        }
    }

    private static func probeHealthEndpoint(
        http: RokBotHTTPClient,
        token: String?,
        startNs: UInt64
    ) async -> (DiagnosticCategoryResult, String?) {
        do {
            let (data, resp) = try await http.diagnosticRawRequest(
                method: "GET",
                path: "/health",
                timeout: 5,
                requiresAuth: false
            )
            let elapsed = elapsedMs(since: startNs)
            let version = parseHostVersion(from: data)
            if (200...299).contains(resp.statusCode) {
                let res = await checkConnectAuthStatus(http: http, token: token, latencyMs: elapsed, endpoint: "/health")
                return (res, version)
            }
            return (
                DiagnosticCategoryResult(
                    ok: false,
                    status: resp.statusCode,
                    latencyMs: elapsed,
                    detail: "HTTP \(resp.statusCode) (/health)"
                ),
                version
            )
        } catch {
            return (
                DiagnosticCategoryResult(
                    ok: false,
                    status: nil,
                    latencyMs: elapsedMs(since: startNs),
                    detail: redact(error.localizedDescription)
                ),
                nil
            )
        }
    }

    private static func fetchHostVersion(http: RokBotHTTPClient) async -> String? {
        guard let (data, resp) = try? await http.diagnosticRawRequest(
            method: "GET",
            path: "/health",
            timeout: 4,
            requiresAuth: false
        ), (200...299).contains(resp.statusCode) else {
            return nil
        }
        return parseHostVersion(from: data)
    }

    private static func parseHostVersion(from data: Data) -> String? {
        guard let json = try? JSONValue.decode(data) else { return nil }
        if let full = json["fullVersion"]?.string, !full.isEmpty { return full }
        if let ver = json["version"]?.string, !ver.isEmpty { return ver }
        return nil
    }

    private static func defaultSSEProbe(
        baseURL: URL,
        token: String?,
        liveState: SSEConnectionState
    ) async -> DiagnosticCategoryResult {
        guard let eventsURL = URL(string: "/events", relativeTo: baseURL)?.absoluteURL else {
            return DiagnosticCategoryResult(ok: false, status: nil, latencyMs: 0, detail: "Invalid /events URL")
        }
        let cfg = URLSessionConfiguration.ephemeral
        cfg.timeoutIntervalForRequest = 5
        cfg.timeoutIntervalForResource = 6
        cfg.requestCachePolicy = .reloadIgnoringLocalCacheData
        let session = URLSession(configuration: cfg)
        defer { session.invalidateAndCancel() }

        var req = URLRequest(url: eventsURL, timeoutInterval: 5)
        req.httpMethod = "GET"
        req.setValue("text/event-stream", forHTTPHeaderField: "Accept")
        if let token, !token.isEmpty {
            req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        }

        let start = DispatchTime.now().uptimeNanoseconds
        do {
            let (bytes, response) = try await session.bytes(for: req)
            let elapsed = elapsedMs(since: start)
            bytes.task.cancel()
            guard let http = response as? HTTPURLResponse else {
                return DiagnosticCategoryResult(ok: false, status: nil, latencyMs: elapsed, detail: "Non-HTTP SSE response")
            }
            let ct = (http.value(forHTTPHeaderField: "Content-Type") ?? "").lowercased()
            let ok = (200...299).contains(http.statusCode) && ct.contains("text/event-stream")
            return DiagnosticCategoryResult(
                ok: ok,
                status: http.statusCode,
                latencyMs: elapsed,
                detail: ok
                    ? "SSE stream reachable (HTTP \(http.statusCode), live=\(liveState.rawValue))"
                    : "SSE HTTP \(http.statusCode) (content-type=\(ct.isEmpty ? "none" : ct))"
            )
        } catch {
            let elapsed = elapsedMs(since: start)
            if liveState == .connected {
                return DiagnosticCategoryResult(
                    ok: true,
                    status: nil,
                    latencyMs: elapsed,
                    detail: "Active SSE stream open (\(liveState.rawValue))"
                )
            }
            return DiagnosticCategoryResult(
                ok: false,
                status: nil,
                latencyMs: elapsed,
                detail: redact(error.localizedDescription)
            )
        }
    }
}
