import React, { useEffect, useState } from 'react';
import { AlertTriangle, Check, ShieldAlert, X } from 'lucide-react';
import { bi } from '@/lib/i18n';
import { useSessionStore } from '@/stores/session-store';
import { api } from '@/transport';
import type { ApprovalType } from '@rokbot/protocol';
import {
  getDesktopBridge,
  type FloatingApprovalState,
} from '@/transport/desktop-bridge';
import { RokBotLivingAvatar } from '@/components/common/LivingAvatar';

/**
 * Always-on-top floating desktop approval prompt for Local CUA actions
 * (official `chunk-floating-prompt-app` parity).
 * Lets the user Deny, Allow once, or Always allow for this app without switching windows.
 */
export const FloatingApprovalShell: React.FC = () => {
  const lang = useSessionStore((s) => s.lang);
  const [state, setState] = useState<FloatingApprovalState>({ visible: false });
  const [busy, setBusy] = useState<'deny' | 'allow-once' | 'always' | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    if (typeof document !== 'undefined') {
      document.documentElement.classList.add('rok-transparent-shell');
    }
    const bridge = getDesktopBridge();
    if (!bridge?.floatingApproval) return;
    void bridge.floatingApproval
      .getState()
      .then((st) => {
        if (st) setState(st);
      })
      .catch(() => undefined);
    return bridge.floatingApproval.onStateChanged((next) => {
      setState(next);
      setBusy(null);
      setErrorMsg(null);
    });
  }, []);

  if (!state.visible || !state.agentId || !state.entryId) {
    return null;
  }

  const isAlreadyResolvedError = (err: unknown): boolean => {
    const status =
      typeof err === 'object' && err !== null && 'status' in err
        ? Number((err as { status?: unknown }).status)
        : typeof err === 'object' && err !== null && 'statusCode' in err
          ? Number((err as { statusCode?: unknown }).statusCode)
          : NaN;
    if (status === 404) return true;
    const code =
      typeof err === 'object' && err !== null && 'code' in err
        ? String((err as { code?: unknown }).code ?? '')
        : '';
    const msg = err instanceof Error ? err.message : String(err ?? '');
    return /already[-_\s]?resolved|not[-_\s]?found|404/i.test(`${code} ${msg}`);
  };

  const handleDecision = async (decision: 'deny' | 'allow-once' | 'always') => {
    if (!state.agentId || !state.entryId || busy) return;
    setBusy(decision);
    setErrorMsg(null);
    const bridge = getDesktopBridge();
    try {
      let alreadyResolved = false;
      try {
        await api.resolveApproval({
          agentId: state.agentId,
          entryId: state.entryId,
          approvalType: (state.approvalType || 'local-tool-permission') as ApprovalType,
          decision,
          ...(state.requestId ? { requestId: state.requestId } : {}),
        });
      } catch (err) {
        if (isAlreadyResolvedError(err)) {
          alreadyResolved = true;
        } else {
          const detail = err instanceof Error && err.message ? err.message : '';
          setErrorMsg(
            detail
              ? `${bi('审批提交失败，请重试', 'Approval failed, please try again', lang)}: ${detail}`
              : bi('审批提交失败，请重试', 'Approval failed, please try again', lang),
          );
          return;
        }
      }
      if (!alreadyResolved && decision === 'always' && bridge?.exec?.recordLocalToolApproval) {
        await bridge.exec
          .recordLocalToolApproval({
            tool: state.tool || state.approvalType || 'cua',
            ...(state.appName ? { appName: state.appName } : {}),
            standing: true,
          })
          .catch(() => undefined);
      }
      await bridge?.floatingApproval?.resolve({
        agentId: state.agentId,
        entryId: state.entryId,
        approvalType: state.approvalType || 'computer',
        decision,
        ...(state.requestId ? { requestId: state.requestId } : {}),
        ...(state.appName ? { appName: state.appName } : {}),
        ...(state.tool ? { tool: state.tool } : {}),
      });
    } catch (err) {
      const detail = err instanceof Error && err.message ? err.message : '';
      setErrorMsg(
        detail
          ? `${bi('审批提交失败，请重试', 'Approval failed, please try again', lang)}: ${detail}`
          : bi('审批提交失败，请重试', 'Approval failed, please try again', lang),
      );
    } finally {
      setBusy(null);
    }
  };

  return (
    <div
      data-testid="floating-approval-shell"
      className="h-screen w-screen p-2 bg-transparent pointer-events-none select-none flex items-start justify-end overflow-hidden"
    >
      <div
        onMouseEnter={() => void getDesktopBridge()?.floatingApproval?.setIgnoreMouse?.(false)}
        onMouseLeave={() => void getDesktopBridge()?.floatingApproval?.setIgnoreMouse?.(true)}
        className="pointer-events-auto w-full rounded-[20px] bg-[#FFFFFF] dark:bg-[#1E1E22] border border-black/[0.12] dark:border-white/[0.15] shadow-[0_2px_8px_rgba(0,0,0,0.08)] p-4 flex flex-col gap-3 text-[var(--rok-text-primary)]"
      >
        <div className="flex items-start gap-2.5">
          <div className="shrink-0">
            <RokBotLivingAvatar
              id={state.agentId}
              name={state.agentName || 'RokBot'}
              avatarColor={state.avatarColor}
              avatarShape={state.avatarShape}
              avatarStyle={state.avatarStyle}
              avatarUrl={state.avatarUrl}
              size={34}
              livingState="waiting"
              idleAnimated={true}
            />
          </div>
          <div className="flex-1 min-w-0">
            <div className="flex items-center gap-1.5">
              <ShieldAlert className="w-3.5 h-3.5 text-amber-500 shrink-0" />
              <span className="text-[13px] font-semibold leading-snug line-clamp-2">
                {state.title || bi('请求本地电脑操作权限', 'Local computer action requested', lang)}
              </span>
            </div>
            <div className="text-[11.5px] text-[var(--rok-text-muted)] truncate mt-0.5">
              {state.agentName || 'RokBot'}
              {state.appName ? ` · ${state.appName}` : ''}
            </div>
          </div>
          <button
            type="button"
            aria-label={bi('关闭', 'Close', lang)}
            onClick={() => void getDesktopBridge()?.floatingApproval?.hide()}
            className="w-6 h-6 rounded-full hover:bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-muted)] flex items-center justify-center shrink-0 cursor-pointer"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>

        {(state.subtitle || state.detail) && (
          <div className="px-3 py-2 rounded-[12px] bg-[var(--rok-bg-surface-2)] text-[12px] text-[var(--rok-text-secondary)] max-h-[82px] overflow-y-auto break-words font-mono leading-relaxed">
            {state.detail || state.subtitle}
          </div>
        )}

        {state.caution && (
          <div className="px-2.5 py-1.5 rounded-[10px] bg-amber-500/12 border border-amber-500/25 text-amber-600 dark:text-amber-400 text-[11.5px] flex items-center gap-1.5">
            <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
            <span className="truncate">{state.caution}</span>
          </div>
        )}

        {errorMsg && (
          <div
            role="alert"
            data-testid="floating-approval-error"
            className="px-2.5 py-1.5 rounded-[10px] bg-red-500/12 border border-red-500/25 text-red-600 dark:text-red-400 text-[11.5px] flex items-center gap-1.5"
          >
            <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
            <span className="break-words">{errorMsg}</span>
          </div>
        )}

        <div className="flex items-center justify-end gap-2 pt-0.5">
          <button
            type="button"
            data-testid="floating-approval-deny-btn"
            disabled={busy !== null}
            onClick={() => void handleDecision('deny')}
            className="h-8 px-3 rounded-full bg-[var(--rok-bg-surface-2)] hover:bg-[var(--rok-bg-surface-3)] text-[12px] font-medium text-[var(--rok-text-secondary)] cursor-pointer disabled:opacity-40"
          >
            {bi('拒绝', 'Deny', lang)}
          </button>
          <button
            type="button"
            data-testid="floating-approval-allow-once-btn"
            disabled={busy !== null}
            onClick={() => void handleDecision('allow-once')}
            className="h-8 px-3 rounded-full bg-[var(--rok-bg-surface-2)] hover:bg-[var(--rok-bg-surface-3)] text-[12px] font-semibold text-[var(--rok-text-primary)] inline-flex items-center gap-1 cursor-pointer disabled:opacity-40"
          >
            <Check className="w-3.5 h-3.5" />
            <span>{bi('允许一次', 'Allow once', lang)}</span>
          </button>
          <button
            type="button"
            data-testid="floating-approval-always-btn"
            disabled={busy !== null}
            onClick={() => void handleDecision('always')}
            className="h-8 px-3.5 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-[12px] font-semibold cursor-pointer disabled:opacity-40"
          >
            {state.appName
              ? bi('始终允许此应用', 'Always allow app', lang)
              : bi('始终允许', 'Always allow', lang)}
          </button>
        </div>
      </div>
    </div>
  );
};
