import React, { useEffect, useRef, useState } from 'react';
import { RokBotSelect } from '@/components/common/RokBotSelect';
import { RokBotCheckbox } from '@/components/common/RokBotCheckbox';
import { RokBotTimePicker } from '@/components/common/RokBotDateTimePickers';
import {
  AlertOctagon,
  Camera,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Cpu,
  DatabaseBackup,
  Download,
  HardDrive,
  History,
  Loader2,
  Maximize2,
  Pencil,
  Plug,
  Plus,
  RefreshCw,
  Shield,
  ShieldCheck,
  Sparkles,
  Trash2,
  TreePine,
  Upload,
  Wifi,
  X,
  Zap,
} from 'lucide-react';
import type {
  LocalToolPermission,
  QuickPhrase,
  SuggestionsSettings,
} from '@rokbot/protocol';
import { compareSemver, isNewerSemver, WEB_UI_VERSION } from '@/lib/app-version';
import { copyTextToClipboard } from '@/lib/clipboard';
import { bi, type Lang } from '@/lib/i18n';
import { isAdminAccount, isMemberAccount } from '@/lib/permissions';
import { useSessionStore } from '@/stores/session-store';
import { useRosterStore } from '@/stores/roster-store';
import { useUiStore } from '@/stores/ui-store';
import { api, type AgyMachineInfo, type ComputerNodeInfo } from '@/transport';
import { isPluginEnabledInRuntime, usePluginRuntime } from '@/components/plugins/PluginSlotRenderer';
import {
  getDesktopBridge,
  openHostAdminUrl,
  type CuaActionLogEntry,
  type DesktopTailcatStatus,
  type DesktopUpdateInfo,
  type DesktopUpdatePreferences,
  type DesktopUpdateTrack,
  type LocalToolStandingGrant,
  type NetworkDiagnosticsReport,
} from '@/transport/desktop-bridge';
import { RokBotLivingLogo } from '@/components/common/LivingLogo';
import { Modal } from '@/components/common/Modal';
import { RokBotSwitch } from '@/components/common/RokBotSwitch';
import { PluginMarketplacePanel } from '@/components/plugins/PluginMarketplacePanel';
import { ConnectorsCenterContent } from '@/components/workspace/ConnectorsModal';
import { ChangelogList } from './ChangelogModal';
import {
  DEFAULT_CUA_EMERGENCY_STOP_SHORTCUT,
  ShortcutRecorder,
  formatShortcutDisplay,
  getBuiltinAppShortcutConflicts,
} from './ShortcutRecorder';

