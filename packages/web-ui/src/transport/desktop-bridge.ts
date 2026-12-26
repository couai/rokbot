/**
 * RokBot desktop bridge — synced with desktop-app/src/shared/desktop-bridge.ts.
 *
 * The Electron preload exposes an object implementing `RokBotDesktopBridge`
 * as `window.rokbot` / `window.rokbotDesktop`.
 *
 * Version 1. Breaking changes bump `version`; the UI refuses unknown versions.
 */

export const DESKTOP_BRIDGE_VERSION = 1 as const;

export type Unsub = () => void;
export type DesktopPlatform = 'darwin' | 'win32' | 'linux';
export type SoundName =
  | 'ping-1-open-blip'
  | 'ping-2-tick'
  | 'ping-3-double-tick'
  | 'ping-4-chime-a'
  | 'ping-5-chime-b'
  | 'custom';

export interface DesktopAccount {
  /** Stable local id, e.g. sha256(canonicalGatewayUrl + (userId || username || deviceId))[:16]. */
  id: string;
  gatewayUrl: string;
  deviceId: string;
  /** Per-account clientDeviceId (e.g. `desktop-acct-<24hex>`). */
  clientDeviceId?: string;
  /** Account switcher label (defaults to Host hostname or user displayName). */
  label: string;
  user?: { id: string; username: string; displayName: string; role: 'admin' | 'member' } | null;
  /** Paired with the admin password (may edit model config without step-up). */
  adminTrusted?: boolean;
  /** Optional Tailcat / public server metadata for direct-first or Tailcat-first failover. */
  tailcatLink?: string;
  publicServer?: string;
  preferTailcat?: boolean;
  active: boolean;
  pairedAt: number;
}

export interface DesktopPairRequest {
  /** Host origin typed by the user, e.g. `http://127.0.0.1:18990` or a Tailcat link. */
  gatewayUrl: string;
  username?: string;
  password?: string;
  pairingKey?: string;
  deviceName?: string;
  /** When true (adding an additional account), always generates a unique per-account clientDeviceId. */
  keepPrevious?: boolean;
  tailcatLink?: string;
  publicServer?: string;
  preferTailcat?: boolean;
}

export interface HostRequest {
  /** Optional client-supplied requestId enabling mid-flight cancellation via `host.abort(requestId)`. */
  requestId?: string;
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  /** Host-relative path incl. query, e.g. `/local/usage?period=7d`. */
  path: string;
  /** JSON-serialised by main when not a string; strings are sent as-is. */
  body?: unknown;
  headers?: Record<string, string>;
  timeoutMs?: number;
  /** How main should return the body. Default 'auto' (json when content-type is JSON, else text). */
  responseType?: 'auto' | 'json' | 'text' | 'base64';
}

export interface HostResponse {
  status: number;
  headers: Record<string, string>;
  /** Parsed JSON, text, or a base64 string (see bodyEncoding). */
  body: unknown;
  bodyEncoding: 'json' | 'text' | 'base64';
}

/** Error shape thrown by `host.rpc` (and by accounts.pair). */
export interface HostRpcError {
  status: number;
  message: string;
  body?: unknown;
}

export interface HostEvent {
  /** SSE `id:` */
  id?: string;
  /** For the `events` stream: payload.channel. */
  channel?: string;
  /** SSE `event:` (e.g. `notification` on the notifications stream). */
  event?: string;
  /** `events`: the envelope's `payload`; `notifications`: the Notification object. */
  payload: unknown;
}

export interface HostConnectionState {
  stream: 'events' | 'notifications';
  state: 'connecting' | 'open' | 'closed';
  retryInMs?: number;
}

export type DesktopDeepLink =
  | { kind: 'agent'; agentId: string; title?: string }
  | { kind: 'settings'; anchor: string; query: Record<string, string> }
  | {
      kind: 'plugin';
      pluginId: string;
      tabId?: string;
      conversationId?: string;
      machineId?: string;
      query: Record<string, string>;
    }
  | {
      kind: 'oauth-callback';
      state: string;
      code?: string;
      error?: string;
      provider?: string;
      connectorId?: string;
      accountId?: string;
      status?: string;
    }
  | {
      kind: 'template-import';
      id?: string;
      url?: string;
      token?: string;
    }
  | {
      kind: 'connect';
      url: string;
      username?: string;
      password?: string;
      auto?: boolean;
      tab?: string;
      theme?: 'light' | 'dark';
    };

