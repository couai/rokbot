import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { strToU8, zipSync } from 'fflate';
import type { AgentSummary } from '@rokbot/protocol';
import { useChatStore } from '@/stores/chat-store';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import { api, resetTransportForTesting, TransportError } from '@/transport';
import {
  DESKTOP_BRIDGE_VERSION,
  getBootSnapshot,
  getDesktopBridge,
  getDroppedFilePath,
  type RokBotDesktopBridge,
} from '@/transport/desktop-bridge';
import { OnboardingTour } from '@/components/common/OnboardingTour';
import { Sidebar } from '@/components/workspace/Sidebar';
import { ShortcutsDialog } from '@/components/workspace/ShortcutsDialog';
import { TraysDrawer } from '@/components/workspace/TraysDrawer';
import { TasksThreadsHubModal } from '@/components/workspace/TasksThreadsHubModal';
import { TemplatesModal } from '@/components/workspace/TemplatesModal';
import { PopoutChatShell } from '@/components/workspace/PopoutChatShell';
import { SpotlightShell } from '@/components/workspace/SpotlightShell';
import { StageViewerPane } from '@/components/stage/StageViewers';
import { SkillsPanel } from '@/components/detail/SkillsPanel';
import { ComputerSubTab, LibrarySubTab, RoutinesSubTab } from '@/components/detail/BotDetailSubTabs';
import {
  AccountSettingsPanel,
  NotificationsSettingsPanel,
} from '@/components/settings/SettingsPanelsA';
import {
  AutoReviewSettingsPanel,
  DiagnosticsSettingsPanel,
  UpdatesAboutSettingsPanel,
} from '@/components/settings/SettingsPanelsB';
import { VaultSecretsPanel } from '@/components/settings/VaultSecretsPanel';
import { ConnectorsModal } from '@/components/workspace/ConnectorsModal';
import { VoiceCallOverlay } from '@/components/chat/VoiceCallOverlay';
import { RichDomainCard } from '@/components/chat/cards/RichDomainCard';
import { TranscriptEntryCard } from '@/components/chat/TranscriptEntryCard';

function makeAgent(overrides: Partial<AgentSummary> & { id: string; name: string }): AgentSummary {
  return {
    subtitle: 'Helper Bot',
    isGroup: false,
    memberIds: [],
    isRunning: false,
    hasUnread: false,
    unreadCount: 0,
    notifyOnUpdatesEnabled: true,
    isHiddenFromSidebar: false,
    lastActivityAt: Date.now(),
    lastMessagePreview: 'Ready',
    ...overrides,
  } as AgentSummary;
}