export function safeHttpUrl(rawUrl: string | null | undefined): string | null {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

interface ComputerShotPreview {
  dataUrl: string;
  width?: number;
  height?: number;
  activeWindowLabel?: string;
  capturedAtMs: number;
}

function extractComputerScreenshot(
  res: Record<string, unknown>,
  fallbackError: string,
): ComputerShotPreview | null {
  if (res.ok === false) {
    throw new Error(typeof res.error === 'string' && res.error ? res.error : fallbackError);
  }
  const nested =
    res.data && typeof res.data === 'object' && !Array.isArray(res.data)
      ? (res.data as Record<string, unknown>)
      : undefined;
  const rawDataUrl =
    (typeof res.dataUrl === 'string' && res.dataUrl) ||
    (typeof nested?.dataUrl === 'string' && nested.dataUrl) ||
    '';
  const rawBase64 =
    (typeof res.screenshotBase64 === 'string' && res.screenshotBase64) ||
    (typeof nested?.screenshotBase64 === 'string' && nested.screenshotBase64) ||
    '';
  const mimeType =
    (typeof res.mimeType === 'string' && res.mimeType) ||
    (typeof nested?.mimeType === 'string' && nested.mimeType) ||
    'image/jpeg';
  const dataUrl = rawDataUrl || (rawBase64 ? `data:${mimeType};base64,${rawBase64}` : '');
  if (!dataUrl) return null;

  const width =
    typeof res.width === 'number'
      ? res.width
      : typeof nested?.width === 'number'
        ? nested.width
        : undefined;
  const height =
    typeof res.height === 'number'
      ? res.height
      : typeof nested?.height === 'number'
        ? nested.height
        : undefined;
  const win = res.activeWindow ?? nested?.activeWindow;
  let activeWindowLabel: string | undefined;
  if (win && typeof win === 'object' && !Array.isArray(win)) {
    const w = win as { appName?: unknown; title?: unknown };
    const parts = [
      typeof w.appName === 'string' ? w.appName.trim() : '',
      typeof w.title === 'string' ? w.title.trim() : '',
    ].filter(Boolean);
    if (parts.length > 0) activeWindowLabel = parts.join(' — ');
  }
  return {
    dataUrl,
    ...(width ? { width } : {}),
    ...(height ? { height } : {}),
    ...(activeWindowLabel ? { activeWindowLabel } : {}),
    capturedAtMs: Date.now(),
  };
}

const ComputerScreenshotPreview: React.FC<{
  computerId: string;
  label: string;
  shot: ComputerShotPreview;
  busy?: boolean;
  lang: Lang;
  onRefresh: () => void;
  onZoom: () => void;
  onClose: () => void;
}> = ({ computerId, label, shot, busy = false, lang, onRefresh, onZoom, onClose }) => {
  const timeText = new Date(shot.capturedAtMs).toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
  return (
    <div
      data-testid={`computer-screenshot-preview-${computerId}`}
      className="mt-2.5 p-2.5 rounded-[12px] bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)] space-y-2"
    >
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <div className="min-w-0 flex items-center gap-2 text-[11px] text-[var(--rok-text-muted)] flex-wrap">
          <span className="font-semibold text-[var(--rok-text-secondary)]">
            {bi('屏幕截图', 'Screenshot', lang)}
          </span>
          {shot.width && shot.height && (
            <span className="font-mono tabular-nums">
              {shot.width}×{shot.height}
            </span>
          )}
          <span className="tabular-nums">{timeText}</span>
          {shot.activeWindowLabel && (
            <span className="truncate max-w-[220px]" title={shot.activeWindowLabel}>
              {shot.activeWindowLabel}
            </span>
          )}
        </div>
        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            disabled={busy}
            onClick={onRefresh}
            title={bi('重新截屏', 'Refresh screenshot', lang)}
            aria-label={bi('重新截屏', 'Refresh screenshot', lang)}
            className="w-6 h-6 rounded-full hover:bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-secondary)] flex items-center justify-center cursor-pointer disabled:opacity-40"
          >
            <RefreshCw className={`w-3 h-3 ${busy ? 'animate-spin' : ''}`} />
          </button>
          <button
            type="button"
            onClick={onZoom}
            title={bi('查看大图', 'Expand screenshot', lang)}
            aria-label={bi('查看大图', 'Expand screenshot', lang)}
            className="w-6 h-6 rounded-full hover:bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-secondary)] flex items-center justify-center cursor-pointer"
          >
            <Maximize2 className="w-3 h-3" />
          </button>
          <button
            type="button"
            onClick={onClose}
            title={bi('关闭截图预览', 'Close screenshot preview', lang)}
            aria-label={bi('关闭截图预览', 'Close screenshot preview', lang)}
            className="w-6 h-6 rounded-full hover:bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-secondary)] flex items-center justify-center cursor-pointer"
          >
            <X className="w-3 h-3" />
          </button>
        </div>
      </div>
      <button
        type="button"
        onClick={onZoom}
        className="block w-full rounded-[10px] overflow-hidden border border-[var(--rok-border-subtle)] bg-black/5 cursor-zoom-in"
      >
        <img
          src={shot.dataUrl}
          alt={`${label} screenshot`}
          className="max-h-56 w-auto max-w-full mx-auto object-contain"
        />
      </button>
    </div>
  );
};

export const AutoReviewSettingsPanel: React.FC = () => {
  const lang = useSessionStore((s) => s.lang);
  const activeAccount = useSessionStore((s) => s.activeAccount);
  const isMember = isMemberAccount(activeAccount);
  const isStrictAdmin = isAdminAccount(activeAccount);
  const hostSettings = useSessionStore((s) => s.hostSettings);
  const updateHostSettings = useSessionStore((s) => s.updateHostSettings);
  const pushToast = useUiStore((s) => s.pushToast);

  const ar = hostSettings.autoReviewInstructions ?? {
    isEnabled: false,
    allowInstructions: [],
    blockInstructions: [],
  };
  const allowRulesJoined = ar.allowInstructions.join('\n');
  const blockRulesJoined = ar.blockInstructions.join('\n');
  const [allowText, setAllowText] = useState(allowRulesJoined);
  const [blockText, setBlockText] = useState(blockRulesJoined);

  useEffect(() => {
    setAllowText(allowRulesJoined);
  }, [allowRulesJoined]);

  useEffect(() => {
    setBlockText(blockRulesJoined);
  }, [blockRulesJoined]);
  const [standingGrants, setStandingGrants] = useState<LocalToolStandingGrant[]>([]);
  const bridge = getDesktopBridge();

  useEffect(() => {
    const loader = bridge?.exec?.listStandingGrants ?? bridge?.listStandingGrants;
    if (!loader) return;
    let cancelled = false;
    void loader()
      .then((list) => {
        if (!cancelled) setStandingGrants(Array.isArray(list) ? list : []);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [bridge]);

  const handleClearStandingGrants = async () => {
    const clearer = bridge?.exec?.clearLocalToolApprovals ?? bridge?.clearLocalToolApprovals;
    if (!clearer) return;
    await clearer();
    setStandingGrants([]);
    pushToast(bi('已清除本地工具常驻授权', 'Cleared local tool standing grants', lang), 'success');
  };

  const saveRules = async () => {
    try {
      await updateHostSettings({
        autoReviewInstructions: {
          isEnabled: ar.isEnabled,
          allowInstructions: allowText
            .split('\n')
            .map((s) => s.trim())
            .filter(Boolean),
          blockInstructions: blockText
            .split('\n')
            .map((s) => s.trim())
            .filter(Boolean),
        },
      });
      pushToast(bi('审查规则已保存', 'Auto-review rules saved', lang), 'success');
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Save failed', 'danger');
    }
  };

  return (
    <div data-testid="settings-panel-autoreview" className="space-y-4">
      {!isMember && (
      <>
      <div className="p-4 rounded-[18px] bg-[var(--rok-bg-card)] border border-[var(--rok-border)] space-y-3">
        <div className="flex items-center justify-between" data-setting-item-id="autoreview.enabled">
          <div>
            <div className="text-sm font-semibold">{bi('自动审查', 'Auto review', lang)}</div>
            <div className="text-xs text-[var(--rok-text-muted)]">
              {bi('由模型自动评估高风险工具与 Shell 调用', 'Model-assisted risk review for sensitive actions', lang)}
            </div>
          </div>
          <RokBotSwitch
            checked={ar.isEnabled}
            onChange={(checked) =>
              void updateHostSettings({
                autoReviewInstructions: { ...ar, isEnabled: checked },
              })
            }
          />
        </div>

        <div className="flex items-center justify-between pt-2 border-t border-[var(--rok-border)]" data-setting-item-id="autoreview.local-tool-permission">
          <span className="text-sm font-medium">{bi('本地工具权限', 'Local tool permission', lang)}</span>
          <RokBotSelect
            size="sm"
            value={hostSettings.localToolPermission ?? 'ask'}
            options={[
              { value: 'ask', label: bi('每次询问', 'Ask', lang) },
              { value: 'always', label: bi('始终允许', 'Always', lang) },
              { value: 'never', label: bi('从不允许', 'Never', lang) },
            ]}
            onChange={(val) => {
              const mode = val as LocalToolPermission;
              void updateHostSettings({
                localToolPermission: mode,
              });
            }}
          />
        </div>

        {isStrictAdmin && (
          <div data-setting-item-id="autoreview.high-risk" className="flex items-center justify-between gap-3 pt-2 border-t border-[var(--rok-border)]">
            <div className="min-w-0">
              <div className="text-sm font-medium flex items-center gap-1.5">
                <span>{bi('高危命令二次审批', 'High-risk command approval', lang)}</span>
                <span className="px-1.5 py-0.5 text-[10px] font-semibold rounded-full bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-secondary)]">
                  {bi('仅管理员', 'Admin only', lang)}
                </span>
              </div>
              <div className="text-xs text-[var(--rok-text-muted)]">
                {bi(
                  '拦截 rm -rf、sudo、chmod 777 等高危 Shell 命令；关闭后仅对管理员账号免审，成员仍受保护',
                  'Require approval for rm -rf, sudo, chmod 777, etc. Disabling applies to admin accounts only; members remain protected.',
                  lang,
                )}
              </div>
            </div>
            <RokBotSwitch
              testId="settings-high-risk-approval-switch"
              checked={hostSettings.highRiskCommandApprovalEnabled !== false}
              onChange={(checked) =>
                void updateHostSettings({
                  highRiskCommandApprovalEnabled: checked,
                })
              }
            />
          </div>
        )}
      </div>

      <div data-setting-item-id="autoreview.rules" className="p-4 rounded-[18px] bg-[var(--rok-bg-card)] border border-[var(--rok-border)] space-y-3">
        <div>
          <label className="block text-xs font-bold text-[var(--rok-text-secondary)] uppercase mb-1">
            {bi('自动放行规则（每行一条）', 'Allow rules (one per line)', lang)}
          </label>
          <textarea
            rows={3}
            value={allowText}
            onChange={(e) => setAllowText(e.target.value)}
            placeholder="git status&#10;ls -la"
            className="w-full p-2.5 rounded-xl bg-[var(--rok-bg-surface-2)] text-xs font-mono outline-none"
          />
        </div>
        <div>
          <label className="block text-xs font-bold text-[var(--rok-text-secondary)] uppercase mb-1">
            {bi('自动拦截规则（每行一条）', 'Block rules (one per line)', lang)}
          </label>
          <textarea
            rows={3}
            value={blockText}
            onChange={(e) => setBlockText(e.target.value)}
            placeholder="rm -rf /&#10;git push --force"
            className="w-full p-2.5 rounded-xl bg-[var(--rok-bg-surface-2)] text-xs font-mono outline-none"
          />
        </div>
        <div className="flex justify-end">
          <button
            type="button"
            onClick={() => void saveRules()}
            className="h-8 px-4 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-xs font-semibold cursor-pointer"
          >
            {bi('保存规则', 'Save rules', lang)}
          </button>
        </div>
      </div>
      </>
      )}

      {/* Local Standing Grants (Desktop Bridge) */}
      {(bridge?.exec?.listStandingGrants || bridge?.listStandingGrants || standingGrants.length > 0) && (
        <div
          data-testid="settings-standing-grants-card"
          data-setting-item-id="autoreview.standing-grants"
          className="p-4 rounded-[18px] bg-[var(--rok-bg-card)] border border-[var(--rok-border)] space-y-2.5"
        >
          <div className="flex items-center justify-between gap-2">
            <div>
              <div className="text-sm font-semibold">
                {bi('本地工具常驻授权', 'Local Tool Standing Grants', lang)}
              </div>
              <div className="text-xs text-[var(--rok-text-muted)]">
                {bi('当前桌面端已授予的本地命令与工具常驻放行记录', 'Persisted local execution approvals on this desktop', lang)}
              </div>
            </div>
            <button
              type="button"
              data-testid="settings-clear-grants-btn"
              onClick={() => void handleClearStandingGrants()}
              className="h-7 px-3 rounded-full bg-[var(--rok-danger)]/12 text-[var(--rok-danger)] text-xs font-semibold cursor-pointer"
            >
              {bi('全部撤销', 'Clear All', lang)}
            </button>
          </div>
          {standingGrants.length === 0 ? (
            <div className="text-xs text-[var(--rok-text-muted)]">
              {bi('暂无常驻授权记录', 'No active standing grants', lang)}
            </div>
          ) : (
            <div className="space-y-1.5">
              {standingGrants.map((g) => (
                <div
                  key={g.id}
                  data-testid={`standing-grant-row-${g.id}`}
                  className="px-3 py-2 rounded-[10px] bg-[var(--rok-bg-surface-2)] text-xs flex items-center justify-between gap-2"
                >
                  <span className="font-mono font-semibold truncate">{g.tool}</span>
                  <span className="text-[var(--rok-text-muted)] truncate">
                    {g.scope || g.appName || 'standing'}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
};

export const PluginsSettingsPanel: React.FC = () => (
  <div
    data-testid="settings-panel-plugins"
    data-setting-item-id="plugins.marketplace"
    className="space-y-4"
  >
    <PluginMarketplacePanel />
  </div>
);

export const ConnectorsSettingsPanel: React.FC = () => (
  <div
    data-testid="settings-panel-connectors"
    data-setting-item-id="connectors.apps"
    className="space-y-4"
  >
    <ConnectorsCenterContent embedded />
  </div>
);

export const SuggestionsSettingsPanel: React.FC = () => {
  const lang = useSessionStore((s) => s.lang);
  const hostSettings = useSessionStore((s) => s.hostSettings);
  const updateHostSettings = useSessionStore((s) => s.updateHostSettings);
  const uiStreamingReplies = useUiStore((s) => s.streamingReplies);
  const setUiStreamingReplies = useUiStore((s) => s.setStreamingReplies);
  const suggestionsDisplayStyle = useUiStore((s) => s.suggestionsDisplayStyle);
  const setSuggestionsDisplayStyle = useUiStore((s) => s.setSuggestionsDisplayStyle);
  const setSuggestionsEnabled = useUiStore((s) => s.setSuggestionsEnabled);
  const setRunningChipsEnabled = useUiStore((s) => s.setRunningChipsEnabled);
  const pushToast = useUiStore((s) => s.pushToast);
  const [settings, setSettings] = useState<SuggestionsSettings | null>(null);
  const streamingEnabled = Boolean(
    hostSettings.streamingReplies !== undefined
      ? hostSettings.streamingReplies
      : uiStreamingReplies,
  );
  const activeDisplayStyle: 'popover' | 'strip' =
    settings?.displayStyle === 'popover' || settings?.displayStyle === 'strip'
      ? settings.displayStyle
      : suggestionsDisplayStyle;
  const [newPhrase, setNewPhrase] = useState('');
  const [editingPhraseId, setEditingPhraseId] = useState<string | null>(null);
  const [editingPhraseText, setEditingPhraseText] = useState('');
  const [clearingHabits, setClearingHabits] = useState(false);
  const [clearHabitsConfirmOpen, setClearHabitsConfirmOpen] = useState(false);
  const [aiPromptDraft, setAiPromptDraft] = useState('');
  const [completionPromptDraft, setCompletionPromptDraft] = useState('');
  const [savingPrompts, setSavingPrompts] = useState(false);
  const mountedRef = useRef(true);
  const loadSeqRef = useRef(0);

  const load = () => {
    const seq = ++loadSeqRef.current;
    void api
      .getSuggestionsSettings()
      .then((res) => {
        if (!mountedRef.current || loadSeqRef.current !== seq) return;
        setSettings(res);
        setAiPromptDraft(res.aiPrompt ?? '');
        setCompletionPromptDraft(res.completionPrompt ?? '');
        if (res.displayStyle === 'popover' || res.displayStyle === 'strip') {
          setSuggestionsDisplayStyle(res.displayStyle);
        }
        setSuggestionsEnabled(res.enabled !== false);
        setRunningChipsEnabled(res.runningChipsEnabled !== false);
      })
      .catch(() => {
        if (!mountedRef.current || loadSeqRef.current !== seq) return;
        setSettings(null);
      });
  };

  useEffect(() => {
    mountedRef.current = true;
    load();
    return () => {
      mountedRef.current = false;
      loadSeqRef.current += 1;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleSavePrompts = async (override?: { aiPrompt: string; completionPrompt: string }) => {
    const nextAi = (override ? override.aiPrompt : aiPromptDraft).trim();
    const nextComp = (override ? override.completionPrompt : completionPromptDraft).trim();
    if (nextAi.length > 2000 || nextComp.length > 2000) {
      pushToast(bi('提示词最多 2000 个字符', 'Prompt must be at most 2000 characters', lang), 'danger');
      return;
    }
    setSavingPrompts(true);
    try {
      const updated = await api.updateSuggestionsSettings({
        aiPrompt: nextAi,
        completionPrompt: nextComp,
      });
      setSettings(updated);
      setAiPromptDraft(updated.aiPrompt ?? nextAi);
      setCompletionPromptDraft(updated.completionPrompt ?? nextComp);
      window.dispatchEvent(new CustomEvent('rokbot:suggestions-settings-changed'));
      pushToast(
        nextAi || nextComp
          ? bi('自定义提示词已保存', 'Custom prompts saved', lang)
          : bi('已恢复默认提示词', 'Reset to default prompts', lang),
        'success',
      );
    } catch (err) {
      pushToast(err instanceof Error ? err.message : bi('保存失败', 'Save failed', lang), 'danger');
    } finally {
      setSavingPrompts(false);
    }
  };

  const phrases: QuickPhrase[] = settings?.quickPhrases ?? [];

  const handleSavePhraseEdit = async (phraseId: string) => {
    const trimmed = editingPhraseText.trim();
    if (!trimmed) {
      setEditingPhraseId(null);
      return;
    }
    try {
      const res = await api.transport.request<{ quickPhrases?: QuickPhrase[] }>({
        method: 'PUT',
        path: `/local/suggestions/phrases/${encodeURIComponent(phraseId)}`,
        body: { text: trimmed },
      });
      setEditingPhraseId(null);
      if (res.data?.quickPhrases && settings) {
        setSettings({ ...settings, quickPhrases: res.data.quickPhrases });
      } else {
        load();
      }
      pushToast(bi('常用语已更新', 'Quick phrase updated', lang), 'success');
    } catch (err) {
      pushToast(err instanceof Error ? err.message : bi('更新失败', 'Update failed', lang), 'danger');
    }
  };

  const handleMovePhrase = async (index: number, direction: 'up' | 'down') => {
    const targetIdx = direction === 'up' ? index - 1 : index + 1;
    if (targetIdx < 0 || targetIdx >= phrases.length) return;
    const next = [...phrases];
    const [moved] = next.splice(index, 1);
    next.splice(targetIdx, 0, moved!);
    if (settings) {
      setSettings({ ...settings, quickPhrases: next });
    }
    try {
      const res = await api.reorderQuickPhrases(next.map((p) => p.id));
      if (res?.quickPhrases && settings) {
        setSettings({ ...settings, quickPhrases: res.quickPhrases });
      }
    } catch (err) {
      load();
      pushToast(err instanceof Error ? err.message : bi('排序失败', 'Reorder failed', lang), 'danger');
    }
  };

  const handleClearHabits = async () => {
    setClearingHabits(true);
    try {
      await api.transport.request({
        method: 'DELETE',
        path: '/local/suggestions/habits',
      });
      pushToast(bi('已清除习惯记录', 'Learned habits cleared', lang), 'success');
    } catch {
      try {
        await api.clearSuggestionHabits();
        pushToast(bi('已清除习惯记录', 'Learned habits cleared', lang), 'success');
      } catch (err) {
        pushToast(err instanceof Error ? err.message : bi('清除失败', 'Clear failed', lang), 'danger');
      }
    } finally {
      setClearingHabits(false);
    }
  };

  return (
    <div data-testid="settings-panel-suggestions" className="space-y-4">
      <div
        data-testid="settings-streaming-replies-card"
        data-setting-item-id="suggestions.streaming"
        className="p-4 rounded-[18px] bg-[var(--rok-bg-card)] border border-[var(--rok-border)] space-y-2.5"
      >
        <div className="flex items-center justify-between gap-2">
          <div className="text-xs font-bold text-[var(--rok-text-secondary)] uppercase">
            {bi('流式回答', 'Streaming Replies', lang)}
          </div>
          <span
            className={`text-[11px] px-2 py-0.5 rounded-full font-medium ${
              streamingEnabled
                ? 'bg-[var(--rok-success)]/12 text-[var(--rok-success)]'
                : 'bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-muted)]'
            }`}
          >
            {streamingEnabled ? bi('实时流式输出', 'Live streaming', lang) : bi('完成后显示', 'Show when complete', lang)}
          </span>
        </div>
        <div className="flex items-center justify-between gap-4">
          <div className="min-w-0">
            <div className="text-sm font-medium">{bi('开启流式回答', 'Streaming replies', lang)}</div>
            <div className="text-xs text-[var(--rok-text-muted)] mt-0.5">
              {bi(
                '开启后边生成边实时显示回复；关闭则等生成完成后一次性展示（默认关闭）',
                'Stream replies token-by-token as they generate; when off, show replies once complete (default off)',
                lang,
              )}
            </div>
          </div>
          <RokBotSwitch
            testId="settings-streaming-replies-switch"
            checked={streamingEnabled}
            onChange={(checked) => {
              setUiStreamingReplies(checked);
              void updateHostSettings({ streamingReplies: checked });
            }}
          />
        </div>
      </div>

      {settings && (
        <>
          <div className="p-4 rounded-[18px] bg-[var(--rok-bg-card)] border border-[var(--rok-border)] space-y-3" data-setting-item-id="suggestions.input">
            <div className="text-xs font-bold text-[var(--rok-text-secondary)] uppercase">
              {bi('建议与补全', 'Suggestions & Completion', lang)}
            </div>
            {(
              [
                {
                  key: 'enabled' as const,
                  zh: '输入建议（总开关）',
                  en: 'Suggestions (master switch)',
                  descZh: '关闭后彻底停用所有建议：弹出建议、AI 建议、常用语、行内补全和运行中快捷操作',
                  descEn: 'Turns off ALL suggestions: popup chips, AI suggestions, quick phrases, inline completion and the running quick actions bar',
                },
                {
                  key: 'aiEnabled' as const,
                  zh: 'AI 生成建议',
                  en: 'AI suggestions',
                  descZh: '根据当前对话上下文由模型自动生成回复建议',
                  descEn: 'Generate context-aware reply chips using your model',
                },
                {
                  key: 'completionEnabled' as const,
                  zh: '输入补全',
                  en: 'Inline completion',
                  descZh: '打字时以灰色文字预测后半句，按 Tab 或右方向键接受',
                  descEn: 'Predict inline ghost text as you type (Tab / → to accept)',
                },
                {
                  key: 'localCompletionEnabled' as const,
                  zh: '本地补全',
                  en: 'Local completion',
                  descZh: '输入时优先匹配常用语和你常发的话，零延迟补全',
                  descEn: 'Instant local matching against quick phrases and recent history',
                },
                {
                  key: 'learningEnabled' as const,
                  zh: '根据习惯学习',
                  en: 'Habit learning',
                  descZh: '参考你常发的话和点选记录，仅保存在你的 Host 上',
                  descEn: 'Learn from your frequently sent phrases locally on your Host',
                },
                {
                  key: 'runningChipsEnabled' as const,
                  zh: '运行中快捷操作',
                  en: 'Quick actions while running',
                  descZh: 'Bot 回答过程中在输入框上方显示快捷操作（进展 / 换快办法 / 停一下）',
                  descEn: 'Show the quick action chips above the composer while a Bot is working',
                },
              ] as const
            ).map((row) => (
              <React.Fragment key={row.key}>
                <div
                  data-setting-item-id={row.key === 'completionEnabled' ? 'suggestions.completion' : undefined}
                  className={`flex items-center justify-between gap-3 py-1 first:pt-0 last:pb-0 ${
                    row.key !== 'enabled' && !settings.enabled ? 'opacity-50' : ''
                  }`}
                >
                  <div className="min-w-0">
                    <div className="text-sm font-medium">{bi(row.zh, row.en, lang)}</div>
                    <div className="text-xs text-[var(--rok-text-muted)]">
                      {bi(row.descZh, row.descEn, lang)}
                    </div>
                  </div>
                  <RokBotSwitch
                    testId={`suggestions-switch-${row.key}`}
                    checked={
                      row.key === 'runningChipsEnabled'
                        ? settings.runningChipsEnabled !== false
                        : Boolean(settings[row.key as keyof SuggestionsSettings])
                    }
                    onChange={(checked) => {
                      void api
                        .updateSuggestionsSettings({ [row.key]: checked })
                        .then((updated) => {
                          setSettings(updated);
                          setSuggestionsEnabled(updated.enabled !== false);
                          setRunningChipsEnabled(updated.runningChipsEnabled !== false);
                          window.dispatchEvent(
                            new CustomEvent('rokbot:suggestions-settings-changed', { detail: updated }),
                          );
                        });
                    }}
                  />
                </div>
                {row.key === 'enabled' && (
                  <div
                    data-testid="suggestions-display-style-control"
                    data-setting-item-id="suggestions.displayStyle"
                    className={`flex flex-wrap items-center justify-between gap-3 py-1 ${
                      settings.enabled ? '' : 'opacity-50 pointer-events-none'
                    }`}
                  >
                    <div className="min-w-0">
                      <div className="text-sm font-medium">{bi('展示样式', 'Display style', lang)}</div>
                      <div className="text-xs text-[var(--rok-text-muted)]">
                        {bi(
                          '默认横滑胶囊条（不遮挡对话），也可切换为向上轻量弹框',
                          'Default horizontal scrollable pill strip (non-blocking), or switch to an upward popover list',
                          lang,
                        )}
                      </div>
                    </div>
                    <div className="inline-flex items-center rounded-full bg-[var(--rok-bg-surface-2)] p-0.5 border border-[var(--rok-border-subtle)] shrink-0">
                      {(
                        [
                          { id: 'strip' as const, zh: '横滑浮条', en: 'Horizontal strip' },
                          { id: 'popover' as const, zh: '向上弹框', en: 'Upward popover' },
                        ] as const
                      ).map((opt) => {
                        const active = activeDisplayStyle === opt.id;
                        return (
                          <button
                            key={opt.id}
                            type="button"
                            data-testid={`suggestions-style-${opt.id}`}
                            aria-pressed={active}
                            disabled={!settings.enabled}
                            onClick={() => {
                              setSuggestionsDisplayStyle(opt.id);
                              setSettings((prev) => (prev ? { ...prev, displayStyle: opt.id } : prev));
                              void api
                                .updateSuggestionsSettings({ displayStyle: opt.id })
                                .then((updated) => {
                                  setSettings(updated);
                                  if (updated.displayStyle === 'strip' || updated.displayStyle === 'popover') {
                                    setSuggestionsDisplayStyle(updated.displayStyle);
                                  }
                                  setSuggestionsEnabled(updated.enabled !== false);
                                  setRunningChipsEnabled(updated.runningChipsEnabled !== false);
                                  window.dispatchEvent(
                                    new CustomEvent('rokbot:suggestions-settings-changed', { detail: updated }),
                                  );
                                })
                                .catch(() => load());
                            }}
                            className={`h-7 px-3 rounded-full text-xs font-medium cursor-pointer transition-colors ${
                              active
                                ? 'bg-[var(--rok-bg-card)] text-[var(--rok-text-primary)] shadow-xs'
                                : 'text-[var(--rok-text-secondary)] hover:text-[var(--rok-text-primary)]'
                            }`}
                          >
                            {bi(opt.zh, opt.en, lang)}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}
              </React.Fragment>
            ))}

            <div className="pt-2 border-t border-[var(--rok-border-subtle)] flex items-center justify-between gap-3" data-setting-item-id="suggestions.learning">
              <div className="min-w-0">
                <div className="text-sm font-medium">{bi('清空学习记录', 'Clear learned habits', lang)}</div>
                <div className="text-xs text-[var(--rok-text-muted)]">
                  {bi('删除 Host 上学到的常用说法和点选记录，常用语不受影响', 'Clears learned habits on Host without removing quick phrases', lang)}
                </div>
              </div>
              <button
                type="button"
                data-testid="suggestions-clear-habits-btn"
                disabled={clearingHabits}
                onClick={() => setClearHabitsConfirmOpen(true)}
                className="h-8 px-3.5 rounded-full bg-[var(--rok-bg-surface-2)] hover:bg-[var(--rok-border)] text-xs font-semibold cursor-pointer shrink-0 disabled:opacity-50"
              >
                {clearingHabits ? bi('清空中…', 'Clearing…', lang) : bi('清空', 'Clear', lang)}
              </button>
            </div>
          </div>
        </>
      )}

      <div
        data-testid="settings-suggestions-prompts-card"
        data-setting-item-id="suggestions.prompts"
        className="p-4 rounded-[18px] bg-[var(--rok-bg-card)] border border-[var(--rok-border)] space-y-3"
      >
        <div className="flex items-start justify-between gap-2">
          <div>
            <div className="text-xs font-bold text-[var(--rok-text-secondary)] uppercase">
              {bi('自定义 AI 提示词', 'Custom AI Prompts', lang)}
            </div>
            <p className="text-xs text-[var(--rok-text-muted)] mt-0.5">
              {bi(
                '留空时继承后台默认或内置默认。后端固定保留 JSON 数组与续写后缀输出契约。',
                'Leave blank to inherit host or built-in defaults. JSON array and suffix output contracts are enforced server-side.',
                lang,
              )}
            </p>
          </div>
          <button
            type="button"
            data-testid="suggestions-prompts-reset-btn"
            disabled={savingPrompts}
            onClick={() => void handleSavePrompts({ aiPrompt: '', completionPrompt: '' })}
            className="h-7 px-3 rounded-full bg-[var(--rok-bg-surface-2)] hover:bg-[var(--rok-border)] text-[11px] font-semibold cursor-pointer shrink-0 disabled:opacity-50"
          >
            {bi('恢复默认', 'Reset', lang)}
          </button>
        </div>

        <div className="space-y-1.5">
          <div className="flex items-center justify-between text-xs">
            <label htmlFor="suggestions-ai-prompt-input" className="font-medium text-[var(--rok-text-secondary)]">
              {bi('AI 建议生成提示词', 'AI Suggestion Prompt', lang)}
            </label>
            <span className="text-[11px] text-[var(--rok-text-muted)] tabular-nums">
              {aiPromptDraft.length} / 2000
            </span>
          </div>
          <textarea
            id="suggestions-ai-prompt-input"
            data-testid="suggestions-ai-prompt-input"
            rows={3}
            maxLength={2000}
            value={aiPromptDraft}
            onChange={(e) => setAiPromptDraft(e.target.value)}
            placeholder={
              settings?.tenantAiPrompt
                ? bi(
                    `当前继承后台默认：${settings.tenantAiPrompt.slice(0, 80)}`,
                    `Inheriting host default: ${settings.tenantAiPrompt.slice(0, 80)}`,
                    lang,
                  )
                : bi('例如：偏好简洁直接的研发排障指令', 'e.g. Prefer concise engineering follow-ups', lang)
            }
            className="w-full px-3 py-2 rounded-[10px] bg-[var(--rok-bg-surface-2)] text-sm outline-none resize-y"
          />
        </div>

        <div className="space-y-1.5">
          <div className="flex items-center justify-between text-xs">
            <label htmlFor="suggestions-completion-prompt-input" className="font-medium text-[var(--rok-text-secondary)]">
              {bi('输入续写补全提示词', 'Inline Completion Prompt', lang)}
            </label>
            <span className="text-[11px] text-[var(--rok-text-muted)] tabular-nums">
              {completionPromptDraft.length} / 2000
            </span>
          </div>
          <textarea
            id="suggestions-completion-prompt-input"
            data-testid="suggestions-completion-prompt-input"
            rows={2}
            maxLength={2000}
            value={completionPromptDraft}
            onChange={(e) => setCompletionPromptDraft(e.target.value)}
            placeholder={
              settings?.tenantCompletionPrompt
                ? bi(
                    `当前继承后台默认：${settings.tenantCompletionPrompt.slice(0, 80)}`,
                    `Inheriting host default: ${settings.tenantCompletionPrompt.slice(0, 80)}`,
                    lang,
                  )
                : bi('例如：续写保持简短口语化', 'e.g. Keep continuations brief and natural', lang)
            }
            className="w-full px-3 py-2 rounded-[10px] bg-[var(--rok-bg-surface-2)] text-sm outline-none resize-y"
          />
        </div>

        <div className="flex justify-end">
          <button
            type="button"
            data-testid="suggestions-prompts-save-btn"
            disabled={savingPrompts}
            onClick={() => void handleSavePrompts()}
            className="h-8 px-4 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-xs font-semibold cursor-pointer disabled:opacity-50"
          >
            {savingPrompts ? bi('保存中…', 'Saving…', lang) : bi('保存提示词', 'Save Prompts', lang)}
          </button>
        </div>
      </div>

      <div className="p-4 rounded-[18px] bg-[var(--rok-bg-card)] border border-[var(--rok-border)] space-y-3" data-setting-item-id="suggestions.quick-phrases">
        <div>
          <div className="text-xs font-bold text-[var(--rok-text-secondary)] uppercase">
            {bi('自定义常用语', 'Quick Phrases', lang)} ({phrases.length})
          </div>
          <p className="text-xs text-[var(--rok-text-muted)] mt-0.5">
            {bi('常用语显示在 AI 建议之前，在所有设备间同步。', 'Shown before AI suggestions and synced across devices.', lang)}
          </p>
        </div>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (!newPhrase.trim()) return;
            void api.addQuickPhrase(newPhrase.trim()).then(() => {
              setNewPhrase('');
              load();
            });
          }}
          className="flex gap-2"
        >
          <input
            type="text"
            data-testid="quick-phrase-add-input"
            value={newPhrase}
            onChange={(e) => setNewPhrase(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) e.preventDefault();
            }}
            placeholder={bi('添加常用语，例如：继续、总结一下', 'Add a quick phrase…', lang)}
            className="flex-1 h-9 px-3 rounded-[10px] bg-[var(--rok-bg-surface-2)] text-sm outline-none"
          />
          <button
            type="submit"
            data-testid="quick-phrase-add-btn"
            disabled={!newPhrase.trim()}
            className="h-9 px-3.5 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-xs font-semibold flex items-center gap-1 cursor-pointer disabled:opacity-40"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>{bi('添加', 'Add', lang)}</span>
          </button>
        </form>

        <div className="divide-y divide-[var(--rok-border-subtle)]">
          {phrases.map((p, idx) => {
            const isEditing = editingPhraseId === p.id;
            return (
              <div
                key={p.id}
                data-testid={`quick-phrase-row-${p.id}`}
                className="py-2 flex items-center justify-between gap-2 text-sm"
              >
                {isEditing ? (
                  <form
                    className="flex-1 flex items-center gap-1.5 min-w-0"
                    onSubmit={(e) => {
                      e.preventDefault();
                      void handleSavePhraseEdit(p.id);
                    }}
                  >
                    <input
                      type="text"
                      data-testid={`quick-phrase-edit-input-${p.id}`}
                      value={editingPhraseText}
                      onChange={(e) => setEditingPhraseText(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                        if (e.key === 'Escape') setEditingPhraseId(null);
                      }}
                      autoFocus
                      className="flex-1 min-w-0 h-8 px-2.5 rounded-lg bg-[var(--rok-bg-surface-2)] border border-[var(--rok-accent)] text-sm outline-none"
                    />
                    <button
                      type="submit"
                      data-testid={`quick-phrase-save-${p.id}`}
                      aria-label={bi('保存', 'Save', lang)}
                      className="w-7 h-7 rounded-full hover:bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-primary)] flex items-center justify-center cursor-pointer"
                    >
                      <Check className="w-3.5 h-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={() => setEditingPhraseId(null)}
                      aria-label={bi('取消', 'Cancel', lang)}
                      className="w-7 h-7 rounded-full hover:bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-muted)] flex items-center justify-center cursor-pointer"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </form>
                ) : (
                  <>
                    <div className="flex items-center gap-2 min-w-0 flex-1">
                      <Zap className="w-3.5 h-3.5 text-[var(--rok-text-primary)] shrink-0" />
                      <span className="truncate">{p.text}</span>
                    </div>
                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        type="button"
                        data-testid={`quick-phrase-up-${p.id}`}
                        disabled={idx === 0}
                        onClick={() => void handleMovePhrase(idx, 'up')}
                        title={bi('上移', 'Move up', lang)}
                        aria-label={bi('上移', 'Move up', lang)}
                        className="w-7 h-7 rounded-lg border border-[var(--rok-border-subtle)] hover:bg-[var(--rok-bg-surface-2)] flex items-center justify-center text-[var(--rok-text-secondary)] cursor-pointer disabled:opacity-30 disabled:cursor-default"
                      >
                        <ChevronUp className="w-3.5 h-3.5" />
                      </button>
                      <button
                        type="button"
                        data-testid={`quick-phrase-down-${p.id}`}
                        disabled={idx === phrases.length - 1}
                        onClick={() => void handleMovePhrase(idx, 'down')}
                        title={bi('下移', 'Move down', lang)}
                        aria-label={bi('下移', 'Move down', lang)}
                        className="w-7 h-7 rounded-lg border border-[var(--rok-border-subtle)] hover:bg-[var(--rok-bg-surface-2)] flex items-center justify-center text-[var(--rok-text-secondary)] cursor-pointer disabled:opacity-30 disabled:cursor-default"
                      >
                        <ChevronDown className="w-3.5 h-3.5" />
                      </button>
                      <button
                        type="button"
                        data-testid={`quick-phrase-edit-${p.id}`}
                        onClick={() => {
                          setEditingPhraseId(p.id);
                          setEditingPhraseText(p.text);
                        }}
                        title={bi('编辑', 'Edit', lang)}
                        aria-label={bi('编辑', 'Edit', lang)}
                        className="w-7 h-7 rounded-lg border border-[var(--rok-border-subtle)] hover:bg-[var(--rok-bg-surface-2)] flex items-center justify-center text-[var(--rok-text-secondary)] cursor-pointer"
                      >
                        <Pencil className="w-3.5 h-3.5" />
                      </button>
                      <button
                        type="button"
                        data-testid={`quick-phrase-delete-${p.id}`}
                        onClick={() => void api.deleteQuickPhrase(p.id).then(load)}
                        title={bi('删除', 'Delete', lang)}
                        aria-label={bi('删除', 'Delete', lang)}
                        className="w-7 h-7 rounded-lg border border-[var(--rok-border-subtle)] hover:bg-[var(--rok-danger)]/10 flex items-center justify-center text-[var(--rok-danger)] cursor-pointer"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </>
                )}
              </div>
            );
          })}
        </div>
      </div>

      {/* Clear Learned Habits Confirmation Modal */}
      <Modal
        open={clearHabitsConfirmOpen}
        onClose={() => !clearingHabits && setClearHabitsConfirmOpen(false)}
        closeDisabled={clearingHabits}
        title={bi('清空学习记录', 'Clear Learned Habits', lang)}
        maxWidthClass="max-w-sm"
        testId="confirm-clear-habits-modal"
      >
        <div className="p-4 space-y-4">
          <p className="text-sm text-[var(--rok-text-secondary)] m-0">
            {bi(
              '确定要清空 Host 上学到的常用说法与点选习惯吗？您的自定义常用语不会被删除。',
              'Clear learned phrases and tap history on your Host? Your custom quick phrases will be kept.',
              lang,
            )}
          </p>
          <div className="flex justify-end gap-2">
            <button
              type="button"
              data-testid="confirm-clear-habits-cancel-btn"
              disabled={clearingHabits}
              onClick={() => setClearHabitsConfirmOpen(false)}
              className="h-9 px-4 rounded-full bg-[var(--rok-bg-surface-2)] text-xs font-semibold cursor-pointer"
            >
              {bi('取消', 'Cancel', lang)}
            </button>
            <button
              type="button"
              data-testid="confirm-clear-habits-confirm-btn"
              disabled={clearingHabits}
              onClick={() => {
                setClearHabitsConfirmOpen(false);
                void handleClearHabits();
              }}
              className="h-9 px-4 rounded-full bg-[var(--rok-danger)] text-white text-xs font-semibold cursor-pointer"
            >
              {bi('确认清空', 'Clear Habits', lang)}
            </button>
          </div>
        </div>
      </Modal>
    </div>
  );
};

interface ProactiveDefaultsShape {
  enabled: boolean;
  mode: 'off' | 'task_only' | 'full';
  personaAdapt: boolean;
  proactiveCallEnabled: boolean;
  quietHours: { enabled: boolean; start: string; end: string };
  maxDailyPerBot: number;
  minIntervalMinutes: number;
}

interface ProactiveBotItem {
  agentId: string;
  name: string;
  persona?: { labelZh?: string; labelEn?: string };
  effective?: { mode?: string; proactiveCallEnabled?: boolean; maxDaily?: number };
  state?: { dailySentCount?: number; inQuietHours?: boolean; backedOff?: boolean };
}

const DEFAULT_UI_PROACTIVE: ProactiveDefaultsShape = {
  enabled: false,
  mode: 'full',
  personaAdapt: true,
  proactiveCallEnabled: false,
  quietHours: { enabled: true, start: '22:30', end: '08:00' },
  maxDailyPerBot: 3,
  minIntervalMinutes: 60,
};

function parseProactiveDefaults(res: Record<string, unknown> | null | undefined): ProactiveDefaultsShape {
  if (!res || typeof res !== 'object') return { ...DEFAULT_UI_PROACTIVE };
  const settingsObj =
    res.settings && typeof res.settings === 'object' ? (res.settings as Record<string, unknown>) : res;
  const raw =
    settingsObj.defaults && typeof settingsObj.defaults === 'object'
      ? (settingsObj.defaults as Record<string, unknown>)
      : settingsObj;
  const qh =
    raw.quietHours && typeof raw.quietHours === 'object'
      ? (raw.quietHours as Record<string, unknown>)
      : {};
  const modeVal = raw.mode === 'off' || raw.mode === 'task_only' || raw.mode === 'full' ? raw.mode : 'full';
  return {
    enabled: Boolean(raw.enabled),
    mode: modeVal,
    personaAdapt: typeof raw.personaAdapt === 'boolean' ? raw.personaAdapt : true,
    proactiveCallEnabled: raw.proactiveCallEnabled === true,
    quietHours: {
      enabled: typeof qh.enabled === 'boolean' ? qh.enabled : true,
      start: typeof qh.start === 'string' && qh.start ? qh.start : '22:30',
      end: typeof qh.end === 'string' && qh.end ? qh.end : '08:00',
    },
    maxDailyPerBot: typeof raw.maxDailyPerBot === 'number' ? raw.maxDailyPerBot : 3,
    minIntervalMinutes: typeof raw.minIntervalMinutes === 'number' ? raw.minIntervalMinutes : 60,
  };
}

function formatProactiveTime(ms: unknown): string {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return '';
  try {
    return new Date(n).toLocaleString([], {
      month: 'numeric',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
  } catch {
    return '';
  }
}

export const ProactiveSettingsPanel: React.FC = () => {
  const lang = useSessionStore((s) => s.lang);
  const pushToast = useUiStore((s) => s.pushToast);
  const [defaults, setDefaults] = useState<ProactiveDefaultsShape>(DEFAULT_UI_PROACTIVE);
  const [bots, setBots] = useState<ProactiveBotItem[]>([]);
  const [history, setHistory] = useState<Array<Record<string, unknown>>>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [triggeringId, setTriggeringId] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const loadSeqRef = useRef(0);

  const loadAll = () => {
    const seq = ++loadSeqRef.current;
    setLoading(true);
    setError(null);
    Promise.all([
      api.getProactiveSettings(),
      api.getProactiveHistory(20).catch(() => ({ items: [] })),
    ])
      .then(([res, hist]) => {
        if (!mountedRef.current || loadSeqRef.current !== seq) return;
        setDefaults(parseProactiveDefaults(res));
        const rawBots = (res as { bots?: unknown }).bots;
        setBots(Array.isArray(rawBots) ? (rawBots as ProactiveBotItem[]) : []);
        setHistory(Array.isArray(hist?.items) ? hist.items : []);
      })
      .catch((err) => {
        if (!mountedRef.current || loadSeqRef.current !== seq) return;
        setError(err instanceof Error ? err.message : bi('加载主动互动设置失败', 'Failed to load proactive settings', lang));
      })
      .finally(() => {
        if (!mountedRef.current || loadSeqRef.current !== seq) return;
        setLoading(false);
      });
  };

  useEffect(() => {
    mountedRef.current = true;
    loadAll();
    return () => {
      mountedRef.current = false;
      loadSeqRef.current += 1;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const patchDefaults = async (patch: Partial<ProactiveDefaultsShape>) => {
    const prev = defaults;
    const optimistic: ProactiveDefaultsShape = {
      ...defaults,
      ...patch,
      ...(patch.quietHours ? { quietHours: { ...defaults.quietHours, ...patch.quietHours } } : {}),
    };
    setDefaults(optimistic);
    setSaving(true);
    try {
      const res = await api.updateProactiveSettings({ defaults: patch });
      setDefaults(parseProactiveDefaults(res));
      const rawBots = (res as { bots?: unknown }).bots;
      if (Array.isArray(rawBots)) setBots(rawBots as ProactiveBotItem[]);
    } catch (err) {
      setDefaults(prev);
      pushToast(err instanceof Error ? err.message : bi('保存失败', 'Failed to save', lang), 'danger');
    } finally {
      setSaving(false);
    }
  };

  const handleTrigger = async (agentId: string, name: string) => {
    setTriggeringId(agentId);
    try {
      await api.triggerProactive(agentId);
      pushToast(bi(`已触发 ${name} 主动互动`, `Triggered proactive check-in for ${name}`, lang), 'success');
      const hist = await api.getProactiveHistory(20).catch(() => ({ items: [] }));
      if (Array.isArray(hist?.items)) setHistory(hist.items);
    } catch (err) {
      pushToast(err instanceof Error ? err.message : bi('触发失败', 'Trigger failed', lang), 'danger');
    } finally {
      setTriggeringId(null);
    }
  };

  if (loading) {
    return (
      <div data-testid="settings-panel-proactive" className="py-10 flex items-center justify-center text-xs text-[var(--rok-text-muted)]">
        {bi('加载主动互动设置…', 'Loading proactive settings…', lang)}
      </div>
    );
  }

  return (
    <div data-testid="settings-panel-proactive" className="space-y-4">
      {error && (
        <div className="p-3 rounded-[14px] bg-[var(--rok-danger)]/10 border border-[var(--rok-danger)]/25 text-xs text-[var(--rok-danger)] flex items-center justify-between gap-2">
          <span>{error}</span>
          <button
            type="button"
            onClick={loadAll}
            className="h-7 px-3 rounded-full bg-[var(--rok-bg-card)] text-[var(--rok-text-primary)] font-semibold cursor-pointer"
          >
            {bi('重试', 'Retry', lang)}
          </button>
        </div>
      )}

      {/* Master toggle + mode */}
      <div data-setting-item-id="proactive.enabled" className="p-4 rounded-[18px] bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)] space-y-4">
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="flex items-center gap-2 text-sm font-semibold text-[var(--rok-text-primary)]">
              <Sparkles className="w-4 h-4 text-[var(--rok-text-primary)] shrink-0" />
              <span>{bi('启用主动互动', 'Enable Proactive Interaction', lang)}</span>
            </div>
            <p className="text-xs text-[var(--rok-text-muted)] mt-1">
              {bi('允许 Bot 在合适时机主动总结进展、跟进任务或发起提醒。', 'Allows Bots to proactively check in, follow up on tasks, or summarize updates.', lang)}
            </p>
          </div>
          <RokBotSwitch
            testId="proactive-master-switch"
            checked={defaults.enabled}
            disabled={saving}
            onChange={(checked) => void patchDefaults({ enabled: checked })}
          />
        </div>

        <div className="pt-3 border-t border-[var(--rok-border-subtle)] flex items-center justify-between gap-3" data-setting-item-id="proactive.call">
          <div className="min-w-0">
            <div className="text-sm font-semibold text-[var(--rok-text-primary)]">
              {bi('允许 Bot 主动打电话', 'Allow Proactive Bot Calls', lang)}
            </div>
            <p className="text-xs text-[var(--rok-text-muted)] mt-0.5">
              {bi(
                '默认关闭。开启后，Bot 遇到紧急阻塞或重要确认时会发起语音来电并弹出电话弹窗。',
                'Off by default. When enabled, Bots can ring you with an incoming call popup for urgent updates or confirmations.',
                lang,
              )}
            </p>
          </div>
          <RokBotSwitch
            testId="proactive-call-switch"
            checked={defaults.proactiveCallEnabled}
            disabled={saving}
            onChange={(checked) => void patchDefaults({ proactiveCallEnabled: checked })}
          />
        </div>

        <div className="pt-3 border-t border-[var(--rok-border-subtle)] space-y-2">
          <div className="text-xs font-medium text-[var(--rok-text-secondary)]">
            {bi('默认主动模式', 'Default Mode', lang)}
          </div>
          <div className="inline-flex p-1 rounded-[12px] bg-[var(--rok-bg-surface-2)] gap-1">
            {(
              [
                { id: 'full', zh: '全量主动', en: 'Full' },
                { id: 'task_only', zh: '仅任务汇报', en: 'Tasks only' },
                { id: 'off', zh: '关闭', en: 'Off' },
              ] as const
            ).map((opt) => {
              const active = defaults.mode === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  data-testid={`proactive-mode-${opt.id}`}
                  disabled={saving}
                  onClick={() => void patchDefaults({ mode: opt.id })}
                  className={`h-7 px-3 rounded-[9px] text-xs font-medium cursor-pointer transition ${
                    active
                      ? 'bg-[var(--rok-bg-card)] text-[var(--rok-text-primary)] shadow-xs'
                      : 'text-[var(--rok-text-muted)] hover:text-[var(--rok-text-primary)]'
                  }`}
                >
                  {bi(opt.zh, opt.en, lang)}
                </button>
              );
            })}
          </div>
        </div>
      </div>

      {/* Quiet hours & frequency */}
      <div className="p-4 rounded-[18px] bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)] space-y-3.5">
        <div className="flex items-center justify-between gap-2" data-setting-item-id="proactive.quiet-hours">
          <div>
            <div className="text-sm font-semibold">{bi('免打扰时段', 'Quiet Hours', lang)}</div>
            <div className="text-xs text-[var(--rok-text-muted)] mt-0.5">
              {bi('此时间段内暂停主动消息推送', 'Pause proactive outreach during these hours', lang)}
            </div>
          </div>
          <RokBotSwitch
            testId="proactive-quiet-hours-switch"
            checked={defaults.quietHours.enabled}
            disabled={saving}
            onChange={(checked) =>
              void patchDefaults({ quietHours: { ...defaults.quietHours, enabled: checked } })
            }
          />
        </div>

        {defaults.quietHours.enabled && (
          <div className="flex items-center gap-2 text-xs">
            <RokBotTimePicker
              value={defaults.quietHours.start}
              onChange={(val) =>
                void patchDefaults({ quietHours: { ...defaults.quietHours, start: val } })
              }
            />
            <span className="text-[var(--rok-text-muted)]">—</span>
            <RokBotTimePicker
              value={defaults.quietHours.end}
              onChange={(val) =>
                void patchDefaults({ quietHours: { ...defaults.quietHours, end: val } })
              }
            />
          </div>
        )}

        <div className="pt-3 border-t border-[var(--rok-border-subtle)] grid grid-cols-1 sm:grid-cols-2 gap-3" data-setting-item-id="proactive.frequency">
          <label className="space-y-1 text-xs">
            <span className="text-[var(--rok-text-secondary)] font-medium block">
              {bi('每个 Bot 每日上限（条）', 'Max daily per Bot', lang)}
            </span>
            <input
              type="number"
              min={0}
              max={50}
              value={defaults.maxDailyPerBot}
              onChange={(e) =>
                void patchDefaults({ maxDailyPerBot: Math.max(0, Number(e.target.value) || 0) })
              }
              className="w-full h-8 px-2.5 rounded-[10px] bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-primary)] font-mono outline-none"
            />
          </label>
          <label className="space-y-1 text-xs">
            <span className="text-[var(--rok-text-secondary)] font-medium block">
              {bi('最小冷却间隔（分钟）', 'Min cooldown (minutes)', lang)}
            </span>
            <input
              type="number"
              min={1}
              max={1440}
              value={defaults.minIntervalMinutes}
              onChange={(e) =>
                void patchDefaults({ minIntervalMinutes: Math.max(1, Number(e.target.value) || 1) })
              }
              className="w-full h-8 px-2.5 rounded-[10px] bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-primary)] font-mono outline-none"
            />
          </label>
        </div>
      </div>

      {/* Per-bot proactive status */}
      {bots.length > 0 && (
        <div className="p-4 rounded-[18px] bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)] space-y-2.5">
          <div className="text-xs font-semibold text-[var(--rok-text-muted)] uppercase tracking-wide">
            {bi('各 Bot 状态', 'Bot Status', lang)}
          </div>
          <div className="divide-y divide-[var(--rok-border-subtle)]">
            {bots.map((bot) => (
              <div key={bot.agentId} className="py-2.5 first:pt-0 last:pb-0 flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="text-[13.5px] font-medium truncate">{bot.name}</span>
                    {bot.persona?.labelZh && (
                      <span className="px-2 py-0.5 rounded-full bg-[var(--rok-bg-surface-2)] text-[10.5px] text-[var(--rok-text-secondary)] shrink-0">
                  {bi(bot.persona.labelZh, bot.persona.labelEn || bot.persona.labelZh, lang)}
                      </span>
                    )}
                  </div>
                  <div className="text-[11.5px] text-[var(--rok-text-muted)] mt-0.5 tabular-nums">
                    {bi(
                      `今日已发 ${bot.state?.dailySentCount ?? 0} / ${bot.effective?.maxDaily ?? defaults.maxDailyPerBot} · 模式：${bot.effective?.mode === 'full' ? '全量' : bot.effective?.mode === 'task_only' ? '仅任务' : '关闭'}`,
                      `Sent today ${bot.state?.dailySentCount ?? 0} / ${bot.effective?.maxDaily ?? defaults.maxDailyPerBot} · Mode: ${bot.effective?.mode ?? 'off'}`,
                      lang,
                    )}
                  </div>
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  <button
                    type="button"
                    data-testid={`proactive-call-test-${bot.agentId}`}
                    onClick={() => {
                      void api
                        .triggerProactiveCall(bot.agentId, {
                          test: true,
                          reason: bi(
                            `${bot.name} 正在向你发起测试通话`,
                            `${bot.name} is placing a test call`,
                            lang,
                          ),
                        })
                        .then(() =>
                          pushToast(bi(`已发起 ${bot.name} 测试来电`, `Started test call from ${bot.name}`, lang), 'success'),
                        )
                        .catch((err) =>
                          pushToast(err instanceof Error ? err.message : bi('发起测试来电失败', 'Test call failed', lang), 'danger'),
                        );
                    }}
                    className="h-7 px-3 rounded-full border border-[var(--rok-border)] bg-[var(--rok-bg-surface-2)] hover:bg-[var(--rok-ripple)] text-[11.5px] font-medium cursor-pointer shrink-0"
                  >
                    {bi('测试来电', 'Test Call', lang)}
                  </button>
                  <button
                    type="button"
                    data-testid={`proactive-trigger-${bot.agentId}`}
                    disabled={triggeringId === bot.agentId}
                    onClick={() => void handleTrigger(bot.agentId, bot.name)}
                    className="h-7 px-3 rounded-full border border-[var(--rok-border)] bg-[var(--rok-bg-surface-2)] hover:bg-[var(--rok-ripple)] text-[11.5px] font-medium cursor-pointer shrink-0 disabled:opacity-50"
                  >
                    {triggeringId === bot.agentId ? bi('触发中…', 'Running…', lang) : bi('立即测试', 'Test', lang)}
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Structured trigger history (no raw JSON dump) */}
      <div className="p-4 rounded-[18px] bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)] space-y-2.5">
        <div className="flex items-center justify-between">
          <div className="text-xs font-semibold text-[var(--rok-text-muted)] uppercase tracking-wide">
            {bi('最近触发记录', 'Recent History', lang)}
          </div>
          <button
            type="button"
            onClick={loadAll}
            className="text-[11.5px] text-[var(--rok-text-secondary)] hover:text-[var(--rok-text-primary)] cursor-pointer"
          >
            {bi('刷新', 'Refresh', lang)}
          </button>
        </div>
        {history.length === 0 ? (
          <div className="text-xs text-[var(--rok-text-muted)] py-2">
            {bi('暂无记录', 'No proactive triggers yet', lang)}
          </div>
        ) : (
          <div className="divide-y divide-[var(--rok-border-subtle)]">
            {history.map((item, idx) => {
              const botName = String(item.botName || item.agentId || 'Bot');
              const decision = String(item.decision || 'sent');
              const trigger = String(item.trigger || 'auto');
              const preview = String(item.preview || item.message || item.summary || '');
              const ts = formatProactiveTime(item.atMs ?? item.createdAtMs);
              const sentOk = decision === 'sent';
              return (
                <div key={idx} className="py-2.5 first:pt-0 last:pb-0 space-y-1">
                  <div className="flex items-center justify-between gap-2 text-xs">
                    <div className="flex items-center gap-1.5 min-w-0">
                      <span className="font-semibold text-[var(--rok-text-primary)] truncate">{botName}</span>
                      <span className="px-1.5 py-0.5 rounded-full bg-[var(--rok-bg-surface-2)] text-[10.5px] text-[var(--rok-text-secondary)] shrink-0">
                        {trigger === 'manual' ? bi('手动测试', 'Manual', lang) : trigger}
                      </span>
                      <span
                        className={`px-1.5 py-0.5 rounded-full text-[10.5px] font-medium shrink-0 ${
                          sentOk
                            ? 'bg-[var(--rok-accent)] text-[var(--rok-accent-text)]'
                            : 'bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-muted)]'
                        }`}
                      >
                        {sentOk ? bi('已发送', 'Sent', lang) : decision}
                      </span>
                    </div>
                    {ts && <span className="text-[11px] text-[var(--rok-text-muted)] tabular-nums shrink-0">{ts}</span>}
                  </div>
                  {preview && (
                    <div className="text-[12.5px] text-[var(--rok-text-secondary)] leading-snug break-words">
                      {preview}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
};

export const NativeComputerControlSettingsPanel: React.FC = () => {
  const lang = useSessionStore((s) => s.lang);
  const cuaStatus = useUiStore((s) => s.cuaStatus);
  const setCuaStatus = useUiStore((s) => s.setCuaStatus);
  const cuaIndicatorEnabled = useUiStore((s) => s.cuaIndicatorEnabled);
  const setCuaIndicatorEnabled = useUiStore((s) => s.setCuaIndicatorEnabled);
  const cuaEmergencyStopShortcut = useUiStore((s) => s.cuaEmergencyStopShortcut);
  const setCuaEmergencyStopShortcut = useUiStore((s) => s.setCuaEmergencyStopShortcut);
  const spotlightShortcut = useUiStore((s) => s.spotlightShortcut);
  const openLightbox = useUiStore((s) => s.openLightbox);
  const pushToast = useUiStore((s) => s.pushToast);
  const bridge = getDesktopBridge();
  const isMac =
    bridge?.platform === 'darwin' ||
    (typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/i.test(navigator.userAgent || ''));

  const [computers, setComputers] = useState<ComputerNodeInfo[]>([]);
  const [selectedDisplayId, setSelectedDisplayId] = useState<string>('');
  const [cuaBusy, setCuaBusy] = useState(false);
  const [cuaShortcutBusy, setCuaShortcutBusy] = useState(false);
  const [cuaShortcutError, setCuaShortcutError] = useState<string | null>(null);
  const [cuaBusyId, setCuaBusyId] = useState<string | null>(null);
  const [shotDataUrl, setShotDataUrl] = useState<string | null>(null);
  const [remoteShots, setRemoteShots] = useState<Record<string, ComputerShotPreview>>({});
  const [uiTreePreview, setUiTreePreview] = useState<string | null>(null);
  const [actionLogOpen, setActionLogOpen] = useState(false);
  const [actionLogLoading, setActionLogLoading] = useState(false);
  const [actionLog, setActionLog] = useState<CuaActionLogEntry[]>([]);

  const loadActionLog = async () => {
    if (!bridge?.cua?.actionLog) return;
    setActionLogLoading(true);
    try {
      const entries = await bridge.cua.actionLog();
      setActionLog(Array.isArray(entries) ? [...entries].reverse() : []);
    } catch {
      // ignore
    } finally {
      setActionLogLoading(false);
    }
  };

  useEffect(() => {
    let cancelled = false;
    if (bridge?.cua?.status) {
      void bridge.cua.status().then((st) => {
        if (!cancelled) setCuaStatus(st);
      }).catch(() => undefined);
    }
    if (bridge?.cua?.getEmergencyStopShortcut) {
      void bridge.cua
        .getEmergencyStopShortcut()
        .then((st) => {
          if (cancelled) return;
          if (typeof st?.shortcut === 'string') {
            setCuaEmergencyStopShortcut(st.shortcut);
          }
          setCuaShortcutError(st?.error ?? null);
        })
        .catch(() => undefined);
    }
    const unsubShortcut = bridge?.cua?.onEmergencyStopShortcutChanged?.((st) => {
      if (cancelled) return;
      if (typeof st?.shortcut === 'string') {
        setCuaEmergencyStopShortcut(st.shortcut);
      }
      setCuaShortcutError(st?.error ?? null);
    });
    if (!bridge?.cua) {
      void api
        .getComputers()
        .then((r) => {
          if (!cancelled) setComputers(r.computers ?? []);
        })
        .catch(() => undefined);
    }
    return () => {
      cancelled = true;
      unsubShortcut?.();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const cuaStopDisplay = cuaEmergencyStopShortcut.trim()
    ? formatShortcutDisplay(cuaEmergencyStopShortcut, lang, isMac)
    : '';

  const handleUpdateCuaEmergencyStopShortcut = (nextShortcut: string) => {
    const cuaApi = bridge?.cua;
    if (!cuaApi?.setEmergencyStopShortcut) return;
    setCuaShortcutBusy(true);
    void cuaApi
      .setEmergencyStopShortcut(nextShortcut)
      .then((res) => {
        if (typeof res?.shortcut === 'string') {
          setCuaEmergencyStopShortcut(res.shortcut);
        }
        setCuaShortcutError(res?.error ?? null);
        if (res?.error) {
          pushToast(res.error, 'warning');
        } else if (!res?.shortcut) {
          pushToast(
            bi('CUA 急停快捷键已清空（暂未配置）', 'CUA emergency stop shortcut cleared (Not set)', lang),
            'success',
          );
        } else {
          const display = formatShortcutDisplay(res.shortcut, lang, isMac);
          pushToast(
            bi(`CUA 急停快捷键已更新为 ${display}`, `CUA emergency stop shortcut updated to ${display}`, lang),
            'success',
          );
        }
      })
      .catch((err) => pushToast(err instanceof Error ? err.message : String(err), 'danger'))
      .finally(() => setCuaShortcutBusy(false));
  };

  const handleTestScreenshot = async () => {
    if (!bridge?.cua?.screenshot) return;
    setCuaBusy(true);
    try {
      const res = await bridge.cua.screenshot(selectedDisplayId ? { displayId: selectedDisplayId } : undefined);
      const b64 = typeof res.screenshotBase64 === 'string' ? res.screenshotBase64 : '';
      const dataUrl =
        typeof res.dataUrl === 'string' && res.dataUrl
          ? res.dataUrl
          : b64
            ? `data:${typeof res.mimeType === 'string' ? res.mimeType : 'image/png'};base64,${b64}`
            : null;
      if (dataUrl) {
        setShotDataUrl(dataUrl);
        pushToast(bi('截屏测试成功', 'Screenshot captured', lang), 'success');
      }
    } catch (err) {
      pushToast(err instanceof Error ? err.message : bi('截屏测试失败', 'Screenshot failed', lang), 'danger');
    } finally {
      setCuaBusy(false);
    }
  };

  const handleInspectUiTree = async () => {
    if (!bridge?.cua?.uiTree) return;
    setCuaBusy(true);
    try {
      const res = await bridge.cua.uiTree({ maxDepth: 3, maxNodes: 40 });
      setUiTreePreview(JSON.stringify(res, null, 2));
    } catch (err) {
      pushToast(err instanceof Error ? err.message : bi('获取 UI 树失败', 'Failed to inspect UI tree', lang), 'danger');
    } finally {
      setCuaBusy(false);
    }
  };

  const handleRemoteStopComputer = async (computerId: string) => {
    setCuaBusyId(computerId);
    try {
      await api.emergencyStopComputer(computerId, 'settings-panel');
      pushToast(bi('已发送急停指令', 'Emergency stop sent', lang), 'warning');
      const r = await api.getComputers().catch(() => null);
      if (r) setComputers(r.computers ?? []);
    } catch (err) {
      pushToast(err instanceof Error ? err.message : bi('急停失败', 'Emergency stop failed', lang), 'danger');
    } finally {
      setCuaBusyId(null);
    }
  };

  const handleCaptureComputerScreenshot = async (computerId: string) => {
    setCuaBusyId(computerId);
    try {
      const res = await api.sendComputerCuaCommand(computerId, 'computer_observe', {
        format: 'jpeg',
        quality: 80,
      });
      const shot = extractComputerScreenshot(res, bi('截屏失败', 'Screenshot failed', lang));
      if (!shot) {
        pushToast(bi('未返回屏幕截图', 'No screenshot returned', lang), 'warning');
        return;
      }
      setRemoteShots((prev) => ({ ...prev, [computerId]: shot }));
      pushToast(bi('已获取屏幕截图', 'Screenshot captured', lang), 'success');
    } catch (err) {
      pushToast(err instanceof Error ? err.message : bi('截屏失败', 'Screenshot failed', lang), 'danger');
    } finally {
      setCuaBusyId(null);
    }
  };

  const remoteDesktops = computers.filter(
    (c) => c.connected && c.id !== 'boxd-primary' && !c.id.startsWith('boxd'),
  );

  return (
    <div data-testid="settings-panel-computer-control" className="space-y-5">
      {/* 1. 概览与急停 (Always-on Native CUA v2, no master toggle) */}
      <section className="space-y-2" data-setting-item-id="computer-control.overview">
        <div className="text-[12px] font-medium text-[var(--rok-text-muted)]">
          {bi('状态与急停', 'Status & Emergency Stop', lang)}
        </div>
        <div
          data-testid="computer-control-status-card"
          className="p-4 rounded-[16px] bg-[var(--rok-bg-paper)] border border-[var(--rok-border-subtle)] space-y-3"
        >
          <div className="flex items-start justify-between gap-3 flex-wrap">
            <div className="min-w-0 flex-1 space-y-1">
              <div className="flex items-center gap-2 flex-wrap">
                <span className="text-[13.5px] font-semibold text-[var(--rok-text-primary)]">
                  {bi('桌面视觉与键鼠控制 (Native CUA v2)', 'Desktop Vision & Input Control (Native CUA v2)', lang)}
                </span>
                {cuaStatus?.engine && (
                  <span className="text-[10.5px] px-2 py-0.5 rounded-full bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-secondary)] font-mono">
                    {cuaStatus.engine}
                  </span>
                )}
                {cuaStatus?.emergencyStopped ? (
                  <span
                    data-testid="computer-control-always-on-badge"
                    className="text-[10.5px] px-2 py-0.5 rounded-full bg-rose-500/15 text-rose-500 font-semibold"
                  >
                    {bi('已急停', 'Emergency Stopped', lang)}
                  </span>
                ) : (
                  <span
                    data-testid="computer-control-always-on-badge"
                    className="text-[10.5px] px-2 py-0.5 rounded-full bg-emerald-500/12 text-emerald-600 dark:text-emerald-400 font-semibold"
                  >
                    {bi('默认已开启', 'Enabled by default', lang)}
                  </span>
                )}
              </div>
              <div className="text-[12px] text-[var(--rok-text-muted)]">
                {cuaStopDisplay
                  ? bi(
                      `已内化为核心能力并默认开启，支持 computer_observe / zoom / act（批量动作与 0–999 归一化坐标）、AX 无障碍树与 ${cuaStopDisplay} 一键急停。`,
                      `Built-in core capability enabled by default with computer_observe / zoom / act, AX tree & ${cuaStopDisplay} emergency stop.`,
                      lang,
                    )
                  : bi(
                      '已内化为核心能力并默认开启，支持 computer_observe / zoom / act（批量动作与 0–999 归一化坐标）与 AX 无障碍树（全局急停快捷键暂未配置）。',
                      'Built-in core capability enabled by default with computer_observe / zoom / act and AX tree (global emergency stop shortcut not set).',
                      lang,
                    )}
              </div>
            </div>

            {bridge?.cua && cuaStatus && (
              cuaStatus.emergencyStopped ? (
                <button
                  type="button"
                  data-testid="computer-control-reset-stop-btn"
                  onClick={() => void bridge.cua?.resetEmergencyStop().then(setCuaStatus)}
                  className="h-8 px-3.5 rounded-full bg-emerald-500 text-white text-[12px] font-semibold cursor-pointer shrink-0"
                >
                  {bi('恢复控制', 'Resume Control', lang)}
                </button>
              ) : (
                <button
                  type="button"
                  data-testid="computer-control-stop-btn"
                  onClick={() => void bridge.cua?.emergencyStop('settings').then(setCuaStatus)}
                  className="h-8 px-3.5 rounded-full bg-rose-500/15 text-rose-600 dark:text-rose-400 hover:bg-rose-500/25 text-[12px] font-semibold inline-flex items-center gap-1.5 cursor-pointer shrink-0"
                >
                  <AlertOctagon className="w-3.5 h-3.5" />
                  <span>{bi('急停本机', 'Stop Local', lang)}</span>
                </button>
              )
            )}
          </div>

          {bridge?.cua && (
            <div
              data-testid="cua-emergency-stop-shortcut-row"
              data-setting-item-id="computer-control.emergency-stop-shortcut"
              className="pt-3 border-t border-[var(--rok-border-subtle)] flex items-center justify-between gap-3 flex-wrap"
            >
              <div className="min-w-0 flex-1">
                <div className="text-[13px] font-medium text-[var(--rok-text-primary)]">
                  {bi('全局急停快捷键', 'Emergency Stop Global Shortcut', lang)}
                </div>
                <div className="text-[12px] text-[var(--rok-text-muted)] mt-0.5">
                  {cuaStopDisplay
                    ? bi(
                        `在任意应用中按下 ${cuaStopDisplay} 一键急停本机 CUA 操控（可修改或清空以避开系统快捷键冲突）`,
                        `Press ${cuaStopDisplay} from any app to halt local CUA control (edit or clear to avoid OS shortcut conflicts)`,
                        lang,
                      )
                    : bi(
                        '当前未配置全局急停快捷键；仍可通过上方「急停本机」按钮或系统托盘菜单停止',
                        'No global emergency stop shortcut configured; you can still stop via the Stop Local button above or the tray menu',
                        lang,
                      )}
                </div>
                {cuaShortcutError && (
                  <div
                    data-testid="cua-emergency-stop-shortcut-error"
                    className="text-[11.5px] text-amber-600 dark:text-amber-400 mt-1"
                  >
                    {cuaShortcutError}
                  </div>
                )}
              </div>
              <ShortcutRecorder
                testId="cua-emergency-stop-shortcut-recorder"
                value={cuaEmergencyStopShortcut}
                defaultValue={DEFAULT_CUA_EMERGENCY_STOP_SHORTCUT}
                disabled={cuaShortcutBusy || !bridge.cua.setEmergencyStopShortcut}
                lang={lang}
                isMac={isMac}
                conflictingAccelerators={[
                  ...(spotlightShortcut.trim()
                    ? [{ accelerator: spotlightShortcut, label: bi('全局快问快捷键', 'Quick Ask Global Shortcut', lang) }]
                    : []),
                  ...getBuiltinAppShortcutConflicts(lang),
                ]}
                onChange={handleUpdateCuaEmergencyStopShortcut}
              />
            </div>
          )}
        </div>
      </section>

      {/* 2. 展示配置 */}
      <section className="space-y-2" data-setting-item-id="computer-control.cua-indicator">
        <div className="text-[12px] font-medium text-[var(--rok-text-muted)]">
          {bi('展示配置', 'Indicator Display', lang)}
        </div>
        <div className="p-4 rounded-[16px] bg-[var(--rok-bg-paper)] border border-[var(--rok-border-subtle)] flex items-center justify-between gap-4">
          <div className="min-w-0 space-y-0.5">
            <div className="text-[13.5px] font-medium text-[var(--rok-text-primary)]">
              {bi('显示 CUA 运行状态提示', 'Show CUA running indicator', lang)}
            </div>
            <div className="text-[12px] text-[var(--rok-text-muted)]">
              {cuaStopDisplay
                ? bi(
                    `仅在长耗时 CUA 任务（≥ 3 秒）期间于底部悬浮条和当前 Bot 胶囊右侧展示；关闭后仅隐藏展示，不影响执行与 ${cuaStopDisplay} 急停`,
                    `Shown only during long-running CUA tasks (≥ 3s) in the bottom floating bar and active Bot header; hiding does not pause execution or ${cuaStopDisplay} stop`,
                    lang,
                  )
                : bi(
                    '仅在长耗时 CUA 任务（≥ 3 秒）期间于底部悬浮条和当前 Bot 胶囊右侧展示；关闭后仅隐藏展示，不影响执行',
                    'Shown only during long-running CUA tasks (≥ 3s) in the bottom floating bar and active Bot header; hiding does not pause execution',
                    lang,
                  )}
            </div>
          </div>
          <RokBotSwitch
            testId="computer-control-cua-indicator-switch"
            checked={cuaIndicatorEnabled}
            onChange={(checked) => {
              setCuaIndicatorEnabled(checked);
              void bridge?.app?.setCuaIndicatorEnabled?.(checked).catch(() => undefined);
            }}
          />
        </div>
      </section>

      {/* 3. 系统权限 (Desktop) */}
      {bridge?.cua && cuaStatus && (
        <section className="space-y-2" data-setting-item-id="computer-control.permissions">
          <div className="text-[12px] font-medium text-[var(--rok-text-muted)]">
            {bi('系统权限', 'System Permissions', lang)}
          </div>
          <div className="rounded-[16px] bg-[var(--rok-bg-paper)] border border-[var(--rok-border-subtle)] divide-y divide-[var(--rok-border-subtle)] overflow-hidden">
            <div className="p-4 flex items-center justify-between gap-3">
              <div className="flex items-center gap-2.5 min-w-0">
                <ShieldCheck className="w-4 h-4 text-[var(--rok-text-secondary)] shrink-0" />
                <div className="min-w-0">
                  <div className="text-[13.5px] font-medium text-[var(--rok-text-primary)]">
                    {bi('屏幕录制', 'Screen Recording', lang)}
                  </div>
                  <div className="text-[12px] text-[var(--rok-text-muted)]">
                    {bi('用于截图观测与视觉理解当前桌面内容', 'Required for screenshot observation and visual grounding', lang)}
                  </div>
                </div>
              </div>
              <button
                type="button"
                onClick={() => void bridge.cua?.openPermissionSettings('screenRecording')}
                className={`h-7 px-3 rounded-full text-[11.5px] font-semibold cursor-pointer border shrink-0 ${
                  cuaStatus.permissions.screenRecording === 'granted'
                    ? 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border-emerald-500/25'
                    : 'bg-amber-500/10 text-amber-600 dark:text-amber-400 border-amber-500/25'
                }`}
              >
                {cuaStatus.permissions.screenRecording}
              </button>
            </div>

            <div className="p-4 flex items-center justify-between gap-3">
              <div className="flex items-center gap-2.5 min-w-0">
                <Shield className="w-4 h-4 text-[var(--rok-text-secondary)] shrink-0" />
                <div className="min-w-0">
                  <div className="text-[13.5px] font-medium text-[var(--rok-text-primary)]">
                    {bi('辅助功能', 'Accessibility', lang)}
                  </div>
                  <div className="text-[12px] text-[var(--rok-text-muted)]">
                    {bi('用于读取 AX 无障碍元素树与执行键鼠操控', 'Required for AX UI tree inspection and pointer/keyboard control', lang)}
                  </div>
                </div>
              </div>
              <button
                type="button"
                onClick={() => void bridge.cua?.openPermissionSettings('accessibility')}
                className={`h-7 px-3 rounded-full text-[11.5px] font-semibold cursor-pointer border shrink-0 ${
                  cuaStatus.permissions.accessibility === 'granted'
                    ? 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border-emerald-500/25'
                    : 'bg-amber-500/10 text-amber-600 dark:text-amber-400 border-amber-500/25'
                }`}
              >
                {cuaStatus.permissions.accessibility}
              </button>
            </div>
          </div>
        </section>
      )}

      {/* 4. 显示器与自检诊断 (Desktop) */}
      {bridge?.cua && (
        <section className="space-y-2" data-setting-item-id="computer-control.diagnostics">
          <div className="text-[12px] font-medium text-[var(--rok-text-muted)]">
            {bi('显示器与自检诊断', 'Displays & Diagnostics', lang)}
          </div>
          <div className="p-4 rounded-[16px] bg-[var(--rok-bg-paper)] border border-[var(--rok-border-subtle)] space-y-3">
            {(cuaStatus?.displays?.length ?? 0) > 0 && (
              <div className="flex items-center justify-between gap-3 flex-wrap">
                <label
                  htmlFor="computer-control-display-select"
                  className="text-[13px] font-medium text-[var(--rok-text-primary)] shrink-0"
                >
                  {bi('目标显示器', 'Target Display', lang)} ({cuaStatus!.displays.length})
                </label>
                <RokBotSelect
                  id="computer-control-display-select"
                  size="sm"
                  testId="computer-control-display-select"
                  value={selectedDisplayId}
                  options={[
                    { value: '', label: bi('默认主显示器', 'Primary display (auto)', lang) },
                    ...cuaStatus!.displays.map((d, idx) => ({
                      value: d.id,
                      label: `${d.name || `${bi('显示器', 'Display', lang)} ${idx + 1}`} · ${d.width}×${d.height}${d.isPrimary ? ` (${bi('主屏', 'Primary', lang)})` : ''}`,
                    })),
                  ]}
                  onChange={(val) => setSelectedDisplayId(val)}
                  className="max-w-[280px]"
                />
              </div>
            )}

            <div className="flex items-center gap-2 flex-wrap">
              <button
                type="button"
                data-testid="computer-control-test-screenshot-btn"
                disabled={cuaBusy}
                onClick={() => void handleTestScreenshot()}
                className="h-8 px-3.5 rounded-full bg-[var(--rok-bg-card)] border border-[var(--rok-border)] hover:bg-[var(--rok-bg-surface-2)] text-[12px] font-semibold inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
              >
                <Camera className="w-3.5 h-3.5" />
                <span>{bi('测试截屏', 'Test Screenshot', lang)}</span>
              </button>
              <button
                type="button"
                data-testid="computer-control-ui-tree-btn"
                disabled={cuaBusy}
                onClick={() => void handleInspectUiTree()}
                className="h-8 px-3.5 rounded-full bg-[var(--rok-bg-card)] border border-[var(--rok-border)] hover:bg-[var(--rok-bg-surface-2)] text-[12px] font-semibold inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
              >
                <TreePine className="w-3.5 h-3.5" />
                <span>{bi('检查 UI 树', 'Inspect UI Tree', lang)}</span>
              </button>
            </div>

            {shotDataUrl && (
              <button
                type="button"
                onClick={() => openLightbox([{ id: 'cua-shot', src: shotDataUrl, name: 'cua-screenshot.png' }], 0)}
                className="block rounded-[12px] overflow-hidden border border-[var(--rok-border)] cursor-zoom-in"
              >
                <img src={shotDataUrl} alt="CUA test screenshot" className="max-h-48 object-contain" />
              </button>
            )}
            {uiTreePreview && (
              <pre className="p-2.5 rounded-[12px] bg-[var(--rok-bg-code-block)] text-[11.5px] font-mono max-h-40 overflow-auto m-0">
                {uiTreePreview}
              </pre>
            )}
          </div>
        </section>
      )}

      {/* 5. 最近 CUA 操作日志 (Desktop) */}
      {bridge?.cua && (
        <section className="space-y-2" data-setting-item-id="computer-control.action-log">
          <div className="text-[12px] font-medium text-[var(--rok-text-muted)]">
            {bi('操作记录', 'Action History', lang)}
          </div>
          <div
            data-testid="computer-control-action-log"
            className="p-4 rounded-[16px] bg-[var(--rok-bg-paper)] border border-[var(--rok-border-subtle)] space-y-2"
          >
            <div className="flex items-center justify-between gap-2">
              <button
                type="button"
                data-testid="computer-control-action-log-toggle"
                onClick={() => {
                  const next = !actionLogOpen;
                  setActionLogOpen(next);
                  if (next) void loadActionLog();
                }}
                className="flex items-center gap-1.5 text-[13px] font-medium text-[var(--rok-text-primary)] cursor-pointer"
              >
                <History className="w-4 h-4 text-[var(--rok-text-secondary)]" />
                <span>
                  {bi('最近 CUA 操作日志', 'Recent CUA Action Log', lang)} (
                  {actionLog.length || cuaStatus?.actionLogCount || 0})
                </span>
                <ChevronDown
                  className={`w-3.5 h-3.5 transition-transform duration-200 ${
                    actionLogOpen ? '' : '-rotate-90'
                  }`}
                />
              </button>
              {actionLogOpen && (
                <button
                  type="button"
                  data-testid="computer-control-action-log-refresh"
                  disabled={actionLogLoading}
                  onClick={() => void loadActionLog()}
                  className="h-7 px-2.5 rounded-full bg-[var(--rok-bg-surface-2)] text-[11.5px] font-medium inline-flex items-center gap-1 cursor-pointer disabled:opacity-50"
                >
                  <RefreshCw className={`w-3 h-3 ${actionLogLoading ? 'animate-spin' : ''}`} />
                  <span>{bi('刷新', 'Refresh', lang)}</span>
                </button>
              )}
            </div>

            {actionLogOpen && (
              <div className="rounded-[12px] border border-[var(--rok-border-subtle)] bg-[var(--rok-bg-card)] max-h-48 overflow-y-auto divide-y divide-[var(--rok-border-subtle)] text-[11.5px]">
                {actionLog.length === 0 ? (
                  <div className="py-4 text-center text-[var(--rok-text-muted)]">
                    {bi('暂无 CUA 操作记录', 'No CUA actions recorded yet', lang)}
                  </div>
                ) : (
                  actionLog.map((entry) => (
                    <div key={entry.id} className="px-3 py-2 flex items-center justify-between gap-2">
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          <span
                            className={`px-1.5 py-0 rounded text-[10px] font-bold uppercase ${
                              entry.ok
                                ? 'bg-[var(--rok-success)]/15 text-[var(--rok-success)]'
                                : 'bg-[var(--rok-danger)]/15 text-[var(--rok-danger)]'
                            }`}
                          >
                            {entry.ok ? 'OK' : 'ERR'}
                          </span>
                          <span className="font-mono font-semibold truncate">{entry.action}</span>
                        </div>
                        {entry.summary && (
                          <div className="text-[var(--rok-text-muted)] truncate mt-0.5">{entry.summary}</div>
                        )}
                      </div>
                      <span className="font-mono text-[10.5px] text-[var(--rok-text-muted)] shrink-0">
                        {entry.durationMs}ms
                      </span>
                    </div>
                  ))
                )}
              </div>
            )}
          </div>
        </section>
      )}

      {/* 6. 远程已连接桌面控制 (Web) */}
      {!bridge?.cua && (
        <section className="space-y-2">
          <div className="text-[12px] font-medium text-[var(--rok-text-muted)]">
            {bi('远程桌面控制节点', 'Connected Desktop Nodes', lang)}
          </div>
          <div className="rounded-[16px] bg-[var(--rok-bg-paper)] border border-[var(--rok-border-subtle)] divide-y divide-[var(--rok-border-subtle)] overflow-hidden">
            {remoteDesktops.length === 0 ? (
              <div className="p-4 text-[12.5px] text-[var(--rok-text-muted)]">
                {bi(
                  '当前暂无在线桌面端连接。在桌面端登录后，可在此截屏或急停对应设备。',
                  'No desktop clients connected. Sign in on RokBot Desktop to capture screenshots or stop it from here.',
                  lang,
                )}
              </div>
            ) : (
              remoteDesktops.map((c) => {
                const shot = remoteShots[c.id];
                return (
                  <div key={c.id} className="p-4">
                    <div className="flex items-center justify-between gap-3">
                      <div className="min-w-0">
                        <div className="text-[13.5px] font-medium truncate">{c.label}</div>
                        <div className="text-[12px] text-[var(--rok-text-muted)] truncate">
                          {[c.platform, c.arch, c.hostname].filter(Boolean).join(' · ')}
                        </div>
                      </div>
                      <div className="flex items-center gap-2 shrink-0">
                        <button
                          type="button"
                          data-testid={`remote-cua-screenshot-btn-${c.id}`}
                          title={bi('截取该电脑当前屏幕画面', 'Capture current screen of this computer', lang)}
                          disabled={cuaBusyId === c.id}
                          onClick={() => void handleCaptureComputerScreenshot(c.id)}
                          className="h-7 px-3 rounded-full border border-[var(--rok-border)] bg-[var(--rok-bg-card)] hover:bg-[var(--rok-bg-surface-2)] text-[11.5px] font-medium inline-flex items-center gap-1 cursor-pointer disabled:opacity-40"
                        >
                          {cuaBusyId === c.id ? (
                            <Loader2 className="w-3 h-3 animate-spin" />
                          ) : (
                            <Camera className="w-3 h-3" />
                          )}
                          <span>{bi('截屏', 'Screenshot', lang)}</span>
                        </button>
                        <button
                          type="button"
                          disabled={cuaBusyId === c.id}
                          onClick={() => void handleRemoteStopComputer(c.id)}
                          className="h-7 px-3 rounded-full bg-rose-500/12 text-rose-600 dark:text-rose-400 hover:bg-rose-500/20 text-[11.5px] font-semibold cursor-pointer disabled:opacity-40"
                        >
                          {bi('急停', 'Stop', lang)}
                        </button>
                      </div>
                    </div>
                    {shot && (
                      <ComputerScreenshotPreview
                        computerId={c.id}
                        label={c.label}
                        shot={shot}
                        busy={cuaBusyId === c.id}
                        lang={lang}
                        onRefresh={() => void handleCaptureComputerScreenshot(c.id)}
                        onZoom={() => openLightbox([{ id: `cua-remote-${c.id}`, src: shot.dataUrl, name: `${c.label}.jpg` }], 0)}
                        onClose={() =>
                          setRemoteShots((prev) => {
                            const next = { ...prev };
                            delete next[c.id];
                            return next;
                          })
                        }
                      />
                    )}
                  </div>
                );
              })
            )}
          </div>
        </section>
      )}
    </div>
  );
};

export const ComputersSettingsPanel: React.FC = () => {
  const lang = useSessionStore((s) => s.lang);
  const activeAccount = useSessionStore((s) => s.activeAccount);
  const isMember = isMemberAccount(activeAccount);
  const isStrictAdmin = isAdminAccount(activeAccount);
  const hostSettings = useSessionStore((s) => s.hostSettings);
  const updateHostSettings = useSessionStore((s) => s.updateHostSettings);
  const openSettings = useUiStore((s) => s.openSettings);
  const openLightbox = useUiStore((s) => s.openLightbox);
  const openWorkbenchTab = useUiStore((s) => s.openWorkbenchTab);
  const pushToast = useUiStore((s) => s.pushToast);
  const { runtime: pluginRuntime } = usePluginRuntime(undefined, { trackLoading: false });
  const agyRemoteEnabled = isPluginEnabledInRuntime(pluginRuntime, 'agy-remote');
  const codingWorkbenchEnabled = isPluginEnabledInRuntime(pluginRuntime, 'coding-workbench');
  const [computers, setComputers] = useState<ComputerNodeInfo[]>([]);
  const [cuaBusyId, setCuaBusyId] = useState<string | null>(null);
  const [permBusyId, setPermBusyId] = useState<string | null>(null);
  const [shotsByComputerId, setShotsByComputerId] = useState<Record<string, ComputerShotPreview>>({});
  const [agyMachines, setAgyMachines] = useState<AgyMachineInfo[]>([]);
  const [agyBusyId, setAgyBusyId] = useState<string | null>(null);
  const [wbMachines, setWbMachines] = useState<
    Array<{
      machineId: string;
      label: string;
      platform: string;
      hubOnline: boolean;
      runningCount?: number;
      waitingCount?: number;
      engines?: { codex?: boolean; claude?: boolean; agy?: boolean; acp?: boolean };
      transport?: string;
    }>
  >([]);
  const [refreshing, setRefreshing] = useState(false);
  const [otherExpanded, setOtherExpanded] = useState(true);
  const [desktopLocalPerm, setDesktopLocalPerm] = useState<LocalToolPermission | null>(null);
  const mountedRef = useRef(true);
  const loadSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      loadSeqRef.current += 1;
    };
  }, []);

  const loadComputers = () => {
    const seq = ++loadSeqRef.current;
    setRefreshing(true);
    void api
      .getComputers()
      .then((r) => {
        if (!mountedRef.current || loadSeqRef.current !== seq) return;
        setComputers(r.computers ?? []);
      })
      .catch(() => undefined)
      .finally(() => {
        if (!mountedRef.current || loadSeqRef.current !== seq) return;
        setRefreshing(false);
      });
    if (agyRemoteEnabled) {
      void api
        .listAgyMachines()
        .then((list) => {
          if (!mountedRef.current || loadSeqRef.current !== seq) return;
          setAgyMachines(list);
        })
        .catch(() => undefined);
    } else {
      setAgyMachines([]);
    }
    if (codingWorkbenchEnabled && typeof api.listWorkbenchProxyMachines === 'function') {
      void api
        .listWorkbenchProxyMachines()
        .then((list) => {
          if (!mountedRef.current || loadSeqRef.current !== seq) return;
          setWbMachines(list);
        })
        .catch(() => {
          if (!mountedRef.current || loadSeqRef.current !== seq) return;
          setWbMachines([]);
        });
    } else {
      setWbMachines([]);
    }
  };

  const handleRemoteStopComputer = async (computerId: string) => {
    setCuaBusyId(computerId);
    try {
      await api.emergencyStopComputer(computerId, 'settings-panel');
      pushToast(bi('已发送急停指令', 'Emergency stop sent', lang), 'warning');
      loadComputers();
    } catch (err) {
      pushToast(err instanceof Error ? err.message : bi('急停失败', 'Emergency stop failed', lang), 'danger');
    } finally {
      setCuaBusyId(null);
    }
  };

  const handleCaptureComputerScreenshot = async (computerId: string) => {
    setCuaBusyId(computerId);
    try {
      const res = await api.sendComputerCuaCommand(computerId, 'computer_observe', {
        format: 'jpeg',
        quality: 80,
      });
      const shot = extractComputerScreenshot(res, bi('截屏失败', 'Screenshot failed', lang));
      if (!shot) {
        pushToast(bi('未返回屏幕截图', 'No screenshot returned', lang), 'warning');
        return;
      }
      setShotsByComputerId((prev) => ({ ...prev, [computerId]: shot }));
      pushToast(bi('已获取屏幕截图', 'Screenshot captured', lang), 'success');
    } catch (err) {
      pushToast(err instanceof Error ? err.message : bi('截屏失败', 'Screenshot failed', lang), 'danger');
    } finally {
      setCuaBusyId(null);
    }
  };

  const handleUpdateComputerPermission = async (computer: ComputerNodeInfo, mode: LocalToolPermission) => {
    setPermBusyId(computer.id);
    setComputers((prev) =>
      prev.map((item) => (item.id === computer.id ? { ...item, localToolPermission: mode } : item)),
    );
    try {
      await updateHostSettings({
        localToolPermission: mode,
        localToolPermissionMachineId: computer.id,
      });
      const modeLabel =
        mode === 'always'
          ? bi('始终允许', 'Always', lang)
          : mode === 'never'
            ? bi('从不允许', 'Never', lang)
            : bi('每次询问', 'Ask', lang);
      pushToast(
        bi(`${computer.label} 执行权限已设为「${modeLabel}」`, `${computer.label} permission set to ${modeLabel}`, lang),
        'success',
      );
    } catch (err) {
      loadComputers();
      pushToast(
        err instanceof Error ? err.message : bi('更新电脑执行权限失败', 'Failed to update computer permission', lang),
        'danger',
      );
    } finally {
      setPermBusyId(null);
    }
  };

  const toggleAgyCaffeinate = async (machine: AgyMachineInfo) => {
    if (agyBusyId) return;
    setAgyBusyId(machine.machineId);
    const next = !(machine.caffeinate?.enabled ?? false);
    try {
      const res = await api.executePluginAction('agy-remote', {
        actionId: 'caffeinate',
        payload: { enabled: next, machineId: machine.machineId },
      });
      const enabled = Boolean((res.data as { enabled?: boolean } | undefined)?.enabled ?? next);
      setAgyMachines((prev) =>
        prev.map((m) =>
          m.machineId === machine.machineId
            ? { ...m, caffeinate: { ...(m.caffeinate ?? { pid: null, since: null }), enabled } }
            : m,
        ),
      );
      pushToast(
        enabled
          ? bi('已开启防休眠', 'Keep-awake enabled', lang)
          : bi('已关闭防休眠', 'Keep-awake disabled', lang),
        'success',
      );
    } catch (err) {
      pushToast(
        err instanceof Error ? err.message : bi('切换防休眠失败', 'Failed to toggle keep-awake', lang),
        'danger',
      );
    } finally {
      setAgyBusyId(null);
    }
  };

  useEffect(() => {
    loadComputers();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agyRemoteEnabled, codingWorkbenchEnabled]);

  useEffect(() => {
    const bridge = getDesktopBridge();
    const getter = bridge?.exec?.getLocalToolPermission ?? bridge?.getLocalToolPermission;
    if (!getter) {
      setDesktopLocalPerm(null);
      return;
    }
    let cancelled = false;
    void getter()
      .then((mode) => {
        if (!cancelled && (mode === 'ask' || mode === 'always' || mode === 'never')) {
          setDesktopLocalPerm(mode);
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [hostSettings.localToolPermission, hostSettings.localToolPermissionByMachineId]);

  const primaryHost =
    computers.find((c) => c.connected)?.hostname ||
    computers.find((c) => c.connected)?.label ||
    (typeof window !== 'undefined' ? window.location.hostname : 'localhost');

  return (
    <div data-testid="settings-panel-computers" className="space-y-5">
      {/* 1. 你的电脑 (Your Computer grouped card matching orig-rokbot-desktop-computer-manage.png) */}
      <section className="space-y-2" data-setting-item-id="computers.local">
        <div className="flex items-center justify-between gap-2 text-[12px] font-medium text-[var(--rok-text-muted)]">
          <span>{bi('你的电脑', 'Your Computer', lang)}</span>
          <span className="truncate max-w-[260px] text-[var(--rok-text-secondary)]">{primaryHost}</span>
        </div>
        <div className="rounded-[16px] bg-[var(--rok-bg-paper)] border border-[var(--rok-border-subtle)] divide-y divide-[var(--rok-border-subtle)] overflow-hidden">
          <div className="p-4 flex items-center justify-between gap-4">
            <div className="min-w-0">
              <div className="text-[13.5px] font-medium text-[var(--rok-text-primary)]">
                {bi('在这台电脑上执行', 'Execute on this computer', lang)}
              </div>
              <div className="text-[12px] text-[var(--rok-text-muted)] mt-0.5">
                {getDesktopBridge()
                  ? bi(
                      '允许 RokBot 在你的电脑上打开文件并运行任务。自动审核仍会先检查所有操作。',
                      'Allow RokBot to open files and run tasks on this computer. Auto-review still checks actions first.',
                      lang,
                    )
                  : bi(
                      '允许 RokBot 在未单独配置的电脑上默认执行任务，可在下方为每台电脑单独调整权限。自动审核仍会先检查所有操作。',
                      'Default execution permission for computers without a custom override below. Auto-review still checks actions first.',
                      lang,
                    )}
              </div>
            </div>
            <RokBotSelect
              size="pill"
              testId="computers-local-tool-perm-select"
              value={desktopLocalPerm ?? hostSettings.localToolPermission ?? 'ask'}
              disabled={isMember && !(getDesktopBridge()?.exec?.setLocalToolPermission ?? getDesktopBridge()?.setLocalToolPermission)}
              options={[
                { value: 'ask', label: bi('每次询问', 'Ask', lang) },
                { value: 'always', label: bi('始终允许', 'Always', lang) },
                { value: 'never', label: bi('从不允许', 'Never', lang) },
              ]}
              onChange={(val) => {
                const mode = val as LocalToolPermission;
                const bridge = getDesktopBridge();
                const desktopSetter = bridge?.exec?.setLocalToolPermission ?? bridge?.setLocalToolPermission;
                if (desktopSetter) {
                  void desktopSetter(mode)
                    .then((next) => {
                      setDesktopLocalPerm(next);
                      void api
                        .getHostSettings()
                        .then((s) => useSessionStore.getState().setHostSettingsLocal(s))
                        .catch(() => undefined);
                      pushToast(bi('本地工具权限已更新', 'Local tool permission updated', lang), 'success');
                    })
                    .catch((err) => {
                      pushToast(
                        err instanceof Error ? err.message : bi('更新本地工具权限失败', 'Failed to update local tool permission', lang),
                        'danger',
                      );
                    });
                  return;
                }
                void updateHostSettings({
                  localToolPermission: mode,
                })
                  .then(() => pushToast(bi('本地工具权限已更新', 'Local tool permission updated', lang), 'success'))
                  .catch((err) => {
                    pushToast(
                      err instanceof Error ? err.message : bi('更新本地工具权限失败', 'Failed to update local tool permission', lang),
                      'danger',
                    );
                  });
              }}
              className="h-8 px-3 bg-[var(--rok-bg-card)] shrink-0"
            />
          </div>

          <div className="px-4 py-3 flex items-center justify-between gap-3">
            <div className="flex items-center gap-2.5 min-w-0">
              <Cpu className="w-4 h-4 text-[var(--rok-text-primary)] shrink-0" />
              <div className="min-w-0">
                <div className="text-[13.5px] font-medium text-[var(--rok-text-primary)] truncate">
                  {bi('已连接电脑与执行节点', 'Execution Nodes & Tailnet', lang)}
                </div>
              </div>
            </div>
            <button
              type="button"
              data-testid="computers-refresh-btn"
              onClick={loadComputers}
              className="h-8 px-3.5 rounded-full border border-[var(--rok-border)] bg-[var(--rok-bg-card)] hover:bg-[var(--rok-bg-surface-2)] text-[12.5px] font-medium inline-flex items-center gap-1.5 cursor-pointer transition shrink-0"
              aria-label={bi('刷新节点', 'Refresh nodes', lang)}
            >
              <RefreshCw className={`w-3 h-3 ${refreshing ? 'animate-spin' : ''}`} />
              <span>{bi('重试', 'Retry', lang)}</span>
            </button>
          </div>

          <div data-setting-item-id="computers.remote">
            <button
              type="button"
              onClick={() => setOtherExpanded((o) => !o)}
              className="w-full px-4 py-3 flex items-center justify-between gap-3 text-left hover:bg-[var(--rok-bg-surface-2)]/40 cursor-pointer transition"
            >
              <div className="min-w-0">
                <div className="text-[13.5px] font-medium text-[var(--rok-text-primary)]">
                  {bi('其他电脑', 'Other Computers', lang)}
                </div>
                <div className="text-[12px] text-[var(--rok-text-muted)] truncate mt-0.5">
                  {computers.length === 0
                    ? bi('暂无已注册节点', 'No execution nodes registered', lang)
                    : computers.map((c) => c.hostname || c.label).join(' · ')}
                </div>
              </div>
              <span className="inline-flex items-center gap-1 text-[12.5px] text-[var(--rok-text-muted)] tabular-nums shrink-0">
                <span>{computers.length}</span>
                <ChevronRight className={`w-3.5 h-3.5 transition-transform ${otherExpanded ? 'rotate-90' : ''}`} />
              </span>
            </button>

            {otherExpanded && computers.length > 0 && (
              <div className="px-4 pb-3 divide-y divide-[var(--rok-border-subtle)] border-t border-[var(--rok-border-subtle)] bg-[var(--rok-bg-card)]/50">
                {computers.map((c) => {
                  const isBoxd = c.id === 'boxd-primary' || c.id.startsWith('boxd');
                  const rawPerm =
                    hostSettings.localToolPermissionByMachineId?.[c.id] ??
                    c.localToolPermission ??
                    hostSettings.localToolPermission;
                  const effectivePerm: LocalToolPermission =
                    rawPerm === 'always' || rawPerm === 'never' || rawPerm === 'ask' ? rawPerm : 'ask';
                  const canEditPerm =
                    !isMember || (!isBoxd && c.id !== 'local-virtual' && c.id !== 'host-local');
                  const shot = shotsByComputerId[c.id];
                  return (
                    <div
                      key={c.id}
                      data-testid={`computer-node-${c.id}`}
                      className="py-2.5"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2.5">
                        <div className="flex items-center gap-2.5 min-w-0 flex-1">
                          <HardDrive className="w-4 h-4 text-[var(--rok-text-secondary)] shrink-0" />
                          <div className="min-w-0">
                            <div className="flex items-center gap-1.5 flex-wrap">
                              <span className="text-[13px] font-medium truncate">{c.label}</span>
                              {isBoxd && (
                                <span className="text-[10.5px] px-1.5 py-0.5 rounded-full bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-secondary)] font-semibold">
                                  boxd
                                </span>
                              )}
                              {c.cuaReady || (c.connected && c.capabilities?.includes('gui')) ? (
                                <span className="text-[10.5px] px-1.5 py-0.5 rounded-full bg-[var(--rok-success)]/12 text-[var(--rok-success)] font-semibold">
                                  {bi('CUA 就绪', 'CUA Ready', lang)}
                                </span>
                              ) : c.cuaEnabled ? (
                                <span className="text-[10.5px] px-1.5 py-0.5 rounded-full bg-[var(--rok-warning)]/15 text-[var(--rok-warning)] font-semibold">
                                  {bi('CUA 已启用', 'CUA Enabled', lang)}
                                </span>
                              ) : null}
                            </div>
                            <div className="text-[11.5px] text-[var(--rok-text-muted)] truncate">
                              {[c.platform, c.arch, c.hostname, c.capabilities?.join(' · ')].filter(Boolean).join(' · ')}
                            </div>
                          </div>
                        </div>
                        <div className="flex flex-wrap items-center gap-2 shrink-0">
                          <RokBotSelect
                            size="pill"
                            testId={`computer-perm-select-${c.id}`}
                            value={effectivePerm}
                            disabled={!canEditPerm || permBusyId === c.id}
                            options={[
                              { value: 'ask', label: bi('每次询问', 'Ask', lang) },
                              { value: 'always', label: bi('始终允许', 'Always', lang) },
                              { value: 'never', label: bi('从不允许', 'Never', lang) },
                            ]}
                            onChange={(val) => void handleUpdateComputerPermission(c, val as LocalToolPermission)}
                            className="h-7 px-2.5 text-[11px] bg-[var(--rok-bg-card)] shrink-0"
                          />
                          {c.connected && !isBoxd && c.cuaEnabled !== false && (
                            <>
                              <button
                                type="button"
                                data-testid={`computer-screenshot-btn-${c.id}`}
                                title={bi('截取该电脑当前屏幕画面', 'Capture current screen of this computer', lang)}
                                disabled={cuaBusyId === c.id}
                                onClick={() => void handleCaptureComputerScreenshot(c.id)}
                                className="h-6.5 px-2 rounded-full border border-[var(--rok-border)] bg-[var(--rok-bg-card)] hover:bg-[var(--rok-bg-surface-2)] text-[11px] font-medium inline-flex items-center gap-1 cursor-pointer disabled:opacity-40"
                              >
                                {cuaBusyId === c.id ? (
                                  <Loader2 className="w-3 h-3 animate-spin" />
                                ) : (
                                  <Camera className="w-3 h-3" />
                                )}
                                <span>{bi('截屏', 'Screenshot', lang)}</span>
                              </button>
                              <button
                                type="button"
                                disabled={cuaBusyId === c.id}
                                onClick={() => void handleRemoteStopComputer(c.id)}
                                className="h-6.5 px-2 rounded-full bg-rose-500/12 text-rose-600 dark:text-rose-400 hover:bg-rose-500/20 text-[11px] font-semibold cursor-pointer disabled:opacity-40"
                              >
                                {bi('急停', 'Stop', lang)}
                              </button>
                            </>
                          )}
                          <span className={`text-xs font-semibold shrink-0 ${c.connected ? 'text-[var(--rok-success)]' : 'text-[var(--rok-text-muted)]'}`}>
                            {c.connected ? bi('在线', 'Online', lang) : bi('离线', 'Offline', lang)}
                          </span>
                        </div>
                      </div>
                      {shot && (
                        <ComputerScreenshotPreview
                          computerId={c.id}
                          label={c.label}
                          shot={shot}
                          busy={cuaBusyId === c.id}
                          lang={lang}
                          onRefresh={() => void handleCaptureComputerScreenshot(c.id)}
                          onZoom={() => openLightbox([{ id: `computer-shot-${c.id}`, src: shot.dataUrl, name: `${c.label}.jpg` }], 0)}
                          onClose={() =>
                            setShotsByComputerId((prev) => {
                              const next = { ...prev };
                              delete next[c.id];
                              return next;
                            })
                          }
                        />
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      </section>

      {/* 3. Antigravity 远程托管 (AGY Remote L2 Fusion — admin only when plugin is enabled) */}
      {agyRemoteEnabled && isStrictAdmin && (
      <section data-testid="computers-agy-remote-section" className="space-y-2">
        <div className="flex items-center justify-between gap-2 text-[12px] font-medium text-[var(--rok-text-muted)]">
          <span>{bi('Antigravity 远程托管', 'Antigravity Remote Hosting', lang)}</span>
          <button
            type="button"
            onClick={() => openWorkbenchTab('agy-remote')}
            className="text-[11.5px] font-semibold text-[var(--rok-blue-accent)] hover:underline cursor-pointer"
          >
            {bi('打开工作台', 'Open Workbench', lang)}
          </button>
        </div>
        <div className="rounded-[16px] bg-[var(--rok-bg-paper)] border border-[var(--rok-border-subtle)] divide-y divide-[var(--rok-border-subtle)] overflow-hidden">
          {agyMachines.length === 0 ? (
            <div className="p-4 flex items-center justify-between gap-3">
              <div className="text-[12.5px] text-[var(--rok-text-muted)]">
                {bi(
                  '未检测到在线的 Antigravity 托管节点，启动桌面端后将自动通过安全隧道注册。',
                  'No active Antigravity nodes detected. Open the desktop app to auto-register over the tunnel.',
                  lang,
                )}
              </div>
              <button
                type="button"
                onClick={() => openWorkbenchTab('agy-remote')}
                className="h-7 px-3 rounded-full border border-[var(--rok-border)] bg-[var(--rok-bg-card)] hover:bg-[var(--rok-bg-surface-2)] text-[11.5px] font-semibold cursor-pointer shrink-0"
              >
                {bi('打开', 'Open', lang)}
              </button>
            </div>
          ) : (
            agyMachines.map((m) => (
              <div
                key={m.machineId}
                data-testid={`computers-agy-node-${m.machineId}`}
                className="p-3.5 flex flex-wrap items-center justify-between gap-3"
              >
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span
                      className={`w-2 h-2 rounded-full shrink-0 ${
                        m.hubOnline ? 'bg-[var(--rok-success)]' : 'bg-[var(--rok-text-muted)]/50'
                      }`}
                    />
                    <span className="text-[13.5px] font-semibold text-[var(--rok-text-primary)] truncate">
                      {m.label}
                    </span>
                    <span className="text-[10.5px] px-1.5 py-0.5 rounded-full bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-secondary)] font-semibold">
                      {m.source === 'tunnel' ? bi('隧道', 'Tunnel', lang) : bi('本地', 'Local', lang)}
                    </span>
                    {typeof m.runningCount === 'number' && m.runningCount > 0 && (
                      <span className="text-[10.5px] px-1.5 py-0.5 rounded-full bg-[var(--rok-blue-accent)]/12 text-[var(--rok-blue-accent)] font-semibold">
                        {bi(`${m.runningCount} 运行中`, `${m.runningCount} running`, lang)}
                      </span>
                    )}
                  </div>
                  <div className="text-[11.5px] text-[var(--rok-text-muted)] mt-0.5 truncate">
                    {[m.platform, m.machineId].filter(Boolean).join(' · ')}
                  </div>
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  <button
                    type="button"
                    disabled={agyBusyId === m.machineId}
                    onClick={() => void toggleAgyCaffeinate(m)}
                    className={`h-7 px-2.5 rounded-full border text-[11.5px] font-medium cursor-pointer transition ${
                      m.caffeinate?.enabled
                        ? 'border-amber-500/40 bg-amber-500/12 text-amber-600 dark:text-amber-400'
                        : 'border-[var(--rok-border)] bg-[var(--rok-bg-card)] text-[var(--rok-text-secondary)] hover:bg-[var(--rok-bg-surface-2)]'
                    }`}
                  >
                    {m.caffeinate?.enabled
                      ? bi('防休眠开', 'Awake On', lang)
                      : bi('防休眠关', 'Awake Off', lang)}
                  </button>
                  <button
                    type="button"
                    onClick={() => openWorkbenchTab('agy-lan-ports', { machineId: m.machineId })}
                    className="h-7 px-2.5 rounded-full border border-[var(--rok-border)] bg-[var(--rok-bg-card)] hover:bg-[var(--rok-bg-surface-2)] text-[11.5px] font-medium cursor-pointer"
                  >
                    {bi('端口', 'Ports', lang)}
                  </button>
                  <button
                    type="button"
                    onClick={() => openWorkbenchTab('agy-remote', { machineId: m.machineId })}
                    className="h-7 px-3 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-[11.5px] font-semibold cursor-pointer"
                  >
                    {bi('打开', 'Open', lang)}
                  </button>
                </div>
              </div>
            ))
          )}
        </div>
      </section>
      )}

      {/* 4. 编码工作台托管节点 (Coding Workbench plugin — admin only when plugin is enabled) */}
      {codingWorkbenchEnabled && isStrictAdmin && (
      <section data-testid="computers-coding-workbench-section" className="space-y-2">
        <div className="flex items-center justify-between gap-2 text-[12px] font-medium text-[var(--rok-text-muted)]">
          <span>{bi('编码工作台节点', 'Coding Workbench Nodes', lang)}</span>
          <button
            type="button"
            onClick={() => openWorkbenchTab('coding-workbench')}
            className="text-[11.5px] font-semibold text-[var(--rok-blue-accent)] hover:underline cursor-pointer"
          >
            {bi('打开工作台', 'Open Workbench', lang)}
          </button>
        </div>
        <div className="rounded-[16px] bg-[var(--rok-bg-paper)] border border-[var(--rok-border-subtle)] divide-y divide-[var(--rok-border-subtle)] overflow-hidden">
          {wbMachines.length === 0 ? (
            <div className="p-4 flex items-center justify-between gap-3">
              <div className="text-[12.5px] text-[var(--rok-text-muted)]">
                {bi(
                  '未检测到在线的编码工作台节点，启动桌面端后将自动通过安全隧道注册。',
                  'No active Coding Workbench nodes detected. Open the desktop app to auto-register over the tunnel.',
                  lang,
                )}
              </div>
              <button
                type="button"
                onClick={() => openWorkbenchTab('coding-workbench')}
                className="h-7 px-3 rounded-full border border-[var(--rok-border)] bg-[var(--rok-bg-card)] hover:bg-[var(--rok-bg-surface-2)] text-[11.5px] font-semibold cursor-pointer shrink-0"
              >
                {bi('打开', 'Open', lang)}
              </button>
            </div>
          ) : (
            wbMachines.map((m) => (
              <div
                key={m.machineId}
                data-testid={`computers-wb-node-${m.machineId}`}
                className="p-3.5 flex flex-wrap items-center justify-between gap-3"
              >
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span
                      className={`w-2 h-2 rounded-full shrink-0 ${
                        m.hubOnline ? 'bg-[var(--rok-success)]' : 'bg-[var(--rok-text-muted)]/50'
                      }`}
                    />
                    <span className="text-[13.5px] font-semibold text-[var(--rok-text-primary)] truncate">
                      {m.label}
                    </span>
                    <span className="text-[10.5px] px-1.5 py-0.5 rounded-full bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-secondary)] font-semibold">
                      {m.transport === 'tunnel' ? bi('隧道', 'Tunnel', lang) : bi('本地', 'Local', lang)}
                    </span>
                    {m.engines?.codex && (
                      <span className="text-[10.5px] px-1.5 py-0.5 rounded-full bg-[var(--rok-success)]/12 text-[var(--rok-success)] font-semibold">
                        Codex
                      </span>
                    )}
                    {m.engines?.claude && (
                      <span className="text-[10.5px] px-1.5 py-0.5 rounded-full bg-[var(--rok-success)]/12 text-[var(--rok-success)] font-semibold">
                        Claude
                      </span>
                    )}
                    {m.engines?.agy && (
                      <span className="text-[10.5px] px-1.5 py-0.5 rounded-full bg-[var(--rok-success)]/12 text-[var(--rok-success)] font-semibold">
                        AGY ACP
                      </span>
                    )}
                    {m.engines?.acp && (
                      <span className="text-[10.5px] px-1.5 py-0.5 rounded-full bg-[var(--rok-success)]/12 text-[var(--rok-success)] font-semibold">
                        ACP
                      </span>
                    )}
                  </div>
                  <div className="text-[11.5px] text-[var(--rok-text-muted)] mt-0.5 truncate">
                    {[m.platform, m.machineId].filter(Boolean).join(' · ')}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => openWorkbenchTab('coding-workbench', { machineId: m.machineId })}
                  className="h-7 px-3 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-[11.5px] font-semibold cursor-pointer shrink-0"
                >
                  {bi('打开', 'Open', lang)}
                </button>
              </div>
            ))
          )}
        </div>
      </section>
      )}

      {/* Quick links to Auto Review & Diagnostics (admin-only host diagnostics) */}
      {isStrictAdmin && (
        <div className="flex flex-wrap items-center gap-2 pt-1">
          <button
            type="button"
            onClick={() => openSettings('autoreview')}
            className="h-8 px-3.5 rounded-full border border-[var(--rok-border)] bg-[var(--rok-bg-card)] hover:bg-[var(--rok-bg-surface-2)] text-xs font-medium cursor-pointer transition"
          >
            {bi('自动审查规则', 'Auto Review Rules', lang)}
          </button>
          <button
            type="button"
            onClick={() => openSettings('diagnostics')}
            className="h-8 px-3.5 rounded-full border border-[var(--rok-border)] bg-[var(--rok-bg-card)] hover:bg-[var(--rok-bg-surface-2)] text-xs font-medium cursor-pointer transition"
          >
            {bi('运行诊断', 'Run Diagnostics', lang)}
          </button>
        </div>
      )}
    </div>
  );
};

export const MigrateSettingsPanel: React.FC = () => {
  const lang = useSessionStore((s) => s.lang);
  const loadAgents = useRosterStore((s) => s.loadAgents);
  const pushToast = useUiStore((s) => s.pushToast);

  type MigratePackageSummary = {
    id: string;
    source?: string;
    label?: string;
    createdAt?: number;
    status?: string;
    counts?: Record<string, number>;
    warnings?: string[];
  };
  type MigrateTokenSummary = {
    id: string;
    label?: string;
    expiresAt?: number | string;
    inboxUrl?: string;
    url?: string;
    prompt?: string;
    token?: string;
  };
  type MigratePreviewBot = {
    key?: string;
    id?: string;
    name?: string;
    counts?: Record<string, number>;
  };

  const [packages, setPackages] = useState<MigratePackageSummary[]>([]);
  const [tokens, setTokens] = useState<MigrateTokenSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [uploading, setUploading] = useState(false);
  const [creatingToken, setCreatingToken] = useState(false);
  const [latestToken, setLatestToken] = useState<MigrateTokenSummary | null>(null);
  const [previewPkgId, setPreviewPkgId] = useState<string | null>(null);
  const [previewData, setPreviewData] = useState<{
    bots?: MigratePreviewBot[];
    counts?: Record<string, number>;
    warnings?: string[];
  } | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [importing, setImporting] = useState(false);
  const [conflictPolicy, setConflictPolicy] = useState<'skip' | 'overwrite' | 'copy'>('skip');
  const [importOpts, setImportOpts] = useState({
    memory: true,
    skills: true,
    routines: true,
    chat: true,
    avatar: true,
    userMemory: true,
  });

  const mountedRef = useRef(true);
  const loadSeqRef = useRef(0);

  const refreshMigrate = async () => {
    const seq = ++loadSeqRef.current;
    setLoading(true);
    try {
      const data = await api.getMigrateInfo();
      if (!mountedRef.current || loadSeqRef.current !== seq) return;
      const pkgs = Array.isArray((data as { packages?: unknown[] })?.packages)
        ? ((data as { packages: MigratePackageSummary[] }).packages ?? [])
        : [];
      const toks = Array.isArray((data as { tokens?: unknown[] })?.tokens)
        ? ((data as { tokens: MigrateTokenSummary[] }).tokens ?? [])
        : [];
      setPackages(pkgs);
      setTokens(toks);
    } catch {
      if (!mountedRef.current || loadSeqRef.current !== seq) return;
      setPackages([]);
      setTokens([]);
    } finally {
      if (mountedRef.current && loadSeqRef.current === seq) {
        setLoading(false);
      }
    }
  };

  useEffect(() => {
    mountedRef.current = true;
    void refreshMigrate();
    return () => {
      mountedRef.current = false;
      loadSeqRef.current += 1;
    };
  }, []);

  const copyText = (text: string, label: string) => {
    void copyTextToClipboard(text)
      .then(() => pushToast(bi(`已复制${label}`, `Copied ${label}`, lang), 'success'))
      .catch(() => pushToast(bi('复制失败', 'Copy failed', lang), 'danger'));
  };

  const handleOpenPreview = async (pkgId: string) => {
    if (previewPkgId === pkgId) {
      setPreviewPkgId(null);
      setPreviewData(null);
      return;
    }
    setPreviewPkgId(pkgId);
    setPreviewLoading(true);
    try {
      const data = await api.previewMigratePackage(pkgId);
      setPreviewData(data as { bots?: MigratePreviewBot[]; counts?: Record<string, number>; warnings?: string[] });
    } catch (err) {
      setPreviewData(null);
      pushToast(err instanceof Error ? err.message : bi('读取迁移包失败', 'Failed to preview package', lang), 'danger');
    } finally {
      setPreviewLoading(false);
    }
  };

  const handleConfirmImport = async (pkgId: string) => {
    setImporting(true);
    try {
      const botsMap: Record<string, unknown> = {};
      for (const b of previewData?.bots ?? []) {
        const key = b.key || b.id;
        if (key) {
          botsMap[key] = {
            include: true,
            conflict: conflictPolicy,
            memory: importOpts.memory,
            skills: importOpts.skills,
            routines: importOpts.routines,
            chat: importOpts.chat,
            avatar: importOpts.avatar,
          };
        }
      }
      await api.importMigratePackage(pkgId, {
        conflict: conflictPolicy,
        userMemory: importOpts.userMemory,
        skills: [],
        bots: botsMap,
      });
      pushToast(bi('导入完成，Bot 列表已刷新', 'Import complete — Bots refreshed', lang), 'success');
      setPreviewPkgId(null);
      setPreviewData(null);
      void refreshMigrate();
      void loadAgents();
    } catch (err) {
      pushToast(err instanceof Error ? err.message : bi('导入失败', 'Import failed', lang), 'danger');
    } finally {
      setImporting(false);
    }
  };

  const handleUpload = async (file: File) => {
    setUploading(true);
    try {
      await api.uploadMigratePackage(file);
      pushToast(bi('迁移包已上传，请预览后导入', 'Package uploaded — review and import', lang), 'success');
      await refreshMigrate();
    } catch (err) {
      pushToast(err instanceof Error ? err.message : bi('上传失败', 'Upload failed', lang), 'danger');
    } finally {
      setUploading(false);
    }
  };

  const handleCreateToken = async () => {
    setCreatingToken(true);
    try {
      const created = (await api.createMigrateToken({ label: 'Grok Bot 迁移' })) as MigrateTokenSummary;
      setLatestToken(created);
      pushToast(bi('迁移口令已生成', 'Migration token created', lang), 'success');
      void refreshMigrate();
    } catch (err) {
      pushToast(err instanceof Error ? err.message : bi('创建口令失败', 'Failed to create token', lang), 'danger');
    } finally {
      setCreatingToken(false);
    }
  };

  const handleRevokeToken = async (id: string) => {
    try {
      await api.deleteMigrateToken(id);
      if (latestToken?.id === id) setLatestToken(null);
      pushToast(bi('已吊销迁移口令', 'Token revoked', lang), 'success');
      void refreshMigrate();
    } catch {
      pushToast(bi('吊销失败', 'Revoke failed', lang), 'danger');
    }
  };

  const countChips = (counts?: Record<string, number>) => {
    if (!counts) return [];
    const pairs: Array<[string, number | undefined]> = [
      [bi('个 Bot', 'Bots', lang), counts.bots],
      [bi('条消息', 'messages', lang), counts.chatMessages],
      [bi('个例程', 'routines', lang), counts.detectedRoutines ?? counts.routines],
      [bi('个群组', 'groups', lang), counts.groups],
      [bi('个头像', 'avatars', lang), counts.avatars],
      [bi('条记忆', 'memories', lang), counts.memory],
      [bi('个技能', 'skills', lang), counts.skills],
    ];
    return pairs.filter(([, v]) => typeof v === 'number' && v > 0) as Array<[string, number]>;
  };

  return (
    <div data-testid="settings-panel-migrate" className="space-y-4">
      {/* Section 1: Import from Grok Bot */}
      <div data-setting-item-id="migrate.import" className="p-4 rounded-[18px] bg-[var(--rok-bg-card)] border border-[var(--rok-border)] space-y-3">
        <div className="flex items-start justify-between gap-3">
          <div>
            <div className="text-[14px] font-semibold flex items-center gap-1.5">
              <DatabaseBackup className="w-4 h-4" />
              <span>{bi('从 Grok Bot 导入', 'Import from Grok Bot', lang)}</span>
            </div>
            <p className="text-[12px] text-[var(--rok-text-muted)] mt-1">
              {bi(
                '直接导入本机检测到的 Grok Bot 数据目录，或上传导出的迁移包 (.zip / .json)。',
                'Import detected local Grok Bot data or upload an exported package (.zip / .json).',
                lang,
              )}
            </p>
          </div>
          <label className="h-8 px-3.5 rounded-full border border-[var(--rok-border)] bg-[var(--rok-bg-surface-2)] hover:opacity-85 text-[12px] font-medium inline-flex items-center gap-1.5 cursor-pointer shrink-0 transition">
            <Upload className="w-3.5 h-3.5" />
            <span>{uploading ? bi('上传中…', 'Uploading…', lang) : bi('上传迁移包', 'Upload', lang)}</span>
            <input
              type="file"
              accept=".zip,.json,application/zip,application/json"
              className="hidden"
              disabled={uploading}
              onChange={(e) => {
                const f = e.target.files?.[0];
                e.target.value = '';
                if (f) void handleUpload(f);
              }}
            />
          </label>
        </div>

        {loading ? (
          <div className="py-5 text-center text-xs text-[var(--rok-text-muted)] inline-flex items-center justify-center gap-2 w-full">
            <Loader2 className="w-3.5 h-3.5 animate-spin" />
            <span>{bi('正在扫描可用迁移包…', 'Scanning packages…', lang)}</span>
          </div>
        ) : packages.length === 0 ? (
          <div className="p-3.5 rounded-[12px] bg-[var(--rok-bg-surface-2)]/55 text-[12px] text-[var(--rok-text-muted)]">
            {bi(
              '暂未检测到待导入的 Grok Bot 迁移包。你可以点击右上角「上传迁移包」，或使用下方一次性口令从 Grok Bot 推送数据。',
              'No Grok Bot packages detected yet. Upload an export file or generate a one-time token below.',
              lang,
            )}
          </div>
        ) : (
          <div className="space-y-2.5">
            {packages.map((pkg) => {
              const isImported = pkg.status === 'imported';
              const isOpen = previewPkgId === pkg.id;
              const chips = countChips(pkg.counts);
              return (
                <div
                  key={pkg.id}
                  data-testid={`migrate-pkg-${pkg.id}`}
                  className="p-3.5 rounded-[14px] bg-[var(--rok-bg-paper)] border border-[var(--rok-border-subtle)] space-y-2.5"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="text-[13.5px] font-semibold truncate">
                          {pkg.label || bi('Grok Bot 迁移包', 'Grok Bot Package', lang)}
                        </span>
                        <span
                          className={`px-2 py-0.5 rounded-full text-[10.5px] font-semibold ${
                            isImported
                              ? 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                              : 'bg-amber-500/12 text-amber-700 dark:text-amber-300'
                          }`}
                        >
                          {isImported ? bi('已导入', 'Imported', lang) : bi('待导入', 'Pending', lang)}
                        </span>
                      </div>
                      {pkg.createdAt && (
                        <div className="text-[11px] text-[var(--rok-text-muted)] mt-0.5">
                          {new Date(pkg.createdAt).toLocaleString()}
                        </div>
                      )}
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      {!isImported && (
                        <button
                          type="button"
                          onClick={() => void handleOpenPreview(pkg.id)}
                          className="h-8 px-3.5 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-[12px] font-semibold cursor-pointer"
                        >
                          {isOpen ? bi('收起', 'Hide', lang) : bi('预览并导入', 'Review & Import', lang)}
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() =>
                          void api
                            .discardMigratePackage(pkg.id)
                            .then(() => {
                              pushToast(bi('已移除迁移包', 'Package removed', lang), 'success');
                              void refreshMigrate();
                            })
                            .catch(() => pushToast(bi('移除失败', 'Failed to remove', lang), 'danger'))
                        }
                        className="h-8 px-2.5 rounded-full border border-[var(--rok-border)] text-[12px] text-[var(--rok-text-muted)] hover:text-[var(--rok-danger)] cursor-pointer"
                        title={bi('移除', 'Remove', lang)}
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>

                  {chips.length > 0 && (
                    <div className="flex flex-wrap gap-1.5">
                      {chips.map(([unit, num]) => (
                        <span
                          key={unit}
                          className="px-2 py-0.5 rounded-full bg-[var(--rok-bg-surface-2)] text-[11.5px] font-medium text-[var(--rok-text-secondary)] tabular-nums"
                        >
                          {num} {unit}
                        </span>
                      ))}
                    </div>
                  )}

                  {isOpen && (
                    <div className="pt-2.5 border-t border-[var(--rok-border-subtle)] space-y-3">
                      {previewLoading ? (
                        <div className="text-xs text-[var(--rok-text-muted)] flex items-center gap-1.5">
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          <span>{bi('正在解析内容…', 'Loading preview…', lang)}</span>
                        </div>
                      ) : (
                        <>
                          <div className="flex flex-wrap items-center gap-2 text-[12px]">
                            <span className="text-[var(--rok-text-secondary)] font-medium">
                              {bi('同名冲突处理：', 'On conflict:', lang)}
                            </span>
                            {(
                              [
                                { id: 'skip', zh: '跳过同名', en: 'Skip' },
                                { id: 'overwrite', zh: '覆盖更新', en: 'Overwrite' },
                                { id: 'copy', zh: '保留副本', en: 'Keep both' },
                              ] as const
                            ).map((opt) => (
                              <button
                                key={opt.id}
                                type="button"
                                onClick={() => setConflictPolicy(opt.id)}
                                className={`h-7 px-3 rounded-full text-[11.5px] font-medium border cursor-pointer transition ${
                                  conflictPolicy === opt.id
                                    ? 'bg-[var(--rok-accent)] text-[var(--rok-accent-text)] border-transparent'
                                    : 'bg-[var(--rok-bg-card)] border-[var(--rok-border)] text-[var(--rok-text-secondary)]'
                                }`}
                              >
                                {bi(opt.zh, opt.en, lang)}
                              </button>
                            ))}
                          </div>
                          <div className="flex flex-wrap gap-x-4 gap-y-2 text-[12px]">
                            {(
                              [
                                ['chat', '聊天记录', 'Chats'],
                                ['memory', 'Bot 记忆', 'Memory'],
                                ['userMemory', '共享记忆', 'Shared Memory'],
                                ['routines', '例行任务', 'Routines'],
                                ['skills', '技能', 'Skills'],
                                ['avatar', '头像', 'Avatars'],
                              ] as const
                            ).map(([k, zh, en]) => (
                              <label key={k} className="inline-flex items-center gap-1.5 cursor-pointer">
                                <RokBotCheckbox
                                  checked={importOpts[k]}
                                  onChange={(checked) =>
                                    setImportOpts((prev) => ({ ...prev, [k]: checked }))
                                  }
                                />
                                <span>{bi(zh, en, lang)}</span>
                              </label>
                            ))}
                          </div>
                          <div className="flex justify-end">
                            <button
                              type="button"
                              disabled={importing}
                              onClick={() => void handleConfirmImport(pkg.id)}
                              className="h-8.5 px-4 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-[12.5px] font-semibold inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                            >
                              {importing && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                              <span>{importing ? bi('导入中…', 'Importing…', lang) : bi('确认导入到 RokBot', 'Confirm Import', lang)}</span>
                            </button>
                          </div>
                        </>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Section 2: One-time migration token */}
      <div className="p-4 rounded-[18px] bg-[var(--rok-bg-card)] border border-[var(--rok-border)] space-y-3">
        <div className="flex items-center justify-between gap-3">
          <div>
            <div className="text-[14px] font-semibold">
              {bi('跨机迁移口令', 'One-Time Migration Token', lang)}
            </div>
            <p className="text-[12px] text-[var(--rok-text-muted)] mt-0.5">
              {bi(
                '生成一次性上传口令，发送给其他设备上的 Grok Bot 即可自动推送迁移包。',
                'Generate a one-time token for Grok Bot on another machine to push a migration package here.',
                lang,
              )}
            </p>
          </div>
          <button
            type="button"
            disabled={creatingToken}
            onClick={() => void handleCreateToken()}
            className="h-8 px-4 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-xs font-semibold cursor-pointer shrink-0 disabled:opacity-50"
          >
            {creatingToken ? bi('生成中…', 'Creating…', lang) : bi('创建迁移口令', 'Create token', lang)}
          </button>
        </div>

        {latestToken && (
          <div className="p-3.5 rounded-[14px] bg-[var(--rok-bg-paper)] border border-[var(--rok-border-subtle)] space-y-2.5 text-[12px]">
            <div className="flex items-center justify-between">
              <span className="font-semibold text-[var(--rok-text-primary)]">
                {bi('最新迁移口令已就绪', 'New migration token ready', lang)}
              </span>
              {latestToken.id && (
                <button
                  type="button"
                  onClick={() => void handleRevokeToken(latestToken.id)}
                  className="text-[var(--rok-danger)] text-[11.5px] font-medium cursor-pointer"
                >
                  {bi('吊销', 'Revoke', lang)}
                </button>
              )}
            </div>
            {(latestToken.inboxUrl || latestToken.url) && (
              <div className="flex items-center justify-between gap-2 p-2 rounded-[10px] bg-[var(--rok-bg-surface-2)]">
                <span className="font-mono text-[11.5px] truncate">{latestToken.inboxUrl || latestToken.url}</span>
                <button
                  type="button"
                  onClick={() => copyText(latestToken.inboxUrl || latestToken.url || '', bi('上传地址', 'upload URL', lang))}
                  className="h-6 px-2.5 rounded-full bg-[var(--rok-bg-card)] border border-[var(--rok-border)] text-[11px] font-medium cursor-pointer shrink-0"
                >
                  {bi('复制', 'Copy', lang)}
                </button>
              </div>
            )}
            {latestToken.prompt && (
              <div className="space-y-1">
                <div className="flex items-center justify-between text-[11.5px] text-[var(--rok-text-muted)]">
                  <span>{bi('发送给 Grok Bot 的导出指令', 'Prompt for Grok Bot', lang)}</span>
                  <button
                    type="button"
                    onClick={() => copyText(latestToken.prompt || '', bi('导出指令', 'prompt', lang))}
                    className="text-[var(--rok-text-primary)] font-medium cursor-pointer"
                  >
                    {bi('复制指令', 'Copy prompt', lang)}
                  </button>
                </div>
                <div className="p-2.5 rounded-[10px] bg-[var(--rok-bg-surface-2)] text-[11.5px] leading-relaxed max-h-28 overflow-y-auto whitespace-pre-wrap">
                  {latestToken.prompt}
                </div>
              </div>
            )}
          </div>
        )}

        {tokens.length > 0 && (
          <div className="space-y-1.5 pt-1">
            {tokens.map((tok) => (
              <div
                key={tok.id}
                className="px-3 py-2 rounded-[10px] bg-[var(--rok-bg-paper)] border border-[var(--rok-border-subtle)] flex items-center justify-between gap-2 text-[12px]"
              >
                <div className="min-w-0 truncate">
                  <span className="font-medium">{tok.label || tok.id}</span>
                  {tok.expiresAt && (
                    <span className="ml-2 text-[11px] text-[var(--rok-text-muted)]">
                      {bi('有效期至 ', 'Expires ', lang)}
                      {new Date(tok.expiresAt).toLocaleString()}
                    </span>
                  )}
                </div>
                <button
                  type="button"
                  onClick={() => void handleRevokeToken(tok.id)}
                  className="text-[11.5px] text-[var(--rok-danger)] hover:underline cursor-pointer shrink-0"
                >
                  {bi('吊销', 'Revoke', lang)}
                </button>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
};

export const DiagnosticsSettingsPanel: React.FC = () => {
  const lang = useSessionStore((s) => s.lang);
  const routeType = useSessionStore((s) => s.routeType);
  const connectionState = useSessionStore((s) => s.connectionState);
  const boxDiskPressure = useSessionStore((s) => s.boxDiskPressure);
  const cache = useSessionStore((s) => s.cache);
  const pushToast = useUiStore((s) => s.pushToast);

  const [rttMs, setRttMs] = useState<number | null>(null);
  const [speedResult, setSpeedResult] = useState<{
    rttMs: number;
    downloadMbps: number | null;
    uploadMbps: number | null;
  } | null>(null);
  const [speedRunning, setSpeedRunning] = useState(false);
  const [hostVersion, setHostVersion] = useState<string | null>(null);
  const [diagReport, setDiagReport] = useState<NetworkDiagnosticsReport | null>(null);
  const [diagRunning, setDiagRunning] = useState(false);
  const [tailcatStatus, setTailcatStatus] = useState<DesktopTailcatStatus | null>(null);
  const [tailcatBusy, setTailcatBusy] = useState(false);
  const bridge = getDesktopBridge();

  const mountedRef = useRef(true);
  const refreshTailcatStatus = () => {
    if (!bridge?.tailcat?.status) return;
    void bridge.tailcat.status().then((st) => {
      if (mountedRef.current) setTailcatStatus(st);
    }).catch(() => undefined);
  };

  useEffect(() => {
    mountedRef.current = true;
    let cancelled = false;
    void api
      .getHostStatus()
      .then((st) => {
        if (cancelled) return;
        const stRec = st as Record<string, unknown> | null | undefined;
        const ver =
          typeof st?.hostVersion === 'string'
            ? st.hostVersion
            : typeof stRec?.version === 'string'
              ? stRec.version
              : null;
        setHostVersion(ver);
      })
      .catch(() => undefined);
    refreshTailcatStatus();
    return () => {
      cancelled = true;
      mountedRef.current = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bridge]);

  useEffect(() => {
    const cleanPath =
      tailcatStatus?.path && tailcatStatus.path !== 'unknown' ? tailcatStatus.path : '';
    const shouldPoll =
      Boolean(bridge?.tailcat?.status) &&
      Boolean(tailcatStatus?.enabled) &&
      (tailcatStatus?.state === 'starting' ||
        (tailcatStatus?.state === 'running' && cleanPath !== 'direct'));
    if (!shouldPoll) {
      return;
    }
    const timer = window.setInterval(() => {
      refreshTailcatStatus();
    }, 3_000);
    return () => window.clearInterval(timer);
  }, [bridge, tailcatStatus?.enabled, tailcatStatus?.state, tailcatStatus?.path]);

  const handleToggleTailcat = async (enabled: boolean) => {
    if (!bridge?.tailcat?.setEnabled || tailcatBusy) return;
    setTailcatBusy(true);
    try {
      const next = await bridge.tailcat.setEnabled(enabled);
      setTailcatStatus(next);
      pushToast(
        enabled
          ? bi('已开启 Tailcat 加密连接', 'Tailcat enabled', lang)
          : bi('已关闭 Tailcat 连接', 'Tailcat disabled', lang),
        'success',
      );
    } catch (err) {
      pushToast(err instanceof Error ? err.message : bi('切换 Tailcat 失败', 'Failed to toggle Tailcat', lang), 'danger');
    } finally {
      setTailcatBusy(false);
    }
  };

  const runPing = async () => {
    if (speedRunning) return;
    setSpeedRunning(true);
    try {
      const r = await api.speedtestBandwidth();
      setRttMs(r.rttMs);
      setSpeedResult({
        rttMs: r.rttMs,
        downloadMbps: r.downloadMbps,
        uploadMbps: r.uploadMbps,
      });
    } catch {
      pushToast(bi('测速失败', 'Speedtest failed', lang), 'danger');
    } finally {
      setSpeedRunning(false);
      refreshTailcatStatus();
    }
  };

  const runFullNetworkDiagnostics = async () => {
    setDiagRunning(true);
    try {
      if (bridge?.host?.runNetworkDiagnostics) {
        const rep = await bridge.host.runNetworkDiagnostics();
        setDiagReport(rep);
        return;
      }
      const samples: number[] = [];
      let lastPing = { ok: false, rttMs: 0 };
      for (let i = 0; i < 3; i += 1) {
        lastPing = await api.speedtestPing();
        samples.push(lastPing.rttMs);
      }
      const minMs = Math.min(...samples);
      const maxMs = Math.max(...samples);
      const avgMs = Math.round(samples.reduce((a, b) => a + b, 0) / samples.length);
      const jitterMs = maxMs - minMs;
      let voiceOk = false;
      let voiceDetail = bi('未检测到语音服务', 'Voice service unavailable', lang);
      try {
        const vs = await api.getVoiceStatus();
        voiceOk = Boolean(vs?.enabled ?? vs?.configured);
        voiceDetail = voiceOk ? bi('语音服务可用', 'Voice service available', lang) : bi('语音服务未启用', 'Voice service disabled', lang);
      } catch {
        voiceOk = false;
        voiceDetail = bi('当前 Host 暂不支持语音状态探测', 'Voice status unsupported on this Host', lang);
      }
      let downloadMbps: number | null = null;
      let uploadMbps: number | null = null;
      try {
        const bw = await api.speedtestBandwidth({ downloadBytes: 512 * 1024, uploadBytes: 256 * 1024 });
        downloadMbps = bw.downloadMbps;
        uploadMbps = bw.uploadMbps;
      } catch {
        // Legacy Host may omit bandwidth endpoints
      }
      setDiagReport({
        ok: lastPing.ok,
        timestampMs: Date.now(),
        gatewayUrl: null,
        categories: {
          api: { ok: lastPing.ok, status: 200, latencyMs: avgMs, detail: 'REST API reachable' },
          sse: { ok: connectionState === 'open', latencyMs: avgMs, detail: `SSE ${connectionState}` },
          voiceWs: { ok: voiceOk, latencyMs: avgMs, detail: voiceDetail },
          latency: {
            ok: lastPing.ok,
            latencyMs: avgMs,
            detail: `Avg ${avgMs} ms · Jitter ${jitterMs} ms`,
            samplesMs: samples,
            minMs,
            avgMs,
            maxMs,
            jitterMs,
            downloadMbps: downloadMbps ?? undefined,
            uploadMbps: uploadMbps ?? undefined,
            route: routeType === 'relay' ? 'tailcat' : 'direct',
          },
        },
      });
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Diagnostics failed', 'danger');
    } finally {
      setDiagRunning(false);
      refreshTailcatStatus();
    }
  };

  return (
    <div data-testid="settings-panel-diagnostics" className="space-y-4">
      <div className="p-4 rounded-[18px] bg-[var(--rok-bg-card)] border border-[var(--rok-border)] space-y-2.5 text-sm">
        <div className="flex items-center justify-between">
          <span className="text-[var(--rok-text-secondary)]">{bi('传输模式', 'Transport', lang)}</span>
          <span className="font-mono font-semibold">{api.transport.mode}</span>
        </div>
        <div className="flex items-center justify-between">
          <span className="text-[var(--rok-text-secondary)]">{bi('连接路由', 'Route', lang)}</span>
          <span className="font-semibold flex items-center gap-1">
            <Wifi className="w-3.5 h-3.5" />
            {routeType === 'relay' ? 'Relay' : 'Direct'}
          </span>
        </div>
        <div className="flex items-center justify-between">
          <span className="text-[var(--rok-text-secondary)]">{bi('实时事件流', 'SSE Stream', lang)}</span>
          <span className="font-mono">{connectionState}</span>
        </div>
        <div className="flex items-center justify-between">
          <span className="text-[var(--rok-text-secondary)]">Last-Event-ID</span>
          <span className="font-mono text-xs truncate max-w-[180px]">
            {api.transport.lastEventId ?? '—'}
          </span>
        </div>
        {hostVersion && (
          <div className="flex items-center justify-between">
            <span className="text-[var(--rok-text-secondary)]">{bi('Host 版本', 'Host Version', lang)}</span>
            <span className="font-mono text-xs">{hostVersion}</span>
          </div>
        )}
        {boxDiskPressure && (
          <div className="flex items-center justify-between text-[var(--rok-warning)]">
            <span>{bi('Box 磁盘告警', 'Box Disk Pressure', lang)}</span>
            <span className="font-mono">{boxDiskPressure.level}</span>
          </div>
        )}
        {bridge?.tailcat && (
          <div data-setting-item-id="diagnostics.tailcat" className="pt-2.5 mt-2 border-t border-[var(--rok-border-subtle)] flex items-center justify-between gap-3">
            <div className="min-w-0">
              <div className="text-[13px] font-medium text-[var(--rok-text-primary)]">
                {bi('Tailcat 加密连接', 'Tailcat Tunnel', lang)}
              </div>
              <div className="text-[11.5px] text-[var(--rok-text-muted)]">
                {(() => {
                  const cleanPath =
                    tailcatStatus?.path && tailcatStatus.path !== 'unknown' ? tailcatStatus.path : '';
                  if (!tailcatStatus?.enabled) return bi('已关闭', 'Disabled', lang);
                  if (tailcatStatus.state === 'running') {
                    return bi(
                      `已连接${cleanPath ? ` · ${cleanPath}` : ''}`,
                      `Connected${cleanPath ? ` · ${cleanPath}` : ''}`,
                      lang,
                    );
                  }
                  if (tailcatStatus.state === 'starting') return bi('正在建立隧道…', 'Connecting tunnel…', lang);
                  if (tailcatStatus.state === 'unavailable') {
                    return bi('未检测到 tailcat 组件', 'Tailcat binary unavailable', lang);
                  }
                  if (tailcatStatus.state === 'error') {
                    return bi(
                      `连接异常：${tailcatStatus.error || '重试中'}`,
                      `Error: ${tailcatStatus.error || 'retrying'}`,
                      lang,
                    );
                  }
                  return bi(
                    '已默认开启 · 等待 Host 分配隧道链接（当前直连）',
                    'Enabled by default · Standby (direct until Host provides link)',
                    lang,
                  );
                })()}
              </div>
            </div>
            <RokBotSwitch
              testId="diagnostics-tailcat-switch"
              checked={tailcatStatus?.enabled ?? true}
              disabled={tailcatBusy}
              onChange={(checked) => void handleToggleTailcat(checked)}
            />
          </div>
        )}
      </div>

      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          data-testid="diagnostics-speedtest-btn"
          data-setting-item-id="diagnostics.speedtest"
          disabled={speedRunning}
          onClick={() => void runPing()}
          className="h-9 px-4 rounded-full bg-[var(--rok-bg-card)] border border-[var(--rok-border)] text-xs font-semibold flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${speedRunning ? 'animate-spin' : ''}`} />
          <span>
            {speedRunning
              ? bi('测速中…', 'Testing…', lang)
              : rttMs !== null
                ? bi(`重新测速 (${rttMs} ms)`, `Retest (${rttMs} ms)`, lang)
                : bi('延迟与网速测试', 'Speedtest', lang)}
          </span>
        </button>

        <button
          type="button"
          data-testid="diagnostics-run-4cat-btn"
          data-setting-item-id="diagnostics.network"
          disabled={diagRunning}
          onClick={() => void runFullNetworkDiagnostics()}
          className="h-9 px-4 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-xs font-semibold flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
        >
          <Zap className="w-3.5 h-3.5" />
          <span>{diagRunning ? bi('诊断中…', 'Running…', lang) : bi('四维网络诊断', 'Run 4-Category Diagnostics', lang)}</span>
        </button>

        <button
          type="button"
          data-setting-item-id="diagnostics.cache"
          onClick={() => {
            cache?.clearAll();
            pushToast(bi('本地缓存已清除', 'Local cache cleared', lang), 'success');
          }}
          className="h-9 px-4 rounded-full bg-[var(--rok-bg-card)] border border-[var(--rok-border)] text-xs font-semibold text-[var(--rok-danger)] cursor-pointer"
        >
          {bi('清除本地缓存', 'Clear local cache', lang)}
        </button>
      </div>

      {speedResult && (
        <div
          data-testid="diagnostics-speedtest-result"
          className="p-3.5 rounded-[16px] bg-[var(--rok-bg-card)] border border-[var(--rok-border)] grid grid-cols-3 gap-2.5 text-center"
        >
          <div className="p-2.5 rounded-[12px] bg-[var(--rok-bg-surface-2)]/65">
            <div className="text-[11px] text-[var(--rok-text-muted)]">{bi('延迟', 'Ping', lang)}</div>
            <div className="text-[15px] font-mono font-semibold tabular-nums mt-0.5">{speedResult.rttMs} ms</div>
          </div>
          <div className="p-2.5 rounded-[12px] bg-[var(--rok-bg-surface-2)]/65">
            <div className="text-[11px] text-[var(--rok-text-muted)]">{bi('下载速度', 'Download', lang)}</div>
            <div className="text-[15px] font-mono font-semibold tabular-nums mt-0.5">
              {speedResult.downloadMbps !== null ? `${speedResult.downloadMbps} Mbps` : '—'}
            </div>
          </div>
          <div className="p-2.5 rounded-[12px] bg-[var(--rok-bg-surface-2)]/65">
            <div className="text-[11px] text-[var(--rok-text-muted)]">{bi('上传速度', 'Upload', lang)}</div>
            <div className="text-[15px] font-mono font-semibold tabular-nums mt-0.5">
              {speedResult.uploadMbps !== null ? `${speedResult.uploadMbps} Mbps` : '—'}
            </div>
          </div>
        </div>
      )}

      {diagReport && (
        <div
          data-testid="diagnostics-4cat-report"
          className="p-4 rounded-[16px] bg-[var(--rok-bg-card)] border border-[var(--rok-border)] grid grid-cols-1 sm:grid-cols-2 gap-2.5 text-xs"
        >
          {(
            [
              ['API', diagReport.categories.api],
              ['SSE', diagReport.categories.sse],
              ['Voice WS', diagReport.categories.voiceWs],
              ['Latency', diagReport.categories.latency],
            ] as const
          ).map(([label, cat]) => (
            <div
              key={label}
              data-testid={`diag-cat-${label.toLowerCase().replace(/\s+/g, '-')}`}
              className="p-2.5 rounded-[12px] bg-[var(--rok-bg-surface-2)]/70 space-y-1"
            >
              <div className="flex items-center justify-between font-semibold">
                <span>{label}</span>
                <span className={cat.ok ? 'text-[var(--rok-success)]' : 'text-[var(--rok-danger)]'}>
                  {cat.ok ? 'OK' : 'FAIL'} · {cat.latencyMs}ms
                </span>
              </div>
              <div className="text-[var(--rok-text-muted)] truncate">{cat.detail}</div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};

export const UpdatesAboutSettingsPanel: React.FC = () => {
  const lang = useSessionStore((s) => s.lang);
  const hostVersion = useSessionStore((s) => s.hostVersion);
  const activeAccount = useSessionStore((s) => s.activeAccount);
  const isMember = isMemberAccount(activeAccount);
  const isStrictAdmin = isAdminAccount(activeAccount);
  const closeSettings = useUiStore((s) => s.closeSettings);
  const setOnboardingOpen = useUiStore((s) => s.setOnboardingOpen);
  const appUpdateNotice = useUiStore((s) => s.appUpdateNotice);
  const setAppUpdateNotice = useUiStore((s) => s.setAppUpdateNotice);
  const updatesRevision = useUiStore((s) => s.updatesRevision);
  const pushToast = useUiStore((s) => s.pushToast);
  const bridge = getDesktopBridge();
  const [desktopVersion, setDesktopVersion] = useState<string | null>(
    () => bridge?.bootSnapshot?.appVersion ?? null,
  );
  const [updateState, setUpdateState] = useState<DesktopUpdateInfo | null>(
    () => bridge?.bootSnapshot?.updateState ?? null,
  );
  const [updatePrefs, setUpdatePrefs] = useState<DesktopUpdatePreferences>(() => ({
    track: bridge?.bootSnapshot?.preferences?.update?.track ?? 'update',
    autoUpdateWhenIdle: bridge?.bootSnapshot?.preferences?.update?.autoUpdateWhenIdle ?? true,
  }));
  const [updateInfo, setUpdateInfo] = useState<string | null>(null);
  const [webUpdateAvailable, setWebUpdateAvailable] = useState<{
    version: string;
    notes?: string;
    notesZh?: string;
    notesEn?: string;
    notesByLocale?: Record<string, string>;
    downloadUrl?: string;
  } | null>(() =>
    !bridge &&
    appUpdateNotice?.platform === 'web' &&
    isNewerSemver(appUpdateNotice.versionName, WEB_UI_VERSION)
      ? {
          version: appUpdateNotice.versionName,
          notes: appUpdateNotice.releaseNotes,
          notesZh: appUpdateNotice.releaseNotesZh,
          notesEn: appUpdateNotice.releaseNotesEn,
          notesByLocale: appUpdateNotice.releaseNotesByLocale,
          downloadUrl: appUpdateNotice.downloadUrl,
        }
      : null,
  );
  const [webUpdating, setWebUpdating] = useState(false);
  const [webUpdateError, setWebUpdateError] = useState<string | null>(null);

  // Host update backend config state (admin-only)
  const [hostCfgLoading, setHostCfgLoading] = useState(!isMember);
  const [hostCfgSaving, setHostCfgSaving] = useState(false);
  const [hostCfgSyncing, setHostCfgSyncing] = useState(false);
  const [hostCfgNotifying, setHostCfgNotifying] = useState(false);
  const [canEditHostCfg, setCanEditHostCfg] = useState(false);
  const [hostCfg, setHostCfg] = useState<import('@/transport/api-client').HostUpdatesConfig | null>(null);
  const [hostStatus, setHostStatus] = useState<import('@/transport/api-client').HostUpdatesStatus | null>(null);
  const [upstreamBaseUrl, setUpstreamBaseUrl] = useState('https://updates.rokbot.cosfoc.com');
  const [androidFeedOverride, setAndroidFeedOverride] = useState('');
  const [intervalMin, setIntervalMin] = useState('30');
  const [adminOverview, setAdminOverview] = useState<Awaited<ReturnType<typeof api.getUpdatesOverview>> | null>(null);
  const [hostUpdating, setHostUpdating] = useState(false);
  const [hostUpdatingNotice, setHostUpdatingNotice] = useState<string | null>(null);
  const [remoteWebUpdating, setRemoteWebUpdating] = useState(false);
  const [remoteComputerBusyId, setRemoteComputerBusyId] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const hostCfgSeqRef = useRef(0);
  const webManifestSeqRef = useRef(0);
  const hostUpdateAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      hostCfgSeqRef.current += 1;
      webManifestSeqRef.current += 1;
      hostUpdateAbortRef.current?.abort();
      hostUpdateAbortRef.current = null;
    };
  }, []);

  const loadHostUpdatesConfig = async () => {
    const seq = ++hostCfgSeqRef.current;
    if (isMember) {
      setHostCfg(null);
      setHostStatus(null);
      setAdminOverview(null);
      setCanEditHostCfg(false);
      setHostCfgLoading(false);
      return;
    }
    setHostCfgLoading(true);
    try {
      const res = await api.getUpdatesConfig();
      if (!mountedRef.current || hostCfgSeqRef.current !== seq) return;
      setCanEditHostCfg(Boolean(res.canEdit));
      setHostCfg(res.config);
      setHostStatus(res.status);
      setUpstreamBaseUrl(res.config.upstreamBaseUrl);
      setAndroidFeedOverride(res.config.platformUrls?.android ?? '');
      setIntervalMin(String(res.config.autoCheckIntervalMinutes ?? 30));
      if (res.canEdit) {
        try {
          const ov = await api.getUpdatesOverview();
          if (!mountedRef.current || hostCfgSeqRef.current !== seq) return;
          setAdminOverview(ov);
        } catch {
          if (!mountedRef.current || hostCfgSeqRef.current !== seq) return;
          setAdminOverview(null);
        }
      }
    } catch {
      // Older host may not support /local/updates/config
    } finally {
      if (mountedRef.current && hostCfgSeqRef.current === seq) {
        setHostCfgLoading(false);
      }
    }
  };

  const refreshAdminOverview = async () => {
    if (isMember || hostUpdating) return;
    try {
      const ov = await api.getUpdatesOverview({ refresh: true });
      if (!mountedRef.current) return;
      setAdminOverview(ov);
      setHostStatus(ov.status);
    } catch (err) {
      if (!mountedRef.current) return;
      pushToast(err instanceof Error ? err.message : String(err), 'danger');
    }
  };

  const hasAvailableRemoteUpdate = (info: {
    currentVersion?: string | null;
    latestVersion?: string | null;
    updateAvailable?: boolean;
  }): boolean => {
    const latest = typeof info.latestVersion === 'string' ? info.latestVersion.trim() : '';
    if (!latest) return false;
    const current = typeof info.currentVersion === 'string' ? info.currentVersion.trim() : '';
    if (current && !isNewerSemver(latest, current)) return false;
    if (typeof info.updateAvailable === 'boolean') return info.updateAvailable;
    return Boolean(current);
  };

  const triggerSeamlessHostUpdate = async () => {
    if (hostUpdating || !adminOverview || !hasAvailableRemoteUpdate(adminOverview.host)) return;
    hostUpdateAbortRef.current?.abort();
    const abortController = new AbortController();
    hostUpdateAbortRef.current = abortController;
    const { signal } = abortController;
    setHostUpdating(true);
    setHostUpdatingNotice(bi('正在下载并无感更新 Host 服务…', 'Downloading & applying seamless Host update…', lang));
    try {
      const res = await api.applyHostUpdate();
      if (!mountedRef.current || signal.aborted) return;
      setHostUpdatingNotice(
        bi(
          `Host 已更新至 v${res.version}，正在无感重启恢复连接…`,
          `Host updated to v${res.version}, restarting seamlessly…`,
          lang,
        ),
      );
      // Poll until the restarted Host is back online on the target version
      const started = Date.now();
      const targetVersion = typeof res.version === 'string' ? res.version.trim() : '';
      const requireVersionMatch = Boolean(targetVersion && res.restarting);
      let recovered = false;
      while (mountedRef.current && !signal.aborted && Date.now() - started < 45_000) {
        await new Promise<void>((resolve) => {
          if (!mountedRef.current || signal.aborted) {
            resolve();
            return;
          }
          const timer = setTimeout(() => {
            signal.removeEventListener('abort', onAbort);
            resolve();
          }, 1200);
          const onAbort = () => {
            clearTimeout(timer);
            resolve();
          };
          signal.addEventListener('abort', onAbort, { once: true });
        });
        if (!mountedRef.current || signal.aborted) return;
        try {
          const st = await api.getHostStatus();
          if (!mountedRef.current || signal.aborted) return;
          if (st?.hostVersion) {
            const reachedTarget =
              !requireVersionMatch || compareSemver(st.hostVersion, targetVersion) >= 0;
            if (reachedTarget) {
              recovered = true;
              useSessionStore.setState({ hostVersion: st.hostVersion });
              setHostUpdatingNotice(null);
              pushToast(
                bi(`Host 无感更新完成：v${st.hostVersion}`, `Host updated seamlessly: v${st.hostVersion}`, lang),
                'success',
              );
              await loadHostUpdatesConfig();
              break;
            }
          }
        } catch {
          // still restarting (502 / connection reset during handoff is expected)
        }
      }
      if (!mountedRef.current || signal.aborted) return;
      if (!recovered) {
        setHostUpdatingNotice(
          bi(
            'Host 仍在重启恢复中，请稍后点击刷新查看状态。',
            'Host is still restarting; please click Refresh shortly to check status.',
            lang,
          ),
        );
      }
    } catch (err) {
      if (!mountedRef.current || signal.aborted) return;
      setHostUpdatingNotice(null);
      pushToast(err instanceof Error ? err.message : String(err), 'danger');
    } finally {
      if (hostUpdateAbortRef.current === abortController) {
        hostUpdateAbortRef.current = null;
      }
      if (mountedRef.current && !signal.aborted) {
        setHostUpdating(false);
      }
    }
  };

  const triggerRemoteWebUpdate = async () => {
    if (remoteWebUpdating || !adminOverview || !hasAvailableRemoteUpdate(adminOverview.web)) return;
    setRemoteWebUpdating(true);
    try {
      const res = await api.applyWebUpdate();
      pushToast(bi(`Web UI 已热更新至 v${res.version}`, `Web UI updated to v${res.version}`, lang), 'success');
      if (!bridge) {
        window.location.reload();
      } else {
        await loadHostUpdatesConfig();
      }
    } catch (err) {
      pushToast(err instanceof Error ? err.message : String(err), 'danger');
    } finally {
      setRemoteWebUpdating(false);
    }
  };

  const triggerRemoteComputerUpdate = async (computerId: string, targetVersion?: string | null) => {
    const targetPc = adminOverview?.computers.find((c) => c.id === computerId);
    if (
      remoteComputerBusyId === computerId ||
      !targetPc ||
      !hasAvailableRemoteUpdate({
        currentVersion: targetPc.appVersion,
        latestVersion: targetPc.latestVersion,
        updateAvailable: targetPc.updateAvailable,
      })
    ) {
      return;
    }
    setRemoteComputerBusyId(computerId);
    try {
      await api.applyComputerUpdate(computerId, {
        ...(targetVersion ? { targetVersion } : {}),
        autoRestart: true,
      });
      pushToast(bi('已下发桌面端更新并自动重启指令', 'Remote desktop update & auto-restart queued', lang), 'success');
      await loadHostUpdatesConfig();
    } catch (err) {
      pushToast(err instanceof Error ? err.message : String(err), 'danger');
    } finally {
      setRemoteComputerBusyId(null);
    }
  };

  useEffect(() => {
    void loadHostUpdatesConfig();
    return () => {
      hostCfgSeqRef.current += 1;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [updatesRevision, isMember]);

  useEffect(() => {
    if (bridge) return;
    if (appUpdateNotice?.platform === 'web' && isNewerSemver(appUpdateNotice.versionName, WEB_UI_VERSION)) {
      setWebUpdateAvailable({
        version: appUpdateNotice.versionName,
        notes: appUpdateNotice.releaseNotes,
        notesZh: appUpdateNotice.releaseNotesZh,
        notesEn: appUpdateNotice.releaseNotesEn,
        notesByLocale: appUpdateNotice.releaseNotesByLocale,
        downloadUrl: appUpdateNotice.downloadUrl,
      });
    }
  }, [bridge, appUpdateNotice]);

  const saveHostUpdatesConfig = async () => {
    if (!hostCfg) return;
    setHostCfgSaving(true);
    try {
      const parsedInterval = Math.max(5, Math.min(1440, Number.parseInt(intervalMin, 10) || 30));
      const res = await api.updateUpdatesConfig({
        enabled: hostCfg.enabled,
        upstreamBaseUrl: upstreamBaseUrl.trim(),
        track: hostCfg.track,
        autoCheckEnabled: hostCfg.autoCheckEnabled,
        autoCheckIntervalMinutes: parsedInterval,
        autoPushEnabled: hostCfg.autoPushEnabled,
        allowProxyDownload: hostCfg.allowProxyDownload,
        platformUrls: {
          ...hostCfg.platformUrls,
          android: androidFeedOverride.trim(),
        },
      });
      setHostCfg(res.config);
      setHostStatus(res.status);
      setUpstreamBaseUrl(res.config.upstreamBaseUrl);
      setAndroidFeedOverride(res.config.platformUrls?.android ?? '');
      setIntervalMin(String(res.config.autoCheckIntervalMinutes));
      pushToast(bi('更新源配置已保存并热生效', 'Update backend config saved live', lang), 'success');
    } catch (err) {
      pushToast(err instanceof Error ? err.message : String(err), 'danger');
    } finally {
      setHostCfgSaving(false);
    }
  };

  const syncHostUpdates = async () => {
    setHostCfgSyncing(true);
    try {
      const res = await api.syncUpdates({ notify: false });
      setHostStatus(res.status);
      const androidRes = res.results.find((r) => r.platform === 'android');
      if (androidRes?.ok && androidRes.versionName) {
        pushToast(
          bi(
            `已同步最新清单：Android v${androidRes.versionName}`,
            `Synced: Android v${androidRes.versionName}`,
            lang,
          ),
          'success',
        );
      } else {
        pushToast(bi('清单同步完成', 'Manifest sync completed', lang), 'info');
      }
    } catch (err) {
      pushToast(err instanceof Error ? err.message : String(err), 'danger');
    } finally {
      setHostCfgSyncing(false);
    }
  };

  const pushHostUpdateAlert = async () => {
    setHostCfgNotifying(true);
    try {
      const res = await api.notifyUpdates({ platform: 'all', force: true, locale: lang });
      setHostStatus(res.status);
      pushToast(
        bi(
          `已向 ${res.deliveredUsers} 个账号推送更新提醒`,
          `Pushed update alert to ${res.deliveredUsers} user(s)`,
          lang,
        ),
        'success',
      );
    } catch (err) {
      pushToast(err instanceof Error ? err.message : String(err), 'danger');
    } finally {
      setHostCfgNotifying(false);
    }
  };

  useEffect(() => {
    if (!bridge) return;
    let cancelled = false;
    void bridge.app.info().then((i) => {
      if (!cancelled) setDesktopVersion(i.version);
    }).catch(() => undefined);
    void bridge.updater?.getState().then((st) => {
      if (!cancelled) setUpdateState(st);
    }).catch(() => undefined);
    void bridge.updater?.getPreferences().then((prefs) => {
      if (!cancelled) setUpdatePrefs(prefs);
    }).catch(() => undefined);
    const unsub =
      bridge.updater?.onStateChanged((st) => {
        if (!cancelled) setUpdateState(st);
      }) ??
      bridge.app.onUpdateStateChanged?.((st) => {
        if (!cancelled) setUpdateState(st);
      });
    return () => {
      cancelled = true;
      unsub?.();
    };
  }, [bridge]);

  const checkWebManifest = async (opts: { refresh?: boolean; silent?: boolean } = {}) => {
    const seq = ++webManifestSeqRef.current;
    const manifest = await api.getUpdatesManifest('web', { refresh: opts.refresh });
    if (!mountedRef.current || webManifestSeqRef.current !== seq) return;
    const remoteVerRaw =
      manifest && typeof manifest.versionName === 'string'
        ? manifest.versionName.trim()
        : manifest && typeof manifest.version === 'string'
          ? manifest.version.trim()
          : '';
    if (remoteVerRaw && isNewerSemver(remoteVerRaw, WEB_UI_VERSION)) {
      const notes =
        typeof manifest?.releaseNotes === 'string'
          ? manifest.releaseNotes
          : typeof manifest?.notes === 'string'
            ? manifest.notes
            : undefined;
      const notesZh =
        typeof manifest?.releaseNotesZh === 'string' && manifest.releaseNotesZh.trim()
          ? manifest.releaseNotesZh.trim()
          : undefined;
      const notesEn =
        typeof manifest?.releaseNotesEn === 'string' && manifest.releaseNotesEn.trim()
          ? manifest.releaseNotesEn.trim()
          : undefined;
      const rawByLocale = manifest?.releaseNotesByLocale;
      const notesByLocale =
        rawByLocale && typeof rawByLocale === 'object' && !Array.isArray(rawByLocale)
          ? (rawByLocale as Record<string, string>)
          : undefined;
      const downloadUrl =
        typeof manifest?.downloadUrl === 'string'
          ? manifest.downloadUrl
          : typeof manifest?.url === 'string'
            ? manifest.url
            : undefined;
      setWebUpdateAvailable({ version: remoteVerRaw, notes, notesZh, notesEn, notesByLocale, downloadUrl });
      setAppUpdateNotice({
        platform: 'web',
        versionName: remoteVerRaw,
        releaseNotes: notes,
        ...(notesZh ? { releaseNotesZh: notesZh } : {}),
        ...(notesEn ? { releaseNotesEn: notesEn } : {}),
        ...(notesByLocale ? { releaseNotesByLocale: notesByLocale } : {}),
        downloadUrl,
        source: 'auto-check',
      });
      if (!opts.silent) {
        setUpdateInfo(bi(`发现新版本 v${remoteVerRaw}`, `Update available: v${remoteVerRaw}`, lang));
      }
      return;
    }
    setWebUpdateAvailable(null);
    if (appUpdateNotice?.platform === 'web') {
      setAppUpdateNotice(null);
    }
    if (!opts.silent) {
      setUpdateInfo(
        bi(
          `当前为最新 Web 版本 (${WEB_UI_VERSION})`,
          `Web UI is up to date (${WEB_UI_VERSION})`,
          lang,
        ),
      );
    }
  };

  useEffect(() => {
    if (bridge) return;
    void checkWebManifest({ silent: true }).catch(() => undefined);
    return () => {
      webManifestSeqRef.current += 1;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bridge]);

  const applyWebUpdate = async () => {
    if (bridge || webUpdating) return;
    if (isMember) {
      window.location.reload();
      return;
    }
    setWebUpdating(true);
    setWebUpdateError(null);
    try {
      const res = await api.applyWebUpdate();
      setAppUpdateNotice(null);
      setWebUpdateAvailable(null);
      try {
        if (typeof caches !== 'undefined' && typeof caches.keys === 'function') {
          const keys = await caches.keys();
          await Promise.all(keys.map((k) => caches.delete(k)));
        }
      } catch {
        // ignore cache storage errors
      }
      pushToast(
        bi(`Web UI 已更新至 v${res.version}，正在重新加载…`, `Web UI updated to v${res.version}, reloading…`, lang),
        'success',
      );
      window.location.reload();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const isLegacy404 = /\b404\b|not found|unknown/i.test(msg);
      setWebUpdateError(
        isLegacy404
          ? bi(
              '当前连接的 Host 暂不支持自动热更新 Web UI，请升级 Host 或手动刷新页面。',
              'This Host does not support in-app Web UI hot updates yet. Upgrade Host or reload manually.',
              lang,
            )
          : bi(`Web UI 更新失败：${msg}`, `Web UI update failed: ${msg}`, lang),
      );
    } finally {
      setWebUpdating(false);
    }
  };

  const checkUpdates = async () => {
    if (bridge) {
      const res = bridge.updater
        ? await bridge.updater.check()
        : await bridge.app.checkForUpdates();
      setUpdateState(res);
      setUpdateInfo(
        res.available
          ? bi(`发现新版本 ${res.latestVersion}`, `Update available: ${res.latestVersion}`, lang)
          : bi(`已是最新版本 (${res.currentVersion})`, `Up to date (${res.currentVersion})`, lang),
      );
      return;
    }
    await checkWebManifest({ refresh: true, silent: false });
  };

  const downloadUpdate = async () => {
    if (!bridge) return;
    if (bridge.updater?.download) {
      const res = await bridge.updater.download();
      if (res) setUpdateState(res);
      return;
    }
    if (bridge.updater?.install) {
      await bridge.updater.install();
      return;
    }
    const res = await bridge.app.downloadUpdate?.();
    if (res) setUpdateState(res);
  };

  const installUpdate = async () => {
    if (!bridge) return;
    if (bridge.updater) {
      await bridge.updater.quitAndInstall();
    } else {
      await bridge.app.quitAndInstallUpdate?.();
    }
  };

  const hasNewerDesktopUpdate = Boolean(
    bridge &&
      updateState?.available &&
      Boolean(updateState.latestVersion) &&
      updateState.latestVersion !== (desktopVersion ?? updateState.currentVersion),
  );
  const isUpdateBusy =
    updateState?.status === 'downloading' ||
    updateState?.status === 'verifying' ||
    updateState?.status === 'installing';
  const statusPillText = hasNewerDesktopUpdate
    ? bi(`有新版本 v${updateState?.latestVersion}`, `Update v${updateState?.latestVersion}`, lang)
    : !bridge && webUpdateAvailable
      ? bi(`有新版本 v${webUpdateAvailable.version}`, `Update v${webUpdateAvailable.version}`, lang)
    : updateState?.status === 'installing'
      ? bi('正在安装并重启…', 'Installing…', lang)
      : updateState?.status === 'verifying'
        ? bi('校验中…', 'Verifying…', lang)
        : updateState?.status === 'downloaded'
          ? bi('已就绪待安装', 'Ready to install', lang)
          : updateState?.status === 'downloading'
            ? bi('下载中…', 'Downloading…', lang)
            : updateState?.status === 'checking'
              ? bi('检查中…', 'Checking…', lang)
              : bi('已是最新', 'Up to date', lang);
  const updateModeLabel =
    updateState?.updateKind === 'asar-delta' || updateState?.updateKind === 'zip-delta' || updateState?.usedDelta
      ? bi('增量更新', 'Delta Update', lang)
      : updateState?.updateKind === 'asar-full'
        ? bi('轻量包更新', 'Lite Bundle', lang)
        : bi('完整更新', 'Full Update', lang);
  const formatMiB = (bytes?: number) => {
    if (!bytes || !Number.isFinite(bytes)) return '0 MB';
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  };
  const safeManualDownloadUrl = safeHttpUrl(updateState?.downloadUrl);
  const safeWebDownloadUrl = safeHttpUrl(webUpdateAvailable?.downloadUrl);

  return (
    <div data-testid="settings-panel-about" className="space-y-4">
      <div className="p-5 rounded-[16px] bg-[var(--rok-bg-card)] border border-[var(--rok-border)] space-y-4">
        {/* Clean monochrome header — no side logo, no dark hero banner */}
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div className="min-w-0 space-y-1">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="text-[16px] font-semibold text-[var(--rok-text-primary)] tracking-tight">
                RokBot
              </span>
              <span className="h-5 px-2 rounded-full border border-[var(--rok-border)] bg-[var(--rok-bg-surface-2)] text-[11px] font-medium text-[var(--rok-text-secondary)] inline-flex items-center">
                {statusPillText}
              </span>
            </div>
            <div data-testid="settings-version-line" className="text-[12px] text-[var(--rok-text-muted)] font-mono tabular-nums">
              Web UI {WEB_UI_VERSION}{desktopVersion ? ` · Desktop ${desktopVersion}` : ''}
              {hostVersion ? ` · Host ${hostVersion}` : ''}
            </div>
            <div className="text-[11.5px] text-[var(--rok-text-muted)]">
              {bi(
                '私有部署多端原生工作区 · AGPL-3.0-or-later + No Claude',
                'Self-hosted multi-platform workspace · AGPL-3.0-or-later + No Claude',
                lang,
              )}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <button
              type="button"
              data-testid="settings-check-updates-btn"
              data-setting-item-id="updates.check"
              onClick={() => void checkUpdates()}
              className="h-8 px-4 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer hover:opacity-90 transition"
            >
              <Download className="w-3.5 h-3.5" />
              <span>{bi('检查更新', 'Check for updates', lang)}</span>
            </button>

            {!bridge && webUpdateAvailable && (
              <button
                type="button"
                data-testid="settings-reload-web-update-btn"
                disabled={webUpdating}
                onClick={() => void applyWebUpdate()}
                className="h-8 px-3.5 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer hover:opacity-90 disabled:opacity-60 disabled:cursor-not-allowed transition"
              >
                {webUpdating && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                <span>
                  {isMember
                    ? bi('刷新页面', 'Reload Page', lang)
                    : webUpdating
                      ? bi('正在更新…', 'Updating…', lang)
                      : bi('立即更新', 'Update Now', lang)}
                </span>
              </button>
            )}

            {hasNewerDesktopUpdate && updateState?.status !== 'downloaded' && (
              <button
                type="button"
                data-testid="settings-download-update-btn"
                disabled={isUpdateBusy}
                onClick={() => void downloadUpdate()}
                className="h-8 px-3.5 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer hover:opacity-90 disabled:opacity-60 disabled:cursor-not-allowed transition"
              >
                {isUpdateBusy && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                <span>
                  {updateState?.status === 'error'
                    ? bi('重试更新', 'Retry Update', lang)
                    : isUpdateBusy
                      ? bi('更新中…', 'Updating…', lang)
                      : bi('立即更新', 'Update Now', lang)}
                </span>
              </button>
            )}

            {bridge && updateState?.status === 'downloaded' && (
              <button
                type="button"
                data-testid="settings-install-update-btn"
                onClick={() => void installUpdate()}
                className="h-8 px-3.5 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-xs font-medium cursor-pointer hover:opacity-90 transition"
              >
                {bi('重启并安装', 'Restart & Install', lang)}
              </button>
            )}
          </div>
        </div>

        {isUpdateBusy && (
          <div
            data-testid="settings-update-progress"
            className="p-3 rounded-[12px] bg-[var(--rok-bg-surface-2)] border border-[var(--rok-border-subtle)] space-y-2 text-xs"
          >
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 min-w-0">
                <Loader2 className="w-3.5 h-3.5 animate-spin text-[var(--rok-text-primary)] shrink-0" />
                <span className="font-medium text-[var(--rok-text-primary)] truncate">
                  {updateState?.status === 'installing'
                    ? bi('更新完成，正在自动重启…', 'Applying update and restarting…', lang)
                    : updateState?.status === 'verifying'
                      ? bi('正在校验更新包完整性…', 'Verifying update integrity…', lang)
                      : bi(
                          `正在应用内下载${updateState?.usedDelta ? '增量' : ''}更新…`,
                          `Downloading ${updateState?.usedDelta ? 'delta ' : ''}update in app…`,
                          lang,
                        )}
                </span>
              </div>
              <span className="px-1.5 py-0.5 rounded bg-[var(--rok-bg-card)] border border-[var(--rok-border)] text-[10.5px] font-medium text-[var(--rok-text-secondary)] shrink-0">
                {updateModeLabel}
              </span>
            </div>
            <div className="h-1.5 w-full rounded-full bg-[var(--rok-bg-card)] overflow-hidden">
              <div
                className="h-full rounded-full bg-[var(--rok-accent)] transition-[width] duration-200"
                style={{ width: `${Math.max(4, Math.min(100, updateState?.progressPercent ?? 0))}%` }}
              />
            </div>
            <div className="flex items-center justify-between text-[11px] text-[var(--rok-text-muted)] tabular-nums">
              <span>{`${Math.round(updateState?.progressPercent ?? 0)}%`}</span>
              <span>
                {updateState?.downloadedBytes
                  ? `${formatMiB(updateState.downloadedBytes)}${
                      updateState.totalBytes ? ` / ${formatMiB(updateState.totalBytes)}` : ''
                    }`
                  : ''}
              </span>
            </div>
          </div>
        )}

        {updateState?.status === 'error' && updateState.error && (
          <div className="text-xs text-[var(--rok-danger)] flex flex-wrap items-center justify-between gap-2">
            <span>{updateState.error}</span>
            {safeManualDownloadUrl && (
              <a
                href={safeManualDownloadUrl}
                target="_blank"
                rel="noreferrer"
                className="underline underline-offset-2 text-[var(--rok-text-secondary)] hover:text-[var(--rok-text-primary)]"
              >
                {bi('手动下载安装包', 'Download manually', lang)}
              </a>
            )}
          </div>
        )}

        {!bridge && webUpdateAvailable && isMember && (
          <div className="text-xs text-[var(--rok-text-secondary)]">
            {bi(
              `发现新版本 v${webUpdateAvailable.version}，请联系管理员更新 Host 后刷新页面。`,
              `Update v${webUpdateAvailable.version} is available. Ask an admin to update the Host, then reload.`,
              lang,
            )}
          </div>
        )}

        {!bridge && webUpdateError && (
          <div
            data-testid="settings-web-update-error"
            className="text-xs text-[var(--rok-danger)] flex flex-wrap items-center justify-between gap-2"
          >
            <span>{webUpdateError}</span>
            <div className="flex items-center gap-3 shrink-0">
              <button
                type="button"
                onClick={() => window.location.reload()}
                className="underline underline-offset-2 text-[var(--rok-text-secondary)] hover:text-[var(--rok-text-primary)] cursor-pointer"
              >
                {bi('仅刷新页面', 'Reload only', lang)}
              </button>
              {safeWebDownloadUrl && (
                <a
                  href={safeWebDownloadUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="underline underline-offset-2 text-[var(--rok-text-secondary)] hover:text-[var(--rok-text-primary)]"
                >
                  {bi('下载更新包', 'Download bundle', lang)}
                </a>
              )}
            </div>
          </div>
        )}

        {updateInfo && (
          <div className="text-xs text-[var(--rok-text-secondary)] flex items-center gap-1.5">
            <CheckCircle2 className="w-3.5 h-3.5 text-[var(--rok-text-secondary)] shrink-0" />
            <span>{updateInfo}</span>
          </div>
        )}

        {bridge && (
          <div
            data-testid="settings-updater-prefs"
            data-setting-item-id="updates.channel"
            className="pt-3 border-t border-[var(--rok-border-subtle)] space-y-2.5 text-xs"
          >
            <div className="flex items-center justify-between gap-2">
              <span className="font-medium text-[var(--rok-text-primary)]">{bi('更新频道', 'Release Channel', lang)}</span>
              <RokBotSelect
                size="pill"
                testId="settings-updater-channel-select"
                value={updatePrefs.track}
                options={[
                  { value: 'update', label: 'Update' },
                  { value: 'stable', label: 'Stable' },
                  { value: 'beta', label: 'Beta' },
                ]}
                onChange={(val) => {
                  const track = val as DesktopUpdateTrack;
                  setUpdatePrefs((p) => ({ ...p, track }));
                  void (bridge.updater?.setChannel(track) ?? bridge.app.setUpdatePreferences?.({ track }));
                }}
                className="rounded-lg"
              />
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="font-medium text-[var(--rok-text-primary)]">{bi('空闲时自动更新', 'Auto-check & update when idle', lang)}</span>
              <RokBotSwitch
                testId="settings-updater-autocheck-switch"
                checked={updatePrefs.autoUpdateWhenIdle}
                onChange={(checked) => {
                  setUpdatePrefs((p) => ({ ...p, autoUpdateWhenIdle: checked }));
                  void (bridge.updater?.setAutoCheck(checked) ?? bridge.app.setUpdatePreferences?.({ autoUpdateWhenIdle: checked }));
                }}
              />
            </div>
          </div>
        )}

        <div className="pt-3 border-t border-[var(--rok-border-subtle)] flex flex-wrap items-center gap-2">
          <button
            type="button"
            data-testid="settings-replay-onboarding-btn"
            data-setting-item-id="updates.onboarding"
            onClick={() => {
              closeSettings();
              setOnboardingOpen(true);
            }}
            className="h-7 px-3 rounded-full border border-[var(--rok-border)] bg-transparent hover:bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-secondary)] hover:text-[var(--rok-text-primary)] text-[11.5px] font-medium inline-flex items-center gap-1.5 cursor-pointer transition"
          >
            <Sparkles className="w-3 h-3" />
            <span>{bi('重新查看新手引导', 'Replay Onboarding Tour', lang)}</span>
          </button>

          {!isMember && (
          <button
            type="button"
            data-testid="updates-open-host-admin-btn"
            onClick={() => void openHostAdminUrl(activeAccount?.gatewayUrl)}
            className="h-7 px-3 rounded-full border border-[var(--rok-border)] bg-transparent hover:bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-secondary)] hover:text-[var(--rok-text-primary)] text-[11.5px] font-medium cursor-pointer transition"
          >
            {bi('Host Admin (/admin/)', 'Host Admin (/admin/)', lang)}
          </button>
          )}
        </div>
      </div>

      <div
        data-testid="settings-changelog-card"
        data-setting-item-id="updates.changelog"
        className="p-5 rounded-[16px] bg-[var(--rok-bg-card)] border border-[var(--rok-border)] space-y-3"
      >
        <div className="text-[14px] font-semibold text-[var(--rok-text-primary)]">
          {bi('更新日志', 'Changelog', lang)}
        </div>
        <ChangelogList
          maxInitial={2}
          compact
          latestRemoteVersion={
            hasNewerDesktopUpdate
              ? updateState?.latestVersion
              : !bridge && webUpdateAvailable
                ? webUpdateAvailable.version
                : null
          }
          latestRemoteNotes={
            hasNewerDesktopUpdate
              ? updateState?.notes
              : !bridge && webUpdateAvailable
                ? webUpdateAvailable.notes
                : null
          }
          latestRemoteNotesZh={
            hasNewerDesktopUpdate
              ? updateState?.notesZh
              : !bridge && webUpdateAvailable
                ? webUpdateAvailable.notesZh
                : null
          }
          latestRemoteNotesEn={
            hasNewerDesktopUpdate
              ? updateState?.notesEn
              : !bridge && webUpdateAvailable
                ? webUpdateAvailable.notesEn
                : null
          }
          latestRemoteNotesByLocale={
            hasNewerDesktopUpdate
              ? updateState?.notesByLocale
              : !bridge && webUpdateAvailable
                ? webUpdateAvailable.notesByLocale
                : null
          }
        />
      </div>

      {!isMember && canEditHostCfg && adminOverview && (
        <div
          data-testid="admin-remote-update-center"
          data-setting-item-id="updates.admin-center"
          className="p-5 rounded-[18px] bg-[var(--rok-bg-card)] border border-[var(--rok-border)] space-y-4 text-xs"
        >
          <div className="flex items-start justify-between gap-3">
            <div>
              <div className="text-[14px] font-semibold text-[var(--rok-text-primary)]">
                {bi('管理员远程更新中心', 'Admin Remote Update Center', lang)}
              </div>
              <p className="text-[var(--rok-text-muted)] mt-0.5">
                {bi(
                  '可在任意端无感更新 Host 服务端、热更新 Web UI，或远程更新已连接的桌面端并自动重启。',
                  'Seamlessly update Host, hot-update Web UI, or remotely update and restart connected desktop clients.',
                  lang,
                )}
              </p>
            </div>
            <button
              type="button"
              data-testid="admin-updates-refresh-btn"
              onClick={() => void refreshAdminOverview()}
              className="h-7 px-3 rounded-full border border-[var(--rok-border)] hover:bg-[var(--rok-bg-surface-2)] text-[11px] font-medium shrink-0 cursor-pointer"
            >
              {bi('刷新', 'Refresh', lang)}
            </button>
          </div>

          {(() => {
            const hostCanUpdate = hasAvailableRemoteUpdate(adminOverview.host);
            const webCanUpdate = hasAvailableRemoteUpdate(adminOverview.web);
            const hostBtnDisabled = hostUpdating || !hostCanUpdate;
            const webBtnDisabled = remoteWebUpdating || !webCanUpdate;
            const disabledPrimaryCls =
              'bg-black/8 dark:bg-white/10 border border-[var(--rok-border)] text-[var(--rok-text-muted)] cursor-not-allowed';
            const enabledPrimaryCls =
              'bg-[var(--rok-accent)] text-[var(--rok-accent-text)] hover:opacity-90 cursor-pointer';
            return (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            <div className="p-3.5 rounded-xl bg-[var(--rok-bg-surface-2)] border border-[var(--rok-border-subtle)] flex items-center justify-between gap-3">
              <div className="min-w-0">
                <div className="font-semibold text-[var(--rok-text-primary)]">
                  {bi('Host 服务端', 'Host Server', lang)}
                </div>
                <div className="text-[11px] font-mono text-[var(--rok-text-muted)] mt-0.5">
                  v{adminOverview.host.currentVersion}
                  {adminOverview.host.latestVersion ? ` → v${adminOverview.host.latestVersion}` : ''}
                </div>
                {hostUpdatingNotice && (
                  <div className="text-[11px] text-[var(--rok-text-secondary)] mt-1">{hostUpdatingNotice}</div>
                )}
              </div>
              <button
                type="button"
                data-testid="admin-apply-host-update-btn"
                disabled={hostBtnDisabled}
                title={!hostCanUpdate ? bi('当前已是最新版本', 'Already up to date', lang) : undefined}
                onClick={() => void triggerSeamlessHostUpdate()}
                className={`h-7 px-3 rounded-full text-[11px] font-medium shrink-0 transition ${
                  hostBtnDisabled ? disabledPrimaryCls : enabledPrimaryCls
                }`}
              >
                {hostUpdating ? bi('更新中…', 'Updating…', lang) : bi('无感更新 Host', 'Update Host', lang)}
              </button>
            </div>

            <div className="p-3.5 rounded-xl bg-[var(--rok-bg-surface-2)] border border-[var(--rok-border-subtle)] flex items-center justify-between gap-3">
              <div className="min-w-0">
                <div className="font-semibold text-[var(--rok-text-primary)]">Web UI</div>
                <div className="text-[11px] font-mono text-[var(--rok-text-muted)] mt-0.5">
                  v{adminOverview.web.currentVersion}
                  {adminOverview.web.latestVersion ? ` → v${adminOverview.web.latestVersion}` : ''}
                </div>
              </div>
              <button
                type="button"
                data-testid="admin-apply-web-update-btn"
                disabled={webBtnDisabled}
                title={!webCanUpdate ? bi('当前已是最新版本', 'Already up to date', lang) : undefined}
                onClick={() => void triggerRemoteWebUpdate()}
                className={`h-7 px-3 rounded-full text-[11px] font-medium shrink-0 transition ${
                  webBtnDisabled ? disabledPrimaryCls : enabledPrimaryCls
                }`}
              >
                {remoteWebUpdating ? bi('更新中…', 'Updating…', lang) : bi('热更新 Web UI', 'Update Web UI', lang)}
              </button>
            </div>
          </div>
            );
          })()}

          <div className="space-y-2">
            <div className="font-medium text-[var(--rok-text-secondary)]">
              {bi('已安装桌面端设备', 'Connected Desktop Clients', lang)} ({adminOverview.computers.length})
            </div>
            {adminOverview.computers.length === 0 ? (
              <div className="p-3 rounded-xl bg-[var(--rok-bg-surface-2)] border border-[var(--rok-border-subtle)] text-[var(--rok-text-muted)]">
                {bi('暂无已注册的桌面端电脑', 'No registered desktop computers yet', lang)}
              </div>
            ) : (
              <div className="space-y-2">
                {adminOverview.computers.map((pc) => {
                  const pcCanUpdate = hasAvailableRemoteUpdate({
                    currentVersion: pc.appVersion,
                    latestVersion: pc.latestVersion,
                    updateAvailable: pc.updateAvailable,
                  });
                  const trimmedAppVersion = typeof pc.appVersion === 'string' ? pc.appVersion.trim() : '';
                  const hasValidSemver = /^v?\d+\.\d+/i.test(trimmedAppVersion);
                  const isLegacyLinuxVersion =
                    hasValidSemver && compareSemver(trimmedAppVersion, '0.2.0') < 0;
                  const isLegacyLinuxError =
                    typeof pc.updateError === 'string' &&
                    /not implemented for platform:\s*linux/i.test(pc.updateError);
                  const needsManualLinuxUpdate =
                    pc.normalizedPlatform === 'linux' &&
                    (isLegacyLinuxVersion || (!hasValidSemver && isLegacyLinuxError));
                  const visibleUpdateError =
                    pc.normalizedPlatform === 'linux' &&
                    hasValidSemver &&
                    !isLegacyLinuxVersion &&
                    isLegacyLinuxError
                      ? null
                      : pc.updateError;
                  const pcInProgress =
                    remoteComputerBusyId === pc.id ||
                    pc.updateState === 'downloading' ||
                    pc.updateState === 'verifying' ||
                    pc.updateState === 'installing';
                  const pcBtnDisabled = pcInProgress || !pcCanUpdate || needsManualLinuxUpdate;
                  const manualLinuxHint = bi(
                    'Linux v0.2.0 以前版本不支持远程自动更新，请在该设备手动升级一次至 v0.2.0 后即可启用。',
                    'Linux clients below v0.2.0 do not support remote auto-update. Manually upgrade this device to v0.2.0 once to enable it.',
                    lang,
                  );
                  return (
                  <div
                    key={pc.id}
                    data-testid={`admin-computer-update-row-${pc.id}`}
                    className="p-3 rounded-xl bg-[var(--rok-bg-surface-2)] border border-[var(--rok-border-subtle)] flex items-center justify-between gap-3"
                  >
                    <div className="min-w-0 space-y-0.5">
                      <div className="flex items-center gap-2 min-w-0">
                        <span
                          className={`w-2 h-2 rounded-full shrink-0 ${pc.online ? 'bg-emerald-500' : 'bg-[var(--rok-text-muted)] opacity-40'}`}
                        />
                        <span className="font-semibold text-[var(--rok-text-primary)] truncate">{pc.label}</span>
                        <span className="text-[10.5px] uppercase text-[var(--rok-text-muted)] shrink-0">
                          {pc.normalizedPlatform}
                        </span>
                      </div>
                      <div className="text-[11px] font-mono text-[var(--rok-text-muted)]">
                        {pc.appVersion ? `v${pc.appVersion}` : bi('未知版本', 'Unknown', lang)}
                        {pc.latestVersion ? ` → v${pc.latestVersion}` : ''}
                        {pc.updateState && pc.updateState !== 'idle' && pc.updateState !== 'up_to_date'
                          ? ` · ${pc.updateState}${pc.updateProgress > 0 ? ` ${pc.updateProgress}%` : ''}`
                          : ''}
                      </div>
                      {needsManualLinuxUpdate && (pcCanUpdate || isLegacyLinuxError) ? (
                        <div className="text-[10.5px] text-amber-600 dark:text-amber-400">
                          {manualLinuxHint}
                        </div>
                      ) : visibleUpdateError ? (
                        <div className="text-[10.5px] text-[var(--rok-danger)] truncate">{visibleUpdateError}</div>
                      ) : null}
                    </div>
                    <button
                      type="button"
                      data-testid={`admin-apply-computer-update-${pc.id}`}
                      disabled={pcBtnDisabled}
                      title={
                        needsManualLinuxUpdate && pcCanUpdate
                          ? manualLinuxHint
                          : !pcCanUpdate
                            ? bi('当前已是最新版本', 'Already up to date', lang)
                            : undefined
                      }
                      onClick={() => void triggerRemoteComputerUpdate(pc.id, pc.latestVersion)}
                      className={`h-7 px-3 rounded-full border border-[var(--rok-border)] text-[11px] font-medium shrink-0 transition ${
                        pcBtnDisabled
                          ? 'bg-black/8 dark:bg-white/10 text-[var(--rok-text-muted)] cursor-not-allowed'
                          : 'bg-[var(--rok-bg-card)] text-[var(--rok-text-primary)] hover:bg-[var(--rok-bg-surface)] cursor-pointer'
                      }`}
                    >
                      {remoteComputerBusyId === pc.id
                        ? bi('下发中…', 'Sending…', lang)
                        : needsManualLinuxUpdate && pcCanUpdate
                          ? bi('需手动更新', 'Manual Update', lang)
                          : bi('更新并重启', 'Update & Restart', lang)}
                    </button>
                  </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      )}

      {!isMember && !hostCfgLoading && hostCfg && (
      <div
        data-testid="host-updates-config-card"
        className="p-5 rounded-[18px] bg-[var(--rok-bg-card)] border border-[var(--rok-border)] space-y-4 text-xs"
      >
        <div className="flex items-start justify-between gap-3">
          <div>
            <div className="text-[14px] font-semibold text-[var(--rok-text-primary)]">
              {bi('Host 更新后端配置', 'Host Update Backend', lang)}
            </div>
            <p className="text-[var(--rok-text-muted)] mt-0.5">
              {bi(
                '统一配置 Cloudflare 更新域名、增量更新清单同步与实时推送提醒，修改后热生效无需重启 Host。',
                'Configure Cloudflare update origin, incremental delta sync, and live push alerts with zero Host restart.',
                lang,
              )}
            </p>
          </div>
          {canEditHostCfg && (
            <RokBotSwitch
              testId="host-updates-enabled-switch"
              checked={hostCfg.enabled}
              onChange={(checked) => setHostCfg((prev) => (prev ? { ...prev, enabled: checked } : prev))}
            />
          )}
        </div>

            {/* Live platform status cards */}
            {hostStatus && (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                {(['android', 'ios', 'mac', 'win', 'web'] as const).map((plat) => {
                  const st = hostStatus.platforms[plat];
                  const safePlatformDownloadUrl = safeHttpUrl(st?.downloadUrl);
                  const label =
                    plat === 'android'
                      ? 'Android'
                      : plat === 'ios'
                        ? 'iOS'
                        : plat === 'mac'
                          ? 'macOS'
                          : plat === 'win'
                            ? 'Windows'
                            : 'Web';
                  return (
                    <div
                      key={plat}
                      data-testid={`host-updates-status-${plat}`}
                      className="p-3 rounded-xl bg-[var(--rok-bg-surface-2)] border border-[var(--rok-border-subtle)] space-y-1"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-semibold text-[var(--rok-text-primary)]">{label}</span>
                        <span className="text-[11px] font-mono text-[var(--rok-text-secondary)]">
                          {st?.versionName
                            ? `v${st.versionName}${st.versionCode ? ` (${st.versionCode})` : ''}`
                            : '—'}
                        </span>
                      </div>
                      <div className="text-[11px] text-[var(--rok-text-muted)]">
                        {(st?.deltaCount ?? 0) > 0
                          ? bi(`${st.deltaCount} 个 RBDELTA1 增量包`, `${st.deltaCount} RBDELTA1 delta(s)`, lang)
                          : st?.fetchedAt
                            ? bi(`已同步`, `Synced`, lang)
                            : bi('待同步', 'Not synced', lang)}
                      </div>
                      {safePlatformDownloadUrl && (
                        <a
                          href={safePlatformDownloadUrl}
                          target="_blank"
                          rel="noreferrer"
                          className="inline-flex items-center gap-1 text-[11px] font-medium underline underline-offset-2 text-[var(--rok-text-primary)]"
                        >
                          <Download className="w-3 h-3" />
                          <span>{bi('直链下载', 'Direct Download', lang)}</span>
                        </a>
                      )}
                      {st?.lastError && (
                        <div className="text-[10px] text-amber-600 truncate" title={st.lastError}>
                          {st.lastError}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}

            {canEditHostCfg ? (
              <div className="space-y-3 pt-1">
                <div className="space-y-1">
                  <label className="font-medium text-[var(--rok-text-secondary)]">
                    {bi('上游更新域名 (Cloudflare R2 / 自定义)', 'Upstream Update Base URL', lang)}
                  </label>
                  <div className="flex gap-2">
                    <input
                      data-testid="host-updates-upstream-input"
                      type="url"
                      value={upstreamBaseUrl}
                      onChange={(e) => setUpstreamBaseUrl(e.target.value)}
                      placeholder="https://updates.rokbot.cosfoc.com"
                      className="flex-1 h-9 px-3 rounded-xl bg-[var(--rok-bg-surface-2)] border border-[var(--rok-border-subtle)] outline-none font-mono text-[12px]"
                    />
                    <button
                      type="button"
                      onClick={() => setUpstreamBaseUrl('https://updates.rokbot.cosfoc.com')}
                      className="h-9 px-3 rounded-xl border border-[var(--rok-border)] hover:bg-[var(--rok-bg-surface-2)] text-[11px] font-medium shrink-0 cursor-pointer"
                    >
                      {bi('默认 CF', 'CF Default', lang)}
                    </button>
                  </div>
                </div>

                <div className="space-y-1">
                  <label className="font-medium text-[var(--rok-text-secondary)]">
                    {bi('Android 清单自定义 URL（可选覆盖）', 'Android Manifest Override (optional)', lang)}
                  </label>
                  <input
                    data-testid="host-updates-android-url-input"
                    type="url"
                    value={androidFeedOverride}
                    onChange={(e) => setAndroidFeedOverride(e.target.value)}
                    placeholder={`${upstreamBaseUrl.replace(/\/+$/, '')}/android.json`}
                    className="w-full h-9 px-3 rounded-xl bg-[var(--rok-bg-surface-2)] border border-[var(--rok-border-subtle)] outline-none font-mono text-[12px]"
                  />
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-medium">{bi('发布频道', 'Channel', lang)}</span>
                    <RokBotSelect
                      size="sm"
                      testId="host-updates-track-select"
                      value={hostCfg.track}
                      options={[
                        { value: 'stable', label: 'Stable' },
                        { value: 'beta', label: 'Beta' },
                      ]}
                      onChange={(val) =>
                        setHostCfg((prev) =>
                          prev ? { ...prev, track: val === 'beta' ? 'beta' : 'stable' } : prev,
                        )
                      }
                    />
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-medium">{bi('轮询间隔 (分钟)', 'Poll Interval (min)', lang)}</span>
                    <input
                      data-testid="host-updates-interval-input"
                      type="number"
                      min={5}
                      max={1440}
                      value={intervalMin}
                      onChange={(e) => setIntervalMin(e.target.value)}
                      className="w-20 h-8 px-2.5 rounded-lg bg-[var(--rok-bg-surface-2)] outline-none text-right font-mono"
                    />
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-medium">{bi('自动检测更新', 'Auto-check Upstream', lang)}</span>
                    <RokBotSwitch
                      testId="host-updates-autocheck-switch"
                      checked={hostCfg.autoCheckEnabled}
                      onChange={(checked) =>
                        setHostCfg((prev) => (prev ? { ...prev, autoCheckEnabled: checked } : prev))
                      }
                    />
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-medium">{bi('发现新版本自动推送', 'Auto-push Update Alerts', lang)}</span>
                    <RokBotSwitch
                      testId="host-updates-autopush-switch"
                      checked={hostCfg.autoPushEnabled}
                      onChange={(checked) =>
                        setHostCfg((prev) => (prev ? { ...prev, autoPushEnabled: checked } : prev))
                      }
                    />
                  </div>
                  <div className="flex items-center justify-between gap-2 sm:col-span-2">
                    <span className="font-medium">
                      {bi('允许 Host/Tailcat 代理下载安装包', 'Allow Host/Tailcat Download Proxy', lang)}
                    </span>
                    <RokBotSwitch
                      testId="host-updates-proxy-switch"
                      checked={hostCfg.allowProxyDownload}
                      onChange={(checked) =>
                        setHostCfg((prev) => (prev ? { ...prev, allowProxyDownload: checked } : prev))
                      }
                    />
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-[var(--rok-border-subtle)]">
                  <button
                    type="button"
                    data-testid="host-updates-save-btn"
                    disabled={hostCfgSaving}
                    onClick={() => void saveHostUpdatesConfig()}
                    className="h-8 px-4 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] font-semibold cursor-pointer disabled:opacity-60"
                  >
                    {hostCfgSaving ? bi('保存中…', 'Saving…', lang) : bi('保存配置', 'Save Config', lang)}
                  </button>
                  <button
                    type="button"
                    data-testid="host-updates-sync-btn"
                    disabled={hostCfgSyncing}
                    onClick={() => void syncHostUpdates()}
                    className="h-8 px-4 rounded-full border border-[var(--rok-border)] hover:bg-[var(--rok-bg-surface-2)] font-semibold cursor-pointer disabled:opacity-60"
                  >
                    {hostCfgSyncing ? bi('同步中…', 'Syncing…', lang) : bi('立即检测同步', 'Sync Now', lang)}
                  </button>
                  <button
                    type="button"
                    data-testid="host-updates-notify-btn"
                    disabled={hostCfgNotifying}
                    onClick={() => void pushHostUpdateAlert()}
                    className="h-8 px-4 rounded-full border border-[var(--rok-border)] hover:bg-[var(--rok-bg-surface-2)] font-semibold cursor-pointer disabled:opacity-60"
                  >
                    {hostCfgNotifying ? bi('推送中…', 'Pushing…', lang) : bi('推送更新通知', 'Push Alert', lang)}
                  </button>
                </div>
              </div>
            ) : (
              <div className="text-[var(--rok-text-muted)]">
                {bi(
                  `当前上游源：${hostCfg.upstreamBaseUrl}（仅管理员可修改）`,
                  `Upstream: ${hostCfg.upstreamBaseUrl} (admin required to edit)`,
                  lang,
                )}
              </div>
            )}
      </div>
      )}
    </div>
  );
};
