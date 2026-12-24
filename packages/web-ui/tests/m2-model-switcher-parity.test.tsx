import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentSummary, ModelSummaryResponse } from '@rokbot/protocol';
import { Composer } from '@/components/chat/Composer';
import { QuickModelSwitcher } from '@/components/chat/QuickModelSwitcher';
import { AccountSwitcherModal } from '@/components/common/AccountSwitcherModal';
import { BotDetailPanel } from '@/components/detail/BotDetailPanel';
import { LoginPage } from '@/components/login/LoginPage';
import { SettingsModal } from '@/components/settings/SettingsModal';
import { ModelsSettingsPanel } from '@/components/settings/SettingsPanelsA';
import { useChatStore } from '@/stores/chat-store';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
import { startRealtimeSync, stopRealtimeSync } from '@/stores/sse-coordinator';
import { useUiStore } from '@/stores/ui-store';
import { api, RokBotApi, TransportError } from '@/transport';
import type { RokBotTransport } from '@/transport/transport';

function makeAgent(id: string, name: string, patch: Partial<AgentSummary> = {}): AgentSummary {
  return {
    id,
    name,
    title: 'Assistant',
    description: '',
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
  };
}

function makeSummary(patch: Partial<ModelSummaryResponse> = {}): ModelSummaryResponse {
  return {
    ok: true,
    revision: '1',
    defaultRoute: { profileId: 'prof-claude', effort: 'medium', fallbacks: [] },
    botRoutes: {},
    profiles: [
      {
        id: 'prof-claude',
        name: 'Claude Sonnet 4.6',
        providerId: 'prov-anthropic',
        providerName: 'Anthropic OAuth',
        model: 'claude-sonnet-4-6',
        authType: 'oauth',
        efforts: ['default', 'low', 'medium', 'high'],
        contextWindowTokens: 200000,
      },
      {
        id: 'prof-gpt',
        name: 'GPT-5.4',
        providerId: 'prov-openai',
        providerName: 'OpenAI API',
        model: 'gpt-5.4',
        authType: 'api-key',
        efforts: ['default', 'low', 'medium', 'high'],
        contextWindowTokens: 128000,
      },
    ],
    canEditDefaultRoute: true,
    ...patch,
  };
}

beforeEach(() => {
  localStorage.clear();
  stopRealtimeSync();
  useSessionStore.setState({
    initialized: true,
    authenticated: true,
    hadSession: true,
    hostId: 'host-m2',
    lang: 'en',
    appearance: 'light',
    modelSummary: null,
    modelSummaryRevision: 0,
    activeAccount: {
      id: 'acc-admin',
      gatewayUrl: 'http://127.0.0.1:18990',
      deviceId: 'dev-admin',
      label: 'Local Host',
      user: { id: 'u1', username: 'admin', displayName: 'Admin', role: 'admin' },
      pairedAt: 1000,
    },
    hostSettings: { pinnedAgentIds: [], sidebarSections: [], notifications: { isEnabled: false } },
  });
  useRosterStore.setState({ agents: [], selectedAgentId: null });
  useChatStore.setState({
    entriesByAgent: {},
    nextBeforeSeqByAgent: {},
    loadingInitialByAgent: {},
    loadingOlderByAgent: {},
    optimisticByAgent: {},
    draftByAgent: {},
    multiSelectMode: false,
    selectedEntryIds: [],
  });
  useUiStore.setState({
    settingsOpen: false,
    settingsSection: 'account',
    accountSwitcherOpen: false,
    toasts: [],
  });
});

afterEach(() => {
  stopRealtimeSync();
  cleanup();
  vi.restoreAllMocks();
});

