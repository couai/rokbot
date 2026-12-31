import CryptoKit
import Foundation

public struct VideoCacheMeta: Codable, Sendable, Equatable {
    public var totalSize: Int64
    public var contentType: String
    public var ranges: [[Int64]]
    public var complete: Bool
    public var savedAtMs: Int64

    public init(
        totalSize: Int64,
        contentType: String,
        ranges: [[Int64]],
        complete: Bool,
        savedAtMs: Int64
    ) {
        self.totalSize = totalSize
        self.contentType = contentType
        self.ranges = ranges
        self.complete = complete
        self.savedAtMs = savedAtMs
    }
}

/// Persistent disk cache shared across app launches for chat images, video posters,
/// and sparse/ranged video segments. All keys are derived from hostKey + agentId + normalized path,
/// never from ephemeral Tailcat loopback ports.
public final class MediaDiskCache: @unchecked Sendable {
    public static let shared = MediaDiskCache()

    private let imagesDir: URL
    private let postersDir: URL
    private let videosDir: URL
    private let fm = FileManager.default
    private let lock = NSLock()
    private var writeCount = 0
    private var pruning = false

    private let imageHighWaterBytes: Int64
    private let imageLowWaterBytes: Int64
    private let videoHighWaterBytes: Int64
    private let videoLowWaterBytes: Int64
    private let pruneIntervalWrites: Int

    public convenience init(rootDirectory: URL? = nil) {
        self.init(
            rootDirectory: rootDirectory,
            imageHighWaterBytes: 256 * 1024 * 1024,
            imageLowWaterBytes: 192 * 1024 * 1024,
            videoHighWaterBytes: 512 * 1024 * 1024,
            videoLowWaterBytes: 384 * 1024 * 1024,
            pruneIntervalWrites: 20
        )
    }

    package init(
        rootDirectory: URL? = nil,
        imageHighWaterBytes: Int64 = 256 * 1024 * 1024,
        imageLowWaterBytes: Int64 = 192 * 1024 * 1024,
        videoHighWaterBytes: Int64 = 512 * 1024 * 1024,
        videoLowWaterBytes: Int64 = 384 * 1024 * 1024,
        pruneIntervalWrites: Int = 20
    ) {
        self.imageHighWaterBytes = imageHighWaterBytes
        self.imageLowWaterBytes = imageLowWaterBytes
        self.videoHighWaterBytes = videoHighWaterBytes
        self.videoLowWaterBytes = videoLowWaterBytes
        self.pruneIntervalWrites = max(1, pruneIntervalWrites)
        let base: URL
        if let rootDirectory {
            base = rootDirectory
        } else {
            let caches = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first
                ?? FileManager.default.temporaryDirectory
            base = caches.appendingPathComponent("RokBotMediaCache", isDirectory: true)
        }
        self.imagesDir = base.appendingPathComponent("images", isDirectory: true)
        self.postersDir = base.appendingPathComponent("posters", isDirectory: true)
        self.videosDir = base.appendingPathComponent("videos", isDirectory: true)
        for dir in [base, imagesDir, postersDir, videosDir] {
            try? fm.createDirectory(at: dir, withIntermediateDirectories: true)
            var mutableDir = dir
            var vals = URLResourceValues()
            vals.isExcludedFromBackup = true
            try? mutableDir.setResourceValues(vals)
        }
    }

