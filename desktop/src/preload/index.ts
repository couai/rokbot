import { contextBridge, ipcRenderer, webUtils } from 'electron';
import {
  DESKTOP_BRIDGE_VERSION,
  type CuaDriverSnapshot,
  type DesktopAccount,
  type DesktopAppCommand,
  type DesktopBootSnapshot,
  type DesktopCallBarState,
  type DesktopCuaEmergencyStopShortcutState,
  type DesktopDeepLink,
  type DesktopDownloadEvent,
  type DesktopMenuCommand,
  type DesktopMountState,
  type DesktopNotificationPreferences,
  type DesktopPlatform,
  type DesktopRuntimePreferences,
  type DesktopSpotlightPrefs,
  type DesktopStagedAttachmentResult,
  type DesktopSwipeDirection,
  type DesktopTeachAnnotateState,
  type DesktopTeachAnnotateSubmitPayload,
  type DesktopTeachBarState,
  type DesktopUpdateInfo,
  type FloatingApprovalResolvePayload,
  type FloatingApprovalState,
  type HostConnectionState,
  type HostEvent,
  type RokBotDesktopBridge,
  type ScreenPickEventPayload,
  type ScreenPickItem,
  type ScreenPickOverlayState,
  type SoundName,
  type TeachBarAction,
  type Unsub,
  type WindowStateSnapshot,
} from '../shared/desktop-bridge.js';
import { IPC } from '../shared/ipc-channels.js';
import { unwrapIpcEnvelope } from '../shared/ipc-envelope.js';

type StreamKind = 'events' | 'notifications';

let initialBootSnapshot: DesktopBootSnapshot | undefined;
try {
  const snap = ipcRenderer.sendSync(IPC.BOOT_SNAPSHOT_SYNC) as unknown;
  if (snap && typeof snap === 'object') {
    initialBootSnapshot = snap as DesktopBootSnapshot;
  }
} catch {
  initialBootSnapshot = undefined;
}

let cachedActiveAccountId: string | null = initialBootSnapshot?.activeAccountId ?? null;
if (!initialBootSnapshot && cachedActiveAccountId === null) {
  try {
    const initial = ipcRenderer.sendSync(IPC.ACCOUNTS_ACTIVE_ID_SYNC) as unknown;
    cachedActiveAccountId = typeof initial === 'string' ? initial : null;
  } catch {
    cachedActiveAccountId = null;
  }
}

const accountListeners = new Set<(active: DesktopAccount | null) => void>();
const streamListeners: Record<StreamKind, Set<(e: HostEvent) => void>> = {
  events: new Set(),
  notifications: new Set(),
};
const connListeners = new Set<(s: HostConnectionState) => void>();
const lastConnectionState: Partial<Record<StreamKind, HostConnectionState>> = {};
const authInvalidListeners = new Set<(info: { accountId: string; status: number }) => void>();
const focusListeners = new Set<(focused: boolean) => void>();
const windowStateListeners = new Set<(state: WindowStateSnapshot) => void>();
const updateStateListeners = new Set<(state: DesktopUpdateInfo) => void>();
const runtimePrefsListeners = new Set<(prefs: DesktopRuntimePreferences) => void>();
const notifyPrefsListeners = new Set<(prefs: DesktopNotificationPreferences) => void>();
const deepLinkListeners = new Set<(l: DesktopDeepLink) => void>();
let bufferedDeepLink: DesktopDeepLink | null = null;
const menuListeners = new Set<(c: DesktopMenuCommand) => void>();
const swipeListeners = new Set<(dir: DesktopSwipeDirection) => void>();
const appCommandListeners = new Set<(cmd: DesktopAppCommand) => void>();
const powerResumeListeners = new Set<() => void>();
const cuaStatusListeners = new Set<(s: CuaDriverSnapshot) => void>();
const cuaEmergencyStopShortcutListeners = new Set<(s: DesktopCuaEmergencyStopShortcutState) => void>();
const spotlightPrefsListeners = new Set<(p: DesktopSpotlightPrefs) => void>();
const workbenchEventListeners = new Set<(e: unknown) => void>();
const desktopMountListeners = new Set<(s: DesktopMountState) => void>();
const desktopMountDismissMenuListeners = new Set<() => void>();
const callBarStateListeners = new Set<(s: DesktopCallBarState) => void>();
const callBarActionListeners = new Set<(a: 'hangup' | 'toggle-mute' | 'focus-chat' | 'toggle-vision') => void>();
const callBarTextListeners = new Set<(text: string) => void>();
const spotlightFocusAgentListeners = new Set<(agentId: string) => void>();
const screenPickStateListeners = new Set<(state: ScreenPickOverlayState) => void>();
const screenPickPickedListeners = new Set<(payload: ScreenPickEventPayload) => void>();
const screenPickUnpickedListeners = new Set<(pickId: string) => void>();
const screenPickVoicePickedListeners = new Set<(item: ScreenPickItem) => void>();
const screenPickTabSwitchListeners = new Set<(delta: 1 | -1) => void>();
const floatingApprovalStateListeners = new Set<(state: FloatingApprovalState) => void>();
const floatingApprovalResolvedListeners = new Set<(payload: FloatingApprovalResolvePayload) => void>();
const teachBarStateListeners = new Set<(state: DesktopTeachBarState) => void>();
const teachBarActionListeners = new Set<(action: TeachBarAction) => void>();
const teachAnnotateStateListeners = new Set<(state: DesktopTeachAnnotateState) => void>();
const teachAnnotateSubmittedListeners = new Set<(payload: DesktopTeachAnnotateSubmitPayload) => void>();
const downloadEventListeners = new Set<(e: DesktopDownloadEvent) => void>();

