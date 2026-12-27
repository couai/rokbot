import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CallBarShell } from '@/components/workspace/CallBarShell';
import { SpotlightShell } from '@/components/workspace/SpotlightShell';
import { api } from '@/transport';
import { DESKTOP_BRIDGE_VERSION } from '@/transport/desktop-bridge';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';

if (typeof window !== 'undefined' && typeof window.PointerEvent === 'undefined') {
  class PolyfillPointerEvent extends MouseEvent {
    readonly pointerId: number;
    readonly pointerType: string;
    constructor(type: string, params: PointerEventInit = {}) {
      super(type, params);
      this.pointerId = params.pointerId ?? 1;
      this.pointerType = params.pointerType ?? 'mouse';
    }
  }
  (window as unknown as { PointerEvent: typeof PointerEvent }).PointerEvent =
    PolyfillPointerEvent as unknown as typeof PointerEvent;
}

describe('SpotlightShell floating, feedback & drag behavior', () => {
  const hideSpotlightMock = vi.fn();
  const openPopoutMock = vi.fn();
  const resizeMock = vi.fn();
  const dragStartMock = vi.fn();
  const dragMoveMock = vi.fn();
  const dragEndMock = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    document.documentElement.classList.remove('rok-transparent-shell');

    hideSpotlightMock.mockResolvedValue(undefined);
    openPopoutMock.mockResolvedValue(true);
    resizeMock.mockResolvedValue(undefined);
    dragStartMock.mockResolvedValue({ x: 360, y: 120 });
    dragEndMock.mockResolvedValue(undefined);

    vi.stubGlobal(
      'requestAnimationFrame',
      ((cb: FrameRequestCallback) => {
        cb(0);
        return 1;
      }) as typeof requestAnimationFrame,
    );
    vi.stubGlobal('cancelAnimationFrame', vi.fn());

    useSessionStore.setState({
      lang: 'zh',
      hostSettings: { mainAgentId: 'main' } as never,
      refreshHostContext: vi.fn().mockResolvedValue(undefined),
      loadModelSummary: vi.fn().mockResolvedValue(undefined),
    });
    useRosterStore.setState({
      agents: [{ id: 'main', name: 'RokBot', isGroup: false } as never],
      loadAgents: vi.fn().mockResolvedValue(undefined),
    });

    (window as unknown as { rokbotDesktop?: unknown }).rokbotDesktop = {
      version: DESKTOP_BRIDGE_VERSION,
      window: {
        hideSpotlight: hideSpotlightMock,
        openPopout: openPopoutMock,
      },
      spotlight: {
        getPrefs: vi.fn().mockResolvedValue({ shortcut: 'CmdOrCtrl+Shift+Space', cursorFollow: false }),
        setPrefs: vi.fn(),
        resize: resizeMock,
        dragStart: dragStartMock,
        dragMove: dragMoveMock,
        dragEnd: dragEndMock,
      },
    };
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    delete (window as unknown as { rokbotDesktop?: unknown }).rokbotDesktop;
  });

  it('uses crisp non-blurred surface, does NOT vanish on blank-area click, and closes on Esc or close button', async () => {
    render(<SpotlightShell />);
    await waitFor(() => {
      expect(document.documentElement.classList.contains('rok-transparent-shell')).toBe(true);
    });

    const card = screen.getByTestId('spotlight-card');
    expect(card.className).not.toContain('backdrop-blur');

    const input = await screen.findByTestId('composer-input');
    const closeBtn = screen.getByTestId('spotlight-close-btn');
    expect(closeBtn.className).toContain('cursor-pointer');

    fireEvent.change(input, { target: { value: 'hi' } });
    const sendBtn = await screen.findByTestId('composer-send-btn');
    expect(sendBtn.className).toContain('cursor-pointer');

    // Clicking blank area outside the card must NOT dismiss Spotlight
    const shell = screen.getByTestId('spotlight-shell');
    fireEvent.click(shell);
    expect(hideSpotlightMock).not.toHaveBeenCalled();

    // Esc & close button DO dismiss
    fireEvent.keyDown(shell, { key: 'Escape' });
    expect(hideSpotlightMock).toHaveBeenCalledTimes(1);

    fireEvent.click(closeBtn);
    expect(hideSpotlightMock).toHaveBeenCalledTimes(2);
  });

  it('supports dragging via the card surface and switches cursor to cursor-grabbing', async () => {
    render(<SpotlightShell />);
    const card = screen.getByTestId('spotlight-card');
    const handle = screen.getByTestId('spotlight-drag-handle');
    expect(card.className).toContain('cursor-grab');

    fireEvent.pointerDown(handle, { button: 0, screenX: 200, screenY: 100 });
    expect(dragStartMock).toHaveBeenCalledTimes(1);

    fireEvent.pointerMove(handle, { button: 0, screenX: 240, screenY: 130 });
    await waitFor(() => {
      expect(card.className).toContain('cursor-grabbing');
      expect(dragMoveMock).toHaveBeenCalledTimes(1);
    });

    fireEvent.pointerUp(handle, { button: 0, screenX: 240, screenY: 130 });
    expect(dragEndMock).toHaveBeenCalledTimes(1);
    expect(card.className).toContain('cursor-grab');
  });

  it('sends prompt inline via Composer and expands transcript with Open in Main button', async () => {
    const sendSpy = vi.spyOn(api, 'sendPrompt').mockResolvedValueOnce({ ok: true, accepted: true, runId: 'r-1' } as never);
    render(<SpotlightShell />);
    const input = (await screen.findByTestId('composer-input')) as HTMLTextAreaElement;

    fireEvent.change(input, { target: { value: '帮我查天气' } });
    fireEvent.click(await screen.findByTestId('composer-send-btn'));

    await waitFor(() => {
      expect(sendSpy).toHaveBeenCalledWith(expect.objectContaining({ agentId: 'main', prompt: '帮我查天气' }));
      expect(screen.getByTestId('spotlight-transcript')).toBeTruthy();
      expect(screen.getByTestId('spotlight-open-main-btn')).toBeTruthy();
    });
  });
});