function makeMockDesktopBridge(overrides: Partial<RokBotDesktopBridge> = {}): RokBotDesktopBridge {
  return {
    version: DESKTOP_BRIDGE_VERSION,
    platform: 'darwin',
    bootSnapshot: {
      windowState: { isMaximized: false, isFullscreen: false, isFocused: true, platform: 'darwin' },
      appVersion: '1.11.1',
      platform: 'darwin',
      updateState: { available: true, currentVersion: '1.11.1', latestVersion: '1.12.0', status: 'available' },
      preferences: {
        runtime: { spellCheckEnabled: true, hardwareAccelerationEnabled: true, openAtLogin: false },
        notifications: { enabled: true, playSound: true, sound: 'ping-1-open-blip', frequency: 'every-reply' },
        update: { track: 'stable', autoUpdateWhenIdle: true },
        openAtLogin: false,
      },
      windowRole: 'main',
    },
    app: {
      info: vi.fn(async () => ({ version: '1.11.1', platform: 'darwin', arch: 'arm64', locale: 'zh-CN' })),
      checkForUpdates: vi.fn(async () => ({ available: true, currentVersion: '1.11.1', latestVersion: '1.12.0', status: 'available' as const })),
      getRuntimePreferences: vi.fn(async () => ({ spellCheckEnabled: true, hardwareAccelerationEnabled: true, openAtLogin: false })),
      setSpellCheckEnabled: vi.fn(async (enabled: boolean) => ({ spellCheckEnabled: enabled, hardwareAccelerationEnabled: true })),
      setHardwareAccelerationEnabled: vi.fn(async (enabled: boolean) => ({
        spellCheckEnabled: true,
        hardwareAccelerationEnabled: enabled,
        restartRequired: true,
      })),
      getOpenAtLogin: vi.fn(async () => false),
      setOpenAtLogin: vi.fn(async (enabled: boolean) => enabled),
      relaunchDesktop: vi.fn(async () => undefined),
      openHostAdmin: vi.fn(async () => true),
      openExternal: vi.fn(async () => undefined),
    },
    updater: {
      check: vi.fn(async () => ({ available: true, currentVersion: '1.11.1', latestVersion: '1.12.0', status: 'available' as const })),
      download: vi.fn(async () => ({ available: true, currentVersion: '1.11.1', latestVersion: '1.12.0', status: 'downloaded' as const })),
      install: vi.fn(async () => undefined),
      getState: vi.fn(async () => ({ available: true, currentVersion: '1.11.1', latestVersion: '1.12.0', status: 'available' as const })),
      getPreferences: vi.fn(async () => ({ track: 'stable' as const, autoUpdateWhenIdle: true })),
      setPreferences: vi.fn(async (p) => ({ track: p.track ?? 'stable', autoUpdateWhenIdle: p.autoUpdateWhenIdle ?? true })),
      setChannel: vi.fn(async (track) => ({ track, autoUpdateWhenIdle: true })),
      setAutoCheck: vi.fn(async (autoUpdateWhenIdle) => ({ track: 'stable' as const, autoUpdateWhenIdle })),
      dismissRestart: vi.fn(async () => undefined),
      quitAndInstall: vi.fn(async () => undefined),
      onStateChanged: vi.fn(() => () => undefined),
    },
    accounts: {
      list: vi.fn(async () => []),
      active: vi.fn(async () => null),
      pair: vi.fn(),
      switchTo: vi.fn(),
      remove: vi.fn(),
      onChanged: vi.fn(() => () => undefined),
    },
    host: {
      request: vi.fn(),
      abort: vi.fn(async () => true),
      runNetworkDiagnostics: vi.fn(async () => ({
        ok: true,
        timestampMs: Date.now(),
        gatewayUrl: 'http://127.0.0.1:18990',
        categories: {
          api: { ok: true, status: 200, latencyMs: 12, detail: 'REST 200 OK' },
          sse: { ok: true, latencyMs: 15, detail: 'SSE stream open' },
          voiceWs: { ok: true, latencyMs: 22, detail: 'Realtime WS ok' },
          latency: { ok: true, latencyMs: 14, detail: '14ms avg (direct)', samplesMs: [12, 14, 16], minMs: 12, avgMs: 14, maxMs: 16, jitterMs: 2, route: 'direct' as const },
        },
      })),
      rpc: vi.fn(),
      events: vi.fn(() => () => undefined),
      onConnection: vi.fn(() => () => undefined),
      assetUrl: (p) => p,
    },
    notify: {
      show: vi.fn(async () => undefined),
      playSound: vi.fn(async () => undefined),
      setBadge: vi.fn(async () => undefined),
      getPreferences: vi.fn(async () => ({ enabled: true, playSound: true, sound: 'ping-1-open-blip' as const, frequency: 'every-reply' as const })),
      setPreferences: vi.fn(async (p) => ({ enabled: p.enabled ?? true, playSound: p.playSound ?? true, sound: p.sound ?? 'ping-1-open-blip', frequency: p.frequency ?? 'every-reply' })),
      getPermission: vi.fn(async () => 'default' as const),
      requestPermission: vi.fn(async () => 'granted' as const),
      openSettings: vi.fn(async () => true),
    },
    window: {
      minimize: vi.fn(),
      toggleMaximize: vi.fn(),
      close: vi.fn(),
      onFocus: vi.fn(() => () => undefined),
      openPopout: vi.fn(async () => true),
      toggleSpotlight: vi.fn(async () => true),
      hideSpotlight: vi.fn(async () => true),
      setTitleBarOverlayTone: vi.fn(),
    },
    navigation: {
      onDeepLink: vi.fn(() => () => undefined),
      onMenuCommand: vi.fn(() => () => undefined),
      onSwipe: vi.fn(() => () => undefined),
      onAppCommand: vi.fn(() => () => undefined),
    },
    power: {
      onResume: vi.fn(() => () => undefined),
    },
    files: {
      save: vi.fn(async () => null),
      getPathForFile: vi.fn((f: File) => `/Users/test/${f.name}`),
    },
    openHostAdmin: vi.fn(async () => true),
    exec: {
      run: vi.fn(),
      listStandingGrants: vi.fn(async () => [
        { id: 'grant-1', tool: 'shell_exec', scope: 'git status', createdAtMs: Date.now(), expiresAtMs: Date.now() + 60000 },
      ]),
      clearLocalToolApprovals: vi.fn(async () => ({ clearedApprovals: 1, clearedGrants: 1 })),
    },
    plugins: { list: vi.fn(async () => []), callTool: vi.fn(), runAction: vi.fn() },
    codex: { status: vi.fn(async () => ({ available: false })) },
    canvas: { urlFor: (a, c) => `rokbot-canvas://${a}/${c}` },
    ...overrides,
  };
}

