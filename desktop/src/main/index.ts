import { formatNotificationBannerBody } from '@rokbot/protocol';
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
  type WindowOpenHandlerResponse,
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
import { DesktopCodingWorkbenchRemoteService } from './coding-workbench/remote-server.js';
import { attachWebContentsContextMenu, showProgrammaticContextMenu } from './context-menu.js';
import { CredentialStore } from './credential-store.js';
import { AttachmentStagingManager } from './attachment-staging.js';
import { LiveScreenVisionController } from './live-vision.js';
import { restoreMacDockVisibility } from './macos-dock.js';
import { createPowerWakeHandler } from './power-wake.js';
import { TeachDesktopCaptureController } from './teach-recorder.js';
import {
  defaultSpotlightShortcut,
  parseMediaSourceWindowId,
  resolveDefaultMacCuaHelperPath,
  ScreenPickController,
} from './screen-pick.js';
import { probeWaylandGlobalShortcutsPortal } from './wayland-shortcuts.js';
import {
  DEFAULT_CUA_EMERGENCY_STOP_SHORTCUT,
  GlobalShortcutCoordinator,
  normalizeAccelerator,
  resolveStoredShortcut,
} from './shortcut-manager.js';
import { CuaIndicatorVisibilityController } from './cua-indicator-visibility.js';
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
  CALL_BAR_COMPACT_HEIGHT,
  CALL_BAR_WIDTH,
  clampCallBarPosition,
  clampOrbPosition,
  computeAnchoredCallBarBounds,
  computeAnchoredMountBounds,
  createHiddenCallBarState,
  createShownCallBarState,
  DESKTOP_MOUNT_COMPACT_SIZE,
} from './desktop-mount-geometry.js';
import {
  appendChromiumFeatureSwitch,
  DesktopRuntimeSettingsStore,
  parseSpotlightHoldPickKey,
  readWindowsAutoStartRegistry,
  resolveSpotlightAutoPick,
  syncWindowsAutoStartRegistry,
  type SpotlightHoldPickKey,
  type SpotlightOpenTrigger,
} from './desktop-settings.js';
import { DesktopAgyRemoteService } from './agy-remote.js';
import {
  detectLocalMcpClients,
  installLocalMcpClient,
  uninstallLocalMcpClient,
} from './mcp-installer.js';
import { createClientDeviceId, HostBridge } from './host-bridge.js';
import { clearLegacyMediaMetaCache, serveAttachmentViaRpcChunks } from './legacy-media-stream.js';
import { fetchDesktopLinkPreview } from './link-preview.js';
import {
  buildRokbotAppCspHeader,
  createSecureIpcRegistrar,
  IPC_ARG_SCHEMAS,
  isAllowedMainAppNavigation as isAllowedMainAppNavigationUrl,
  isAllowedSubframeNavigation,
  isTrustedBeforeSendHeadersContext,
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
import {
  LOCAL_PROXY_BOOTSTRAP_PARAM,
  LOCAL_PROXY_TOKEN_HEADER,
  StableLoopbackProxy,
} from './stable-loopback-proxy.js';
import { buildTrayStateSignature, StreamEventCoalescer } from './stream-coalescer.js';
import { getTailcatBinaryName, TailcatManager } from './tailcat.js';
import { ToastWindowManager } from './toast-window.js';
import {
  buildVncFallbackStyleInjectionCode,
  buildVncSubframeInjectionCode,
  isVncViewerFrameUrl,
  loadVncEmbedBridgeAssets,
} from './vnc-bridge.js';
import { detectSystemLanguage, detectSystemLocales, type DesktopLang } from './i18n.js';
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
  buildDesktopMountWindowOptions,
  buildFramelessChromeOptions,
  buildPopoutWindowOptions,
  buildRendererAppUrl,
  buildSpotlightWindowOptions,
  clampSpotlightDragPosition,
  computeSpotlightBounds,
  enforceAuxiliaryWindowSkipTaskbar,
  getSurfaceBackgroundColor,
  getTitleBarOverlayOptions,
  resolveFloatingOverlayWindowType,
  setAuxiliaryWindowFocusable,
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

export type ManagedSessionKind = 'default' | 'shared-browser' | 'oauth';

const APP_SHELL_ALLOWED_PERMISSIONS = new Set([
  'media',
  'display-capture',
  'notifications',
  'clipboard-read',
  'clipboard-sanitized-write',
  'fullscreen',
  'pointerLock',
]);

const HOST_FRAME_ALLOWED_PERMISSIONS = new Set([
  'clipboard-read',
  'clipboard-sanitized-write',
  'fullscreen',
  'pointerLock',
]);

const SHARED_BROWSER_ALLOWED_PERMISSIONS = new Set(['fullscreen']);

/**
 * Evaluates Electron permission requests and checks for managed sessions.
 * Untrusted third-party origins in Shared Browser, OAuth popups, and sandboxed canvases
 * are denied dangerous capabilities (media, geolocation, notifications, clipboard-read, USB/HID/serial, etc.).
 */
export function isSessionPermissionAllowed(params: {
  sessionKind: ManagedSessionKind;
  permission: string;
  requestingUrl: string;
  devUrl?: string | null;
  isTrustedHostOrigin?: (origin: string) => boolean;
}): boolean {
  if (!params.requestingUrl || !params.permission) return false;
  let parsed: URL;
  try {
    parsed = new URL(params.requestingUrl);
  } catch {
    return false;
  }

  if (params.sessionKind === 'oauth') {
    return false;
  }

  if (params.sessionKind === 'shared-browser') {
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return false;
    }
    return SHARED_BROWSER_ALLOWED_PERMISSIONS.has(params.permission);
  }

  const isAppShellOrigin =
    (parsed.protocol === 'rokbot-app:' && parsed.hostname === 'app') ||
    (() => {
      if (!params.devUrl || !isAllowedExternalUrl(params.devUrl)) return false;
      try {
        return parsed.origin === new URL(params.devUrl).origin;
      } catch {
        return false;
      }
    })();

  if (isAppShellOrigin) {
    return APP_SHELL_ALLOWED_PERMISSIONS.has(params.permission);
  }

  if (
    (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
    params.isTrustedHostOrigin?.(parsed.origin)
  ) {
    return HOST_FRAME_ALLOWED_PERMISSIONS.has(params.permission);
  }

  return false;
}

export interface PermissionManagedSessionLike {
  setPermissionRequestHandler: (
    handler:
      | ((
          webContents: WebContents,
          permission: string,
          callback: (permissionGranted: boolean) => void,
          details: { requestingUrl?: string },
        ) => void)
      | null,
  ) => void;
  setPermissionCheckHandler: (
    handler:
      | ((
          webContents: WebContents | null,
          permission: string,
          requestingOrigin: string,
          details: { requestingUrl?: string },
        ) => boolean)
      | null,
  ) => void;
}

/**
 * Registers strict `setPermissionRequestHandler` and `setPermissionCheckHandler` policies
 * on `defaultSession`, `persist:rokbot-shared-browser`, and `ephemeral-oauth`.
 */
export function installSessionPermissionHandlers(options: {
  devUrl?: string | null;
  isTrustedHostOrigin?: (origin: string) => boolean;
  sessions?: {
    defaultSession: PermissionManagedSessionLike;
    sharedBrowserSession: PermissionManagedSessionLike;
    oauthSession: PermissionManagedSessionLike;
  };
}): void {
  const targets: Array<{ kind: ManagedSessionKind; ses: PermissionManagedSessionLike }> = options.sessions
    ? [
        { kind: 'default', ses: options.sessions.defaultSession },
        { kind: 'shared-browser', ses: options.sessions.sharedBrowserSession },
        { kind: 'oauth', ses: options.sessions.oauthSession },
      ]
    : [
        { kind: 'default', ses: session.defaultSession as unknown as PermissionManagedSessionLike },
        {
          kind: 'shared-browser',
          ses: session.fromPartition('persist:rokbot-shared-browser') as unknown as PermissionManagedSessionLike,
        },
        {
          kind: 'oauth',
          ses: session.fromPartition('ephemeral-oauth') as unknown as PermissionManagedSessionLike,
        },
      ];

  for (const { kind, ses } of targets) {
    ses.setPermissionRequestHandler((webContents, permission, callback, details) => {
      const requestingUrl = details?.requestingUrl || webContents?.getURL?.() || '';
      callback(
        isSessionPermissionAllowed({
          sessionKind: kind,
          permission,
          requestingUrl,
          devUrl: options.devUrl,
          isTrustedHostOrigin: options.isTrustedHostOrigin,
        }),
      );
    });
    ses.setPermissionCheckHandler((webContents, permission, requestingOrigin, details) => {
      const requestingUrl = requestingOrigin || details?.requestingUrl || webContents?.getURL?.() || '';
      return isSessionPermissionAllowed({
        sessionKind: kind,
        permission,
        requestingUrl,
        devUrl: options.devUrl,
        isTrustedHostOrigin: options.isTrustedHostOrigin,
      });
    });
  }
}

export interface GuardableWebContentsLike {
  on: (event: string, listener: (...args: any[]) => void) => unknown;
  setWindowOpenHandler: (handler: (details: { url: string }) => { action: 'deny' | 'allow' }) => void;
  isDestroyed?: () => boolean;
  loadURL?: (url: string) => Promise<void>;
}

/**
 * Hardens sandboxed `rokbot-canvas://` child windows against local scheme navigation (`file://`,
 * `rokbot-app://`, `javascript:`, etc.) and unconstrained child `BrowserWindow` popups.
 */
export function attachCanvasWindowGuards(
  contents: GuardableWebContentsLike,
  openExternal: (url: string) => unknown = (url) => shell.openExternal(url),
): void {
  contents.on('will-navigate', (event: { preventDefault: () => void }, navUrl: string) => {
    if (typeof navUrl === 'string' && navUrl.startsWith('rokbot-canvas://')) return;
    event.preventDefault();
    if (isAllowedExternalUrl(navUrl)) {
      void openExternal(navUrl);
    }
  });
  contents.on('will-frame-navigate', (details: { isMainFrame: boolean; url: string; preventDefault: () => void }) => {
    if (details.isMainFrame) {
      if (typeof details.url !== 'string' || !details.url.startsWith('rokbot-canvas://')) {
        details.preventDefault();
        if (isAllowedExternalUrl(details.url)) {
          void openExternal(details.url);
        }
      }
      return;
    }
    if (!isAllowedSubframeNavigation(details.url)) {
      details.preventDefault();
    }
  });
  contents.setWindowOpenHandler(({ url }) => {
    if (isAllowedExternalUrl(url)) {
      void openExternal(url);
    }
    return { action: 'deny' };
  });
  contents.on('will-attach-webview', (event: { preventDefault: () => void }) => {
    event.preventDefault();
  });
}

/**
 * Hardens Shared Browser login windows, inline plugin/shared-browser `<webview>`s, and OAuth popups
 * so untrusted pages cannot navigate to `file://`/internal app schemes or spawn child `BrowserWindow`s.
 */
export function attachSharedBrowserWindowGuards(
  contents: GuardableWebContentsLike,
  opts: { allowInPlaceWindowOpen?: boolean } = {},
): void {
  contents.on('will-navigate', (event: { preventDefault: () => void }, navUrl: string) => {
    if (isAllowedExternalUrl(navUrl)) return;
    event.preventDefault();
  });
  contents.on('will-frame-navigate', (details: { isMainFrame: boolean; url: string; preventDefault: () => void }) => {
    if (details.isMainFrame) {
      if (!isAllowedExternalUrl(details.url)) {
        details.preventDefault();
      }
      return;
    }
    const allowedSubframe =
      isAllowedExternalUrl(details.url) ||
      details.url === 'about:blank' ||
      details.url === 'about:srcdoc';
    if (!allowedSubframe) {
      details.preventDefault();
    }
  });
  contents.setWindowOpenHandler(({ url }) => {
    if (opts.allowInPlaceWindowOpen && isAllowedExternalUrl(url) && !contents.isDestroyed?.()) {
      void contents.loadURL?.(url);
    }
    return { action: 'deny' };
  });
  contents.on('will-attach-webview', (event: { preventDefault: () => void }) => {
    event.preventDefault();
  });
}

export interface WindowOpenInitiatorDetails {
  frame?: { url?: string | null } | null;
  referrer?: { url?: string | null } | string | null;
}

export interface MainWindowOpenHandlerDetails extends WindowOpenInitiatorDetails {
  url: string;
  frameName: string;
  disposition: string;
}

/**
 * Validates that a `setWindowOpenHandler` request originated from the trusted main-app frame
 * (`rokbot-app://app/...` or configured `allowedDevUrl`), never an embedded subframe
 * (e.g. `rokbot-canvas://`, `about:srcdoc`, or a third-party `https://` iframe with `allow-popups`).
 */
export function isTrustedWindowOpenInitiator(
  details: WindowOpenInitiatorDetails | null | undefined,
  allowedDevUrl?: string | null,
): boolean {
  const frameUrl = typeof details?.frame?.url === 'string' ? details.frame.url.trim() : '';
  if (frameUrl.length > 0) {
    return isAllowedMainAppNavigationUrl(frameUrl, allowedDevUrl);
  }
  const rawReferrer = details?.referrer;
  const referrerUrl =
    typeof rawReferrer === 'string'
      ? rawReferrer.trim()
      : typeof rawReferrer?.url === 'string'
        ? rawReferrer.url.trim()
        : '';
  if (referrerUrl.length > 0) {
    return isAllowedMainAppNavigationUrl(referrerUrl, allowedDevUrl);
  }
  return false;
}

/**
 * Builds the `setWindowOpenHandler` callback for preload-equipped main/popout windows.
 * Only trusted main-app initiators may mint local proxy bootstrap tokens or open `rokbot-oauth` popups.
 */
export function createMainWindowOpenHandler(deps: {
  getAllowedDevUrl: () => string | null;
  isHostOrAppOrigin?: (parsed: URL) => boolean;
  openCanvasWindow: (canvasId: string) => void;
  downloadUrl: (url: string) => void;
  isAuthorizedDownloadUrl: (parsed: URL, rawUrl: string) => boolean;
  withLocalProxyBootstrapToken: (url: string) => string;
  openExternal: (url: string) => unknown;
}): (details: MainWindowOpenHandlerDetails) => WindowOpenHandlerResponse {
  return (details) => {
    const { url, frameName, disposition } = details;
    const trustedInitiator = isTrustedWindowOpenInitiator(details, deps.getAllowedDevUrl());
    let parsed: URL | null = null;
    try {
      parsed = new URL(url);
      const canvasMatch = /^\/canvas\/app\/([^/?#]+)/i.exec(parsed.pathname);
      const isTrustedCanvasOrigin = deps.isHostOrAppOrigin
        ? deps.isHostOrAppOrigin(parsed)
        : isAllowedMainAppNavigationUrl(parsed.href, deps.getAllowedDevUrl()) ||
          ((parsed.protocol === 'rokbot-host:' || parsed.protocol === 'rokbot:') &&
            !parsed.username &&
            !parsed.password);
      if (trustedInitiator && canvasMatch?.[1] && isTrustedCanvasOrigin) {
        deps.openCanvasWindow(decodeURIComponent(canvasMatch[1]));
        return { action: 'deny' };
      }
    } catch {
      // ignore URL parse errors and fall through
    }
    if (trustedInitiator) {
      if (url.startsWith('rokbot-host://')) {
        deps.downloadUrl(url);
        return { action: 'deny' };
      }
      if (url.startsWith('blob:') && isAllowedSubframeNavigation(url)) {
        deps.downloadUrl(url);
        return { action: 'deny' };
      }
      if (disposition === 'save-to-disk' && isAllowedExternalUrl(url)) {
        deps.downloadUrl(url);
        return { action: 'deny' };
      }
      if (parsed && isAllowedExternalUrl(url) && deps.isAuthorizedDownloadUrl(parsed, url)) {
        deps.downloadUrl(url);
        return { action: 'deny' };
      }
    }
    if (trustedInitiator && frameName === 'rokbot-oauth' && isAllowedExternalUrl(url)) {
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
      const targetUrl = trustedInitiator ? deps.withLocalProxyBootstrapToken(url) : url;
      void deps.openExternal(targetUrl);
    }
    return { action: 'deny' };
  };
}

export interface HeadersReceivedHandlerDetails {
  url: string;
  responseHeaders?: Record<string, string[]>;
  webContents?: { isDestroyed?: () => boolean; getURL?: () => string } | null;
  frame?: {
    url?: string | null;
    parent?: { url?: string | null } | null;
    top?: { url?: string | null } | null;
  } | null;
  resourceType?: string;
  initiatorOrigin?: string;
  initiator?: string;
}

/**
 * Strips `X-Frame-Options` / `CSP frame-ancestors`, captures `pluginCookieJar` cookies,
 * and rewrites `SameSite` only when the request originates from a trusted RokBot renderer
 * or paired Host/proxy context.
 */
export function createMainHeadersReceivedHandler(deps: {
  isLocalAgyUrl: (url: string) => boolean;
  isTrustedContext: (details: HeadersReceivedHandlerDetails) => boolean;
  getVncRequestAuthHeaders: (url: string) => { cookie?: string; authorization?: string; hasTicket?: boolean } | null;
  getPluginUiRequestAuthHeaders: (url: string) => { cookie?: string; authorization?: string } | null;
  capturePluginSetCookieHeaders: (url: string, setCookieHeaders: string[]) => void;
  rewritePluginSetCookieHeader: (cookie: string, url: string) => string;
}): (
  details: HeadersReceivedHandlerDetails,
  callback: (resp: { responseHeaders?: Record<string, string[]> }) => void,
) => void {
  return (details, callback) => {
    const responseHeaders = details.responseHeaders;
    const isVnc = details.url.includes('/vnc/');
    const isPluginUi =
      details.url.includes('/plugins/') ||
      details.url.includes('/plugin-ui/') ||
      details.url.includes('/local/plugins/');
    const isLocalAgy = deps.isLocalAgyUrl(details.url);
    if (!responseHeaders || (!isVnc && !isPluginUi && !isLocalAgy)) {
      callback({ responseHeaders });
      return;
    }
    if (!deps.isTrustedContext(details)) {
      callback({ responseHeaders });
      return;
    }
    const vncAuth = isVnc ? deps.getVncRequestAuthHeaders(details.url) : null;
    const pluginAuth = !vncAuth && isPluginUi ? deps.getPluginUiRequestAuthHeaders(details.url) : null;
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
          deps.capturePluginSetCookieHeaders(details.url, v);
          filtered[k] = v.map((cookie) => deps.rewritePluginSetCookieHeader(cookie, details.url));
        }
        continue;
      }
      filtered[k] = v;
    }
    callback({ responseHeaders: filtered });
  };
}

export const MAX_CACHEABLE_IMAGE_BYTES = 32 * 1024 * 1024;

/**
 * Buffers an upstream response up to `maxBytes` for caching, seamlessly falling back
 * to an unbuffered ReadableStream if a chunked response exceeds the cap.
 */
export async function readBoundedResponseOrStream(
  upstream: Response,
  maxBytes = MAX_CACHEABLE_IMAGE_BYTES,
): Promise<{ kind: 'buffered'; buffer: Buffer } | { kind: 'stream'; stream: ReadableStream<Uint8Array> }> {
  if (!upstream.body) {
    return { kind: 'buffered', buffer: Buffer.alloc(0) };
  }
  const reader = upstream.body.getReader();
  const chunks: Buffer[] = [];
  let totalBytes = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) {
      return { kind: 'buffered', buffer: Buffer.concat(chunks, totalBytes) };
    }
    if (!value || value.byteLength === 0) continue;
    if (totalBytes + value.byteLength > maxBytes) {
      const overflowChunk = value;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          for (const prev of chunks) {
            controller.enqueue(new Uint8Array(prev.buffer, prev.byteOffset, prev.byteLength));
          }
          chunks.length = 0;
          controller.enqueue(overflowChunk);
        },
        async pull(controller) {
          try {
            while (true) {
              const next = await reader.read();
              if (next.done) {
                controller.close();
                return;
              }
              if (next.value && next.value.byteLength > 0) {
                controller.enqueue(next.value);
                return;
              }
            }
          } catch (err) {
            controller.error(err);
          }
        },
        cancel(reason) {
          return reader.cancel(reason);
        },
      });
      return { kind: 'stream', stream };
    }
    chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
    totalBytes += value.byteLength;
  }
}

