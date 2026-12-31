import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Clock,
  Copy,
  KeyRound,
  Loader2,
  Monitor,
  RefreshCw,
  ShieldAlert,
} from 'lucide-react';
import type { ApprovalTranscriptEntry } from '@rokbot/protocol';
import { copyTextToClipboard } from '@/lib/clipboard';
import { bi, formatExactClock } from '@/lib/i18n';
import { useChatStore } from '@/stores/chat-store';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import { Modal } from '@/components/common/Modal';

type PendingDecision = 'deny' | 'allow-once' | 'always' | 'submit' | null;

function formatCountdown(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export const ApprovalDetailModal: React.FC<{
  open: boolean;
  onClose: () => void;
  entry: ApprovalTranscriptEntry;
  statusLabel: string;
  lang: import('@/lib/i18n').Lang;
}> = ({ open, onClose, entry, statusLabel, lang }) => {
  const [copied, setCopied] = useState(false);
  const cmd = entry.detail || entry.command;

  const handleCopyCmd = async () => {
    if (!cmd) return;
    try {
      await copyTextToClipboard(cmd);
      setCopied(true);
      setTimeout(() => setCopied(false), 1400);
    } catch {
      useUiStore.getState().pushToast(bi('复制失败', 'Copy failed', lang), 'danger');
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={entry.title || bi('审批详情', 'Approval Details', lang)}
      maxWidthClass="max-w-md"
      testId="approval-detail-modal"
    >
      <div className="p-4 sm:p-5 space-y-3.5 text-[13.5px]">
        <div className="flex items-center justify-between gap-2">
          <span className="text-[12px] font-mono px-2 py-0.5 rounded-full bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-secondary)]">
            {entry.approvalType}
          </span>
          <span
            data-testid="approval-detail-status"
            className="text-[12px] font-semibold px-2.5 py-0.5 rounded-full bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-primary)]"
          >
            {statusLabel}
          </span>
        </div>

        {(entry.subtitle || entry.reason) && (
          <p className="text-[var(--rok-text-secondary)] m-0">{entry.subtitle || entry.reason}</p>
        )}

        {entry.source?.kind === 'worker' && (
          <div
            data-testid={`approval-detail-source-worker-${entry.id}`}
            className="p-2.5 rounded-[10px] bg-[var(--rok-bg-surface-2)] text-[12px] space-y-0.5"
          >
            <div className="font-semibold text-[var(--rok-text-secondary)]">
              {bi('来源 Worker', 'Source Worker', lang)}:{' '}
              <span className="font-mono text-[var(--rok-text-primary)]">
                {entry.source.workerName || entry.source.subagentType || 'worker'}
              </span>
            </div>
            {entry.source.taskSummary && (
              <div className="text-[var(--rok-text-primary)] break-words">{entry.source.taskSummary}</div>
            )}
          </div>
        )}

        {entry.caution && (
          <div
            style={{
              color: '#B77400',
              borderColor: 'rgba(183, 116, 0, 0.35)',
              backgroundColor: 'rgba(183, 116, 0, 0.10)',
            }}
            className="p-2.5 rounded-[12px] border flex items-start gap-2 text-[12.5px]"
          >
            <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
            <span>{entry.caution}</span>
          </div>
        )}

        {cmd && (
          <div>
            <div className="flex items-center justify-between mb-1">
              <span className="text-[11.5px] font-semibold text-[var(--rok-text-muted)] uppercase">
                {bi('命令 / 详情', 'Command / Detail', lang)}
              </span>
              <button
                type="button"
                data-testid={`approval-detail-copy-${entry.id}`}
                onClick={() => void handleCopyCmd()}
                className="h-6 px-2 rounded-full bg-[var(--rok-bg-surface-2)] text-[11px] font-medium inline-flex items-center gap-1 cursor-pointer"
              >
                {copied ? <Check className="w-3 h-3 text-[var(--rok-success)]" /> : <Copy className="w-3 h-3" />}
                <span>{copied ? bi('已复制', 'Copied', lang) : bi('复制', 'Copy', lang)}</span>
              </button>
            </div>
            <pre className="p-2.5 rounded-[12px] bg-[var(--rok-bg-code-block)] border border-[var(--rok-border-subtle)] text-[12.5px] font-mono text-[var(--rok-code-command)] overflow-x-auto whitespace-pre-wrap break-all m-0">
              {cmd}
            </pre>
          </div>
        )}

        {entry.rulePreview && (
          <div className="p-2.5 rounded-[10px] bg-[var(--rok-bg-surface-2)] text-[12px] space-y-0.5">
            <div className="font-semibold text-[var(--rok-text-secondary)]">
              {bi('规则预览', 'Rule preview', lang)}
            </div>
            <div className="font-mono text-[var(--rok-text-primary)] break-all">{entry.rulePreview}</div>
          </div>
        )}

        <div className="grid grid-cols-2 gap-2 pt-1 text-[12px] text-[var(--rok-text-muted)]">
          {entry.surface && (
            <div>
              <span className="block text-[11px]">{bi('来源', 'Surface', lang)}</span>
              <span className="font-mono text-[var(--rok-text-primary)]">{entry.surface}</span>
            </div>
          )}
          {entry.timestampMs && (
            <div>
              <span className="block text-[11px]">{bi('请求时间', 'Requested', lang)}</span>
              <span className="font-mono tabular-nums text-[var(--rok-text-primary)]">
                {formatExactClock(entry.timestampMs)}
              </span>
            </div>
          )}
          {entry.decisionAtMs && (
            <div>
              <span className="block text-[11px]">{bi('决策时间', 'Decided', lang)}</span>
              <span className="font-mono tabular-nums text-[var(--rok-text-primary)]">
                {formatExactClock(entry.decisionAtMs)}
              </span>
            </div>
          )}
        </div>
      </div>
    </Modal>
  );
};

const ExpiryCountdownBadge: React.FC<{
  entryId: string;
  expiresAtMs: number;
  status: string;
  onExpire?: () => void;
}> = ({ entryId, expiresAtMs, status, onExpire }) => {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (status !== 'pending') return;
    const t = setInterval(() => {
      const cur = Date.now();
      setNow(cur);
      if (cur >= expiresAtMs) onExpire?.();
    }, 1000);
    return () => clearInterval(t);
  }, [status, expiresAtMs, onExpire]);

  const remainingSec = Math.max(0, Math.ceil((expiresAtMs - now) / 1000));
  return (
    <span
      data-testid={`approval-countdown-${entryId}`}
      className="text-[12px] font-mono tabular-nums text-[var(--rok-warning)] flex items-center gap-1 shrink-0"
    >
      <Clock className="w-3 h-3" />
      {formatCountdown(remainingSec)}
    </span>
  );
};