export type DesktopMenuCommand =
  | 'new-bot'
  | 'new-group'
  | 'search'
  | 'prev-chat'
  | 'next-chat'
  | 'stop-run'
  | 'cua-emergency-stop'
  | 'open-host-admin'
  | 'settings'
  | 'shortcuts'
  | 'toggle-right-panel';

export type DesktopUpdateTrack = 'update' | 'stable' | 'beta';
export type DesktopUpdateStatus =
  | 'idle'
  | 'checking'
  | 'available'
  | 'downloading'
  | 'verifying'
  | 'installing'
  | 'downloaded'
  | 'error';
export type DesktopUpdateKind =
  | 'bundle-delta'
  | 'asar-delta'
  | 'asar-full'
  | 'appimage-delta'
  | 'appimage-full'
  | 'deb-full'
  | 'zip-delta'
  | 'zip-full'
  | 'installer';

export interface DesktopUpdatePreferences {
  track: DesktopUpdateTrack;
  autoUpdateWhenIdle: boolean;
}

export interface DesktopUpdateInfo {
  available: boolean;
  currentVersion: string;
  latestVersion?: string;
  notes?: string;
  downloadUrl?: string;
  track?: DesktopUpdateTrack;
  status?: DesktopUpdateStatus;
  error?: string;
  progressPercent?: number;
  downloadedBytes?: number;
  totalBytes?: number;
  usedDelta?: boolean;
  updateKind?: DesktopUpdateKind;
  stagedPath?: string;
}

export interface DesktopNotificationPreferences {
  enabled: boolean;
  playSound: boolean;
  sound: SoundName;
  frequency: 'every-reply' | 'task-complete';
  showBadge?: boolean;
  customSoundPath?: string | null;
  customSoundName?: string | null;
}

export type LocalToolPermissionMode = 'ask' | 'always' | 'never';

export interface LocalToolApprovalRecord {
  id: string;
  tool: string;
  target?: string;
  appName?: string;
  createdAtMs: number;
  expiresAtMs: number;
  used: boolean;
}

export interface LocalToolStandingGrant {
  id: string;
  tool: string;
  scope?: string;
  appName?: string;
  createdAtMs: number;
  expiresAtMs: number;
}

export type DesktopSwipeDirection = 'left' | 'right' | 'up' | 'down';
export type DesktopAppCommand = 'browser-backward' | 'browser-forward';

export interface WindowStateSnapshot {
  isMaximized: boolean;
  isFullscreen: boolean;
  isFocused: boolean;
  platform: DesktopPlatform;
}

export interface DesktopBootSnapshot {
  windowState: WindowStateSnapshot;
  appVersion: string;
  platform: DesktopPlatform;
  updateState: DesktopUpdateInfo;
  preferences: {
    runtime: DesktopRuntimePreferences;
    notifications: DesktopNotificationPreferences;
    update: DesktopUpdatePreferences;
    openAtLogin: boolean;
  };
  activeAccountId?: string | null;
  windowRole?: 'main' | 'popout' | 'spotlight';
  popoutAgentId?: string | null;
  justUpdated?: { fromVersion?: string; toVersion: string };
}

export interface DesktopContextMenuItem {
  id: string;
  label: string;
  enabled?: boolean;
  type?: 'normal' | 'separator';
}

export interface DesktopContextMenuRequest {
  x?: number;
  y?: number;
  selectedText?: string;
  isEditable?: boolean;
  agentId?: string | null;
  items?: DesktopContextMenuItem[];
}

export interface DesktopRuntimePreferences {
  spellCheckEnabled: boolean;
  hardwareAccelerationEnabled: boolean;
  tailcatEnabled?: boolean;
  openAtLogin?: boolean;
  language?: string;
  restartRequired?: boolean;
}

