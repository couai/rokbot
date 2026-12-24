package dev.rokbot.app

import android.content.Context
import android.net.Uri
import android.view.View
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Outline
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.em
import androidx.compose.ui.unit.sp
import androidx.test.core.app.ApplicationProvider
import dev.rokbot.app.data.local.ChatReadStateStore
import dev.rokbot.app.data.local.ColdStartRosterCache
import dev.rokbot.app.data.local.ColdStartRosterSnapshot
import dev.rokbot.app.data.local.OutboxItemEntity
import dev.rokbot.app.data.local.PendingUploadItem
import dev.rokbot.app.data.local.PersistedChatPosition
import dev.rokbot.app.data.local.VoiceCallCrashJournal
import dev.rokbot.app.data.local.VoiceCallCrashJournalEntry
import dev.rokbot.app.data.model.AgentSummary
import dev.rokbot.app.data.model.VoiceCallTurn
import dev.rokbot.app.data.remote.HostEventDecoder
import dev.rokbot.app.data.repo.OutboxLane
import dev.rokbot.app.data.repo.classifyOutboxItemLane
import dev.rokbot.app.ui.chat.ComposerEmojiCatalog
import dev.rokbot.app.ui.chat.ImageCropAspect
import dev.rokbot.app.ui.chat.collapseUserMessagePreview
import dev.rokbot.app.ui.chat.computeAspectCropRect
import dev.rokbot.app.ui.chat.detectComposerTrigger
import dev.rokbot.app.ui.chat.shouldCollapseUserMessage
import dev.rokbot.app.ui.components.PressableBounceSpring
import dev.rokbot.app.ui.components.RokBotHaptics
import dev.rokbot.app.ui.components.SquircleShape
import dev.rokbot.app.ui.components.SquircleSheetShape
import dev.rokbot.app.ui.theme.DarkSandPaletteTokens
import dev.rokbot.app.ui.theme.LightSandPaletteTokens
import dev.rokbot.app.ui.theme.MAX_ROKBOT_FONT_SCALE
import dev.rokbot.app.ui.theme.SandTypeScale
import dev.rokbot.app.ui.theme.buildRokBotMaterialTypography
import dev.rokbot.app.ui.theme.clamrokbotDensity
import dev.rokbot.design.tokens.BotAvatarStyle
import dev.rokbot.design.tokens.DarkRokBotColors
import dev.rokbot.design.tokens.LightRokBotColors
import dev.rokbot.design.tokens.RokBotMotion
import dev.rokbot.design.tokens.RokBotRadius
import dev.rokbot.design.tokens.glassStroke
import dev.rokbot.design.tokens.glassSurface
import kotlinx.serialization.encodeToString
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class Wave4Part1ParityTest {

    private lateinit var context: Context

    @Before
    fun setUp() {
        context = ApplicationProvider.getApplicationContext()
    }

    @Test
    fun sandPaletteAndTypeScaleAndFontScaleCap() {
        assertEquals(1.353f, MAX_ROKBOT_FONT_SCALE, 0.0001f)
        val hugeDensity = Density(density = 3f, fontScale = 2.0f)
        val clamped = clamrokbotDensity(hugeDensity)
        assertEquals(1.353f, clamped.fontScale, 0.0001f)
        assertEquals(3f, clamped.density, 0.0001f)

        val normalDensity = Density(density = 2f, fontScale = 1.1f)
        assertEquals(1.1f, clamrokbotDensity(normalDensity).fontScale, 0.0001f)

        assertEquals(0.01.em, SandTypeScale.bodyLarge.letterSpacing)
        assertEquals(0.01.em, SandTypeScale.titleLarge.letterSpacing)
        assertEquals(0.01.em, SandTypeScale.chip.letterSpacing)
        assertEquals(17.sp, SandTypeScale.bodyLarge.fontSize)
        assertEquals(24.sp, SandTypeScale.bodyLarge.lineHeight)
        @Suppress("DEPRECATION")
        assertFalse(SandTypeScale.bodyLarge.platformStyle?.paragraphStyle?.includeFontPadding ?: true)

        assertNotNull(LightSandPaletteTokens.surfaceSidebar)
        assertNotNull(LightSandPaletteTokens.surfaceChrome)
        assertNotNull(LightSandPaletteTokens.surfacePane)
        assertNotNull(LightSandPaletteTokens.surfaceElevated)
        assertNotNull(LightSandPaletteTokens.hairlineRing)
        assertNotNull(DarkSandPaletteTokens.bgCardOpaque)
        assertNotNull(DarkSandPaletteTokens.linkText)
        assertNotNull(DarkSandPaletteTokens.liftDim)

        assertNotNull(LightRokBotColors.glassSurface)
        assertNotNull(DarkRokBotColors.glassStroke)
    }

    @Test
    fun squircleShapeProducesContinuousGenericOutline() {
        val shape = SquircleShape(RokBotRadius.card)
        val outline = shape.createOutline(Size(320f, 180f), LayoutDirection.Ltr, Density(2f))
        assertTrue(outline is Outline.Generic)
        val bounds = (outline as Outline.Generic).path.getBounds()
        assertTrue(bounds.width > 300f)
        assertTrue(bounds.height > 160f)

        val sheetShape = SquircleSheetShape()
        assertEquals(0.dp, sheetShape.bottomStart)
        assertEquals(0.dp, sheetShape.bottomEnd)
    }

    @Test
    fun pressableBouncePhysicsAndHapticsSafeOnRobolectric() {
        assertEquals(0.560f, RokBotMotion.PressableBounceSpring.dampingRatio, 0.001f)
        val view = View(context)
        RokBotHaptics.detent(view)
        RokBotHaptics.arrival(view, hapticFeedbackEnabled = true)
        RokBotHaptics.arrival(view, hapticFeedbackEnabled = false)
    }

    @Test
    fun emojiCatalogSearchAndComposerColonTrigger() {
        val m = detectComposerTrigger("hello :rock", 11)
        assertNotNull(m)
        assertEquals(':', m?.prefix)
        assertEquals("rock", m?.query)
        assertEquals(6, m?.tokenStart)

        val noClosed = detectComposerTrigger("http://example.com :ok:", 23)
        assertNull(noClosed)

        val results = ComposerEmojiCatalog.search("rocket")
        assertTrue(results.any { it.emoji == "🚀" && it.shortcode == "rocket" })
    }

    @Test
    fun collapsibleUserMessageCollapsesPastTenLines() {
        val shortText = (1..10).joinToString("\n") { "line $it" }
        assertFalse(shouldCollapseUserMessage(shortText))

        val longText = (1..12).joinToString("\n") { "line $it" }
        assertTrue(shouldCollapseUserMessage(longText))
        val preview = collapseUserMessagePreview(longText)
        assertTrue(preview.endsWith("…"))
        assertEquals(10, preview.lines().size)
    }

    @Test
    fun aspectCropComputesCenteredBounds() {
        val square = computeAspectCropRect(1200, 800, ImageCropAspect.SQUARE.ratio)
        assertEquals(800, square.width())
        assertEquals(800, square.height())
        assertEquals(200, square.left)

        val orig = computeAspectCropRect(1200, 800, ImageCropAspect.ORIGINAL.ratio)
        assertEquals(1200, orig.width())
        assertEquals(800, orig.height())
    }

    @Test
    fun coldStartRosterCacheReadWriteSyncRoundTrip() {
        val hostId = "test_host_wave4"
        ColdStartRosterCache.clear(context, hostId)
        assertNull(ColdStartRosterCache.readSync(context, hostId))

        val snap = ColdStartRosterSnapshot(
            hostId = hostId,
            agents = listOf(AgentSummary(id = "main", name = "RokBot")),
            profileName = "Test Profile",
            savedAt = 123456L
        )
        ColdStartRosterCache.writeSync(context, snap)
        val restored = ColdStartRosterCache.readSync(context, hostId)
        assertNotNull(restored)
        assertEquals("RokBot", restored?.agents?.firstOrNull()?.name)
        ColdStartRosterCache.clear(context, hostId)
    }

    @Test
    fun chatReadStateStorePersistsScrollAndUnread() {
        val hostId = "test_host_readstate"
        ChatReadStateStore.remove(context, hostId, "bot-1")
        ChatReadStateStore.update(context, hostId, "bot-1") {
            PersistedChatPosition(
                lastReadEntryId = "entry-42",
                unreadCount = 3,
                scrollItemIndex = 7,
                scrollItemOffset = 128,
                updatedAtMs = 999L
            )
        }
        val restored = ChatReadStateStore.get(context, hostId, "bot-1")
        assertEquals("entry-42", restored.lastReadEntryId)
        assertEquals(3, restored.unreadCount)
        assertEquals(7, restored.scrollItemIndex)
        assertEquals(128, restored.scrollItemOffset)
        ChatReadStateStore.remove(context, hostId, "bot-1")
    }

    @Test
    fun voiceCallCrashJournalCheckpointsAndRecovers() {
        VoiceCallCrashJournal.clear(context)
        assertNull(VoiceCallCrashJournal.readPending(context))

        val entry = VoiceCallCrashJournalEntry(
            hostId = "host-1",
            agentId = "main",
            agentName = "RokBot",
            callId = "call-abc",
            startedAtMs = 1000L,
            lastCheckpointAtMs = 6500L,
            turns = listOf(VoiceCallTurn(id = "t1", speaker = "user", text = "Hello", timestampMs = 2000L))
        )
        VoiceCallCrashJournal.checkpoint(context, entry)
        val recovered = VoiceCallCrashJournal.readPending(context, hostId = "host-1")
        assertNotNull(recovered)
        assertEquals("call-abc", recovered?.callId)
        assertEquals(1, recovered?.turns?.size)
        VoiceCallCrashJournal.clear(context)
    }

    @Test
    fun splitOutboxLaneClassifiesTextVsUpload() {
        val textItem = OutboxItemEntity(
            id = "o1",
            hostId = "h1",
            agentId = "main",
            clientNonce = "n1",
            prompt = "hi",
            attachmentPathsJson = "[]",
            attachmentNamesJson = "[]",
            pendingUploadsJson = "[]",
            attempts = 0,
            nextAttemptAt = 0L,
            lastError = null,
            permanentFailure = false,
            createdAt = 1L
        )
        assertEquals(OutboxLane.TEXT, classifyOutboxItemLane(textItem))

        val pendingUploads = HostEventDecoder.json.encodeToString(
            listOf(
                PendingUploadItem(
                    uploadId = "u1",
                    localUri = Uri.parse("content://media/1").toString(),
                    name = "photo.png",
                    mimeType = "image/png"
                )
            )
        )
        val uploadItem = textItem.copy(id = "o2", pendingUploadsJson = pendingUploads)
        assertEquals(OutboxLane.UPLOAD, classifyOutboxItemLane(uploadItem))
    }

    @Test
    fun appWidgetBuildsStatusSummaryAndRedlinesHold() {
        val unauthenticated = RokBotStatusWidgetProvider.buildSummary(context, emptyList(), isPaired = false)
        assertNull(unauthenticated.primaryAgentId)

        val summary = RokBotStatusWidgetProvider.buildSummary(
            context,
            listOf(AgentSummary(id = "main", name = "RokBot", isRunning = true, unreadCount = 2)),
            isPaired = true
        )
        assertEquals("main", summary.primaryAgentId)
        assertEquals("RokBot", summary.title)

        // Strict Redline checks
        assertEquals(BotAvatarStyle.orb, BotAvatarStyle.defaultStyle)
        val legacyPushClass = runCatching {
            Class.forName("dev.rokbot.nativeapp.PushSettingsActivity")
        }.getOrNull()
        assertNull("Legacy PushSettingsActivity must stay deleted", legacyPushClass)
    }

    @Test
    fun materialTypographySlotsUseUniformSpForTextFieldLabelLerp() {
        val m3 = buildRokBotMaterialTypography()
        val mid = androidx.compose.ui.text.lerp(m3.bodyLarge, m3.bodySmall, 0.5f)
        assertTrue(mid.letterSpacing.isSp)
        assertTrue(androidx.compose.ui.text.lerp(m3.labelLarge, m3.labelSmall, 0.5f).letterSpacing.isSp)
    }
}
