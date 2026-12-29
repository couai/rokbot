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
import dev.rokbot.app.ui.chat.VoiceCancelledResponseTracker
import dev.rokbot.app.ui.chat.VoiceCallActivity
import dev.rokbot.app.ui.chat.VoiceCallPhase
import dev.rokbot.app.ui.chat.VoiceCallSessionController
import dev.rokbot.app.ui.chat.VoiceVadPacing
import dev.rokbot.app.ui.chat.calculateAudioTrackDrainWaitMs
import dev.rokbot.app.ui.chat.computeBargeInTruncation
import dev.rokbot.app.ui.chat.computePcm16Rms
import dev.rokbot.app.ui.chat.computePlayedAudioMs
import dev.rokbot.app.ui.chat.reduceAudioFocusChange
import dev.rokbot.app.ui.chat.resamplePcm16ToMono24k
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
        assertEquals(1500L, VOICE_VAD_SILENCE_MS)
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
    fun clientSilenceVad_hysteresisTailAndDefault1500msDoNotPrematurelyCommit() {
        val vad = ClientSilenceVad()
        assertEquals(1500L, vad.silenceCommitMs)
        assertTrue(vad.autoCommitEnabled)

        // Speech onset (>= 120ms) at default speechThreshold 0.025
        val onset1 = vad.onAudioFrame(rms = 0.08f, frameDurationMs = 80L, isMuted = false)
        assertFalse(onset1.speechStarted)
        val onset2 = vad.onAudioFrame(rms = 0.08f, frameDurationMs = 60L, isMuted = false)
        assertTrue(onset2.speechStarted)
        assertTrue(vad.hasUncommittedSpeech)

        // Soft tail (0.018 in [0.014, 0.025) hysteresis band) for 2s must NOT accumulate silence
        var committed = false
        repeat(20) {
            val tail = vad.onAudioFrame(rms = 0.018f, frameDurationMs = 100L, isMuted = false)
            if (tail.speechStoppedCommit) committed = true
            assertEquals(0L, tail.silenceElapsedMs)
        }
        assertFalse(committed)
        assertTrue(vad.isSpeechActive)
        assertTrue(vad.hasUncommittedSpeech)

        // True silence below effective silence threshold (0.014) accumulates from zero
        val q1 = vad.onAudioFrame(rms = 0.005f, frameDurationMs = 1000L, isMuted = false)
        assertFalse(q1.speechStoppedCommit)
        assertEquals(1000L, q1.silenceElapsedMs)
        val q2 = vad.onAudioFrame(rms = 0.005f, frameDurationMs = 499L, isMuted = false)
        assertFalse(q2.speechStoppedCommit)
        val q3 = vad.onAudioFrame(rms = 0.005f, frameDurationMs = 1L, isMuted = false)
        assertTrue(q3.speechStoppedCommit)
        assertFalse(vad.hasUncommittedSpeech)
    }

    @Test
    fun clientSilenceVad_updatePacingMatchesFourPresetsAndFromIdDefaultsToNormal() {
        assertEquals(VoiceVadPacing.FAST, VoiceVadPacing.fromId("fast"))
        assertEquals(VoiceVadPacing.NORMAL, VoiceVadPacing.fromId("normal"))
        assertEquals(VoiceVadPacing.LONG, VoiceVadPacing.fromId("long"))
        assertEquals(VoiceVadPacing.MANUAL, VoiceVadPacing.fromId("manual"))
        assertEquals(VoiceVadPacing.NORMAL, VoiceVadPacing.fromId(null))
        assertEquals(VoiceVadPacing.NORMAL, VoiceVadPacing.fromId("bogus"))
        assertEquals(900L, VoiceVadPacing.FAST.silenceMs)
        assertEquals(1500L, VoiceVadPacing.NORMAL.silenceMs)
        assertEquals(2400L, VoiceVadPacing.LONG.silenceMs)
        assertNull(VoiceVadPacing.MANUAL.silenceMs)

        val vad = ClientSilenceVad()
        vad.updatePacing(VoiceVadPacing.FAST)
        assertEquals(900L, vad.silenceCommitMs)
        assertTrue(vad.autoCommitEnabled)
        vad.updatePacing(VoiceVadPacing.LONG)
        assertEquals(2400L, vad.silenceCommitMs)
        assertTrue(vad.autoCommitEnabled)
        vad.updatePacing(VoiceVadPacing.MANUAL)
        assertFalse(vad.autoCommitEnabled)
        vad.updatePacing(VoiceVadPacing.NORMAL)
        assertEquals(1500L, vad.silenceCommitMs)
        assertTrue(vad.autoCommitEnabled)

        // Fast preset commits after 900ms of silence
        vad.updatePacing(VoiceVadPacing.FAST)
        vad.onAudioFrame(rms = 0.08f, frameDurationMs = 150L, isMuted = false)
        val fast1 = vad.onAudioFrame(rms = 0.001f, frameDurationMs = 899L, isMuted = false)
        assertFalse(fast1.speechStoppedCommit)
        val fast2 = vad.onAudioFrame(rms = 0.001f, frameDurationMs = 1L, isMuted = false)
        assertTrue(fast2.speechStoppedCommit)

        // Long preset does not commit at 2000ms but commits at 2400ms
        vad.updatePacing(VoiceVadPacing.LONG)
        vad.onAudioFrame(rms = 0.08f, frameDurationMs = 150L, isMuted = false)
        val long1 = vad.onAudioFrame(rms = 0.001f, frameDurationMs = 2000L, isMuted = false)
        assertFalse(long1.speechStoppedCommit)
        val long2 = vad.onAudioFrame(rms = 0.001f, frameDurationMs = 400L, isMuted = false)
        assertTrue(long2.speechStoppedCommit)
    }

    @Test
    fun clientSilenceVad_manualPacingNeverAutoCommitsDuringFiveSecondsOfSilenceAndManualCommitResets() {
        val vad = ClientSilenceVad()
        vad.updatePacing(VoiceVadPacing.MANUAL)
        assertFalse(vad.autoCommitEnabled)

        val onset = vad.onAudioFrame(rms = 0.08f, frameDurationMs = 150L, isMuted = false)
        assertTrue(onset.speechStarted)
        assertTrue(vad.isSpeechActive)
        assertTrue(vad.hasUncommittedSpeech)

        // 5 seconds of continuous silence must never auto-commit in manual mode
        var committed = false
        repeat(10) {
            val step = vad.onAudioFrame(rms = 0.001f, frameDurationMs = 500L, isMuted = false)
            if (step.speechStoppedCommit) committed = true
        }
        assertFalse(committed)
        assertTrue(vad.hasUncommittedSpeech)

        // Manual commit resets VAD state cleanly
        assertTrue(vad.onManualCommit())
        assertFalse(vad.isSpeechActive)
        assertFalse(vad.hasUncommittedSpeech)
        assertEquals(0L, vad.silenceAfterSpeechMs)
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

    @Test
    fun resamplePcm16ToMono24k_preservesDurationAndTailWithoutClipping() {
        // 24kHz mono passthrough
        val mono24k = ByteArray(960) { (it % 127).toByte() }
        val same = resamplePcm16ToMono24k(mono24k, mono24k.size, 24_000, 1)
        assertEquals(mono24k.size, same.size)
        assertEquals(mono24k[959], same[959])

        // 48kHz stereo (4800 frames = 100ms) -> 24kHz mono (2400 frames = 4800 bytes)
        val inFrames48k = 4800
        val stereo48k = ByteArray(inFrames48k * 4)
        for (i in 0 until inFrames48k) {
            val v = (kotlin.math.sin(2.0 * Math.PI * 440.0 * i / 48_000.0) * 16_000.0).toInt().toShort()
            for (c in 0..1) {
                val off = i * 4 + c * 2
                stereo48k[off] = (v.toInt() and 0xff).toByte()
                stereo48k[off + 1] = ((v.toInt() ushr 8) and 0xff).toByte()
            }
        }
        val out24k = resamplePcm16ToMono24k(stereo48k, stereo48k.size, 48_000, 2)
        assertEquals(2400 * 2, out24k.size)

        // Tail check: last 48 samples (2ms) must still contain signal
        var tailPeak = 0
        for (i in 2352 until 2400) {
            val lo = out24k[i * 2].toInt() and 0xff
            val hi = out24k[i * 2 + 1].toInt()
            val s = kotlin.math.abs(((hi shl 8) or lo).toShort().toInt())
            if (s > tailPeak) tailPeak = s
        }
        assertTrue("Expected non-silent tail, got $tailPeak", tailPeak > 1000)

        // 44.1kHz mono (44100 frames = 1.0s) -> 24kHz mono (~24000 frames)
        val mono44k = ByteArray(44_100 * 2)
        val outFrom44k = resamplePcm16ToMono24k(mono44k, mono44k.size, 44_100, 1)
        assertEquals(24_000 * 2, outFrom44k.size)
    }

    @Test
    fun calculateAudioTrackDrainWaitMs_computesAccurateBoundedDrainTime() {
        assertEquals(0L, calculateAudioTrackDrainWaitMs(writtenFrames = 2400, playbackHeadFrames = 2400, sampleRate = 24_000))
        assertEquals(0L, calculateAudioTrackDrainWaitMs(writtenFrames = 2400, playbackHeadFrames = 3000, sampleRate = 24_000))
        assertEquals(100L, calculateAudioTrackDrainWaitMs(writtenFrames = 4800, playbackHeadFrames = 2400, sampleRate = 24_000))
        assertEquals(1_500L, calculateAudioTrackDrainWaitMs(writtenFrames = 200_000, playbackHeadFrames = 0, sampleRate = 24_000))
        assertEquals(
            8_334L,
            calculateAudioTrackDrainWaitMs(
                writtenFrames = 200_000,
                playbackHeadFrames = 0,
                sampleRate = 24_000,
                maxWaitMs = 30_000L
            )
        )
    }

    @Test
    fun voiceCancelledResponseTracker_ignoresStaleCancelledAndUnnamedEventsUntilNewResponse() {
        val tracker = VoiceCancelledResponseTracker()
        assertFalse(tracker.shouldIgnore(responseId = null, itemId = null))
        assertFalse(tracker.shouldIgnore(responseId = "resp-1", itemId = "item-1"))

        tracker.markCancelled(responseId = "resp-1", itemId = "item-1")
        assertTrue(tracker.shouldIgnore(responseId = "resp-1", itemId = "item-other"))
        assertTrue(tracker.shouldIgnore(responseId = "resp-other", itemId = "item-1"))
        assertTrue(tracker.shouldIgnore(responseId = null, itemId = null))
        assertFalse(tracker.shouldIgnore(responseId = "resp-2", itemId = "item-2"))

        tracker.onResponseCreated(responseId = "resp-2")
        assertTrue(tracker.shouldIgnore(responseId = "resp-1", itemId = "item-other"))
        assertTrue(tracker.shouldIgnore(responseId = "resp-other", itemId = "item-1"))
        assertFalse(tracker.shouldIgnore(responseId = null, itemId = null))
        assertFalse(tracker.shouldIgnore(responseId = "resp-2", itemId = "item-2"))

        tracker.reset()
        assertFalse(tracker.shouldIgnore(responseId = "resp-1", itemId = "item-1"))
    }
}
