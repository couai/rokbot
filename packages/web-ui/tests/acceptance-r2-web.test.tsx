import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentSummary, ModelSummaryResponse } from '@rokbot/protocol';
import { QuickModelSwitcher } from '@/components/chat/QuickModelSwitcher';
import { AccountSwitcherModal } from '@/components/common/AccountSwitcherModal';
import { LoginPage } from '@/components/login/LoginPage';
import { SettingsModal } from '@/components/settings/SettingsModal';
import { ModelsSettingsPanel } from '@/components/settings/SettingsPanelsA';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import { api } from '@/transport';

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

const SAMPLE_SUMMARY: ModelSummaryResponse = {
  ok: true,
  revision: '7',
  defaultRoute: { profileId: 'prof-claude', effort: 'default', fallbacks: [] },
  botRoutes: {},
  profiles: [
    {
      id: 'prof-claude',
      name: 'Claude Sonnet 4.6',
      providerId: 'prov-ant',
      providerName: 'Anthropic OAuth',
      model: 'claude-sonnet-4-6',
      authType: 'oauth',
      efforts: ['default', 'low', 'medium', 'high'],
      contextWindowTokens: 200_000,
    },
    {
      id: 'prof-gpt',
      name: 'GPT-5.4',
      providerId: 'prov-oai',
      providerName: 'OpenAI API',
      model: 'gpt-5.4',
      authType: 'api-key',
      efforts: ['default', 'medium', 'high'],
      contextWindowTokens: 400_000,
    },
  ],
  canEditDefaultRoute: true,
};

