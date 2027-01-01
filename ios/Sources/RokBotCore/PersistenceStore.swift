import Foundation
import SQLite3

// MARK: - Persistence Models (UX_SPEC §9)

public struct HomeSnapshot: Sendable, Codable {
    public var v: Int = 1
    public var savedAtMs: Double
    public var agents: [AgentSummary]
    public var pinnedAgentIds: [String]
    public var sidebarSections: [SidebarSection]
    public var profileDisplayName: String?
    public var profileAvatarUrl: String?

    public init(savedAtMs: Double = Date().timeIntervalSince1970 * 1000,
                agents: [AgentSummary] = [],
                pinnedAgentIds: [String] = [],
                sidebarSections: [SidebarSection] = [],
                profileDisplayName: String? = nil,
                profileAvatarUrl: String? = nil) {
        self.savedAtMs = savedAtMs
        self.agents = agents
        self.pinnedAgentIds = pinnedAgentIds
        self.sidebarSections = sidebarSections
        self.profileDisplayName = profileDisplayName
        self.profileAvatarUrl = profileAvatarUrl
    }

    /// Snapshots older than 7 days trigger the offline banner (`UX_SPEC` §9.1).
    public func isStale(nowMs: Double = Date().timeIntervalSince1970 * 1000) -> Bool {
        (nowMs - savedAtMs) > 7 * 24 * 60 * 60 * 1000
    }
}

public struct DraftQuote: Sendable, Codable, Equatable {
    public var entryId: String
    public var excerpt: String

    public init(entryId: String, excerpt: String) {
        self.entryId = entryId
        self.excerpt = excerpt
    }
}

public struct DraftAttachment: Sendable, Codable, Equatable, Identifiable {
    public var id: String
    public var localPath: String
    public var name: String
    public var mimeType: String
    public var size: Int
    public var uploadId: String
    public var uploadedOffset: Int
    public var committedPath: String?

    public init(id: String = UUID().uuidString, localPath: String, name: String,
                mimeType: String, size: Int, uploadId: String = UUID().uuidString,
                uploadedOffset: Int = 0, committedPath: String? = nil) {
        self.id = id
        self.localPath = localPath
        self.name = name
        self.mimeType = mimeType
        self.size = size
        self.uploadId = uploadId
        self.uploadedOffset = uploadedOffset
        self.committedPath = committedPath
    }
}

public struct AgentDraft: Sendable, Codable, Equatable {
    public var text: String
    public var quote: DraftQuote?
    public var attachments: [DraftAttachment]
    public var updatedAtMs: Double

    public init(text: String = "", quote: DraftQuote? = nil,
                attachments: [DraftAttachment] = [],
                updatedAtMs: Double = Date().timeIntervalSince1970 * 1000) {
        self.text = text
        self.quote = quote
        self.attachments = attachments
        self.updatedAtMs = updatedAtMs
    }

    public var isEmpty: Bool {
        text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && quote == nil && attachments.isEmpty
    }
}

public struct NotificationReadWatermark: Sendable, Codable, Equatable {
    public var watermarkMs: Double
    public var readIds: [String]

    public init(watermarkMs: Double = 0, readIds: [String] = []) {
        self.watermarkMs = watermarkMs
        self.readIds = readIds
    }
}

public struct OutboxItem: Sendable, Codable, Equatable, Identifiable {
    public var id: String
    public var agentId: String
    public var clientNonce: String
    public var prompt: String
    public var attachmentPaths: [String]
    public var attachmentNames: [String]
    public var pendingUploads: [DraftAttachment]
    public var replyTo: String?
    public var attempts: Int
    public var nextAttemptAtMs: Double
    public var lastError: String?
    public var isPermanentFailure: Bool
    public var createdAtMs: Double

    public init(id: String = UUID().uuidString, agentId: String, clientNonce: String,
                prompt: String, attachmentPaths: [String] = [], attachmentNames: [String] = [],
                pendingUploads: [DraftAttachment] = [], replyTo: String? = nil,
                attempts: Int = 0, nextAttemptAtMs: Double = 0, lastError: String? = nil,
                isPermanentFailure: Bool = false, createdAtMs: Double = Date().timeIntervalSince1970 * 1000) {
        self.id = id
        self.agentId = agentId
        self.clientNonce = clientNonce
        self.prompt = prompt
        self.attachmentPaths = attachmentPaths
        self.attachmentNames = attachmentNames
        self.pendingUploads = pendingUploads
        self.replyTo = replyTo
        self.attempts = attempts
        self.nextAttemptAtMs = nextAttemptAtMs
        self.lastError = lastError
        self.isPermanentFailure = isPermanentFailure
        self.createdAtMs = createdAtMs
    }
}

