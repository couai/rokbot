import { app, BrowserWindow, Menu, nativeImage, Tray, type MenuItemConstructorOptions } from 'electron';
import path from 'node:path';
import type { DesktopMenuCommand } from '../shared/desktop-bridge.js';
import { tMain, type DesktopLang } from './i18n.js';

export type TrayStatus = 'connected' | 'updating' | 'attention';

export interface TrayAttentionBot {
  id: string;
  name: string;
  label: string;
}

export type TrayLanguage = DesktopLang | 'zh';

export interface TrayStateSnapshot {
  status: TrayStatus;
  detail?: string;
  updateAvailable?: boolean;
  updateReadyToInstall?: boolean;
  badgeCount?: number;
  attentionBots?: TrayAttentionBot[];
  language?: TrayLanguage;
  isAdmin?: boolean;
  desktopMountVisible?: boolean;
  spotlightShortcut?: string;
  cuaEmergencyStopShortcut?: string;
}

export interface TrackedTrayAgent {
  id: string;
  name: string;
  hasUnread?: boolean;
  unreadCount?: number;
  pendingApproval?: boolean;
  pendingAction?: unknown;
  awaitingUserResponse?: boolean;
  isHiddenFromSidebar?: boolean;
  updatedAt?: string | number;
  updatedAtMs?: number;
}

export function toTrackedTrayAgent(raw: unknown): TrackedTrayAgent | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.id !== 'string' || !obj.id) return null;
  const updatedAtMs =
    typeof obj.updatedAtMs === 'number'
      ? obj.updatedAtMs
      : typeof obj.updatedAt === 'number' || typeof obj.updatedAt === 'string'
        ? obj.updatedAt
        : undefined;
  return {
    id: obj.id,
    name: typeof obj.name === 'string' && obj.name ? obj.name : obj.id,
    hasUnread: Boolean(obj.hasUnread),
    unreadCount: typeof obj.unreadCount === 'number' ? obj.unreadCount : 0,
    pendingApproval: Boolean(obj.pendingAction || obj.awaitingUserResponse || obj.pendingApproval),
    isHiddenFromSidebar: Boolean(obj.isHiddenFromSidebar),
    updatedAt: updatedAtMs,
  };
}

export function deriveTrayAttentionBots(
  agents: Iterable<TrackedTrayAgent>,
  max = 3,
  language: TrayLanguage = 'en',
): TrayAttentionBot[] {
  const candidates: Array<{
    bot: TrayAttentionBot;
    pending: number;
    unread: number;
    updatedMs: number;
  }> = [];
  for (const a of agents) {
    if (!a || !a.id || a.isHiddenFromSidebar) continue;
    const pending = a.pendingApproval || a.pendingAction || a.awaitingUserResponse ? 1 : 0;
    const unread = typeof a.unreadCount === 'number' && a.unreadCount > 0 ? Math.floor(a.unreadCount) : a.hasUnread ? 1 : 0;
    if (!pending && unread <= 0) continue;
    const rawUpdated = a.updatedAtMs !== undefined ? a.updatedAtMs : a.updatedAt;
    const updatedMs =
      typeof rawUpdated === 'number'
        ? rawUpdated
        : typeof rawUpdated === 'string'
          ? Date.parse(rawUpdated) || 0
          : 0;
    const label = pending
      ? tMain('待审批', 'Approval', language)
      : unread > 1
        ? tMain(`${unread} 条未读`, `${unread} unread`, language)
        : tMain('未读', 'Unread', language);
    candidates.push({
      bot: { id: a.id, name: a.name || a.id, label },
      pending,
      unread,
      updatedMs,
    });
  }
  candidates.sort((x, y) => {
    if (y.pending !== x.pending) return y.pending - x.pending;
    if (y.unread !== x.unread) return y.unread - x.unread;
    return y.updatedMs - x.updatedMs;
  });
  return candidates.slice(0, Math.max(0, max)).map((c) => c.bot);
}

export class TrayBadgeCoordinator {
  private rendererCount: number | null = null;
  private sseAgentCount = 0;
  private sseActivityCount = 0;
  private sseNotifCount = 0;
  private lastSource: 'renderer' | 'sse' | null = null;

