import React, { useEffect, useRef, useState } from 'react';
import { RokBotSelect } from '@/components/common/RokBotSelect';
import { TimezonePicker } from '@/components/settings/TimezonePicker';
import {
  DEFAULT_SPOTLIGHT_SHORTCUT,
  ShortcutRecorder,
  formatShortcutDisplay,
  getBuiltinAppShortcutConflicts,
} from './ShortcutRecorder';
import { HostModelPicker, type HostModelCatalogItem } from '@/components/common/HostModelPicker';
import {
  displayModelName,
  favoriteModelKey,
  formatShortContext,
  loadFavoriteModels,
  ModelBrandIcon,
  resolveProfileBrandKey,
  toggleFavoriteModel,
} from '@/components/common/model-brand-icons';
import { enableModelProfileOnHost, fetchProviderCatalogBestEffort } from '@/lib/model-picker-actions';
import { RokBotCheckbox } from '@/components/common/RokBotCheckbox';
import { RokBotDatePicker } from '@/components/common/RokBotDateTimePickers';
import {
  Activity,
  Bell,
  Camera,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Download,
  ExternalLink,
  Eye,
  EyeOff,
  KeyRound,
  LayoutGrid,
  Loader2,
  LogOut,
  Mic,
  Play,
  Plus,
  RefreshCw,
  Search,
  ShieldAlert,
  SlidersHorizontal,
  Star,
  Trash2,
  Upload,
  Volume2,
  X,
} from 'lucide-react';
import { BOT_AVATAR_STYLES, type BotAvatarStyleId } from '@rokbot/design-tokens';
import type {
  EffortLevel,
  ModelRoutingConfig,
  ModelSummaryProfile,
  RouteFallback,
  ScenarioKey,
  UsageReportResponse,
} from '@rokbot/protocol';
import {
  USAGE_COMPOSITION_COLORS,
  formatCacheHitPct,
  formatClockTime,
  formatCompactCount,
  formatDeltaPct,
  formatKindLabel,
  formatLatencyMs,
  formatSpeedTps,
  formatTokenShort,
  resolveRequestCacheHitRate,
  resolveRequestOutputTps,
  usageSeriesColor,
} from '@/lib/usage-palette';
import {
  DiagnosticsTrendChart,
  StageWaterfallChart,
  TokenCompositionBar,
  UsageDonutChart,
  UsageStackedTrendChart,
  type DiagnosticsTrendPoint,
  type StageWaterfallItem,
  type UsageBucketLike,
  type UsageTrendMode,
} from '@/components/usage/UsageCharts';
import { isSimplifiedChinese } from '@rokbot/protocol';
import { LanguageSelect } from '@/components/common/LanguageSelect';
import { bi, type Lang } from '@/lib/i18n';
import { getSafeHttpUrl } from '@/lib/url-safety';
import {
  acquireMicStream,
  listAudioInputDevices,
  readMicPreferences,
  subscribeMicPreferences,
  writeMicPreferences,
  type AudioInputDeviceOption,
  type MicPreferences,
} from '@/lib/mic-capture';
import { SoftwareMicAgc, isMicPermissionDeniedError } from '@/lib/voice-audio';
import { isAdminAccount, isMemberAccount } from '@/lib/permissions';
import { playNotificationSound, SOUND_OPTIONS, triggerHaptic } from '@/lib/sounds';
import type { AppearanceMode, LocaleMode } from '@/lib/theme';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import { api } from '@/transport';
import {
  getDesktopBridge,
  openHostAdminUrl,
  type DesktopMountState,
  type DesktopRuntimePreferences,
  type DesktopSpotlightPrefs,
  type SpotlightHoldPickKey,
} from '@/transport/desktop-bridge';
import { Avatar } from '@/components/common/Avatar';
import {
  ConnectorIconTile,
  resolveModelBrandKey,
} from '@/components/workspace/ConnectorIconTile';
import { RokBotLivingAvatar, resolveAvatarStyle } from '@/components/common/LivingAvatar';
import { Modal } from '@/components/common/Modal';
import { RokBotSwitch } from '@/components/common/RokBotSwitch';

