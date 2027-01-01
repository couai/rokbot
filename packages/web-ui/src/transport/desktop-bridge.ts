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
      data?: string;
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
  notesZh?: string;
  notesEn?: string;
  notesByLocale?: Record<string, string>;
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
    spotlightShortcut?: string;
    cuaEmergencyStopShortcut?: string;
  };
  activeAccountId?: string | null;
  systemLocales?: string[];
  windowRole?: 'main' | 'popout' | 'spotlight' | 'desktop-mount' | 'call-bar' | 'workbench-popout' | 'cua-indicator' | 'screen-pick-overlay' | 'floating-approval' | 'teach-bar' | 'teach-annotate';
  popoutAgentId?: string | null;
  popoutWorkbenchTabId?: string | null;
  popoutWorkbenchTitle?: string | null;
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
  cuaIndicatorEnabled?: boolean;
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

export interface CuaActiveTaskSnapshot {
  action: string;
  summary: string;
  startedAtMs: number;
  stepIndex?: number;
  totalSteps?: number;
  previewDataUrl?: string;
  agentId?: string;
  conversationAgentId?: string;
}

export interface DesktopMountState {
  visible: boolean;
  agentId?: string;
  x?: number;
  y?: number;
}

export interface DesktopMountResizeResult {
  x: number;
  y: number;
  width: number;
  height: number;
  horizontalAlign: 'left' | 'right';
  verticalAlign: 'top' | 'bottom';
}

export interface DesktopCallBarTranscriptLine {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  timestampMs?: number;
}

export interface DesktopCallBarResizeResult {
  x: number;
  y: number;
  width: number;
  height: number;
  verticalAlign: 'top' | 'bottom';
}

export interface DesktopCallBarState {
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
  transcript?: DesktopCallBarTranscriptLine[];
  streamingText?: string;
  muted?: boolean;
  screenVisionEnabled?: boolean;
  elapsedSec?: number;
}

export type SpotlightOpenTrigger = 'shortcut' | 'floating-button';

export type SpotlightHoldPickKey = 'Alt' | 'Control' | 'Meta' | 'Shift' | 'off';

export interface DesktopSpotlightPrefs {
  shortcut: string;
  cursorFollow: boolean;
  autoPickOnShortcut: boolean;
  autoPickOnFloatingButton: boolean;
  holdPickKey?: SpotlightHoldPickKey;
  waylandPortalStatus?: 'not_wayland' | 'available' | 'unavailable';
  registered?: boolean;
  error?: string;
}

export interface DesktopStagedAttachmentResult {
  stageId: string;
  size: number;
  sha256: string;
  filename: string;
}

export interface DesktopLiveVisionFrame {
  ok: boolean;
  images: string[];
  note?: string;
  skippedReason?: string;
  frameCount: number;
  capturedAtMs: number;
}

export interface DesktopSharedBrowserCookie {
  name: string;
  value: string;
  domain: string;
  path?: string;
  secure?: boolean;
  httpOnly?: boolean;
  sameSite?: 'Strict' | 'Lax' | 'None';
  expires?: number;
}

export interface ScreenPickRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ScreenPickElementInfo {
  role?: string;
  roleDescription?: string;
  label?: string;
  value?: string;
  url?: string;
  frame?: ScreenPickRect;
}

export interface ScreenPickTarget {
  appName: string;
  appBundleId?: string;
  appPid?: number;
  windowId?: number;
  windowTitle?: string;
  windowFrame: ScreenPickRect;
  element?: ScreenPickElementInfo;
  rect: ScreenPickRect;
  label?: string;
}

export interface ScreenPickBotMeta {
  agentId: string;
  name: string;
  color?: string;
  avatarUrl?: string;
  avatarShape?: string;
  avatarStyle?: string;
  avatarDataUrl?: string;
}

export interface ScreenPickItem {
  pickId: string;
  scope: 'element' | 'window' | 'area';
  rect: ScreenPickRect;
  displayId: string;
  target: ScreenPickTarget;
  screenshot: {
    base64: string;
    mimeType: 'image/png';
    width: number;
    height: number;
    filename: string;
  };
  createdAtMs: number;
}

export interface ScreenPickOverlayState {
  active: boolean;
  voiceActive: boolean;
  bot: ScreenPickBotMeta | null;
  hover: ScreenPickTarget | null;
  selections: ScreenPickItem[];
  pointer: { x: number; y: number } | null;
}

export interface ScreenPickEventPayload {
  item: ScreenPickItem;
  mode: 'first' | 'replace' | 'add';
  replaces: string[];
}