function parseContentRangeStartAndTotal(headers: Headers): { start: number; totalSize: number } | null {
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
}

export function isAllowedRokbotHostMethod(method?: string): boolean {
  const upper = (method || 'GET').toUpperCase();
  return upper === 'GET' || upper === 'HEAD';
}

export function createRokbotHostProtocolHandler(deps: {
  hostBridge: Pick<HostBridge, 'resolveAssetRequest' | 'rpc'>;
  assetCache: DiskAssetCache;
  mediaRangeCache: DiskMediaRangeCache;
  fetchImpl?: typeof fetch;
}): (request: Request) => Promise<Response> {
  const { hostBridge, assetCache, mediaRangeCache } = deps;
  const fetchFn = deps.fetchImpl ?? fetch;

  return async (request: Request): Promise<Response> => {
    const method = (request.method || 'GET').toUpperCase();
    if (!isAllowedRokbotHostMethod(method)) {
      return new Response('Method Not Allowed', { status: 405 });
    }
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
    ]) {
      const val = request.headers.get(reqHeader);
      if (val) headers.set(reqHeader, val);
    }

    const canCache = Boolean(targetParsed && isCacheableAssetUrl(targetParsed, method));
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
          void fetchFn(resolved.targetUrl, { method: 'GET', headers: bgHeaders })
            .then(async (bgRes) => {
              if (bgRes.status !== 200) return;
              const ct = bgRes.headers.get('content-type') || '';
              if (!ct.toLowerCase().startsWith('image/')) return;
              const bgLen = Number(bgRes.headers.get('content-length') || 0);
              if (bgLen > MAX_CACHEABLE_IMAGE_BYTES) return;
              const result = await readBoundedResponseOrStream(bgRes, MAX_CACHEABLE_IMAGE_BYTES);
              if (result.kind !== 'buffered') {
                await result.stream.cancel().catch(() => undefined);
                return;
              }
              await assetCache.put(accountKey, targetParsed!, result.buffer, {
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

    if (isMediaStream && targetParsed) {
      const rangeHit = await mediaRangeCache.serveCachedRange(
        accountKey,
        targetParsed,
        method,
        reqRange,
      );
      if (rangeHit) return rangeHit;
    }

    const upstream = await fetchFn(resolved.targetUrl, {
      method,
      headers,
    });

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
              method,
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
      (resLen === 0 || resLen <= MAX_CACHEABLE_IMAGE_BYTES)
    ) {
      const readResult = await readBoundedResponseOrStream(upstream, MAX_CACHEABLE_IMAGE_BYTES);
      if (readResult.kind === 'stream') {
        return new Response(readResult.stream, {
          status: upstream.status,
          statusText: upstream.statusText,
          headers: respHeaders,
        });
      }
      const buf = readResult.buffer;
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
  };
}

/**
 * Creates a one-time `before-quit` handler that prevents immediate exit, awaits async
 * shutdown hooks with a bounded timeout, and then re-invokes `quitApp()`.
 */
export function createBeforeQuitCleanupHandler(opts: {
  onBeforeAsyncCleanup?: () => void;
  asyncCleanups: () => Array<Promise<unknown> | void | undefined>;
  quitApp: () => void;
  timeoutMs?: number;
}): (event: { preventDefault: () => void }) => void {
  let state: 'idle' | 'running' | 'done' = 'idle';
  const timeoutMs = opts.timeoutMs ?? 2_500;

  return (event) => {
    if (state === 'done') return;
    event.preventDefault();
    if (state === 'running') return;
    state = 'running';

    try {
      opts.onBeforeAsyncCleanup?.();
    } catch {
      // keep cleanup progressing
    }

    let tasks: Array<Promise<unknown>> = [];
    try {
      tasks = opts
        .asyncCleanups()
        .filter((p): p is Promise<unknown> => Boolean(p && typeof (p as Promise<unknown>).then === 'function'));
    } catch {
      tasks = [];
    }

    void Promise.race([
      Promise.allSettled(tasks),
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, timeoutMs);
        timer.unref?.();
      }),
    ])
      .catch(() => undefined)
      .finally(() => {
        state = 'done';
        opts.quitApp();
      });
  };
}

export interface WorkbenchPopoutWindowLike {
  isDestroyed(): boolean;
  isMinimized(): boolean;
  restore(): void;
  show(): void;
  focus(): void;
  setTitle(title: string): void;
  loadURL(url: string): Promise<void>;
}

export interface WorkbenchPopoutEntry<TWin extends WorkbenchPopoutWindowLike = WorkbenchPopoutWindowLike> {
  win: TWin;
  title?: string;
  machineId?: string;
}

/**
 * Creates a workbench popout window opener that tracks `{ win, title, machineId }` per `tabId`
 * and reloads an existing popout window whenever `opts.machineId` changes.
 */
export function createWorkbenchPopoutOpener<TWin extends WorkbenchPopoutWindowLike>(deps: {
  windows: Map<string, WorkbenchPopoutEntry<TWin>>;
  resolveBaseAppUrl: () => string;
  applyAlwaysOnTop: (win: TWin, onTop: boolean) => void;
  createWindow: (params: { tabId: string; title: string; alwaysOnTop: boolean }) => TWin;
}): (
  tabId: string,
  opts?: { title?: string; alwaysOnTop?: boolean; machineId?: string },
) => Promise<boolean> {
  return async (tabId, opts) => {
    const cleanTabId = String(tabId || '').trim().slice(0, 80);
    if (!cleanTabId) return false;
    const desiredTitle =
      typeof opts?.title === 'string' && opts.title.trim()
        ? opts.title.trim().slice(0, 80)
        : cleanTabId === 'coding-workbench'
          ? '编码工作台'
          : cleanTabId === 'agy-remote'
            ? 'Antigravity 远程'
            : cleanTabId;
    const desiredMachineId =
      typeof opts?.machineId === 'string' && opts.machineId.trim() ? opts.machineId.trim() : undefined;

    const buildPopoutUrl = (title: string, machineId?: string): string =>
      buildRendererAppUrl(deps.resolveBaseAppUrl(), {
        workbenchPopout: '1',
        tabId: cleanTabId,
        title,
        ...(machineId ? { machineId } : {}),
      });

    const existing = deps.windows.get(cleanTabId);
    if (existing && !existing.win.isDestroyed()) {
      if (typeof opts?.alwaysOnTop === 'boolean') {
        deps.applyAlwaysOnTop(existing.win, opts.alwaysOnTop);
      }
      if (desiredMachineId !== existing.machineId) {
        existing.machineId = desiredMachineId;
        existing.title = desiredTitle;
        existing.win.setTitle(`RokBot — ${desiredTitle}`);
        await existing.win.loadURL(buildPopoutUrl(desiredTitle, desiredMachineId));
      }
      if (existing.win.isMinimized()) existing.win.restore();
      existing.win.show();
      existing.win.focus();
      return true;
    }

    const shouldPin = opts?.alwaysOnTop !== false;
    const win = deps.createWindow({ tabId: cleanTabId, title: desiredTitle, alwaysOnTop: shouldPin });
    deps.windows.set(cleanTabId, { win, title: desiredTitle, machineId: desiredMachineId });
    await win.loadURL(buildPopoutUrl(desiredTitle, desiredMachineId));
    return true;
  };
}

export interface SpotlightPrefsPatchInput {
  shortcut?: string;
  cursorFollow?: boolean;
  autoPickOnShortcut?: boolean;
  autoPickOnFloatingButton?: boolean;
  holdPickKey?: SpotlightHoldPickKey;
}

/**
 * Applies a Spotlight preference patch: attempts global-shortcut registration when
 * `patch.shortcut` is provided, and always persists non-shortcut preferences even
 * when shortcut registration fails.
 */
