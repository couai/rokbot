import React, { useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, Check, ChevronDown, Clock, Cpu, ExternalLink, Loader2, RefreshCw, Settings2, X } from 'lucide-react';
import type { AgentSummary, EffortLevel, ModelSummaryProfile } from '@rokbot/protocol';
import { bi } from '@/lib/i18n';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import { api } from '@/transport';
import { HostModelPickerPanel, useIsNarrowViewport } from '@/components/common/HostModelPicker';
import { ModelBrandIcon, resolveProfileBrandKey } from '@/components/common/model-brand-icons';

interface QuickModelSwitcherProps {
  agent: AgentSummary;
  className?: string;
  popoverDirection?: 'up' | 'down';
  compact?: boolean;
}

const EFFORT_LABELS: Record<string, { zh: string; en: string }> = {
  default: { zh: '默认', en: 'Default' },
  auto: { zh: '自动', en: 'Auto' },
  none: { zh: '关闭', en: 'Off' },
  minimal: { zh: '极低', en: 'Min' },
  low: { zh: '低', en: 'Low' },
  medium: { zh: '中', en: 'Med' },
  high: { zh: '高', en: 'High' },
  xhigh: { zh: '极高', en: 'XHigh' },
  max: { zh: '最大', en: 'Max' },
  ultra: { zh: '超高', en: 'Ultra' },
  persistent: { zh: '持久', en: 'Persistent' },
};

function formatEffortLabel(effort: string, lang: import('@/lib/i18n').Lang): string {
  const entry = EFFORT_LABELS[effort];
  if (entry) return bi(entry.zh, entry.en, lang);
  return effort;
}

function formatContextBadge(tokens?: number): string | null {
  if (!tokens || tokens <= 0) return null;
  const k = Math.round(tokens / 1000);
  if (k >= 1000) return `${(k / 1000).toFixed(k % 1000 === 0 ? 0 : 1)}M`;
  return `${k}K`;
}