export interface FloatingApprovalState {
  visible: boolean;
  agentId?: string;
  agentName?: string;
  avatarColor?: string;
  avatarShape?: string;
  avatarStyle?: string;
  avatarUrl?: string;
  entryId?: string;
  requestId?: string;
  approvalType?: string;
  title?: string;
  subtitle?: string;
  detail?: string;
  caution?: string;
  appName?: string;
  tool?: string;
}

export interface FloatingApprovalResolvePayload {
  agentId: string;
  entryId: string;
  requestId?: string;
  approvalType: string;
  decision: 'deny' | 'allow-once' | 'always';
  appName?: string;
  tool?: string;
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
  mode?: 'native' | 'legacy-plugin';
  engine?: string;
  capabilities: string[];
  permissions: CuaPermissionsDescriptor;
  displays: CuaDisplayDescriptor[];
  actionLogCount: number;
  updatedAtMs: number;
  activeTask?: CuaActiveTaskSnapshot;
  activeTasks?: CuaActiveTaskSnapshot[];
}

export interface DesktopCuaEmergencyStopShortcutState {
  shortcut: string;
  registered?: boolean;
  error?: string;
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
  getEmergencyStopShortcut?(): Promise<DesktopCuaEmergencyStopShortcutState>;
  setEmergencyStopShortcut?(shortcut: string): Promise<DesktopCuaEmergencyStopShortcutState>;
  onEmergencyStopShortcutChanged?(cb: (state: DesktopCuaEmergencyStopShortcutState) => void): Unsub;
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

export type TeachBarAction =
  | 'stop'
  | 'cancel'
  | 'toggle-mic'
  | 'open-annotate'
  | 'pick-element'
  | 'capture-step';

export interface DesktopTeachCursorMeta {
  x: number;
  y: number;
  nx: number;
  ny: number;
  displayWidth: number;
  displayHeight: number;
  appName?: string;
  windowTitle?: string;
  element?: {
    role?: string;
    roleDescription?: string;
    label?: string;
    value?: string;
    url?: string;
  };
}

export interface DesktopTeachStepFrame {
  ok: boolean;
  imageDataUrl?: string;
  mimeType?: 'image/jpeg' | 'image/png';
  note?: string;
  cursor?: DesktopTeachCursorMeta;
  skippedReason?: 'in_flight' | 'rate_limited' | 'unchanged' | 'capture_failed';
  frameCount: number;
  capturedAtMs: number;
}

export interface DesktopTeachBarState {
  visible: boolean;
  agentId?: string;
  agentName?: string;
  title?: string;
  elapsedSec?: number;
  framesCount?: number;
  annotationsCount?: number;
  narrationsCount?: number;
  micEnabled?: boolean;
  cursor?: DesktopTeachCursorMeta | null;
}

export interface DesktopTeachAnnotationStroke {
  tool: 'pen' | 'arrow' | 'rect';
  color?: string;
  label?: string;
  points: Array<{ x: number; y: number }>;
}

export interface DesktopTeachAnnotateState {
  visible: boolean;
  agentId?: string;
  agentName?: string;
  title?: string;
}

export interface DesktopTeachAnnotateSubmitPayload {
  strokes: DesktopTeachAnnotationStroke[];
  caption?: string;
  baseImageDataUrl?: string;
  cursor?: DesktopTeachCursorMeta;
  note?: string;
  capturedAtMs?: number;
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
    onRuntimePreferencesChanged?(cb: (prefs: DesktopRuntimePreferences) => void): Unsub;
    setSpellCheckEnabled?(enabled: boolean): Promise<DesktopRuntimePreferences>;
    setHardwareAccelerationEnabled?(enabled: boolean): Promise<DesktopRuntimePreferences>;
    setCuaIndicatorEnabled?(enabled: boolean): Promise<DesktopRuntimePreferences>;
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
    onAuthInvalid?(cb: (info: { accountId?: string; status: number; stream?: string; message?: string }) => void): Unsub;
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
    openWorkbenchPopout?(
      tabId: string,
      opts?: { title?: string; alwaysOnTop?: boolean; machineId?: string },
    ): Promise<boolean>;
    setAlwaysOnTop?(alwaysOnTop: boolean): Promise<boolean>;
    getAlwaysOnTop?(): Promise<boolean>;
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

  attachments?: {
    stageBlob(
      blob: Blob | ArrayBuffer | Uint8Array,
      filename: string,
      mimeType?: string,
    ): Promise<DesktopStagedAttachmentResult>;
    readChunk(stageId: string, offset: number, length: number): Promise<Uint8Array>;
    release(stageId: string): Promise<boolean>;
  };

