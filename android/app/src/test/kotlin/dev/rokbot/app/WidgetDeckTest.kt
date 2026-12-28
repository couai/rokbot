package dev.rokbot.app

import android.content.Context
import android.media.AudioDeviceInfo
import androidx.test.core.app.ApplicationProvider
import dev.rokbot.app.data.model.ActiveProgress
import dev.rokbot.app.data.model.AgentSummary
import dev.rokbot.app.data.model.PendingAction
import dev.rokbot.app.data.remote.HostEventDecoder
import androidx.compose.ui.unit.DpSize
import androidx.compose.ui.unit.dp
import dev.rokbot.app.widget.RokBotSmartWidgetReceiver
import dev.rokbot.app.widget.WidgetAvatarBitmapRenderer
import dev.rokbot.app.widget.WidgetDeckContextDetector
import dev.rokbot.app.widget.WidgetDeckItem
import dev.rokbot.app.widget.WidgetDeckLocalBuilder
import dev.rokbot.app.widget.WidgetDeckSnapshot
import dev.rokbot.app.widget.WidgetDeckStore
import dev.rokbot.app.widget.WidgetLayoutBucket
import dev.rokbot.app.widget.WidgetStyleConfig
import dev.rokbot.app.widget.WidgetStylePalette
import dev.rokbot.app.widget.classifyWidgetBucket
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class WidgetDeckTest {
    private val context: Context = ApplicationProvider.getApplicationContext()

    @Test
    fun decodesHostWidgetDeckResponse() {
        val raw = """
            {
              "ok": true,
              "v": 1,
              "generatedAtMs": 1766700000000,
              "suggestedRefreshSec": 180,
              "context": "audio",
              "timeBucket": "morning",
              "desktopActive": true,
              "counts": { "total": 4, "attention": 1, "running": 1, "unread": 1 },
              "hero": {
                "agentId": "atlas",
                "name": "Atlas",
                "avatarShape": "cloud",
                "avatarColor": "blue",
                "tier": "attention",
                "statusKind": "pending",
                "reasonCode": "pending_approval",
                "reasonLabelZh": "待确认",
                "reasonLabelEn": "Needs approval",
                "preview": "需要确认执行命令",
                "score": 1020.0,
                "relevanceScore": 100.0,
                "voiceEnabled": true,
                "deepLink": "rokbot-local://agent/atlas?from=widget",
                "voiceDeepLink": "rokbot-local://agent/atlas?voice=1&from=widget"
              },
              "quickJump": [
                {
                  "agentId": "pixel",
                  "name": "Pixel",
                  "avatarShape": "hex",
                  "avatarColor": "purple",
                  "tier": "running",
                  "statusKind": "running",
                  "reasonCode": "running",
                  "reasonLabelZh": "进行中 2/4",
                  "reasonLabelEn": "Running 2/4",
                  "preview": "运行单元测试",
                  "progress": { "done": 2, "total": 4, "currentStep": "运行单元测试" },
                  "score": 780.0,
                  "relevanceScore": 85.0,
                  "deepLink": "rokbot-local://agent/pixel?from=widget"
                }
              ],
              "items": [
                { "agentId": "atlas", "name": "Atlas", "tier": "attention", "statusKind": "pending", "deepLink": "rokbot-local://agent/atlas?from=widget" },
                { "agentId": "pixel", "name": "Pixel", "tier": "running", "statusKind": "running", "deepLink": "rokbot-local://agent/pixel?from=widget" }
              ]
            }
        """.trimIndent()

        val decoded = HostEventDecoder.json.decodeFromString<WidgetDeckSnapshot>(raw)
        assertTrue(decoded.isPaired)
        assertEquals("atlas", decoded.resolvedHero?.agentId)
        assertEquals(1, decoded.resolvedQuickJump.size)
        assertEquals(2, decoded.resolvedQuickJump[0].progress?.done)
        assertEquals(4, decoded.resolvedQuickJump[0].progress?.total)
    }

    @Test
    fun localBuilderRanksFourTiersAndStripsMarkdown() {
        val nowMs = 1_766_700_000_000L
        val pending = AgentSummary(
            id = "a-pending",
            name = "Atlas",
            avatarShape = "cloud",
            avatarColor = "blue",
            lastMessagePreview = "**需要确认** `git push`",
            lastMessageAt = nowMs - 10_000L,
            pendingAction = PendingAction(kind = "approval", since = nowMs - 10_000L, entryId = "e1")
        )
        val running = AgentSummary(
            id = "a-running",
            name = "Pixel",
            avatarShape = "hex",
            avatarColor = "purple",
            isRunning = true,
            lastMessageAt = nowMs - 5_000L,
            activeProgress = ActiveProgress(currentStep = "编译安装包中", done = 3, total = 5)
        )
        val unread = AgentSummary(
            id = "a-unread",
            name = "Nova",
            avatarColor = "green",
            lastMessagePreview = "## 今日天气\n- 杭州有雨",
            lastMessageAt = nowMs - 20_000L,
            hasUnread = true,
            unreadCount = 2
        )
        val pinned = AgentSummary(
            id = "a-pinned",
            name = "Echo",
            avatarColor = "pink",
            lastMessagePreview = "晚安",
            lastMessageAt = nowMs - 30_000L,
            lastViewedAt = nowMs
        )
        val hidden = AgentSummary(
            id = "a-hidden",
            name = "Hidden",
            isHiddenFromSidebar = true
        )

        val snap = WidgetDeckLocalBuilder.build(
            agents = listOf(pinned, hidden, unread, running, pending),
            pinnedIds = listOf("a-pinned"),
            isPaired = true,
            nowMs = nowMs
        )

        assertEquals("a-pending", snap.resolvedHero?.agentId)
        assertEquals(listOf("a-running", "a-unread", "a-pinned"), snap.resolvedQuickJump.map { it.agentId })
        assertEquals(4, snap.wallItems.size)
        assertFalse(snap.items.any { it.agentId == "a-hidden" })
        assertEquals("需要确认 git push", snap.resolvedHero?.preview)
        assertEquals("进行中 3/5", snap.resolvedQuickJump[0].reasonLabelZh)
        assertEquals("今日天气 杭州有雨", snap.resolvedQuickJump[1].preview)
        assertTrue(snap.resolvedHero?.resolvedVoiceUri()?.contains("voice=1") == true)
    }

    @Test
    fun unpairedDeckAndSharedStoreRoundTrip() {
        val unpaired = WidgetDeckLocalBuilder.build(emptyList(), emptyList(), isPaired = false)
        assertFalse(unpaired.isPaired)
        assertNull(unpaired.resolvedHero)

        WidgetDeckStore.save(context, unpaired)
        val loaded = WidgetDeckStore.load(context)
        assertNotNull(loaded)
        assertFalse(loaded!!.isPaired)
        WidgetDeckStore.clear(context)
    }

    @Test
    fun rendersOrganicAvatarBitmapCleanly() {
        val bmp = WidgetAvatarBitmapRenderer.render(
            shapeKey = "cloud",
            colorKey = "blue",
            statusKind = "running",
            sizePx = 96,
            isDark = true,
            ringColorArgb = 0xFF1E1E22.toInt()
        )
        assertEquals(96, bmp.width)
        assertEquals(96, bmp.height)
    }

    @Test
    fun contextDetectorClassifiesAudioAndWorkFocus() {
        assertTrue(WidgetDeckContextDetector.isExternalAudioOutputDeviceType(AudioDeviceInfo.TYPE_WIRED_HEADSET))
        assertTrue(WidgetDeckContextDetector.isExternalAudioOutputDeviceType(AudioDeviceInfo.TYPE_WIRED_HEADPHONES))
        assertTrue(WidgetDeckContextDetector.isExternalAudioOutputDeviceType(AudioDeviceInfo.TYPE_BLUETOOTH_A2DP))
        assertTrue(WidgetDeckContextDetector.isExternalAudioOutputDeviceType(AudioDeviceInfo.TYPE_BLUETOOTH_SCO))
        assertTrue(WidgetDeckContextDetector.isExternalAudioOutputDeviceType(AudioDeviceInfo.TYPE_USB_HEADSET))
        assertTrue(WidgetDeckContextDetector.isExternalAudioOutputDeviceType(26)) // TYPE_BLE_HEADSET
        assertFalse(WidgetDeckContextDetector.isExternalAudioOutputDeviceType(AudioDeviceInfo.TYPE_BUILTIN_SPEAKER))
        assertFalse(WidgetDeckContextDetector.isExternalAudioOutputDeviceType(AudioDeviceInfo.TYPE_BUILTIN_EARPIECE))

        assertEquals(
            "audio",
            WidgetDeckContextDetector.resolveContext(hasExternalAudio = true, isDndActive = true, localHour = 10, isWeekday = true)
        )
        assertEquals(
            "work_focus",
            WidgetDeckContextDetector.resolveContext(hasExternalAudio = false, isDndActive = true, localHour = 14, isWeekday = true)
        )
        assertEquals(
            "default",
            WidgetDeckContextDetector.resolveContext(hasExternalAudio = false, isDndActive = true, localHour = 23, isWeekday = true)
        )
        assertEquals(
            "default",
            WidgetDeckContextDetector.resolveContext(hasExternalAudio = false, isDndActive = true, localHour = 14, isWeekday = false)
        )
    }

    @Test
    fun withRotationCyclesTopThreeKeepsStableQuickJumpAndPinsSingleRunningHero() {
        val idleItems = listOf(
            WidgetDeckItem(agentId = "b1", name = "One", tier = "scene"),
            WidgetDeckItem(agentId = "b2", name = "Two", tier = "scene"),
            WidgetDeckItem(agentId = "b3", name = "Three", tier = "frequent"),
            WidgetDeckItem(agentId = "b4", name = "Four", tier = "frequent")
        )
        val idleSnap = WidgetDeckSnapshot(isPaired = true, items = idleItems)
        val rot1 = idleSnap.withRotation(1)
        assertEquals("b2", rot1.resolvedHero?.agentId)
        // Quick-jump stays in stable canonical order (excluding the hero)
        assertEquals(listOf("b1", "b3", "b4"), rot1.resolvedQuickJump.map { it.agentId })
        assertEquals(listOf("b1", "b2", "b3", "b4"), rot1.wallItems.map { it.agentId })
        assertEquals(1, rot1.rotationIndex)
        assertEquals(3, rot1.rotationTotal)

        // Single running Bot stays pinned during auto-rotation, but manual tap can inspect others
        val singleRunningItems = listOf(
            WidgetDeckItem(agentId = "r1", name = "Runner", tier = "running", statusKind = "running"),
            WidgetDeckItem(agentId = "u1", name = "Unread", tier = "unread", statusKind = "unread"),
            WidgetDeckItem(agentId = "f1", name = "Frequent", tier = "frequent")
        )
        val autoSingle = WidgetDeckSnapshot(isPaired = true, items = singleRunningItems).withRotation(2, manual = false)
        assertEquals("r1", autoSingle.resolvedHero?.agentId)
        assertEquals(0, autoSingle.rotationIndex)
        assertEquals(3, autoSingle.rotationTotal)

        val manualSingle = WidgetDeckSnapshot(isPaired = true, items = singleRunningItems).withRotation(1, manual = true)
        assertEquals("u1", manualSingle.resolvedHero?.agentId)
        assertEquals(listOf("r1", "f1"), manualSingle.resolvedQuickJump.map { it.agentId })

        // Multiple running Bots rotate strictly among themselves during auto-rotation
        val multiRunningItems = listOf(
            WidgetDeckItem(agentId = "r1", name = "Runner1", tier = "running", statusKind = "running"),
            WidgetDeckItem(agentId = "r2", name = "Runner2", tier = "running", statusKind = "running"),
            WidgetDeckItem(agentId = "f1", name = "Frequent", tier = "frequent")
        )
        val autoMulti1 = WidgetDeckSnapshot(isPaired = true, items = multiRunningItems).withRotation(1, manual = false)
        assertEquals("r2", autoMulti1.resolvedHero?.agentId)
        val autoMulti2 = WidgetDeckSnapshot(isPaired = true, items = multiRunningItems).withRotation(2, manual = false)
        assertEquals("r1", autoMulti2.resolvedHero?.agentId)

        val attentionItems = listOf(
            WidgetDeckItem(agentId = "p0", name = "Urgent", tier = "attention", statusKind = "pending"),
            WidgetDeckItem(agentId = "b2", name = "Two", tier = "running"),
            WidgetDeckItem(agentId = "b3", name = "Three", tier = "unread")
        )
        val lockedSnap = WidgetDeckSnapshot(isPaired = true, items = attentionItems).withRotation(2, manual = true)
        assertEquals("p0", lockedSnap.resolvedHero?.agentId)
        assertEquals(listOf("b2", "b3"), lockedSnap.resolvedQuickJump.map { it.agentId })
        assertEquals(1, lockedSnap.rotationTotal)
    }

    @Test
    fun manualRotationPersistsAcrossNonAdvancingSseRefreshes() {
        WidgetDeckStore.clear(context)
        val items = listOf(
            WidgetDeckItem(agentId = "b1", name = "One", tier = "scene"),
            WidgetDeckItem(agentId = "b2", name = "Two", tier = "scene"),
            WidgetDeckItem(agentId = "b3", name = "Three", tier = "frequent")
        )
        val base = WidgetDeckSnapshot(isPaired = true, context = "default", suggestedRefreshSec = 180, items = items)
        WidgetDeckStore.applyAndSaveFreshDeck(context, base, nowMs = 1_000_000L, allowAdvanceRotation = false)

        val manuallyCycled = WidgetDeckStore.advanceManualRotation(context, nowMs = 1_010_000L)
        assertNotNull(manuallyCycled)
        assertEquals("b2", manuallyCycled!!.resolvedHero?.agentId)
        assertEquals(1, manuallyCycled.rotationIndex)

        // Subsequent SSE update with allowAdvanceRotation = false must NOT snap back to b1
        val afterSse = WidgetDeckStore.applyAndSaveFreshDeck(context, base, nowMs = 1_020_000L, allowAdvanceRotation = false)
        assertEquals("b2", afterSse.resolvedHero?.agentId)
        assertEquals(1, afterSse.rotationIndex)
        WidgetDeckStore.clear(context)
    }

    @Test
    fun sanitizesLegacyHostStale42_42AndGoalRoundsAndGenericScriptLabels() {
        val staleRemoteItem = WidgetDeckItem(
            agentId = "rokbot",
            name = "RokBot",
            tier = "running",
            statusKind = "running",
            reasonLabelZh = "进行中 42/42",
            reasonLabelEn = "Running 42/42",
            preview = "运行脚本",
            progress = dev.rokbot.app.widget.WidgetDeckProgress(
                done = 42,
                total = 42,
                open = 0,
                currentStep = "运行脚本"
            )
        )
        assertEquals("处理中", staleRemoteItem.displayReason(isZh = true))
        assertEquals("Working", staleRemoteItem.displayReason(isZh = false))
        assertFalse(staleRemoteItem.displayPreview(isZh = true).contains("运行脚本"))
        assertFalse(staleRemoteItem.displayPreview(isZh = true).contains("42/42"))
        assertFalse(staleRemoteItem.compactStatusLabel(isZh = true).contains("42/42"))

        val goalRemoteItem = WidgetDeckItem(
            agentId = "g1",
            name = "Goal",
            tier = "running",
            statusKind = "running",
            reasonLabelZh = "目标 3/10",
            reasonLabelEn = "Goal 3/10",
            preview = "整理多端发布说明",
            progress = dev.rokbot.app.widget.WidgetDeckProgress(goalRound = 3, goalMaxRounds = 10)
        )
        assertEquals("推进目标", goalRemoteItem.displayReason(isZh = true))
        assertEquals("On goal", goalRemoteItem.compactStatusLabel(isZh = false))
        assertFalse(goalRemoteItem.displayReason(isZh = true).contains("3/10"))
    }

    @Test
    fun applyAndSaveFreshDeckAdvancesOnPeriodicAndResetsOnContextChange() {
        WidgetDeckStore.clear(context)
        val items = listOf(
            WidgetDeckItem(agentId = "b1", name = "One", tier = "scene"),
            WidgetDeckItem(agentId = "b2", name = "Two", tier = "scene"),
            WidgetDeckItem(agentId = "b3", name = "Three", tier = "frequent")
        )
        val base = WidgetDeckSnapshot(isPaired = true, context = "default", suggestedRefreshSec = 180, items = items)
        val first = WidgetDeckStore.applyAndSaveFreshDeck(context, base, nowMs = 1_000_000L, allowAdvanceRotation = false)
        assertEquals("b1", first.resolvedHero?.agentId)

        val second = WidgetDeckStore.applyAndSaveFreshDeck(context, base, nowMs = 1_200_000L, allowAdvanceRotation = true)
        assertEquals("b2", second.resolvedHero?.agentId)

        val audioDeck = base.copy(context = "audio")
        val reset = WidgetDeckStore.applyAndSaveFreshDeck(context, audioDeck, nowMs = 1_210_000L, allowAdvanceRotation = true)
        assertEquals("b1", reset.resolvedHero?.agentId)
        WidgetDeckStore.clear(context)
    }

    @Test
    fun compactStatusLabelReflectsWorkerLanePlanReviewAndGoalWithoutRoundCounters() {
        val workerItem = WidgetDeckItem(
            agentId = "w1",
            name = "Worker",
            statusKind = "running",
            progress = dev.rokbot.app.widget.WidgetDeckProgress(lane = "worker", runningWorkers = 1)
        )
        assertEquals("后台处理", workerItem.compactStatusLabel(isZh = true))

        val planItem = WidgetDeckItem(
            agentId = "p1",
            name = "Planner",
            statusKind = "pending",
            progress = dev.rokbot.app.widget.WidgetDeckProgress(planStatus = "awaiting_approval")
        )
        assertEquals("计划待审", planItem.compactStatusLabel(isZh = true))

        val goalItem = WidgetDeckItem(
            agentId = "g1",
            name = "Goal",
            statusKind = "running",
            progress = dev.rokbot.app.widget.WidgetDeckProgress(goalRound = 3, goalMaxRounds = 12)
        )
        assertEquals("推进目标", goalItem.compactStatusLabel(isZh = true))
        assertFalse(goalItem.compactStatusLabel(isZh = true).contains("3/12"))
    }

    @Test
    fun styleConfigStoreRoundTripAndAutoRotateLock() {
        WidgetDeckStore.clear(context)
        val custom = WidgetStyleConfig(
            surfaceStyle = WidgetStyleConfig.SURFACE_TINTED,
            colorMode = WidgetStyleConfig.COLOR_DARK,
            density = WidgetStyleConfig.DENSITY_COMPACT,
            showVoiceButton = false,
            showPreview = false,
            autoRotate = false
        )
        WidgetDeckStore.saveStyle(context, custom)
        assertEquals(custom, WidgetDeckStore.loadStyle(context))

        val items = listOf(
            WidgetDeckItem(agentId = "b1", name = "One", tier = "scene"),
            WidgetDeckItem(agentId = "b2", name = "Two", tier = "scene"),
            WidgetDeckItem(agentId = "b3", name = "Three", tier = "frequent")
        )
        val base = WidgetDeckSnapshot(isPaired = true, context = "default", suggestedRefreshSec = 180, items = items)
        WidgetDeckStore.applyAndSaveFreshDeck(context, base, nowMs = 1_000_000L, allowAdvanceRotation = false)
        val locked = WidgetDeckStore.applyAndSaveFreshDeck(context, base, nowMs = 1_300_000L, allowAdvanceRotation = true)
        assertEquals("b1", locked.resolvedHero?.agentId)

        WidgetDeckStore.saveStyle(context, WidgetStyleConfig.DEFAULT)
        WidgetDeckStore.clear(context)
    }

    @Test
    fun stylePaletteResolvesAllSurfacesAndColorModes() {
        val minimalLight = WidgetStylePalette.resolve(WidgetStyleConfig.DEFAULT, "blue", isSystemDark = false)
        assertFalse(minimalLight.isDark)
        assertEquals(0xFFFFFFFF.toInt(), minimalLight.cardBgArgb)

        val minimalForcedDark = WidgetStylePalette.resolve(
            WidgetStyleConfig(colorMode = WidgetStyleConfig.COLOR_DARK),
            "blue",
            isSystemDark = false
        )
        assertTrue(minimalForcedDark.isDark)
        assertEquals(0xFF1E1E22.toInt(), minimalForcedDark.cardBgArgb)

        val tintedLight = WidgetStylePalette.resolve(
            WidgetStyleConfig(surfaceStyle = WidgetStyleConfig.SURFACE_TINTED),
            "violet",
            isSystemDark = false
        )
        assertTrue(tintedLight.cardBgArgb != 0xFFFFFFFF.toInt())

        val inkDark = WidgetStylePalette.resolve(
            WidgetStyleConfig(surfaceStyle = WidgetStyleConfig.SURFACE_MONOCHROME, colorMode = WidgetStyleConfig.COLOR_DARK),
            "blue",
            isSystemDark = false
        )
        assertEquals(0xFF0B0B0D.toInt(), inkDark.cardBgArgb)

        val inkLight = WidgetStylePalette.resolve(
            WidgetStyleConfig(surfaceStyle = WidgetStyleConfig.SURFACE_MONOCHROME, colorMode = WidgetStyleConfig.COLOR_LIGHT),
            "blue",
            isSystemDark = true
        )
        assertFalse(inkLight.isDark)
        assertEquals(0xFFF7F6F2.toInt(), inkLight.cardBgArgb)
    }

    @Test
    fun classifyWidgetBucketRoutesStandardShort4x2WithQuickJump() {
        assertEquals(WidgetLayoutBucket.MEDIUM_4X2_STANDARD, classifyWidgetBucket(DpSize(320.dp, 115.dp)))
        assertEquals(WidgetLayoutBucket.MEDIUM_4X2_STANDARD, classifyWidgetBucket(DpSize(320.dp, 135.dp)))
        assertEquals(WidgetLayoutBucket.MEDIUM_4X2_STANDARD, classifyWidgetBucket(DpSize(320.dp, 150.dp)))
        assertEquals(WidgetLayoutBucket.MEDIUM_4X2_TALL, classifyWidgetBucket(DpSize(320.dp, 224.dp)))
        assertEquals(WidgetLayoutBucket.COMPACT_4X1, classifyWidgetBucket(DpSize(320.dp, 80.dp)))
        assertEquals(WidgetLayoutBucket.COMPACT_4X1, classifyWidgetBucket(DpSize(320.dp, 104.dp)))
        assertEquals(WidgetLayoutBucket.SMALL_2X2, classifyWidgetBucket(DpSize(160.dp, 130.dp)))
        assertEquals(WidgetLayoutBucket.SMALL_2X2, classifyWidgetBucket(DpSize(170.dp, 224.dp)))
        assertEquals(WidgetLayoutBucket.COMPACT_2X1, classifyWidgetBucket(DpSize(160.dp, 80.dp)))
    }

    @Test
    fun resolvedQuickJumpExcludesHeroAndFallsBackToItems() {
        val hero = WidgetDeckItem(agentId = "a1", name = "One")
        val b = WidgetDeckItem(agentId = "a2", name = "Two")
        val c = WidgetDeckItem(agentId = "a3", name = "Three")
        val snap = WidgetDeckSnapshot(
            isPaired = true,
            hero = hero,
            quickJump = listOf(hero),
            items = listOf(hero, b, c)
        )
        assertEquals(listOf("a2", "a3"), snap.resolvedQuickJump.map { it.agentId })
    }

    @Test
    fun buildPinPreviewRemoteViewsSucceeds() {
        val rv = RokBotSmartWidgetReceiver.buildPinPreviewRemoteViews(context)
        assertNotNull(rv)
    }
}
