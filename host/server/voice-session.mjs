import { randomUUID } from 'node:crypto';
import { pcmRms, pcmWav, prepareAsrWav, VoiceActivity, decodeAudio } from './voice-audio.mjs';
import { createVoiceHostSession } from './voice-host.mjs';
import { check, RateLimit } from './security.mjs';
import { VoicePlayback } from './voice-playback.mjs';
import { createVoiceSynthesisPipeline, VoiceSentenceChunker } from './voice-stream.mjs';

const MAX_REPLAY_PCM_BYTES = 14 * 1024 * 1024;
const DEFAULT_AUDIO_PACE_LEAD_MS = 1200;
const shortId = value => (typeof value === 'string' ? value.slice(0, 8) : '');

function sleepAbortable(ms, signal) {
  if (!signal) return ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();
  if (signal.aborted) return Promise.reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** Adapts the original client's realtime events to Host voice turns and configurable speech services. */
export class VoiceSession {
  constructor({ ws, speech, synthesis, hostCall, hostEvents = null, audioCache = null, agent, agentId, callId = randomUUID(), clientAEC = false, bargeInMs = 400, bufferedBargeIn = false, voicePreference = null, audioPaceLeadMs = DEFAULT_AUDIO_PACE_LEAD_MS, onClose }) {
    Object.assign(this, { ws, speech, synthesis, audioCache, agent, agentId, callId, clientAEC, bargeInMs, bufferedBargeIn, voicePreference, audioPaceLeadMs, onClose });
    this.host = createVoiceHostSession({ hostCall, hostEvents, agentId, callId });
    this.closed = false; this.jobs = new Set(); this.limiter = new RateLimit(); this.playback = new Map();
    this.activeSpoken = new Map();
    this.speaker = new VoicePlayback();
    this.alive = true;
    this.vad = new VoiceActivity({ onStart: event => this.speechStarted(event), onEnd: event => this.speechEnded(event),
      onDecision: event => {
        if ((this.bufferedBargeIn && event.buffered) || (this.speaker.isPlaying() && (event.state === 'confirmed' || event.voicedMs >= 80))) {
          console.info('[voice-onset]', JSON.stringify({ callId: shortId(callId), ...event }));
        }
      } });
    console.info('[voice-call]', JSON.stringify({ event: 'open', callId: shortId(callId), clientAEC, bargeInMs, bufferedBargeIn }));
    ws.on('message', (bytes, binary) => {
      try { check(!binary, 400, 'Expected realtime JSON'); this.message(JSON.parse(bytes.toString())); }
      catch (error) { this.error(error); }
    });
    ws.on('pong', () => { this.alive = true; });
    ws.on('error', () => this.close('disconnected'));
    ws.on('close', () => this.close('disconnected'));
    this.heartbeat = setInterval(() => {
      if (!this.alive) { ws.terminate(); return; }
      this.alive = false; ws.ping();
    }, 30_000); this.heartbeat.unref();
    this.expiry = setTimeout(() => { this.error({ status: 408, message: 'Voice session has ended' }); ws.close(1000); }, 30 * 60_000);
    this.expiry.unref();
    this.emit('session.created', { session: this.description() });
    this.emit('conversation.created', { conversation: { id: callId, object: 'realtime.conversation' } });
  }
  description() {
    return { id: this.callId, object: 'realtime.session', model: 'host-configured',
      audio: { input: { format: { type: 'audio/pcm', rate: 24000 } }, output: { format: { type: 'audio/pcm', rate: 24000 } } },
      turn_detection: { type: 'server_vad', silence_duration_ms: 850 } };
  }
  emit(type, fields = {}) {
    if (this.closed || this.ws.readyState !== 1) return;
    if (this.ws.bufferedAmount > 2 * 1024 * 1024) { this.ws.close(1013, 'Audio receiver is too slow'); return; }
    this.ws.send(JSON.stringify({ type, event_id: randomUUID(), ...fields }));
  }
  error(error) {
    this.emit('error', { error: { type: 'server_error', code: String(error.status ?? 500),
      message: error.status ? error.message : 'Voice service unavailable' } });
  }
  message(event) {
    check(event && typeof event.type === 'string', 400, 'Invalid realtime event');
    this.limiter.check('frames', 200, 1000);
    switch (event.type) {
      case 'session.update': {
        const format = event.session?.audio?.input?.format;
        check(!format || (format.type === 'audio/pcm' && format.rate === 24000), 400, 'Voice requires 24 kHz PCM');
        this.emit('session.updated', { session: this.description() }); break;
      }
      case 'input_audio_buffer.append': {
        const pcm = decodeAudio(event.audio);
        const playing = this.speaker.isPlaying();
        // Native AEC can leave a brief onset transient. Confirm barge-in for
        // the negotiated interval while retaining its onset and continuous input.
        this.vad.onsetMs = this.clientAEC && playing ? this.bargeInMs : 120;
        // This capability confirms every utterance, including delayed echo
        // after the speaker drain receipt. Capture is never suspended.
        this.vad.buffered = this.clientAEC && this.bufferedBargeIn;
        if (!this.clientAEC && playing) this.vad.skip(pcm);
        else this.vad.append(pcm);
        break;
      }
      case 'input_audio_buffer.commit': this.vad.commit(); break;
      case 'input_audio_buffer.clear': this.vad.clear(); this.emit('input_audio_buffer.cleared'); break;
      case 'response.cancel': this.cancel(); break;
      case 'response.playback.done': {
        const pending = this.playback.get(event.item_id);
        if (pending) {
          this.activeSpoken.delete(event.item_id);
          try { this.host.spoken(pending.id, pending.text); } catch {}
          this.playback.delete(event.item_id);
          this.speaker.finish(event.item_id);
          console.info('[voice-call]', JSON.stringify({ event: 'playback.done', callId: shortId(this.callId), itemId: shortId(event.item_id) }));
        }
        break;
      }
      // Original client may request another response after session setup/tool completion.
      // Only a completed microphone utterance creates a Host turn, preventing duplicate work.
      case 'response.create': case 'conversation.item.truncate': case 'conversation.item.create': break;
      case 'session.close': this.close('hung-up'); this.ws.close(1000); break;
      default: break;
    }
  }
  flushSpoken() {
    if (!this.activeSpoken.size) return;
    for (const pending of this.activeSpoken.values()) {
      try { this.host.spoken(pending.id, pending.text); } catch {}
    }
    this.activeSpoken.clear();
  }
  cancel(exclude = null) {
    this.flushSpoken();
    const hadResponse = Boolean(this.responseId || this.playback.size || this.jobs.size);
    this.playback.clear();
    this.speaker.cancel();
    for (const job of [...this.jobs]) {
      if (job === exclude) continue;
      job.abort.abort();
      this.jobs.delete(job);
    }
    if (this.responseId) {
      this.emit('response.cancelled', { response: { id: this.responseId, status: 'cancelled', output: [] } });
      this.responseId = null;
    }
    if (hadResponse) {
      console.info('[voice-call]', JSON.stringify({ event: 'cancel', callId: shortId(this.callId), excluded: Boolean(exclude) }));
    }
  }
  speechStarted({ audioStartMs }) {
    this.inputId = randomUUID();
    const playing = this.speaker.isPlaying();
    console.info('[voice-call]', JSON.stringify({ event: 'speech.start', callId: shortId(this.callId), itemId: shortId(this.inputId), audioStartMs, playing }));
    this.emit('input_audio_buffer.speech_started', { item_id: this.inputId, audio_start_ms: audioStartMs });
    // Immediate barge-in when the Bot is speaking; while still thinking/waiting,
    // wait for non-empty ASR before cancelling so ambient noise does not abort a turn.
    if (playing) this.cancel();
  }
  speechEnded({ pcm, audioEndMs }) {
    const id = this.inputId ?? randomUUID(); this.inputId = null;
    const durMs = Math.round(pcm.length / 48);
    console.info('[voice-call]', JSON.stringify({ event: 'speech.end', callId: shortId(this.callId), itemId: shortId(id), pcmBytes: pcm.length, durMs, rawRms: pcmRms(pcm) }));
    const job = { abort: new AbortController() };
    this.commitInput(id, audioEndMs);
    this.jobs.add(job);
    void this.turn(id, pcm, job).catch(error => {
      if (!job.abort.signal.aborted && !this.closed) this.error(error);
    }).finally(() => this.jobs.delete(job));
  }
  commitInput(id, audioEndMs) {
    this.emit('input_audio_buffer.speech_stopped', { item_id: id, audio_end_ms: audioEndMs });
    this.emit('input_audio_buffer.committed', { item_id: id, previous_item_id: null });
  }
  async turn(id, pcm, job) {
    this.limiter.check('turns', 30);
    const signal = job.abort.signal;
    const asrStarted = Date.now();
    const asrWav = prepareAsrWav(pcm);
    const result = await this.speech.transcribe({ audioBase64: asrWav.toString('base64'), mimeType: 'audio/wav' }, signal);
    signal.throwIfAborted();
    const userText = result.text.trim();
    console.info('[voice-call]', JSON.stringify({ event: 'asr.done', callId: shortId(this.callId), itemId: shortId(id), asrMs: Date.now() - asrStarted, chars: userText.length, wavBytes: asrWav.length }));
    if (!userText) return;
    if (this.audioCache) void this.audioCache.put({ agentId: this.agentId, speaker: 'user', text: userText }, asrWav).catch(() => {});
    if (this.responseId || this.jobs.size > 1) this.cancel(job);
    this.emit('conversation.item.input_audio_transcription.completed', { item_id: id, content_index: 0, transcript: result.text });
    const responseId = randomUUID(), itemId = randomUUID(); this.responseId = responseId;
    this.emit('response.created', { response: { id: responseId, object: 'realtime.response', status: 'in_progress', output: [] } });
    const turnStarted = Date.now();
    const chunker = new VoiceSentenceChunker();
    let itemStarted = false;
    let clearedStaleSpeechStart = false;
    let firstAudioLogged = false;
    let firstAudioAt = 0;
    let paceOriginAt = 0;
    let pacedAudioMs = 0;
    let streamedTranscript = '';
    let audioChunksCount = 0;
    let audioBytes = 0;
    let cachedPcmBytes = 0;
    const replyChunks = [];
    const ensureItemStarted = () => {
      if (itemStarted) return;
      itemStarted = true;
      // If ambient noise triggered speech_started while the Bot was thinking, clear it before
      // sending audio deltas so the client does not silently drop deltas while isCallerSpeaking is true.
      if (this.inputId) {
        const staleId = this.inputId;
        this.inputId = null;
        this.vad.clear();
        this.emit('input_audio_buffer.speech_stopped', { item_id: staleId, audio_end_ms: this.vad.offsetMs });
        clearedStaleSpeechStart = true;
      }
      this.emit('response.output_item.added', { response_id: responseId, output_index: 0,
        item: { id: itemId, type: 'message', role: 'assistant', status: 'in_progress', content: [] } });
    };
    const pipeline = createVoiceSynthesisPipeline({
      signal,
      synthesize: (sentence, ttsSignal) => this.synthesis.stream(sentence, { signal: ttsSignal, agent: this.agent, preference: this.voicePreference }),
      onSegmentStart: (sentence) => {
        signal.throwIfAborted();
        ensureItemStarted();
        const delta = streamedTranscript ? ` ${sentence}` : sentence;
        streamedTranscript += delta;
        if (audioChunksCount > 0 && streamedTranscript) {
          this.activeSpoken.set(itemId, { id, text: streamedTranscript });
        }
        this.emit('response.audio_transcript.delta', { response_id: responseId, item_id: itemId, output_index: 0, content_index: 0, delta });
      },
      onChunk: async (chunk) => {
        signal.throwIfAborted();
        const now = Date.now();
        if (paceOriginAt === 0 || now >= paceOriginAt + pacedAudioMs) {
          paceOriginAt = now;
          pacedAudioMs = 0;
        } else if (Number.isFinite(this.audioPaceLeadMs) && pacedAudioMs > this.audioPaceLeadMs) {
          const waitMs = (paceOriginAt + pacedAudioMs - this.audioPaceLeadMs) - now;
          if (waitMs > 0) {
            await sleepAbortable(waitMs, signal);
            signal.throwIfAborted();
          }
        }
        ensureItemStarted();
        if (!firstAudioLogged) {
          firstAudioLogged = true;
          firstAudioAt = Date.now();
          console.info('[voice-call]', JSON.stringify({
            event: 'response.audio.first',
            callId: shortId(this.callId),
            itemId: shortId(itemId),
            ttsFirstMs: firstAudioAt - turnStarted,
            clearedStaleSpeechStart,
            firstChunkBytes: chunk.length,
          }));
        }
        audioChunksCount += 1;
        if (streamedTranscript) {
          this.activeSpoken.set(itemId, { id, text: streamedTranscript });
        }
        audioBytes += chunk.length;
        if (this.audioCache && cachedPcmBytes + chunk.length <= MAX_REPLAY_PCM_BYTES) {
          replyChunks.push(chunk);
          cachedPcmBytes += chunk.length;
        }
        this.speaker.append(itemId, chunk.length);
        if (!this.clientAEC) this.vad.clear();
        this.emit('response.audio.delta', { response_id: responseId, item_id: itemId, output_index: 0, content_index: 0, delta: chunk.toString('base64') });
        pacedAudioMs += chunk.length / 48;
      },
    });
    let sawDeltas = false;
    const reply = await this.host.turn({
      id,
      text: result.text,
      signal,
      onDelta: (delta) => {
        sawDeltas = true;
        for (const segment of chunker.push(delta)) pipeline.push(segment);
      },
    });
    const nudgeMs = Date.now() - turnStarted;
    signal.throwIfAborted();
    if (sawDeltas) {
      for (const tail of chunker.flush()) pipeline.push(tail);
    } else if (reply.text) {
      pipeline.push(reply.text);
    }
    await pipeline.finish();
    signal.throwIfAborted();
    if (itemStarted) {
      const spokenText = reply.text || streamedTranscript;
      if (spokenText) {
        this.activeSpoken.delete(itemId);
        this.playback.set(itemId, { id, text: spokenText });
        try { this.host.spoken(id, spokenText); } catch {}
      }
      if (spokenText && replyChunks.length && this.audioCache) {
        void this.audioCache.put({ agentId: this.agentId, speaker: 'assistant', text: spokenText }, pcmWav(Buffer.concat(replyChunks), { sampleRate: 24_000 })).catch(() => {});
      }
      console.info('[voice-call]', JSON.stringify({
        event: 'response.audio.done',
        callId: shortId(this.callId),
        itemId: shortId(itemId),
        nudgeMs,
        emitSpanMs: firstAudioAt ? Date.now() - firstAudioAt : 0,
        chunks: audioChunksCount,
        audioBytes,
        audioMs: Math.round(audioBytes / 48),
      }));
      this.emit('response.audio.done', { response_id: responseId, item_id: itemId, output_index: 0, content_index: 0 });
      this.emit('response.audio_transcript.done', { response_id: responseId, item_id: itemId, output_index: 0, content_index: 0, transcript: spokenText });
    }
    this.emit('response.done', { response: { id: responseId, object: 'realtime.response', status: 'completed', output: [] } });
    if (this.responseId === responseId) this.responseId = null;
  }
  close(ending = 'hung-up') {
    if (this.closed) return;
    this.cancel(); this.closed = true; this.vad.close(); clearInterval(this.heartbeat); clearTimeout(this.expiry);
    this.onClose?.();
    this.ending = this.host.end({ ending }).catch(error => console.error(`[voice] record failed: ${error.status ?? error.name}`));
    return this.ending;
  }
}
