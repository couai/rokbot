import React from 'react';
import {
  Activity,
  BarChart3,
  Bell,
  Blocks,
  Brain,
  Cpu,
  DatabaseBackup,
  Info,
  KeyRound,
  Monitor,
  MousePointer,
  Palette,
  PictureInPicture2,
  Plug,
  Radio,
  ShieldCheck,
  Sparkles,
  Terminal,
  UserCog,
  X,
} from 'lucide-react';
import { bi } from '@/lib/i18n';
import { isMemberAccount } from '@/lib/permissions';
import { getDesktopBridge } from '@/transport';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore, type SettingsAnchor } from '@/stores/ui-store';
import {
  AccountSettingsPanel,
  AppearanceSettingsPanel,
  DesktopQuickAccessSettingsPanel,
  ModelsSettingsPanel,
  NotificationsSettingsPanel,
  UsageSettingsPanel,
} from './SettingsPanelsA';
import {
  AutoReviewSettingsPanel,
  ComputersSettingsPanel,
  ConnectorsSettingsPanel,
  DiagnosticsSettingsPanel,
  MigrateSettingsPanel,
  NativeComputerControlSettingsPanel,
  PluginsSettingsPanel,
  ProactiveSettingsPanel,
  SuggestionsSettingsPanel,
  UpdatesAboutSettingsPanel,
} from './SettingsPanelsB';
import { VaultSecretsPanel } from './VaultSecretsPanel';
import { MemorySettingsPanel } from './MemorySettingsPanel';
import { McpBridgeSettingsPanel } from './McpBridgeSettingsPanel';

interface NavGroupItem {
  id: SettingsAnchor;
  zh: string;
  en: string;
  subZh: string;
  subEn: string;
  icon: React.ComponentType<{ className?: string }>;
}

interface NavGroup {
  key: string;
  zh: string;
  en: string;
  items: NavGroupItem[];
}