  private static normalize(n: number): number {
    return Number.isFinite(n) ? Math.max(0, Math.floor(n)) : 0;
  }

  setFromRenderer(count: number): number {
    const safe = TrayBadgeCoordinator.normalize(count);
    this.rendererCount = safe;
    this.lastSource = 'renderer';
    this.sseAgentCount = Math.min(this.sseAgentCount, safe);
    this.sseActivityCount = Math.min(this.sseActivityCount, safe);
    this.sseNotifCount = Math.min(this.sseNotifCount, safe);
    return this.getEffectiveBadgeCount();
  }

  setFromSseAgents(attentionCount: number): number {
    this.sseAgentCount = TrayBadgeCoordinator.normalize(attentionCount);
    this.lastSource = 'sse';
    return this.getEffectiveBadgeCount();
  }

  setFromSseActivity(unreadCount: number): number {
    this.sseActivityCount = TrayBadgeCoordinator.normalize(unreadCount);
    this.lastSource = 'sse';
    return this.getEffectiveBadgeCount();
  }

  bumpFromSseNotification(): number {
    this.sseNotifCount += 1;
    this.lastSource = 'sse';
    return this.getEffectiveBadgeCount();
  }

  clearFromSseNotificationsRead(): number {
    this.sseNotifCount = 0;
    this.lastSource = 'sse';
    return this.getEffectiveBadgeCount();
  }

  reset(): number {
    this.rendererCount = null;
    this.sseAgentCount = 0;
    this.sseActivityCount = 0;
    this.sseNotifCount = 0;
    this.lastSource = null;
    return 0;
  }

  getEffectiveBadgeCount(): number {
    const sseTotal = Math.max(this.sseAgentCount, this.sseActivityCount, this.sseNotifCount);
    if (this.rendererCount === null) return sseTotal;
    if (this.lastSource === 'renderer') return this.rendererCount;
    return Math.max(this.rendererCount, sseTotal);
  }
}

export interface TrayAndMenuDeps {
  iconPath: string;
  attentionIconPath?: string;
  updatingIconPath?: string;
  onShowWindow: () => void;
  onToggleSpotlight?: () => void;
  onToggleDesktopMount?: () => void;
  onOpenWorkbenchPopout?: (tabId: string, title?: string) => void;
  onCheckForUpdates?: () => void;
  onMenuCommand: (cmd: DesktopMenuCommand) => void;
  onOpenAgent?: (agentId: string) => void;
  onOpenHostAdmin?: () => void;
  onCuaEmergencyStop?: () => void;
  onQuit: () => void;
}

export interface TrayController {
  readonly tray: Tray;
  getState(): TrayStateSnapshot;
  setStatus(status: TrayStatus, detail?: string): void;
  updateState(patch: Partial<TrayStateSnapshot>): void;
  destroy(): void;
}

export function formatTrayStatusLabel(state: TrayStateSnapshot): string {
  const lang = state.language ?? 'en';
  const base =
    state.status === 'updating'
      ? tMain('状态：正在更新…', 'Status: Updating…', lang)
      : state.status === 'attention'
        ? tMain('状态：有待处理事项', 'Status: Attention Needed', lang)
        : tMain('状态：已连接', 'Status: Connected', lang);
  return state.detail ? `${base} (${state.detail})` : base;
}

export function formatTrayTooltip(state: TrayStateSnapshot): string {
  const lang = state.language ?? 'en';
  const suffix =
    state.status === 'updating'
      ? tMain('正在更新…', 'Updating…', lang)
      : state.status === 'attention'
        ? tMain('有待处理事项', 'Attention Needed', lang)
        : tMain('已连接', 'Connected', lang);
  return state.detail ? `RokBot — ${suffix} (${state.detail})` : `RokBot — ${suffix}`;
}

export function resolveMenuShortcutAccelerators(shortcuts?: {
  spotlightShortcut?: string;
  cuaEmergencyStopShortcut?: string;
}): { spotlightAccelerator: string; cuaEmergencyStopAccelerator: string } {
  const spotlightAccelerator =
    shortcuts?.spotlightShortcut === undefined
      ? process.platform === 'linux'
        ? 'Control+Alt+Space'
        : 'Alt+Space'
      : shortcuts.spotlightShortcut.trim();
  const cuaEmergencyStopAccelerator =
    shortcuts?.cuaEmergencyStopShortcut === undefined
      ? 'CmdOrCtrl+Shift+.'
      : shortcuts.cuaEmergencyStopShortcut.trim();
  return { spotlightAccelerator, cuaEmergencyStopAccelerator };
}

