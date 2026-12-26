import { bi, type Lang } from './i18n';

export type MicFaultKind =
  | 'mic_denied'
  | 'mic_in_use'
  | 'mic_unplugged'
  | 'mic_silent'
  | 'mic_stall'
  | 'mic_timeout'
  | 'prompt_unanswered'
  | 'mic_unavailable';

export interface MicFaultDescription {
  kind: MicFaultKind;
  title: string;
  hint: string;
  recoverable: boolean;
}

export const VOICE_MAX_REDIAL_ATTEMPTS = 3;
const REDIAL_BACKOFF_MS = [1200, 2500, 4500] as const;

export function computeRedialDelayMs(attempt: number): number {
  const idx = Math.max(0, Math.min(REDIAL_BACKOFF_MS.length - 1, Math.floor(attempt)));
  return REDIAL_BACKOFF_MS[idx] ?? 4500;
}

export function classifyMicError(err: unknown, timedOut = false): MicFaultKind {
  if (timedOut) return 'prompt_unanswered';
  if (!err || typeof err !== 'object') return 'mic_unavailable';
  const rec = err as { name?: unknown; message?: unknown };
  const name = typeof rec.name === 'string' ? rec.name : '';
  const msg = typeof rec.message === 'string' ? rec.message.toLowerCase() : '';

  if (
    name === 'NotAllowedError' ||
    name === 'PermissionDeniedError' ||
    msg.includes('permission denied') ||
    msg.includes('not allowed')
  ) {
    return 'mic_denied';
  }
  if (
    name === 'NotReadableError' ||
    name === 'TrackStartError' ||
    msg.includes('in use') ||
    msg.includes('could not start audio source') ||
    msg.includes('device busy')
  ) {
    return 'mic_in_use';
  }
  if (
    name === 'NotFoundError' ||
    name === 'OverconstrainedError' ||
    msg.includes('requested device not found') ||
    msg.includes('no audio input')
  ) {
    return 'mic_unplugged';
  }
  if (name === 'AbortError' || msg.includes('aborted')) {
    return 'mic_stall';
  }
  if (name === 'TimeoutError' || msg.includes('timeout')) {
    return 'mic_timeout';
  }
  return 'mic_unavailable';
}

export function describeMicFault(kind: MicFaultKind, lang: Lang): MicFaultDescription {
  switch (kind) {
    case 'mic_denied':
      return {
        kind,
        title: bi('麦克风权限被拒绝', 'Microphone access denied', lang),
        hint: bi(
          '请在系统设置或浏览器地址栏中允许使用麦克风，然后点击重试。',
          'Enable microphone access in system or browser settings, then retry.',
          lang,
        ),
        recoverable: true,
      };
    case 'mic_in_use':
      return {
        kind,
        title: bi('麦克风正被其他应用占用', 'Microphone is in use', lang),
        hint: bi(
          '请关闭正在占用麦克风的其他应用或会议软件，再重新连接。',
          'Close other apps using the microphone or reconnect it, then try again.',
          lang,
        ),
        recoverable: true,
      };
    case 'mic_unplugged':
      return {
        kind,
        title: bi('未找到可用麦克风', 'No microphone found', lang),
        hint: bi(
          '请连接麦克风或检查系统输入设备设置后重试。',
          'Connect a microphone or check your audio input device settings.',
          lang,
        ),
        recoverable: true,
      };
    case 'mic_silent':
      return {
        kind,
        title: bi('麦克风未检测到声音输入', 'Microphone is silent', lang),
        hint: bi(
          '麦克风持续输出静音帧，请确认设备未在硬件端静音或尝试切换输入源。',
          'Only silent frames were received. Check hardware mute or switch input devices.',
          lang,
        ),
        recoverable: true,
      };
    case 'mic_stall':
      return {
        kind,
        title: bi('麦克风数据流中断', 'Microphone stream stalled', lang),
        hint: bi(
          '音频采集长时间未返回新数据，点击重试可自动恢复麦克风。',
          'Audio capture stopped delivering frames. Retry to recover the microphone.',
          lang,
        ),
        recoverable: true,
      };
    case 'mic_timeout':
      return {
        kind,
        title: bi('启动麦克风超时', 'Microphone startup timed out', lang),
        hint: bi(
          '音频设备响应超时，请稍后重试或重新插拔设备。',
          'Audio device took too long to respond. Retry or reconnect the device.',
          lang,
        ),
        recoverable: true,
      };
    case 'prompt_unanswered':
      return {
        kind,
        title: bi('权限请求未获回应', 'Microphone prompt unanswered', lang),
        hint: bi(
          '请留意系统或浏览器弹出的麦克风授权提示，确认后重试。',
          'Please respond to the system/browser microphone permission prompt and retry.',
          lang,
        ),
        recoverable: true,
      };
    case 'mic_unavailable':
    default:
      return {
        kind: 'mic_unavailable',
        title: bi('无法启动麦克风', 'Microphone unavailable', lang),
        hint: bi(
          '当前环境无法访问音频输入设备，请检查权限与设备连接后重试。',
          'Unable to access an audio input device. Check permissions and connections.',
          lang,
        ),
        recoverable: true,
      };
  }
}

