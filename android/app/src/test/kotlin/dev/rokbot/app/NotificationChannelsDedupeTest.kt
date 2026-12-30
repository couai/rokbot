package dev.rokbot.app

import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.Context
import androidx.test.core.app.ApplicationProvider
import dev.rokbot.app.live.LiveActivityManager
import dev.rokbot.nativeapp.NotificationService
import dev.rokbot.nativeapp.Storage
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import java.io.File

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class NotificationChannelsDedupeTest {
    private val context: Context = ApplicationProvider.getApplicationContext()

    @Test
    fun createChannels_removesStaleDuplicateMessagesAttentionAndVoiceCallChannels() {
        val nm = context.getSystemService(NotificationManager::class.java)
        assertNotNull(nm)
        nm!!

        // Pre-seed legacy/stale duplicate channels (including v2) mirroring upgraded devices
        val staleIds = listOf(
            "messages",
            "messages_v2_ping_1_open_blip",
            "messages_v2_ping_2_tick",
            "messages_v2_ping_3_double_tick",
            "messages_v2_silent",
            "messages_v3_ping_1_open_blip",
            "attention_v2_ping_1_open_blip",
            "attention_v2_ping_4_chime_a",
            "attention_v2_silent",
            "attention_v3_ping_1_open_blip",
            "voice_call"
        )
        for (id in staleIds) {
            val name = when {
                id.startsWith("messages") -> "RokBot 消息"
                id.startsWith("attention") -> "RokBot 需要确认"
                else -> "RokBot 语音通话"
            }
            nm.createNotificationChannel(NotificationChannel(id, name, NotificationManager.IMPORTANCE_HIGH))
        }
        // Also ensure Live Updates channel is preserved
        LiveActivityManager.ensureChannel(context)

        Storage.setStringPref(context, "play_notification_sound", "1")
        Storage.setStringPref(context, "notification_sound_key", "ping_5_chime_b")
        NotificationService.createChannels(context)

        val ids = nm.notificationChannels.map { it.id }.toSet()
        val messageChannels = ids.filter { it == "messages" || it.startsWith("messages_") }
        val attentionChannels = ids.filter { it == "attention" || it.startsWith("attention_") }

        assertEquals(listOf("messages_v3_ping_5_chime_b"), messageChannels)
        assertEquals(listOf("attention_v3_ping_5_chime_b"), attentionChannels)
        assertTrue(ids.contains(NotificationService.CHANNEL_CONNECTION))
        assertTrue(ids.contains(NotificationService.CHANNEL_VOICE_CALL))
        assertTrue(ids.contains(NotificationService.CHANNEL_INCOMING_CALL))
        assertTrue(ids.contains(LiveActivityManager.CHANNEL_LIVE_UPDATES))
        assertTrue(!ids.contains("voice_call"))
    }

    @Test
    fun createChannels_cyclingBuiltinSoundsMuteAndCustomRevsNeverAccumulatesDuplicates() {
        val nm = context.getSystemService(NotificationManager::class.java)
        assertNotNull(nm)
        nm!!

        val soundKeys = listOf(
            "ping_1_open_blip",
            "ping_2_tick",
            "ping_3_double_tick",
            "ping_4_chime_a",
            "ping_5_chime_b"
        )
        for (key in soundKeys) {
            Storage.setStringPref(context, "play_notification_sound", "1")
            Storage.setStringPref(context, "notification_sound_key", key)
            NotificationService.createChannels(context)
            assertEquals(1, nm.notificationChannels.count { it.id == "messages" || it.id.startsWith("messages_") })
            assertEquals(1, nm.notificationChannels.count { it.id == "attention" || it.id.startsWith("attention_") })
        }

        // Toggle mute on and off
        Storage.setStringPref(context, "play_notification_sound", "0")
        NotificationService.createChannels(context)
        assertEquals(
            listOf("messages_v3_silent"),
            nm.notificationChannels.map { it.id }.filter { it == "messages" || it.startsWith("messages_") }
        )
        assertEquals(
            listOf("attention_v3_silent"),
            nm.notificationChannels.map { it.id }.filter { it == "attention" || it.startsWith("attention_") }
        )

        // Custom sound revisions replace previous custom channels cleanly
        val dir = File(context.filesDir, "notification_sounds").apply { mkdirs() }
        val customFile = File(dir, "custom_test.wav").apply { writeBytes(ByteArray(32) { 1 }) }
        try {
            Storage.setStringPref(context, "play_notification_sound", "1")
            Storage.setStringPref(context, "notification_sound_key", NotificationService.SOUND_KEY_CUSTOM)
            Storage.setStringPref(context, NotificationService.PREF_CUSTOM_SOUND_PATH, customFile.absolutePath)

            Storage.setStringPref(context, NotificationService.PREF_CUSTOM_SOUND_REV, "1")
            NotificationService.createChannels(context)
            Storage.setStringPref(context, NotificationService.PREF_CUSTOM_SOUND_REV, "2")
            NotificationService.createChannels(context)

            assertEquals(
                listOf("messages_v3_custom_2"),
                nm.notificationChannels.map { it.id }.filter { it == "messages" || it.startsWith("messages_") }
            )
            assertEquals(
                listOf("attention_v3_custom_2"),
                nm.notificationChannels.map { it.id }.filter { it == "attention" || it.startsWith("attention_") }
            )
        } finally {
            customFile.delete()
            Storage.setStringPref(context, NotificationService.PREF_CUSTOM_SOUND_PATH, "")
            Storage.setStringPref(context, "notification_sound_key", "ping_1_open_blip")
        }
    }
}