export function buildTrayMenuTemplate(
  state: TrayStateSnapshot,
  deps: Pick<
    TrayAndMenuDeps,
    | 'onShowWindow'
    | 'onToggleSpotlight'
    | 'onToggleDesktopMount'
    | 'onOpenWorkbenchPopout'
    | 'onCheckForUpdates'
    | 'onMenuCommand'
    | 'onOpenAgent'
    | 'onOpenHostAdmin'
    | 'onCuaEmergencyStop'
    | 'onQuit'
  >,
): MenuItemConstructorOptions[] {
  const lang = state.language ?? 'en';
  const updateLabel = state.updateReadyToInstall
    ? tMain('重启以安装更新', 'Restart to Install Update', lang)
    : state.updateAvailable
      ? tMain('下载可用更新…', 'Download Available Update…', lang)
      : tMain('检查更新…', 'Check for Updates…', lang);
  const attentionBots = (state.attentionBots ?? []).slice(0, 3);
  const { spotlightAccelerator, cuaEmergencyStopAccelerator } = resolveMenuShortcutAccelerators(state);

  return [
    { label: formatTrayStatusLabel(state), enabled: false },
    { type: 'separator' },
    ...(attentionBots.length > 0
      ? [
          { label: tMain('待处理', 'Needs Attention', lang), enabled: false } as MenuItemConstructorOptions,
          ...attentionBots.map((bot) => ({
            label: bot.label ? `${bot.name} — ${bot.label}` : bot.name,
            click: () => {
              deps.onShowWindow();
              deps.onOpenAgent?.(bot.id);
            },
          })),
          { type: 'separator' as const },
        ]
      : []),
    { label: tMain('显示主窗口', 'Show Main Window', lang), click: () => deps.onShowWindow() },
    {
      label: tMain('全局快问', 'Quick Ask', lang),
      ...(spotlightAccelerator ? { accelerator: spotlightAccelerator } : {}),
      click: () => deps.onToggleSpotlight?.(),
    },
    ...(deps.onOpenWorkbenchPopout
      ? [
          {
            label: tMain('悬浮窗：编码工作台', 'Floating: Coding Workbench', lang),
            click: () => deps.onOpenWorkbenchPopout?.('coding-workbench', 'Coding Workbench'),
          } as MenuItemConstructorOptions,
          {
            label: tMain('悬浮窗：Antigravity 远程', 'Floating: Antigravity Remote', lang),
            click: () => deps.onOpenWorkbenchPopout?.('agy-remote', 'Antigravity Remote'),
          } as MenuItemConstructorOptions,
        ]
      : []),
    ...(deps.onToggleDesktopMount
      ? [
          {
            label: state.desktopMountVisible
              ? tMain('从桌面隐藏 Bot', 'Hide Bot from Desktop', lang)
              : tMain('在桌面上显示 Bot', 'Show Bot on Desktop', lang),
            type: 'checkbox' as const,
            checked: Boolean(state.desktopMountVisible),
            click: () => deps.onToggleDesktopMount?.(),
          } as MenuItemConstructorOptions,
        ]
      : []),
    {
      label: tMain('新建对话', 'New Chat', lang),
      click: () => {
        deps.onShowWindow();
        deps.onMenuCommand('new-bot');
      },
    },
    {
      label: tMain('新建群聊', 'New Group', lang),
      click: () => {
        deps.onShowWindow();
        deps.onMenuCommand('new-group');
      },
    },
    { type: 'separator' },
    {
      label: updateLabel,
      click: () => deps.onCheckForUpdates?.(),
    },
    {
      label: tMain('设置…', 'Settings…', lang),
      click: () => {
        deps.onShowWindow();
        deps.onMenuCommand('settings');
      },
    },
    ...(state.isAdmin === true
      ? [
          {
            label: tMain('打开 Host 管理后台', 'Open Host Admin Console', lang),
            click: () => {
              if (deps.onOpenHostAdmin) deps.onOpenHostAdmin();
              else deps.onMenuCommand('open-host-admin');
            },
          } as MenuItemConstructorOptions,
        ]
      : []),
    { type: 'separator' },
    {
      label: tMain('CUA 紧急停止', 'CUA Emergency Stop', lang),
      ...(cuaEmergencyStopAccelerator ? { accelerator: cuaEmergencyStopAccelerator } : {}),
      click: () => {
        if (deps.onCuaEmergencyStop) deps.onCuaEmergencyStop();
        else deps.onMenuCommand('cua-emergency-stop');
      },
    },
    { type: 'separator' },
    { label: tMain('退出 RokBot', 'Quit RokBot', lang), click: () => deps.onQuit() },
  ];
}

