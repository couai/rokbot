package dev.rokbot.app.data.local

import android.content.Context
import androidx.room.Dao
import androidx.room.Database
import androidx.room.Entity
import androidx.room.Insert
import androidx.room.OnConflictStrategy
import androidx.room.PrimaryKey
import androidx.room.Query
import androidx.room.Room
import androidx.room.RoomDatabase
import androidx.room.migration.Migration
import androidx.room.withTransaction
import androidx.sqlite.db.SupportSQLiteDatabase
import dev.rokbot.app.data.model.AgentSummary
import dev.rokbot.app.data.model.HostSettings
import dev.rokbot.app.data.model.SavedAccountRecord
import dev.rokbot.app.data.remote.HostEventDecoder
import dev.rokbot.nativeapp.ConnectionHistory
import dev.rokbot.nativeapp.Storage
import kotlinx.coroutines.flow.Flow
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import java.io.File
import java.security.MessageDigest
import java.util.UUID

object HostKeyHelper {
    fun hostId(gatewayUrl: String?, deviceId: String?, userKey: String? = null): String {
        val cleanUrl = gatewayUrl.orEmpty().trim().trimEnd('/').lowercase()
        val cleanDev = deviceId.orEmpty().trim()
        val cleanUser = userKey.orEmpty().trim().lowercase()
        val identity = cleanDev.ifBlank { cleanUser }
        val raw = "$cleanUrl|$identity"
        if (raw == "|") return "default"
        val digest = MessageDigest.getInstance("SHA-256").digest(raw.toByteArray(Charsets.UTF_8))
        return digest.joinToString("") { "%02x".format(it) }.take(16)
    }

    fun scopedKey(hostId: String, key: String): String = "$hostId:$key"
}

@Serializable
data class DraftAttachment(
    val localUri: String = "",
    val name: String = "",
    val size: Long = 0L,
    val mimeType: String? = null,
    val committedPath: String? = null,
    val uploadId: String = "",
    val durationMs: Long? = null,
    val width: Int? = null,
    val height: Int? = null
)

@Serializable
data class PendingUploadItem(
    val uploadId: String = "",
    val localUri: String = "",
    val name: String = "",
    val size: Long = 0L,
    val committedPath: String? = null,
    val mimeType: String? = null,
    val durationMs: Long? = null,
    val width: Int? = null,
    val height: Int? = null
)

@Entity(tableName = "home_snapshots")
data class HomeSnapshotEntity(
    @PrimaryKey val hostId: String,
    val agentsJson: String,
    val hostSettingsJson: String,
    val profileName: String?,
    val profileAvatarUrl: String?,
    val savedAt: Long
)

@Entity(tableName = "cached_transcripts")
data class CachedTranscriptEntity(
    @PrimaryKey val cacheKey: String, // "$hostId:$agentId"
    val hostId: String,
    val agentId: String,
    val entriesJson: String,
    val updatedAt: Long
)

@Entity(tableName = "drafts")
data class DraftEntity(
    @PrimaryKey val draftKey: String, // "$hostId:$agentId"
    val hostId: String,
    val agentId: String,
    val text: String,
    val quoteEntryId: String?,
    val quoteExcerpt: String?,
    val attachmentsJson: String,
    val updatedAt: Long
)

@Entity(tableName = "outbox")
data class OutboxItemEntity(
    @PrimaryKey val id: String,
    val hostId: String,
    val agentId: String,
    val clientNonce: String,
    val prompt: String,
    val attachmentPathsJson: String,
    val attachmentNamesJson: String,
    val pendingUploadsJson: String,
    val attempts: Int,
    val nextAttemptAt: Long,
    val lastError: String?,
    val permanentFailure: Boolean,
    val createdAt: Long,
    val replyTo: String? = null
)

@Entity(tableName = "section_collapse")
data class SectionCollapseEntity(
    @PrimaryKey val collapseKey: String, // "$hostId:$sectionKey"
    val hostId: String,
    val sectionKey: String,
    val collapsed: Boolean
)