export type DesktopTailcatState =
  | 'disabled'
  | 'unavailable'
  | 'standby'
  | 'starting'
  | 'running'
  | 'error';

export interface DesktopTailcatStatus {
  enabled: boolean;
  available: boolean;
  state: DesktopTailcatState;
  binaryPath?: string;
  pid?: number;
  localUrl?: string | null;
  path?: string | null;
  link?: string | null;
  error?: string;
}

export interface NetworkDiagnosticCategoryResult {
  ok: boolean;
  status?: number;
  latencyMs: number;
  detail: string;
}

export interface NetworkDiagnosticsReport {
  ok: boolean;
  timestampMs: number;
  gatewayUrl: string | null;
  categories: {
    api: NetworkDiagnosticCategoryResult;
    sse: NetworkDiagnosticCategoryResult;
    voiceWs: NetworkDiagnosticCategoryResult;
    latency: NetworkDiagnosticCategoryResult & {
      samplesMs: number[];
      minMs: number;
      avgMs: number;
      maxMs: number;
      jitterMs: number;
      route: 'direct' | 'tailcat';
      downloadMbps?: number | null;
      uploadMbps?: number | null;
    };
  };
}

export interface CuaDisplayDescriptor {
  id: string;
  name?: string;
  width: number;
  height: number;
  scaleFactor: number;
  x: number;
  y: number;
  isPrimary: boolean;
}

export interface CuaPermissionsDescriptor {
  accessibility: 'granted' | 'denied' | 'not-determined' | 'unsupported';
  screenRecording: 'granted' | 'denied' | 'not-determined' | 'unsupported';
  canPrompt: boolean;
}

export interface CuaActionLogEntry {
  id: string;
  action: string;
  timestampMs: number;
  ok: boolean;
  durationMs: number;
  summary?: string;
  error?: string | null;
}

export interface CuaDriverSnapshot {
  pluginId: 'cua-driver';
  enabled: boolean;
  available: boolean;
  running: boolean;
  emergencyStopped: boolean;
  platform: DesktopPlatform;
  machineId: string;
  version: string;
  capabilities: string[];
  permissions: CuaPermissionsDescriptor;
  displays: CuaDisplayDescriptor[];
  actionLogCount: number;
  updatedAtMs: number;
}

export interface DesktopCuaBridge {
  status(): Promise<CuaDriverSnapshot>;
  setEnabled(enabled: boolean): Promise<CuaDriverSnapshot>;
  displays(): Promise<CuaDisplayDescriptor[]>;
  permissions(): Promise<CuaPermissionsDescriptor>;
  openPermissionSettings(kind: 'screenRecording' | 'accessibility'): Promise<boolean>;
  execute(actionOrTool: string, args?: Record<string, unknown>): Promise<Record<string, unknown>>;
  screenshot(opts?: {
    displayId?: string;
    format?: 'png' | 'jpeg';
    quality?: number;
  }): Promise<Record<string, unknown>>;
  uiTree(opts?: { maxDepth?: number; maxNodes?: number }): Promise<Record<string, unknown>>;
  actionLog(): Promise<CuaActionLogEntry[]>;
  emergencyStop(reason?: string): Promise<CuaDriverSnapshot>;
  resetEmergencyStop(): Promise<CuaDriverSnapshot>;
  onStatusChanged(cb: (status: CuaDriverSnapshot) => void): Unsub;
}

export interface DesktopUpdaterBridge {
  check(): Promise<DesktopUpdateInfo>;
  download(): Promise<DesktopUpdateInfo>;
  install(): Promise<void>;
  getState(): Promise<DesktopUpdateInfo>;
  getPreferences(): Promise<DesktopUpdatePreferences>;
  setPreferences(patch: Partial<DesktopUpdatePreferences>): Promise<DesktopUpdatePreferences>;
  setChannel(channel: DesktopUpdateTrack): Promise<DesktopUpdatePreferences>;
  setAutoCheck(enabled: boolean): Promise<DesktopUpdatePreferences>;
  dismissRestart(): Promise<void>;
  quitAndInstall(): Promise<void>;
  onStateChanged(cb: (state: DesktopUpdateInfo) => void): Unsub;
}

