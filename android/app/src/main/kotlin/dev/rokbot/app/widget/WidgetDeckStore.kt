package dev.rokbot.app.widget

import android.content.Context
import dev.rokbot.app.data.local.ColdStartRosterCache
import dev.rokbot.app.data.local.HostKeyHelper
import dev.rokbot.app.data.remote.HostEventDecoder
import dev.rokbot.nativeapp.Storage
import kotlinx.serialization.encodeToString
import kotlin.math.max
import kotlin.math.min

/**
 * Lightweight persisted snapshot store backing RokBot's Smart Home Screen Widgets.
 */
object WidgetDeckStore {
    private const val PREF_KEY = "rokbot_widget_deck_snapshot_v1"
    private const val PREF_STYLE_KEY = "rokbot_widget_style_config_v1"
    private const val PREF_ROTATION_STEP = "rokbot_widget_rotation_step_v1"
    private const val PREF_ROTATION_AT_MS = "rokbot_widget_rotation_at_ms_v1"
    private const val PREF_LAST_CANONICAL_HERO = "rokbot_widget_last_hero_v1"
    private const val PREF_LAST_CONTEXT = "rokbot_widget_last_ctx_v1"
    private val json = HostEventDecoder.json

    data class RotationState(
        val step: Int,
        val lastRotatedAtMs: Long,
        val canonicalHeroId: String,
        val lastContext: String
    )

    fun save(context: Context, snapshot: WidgetDeckSnapshot) {
        runCatching {
            val encoded = json.encodeToString(snapshot)
            Storage.setStringPref(context, PREF_KEY, encoded)
        }
    }

    fun load(context: Context): WidgetDeckSnapshot? {
        val raw = runCatching { Storage.getStringPref(context, PREF_KEY, "") }.getOrNull()
        if (raw.isNullOrBlank()) return null
        return runCatching { json.decodeFromString<WidgetDeckSnapshot>(raw) }.getOrNull()
    }

    fun saveStyle(context: Context, style: WidgetStyleConfig) {
        runCatching {
            val encoded = json.encodeToString(style.normalized())
            Storage.setStringPref(context, PREF_STYLE_KEY, encoded)
        }
    }

    fun loadStyle(context: Context): WidgetStyleConfig {
        val raw = runCatching { Storage.getStringPref(context, PREF_STYLE_KEY, "") }.getOrNull()
        if (raw.isNullOrBlank()) return WidgetStyleConfig.DEFAULT
        return runCatching { json.decodeFromString<WidgetStyleConfig>(raw).normalized() }
            .getOrDefault(WidgetStyleConfig.DEFAULT)
    }

    fun loadRotationState(context: Context): RotationState {
        val step = runCatching { Storage.getStringPref(context, PREF_ROTATION_STEP, "0").toIntOrNull() ?: 0 }.getOrDefault(0)
        val atMs = runCatching { Storage.getStringPref(context, PREF_ROTATION_AT_MS, "0").toLongOrNull() ?: 0L }.getOrDefault(0L)
        val heroId = runCatching { Storage.getStringPref(context, PREF_LAST_CANONICAL_HERO, "") }.getOrDefault("")
        val ctx = runCatching { Storage.getStringPref(context, PREF_LAST_CONTEXT, "") }.getOrDefault("")
        return RotationState(step = max(0, step), lastRotatedAtMs = atMs, canonicalHeroId = heroId, lastContext = ctx)
    }

    fun saveRotationState(
        context: Context,
        step: Int,
        atMs: Long,
        canonicalHeroId: String,
        ctx: String
    ) {
        runCatching {
            Storage.setStringPref(context, PREF_ROTATION_STEP, max(0, step).toString())
            Storage.setStringPref(context, PREF_ROTATION_AT_MS, atMs.toString())
            Storage.setStringPref(context, PREF_LAST_CANONICAL_HERO, canonicalHeroId)
            Storage.setStringPref(context, PREF_LAST_CONTEXT, ctx)
        }
    }

    fun resetRotation(context: Context) {
        saveRotationState(context, step = 0, atMs = 0L, canonicalHeroId = "", ctx = "")
    }