    public static func normalizePath(_ raw: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "" }
        let withoutScheme: String
        let lower = trimmed.lowercased()
        if lower.hasPrefix("file://localhost/") {
            withoutScheme = String(trimmed.dropFirst("file://localhost".count))
        } else if lower.hasPrefix("file://") {
            withoutScheme = String(trimmed.dropFirst("file://".count))
        } else if lower.hasPrefix("file:") {
            withoutScheme = String(trimmed.dropFirst("file:".count))
        } else {
            withoutScheme = trimmed
        }
        let decoded = withoutScheme.removingPercentEncoding ?? withoutScheme
        return decoded.replacingOccurrences(of: "\\", with: "/").trimmingCharacters(in: .whitespacesAndNewlines)
    }

    public static func sha256Hex(_ input: String) -> String {
        let digest = SHA256.hash(data: Data(input.utf8))
        return digest.map { String(format: "%02x", $0) }.joined()
    }

    public static func stableKey(hostKey: String, agentId: String, path: String, variant: String) -> String {
        let cleanHost = hostKey.trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()
            .trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        let cleanAgent = agentId.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanPath = normalizePath(path)
        let cleanVariant = variant.trimmingCharacters(in: .whitespacesAndNewlines)
        let raw = "\(cleanHost)|\(cleanAgent)|\(cleanPath)|\(cleanVariant.isEmpty ? "full" : cleanVariant)"
        return sha256Hex(raw)
    }

    public static func mergeRanges(_ ranges: [[Int64]], adding start: Int64, end: Int64) -> [[Int64]] {
        guard start >= 0, end >= start else { return ranges }
        var all = ranges.filter { $0.count == 2 && $0[1] >= $0[0] && $0[0] >= 0 }
        all.append([start, end])
        all.sort { ($0[0], $0[1]) < ($1[0], $1[1]) }
        var merged: [[Int64]] = []
        for r in all {
            if let last = merged.last, r[0] <= last[1] + 1 {
                merged[merged.count - 1][1] = max(last[1], r[1])
            } else {
                merged.append(r)
            }
        }
        return merged
    }

    public static func isRangeCovered(_ ranges: [[Int64]], start: Int64, end: Int64) -> Bool {
        guard end >= start else { return true }
        var cursor = start
        let sorted = ranges
            .filter { $0.count == 2 && $0[1] >= $0[0] }
            .sorted { ($0[0], $0[1]) < ($1[0], $1[1]) }
        for r in sorted {
            if r[1] < cursor { continue }
            if r[0] > cursor { return false }
            cursor = r[1] + 1
            if cursor > end { return true }
        }
        return cursor > end
    }

    // MARK: - Images & Posters

    private func hashedFilename(for key: String, ext: String) -> String {
        let base = key.count == 64 && key.allSatisfy(\.isHexDigit) ? key : Self.sha256Hex(key)
        return "\(base).\(ext)"
    }

    public func readImageData(forKey key: String) -> Data? {
        lock.lock()
        defer { lock.unlock() }
        let url = imagesDir.appendingPathComponent(hashedFilename(for: key, ext: "bin"))
        guard let data = try? Data(contentsOf: url), !data.isEmpty else { return nil }
        touch(url)
        return data
    }

    public func writeImageData(_ data: Data, forKey key: String) {
        guard !data.isEmpty else { return }
        lock.lock()
        let url = imagesDir.appendingPathComponent(hashedFilename(for: key, ext: "bin"))
        atomicWrite(data, to: url)
        let shouldPrune = recordWriteLocked()
        lock.unlock()
        if shouldPrune {
            schedulePrune(kind: .images)
        }
    }

    public func readPosterData(forKey key: String) -> Data? {
        lock.lock()
        defer { lock.unlock() }
        let url = postersDir.appendingPathComponent(hashedFilename(for: key, ext: "jpg"))
        guard let data = try? Data(contentsOf: url), !data.isEmpty else { return nil }
        touch(url)
        return data
    }

    public func writePosterData(_ data: Data, forKey key: String) {
        guard !data.isEmpty else { return }
        lock.lock()
        let url = postersDir.appendingPathComponent(hashedFilename(for: key, ext: "jpg"))
        atomicWrite(data, to: url)
        let shouldPrune = recordWriteLocked()
        lock.unlock()
        if shouldPrune {
            schedulePrune(kind: .images)
        }
    }

    // MARK: - Sparse / Ranged Videos

    private func videoBaseName(forKey key: String) -> String {
        key.count == 64 && key.allSatisfy(\.isHexDigit) ? key : Self.sha256Hex(key)
    }

    private func videoDataURL(forKey key: String, fileExtension: String) -> URL {
        let cleanExt = fileExtension.trimmingCharacters(in: CharacterSet(charactersIn: ".")).lowercased()
        let ext = cleanExt.isEmpty ? "mp4" : cleanExt
        return videosDir.appendingPathComponent("\(videoBaseName(forKey: key)).\(ext)")
    }

    private func videoMetaURL(forKey key: String) -> URL {
        videosDir.appendingPathComponent("\(videoBaseName(forKey: key)).meta.json")
    }

    public func videoMeta(forKey key: String) -> VideoCacheMeta? {
        lock.lock()
        defer { lock.unlock() }
        return readMetaLocked(forKey: key)
    }

    private func readMetaLocked(forKey key: String) -> VideoCacheMeta? {
        let metaURL = videoMetaURL(forKey: key)
        guard let raw = try? Data(contentsOf: metaURL),
              let meta = try? JSONDecoder().decode(VideoCacheMeta.self, from: raw),
              meta.totalSize > 0 else {
            return nil
        }
        return meta
    }

    public func completedVideoFileURL(forKey key: String, fileExtension: String = "mp4") -> URL? {
        lock.lock()
        defer { lock.unlock() }
        guard let meta = readMetaLocked(forKey: key), meta.complete else { return nil }
        let dataURL = videoDataURL(forKey: key, fileExtension: fileExtension)
        guard fm.fileExists(atPath: dataURL.path) else { return nil }
        touch(dataURL)
        return dataURL
    }

    public func readVideoRange(forKey key: String, offset: Int64, length: Int, fileExtension: String = "mp4") -> Data? {
        guard offset >= 0, length > 0 else { return nil }
        let end = offset + Int64(length) - 1
        lock.lock()
        defer { lock.unlock() }
        guard let meta = readMetaLocked(forKey: key) else { return nil }
        let clampedEnd = min(end, meta.totalSize - 1)
        guard clampedEnd >= offset, Self.isRangeCovered(meta.ranges, start: offset, end: clampedEnd) else {
            return nil
        }
        let dataURL = videoDataURL(forKey: key, fileExtension: fileExtension)
        guard let fh = try? FileHandle(forReadingFrom: dataURL) else { return nil }
        defer { try? fh.close() }
        do {
            try fh.seek(toOffset: UInt64(offset))
            let data = try fh.read(upToCount: Int(clampedEnd - offset + 1))
            if let data, !data.isEmpty {
                touch(dataURL)
                return data
            }
            return nil
        } catch {
            return nil
        }
    }

    public func writeVideoRange(
        _ data: Data,
        forKey key: String,
        offset: Int64,
        totalSize: Int64,
        contentType: String,
        fileExtension: String = "mp4"
    ) {
        guard !data.isEmpty, offset >= 0, totalSize > 0, offset < totalSize else { return }
        let clampedCount = Int(min(Int64(data.count), totalSize - offset))
        let writeData = clampedCount == data.count ? data : data.prefix(clampedCount)
        let rangeEnd = offset + Int64(writeData.count) - 1
        var shouldPrune = false
        lock.lock()
        let dataURL = videoDataURL(forKey: key, fileExtension: fileExtension)
        do {
            try fm.createDirectory(at: videosDir, withIntermediateDirectories: true)
            let existing = readMetaLocked(forKey: key)
            let resetRequired = existing == nil || existing?.totalSize != totalSize
            if resetRequired {
                try? fm.removeItem(at: videoMetaURL(forKey: key))
                if fm.fileExists(atPath: dataURL.path) {
                    try? fm.removeItem(at: dataURL)
                }
            }
            if !fm.fileExists(atPath: dataURL.path) {
                fm.createFile(atPath: dataURL.path, contents: nil)
            }
            let fh = try FileHandle(forWritingTo: dataURL)
            defer { try? fh.close() }
            if resetRequired {
                try fh.truncate(atOffset: 0)
            }
            try fh.seek(toOffset: UInt64(offset))
            try fh.write(contentsOf: writeData)
            let baseRanges = (existing?.totalSize == totalSize) ? (existing?.ranges ?? []) : []
            let merged = Self.mergeRanges(baseRanges, adding: offset, end: rangeEnd)
            let complete = Self.isRangeCovered(merged, start: 0, end: totalSize - 1)
            let nextMeta = VideoCacheMeta(
                totalSize: totalSize,
                contentType: contentType.isEmpty ? (existing?.contentType ?? "video/mp4") : contentType,
                ranges: merged,
                complete: complete,
                savedAtMs: Int64(Date().timeIntervalSince1970 * 1000)
            )
            let encoded = try JSONEncoder().encode(nextMeta)
            atomicWrite(encoded, to: videoMetaURL(forKey: key))
            shouldPrune = recordWriteLocked()
        } catch {
            // ignore best-effort disk cache errors
        }
        lock.unlock()
        if shouldPrune {
            schedulePrune(kind: .videos)
        }
    }

    // MARK: - Helpers & LRU Pruning

    private enum PruneKind {
        case images
        case videos
    }

    private func touch(_ url: URL) {
        let now = Date()
        if let vals = try? url.resourceValues(forKeys: [.contentModificationDateKey]),
           let mtime = vals.contentModificationDate,
           now.timeIntervalSince(mtime) < 60 {
            return
        }
        try? fm.setAttributes([.modificationDate: now], ofItemAtPath: url.path)
    }

    private func atomicWrite(_ data: Data, to target: URL) {
        let dir = target.deletingLastPathComponent()
        try? fm.createDirectory(at: dir, withIntermediateDirectories: true)
        let tmp = dir.appendingPathComponent("\(target.lastPathComponent).tmp-\(UUID().uuidString)")
        do {
            try data.write(to: tmp, options: .atomic)
            if fm.fileExists(atPath: target.path) {
                try? fm.removeItem(at: target)
            }
            try fm.moveItem(at: tmp, to: target)
        } catch {
            try? fm.removeItem(at: tmp)
        }
    }

    private func recordWriteLocked() -> Bool {
        writeCount += 1
        let shouldPrune = (writeCount % pruneIntervalWrites == 0) && !pruning
        if shouldPrune { pruning = true }
        return shouldPrune
    }

    private func schedulePrune(kind: PruneKind) {
        DispatchQueue.global(qos: .utility).async { [weak self] in
            guard let self else { return }
            self.lock.lock()
            defer {
                self.pruning = false
                self.lock.unlock()
            }
            switch kind {
            case .images:
                self.pruneDirectoriesLocked([self.imagesDir, self.postersDir], highWater: self.imageHighWaterBytes, lowWater: self.imageLowWaterBytes)
            case .videos:
                self.pruneDirectoriesLocked([self.videosDir], highWater: self.videoHighWaterBytes, lowWater: self.videoLowWaterBytes)
            }
        }
    }

    private func pruneDirectoriesLocked(_ dirs: [URL], highWater: Int64, lowWater: Int64) {
        var entries: [(url: URL, size: Int64, mtime: Date)] = []
        var total: Int64 = 0
        for dir in dirs {
            guard let items = try? fm.contentsOfDirectory(
                at: dir,
                includingPropertiesForKeys: [.fileSizeKey, .contentModificationDateKey, .isRegularFileKey]
            ) else { continue }
            for url in items where !url.lastPathComponent.contains(".tmp-") && !url.lastPathComponent.hasSuffix(".meta.json") {
                guard let vals = try? url.resourceValues(forKeys: [.fileSizeKey, .contentModificationDateKey, .isRegularFileKey]),
                      vals.isRegularFile == true else { continue }
                let size = Int64(vals.fileSize ?? 0)
                let mtime = vals.contentModificationDate ?? .distantPast
                total += size
                entries.append((url, size, mtime))
            }
        }
        guard total > highWater else { return }
        entries.sort { $0.mtime < $1.mtime }
        for item in entries {
            if total <= lowWater { break }
            if (try? fm.removeItem(at: item.url)) != nil {
                total -= item.size
                if item.url.deletingLastPathComponent().standardizedFileURL == videosDir.standardizedFileURL {
                    let meta = item.url.deletingPathExtension().appendingPathExtension("meta.json")
                    try? fm.removeItem(at: meta)
                }
            }
        }
    }
}
