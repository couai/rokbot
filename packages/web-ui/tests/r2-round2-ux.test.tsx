import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentSummary, ModelSummaryResponse } from '@rokbot/protocol';
import { ChatPane } from '@/components/chat/ChatPane';
import { MarkdownContent } from '@/components/chat/MarkdownContent';
import { QuickModelSwitcher } from '@/components/chat/QuickModelSwitcher';
import { ModelsSettingsPanel } from '@/components/settings/SettingsPanelsA';
import { StageViewerPane } from '@/components/stage/StageViewers';
import { NotificationsDrawer } from '@/components/workspace/NotificationsDrawer';
import { SpotlightShell } from '@/components/workspace/SpotlightShell';
import { useChatStore } from '@/stores/chat-store';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
import { startRealtimeSync, stopRealtimeSync } from '@/stores/sse-coordinator';
import { useUiStore } from '@/stores/ui-store';
import { api, type ActivityInboxItem } from '@/transport';

vi.mock('react-virtuoso', () => ({
  Virtuoso: React.forwardRef(() => <div data-testid="mock-virtuoso" />),
}));

function makeAgent(id: string, name: string, patch: Partial<AgentSummary> = {}): AgentSummary {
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
    ...patch,
  } as AgentSummary;
}

describe('Round 2 Track B UX Alignment (B1–B4)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    stopRealtimeSync();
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
      } as unknown as ReturnType<typeof useSessionStore.getState>['activeAccount'],
      notifications: [],
      unreadNotificationCount: 0,
      unreadNotificationIds: [],
      activityInbox: [],
      activityInboxUnreadCount: 0,
      voiceCallNudge: null,
      modelSummary: null,
    });
    useRosterStore.setState({
      agents: [makeAgent('bot-1', 'Alpha'), makeAgent('bot-2', 'Beta')],
      selectedAgentId: 'bot-1',
    });
    useChatStore.setState({
      entriesByAgent: { 'bot-1': [], 'bot-2': [] },
    });
    useUiStore.setState({
      notificationsOpen: false,
      stageItem: null,
      rightPanelOpen: false,
      voiceCallAgentId: null,
      voiceCallPhase: 'idle',
      voiceCallFeedback: null,
      voiceCallMinimized: false,
      toasts: [],
    });
  });

  afterEach(() => {
    stopRealtimeSync();
    cleanup();
  });

  it('B1: api-client ActivityInbox methods & NotificationsDrawer Activity tab (Resolve, Rerun, Mark all read, Jump to Bot)', async () => {
    const reqSpy = vi.spyOn(api.transport, 'request').mockImplementation(async (opts) => {
      if (opts.path.startsWith('/local/activity-inbox?')) {
        return { status: 200, headers: {}, data: [] };
      }
      if (opts.path === '/local/activity-inbox') {
        return { status: 200, headers: {}, data: { items: [] } };
      }
      return { status: 200, headers: {}, data: { ok: true } };
    });

    await api.getActivityInbox({ status: 'unread', agentId: 'bot-1', limit: 10 });
    await api.markAllActivityInboxRead();
    await api.setActivityInboxState('act-1', 'resolved', 'done');
    await api.rerunAutomationFromCard('auto-9');

    expect(reqSpy).toHaveBeenCalledWith(
      expect.objectContaining({ method: 'GET', path: '/local/activity-inbox?status=unread&agentId=bot-1&limit=10' }),
    );
    expect(reqSpy).toHaveBeenCalledWith(
      expect.objectContaining({ method: 'POST', path: '/local/activity-inbox/read-all' }),
    );
    expect(reqSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        method: 'POST',
        path: '/local/activity-inbox/act-1/state',
        body: { state: 'resolved', resolution: 'done' },
      }),
    );
    expect(reqSpy).toHaveBeenCalledWith(
      expect.objectContaining({ method: 'POST', path: '/local/automations/auto-9/rerun' }),
    );

    const items: ActivityInboxItem[] = [
      {
        id: 'act-1',
        userId: 'u1',
        agentId: 'bot-2',
        kind: 'automation-failed',
        title: 'Daily Digest Failed',
        body: 'Timed out waiting for tool output',
        status: 'unread',
        payload: { automationId: 'auto-9' },
        createdAtMs: 1_700_000_000_000,
        updatedAtMs: 1_700_000_000_000,
      },
    ];

    reqSpy.mockImplementation(async (opts) => {
      if (opts.path === '/local/activity-inbox') {
        return { status: 200, headers: {}, data: items };
      }
      return { status: 200, headers: {}, data: { ok: true } };
    });

    useUiStore.setState({ notificationsOpen: true });
    render(<NotificationsDrawer />);

    fireEvent.click(screen.getByTestId('notifications-tab-activity'));
    await waitFor(() => {
      expect(screen.getByTestId('activity-item-act-1')).toBeInTheDocument();
    });
    expect(screen.getByTestId('activity-tab-badge')).toHaveTextContent('1');

    fireEvent.click(screen.getByTestId('activity-rerun-act-1'));
    await waitFor(() => {
      expect(reqSpy).toHaveBeenCalledWith(
        expect.objectContaining({ method: 'POST', path: '/local/automations/auto-9/rerun' }),
      );
    });

    fireEvent.click(screen.getByTestId('activity-resolve-act-1'));
    await waitFor(() => {
      expect(reqSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          method: 'POST',
          path: '/local/activity-inbox/act-1/state',
          body: { state: 'resolved' },
        }),
      );
    });

    fireEvent.click(screen.getByTestId('activity-jump-act-1'));
    expect(useRosterStore.getState().selectedAgentId).toBe('bot-2');
    expect(useUiStore.getState().notificationsOpen).toBe(false);
  });

  it('B2: displays OAuth accountLabel, Expired warning + Admin link in QuickModelSwitcher & Settings, and embeds switcher in SpotlightShell', async () => {
    const summary: ModelSummaryResponse = {
      ok: true,
      revision: '3',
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
          oauthExpiresAtMs: 1_600_000_000_000,
        },
      ],
    };

    useSessionStore.setState({ modelSummary: summary });
    vi.spyOn(api, 'getModelSummary').mockResolvedValue(summary);
    vi.spyOn(api, 'getModelConfig').mockResolvedValue({
      config: {
        providers: [],
        profiles: [],
        defaultRoute: { profileId: 'prof-oauth', effort: 'default', fallbacks: [] },
        scenarioRoutes: {},
      },
      canConfigureModel: true,
    } as unknown as Awaited<ReturnType<typeof api.getModelConfig>>);
    vi.spyOn(api, 'localStatus').mockResolvedValue({ initialized: true, needsModel: false } as never);
    vi.spyOn(api, 'getHostSettings').mockResolvedValue({ notifications: { isEnabled: true } } as never);
    vi.spyOn(api, 'getProfile').mockResolvedValue({});
    vi.spyOn(api, 'getNotifications').mockResolvedValue([]);
    vi.spyOn(api, 'getTrays').mockResolvedValue([]);
    vi.spyOn(api, 'getActivityInbox').mockResolvedValue([]);
    vi.spyOn(api, 'listAgents').mockResolvedValue([makeAgent('bot-1', 'Alpha')]);

    render(<QuickModelSwitcher agent={makeAgent('bot-1', 'Alpha')} />);
    expect(screen.getByTestId('quick-model-auth-badge')).toHaveTextContent('OAuth · alice@example.com');
    expect(screen.getByTestId('quick-model-oauth-expired-badge')).toHaveTextContent('Expired');

    fireEvent.click(screen.getByTestId('quick-model-switcher'));
    expect(screen.getByTestId('quick-model-popover')).toHaveClass('rok-popover-spring');
    expect(screen.getByTestId('quick-model-profile-expired-prof-oauth')).toHaveTextContent('Expired');
    expect(screen.getByTestId('quick-model-admin-oauth-link')).toHaveAttribute(
      'href',
      'http://127.0.0.1:18990/admin/#models',
    );
    cleanup();

    render(<ModelsSettingsPanel />);
    await waitFor(() => {
      expect(screen.getByTestId('models-default-auth-badge')).toHaveTextContent('OAuth · alice@example.com');
    });
    expect(screen.getByTestId('models-default-oauth-expired')).toHaveTextContent('Expired');
    expect(screen.getByTestId('models-admin-reauth-link')).toHaveAttribute(
      'href',
      'http://127.0.0.1:18990/admin/#models',
    );
    cleanup();

    render(<SpotlightShell />);
    await waitFor(() => {
      expect(screen.getByTestId('spotlight-prompt-input')).toBeInTheDocument();
    });
    expect(screen.queryByTestId('quick-model-switcher')).not.toBeInTheDocument();
  });

  it('B3: Markdown Preview opens Stage and StageViewers renders untrusted HTML & SVG inside sandbox="" iframe without dangerouslySetInnerHTML', () => {
    const xssSvg = '<svg xmlns="http://www.w3.org/2000/svg" onload="window.__xss=1"><script>window.__xss=2</script><circle cx="10" cy="10" r="8"/></svg>';
    const xssHtml = '<div onclick="alert(1)">Hello</div><script>window.__xss=3</script>';

    render(
      <MarkdownContent
        content={`\`\`\`svg\n${xssSvg}\n\`\`\`\n\n\`\`\`html\n${xssHtml}\n\`\`\``}
      />,
    );

    const previewBtns = screen.getAllByTestId('code-preview-stage-btn');
    expect(previewBtns).toHaveLength(2);

    fireEvent.click(previewBtns[0]!);
    const svgItem = useUiStore.getState().stageItem!;
    expect(svgItem.kind).toBe('svg');

    cleanup();
    render(<StageViewerPane item={svgItem} />);
    const svgFrame = screen.getByTestId('stage-svg-sandbox-iframe') as HTMLIFrameElement;
    expect(svgFrame.getAttribute('sandbox')).toBe('');
    const svgSrcDoc = svgFrame.getAttribute('srcdoc') ?? '';
    expect(svgSrcDoc).toContain("default-src 'none'; style-src 'unsafe-inline'; img-src data:;");
    expect(svgSrcDoc).not.toContain('<script');
    expect(svgSrcDoc).not.toContain('onload=');
    expect(screen.getByTestId('stage-svg-viewer').querySelector('svg')).toBeNull();

    cleanup();
    render(<MarkdownContent content={`\`\`\`html\n${xssHtml}\n\`\`\``} />);
    fireEvent.click(screen.getByTestId('code-preview-stage-btn'));
    const htmlItem = useUiStore.getState().stageItem!;
    expect(htmlItem.kind).toBe('canvas');
    expect(htmlItem.language).toBe('html');

    cleanup();
    render(<StageViewerPane item={htmlItem} />);
    const htmlFrame = screen.getByTestId('stage-html-sandbox-iframe') as HTMLIFrameElement;
    expect(htmlFrame.getAttribute('sandbox')).toBe('');
    const htmlSrcDoc = htmlFrame.getAttribute('srcdoc') ?? '';
    expect(htmlSrcDoc).toContain("default-src 'none'; style-src 'unsafe-inline'; img-src data:;");
    expect(htmlSrcDoc).not.toContain('<script');
    expect(htmlSrcDoc).not.toContain('onclick=');
  });

  it('B4: handles voice-call-nudge SSE, deduplicates active call, and opens VoiceCallOverlay from ChatPane banner', async () => {
    let capturedHandlers: {
      onEvent: (env: unknown) => void;
    } | null = null;

    vi.spyOn(api.transport, 'subscribeEvents').mockImplementation((handlers) => {
      capturedHandlers = handlers as unknown as { onEvent: (env: unknown) => void };
      return () => undefined;
    });
    const loadActivitySpy = vi.spyOn(useSessionStore.getState(), 'loadActivityInbox').mockResolvedValue([]);
    vi.spyOn(api, 'openAgentWindowed').mockResolvedValue({ entries: [], hasMoreBefore: false } as never);

    startRealtimeSync();
    expect(capturedHandlers).not.toBeNull();

    // SSE activity-inbox refreshes inbox store
    act(() => {
      capturedHandlers!.onEvent({
        channel: 'activity-inbox',
        payload: { action: 'created', itemId: 'act-9', agentId: 'bot-1' },
      });
    });
    expect(loadActivitySpy).toHaveBeenCalled();

    // Deduplicate when already in active call with bot-1
    useUiStore.setState({ voiceCallAgentId: 'bot-1', voiceCallPhase: 'live' });
    act(() => {
      capturedHandlers!.onEvent({
        channel: 'voice-call-nudge',
        payload: { agentId: 'bot-1', callId: 'call-1', reason: 'Transfer ready' },
      });
    });
    expect(useSessionStore.getState().voiceCallNudge).toBeNull();

    // Deduplicate when callId matches current feedback
    useUiStore.setState({
      voiceCallAgentId: null,
      voiceCallPhase: 'idle',
      voiceCallFeedback: { agentId: 'bot-1', agentName: 'Alpha', callId: 'call-77', durationSec: 12 },
    });
    act(() => {
      capturedHandlers!.onEvent({
        channel: 'voice-call-nudge',
        payload: { agentId: 'bot-1', callId: 'call-77' },
      });
    });
    expect(useSessionStore.getState().voiceCallNudge).toBeNull();

    // Emit valid nudge when idle
    useUiStore.setState({ voiceCallFeedback: null });
    act(() => {
      capturedHandlers!.onEvent({
        channel: 'voice-call-nudge',
        payload: { agentId: 'bot-1', callId: 'call-88', reason: 'Bot is waiting on voice' },
      });
    });
    expect(useSessionStore.getState().voiceCallNudge?.agentId).toBe('bot-1');

    render(<ChatPane />);
    const banner = await screen.findByTestId('voice-call-nudge-banner');
    expect(banner).toHaveClass('rok-popover-spring');
    expect(banner).toHaveTextContent('Join Voice Call');

    fireEvent.click(screen.getByTestId('voice-call-nudge-join'));
    expect(useUiStore.getState().voiceCallAgentId).toBe('bot-1');
    expect(useSessionStore.getState().voiceCallNudge).toBeNull();
  });
});
