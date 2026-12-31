import { CUA_LONG_RUNNING_THRESHOLD_MS } from '@/lib/cua-visibility';
import {
  DESKTOP_BRIDGE_VERSION,
  type CuaActionLogEntry,
  type CuaDriverSnapshot,
  type DesktopAccount,
  type DesktopBootSnapshot,
  type DesktopCallBarState,
  type DesktopMountState,
  type DesktopNotificationPreferences,
  type DesktopRuntimePreferences,
  type DesktopSpotlightPrefs,
  type DesktopTailcatStatus,
  type DesktopUpdateInfo,
  type DesktopUpdatePreferences,
  type LocalToolPermissionMode,
  type RokBotDesktopBridge,
  type Unsub,
} from '@/transport/desktop-bridge';
import type { DemoLang } from './demo-fixtures';
import type { DemoTransport } from './DemoTransport';

export type DemoOverlayCommand =
  | 'point-and-ask'
  | 'call-bar'
  | 'close-overlays'
  | 'settings-search'
  | 'incoming-call'
  | 'dual-brain'
  | 'teach-demo'
  | 'multi-context';

export interface DemoDesktopBridgeController {
  startDemoCuaTask: (lang?: DemoLang, agentId?: string) => CuaDriverSnapshot;
  stopDemoCuaTask: (reason?: string) => CuaDriverSnapshot;
  setLang: (lang: DemoLang) => void;
  getCuaStatus: () => CuaDriverSnapshot;
  getMountState: () => DesktopMountState;
  setMountState: (patch: Partial<DesktopMountState>) => void;
  getCallBarState: () => DesktopCallBarState;
  setCallBarState: (patch: Partial<DesktopCallBarState>) => void;
  subscribeOverlayCommand: (cb: (cmd: DemoOverlayCommand) => void) => Unsub;
  triggerOverlayCommand: (cmd: DemoOverlayCommand) => void;
  dispose: () => void;
}

const DEMO_VERSION = '0.3.0';