function loadTrayImage(iconPath: string | undefined): Electron.NativeImage {
  if (!iconPath) return nativeImage.createEmpty();
  let img = nativeImage.createFromPath(iconPath);
  if (img.isEmpty()) {
    return nativeImage.createEmpty();
  }
  if (process.platform === 'darwin') {
    img = img.resize({ width: 18, height: 18 });
    if (iconPath.includes('Template')) {
      img.setTemplateImage(true);
    }
  }
  return img;
}

export function createTrayController(deps: TrayAndMenuDeps): TrayController {
  const baseImg = loadTrayImage(deps.iconPath);
  const attentionImg = deps.attentionIconPath ? loadTrayImage(deps.attentionIconPath) : baseImg;
  const updatingImg = deps.updatingIconPath ? loadTrayImage(deps.updatingIconPath) : baseImg;

  let state: TrayStateSnapshot = { status: 'connected' };
  let lastStateSignature = '';

  const tray = new Tray(baseImg);

  const computeSignature = (s: TrayStateSnapshot): string => {
    const bots = s.attentionBots
      ? s.attentionBots.map((b) => `${b.id}:${b.label}`).join('|')
      : '';
    return [
      s.status,
      s.detail ?? '',
      s.updateAvailable ? '1' : '0',
      s.updateReadyToInstall ? '1' : '0',
      String(s.badgeCount ?? 0),
      s.language ?? '',
      s.isAdmin ? '1' : '0',
      s.desktopMountVisible ? '1' : '0',
      s.spotlightShortcut ?? '',
      s.cuaEmergencyStopShortcut ?? '',
      bots,
    ].join('\x1f');
  };

  const applyState = () => {
    const nextSig = computeSignature(state);
    if (nextSig === lastStateSignature) return;
    lastStateSignature = nextSig;
    tray.setToolTip(formatTrayTooltip(state));
    const nextImg =
      state.status === 'attention' && !attentionImg.isEmpty()
        ? attentionImg
        : state.status === 'updating' && !updatingImg.isEmpty()
          ? updatingImg
          : baseImg;
    if (!nextImg.isEmpty()) {
      tray.setImage(nextImg);
    }
    if (process.platform === 'darwin') {
      const badge = state.badgeCount && state.badgeCount > 0 ? String(state.badgeCount > 99 ? '99+' : state.badgeCount) : '';
      tray.setTitle(badge ? ` ${badge}` : '');
    }
    tray.setContextMenu(Menu.buildFromTemplate(buildTrayMenuTemplate(state, deps)));
  };

  applyState();
  tray.on('click', () => deps.onShowWindow());
  tray.on('double-click', () => deps.onShowWindow());

  return {
    tray,
    getState: () => ({ ...state }),
    setStatus(status, detail) {
      state = { ...state, status, detail };
      applyState();
    },
    updateState(patch) {
      state = { ...state, ...patch };
      applyState();
    },
    destroy() {
      if (!tray.isDestroyed()) {
        tray.destroy();
      }
    },
  };
}

export interface DockMenuDeps {
  onShowWindow: () => void;
  onToggleSpotlight?: () => void;
  onMenuCommand: (cmd: DesktopMenuCommand) => void;
  onOpenAgent?: (agentId: string) => void;
  onOpenHostAdmin?: () => void;
  attentionBots?: TrayAttentionBot[];
  language?: TrayLanguage;
  isAdmin?: boolean;
}

