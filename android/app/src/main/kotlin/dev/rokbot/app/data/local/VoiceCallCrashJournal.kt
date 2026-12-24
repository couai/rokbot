package dev.rokbot.app.data.local

import android.content.Context
import dev.rokbot.app.data.model.VoiceCallTurn
import dev.rokbot.app.data.remote.HostEventDecoder
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import java.io.File

@Serializable
data class VoiceCallCrashJournalEntry(
    val hostId: String = "",
    val agentId: String,
    val agentName: String = "",
    val callId: String,
    val startedAtMs: Long,
    val lastCheckpointAtMs: Long,
    val turns: List<VoiceCallTurn> = emptyList()
)

/**
 * Atomic file-backed crash journal for active Voice Calls.
 * Checkpoints active callId and turns periodically so an unexpected process kill
 * allows clean transcript recovery on next launch.
 */
object VoiceCallCrashJournal {
    private const val FILE_NAME = "voice_call_crash_journal.json"
    private val lock = Any()
    private val json = HostEventDecoder.json

    private fun journalFile(context: Context): File =
        File(context.applicationContext.filesDir, FILE_NAME)

    fun checkpoint(context: Context, entry: VoiceCallCrashJournalEntry) {
        synchronized(lock) {
            runCatching {
                val target = journalFile(context)
                val tmp = File(target.parentFile, "$FILE_NAME.tmp")
                tmp.writeText(json.encodeToString(entry))
                if (!tmp.renameTo(target)) {
                    target.writeText(tmp.readText())
                    tmp.delete()
                }
            }
        }
    }

    fun readPending(context: Context, hostId: String? = null): VoiceCallCrashJournalEntry? {
        synchronized(lock) {
            val file = journalFile(context)
            if (!file.exists()) return null
            val decoded = runCatching {
                json.decodeFromString<VoiceCallCrashJournalEntry>(file.readText())
            }.getOrNull() ?: return null
            if (!hostId.isNullOrBlank() && decoded.hostId.isNotBlank() && decoded.hostId != hostId) {
                return null
            }
            val durationMs = (decoded.lastCheckpointAtMs - decoded.startedAtMs).coerceAtLeast(0L)
            if (decoded.agentId.isBlank() || decoded.callId.isBlank()) return null
            if (decoded.turns.isEmpty() && durationMs < 3_000L) return null
            return decoded
        }
    }

    fun clear(context: Context) {
        synchronized(lock) {
            runCatching {
                val target = journalFile(context)
                if (target.exists()) target.delete()
                val tmp = File(target.parentFile, "$FILE_NAME.tmp")
                if (tmp.exists()) tmp.delete()
            }
        }
    }
}