// Play notification sounds (built-in WAV base64 or custom audio data URL) in the renderer context.
let sharedAudioCtx: AudioContext | null = null;
async function playEncodedAudio(payload: string): Promise<void> {
  if (!payload) return;
  if (payload.startsWith('data:')) {
    try {
      const audio = new Audio(payload);
      audio.volume = 0.8;
      await audio.play();
      return;
    } catch {
      const comma = payload.indexOf(',');
      if (comma >= 0) payload = payload.slice(comma + 1);
      else return;
    }
  }
  const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtx) return;
  if (!sharedAudioCtx) {
    sharedAudioCtx = new AudioCtx();
  }
  if (sharedAudioCtx.state === 'suspended') {
    await sharedAudioCtx.resume().catch(() => {});
  }
  const binary = atob(payload);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  const decoded = await sharedAudioCtx.decodeAudioData(bytes.buffer.slice(0));
  const src = sharedAudioCtx.createBufferSource();
  src.buffer = decoded;
  src.connect(sharedAudioCtx.destination);
  src.start();
}

ipcRenderer.on(IPC.ACCOUNTS_CHANGED, (_event, active: DesktopAccount | null) => {
  cachedActiveAccountId = active?.id ?? null;
  for (const cb of accountListeners) cb(active);
});

ipcRenderer.on(IPC.HOST_STREAM_EVENT, (_event, payload: { stream: StreamKind; event: HostEvent }) => {
  const set = streamListeners[payload.stream];
  if (!set) return;
  for (const cb of set) cb(payload.event);
});

ipcRenderer.on(IPC.HOST_CONNECTION_STATE, (_event, state: HostConnectionState) => {
  lastConnectionState[state.stream] = state;
  for (const cb of connListeners) cb(state);
});

ipcRenderer.on(IPC.HOST_AUTH_INVALID, (_event, payload: string | { accountId?: unknown; status?: unknown }) => {
  const info =
    typeof payload === 'string'
      ? { accountId: payload, status: 401 }
      : {
          accountId: typeof payload?.accountId === 'string' ? payload.accountId : '',
          status:
            typeof payload?.status === 'number' && Number.isFinite(payload.status) ? payload.status : 401,
        };
  for (const cb of authInvalidListeners) cb(info);
});

ipcRenderer.on(IPC.WINDOW_FOCUS_CHANGED, (_event, focused: boolean) => {
  for (const cb of focusListeners) cb(focused);
});

ipcRenderer.on(IPC.WINDOW_STATE_CHANGED, (_event, state: WindowStateSnapshot) => {
  for (const cb of windowStateListeners) cb(state);
});

ipcRenderer.on(IPC.APP_UPDATE_STATE_CHANGED, (_event, state: DesktopUpdateInfo) => {
  for (const cb of updateStateListeners) cb(state);
});

ipcRenderer.on(IPC.APP_RUNTIME_PREFS_CHANGED, (_event, prefs: DesktopRuntimePreferences) => {
  for (const cb of runtimePrefsListeners) cb(prefs);
});

ipcRenderer.on(IPC.NOTIFY_PREFS_CHANGED, (_event, prefs: DesktopNotificationPreferences) => {
  for (const cb of notifyPrefsListeners) cb(prefs);
});

ipcRenderer.on(IPC.NAV_DEEP_LINK, (_event, link: DesktopDeepLink) => {
  if (deepLinkListeners.size === 0) {
    bufferedDeepLink = link;
    return;
  }
  for (const cb of deepLinkListeners) cb(link);
});

ipcRenderer.on(IPC.NAV_MENU_COMMAND, (_event, cmd: DesktopMenuCommand) => {
  for (const cb of menuListeners) cb(cmd);
});

ipcRenderer.on(IPC.NAV_SWIPE, (_event, dir: DesktopSwipeDirection) => {
  for (const cb of swipeListeners) cb(dir);
});

ipcRenderer.on(IPC.NAV_APP_COMMAND, (_event, cmd: DesktopAppCommand) => {
  for (const cb of appCommandListeners) cb(cmd);
});

ipcRenderer.on(IPC.POWER_RESUME, () => {
  for (const cb of powerResumeListeners) cb();
});

ipcRenderer.on(IPC.CUA_STATUS_CHANGED, (_event, status: CuaDriverSnapshot) => {
  for (const cb of cuaStatusListeners) cb(status);
});

ipcRenderer.on(IPC.CUA_EMERGENCY_STOP_SHORTCUT_CHANGED, (_event, state: DesktopCuaEmergencyStopShortcutState) => {
  for (const cb of cuaEmergencyStopShortcutListeners) cb(state);
});

ipcRenderer.on(IPC.SPOTLIGHT_PREFS_CHANGED, (_event, prefs: DesktopSpotlightPrefs) => {
  for (const cb of spotlightPrefsListeners) cb(prefs);
});

ipcRenderer.on(IPC.WORKBENCH_EVENT, (_event, payload: unknown) => {
  for (const cb of workbenchEventListeners) cb(payload);
});

ipcRenderer.on(IPC.DESKTOP_MOUNT_STATE_CHANGED, (_event, state: DesktopMountState) => {
  for (const cb of desktopMountListeners) cb(state);
});

ipcRenderer.on(IPC.DESKTOP_MOUNT_DISMISS_MENU, () => {
  for (const cb of desktopMountDismissMenuListeners) cb();
});

ipcRenderer.on(IPC.CALL_BAR_STATE_CHANGED, (_event, state: DesktopCallBarState) => {
  for (const cb of callBarStateListeners) cb(state);
});

ipcRenderer.on(
  IPC.CALL_BAR_ACTION_EVENT,
  (_event, action: 'hangup' | 'toggle-mute' | 'focus-chat' | 'toggle-vision') => {
    for (const cb of callBarActionListeners) cb(action);
  },
);

ipcRenderer.on(IPC.CALL_BAR_TEXT_EVENT, (_event, text: string) => {
  for (const cb of callBarTextListeners) cb(text);
});

ipcRenderer.on(IPC.SPOTLIGHT_FOCUS_AGENT, (_event, agentId: string) => {
  for (const cb of spotlightFocusAgentListeners) cb(agentId);
});

ipcRenderer.on(IPC.SCREEN_PICK_STATE_CHANGED, (_event, state: ScreenPickOverlayState) => {
  for (const cb of screenPickStateListeners) cb(state);
});