  desktopMount?: {
    getState(): Promise<DesktopMountState>;
    show(agentId?: string): Promise<DesktopMountState>;
    hide(): Promise<DesktopMountState>;
    setIgnoreMouse(ignore: boolean): Promise<void>;
    move(x: number, y: number): Promise<void>;
    resize(width: number, height: number, opts?: { focusable?: boolean }): Promise<DesktopMountResizeResult | void>;
    dragStart(): Promise<{ x: number; y: number } | void>;
    dragMove(): void | Promise<{ x: number; y: number } | void>;
    dragEnd(persist?: boolean): Promise<{ x: number; y: number } | void>;
    setAgent(agentId: string): Promise<DesktopMountState>;
    onStateChanged(cb: (state: DesktopMountState) => void): Unsub;
    onDismissMenu?(cb: () => void): Unsub;
  };

  callBar?: {
    getState(): Promise<DesktopCallBarState>;
    show(state?: Partial<DesktopCallBarState>): Promise<DesktopCallBarState>;
    hide(): Promise<DesktopCallBarState>;
    updateState(patch: Partial<DesktopCallBarState>): Promise<DesktopCallBarState>;
    setInteractive(interactive: boolean): Promise<void>;
    resize?(width: number, height: number, opts?: { focusable?: boolean }): Promise<DesktopCallBarResizeResult | void>;
    dragStart?(): Promise<{ x: number; y: number } | void>;
    dragMove?(): void | Promise<{ x: number; y: number } | void>;
    dragEnd?(): Promise<{ x: number; y: number } | void>;
    sendText?(text: string): Promise<boolean>;
    onTextInput?(cb: (text: string) => void): Unsub;
    sendAction(action: 'hangup' | 'toggle-mute' | 'focus-chat' | 'toggle-vision'): Promise<void>;
    onStateChanged(cb: (state: DesktopCallBarState) => void): Unsub;
    onAction(cb: (action: 'hangup' | 'toggle-mute' | 'focus-chat' | 'toggle-vision') => void): Unsub;
  };

  voice?: {
    captureScreenFrame(params?: {
      callId?: string;
      includeContext?: boolean;
      force?: boolean;
    }): Promise<DesktopLiveVisionFrame>;
    resetVisionSession(callId?: string): Promise<void>;
  };

  teach?: {
    captureStepFrame(params?: {
      sessionId?: string;
      trigger?: string;
      force?: boolean;
      inspectCursor?: boolean;
    }): Promise<DesktopTeachStepFrame>;
    resetSession(sessionId?: string): Promise<void>;
    getBarState(): Promise<DesktopTeachBarState>;
    showBar(state: Partial<DesktopTeachBarState>): Promise<DesktopTeachBarState>;
    updateBar(patch: Partial<DesktopTeachBarState>): Promise<DesktopTeachBarState>;
    hideBar(): Promise<void>;
    setBarInteractive(interactive: boolean): Promise<void>;
    dragBarStart(): Promise<void>;
    dragBarMove(): void;
    dragBarEnd(): Promise<void>;
    sendBarAction(action: TeachBarAction): Promise<void>;
    onBarStateChanged(cb: (state: DesktopTeachBarState) => void): Unsub;
    onBarAction(cb: (action: TeachBarAction) => void): Unsub;
    getAnnotateState(): Promise<DesktopTeachAnnotateState>;
    openAnnotate(state?: Partial<DesktopTeachAnnotateState>): Promise<DesktopTeachAnnotateState>;
    closeAnnotate(): Promise<void>;
    submitAnnotation(payload: DesktopTeachAnnotateSubmitPayload): Promise<void>;
    onAnnotateStateChanged(cb: (state: DesktopTeachAnnotateState) => void): Unsub;
    onAnnotationSubmitted(cb: (payload: DesktopTeachAnnotateSubmitPayload) => void): Unsub;
  };

  spotlight?: {
    getPrefs(): Promise<DesktopSpotlightPrefs>;
    setPrefs(patch: {
      shortcut?: string;
      cursorFollow?: boolean;
      autoPickOnShortcut?: boolean;
      autoPickOnFloatingButton?: boolean;
      holdPickKey?: SpotlightHoldPickKey;
    }): Promise<DesktopSpotlightPrefs>;
    resize?(width: number, height: number): Promise<void>;
    setIgnoreMouse?(ignore: boolean): Promise<void>;
    dragStart?(): Promise<{ x: number; y: number } | void>;
    dragMove?(): void | Promise<{ x: number; y: number } | void>;
    dragEnd?(): Promise<void>;
    openWithBot?(agentId?: string, opts?: { startPick?: boolean; trigger?: SpotlightOpenTrigger }): Promise<boolean>;
    onFocusAgent?(cb: (agentId: string) => void): Unsub;
    onPrefsChanged?(cb: (prefs: DesktopSpotlightPrefs) => void): Unsub;
  };