export function buildDockMenuTemplate(deps: DockMenuDeps): MenuItemConstructorOptions[] {
  const lang = deps.language ?? 'en';
  const attentionBots = (deps.attentionBots ?? []).slice(0, 3);
  return [
    ...(attentionBots.length > 0
      ? [
          { label: tMain('待关注', 'Needs Attention', lang), enabled: false } as MenuItemConstructorOptions,
          ...attentionBots.map((bot) => ({
            label: bot.label ? `${bot.name} — ${bot.label}` : bot.name,
            click: () => {
              deps.onShowWindow();
              deps.onOpenAgent?.(bot.id);
            },
          })),
          { type: 'separator' as const },
        ]
      : []),
    {
      label: tMain('新建 Bot', 'New Bot', lang),
      click: () => {
        deps.onShowWindow();
        deps.onMenuCommand('new-bot');
      },
    },
    {
      label: tMain('新建群聊', 'New Group', lang),
      click: () => {
        deps.onShowWindow();
        deps.onMenuCommand('new-group');
      },
    },
    {
      label: tMain('全局快问', 'Quick Ask', lang),
      click: () => deps.onToggleSpotlight?.(),
    },
    { type: 'separator' },
    {
      label: tMain('设置…', 'Settings…', lang),
      click: () => {
        deps.onShowWindow();
        deps.onMenuCommand('settings');
      },
    },
    ...(deps.isAdmin === true
      ? [
          {
            label: tMain('打开 Host 管理台', 'Open Host Admin Console', lang),
            click: () => {
              if (deps.onOpenHostAdmin) deps.onOpenHostAdmin();
              else deps.onMenuCommand('open-host-admin');
            },
          } as MenuItemConstructorOptions,
        ]
      : []),
  ];
}

