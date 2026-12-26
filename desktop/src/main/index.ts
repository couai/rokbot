import {
  app,
  BrowserWindow,
  clipboard,
  desktopCapturer,
  dialog,
  globalShortcut,
  ipcMain,
  Menu,
  nativeImage,
  nativeTheme,
  Notification,
  powerMonitor,
  protocol,
  safeStorage,
  screen,
  session,
  shell,
  systemPreferences,
  type WebContents,
} from 'electron';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type {
  DesktopAppCommand,
  DesktopBootSnapshot,
  DesktopDeepLink,
  DesktopMenuCommand,
  DesktopNotificationPreferences,
  DesktopPlatform,
  DesktopSwipeDirection,
  DesktopUpdatePreferences,
  SoundName,
  WindowStateSnapshot,
} from '../shared/desktop-bridge.js';
import { IPC } from '../shared/ipc-channels.js';
import { serializeRpcFailure } from '../shared/ipc-envelope.js';
import { handleCanvasProtocolRequest, mimeTypeForPath } from './canvas-protocol.js';
import { pickAvailableBatchPath, sanitizeBatchFileName } from './batch-save.js';
import { probeCodexCli } from './codex-bridge.js';
import { CodingWorkbenchService } from './coding-workbench/index.js';
import { attachWebContentsContextMenu, showProgrammaticContextMenu } from './context-menu.js';
import { CredentialStore } from './credential-store.js';
import {
  CUA_PLUGIN_ID,
  createElectronPlatformAdapter,
  CuaDriver,
  CuaHostRelay,
  resolveDesktopLocalToolPermission,
  shouldSyncLocalToolPermissionFromSse,
  type HostLocalToolPermissionSettings,
} from './cua-driver.js';
import { findDeepLinkInArgv, parseDeepLink } from './deep-link.js';
import {
  DesktopRuntimeSettingsStore,
  readWindowsAutoStartRegistry,
  syncWindowsAutoStartRegistry,
} from './desktop-settings.js';
import { DesktopAgyRemoteService } from './agy-remote.js';
import { createClientDeviceId, HostBridge } from './host-bridge.js';
import { serveAttachmentViaRpcChunks } from './legacy-media-stream.js';
import { fetchDesktopLinkPreview } from './link-preview.js';
import {
  createSecureIpcRegistrar,
  IPC_ARG_SCHEMAS,
  isAllowedSubframeNavigation,
  type SenderValidationOptions,
} from './ipc-security.js';
import { executeLocalCommand } from './local-exec.js';
import { LocalPermissionStore } from './local-permissions.js';
import {
  NotificationDecider,
  NotificationPreferencesStore,
  playSoundNative,
  renderWindowsBadgeOverlayPng,
  type NotificationDecision,
} from './notifications.js';
import {
  normalizeCookieOrigin,
  PluginSessionCookieJar,
  rewritePluginSetCookieHeader,
  sanitizeDownloadFilename,
} from './plugin-session.js';
import { PluginHost } from './plugin-sdk.js';
import { CUSTOM_SOUND_EXTENSIONS, readAudioFileAsDataUrl, readSoundBase64 } from './sound-assets.js';
import { detectSetupWizardMode, runDesktopSetupWizard } from './setup-wizard.js';
import { StableLoopbackProxy } from './stable-loopback-proxy.js';
import { buildTrayStateSignature, StreamEventCoalescer } from './stream-coalescer.js';
import { getTailcatBinaryName, TailcatManager } from './tailcat.js';
import { ToastWindowManager } from './toast-window.js';
import {
  buildVncFallbackStyleInjectionCode,
  buildVncSubframeInjectionCode,
  isVncViewerFrameUrl,
  loadVncEmbedBridgeAssets,
} from './vnc-bridge.js';
import { normalizeDesktopLang, type DesktopLang } from './i18n.js';
import {
  buildDockMenuTemplate,
  createTrayController,
  deriveTrayAttentionBots,
  installApplicationMenu,
  resolveIconAsset,
  toTrackedTrayAgent,
  TrayBadgeCoordinator,
  type TrackedTrayAgent,
  type TrayAttentionBot,
  type TrayController,
} from './tray-menu.js';
import {
  UPDATE_CHECK_INTERVAL_MS,
  UpdaterController,
  applyStagedDesktopUpdate,
  consumePendingUpdateToast,
  extractLinuxRelaunchArgs,
} from './updater.js';
import {
  DiskAssetCache,
  isCacheableAssetUrl,
  isImmutableAttachmentStreamUrl,
  isImmutableVersionedAvatarUrl,
} from './asset-cache.js';
import { DiskMediaRangeCache } from './media-range-cache.js';
import {
  buildFramelessChromeOptions,
  buildPopoutWindowOptions,
  buildRendererAppUrl,
  buildSpotlightWindowOptions,
  getSurfaceBackgroundColor,
  getTitleBarOverlayOptions,
  WindowStateStore,
} from './window-state.js';

protocol.registerSchemesAsPrivileged([
  {
    scheme: 'rokbot-app',
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true },
  },
  {
    scheme: 'rokbot-host',
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true },
  },
  {
    scheme: 'rokbot-canvas',
    privileges: { standard: true, secure: true, supportFetchAPI: false, allowServiceWorkers: false },
  },
]);

const isHeadlessSmoke = process.env.ROKBOT_HEADLESS_SMOKE === '1' || process.argv.includes('--headless-smoke');

function desktopPlatform(): DesktopPlatform {
  if (process.platform === 'darwin') return 'darwin';
  if (process.platform === 'win32') return 'win32';
  return 'linux';
}

function resolveAssetsRoot(): string {
  const candidates = [
    path.join(app.getAppPath(), 'assets'),
    path.join(__dirname, '..', '..', 'assets'),
    path.join(__dirname, '..', '..', '..', 'packages', 'design-tokens', 'assets'),
  ];
  return process.env.ROKBOT_ASSETS_DIR || candidates[0]!;
}

async function resolveExistingDir(candidates: string[]): Promise<string | null> {
  for (const dir of candidates) {
    try {
      const st = await fs.stat(dir);
      if (st.isDirectory()) return dir;
    } catch {
      // try next
    }
  }
  return null;
}

async function resolveWebDistDir(): Promise<string> {
  if (process.env.ROKBOT_WEB_DIST?.trim()) {
    return path.resolve(process.env.ROKBOT_WEB_DIST.trim());
  }
  const found = await resolveExistingDir([
    path.join(app.getAppPath(), 'web-dist'),
    path.join(__dirname, '..', 'web-dist'),
    path.join(__dirname, '..', '..', '..', 'packages', 'web-ui', 'dist'),
    path.join(__dirname, '..', '..', 'stub-web'),
  ]);
  return found ?? path.join(__dirname, '..', '..', 'stub-web');
}

function isAllowedExternalUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' || u.protocol === 'http:';
  } catch {
    return false;
  }
}

function getActiveDisplayWorkArea() {
  try {
    const pt = screen.getCursorScreenPoint();
    return screen.getDisplayNearestPoint(pt).workArea;
  } catch {
    return screen.getPrimaryDisplay().workArea;
  }
}

function navigateWebContentsHistory(contents: WebContents, direction: 'back' | 'forward'): boolean {
  if (contents.isDestroyed()) return false;
  const navHist = (contents as unknown as {
    navigationHistory?: {
      canGoBack?: () => boolean;
      canGoForward?: () => boolean;
      goBack?: () => void;
      goForward?: () => void;
    };
  }).navigationHistory;

  if (direction === 'back') {
    if (navHist?.canGoBack?.()) {
      navHist.goBack?.();
      return true;
    }
    if (contents.canGoBack()) {
      contents.goBack();
      return true;
    }
    return false;
  }

  if (navHist?.canGoForward?.()) {
    navHist.goForward?.();
    return true;
  }
  if (contents.canGoForward()) {
    contents.goForward();
    return true;
  }
  return false;
}