@Dao
interface HomeSnapshotDao {
    @Query("SELECT * FROM home_snapshots WHERE hostId = :hostId LIMIT 1")
    suspend fun getSnapshot(hostId: String): HomeSnapshotEntity?

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsertSnapshot(entity: HomeSnapshotEntity)

    @Query("DELETE FROM home_snapshots WHERE hostId = :hostId")
    suspend fun deleteForHost(hostId: String)
}

@Dao
interface TranscriptCacheDao {
    @Query("SELECT * FROM cached_transcripts WHERE cacheKey = :cacheKey LIMIT 1")
    suspend fun getTranscript(cacheKey: String): CachedTranscriptEntity?

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsertTranscript(entity: CachedTranscriptEntity)

    @Query("DELETE FROM cached_transcripts WHERE cacheKey = :cacheKey")
    suspend fun deleteTranscript(cacheKey: String)

    @Query("DELETE FROM cached_transcripts WHERE hostId = :hostId")
    suspend fun deleteForHost(hostId: String)

    @Query(
        """
        DELETE FROM cached_transcripts
        WHERE hostId = :hostId AND cacheKey NOT IN (
            SELECT cacheKey FROM cached_transcripts WHERE hostId = :hostId ORDER BY updatedAt DESC LIMIT 30
        )
        """
    )
    suspend fun pruneLru(hostId: String)
}

@Dao
interface DraftDao {
    @Query("SELECT * FROM drafts WHERE hostId = :hostId")
    fun observeDrafts(hostId: String): Flow<List<DraftEntity>>

    @Query("SELECT * FROM drafts WHERE draftKey = :draftKey LIMIT 1")
    suspend fun getDraft(draftKey: String): DraftEntity?

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsertDraft(entity: DraftEntity)

    @Query("DELETE FROM drafts WHERE draftKey = :draftKey")
    suspend fun deleteDraft(draftKey: String)

    @Query("DELETE FROM drafts WHERE hostId = :hostId")
    suspend fun deleteForHost(hostId: String)
}

@Dao
interface OutboxDao {
    @Query("SELECT * FROM outbox WHERE hostId = :hostId ORDER BY createdAt ASC")
    fun observeOutbox(hostId: String): Flow<List<OutboxItemEntity>>

    @Query("SELECT * FROM outbox WHERE hostId = :hostId ORDER BY createdAt ASC")
    suspend fun getOutbox(hostId: String): List<OutboxItemEntity>

    @Query("SELECT * FROM outbox WHERE hostId = :hostId AND agentId = :agentId ORDER BY createdAt ASC")
    suspend fun getOutboxForAgent(hostId: String, agentId: String): List<OutboxItemEntity>

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsertItem(item: OutboxItemEntity)

    @Query("DELETE FROM outbox WHERE id = :id")
    suspend fun deleteItem(id: String)

    @Query("DELETE FROM outbox WHERE hostId = :hostId AND agentId = :agentId")
    suspend fun deleteForAgent(hostId: String, agentId: String)

    @Query("DELETE FROM outbox WHERE hostId = :hostId")
    suspend fun deleteForHost(hostId: String)
}

@Dao
interface SectionCollapseDao {
    @Query("SELECT * FROM section_collapse WHERE hostId = :hostId")
    fun observeSections(hostId: String): Flow<List<SectionCollapseEntity>>

    @Query("SELECT * FROM section_collapse WHERE hostId = :hostId")
    suspend fun getSections(hostId: String): List<SectionCollapseEntity>

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsertSection(entity: SectionCollapseEntity)

    @Query("DELETE FROM section_collapse WHERE collapseKey = :collapseKey")
    suspend fun deleteSection(collapseKey: String)

    @Query("DELETE FROM section_collapse WHERE hostId = :hostId AND sectionKey = :sectionKey")
    suspend fun deleteSectionByKey(hostId: String, sectionKey: String)

    @Query("DELETE FROM section_collapse WHERE hostId = :hostId")
    suspend fun deleteForHost(hostId: String)
}