export interface RokBotDesktopBridge {
  readonly version: typeof DESKTOP_BRIDGE_VERSION;
  readonly platform: DesktopPlatform;
  /** Synchronous initial boot snapshot populated during preload initialization. */
  readonly bootSnapshot?: DesktopBootSnapshot;

  app: {
    info(): Promise<{ version: string; platform: string; arch: string; locale: string }>;
    checkForUpdates(): Promise<DesktopUpdateInfo>;
    downloadUpdate?(): Promise<DesktopUpdateInfo>;
    getUpdateState?(): Promise<DesktopUpdateInfo>;
    onUpdateStateChanged?(cb: (state: DesktopUpdateInfo) => void): Unsub;
    /** Optional: download + restart into the new version. */
    installUpdate?(): Promise<void>;
    getUpdatePreferences?(): Promise<DesktopUpdatePreferences>;
    setUpdatePreferences?(patch: Partial<DesktopUpdatePreferences>): Promise<DesktopUpdatePreferences>;
    dismissUpdateRestart?(): Promise<void>;
    quitAndInstallUpdate?(): Promise<void>;
    getRuntimePreferences?(): Promise<DesktopRuntimePreferences>;
    setSpellCheckEnabled?(enabled: boolean): Promise<DesktopRuntimePreferences>;
    setHardwareAccelerationEnabled?(enabled: boolean): Promise<DesktopRuntimePreferences>;
    getOpenAtLogin?(): Promise<boolean>;
    setOpenAtLogin?(enabled: boolean): Promise<boolean>;
    setLanguage?(lang: string): Promise<string>;
    relaunchDesktop?(): Promise<void>;
    openHostAdmin?(): Promise<boolean>;
    openExternal(url: string): Promise<void>;
    fetchLinkPreview?(url: string): Promise<{ ok: boolean; preview: Record<string, unknown> | null }>;
  };

  updater?: DesktopUpdaterBridge;

  accounts: {
    list(): Promise<DesktopAccount[]>;
    active(): Promise<DesktopAccount | null>;
    /** POST /connect/login in main (platform:"desktop", clientKind mac|windows|linux); stores token; becomes active. Rejects with HostRpcError. */
    pair(req: DesktopPairRequest): Promise<DesktopAccount>;
    switchTo(id: string): Promise<DesktopAccount>;
    /** Forget locally (token wiped). The UI calls /local/device/revoke itself first if the user asked to revoke. */
    remove(id: string): Promise<void>;
    onChanged(cb: (active: DesktopAccount | null) => void): Unsub;
  };

  host: {
    request(req: HostRequest): Promise<HostResponse>;
    /** Abort an in-flight `host.request` by its client-provided `requestId`. */
    abort?(requestId: string): Promise<boolean>;
    /** Run 4-category network diagnostics (API, SSE, Voice WS, Latency). */
    runNetworkDiagnostics?(): Promise<NetworkDiagnosticsReport>;
    /** POST /api/<method> with args (default {}); resolves the raw JSON result; throws HostRpcError on non-2xx. */
    rpc<T = unknown>(method: string, args?: unknown): Promise<T>;
    /** Subscribe to a main-owned SSE stream. `channels` narrows `/events?channels=`; omit for all. */
    events(stream: 'events' | 'notifications', cb: (e: HostEvent) => void, opts?: { channels?: string[] }): Unsub;
    onConnection(cb: (s: HostConnectionState) => void): Unsub;
    /**
     * A URL the renderer can put in <img>/<iframe>/<audio>/<a download> for a Host-relative path
     * (`/avatars/<id>?v=N`, `/local/files/content?…`). Main may use an auth-injecting custom
     * protocol (e.g. `rokbot-host://<accountId>/…`) or return a ticketed absolute URL.
     */
    assetUrl(path: string): string;
    /**
     * Resolve a Host-relative noVNC path (`/vnc/...`) against the active account's `gatewayUrl`
     * without attaching any Bearer token, so `<iframe src>` can upgrade to `ws://`/`wss://` directly.
     */
    resolveVncUrl?(path: string): Promise<string>;
    /** Resolve a Host-relative or active-Host plugin UI URL onto the effective Host / Tailcat HTTP(S) origin. */
    resolvePluginUiUrl?(path: string): Promise<string>;
    /** Rebase a voice realtime WebSocket URL onto the effective Host / Tailcat loopback URL. */
    resolveVoiceWsUrl?(rawUrl: string): Promise<string>;
    /** Fires when main confirms the active session token is invalid (401 on /connect/status). */
    onAuthInvalid?(cb: (info: { status: number; stream?: string; message?: string }) => void): Unsub;
  };