export function installApplicationMenu(
  onMenuCommand: (cmd: DesktopMenuCommand) => void,
  onQuit: () => void,
  onCuaEmergencyStop?: () => void,
  onOpenHostAdmin?: () => void,
  onToggleSpotlight?: () => void,
  onCheckForUpdates?: () => void,
  language: TrayLanguage = 'en',
  isAdmin = false,
  shortcuts?: {
    spotlightShortcut?: string;
    cuaEmergencyStopShortcut?: string;
  },
): void {
  const isMac = process.platform === 'darwin';
  const lang = language;
  const { spotlightAccelerator, cuaEmergencyStopAccelerator } = resolveMenuShortcutAccelerators(shortcuts);
  const send = (cmd: DesktopMenuCommand) => () => {
    const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
    if (win) {
      if (win.isMinimized()) win.restore();
      win.show();
    }
    onMenuCommand(cmd);
  };

  const template: MenuItemConstructorOptions[] = [
    ...(isMac
      ? [
          {
            label: app.name,
            submenu: [
              { role: 'about' as const, label: tMain('关于 RokBot', 'About RokBot', lang) },
              {
                label: tMain('检查更新…', 'Check for Updates…', lang),
                click: () => onCheckForUpdates?.(),
              },
              { type: 'separator' as const },
              { label: tMain('设置…', 'Settings…', lang), accelerator: 'CmdOrCtrl+,', click: send('settings') },
              ...(isAdmin
                ? [
                    {
                      label: tMain('打开 Host 管理台', 'Open Host Admin Console', lang),
                      click: () => {
                        if (onOpenHostAdmin) onOpenHostAdmin();
                        else onMenuCommand('open-host-admin');
                      },
                    } as MenuItemConstructorOptions,
                  ]
                : []),
              { type: 'separator' as const },
              { role: 'hide' as const, label: tMain('隐藏 RokBot', 'Hide RokBot', lang) },
              { role: 'hideOthers' as const, label: tMain('隐藏其他', 'Hide Others', lang) },
              { role: 'unhide' as const, label: tMain('全部显示', 'Show All', lang) },
              { type: 'separator' as const },
              { label: tMain('退出 RokBot', 'Quit RokBot', lang), accelerator: 'CmdOrCtrl+Q', click: onQuit },
            ],
          },
        ]
      : []),
    {
      label: tMain('文件', 'File', lang),
      submenu: [
        { label: tMain('新建 Bot', 'New Bot', lang), accelerator: 'CmdOrCtrl+N', click: send('new-bot') },
        { label: tMain('新建群聊', 'New Group', lang), accelerator: 'CmdOrCtrl+Shift+N', click: send('new-group') },
        ...(!isMac
          ? [
              { type: 'separator' as const },
              { label: tMain('检查更新…', 'Check for Updates…', lang), click: () => onCheckForUpdates?.() },
              { label: tMain('设置…', 'Settings…', lang), accelerator: 'CmdOrCtrl+,', click: send('settings') },
              ...(isAdmin
                ? [
                    {
                      label: tMain('打开 Host 管理台', 'Open Host Admin Console', lang),
                      click: () => {
                        if (onOpenHostAdmin) onOpenHostAdmin();
                        else onMenuCommand('open-host-admin');
                      },
                    } as MenuItemConstructorOptions,
                  ]
                : []),
              { label: tMain('退出', 'Quit', lang), accelerator: 'CmdOrCtrl+Q', click: onQuit },
            ]
          : []),
      ],
    },
    {
      label: tMain('编辑', 'Edit', lang),
      submenu: [
        { role: 'undo', label: tMain('撤销', 'Undo', lang) },
        { role: 'redo', label: tMain('重做', 'Redo', lang) },
        { type: 'separator' },
        { role: 'cut', label: tMain('剪切', 'Cut', lang) },
        { role: 'copy', label: tMain('拷贝', 'Copy', lang) },
        { role: 'paste', label: tMain('粘贴', 'Paste', lang) },
        { role: 'selectAll', label: tMain('全选', 'Select All', lang) },
      ],
    },
    {
      label: tMain('显示', 'View', lang),
      submenu: [
        { label: tMain('搜索', 'Search', lang), accelerator: 'CmdOrCtrl+K', click: send('search') },
        {
          label: tMain('全局快问', 'Quick Ask', lang),
          ...(spotlightAccelerator ? { accelerator: spotlightAccelerator } : {}),
          click: () => onToggleSpotlight?.(),
        },
        { label: tMain('切换详情面板', 'Toggle Detail Panel', lang), accelerator: 'CmdOrCtrl+\\', click: send('toggle-right-panel') },
        { label: tMain('键盘快捷键', 'Keyboard Shortcuts', lang), accelerator: 'CmdOrCtrl+/', click: send('shortcuts') },
        { type: 'separator' },
        { role: 'resetZoom', label: tMain('实际大小', 'Actual Size', lang) },
        { role: 'zoomIn', label: tMain('放大', 'Zoom In', lang) },
        { role: 'zoomOut', label: tMain('缩小', 'Zoom Out', lang) },
        { type: 'separator' },
        { label: tMain('上一会话', 'Previous Conversation', lang), accelerator: 'CmdOrCtrl+[', click: send('prev-chat') },
        { label: tMain('下一会话', 'Next Conversation', lang), accelerator: 'CmdOrCtrl+]', click: send('next-chat') },
        { label: tMain('停止运行', 'Stop Run', lang), accelerator: 'CmdOrCtrl+.', click: send('stop-run') },
        {
          label: tMain('CUA 紧急停止', 'CUA Emergency Stop', lang),
          ...(cuaEmergencyStopAccelerator ? { accelerator: cuaEmergencyStopAccelerator } : {}),
          click: () => {
            if (onCuaEmergencyStop) onCuaEmergencyStop();
            else onMenuCommand('cua-emergency-stop');
          },
        },
        { type: 'separator' },
        { role: 'reload', label: tMain('重新加载', 'Reload', lang) },
        { role: 'toggleDevTools', label: tMain('切换开发者工具', 'Toggle Developer Tools', lang) },
        { role: 'togglefullscreen', label: tMain('进入/退出全屏', 'Toggle Full Screen', lang) },
      ],
    },
    {
      label: tMain('窗口', 'Window', lang),
      submenu: [
        { role: 'minimize', label: tMain('最小化', 'Minimize', lang) },
        { role: 'zoom', label: tMain('缩放', 'Zoom', lang) },
        { role: 'close', label: tMain('关闭', 'Close', lang) },
      ],
    },
  ];

  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

export function resolveIconAsset(assetsDir: string, filename: string): string {
  return path.join(assetsDir, 'logo', filename);
}