describe('CallBarShell floating drag & expandable in-place chat popover', () => {
  const resizeMock = vi.fn();
  const dragStartMock = vi.fn();
  const dragMoveMock = vi.fn();
  const dragEndMock = vi.fn();
  const sendTextMock = vi.fn();
  const sendActionMock = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    document.documentElement.classList.remove('rok-transparent-shell');

    resizeMock.mockResolvedValue({
      x: 512,
      y: 12,
      width: 416,
      height: 428,
      verticalAlign: 'top',
    });
    dragStartMock.mockResolvedValue({ x: 512, y: 12 });
    dragEndMock.mockResolvedValue({ x: 560, y: 40 });
    sendTextMock.mockResolvedValue(true);
    sendActionMock.mockResolvedValue(undefined);

    vi.stubGlobal(
      'requestAnimationFrame',
      ((cb: FrameRequestCallback) => {
        cb(0);
        return 1;
      }) as typeof requestAnimationFrame,
    );
    vi.stubGlobal('cancelAnimationFrame', vi.fn());

    useSessionStore.setState({ lang: 'zh' });

    (window as unknown as { rokbotDesktop?: unknown }).rokbotDesktop = {
      version: DESKTOP_BRIDGE_VERSION,
      callBar: {
        getState: vi.fn().mockResolvedValue({
          visible: true,
          agentId: 'bot-1',
          agentName: 'Jarvis',
          phase: 'live',
          activity: 'agent-speaking',
          elapsedSec: 42,
          transcript: [
            { id: 't1', role: 'user', text: '今天天气怎么样？' },
            { id: 't2', role: 'assistant', text: '今天晴朗，气温 22 度。' },
          ],
          streamingText: '非常适合出门散步。',
        }),
        show: vi.fn(),
        hide: vi.fn(),
        updateState: vi.fn(),
        setInteractive: vi.fn(),
        resize: resizeMock,
        dragStart: dragStartMock,
        dragMove: dragMoveMock,
        dragEnd: dragEndMock,
        sendText: sendTextMock,
        sendAction: sendActionMock,
        onStateChanged: () => () => {},
        onAction: () => () => {},
      },
    };
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    delete (window as unknown as { rokbotDesktop?: unknown }).rokbotDesktop;
  });

  it('uses crisp non-blurred surface and supports dragging on pill body without triggering drag from action buttons', async () => {
    render(<CallBarShell />);
    await waitFor(() => {
      expect(document.documentElement.classList.contains('rok-transparent-shell')).toBe(true);
    });

    const pill = await screen.findByTestId('call-bar-pill');
    expect(pill.className).toContain('cursor-grab');
    expect(pill.className).not.toContain('backdrop-blur');

    const muteBtn = screen.getByTestId('call-bar-mute-btn');
    fireEvent.pointerDown(muteBtn, { button: 0, screenX: 100, screenY: 100 });
    expect(dragStartMock).not.toHaveBeenCalled();

    fireEvent.pointerDown(pill, { button: 0, screenX: 100, screenY: 100 });
    expect(dragStartMock).toHaveBeenCalledTimes(1);

    fireEvent.pointerMove(pill, { button: 0, screenX: 140, screenY: 120 });
    await waitFor(() => {
      expect(pill.className).toContain('cursor-grabbing');
      expect(dragMoveMock).toHaveBeenCalledTimes(1);
    });

    fireEvent.pointerUp(pill, { button: 0, screenX: 140, screenY: 120 });
    expect(dragEndMock).toHaveBeenCalledTimes(1);
  });

  it('expands in-place chat popover instead of opening main window, sends live text, and collapses on Escape', async () => {
    render(<CallBarShell />);
    const chatBtn = await screen.findByTestId('call-bar-chat-btn');

    fireEvent.click(chatBtn);
    const popover = await screen.findByTestId('call-bar-chat-popover');
    expect(popover).toBeTruthy();
    expect(popover.className).not.toContain('backdrop-blur');
    expect(sendActionMock).not.toHaveBeenCalledWith('focus-chat');
    expect(resizeMock).toHaveBeenCalledWith(416, 428, { focusable: true });

    expect(screen.getByText('今天天气怎么样？')).toBeTruthy();
    expect(screen.getByText('今天晴朗，气温 22 度。')).toBeTruthy();
    expect(screen.getByText('非常适合出门散步。')).toBeTruthy();

    const input = screen.getByTestId('call-bar-chat-input') as HTMLInputElement;
    fireEvent.change(input, { target: { value: '帮我订一杯咖啡' } });
    fireEvent.click(screen.getByTestId('call-bar-chat-send-btn'));

    await waitFor(() => {
      expect(sendTextMock).toHaveBeenCalledWith('帮我订一杯咖啡');
    });

    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => {
      expect(screen.queryByTestId('call-bar-chat-popover')).toBeNull();
    });
    expect(resizeMock).toHaveBeenCalledWith(416, 72, { focusable: false });
  });

  it('flips stack direction to flex-col-reverse when resize reports verticalAlign bottom', async () => {
    resizeMock.mockResolvedValue({
      x: 512,
      y: 440,
      width: 416,
      height: 428,
      verticalAlign: 'bottom',
    });

    render(<CallBarShell />);
    const chatBtn = await screen.findByTestId('call-bar-chat-btn');
    fireEvent.click(chatBtn);

    await waitFor(() => {
      const shell = screen.getByTestId('call-bar-shell');
      expect(shell.className).toContain('flex-col-reverse');
    });
  });

  it('collapses expanded chat and resets window height when hidden (even with stale phase live) and re-shown for Call #2', async () => {
    let emitState: ((s: Record<string, unknown>) => void) | null = null;
    (window as unknown as { rokbotDesktop: { callBar: Record<string, unknown> } }).rokbotDesktop.callBar = {
      getState: vi.fn().mockResolvedValue({
        visible: true,
        showSeq: 1,
        agentId: 'bot-1',
        agentName: 'Jarvis',
        phase: 'live',
        activity: 'agent-speaking',
        elapsedSec: 42,
      }),
      show: vi.fn(),
      hide: vi.fn(),
      updateState: vi.fn(),
      setInteractive: vi.fn(),
      resize: resizeMock,
      dragStart: dragStartMock,
      dragMove: dragMoveMock,
      dragEnd: dragEndMock,
      sendText: sendTextMock,
      sendAction: sendActionMock,
      onStateChanged: (cb: (s: Record<string, unknown>) => void) => {
        emitState = cb;
        return () => {
          emitState = null;
        };
      },
      onAction: () => () => {},
    };

    render(<CallBarShell />);
    const chatBtn = await screen.findByTestId('call-bar-chat-btn');
    fireEvent.click(chatBtn);
    expect(await screen.findByTestId('call-bar-chat-popover')).toBeTruthy();
    expect(resizeMock).toHaveBeenLastCalledWith(416, 428, { focusable: true });

    // Hide Call #1 with stale phase: 'live' (old bug scenario)
    resizeMock.mockClear();
    await act(async () => {
      emitState?.({
        visible: false,
        showSeq: 1,
        agentId: 'bot-1',
        agentName: 'Jarvis',
        phase: 'live',
      });
    });
    expect(screen.queryByTestId('call-bar-shell')).toBeNull();
    expect(screen.queryByTestId('call-bar-chat-popover')).toBeNull();

    // Hide with phase: 'ended'
    await act(async () => {
      emitState?.({
        visible: false,
        showSeq: 1,
        agentId: 'bot-1',
        agentName: 'Jarvis',
        phase: 'ended',
      });
    });
    expect(screen.queryByTestId('call-bar-shell')).toBeNull();

    // Start Call #2
    await act(async () => {
      emitState?.({
        visible: true,
        showSeq: 2,
        agentId: 'bot-1',
        agentName: 'Jarvis',
        phase: 'connecting',
        activity: 'quiet',
        elapsedSec: 0,
      });
    });

    const shell = await screen.findByTestId('call-bar-shell');
    expect(shell.className).toContain('overflow-clip');
    expect(screen.getByTestId('call-bar-pill')).toBeTruthy();
    expect(screen.queryByTestId('call-bar-chat-popover')).toBeNull();
    await waitFor(() => {
      expect(resizeMock).toHaveBeenCalledWith(416, 72, { focusable: false });
    });
  });

  it('collapses expanded chat and scrolls only the inner transcript list on rapid showSeq transition', async () => {
    let emitState: ((s: Record<string, unknown>) => void) | null = null;
    (window as unknown as { rokbotDesktop: { callBar: Record<string, unknown> } }).rokbotDesktop.callBar = {
      getState: vi.fn().mockResolvedValue({
        visible: true,
        showSeq: 1,
        agentId: 'bot-1',
        agentName: 'Jarvis',
        phase: 'live',
        activity: 'agent-speaking',
        elapsedSec: 12,
      }),
      show: vi.fn(),
      hide: vi.fn(),
      updateState: vi.fn(),
      setInteractive: vi.fn(),
      resize: resizeMock,
      dragStart: dragStartMock,
      dragMove: dragMoveMock,
      dragEnd: dragEndMock,
      sendText: sendTextMock,
      sendAction: sendActionMock,
      onStateChanged: (cb: (s: Record<string, unknown>) => void) => {
        emitState = cb;
        return () => {
          emitState = null;
        };
      },
      onAction: () => () => {},
    };

    render(<CallBarShell />);
    fireEvent.click(await screen.findByTestId('call-bar-chat-btn'));
    expect(await screen.findByTestId('call-bar-chat-popover')).toBeTruthy();

    // Jump directly from showSeq: 1 -> showSeq: 2 without an intermediate hidden render
    resizeMock.mockClear();
    await act(async () => {
      emitState?.({
        visible: true,
        showSeq: 2,
        agentId: 'bot-1',
        agentName: 'Jarvis',
        phase: 'connecting',
        activity: 'quiet',
        elapsedSec: 0,
      });
    });

    expect(screen.queryByTestId('call-bar-chat-popover')).toBeNull();
    expect(screen.getByTestId('call-bar-pill')).toBeTruthy();
    await waitFor(() => {
      expect(resizeMock).toHaveBeenCalledWith(416, 72, { focusable: false });
    });

    // Expanding in Call #2 and receiving new transcript lines must only scroll the inner list
    fireEvent.click(screen.getByTestId('call-bar-chat-btn'));
    const popover = await screen.findByTestId('call-bar-chat-popover');
    const shell = screen.getByTestId('call-bar-shell');
    const listEl = popover.querySelector('.overflow-y-auto') as HTMLDivElement;
    expect(listEl).toBeTruthy();
    Object.defineProperty(listEl, 'scrollHeight', { value: 640, configurable: true });
    listEl.scrollTop = 0;
    shell.scrollTop = 0;

    await act(async () => {
      emitState?.({
        visible: true,
        showSeq: 2,
        agentId: 'bot-1',
        agentName: 'Jarvis',
        phase: 'live',
        activity: 'agent-speaking',
        transcript: [
          { id: 'n1', role: 'user', text: '第一句' },
          { id: 'n2', role: 'assistant', text: '第二句回复很长' },
        ],
      });
    });

    expect(listEl.scrollTop).toBe(640);
    expect(shell.scrollTop).toBe(0);
  });
});