  screenPick?: {
    start(opts?: { bot?: ScreenPickBotMeta | null; voiceActive?: boolean }): Promise<ScreenPickOverlayState>;
    stop(): Promise<ScreenPickOverlayState>;
    setBot(bot: ScreenPickBotMeta | null): Promise<ScreenPickOverlayState>;
    unselect(pickId: string): Promise<boolean>;
    getState(): Promise<ScreenPickOverlayState>;
    overlayHover(point: { x: number; y: number }): void;
    overlayPick(point: { x: number; y: number }, opts?: { additive?: boolean }): Promise<ScreenPickItem | null>;
    overlayPickArea(rect: ScreenPickRect, opts?: { additive?: boolean }): Promise<ScreenPickItem | null>;
    overlayTabSwitch(delta: 1 | -1): void;
    overlayCancel(): void;
    onStateChanged(cb: (state: ScreenPickOverlayState) => void): Unsub;
    onPicked(cb: (payload: ScreenPickEventPayload) => void): Unsub;
    onUnpicked(cb: (pickId: string) => void): Unsub;
    onVoicePicked(cb: (item: ScreenPickItem) => void): Unsub;
    onTabSwitch(cb: (delta: 1 | -1) => void): Unsub;
  };

  floatingApproval?: {
    getState(): Promise<FloatingApprovalState>;
    show(payload: Omit<FloatingApprovalState, 'visible'>): Promise<FloatingApprovalState>;
    hide(): Promise<FloatingApprovalState>;
    resolve(payload: FloatingApprovalResolvePayload): Promise<boolean>;
    setIgnoreMouse?(ignore: boolean): Promise<void>;
    onStateChanged(cb: (state: FloatingApprovalState) => void): Unsub;
    onResolved(cb: (payload: FloatingApprovalResolvePayload) => void): Unsub;
  };

  cuaIndicator?: {
    setIgnoreMouse?(ignore: boolean): Promise<void>;
  };

  sharedBrowser?: {
    openLogin(url: string): Promise<{ ok: boolean; url: string }>;
    extractCookies(domains: string[]): Promise<{ ok: boolean; cookies: DesktopSharedBrowserCookie[] }>;
    clearSession(): Promise<boolean>;
  };

  codex: {
    status(): Promise<{ available: boolean; path?: string; version?: string }>;
  };

  workbench?: DesktopWorkbenchBridge;

  tailcat?: {
    status(): Promise<DesktopTailcatStatus>;
    setEnabled(enabled: boolean): Promise<DesktopTailcatStatus>;
  };

  mcpBridge?: {
    detectClients(): Promise<DesktopMcpClientInfo[]>;
    installClient(opts: {
      toolId: string;
      mcpUrl: string;
      token: string;
      mode?: 'http' | 'stdio';
    }): Promise<{ ok: true; toolId: string; configPath: string; mode: 'http' | 'stdio'; clients: DesktopMcpClientInfo[] }>;
    uninstallClient(toolId: string): Promise<{ ok: true; toolId: string; removed: boolean; configPath: string; clients: DesktopMcpClientInfo[] }>;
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

export interface DesktopMcpClientInfo {
  id: string;
  name: string;
  description: { zh: string; en: string };
  detected: boolean;
  installed: boolean;
  configPath: string;
  mode: 'http' | 'stdio' | null;
  endpointUrl: string | null;
  cliCommand?: string;
}

export type WorkbenchEngineId = 'codex' | 'claude' | 'agy' | 'acp';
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
export async function openHostAdminUrl(
  gatewayBaseUrl?: string | null,
  hash?: string,
): Promise<boolean> {
  const bridge = getDesktopBridge();
  if (bridge?.openHostAdmin) {
    return bridge.openHostAdmin();
  }
  if (bridge?.app?.openHostAdmin) {
    return bridge.app.openHostAdmin();
  }
  const normalizedHash = hash ? (hash.startsWith('#') ? hash : `#${hash}`) : '';
  const base = gatewayBaseUrl ? `${gatewayBaseUrl.replace(/\/+$/, '')}/admin/` : '/admin/';
  const target = `${base}${normalizedHash}`;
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