ipcRenderer.on(IPC.SCREEN_PICK_PICKED, (_event, payload: ScreenPickEventPayload) => {
  for (const cb of screenPickPickedListeners) cb(payload);
});

ipcRenderer.on(IPC.SCREEN_PICK_UNPICKED, (_event, pickId: string) => {
  for (const cb of screenPickUnpickedListeners) cb(pickId);
});

ipcRenderer.on(IPC.SCREEN_PICK_VOICE_PICKED, (_event, item: ScreenPickItem) => {
  for (const cb of screenPickVoicePickedListeners) cb(item);
});

ipcRenderer.on(IPC.SCREEN_PICK_TAB_SWITCH, (_event, delta: 1 | -1) => {
  for (const cb of screenPickTabSwitchListeners) cb(delta);
});

ipcRenderer.on(IPC.FLOATING_APPROVAL_STATE_CHANGED, (_event, state: FloatingApprovalState) => {
  for (const cb of floatingApprovalStateListeners) cb(state);
});

ipcRenderer.on(IPC.FLOATING_APPROVAL_RESOLVED, (_event, payload: FloatingApprovalResolvePayload) => {
  for (const cb of floatingApprovalResolvedListeners) cb(payload);
});

ipcRenderer.on(IPC.TEACH_BAR_STATE_CHANGED, (_event, state: DesktopTeachBarState) => {
  for (const cb of teachBarStateListeners) cb(state);
});

ipcRenderer.on(IPC.TEACH_BAR_ACTION_EVENT, (_event, action: TeachBarAction) => {
  for (const cb of teachBarActionListeners) cb(action);
});

ipcRenderer.on(IPC.TEACH_ANNOTATE_STATE_CHANGED, (_event, state: DesktopTeachAnnotateState) => {
  for (const cb of teachAnnotateStateListeners) cb(state);
});

ipcRenderer.on(IPC.TEACH_ANNOTATE_SUBMITTED, (_event, payload: DesktopTeachAnnotateSubmitPayload) => {
  for (const cb of teachAnnotateSubmittedListeners) cb(payload);
});

ipcRenderer.on(IPC.FILES_DOWNLOAD_EVENT, (_event, payload: DesktopDownloadEvent) => {
  for (const cb of downloadEventListeners) cb(payload);
});

ipcRenderer.on(IPC.NOTIFY_SOUND_RENDERER_PLAY, (_event, payload: string) => {
  void playEncodedAudio(payload).catch(() => {});
});

function addListener<T>(set: Set<T>, cb: T): Unsub {
  set.add(cb);
  return () => {
    set.delete(cb);
  };
}

function getPathForFileSafe(file: File): string {
  try {
    return webUtils.getPathForFile(file);
  } catch {
    return '';
  }
}

const platform: DesktopPlatform =
  process.platform === 'darwin' ? 'darwin' : process.platform === 'win32' ? 'win32' : 'linux';