export async function applySpotlightPrefsPatch(
  patch: SpotlightPrefsPatchInput | undefined,
  deps: {
    registerShortcut: (accel: string) => { ok: boolean; error?: string };
    getCurrentShortcut: () => string;
    setSpotlightPrefs: (prefs: SpotlightPrefsPatchInput) => Promise<unknown>;
  },
): Promise<{ registered: boolean; error?: string }> {
  let registered = true;
  let error: string | undefined;
  if (typeof patch?.shortcut === 'string') {
    const res = deps.registerShortcut(patch.shortcut);
    registered = res.ok;
    error = res.error;
  }
  const settingsPatch: SpotlightPrefsPatchInput = {
    ...(typeof patch?.shortcut === 'string' && registered
      ? { shortcut: deps.getCurrentShortcut() }
      : {}),
    ...(typeof patch?.cursorFollow === 'boolean' ? { cursorFollow: patch.cursorFollow } : {}),
    ...(typeof patch?.autoPickOnShortcut === 'boolean'
      ? { autoPickOnShortcut: patch.autoPickOnShortcut }
      : {}),
    ...(typeof patch?.autoPickOnFloatingButton === 'boolean'
      ? { autoPickOnFloatingButton: patch.autoPickOnFloatingButton }
      : {}),
    ...(patch?.holdPickKey !== undefined
      ? { holdPickKey: parseSpotlightHoldPickKey(patch.holdPickKey) }
      : {}),
  };
  if (Object.keys(settingsPatch).length > 0) {
    await deps.setSpotlightPrefs(settingsPatch);
  }
  return { registered, ...(error ? { error } : {}) };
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
    // Prevent Chromium WebRTC APM from lowering the Windows WASAPI microphone input slider.
    appendChromiumFeatureSwitch(app.commandLine, 'disable-features', 'WebRtcAllowInputVolumeAdjustment');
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
  let spotlightCreating: Promise<BrowserWindow> | null = null;
  let spotlightWidth = 640;
  let spotlightHeight = 172;
  let spotlightDragSession: {
    startCursorX: number;
    startCursorY: number;
    startWinX: number;
    startWinY: number;
    width: number;
    height: number;
  } | null = null;
  let desktopMountWindow: BrowserWindow | null = null;
  let desktopMountCreating: Promise<BrowserWindow> | null = null;
  let desktopMountMenuOpen = false;
  let desktopMountOrbAnchor: { x: number; y: number } | null = null;
  let desktopMountDragSession: {
    startCursorX: number;
    startCursorY: number;
    startOrbX: number;
    startOrbY: number;
  } | null = null;
  let callBarWindow: BrowserWindow | null = null;
  let callBarCreating: Promise<BrowserWindow> | null = null;
  let teachBarWindow: BrowserWindow | null = null;
  let teachAnnotateWindow: BrowserWindow | null = null;
  let teachBarCreating: Promise<BrowserWindow> | null = null;
  let teachAnnotateCreating: Promise<BrowserWindow> | null = null;
  let teachBarAnchor: { x: number; y: number } | null = null;
  let teachBarDragSession: {
    startCursorX: number;
    startCursorY: number;
    startWinX: number;
    startWinY: number;
  } | null = null;
  let teachShortcutsRegistered = false;
  const registeredTeachAccelerators = new Set<string>();
  let currentTeachBarState: import('../shared/desktop-bridge.js').DesktopTeachBarState = { visible: false };
  let currentTeachAnnotateState: import('../shared/desktop-bridge.js').DesktopTeachAnnotateState = { visible: false };
  let cuaIndicatorWindow: BrowserWindow | null = null;
  let cuaIndicatorCreating: Promise<BrowserWindow> | null = null;
  let floatingApprovalWindow: BrowserWindow | null = null;
  let floatingApprovalCreating: Promise<BrowserWindow> | null = null;
  let desktopMountSuspendedBySpotlight = false;
  let spotlightHiddenForScreenPick = false;
  let spotlightShouldRestoreOnPickCancel = false;
  const screenPickOverlays = new Map<string, BrowserWindow>();
  let cuaEscRegistered = false;
  let cuaIndicatorShowGen = 0;
  let callBarAnchor: { x: number; y: number } | null = null;
  let callBarVerticalAlign: 'top' | 'bottom' = 'top';
  let callBarDragSession: {
    startCursorX: number;
    startCursorY: number;
    startWinX: number;
    startWinY: number;
    width: number;
    height: number;
    verticalAlign: 'top' | 'bottom';
  } | null = null;
  let sharedBrowserLoginWindow: BrowserWindow | null = null;
  let currentLanguage: DesktopLang =
    runtimeSettingsStore.getLanguage() ??
    detectSystemLanguage({
      preferredLanguages:
        typeof app.getPreferredSystemLanguages === 'function' ? app.getPreferredSystemLanguages() : [],
      appLocale: app.getLocale(),
    });
  const initialSpotlightShortcut = resolveStoredShortcut(
    runtimeSettingsStore.getSpotlightShortcut(),
    defaultSpotlightShortcut(process.platform),
  );
  const initialCuaEmergencyStopShortcut = resolveStoredShortcut(
    runtimeSettingsStore.getCuaEmergencyStopShortcut(),
    DEFAULT_CUA_EMERGENCY_STOP_SHORTCUT,
  );
  let currentSpotlightShortcut = initialSpotlightShortcut;
  let currentCuaEmergencyStopShortcut = initialCuaEmergencyStopShortcut;
  const shortcutCoordinator = new GlobalShortcutCoordinator({
    globalShortcut,
    platform: process.platform,
    getLanguage: () => currentLanguage,
    onSpotlight: () => {
      void toggleSpotlight().catch(() => undefined);
    },
    onCuaEmergencyStop: () => {
      triggerCuaEmergencyStop();
    },
  });
  let syncApplicationMenuRef: (() => void) | null = null;
  let currentFloatingApprovalState: import('../shared/desktop-bridge.js').FloatingApprovalState = {
    visible: false,
  };
  let currentDesktopMountState: { visible: boolean; agentId?: string; x?: number; y?: number } = {
    visible: false,
    agentId: runtimeSettingsStore.getDesktopMount().agentId,
    x: runtimeSettingsStore.getDesktopMount().x,
    y: runtimeSettingsStore.getDesktopMount().y,
  };
  let currentCallBarState: {
    visible: boolean;
    showSeq?: number;
    agentId?: string;
    agentName?: string;
    avatarColor?: string;
    avatarShape?: string;
    avatarStyle?: string;
    avatarUrl?: string;
    phase?: 'idle' | 'connecting' | 'live' | 'ended' | 'failed';
    activity?: 'quiet' | 'caller-speaking' | 'agent-thinking' | 'agent-speaking';
    caption?: string;
    transcript?: Array<{ id: string; role: 'user' | 'assistant'; text: string; timestampMs?: number }>;
    streamingText?: string;
    muted?: boolean;
    screenVisionEnabled?: boolean;
    elapsedSec?: number;
  } = { visible: false };
  const attachmentStaging = new AttachmentStagingManager({
    baseDir: path.join(preReadyUserDataDir, 'staged-attachments'),
  });
  const popoutWindows = new Map<string, BrowserWindow>();
  const workbenchPopoutWindows = new Map<string, WorkbenchPopoutEntry<BrowserWindow>>();
  let trayController: TrayController | null = null;
  let isQuitting = false;
  let pendingDeepLink: DesktopDeepLink | null = null;
  let currentBadgeCount = 0;
  let currentAccountIsAdmin = false;
  const resolveSystemLocales = (): string[] =>
    detectSystemLocales({
      preferredLanguages:
        typeof app.getPreferredSystemLanguages === 'function' ? app.getPreferredSystemLanguages() : [],
      appLocale: app.getLocale(),
    });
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

  let dockIconRef: Electron.NativeImage | null = null;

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
      restoreMacDockVisibility({ app, icon: dockIconRef, isHeadlessSmoke });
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

  let activeIncomingCallAlert: { callId: string; notif: Notification | null } | null = null;
  const dismissIncomingCallAlert = (callId?: string) => {
    if (activeIncomingCallAlert && (!callId || activeIncomingCallAlert.callId === callId)) {
      try {
        activeIncomingCallAlert.notif?.close();
      } catch {
        // ignore
      }
      activeIncomingCallAlert = null;
    }
    if (mainWindow && !mainWindow.isDestroyed()) {
      try {
        mainWindow.flashFrame(false);
      } catch {
        // ignore
      }
    }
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

    const cleanBody = formatNotificationBannerBody(decision.body);
    let shownCustomToast = false;
    if (!isHeadlessSmoke) {
      try {
        toastManager.show({
          id: decision.messageId || (decision.agentId ? `${decision.agentId}-${decision.kind}-${Date.now()}` : undefined),
          title: decision.title,
          body: cleanBody,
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
        body: cleanBody,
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
  let workbenchRemoteServiceRef: DesktopCodingWorkbenchRemoteService | null = null;
  let codingWorkbenchRef: CodingWorkbenchService | null = null;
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
      desktopMountVisible: currentDesktopMountState.visible,
      spotlightShortcut: currentSpotlightShortcut,
      cuaEmergencyStopShortcut: currentCuaEmergencyStopShortcut,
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

  const isStableProxyUrl = (rawUrl: string): boolean => {
    const stableUrl = stablePluginProxy.url;
    if (!stableUrl) return false;
    const reqOrigin = normalizeCookieOrigin(rawUrl);
    const stableOrigin = normalizeCookieOrigin(stableUrl);
    return Boolean(reqOrigin && stableOrigin && reqOrigin === stableOrigin);
  };

  const isLocalWorkbenchUrl = (rawUrl: string): boolean => {
    const wbUrl = workbenchRemoteServiceRef?.server.url;
    if (!wbUrl) return false;
    const reqOrigin = normalizeCookieOrigin(rawUrl);
    const wbOrigin = normalizeCookieOrigin(wbUrl);
    return Boolean(reqOrigin && wbOrigin && reqOrigin === wbOrigin);
  };

  const resolveLocalProxyAuthToken = (rawUrl: string): string | null => {
    if (isLocalAgyUrl(rawUrl)) return agyRemoteServiceRef?.proxy.authToken ?? null;
    if (isStableProxyUrl(rawUrl)) return stablePluginProxy.authToken;
    if (isLocalWorkbenchUrl(rawUrl)) return workbenchRemoteServiceRef?.server.authToken ?? null;
    return null;
  };

  const issueLocalProxyBootstrapNonce = (rawUrl: string): string | null => {
    if (isLocalAgyUrl(rawUrl)) return agyRemoteServiceRef?.proxy.issueBootstrapNonce() ?? null;
    if (isStableProxyUrl(rawUrl)) return stablePluginProxy.issueBootstrapNonce();
    if (isLocalWorkbenchUrl(rawUrl)) return workbenchRemoteServiceRef?.server.issueBootstrapNonce() ?? null;
    return null;
  };

  const withLocalProxyBootstrapToken = (rawUrl: string): string => {
    const nonce = issueLocalProxyBootstrapNonce(rawUrl);
    if (!nonce) return rawUrl;
    try {
      const u = new URL(rawUrl);
      u.searchParams.set(LOCAL_PROXY_BOOTSTRAP_PARAM, nonce);
      return u.toString();
    } catch {
      return rawUrl;
    }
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
      'incoming-call',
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
      } else if (stream === 'events' && event.channel === 'incoming-call' && event.payload && typeof event.payload === 'object') {
        const p = event.payload as Record<string, unknown>;
        const action = typeof p.action === 'string' ? p.action : '';
        const callId = typeof p.callId === 'string' ? p.callId : '';
        const agentName = typeof p.agentName === 'string' && p.agentName.trim() ? p.agentName.trim() : 'RokBot';
        const reason = typeof p.reason === 'string' && p.reason.trim() ? p.reason.trim() : '正在向你发起语音来电';
        if (action === 'ringing' && callId && !isHeadlessSmoke) {
          showAndFocusMainWindow();
          if (!mainWindow || mainWindow.isDestroyed() || !mainWindow.isFocused()) {
            if (process.platform === 'darwin') {
              try {
                app.dock?.bounce?.('critical');
              } catch {
                // ignore
              }
            } else {
              try {
                mainWindow?.flashFrame?.(true);
              } catch {
                // ignore
              }
            }
          }
          dismissIncomingCallAlert();
          if (Notification.isSupported()) {
            try {
              const icon = nativeImage.createFromPath(resolveIconAsset(assetsDir, 'rokbot-icon-128.png'));
              const notif = new Notification({
                title: agentName,
                body: formatNotificationBannerBody(reason, reason),
                urgency: 'critical',
                icon: icon.isEmpty() ? undefined : icon,
              });
              activeNotifications.add(notif);
              const release = () => {
                activeNotifications.delete(notif);
                if (activeIncomingCallAlert?.notif === notif) {
                  activeIncomingCallAlert = null;
                }
              };
              notif.on('close', release);
              notif.on('failed', release);
              notif.on('click', () => {
                release();
                showAndFocusMainWindow();
              });
              activeIncomingCallAlert = { callId, notif };
              notif.show();
            } catch {
              activeIncomingCallAlert = { callId, notif: null };
            }
          } else {
            activeIncomingCallAlert = { callId, notif: null };
          }
        } else if (action && action !== 'ringing') {
          dismissIncomingCallAlert(callId || undefined);
        }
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
    onTailcatTransportFailure: (reason) => tailcat.reportTransportFailure(reason),
    onAuthInvalid: (accountId) => {
      latestHostStreamOpen = false;
      broadcastToAllRenderers(IPC.HOST_AUTH_INVALID, { accountId, status: 401 });
      syncTrayStatus();
    },
  });

  let tailcatLinkRefreshInFlight: Promise<void> | null = null;
  let lastTailcatLinkRefreshAt = 0;
  const refreshTailcatLinkFromHost = async (opts?: {
    force?: boolean;
    minIntervalMs?: number;
  }): Promise<void> => {
    const minIntervalMs = opts?.minIntervalMs ?? 0;
    const now = Date.now();
    if (tailcatLinkRefreshInFlight) {
      return await tailcatLinkRefreshInFlight;
    }
    if (minIntervalMs > 0 && now - lastTailcatLinkRefreshAt < minIntervalMs) {
      return;
    }
    const task = (async (): Promise<void> => {
      lastTailcatLinkRefreshAt = Date.now();
      const current = await credentialStore.getActiveAccount();
      if (!current || current.preferTailcat === false) return;
      await hostBridge.discoverTailcatLink({ force: opts?.force ?? true }).catch(() => null);
      const refreshed = await credentialStore.getActiveAccount();
      if (!refreshed) return;
      const nextLink = refreshed.tailcatLink ?? null;
      const currentStatusLink = tailcat.getStatus().link ?? null;
      if (nextLink !== currentStatusLink || (!nextLink && currentStatusLink)) {
        await tailcat.syncAccount(refreshed).catch(() => undefined);
      }
    })();
    tailcatLinkRefreshInFlight = task;
    try {
      await task;
    } finally {
      if (tailcatLinkRefreshInFlight === task) {
        tailcatLinkRefreshInFlight = null;
      }
    }
  };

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
    onExitForUpdate: async () => {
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
        void workbenchRemoteServiceRef?.stop();
        void stablePluginProxy.stop();
        hostBridge.stopAllStreams();
        hostBridge.disposeVoiceProxy();
        void pluginHost.closeAll();
        toastManager.destroy();
        await Promise.race([
          tailcat.stop().catch(() => undefined),
          new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, 2500);
            timer.unref?.();
          }),
        ]);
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
    for (const entry of workbenchPopoutWindows.values()) {
      applyTitleBarOverlayToneToWindow(entry.win, tone);
    }
  };

  await app.whenReady();

  const cuaIndicatorVisibility = new CuaIndicatorVisibilityController({
    enabled: runtimeSettingsStore.get().cuaIndicatorEnabled !== false,
    onShow: () => {
      const gen = ++cuaIndicatorShowGen;
      if (!cuaEscRegistered) {
        try {
          cuaEscRegistered = globalShortcut.register('Escape', () => {
            void triggerCuaEmergencyStop();
          });
        } catch {
          cuaEscRegistered = false;
        }
      }
      void ensureCuaIndicatorWindow()
        .then((win) => {
          if (gen !== cuaIndicatorShowGen || !cuaIndicatorVisibility.isVisible()) {
            return;
          }
          if (!win.isDestroyed() && !win.isVisible()) {
            if (typeof win.showInactive === 'function') win.showInactive();
            else win.show();
          }
        })
        .catch(() => undefined);
    },
    onHide: () => {
      cuaIndicatorShowGen += 1;
      if (cuaEscRegistered) {
        try {
          globalShortcut.unregister('Escape');
        } catch {
          // ignore
        }
        cuaEscRegistered = false;
      }
      if (cuaIndicatorWindow && !cuaIndicatorWindow.isDestroyed() && cuaIndicatorWindow.isVisible()) {
        cuaIndicatorWindow.hide();
      }
    },
  });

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
      cuaIndicatorVisibility.update(snap);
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
  const MAX_HANDLED_REMOTE_UPDATE_IDS = 500;
  const handledRemoteUpdateIds = new Set<string>();
  const handleRemoteDesktopUpdateCommand = async (cmd: Record<string, unknown>) => {
    const cmdId = typeof cmd.commandId === 'string' && cmd.commandId.trim() ? cmd.commandId.trim() : `cmd-${Date.now()}`;
    if (handledRemoteUpdateIds.has(cmdId) || remoteUpdateInFlightId === cmdId) return;
    while (handledRemoteUpdateIds.size >= MAX_HANDLED_REMOTE_UPDATE_IDS) {
      const oldest = handledRemoteUpdateIds.values().next().value;
      if (oldest === undefined) break;
      handledRemoteUpdateIds.delete(oldest);
    }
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
      broadcastToAllRenderers(IPC.HOST_AUTH_INVALID, { accountId, status: 401 });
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
    getBlockedLanPorts: () => {
      const blocked = new Set<number>([18996, 18997, 18998]);
      if (stablePluginProxy.port > 0) blocked.add(stablePluginProxy.port);
      if (workbenchRemoteServiceRef?.server.port) blocked.add(workbenchRemoteServiceRef.server.port);
      const tcUrl = tailcat.getLocalBaseUrl();
      if (tcUrl) {
        try {
          const p = Number(new URL(tcUrl).port);
          if (p > 0) blocked.add(p);
        } catch {
          // ignore
        }
      }
      return blocked;
    },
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
    if (u.hostname !== 'app' || u.username || u.password) {
      return new Response('Forbidden', { status: 403 });
    }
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
      const mimeType = mimeTypeForPath(target);
      const isHtml = mimeType.startsWith('text/html');
      return new Response(buf, {
        status: 200,
        headers: {
          'Content-Type': mimeType,
          'Content-Security-Policy': buildRokbotAppCspHeader(isHtml ? buf : undefined),
          'X-Content-Type-Options': 'nosniff',
        },
      });
    } catch {
      if (!path.extname(safeRel)) {
        try {
          target = path.join(webDistDir, 'index.html');
          const buf = await fs.readFile(target);
          return new Response(buf, {
            status: 200,
            headers: {
              'Content-Type': 'text/html; charset=utf-8',
              'Content-Security-Policy': buildRokbotAppCspHeader(buf),
              'X-Content-Type-Options': 'nosniff',
            },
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

  // Register rokbot-host:// to stream authenticated Host media/avatars/VNC without exposing Bearer tokens.
  protocol.handle(
    'rokbot-host',
    createRokbotHostProtocolHandler({ hostBridge, assetCache, mediaRangeCache }),
  );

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
  dockIconRef = windowIcon;
  if (process.platform === 'darwin' && !windowIcon.isEmpty()) {
    app.dock?.setIcon(windowIcon);
  }

  const isAllowedMainAppNavigation = (rawUrl: string): boolean => {
    const devUrl = process.env.ROKBOT_WEB_URL?.trim();
    return isAllowedMainAppNavigationUrl(rawUrl, devUrl && isAllowedExternalUrl(devUrl) ? devUrl : null);
  };

  const attachAuxiliarySkipTaskbarGuards = (win: BrowserWindow) => {
    enforceAuxiliaryWindowSkipTaskbar(win);
    win.on('show', () => enforceAuxiliaryWindowSkipTaskbar(win));
    win.on('focus', () => enforceAuxiliaryWindowSkipTaskbar(win));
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

    win.webContents.setWindowOpenHandler(
      createMainWindowOpenHandler({
        getAllowedDevUrl: () => {
          const devUrl = process.env.ROKBOT_WEB_URL?.trim();
          return devUrl && isAllowedExternalUrl(devUrl) ? devUrl : null;
        },
        isHostOrAppOrigin: (parsed) => {
          if (isAllowedMainAppNavigation(parsed.href)) return true;
          if (parsed.username || parsed.password) return false;
          if (parsed.protocol === 'rokbot-host:' || parsed.protocol === 'rokbot:') {
            return true;
          }
          if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
            return false;
          }
          const activeAcc = credentialStore.getActiveAccountSync?.();
          const candidateHosts = [
            activeAcc?.gatewayUrl,
            activeAcc?.publicServer,
            tailcat.getLocalBaseUrl(),
            stablePluginProxy.url,
          ];
          for (const raw of candidateHosts) {
            if (!raw) continue;
            try {
              if (new URL(raw).origin === parsed.origin) return true;
            } catch {
              // ignore
            }
          }
          return false;
        },
        openCanvasWindow: (canvasId) => {
          const canvasWin = new BrowserWindow({
            width: 960,
            height: 720,
            title: `RokBot Canvas — ${canvasId}`,
            icon: windowIcon.isEmpty() ? undefined : windowIcon,
            backgroundColor: getSurfaceBackgroundColor(nativeTheme.shouldUseDarkColors),
            webPreferences: {
              contextIsolation: true,
              nodeIntegration: false,
              sandbox: true,
            },
          });
          attachCanvasWindowGuards(canvasWin.webContents as unknown as GuardableWebContentsLike);
          const canvasTheme = nativeTheme.shouldUseDarkColors ? 'dark' : 'light';
          void canvasWin.loadURL(
            `rokbot-canvas://app/${encodeURIComponent(canvasId)}/frame?theme=${canvasTheme}`,
          );
        },
        downloadUrl: (url) => {
          win.webContents.downloadURL(url);
        },
        isAuthorizedDownloadUrl: (parsed, url) =>
          Boolean(
            (hostBridge.getPluginUiRequestAuthHeaders(url) || isLocalAgyUrl(url)) &&
              (parsed.pathname.includes('/__agy_brain/') || parsed.searchParams.has('download')),
          ),
        withLocalProxyBootstrapToken,
        openExternal: (url) => shell.openExternal(url),
      }),
    );

    win.webContents.on('did-create-window', (childWin, details) => {
      if (details.frameName === 'rokbot-oauth') {
        attachSharedBrowserWindowGuards(childWin.webContents as unknown as GuardableWebContentsLike, {
          allowInPlaceWindowOpen: false,
        });
      }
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
    void popout.loadURL(url).catch(() => undefined);
    return true;
  };

  const applyWindowAlwaysOnTop = (win: BrowserWindow, onTop: boolean): void => {
    if (process.platform === 'darwin') {
      win.setAlwaysOnTop(onTop, onTop ? 'floating' : 'normal');
      win.setVisibleOnAllWorkspaces(onTop, { visibleOnFullScreen: onTop });
    } else {
      win.setAlwaysOnTop(onTop);
    }
  };

  const openWorkbenchPopoutWindow = createWorkbenchPopoutOpener<BrowserWindow>({
    windows: workbenchPopoutWindows,
    resolveBaseAppUrl,
    applyAlwaysOnTop: applyWindowAlwaysOnTop,
    createWindow: ({ tabId: cleanTabId, title: desiredTitle, alwaysOnTop: shouldPin }) => {
      const baseOpts = buildPopoutWindowOptions(
        desktopPlatform(),
        nativeTheme.shouldUseDarkColors,
        getActiveDisplayWorkArea(),
      );
      const win = new BrowserWindow({
        ...baseOpts,
        width: 1080,
        height: 740,
        minWidth: 520,
        minHeight: 400,
        title: `RokBot — ${desiredTitle}`,
        icon: windowIcon.isEmpty() ? undefined : windowIcon,
        webPreferences: {
          preload: preloadPath,
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true,
          spellcheck: runtimeSettingsStore.get().spellCheckEnabled,
        },
      });
      if (shouldPin) {
        applyWindowAlwaysOnTop(win, true);
      }
      win.webContents.session.setSpellCheckerEnabled(runtimeSettingsStore.get().spellCheckEnabled);
      attachWindowNavigationAndState(win);

      win.once('ready-to-show', () => {
        if (!win.isDestroyed() && !isHeadlessSmoke) {
          win.show();
          win.focus();
        }
      });
      win.on('closed', () => {
        workbenchPopoutWindows.delete(cleanTabId);
      });
      return win;
    },
  });

  const ensureSingleFlightWindow = async (opts: {
    getWindow: () => BrowserWindow | null;
    getCreating: () => Promise<BrowserWindow> | null;
    setCreating: (p: Promise<BrowserWindow> | null) => void;
    createAndLoad: () => Promise<BrowserWindow>;
  }): Promise<BrowserWindow> => {
    const inflight = opts.getCreating();
    if (inflight) {
      return inflight;
    }
    const existing = opts.getWindow();
    if (existing && !existing.isDestroyed()) {
      return existing;
    }
    const task = (async (): Promise<BrowserWindow> => {
      const current = opts.getWindow();
      if (current && !current.isDestroyed()) {
        return current;
      }
      return await opts.createAndLoad();
    })();
    opts.setCreating(task);
    try {
      return await task;
    } finally {
      if (opts.getCreating() === task) {
        opts.setCreating(null);
      }
    }
  };

  const loadAuxiliaryWindowUrl = async (
    win: BrowserWindow,
    url: string,
    clearRef: (w: BrowserWindow) => void,
  ): Promise<BrowserWindow> => {
    try {
      await win.loadURL(url);
      return win;
    } catch (err) {
      clearRef(win);
      if (!win.isDestroyed()) {
        win.destroy();
      }
      throw err;
    }
  };

  const ensureSpotlightWindow = async (): Promise<BrowserWindow> =>
    ensureSingleFlightWindow({
      getWindow: () => spotlightWindow,
      getCreating: () => spotlightCreating,
      setCreating: (p) => { spotlightCreating = p; },
      createAndLoad: async () => {
        const opts = buildSpotlightWindowOptions(nativeTheme.shouldUseDarkColors, getActiveDisplayWorkArea());
        const win = new BrowserWindow({
          ...opts,
          width: spotlightWidth,
          height: spotlightHeight,
          ...(process.platform === 'darwin' ? { type: 'panel' } : {}),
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

        if (process.platform === 'darwin') {
          win.setAlwaysOnTop(true, 'pop-up-menu', 2);
          win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
        }
        win.setIgnoreMouseEvents(true, { forward: true });

        spotlightWindow = win;
        attachWindowNavigationAndState(win);

        win.on('show', () => {
          enforceAuxiliaryWindowSkipTaskbar(win);
          suspendDesktopMountForSpotlight();
        });

        win.on('hide', () => {
          restoreDesktopMountAfterSpotlight();
        });

        win.on('close', (event) => {
          if (!isQuitting) {
            event.preventDefault();
            spotlightDragSession = null;
            screenPickController.stop();
            win.hide();
          }
        });

        win.on('closed', () => {
          if (spotlightWindow === win) {
            spotlightWindow = null;
            spotlightDragSession = null;
            screenPickController.stop();
            restoreDesktopMountAfterSpotlight();
          }
        });

        const url = buildRendererAppUrl(resolveBaseAppUrl(), { spotlight: '1' });
        return loadAuxiliaryWindowUrl(win, url, (w) => {
          if (spotlightWindow === w) spotlightWindow = null;
        });
      },
    });

  const broadcastScreenPickState = (state: import('../shared/desktop-bridge.js').ScreenPickOverlayState) => {
    for (const overlay of screenPickOverlays.values()) {
      if (!overlay.isDestroyed()) {
        overlay.webContents.send(IPC.SCREEN_PICK_STATE_CHANGED, state);
      }
    }
    if (spotlightWindow && !spotlightWindow.isDestroyed()) {
      spotlightWindow.webContents.send(IPC.SCREEN_PICK_STATE_CHANGED, state);
    }
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send(IPC.SCREEN_PICK_STATE_CHANGED, state);
    }
  };

  const ensureScreenPickOverlays = async (
    displaysList: Array<{ id: string; bounds: { x: number; y: number; width: number; height: number }; scaleFactor: number }>,
  ) => {
    const activeIds = new Set(displaysList.map((d) => d.id));
    for (const [id, win] of screenPickOverlays.entries()) {
      if (!activeIds.has(id) || win.isDestroyed()) {
        if (!win.isDestroyed()) win.destroy();
        screenPickOverlays.delete(id);
      }
    }
    for (const d of displaysList) {
      let win = screenPickOverlays.get(d.id);
      if (!win || win.isDestroyed()) {
        const overlayWindowType = resolveFloatingOverlayWindowType(process.platform);
        win = new BrowserWindow({
          x: d.bounds.x,
          y: d.bounds.y,
          width: d.bounds.width,
          height: d.bounds.height,
          frame: false,
          transparent: true,
          backgroundColor: '#00000000',
          hasShadow: false,
          resizable: false,
          movable: false,
          minimizable: false,
          maximizable: false,
          fullscreenable: false,
          skipTaskbar: true,
          focusable: true,
          acceptFirstMouse: true,
          show: false,
          ...(overlayWindowType ? { type: overlayWindowType } : {}),
          webPreferences: {
            preload: preloadPath,
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
          },
        });
        attachAuxiliarySkipTaskbarGuards(win);
        attachWindowNavigationAndState(win);
        if (process.platform === 'darwin') {
          win.setAlwaysOnTop(true, 'pop-up-menu', 1);
          win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
        } else {
          win.setAlwaysOnTop(true, 'screen-saver');
        }
        win.setIgnoreMouseEvents(false);
        screenPickOverlays.set(d.id, win);
        win.on('closed', () => {
          if (screenPickOverlays.get(d.id) === win) {
            screenPickOverlays.delete(d.id);
          }
        });
        const overlayUrl = buildRendererAppUrl(resolveBaseAppUrl(), {
          screenPickOverlay: '1',
          displayId: d.id,
        });
        await win.loadURL(overlayUrl);
      } else {
        win.setBounds(d.bounds);
      }
      if (!win.isDestroyed()) {
        if (typeof win.showInactive === 'function') win.showInactive();
        else win.show();
      }
    }
    try {
      const pt = screen.getCursorScreenPoint();
      const nearest = screen.getDisplayNearestPoint(pt);
      const focusedOverlay = screenPickOverlays.get(String(nearest.id));
      if (focusedOverlay && !focusedOverlay.isDestroyed()) {
        focusedOverlay.focus();
      }
    } catch {
      // ignore focus lookup errors
    }
    if (!spotlightHiddenForScreenPick && spotlightWindow && !spotlightWindow.isDestroyed() && spotlightWindow.isVisible()) {
      if (process.platform === 'darwin') {
        spotlightWindow.setAlwaysOnTop(true, 'pop-up-menu', 2);
      }
      spotlightWindow.moveTop?.();
    }
  };

  const hideScreenPickOverlays = () => {
    for (const win of screenPickOverlays.values()) {
      if (!win.isDestroyed()) {
        win.hide();
      }
    }
  };

  // Exclude only internal overlay / HUD windows so RokBot's own main, popout,
  // and workbench windows can be pointed at and captured just like any other app.
  const collectScreenPickExcludedWindowIds = (): number[] => {
    const candidates: Array<BrowserWindow | null | undefined> = [
      ...screenPickOverlays.values(),
      spotlightWindow,
      desktopMountWindow,
      floatingApprovalWindow,
      cuaIndicatorWindow,
      callBarWindow,
      teachBarWindow,
      teachAnnotateWindow,
    ];
    const ids: number[] = [];
    for (const win of candidates) {
      if (!win || win.isDestroyed()) continue;
      try {
        const wid = parseMediaSourceWindowId(win.getMediaSourceId?.());
        if (wid !== null) ids.push(wid);
      } catch {
        // ignore window lookup failures
      }
    }
    return ids;
  };

  const screenPickController = new ScreenPickController({
    platform: desktopPlatform(),
    getExcludeWindowIds: collectScreenPickExcludedWindowIds,
    helperPath: resolveDefaultMacCuaHelperPath(path.resolve(__dirname, '../..')),
    getDisplays: () =>
      screen.getAllDisplays().map((d) => ({
        id: String(d.id),
        bounds: { x: d.bounds.x, y: d.bounds.y, width: d.bounds.width, height: d.bounds.height },
        scaleFactor: d.scaleFactor || 1,
      })),
    getDisplayNearestPoint: (pt) => {
      const d = screen.getDisplayNearestPoint({ x: Math.round(pt.x), y: Math.round(pt.y) });
      return {
        id: String(d.id),
        bounds: { x: d.bounds.x, y: d.bounds.y, width: d.bounds.width, height: d.bounds.height },
        scaleFactor: d.scaleFactor || 1,
      };
    },
    ensureOverlays: ensureScreenPickOverlays,
    hideOverlays: hideScreenPickOverlays,
    broadcastState: broadcastScreenPickState,
    emitPicked: (item, mode, replaces) => {
      const payload = { item, mode, replaces };
      if (spotlightWindow && !spotlightWindow.isDestroyed()) {
        spotlightWindow.webContents.send(IPC.SCREEN_PICK_PICKED, payload);
      }
      if (mode !== 'add') {
        screenPickController.stop();
        spotlightHiddenForScreenPick = false;
        spotlightShouldRestoreOnPickCancel = false;
        if (spotlightWindow && !spotlightWindow.isDestroyed()) {
          positionAndShowSpotlight(spotlightWindow);
        }
      }
    },
    emitUnpicked: (pickId) => {
      if (spotlightWindow && !spotlightWindow.isDestroyed()) {
        spotlightWindow.webContents.send(IPC.SCREEN_PICK_UNPICKED, pickId);
      }
    },
    emitVoicePicked: (item) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send(IPC.SCREEN_PICK_VOICE_PICKED, item);
      }
      if (spotlightWindow && !spotlightWindow.isDestroyed()) {
        spotlightWindow.webContents.send(IPC.SCREEN_PICK_VOICE_PICKED, item);
      }
      for (const popout of popoutWindows.values()) {
        if (!popout.isDestroyed()) {
          popout.webContents.send(IPC.SCREEN_PICK_VOICE_PICKED, item);
        }
      }
    },
    listWindowsFallback: async () => {
      try {
        const res = await cuaDriver.executeCommand('cua_list_windows', {}, { skipPermissionCheck: true, silent: true });
        const list = Array.isArray(res.windows) ? res.windows : [];
        return list.map((w: Record<string, unknown>) => ({
          appName: String(w.appName ?? ''),
          title: String(w.title ?? ''),
          bounds: (w.bounds as { x: number; y: number; width: number; height: number }) ?? { x: 0, y: 0, width: 0, height: 0 },
          ...(typeof w.pid === 'number' ? { pid: w.pid } : {}),
        }));
      } catch {
        return [];
      }
    },
    captureDisplayFallback: async (display, localRect) => {
      const hiddenOverlays: BrowserWindow[] = [];
      try {
        for (const ov of screenPickOverlays.values()) {
          if (!ov.isDestroyed() && ov.isVisible()) {
            ov.hide();
            hiddenOverlays.push(ov);
          }
        }
        if (hiddenOverlays.length > 0) {
          await new Promise((r) => setTimeout(r, 40));
        }
        const sources = await desktopCapturer.getSources({
          types: ['screen'],
          thumbnailSize: {
            width: Math.max(1, Math.round(display.bounds.width * display.scaleFactor)),
            height: Math.max(1, Math.round(display.bounds.height * display.scaleFactor)),
          },
        });
        const src = sources.find((s) => s.display_id === display.id) ?? sources[0];
        if (!src || src.thumbnail.isEmpty()) return null;
        const size = src.thumbnail.getSize();
        const sx = size.width / Math.max(1, display.bounds.width);
        const sy = size.height / Math.max(1, display.bounds.height);
        const cropped = src.thumbnail.crop({
          x: Math.max(0, Math.round(localRect.x * sx)),
          y: Math.max(0, Math.round(localRect.y * sy)),
          width: Math.max(1, Math.min(size.width, Math.round(localRect.width * sx))),
          height: Math.max(1, Math.min(size.height, Math.round(localRect.height * sy))),
        });
        const png = cropped.toPNG();
        const cs = cropped.getSize();
        return {
          base64: png.toString('base64'),
          mimeType: 'image/png',
          width: cs.width,
          height: cs.height,
          filename: `screen-pick-${Date.now()}-${cs.width}x${cs.height}.png`,
        };
      } catch {
        return null;
      } finally {
        if (hiddenOverlays.length > 0 && screenPickController.isActive()) {
          for (const ov of hiddenOverlays) {
            if (!ov.isDestroyed()) {
              if (typeof ov.showInactive === 'function') ov.showInactive();
              else ov.show();
            }
          }
        }
      }
    },
  });

  const positionAndShowSpotlight = (win: BrowserWindow) => {
    const cursorFollow = runtimeSettingsStore.getSpotlightCursorFollow();
    if (cursorFollow) {
      const pt = screen.getCursorScreenPoint();
      const area = screen.getDisplayNearestPoint(pt).workArea;
      const computed = computeSpotlightBounds(area, { cursorFollow: true, cursor: pt });
      const maxX = area.x + Math.max(8, area.width - spotlightWidth - 8);
      const maxY = area.y + Math.max(8, area.height - spotlightHeight - 8);
      const x = Math.max(area.x + 8, Math.min(maxX, Math.round(pt.x - spotlightWidth / 2)));
      const y = Math.max(area.y + 8, Math.min(maxY, Math.round(pt.y - 12)));
      win.setBounds({
        x: Number.isFinite(x) ? x : computed.x,
        y: Number.isFinite(y) ? y : computed.y,
        width: spotlightWidth,
        height: spotlightHeight,
      });
    } else {
      const area = getActiveDisplayWorkArea();
      const x = Math.round(area.x + (area.width - spotlightWidth) / 2);
      const y = Math.round(area.y + Math.max(48, area.height - spotlightHeight - 64));
      win.setBounds({ x, y, width: spotlightWidth, height: spotlightHeight });
    }
    suspendDesktopMountForSpotlight();
    win.show();
    win.focus();
  };

  const openSpotlight = async (opts?: {
    agentId?: string;
    startPick?: boolean;
    trigger?: SpotlightOpenTrigger;
  }): Promise<boolean> => {
    spotlightDragSession = null;
    suspendDesktopMountForSpotlight();
    const win = await ensureSpotlightWindow();
    if (opts?.agentId?.trim()) {
      win.webContents.send(IPC.SPOTLIGHT_FOCUS_AGENT, opts.agentId.trim());
    }
    const shouldStartPick = resolveSpotlightAutoPick(
      opts?.trigger,
      {
        autoPickOnShortcut: runtimeSettingsStore.getSpotlightAutoPickOnShortcut(),
        autoPickOnFloatingButton: runtimeSettingsStore.getSpotlightAutoPickOnFloatingButton(),
      },
      opts?.startPick,
    );
    if (shouldStartPick) {
      if (win.isVisible()) win.hide();
      spotlightHiddenForScreenPick = true;
      spotlightShouldRestoreOnPickCancel = false;
      const voiceLive = currentCallBarState.visible && currentCallBarState.phase === 'live';
      await screenPickController.start({ voiceActive: voiceLive });
      return true;
    }
    spotlightHiddenForScreenPick = false;
    spotlightShouldRestoreOnPickCancel = false;
    positionAndShowSpotlight(win);
    return true;
  };

  const toggleSpotlight = async (): Promise<boolean> => {
    spotlightDragSession = null;
    if (screenPickController.getState().active) {
      finishScreenPickWithOptionalRestore();
      return false;
    }
    if (spotlightWindow && !spotlightWindow.isDestroyed() && spotlightWindow.isVisible()) {
      screenPickController.stop();
      spotlightWindow.hide();
      return false;
    }
    return openSpotlight({ trigger: 'shortcut' });
  };

  const ensureFloatingApprovalWindow = async (): Promise<BrowserWindow> =>
    ensureSingleFlightWindow({
      getWindow: () => floatingApprovalWindow,
      getCreating: () => floatingApprovalCreating,
      setCreating: (p) => { floatingApprovalCreating = p; },
      createAndLoad: async () => {
        const area = getActiveDisplayWorkArea();
        const width = 420;
        const height = 276;
        const overlayWindowType = resolveFloatingOverlayWindowType(process.platform);
        const win = new BrowserWindow({
          x: Math.round(area.x + area.width - width - 20),
          y: Math.round(area.y + 20),
          width,
          height,
          frame: false,
          transparent: true,
          alwaysOnTop: true,
          resizable: false,
          minimizable: false,
          maximizable: false,
          fullscreenable: false,
          skipTaskbar: true,
          hasShadow: false,
          roundedCorners: false,
          acceptFirstMouse: true,
          show: false,
          backgroundColor: '#00000000',
          ...(overlayWindowType ? { type: overlayWindowType } : {}),
          webPreferences: {
            preload: preloadPath,
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
          },
        });
        attachAuxiliarySkipTaskbarGuards(win);
        if (process.platform === 'darwin') {
          win.setAlwaysOnTop(true, 'pop-up-menu', 3);
          win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
        }
        win.setIgnoreMouseEvents(true, { forward: true });
        floatingApprovalWindow = win;
        attachWindowNavigationAndState(win);
        win.on('closed', () => {
          if (floatingApprovalWindow === win) {
            floatingApprovalWindow = null;
          }
        });
        const url = buildRendererAppUrl(resolveBaseAppUrl(), { floatingApproval: '1' });
        return loadAuxiliaryWindowUrl(win, url, (w) => {
          if (floatingApprovalWindow === w) floatingApprovalWindow = null;
        });
      },
    });

  const broadcastFloatingApprovalState = () => {
    const payload = { ...currentFloatingApprovalState };
    if (floatingApprovalWindow && !floatingApprovalWindow.isDestroyed()) {
      floatingApprovalWindow.webContents.send(IPC.FLOATING_APPROVAL_STATE_CHANGED, payload);
    }
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send(IPC.FLOATING_APPROVAL_STATE_CHANGED, payload);
    }
  };

  const broadcastDesktopMountState = () => {
    const payload = { ...currentDesktopMountState };
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) {
        win.webContents.send(IPC.DESKTOP_MOUNT_STATE_CHANGED, payload);
      }
    }
    syncTrayStatus();
  };

  const broadcastCallBarState = () => {
    const payload = { ...currentCallBarState };
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) {
        win.webContents.send(IPC.CALL_BAR_STATE_CHANGED, payload);
      }
    }
  };

  const ensureDesktopMountWindow = async (): Promise<BrowserWindow> =>
    ensureSingleFlightWindow({
      getWindow: () => desktopMountWindow,
      getCreating: () => desktopMountCreating,
      setCreating: (p) => { desktopMountCreating = p; },
      createAndLoad: async () => {
        const saved = runtimeSettingsStore.getDesktopMount();
        let area = getActiveDisplayWorkArea();
        if (typeof saved.x === 'number' && typeof saved.y === 'number') {
          try {
            area = screen.getDisplayNearestPoint({ x: saved.x, y: saved.y }).workArea;
          } catch {
            area = getActiveDisplayWorkArea();
          }
        }
        const moveFloatingWindow = (win: BrowserWindow, x: number, y: number, width: number, height: number) => {
          if (process.platform === 'win32') {
            win.setBounds({ x, y, width, height });
          } else {
            win.setPosition(x, y, false);
          }
        };
        const anchor = clampOrbPosition(saved.x, saved.y, area, DESKTOP_MOUNT_COMPACT_SIZE);
        desktopMountOrbAnchor = anchor;
        const width = DESKTOP_MOUNT_COMPACT_SIZE;
        const height = DESKTOP_MOUNT_COMPACT_SIZE;
        const win = new BrowserWindow({
          ...buildDesktopMountWindowOptions(process.platform, {
            x: anchor.x,
            y: anchor.y,
            width,
            height,
          }),
          webPreferences: {
            preload: preloadPath,
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
          },
        });
        attachAuxiliarySkipTaskbarGuards(win);
        if (process.platform === 'darwin') {
          win.setAlwaysOnTop(true, 'floating');
          win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
        }
        // Pass transparent outer margins through to apps beneath; orb/pill/menu opt in on hover.
        win.setIgnoreMouseEvents(true, { forward: true });
        void moveFloatingWindow;
        desktopMountWindow = win;
        attachWindowNavigationAndState(win);
        win.on('blur', () => {
          if (desktopMountDragSession) return;
          if (desktopMountMenuOpen && !win.isDestroyed()) {
            desktopMountMenuOpen = false;
            win.webContents.send(IPC.DESKTOP_MOUNT_DISMISS_MENU);
          }
        });
        win.on('closed', () => {
          if (desktopMountWindow === win) {
            desktopMountWindow = null;
            desktopMountMenuOpen = false;
            desktopMountDragSession = null;
            if (currentDesktopMountState.visible) {
              currentDesktopMountState = { ...currentDesktopMountState, visible: false };
              broadcastDesktopMountState();
            }
          }
        });
        const url = buildRendererAppUrl(resolveBaseAppUrl(), { desktopMount: '1' });
        return loadAuxiliaryWindowUrl(win, url, (w) => {
          if (desktopMountWindow === w) desktopMountWindow = null;
        });
      },
    });

  const showDesktopMount = async (agentId?: string) => {
    const win = await ensureDesktopMountWindow();
    const nextAgentId = agentId?.trim() || currentDesktopMountState.agentId || currentViewingAgentId || undefined;
    currentDesktopMountState = {
      ...currentDesktopMountState,
      visible: true,
      ...(nextAgentId ? { agentId: nextAgentId } : {}),
    };
    await runtimeSettingsStore.setDesktopMount({
      enabled: true,
      ...(nextAgentId ? { agentId: nextAgentId } : {}),
    });
    if (typeof win.showInactive === 'function') win.showInactive();
    else win.show();
    enforceAuxiliaryWindowSkipTaskbar(win);
    broadcastDesktopMountState();
    return { ...currentDesktopMountState };
  };

  const suspendDesktopMountForSpotlight = () => {
    if (
      currentDesktopMountState.visible &&
      desktopMountWindow &&
      !desktopMountWindow.isDestroyed() &&
      desktopMountWindow.isVisible()
    ) {
      desktopMountSuspendedBySpotlight = true;
      desktopMountWindow.hide();
    }
  };

  const restoreDesktopMountAfterSpotlight = () => {
    if (!desktopMountSuspendedBySpotlight) return;
    if (spotlightHiddenForScreenPick || screenPickController.getState().active) return;
    desktopMountSuspendedBySpotlight = false;
    if (
      currentDesktopMountState.visible &&
      desktopMountWindow &&
      !desktopMountWindow.isDestroyed()
    ) {
      if (typeof desktopMountWindow.showInactive === 'function') desktopMountWindow.showInactive();
      else desktopMountWindow.show();
      enforceAuxiliaryWindowSkipTaskbar(desktopMountWindow);
    }
  };

  const hideDesktopMount = async () => {
    desktopMountSuspendedBySpotlight = false;
    if (desktopMountWindow && !desktopMountWindow.isDestroyed()) {
      desktopMountWindow.hide();
    }
    currentDesktopMountState = { ...currentDesktopMountState, visible: false };
    await runtimeSettingsStore.setDesktopMount({ enabled: false });
    broadcastDesktopMountState();
    return { ...currentDesktopMountState };
  };

  const ensureCallBarWindow = async (): Promise<BrowserWindow> =>
    ensureSingleFlightWindow({
      getWindow: () => callBarWindow,
      getCreating: () => callBarCreating,
      setCreating: (p) => { callBarCreating = p; },
      createAndLoad: async () => {
        const area = getActiveDisplayWorkArea();
        const initialPos = clampCallBarPosition(
          callBarAnchor?.x,
          callBarAnchor?.y,
          area,
          CALL_BAR_WIDTH,
          CALL_BAR_COMPACT_HEIGHT,
        );
        callBarAnchor = initialPos;
        callBarVerticalAlign = 'top';
        const overlayWindowType = resolveFloatingOverlayWindowType(process.platform);
        const win = new BrowserWindow({
          x: initialPos.x,
          y: initialPos.y,
          width: CALL_BAR_WIDTH,
          height: CALL_BAR_COMPACT_HEIGHT,
          frame: false,
          transparent: true,
          alwaysOnTop: true,
          focusable: false,
          ...(overlayWindowType ? { type: overlayWindowType } : {}),
          skipTaskbar: true,
          hasShadow: false,
          resizable: false,
          minimizable: false,
          maximizable: false,
          fullscreenable: false,
          roundedCorners: false,
          acceptFirstMouse: true,
          show: false,
          backgroundColor: '#00000000',
          webPreferences: {
            preload: preloadPath,
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
          },
        });
        attachAuxiliarySkipTaskbarGuards(win);
        if (process.platform === 'darwin') {
          win.setAlwaysOnTop(true, 'floating');
          win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
        }
        win.setIgnoreMouseEvents(true, { forward: true });
        callBarWindow = win;
        attachWindowNavigationAndState(win);
        win.on('closed', () => {
          if (callBarWindow === win) {
            callBarWindow = null;
            callBarDragSession = null;
          }
        });
        const url = buildRendererAppUrl(resolveBaseAppUrl(), { callBar: '1' });
        return loadAuxiliaryWindowUrl(win, url, (w) => {
          if (callBarWindow === w) callBarWindow = null;
        });
      },
    });

  const ensureCuaIndicatorWindow = async (): Promise<BrowserWindow> =>
    ensureSingleFlightWindow({
      getWindow: () => cuaIndicatorWindow,
      getCreating: () => cuaIndicatorCreating,
      setCreating: (p) => { cuaIndicatorCreating = p; },
      createAndLoad: async () => {
        const area = getActiveDisplayWorkArea();
        const width = 380;
        const height = 58;
        const x = Math.round(area.x + (area.width - width) / 2);
        const y = Math.round(area.y + area.height - height - 22);
        const overlayWindowType = resolveFloatingOverlayWindowType(process.platform);
        const win = new BrowserWindow({
          x,
          y,
          width,
          height,
          frame: false,
          transparent: true,
          alwaysOnTop: true,
          focusable: false,
          ...(overlayWindowType ? { type: overlayWindowType } : {}),
          skipTaskbar: true,
          hasShadow: false,
          resizable: false,
          minimizable: false,
          maximizable: false,
          fullscreenable: false,
          roundedCorners: false,
          acceptFirstMouse: true,
          show: false,
          backgroundColor: '#00000000',
          webPreferences: {
            preload: preloadPath,
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
          },
        });
        attachAuxiliarySkipTaskbarGuards(win);
        if (process.platform === 'darwin') {
          win.setAlwaysOnTop(true, 'floating');
          win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
        }
        win.setIgnoreMouseEvents(true, { forward: true });
        cuaIndicatorWindow = win;
        attachWindowNavigationAndState(win);
        win.on('closed', () => {
          if (cuaIndicatorWindow === win) {
            cuaIndicatorWindow = null;
          }
        });
        const url = buildRendererAppUrl(resolveBaseAppUrl(), { cuaIndicator: '1' });
        return loadAuxiliaryWindowUrl(win, url, (w) => {
          if (cuaIndicatorWindow === w) cuaIndicatorWindow = null;
        });
      },
    });

  const captureCappedDesktopScreenshot = async (): Promise<{
    base64: string;
    mimeType: 'image/jpeg' | 'image/png';
    width: number;
    height: number;
  } | null> => {
    try {
      const res = await cuaDriver.executeCommand(
        'cua_screenshot',
        { format: 'jpeg', quality: 68 },
        { skipPermissionCheck: true, silent: true },
      );
      if (typeof res.screenshotBase64 === 'string' && res.screenshotBase64.length > 0) {
        let base64 = res.screenshotBase64;
        let mimeType: 'image/jpeg' | 'image/png' = res.mimeType === 'image/png' ? 'image/png' : 'image/jpeg';
        let width = Number(res.width ?? 1280);
        let height = Number(res.height ?? 720);
        if (base64.length > 1_400_000) {
          try {
            const rawImg = nativeImage.createFromBuffer(Buffer.from(base64, 'base64'));
            if (!rawImg.isEmpty()) {
              const sz = rawImg.getSize();
              const maxEdge = Math.max(sz.width, sz.height);
              const scaled =
                maxEdge > 1280
                  ? sz.width >= sz.height
                    ? rawImg.resize({ width: 1280 })
                    : rawImg.resize({ height: 1280 })
                  : rawImg;
              const jpeg = scaled.toJPEG(65);
              if (jpeg.length > 0) {
                base64 = jpeg.toString('base64');
                mimeType = 'image/jpeg';
                const outSz = scaled.getSize();
                width = outSz.width || width;
                height = outSz.height || height;
              }
            }
          } catch {
            // keep original screenshot if re-encoding fails
          }
        }
        return { base64, mimeType, width, height };
      }
    } catch {
      // ignore screenshot errors
    }
    return null;
  };

  const readCuaActiveWindowContext = async (): Promise<{ appName?: string; title?: string } | null> => {
    try {
      const winRes = await cuaDriver.executeCommand(
        'cua_active_window',
        {},
        { skipPermissionCheck: true, silent: true },
      );
      const w = (winRes.window ?? null) as { appName?: string; title?: string } | null;
      if (!w) return null;
      return { appName: w.appName, title: w.title };
    } catch {
      return null;
    }
  };

  const liveVisionController = new LiveScreenVisionController({
    captureScreen: captureCappedDesktopScreenshot,
    readContext: readCuaActiveWindowContext,
  });

  const teachCaptureController = new TeachDesktopCaptureController({
    captureScreen: captureCappedDesktopScreenshot,
    readActiveWindow: readCuaActiveWindowContext,
    getCursorPoint: () => {
      try {
        return screen.getCursorScreenPoint();
      } catch {
        return { x: 0, y: 0 };
      }
    },
    getDisplayForPoint: (pt) => {
      try {
        const b = screen.getDisplayNearestPoint({ x: Math.round(pt.x), y: Math.round(pt.y) }).bounds;
        return { x: b.x, y: b.y, width: b.width, height: b.height };
      } catch {
        const area = getActiveDisplayWorkArea();
        return { x: area.x, y: area.y, width: area.width, height: area.height };
      }
    },
    inspectCursorPoint: async (pt) => {
      const hit = await screenPickController.inspectPointAt(pt);
      if (!hit) return null;
      return {
        appName: hit.appName,
        windowTitle: hit.windowTitle,
        ...(hit.element
          ? {
              element: {
                role: hit.element.role,
                roleDescription: hit.element.roleDescription,
                label: hit.element.label,
                value: hit.element.value,
                url: hit.element.url,
              },
            }
          : {}),
      };
    },
  });

  const TEACH_BAR_WIDTH = 440;
  const TEACH_BAR_HEIGHT = 60;

  const broadcastTeachBarState = () => {
    const snap = { ...currentTeachBarState };
    if (teachBarWindow && !teachBarWindow.isDestroyed()) {
      teachBarWindow.webContents.send(IPC.TEACH_BAR_STATE_CHANGED, snap);
    }
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send(IPC.TEACH_BAR_STATE_CHANGED, snap);
    }
  };

  const broadcastTeachBarAction = (action: import('../shared/desktop-bridge.js').TeachBarAction) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send(IPC.TEACH_BAR_ACTION_EVENT, action);
    }
    if (spotlightWindow && !spotlightWindow.isDestroyed()) {
      spotlightWindow.webContents.send(IPC.TEACH_BAR_ACTION_EVENT, action);
    }
    for (const popout of popoutWindows.values()) {
      if (!popout.isDestroyed()) {
        popout.webContents.send(IPC.TEACH_BAR_ACTION_EVENT, action);
      }
    }
  };

  const broadcastTeachAnnotateState = () => {
    const snap = { ...currentTeachAnnotateState };
    if (teachAnnotateWindow && !teachAnnotateWindow.isDestroyed()) {
      teachAnnotateWindow.webContents.send(IPC.TEACH_ANNOTATE_STATE_CHANGED, snap);
    }
  };

  const ensureTeachBarWindow = async (): Promise<BrowserWindow> => {
    if (teachBarWindow && !teachBarWindow.isDestroyed()) {
      return teachBarWindow;
    }
    if (teachBarCreating) {
      return teachBarCreating;
    }
    const task = (async (): Promise<BrowserWindow> => {
      if (teachBarWindow && !teachBarWindow.isDestroyed()) {
        return teachBarWindow;
      }
      const area = getActiveDisplayWorkArea();
      const x = teachBarAnchor?.x ?? Math.round(area.x + (area.width - TEACH_BAR_WIDTH) / 2);
      const y = teachBarAnchor?.y ?? Math.round(area.y + 18);
      teachBarAnchor = { x, y };
      const overlayWindowType = resolveFloatingOverlayWindowType(process.platform);
      const win = new BrowserWindow({
        x,
        y,
        width: TEACH_BAR_WIDTH,
        height: TEACH_BAR_HEIGHT,
        frame: false,
        transparent: true,
        alwaysOnTop: true,
        focusable: false,
        ...(overlayWindowType ? { type: overlayWindowType } : {}),
        skipTaskbar: true,
        hasShadow: false,
        resizable: false,
        minimizable: false,
        maximizable: false,
        fullscreenable: false,
        roundedCorners: false,
        acceptFirstMouse: true,
        show: false,
        backgroundColor: '#00000000',
        webPreferences: {
          preload: preloadPath,
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true,
        },
      });
      attachAuxiliarySkipTaskbarGuards(win);
      if (process.platform === 'darwin') {
        win.setAlwaysOnTop(true, 'floating');
        win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
      }
      win.setIgnoreMouseEvents(true, { forward: true });
      teachBarWindow = win;
      attachWindowNavigationAndState(win);
      win.on('closed', () => {
        if (teachBarWindow === win) {
          teachBarWindow = null;
          teachBarDragSession = null;
          unregisterTeachShortcuts();
          currentTeachBarState = { ...currentTeachBarState, visible: false };
          currentTeachAnnotateState = { ...currentTeachAnnotateState, visible: false };
          const annotateWin = teachAnnotateWindow;
          teachAnnotateWindow = null;
          if (annotateWin && !annotateWin.isDestroyed()) {
            annotateWin.close();
          }
          if (mainWindow && !mainWindow.isDestroyed() && !currentCallBarState.visible) {
            mainWindow.webContents.setBackgroundThrottling(true);
          }
          broadcastTeachAnnotateState();
          broadcastTeachBarState();
        }
      });
      const url = buildRendererAppUrl(resolveBaseAppUrl(), { teachBar: '1' });
      await win.loadURL(url);
      return win;
    })();
    teachBarCreating = task;
    try {
      return await task;
    } finally {
      if (teachBarCreating === task) {
        teachBarCreating = null;
      }
    }
  };

  const ensureTeachAnnotateWindow = async (): Promise<BrowserWindow> => {
    if (teachAnnotateWindow && !teachAnnotateWindow.isDestroyed()) {
      return teachAnnotateWindow;
    }
    if (teachAnnotateCreating) {
      return teachAnnotateCreating;
    }
    const task = (async (): Promise<BrowserWindow> => {
      if (teachAnnotateWindow && !teachAnnotateWindow.isDestroyed()) {
        return teachAnnotateWindow;
      }
      const cur = (() => {
        try {
          return screen.getCursorScreenPoint();
        } catch {
          return { x: 0, y: 0 };
        }
      })();
      const bounds = (() => {
        try {
          return screen.getDisplayNearestPoint(cur).bounds;
        } catch {
          return getActiveDisplayWorkArea();
        }
      })();
      const overlayWindowType = resolveFloatingOverlayWindowType(process.platform);
      const win = new BrowserWindow({
        x: bounds.x,
        y: bounds.y,
        width: bounds.width,
        height: bounds.height,
        frame: false,
        transparent: true,
        alwaysOnTop: true,
        focusable: true,
        ...(overlayWindowType ? { type: overlayWindowType } : {}),
        skipTaskbar: true,
        hasShadow: false,
        resizable: false,
        minimizable: false,
        maximizable: false,
        fullscreenable: false,
        roundedCorners: false,
        acceptFirstMouse: true,
        show: false,
        backgroundColor: '#00000000',
        webPreferences: {
          preload: preloadPath,
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true,
        },
      });
      attachAuxiliarySkipTaskbarGuards(win);
      if (process.platform === 'darwin') {
        win.setAlwaysOnTop(true, 'screen-saver');
        win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
      }
      teachAnnotateWindow = win;
      attachWindowNavigationAndState(win);
      win.on('closed', () => {
        if (teachAnnotateWindow === win) {
          teachAnnotateWindow = null;
          if (currentTeachAnnotateState.visible) {
            currentTeachAnnotateState = { ...currentTeachAnnotateState, visible: false };
            broadcastTeachAnnotateState();
          }
        }
      });
      const url = buildRendererAppUrl(resolveBaseAppUrl(), { teachAnnotate: '1' });
      await win.loadURL(url);
      return win;
    })();
    teachAnnotateCreating = task;
    try {
      return await task;
    } finally {
      if (teachAnnotateCreating === task) {
        teachAnnotateCreating = null;
      }
    }
  };

  const openTeachAnnotateOverlay = async (
    patch?: Partial<import('../shared/desktop-bridge.js').DesktopTeachAnnotateState>,
  ) => {
    const win = await ensureTeachAnnotateWindow();
    const cur = (() => {
      try {
        return screen.getCursorScreenPoint();
      } catch {
        return { x: 0, y: 0 };
      }
    })();
    const bounds = (() => {
      try {
        return screen.getDisplayNearestPoint(cur).bounds;
      } catch {
        return getActiveDisplayWorkArea();
      }
    })();
    win.setBounds(bounds);
    currentTeachAnnotateState = {
      ...currentTeachAnnotateState,
      ...(patch ?? {}),
      visible: true,
    };
    win.setIgnoreMouseEvents(false);
    win.show();
    win.focus();
    enforceAuxiliaryWindowSkipTaskbar(win);
    broadcastTeachAnnotateState();
    return { ...currentTeachAnnotateState };
  };

  const closeTeachAnnotateOverlay = () => {
    currentTeachAnnotateState = { ...currentTeachAnnotateState, visible: false };
    if (teachAnnotateWindow && !teachAnnotateWindow.isDestroyed()) {
      teachAnnotateWindow.hide();
    }
    broadcastTeachAnnotateState();
  };

  const conflictsWithCoordinatorShortcut = (accel: string): boolean => {
    const norm = normalizeAccelerator(accel, process.platform);
    if (!norm) return false;
    const spotNorm = normalizeAccelerator(shortcutCoordinator.getSpotlightShortcut(), process.platform);
    const cuaNorm = normalizeAccelerator(shortcutCoordinator.getCuaShortcut(), process.platform);
    return norm === spotNorm || norm === cuaNorm;
  };

  const registerTeachShortcuts = () => {
    if (teachShortcutsRegistered) return;
    teachShortcutsRegistered = true;
    const bindings: Array<{ accel: string; handler: () => void }> = [
      {
        accel: 'Alt+Shift+D',
        handler: () => {
          if (currentTeachAnnotateState.visible) {
            closeTeachAnnotateOverlay();
          } else {
            void openTeachAnnotateOverlay({
              agentId: currentTeachBarState.agentId,
              agentName: currentTeachBarState.agentName,
              title: currentTeachBarState.title,
            });
          }
        },
      },
      {
        accel: 'Alt+Shift+P',
        handler: () => {
          broadcastTeachBarAction('capture-step');
        },
      },
    ];
    for (const { accel, handler } of bindings) {
      if (conflictsWithCoordinatorShortcut(accel)) continue;
      try {
        if (globalShortcut.isRegistered(accel)) continue;
        if (globalShortcut.register(accel, handler)) {
          registeredTeachAccelerators.add(accel);
        }
      } catch {
        // ignore if shortcut unavailable
      }
    }
  };

  const unregisterTeachShortcuts = () => {
    if (!teachShortcutsRegistered && registeredTeachAccelerators.size === 0) return;
    teachShortcutsRegistered = false;
    for (const acc of registeredTeachAccelerators) {
      try {
        globalShortcut.unregister(acc);
      } catch {
        // ignore
      }
    }
    registeredTeachAccelerators.clear();
  };

  const registerSpotlightShortcut = (accel: string): { ok: boolean; error?: string } => {
    const res = shortcutCoordinator.setSpotlightShortcut(accel);
    currentSpotlightShortcut = res.shortcut;
    return { ok: res.ok, ...(res.error ? { error: res.error } : {}) };
  };

  const hideSpotlight = (): boolean => {
    screenPickController.stop();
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
    let windowRole: 'main' | 'popout' | 'spotlight' | 'desktop-mount' | 'call-bar' | 'workbench-popout' | 'cua-indicator' | 'screen-pick-overlay' | 'floating-approval' | 'teach-bar' | 'teach-annotate' = 'main';
    let popoutAgentId: string | null = null;
    let popoutWorkbenchTabId: string | null = null;
    let popoutWorkbenchTitle: string | null = null;
    if (senderWin && senderWin === spotlightWindow) {
      windowRole = 'spotlight';
    } else if (senderWin && senderWin === desktopMountWindow) {
      windowRole = 'desktop-mount';
    } else if (senderWin && senderWin === callBarWindow) {
      windowRole = 'call-bar';
    } else if (senderWin && senderWin === teachBarWindow) {
      windowRole = 'teach-bar';
    } else if (senderWin && senderWin === teachAnnotateWindow) {
      windowRole = 'teach-annotate';
    } else if (senderWin && senderWin === cuaIndicatorWindow) {
      windowRole = 'cua-indicator';
    } else if (senderWin && senderWin === floatingApprovalWindow) {
      windowRole = 'floating-approval';
    } else if (senderWin && [...screenPickOverlays.values()].includes(senderWin)) {
      windowRole = 'screen-pick-overlay';
    } else if (senderWin) {
      for (const [aid, pw] of popoutWindows.entries()) {
        if (!pw.isDestroyed() && pw === senderWin) {
          windowRole = 'popout';
          popoutAgentId = aid;
          break;
        }
      }
      if (windowRole === 'main') {
        for (const [tid, entry] of workbenchPopoutWindows.entries()) {
          if (!entry.win.isDestroyed() && entry.win === senderWin) {
            windowRole = 'workbench-popout';
            popoutWorkbenchTabId = tid;
            popoutWorkbenchTitle = entry.title ?? null;
            break;
          }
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
        spotlightShortcut: currentSpotlightShortcut,
        cuaEmergencyStopShortcut: currentCuaEmergencyStopShortcut,
      },
      activeAccountId: credentialStore.getActiveAccountIdSync(),
      systemLocales: resolveSystemLocales(),
      windowRole,
      popoutAgentId,
      popoutWorkbenchTabId,
      popoutWorkbenchTitle,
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
  secureIpc.handleValidated(
    IPC.APP_SET_CUA_INDICATOR_ENABLED,
    IPC_ARG_SCHEMAS[IPC.APP_SET_CUA_INDICATOR_ENABLED],
    async (_event, enabled: boolean) => {
      const next = await runtimeSettingsStore.setCuaIndicatorEnabled(enabled);
      cuaIndicatorVisibility.setEnabled(next.cuaIndicatorEnabled !== false);
      broadcastToAllRenderers(IPC.APP_RUNTIME_PREFS_CHANGED, next);
      return next;
    },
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
      if (lang.trim().toLowerCase() === 'auto') {
        await runtimeSettingsStore.clearLanguage();
        currentLanguage = detectSystemLanguage({
          preferredLanguages:
            typeof app.getPreferredSystemLanguages === 'function' ? app.getPreferredSystemLanguages() : [],
          appLocale: app.getLocale(),
        });
      } else {
        currentLanguage = await runtimeSettingsStore.setLanguage(lang);
      }
      toastManager.setLanguage(currentLanguage);
      currentAttentionBots = deriveTrayAttentionBots(trackedTrayAgents.values(), 3, currentLanguage);
      syncTrayStatus();
      syncApplicationMenuRef?.();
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

  const resetCrossAccountSessionState = async () => {
    attachmentStaging.resetForAccountSwitch();
    hostBridge.clearVncTicketCache();
    hostBridge.resetVoiceProxyForAccountSwitch();
    codingWorkbenchRef?.resetForAccountSwitch();
    workbenchRemoteServiceRef?.resetForAccountSwitch();
    clearLegacyMediaMetaCache();
    await clearStableProxyCookies();
  };

  secureIpc.handleValidated(
    IPC.ACCOUNTS_PAIR,
    IPC_ARG_SCHEMAS[IPC.ACCOUNTS_PAIR],
    async (_event, req) => {
      try {
        const account = await hostBridge.pair(req);
        await resetCrossAccountSessionState();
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
        syncApplicationMenuRef?.();
        broadcastToAllRenderers(IPC.ACCOUNTS_CHANGED, account);
        cuaRelay.reconnect();
        void agyRemoteService.start().catch(() => undefined);
        void workbenchRemoteServiceRef?.start().catch(() => undefined);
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
      await resetCrossAccountSessionState();
      await tailcat.syncAccount(account).catch(() => undefined);
      if (account && account.preferTailcat !== false) {
        void refreshTailcatLinkFromHost({ force: true, minIntervalMs: 0 });
      }
      currentAccountIsAdmin = account?.user?.role?.toLowerCase() === 'admin';
      resetAccountTrayState();
      syncApplicationMenuRef?.();
      hostBridge.restartStreams();
      broadcastToAllRenderers(IPC.ACCOUNTS_CHANGED, account);
      cuaRelay.reconnect();
      agyRemoteService.reconnect();
      workbenchRemoteServiceRef?.reconnect();
      return account;
    },
  );

  secureIpc.handleValidated(
    IPC.ACCOUNTS_REMOVE,
    IPC_ARG_SCHEMAS[IPC.ACCOUNTS_REMOVE],
    async (_event, id) => {
      const removedAcc = (await credentialStore.listAccounts()).find((a) => a.id === id);
      const nextActive = await credentialStore.removeAccount(id);
      await resetCrossAccountSessionState();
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
      syncApplicationMenuRef?.();
      hostBridge.restartStreams();
      broadcastToAllRenderers(IPC.ACCOUNTS_CHANGED, nextActive);
      if (!nextActive) {
        cuaRelay.stop();
        void agyRemoteService.stop().catch(() => undefined);
        void workbenchRemoteServiceRef?.stop().catch(() => undefined);
      } else {
        cuaRelay.reconnect();
        agyRemoteService.reconnect();
        workbenchRemoteServiceRef?.reconnect();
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
  secureIpc.handleValidated(
    IPC.WINDOW_OPEN_WORKBENCH_POPOUT,
    IPC_ARG_SCHEMAS[IPC.WINDOW_OPEN_WORKBENCH_POPOUT],
    (_event, payload) =>
      openWorkbenchPopoutWindow(payload.tabId, {
        title: payload.title,
        alwaysOnTop: payload.alwaysOnTop,
        machineId: payload.machineId,
      }),
  );
  secureIpc.handleValidated(
    IPC.WINDOW_SET_ALWAYS_ON_TOP,
    IPC_ARG_SCHEMAS[IPC.WINDOW_SET_ALWAYS_ON_TOP],
    (event, alwaysOnTop) => {
      const win = BrowserWindow.fromWebContents(event.sender);
      if (!win || win.isDestroyed()) return false;
      const next = Boolean(alwaysOnTop);
      applyWindowAlwaysOnTop(win, next);
      return win.isAlwaysOnTop();
    },
  );
  secureIpc.handle(IPC.WINDOW_GET_ALWAYS_ON_TOP, (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win || win.isDestroyed()) return false;
    return win.isAlwaysOnTop();
  });
  secureIpc.handle(IPC.WINDOW_TOGGLE_SPOTLIGHT, () => toggleSpotlight());

  // Large attachment MessagePort zero-copy staging
  secureIpc.onValidated(
    IPC.ATTACHMENT_STAGE_OPEN_PORT,
    IPC_ARG_SCHEMAS[IPC.ATTACHMENT_STAGE_OPEN_PORT],
    (event, meta) => {
      const port = event.ports?.[0];
      if (!port) return;
      attachmentStaging.openPort(port, meta);
    },
  );
  secureIpc.handleValidated(
    IPC.ATTACHMENT_STAGE_READ_CHUNK,
    IPC_ARG_SCHEMAS[IPC.ATTACHMENT_STAGE_READ_CHUNK],
    (_event, payload) => attachmentStaging.readSlice(payload.stageId, payload.offset, payload.length),
  );
  secureIpc.handleValidated(
    IPC.ATTACHMENT_STAGE_RELEASE,
    IPC_ARG_SCHEMAS[IPC.ATTACHMENT_STAGE_RELEASE],
    (_event, stageId) => attachmentStaging.release(stageId),
  );

  // Desktop floating Bot (Desktop Mount)
  secureIpc.handle(IPC.DESKTOP_MOUNT_GET, () => ({ ...currentDesktopMountState }));
  secureIpc.handleValidated(
    IPC.DESKTOP_MOUNT_SHOW,
    IPC_ARG_SCHEMAS[IPC.DESKTOP_MOUNT_SHOW],
    (_event, agentId) => showDesktopMount(agentId),
  );
  secureIpc.handle(IPC.DESKTOP_MOUNT_HIDE, () => hideDesktopMount());
  secureIpc.handleValidated(
    IPC.DESKTOP_MOUNT_SET_IGNORE_MOUSE,
    IPC_ARG_SCHEMAS[IPC.DESKTOP_MOUNT_SET_IGNORE_MOUSE],
    (_event, ignore) => {
      if (desktopMountWindow && !desktopMountWindow.isDestroyed()) {
        desktopMountWindow.setIgnoreMouseEvents(Boolean(ignore), { forward: true });
      }
    },
  );
  secureIpc.handleValidated(
    IPC.DESKTOP_MOUNT_MOVE,
    IPC_ARG_SCHEMAS[IPC.DESKTOP_MOUNT_MOVE],
    async (_event, pos) => {
      if (!desktopMountWindow || desktopMountWindow.isDestroyed()) return;
      const bounds = desktopMountWindow.getBounds();
      const rawX = Number(pos?.x ?? bounds.x);
      const rawY = Number(pos?.y ?? bounds.y);
      let area = getActiveDisplayWorkArea();
      try {
        area = screen.getDisplayNearestPoint({ x: Math.round(rawX), y: Math.round(rawY) }).workArea;
      } catch {
        area = getActiveDisplayWorkArea();
      }
      const clamped = clampOrbPosition(rawX, rawY, area, DESKTOP_MOUNT_COMPACT_SIZE);
      desktopMountOrbAnchor = clamped;
      desktopMountWindow.setBounds({
        x: clamped.x,
        y: clamped.y,
        width: bounds.width,
        height: bounds.height,
      });
      currentDesktopMountState = { ...currentDesktopMountState, x: clamped.x, y: clamped.y };
      await runtimeSettingsStore.setDesktopMount({ x: clamped.x, y: clamped.y });
    },
  );
  secureIpc.handleValidated(
    IPC.DESKTOP_MOUNT_RESIZE,
    IPC_ARG_SCHEMAS[IPC.DESKTOP_MOUNT_RESIZE],
    (_event, size) => {
      if (!desktopMountWindow || desktopMountWindow.isDestroyed()) return;
      const bounds = desktopMountWindow.getBounds();
      const anchor = desktopMountOrbAnchor ?? { x: bounds.x, y: bounds.y };
      let area = getActiveDisplayWorkArea();
      try {
        area = screen.getDisplayNearestPoint({
          x: Math.round(anchor.x + DESKTOP_MOUNT_COMPACT_SIZE / 2),
          y: Math.round(anchor.y + DESKTOP_MOUNT_COMPACT_SIZE / 2),
        }).workArea;
      } catch {
        area = getActiveDisplayWorkArea();
      }
      const next = computeAnchoredMountBounds(
        anchor,
        { width: Number(size?.width ?? bounds.width), height: Number(size?.height ?? bounds.height) },
        area,
        DESKTOP_MOUNT_COMPACT_SIZE,
      );
      desktopMountOrbAnchor = { x: next.orbX, y: next.orbY };
      desktopMountWindow.setBounds({
        x: next.x,
        y: next.y,
        width: next.width,
        height: next.height,
      });
      if (size?.focusable === true) {
        desktopMountMenuOpen = true;
        setAuxiliaryWindowFocusable(desktopMountWindow, true);
        desktopMountWindow.show();
        desktopMountWindow.focus();
        enforceAuxiliaryWindowSkipTaskbar(desktopMountWindow);
      } else if (size?.focusable === false) {
        desktopMountMenuOpen = false;
        if (desktopMountWindow.isFocused()) {
          desktopMountWindow.blur();
        }
      }
      return {
        x: next.x,
        y: next.y,
        width: next.width,
        height: next.height,
        horizontalAlign: next.horizontalAlign,
        verticalAlign: next.verticalAlign,
      };
    },
  );
  secureIpc.handle(IPC.DESKTOP_MOUNT_DRAG_START, () => {
    if (!desktopMountWindow || desktopMountWindow.isDestroyed()) return;
    desktopMountWindow.setIgnoreMouseEvents(false);
    const cur = screen.getCursorScreenPoint();
    const bounds = desktopMountWindow.getBounds();
    const startOrb = desktopMountOrbAnchor ?? { x: bounds.x, y: bounds.y };
    desktopMountDragSession = {
      startCursorX: cur.x,
      startCursorY: cur.y,
      startOrbX: startOrb.x,
      startOrbY: startOrb.y,
    };
    return startOrb;
  });
  secureIpc.on(IPC.DESKTOP_MOUNT_DRAG_MOVE, () => {
    if (!desktopMountDragSession || !desktopMountWindow || desktopMountWindow.isDestroyed()) return;
    const cur = screen.getCursorScreenPoint();
    const rawX = desktopMountDragSession.startOrbX + (cur.x - desktopMountDragSession.startCursorX);
    const rawY = desktopMountDragSession.startOrbY + (cur.y - desktopMountDragSession.startCursorY);
    let area = getActiveDisplayWorkArea();
    try {
      area = screen.getDisplayNearestPoint(cur).workArea;
    } catch {
      area = getActiveDisplayWorkArea();
    }
    const clamped = clampOrbPosition(rawX, rawY, area, DESKTOP_MOUNT_COMPACT_SIZE);
    desktopMountOrbAnchor = clamped;
    if (process.platform === 'win32') {
      desktopMountWindow.setBounds({
        x: clamped.x,
        y: clamped.y,
        width: DESKTOP_MOUNT_COMPACT_SIZE,
        height: DESKTOP_MOUNT_COMPACT_SIZE,
      });
    } else {
      desktopMountWindow.setPosition(clamped.x, clamped.y, false);
    }
  });
  secureIpc.handleValidated(
    IPC.DESKTOP_MOUNT_DRAG_END,
    IPC_ARG_SCHEMAS[IPC.DESKTOP_MOUNT_DRAG_END],
    async (_event, persist) => {
      desktopMountDragSession = null;
      if (!desktopMountOrbAnchor) return;
      const anchor = { ...desktopMountOrbAnchor };
      if (persist !== false) {
        currentDesktopMountState = { ...currentDesktopMountState, x: anchor.x, y: anchor.y };
        await runtimeSettingsStore.setDesktopMount({ x: anchor.x, y: anchor.y });
      }
      return anchor;
    },
  );
  secureIpc.handleValidated(
    IPC.DESKTOP_MOUNT_SET_AGENT,
    IPC_ARG_SCHEMAS[IPC.DESKTOP_MOUNT_SET_AGENT],
    async (_event, agentId) => {
      const clean = String(agentId ?? '').trim();
      currentDesktopMountState = { ...currentDesktopMountState, agentId: clean || undefined };
      await runtimeSettingsStore.setDesktopMount({ agentId: clean || undefined });
      broadcastDesktopMountState();
      return { ...currentDesktopMountState };
    },
  );

  // Floating voice call capsule (CallBar)
  const getCallBarDisplayWorkArea = (anchor: { x: number; y: number } | null) => {
    if (!anchor) return getActiveDisplayWorkArea();
    try {
      return screen.getDisplayNearestPoint({
        x: Math.round(anchor.x + CALL_BAR_WIDTH / 2),
        y: Math.round(anchor.y + CALL_BAR_COMPACT_HEIGHT / 2),
      }).workArea;
    } catch {
      return getActiveDisplayWorkArea();
    }
  };
  const setCallBarWindowBounds = (
    win: BrowserWindow,
    bounds: { x: number; y: number; width: number; height: number },
  ) => {
    if (process.platform === 'win32') {
      // Avoid Electron Windows HiDPI hit-test drift when resizing a `resizable: false` HWND.
      win.setResizable(true);
      win.setBounds(bounds);
      win.setResizable(false);
    } else {
      win.setBounds(bounds);
    }
  };

  secureIpc.handle(IPC.CALL_BAR_GET, () => ({ ...currentCallBarState }));
  secureIpc.handleValidated(
    IPC.CALL_BAR_SHOW,
    IPC_ARG_SCHEMAS[IPC.CALL_BAR_SHOW],
    async (_event, patch) => {
      const win = await ensureCallBarWindow();
      const wasVisible = win.isVisible();
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.setBackgroundThrottling(false);
      }
      currentCallBarState = createShownCallBarState(
        currentCallBarState,
        patch as Partial<typeof currentCallBarState> | undefined,
        wasVisible,
    );
    if (!wasVisible) {
      const area = getCallBarDisplayWorkArea(callBarAnchor);
      const clamped = clampCallBarPosition(
        callBarAnchor?.x,
        callBarAnchor?.y,
        area,
        CALL_BAR_WIDTH,
        CALL_BAR_COMPACT_HEIGHT,
      );
      callBarDragSession = null;
      callBarAnchor = clamped;
      callBarVerticalAlign = 'top';
      setAuxiliaryWindowFocusable(win, false);
      setCallBarWindowBounds(win, {
        x: clamped.x,
        y: clamped.y,
        width: CALL_BAR_WIDTH,
        height: CALL_BAR_COMPACT_HEIGHT,
      });
      win.setIgnoreMouseEvents(true, { forward: true });
      if (typeof win.showInactive === 'function') win.showInactive();
      else win.show();
      enforceAuxiliaryWindowSkipTaskbar(win);
    }
    broadcastCallBarState();
    return { ...currentCallBarState };
  });
  secureIpc.handle(IPC.CALL_BAR_HIDE, () => {
    if (mainWindow && !mainWindow.isDestroyed() && !currentTeachBarState.visible) {
      mainWindow.webContents.setBackgroundThrottling(true);
    }
    if (callBarWindow && !callBarWindow.isDestroyed()) {
      callBarDragSession = null;
      if (callBarWindow.isFocused()) {
        callBarWindow.blur();
      }
      setAuxiliaryWindowFocusable(callBarWindow, false);
      const area = getCallBarDisplayWorkArea(callBarAnchor);
      const clamped = clampCallBarPosition(
        callBarAnchor?.x,
        callBarAnchor?.y,
        area,
        CALL_BAR_WIDTH,
        CALL_BAR_COMPACT_HEIGHT,
      );
      callBarAnchor = clamped;
      callBarVerticalAlign = 'top';
      setCallBarWindowBounds(callBarWindow, {
        x: clamped.x,
        y: clamped.y,
        width: CALL_BAR_WIDTH,
        height: CALL_BAR_COMPACT_HEIGHT,
      });
      callBarWindow.setIgnoreMouseEvents(true, { forward: true });
      callBarWindow.hide();
    }
    currentCallBarState = createHiddenCallBarState(currentCallBarState);
    broadcastCallBarState();
    return { ...currentCallBarState };
  });
  secureIpc.handleValidated(
    IPC.CALL_BAR_UPDATE_STATE,
    IPC_ARG_SCHEMAS[IPC.CALL_BAR_UPDATE_STATE],
    (_event, patch) => {
      currentCallBarState = { ...currentCallBarState, ...(patch ?? {}) };
      broadcastCallBarState();
      return { ...currentCallBarState };
    },
  );
  secureIpc.handleValidated(
    IPC.CALL_BAR_SET_INTERACTIVE,
    IPC_ARG_SCHEMAS[IPC.CALL_BAR_SET_INTERACTIVE],
    (_event, interactive) => {
      if (callBarWindow && !callBarWindow.isDestroyed()) {
        callBarWindow.setIgnoreMouseEvents(!interactive, { forward: true });
      }
    },
  );
  secureIpc.handleValidated(
    IPC.CALL_BAR_RESIZE,
    IPC_ARG_SCHEMAS[IPC.CALL_BAR_RESIZE],
    (_event, payload) => {
      if (!callBarWindow || callBarWindow.isDestroyed() || !currentCallBarState.visible) return;
      const bounds = callBarWindow.getBounds();
      const anchor = callBarAnchor ?? { x: bounds.x, y: bounds.y };
      const area = getCallBarDisplayWorkArea(anchor);
      const next = computeAnchoredCallBarBounds(
        anchor,
        {
          width: Number(payload?.width ?? bounds.width),
          height: Number(payload?.height ?? bounds.height),
        },
        area,
        CALL_BAR_COMPACT_HEIGHT,
      );
      callBarAnchor = { x: next.anchorX, y: next.anchorY };
      callBarVerticalAlign = next.verticalAlign;
      setCallBarWindowBounds(callBarWindow, {
        x: next.x,
        y: next.y,
        width: next.width,
        height: next.height,
      });
      if (payload?.focusable === true) {
        callBarWindow.setIgnoreMouseEvents(false);
        setAuxiliaryWindowFocusable(callBarWindow, true);
        callBarWindow.show();
        callBarWindow.focus();
        enforceAuxiliaryWindowSkipTaskbar(callBarWindow);
      } else if (payload?.focusable === false) {
        if (callBarWindow.isFocused()) {
          callBarWindow.blur();
        }
        setAuxiliaryWindowFocusable(callBarWindow, false);
      }
      return {
        x: next.x,
        y: next.y,
        width: next.width,
        height: next.height,
        verticalAlign: next.verticalAlign,
      };
    },
  );
  secureIpc.handle(IPC.CALL_BAR_DRAG_START, () => {
    if (!callBarWindow || callBarWindow.isDestroyed()) return;
    callBarWindow.setIgnoreMouseEvents(false);
    const cur = screen.getCursorScreenPoint();
    const bounds = callBarWindow.getBounds();
    callBarDragSession = {
      startCursorX: cur.x,
      startCursorY: cur.y,
      startWinX: bounds.x,
      startWinY: bounds.y,
      width: bounds.width,
      height: bounds.height,
      verticalAlign: callBarVerticalAlign,
    };
    return callBarAnchor ?? { x: bounds.x, y: bounds.y };
  });
  secureIpc.on(IPC.CALL_BAR_DRAG_MOVE, () => {
    if (!callBarDragSession || !callBarWindow || callBarWindow.isDestroyed()) return;
    const cur = screen.getCursorScreenPoint();
    const rawX = callBarDragSession.startWinX + (cur.x - callBarDragSession.startCursorX);
    const rawY = callBarDragSession.startWinY + (cur.y - callBarDragSession.startCursorY);
    let area = getActiveDisplayWorkArea();
    try {
      area = screen.getDisplayNearestPoint(cur).workArea;
    } catch {
      area = getActiveDisplayWorkArea();
    }
    const clamped = clampCallBarPosition(
      rawX,
      rawY,
      area,
      callBarDragSession.width,
      callBarDragSession.height,
    );
    callBarAnchor = {
      x: clamped.x,
      y:
        callBarDragSession.verticalAlign === 'bottom'
          ? clamped.y + callBarDragSession.height - CALL_BAR_COMPACT_HEIGHT
          : clamped.y,
    };
    if (process.platform === 'win32') {
      callBarWindow.setBounds({
        x: clamped.x,
        y: clamped.y,
        width: callBarDragSession.width,
        height: callBarDragSession.height,
      });
    } else {
      callBarWindow.setPosition(clamped.x, clamped.y, false);
    }
  });
  secureIpc.handle(IPC.CALL_BAR_DRAG_END, () => {
    callBarDragSession = null;
    return callBarAnchor ?? undefined;
  });
  secureIpc.handleValidated(
    IPC.CALL_BAR_SEND_TEXT,
    IPC_ARG_SCHEMAS[IPC.CALL_BAR_SEND_TEXT],
    (_event, rawText) => {
      const text = String(rawText ?? '').trim();
      if (!text) return false;
      let delivered = false;
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send(IPC.CALL_BAR_TEXT_EVENT, text);
        delivered = true;
      }
      if (spotlightWindow && !spotlightWindow.isDestroyed()) {
        spotlightWindow.webContents.send(IPC.CALL_BAR_TEXT_EVENT, text);
        delivered = true;
      }
      for (const popout of popoutWindows.values()) {
        if (!popout.isDestroyed()) {
          popout.webContents.send(IPC.CALL_BAR_TEXT_EVENT, text);
          delivered = true;
        }
      }
      return delivered;
    },
  );
  secureIpc.handleValidated(
    IPC.CALL_BAR_ACTION,
    IPC_ARG_SCHEMAS[IPC.CALL_BAR_ACTION],
    (_event, action) => {
    if (action === 'focus-chat') {
      if (callBarWindow && !callBarWindow.isDestroyed()) {
        callBarWindow.webContents.send(IPC.CALL_BAR_ACTION_EVENT, 'focus-chat');
      }
      return;
    }
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send(IPC.CALL_BAR_ACTION_EVENT, action);
    }
    if (spotlightWindow && !spotlightWindow.isDestroyed()) {
      spotlightWindow.webContents.send(IPC.CALL_BAR_ACTION_EVENT, action);
    }
    for (const popout of popoutWindows.values()) {
      if (!popout.isDestroyed()) {
        popout.webContents.send(IPC.CALL_BAR_ACTION_EVENT, action);
      }
    }
  });

  // Live screen vision for voice calls
  secureIpc.handle(
    IPC.VOICE_CAPTURE_SCREEN_FRAME,
    (_event, params?: { callId?: string; includeContext?: boolean; force?: boolean }) =>
      liveVisionController.captureTurnFrame(params ?? {}),
  );
  secureIpc.handleValidated(
    IPC.VOICE_RESET_VISION_SESSION,
    IPC_ARG_SCHEMAS[IPC.VOICE_RESET_VISION_SESSION],
    (_event, callId) => {
      liveVisionController.reset(callId ?? null);
    },
  );

  // Teach-by-demonstration screen capture, floating bar, and annotation canvas
  secureIpc.handleValidated(
    IPC.TEACH_CAPTURE_STEP_FRAME,
    IPC_ARG_SCHEMAS[IPC.TEACH_CAPTURE_STEP_FRAME],
    (_event, params) => teachCaptureController.captureStepFrame(params ?? {}),
  );
  secureIpc.handleValidated(
    IPC.TEACH_RESET_SESSION,
    IPC_ARG_SCHEMAS[IPC.TEACH_RESET_SESSION],
    (_event, sessionId) => {
      teachCaptureController.reset(sessionId ?? null);
    },
  );
  secureIpc.handle(IPC.TEACH_BAR_GET, () => ({ ...currentTeachBarState }));
  secureIpc.handleValidated(
    IPC.TEACH_BAR_SHOW,
    IPC_ARG_SCHEMAS[IPC.TEACH_BAR_SHOW],
    async (_event, patch) => {
      const win = await ensureTeachBarWindow();
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.setBackgroundThrottling(false);
      }
      currentTeachBarState = { ...currentTeachBarState, ...(patch ?? {}), visible: true };
      registerTeachShortcuts();
      if (!win.isVisible()) {
        win.setIgnoreMouseEvents(true, { forward: true });
        if (typeof win.showInactive === 'function') win.showInactive();
        else win.show();
        enforceAuxiliaryWindowSkipTaskbar(win);
      }
      broadcastTeachBarState();
      return { ...currentTeachBarState };
    },
  );
  secureIpc.handleValidated(
    IPC.TEACH_BAR_UPDATE,
    IPC_ARG_SCHEMAS[IPC.TEACH_BAR_UPDATE],
    (_event, patch) => {
      currentTeachBarState = { ...currentTeachBarState, ...(patch ?? {}) };
      broadcastTeachBarState();
      return { ...currentTeachBarState };
    },
  );
  secureIpc.handle(IPC.TEACH_BAR_HIDE, () => {
    unregisterTeachShortcuts();
    closeTeachAnnotateOverlay();
    if (mainWindow && !mainWindow.isDestroyed() && !currentCallBarState.visible) {
      mainWindow.webContents.setBackgroundThrottling(true);
    }
    currentTeachBarState = { ...currentTeachBarState, visible: false };
    if (teachBarWindow && !teachBarWindow.isDestroyed()) {
      teachBarDragSession = null;
      teachBarWindow.setIgnoreMouseEvents(true, { forward: true });
      teachBarWindow.hide();
    }
    broadcastTeachBarState();
  });
  secureIpc.handleValidated(
    IPC.TEACH_BAR_SET_INTERACTIVE,
    IPC_ARG_SCHEMAS[IPC.TEACH_BAR_SET_INTERACTIVE],
    (_event, interactive) => {
      if (!teachBarWindow || teachBarWindow.isDestroyed()) return;
      if (!interactive && teachBarDragSession) return;
      teachBarWindow.setIgnoreMouseEvents(!interactive, { forward: true });
    },
  );
  secureIpc.handle(IPC.TEACH_BAR_DRAG_START, () => {
    if (!teachBarWindow || teachBarWindow.isDestroyed()) return;
    teachBarWindow.setIgnoreMouseEvents(false);
    const cur = screen.getCursorScreenPoint();
    const bounds = teachBarWindow.getBounds();
    teachBarDragSession = {
      startCursorX: cur.x,
      startCursorY: cur.y,
      startWinX: bounds.x,
      startWinY: bounds.y,
    };
  });
  secureIpc.on(IPC.TEACH_BAR_DRAG_MOVE, () => {
    if (!teachBarDragSession || !teachBarWindow || teachBarWindow.isDestroyed()) return;
    const cur = screen.getCursorScreenPoint();
    const rawX = teachBarDragSession.startWinX + (cur.x - teachBarDragSession.startCursorX);
    const rawY = teachBarDragSession.startWinY + (cur.y - teachBarDragSession.startCursorY);
    let area = getActiveDisplayWorkArea();
    try {
      area = screen.getDisplayNearestPoint(cur).workArea;
    } catch {
      area = getActiveDisplayWorkArea();
    }
    const clamped = clampCallBarPosition(rawX, rawY, area, TEACH_BAR_WIDTH, TEACH_BAR_HEIGHT);
    teachBarAnchor = clamped;
    if (process.platform === 'win32') {
      teachBarWindow.setBounds({
        x: clamped.x,
        y: clamped.y,
        width: TEACH_BAR_WIDTH,
        height: TEACH_BAR_HEIGHT,
      });
    } else {
      teachBarWindow.setPosition(clamped.x, clamped.y, false);
    }
  });
  secureIpc.handle(IPC.TEACH_BAR_DRAG_END, () => {
    teachBarDragSession = null;
    if (teachBarWindow && !teachBarWindow.isDestroyed()) {
      teachBarWindow.setIgnoreMouseEvents(true, { forward: true });
    }
  });
  secureIpc.handleValidated(
    IPC.TEACH_BAR_ACTION,
    IPC_ARG_SCHEMAS[IPC.TEACH_BAR_ACTION],
    (_event, action) => {
      if (action === 'open-annotate') {
        void openTeachAnnotateOverlay({
          agentId: currentTeachBarState.agentId,
          agentName: currentTeachBarState.agentName,
          title: currentTeachBarState.title,
        });
        return;
      }
      broadcastTeachBarAction(action);
    },
  );
  secureIpc.handle(IPC.TEACH_ANNOTATE_GET, () => ({ ...currentTeachAnnotateState }));
  secureIpc.handleValidated(
    IPC.TEACH_ANNOTATE_OPEN,
    IPC_ARG_SCHEMAS[IPC.TEACH_ANNOTATE_OPEN],
    (_event, patch) => openTeachAnnotateOverlay(patch),
  );
  secureIpc.handle(IPC.TEACH_ANNOTATE_CLOSE, () => {
    closeTeachAnnotateOverlay();
  });
  secureIpc.handleValidated(
    IPC.TEACH_ANNOTATE_SUBMIT,
    IPC_ARG_SCHEMAS[IPC.TEACH_ANNOTATE_SUBMIT],
    async (_event, payload) => {
      closeTeachAnnotateOverlay();
      await new Promise((r) => setTimeout(r, 60));
      const shot = await teachCaptureController.captureStepFrame({
        force: true,
        trigger: 'annotation',
        inspectCursor: true,
      });
      const merged = {
        ...payload,
        ...(shot.imageDataUrl ? { baseImageDataUrl: shot.imageDataUrl } : {}),
        ...(shot.cursor ? { cursor: shot.cursor } : {}),
        ...(shot.note ? { note: shot.note } : {}),
        capturedAtMs: shot.capturedAtMs,
      };
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send(IPC.TEACH_ANNOTATE_SUBMITTED, merged);
      }
      if (spotlightWindow && !spotlightWindow.isDestroyed()) {
        spotlightWindow.webContents.send(IPC.TEACH_ANNOTATE_SUBMITTED, merged);
      }
      for (const popout of popoutWindows.values()) {
        if (!popout.isDestroyed()) {
          popout.webContents.send(IPC.TEACH_ANNOTATE_SUBMITTED, merged);
        }
      }
    },
  );

  // Spotlight custom shortcut + cursor follow prefs + resize + click-through + drag
  secureIpc.handleValidated(
    IPC.SPOTLIGHT_RESIZE,
    IPC_ARG_SCHEMAS[IPC.SPOTLIGHT_RESIZE],
    (_event, size) => {
      const nextW = Math.max(420, Math.min(1200, Math.round(Number(size?.width ?? spotlightWidth) || 500)));
      const nextH = Math.max(120, Math.min(840, Math.round(Number(size?.height ?? spotlightHeight) || 136)));
      spotlightWidth = nextW;
      spotlightHeight = nextH;
      if (!spotlightWindow || spotlightWindow.isDestroyed()) return;
      const bounds = spotlightWindow.getBounds();
      let area = getActiveDisplayWorkArea();
      try {
        area = screen.getDisplayNearestPoint({
          x: Math.round(bounds.x + nextW / 2),
          y: Math.round(bounds.y + 40),
        }).workArea;
      } catch {
        area = getActiveDisplayWorkArea();
      }
      const x = Math.max(area.x, Math.min(area.x + Math.max(0, area.width - nextW), bounds.x));
      const y = Math.max(area.y, Math.min(area.y + Math.max(0, area.height - nextH), bounds.y));
      spotlightWindow.setBounds({ x, y, width: nextW, height: nextH });
    },
  );
  secureIpc.handleValidated(
    IPC.SPOTLIGHT_SET_IGNORE_MOUSE,
    IPC_ARG_SCHEMAS[IPC.SPOTLIGHT_SET_IGNORE_MOUSE],
    (_event, ignore) => {
      if (!spotlightWindow || spotlightWindow.isDestroyed()) return;
      if (ignore && spotlightDragSession) return;
      spotlightWindow.setIgnoreMouseEvents(Boolean(ignore), { forward: true });
    },
  );
  secureIpc.handle(IPC.SPOTLIGHT_DRAG_START, () => {
    if (!spotlightWindow || spotlightWindow.isDestroyed()) return;
    spotlightWindow.setIgnoreMouseEvents(false);
    const cur = screen.getCursorScreenPoint();
    const bounds = spotlightWindow.getBounds();
    spotlightDragSession = {
      startCursorX: cur.x,
      startCursorY: cur.y,
      startWinX: bounds.x,
      startWinY: bounds.y,
      width: bounds.width,
      height: bounds.height,
    };
    return { x: bounds.x, y: bounds.y };
  });
  secureIpc.on(IPC.SPOTLIGHT_DRAG_MOVE, () => {
    if (!spotlightDragSession || !spotlightWindow || spotlightWindow.isDestroyed()) return;
    const cur = screen.getCursorScreenPoint();
    const rawX = spotlightDragSession.startWinX + (cur.x - spotlightDragSession.startCursorX);
    const rawY = spotlightDragSession.startWinY + (cur.y - spotlightDragSession.startCursorY);
    let area = getActiveDisplayWorkArea();
    try {
      area = screen.getDisplayNearestPoint(cur).workArea;
    } catch {
      area = getActiveDisplayWorkArea();
    }
    const clamped = clampSpotlightDragPosition(
      rawX,
      rawY,
      spotlightDragSession.width,
      spotlightDragSession.height,
      area,
    );
    if (process.platform === 'win32') {
      spotlightWindow.setBounds({
        x: clamped.x,
        y: clamped.y,
        width: spotlightDragSession.width,
        height: spotlightDragSession.height,
      });
    } else {
      spotlightWindow.setPosition(clamped.x, clamped.y, false);
    }
  });
  secureIpc.handle(IPC.SPOTLIGHT_DRAG_END, () => {
    spotlightDragSession = null;
  });
  secureIpc.handleValidated(
    IPC.SPOTLIGHT_OPEN_WITH_BOT,
    IPC_ARG_SCHEMAS[IPC.SPOTLIGHT_OPEN_WITH_BOT],
    (_event, payload) => {
      const trigger: SpotlightOpenTrigger | undefined =
        payload?.trigger === 'floating-button' || payload?.trigger === 'shortcut'
          ? payload.trigger
          : undefined;
      return openSpotlight({
        agentId: typeof payload?.agentId === 'string' ? payload.agentId : undefined,
        ...(typeof payload?.startPick === 'boolean' ? { startPick: payload.startPick } : {}),
        ...(trigger ? { trigger } : {}),
      });
    },
  );

  // Screen Pick Overlay (Point & Chat)
  const finishScreenPickWithOptionalRestore = () => {
    const res = screenPickController.stop();
    if (spotlightHiddenForScreenPick) {
      const shouldRestore = spotlightShouldRestoreOnPickCancel;
      spotlightHiddenForScreenPick = false;
      spotlightShouldRestoreOnPickCancel = false;
      if (shouldRestore && spotlightWindow && !spotlightWindow.isDestroyed()) {
        positionAndShowSpotlight(spotlightWindow);
      } else {
        restoreDesktopMountAfterSpotlight();
      }
    }
    return res;
  };

  secureIpc.handleValidated(
    IPC.SCREEN_PICK_START,
    IPC_ARG_SCHEMAS[IPC.SCREEN_PICK_START],
    (_event, opts) => {
      if (!opts?.voiceActive && spotlightWindow && !spotlightWindow.isDestroyed() && spotlightWindow.isVisible()) {
        spotlightHiddenForScreenPick = true;
        spotlightShouldRestoreOnPickCancel = true;
        spotlightWindow.hide();
      }
      return screenPickController.start(opts);
    },
  );
  secureIpc.handle(IPC.SCREEN_PICK_STOP, () => finishScreenPickWithOptionalRestore());
  secureIpc.handleValidated(
    IPC.SCREEN_PICK_SET_BOT,
    IPC_ARG_SCHEMAS[IPC.SCREEN_PICK_SET_BOT],
    (_event, bot) => screenPickController.setBot(bot),
  );
  secureIpc.handleValidated(
    IPC.SCREEN_PICK_UNSELECT,
    IPC_ARG_SCHEMAS[IPC.SCREEN_PICK_UNSELECT],
    (_event, pickId) => screenPickController.unselect(String(pickId ?? '')),
  );
  secureIpc.handle(IPC.SCREEN_PICK_GET_STATE, () => screenPickController.getState());
  secureIpc.onValidated(
    IPC.SCREEN_PICK_OVERLAY_HOVER,
    IPC_ARG_SCHEMAS[IPC.SCREEN_PICK_OVERLAY_HOVER],
    (_event, point) => {
      void screenPickController.hoverAt({ x: point.x, y: point.y });
    },
  );
  secureIpc.handleValidated(
    IPC.SCREEN_PICK_OVERLAY_PICK,
    IPC_ARG_SCHEMAS[IPC.SCREEN_PICK_OVERLAY_PICK],
    (_event, payload) => {
      if (!payload?.point) return null;
      return screenPickController.pickAt(payload.point, { additive: Boolean(payload.additive) });
    },
  );
  secureIpc.handleValidated(
    IPC.SCREEN_PICK_OVERLAY_PICK_AREA,
    IPC_ARG_SCHEMAS[IPC.SCREEN_PICK_OVERLAY_PICK_AREA],
    (_event, payload) => {
      return screenPickController.pickArea(payload.rect, { additive: Boolean(payload.additive) });
    },
  );
  secureIpc.onValidated(
    IPC.SCREEN_PICK_OVERLAY_TAB_SWITCH,
    IPC_ARG_SCHEMAS[IPC.SCREEN_PICK_OVERLAY_TAB_SWITCH],
    (_event, dir) => {
      if (spotlightWindow && !spotlightWindow.isDestroyed()) {
        spotlightWindow.webContents.send(IPC.SCREEN_PICK_TAB_SWITCH, dir);
        if (!spotlightHiddenForScreenPick && spotlightWindow.isVisible()) {
          spotlightWindow.focus();
        }
      }
    },
  );
  secureIpc.on(IPC.SCREEN_PICK_OVERLAY_CANCEL, () => {
    finishScreenPickWithOptionalRestore();
  });

  // Floating desktop CUA approval card
  secureIpc.handle(IPC.FLOATING_APPROVAL_GET, () => ({ ...currentFloatingApprovalState }));
  secureIpc.handleValidated(
    IPC.FLOATING_APPROVAL_SHOW,
    IPC_ARG_SCHEMAS[IPC.FLOATING_APPROVAL_SHOW],
    async (_event, payload) => {
      const win = await ensureFloatingApprovalWindow();
      currentFloatingApprovalState = {
        ...(payload ?? {}),
        visible: true,
      };
      if (typeof win.showInactive === 'function') win.showInactive();
      else win.show();
      broadcastFloatingApprovalState();
      return { ...currentFloatingApprovalState };
    },
  );
  secureIpc.handle(IPC.FLOATING_APPROVAL_HIDE, () => {
    currentFloatingApprovalState = { visible: false };
    if (floatingApprovalWindow && !floatingApprovalWindow.isDestroyed()) {
      floatingApprovalWindow.hide();
    }
    broadcastFloatingApprovalState();
    return { ...currentFloatingApprovalState };
  });
  secureIpc.handleValidated(
    IPC.FLOATING_APPROVAL_RESOLVE,
    IPC_ARG_SCHEMAS[IPC.FLOATING_APPROVAL_RESOLVE],
    (_event, payload) => {
      currentFloatingApprovalState = { visible: false };
      if (floatingApprovalWindow && !floatingApprovalWindow.isDestroyed()) {
        floatingApprovalWindow.hide();
      }
      broadcastFloatingApprovalState();
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send(IPC.FLOATING_APPROVAL_RESOLVED, payload);
      }
      return true;
    },
  );
  secureIpc.handleValidated(
    IPC.FLOATING_APPROVAL_SET_IGNORE_MOUSE,
    IPC_ARG_SCHEMAS[IPC.FLOATING_APPROVAL_SET_IGNORE_MOUSE],
    (_event, ignore) => {
      if (!floatingApprovalWindow || floatingApprovalWindow.isDestroyed()) return;
      floatingApprovalWindow.setIgnoreMouseEvents(Boolean(ignore), { forward: true });
    },
  );
  secureIpc.handleValidated(
    IPC.CUA_INDICATOR_SET_IGNORE_MOUSE,
    IPC_ARG_SCHEMAS[IPC.CUA_INDICATOR_SET_IGNORE_MOUSE],
    (_event, ignore) => {
      if (!cuaIndicatorWindow || cuaIndicatorWindow.isDestroyed()) return;
      cuaIndicatorWindow.setIgnoreMouseEvents(Boolean(ignore), { forward: true });
    },
  );
  secureIpc.handle(IPC.SPOTLIGHT_GET_PREFS, async () => {
    const spotState = shortcutCoordinator.getSpotlightState();
    currentSpotlightShortcut = spotState.shortcut;
    const wayland = currentSpotlightShortcut
      ? await probeWaylandGlobalShortcutsPortal(currentSpotlightShortcut)
      : { status: 'not_wayland' as const };
    return {
      shortcut: currentSpotlightShortcut,
      cursorFollow: runtimeSettingsStore.getSpotlightCursorFollow(),
      autoPickOnShortcut: runtimeSettingsStore.getSpotlightAutoPickOnShortcut(),
      autoPickOnFloatingButton: runtimeSettingsStore.getSpotlightAutoPickOnFloatingButton(),
      holdPickKey: runtimeSettingsStore.getSpotlightHoldPickKey(),
      waylandPortalStatus: wayland.status,
      registered: spotState.registered,
      ...(spotState.error ? { error: spotState.error } : {}),
    };
  });
  secureIpc.handleValidated(
    IPC.SPOTLIGHT_SET_PREFS,
    IPC_ARG_SCHEMAS[IPC.SPOTLIGHT_SET_PREFS],
    async (_event, patch) => {
      const { registered, error } = await applySpotlightPrefsPatch(patch, {
        registerShortcut: registerSpotlightShortcut,
        getCurrentShortcut: () => currentSpotlightShortcut,
        setSpotlightPrefs: (prefs) => runtimeSettingsStore.setSpotlightPrefs(prefs),
      });
      const wayland = currentSpotlightShortcut
        ? await probeWaylandGlobalShortcutsPortal(currentSpotlightShortcut)
        : { status: 'not_wayland' as const };
      syncTrayStatus();
      syncApplicationMenuRef?.();
      const payload = {
        shortcut: currentSpotlightShortcut,
        cursorFollow: runtimeSettingsStore.getSpotlightCursorFollow(),
        autoPickOnShortcut: runtimeSettingsStore.getSpotlightAutoPickOnShortcut(),
        autoPickOnFloatingButton: runtimeSettingsStore.getSpotlightAutoPickOnFloatingButton(),
        holdPickKey: runtimeSettingsStore.getSpotlightHoldPickKey(),
        waylandPortalStatus: wayland.status,
        registered,
        ...(error ? { error } : {}),
      };
      broadcastToAllRenderers(IPC.SPOTLIGHT_PREFS_CHANGED, payload);
      return payload;
    },
  );

  // Shared browser local login window + domain-scoped cookie extraction
  secureIpc.handleValidated(
    IPC.SHARED_BROWSER_OPEN_LOGIN,
    IPC_ARG_SCHEMAS[IPC.SHARED_BROWSER_OPEN_LOGIN],
    async (_event, rawUrl) => {
      const parsed = new URL(rawUrl);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error('Only http(s) URLs are allowed');
      }
      if (sharedBrowserLoginWindow && !sharedBrowserLoginWindow.isDestroyed()) {
        sharedBrowserLoginWindow.focus();
        await sharedBrowserLoginWindow.loadURL(parsed.href);
        return { ok: true, url: parsed.href };
      }
      const win = new BrowserWindow({
        width: 1080,
        height: 760,
        title: `RokBot Login — ${parsed.hostname}`,
        webPreferences: {
          partition: 'persist:rokbot-shared-browser',
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true,
        },
      });
      attachSharedBrowserWindowGuards(win.webContents as unknown as GuardableWebContentsLike, {
        allowInPlaceWindowOpen: true,
      });
      sharedBrowserLoginWindow = win;
      win.on('closed', () => {
        if (sharedBrowserLoginWindow === win) sharedBrowserLoginWindow = null;
      });
      await win.loadURL(parsed.href);
      return { ok: true, url: parsed.href };
    },
  );
  secureIpc.handleValidated(
    IPC.SHARED_BROWSER_EXTRACT_COOKIES,
    IPC_ARG_SCHEMAS[IPC.SHARED_BROWSER_EXTRACT_COOKIES],
    async (_event, domains) => {
      const ses = session.fromPartition('persist:rokbot-shared-browser');
      const cleanDomains = [...new Set(domains)];
      if (cleanDomains.length === 0) {
        throw new Error('At least one domain is required');
      }
    const seen = new Set<string>();
    const cookies: Array<{
      name: string;
      value: string;
      domain: string;
      path?: string;
      secure?: boolean;
      httpOnly?: boolean;
      sameSite?: 'Strict' | 'Lax' | 'None';
      expires?: number;
    }> = [];
    for (const domain of cleanDomains) {
      const list = await ses.cookies.get({ domain });
      for (const c of list) {
        const key = `${c.domain}\t${c.path}\t${c.name}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const secure = Boolean(c.secure);
        const sameSite =
          c.sameSite === 'strict'
            ? 'Strict'
            : c.sameSite === 'no_restriction' && secure
              ? 'None'
              : 'Lax';
        cookies.push({
          name: c.name,
          value: c.value,
          domain: c.domain ?? domain,
          path: c.path ?? '/',
          secure,
          httpOnly: Boolean(c.httpOnly),
          sameSite,
          ...(typeof c.expirationDate === 'number' && c.expirationDate > 0
            ? { expires: Math.floor(c.expirationDate) }
            : {}),
        });
      }
    }
    return { ok: true, cookies };
  });
  secureIpc.handle(IPC.SHARED_BROWSER_CLEAR, async () => {
    const ses = session.fromPartition('persist:rokbot-shared-browser');
    await ses.clearStorageData();
    return true;
  });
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

  // Built-in computer control is no longer listed inside PLUGINS_LIST.
  secureIpc.handle(IPC.PLUGINS_LIST, () => pluginHost.listPublic());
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
    cuaDriver.executeCommand('cua_screenshot', opts ?? {}, { silent: true }),
  );
  secureIpc.handleValidated(IPC.CUA_UI_TREE, IPC_ARG_SCHEMAS[IPC.CUA_UI_TREE], (_event, opts) =>
    cuaDriver.executeCommand('cua_ui_tree', opts ?? {}, { silent: true }),
  );
  secureIpc.handle(IPC.CUA_ACTION_LOG, () => cuaDriver.getActionLog());
  secureIpc.handleValidated(IPC.CUA_EMERGENCY_STOP, IPC_ARG_SCHEMAS[IPC.CUA_EMERGENCY_STOP], (_event, reason) =>
    cuaDriver.emergencyStop(reason),
  );
  secureIpc.handle(IPC.CUA_RESET_EMERGENCY_STOP, () => cuaDriver.resetEmergencyStop());
  secureIpc.handle(IPC.CUA_GET_EMERGENCY_STOP_SHORTCUT, () => {
    const st = shortcutCoordinator.getCuaState();
    currentCuaEmergencyStopShortcut = st.shortcut;
    return st;
  });
  secureIpc.handleValidated(
    IPC.CUA_SET_EMERGENCY_STOP_SHORTCUT,
    IPC_ARG_SCHEMAS[IPC.CUA_SET_EMERGENCY_STOP_SHORTCUT],
    async (_event, shortcut: string) => {
      const res = shortcutCoordinator.setCuaShortcut(shortcut);
      currentCuaEmergencyStopShortcut = res.shortcut;
      if (res.ok) {
        await runtimeSettingsStore.setCuaEmergencyStopShortcut(currentCuaEmergencyStopShortcut);
        syncTrayStatus();
        syncApplicationMenuRef?.();
        const state = shortcutCoordinator.getCuaState();
        broadcastToAllRenderers(IPC.CUA_EMERGENCY_STOP_SHORTCUT_CHANGED, state);
        return state;
      }
      return {
        shortcut: res.shortcut,
        registered: res.registered,
        ...(res.error ? { error: res.error } : {}),
      };
    },
  );

  secureIpc.handle(IPC.CODEX_STATUS, () => probeCodexCli());

  const codingWorkbench = new CodingWorkbenchService(
    userDataDir,
    (event) => {
      broadcastToAllRenderers(IPC.WORKBENCH_EVENT, event);
    },
    {
      permissionStore: localPermissions,
      userDataDir,
      getMcpInjectionConfig: async () => {
        const creds = await credentialStore.getCredentials();
        if (!creds?.account?.gatewayUrl || !creds.token) return null;
        return {
          url: `${creds.account.gatewayUrl.replace(/\/+$/, '')}/mcp`,
          token: creds.token,
          name: 'rokbot',
        };
      },
      onLifecycleEvent: (ev) => {
        workbenchRemoteServiceRef?.notifyLifecycleEvent(ev);
      },
    },
  );
  const workbenchRemoteService = new DesktopCodingWorkbenchRemoteService({
    machineId: clientDeviceId,
    label: os.hostname(),
    preferredPort: 18998,
    service: codingWorkbench,
    pickDirectory: async () => {
      const res = await dialog.showOpenDialog({
        properties: ['openDirectory'],
        title: '选择项目文件夹',
      });
      if (res.canceled || !res.filePaths[0]) return null;
      return res.filePaths[0];
    },
    getAccount: async () => {
      const creds = await credentialStore.getCredentials();
      if (!creds) return null;
      return { id: creds.account.id, gatewayUrl: creds.account.gatewayUrl, token: creds.token };
    },
    getTailcatBaseUrl: () => tailcat.getLocalBaseUrl(),
  });
  workbenchRemoteServiceRef = workbenchRemoteService;
  codingWorkbenchRef = codingWorkbench;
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
    codingWorkbench.runCommand(payload.threadId, payload.command, { approvalId: payload.approvalId }),
  );
  secureIpc.handle(IPC.TAILCAT_STATUS, () => tailcat.getStatus());
  secureIpc.handleValidated(
    IPC.TAILCAT_SET_ENABLED,
    IPC_ARG_SCHEMAS[IPC.TAILCAT_SET_ENABLED],
    async (_event, enabled: boolean) => {
      await runtimeSettingsStore.setTailcatEnabled(enabled);
      const next = await tailcat.setEnabled(enabled);
      if (enabled) {
        await refreshTailcatLinkFromHost({ force: true, minIntervalMs: 0 }).catch(() => undefined);
        const active = await credentialStore.getActiveAccount();
        await tailcat.syncAccount(active).catch(() => undefined);
      }
      hostBridge.restartStreams();
      cuaRelay.reconnect();
      return tailcat.getStatus() ?? next;
    },
  );

  secureIpc.handle(IPC.MCP_BRIDGE_DETECT, () => detectLocalMcpClients());
  secureIpc.handleValidated(IPC.MCP_BRIDGE_INSTALL, IPC_ARG_SCHEMAS[IPC.MCP_BRIDGE_INSTALL], (_e, payload) => {
    const res = installLocalMcpClient({
      toolId: payload.toolId,
      mcpUrl: payload.mcpUrl,
      token: payload.token,
      mode: payload.mode,
    });
    return { ...res, clients: detectLocalMcpClients() };
  });
  secureIpc.handleValidated(IPC.MCP_BRIDGE_UNINSTALL, IPC_ARG_SCHEMAS[IPC.MCP_BRIDGE_UNINSTALL], (_e, payload) => {
    const res = uninstallLocalMcpClient(payload.toolId);
    return { ...res, clients: detectLocalMcpClients() };
  });

  tailcat.setOnReady(() => {
    hostBridge.restartStreams();
    cuaRelay.reconnect();
    agyRemoteService.reconnect();
    workbenchRemoteServiceRef?.reconnect();
  });
  tailcat.setOnUnhealthy(() => {
    void refreshTailcatLinkFromHost({ force: true, minIntervalMs: 15_000 });
  });

  await pluginHost.reload();
  await tailcat.start();
  void credentialStore
    .getActiveAccount()
    .then(async (active) => {
      await tailcat.syncAccount(active);
      if (active && active.preferTailcat !== false) {
        void refreshTailcatLinkFromHost({ force: true, minIntervalMs: 0 });
      }
    })
    .catch(() => undefined);

  // Enforce strict permission request/check policies across default, shared-browser, and OAuth sessions.
  installSessionPermissionHandlers({
    devUrl: process.env.ROKBOT_WEB_URL?.trim() || null,
    isTrustedHostOrigin: (origin) => {
      const acc = credentialStore.getActiveAccountSync();
      const candidates = [
        stablePluginProxy.url,
        agyRemoteServiceRef?.getStatus().proxyUrl,
        tailcat.getLocalBaseUrl(),
        acc?.gatewayUrl,
        acc?.publicServer,
      ];
      for (const raw of candidates) {
        if (!raw) continue;
        try {
          if (new URL(raw).origin === origin) return true;
        } catch {
          // ignore invalid URL
        }
      }
      return false;
    },
  });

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
      webviewTag: true,
      spellcheck: runtimeSettingsStore.get().spellCheckEnabled,
    },
  });

  // Strictly sandbox inline Shared Browser <webview> tags attached from the main window.
  mainWindow.webContents.on('will-attach-webview', (event, webPreferences, params) => {
    if (params.partition !== 'persist:rokbot-shared-browser') {
      event.preventDefault();
      return;
    }
    const rawSrc = String(params.src ?? 'about:blank').trim();
    if (rawSrc !== 'about:blank' && rawSrc !== '') {
      try {
        const parsed = new URL(rawSrc);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          event.preventDefault();
          return;
        }
      } catch {
        event.preventDefault();
        return;
      }
    }
    delete webPreferences.preload;
    webPreferences.nodeIntegration = false;
    webPreferences.contextIsolation = true;
    webPreferences.sandbox = true;
  });

  mainWindow.webContents.on('did-attach-webview', (_event, contents) => {
    attachSharedBrowserWindowGuards(contents as unknown as GuardableWebContentsLike, {
      allowInPlaceWindowOpen: true,
    });
  });

  mainWindow.webContents.session.setSpellCheckerEnabled(runtimeSettingsStore.get().spellCheckEnabled);

  const isTrustedWebRequestContext = (details: {
    webContents?: { isDestroyed?: () => boolean; getURL?: () => string } | null;
    frame?: {
      url?: string | null;
      parent?: { url?: string | null } | null;
      top?: { url?: string | null } | null;
    } | null;
    resourceType?: string;
    initiatorOrigin?: string;
    initiator?: string;
  }): boolean => {
    const trustedOrigins: string[] = [];
    const addTrustedOrigin = (raw?: string | null) => {
      if (!raw) return;
      try {
        const u = new URL(raw);
        if (u.protocol === 'http:' || u.protocol === 'https:') {
          trustedOrigins.push(u.origin);
        }
      } catch {
        // ignore
      }
    };
    const activeAcc = credentialStore.getActiveAccountSync?.();
    addTrustedOrigin(activeAcc?.gatewayUrl);
    addTrustedOrigin(activeAcc?.publicServer);
    addTrustedOrigin(tailcat.getLocalBaseUrl());
    addTrustedOrigin(agyRemoteServiceRef?.getStatus().proxyUrl);
    addTrustedOrigin(stablePluginProxy.url);
    addTrustedOrigin(workbenchRemoteServiceRef?.server.url);
    const devUrlRaw = process.env.ROKBOT_WEB_URL?.trim();
    const devUrl = devUrlRaw && isAllowedExternalUrl(devUrlRaw) ? devUrlRaw : null;

    let webContentsUrl: string | undefined;
    try {
      const wc = details.webContents;
      if (wc && !wc.isDestroyed?.()) {
        webContentsUrl = wc.getURL?.();
      }
    } catch {
      // ignore
    }
    const frame = details.frame;
    const frameUrl = frame?.url;
    const frameTopUrl = frame?.top?.url;
    const frameParentUrl =
      frame?.parent && frame.parent !== frame.top ? frame.parent.url : undefined;
    const initiator = details.initiatorOrigin ?? details.initiator;

    return isTrustedBeforeSendHeadersContext(
      {
        initiator,
        frameUrl,
        frameParentUrl,
        frameTopUrl,
        webContentsUrl,
        resourceType: details.resourceType,
      },
      { devUrl, trustedOrigins },
    );
  };

  // Strip X-Frame-Options / CSP frame-ancestors and relax SameSite for active Host / Tailcat /vnc/*,
  // plugin UI (/plugins/agy-remote/*, /plugin-ui/*, /local/plugins/*/ui), and local AGY embedded proxy responses
  // so cookies & sub-resources (CSS/JS/SVG/WS) persist cleanly inside Electron cross-site iframes.
  mainWindow.webContents.session.webRequest.onHeadersReceived(
    createMainHeadersReceivedHandler({
      isLocalAgyUrl,
      isTrustedContext: isTrustedWebRequestContext,
      getVncRequestAuthHeaders: (url) => hostBridge.getVncRequestAuthHeaders(url),
      getPluginUiRequestAuthHeaders: (url) => hostBridge.getPluginUiRequestAuthHeaders(url),
      capturePluginSetCookieHeaders: (url, hdrs) => pluginCookieJar.captureSetCookieHeaders(url, hdrs),
      rewritePluginSetCookieHeader,
    }),
  );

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
      const localProxyToken = resolveLocalProxyAuthToken(details.url);
      if (!maybeVoice && !maybeVnc && !maybePluginUi && !isLocalAgy && !localProxyToken) {
        callback({ requestHeaders: details.requestHeaders });
        return;
      }

      if (!isTrustedWebRequestContext(details as HeadersReceivedHandlerDetails)) {
        callback({ requestHeaders: details.requestHeaders });
        return;
      }

      const applyLocalToken = (hdrs: Record<string, string>) => {
        if (localProxyToken) {
          hdrs[LOCAL_PROXY_TOKEN_HEADER] = localProxyToken;
        }
        return hdrs;
      };
      try {
        const parsed = new URL(details.url);
        if (parsed.pathname.includes('/local/voice/')) {
          const requestHeaders = { ...details.requestHeaders };
          const httpProto =
            parsed.protocol === 'wss:' ? 'https:' : parsed.protocol === 'ws:' ? 'http:' : parsed.protocol;
          const targetOrigin = `${httpProto}//${parsed.host}`;
          let replacedOrigin = false;
          for (const key of Object.keys(requestHeaders)) {
            if (key.toLowerCase() === 'origin') {
              requestHeaders[key] = targetOrigin;
              replacedOrigin = true;
            }
          }
          if (!replacedOrigin) {
            requestHeaders.Origin = targetOrigin;
          }
          callback({ requestHeaders: applyLocalToken(requestHeaders) });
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
            callback({ requestHeaders: applyLocalToken(requestHeaders) });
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
          callback({ requestHeaders: applyLocalToken(requestHeaders) });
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
            callback({ requestHeaders: applyLocalToken(requestHeaders) });
            return;
          }
        }
        if (localProxyToken) {
          callback({ requestHeaders: applyLocalToken({ ...details.requestHeaders }) });
          return;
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
      void tailcat
        .ensureHealthyOnWake()
        .then((ok) => {
          if (!ok) {
            void refreshTailcatLinkFromHost({ force: true, minIntervalMs: 15_000 });
          }
        })
        .catch(() => undefined);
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
      restoreMacDockVisibility({ app, icon: dockIconRef, isHeadlessSmoke });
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

  syncApplicationMenuRef = () => {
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
      {
        spotlightShortcut: currentSpotlightShortcut,
        cuaEmergencyStopShortcut: currentCuaEmergencyStopShortcut,
      },
    );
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
      onToggleDesktopMount: () => {
        if (currentDesktopMountState.visible) {
          void hideDesktopMount().catch(() => undefined);
        } else {
          void showDesktopMount().catch(() => undefined);
        }
      },
      onOpenWorkbenchPopout: (tabId, title) => {
        void openWorkbenchPopoutWindow(tabId, { title, alwaysOnTop: true }).catch(() => undefined);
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
      syncApplicationMenuRef?.();
    }).catch(() => undefined);
    syncTrayStatus();

    shortcutCoordinator.registerInitial(initialSpotlightShortcut, initialCuaEmergencyStopShortcut);
    currentSpotlightShortcut = shortcutCoordinator.getSpotlightShortcut();
    currentCuaEmergencyStopShortcut = shortcutCoordinator.getCuaShortcut();
    if (runtimeSettingsStore.getDesktopMount().enabled) {
      void showDesktopMount().catch(() => undefined);
    }

    // Start 3600s (1h) periodic update check interval.
    updater.startPeriodicChecks(UPDATE_CHECK_INTERVAL_MS);
  }

  syncApplicationMenuRef?.();

  // Wake SSE/daemon connections immediately on system resume or screen unlock.
  const handlePowerWake = createPowerWakeHandler({
    onBroadcastPowerResume: () => broadcastToAllRenderers(IPC.POWER_RESUME),
    restartHostStreams: () => hostBridge.restartStreams(),
    restoreDockVisibility: () => restoreMacDockVisibility({ app, icon: dockIconRef, isHeadlessSmoke }),
    ensureTailcatHealthyOnWake: () => tailcat.ensureHealthyOnWake(),
    refreshTailcatLinkOnUnhealthy: () => {
      void refreshTailcatLinkFromHost({ force: true, minIntervalMs: 15_000 });
    },
    getActiveAccount: () => credentialStore.getActiveAccount(),
    getReconnectServices: () => [cuaRelay, agyRemoteService, workbenchRemoteServiceRef],
  });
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
        void workbenchRemoteServiceRef?.start().catch(() => undefined);
      }
    });
  }

  app.on('activate', () => {
    showAndFocusMainWindow();
  });

  app.on(
    'before-quit',
    createBeforeQuitCleanupHandler({
      onBeforeAsyncCleanup: () => {
        isQuitting = true;
        unregisterTeachShortcuts();
        clearWinFocusTimers();
        if (blurIdleTimer) {
          clearTimeout(blurIdleTimer);
          blurIdleTimer = null;
        }
        updater.stopPeriodicChecks();
        cuaIndicatorVisibility.dispose();
        cuaRelay.stop();
        cuaDriver?.dispose?.();
        hostBridge.stopAllStreams();
        hostBridge.disposeVoiceProxy();
        attachmentStaging.dispose();
        toastManager.destroy();
        codingWorkbenchRef?.dispose();
      },
      asyncCleanups: () => [
        tailcat.stop().catch(() => undefined),
        agyRemoteService.stop().catch(() => undefined),
        workbenchRemoteServiceRef?.stop().catch(() => undefined),
        stablePluginProxy.stop().catch(() => undefined),
        pluginHost.closeAll().catch(() => undefined),
      ],
      quitApp: () => app.quit(),
      timeoutMs: 2_500,
    }),
  );

  app.on('will-quit', () => {
    globalShortcut.unregisterAll();
  });

  app.on('window-all-closed', () => {
    if (isHeadlessSmoke || process.platform !== 'darwin' || !trayController) {
      app.quit();
    }
  });
}

if (!process.env.VITEST) {
  void main().catch((err) => {
    // eslint-disable-next-line no-console
    console.error('RokBot desktop startup error:', err);
    app.exit(1);
  });
}
