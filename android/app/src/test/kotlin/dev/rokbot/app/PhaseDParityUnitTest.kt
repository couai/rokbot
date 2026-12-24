package dev.rokbot.app

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import dev.rokbot.app.data.local.SavedAccountStore
import dev.rokbot.app.data.model.AgentSummary
import dev.rokbot.app.data.model.SavedAccountRecord
import dev.rokbot.app.data.model.VoicePreference
import dev.rokbot.app.ui.components.AvatarCropMath
import dev.rokbot.app.ui.detail.RoutineToggleQueue
import dev.rokbot.app.ui.detail.computeScrollTitleRevealAlpha
import dev.rokbot.app.ui.detail.hydrateBotVoicePreference
import dev.rokbot.nativeapp.Storage
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import java.util.concurrent.atomic.AtomicInteger

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class PhaseDParityUnitTest {

    @Test
    fun centroidZoomMath_anchorsFocalPointDuringPinchAndRubberBandsBounds() {
        val viewportPx = 400f
        // Start at 1x centered, pinch 2x at centroid (300, 100) => rel = (+100, -100).
        // Keeping focal point anchored requires shifting offset opposite rel*(scaleDelta - 1): (-100, +100).
        val (zoom, x, y) = AvatarCropMath.computeCentroidZoomPose(
            currentZoom = 1.0f,
            currentOffsetX = 0f,
            currentOffsetY = 0f,
            gestureZoom = 2.0f,
            panX = 0f,
            panY = 0f,
            centroidX = 300f,
            centroidY = 100f,
            viewportPx = viewportPx
        )
        assertEquals(2.0f, zoom, 0.001f)
        assertEquals(-100f, x, 0.001f)
        assertEquals(100f, y, 0.001f)

        // Rubber-band resists over-zoom below 1.0x and over-pan past edge rather than hard clamping at touch time
        val (rbZoom, rbX, rbY) = AvatarCropMath.rubberBandPose(
            imageWidth = 1000,
            imageHeight = 1000,
            rawZoom = 0.5f,
            rawOffsetX = 500f,
            rawOffsetY = -500f,
            viewportPx = viewportPx
        )
        assertTrue("Over-zoom below 1x should softly rubber-band in (0.70, 1.0)", rbZoom in 0.70f..0.999f)
        assertTrue("Over-pan should resist asymptotically instead of snapping immediately to 0", rbX > 0f && rbX < 500f)
        assertTrue("Negative over-pan should resist asymptotically", rbY < 0f && rbY > -500f)

        // Release snap-back clamp returns strictly inside hard crop bounds
        val (clampedZ, clampedX, clampedY) = AvatarCropMath.clampPose(
            imageWidth = 1000,
            imageHeight = 1000,
            zoom = rbZoom,
            offsetX = rbX,
            offsetY = rbY,
            viewportPx = viewportPx
        )
        assertEquals(1.0f, clampedZ, 0.001f)
        assertEquals(0f, clampedX, 0.001f)
        assertEquals(0f, clampedY, 0.001f)
    }

    @Test
    fun voiceHydration_readsNestedOrFlatAgentVoiceAndFallsBackToLocalPreference() {
        val nested = AgentSummary(
            id = "bot-1",
            name = "Atlas",
            voice = VoicePreference(voiceId = "nova", speed = 1.35f),
            voiceId = "alloy",
            voiceSpeed = 1.1f
        )
        val (id1, speed1) = hydrateBotVoicePreference(nested, VoicePreference(id = "echo", speed = 0.9f))
        assertEquals("nova", id1)
        assertEquals(1.35f, speed1, 0.001f)

        val flat = AgentSummary(
            id = "bot-2",
            name = "Mira",
            voiceId = "shimmer",
            voiceSpeed = 2.8f // clamped to 2.0f
        )
        val (id2, speed2) = hydrateBotVoicePreference(flat, null)
        assertEquals("shimmer", id2)
        assertEquals(2.0f, speed2, 0.001f)

        val localOnly = AgentSummary(id = "bot-3", name = "Koi")
        val (id3, speed3) = hydrateBotVoicePreference(localOnly, VoicePreference(id = "onyx", speed = 0.85f))
        assertEquals("onyx", id3)
        assertEquals(0.85f, speed3, 0.001f)

        val empty = AgentSummary(id = "bot-4", name = "Blank")
        val (id4, speed4) = hydrateBotVoicePreference(empty, null)
        assertNull(id4)
        assertEquals(1.0f, speed4, 0.001f)
    }

    @Test
    fun routineToggleQueue_serializesConcurrentTapsWithoutOverlap() = runBlocking {
        val queue = RoutineToggleQueue()
        val activeCalls = AtomicInteger(0)
        val maxConcurrent = AtomicInteger(0)
        val observedRemoteOrder = mutableListOf<Boolean>()
        val optimisticOrder = mutableListOf<Boolean>()

        val jobs = listOf(true, false, true).map { target ->
            launch {
                queue.enqueue(
                    routineId = "routine-99",
                    targetEnabled = target,
                    onOptimistic = { _, enabled -> optimisticOrder.add(enabled) },
                    remoteCall = { _, enabled ->
                        val cur = activeCalls.incrementAndGet()
                        maxConcurrent.set(maxOf(maxConcurrent.get(), cur))
                        delay(20)
                        observedRemoteOrder.add(enabled)
                        activeCalls.decrementAndGet()
                    }
                )
            }
        }
        jobs.forEach { it.join() }

        assertEquals(1, maxConcurrent.get())
        assertEquals(listOf(true, false, true), optimisticOrder)
        assertEquals(listOf(true, false, true), observedRemoteOrder)
    }

    @Test
    fun savedAccountStore_cachesAndPreservesAvatarDataUrlAcrossDedupeAndUpdates() {
        val context = ApplicationProvider.getApplicationContext<Context>()
        Storage.setStringPref(context, "saved_accounts_v1", null)

        val olderWithAvatar = SavedAccountRecord(
            id = "acct-1",
            hostUrl = "https://host.example.com/",
            username = "alice",
            displayName = "Alice",
            deviceId = "dev-1",
            updatedAtMs = 100L,
            avatarDataUrl = "data:image/png;base64,AAA"
        )
        val newerWithoutAvatar = SavedAccountRecord(
            id = "acct-1",
            hostUrl = "https://host.example.com",
            username = "alice",
            displayName = "Alice New",
            deviceId = "dev-1",
            updatedAtMs = 200L,
            avatarDataUrl = null
        )
        val deduped = SavedAccountStore.dedupe(listOf(olderWithAvatar, newerWithoutAvatar))
        assertEquals(1, deduped.size)
        assertEquals("Alice New", deduped.first().displayName)
        assertEquals("data:image/png;base64,AAA", deduped.first().avatarDataUrl)

        SavedAccountStore.upsertCurrent(
            context = context,
            hostUrl = "https://host.example.com",
            username = "alice",
            displayName = "Alice",
            role = "admin",
            deviceId = "dev-1",
            clientDeviceId = "cid-1",
            avatarDataUrl = "data:image/jpeg;base64,XYZ"
        )
        val loaded = SavedAccountStore.load(context)
        assertEquals("data:image/jpeg;base64,XYZ", loaded.firstOrNull { it.username == "alice" }?.avatarDataUrl)

        // Subsequent upsert without avatarDataUrl preserves cached avatarDataUrl
        SavedAccountStore.upsertCurrent(
            context = context,
            hostUrl = "https://host.example.com",
            username = "alice",
            displayName = "Alice Updated",
            role = "admin",
            deviceId = "dev-1",
            clientDeviceId = "cid-1",
            avatarDataUrl = null
        )
        val preserved = SavedAccountStore.load(context)
        assertEquals("Alice Updated", preserved.firstOrNull { it.username == "alice" }?.displayName)
        assertEquals("data:image/jpeg;base64,XYZ", preserved.firstOrNull { it.username == "alice" }?.avatarDataUrl)

        // Updating with a new non-blank avatarDataUrl replaces cached avatar
        SavedAccountStore.upsertCurrent(
            context = context,
            hostUrl = "https://host.example.com",
            username = "alice",
            displayName = "Alice Updated",
            role = "admin",
            deviceId = "dev-1",
            clientDeviceId = "cid-1",
            avatarDataUrl = "data:image/png;base64,NEW"
        )
        val afterUpdate = SavedAccountStore.load(context)
        assertEquals("data:image/png;base64,NEW", afterUpdate.firstOrNull { it.username == "alice" }?.avatarDataUrl)
    }

    @Test
    fun scrollTitleRevealAlpha_interpolatesAcross72To128Range() {
        assertEquals(0f, computeScrollTitleRevealAlpha(0f, 72f, 128f), 0.001f)
        assertEquals(0f, computeScrollTitleRevealAlpha(72f, 72f, 128f), 0.001f)
        assertEquals(0.5f, computeScrollTitleRevealAlpha(100f, 72f, 128f), 0.001f)
        assertEquals(1f, computeScrollTitleRevealAlpha(128f, 72f, 128f), 0.001f)
        assertEquals(1f, computeScrollTitleRevealAlpha(240f, 72f, 128f), 0.001f)
    }
}