async function fileToResizedPngDataUrl(file: File, targetSize = 256): Promise<string> {
  const readRaw = () =>
    new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result ?? ''));
      reader.onerror = reject;
      reader.readAsDataURL(file);
    });

  if (
    typeof document === 'undefined' ||
    typeof Image === 'undefined' ||
    typeof URL.createObjectURL !== 'function'
  ) {
    return readRaw();
  }
  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      const timer = setTimeout(() => reject(new Error('decode-timeout')), 2000);
      el.onload = () => {
        clearTimeout(timer);
        resolve(el);
      };
      el.onerror = () => {
        clearTimeout(timer);
        reject(new Error('decode-error'));
      };
      el.src = objectUrl;
    });
    const canvas = document.createElement('canvas');
    canvas.width = targetSize;
    canvas.height = targetSize;
    const ctx = canvas.getContext('2d');
    if (!ctx) return readRaw();
    const iw = img.naturalWidth || img.width || targetSize;
    const ih = img.naturalHeight || img.height || targetSize;
    const scale = Math.max(targetSize / iw, targetSize / ih);
    const sw = targetSize / scale;
    const sh = targetSize / scale;
    const sx = (iw - sw) / 2;
    const sy = (ih - sh) / 2;
    ctx.drawImage(img, sx, sy, sw, sh, 0, 0, targetSize, targetSize);
    return canvas.toDataURL('image/png');
  } catch {
    return readRaw();
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

const SCENARIOS: Array<{ key: ScenarioKey; zh: string; en: string }> = [
  { key: 'suggestions', zh: '输入框建议', en: 'Input suggestions' },
  { key: 'summarization', zh: '上下文压缩', en: 'Context summarization' },
  { key: 'memoryExtraction', zh: '记忆提取', en: 'Memory extraction' },
  { key: 'autoReview', zh: '自动审核', en: 'Auto review' },
  { key: 'decisionGate', zh: '快速决策门控', en: 'Decision gate' },
  { key: 'subagent', zh: '子 Agent 执行', en: 'Subagent execution' },
  { key: 'automation', zh: '定时任务', en: 'Automations' },
  { key: 'proactive', zh: '主动互动', en: 'Proactive check-ins' },
  { key: 'voiceCall', zh: '语音通话', en: 'Voice call' },
  { key: 'computerUse', zh: '桌面操控 (CUA)', en: 'Computer use (CUA)' },
];

function isDecisionModelId(id: string): boolean {
  const bare = id.trim().toLowerCase().replace(/^[^/]+\//, '');
  return (
    bare.startsWith('gemini-decision') ||
    bare.includes('-decision-') ||
    bare.endsWith('-decision') ||
    bare.startsWith('omni-moderation') ||
    bare.startsWith('text-moderation') ||
    bare.includes('-moderation') ||
    bare === 'jev-latest' ||
    bare.startsWith('jev-') ||
    bare.includes('llama-guard') ||
    bare.includes('shieldgemma') ||
    bare.includes('rerank')
  );
}

const TIMEZONES = [
  'Asia/Shanghai',
  'Asia/Tokyo',
  'Asia/Singapore',
  'America/Los_Angeles',
  'America/New_York',
  'Europe/London',
  'Europe/Berlin',
  'UTC',
];

export const AccountSettingsPanel: React.FC = () => {
  const lang = useSessionStore((s) => s.lang);
  const profile = useSessionStore((s) => s.profile);
  const accounts = useSessionStore((s) => s.accounts);
  const activeAccount = useSessionStore((s) => s.activeAccount);
  const routeType = useSessionStore((s) => s.routeType);
  const hostSettings = useSessionStore((s) => s.hostSettings);
  const updateHostSettings = useSessionStore((s) => s.updateHostSettings);
  const pair = useSessionStore((s) => s.pair);
  const switchAccount = useSessionStore((s) => s.switchAccount);
  const removeAccount = useSessionStore((s) => s.removeAccount);
  const logout = useSessionStore((s) => s.logout);
  const refreshHostContext = useSessionStore((s) => s.refreshHostContext);
  const agents = useRosterStore((s) => s.agents);
  const closeSettings = useUiStore((s) => s.closeSettings);
  const setAccountSwitcherOpen = useUiStore((s) => s.setAccountSwitcherOpen);
  const pushToast = useUiStore((s) => s.pushToast);

  const [displayName, setDisplayName] = useState(profile.displayName ?? '');
  const [avatarModalOpen, setAvatarModalOpen] = useState(false);
  const [accountManageOpen, setAccountManageOpen] = useState(false);
  const [avatarBusy, setAvatarBusy] = useState(false);

  const [pwModalOpen, setPwModalOpen] = useState(false);
  const [curPw, setCurPw] = useState('');
  const [newPw, setNewPw] = useState('');
  const [confirmPw, setConfirmPw] = useState('');
  const [showCurPw, setShowCurPw] = useState(false);
  const [showNewPw, setShowNewPw] = useState(false);
  const [showConfirmPw, setShowConfirmPw] = useState(false);
  const [revokeOtherDevices, setRevokeOtherDevices] = useState(false);

  const bridge = getDesktopBridge();
  const [runtimePrefs, setRuntimePrefs] = useState<DesktopRuntimePreferences>(() => ({
    spellCheckEnabled: bridge?.bootSnapshot?.preferences?.runtime?.spellCheckEnabled ?? true,
    hardwareAccelerationEnabled:
      bridge?.bootSnapshot?.preferences?.runtime?.hardwareAccelerationEnabled ?? true,
    openAtLogin: bridge?.bootSnapshot?.preferences?.openAtLogin ?? false,
    restartRequired: false,
  }));
  const [mainBotId, setMainBotId] = useState<string>(hostSettings.mainAgentId ?? '');

  useEffect(() => {
    setMainBotId(hostSettings.mainAgentId ?? '');
  }, [hostSettings.mainAgentId]);

  useEffect(() => {
    if (!bridge) return;
    let cancelled = false;
    void Promise.all([
      bridge.app.getRuntimePreferences?.().catch(() => null),
      bridge.app.getOpenAtLogin?.().catch(() => null),
    ]).then(([rt, login]) => {
      if (cancelled) return;
      setRuntimePrefs((prev) => ({
        ...prev,
        ...(rt ?? {}),
        ...(typeof login === 'boolean' ? { openAtLogin: login } : {}),
      }));
    });
    return () => {
      cancelled = true;
    };
  }, [bridge]);
  const [pwBusy, setPwBusy] = useState(false);

  const [signOutConfirmOpen, setSignOutConfirmOpen] = useState(false);
  const [removeAccountTarget, setRemoveAccountTarget] = useState<{ id: string; label: string } | null>(null);

  const [addAccountOpen, setAddAccountOpen] = useState(false);
  const [addHostUrl, setAddHostUrl] = useState(
    activeAccount?.gatewayUrl ||
      (typeof window !== 'undefined' && window.location.protocol.startsWith('http')
        ? window.location.origin
        : 'http://192.168.31.169:18990'),
  );
  useEffect(() => {
    if (activeAccount?.gatewayUrl) {
      setAddHostUrl(activeAccount.gatewayUrl);
    }
  }, [activeAccount?.gatewayUrl]);
  const [addUsername, setAddUsername] = useState('');
  const [addPassword, setAddPassword] = useState('');
  const [addBusy, setAddBusy] = useState(false);
  const [addError, setAddError] = useState<string | null>(null);

  useEffect(() => {
    setDisplayName(profile.displayName ?? '');
  }, [profile.displayName]);

  const handleSaveProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const trimmed = displayName.trim();
      await api.updateProfile({
        displayName: trimmed,
        avatarDataUrl: profile.avatarDataUrl ?? null,
      });
      useSessionStore.setState((s) => ({
        profile: { ...s.profile, displayName: trimmed },
      }));
      await refreshHostContext();
      pushToast(bi('个人资料已保存', 'Profile saved', lang), 'success');
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Failed', 'danger');
    }
  };

  const handleUploadUserAvatar = async (file: File) => {
    setAvatarBusy(true);
    try {
      const dataUrl = await fileToResizedPngDataUrl(file, 256);
      useSessionStore.setState((s) => ({
        profile: { ...s.profile, avatarDataUrl: dataUrl },
      }));
      await api.updateProfile({
        displayName: displayName.trim() || profile.displayName || '',
        avatarDataUrl: dataUrl,
      });
      await refreshHostContext();
      setAvatarModalOpen(false);
      pushToast(bi('个人头像已更新', 'Profile photo updated', lang), 'success');
    } catch (err) {
      pushToast(err instanceof Error ? err.message : bi('上传失败', 'Upload failed', lang), 'danger');
    } finally {
      setAvatarBusy(false);
    }
  };

  const handleRemoveUserAvatar = async () => {
    setAvatarBusy(true);
    try {
      useSessionStore.setState((s) => ({
        profile: { ...s.profile, avatarDataUrl: null },
      }));
      await api.updateProfile({
        displayName: displayName.trim() || profile.displayName || '',
        avatarDataUrl: null,
      });
      await refreshHostContext();
      setAvatarModalOpen(false);
      pushToast(bi('个人头像已移除', 'Profile photo removed', lang), 'info');
    } catch (err) {
      pushToast(err instanceof Error ? err.message : bi('移除失败', 'Remove failed', lang), 'danger');
    } finally {
      setAvatarBusy(false);
    }
  };

  const handleChangePassword = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!curPw || !newPw) return;
    if (confirmPw && confirmPw !== newPw) {
      pushToast(bi('两次输入的新密码不一致', 'New passwords do not match', lang), 'warning');
      return;
    }
    setPwBusy(true);
    try {
      const res = await api.changePassword(curPw, newPw, revokeOtherDevices);
      setCurPw('');
      setNewPw('');
      setConfirmPw('');
      setShowCurPw(false);
      setShowNewPw(false);
      setShowConfirmPw(false);
      setRevokeOtherDevices(false);
      setPwModalOpen(false);
      const revoked = (res as { revokedDevicesCount?: number } | undefined)?.revokedDevicesCount ?? 0;
      pushToast(
        revoked > 0
          ? bi(`密码已更新（已注销其他 ${revoked} 台设备）`, `Password updated (${revoked} other devices revoked)`, lang)
          : bi('密码已更新', 'Password updated', lang),
        'success',
      );
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Failed', 'danger');
    } finally {
      setPwBusy(false);
    }
  };

  const handleAddAccount = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedUrl = addHostUrl.trim();
    if (!trimmedUrl || !addPassword) return;
    setAddBusy(true);
    setAddError(null);
    try {
      await pair({
        gatewayUrl: trimmedUrl,
        password: addPassword,
        ...(addUsername.trim() ? { username: addUsername.trim() } : {}),
      });
      setAddUsername('');
      setAddPassword('');
      setAddAccountOpen(false);
      void Promise.all([refreshHostContext(), useRosterStore.getState().loadAgents()]);
      pushToast(bi('已添加并切换到新账号', 'Added & switched to account', lang), 'success');
    } catch (err) {
      setAddError(err instanceof Error ? err.message : bi('登录失败', 'Sign in failed', lang));
    } finally {
      setAddBusy(false);
    }
  };

  const autoTz = !hostSettings.userTimeZoneOverride;
  const localTz =
    typeof Intl !== 'undefined' ? Intl.DateTimeFormat().resolvedOptions().timeZone : 'UTC';

  return (
    <div data-testid="settings-panel-account" className="space-y-5">
      {/* 1. 账户 (Account card matching orig-rokbot-desktop-settings.png) */}
      <section className="space-y-2" data-setting-item-id="account.profile">
        <div className="text-[12px] font-medium text-[var(--rok-text-muted)]">
          {bi('账户', 'Account', lang)}
        </div>
        <div className="p-4 rounded-[16px] bg-[var(--rok-bg-paper)] border border-[var(--rok-border-subtle)] flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3.5 min-w-0">
            <button
              type="button"
              data-testid="account-avatar-edit-btn"
              data-setting-item-id="account.avatar"
              onClick={() => setAvatarModalOpen(true)}
              aria-label={bi('更换个人头像', 'Change profile photo', lang)}
              title={bi('点击更换或移除个人头像', 'Click to upload or remove photo', lang)}
              className="relative group shrink-0 rounded-full cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--rok-accent)]"
            >
              <Avatar
                id={activeAccount?.deviceId ?? 'user'}
                name={profile.displayName || activeAccount?.label || 'RokBot'}
                avatarDataUrl={profile.avatarDataUrl}
                size={48}
              />
              {avatarBusy && (
                <span className="absolute inset-0 rounded-full bg-black/45 flex items-center justify-center">
                  <Loader2 className="w-4 h-4 text-white animate-spin" />
                </span>
              )}
              <span className="absolute -bottom-0.5 -right-0.5 w-5 h-5 rounded-full bg-[var(--rok-bg-card)] border border-[var(--rok-border)] shadow-xs flex items-center justify-center text-[var(--rok-text-primary)] opacity-0 group-hover:opacity-100 transition-opacity">
                <Camera className="w-2.5 h-2.5" />
              </span>
            </button>

            <div className="min-w-0">
              <div className="text-[15px] font-semibold text-[var(--rok-text-primary)] truncate">
                {profile.displayName || activeAccount?.user?.displayName || activeAccount?.label || 'RokBot User'}
              </div>
              <div className="flex items-center gap-1.5 text-[12px] text-[var(--rok-text-muted)] mt-0.5 flex-wrap">
                <span className="w-1.5 h-1.5 rounded-full bg-[var(--rok-success)] shrink-0" />
                <span>{bi('已连接', 'Connected', lang)}</span>
                <span>·</span>
                <span className="truncate max-w-[160px]">
                  {activeAccount?.label || 'RokBot Host'}
                </span>
                {activeAccount?.user?.role && (
                  <span className="text-[10.5px] px-1.5 py-0.5 rounded-full border border-[var(--rok-border-subtle)] bg-[var(--rok-bg-card)] text-[var(--rok-text-secondary)] font-medium shrink-0">
                    {activeAccount.user.role === 'admin'
                      ? bi('管理员', 'Admin', lang)
                      : bi('成员', 'Member', lang)}
                  </span>
                )}
              </div>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0 flex-wrap">
            <button
              type="button"
              data-testid="settings-switch-account-btn"
              data-setting-item-id="account.switch"
              onClick={() => {
                closeSettings();
                setAccountSwitcherOpen(true);
              }}
              className="h-8 px-3.5 rounded-full border border-[var(--rok-border)] bg-[var(--rok-bg-card)] hover:bg-[var(--rok-bg-surface-2)] text-[12.5px] font-medium cursor-pointer transition"
            >
              {bi('切换账号', 'Switch Account', lang)}
            </button>
            <button
              type="button"
              data-testid="account-manage-btn"
              data-setting-item-id="account.password"
              onClick={() => setAccountManageOpen(true)}
              className="h-8 px-3.5 rounded-full border border-[var(--rok-border)] bg-[var(--rok-bg-card)] hover:bg-[var(--rok-bg-surface-2)] text-[12.5px] font-medium cursor-pointer transition"
            >
              {bi('账户与资料', 'Profile & Host', lang)}
            </button>
            <button
              type="button"
              data-testid="settings-logout-btn"
              data-setting-item-id="account.logout"
              onClick={() => setSignOutConfirmOpen(true)}
              className="h-8 px-3.5 rounded-full border border-[var(--rok-border)] bg-[var(--rok-bg-card)] hover:bg-[var(--rok-bg-surface-2)] text-[12.5px] font-medium cursor-pointer transition"
            >
              {bi('退出登录', 'Sign out', lang)}
            </button>
          </div>
        </div>
      </section>

      {/* 1.5 桌面启动 (Prominent Open at Login card for Desktop clients) */}
      {bridge && (
        <section className="space-y-2" data-testid="settings-desktop-startup-section" data-setting-item-id="account.open-at-login">
          <div className="text-[12px] font-medium text-[var(--rok-text-muted)]">
            {bi('桌面启动', 'Desktop Startup', lang)}
          </div>
          <div className="p-4 rounded-[16px] bg-[var(--rok-bg-paper)] border border-[var(--rok-border-subtle)] flex items-center justify-between gap-4">
            <div className="min-w-0">
              <div className="text-[13.5px] font-semibold text-[var(--rok-text-primary)]">
                {bi('开机自动启动', 'Launch at Login', lang)}
              </div>
              <div className="text-[12px] text-[var(--rok-text-muted)] mt-0.5">
                {bi(
                  '系统登录后自动启动 RokBot，并在后台保持连接与消息提醒',
                  'Launch RokBot automatically when you sign in to stay connected in the background',
                  lang,
                )}
              </div>
            </div>
            <RokBotSwitch
              testId="settings-open-at-login-switch"
              checked={Boolean(runtimePrefs.openAtLogin)}
              onChange={(checked) => {
                setRuntimePrefs((p) => ({ ...p, openAtLogin: checked }));
                void bridge.app.setOpenAtLogin?.(checked).then((res) => {
                  const finalVal = typeof res === 'boolean' ? res : checked;
                  setRuntimePrefs((p) => ({ ...p, openAtLogin: finalVal }));
                  pushToast(
                    finalVal
                      ? bi('已开启开机自启', 'Launch at login enabled', lang)
                      : bi('已关闭开机自启', 'Launch at login disabled', lang),
                    'success',
                  );
                }).catch(() => {
                  setRuntimePrefs((p) => ({ ...p, openAtLogin: !checked }));
                  pushToast(bi('设置开机自启失败', 'Failed to update launch at login', lang), 'danger');
                });
              }}
            />
          </div>
        </section>
      )}

      {/* 2. 常规与时区 (General & Timezone) */}
      <section className="space-y-2">
        <div className="text-[12px] font-medium text-[var(--rok-text-muted)]">
          {bi('常规与时区', 'General & Timezone', lang)}
        </div>
        <div className="p-4 rounded-[16px] bg-[var(--rok-bg-paper)] border border-[var(--rok-border-subtle)] space-y-3.5">
          <div className="space-y-2" data-setting-item-id="account.timezone">
            <div className="flex items-center justify-between">
              <span className="text-[13.5px] font-medium">
                {bi('自动设置时区', 'Set time zone automatically', lang)}
              </span>
              <RokBotSwitch
                checked={autoTz}
                onChange={(checked) =>
                  void updateHostSettings({
                    userTimeZoneOverride: !checked,
                    userTimeZone: localTz,
                  })
                }
              />
            </div>
            <TimezonePicker
              disabled={autoTz}
              lang={lang}
              value={hostSettings.userTimeZone || localTz}
              onChange={(val) =>
                void updateHostSettings({
                  userTimeZoneOverride: true,
                  userTimeZone: val,
                })
              }
            />
          </div>

          <div className="pt-3 border-t border-[var(--rok-border-subtle)] flex items-center justify-between gap-2" data-setting-item-id="account.main-bot">
            <div>
              <div className="text-[13.5px] font-medium">{bi('主要 Bot (Main Bot)', 'Main Bot', lang)}</div>
              <div className="text-[11.5px] text-[var(--rok-text-muted)]">
                {bi('在侧边栏以星标置顶标识默认主要助手', 'Starred primary Bot in sidebar', lang)}
              </div>
            </div>
            <RokBotSelect
              size="sm"
              testId="settings-main-agent-select"
              value={mainBotId}
              options={[
                { value: '', label: bi('无默认主要 Bot', 'None', lang) },
                ...agents.filter((a) => !a.isGroup).map((a) => ({ value: a.id, label: a.name })),
              ]}
              onChange={(val) => {
                const nextId = val || null;
                setMainBotId(nextId ?? '');
                void api.setMainAgent(nextId).then(() => refreshHostContext());
              }}
              className="max-w-[180px]"
            />
          </div>
        </div>
      </section>

      {/* Desktop Runtime & Host Admin */}
      {(bridge || !isMemberAccount(activeAccount)) && (
      <section data-testid="settings-desktop-runtime-section" className="space-y-2">
        <div className="text-[12px] font-medium text-[var(--rok-text-muted)]">
          {bridge
            ? !isMemberAccount(activeAccount)
              ? bi('桌面运行时与主机控制台', 'Desktop Runtime & Host Admin', lang)
              : bi('桌面运行时', 'Desktop Runtime', lang)
            : bi('主机控制台', 'Host Admin', lang)}
        </div>
        <div className="p-4 rounded-[16px] bg-[var(--rok-bg-paper)] border border-[var(--rok-border-subtle)] space-y-3">
          {bridge && (
            <>
              <div className="flex items-center justify-between gap-3" data-setting-item-id="account.hw-accel">
                <div>
                  <div className="text-[13.5px] font-medium">
                    {bi('硬件加速 (GPU)', 'Hardware Acceleration', lang)}
                  </div>
                  <div className="text-[11.5px] text-[var(--rok-text-muted)]">
                    {bi('关闭可排查部分显卡渲染异常（需重启生效）', 'Disable if GPU rendering glitches occur (relaunch required)', lang)}
                  </div>
                </div>
                <RokBotSwitch
                  testId="settings-hw-accel-switch"
                  checked={runtimePrefs.hardwareAccelerationEnabled}
                  onChange={(checked) => {
                    void bridge.app.setHardwareAccelerationEnabled?.(checked).then((next) => {
                      if (next) setRuntimePrefs((p) => ({ ...p, ...next }));
                    });
                  }}
                />
              </div>

              {runtimePrefs.restartRequired && (
                <div
                  data-testid="settings-hw-restart-banner"
                  className="p-2.5 rounded-[12px] bg-amber-500/12 border border-amber-500/30 flex items-center justify-between gap-2 text-xs"
                >
                  <span>{bi('更改硬件加速需要重启桌面应用生效', 'Relaunch required to apply hardware acceleration change', lang)}</span>
                  <button
                    type="button"
                    data-testid="settings-relaunch-btn"
                    onClick={() => void bridge.app.relaunchDesktop?.()}
                    className="h-7 px-3 rounded-full bg-amber-500 text-white font-semibold cursor-pointer"
                  >
                    {bi('立即重启', 'Relaunch', lang)}
                  </button>
                </div>
              )}

              <div className="pt-2.5 border-t border-[var(--rok-border-subtle)] flex items-center justify-between gap-3" data-setting-item-id="account.spellcheck">
                <div className="text-[13.5px] font-medium">
                  {bi('拼写检查', 'Spellcheck', lang)}
                </div>
                <RokBotSwitch
                  testId="settings-spellcheck-switch"
                  checked={runtimePrefs.spellCheckEnabled}
                  onChange={(checked) => {
                    void bridge.app.setSpellCheckEnabled?.(checked).then((next) => {
                      if (next) setRuntimePrefs((p) => ({ ...p, ...next }));
                    });
                  }}
                />
              </div>
            </>
          )}

          {!isMemberAccount(activeAccount) && (
          <div data-setting-item-id="account.host-admin" className={`${bridge ? 'pt-2.5 border-t border-[var(--rok-border-subtle)]' : ''} flex items-center justify-between gap-3`}>
            <div>
              <div className="text-[13.5px] font-medium">
                {bi('Host 管理后台', 'Host Admin Console', lang)}
              </div>
              <div className="text-[11.5px] text-[var(--rok-text-muted)]">
                {bi('在浏览器中安全管理宿主机模型、用户与设备', 'Manage host models, users, and devices securely', lang)}
              </div>
            </div>
            <button
              type="button"
              data-testid="settings-open-host-admin-btn"
              onClick={() => void openHostAdminUrl(activeAccount?.gatewayUrl)}
              className="h-8 px-3.5 rounded-full bg-[var(--rok-bg-surface-2)] hover:bg-[var(--rok-border)] text-xs font-semibold flex items-center gap-1.5 cursor-pointer shrink-0"
            >
              <span>{bi('打开 /admin/', 'Open /admin/', lang)}</span>
              <ExternalLink className="w-3.5 h-3.5" />
            </button>
          </div>
          )}
        </div>
      </section>
      )}

      {/* Account & Security Modal */}
      <Modal
        open={accountManageOpen}
        onClose={() => setAccountManageOpen(false)}
        title={bi('账户与安全', 'Account & Security', lang)}
        testId="account-manage-modal"
      >
        <div className="p-4 space-y-4 max-h-[75vh] overflow-y-auto">
          <form onSubmit={handleSaveProfile} className="space-y-2">
            <div className="text-xs font-semibold text-[var(--rok-text-secondary)]">
              {bi('个人资料', 'Profile', lang)}
            </div>
            <div className="flex gap-2">
              <input
                type="text"
                autoFocus
                data-testid="account-display-name-input"
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing || e.keyCode === 229) e.preventDefault();
                }}
                placeholder={bi('显示名称', 'Display name', lang)}
                className="flex-1 h-9 px-3 rounded-[10px] bg-[var(--rok-bg-surface-2)] text-sm outline-none"
              />
              <button
                type="submit"
                data-testid="account-save-profile-btn"
                className="h-9 px-4 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-xs font-semibold cursor-pointer"
              >
                {bi('保存', 'Save', lang)}
              </button>
            </div>
          </form>

          <div className="pt-3 border-t border-[var(--rok-border-subtle)] space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-semibold text-[var(--rok-text-secondary)]">
                {bi('已登录 Host 账号', 'Host Accounts', lang)} ({accounts.length})
              </span>
            </div>
            <div className="divide-y divide-[var(--rok-border-subtle)]">
              {accounts.map((acc) => {
                const isActive = acc.id === activeAccount?.id;
                return (
                  <div key={acc.id} className="py-2.5 flex items-center justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <span className="text-sm font-medium truncate">{acc.label}</span>
                        {acc.user?.role && (
                          <span className="text-[10.5px] px-1.5 py-0 rounded-full bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-secondary)] shrink-0">
                            {acc.user.role === 'admin'
                              ? bi('管理员', 'Admin', lang)
                              : bi('成员', 'Member', lang)}
                          </span>
                        )}
                        {isActive && routeType && (
                          <span className="text-[10.5px] px-1.5 py-0 rounded-full bg-[var(--rok-success)]/12 text-[var(--rok-success)] shrink-0">
                            {routeType === 'relay' ? 'Relay' : 'Direct'}
                          </span>
                        )}
                      </div>
                      <div className="text-xs text-[var(--rok-text-muted)] truncate">
                        {acc.user?.username ? `@${acc.user.username} · ` : ''}
                        {acc.gatewayUrl}
                      </div>
                    </div>
                    {isActive ? (
                      <span className="text-xs font-semibold text-[var(--rok-success)] flex items-center gap-1 shrink-0">
                        <Check className="w-3.5 h-3.5" />
                        {bi('当前', 'Active', lang)}
                      </span>
                    ) : (
                      <div className="flex items-center gap-1.5 shrink-0">
                        <button
                          type="button"
                          data-testid={`account-switch-${acc.id}`}
                          onClick={() =>
                            void switchAccount(acc.id).then(() => {
                              void refreshHostContext();
                              void useRosterStore.getState().loadAgents();
                            })
                          }
                          className="h-7 px-3 rounded-full bg-[var(--rok-bg-surface-2)] text-xs font-semibold cursor-pointer"
                        >
                          {bi('切换', 'Switch', lang)}
                        </button>
                        <button
                          type="button"
                          data-testid={`account-remove-${acc.id}`}
                          onClick={() => setRemoveAccountTarget({ id: acc.id, label: acc.label })}
                          aria-label={bi('移除账号', 'Remove account', lang)}
                          className="h-7 w-7 rounded-full flex items-center justify-center text-[var(--rok-text-muted)] hover:text-[var(--rok-danger)] hover:bg-[var(--rok-danger)]/10 cursor-pointer"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>

          <div className="pt-3 border-t border-[var(--rok-border-subtle)] flex flex-wrap gap-2">
            <button
              type="button"
              data-testid="account-change-password-btn"
              onClick={() => setPwModalOpen(true)}
              className="h-9 px-4 rounded-full bg-[var(--rok-bg-surface-2)] hover:bg-[var(--rok-border)] text-xs font-semibold flex items-center gap-1.5 cursor-pointer"
            >
              <KeyRound className="w-3.5 h-3.5" />
              <span>{bi('修改密码', 'Change Password', lang)}</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setAccountManageOpen(false);
                closeSettings();
                void logout(true);
              }}
              className="h-9 px-4 rounded-full bg-[var(--rok-danger)]/10 text-[var(--rok-danger)] text-xs font-semibold flex items-center gap-1.5 cursor-pointer"
            >
              <LogOut className="w-3.5 h-3.5" />
              <span>{bi('撤销本设备授权', 'Revoke this device', lang)}</span>
            </button>
          </div>
        </div>
      </Modal>

      {/* User Profile Avatar Upload/Crop/Remove Modal */}
      <Modal
        open={avatarModalOpen}
        onClose={() => setAvatarModalOpen(false)}
        title={bi('个人头像', 'Profile Photo', lang)}
        testId="user-avatar-modal"
      >
        <div className="p-4 space-y-4">
          <div className="flex items-center gap-4 p-3 rounded-[16px] bg-[var(--rok-bg-surface-2)]/70 border border-[var(--rok-border-subtle)]">
            <Avatar
              id={activeAccount?.deviceId ?? 'user'}
              name={profile.displayName || activeAccount?.label || 'RokBot'}
              avatarDataUrl={profile.avatarDataUrl}
              size={64}
            />
            <div className="min-w-0 flex-1">
              <div className="text-sm font-semibold truncate">
                {profile.displayName || activeAccount?.user?.displayName || 'RokBot User'}
              </div>
              <div className="text-xs text-[var(--rok-text-muted)]">
                {bi('自动居中裁切为 256×256 PNG', 'Auto center-cropped to 256×256 PNG', lang)}
              </div>
            </div>
          </div>

          <div className="space-y-2">
            <label className="w-full h-10 px-4 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] flex items-center justify-center gap-2 text-sm font-semibold cursor-pointer hover:opacity-90 transition">
              <Upload className="w-4 h-4" />
              <span>
                {avatarBusy
                  ? bi('处理中…', 'Uploading…', lang)
                  : bi('上传新头像 (256×256 PNG)', 'Upload Photo (256×256 PNG)', lang)}
              </span>
              <input
                data-testid="user-avatar-upload-input"
                type="file"
                accept="image/*"
                className="hidden"
                disabled={avatarBusy}
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  e.target.value = '';
                  if (f) void handleUploadUserAvatar(f);
                }}
              />
            </label>

            {profile.avatarDataUrl && (
              <button
                type="button"
                data-testid="user-avatar-remove-btn"
                disabled={avatarBusy}
                onClick={() => void handleRemoveUserAvatar()}
                className="w-full h-9 px-4 rounded-full bg-[var(--rok-danger)]/10 text-[var(--rok-danger)] text-sm font-semibold cursor-pointer disabled:opacity-50"
              >
                {bi('移除当前头像', 'Remove photo', lang)}
              </button>
            )}
          </div>
        </div>
      </Modal>

      {/* Change Password Modal (POST /local/account/password) */}
      <Modal
        open={pwModalOpen}
        onClose={() => setPwModalOpen(false)}
        title={bi('修改密码', 'Change Password', lang)}
        testId="change-password-modal"
      >
        <form onSubmit={handleChangePassword} className="p-4 space-y-3">
          <div className="relative">
            <input
              type={showCurPw ? 'text' : 'password'}
              autoFocus
              data-testid="change-pw-current-input"
              value={curPw}
              onChange={(e) => setCurPw(e.target.value)}
              placeholder={bi('当前密码', 'Current password', lang)}
              className="w-full h-10 pl-3 pr-10 rounded-[10px] bg-[var(--rok-bg-surface-2)] text-sm outline-none"
            />
            <button
              type="button"
              data-testid="change-pw-current-toggle"
              aria-label={showCurPw ? bi('隐藏当前密码', 'Hide current password', lang) : bi('显示当前密码', 'Show current password', lang)}
              onClick={() => setShowCurPw((v) => !v)}
              className="absolute right-2 top-1/2 -translate-y-1/2 w-7 h-7 rounded-full flex items-center justify-center text-[var(--rok-text-muted)] hover:text-[var(--rok-text-primary)] cursor-pointer"
            >
              {showCurPw ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
            </button>
          </div>
          <div className="relative">
            <input
              type={showNewPw ? 'text' : 'password'}
              data-testid="change-pw-new-input"
              value={newPw}
              onChange={(e) => setNewPw(e.target.value)}
              placeholder={bi('新密码', 'New password', lang)}
              className="w-full h-10 pl-3 pr-10 rounded-[10px] bg-[var(--rok-bg-surface-2)] text-sm outline-none"
            />
            <button
              type="button"
              data-testid="change-pw-new-toggle"
              aria-label={showNewPw ? bi('隐藏新密码', 'Hide new password', lang) : bi('显示新密码', 'Show new password', lang)}
              onClick={() => setShowNewPw((v) => !v)}
              className="absolute right-2 top-1/2 -translate-y-1/2 w-7 h-7 rounded-full flex items-center justify-center text-[var(--rok-text-muted)] hover:text-[var(--rok-text-primary)] cursor-pointer"
            >
              {showNewPw ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
            </button>
          </div>
          <div className="relative">
            <input
              type={showConfirmPw ? 'text' : 'password'}
              data-testid="change-pw-confirm-input"
              value={confirmPw}
              onChange={(e) => setConfirmPw(e.target.value)}
              placeholder={bi('确认新密码（可选）', 'Confirm new password', lang)}
              className="w-full h-10 pl-3 pr-10 rounded-[10px] bg-[var(--rok-bg-surface-2)] text-sm outline-none"
            />
            <button
              type="button"
              data-testid="change-pw-confirm-toggle"
              aria-label={showConfirmPw ? bi('隐藏确认密码', 'Hide confirm password', lang) : bi('显示确认密码', 'Show confirm password', lang)}
              onClick={() => setShowConfirmPw((v) => !v)}
              className="absolute right-2 top-1/2 -translate-y-1/2 w-7 h-7 rounded-full flex items-center justify-center text-[var(--rok-text-muted)] hover:text-[var(--rok-text-primary)] cursor-pointer"
            >
              {showConfirmPw ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
            </button>
          </div>
          <label className="flex items-center justify-between gap-2 px-1 py-1 text-xs text-[var(--rok-text-secondary)] cursor-pointer select-none">
            <span>{bi('同时注销其他已登录设备', 'Revoke other signed-in devices', lang)}</span>
            <RokBotCheckbox
              testId="change-pw-revoke-others-toggle"
              checked={revokeOtherDevices}
              onChange={(checked) => setRevokeOtherDevices(checked)}
            />
          </label>
          <div className="flex justify-end gap-2 pt-1">
            <button
              type="button"
              onClick={() => setPwModalOpen(false)}
              className="h-9 px-4 rounded-full bg-[var(--rok-bg-surface-2)] text-xs font-semibold cursor-pointer"
            >
              {bi('取消', 'Cancel', lang)}
            </button>
            <button
              type="submit"
              data-testid="change-pw-submit-btn"
              disabled={pwBusy || !curPw || !newPw}
              className="h-9 px-4 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-xs font-semibold disabled:opacity-40 cursor-pointer"
            >
              {pwBusy ? bi('更新中…', 'Updating…', lang) : bi('更新密码', 'Update password', lang)}
            </button>
          </div>
        </form>
      </Modal>

      {/* Sign Out Confirmation Modal */}
      <Modal
        open={signOutConfirmOpen}
        onClose={() => setSignOutConfirmOpen(false)}
        title={bi('退出登录', 'Sign Out', lang)}
        maxWidthClass="max-w-sm"
        testId="confirm-signout-modal"
      >
        <div className="p-4 space-y-4">
          <p className="text-sm text-[var(--rok-text-secondary)] m-0">
            {bi(
              '确定要退出当前账号吗？本地未发送草稿将保留，您可以随时重新登录。',
              'Sign out of the current account? You can sign back in anytime.',
              lang,
            )}
          </p>
          <div className="flex justify-end gap-2">
            <button
              type="button"
              data-testid="confirm-signout-cancel-btn"
              onClick={() => setSignOutConfirmOpen(false)}
              className="h-9 px-4 rounded-full bg-[var(--rok-bg-surface-2)] text-xs font-semibold cursor-pointer"
            >
              {bi('取消', 'Cancel', lang)}
            </button>
            <button
              type="button"
              data-testid="confirm-signout-confirm-btn"
              onClick={() => {
                setSignOutConfirmOpen(false);
                closeSettings();
                void logout(false);
              }}
              className="h-9 px-4 rounded-full bg-[var(--rok-danger)] text-white text-xs font-semibold cursor-pointer"
            >
              {bi('确认退出', 'Sign Out', lang)}
            </button>
          </div>
        </div>
      </Modal>

      {/* Remove Account Confirmation Modal */}
      <Modal
        open={Boolean(removeAccountTarget)}
        onClose={() => setRemoveAccountTarget(null)}
        title={bi('移除账号', 'Remove Account', lang)}
        maxWidthClass="max-w-sm"
        testId="confirm-remove-account-modal"
      >
        <div className="p-4 space-y-4">
          <p className="text-sm text-[var(--rok-text-secondary)] m-0">
            {bi(
              `确定要从本设备移除账号“${removeAccountTarget?.label ?? ''}”吗？`,
              `Remove account "${removeAccountTarget?.label ?? ''}" from this device?`,
              lang,
            )}
          </p>
          <div className="flex justify-end gap-2">
            <button
              type="button"
              data-testid="confirm-remove-account-cancel-btn"
              onClick={() => setRemoveAccountTarget(null)}
              className="h-9 px-4 rounded-full bg-[var(--rok-bg-surface-2)] text-xs font-semibold cursor-pointer"
            >
              {bi('取消', 'Cancel', lang)}
            </button>
            <button
              type="button"
              data-testid="confirm-remove-account-confirm-btn"
              onClick={() => {
                const target = removeAccountTarget;
                setRemoveAccountTarget(null);
                if (target) {
                  void removeAccount(target.id).then(() =>
                    pushToast(bi('已移除账号', 'Account removed', lang), 'info'),
                  );
                }
              }}
              className="h-9 px-4 rounded-full bg-[var(--rok-danger)] text-white text-xs font-semibold cursor-pointer"
            >
              {bi('确认移除', 'Remove', lang)}
            </button>
          </div>
        </div>
      </Modal>

      {/* In-Place Add Another Account Modal */}
      <Modal
        open={addAccountOpen}
        onClose={() => setAddAccountOpen(false)}
        title={bi('登录另一个账号', 'Sign in another account', lang)}
        testId="add-account-modal"
      >
        <form onSubmit={handleAddAccount} className="p-4 space-y-3">
          <div>
            <label className="block text-xs font-semibold text-[var(--rok-text-secondary)] mb-1">
              {bi('Host 地址', 'Host URL', lang)}
            </label>
            <input
              type="url"
              required
              autoFocus
              data-testid="add-account-url-input"
              value={addHostUrl}
              onChange={(e) => setAddHostUrl(e.target.value)}
              placeholder="http://192.168.31.169:18990"
              className="w-full h-10 px-3 rounded-[10px] bg-[var(--rok-bg-surface-2)] text-sm outline-none"
            />
          </div>
          <div>
            <label className="block text-xs font-semibold text-[var(--rok-text-secondary)] mb-1">
              {bi('用户名', 'Username', lang)}
            </label>
            <input
              type="text"
              data-testid="add-account-username-input"
              value={addUsername}
              onChange={(e) => setAddUsername(e.target.value)}
              placeholder="admin"
              className="w-full h-10 px-3 rounded-[10px] bg-[var(--rok-bg-surface-2)] text-sm outline-none"
            />
          </div>
          <div>
            <label className="block text-xs font-semibold text-[var(--rok-text-secondary)] mb-1">
              {bi('密码', 'Password', lang)}
            </label>
            <input
              type="password"
              required
              data-testid="add-account-password-input"
              value={addPassword}
              onChange={(e) => setAddPassword(e.target.value)}
              placeholder="••••••••"
              className="w-full h-10 px-3 rounded-[10px] bg-[var(--rok-bg-surface-2)] text-sm outline-none"
            />
          </div>
          {addError && (
            <div className="px-3 py-2 rounded-[10px] bg-[var(--rok-danger)]/10 text-xs text-[var(--rok-danger)]">
              {addError}
            </div>
          )}
          <div className="flex justify-end gap-2 pt-1">
            <button
              type="button"
              onClick={() => setAddAccountOpen(false)}
              className="h-9 px-4 rounded-full bg-[var(--rok-bg-surface-2)] text-xs font-semibold cursor-pointer"
            >
              {bi('取消', 'Cancel', lang)}
            </button>
            <button
              type="submit"
              data-testid="add-account-submit-btn"
              disabled={addBusy || !addHostUrl.trim() || !addPassword}
              className="h-9 px-4 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-xs font-semibold disabled:opacity-40 cursor-pointer"
            >
              {addBusy ? bi('登录中…', 'Signing in…', lang) : bi('登录并切换', 'Sign in & switch', lang)}
            </button>
          </div>
        </form>
      </Modal>
    </div>
  );
};

export const DesktopQuickAccessSettingsPanel: React.FC = () => {
  const lang = useSessionStore((s) => s.lang);
  const pushToast = useUiStore((s) => s.pushToast);
  const cuaIndicatorEnabled = useUiStore((s) => s.cuaIndicatorEnabled);
  const setCuaIndicatorEnabled = useUiStore((s) => s.setCuaIndicatorEnabled);
  const cuaEmergencyStopShortcut = useUiStore((s) => s.cuaEmergencyStopShortcut);
  const setSpotlightShortcut = useUiStore((s) => s.setSpotlightShortcut);
  const bridge = getDesktopBridge();
  const isMac =
    bridge?.platform === 'darwin' ||
    (typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/i.test(navigator.userAgent || ''));

  const [quickAskPrefs, setQuickAskPrefs] = useState<DesktopSpotlightPrefs | null>(null);
  const [quickAskBusy, setQuickAskBusy] = useState(false);
  const [desktopMountState, setDesktopMountState] = useState<DesktopMountState | null>(null);

  useEffect(() => {
    if (!bridge) return;
    let cancelled = false;
    void Promise.all([
      bridge.spotlight?.getPrefs?.().catch(() => null),
      bridge.desktopMount?.getState?.().catch(() => null),
    ]).then(([sp, dm]) => {
      if (cancelled) return;
      if (sp) {
        setQuickAskPrefs(sp);
        setSpotlightShortcut(sp.shortcut ?? '');
      }
      if (dm) setDesktopMountState(dm);
    });
    const unsubMount = bridge.desktopMount?.onStateChanged?.((st) => setDesktopMountState(st));
    const unsubPrefs = bridge.spotlight?.onPrefsChanged?.((sp) => {
      setQuickAskPrefs(sp);
      setSpotlightShortcut(sp.shortcut ?? '');
    });
    return () => {
      cancelled = true;
      unsubMount?.();
      unsubPrefs?.();
    };
  }, [bridge, setSpotlightShortcut]);

  const holdKeyOptions: Array<{ value: SpotlightHoldPickKey; label: string }> = [
    { value: 'Alt', label: isMac ? 'Option (⌥)' : 'Alt' },
    { value: 'Control', label: isMac ? 'Control (⌃)' : 'Ctrl' },
    { value: 'Meta', label: isMac ? 'Command (⌘)' : 'Win' },
    { value: 'Shift', label: isMac ? 'Shift (⇧)' : 'Shift' },
    { value: 'off', label: bi('关闭', 'Off', lang) },
  ];

  const updateSpotlightPrefs = (
    patch: {
      shortcut?: string;
      cursorFollow?: boolean;
      autoPickOnShortcut?: boolean;
      autoPickOnFloatingButton?: boolean;
      holdPickKey?: SpotlightHoldPickKey;
    },
    successMsg?: string,
  ) => {
    const sp = bridge?.spotlight;
    if (!sp) return;
    setQuickAskBusy(true);
    void sp
      .setPrefs(patch)
      .then((next) => {
        setQuickAskPrefs(next);
        setSpotlightShortcut(next.shortcut ?? '');
        if (next.error) {
          pushToast(next.error, 'warning');
        } else if (successMsg) {
          pushToast(successMsg, 'success');
        }
      })
      .catch((err) => pushToast(err instanceof Error ? err.message : String(err), 'danger'))
      .finally(() => setQuickAskBusy(false));
  };

  if (!bridge) {
    return (
      <div data-testid="settings-panel-desktop-quick-access" className="space-y-4">
        <div className="p-5 rounded-[16px] bg-[var(--rok-bg-paper)] border border-[var(--rok-border-subtle)] text-[13px] text-[var(--rok-text-muted)]">
          {bi(
            '桌面快捷与悬浮窗功能仅在 RokBot 桌面端可用。',
            'Desktop Quick Access and floating windows are available in the RokBot desktop app.',
            lang,
          )}
        </div>
      </div>
    );
  }

  return (
    <div data-testid="settings-panel-desktop-quick-access" className="space-y-5">
      {bridge.spotlight && (
        <section className="space-y-2" data-testid="settings-desktop-quick-access-section">
          <div className="text-[12px] font-medium text-[var(--rok-text-muted)]">
            {bi('指点快问', 'Quick Ask', lang)}
          </div>
          <div className="rounded-[16px] bg-[var(--rok-bg-paper)] border border-[var(--rok-border-subtle)] divide-y divide-[var(--rok-border-subtle)] overflow-hidden">
            <div
              data-testid="quick-ask-shortcut-card"
              data-setting-item-id="desktop-quick-access.shortcut"
              className="p-4 flex items-center justify-between gap-3 flex-wrap"
            >
              <div className="min-w-0 flex-1">
                <div className="text-[13.5px] font-semibold text-[var(--rok-text-primary)]">
                  {bi('全局快问快捷键', 'Quick Ask Global Shortcut', lang)}
                </div>
                <div className="text-[12px] text-[var(--rok-text-muted)] mt-0.5">
                  {quickAskPrefs && !quickAskPrefs.shortcut.trim()
                    ? bi(
                        '当前未配置全局快捷键；仍可通过右侧「立即试用」或桌面悬浮按钮唤起指点快问',
                        'No global shortcut configured; you can still open Quick Ask via Try Now or the floating button',
                        lang,
                      )
                    : quickAskPrefs?.waylandPortalStatus === 'available'
                      ? bi('在任意应用中快速弹出悬浮输入框向 Bot 提问（已通过 Wayland Portal 注册）', 'Press from any app to open a floating prompt bar (registered via Wayland Portal)', lang)
                      : quickAskPrefs?.waylandPortalStatus === 'unavailable'
                        ? bi('在任意应用中快速弹出悬浮输入框向 Bot 提问（当前 Wayland Portal 不可用，已回退默认注册）', 'Press from any app to open a floating prompt bar (Wayland portal unavailable; using fallback)', lang)
                        : bi('在任意应用中按下快捷键弹出悬浮输入框，快速向 Bot 提问或下达指令', 'Press from any app to open a floating prompt bar and message your Bot instantly', lang)}
                </div>
              </div>
              <div className="flex items-center gap-2 shrink-0 flex-wrap">
                <ShortcutRecorder
                  testId="quick-ask-shortcut-recorder"
                  value={quickAskPrefs ? quickAskPrefs.shortcut : DEFAULT_SPOTLIGHT_SHORTCUT}
                  defaultValue={DEFAULT_SPOTLIGHT_SHORTCUT}
                  disabled={quickAskBusy || !quickAskPrefs}
                  lang={lang}
                  isMac={isMac}
                  conflictingAccelerators={[
                    ...(cuaEmergencyStopShortcut.trim()
                      ? [{ accelerator: cuaEmergencyStopShortcut, label: bi('CUA 急停快捷键', 'CUA Emergency Stop Shortcut', lang) }]
                      : []),
                    ...getBuiltinAppShortcutConflicts(lang),
                  ]}
                  onChange={(shortcut) => {
                    const clean = shortcut.trim();
                    const msg = clean
                      ? bi(
                          `全局快问快捷键已更新为 ${formatShortcutDisplay(clean, lang, isMac)}`,
                          `Quick Ask shortcut updated to ${formatShortcutDisplay(clean, lang, isMac)}`,
                          lang,
                        )
                      : bi('全局快问快捷键已清空（暂未配置）', 'Quick Ask shortcut cleared (Not set)', lang);
                    updateSpotlightPrefs({ shortcut: clean }, msg);
                  }}
                />
                <button
                  type="button"
                  data-testid="quick-ask-try-btn"
                  onClick={() => void (bridge.window?.toggleSpotlight?.() ?? bridge.toggleSpotlight?.())}
                  className="h-8 px-3 rounded-full border border-[var(--rok-border)] bg-[var(--rok-bg-card)] hover:bg-[var(--rok-bg-surface-2)] text-[12px] font-medium cursor-pointer transition whitespace-nowrap"
                >
                  {bi('立即试用', 'Try Now', lang)}
                </button>
              </div>
            </div>

            <div
              data-testid="quick-ask-auto-pick-shortcut-row"
              data-setting-item-id="desktop-quick-access.auto-pick-shortcut"
              className="p-4 flex items-center justify-between gap-4"
            >
              <div className="min-w-0">
                <div className="text-[13.5px] font-semibold text-[var(--rok-text-primary)]">
                  {bi('快捷键启动时自动激活指点屏幕', 'Auto-activate Screen Pick on shortcut', lang)}
                </div>
                <div className="text-[12px] text-[var(--rok-text-muted)] mt-0.5">
                  {bi(
                    '按下全局快捷键呼出指点快问时，直接进入指点屏幕框选状态（默认开启）',
                    'Immediately enter Screen Pick mode when opening Quick Ask via the global shortcut (on by default)',
                    lang,
                  )}
                </div>
              </div>
              <RokBotSwitch
                testId="quick-ask-auto-pick-shortcut-switch"
                checked={quickAskPrefs?.autoPickOnShortcut ?? true}
                disabled={quickAskBusy || !quickAskPrefs}
                onChange={(autoPickOnShortcut) => updateSpotlightPrefs({ autoPickOnShortcut })}
              />
            </div>

            <div
              data-testid="quick-ask-auto-pick-floating-row"
              data-setting-item-id="desktop-quick-access.auto-pick-floating"
              className="p-4 flex items-center justify-between gap-4"
            >
              <div className="min-w-0">
                <div className="text-[13.5px] font-semibold text-[var(--rok-text-primary)]">
                  {bi('点击浮动按钮启动时自动激活指点屏幕', 'Auto-activate Screen Pick on floating button', lang)}
                </div>
                <div className="text-[12px] text-[var(--rok-text-muted)] mt-0.5">
                  {bi(
                    '点击桌面悬浮 Bot 或右键「指点快问」时自动进入指点屏幕；关闭则直接弹出快问输入框（默认关闭）',
                    'Automatically enter Screen Pick mode when clicking the floating Bot; when off, opens the prompt bar directly (off by default)',
                    lang,
                  )}
                </div>
              </div>
              <RokBotSwitch
                testId="quick-ask-auto-pick-floating-switch"
                checked={quickAskPrefs?.autoPickOnFloatingButton ?? false}
                disabled={quickAskBusy || !quickAskPrefs}
                onChange={(autoPickOnFloatingButton) => updateSpotlightPrefs({ autoPickOnFloatingButton })}
              />
            </div>

            <div
              data-testid="quick-ask-hold-pick-key-row"
              data-setting-item-id="desktop-quick-access.hold-pick-key"
              className="p-4 flex items-center justify-between gap-4 flex-wrap"
            >
              <div className="min-w-0 flex-1">
                <div className="text-[13.5px] font-semibold text-[var(--rok-text-primary)]">
                  {bi('聚焦快问时按住快捷键开启指点屏幕', 'Hold modifier key to start Screen Pick', lang)}
                </div>
                <div className="text-[12px] text-[var(--rok-text-muted)] mt-0.5">
                  {bi(
                    '鼠标聚焦在指点快问框时，长按该键（约 0.3 秒）或按住点击悬浮 Bot 即可快速开启指点屏幕',
                    'While Quick Ask is focused, hold this key (~0.3s) or hold it while clicking the floating Bot to start Screen Pick',
                    lang,
                  )}
                </div>
              </div>
              <div className="w-[156px] shrink-0">
                <RokBotSelect
                  testId="quick-ask-hold-pick-key-select"
                  value={quickAskPrefs?.holdPickKey ?? 'Alt'}
                  disabled={quickAskBusy || !quickAskPrefs}
                  options={holdKeyOptions}
                  onChange={(val) => updateSpotlightPrefs({ holdPickKey: val as SpotlightHoldPickKey })}
                />
              </div>
            </div>

            <div
              data-setting-item-id="desktop-quick-access.cursor-follow"
              className="p-4 flex items-center justify-between gap-4"
            >
              <div className="min-w-0">
                <div className="text-[13.5px] font-semibold text-[var(--rok-text-primary)]">
                  {bi('在光标所在屏幕弹出', 'Open Quick Ask near cursor', lang)}
                </div>
                <div className="text-[12px] text-[var(--rok-text-muted)] mt-0.5">
                  {bi(
                    '多屏环境下，优先在鼠标光标所在的显示器居中弹出全局快问浮窗',
                    'On multi-monitor setups, open Quick Ask on the display containing your cursor',
                    lang,
                  )}
                </div>
              </div>
              <RokBotSwitch
                testId="quick-ask-cursor-follow-switch"
                checked={quickAskPrefs?.cursorFollow ?? false}
                disabled={quickAskBusy || !quickAskPrefs}
                onChange={(cursorFollow) => updateSpotlightPrefs({ cursorFollow })}
              />
            </div>
          </div>
        </section>
      )}

      {(bridge.desktopMount || bridge.cua) && (
        <section className="space-y-2" data-testid="settings-desktop-floating-section">
          <div className="text-[12px] font-medium text-[var(--rok-text-muted)]">
            {bi('桌面悬浮窗', 'Floating Windows', lang)}
          </div>
          <div className="rounded-[16px] bg-[var(--rok-bg-paper)] border border-[var(--rok-border-subtle)] divide-y divide-[var(--rok-border-subtle)] overflow-hidden">
            {bridge.desktopMount && (
              <div
                data-setting-item-id="desktop-quick-access.floating-bot"
                className="p-4 flex items-center justify-between gap-4"
              >
                <div className="min-w-0">
                  <div className="text-[13.5px] font-semibold text-[var(--rok-text-primary)]">
                    {bi('在桌面上显示悬浮 Bot', 'Show Floating Bot on Desktop', lang)}
                  </div>
                  <div className="text-[12px] text-[var(--rok-text-muted)] mt-0.5">
                    {bi(
                      '在桌面角落常驻 Bot 头像，支持快捷切换对话与语音通话状态展示',
                      'Keep a floating Bot avatar on your desktop for quick chat access and call status',
                      lang,
                    )}
                  </div>
                </div>
                <RokBotSwitch
                  testId="desktop-mount-toggle-switch"
                  checked={Boolean(desktopMountState?.visible)}
                  onChange={(checked) => {
                    const dm = bridge.desktopMount;
                    if (!dm) return;
                    const task = checked ? dm.show() : dm.hide();
                    void task.then((st) => setDesktopMountState(st)).catch(() => undefined);
                  }}
                />
              </div>
            )}

            <div
              data-setting-item-id="desktop-quick-access.cua-indicator"
              className="p-4 flex items-center justify-between gap-4"
            >
              <div className="min-w-0">
                <div className="text-[13.5px] font-semibold text-[var(--rok-text-primary)]">
                  {bi('显示 CUA 运行状态提示', 'Show CUA running indicator', lang)}
                </div>
                <div className="text-[12px] text-[var(--rok-text-muted)] mt-0.5">
                  {cuaEmergencyStopShortcut.trim()
                    ? bi(
                        `长耗时 CUA 任务运行期间，在屏幕底部悬浮条与当前会话胶囊右侧显示状态与急停提示；关闭后不影响 CUA 执行（仍可用 ${formatShortcutDisplay(cuaEmergencyStopShortcut, lang, isMac)} 急停）`,
                        `Show the bottom floating bar and active chat header badge during long-running CUA tasks; turning this off hides the UI only (${formatShortcutDisplay(cuaEmergencyStopShortcut, lang, isMac)} emergency stop stays available)`,
                        lang,
                      )
                    : bi(
                        '长耗时 CUA 任务运行期间，在屏幕底部悬浮条与当前会话胶囊右侧显示状态与急停提示；关闭后不影响 CUA 执行',
                        'Show the bottom floating bar and active chat header badge during long-running CUA tasks; turning this off hides the UI only',
                        lang,
                      )}
                </div>
              </div>
              <RokBotSwitch
                testId="cua-indicator-toggle-switch"
                checked={cuaIndicatorEnabled}
                onChange={(checked) => {
                  setCuaIndicatorEnabled(checked);
                  void bridge.app?.setCuaIndicatorEnabled?.(checked).catch(() => undefined);
                }}
              />
            </div>
          </div>
        </section>
      )}
    </div>
  );
};

export const ModelsSettingsPanel: React.FC = () => {
  const lang = useSessionStore((s) => s.lang);
  const activeAccount = useSessionStore((s) => s.activeAccount);
  const modelSummary = useSessionStore((s) => s.modelSummary);
  const loadModelSummary = useSessionStore((s) => s.loadModelSummary);
  const switchDefaultModelRoute = useSessionStore((s) => s.switchDefaultModelRoute);
  const switchBotModelRoute = useSessionStore((s) => s.switchBotModelRoute);
  const switchBotVoiceModelRoute = useSessionStore((s) => s.switchBotVoiceModelRoute);
  const agents = useRosterStore((s) => s.agents);
  const pushToast = useUiStore((s) => s.pushToast);

  const [config, setConfig] = useState<ModelRoutingConfig | null>(null);
  const [loading, setLoading] = useState(() => !modelSummary);
  const [canConfigure, setCanConfigure] = useState(true);
  const [adminPw, setAdminPw] = useState('');
  const [savingDefault, setSavingDefault] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testingProfileId, setTestingProfileId] = useState<string | null>(null);
  const [refreshingOAuthId, setRefreshingOAuthId] = useState<string | null>(null);
  const [profileLatency, setProfileLatency] = useState<Record<string, { ok: boolean; latencyMs?: number }>>({});
  const [testResult, setTestResult] = useState<{ ok: boolean; text: string } | null>(null);
  const [modelSearch, setModelSearch] = useState('');
  const [modelScope, setModelScope] = useState<'all' | 'fav' | string>('all');
  const [favoriteModels, setFavoriteModels] = useState<string[]>(() => loadFavoriteModels());
  const [catalogByProvider, setCatalogByProvider] = useState<Record<string, HostModelCatalogItem[]>>({});
  const [scenariosOpen, setScenariosOpen] = useState(false);
  const [botRoutesOpen, setBotRoutesOpen] = useState(false);
  const [savingBotId, setSavingBotId] = useState<string | null>(null);
  const scenariosInitRef = React.useRef(false);
  const fetchedCatalogProvsRef = React.useRef<Set<string>>(new Set());
  const mountedRef = useRef(true);
  const loadReqSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      loadReqSeqRef.current += 1;
    };
  }, []);

  const isAdmin = activeAccount?.user?.role === 'admin';
  const hostUrl = activeAccount?.gatewayUrl ? activeAccount.gatewayUrl.replace(/\/+$/, '') : '';
  const adminPortalUrl = getSafeHttpUrl(hostUrl ? `${hostUrl}/admin/` : '') ?? '';

  const loadFullConfigBestEffort = (reqSeq = loadReqSeqRef.current) => {
    void api
      .getModelConfig()
      .then((res) => {
        if (!mountedRef.current || loadReqSeqRef.current !== reqSeq) return;
        setConfig(res.config);
        setCanConfigure(res.canConfigureModel ?? true);
        if (!scenariosInitRef.current && res.config?.scenarioRoutes && Object.keys(res.config.scenarioRoutes).length > 0) {
          scenariosInitRef.current = true;
          setScenariosOpen(true);
        }
      })
      .catch(() => undefined);
  };

  const load = () => {
    const reqSeq = ++loadReqSeqRef.current;
    setLoading(true);
    void loadModelSummary()
      .then((summary) => {
        if (!mountedRef.current || loadReqSeqRef.current !== reqSeq) return;
        if (summary) {
          setLoading(false);
          if (summary.canEditDefaultRoute) {
            loadFullConfigBestEffort(reqSeq);
          }
          return;
        }
        return api
          .getModelConfig()
          .then((res) => {
            if (!mountedRef.current || loadReqSeqRef.current !== reqSeq) return;
            setConfig(res.config);
            setCanConfigure(res.canConfigureModel ?? true);
            if (!scenariosInitRef.current && res.config?.scenarioRoutes && Object.keys(res.config.scenarioRoutes).length > 0) {
              scenariosInitRef.current = true;
              setScenariosOpen(true);
            }
          })
          .catch(() => {
            if (!mountedRef.current || loadReqSeqRef.current !== reqSeq) return;
            setCanConfigure(false);
          })
          .finally(() => {
            if (!mountedRef.current || loadReqSeqRef.current !== reqSeq) return;
            setLoading(false);
          });
      })
      .catch(() => {
        if (!mountedRef.current || loadReqSeqRef.current !== reqSeq) return;
        setLoading(false);
      });
  };

  useEffect(() => {
    load();
    return () => {
      loadReqSeqRef.current += 1;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loadModelSummary]);

  useEffect(() => {
    if (!config?.providers?.length) return;
    let cancelled = false;
    for (const prov of config.providers) {
      if (fetchedCatalogProvsRef.current.has(prov.id)) continue;
      fetchedCatalogProvsRef.current.add(prov.id);
      void fetchProviderCatalogBestEffort(prov.id, prov).then((items) => {
        if (cancelled || items.length === 0) return;
        setCatalogByProvider((prev) => ({ ...prev, [prov.id]: items }));
      });
    }
    return () => {
      cancelled = true;
    };
  }, [config?.providers]);

  const saveConfig = async (next: ModelRoutingConfig) => {
    try {
      const res = await api.updateModelConfig(next as ModelRoutingConfig);
      setConfig(res.config);
      pushToast(bi('模型配置已保存', 'Model configuration saved', lang), 'success');
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Save failed', 'danger');
    }
  };

  const handleStepUp = async (e: React.FormEvent) => {
    e.preventDefault();
    api.transport.setAdminPassword(adminPw);
    load();
  };

  const handleTestDefaultModel = async (profileId: string | undefined) => {
    if (!profileId) return;
    setTesting(true);
    setTestResult(null);
    try {
      const res = await api.testModelConfig({ profileId });
      const msg = res.ok
        ? bi(
            `默认模型响应正常（${res.latencyMs}ms）：${res.reply || res.model}`,
            `Default model OK (${res.latencyMs}ms): ${res.reply || res.model}`,
            lang,
          )
        : res.message || bi('模型测试未通过', 'Model test failed', lang);
      setTestResult({ ok: res.ok, text: msg });
      pushToast(msg, res.ok ? 'success' : 'warning');
    } catch (err) {
      const msg = err instanceof Error ? err.message : bi('测试默认模型失败', 'Default model test failed', lang);
      setTestResult({ ok: false, text: msg });
      pushToast(msg, 'danger');
    } finally {
      setTesting(false);
    }
  };

  const hostAdminCard = (
    <div
      data-testid="models-host-admin-note"
      className="p-4 rounded-[16px] bg-[var(--rok-bg-paper)] border border-[var(--rok-border-subtle)] space-y-2.5"
    >
      <div className="flex items-start justify-between gap-3 flex-wrap">
        <div className="space-y-1 min-w-0 flex-1">
          <div className="text-[13px] font-semibold text-[var(--rok-text-primary)]">
            {bi('Host 管理后台（/admin/ → 模型与路由）', 'Host Admin Console (/admin/ -> Models & Routing)', lang)}
          </div>
          <p className="text-[12px] text-[var(--rok-text-muted)] leading-relaxed">
            {bi(
              '免费与本地模型预设、OAuth 服务商通道及 API Key 统一在 Host 管理后台（/admin/ → 模型与路由）中配置，客户端仅选择已配置档案。',
              'OAuth providers, free/local model presets, and API keys are configured in Host Admin (/admin/ -> Models & Routing). Clients select from configured profiles.',
              lang,
            )}
          </p>
        </div>
        {isAdmin && (getDesktopBridge() || adminPortalUrl) ? (
          <a
            data-testid="models-host-admin-link"
            href={adminPortalUrl || '#'}
            target="_blank"
            rel="noopener noreferrer"
            onClick={(e) => {
              if (getDesktopBridge()) {
                e.preventDefault();
                void openHostAdminUrl(activeAccount?.gatewayUrl);
              } else if (!adminPortalUrl) {
                e.preventDefault();
              }
            }}
            className="h-8 px-3.5 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-xs font-semibold inline-flex items-center gap-1.5 shrink-0 hover:opacity-90 transition"
          >
            <span>{bi('打开 Host 管理后台', 'Open Host Admin', lang)}</span>
            <ExternalLink className="w-3.5 h-3.5" />
          </a>
        ) : (
          <span
            data-testid="models-host-admin-member-hint"
            className="text-[11.5px] text-[var(--rok-text-muted)] shrink-0"
          >
            {bi(
              '仅管理员可在 Host 管理后台配置服务商与密钥',
              'Admin access on Host is required to edit providers & keys',
              lang,
            )}
          </span>
        )}
      </div>
    </div>
  );

  if (!modelSummary && !config) {
    return (
      <div data-testid="settings-panel-models" className="space-y-4">
        {!loading && !canConfigure ? (
          <form
            onSubmit={handleStepUp}
            className="p-4 rounded-[18px] bg-[var(--rok-bg-card)] border border-[var(--rok-border)] space-y-3"
          >
            <div className="flex items-center gap-2 font-semibold text-sm">
              <KeyRound className="w-4 h-4 text-[var(--rok-warning)]" />
              <span>{bi('需要管理员密码以配置模型', 'Admin password required for model settings', lang)}</span>
            </div>
            <div className="flex gap-2">
              <input
                type="password"
                value={adminPw}
                onChange={(e) => setAdminPw(e.target.value)}
                placeholder={bi('输入管理员密码', 'Admin password', lang)}
                className="flex-1 h-9 px-3 rounded-[10px] bg-[var(--rok-bg-surface-2)] text-sm outline-none"
              />
              <button
                type="submit"
                className="h-9 px-4 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-xs font-semibold"
              >
                {bi('解锁', 'Unlock', lang)}
              </button>
            </div>
          </form>
        ) : (
          <div className="py-8 text-center text-sm text-[var(--rok-text-muted)]">
            {bi('加载模型配置…', 'Loading model configuration…', lang)}
          </div>
        )}
        {hostAdminCard}
      </div>
    );
  }

  const canEditDefault = modelSummary ? modelSummary.canEditDefaultRoute : (isAdmin || canConfigure);
  const providerById = new Map((config?.providers ?? []).map((pr) => [pr.id, pr]));

  const summaryProfiles: ModelSummaryProfile[] = modelSummary
    ? modelSummary.profiles
    : (config?.profiles ?? []).map((p) => {
        const prov = providerById.get(p.providerId);
        return {
          id: p.id,
          name: p.name,
          providerId: p.providerId,
          providerName: prov?.name ?? p.providerId,
          model: p.model,
          authType: prov?.authType ?? 'api-key',
          ...(p.efforts ? { efforts: p.efforts } : {}),
          ...(p.contextWindowTokens !== undefined ? { contextWindowTokens: p.contextWindowTokens } : {}),
          ...(p.summaryThresholdTokens !== undefined
            ? { summaryThresholdTokens: p.summaryThresholdTokens }
            : {}),
        };
      });

  const effectiveDefaultRoute = modelSummary
    ? modelSummary.defaultRoute
    : (config?.defaultRoute ?? null);

  const handleTestProfile = async (profileId: string) => {
    setTestingProfileId(profileId);
    try {
      const res = await api.testModelConfig({ profileId });
      setProfileLatency((prev) => ({
        ...prev,
        [profileId]: { ok: res.ok, latencyMs: res.latencyMs },
      }));
      if (profileId === effectiveDefaultRoute?.profileId) {
        const msg = res.ok
          ? bi(
              `默认模型响应正常（${res.latencyMs}ms）：${res.reply || res.model}`,
              `Default model OK (${res.latencyMs}ms): ${res.reply || res.model}`,
              lang,
            )
          : res.message || bi('模型测试未通过', 'Model test failed', lang);
        setTestResult({ ok: res.ok, text: msg });
      }
      pushToast(
        res.ok
          ? bi(`测试通过 (${res.latencyMs}ms)`, `Test OK (${res.latencyMs}ms)`, lang)
          : res.message || bi('测试未通过', 'Test failed', lang),
        res.ok ? 'success' : 'warning',
      );
    } catch (err) {
      setProfileLatency((prev) => ({ ...prev, [profileId]: { ok: false } }));
      pushToast(err instanceof Error ? err.message : bi('模型测试失败', 'Model test failed', lang), 'danger');
    } finally {
      setTestingProfileId(null);
    }
  };

  const handleRefreshOAuth = async (profileId: string, providerId?: string) => {
    if (!profileId || refreshingOAuthId) return;
    setRefreshingOAuthId(profileId);
    try {
      await api.refreshModelOAuth({ profileId, ...(providerId ? { providerId } : {}) });
      await loadModelSummary();
      if (canEditDefault) loadFullConfigBestEffort();
      pushToast(bi('OAuth 授权已刷新', 'OAuth credentials refreshed', lang), 'success');
    } catch (err) {
      pushToast(
        err instanceof Error ? err.message : bi('OAuth 刷新失败', 'OAuth refresh failed', lang),
        'danger',
      );
    } finally {
      setRefreshingOAuthId(null);
    }
  };

  const defaultProfile =
    summaryProfiles.find((p) => p.id === effectiveDefaultRoute?.profileId) ?? null;
  const defaultProvider = defaultProfile
    ? providerById.get(defaultProfile.providerId) ?? null
    : null;
  const heroBrandId = resolveModelBrandKey(
    defaultProvider?.name ?? defaultProfile?.providerName ?? defaultProfile?.name ?? 'AI',
    defaultProvider?.baseUrl,
    defaultProfile?.model,
  );
  const activeEffort = (effectiveDefaultRoute?.effort ?? 'default') as EffortLevel;
  const scenarioOverrideCount = config
    ? SCENARIOS.filter((sc) => Boolean(config.scenarioRoutes?.[sc.key]?.profileId)).length
    : 0;

  const q = modelSearch.trim().toLowerCase();

  const updateDefaultRoute = async (profileId: string | null, effort?: EffortLevel) => {
    if (!canEditDefault || savingDefault) return;
    setSavingDefault(true);
    try {
      if (modelSummary) {
        await switchDefaultModelRoute({
          profileId,
          ...(effort ? { effort } : effectiveDefaultRoute?.effort ? { effort: effectiveDefaultRoute.effort } : {}),
        });
        if (config) {
          setConfig({
            ...config,
            defaultRoute: profileId
              ? {
                  profileId,
                  effort: effort ?? config.defaultRoute?.effort ?? 'default',
                  fallbacks: config.defaultRoute?.fallbacks ?? [],
                }
              : null,
          });
        }
        pushToast(bi('默认模型已更新', 'Default model updated', lang), 'success');
      } else if (config) {
        await saveConfig({
          ...config,
          defaultRoute: profileId
            ? {
                profileId,
                effort: effort ?? config.defaultRoute?.effort ?? 'default',
                fallbacks: config.defaultRoute?.fallbacks ?? [],
              }
            : null,
        });
      }
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Save failed', 'danger');
    } finally {
      setSavingDefault(false);
    }
  };

  const selectDefaultProfile = (profileId: string) => {
    void updateDefaultRoute(profileId || null);
  };

  const handleEnableModel = async (
    providerId: string,
    modelId: string,
    displayName: string,
    contextWindowTokens?: number,
  ): Promise<string | null> => {
    if (!canEditDefault) return null;
    try {
      const enabled = await enableModelProfileOnHost({
        providerId,
        modelId,
        displayName,
        contextWindowTokens,
        config,
        loadModelSummary,
      });
      setConfig(enabled.config);
      pushToast(bi(`已启用模型 ${displayName || modelId}`, `Enabled model ${displayName || modelId}`, lang), 'success');
      return enabled.profileId;
    } catch (err) {
      pushToast(err instanceof Error ? err.message : bi('启用模型失败', 'Failed to enable model', lang), 'danger');
      return null;
    }
  };

  const favModelSet = new Set(favoriteModels);
  const allProvidersForFilter: Array<{ id: string; name: string; baseUrl: string; apiFormat: string; authType: string; profiles: ModelSummaryProfile[] }> = [];
  const seenFilterProv = new Set<string>();
  for (const prof of summaryProfiles) {
    if (seenFilterProv.has(prof.providerId)) continue;
    seenFilterProv.add(prof.providerId);
    const prov = providerById.get(prof.providerId);
    allProvidersForFilter.push({
      id: prof.providerId,
      name: prov?.name ?? prof.providerName ?? prof.providerId,
      baseUrl: prov?.baseUrl ?? '',
      apiFormat: prov?.apiFormat ?? '',
      authType: prof.authType ?? prov?.authType ?? 'api-key',
      profiles: [],
    });
  }

  // Group profiles cleanly by providerId (preserving provider order when config is available)
  const providerGroupsMap = new Map<
    string,
    { id: string; name: string; baseUrl: string; apiFormat: string; authType: string; profiles: ModelSummaryProfile[] }
  >();
  for (const prof of summaryProfiles) {
    if (modelScope !== 'all' && modelScope !== 'fav' && modelScope !== prof.providerId) {
      continue;
    }
    const fk = favoriteModelKey(prof.providerId, prof.model);
    if (modelScope === 'fav' && !favModelSet.has(fk)) {
      continue;
    }
    if (q && !`${prof.providerName} ${prof.name} ${prof.model}`.toLowerCase().includes(q)) {
      continue;
    }
    const prov = providerById.get(prof.providerId);
    const existing = providerGroupsMap.get(prof.providerId);
    if (existing) {
      existing.profiles.push(prof);
    } else {
      providerGroupsMap.set(prof.providerId, {
        id: prof.providerId,
        name: prov?.name ?? prof.providerName ?? prof.providerId,
        baseUrl: prov?.baseUrl ?? '',
        apiFormat: prov?.apiFormat ?? '',
        authType: prof.authType ?? prov?.authType ?? 'api-key',
        profiles: [prof],
      });
    }
  }
  const providerGroups = Array.from(providerGroupsMap.values());

  return (
    <div data-testid="settings-panel-models" className="space-y-4">
      {/* Member read-only notice */}
      {!canEditDefault && (
        <div
          data-testid="models-member-readonly-notice"
          className="px-3.5 py-2.5 rounded-[14px] bg-[var(--rok-bg-surface-2)]/80 border border-[var(--rok-border-subtle)] text-[12px] text-[var(--rok-text-secondary)]"
        >
          {bi(
            '当前为成员只读视图：你可以在对话中为单个 Bot 切换专属模型，全局默认路由与服务商配置仅管理员可修改。',
            'Read-only member view: you can quick-switch per-bot models in chat. Global default routes and providers are managed by an admin.',
            lang,
          )}
        </div>
      )}

      {/* 1. Hero Active Model Card */}
      <div
        data-testid="models-current-status"
        data-setting-item-id="models.default"
        className="p-4 rounded-[18px] bg-[var(--rok-bg-card)] border border-[var(--rok-border)] space-y-3"
      >
        <div className="flex items-start justify-between gap-3 flex-wrap">
          <div className="flex items-start gap-3 min-w-0 flex-1">
            <ConnectorIconTile
              id={heroBrandId}
              name={defaultProvider?.name ?? defaultProfile?.name ?? 'AI'}
              size="md"
            />
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2 flex-wrap">
                <span className="text-[11.5px] font-medium text-[var(--rok-text-muted)]">
                  {bi('当前默认模型', 'Current Default Model', lang)}
                </span>
                <span
                  className={`inline-flex items-center gap-1 text-[11px] px-2 py-0.5 rounded-full font-semibold ${
                    defaultProfile
                      ? 'bg-[var(--rok-success)]/12 text-[var(--rok-success)]'
                      : 'bg-[var(--rok-warning)]/12 text-[var(--rok-warning)]'
                  }`}
                >
                  {defaultProfile ? bi('已就绪', 'Active', lang) : bi('未指定', 'Unset', lang)}
                </span>
                {defaultProfile?.authType && defaultProfile.authType !== 'none' && (
                  <span
                    data-testid="models-default-auth-badge"
                    className={`text-[10.5px] px-1.5 py-0.5 rounded-full font-semibold ${
                      defaultProfile.authType === 'oauth' &&
                      (defaultProfile.oauthStatus === 'expired' || defaultProfile.oauthStatus === 'error')
                        ? 'bg-[var(--rok-danger)]/14 text-[var(--rok-danger)]'
                        : defaultProfile.authType === 'oauth'
                          ? 'bg-[var(--rok-success)]/14 text-[var(--rok-success)]'
                          : 'bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-muted)]'
                    }`}
                  >
                    {defaultProfile.authType === 'oauth'
                      ? defaultProfile.accountLabel
                        ? `OAuth · ${defaultProfile.accountLabel}`
                        : 'OAuth'
                      : 'API'}
                  </span>
                )}
                {defaultProfile?.authType === 'oauth' &&
                  (defaultProfile.oauthStatus === 'expired' || defaultProfile.oauthStatus === 'error') && (
                    <>
                      <span
                        data-testid="models-default-oauth-expired"
                        className="text-[10.5px] px-1.5 py-0.5 rounded-full font-semibold bg-[var(--rok-warning)]/18 text-[var(--rok-warning)]"
                      >
                        {defaultProfile.oauthStatus === 'error'
                          ? bi('授权异常', 'Error', lang)
                          : bi('已过期', 'Expired', lang)}
                      </span>
                      {isAdmin && adminPortalUrl && (
                        <a
                          data-testid="models-admin-reauth-link"
                          href={getSafeHttpUrl(`${adminPortalUrl}#models`) ?? '#'}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="text-[11px] font-semibold text-[var(--rok-text-primary)] hover:underline inline-flex items-center gap-0.5"
                        >
                          <span>{bi('前往后台续期', 'Re-auth in Admin', lang)}</span>
                          <ExternalLink className="w-3 h-3" />
                        </a>
                      )}
                    </>
                  )}
              </div>
              <div className="flex items-center gap-2 flex-wrap mt-0.5">
                <span className="text-[15px] font-semibold text-[var(--rok-text-primary)] truncate">
                  {defaultProfile
                    ? defaultProfile.name
                    : bi('尚未选择默认模型档案', 'No default profile selected', lang)}
                </span>
                {defaultProfile && (
                  <span className="px-2 py-0.5 rounded-md bg-[var(--rok-bg-surface-2)] font-mono text-[11px] text-[var(--rok-text-secondary)]">
                    {defaultProfile.model}
                  </span>
                )}
              </div>
              <div className="text-[11.5px] text-[var(--rok-text-muted)] truncate mt-0.5">
                {defaultProvider
                  ? `${defaultProvider.name} · ${defaultProvider.apiFormat}`
                  : defaultProfile
                    ? `${defaultProfile.providerName}`
                    : bi(
                        `共 ${summaryProfiles.length} 个已配置模型档案`,
                        `${summaryProfiles.length} configured profiles`,
                        lang,
                      )}
              </div>
            </div>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            {canEditDefault && defaultProfile?.authType === 'oauth' &&
              (defaultProfile.oauthStatus === 'expired' || defaultProfile.oauthStatus === 'error') && (
                <button
                  type="button"
                  data-testid="models-oauth-refresh-default"
                  disabled={refreshingOAuthId === defaultProfile.id}
                  onClick={() => void handleRefreshOAuth(defaultProfile.id, defaultProfile.providerId)}
                  className="h-8 px-3 rounded-full bg-[var(--rok-warning)]/18 hover:bg-[var(--rok-warning)]/28 text-[var(--rok-warning)] text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                >
                  <RefreshCw
                    className={`w-3.5 h-3.5 ${
                      refreshingOAuthId === defaultProfile.id ? 'animate-spin' : ''
                    }`}
                  />
                  <span>{bi('刷新授权', 'Refresh', lang)}</span>
                </button>
              )}
            {canEditDefault && (
              <button
                type="button"
                data-testid="models-test-default-btn"
                disabled={testing || !defaultProfile}
                onClick={() => void handleTestDefaultModel(defaultProfile?.id)}
                className="h-7 px-2.5 rounded-full border border-[var(--rok-border)] bg-[var(--rok-bg-surface-2)] hover:bg-[var(--rok-bg-card)] text-[var(--rok-text-primary)] text-[11.5px] font-medium flex items-center gap-1 cursor-pointer disabled:opacity-40 transition"
              >
                {testing ? <Loader2 className="w-3 h-3 animate-spin" /> : <Play className="w-3 h-3" />}
                <span>{testing ? bi('测试中…', 'Testing…', lang) : bi('测试', 'Test', lang)}</span>
              </button>
            )}
            <button
              type="button"
              data-testid="models-refresh-btn"
              title={bi('重载配置', 'Reload config', lang)}
              aria-label={bi('重载配置', 'Reload config', lang)}
              disabled={loading}
              onClick={() => {
                if (canEditDefault) {
                  void api.forceModelReload().catch(() => undefined).then(() => {
                    load();
                    pushToast(bi('已触发模型重载', 'Reload triggered', lang), 'info');
                  });
                } else {
                  load();
                }
              }}
              className="w-8 h-8 rounded-full border border-[var(--rok-border-subtle)] bg-[var(--rok-bg-surface-2)] hover:bg-[var(--rok-bg-card)] flex items-center justify-center cursor-pointer disabled:opacity-60 transition"
            >
              <RefreshCw className={`w-3.5 h-3.5 text-[var(--rok-text-secondary)] ${loading ? 'animate-spin' : ''}`} />
            </button>
          </div>
        </div>

        {/* Inline Reasoning Effort Pills */}
        {defaultProfile && (
          <div className="flex items-center justify-between gap-2 pt-2 border-t border-[var(--rok-border-subtle)] flex-wrap">
            <span className="text-[12px] text-[var(--rok-text-secondary)] font-medium">
              {bi('推理强度', 'Reasoning effort', lang)}
            </span>
            <div className="inline-flex items-center gap-0.5 p-0.5 rounded-full bg-[var(--rok-bg-surface-2)] max-w-full overflow-x-auto rok-no-scrollbar">
              {(() => {
                const raw = defaultProfile.efforts && defaultProfile.efforts.length > 0
                  ? defaultProfile.efforts
                  : ['low', 'medium', 'high'];
                const choices: EffortLevel[] = ['default'];
                for (const item of raw) {
                  if (item && !choices.includes(item as EffortLevel)) {
                    choices.push(item as EffortLevel);
                  }
                }
                if (activeEffort && !choices.includes(activeEffort)) {
                  choices.push(activeEffort);
                }
                const labelOf = (ef: string) => {
                  switch (ef) {
                    case 'default': return bi('默认', 'Default', lang);
                    case 'auto': return bi('自动', 'Auto', lang);
                    case 'none': return bi('关闭', 'Off', lang);
                    case 'minimal': return bi('极低', 'Min', lang);
                    case 'low': return bi('低', 'Low', lang);
                    case 'medium': return bi('中', 'Med', lang);
                    case 'high': return bi('高', 'High', lang);
                    case 'xhigh': return bi('极高', 'XHigh', lang);
                    case 'max': return bi('最大', 'Max', lang);
                    case 'ultra': return bi('超高', 'Ultra', lang);
                    case 'persistent': return bi('持久', 'Persistent', lang);
                    default: return ef;
                  }
                };
                return choices.map((ef) => (
                  <button
                    key={ef}
                    type="button"
                    disabled={!canEditDefault || savingDefault}
                    onClick={() => void updateDefaultRoute(defaultProfile.id, ef)}
                    className={`h-6 px-2.5 rounded-full text-[11.5px] font-semibold whitespace-nowrap shrink-0 transition ${
                      canEditDefault ? 'cursor-pointer' : 'cursor-default'
                    } ${
                      activeEffort === ef
                        ? 'bg-[var(--rok-bg-card)] text-[var(--rok-text-primary)] shadow-xs'
                        : 'text-[var(--rok-text-muted)] hover:text-[var(--rok-text-primary)]'
                    }`}
                  >
                    {labelOf(ef)}
                  </button>
                ));
              })()}
            </div>
          </div>
        )}

        {testResult && (
          <div
            data-testid="models-test-result"
            className={`px-3 py-2 rounded-[10px] text-xs flex items-center gap-2 ${
              testResult.ok
                ? 'bg-[var(--rok-success)]/10 text-[var(--rok-success)]'
                : 'bg-[var(--rok-danger)]/10 text-[var(--rok-danger)]'
            }`}
          >
            <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
            <span className="truncate">{testResult.text}</span>
          </div>
        )}
      </div>

      {/* 1.5 Compact OAuth Quick-Connect Brand Cards (Magpie Style) */}
      {isAdmin && adminPortalUrl && (
        <div
          data-testid="models-oauth-compact-cards"
          className="p-3.5 rounded-[16px] bg-[var(--rok-bg-paper)] border border-[var(--rok-border-subtle)] space-y-2.5"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-[12.5px] font-semibold text-[var(--rok-text-primary)]">
              OAuth
            </span>
            <button
              type="button"
              onClick={() => openHostAdminUrl(`${adminPortalUrl}#models`)}
              className="text-[11px] font-semibold text-[var(--rok-text-primary)] hover:underline inline-flex items-center gap-0.5 cursor-pointer"
            >
              <span>{bi('管理', 'Manage', lang)}</span>
              <ExternalLink className="w-3 h-3" />
            </button>
          </div>
          <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
            {(
              [
                { id: 'openai', name: 'OpenAI', flow: 'PKCE' },
                { id: 'anthropic', name: 'Claude', flow: 'PKCE' },
                { id: 'google', name: 'Gemini', flow: 'PKCE' },
                { id: 'github-copilot', name: 'GitHub Copilot', flow: 'Device' },
                { id: 'qwen', name: 'Qwen', flow: 'OAuth' },
                { id: 'custom-oauth', name: bi('自定义', 'Custom', lang), flow: 'OAuth' },
              ] as const
            ).map((oauth) => (
              <button
                key={oauth.id}
                type="button"
                onClick={() => openHostAdminUrl(`${adminPortalUrl}#models`)}
                className="p-2 rounded-[12px] bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)] hover:border-[var(--rok-border)] flex items-center gap-2 text-left cursor-pointer transition"
              >
                <ConnectorIconTile id={oauth.id} name={oauth.name} size="sm" />
                <div className="min-w-0 flex-1">
                  <div className="text-[12px] font-semibold text-[var(--rok-text-primary)] truncate">
                    {oauth.name}
                  </div>
                  <div className="text-[10px] text-[var(--rok-text-muted)]">
                    {oauth.flow}
                  </div>
                </div>
              </button>
            ))}
          </div>
        </div>
      )}

      {/* 2. Provider-Grouped Interactive Model Cards + Synced Quick Selector */}
      <div className="space-y-2.5" data-setting-item-id="models.available">
        <div className="flex items-center justify-between gap-2 flex-wrap px-0.5">
          <div className="flex items-center gap-2">
            <span className="text-[13px] font-semibold text-[var(--rok-text-primary)]">
              {bi('可用模型', 'Available Models', lang)}
            </span>
            <span className="text-[11px] px-1.5 py-0.5 rounded-full bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-muted)] tabular-nums">
              {summaryProfiles.length}
            </span>
          </div>
          <HostModelPicker
            profiles={summaryProfiles}
            providers={config?.providers}
            value={effectiveDefaultRoute?.profileId ?? ''}
            defaultProfileId={effectiveDefaultRoute?.profileId ?? null}
            catalogModelsByProvider={catalogByProvider}
            size="pill"
            testId="models-default-route-select"
            ariaLabel={bi('已配置模型档案路由', 'Configured Model Profiles', lang)}
            emptyLabel={bi('未指定', 'None', lang)}
            disabled={!canEditDefault || savingDefault}
            lang={lang}
            onChange={(val) => selectDefaultProfile(val)}
            onEnableModel={
              canEditDefault && config
                ? async (pvId, mdId, disp, ctx) => {
                    const pid = await handleEnableModel(pvId, mdId, disp, ctx);
                    if (pid) selectDefaultProfile(pid);
                  }
                : undefined
            }
            className="h-8 max-w-[260px]"
          />
        </div>

        {summaryProfiles.length > 0 && (
          <div className="flex flex-col sm:flex-row gap-2 sm:items-center">
            <div className="relative flex-1 min-w-0">
              <Search className="w-3.5 h-3.5 text-[var(--rok-text-muted)] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={modelSearch}
                onChange={(e) => setModelSearch(e.target.value)}
                placeholder={bi('筛选，或输入任意模型 ID...', 'Filter, or enter any model ID...', lang)}
                className="w-full h-9 pl-8 pr-3 rounded-full bg-[var(--rok-bg-surface-2)] text-[13px] outline-none placeholder:text-[var(--rok-text-muted)]"
              />
            </div>
            <div className="flex items-center gap-1 overflow-x-auto rok-no-scrollbar shrink-0">
              <button
                type="button"
                aria-label={bi('全部服务商', 'All providers', lang)}
                onClick={() => setModelScope('all')}
                className={`h-8 w-8 rounded-[9px] inline-flex items-center justify-center shrink-0 cursor-pointer transition ${
                  modelScope === 'all'
                    ? 'bg-[#4F46E5]/12 text-[#4F46E5] dark:bg-[#818CF8]/22 dark:text-[#A5B4FC]'
                    : 'bg-[var(--rok-bg-surface-2)]/70 text-[var(--rok-text-secondary)] hover:bg-[var(--rok-bg-surface-2)]'
                }`}
              >
                <LayoutGrid className="w-4 h-4" />
              </button>
              <button
                type="button"
                aria-label={bi('收藏', 'Favorites', lang)}
                onClick={() => setModelScope('fav')}
                className={`h-8 w-8 rounded-[9px] inline-flex items-center justify-center shrink-0 cursor-pointer transition ${
                  modelScope === 'fav'
                    ? 'bg-[#4F46E5]/12 text-[#4F46E5] dark:bg-[#818CF8]/22 dark:text-[#A5B4FC]'
                    : 'bg-[var(--rok-bg-surface-2)]/70 text-[var(--rok-text-secondary)] hover:bg-[var(--rok-bg-surface-2)]'
                }`}
              >
                <Star className={`w-4 h-4 ${modelScope === 'fav' ? 'fill-current' : ''}`} />
              </button>
              {allProvidersForFilter.map((pf) => (
                <button
                  key={pf.id}
                  type="button"
                  title={pf.name}
                  aria-label={pf.name}
                  onClick={() => setModelScope(pf.id)}
                  className={`h-8 w-8 rounded-[9px] inline-flex items-center justify-center shrink-0 cursor-pointer transition ${
                    modelScope === pf.id
                      ? 'bg-[#4F46E5]/12 text-[#4F46E5] dark:bg-[#818CF8]/22 dark:text-[#A5B4FC]'
                      : 'bg-[var(--rok-bg-surface-2)]/70 text-[var(--rok-text-secondary)] hover:bg-[var(--rok-bg-surface-2)]'
                  }`}
                >
                  <ModelBrandIcon
                    brandKey={resolveModelBrandKey(pf.name, pf.baseUrl)}
                    fallbackLabel={pf.name}
                    size={16}
                  />
                </button>
              ))}
            </div>
          </div>
        )}

        <div className="space-y-2.5">
          {providerGroups.length === 0 && (
            <div className="py-6 text-center text-[12.5px] text-[var(--rok-text-muted)] rounded-[14px] border border-dashed border-[var(--rok-border-subtle)]">
              {modelScope === 'fav'
                ? bi('暂无收藏模型，点击右侧星标收藏', 'No favorite models yet', lang)
                : bi('无匹配模型', 'No matching models', lang)}
            </div>
          )}
          {providerGroups.map((prov) => {
            const brandId = resolveModelBrandKey(prov.name, prov.baseUrl);
            return (
              <div
                key={prov.id}
                className="rounded-[16px] bg-[var(--rok-bg-card)] border border-[var(--rok-border)] overflow-hidden"
              >
                <div className="px-3.5 py-2.5 bg-[var(--rok-bg-paper)] border-b border-[var(--rok-border-subtle)] flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 min-w-0">
                    <ModelBrandIcon brandKey={brandId} fallbackLabel={prov.name} size={18} />
                    <span className="text-[12.5px] font-semibold text-[var(--rok-text-primary)] truncate">
                      {prov.name}
                    </span>
                    {prov.apiFormat && (
                      <span className="text-[10.5px] px-1.5 py-0.5 rounded bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-muted)] font-mono">
                        {prov.apiFormat}
                      </span>
                    )}
                    {prov.authType && prov.authType !== 'none' && (
                      <span
                        className={`text-[10px] px-1.5 py-0.5 rounded-full font-semibold ${
                          prov.authType === 'oauth'
                            ? 'bg-[var(--rok-success)]/14 text-[var(--rok-success)]'
                            : 'bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-muted)]'
                        }`}
                      >
                        {prov.authType === 'oauth' ? 'OAuth' : 'API'}
                      </span>
                    )}
                  </div>
                  <span className="text-[11px] text-[var(--rok-text-muted)] tabular-nums">
                    {prov.profiles.length}
                  </span>
                </div>
                <div className="divide-y divide-[var(--rok-border-subtle)]">
                  {prov.profiles.map((prof) => {
                    const isDecisionProf = isDecisionModelId(prof.model);
                    const isGateActive = Boolean(
                      isDecisionProf && config?.scenarioRoutes?.decisionGate?.profileId === prof.id,
                    );
                    const isActive = isDecisionProf
                      ? isGateActive
                      : prof.id === effectiveDefaultRoute?.profileId;
                    const lat = profileLatency[prof.id];
                    const isTestingThis = testingProfileId === prof.id;
                    const ctxLabel = formatShortContext(prof.contextWindowTokens);
                    const dispName = displayModelName(prof.name, prof.model, prov.name);
                    const fk = favoriteModelKey(prov.id, prof.model);
                    const isFav = favModelSet.has(fk);
                    const itemBrand = resolveProfileBrandKey(prof, { name: prov.name, baseUrl: prov.baseUrl });
                    return (
                      <div
                        key={prof.id}
                        className={`px-3.5 py-2.5 flex items-center justify-between gap-2 transition-colors ${
                          isActive
                            ? 'bg-[#4F46E5]/8 dark:bg-[#818CF8]/14'
                            : canEditDefault
                              ? 'hover:bg-[var(--rok-bg-surface-2)]/60'
                              : ''
                        }`}
                      >
                        <button
                          type="button"
                          disabled={!canEditDefault || savingDefault}
                          onClick={() => {
                            if (isDecisionProf && config) {
                              const nextSc = {
                                ...(config.scenarioRoutes ?? {}),
                                decisionGate: { profileId: prof.id, effort: 'default' as const },
                              };
                              void saveConfig({ ...config, scenarioRoutes: nextSc });
                              return;
                            }
                            selectDefaultProfile(prof.id);
                          }}
                          className={`flex items-center gap-2.5 min-w-0 flex-1 text-left ${
                            canEditDefault ? 'cursor-pointer' : 'cursor-default'
                          }`}
                        >
                          <ModelBrandIcon brandKey={itemBrand} fallbackLabel={dispName} size={18} />
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-1.5 flex-wrap">
                              <span className="text-[13px] font-semibold text-[var(--rok-text-primary)] truncate">
                                {dispName}
                              </span>
                              {isDecisionProf ? (
                                <span className="text-[10.5px] px-1.5 py-[1px] rounded-[6px] font-medium bg-[#0EA5E9]/12 text-[#0284C7] dark:bg-[#38BDF8]/20 dark:text-[#7DD3FC]">
                                  {isGateActive ? bi('决策门控', 'Gate', lang) : 'DECISION'}
                                </span>
                              ) : (
                                <span className="text-[10.5px] px-1.5 py-[1px] rounded-[6px] font-medium bg-[#4F46E5]/10 text-[#4F46E5] dark:bg-[#818CF8]/22 dark:text-[#C7D2FE]">
                                  {isActive ? bi('默认', 'Default', lang) : ctxLabel ?? '128K'}
                                </span>
                              )}
                              <span className="text-[11px] font-mono text-[var(--rok-text-muted)] truncate">
                                {prof.model}
                              </span>
                              {prof.authType === 'oauth' && (
                                <span
                                  data-testid={`models-profile-oauth-${prof.id}`}
                                  className={`text-[10px] px-1.5 py-0.5 rounded-full font-semibold ${
                                    prof.oauthStatus === 'expired' || prof.oauthStatus === 'error'
                                      ? 'bg-[var(--rok-danger)]/14 text-[var(--rok-danger)]'
                                      : 'bg-[var(--rok-success)]/14 text-[var(--rok-success)]'
                                  }`}
                                >
                                  {prof.accountLabel ? `OAuth · ${prof.accountLabel}` : 'OAuth'}
                                </span>
                              )}
                              {prof.authType === 'oauth' &&
                                (prof.oauthStatus === 'expired' || prof.oauthStatus === 'error') && (
                                  <span
                                    data-testid={`models-profile-expired-${prof.id}`}
                                    className="text-[10px] px-1.5 py-0.5 rounded-full font-semibold bg-[var(--rok-warning)]/18 text-[var(--rok-warning)]"
                                  >
                                    {prof.oauthStatus === 'error'
                                      ? bi('授权异常', 'Error', lang)
                                      : bi('已过期', 'Expired', lang)}
                                  </span>
                                )}
                            </div>
                          </div>
                        </button>
                        <div className="flex items-center gap-1.5 shrink-0">
                          {lat && (
                            <span
                              className={`text-[10.5px] px-1.5 py-0.5 rounded font-medium tabular-nums ${
                                lat.ok
                                  ? 'bg-[var(--rok-success)]/12 text-[var(--rok-success)]'
                                  : 'bg-[var(--rok-danger)]/12 text-[var(--rok-danger)]'
                              }`}
                            >
                              {lat.ok ? `${lat.latencyMs ?? 0}ms` : bi('失败', 'Err', lang)}
                            </span>
                          )}
                          {canEditDefault &&
                            prof.authType === 'oauth' &&
                            (prof.oauthStatus === 'expired' || prof.oauthStatus === 'error') && (
                              <button
                                type="button"
                                data-testid={`models-oauth-refresh-${prof.id}`}
                                disabled={refreshingOAuthId === prof.id}
                                onClick={() => void handleRefreshOAuth(prof.id, prof.providerId)}
                                className="h-6 px-2.5 rounded-full bg-[var(--rok-warning)]/18 hover:bg-[var(--rok-warning)]/28 text-[var(--rok-warning)] text-[11px] font-semibold inline-flex items-center gap-1 cursor-pointer disabled:opacity-50"
                              >
                                <RefreshCw
                                  className={`w-3 h-3 ${
                                    refreshingOAuthId === prof.id ? 'animate-spin' : ''
                                  }`}
                                />
                                <span>{bi('刷新', 'Refresh', lang)}</span>
                              </button>
                            )}
                          {canEditDefault && (
                            <button
                              type="button"
                              disabled={isTestingThis}
                              onClick={() => void handleTestProfile(prof.id)}
                              className="h-6 px-2.5 rounded-full bg-[var(--rok-bg-surface-2)] hover:bg-[var(--rok-border)] text-[11px] font-medium text-[var(--rok-text-secondary)] cursor-pointer disabled:opacity-50"
                            >
                              {isTestingThis ? '…' : bi('测试', 'Test', lang)}
                            </button>
                          )}
                          <button
                            type="button"
                            aria-label={isFav ? bi('取消收藏', 'Unfavorite', lang) : bi('收藏', 'Favorite', lang)}
                            aria-pressed={isFav}
                            onClick={() => setFavoriteModels(toggleFavoriteModel(fk))}
                            className={`w-6 h-6 rounded-[6px] inline-flex items-center justify-center cursor-pointer transition ${
                              isFav
                                ? 'text-[#F59E0B]'
                                : 'text-[var(--rok-text-muted)] opacity-50 hover:opacity-100'
                            }`}
                          >
                            <Star className={`w-3.5 h-3.5 ${isFav ? 'fill-current' : ''}`} />
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {/* 3. Collapsible 6 Scenario Routes (when full config is accessible to admin) */}
      {config && canEditDefault && (
        <div
          data-testid="models-scenario-routes"
          className="rounded-[16px] bg-[var(--rok-bg-paper)] border border-[var(--rok-border-subtle)] overflow-hidden"
        >
          <button
            type="button"
            onClick={() => setScenariosOpen((o) => !o)}
            className="w-full px-4 py-3 flex items-center justify-between gap-2 text-left cursor-pointer hover:bg-[var(--rok-bg-surface-2)]/50 transition"
          >
            <div className="flex items-center gap-2">
              <SlidersHorizontal className="w-3.5 h-3.5 text-[var(--rok-text-muted)]" />
              <span className="text-[13px] font-semibold text-[var(--rok-text-primary)]">
                {bi('场景专属路由', 'Scenario Routes', lang)}
              </span>
              <span className="text-[11px] px-2 py-0.5 rounded-full bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-muted)]">
                {scenarioOverrideCount > 0
                  ? bi(`${scenarioOverrideCount} 项自定义`, `${scenarioOverrideCount} custom`, lang)
                  : bi('全部沿用默认', 'All default', lang)}
              </span>
            </div>
            <ChevronDown
              className={`w-4 h-4 text-[var(--rok-text-muted)] transition-transform duration-200 ${
                scenariosOpen ? 'rotate-180' : ''
              }`}
            />
          </button>
          <div className="rok-accordion" data-open={scenariosOpen ? 'true' : 'false'}>
            <div className="rok-accordion-inner">
              <div className="px-4 pb-3.5 pt-1 grid grid-cols-1 sm:grid-cols-2 gap-2.5 border-t border-[var(--rok-border-subtle)]">
                {SCENARIOS.map((sc) => {
                  const cur = config.scenarioRoutes?.[sc.key]?.profileId ?? '';
                  const isVoiceCallScenario = sc.key === 'voiceCall';
                  return (
                    <div
                      key={sc.key}
                      className="p-2.5 rounded-[12px] bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)] space-y-1.5"
                    >
                      <span className="block text-[12px] font-medium text-[var(--rok-text-secondary)]">
                        {bi(sc.zh, sc.en, lang)}
                      </span>
                      {isVoiceCallScenario && (
                        <span className="block text-[10.5px] leading-snug text-[var(--rok-text-muted)]">
                          {bi(
                            '未设置时默认跟随各 Bot 自身模型；通话时作为低延迟前台，复杂操作异步派单给主线程。',
                            'Defaults to each Bot’s own model when unset; runs as a fast spoken frontdesk that dispatches tasks to the main thread.',
                            lang,
                          )}
                        </span>
                      )}
                      <HostModelPicker
                        profiles={summaryProfiles}
                        providers={config.providers}
                        value={cur}
                        defaultProfileId={effectiveDefaultRoute?.profileId ?? null}
                        allowInherit
                        inheritLabel={
                          isVoiceCallScenario
                            ? bi('跟随 Bot 模型', 'Follow Bot model', lang)
                            : bi('沿用默认路由', 'Follow default route', lang)
                        }
                        catalogModelsByProvider={catalogByProvider}
                        allowedModalities={sc.key === 'decisionGate' ? ['decision', 'chat'] : undefined}
                        size="sm"
                        testId={`scenario-route-${sc.key}`}
                        title={bi(`选择「${sc.zh}」模型`, `Model for ${sc.en}`, lang)}
                        lang={lang}
                        onChange={(val) => {
                          const nextSc = { ...(config.scenarioRoutes ?? {}) };
                          if (!val) delete nextSc[sc.key];
                          else nextSc[sc.key] = { profileId: val, effort: 'default' };
                          void saveConfig({ ...config, scenarioRoutes: nextSc });
                        }}
                        onEnableModel={
                          canEditDefault
                            ? async (pvId, mdId, disp, ctx) => {
                                const pid = await handleEnableModel(pvId, mdId, disp, ctx);
                                if (pid) {
                                  const nextSc = { ...(config.scenarioRoutes ?? {}) };
                                  nextSc[sc.key] = { profileId: pid, effort: 'default' };
                                  void saveConfig({ ...config, scenarioRoutes: nextSc });
                                }
                              }
                            : undefined
                        }
                        className="w-full"
                      />
                    </div>
                  );
                })}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* 4. Collapsible Per-Bot Model Routing Management */}
      {(() => {
        const configurableBots = agents.filter((a) => !a.isGroup);
        if (configurableBots.length === 0) return null;
        const botRoutesMap = modelSummary?.botRoutes ?? config?.botRoutes ?? {};
        const botVoiceRoutesMap = modelSummary?.botVoiceRoutes ?? config?.botVoiceRoutes ?? {};
        const globalVoiceProfileId =
          modelSummary?.voiceCallRoute?.profileId ?? config?.scenarioRoutes?.voiceCall?.profileId ?? '';
        const botOverrideCount = configurableBots.filter(
          (b) => Boolean(botRoutesMap[b.id]?.profileId || botVoiceRoutesMap[b.id]?.profileId),
        ).length;
        const handleSwitchBotVoice = async (botId: string, nextProfileId: string | null) => {
          if (savingBotId) return;
          setSavingBotId(botId);
          try {
            await switchBotVoiceModelRoute(botId, { profileId: nextProfileId });
            if (config) {
              const nextBotVoiceRoutes = { ...(config.botVoiceRoutes ?? {}) };
              if (!nextProfileId) delete nextBotVoiceRoutes[botId];
              else {
                nextBotVoiceRoutes[botId] = {
                  profileId: nextProfileId,
                  effort: nextBotVoiceRoutes[botId]?.effort ?? 'default',
                };
              }
              setConfig({ ...config, botVoiceRoutes: nextBotVoiceRoutes });
            }
            pushToast(
              nextProfileId
                ? bi('已更新语音通话模型，下一句生效', 'Voice call model updated for next turn', lang)
                : bi('已恢复跟随 Bot/全局通话模型', 'Voice call model reset to inherit', lang),
              'success',
            );
          } catch (err) {
            pushToast(err instanceof Error ? err.message : bi('切换失败', 'Switch failed', lang), 'danger');
          } finally {
            setSavingBotId(null);
          }
        };
        const handleSwitchBot = async (
          botId: string,
          nextProfileId: string | null,
          nextFallbacksOverride?: RouteFallback[],
        ) => {
          if (savingBotId) return;
          setSavingBotId(botId);
          try {
            const existingRoute = botRoutesMap[botId];
            const preservedFallbacks = nextProfileId
              ? (nextFallbacksOverride ?? existingRoute?.fallbacks ?? []).slice(0, 12).map((fb, idx) => ({
                  profileId: fb.profileId,
                  effort: (fb.effort || 'default') as EffortLevel,
                  order: idx,
                }))
              : [];
            const res = await switchBotModelRoute(botId, {
              profileId: nextProfileId,
              ...(nextProfileId
                ? {
                    effort: existingRoute?.effort ?? 'default',
                    fallbacks: preservedFallbacks,
                  }
                : {}),
            });
            if (config) {
              const nextBotRoutes = { ...(config.botRoutes ?? {}) };
              if (!nextProfileId) delete nextBotRoutes[botId];
              else {
                nextBotRoutes[botId] = {
                  profileId: nextProfileId,
                  effort: existingRoute?.effort ?? nextBotRoutes[botId]?.effort ?? 'default',
                  fallbacks: preservedFallbacks,
                };
              }
              setConfig({ ...config, botRoutes: nextBotRoutes });
            }
            pushToast(
              nextFallbacksOverride !== undefined
                ? bi('次选回退模型已更新', 'Fallback models updated', lang)
                : res.applied === 'next_turn'
                  ? bi('已应用，下一轮对话生效', 'Applied for next turn', lang)
                  : bi('已更新 Bot 模型', 'Bot model updated', lang),
              'success',
            );
          } catch (err) {
            pushToast(err instanceof Error ? err.message : bi('切换失败', 'Switch failed', lang), 'danger');
          } finally {
            setSavingBotId(null);
          }
        };
        return (
          <div
            data-testid="models-per-bot-section"
            data-setting-item-id="models.per-bot"
            className="rounded-[16px] bg-[var(--rok-bg-paper)] border border-[var(--rok-border-subtle)] overflow-hidden"
          >
            <button
              type="button"
              data-testid="models-per-bot-toggle"
              onClick={() => setBotRoutesOpen((o) => !o)}
              className="w-full px-4 py-3 flex items-center justify-between gap-2 text-left cursor-pointer hover:bg-[var(--rok-bg-surface-2)]/50 transition"
            >
              <div className="flex items-center gap-2">
                <span className="text-[13px] font-semibold text-[var(--rok-text-primary)]">
                  {bi('Bot 专属模型', 'Per-Bot Models', lang)}
                </span>
                <span className="text-[11px] px-2 py-0.5 rounded-full bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-muted)]">
                  {botOverrideCount > 0
                    ? bi(`${botOverrideCount} 个专属`, `${botOverrideCount} custom`, lang)
                    : bi('全部跟随默认', 'All default', lang)}
                </span>
              </div>
              <ChevronDown
                className={`w-4 h-4 text-[var(--rok-text-muted)] transition-transform duration-200 ${
                  botRoutesOpen ? 'rotate-180' : ''
                }`}
              />
            </button>
            <div className="rok-accordion" data-open={botRoutesOpen ? 'true' : 'false'}>
              <div className="rok-accordion-inner">
                <div className="px-3 pb-3 pt-2 border-t border-[var(--rok-border-subtle)] space-y-2">
                  {configurableBots.map((bot) => {
                    const curRoute = botRoutesMap[bot.id];
                    const curPid = curRoute?.profileId ?? '';
                    const curFallbacks: RouteFallback[] = Array.isArray(curRoute?.fallbacks)
                      ? curRoute.fallbacks
                      : [];
                    const isCustom = Boolean(curPid);
                    const ext = bot as { avatarStyle?: string; avatarShape?: string; avatarColor?: string };
                    return (
                      <div
                        key={bot.id}
                        className="px-2.5 py-2 rounded-[12px] bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)] space-y-2"
                      >
                        <div className="flex items-center gap-2">
                          <RokBotLivingAvatar
                            id={bot.id}
                            name={bot.name}
                            avatarStyle={ext.avatarStyle}
                            avatarShape={ext.avatarShape}
                            avatarColor={ext.avatarColor}
                            avatarUrl={bot.avatarUrl}
                            avatarDataUrl={bot.avatarDataUrl}
                            size={28}
                          />
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-1.5">
                              <span className="text-[12.5px] font-semibold text-[var(--rok-text-primary)] truncate">
                                {bot.name || bot.id}
                              </span>
                              <span
                                className={`text-[9.5px] px-1.5 py-0 rounded-full font-semibold shrink-0 ${
                                  isCustom
                                    ? 'bg-[var(--rok-accent)]/12 text-[var(--rok-text-primary)]'
                                    : 'bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-muted)]'
                                }`}
                              >
                                {isCustom ? bi('专属', 'Custom', lang) : bi('默认', 'Default', lang)}
                              </span>
                              {curFallbacks.length > 0 && (
                                <span className="text-[9.5px] px-1.5 py-0 rounded-full font-semibold bg-[#4F46E5]/10 text-[#4F46E5] dark:bg-[#818CF8]/22 dark:text-[#C7D2FE] shrink-0">
                                  {bi(`${curFallbacks.length} 次选`, `${curFallbacks.length} FB`, lang)}
                                </span>
                              )}
                            </div>
                          </div>
                          <HostModelPicker
                            profiles={summaryProfiles}
                            providers={config?.providers}
                            value={curPid}
                            defaultProfileId={effectiveDefaultRoute?.profileId ?? null}
                            allowInherit
                            inheritLabel={bi('沿用默认路由', 'Follow default route', lang)}
                            catalogModelsByProvider={catalogByProvider}
                            size="pill"
                            testId={`models-bot-route-select-${bot.id}`}
                            title={bi(`选择 ${bot.name || bot.id} 模型`, `Model for ${bot.name || bot.id}`, lang)}
                            disabled={savingBotId === bot.id}
                            lang={lang}
                            onChange={(val) => void handleSwitchBot(bot.id, val || null)}
                            onEnableModel={
                              canEditDefault && config
                                ? async (pvId, mdId, disp, ctx) => {
                                    const pid = await handleEnableModel(pvId, mdId, disp, ctx);
                                    if (pid) void handleSwitchBot(bot.id, pid);
                                  }
                                : undefined
                            }
                            className="max-w-[175px] rounded-lg"
                          />
                          {curFallbacks.length < 12 && summaryProfiles.length > 0 && (
                            <button
                              type="button"
                              disabled={savingBotId === bot.id}
                              onClick={() => {
                                const basePrimary = curPid || effectiveDefaultRoute?.profileId || summaryProfiles[0]?.id || '';
                                if (!basePrimary) return;
                                const used = new Set([basePrimary, ...curFallbacks.map((f) => f.profileId)]);
                                const cand =
                                  summaryProfiles.find((p) => !used.has(p.id)) ??
                                  summaryProfiles[1] ??
                                  summaryProfiles[0];
                                if (!cand) return;
                                void handleSwitchBot(bot.id, basePrimary, [
                                  ...curFallbacks,
                                  { profileId: cand.id, effort: 'default', order: curFallbacks.length },
                                ]);
                              }}
                              className="h-7 px-1.5 rounded-lg bg-[var(--rok-bg-surface-2)] hover:bg-[var(--rok-border)] text-[10.5px] font-medium text-[var(--rok-text-secondary)] shrink-0 cursor-pointer disabled:opacity-40 inline-flex items-center gap-0.5"
                              title={bi('添加次选回退模型', 'Add fallback model', lang)}
                            >
                              <Plus className="w-3 h-3" />
                              {bi('次选', 'FB', lang)}
                            </button>
                          )}
                          {isCustom && (
                            <button
                              type="button"
                              disabled={savingBotId === bot.id}
                              onClick={() => void handleSwitchBot(bot.id, null)}
                              className="h-7 px-2 rounded-lg bg-[var(--rok-bg-surface-2)] hover:bg-[var(--rok-border)] text-[10.5px] font-medium text-[var(--rok-text-secondary)] shrink-0 cursor-pointer disabled:opacity-50"
                            >
                              {bi('重置', 'Reset', lang)}
                            </button>
                          )}
                        </div>
                        <div className="flex items-center justify-between gap-2 pt-1 border-t border-[var(--rok-border-subtle)]/60">
                          <span className="text-[11px] text-[var(--rok-text-muted)] pl-1">
                            {bi('语音通话模型', 'Voice call model', lang)}
                          </span>
                          <HostModelPicker
                            profiles={summaryProfiles}
                            providers={config?.providers}
                            value={botVoiceRoutesMap[bot.id]?.profileId ?? ''}
                            defaultProfileId={curPid || globalVoiceProfileId || effectiveDefaultRoute?.profileId || null}
                            allowInherit
                            inheritLabel={
                              globalVoiceProfileId
                                ? bi('跟随全局通话模型', 'Follow global voice model', lang)
                                : bi('跟随 Bot 模型', 'Follow Bot model', lang)
                            }
                            catalogModelsByProvider={catalogByProvider}
                            size="pill"
                            testId={`models-bot-voice-route-select-${bot.id}`}
                            title={bi(`选择 ${bot.name || bot.id} 语音通话模型`, `Voice call model for ${bot.name || bot.id}`, lang)}
                            disabled={savingBotId === bot.id}
                            lang={lang}
                            onChange={(val) => void handleSwitchBotVoice(bot.id, val || null)}
                            className="max-w-[195px] rounded-lg"
                          />
                        </div>
                        {isCustom && curFallbacks.length > 0 && (
                          <div className="ml-8 pl-2.5 border-l-2 border-[var(--rok-border-subtle)] space-y-1.5">
                            {curFallbacks.map((fb, idx) => (
                              <div key={`${fb.profileId}-${idx}`} className="flex items-center gap-1.5">
                                <span className="text-[10px] font-semibold text-[var(--rok-text-muted)] w-8 shrink-0">
                                  {bi(`次${idx + 1}`, `FB${idx + 1}`, lang)}
                                </span>
                                <div className="min-w-0 flex-1">
                                  <HostModelPicker
                                    profiles={summaryProfiles}
                                    providers={config?.providers}
                                    value={fb.profileId}
                                    allowInherit={false}
                                    catalogModelsByProvider={catalogByProvider}
                                    size="pill"
                                    disabled={savingBotId === bot.id}
                                    lang={lang}
                                    onChange={(val) => {
                                      if (!val) return;
                                      const next = curFallbacks.map((item, i) =>
                                        i === idx ? { ...item, profileId: val } : item,
                                      );
                                      void handleSwitchBot(bot.id, curPid, next);
                                    }}
                                    className="w-full rounded-lg"
                                  />
                                </div>
                                <select
                                  value={fb.effort || 'default'}
                                  disabled={savingBotId === bot.id}
                                  onChange={(e) => {
                                    const next = curFallbacks.map((item, i) =>
                                      i === idx ? { ...item, effort: e.target.value as EffortLevel } : item,
                                    );
                                    void handleSwitchBot(bot.id, curPid, next);
                                  }}
                                  className="h-6 px-1.5 rounded-md bg-[var(--rok-bg-surface-2)] border border-[var(--rok-border-subtle)] text-[10.5px] text-[var(--rok-text-secondary)] shrink-0"
                                >
                                  {(() => {
                                    const fbProf = summaryProfiles.find((p) => p.id === fb.profileId);
                                    const raw = fbProf?.efforts && fbProf.efforts.length > 0
                                      ? fbProf.efforts
                                      : ['low', 'medium', 'high'];
                                    const opts: string[] = ['default'];
                                    for (const e of raw) if (e && !opts.includes(e)) opts.push(e);
                                    const cur = fb.effort || 'default';
                                    if (!opts.includes(cur)) opts.push(cur);
                                    return opts.map((ef) => (
                                      <option key={ef} value={ef}>
                                        {ef === 'default'
                                          ? bi('默认', 'Def', lang)
                                          : ef === 'none'
                                            ? bi('关闭', 'Off', lang)
                                            : ef === 'minimal'
                                              ? bi('极低', 'Min', lang)
                                              : ef === 'low'
                                                ? bi('低', 'Low', lang)
                                                : ef === 'medium'
                                                  ? bi('中', 'Med', lang)
                                                  : ef === 'high'
                                                    ? bi('高', 'High', lang)
                                                    : ef === 'xhigh'
                                                      ? bi('极高', 'XHigh', lang)
                                                      : ef === 'max'
                                                        ? bi('最大', 'Max', lang)
                                                        : ef === 'ultra'
                                                          ? bi('超高', 'Ultra', lang)
                                                          : ef === 'persistent'
                                                            ? bi('持久', 'Persistent', lang)
                                                            : ef}
                                      </option>
                                    ));
                                  })()}
                                </select>
                                <button
                                  type="button"
                                  disabled={savingBotId === bot.id || idx === 0}
                                  onClick={() => {
                                    const next = [...curFallbacks];
                                    [next[idx - 1], next[idx]] = [next[idx]!, next[idx - 1]!];
                                    void handleSwitchBot(bot.id, curPid, next);
                                  }}
                                  className="w-5 h-5 rounded flex items-center justify-center text-[var(--rok-text-muted)] hover:text-[var(--rok-text-primary)] cursor-pointer disabled:opacity-30"
                                >
                                  <ChevronUp className="w-3 h-3" />
                                </button>
                                <button
                                  type="button"
                                  disabled={savingBotId === bot.id || idx >= curFallbacks.length - 1}
                                  onClick={() => {
                                    const next = [...curFallbacks];
                                    [next[idx + 1], next[idx]] = [next[idx]!, next[idx + 1]!];
                                    void handleSwitchBot(bot.id, curPid, next);
                                  }}
                                  className="w-5 h-5 rounded flex items-center justify-center text-[var(--rok-text-muted)] hover:text-[var(--rok-text-primary)] cursor-pointer disabled:opacity-30"
                                >
                                  <ChevronDown className="w-3 h-3" />
                                </button>
                                <button
                                  type="button"
                                  disabled={savingBotId === bot.id}
                                  onClick={() => {
                                    const next = curFallbacks.filter((_, i) => i !== idx);
                                    void handleSwitchBot(bot.id, curPid, next);
                                  }}
                                  className="w-5 h-5 rounded flex items-center justify-center text-[var(--rok-text-muted)] hover:text-red-500 cursor-pointer disabled:opacity-30"
                                >
                                  <X className="w-3 h-3" />
                                </button>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            </div>
          </div>
        );
      })()}

      {/* 5. Host Admin Console note */}
      {hostAdminCard}
    </div>
  );
};

export const UsageSettingsPanel: React.FC = () => {
  const lang = useSessionStore((s) => s.lang);
  const activeAccount = useSessionStore((s) => s.activeAccount);
  const agents = useRosterStore((s) => s.agents);
  const pushToast = useUiStore((s) => s.pushToast);
  const usageFilterAgentId = useUiStore((s) => s.usageFilterAgentId);
  const setUsageFilterAgentId = useUiStore((s) => s.setUsageFilterAgentId);

  const isAdmin = isAdminAccount(activeAccount);
  const [range, setRange] = useState<'today' | '7d' | '30d' | 'all' | 'custom'>('today');
  const [customFrom, setCustomFrom] = useState(() => {
    const d = new Date();
    d.setDate(d.getDate() - 6);
    return d.toISOString().slice(0, 10);
  });
  const [customTo, setCustomTo] = useState(() => new Date().toISOString().slice(0, 10));
  const [scope, setScope] = useState<'self' | 'all'>(() => (isAdmin ? 'all' : 'self'));
  const [filters, setFilters] = useState<{
    model?: string;
    provider?: string;
    profile?: string;
    kind?: string;
    role?: string;
    user?: string;
    status?: string;
  }>({});
  const [breakdownDim, setBreakdownDim] = useState<'model' | 'provider' | 'profile' | 'kind' | 'agent' | 'user'>('model');

  useEffect(() => {
    if (!isAdmin && scope !== 'self') {
      setScope('self');
    }
    if (!isAdmin || scope === 'self') {
      setFilters((prev) => (prev.user ? { ...prev, user: undefined } : prev));
      setBreakdownDim((prev) => (prev === 'user' ? 'model' : prev));
    }
  }, [isAdmin, scope]);
  const [sortBy, setSortBy] = useState<'total' | 'requests' | 'cacheHitRate' | 'avgDurationMs' | 'outputTokensPerSec' | 'failureRate' | 'cost'>('total');
  const [offset, setOffset] = useState(0);
  const pageSize = 20;
  const [refreshTick, setRefreshTick] = useState(0);
  const [loading, setLoading] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [trendMode, setTrendMode] = useState<UsageTrendMode>('type');
  const [report, setReport] = useState<UsageReportResponse | null>(null);
  const [diagTurns, setDiagTurns] = useState<Record<string, unknown> | null>(null);
  const [diagBench, setDiagBench] = useState<Record<string, unknown> | null>(null);
  const [diagHealth, setDiagHealth] = useState<Record<string, unknown> | null>(null);

  useEffect(() => {
    setOffset(0);
  }, [range, customFrom, customTo, scope, usageFilterAgentId, filters.model, filters.provider, filters.profile, filters.kind, filters.role, filters.user, filters.status]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    const diagScope = isAdmin && scope === 'all' ? 'all' : 'self';
    const turnPromise = typeof api.getLocalTurnDiagnostics === 'function'
      ? api.getLocalTurnDiagnostics({
          ...(usageFilterAgentId ? { agentId: usageFilterAgentId } : {}),
          ...(filters.model ? { model: filters.model } : {}),
          range: range === 'custom' ? '7d' : range,
          scope: diagScope,
          limit: 12,
        }).catch(() => null)
      : Promise.resolve(null);
    const benchPromise = typeof api.getLocalBenchDiagnostics === 'function'
      ? api.getLocalBenchDiagnostics({
          ...(filters.model ? { model: filters.model } : {}),
        }).catch(() => null)
      : Promise.resolve(null);
    const healthPromise = typeof api.getLocalHealthDiagnostics === 'function'
      ? api.getLocalHealthDiagnostics({ scope: diagScope }).catch(() => null)
      : Promise.resolve(null);
    void Promise.all([
      api.getUsageReport({
        range,
        ...(range === 'custom' ? { from: customFrom, to: customTo } : {}),
        ...(isAdmin ? { scope } : {}),
        ...(usageFilterAgentId ? { agent: usageFilterAgentId } : {}),
        ...(filters.model ? { model: filters.model } : {}),
        ...(filters.provider ? { provider: filters.provider } : {}),
        ...(filters.profile ? { profile: filters.profile } : {}),
        ...(filters.kind ? { kind: filters.kind } : {}),
        ...(filters.role ? { role: filters.role } : {}),
        ...(filters.user ? { user: filters.user } : {}),
        ...(filters.status ? { status: filters.status } : {}),
        offset,
        limit: pageSize,
      }).catch(() => null),
      turnPromise,
      benchPromise,
      healthPromise,
    ])
      .then(([res, td, bd, hd]) => {
        if (!cancelled) {
          setReport(res);
          setDiagTurns(td);
          setDiagBench(bd);
          setDiagHealth(hd);
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [range, customFrom, customTo, scope, isAdmin, usageFilterAgentId, filters, offset, refreshTick]);

  const handleExportCsv = async () => {
    setExporting(true);
    try {
      const res = await api.exportUsageCsv({
        range,
        ...(range === 'custom' ? { from: customFrom, to: customTo } : {}),
        ...(isAdmin ? { scope } : {}),
        ...(usageFilterAgentId ? { agent: usageFilterAgentId } : {}),
        ...(filters.model ? { model: filters.model } : {}),
        ...(filters.provider ? { provider: filters.provider } : {}),
        ...(filters.profile ? { profile: filters.profile } : {}),
        ...(filters.kind ? { kind: filters.kind } : {}),
        ...(filters.role ? { role: filters.role } : {}),
        ...(filters.user ? { user: filters.user } : {}),
        ...(filters.status ? { status: filters.status } : {}),
      });
      if (!res.csv) {
        pushToast(bi('暂无可导出的记录', 'No rows to export', lang), 'info');
        return;
      }
      const blob = new Blob([res.csv.startsWith('\uFEFF') ? res.csv : `\uFEFF${res.csv}`], {
        type: 'text/csv;charset=utf-8;',
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = res.filename || `rokbot-usage-${range}.csv`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      pushToast(bi(`已导出 ${res.filename}`, `Exported ${res.filename}`, lang), 'success');
    } catch (err) {
      pushToast(err instanceof Error ? err.message : bi('导出失败', 'Export failed', lang), 'danger');
    } finally {
      setExporting(false);
    }
  };

  const totals = (report?.totals ?? {}) as {
    total?: number;
    input?: number;
    output?: number;
    cached?: number;
    cacheWrite?: number;
    reasoning?: number;
    requests?: number;
    failed?: number;
    cancelled?: number;
    failureRate?: number | null;
    cacheHitRate?: number | null;
    avgDurationMs?: number | null;
    p50DurationMs?: number | null;
    p95DurationMs?: number | null;
    avgTtftMs?: number | null;
    p50TtftMs?: number | null;
    outputTokensPerSec?: number | null;
    totalTokensPerSec?: number | null;
    cost?: number | null;
  };
  const changes = (report as {
    changes?: {
      total?: number | null;
      totalTokens?: number | null;
      requests?: number | null;
      input?: number | null;
      output?: number | null;
      cacheHitRate?: number | null;
      avgDurationMs?: number | null;
      outputTokensPerSec?: number | null;
      failureRate?: number | null;
      cost?: number | null;
    } | null;
  } | null)?.changes;
  const buckets = ((report?.buckets ?? []) as UsageBucketLike[]);
  const reportUnit = report?.range?.unit ?? (range === 'today' ? 'hour' : 'day');
  const reportSeries = report?.series ?? [];
  const optionsMap = report?.options ?? {};
  const byModel = report?.dimensions?.model ?? [];
  const metricValue = (row: unknown, key: string): number => {
    const raw = (row as Record<string, unknown>)[key];
    return typeof raw === 'number' && Number.isFinite(raw) ? raw : -1;
  };
  const activeDimRows = [...(report?.dimensions?.[breakdownDim] ?? [])].sort((a, b) => {
    return metricValue(b, sortBy) - metricValue(a, sortBy);
  });
  const totalTok = totals.total ?? 0;
  const maxActiveRow = Math.max(1, ...activeDimRows.map((r) => r.total));
  const reqPage = report?.requests;
  const recentItems: Array<Record<string, unknown>> =
    (reqPage?.items as Array<Record<string, unknown>> | undefined) ??
    ((report as { items?: Array<Record<string, unknown>> } | null)?.items ?? []);
  const totalRequestsCount = reqPage?.total ?? recentItems.length;
  const botList = agents.filter((a) => !a.isGroup);

  const deltaTone = (raw: number | null | undefined, invert = false) => {
    if (raw == null || !Number.isFinite(raw) || raw === 0) {
      return 'bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-muted)]';
    }
    const isGood = invert ? raw < 0 : raw > 0;
    return isGood ? 'bg-[#1BAF7A]/12 text-[#1BAF7A]' : 'bg-[#E5484D]/12 text-[#E5484D]';
  };
  const deltaTotal = formatDeltaPct(changes?.total ?? changes?.totalTokens);
  const deltaReqs = formatDeltaPct(changes?.requests);
  const deltaCache = formatDeltaPct(changes?.cacheHitRate);
  const deltaDur = formatDeltaPct(changes?.avgDurationMs);
  const deltaSpeed = formatDeltaPct(changes?.outputTokensPerSec);
  const deltaFail = formatDeltaPct(changes?.failureRate);
  const deltaCost = formatDeltaPct(changes?.cost);

  const currencySym = report?.currency === 'CNY' ? '¥' : report?.currency === 'EUR' ? '€' : '$';
  const activeFilterEntries: Array<{ key: string; label: string; onClear: () => void }> = [];
  if (usageFilterAgentId) {
    const bName = botList.find((b) => b.id === usageFilterAgentId)?.name || usageFilterAgentId;
    activeFilterEntries.push({ key: 'agent', label: `${bi('Bot', 'Bot', lang)}: ${bName}`, onClear: () => setUsageFilterAgentId(null) });
  }
  (['model', 'provider', 'profile', 'kind', 'role', 'user', 'status'] as const).forEach((k) => {
    const v = filters[k];
    if (v) {
      const roleMap: Record<string, { zh: string; en: string }> = {
        main: { zh: '前台主线程', en: 'Main Thread' },
        worker: { zh: '工作子线程', en: 'Workers' },
        decision: { zh: '决策与旁路', en: 'Decision & Sidecar' },
        compaction: { zh: '压缩与摘要', en: 'Compaction & Memory' },
        other: { zh: '其他', en: 'Other' },
      };
      activeFilterEntries.push({
        key: k,
        label: `${k}: ${
          k === 'kind'
            ? formatKindLabel(v, lang)
            : k === 'role'
              ? bi(roleMap[v]?.zh ?? v, roleMap[v]?.en ?? v, lang)
              : v
        }`,
        onClear: () => setFilters((prev) => ({ ...prev, [k]: undefined })),
      });
    }
  });

  const canViewAllUsers = isAdmin && (report as { canViewAllUsers?: boolean } | null)?.canViewAllUsers !== false;
  const showUserDimension = canViewAllUsers && scope === 'all';
  const dimTabs: Array<{ id: typeof breakdownDim; zh: string; en: string }> = [
    { id: 'model', zh: '模型', en: 'Model' },
    { id: 'provider', zh: '提供商', en: 'Provider' },
    { id: 'profile', zh: '配置', en: 'Profile' },
    { id: 'kind', zh: '场景', en: 'Kind' },
    { id: 'agent', zh: 'Bot', en: 'Bot' },
    ...(showUserDimension ? [{ id: 'user' as const, zh: '用户', en: 'User' }] : []),
  ];

  const donutItems = activeDimRows.slice(0, 6).map((row, idx) => ({
    key: row.key,
    label: breakdownDim === 'kind' ? formatKindLabel(row.key, lang) : row.label || row.key,
    value: row.total,
    color: usageSeriesColor(idx + 1),
  }));

  const canPrev = offset > 0;
  const canNext = offset + pageSize < totalRequestsCount;

  return (
    <div data-testid="settings-panel-usage" data-setting-item-id="usage.tokens" className="space-y-4">
      {/* Range tabs + Scope + Refresh/Export */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="inline-flex flex-wrap gap-1.5">
          {(['today', '7d', '30d', 'all', 'custom'] as const).map((r) => (
            <button
              key={r}
              type="button"
              data-testid={`usage-range-${r}`}
              onClick={() => setRange(r)}
              className={`h-8 px-3 rounded-full text-xs font-semibold cursor-pointer transition ${
                range === r
                  ? 'bg-[var(--rok-accent)] text-[var(--rok-accent-text)]'
                  : 'bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-secondary)] hover:text-[var(--rok-text-primary)]'
              }`}
            >
              {r === 'today'
                ? bi('今天', 'Today', lang)
                : r === '7d'
                  ? bi('近 7 天', '7D', lang)
                  : r === '30d'
                    ? bi('近 30 天', '30D', lang)
                    : r === 'all'
                      ? bi('全部', 'All', lang)
                      : bi('自定义', 'Custom', lang)}
            </button>
          ))}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {canViewAllUsers && (
            <div className="inline-flex p-0.5 rounded-full bg-[var(--rok-bg-surface-2)] border border-[var(--rok-border-subtle)]">
              {(['self', 'all'] as const).map((sc) => (
                <button
                  key={sc}
                  type="button"
                  data-testid={`usage-scope-${sc}`}
                  onClick={() => setScope(sc)}
                  className={`h-7 px-2.5 rounded-full text-[11px] font-semibold cursor-pointer transition ${
                    scope === sc
                      ? 'bg-[var(--rok-bg-card)] text-[var(--rok-text-primary)] shadow-xs'
                      : 'text-[var(--rok-text-muted)]'
                  }`}
                >
                  {sc === 'self' ? bi('仅自己', 'Mine', lang) : bi('全局', 'All', lang)}
                </button>
              ))}
            </div>
          )}

          <button
            type="button"
            onClick={() => setRefreshTick((t) => t + 1)}
            title={bi('刷新', 'Refresh', lang)}
            className="h-8 w-8 rounded-full bg-[var(--rok-bg-surface-2)] border border-[var(--rok-border-subtle)] flex items-center justify-center text-[var(--rok-text-secondary)] hover:text-[var(--rok-text-primary)] cursor-pointer"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          </button>

          <button
            type="button"
            data-testid="usage-export-csv"
            disabled={exporting}
            onClick={() => void handleExportCsv()}
            className="h-8 px-3 rounded-full bg-[var(--rok-bg-surface-2)] border border-[var(--rok-border-subtle)] text-xs font-medium text-[var(--rok-text-primary)] hover:bg-[var(--rok-bg-card)] inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
          >
            <Download className="w-3.5 h-3.5" />
            <span>CSV</span>
          </button>
        </div>
      </div>

      {/* Custom date picker */}
      {range === 'custom' && (
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <RokBotDatePicker
            value={customFrom}
            onChange={(val) => setCustomFrom(val)}
          />
          <span className="text-[var(--rok-text-muted)]">—</span>
          <RokBotDatePicker
            value={customTo}
            onChange={(val) => setCustomTo(val)}
          />
        </div>
      )}

      {/* 7-dimension filters */}
      <div className="flex flex-wrap items-center gap-1.5">
        <RokBotSelect
          size="pill"
          testId="usage-agent-filter"
          ariaLabel={bi('筛选 Bot', 'Filter Bot', lang)}
          value={usageFilterAgentId ?? ''}
          options={[
            { value: '', label: bi('全部 Bot', 'All Bots', lang) },
            ...botList.map((b) => ({ value: b.id, label: b.name })),
          ]}
          onChange={(val) => setUsageFilterAgentId(val || null)}
        />

        {(
          [
            { key: 'model', zh: '模型', en: 'Model' },
            { key: 'provider', zh: '提供商', en: 'Provider' },
            { key: 'profile', zh: '配置', en: 'Profile' },
            { key: 'kind', zh: '场景', en: 'Kind' },
            ...(showUserDimension ? [{ key: 'user' as const, zh: '用户', en: 'User' }] : []),
            { key: 'status', zh: '状态', en: 'Status' },
          ] as const
        ).map((f) => {
          const opts = optionsMap[f.key] ?? [];
          if (opts.length === 0 && !filters[f.key]) return null;
          return (
            <RokBotSelect
              key={f.key}
              size="pill"
              testId={`usage-filter-${f.key}`}
              ariaLabel={bi(`全部${f.zh}`, `All ${f.en}`, lang)}
              value={filters[f.key] ?? ''}
              options={[
                { value: '', label: bi(`全部${f.zh}`, `All ${f.en}`, lang) },
                ...opts.map((o) => ({
                  value: o.key,
                  label: `${f.key === 'kind' ? formatKindLabel(o.key, lang) : o.label || o.key} (${o.requests})`,
                })),
              ]}
              onChange={(val) => setFilters((prev) => ({ ...prev, [f.key]: val || undefined }))}
              menuMinWidth={210}
              className="max-w-[180px]"
            />
          );
        })}
      </div>

      {/* Active filter chips */}
      {activeFilterEntries.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5">
          {activeFilterEntries.map((entry) => (
            <button
              key={entry.key}
              type="button"
              onClick={entry.onClear}
              className="h-6 px-2 rounded-full bg-[var(--rok-accent)]/12 text-[var(--rok-accent)] text-[11px] font-medium inline-flex items-center gap-1 cursor-pointer hover:opacity-80"
            >
              <span>{entry.label}</span>
              <span>×</span>
            </button>
          ))}
          <button
            type="button"
            onClick={() => {
              setUsageFilterAgentId(null);
              setFilters({});
            }}
            className="text-[11px] text-[var(--rok-text-muted)] hover:text-[var(--rok-text-primary)] underline cursor-pointer ml-1"
          >
            {bi('清空筛选', 'Clear', lang)}
          </button>
        </div>
      )}

      {/* 8-Card KPI Grid */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
        <div className="p-3 rounded-[14px] bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)]">
          <div className="flex items-center justify-between gap-1 text-[11px] text-[var(--rok-text-muted)]">
            <span>{bi('总 Token', 'Total Tokens', lang)}</span>
            {deltaTotal && (
              <span className={`px-1.5 py-0.5 rounded-full text-[10px] font-semibold ${deltaTone(changes?.total ?? changes?.totalTokens)}`}>
                {deltaTotal}
              </span>
            )}
          </div>
          <div
            data-testid="usage-total-tokens"
            title={totalTok.toLocaleString()}
            className="text-[18px] font-bold font-mono tabular-nums mt-0.5 truncate"
          >
            {formatCompactCount(totalTok, lang)}
          </div>
          <div className="text-[10.5px] text-[var(--rok-text-muted)] tabular-nums mt-0.5">
            {bi(`入 ${formatCompactCount(totals.input ?? 0, lang)} / 出 ${formatCompactCount(totals.output ?? 0, lang)}`, `In ${formatCompactCount(totals.input ?? 0, lang)} / Out ${formatCompactCount(totals.output ?? 0, lang)}`, lang)}
          </div>
        </div>

        <div className="p-3 rounded-[14px] bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)]">
          <div className="flex items-center justify-between gap-1 text-[11px] text-[var(--rok-text-muted)]">
            <span>{bi('请求次数', 'Requests', lang)}</span>
            {deltaReqs && (
              <span className={`px-1.5 py-0.5 rounded-full text-[10px] font-semibold ${deltaTone(changes?.requests)}`}>
                {deltaReqs}
              </span>
            )}
          </div>
          <div
            title={(totals.requests ?? 0).toLocaleString()}
            className="text-[18px] font-bold font-mono tabular-nums mt-0.5 truncate"
          >
            {formatCompactCount(totals.requests ?? 0, lang)}
          </div>
          <div className="text-[10.5px] text-[var(--rok-text-muted)] tabular-nums mt-0.5">
            {(totals.failed ?? 0) > 0
              ? bi(`失败 ${totals.failed} · 取消 ${totals.cancelled ?? 0}`, `${totals.failed} failed · ${totals.cancelled ?? 0} canceled`, lang)
              : bi(`取消 ${totals.cancelled ?? 0}`, `${totals.cancelled ?? 0} canceled`, lang)}
          </div>
        </div>

        <div className="p-3 rounded-[14px] bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)]">
          <div className="flex items-center justify-between gap-1 text-[11px] text-[var(--rok-text-muted)]">
            <span>{bi('缓存命中率', 'Cache Hit', lang)}</span>
            {deltaCache && (
              <span className={`px-1.5 py-0.5 rounded-full text-[10px] font-semibold ${deltaTone(changes?.cacheHitRate)}`}>
                {deltaCache}
              </span>
            )}
          </div>
          <div className="text-[18px] font-bold font-mono tabular-nums mt-0.5 text-[#1BAF7A]">
            {totals.cacheHitRate != null ? `${Math.round(totals.cacheHitRate * 100)}%` : '—'}
          </div>
          <div className="text-[10.5px] text-[var(--rok-text-muted)] tabular-nums mt-0.5">
            {bi(`命中 ${formatCompactCount(totals.cached ?? 0, lang)}`, `Read ${formatCompactCount(totals.cached ?? 0, lang)}`, lang)}
          </div>
        </div>

        <div className="p-3 rounded-[14px] bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)]">
          <div className="flex items-center justify-between gap-1 text-[11px] text-[var(--rok-text-muted)]">
            <span>{bi('平均耗时', 'Avg Duration', lang)}</span>
            {deltaDur && (
              <span className={`px-1.5 py-0.5 rounded-full text-[10px] font-semibold ${deltaTone(changes?.avgDurationMs, true)}`}>
                {deltaDur}
              </span>
            )}
          </div>
          <div className="text-[18px] font-bold font-mono tabular-nums mt-0.5">{formatLatencyMs(totals.avgDurationMs)}</div>
          <div className="text-[10.5px] text-[var(--rok-text-muted)] tabular-nums mt-0.5">
            P50 {formatLatencyMs(totals.p50DurationMs)} · P95 {formatLatencyMs(totals.p95DurationMs)}
          </div>
        </div>

        <div className="p-3 rounded-[14px] bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)]">
          <div className="flex items-center justify-between gap-1 text-[11px] text-[var(--rok-text-muted)]">
            <span>{bi('输出速度', 'Output Speed', lang)}</span>
            {deltaSpeed && (
              <span className={`px-1.5 py-0.5 rounded-full text-[10px] font-semibold ${deltaTone(changes?.outputTokensPerSec)}`}>
                {deltaSpeed}
              </span>
            )}
          </div>
          <div className="text-[16px] font-bold font-mono tabular-nums mt-0.5">{formatSpeedTps(totals.outputTokensPerSec)}</div>
          <div className="text-[10.5px] text-[var(--rok-text-muted)] tabular-nums mt-0.5">
            {bi('总速', 'Total', lang)} {formatSpeedTps(totals.totalTokensPerSec)}
          </div>
        </div>

        <div className="p-3 rounded-[14px] bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)]">
          <div
            className="text-[11px] text-[var(--rok-text-muted)]"
            title={bi('首次可见输出延迟（不含思考缓冲阶段）', 'Time to first visible output (excludes buffered reasoning)', lang)}
          >
            {bi('首字延迟 (TTFT)', 'TTFT', lang)}
          </div>
          <div className="text-[16px] font-bold font-mono tabular-nums mt-0.5">{formatLatencyMs(totals.avgTtftMs)}</div>
          <div className="text-[10.5px] text-[var(--rok-text-muted)] tabular-nums mt-0.5">
            P50 {formatLatencyMs(totals.p50TtftMs)}
          </div>
        </div>

        <div className="p-3 rounded-[14px] bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)]">
          <div className="flex items-center justify-between gap-1 text-[11px] text-[var(--rok-text-muted)]">
            <span>{bi('失败率', 'Failure Rate', lang)}</span>
            {deltaFail && (
              <span className={`px-1.5 py-0.5 rounded-full text-[10px] font-semibold ${deltaTone(changes?.failureRate, true)}`}>
                {deltaFail}
              </span>
            )}
          </div>
          <div
            className="text-[16px] font-bold font-mono tabular-nums mt-0.5"
            style={{ color: (totals.failureRate ?? 0) > 0 ? USAGE_COMPOSITION_COLORS.failed : USAGE_COMPOSITION_COLORS.cacheRead }}
          >
            {totals.failureRate != null ? `${Math.round(totals.failureRate * 1000) / 10}%` : '0%'}
          </div>
          <div className="text-[10.5px] text-[var(--rok-text-muted)] tabular-nums mt-0.5">
            {bi(`推理 ${formatCompactCount(totals.reasoning ?? 0, lang)}`, `Reason ${formatCompactCount(totals.reasoning ?? 0, lang)}`, lang)}
          </div>
        </div>

        <div className="p-3 rounded-[14px] bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)]">
          <div className="flex items-center justify-between gap-1 text-[11px] text-[var(--rok-text-muted)]">
            <span>{bi('预估花费', 'Estimated Cost', lang)}</span>
            {deltaCost && (
              <span className={`px-1.5 py-0.5 rounded-full text-[10px] font-semibold ${deltaTone(changes?.cost, true)}`}>
                {deltaCost}
              </span>
            )}
          </div>
          <div className="text-[16px] font-bold font-mono tabular-nums mt-0.5">
            {report?.priced && totals.cost != null
              ? `${currencySym}${totals.cost.toFixed(totals.cost >= 1 ? 2 : 4)}`
              : bi('未配置单价', 'Unpriced', lang)}
          </div>
          <div className="text-[10.5px] text-[var(--rok-text-muted)] tabular-nums mt-0.5">
            {bi(`缓存写 ${formatCompactCount(totals.cacheWrite ?? 0, lang)}`, `CacheW ${formatCompactCount(totals.cacheWrite ?? 0, lang)}`, lang)}
          </div>
        </div>
      </div>

      {/* Role-separated breakdown cards */}
      {(report?.roleBreakdown?.length ?? 0) > 0 && (
        <div data-testid="usage-role-breakdown" className="space-y-1.5">
          <div className="px-0.5 text-[11.5px] font-medium text-[var(--rok-text-muted)]">
            {bi('按执行角色拆分对比', 'By Execution Role', lang)}
          </div>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
            {report!.roleBreakdown!.map((rb) => {
              const selected = filters.role === rb.role;
              const hitPct = rb.cacheHitRate != null ? `${Math.round(rb.cacheHitRate * 100)}%` : '—';
              const sharePct = `${Math.round((rb.share ?? 0) * 100)}%`;
              return (
                <button
                  key={rb.role}
                  type="button"
                  data-testid={`usage-role-card-${rb.role}`}
                  onClick={() =>
                    setFilters((prev) => ({
                      ...prev,
                      role: prev.role === rb.role ? undefined : rb.role,
                    }))
                  }
                  className={`p-3 rounded-[14px] border text-left cursor-pointer transition ${
                    selected
                      ? 'bg-[var(--rok-accent)]/10 border-[var(--rok-accent)]'
                      : 'bg-[var(--rok-bg-card)] border-[var(--rok-border-subtle)] hover:bg-[var(--rok-bg-surface-2)]/50'
                  }`}
                >
                  <div className="flex items-center justify-between gap-1 text-[11px] text-[var(--rok-text-muted)]">
                    <span className="truncate font-medium">{bi(rb.labelZh, rb.labelEn, lang)}</span>
                    <span className="font-mono tabular-nums shrink-0">{sharePct}</span>
                  </div>
                  <div className="text-[16px] font-bold font-mono tabular-nums mt-0.5 truncate">
                    {formatCompactCount(rb.total, lang)}
                  </div>
                  <div className="text-[10.5px] text-[var(--rok-text-muted)] tabular-nums mt-0.5 flex items-center justify-between gap-1">
                    <span className={rb.cacheHitRate != null && rb.cacheHitRate > 0 ? 'text-[#1BAF7A]' : undefined}>
                      {bi('缓存', 'Cache', lang)} {hitPct}
                    </span>
                    <span className="font-mono">{formatLatencyMs(rb.avgDurationMs)}</span>
                  </div>
                  {rb.cost != null && (
                    <div className="text-[10px] font-mono text-[var(--rok-text-muted)] mt-0.5">
                      {currencySym}{rb.cost.toFixed(rb.cost >= 1 ? 2 : 4)}
                    </div>
                  )}
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* 4-segment Token composition */}
      <TokenCompositionBar
        input={totals.input ?? 0}
        output={totals.output ?? 0}
        cached={totals.cached ?? 0}
        reasoning={totals.reasoning ?? 0}
        cacheWrite={totals.cacheWrite ?? 0}
        lang={lang}
      />

      {/* Interactive 3-mode trend chart */}
      <UsageStackedTrendChart
        buckets={buckets}
        unit={reportUnit}
        series={reportSeries.length > 0 ? reportSeries : byModel.map((m) => m.label || m.key)}
        mode={trendMode}
        onModeChange={setTrendMode}
        lang={lang}
      />

      {/* Breakdown Donut + 6-dimension Tabs + Sortable Table */}
      <div className="p-4 rounded-[16px] bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)] space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="inline-flex flex-wrap gap-1 p-0.5 rounded-[10px] bg-[var(--rok-bg-surface-2)]">
            {dimTabs.map((t) => (
              <button
                key={t.id}
                type="button"
                data-testid={`usage-dim-tab-${t.id}`}
                onClick={() => setBreakdownDim(t.id)}
                className={`h-6 px-2.5 rounded-[8px] text-[11px] font-semibold cursor-pointer transition ${
                  breakdownDim === t.id
                    ? 'bg-[var(--rok-bg-card)] text-[var(--rok-text-primary)] shadow-xs'
                    : 'text-[var(--rok-text-muted)] hover:text-[var(--rok-text-primary)]'
                }`}
              >
                {bi(t.zh, t.en, lang)}
              </button>
            ))}
          </div>

          <RokBotSelect
            size="pill"
            value={sortBy}
            options={[
              { value: 'total', label: bi('按 Token 排序', 'Sort: Tokens', lang) },
              { value: 'requests', label: bi('按请求数排序', 'Sort: Requests', lang) },
              { value: 'cacheHitRate', label: bi('按缓存命中排序', 'Sort: Cache Hit', lang) },
              { value: 'avgDurationMs', label: bi('按耗时排序', 'Sort: Latency', lang) },
              { value: 'outputTokensPerSec', label: bi('按速度排序', 'Sort: Speed', lang) },
              { value: 'failureRate', label: bi('按失败率排序', 'Sort: Failures', lang) },
              { value: 'cost', label: bi('按花费排序', 'Sort: Cost', lang) },
            ]}
            onChange={(val) => setSortBy(val as typeof sortBy)}
            className="rounded-[8px]"
          />
        </div>

        {activeDimRows.length === 0 ? (
          <div className="py-6 text-center text-xs text-[var(--rok-text-muted)]">
            {bi('暂无分布数据', 'No breakdown data', lang)}
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-5 gap-4 items-center">
            <div className="md:col-span-2">
              <UsageDonutChart
                items={donutItems}
                totalLabel={formatCompactCount(totalTok, lang)}
                centerSub="Tokens"
                onSelect={(key) => {
                  if (breakdownDim === 'agent') setUsageFilterAgentId(usageFilterAgentId === key ? null : key);
                  else setFilters((prev) => ({ ...prev, [breakdownDim]: prev[breakdownDim] === key ? undefined : key }));
                }}
              />
            </div>
            <div className="md:col-span-3 space-y-2 max-h-[260px] overflow-y-auto pr-1">
              {activeDimRows.map((row, idx) => {
                const color = usageSeriesColor(idx + 1);
                const label = breakdownDim === 'kind' ? formatKindLabel(row.key, lang) : row.label || row.key;
                const share = Math.round((row.share ?? (totalTok > 0 ? row.total / totalTok : 0)) * 100);
                return (
                  <div key={row.key} className="space-y-1">
                    <div className="flex items-center justify-between gap-2 text-[11.5px]">
                      <button
                        type="button"
                        onClick={() => {
                          if (breakdownDim === 'agent') setUsageFilterAgentId(usageFilterAgentId === row.key ? null : row.key);
                          else setFilters((prev) => ({ ...prev, [breakdownDim]: prev[breakdownDim] === row.key ? undefined : row.key }));
                        }}
                        className="inline-flex items-center gap-1.5 min-w-0 hover:underline cursor-pointer text-left"
                      >
                        <span className="w-2.5 h-2.5 rounded-[3px] shrink-0" style={{ backgroundColor: color }} />
                        <span className="truncate font-mono">{label}</span>
                      </button>
                      <span className="font-mono tabular-nums text-[var(--rok-text-secondary)] shrink-0">
                        {formatCompactCount(row.total, lang)} ({share}%) · {row.requests} · {formatLatencyMs(row.avgDurationMs)}
                      </span>
                    </div>
                    <div className="h-1.5 rounded-full bg-[var(--rok-bg-surface-2)] overflow-hidden">
                      <div
                        className="h-full rounded-full"
                        style={{
                          width: `${Math.max(3, Math.round((row.total / maxActiveRow) * 100))}%`,
                          backgroundColor: color,
                        }}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>

      {/* Paginated Request Log (20/page) */}
      <div className="p-4 rounded-[16px] bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)] space-y-2.5">
        <div className="flex items-center justify-between gap-2">
          <div className="text-xs font-semibold text-[var(--rok-text-secondary)]">
            {bi(`请求明细 (${totalRequestsCount})`, `Request Log (${totalRequestsCount})`, lang)}
          </div>
          {totalRequestsCount > pageSize && (
            <div className="flex items-center gap-1.5 text-[11px] font-mono tabular-nums">
              <button
                type="button"
                data-testid="usage-requests-prev"
                disabled={!canPrev}
                onClick={() => setOffset((o) => Math.max(0, o - pageSize))}
                className="h-6 w-6 rounded-full bg-[var(--rok-bg-surface-2)] flex items-center justify-center disabled:opacity-40 cursor-pointer"
              >
                <ChevronLeft className="w-3.5 h-3.5" />
              </button>
              <span className="text-[var(--rok-text-muted)]">
                {offset + 1}-{Math.min(totalRequestsCount, offset + pageSize)} / {totalRequestsCount}
              </span>
              <button
                type="button"
                data-testid="usage-requests-next"
                disabled={!canNext}
                onClick={() => setOffset((o) => o + pageSize)}
                className="h-6 w-6 rounded-full bg-[var(--rok-bg-surface-2)] flex items-center justify-center disabled:opacity-40 cursor-pointer"
              >
                <ChevronRight className="w-3.5 h-3.5" />
              </button>
            </div>
          )}
        </div>

        {recentItems.length === 0 ? (
          <div className="py-5 text-center text-xs text-[var(--rok-text-muted)]">
            {bi('暂无请求记录', 'No requests recorded', lang)}
          </div>
        ) : (
          <div className="divide-y divide-[var(--rok-border-subtle)]">
            {recentItems.map((it, idx) => {
              const st = String(it.status ?? '').toLowerCase();
              const failed = st === 'error' || st === 'failed';
              const reqInput = Number(it.input ?? 0);
              const reqOutput = Number(it.output ?? 0);
              const reqCached = Number(it.cached ?? 0);
              const reqDurationMs =
                typeof it.durationMs === 'number' && Number.isFinite(it.durationMs) ? it.durationMs : null;
              const reqTtftMs =
                typeof it.ttftMs === 'number' && Number.isFinite(it.ttftMs) ? it.ttftMs : null;
              const reqCacheHitRate = resolveRequestCacheHitRate({
                cacheHitRate: it.cacheHitRate,
                cached: reqCached,
                input: reqInput,
              });
              const reqOutputTps = resolveRequestOutputTps({
                outputTokensPerSec: it.outputTokensPerSec,
                output: reqOutput,
                reasoning: it.reasoning,
                generationMs: it.generationMs,
                durationMs: reqDurationMs,
              });
              const rawAt = (it.at as string | undefined) ?? (it.createdAtMs as number | undefined);
              return (
                <div
                  key={String(it.id ?? idx)}
                  data-testid="usage-request-row"
                  className="py-2.5 first:pt-0 last:pb-0 space-y-1 text-[11.5px]"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2 min-w-0">
                      <span
                        className="w-2 h-2 rounded-full shrink-0"
                        style={{ backgroundColor: failed ? USAGE_COMPOSITION_COLORS.failed : USAGE_COMPOSITION_COLORS.cacheRead }}
                      />
                      <span className="font-mono truncate text-[var(--rok-text-primary)]">{String(it.model ?? '—')}</span>
                      <span className="px-1.5 py-0.5 rounded-full bg-[var(--rok-bg-surface-2)] text-[10px] text-[var(--rok-text-secondary)] shrink-0">
                        {formatKindLabel(String(it.kind ?? 'chat'), lang)}
                      </span>
                      {typeof it.subagentId === 'string' && it.subagentId && (
                        <span
                          data-testid="usage-request-subagent-tag"
                          className="px-1.5 py-0.5 rounded-full bg-[var(--rok-accent)]/12 text-[10px] font-mono text-[var(--rok-accent)] shrink-0"
                          title={it.subagentId}
                        >
                          #{it.subagentId.slice(0, 8)}
                        </span>
                      )}
                      {Boolean(it.provider) && (
                        <span className="text-[10.5px] text-[var(--rok-text-muted)] truncate">{String(it.provider)}</span>
                      )}
                      {Boolean(it.agent) && (
                        <span className="text-[10.5px] text-[var(--rok-text-muted)] truncate">· {String(it.agent)}</span>
                      )}
                    </div>
                    <div className="flex items-center gap-2 font-mono tabular-nums text-[var(--rok-text-muted)] shrink-0">
                      {typeof it.cost === 'number' && (
                        <span>{currencySym}{it.cost.toFixed(it.cost >= 1 ? 2 : 4)}</span>
                      )}
                      <span title={rawAt !== undefined ? String(rawAt) : undefined}>
                        {formatClockTime(rawAt)}
                      </span>
                    </div>
                  </div>
                  <div className="pl-4 flex flex-wrap items-center justify-between gap-x-3 gap-y-1 font-mono tabular-nums text-[11px] text-[var(--rok-text-muted)]">
                    <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5">
                      <span
                        data-testid="usage-request-input"
                        title={`${reqInput.toLocaleString()} tokens`}
                        className="text-[#2A78D6]"
                      >
                        {formatTokenShort(reqInput)}↑
                      </span>
                      <span
                        data-testid="usage-request-output"
                        title={`${reqOutput.toLocaleString()} tokens`}
                        className="text-[#EB6834]"
                      >
                        {formatTokenShort(reqOutput)}↓
                      </span>
                      <span
                        data-testid="usage-request-cache-hit"
                        title={`${reqCached.toLocaleString()} / ${reqInput.toLocaleString()} tokens`}
                        className={reqCacheHitRate !== null && reqCacheHitRate > 0 ? 'text-[#1BAF7A]' : undefined}
                      >
                        {bi('缓存', 'Cache', lang)} {formatCacheHitPct(reqCacheHitRate)}
                      </span>
                    </div>
                    <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5">
                      <span>
                        {bi('耗时', 'Dur', lang)} {formatLatencyMs(reqDurationMs)}
                      </span>
                      <span
                        data-testid="usage-request-ttft"
                        title={bi('首次可见输出延迟（不含思考缓冲阶段）', 'Time to first visible output (excludes buffered reasoning)', lang)}
                      >
                        {bi('首字', 'TTFT', lang)} {formatLatencyMs(reqTtftMs)}
                      </span>
                      <span data-testid="usage-request-speed">
                        {bi('速度', 'Speed', lang)} {formatSpeedTps(reqOutputTps)}
                      </span>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Self-Diagnostics Waterfall, Bench Trends & Health (Reused Usage View) */}
      {(diagTurns || diagBench || diagHealth) && (
        <div data-testid="usage-diagnostics-section" className="grid grid-cols-1 md:grid-cols-2 gap-3">
          <div className="p-4 rounded-[16px] bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)] space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-semibold text-[var(--rok-text-secondary)]">
                {bi('阶段延迟瀑布图', 'Stage Latency Waterfall', lang)}
              </span>
              <span data-testid="diagnostics-cache-summary" className="text-[10.5px] font-mono text-[var(--rok-text-muted)]">
                {(() => {
                  const ca = (diagTurns as { cache?: { weightedHitRate?: number | null; avgHitRate?: number | null; readCoverage?: number | null; writeCoverage?: number | null } } | null)?.cache;
                  if (!ca) return bi('缺失值保持 —', 'Missing kept as —', lang);
                  const hr = ca.weightedHitRate ?? ca.avgHitRate;
                  const rc = ca.readCoverage;
                  const wc = ca.writeCoverage;
                  return `Cache ${hr != null ? `${Math.round(hr * 1000) / 10}%` : '—'} (R:${rc != null ? `${Math.round(rc * 100)}%` : '—'} · W:${wc != null ? `${Math.round(wc * 100)}%` : '—'})`;
                })()}
              </span>
            </div>
            <StageWaterfallChart
              items={((diagTurns?.steps as StageWaterfallItem[] | undefined) ?? [])}
              lang={lang}
            />
          </div>

          <div className="p-4 rounded-[16px] bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)] space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-semibold text-[var(--rok-text-secondary)]">
                {bi('bench:production 趋势与健康', 'bench:production Trends & Health', lang)}
              </span>
              {diagHealth && (
                <span className="text-[10.5px] font-mono text-[var(--rok-text-muted)]">
                  {bi('告警', 'Alerts', lang)}:{' '}
                  {Array.isArray(diagHealth.alerts)
                    ? diagHealth.alerts.filter((a: { status?: string }) => a.status === 'firing').length
                    : 0}
                </span>
              )}
            </div>
            <DiagnosticsTrendChart
              points={((diagBench?.trends as DiagnosticsTrendPoint[] | undefined) ?? [])}
              lang={lang}
            />
          </div>
        </div>
      )}
    </div>
  );
};

export const AppearanceSettingsPanel: React.FC = () => {
  const lang = useSessionStore((s) => s.lang);
  const appearance = useSessionStore((s) => s.appearance);
  const localeMode = useSessionStore((s) => s.localeMode);
  const hapticsEnabled = useSessionStore((s) => s.hapticsEnabled);
  const hostSettings = useSessionStore((s) => s.hostSettings);
  const setAppearance = useSessionStore((s) => s.setAppearance);
  const setLocaleMode = useSessionStore((s) => s.setLocaleMode);
  const setHapticsEnabled = useSessionStore((s) => s.setHapticsEnabled);
  const updateHostSettings = useSessionStore((s) => s.updateHostSettings);
  const listArrangement = useRosterStore((s) => s.listArrangement);
  const setListArrangement = useRosterStore((s) => s.setListArrangement);
  const selectedAgentId = useRosterStore((s) => s.selectedAgentId);
  const agents = useRosterStore((s) => s.agents);
  const defaultBotAvatarStyle = useUiStore((s) => s.defaultBotAvatarStyle);
  const setDefaultBotAvatarStyle = useUiStore((s) => s.setDefaultBotAvatarStyle);
  const pushToast = useUiStore((s) => s.pushToast);

  const isDesktop = Boolean(getDesktopBridge());
  const selectedAgent = agents.find((a) => a.id === selectedAgentId) ?? null;

  const styleCards: Array<{
    key: string;
    styleId: BotAvatarStyleId;
    nameZh: string;
    nameEn: string;
    subZh: string;
    subEn: string;
    accent: string;
    isDefault?: boolean;
  }> = BOT_AVATAR_STYLES.map((st) => ({
    key: st.id,
    styleId: st.id,
    nameZh: st.nameZh,
    nameEn: st.nameEn,
    subZh: st.subtitleZh,
    subEn: st.subtitleEn,
    accent: st.accent,
    isDefault: st.default,
  }));

  const handleSelectBotStyle = (_choiceKey: string, styleId: BotAvatarStyleId) => {
    const nonGroupAgents = useRosterStore.getState().agents.filter((a) => !a.isGroup);
    const hasMismatch = nonGroupAgents.some(
      (a) => (a as { avatarStyle?: string }).avatarStyle !== styleId,
    );
    if (styleId === defaultBotAvatarStyle && !hasMismatch) return;
    setDefaultBotAvatarStyle(styleId);
    useRosterStore.setState((s) => ({
      agents: s.agents.map((a) => (a.isGroup ? a : ({ ...a, avatarStyle: styleId } as typeof a))),
    }));
    void updateHostSettings({ defaultBotAvatarStyle: styleId }).catch(() => undefined);
    const targets =
      nonGroupAgents.length > 0
        ? nonGroupAgents
        : selectedAgent && !selectedAgent.isGroup
          ? [selectedAgent]
          : [];
    if (targets.length > 0) {
      void Promise.allSettled(
        targets.map((a) => api.setAgentAvatarStyle(a.id, styleId)),
      ).then((results) => {
        const fulfilled = results.filter(
          (r): r is PromiseFulfilledResult<Awaited<ReturnType<typeof api.setAgentAvatarStyle>>> =>
            r.status === 'fulfilled',
        );
        if (fulfilled.length > 0) {
          useRosterStore.setState((s) => {
            const byId = new Map(
              fulfilled
                .map((r) => r.value)
                .filter((ag): ag is NonNullable<typeof ag> => Boolean(ag && ag.id))
                .map((ag) => [ag.id, ag]),
            );
            if (byId.size === 0) return s;
            return {
              agents: s.agents.map((a) => byId.get(a.id) ?? a),
            };
          });
        } else {
          pushToast(
            bi('Bot 图标风格同步到 Host 失败', 'Failed to sync Bot icon style to Host', lang),
            'danger',
          );
        }
      });
    }
    pushToast(bi('Bot 图标风格已更新', 'Bot icon style updated', lang), 'success');
  };

  const activeStyleKey = defaultBotAvatarStyle;

  return (
    <div data-testid="settings-panel-appearance" className="space-y-5">
      {/* 1. 外观与语言 */}
      <section className="space-y-2">
        <div className="text-[12px] font-medium text-[var(--rok-text-muted)]">
          {bi('外观与语言', 'Appearance & Language', lang)}
        </div>
        <div className="p-4 rounded-[16px] bg-[var(--rok-bg-paper)] border border-[var(--rok-border-subtle)] space-y-3.5">
          <div className="space-y-2" data-setting-item-id="appearance.theme">
            <span className="text-[13.5px] font-medium block">{bi('外观主题', 'Appearance', lang)}</span>
            <div className="grid grid-cols-3 gap-2.5">
              {(
                [
                  { mode: 'light' as AppearanceMode, zh: '浅色', en: 'Light' },
                  { mode: 'dark' as AppearanceMode, zh: '深色', en: 'Dark' },
                  { mode: 'auto' as AppearanceMode, zh: '跟随系统', en: 'System' },
                ] as const
              ).map(({ mode: m, zh, en }) => {
                const selected = appearance === m;
                return (
                  <button
                    key={m}
                    type="button"
                    data-testid={`settings-theme-${m}`}
                    aria-pressed={selected}
                    onClick={() => setAppearance(m)}
                    className={`p-2 rounded-[14px] border text-left cursor-pointer transition flex flex-col gap-2 ${
                      selected
                        ? 'border-[var(--rok-accent)] bg-[var(--rok-bg-card)] ring-1 ring-[var(--rok-accent)]'
                        : 'border-[var(--rok-border-subtle)] bg-[var(--rok-bg-card)] hover:border-[var(--rok-border)]'
                    }`}
                  >
                    <div
                      data-testid={`appearance-preview-card-${m}`}
                      className="relative h-14 rounded-[10px] overflow-hidden border border-[var(--rok-border-subtle)]"
                    >
                      {m === 'auto' ? (
                        <div className="h-full w-full grid grid-cols-2">
                          <div className="bg-[#F8FAFC] p-1.5 flex flex-col justify-between">
                            <div className="w-8 h-2 rounded-full bg-[#E2E8F0]" />
                            <div className="self-end w-7 h-2 rounded-full bg-[#2563EB]" />
                          </div>
                          <div className="bg-[#0F172A] p-1.5 flex flex-col justify-between">
                            <div className="w-8 h-2 rounded-full bg-[#334155]" />
                            <div className="self-end w-7 h-2 rounded-full bg-[#3B82F6]" />
                          </div>
                        </div>
                      ) : (
                        <div
                          className={`h-full w-full p-2 flex flex-col justify-between ${
                            m === 'dark' ? 'bg-[#0F172A]' : 'bg-[#F8FAFC]'
                          }`}
                        >
                          <div
                            className={`w-12 h-2.5 rounded-full ${
                              m === 'dark' ? 'bg-[#334155]' : 'bg-[#E2E8F0]'
                            }`}
                          />
                          <div className="self-end w-10 h-2.5 rounded-full bg-[#2563EB]" />
                        </div>
                      )}
                      {selected && (
                        <span className="absolute top-1 right-1 w-4 h-4 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] flex items-center justify-center">
                          <Check className="w-2.5 h-2.5" />
                        </span>
                      )}
                    </div>
                    <div className="text-[12px] font-semibold text-center text-[var(--rok-text-primary)]">
                      {bi(zh, en, lang)}
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="pt-3 border-t border-[var(--rok-border-subtle)] flex items-center justify-between gap-3 flex-wrap" data-setting-item-id="appearance.language">
            <span className="text-[13.5px] font-medium">{bi('语言', 'Language', lang)}</span>
            <LanguageSelect
              value={localeMode}
              lang={lang}
              onChange={(next) => setLocaleMode(next)}
              testIdPrefix="settings-lang"
            />
          </div>
        </div>
      </section>

      {/* 2. Bot 动态图标 */}
      <section className="space-y-2" data-setting-item-id="appearance.avatar-style">
        <div className="text-[12px] font-medium text-[var(--rok-text-muted)]">
          {bi('Bot 动态图标', 'Bot Living Icons', lang)}
        </div>
        <div className="p-4 rounded-[16px] bg-[var(--rok-bg-paper)] border border-[var(--rok-border-subtle)] space-y-3">
          <div>
            <div className="text-[13.5px] font-semibold text-[var(--rok-text-primary)]">
              {bi('风格选择', 'Style Selection', lang)}
            </div>
            <p className="text-[12px] text-[var(--rok-text-muted)] mt-0.5">
              {bi(
                '每个主题均完整保留全部有机轮廓与各自配色（快速添加与外观编辑同步），也可随时切换为 Grok Bot 样式。',
                'Every theme preserves all organic silhouettes & colors and can switch to the Grok Bot style anytime.',
                lang,
              )}
            </p>
          </div>

          <div data-testid="general-bot-style-grid" className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
            {styleCards.map((st) => {
              const selected = activeStyleKey === st.key;
              return (
                <button
                  key={st.key}
                  type="button"
                  data-testid={`general-bot-style-${st.key}`}
                  onClick={() => void handleSelectBotStyle(st.key, st.styleId)}
                  className={`relative p-3 rounded-[14px] border flex flex-col items-center text-center gap-1.5 cursor-pointer transition ${
                    selected
                      ? 'border-[var(--rok-text-primary)]/35 bg-[var(--rok-bg-card)] shadow-xs'
                      : 'border-[var(--rok-border-subtle)] bg-[var(--rok-bg-card)] hover:border-[var(--rok-border)]'
                  }`}
                >
                  {selected && (
                    <span className="absolute top-2 right-2 w-4.5 h-4.5 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] flex items-center justify-center">
                      <Check className="w-2.5 h-2.5 stroke-[2.5]" />
                    </span>
                  )}
                  <RokBotLivingAvatar
                    id={`preview-${st.key}`}
                    name={st.nameZh}
                    avatarStyle={st.styleId}
                    avatarColor={st.accent}
                    size={36}
                  />
                  <div className="flex items-center gap-1 mt-0.5">
                    <span className="text-[12.5px] font-semibold text-[var(--rok-text-primary)]">
                      {bi(st.nameZh, st.nameEn, lang)}
                    </span>
                    {st.isDefault && (
                      <span className="text-[10px] px-1.5 py-0 rounded-full border border-[var(--rok-border)] text-[var(--rok-text-muted)] font-medium">
                        {bi('默认', 'Default', lang)}
                      </span>
                    )}
                  </div>
                  <div className="text-[11px] text-[var(--rok-text-muted)] line-clamp-1">
                    {bi(st.subZh, st.subEn, lang)}
                  </div>
                </button>
              );
            })}
          </div>
        </div>
      </section>

      {/* 3. 聊天视觉与交互 */}
      <section className="space-y-2">
        <div className="text-[12px] font-medium text-[var(--rok-text-muted)]">
          {bi('聊天视觉与交互', 'Chat Visuals & Interaction', lang)}
        </div>
        <div className="rounded-[16px] bg-[var(--rok-bg-paper)] border border-[var(--rok-border-subtle)] divide-y divide-[var(--rok-border-subtle)]">
          <div className="p-4 space-y-3" data-setting-item-id="appearance.bot-color">
            <div className="flex items-center justify-between gap-4">
              <div className="min-w-0">
                <div className="text-[13.5px] font-semibold text-[var(--rok-text-primary)]">
                  {bi('在聊天中使用 Bot 主题色', 'Use Bot accent color in chat', lang)}
                </div>
                <div className="text-[12px] text-[var(--rok-text-muted)] mt-0.5">
                  {bi(
                    '使用 Bot 头像颜色点缀群聊名称与强调元素',
                    'Tint speaker accents with each Bot avatar color',
                    lang,
                  )}
                </div>
              </div>
              <RokBotSwitch
                testId="settings-bot-color-switch"
                checked={Boolean(hostSettings.botColorInChatEnabled)}
                onChange={(checked) =>
                  void updateHostSettings({ botColorInChatEnabled: checked })
                }
              />
            </div>

            {(() => {
              const botTintOn = Boolean(hostSettings.botColorInChatEnabled);
              const previewBotColor =
                (selectedAgent as { avatarColor?: string } | null)?.avatarColor || '#2563EB';
              const previewBotName = selectedAgent?.name || 'RokBot Assistant';
              return (
                <div
                  data-testid="appearance-bot-color-preview"
                  data-bot-color-enabled={botTintOn ? 'true' : 'false'}
                  className="p-3 rounded-[12px] bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)] flex items-center gap-3"
                >
                  <div
                    className="w-8 h-8 rounded-full flex items-center justify-center text-white text-xs font-bold shrink-0 transition-all"
                    style={{
                      backgroundColor: botTintOn ? previewBotColor : '#64748B',
                      boxShadow: botTintOn ? `0 0 0 2px color-mix(in srgb, ${previewBotColor} 35%, transparent)` : 'none',
                    }}
                  >
                    {previewBotName.slice(0, 1).toUpperCase()}
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span
                        data-testid="appearance-bot-color-name"
                        className="text-xs font-semibold truncate transition-colors"
                        style={{ color: botTintOn ? previewBotColor : 'var(--rok-text-primary)' }}
                      >
                        {previewBotName}
                      </span>
                      <span
                        className="text-[10px] px-1.5 py-0.5 rounded-full font-medium transition-colors"
                        style={
                          botTintOn
                            ? {
                                backgroundColor: `color-mix(in srgb, ${previewBotColor} 15%, transparent)`,
                                color: previewBotColor,
                              }
                            : {
                                backgroundColor: 'var(--rok-bg-surface-2)',
                                color: 'var(--rok-text-muted)',
                              }
                        }
                      >
                        {botTintOn ? bi('主题色预览', 'Bot Accent Active', lang) : bi('默认中性色', 'Neutral Accent', lang)}
                      </span>
                    </div>
                    <div className="text-[11.5px] text-[var(--rok-text-secondary)] truncate mt-0.5">
                      {bi('已为你准备好今日任务摘要与日程提醒。', 'Ready with your daily summary and schedule.', lang)}
                    </div>
                  </div>
                </div>
              );
            })()}
          </div>

          <div className="p-4 flex items-center justify-between gap-4" data-setting-item-id="appearance.list-arrangement">
            <div className="min-w-0">
              <div className="text-[13.5px] font-semibold text-[var(--rok-text-primary)]">
                {bi('按最后消息时间排列', 'Sort by last message time', lang)}
              </div>
              <div className="text-[12px] text-[var(--rok-text-muted)] mt-0.5">
                {bi(
                  '最新消息在前，分为「待处理」「进行中」「未读」「已读」四组，与安卓端一致；关闭后恢复默认排列。',
                  'Newest first across Needs attention, In progress, Unread, Read groups.',
                  lang,
                )}
              </div>
            </div>
            <RokBotSwitch
              testId="settings-list-arrangement-switch"
              checked={listArrangement === 'lastMessage'}
              onChange={(checked) => setListArrangement(checked ? 'lastMessage' : 'official')}
            />
          </div>

          {!isDesktop && (
            <div className="p-4 flex items-center justify-between gap-4" data-setting-item-id="appearance.haptics">
              <span className="text-[13.5px] font-medium">{bi('触感反馈', 'Haptics', lang)}</span>
              <RokBotSwitch
                checked={hapticsEnabled}
                onChange={(checked) => {
                  setHapticsEnabled(checked);
                  if (checked) triggerHaptic();
                }}
              />
            </div>
          )}
        </div>
      </section>
    </div>
  );
};

const MicrophoneSettingsSection: React.FC<{ lang: Lang }> = ({ lang }) => {
  const pushToast = useUiStore((s) => s.pushToast);
  const [micPref, setMicPref] = useState<MicPreferences>(() => readMicPreferences());
  const [devices, setDevices] = useState<AudioInputDeviceOption[]>([]);
  const [testing, setTesting] = useState(false);
  const [activeTrackLabel, setActiveTrackLabel] = useState('');
  const [testLevel, setTestLevel] = useState(0);
  const [testGain, setTestGain] = useState(1.0);
  const [testError, setTestError] = useState<string | null>(null);
  const testCleanupRef = useRef<(() => void) | null>(null);
  const testSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const micPrefRef = useRef<MicPreferences>(micPref);
  const agcRef = useRef<SoftwareMicAgc | null>(null);

  const refreshDevices = async () => {
    const list = await listAudioInputDevices();
    if (!mountedRef.current) return;
    setDevices(list);
  };

  useEffect(() => {
    micPrefRef.current = micPref;
    agcRef.current?.updateConfig({
      enabled: micPref.autoBoost,
      manualGain: micPref.inputGain,
    });
  }, [micPref]);

  useEffect(() => {
    mountedRef.current = true;
    void refreshDevices();
    const unsub = subscribeMicPreferences((next) => {
      micPrefRef.current = next;
      setMicPref(next);
    });
    const md = typeof navigator !== 'undefined' ? navigator.mediaDevices : undefined;
    const onChange = () => {
      void refreshDevices();
    };
    if (md && typeof md.addEventListener === 'function') {
      md.addEventListener('devicechange', onChange);
    }
    return () => {
      mountedRef.current = false;
      testSeqRef.current += 1;
      unsub();
      if (md && typeof md.removeEventListener === 'function') {
        md.removeEventListener('devicechange', onChange);
      }
      testCleanupRef.current?.();
      testCleanupRef.current = null;
    };
  }, []);

  const stopMicTest = () => {
    testSeqRef.current += 1;
    testCleanupRef.current?.();
    testCleanupRef.current = null;
    agcRef.current = null;
    setTesting(false);
    setTestLevel(0);
    setTestGain(1.0);
    setActiveTrackLabel('');
  };

  const startMicTest = async () => {
    stopMicTest();
    const seq = (testSeqRef.current += 1);
    setTestError(null);
    let stream: MediaStream | null = null;
    let audioCtx: AudioContext | null = null;
    let rafId = 0;
    let stopped = false;

    const cleanup = () => {
      if (stopped) return;
      stopped = true;
      if (rafId) cancelAnimationFrame(rafId);
      stream?.getTracks().forEach((t) => {
        try {
          t.stop();
        } catch {
          // ignore
        }
      });
      void audioCtx?.close?.().catch(() => undefined);
    };

    try {
      const pref = micPrefRef.current;
      stream = await acquireMicStream('dictation', pref);
      if (!mountedRef.current || seq !== testSeqRef.current) {
        cleanup();
        return;
      }
      const track = stream.getAudioTracks()[0];
      setActiveTrackLabel(track?.label?.trim() || bi('默认麦克风', 'Default microphone', lang));
      void refreshDevices();

      const AudioCtx =
        typeof window !== 'undefined'
          ? window.AudioContext ||
            (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
          : undefined;
      if (AudioCtx) {
        audioCtx = new AudioCtx();
        if (audioCtx.state === 'suspended' && typeof audioCtx.resume === 'function') {
          void audioCtx.resume().catch(() => undefined);
        }
        const source = audioCtx.createMediaStreamSource(stream);
        const analyser = audioCtx.createAnalyser();
        analyser.fftSize = 512;
        source.connect(analyser);

        const agc = new SoftwareMicAgc({
          enabled: pref.autoBoost,
          manualGain: pref.inputGain,
          targetRms: 0.11,
          maxGain: 6.5,
        });
        agcRef.current = agc;

        const floatBuf =
          typeof analyser.getFloatTimeDomainData === 'function'
            ? new Float32Array(analyser.fftSize || 512)
            : null;
        const byteBuf =
          !floatBuf && typeof analyser.getByteTimeDomainData === 'function'
            ? new Uint8Array(analyser.fftSize || 512)
            : null;

        const tick = () => {
          if (stopped) return;
          let sumSq = 0;
          let peak = 0;
          let count = 0;
          if (floatBuf) {
            analyser.getFloatTimeDomainData(floatBuf);
            count = floatBuf.length;
            for (let i = 0; i < count; i += 1) {
              const s = floatBuf[i] ?? 0;
              sumSq += s * s;
              const a = Math.abs(s);
              if (a > peak) peak = a;
            }
          } else if (byteBuf) {
            analyser.getByteTimeDomainData(byteBuf);
            count = byteBuf.length;
            for (let i = 0; i < count; i += 1) {
              const s = ((byteBuf[i] ?? 128) - 128) / 128;
              sumSq += s * s;
              const a = Math.abs(s);
              if (a > peak) peak = a;
            }
          }
          const rawRms = count > 0 ? Math.sqrt(sumSq / count) : 0;
          const gain = agc.computeGain(rawRms, peak);
          const boostedRms = Math.min(1, rawRms * gain);
          setTestGain(gain);
          setTestLevel(Math.max(0, Math.min(1, boostedRms * 4.5)));
          rafId = requestAnimationFrame(tick);
        };
        rafId = requestAnimationFrame(tick);
      }

      testCleanupRef.current = cleanup;
      setTesting(true);
    } catch (err) {
      cleanup();
      if (!mountedRef.current || seq !== testSeqRef.current) {
        return;
      }
      const msg = isMicPermissionDeniedError(err)
        ? bi('麦克风权限被拒绝', 'Microphone permission denied', lang)
        : bi('无法打开麦克风，请检查输入设备', 'Unable to open microphone, check input device', lang);
      setTestError(msg);
      pushToast(msg, 'danger');
    }
  };

  return (
    <section className="space-y-2" data-testid="settings-mic-section">
      <div className="text-[12px] font-medium text-[var(--rok-text-muted)]">
        {bi('麦克风与收音', 'Microphone & Voice Input', lang)}
      </div>
      <div className="p-4 rounded-[16px] bg-[var(--rok-bg-paper)] border border-[var(--rok-border-subtle)] space-y-3.5">
        <div className="space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <div className="text-[13.5px] font-medium">{bi('输入麦克风', 'Input microphone', lang)}</div>
            <button
              type="button"
              data-testid="settings-mic-refresh-btn"
              onClick={() => void refreshDevices()}
              className="text-xs text-[var(--rok-text-muted)] hover:text-[var(--rok-text-primary)] inline-flex items-center gap-1 cursor-pointer"
            >
              <RefreshCw className="w-3 h-3" />
              {bi('刷新设备', 'Refresh', lang)}
            </button>
          </div>
          <select
            data-testid="settings-mic-device-select"
            value={micPref.deviceId}
            onChange={(e) => {
              const next = writeMicPreferences({ deviceId: e.target.value });
              setMicPref(next);
              if (testing) {
                void startMicTest();
              }
            }}
            className="w-full h-9 px-3 rounded-[10px] border border-[var(--rok-border)] bg-[var(--rok-bg-card)] text-[13px] text-[var(--rok-text-primary)] outline-none cursor-pointer"
          >
            <option value="">{bi('系统默认麦克风', 'System default microphone', lang)}</option>
            {devices.map((d) => (
              <option key={d.deviceId} value={d.deviceId}>
                {d.label ||
                  (d.isDefault
                    ? bi('默认输入设备', 'Default input device', lang)
                    : d.isCommunications
                      ? bi('通信输入设备', 'Communications input device', lang)
                      : `${bi('麦克风', 'Microphone', lang)} (${d.deviceId.slice(0, 6)})`)}
              </option>
            ))}
          </select>
        </div>

        <div className="pt-3 border-t border-[var(--rok-border-subtle)] flex items-center justify-between gap-3">
          <div>
            <div className="text-[13.5px] font-medium">{bi('自动收音增强', 'Auto pickup boost', lang)}</div>
            <div className="text-[12px] text-[var(--rok-text-muted)]">
              {bi(
                '智能抬升远距离或低音量麦克风电平，避免必须贴近说话',
                'Automatically boosts quiet or far-field microphones safely',
                lang,
              )}
            </div>
          </div>
          <RokBotSwitch
            testId="settings-mic-autoboost-switch"
            checked={micPref.autoBoost}
            onChange={(checked) => {
              setMicPref(writeMicPreferences({ autoBoost: checked }));
            }}
          />
        </div>

        <div className="pt-3 border-t border-[var(--rok-border-subtle)] space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[13.5px] font-medium">{bi('手动输入增益', 'Manual input gain', lang)}</span>
            <span className="text-[12.5px] font-mono tabular-nums font-medium">
              {micPref.inputGain.toFixed(1)}×
            </span>
          </div>
          <input
            type="range"
            data-testid="settings-mic-gain-slider"
            min="1.0"
            max="4.0"
            step="0.25"
            value={micPref.inputGain}
            onChange={(e) => {
              setMicPref(writeMicPreferences({ inputGain: Number(e.target.value) }));
            }}
            className="w-full accent-[var(--rok-text-primary)] cursor-pointer"
          />
        </div>

        <div className="pt-3 border-t border-[var(--rok-border-subtle)] space-y-2">
          <div className="text-[13.5px] font-medium">{bi('通话收音灵敏度', 'Call pickup sensitivity', lang)}</div>
          <div className="flex flex-wrap gap-1.5">
            {(
              [
                { id: 'auto', zh: '自动', en: 'Auto' },
                { id: 'high', zh: '高灵敏（远场）', en: 'High (Far-field)' },
                { id: 'normal', zh: '标准', en: 'Standard' },
              ] as const
            ).map((opt) => {
              const active = micPref.sensitivity === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  data-testid={`settings-mic-sensitivity-${opt.id}`}
                  aria-pressed={active}
                  onClick={() => {
                    setMicPref(writeMicPreferences({ sensitivity: opt.id }));
                  }}
                  className={`h-7 px-3 rounded-full text-xs transition cursor-pointer border ${
                    active
                      ? 'border-[var(--rok-text-primary)] bg-[var(--rok-bg-surface-2)] font-semibold text-[var(--rok-text-primary)]'
                      : 'border-[var(--rok-border)] bg-[var(--rok-bg-card)] text-[var(--rok-text-secondary)] hover:bg-[var(--rok-bg-surface-2)]/60'
                  }`}
                >
                  {bi(opt.zh, opt.en, lang)}
                </button>
              );
            })}
          </div>
        </div>

        <div className="pt-3 border-t border-[var(--rok-border-subtle)] flex items-center justify-between gap-3">
          <div>
            <div className="text-[13.5px] font-medium">
              {bi('语音输入浏览器降噪', 'Dictation browser noise suppression', lang)}
            </div>
            <div className="text-[12px] text-[var(--rok-text-muted)]">
              {bi(
                'Windows 推荐保持关闭，避免与系统驱动降噪叠加导致正常距离人声被压低',
                'Recommended off on Windows to avoid double noise suppression attenuating speech',
                lang,
              )}
            </div>
          </div>
          <RokBotSwitch
            testId="settings-mic-dictation-ns-switch"
            checked={micPref.dictationNoiseSuppression}
            onChange={(checked) => {
              setMicPref(writeMicPreferences({ dictationNoiseSuppression: checked }));
              if (testing) {
                void startMicTest();
              }
            }}
          />
        </div>

        <div className="pt-3 border-t border-[var(--rok-border-subtle)] space-y-2.5">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <button
              type="button"
              data-testid="settings-mic-test-btn"
              onClick={() => {
                if (testing) {
                  stopMicTest();
                } else {
                  void startMicTest();
                }
              }}
              className={`h-8 px-4 rounded-full text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer ${
                testing
                  ? 'bg-[var(--rok-danger)] text-white'
                  : 'bg-[var(--rok-accent)] text-[var(--rok-accent-text)]'
              }`}
            >
              <Mic className="w-3.5 h-3.5" />
              {testing ? bi('停止测试', 'Stop test', lang) : bi('测试收音', 'Test mic', lang)}
            </button>
            {testing && (
              <span className="text-xs text-[var(--rok-text-secondary)] truncate">
                {activeTrackLabel} ·{' '}
                <span className="font-mono tabular-nums font-medium">{testGain.toFixed(1)}×</span>
              </span>
            )}
          </div>
          {testing && (
            <div
              data-testid="settings-mic-level-bar"
              className="h-2.5 w-full rounded-full bg-[var(--rok-bg-surface-2)] overflow-hidden"
            >
              <div
                className="h-full rounded-full bg-[#10B981] transition-all duration-75"
                style={{ width: `${Math.round(testLevel * 100)}%` }}
              />
            </div>
          )}
          {testError && <div className="text-xs text-[var(--rok-danger)]">{testError}</div>}
        </div>
      </div>
    </section>
  );
};

export const NotificationsSettingsPanel: React.FC = () => {
  const lang = useSessionStore((s) => s.lang);
  const soundId = useSessionStore((s) => s.soundId);
  const playNotificationSoundEnabled = useSessionStore((s) => s.playNotificationSound);
  const hostSettings = useSessionStore((s) => s.hostSettings);

  const setSoundId = useSessionStore((s) => s.setSoundId);
  const setPlayNotificationSound = useSessionStore((s) => s.setPlayNotificationSound);
  const setNotificationsEnabled = useSessionStore((s) => s.setNotificationsEnabled);
  const pushToast = useUiStore((s) => s.pushToast);
  const closeSettings = useUiStore((s) => s.closeSettings);
  const setNotificationsOpen = useUiStore((s) => s.setNotificationsOpen);

  const [frequency, setFrequency] = useState<'every-reply' | 'task-complete'>('every-reply');
  const [showBadge, setShowBadge] = useState<boolean>(true);
  const [customSoundName, setCustomSoundName] = useState<string | null>(() =>
    useSessionStore.getState().cache?.readCustomSound()?.name ?? null,
  );
  const customSoundInputRef = useRef<HTMLInputElement | null>(null);
  const [browserNotifPerm, setBrowserNotifPerm] = useState<string>(() =>
    typeof Notification !== 'undefined' ? Notification.permission : 'unsupported',
  );

  const bridge = getDesktopBridge();
  const isDesktop = Boolean(bridge);
  const [desktopNotifPerm, setDesktopNotifPerm] = useState<'granted' | 'denied' | 'default' | null>(null);

  useEffect(() => {
    let cancelled = false;
    void api
      .getNotificationSettings()
      .then((r) => {
        if (!cancelled) setFrequency(r.frequency);
      })
      .catch(() => undefined);
    if (bridge?.notify) {
      void bridge.notify.getPermission?.().then((p) => {
        if (!cancelled && p) setDesktopNotifPerm(p);
      }).catch(() => undefined);
      void bridge.notify.getPreferences?.().then((prefs) => {
        if (cancelled) return;
        if (prefs?.frequency) setFrequency(prefs.frequency);
        if (typeof prefs?.showBadge === 'boolean') setShowBadge(prefs.showBadge);
        if (prefs?.sound) setSoundId(prefs.sound);
        setCustomSoundName(prefs?.customSoundName ?? null);
        if (typeof prefs?.enabled === 'boolean') {
          const cur = useSessionStore.getState().hostSettings;
          useSessionStore.getState().setHostSettingsLocal({
            ...cur,
            notifications: { ...cur.notifications, isEnabled: prefs.enabled },
          });
        }
      }).catch(() => undefined);
    }
    return () => {
      cancelled = true;
    };
  }, [bridge, setSoundId]);

  const handlePickCustomSound = async () => {
    if (bridge?.notify?.pickCustomSound) {
      try {
        const next = await bridge.notify.pickCustomSound();
        if (!next) return;
        setSoundId(next.sound);
        setCustomSoundName(next.customSoundName ?? null);
        void playNotificationSound('custom');
        pushToast(bi('已设置自定义提示音', 'Custom notification sound set', lang), 'success');
      } catch (err) {
        pushToast(err instanceof Error ? err.message : bi('音频加载失败', 'Failed to set sound', lang), 'danger');
      }
      return;
    }
    customSoundInputRef.current?.click();
  };

  const handleBrowserCustomSoundFile = (file: File | undefined) => {
    if (!file) return;
    if (file.size > 1.2 * 1024 * 1024) {
      pushToast(bi('网页版自定义提示音请控制在 1.2MB 以内', 'Browser custom sound must be 1.2 MB or smaller', lang), 'warning');
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = typeof reader.result === 'string' ? reader.result : '';
      if (!dataUrl.startsWith('data:')) return;
      const saved = useSessionStore.getState().cache?.writeCustomSound({ name: file.name, dataUrl }) ?? false;
      if (!saved) {
        pushToast(bi('浏览器存储空间不足，无法保存该提示音', 'Browser storage quota exceeded for custom sound', lang), 'warning');
        return;
      }
      setCustomSoundName(file.name);
      setSoundId('custom');
      void playNotificationSound('custom', dataUrl);
      pushToast(bi('已设置自定义提示音', 'Custom notification sound set', lang), 'success');
    };
    reader.readAsDataURL(file);
  };

  const handleClearCustomSound = async () => {
    if (bridge?.notify?.clearCustomSound) {
      try {
        const next = await bridge.notify.clearCustomSound();
        setCustomSoundName(null);
        setSoundId(next.sound);
        pushToast(bi('已清除自定义提示音', 'Custom sound cleared', lang), 'success');
      } catch {
        // ignore
      }
      return;
    }
    useSessionStore.getState().cache?.writeCustomSound(null);
    setCustomSoundName(null);
    if (soundId === 'custom') setSoundId('ping-1-open-blip');
    pushToast(bi('已清除自定义提示音', 'Custom sound cleared', lang), 'success');
  };

  return (
    <div data-testid="settings-panel-notifications" className="space-y-5">
      {/* Notification preferences */}
      <section className="space-y-2">
        <div className="text-[12px] font-medium text-[var(--rok-text-muted)]">
          {bi('通知设置', 'Notification Preferences', lang)}
        </div>
        <div className="p-4 rounded-[16px] bg-[var(--rok-bg-paper)] border border-[var(--rok-border-subtle)] space-y-3.5">
          <div className="flex items-center justify-between gap-3" data-setting-item-id="notifications.enabled">
            <div>
              <div className="text-[13.5px] font-medium">{bi('启用通知', 'Notifications enabled', lang)}</div>
              <div className="text-[12px] text-[var(--rok-text-muted)]">
                {bi('接收 Bot 回复与任务完成提醒', 'Receive alerts for Bot replies and completed tasks', lang)}
              </div>
            </div>
            <RokBotSwitch
              testId="settings-notifications-enabled-switch"
              checked={hostSettings.notifications?.isEnabled ?? true}
              onChange={(checked) => {
                void setNotificationsEnabled(checked);
              }}
            />
          </div>

          <div className="pt-3 border-t border-[var(--rok-border-subtle)] flex items-center justify-between gap-3" data-setting-item-id="notifications.play-sound">
            <div>
              <div className="text-[13.5px] font-medium">
                {bi('播放通知提示音', 'Play notification sound', lang)}
              </div>
              <div className="text-[12px] text-[var(--rok-text-muted)]">
                {bi('独立控制声音播放，关闭后仅显示静默横幅', 'Control alert audio independently from banners', lang)}
              </div>
            </div>
            <RokBotSwitch
              testId="settings-play-sound-switch"
              checked={playNotificationSoundEnabled && hostSettings.playNotificationSound !== false}
              onChange={(checked) => {
                setPlayNotificationSound(checked);
                void bridge?.notify?.setPreferences?.({ playSound: checked });
              }}
            />
          </div>

          <div className="pt-3 border-t border-[var(--rok-border-subtle)] flex items-center justify-between" data-setting-item-id="notifications.frequency">
            <span className="text-[13.5px] font-medium">{bi('通知频率', 'Frequency', lang)}</span>
            <RokBotSelect
              size="sm"
              value={frequency}
              options={[
                { value: 'every-reply', label: bi('每条回复', 'Every reply', lang) },
                { value: 'task-complete', label: bi('仅任务完成', 'Task complete only', lang) },
              ]}
              onChange={(val) => {
                const f = val as 'every-reply' | 'task-complete';
                setFrequency(f);
                void api.updateNotificationSettings(f);
                void bridge?.notify?.setPreferences?.({ frequency: f });
              }}
            />
          </div>

          {isDesktop && (
            <div className="pt-3 border-t border-[var(--rok-border-subtle)] flex items-center justify-between gap-3" data-setting-item-id="notifications.badge">
              <div>
                <div className="text-[13.5px] font-medium">
                  {bi('任务栏 / 图标未读角标', 'Taskbar & Dock unread badge', lang)}
                </div>
                <div className="text-[12px] text-[var(--rok-text-muted)]">
                  {bi('在应用图标右上角实时显示未读消息数', 'Show live unread count on the app icon', lang)}
                </div>
              </div>
              <RokBotSwitch
                testId="settings-notify-badge-switch"
                checked={showBadge}
                onChange={(checked) => {
                  setShowBadge(checked);
                  void bridge?.notify?.setPreferences?.({ showBadge: checked });
                }}
              />
            </div>
          )}

          {!isDesktop && browserNotifPerm !== 'unsupported' && (
            <div className="flex items-center justify-between pt-3 border-t border-[var(--rok-border-subtle)] text-xs">
              <span className="text-[var(--rok-text-secondary)]">
                {bi('浏览器通知权限', 'Browser notification permission', lang)}:{' '}
                <strong className="text-[var(--rok-text-primary)]">{browserNotifPerm}</strong>
              </span>
              {browserNotifPerm !== 'granted' && (
                <button
                  type="button"
                  data-testid="settings-request-browser-notif-btn"
                  onClick={() => {
                    if (typeof Notification !== 'undefined' && typeof Notification.requestPermission === 'function') {
                      void Notification.requestPermission().then((p) => setBrowserNotifPerm(p));
                    }
                  }}
                  className="h-7 px-3 rounded-full bg-[var(--rok-bg-surface-2)] font-semibold cursor-pointer"
                >
                  {bi('请求授权', 'Request permission', lang)}
                </button>
              )}
            </div>
          )}

          <div className="pt-2 flex flex-wrap items-center gap-2" data-setting-item-id="notifications.test-push">
            <button
              type="button"
              data-testid="settings-open-notifications-btn"
              onClick={() => {
                closeSettings();
                setNotificationsOpen(true);
              }}
              className="h-8 px-4 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-xs font-semibold cursor-pointer"
            >
              <Bell className="w-3.5 h-3.5 inline mr-1" />
              {bi('通知中心', 'Notifications Center', lang)}
            </button>

            <button
              type="button"
              data-testid="settings-send-test-push-btn"
              onClick={() => {
                void (async () => {
                  if (bridge?.notify?.show) {
                    try {
                      await bridge.notify.show({
                        title: bi('RokBot 测试通知', 'RokBot Test Notification', lang),
                        body: bi('桌面通知与提示音运行正常', 'Desktop notifications and sound are working', lang),
                        agentId: useRosterStore.getState().selectedAgentId ?? undefined,
                        messageId: `test-${Date.now()}`,
                        sound: soundId,
                        force: true,
                      });
                    } catch {
                      // ignore desktop bridge error and still attempt host push
                    }
                    void api.testPush().catch(() => api.sendTestNotification().catch(() => undefined));
                    pushToast(bi('已发送测试通知', 'Test notification sent', lang), 'success');
                    return;
                  }
                  try {
                    await api.testPush();
                  } catch {
                    await api.sendTestNotification().catch(() => undefined);
                  }
                  try {
                    if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
                      const webNotif = new Notification(bi('RokBot 测试通知', 'RokBot Test Notification', lang), {
                        body: bi('通知与提示音运行正常', 'Notifications and sound are working', lang),
                      });
                      webNotif.onclick = () => {
                        if (typeof window !== 'undefined') window.focus();
                        webNotif.close();
                      };
                    }
                    void playNotificationSound(soundId);
                    pushToast(bi('已发送测试通知', 'Test notification sent', lang), 'success');
                  } catch {
                    pushToast(bi('推送测试失败', 'Push test failed', lang), 'danger');
                  }
                })();
              }}
              className="h-8 px-4 rounded-full border border-[var(--rok-border)] bg-[var(--rok-bg-card)] hover:bg-[var(--rok-bg-surface-2)] text-xs font-semibold cursor-pointer"
            >
              <ShieldAlert className="w-3.5 h-3.5 inline mr-1" />
              {bi('发送测试推送', 'Send test push', lang)}
            </button>

            {bridge?.notify && (
              <>
                {desktopNotifPerm && desktopNotifPerm !== 'granted' && bridge.notify.requestPermission && (
                  <button
                    type="button"
                    data-testid="settings-native-notif-perm-btn"
                    onClick={() => {
                      void bridge.notify.requestPermission?.().then((p) => {
                        if (p) setDesktopNotifPerm(p);
                      });
                    }}
                    className="h-8 px-3.5 rounded-full bg-[var(--rok-bg-surface-2)] text-xs font-semibold cursor-pointer"
                  >
                    {bi('授权系统通知', 'Grant OS Permission', lang)}
                  </button>
                )}
                {bridge.notify.openSettings && (
                  <button
                    type="button"
                    data-testid="settings-native-notif-os-btn"
                    onClick={() => void bridge.notify.openSettings?.()}
                    className="h-8 px-3.5 rounded-full border border-[var(--rok-border)] text-xs font-semibold cursor-pointer"
                  >
                    {bi('系统通知设置', 'OS Notification Settings', lang)}
                  </button>
                )}
              </>
            )}
          </div>
        </div>
      </section>

      {/* 5 Notification Sounds Preview (from design-tokens assets) */}
      <section className="space-y-2">
        <div className="text-[12px] font-medium text-[var(--rok-text-muted)]">
          {bi('提示音预览（5 种）', 'Notification Sounds (5)', lang)}
        </div>
        <div
          data-testid="settings-sounds-list"
          data-setting-item-id="notifications.sounds"
          className="p-4 rounded-[16px] bg-[var(--rok-bg-paper)] border border-[var(--rok-border-subtle)] space-y-1.5"
        >
          <div className="flex items-center gap-2 text-xs font-semibold text-[var(--rok-text-secondary)] mb-1">
            <Volume2 className="w-3.5 h-3.5" />
            <span>{bi('选择并试听提醒音效', 'Choose and preview alert sound', lang)}</span>
          </div>
          {SOUND_OPTIONS.map((s) => (
            <div
              key={s.id}
              className={`px-3 py-2 rounded-[12px] flex items-center justify-between ${
                soundId === s.id
                  ? 'bg-[var(--rok-bg-surface-2)] font-semibold'
                  : 'hover:bg-[var(--rok-bg-surface-2)]/50'
              }`}
            >
              <button
                type="button"
                onClick={() => {
                  setSoundId(s.id);
                  void bridge?.notify?.setPreferences?.({ sound: s.id });
                  void playNotificationSound(s.id);
                }}
                className="flex-1 text-left text-sm flex items-center gap-2 cursor-pointer"
              >
                <span
                  className={`w-4 h-4 rounded-full border flex items-center justify-center ${
                    soundId === s.id ? 'border-[var(--rok-accent)] bg-[var(--rok-accent)] text-[var(--rok-accent-text)]' : 'border-[var(--rok-border)]'
                  }`}
                >
                  {soundId === s.id && <Check className="w-2.5 h-2.5" />}
                </span>
                <span>{bi(s.labelZh, s.labelEn, lang)}</span>
              </button>
              <button
                type="button"
                data-testid={`sound-preview-${s.id}`}
                onClick={() => void playNotificationSound(s.id)}
                className="h-7 px-2.5 rounded-full bg-[var(--rok-bg-card)] border border-[var(--rok-border)] text-xs flex items-center gap-1 cursor-pointer"
              >
                <Play className="w-3 h-3" />
                <span>{bi('试听', 'Preview', lang)}</span>
              </button>
            </div>
          ))}

          {/* Custom notification sound */}
          <div className="pt-2 mt-1 border-t border-[var(--rok-border-subtle)]">
            <input
              ref={customSoundInputRef}
              type="file"
              accept="audio/*"
              className="hidden"
              onChange={(e) => {
                handleBrowserCustomSoundFile(e.target.files?.[0]);
                e.target.value = '';
              }}
            />
            <div
              data-testid="sound-custom-row"
              className={`px-3 py-2 rounded-[12px] flex items-center justify-between gap-2 flex-wrap ${
                soundId === 'custom'
                  ? 'bg-[var(--rok-bg-surface-2)] font-semibold'
                  : 'hover:bg-[var(--rok-bg-surface-2)]/50'
              }`}
            >
              <button
                type="button"
                disabled={!customSoundName}
                onClick={() => {
                  if (!customSoundName) return;
                  setSoundId('custom');
                  void bridge?.notify?.setPreferences?.({ sound: 'custom' });
                  void playNotificationSound('custom');
                }}
                className={`flex-1 min-w-0 text-left text-sm flex items-center gap-2 ${
                  customSoundName ? 'cursor-pointer' : 'cursor-default opacity-80'
                }`}
              >
                <span
                  className={`w-4 h-4 rounded-full border flex items-center justify-center shrink-0 ${
                    soundId === 'custom'
                      ? 'border-[var(--rok-accent)] bg-[var(--rok-accent)] text-[var(--rok-accent-text)]'
                      : 'border-[var(--rok-border)]'
                  }`}
                >
                  {soundId === 'custom' && <Check className="w-2.5 h-2.5" />}
                </span>
                <span className="truncate">
                  {customSoundName
                    ? `${bi('自定义', 'Custom', lang)}: ${customSoundName}`
                    : bi('自定义提示音（WAV / MP3 / M4A / OGG）', 'Custom Sound (WAV / MP3 / M4A / OGG)', lang)}
                </span>
              </button>
              <div className="flex items-center gap-1.5 shrink-0">
                <button
                  type="button"
                  data-testid="sound-custom-pick-btn"
                  onClick={() => void handlePickCustomSound()}
                  className="h-7 px-2.5 rounded-full bg-[var(--rok-bg-card)] border border-[var(--rok-border)] text-xs font-medium cursor-pointer"
                >
                  {customSoundName ? bi('更换', 'Change', lang) : bi('选择音频', 'Choose', lang)}
                </button>
                {customSoundName && (
                  <>
                    <button
                      type="button"
                      data-testid="sound-custom-preview-btn"
                      onClick={() => void playNotificationSound('custom')}
                      className="h-7 px-2.5 rounded-full bg-[var(--rok-bg-card)] border border-[var(--rok-border)] text-xs flex items-center gap-1 cursor-pointer"
                    >
                      <Play className="w-3 h-3" />
                      <span>{bi('试听', 'Preview', lang)}</span>
                    </button>
                    <button
                      type="button"
                      data-testid="sound-custom-clear-btn"
                      onClick={() => void handleClearCustomSound()}
                      className="h-7 px-2.5 rounded-full border border-[var(--rok-border)] text-xs text-[var(--rok-text-muted)] hover:text-[var(--rok-text-primary)] cursor-pointer"
                    >
                      {bi('清除', 'Clear', lang)}
                    </button>
                  </>
                )}
              </div>
            </div>
          </div>
        </div>
      </section>

      <MicrophoneSettingsSection lang={lang} />
    </div>
  );
};
