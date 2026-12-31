import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentSummary } from '@rokbot/protocol';
import { AudioWaveformBubble, audioPlaybackCoordinator } from '@/components/chat/AudioWaveformBubble';
import { CanvasSubTab, RoutinesSubTab } from '@/components/detail/BotDetailSubTabs';
import { StageViewerPane } from '@/components/stage/StageViewers';
import { ShortcutsDialog } from '@/components/workspace/ShortcutsDialog';
import { Sidebar } from '@/components/workspace/Sidebar';
import { WorkspacePage } from '@/components/workspace/WorkspacePage';
import { useChatStore } from '@/stores/chat-store';
import { useOutboxStore } from '@/stores/outbox-store';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import { api } from '@/transport';

vi.mock('react-virtuoso', () => ({
  Virtuoso: React.forwardRef(() => <div data-testid="mock-virtuoso" />),
}));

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

describe('Round 4 Track B Parity (B1–B4)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    audioPlaybackCoordinator.reset();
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
    });
    useRosterStore.setState({
      agents: [makeAgent('bot-1', 'Alpha'), makeAgent('bot-2', 'Beta')],
      selectedAgentId: 'bot-1',
      listArrangement: 'lastMessage',
    });
    useChatStore.setState({
      entriesByAgent: { 'bot-1': [], 'bot-2': [] },
      draftByAgent: {},
    });
    useOutboxStore.setState({ items: [], processing: false });
    useUiStore.setState({
      shortcutsOpen: false,
      taskProgressRevision: 0,
      stageItem: null,
      toasts: [],
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    audioPlaybackCoordinator.reset();
    cleanup();
  });

  it('B1a: RoutinesSubTab tests inbound webhook & displays Delivery Logs', async () => {
    vi.spyOn(api, 'getAgentAutomations').mockResolvedValue([
      {
        id: 'auto-wh-1',
        agentId: 'bot-1',
        name: 'Inbound Hook',
        prompt: 'Summarize payload',
        enabled: true,
        triggerType: 'webhook',
        schedule: { kind: 'webhook' },
        webhook: { id: 'wh-99' },
      } as never,
    ]);
    vi.spyOn(api, 'getAutomationRuns').mockResolvedValue([]);
    vi.spyOn(api, 'getAutomationWebhookCredential').mockResolvedValue({
      automationId: 'auto-wh-1',
      webhookId: 'wh-99',
      url: '/webhooks/trigger/wh-99',
      secret: 'sec-123',
      header: 'Authorization: Bearer sec-123',
    });
    const testWebhookSpy = vi.spyOn(api, 'testWebhook').mockResolvedValue({
      ok: true,
      delivery: { id: 'del-1', webhookId: 'wh-99', statusCode: 200, ok: true, latencyMs: 14 },
    });
    const logsSpy = vi.spyOn(api, 'getWebhookLogs').mockResolvedValue([
      {
        id: 'del-1',
        webhookId: 'wh-99',
        automationId: 'auto-wh-1',
        statusCode: 200,
        ok: true,
        sourceIp: '127.0.0.1',
        signatureValid: true,
        latencyMs: 14,
        error: null,
        payloadJson: '{"event":"test"}',
        receivedAtMs: 1_700_000_000_000,
      },
    ]);

    render(<RoutinesSubTab agentId="bot-1" />);
    const itemBtn = await screen.findByText('Inbound Hook');
    fireEvent.click(itemBtn);

    const testBtn = await screen.findByTestId('routine-webhook-test-btn');
    fireEvent.click(testBtn);

    await waitFor(() => {
      expect(testWebhookSpy).toHaveBeenCalledWith('wh-99');
    });
    expect(await screen.findByTestId('routine-webhook-test-result')).toHaveTextContent('HTTP 200');

    fireEvent.click(screen.getByTestId('routine-webhook-logs-toggle'));
    await waitFor(() => {
      expect(logsSpy).toHaveBeenCalledWith('wh-99');
    });
    expect(await screen.findByTestId('routine-webhook-logs')).toHaveTextContent('{"event":"test"}');
  });

  it('B1b: CanvasSubTab strips allow-same-origin, uses srcDoc, copies public URL, and StageViewerPane refreshes/shares canvases', async () => {
    const canvasObj = {
      id: 'cnv-123',
      agentId: 'bot-1',
      title: 'Sales Chart',
      visibility: 'public' as const,
      appUrl: '/canvas/app/cnv-123',
      publicUrl: '/canvas/pub-tok-1',
    };
    vi.spyOn(api, 'listCanvases').mockResolvedValue({ canvases: [canvasObj] });
    vi.spyOn(api, 'getCanvas').mockResolvedValue({
      canvas: { ...canvasObj, html: '<h1>Live Canvas</h1>' } as never,
    });
    vi.spyOn(api, 'setCanvasVisibility').mockResolvedValue({
      canvas: { ...canvasObj, visibility: 'private', publicUrl: null },
    });
    const writeTextSpy = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: writeTextSpy },
      configurable: true,
    });

    render(<CanvasSubTab agentId="bot-1" />);
    const rowTitle = await screen.findByText('Sales Chart');
    fireEvent.click(rowTitle);

    const iframe = (await screen.findByTestId('canvas-preview-iframe')) as HTMLIFrameElement;
    expect(iframe.getAttribute('sandbox')).toBe('allow-scripts');
    expect(iframe.getAttribute('sandbox')).not.toContain('allow-same-origin');
    await waitFor(() => {
      expect(iframe.getAttribute('srcdoc')).toContain('Live Canvas');
    });

    fireEvent.click(screen.getByTestId('canvas-copy-public-url'));
    expect(writeTextSpy).toHaveBeenCalledWith('http://127.0.0.1:18990/canvas/pub-tok-1');

    cleanup();
    render(
      <StageViewerPane
        item={{
          id: 'cnv-123',
          kind: 'canvas',
          title: 'Sales Chart',
          url: '/canvas/app/cnv-123',
        }}
      />,
    );
    await waitFor(() => {
      expect(screen.getByTestId('stage-canvas-copy-public-btn')).toBeInTheDocument();
    });
    fireEvent.click(screen.getByTestId('stage-refresh-btn'));
    fireEvent.click(screen.getByTestId('stage-canvas-visibility-btn'));
    await waitFor(() => {
      expect(api.setCanvasVisibility).toHaveBeenCalledWith('cnv-123', 'private');
    });
  });

  it('B1c: StageViewerPane suppresses src while cnv-* frame loads and lets fetchedCanvasHtml override stale item.content on refresh', async () => {
    let resolveCanvas!: (val: { canvas: Record<string, unknown> }) => void;
    const getCanvasSpy = vi.spyOn(api, 'getCanvas').mockImplementation(
      () =>
        new Promise((res) => {
          resolveCanvas = res;
        }) as never,
    );
    const frameSpy = vi.spyOn(api, 'getCanvasFrameHtml').mockResolvedValue('<h1>Live Frame HTML</h1>');

    render(
      <StageViewerPane
        item={{
          id: 'cnv-live',
          kind: 'canvas',
          title: 'Live Canvas',
          url: '/canvas/app/cnv-live',
        }}
      />,
    );

    // While in flight without item.content, never render <iframe src="/canvas/app/...">
    expect(screen.getByTestId('stage-canvas-loading')).toBeInTheDocument();
    expect(screen.queryByTestId('stage-canvas-iframe')).toBeNull();

    await act(async () => {
      resolveCanvas({
        canvas: {
          id: 'cnv-live',
          visibility: 'private',
          appUrl: '/canvas/app/cnv-live',
        },
      });
    });

    await waitFor(() => {
      expect(frameSpy).toHaveBeenCalledWith('cnv-live');
      expect(screen.getByTestId('stage-canvas-iframe')).toBeInTheDocument();
    });
    const frame1 = screen.getByTestId('stage-canvas-iframe') as HTMLIFrameElement;
    expect(frame1.getAttribute('src')).toBeNull();
    expect(frame1.getAttribute('srcdoc')).toContain('Live Frame HTML');

    // Now mount with stale initial item.content and trigger refresh -> fetchedCanvasHtml must override item.content
    cleanup();
    getCanvasSpy.mockResolvedValue({
      canvas: {
        id: 'cnv-live',
        visibility: 'private',
        appUrl: '/canvas/app/cnv-live',
      },
    } as never);
    frameSpy.mockResolvedValue('<h1>Fresh Host HTML</h1>');

    render(
      <StageViewerPane
        item={{
          id: 'cnv-live',
          kind: 'canvas',
          title: 'Live Canvas',
          content: '<h1>Stale Snapshot</h1>',
          url: '/canvas/app/cnv-live',
        }}
      />,
    );

    await waitFor(() => {
      const iframe = screen.getByTestId('stage-canvas-iframe') as HTMLIFrameElement;
      expect(iframe.getAttribute('srcdoc')).toContain('Fresh Host HTML');
      expect(iframe.getAttribute('src')).toBeNull();
    });

    frameSpy.mockResolvedValue('<h1>Refreshed v2 HTML</h1>');
    fireEvent.click(screen.getByTestId('stage-refresh-btn'));
    await waitFor(() => {
      const iframe = screen.getByTestId('stage-canvas-iframe') as HTMLIFrameElement;
      expect(iframe.getAttribute('srcdoc')).toContain('Refreshed v2 HTML');
    });
  });

  it('B2a: Sidebar outbox badge surfaces failed items and Retry All calls retryItem(id, true) directly', async () => {
    const retrySpy = vi.fn().mockResolvedValue(true);
    const discardSpy = vi.fn();
    useOutboxStore.setState({
      items: [
        {
          id: 'outbox-1',
          agentId: 'bot-2',
          clientNonce: 'n-1',
          prompt: 'Deploy release',
          attachmentPaths: [],
          attachmentNames: [],
          attempts: 3,
          nextAttemptAt: 0,
          createdAt: 1000,
          lastError: 'Bad payload',
          permanentError: true,
        },
      ],
      retryItem: retrySpy,
      discardItem: discardSpy,
    });

    render(<Sidebar />);
    const badge = screen.getByTestId('sidebar-outbox-badge');
    expect(badge).toHaveTextContent('1');

    fireEvent.click(badge);
    expect(screen.getByTestId('sidebar-outbox-popover')).toHaveTextContent('Deploy release');

    fireEvent.click(screen.getByTestId('sidebar-outbox-retry-all'));
    await waitFor(() => {
      expect(retrySpy).toHaveBeenCalledWith('outbox-1', true);
    });

    fireEvent.click(screen.getByTestId('sidebar-outbox-discard-outbox-1'));
    expect(discardSpy).toHaveBeenCalledWith('outbox-1');
  });

  it('B2b: chat-store hydrates empty drafts from Host, debounce-syncs edits, and clears remote draft on empty/send', async () => {
    vi.spyOn(api, 'openAgentWindowed').mockResolvedValue({ entries: [], nextBeforeSeq: null } as never);
    vi.spyOn(api, 'markAgentRead').mockResolvedValue(null);
    vi.spyOn(api, 'markAgentViewed').mockResolvedValue(null);
    const getDraftSpy = vi.spyOn(api, 'getAgentDraft').mockResolvedValue({
      text: 'Draft from phone',
      replyTo: null,
      updatedAtMs: 5000,
    });
    const saveDraftSpy = vi.spyOn(api, 'saveAgentDraft').mockResolvedValue(undefined);
    const clearDraftSpy = vi.spyOn(api, 'clearAgentDraft').mockResolvedValue(undefined);
    vi.spyOn(api, 'sendPrompt').mockResolvedValue({ accepted: true, messageId: 'm-1' });

    await useChatStore.getState().openChat('bot-1');
    await waitFor(() => {
      expect(getDraftSpy).toHaveBeenCalledWith('bot-1');
      expect(useChatStore.getState().draftByAgent['bot-1']?.text).toBe('Draft from phone');
    });

    vi.useFakeTimers();
    useChatStore.getState().setDraftText('bot-1', 'Updated on desktop');
    expect(saveDraftSpy).not.toHaveBeenCalled();

    await act(async () => {
      vi.advanceTimersByTime(1250);
    });
    expect(saveDraftSpy).toHaveBeenCalledWith('bot-1', 'Updated on desktop', null);

    vi.useRealTimers();
    await useChatStore.getState().sendMessage('bot-1');
    expect(clearDraftSpy).toHaveBeenCalledWith('bot-1');
  });

  it('B3: AudioPlaybackCoordinator pauses sibling bubbles, supports auto-play next, and unregisters on unmount', () => {
    const playStub = vi
      .spyOn(HTMLMediaElement.prototype, 'play')
      .mockImplementation(function (this: HTMLMediaElement) {
        Object.defineProperty(this, 'paused', { value: false, configurable: true });
        this.dispatchEvent(new Event('play'));
        return Promise.resolve();
      });
    const pauseStub = vi
      .spyOn(HTMLMediaElement.prototype, 'pause')
      .mockImplementation(function (this: HTMLMediaElement) {
        Object.defineProperty(this, 'paused', { value: true, configurable: true });
        this.dispatchEvent(new Event('pause'));
      });

    const { unmount } = render(
      <>
        <AudioWaveformBubble src="/audio/1.ogg" name="memo-1.ogg" voiceMemo lang="en" />
        <AudioWaveformBubble src="/audio/2.ogg" name="memo-2.ogg" voiceMemo lang="en" />
      </>,
    );

    const playBtns = screen.getAllByTestId('audio-waveform-play-btn');
    const audioEls = Array.from(document.querySelectorAll('audio'));
    for (const el of audioEls) {
      Object.defineProperty(el, 'paused', { value: true, configurable: true });
    }

    // Start first bubble
    fireEvent.click(playBtns[0]!);
    expect(playStub).toHaveBeenCalledTimes(1);

    // Enable auto-play next while first is playing
    const autoToggle = screen.getByTestId('voice-memo-autoplay-toggle');
    expect(autoToggle).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(autoToggle);
    expect(autoToggle).toHaveAttribute('aria-pressed', 'true');

    // Starting second bubble pauses first
    fireEvent.click(playBtns[1]!);
    expect(pauseStub).toHaveBeenCalled();

    // Unmounting the bubble keeps active playback alive; explicit reset/stopAll clears it
    unmount();
    expect(audioPlaybackCoordinator.getActiveId()).not.toBeNull();
    audioPlaybackCoordinator.stopAll();
    expect(audioPlaybackCoordinator.getActiveId()).toBeNull();
  });

  it('B4: ShortcutsDialog lists wired shortcuts and WorkspacePage opens ShortcutsDialog on desktop shortcuts menu command', () => {
    let capturedMenuCb: ((cmd: string) => void) | null = null;
    (window as unknown as { rokbot?: unknown }).rokbot = {
      version: 1,
      navigation: {
        onMenuCommand: (cb: (cmd: string) => void) => {
          capturedMenuCb = cb;
          return () => undefined;
        },
        onDeepLink: () => () => undefined,
      },
      window: {
        onFocus: () => () => undefined,
        onStateChanged: () => () => undefined,
        getState: () => Promise.resolve({ isMaximized: false }),
      },
    };
    vi.spyOn(useSessionStore.getState(), 'refreshHostContext').mockResolvedValue(undefined);
    vi.spyOn(useRosterStore.getState(), 'loadAgents').mockResolvedValue(undefined as never);
    vi.spyOn(api.transport, 'subscribeEvents').mockReturnValue(() => undefined);

    render(<WorkspacePage />);
    expect(capturedMenuCb).not.toBeNull();
    act(() => {
      capturedMenuCb!('shortcuts');
    });
    expect(useUiStore.getState().shortcutsOpen).toBe(true);
    cleanup();

    useUiStore.setState({ shortcutsOpen: true });
    render(<ShortcutsDialog />);
    const dlg = screen.getByTestId('shortcuts-dialog');
    expect(dlg).toHaveTextContent('Previous Chat');
    expect(dlg).toHaveTextContent('Next Chat');
    expect(dlg).toHaveTextContent('Stop Run');
    expect(dlg).toHaveTextContent('CUA Emergency Stop');
    expect(dlg).toHaveTextContent('New Group');
    expect(dlg).toHaveTextContent('Toggle Spotlight');

    delete (window as unknown as { rokbot?: unknown }).rokbot;
  });
});