  notify: {
    show(n: { title: string; body?: string; agentId?: string; messageId?: string; sound?: SoundName | null; silent?: boolean; force?: boolean }): Promise<void>;
    playSound(name: SoundName): Promise<void>;
    setBadge(count: number): Promise<void>;
    getPreferences?(): Promise<DesktopNotificationPreferences>;
    setPreferences?(patch: Partial<DesktopNotificationPreferences>): Promise<DesktopNotificationPreferences>;
    onPreferencesChanged?(cb: (prefs: DesktopNotificationPreferences) => void): Unsub;
    getPermission?(): Promise<'granted' | 'denied' | 'default'>;
    requestPermission?(): Promise<'granted' | 'denied' | 'default'>;
    openSettings?(): Promise<boolean>;
    pickCustomSound?(): Promise<DesktopNotificationPreferences | null>;
    clearCustomSound?(): Promise<DesktopNotificationPreferences>;
  };

  window: {
    minimize(): void;
    toggleMaximize(): void;
    close(): void;
    show?(): void;
    hide?(): void;
    focus?(): void;
    setFullscreen?(fullscreen: boolean): void;
    getState?(): Promise<WindowStateSnapshot>;
    onWindowStateChanged?(cb: (state: WindowStateSnapshot) => void): Unsub;
    onFocus(cb: (focused: boolean) => void): Unsub;
    /** Sync the native title bar / vibrancy with the in-app appearance. */
    setThemeSource?(source: 'light' | 'dark' | 'system'): void;
    /** Sync Windows/Linux titlebar overlay tone with light/dark theme. */
    setTitleBarOverlayTone?(tone: 'light' | 'dark'): void;
    /** Notify main process which agent is actively viewed in the focused window (for NotificationDecider). */
    setViewingAgent?(agentId: string | null): void;
    openPopout?(agentId: string): Promise<boolean>;
    toggleSpotlight?(): Promise<boolean>;
    hideSpotlight?(): Promise<boolean>;
    showContextMenu?(req?: DesktopContextMenuRequest): Promise<string | null>;
  };

  navigation: {
    onDeepLink(cb: (l: DesktopDeepLink) => void): Unsub;
    consumePendingDeepLink?(): Promise<DesktopDeepLink | null>;
    onMenuCommand(cb: (c: DesktopMenuCommand) => void): Unsub;
    onSwipe?(cb: (direction: DesktopSwipeDirection) => void): Unsub;
    onAppCommand?(cb: (command: DesktopAppCommand) => void): Unsub;
    goBack?(): Promise<boolean>;
    goForward?(): Promise<boolean>;
  };

  power?: {
    onResume(cb: () => void): Unsub;
  };

  files: {
    /** Native save dialog for generated content (ZIP of images, exports). Resolves to the saved path or null. */
    save(req: { defaultName: string; dataBase64: string; filters?: { name: string; extensions: string[] }[] }): Promise<string | null>;
    /** Native directory picker to save multiple images/files directly without zipping. */
    saveBatch?(req: {
      files: Array<{ defaultName: string; dataBase64: string }>;
    }): Promise<{ dirPath: string; savedPaths: string[]; count: number } | null>;
    /** Subscribe to native browser/iframe download completion or failure events. */
    onDownloadEvent?(cb: (event: DesktopDownloadEvent) => void): Unsub;
    /** Reveal a recently downloaded or saved file in the OS file manager. */
    showInFolder?(filePath: string): Promise<boolean>;
    /** Open a recently downloaded or saved file with the OS default application. */
    openPath?(filePath: string): Promise<boolean>;
    /** Safely resolve local OS path for a dropped File object via Electron webUtils.getPathForFile. */
    getPathForFile?(file: File): string;
  };