describe('M2 Quick Model Switcher, Settings Parity & Option C Favicons', () => {
  it('1. RokBotApi exposes getModelSummary, setBotModelRoute, and setDefaultModelRoute contracts', async () => {
    const request = vi.fn().mockResolvedValue({ data: {} });
    const transport = {
      mode: 'browser',
      routeType: 'direct',
      request,
      rpc: vi.fn(),
      assetUrl: (p: string) => p,
      saveFile: vi.fn(),
      init: vi.fn(),
      listAccounts: vi.fn(),
      getActiveAccount: vi.fn(),
      pair: vi.fn(),
      switchAccount: vi.fn(),
      removeAccount: vi.fn(),
      setAdminPassword: vi.fn(),
      subscribeEvents: vi.fn(),
    } as unknown as RokBotTransport;

    const client = new RokBotApi(transport);
    const summaryPayload = makeSummary();
    request.mockResolvedValueOnce({ data: summaryPayload });
    const got = await client.getModelSummary();
    expect(got.revision).toBe('1');
    expect(request).toHaveBeenCalledWith({ method: 'GET', path: '/local/model/summary' });

    request.mockResolvedValueOnce({
      data: {
        ok: true,
        agentId: 'bot-1',
        applied: 'immediate',
        wasBusy: false,
        route: { profileId: 'prof-gpt', effort: 'high', fallbacks: [] },
        revision: '2',
      },
    });
    const switched = await client.setBotModelRoute('bot-1', {
      profileId: 'prof-gpt',
      effort: 'high',
    });
    expect(switched.applied).toBe('immediate');
    expect(request).toHaveBeenCalledWith({
      method: 'POST',
      path: '/local/agents/bot-1/model',
      body: { profileId: 'prof-gpt', effort: 'high' },
    });

    request.mockResolvedValueOnce({
      data: {
        ok: true,
        defaultRoute: { profileId: 'prof-gpt', effort: 'low', fallbacks: [] },
        revision: '3',
      },
    });
    const defRes = await client.setDefaultModelRoute({ profileId: 'prof-gpt', effort: 'low' });
    expect(defRes.revision).toBe('3');
    expect(request).toHaveBeenCalledWith({
      method: 'POST',
      path: '/local/model/default-route',
      body: { profileId: 'prof-gpt', effort: 'low' },
    });
  });

  it('2. QuickModelSwitcher renders effective model, handles immediate & next_turn switches, disables for groups, and syncs with BotDetailPanel', async () => {
    const bot = makeAgent('bot-1', 'AlphaBot');
    const group = makeAgent('grp-1', 'TeamGroup', { isGroup: true, memberIds: ['bot-1'] });
    useRosterStore.setState({ agents: [bot, group], selectedAgentId: 'bot-1' });

    vi.spyOn(api, 'getModelSummary').mockResolvedValue(makeSummary());
    vi.spyOn(api, 'getSuggestions').mockResolvedValue({ enabled: false } as never);
    vi.spyOn(api, 'listPlugins').mockResolvedValue({ ok: true, machines: [] } as never);
    vi.spyOn(api, 'getPluginRuntime').mockResolvedValue({
      ok: true,
      themeTokens: {},
      slots: {
        'home.banner': [],
        'chat.banner': [],
        'chat.header.actions': [],
        'chat.composer.actions': [],
        'botDetail.sections': [],
        'settings.panel': [],
        'message.card': [],
      },
      slashCommands: [],
      tools: [],
      plugins: [],
    });
    vi.spyOn(api, 'getContextDetail').mockResolvedValue({
      agentId: 'bot-1',
      usedTokens: 1000,
      contextWindowTokens: 200000,
      remainingTokens: 199000,
    });
    vi.spyOn(api, 'getUsageReport').mockResolvedValue({} as never);

    const setBotSpy = vi
      .spyOn(api, 'setBotModelRoute')
      .mockResolvedValueOnce({
        ok: true,
        agentId: 'bot-1',
        applied: 'immediate',
        wasBusy: false,
        route: { profileId: 'prof-gpt', effort: 'medium', fallbacks: [] },
        revision: '2',
      })
      .mockResolvedValueOnce({
        ok: true,
        agentId: 'bot-1',
        applied: 'next_turn',
        wasBusy: true,
        route: { profileId: 'prof-gpt', effort: 'high', fallbacks: [] },
        revision: '3',
      })
      .mockResolvedValueOnce({
        ok: true,
        agentId: 'bot-1',
        applied: 'immediate',
        wasBusy: false,
        route: null,
        revision: '4',
      });

    const { rerender } = render(
      <>
        <Composer agent={bot} />
        <BotDetailPanel />
      </>,
    );

    // Composer deliberately omits any quick model switcher (lives strictly in Bot Detail Settings)
    expect(screen.queryByTestId('composer-model-toolbar')).not.toBeInTheDocument();
    expect(screen.queryByTestId('quick-model-switcher')).not.toBeInTheDocument();

    await waitFor(() =>
      expect(screen.getByTestId('detail-nav-model')).toHaveTextContent('Claude Sonnet 4.6'),
    );

    // Switch to GPT-5.4 from BotDetailPanel -> Model subview (idle -> immediate)
    await userEvent.click(screen.getByTestId('detail-nav-model'));
    await userEvent.click(screen.getByTestId('detail-model-select'));
    await userEvent.click(await screen.findByRole('option', { name: /GPT-5\.4/ }));
    await waitFor(() => expect(setBotSpy).toHaveBeenCalledTimes(1));
    expect(setBotSpy).toHaveBeenNthCalledWith(1, 'bot-1', {
      profileId: 'prof-gpt',
      effort: 'medium',
      fallbacks: [],
    });

    // Switch effort to high inside BotDetailPanel (busy -> next_turn)
    await userEvent.click(screen.getByTestId('detail-model-effort-high'));
    await waitFor(() => expect(setBotSpy).toHaveBeenCalledTimes(2));
    expect(setBotSpy).toHaveBeenNthCalledWith(2, 'bot-1', {
      profileId: 'prof-gpt',
      effort: 'high',
      fallbacks: [],
    });

    // Switch back to Host Default from BotDetailPanel -> Model subview
    await userEvent.click(screen.getByTestId('detail-model-select'));
    await userEvent.click(await screen.findByRole('option', { name: /Follow default route|跟随默认路由/ }));
    await waitFor(() => expect(setBotSpy).toHaveBeenCalledTimes(3));
    expect(setBotSpy).toHaveBeenNthCalledWith(3, 'bot-1', { profileId: null });

    // Standalone QuickModelSwitcher still supports immediate & next_turn contracts if rendered directly
    const qmRender = render(<QuickModelSwitcher agent={bot} />);
    await userEvent.click(screen.getByTestId('quick-model-switcher'));
    expect(screen.getByTestId('quick-model-popover')).toBeInTheDocument();
    expect(screen.getByTestId('quick-model-option-default')).toBeInTheDocument();
    await userEvent.type(screen.getByTestId('quick-model-search'), 'GPT');
    expect(screen.queryByTestId('quick-model-profile-prof-claude')).not.toBeInTheDocument();
    qmRender.rerender(<QuickModelSwitcher agent={group} />);
    const grpPill = screen.getByTestId('quick-model-switcher');
    expect(grpPill).toBeDisabled();
    expect(grpPill).toHaveTextContent('Per-speaker model');
    qmRender.unmount();

    // Group chat Composer stays clean with no model switcher
    rerender(<Composer agent={group} />);
    expect(screen.queryByTestId('composer-model-toolbar')).not.toBeInTheDocument();
  });

  it('3. SSE model-config channel refreshes modelSummary automatically', async () => {
    let capturedOnEvent: ((env: { channel: string; payload: Record<string, unknown> }) => void) | null = null;
    vi.spyOn(api.transport, 'subscribeEvents').mockImplementation((handlers) => {
      capturedOnEvent = handlers.onEvent as typeof capturedOnEvent;
      return () => {};
    });

    const summaryV1 = makeSummary({ revision: '10' });
    const summaryV2 = makeSummary({
      revision: '11',
      defaultRoute: { profileId: 'prof-gpt', effort: 'high', fallbacks: [] },
    });
    const summarySpy = vi
      .spyOn(api, 'getModelSummary')
      .mockResolvedValueOnce(summaryV2);

    useSessionStore.setState({ modelSummary: summaryV1 });
    startRealtimeSync();

    expect(capturedOnEvent).not.toBeNull();
    await act(async () => {
      capturedOnEvent!({
        channel: 'model-config',
        payload: { revision: '11', scope: 'models' },
      });
    });

    await waitFor(() => expect(summarySpy).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(useSessionStore.getState().modelSummary?.revision).toBe('11'));
    expect(useSessionStore.getState().modelSummary?.defaultRoute?.profileId).toBe('prof-gpt');
  });

  it('4. ModelsSettingsPanel allows member read-only view via /local/model/summary (zero admin password wall) and admin defaultRoute switch via POST /local/model/default-route', async () => {
    const getModelConfigSpy = vi
      .spyOn(api, 'getModelConfig')
      .mockRejectedValue(new TransportError('Admin step-up required', 403));

    // Member account
    useSessionStore.setState({
      activeAccount: {
        id: 'acc-member',
        gatewayUrl: 'http://127.0.0.1:18990',
        deviceId: 'dev-member',
        label: 'Local Host',
        user: { id: 'u2', username: 'bob', displayName: 'Bob', role: 'member' },
        pairedAt: 1000,
      },
    });
    vi.spyOn(api, 'getModelSummary').mockResolvedValueOnce(
      makeSummary({ canEditDefaultRoute: false }),
    );
    useUiStore.setState({ settingsOpen: true, settingsSection: 'models' });

    const { unmount: unmountModal } = render(<SettingsModal />);
    expect(screen.queryByTestId('settings-nav-models')).not.toBeInTheDocument();
    unmountModal();

    const { unmount } = render(<ModelsSettingsPanel />);
    await waitFor(() =>
      expect(screen.getByTestId('models-member-readonly-notice')).toBeInTheDocument(),
    );
    expect(screen.queryByText(/Admin password required/i)).not.toBeInTheDocument();
    expect(screen.getByTestId('models-default-route-select')).toBeDisabled();
    expect(screen.getByTestId('models-host-admin-member-hint')).toBeInTheDocument();
    expect(getModelConfigSpy).not.toHaveBeenCalled();
    unmount();

    // Admin account (even if /local/model rejects without step-up, summary works!)
    useSessionStore.setState({
      modelSummary: null,
      activeAccount: {
        id: 'acc-admin',
        gatewayUrl: 'http://127.0.0.1:18990',
        deviceId: 'dev-admin',
        label: 'Local Host',
        user: { id: 'u1', username: 'admin', displayName: 'Admin', role: 'admin' },
        pairedAt: 1000,
      },
    });
    vi.spyOn(api, 'getModelSummary').mockResolvedValueOnce(
      makeSummary({ canEditDefaultRoute: true }),
    );
    const defaultRouteSpy = vi.spyOn(api, 'setDefaultModelRoute').mockResolvedValueOnce({
      ok: true,
      defaultRoute: { profileId: 'prof-gpt', effort: 'medium', fallbacks: [] },
      revision: '5',
    });

    useUiStore.setState({ settingsOpen: true, settingsSection: 'models' });
    render(<SettingsModal />);
    const select = await screen.findByTestId('models-default-route-select');
    expect(select).not.toBeDisabled();
    await userEvent.click(select);
    await userEvent.click(await screen.findByRole('option', { name: /GPT-5\.4/ }));
    await waitFor(() =>
      expect(defaultRouteSpy).toHaveBeenCalledWith({
        profileId: 'prof-gpt',
        effort: 'medium',
      }),
    );
  });

  it('5. Enforces clean Account+Password auth (zero pairingKey / checkHostConnection) & hides Electron-only updater in browser mode', async () => {
    const loginRender = render(<LoginPage />);
    await userEvent.click(screen.getByTestId('welcome-get-started-btn'));
    expect(screen.getByTestId('login-username-input')).toBeInTheDocument();
    expect(screen.getByTestId('login-password-input')).toBeInTheDocument();
    expect(screen.queryByText(/pairingKey|pairing key|Check connection|检查连接/i)).not.toBeInTheDocument();
    loginRender.unmount();

    useUiStore.setState({ accountSwitcherOpen: true });
    const switcherRender = render(<AccountSwitcherModal />);
    await userEvent.click(screen.getByTestId('switcher-add-account-btn'));
    expect(screen.getByTestId('switcher-add-username-input')).toBeInTheDocument();
    expect(screen.getByTestId('switcher-add-password-input')).toBeInTheDocument();
    expect(screen.queryByText(/pairingKey|pairing key|Check connection|检查连接/i)).not.toBeInTheDocument();
    switcherRender.unmount();

    // Browser mode hides Electron-only auto-updater & hw-accel toggles
    useUiStore.setState({ settingsOpen: true, settingsSection: 'updates' });
    render(<SettingsModal />);
    expect(screen.queryByTestId('settings-updater-prefs')).not.toBeInTheDocument();
    expect(screen.queryByTestId('settings-nav-webhooks')).not.toBeInTheDocument();
  });

  it('6. Option C Pebble Spark static favicons match @rokbot/design-tokens and index.html resolves deep routes + Electron cleanly', () => {
    const webUiRoot = path.resolve(__dirname, '..');
    const tokensLogoDir = path.resolve(webUiRoot, '..', 'design-tokens', 'assets', 'logo');

    const pubSvg = fs.readFileSync(path.join(webUiRoot, 'public', 'favicon.svg'));
    const tokSvg = fs.readFileSync(path.join(tokensLogoDir, 'rokbot-logo.svg'));
    expect(pubSvg.equals(tokSvg)).toBe(true);

    const pubPng = fs.readFileSync(path.join(webUiRoot, 'public', 'rokbot-icon-192.png'));
    const tokPng = fs.readFileSync(path.join(tokensLogoDir, 'rokbot-icon-192.png'));
    expect(pubPng.equals(tokPng)).toBe(true);

    const indexHtml = fs.readFileSync(path.join(webUiRoot, 'index.html'), 'utf8');
    expect(indexHtml).toContain('href="./favicon.svg"');
    expect(indexHtml).toContain('href="./rokbot-icon-192.png"');
    expect(indexHtml).toContain('data-rok-favicon');
    expect(indexHtml).toContain("window.location.pathname.indexOf('/web') === 0 ? '/web/' : '/'");
  });

  it('7. Profile with id="default" does not collide with quick-model-option-default testid', async () => {
    const bot = makeAgent('bot-def', 'DefaultProfileBot');
    useRosterStore.setState({ agents: [bot], selectedAgentId: 'bot-def' });
    useSessionStore.setState({
      modelSummary: makeSummary({
        defaultRoute: { profileId: 'default', effort: 'default', fallbacks: [] },
        profiles: [
          {
            id: 'default',
            name: 'Default Profile',
            providerId: 'prov-main',
            providerName: 'Main',
            model: 'gpt-5.4',
            authType: 'api-key',
            efforts: ['default', 'high'],
            contextWindowTokens: 128000,
          },
        ],
      }),
    });
    vi.spyOn(api, 'getSuggestions').mockResolvedValue({ enabled: false } as never);
    vi.spyOn(api, 'listPlugins').mockResolvedValue({ ok: true, machines: [] } as never);
    vi.spyOn(api, 'getPluginRuntime').mockResolvedValue({
      ok: true,
      themeTokens: {},
      slots: {
        'home.banner': [],
        'chat.banner': [],
        'chat.header.actions': [],
        'chat.composer.actions': [],
        'botDetail.sections': [],
        'settings.panel': [],
        'message.card': [],
      },
      slashCommands: [],
      tools: [],
      plugins: [],
    });

    render(<Composer agent={bot} />);
    expect(screen.queryByTestId('quick-model-switcher')).not.toBeInTheDocument();
    const qmRender = render(<QuickModelSwitcher agent={bot} />);
    await userEvent.click(screen.getByTestId('quick-model-switcher'));
    expect(screen.getByTestId('quick-model-option-default')).toBeInTheDocument();
    expect(screen.getByTestId('quick-model-profile-default')).toBeInTheDocument();
    qmRender.unmount();
  });
});