@Database(
    entities = [
        HomeSnapshotEntity::class,
        CachedTranscriptEntity::class,
        DraftEntity::class,
        OutboxItemEntity::class,
        SectionCollapseEntity::class
    ],
    version = 2,
    exportSchema = true
)
abstract class LocalCacheDb : RoomDatabase() {
    abstract fun homeSnapshotDao(): HomeSnapshotDao
    abstract fun transcriptCacheDao(): TranscriptCacheDao
    abstract fun draftDao(): DraftDao
    abstract fun outboxDao(): OutboxDao
    abstract fun sectionCollapseDao(): SectionCollapseDao

    suspend fun clearHostCache(hostId: String) {
        withTransaction {
            homeSnapshotDao().deleteForHost(hostId)
            transcriptCacheDao().deleteForHost(hostId)
            draftDao().deleteForHost(hostId)
            outboxDao().deleteForHost(hostId)
            sectionCollapseDao().deleteForHost(hostId)
        }
    }

    companion object {
        @Volatile
        private var instance: LocalCacheDb? = null

        val MIGRATION_1_2 = object : Migration(1, 2) {
            override fun migrate(db: SupportSQLiteDatabase) {
                db.execSQL("ALTER TABLE outbox ADD COLUMN replyTo TEXT")
            }
        }

        fun getInstance(context: Context): LocalCacheDb {
            return instance ?: synchronized(this) {
                instance ?: Room.databaseBuilder(
                    context.applicationContext,
                    LocalCacheDb::class.java,
                    "rokbot_native_cache.db"
                ).addMigrations(MIGRATION_1_2)
                    .fallbackToDestructiveMigration(dropAllTables = true)
                    .build()
                    .also { instance = it }
            }
        }
    }
}

/**
 * Persists signed-in accounts (`SavedAccountRecord`) alongside `ConnectionHistory` so existing
 * single-account sessions and Keystore-sealed multi-account credentials coexist cleanly.
 */
object SavedAccountStore {
    private const val PREF_SAVED_ACCOUNTS = "saved_accounts_v1"

    fun normalizeHostUrl(hostUrl: String): String =
        hostUrl.trim().trimEnd('/').lowercase()

    internal fun dedupeKey(hostUrl: String, username: String, fallbackId: String): String {
        val normHost = normalizeHostUrl(hostUrl)
        val normUser = username.trim().lowercase()
        return if (normHost.isNotBlank() || normUser.isNotBlank()) {
            "$normHost|$normUser"
        } else {
            "id:$fallbackId"
        }
    }

    fun dedupe(records: List<SavedAccountRecord>): List<SavedAccountRecord> {
        val byKey = LinkedHashMap<String, SavedAccountRecord>()
        for (raw in records) {
            val normalized = raw.copy(
                hostUrl = normalizeHostUrl(raw.hostUrl),
                username = raw.username.trim(),
                token = ""
            )
            val key = dedupeKey(normalized.hostUrl, normalized.username, normalized.id)
            val existing = byKey[key]
            if (existing == null || normalized.updatedAtMs > existing.updatedAtMs) {
                val mergedAvatar = normalized.avatarDataUrl?.takeIf { it.isNotBlank() }
                    ?: existing?.avatarDataUrl?.takeIf { it.isNotBlank() }
                byKey[key] = normalized.copy(avatarDataUrl = mergedAvatar)
            } else if (existing.avatarDataUrl.isNullOrBlank() && !normalized.avatarDataUrl.isNullOrBlank()) {
                byKey[key] = existing.copy(avatarDataUrl = normalized.avatarDataUrl)
            }
        }
        return byKey.values.sortedByDescending { it.updatedAtMs }
    }

    private fun extractUsernameFromMeta(context: Context, entry: ConnectionHistory.Entry): String {
        val meta = runCatching { entry.accountMetaLine(context) }.getOrDefault("")
        val firstPart = meta.split(" · ").firstOrNull()?.trim().orEmpty()
        return if (firstPart.startsWith("@") && firstPart.length > 1) {
            firstPart.substring(1).trim()
        } else {
            ""
        }
    }

