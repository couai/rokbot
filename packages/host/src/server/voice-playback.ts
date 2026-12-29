import { uuid } from '../util/ids.js';
import type { VoiceCallTurnInput } from '../kernel/voice-tools.js';

interface SpokenSegment {
  text: string;
  estimatedMs: number;
  audioMs: number;
  complete: boolean;
}

/**
 * One identity and abort signal from microphone commit through TTS. Generation
 * completion does not imply playback completion. A client can still truncate the
 * corresponding receipt while its speaker queue drains.
 */
export class VoiceResponse {
  readonly respId: string;
  readonly outItemId: string;
  readonly abortController = new AbortController();
  cancelled = false;
  completed = false;
  drained = false;
  onInterrupt?: () => void;
  private readonly segments: SpokenSegment[] = [];
  private firstSentAt?: number;
  private sentMs = 0;
  private cutoffMs?: number;
  private explicitCutoff = false;
  private receipt?: VoiceCallTurnInput;

  constructor(notice = false) {
    this.respId = `resp-${notice ? 'notice-' : ''}${uuid().slice(0, 8)}`;
    this.outItemId = `out-${this.respId}`;
  }

  beginSegment(text: string, estimatedMs: number): void {
    this.segments.push({ text, estimatedMs, audioMs: 0, complete: false });
  }

  addSegmentAudio(ms: number): void {
    const segment = this.segments.at(-1);
    if (segment) segment.audioMs += ms;
  }

  endSegment(): void {
    const segment = this.segments.at(-1);
    if (segment) segment.complete = true;
  }

  // Coalesced PCM can span multiple segments. Only count audio actually sent.
  sent(ms: number): void {
    // Pause the inferred playhead during an underrun.
    this.firstSentAt = Math.max(this.firstSentAt ?? 0, Date.now() - this.sentMs);
    this.sentMs += ms;
  }

  get playbackPending(): boolean {
    return !this.drained && this.firstSentAt !== undefined && Date.now() - this.firstSentAt < this.sentMs;
  }

  get remainingPlaybackMs(): number {
    if (this.drained || this.cancelled || this.firstSentAt === undefined) return 0;
    return Math.max(0, Math.round(this.sentMs - (Date.now() - this.firstSentAt)));
  }

  interrupt(audioEndMs?: number): void {
    // response.cancel usually arrives first. An explicit client playhead replaces
    // the provisional wall-clock estimate, but repeated cutoffs can only shorten it.
    if (audioEndMs !== undefined) {
      this.cutoffMs = Math.min(this.explicitCutoff ? this.cutoffMs! : this.sentMs, Math.max(0, audioEndMs));
      this.explicitCutoff = true;
    } else {
      this.cutoffMs ??= this.firstSentAt === undefined ? 0 : Math.min(this.sentMs, Date.now() - this.firstSentAt);
    }
    this.cancelled = true;
    this.abortController.abort();
    this.onInterrupt?.();
    this.onInterrupt = undefined;
    if (this.receipt) this.receipt.modelFacingText = this.heardText();
  }

  attachReceipt(turn: VoiceCallTurnInput): void {
    this.receipt = turn;
    if (this.cancelled || this.abortController.signal.aborted) turn.modelFacingText = this.heardText();
  }

  private heardText(): string {
    let remaining = this.cutoffMs ?? 0;
    const heard: string[] = [];
    for (const segment of this.segments) {
      if (remaining <= 0) break;
      if (!segment.audioMs) continue;
      // The last segment may still be streaming. Its received bytes alone
      // cannot be used as the duration of the entire sentence.
      const duration = segment.complete ? segment.audioMs : Math.max(segment.estimatedMs, segment.audioMs);
      if (remaining < duration) {
        const chars = Array.from(segment.text);
        heard.push(chars.slice(0, Math.floor(chars.length * remaining / duration)).join(''));
        break;
      }
      heard.push(segment.text);
      remaining -= duration;
    }
    return `${heard.join(' ').trim()} [interrupted]`.trim();
  }
}