export interface MicActivityMonitorOptions {
  stallAfterMs?: number;
  silentAfterMs?: number;
  now?: () => number;
  onFault?: (kind: 'mic_stall' | 'mic_silent') => void;
}

/**
 * Monitors live microphone PCM callbacks to detect stalled audio pipelines (`mic_stall`)
 * and all-zero silent hardware streams (`mic_silent`) while unmuted.
 */
export class MicActivityMonitor {
  private readonly stallAfterMs: number;
  private readonly silentAfterMs: number;
  private readonly now: () => number;
  private readonly onFault?: (kind: 'mic_stall' | 'mic_silent') => void;
  private lastFrameAtMs: number;
  private lastNonSilentAtMs: number;
  private muted = false;
  private reportedFault: 'mic_stall' | 'mic_silent' | null = null;

  constructor(opts: MicActivityMonitorOptions = {}) {
    this.stallAfterMs = Math.max(1000, opts.stallAfterMs ?? 4000);
    this.silentAfterMs = Math.max(2000, opts.silentAfterMs ?? 6000);
    this.now = opts.now ?? (() => Date.now());
    this.onFault = opts.onFault;
    const t = this.now();
    this.lastFrameAtMs = t;
    this.lastNonSilentAtMs = t;
  }

  reset(): void {
    const t = this.now();
    this.lastFrameAtMs = t;
    this.lastNonSilentAtMs = t;
    this.reportedFault = null;
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
    if (!muted) {
      this.reset();
    }
  }

  recordPcm(samples: Float32Array | Int16Array): void {
    const t = this.now();
    this.lastFrameAtMs = t;
    if (this.muted) {
      this.lastNonSilentAtMs = t;
      return;
    }
    let hasEnergy = false;
    const step = Math.max(1, Math.floor(samples.length / 64));
    for (let i = 0; i < samples.length; i += step) {
      const v = Math.abs(samples[i] ?? 0);
      if (v > (samples instanceof Int16Array ? 1 : 1e-5)) {
        hasEnergy = true;
        break;
      }
    }
    if (hasEnergy) {
      this.lastNonSilentAtMs = t;
      if (this.reportedFault !== null) {
        this.reportedFault = null;
      }
    }
  }

  check(): 'mic_stall' | 'mic_silent' | null {
    if (this.muted) return null;
    const t = this.now();
    if (t - this.lastFrameAtMs >= this.stallAfterMs) {
      if (this.reportedFault !== 'mic_stall') {
        this.reportedFault = 'mic_stall';
        this.onFault?.('mic_stall');
      }
      return 'mic_stall';
    }
    if (t - this.lastNonSilentAtMs >= this.silentAfterMs) {
      if (this.reportedFault !== 'mic_silent') {
        this.reportedFault = 'mic_silent';
        this.onFault?.('mic_silent');
      }
      return 'mic_silent';
    }
    return null;
  }
}

let cachedPrewarmedCtx: AudioContext | null = null;

/**
 * Lazily creates and resumes a shared AudioContext on user gesture so dictation
 * and voice call startup avoid cold-start audio pipeline latency.
 */
export function prewarmAudioContext(): AudioContext | null {
  if (typeof window === 'undefined') return null;
  const Ctor =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctor) return null;
  try {
    if (!cachedPrewarmedCtx || cachedPrewarmedCtx.state === 'closed') {
      cachedPrewarmedCtx = new Ctor();
    }
    if (cachedPrewarmedCtx.state === 'suspended') {
      void cachedPrewarmedCtx.resume().catch(() => undefined);
    }
    return cachedPrewarmedCtx;
  } catch {
    return null;
  }
}
