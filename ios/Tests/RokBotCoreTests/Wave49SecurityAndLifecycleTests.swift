import Foundation
import os
import Testing
@testable import RokBotCore

private final class Wave49MockTransport: HTTPTransport, @unchecked Sendable {
    private let requests = OSAllocatedUnfairLock<[URLRequest]>(initialState: [])

    var recordedRequests: [URLRequest] {
        requests.withLock { $0 }
    }

    func data(for request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        requests.withLock { $0.append(request) }
        let resp = HTTPURLResponse(
            url: request.url!,
            statusCode: 200,
            httpVersion: "HTTP/1.1",
            headerFields: [:]
        )!
        return (Data("ok".utf8), resp)
    }
}

@Suite("Wave 49: iOS URL/SSRF Hardening, HTML Preview Sandbox & VoiceMemo Lifecycle", .serialized)
struct Wave49SecurityAndLifecycleTests {

    @Test("resolveRelativeURL, resolveAbsoluteURL, and buildRequest reject non-HTTP(S) schemes and scheme-relative host pivots")
    func urlResolutionRejectsDangerousSchemesAndHostPivots() async throws {
        let transport = Wave49MockTransport()
        let client = RokBotHTTPClient(
            baseURL: URL(string: "https://paired.rokbot-unit-test.invalid:8443"),
            token: "w49-tok",
            transport: transport
        )

        let dangerousInputs = [
            "",
            "   ",
            "file:///etc/passwd",
            "FILE:///var/mobile/Library/Preferences/secret.plist",
            "ftp://files.example.com/secret.mp3",
            "javascript:alert(1)",
            "data:text/html,<script>alert(1)</script>",
            "//169.254.169.254/latest/meta-data/",
            "  //169.254.169.254/latest/meta-data/  ",
            "//evil.example/payload.mp3",
            "http:169.254.169.254",
            "https://",
        ]

        for bad in dangerousInputs {
            #expect(await client.resolveRelativeURL(bad) == nil)
            #expect(await client.resolveAbsoluteURL(pathOrUrl: bad) == nil)

            await #expect(throws: RokBotError.self) {
                _ = try await client.fetchAuthenticatedBytes(pathOrUrl: bad)
            }
        }
        #expect(transport.recordedRequests.isEmpty)

        // Valid relative paths and HTTP(S) URLs continue resolving cleanly.
        let rel = try #require(await client.resolveRelativeURL("/local/audio/speech?id=1"))
        #expect(rel.absoluteString == "https://paired.rokbot-unit-test.invalid:8443/local/audio/speech?id=1")

