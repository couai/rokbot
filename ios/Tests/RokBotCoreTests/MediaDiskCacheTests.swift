import Foundation
import XCTest
@testable import RokBotCore

final class MediaDiskCacheTests: XCTestCase {

    private func makeTempDir() -> URL {
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("rokbot-media-cache-test-\(UUID().uuidString)", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }

    func testStableKeyNormalizesFileSchemeAndPercentEncoding() {
        let k1 = MediaDiskCache.stableKey(
            hostKey: "tailcat-local",
            agentId: "bot-1",
            path: "file:///agents/bot-1/attachments/my%20photo.jpg",
            variant: "w720"
        )
        let k2 = MediaDiskCache.stableKey(
            hostKey: "TAILCAT-LOCAL/",
            agentId: "bot-1",
            path: "/agents/bot-1/attachments/my photo.jpg",
            variant: "w720"
        )
        XCTAssertEqual(k1, k2)
    }

    func testImageAndPosterPersistAcrossInstances() {
        let dir = makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }

        let key = MediaDiskCache.stableKey(hostKey: "h", agentId: "a", path: "/p.png", variant: "full")
        let imgData = Data([0x89, 0x50, 0x4E, 0x47, 0x01, 0x02, 0x03])
        let posterData = Data([0xFF, 0xD8, 0xFF, 0xE0, 0x04, 0x05])

        let c1 = MediaDiskCache(rootDirectory: dir)
        c1.writeImageData(imgData, forKey: key)
        c1.writePosterData(posterData, forKey: "poster-\(key)")

        // Simulate app restart with a fresh cache instance
        let c2 = MediaDiskCache(rootDirectory: dir)
        XCTAssertEqual(c2.readImageData(forKey: key), imgData)
        XCTAssertEqual(c2.readPosterData(forKey: "poster-\(key)"), posterData)
    }

    func testSparseVideoRangesMergeAndPromoteToCompletedFile() {
        let dir = makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }

        let merged1 = MediaDiskCache.mergeRanges([[0, 9]], adding: 10, end: 19)
        XCTAssertEqual(merged1, [[0, 19]])
        XCTAssertTrue(MediaDiskCache.isRangeCovered(merged1, start: 5, end: 15))
        XCTAssertFalse(MediaDiskCache.isRangeCovered(merged1, start: 0, end: 20))

        let cache = MediaDiskCache(rootDirectory: dir)
        let key = MediaDiskCache.stableKey(hostKey: "h", agentId: "a", path: "/clip.mp4", variant: "video")
        let full = Data("0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ".utf8)
        let total = Int64(full.count)

        cache.writeVideoRange(full.subarray(in: 0..<10), forKey: key, offset: 0, totalSize: total, contentType: "video/mp4", fileExtension: "mp4")
        XCTAssertNil(cache.completedVideoFileURL(forKey: key, fileExtension: "mp4"))
        XCTAssertEqual(cache.readVideoRange(forKey: key, offset: 2, length: 5), Data("23456".utf8))
        XCTAssertNil(cache.readVideoRange(forKey: key, offset: 8, length: 5))

        cache.writeVideoRange(full.subarray(in: 10..<Int(total)), forKey: key, offset: 10, totalSize: total, contentType: "video/mp4", fileExtension: "mp4")
        let completed = cache.completedVideoFileURL(forKey: key, fileExtension: "mp4")
        XCTAssertNotNil(completed)
        XCTAssertEqual(try? Data(contentsOf: completed!), full)
    }

    func testConcurrentVideoRangeWritesMergeWithoutDataLoss() async {
        let dir = makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }

        let cache = MediaDiskCache(rootDirectory: dir)
        let key = MediaDiskCache.stableKey(hostKey: "h", agentId: "a", path: "/concurrent.mp4", variant: "video")
        let total = 2048
        let full = Data((0..<total).map { UInt8($0 % 251) })
        let chunkSize = 64

        await withTaskGroup(of: Void.self) { group in
            for offset in stride(from: 0, to: total, by: chunkSize) {
                let end = min(total, offset + chunkSize)
                let slice = full.subdata(in: offset..<end)
                group.addTask {
                    cache.writeVideoRange(
                        slice,
                        forKey: key,
                        offset: Int64(offset),
                        totalSize: Int64(total),
                        contentType: "video/mp4",
                        fileExtension: "mp4"
                    )
                }
            }
        }

        let meta = cache.videoMeta(forKey: key)
        XCTAssertEqual(meta?.complete, true)
        let completed = cache.completedVideoFileURL(forKey: key, fileExtension: "mp4")
        XCTAssertNotNil(completed)
        XCTAssertEqual(try? Data(contentsOf: completed!), full)
    }
}

private extension Data {
    func subarray(in range: Range<Int>) -> Data {
        subdata(in: range)
    }
}
