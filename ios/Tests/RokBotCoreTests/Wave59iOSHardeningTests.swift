import Foundation
import Testing
@testable import RokBotCore

@Suite("Wave 59: iOS Canvas Safari URL Policy & Video Temp Cache Pruning", .serialized)
struct Wave59iOSHardeningTests {

    @Test("P2-1: WebViewURLPolicy.safeExternalBrowserURL enforces http/https, rejects userinfo and non-browser schemes, and strips ticket")
    func safeExternalBrowserURLPolicy() throws {
        // Valid http / https URLs pass and preserve non-ticket query/fragment/port.
        let validHTTPS = try #require(WebViewURLPolicy.safeExternalBrowserURL(
            URL(string: "https://example.com:8443/canvas/public-id?theme=dark#section")
        ))
        #expect(validHTTPS.absoluteString == "https://example.com:8443/canvas/public-id?theme=dark#section")

        let validHTTP = try #require(WebViewURLPolicy.safeExternalBrowserURL(
            URL(string: "HTTP://127.0.0.1:41995/canvas/app/c1")
        ))
        #expect(validHTTP.scheme?.lowercased() == "http")
        #expect(validHTTP.host == "127.0.0.1")

        // Ticket query parameters are stripped case-insensitively while other params remain.
        let strippedOnlyTicket = try #require(WebViewURLPolicy.safeExternalBrowserURL(
            URL(string: "https://example.com/canvas/app/c1?ticket=secret-token-123")
        ))
        #expect(strippedOnlyTicket.absoluteString == "https://example.com/canvas/app/c1")

        let strippedMixedParams = try #require(WebViewURLPolicy.safeExternalBrowserURL(
            URL(string: "https://example.com/canvas/app/c1?theme=light&TICKET=secret&view=1#top")
        ))
        #expect(strippedMixedParams.absoluteString == "https://example.com/canvas/app/c1?theme=light&view=1#top")

        // Dangerous, app-internal, and non-HTTP(S) schemes are rejected (including mailto:).
        let rejectedURLStrings = [
            "mailto:support@example.com",
            "tel:+15551234567",
            "sms:+15551234567",
            "itms-services://?action=download-manifest&url=https://evil.example/app.plist",
            "rokbot-local://plugins/demo",
            "rokbot://connect?url=https://evil.example",
            "file:///etc/passwd",
            "javascript:alert(1)",
            "data:text/html,<script>alert(1)</script>",
            "about:blank",
            "/canvas/relative-no-scheme",
            "//evil.example/canvas/app/c1",
            "https:///missing-host",
            "https://user@example.com/canvas/app/c1",
            "https://user:pass@example.com/canvas/app/c1",
            "https://:pass@example.com/canvas/app/c1",
        ]
        for raw in rejectedURLStrings {
            #expect(WebViewURLPolicy.safeExternalBrowserURL(URL(string: raw)) == nil)
        }
        #expect(WebViewURLPolicy.safeExternalBrowserURL(nil) == nil)
    }

    @Test("P2-2: TemporaryAttachmentCachePruner manages rokbot_att_vid_* files while excluding active destinations")
    func temporaryAttachmentPrunerManagesVideoTempFilesAndExcludesActiveDestination() throws {
        let fm = FileManager.default
        let dir = fm.temporaryDirectory.appendingPathComponent("rokbot-w59-vid-\(UUID().uuidString)", isDirectory: true)
        try fm.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? fm.removeItem(at: dir) }

        let digest = MediaDiskCache.sha256Hex("vid|host|agent|/tmp/clip.mp4|1024")
        let videoFilename = TemporaryAttachmentCachePruner.managedVideoTempFilename(digest: digest, name: "dir/clip.mp4")
        #expect(videoFilename.hasPrefix("rokbot_att_vid_"))
        #expect(!videoFilename.contains("/"))
        #expect(TemporaryAttachmentCachePruner.isManagedTempFilename(videoFilename) == true)

        let fallbackFilename = TemporaryAttachmentCachePruner.managedVideoTempFilename(digest: digest, name: "..")
        #expect(fallbackFilename == "rokbot_att_vid_\(digest.prefix(20))_video.mp4")
        #expect(TemporaryAttachmentCachePruner.isManagedTempFilename(fallbackFilename) == true)

        let now = Date(timeIntervalSince1970: 2_100_000_000)
        let expiredDate = now.addingTimeInterval(-3600 * 25) // > 24h TTL
        let olderDate = now.addingTimeInterval(-600)
        let newestDate = now.addingTimeInterval(-60)

        func makeFile(_ name: String, bytes: Int, mtime: Date) throws -> URL {
            let url = dir.appendingPathComponent(name)
            try Data(repeating: 0x2A, count: bytes).write(to: url)
            try fm.setAttributes([.modificationDate: mtime], ofItemAtPath: url.path)
            return url
        }

        let expiredVideo = try makeFile(
            TemporaryAttachmentCachePruner.managedVideoTempFilename(digest: digest, name: "expired.mp4"),
            bytes: 200,
            mtime: expiredDate
        )
        // Active destination is excluded even if older/larger than budget.
        let activeVideo = try makeFile(videoFilename, bytes: 500, mtime: expiredDate)
        let oldEvictableVideo = try makeFile(
            TemporaryAttachmentCachePruner.managedVideoTempFilename(digest: String(digest.reversed()), name: "old.mp4"),
            bytes: 400,
            mtime: olderDate
        )
        let newestVideo = try makeFile(
            TemporaryAttachmentCachePruner.managedVideoTempFilename(digest: String(repeating: "a", count: 32), name: "newest.mp4"),
            bytes: 300,
            mtime: newestDate
        )
        let legacyUnrelated = try makeFile("unrelated_note.txt", bytes: 400, mtime: expiredDate)

        // Non-excluded survivors total 700 bytes (> maxTotalBytes 500, trimmed down to <= lowWaterBytes 350).
        let removed = TemporaryAttachmentCachePruner.pruneNow(
            in: dir,
            maxAge: 24 * 60 * 60,
            maxTotalBytes: 500,
            lowWaterBytes: 350,
            now: now,
            excluding: [activeVideo]
        )

        #expect(removed == 2) // expiredVideo (TTL) + oldEvictableVideo (size bound)
        #expect(fm.fileExists(atPath: expiredVideo.path) == false)
        #expect(fm.fileExists(atPath: oldEvictableVideo.path) == false)
        #expect(fm.fileExists(atPath: activeVideo.path) == true)
        #expect(fm.fileExists(atPath: newestVideo.path) == true)
        #expect(fm.fileExists(atPath: legacyUnrelated.path) == true)
    }
}
