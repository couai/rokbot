package dev.rokbot.app

import android.Manifest
import android.app.Activity
import android.app.Application
import android.app.Notification
import android.app.NotificationManager
import android.content.Context
import android.content.Intent
import androidx.test.core.app.ApplicationProvider
import dev.rokbot.app.ui.chat.VoiceCallPhase
import dev.rokbot.app.ui.chat.VoiceCancelledResponseTracker
import dev.rokbot.app.ui.chat.VoiceVadPacing
import dev.rokbot.app.ui.chat.formatVoiceErrorMessage
import dev.rokbot.app.ui.chat.resolveVoiceEmptyTranscriptHint
import dev.rokbot.app.ui.chat.shouldShowVoiceDonePill
import dev.rokbot.nativeapp.AppContextHolder
import dev.rokbot.nativeapp.NotificationService
import dev.rokbot.nativeapp.VoiceCallService
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class VoiceCallBugfixesTest {
    private lateinit var context: Context

    @Before
    fun setUp() {
        context = ApplicationProvider.getApplicationContext()
        Shadows.shadowOf(context as Application).grantPermissions(Manifest.permission.RECORD_AUDIO)
        setAppForegroundForTest(false)
    }

    @After
    fun tearDown() {
        setAppForegroundForTest(false)
        VoiceCallService.setActionListener(null)
    }

    private fun setAppForegroundForTest(foreground: Boolean) {
        val field = AppContextHolder::class.java.getDeclaredField("sStartedCount").apply {
            isAccessible = true
        }
        field.setInt(null, if (foreground) 1 else 0)
    }

    @Test
    fun `Bug 2 formatVoiceErrorMessage localizes stt_unavailable and voice error codes in zh and en`() {
        val zhStt = formatVoiceErrorMessage(
            errCode = "stt_unavailable",
            rawMsg = "Speech transcription failed or STT provider is unconfigured",
            isZh = true
        )
        assertTrue(zhStt.contains("语音识别"))
        assertFalse(zhStt.contains("Speech transcription failed"))

        val enStt = formatVoiceErrorMessage(
            errCode = "stt_unavailable",
            rawMsg = "Speech transcription failed",
            isZh = false
        )
        assertTrue(enStt.contains("Speech-to-text (STT)"))

        val zhTts = formatVoiceErrorMessage("tts_unavailable", "TTS failed", isZh = true)
        assertTrue(zhTts.contains("语音合成"))

        val zhLlm = formatVoiceErrorMessage("voice_llm_failed", "timeout", isZh = true)
        assertTrue(zhLlm.contains("语音模型调用失败"))
        assertTrue(zhLlm.contains("timeout"))

        val zhEmpty = formatVoiceErrorMessage("voice_empty_reply", "", isZh = true)
        assertTrue(zhEmpty.contains("语音模型返回空内容"))

        val zhQueue = formatVoiceErrorMessage("queue_full", "full", isZh = true)
        assertTrue(zhQueue.contains("排队已满"))

        val zhUnknownBlank = formatVoiceErrorMessage("unknown_code", "", isZh = true)
        assertTrue(zhUnknownBlank.contains("语音服务异常"))
    }

    @Test
    fun `Bug 3 VoiceCancelledResponseTracker ignores late deltas from superseded response after response_created`() {
        val tracker = VoiceCancelledResponseTracker()
        tracker.onResponseCreated("resp-14")
        assertFalse(tracker.shouldIgnore("resp-14", "item-14"))

        // New response starts without waiting for explicit cancellation of resp-14
        tracker.onResponseCreated("resp-16")
        assertTrue(tracker.shouldIgnore("resp-14", "item-14"))
        assertTrue(tracker.shouldIgnore("resp-14", null))
        assertFalse(tracker.shouldIgnore("resp-16", "item-16"))
    }

    @Test
    fun `Bug 4 mute UI suppresses empty-transcript speak prompt and Done pill even with residual speech or manual VAD`() {
        assertEquals("已静音 · 点下方取消静音", resolveVoiceEmptyTranscriptHint(isMuted = true, isZh = true))
        assertEquals("Muted · Tap unmute below", resolveVoiceEmptyTranscriptHint(isMuted = true, isZh = false))
        assertEquals("开口说话即可开始对话", resolveVoiceEmptyTranscriptHint(isMuted = false, isZh = true))
        assertEquals("Start speaking to talk", resolveVoiceEmptyTranscriptHint(isMuted = false, isZh = false))

        // While muted, Done pill must NEVER show regardless of manual pacing or residual hasUncommittedSpeech
        assertFalse(
            shouldShowVoiceDonePill(
                phase = VoiceCallPhase.LIVE,
                showKeyboardInput = false,
                isMuted = true,
                selectedVadPacing = VoiceVadPacing.MANUAL,
                hasUncommittedSpeech = true
            )
        )
        assertFalse(
            shouldShowVoiceDonePill(
                phase = VoiceCallPhase.LIVE,
                showKeyboardInput = false,
                isMuted = true,
                selectedVadPacing = VoiceVadPacing.NORMAL,
                hasUncommittedSpeech = true
            )
        )

        // While unmuted in LIVE without keyboard open, manual pacing or uncommitted speech shows Done pill
        assertTrue(
            shouldShowVoiceDonePill(
                phase = VoiceCallPhase.LIVE,
                showKeyboardInput = false,
                isMuted = false,
                selectedVadPacing = VoiceVadPacing.MANUAL,
                hasUncommittedSpeech = false
            )
        )
        assertTrue(
            shouldShowVoiceDonePill(
                phase = VoiceCallPhase.LIVE,
                showKeyboardInput = false,
                isMuted = false,
                selectedVadPacing = VoiceVadPacing.NORMAL,
                hasUncommittedSpeech = true
            )
        )
    }

    @Test
    fun `Bug 5 VoiceCallService suppresses CallStyle banner in unlocked foreground and restores it in background or lockscreen`() {
        assertFalse(VoiceCallService.shouldShowCallStyleBanner(true, false))
        assertTrue(VoiceCallService.shouldShowCallStyleBanner(false, false))
        assertTrue(VoiceCallService.shouldShowCallStyleBanner(true, true))
        assertTrue(VoiceCallService.shouldShowCallStyleBanner(false, true))

        // Channel setup creates low-importance foreground channel alongside default CallStyle channel
        NotificationService.createChannels(context)
        val nm = context.getSystemService(NotificationManager::class.java)!!
        val fgChannel = nm.getNotificationChannel(NotificationService.CHANNEL_VOICE_CALL_FOREGROUND)
        assertNotNull(fgChannel)
        assertEquals(NotificationManager.IMPORTANCE_LOW, fgChannel.importance)
        val bgChannel = nm.getNotificationChannel(NotificationService.CHANNEL_VOICE_CALL)
        assertNotNull(bgChannel)
        assertEquals(NotificationManager.IMPORTANCE_DEFAULT, bgChannel.importance)

        // Start service while app is in foreground -> silent low-importance ongoing notification, NO CallStyle
        setAppForegroundForTest(true)
        val svcController = Robolectric.buildService(VoiceCallService::class.java).create()
        val svc = svcController.get()
        val startIntent = Intent(context, VoiceCallService::class.java).apply {
            action = VoiceCallService.ACTION_START
            putExtra("agentId", "main")
            putExtra("agentName", "本地测试")
            putExtra("startedAtMs", 1_700_000_000_000L)
        }
        svc.onStartCommand(startIntent, 0, 1)

        val fgNotif = Shadows.shadowOf(svc).lastForegroundNotification
        assertNotNull(fgNotif)
        assertEquals(NotificationService.CHANNEL_VOICE_CALL_FOREGROUND, fgNotif.channelId)
        assertTrue((fgNotif.flags and Notification.FLAG_ONGOING_EVENT) != 0)
        assertFalse(
            "Foreground in-app notification must not use CallStyle template",
            fgNotif.extras.getString(Notification.EXTRA_TEMPLATE)?.contains("CallStyle") == true
        )

        // Transition to background -> dynamically switches to CallStyle on CHANNEL_VOICE_CALL
        setAppForegroundForTest(false)
        VoiceCallService.onAppForegroundChanged(context, false)
        val bgNotif = Shadows.shadowOf(svc).lastForegroundNotification
        assertNotNull(bgNotif)
        assertEquals(NotificationService.CHANNEL_VOICE_CALL, bgNotif.channelId)
        assertTrue((bgNotif.flags and Notification.FLAG_ONGOING_EVENT) != 0)
        assertTrue(
            "Background notification must restore CallStyle template",
            bgNotif.extras.getString(Notification.EXTRA_TEMPLATE)?.contains("CallStyle") == true
        )

        // Return to unlocked foreground -> suppresses CallStyle again
        setAppForegroundForTest(true)
        VoiceCallService.onAppForegroundChanged(context, true)
        val backFgNotif = Shadows.shadowOf(svc).lastForegroundNotification
        assertEquals(NotificationService.CHANNEL_VOICE_CALL_FOREGROUND, backFgNotif.channelId)
        assertFalse(backFgNotif.extras.getString(Notification.EXTRA_TEMPLATE)?.contains("CallStyle") == true)

        // Screen locks while in foreground -> restores CallStyle for lock screen; unlocks -> suppresses again
        context.sendBroadcast(Intent(Intent.ACTION_SCREEN_OFF))
        Shadows.shadowOf(android.os.Looper.getMainLooper()).idle()
        val lockedNotif = Shadows.shadowOf(svc).lastForegroundNotification
        assertEquals(NotificationService.CHANNEL_VOICE_CALL, lockedNotif.channelId)
        assertTrue(lockedNotif.extras.getString(Notification.EXTRA_TEMPLATE)?.contains("CallStyle") == true)

        context.sendBroadcast(Intent(Intent.ACTION_USER_PRESENT))
        Shadows.shadowOf(android.os.Looper.getMainLooper()).idle()
        val unlockedNotif = Shadows.shadowOf(svc).lastForegroundNotification
        assertEquals(NotificationService.CHANNEL_VOICE_CALL_FOREGROUND, unlockedNotif.channelId)
        assertFalse(unlockedNotif.extras.getString(Notification.EXTRA_TEMPLATE)?.contains("CallStyle") == true)

        svcController.destroy()
    }
}