    fun load(context: Context): List<SavedAccountRecord> {
        val raw = runCatching { Storage.getStringPref(context, PREF_SAVED_ACCOUNTS, "") }.getOrDefault("")
        val persistedRaw = if (raw.isNullOrBlank()) {
            emptyList()
        } else {
            runCatching { HostEventDecoder.json.decodeFromString<List<SavedAccountRecord>>(raw) }.getOrDefault(emptyList())
        }
        val persisted = dedupe(persistedRaw)
        val history = runCatching { ConnectionHistory.load(context) }.getOrDefault(emptyList())
        val merged = LinkedHashMap<String, SavedAccountRecord>()
        persisted.forEach { rec ->
            if (rec.id.isNotBlank()) merged[rec.id] = rec
        }
        // Merge Keystore-backed ConnectionHistory entries (preserves pre-R16 accounts cleanly)
        history.forEach { entry ->
            val active = runCatching { ConnectionHistory.isCurrent(context, entry) }.getOrDefault(false)
            val normHost = normalizeHostUrl(entry.address.orEmpty())
            val metaUsername = extractUsernameFromMeta(context, entry)
            val existing = merged[entry.id]
                ?: merged.values.firstOrNull { rec ->
                    (!entry.deviceId.isNullOrBlank() && rec.deviceId == entry.deviceId) ||
                        (metaUsername.isNotBlank() &&
                            normalizeHostUrl(rec.hostUrl) == normHost &&
                            rec.username.trim().equals(metaUsername, ignoreCase = true))
                }
            if (existing != null && existing.id != entry.id) {
                merged.remove(existing.id)
            }
            val username = if (active) {
                Storage.getAccountUsername(context).orEmpty().trim()
                    .ifBlank { metaUsername.ifBlank { existing?.username.orEmpty().trim() } }
            } else {
                existing?.username.orEmpty().trim().ifBlank { metaUsername }
            }
            val displayName = if (active) {
                Storage.getAccountDisplayName(context).orEmpty().ifBlank { entry.displayName() }
            } else {
                entry.displayName().ifBlank { existing?.displayName.orEmpty() }
            }
            val role = if (active) {
                Storage.getAccountRole(context).orEmpty().ifBlank { existing?.role ?: "member" }
            } else {
                existing?.role?.ifBlank { "member" } ?: "member"
            }
            merged[entry.id] = SavedAccountRecord(
                id = entry.id,
                hostUrl = normHost,
                username = username,
                displayName = displayName,
                role = role,
                token = "",
                deviceId = entry.deviceId.orEmpty(),
                clientDeviceId = if (active) Storage.getActiveClientDeviceId(context).orEmpty() else existing?.clientDeviceId.orEmpty(),
                isTailcat = entry.type == "tailcat",
                updatedAtMs = existing?.updatedAtMs ?: System.currentTimeMillis(),
                avatarDataUrl = existing?.avatarDataUrl
            )
        }
        // Preserve existing single-account session if not yet in history
        if (Storage.isPaired(context)) {
            val gw = normalizeHostUrl(Storage.getGatewayUrl(context).orEmpty())
            val user = Storage.getAccountUsername(context).orEmpty().trim()
            val devId = Storage.getDeviceId(context).orEmpty()
            val alreadyPresent = merged.values.any {
                (devId.isNotBlank() && it.deviceId == devId) ||
                    (normalizeHostUrl(it.hostUrl) == gw && it.username.trim().equals(user, ignoreCase = true))
            }
            if (!alreadyPresent && gw.isNotBlank()) {
                val fallbackId = "acct-${HostKeyHelper.hostId(gw, devId.ifBlank { user })}"
                merged[fallbackId] = SavedAccountRecord(
                    id = fallbackId,
                    hostUrl = gw,
                    username = user,
                    displayName = Storage.getAccountDisplayName(context).orEmpty().ifBlank { user.ifBlank { gw } },
                    role = Storage.getAccountRole(context).orEmpty().ifBlank { "member" },
                    token = "",
                    deviceId = devId,
                    clientDeviceId = Storage.getActiveClientDeviceId(context).orEmpty(),
                    isTailcat = Storage.isTailcatEnabled(context),
                    updatedAtMs = System.currentTimeMillis()
                )
            }
        }
        val list = dedupe(merged.values.toList())
        if (list.isNotEmpty() && (raw.isNullOrBlank() || list.size != persistedRaw.size)) {
            saveRaw(context, list)
        }
        return list
    }

