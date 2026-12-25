import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentSummary, AutomationSummary, LibraryFile, UsageReportResponse } from '@rokbot/protocol';
import { AccountSwitcherModal } from '@/components/common/AccountSwitcherModal';
import {
  AvatarPhotoCropperModal,
  clampCropOffset,
  clampZoom,
  computeFocalZoomOffset,
  computeSourceCropRect,
} from '@/components/detail/AvatarPhotoCropperModal';
import { BotDetailPanel, resolveBotVoiceProfile } from '@/components/detail/BotDetailPanel';
import { ContextSubTab, LibrarySubTab, RoutinesSubTab } from '@/components/detail/BotDetailSubTabs';
import { PluginMarketplacePanel } from '@/components/plugins/PluginMarketplacePanel';
import { AccountSettingsPanel, AppearanceSettingsPanel, UsageSettingsPanel } from '@/components/settings/SettingsPanelsA';
import { SuggestionsSettingsPanel } from '@/components/settings/SettingsPanelsB';
import { dispatchRokBotOAuthCallbackUrl, parseOAuthCallbackUrl } from '@/lib/oauth-flow';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import { api } from '@/transport';

function makeAgent(id: string, name: string, patch: Record<string, unknown> = {}): AgentSummary {
  return {
    id,
    name,
    title: 'Assistant',
    description: 'Helpful bot',
    role: 'assistant',
    createdAtMs: 1000,
    updatedAtMs: 1000,
    isActive: false,
    isRunning: false,
    isComposingMessage: false,
    lastEntry: null,
    lastMessageId: null,
    lastMessagePreview: null,
    lastMessagePreviewSource: null,
    lastMessageAuthorId: null,
    newestEntryId: null,
    hasUnread: false,
    unreadCount: 0,
    lastViewedAt: 0,
    lastActivityAt: 1000,
    awaitingUserResponse: null,
    notificationsEnabled: false,
    notifyOnUpdatesEnabled: true,
    isHiddenFromSidebar: false,
    origin: 'user',
    isGroup: false,
    memberIds: [],
    ...patch,
  } as AgentSummary;
}

