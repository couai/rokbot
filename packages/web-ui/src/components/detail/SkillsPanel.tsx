import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  GitCompare,
  Loader2,
  RefreshCw,
  Sparkles,
  X,
} from 'lucide-react';
import type { SkillDiffResponse, SkillReviewItem, SkillSummary } from '@rokbot/protocol';
import { bi } from '@/lib/i18n';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import { api, TransportError } from '@/transport';
import { buildLineDiffRows } from '@/components/stage/StageViewers';
import { consumePendingHighlightedSkillId } from '@/components/chat/MarkdownContent';

export const SkillsPanel: React.FC<{ agentId: string }> = ({ agentId }) => {
  const lang = useSessionStore((s) => s.lang);
  const skillsReviewRevision = useUiStore((s) => s.skillsReviewRevision);
  const openStageItem = useUiStore((s) => s.openStageItem);
  const pushToast = useUiStore((s) => s.pushToast);

  const [skills, setSkills] = useState<SkillSummary[]>([]);
  const [reviews, setReviews] = useState<SkillReviewItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [activeDiff, setActiveDiff] = useState<{
    skill: SkillSummary;
    diff: SkillDiffResponse;
  } | null>(null);
  const [conflictBanner, setConflictBanner] = useState<string | null>(null);
  const [busyReviewId, setBusyReviewId] = useState<string | null>(null);
  const [busyDraftId, setBusyDraftId] = useState<string | null>(null);
  const [highlightedSkillId, setHighlightedSkillId] = useState<string | null>(() =>
    consumePendingHighlightedSkillId(),
  );
  const loadSeqRef = useRef(0);
  const diffSeqRef = useRef(0);
  const activeAgentIdRef = useRef(agentId);
  activeAgentIdRef.current = agentId;
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      loadSeqRef.current += 1;
      diffSeqRef.current += 1;
    };
  }, []);

  useEffect(() => {
    const onOpenSkill = (e: Event) => {
      const detail = (e as CustomEvent<{ skillId?: string }>).detail;
      if (detail?.skillId) {
        setHighlightedSkillId(detail.skillId);
      }
    };
    window.addEventListener('rokbot:open-skill', onOpenSkill);
    return () => window.removeEventListener('rokbot:open-skill', onOpenSkill);
  }, []);

  useEffect(() => {
    if (!highlightedSkillId || skills.length === 0) return;
    const match = skills.find(
      (sk) => sk.id === highlightedSkillId || sk.name.toLowerCase() === highlightedSkillId.toLowerCase(),
    );
    if (match) {
      const el = document.querySelector(`[data-testid="skill-item-${match.id}"]`);
      el?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
  }, [highlightedSkillId, skills]);

  const loadAll = useCallback(async (): Promise<boolean> => {
    const seq = ++loadSeqRef.current;
    const targetAgentId = agentId;
    setLoading(true);
    try {
      const [sRes, rRes] = await Promise.all([
        api.listAgentSkills(targetAgentId).catch(() => ({ ok: true, skills: [] })),
        api.listSkillReviews({ agentId: targetAgentId }).catch(() => ({ ok: true, reviews: [] })),
      ]);
      if (!mountedRef.current || seq !== loadSeqRef.current || activeAgentIdRef.current !== targetAgentId) {
        return false;
      }
      setSkills(Array.isArray(sRes?.skills) ? sRes.skills : []);
      setReviews(Array.isArray(rRes?.reviews) ? rRes.reviews : []);
      return true;
    } finally {
      if (mountedRef.current && seq === loadSeqRef.current) {
        setLoading(false);
      }
    }
  }, [agentId]);

  useEffect(() => {
    diffSeqRef.current += 1;
    setActiveDiff(null);
    setConflictBanner(null);
    setBusyReviewId(null);
    setBusyDraftId(null);
    void loadAll();
  }, [loadAll, skillsReviewRevision]);

  const handleViewDiff = async (skill: SkillSummary) => {
    const seq = ++diffSeqRef.current;
    const targetAgentId = agentId;
    try {
      const diff = await api.getSkillDiff(skill.id);
      if (!mountedRef.current || seq !== diffSeqRef.current || activeAgentIdRef.current !== targetAgentId) return;
      setActiveDiff({ skill, diff });
    } catch (err) {
      if (!mountedRef.current || seq !== diffSeqRef.current || activeAgentIdRef.current !== targetAgentId) return;
      pushToast(err instanceof Error ? err.message : 'Diff load failed', 'danger');
    }
  };

  const runSkillMutation = async (opts: {
    setBusy: React.Dispatch<React.SetStateAction<string | null>>;
    itemId: string;
    clearConflict?: boolean;
    action: () => Promise<unknown>;
    successToast: string;
    successType: 'success' | 'info';
    errorFallback: string;
    onError?: (err: unknown) => boolean;
  }) => {
    const seq = loadSeqRef.current;
    const targetAgentId = agentId;
    opts.setBusy(opts.itemId);
    if (opts.clearConflict) setConflictBanner(null);
    try {
      await opts.action();
      if (!mountedRef.current || seq !== loadSeqRef.current || activeAgentIdRef.current !== targetAgentId) {
        return;
      }
      const loaded = await loadAll();
      if (!loaded || !mountedRef.current || activeAgentIdRef.current !== targetAgentId) {
        return;
      }
      pushToast(opts.successToast, opts.successType);
    } catch (err) {
      if (!mountedRef.current || seq !== loadSeqRef.current || activeAgentIdRef.current !== targetAgentId) {
        return;
      }
      if (!opts.onError?.(err)) {
        pushToast(err instanceof Error ? err.message : opts.errorFallback, 'danger');
      }
    } finally {
      if (mountedRef.current && activeAgentIdRef.current === targetAgentId) {
        opts.setBusy((prev) => (prev === opts.itemId ? null : prev));
      }
    }
  };

  const handleApproveReview = (review: SkillReviewItem) =>
    runSkillMutation({
      setBusy: setBusyReviewId,
      itemId: review.id,
      clearConflict: true,
      action: () => api.approveSkillReview(review.id),
      successToast: bi(`已批准技能变更: ${review.skillName}`, `Approved ${review.skillName}`, lang),
      successType: 'success',
      errorFallback: 'Approve failed',
      onError: (err) => {
        const status = err instanceof TransportError ? err.status : (err as { status?: number })?.status;
        if (status === 409) {
          setConflictBanner(
            bi(
              `审核冲突 (409)：技能 ${review.skillName} 已被修改，请刷新后对比 Diff。`,
              `Conflict (409): ${review.skillName} was modified concurrently. Refresh and inspect diff.`,
              lang,
            ),
          );
          return true;
        }
        return false;
      },
    });

  const handleRejectReview = (review: SkillReviewItem) =>
    runSkillMutation({
      setBusy: setBusyReviewId,
      itemId: review.id,
      clearConflict: true,
      action: () => api.rejectSkillReview(review.id),
      successToast: bi(`已拒绝变更: ${review.skillName}`, `Rejected ${review.skillName}`, lang),
      successType: 'info',
      errorFallback: 'Reject failed',
    });

  const handlePublishDraft = (skill: SkillSummary) =>
    runSkillMutation({
      setBusy: setBusyDraftId,
      itemId: skill.id,
      action: () => api.publishSkill(skill.id),
      successToast: bi(`已发布技能: ${skill.name}`, `Published ${skill.name}`, lang),
      successType: 'success',
      errorFallback: 'Publish failed',
    });

  const handleRerunEval = (skill: SkillSummary) =>
    runSkillMutation({
      setBusy: setBusyDraftId,
      itemId: skill.id,
      action: () => api.runSkillEval(skill.id),
      successToast: bi(`已完成评估: ${skill.name}`, `Evaluated ${skill.name}`, lang),
      successType: 'info',
      errorFallback: 'Eval failed',
    });

  const handleDiscardDraft = (skill: SkillSummary) =>
    runSkillMutation({
      setBusy: setBusyDraftId,
      itemId: skill.id,
      action: () => api.deleteSkill(skill.id),
      successToast: bi(`已丢弃草稿: ${skill.name}`, `Discarded ${skill.name}`, lang),
      successType: 'info',
      errorFallback: 'Discard failed',
    });

  const pendingReviews = reviews.filter((r) => r.status === 'pending');
  const draftSkills = skills.filter((s) => s.status === 'draft');
  const activeSkills = skills.filter((s) => s.status !== 'draft');

  return (
    <div data-testid="skills-panel" className="space-y-4">
      <div className="flex items-center justify-between gap-2">
        <div className="text-[13px] font-semibold flex items-center gap-1.5">
          <Sparkles className="w-4 h-4 text-[var(--rok-blue-accent)]" />
          <span>{bi('技能版本与审核队列', 'Skills Diff & Review Queue', lang)}</span>
        </div>
        <button
          type="button"
          data-testid="skills-refresh-btn"
          onClick={() => void loadAll()}
          className="h-7 px-2.5 rounded-full bg-[var(--rok-bg-surface-2)] text-[11.5px] flex items-center gap-1 cursor-pointer"
        >
          <RefreshCw className={`w-3 h-3 ${loading ? 'animate-spin' : ''}`} />
          <span>{bi('刷新', 'Refresh', lang)}</span>
        </button>
      </div>

      {conflictBanner && (
        <div
          data-testid="skills-conflict-banner"
          className="p-3 rounded-[12px] bg-[var(--rok-warning)]/14 border border-[var(--rok-warning)]/35 text-[12px] text-[var(--rok-text-primary)] flex items-start gap-2"
        >
          <AlertTriangle className="w-4 h-4 text-[var(--rok-warning)] shrink-0 mt-0.5" />
          <span className="flex-1">{conflictBanner}</span>
        </div>
      )}

      {/* Pending Review Queue */}
      {pendingReviews.length > 0 && (
        <div data-testid="skills-review-queue" className="space-y-2">
          <div className="text-[11.5px] font-semibold uppercase tracking-wide text-[var(--rok-text-muted)]">
            {bi(`待审核变更 (${pendingReviews.length})`, `Pending Reviews (${pendingReviews.length})`, lang)}
          </div>
          {pendingReviews.map((rev) => (
            <div
              key={rev.id}
              data-testid={`skill-review-item-${rev.id}`}
              className="p-3 rounded-[14px] border border-[var(--rok-border)] bg-[var(--rok-bg-card)] space-y-2"
            >
              <div className="flex items-center justify-between gap-2">
                <div className="min-w-0">
                  <div className="text-[13px] font-semibold truncate">{rev.skillName}</div>
                  {rev.reason && (
                    <div className="text-[11.5px] text-[var(--rok-text-muted)] truncate">{rev.reason}</div>
                  )}
                </div>
                <div className="flex items-center gap-1 shrink-0">
                  <button
                    type="button"
                    data-testid={`skill-review-stage-${rev.id}`}
                    onClick={() =>
                      openStageItem({
                        id: `skill-rev-${rev.id}`,
                        kind: 'diff',
                        title: `Skill Review: ${rev.skillName}`,
                        subtitle: rev.reason || undefined,
                        diffOld: rev.previousContent,
                        diffNew: rev.proposedContent,
                        agentId,
                      })
                    }
                    className="h-7 px-2 rounded-full bg-[var(--rok-bg-surface-2)] text-[11px] font-medium cursor-pointer"
                  >
                    {bi('对比', 'Diff', lang)}
                  </button>
                  <button
                    type="button"
                    data-testid={`skill-review-approve-${rev.id}`}
                    disabled={busyReviewId === rev.id}
                    onClick={() => void handleApproveReview(rev)}
                    className="h-7 px-2.5 rounded-full bg-emerald-600 text-white text-[11px] font-semibold flex items-center gap-1 cursor-pointer disabled:opacity-40"
                  >
                    <Check className="w-3 h-3" />
                    <span>{bi('批准', 'Approve', lang)}</span>
                  </button>
                  <button
                    type="button"
                    data-testid={`skill-review-reject-${rev.id}`}
                    disabled={busyReviewId === rev.id}
                    onClick={() => void handleRejectReview(rev)}
                    className="h-7 px-2.5 rounded-full bg-[var(--rok-danger)]/15 text-[var(--rok-danger)] text-[11px] font-semibold flex items-center gap-1 cursor-pointer disabled:opacity-40"
                  >
                    <X className="w-3 h-3" />
                    <span>{bi('拒绝', 'Reject', lang)}</span>
                  </button>
                </div>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Pending Eval Draft Skills */}
      {draftSkills.length > 0 && (
        <div data-testid="pending-eval-skills-section" className="space-y-2">
          <div className="text-[11.5px] font-semibold uppercase tracking-wide text-[var(--rok-text-muted)]">
            {bi(`待评估技能 (${draftSkills.length})`, `Pending Eval Skills (${draftSkills.length})`, lang)}
          </div>
          {draftSkills.map((sk) => {
            const ev = sk.eval;
            const delta = ev?.toolCallsDelta ?? 0;
            const deltaLabel = delta > 0 ? `+${delta}` : String(delta);
            const hasFlagged = Boolean(ev?.flagged && ev.flagged.length > 0);
            return (
              <div
                key={sk.id}
                data-testid={`draft-skill-card-${sk.id}`}
                className={`p-3 rounded-[14px] border bg-[var(--rok-bg-card)] space-y-2 ${
                  hasFlagged ? 'border-[var(--rok-danger)]/60' : 'border-amber-500/40'
                }`}
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <span className="text-[13px] font-semibold truncate">{sk.name}</span>
                      <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-amber-500/15 text-amber-700 font-semibold">
                        {ev?.status ?? 'pending'}
                      </span>
                      {ev?.status === 'completed' && (
                        <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-secondary)]">
                          ran:{ev.ran} · Δ{deltaLabel}
                        </span>
                      )}
                    </div>
                    {sk.description && (
                      <div className="text-[11.5px] text-[var(--rok-text-muted)] truncate mt-0.5">{sk.description}</div>
                    )}
                  </div>
                  <div className="flex items-center gap-1 shrink-0">
                    <button
                      type="button"
                      data-testid={`draft-skill-eval-${sk.id}`}
                      disabled={busyDraftId === sk.id}
                      onClick={() => void handleRerunEval(sk)}
                      className="h-7 px-2 rounded-full bg-[var(--rok-bg-surface-2)] text-[11px] font-medium cursor-pointer disabled:opacity-40"
                    >
                      {bi('评估', 'Eval', lang)}
                    </button>
                    <button
                      type="button"
                      data-testid={`draft-skill-publish-${sk.id}`}
                      disabled={busyDraftId === sk.id}
                      onClick={() => void handlePublishDraft(sk)}
                      className="h-7 px-2.5 rounded-full bg-emerald-600 text-white text-[11px] font-semibold flex items-center gap-1 cursor-pointer disabled:opacity-40"
                    >
                      <Check className="w-3 h-3" />
                      <span>{bi('发布', 'Publish', lang)}</span>
                    </button>
                    <button
                      type="button"
                      data-testid={`draft-skill-discard-${sk.id}`}
                      disabled={busyDraftId === sk.id}
                      onClick={() => void handleDiscardDraft(sk)}
                      className="h-7 px-2.5 rounded-full bg-[var(--rok-danger)]/15 text-[var(--rok-danger)] text-[11px] font-semibold flex items-center gap-1 cursor-pointer disabled:opacity-40"
                    >
                      <X className="w-3 h-3" />
                      <span>{bi('丢弃', 'Discard', lang)}</span>
                    </button>
                  </div>
                </div>
                {ev?.newTools && ev.newTools.length > 0 && (
                  <div className="flex items-center gap-1 flex-wrap text-[11px]">
                    <span className="text-[var(--rok-text-muted)]">{bi('新增工具:', 'New tools:', lang)}</span>
                    {ev.newTools.map((tl) => (
                      <span key={tl} className="font-mono px-1.5 py-0.5 rounded bg-[var(--rok-bg-surface-2)]">
                        {tl}
                      </span>
                    ))}
                  </div>
                )}
                {hasFlagged && (
                  <div className="flex items-center gap-1 flex-wrap text-[11px] text-[var(--rok-danger)] font-medium">
                    <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                    <span>{bi('命中禁用工具:', 'Flagged denied tools:', lang)}</span>
                    {ev!.flagged.map((tl) => (
                      <span key={tl} className="font-mono px-1.5 py-0.5 rounded bg-[var(--rok-danger)]/15">
                        {tl}
                      </span>
                    ))}
                  </div>
                )}
                {ev?.error && (
                  <div className="text-[11px] text-[var(--rok-danger)]">{ev.error}</div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* Skills list */}
      {loading && activeSkills.length === 0 && draftSkills.length === 0 ? (
        <div className="py-8 flex justify-center text-[var(--rok-text-muted)]">
          <Loader2 className="w-5 h-5 animate-spin" />
        </div>
      ) : activeSkills.length === 0 ? (
        <div className="py-6 text-center text-[12.5px] text-[var(--rok-text-muted)]">
          {bi('暂无已安装或自定义技能', 'No skills registered for this Bot', lang)}
        </div>
      ) : (
        <div className="space-y-2">
          {activeSkills.map((sk) => {
            const isHighlighted =
              Boolean(highlightedSkillId) &&
              (sk.id === highlightedSkillId || sk.name.toLowerCase() === highlightedSkillId!.toLowerCase());
            return (
            <div
              key={sk.id}
              data-testid={`skill-item-${sk.id}`}
              className={`p-3 rounded-[14px] border bg-[var(--rok-bg-card)] flex items-center justify-between gap-2 transition-shadow ${
                isHighlighted
                  ? 'border-[var(--rok-blue-accent)] ring-2 ring-[var(--rok-blue-accent)]/25'
                  : 'border-[var(--rok-border-subtle)]'
              }`}
            >
              <div className="min-w-0">
                <div className="flex items-center gap-1.5">
                  <span className="text-[13px] font-semibold truncate">{sk.name}</span>
                  <span className="text-[10.5px] font-mono px-1.5 py-0.5 rounded bg-[var(--rok-bg-surface-2)]">
                    v{sk.version}
                  </span>
                </div>
                {sk.description && (
                  <div className="text-[11.5px] text-[var(--rok-text-muted)] truncate mt-0.5">
                    {sk.description}
                  </div>
                )}
              </div>
              <button
                type="button"
                data-testid={`skill-diff-btn-${sk.id}`}
                onClick={() => void handleViewDiff(sk)}
                className="h-7 px-2.5 rounded-full bg-[var(--rok-bg-surface-2)] text-[11.5px] font-medium flex items-center gap-1 cursor-pointer shrink-0"
              >
                <GitCompare className="w-3 h-3" />
                <span>{bi('版本对比', 'Diff', lang)}</span>
              </button>
            </div>
            );
          })}
        </div>
      )}

      {/* Inline Skill Diff preview */}
      {activeDiff && (
        <div
          data-testid="skill-diff-preview"
          className="p-3 rounded-[14px] border border-[var(--rok-border)] bg-[var(--rok-bg-surface-2)]/50 space-y-2"
        >
          <div className="flex items-center justify-between gap-2 text-[12px]">
            <span className="font-semibold">
              {activeDiff.skill.name} (v{activeDiff.diff.fromVersion} → v{activeDiff.diff.toVersion})
            </span>
            <div className="flex items-center gap-1">
              <button
                type="button"
                data-testid="skill-diff-open-stage-btn"
                onClick={() =>
                  openStageItem({
                    id: `skill-diff-${activeDiff.skill.id}`,
                    kind: 'diff',
                    title: `${activeDiff.skill.name} v${activeDiff.diff.fromVersion} → v${activeDiff.diff.toVersion}`,
                    diffOld: activeDiff.diff.fromContent,
                    diffNew: activeDiff.diff.toContent,
                    content: activeDiff.diff.diffUnified,
                    agentId,
                  })
                }
                className="h-6 px-2 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-[11px] font-medium cursor-pointer"
              >
                {bi('在舞台打开', 'Open in Stage', lang)}
              </button>
              <button
                type="button"
                onClick={() => setActiveDiff(null)}
                className="w-6 h-6 rounded-full hover:bg-[var(--rok-bg-card)] flex items-center justify-center cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>
          <div className="rounded-[10px] border border-[var(--rok-border-subtle)] bg-[var(--rok-bg-card)] font-mono text-[11.5px] max-h-48 overflow-y-auto">
            {buildLineDiffRows(
              activeDiff.diff.fromContent,
              activeDiff.diff.toContent,
              activeDiff.diff.diffUnified,
            ).map((row, idx) => (
              <div
                key={idx}
                className={`px-2.5 py-0.5 flex gap-2 ${
                  row.type === 'add'
                    ? 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                    : row.type === 'del'
                      ? 'bg-rose-500/12 text-rose-700 dark:text-rose-300'
                      : ''
                }`}
              >
                <span className="w-4 shrink-0 select-none">
                  {row.type === 'add' ? '+' : row.type === 'del' ? '-' : ' '}
                </span>
                <span className="whitespace-pre-wrap break-all">{row.text}</span>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
};