    fun upsertCurrent(
        context: Context,
        hostUrl: String = Storage.getGatewayUrl(context).orEmpty(),
        username: String = Storage.getAccountUsername(context).orEmpty(),
        displayName: String = Storage.getAccountDisplayName(context).orEmpty(),
        role: String = Storage.getAccountRole(context).orEmpty(),
        deviceId: String = Storage.getDeviceId(context).orEmpty(),
        clientDeviceId: String = Storage.getActiveClientDeviceId(context).orEmpty(),
        avatarDataUrl: String? = null
    ): List<SavedAccountRecord> {
        val currentHistory = runCatching { ConnectionHistory.load(context) }.getOrDefault(emptyList())
        val activeEntry = currentHistory.firstOrNull { runCatching { ConnectionHistory.isCurrent(context, it) }.getOrDefault(false) }
        val existing = load(context).toMutableList()
        val activeHost = normalizeHostUrl(activeEntry?.address ?: hostUrl)
        val trimmedUser = username.trim()
        val matchedExisting = existing.firstOrNull {
            it.id == activeEntry?.id ||
                (deviceId.isNotBlank() && it.deviceId == deviceId) ||
                (normalizeHostUrl(it.hostUrl) == activeHost &&
                    trimmedUser.isNotBlank() &&
                    it.username.trim().equals(trimmedUser, ignoreCase = true))
        }
        val id = activeEntry?.id
            ?: matchedExisting?.id
            ?: UUID.randomUUID().toString()
        val resolvedUser = trimmedUser.ifBlank {
            Storage.getAccountUsername(context).orEmpty().trim()
        }.ifBlank { matchedExisting?.username.orEmpty().trim() }
        val resolvedRole = role.ifBlank {
            Storage.getAccountRole(context).orEmpty()
        }.ifBlank { matchedExisting?.role.orEmpty() }.ifBlank { "member" }
        val resolvedAvatar = avatarDataUrl?.takeIf { it.isNotBlank() } ?: matchedExisting?.avatarDataUrl
        val updated = SavedAccountRecord(
            id = id,
            hostUrl = activeHost,
            username = resolvedUser,
            displayName = displayName.ifBlank { Storage.getAccountDisplayName(context).orEmpty() }
                .ifBlank { activeEntry?.displayName().orEmpty() }
                .ifBlank { resolvedUser.ifBlank { activeHost } },
            role = resolvedRole,
            token = "",
            deviceId = deviceId.ifBlank { activeEntry?.deviceId.orEmpty() },
            clientDeviceId = clientDeviceId,
            isTailcat = activeEntry?.type == "tailcat" || Storage.isTailcatEnabled(context),
            updatedAtMs = System.currentTimeMillis(),
            avatarDataUrl = resolvedAvatar
        )
        val targetKey = dedupeKey(updated.hostUrl, updated.username, updated.id)
        existing.removeAll {
            it.id == id || dedupeKey(it.hostUrl, it.username, it.id) == targetKey
        }
        existing.add(0, updated)
        val deduped = dedupe(existing)
        saveRaw(context, deduped)
        return deduped
    }

    /**
     * Updates (or clears when [clear] is true) the cached `avatarDataUrl` for the active account.
     */
    fun updateAvatarForCurrent(
        context: Context,
        avatarDataUrl: String?,
        clear: Boolean = false
    ): List<SavedAccountRecord> {
        val records = load(context)
        if (records.isEmpty()) return records
        val clean = avatarDataUrl?.takeIf { it.isNotBlank() }
        var changed = false
        val updated = records.map { rec ->
            if (isCurrent(context, rec)) {
                val nextAvatar = if (clear) null else (clean ?: rec.avatarDataUrl)
                if (nextAvatar != rec.avatarDataUrl) {
                    changed = true
                    rec.copy(avatarDataUrl = nextAvatar, updatedAtMs = System.currentTimeMillis())
                } else rec
            } else {
                rec
            }
        }
        if (changed) saveRaw(context, updated)
        return updated
    }