describe('Phase D Parity (Domain 7 — Bot Detail, Routines, Marketplace, Library & Settings)', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.restoreAllMocks();
    useSessionStore.setState({
      initialized: true,
      authenticated: true,
      hostId: 'host-pd',
      lang: 'en',
      appearance: 'light',
      localeMode: 'en',
      connectionState: 'open',
      accounts: [
        {
          id: 'acc-1',
          label: 'Primary Host',
          gatewayUrl: 'http://127.0.0.1:18081',
          deviceId: 'dev-1',
          pairedAt: 1000,
          user: { id: 'u1', username: 'admin', displayName: 'Admin', role: 'admin' },
        },
        {
          id: 'acc-2',
          label: 'Work Host',
          gatewayUrl: 'http://127.0.0.1:19091',
          deviceId: 'dev-2',
          pairedAt: 2000,
          user: { id: 'u2', username: 'alice', displayName: 'Alice', role: 'member' },
        },
      ],
      savedAccounts: [],
      activeAccount: {
        id: 'acc-1',
        label: 'Primary Host',
        gatewayUrl: 'http://127.0.0.1:18081',
        deviceId: 'dev-1',
        pairedAt: 1000,
        user: { id: 'u1', username: 'admin', displayName: 'Admin', role: 'admin' },
      },
      profile: { displayName: 'Admin', avatarDataUrl: null },
      hostSettings: {
        pinnedAgentIds: [],
        sidebarSections: [],
        notifications: { isEnabled: false },
        botColorInChatEnabled: false,
      },
      cache: null,
    });
    useRosterStore.setState({ agents: [], selectedAgentId: null, listArrangement: 'official' });
    useUiStore.setState({
      toasts: [],
      settingsOpen: false,
      settingsSection: 'account',
      accountSwitcherOpen: false,
      rightPanelOpen: true,
      rightPanelTab: 'detail',
      lightbox: null,
    });
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it('1a. Circular cropper math clamps zoom/pan, preserves focal point, computes source crop rect, and cropper modal handles double-click 1x<->2x + wheel + Save', async () => {
    expect(clampZoom(0.4)).toBe(1);
    expect(clampZoom(6.2)).toBe(4);
    expect(clampZoom(2.25)).toBe(2.25);

    // Non-square 400x200 image in 260x260 viewport: baseScale = 260/200 = 1.3 -> drawW = 520, drawH = 260
    const bounds1x = clampCropOffset(
      { x: 500, y: 500 },
      { viewportSize: 260, imageWidth: 400, imageHeight: 200, zoom: 1 },
    );
    expect(bounds1x.x).toBeCloseTo(130, 5);
    expect(bounds1x.y).toBeCloseTo(0, 5);

    // Focal zoom from 1x -> 2x at focalPoint (50, 20) keeps focal point anchored within bounds
    const focalOffset = computeFocalZoomOffset({
      currentOffset: { x: 0, y: 0 },
      currentZoom: 1,
      nextZoom: 2,
      focalPoint: { x: 50, y: 20 },
      viewportSize: 260,
      imageWidth: 400,
      imageHeight: 400,
    });
    expect(focalOffset).toEqual({ x: -50, y: -20 });

    const rect = computeSourceCropRect({
      offset: { x: 0, y: 0 },
      zoom: 2,
      viewportSize: 260,
      imageWidth: 400,
      imageHeight: 400,
    });
    expect(rect).toEqual({ sx: 100, sy: 100, sw: 200, sh: 200 });

    // Interactive AvatarPhotoCropperModal UI
    const onSave = vi.fn().mockResolvedValue(undefined);
    const onClose = vi.fn();
    render(
      <AvatarPhotoCropperModal
        open
        file={null}
        initialSrc="data:image/png;base64,QUJD"
        lang="en"
        onClose={onClose}
        onSave={onSave}
      />,
    );

    const readout = screen.getByTestId('avatar-cropper-zoom-readout');
    expect(readout).toHaveTextContent('100%');

    const stage = screen.getByTestId('avatar-cropper-stage');
    fireEvent.doubleClick(stage);
    expect(readout).toHaveTextContent('200%');

    fireEvent.doubleClick(stage);
    expect(readout).toHaveTextContent('100%');

    fireEvent.wheel(stage, { deltaY: -100 });
    expect(Number(readout.textContent?.replace('%', ''))).toBeGreaterThan(100);

    await userEvent.click(screen.getByTestId('avatar-cropper-save-btn'));
    await waitFor(() => expect(onSave).toHaveBeenCalledWith('QUJD'));
  });

  it('1b. 3-tab Avatar Studio, Edit Bot Profile voice & speed hydration, and Bot Memory viewer/editor (GET/PUT)', async () => {
    const bot = makeAgent('bot-d1', 'Nova', {
      voiceId: 'nova',
      voiceSpeed: 1.25,
    });
    expect(resolveBotVoiceProfile(bot)).toEqual({ voiceId: 'nova', voiceSpeed: 1.25 });

    useRosterStore.setState({ agents: [bot], selectedAgentId: 'bot-d1' });

    vi.spyOn(api, 'getModelConfig').mockResolvedValue({
      ok: true,
      config: { version: 1, providers: [], profiles: [], defaultRoute: null, botRoutes: {}, scenarioRoutes: {} } as never,
      configured: true,
      needsModel: false,
      reload: { revision: '1', status: 'applied', error: null, updatedAt: '' },
      canConfigureModel: true,
    });
    vi.spyOn(api, 'getContextDetail').mockResolvedValue({
      agentId: 'bot-d1',
      usedTokens: 1200,
      contextWindowTokens: 128000,
      remainingTokens: 126800,
    });
    vi.spyOn(api, 'getUsageReport').mockResolvedValue({} as UsageReportResponse);
    vi.spyOn(api, 'getVoiceOptions').mockResolvedValue({
      voices: [
        { id: 'alloy', name: 'Alloy' },
        { id: 'nova', name: 'Nova' },
        { id: 'echo', name: 'Echo' },
      ],
      speeds: [0.75, 1.0, 1.25, 1.5, 2.0],
    });
    const updateAgentSpy = vi
      .spyOn(api, 'updateAgent')
      .mockImplementation(async (_id, patch) => ({ ...bot, ...patch }) as AgentSummary);
    const updateVoiceSpy = vi.spyOn(api, 'updateVoicePreference').mockResolvedValue({ ok: true, applied: true });

    render(<BotDetailPanel />);

    // 3-tab Avatar Studio switching
    await userEvent.click(screen.getByTestId('detail-avatar-studio-btn'));
    expect(screen.getByTestId('avatar-studio-tabs')).toBeInTheDocument();
    expect(screen.getByTestId('avatar-studio-custom')).toBeInTheDocument();
    expect(screen.queryByTestId('avatar-studio-ai')).not.toBeInTheDocument();

    await userEvent.click(screen.getByTestId('avatar-studio-tab-photo'));
    expect(screen.getByTestId('avatar-studio-photo')).toBeInTheDocument();
    expect(screen.queryByTestId('avatar-studio-custom')).not.toBeInTheDocument();

    await userEvent.click(screen.getByTestId('avatar-studio-tab-ai'));
    expect(screen.getByTestId('avatar-studio-ai')).toBeInTheDocument();
    await userEvent.click(screen.getByTestId('avatar-studio-modal-close'));

    // Edit Bot Profile hydrated with voiceId='nova' & voiceSpeed=1.25
    await userEvent.click(screen.getByTestId('detail-edit-btn'));
    const voiceSelect = screen.getByTestId('edit-profile-voice-select');
    const speedSelect = screen.getByTestId('edit-profile-speed-select');
    await waitFor(() => expect(voiceSelect).toHaveTextContent('Nova'));
    expect(speedSelect).toHaveTextContent('1.25x');

    await userEvent.click(voiceSelect);
    await userEvent.click(within(screen.getByTestId('edit-profile-voice-select-listbox')).getByRole('option', { name: 'Echo' }));
    await userEvent.click(speedSelect);
    await userEvent.click(within(screen.getByTestId('edit-profile-speed-select-listbox')).getByRole('option', { name: '1.5x' }));
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => {
      expect(updateAgentSpy).toHaveBeenCalledWith(
        'bot-d1',
        expect.objectContaining({ voiceId: 'echo', voiceSpeed: 1.5 }),
      );
      expect(updateVoiceSpy).toHaveBeenCalledWith('bot-d1', { voiceId: 'echo', speed: 1.5 });
    });

    cleanup();

    // Bot Memory viewer/editor panel
    const getMemSpy = vi.spyOn(api, 'getAgentMemory').mockResolvedValue({
      content: '- Prefers TypeScript\n- Daily standup at 10am',
      entries: [],
      updatedAtMs: 1000,
    });
    const putMemSpy = vi.spyOn(api, 'updateAgentMemory').mockResolvedValue({
      ok: true,
      content: '- Prefers TypeScript\n- Daily standup at 9:30am',
      entries: [],
      updatedAtMs: 2000,
    });

    render(<ContextSubTab agentId="bot-d1" />);
    const textarea = await waitFor(() => screen.getByTestId('bot-memory-textarea') as HTMLTextAreaElement);
    await waitFor(() => expect(textarea.value).toContain('Prefers TypeScript'));
    expect(getMemSpy).toHaveBeenCalledWith('bot-d1');

    await userEvent.clear(textarea);
    await userEvent.type(textarea, '- Prefers TypeScript\n- Daily standup at 9:30am');
    await userEvent.click(screen.getByTestId('bot-memory-save-btn'));

    await waitFor(() =>
      expect(putMemSpy).toHaveBeenCalledWith('bot-d1', {
        content: '- Prefers TypeScript\n- Daily standup at 9:30am',
      }),
    );
  });

  it('2. Routines: serialized optimistic toggle, Recent Runs (limit 10) expandable rows, Test spinner/status, Delete confirm, and Webhook Copied ✓ 1.5s green morph', async () => {
    const routines: Array<AutomationSummary & { triggerType?: 'cron' | 'webhook' }> = [
      {
        id: 'rt-wh',
        agentId: 'bot-r',
        name: 'Deploy Hook',
        prompt: 'Summarize deploy status',
        enabled: true,
        triggerType: 'webhook',
        schedule: { kind: 'webhook' },
        webhook: { id: 'wh-1' },
      },
    ];
    vi.spyOn(api, 'getAgentAutomations').mockResolvedValue(routines);
    vi.spyOn(api, 'getAutomationWebhookCredential').mockResolvedValue({
      automationId: 'rt-wh',
      url: '/webhooks/trigger/wh-1',
      webhookUrl: '/webhooks/trigger/wh-1',
      secret: 'sec-1234',
      header: 'Authorization: Bearer sec-1234',
    });

    const runs12 = Array.from({ length: 12 }, (_, idx) => ({
      id: `run-${idx + 1}`,
      automationId: 'rt-wh',
      status: idx === 1 ? 'error' : 'ok',
      startedAtMs: 1700000000000 + idx * 1000,
      durationMs: 450 + idx * 100,
      output: `Output payload for run ${idx + 1}`,
      ...(idx === 1 ? { error: 'Timeout contacting webhook target' } : {}),
    }));
    vi.spyOn(api, 'getAutomationRuns').mockResolvedValue(runs12.slice(0, 10));

    // Serialized toggle: slow first request, fast second request — must finish in strict invocation order
    const callOrder: boolean[] = [];
    let resolveFirst!: () => void;
    const toggleSpy = vi.spyOn(api, 'setAgentAutomationEnabled').mockImplementation((_aid, _rid, enabled) => {
      callOrder.push(enabled);
      if (callOrder.length === 1) {
        return new Promise((resolve) => {
          resolveFirst = () => resolve(null);
        });
      }
      return Promise.resolve(null);
    });

    Object.assign(navigator, { clipboard: { writeText: vi.fn().mockResolvedValue(undefined) } });

    render(<RoutinesSubTab agentId="bot-r" />);
    const rowSwitch = await waitFor(() => screen.getByTestId('routine-row-switch-rt-wh'));

    // Rapid toggle: true -> false -> true (serialized queue ensures second RPC waits for first)
    await userEvent.click(rowSwitch);
    await userEvent.click(rowSwitch);
    expect(toggleSpy).toHaveBeenCalledTimes(1);
    expect(callOrder).toEqual([false]);

    await act(async () => {
      resolveFirst();
    });
    await waitFor(() => expect(toggleSpy).toHaveBeenCalledTimes(2));
    expect(callOrder).toEqual([false, true]);

    // Enter routine detail
    await userEvent.click(screen.getByTestId('routine-item-rt-wh'));
    await waitFor(() => expect(screen.getByTestId('routine-run-history')).toBeInTheDocument());
    expect(screen.getAllByTestId(/^routine-run-row-/)).toHaveLength(10);

    // Expand run row to see output/error
    await userEvent.click(screen.getByTestId('routine-run-toggle-run-2'));
    expect(screen.getByTestId('routine-run-output-run-2')).toHaveTextContent(
      'Timeout contacting webhook target',
    );

    // Webhook Copied ✓ green morph for 1.5s
    const copyUrlBtn = await waitFor(() => screen.getByTestId('routine-webhook-copy-url'));
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await userEvent.click(copyUrlBtn);
    await waitFor(() => expect(copyUrlBtn).toHaveAttribute('data-copied', 'true'));
    expect(copyUrlBtn).toHaveTextContent('Copied ✓');
    act(() => {
      vi.advanceTimersByTime(1550);
    });
    expect(copyUrlBtn).toHaveAttribute('data-copied', 'false');
    vi.useRealTimers();

    // Test button busy spinner + inline status
    let resolveRun!: () => void;
    vi.spyOn(api, 'runAgentAutomationNow').mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveRun = () => resolve(null);
        }),
    );
    const testBtn = screen.getByTestId('routine-action-test');
    await userEvent.click(testBtn);
    expect(testBtn).toBeDisabled();
    await act(async () => {
      resolveRun();
    });
    await waitFor(() => expect(screen.getByTestId('routine-test-status')).toBeInTheDocument());

    // Delete Routine confirmation dialog
    const deleteSpy = vi.spyOn(api, 'deleteAgentAutomation').mockResolvedValue(null);
    await userEvent.click(screen.getByTestId('routine-action-delete'));
    expect(screen.getByTestId('routine-delete-confirm-modal')).toBeInTheDocument();
    expect(deleteSpy).not.toHaveBeenCalled();

    await userEvent.click(screen.getByTestId('routine-delete-confirm-btn'));
    await waitFor(() => expect(deleteSpy).toHaveBeenCalledWith('bot-r', 'rt-wh'));
  });

  it('3. Plugins Marketplace: Yours 5-section view, inline spinners, real OAuth popup + rokbot://oauth/callback parsing, and Uninstall confirmation dialog', async () => {
    // OAuth callback URI parsing
    const cbParsed = parseOAuthCallbackUrl('rokbot://oauth/callback?code=auth-code-9&state=st-99&connectorId=github');
    expect(cbParsed).toEqual({
      ok: true,
      code: 'auth-code-9',
      state: 'st-99',
      connectorId: 'github',
      rawUrl: 'rokbot://oauth/callback?code=auth-code-9&state=st-99&connectorId=github',
    });

    vi.spyOn(api, 'getPluginMarketplace').mockResolvedValue({
      ok: true,
      items: [
        {
          id: 'github-sync',
          name: { zh: 'GitHub 同步', en: 'GitHub Sync' },
          description: { zh: '同步仓库与 PR', en: 'Sync repos and PRs' },
          version: '1.2.0',
          author: 'RokBot',
          icon: 'code',
          category: 'development',
          installed: true,
          enabled: true,
          permissions: ['oauth'],
        },
        {
          id: 'theme-nord',
          name: { zh: 'Nord 主题', en: 'Nord Theme' },
          description: { zh: '冷色调主题', en: 'Cool Nord palette' },
          version: '1.0.0',
          author: 'RokBot',
          icon: 'sparkles',
          category: 'ui',
          installed: false,
          enabled: false,
        },
      ],
    });
    vi.spyOn(api, 'listPlugins').mockResolvedValue({
      ok: true,
      machines: [
        {
          machineId: 'local',
          hostname: 'local',
          platform: 'darwin',
          connected: true,
          plugins: [
            {
              id: 'github-sync',
              name: 'GitHub Sync',
              description: 'Sync repos and PRs',
              version: '1.2.0',
              enabled: true,
              running: true,
              hasUi: false,
            },
            {
              id: 'custom-notes',
              name: 'Custom Notes',
              description: 'Local custom notes',
              version: '0.1.0',
              enabled: true,
              running: true,
              hasUi: false,
            },
          ],
        },
      ],
    });
    vi.spyOn(api, 'listConnectors').mockResolvedValue([
      { id: 'mcp-git', name: 'Git MCP', kind: 'mcp-stdio', category: 'local', enabled: true, status: 'connected' } as never,
    ]);
    vi.spyOn(api, 'listConnectorAccounts').mockResolvedValue([]);

    // Real OAuth popup flow without mode: 'demo'
    const beginOAuthSpy = vi.spyOn(api, 'beginConnectorOAuth').mockResolvedValue({
      ok: true,
      authorizeUrl: 'https://github.com/login/oauth/authorize?client_id=abc&state=st-42',
      state: 'st-42',
    });
    const connectAccountSpy = vi.spyOn(api, 'connectConnectorAccount').mockResolvedValue({
      id: 'acct-gh',
      connectorId: 'github-sync',
      label: 'GitHub Sync Account',
      status: 'active',
    } as never);

    const fakePopup = { closed: false, close: vi.fn() } as unknown as Window;
    const openSpy = vi.spyOn(window, 'open').mockReturnValue(fakePopup);

    render(<PluginMarketplacePanel />);
    const connectBtn = await waitFor(() => screen.getByTestId('plugin-connect-github-sync'));
    await userEvent.click(connectBtn);

    await waitFor(() => expect(beginOAuthSpy).toHaveBeenCalledWith('github-sync', expect.any(Object)));
    expect(openSpy).toHaveBeenCalledWith(
      'https://github.com/login/oauth/authorize?client_id=abc&state=st-42',
      'rokbot-oauth',
      expect.any(String),
    );

    // Complete OAuth via rokbot://oauth/callback dispatch
    act(() => {
      dispatchRokBotOAuthCallbackUrl('rokbot://oauth/callback?code=gh-code-1&state=st-42');
    });

    await waitFor(() => {
      expect(connectAccountSpy).toHaveBeenCalledWith(
        'github-sync',
        expect.objectContaining({ code: 'gh-code-1', state: 'st-42' }),
      );
    });
    expect(connectAccountSpy).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ mode: 'demo' }),
    );

    // Uninstall confirmation dialog
    const uninstallSpy = vi.spyOn(api, 'uninstallPlugin').mockResolvedValue(undefined);
    await userEvent.click(screen.getByTestId('plugin-uninstall-github-sync'));
    expect(screen.getByTestId('plugin-uninstall-confirm-modal')).toBeInTheDocument();
    expect(uninstallSpy).not.toHaveBeenCalled();

    await userEvent.click(screen.getByTestId('plugin-uninstall-confirm-btn'));
    await waitFor(() => expect(uninstallSpy).toHaveBeenCalledWith('github-sync'));

    // Unified 5-section Yours view
    await userEvent.click(screen.getByTestId('plugins-tab-yours'));
    expect(screen.getByTestId('plugins-yours-view')).toBeInTheDocument();
    expect(screen.getByTestId('yours-section-oauth')).toBeInTheDocument();
    expect(screen.getByTestId('yours-section-installed')).toBeInTheDocument();
    expect(screen.getByTestId('yours-section-custom')).toBeInTheDocument();
    expect(screen.getByTestId('yours-section-mcp')).toBeInTheDocument();
    expect(screen.getByTestId('yours-section-runtime')).toBeInTheDocument();
  });

  it('4a. Usage scrub tooltip, Library preview modal (image lightbox, audio, PDF, text), and Appearance mini-chat cards + live Bot Color preview', async () => {
    vi.spyOn(api, 'getUsageReport').mockResolvedValue({
      range: '7d',
      totals: { input: 300, output: 200, total: 500, requests: 5, cacheHitRate: 0.4 },
      buckets: [
        { start: '2026-12-01', end: '2026-12-02', input: 100, output: 50, total: 150, requests: 2 },
        { start: '2026-12-02', end: '2026-12-03', input: 200, output: 150, total: 350, requests: 3 },
      ],
      dimensions: { model: [], agent: [] },
    } as unknown as UsageReportResponse);

    render(<UsageSettingsPanel />);
    await waitFor(() => expect(screen.getByTestId('usage-svg-chart')).toBeInTheDocument());
    expect(screen.queryByTestId('usage-scrub-tooltip')).not.toBeInTheDocument();

    fireEvent.pointerDown(screen.getByTestId('usage-bar-1'), { clientX: 40 });
    expect(screen.getByTestId('usage-scrub-tooltip')).toHaveTextContent('2026-12-02');
    expect(screen.getByTestId('usage-scrub-tooltip')).toHaveTextContent('350');

    cleanup();

    // Library tappable previews: Image -> Lightbox, Audio -> AudioNowPlayingModal, Text/PDF -> DocumentPreviewModal
    const libFiles: LibraryFile[] = [
      { name: 'photo.png', path: 'photo.png', etag: 'e1', sizeBytes: 1024, contentType: 'image/png', updatedAtMs: 1000 },
      { name: 'voice.mp3', path: 'voice.mp3', etag: 'e2', sizeBytes: 2048, contentType: 'audio/mpeg', updatedAtMs: 1000 },
      { name: 'notes.txt', path: 'notes.txt', etag: 'e3', sizeBytes: 512, contentType: 'text/plain', updatedAtMs: 1000 },
      { name: 'spec.pdf', path: 'spec.pdf', etag: 'e4', sizeBytes: 4096, contentType: 'application/pdf', updatedAtMs: 1000 },
    ];
    vi.spyOn(api, 'listLibraryFiles').mockResolvedValue({
      files: libFiles,
      totalBytes: 7680,
      canEdit: true,
    });
    vi.spyOn(api, 'downloadLibraryFileBase64').mockImplementation(async (_aid, name) => {
      if (name === 'notes.txt') return btoa('Hello Library Preview');
      return 'QUJD';
    });

    render(<LibrarySubTab agentId="bot-lib" />);
    await waitFor(() => expect(screen.getByTestId('library-file-open-photo.png')).toBeInTheDocument());

    await userEvent.click(screen.getByTestId('library-file-open-photo.png'));
    await waitFor(() => expect(useUiStore.getState().lightbox?.images[0]?.name).toBe('photo.png'));

    await userEvent.click(screen.getByTestId('library-file-open-voice.mp3'));
    await waitFor(() => expect(screen.getByTestId('audio-now-playing-modal')).toBeInTheDocument());
    await userEvent.click(screen.getByTestId('audio-now-playing-modal-close'));

    await userEvent.click(screen.getByTestId('library-file-open-notes.txt'));
    await waitFor(() => expect(screen.getByTestId('doc-preview-text')).toHaveTextContent('Hello Library Preview'));
    await userEvent.click(screen.getByTestId('document-preview-modal-close'));

    await userEvent.click(screen.getByTestId('library-file-open-spec.pdf'));
    await waitFor(() => expect(screen.getByTestId('doc-preview-pdf')).toBeInTheDocument());
  });

  it('4b. Confirmation dialogs (Sign Out, Remove Account, Clear Learned Habits), Change Password visibility + Revoke other devices, and Appearance 3 mini-chat cards + live Bot Color preview', async () => {
    const bot = makeAgent('bot-color', 'TintBot', { avatarColor: '#10B981' });
    useRosterStore.setState({ agents: [bot], selectedAgentId: 'bot-color' });

    const logoutSpy = vi.spyOn(useSessionStore.getState(), 'logout').mockResolvedValue(undefined);
    const removeSpy = vi.spyOn(useSessionStore.getState(), 'removeAccount').mockResolvedValue(undefined);
    const updateSettingsSpy = vi
      .spyOn(useSessionStore.getState(), 'updateHostSettings')
      .mockImplementation(async (patch) => {
        useSessionStore.setState((s) => ({ hostSettings: { ...s.hostSettings, ...patch } }));
      });
    const changePwSpy = vi.spyOn(api, 'changePassword').mockResolvedValue({ ok: true, revokedDevicesCount: 2 });

    const { unmount: unmountAppearance } = render(<AppearanceSettingsPanel />);

    // 3 visual Light / Dark / System mini-chat preview cards
    expect(screen.getByTestId('appearance-preview-card-light')).toBeInTheDocument();
    expect(screen.getByTestId('appearance-preview-card-dark')).toBeInTheDocument();
    expect(screen.getByTestId('appearance-preview-card-auto')).toBeInTheDocument();

    // Live Bot Color preview updates dynamically
    expect(screen.getByTestId('appearance-bot-color-preview')).toHaveAttribute(
      'data-bot-color-enabled',
      'false',
    );
    await userEvent.click(screen.getByTestId('settings-bot-color-switch'));
    await waitFor(() => expect(updateSettingsSpy).toHaveBeenCalledWith({ botColorInChatEnabled: true }));
    expect(screen.getByTestId('appearance-bot-color-preview')).toHaveAttribute(
      'data-bot-color-enabled',
      'true',
    );
    unmountAppearance();

    render(<AccountSettingsPanel />);

    // Sign Out confirm dialog
    await userEvent.click(screen.getByTestId('settings-logout-btn'));
    expect(screen.getByTestId('confirm-signout-modal')).toBeInTheDocument();
    expect(logoutSpy).not.toHaveBeenCalled();
    await userEvent.click(screen.getByTestId('confirm-signout-confirm-btn'));
    expect(logoutSpy).toHaveBeenCalledWith(false);

    // Account Manage -> Remove Account confirm dialog + Change Password
    await userEvent.click(screen.getByTestId('account-manage-btn'));
    await userEvent.click(screen.getByTestId('account-remove-acc-2'));
    expect(screen.getByTestId('confirm-remove-account-modal')).toBeInTheDocument();
    expect(removeSpy).not.toHaveBeenCalled();
    await userEvent.click(screen.getByTestId('confirm-remove-account-confirm-btn'));
    await waitFor(() => expect(removeSpy).toHaveBeenCalledWith('acc-2'));

    // Change Password eye toggles + Revoke other devices checkbox
    await userEvent.click(screen.getByTestId('account-change-password-btn'));
    const curInput = screen.getByTestId('change-pw-current-input') as HTMLInputElement;
    const newInput = screen.getByTestId('change-pw-new-input') as HTMLInputElement;
    const confirmInput = screen.getByTestId('change-pw-confirm-input') as HTMLInputElement;
    expect(curInput.type).toBe('password');
    await userEvent.click(screen.getByTestId('change-pw-current-toggle'));
    expect(curInput.type).toBe('text');
    await userEvent.click(screen.getByTestId('change-pw-new-toggle'));
    expect(newInput.type).toBe('text');
    await userEvent.click(screen.getByTestId('change-pw-confirm-toggle'));
    expect(confirmInput.type).toBe('text');

    await userEvent.type(curInput, 'old-pass-1');
    await userEvent.type(newInput, 'new-pass-2');
    await userEvent.type(confirmInput, 'new-pass-2');
    await userEvent.click(screen.getByTestId('change-pw-revoke-others-toggle'));
    await userEvent.click(screen.getByTestId('change-pw-submit-btn'));

    await waitFor(() => expect(changePwSpy).toHaveBeenCalledWith('old-pass-1', 'new-pass-2', true));

    cleanup();

    // AccountSwitcherModal Remove Account confirm dialog
    useUiStore.setState({ accountSwitcherOpen: true });
    render(<AccountSwitcherModal />);
    await userEvent.click(screen.getByTestId('switcher-remove-acc-2'));
    expect(screen.getByTestId('switcher-confirm-remove-modal')).toBeInTheDocument();
    await userEvent.click(screen.getByTestId('switcher-confirm-remove-confirm-btn'));
    await waitFor(() => expect(removeSpy).toHaveBeenCalledWith('acc-2'));

    cleanup();

    // Suggestions Clear Learned Habits confirm dialog
    vi.spyOn(api, 'getSuggestionsSettings').mockResolvedValue({
      enabled: true,
      aiEnabled: true,
      completionEnabled: true,
      localCompletionEnabled: true,
      learningEnabled: true,
      quickPhrases: [],
      updatedAt: null,
    });
    const reqSpy = vi.spyOn(api.transport, 'request').mockResolvedValue({ status: 200, data: { ok: true }, headers: {} });

    render(<SuggestionsSettingsPanel />);
    const clearBtn = await waitFor(() => screen.getByTestId('suggestions-clear-habits-btn'));
    await userEvent.click(clearBtn);
    expect(screen.getByTestId('confirm-clear-habits-modal')).toBeInTheDocument();
    expect(reqSpy).not.toHaveBeenCalled();

    await userEvent.click(screen.getByTestId('confirm-clear-habits-confirm-btn'));
    await waitFor(() =>
      expect(reqSpy).toHaveBeenCalledWith({
        method: 'DELETE',
        path: '/local/suggestions/habits',
      }),
    );
  });
});
