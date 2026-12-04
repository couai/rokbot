const FIRST_STRONG_MIN_CHARS = 180;
const FIRST_SOFT_MIN_CHARS = 240;
const FIRST_HARD_CHARS = 320;
const NEXT_STRONG_MIN_CHARS = 180;
const NEXT_SOFT_MIN_CHARS = 240;
const NEXT_HARD_CHARS = 320;

const STRONG_BREAK_RE = /[。！？.!?\n]/;
const SOFT_BREAK_RE = /[，,、；;：:]/;
const SPEAKABLE_RE = /[\p{L}\p{N}]/u;

function isSpeakable(text) {
  return SPEAKABLE_RE.test(text);
}

/**
 * Splits streamed LLM text deltas into speakable clauses/sentences for low-latency TTS.
 * Keeps normal replies (<= 180 chars) in a single TTS request so zero-shot neural voices
 * keep consistent timbre/prosody, while still splitting long replies at sentence boundaries.
 */
export class VoiceSentenceChunker {
  constructor() {
    this.buffer = '';
    this.emittedFirst = false;
  }

  push(delta) {
    if (typeof delta !== 'string' || !delta) return [];
    this.buffer += delta;
    const out = [];
    while (true) {
      const cut = this.nextBoundary();
      if (cut <= 0) break;
      const segment = this.buffer.slice(0, cut).trim();
      this.buffer = this.buffer.slice(cut);
      if (segment && isSpeakable(segment)) {
        this.emittedFirst = true;
        out.push(segment);
      }
    }
    return out;
  }

  flush() {
    const tail = this.buffer.trim();
    this.buffer = '';
    if (!tail || !isSpeakable(tail)) return [];
    this.emittedFirst = true;
    return [tail];
  }

  nextBoundary() {
    const trimmedStart = this.buffer.search(/\S/);
    if (trimmedStart === -1) return 0;

    const strongMin = this.emittedFirst ? NEXT_STRONG_MIN_CHARS : FIRST_STRONG_MIN_CHARS;
    const softMin = this.emittedFirst ? NEXT_SOFT_MIN_CHARS : FIRST_SOFT_MIN_CHARS;
    const hardMax = this.emittedFirst ? NEXT_HARD_CHARS : FIRST_HARD_CHARS;

    let visible = 0;
    let lastWhitespace = -1;
    let lastSoftBreak = -1;
    for (let i = trimmedStart; i < this.buffer.length; i++) {
      const ch = this.buffer[i];
      if (!/\s/.test(ch)) visible += 1;
      else lastWhitespace = i + 1;

      if (STRONG_BREAK_RE.test(ch) && visible >= strongMin) {
        return i + 1;
      }
      if (SOFT_BREAK_RE.test(ch)) {
        lastSoftBreak = i + 1;
        if (visible >= softMin) return i + 1;
      }
      if (visible >= hardMax) {
        if (lastSoftBreak > trimmedStart) return lastSoftBreak;
        return lastWhitespace > trimmedStart ? lastWhitespace : i + 1;
      }
    }
    return 0;
  }
}

/**
 * Pipelines sentence-level TTS synthesis so sentence k+1 starts fetching audio while
 * sentence k streams PCM chunks to the WebSocket in strict order.
 */
export function createVoiceSynthesisPipeline({ synthesize, onChunk, onSegmentStart, onSegmentEnd, signal, prefetch = 1 }) {
  const maxConcurrent = Math.max(1, 1 + Math.max(0, prefetch));
  const pendingStarts = [];
  const queue = [];
  let draining = null;
  let firstError = null;
  let runningSyntheses = 0;
  let finished = false;

  const startItem = (item) => {
    runningSyntheses += 1;
    (async () => {
      try {
        for await (const chunk of synthesize(item.text, item.signal)) {
          if (item.signal?.aborted) break;
          item.chunks.push(chunk);
          item.notify?.();
        }
        item.done = true;
      } catch (error) {
        item.error = error;
        item.done = true;
      } finally {
        runningSyntheses -= 1;
        item.notify?.();
        pumpStarts();
      }
    })();
  };

  const pumpStarts = () => {
    while (runningSyntheses < maxConcurrent && pendingStarts.length > 0 && !signal?.aborted && !firstError) {
      startItem(pendingStarts.shift());
    }
  };

  const drain = async () => {
    while (queue.length > 0) {
      if (signal?.aborted) break;
      const item = queue[0];
      if (onSegmentStart) await onSegmentStart(item.text);
      while (true) {
        if (signal?.aborted) break;
        while (item.chunks.length > 0) {
          if (signal?.aborted) break;
          const chunk = item.chunks.shift();
          await onChunk(chunk, item.text);
        }
        if (item.done) {
          if (item.error) throw item.error;
          break;
        }
        await new Promise((resolve) => {
          item.notify = resolve;
          if (item.chunks.length > 0 || item.done || signal?.aborted) resolve();
        });
        item.notify = null;
      }
      if (!signal?.aborted && onSegmentEnd) await onSegmentEnd(item.text);
      queue.shift();
    }
  };

  const ensureDraining = () => {
    if (!draining) {
      draining = drain().catch((error) => {
        if (!firstError) firstError = error;
        throw error;
      }).finally(() => {
        draining = null;
        if (queue.length > 0 && !signal?.aborted && !firstError) ensureDraining();
      });
    }
    return draining;
  };

  return {
    push(text) {
      if (finished || signal?.aborted || firstError) return;
      if (typeof text !== 'string' || !text.trim() || !isSpeakable(text)) return;
      const item = { text: text.trim(), signal, chunks: [], done: false, error: null, notify: null };
      queue.push(item);
      pendingStarts.push(item);
      pumpStarts();
      void ensureDraining().catch(() => {});
    },
    async finish() {
      finished = true;
      while (queue.length > 0 || draining) {
        if (signal?.aborted) break;
        if (draining) await draining;
        else await ensureDraining();
      }
      if (firstError) throw firstError;
    },
  };
}