const NAV_GROUPS: NavGroup[] = [
  {
    key: 'preferences',
    zh: '偏好设置',
    en: 'Preferences',
    items: [
      {
        id: 'account',
        zh: '账户与常规',
        en: 'Account & General',
        subZh: '管理个人资料、Host 连接、时区、主要 Bot 与桌面启动',
        subEn: 'Manage profile, Host connections, timezone, Main Bot & desktop startup',
        icon: UserCog,
      },
      {
        id: 'desktop-quick-access',
        zh: '桌面快捷与悬浮窗',
        en: 'Desktop Quick Access',
        subZh: '配置指点快问快捷键、指点屏幕自动触发方式与桌面悬浮 Bot',
        subEn: 'Configure Quick Ask shortcut, auto Screen Pick triggers & floating desktop Bot',
        icon: PictureInPicture2,
      },
      {
        id: 'appearance',
        zh: '外观与交互',
        en: 'Appearance & Interaction',
        subZh: '设置浅色/深色主题、界面语言、Bot 动态图标与聊天视觉',
        subEn: 'Configure theme, language, Bot living icons & chat appearance',
        icon: Palette,
      },
      {
        id: 'suggestions',
        zh: '对话与流式',
        en: 'Chat & Streaming',
        subZh: '配置流式回答、输入建议、行内补全与自定义常用语',
        subEn: 'Configure streaming replies, input suggestions, inline completion & quick phrases',
        icon: Sparkles,
      },
      {
        id: 'proactive',
        zh: '主动互动',
        en: 'Proactive',
        subZh: '管理 Bot 在合适时机主动总结进展与提醒的开关',
        subEn: 'Allow Bots to proactively check in and summarize updates',
        icon: Radio,
      },
      {
        id: 'notifications',
        zh: '通知与音效',
        en: 'Notifications & Sound',
        subZh: '控制消息提醒频率、通知权限与提示音效',
        subEn: 'Control alert frequency, notification permissions & sound effects',
        icon: Bell,
      },
    ],
  },
  {
    key: 'models-safety',
    zh: '模型与安全',
    en: 'Models & Safety',
    items: [
      {
        id: 'models',
        zh: '默认模型',
        en: 'Default Model',
        subZh: '查看当前默认模型状态并选择已配置的模型路由档案',
        subEn: 'Inspect default model status and switch configured model profile routes',
        icon: Cpu,
      },
      {
        id: 'usage',
        zh: '用量统计',
        en: 'Usage',
        subZh: '按日期范围与模型维度查看 Token 消耗和缓存命中率',
        subEn: 'Review token usage trends and breakdowns by model',
        icon: BarChart3,
      },
      {
        id: 'autoreview',
        zh: '自动审查',
        en: 'Auto Review',
        subZh: '设置本地工具执行权限与高风险命令的自动放行/拦截规则',
        subEn: 'Configure local tool permissions and automatic allow/block rules',
        icon: ShieldCheck,
      },
      {
        id: 'vault',
        zh: '密钥保险库',
        en: 'Vault Secrets',
        subZh: '加密存储环境变量与全局 / 指定 Bot 密钥',
        subEn: 'Store encrypted environment variables and global or per-Bot secrets',
        icon: KeyRound,
      },
    ],
  },
  {
    key: 'extensions',
    zh: '扩展与能力',
    en: 'Extensions',
    items: [
      {
        id: 'plugins',
        zh: '插件',
        en: 'Plugins',
        subZh: '浏览与管理插件市场、主题扩展、UI 插槽与自定义插件',
        subEn: 'Browse and manage marketplace plugins, themes, UI slots & custom studio',
        icon: Blocks,
      },
      {
        id: 'connectors',
        zh: '连接应用',
        en: 'Connected Apps',
        subZh: '管理外部 MCP 服务、OAuth 应用授权、Bot 工具权限与网关',
        subEn: 'Manage external MCP servers, OAuth apps, Bot tool permissions & gateways',
        icon: Plug,
      },
      {
        id: 'mcp-bridge',
        zh: 'MCP 与编程工具',
        en: 'MCP & Coding Bridge',
        subZh: '通过统一 MCP 与 ACP 桥接双向联结 Antigravity、Claude Code、Codex、Cursor 等编程工具与上下文交接',
        subEn: 'Connect Antigravity, Claude Code, Codex, Cursor & more via unified MCP + ACP bridge',
        icon: Terminal,
      },
      {
        id: 'computer-control',
        zh: '原生电脑控制',
        en: 'Native Computer Control',
        subZh: '配置桌面视觉与键鼠控制、系统权限、运行状态提示、显示器与本机急停',
        subEn: 'Configure desktop vision & input control, OS permissions, running indicator, displays & emergency stop',
        icon: MousePointer,
      },
      {
        id: 'computers',
        zh: '云电脑',
        en: 'Cloud Computers',
        subZh: '管理本机执行权限与远程执行节点',
        subEn: 'Manage local execution permissions and remote nodes',
        icon: Monitor,
      },
    ],
  },
  {
    key: 'system',
    zh: '系统与数据',
    en: 'System',
    items: [
      {
        id: 'memory',
        zh: '长期记忆',
        en: 'Memory',
        subZh: '管理跨 Bot 共享的用户画像、自动提炼条目与归档记忆',
        subEn: 'Manage shared user memory, auto-extracted entries & archive',
        icon: Brain,
      },
      {
        id: 'migrate',
        zh: '数据与迁移',
        en: 'Data & Migration',
        subZh: '生成一次性跨机迁移口令并查看可导出工作区快照',
        subEn: 'Generate one-time migration tokens and inspect workspace snapshots',
        icon: DatabaseBackup,
      },
      {
        id: 'diagnostics',
        zh: '运行诊断',
        en: 'Diagnostics',
        subZh: '检查连接路由、实时事件流状态、延迟测速与本地缓存',
        subEn: 'Inspect connection route, SSE stream, ping latency, and cache',
        icon: Activity,
      },
      {
        id: 'updates',
        zh: '关于与更新',
        en: 'About & Updates',
        subZh: '查看应用与 Host 版本信息、检查更新及重温新手引导',
        subEn: 'Check app and Host versions, updates, and replay onboarding',
        icon: Info,
      },
    ],
  },
];