// MARK: - SQLite Store (`rb:<hostId>:*`)

/// Thread-safe SQLite3 key/value & transcript-tail store implementing `UX_SPEC` §9.
public actor PersistenceStore {
    private nonisolated(unsafe) var db: OpaquePointer?
    private let targetURL: URL?
    private let useDefaultDatabaseURL: Bool
    private let encoder: JSONEncoder
    private let decoder: JSONDecoder
    private var tailSavesSincePrune: Int = 0
    private var knownTailKeys: Set<String> = []

    public init(databaseURL: URL? = nil) throws {
        self.encoder = JSONEncoder()
        self.decoder = JSONDecoder()
        self.targetURL = databaseURL
        self.useDefaultDatabaseURL = false
    }

    private init(useDefaultDatabaseURL: Bool) {
        self.encoder = JSONEncoder()
        self.decoder = JSONDecoder()
        self.targetURL = nil
        self.useDefaultDatabaseURL = useDefaultDatabaseURL
    }

    /// Creates a store whose default file-backed SQLite database opens lazily inside the actor off `@MainActor`.
    public static func makeDefault() -> PersistenceStore {
        PersistenceStore(useDefaultDatabaseURL: true)
    }

    public func isDatabaseOpen() -> Bool {
        db != nil
    }

    private func ensureOpened() throws -> OpaquePointer? {
        if let db { return db }

        let resolvedURL: URL? = useDefaultDatabaseURL ? Self.defaultDatabaseURL() : targetURL
        do {
            let handle = try Self.openAndMigrate(url: resolvedURL)
            self.db = handle
            return handle
        } catch {
            if useDefaultDatabaseURL {
                // Mirror prior in-memory fallback when default app-support storage cannot be opened.
                if let fallback = try? Self.openAndMigrate(url: nil) {
                    self.db = fallback
                    return fallback
                }
            }
            throw error
        }
    }

    private static func openAndMigrate(url: URL?) throws -> OpaquePointer? {
        let path: String
        if let url {
            try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
            path = url.path
        } else {
            path = ":memory:"
        }

        var handle: OpaquePointer?
        if sqlite3_open_v2(path, &handle, SQLITE_OPEN_CREATE | SQLITE_OPEN_READWRITE | SQLITE_OPEN_FULLMUTEX, nil) != SQLITE_OK {
            let msg = handle.flatMap { String(cString: sqlite3_errmsg($0)) } ?? "open failed"
            if let handle { sqlite3_close(handle) }
            throw RokBotError.validation("SQLite open failed: \(msg)")
        }
        do {
            try Self.migrate(db: handle)
        } catch {
            if let handle { sqlite3_close(handle) }
            throw error
        }
        return handle
    }

    deinit {
        if let db { sqlite3_close(db) }
    }

    public static func defaultDatabaseURL() -> URL {
        let fm = FileManager.default
        let base = fm.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? fm.temporaryDirectory
        return resolveDatabaseURL(baseDirectory: base, fileManager: fm)
    }

    package static func resolveDatabaseURL(baseDirectory base: URL, fileManager fm: FileManager = .default) -> URL {
        let newDir = base.appendingPathComponent("RokBot", isDirectory: true)
        let newURL = newDir.appendingPathComponent("rokbot-cache.sqlite")
        let legacyDir = base.appendingPathComponent("RokBotNative", isDirectory: true)
        let legacyURL = legacyDir.appendingPathComponent("rokbot-cache.sqlite")

        if !fm.fileExists(atPath: newURL.path), fm.fileExists(atPath: legacyURL.path) {
            var movedPairs: [(src: URL, dst: URL)] = []
            do {
                try fm.createDirectory(at: newDir, withIntermediateDirectories: true)
                for fileName in ["rokbot-cache.sqlite", "rokbot-cache.sqlite-wal", "rokbot-cache.sqlite-shm"] {
                    let src = legacyDir.appendingPathComponent(fileName)
                    let dst = newDir.appendingPathComponent(fileName)
                    if fm.fileExists(atPath: src.path) {
                        try fm.moveItem(at: src, to: dst)
                        movedPairs.append((src: src, dst: dst))
                    }
                }
            } catch {
                // Roll back any partially moved files so WAL/SHM never strand away from the main DB,
                // and never leave a partial state that would recreate an empty DB at legacyURL.
                for moved in movedPairs.reversed() {
                    try? fm.moveItem(at: moved.dst, to: moved.src)
                }
                if fm.fileExists(atPath: legacyURL.path) {
                    return legacyURL
                }
                if fm.fileExists(atPath: newURL.path) {
                    return newURL
                }
                return legacyURL
            }
        }
        return newURL
    }

    private static func migrate(db: OpaquePointer?) throws {
        let pragmas = """
        PRAGMA journal_mode=WAL;
        PRAGMA synchronous=NORMAL;
        PRAGMA busy_timeout=3000;
        """
        var pragmaErr: UnsafeMutablePointer<CChar>?
        if sqlite3_exec(db, pragmas, nil, nil, &pragmaErr) != SQLITE_OK {
            let msg = pragmaErr.map { String(cString: $0) } ?? "pragma setup failed"
            sqlite3_free(pragmaErr)
            throw RokBotError.validation("SQLite pragma failed: \(msg)")
        }

        let sql = """
        CREATE TABLE IF NOT EXISTS kv_store (
            key TEXT PRIMARY KEY NOT NULL,
            value BLOB NOT NULL,
            updated_at REAL NOT NULL
        );
        CREATE TABLE IF NOT EXISTS tail_cache (
            host_id TEXT NOT NULL,
            agent_id TEXT NOT NULL,
            entries BLOB NOT NULL,
            last_accessed REAL NOT NULL,
            PRIMARY KEY (host_id, agent_id)
        );
        """
        var err: UnsafeMutablePointer<CChar>?
        if sqlite3_exec(db, sql, nil, nil, &err) != SQLITE_OK {
            let msg = err.map { String(cString: $0) } ?? "migrate failed"
            sqlite3_free(err)
            throw RokBotError.validation("SQLite migrate failed: \(msg)")
        }
    }

    // MARK: Key helpers (`rb:<hostId>:...`)

    public static func key(_ hostId: String, _ suffix: String) -> String {
        "rb:\(hostId):\(suffix)"
    }

    public static func globalKey(_ suffix: String) -> String {
        "rb:global:\(suffix)"
    }

    // MARK: Home Snapshot (§9.1)

    public func saveHomeSnapshot(_ snapshot: HomeSnapshot, hostId: String) throws {
        try setCodable(snapshot, forKey: Self.key(hostId, "home"))
    }

    public func loadHomeSnapshot(hostId: String) -> HomeSnapshot? {
        getCodable(HomeSnapshot.self, forKey: Self.key(hostId, "home"))
    }

    // MARK: Per-chat Tail Cache (§9.1, max 80 entries, LRU 30 chats)

    public func currentJournalMode() -> String {
        guard let db = try? ensureOpened() else { return "" }
        let sql = "PRAGMA journal_mode;"
        var stmt: OpaquePointer?
        guard sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK else { return "" }
        defer { sqlite3_finalize(stmt) }
        guard sqlite3_step(stmt) == SQLITE_ROW, let ptr = sqlite3_column_text(stmt, 0) else { return "" }
        return String(cString: ptr).lowercased()
    }

    public func saveTail(_ entries: [TranscriptEntry], hostId: String, agentId: String) throws {
        let db = try ensureOpened()
        let trimmed = Array(entries.suffix(80))
        let data = try encoder.encode(trimmed)
        let now = Date().timeIntervalSince1970 * 1000
        let compositeKey = "\(hostId)\u{0}\(agentId)"
        let isNewKey = knownTailKeys.insert(compositeKey).inserted
        tailSavesSincePrune += 1
        let shouldPrune = isNewKey || tailSavesSincePrune >= 20

        var beginErr: UnsafeMutablePointer<CChar>?
        guard sqlite3_exec(db, "BEGIN IMMEDIATE;", nil, nil, &beginErr) == SQLITE_OK else {
            let msg = beginErr.map { String(cString: $0) } ?? "begin failed"
            sqlite3_free(beginErr)
            if isNewKey {
                knownTailKeys.remove(compositeKey)
            }
            throw RokBotError.validation("SQLite begin transaction failed: \(msg)")
        }
        var committed = false
        defer {
            if !committed {
                sqlite3_exec(db, "ROLLBACK;", nil, nil, nil)
                if isNewKey {
                    knownTailKeys.remove(compositeKey)
                }
            }
        }

        let sql = "INSERT OR REPLACE INTO tail_cache (host_id, agent_id, entries, last_accessed) VALUES (?, ?, ?, ?);"
        var stmt: OpaquePointer?
        guard sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK else {
            let msg = db.flatMap { String(cString: sqlite3_errmsg($0)) } ?? "prepare failed"
            throw RokBotError.validation("SQLite tail prepare failed: \(msg)")
        }
        defer { sqlite3_finalize(stmt) }
        bindText(stmt, 1, hostId)
        bindText(stmt, 2, agentId)
        _ = data.withUnsafeBytes { raw in
            sqlite3_bind_blob(stmt, 3, raw.baseAddress, Int32(data.count), SQLITE_TRANSIENT)
        }
        sqlite3_bind_double(stmt, 4, now)
        guard sqlite3_step(stmt) == SQLITE_DONE else {
            let msg = db.flatMap { String(cString: sqlite3_errmsg($0)) } ?? "write failed"
            throw RokBotError.validation("SQLite tail write failed: \(msg)")
        }

        var evictedAgentIds: [String] = []
        if shouldPrune {
            evictedAgentIds = try pruneTailLRU(db: db, hostId: hostId, keep: 30)
        }

        var commitErr: UnsafeMutablePointer<CChar>?
        guard sqlite3_exec(db, "COMMIT;", nil, nil, &commitErr) == SQLITE_OK else {
            let msg = commitErr.map { String(cString: $0) } ?? "commit failed"
            sqlite3_free(commitErr)
            throw RokBotError.validation("SQLite commit failed: \(msg)")
        }
        committed = true
        if shouldPrune {
            tailSavesSincePrune = 0
            for evictedAgentId in evictedAgentIds {
                knownTailKeys.remove("\(hostId)\u{0}\(evictedAgentId)")
            }
        }
    }

    public func loadTail(hostId: String, agentId: String) -> [TranscriptEntry] {
        guard let db = try? ensureOpened() else { return [] }
        let sql = "SELECT entries FROM tail_cache WHERE host_id = ? AND agent_id = ? LIMIT 1;"
        var stmt: OpaquePointer?
        guard sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK else { return [] }
        defer { sqlite3_finalize(stmt) }
        bindText(stmt, 1, hostId)
        bindText(stmt, 2, agentId)
        guard sqlite3_step(stmt) == SQLITE_ROW, let ptr = sqlite3_column_blob(stmt, 0) else { return [] }
        let len = Int(sqlite3_column_bytes(stmt, 0))
        let data = Data(bytes: ptr, count: len)
        return (try? decoder.decode([TranscriptEntry].self, from: data)) ?? []
    }

    public func deleteTail(hostId: String, agentId: String) {
        knownTailKeys.remove("\(hostId)\u{0}\(agentId)")
        guard let db = try? ensureOpened() else { return }
        let sql = "DELETE FROM tail_cache WHERE host_id = ? AND agent_id = ?;"
        var stmt: OpaquePointer?
        guard sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK else { return }
        defer { sqlite3_finalize(stmt) }
        bindText(stmt, 1, hostId)
        bindText(stmt, 2, agentId)
        sqlite3_step(stmt)
    }

    public func tailCount(hostId: String) -> Int {
        guard let db = try? ensureOpened() else { return 0 }
        let sql = "SELECT COUNT(*) FROM tail_cache WHERE host_id = ?;"
        var stmt: OpaquePointer?
        guard sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK else { return 0 }
        defer { sqlite3_finalize(stmt) }
        bindText(stmt, 1, hostId)
        guard sqlite3_step(stmt) == SQLITE_ROW else { return 0 }
        return Int(sqlite3_column_int(stmt, 0))
    }

    private func pruneTailLRU(db: OpaquePointer?, hostId: String, keep: Int) throws -> [String] {
        let selectSQL = """
        SELECT agent_id FROM tail_cache WHERE host_id = ? AND agent_id NOT IN (
            SELECT agent_id FROM tail_cache WHERE host_id = ? ORDER BY last_accessed DESC LIMIT ?
        );
        """
        var selectStmt: OpaquePointer?
        guard sqlite3_prepare_v2(db, selectSQL, -1, &selectStmt, nil) == SQLITE_OK else {
            let msg = db.flatMap { String(cString: sqlite3_errmsg($0)) } ?? "prune select prepare failed"
            throw RokBotError.validation("SQLite tail prune select prepare failed: \(msg)")
        }
        defer { sqlite3_finalize(selectStmt) }
        bindText(selectStmt, 1, hostId)
        bindText(selectStmt, 2, hostId)
        sqlite3_bind_int(selectStmt, 3, Int32(keep))

        var evictedAgentIds: [String] = []
        while true {
            let rc = sqlite3_step(selectStmt)
            if rc == SQLITE_ROW {
                if let ptr = sqlite3_column_text(selectStmt, 0) {
                    evictedAgentIds.append(String(cString: ptr))
                }
            } else if rc == SQLITE_DONE {
                break
            } else {
                let msg = db.flatMap { String(cString: sqlite3_errmsg($0)) } ?? "prune select failed"
                throw RokBotError.validation("SQLite tail prune select failed: \(msg)")
            }
        }

        guard !evictedAgentIds.isEmpty else {
            return []
        }

        let sql = """
        DELETE FROM tail_cache WHERE host_id = ? AND agent_id NOT IN (
            SELECT agent_id FROM tail_cache WHERE host_id = ? ORDER BY last_accessed DESC LIMIT ?
        );
        """
        var stmt: OpaquePointer?
        guard sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK else {
            let msg = db.flatMap { String(cString: sqlite3_errmsg($0)) } ?? "prune prepare failed"
            throw RokBotError.validation("SQLite tail prune prepare failed: \(msg)")
        }
        defer { sqlite3_finalize(stmt) }
        bindText(stmt, 1, hostId)
        bindText(stmt, 2, hostId)
        sqlite3_bind_int(stmt, 3, Int32(keep))
        guard sqlite3_step(stmt) == SQLITE_DONE else {
            let msg = db.flatMap { String(cString: sqlite3_errmsg($0)) } ?? "prune failed"
            throw RokBotError.validation("SQLite tail prune failed: \(msg)")
        }
        return evictedAgentIds
    }

    // MARK: Drafts (§9.2)

    public func saveDraft(_ draft: AgentDraft, hostId: String, agentId: String) throws {
        let k = Self.key(hostId, "draft:\(agentId)")
        if draft.isEmpty {
            deleteKey(k)
        } else {
            try setCodable(draft, forKey: k)
        }
    }

    public func loadDraft(hostId: String, agentId: String) -> AgentDraft? {
        getCodable(AgentDraft.self, forKey: Self.key(hostId, "draft:\(agentId)"))
    }

    public func loadAllDrafts(hostId: String) -> [String: AgentDraft] {
        let prefix = Self.key(hostId, "draft:")
        let rows = listKeys(withPrefix: prefix)
        var out: [String: AgentDraft] = [:]
        for (k, data) in rows {
            let agentId = String(k.dropFirst(prefix.count))
            if let d = try? decoder.decode(AgentDraft.self, from: data), !d.isEmpty {
                out[agentId] = d
            }
        }
        return out
    }

    public func deleteDraft(hostId: String, agentId: String) {
        deleteKey(Self.key(hostId, "draft:\(agentId)"))
    }

    // MARK: Failed-send Outbox (§9.3)

    public func saveOutbox(_ items: [OutboxItem], hostId: String) throws {
        try setCodable(items, forKey: Self.key(hostId, "outbox"))
    }

    public func loadOutbox(hostId: String) -> [OutboxItem] {
        getCodable([OutboxItem].self, forKey: Self.key(hostId, "outbox")) ?? []
    }

    // MARK: Section Collapse (§9.4)

    public func saveSectionCollapse(_ state: SectionCollapseState, hostId: String) throws {
        try setCodable(state, forKey: Self.key(hostId, "sections"))
    }

    public func loadSectionCollapse(hostId: String) -> SectionCollapseState {
        getCodable(SectionCollapseState.self, forKey: Self.key(hostId, "sections")) ?? SectionCollapseState()
    }

    // MARK: Notification Read Watermark

    public func saveNotificationWatermark(_ watermark: NotificationReadWatermark, hostId: String) throws {
        try setCodable(watermark, forKey: Self.key(hostId, "notifWatermark"))
    }

    public func loadNotificationWatermark(hostId: String) -> NotificationReadWatermark {
        getCodable(NotificationReadWatermark.self, forKey: Self.key(hostId, "notifWatermark")) ?? NotificationReadWatermark()
    }

    // MARK: Global / Host Metadata (§9.5)

    public func saveHostProfile(_ profile: HostProfile?) throws {
        let key = Self.globalKey("activeHost")
        if let profile {
            try setCodable(profile, forKey: key)
            try setCodable(profile.hostId, forKey: Self.globalKey("lastHostId"))
        } else {
            deleteKey(key)
        }
    }

    public func loadHostProfile() -> HostProfile? {
        getCodable(HostProfile.self, forKey: Self.globalKey("activeHost"))
    }

    public func saveAppearance(_ appearance: AppAppearance) throws {
        try setCodable(appearance.rawValue, forKey: Self.globalKey("appearance"))
    }

    public func loadAppearance() -> AppAppearance {
        guard let raw = getCodable(String.self, forKey: Self.globalKey("appearance")),
              let val = AppAppearance(rawValue: raw) else { return .system }
        return val
    }

    public func saveLanguage(_ language: AppLanguage) throws {
        try setCodable(language.rawValue, forKey: Self.globalKey("language"))
    }

    public func loadLanguage() -> AppLanguage {
        guard let raw = getCodable(String.self, forKey: Self.globalKey("language")),
              !raw.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return .system }
        return AppLanguage.fromCode(raw)
    }

    public func saveGlobalAvatarStyle(_ style: BotAvatarStyle) throws {
        try setCodable(style.rawValue, forKey: Self.globalKey("avatarStyle"))
    }

    public func loadGlobalAvatarStyle() -> BotAvatarStyle {
        let raw = getCodable(String.self, forKey: Self.globalKey("avatarStyle"))
        return BotAvatarStyle.from(id: raw)
    }

    public func saveLastEventId(_ id: String?, hostId: String, stream: String) throws {
        let key = Self.key(hostId, "lastEventId:\(stream)")
        if let id {
            try setCodable(id, forKey: key)
        } else {
            deleteKey(key)
        }
    }

    public func loadLastEventId(hostId: String, stream: String) -> String? {
        getCodable(String.self, forKey: Self.key(hostId, "lastEventId:\(stream)"))
    }

    public func saveSuggestionsDismissedAt(_ ts: Double, hostId: String, agentId: String) throws {
        try setCodable(ts, forKey: Self.key(hostId, "suggestionsDismissedAt:\(agentId)"))
    }

    public func loadSuggestionsDismissedAt(hostId: String, agentId: String) -> Double? {
        getCodable(Double.self, forKey: Self.key(hostId, "suggestionsDismissedAt:\(agentId)"))
    }

    // MARK: Per-Bot Voice Preference & App Preferences (Round 7)

    public func saveVoicePreference(_ pref: VoicePreference?, hostId: String, agentId: String) throws {
        let k = Self.key(hostId, "voicePref:\(agentId)")
        if let pref {
            try setCodable(pref, forKey: k)
        } else {
            deleteKey(k)
        }
    }

    public func loadVoicePreference(hostId: String, agentId: String) -> VoicePreference? {
        getCodable(VoicePreference.self, forKey: Self.key(hostId, "voicePref:\(agentId)"))
    }

    public func saveHapticsEnabled(_ enabled: Bool) throws {
        try setCodable(enabled, forKey: Self.globalKey("hapticsEnabled"))
    }

    public func loadHapticsEnabled() -> Bool {
        getCodable(Bool.self, forKey: Self.globalKey("hapticsEnabled")) ?? true
    }

    public func saveBotColorInChat(_ enabled: Bool) throws {
        try setCodable(enabled, forKey: Self.globalKey("botColorInChat"))
    }

    public func loadBotColorInChat() -> Bool {
        getCodable(Bool.self, forKey: Self.globalKey("botColorInChat")) ?? false
    }

    public func saveStreamingReplies(_ enabled: Bool) throws {
        try setCodable(enabled, forKey: Self.globalKey("streamingReplies"))
    }

    public func loadStreamingReplies() -> Bool {
        getCodable(Bool.self, forKey: Self.globalKey("streamingReplies")) ?? false
    }

    // MARK: Multi-Account & Onboarding (Round 16)

    private static func normalizedHostUrl(_ raw: String) -> String {
        var clean = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        while clean.hasSuffix("/") {
            clean.removeLast()
        }
        if let url = URL(string: clean),
           let scheme = url.scheme?.lowercased(),
           let host = url.host?.lowercased() {
            var base = "\(scheme)://\(host)"
            if let port = url.port {
                base += ":\(port)"
            }
            let path = url.path.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
            if !path.isEmpty {
                base += "/\(path)"
            }
            return base
        }
        return clean.lowercased()
    }

    private static func deduplicatedSavedAccounts(_ accounts: [SavedAccount]) -> [SavedAccount] {
        struct AccountDedupKey: Hashable {
            let host: String
            let username: String
        }
        var bestByKey: [AccountDedupKey: SavedAccount] = [:]
        for entry in accounts {
            let key = AccountDedupKey(
                host: normalizedHostUrl(entry.hostUrl),
                username: entry.username.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            )
            if let existing = bestByKey[key] {
                if entry.updatedAtMs > existing.updatedAtMs {
                    var winner = entry
                    if winner.customLabel.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                       !existing.customLabel.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        winner.customLabel = existing.customLabel
                    }
                    if winner.avatarDataUrl == nil {
                        winner.avatarDataUrl = existing.avatarDataUrl
                    }
                    bestByKey[key] = winner
                }
            } else {
                bestByKey[key] = entry
            }
        }
        return bestByKey.values.sorted { $0.updatedAtMs > $1.updatedAtMs }
    }

    public func saveSavedAccounts(_ accounts: [SavedAccount]) throws {
        let deduped = Self.deduplicatedSavedAccounts(accounts)
        try setCodable(deduped, forKey: Self.globalKey("savedAccounts"))
    }

    public func loadSavedAccounts() -> [SavedAccount] {
        if let list = getCodable([SavedAccount].self, forKey: Self.globalKey("savedAccounts")) {
            let deduped = Self.deduplicatedSavedAccounts(list)
            if deduped.count != list.count {
                try? setCodable(deduped, forKey: Self.globalKey("savedAccounts"))
            }
            return deduped
        }
        // Migrate any legacy UserDefaults savedAccounts.v1 entries once
        if let legacyData = UserDefaults.standard.data(forKey: "rokbot.savedAccounts.v1"),
           let legacy = try? decoder.decode([SavedAccount].self, from: legacyData),
           !legacy.isEmpty {
            let deduped = Self.deduplicatedSavedAccounts(legacy)
            try? saveSavedAccounts(deduped)
            return deduped
        }
        return []
    }

    public func hasCompletedOnboarding(accountKey: String = "default") -> Bool {
        if getCodable(Bool.self, forKey: Self.globalKey("onboardingDone:\(accountKey)")) == true {
            return true
        }
        return getCodable(Bool.self, forKey: Self.globalKey("onboardingDone")) ?? false
    }

    public func setCompletedOnboarding(_ completed: Bool, accountKey: String = "default") throws {
        try setCodable(completed, forKey: Self.globalKey("onboardingDone:\(accountKey)"))
        try setCodable(completed, forKey: Self.globalKey("onboardingDone"))
    }

    public func purgeHostData(hostId: String) {
        let tailPrefix = "\(hostId)\u{0}"
        knownTailKeys = knownTailKeys.filter { !$0.hasPrefix(tailPrefix) }
        guard let db = try? ensureOpened() else { return }
        let prefix = "rb:\(hostId):"
        let sql1 = "DELETE FROM kv_store WHERE key LIKE ? ESCAPE '\\';"
        var stmt1: OpaquePointer?
        if sqlite3_prepare_v2(db, sql1, -1, &stmt1, nil) == SQLITE_OK {
            bindText(stmt1, 1, Self.escapedLikePattern(prefix: prefix))
            sqlite3_step(stmt1)
            sqlite3_finalize(stmt1)
        }
        let sql2 = "DELETE FROM tail_cache WHERE host_id = ?;"
        var stmt2: OpaquePointer?
        if sqlite3_prepare_v2(db, sql2, -1, &stmt2, nil) == SQLITE_OK {
            bindText(stmt2, 1, hostId)
            sqlite3_step(stmt2)
            sqlite3_finalize(stmt2)
        }
    }

    package func knownTailKeysCountForTesting() -> Int {
        knownTailKeys.count
    }

    package func hasKnownTailKeyForTesting(hostId: String, agentId: String) -> Bool {
        knownTailKeys.contains("\(hostId)\u{0}\(agentId)")
    }

    public func purgeAgentData(hostId: String, agentId: String) {
        deleteDraft(hostId: hostId, agentId: agentId)
        deleteTail(hostId: hostId, agentId: agentId)
        var outbox = loadOutbox(hostId: hostId)
        outbox.removeAll { $0.agentId == agentId }
        try? saveOutbox(outbox, hostId: hostId)
    }

    // MARK: Low-level SQLite KV

    private func setCodable<T: Encodable>(_ value: T, forKey key: String) throws {
        let db = try ensureOpened()
        let data = try encoder.encode(value)
        let now = Date().timeIntervalSince1970 * 1000
        let sql = "INSERT OR REPLACE INTO kv_store (key, value, updated_at) VALUES (?, ?, ?);"
        var stmt: OpaquePointer?
        guard sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK else {
            throw RokBotError.validation("SQLite prepare failed")
        }
        defer { sqlite3_finalize(stmt) }
        bindText(stmt, 1, key)
        _ = data.withUnsafeBytes { raw in
            sqlite3_bind_blob(stmt, 2, raw.baseAddress, Int32(data.count), SQLITE_TRANSIENT)
        }
        sqlite3_bind_double(stmt, 3, now)
        guard sqlite3_step(stmt) == SQLITE_DONE else {
            throw RokBotError.validation("SQLite write failed")
        }
    }

    private func getCodable<T: Decodable>(_ type: T.Type, forKey key: String) -> T? {
        guard let db = try? ensureOpened() else { return nil }
        let sql = "SELECT value FROM kv_store WHERE key = ? LIMIT 1;"
        var stmt: OpaquePointer?
        guard sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK else { return nil }
        defer { sqlite3_finalize(stmt) }
        bindText(stmt, 1, key)
        guard sqlite3_step(stmt) == SQLITE_ROW, let ptr = sqlite3_column_blob(stmt, 0) else { return nil }
        let len = Int(sqlite3_column_bytes(stmt, 0))
        let data = Data(bytes: ptr, count: len)
        return try? decoder.decode(T.self, from: data)
    }

    private static func escapedLikePattern(prefix: String) -> String {
        var escaped = ""
        escaped.reserveCapacity(prefix.count + 4)
        for ch in prefix {
            switch ch {
            case "\\", "%", "_":
                escaped.append("\\")
                escaped.append(ch)
            default:
                escaped.append(ch)
            }
        }
        return escaped + "%"
    }

    private func listKeys(withPrefix prefix: String) -> [(String, Data)] {
        guard let db = try? ensureOpened() else { return [] }
        let sql = "SELECT key, value FROM kv_store WHERE key LIKE ? ESCAPE '\\';"
        var stmt: OpaquePointer?
        guard sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK else { return [] }
        defer { sqlite3_finalize(stmt) }
        bindText(stmt, 1, Self.escapedLikePattern(prefix: prefix))
        var rows: [(String, Data)] = []
        while sqlite3_step(stmt) == SQLITE_ROW {
            guard let kPtr = sqlite3_column_text(stmt, 0), let vPtr = sqlite3_column_blob(stmt, 1) else { continue }
            let key = String(cString: kPtr)
            let len = Int(sqlite3_column_bytes(stmt, 1))
            rows.append((key, Data(bytes: vPtr, count: len)))
        }
        return rows
    }

    private func deleteKey(_ key: String) {
        guard let db = try? ensureOpened() else { return }
        let sql = "DELETE FROM kv_store WHERE key = ?;"
        var stmt: OpaquePointer?
        guard sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK else { return }
        defer { sqlite3_finalize(stmt) }
        bindText(stmt, 1, key)
        sqlite3_step(stmt)
    }

    private func bindText(_ stmt: OpaquePointer?, _ index: Int32, _ text: String) {
        sqlite3_bind_text(stmt, index, text, -1, SQLITE_TRANSIENT)
    }
}

private let SQLITE_TRANSIENT = unsafeBitCast(-1, to: sqlite3_destructor_type.self)
