import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TolerantTranscriptEntry } from '@rokbot/protocol';
import { ImageFanPile } from '@/components/chat/AttachmentPreview';
import { TranscriptEntryCard } from '@/components/chat/TranscriptEntryCard';
import {
  appendThumbnailWidthParam,
  clearMemoryMediaCacheForTest,
  computeConstrainedImageBox,
  isImageSrcLoaded,
  markImageSrcLoaded,
  setCachedMediaDims,
} from '@/lib/media-cache';
import { useChatStore } from '@/stores/chat-store';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import { api } from '@/transport';

describe('Transcript image scroll stability & desktop stream fast path', () => {
  const origInnerWidth = window.innerWidth;

  beforeEach(() => {
    clearMemoryMediaCacheForTest();
    localStorage.clear();
    Object.defineProperty(window, 'innerWidth', {
      writable: true,
      configurable: true,
      value: 1280,
    });
    useSessionStore.setState({
      initialized: true,
      authenticated: true,
      hostId: 'host-img',
      lang: 'zh',
      appearance: 'light',
      connectionState: 'open',
      hostSettings: { pinnedAgentIds: [], sidebarSections: [], notifications: { isEnabled: false } },
    });
    useRosterStore.setState({
      agents: [],
      selectedAgentId: 'bot-img',
    });
    useUiStore.setState({
      toasts: [],
      activeContextEntryId: null,
      pendingJumpEntryId: null,
    });
    useChatStore.setState({
      entriesByAgent: {},
      nextBeforeSeqByAgent: {},
      loadingInitialByAgent: {},
      loadingOlderByAgent: {},
      unreadDividerEntryIdByAgent: {},
      optimisticByAgent: {},
      userSentSeqByAgent: {},
      draftByAgent: {},
      multiSelectMode: false,
      selectedEntryIds: [],
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    Object.defineProperty(window, 'innerWidth', {
      writable: true,
      configurable: true,
      value: origInnerWidth,
    });
    clearMemoryMediaCacheForTest();
  });

  it('computes exact non-distorting constrained boxes within maxW/maxH', () => {
    expect(computeConstrainedImageBox(0, 100)).toBeNull();
    expect(computeConstrainedImageBox(100, undefined)).toBeNull();

    // 3:4 portrait (900x1200) inside 360x380 -> height-limited
    expect(computeConstrainedImageBox(900, 1200, 360, 380)).toEqual({ width: 285, height: 380 });
    // 16:9 landscape (1600x900) inside 360x380 -> width-limited
    expect(computeConstrainedImageBox(1600, 900, 360, 380)).toEqual({ width: 360, height: 202 });
    // 1:1 square (1024x1024) inside 360x380
    expect(computeConstrainedImageBox(1024, 1024, 360, 380)).toEqual({ width: 360, height: 360 });
    // Small image stays unscaled
    expect(computeConstrainedImageBox(200, 150, 360, 380)).toEqual({ width: 200, height: 150 });
    // Extreme banner ratio does not get distorted by an 80px min floor
    expect(computeConstrainedImageBox(2000, 100, 360, 380)).toEqual({ width: 360, height: 18 });
  });

  it('dedupes identical setCachedMediaDims calls, tracks loaded URLs, and appends ?w= cleanly', () => {
    vi.useFakeTimers();
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem');
    try {
      setCachedMediaDims('bot-img:/a.png', 1200, 1600);
      vi.advanceTimersByTime(500);
      expect(setItemSpy).toHaveBeenCalledTimes(1);

      // Identical dimensions must be a no-op (no extra localStorage write)
      setCachedMediaDims('bot-img:/a.png', 1200, 1600);
      vi.advanceTimersByTime(500);
      expect(setItemSpy).toHaveBeenCalledTimes(1);

      expect(isImageSrcLoaded('rokbot-host://acct/local/attachments/stream?a=1')).toBe(false);
      markImageSrcLoaded('rokbot-host://acct/local/attachments/stream?a=1');
      expect(isImageSrcLoaded('rokbot-host://acct/local/attachments/stream?a=1')).toBe(true);

      expect(
        appendThumbnailWidthParam('rokbot-host://acct/local/attachments/stream?agentId=b1&path=%2Fa.png', 720),
      ).toBe('rokbot-host://acct/local/attachments/stream?agentId=b1&path=%2Fa.png&w=720');
      expect(
        appendThumbnailWidthParam('rokbot-host://acct/local/attachments/stream?agentId=b1&w=480', 720),
      ).toBe('rokbot-host://acct/local/attachments/stream?agentId=b1&w=480');
      expect(appendThumbnailWidthParam('https://example.com/photo.png', 720)).toBe(
        'https://example.com/photo.png',
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('renders desktop rokbot-host:// AttachmentImage immediately with reserved 360x380 aspectRatio and no remount shimmer', () => {
    vi.spyOn(api.transport, 'assetUrl').mockImplementation((p) => `rokbot-host://acct-1${p}`);
    const rpcSpy = vi.spyOn(api, 'readAttachmentImage').mockResolvedValue({ dataUrl: '' });

    const entry = {
      id: 'img-desk-1',
      seq: 1,
      kind: 'message',
      role: 'assistant',
      content: '',
      timestampMs: 1_700_000_001_000,
      attachments: [
        {
          kind: 'image',
          path: '/tmp/portrait.png',
          name: 'portrait.png',
          mimeType: 'image/png',
          width: 900,
          height: 1200,
        },
      ],
    } as TolerantTranscriptEntry;

    const first = render(
      <TranscriptEntryCard
        agentId="bot-img"
        item={{ kind: 'entry', entry }}
        showAuthorHeader={false}
        onOpenToolDrawer={vi.fn()}
      />,
    );

    expect(screen.queryByTestId('attachment-image-loading')).toBeNull();
    expect(rpcSpy).not.toHaveBeenCalled();

    const img = first.container.querySelector('img[alt="portrait.png"]') as HTMLImageElement;
    expect(img).toBeTruthy();
    expect(img.getAttribute('src')).toBe(
      'rokbot-host://acct-1/local/attachments/stream?agentId=bot-img&path=%2Ftmp%2Fportrait.png&w=720',
    );
    expect(img.getAttribute('loading')).toBeNull();
    expect(img.getAttribute('decoding')).toBe('async');
    expect(img.className).toContain('object-contain');

    const outerBtn = img.closest('button') as HTMLButtonElement;
    expect(outerBtn.style.width).toBe('min(100%, 285px)');
    const ratioWrap = img.parentElement as HTMLElement;
    expect(ratioWrap.style.aspectRatio).toBe('285 / 380');

    // Simulate image finish loading -> marks URL loaded
    fireEvent.load(img);
    expect(img.className).toContain('opacity-100');

    first.unmount();

    // Remounting after Virtuoso recycle must start directly at opacity-100 with no shimmer
    const second = render(
      <TranscriptEntryCard
        agentId="bot-img"
        item={{ kind: 'entry', entry }}
        showAuthorHeader={false}
        onOpenToolDrawer={vi.fn()}
      />,
    );
    const remountImg = second.container.querySelector('img[alt="portrait.png"]') as HTMLImageElement;
    expect(remountImg.className).toContain('opacity-100');
    expect(second.container.querySelector('.rok-shimmer')).toBeNull();
  });

  it('uses desktop &w=480 thumbnails in ImageFanPile with 0 RPC calls, and lazy-limits non-stream fallback to 3 visible cards', async () => {
    const assetSpy = vi
      .spyOn(api.transport, 'assetUrl')
      .mockImplementation((p) => `rokbot-host://acct-1${p}`);
    const rpcSpy = vi
      .spyOn(api, 'readAttachmentImage')
      .mockResolvedValue({ dataUrl: 'data:image/png;base64,AA==' });
    const onOpenIndex = vi.fn();

    const images = Array.from({ length: 7 }, (_, i) => ({
      path: `/tmp/fan-${i}.png`,
      name: `fan-${i}.png`,
    }));

    const desk = render(<ImageFanPile agentId="bot-img" images={images} onOpenIndex={onOpenIndex} />);
    expect(rpcSpy).not.toHaveBeenCalled();

    const renderedImgs = Array.from(desk.container.querySelectorAll('img'));
    expect(renderedImgs.length).toBe(3);
    for (const img of renderedImgs) {
      expect(img.getAttribute('src')).toContain('rokbot-host://acct-1/local/attachments/stream');
      expect(img.getAttribute('src')).toContain('&w=480');
      expect(img.getAttribute('decoding')).toBe('async');
    }

    fireEvent.click(screen.getByTestId('image-fan-front-card'));
    expect(onOpenIndex).toHaveBeenCalledTimes(1);
    const passedUrls = onOpenIndex.mock.calls[0]![1] as string[];
    expect(passedUrls).toHaveLength(7);
    expect(passedUrls[0]).toBe(
      'rokbot-host://acct-1/local/attachments/stream?agentId=bot-img&path=%2Ftmp%2Ffan-0.png',
    );
    expect(passedUrls[0]).not.toContain('w=480');

    desk.unmount();

    // Non-stream (web) fallback mode: only fetch the 3 visible fan cards initially
    assetSpy.mockImplementation((p) => `https://host.example.com${p}`);
    const web = render(<ImageFanPile agentId="bot-img" images={images} onOpenIndex={vi.fn()} />);

    await waitFor(() => {
      expect(rpcSpy).toHaveBeenCalledTimes(3);
    });

    // Opening the grid modal resolves the remaining cards
    fireEvent.click(screen.getByTestId('image-fan-pile-count'));
    await waitFor(() => {
      expect(rpcSpy).toHaveBeenCalledTimes(7);
    });

    web.unmount();
  });
});
