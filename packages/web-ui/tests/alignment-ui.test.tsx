import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { CallBarShell } from '../src/components/workspace/CallBarShell';
import { FloatingApprovalShell } from '../src/components/workspace/FloatingApprovalShell';
import { ScreenPickOverlayShell } from '../src/components/workspace/ScreenPickOverlayShell';
import { SpotlightShell } from '../src/components/workspace/SpotlightShell';
import {
  CanvasFeedbackCard,
  parseCanvasFeedbackPrompt,
} from '../src/components/chat/CanvasFeedbackCard';
import { stripScreenContextPrefix } from '../src/components/chat/TranscriptEntryCard';
import { appendVoiceTranscriptLine } from '../src/components/chat/VoiceCallOverlay';
import { useChatStore } from '../src/stores/chat-store';
import { useRosterStore } from '../src/stores/roster-store';
import { useSessionStore } from '../src/stores/session-store';
import { api } from '../src/transport';
import type { ScreenPickOverlayState } from '../src/transport/desktop-bridge';

function installDesktopMock(overrides: Record<string, unknown> = {}) {
  (window as unknown as { rokbotDesktop?: unknown }).rokbotDesktop = {
    version: 1,
    platform: 'darwin',
    ...overrides,
  };
}

describe('Grok Bot 1.15.1 alignment UI', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    delete (window as unknown as { rokbotDesktop?: unknown }).rokbotDesktop;
    useSessionStore.setState({
      lang: 'zh',
      hostSettings: { mainAgentId: 'bot-1' },
      refreshHostContext: vi.fn().mockResolvedValue(undefined),
      loadModelSummary: vi.fn().mockResolvedValue(undefined),
    } as never);
    useRosterStore.setState({
      agents: [
        { id: 'bot-1', name: 'Alpha', avatarColor: '#1680f3', avatarShape: 'circle' },
        { id: 'bot-2', name: 'Beta', avatarColor: '#e52f8b', avatarShape: 'diamond' },
      ] as never,
      loadAgents: vi.fn().mockResolvedValue(undefined),
    } as never);
    useChatStore.setState({
      entriesByAgent: {},
      openChat: vi.fn().mockResolvedValue(undefined),
      refreshTail: vi.fn().mockResolvedValue(undefined),
    } as never);
  });

  it('ScreenPickOverlayShell renders hover box, app chip, drag marquee, and voice border', async () => {
    const overlayHover = vi.fn();
    const overlayPickArea = vi.fn().mockResolvedValue(null);
    const overlayTabSwitch = vi.fn();
    const state: ScreenPickOverlayState = {
      active: true,
      voiceActive: true,
      bot: { agentId: 'bot-1', name: 'Alpha', color: '#e52f8b' },
      hover: {
        appName: 'Safari',
        label: 'Docs',
        windowFrame: { x: 10, y: 10, width: 600, height: 400 },
        rect: { x: 100, y: 80, width: 240, height: 120 },
      },
      selections: [],
      pointer: null,
    };
    installDesktopMock({
      screenPick: {
        getState: vi.fn().mockResolvedValue(state),
        onStateChanged: () => () => undefined,
        overlayHover,
        overlayPick: vi.fn(),
        overlayPickArea,
        overlayTabSwitch,
        overlayCancel: vi.fn(),
      },
    });

    render(<ScreenPickOverlayShell />);
    const overlay = await screen.findByTestId('screen-pick-overlay');
    expect(overlay.getAttribute('data-voice-active')).toBe('true');
    expect(await screen.findByTestId('screen-pick-hover-chip')).toBeTruthy();

    fireEvent(
      overlay,
      Object.assign(new MouseEvent('pointerdown', { bubbles: true, button: 0, clientX: 50, clientY: 60 }), {
        pointerId: 1,
      }),
    );
    fireEvent(
      overlay,
      Object.assign(new MouseEvent('pointermove', { bubbles: true, clientX: 250, clientY: 180 }), {
        pointerId: 1,
      }),
    );
    expect(screen.getByTestId('screen-pick-marquee')).toBeTruthy();
    fireEvent(
      overlay,
      Object.assign(new MouseEvent('pointerup', { bubbles: true, button: 0, clientX: 250, clientY: 180 }), {
        pointerId: 1,
      }),
    );
    expect(overlayPickArea).toHaveBeenCalledWith(
      { x: 50, y: 60, width: 200, height: 120 },
      { additive: false },
    );

    fireEvent.keyDown(window, { key: 'Tab' });
    expect(overlayTabSwitch).toHaveBeenCalledWith(1);
  });

  it('SpotlightShell reuses formal Composer with voice, searchable Bot picker, real pick image attachment, and click-through', async () => {
    const setBot = vi.fn().mockResolvedValue(undefined);
    const stopPick = vi.fn().mockResolvedValue(undefined);
    const setIgnoreMouse = vi.fn().mockResolvedValue(undefined);
    const uploadSpy = vi.spyOn(api, 'uploadAttachment').mockResolvedValue({ path: '/uploads/finder.png' });
    const sendSpy = vi.spyOn(api, 'sendPrompt').mockResolvedValue({ accepted: true });
    let pickedCb: ((payload: unknown) => void) | undefined;

    useChatStore.setState({
      draftByAgent: {},
      optimisticByAgent: {},
      entriesByAgent: {},
    });

    installDesktopMock({
      spotlight: {
        resize: vi.fn().mockResolvedValue(undefined),
        setIgnoreMouse,
        onFocusAgent: () => () => undefined,
      },
      screenPick: {
        getState: vi.fn().mockResolvedValue({ active: true, voiceActive: false, bot: null, hover: null, selections: [], pointer: null }),
        setBot,
        stop: stopPick,
        start: vi.fn().mockResolvedValue(undefined),
        unselect: vi.fn().mockResolvedValue(true),
        onStateChanged: () => () => undefined,
        onPicked: (cb: (p: unknown) => void) => {
          pickedCb = cb;
          return () => undefined;
        },
        onUnpicked: () => () => undefined,
        onTabSwitch: () => () => undefined,
      },
    });

    render(<SpotlightShell />);
    const input = await screen.findByTestId('composer-input');
    expect(screen.getByTestId('composer-mic-btn')).toBeTruthy();

    // Hover toggles click-through off/on
    const card = screen.getByTestId('spotlight-card');
    fireEvent.mouseEnter(card);
    expect(setIgnoreMouse).toHaveBeenCalledWith(false);
    fireEvent.mouseLeave(card);
    expect(setIgnoreMouse).toHaveBeenCalledWith(true);

    // Searchable inline Bot picker inside the card
    fireEvent.click(screen.getByTestId('spotlight-agent-select'));
    const searchInput = await screen.findByTestId('spotlight-agent-search');
    fireEvent.change(searchInput, { target: { value: 'Beta' } });
    const options = screen.getAllByRole('option');
    expect(options.length).toBe(1);
    expect(options[0]!.textContent).toContain('Beta');
    fireEvent.keyDown(searchInput, { key: 'Enter' });

    await waitFor(() => {
      expect(setBot).toHaveBeenCalledWith(expect.objectContaining({ agentId: 'bot-2', name: 'Beta' }));
    });

    // Inject a screen pick and confirm it uploads directly into Composer draft attachments
    pickedCb?.({
      mode: 'first',
      replaces: [],
      item: {
        pickId: 'pick-99',
        scope: 'area',
        displayId: '1',
        rect: { x: 10, y: 20, width: 200, height: 100 },
        target: { appName: 'Finder', windowTitle: 'Files', frame: { x: 0, y: 0, width: 800, height: 600 }, rect: { x: 10, y: 20, width: 200, height: 100 } },
        screenshot: { base64: 'AAA=', mimeType: 'image/png', width: 200, height: 100, filename: 'finder.png' },
        createdAtMs: 1,
      },
    });

    await waitFor(() => {
      expect(uploadSpy).toHaveBeenCalledWith(
        expect.objectContaining({ agentId: 'bot-2', bytesBase64: 'AAA=' }),
      );
      const draft = useChatStore.getState().draftByAgent['bot-2'];
      expect(draft?.attachments[0]?.status).toBe('ready');
      expect(draft?.attachments[0]?.committedPath).toBe('/uploads/finder.png');
    });

    fireEvent.change(input, { target: { value: '这是什么？' } });
    fireEvent.click(screen.getByTestId('composer-send-btn'));

    await waitFor(() => {
      expect(sendSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          agentId: 'bot-2',
          prompt: '这是什么？',
          attachmentPaths: ['/uploads/finder.png'],
        }),
      );
      expect(stopPick).toHaveBeenCalled();
      expect(screen.getByTestId('spotlight-transcript')).toBeTruthy();
    });

    // Verify legacy [Screen Context #1: ...] prefix is stripped cleanly on display
    expect(
      stripScreenContextPrefix('[Screen Context #1: ego lite — App Store Connect (1610x809)]\n帮我看看这里'),
    ).toBe('帮我看看这里');
    expect(
      stripScreenContextPrefix('[Screen Context #1: ego lite — App Store Connect (1610x809)]'),
    ).toBe('');
  });

  it('CallBarShell enables click-through when idle and disables on pointer enter', async () => {
    const setInteractive = vi.fn().mockResolvedValue(undefined);
    installDesktopMock({
      callBar: {
        getState: vi.fn().mockResolvedValue({ visible: true, phase: 'live', agentId: 'bot-1', agentName: 'Alpha' }),
        onStateChanged: () => () => undefined,
        onAction: () => () => undefined,
        setInteractive,
        resize: vi.fn().mockResolvedValue({ verticalAlign: 'top' }),
        sendAction: vi.fn(),
      },
    });

    render(<CallBarShell />);
    const pill = await screen.findByTestId('call-bar-pill');
    expect(setInteractive).toHaveBeenCalledWith(false);
    fireEvent.pointerEnter(pill);
    expect(setInteractive).toHaveBeenCalledWith(true);
    fireEvent.pointerLeave(pill);
    expect(setInteractive).toHaveBeenLastCalledWith(false);
  });

  it('FloatingApprovalShell records standing grant on Always allow and resolves approval', async () => {
    const recordLocalToolApproval = vi.fn().mockResolvedValue({ id: 'g1' });
    const resolveFloating = vi.fn().mockResolvedValue(true);
    const resolveApi = vi.spyOn(api, 'resolveApproval').mockResolvedValue({} as never);
    installDesktopMock({
      exec: { recordLocalToolApproval },
      floatingApproval: {
        getState: vi.fn().mockResolvedValue({
          visible: true,
          agentId: 'bot-1',
          agentName: 'Alpha',
          entryId: 'ent-1',
          approvalType: 'computer',
          appName: 'Safari',
          tool: 'cua_click',
          title: 'Click Deploy',
        }),
        onStateChanged: () => () => undefined,
        resolve: resolveFloating,
        hide: vi.fn(),
      },
    });

    render(<FloatingApprovalShell />);
    fireEvent.click(await screen.findByTestId('floating-approval-always-btn'));
    await waitFor(() => {
      expect(recordLocalToolApproval).toHaveBeenCalledWith(
        expect.objectContaining({ tool: 'cua_click', appName: 'Safari', standing: true }),
      );
      expect(resolveApi).toHaveBeenCalledWith(
        expect.objectContaining({ agentId: 'bot-1', entryId: 'ent-1', decision: 'always' }),
      );
      expect(resolveFloating).toHaveBeenCalled();
    });
  });

  it('CanvasFeedbackCard parses and renders sentiment badges and drag region box', () => {
    const parsed = parseCanvasFeedbackPrompt(
      '[Canvas Feedback] Canvas "Landing" (cnv-123) at selector "rect:10.0,20.0,30.0,25.0":\n[👎] 按钮对比度不够\n\nPlease update the canvas accordingly.',
    );
    expect(parsed).toMatchObject({
      title: 'Landing',
      canvasId: 'cnv-123',
      sentiment: 'dislike',
      region: { xPct: 10, yPct: 20, wPct: 30, hPct: 25 },
      comment: '按钮对比度不够',
    });

    render(<CanvasFeedbackCard feedback={parsed!} />);
    expect(screen.getByTestId('canvas-feedback-region-box')).toBeTruthy();
    expect(screen.getByTestId('canvas-feedback-sentiment-dislike')).toBeTruthy();
    expect(screen.getByTestId('canvas-feedback-comment').textContent).toBe('按钮对比度不够');
  });

  it('appendVoiceTranscriptLine preserves alternating turns across barge-in and deduplicates done events', () => {
    let lines = appendVoiceTranscriptLine([], { id: 'u1', role: 'user', text: '听得见吗？' });
    lines = appendVoiceTranscriptLine(lines, { id: 'resp-1', role: 'assistant', text: '听得很清楚！' });
    lines = appendVoiceTranscriptLine(lines, { id: 'resp-1', role: 'assistant', text: '听得很清楚！有什么我可以帮你的？' });
    lines = appendVoiceTranscriptLine(lines, { id: 'u2', role: 'user', text: '看得到我的屏幕吗？' });
    lines = appendVoiceTranscriptLine(lines, { id: 'resp-2', role: 'assistant', text: '看得到，正在看小红书后台。' });
    lines = appendVoiceTranscriptLine(lines, { id: 'u3', role: 'user', text: '帮我切换 tab' });
    lines = appendVoiceTranscriptLine(lines, { id: 'resp-3', role: 'assistant', text: '好的，马上为你切换。' });

    expect(lines).toHaveLength(6);
    expect(lines.map((l) => l.role)).toEqual(['user', 'assistant', 'user', 'assistant', 'user', 'assistant']);
    expect(lines[1]?.text).toBe('听得很清楚！有什么我可以帮你的？');
    expect(lines[3]?.text).toBe('看得到，正在看小红书后台。');
  });
});