  /** Convenience top-level aliases for Wave 3 desktop-bridge parity. */
  getPathForFile?(file: File): string;
  openHostAdmin?(): Promise<boolean>;
  openPopout?(agentId: string): Promise<boolean>;
  toggleSpotlight?(): Promise<boolean>;
  hideSpotlight?(): Promise<boolean>;
  showContextMenu?(req?: DesktopContextMenuRequest): Promise<string | null>;

  exec: {
    run(r: { command: string; args?: string[]; cwd?: string; timeoutMs?: number; approvalId?: string }): Promise<{
      exitCode: number | null;
      stdout: string;
      stderr: string;
      timedOut: boolean;
      truncated: boolean;
    }>;
    getLocalToolPermission?(): Promise<LocalToolPermissionMode>;
    setLocalToolPermission?(mode: LocalToolPermissionMode): Promise<LocalToolPermissionMode>;
    recordLocalToolApproval?(input: {
      id?: string;
      tool: string;
      target?: string;
      appName?: string;
      ttlMs?: number;
      standing?: boolean;
      scope?: string;
    }): Promise<LocalToolApprovalRecord | LocalToolStandingGrant>;
    clearLocalToolApprovals?(): Promise<{ clearedApprovals: number; clearedGrants: number }>;
    listStandingGrants?(): Promise<LocalToolStandingGrant[]>;
  };

  /** Optional top-level local tool permission helpers on `window.rokbot`. */
  getLocalToolPermission?(): Promise<LocalToolPermissionMode>;
  setLocalToolPermission?(mode: LocalToolPermissionMode): Promise<LocalToolPermissionMode>;
  recordLocalToolApproval?(input: {
    id?: string;
    tool: string;
    target?: string;
    appName?: string;
    ttlMs?: number;
    standing?: boolean;
    scope?: string;
  }): Promise<LocalToolApprovalRecord | LocalToolStandingGrant>;
  clearLocalToolApprovals?(): Promise<{ clearedApprovals: number; clearedGrants: number }>;
  listStandingGrants?(): Promise<LocalToolStandingGrant[]>;

  plugins: {
    list(): Promise<unknown[]>;
    callTool(pluginId: string, tool: string, input: unknown): Promise<unknown>;
    runAction(pluginId: string, actionId: string, payload?: unknown): Promise<unknown>;
  };

  cua?: DesktopCuaBridge;

  codex: {
    status(): Promise<{ available: boolean; path?: string; version?: string }>;
  };

  workbench?: DesktopWorkbenchBridge;

  tailcat?: {
    status(): Promise<DesktopTailcatStatus>;
    setEnabled(enabled: boolean): Promise<DesktopTailcatStatus>;
  };

  canvas: {
    /** e.g. `rokbot-canvas://<agentId>/<canvasId>` */
    urlFor(agentId: string, canvasId: string): string;
  };
}

declare global {
  interface Window {
    rokbot?: RokBotDesktopBridge;
    rokbotDesktop?: RokBotDesktopBridge;
  }
}

export type WorkbenchEngineId = 'codex' | 'claude';
export type WorkbenchPermissionMode = 'default' | 'acceptEdits' | 'plan' | 'fullAccess';
export type WorkbenchApprovalDecision = 'accept' | 'acceptForSession' | 'decline';

