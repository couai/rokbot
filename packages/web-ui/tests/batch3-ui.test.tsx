import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { DEFAULT_SPOTLIGHT_SHORTCUT, ShortcutRecorder } from '../src/components/settings/ShortcutRecorder';
import { CanvasViewerModal } from '../src/components/canvas/CanvasViewerModal';
import { PopoutWorkbenchShell } from '../src/components/workspace/PopoutWorkbenchShell';
import { CanvasFeedbackCard, parseCanvasFeedbackPrompt } from '../src/components/chat/CanvasFeedbackCard';
import { api } from '../src/transport';
import { DESKTOP_BRIDGE_VERSION } from '../src/transport/desktop-bridge';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('Batch 3: ShortcutRecorder', () => {
  it('records modifier+key combinations, cancels on Esc, and resets to default', () => {
    const onChange = vi.fn();
    render(
      <ShortcutRecorder
        testId="rec"
        value="CmdOrCtrl+Shift+Space"
        defaultValue={DEFAULT_SPOTLIGHT_SHORTCUT}
        lang="en"
        onChange={onChange}
      />,
    );

    // Enter recording mode & press Escape -> cancels without calling onChange
    fireEvent.click(screen.getByTestId('rec'));
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onChange).not.toHaveBeenCalled();

    // Record Meta+Shift+K -> CmdOrCtrl+Shift+K
    fireEvent.click(screen.getByTestId('rec'));
    fireEvent.keyDown(window, { key: 'k', metaKey: true, shiftKey: true });
    expect(onChange).toHaveBeenCalledWith('CmdOrCtrl+Shift+K');
  });

  it('resets custom shortcut back to default', () => {
    const onChange = vi.fn();
    render(
      <ShortcutRecorder
        testId="rec-reset"
        value="CmdOrCtrl+Alt+P"
        defaultValue={DEFAULT_SPOTLIGHT_SHORTCUT}
        lang="en"
        onChange={onChange}
      />,
    );
    fireEvent.click(screen.getByTestId('rec-reset-reset'));
    expect(onChange).toHaveBeenCalledWith(DEFAULT_SPOTLIGHT_SHORTCUT);
  });

  it('clears shortcut via clear button or Backspace/Delete during recording and renders Not set state', () => {
    const onChange = vi.fn();
    const { rerender } = render(
      <ShortcutRecorder
        testId="rec-clear"
        value="Alt+Space"
        defaultValue={DEFAULT_SPOTLIGHT_SHORTCUT}
        lang="en"
        onChange={onChange}
      />,
    );

    // Click explicit clear button -> emits ''
    fireEvent.click(screen.getByTestId('rec-clear-clear'));
    expect(onChange).toHaveBeenLastCalledWith('');

    // When value is '', shows "Not set", clear is disabled, reset is enabled
    rerender(
      <ShortcutRecorder
        testId="rec-clear"
        value=""
        defaultValue={DEFAULT_SPOTLIGHT_SHORTCUT}
        lang="zh-CN"
        onChange={onChange}
      />,
    );
    expect(screen.getByTestId('rec-clear').textContent).toContain('暂未配置');
    expect((screen.getByTestId('rec-clear-clear') as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTestId('rec-clear-reset') as HTMLButtonElement).disabled).toBe(false);

    // Recording bare Backspace / Delete clears; CmdOrCtrl+Backspace records shortcut
    onChange.mockClear();
    rerender(
      <ShortcutRecorder
        testId="rec-clear"
        value="Alt+Space"
        defaultValue={DEFAULT_SPOTLIGHT_SHORTCUT}
        lang="en"
        onChange={onChange}
      />,
    );
    fireEvent.click(screen.getByTestId('rec-clear'));
    fireEvent.keyDown(window, { key: 'Backspace' });
    expect(onChange).toHaveBeenLastCalledWith('');

    fireEvent.click(screen.getByTestId('rec-clear'));
    fireEvent.keyDown(window, { key: 'Backspace', ctrlKey: true });
    expect(onChange).toHaveBeenLastCalledWith('CmdOrCtrl+Backspace');
  });

  it('normalizes shifted Period on macOS (key=">", code="Period") and warns on conflicting shortcuts', () => {
    const onChange = vi.fn();
    const onConflict = vi.fn();
    render(
      <ShortcutRecorder
        testId="rec-mac"
        value="Alt+Space"
        defaultValue={DEFAULT_SPOTLIGHT_SHORTCUT}
        lang="zh-CN"
        isMac
        conflictingAccelerators={[{ accelerator: 'CmdOrCtrl+Shift+.', label: 'CUA 急停快捷键' }]}
        onConflict={onConflict}
        onChange={onChange}
      />,
    );

    // Pressing Cmd+Shift+. (where browser reports key=">" and code="Period") hits conflict against CmdOrCtrl+Shift+.
    fireEvent.click(screen.getByTestId('rec-mac'));
    fireEvent.keyDown(window, { key: '>', code: 'Period', metaKey: true, shiftKey: true });
    expect(onChange).not.toHaveBeenCalled();
    expect(onConflict).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('rec-mac-conflict').textContent).toContain('CUA 急停快捷键');

    // Pressing a non-conflicting combo (Cmd+Alt+Period) succeeds with "."
    fireEvent.keyDown(window, { key: '.', code: 'Period', metaKey: true, altKey: true });
    expect(onChange).toHaveBeenCalledWith('CmdOrCtrl+Alt+.');
  });
});