const ApprovalCardInner: React.FC<{
  agentId: string;
  entry: ApprovalTranscriptEntry;
  stackPager?: React.ReactNode;
  allowAllOption?: { count: number; busy: boolean; onAllowAll: () => void };
}> = ({ agentId, entry, stackPager, allowAllOption }) => {
  const lang = useSessionStore((s) => s.lang);
  const resolveApproval = useChatStore((s) => s.resolveApproval);
  const submitSecret = useChatStore((s) => s.submitSecret);
  const openComputerModal = useUiStore((s) => s.openComputerModal);
  const pushToast = useUiStore((s) => s.pushToast);

  const [expiredLocally, setExpiredLocally] = useState(() =>
    Boolean(entry.expiresAtMs && entry.status === 'pending' && Date.now() >= entry.expiresAtMs),
  );
  const [pendingDecision, setPendingDecision] = useState<PendingDecision>(null);
  const [secretVal, setSecretVal] = useState('');
  const [splitMenuOpen, setSplitMenuOpen] = useState(false);
  const [detailModalOpen, setDetailModalOpen] = useState(false);
  const [detailsExpanded, setDetailsExpanded] = useState(true);
  const [cmdCopied, setCmdCopied] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const lastDecisionRef = useRef<'deny' | 'allow-once' | 'always' | null>(null);
  const splitWrapRef = useRef<HTMLDivElement>(null);

  const answerLocked = pendingDecision !== null;

  useEffect(() => {
    setExpiredLocally(
      Boolean(entry.expiresAtMs && entry.status === 'pending' && Date.now() >= entry.expiresAtMs),
    );
  }, [entry.expiresAtMs, entry.status]);

  useEffect(() => {
    if (!splitMenuOpen) return;
    const onDown = (e: MouseEvent) => {
      if (splitWrapRef.current && !splitWrapRef.current.contains(e.target as Node)) {
        setSplitMenuOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setSplitMenuOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [splitMenuOpen]);

  const isExpired = entry.status === 'expired' || (entry.status === 'pending' && expiredLocally);
  const handleExpire = useCallback(() => setExpiredLocally(true), []);

  const settledLabel =
    entry.status === 'approved'
      ? bi('已允许', 'Allowed', lang)
      : entry.status === 'always-allowed'
        ? bi('始终允许', 'Always allowed', lang)
        : entry.status === 'denied'
          ? bi('已拒绝', 'Denied', lang)
          : bi('已过期', 'Expired', lang);

  const settledIconColor =
    entry.status === 'denied' || entry.status === 'expired'
      ? 'text-[var(--rok-text-muted)]'
      : 'text-[var(--rok-success)]';
  if (entry.status !== 'pending' || isExpired) {
    return (
      <>
        <button
          type="button"
          data-testid={`approval-card-${entry.id}`}
          data-settled="true"
          onClick={() => setDetailModalOpen(true)}
          className="my-1.5 px-3.5 py-2.5 rounded-[24px] rok-squircle bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)] shadow-[0_4px_22px_rgba(0,0,0,0.035)] dark:shadow-none hover:bg-[var(--rok-bg-surface-2)]/70 inline-flex items-center gap-2 text-[13px] text-[var(--rok-text-secondary)] cursor-pointer transition-all duration-[260ms] ease-[cubic-bezier(0.22,1,0.36,1)] active:opacity-75"
        >
          <span className="w-5 h-5 rounded-[6px] bg-[var(--rok-bg-surface-2)] flex items-center justify-center shrink-0">
            {entry.approvalType === 'credential-request' ? (
              <KeyRound className={`w-3 h-3 ${settledIconColor}`} />
            ) : (
              <Monitor className={`w-3 h-3 ${settledIconColor}`} />
            )}
          </span>
          <span className="font-medium text-[var(--rok-text-primary)] truncate max-w-[260px]">
            {entry.title || entry.approvalType}
          </span>
          <span>·</span>
          <span className="font-medium text-[var(--rok-text-muted)] shrink-0">{settledLabel}</span>
          <ChevronRight className="w-3.5 h-3.5 text-[var(--rok-text-muted)] shrink-0" />
        </button>

        <ApprovalDetailModal
          open={detailModalOpen}
          onClose={() => setDetailModalOpen(false)}
          entry={entry}
          statusLabel={settledLabel}
          lang={lang}
        />
      </>
    );
  }

  const handleDecision = async (decision: 'deny' | 'allow-once' | 'always') => {
    if (answerLocked) return;
    setSplitMenuOpen(false);
    setActionError(null);
    lastDecisionRef.current = decision;
    setPendingDecision(decision);
    try {
      await resolveApproval(agentId, entry.id, entry.approvalType, decision, entry.requestId);
    } catch (err) {
      const msg = err instanceof Error ? err.message : bi('审批请求失败', 'Approval failed', lang);
      setActionError(msg);
      pushToast(msg, 'danger');
    } finally {
      setPendingDecision(null);
    }
  };

  const handleSecret = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!secretVal || answerLocked) return;
    setActionError(null);
    setPendingDecision('submit');
    try {
      await submitSecret(agentId, entry.id, secretVal);
      setSecretVal('');
    } catch (err) {
      const msg = err instanceof Error ? err.message : bi('提交失败', 'Submit failed', lang);
      setActionError(msg);
      pushToast(msg, 'danger');
    } finally {
      setPendingDecision(null);
    }
  };

  const cmdText = entry.detail || entry.command;

  const handleCopyCommand = async () => {
    if (!cmdText) return;
    try {
      await copyTextToClipboard(cmdText);
      setCmdCopied(true);
      setTimeout(() => setCmdCopied(false), 1400);
    } catch {
      pushToast(bi('复制失败', 'Copy failed', lang), 'danger');
    }
  };

  const categoryLabel =
    entry.approvalType === 'local-tool-permission'
      ? bi('本地工具', 'Local Tool', lang)
      : entry.approvalType === 'connector-grant'
        ? bi('连接器授权', 'Connector', lang)
        : entry.approvalType === 'credential-request'
          ? bi('凭据请求', 'Credential', lang)
          : bi('电脑 / 安全审批', 'Computer', lang);

  const isComputerApproval =
    entry.approvalType === 'auto-review-approval' ||
    entry.surface === 'cua' ||
    entry.surface === 'computer' ||
    entry.surface === 'box' ||
    Boolean(entry.toolName && /^cua_|^computer_|^box_/i.test(entry.toolName));
  const hasCaution = Boolean(entry.caution && entry.caution.trim().length > 0);

  const isLongCmd = Boolean(cmdText && (cmdText.split('\n').length > 3 || cmdText.length > 130));

  return (
    <>
    <div
      data-testid={`approval-card-${entry.id}`}
      data-answer-locked={answerLocked ? 'true' : undefined}
      className={`my-2 max-w-md bg-[var(--rok-bg-card)] border rounded-[24px] rok-squircle p-3.5 space-y-2.5 shadow-[0_4px_22px_rgba(0,0,0,0.035)] dark:shadow-none transition-all duration-[260ms] ease-[cubic-bezier(0.22,1,0.36,1)] ${
        hasCaution ? 'border-[#B77400]/45' : 'border-[var(--rok-border-subtle)]'
      }`}
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-[13px] font-medium text-[var(--rok-text-secondary)] min-w-0">
          <span className="w-5 h-5 rounded-[6px] bg-[var(--rok-bg-surface-2)] border border-[var(--rok-border-subtle)] flex items-center justify-center shrink-0">
            {entry.approvalType === 'credential-request' ? (
              <KeyRound className="w-3 h-3 text-[var(--rok-text-primary)]" />
            ) : (
              <Monitor className="w-3 h-3 text-[var(--rok-text-primary)]" />
            )}
          </span>
          <span className="truncate">{categoryLabel}</span>
          {entry.source?.kind === 'worker' && (
            <span
              data-testid={`approval-source-worker-${entry.id}`}
              title={entry.source.taskSummary || entry.source.workerName || entry.source.subagentType}
              className="text-[10.5px] px-1.5 py-0.5 rounded-full bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-secondary)] font-medium truncate max-w-[160px] shrink-0"
            >
              {bi('后台任务', 'Worker', lang)}: {entry.source.workerName || entry.source.subagentType || 'worker'}
            </span>
          )}
          {entry.surface && (
            <span className="text-[10.5px] px-1.5 py-0.5 rounded-full bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-muted)] font-mono shrink-0">
              {entry.surface}
            </span>
          )}
        </div>
        {entry.expiresAtMs && entry.status === 'pending' && (
          <ExpiryCountdownBadge
            entryId={entry.id}
            expiresAtMs={entry.expiresAtMs}
            status={entry.status}
            onExpire={handleExpire}
          />
        )}
      </div>

      <div>
        <div className="text-[15.5px] font-semibold leading-[21px] text-[var(--rok-text-primary)] line-clamp-2">
          {entry.title || bi('需要你的确认', 'Approval required', lang)}
        </div>
        {(entry.subtitle || entry.reason) && (
          <p className="text-[13px] leading-[18px] text-[var(--rok-text-secondary)] mt-0.5 mb-0 line-clamp-2">
            {entry.subtitle || entry.reason}
          </p>
        )}
      </div>

      {hasCaution && (
        <div
          data-testid={`approval-caution-${entry.id}`}
          style={{
            color: '#B77400',
            borderColor: 'rgba(183, 116, 0, 0.35)',
            backgroundColor: 'rgba(183, 116, 0, 0.08)',
          }}
          className="px-2.5 py-1.5 rounded-[12px] border flex items-start gap-2 text-[12px] font-medium"
        >
          <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
          <span className="line-clamp-2">{entry.caution}</span>
        </div>
      )}

      {(cmdText || entry.rulePreview) && (
        <div className="space-y-1">
          {cmdText && (
            <div className="relative group/cmd">
              <button
                type="button"
                data-testid={`approval-copy-cmd-${entry.id}`}
                onClick={(e) => {
                  e.stopPropagation();
                  void handleCopyCommand();
                }}
                aria-label={bi('复制命令', 'Copy command', lang)}
                className="absolute top-1.5 right-1.5 z-10 w-7 h-7 rounded-[7px] bg-[var(--rok-bg-card)]/90 border border-[var(--rok-border-subtle)] text-[var(--rok-text-muted)] hover:text-[var(--rok-text-primary)] flex items-center justify-center cursor-pointer transition"
              >
                {cmdCopied ? <Check className="w-3.5 h-3.5 text-[var(--rok-success)]" /> : <Copy className="w-3.5 h-3.5" />}
              </button>
              <div
                role="button"
                tabIndex={0}
                onClick={() => setDetailModalOpen(true)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    setDetailModalOpen(true);
                  }
                }}
                className="px-3 py-2 pr-9 rounded-[12px] bg-[var(--rok-bg-surface-2)] border border-[var(--rok-border-subtle)] cursor-pointer hover:bg-[var(--rok-bg-surface-2)]/80 transition"
              >
                <pre className="line-clamp-3 font-mono text-[12.5px] leading-[18px] text-[#2E8B57] dark:text-[#4ADE80] whitespace-pre-wrap break-all m-0">
                  {cmdText}
                </pre>
              </div>
            </div>
          )}

          {isLongCmd && (
            <button
              type="button"
              data-testid={`approval-expand-details-${entry.id}`}
              onClick={() => setDetailModalOpen(true)}
              className="text-[12px] font-medium text-[var(--rok-text-muted)] hover:text-[var(--rok-text-primary)] cursor-pointer"
            >
              {bi('查看完整内容 ›', 'Show full details ›', lang)}
            </button>
          )}

          {entry.rulePreview && (
            <div
              data-testid={`approval-rule-preview-${entry.id}`}
              className="px-2.5 py-1 rounded-[10px] bg-[var(--rok-bg-surface-2)]/70 text-[11.5px] text-[var(--rok-text-secondary)] font-mono truncate"
            >
              {entry.rulePreview}
            </div>
          )}
        </div>
      )}

      {isComputerApproval && (
        <button
          type="button"
          data-testid={`approval-open-computer-${entry.id}`}
          onClick={() => openComputerModal(agentId, { initialInteractive: true })}
          className="h-8 px-3 rounded-full bg-[var(--rok-bg-surface-2)] hover:bg-[var(--rok-border)] text-[12px] font-semibold inline-flex items-center gap-1.5 cursor-pointer transition"
        >
          <Monitor className="w-3.5 h-3.5 text-[var(--rok-blue-accent)]" />
          <span>{bi('打开云电脑', 'Open Cloud Computer', lang)}</span>
        </button>
      )}

      {actionError && (
        <div
          data-testid={`approval-error-${entry.id}`}
          className="px-3 py-2 rounded-[12px] bg-[var(--rok-danger)]/10 border border-[var(--rok-danger)]/30 text-[var(--rok-danger)] text-[12.5px] flex items-center justify-between gap-2"
        >
          <span className="truncate">{actionError}</span>
          {lastDecisionRef.current && (
            <button
              type="button"
              data-testid={`approval-retry-${entry.id}`}
              disabled={answerLocked}
              onClick={() => lastDecisionRef.current && void handleDecision(lastDecisionRef.current)}
              className="inline-flex items-center gap-1 font-semibold underline shrink-0 cursor-pointer"
            >
              <RefreshCw className="w-3 h-3" />
              <span>{bi('重试', 'Retry', lang)}</span>
            </button>
          )}
        </div>
      )}

      {entry.approvalType === 'credential-request' ? (
        <form onSubmit={handleSecret} className="flex gap-2">
          <input
            type="password"
            value={secretVal}
            onChange={(e) => setSecretVal(e.target.value)}
            placeholder={bi('输入凭据或密钥…', 'Enter secret…', lang)}
            className="flex-1 h-9 px-3 rounded-[10px] bg-[var(--rok-bg-surface-2)] text-[13.5px] outline-none"
          />
          <button
            type="submit"
            disabled={answerLocked || !secretVal}
            className="h-9 px-4 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-[13px] font-semibold inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
          >
            {pendingDecision === 'submit' && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
            <span>{bi('提交', 'Submit', lang)}</span>
          </button>
        </form>
      ) : (
        <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
          <div className="flex items-center">{stackPager}</div>

          <div className="flex items-center gap-2 ml-auto">
            <button
              type="button"
              data-testid={`approval-deny-${entry.id}`}
              disabled={answerLocked}
              onClick={() => void handleDecision('deny')}
              className="h-9 px-4 rounded-[var(--rok-radius-pill)] bg-[var(--rok-bg-surface-2)] text-[13.5px] font-medium hover:opacity-85 inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-55"
            >
              {pendingDecision === 'deny' && (
                <Loader2 data-testid={`approval-spinner-deny-${entry.id}`} className="w-3.5 h-3.5 animate-spin" />
              )}
              <span>{bi('拒绝', 'Deny', lang)}</span>
            </button>

            {/* Joined CardSplitAction: Allow once + chevron popover (Amber caution primary when caution is set) */}
            <div ref={splitWrapRef} className="relative inline-flex items-stretch">
              <div
                data-testid={`approval-split-${entry.id}`}
                data-caution={hasCaution ? 'true' : undefined}
                className={`inline-flex items-stretch rounded-[var(--rok-radius-pill)] overflow-hidden ${
                  hasCaution
                    ? 'bg-[#D97706] text-white'
                    : 'bg-[var(--rok-accent)] text-[var(--rok-accent-text)]'
                }`}
              >
                <button
                  type="button"
                  data-testid={`approval-allow-${entry.id}`}
                  disabled={answerLocked}
                  onClick={() => void handleDecision('allow-once')}
                  className="h-9 pl-4 pr-3 text-[13.5px] font-semibold hover:opacity-90 inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-60"
                >
                  {(pendingDecision === 'allow-once' || pendingDecision === 'always') && (
                    <Loader2 data-testid={`approval-spinner-allow-${entry.id}`} className="w-3.5 h-3.5 animate-spin" />
                  )}
                  <span>{bi('允许一次', 'Allow once', lang)}</span>
                </button>
                <div className="w-px bg-white/25 my-1.5" />
                <button
                  type="button"
                  data-testid={`approval-split-toggle-${entry.id}`}
                  disabled={answerLocked}
                  aria-expanded={splitMenuOpen}
                  aria-label={bi('更多允许选项', 'More allow options', lang)}
                  onClick={() => setSplitMenuOpen((o) => !o)}
                  className="h-9 px-2.5 flex items-center justify-center hover:opacity-90 cursor-pointer disabled:opacity-60"
                >
                  <ChevronDown className={`w-3.5 h-3.5 transition-transform ${splitMenuOpen ? 'rotate-180' : ''}`} />
                </button>
              </div>

              {splitMenuOpen && (
                <div
                  data-testid={`approval-split-menu-${entry.id}`}
                  className="rok-pop-glass rok-pop-spring absolute right-0 bottom-11 w-64 rounded-[16px] p-1.5 z-40 text-left space-y-0.5"
                >
                  <button
                    type="button"
                    disabled={answerLocked}
                    onClick={() => void handleDecision('allow-once')}
                    className="w-full px-3 py-2 rounded-[10px] hover:bg-[var(--rok-bg-surface-2)] text-left cursor-pointer transition"
                  >
                    <div className="text-[13px] font-semibold text-[var(--rok-text-primary)]">
                      {bi('允许一次', 'Allow once', lang)}
                    </div>
                    <div className="text-[11.5px] text-[var(--rok-text-muted)]">
                      {bi('仅批准本次请求执行', 'Approve this single request only', lang)}
                    </div>
                  </button>
                  <button
                    type="button"
                    data-testid={`approval-always-${entry.id}`}
                    disabled={answerLocked}
                    onClick={() => void handleDecision('always')}
                    className="w-full px-3 py-2 rounded-[10px] hover:bg-[var(--rok-bg-surface-2)] text-left cursor-pointer transition"
                  >
                    <div className="text-[13px] font-semibold text-[var(--rok-text-primary)]">
                      {bi('始终允许', 'Always allow', lang)}
                    </div>
                    <div className="text-[11.5px] text-[var(--rok-text-muted)]">
                      {entry.rulePreview ||
                        bi('记住规则并自动放行同类请求', 'Auto-approve matching requests going forward', lang)}
                    </div>
                  </button>
                  {allowAllOption && (
                    <button
                      type="button"
                      data-testid="approval-allow-all"
                      disabled={answerLocked || allowAllOption.busy}
                      onClick={() => {
                        setSplitMenuOpen(false);
                        allowAllOption.onAllowAll();
                      }}
                      className="w-full px-3 py-2 rounded-[10px] hover:bg-[var(--rok-bg-surface-2)] text-left cursor-pointer transition border-t border-[var(--rok-border-subtle)] mt-1 pt-2"
                    >
                      <div className="text-[13px] font-semibold text-[var(--rok-blue-accent)] flex items-center gap-1.5">
                        {allowAllOption.busy && <Loader2 className="w-3 h-3 animate-spin" />}
                        <span>
                          {bi(`全部允许 (${allowAllOption.count})`, `Allow all ${allowAllOption.count}`, lang)}
                        </span>
                      </div>
                      <div className="text-[11.5px] text-[var(--rok-text-muted)]">
                        {bi('批量批准当前队列中的全部请求', 'Approve all pending requests in this stack', lang)}
                      </div>
                    </button>
                  )}
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
    <ApprovalDetailModal
      open={detailModalOpen}
      onClose={() => setDetailModalOpen(false)}
      entry={entry}
      statusLabel={bi('待处理', 'Pending', lang)}
      lang={lang}
    />
    </>
  );
};

export const ApprovalCard = React.memo(ApprovalCardInner);
ApprovalCard.displayName = 'ApprovalCard';

export const ApprovalStackCard: React.FC<{
  agentId: string;
  approvals: ApprovalTranscriptEntry[];
}> = ({ agentId, approvals }) => {
  const lang = useSessionStore((s) => s.lang);
  const resolveApproval = useChatStore((s) => s.resolveApproval);
  const pushToast = useUiStore((s) => s.pushToast);

  const [index, setIndex] = useState(0);
  const [allowAllBusy, setAllowAllBusy] = useState(false);
  const [batchSettledCount, setBatchSettledCount] = useState<number | null>(null);

  const safeIndex = Math.min(index, Math.max(0, approvals.length - 1));
  const activeEntry = approvals[safeIndex];

  const pendingRemaining = approvals.filter((a) => a.status === 'pending');
  if (batchSettledCount !== null || (approvals.length > 0 && pendingRemaining.length === 0)) {
    const settledNum = batchSettledCount ?? approvals.length;
    return (
      <div
        data-testid="approval-batch-settled-row"
        className="my-1.5 px-3.5 py-2.5 rounded-[24px] rok-squircle bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)] shadow-[0_4px_22px_rgba(0,0,0,0.035)] dark:shadow-none inline-flex items-center gap-2 text-[13px] text-[var(--rok-text-secondary)] transition-all duration-[260ms] ease-[cubic-bezier(0.22,1,0.36,1)]"
      >
        <ShieldAlert className="w-4 h-4 text-[var(--rok-success)]" />
        <span className="font-semibold text-[var(--rok-text-primary)]">
          {bi(`已允许 ${settledNum} 项请求`, `Allowed ${settledNum} requests`, lang)}
        </span>
      </div>
    );
  }

  if (!activeEntry) return null;

  const handleAllowAll = async () => {
    if (allowAllBusy) return;
    setAllowAllBusy(true);
    let count = 0;
    try {
      for (const apr of approvals) {
        if (apr.status === 'pending') {
          await resolveApproval(agentId, apr.id, apr.approvalType, 'allow-once', apr.requestId);
          count += 1;
        }
      }
      setBatchSettledCount(count || approvals.length);
    } catch (err) {
      pushToast(err instanceof Error ? err.message : bi('批量审批失败', 'Allow all failed', lang), 'danger');
    } finally {
      setAllowAllBusy(false);
    }
  };

  const stackPager = (
    <div data-testid="approval-stack-pager" className="flex items-center gap-0.5">
      <button
        type="button"
        data-testid="approval-stack-prev"
        disabled={safeIndex === 0}
        onClick={() => setIndex((i) => Math.max(0, i - 1))}
        aria-label={bi('上一项', 'Previous', lang)}
        className="w-6 h-6 rounded-full hover:bg-[var(--rok-bg-surface-2)] flex items-center justify-center disabled:opacity-35 cursor-pointer"
      >
        <ChevronLeft className="w-3.5 h-3.5" />
      </button>
      <span
        data-testid="approval-stack-counter"
        className="text-[12px] font-mono tabular-nums text-[var(--rok-text-secondary)] px-1"
      >
        {safeIndex + 1} / {approvals.length}
      </span>
      <button
        type="button"
        data-testid="approval-stack-next"
        disabled={safeIndex >= approvals.length - 1}
        onClick={() => setIndex((i) => Math.min(approvals.length - 1, i + 1))}
        aria-label={bi('下一项', 'Next', lang)}
        className="w-6 h-6 rounded-full hover:bg-[var(--rok-bg-surface-2)] flex items-center justify-center disabled:opacity-35 cursor-pointer"
      >
        <ChevronRight className="w-3.5 h-3.5" />
      </button>
    </div>
  );

  return (
    <ApprovalCard
      agentId={agentId}
      entry={activeEntry}
      stackPager={stackPager}
      allowAllOption={{
        count: approvals.length,
        busy: allowAllBusy,
        onAllowAll: () => void handleAllowAll(),
      }}
    />
  );
};
