import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { GlobalCanvasViewerHost } from '@/components/canvas/CanvasViewerModal';
import { TranscriptEntryCard } from '@/components/chat/TranscriptEntryCard';
import { buildSandboxedHtmlSrcDoc } from '@/components/chat/AttachmentPreview';
import { useSessionStore } from '@/stores/session-store';
import { api } from '@/transport';

const CANVAS_UUID = '11111111-2222-4333-8444-555555555555';
const LEGACY_FRAME_HTML =
  '<!doctype html><html><head><meta charset="utf-8"><script nonce="abc">document.documentElement.dataset.theme="light";</script></head><body><div id="root"></div><script nonce="abc">window.__PRICE__="$100";document.getElementById("root").textContent="杭州天气 11°/0°";</script></body></html>';

describe('Legacy Host Canvas preview & single-modal guard', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    useSessionStore.setState({ appearance: 'dark', lang: 'zh' });
  });

  it('buildSandboxedHtmlSrcDoc preserves scripts, $-sequences, CSP, WebRTC wipe, and syncs theme after head scripts', () => {
    const out = buildSandboxedHtmlSrcDoc(LEGACY_FRAME_HTML, 'dark');
    expect(out).toContain("default-src 'none'");
    expect(out).toContain('RTCPeerConnection');
    expect(out).toContain('window.__PRICE__="$100"');
    const legacyScriptIdx = out.indexOf('dataset.theme="light"');
    const syncScriptIdx = out.indexOf("dataset.theme='dark'");
    expect(legacyScriptIdx).toBeGreaterThan(-1);
    expect(syncScriptIdx).toBeGreaterThan(legacyScriptIdx);
    expect(syncScriptIdx).toBeLessThan(out.indexOf('</head>'));
  });

  it('fetches frame HTML for Legacy Host CanvasPreviewCard and opens exactly one modal from link or card', async () => {
    const getCanvasSpy = vi.spyOn(api, 'getCanvas').mockResolvedValue({
      canvas: {
        id: CANVAS_UUID,
        agentId: 'bot-1',
        title: '杭州天气卡片 · 2026-12-25',
        visibility: 'private',
        version: 1,
        appUrl: `/canvas/app/${CANVAS_UUID}`,
        publicUrl: null,
      } as never,
    });
    const getFrameSpy = vi.spyOn(api, 'getCanvasFrameHtml').mockResolvedValue(LEGACY_FRAME_HTML);

    render(
      <>
        <TranscriptEntryCard
          agentId="bot-1"
          showAuthorHeader={false}
          onOpenToolDrawer={() => undefined}
          item={{
            kind: 'entry',
            entry: {
              id: 'entry-canvas-1',
              kind: 'send-message',
              role: 'assistant',
              atMs: Date.now(),
              message: {
                type: 'text',
                content: `杭州的天气卡片做好了：[杭州天气卡片 · 2026-12-25](http://127.0.0.1:18990/canvas/app/${CANVAS_UUID})`,
              },
            } as never,
          }}
        />
        <GlobalCanvasViewerHost />
      </>,
    );

    const card = await screen.findByTestId('canvas-preview-card');
    await waitFor(() => {
      expect(getCanvasSpy).toHaveBeenCalledWith(CANVAS_UUID);
      expect(getFrameSpy).toHaveBeenCalledWith(CANVAS_UUID);
      const previewIframe = card.querySelector('iframe');
      expect(previewIframe).not.toBeNull();
      expect(previewIframe?.getAttribute('srcdoc')).toContain('杭州天气 11°/0°');
      expect(previewIframe?.getAttribute('srcdoc')).toContain("dataset.theme='dark'");
    });

    // Clicking the Markdown canvas link must open EXACTLY 1 modal (not 2 stacked layers)
    const link = screen.getByTestId('inapp-deep-link');
    await userEvent.click(link);
    await waitFor(() => {
      expect(screen.getAllByTestId('canvas-interactive-modal')).toHaveLength(1);
      expect(screen.getByTestId('canvas-preview-iframe').getAttribute('srcdoc')).toContain(
        '杭州天气 11°/0°',
      );
    });

    // Close and verify clicking the CanvasPreviewCard also opens EXACTLY 1 modal
    await userEvent.click(screen.getByTestId('canvas-close-btn'));
    await waitFor(() => {
      expect(screen.queryAllByTestId('canvas-interactive-modal')).toHaveLength(0);
    });

    await userEvent.click(card);
    await waitFor(() => {
      expect(screen.getAllByTestId('canvas-interactive-modal')).toHaveLength(1);
      expect(screen.getByTestId('canvas-preview-iframe').getAttribute('srcdoc')).toContain(
        '杭州天气 11°/0°',
      );
    });
  });
});
