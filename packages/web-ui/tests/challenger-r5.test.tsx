import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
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

describe('Challenger R5 Probes (Track B)', () => {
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

  it('B1: BotDetailSubTabs webhook test surfaces 500, 404, and 409 status codes accurately', async () => {
    vi.spyOn(api, 'getAgentAutomations').mockResolvedValue([
      {
        id: 'auto-wh-1',
        agentId: 'bot-1',
        name: 'Webhook Probe',
        prompt: 'Run',
        enabled: true,
        triggerType: 'webhook',
        schedule: { kind: 'webhook' },
        webhook: { id: 'wh-1' },
      } as never,
    ]);
    vi.spyOn(api, 'getAutomationRuns').mockResolvedValue([]);
    vi.spyOn(api, 'getAutomationWebhookCredential').mockResolvedValue({
      automationId: 'auto-wh-1',
      webhookId: 'wh-1',
      url: '/webhooks/trigger/wh-1',
      secret: 'sec',
      header: 'Authorization: Bearer sec',
    });
    vi.spyOn(api, 'getWebhookLogs').mockResolvedValue([]);
    const testSpy = vi
      .spyOn(api, 'testWebhook')
      .mockRejectedValueOnce(new TransportError('Internal Server Error', 500))
      .mockRejectedValueOnce(new TransportError('Not Found', 404))
      .mockRejectedValueOnce(new TransportError('Conflict', 409));

    render(<RoutinesSubTab agentId="bot-1" />);
    fireEvent.click(await screen.findByText('Webhook Probe'));
    const testBtn = await screen.findByTestId('routine-webhook-test-btn');

    fireEvent.click(testBtn);
    expect(await screen.findByTestId('routine-webhook-test-result')).toHaveTextContent('HTTP 500');

    fireEvent.click(testBtn);
    await waitFor(() => {
      expect(screen.getByTestId('routine-webhook-test-result')).toHaveTextContent('HTTP 404');
    });

    fireEvent.click(testBtn);
    await waitFor(() => {
      expect(screen.getByTestId('routine-webhook-test-result')).toHaveTextContent('HTTP 409');
    });
    expect(testSpy).toHaveBeenCalledTimes(3);
  });

  it('B1: Sidebar outboxOpen stays open on inside mousedown, closes on outside mousedown and Escape', () => {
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
    const popover = screen.getByTestId('sidebar-outbox-popover');
    expect(popover).toBeInTheDocument();

    // Clicking inside popover should NOT dismiss it
    fireEvent.mouseDown(popover);
    expect(screen.getByTestId('sidebar-outbox-popover')).toBeInTheDocument();

    // Outside mousedown dismisses
    fireEvent.mouseDown(document.body);
    expect(screen.queryByTestId('sidebar-outbox-popover')).toBeNull();

    // Re-open and close with Escape
    fireEvent.click(badge);
    expect(screen.getByTestId('sidebar-outbox-popover')).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('sidebar-outbox-popover')).toBeNull();
  });

  it('B3: SettingsPanelsA & QuickModelSwitcher contain ZERO nested <button> elements and preserve admin reauth links', async () => {
    const expiredSummary: ModelSummaryResponse = {
      ok: true,
      revision: '7',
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
        {
          id: 'prof-oauth-err',
          name: 'Claude OAuth',
          providerId: 'anthropic-claude',
          providerName: 'Anthropic Claude',
          model: 'claude-sonnet-4-6',
          authType: 'oauth',
          accountLabel: 'bob@example.com',
          oauthStatus: 'error',
        },
      ],
    };

    useSessionStore.setState({ modelSummary: expiredSummary });
    vi.spyOn(api, 'getModelSummary').mockResolvedValue(expiredSummary);
    vi.spyOn(api, 'getModelConfig').mockResolvedValue({
      config: {
        providers: [],
        profiles: [],
        defaultRoute: { profileId: 'prof-oauth', effort: 'default', fallbacks: [] },
        scenarioRoutes: {},
      },
      canConfigureModel: true,
    } as never);

    const settingsRender = render(<ModelsSettingsPanel />);
    await screen.findByTestId('models-oauth-refresh-default');
    expect(screen.getByTestId('models-admin-reauth-link')).toBeInTheDocument();
    expect(screen.getByTestId('models-admin-reauth-link')).toHaveAttribute('href', 'http://127.0.0.1:18990/admin/#models');
    expect(settingsRender.container.querySelectorAll('button button').length).toBe(0);
    cleanup();

    const qmRender = render(<QuickModelSwitcher agent={makeAgent('bot-1', 'Alpha')} />);
    fireEvent.click(screen.getByTestId('quick-model-switcher'));
    expect(screen.getByTestId('quick-model-oauth-refresh')).toBeInTheDocument();
    expect(screen.getByTestId('quick-model-admin-oauth-link')).toHaveAttribute('href', 'http://127.0.0.1:18990/admin/#models');
    expect(qmRender.container.querySelectorAll('button button').length).toBe(0);
  });

  it('B4: InteractiveFormCard guards IME composing Enter vs normal Enter + empty validation on both widget and user-form', async () => {
    const respondSpy = vi.fn().mockResolvedValue(undefined);
    const submitFormSpy = vi.fn().mockResolvedValue(undefined);
    useChatStore.setState({ respondToWidget: respondSpy, submitUserForm: submitFormSpy });

    const widgetEntry: FormTranscriptEntry = {
      id: 'form-ch-1',
      requestId: 'req-ch-1',
      kind: 'form',
      seq: 1,
      timestampMs: 1000,
      formType: 'widget',
      prompt: 'Choose one',
      fields: [],
      options: ['Alpha'],
      allowCustom: true,
      status: 'pending',
      resolved: false,
    };

    render(<InteractiveFormCard agentId="bot-1" entry={widgetEntry} />);
    const customInput = screen.getByTestId('form-custom-input-form-ch-1');
    fireEvent.keyDown(customInput, { key: 'Enter', isComposing: true, keyCode: 229 });
    expect(respondSpy).not.toHaveBeenCalled();
    expect(screen.queryByTestId('form-validation-hint')).toBeNull();

    fireEvent.keyDown(customInput, { key: 'Enter', isComposing: false, keyCode: 13 });
    expect(screen.getByTestId('form-validation-hint')).toBeInTheDocument();
    expect(respondSpy).not.toHaveBeenCalled();

    fireEvent.change(customInput, { target: { value: '  Custom Beta  ' } });
    fireEvent.keyDown(customInput, { key: 'Enter', isComposing: false, keyCode: 13 });
    await waitFor(() => expect(respondSpy).toHaveBeenCalledWith('bot-1', 'form-ch-1', 'Custom Beta'));
    cleanup();

    // Multi-field user-form validation + IME Enter guard
    const userFormEntry: FormTranscriptEntry = {
      id: 'form-ch-2',
      requestId: 'req-ch-2',
      kind: 'form',
      seq: 2,
      timestampMs: 2000,
      formType: 'user-form',
      prompt: 'Project Setup',
      fields: [
        { id: 'proj', label: 'Project Name', type: 'text', required: true },
      ],
      status: 'pending',
      resolved: false,
    };

    const formRender = render(<InteractiveFormCard agentId="bot-1" entry={userFormEntry} />);
    const textInput = formRender.container.querySelector('input[type="text"]') as HTMLInputElement;
    expect(textInput).not.toBeNull();

    fireEvent.keyDown(textInput, { key: 'Enter', isComposing: true, keyCode: 229 });
    expect(submitFormSpy).not.toHaveBeenCalled();
    expect(screen.queryByTestId('form-validation-hint')).toBeNull();

    fireEvent.keyDown(textInput, { key: 'Enter', isComposing: false, keyCode: 13 });
    expect(screen.getByTestId('form-validation-hint')).toBeInTheDocument();
    expect(submitFormSpy).not.toHaveBeenCalled();

    fireEvent.change(textInput, { target: { value: 'RokBot' } });
    fireEvent.keyDown(textInput, { key: 'Enter', isComposing: false, keyCode: 13 });
    await waitFor(() => expect(submitFormSpy).toHaveBeenCalledWith('bot-1', 'form-ch-2', { proj: 'RokBot' }));
  });
});