    fun remove(context: Context, accountId: String): List<SavedAccountRecord> {
        val remaining = load(context).filterNot { it.id == accountId }
        saveRaw(context, remaining)
        return remaining
    }

    fun isCurrent(context: Context, record: SavedAccountRecord): Boolean {
        if (!Storage.isPaired(context)) return false
        val history = runCatching { ConnectionHistory.load(context) }.getOrDefault(emptyList())
        val entry = history.firstOrNull { it.id == record.id }
        if (entry != null) {
            return runCatching { ConnectionHistory.isCurrent(context, entry) }.getOrDefault(false)
        }
        val activeDev = Storage.getDeviceId(context).orEmpty()
        val activeGw = normalizeHostUrl(Storage.getGatewayUrl(context).orEmpty())
        val activeUser = Storage.getAccountUsername(context).orEmpty().trim()
        return (activeDev.isNotBlank() && activeDev == record.deviceId) ||
            (activeGw == normalizeHostUrl(record.hostUrl) && activeUser.equals(record.username.trim(), ignoreCase = true))
    }

    private fun saveRaw(context: Context, records: List<SavedAccountRecord>) {
        // Never store plaintext tokens in unencrypted prefs when ConnectionHistory holds the Keystore-sealed token.
        val sanitized = dedupe(records).take(20)
        runCatching {
            Storage.setStringPref(context, PREF_SAVED_ACCOUNTS, HostEventDecoder.json.encodeToString(sanitized))
        }
    }
}

@Serializable
data class ColdStartRosterSnapshot(
    val hostId: String = "",
    val agents: List<AgentSummary> = emptyList(),
    val hostSettings: HostSettings = HostSettings(),
    val profileName: String? = null,
    val profileAvatarUrl: String? = null,
    val savedAt: Long = 0L
)

/**
 * Synchronous file-backed JSON roster cache read during init so Home paints immediately
 * on frame 1 without waiting for Room async queries or showing a cold-start spinner flicker.
 */
object ColdStartRosterCache {
    private val lock = Any()
    private val json = HostEventDecoder.json

    private fun cacheFile(context: Context, hostId: String): File {
        val safeHost = hostId.replace(Regex("[^A-Za-z0-9_-]"), "_").ifBlank { "default" }
        return File(context.applicationContext.filesDir, "rokbot_roster_cache_$safeHost.json")
    }

    fun readSync(context: Context, hostId: String): ColdStartRosterSnapshot? {
        synchronized(lock) {
            val file = cacheFile(context, hostId)
            if (!file.exists()) return null
            return runCatching {
                json.decodeFromString<ColdStartRosterSnapshot>(file.readText())
            }.getOrNull()
        }
    }

    fun writeSync(context: Context, snapshot: ColdStartRosterSnapshot) {
        synchronized(lock) {
            runCatching {
                val target = cacheFile(context, snapshot.hostId)
                val tmp = File(target.parentFile, "${target.name}.tmp")
                tmp.writeText(json.encodeToString(snapshot))
                if (!tmp.renameTo(target)) {
                    target.writeText(tmp.readText())
                    tmp.delete()
                }
            }
        }
    }

    fun clear(context: Context, hostId: String) {
        synchronized(lock) {
            runCatching {
                val target = cacheFile(context, hostId)
                if (target.exists()) target.delete()
            }
        }
    }
}

@Serializable
data class PersistedChatPosition(
    val lastReadEntryId: String? = null,
    val unreadCount: Int = 0,
    val scrollItemIndex: Int = 0,
    val scrollItemOffset: Int = 0,
    val updatedAtMs: Long = 0L
)

