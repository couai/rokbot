import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DesktopMountShell } from '@/components/workspace/DesktopMountShell';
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

describe('DesktopMountShell', () => {
  const resizeMock = vi.fn();
  const dragStartMock = vi.fn();
  const dragMoveMock = vi.fn();
  const dragEndMock = vi.fn();
  const setIgnoreMouseMock = vi.fn();
  const hideMock = vi.fn();
  const setAgentMock = vi.fn();
  const openPopoutMock = vi.fn();
  let dismissCallback: (() => void) | null = null;

  beforeEach(() => {
    vi.clearAllMocks();
    dismissCallback = null;
    window.localStorage.clear();
    document.documentElement.classList.remove('rok-transparent-shell');

    resizeMock.mockResolvedValue({
      x: 1148,
      y: 388,
      width: 244,
      height: 488,
      horizontalAlign: 'right',
      verticalAlign: 'bottom',
    });
    dragStartMock.mockResolvedValue({ x: 1328, y: 720 });
    dragEndMock.mockResolvedValue({ x: 1298, y: 690 });
    setIgnoreMouseMock.mockResolvedValue(undefined);
    hideMock.mockResolvedValue({ visible: false });
    setAgentMock.mockResolvedValue({ visible: true, agentId: 'bot-2' });
    openPopoutMock.mockResolvedValue(true);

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
      hostSettings: { mainAgentId: 'main', pinnedAgentIds: ['pinned-bot'] } as never,
      refreshHostContext: vi.fn().mockResolvedValue(undefined),
    });
    useRosterStore.setState({
      agents: Array.from({ length: 10 }, (_, idx) => ({
        id: idx === 0 ? 'main' : idx === 5 ? 'pinned-bot' : `bot-${idx}`,
        name: idx === 0 ? 'RokBot' : idx === 5 ? 'PinnedVIP' : `Bot ${idx}`,
        isGroup: false,
        lastMessageAt: (idx + 1) * 1000,
      })) as never,
      loadAgents: vi.fn().mockResolvedValue(undefined),
    });

    (window as unknown as { rokbotDesktop?: unknown }).rokbotDesktop = {
      version: DESKTOP_BRIDGE_VERSION,
      desktopMount: {
        getState: vi.fn().mockResolvedValue({ visible: true, agentId: 'main' }),
        show: vi.fn(),
        hide: hideMock,
        setIgnoreMouse: setIgnoreMouseMock,
        move: vi.fn(),
        resize: resizeMock,
        dragStart: dragStartMock,
        dragMove: dragMoveMock,
        dragEnd: dragEndMock,
        setAgent: setAgentMock,
        onStateChanged: () => () => {},
        onDismissMenu: (cb: () => void) => {
          dismissCallback = cb;
          return () => {
            dismissCallback = null;
          };
        },
      },
      callBar: {
        getState: vi.fn().mockResolvedValue({ visible: false }),
        show: vi.fn(),
        hide: vi.fn(),
        updateState: vi.fn(),
        setInteractive: vi.fn(),
        sendAction: vi.fn(),
        onStateChanged: () => () => {},
        onAction: () => () => {},
      },
      window: {
        show: vi.fn(),
        focus: vi.fn(),
        openPopout: openPopoutMock,
      },
    };
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    delete (window as unknown as { rokbotDesktop?: unknown }).rokbotDesktop;
  });

  it('uses transparent shell, hand cursor (cursor-pointer), and no white ring', async () => {
    render(<DesktopMountShell />);
    await waitFor(() => {
      expect(document.documentElement.classList.contains('rok-transparent-shell')).toBe(true);
    });

    const orbBtn = screen.getByTestId('desktop-mount-avatar-btn');
    expect(orbBtn.className).toContain('bg-transparent');
    expect(orbBtn.className).toContain('border-0');
    expect(orbBtn.className).toContain('cursor-pointer');
    expect(orbBtn.className).not.toContain('bg-[var(--rok-bg-card)]');
    expect(orbBtn.className).not.toContain('border-[var(--rok-border)]');
  });

  it('opens standalone popout chat on left-click without opening switcher menu', async () => {
    render(<DesktopMountShell />);
    const orbBtn = await screen.findByTestId('desktop-mount-avatar-btn');

    fireEvent.pointerDown(orbBtn, { button: 0, screenX: 100, screenY: 100 });
    fireEvent.pointerUp(orbBtn, { button: 0, screenX: 100, screenY: 100 });
    fireEvent.click(orbBtn);

    await waitFor(() => {
      expect(openPopoutMock).toHaveBeenCalledWith('main');
    });
    expect(screen.queryByTestId('desktop-mount-menu')).toBeNull();
  });

  it('opens non-blurred Bot switcher on right-click with all Bots sorted by pinned/recent, and dismisses on blur IPC', async () => {
    render(<DesktopMountShell />);
    const orbBtn = await screen.findByTestId('desktop-mount-avatar-btn');

    fireEvent.contextMenu(orbBtn);
    const menu = await screen.findByTestId('desktop-mount-menu');
    expect(menu.className).not.toContain('backdrop-blur');
    expect(menu.className).not.toContain('shadow-2xl');

    await waitFor(() => {
      expect(resizeMock).toHaveBeenCalledWith(244, 488, { focusable: true });
    });

    const list = screen.getByTestId('desktop-mount-bot-list');
    const items = Array.from(list.querySelectorAll('button'));
    expect(items).toHaveLength(10); // all Bots visible, no .slice(0, 6) cap
    expect(items[0]?.textContent).toContain('PinnedVIP'); // pinned first!

    expect(dismissCallback).toBeTruthy();
    dismissCallback?.();
    await waitFor(() => {
      expect(screen.queryByTestId('desktop-mount-menu')).toBeNull();
    });
  });

  it('drags smoothly via IPC when moved beyond threshold without opening popout or menu', async () => {
    render(<DesktopMountShell />);
    const orbBtn = await screen.findByTestId('desktop-mount-avatar-btn');

    fireEvent.pointerDown(orbBtn, { button: 0, screenX: 100, screenY: 100 });
    fireEvent.pointerMove(orbBtn, { button: 0, screenX: 130, screenY: 120 });
    fireEvent.pointerUp(orbBtn, { button: 0, screenX: 130, screenY: 120 });
    fireEvent.click(orbBtn);

    expect(dragStartMock).toHaveBeenCalledTimes(1);
    expect(dragMoveMock).toHaveBeenCalledTimes(1);
    expect(dragEndMock).toHaveBeenCalledWith(true);
    expect(openPopoutMock).not.toHaveBeenCalled();
    expect(screen.queryByTestId('desktop-mount-menu')).toBeNull();
  });
});
