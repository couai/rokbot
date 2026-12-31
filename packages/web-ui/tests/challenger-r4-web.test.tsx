import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentSummary } from '@rokbot/protocol';
import { AudioWaveformBubble, audioPlaybackCoordinator } from '@/components/chat/AudioWaveformBubble';
import { CanvasSubTab, RoutinesSubTab } from '@/components/detail/BotDetailSubTabs';
import { StageViewerPane } from '@/components/stage/StageViewers';
import { ShortcutsDialog } from '@/components/workspace/ShortcutsDialog';
import { Sidebar } from '@/components/workspace/Sidebar';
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

describe('Challenger R4 Web Probes (B1-B4)', () => {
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

  it('B1: CanvasSubTab enforces sandbox="allow-scripts" (no allow-same-origin) + auto-reloads on taskProgressRevision, and StageViewerPane handles refresh & visibility errors gracefully', async () => {
    let version = 1;
    vi.spyOn(api, 'listCanvases').mockImplementation(async () => ({
      canvases: [
        {
          id: 'cnv-r4',
          agentId: 'bot-1',
          title: `Canvas V${version}`,
          visibility: 'private',
          appUrl: '/canvas/app/cnv-r4',
          publicUrl: null,
        },
      ],
    }));
    vi.spyOn(api, 'getCanvas').mockImplementation(async () => ({
      canvas: {
        id: 'cnv-r4',
        agentId: 'bot-1',
        title: `Canvas V${version}`,
        visibility: 'private',
        appUrl: '/canvas/app/cnv-r4',
        publicUrl: null,
        html: `<h1>Version ${version}</h1>`,
      } as never,
    }));

    render(<CanvasSubTab agentId="bot-1" />);
    fireEvent.click(await screen.findByText('Canvas V1'));

    const iframe = (await screen.findByTestId('canvas-preview-iframe')) as HTMLIFrameElement;
    expect(iframe.getAttribute('sandbox')).toBe('allow-scripts');
    expect(iframe.getAttribute('sandbox')).not.toContain('allow-same-origin');
    await waitFor(() => {
      expect(iframe.getAttribute('srcdoc')).toContain('Version 1');
    });

    // Simulate SSE task-progress canvasUpdated bump
    version = 2;
    act(() => {
      useUiStore.setState({ taskProgressRevision: 1 });
    });
    await waitFor(() => {
      expect(iframe.getAttribute('srcdoc')).toContain('Version 2');
    });

    cleanup();

    // StageViewerPane visibility failure surfaces toast without crashing
    vi.spyOn(api, 'setCanvasVisibility').mockRejectedValueOnce(new Error('public canvas sharing disabled'));
    render(
      <StageViewerPane
        item={{
          id: 'canvas-cnv-r4',
          kind: 'canvas',
          title: 'Canvas V2',
          url: '/canvas/app/cnv-r4',
        }}
      />,
    );
    const visBtn = await screen.findByTestId('stage-canvas-visibility-btn');
    fireEvent.click(visBtn);
    await waitFor(() => {
      expect(useUiStore.getState().toasts.some((t) => t.message.includes('public canvas sharing disabled'))).toBe(true);
    });
    const stageIframe = screen.getByTestId('stage-canvas-iframe') as HTMLIFrameElement;
    expect(stageIframe.getAttribute('sandbox')).toBe('allow-scripts');
    expect(stageIframe.getAttribute('sandbox')).not.toContain('allow-same-origin');
  });

  it('B1: RoutinesSubTab surfaces HTTP 409 error inline on Test Webhook failure', async () => {
    vi.spyOn(api, 'getAgentAutomations').mockResolvedValue([
      {
        id: 'auto-paused',
        agentId: 'bot-1',
        name: 'Paused Hook',
        prompt: 'Run',
        enabled: false,
        triggerType: 'webhook',
        schedule: { kind: 'webhook' },
        webhook: { id: 'wh-paused' },
      } as never,
    ]);
    vi.spyOn(api, 'getAutomationRuns').mockResolvedValue([]);
    vi.spyOn(api, 'getAutomationWebhookCredential').mockResolvedValue({
      automationId: 'auto-paused',
      webhookId: 'wh-paused',
      url: '/webhooks/trigger/wh-paused',
      secret: 'sec',
      header: 'Authorization: Bearer sec',
    });
    vi.spyOn(api, 'testWebhook').mockRejectedValueOnce(new Error('routine is paused'));

    render(<RoutinesSubTab agentId="bot-1" />);
    fireEvent.click(await screen.findByText('Paused Hook'));
    fireEvent.click(await screen.findByTestId('routine-webhook-test-btn'));
    expect(await screen.findByTestId('routine-webhook-test-result')).toHaveTextContent('routine is paused');
  });

  it('B2: Sidebar Retry All forces retryItem(id, true) even when every failed item has permanentError=true', async () => {
    const retrySpy = vi.fn().mockResolvedValue(true);
    useOutboxStore.setState({
      items: [
        {
          id: 'outbox-p1',
          agentId: 'bot-1',
          clientNonce: 'n-p1',
          prompt: 'First permanent',
          attachmentPaths: [],
          attachmentNames: [],
          attempts: 5,
          nextAttemptAt: 0,
          createdAt: 1000,
          lastError: 'HTTP 400',
          permanentError: true,
        },
        {
          id: 'outbox-p2',
          agentId: 'bot-2',
          clientNonce: 'n-p2',
          prompt: 'Second permanent',
          attachmentPaths: [],
          attachmentNames: [],
          attempts: 5,
          nextAttemptAt: 0,
          createdAt: 2000,
          lastError: 'HTTP 404',
          permanentError: true,
        },
      ],
      retryItem: retrySpy,
    });

    render(<Sidebar />);
    const badge = screen.getByTestId('sidebar-outbox-badge');
    expect(badge).toHaveTextContent('2');
    fireEvent.click(badge);

    fireEvent.click(screen.getByTestId('sidebar-outbox-retry-all'));
    await waitFor(() => {
      expect(retrySpy).toHaveBeenCalledTimes(2);
      expect(retrySpy).toHaveBeenNthCalledWith(1, 'outbox-p1', true);
      expect(retrySpy).toHaveBeenNthCalledWith(2, 'outbox-p2', true);
    });
  });

  it('B3: AudioPlaybackCoordinator shares autoAdvanceEnabled, advances sequentially, preserves chip when paused, and cleans up on unmount', () => {
    const playCalls: string[] = [];
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(function (this: HTMLMediaElement) {
      playCalls.push(this.getAttribute('src') ?? '');
      Object.defineProperty(this, 'paused', { value: false, configurable: true });
      this.dispatchEvent(new Event('play'));
      return Promise.resolve();
    });
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(function (this: HTMLMediaElement) {
      Object.defineProperty(this, 'paused', { value: true, configurable: true });
      this.dispatchEvent(new Event('pause'));
    });

    const { rerender, unmount } = render(
      <>
        <AudioWaveformBubble src="/audio/a.ogg" name="a.ogg" voiceMemo lang="en" />
        <AudioWaveformBubble src="/audio/b.ogg" name="b.ogg" voiceMemo lang="en" />
        <AudioWaveformBubble src="/audio/c.ogg" name="c.ogg" voiceMemo lang="en" />
      </>,
    );

    const audios = Array.from(document.querySelectorAll('audio'));
    for (const a of audios) {
      Object.defineProperty(a, 'paused', { value: true, configurable: true });
    }
    const playBtns = screen.getAllByTestId('audio-waveform-play-btn');

    // Play bubble 1 and enable coordinator-level auto-play
    fireEvent.click(playBtns[0]!);
    fireEvent.click(screen.getByTestId('voice-memo-autoplay-toggle'));
    expect(audioPlaybackCoordinator.getAutoAdvanceEnabled()).toBe(true);

    // Bubble 1 ends -> advances to bubble 2
    act(() => {
      Object.defineProperty(audios[0]!, 'paused', { value: true, configurable: true });
      audios[0]!.dispatchEvent(new Event('ended'));
    });
    expect(playCalls).toEqual(['/audio/a.ogg', '/audio/b.ogg']);

    // Bubble 2 stays synced to shared autoAdvanceEnabled (true) -> ending bubble 2 advances to bubble 3
    const b2Toggle = screen.getByTestId('voice-memo-autoplay-toggle');
    expect(b2Toggle).toHaveAttribute('aria-pressed', 'true');
    act(() => {
      Object.defineProperty(audios[1]!, 'paused', { value: true, configurable: true });
      audios[1]!.dispatchEvent(new Event('ended'));
    });
    expect(playCalls).toEqual(['/audio/a.ogg', '/audio/b.ogg', '/audio/c.ogg']);

    // Turning auto-play OFF stops advancing when bubble 3 ends
    fireEvent.click(screen.getByTestId('voice-memo-autoplay-toggle'));
    expect(audioPlaybackCoordinator.getAutoAdvanceEnabled()).toBe(false);
    act(() => {
      Object.defineProperty(audios[2]!, 'paused', { value: true, configurable: true });
      audios[2]!.dispatchEvent(new Event('ended'));
    });
    expect(playCalls).toEqual(['/audio/a.ogg', '/audio/b.ogg', '/audio/c.ogg']);
    expect(audioPlaybackCoordinator.getActiveId()).toBeNull();

    // Pausing keeps the toggle visible on the last-interacted bubble; toggling ON resumes playback
    fireEvent.click(playBtns[1]!);
    fireEvent.click(playBtns[1]!);
    expect(audioPlaybackCoordinator.getActiveId()).toBeNull();
    const pausedToggle = screen.getByTestId('voice-memo-autoplay-toggle');
    expect(pausedToggle).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(pausedToggle);
    expect(audioPlaybackCoordinator.getAutoAdvanceEnabled()).toBe(true);
    expect(playCalls).toEqual([
      '/audio/a.ogg',
      '/audio/b.ogg',
      '/audio/c.ogg',
      '/audio/b.ogg',
      '/audio/b.ogg',
    ]);
    expect(audioPlaybackCoordinator.getActiveId()).not.toBeNull();

    // Unmounting active bubble preserves active playback so scrolling off-screen never cuts off audio
    const activeBeforeUnmount = audioPlaybackCoordinator.getActiveId();
    rerender(<AudioWaveformBubble src="/audio/c.ogg" name="c.ogg" voiceMemo lang="en" />);
    expect(audioPlaybackCoordinator.getActiveId()).toBe(activeBeforeUnmount);

    unmount();
    expect(audioPlaybackCoordinator.getActiveId()).toBe(activeBeforeUnmount);

    audioPlaybackCoordinator.stopAll();
    expect(audioPlaybackCoordinator.getActiveId()).toBeNull();
  });

  it('B4: ShortcutsDialog includes View zoom (0/=/-) and shortcuts dialog (/) entries', () => {
    useUiStore.setState({ shortcutsOpen: true });
    render(<ShortcutsDialog />);
    const dlg = screen.getByTestId('shortcuts-dialog');
    expect(dlg).toHaveTextContent('Reset Zoom');
    expect(dlg).toHaveTextContent('Zoom In');
    expect(dlg).toHaveTextContent('Zoom Out');
    expect(dlg).toHaveTextContent('Open Keyboard Shortcuts');
    expect(dlg).toHaveTextContent('Settings');
  });
});