export const QuickModelSwitcher: React.FC<QuickModelSwitcherProps> = ({
  agent,
  className = '',
  popoverDirection = 'up',
  compact = false,
}) => {
  const lang = useSessionStore((s) => s.lang);
  const authenticated = useSessionStore((s) => s.authenticated);
  const activeAccount = useSessionStore((s) => s.activeAccount);
  const modelSummary = useSessionStore((s) => s.modelSummary);
  const loadModelSummary = useSessionStore((s) => s.loadModelSummary);
  const switchBotModelRoute = useSessionStore((s) => s.switchBotModelRoute);
  const openSettings = useUiStore((s) => s.openSettings);
  const pushToast = useUiStore((s) => s.pushToast);

  const [open, setOpen] = useState(false);
  const [switching, setSwitching] = useState(false);
  const [refreshingOAuth, setRefreshingOAuth] = useState(false);
  const [applyNotice, setApplyNotice] = useState<{
    applied: 'immediate' | 'next_turn';
    label: string;
  } | null>(null);

  const containerRef = useRef<HTMLDivElement>(null);
  const noticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isMobile = useIsNarrowViewport(600);

  useEffect(() => {
    if (!modelSummary && authenticated) {
      void loadModelSummary();
    }
  }, [modelSummary, authenticated, loadModelSummary]);

  useEffect(() => {
    setOpen(false);
    setApplyNotice(null);
  }, [agent.id]);

  useEffect(() => {
    return () => {
      if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  const profiles = modelSummary?.profiles ?? [];
  const defaultRoute = modelSummary?.defaultRoute ?? null;
  const botRoute = modelSummary?.botRoutes?.[agent.id] ?? null;
  const effectiveRoute = botRoute ?? defaultRoute;
  const isCustomRoute = Boolean(botRoute?.profileId);

  const defaultProfile = useMemo(
    () =>
      defaultRoute?.profileId
        ? profiles.find((p) => p.id === defaultRoute.profileId) ?? null
        : null,
    [profiles, defaultRoute?.profileId],
  );

  const effectiveProfile = useMemo(
    () =>
      effectiveRoute?.profileId
        ? profiles.find((p) => p.id === effectiveRoute.profileId) ?? null
        : null,
    [profiles, effectiveRoute?.profileId],
  );

  const effectiveEffort: EffortLevel = (effectiveRoute?.effort ?? 'default') as EffortLevel;
  const supportedEfforts = useMemo<EffortLevel[]>(() => {
    if (effectiveProfile?.efforts && effectiveProfile.efforts.length > 0) {
      return effectiveProfile.efforts.includes('default')
        ? effectiveProfile.efforts
        : (['default', ...effectiveProfile.efforts] as EffortLevel[]);
    }
    return ['default', 'low', 'medium', 'high'];
  }, [effectiveProfile]);

  const showApplyNotice = (applied: 'immediate' | 'next_turn', label: string) => {
    if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current);
    setApplyNotice({ applied, label });
    noticeTimerRef.current = setTimeout(
      () => setApplyNotice(null),
      applied === 'next_turn' ? 5000 : 3500,
    );
  };

  const handleSelectProfile = async (profile: ModelSummaryProfile | null) => {
    if (switching || agent.isGroup) return;
    setSwitching(true);
    try {
      let targetEffort: EffortLevel | undefined;
      let label: string;
      if (profile === null) {
        label = defaultProfile?.model || defaultProfile?.name || bi('Host 默认', 'Host Default', lang);
      } else {
        const nextSupported = profile.efforts;
        targetEffort =
          nextSupported && nextSupported.length > 0 && !nextSupported.includes(effectiveEffort)
            ? 'default'
            : effectiveEffort;
        label = profile.model || profile.name;
      }

      const res = await switchBotModelRoute(agent.id, {
        profileId: profile ? profile.id : null,
        ...(targetEffort ? { effort: targetEffort } : {}),
      });
      setOpen(false);
      showApplyNotice(res.applied, label);
    } catch (err) {
      pushToast(
        err instanceof Error ? err.message : bi('模型切换失败', 'Failed to switch model', lang),
        'danger',
      );
    } finally {
      setSwitching(false);
    }
  };

  const handleSelectEffort = async (effort: EffortLevel) => {
    if (switching || agent.isGroup) return;
    const targetProfileId = botRoute?.profileId ?? defaultRoute?.profileId ?? null;
    if (!targetProfileId) return;
    setSwitching(true);
    try {
      const res = await switchBotModelRoute(agent.id, {
        profileId: targetProfileId,
        effort,
      });
      const label = `${effectiveProfile?.model || effectiveProfile?.name || targetProfileId} (${formatEffortLabel(effort, lang)})`;
      showApplyNotice(res.applied, label);
    } catch (err) {
      pushToast(
        err instanceof Error ? err.message : bi('推理强度更新失败', 'Failed to update effort', lang),
        'danger',
      );
    } finally {
      setSwitching(false);
    }
  };

  if (agent.isGroup) {
    return (
      <div className={`inline-flex items-center gap-1.5 ${className}`}>
        <button
          type="button"
          data-testid="quick-model-switcher"
          disabled
          aria-disabled="true"
          title={bi(
            '群聊中每位成员 Bot 使用各自配置的模型路由',
            "Group chats inherit each speaking bot's configured model route",
            lang,
          )}
          className="h-7 px-2.5 rounded-full border border-[var(--rok-border-subtle)] bg-[var(--rok-bg-surface-2)]/55 text-[11.5px] font-medium text-[var(--rok-text-muted)] inline-flex items-center gap-1.5 opacity-75 cursor-not-allowed max-w-[220px]"
        >
          <Cpu className="w-3 h-3 shrink-0" />
          <span className="truncate">{bi('按发言 Bot 模型', 'Per-speaker model', lang)}</span>
        </button>
      </div>
    );
  }

  const displayLabel = effectiveProfile
    ? effectiveProfile.name || effectiveProfile.model
    : effectiveRoute?.profileId
      ? effectiveRoute.profileId
      : bi('默认模型', 'Host Default', lang);

  const authType = effectiveProfile?.authType;
  const accountLabel = effectiveProfile?.accountLabel;
  const oauthStatus = effectiveProfile?.oauthStatus;
  const isOAuthIssue = authType === 'oauth' && (oauthStatus === 'expired' || oauthStatus === 'error');
  const isAdmin = activeAccount?.user?.role === 'admin';
  const canEditDefault = Boolean(modelSummary?.canEditDefaultRoute || isAdmin);
  const hostUrl = activeAccount?.gatewayUrl ? activeAccount.gatewayUrl.replace(/\/+$/, '') : '';
  const adminModelsUrl = hostUrl ? `${hostUrl}/admin/#models` : '';
  const firstExpiredOAuthProfile = profiles.find(
    (p) => p.authType === 'oauth' && (p.oauthStatus === 'expired' || p.oauthStatus === 'error'),
  ) ?? null;
  const hasAnyOAuthIssue = Boolean(firstExpiredOAuthProfile);

  const handleRefreshOAuth = async (prof: ModelSummaryProfile) => {
    if (refreshingOAuth) return;
    setRefreshingOAuth(true);
    try {
      await api.refreshModelOAuth({ profileId: prof.id, providerId: prof.providerId });
      await loadModelSummary();
      pushToast(bi('OAuth 授权已刷新', 'OAuth credentials refreshed', lang), 'success');
    } catch (err) {
      pushToast(
        err instanceof Error ? err.message : bi('OAuth 刷新失败', 'OAuth refresh failed', lang),
        'danger',
      );
    } finally {
      setRefreshingOAuth(false);
    }
  };

  return (
    <div ref={containerRef} className={`relative inline-flex items-center gap-1.5 min-w-0 ${className}`}>
      <button
        type="button"
        data-testid="quick-model-switcher"
        aria-expanded={open}
        aria-haspopup="listbox"
        disabled={switching}
        onClick={() => {
          if (!modelSummary) void loadModelSummary();
          setOpen((v) => !v);
        }}
        title={
          effectiveProfile
            ? `${effectiveProfile.providerName} · ${effectiveProfile.model}`
            : bi('切换当前 Bot 模型', 'Switch model for this Bot', lang)
        }
        className={`h-7 pl-2 pr-2 rounded-full border text-[11.5px] font-medium inline-flex items-center gap-1.5 transition cursor-pointer max-w-[280px] min-w-0 disabled:opacity-60 ${
          open
            ? 'border-[var(--rok-accent)] bg-[var(--rok-bg-card)] text-[var(--rok-text-primary)] shadow-xs'
            : 'border-[var(--rok-border-subtle)] bg-[var(--rok-bg-surface-2)]/70 hover:bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-secondary)] hover:text-[var(--rok-text-primary)]'
        }`}
      >
        {switching ? (
          <Loader2 className="w-3 h-3 animate-spin text-[var(--rok-text-primary)] shrink-0" />
        ) : effectiveProfile ? (
          <ModelBrandIcon
            brandKey={resolveProfileBrandKey(effectiveProfile, { name: effectiveProfile.providerName })}
            fallbackLabel={displayLabel}
            size={14}
          />
        ) : (
          <Cpu className="w-3 h-3 text-[var(--rok-text-primary)] shrink-0" />
        )}
        <span className="truncate font-semibold text-[var(--rok-text-primary)]">
          {displayLabel}
        </span>

        {authType && authType !== 'none' && (
          <span
            data-testid="quick-model-auth-badge"
            className={`px-1.5 py-0 rounded-full text-[9.5px] font-semibold leading-[1.45] shrink-0 max-w-[130px] truncate ${
              isOAuthIssue
                ? 'bg-[var(--rok-danger)]/14 text-[var(--rok-danger)]'
                : authType === 'oauth'
                  ? 'bg-[var(--rok-success)]/14 text-[var(--rok-success)]'
                  : 'bg-[var(--rok-bg-card)] text-[var(--rok-text-muted)] border border-[var(--rok-border-subtle)]'
            }`}
          >
            {authType === 'oauth'
              ? accountLabel
                ? `OAuth · ${accountLabel}`
                : 'OAuth'
              : 'API'}
          </span>
        )}

        {isOAuthIssue && (
          <span
            data-testid="quick-model-oauth-expired-badge"
            className="px-1.5 py-0 rounded-full text-[9.5px] font-semibold leading-[1.45] shrink-0 bg-[var(--rok-warning)]/18 text-[var(--rok-warning)] inline-flex items-center gap-0.5"
          >
            <AlertTriangle className="w-2.5 h-2.5 shrink-0" />
            <span>{oauthStatus === 'error' ? bi('异常', 'Error', lang) : bi('已过期', 'Expired', lang)}</span>
          </span>
        )}

        {!compact && (
          <span
            data-testid="quick-model-origin-badge"
            className={`hidden sm:inline-block px-1.5 py-0 rounded-full text-[9.5px] font-medium leading-[1.45] shrink-0 ${
              isCustomRoute
                ? 'bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-primary)]'
                : 'bg-[var(--rok-bg-card)]/80 text-[var(--rok-text-muted)]'
            }`}
          >
            {isCustomRoute ? bi('专属', 'Custom', lang) : bi('默认', 'Inherited default', lang)}
          </span>
        )}

        {supportedEfforts.length > 1 && effectiveEffort !== 'default' && (
          <span
            data-testid="quick-model-effort-badge"
            className="px-1.5 py-0 rounded-full bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)] text-[9.5px] font-semibold text-[var(--rok-text-secondary)] leading-[1.45] shrink-0"
          >
            {formatEffortLabel(effectiveEffort, lang)}
          </span>
        )}

        <ChevronDown
          className={`w-3 h-3 text-[var(--rok-text-muted)] shrink-0 transition-transform duration-150 ${
            open ? 'rotate-180' : ''
          }`}
        />
      </button>

      {applyNotice && (
        <span
          data-testid="quick-model-apply-notice"
          data-applied={applyNotice.applied}
          className={`h-6 px-2 rounded-full text-[11px] font-medium inline-flex items-center gap-1 shrink-0 truncate max-w-[200px] ${
            applyNotice.applied === 'immediate'
              ? 'bg-[var(--rok-success)]/12 text-[var(--rok-success)]'
              : 'bg-[var(--rok-warning)]/15 text-[var(--rok-warning)]'
          }`}
        >
          {applyNotice.applied === 'immediate' ? (
            <>
              <Check className="w-3 h-3 shrink-0" />
              <span className="truncate">
                {bi(`已切换至 ${applyNotice.label}`, `Switched to ${applyNotice.label}`, lang)}
              </span>
            </>
          ) : (
            <>
              <Clock className="w-3 h-3 shrink-0" />
              <span className="truncate">
                {bi('已应用，下一轮生效', 'Applied for next turn', lang)}
              </span>
            </>
          )}
        </span>
      )}

      {open && (() => {
        const footerContent = (
          <>
            {hasAnyOAuthIssue && (canEditDefault || (isAdmin && adminModelsUrl)) && (
              <div className="px-3 py-2 flex items-center justify-between gap-2 border-b border-[var(--rok-border-subtle)] last:border-b-0">
                <span className="text-[11px] text-[var(--rok-warning)] truncate">
                  {bi('部分 OAuth 授权已过期', 'OAuth credentials expired', lang)}
                </span>
                <div className="flex items-center gap-2 shrink-0">
                  {canEditDefault && firstExpiredOAuthProfile && (
                    <button
                      type="button"
                      data-testid="quick-model-oauth-refresh"
                      disabled={refreshingOAuth}
                      onClick={() => void handleRefreshOAuth(firstExpiredOAuthProfile)}
                      className="h-6 px-2 rounded-full bg-[var(--rok-warning)]/18 hover:bg-[var(--rok-warning)]/28 text-[var(--rok-warning)] text-[10.5px] font-semibold inline-flex items-center gap-1 cursor-pointer disabled:opacity-50"
                    >
                      <RefreshCw className={`w-2.5 h-2.5 ${refreshingOAuth ? 'animate-spin' : ''}`} />
                      <span>{bi('刷新', 'Refresh', lang)}</span>
                    </button>
                  )}
                  {isAdmin && adminModelsUrl && (
                    <a
                      data-testid="quick-model-admin-oauth-link"
                      href={adminModelsUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="text-[11px] font-semibold text-[var(--rok-text-primary)] hover:underline inline-flex items-center gap-0.5 shrink-0"
                    >
                      <span>{bi('后台续期', 'Admin Models', lang)}</span>
                      <ExternalLink className="w-2.5 h-2.5" />
                    </a>
                  )}
                </div>
              </div>
            )}

            {(effectiveProfile || effectiveRoute?.profileId) && supportedEfforts.length > 0 && (
              <div
                data-testid="quick-model-effort-row"
                className="px-3 py-2 flex items-center justify-between gap-2"
              >
                <span className="text-[11px] font-medium text-[var(--rok-text-muted)] shrink-0">
                  {bi('推理强度', 'Effort', lang)}
                </span>
                <div className="inline-flex items-center gap-0.5 p-0.5 rounded-full bg-[var(--rok-bg-surface-2)] overflow-x-auto rok-no-scrollbar">
                  {supportedEfforts.map((ef) => {
                    const active = effectiveEffort === ef;
                    return (
                      <button
                        key={ef}
                        type="button"
                        data-testid={`quick-model-effort-${ef}`}
                        disabled={switching}
                        onClick={() => void handleSelectEffort(ef)}
                        className={`h-5 px-2 rounded-full text-[10.5px] font-semibold transition cursor-pointer shrink-0 ${
                          active
                            ? 'bg-[var(--rok-bg-card)] text-[var(--rok-text-primary)] shadow-xs'
                            : 'text-[var(--rok-text-muted)] hover:text-[var(--rok-text-primary)]'
                        }`}
                      >
                        {formatEffortLabel(ef, lang)}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
          </>
        );

        const panelNode = (
          <HostModelPickerPanel
            profiles={profiles}
            selectedProfileId={botRoute?.profileId ?? ''}
            defaultProfileId={defaultRoute?.profileId ?? null}
            allowInherit
            inheritLabel={bi('沿用默认路由', 'Follow default route', lang)}
            inheritDescription={
              defaultProfile
                ? `${defaultProfile.name} · ${defaultProfile.model}`
                : bi('自动继承当前主模型', 'Inherit primary model', lang)
            }
            inheritOptionTestId="quick-model-option-default"
            searchTestId="quick-model-search"
            profileTestIdPrefix="quick-model-profile-"
            lang={lang}
            disabled={switching}
            isMobileLayout={isMobile}
            autoFocusSearch={!isMobile}
            listboxLabel={bi('选择 Bot 模型', 'Select Bot model', lang)}
            className="flex-1 min-h-0"
            onSelectProfile={(_pid, prof) => void handleSelectProfile(prof)}
            emptyConfiguredNode={
              <div className="space-y-2">
                <div>{bi('暂未配置可用模型档案', 'No model profiles configured yet', lang)}</div>
                <button
                  type="button"
                  onClick={() => {
                    setOpen(false);
                    openSettings('models');
                  }}
                  className="h-7 px-3 rounded-full bg-[var(--rok-bg-surface-2)] hover:bg-[var(--rok-border)] text-[11.5px] font-medium inline-flex items-center gap-1 cursor-pointer"
                >
                  <Settings2 className="w-3 h-3" />
                  <span>{bi('查看模型设置', 'Model Settings', lang)}</span>
                </button>
              </div>
            }
            footer={footerContent}
          />
        );

        if (isMobile) {
          return (
            <div className="fixed inset-0 z-[160] flex items-end bg-black/45 backdrop-blur-[1px]">
              <button
                type="button"
                aria-label={bi('关闭', 'Close', lang)}
                className="absolute inset-0 w-full h-full cursor-default"
                onClick={() => setOpen(false)}
              />
              <div
                data-testid="quick-model-popover"
                role="dialog"
                aria-modal="true"
                aria-label={bi('选择 Bot 模型', 'Select Bot model', lang)}
                className="relative w-full max-h-[82vh] flex flex-col rounded-t-[20px] bg-[var(--rok-bg-card)] border-t border-[var(--rok-border)] shadow-2xl overflow-hidden pb-[env(safe-area-inset-bottom)]"
              >
                <div className="flex justify-center pt-2 pb-1 shrink-0">
                  <div className="w-9 h-1 rounded-full bg-[var(--rok-border)]" />
                </div>
                <div className="flex items-center justify-between px-4 pb-2 shrink-0">
                  <span className="text-[15px] font-semibold text-[var(--rok-text-primary)] truncate">
                    {bi('选择 Bot 模型', 'Select Bot model', lang)}
                  </span>
                  <button
                    type="button"
                    aria-label={bi('关闭', 'Close', lang)}
                    onClick={() => setOpen(false)}
                    className="w-7 h-7 rounded-full flex items-center justify-center text-[var(--rok-text-muted)] hover:bg-[var(--rok-bg-surface-2)] cursor-pointer"
                  >
                    <X className="w-4 h-4" />
                  </button>
                </div>
                {panelNode}
              </div>
            </div>
          );
        }

        return (
          <div
            data-testid="quick-model-popover"
            className={`rok-pop-glass rok-pop-spring rok-popover-spring absolute ${
              popoverDirection === 'down' ? 'top-full mt-2' : 'bottom-full mb-2'
            } left-0 w-[min(480px,calc(100vw-24px))] max-h-[430px] flex flex-col rounded-[14px] z-40 shadow-[0_18px_48px_rgba(15,23,42,0.18)] dark:shadow-[0_20px_56px_rgba(0,0,0,0.48)] border border-[var(--rok-border)] overflow-hidden`}
          >
            {panelNode}
          </div>
        );
      })()}
    </div>
  );
};