function resolveNavItem(active: SettingsAnchor): NavGroupItem {
  const normalized: SettingsAnchor = active === 'about' ? 'updates' : active;
  for (const g of NAV_GROUPS) {
    const found = g.items.find((it) => it.id === normalized);
    if (found) return found;
  }
  return NAV_GROUPS[0]!.items[0]!;
}

const MEMBER_HIDDEN_ALWAYS = new Set<SettingsAnchor>(['models', 'autoreview', 'migrate', 'diagnostics']);
const MEMBER_HIDDEN_WEB_ONLY = new Set<SettingsAnchor>(['plugins', 'connectors', 'computer-control', 'coding-workbench', 'computers']);

function getVisibleNavGroups(
  isMember: boolean,
  isDesktop: boolean,
): NavGroup[] {
  return NAV_GROUPS.map((g) => ({
    ...g,
    items: g.items.filter((it) => {
      if (it.id === 'desktop-quick-access' && !isDesktop) return false;
      if (!isMember) return true;
      return (
        !MEMBER_HIDDEN_ALWAYS.has(it.id) &&
        (isDesktop || !MEMBER_HIDDEN_WEB_ONLY.has(it.id))
      );
    }),
  })).filter((g) => g.items.length > 0);
}

export const SettingsModal: React.FC = () => {
  const open = useUiStore((s) => s.settingsOpen);
  const active = useUiStore((s) => s.settingsSection);
  const settingsHighlightId = useUiStore((s) => s.settingsHighlightId);
  const settingsHighlightSeq = useUiStore((s) => s.settingsHighlightSeq);
  const openSettings = useUiStore((s) => s.openSettings);
  const closeSettings = useUiStore((s) => s.closeSettings);
  const clearSettingsHighlight = useUiStore((s) => s.clearSettingsHighlight);
  const openWorkbenchTab = useUiStore((s) => s.openWorkbenchTab);
  const contentPaneRef = React.useRef<HTMLDivElement>(null);
  const lang = useSessionStore((s) => s.lang);
  const activeAccount = useSessionStore((s) => s.activeAccount);
  const isDesktop = Boolean(getDesktopBridge());
  const isMember = isMemberAccount(activeAccount);
  const visibleGroups = React.useMemo(
    () => getVisibleNavGroups(isMember, isDesktop),
    [isMember, isDesktop],
  );
  const isActiveVisible = React.useMemo(() => {
    const normalized: SettingsAnchor = active === 'about' ? 'updates' : active;
    return visibleGroups.some((g) => g.items.some((it) => it.id === normalized));
  }, [active, visibleGroups]);
  const effectiveActive: SettingsAnchor = isActiveVisible ? active : 'account';

  React.useEffect(() => {
    if (!open || isActiveVisible) return;
    openSettings('account');
  }, [open, isActiveVisible, openSettings]);

  React.useEffect(() => {
    if (!open || !settingsHighlightId) return;
    const container = contentPaneRef.current;
    if (!container) return;

    const HIGHLIGHT_CLASSES = [
      'ring-2',
      'ring-[var(--rok-blue-accent)]',
      'rounded-[14px]',
      'rok-anchor-highlight',
    ];
    let disposed = false;
    let highlightedEl: HTMLElement | null = null;
    let clearTimer: ReturnType<typeof setTimeout> | null = null;
    const retryTimers: Array<ReturnType<typeof setTimeout>> = [];

    const escapeAttr = (val: string): string => {
      if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
        return CSS.escape(val);
      }
      return val.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    };

    const tryHighlight = (): boolean => {
      if (disposed || highlightedEl) return Boolean(highlightedEl);
      const selector = `[data-setting-item-id="${escapeAttr(settingsHighlightId)}"]`;
      const target = container.querySelector<HTMLElement>(selector);
      if (!target) return false;
      highlightedEl = target;
      if (typeof target.scrollIntoView === 'function') {
        target.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
      target.setAttribute('data-setting-highlighted', 'true');
      target.classList.add(...HIGHLIGHT_CLASSES);
      clearTimer = setTimeout(() => {
        if (highlightedEl) {
          highlightedEl.removeAttribute('data-setting-highlighted');
          highlightedEl.classList.remove(...HIGHLIGHT_CLASSES);
        }
        clearSettingsHighlight();
      }, 1600);
      return true;
    };

    if (!tryHighlight()) {
      retryTimers.push(
        setTimeout(() => {
          tryHighlight();
        }, 120),
        setTimeout(() => {
          tryHighlight();
        }, 350),
      );
    }

    return () => {
      disposed = true;
      for (const t of retryTimers) clearTimeout(t);
      if (clearTimer) clearTimeout(clearTimer);
      if (highlightedEl) {
        highlightedEl.removeAttribute('data-setting-highlighted');
        highlightedEl.classList.remove(...HIGHLIGHT_CLASSES);
      }
    };
  }, [open, effectiveActive, settingsHighlightId, settingsHighlightSeq, clearSettingsHighlight]);

  React.useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (
          useUiStore.getState().lightbox ||
          document.querySelector('[data-testid="connector-auth-modal"]') ||
          document.querySelector('[data-testid="plugin-studio-modal"]')
        ) {
          return;
        }
        e.preventDefault();
        closeSettings();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, closeSettings]);

  if (!open) return null;

  const currentItem = resolveNavItem(effectiveActive);
  const activeTitle = bi(currentItem.zh, currentItem.en, lang);
  const activeSubtitle =
    currentItem.id === 'notifications' && isDesktop
      ? bi('控制消息提醒频率、系统通知与提示音效', 'Control alert cadence, OS notifications & sound effects', lang)
      : bi(currentItem.subZh, currentItem.subEn, lang);

  return (
    <div
      data-testid="settings-modal"
      className="rok-modal-backdrop rok-titlebar-no-drag fixed inset-0 z-50 bg-black/32 flex items-end sm:items-center justify-center sm:p-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) closeSettings();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        className="rok-modal-pop w-full sm:w-[860px] sm:h-[660px] max-w-[96vw] h-[90vh] max-h-[90vh] bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)] rounded-t-[24px] sm:rounded-[22px] shadow-2xl flex flex-col sm:flex-row overflow-hidden"
      >
        {/* Left Sidebar — 232px 4-group navigation */}
        <nav
          aria-label={bi('设置导航', 'Settings navigation', lang)}
          className="w-full sm:w-[232px] bg-[var(--rok-bg-sidebar)] border-b sm:border-b-0 sm:border-r border-[var(--rok-border-subtle)] px-3 py-3 sm:py-4 flex sm:flex-col gap-3 sm:gap-4 overflow-x-auto sm:overflow-y-auto shrink-0"
        >
          {visibleGroups.map((group) => (
            <div
              key={group.key}
              data-testid={`settings-group-${group.key}`}
              className="flex sm:flex-col gap-1 shrink-0"
            >
              <div className="hidden sm:block px-2.5 pb-1 text-[11px] font-semibold tracking-wider uppercase text-[var(--rok-text-muted)]/85 select-none">
                {bi(group.zh, group.en, lang)}
              </div>

              {group.items.map((item) => {
                const Icon = item.icon;
                const isSelected =
                  effectiveActive === item.id || (item.id === 'updates' && effectiveActive === 'about');
                return (
                  <button
                    key={item.id}
                    type="button"
                    data-testid={`settings-nav-${item.id}`}
                    aria-current={isSelected ? 'page' : undefined}
                    onClick={() => openSettings(item.id)}
                    className={`h-8.5 px-2.5 rounded-[10px] text-[13px] flex items-center gap-2.5 text-left whitespace-nowrap shrink-0 cursor-pointer transition-colors ${
                      isSelected
                        ? 'bg-[var(--rok-ripple)] text-[var(--rok-text-primary)] font-semibold shadow-[inset_0_0_0_1px_var(--rok-border-subtle)]'
                        : 'text-[var(--rok-text-secondary)] hover:text-[var(--rok-text-primary)] hover:bg-[var(--rok-bg-surface-2)]/65 font-medium'
                    }`}
                  >
                    <Icon
                      className={`w-4 h-4 shrink-0 ${
                        isSelected
                          ? 'text-[var(--rok-text-primary)]'
                          : 'text-[var(--rok-text-muted)]'
                      }`}
                    />
                    <span className="truncate">{bi(item.zh, item.en, lang)}</span>
                  </button>
                );
              })}
            </div>
          ))}
        </nav>

        {/* Right Content Pane — title + concise subtitle + subtle divider + smooth transition */}
        <div className="flex-1 min-w-0 min-h-0 bg-[var(--rok-bg-card)] flex flex-col overflow-hidden">
          <div className="px-5 sm:px-7 py-4 border-b border-[var(--rok-border-subtle)] flex items-start justify-between gap-4 shrink-0">
            <div className="min-w-0">
              <h2 className="text-[17px] font-bold text-[var(--rok-text-primary)] truncate leading-snug">
                {activeTitle}
              </h2>
              <p
                data-testid="settings-pane-subtitle"
                className="text-[12px] text-[var(--rok-text-muted)] truncate mt-0.5"
              >
                {activeSubtitle}
              </p>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                data-testid="settings-close-btn"
                onClick={closeSettings}
                aria-label={bi('关闭设置', 'Close settings', lang)}
                className="w-8 h-8 rounded-full flex items-center justify-center text-[var(--rok-text-muted)] hover:text-[var(--rok-text-primary)] hover:bg-[var(--rok-bg-surface-2)] cursor-pointer transition shrink-0"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          </div>

          <div ref={contentPaneRef} className="flex-1 overflow-y-auto px-5 sm:px-7 py-5">
            <div key={effectiveActive} className="rok-settings-pane-in">
              {effectiveActive === 'account' && <AccountSettingsPanel />}
              {effectiveActive === 'desktop-quick-access' && <DesktopQuickAccessSettingsPanel />}
              {effectiveActive === 'models' && <ModelsSettingsPanel />}
              {effectiveActive === 'usage' && <UsageSettingsPanel />}
              {effectiveActive === 'appearance' && <AppearanceSettingsPanel />}
              {effectiveActive === 'notifications' && <NotificationsSettingsPanel />}
              {effectiveActive === 'autoreview' && <AutoReviewSettingsPanel />}
              {effectiveActive === 'vault' && (
                <div
                  data-testid="settings-panel-vault"
                  data-setting-item-id="vault.secrets"
                  className="p-4 rounded-[18px] bg-[var(--rok-bg-card)] border border-[var(--rok-border)]"
                >
                  <VaultSecretsPanel />
                </div>
              )}
              {effectiveActive === 'plugins' && <PluginsSettingsPanel />}
              {effectiveActive === 'connectors' && <ConnectorsSettingsPanel />}
              {effectiveActive === 'mcp-bridge' && <McpBridgeSettingsPanel />}
              {effectiveActive === 'computer-control' && <NativeComputerControlSettingsPanel />}
              {effectiveActive === 'suggestions' && <SuggestionsSettingsPanel />}
              {effectiveActive === 'proactive' && <ProactiveSettingsPanel />}
              {effectiveActive === 'computers' && <ComputersSettingsPanel />}
              {effectiveActive === 'memory' && <MemorySettingsPanel />}
              {effectiveActive === 'migrate' && <MigrateSettingsPanel />}
              {effectiveActive === 'diagnostics' && <DiagnosticsSettingsPanel />}
              {(effectiveActive === 'updates' || effectiveActive === 'about') && <UpdatesAboutSettingsPanel />}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