describe('Acceptance R1+R2: Web UI Quick Model Switcher, Member Read-Only Models, Clean Auth & Option C Branding', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.restoreAllMocks();
    useSessionStore.setState({
      initialized: true,
      authenticated: true,
      hostId: 'host-r2',
      lang: 'en',
      appearance: 'light',
      connectionState: 'open',
      activeAccount: {
        id: 'acc-admin',
        gatewayUrl: 'http://127.0.0.1:18990',
        token: 'tok-admin',
        hostId: 'host-r2',
        user: {
          id: 'u-admin',
          username: 'admin',
          displayName: 'Boss',
          role: 'admin',
        },
      } as never,
      accounts: [],
      savedAccounts: [],
      profile: { displayName: 'Boss', avatarDataUrl: null },
      modelSummary: SAMPLE_SUMMARY,
      hostSettings: { pinnedAgentIds: [], sidebarSections: [], notifications: { isEnabled: false } },
    });
    useUiStore.setState({
      settingsOpen: false,
      settingsSection: 'account',
      accountSwitcherOpen: false,
      toasts: [],
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('QuickModelSwitcher renders OAuth/API badges, switches idle bot immediately, displays next_turn badge when busy, and disables group chats', async () => {
    const switchBotSpy = vi.fn().mockResolvedValue({
      ok: true,
      agentId: 'bot-1',
      applied: 'immediate',
      wasBusy: false,
      route: { profileId: 'prof-gpt', effort: 'default', fallbacks: [] },
      revision: '8',
    });
    useSessionStore.setState({ switchBotModelRoute: switchBotSpy });

    const idleBot = makeAgent('bot-1', 'Alpha');
    const { rerender } = render(<QuickModelSwitcher agent={idleBot} />);

    const trigger = screen.getByTestId('quick-model-switcher');
    expect(trigger).toHaveTextContent('Claude Sonnet 4.6');
    expect(screen.getByTestId('quick-model-auth-badge')).toHaveTextContent('OAuth');
    expect(screen.getByTestId('quick-model-origin-badge')).toHaveTextContent('Inherited default');

    fireEvent.click(trigger);
    expect(screen.getByTestId('quick-model-popover')).toBeInTheDocument();
    expect(screen.getByTestId('quick-model-option-default')).toBeInTheDocument();

    fireEvent.click(screen.getByText('GPT-5.4'));
    await waitFor(() => {
      expect(switchBotSpy).toHaveBeenCalledWith('bot-1', {
        profileId: 'prof-gpt',
        effort: 'default',
      });
    });
    expect(await screen.findByTestId('quick-model-apply-notice')).toHaveAttribute('data-applied', 'immediate');

    // Busy bot returns applied: 'next_turn'
    const nextTurnSpy = vi.fn().mockResolvedValue({
      ok: true,
      agentId: 'bot-1',
      applied: 'next_turn',
      wasBusy: true,
      route: { profileId: 'prof-claude', effort: 'default', fallbacks: [] },
      revision: '9',
    });
    useSessionStore.setState({ switchBotModelRoute: nextTurnSpy });
    fireEvent.click(screen.getByTestId('quick-model-switcher'));
    fireEvent.click(within(screen.getByTestId('quick-model-popover')).getByText('Claude Sonnet 4.6'));
    await waitFor(() => {
      expect(screen.getByTestId('quick-model-apply-notice')).toHaveAttribute('data-applied', 'next_turn');
    });
    expect(screen.getByTestId('quick-model-apply-notice')).toHaveTextContent('Applied for next turn');

    // Group chat disables switcher
    const groupBot = makeAgent('grp-1', 'Squad', { isGroup: true, memberIds: ['bot-1'] });
    rerender(<QuickModelSwitcher agent={groupBot} />);
    expect(screen.getByTestId('quick-model-switcher')).toBeDisabled();
  });

  it('renders ModelsSettingsPanel read-only for member users via /local/model/summary without admin password blocker, and allows admin default-route switches', async () => {
    const memberSummary: ModelSummaryResponse = {
      ...SAMPLE_SUMMARY,
      canEditDefaultRoute: false,
    };
    const loadMemberSummary = vi.fn().mockResolvedValue(memberSummary);
    const getModelConfigSpy = vi.spyOn(api, 'getModelConfig');

    useSessionStore.setState({
      activeAccount: {
        id: 'acc-mem',
        gatewayUrl: 'http://127.0.0.1:18990',
        token: 'tok-mem',
        hostId: 'host-r2',
        user: { id: 'u-mem', username: 'member1', displayName: 'Member', role: 'member' },
      } as never,
      profile: { displayName: 'Member', avatarDataUrl: null },
      modelSummary: memberSummary,
      loadModelSummary: loadMemberSummary,
    });

    const { unmount } = render(<ModelsSettingsPanel />);
    await waitFor(() => expect(loadMemberSummary).toHaveBeenCalled());

    expect(screen.getByTestId('models-member-readonly-notice')).toBeInTheDocument();
    expect(screen.getByTestId('models-host-admin-member-hint')).toBeInTheDocument();
    expect(screen.queryByText(/Admin password required for model settings/i)).not.toBeInTheDocument();
    expect(screen.getByText('GPT-5.4')).toBeInTheDocument();
    expect(getModelConfigSpy).not.toHaveBeenCalled();

    unmount();

    // Admin user can switch defaultRoute via switchDefaultModelRoute
    const switchDefaultSpy = vi.fn().mockResolvedValue({
      ok: true,
      defaultRoute: { profileId: 'prof-gpt', effort: 'default', fallbacks: [] },
      revision: '10',
    });
    const loadAdminSummary = vi.fn().mockResolvedValue({ ...SAMPLE_SUMMARY, canEditDefaultRoute: true });
    vi.spyOn(api, 'getModelConfig').mockResolvedValue({
      ok: true,
      canConfigureModel: true,
      config: {
        version: 1,
        providers: [],
        profiles: [],
        defaultRoute: SAMPLE_SUMMARY.defaultRoute,
        botRoutes: {},
        scenarioRoutes: {},
      },
      reload: { revision: '7', status: 'applied', error: null, updatedAt: Date.now() },
    } as never);

    useSessionStore.setState({
      activeAccount: {
        id: 'acc-admin',
        gatewayUrl: 'http://127.0.0.1:18990',
        token: 'tok-admin',
        hostId: 'host-r2',
        user: { id: 'u-admin', username: 'admin', displayName: 'Boss', role: 'admin' },
      } as never,
      profile: { displayName: 'Boss', avatarDataUrl: null },
      modelSummary: { ...SAMPLE_SUMMARY, canEditDefaultRoute: true },
      loadModelSummary: loadAdminSummary,
      switchDefaultModelRoute: switchDefaultSpy,
    });

    render(<ModelsSettingsPanel />);
    await waitFor(() => expect(loadAdminSummary).toHaveBeenCalled());
    expect(screen.queryByTestId('models-member-readonly-notice')).not.toBeInTheDocument();
    expect(screen.getByTestId('models-host-admin-link')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /GPT-5\.4/i }));
    await waitFor(() => {
      expect(switchDefaultSpy).toHaveBeenCalledWith({
        profileId: 'prof-gpt',
        effort: 'default',
      });
    });
  });

  it('uses clean account+password auth without pairingKey or connection-check flows in LoginPage and AccountSwitcherModal', () => {
    useSessionStore.setState({ authenticated: false, activeAccount: null });
    const { container: loginContainer, unmount } = render(<LoginPage />);

    // Enter login stage if welcome is shown
    const getStarted = screen.queryByTestId('welcome-get-started-btn') ?? screen.queryByRole('button', { name: /Get Started|Sign In/i });
    if (getStarted) {
      fireEvent.click(getStarted);
    }

    const loginText = loginContainer.textContent ?? '';
    expect(loginText).not.toMatch(/pairing key|pairing code|check connection/i);
    expect(loginContainer.innerHTML).not.toContain('pairingKey');
    expect(loginContainer.innerHTML).not.toContain('checkHostConnection');
    unmount();

    // AccountSwitcherModal also has zero pairing/connection-check
    useSessionStore.setState({ authenticated: true });
    useUiStore.setState({ accountSwitcherOpen: true });
    render(<AccountSwitcherModal />);
    fireEvent.click(screen.getByTestId('switcher-add-account-btn'));
    const form = screen.getByTestId('switcher-add-account-form');
    expect(form.textContent ?? '').not.toMatch(/pairing key|pairing code|check connection/i);
    expect(form.innerHTML).not.toContain('pairingKey');
  });

  it('SettingsModal matches Desktop sections and exposes zero global webhook UI', () => {
    useUiStore.setState({ settingsOpen: true, settingsSection: 'diagnostics' });
    render(<SettingsModal />);
    const modal = screen.getByTestId('settings-modal');
    expect(modal).toBeInTheDocument();
    expect(modal.innerHTML).not.toContain('newWebhookForm');
    expect(modal.textContent ?? '').not.toMatch(/global webhooks/i);
    expect(screen.getByText('Preferences')).toBeInTheDocument();
    expect(screen.getByText('Models & Safety')).toBeInTheDocument();
    expect(screen.getByText('Extensions')).toBeInTheDocument();
    expect(screen.getAllByText('System').length).toBeGreaterThanOrEqual(1);
    expect(screen.getByTestId('settings-nav-models')).toBeInTheDocument();
    expect(screen.getByTestId('settings-nav-diagnostics')).toBeInTheDocument();
  });

  it('ships Option C Pebble Spark favicon assets and /web/ deep-route rewrite in index.html', () => {
    const webUiRoot = path.resolve(__dirname, '..');
    const indexHtml = fs.readFileSync(path.join(webUiRoot, 'index.html'), 'utf8');
    expect(indexHtml).toContain('data-rok-favicon="favicon.svg"');
    expect(indexHtml).toContain('data-rok-favicon="rokbot-icon-192.png"');
    expect(indexHtml).toContain("window.location.pathname.indexOf('/web') === 0 ? '/web/' : '/'");

    const favSvg = fs.readFileSync(path.join(webUiRoot, 'public', 'favicon.svg'), 'utf8');
    expect(favSvg).toContain('<svg');
    expect(favSvg).toContain('#faf7ef');
    expect(fs.existsSync(path.join(webUiRoot, 'public', 'rokbot-icon-192.png'))).toBe(true);
  });
});