describe('Batch 3: CanvasViewerModal missing connector banner & annotations', () => {
  it('shows missing connector banner and sends pin feedback to Bot', async () => {
    vi.spyOn(api, 'getCanvas').mockResolvedValue({
      canvas: {
        id: 'cnv-12345678',
        title: 'Team Ops',
        html: '<div>Hello Canvas</div>',
        visibility: 'private',
        version: 1,
        requiredConnectors: ['slack'],
      },
    } as never);
    vi.spyOn(api, 'listConnectors').mockResolvedValue([] as never);
    vi.spyOn(api, 'listCanvasAnnotations').mockResolvedValue([] as never);
    const createAnn = vi.spyOn(api, 'createCanvasAnnotation').mockResolvedValue({
      ok: true,
      sentToBot: true,
      annotation: {
        id: 'cann-1',
        canvasId: 'cnv-12345678',
        userId: 'u1',
        xPct: 50,
        yPct: 50,
        selector: '',
        comment: 'Adjust header color',
        status: 'open',
        createdAtMs: Date.now(),
      },
    } as never);

    render(
      <CanvasViewerModal
        open
        canvasId="cnv-12345678"
        initialTitle="Team Ops"
        initialHtml="<div>Hello Canvas</div>"
        onClose={() => {}}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId('canvas-missing-connector-banner')).toBeTruthy();
    });
    expect(screen.getByTestId('canvas-missing-connector-banner').textContent).toContain('slack');

    fireEvent.click(screen.getByTestId('canvas-annotate-toggle-btn'));
    const overlay = screen.getByTestId('canvas-annotation-overlay');
    fireEvent.click(overlay, { clientX: 100, clientY: 100 });

    const input = screen.getByTestId('canvas-annotation-input');
    fireEvent.change(input, { target: { value: 'Adjust header color' } });
    fireEvent.click(screen.getByTestId('canvas-annotation-send-btn'));

    await waitFor(() => {
      expect(createAnn).toHaveBeenCalledWith(
        'cnv-12345678',
        expect.objectContaining({
          comment: 'Adjust header color',
          sendToBot: true,
        }),
      );
    });
  });

  it('ignores rokbot-canvas-selection messages from unrelated windows and accepts iframe contentWindow only', async () => {
    vi.spyOn(api, 'getCanvas').mockResolvedValue({
      canvas: {
        id: 'cnv-12345678',
        title: 'Team Ops',
        html: '<div>Hello Canvas</div>',
        visibility: 'private',
        version: 1,
        requiredConnectors: [],
      },
    } as never);
    vi.spyOn(api, 'listCanvasAnnotations').mockResolvedValue([] as never);

    render(
      <CanvasViewerModal
        open
        canvasId="cnv-12345678"
        initialTitle="Team Ops"
        initialHtml="<div>Hello Canvas</div>"
        onClose={() => {}}
      />,
    );

    const iframe = await screen.findByTestId('canvas-preview-iframe') as HTMLIFrameElement;

    // Unrelated window source (or null) must be ignored
    act(() => {
      window.dispatchEvent(
        new MessageEvent('message', {
          data: { type: 'rokbot-canvas-selection', text: 'Spoofed selection' },
          source: window,
        }),
      );
    });
    expect(screen.queryByTestId('canvas-selection-comment-pill')).toBeNull();

    // Message from the actual iframe contentWindow is accepted
    const fakeIframeWin = {} as Window;
    Object.defineProperty(iframe, 'contentWindow', { value: fakeIframeWin, configurable: true });
    act(() => {
      window.dispatchEvent(
        new MessageEvent('message', {
          data: { type: 'rokbot-canvas-selection', text: 'Legit selection' },
          source: fakeIframeWin,
        }),
      );
    });

    await waitFor(() => {
      expect(screen.getByTestId('canvas-selection-comment-pill')).toBeTruthy();
    });
    expect(screen.getByTestId('canvas-selection-comment-pill').textContent).toContain('Legit selection');
  });
});

