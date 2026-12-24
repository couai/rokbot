import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentSummary, FormTranscriptEntry, ModelSummaryResponse } from '@rokbot/protocol';
import { InteractiveFormCard } from '@/components/chat/InteractiveFormCard';
import { QuickModelSwitcher } from '@/components/chat/QuickModelSwitcher';
import { RoutinesSubTab } from '@/components/detail/BotDetailSubTabs';
import { ModelsSettingsPanel } from '@/components/settings/SettingsPanelsA';
import { Sidebar } from '@/components/workspace/Sidebar';
import { useChatStore } from '@/stores/chat-store';
import { useOutboxStore } from '@/stores/outbox-store';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import { api, TransportError } from '@/transport';

function makeAgent(id: string, name: string): AgentSummary {
  return {
    id,
    name,
    title: 'Assistant',
    description: '',
    role: 'assistant',
    createdAtMs: 1000,
    updatedAtMs: 1000,
    isGroup: false,
    hasUnread: false,
    unreadCount: 0,
    isActive: false,
  } as AgentSummary;
}

describe('Round 5 Track B Polish (B1, B3, B4)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    useSessionStore.setState({
      initialized: true,
      authenticated: true,
      hadSession: true,
      lang: 'en',
      activeAccount: {
        id: 'acc-1',
        gatewayUrl: 'http://127.0.0.1:18990',
        label: 'Admin',
        user: { id: 'u1', username: 'admin', role: 'admin' },
      } as never,
      hostSettings: {
        pinnedAgentIds: [],
        sidebarSections: [],
        notifications: { isEnabled: true },
      } as never,
      trays: [],
      unreadNotificationCount: 0,
      modelSummary: null,
    });
    useRosterStore.setState({
      agents: [makeAgent('bot-1', 'Alpha')],
      selectedAgentId: 'bot-1',
      listArrangement: 'lastMessage',
    });
    useOutboxStore.setState({ items: [], processing: false });
    useUiStore.setState({ toasts: [] });
  });

  afterEach(() => {
    cleanup();
  });

  it('B1a: RoutinesSubTab displays actual HTTP status from TransportError or ERR fallback (never hardcoded 409)', async () => {
    vi.spyOn(api, 'getAgentAutomations').mockResolvedValue([
      {
        id: 'auto-wh-1',
        agentId: 'bot-1',
        name: 'Webhook Task',
        prompt: 'Run task',
        enabled: true,
        triggerType: 'webhook',
        schedule: { kind: 'webhook' },
        webhook: { id: 'wh-404' },
      } as never,
    ]);
    vi.spyOn(api, 'getAutomationRuns').mockResolvedValue([]);
    vi.spyOn(api, 'getAutomationWebhookCredential').mockResolvedValue({
      automationId: 'auto-wh-1',
      webhookId: 'wh-404',
      url: '/webhooks/trigger/wh-404',
      secret: 'sec',
      header: 'Authorization: Bearer sec',
    });
    vi.spyOn(api, 'getWebhookLogs').mockResolvedValue([]);
    const testSpy = vi
      .spyOn(api, 'testWebhook')
      .mockRejectedValueOnce(new TransportError('Routine not found', 404));

    render(<RoutinesSubTab agentId="bot-1" />);
    fireEvent.click(await screen.findByText('Webhook Task'));

    const testBtn = await screen.findByTestId('routine-webhook-test-btn');
    fireEvent.click(testBtn);

    const res404 = await screen.findByTestId('routine-webhook-test-result');
    expect(res404).toHaveTextContent('HTTP 404');
    expect(res404).not.toHaveTextContent('409');

    testSpy.mockRejectedValueOnce(new Error('Connection refused'));
    fireEvent.click(testBtn);
    const resErr = await screen.findByTestId('routine-webhook-test-result');
    expect(resErr).toHaveTextContent('ERR');
    expect(resErr).not.toHaveTextContent('409');
  });

  it('B1b: Sidebar outbox popover closes on outside mousedown and Escape key', () => {
    useOutboxStore.setState({
      items: [
        {
          id: 'outbox-1',
          agentId: 'bot-1',
          clientNonce: 'n-1',
          prompt: 'Hello',
          attachmentPaths: [],
          attachmentNames: [],
          attempts: 2,
          nextAttemptAt: 0,
          createdAt: 1000,
          lastError: 'Failed',
          permanentError: true,
        },
      ],
    });

    render(<Sidebar />);
    const badge = screen.getByTestId('sidebar-outbox-badge');
    fireEvent.click(badge);
    expect(screen.getByTestId('sidebar-outbox-popover')).toBeInTheDocument();

    fireEvent.mouseDown(document.body);
    expect(screen.queryByTestId('sidebar-outbox-popover')).toBeNull();

    fireEvent.click(badge);
    expect(screen.getByTestId('sidebar-outbox-popover')).toBeInTheDocument();

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('sidebar-outbox-popover')).toBeNull();
  });

  it('B3: Admin OAuth refresh buttons in SettingsPanelsA & QuickModelSwitcher call POST /local/model/oauth/refresh without nested buttons', async () => {
    const expiredSummary: ModelSummaryResponse = {
      ok: true,
      revision: '4',
      canEditDefaultRoute: true,
      defaultRoute: { profileId: 'prof-oauth', effort: 'default', fallbacks: [] },
      botRoutes: {},
      profiles: [
        {
          id: 'prof-oauth',
          name: 'Codex OAuth',
          providerId: 'openai-codex',
          providerName: 'OpenAI Codex',
          model: 'gpt-5.3-codex',
          authType: 'oauth',
          accountLabel: 'alice@example.com',
          oauthStatus: 'expired',
        },
      ],
    };

    useSessionStore.setState({ modelSummary: expiredSummary });
    const getSummarySpy = vi.spyOn(api, 'getModelSummary').mockResolvedValue(expiredSummary);
    vi.spyOn(api, 'getModelConfig').mockResolvedValue({
      config: {
        providers: [],
        profiles: [],
        defaultRoute: { profileId: 'prof-oauth', effort: 'default', fallbacks: [] },
        scenarioRoutes: {},
      },
      canConfigureModel: true,
    } as never);
    const reqSpy = vi.spyOn(api.transport, 'request').mockResolvedValue({
      status: 200,
      headers: {},
      data: { ok: true, account: { id: 'oa-1', status: 'connected' } },
    });

    render(<ModelsSettingsPanel />);
    const heroRefresh = await screen.findByTestId('models-oauth-refresh-default');
    const rowRefresh = screen.getByTestId('models-oauth-refresh-prof-oauth');
    expect(heroRefresh.closest('button')).toBe(heroRefresh);
    expect(rowRefresh.closest('button')).toBe(rowRefresh);
    expect(screen.getByTestId('models-admin-reauth-link')).toBeInTheDocument();

    fireEvent.click(heroRefresh);
    await waitFor(() => {
      expect(reqSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          method: 'POST',
          path: '/local/model/oauth/refresh',
          body: { profileId: 'prof-oauth', providerId: 'openai-codex' },
        }),
      );
    });
    expect(getSummarySpy).toHaveBeenCalled();
    cleanup();

    // Non-admin member does not see refresh buttons
    const memberSummary = { ...expiredSummary, canEditDefaultRoute: false };
    getSummarySpy.mockResolvedValue(memberSummary);
    useSessionStore.setState({
      activeAccount: {
        id: 'acc-2',
        gatewayUrl: 'http://127.0.0.1:18990',
        label: 'Member',
        user: { id: 'u2', username: 'member', role: 'member' },
      } as never,
      modelSummary: memberSummary,
    });
    render(<ModelsSettingsPanel />);
    await waitFor(() => {
      expect(screen.getByTestId('models-default-oauth-expired')).toBeInTheDocument();
    });
    expect(screen.queryByTestId('models-oauth-refresh-default')).toBeNull();
    cleanup();

    // Admin QuickModelSwitcher footer refresh button (no nested <button>, preserves admin link)
    useSessionStore.setState({
      activeAccount: {
        id: 'acc-1',
        gatewayUrl: 'http://127.0.0.1:18990',
        label: 'Admin',
        user: { id: 'u1', username: 'admin', role: 'admin' },
      } as never,
      modelSummary: expiredSummary,
    });
    render(<QuickModelSwitcher agent={makeAgent('bot-1', 'Alpha')} />);
    fireEvent.click(screen.getByTestId('quick-model-switcher'));

    const qmRefresh = screen.getByTestId('quick-model-oauth-refresh');
    expect(qmRefresh.parentElement?.closest('button')).toBeNull();
    expect(screen.getByTestId('quick-model-admin-oauth-link')).toBeInTheDocument();

    fireEvent.click(qmRefresh);
    await waitFor(() => {
      expect(reqSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          method: 'POST',
          path: '/local/model/oauth/refresh',
          body: { profileId: 'prof-oauth', providerId: 'openai-codex' },
        }),
      );
    });
  });

  it('B4: InteractiveFormCard displays form-validation-hint on empty submit and advances/submits on non-IME Enter', async () => {
    const respondSpy = vi.fn().mockResolvedValue(undefined);
    useChatStore.setState({ respondToWidget: respondSpy });

    const multiStep: FormTranscriptEntry = {
      id: 'form-r5-1',
      requestId: 'req-r5-1',
      kind: 'form',
      seq: 1,
      timestampMs: 1000,
      formType: 'widget',
      prompt: 'Wizard',
      fields: [],
      status: 'pending',
      resolved: false,
      steps: [
        {
          prompt: 'Step 1',
          options: ['Yes'],
          allowCustom: true,
        },
        {
          prompt: 'Step 2',
          options: ['Done'],
          allowCustom: true,
        },
      ],
    };

    render(<InteractiveFormCard agentId="bot-1" entry={multiStep} />);
    const input = screen.getByTestId('form-custom-input-form-r5-1') as HTMLInputElement;

    // IME composing Enter must NOT submit or trigger validation
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true, keyCode: 229 });
    expect(screen.queryByTestId('form-validation-hint')).toBeNull();

    // Non-IME Enter on empty required step displays validation hint
    fireEvent.keyDown(input, { key: 'Enter', isComposing: false, keyCode: 13 });
    expect(screen.getByTestId('form-validation-hint')).toBeInTheDocument();

    // Typing clears validation hint and non-IME Enter advances to Step 2
    fireEvent.change(input, { target: { value: 'Custom A' } });
    expect(screen.queryByTestId('form-validation-hint')).toBeNull();
    fireEvent.keyDown(input, { key: 'Enter', isComposing: false, keyCode: 13 });

    await waitFor(() => {
      expect(screen.getByTestId('form-card-form-r5-1')).toHaveTextContent('Step 2');
    });
  });
});
