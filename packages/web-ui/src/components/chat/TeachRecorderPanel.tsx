import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Camera,
  Check,
  Crosshair,
  Disc,
  Loader2,
  MessageSquare,
  Mic,
  MicOff,
  PenTool,
  Play,
  Square,
  Trash2,
  X,
} from 'lucide-react';
import type { AgentSummary } from '@rokbot/protocol';
import { bi } from '@/lib/i18n';
import { acquireMicStream } from '@/lib/mic-capture';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import { api } from '@/transport';
import {
  getDesktopBridge,
  type DesktopTeachAnnotateSubmitPayload,
  type DesktopTeachCursorMeta,
  type TeachBarAction,
} from '@/transport/desktop-bridge';
import {
  compositeAnnotatedFrame,
  TeachAnnotationCanvas,
  type TeachAnnotationStroke,
} from './TeachAnnotationCanvas';

type TeachPhase = 'ready' | 'recording' | 'synthesizing' | 'draft';

export interface TeachRecorderPanelProps {
  agent: AgentSummary;
  onClose: () => void;
  onRunSkill?: (title: string, skillId?: string) => void;
  onSendDraftToChat?: (title: string, content: string) => void;
}

function formatTimer(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      const res = typeof reader.result === 'string' ? reader.result : '';
      const comma = res.indexOf(',');
      resolve(comma >= 0 ? res.slice(comma + 1) : res);
    };
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