async function main(): Promise<void> {
  app.setName('RokBot');
  if (process.platform === 'win32') {
    app.setAppUserModelId('com.cosfoc.rokbot.desktop');
  }

  // Embedded frameless 60fps Electron Orbital Setup & Uninstall Wizard (`--rokbot-setup` / `--rokbot-uninstall`).
  const setupMode = detectSetupWizardMode(process.argv);
  if (setupMode) {
    const tempSetupData = path.join(os.tmpdir(), `rokbot-setup-runtime-${process.pid}`);
    app.setPath('userData', tempSetupData);
    await app.whenReady();
    const setupAssetsDir =
      (await resolveExistingDir([
        process.env.ROKBOT_ASSETS_DIR ?? '',
        path.join(app.getAppPath(), 'assets'),
        path.join(__dirname, '..', '..', 'assets'),
        path.join(__dirname, '..', '..', '..', 'packages', 'design-tokens', 'assets'),
      ])) ?? resolveAssetsRoot();
    await runDesktopSetupWizard({
      mode: setupMode,
      argv: process.argv,
      assetsDir: setupAssetsDir,
      tempUserDataDir: tempSetupData,
    });
    return;
  }

  if (process.env.ROKBOT_USER_DATA_DIR?.trim()) {
    app.setPath('userData', path.resolve(process.env.ROKBOT_USER_DATA_DIR.trim()));
  } else {
    // Isolate cleanroom desktop state from old patched RokBot (`RokBot` / `RokBot Local`).
    app.setPath('userData', path.join(app.getPath('appData'), 'RokBotDesktop'));
  }

  // Read runtime preferences synchronously before app.whenReady() so hardware acceleration can be disabled cleanly.
  const preReadyUserDataDir = app.getPath('userData');
  const runtimeSettingsStore = new DesktopRuntimeSettingsStore(
    path.join(preReadyUserDataDir, 'desktop-settings.json'),
  );
  if (!runtimeSettingsStore.get().hardwareAccelerationEnabled) {
    app.disableHardwareAcceleration();
  }

  const gotLock = app.requestSingleInstanceLock();
  if (!gotLock) {
    app.quit();
    return;
  }

  app.setAsDefaultProtocolClient('rokbot-local');
  app.setAsDefaultProtocolClient('rokbot');

  let mainWindow: BrowserWindow | null = null;
  let spotlightWindow: BrowserWindow | null = null;
  const popoutWindows = new Map<string, BrowserWindow>();
  let trayController: TrayController | null = null;
  let isQuitting = false;
  let pendingDeepLink: DesktopDeepLink | null = null;
  let currentBadgeCount = 0;
  let currentAccountIsAdmin = false;
  let currentLanguage: DesktopLang =
    runtimeSettingsStore.getLanguage() ?? normalizeDesktopLang(app.getLocale());
  let currentViewingAgentId: string | null = null;
  let latestHostStreamOpen = true;
  let blurIdleTimer: ReturnType<typeof setTimeout> | null = null;
  let winFocusTopTimer: ReturnType<typeof setTimeout> | null = null;
  let winFocusRetryTimer: ReturnType<typeof setTimeout> | null = null;
  const clearWinFocusTimers = () => {
    if (winFocusTopTimer) {
      clearTimeout(winFocusTopTimer);
      winFocusTopTimer = null;
    }
    if (winFocusRetryTimer) {
      clearTimeout(winFocusRetryTimer);
      winFocusRetryTimer = null;
    }
  };
  const trayBadgeCoordinator = new TrayBadgeCoordinator();
  const trackedTrayAgents = new Map<string, TrackedTrayAgent>();
  let currentAttentionBots: TrayAttentionBot[] = [];
  let lastAppliedBadgeCount: number | null = null;
  let lastTraySignature = '';
  let lastDockMenuSignature = '';
  let cachedOpenAtLogin: boolean | null = null;
  const winBadgeImageCache = new Map<number, Electron.NativeImage | null>();

  const initialArgLink = findDeepLinkInArgv(process.argv);
  if (initialArgLink) {
    pendingDeepLink = parseDeepLink(initialArgLink);
  }

  const broadcastToAllRenderers = (channel: string, ...args: unknown[]) => {
    let targetAgentId: string | null = null;
    if (channel === IPC.HOST_STREAM_EVENT && args[0] && typeof args[0] === 'object') {
      const evt = (args[0] as { event?: { channel?: string; payload?: unknown } }).event;
      if (
        (evt?.channel === 'transcript' || evt?.channel === 'reasoning') &&
        evt.payload &&
        typeof evt.payload === 'object'
      ) {
        const aid = (evt.payload as { agentId?: unknown }).agentId;
        if (typeof aid === 'string' && aid) targetAgentId = aid;
      }
    }
    for (const win of BrowserWindow.getAllWindows()) {
      if (win.isDestroyed()) continue;
      if (channel === IPC.HOST_STREAM_EVENT) {
        if (win === spotlightWindow && !win.isVisible()) continue;
        if (targetAgentId) {
          let isOtherPopout = false;
          for (const [popAgentId, pw] of popoutWindows.entries()) {
            if (pw === win && popAgentId !== targetAgentId) {
              isOtherPopout = true;
              break;
            }
          }
          if (isOtherPopout) continue;
        }
      }
      win.webContents.send(channel, ...args);
    }
  };

  const streamEventCoalescer = new StreamEventCoalescer((envelope) => {
    broadcastToAllRenderers(IPC.HOST_STREAM_EVENT, envelope);
  }, 16);

  const getWindowStateSnapshot = (win: BrowserWindow | null): WindowStateSnapshot => ({
    isMaximized: win && !win.isDestroyed() ? win.isMaximized() : false,
    isFullscreen: win && !win.isDestroyed() ? win.isFullScreen() : false,
    isFocused: win && !win.isDestroyed() ? win.isFocused() : false,
    platform: desktopPlatform(),
  });

  const pushWindowState = (win: BrowserWindow | null) => {
    if (!win || win.isDestroyed()) return;
    win.webContents.send(IPC.WINDOW_STATE_CHANGED, getWindowStateSnapshot(win));
  };

  const showAndFocusMainWindow = () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    if (process.platform === 'win32') {
      clearWinFocusTimers();
      mainWindow.show();
      mainWindow.setAlwaysOnTop(true, 'screen-saver');
      mainWindow.moveTop();
      mainWindow.focus();
      mainWindow.webContents.focus();
      winFocusRetryTimer = setTimeout(() => {
        winFocusRetryTimer = null;
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.moveTop();
          mainWindow.focus();
          mainWindow.webContents.focus();
        }
      }, 40);
      winFocusRetryTimer.unref?.();
      winFocusTopTimer = setTimeout(() => {
        winFocusTopTimer = null;
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.setAlwaysOnTop(false);
        }
      }, 200);
      winFocusTopTimer.unref?.();
    } else if (process.platform === 'darwin') {
      app.show();
      app.focus({ steal: true });
      mainWindow.show();
      mainWindow.moveTop();
      mainWindow.focus();
      mainWindow.webContents.focus();
    } else {
      mainWindow.show();
      mainWindow.moveTop();
      mainWindow.focus();
      mainWindow.webContents.focus();
    }
  };

  const openDeepLinkInMainWindow = (link: DesktopDeepLink) => {
    showAndFocusMainWindow();
    if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isLoadingMainFrame()) {
      mainWindow.webContents.send(IPC.NAV_DEEP_LINK, link);
    } else {
      pendingDeepLink = link;
    }
  };

  app.on('open-url', (event, url) => {
    event.preventDefault();
    const parsed = parseDeepLink(url);
    if (!parsed) return;
    openDeepLinkInMainWindow(parsed);
  });

  app.on('second-instance', (_event, argv) => {
    const raw = findDeepLinkInArgv(argv);
    const parsed = raw ? parseDeepLink(raw) : null;
    if (parsed) {
      openDeepLinkInMainWindow(parsed);
    } else {
      showAndFocusMainWindow();
    }
  });

  const userDataDir = app.getPath('userData');
  const assetsDir =
    (await resolveExistingDir([
      process.env.ROKBOT_ASSETS_DIR ?? '',
      path.join(app.getAppPath(), 'assets'),
      path.join(__dirname, '..', '..', 'assets'),
      path.join(__dirname, '..', '..', '..', 'packages', 'design-tokens', 'assets'),
    ])) ?? resolveAssetsRoot();

  const soundsDir = path.join(assetsDir, 'sounds');
  // Fail-closed safeStorage credential store (no plaintext fallback in production).
  const credentialStore = new CredentialStore({
    filePath: path.join(userDataDir, 'accounts.json'),
    cipher: safeStorage,
  });
  await credentialStore.load();

  const localPermissions = new LocalPermissionStore({
    baseDir: path.join(userDataDir, 'local-exec'),
    defaultPermission: 'ask',
  });
  await localPermissions.load();

  const notificationPrefsStore = new NotificationPreferencesStore(path.join(userDataDir, 'notifications.json'));
  const initialNotifPrefs = await notificationPrefsStore.load();
  const notificationDecider = new NotificationDecider({
    prefs: initialNotifPrefs,
    isWindowFocusedFn: () =>
      Boolean(
        (mainWindow && !mainWindow.isDestroyed() && mainWindow.isFocused() && mainWindow.isVisible()) ||
          Array.from(popoutWindows.values()).some(
            (w) => !w.isDestroyed() && w.isVisible() && w.isFocused(),
          ),
      ),
  });

  const windowStateStore = new WindowStateStore(path.join(userDataDir, 'window-state.json'));
  const pluginHost = new PluginHost(path.join(userDataDir, 'plugins'));
  const clientDeviceId = createClientDeviceId(userDataDir);
  const unpackedAssetsDir = assetsDir.replace(/([\\/])app\.asar([\\/]|$)/i, '$1app.asar.unpacked$2');
  const tailcat = new TailcatManager({
    binaryPath: process.env.ROKBOT_TAILCAT_BIN,
    stateDir: path.join(userDataDir, 'tailcat'),
    enabled: runtimeSettingsStore.getTailcatEnabled(),
    extraCandidatePaths: [
      path.join(unpackedAssetsDir, 'bin', getTailcatBinaryName()),
    ],
  });

  const activeNotifications = new Set<Notification>();
  const toastManager = new ToastWindowManager({
    appIconPath: resolveIconAsset(assetsDir, 'rokbot-icon-128.png'),
  });
  toastManager.setLanguage(currentLanguage);

  const openAgentInMainWindow = (agentId: string, title?: string) => {
    openDeepLinkInMainWindow({
      kind: 'agent',
      agentId,
      ...(title ? { title } : {}),
    });
  };

  const readSoundPayloadForRenderer = async (soundName: SoundName): Promise<string> => {
    if (soundName === 'custom') {
      const customPath = notificationPrefsStore.getSync().customSoundPath;
      if (customPath) {
        const dataUrl = await readAudioFileAsDataUrl(customPath).catch(() => '');
        if (dataUrl) return dataUrl;
      }
      return readSoundBase64(soundsDir, 'ping-1-open-blip').catch(() => '');
    }
    return readSoundBase64(soundsDir, soundName).catch(() => '');
  };

  const resolveTrackedAgentIdByTitle = (title: string): string | undefined => {
    const normTitle = title.trim().toLowerCase();
    if (!normTitle) return undefined;
    const sepChars = new Set([' ', '·', ':', '：', '-', '—']);
    let bestId: string | undefined;
    let bestLen = 0;
    for (const a of trackedTrayAgents.values()) {
      const n = (a.name || '').trim().toLowerCase();
      if (!n) continue;
      if (normTitle === n) return a.id;
      if (n.length > bestLen && normTitle.startsWith(n) && normTitle.length > n.length) {
        if (sepChars.has(normTitle[n.length]!)) {
          bestId = a.id;
          bestLen = n.length;
        }
      }
    }
    return bestId;
  };

  const dispatchNativeNotification = async (decision: NotificationDecision): Promise<void> => {
    const openDecisionTarget = () => {
      const parsedLink = decision.deepLink ? parseDeepLink(decision.deepLink) : null;
      if (parsedLink?.kind === 'plugin') {
        openDeepLinkInMainWindow(parsedLink);
        if (decision.title.trim()) toastManager.dismissByTitle(decision.title.trim());
        return;
      }
      if (decision.agentId?.toLowerCase() === 'agy-remote') {
        openDeepLinkInMainWindow({
          kind: 'plugin',
          pluginId: 'agy-remote',
          tabId: 'agy-remote',
          query: {},
        });
        if (decision.title.trim()) toastManager.dismissByTitle(decision.title.trim());
        return;
      }
      let targetAgentId =
        decision.agentId && decision.agentId.toLowerCase() !== 'system'
          ? decision.agentId
          : undefined;
      if (!targetAgentId && parsedLink?.kind === 'agent' && parsedLink.agentId.toLowerCase() !== 'system') {
        targetAgentId = parsedLink.agentId;
      }
      if (!targetAgentId) {
        targetAgentId =
          notificationDecider.resolveAgentIdByName(decision.title) ??
          resolveTrackedAgentIdByTitle(decision.title);
      }

      const trimmedTitle = decision.title.trim();
      const lowerTitle = trimmedTitle.toLowerCase();
      const isGenericTitle =
        !trimmedTitle ||
        lowerTitle === 'rokbot' ||
        lowerTitle === 'rokbot test notification' ||
        lowerTitle === 'rokbot 测试通知' ||
        lowerTitle === 'rokbot 通知测试';

      // CRITICAL: focus & navigate mainWindow FIRST while the clicked toast still owns foreground rights.
      if (targetAgentId) {
        openAgentInMainWindow(targetAgentId, trimmedTitle || undefined);
      } else if (parsedLink && !(parsedLink.kind === 'agent' && parsedLink.agentId.toLowerCase() === 'system')) {
        openDeepLinkInMainWindow(parsedLink);
      } else if (!isGenericTitle) {
        openAgentInMainWindow('', trimmedTitle);
      } else {
        showAndFocusMainWindow();
      }

      if (targetAgentId) {
        const tracked = trackedTrayAgents.get(targetAgentId);
        if (tracked) {
          tracked.hasUnread = false;
          tracked.unreadCount = 0;
        }
        toastManager.dismissByAgent(targetAgentId);
        syncTrackedAgentAttention();
      } else if (trimmedTitle) {
        toastManager.dismissByTitle(trimmedTitle);
      }
    };

    let shownCustomToast = false;
    if (!isHeadlessSmoke) {
      try {
        toastManager.show({
          id: decision.messageId || (decision.agentId ? `${decision.agentId}-${decision.kind}-${Date.now()}` : undefined),
          title: decision.title,
          body: decision.body,
          agentId: decision.agentId,
          appIconPath: resolveIconAsset(assetsDir, 'rokbot-icon-128.png'),
          onClick: openDecisionTarget,
        });
        shownCustomToast = true;
      } catch {
        shownCustomToast = false;
      }
    }

    if (!shownCustomToast && Notification.isSupported()) {
      const icon = nativeImage.createFromPath(resolveIconAsset(assetsDir, 'rokbot-icon-128.png'));
      const notif = new Notification({
        title: decision.title,
        body: decision.body,
        silent: true,
        urgency: decision.urgency,
        icon: icon.isEmpty() ? undefined : icon,
      });
      activeNotifications.add(notif);
      const releaseNotif = () => {
        activeNotifications.delete(notif);
      };
      notif.on('close', releaseNotif);
      notif.on('failed', releaseNotif);
      notif.on('click', () => {
        releaseNotif();
        openDecisionTarget();
      });
      notif.show();
    }
    if (decision.playSound) {
      const customPath = notificationPrefsStore.getSync().customSoundPath;
      const playedNative = await playSoundNative(
        soundsDir,
        decision.sound,
        desktopPlatform(),
        undefined,
        customPath,
      ).catch(() => false);
      if (!playedNative && mainWindow && !mainWindow.isDestroyed()) {
        const payload = await readSoundPayloadForRenderer(decision.sound);
        if (payload) {
          mainWindow.webContents.send(IPC.NOTIFY_SOUND_RENDERER_PLAY, payload);
        }
      }
    }
  };

  let cuaDriverRef: CuaDriver | null = null;
  let cuaRelayRef: CuaHostRelay | null = null;
  let agyRemoteServiceRef: DesktopAgyRemoteService | null = null;
  let updaterRef: UpdaterController | null = null;

  let dockMenuSyncedRef: (() => void) | null = null;

  const syncTrayStatus = () => {
    if (!trayController) return;
    const updState = updaterRef?.getState();
    const cuaStopped = cuaDriverRef?.isEmergencyStopped() ?? false;
    const isUpdating = updState?.status === 'checking' || updState?.status === 'downloading';
    const needsAttention =
      cuaStopped ||
      currentBadgeCount > 0 ||
      currentAttentionBots.length > 0 ||
      updState?.status === 'available' ||
      updState?.status === 'downloaded' ||
      updState?.status === 'error' ||
      !latestHostStreamOpen;

    const isZh = currentLanguage === 'zh-CN';
    const status: 'updating' | 'attention' | 'connected' = isUpdating
      ? 'updating'
      : needsAttention
        ? 'attention'
        : 'connected';
    let detail: string | undefined;
    if (updState?.status === 'downloading') detail = isZh ? '正在下载更新' : 'Downloading update';
    else if (updState?.status === 'downloaded')
      detail = isZh ? `更新已就绪 v${updState.latestVersion ?? ''}`.trim() : `Ready: v${updState.latestVersion ?? ''}`.trim();
    else if (updState?.status === 'available')
      detail = isZh ? `发现新版本 v${updState.latestVersion ?? ''}`.trim() : `Update v${updState.latestVersion ?? ''}`.trim();
    else if (cuaStopped) detail = isZh ? 'CUA 已急停' : 'CUA Halted';
    else if (!latestHostStreamOpen) detail = isZh ? '重新连接中' : 'Reconnecting';
    else if (currentAttentionBots.length > 0)
      detail = isZh ? `${currentAttentionBots.length} 个待处理` : `${currentAttentionBots.length} active`;

    const showBadge = notificationPrefsStore.getSync().showBadge !== false;
    const trayPatch = {
      status,
      detail,
      updateAvailable: Boolean(updState?.available),
      updateReadyToInstall: updState?.status === 'downloaded',
      badgeCount: showBadge ? currentBadgeCount : 0,
      attentionBots: currentAttentionBots,
      language: currentLanguage,
      isAdmin: currentAccountIsAdmin,
    };
    const nextSig = buildTrayStateSignature(trayPatch);
    if (nextSig === lastTraySignature) return;
    lastTraySignature = nextSig;
    trayController.updateState(trayPatch);
    dockMenuSyncedRef?.();
  };

  const syncTrackedAgentAttention = () => {
    currentAttentionBots = deriveTrayAttentionBots(trackedTrayAgents.values(), 3, currentLanguage);
    let totalUnread = 0;
    for (const a of trackedTrayAgents.values()) {
      if (a.isHiddenFromSidebar) continue;
      if (typeof a.unreadCount === 'number' && a.unreadCount > 0) {
        totalUnread += Math.floor(a.unreadCount);
      } else if (a.hasUnread || a.pendingApproval) {
        totalUnread += 1;
      }
    }
    applyBadgeCount(trayBadgeCoordinator.setFromSseAgents(totalUnread));
  };

  const resetAccountTrayState = () => {
    notificationDecider.resetAccountState();
    trayBadgeCoordinator.reset();
    trackedTrayAgents.clear();
    currentAttentionBots = [];
    applyBadgeCount(0);
  };

  let hostSettingsPermSyncSeq = 0;

  const pluginCookieJar = new PluginSessionCookieJar({
    filePath: path.join(userDataDir, 'plugin-session-cookies.json'),
  });
  pluginCookieJar.loadSync();

  const recentDownloadedPaths = new Set<string>();
  const recordDownloadedPath = (rawPath: string) => {
    const abs = path.resolve(rawPath);
    if (recentDownloadedPaths.has(abs)) recentDownloadedPaths.delete(abs);
    recentDownloadedPaths.add(abs);
    while (recentDownloadedPaths.size > 200) {
      const oldest = recentDownloadedPaths.values().next().value;
      if (oldest === undefined) break;
      recentDownloadedPaths.delete(oldest);
    }
  };

  const isLocalAgyUrl = (rawUrl: string): boolean => {
    const proxyUrl = agyRemoteServiceRef?.getStatus().proxyUrl;
    if (!proxyUrl) return false;
    const reqOrigin = normalizeCookieOrigin(rawUrl);
    const proxyOrigin = normalizeCookieOrigin(proxyUrl);
    return Boolean(reqOrigin && proxyOrigin && reqOrigin === proxyOrigin);
  };

  const stablePluginProxy = new StableLoopbackProxy({
    preferredPort: 18996,
    resolveUpstream: async () => {
      const directTailcat = tailcat.getLocalBaseUrl();
      if (directTailcat) return directTailcat;
      if (tailcat.getStatus().state === 'starting') {
        const deadline = Date.now() + 3_000;
        while (Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 100));
          const ready = tailcat.getLocalBaseUrl();
          if (ready) return ready;
          if (tailcat.getStatus().state !== 'starting') break;
        }
      }
      const acc = await credentialStore.getActiveAccount().catch(() => null);
      if (!acc) return null;
      const candidates = [acc.publicServer, acc.gatewayUrl].filter((v): v is string => Boolean(v));
      for (const raw of candidates) {
        try {
          const u = new URL(raw);
          const h = u.hostname.toLowerCase();
          if (h !== '127.0.0.1' && h !== 'localhost' && h !== '::1' && h !== '[::1]') {
            return raw.replace(/\/+$/, '');
          }
        } catch {
          // ignore
        }
      }
      return acc.gatewayUrl ? acc.gatewayUrl.replace(/\/+$/, '') : null;
    },
  });

  const clearStableProxyCookies = async () => {
    const stableUrl = stablePluginProxy.url;
    if (!stableUrl) return;
    pluginCookieJar.clearOrigin(stableUrl);
    await session.defaultSession
      .clearStorageData({ origin: stableUrl, storages: ['cookies'] })
      .catch(() => undefined);
  };

  const hostBridge = new HostBridge({
    store: credentialStore,
    platform: desktopPlatform(),
    clientDeviceId,
    clientVersion: app.getVersion(),
    getTailcatBaseUrl: () => tailcat.getLocalBaseUrl(),
    getTailcatStatus: () => tailcat.getStatus(),
    getLocalAgyProxy: () => {
      const st = agyRemoteServiceRef?.getStatus();
      return st ? { proxyUrl: st.proxyUrl, machineId: clientDeviceId, hubOnline: st.hubOnline } : null;
    },
    getStablePluginUiBaseUrl: () => stablePluginProxy.url,
    requiredEventChannels: [
      'agents',
      'agent-upserted',
      'agent-deleted',
      'activity-inbox',
      'notifications-read',
      'voice-call-nudge',
      'app-update',
      'desktop-update-command',
      'host-updating',
      'host-settings',
    ],
    onConnectionChange: (state) => {
      if (state.stream === 'events') {
        latestHostStreamOpen = state.state === 'open';
        syncTrayStatus();
      }
      broadcastToAllRenderers(IPC.HOST_CONNECTION_STATE, state);
    },
    onEvent: (stream, event) => {
      streamEventCoalescer.enqueue({ stream, event });
      if (stream === 'events' && event.channel === 'agents' && event.payload && typeof event.payload === 'object') {
        const list = (event.payload as { agents?: unknown[] }).agents;
        if (Array.isArray(list)) {
          trackedTrayAgents.clear();
          for (const raw of list) {
            const item = toTrackedTrayAgent(raw);
            if (item) trackedTrayAgents.set(item.id, item);
          }
          syncTrackedAgentAttention();
        }
      } else if (
        stream === 'events' &&
        event.channel === 'agent-upserted' &&
        event.payload &&
        typeof event.payload === 'object'
      ) {
        const item = toTrackedTrayAgent((event.payload as { agent?: unknown }).agent);
        if (item) {
          trackedTrayAgents.set(item.id, item);
          syncTrackedAgentAttention();
        }
      } else if (
        stream === 'events' &&
        event.channel === 'agent-deleted' &&
        event.payload &&
        typeof event.payload === 'object'
      ) {
        const id = (event.payload as { id?: unknown }).id;
        if (typeof id === 'string' && trackedTrayAgents.delete(id)) {
          syncTrackedAgentAttention();
        }
      } else if (stream === 'events' && event.channel === 'activity-inbox') {
        const action = (event.payload as { action?: unknown } | undefined)?.action;
        if (action === 'read-all') {
          applyBadgeCount(trayBadgeCoordinator.setFromSseActivity(0));
        } else {
          void hostBridge
            .request({ method: 'GET', path: '/local/activity-inbox?status=unread&limit=50', responseType: 'json' })
            .then((res) => {
              if (res.status >= 200 && res.status < 300) {
                const items = Array.isArray(res.body)
                  ? res.body
                  : res.body && typeof res.body === 'object' && Array.isArray((res.body as { items?: unknown[] }).items)
                    ? (res.body as { items: unknown[] }).items
                    : [];
                applyBadgeCount(trayBadgeCoordinator.setFromSseActivity(items.length));
              }
            })
            .catch(() => undefined);
        }
      } else if (stream === 'events' && event.channel === 'notifications-read') {
        applyBadgeCount(trayBadgeCoordinator.clearFromSseNotificationsRead());
      } else if (stream === 'notifications') {
        const nType = (event.payload as { type?: unknown } | undefined)?.type;
        if (nType === 'update') {
          void updater.checkForUpdates().catch(() => undefined);
        }
      } else if (stream === 'events' && event.channel === 'app-update') {
        void updater.checkForUpdates().catch(() => undefined);
      } else if (stream === 'events' && event.channel === 'desktop-update-command') {
        const p = (event.payload ?? {}) as Record<string, unknown>;
        if (!p.computerId || p.computerId === clientDeviceId) {
          void handleRemoteDesktopUpdateCommand(p);
        }
      } else if (stream === 'events' && event.channel === 'host-updating') {
        // Seamless Host self-update restart window (~15s); let SSE reconnect cleanly without noisy error toast.
        syncTrayStatus();
      }
      if (stream === 'events' && event.channel === 'host-settings' && shouldSyncLocalToolPermissionFromSse(event.payload)) {
        const seq = ++hostSettingsPermSyncSeq;
        const payload = event.payload as HostLocalToolPermissionSettings & { fields?: unknown };
        const applyResolvedSettings = async (settings: HostLocalToolPermissionSettings | null | undefined) => {
          if (seq !== hostSettingsPermSyncSeq) return;
          const activeAccount = await credentialStore.getActiveAccount();
          const candidateIds = cuaRelayRef?.getCandidateMachineIds(activeAccount) ?? [clientDeviceId];
          const mode = resolveDesktopLocalToolPermission(settings, candidateIds);
          if (!mode || seq !== hostSettingsPermSyncSeq) return;
          const prev = await localPermissions.getPermission();
          if (seq !== hostSettingsPermSyncSeq || mode === prev) return;
          await localPermissions.setPermission(mode);
          if (activeAccount) {
            void cuaRelayRef?.registerNow().catch(() => undefined);
            cuaRelayRef?.refreshLegacyCatalog();
            cuaRelayRef?.start();
          }
        };
        const hasFullPermissionPayload =
          payload.localToolPermission !== undefined && payload.localToolPermissionByMachineId !== undefined;
        if (hasFullPermissionPayload) {
          void applyResolvedSettings(payload).catch(() => undefined);
        } else {
          void hostBridge
            .rpc<HostLocalToolPermissionSettings>('getHostSettings', {})
            .then((s) => applyResolvedSettings(s))
            .catch(() => undefined);
        }
      }
      if (!isHeadlessSmoke) {
        const decisions = notificationDecider.evaluateHostEvent(stream, event);
        if (stream === 'notifications' && decisions.length > 0) {
          applyBadgeCount(trayBadgeCoordinator.bumpFromSseNotification());
        }
        for (const decision of decisions) {
          void dispatchNativeNotification(decision).catch(() => undefined);
        }
      }
    },
    startTailcatForward: (link) => tailcat.startForward(link),
    onAuthInvalid: (accountId) => {
      latestHostStreamOpen = false;
      broadcastToAllRenderers(IPC.HOST_AUTH_INVALID, accountId);
      syncTrayStatus();
    },
  });

  const relaunchDesktop = () => {
    isQuitting = true;
    app.relaunch();
    app.quit();
  };

  const updateStagingDir = path.join(userDataDir, 'updates');
  let pendingJustUpdated = await consumePendingUpdateToast(userDataDir, app.getVersion());
  const updater = new UpdaterController({
    prefsFilePath: path.join(userDataDir, 'updater-prefs.json'),
    userDataDir,
    currentVersion: app.getVersion(),
    platform: desktopPlatform(),
    hostBridge,
    manifestUrl: process.env.ROKBOT_UPDATE_MANIFEST_URL,
    stagingDir: updateStagingDir,
    execPath: process.execPath,
    installedAsarPath: path.join(process.resourcesPath, 'app.asar'),
    appImagePath: process.env.APPIMAGE,
    currentElectronVersion: process.versions.electron,
    applyUpdate: async ({ stagedPath, updateKind, version }) => {
      await applyStagedDesktopUpdate({
        platform: desktopPlatform(),
        execPath: process.execPath,
        stagedPath,
        updateKind,
        version,
        parentPid: process.pid,
        stagingDir: updateStagingDir,
        appImagePath: process.env.APPIMAGE,
        launchArgs: extractLinuxRelaunchArgs(process.argv),
      });
    },
    onExitForUpdate: () => {
      isQuitting = true;
      clearWinFocusTimers();
      if (blurIdleTimer) {
        clearTimeout(blurIdleTimer);
        blurIdleTimer = null;
      }
      try {
        updater.stopPeriodicChecks();
        cuaRelay.stop();
        void agyRemoteServiceRef?.stop();
        void stablePluginProxy.stop();
        hostBridge.stopAllStreams();
        void pluginHost.closeAll();
        toastManager.destroy();
        void tailcat.stop();
      } catch {
        // ensure app exits for swap even if cleanup throws
      }
      app.exit(0);
    },
    onRelaunch: relaunchDesktop,
    onStateChange: (info) => {
      broadcastToAllRenderers(IPC.APP_UPDATE_STATE_CHANGED, info);
      syncTrayStatus();
      forwardRemoteUpdateProgressRef?.(info);
    },
  });
  updaterRef = updater;
  await updater.getPreferences();

  const openHostAdminConsole = async (): Promise<boolean> => {
    const active = await credentialStore.getActiveAccount();
    if (!active) return false;
    const adminUrl = `${active.gatewayUrl.replace(/\/+$/, '')}/admin/`;
    if (!isAllowedExternalUrl(adminUrl)) return false;
    await shell.openExternal(adminUrl);
    return true;
  };

  const getOpenAtLogin = (): boolean => {
    if (cachedOpenAtLogin !== null) {
      return cachedOpenAtLogin;
    }
    if (process.platform === 'win32') {
      void readWindowsAutoStartRegistry()
        .then((val) => {
          if (typeof val === 'boolean') {
            cachedOpenAtLogin = val;
            if (val !== runtimeSettingsStore.getOpenAtLogin()) {
              void runtimeSettingsStore.setOpenAtLogin(val).catch(() => undefined);
            }
          }
        })
        .catch(() => undefined);
      cachedOpenAtLogin = runtimeSettingsStore.getOpenAtLogin();
      return cachedOpenAtLogin;
    }
    try {
      const info = app.getLoginItemSettings();
      if (typeof info?.openAtLogin === 'boolean') {
        cachedOpenAtLogin = info.openAtLogin;
        return info.openAtLogin;
      }
    } catch {
      // fallback to stored pref
    }
    cachedOpenAtLogin = runtimeSettingsStore.getOpenAtLogin();
    return cachedOpenAtLogin;
  };

  const setOpenAtLogin = async (enabled: boolean): Promise<boolean> => {
    const next = await runtimeSettingsStore.setOpenAtLogin(enabled);
    cachedOpenAtLogin = next;
    if (process.platform === 'win32') {
      await syncWindowsAutoStartRegistry(next, process.execPath);
      try {
        // Remove any legacy duplicate electron.app.RokBot login item key on Windows
        app.setLoginItemSettings({ openAtLogin: false });
      } catch {
        // ignore
      }
      return next;
    }
    try {
      app.setLoginItemSettings({ openAtLogin: next });
      const actual = app.getLoginItemSettings();
      if (typeof actual?.openAtLogin === 'boolean') {
        cachedOpenAtLogin = actual.openAtLogin;
        if (actual.openAtLogin !== next) {
          await runtimeSettingsStore.setOpenAtLogin(actual.openAtLogin);
        }
        return actual.openAtLogin;
      }
    } catch {
      // ignore on unsupported platforms/headless environments
    }
    return next;
  };

  const applyBadgeCount = (count: number) => {
    const safeCount = Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0;
    currentBadgeCount = safeCount;
    const showBadge = notificationPrefsStore.getSync().showBadge !== false;
    const visibleCount = showBadge ? safeCount : 0;
    if (visibleCount !== lastAppliedBadgeCount) {
      lastAppliedBadgeCount = visibleCount;
      if (process.platform === 'darwin') {
        app.setBadgeCount(visibleCount);
        app.dock?.setBadge(visibleCount > 0 ? (visibleCount > 99 ? '99+' : String(visibleCount)) : '');
      } else if (process.platform === 'linux') {
        app.setBadgeCount(visibleCount);
      } else if (process.platform === 'win32' && mainWindow && !mainWindow.isDestroyed()) {
        let img = winBadgeImageCache.get(visibleCount);
        if (img === undefined) {
          const png = renderWindowsBadgeOverlayPng(visibleCount);
          img = png ? nativeImage.createFromBuffer(png) : null;
          if (winBadgeImageCache.size > 100) winBadgeImageCache.clear();
          winBadgeImageCache.set(visibleCount, img);
        }
        mainWindow.setOverlayIcon(img, visibleCount > 0 ? String(visibleCount) : '');
      }
    }
    syncTrayStatus();
  };

  const applyTitleBarOverlayToneToWindow = (win: BrowserWindow | null, tone: 'light' | 'dark') => {
    if (!win || win.isDestroyed()) return;
    const overlay = getTitleBarOverlayOptions(tone === 'dark');
    win.setBackgroundColor(overlay.color);
    const maybeOverlay = win as unknown as {
      setTitleBarOverlay?: (opts: { color: string; symbolColor: string; height: number }) => void;
    };
    if (typeof maybeOverlay.setTitleBarOverlay === 'function') {
      try {
        maybeOverlay.setTitleBarOverlay(overlay);
      } catch {
        // Ignore on platforms where titleBarOverlay is not enabled.
      }
    }
  };

  const applyTitleBarOverlayTone = (tone: 'light' | 'dark') => {
    applyTitleBarOverlayToneToWindow(mainWindow, tone);
    for (const popout of popoutWindows.values()) {
      applyTitleBarOverlayToneToWindow(popout, tone);
    }
    if (spotlightWindow && !spotlightWindow.isDestroyed()) {
      spotlightWindow.setBackgroundColor(getSurfaceBackgroundColor(tone === 'dark'));
    }
  };

  await app.whenReady();

  const cuaDriver = new CuaDriver({
    platform: desktopPlatform(),
    machineId: clientDeviceId,
    version: app.getVersion(),
    enabled: true,
    permissionStore: localPermissions,
    userDataDir,
    adapter: createElectronPlatformAdapter({
      platform: desktopPlatform(),
      screen,
      desktopCapturer,
      systemPreferences,
      clipboard,
      shell,
    }),
    onStatusChange: (snap) => {
      broadcastToAllRenderers(IPC.CUA_STATUS_CHANGED, snap);
      syncTrayStatus();
    },
  });
  cuaDriverRef = cuaDriver;

  const reportRemoteUpdateStatus = async (patch: {
    state: string;
    progress?: number;
    latestVersion?: string | null;
    error?: string | null;
    commandId?: string | null;
  }) => {
    try {
      await hostBridge.request({
        method: 'POST',
        path: `/local/updates/computers/${encodeURIComponent(clientDeviceId)}/status`,
        body: {
          ...patch,
          appVersion: app.getVersion(),
        },
      });
    } catch {
      // ignore transient errors during update / host restart
    }
  };

  let forwardRemoteUpdateProgressRef: ((info: import('../shared/desktop-bridge.js').DesktopUpdateInfo) => void) | null = null;
  let remoteUpdateInFlightId: string | null = null;
  const handledRemoteUpdateIds = new Set<string>();
  const handleRemoteDesktopUpdateCommand = async (cmd: Record<string, unknown>) => {
    const cmdId = typeof cmd.commandId === 'string' && cmd.commandId.trim() ? cmd.commandId.trim() : `cmd-${Date.now()}`;
    if (handledRemoteUpdateIds.has(cmdId) || remoteUpdateInFlightId === cmdId) return;
    handledRemoteUpdateIds.add(cmdId);
    remoteUpdateInFlightId = cmdId;
    try {
      await reportRemoteUpdateStatus({ state: 'checking', progress: 5, commandId: cmdId });
      const checkRes = await updater.checkForUpdates();
      if (!checkRes.available || !checkRes.latestVersion || checkRes.latestVersion === app.getVersion()) {
        await reportRemoteUpdateStatus({
          state: 'up_to_date',
          progress: 100,
          latestVersion: checkRes.latestVersion ?? app.getVersion(),
          commandId: cmdId,
        });
        return;
      }
      await reportRemoteUpdateStatus({
        state: 'downloading',
        progress: 10,
        latestVersion: checkRes.latestVersion,
        commandId: cmdId,
      });
      await updater.downloadUpdate({ autoInstall: true });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await reportRemoteUpdateStatus({
        state: 'error',
        progress: 0,
        error: msg,
        commandId: cmdId,
      });
    } finally {
      if (remoteUpdateInFlightId === cmdId) remoteUpdateInFlightId = null;
    }
  };

  let lastReportedUpdaterState = '';
  let lastReportedUpdaterPct = -1;
  forwardRemoteUpdateProgressRef = (info: import('../shared/desktop-bridge.js').DesktopUpdateInfo) => {
    if (!remoteUpdateInFlightId) return;
    const pct = Math.round(info.progressPercent ?? 0);
    const mapped = info.status === 'installing' ? 'restarting' : (info.status ?? 'idle');
    if (mapped !== lastReportedUpdaterState || Math.abs(pct - lastReportedUpdaterPct) >= 10) {
      lastReportedUpdaterState = mapped;
      lastReportedUpdaterPct = pct;
      void reportRemoteUpdateStatus({
        state: mapped,
        progress: pct,
        latestVersion: info.latestVersion ?? null,
        error: info.error ?? null,
        commandId: remoteUpdateInFlightId,
      });
    }
  };

  const cuaRelay = new CuaHostRelay({
    driver: cuaDriver,
    hostBridge,
    store: credentialStore,
    machineId: clientDeviceId,
    permissionStore: localPermissions,
    pluginHost,
    userDataDir,
    onUnauthorized: (accountId) => {
      latestHostStreamOpen = false;
      broadcastToAllRenderers(IPC.HOST_AUTH_INVALID, accountId);
      syncTrayStatus();
    },
    getDesktopMeta: () => {
      const st = updater.getState();
      return {
        appVersion: app.getVersion(),
        updateChannel: 'update',
        updateState: st.status === 'idle' ? 'idle' : st.status,
        updateProgress: Math.round(st.progressPercent ?? 0),
        latestVersion: st.latestVersion ?? undefined,
      };
    },
    onRemoteUpdateCommand: (cmd) => {
      void handleRemoteDesktopUpdateCommand(cmd);
    },
  });
  cuaRelayRef = cuaRelay;

  const agyRemoteService = new DesktopAgyRemoteService({
    stateDir: path.join(userDataDir, 'agy-remote'),
    machineId: clientDeviceId,
    preferredProxyPort: 18997,
    getAccount: async () => {
      const creds = await credentialStore.getCredentials();
      if (!creds) return null;
      return { id: creds.account.id, gatewayUrl: creds.account.gatewayUrl, token: creds.token };
    },
    getTailcatBaseUrl: () => tailcat.getLocalBaseUrl(),
  });
  agyRemoteServiceRef = agyRemoteService;

  const webDistDir = await resolveWebDistDir();

  const resolveBaseAppUrl = (): string => {
    const devUrl = process.env.ROKBOT_WEB_URL?.trim();
    if (devUrl && isAllowedExternalUrl(devUrl)) {
      return devUrl;
    }
    return 'rokbot-app://app/index.html';
  };

  const getSenderOptions = (): SenderValidationOptions => ({
    devUrl: process.env.ROKBOT_WEB_URL?.trim() || null,
  });

  // Register rokbot-app:// for packaged/local web UI dist assets.
  protocol.handle('rokbot-app', async (request) => {
    const u = new URL(request.url);
    const relRaw = decodeURIComponent(u.pathname).replace(/^\/+/, '') || 'index.html';
    const safeRel = path.posix.normalize(relRaw);
    if (safeRel.startsWith('..') || path.posix.isAbsolute(safeRel)) {
      return new Response('Forbidden', { status: 403 });
    }
    let target = path.resolve(webDistDir, safeRel);
    const relCheck = path.relative(webDistDir, target);
    if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
      return new Response('Forbidden', { status: 403 });
    }
    try {
      const buf = await fs.readFile(target);
      return new Response(buf, {
        status: 200,
        headers: { 'Content-Type': mimeTypeForPath(target) },
      });
    } catch {
      if (!path.extname(safeRel)) {
        try {
          target = path.join(webDistDir, 'index.html');
          const buf = await fs.readFile(target);
          return new Response(buf, {
            status: 200,
            headers: { 'Content-Type': 'text/html; charset=utf-8' },
          });
        } catch {
          // ignore
        }
      }
      return new Response('Not found', { status: 404 });
    }
  });

  // Persistent SSD caches for custom bot/user avatars, chat images, and Range-streamed video/audio.
  const assetCache = new DiskAssetCache(path.join(userDataDir, 'asset-cache'));
  const mediaRangeCache = new DiskMediaRangeCache(path.join(userDataDir, 'media-range-cache'));

  const parseContentRangeStartAndTotal = (headers: Headers): { start: number; totalSize: number } | null => {
    const cr = headers.get('content-range');
    if (cr) {
      const m = /^bytes\s+(\d+)-(\d+)\/(\d+)$/i.exec(cr.trim());
      if (m) {
        return { start: Number(m[1]), totalSize: Number(m[3]) };
      }
    }
    const cl = Number(headers.get('content-length') || 0);
    if (Number.isFinite(cl) && cl > 0) {
      return { start: 0, totalSize: cl };
    }
    return null;
  };

  // Register rokbot-host:// to stream authenticated Host media/avatars/VNC without exposing Bearer tokens.
  protocol.handle('rokbot-host', async (request) => {
    const resolved = await hostBridge.resolveAssetRequest(request.url);
    if (!resolved) {
      return new Response('Unauthorized', { status: 401 });
    }
    let targetParsed: URL | null = null;
    try {
      targetParsed = new URL(resolved.targetUrl);
    } catch {
      targetParsed = null;
    }
    let accountKey = 'active';
    try {
      accountKey = new URL(request.url).hostname || 'active';
    } catch {
      accountKey = 'active';
    }
    const headers = new Headers();
    headers.set('Authorization', `Bearer ${resolved.token}`);
    headers.set('x-sand-slim-avatars', '1');
    for (const reqHeader of [
      'accept',
      'range',
      'if-range',
      'if-none-match',
      'if-modified-since',
      'content-type',
      'x-codeium-csrf-token',
      'cookie',
    ]) {
      const val = request.headers.get(reqHeader);
      if (val) headers.set(reqHeader, val);
    }

    const canCache = Boolean(targetParsed && isCacheableAssetUrl(targetParsed, request.method));
    const isMediaStream = Boolean(targetParsed && isImmutableAttachmentStreamUrl(targetParsed));
    const immutable = Boolean(
      targetParsed && (isImmutableVersionedAvatarUrl(targetParsed) || isMediaStream),
    );
    const reqRange = request.headers.get('range');

    if (canCache && targetParsed && !reqRange) {
      const hit = await assetCache.get(accountKey, targetParsed);
      if (hit) {
        if (!immutable && assetCache.shouldRevalidate(accountKey, targetParsed)) {
          const bgHeaders = new Headers(headers);
          if (hit.meta.etag) bgHeaders.set('If-None-Match', hit.meta.etag);
          if (hit.meta.lastModified) bgHeaders.set('If-Modified-Since', hit.meta.lastModified);
          void fetch(resolved.targetUrl, { method: 'GET', headers: bgHeaders })
            .then(async (bgRes) => {
              if (bgRes.status !== 200) return;
              const ct = bgRes.headers.get('content-type') || '';
              if (!ct.toLowerCase().startsWith('image/')) return;
              const buf = Buffer.from(await bgRes.arrayBuffer());
              await assetCache.put(accountKey, targetParsed!, buf, {
                contentType: ct,
                etag: bgRes.headers.get('etag') || undefined,
                lastModified: bgRes.headers.get('last-modified') || undefined,
                immutable: false,
              });
            })
            .catch(() => undefined);
        }
        return assetCache.toResponse(hit, immutable);
      }
    }

    if (isMediaStream && targetParsed && (request.method === 'GET' || request.method === 'HEAD')) {
      const rangeHit = await mediaRangeCache.serveCachedRange(
        accountKey,
        targetParsed,
        request.method,
        reqRange,
      );
      if (rangeHit) return rangeHit;
    }

    const fetchInit: RequestInit & { duplex?: 'half' } = {
      method: request.method,
      headers,
    };
    if (request.method !== 'GET' && request.method !== 'HEAD' && request.body) {
      fetchInit.body = request.body;
      fetchInit.duplex = 'half';
    }
    const upstream = await fetch(resolved.targetUrl, fetchInit);

    // Legacy Host fallback: older Hosts lack /local/attachments/stream (404/405/501)
    // and only expose readAttachmentChunk RPC. Translate Range/HEAD/GET transparently.
    if (upstream.status === 404 || upstream.status === 405 || upstream.status === 501) {
      try {
        if (targetParsed && targetParsed.pathname.endsWith('/local/attachments/stream')) {
          const agentId = targetParsed.searchParams.get('agentId') ?? '';
          const rawPath = targetParsed.searchParams.get('path') ?? '';
          if (agentId && rawPath) {
            const chunkResp = await serveAttachmentViaRpcChunks({
              rpc: (m, a) => hostBridge.rpc(m, a),
              cacheKey: targetParsed.origin,
              agentId,
              rawPath,
              method: request.method,
              rangeHeader: reqRange,
            });
            if ((chunkResp.status === 200 || chunkResp.status === 206) && chunkResp.body) {
              const rangeInfo = parseContentRangeStartAndTotal(chunkResp.headers);
              const ct = chunkResp.headers.get('content-type') || 'application/octet-stream';
              if (rangeInfo) {
                const teed = mediaRangeCache.teeStreamToCache(
                  accountKey,
                  targetParsed,
                  { totalSize: rangeInfo.totalSize, contentType: ct },
                  rangeInfo.start,
                  chunkResp.body,
                );
                return new Response(teed, {
                  status: chunkResp.status,
                  statusText: chunkResp.statusText,
                  headers: chunkResp.headers,
                });
              }
            }
            return chunkResp;
          }
        }
      } catch {
        // fall through to original upstream response
      }
    }

    const respHeaders = new Headers();
    for (const resHeader of [
      'content-type',
      'content-length',
      'content-range',
      'accept-ranges',
      'content-disposition',
      'cache-control',
      'etag',
      'last-modified',
    ]) {
      const val = upstream.headers.get(resHeader);
      if (val) respHeaders.set(resHeader, val);
    }

    const resCt = (upstream.headers.get('content-type') || '').toLowerCase();
    const resLen = Number(upstream.headers.get('content-length') || 0);
    if (
      canCache &&
      targetParsed &&
      upstream.status === 200 &&
      !reqRange &&
      resCt.startsWith('image/') &&
      (resLen === 0 || resLen <= 32 * 1024 * 1024)
    ) {
      const buf = Buffer.from(await upstream.arrayBuffer());
      void assetCache.put(accountKey, targetParsed, buf, {
        contentType: upstream.headers.get('content-type') || 'image/png',
        etag: upstream.headers.get('etag') || undefined,
        lastModified: upstream.headers.get('last-modified') || undefined,
        immutable,
      });
      if (immutable) {
        respHeaders.set('cache-control', 'public, max-age=31536000, immutable');
      }
      respHeaders.set('content-length', String(buf.length));
      return new Response(new Uint8Array(buf), {
        status: 200,
        statusText: upstream.statusText,
        headers: respHeaders,
      });
    }

    if (
      isMediaStream &&
      targetParsed &&
      upstream.body &&
      (upstream.status === 200 || upstream.status === 206) &&
      (resCt.startsWith('video/') || resCt.startsWith('audio/') || reqRange)
    ) {
      const rangeInfo = parseContentRangeStartAndTotal(upstream.headers);
      if (rangeInfo) {
        const teed = mediaRangeCache.teeStreamToCache(
          accountKey,
          targetParsed,
          { totalSize: rangeInfo.totalSize, contentType: resCt || 'application/octet-stream' },
          rangeInfo.start,
          upstream.body,
        );
        return new Response(teed, {
          status: upstream.status,
          statusText: upstream.statusText,
          headers: respHeaders,
        });
      }
    }

    return new Response(upstream.body, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers: respHeaders,
    });
  });

  // Register rokbot-canvas:// sandboxed canvas handler.
  protocol.handle('rokbot-canvas', async (request) =>
    handleCanvasProtocolRequest(request.url, {
      hostBridge,
      localCanvasesDir: path.join(userDataDir, 'canvases'),
    }),
  );

  const preloadPath = path.join(__dirname, '..', 'preload', 'index.cjs');
  const windowIcon = nativeImage.createFromPath(
    resolveIconAsset(assetsDir, process.platform === 'darwin' ? 'rokbot-icon-mac-256.png' : 'rokbot-icon-256.png'),
  );
  if (process.platform === 'darwin' && !windowIcon.isEmpty()) {
    app.dock?.setIcon(windowIcon);
  }

  const isAllowedMainAppNavigation = (rawUrl: string): boolean => {
    if (rawUrl.startsWith('rokbot-app://') || rawUrl.startsWith('rokbot-canvas://')) {
      return true;
    }
    const devUrl = process.env.ROKBOT_WEB_URL?.trim();
    if (devUrl && isAllowedExternalUrl(devUrl)) {
      try {
        return new URL(rawUrl).origin === new URL(devUrl).origin;
      } catch {
        return false;
      }
    }
    return false;
  };

  const attachWindowNavigationAndState = (win: BrowserWindow) => {
    win.on('maximize', () => pushWindowState(win));
    win.on('unmaximize', () => pushWindowState(win));
    win.on('enter-full-screen', () => pushWindowState(win));
    win.on('leave-full-screen', () => pushWindowState(win));
    win.on('focus', () => pushWindowState(win));
    win.on('blur', () => pushWindowState(win));

    // macOS 3-finger horizontal trackpad swipe navigation (renderer-owned)
    win.on('swipe', (_event, direction) => {
      if (win.isDestroyed()) return;
      const dir = direction as DesktopSwipeDirection;
      win.webContents.send(IPC.NAV_SWIPE, dir);
    });

    // Windows/Linux mouse back/forward buttons (renderer-owned)
    win.on('app-command', (_event, cmd) => {
      if (win.isDestroyed()) return;
      if (cmd === 'browser-backward' || cmd === 'browser-forward') {
        win.webContents.send(IPC.NAV_APP_COMMAND, cmd as DesktopAppCommand);
      }
    });

    win.webContents.on('will-navigate', (event, url) => {
      if (isAllowedMainAppNavigation(url)) return;
      event.preventDefault();
      if (isAllowedExternalUrl(url)) {
        void shell.openExternal(url);
      }
    });

    win.webContents.on('will-frame-navigate', (details) => {
      if (details.isMainFrame) {
        if (!isAllowedMainAppNavigation(details.url)) {
          details.preventDefault();
          if (isAllowedExternalUrl(details.url)) {
            void shell.openExternal(details.url);
          }
        }
        return;
      }
      if (!isAllowedSubframeNavigation(details.url)) {
        details.preventDefault();
      }
    });

    win.webContents.setWindowOpenHandler(({ url, frameName, disposition }) => {
      let parsed: URL | null = null;
      try {
        parsed = new URL(url);
        const canvasMatch = /^\/canvas\/app\/([^/?#]+)/i.exec(parsed.pathname);
        if (canvasMatch?.[1]) {
          const canvasWin = new BrowserWindow({
            width: 960,
            height: 720,
            title: `RokBot Canvas — ${decodeURIComponent(canvasMatch[1])}`,
            icon: windowIcon.isEmpty() ? undefined : windowIcon,
            backgroundColor: getSurfaceBackgroundColor(nativeTheme.shouldUseDarkColors),
            webPreferences: {
              contextIsolation: true,
              nodeIntegration: false,
              sandbox: true,
            },
          });
          const canvasTheme = nativeTheme.shouldUseDarkColors ? 'dark' : 'light';
          void canvasWin.loadURL(
            `rokbot-canvas://app/${encodeURIComponent(canvasMatch[1])}/frame?theme=${canvasTheme}`,
          );
          return { action: 'deny' };
        }
      } catch {
        // ignore URL parse errors and fall through
      }
      if (url.startsWith('rokbot-host://')) {
        win.webContents.downloadURL(url);
        return { action: 'deny' };
      }
      if (url.startsWith('blob:') && isAllowedSubframeNavigation(url)) {
        win.webContents.downloadURL(url);
        return { action: 'deny' };
      }
      if ((disposition as string) === 'save-to-disk' && isAllowedExternalUrl(url)) {
        win.webContents.downloadURL(url);
        return { action: 'deny' };
      }
      if (
        parsed &&
        isAllowedExternalUrl(url) &&
        (hostBridge.getPluginUiRequestAuthHeaders(url) || isLocalAgyUrl(url)) &&
        (parsed.pathname.includes('/__agy_brain/') || parsed.searchParams.has('download'))
      ) {
        win.webContents.downloadURL(url);
        return { action: 'deny' };
      }
      if (frameName === 'rokbot-oauth' && isAllowedExternalUrl(url)) {
        return {
          action: 'allow',
          overrideBrowserWindowOptions: {
            width: 560,
            height: 720,
            autoHideMenuBar: true,
            webPreferences: {
              nodeIntegration: false,
              contextIsolation: true,
              sandbox: true,
              partition: 'ephemeral-oauth',
            },
          },
        };
      }
      if (isAllowedExternalUrl(url)) {
        void shell.openExternal(url);
      }
      return { action: 'deny' };
    });
  };

  const openPopoutWindow = async (agentId: string): Promise<boolean> => {
    const cleanId = agentId.trim();
    if (!cleanId) return false;

    const existing = popoutWindows.get(cleanId);
    if (existing && !existing.isDestroyed()) {
      if (existing.isMinimized()) existing.restore();
      existing.show();
      existing.focus();
      return true;
    }

    const opts = buildPopoutWindowOptions(
      desktopPlatform(),
      nativeTheme.shouldUseDarkColors,
      getActiveDisplayWorkArea(),
    );

    const popout = new BrowserWindow({
      ...opts,
      title: `RokBot — ${cleanId}`,
      icon: windowIcon.isEmpty() ? undefined : windowIcon,
      webPreferences: {
        preload: preloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        spellcheck: runtimeSettingsStore.get().spellCheckEnabled,
      },
    });

    popoutWindows.set(cleanId, popout);
    popout.webContents.session.setSpellCheckerEnabled(runtimeSettingsStore.get().spellCheckEnabled);
    attachWindowNavigationAndState(popout);

    popout.once('ready-to-show', () => {
      if (!popout.isDestroyed() && !isHeadlessSmoke) {
        popout.show();
        popout.focus();
      }
    });

    popout.on('closed', () => {
      popoutWindows.delete(cleanId);
    });

    const url = buildRendererAppUrl(resolveBaseAppUrl(), { popout: '1', agentId: cleanId });
    await popout.loadURL(url);
    return true;
  };

  const ensureSpotlightWindow = async (): Promise<BrowserWindow> => {
    if (spotlightWindow && !spotlightWindow.isDestroyed()) {
      return spotlightWindow;
    }

    const opts = buildSpotlightWindowOptions(nativeTheme.shouldUseDarkColors, getActiveDisplayWorkArea());
    const win = new BrowserWindow({
      ...opts,
      title: 'RokBot Spotlight',
      icon: windowIcon.isEmpty() ? undefined : windowIcon,
      webPreferences: {
        preload: preloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        spellcheck: runtimeSettingsStore.get().spellCheckEnabled,
      },
    });

    spotlightWindow = win;
    attachWindowNavigationAndState(win);

    win.on('blur', () => {
      if (!win.isDestroyed() && win.isVisible()) {
        win.hide();
      }
    });

    win.on('close', (event) => {
      if (!isQuitting) {
        event.preventDefault();
        win.hide();
      }
    });

    win.on('closed', () => {
      if (spotlightWindow === win) {
        spotlightWindow = null;
      }
    });

    const url = buildRendererAppUrl(resolveBaseAppUrl(), { spotlight: '1' });
    await win.loadURL(url);
    return win;
  };

  const toggleSpotlight = async (): Promise<boolean> => {
    if (spotlightWindow && !spotlightWindow.isDestroyed() && spotlightWindow.isVisible()) {
      spotlightWindow.hide();
      return false;
    }
    const win = await ensureSpotlightWindow();
    const centered = buildSpotlightWindowOptions(nativeTheme.shouldUseDarkColors, getActiveDisplayWorkArea());
    win.setBounds({ x: centered.x, y: centered.y, width: centered.width, height: centered.height });
    win.show();
    win.focus();
    return true;
  };

  const hideSpotlight = (): boolean => {
    if (spotlightWindow && !spotlightWindow.isDestroyed() && spotlightWindow.isVisible()) {
      spotlightWindow.hide();
      return true;
    }
    return false;
  };

  // Global native right-click context menu on all non-canvas webContents.
  app.on('web-contents-created', (_event, contents) => {
    attachWebContentsContextMenu(contents, {
      getActiveAgentId: (wc) => {
        for (const [aid, pw] of popoutWindows.entries()) {
          if (!pw.isDestroyed() && pw.webContents === wc) return aid;
        }
        return currentViewingAgentId;
      },
      onOpenPopout: (agentId) => {
        void openPopoutWindow(agentId).catch(() => undefined);
      },
      onReload: (wc) => {
        if (!wc.isDestroyed()) wc.reload();
      },
      onOpenSettings: () => {
        showAndFocusMainWindow();
        emitMenuCommand('settings');
      },
      onToggleSpotlight: () => {
        void toggleSpotlight().catch(() => undefined);
      },
      allowInspect: process.env.ROKBOT_ENABLE_INSPECT === '1',
      suppressOnBlank: true,
      getLanguage: () => currentLanguage,
    });
  });

  // Wire sender-validated + Zod-validated IPC handlers before creating windows.
  const secureIpc = createSecureIpcRegistrar(ipcMain, getSenderOptions);

  secureIpc.onSync(IPC.BOOT_SNAPSHOT_SYNC, (event): DesktopBootSnapshot => {
    const senderWin = BrowserWindow.fromWebContents(event.sender);
    let windowRole: 'main' | 'popout' | 'spotlight' = 'main';
    let popoutAgentId: string | null = null;
    if (senderWin && senderWin === spotlightWindow) {
      windowRole = 'spotlight';
    } else if (senderWin) {
      for (const [aid, pw] of popoutWindows.entries()) {
        if (!pw.isDestroyed() && pw === senderWin) {
          windowRole = 'popout';
          popoutAgentId = aid;
          break;
        }
      }
    }

    const justUpdated = windowRole === 'main' ? pendingJustUpdated : null;
    if (justUpdated) pendingJustUpdated = null;

    return {
      windowState: getWindowStateSnapshot(senderWin ?? mainWindow),
      appVersion: app.getVersion(),
      platform: desktopPlatform(),
      updateState: updater.getState(),
      preferences: {
        runtime: runtimeSettingsStore.get(),
        notifications: notificationDecider.getPreferences(),
        update: updater.getPreferencesSync(),
        openAtLogin: getOpenAtLogin(),
      },
      activeAccountId: credentialStore.getActiveAccountIdSync(),
      windowRole,
      popoutAgentId,
      ...(justUpdated ? { justUpdated } : {}),
    };
  });

  secureIpc.handle(IPC.NAV_CONSUME_DEEP_LINK, () => {
    const link = pendingDeepLink;
    pendingDeepLink = null;
    return link;
  });
  secureIpc.handle(IPC.NAV_GO_BACK, (event) => navigateWebContentsHistory(event.sender, 'back'));
  secureIpc.handle(IPC.NAV_GO_FORWARD, (event) => navigateWebContentsHistory(event.sender, 'forward'));

  secureIpc.handle(IPC.APP_INFO, () => ({
    version: app.getVersion(),
    platform: process.platform,
    arch: process.arch,
    locale: app.getLocale(),
  }));

  secureIpc.handle(IPC.APP_CHECK_UPDATES, () => updater.checkForUpdates());
  secureIpc.handle(IPC.APP_DOWNLOAD_UPDATE, () => updater.downloadUpdate({ autoInstall: true }));
  secureIpc.handle(IPC.APP_INSTALL_UPDATE, () => updater.installUpdate());
  secureIpc.handle(IPC.APP_GET_UPDATE_STATE, () => updater.getState());
  secureIpc.handle(IPC.APP_GET_UPDATE_PREFS, () => updater.getPreferences());
  secureIpc.handleValidated(
    IPC.APP_SET_UPDATE_PREFS,
    IPC_ARG_SCHEMAS[IPC.APP_SET_UPDATE_PREFS],
    (_event, patch: Partial<DesktopUpdatePreferences>) => updater.setPreferences(patch),
  );
  secureIpc.handle(IPC.APP_DISMISS_UPDATE_RESTART, () => {
    updater.dismissRestart();
  });
  secureIpc.handle(IPC.APP_QUIT_AND_INSTALL_UPDATE, () => updater.quitAndInstall());

  secureIpc.handle(IPC.APP_GET_RUNTIME_PREFS, () => runtimeSettingsStore.get());
  secureIpc.handleValidated(
    IPC.APP_SET_SPELLCHECK,
    IPC_ARG_SCHEMAS[IPC.APP_SET_SPELLCHECK],
    async (_event, enabled: boolean) => {
      const next = await runtimeSettingsStore.setSpellCheckEnabled(enabled);
      for (const win of BrowserWindow.getAllWindows()) {
        if (!win.isDestroyed()) {
          win.webContents.session.setSpellCheckerEnabled(next.spellCheckEnabled);
        }
      }
      return next;
    },
  );
  secureIpc.handleValidated(
    IPC.APP_SET_HW_ACCEL,
    IPC_ARG_SCHEMAS[IPC.APP_SET_HW_ACCEL],
    (_event, enabled: boolean) => runtimeSettingsStore.setHardwareAccelerationEnabled(enabled),
  );
  secureIpc.handle(IPC.APP_GET_OPEN_AT_LOGIN, () => getOpenAtLogin());
  secureIpc.handleValidated(
    IPC.APP_SET_OPEN_AT_LOGIN,
    IPC_ARG_SCHEMAS[IPC.APP_SET_OPEN_AT_LOGIN],
    (_event, enabled: boolean) => setOpenAtLogin(enabled),
  );
  secureIpc.handleValidated(
    IPC.APP_SET_LANGUAGE,
    IPC_ARG_SCHEMAS[IPC.APP_SET_LANGUAGE],
    async (_event, lang: string) => {
      currentLanguage = await runtimeSettingsStore.setLanguage(lang);
      toastManager.setLanguage(currentLanguage);
      currentAttentionBots = deriveTrayAttentionBots(trackedTrayAgents.values(), 3, currentLanguage);
      syncTrayStatus();
      installApplicationMenu(
        emitMenuCommand,
        quitApp,
        triggerCuaEmergencyStop,
        () => {
          void openHostAdminConsole().catch(() => undefined);
        },
        () => {
          void toggleSpotlight().catch(() => undefined);
        },
        triggerCheckForUpdates,
        currentLanguage,
        currentAccountIsAdmin,
      );
      return currentLanguage;
    },
  );
  secureIpc.handle(IPC.APP_RELAUNCH, () => {
    relaunchDesktop();
  });
  secureIpc.handle(IPC.APP_OPEN_HOST_ADMIN, () => openHostAdminConsole());
  secureIpc.handleValidated(
    IPC.APP_OPEN_EXTERNAL,
    IPC_ARG_SCHEMAS[IPC.APP_OPEN_EXTERNAL],
    async (_event, rawUrl: string) => {
      if (!isAllowedExternalUrl(rawUrl)) {
        throw new Error('Only http(s) URLs may be opened externally');
      }
      await shell.openExternal(rawUrl);
    },
  );
  secureIpc.handleValidated(
    IPC.APP_FETCH_LINK_PREVIEW,
    IPC_ARG_SCHEMAS[IPC.APP_FETCH_LINK_PREVIEW],
    (_event, rawUrl: string) => fetchDesktopLinkPreview(rawUrl),
  );

  secureIpc.onSync(IPC.ACCOUNTS_ACTIVE_ID_SYNC, () => credentialStore.getActiveAccountIdSync());
  secureIpc.handle(IPC.ACCOUNTS_LIST, () => credentialStore.listAccounts());
  secureIpc.handle(IPC.ACCOUNTS_ACTIVE, () => credentialStore.getActiveAccount());

  secureIpc.handleValidated(
    IPC.ACCOUNTS_PAIR,
    IPC_ARG_SCHEMAS[IPC.ACCOUNTS_PAIR],
    async (_event, req) => {
      try {
        const account = await hostBridge.pair(req);
        if (!account.tailcatLink && account.preferTailcat !== false) {
          void hostBridge
            .discoverTailcatLink()
            .then(async (discovered) => {
              if (discovered) {
                const refreshed = await credentialStore.getActiveAccount();
                await tailcat.syncAccount(refreshed);
              }
            })
            .catch(() => undefined);
        }
        await tailcat.syncAccount(account).catch(() => undefined);
        currentAccountIsAdmin = account?.user?.role?.toLowerCase() === 'admin';
        resetAccountTrayState();
        installApplicationMenu(
          emitMenuCommand,
          quitApp,
          triggerCuaEmergencyStop,
          () => {
            void openHostAdminConsole().catch(() => undefined);
          },
          () => {
            void toggleSpotlight().catch(() => undefined);
          },
          triggerCheckForUpdates,
          currentLanguage,
          currentAccountIsAdmin,
        );
        broadcastToAllRenderers(IPC.ACCOUNTS_CHANGED, account);
        cuaRelay.reconnect();
        void agyRemoteService.start().catch(() => undefined);
        return { ok: true, value: account };
      } catch (err) {
        return serializeRpcFailure(err);
      }
    },
  );

  secureIpc.handleValidated(
    IPC.ACCOUNTS_SWITCH,
    IPC_ARG_SCHEMAS[IPC.ACCOUNTS_SWITCH],
    async (_event, id) => {
      const account = await credentialStore.switchActive(id);
      await clearStableProxyCookies();
      await tailcat.syncAccount(account).catch(() => undefined);
      currentAccountIsAdmin = account?.user?.role?.toLowerCase() === 'admin';
      resetAccountTrayState();
      installApplicationMenu(
        emitMenuCommand,
        quitApp,
        triggerCuaEmergencyStop,
        () => {
          void openHostAdminConsole().catch(() => undefined);
        },
        () => {
          void toggleSpotlight().catch(() => undefined);
        },
        triggerCheckForUpdates,
        currentLanguage,
        currentAccountIsAdmin,
      );
      hostBridge.restartStreams();
      broadcastToAllRenderers(IPC.ACCOUNTS_CHANGED, account);
      cuaRelay.reconnect();
      agyRemoteService.reconnect();
      return account;
    },
  );

  secureIpc.handleValidated(
    IPC.ACCOUNTS_REMOVE,
    IPC_ARG_SCHEMAS[IPC.ACCOUNTS_REMOVE],
    async (_event, id) => {
      const removedAcc = (await credentialStore.listAccounts()).find((a) => a.id === id);
      const nextActive = await credentialStore.removeAccount(id);
      await clearStableProxyCookies();
      if (!nextActive) {
        pluginCookieJar.clearAll();
      } else if (removedAcc) {
        for (const raw of [removedAcc.gatewayUrl, removedAcc.publicServer]) {
          if (!raw) continue;
          try {
            pluginCookieJar.clearOrigin(new URL(raw).origin);
          } catch {
            // ignore
          }
        }
      }
      await session.defaultSession.clearCache().catch(() => undefined);
      await tailcat.syncAccount(nextActive).catch(() => undefined);
      currentAccountIsAdmin = nextActive?.user?.role?.toLowerCase() === 'admin';
      resetAccountTrayState();
      installApplicationMenu(
        emitMenuCommand,
        quitApp,
        triggerCuaEmergencyStop,
        () => {
          void openHostAdminConsole().catch(() => undefined);
        },
        () => {
          void toggleSpotlight().catch(() => undefined);
        },
        triggerCheckForUpdates,
        currentLanguage,
        currentAccountIsAdmin,
      );
      hostBridge.restartStreams();
      broadcastToAllRenderers(IPC.ACCOUNTS_CHANGED, nextActive);
      if (!nextActive) {
        cuaRelay.stop();
        void agyRemoteService.stop().catch(() => undefined);
      } else {
        cuaRelay.reconnect();
        agyRemoteService.reconnect();
      }
    },
  );

  secureIpc.handleValidated(IPC.HOST_REQUEST, IPC_ARG_SCHEMAS[IPC.HOST_REQUEST], (_event, req) =>
    hostBridge.request(req),
  );
  secureIpc.handleValidated(IPC.HOST_ABORT, IPC_ARG_SCHEMAS[IPC.HOST_ABORT], (_event, requestId) =>
    hostBridge.abortRequest(requestId),
  );
  secureIpc.handleValidatedTuple(IPC.HOST_RPC, IPC_ARG_SCHEMAS[IPC.HOST_RPC], async (_event, method, args) => {
    try {
      const value = await hostBridge.rpc(method, args);
      if ((method === 'listAgents' || method === 'getAgent') && value) {
        const list = Array.isArray(value)
          ? value
          : typeof value === 'object' && Array.isArray((value as { agents?: unknown[] }).agents)
            ? (value as { agents: unknown[] }).agents
            : typeof value === 'object'
              ? [value]
              : [];
        const pairs: Array<{ id: string; name: string }> = [];
        for (const raw of list) {
          if (raw && typeof raw === 'object') {
            const id = (raw as { id?: unknown }).id;
            const name = (raw as { name?: unknown }).name;
            if (typeof id === 'string' && typeof name === 'string') {
              pairs.push({ id, name });
            }
            const tracked = toTrackedTrayAgent(raw);
            if (tracked && !trackedTrayAgents.has(tracked.id)) {
              trackedTrayAgents.set(tracked.id, tracked);
            }
          }
        }
        if (pairs.length > 0) {
          notificationDecider.registerAgentNames(pairs);
        }
      }
      return { ok: true, value };
    } catch (err) {
      return serializeRpcFailure(err);
    }
  });
  secureIpc.handleValidated(
    IPC.HOST_RESOLVE_VNC_URL,
    IPC_ARG_SCHEMAS[IPC.HOST_RESOLVE_VNC_URL],
    (_event, vncPath) => hostBridge.resolveVncUrl(vncPath),
  );
  secureIpc.handleValidated(
    IPC.HOST_RESOLVE_PLUGIN_UI_URL,
    IPC_ARG_SCHEMAS[IPC.HOST_RESOLVE_PLUGIN_UI_URL],
    (_event, rawPath) => hostBridge.resolvePluginUiUrl(rawPath),
  );
  secureIpc.handleValidated(
    IPC.HOST_RESOLVE_VOICE_WS_URL,
    IPC_ARG_SCHEMAS[IPC.HOST_RESOLVE_VOICE_WS_URL],
    (_event, rawUrl) => hostBridge.resolveVoiceWsUrl(rawUrl),
  );
  secureIpc.handle(IPC.HOST_NETWORK_DIAGNOSTICS, () => hostBridge.runNetworkDiagnostics());

  const streamSubscribers = new Map<'events' | 'notifications', Set<number>>([
    ['events', new Set()],
    ['notifications', new Set()],
  ]);
  const streamCleanupAttached = new Map<'events' | 'notifications', Set<number>>([
    ['events', new Set()],
    ['notifications', new Set()],
  ]);
  const releaseStreamSubscriber = (stream: 'events' | 'notifications', senderId: number) => {
    const subs = streamSubscribers.get(stream);
    if (!subs) return;
    subs.delete(senderId);
    if (subs.size === 0) {
      hostBridge.stopStream(stream);
    }
  };

  secureIpc.handleValidated(
    IPC.HOST_STREAM_SUBSCRIBE,
    IPC_ARG_SCHEMAS[IPC.HOST_STREAM_SUBSCRIBE],
    (event, args) => {
      const senderId = event.sender.id;
      const subs = streamSubscribers.get(args.stream);
      const attached = streamCleanupAttached.get(args.stream);
      if (subs && attached) {
        subs.add(senderId);
        if (!attached.has(senderId)) {
          attached.add(senderId);
          event.sender.once('destroyed', () => {
            attached.delete(senderId);
            releaseStreamSubscriber(args.stream, senderId);
          });
        }
      }
      hostBridge.ensureStream(args.stream, args.channels);
    },
  );
  secureIpc.handleValidated(
    IPC.HOST_STREAM_UNSUBSCRIBE,
    IPC_ARG_SCHEMAS[IPC.HOST_STREAM_UNSUBSCRIBE],
    (event, args) => {
      releaseStreamSubscriber(args.stream, event.sender.id);
    },
  );

  secureIpc.handleValidated(IPC.NOTIFY_SHOW, IPC_ARG_SCHEMAS[IPC.NOTIFY_SHOW], async (_event, n) => {
    if (n.force === true) {
      const prefs = notificationDecider.getPreferences();
      const shouldPlaySound = n.silent !== true && prefs.playSound;
      await dispatchNativeNotification({
        kind: 'notification',
        agentId: n.agentId,
        messageId: n.messageId ?? `test-${Date.now()}`,
        title: n.title,
        body: n.body ?? '',
        urgency: 'normal',
        sound: n.sound ?? prefs.sound,
        playSound: shouldPlaySound,
        silentOsNotification: true,
      });
      return;
    }
    const decision = notificationDecider.decide({
      kind: 'notification',
      agentId: n.agentId,
      messageId: n.messageId,
      title: n.title,
      body: n.body,
      soundOverride: n.sound,
      forceSilent: n.silent === true,
    });
    if (!decision) return;
    await dispatchNativeNotification(decision);
  });

  secureIpc.handleValidated(IPC.NOTIFY_PLAY_SOUND, IPC_ARG_SCHEMAS[IPC.NOTIFY_PLAY_SOUND], async (_event, name) => {
    const customPath = notificationPrefsStore.getSync().customSoundPath;
    const playedNative = await playSoundNative(
      soundsDir,
      name,
      desktopPlatform(),
      undefined,
      customPath,
    ).catch(() => false);
    if (playedNative) return '';
    return readSoundPayloadForRenderer(name);
  });

  secureIpc.handle(IPC.NOTIFY_PICK_CUSTOM_SOUND, async () => {
    const targetWin = mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined;
    const res = targetWin
      ? await dialog.showOpenDialog(targetWin, {
          properties: ['openFile'],
          filters: [{ name: 'Audio', extensions: [...CUSTOM_SOUND_EXTENSIONS] }],
        })
      : await dialog.showOpenDialog({
          properties: ['openFile'],
          filters: [{ name: 'Audio', extensions: [...CUSTOM_SOUND_EXTENSIONS] }],
        });
    if (res.canceled || !res.filePaths[0]) return null;
    const picked = res.filePaths[0];
    const stat = await fs.stat(picked);
    if (!stat.isFile() || stat.size <= 0) {
      throw new Error('Selected audio file is empty or unreadable');
    }
    if (stat.size > 10 * 1024 * 1024) {
      throw new Error('Custom notification sound must be 10 MB or smaller');
    }
    const ext = path.extname(picked).toLowerCase() || '.wav';
    const customDir = path.join(userDataDir, 'custom-sounds');
    await fs.mkdir(customDir, { recursive: true, mode: 0o700 });
    const existing = await fs.readdir(customDir).catch(() => [] as string[]);
    for (const f of existing) {
      if (f.startsWith('custom-alert.')) {
        await fs.unlink(path.join(customDir, f)).catch(() => {});
      }
    }
    const destPath = path.join(customDir, `custom-alert${ext}`);
    await fs.copyFile(picked, destPath);
    const next = await notificationPrefsStore.update({
      sound: 'custom',
      customSoundPath: destPath,
      customSoundName: path.basename(picked),
    });
    notificationDecider.setPreferences(next);
    broadcastToAllRenderers(IPC.NOTIFY_PREFS_CHANGED, next);
    return next;
  });

  secureIpc.handle(IPC.NOTIFY_CLEAR_CUSTOM_SOUND, async () => {
    const customDir = path.join(userDataDir, 'custom-sounds');
    const existing = await fs.readdir(customDir).catch(() => [] as string[]);
    for (const f of existing) {
      if (f.startsWith('custom-alert.')) {
        await fs.unlink(path.join(customDir, f)).catch(() => {});
      }
    }
    const cur = await notificationPrefsStore.load();
    const next = await notificationPrefsStore.update({
      sound: cur.sound === 'custom' ? 'ping-1-open-blip' : cur.sound,
      customSoundPath: null,
      customSoundName: null,
    });
    notificationDecider.setPreferences(next);
    broadcastToAllRenderers(IPC.NOTIFY_PREFS_CHANGED, next);
    return next;
  });

  secureIpc.handleValidated(IPC.NOTIFY_SET_BADGE, IPC_ARG_SCHEMAS[IPC.NOTIFY_SET_BADGE], (_event, count) => {
    applyBadgeCount(trayBadgeCoordinator.setFromRenderer(count));
  });

  secureIpc.handle(IPC.NOTIFY_GET_PREFS, () => notificationPrefsStore.load());
  secureIpc.handleValidated(
    IPC.NOTIFY_SET_PREFS,
    IPC_ARG_SCHEMAS[IPC.NOTIFY_SET_PREFS],
    async (_event, patch: Partial<DesktopNotificationPreferences>) => {
      const next = await notificationPrefsStore.update(patch);
      notificationDecider.setPreferences(next);
      applyBadgeCount(currentBadgeCount);
      broadcastToAllRenderers(IPC.NOTIFY_PREFS_CHANGED, next);
      return next;
    },
  );
  secureIpc.handle(IPC.NOTIFY_GET_PERMISSION, () => (Notification.isSupported() ? 'granted' : 'denied'));
  secureIpc.handle(IPC.NOTIFY_REQUEST_PERMISSION, () => (Notification.isSupported() ? 'granted' : 'denied'));
  secureIpc.handle(IPC.NOTIFY_OPEN_SETTINGS, async () => {
    if (process.platform === 'darwin') {
      await shell.openExternal('x-apple.systempreferences:com.apple.Notifications-Settings.extension');
      return true;
    }
    if (process.platform === 'win32') {
      await shell.openExternal('ms-settings:notifications');
      return true;
    }
    return false;
  });

  secureIpc.on(IPC.WINDOW_MINIMIZE, (event) => {
    const win = BrowserWindow.fromWebContents(event.sender) ?? mainWindow;
    win?.minimize();
  });
  secureIpc.on(IPC.WINDOW_TOGGLE_MAXIMIZE, (event) => {
    const win = BrowserWindow.fromWebContents(event.sender) ?? mainWindow;
    if (!win) return;
    if (win.isMaximized()) win.unmaximize();
    else win.maximize();
  });
  secureIpc.on(IPC.WINDOW_CLOSE, (event) => {
    const win = BrowserWindow.fromWebContents(event.sender) ?? mainWindow;
    win?.close();
  });
  secureIpc.on(IPC.WINDOW_SHOW, (event) => {
    const win = BrowserWindow.fromWebContents(event.sender) ?? mainWindow;
    if (!win || win.isDestroyed()) return;
    if (win.isMinimized()) win.restore();
    win.show();
  });
  secureIpc.on(IPC.WINDOW_HIDE, (event) => {
    const win = BrowserWindow.fromWebContents(event.sender) ?? mainWindow;
    if (!win || win.isDestroyed()) return;
    win.hide();
  });
  secureIpc.on(IPC.WINDOW_FOCUS, (event) => {
    const win = BrowserWindow.fromWebContents(event.sender) ?? mainWindow;
    if (!win || win.isDestroyed()) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  });
  secureIpc.onValidated(
    IPC.WINDOW_SET_FULLSCREEN,
    IPC_ARG_SCHEMAS[IPC.WINDOW_SET_FULLSCREEN],
    (event, fullscreen) => {
      const win = BrowserWindow.fromWebContents(event.sender) ?? mainWindow;
      if (!win || win.isDestroyed()) return;
      win.setFullScreen(fullscreen);
    },
  );
  secureIpc.handle(IPC.WINDOW_GET_STATE, (event) => {
    const win = BrowserWindow.fromWebContents(event.sender) ?? mainWindow;
    return getWindowStateSnapshot(win);
  });
  secureIpc.onValidated(
    IPC.WINDOW_SET_THEME_SOURCE,
    IPC_ARG_SCHEMAS[IPC.WINDOW_SET_THEME_SOURCE],
    (_event, source) => {
      nativeTheme.themeSource = source;
      void runtimeSettingsStore.setThemeSource(source).catch(() => undefined);
      applyTitleBarOverlayTone(nativeTheme.shouldUseDarkColors ? 'dark' : 'light');
    },
  );
  secureIpc.onValidated(
    IPC.WINDOW_SET_TITLEBAR_OVERLAY_TONE,
    IPC_ARG_SCHEMAS[IPC.WINDOW_SET_TITLEBAR_OVERLAY_TONE],
    (_event, tone) => {
      applyTitleBarOverlayTone(tone);
    },
  );
  secureIpc.onValidated(
    IPC.WINDOW_SET_VIEWING_AGENT,
    IPC_ARG_SCHEMAS[IPC.WINDOW_SET_VIEWING_AGENT],
    (_event, agentId) => {
      currentViewingAgentId = agentId;
      notificationDecider.setViewingAgent(agentId);
      if (agentId) {
        const tracked = trackedTrayAgents.get(agentId);
        if (tracked) {
          tracked.hasUnread = false;
          tracked.unreadCount = 0;
          if (tracked.name) toastManager.dismissByTitle(tracked.name);
        }
        toastManager.dismissByAgent(agentId);
        syncTrackedAgentAttention();
      }
    },
  );
  secureIpc.handleValidated(IPC.WINDOW_OPEN_POPOUT, IPC_ARG_SCHEMAS[IPC.WINDOW_OPEN_POPOUT], (_event, agentId) =>
    openPopoutWindow(agentId),
  );
  secureIpc.handle(IPC.WINDOW_TOGGLE_SPOTLIGHT, () => toggleSpotlight());
  secureIpc.handle(IPC.WINDOW_HIDE_SPOTLIGHT, () => hideSpotlight());
  secureIpc.handleValidated(
    IPC.WINDOW_SHOW_CONTEXT_MENU,
    IPC_ARG_SCHEMAS[IPC.WINDOW_SHOW_CONTEXT_MENU],
    (event, req) =>
      showProgrammaticContextMenu(event.sender, req, {
        getActiveAgentId: () => currentViewingAgentId,
        getLanguage: () => currentLanguage,
        onOpenPopout: (agentId) => {
          void openPopoutWindow(agentId).catch(() => undefined);
        },
        allowInspect: !app.isPackaged || process.env.ROKBOT_ENABLE_INSPECT === '1',
      }),
  );

  secureIpc.handleValidated(IPC.FILES_SAVE, IPC_ARG_SCHEMAS[IPC.FILES_SAVE], async (event, req) => {
    const win = BrowserWindow.fromWebContents(event.sender) ?? mainWindow;
    if (!win || win.isDestroyed()) return null;
    const result = await dialog.showSaveDialog(win, {
      defaultPath: req.defaultName,
      filters: req.filters,
    });
    if (result.canceled || !result.filePath) return null;
    await fs.writeFile(result.filePath, Buffer.from(req.dataBase64, 'base64'));
    recordDownloadedPath(result.filePath);
    return result.filePath;
  });

  secureIpc.handleValidated(IPC.FILES_SAVE_BATCH, IPC_ARG_SCHEMAS[IPC.FILES_SAVE_BATCH], async (event, req) => {
    const win = BrowserWindow.fromWebContents(event.sender) ?? mainWindow;
    if (!win || win.isDestroyed()) return null;
    const result = await dialog.showOpenDialog(win, {
      properties: ['openDirectory', 'createDirectory'],
    });
    if (result.canceled || result.filePaths.length === 0) return null;
    const chosenDir = result.filePaths[0]!;
    await fs.mkdir(chosenDir, { recursive: true });
    const usedNames = new Set<string>();
    const savedPaths: string[] = [];
    for (let i = 0; i < req.files.length; i += 1) {
      const item = req.files[i]!;
      const safeName = sanitizeBatchFileName(item.defaultName, usedNames, i);
      const outPath = await pickAvailableBatchPath(chosenDir, safeName);
      await fs.writeFile(outPath, Buffer.from(item.dataBase64, 'base64'));
      recordDownloadedPath(outPath);
      savedPaths.push(outPath);
    }
    return { dirPath: chosenDir, savedPaths, count: savedPaths.length };
  });

  secureIpc.handleValidated(
    IPC.FILES_SHOW_IN_FOLDER,
    IPC_ARG_SCHEMAS[IPC.FILES_SHOW_IN_FOLDER],
    (_event, filePath) => {
      const abs = path.resolve(filePath);
      if (!recentDownloadedPaths.has(abs)) return false;
      shell.showItemInFolder(abs);
      return true;
    },
  );

  secureIpc.handleValidated(
    IPC.FILES_OPEN_PATH,
    IPC_ARG_SCHEMAS[IPC.FILES_OPEN_PATH],
    async (_event, filePath) => {
      const abs = path.resolve(filePath);
      if (!recentDownloadedPaths.has(abs)) return false;
      const err = await shell.openPath(abs);
      return !err;
    },
  );

  secureIpc.handleValidated(IPC.EXEC_RUN, IPC_ARG_SCHEMAS[IPC.EXEC_RUN], (_event, req) =>
    executeLocalCommand(req, { userDataDir, permissionStore: localPermissions }),
  );

  secureIpc.handle(IPC.LOCAL_TOOL_GET_PERMISSION, () => localPermissions.getPermission());
  secureIpc.handleValidated(
    IPC.LOCAL_TOOL_SET_PERMISSION,
    IPC_ARG_SCHEMAS[IPC.LOCAL_TOOL_SET_PERMISSION],
    async (_event, mode) => {
      const prev = await localPermissions.getPermission();
      const activeAccount = await credentialStore.getActiveAccount();
      hostSettingsPermSyncSeq += 1;
      cuaRelay.markPermissionSyncedForAccount(activeAccount?.id);
      const next = await localPermissions.setPermission(mode);
      if (activeAccount) {
        try {
          await hostBridge.rpc('setHostSettings', {
            localToolPermission: next,
            localToolPermissionMachineId: cuaRelay.getEffectiveMachineId(activeAccount),
          });
        } catch (err) {
          await localPermissions.setPermission(prev).catch(() => undefined);
          throw err;
        }
        void cuaRelay.registerNow().catch(() => undefined);
        cuaRelay.refreshLegacyCatalog();
        cuaRelay.start();
      }
      return next;
    },
  );
  secureIpc.handleValidated(
    IPC.LOCAL_TOOL_RECORD_APPROVAL,
    IPC_ARG_SCHEMAS[IPC.LOCAL_TOOL_RECORD_APPROVAL],
    (_event, input) => localPermissions.recordApproval(input),
  );
  secureIpc.handle(IPC.LOCAL_TOOL_CLEAR_APPROVALS, () => localPermissions.clearApprovals());
  secureIpc.handle(IPC.LOCAL_TOOL_LIST_STANDING_GRANTS, () => localPermissions.listStandingGrants());

  secureIpc.handle(IPC.PLUGINS_LIST, () => [cuaDriver.listPluginDescriptor(), ...pluginHost.listPublic()]);
  secureIpc.handleValidatedTuple(
    IPC.PLUGINS_CALL_TOOL,
    IPC_ARG_SCHEMAS[IPC.PLUGINS_CALL_TOOL],
    (_event, pluginId, tool, input) => {
      if (pluginId === CUA_PLUGIN_ID) {
        return cuaDriver.executeCommand(tool, (input && typeof input === 'object' ? input : {}) as Record<string, unknown>);
      }
      return pluginHost.callTool(pluginId, tool, input);
    },
  );
  secureIpc.handleValidatedTuple(
    IPC.PLUGINS_RUN_ACTION,
    IPC_ARG_SCHEMAS[IPC.PLUGINS_RUN_ACTION],
    (_event, pluginId, actionId, payload) => {
      if (pluginId === CUA_PLUGIN_ID) {
        if (actionId === 'emergency-stop') return cuaDriver.emergencyStop('plugin-action');
        if (actionId === 'reset-emergency-stop') return cuaDriver.resetEmergencyStop();
        if (actionId === 'toggle') {
          const next = Boolean((payload as { enabled?: boolean } | undefined)?.enabled);
          return cuaDriver.setEnabled(next);
        }
        return cuaDriver.getStatus();
      }
      return pluginHost.runAction(pluginId, actionId, payload);
    },
  );

  secureIpc.handle(IPC.CUA_STATUS, () => cuaDriver.getStatus());
  secureIpc.handleValidated(IPC.CUA_SET_ENABLED, IPC_ARG_SCHEMAS[IPC.CUA_SET_ENABLED], async (_event, enabled) => {
    const snap = await cuaDriver.setEnabled(enabled);
    void cuaRelay.registerNow().catch(() => undefined);
    cuaRelay.refreshLegacyCatalog();
    return snap;
  });
  secureIpc.handle(IPC.CUA_DISPLAYS, () => cuaDriver.getDisplays());
  secureIpc.handle(IPC.CUA_PERMISSIONS, () => cuaDriver.getPermissions());
  secureIpc.handleValidated(
    IPC.CUA_OPEN_PERMISSION_SETTINGS,
    IPC_ARG_SCHEMAS[IPC.CUA_OPEN_PERMISSION_SETTINGS],
    (_event, kind) => cuaDriver.openPermissionSettings(kind),
  );
  secureIpc.handleValidatedTuple(
    IPC.CUA_EXECUTE,
    IPC_ARG_SCHEMAS[IPC.CUA_EXECUTE],
    (_event, actionOrTool, args) => cuaDriver.executeCommand(actionOrTool, args ?? {}),
  );
  secureIpc.handleValidated(IPC.CUA_SCREENSHOT, IPC_ARG_SCHEMAS[IPC.CUA_SCREENSHOT], (_event, opts) =>
    cuaDriver.executeCommand('cua_screenshot', opts ?? {}),
  );
  secureIpc.handleValidated(IPC.CUA_UI_TREE, IPC_ARG_SCHEMAS[IPC.CUA_UI_TREE], (_event, opts) =>
    cuaDriver.executeCommand('cua_ui_tree', opts ?? {}),
  );
  secureIpc.handle(IPC.CUA_ACTION_LOG, () => cuaDriver.getActionLog());
  secureIpc.handleValidated(IPC.CUA_EMERGENCY_STOP, IPC_ARG_SCHEMAS[IPC.CUA_EMERGENCY_STOP], (_event, reason) =>
    cuaDriver.emergencyStop(reason),
  );
  secureIpc.handle(IPC.CUA_RESET_EMERGENCY_STOP, () => cuaDriver.resetEmergencyStop());

  secureIpc.handle(IPC.CODEX_STATUS, () => probeCodexCli());

  const codingWorkbench = new CodingWorkbenchService(app.getPath('userData'), (event) => {
    broadcastToAllRenderers(IPC.WORKBENCH_EVENT, event);
  });
  secureIpc.handle(IPC.WORKBENCH_SNAPSHOT, () => codingWorkbench.getSnapshot());
  secureIpc.handleValidated(IPC.WORKBENCH_DETECT_ENGINES, IPC_ARG_SCHEMAS[IPC.WORKBENCH_DETECT_ENGINES], (_e, force) =>
    codingWorkbench.detectEngines(Boolean(force)),
  );
  secureIpc.handle(IPC.WORKBENCH_PICK_PROJECT, async () => {
    const res = await dialog.showOpenDialog({
      properties: ['openDirectory'],
      title: '选择项目文件夹',
    });
    if (res.canceled || !res.filePaths[0]) return null;
    return codingWorkbench.addProject(res.filePaths[0]);
  });
  secureIpc.handleValidated(IPC.WORKBENCH_ADD_PROJECT, IPC_ARG_SCHEMAS[IPC.WORKBENCH_ADD_PROJECT], (_e, dirPath) =>
    codingWorkbench.addProject(dirPath),
  );
  secureIpc.handleValidated(IPC.WORKBENCH_REMOVE_PROJECT, IPC_ARG_SCHEMAS[IPC.WORKBENCH_REMOVE_PROJECT], (_e, projectId) =>
    codingWorkbench.removeProject(projectId),
  );
  secureIpc.handleValidated(IPC.WORKBENCH_CREATE_THREAD, IPC_ARG_SCHEMAS[IPC.WORKBENCH_CREATE_THREAD], (_e, input) =>
    codingWorkbench.createThread(input),
  );
  secureIpc.handleValidated(IPC.WORKBENCH_DELETE_THREAD, IPC_ARG_SCHEMAS[IPC.WORKBENCH_DELETE_THREAD], (_e, threadId) =>
    codingWorkbench.deleteThread(threadId),
  );
  secureIpc.handleValidated(IPC.WORKBENCH_SEND_TURN, IPC_ARG_SCHEMAS[IPC.WORKBENCH_SEND_TURN], (_e, input) =>
    codingWorkbench.sendTurn(input),
  );
  secureIpc.handleValidated(IPC.WORKBENCH_INTERRUPT, IPC_ARG_SCHEMAS[IPC.WORKBENCH_INTERRUPT], (_e, threadId) =>
    codingWorkbench.interruptThread(threadId),
  );
  secureIpc.handleValidated(
    IPC.WORKBENCH_RESOLVE_APPROVAL,
    IPC_ARG_SCHEMAS[IPC.WORKBENCH_RESOLVE_APPROVAL],
    (_e, payload) => codingWorkbench.resolveApproval(payload.approvalId, payload.decision),
  );
  secureIpc.handleValidated(IPC.WORKBENCH_GET_DIFF, IPC_ARG_SCHEMAS[IPC.WORKBENCH_GET_DIFF], (_e, threadId) =>
    codingWorkbench.getDiff(threadId),
  );
  secureIpc.handleValidated(IPC.WORKBENCH_DISCARD_FILE, IPC_ARG_SCHEMAS[IPC.WORKBENCH_DISCARD_FILE], (_e, payload) =>
    codingWorkbench.discardFile(payload.threadId, payload.filePath),
  );
  secureIpc.handleValidated(IPC.WORKBENCH_COMMIT, IPC_ARG_SCHEMAS[IPC.WORKBENCH_COMMIT], (_e, payload) =>
    codingWorkbench.commit(payload.threadId, payload.message),
  );
  secureIpc.handleValidated(IPC.WORKBENCH_RUN_COMMAND, IPC_ARG_SCHEMAS[IPC.WORKBENCH_RUN_COMMAND], (_e, payload) =>
    codingWorkbench.runCommand(payload.threadId, payload.command),
  );
  app.once('before-quit', () => codingWorkbench.dispose());

  secureIpc.handle(IPC.TAILCAT_STATUS, () => tailcat.getStatus());
  secureIpc.handleValidated(
    IPC.TAILCAT_SET_ENABLED,
    IPC_ARG_SCHEMAS[IPC.TAILCAT_SET_ENABLED],
    async (_event, enabled: boolean) => {
      await runtimeSettingsStore.setTailcatEnabled(enabled);
      const next = await tailcat.setEnabled(enabled);
      if (enabled) {
        const active = await credentialStore.getActiveAccount();
        await tailcat.syncAccount(active).catch(() => undefined);
      }
      hostBridge.restartStreams();
      cuaRelay.reconnect();
      return tailcat.getStatus() ?? next;
    },
  );

  tailcat.setOnReady(() => {
    hostBridge.restartStreams();
    cuaRelay.reconnect();
    agyRemoteService.reconnect();
  });

  await pluginHost.reload();
  await tailcat.start();
  void credentialStore
    .getActiveAccount()
    .then((active) => tailcat.syncAccount(active))
    .catch(() => undefined);

  // Multi-display bounds clamping via screen.getAllDisplays() on restore.
  const savedThemeSource = runtimeSettingsStore.getThemeSource();
  if (savedThemeSource) {
    nativeTheme.themeSource = savedThemeSource;
  }
  const displays = screen.getAllDisplays().map((d) => d.workArea);
  const bounds = await windowStateStore.load(displays);
  const chromeOpts = buildFramelessChromeOptions(desktopPlatform(), nativeTheme.shouldUseDarkColors);

  mainWindow = new BrowserWindow({
    x: bounds.x,
    y: bounds.y,
    width: bounds.width,
    height: bounds.height,
    minWidth: 520,
    minHeight: 480,
    show: false,
    title: 'RokBot',
    icon: windowIcon.isEmpty() ? undefined : windowIcon,
    ...chromeOpts,
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: runtimeSettingsStore.get().spellCheckEnabled,
    },
  });

  mainWindow.webContents.session.setSpellCheckerEnabled(runtimeSettingsStore.get().spellCheckEnabled);

  // Strip X-Frame-Options / CSP frame-ancestors and relax SameSite for active Host / Tailcat /vnc/*,
  // plugin UI (/plugins/agy-remote/*, /plugin-ui/*, /local/plugins/*/ui), and local AGY embedded proxy responses
  // so cookies & sub-resources (CSS/JS/SVG/WS) persist cleanly inside Electron cross-site iframes.
  mainWindow.webContents.session.webRequest.onHeadersReceived((details, callback) => {
    const responseHeaders = details.responseHeaders;
    const isVnc = details.url.includes('/vnc/');
    const isPluginUi =
      details.url.includes('/plugins/') ||
      details.url.includes('/plugin-ui/') ||
      details.url.includes('/local/plugins/');
    const isLocalAgy = isLocalAgyUrl(details.url);
    if (!responseHeaders || (!isVnc && !isPluginUi && !isLocalAgy)) {
      callback({ responseHeaders });
      return;
    }
    const vncAuth = isVnc ? hostBridge.getVncRequestAuthHeaders(details.url) : null;
    const pluginAuth = !vncAuth && isPluginUi ? hostBridge.getPluginUiRequestAuthHeaders(details.url) : null;
    if (!vncAuth && !pluginAuth && !isLocalAgy) {
      callback({ responseHeaders });
      return;
    }
    const filtered: Record<string, string[]> = {};
    for (const [k, v] of Object.entries(responseHeaders)) {
      const lower = k.toLowerCase();
      if (lower === 'x-frame-options') continue;
      if (lower === 'content-security-policy' && Array.isArray(v)) {
        filtered[k] = v
          .map((policy) =>
            policy
              .split(';')
              .map((dir) => dir.trim())
              .filter((dir) => dir && !/^frame-ancestors\b/i.test(dir))
              .join('; '),
          )
          .filter(Boolean);
        continue;
      }
      if (lower === 'set-cookie' && Array.isArray(v)) {
        if (vncAuth) {
          const isHttps = details.url.startsWith('https://');
          filtered[k] = v.map((cookie) => {
            if (!/rokbot_vnc_/i.test(cookie)) return cookie;
            const stripped = cookie.replace(/;\s*SameSite=[^;]*/gi, '');
            if (isHttps) {
              const withSameSite = `${stripped}; SameSite=None`;
              return /;\s*Secure\b/i.test(withSameSite) ? withSameSite : `${withSameSite}; Secure`;
            }
            return stripped.replace(/;\s*Secure\b/gi, '');
          });
        } else {
          pluginCookieJar.captureSetCookieHeaders(details.url, v);
          filtered[k] = v.map((cookie) => rewritePluginSetCookieHeader(cookie, details.url));
        }
        continue;
      }
      filtered[k] = v;
    }
    callback({ responseHeaders: filtered });
  });

  // Rewrite Origin header for /local/voice/ WebSockets so Legacy Host accepts Electron desktop connections,
  // and handle /vnc/*, plugin UI, and local AGY auth, cookies & Origin so HTTP assets and WebSockets persist cleanly.
  mainWindow.webContents.session.webRequest.onBeforeSendHeaders(
    { urls: ['ws://*/*', 'wss://*/*', 'http://*/*', 'https://*/*'] },
    (details, callback) => {
      const maybeVoice = details.url.includes('/local/voice/');
      const maybeVnc = details.url.includes('/vnc/');
      const maybePluginUi =
        details.url.includes('/plugins/') ||
        details.url.includes('/plugin-ui/') ||
        details.url.includes('/local/plugins/');
      const isLocalAgy = isLocalAgyUrl(details.url);
      if (!maybeVoice && !maybeVnc && !maybePluginUi && !isLocalAgy) {
        callback({ requestHeaders: details.requestHeaders });
        return;
      }
      try {
        const parsed = new URL(details.url);
        if (parsed.pathname.includes('/local/voice/')) {
          const requestHeaders = { ...details.requestHeaders };
          for (const key of Object.keys(requestHeaders)) {
            if (key.toLowerCase() === 'origin') {
              requestHeaders[key] = 'file://';
            }
          }
          callback({ requestHeaders });
          return;
        }
        if (parsed.pathname.startsWith('/vnc/')) {
          const vncAuth = hostBridge.getVncRequestAuthHeaders(details.url);
          if (vncAuth) {
            const requestHeaders = { ...details.requestHeaders };
            if (vncAuth.cookie) {
              const existingKey = Object.keys(requestHeaders).find((k) => k.toLowerCase() === 'cookie');
              const existingVal = existingKey ? requestHeaders[existingKey] : '';
              if (!existingVal || !/rokbot_vnc_/i.test(existingVal)) {
                requestHeaders[existingKey ?? 'Cookie'] = existingVal
                  ? `${existingVal}; ${vncAuth.cookie}`
                  : vncAuth.cookie;
              }
            }
            if (vncAuth.hasTicket) {
              for (const key of Object.keys(requestHeaders)) {
                if (key.toLowerCase() === 'authorization') {
                  delete requestHeaders[key];
                }
              }
            } else if (vncAuth.authorization) {
              const hasAuth = Object.keys(requestHeaders).some((k) => k.toLowerCase() === 'authorization');
              if (!hasAuth) {
                requestHeaders.Authorization = vncAuth.authorization;
              }
            }
            const isWs = parsed.protocol === 'ws:' || parsed.protocol === 'wss:';
            const isLoopback =
              parsed.hostname === '127.0.0.1' ||
              parsed.hostname === 'localhost' ||
              parsed.hostname === '[::1]';
            const httpProto =
              parsed.protocol === 'wss:' ? 'https:' : parsed.protocol === 'ws:' ? 'http:' : parsed.protocol;
            const targetOrigin = `${httpProto}//${parsed.host}`;
            for (const key of Object.keys(requestHeaders)) {
              if (key.toLowerCase() === 'origin') {
                if (isWs && isLoopback) {
                  delete requestHeaders[key];
                } else {
                  requestHeaders[key] = targetOrigin;
                }
              }
            }
            callback({ requestHeaders });
            return;
          }
        }
        if (isLocalAgy) {
          const requestHeaders = { ...details.requestHeaders };
          const cookieKey = Object.keys(requestHeaders).find((k) => k.toLowerCase() === 'cookie');
          const mergedCookie = pluginCookieJar.buildMergedCookieHeader(
            details.url,
            cookieKey ? requestHeaders[cookieKey] : undefined,
          );
          if (mergedCookie) {
            requestHeaders[cookieKey ?? 'Cookie'] = mergedCookie;
          }
          const isWs = parsed.protocol === 'ws:' || parsed.protocol === 'wss:';
          if (isWs) {
            for (const key of Object.keys(requestHeaders)) {
              if (key.toLowerCase() === 'origin') {
                delete requestHeaders[key];
              }
            }
          }
          callback({ requestHeaders });
          return;
        }
        if (maybePluginUi) {
          const pluginAuth = hostBridge.getPluginUiRequestAuthHeaders(details.url);
          if (pluginAuth) {
            const requestHeaders = { ...details.requestHeaders };
            const cookieKey = Object.keys(requestHeaders).find((k) => k.toLowerCase() === 'cookie');
            const mergedCookie = pluginCookieJar.buildMergedCookieHeader(
              details.url,
              cookieKey ? requestHeaders[cookieKey] : undefined,
            );
            if (mergedCookie) {
              requestHeaders[cookieKey ?? 'Cookie'] = mergedCookie;
            }
            if (pluginAuth.authorization) {
              const hasAuth = Object.keys(requestHeaders).some((k) => k.toLowerCase() === 'authorization');
              if (!hasAuth) {
                requestHeaders.Authorization = pluginAuth.authorization;
              }
            }
            const isWs = parsed.protocol === 'ws:' || parsed.protocol === 'wss:';
            const isLoopback =
              parsed.hostname === '127.0.0.1' ||
              parsed.hostname === 'localhost' ||
              parsed.hostname === '[::1]';
            const httpProto =
              parsed.protocol === 'wss:' ? 'https:' : parsed.protocol === 'ws:' ? 'http:' : parsed.protocol;
            const targetOrigin = `${httpProto}//${parsed.host}`;
            for (const key of Object.keys(requestHeaders)) {
              if (key.toLowerCase() === 'origin') {
                if (isWs && isLoopback) {
                  delete requestHeaders[key];
                } else {
                  requestHeaders[key] = targetOrigin;
                }
              }
            }
            callback({ requestHeaders });
            return;
          }
        }
      } catch {
        // ignore invalid URL
      }
      callback({ requestHeaders: details.requestHeaders });
    },
  );

  // Present native Save As dialogs for downloads and emit completion/failure results to UI & toast window.
  const dlSession = session.defaultSession as typeof session.defaultSession & {
    __rokbotWillDownloadAttached?: boolean;
  };
  if (!dlSession.__rokbotWillDownloadAttached) {
    dlSession.__rokbotWillDownloadAttached = true;
    dlSession.on('will-download', (_event, item) => {
      const downloadId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const suggestedName = sanitizeDownloadFilename(item.getFilename());
      if (!isHeadlessSmoke) {
        try {
          const defaultPath = path.join(app.getPath('downloads'), suggestedName);
          item.setSaveDialogOptions({
            title: currentLanguage.startsWith('zh') ? '保存文件' : 'Save File',
            defaultPath,
          });
        } catch {
          // ignore if downloads path unavailable
        }
      }
      item.once('done', (_doneEvent, state) => {
        if (state === 'completed') {
          const savePath = item.getSavePath();
          const fileName = savePath ? path.basename(savePath) : suggestedName;
          if (savePath) recordDownloadedPath(savePath);
          broadcastToAllRenderers(IPC.FILES_DOWNLOAD_EVENT, {
            id: downloadId,
            state: 'completed',
            fileName,
            ...(savePath ? { savePath } : {}),
            totalBytes: item.getReceivedBytes(),
          });
          if (!isHeadlessSmoke) {
            try {
              toastManager.show({
                id: `download-${downloadId}`,
                title: currentLanguage.startsWith('zh') ? '文件下载完成' : 'Download Complete',
                body:
                  currentLanguage.startsWith('zh')
                    ? `${fileName} — 点击在文件夹中显示`
                    : `${fileName} — Click to show in folder`,
                appIconPath: resolveIconAsset(assetsDir, 'rokbot-icon-128.png'),
                onClick: () => {
                  if (savePath) shell.showItemInFolder(savePath);
                },
              });
            } catch {
              // ignore toast errors
            }
          }
        } else if (state === 'interrupted') {
          broadcastToAllRenderers(IPC.FILES_DOWNLOAD_EVENT, {
            id: downloadId,
            state: 'interrupted',
            fileName: suggestedName,
          });
        }
      });
    });
  }

  // Inject RokBot's VNC embed bridge and hide stock noVNC chrome inside trusted Host /vnc/ viewer subframes.
  mainWindow.webContents.on('did-frame-finish-load', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    const frames = mainWindow.webContents.mainFrame?.framesInSubtree ?? [];
    for (const frame of frames) {
      if (frame === mainWindow.webContents.mainFrame) continue;
      if (!isVncViewerFrameUrl(frame.url)) continue;
      if (!hostBridge.getVncRequestAuthHeaders(frame.url)) continue;
      const bridgeAssets = loadVncEmbedBridgeAssets();
      const code = bridgeAssets
        ? buildVncSubframeInjectionCode(bridgeAssets)
        : buildVncFallbackStyleInjectionCode();
      void frame.executeJavaScript(code).catch(() => undefined);
    }
  });

  nativeTheme.on('updated', () => {
    applyTitleBarOverlayTone(nativeTheme.shouldUseDarkColors ? 'dark' : 'light');
  });

  if (bounds.isMaximized) {
    mainWindow.maximize();
  }

  const persistBounds = () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    const isMaximized = mainWindow.isMaximized();
    const b = mainWindow.getNormalBounds();
    void windowStateStore.save({ ...b, isMaximized }).catch(() => {});
  };

  let boundsTimer: ReturnType<typeof setTimeout> | null = null;
  const scheduleBoundsSave = () => {
    if (boundsTimer) clearTimeout(boundsTimer);
    boundsTimer = setTimeout(persistBounds, 250);
  };

  mainWindow.on('resize', scheduleBoundsSave);
  mainWindow.on('move', scheduleBoundsSave);
  attachWindowNavigationAndState(mainWindow);

  let windowInactiveAtMs = 0;
  const clearActiveChatNotificationsOnShowOrFocus = () => {
    if (blurIdleTimer) {
      clearTimeout(blurIdleTimer);
      blurIdleTimer = null;
    }
    const inactiveMs = windowInactiveAtMs > 0 ? Date.now() - windowInactiveAtMs : 0;
    windowInactiveAtMs = 0;
    hostBridge.setForeground(true);
    if (inactiveMs >= 5 * 60_000 || (inactiveMs >= 30_000 && !hostBridge.isEventsStreamHealthy(20_000))) {
      void tailcat.ensureHealthyOnWake().catch(() => undefined);
    }
    notificationDecider.setWindowFocused(true);
    if (currentViewingAgentId) {
      const tracked = trackedTrayAgents.get(currentViewingAgentId);
      if (tracked) {
        tracked.hasUnread = false;
        tracked.unreadCount = 0;
        if (tracked.name) toastManager.dismissByTitle(tracked.name);
      }
      toastManager.dismissByAgent(currentViewingAgentId);
      const anyOtherUnread = Array.from(trackedTrayAgents.values()).some(
        (a) => !a.isHiddenFromSidebar && (a.hasUnread || (a.unreadCount ?? 0) > 0 || a.pendingApproval),
      );
      if (!anyOtherUnread) {
        trayBadgeCoordinator.clearFromSseNotificationsRead();
      }
      syncTrackedAgentAttention();
    }
    mainWindow?.webContents.send(IPC.WINDOW_FOCUS_CHANGED, true);
  };

  mainWindow.on('focus', clearActiveChatNotificationsOnShowOrFocus);
  mainWindow.on('show', clearActiveChatNotificationsOnShowOrFocus);

  const handleWindowInactive = (startIdleTimer: boolean) => {
    if (windowInactiveAtMs === 0) {
      windowInactiveAtMs = Date.now();
    }
    hostBridge.setForeground(false);
    notificationDecider.setWindowFocused(false);
    mainWindow?.webContents.send(IPC.WINDOW_FOCUS_CHANGED, false);
    if (!startIdleTimer) return;
    // Debounced idle guard: do not trigger update relaunch when switching to Spotlight/Popout/dialogs.
    if (blurIdleTimer) clearTimeout(blurIdleTimer);
    blurIdleTimer = setTimeout(() => {
      blurIdleTimer = null;
      const anyFocused = BrowserWindow.getAllWindows().some((w) => !w.isDestroyed() && w.isFocused());
      if (!anyFocused) {
        void updater.onAppIdle().catch(() => undefined);
      }
    }, 1500);
    blurIdleTimer.unref?.();
  };

  mainWindow.on('blur', () => handleWindowInactive(true));
  mainWindow.on('hide', () => handleWindowInactive(false));
  mainWindow.on('minimize', () => handleWindowInactive(false));

  // Tray residency: closing the window hides to tray unless quitting (disabled in smoke mode).
  mainWindow.on('close', (event) => {
    persistBounds();
    if (!isQuitting && !isHeadlessSmoke && trayController) {
      event.preventDefault();
      mainWindow?.hide();
    }
  });

  const emitMenuCommand = (cmd: DesktopMenuCommand) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send(IPC.NAV_MENU_COMMAND, cmd);
    }
  };

  const quitApp = () => {
    isQuitting = true;
    app.quit();
  };

  const triggerCuaEmergencyStop = () => {
    void cuaDriver.emergencyStop('shortcut-or-tray').then(() => {
      emitMenuCommand('cua-emergency-stop');
    });
  };

  const triggerCheckForUpdates = () => {
    const state = updater.getState();
    if (state.status === 'downloaded') {
      void updater.quitAndInstall();
    } else if (state.available) {
      void updater.installUpdate();
    } else {
      void updater.checkForUpdates();
    }
  };

  if (!isHeadlessSmoke) {
    trayController = createTrayController({
      iconPath: resolveIconAsset(assetsDir, process.platform === 'darwin' ? 'trayTemplate.png' : 'rokbot-icon-64.png'),
      attentionIconPath: process.platform === 'darwin' ? resolveIconAsset(assetsDir, 'trayAttentionTemplate.png') : undefined,
      updatingIconPath: process.platform === 'darwin' ? resolveIconAsset(assetsDir, 'trayUpdatingTemplate.png') : undefined,
      onShowWindow: showAndFocusMainWindow,
      onToggleSpotlight: () => {
        void toggleSpotlight().catch(() => undefined);
      },
      onCheckForUpdates: triggerCheckForUpdates,
      onMenuCommand: emitMenuCommand,
      onOpenAgent: openAgentInMainWindow,
      onOpenHostAdmin: () => {
        void openHostAdminConsole().catch(() => undefined);
      },
      onCuaEmergencyStop: triggerCuaEmergencyStop,
      onQuit: quitApp,
    });
    if (process.platform === 'darwin' && app.dock?.setMenu) {
      dockMenuSyncedRef = () => {
        const dockSig = `${currentLanguage}\x1f${currentAccountIsAdmin ? '1' : '0'}\x1f${currentAttentionBots.map((b) => `${b.id}:${b.label}`).join('|')}`;
        if (dockSig === lastDockMenuSignature) return;
        lastDockMenuSignature = dockSig;
        app.dock?.setMenu(
          Menu.buildFromTemplate(
            buildDockMenuTemplate({
              onShowWindow: showAndFocusMainWindow,
              onToggleSpotlight: () => {
                void toggleSpotlight().catch(() => undefined);
              },
              onMenuCommand: emitMenuCommand,
              onOpenAgent: openAgentInMainWindow,
              onOpenHostAdmin: () => {
                void openHostAdminConsole().catch(() => undefined);
              },
              attentionBots: currentAttentionBots,
              language: currentLanguage,
              isAdmin: currentAccountIsAdmin,
            }),
          ),
        );
      };
      dockMenuSyncedRef();
    }
    void credentialStore.getActiveAccount().then((acc) => {
      currentAccountIsAdmin = acc?.user?.role?.toLowerCase() === 'admin';
      syncTrayStatus();
      installApplicationMenu(
        emitMenuCommand,
        quitApp,
        triggerCuaEmergencyStop,
        () => {
          void openHostAdminConsole().catch(() => undefined);
        },
        () => {
          void toggleSpotlight().catch(() => undefined);
        },
        triggerCheckForUpdates,
        currentLanguage,
        currentAccountIsAdmin,
      );
    }).catch(() => undefined);
    syncTrayStatus();

    try {
      globalShortcut.register('CmdOrCtrl+Shift+.', triggerCuaEmergencyStop);
    } catch {
      // ignore if shortcut already bound by OS
    }
    try {
      globalShortcut.register('CmdOrCtrl+Shift+Space', () => {
        void toggleSpotlight().catch(() => undefined);
      });
    } catch {
      // ignore if shortcut already bound by OS
    }

    // Start 3600s (1h) periodic update check interval.
    updater.startPeriodicChecks(UPDATE_CHECK_INTERVAL_MS);
  }

  installApplicationMenu(
    emitMenuCommand,
    quitApp,
    triggerCuaEmergencyStop,
    () => {
      void openHostAdminConsole().catch(() => undefined);
    },
    () => {
      void toggleSpotlight().catch(() => undefined);
    },
    triggerCheckForUpdates,
    currentLanguage,
    currentAccountIsAdmin,
  );

  // Wake SSE/daemon connections immediately on system resume or screen unlock.
  const handlePowerWake = () => {
    broadcastToAllRenderers(IPC.POWER_RESUME);
    hostBridge.restartStreams();
    void tailcat.ensureHealthyOnWake().catch(() => undefined);
    void credentialStore.getActiveAccount().then((acc) => {
      if (acc) {
        cuaRelay.reconnect();
      }
    });
  };
  try {
    powerMonitor.on('resume', handlePowerWake);
    powerMonitor.on('unlock-screen', handlePowerWake);
  } catch {
    // ignore in headless/non-supported test environments
  }

  mainWindow.once('ready-to-show', () => {
    if (!isHeadlessSmoke) {
      mainWindow?.show();
    }
  });

  if (isHeadlessSmoke) {
    mainWindow.webContents.once('did-fail-load', (_e, code, desc) => {
      console.error(`[headless-smoke] did-fail-load (${code}): ${desc}`);
      process.exitCode = 1;
      isQuitting = true;
      app.quit();
    });
    mainWindow.webContents.once('did-finish-load', () => {
      setTimeout(() => {
        void (async () => {
          try {
            if (!mainWindow || mainWindow.isDestroyed()) {
              throw new Error('MainWindow destroyed before smoke check');
            }
            const res = (await mainWindow.webContents.executeJavaScript(`(() => {
              const bridgeOk = Boolean(window.rokbot && window.rokbot.version === 1);
              const rootEl = document.getElementById('root');
              const rootChildren = rootEl ? rootEl.childElementCount : 0;
              const isStub = Boolean(document.getElementById('app') && document.body?.textContent?.includes('RokBot Desktop Shell'));
              return { bridgeOk, rootChildren, isStub, url: window.location.href };
            })()`)) as { bridgeOk: boolean; rootChildren: number; isStub: boolean; url: string };
            if (!res.bridgeOk) {
              throw new Error(`window.rokbot bridge missing or invalid: ${JSON.stringify(res)}`);
            }
            if (res.isStub || res.rootChildren === 0) {
              throw new Error(`Renderer DOM check failed (expected mounted #root): ${JSON.stringify(res)}`);
            }
            console.log(`[headless-smoke] Verified bridge v1 + mounted #root (${res.rootChildren} nodes) at ${res.url}`);
          } catch (err) {
            console.error('[headless-smoke] Verification failed:', err);
            process.exitCode = 1;
          } finally {
            isQuitting = true;
            app.quit();
          }
        })();
      }, 450);
    });
  }

  await mainWindow.loadURL(resolveBaseAppUrl());

  if (!isHeadlessSmoke) {
    void stablePluginProxy.start().catch(() => undefined);
    void credentialStore.getActiveAccount().then((acc) => {
      if (acc) {
        void cuaRelay.registerNow().catch(() => undefined);
        cuaRelay.start();
        void agyRemoteService.start().catch(() => undefined);
      }
    });
  }

  app.on('activate', () => {
    showAndFocusMainWindow();
  });

  app.on('before-quit', () => {
    isQuitting = true;
    clearWinFocusTimers();
    if (blurIdleTimer) {
      clearTimeout(blurIdleTimer);
      blurIdleTimer = null;
    }
    updater.stopPeriodicChecks();
    cuaRelay.stop();
    void agyRemoteService.stop();
    void stablePluginProxy.stop();
    hostBridge.stopAllStreams();
    void pluginHost.closeAll();
    toastManager.destroy();
    void tailcat.stop();
  });

  app.on('will-quit', () => {
    globalShortcut.unregisterAll();
  });

  app.on('window-all-closed', () => {
    if (isHeadlessSmoke || process.platform !== 'darwin' || !trayController) {
      app.quit();
    }
  });
}

void main().catch((err) => {
  // eslint-disable-next-line no-console
  console.error('RokBot desktop startup error:', err);
  app.exit(1);
});