const bridge: RokBotDesktopBridge = {
  version: DESKTOP_BRIDGE_VERSION,
  platform,
  bootSnapshot: initialBootSnapshot,

  app: {
    info: () => ipcRenderer.invoke(IPC.APP_INFO),
    checkForUpdates: () => ipcRenderer.invoke(IPC.APP_CHECK_UPDATES),
    downloadUpdate: () => ipcRenderer.invoke(IPC.APP_DOWNLOAD_UPDATE),
    getUpdateState: () => ipcRenderer.invoke(IPC.APP_GET_UPDATE_STATE),
    onUpdateStateChanged: (cb) => addListener(updateStateListeners, cb),
    installUpdate: () => ipcRenderer.invoke(IPC.APP_INSTALL_UPDATE),
    getUpdatePreferences: () => ipcRenderer.invoke(IPC.APP_GET_UPDATE_PREFS),
    setUpdatePreferences: (patch) => ipcRenderer.invoke(IPC.APP_SET_UPDATE_PREFS, patch),
    dismissUpdateRestart: () => ipcRenderer.invoke(IPC.APP_DISMISS_UPDATE_RESTART),
    quitAndInstallUpdate: () => ipcRenderer.invoke(IPC.APP_QUIT_AND_INSTALL_UPDATE),
    getRuntimePreferences: () => ipcRenderer.invoke(IPC.APP_GET_RUNTIME_PREFS),
    onRuntimePreferencesChanged: (cb) => addListener(runtimePrefsListeners, cb),
    setSpellCheckEnabled: (enabled) => ipcRenderer.invoke(IPC.APP_SET_SPELLCHECK, enabled),
    setHardwareAccelerationEnabled: (enabled) => ipcRenderer.invoke(IPC.APP_SET_HW_ACCEL, enabled),
    setCuaIndicatorEnabled: (enabled) => ipcRenderer.invoke(IPC.APP_SET_CUA_INDICATOR_ENABLED, enabled),
    getOpenAtLogin: () => ipcRenderer.invoke(IPC.APP_GET_OPEN_AT_LOGIN),
    setOpenAtLogin: (enabled) => ipcRenderer.invoke(IPC.APP_SET_OPEN_AT_LOGIN, enabled),
    setLanguage: (lang) => ipcRenderer.invoke(IPC.APP_SET_LANGUAGE, lang),
    relaunchDesktop: () => ipcRenderer.invoke(IPC.APP_RELAUNCH),
    openHostAdmin: () => ipcRenderer.invoke(IPC.APP_OPEN_HOST_ADMIN),
    openExternal: (url) => ipcRenderer.invoke(IPC.APP_OPEN_EXTERNAL, url),
    fetchLinkPreview: (url) => ipcRenderer.invoke(IPC.APP_FETCH_LINK_PREVIEW, url),
  },

  updater: {
    check: () => ipcRenderer.invoke(IPC.APP_CHECK_UPDATES),
    download: () => ipcRenderer.invoke(IPC.APP_DOWNLOAD_UPDATE),
    install: () => ipcRenderer.invoke(IPC.APP_INSTALL_UPDATE),
    getState: () => ipcRenderer.invoke(IPC.APP_GET_UPDATE_STATE),
    getPreferences: () => ipcRenderer.invoke(IPC.APP_GET_UPDATE_PREFS),
    setPreferences: (patch) => ipcRenderer.invoke(IPC.APP_SET_UPDATE_PREFS, patch),
    setChannel: (track) => ipcRenderer.invoke(IPC.APP_SET_UPDATE_PREFS, { track }),
    setAutoCheck: (autoUpdateWhenIdle) => ipcRenderer.invoke(IPC.APP_SET_UPDATE_PREFS, { autoUpdateWhenIdle }),
    dismissRestart: () => ipcRenderer.invoke(IPC.APP_DISMISS_UPDATE_RESTART),
    quitAndInstall: () => ipcRenderer.invoke(IPC.APP_QUIT_AND_INSTALL_UPDATE),
    onStateChanged: (cb) => addListener(updateStateListeners, cb),
  },

  accounts: {
    list: () => ipcRenderer.invoke(IPC.ACCOUNTS_LIST),
    active: () => ipcRenderer.invoke(IPC.ACCOUNTS_ACTIVE),
    pair: async (req) => {
      const raw = await ipcRenderer.invoke(IPC.ACCOUNTS_PAIR, req);
      const account = unwrapIpcEnvelope<DesktopAccount>(raw);
      cachedActiveAccountId = account.id;
      return account;
    },
    switchTo: async (id) => {
      const account = (await ipcRenderer.invoke(IPC.ACCOUNTS_SWITCH, id)) as DesktopAccount;
      cachedActiveAccountId = account.id;
      return account;
    },
    remove: (id) => ipcRenderer.invoke(IPC.ACCOUNTS_REMOVE, id),
    onChanged: (cb) => addListener(accountListeners, cb),
  },

  host: {
    request: (req) => ipcRenderer.invoke(IPC.HOST_REQUEST, req),
    abort: (requestId) => ipcRenderer.invoke(IPC.HOST_ABORT, requestId),
    runNetworkDiagnostics: () => ipcRenderer.invoke(IPC.HOST_NETWORK_DIAGNOSTICS),
    rpc: async <T = unknown>(method: string, args?: unknown): Promise<T> => {
      const raw = await ipcRenderer.invoke(IPC.HOST_RPC, method, args);
      return unwrapIpcEnvelope<T>(raw);
    },
    events: (stream, cb, opts) => {
      const set = streamListeners[stream];
      set.add(cb);
      void ipcRenderer.invoke(IPC.HOST_STREAM_SUBSCRIBE, { stream, channels: opts?.channels });
      return () => {
        set.delete(cb);
        if (set.size === 0) {
          void ipcRenderer.invoke(IPC.HOST_STREAM_UNSUBSCRIBE, { stream });
        }
      };
    },
    onConnection: (cb) => {
      const unsub = addListener(connListeners, cb);
      if (lastConnectionState.events) {
        try {
          cb(lastConnectionState.events);
        } catch {
          // ignore listener error during replay
        }
      }
      return unsub;
    },
    assetUrl: (rawPath) => {
      const accountHost = cachedActiveAccountId || 'active';
      const cleaned = rawPath.startsWith('/') ? rawPath : `/${rawPath}`;
      return `rokbot-host://${accountHost}${cleaned}`;
    },
    resolveVncUrl: (rawPath) => ipcRenderer.invoke(IPC.HOST_RESOLVE_VNC_URL, rawPath),
    resolvePluginUiUrl: (rawPath) => ipcRenderer.invoke(IPC.HOST_RESOLVE_PLUGIN_UI_URL, rawPath),
    resolveVoiceWsUrl: (rawUrl) => ipcRenderer.invoke(IPC.HOST_RESOLVE_VOICE_WS_URL, rawUrl),
    onAuthInvalid: (cb) => addListener(authInvalidListeners, cb),
  },

  notify: {
    show: (n) => ipcRenderer.invoke(IPC.NOTIFY_SHOW, n),
    playSound: async (name: SoundName) => {
      const payload = (await ipcRenderer.invoke(IPC.NOTIFY_PLAY_SOUND, name)) as string;
      if (payload) {
        await playEncodedAudio(payload).catch(() => {});
      }
    },
    setBadge: (count) => ipcRenderer.invoke(IPC.NOTIFY_SET_BADGE, count),
    getPreferences: () => ipcRenderer.invoke(IPC.NOTIFY_GET_PREFS),
    setPreferences: (patch) => ipcRenderer.invoke(IPC.NOTIFY_SET_PREFS, patch),
    onPreferencesChanged: (cb) => addListener(notifyPrefsListeners, cb),
    getPermission: () => ipcRenderer.invoke(IPC.NOTIFY_GET_PERMISSION),
    requestPermission: () => ipcRenderer.invoke(IPC.NOTIFY_REQUEST_PERMISSION),
    openSettings: () => ipcRenderer.invoke(IPC.NOTIFY_OPEN_SETTINGS),
    pickCustomSound: () => ipcRenderer.invoke(IPC.NOTIFY_PICK_CUSTOM_SOUND),
    clearCustomSound: () => ipcRenderer.invoke(IPC.NOTIFY_CLEAR_CUSTOM_SOUND),
  },

  window: {
    minimize: () => ipcRenderer.send(IPC.WINDOW_MINIMIZE),
    toggleMaximize: () => ipcRenderer.send(IPC.WINDOW_TOGGLE_MAXIMIZE),
    close: () => ipcRenderer.send(IPC.WINDOW_CLOSE),
    show: () => ipcRenderer.send(IPC.WINDOW_SHOW),
    hide: () => ipcRenderer.send(IPC.WINDOW_HIDE),
    focus: () => ipcRenderer.send(IPC.WINDOW_FOCUS),
    setFullscreen: (fullscreen) => ipcRenderer.send(IPC.WINDOW_SET_FULLSCREEN, fullscreen),
    getState: () => ipcRenderer.invoke(IPC.WINDOW_GET_STATE),
    onWindowStateChanged: (cb) => addListener(windowStateListeners, cb),
    onFocus: (cb) => addListener(focusListeners, cb),
    setThemeSource: (source) => ipcRenderer.send(IPC.WINDOW_SET_THEME_SOURCE, source),
    setTitleBarOverlayTone: (tone) => ipcRenderer.send(IPC.WINDOW_SET_TITLEBAR_OVERLAY_TONE, tone),
    setViewingAgent: (agentId) => ipcRenderer.send(IPC.WINDOW_SET_VIEWING_AGENT, agentId),
    openPopout: (agentId) => ipcRenderer.invoke(IPC.WINDOW_OPEN_POPOUT, agentId),
    openWorkbenchPopout: (tabId, opts) =>
      ipcRenderer.invoke(IPC.WINDOW_OPEN_WORKBENCH_POPOUT, { tabId, ...(opts ?? {}) }),
    setAlwaysOnTop: (alwaysOnTop) => ipcRenderer.invoke(IPC.WINDOW_SET_ALWAYS_ON_TOP, Boolean(alwaysOnTop)),
    getAlwaysOnTop: () => ipcRenderer.invoke(IPC.WINDOW_GET_ALWAYS_ON_TOP),
    toggleSpotlight: () => ipcRenderer.invoke(IPC.WINDOW_TOGGLE_SPOTLIGHT),
    hideSpotlight: () => ipcRenderer.invoke(IPC.WINDOW_HIDE_SPOTLIGHT),
    showContextMenu: (req) => ipcRenderer.invoke(IPC.WINDOW_SHOW_CONTEXT_MENU, req),
  },

  navigation: {
    onDeepLink: (cb) => {
      const unsub = addListener(deepLinkListeners, cb);
      if (bufferedDeepLink) {
        const pending = bufferedDeepLink;
        bufferedDeepLink = null;
        queueMicrotask(() => {
          if (deepLinkListeners.has(cb)) cb(pending);
        });
      }
      return unsub;
    },
    consumePendingDeepLink: async () => {
      const fromMain = (await ipcRenderer.invoke(IPC.NAV_CONSUME_DEEP_LINK)) as DesktopDeepLink | null;
      if (fromMain) {
        bufferedDeepLink = null;
        return fromMain;
      }
      const pending = bufferedDeepLink;
      bufferedDeepLink = null;
      return pending;
    },
    onMenuCommand: (cb) => addListener(menuListeners, cb),
    onSwipe: (cb) => addListener(swipeListeners, cb),
    onAppCommand: (cb) => addListener(appCommandListeners, cb),
    goBack: () => ipcRenderer.invoke(IPC.NAV_GO_BACK),
    goForward: () => ipcRenderer.invoke(IPC.NAV_GO_FORWARD),
  },

  power: {
    onResume: (cb) => addListener(powerResumeListeners, cb),
  },

  files: {
    save: (req) => ipcRenderer.invoke(IPC.FILES_SAVE, req),
    saveBatch: (req) => ipcRenderer.invoke(IPC.FILES_SAVE_BATCH, req),
    onDownloadEvent: (cb) => addListener(downloadEventListeners, cb),
    showInFolder: (filePath) => ipcRenderer.invoke(IPC.FILES_SHOW_IN_FOLDER, filePath),
    openPath: (filePath) => ipcRenderer.invoke(IPC.FILES_OPEN_PATH, filePath),
    getPathForFile: getPathForFileSafe,
  },

  getPathForFile: getPathForFileSafe,
  openHostAdmin: () => ipcRenderer.invoke(IPC.APP_OPEN_HOST_ADMIN),
  openPopout: (agentId) => ipcRenderer.invoke(IPC.WINDOW_OPEN_POPOUT, agentId),
  toggleSpotlight: () => ipcRenderer.invoke(IPC.WINDOW_TOGGLE_SPOTLIGHT),
  hideSpotlight: () => ipcRenderer.invoke(IPC.WINDOW_HIDE_SPOTLIGHT),
  showContextMenu: (req) => ipcRenderer.invoke(IPC.WINDOW_SHOW_CONTEXT_MENU, req),

  exec: {
    run: (r) => ipcRenderer.invoke(IPC.EXEC_RUN, r),
    getLocalToolPermission: () => ipcRenderer.invoke(IPC.LOCAL_TOOL_GET_PERMISSION),
    setLocalToolPermission: (mode) => ipcRenderer.invoke(IPC.LOCAL_TOOL_SET_PERMISSION, mode),
    recordLocalToolApproval: (input) => ipcRenderer.invoke(IPC.LOCAL_TOOL_RECORD_APPROVAL, input),
    clearLocalToolApprovals: () => ipcRenderer.invoke(IPC.LOCAL_TOOL_CLEAR_APPROVALS),
    listStandingGrants: () => ipcRenderer.invoke(IPC.LOCAL_TOOL_LIST_STANDING_GRANTS),
  },

  getLocalToolPermission: () => ipcRenderer.invoke(IPC.LOCAL_TOOL_GET_PERMISSION),
  setLocalToolPermission: (mode) => ipcRenderer.invoke(IPC.LOCAL_TOOL_SET_PERMISSION, mode),
  recordLocalToolApproval: (input) => ipcRenderer.invoke(IPC.LOCAL_TOOL_RECORD_APPROVAL, input),
  clearLocalToolApprovals: () => ipcRenderer.invoke(IPC.LOCAL_TOOL_CLEAR_APPROVALS),
  listStandingGrants: () => ipcRenderer.invoke(IPC.LOCAL_TOOL_LIST_STANDING_GRANTS),

  plugins: {
    list: () => ipcRenderer.invoke(IPC.PLUGINS_LIST),
    callTool: (pluginId, tool, input) => ipcRenderer.invoke(IPC.PLUGINS_CALL_TOOL, pluginId, tool, input),
    runAction: (pluginId, actionId, payload) => ipcRenderer.invoke(IPC.PLUGINS_RUN_ACTION, pluginId, actionId, payload),
  },

  cua: {
    status: () => ipcRenderer.invoke(IPC.CUA_STATUS),
    setEnabled: (enabled) => ipcRenderer.invoke(IPC.CUA_SET_ENABLED, enabled),
    displays: () => ipcRenderer.invoke(IPC.CUA_DISPLAYS),
    permissions: () => ipcRenderer.invoke(IPC.CUA_PERMISSIONS),
    openPermissionSettings: (kind) => ipcRenderer.invoke(IPC.CUA_OPEN_PERMISSION_SETTINGS, kind),
    execute: (actionOrTool, args) => ipcRenderer.invoke(IPC.CUA_EXECUTE, actionOrTool, args),
    screenshot: (opts) => ipcRenderer.invoke(IPC.CUA_SCREENSHOT, opts),
    uiTree: (opts) => ipcRenderer.invoke(IPC.CUA_UI_TREE, opts),
    actionLog: () => ipcRenderer.invoke(IPC.CUA_ACTION_LOG),
    emergencyStop: (reason) => ipcRenderer.invoke(IPC.CUA_EMERGENCY_STOP, reason),
    resetEmergencyStop: () => ipcRenderer.invoke(IPC.CUA_RESET_EMERGENCY_STOP),
    onStatusChanged: (cb) => addListener(cuaStatusListeners, cb),
    getEmergencyStopShortcut: () => ipcRenderer.invoke(IPC.CUA_GET_EMERGENCY_STOP_SHORTCUT),
    setEmergencyStopShortcut: (shortcut) => ipcRenderer.invoke(IPC.CUA_SET_EMERGENCY_STOP_SHORTCUT, shortcut),
    onEmergencyStopShortcutChanged: (cb) => addListener(cuaEmergencyStopShortcutListeners, cb),
  },

  attachments: {
    stageBlob: async (blob, filename, mimeType) => {
      const STAGE_CHUNK_BYTES = 1024 * 1024;
      const isBlobLike = (v: Blob | ArrayBuffer | Uint8Array): v is Blob =>
        typeof v === 'object' && v !== null && 'size' in v && typeof v.arrayBuffer === 'function';
      const totalSize = isBlobLike(blob) ? blob.size : blob.byteLength;
      const channel = new MessageChannel();
      const { port1, port2 } = channel;
      let resolveDone!: (res: DesktopStagedAttachmentResult) => void;
      let rejectDone!: (err: Error) => void;
      const donePromise = new Promise<DesktopStagedAttachmentResult>((resolve, reject) => {
        resolveDone = resolve;
        rejectDone = reject;
      });
      const ackWaiters = new Map<number, { resolve: () => void; reject: (err: Error) => void }>();
      port1.onmessage = (evt) => {
        const msg = evt.data as {
          op?: string;
          seq?: number;
          stageId?: string;
          size?: number;
          sha256?: string;
          filename?: string;
          message?: string;
        };
        if (msg?.op === 'ack' && typeof msg.seq === 'number') {
          const w = ackWaiters.get(msg.seq);
          if (w) {
            ackWaiters.delete(msg.seq);
            w.resolve();
          }
        } else if (msg?.op === 'done' && msg.stageId) {
          resolveDone({
            stageId: msg.stageId,
            size: msg.size ?? totalSize,
            sha256: msg.sha256 ?? '',
            filename: msg.filename ?? filename,
          });
          port1.close();
        } else if (msg?.op === 'error') {
          const err = new Error(msg.message || 'Attachment staging failed');
          for (const w of ackWaiters.values()) w.reject(err);
          ackWaiters.clear();
          rejectDone(err);
          port1.close();
        }
      };
      port1.start();
      ipcRenderer.postMessage(
        IPC.ATTACHMENT_STAGE_OPEN_PORT,
        { filename, mimeType, totalSize },
        [port2],
      );
      try {
        let offset = 0;
        let seq = 0;
        while (offset < totalSize) {
          const end = Math.min(totalSize, offset + STAGE_CHUNK_BYTES);
          let bytes: Uint8Array;
          if (isBlobLike(blob)) {
            bytes = new Uint8Array(await blob.slice(offset, end).arrayBuffer());
          } else if (ArrayBuffer.isView(blob)) {
            const view = new Uint8Array(blob.buffer, blob.byteOffset, blob.byteLength);
            bytes = view.slice(offset, end);
          } else {
            bytes = new Uint8Array(blob.slice(offset, end));
          }
          seq += 1;
          const mySeq = seq;
          const ackP = new Promise<void>((resolve, reject) => {
            ackWaiters.set(mySeq, { resolve, reject });
          });
          // Note: Electron 45 MessagePortMain deserializes transferred ArrayBuffers in the
          // transfer list as `evt.data === null`; send structured-cloned Uint8Array chunks instead.
          port1.postMessage({ op: 'chunk', seq: mySeq, bytes });
          await ackP;
          offset = end;
        }
        port1.postMessage({ op: 'finish' });
        return await donePromise;
      } catch (err) {
        try {
          port1.postMessage({ op: 'abort' });
        } catch {
          // ignore
        }
        port1.close();
        throw err;
      }
    },
    readChunk: (stageId, offset, length) =>
      ipcRenderer.invoke(IPC.ATTACHMENT_STAGE_READ_CHUNK, { stageId, offset, length }),
    release: (stageId) => ipcRenderer.invoke(IPC.ATTACHMENT_STAGE_RELEASE, stageId),
  },

  desktopMount: {
    getState: () => ipcRenderer.invoke(IPC.DESKTOP_MOUNT_GET),
    show: (agentId) => ipcRenderer.invoke(IPC.DESKTOP_MOUNT_SHOW, agentId),
    hide: () => ipcRenderer.invoke(IPC.DESKTOP_MOUNT_HIDE),
    setIgnoreMouse: (ignore) => ipcRenderer.invoke(IPC.DESKTOP_MOUNT_SET_IGNORE_MOUSE, Boolean(ignore)),
    move: (x, y) => ipcRenderer.invoke(IPC.DESKTOP_MOUNT_MOVE, { x, y }),
    resize: (width, height, opts) => ipcRenderer.invoke(IPC.DESKTOP_MOUNT_RESIZE, { width, height, ...(opts ?? {}) }),
    dragStart: () => ipcRenderer.invoke(IPC.DESKTOP_MOUNT_DRAG_START),
    dragMove: () => {
      ipcRenderer.send(IPC.DESKTOP_MOUNT_DRAG_MOVE);
    },
    dragEnd: (persist) => ipcRenderer.invoke(IPC.DESKTOP_MOUNT_DRAG_END, persist),
    setAgent: (agentId) => ipcRenderer.invoke(IPC.DESKTOP_MOUNT_SET_AGENT, agentId),
    onStateChanged: (cb) => addListener(desktopMountListeners, cb),
    onDismissMenu: (cb) => addListener(desktopMountDismissMenuListeners, cb),
  },

  callBar: {
    getState: () => ipcRenderer.invoke(IPC.CALL_BAR_GET),
    show: (state) => ipcRenderer.invoke(IPC.CALL_BAR_SHOW, state),
    hide: () => ipcRenderer.invoke(IPC.CALL_BAR_HIDE),
    updateState: (patch) => ipcRenderer.invoke(IPC.CALL_BAR_UPDATE_STATE, patch),
    setInteractive: (interactive) => ipcRenderer.invoke(IPC.CALL_BAR_SET_INTERACTIVE, Boolean(interactive)),
    resize: (width, height, opts) => ipcRenderer.invoke(IPC.CALL_BAR_RESIZE, { width, height, ...(opts ?? {}) }),
    dragStart: () => ipcRenderer.invoke(IPC.CALL_BAR_DRAG_START),
    dragMove: () => {
      ipcRenderer.send(IPC.CALL_BAR_DRAG_MOVE);
    },
    dragEnd: () => ipcRenderer.invoke(IPC.CALL_BAR_DRAG_END),
    sendText: (text) => ipcRenderer.invoke(IPC.CALL_BAR_SEND_TEXT, text),
    onTextInput: (cb) => addListener(callBarTextListeners, cb),
    sendAction: (action) => ipcRenderer.invoke(IPC.CALL_BAR_ACTION, action),
    onStateChanged: (cb) => addListener(callBarStateListeners, cb),
    onAction: (cb) => addListener(callBarActionListeners, cb),
  },

  voice: {
    captureScreenFrame: (params) => ipcRenderer.invoke(IPC.VOICE_CAPTURE_SCREEN_FRAME, params),
    resetVisionSession: (callId) => ipcRenderer.invoke(IPC.VOICE_RESET_VISION_SESSION, callId),
  },

  teach: {
    captureStepFrame: (params) => ipcRenderer.invoke(IPC.TEACH_CAPTURE_STEP_FRAME, params),
    resetSession: (sessionId) => ipcRenderer.invoke(IPC.TEACH_RESET_SESSION, sessionId),
    getBarState: () => ipcRenderer.invoke(IPC.TEACH_BAR_GET),
    showBar: (state) => ipcRenderer.invoke(IPC.TEACH_BAR_SHOW, state),
    updateBar: (patch) => ipcRenderer.invoke(IPC.TEACH_BAR_UPDATE, patch),
    hideBar: () => ipcRenderer.invoke(IPC.TEACH_BAR_HIDE),
    setBarInteractive: (interactive) => ipcRenderer.invoke(IPC.TEACH_BAR_SET_INTERACTIVE, Boolean(interactive)),
    dragBarStart: () => ipcRenderer.invoke(IPC.TEACH_BAR_DRAG_START),
    dragBarMove: () => {
      ipcRenderer.send(IPC.TEACH_BAR_DRAG_MOVE);
    },
    dragBarEnd: () => ipcRenderer.invoke(IPC.TEACH_BAR_DRAG_END),
    sendBarAction: (action) => ipcRenderer.invoke(IPC.TEACH_BAR_ACTION, action),
    onBarStateChanged: (cb) => addListener(teachBarStateListeners, cb),
    onBarAction: (cb) => addListener(teachBarActionListeners, cb),
    getAnnotateState: () => ipcRenderer.invoke(IPC.TEACH_ANNOTATE_GET),
    openAnnotate: (state) => ipcRenderer.invoke(IPC.TEACH_ANNOTATE_OPEN, state),
    closeAnnotate: () => ipcRenderer.invoke(IPC.TEACH_ANNOTATE_CLOSE),
    submitAnnotation: (payload) => ipcRenderer.invoke(IPC.TEACH_ANNOTATE_SUBMIT, payload),
    onAnnotateStateChanged: (cb) => addListener(teachAnnotateStateListeners, cb),
    onAnnotationSubmitted: (cb) => addListener(teachAnnotateSubmittedListeners, cb),
  },

  spotlight: {
    getPrefs: () => ipcRenderer.invoke(IPC.SPOTLIGHT_GET_PREFS),
    setPrefs: (patch) => ipcRenderer.invoke(IPC.SPOTLIGHT_SET_PREFS, patch),
    resize: (width, height) => ipcRenderer.invoke(IPC.SPOTLIGHT_RESIZE, { width, height }),
    setIgnoreMouse: (ignore) => ipcRenderer.invoke(IPC.SPOTLIGHT_SET_IGNORE_MOUSE, ignore),
    dragStart: () => ipcRenderer.invoke(IPC.SPOTLIGHT_DRAG_START),
    dragMove: () => {
      ipcRenderer.send(IPC.SPOTLIGHT_DRAG_MOVE);
    },
    dragEnd: () => ipcRenderer.invoke(IPC.SPOTLIGHT_DRAG_END),
    openWithBot: (agentId, opts) =>
      ipcRenderer.invoke(IPC.SPOTLIGHT_OPEN_WITH_BOT, { agentId, ...(opts ?? {}) }),
    onFocusAgent: (cb) => addListener(spotlightFocusAgentListeners, cb),
    onPrefsChanged: (cb) => addListener(spotlightPrefsListeners, cb),
  },

  screenPick: {
    start: (opts) => ipcRenderer.invoke(IPC.SCREEN_PICK_START, opts),
    stop: () => ipcRenderer.invoke(IPC.SCREEN_PICK_STOP),
    setBot: (bot) => ipcRenderer.invoke(IPC.SCREEN_PICK_SET_BOT, bot),
    unselect: (pickId) => ipcRenderer.invoke(IPC.SCREEN_PICK_UNSELECT, pickId),
    getState: () => ipcRenderer.invoke(IPC.SCREEN_PICK_GET_STATE),
    overlayHover: (point) => {
      ipcRenderer.send(IPC.SCREEN_PICK_OVERLAY_HOVER, point);
    },
    overlayPick: (point, opts) => ipcRenderer.invoke(IPC.SCREEN_PICK_OVERLAY_PICK, { point, ...(opts ?? {}) }),
    overlayPickArea: (rect, opts) =>
      ipcRenderer.invoke(IPC.SCREEN_PICK_OVERLAY_PICK_AREA, { rect, ...(opts ?? {}) }),
    overlayTabSwitch: (delta) => {
      ipcRenderer.send(IPC.SCREEN_PICK_OVERLAY_TAB_SWITCH, delta);
    },
    overlayCancel: () => {
      ipcRenderer.send(IPC.SCREEN_PICK_OVERLAY_CANCEL);
    },
    onStateChanged: (cb) => addListener(screenPickStateListeners, cb),
    onPicked: (cb) => addListener(screenPickPickedListeners, cb),
    onUnpicked: (cb) => addListener(screenPickUnpickedListeners, cb),
    onVoicePicked: (cb) => addListener(screenPickVoicePickedListeners, cb),
    onTabSwitch: (cb) => addListener(screenPickTabSwitchListeners, cb),
  },

  floatingApproval: {
    getState: () => ipcRenderer.invoke(IPC.FLOATING_APPROVAL_GET),
    show: (payload) => ipcRenderer.invoke(IPC.FLOATING_APPROVAL_SHOW, payload),
    hide: () => ipcRenderer.invoke(IPC.FLOATING_APPROVAL_HIDE),
    resolve: (payload) => ipcRenderer.invoke(IPC.FLOATING_APPROVAL_RESOLVE, payload),
    setIgnoreMouse: (ignore) => ipcRenderer.invoke(IPC.FLOATING_APPROVAL_SET_IGNORE_MOUSE, ignore),
    onStateChanged: (cb) => addListener(floatingApprovalStateListeners, cb),
    onResolved: (cb) => addListener(floatingApprovalResolvedListeners, cb),
  },

  cuaIndicator: {
    setIgnoreMouse: (ignore) => ipcRenderer.invoke(IPC.CUA_INDICATOR_SET_IGNORE_MOUSE, ignore),
  },

  sharedBrowser: {
    openLogin: (url) => ipcRenderer.invoke(IPC.SHARED_BROWSER_OPEN_LOGIN, url),
    extractCookies: (domains) => ipcRenderer.invoke(IPC.SHARED_BROWSER_EXTRACT_COOKIES, domains),
    clearSession: () => ipcRenderer.invoke(IPC.SHARED_BROWSER_CLEAR),
  },

  codex: {
    status: () => ipcRenderer.invoke(IPC.CODEX_STATUS),
  },

  workbench: {
    getSnapshot: () => ipcRenderer.invoke(IPC.WORKBENCH_SNAPSHOT),
    detectEngines: (force) => ipcRenderer.invoke(IPC.WORKBENCH_DETECT_ENGINES, force),
    pickProject: () => ipcRenderer.invoke(IPC.WORKBENCH_PICK_PROJECT),
    addProject: (dirPath) => ipcRenderer.invoke(IPC.WORKBENCH_ADD_PROJECT, dirPath),
    removeProject: (projectId) => ipcRenderer.invoke(IPC.WORKBENCH_REMOVE_PROJECT, projectId),
    createThread: (input) => ipcRenderer.invoke(IPC.WORKBENCH_CREATE_THREAD, input),
    deleteThread: (threadId) => ipcRenderer.invoke(IPC.WORKBENCH_DELETE_THREAD, threadId),
    sendTurn: (input) => ipcRenderer.invoke(IPC.WORKBENCH_SEND_TURN, input),
    interruptThread: (threadId) => ipcRenderer.invoke(IPC.WORKBENCH_INTERRUPT, threadId),
    resolveApproval: (approvalId, decision) =>
      ipcRenderer.invoke(IPC.WORKBENCH_RESOLVE_APPROVAL, { approvalId, decision }),
    getDiff: (threadId) => ipcRenderer.invoke(IPC.WORKBENCH_GET_DIFF, threadId),
    discardFile: (threadId, filePath) =>
      ipcRenderer.invoke(IPC.WORKBENCH_DISCARD_FILE, { threadId, filePath }),
    commit: (threadId, message) => ipcRenderer.invoke(IPC.WORKBENCH_COMMIT, { threadId, message }),
    runCommand: (threadId, command, options) =>
      ipcRenderer.invoke(IPC.WORKBENCH_RUN_COMMAND, {
        threadId,
        command,
        ...(options?.approvalId ? { approvalId: options.approvalId } : {}),
      }),
    onEvent: (cb) => addListener(workbenchEventListeners, cb),
  },

  tailcat: {
    status: () => ipcRenderer.invoke(IPC.TAILCAT_STATUS),
    setEnabled: (enabled) => ipcRenderer.invoke(IPC.TAILCAT_SET_ENABLED, enabled),
  },

  mcpBridge: {
    detectClients: () => ipcRenderer.invoke(IPC.MCP_BRIDGE_DETECT),
    installClient: (opts) => ipcRenderer.invoke(IPC.MCP_BRIDGE_INSTALL, opts),
    uninstallClient: (toolId) => ipcRenderer.invoke(IPC.MCP_BRIDGE_UNINSTALL, { toolId }),
  },

  canvas: {
    urlFor: (agentId, canvasId) => `rokbot-canvas://${encodeURIComponent(agentId)}/${encodeURIComponent(canvasId)}/index.html`,
  },
};

contextBridge.exposeInMainWorld('rokbot', bridge);
contextBridge.exposeInMainWorld('rokbotDesktop', bridge);