export const TeachRecorderPanel: React.FC<TeachRecorderPanelProps> = ({
  agent,
  onClose,
  onRunSkill,
  onSendDraftToChat,
}) => {
  const lang = useSessionStore((s) => s.lang);
  const pushToast = useUiStore((s) => s.pushToast);

  const [phase, setPhase] = useState<TeachPhase>('ready');
  const [title, setTitle] = useState('');
  const [micEnabled, setMicEnabled] = useState(true);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [framesCount, setFramesCount] = useState(0);
  const [annotationsCount, setAnnotationsCount] = useState(0);
  const [narrationsCount, setNarrationsCount] = useState(0);
  const [lastCursor, setLastCursor] = useState<DesktopTeachCursorMeta | null>(null);
  const [webAnnotateImage, setWebAnnotateImage] = useState<string | null>(null);

  const [draftTitle, setDraftTitle] = useState('');
  const [draftDescription, setDraftDescription] = useState('');
  const [draftContent, setDraftContent] = useState('');
  const [savingDraft, setSavingDraft] = useState(false);

  const mountedRef = useRef(true);
  const recordingSessionSeqRef = useRef(0);
  const micStartSeqRef = useRef(0);
  const sessionIdRef = useRef<string | null>(null);
  const webStreamRef = useRef<MediaStream | null>(null);
  const webVideoRef = useRef<HTMLVideoElement | null>(null);
  const webLastFpRef = useRef<{ len: number; samples: string } | null>(null);
  const micStreamRef = useRef<MediaStream | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const micChunksRef = useRef<Blob[]>([]);
  const pickActiveRef = useRef(false);
  const micEnabledRef = useRef(true);
  micEnabledRef.current = micEnabled;
  const elapsedRef = useRef(0);
  elapsedRef.current = elapsedSec;
  const countsRef = useRef({ frames: 0, annotations: 0, narrations: 0 });
  countsRef.current = { frames: framesCount, annotations: annotationsCount, narrations: narrationsCount };

  const syncFloatingBar = useCallback(
    (patch?: Partial<{ cursor: DesktopTeachCursorMeta | null; micEnabled: boolean }>) => {
      const bridge = getDesktopBridge()?.teach;
      if (!bridge) return;
      void bridge
        .updateBar({
          agentId: agent.id,
          agentName: agent.name,
          title: title || undefined,
          elapsedSec: elapsedRef.current,
          framesCount: countsRef.current.frames,
          annotationsCount: countsRef.current.annotations,
          narrationsCount: countsRef.current.narrations,
          micEnabled: patch?.micEnabled ?? micEnabledRef.current,
          ...(patch && 'cursor' in patch ? { cursor: patch.cursor } : {}),
        })
        .catch(() => undefined);
    },
    [agent.id, agent.name, title],
  );

  const cleanupWebScreen = useCallback(() => {
    webLastFpRef.current = null;
    if (webStreamRef.current) {
      webStreamRef.current.getTracks().forEach((t) => t.stop());
      webStreamRef.current = null;
    }
    const video = webVideoRef.current;
    if (video) {
      try {
        video.pause();
        video.srcObject = null;
        video.remove();
      } catch {
        // ignore
      }
      webVideoRef.current = null;
    }
  }, []);

  const stopAndFlushMic = useCallback(async (upload: boolean): Promise<void> => {
    micStartSeqRef.current += 1;
    const rec = recorderRef.current;
    recorderRef.current = null;
    if (rec && rec.state !== 'inactive') {
      await new Promise<void>((resolve) => {
        rec.addEventListener('stop', () => resolve(), { once: true });
        try {
          rec.stop();
        } catch {
          resolve();
        }
      });
    }
    const chunks = micChunksRef.current.splice(0, micChunksRef.current.length);
    if (micStreamRef.current) {
      micStreamRef.current.getTracks().forEach((t) => t.stop());
      micStreamRef.current = null;
    }
    if (upload && chunks.length > 0 && typeof Blob !== 'undefined') {
      const mimeType = rec?.mimeType || 'audio/webm';
      const blob = new Blob(chunks, { type: mimeType });
      if (blob.size > 400) {
        try {
          const b64 = await blobToBase64(blob);
          const res = await api.recordTeachNarration(agent.id, {
            audioBase64: b64,
            mimeType,
            language: lang.startsWith('zh') ? 'zh' : undefined,
          });
          if (res.segment) {
            setNarrationsCount((n) => n + 1);
          }
        } catch {
          // ignore STT errors; visual keyframes still synthesize cleanly
        }
      }
    }
  }, [agent.id, lang]);

  const cleanupAllMedia = useCallback(() => {
    cleanupWebScreen();
    pickActiveRef.current = false;
    void getDesktopBridge()?.teach?.hideBar().catch(() => undefined);
    void getDesktopBridge()?.teach?.closeAnnotate().catch(() => undefined);
  }, [cleanupWebScreen]);

  const captureWebFrame = useCallback(async (force = false): Promise<string | null> => {
    const stream = webStreamRef.current;
    const video = webVideoRef.current;
    const track = stream?.getVideoTracks?.()[0];
    if (!stream || !track || track.readyState !== 'live') return null;
    let bitmap: ImageBitmap | null = null;
    try {
      const ImageCaptureCtor = (
        globalThis as unknown as {
          ImageCapture?: new (t: MediaStreamTrack) => { grabFrame: () => Promise<ImageBitmap> };
        }
      ).ImageCapture;
      if (typeof ImageCaptureCtor === 'function') {
        try {
          bitmap = await new ImageCaptureCtor(track).grabFrame();
        } catch {
          bitmap = null;
        }
      }
      const srcW = bitmap ? bitmap.width : (video?.videoWidth ?? 0);
      const srcH = bitmap ? bitmap.height : (video?.videoHeight ?? 0);
      if (srcW <= 0 || srcH <= 0) return null;
      const maxEdge = 1280;
      const scale = Math.min(1, maxEdge / Math.max(srcW, srcH));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(srcW * scale));
      canvas.height = Math.max(1, Math.round(srcH * scale));
      const c2d = canvas.getContext('2d');
      if (!c2d) return null;
      if (bitmap) c2d.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      else if (video) c2d.drawImage(video, 0, 0, canvas.width, canvas.height);
      const dataUrl = canvas.toDataURL('image/jpeg', 0.72);
      if (!dataUrl.startsWith('data:image/jpeg;base64,')) return null;

      const step = Math.max(1, Math.floor(dataUrl.length / 64));
      let samples = '';
      for (let i = 23; i < dataUrl.length && samples.length < 64; i += step) {
        samples += dataUrl[i];
      }
      const prevFp = webLastFpRef.current;
      if (!force && prevFp) {
        const sizeDelta = Math.abs(dataUrl.length - prevFp.len) / Math.max(1, prevFp.len);
        if (sizeDelta <= 0.015 && samples === prevFp.samples) {
          return null;
        }
      }
      webLastFpRef.current = { len: dataUrl.length, samples };
      return dataUrl;
    } catch {
      return null;
    } finally {
      try {
        bitmap?.close();
      } catch {
        // ignore
      }
    }
  }, []);

  const captureAndUploadFrame = useCallback(
    async (trigger: 'start' | 'periodic' | 'manual', force = false) => {
      const desktopTeach = getDesktopBridge()?.teach;
      if (desktopTeach?.captureStepFrame) {
        try {
          const res = await desktopTeach.captureStepFrame({
            sessionId: sessionIdRef.current ?? undefined,
            trigger,
            force,
            inspectCursor: true,
          });
          if (res.cursor) {
            if (mountedRef.current) {
              setLastCursor(res.cursor);
            }
            syncFloatingBar({ cursor: res.cursor });
          }
          if (res.ok && res.imageDataUrl) {
            const uploaded = await api.recordTeachFrame(agent.id, {
              imageBase64: res.imageDataUrl,
              mimeType: res.mimeType ?? 'image/jpeg',
              trigger,
              note: res.note,
              cursor: res.cursor,
              capturedAtMs: res.capturedAtMs,
            });
            if (mountedRef.current) {
              setFramesCount(uploaded.framesCount);
              setAnnotationsCount(uploaded.annotationsCount);
            }
          }
        } catch {
          // ignore transient capture/upload error
        }
        return;
      }
      const dataUrl = await captureWebFrame(force);
      if (!dataUrl || !mountedRef.current) return;
      try {
        const uploaded = await api.recordTeachFrame(agent.id, {
          imageBase64: dataUrl,
          mimeType: 'image/jpeg',
          trigger,
          capturedAtMs: Date.now(),
        });
        if (mountedRef.current) {
          setFramesCount(uploaded.framesCount);
          setAnnotationsCount(uploaded.annotationsCount);
        }
      } catch {
        // ignore transient upload error
      }
    },
    [agent.id, captureWebFrame, syncFloatingBar],
  );

  const handleAnnotatedFrameSubmit = useCallback(
    async (payload: DesktopTeachAnnotateSubmitPayload) => {
      const baseImg = payload.baseImageDataUrl;
      if (!baseImg) return;
      const composited = await compositeAnnotatedFrame(baseImg, payload.strokes, payload.cursor);
      try {
        const uploaded = await api.recordTeachFrame(agent.id, {
          imageBase64: composited,
          mimeType: 'image/jpeg',
          trigger: 'annotation',
          note: payload.note,
          cursor: payload.cursor,
          annotations: payload.strokes as TeachAnnotationStroke[],
          caption: payload.caption,
          capturedAtMs: payload.capturedAtMs ?? Date.now(),
        });
        setFramesCount(uploaded.framesCount);
        setAnnotationsCount(uploaded.annotationsCount);
        if (payload.cursor) setLastCursor(payload.cursor);
        pushToast(bi('已拍下标注步骤', 'Captured annotated step', lang), 'success');
      } catch {
        pushToast(bi('标注上传失败', 'Failed to upload annotation', lang), 'danger');
      }
    },
    [agent.id, lang, pushToast],
  );

  const startMicRecorder = useCallback(async (expectedSessionSeq?: number) => {
    if (typeof navigator === 'undefined' || typeof MediaRecorder === 'undefined') return;
    const micSeq = ++micStartSeqRef.current;
    const sessionSeq = expectedSessionSeq ?? recordingSessionSeqRef.current;
    const isStaleMic = () =>
      !mountedRef.current ||
      micStartSeqRef.current !== micSeq ||
      recordingSessionSeqRef.current !== sessionSeq ||
      !micEnabledRef.current;

    try {
      const stream = await acquireMicStream('dictation');
      if (isStaleMic()) {
        stream.getTracks().forEach((t) => {
          try {
            t.stop();
          } catch {
            // ignore
          }
        });
        return;
      }
      if (micStreamRef.current) {
        micStreamRef.current.getTracks().forEach((t) => {
          try {
            t.stop();
          } catch {
            // ignore
          }
        });
      }
      micStreamRef.current = stream;
      const rec = new MediaRecorder(stream);
      if (isStaleMic()) {
        stream.getTracks().forEach((t) => {
          try {
            t.stop();
          } catch {
            // ignore
          }
        });
        if (micStreamRef.current === stream) {
          micStreamRef.current = null;
        }
        return;
      }
      micChunksRef.current = [];
      rec.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) {
          micChunksRef.current.push(ev.data);
        }
      };
      rec.start(1000);
      recorderRef.current = rec;
    } catch {
      if (
        mountedRef.current &&
        micStartSeqRef.current === micSeq &&
        recordingSessionSeqRef.current === sessionSeq
      ) {
        setMicEnabled(false);
      }
    }
  }, []);

  const handleStart = async () => {
    const cleanTitle = title.trim() || undefined;
    const desktopTeach = getDesktopBridge()?.teach;
    const sessionSeq = ++recordingSessionSeqRef.current;
    const isStaleSession = () => !mountedRef.current || recordingSessionSeqRef.current !== sessionSeq;

    cleanupWebScreen();

    if (!desktopTeach?.captureStepFrame) {
      if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getDisplayMedia) {
        pushToast(bi('当前浏览器不支持屏幕共享录制', 'Screen sharing is not supported here', lang), 'warning');
        return;
      }
      let localStream: MediaStream | null = null;
      let localVideo: HTMLVideoElement | null = null;
      const cleanupLocalCapture = () => {
        if (localStream) {
          localStream.getTracks().forEach((t) => {
            try {
              t.stop();
            } catch {
              // ignore
            }
          });
          localStream = null;
        }
        if (localVideo) {
          try {
            localVideo.pause();
            localVideo.srcObject = null;
            localVideo.remove();
          } catch {
            // ignore
          }
          localVideo = null;
        }
      };
      try {
        localStream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
        if (isStaleSession()) {
          cleanupLocalCapture();
          return;
        }
        const video = document.createElement('video');
        localVideo = video;
        video.srcObject = localStream;
        video.muted = true;
        video.playsInline = true;
        video.autoplay = true;
        video.style.position = 'fixed';
        video.style.width = '1px';
        video.style.height = '1px';
        video.style.opacity = '0.001';
        video.style.pointerEvents = 'none';
        video.style.left = '0';
        video.style.top = '0';
        video.style.zIndex = '-1';
        document.body.appendChild(video);
        await video.play();
        if (isStaleSession()) {
          cleanupLocalCapture();
          return;
        }
        webStreamRef.current = localStream;
        webVideoRef.current = video;
      } catch {
        cleanupLocalCapture();
        if (!isStaleSession()) {
          pushToast(bi('已取消屏幕共享', 'Screen sharing cancelled', lang), 'info');
        }
        return;
      }
    }

    try {
      const started = await api.startTeachRecording(agent.id, cleanTitle);
      if (isStaleSession()) {
        cleanupAllMedia();
        return;
      }
      const sid = typeof started.id === 'string' ? started.id : `teach-${Date.now()}`;
      sessionIdRef.current = sid;

      if (desktopTeach?.resetSession) {
        await desktopTeach.resetSession(sid).catch(() => undefined);
        if (isStaleSession()) {
          cleanupAllMedia();
          return;
        }
      }
      if (desktopTeach?.showBar) {
        await desktopTeach
          .showBar({
            agentId: agent.id,
            agentName: agent.name,
            title: cleanTitle,
            elapsedSec: 0,
            framesCount: 0,
            annotationsCount: 0,
            narrationsCount: 0,
            micEnabled: micEnabledRef.current,
          })
          .catch(() => undefined);
        if (isStaleSession()) {
          cleanupAllMedia();
          return;
        }
      }

      setElapsedSec(0);
      setFramesCount(0);
      setAnnotationsCount(0);
      setNarrationsCount(0);
      setPhase('recording');

      if (micEnabledRef.current) {
        void startMicRecorder(sessionSeq);
      }
      await captureAndUploadFrame('start', true);
    } catch (err) {
      cleanupAllMedia();
      if (!isStaleSession()) {
        pushToast(
          err instanceof Error ? err.message : bi('无法开始录屏教学', 'Failed to start teach recording', lang),
          'danger',
        );
      }
    }
  };

  const handleStopAndSynthesize = useCallback(async () => {
    recordingSessionSeqRef.current += 1;
    micStartSeqRef.current += 1;
    setPhase('synthesizing');
    await stopAndFlushMic(true);
    cleanupAllMedia();
    try {
      const res = await api.stopTeachRecording(agent.id, { saveSkill: false, synthesize: true });
      if (!mountedRef.current) return;
      const d = res.draft;
      setDraftTitle(d?.title || title.trim() || 'Recorded Workflow');
      setDraftDescription(d?.description || '');
      setDraftContent(d?.content || res.generatedSkillContent || '');
      setPhase('draft');
    } catch (err) {
      if (!mountedRef.current) return;
      pushToast(
        err instanceof Error ? err.message : bi('总结技能失败', 'Failed to synthesize skill', lang),
        'danger',
      );
      onClose();
    }
  }, [agent.id, cleanupAllMedia, lang, onClose, pushToast, stopAndFlushMic, title]);

  const handleCancel = useCallback(async () => {
    recordingSessionSeqRef.current += 1;
    micStartSeqRef.current += 1;
    await stopAndFlushMic(false);
    cleanupAllMedia();
    await api.cancelTeachRecording(agent.id).catch(() => undefined);
    if (!mountedRef.current) return;
    onClose();
  }, [agent.id, cleanupAllMedia, onClose, stopAndFlushMic]);

  const handleOpenAnnotate = useCallback(async () => {
    const desktopTeach = getDesktopBridge()?.teach;
    if (desktopTeach?.openAnnotate) {
      await desktopTeach.openAnnotate({
        agentId: agent.id,
        agentName: agent.name,
        title: title || undefined,
      });
      return;
    }
    const frame = await captureWebFrame(true);
    if (frame) {
      setWebAnnotateImage(frame);
    } else {
      pushToast(bi('无法截取当前画面进行标注', 'Could not capture frame for annotation', lang), 'warning');
    }
  }, [agent.id, agent.name, captureWebFrame, lang, pushToast, title]);

  const handlePickElement = useCallback(async () => {
    const sp = getDesktopBridge()?.screenPick;
    if (!sp) return;
    pickActiveRef.current = true;
    await sp.start({
      voiceActive: false,
      bot: {
        agentId: agent.id,
        name: agent.name,
        color: (agent as { avatarColor?: string }).avatarColor,
        avatarUrl: (agent as { avatarUrl?: string }).avatarUrl,
      },
    });
  }, [agent]);

  // Periodic timer + diff-deduped frame capture while recording
  useEffect(() => {
    if (phase !== 'recording') return;
    const tickTimer = setInterval(() => {
      setElapsedSec((prev) => prev + 1);
    }, 1000);
    const frameTimer = setInterval(() => {
      void captureAndUploadFrame('periodic', false);
    }, 2000);
    return () => {
      clearInterval(tickTimer);
      clearInterval(frameTimer);
    };
  }, [phase, captureAndUploadFrame]);

  useEffect(() => {
    if (phase === 'recording') {
      syncFloatingBar();
    }
  }, [phase, elapsedSec, framesCount, annotationsCount, narrationsCount, micEnabled, syncFloatingBar]);

  // Subscribe to Desktop floating bar actions, annotation submissions, and screen picks
  useEffect(() => {
    if (phase !== 'recording') return;
    const desktop = getDesktopBridge();
    const teachBridge = desktop?.teach;
    const unsubs: Array<() => void> = [];

    if (teachBridge?.onBarAction) {
      unsubs.push(
        teachBridge.onBarAction((action: TeachBarAction) => {
          if (action === 'stop') void handleStopAndSynthesize();
          else if (action === 'cancel') void handleCancel();
          else if (action === 'capture-step') void captureAndUploadFrame('manual', true);
          else if (action === 'pick-element') void handlePickElement();
          else if (action === 'toggle-mic') {
            setMicEnabled((prev) => {
              const next = !prev;
              micEnabledRef.current = next;
              if (next) void startMicRecorder();
              else void stopAndFlushMic(true);
              return next;
            });
          }
        }),
      );
    }

    if (teachBridge?.onAnnotationSubmitted) {
      unsubs.push(
        teachBridge.onAnnotationSubmitted((payload) => {
          void handleAnnotatedFrameSubmit(payload);
        }),
      );
    }

    if (desktop?.screenPick?.onPicked) {
      unsubs.push(
        desktop.screenPick.onPicked(({ item }) => {
          if (!pickActiveRef.current || !item?.screenshot?.base64) return;
          pickActiveRef.current = false;
          void (async () => {
            const cursor: DesktopTeachCursorMeta = {
              x: Math.round(item.rect.x + item.rect.width / 2),
              y: Math.round(item.rect.y + item.rect.height / 2),
              nx: 500,
              ny: 500,
              displayWidth: Math.max(1, Math.round(item.target?.windowFrame?.width || 1280)),
              displayHeight: Math.max(1, Math.round(item.target?.windowFrame?.height || 720)),
              appName: item.target?.appName,
              windowTitle: item.target?.windowTitle,
              ...(item.target?.element
                ? {
                    element: {
                      role: item.target.element.role,
                      roleDescription: item.target.element.roleDescription,
                      label: item.target.element.label,
                      value: item.target.element.value,
                      url: item.target.element.url,
                    },
                  }
                : {}),
            };
            const uploaded = await api.recordTeachFrame(agent.id, {
              imageBase64: `data:image/png;base64,${item.screenshot.base64}`,
              mimeType: 'image/png',
              trigger: 'pick',
              cursor,
              caption: item.target?.label ? `Picked element: ${item.target.label}` : undefined,
            });
            setFramesCount(uploaded.framesCount);
            setAnnotationsCount(uploaded.annotationsCount);
            setLastCursor(cursor);
            pushToast(bi('已记录指点控件', 'Picked element recorded', lang), 'success');
          })();
        }),
      );
    }

    return () => {
      for (const u of unsubs) u();
    };
  }, [
    agent.id,
    captureAndUploadFrame,
    handleAnnotatedFrameSubmit,
    handleCancel,
    handlePickElement,
    handleStopAndSynthesize,
    lang,
    phase,
    pushToast,
    startMicRecorder,
    stopAndFlushMic,
  ]);

  // Cleanup media if unmounted mid-recording
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      recordingSessionSeqRef.current += 1;
      micStartSeqRef.current += 1;
      cleanupAllMedia();
      const rec = recorderRef.current;
      recorderRef.current = null;
      if (rec && rec.state !== 'inactive') {
        try {
          rec.stop();
        } catch {
          // ignore
        }
      }
      if (micStreamRef.current) {
        micStreamRef.current.getTracks().forEach((t) => t.stop());
        micStreamRef.current = null;
      }
    };
  }, [cleanupAllMedia]);

  const handleConfirmDraft = async (runAfter: boolean) => {
    if (savingDraft) return;
    setSavingDraft(true);
    try {
      const saved = await api.confirmTeachSkillDraft(agent.id, {
        title: draftTitle.trim() || title.trim() || 'Recorded Workflow',
        description: draftDescription.trim() || undefined,
        content: draftContent.trim(),
      });
      pushToast(bi(`已保存技能：${saved.title}`, `Saved skill: ${saved.title}`, lang), 'success');
      if (runAfter) {
        onRunSkill?.(saved.title, saved.skillId);
      }
      onClose();
    } catch (err) {
      pushToast(
        err instanceof Error ? err.message : bi('保存技能失败', 'Failed to save skill', lang),
        'danger',
      );
    } finally {
      setSavingDraft(false);
    }
  };

  const handleDiscardDraft = async () => {
    await api.discardTeachSkillDraft(agent.id).catch(() => undefined);
    onClose();
  };

  const hasDesktop = Boolean(getDesktopBridge()?.teach);

  return (
    <>
      <div
        data-testid="teach-recorder-panel"
        className="mb-2 rounded-[16px] border border-[var(--rok-border)] bg-[var(--rok-bg-card)]/96 backdrop-blur-md shadow-[var(--rok-shadow-sm)] px-3 py-2.5 text-[12.5px]"
      >
        {phase === 'ready' && (
          <div className="flex flex-wrap items-center gap-2">
            <Disc className="w-4 h-4 text-[#DC2626] shrink-0" />
            <span className="font-semibold text-[var(--rok-text-primary)] shrink-0">
              {bi('教它做一项任务', 'Teach by demonstration', lang)}
            </span>
            <input
              type="text"
              data-testid="teach-title-input"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder={bi('任务名称（留空自动总结）', 'Task name (auto if blank)', lang)}
              className="flex-1 min-w-[140px] h-7 px-2.5 rounded-full bg-[var(--rok-bg-surface-2)] text-[12px] outline-none focus:ring-1 focus:ring-[var(--rok-blue-accent)]"
            />
            <button
              type="button"
              data-testid="teach-mic-toggle-btn"
              aria-pressed={micEnabled}
              onClick={() => setMicEnabled((v) => !v)}
              className={`h-7 px-2.5 rounded-full border text-[11.5px] inline-flex items-center gap-1 cursor-pointer transition ${
                micEnabled
                  ? 'border-emerald-500/40 bg-emerald-500/12 text-emerald-600 dark:text-emerald-400'
                  : 'border-[var(--rok-border)] text-[var(--rok-text-muted)]'
              }`}
            >
              {micEnabled ? <Mic className="w-3 h-3" /> : <MicOff className="w-3 h-3" />}
              <span>{bi('边录边讲', 'Narration', lang)}</span>
            </button>
            <button
              type="button"
              data-testid="teach-start-btn"
              onClick={() => void handleStart()}
              className="h-7 px-3 rounded-full bg-[#DC2626] hover:bg-[#B91C1C] text-white text-[12px] font-semibold inline-flex items-center gap-1 cursor-pointer transition"
            >
              <Disc className="w-3.5 h-3.5" />
              <span>{bi('开始录屏教学', 'Start recording', lang)}</span>
            </button>
            <button
              type="button"
              aria-label={bi('关闭', 'Close', lang)}
              onClick={onClose}
              className="w-7 h-7 rounded-full hover:bg-[var(--rok-bg-surface-2)] flex items-center justify-center text-[var(--rok-text-muted)] cursor-pointer"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        {phase === 'recording' && (
          <div className="space-y-2">
            <div className="flex flex-wrap items-center gap-2">
              <span className="w-2.5 h-2.5 rounded-full bg-[#EF4444] animate-pulse shrink-0" />
              <span className="font-mono tabular-nums font-semibold text-[#DC2626]">
                {formatTimer(elapsedSec)}
              </span>
              <span className="text-[var(--rok-text-secondary)]">
                {bi(
                  `${framesCount} 帧 · ${annotationsCount} 标注${narrationsCount > 0 ? ` · ${narrationsCount} 口述` : ''}`,
                  `${framesCount} frames · ${annotationsCount} annotations${narrationsCount > 0 ? ` · ${narrationsCount} notes` : ''}`,
                  lang,
                )}
              </span>
              {lastCursor && (
                <span
                  data-testid="teach-cursor-readout"
                  className="text-[11px] font-mono text-[var(--rok-text-muted)] truncate max-w-[260px]"
                >
                  {lastCursor.appName ? `${lastCursor.appName} · ` : ''}
                  {bi('光标', 'Cursor', lang)} ({lastCursor.x}, {lastCursor.y})
                  {lastCursor.element?.label ? ` · ${lastCursor.element.label}` : ''}
                </span>
              )}
              <div className="flex-1" />
              <button
                type="button"
                data-testid="teach-annotate-btn"
                onClick={() => void handleOpenAnnotate()}
                className="h-7 px-2.5 rounded-full bg-[var(--rok-bg-surface-2)] hover:bg-[var(--rok-bg-surface-3)] text-[11.5px] font-medium inline-flex items-center gap-1 cursor-pointer"
              >
                <PenTool className="w-3.5 h-3.5 text-[#EF4444]" />
                <span>{bi('画板指点', 'Draw', lang)}</span>
              </button>
              {hasDesktop && (
                <button
                  type="button"
                  data-testid="teach-pick-btn"
                  onClick={() => void handlePickElement()}
                  className="h-7 px-2.5 rounded-full bg-[var(--rok-bg-surface-2)] hover:bg-[var(--rok-bg-surface-3)] text-[11.5px] font-medium inline-flex items-center gap-1 cursor-pointer"
                >
                  <Crosshair className="w-3.5 h-3.5 text-[var(--rok-blue-accent)]" />
                  <span>{bi('指点控件', 'Pick', lang)}</span>
                </button>
              )}
              <button
                type="button"
                data-testid="teach-capture-step-btn"
                onClick={() => void captureAndUploadFrame('manual', true)}
                className="h-7 px-2.5 rounded-full bg-[var(--rok-bg-surface-2)] hover:bg-[var(--rok-bg-surface-3)] text-[11.5px] font-medium inline-flex items-center gap-1 cursor-pointer"
              >
                <Camera className="w-3.5 h-3.5" />
                <span>{bi('拍下此步', 'Snap', lang)}</span>
              </button>
              <button
                type="button"
                data-testid="teach-stop-btn"
                onClick={() => void handleStopAndSynthesize()}
                className="h-7 px-3 rounded-full bg-[#DC2626] hover:bg-[#B91C1C] text-white text-[12px] font-semibold inline-flex items-center gap-1 cursor-pointer"
              >
                <Square className="w-3 h-3 fill-current" />
                <span>{bi('完成并总结', 'Finish', lang)}</span>
              </button>
              <button
                type="button"
                data-testid="teach-cancel-btn"
                onClick={() => void handleCancel()}
                className="h-7 px-2.5 rounded-full hover:bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-muted)] text-[11.5px] cursor-pointer"
              >
                {bi('取消', 'Cancel', lang)}
              </button>
            </div>
          </div>
        )}

        {phase === 'synthesizing' && (
          <div data-testid="teach-synthesizing" className="flex items-center gap-2 py-1 text-[var(--rok-text-secondary)]">
            <Loader2 className="w-4 h-4 animate-spin text-[#DC2626]" />
            <span>
              {bi(
                '正在结合关键画面、光标指点、标注与旁白总结 Skill…（临时截图总结后自动删除）',
                'Synthesizing Skill from frames, cursor pointers, drawings & narration…',
                lang,
              )}
            </span>
          </div>
        )}

        {phase === 'draft' && (
          <div data-testid="teach-draft-card" className="space-y-2.5">
            <div className="flex items-center gap-2">
              <Check className="w-4 h-4 text-emerald-500 shrink-0" />
              <span className="font-semibold text-[var(--rok-text-primary)] shrink-0">
                {bi('技能草稿已生成', 'Skill draft ready', lang)}
              </span>
              <input
                type="text"
                data-testid="teach-draft-title-input"
                value={draftTitle}
                onChange={(e) => setDraftTitle(e.target.value)}
                className="flex-1 h-7 px-2.5 rounded-lg bg-[var(--rok-bg-surface-2)] text-[12px] font-medium outline-none focus:ring-1 focus:ring-[var(--rok-blue-accent)]"
              />
            </div>
            <textarea
              data-testid="teach-draft-content-input"
              value={draftContent}
              onChange={(e) => setDraftContent(e.target.value)}
              rows={6}
              className="w-full rounded-xl bg-[var(--rok-bg-surface-2)] p-2.5 text-[12px] font-mono leading-relaxed outline-none focus:ring-1 focus:ring-[var(--rok-blue-accent)] resize-y"
            />
            <div className="flex flex-wrap items-center justify-end gap-2">
              <button
                type="button"
                data-testid="teach-discard-btn"
                onClick={() => void handleDiscardDraft()}
                className="h-7 px-2.5 rounded-full hover:bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-muted)] text-[12px] inline-flex items-center gap-1 cursor-pointer"
              >
                <Trash2 className="w-3.5 h-3.5" />
                <span>{bi('丢弃', 'Discard', lang)}</span>
              </button>
              <button
                type="button"
                data-testid="teach-send-to-chat-btn"
                onClick={() => {
                  onSendDraftToChat?.(draftTitle, draftContent);
                  onClose();
                }}
                className="h-7 px-2.5 rounded-full bg-[var(--rok-bg-surface-2)] hover:bg-[var(--rok-bg-surface-3)] text-[var(--rok-text-primary)] text-[12px] inline-flex items-center gap-1 cursor-pointer"
              >
                <MessageSquare className="w-3.5 h-3.5" />
                <span>{bi('发到对话微调', 'Edit in chat', lang)}</span>
              </button>
              <button
                type="button"
                data-testid="teach-save-btn"
                disabled={savingDraft || !draftContent.trim()}
                onClick={() => void handleConfirmDraft(false)}
                className="h-7 px-3 rounded-full bg-[var(--rok-bg-surface-2)] hover:bg-[var(--rok-bg-surface-3)] text-[var(--rok-text-primary)] text-[12px] font-semibold inline-flex items-center gap-1 cursor-pointer disabled:opacity-40"
              >
                <Check className="w-3.5 h-3.5" />
                <span>{bi('保存为 Bot 技能', 'Save skill', lang)}</span>
              </button>
              <button
                type="button"
                data-testid="teach-save-and-run-btn"
                disabled={savingDraft || !draftContent.trim()}
                onClick={() => void handleConfirmDraft(true)}
                className="h-7 px-3 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-[12px] font-semibold inline-flex items-center gap-1 cursor-pointer disabled:opacity-40"
              >
                <Play className="w-3 h-3 fill-current" />
                <span>{bi('保存并试跑', 'Save & Run', lang)}</span>
              </button>
            </div>
          </div>
        )}
      </div>

      {webAnnotateImage && (
        <TeachAnnotationCanvas
          mode="modal"
          lang={lang}
          backgroundImageUrl={webAnnotateImage}
          title={title}
          onCancel={() => setWebAnnotateImage(null)}
          onSubmit={({ strokes, caption }) => {
            const img = webAnnotateImage;
            setWebAnnotateImage(null);
            void handleAnnotatedFrameSubmit({
              baseImageDataUrl: img,
              strokes,
              caption,
              capturedAtMs: Date.now(),
            });
          }}
        />
      )}
    </>
  );
};