export interface DesktopWorkbenchBridge {
  getSnapshot(): Promise<unknown>;
  detectEngines(force?: boolean): Promise<unknown[]>;
  pickProject(): Promise<unknown | null>;
  addProject(dirPath: string): Promise<unknown>;
  removeProject(projectId: string): Promise<void>;
  createThread(input: {
    projectId: string;
    title?: string;
    engine?: WorkbenchEngineId;
    model?: string;
    effort?: string;
    permissionMode?: WorkbenchPermissionMode;
    useWorktree?: boolean;
    branch?: string;
  }): Promise<unknown>;
  deleteThread(threadId: string): Promise<void>;
  sendTurn(input: {
    threadId: string;
    prompt: string;
    engine?: WorkbenchEngineId;
    model?: string;
    effort?: string;
    permissionMode?: WorkbenchPermissionMode;
  }): Promise<void>;
  interruptThread(threadId: string): Promise<void>;
  resolveApproval(approvalId: string, decision: WorkbenchApprovalDecision): Promise<boolean>;
  getDiff(threadId: string): Promise<unknown[]>;
  discardFile(threadId: string, filePath: string): Promise<unknown[]>;
  commit(threadId: string, message: string): Promise<{ commit: string }>;
  runCommand(threadId: string, command: string): Promise<{ stdout: string; stderr: string; exitCode: number }>;
  onEvent(cb: (event: unknown) => void): Unsub;
}

/** The desktop bridge when running inside the Electron shell with a compatible version, else null. */
export function getDesktopBridge(): RokBotDesktopBridge | null {
  if (typeof window === 'undefined') return null;
  const b = window.rokbotDesktop ?? window.rokbot;
  if (!b || typeof b !== 'object' || b.version !== DESKTOP_BRIDGE_VERSION) return null;
  return b;
}

/** Read synchronous boot snapshot when injected by Electron preload. */
export function getBootSnapshot(): DesktopBootSnapshot | null {
  return getDesktopBridge()?.bootSnapshot ?? null;
}

/** True when running inside the desktop Electron frameless macOS window (not fullscreen). */
export function isMacDesktopFrameless(windowState?: WindowStateSnapshot | null): boolean {
  const bridge = getDesktopBridge();
  if (!bridge) return false;
  const platform = windowState?.platform ?? bridge.bootSnapshot?.platform ?? bridge.platform;
  const isFullscreen = windowState?.isFullscreen ?? bridge.bootSnapshot?.windowState?.isFullscreen ?? false;
  return platform === 'darwin' && !isFullscreen;
}

/** True when running inside Electron on Windows/Linux with native right-aligned titleBarOverlay controls. */
export function isWindowsDesktopOverlay(windowState?: WindowStateSnapshot | null): boolean {
  const bridge = getDesktopBridge();
  if (!bridge) return false;
  const platform = windowState?.platform ?? bridge.bootSnapshot?.platform ?? bridge.platform;
  const isFullscreen = windowState?.isFullscreen ?? bridge.bootSnapshot?.windowState?.isFullscreen ?? false;
  return platform === 'win32' && !isFullscreen;
}

/** Resolve OS local file path from a dropped File using preload `webUtils.getPathForFile`. */
export function getDroppedFilePath(file: File): string {
  const bridge = getDesktopBridge();
  if (!bridge) return '';
  try {
    const raw = bridge.files?.getPathForFile?.(file) ?? bridge.getPathForFile?.(file) ?? '';
    if (raw) return raw;
  } catch {
    // ignore preload errors
  }
  const legacy = (file as unknown as { path?: unknown }).path;
  return typeof legacy === 'string' ? legacy : '';
}

export interface DesktopDownloadEvent {
  id: string;
  state: 'completed' | 'interrupted' | 'cancelled';
  fileName: string;
  savePath?: string;
  totalBytes?: number;
}

/** Open Host Admin via desktop bridge (authenticated ticket) or fallback to web `/admin/`. */
export async function openHostAdminUrl(gatewayBaseUrl?: string | null): Promise<boolean> {
  const bridge = getDesktopBridge();
  if (bridge?.openHostAdmin) {
    return bridge.openHostAdmin();
  }
  if (bridge?.app?.openHostAdmin) {
    return bridge.app.openHostAdmin();
  }
  const target = gatewayBaseUrl ? `${gatewayBaseUrl.replace(/\/+$/, '')}/admin/` : '/admin/';
  if (bridge?.app?.openExternal) {
    await bridge.app.openExternal(target);
    return true;
  }
  if (typeof window !== 'undefined') {
    window.open(target, '_blank', 'noopener,noreferrer');
    return true;
  }
  return false;
}