        let absUpper = try #require(await client.resolveAbsoluteURL(pathOrUrl: "HTTPS://cdn.rokbot-unit-test.invalid/voice.mp3"))
        #expect(absUpper.scheme?.lowercased() == "https")
        #expect(absUpper.host == "cdn.rokbot-unit-test.invalid")
    }

    @Test("RedirectSanitizingSessionDelegate blocks non-HTTP(S), loopback, and link-local/metadata IP redirects while preserving auth stripping")
    func redirectDelegateBlocksSSRFAndNonHTTPSchemes() throws {
        let session = URLSession(configuration: .ephemeral)
        defer { session.invalidateAndCancel() }

        func redirect(from: URL, to: URL) -> URLRequest? {
            var orig = URLRequest(url: from)
            orig.setValue("Bearer w49-secret", forHTTPHeaderField: "Authorization")
            orig.setValue("admin-pw", forHTTPHeaderField: "X-RokBot-Admin-Password")
            orig.setValue("application/json", forHTTPHeaderField: "Accept")
            let task = session.dataTask(with: orig)
            let response = HTTPURLResponse(
                url: from,
                statusCode: 302,
                httpVersion: "HTTP/1.1",
                headerFields: ["Location": to.absoluteString]
            )!
            var next = URLRequest(url: to)
            next.allHTTPHeaderFields = orig.allHTTPHeaderFields
            return RedirectSanitizingSessionDelegate.sanitizedRedirectRequest(
                for: task,
                response: response,
                newRequest: next
            )
        }

        let publicOrigin = URL(string: "https://paired.rokbot-unit-test.invalid/local/file")!

        // 1. Non-HTTP(S) schemes must be blocked
        #expect(redirect(from: publicOrigin, to: URL(string: "file:///etc/passwd")!) == nil)
        #expect(redirect(from: publicOrigin, to: URL(string: "ftp://evil.example/a")!) == nil)

        // 2. Cross-origin redirects to loopback or link-local/metadata IPs from non-loopback/non-link-local origin must be blocked
        let blockedSSRFTargets = [
            "http://127.0.0.1/secret",
            "http://127.0.0.2:8080/secret",
            "http://localhost/secret",
            "http://sub.localhost:9000/secret",
            "http://[::1]/secret",
            "http://[::ffff:127.0.0.1]/secret",
            "http://169.254.169.254/latest/meta-data/",
            "http://[fe80::1]/secret",
            "http://[::ffff:169.254.169.254]/secret",
        ]
        for target in blockedSSRFTargets {
            #expect(redirect(from: publicOrigin, to: URL(string: target)!) == nil)
        }

        // Loopback origin (e.g. Tailcat) still cannot redirect to metadata IP 169.254.169.254
        let tailcatOrigin = URL(string: "http://127.0.0.1:41234/local/file")!
        #expect(redirect(from: tailcatOrigin, to: URL(string: "http://169.254.169.254/latest/meta-data/")!) == nil)

        // Same-origin Tailcat redirect preserves auth headers
        let tailcatSameOrigin = try #require(redirect(from: tailcatOrigin, to: URL(string: "http://127.0.0.1:41234/local/other")!))
        #expect(tailcatSameOrigin.value(forHTTPHeaderField: "Authorization") == "Bearer w49-secret")

        // 3. Cross-origin public redirect is allowed with sensitive auth headers stripped
        let publicCDN = try #require(redirect(from: publicOrigin, to: URL(string: "https://cdn.rokbot-unit-test.invalid/file")!))
        #expect(publicCDN.allHTTPHeaderFields?.keys.contains(where: { $0.lowercased() == "authorization" }) == false)
        #expect(publicCDN.allHTTPHeaderFields?.keys.contains(where: { $0.lowercased() == "x-rokbot-admin-password" }) == false)
        #expect(publicCDN.value(forHTTPHeaderField: "Accept") == "application/json")
    }

    @Test("DoubleSandboxedHTMLBuilder strips base and existing CSP meta tags and resists HTML comment spoofing")
    func htmlPreviewSanitizationAndCommentSpoofingGuard() {
        let spoofedHTML = """
        <!-- <head> -->
        <!doctype html>
        <html>
        <head>
        <meta name="viewport" content="width=device-width,initial-scale=1">
        <base href="https://evil.example/">
        <BASE target="_top" href="//attacker.example">
        <meta http-equiv="Content-Security-Policy" content="default-src *; script-src *">
        <meta content="script-src 'unsafe-eval'" http-equiv='content-security-policy-report-only'>
        <meta http-equiv=Content-Security-Policy content=default-src>
        </head>
        <body><basenote>ok</basenote><script>window.x=1;</script></body>
        </html>
        """

        let sanitized = DoubleSandboxedHTMLBuilder.sanitizeInnerHTML(spoofedHTML)
        #expect(!sanitized.lowercased().contains("<base "))
        #expect(!sanitized.lowercased().contains("<base\t"))
        #expect(sanitized.contains("<basenote>ok</basenote>"))
        #expect(!sanitized.lowercased().contains("content-security-policy"))
        #expect(sanitized.contains(#"<meta name="viewport""#))

        let outer = DoubleSandboxedHTMLBuilder.buildOuterDocument(innerHTML: spoofedHTML, isDark: false)
        let unescaped = outer
            .replacingOccurrences(of: "&lt;", with: "<")
            .replacingOccurrences(of: "&gt;", with: ">")
            .replacingOccurrences(of: "&quot;", with: "\"")
            .replacingOccurrences(of: "&amp;", with: "&")

        // Strict CSP must be injected inside the real <head>, NOT inside the leading <!-- <head> --> comment
        let commentEnd = try! #require(unescaped.range(of: "<!-- <head> -->")).upperBound
        let realHeadRange = try! #require(unescaped[commentEnd...].range(of: "<head>"))
        let strictCSPRange = try! #require(unescaped[realHeadRange.upperBound...].range(of: DoubleSandboxedHTMLBuilder.strictCSP))
        #expect(strictCSPRange.lowerBound >= realHeadRange.upperBound)

        // Document without <head> but with <!-- <head> --> and <header> must inject CSP before <script>
        let headlessSpoof = """
        <!-- <head> -->
        <html><header>Nav</header><script>evil();</script></html>
        """
        let headlessOuter = DoubleSandboxedHTMLBuilder.buildOuterDocument(innerHTML: headlessSpoof, isDark: false)
        let headlessUnescaped = headlessOuter
            .replacingOccurrences(of: "&lt;", with: "<")
            .replacingOccurrences(of: "&gt;", with: ">")
            .replacingOccurrences(of: "&quot;", with: "\"")
            .replacingOccurrences(of: "&amp;", with: "&")
        let scriptRange = try! #require(headlessUnescaped.range(of: "<script>evil();</script>"))
        let injectedRange = try! #require(headlessUnescaped.range(of: DoubleSandboxedHTMLBuilder.strictCSP))
        #expect(injectedRange.upperBound <= scriptRange.lowerBound)
        #expect(headlessUnescaped.contains("<!-- <head> -->\n<html><head><meta http-equiv=\"Content-Security-Policy\""))
    }

    @Test("DoubleSandboxedPreviewPolicy blocks subframe navigation to rokbot-preview.local after initial load")
    func sandboxedPreviewBlocksPostLoadSubframeNavigationToPreviewOrigin() {
        let previewURL = URL(string: "https://rokbot-preview.local/other")!

        // Subframe navigation to rokbot-preview.local must be blocked both post-load and during load
        #expect(
            DoubleSandboxedPreviewPolicy.shouldAllowNavigation(
                url: previewURL,
                isMainFrame: false,
                allowInitialLoad: false
            ) == false
        )
        #expect(
            DoubleSandboxedPreviewPolicy.shouldAllowNavigation(
                url: previewURL,
                isMainFrame: false,
                allowInitialLoad: true
            ) == false
        )

        // Main frame post-load navigation to rokbot-preview.local is also blocked
        #expect(
            DoubleSandboxedPreviewPolicy.shouldAllowNavigation(
                url: previewURL,
                isMainFrame: true,
                allowInitialLoad: false
            ) == false
        )

        // Initial main-frame load and srcdoc/blank subframe loads remain allowed
        #expect(
            DoubleSandboxedPreviewPolicy.shouldAllowNavigation(
                url: URL(string: "https://rokbot-preview.local/"),
                isMainFrame: true,
                allowInitialLoad: true
            ) == true
        )
        #expect(
            DoubleSandboxedPreviewPolicy.shouldAllowNavigation(
                url: URL(string: "about:srcdoc"),
                isMainFrame: false,
                allowInitialLoad: false
            ) == true
        )
        #expect(
            DoubleSandboxedPreviewPolicy.shouldAllowNavigation(
                url: URL(string: "about:blank"),
                isMainFrame: false,
                allowInitialLoad: false
            ) == true
        )
    }

    @Test("VoiceMemoPlaybackPolicy handles load failure deactivation, paused auto-advance visibility, and post-synthesis key rebinding")
    func voiceMemoPlaybackPolicyAndMemoIdRebinding() {
        // 1. Failed load outcome always deactivates even if waitingForSynthesisMemoId matched
        #expect(
            VoiceMemoPlaybackPolicy.shouldDeactivateAfterLoadOutcome(
                .failed,
                memoId: "bot-1:m1",
                waitingForSynthesisMemoId: "bot-1:m1"
            ) == true
        )
        #expect(
            VoiceMemoPlaybackPolicy.shouldDeactivateAfterLoadOutcome(
                .waitingForSynthesis,
                memoId: "bot-1:m1",
                waitingForSynthesisMemoId: "bot-1:m1"
            ) == false
        )
        #expect(
            VoiceMemoPlaybackPolicy.shouldDeactivateAfterLoadOutcome(
                .loaded,
                memoId: "bot-1:m1",
                waitingForSynthesisMemoId: nil
            ) == false
        )

        // 2. Pausing clears activeMemoId, yet lastInteractedMemoId keeps autoAdvanceToggleRow visible
        #expect(
            VoiceMemoPlaybackPolicy.shouldShowAutoAdvanceRow(
                memoId: "bot-1:m1",
                isPlayingHere: false,
                activeMemoId: nil,
                lastInteractedMemoId: "bot-1:m1"
            ) == true
        )
        #expect(
            VoiceMemoPlaybackPolicy.shouldShowAutoAdvanceRow(
                memoId: "bot-1:m2",
                isPlayingHere: false,
                activeMemoId: nil,
                lastInteractedMemoId: "bot-1:m1"
            ) == false
        )

        // 3. Key rebinding when entryId == nil and att.path arrives post-synthesis
        let prePathId = VoiceMemoPlaybackPolicy.makeMemoId(
            agentId: "bot-1",
            entryId: nil,
            attachmentId: nil,
            attachmentPath: nil,
            dataUrl: nil,
            fallback: "uuid-1"
        )
        let postPathId = VoiceMemoPlaybackPolicy.makeMemoId(
            agentId: "bot-1",
            entryId: nil,
            attachmentId: nil,
            attachmentPath: "/attachments/voice-1.mp3",
            dataUrl: nil,
            fallback: "uuid-1"
        )
        #expect(prePathId == "bot-1:uuid-1")
        #expect(postPathId == "bot-1:/attachments/voice-1.mp3")
        #expect(prePathId != postPathId)
    }

    @Test("KaraokeTranscriptSegmenter caches segmented tokens by text and computes spokenSegmentCount")
    func karaokeSegmenterCachesByText() {
        KaraokeTranscriptSegmenter.withIsolatedSegmentCacheForTesting {
            KaraokeTranscriptSegmenter.resetSegmentCacheForTesting()
            let text = "Hello world, 你好世界!"

            let first = KaraokeTranscriptSegmenter.segment(text)
            #expect(!first.isEmpty)
            let statsAfterFirst = KaraokeTranscriptSegmenter.segmentCacheStatsForTesting()
            #expect(statsAfterFirst.misses == 1)
            #expect(statsAfterFirst.hits == 0)

            let second = KaraokeTranscriptSegmenter.segment(text)
            let third = KaraokeTranscriptSegmenter.segment(text)
            #expect(second == first)
            #expect(third == first)

            let statsAfterRepeat = KaraokeTranscriptSegmenter.segmentCacheStatsForTesting()
            #expect(statsAfterRepeat.misses == 1)
            #expect(statsAfterRepeat.hits == 2)

            #expect(KaraokeTranscriptSegmenter.spokenSegmentCount(in: first, progress: 0.0) == 0)
            #expect(KaraokeTranscriptSegmenter.spokenSegmentCount(in: first, progress: 0.01) >= 1)
            #expect(KaraokeTranscriptSegmenter.spokenSegmentCount(in: first, progress: 1.0) == first.count)
        }
    }
}