describe('Floating workbench shell (PopoutWorkbenchShell)', () => {
  it('toggles always-on-top pin state and switches between coding-workbench and agy-remote', async () => {
    const setAlwaysOnTop = vi.fn(async (v: boolean) => v);
    const getAlwaysOnTop = vi.fn(async () => true);
    const show = vi.fn(async () => {});
    (window as unknown as { rokbotDesktop?: unknown }).rokbotDesktop = {
      version: DESKTOP_BRIDGE_VERSION,
      window: { setAlwaysOnTop, getAlwaysOnTop, show },
    };

    render(<PopoutWorkbenchShell tabId="coding-workbench" />);
    expect(screen.getByTestId('workbench-popout-shell')).toBeTruthy();

    fireEvent.click(screen.getByTestId('workbench-popout-pin-btn'));
    await waitFor(() => {
      expect(setAlwaysOnTop).toHaveBeenCalledWith(false);
    });

    fireEvent.click(screen.getByTestId('workbench-popout-switch-agy'));
    expect(screen.getByTestId('workbench-popout-shell').textContent).toContain('Antigravity');

    fireEvent.click(screen.getByTestId('workbench-popout-main-btn'));
    expect(show).toHaveBeenCalledTimes(1);

    delete (window as unknown as { rokbotDesktop?: unknown }).rokbotDesktop;
  });
});

describe('CanvasFeedbackCard rich rendering', () => {
  it('parses coordinate and selector formats and ignores normal messages', () => {
    const pos = parseCanvasFeedbackPrompt(
      '[Canvas Feedback] Canvas "Q4 运营看板" (cnv-abc123) at position (44.9%, 34.9%):\n把柱状图改成翡翠绿并补充同比增速\n\nPlease update the canvas accordingly.',
    );
    expect(pos).toEqual({
      title: 'Q4 运营看板',
      canvasId: 'cnv-abc123',
      xPct: 44.9,
      yPct: 34.9,
      comment: '把柱状图改成翡翠绿并补充同比增速',
    });

    const sel = parseCanvasFeedbackPrompt(
      '[Canvas Feedback] Canvas "Landing" (cnv-xyz) at selector "#hero-cta":\nMake button rounded',
    );
    expect(sel).toEqual({
      title: 'Landing',
      canvasId: 'cnv-xyz',
      selector: '#hero-cta',
      comment: 'Make button rounded',
    });

    expect(parseCanvasFeedbackPrompt('Just a normal message')).toBeNull();
  });

  it('renders rich spatial card and dispatches rokbot:open-canvas on Open click', () => {
    const events: Array<CustomEvent> = [];
    const listener = (e: Event) => events.push(e as CustomEvent);
    window.addEventListener('rokbot:open-canvas', listener);

    render(
      <CanvasFeedbackCard
        feedback={{
          title: 'Q4 运营看板',
          canvasId: 'cnv-abc123',
          xPct: 44.9,
          yPct: 34.9,
          comment: '把柱状图改成翡翠绿',
        }}
      />,
    );
    expect(screen.getByTestId('canvas-feedback-card')).toBeTruthy();
    expect(screen.getByTestId('canvas-feedback-minimap')).toBeTruthy();
    expect(screen.getByTestId('canvas-feedback-comment').textContent).toBe('把柱状图改成翡翠绿');
    expect(screen.getByTestId('canvas-feedback-card').textContent).not.toContain('Please update the canvas accordingly');

    fireEvent.click(screen.getByTestId('canvas-feedback-open-btn'));
    expect(events).toHaveLength(1);
    expect(events[0]?.detail).toEqual({ canvasId: 'cnv-abc123', title: 'Q4 运营看板' });

    window.removeEventListener('rokbot:open-canvas', listener);
  });
});
