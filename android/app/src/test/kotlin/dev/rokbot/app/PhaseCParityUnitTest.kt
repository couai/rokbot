package dev.rokbot.app

import android.media.AudioManager
import dev.rokbot.app.data.model.AgentSummary
import dev.rokbot.app.ui.chat.ClientSilenceVad
import dev.rokbot.app.ui.chat.VOICE_MIC_WATCHDOG_MS
import dev.rokbot.app.ui.chat.VOICE_SHEET_ENTER_MS
import dev.rokbot.app.ui.chat.VOICE_SHEET_EXIT_MS
import dev.rokbot.app.ui.chat.VOICE_VAD_SILENCE_MS
import dev.rokbot.app.ui.chat.VoiceAudioFocusState
import dev.rokbot.app.ui.chat.VoiceAudioQueueGate
import dev.rokbot.app.ui.chat.VoiceCallActivity
import dev.rokbot.app.ui.chat.VoiceCallPhase
import dev.rokbot.app.ui.chat.VoiceCallSessionController
import dev.rokbot.app.ui.chat.computeBargeInTruncation
import dev.rokbot.app.ui.chat.computePcm16Rms
import dev.rokbot.app.ui.chat.computePlayedAudioMs
import dev.rokbot.app.ui.chat.reduceAudioFocusChange
import dev.rokbot.app.ui.chat.resolveVoiceCallLivingState
import dev.rokbot.app.ui.chat.shouldTriggerMicWatchdog
import dev.rokbot.app.ui.chat.synthesizeChimePcm16
import dev.rokbot.app.ui.components.BotLivingState
import dev.rokbot.nativeapp.ComputerViewerActivity
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class PhaseCParityUnitTest {

    @Test
    fun bargeInByteToMsTruncationOrdering_capturesBeforeStopReset() {
        // 24kHz * 2 bytes/sample = 48,000 bytes/sec -> 48 bytes/ms
        assertEquals(0L, computePlayedAudioMs(0L, 24_000))
        assertEquals(1000L, computePlayedAudioMs(48_000L, 24_000))
        assertEquals(2500L, computePlayedAudioMs(120_000L, 24_000))

        // Capturing before stopActivePlayback preserves active itemId and exact playedMs
        val captured = computeBargeInTruncation(
            activeItemId = "item-resp-42",
            playedAudioBytes = 72_000L,
            sampleRateHz = 24_000
        )
        assertEquals("item-resp-42", captured.itemId)
        assertEquals(1500L, captured.playedMs)

        // Blank itemId normalizes to null while preserving playedMs
        val blankItem = computeBargeInTruncation("   ", 48_000L, 24_000)
        assertNull(blankItem.itemId)
        assertEquals(1000L, blankItem.playedMs)
    }

    @Test
    fun clientSilenceVad_transitionsSpeechOnsetSilence900msCommitAndManualDone() {
        assertEquals(650L, VOICE_VAD_SILENCE_MS)
        val vad = ClientSilenceVad(speechThreshold = 0.04f, speechOnsetMs = 120L, silenceCommitMs = 900L)

        // Short transient spike (100ms < 120ms onset) does not activate speech
        val spike = vad.onAudioFrame(rms = 0.12f, frameDurationMs = 100L, isMuted = false)
        assertFalse(spike.speechStarted)
        assertFalse(spike.isSpeechActive)

        // Sustained speech (>= 120ms) emits speechStarted
        val onset = vad.onAudioFrame(rms = 0.15f, frameDurationMs = 40L, isMuted = false)
        assertTrue(onset.speechStarted)
        assertTrue(onset.isSpeechActive)
        assertTrue(vad.hasUncommittedSpeech)

        // 800ms of post-speech silence does NOT auto-commit yet
        val s1 = vad.onAudioFrame(rms = 0.01f, frameDurationMs = 500L, isMuted = false)
        assertFalse(s1.speechStoppedCommit)
        val s2 = vad.onAudioFrame(rms = 0.01f, frameDurationMs = 300L, isMuted = false)
        assertFalse(s2.speechStoppedCommit)
        assertEquals(800L, s2.silenceElapsedMs)

        // Crossing 900ms post-speech silence triggers auto-commit and resets speech state
        val commit = vad.onAudioFrame(rms = 0.01f, frameDurationMs = 100L, isMuted = false)
        assertTrue(commit.speechStoppedCommit)
        assertFalse(commit.isSpeechActive)
        assertFalse(vad.hasUncommittedSpeech)

        // Manual "Done / Send" resets active speech immediately
        vad.onAudioFrame(rms = 0.2f, frameDurationMs = 150L, isMuted = false)
        assertTrue(vad.isSpeechActive)
        assertTrue(vad.onManualCommit())
        assertFalse(vad.isSpeechActive)
        assertFalse(vad.hasUncommittedSpeech)
    }

    @Test
    fun cjkComposingSpanDeltaExtraction_preservesComposingAndEmitsCommittedDeltas() {
        // 1. Active Pinyin composing ("nihao", composingStart = 0): MUST NOT clear buffer or emit text
        val composing1 = ComputerViewerActivity.extractComposingDelta("", "nihao", 0)
        assertFalse(composing1.shouldClearBuffer)
        assertEquals(0, composing1.backspaceCount)
        assertEquals("", composing1.textToInsert)
        assertEquals("", composing1.nextCommittedText)

        // 2. User picks "你好" and immediately keeps typing Pinyin "wo" (composingStart = 2):
        // emits committed "你好" while keeping buffer intact (shouldClearBuffer = false)!
        val midCommit = ComputerViewerActivity.extractComposingDelta("", "你好wo", 2)
        assertFalse(midCommit.shouldClearBuffer)
        assertEquals(0, midCommit.backspaceCount)
        assertEquals("你好", midCommit.textToInsert)
        assertEquals("你好", midCommit.nextCommittedText)

        // 3. Composition finishes ("你好我", composingStart = -1):
        // emits remaining delta "我" and signals safe clear
        val finished = ComputerViewerActivity.extractComposingDelta(midCommit.nextCommittedText, "你好我", -1)
        assertTrue(finished.shouldClearBuffer)
        assertEquals(0, finished.backspaceCount)
        assertEquals("我", finished.textToInsert)
        assertEquals("", finished.nextCommittedText)

        // 4. Editing committed prefix before composing span emits exact backspace + replacement
        val edited = ComputerViewerActivity.extractComposingDelta("你好", "你世界wo", 3)
        assertFalse(edited.shouldClearBuffer)
        assertEquals(1, edited.backspaceCount)
        assertEquals("世界", edited.textToInsert)
        assertEquals("你世界", edited.nextCommittedText)
    }

    @Test
    fun audioFocusTransitions_muteAndRestoreAcrossTransientLossDuckAndGain() {
        val initial = VoiceAudioFocusState(isMuted = false)

        // Transient loss mutes mic and remembers unmuted state
        val lostTransient = reduceAudioFocusChange(initial, AudioManager.AUDIOFOCUS_LOSS_TRANSIENT)
        assertTrue(lostTransient.isMuted)
        assertTrue(lostTransient.pausedByFocusLoss)
        assertFalse(lostTransient.wasMutedBeforeLoss)

        // Regaining focus restores previous unmuted state
        val regained = reduceAudioFocusChange(lostTransient, AudioManager.AUDIOFOCUS_GAIN)
        assertFalse(regained.isMuted)
        assertFalse(regained.pausedByFocusLoss)

        // User was already muted before transient loss -> remains muted after gain
        val userMuted = VoiceAudioFocusState(isMuted = true)
        val lostWhileMuted = reduceAudioFocusChange(userMuted, AudioManager.AUDIOFOCUS_LOSS_TRANSIENT)
        assertTrue(lostWhileMuted.isMuted)
        assertTrue(lostWhileMuted.wasMutedBeforeLoss)
        val gainedWhileMuted = reduceAudioFocusChange(lostWhileMuted, AudioManager.AUDIOFOCUS_GAIN)
        assertTrue(gainedWhileMuted.isMuted)
        assertFalse(gainedWhileMuted.pausedByFocusLoss)

        // Ducking flags duck without muting mic, then clears on GAIN
        val ducked = reduceAudioFocusChange(initial, AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK)
        assertTrue(ducked.isDucking)
        assertFalse(ducked.isMuted)
        val unducked = reduceAudioFocusChange(ducked, AudioManager.AUDIOFOCUS_GAIN)
        assertFalse(unducked.isDucking)
    }

    @Test
    fun pcmRmsChimeWatchdogLivingStateAndAppWideController_contractsHold() {
        assertEquals(320, VOICE_SHEET_ENTER_MS)
        assertEquals(260, VOICE_SHEET_EXIT_MS)
        assertEquals(3_000L, VOICE_MIC_WATCHDOG_MS)

        // True PCM16 RMS from real bytes (silent vs full-scale square wave)
        assertEquals(0f, computePcm16Rms(ByteArray(40)), 0.0001f)
        val halfScale = ByteArray(4) { idx -> if (idx % 2 == 0) 0x00 else 0x40 } // 0x4000 = 16384 (~0.5)
        assertEquals(0.5f, computePcm16Rms(halfScale), 0.005f)

        // Connect/disconnect synthesized chimes have non-zero PCM energy
        val connectChime = synthesizeChimePcm16(isConnect = true)
        val disconnectChime = synthesizeChimePcm16(isConnect = false)
        assertTrue(connectChime.isNotEmpty())
        assertTrue(disconnectChime.isNotEmpty())
        assertTrue(computePcm16Rms(connectChime) > 0.01f)
        assertTrue(computePcm16Rms(disconnectChime) > 0.01f)

        // 3s AudioRecord zero-byte stall watchdog
        assertFalse(shouldTriggerMicWatchdog(lastNonZeroReadAtMs = 1_000L, nowMs = 3_999L))
        assertTrue(shouldTriggerMicWatchdog(lastNonZeroReadAtMs = 1_000L, nowMs = 4_000L))

        // Living avatar poses map cleanly across call activities
        assertEquals(BotLivingState.SPAWNING, resolveVoiceCallLivingState(VoiceCallPhase.CONNECTING, VoiceCallActivity.QUIET))
        assertEquals(BotLivingState.LISTENING, resolveVoiceCallLivingState(VoiceCallPhase.LIVE, VoiceCallActivity.CALLER_SPEAKING))
        assertEquals(BotLivingState.THINKING, resolveVoiceCallLivingState(VoiceCallPhase.LIVE, VoiceCallActivity.AGENT_THINKING))
        assertEquals(BotLivingState.STREAMING, resolveVoiceCallLivingState(VoiceCallPhase.LIVE, VoiceCallActivity.AGENT_SPEAKING))
        assertEquals(BotLivingState.FAILED, resolveVoiceCallLivingState(VoiceCallPhase.FAILED, VoiceCallActivity.QUIET))

        // Hoisted VoiceCallSessionController survives minimize/expand across routes
        val ctrl = VoiceCallSessionController()
        val agent = AgentSummary(id = "bot-1", name = "Nova")
        ctrl.startOrExpandCall(agent, listOf(agent), "http://127.0.0.1:18990")
        assertTrue(ctrl.hasActiveCall)
        assertTrue(ctrl.isSheetVisible)
        assertTrue(ctrl.isCallActiveFor("bot-1"))

        ctrl.minimizeSheet()
        assertTrue(ctrl.hasActiveCall)
        assertFalse(ctrl.isSheetVisible)

        ctrl.expandSheet()
        assertTrue(ctrl.isSheetVisible)

        ctrl.clearSession()
        assertFalse(ctrl.hasActiveCall)
        assertFalse(ctrl.isSheetVisible)
    }

    @Test
    fun voiceAudioQueueGate_dropsStaleGenerationChunksImmediatelyOnBargeIn() {
        val gate = VoiceAudioQueueGate()
        val g0 = gate.currentGeneration()
        assertTrue(gate.shouldPlay(g0))
        val g1 = gate.advanceGeneration()
        assertFalse(gate.shouldPlay(g0))
        assertTrue(gate.shouldPlay(g1))
    }
}
