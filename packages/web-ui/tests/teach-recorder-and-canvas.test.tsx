import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TeachAnnotationCanvas } from '@/components/chat/TeachAnnotationCanvas';
import { TeachRecorderPanel } from '@/components/chat/TeachRecorderPanel';
import { api } from '@/transport';
import {
  DESKTOP_BRIDGE_VERSION,
  type DesktopTeachAnnotateSubmitPayload,
  type TeachBarAction,
} from '@/transport/desktop-bridge';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';

describe('TeachAnnotationCanvas & TeachRecorderPanel', () => {
  beforeEach(() => {
    useSessionStore.setState({ lang: 'zh' } as never);
    useUiStore.setState({ pushToast: vi.fn() } as never);
  });

  afterEach(() => {
    delete (window as unknown as { rokbotDesktop?: unknown }).rokbotDesktop;
    vi.restoreAllMocks();
  });

  it('supports drawing tools, undo, clear, caption, and structured stroke submission in TeachAnnotationCanvas', () => {
    const onSubmit = vi.fn();
    const onCancel = vi.fn();

    render(
      <TeachAnnotationCanvas
        mode="modal"
        lang="zh"
        backgroundImageUrl="data:image/jpeg;base64,abc"
        onCancel={onCancel}
        onSubmit={onSubmit}
      />,
    );

    const surface = screen.getByTestId('teach-annotation-surface');
    // Switch to rect tool and draw
    fireEvent.click(screen.getByTestId('teach-tool-rect'));
    fireEvent.pointerDown(surface, { button: 0, clientX: 100, clientY: 100, pointerId: 1 });
    fireEvent.pointerMove(surface, { clientX: 300, clientY: 220, pointerId: 1 });
    fireEvent.pointerUp(surface, { pointerId: 1 });

    // Switch to pen tool and draw
    fireEvent.click(screen.getByTestId('teach-tool-pen'));
    fireEvent.pointerDown(surface, { button: 0, clientX: 50, clientY: 50, pointerId: 2 });
    fireEvent.pointerMove(surface, { clientX: 80, clientY: 90, pointerId: 2 });
    fireEvent.pointerUp(surface, { pointerId: 2 });

    // Undo removes the pen stroke, leaving 1 rect stroke
    fireEvent.click(screen.getByTestId('teach-annotation-undo'));

    fireEvent.change(screen.getByTestId('teach-annotation-caption'), {
      target: { value: '框选这个导出按钮' },
    });
    fireEvent.click(screen.getByTestId('teach-annotation-submit'));

    expect(onSubmit).toHaveBeenCalledTimes(1);
    const arg = onSubmit.mock.calls[0]?.[0] as { strokes: Array<{ tool: string }>; caption?: string };
    expect(arg.strokes).toHaveLength(1);
    expect(arg.strokes[0]?.tool).toBe('rect');
    expect(arg.caption).toBe('框选这个导出按钮');
  });

  it('runs full TeachRecorderPanel flow on desktop: start -> annotated frame -> synthesize -> edit & save draft', async () => {
    let annotateCb: ((p: DesktopTeachAnnotateSubmitPayload) => void) | null = null;
    let barActionCb: ((a: TeachBarAction) => void) | null = null;

    const showBar = vi.fn().mockResolvedValue({ visible: true });
    const hideBar = vi.fn().mockResolvedValue(undefined);
    const updateBar = vi.fn().mockResolvedValue({ visible: true });
    const resetSession = vi.fn().mockResolvedValue(undefined);
    const captureStepFrame = vi.fn().mockResolvedValue({
      ok: true,
      imageDataUrl: 'data:image/jpeg;base64,ZmFrZQ==',
      mimeType: 'image/jpeg',
      note: 'app: "Chrome"',
      cursor: {
        x: 420,
        y: 310,
        nx: 328,
        ny: 430,
        displayWidth: 1280,
        displayHeight: 720,
        appName: 'Chrome',
        element: { role: 'AXButton', label: 'Export' },
      },
      frameCount: 1,
      capturedAtMs: Date.now(),
    });

    (window as unknown as { rokbotDesktop?: unknown }).rokbotDesktop = {
      version: DESKTOP_BRIDGE_VERSION,
      platform: 'darwin',
      teach: {
        captureStepFrame,
        resetSession,
        getBarState: vi.fn().mockResolvedValue({ visible: false }),
        showBar,
        updateBar,
        hideBar,
        setBarInteractive: vi.fn().mockResolvedValue(undefined),
        dragBarStart: vi.fn().mockResolvedValue(undefined),
        dragBarMove: vi.fn(),
        dragBarEnd: vi.fn().mockResolvedValue(undefined),
        sendBarAction: vi.fn().mockResolvedValue(undefined),
        onBarStateChanged: () => () => undefined,
        onBarAction: (cb: (a: TeachBarAction) => void) => {
          barActionCb = cb;
          return () => {
            barActionCb = null;
          };
        },
        getAnnotateState: vi.fn().mockResolvedValue({ visible: false }),
        openAnnotate: vi.fn().mockResolvedValue({ visible: true }),
        closeAnnotate: vi.fn().mockResolvedValue(undefined),
        submitAnnotation: vi.fn().mockResolvedValue(undefined),
        onAnnotateStateChanged: () => () => undefined,
        onAnnotationSubmitted: (cb: (p: DesktopTeachAnnotateSubmitPayload) => void) => {
          annotateCb = cb;
          return () => {
            annotateCb = null;
          };
        },
      },
    };

    const startSpy = vi.spyOn(api, 'startTeachRecording').mockResolvedValue({ id: 'teach-1' });
    const frameSpy = vi.spyOn(api, 'recordTeachFrame').mockResolvedValue({
      ok: true,
      framesCount: 2,
      annotationsCount: 1,
    });
    const stopSpy = vi.spyOn(api, 'stopTeachRecording').mockResolvedValue({
      ok: true,
      synthesized: true,
      status: 'draft',
      draft: {
        title: '导出报表',
        description: '自动导出报表',
        content: '## 步骤\n1. 点击 Export',
      },
    });
    const confirmSpy = vi.spyOn(api, 'confirmTeachSkillDraft').mockResolvedValue({
      ok: true,
      skillId: 'sk-123',
      title: '每日导出报表',
      description: '自动导出报表',
      content: '## 步骤\n1. 点击 Export',
    });

    const onClose = vi.fn();
    render(
      <TeachRecorderPanel
        agent={{ id: 'bot-1', name: 'Alpha', isGroup: false } as never}
        onClose={onClose}
      />,
    );

    fireEvent.change(screen.getByTestId('teach-title-input'), { target: { value: '导出报表' } });
    // Toggle mic narration off for deterministic test
    fireEvent.click(screen.getByTestId('teach-mic-toggle-btn'));
    fireEvent.click(screen.getByTestId('teach-start-btn'));

    await waitFor(() => {
      expect(startSpy).toHaveBeenCalledWith('bot-1', '导出报表');
      expect(showBar).toHaveBeenCalled();
      expect(captureStepFrame).toHaveBeenCalled();
      expect(screen.getByTestId('teach-cursor-readout')).toHaveTextContent('420, 310');
    });

    // Simulate desktop annotation canvas submitting strokes
    await act(async () => {
      annotateCb?.({
        baseImageDataUrl: 'data:image/jpeg;base64,ZmFrZQ==',
        strokes: [{ tool: 'arrow', color: '#EF4444', points: [{ x: 0.2, y: 0.2 }, { x: 0.5, y: 0.5 }] }],
        caption: '点击导出按钮',
      });
    });

    await waitFor(
      () => {
        expect(frameSpy).toHaveBeenCalledWith(
          'bot-1',
          expect.objectContaining({
            trigger: 'annotation',
            caption: '点击导出按钮',
          }),
        );
      },
      { timeout: 3000 },
    );

    // Finish & synthesize via floating bar action
    await act(async () => {
      barActionCb?.('stop');
    });

    expect(await screen.findByTestId('teach-draft-card')).toBeInTheDocument();
    expect(stopSpy).toHaveBeenCalledWith('bot-1', { saveSkill: false, synthesize: true });

    // Edit title and confirm save
    fireEvent.change(screen.getByTestId('teach-draft-title-input'), { target: { value: '每日导出报表' } });
    fireEvent.click(screen.getByTestId('teach-save-btn'));

    await waitFor(() => {
      expect(confirmSpy).toHaveBeenCalledWith(
        'bot-1',
        expect.objectContaining({ title: '每日导出报表' }),
      );
      expect(onClose).toHaveBeenCalled();
    });
  });
});