    /**
     * Persists a fresh canonical deck snapshot while managing gentle idle rotation across top Bots.
     * Always resets to step 0 when unpaired, P0 attention is active, the top canonical hero changed,
     * or the detected context (e.g. `audio` / `work_focus`) changed.
     */
    fun applyAndSaveFreshDeck(
        context: Context,
        fresh: WidgetDeckSnapshot,
        nowMs: Long = System.currentTimeMillis(),
        allowAdvanceRotation: Boolean = false
    ): WidgetDeckSnapshot {
        if (!fresh.isPaired || fresh.items.isEmpty()) {
            resetRotation(context)
            save(context, fresh)
            return fresh
        }

        val canonicalHero = fresh.items.first()
        val prev = loadRotationState(context)
        val style = loadStyle(context)
        val sameHeroAndContext =
            prev.canonicalHeroId == canonicalHero.agentId &&
                prev.lastContext == fresh.context
        val shouldReset =
            canonicalHero.tier == "attention" ||
                !sameHeroAndContext

        val finalSnapshot: WidgetDeckSnapshot
        val nextStep: Int
        val nextAtMs: Long

        if (shouldReset) {
            nextStep = 0
            nextAtMs = nowMs
            finalSnapshot = fresh.withRotation(0, manual = false)
        } else if (allowAdvanceRotation && !style.autoRotate) {
            nextStep = 0
            nextAtMs = if (prev.lastRotatedAtMs == 0L) nowMs else prev.lastRotatedAtMs
            finalSnapshot = fresh.withRotation(0, manual = false)
        } else if (allowAdvanceRotation && style.autoRotate && fresh.items.size >= 2) {
            val intervalMs = max(180_000L, fresh.suggestedRefreshSec * 1000L)
            val rotatableCount = min(3, fresh.items.size)
            val candidateStep = if (prev.lastRotatedAtMs == 0L || (nowMs - prev.lastRotatedAtMs) >= intervalMs) {
                nextAtMs = nowMs
                (prev.step + 1) % rotatableCount
            } else {
                nextAtMs = prev.lastRotatedAtMs
                prev.step % rotatableCount
            }
            val rotated = fresh.withRotation(candidateStep, manual = false)
            nextStep = rotated.rotationIndex
            finalSnapshot = rotated
        } else {
            val preservedStep = if (sameHeroAndContext) prev.step else 0
            nextStep = preservedStep
            nextAtMs = if (prev.lastRotatedAtMs == 0L) nowMs else prev.lastRotatedAtMs
            finalSnapshot = fresh.withRotation(preservedStep, manual = preservedStep > 0)
        }

        saveRotationState(
            context = context,
            step = nextStep,
            atMs = nextAtMs,
            canonicalHeroId = canonicalHero.agentId,
            ctx = fresh.context
        )
        save(context, finalSnapshot)
        return finalSnapshot
    }

    /**
     * Cycles the hero focus card manually when the user taps the widget's rotation indicator dots.
     */
    fun advanceManualRotation(
        context: Context,
        nowMs: Long = System.currentTimeMillis()
    ): WidgetDeckSnapshot? {
        val snapshot = load(context)?.takeIf { it.isPaired && it.items.isNotEmpty() }
            ?: loadOrBuildFallback(context)
        if (!snapshot.isPaired || snapshot.items.size < 2) return null
        val canonicalHero = snapshot.items.first()
        if (canonicalHero.tier == "attention") return null

        val prev = loadRotationState(context)
        val carouselSize = min(3, snapshot.items.size)
        val nextStep = (prev.step + 1) % carouselSize
        val rotated = snapshot.withRotation(nextStep, manual = true)

        saveRotationState(
            context = context,
            step = rotated.rotationIndex,
            atMs = nowMs,
            canonicalHeroId = canonicalHero.agentId,
            ctx = snapshot.context
        )
        save(context, rotated)
        return rotated
    }

    fun clear(context: Context) {
        runCatching { Storage.setStringPref(context, PREF_KEY, "") }
        resetRotation(context)
    }

    /**
     * Loads the latest cached widget deck or falls back cleanly to local cold-start roster ranking.
     */
    fun loadOrBuildFallback(context: Context): WidgetDeckSnapshot {
        val isPaired = runCatching { Storage.isPaired(context) }.getOrDefault(false)
        if (!isPaired) return WidgetDeckSnapshot.unpaired()

        load(context)?.takeIf { it.isPaired && it.items.isNotEmpty() }?.let { return it }

        val hostId = HostKeyHelper.hostId(
            runCatching { Storage.getGatewayUrl(context) }.getOrNull(),
            runCatching { Storage.getDeviceId(context) }.getOrNull()
        )
        val cold = ColdStartRosterCache.readSync(context, hostId)
        return WidgetDeckLocalBuilder.build(
            agents = cold?.agents.orEmpty(),
            pinnedIds = cold?.hostSettings?.pinnedAgentIds.orEmpty(),
            isPaired = true
        )
    }
}
