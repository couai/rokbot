import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Loader2, Monitor, Play, RefreshCw } from 'lucide-react';
import type { ForeverBoxStatusResponse } from '@rokbot/protocol';
import { bi } from '@/lib/i18n';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import { api } from '@/transport';
import { pickWindowVncUrl, resolveBoxVncBaseUrl, withVncQueryParams } from './vnc-helpers';

export interface BotScreenPreviewCardProps {
  agentId: string;
  agentName: string;
  compact?: boolean;
  onStatusChange?: (box: ForeverBoxStatusResponse | null, resolvedBaseUrl: string) => void;
}

/**
 * Clean 12px-rounded 16:10 live VNC screen preview card matching RokBot's original
 * "{agentName} 的屏幕" right-panel preview, launching the #141414 fullscreen stage on click.
 */
export const BotScreenPreviewCard: React.FC<BotScreenPreviewCardProps> = ({
  agentId,
  agentName,
  compact = false,
  onStatusChange,
}) => {
  const lang = useSessionStore((s) => s.lang);
  const openComputerModal = useUiStore((s) => s.openComputerModal);
  const pushToast = useUiStore((s) => s.pushToast);
  const bumpForeverBoxRevision = useUiStore((s) => s.bumpForeverBoxRevision);
  const boxRevision = useUiStore((s) => s.foreverBoxRevisionByAgent[agentId] ?? 0);
  const vncThumbnail = useUiStore((s) => s.vncThumbnailByAgent[agentId] ?? null);

  const [box, setBox] = useState<ForeverBoxStatusResponse | null>(null);
  const [resolvedBaseUrl, setResolvedBaseUrl] = useState('');
  const [starting, setStarting] = useState(false);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [vncPreviewError, setVncPreviewError] = useState<{
    code?: string;
    messageZh?: string;
    messageEn?: string;
  } | null>(null);
  const previewIframeRef = useRef<HTMLIFrameElement | null>(null);
  const onStatusChangeRef = useRef(onStatusChange);
  onStatusChangeRef.current = onStatusChange;
  const ignoreRevisionCountRef = useRef(0);

  const fetchStatus = useCallback(async () => {
    try {
      const res = await api.getForeverBoxStatus(agentId);
      setBox(res);
    } catch {
      setBox(null);
    }
  }, [agentId]);

  useEffect(() => {
    setBox(null);
    setResolvedBaseUrl('');
    void fetchStatus();
  }, [agentId, fetchStatus]);

  useEffect(() => {
    if (boxRevision === 0) return;
    if (ignoreRevisionCountRef.current > 0) {
      ignoreRevisionCountRef.current -= 1;
      return;
    }
    void fetchStatus();
  }, [boxRevision, fetchStatus]);

  useEffect(() => {
    if (box?.state !== 'starting') return;
    const timer = setInterval(() => {
      void fetchStatus();
    }, 2000);
    return () => clearInterval(timer);
  }, [box?.state, fetchStatus]);

  const rawVncUrl = pickWindowVncUrl(box);

  useEffect(() => {
    let cancelled = false;
    if (!rawVncUrl) {
      setResolvedBaseUrl('');
      onStatusChangeRef.current?.(box, '');
      return () => {
        cancelled = true;
      };
    }

    void resolveBoxVncBaseUrl(rawVncUrl).then((resolved) => {
      if (cancelled) return;
      setResolvedBaseUrl(resolved);
      onStatusChangeRef.current?.(box, resolved);
    });

    return () => {
      cancelled = true;
    };
  }, [rawVncUrl, box]);

  const previewVncSrc = useMemo(() => {
    if (!resolvedBaseUrl) return '';
    let isTls = resolvedBaseUrl.startsWith('https:');
    try {
      const baseHref = typeof window !== 'undefined' ? window.location.href : 'http://127.0.0.1';
      isTls = new URL(resolvedBaseUrl, baseHref).protocol === 'https:';
    } catch {
      // keep startsWith fallback
    }
    return withVncQueryParams(resolvedBaseUrl, {
      resize: 'scale',
      autoconnect: 'true',
      view_only: 'true',
      encrypt: isTls ? '1' : '0',
      ...(reloadNonce > 0 ? { _r: reloadNonce } : {}),
    });
  }, [resolvedBaseUrl, reloadNonce]);

  useEffect(() => {
    setVncPreviewError(null);
  }, [previewVncSrc]);

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const targetWin = previewIframeRef.current?.contentWindow;
      if (!targetWin || event.source !== targetWin) return;
      const data = event.data as Record<string, unknown> | null;
      if (!data || typeof data !== 'object' || data.rokbotVnc !== 1) return;
      if (data.connected === true || data.phase === 'connected' || data.phase === 'reconnected') {
        setVncPreviewError(null);
        return;
      }
      if (data.phase === 'error' || data.event === 'error') {
        setVncPreviewError({
          code: typeof data.errorCode === 'string' ? data.errorCode : undefined,
          messageZh: typeof data.messageZh === 'string' ? data.messageZh : undefined,
          messageEn: typeof data.messageEn === 'string' ? data.messageEn : undefined,
        });
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, []);

  const handleStart = async (e: React.MouseEvent) => {
    e.stopPropagation();
    setStarting(true);
    try {
      const res = await api.ensureForeverBox(agentId);
      setBox(res);
      ignoreRevisionCountRef.current += 1;
      bumpForeverBoxRevision(agentId);
    } catch (err) {
      pushToast(
        err instanceof Error ? err.message : bi('启动云电脑失败', 'Failed to start cloud computer', lang),
        'danger',
      );
    } finally {
      setStarting(false);
    }
  };

  const handleOpenModal = () => {
    openComputerModal(agentId, { initialInteractive: false });
  };

  const isDisabledMode = box?.mode === 'none' || box?.state === 'disabled';
  const isHostHeadless = box?.mode === 'host' && !previewVncSrc;
  const isRunningLive = !isDisabledMode && box?.state === 'running' && Boolean(previewVncSrc);
  const isStarting = !isDisabledMode && (starting || box?.state === 'starting');

  return (
    <div data-testid="bot-screen-preview-card" className={compact ? 'w-full' : 'w-full space-y-1.5'}>
      {isDisabledMode ? (
        <div
          data-testid="computer-preview-disabled"
          className="aspect-[16/10] w-full rounded-[12px] bg-[var(--rok-bg-surface-2)] border border-[var(--rok-border-subtle)] overflow-hidden relative flex flex-col items-center justify-center gap-2 p-4 text-center"
        >
          <Monitor className="w-5 h-5 text-[var(--rok-text-muted)]" />
          <div className="text-[12.5px] font-semibold text-[var(--rok-text-primary)]">
            {bi('无 Box 模式', 'No-Box Mode', lang)}
          </div>
          <div className="text-[11px] text-[var(--rok-text-secondary)] max-w-[240px]">
            {bi('当前 Host 未启用云电脑（mode=none）。如需执行命令或文件操作，可在管理后台切换至宿主模式或远程 Box。', 'Cloud computer is disabled on this Host (mode=none). Switch to host or remote mode in Admin Console.', lang)}
          </div>
        </div>
      ) : isHostHeadless ? (
        <div
          data-testid="computer-preview-host-mode"
          className="aspect-[16/10] w-full rounded-[12px] bg-[#141414] overflow-hidden relative flex flex-col items-center justify-center gap-2 p-4 text-center text-neutral-200"
          style={{ boxShadow: 'inset 0 0 0 0.5px rgba(252, 252, 252, 0.12)' }}
        >
          <div className="flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-emerald-500/20 text-emerald-300 text-[11px] font-medium">
            <span className="w-1.5 h-1.5 rounded-full bg-emerald-400" />
            <span>{bi('宿主模式运行中', 'Host Mode Active', lang)}</span>
          </div>
          <div className="text-[12.5px] font-medium text-white">
            {box?.hostname || bi('部署机即 Box', 'Deployment Machine', lang)}
          </div>
          {box?.workspaceRoot && (
            <div className="text-[11px] text-white/60 font-mono truncate max-w-[90%]" title={box.workspaceRoot}>
              {box.workspaceRoot}
            </div>
          )}
          <div className="text-[10.5px] text-white/45 max-w-[260px]">
            {bi('Shell 与文件工具已直接挂载到部署机；未配置 VNC 桌面流。', 'Shell and file tools run directly on the deployment host; no VNC stream configured.', lang)}
          </div>
        </div>
      ) : isRunningLive ? (
        <div
          role="button"
          tabIndex={0}
          data-testid="computer-preview-frame"
          aria-label={bi(`打开 ${agentName} 的云电脑`, `Open ${agentName}'s cloud computer`, lang)}
          onClick={handleOpenModal}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              handleOpenModal();
            }
          }}
          className="aspect-[16/10] w-full rounded-[12px] bg-[#141414] overflow-hidden relative group cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--rok-blue-accent)]"
          style={{ boxShadow: 'inset 0 0 0 0.5px rgba(0, 0, 0, 0.08)' }}
        >
          {vncThumbnail?.dataUrl && (
            <img
              data-testid="computer-preview-thumbnail"
              src={vncThumbnail.dataUrl}
              alt=""
              aria-hidden="true"
              className="absolute inset-0 w-full h-full object-cover pointer-events-none select-none"
            />
          )}
          <iframe
            ref={previewIframeRef}
            data-testid="computer-preview-iframe"
            title={bi(`${agentName} 的屏幕`, `${agentName}'s Screen`, lang)}
            src={previewVncSrc}
            scrolling="no"
            className="relative w-full h-full border-0 pointer-events-none select-none overflow-hidden"
          />

          {vncPreviewError && (
            <div
              data-testid="computer-preview-error"
              className="absolute inset-0 z-10 bg-[#141414]/92 flex flex-col items-center justify-center gap-2 p-3 text-center text-neutral-200"
            >
              <Monitor className="w-4 h-4 text-white/60" />
              <div className="text-[12px] font-semibold text-white">
                {vncPreviewError.code === 'vnc_not_configured'
                  ? bi('未配置桌面画面', 'Desktop Not Configured', lang)
                  : bi('桌面画面暂时连不上', 'Desktop Unavailable', lang)}
              </div>
              <div className="text-[11px] text-white/60 max-w-[230px] line-clamp-2">
                {bi(
                  vncPreviewError.messageZh || '电脑可能还在启动中，或桌面服务暂未就绪。',
                  vncPreviewError.messageEn || 'Computer may still be starting or noVNC is not ready.',
                  lang,
                )}
              </div>
              <button
                type="button"
                data-testid="computer-preview-retry-btn"
                onClick={(e) => {
                  e.stopPropagation();
                  setVncPreviewError(null);
                  setReloadNonce((n) => n + 1);
                  void fetchStatus();
                }}
                className="h-7 px-3 rounded-full bg-white/14 hover:bg-white/24 border border-white/15 text-white text-[11.5px] font-medium inline-flex items-center gap-1 cursor-pointer transition"
              >
                <RefreshCw className="w-3 h-3" />
                <span>{bi('重试', 'Retry', lang)}</span>
              </button>
            </div>
          )}

          <div className="absolute inset-0 bg-black/25 opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100 transition-opacity pointer-events-none" />
        </div>
      ) : (
        <div
          data-testid="computer-preview-placeholder"
          className="aspect-[16/10] w-full rounded-[12px] bg-[#141414] overflow-hidden relative flex flex-col items-center justify-center gap-2.5 p-3 text-center text-neutral-300"
          style={{ boxShadow: 'inset 0 0 0 0.5px rgba(252, 252, 252, 0.10)' }}
        >
          {vncThumbnail?.dataUrl && (
            <img
              src={vncThumbnail.dataUrl}
              alt=""
              aria-hidden="true"
              className="absolute inset-0 w-full h-full object-cover opacity-25 blur-[1px] pointer-events-none select-none"
            />
          )}
          {isStarting ? (
            <Loader2 className="w-5 h-5 text-white/75 animate-spin" />
          ) : (
            <Monitor className="w-5 h-5 text-white/55" />
          )}
          <button
            type="button"
            data-testid="computer-preview-start-btn"
            disabled={isStarting}
            onClick={(e) => void handleStart(e)}
            className="h-8 px-3.5 rounded-full bg-white/12 hover:bg-white/20 border border-white/15 text-white text-[12px] font-medium inline-flex items-center gap-1.5 cursor-pointer transition disabled:opacity-60"
          >
            {isStarting ? (
              <span>{bi('正在启动桌面…', 'Starting desktop…', lang)}</span>
            ) : (
              <>
                <Play className="w-3 h-3 fill-current" />
                <span>{bi('启动云电脑', 'Start Cloud Computer', lang)}</span>
              </>
            )}
          </button>
        </div>
      )}

      <div
        data-testid="computer-preview-caption"
        className="mt-1.5 text-center text-[12px] text-[var(--rok-text-secondary)] truncate"
      >
        {bi(`${agentName} 的屏幕`, `${agentName}'s Screen`, lang)}
      </div>
    </div>
  );
};