function buildSyntheticPreviewSvg(step: number, total: number, isEn: boolean): string {
  const pct = Math.round((step / total) * 100);
  const title = isEn ? 'boxd Virtual Display' : 'boxd 沙箱桌面预览';
  const stepLabel = isEn
    ? `Step ${step}/${total} · Verifying deploy pipeline`
    : `步骤 ${step}/${total} · 校验发布流水线`;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="320" height="200" viewBox="0 0 320 200">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#0f172a"/>
      <stop offset="100%" stop-color="#1e293b"/>
    </linearGradient>
  </defs>
  <rect width="320" height="200" rx="14" fill="url(#bg)"/>
  <rect x="14" y="14" width="292" height="26" rx="8" fill="#1e293b" stroke="#334155"/>
  <circle cx="28" cy="27" r="4" fill="#ef4444"/>
  <circle cx="42" cy="27" r="4" fill="#f59e0b"/>
  <circle cx="56" cy="27" r="4" fill="#10b981"/>
  <text x="74" y="31" font-family="system-ui,sans-serif" font-size="11" fill="#cbd5e1" font-weight="600">${title}</text>
  <rect x="14" y="52" width="90" height="134" rx="10" fill="#172033" stroke="#334155"/>
  <rect x="26" y="68" width="64" height="10" rx="5" fill="#334155"/>
  <rect x="26" y="88" width="52" height="8" rx="4" fill="#0a84ff" opacity="0.85"/>
  <rect x="26" y="106" width="58" height="8" rx="4" fill="#334155"/>
  <rect x="26" y="124" width="46" height="8" rx="4" fill="#334155"/>
  <rect x="116" y="52" width="190" height="72" rx="10" fill="#172033" stroke="#334155"/>
  <rect x="130" y="70" width="90" height="10" rx="5" fill="#e2e8f0" opacity="0.8"/>
  <rect x="130" y="92" width="162" height="10" rx="5" fill="#0f172a"/>
  <rect x="130" y="92" width="${Math.max(16, Math.round((162 * pct) / 100))}" height="10" rx="5" fill="#0a84ff"/>
  <rect x="116" y="136" width="190" height="50" rx="10" fill="#0f172a" stroke="#334155"/>
  <circle cx="136" cy="161" r="6" fill="#10b981"/>
  <text x="150" y="165" font-family="system-ui,sans-serif" font-size="11" fill="#e2e8f0">${stepLabel}</text>
  <rect x="${126 + step * 30}" y="${76 + (step % 2) * 28}" width="44" height="24" rx="6" fill="none" stroke="#38bdf8" stroke-width="2"/>
</svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

function makeNoopUnsub(): Unsub {
  return () => {
    // no-op
  };
}

/**
 * Installs a browser-safe mock `window.rokbotDesktop` / `window.rokbot` bridge
 * strictly for the desktop website demo iframe.
 *
 * Uses `platform: 'linux'` deliberately so macOS traffic-light padding and
 * Windows titleBarOverlay offsets stay disabled inside the web frame.
 */
export function installDemoDesktopBridge(
  transport: DemoTransport,
  opts: { lang: DemoLang },
): DemoDesktopBridgeController {
  let lang: DemoLang = opts.lang;
  let cuaStepTimer: ReturnType<typeof setInterval> | null = null;
  let localToolPermission: LocalToolPermissionMode = 'ask';

  const demoAccount: DesktopAccount = {
    id: 'demo-account',
    gatewayUrl: 'https://demo.rokbot.local',
    deviceId: 'demo-device',
    clientDeviceId: 'demo-client',
    label: 'Alex',
    user: {
      id: 'u-demo',
      username: 'alex',
      displayName: 'Alex',
      role: 'admin',
    },
    adminTrusted: true,
    active: true,
    pairedAt: Date.now() - 86_400_000,
  };

  let runtimePrefs: DesktopRuntimePreferences = {
    spellCheckEnabled: true,
    hardwareAccelerationEnabled: true,
    cuaIndicatorEnabled: true,
    tailcatEnabled: true,
    openAtLogin: false,
    language: lang,
  };

  let notifyPrefs: DesktopNotificationPreferences = {
    enabled: true,
    playSound: false,
    sound: 'ping-1-open-blip',
    frequency: 'task-complete',
    showBadge: true,
  };

  let updatePrefs: DesktopUpdatePreferences = {
    track: 'stable',
    autoUpdateWhenIdle: true,
  };

  const idleUpdateState: DesktopUpdateInfo = {
    available: false,
    currentVersion: DEMO_VERSION,
    latestVersion: DEMO_VERSION,
    track: 'stable',
    status: 'idle',
  };

  let spotlightPrefs: DesktopSpotlightPrefs = {
    shortcut: 'Alt+Space',
    cursorFollow: true,
    autoPickOnShortcut: true,
    autoPickOnFloatingButton: true,
    holdPickKey: 'Alt',
    waylandPortalStatus: 'not_wayland',
    registered: true,
  };

  let tailcatStatus: DesktopTailcatStatus = {
    enabled: true,
    available: true,
    state: 'running',
    localUrl: 'https://demo.rokbot.local',
    link: 'https://demo.rokbot.local',
  };

  let mountState: DesktopMountState = {
    visible: true,
    agentId: 'nova',
  };

  let callBarState: DesktopCallBarState = {
    visible: false,
    agentId: 'echo',
    agentName: 'Echo',
    phase: 'idle',
    activity: 'quiet',
    screenVisionEnabled: true,
    muted: false,
    elapsedSec: 0,
    transcript: [],
  };

  const cuaActionLog: CuaActionLogEntry[] = [
    {
      id: 'cua-log-1',
      action: 'screenshot',
      timestampMs: Date.now() - 180_000,
      ok: true,
      durationMs: 112,
      summary: 'Captured boxd-ubuntu-24.04 display (1280×720)',
    },
    {
      id: 'cua-log-2',
      action: 'click',
      timestampMs: Date.now() - 140_000,
      ok: true,
      durationMs: 68,
      summary: 'Focused Release Pipeline dashboard tab',
    },
    {
      id: 'cua-log-3',
      action: 'ui-tree',
      timestampMs: Date.now() - 95_000,
      ok: true,
      durationMs: 94,
      summary: 'Inspected 48 accessible controls for health verification',
    },
  ];

  let cuaStatus: CuaDriverSnapshot = {
    pluginId: 'cua-driver',
    enabled: true,
    available: true,
    running: false,
    emergencyStopped: false,
    platform: 'linux',
    machineId: 'boxd-ubuntu-24.04',
    version: '0.3.0',
    mode: 'native',
    engine: 'boxd-wayland',
    capabilities: ['screenshot', 'click', 'type', 'scroll', 'ui-tree'],
    permissions: {
      accessibility: 'granted',
      screenRecording: 'granted',
      canPrompt: false,
    },
    displays: [
      {
        id: 'disp-1',
        name: 'boxd Virtual Display',
        width: 1280,
        height: 720,
        scaleFactor: 2,
        x: 0,
        y: 0,
        isPrimary: true,
      },
    ],
    actionLogCount: cuaActionLog.length,
    updatedAtMs: Date.now(),
  };

  let cuaEmergencyStopShortcut = 'CmdOrCtrl+Shift+.';
  const cuaListeners = new Set<(snap: CuaDriverSnapshot) => void>();
  const cuaShortcutListeners = new Set<(state: { shortcut: string; registered?: boolean; error?: string }) => void>();
  const spotlightPrefsListeners = new Set<(prefs: DesktopSpotlightPrefs) => void>();
  const mountListeners = new Set<(state: DesktopMountState) => void>();
  const callBarListeners = new Set<(state: DesktopCallBarState) => void>();
  const callBarActionListeners = new Set<
    (action: 'hangup' | 'toggle-mute' | 'focus-chat' | 'toggle-vision') => void
  >();
  const notifyListeners = new Set<(prefs: DesktopNotificationPreferences) => void>();
  const runtimePrefsListeners = new Set<(prefs: DesktopRuntimePreferences) => void>();
  const overlayCommandListeners = new Set<(cmd: DemoOverlayCommand) => void>();

  const emitCua = () => {
    cuaStatus = { ...cuaStatus, updatedAtMs: Date.now() };
    const snap = {
      ...cuaStatus,
      activeTask: cuaStatus.activeTask ? { ...cuaStatus.activeTask } : undefined,
      activeTasks: cuaStatus.activeTasks ? cuaStatus.activeTasks.map((t) => ({ ...t })) : undefined,
    };
    for (const cb of cuaListeners) {
      try {
        cb(snap);
      } catch {
        // ignore listener errors
      }
    }
  };

  const emitMount = () => {
    const snap = { ...mountState };
    for (const cb of mountListeners) {
      try {
        cb(snap);
      } catch {
        // ignore
      }
    }
  };

  const emitCallBar = () => {
    const snap = { ...callBarState };
    for (const cb of callBarListeners) {
      try {
        cb(snap);
      } catch {
        // ignore
      }
    }
  };

  const triggerOverlayCommand = (cmd: DemoOverlayCommand) => {
    for (const cb of overlayCommandListeners) {
      try {
        cb(cmd);
      } catch {
        // ignore
      }
    }
  };

  const clearCuaTimer = () => {
    if (cuaStepTimer !== null) {
      clearInterval(cuaStepTimer);
      cuaStepTimer = null;
    }
  };

  const stepSummary = (step: number, currentLang: DemoLang): string => {
    const isEn = currentLang === 'en';
    const zh = [
      '正在操作桌面 · 打开 boxd 发布流水线看板',
      '正在操作桌面 · 校验容器健康与端口转发状态',
      '正在操作桌面 · 核对 R2 增量更新通道校验和',
      '正在操作桌面 · 等待人工审批重建指令',
    ];
    const en = [
      'Controlling desktop · Opening boxd release dashboard',
      'Controlling desktop · Verifying container health & ports',
      'Controlling desktop · Checking R2 delta update checksums',
      'Controlling desktop · Holding for approval before rebuild',
    ];
    const arr = isEn ? en : zh;
    return arr[(Math.max(1, step) - 1) % arr.length]!;
  };

  const startDemoCuaTask = (overrideLang?: DemoLang, agentId = 'atlas'): CuaDriverSnapshot => {
    if (overrideLang) lang = overrideLang;
    clearCuaTimer();
    const totalSteps = 4;
    let stepIndex = 1;
    const startedAtMs = Date.now() - CUA_LONG_RUNNING_THRESHOLD_MS;
    const initialTask = {
      action: 'boxd.gui_verify',
      summary: stepSummary(stepIndex, lang),
      startedAtMs,
      stepIndex,
      totalSteps,
      previewDataUrl: buildSyntheticPreviewSvg(stepIndex, totalSteps, lang === 'en'),
      agentId,
      conversationAgentId: agentId,
    };
    cuaStatus = {
      ...cuaStatus,
      enabled: true,
      available: true,
      running: true,
      emergencyStopped: false,
      activeTask: initialTask,
      activeTasks: [initialTask],
    };
    emitCua();

    cuaStepTimer = setInterval(() => {
      if (!cuaStatus.running) {
        clearCuaTimer();
        return;
      }
      stepIndex = stepIndex >= totalSteps ? 1 : stepIndex + 1;
      const nextTask = {
        action: 'boxd.gui_verify',
        summary: stepSummary(stepIndex, lang),
        startedAtMs,
        stepIndex,
        totalSteps,
        previewDataUrl: buildSyntheticPreviewSvg(stepIndex, totalSteps, lang === 'en'),
        agentId,
        conversationAgentId: agentId,
      };
      cuaStatus = {
        ...cuaStatus,
        activeTask: nextTask,
        activeTasks: [nextTask],
      };
      emitCua();
    }, 2400);

    return { ...cuaStatus };
  };

  const stopDemoCuaTask = (_reason?: string): CuaDriverSnapshot => {
    clearCuaTimer();
    cuaStatus = {
      ...cuaStatus,
      running: false,
      emergencyStopped: true,
      activeTask: undefined,
      activeTasks: undefined,
    };
    emitCua();
    return { ...cuaStatus };
  };

  const bootSnapshot: DesktopBootSnapshot = {
    windowState: {
      isMaximized: false,
      isFullscreen: false,
      isFocused: true,
      platform: 'linux',
    },
    appVersion: DEMO_VERSION,
    platform: 'linux',
    updateState: idleUpdateState,
    preferences: {
      runtime: runtimePrefs,
      notifications: notifyPrefs,
      update: updatePrefs,
      openAtLogin: false,
    },
    activeAccountId: demoAccount.id,
    windowRole: 'main',
  };

  const bridge: RokBotDesktopBridge = {
    version: DESKTOP_BRIDGE_VERSION,
    platform: 'linux',
    bootSnapshot,

    app: {
      info: async () => ({
        version: DEMO_VERSION,
        platform: 'linux',
        arch: 'arm64',
        locale: lang,
      }),
      checkForUpdates: async () => ({ ...idleUpdateState }),
      downloadUpdate: async () => ({ ...idleUpdateState }),
      getUpdateState: async () => ({ ...idleUpdateState }),
      onUpdateStateChanged: makeNoopUnsub,
      installUpdate: async () => undefined,
      getUpdatePreferences: async () => ({ ...updatePrefs }),
      setUpdatePreferences: async (patch) => {
        updatePrefs = { ...updatePrefs, ...patch };
        return { ...updatePrefs };
      },
      dismissUpdateRestart: async () => undefined,
      quitAndInstallUpdate: async () => undefined,
      getRuntimePreferences: async () => ({ ...runtimePrefs }),
      onRuntimePreferencesChanged: (cb) => {
        runtimePrefsListeners.add(cb);
        return () => {
          runtimePrefsListeners.delete(cb);
        };
      },
      setSpellCheckEnabled: async (enabled) => {
        runtimePrefs = { ...runtimePrefs, spellCheckEnabled: enabled };
        return { ...runtimePrefs };
      },
      setHardwareAccelerationEnabled: async (enabled) => {
        runtimePrefs = { ...runtimePrefs, hardwareAccelerationEnabled: enabled };
        return { ...runtimePrefs };
      },
      setCuaIndicatorEnabled: async (enabled) => {
        runtimePrefs = { ...runtimePrefs, cuaIndicatorEnabled: enabled };
        const snap = { ...runtimePrefs };
        for (const cb of runtimePrefsListeners) {
          try {
            cb(snap);
          } catch {
            // ignore listener errors
          }
        }
        return snap;
      },
      getOpenAtLogin: async () => Boolean(runtimePrefs.openAtLogin),
      setOpenAtLogin: async (enabled) => {
        runtimePrefs = { ...runtimePrefs, openAtLogin: enabled };
        return enabled;
      },
      setLanguage: async (nextLang) => {
        lang = /^en/i.test(nextLang) ? 'en' : 'zh-CN';
        runtimePrefs = { ...runtimePrefs, language: lang };
        return lang;
      },
      openExternal: async (url) => {
        if (typeof window !== 'undefined' && /^https?:\/\//i.test(url)) {
          window.open(url, '_blank', 'noopener,noreferrer');
        }
      },
    },

    updater: {
      check: async () => ({ ...idleUpdateState }),
      download: async () => ({ ...idleUpdateState }),
      install: async () => undefined,
      getState: async () => ({ ...idleUpdateState }),
      getPreferences: async () => ({ ...updatePrefs }),
      setPreferences: async (patch) => {
        updatePrefs = { ...updatePrefs, ...patch };
        return { ...updatePrefs };
      },
      setChannel: async (track) => {
        updatePrefs = { ...updatePrefs, track };
        return { ...updatePrefs };
      },
      setAutoCheck: async (autoUpdateWhenIdle) => {
        updatePrefs = { ...updatePrefs, autoUpdateWhenIdle };
        return { ...updatePrefs };
      },
      dismissRestart: async () => undefined,
      quitAndInstall: async () => undefined,
      onStateChanged: makeNoopUnsub,
    },

    accounts: {
      list: async () => [{ ...demoAccount }],
      active: async () => ({ ...demoAccount }),
      pair: async () => ({ ...demoAccount }),
      switchTo: async () => ({ ...demoAccount }),
      remove: async () => undefined,
      onChanged: makeNoopUnsub,
    },

    host: {
      request: async (req) => {
        const res = await transport.request({
          method: req.method,
          path: req.path,
          body: req.body,
          headers: req.headers,
        });
        return {
          status: res.status,
          headers: res.headers,
          body: res.data,
          bodyEncoding: typeof res.data === 'string' ? 'text' : 'json',
        };
      },
      rpc: (method, args) => transport.rpc(method, args),
      events: () => makeNoopUnsub(),
      onConnection: makeNoopUnsub,
      assetUrl: (p) => transport.assetUrl(p),
      resolveVncUrl: (p) => transport.resolveVncUrl(p),
      resolvePluginUiUrl: (p) => transport.resolvePluginUiUrl(p),
      onAuthInvalid: makeNoopUnsub,
    },

    notify: {
      show: async () => undefined,
      playSound: async () => undefined,
      setBadge: async () => undefined,
      getPreferences: async () => ({ ...notifyPrefs }),
      setPreferences: async (patch) => {
        notifyPrefs = { ...notifyPrefs, ...patch };
        for (const cb of notifyListeners) cb({ ...notifyPrefs });
        return { ...notifyPrefs };
      },
      onPreferencesChanged: (cb) => {
        notifyListeners.add(cb);
        return () => notifyListeners.delete(cb);
      },
      getPermission: async () => 'granted',
      requestPermission: async () => 'granted',
    },

    window: {
      minimize: () => undefined,
      toggleMaximize: () => undefined,
      close: () => undefined,
      getState: async () => ({ ...bootSnapshot.windowState }),
      onWindowStateChanged: makeNoopUnsub,
      onFocus: makeNoopUnsub,
      setThemeSource: () => undefined,
      setTitleBarOverlayTone: () => undefined,
      setViewingAgent: () => undefined,
      toggleSpotlight: async () => {
        triggerOverlayCommand('point-and-ask');
        return true;
      },
      hideSpotlight: async () => {
        triggerOverlayCommand('close-overlays');
        return true;
      },
    },

    navigation: {
      onDeepLink: makeNoopUnsub,
      consumePendingDeepLink: async () => null,
      onMenuCommand: makeNoopUnsub,
    },

    files: {
      save: async ({ defaultName, dataBase64 }) => {
        try {
          const bin = atob(dataBase64);
          const bytes = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
          return transport.saveFile(defaultName, bytes);
        } catch {
          return defaultName;
        }
      },
      onDownloadEvent: makeNoopUnsub,
    },

    exec: {
      run: async ({ command }) => ({
        exitCode: 0,
        stdout: `[demo] ok: ${command}`,
        stderr: '',
        timedOut: false,
        truncated: false,
      }),
      getLocalToolPermission: async () => localToolPermission,
      setLocalToolPermission: async (mode) => {
        localToolPermission = mode;
        return mode;
      },
      listStandingGrants: async () => [],
      clearLocalToolApprovals: async () => ({ clearedApprovals: 0, clearedGrants: 0 }),
    },

    plugins: {
      list: async () => [],
      callTool: async () => ({ ok: true }),
      runAction: async () => ({ ok: true }),
    },

    cua: {
      status: async () => ({ ...cuaStatus }),
      setEnabled: async (enabled) => {
        cuaStatus = { ...cuaStatus, enabled, ...(enabled ? {} : { running: false, activeTask: undefined }) };
        if (!enabled) clearCuaTimer();
        emitCua();
        return { ...cuaStatus };
      },
      displays: async () => [...cuaStatus.displays],
      permissions: async () => ({ ...cuaStatus.permissions }),
      openPermissionSettings: async () => true,
      execute: async (action) => ({ ok: true, action, demo: true }),
      screenshot: async () => ({
        ok: true,
        dataUrl: buildSyntheticPreviewSvg(1, 4, lang === 'en'),
      }),
      uiTree: async () => ({ ok: true, nodes: [] }),
      actionLog: async () => [...cuaActionLog],
      emergencyStop: async (reason) => stopDemoCuaTask(reason),
      resetEmergencyStop: async () => {
        cuaStatus = { ...cuaStatus, emergencyStopped: false };
        emitCua();
        return { ...cuaStatus };
      },
      onStatusChanged: (cb) => {
        cuaListeners.add(cb);
        return () => cuaListeners.delete(cb);
      },
      getEmergencyStopShortcut: async () => ({
        shortcut: cuaEmergencyStopShortcut,
        registered: Boolean(cuaEmergencyStopShortcut),
      }),
      setEmergencyStopShortcut: async (shortcut) => {
        const clean = shortcut.trim();
        if (clean && spotlightPrefs.shortcut && clean === spotlightPrefs.shortcut) {
          return {
            shortcut: cuaEmergencyStopShortcut,
            registered: Boolean(cuaEmergencyStopShortcut),
            error: `Shortcut ${clean} conflicts with Quick Ask shortcut`,
          };
        }
        cuaEmergencyStopShortcut = clean;
        const st = { shortcut: clean, registered: Boolean(clean) };
        for (const cb of cuaShortcutListeners) cb(st);
        return st;
      },
      onEmergencyStopShortcutChanged: (cb) => {
        cuaShortcutListeners.add(cb);
        return () => cuaShortcutListeners.delete(cb);
      },
    },

    desktopMount: {
      getState: async () => ({ ...mountState }),
      show: async (agentId) => {
        mountState = { ...mountState, visible: true, ...(agentId ? { agentId } : {}) };
        emitMount();
        return { ...mountState };
      },
      hide: async () => {
        mountState = { ...mountState, visible: false };
        emitMount();
        return { ...mountState };
      },
      setIgnoreMouse: async () => undefined,
      move: async (x, y) => {
        mountState = { ...mountState, x, y };
      },
      resize: async () => undefined,
      dragStart: async () => undefined,
      dragMove: () => undefined,
      dragEnd: async () => undefined,
      setAgent: async (agentId) => {
        mountState = { ...mountState, agentId };
        emitMount();
        return { ...mountState };
      },
      onStateChanged: (cb) => {
        mountListeners.add(cb);
        return () => mountListeners.delete(cb);
      },
    },

    callBar: {
      getState: async () => ({ ...callBarState }),
      show: async (state) => {
        const wasVisible = callBarState.visible;
        const nextShowSeq = wasVisible ? (callBarState.showSeq ?? 1) : (callBarState.showSeq ?? 0) + 1;
        const base: DesktopCallBarState = wasVisible
          ? callBarState
          : {
              ...callBarState,
              phase: 'connecting',
              activity: 'quiet',
              elapsedSec: 0,
              caption: undefined,
              transcript: undefined,
              streamingText: undefined,
            };
        callBarState = { ...base, ...state, visible: true, showSeq: nextShowSeq };
        emitCallBar();
        triggerOverlayCommand('call-bar');
        return { ...callBarState };
      },
      hide: async () => {
        callBarState = {
          ...callBarState,
          visible: false,
          phase: 'ended',
          activity: 'quiet',
          elapsedSec: 0,
          caption: undefined,
          transcript: undefined,
          streamingText: undefined,
        };
        emitCallBar();
        return { ...callBarState };
      },
      updateState: async (patch) => {
        callBarState = { ...callBarState, ...patch };
        emitCallBar();
        return { ...callBarState };
      },
      setInteractive: async () => undefined,
      sendAction: async (action) => {
        if (action === 'hangup') {
          callBarState = { ...callBarState, visible: false, phase: 'ended' };
          emitCallBar();
        } else if (action === 'toggle-mute') {
          callBarState = { ...callBarState, muted: !callBarState.muted };
          emitCallBar();
        } else if (action === 'toggle-vision') {
          callBarState = { ...callBarState, screenVisionEnabled: !callBarState.screenVisionEnabled };
          emitCallBar();
        }
        for (const cb of callBarActionListeners) cb(action);
      },
      onStateChanged: (cb) => {
        callBarListeners.add(cb);
        return () => callBarListeners.delete(cb);
      },
      onAction: (cb) => {
        callBarActionListeners.add(cb);
        return () => callBarActionListeners.delete(cb);
      },
    },

    spotlight: {
      getPrefs: async () => ({ ...spotlightPrefs }),
      setPrefs: async (patch) => {
        if (
          typeof patch.shortcut === 'string' &&
          patch.shortcut.trim() &&
          cuaEmergencyStopShortcut &&
          patch.shortcut.trim() === cuaEmergencyStopShortcut
        ) {
          return {
            ...spotlightPrefs,
            registered: Boolean(spotlightPrefs.shortcut),
            error: `Shortcut ${patch.shortcut.trim()} conflicts with CUA emergency stop shortcut`,
          };
        }
        spotlightPrefs = {
          ...spotlightPrefs,
          ...patch,
          ...(typeof patch.shortcut === 'string' ? { shortcut: patch.shortcut.trim(), registered: Boolean(patch.shortcut.trim()) } : {}),
        };
        for (const cb of spotlightPrefsListeners) cb({ ...spotlightPrefs });
        return { ...spotlightPrefs };
      },
      openWithBot: async () => {
        triggerOverlayCommand('point-and-ask');
        return true;
      },
      onPrefsChanged: (cb) => {
        spotlightPrefsListeners.add(cb);
        return () => spotlightPrefsListeners.delete(cb);
      },
    },

    sharedBrowser: {
      openLogin: async (url) => ({ ok: true, url }),
      extractCookies: async (domains) => {
        const domain = domains[0] || 'demo.rokbot.local';
        return {
          ok: true,
          cookies: [
            {
              name: 'demo_session',
              value: 'rk_demo_session_9f2a',
              domain,
              path: '/',
              secure: true,
              httpOnly: true,
              sameSite: 'Lax',
            },
            {
              name: 'csrf_token',
              value: 'rk_csrf_4c8e1d',
              domain,
              path: '/',
              secure: true,
              httpOnly: false,
              sameSite: 'Lax',
            },
          ],
        };
      },
      clearSession: async () => true,
    },

    tailcat: {
      status: async () => ({ ...tailcatStatus }),
      setEnabled: async (enabled) => {
        tailcatStatus = {
          ...tailcatStatus,
          enabled,
          state: enabled ? 'running' : 'disabled',
        };
        return { ...tailcatStatus };
      },
    },

    codex: {
      status: async () => ({ available: true, version: 'demo' }),
    },

    canvas: {
      urlFor: (_agentId, canvasId) => `canvas://${canvasId}`,
    },
  };

  if (typeof window !== 'undefined') {
    window.rokbotDesktop = bridge;
    window.rokbot = bridge;
  }

  return {
    startDemoCuaTask,
    stopDemoCuaTask,
    setLang: (nextLang: DemoLang) => {
      lang = nextLang;
      runtimePrefs = { ...runtimePrefs, language: nextLang };
      if (cuaStatus.running && cuaStatus.activeTask) {
        const step = cuaStatus.activeTask.stepIndex ?? 1;
        const total = cuaStatus.activeTask.totalSteps ?? 4;
        const nextTask = {
          ...cuaStatus.activeTask,
          summary: stepSummary(step, lang),
          previewDataUrl: buildSyntheticPreviewSvg(step, total, lang === 'en'),
        };
        cuaStatus = {
          ...cuaStatus,
          activeTask: nextTask,
          activeTasks: [nextTask],
        };
        emitCua();
      }
    },
    getCuaStatus: () => ({ ...cuaStatus }),
    getMountState: () => ({ ...mountState }),
    setMountState: (patch) => {
      mountState = { ...mountState, ...patch };
      emitMount();
    },
    getCallBarState: () => ({ ...callBarState }),
    setCallBarState: (patch) => {
      callBarState = { ...callBarState, ...patch };
      emitCallBar();
    },
    subscribeOverlayCommand: (cb) => {
      overlayCommandListeners.add(cb);
      return () => overlayCommandListeners.delete(cb);
    },
    triggerOverlayCommand,
    dispose: () => {
      clearCuaTimer();
      cuaListeners.clear();
      mountListeners.clear();
      callBarListeners.clear();
      callBarActionListeners.clear();
      notifyListeners.clear();
      overlayCommandListeners.clear();
      if (typeof window !== 'undefined') {
        if (window.rokbotDesktop === bridge) delete window.rokbotDesktop;
        if (window.rokbot === bridge) delete window.rokbot;
      }
    },
  };
}
