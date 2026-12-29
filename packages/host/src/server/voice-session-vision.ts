import { VoiceScreenTimeline } from '../kernel/engine/index.js';
import type { AgentKernel } from '../kernel/kernel.js';
import { uuid } from '../util/ids.js';
import type { ActiveAgentCall, PendingVoiceSession, SendVoiceEvent } from './voice-call-types.js';

interface LiveVisionSnapshot {
  image?: { mimeType: string; base64: string };
  note?: string;
  capturedAtMs: number;
  seq: number;
}

const VISION_TTL_MS = 90_000;
const TURN_PREFETCH_MAX_AGE_MS = 1_500;
const SCREEN_QUERY_MAX_AGE_MS = 500;
const FRAME_PULL_TIMEOUT_MS = 1_200;
const MAX_VISION_IMAGE_BASE64_LEN = 2_000_000; // ~1.5 MB decoded

// Frame pulls and their timeout handles belong to one socket, including across agent transfers.
export function createVoiceSessionVision(
  session: PendingVoiceSession,
  activeCall: ActiveAgentCall,
  kernel: AgentKernel | undefined,
  sendEvent: SendVoiceEvent,
) {
  const { callId, ws } = activeCall;
  let screenVisionActive = false;
  let clientSupportsFramePull = false;
  let latestVision: LiveVisionSnapshot | null = null;
  let visionSeq = 0;
  const screenTimeline =
    typeof (kernel as { createVoiceScreenTimeline?: unknown } | undefined)?.createVoiceScreenTimeline ===
    'function'
      ? kernel!.createVoiceScreenTimeline(session.agentId, session.userId, callId)
      : new VoiceScreenTimeline({ callId, archiveDir: null });
  const pendingVisionPulls = new Map<
    string,
    { resolve: (snap: LiveVisionSnapshot | null) => void; timer: ReturnType<typeof setTimeout> }
  >();

  const clearAllPendingPulls = (value: LiveVisionSnapshot | null) => {
    for (const [id, entry] of pendingVisionPulls.entries()) {
      clearTimeout(entry.timer);
      pendingVisionPulls.delete(id);
      entry.resolve(value);
    }
  };

  const resolvePendingPull = (requestId: string | undefined, snap: LiveVisionSnapshot | null) => {
    if (requestId) {
      const entry = pendingVisionPulls.get(requestId);
      if (entry) {
        clearTimeout(entry.timer);
        pendingVisionPulls.delete(requestId);
        entry.resolve(snap);
      }
      return;
    }
    if (snap?.image && pendingVisionPulls.size > 0) {
      clearAllPendingPulls(snap);
    }
  };

  const getFreshVisionContext = ():
    | {
        images: Array<{ mimeType: string; base64: string }>;
        note?: string;
        capturedAtMs?: number;
        seq?: number;
        screenVisionActive?: boolean;
      }
    | undefined => {
    const nowMs = Date.now();
    if (latestVision && nowMs - latestVision.capturedAtMs > VISION_TTL_MS) {
      latestVision = null;
    }
    if (!latestVision && !screenVisionActive) return undefined;
    const images = latestVision?.image ? [latestVision.image] : [];
    const note = latestVision?.note;
    if (images.length === 0 && !note && !screenVisionActive) return undefined;
    return {
      images,
      ...(note ? { note } : {}),
      ...(latestVision ? { capturedAtMs: latestVision.capturedAtMs, seq: latestVision.seq } : {}),
      screenVisionActive,
    };
  };

  const requestFreshVisionFrame = async (opts: {
    reason: string;
    maxAgeMs: number;
    timeoutMs?: number;
    force?: boolean;
  }) => {
    const nowMs = Date.now();
    if (latestVision?.image && nowMs - latestVision.capturedAtMs <= opts.maxAgeMs) {
      return getFreshVisionContext();
    }
    if (!screenVisionActive || !clientSupportsFramePull || ws.readyState !== ws.OPEN) {
      return getFreshVisionContext();
    }
    const requestId = `vpull-${uuid().slice(0, 10)}`;
    const timeoutMs = Math.max(200, opts.timeoutMs ?? FRAME_PULL_TIMEOUT_MS);
    await new Promise<LiveVisionSnapshot | null>((resolve) => {
      const timer = setTimeout(() => {
        pendingVisionPulls.delete(requestId);
        resolve(latestVision);
      }, timeoutMs);
      pendingVisionPulls.set(requestId, { resolve, timer });
      try {
        sendEvent('voice.request_screen_frame', {
          requestId,
          reason: opts.reason,
          force: opts.force ?? true,
        });
      } catch {
        clearTimeout(timer);
        pendingVisionPulls.delete(requestId);
        resolve(latestVision);
      }
    });
    return getFreshVisionContext();
  };

  const clear = () => {
    screenVisionActive = false;
    latestVision = null;
    screenTimeline.clear();
    activeCall.sidecar?.clearFrames();
    clearAllPendingPulls(null);
  };

  const updateSession = (sObj: Record<string, unknown>) => {
    if (typeof sObj.screenVisionEnabled === 'boolean') {
      if (sObj.screenVisionEnabled) screenVisionActive = true;
      else clear();
    }
    if (typeof sObj.screenFramePull === 'boolean') {
      clientSupportsFramePull = sObj.screenFramePull;
    }
  };

  // Only an accepted frame or note with triggerTurn set can enqueue a voice turn.
  const acceptFrame = (msg: Record<string, unknown>): string | undefined => {
    const requestId =
      typeof msg.requestId === 'string' && msg.requestId.trim() ? msg.requestId.trim() : undefined;
    if (msg.unavailable === true) {
      resolvePendingPull(requestId, null);
      return;
    }
    const rawImage = typeof msg.image === 'string' ? msg.image.trim() : '';
    const rawNote = typeof msg.note === 'string' ? msg.note.trim().slice(0, 4000) : '';
    const atMs = Date.now();
    let acceptedImage = false;
    let parsedImage: { mimeType: string; base64: string } | undefined;
    if (rawImage) {
      const match = /^data:(image\/(?:jpeg|jpg|png|webp));base64,([A-Za-z0-9+/=]+)$/i.exec(rawImage);
      if (!match) {
        resolvePendingPull(requestId, null);
        sendEvent('error', {
          error: { type: 'invalid_request_error', code: 'invalid_image', message: 'image must be a base64 data URL (jpeg/png/webp)' },
        });
        return;
      }
      const mimeRaw = match[1]!.toLowerCase();
      const mimeType = mimeRaw === 'image/jpg' ? 'image/jpeg' : mimeRaw;
      const base64 = match[2]!;
      if (base64.length > MAX_VISION_IMAGE_BASE64_LEN) {
        resolvePendingPull(requestId, null);
        sendEvent('error', {
          error: { type: 'invalid_request_error', code: 'image_too_large', message: 'vision frame exceeds 1.5MB limit' },
        });
        return;
      }
      parsedImage = { mimeType, base64 };
      acceptedImage = true;
    }
    if (acceptedImage && parsedImage) {
      screenVisionActive = true;
      visionSeq += 1;
      latestVision = {
        image: parsedImage,
        ...(rawNote ? { note: rawNote } : {}),
        capturedAtMs: atMs,
        seq: visionSeq,
      };
      screenTimeline.ingestFrame({
        mimeType: parsedImage.mimeType,
        base64: parsedImage.base64,
        ...(rawNote ? { note: rawNote } : {}),
        capturedAtMs: atMs,
        seq: visionSeq,
      });
      resolvePendingPull(requestId, latestVision);
    } else if (rawNote) {
      screenVisionActive = true;
      visionSeq += 1;
      const freshImage =
        latestVision?.image && atMs - latestVision.capturedAtMs <= VISION_TTL_MS
          ? latestVision.image
          : undefined;
      latestVision = {
        ...(freshImage ? { image: freshImage } : {}),
        note: rawNote,
        capturedAtMs: atMs,
        seq: visionSeq,
      };
      resolvePendingPull(requestId, latestVision);
    } else if (msg.unchanged === true && latestVision) {
      latestVision = { ...latestVision, capturedAtMs: atMs };
      resolvePendingPull(requestId, latestVision);
    } else if (requestId) {
      resolvePendingPull(requestId, latestVision);
    }
    sendEvent('input_image.accepted', {
      bufferedCount: latestVision?.image ? 1 : 0,
      hasNote: Boolean(latestVision?.note),
      acceptedImage,
      ...(requestId ? { requestId } : {}),
      seq: visionSeq,
      atMs,
    });
    if (msg.triggerTurn === true && (acceptedImage || rawNote)) {
      return rawNote || 'A picture of what the caller just picked on their screen.';
    }
  };

  const prefetchFrame = () => {
    if (!screenVisionActive) return undefined;
    return requestFreshVisionFrame({ reason: 'voice_turn_start', maxAgeMs: TURN_PREFETCH_MAX_AGE_MS, force: true })
      .catch(() => undefined);
  };

  const getTurnContext = () => {
    const rawVision = getFreshVisionContext();
    const hasTimelineHistory = Boolean(screenTimeline?.hasHistory());
    if (!rawVision && !screenVisionActive && !hasTimelineHistory) return undefined;
    return {
      images: rawVision?.images ?? [],
      ...(rawVision?.note ? { note: rawVision.note } : {}),
      ...(rawVision?.capturedAtMs !== undefined ? { capturedAtMs: rawVision.capturedAtMs } : {}),
      ...(rawVision?.seq !== undefined ? { seq: rawVision.seq } : {}),
      ...(screenVisionActive ? { screenVisionActive: true } : {}),
      ...(screenTimeline ? { timeline: screenTimeline } : {}),
      requestFreshFrame: (reason: string) =>
        requestFreshVisionFrame({ reason, maxAgeMs: SCREEN_QUERY_MAX_AGE_MS, force: true }),
    };
  };

  const dispose = () => {
    screenTimeline.dispose();
    clearAllPendingPulls(null);
  };

  return { updateSession, clear, acceptFrame, prefetchFrame, getTurnContext, dispose };
}