/**
 * Persists per-agent `lastReadEntryId`, `unreadCount`, and saved LazyList scroll offset across
 * app restarts, scoped per hostId with bounded LRU pruning.
 */
object ChatReadStateStore {
    private const val MAX_TRACKED_AGENTS = 200
    private val lock = Any()
    private val json = HostEventDecoder.json
    private val memoryByHost = HashMap<String, LinkedHashMap<String, PersistedChatPosition>>()

    private fun prefKey(hostId: String): String =
        "chat_read_state_v1_${hostId.ifBlank { "default" }}"

    private fun readMapLocked(context: Context, hostId: String): LinkedHashMap<String, PersistedChatPosition> {
        val key = hostId.ifBlank { "default" }
        memoryByHost[key]?.let { return it }
        val raw = runCatching { Storage.getStringPref(context, prefKey(key), "") }.getOrDefault("")
        val loaded = if (raw.isNullOrBlank()) {
            LinkedHashMap()
        } else {
            runCatching {
                LinkedHashMap(json.decodeFromString<Map<String, PersistedChatPosition>>(raw))
            }.getOrDefault(LinkedHashMap())
        }
        memoryByHost[key] = loaded
        return loaded
    }

    private fun writeMapLocked(context: Context, hostId: String, map: LinkedHashMap<String, PersistedChatPosition>) {
        val key = hostId.ifBlank { "default" }
        while (map.size > MAX_TRACKED_AGENTS) {
            val oldestKey = map.entries.minByOrNull { it.value.updatedAtMs }?.key ?: break
            map.remove(oldestKey)
        }
        memoryByHost[key] = map
        runCatching {
            Storage.setStringPrefAsync(context, prefKey(key), json.encodeToString<Map<String, PersistedChatPosition>>(map))
        }
    }

    fun get(context: Context, hostId: String, agentId: String): PersistedChatPosition {
        if (agentId.isBlank()) return PersistedChatPosition()
        synchronized(lock) {
            return readMapLocked(context, hostId)[agentId] ?: PersistedChatPosition()
        }
    }

    fun update(
        context: Context,
        hostId: String,
        agentId: String,
        transform: (PersistedChatPosition) -> PersistedChatPosition
    ): PersistedChatPosition {
        if (agentId.isBlank()) return PersistedChatPosition()
        synchronized(lock) {
            val map = readMapLocked(context, hostId)
            val prev = map[agentId] ?: PersistedChatPosition()
            val transformed = transform(prev)
            if (transformed == prev) {
                return prev
            }
            val next = transformed.copy(updatedAtMs = System.currentTimeMillis())
            map.remove(agentId)
            map[agentId] = next
            writeMapLocked(context, hostId, map)
            return next
        }
    }

    fun updateBatch(
        context: Context,
        hostId: String,
        agentIds: Collection<String>,
        transform: (String, PersistedChatPosition) -> PersistedChatPosition
    ): Int {
        if (agentIds.isEmpty()) return 0
        synchronized(lock) {
            val map = readMapLocked(context, hostId)
            val now = System.currentTimeMillis()
            var changed = 0
            for (agentId in agentIds) {
                if (agentId.isBlank()) continue
                val prev = map[agentId] ?: PersistedChatPosition()
                val transformed = transform(agentId, prev)
                if (transformed != prev) {
                    map.remove(agentId)
                    map[agentId] = transformed.copy(updatedAtMs = now)
                    changed++
                }
            }
            if (changed > 0) {
                writeMapLocked(context, hostId, map)
            }
            return changed
        }
    }

    fun remove(context: Context, hostId: String, agentId: String) {
        if (agentId.isBlank()) return
        synchronized(lock) {
            val map = readMapLocked(context, hostId)
            if (map.remove(agentId) != null) {
                writeMapLocked(context, hostId, map)
            }
        }
    }

    fun clearHost(context: Context, hostId: String) {
        val key = hostId.ifBlank { "default" }
        synchronized(lock) {
            memoryByHost.remove(key)
            runCatching {
                Storage.setStringPrefAsync(context, prefKey(key), null)
            }
        }
    }
}