function makeFakeDocxBase64(paragraphs: string[]): string {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
    <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:body>
        ${paragraphs.map((p) => `<w:p><w:r><w:t>${p}</w:t></w:r></w:p>`).join('')}
      </w:body>
    </w:document>`;
  const zipped = zipSync({ 'word/document.xml': strToU8(xml) });
  let bin = '';
  for (let i = 0; i < zipped.length; i++) bin += String.fromCharCode(zipped[i]!);
  return btoa(bin);
}

function makeFakeXlsxBase64(rows: string[][]): string {
  const strings: string[] = [];
  const rowXml = rows
    .map((cells, rIdx) => {
      const cellsXml = cells
        .map((c) => {
          const sIdx = strings.length;
          strings.push(c);
          return `<c t="s"><v>${sIdx}</v></c>`;
        })
        .join('');
      return `<row r="${rIdx + 1}">${cellsXml}</row>`;
    })
    .join('');
  const ssXml = `<?xml version="1.0" encoding="UTF-8"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${strings.map((s) => `<si><t>${s}</t></si>`).join('')}</sst>`;
  const sheetXml = `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rowXml}</sheetData></worksheet>`;
  const zipped = zipSync({
    'xl/sharedStrings.xml': strToU8(ssXml),
    'xl/worksheets/sheet1.xml': strToU8(sheetXml),
  });
  let bin = '';
  for (let i = 0; i < zipped.length; i++) bin += String.fromCharCode(zipped[i]!);
  return btoa(bin);
}

describe('Wave 3 Deep Parity & Redlines', () => {
  beforeEach(() => {
    cleanup();
    vi.restoreAllMocks();
    delete window.rokbot;
    delete window.rokbotDesktop;
    localStorage.clear();

    useSessionStore.setState({
      authenticated: true,
      lang: 'zh',
      activeAccount: { id: 'acc-1', gatewayUrl: 'http://127.0.0.1:18990', deviceId: 'dev-1', label: 'Host', pairedAt: 1, user: { id: 'u1', username: 'admin', displayName: 'Admin', role: 'admin' } },
      hostSettings: { mainAgentId: 'bot-main', botColorInChatEnabled: true, pinnedAgentIds: [], sidebarSections: [], notifications: { isEnabled: true } },
      trays: [],
    });

    useRosterStore.setState({
      agents: [
        makeAgent({ id: 'bot-main', name: 'Main Bot', isMain: true } as never),
        makeAgent({ id: 'bot-2', name: 'Researcher' }),
        makeAgent({ id: 'bot-hidden', name: 'Hidden Helper', isHiddenFromSidebar: true }),
      ],
      selectedAgentId: 'bot-main',
    });

    useUiStore.setState({
      sidebarCollapsed: false,
      rightPanelOpen: true,
      rightPanelTab: 'detail',
      rightPanelWidth: 380,
      stageItem: null,
      pendingComposerQuote: null,
      shortcutsOpen: false,
      traysOpen: false,
      tasksHubOpen: false,
      templatesOpen: false,
      hiddenDrawerOpen: false,
      onboardingOpen: false,
      voiceCallAgentId: null,
      connectorsOpen: false,
    });

    resetTransportForTesting({
      mode: 'browser',
      lastEventId: undefined,
      routeType: 'direct',
      init: vi.fn(async () => null),
      listAccounts: vi.fn(async () => []),
      getActiveAccount: vi.fn(async () => null),
      pair: vi.fn(),
      switchAccount: vi.fn(),
      removeAccount: vi.fn(),
      setAdminPassword: vi.fn(),
      request: vi.fn(async () => ({ status: 200, headers: {}, data: {} as never })),
      rpc: vi.fn(async () => ({} as never)),
      subscribeEvents: vi.fn(() => () => undefined),
      assetUrl: (p) => p,
      saveFile: vi.fn(async () => null),
    });
  });

  it('Redline #1: OnboardingTour has ZERO client free/local model claims and directs to Host Admin (/admin/)', async () => {
    const bridge = makeMockDesktopBridge();
    window.rokbotDesktop = bridge;
    useUiStore.setState({ onboardingOpen: true });

    render(<OnboardingTour />);
    expect(screen.queryByText(/免费 \/ 本地模型一键接入/)).not.toBeInTheDocument();

    // Advance through Theme/Style (step 2) and Grok Bot Migration (step 3) to Ready / Host Admin (step 4)
    await userEvent.click(screen.getByTestId('onboarding-next-btn'));
    await userEvent.click(screen.getByTestId('onboarding-next-btn'));
    await userEvent.click(screen.getByTestId('onboarding-next-btn'));
    const bodyText = document.body.textContent ?? '';
    expect(bodyText).toContain('/admin/');
    expect(bodyText).not.toContain('OpenRouter Free');
    expect(bodyText).not.toContain('免费 / 本地模型一键接入');
    expect(bodyText).not.toContain('打开模型设置');

    await userEvent.click(screen.getByTestId('onboarding-action-btn'));
    expect(bridge.openHostAdmin).toHaveBeenCalledTimes(1);
  });

  it('Syncs desktop-bridge (window.rokbotDesktop, bootSnapshot, webUtils.getPathForFile) & wires all 7 desktop capabilities in 4-group Settings', async () => {
    const bridge = makeMockDesktopBridge();
    window.rokbotDesktop = bridge;

    expect(getDesktopBridge()).toBe(bridge);
    expect(getBootSnapshot()?.appVersion).toBe('1.11.1');
    const mockFile = new File(['abc'], 'notes.md', { type: 'text/markdown' });
    expect(getDroppedFilePath(mockFile)).toBe('/Users/test/notes.md');

    vi.spyOn(api, 'listSecrets').mockResolvedValue({ ok: true, secrets: [] });
    vi.spyOn(api, 'createSecret').mockResolvedValue({ ok: true, secret: { id: 'sec-1', name: 'GH_TOKEN', scope: 'global', description: '', hasValue: true, envVarName: 'GITHUB_TOKEN', maskedPreview: 'ghp_***', createdAtMs: 1, updatedAtMs: 1 } });
    const updateSecretSpy = vi.spyOn(api, 'updateSecret').mockResolvedValue({ ok: true, secret: { id: 'sec-1', name: 'GH_TOKEN_V2', scope: 'global', description: 'Rotated note', hasValue: true, envVarName: 'GITHUB_TOKEN', maskedPreview: 'ghp_***', createdAtMs: 1, updatedAtMs: 2 } });
    const revealSecretSpy = vi.spyOn(api, 'revealSecret').mockResolvedValue({ ok: true, secret: { id: 'sec-1', name: 'GH_TOKEN', scope: 'global', description: '', hasValue: true, envVarName: 'GITHUB_TOKEN', createdAtMs: 1, updatedAtMs: 1 }, value: 'ghp_supersecret123' });
    vi.spyOn(api, 'getHostStatus').mockResolvedValue({});
    vi.spyOn(api, 'getNotificationSettings').mockResolvedValue({ frequency: 'every-reply' });

    // 1. AccountSettingsPanel: HW accel + relaunch prompt, spellcheck, open at login, main agent, Host Admin
    const { unmount: unmountAccount } = render(<AccountSettingsPanel />);
    await userEvent.click(screen.getByTestId('settings-hw-accel-switch'));
    await waitFor(() => expect(screen.getByTestId('settings-hw-restart-banner')).toBeInTheDocument());
    await userEvent.click(screen.getByTestId('settings-relaunch-btn'));
    expect(bridge.app.relaunchDesktop).toHaveBeenCalledTimes(1);
    await userEvent.click(screen.getByTestId('settings-spellcheck-switch'));
    expect(bridge.app.setSpellCheckEnabled).toHaveBeenCalled();
    await userEvent.click(screen.getByTestId('settings-open-at-login-switch'));
    expect(bridge.app.setOpenAtLogin).toHaveBeenCalled();
    await userEvent.click(screen.getByTestId('settings-open-host-admin-btn'));
    expect(bridge.openHostAdmin).toHaveBeenCalled();
    unmountAccount();

    // 2. NotificationsSettingsPanel: Native notification permission & preferences sync
    const { unmount: unmountApp } = render(<NotificationsSettingsPanel />);
    await waitFor(() => expect(screen.getByTestId('settings-native-notif-perm-btn')).toBeInTheDocument());
    await userEvent.click(screen.getByTestId('settings-native-notif-perm-btn'));
    expect(bridge.notify.requestPermission).toHaveBeenCalled();
    unmountApp();

    // 3. AutoReviewSettingsPanel: Local Standing Grants (Vault Secrets moved to top-level nav)
    const { unmount: unmountAuto } = render(<AutoReviewSettingsPanel />);
    await waitFor(() => expect(screen.getByTestId('standing-grant-row-grant-1')).toBeInTheDocument());
    await userEvent.click(screen.getByTestId('settings-clear-grants-btn'));
    expect(bridge.exec.clearLocalToolApprovals).toHaveBeenCalled();
    expect(screen.queryByTestId('vault-secrets-panel')).toBeNull();
    unmountAuto();

    // 3b. VaultSecretsPanel: CRUD, Reveal & Repeatable Edit
    const { unmount: unmountVault } = render(<VaultSecretsPanel />);
    await userEvent.click(screen.getByTestId('vault-new-btn'));
    await userEvent.type(screen.getByTestId('vault-name-input'), 'GH_TOKEN');
    await userEvent.type(screen.getByTestId('vault-env-input'), 'GITHUB_TOKEN');
    await userEvent.type(screen.getByTestId('vault-value-input'), 'ghp_supersecret123');
    vi.spyOn(api, 'listSecrets').mockResolvedValue({
      ok: true,
      secrets: [{ id: 'sec-1', name: 'GH_TOKEN', scope: 'global', description: '', hasValue: true, envVarName: 'GITHUB_TOKEN', maskedPreview: 'ghp_***', createdAtMs: 1, updatedAtMs: 1 }],
    });
    await userEvent.click(screen.getByTestId('vault-submit-btn'));
    await waitFor(() => expect(screen.getByTestId('vault-reveal-sec-1')).toBeInTheDocument());
    await userEvent.click(screen.getByTestId('vault-reveal-sec-1'));
    await waitFor(() => expect(screen.getByTestId('vault-reveal-modal')).toHaveTextContent('ghp_supersecret123'));

    // Close reveal modal via Edit button -> opens edit form
    await userEvent.click(screen.getByTestId('vault-reveal-edit-btn'));
    await waitFor(() => expect(screen.getByTestId('vault-edit-form')).toBeInTheDocument());
    expect(screen.queryByTestId('vault-reveal-modal')).toBeNull();
    expect(screen.getByTestId('vault-name-input')).toHaveValue('GH_TOKEN');
    expect(screen.getByTestId('vault-env-input')).toHaveValue('GITHUB_TOKEN');
    expect(screen.getByTestId('vault-value-input')).toHaveValue('');

    // First edit: update metadata while leaving secret value empty (unchanged)
    await userEvent.clear(screen.getByTestId('vault-name-input'));
    await userEvent.type(screen.getByTestId('vault-name-input'), 'GH_TOKEN_V2');
    await userEvent.type(screen.getByTestId('vault-desc-input'), 'Rotated note');
    vi.spyOn(api, 'listSecrets').mockResolvedValue({
      ok: true,
      secrets: [{ id: 'sec-1', name: 'GH_TOKEN_V2', scope: 'global', description: 'Rotated note', hasValue: true, envVarName: 'GITHUB_TOKEN', maskedPreview: 'ghp_***', createdAtMs: 1, updatedAtMs: 2 }],
    });
    await userEvent.click(screen.getByTestId('vault-submit-btn'));
    await waitFor(() => expect(updateSecretSpy).toHaveBeenCalledTimes(1));
    expect(updateSecretSpy).toHaveBeenNthCalledWith(1, 'sec-1', {
      name: 'GH_TOKEN_V2',
      scope: 'global',
      agentId: null,
      envVarName: 'GITHUB_TOKEN',
      description: 'Rotated note',
    });
    expect(updateSecretSpy.mock.calls[0]?.[1]).not.toHaveProperty('value');

    // Second edit (repeatable): re-open edit from row button, load current value, clear envVarName, rotate value
    await waitFor(() => expect(screen.getByTestId('vault-edit-sec-1')).toBeInTheDocument());
    await userEvent.click(screen.getByTestId('vault-edit-sec-1'));
    await waitFor(() => expect(screen.getByTestId('vault-edit-form')).toBeInTheDocument());
    expect(screen.getByTestId('vault-name-input')).toHaveValue('GH_TOKEN_V2');
    expect(screen.getByTestId('vault-desc-input')).toHaveValue('Rotated note');
    const revealsBeforeLoad = revealSecretSpy.mock.calls.length;
    await userEvent.click(screen.getByTestId('vault-load-current-value-btn'));
    await waitFor(() => expect(revealSecretSpy).toHaveBeenCalledTimes(revealsBeforeLoad + 1));
    expect(screen.getByTestId('vault-value-input')).toHaveValue('ghp_supersecret123');
    expect(screen.getByTestId('vault-value-input')).toHaveAttribute('type', 'text');
    await userEvent.clear(screen.getByTestId('vault-env-input'));
    await userEvent.clear(screen.getByTestId('vault-value-input'));
    await userEvent.type(screen.getByTestId('vault-value-input'), 'ghp_newsecret456');
    await userEvent.click(screen.getByTestId('vault-submit-btn'));
    await waitFor(() => expect(updateSecretSpy).toHaveBeenCalledTimes(2));
    expect(updateSecretSpy).toHaveBeenNthCalledWith(2, 'sec-1', {
      name: 'GH_TOKEN_V2',
      scope: 'global',
      agentId: null,
      envVarName: null,
      description: 'Rotated note',
      value: 'ghp_newsecret456',
    });
    unmountVault();

    // 4. DiagnosticsSettingsPanel: 4-category Network Diagnostics
    const { unmount: unmountDiag } = render(<DiagnosticsSettingsPanel />);
    await userEvent.click(screen.getByTestId('diagnostics-run-4cat-btn'));
    await waitFor(() => expect(screen.getByTestId('diagnostics-4cat-report')).toBeInTheDocument());
    expect(screen.getByTestId('diag-cat-api')).toHaveTextContent('REST 200 OK');
    expect(screen.getByTestId('diag-cat-sse')).toBeInTheDocument();
    expect(screen.getByTestId('diag-cat-voice-ws')).toBeInTheDocument();
    expect(screen.getByTestId('diag-cat-latency')).toBeInTheDocument();
    unmountDiag();

    // 5. UpdatesAboutSettingsPanel: Updater channel, autoCheck, check & download
    render(<UpdatesAboutSettingsPanel />);
    await userEvent.click(screen.getByTestId('settings-updater-channel-select'));
    await userEvent.click(await screen.findByRole('option', { name: 'Beta' }));
    expect(bridge.updater?.setChannel).toHaveBeenCalledWith('beta');
    await userEvent.click(screen.getByTestId('settings-download-update-btn'));
    expect(bridge.updater?.download).toHaveBeenCalled();
  });

  it('Sidebar supports 88px rail collapse, isMain star badge, Hidden Bots recovery, multi-select batch bar & ShortcutsDialog', async () => {
    const unhideSpy = vi.spyOn(api, 'setAgentHiddenFromSidebar').mockResolvedValue({ ok: true } as never);
    vi.spyOn(api, 'setHostSettings').mockResolvedValue({} as never);
    vi.spyOn(api, 'listAgents').mockResolvedValue(useRosterStore.getState().agents);

    render(
      <>
        <Sidebar />
        <ShortcutsDialog />
      </>,
    );

    // Main bot notched star badge visible
    expect(screen.getByTestId('sidebar-main-badge-bot-main')).toBeInTheDocument();

    // Expanded sidebar has NO top-left collapse button (drag handle auto-collapses instead)
    expect(screen.queryByTestId('sidebar-rail-toggle-btn')).not.toBeInTheDocument();

    // Collapse to 88px rail (via store / drag-narrow / Cmd+B) and verify collapsed rail expand button works
    act(() => {
      useUiStore.getState().setSidebarCollapsed(true);
    });
    expect(screen.getByTestId('sidebar-collapsed-rail')).toBeInTheDocument();

    // Expand back from rail button
    await userEvent.click(screen.getByTestId('sidebar-rail-toggle-btn'));
    expect(screen.getByTestId('sidebar')).toBeInTheDocument();

    // Hidden Bots recovery drawer
    await userEvent.click(screen.getByTestId('sidebar-hidden-bots-btn'));
    expect(screen.getByTestId('hidden-bots-drawer')).toBeInTheDocument();
    await userEvent.click(screen.getByTestId('hidden-bot-unhide-bot-hidden'));
    expect(unhideSpy).toHaveBeenCalledWith('bot-hidden', false);

    // Multi-select batch bar via context menu
    fireEvent.contextMenu(screen.getByTestId('sidebar-agent-bot-2'));
    await userEvent.click(screen.getByTestId('sidebar-menu-multi-select'));
    expect(screen.getByTestId('sidebar-batch-bar')).toBeInTheDocument();
    await userEvent.click(screen.getByTestId('sidebar-batch-hide-btn'));
    expect(unhideSpy).toHaveBeenCalledWith('bot-2', true);

    // Shortcuts dialog
    useUiStore.getState().setShortcutsOpen(true);
    await waitFor(() => expect(screen.getByTestId('shortcuts-dialog')).toBeInTheDocument());
  });

  it('StageViewers parses DOCX, XLSX, Code Diff lines and quotes Stage Comment back to composer', async () => {
    const docxB64 = makeFakeDocxBase64(['Hello Wave 3 DOCX', 'Second Paragraph']);
    const { rerender } = render(
      <StageViewerPane
        item={{ id: 'doc-1', kind: 'docx', title: 'Report.docx', base64: docxB64 }}
      />,
    );
    expect(screen.getByTestId('stage-docx-viewer')).toHaveTextContent('Hello Wave 3 DOCX');

    const xlsxB64 = makeFakeXlsxBase64([
      ['Metric', 'Value'],
      ['Latency', '12ms'],
    ]);
    rerender(
      <StageViewerPane
        item={{ id: 'xls-1', kind: 'xlsx', title: 'Metrics.xlsx', base64: xlsxB64 }}
      />,
    );
    expect(screen.getByTestId('stage-xlsx-viewer')).toHaveTextContent('Latency');
    expect(screen.getByTestId('stage-xlsx-viewer')).toHaveTextContent('12ms');

    rerender(
      <StageViewerPane
        item={{ id: 'diff-1', kind: 'diff', title: 'auth.ts', diffOld: 'const x = 1;', diffNew: 'const x = 2;' }}
      />,
    );
    await userEvent.click(screen.getByTestId('stage-diff-line-1'));
    await userEvent.type(screen.getByTestId('stage-comment-input'), 'Please keep const x = 1');
    await userEvent.click(screen.getByTestId('stage-comment-submit-btn'));
    expect(useUiStore.getState().pendingComposerQuote).toContain('auth.ts');
    expect(useUiStore.getState().pendingComposerQuote).toContain('Please keep const x = 1');
  });

  it('SkillsPanel supports diff preview, review queue approve/reject and 409 conflict banner', async () => {
    vi.spyOn(api, 'listAgentSkills').mockResolvedValue({
      ok: true,
      skills: [{ id: 'sk-1', agentId: 'bot-main', name: 'code-review', description: 'Checks PRs', content: 'v2', version: 2, authorType: 'agent', pendingReviewCount: 1, createdAtMs: 1, updatedAtMs: 2 }],
    });
    vi.spyOn(api, 'listSkillReviews').mockResolvedValue({
      ok: true,
      reviews: [{ id: 'rev-1', skillId: 'sk-1', agentId: 'bot-main', skillName: 'code-review', description: '', previousContent: 'old line', proposedContent: 'new line', reason: 'Add check', authorType: 'agent', status: 'pending', createdAtMs: 1 }],
    });
    vi.spyOn(api, 'getSkillDiff').mockResolvedValue({
      ok: true,
      skillId: 'sk-1',
      fromVersion: 1,
      toVersion: 2,
      fromContent: 'old line',
      toContent: 'new line',
    });
    vi.spyOn(api, 'approveSkillReview').mockRejectedValue(new TransportError('Conflict', 409));

    render(<SkillsPanel agentId="bot-main" />);
    await waitFor(() => expect(screen.getByTestId('skill-review-approve-rev-1')).toBeInTheDocument());

    await userEvent.click(screen.getByTestId('skill-review-approve-rev-1'));
    await waitFor(() => expect(screen.getByTestId('skills-conflict-banner')).toBeInTheDocument());

    await userEvent.click(screen.getByTestId('skill-diff-btn-sk-1'));
    await waitFor(() => expect(screen.getByTestId('skill-diff-preview')).toHaveTextContent('new line'));
  });

  it('Visual Routines Builder supports TZ picker, Cron presets, Rerun & keeps Webhook conditional', async () => {
    vi.spyOn(api, 'getAgentAutomations').mockResolvedValue([
      { id: 'rt-cron', agentId: 'bot-main', name: 'Daily Brief', prompt: 'Summarize', enabled: true, triggerType: 'cron', cron: '0 9 * * *', timeZone: 'Asia/Shanghai' } as never,
    ]);
    vi.spyOn(api, 'getAutomationRuns').mockResolvedValue([
      { id: 'run-1', automationId: 'rt-cron', status: 'ok', startedAtMs: Date.now(), durationMs: 320, output: 'Done' },
    ]);
    const rerunSpy = vi.spyOn(api, 'rerunAutomation').mockResolvedValue({ ok: true });

    render(<RoutinesSubTab agentId="bot-main" />);
    await waitFor(() => expect(screen.getByTestId('routine-item-rt-cron')).toBeInTheDocument());

    // Open form and check TZ + 4 trigger types
    await userEvent.click(screen.getByTestId('routine-create-btn'));
    expect(screen.getByTestId('routine-tz-select')).toBeInTheDocument();
    expect(screen.getByTestId('routine-trigger-event')).toBeInTheDocument();
    expect(screen.getByTestId('routine-trigger-manual')).toBeInTheDocument();

    // Cancel and open Cron routine detail: Webhook card MUST NOT render for non-webhook routine
    await userEvent.click(screen.getByText('取消'));
    await userEvent.click(screen.getByTestId('routine-item-rt-cron'));
    await waitFor(() => expect(screen.getByTestId('routine-detail')).toBeInTheDocument());
    expect(screen.queryByTestId('routine-webhook-card')).not.toBeInTheDocument();

    await userEvent.click(screen.getByTestId('routine-rerun-btn'));
    expect(rerunSpy).toHaveBeenCalledWith('rt-cron');
  });

  it('Unified Library Hub supports kind tabs, link/page CRUD; Custom MCP supports Form|JSON', async () => {
    vi.spyOn(api, 'listLibraryFiles').mockResolvedValue({ files: [], totalBytes: 0, canEdit: true });
    vi.spyOn(api, 'listUnifiedLibrary').mockResolvedValue({ ok: true, items: [] });
    vi.spyOn(api, 'listLibraryLinks').mockResolvedValue({
      ok: true,
      links: [{ id: 'lk-1', agentId: 'bot-main', url: 'https://rokbot.ai', title: 'RokBot Site', description: '', hostname: 'rokbot.ai', siteName: 'RokBot', createdAtMs: 1 }],
    });
    vi.spyOn(api, 'listLibraryPages').mockResolvedValue({
      ok: true,
      pages: [{ id: 'pg-1', agentId: 'bot-main', slug: 'intro', title: 'Architecture Notes', content: '# Notes', public: false, createdAtMs: 1, updatedAtMs: 1 }],
    });

    render(<LibrarySubTab agentId="bot-main" />);
    await waitFor(() => expect(screen.getByTestId('library-link-row-lk-1')).toBeInTheDocument());
    expect(screen.getByTestId('library-page-row-pg-1')).toBeInTheDocument();

    // Switch to Custom MCP Form | JSON editor in ConnectorsModal
    useUiStore.setState({ connectorsOpen: true, connectorsTab: 'catalog' });
    vi.spyOn(api, 'getConnectorsCatalog').mockResolvedValue([]);
    vi.spyOn(api, 'listConnectors').mockResolvedValue([]);
    vi.spyOn(api, 'listConnectorAccounts').mockResolvedValue([]);
    vi.spyOn(api, 'getComputers').mockResolvedValue({ available: true, computers: [] });
    const installSpy = vi.spyOn(api, 'installConnector').mockResolvedValue({ id: 'c1', name: 'My MCP', kind: 'mcp-http', enabled: true } as never);

    render(<ConnectorsModal />);
    await userEvent.click(screen.getByText('MCP'));
    expect(screen.getByTestId('custom-mcp-editor')).toBeInTheDocument();
    await userEvent.click(screen.getByTestId('custom-mcp-mode-json'));
    const jsonBox = screen.getByTestId('custom-mcp-json-input') as HTMLTextAreaElement;
    fireEvent.change(jsonBox, { target: { value: '{"name":"My MCP","kind":"mcp-http","url":"https://mcp.local/sse"}' } });
    await userEvent.click(screen.getByTestId('custom-mcp-submit-btn'));
    expect(installSpy).toHaveBeenCalled();
  });

  it('Renders TraysDrawer, TasksThreadsHubModal, TemplatesModal, Computer Away-Pause/Clipboard, Voice Transfer, Popout & Spotlight shells', async () => {
    vi.spyOn(api, 'listAgents').mockResolvedValue(useRosterStore.getState().agents);
    useSessionStore.setState({ trays: [{ id: 'tr-1', title: 'Webhook Failed', message: 'HTTP 502', level: 'error' }] });
    vi.spyOn(api, 'listTrays').mockResolvedValue({
      ok: true,
      trays: [{ id: 'tr-1', category: 'webhook', severity: 'error', title: 'Webhook Failed', body: 'HTTP 502', message: 'HTTP 502', level: 'error', dismissed: false, createdAtMs: Date.now() }],
    });
    const clearTraysSpy = vi.spyOn(api, 'clearTrays').mockResolvedValue();

    useUiStore.setState({ traysOpen: true });
    render(<TraysDrawer />);
    await waitFor(() => expect(screen.getByTestId('tray-item-tr-1')).toBeInTheDocument());
    await userEvent.click(screen.getByTestId('trays-clear-all-btn'));
    expect(clearTraysSpy).toHaveBeenCalledTimes(1);

    // Tasks & Threads Hub
    vi.spyOn(api, 'getTasksOverview').mockResolvedValue({
      ok: true,
      items: [{ id: 'task-1', agentId: 'bot-main', title: 'Index Workspace', status: 'active' }],
    } as never);
    vi.spyOn(api, 'listThreads').mockResolvedValue({
      ok: true,
      threads: [{ id: 'th-1', title: 'Morning Sync', messageCount: 4, updatedAtMs: Date.now() }],
    } as never);
    useUiStore.setState({ traysOpen: false, tasksHubOpen: true });
    render(<TasksThreadsHubModal />);
    await waitFor(() => expect(screen.getByTestId('hub-task-row-task-1')).toBeInTheDocument());
    await userEvent.click(screen.getByTestId('hub-tab-threads'));
    await waitFor(() => expect(screen.getByTestId('hub-thread-row-th-1')).toBeInTheDocument());

    // Templates Modal
    vi.spyOn(api, 'listTemplates').mockResolvedValue({
      ok: true,
      templates: [{ id: 'tpl-1', name: 'Coder Template', description: 'PR Reviewer', instructions: 'Review PRs' } as never],
    });
    useUiStore.setState({ tasksHubOpen: false, templatesOpen: true });
    render(<TemplatesModal />);
    await waitFor(() => expect(screen.getByTestId('template-item-tpl-1')).toBeInTheDocument());

    // Computer SubTab shows clean official UI without manual node switcher/away-pause clutter
    vi.spyOn(api, 'getForeverBoxStatus').mockResolvedValue({ agentId: 'bot-main', state: 'stopped' });
    render(<ComputerSubTab agentId="bot-main" />);
    await waitFor(() => expect(screen.getByTestId('computer-open-vnc-btn')).toBeInTheDocument());
    expect(screen.getByTestId('computer-clipboard-auto-badge')).toHaveTextContent('剪贴板自动同步');
    expect(screen.queryByTestId('computer-node-switcher')).not.toBeInTheDocument();
    expect(screen.queryByTestId('computer-clipboard-input')).not.toBeInTheDocument();

    // Voice Call Transfer
    vi.spyOn(api, 'getVoiceOptions').mockResolvedValue({ automatic: false, voices: [], speeds: [1.0], defaults: { voiceId: 'alloy', speed: 1.0 } });
    vi.spyOn(api, 'createVoiceSession').mockResolvedValue({ clientSecret: 'sec', websocketUrl: 'ws://127.0.0.1:18990/ws', model: 'gpt-realtime', expiresAtUnixSeconds: Math.floor(Date.now() / 1000) + 300 });
    const transferSpy = vi.spyOn(api, 'transferVoiceCall').mockResolvedValue({ ok: true, callId: 'c1', fromAgentId: 'bot-main', toAgentId: 'bot-2', toAgentName: 'Researcher' });
    useUiStore.setState({ voiceCallAgentId: 'bot-main', voiceCallMinimized: true });
    render(<VoiceCallOverlay />);
    await waitFor(() => expect(screen.getByTestId('voice-transfer-btn')).toBeInTheDocument());
    await userEvent.click(screen.getByTestId('voice-transfer-btn'));
    await userEvent.click(screen.getByTestId('voice-transfer-target-bot-2'));
    expect(transferSpy).toHaveBeenCalledWith(expect.objectContaining({ fromAgentId: 'bot-main', toAgentId: 'bot-2' }));

    // Popout & Spotlight shells
    render(<PopoutChatShell agentId="bot-main" />);
    expect(screen.getByTestId('popout-chat-shell')).toBeInTheDocument();

    const sendPromptSpy = vi.spyOn(api, 'sendPrompt').mockResolvedValue({ ok: true, accepted: true, runId: 'r1' } as never);
    useUiStore.setState({ voiceCallAgentId: null, voiceCallMinimized: false });
    render(<SpotlightShell />);
    const spotlight = within(screen.getByTestId('spotlight-card'));
    await userEvent.type(await spotlight.findByTestId('composer-input'), 'Summarize PR');
    await userEvent.click(await spotlight.findByTestId('composer-send-btn'));
    await waitFor(() => {
      expect(sendPromptSpy).toHaveBeenCalledWith(expect.objectContaining({ agentId: 'bot-main', prompt: 'Summarize PR' }));
    });
  });

  it('Renders all 15 RichDomainCard kinds cleanly without ever leaking raw tool JSON', () => {
    const cases: Array<{ cardType: string; title: string; data: Record<string, unknown> }> = [
      { cardType: 'weather', title: 'Shanghai', data: { location: 'Shanghai', temperature: 24, condition: 'Sunny', high: 27, low: 18 } },
      { cardType: 'calendar-event', title: 'Standup', data: { title: 'Daily Standup', start: '10:00', end: '10:30', location: 'Zoom' } },
      { cardType: 'finance-quote', title: 'NVDA', data: { symbol: 'NVDA', price: 142.5, changePercent: '+3.2%' } },
      { cardType: 'finance-holdings', title: 'Portfolio', data: { totalValue: '50,000', holdings: [{ symbol: 'AAPL', value: '$20k' }] } },
      { cardType: 'x-post', title: 'RokBot', data: { authorName: 'RokBot AI', handle: 'rokbot', text: 'Wave 3 live!', likes: 42 } },
      { cardType: 'order-receipt', title: 'Apple Store', data: { merchant: 'Apple Store', orderNumber: 'W1234', total: '1999.00' } },
      { cardType: 'shipment', title: 'FedEx', data: { carrier: 'FedEx', trackingNumber: 'FX991', eta: 'Tomorrow' } },
      { cardType: 'event-ticket', title: 'Concert', data: { venue: 'Grand Hall', seat: 'Row A Seat 12', date: 'Fri 8PM' } },
      { cardType: 'reservation', title: 'Bistro', data: { merchant: 'Bistro', partySize: 4, time: '19:30' } },
      { cardType: 'places', title: 'Coffee Lab', data: { name: 'Coffee Lab', rating: '4.9', address: '123 Main St' } },
      { cardType: 'flights', title: 'SFO -> HND', data: { origin: 'SFO', destination: 'HND', flightNumber: 'NH7', price: '$980' } },
      { cardType: 'hotels', title: 'Park Hyatt', data: { name: 'Park Hyatt', checkIn: 'May 1', checkOut: 'May 4', price: '$320/nt' } },
      { cardType: 'rental-cars', title: 'Model Y', data: { vehicleClass: 'Electric SUV', pickupLocation: 'Airport', price: '$75/day' } },
      { cardType: 'draft-message', title: 'Reply', data: { to: 'team@rokbot.ai', subject: 'Release', body: 'All checks passed.' } },
      { cardType: 'mcp-app', title: 'DB Explorer', data: { appName: 'DB Explorer', status: 'Connected', description: 'SQL viewer' } },
    ];

    for (const c of cases) {
      const { container, unmount } = render(
        <RichDomainCard cardType={c.cardType} title={c.title} data={c.data} />,
      );
      expect(screen.getByTestId(`rich-card-${c.cardType}`)).toBeInTheDocument();
      expect(container.textContent).not.toContain('{"');
      unmount();
    }

    // TranscriptEntryCard renders kind: 'render-card' cleanly and suppresses raw tool-result JSON
    const cardEntry = {
      id: 'card-entry-1',
      kind: 'render-card',
      cardType: 'weather',
      title: 'Tokyo',
      data: { location: 'Tokyo', temperature: 21, condition: 'Clear' },
      timestampMs: Date.now(),
    } as never;
    const toolResEntry = {
      id: 'tool-res-1',
      kind: 'tool-result',
      toolName: 'search_web',
      result: { secretJsonKey: 'raw_payload_must_not_leak' },
      timestampMs: Date.now(),
    } as never;

    const { container } = render(
      <>
        <TranscriptEntryCard
          agentId="bot-main"
          item={{ kind: 'entry', entry: cardEntry }}
          allEntries={[cardEntry, toolResEntry]}
          allImages={[]}
          showAuthorHeader={false}
          onOpenToolDrawer={vi.fn()}
        />
        <TranscriptEntryCard
          agentId="bot-main"
          item={{ kind: 'entry', entry: toolResEntry }}
          allEntries={[cardEntry, toolResEntry]}
          allImages={[]}
          showAuthorHeader={false}
          onOpenToolDrawer={vi.fn()}
        />
      </>,
    );
    expect(screen.getByTestId('render-card-entry-card-entry-1')).toBeInTheDocument();
    expect(container.textContent).toContain('Tokyo');
    expect(container.textContent).not.toContain('raw_payload_must_not_leak');
  });
});
