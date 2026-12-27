import React from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, waitFor, fireEvent, act } from '@testing-library/react';
import { installAutoHideScrollbars } from '@/lib/auto-hide-scrollbars';
import {
  MarkdownContent,
  clearHoverLinkPreviewCacheForTesting,
} from '@/components/chat/MarkdownContent';
import { api } from '@/transport';

interface StubImageInstance {
  src: string;
  decoding: string;
  complete: boolean;
  naturalWidth: number;
  naturalHeight: number;
  onload: (() => void) | null;
  onerror: (() => void) | null;
}

function installStubImage() {
  const originalImage = globalThis.Image;
  const instances: StubImageInstance[] = [];

  class FakeImage {
    src = '';
    decoding = '';
    complete = true;
    naturalWidth = 0;
    naturalHeight = 0;
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;

    constructor() {
      instances.push(this);
    }
  }

  globalThis.Image = FakeImage as unknown as typeof Image;

  return {
    instances,
    restore() {
      globalThis.Image = originalImage;
    },
  };
}

describe('r72: auto-hide scrollbars & link hover/favicon parity', () => {
  let restoreImage: (() => void) | null = null;

  afterEach(() => {
    restoreImage?.();
    restoreImage = null;
    clearHoverLinkPreviewCacheForTesting();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('adds .rok-scrolling on scroll and removes it after idle timeout', () => {
    vi.useFakeTimers();
    const cleanup = installAutoHideScrollbars(900);
    const scroller = document.createElement('div');
    document.body.appendChild(scroller);

    expect(scroller.classList.contains('rok-scrolling')).toBe(false);
    scroller.dispatchEvent(new Event('scroll', { bubbles: false }));
    expect(scroller.classList.contains('rok-scrolling')).toBe(true);

    vi.advanceTimersByTime(500);
    expect(scroller.classList.contains('rok-scrolling')).toBe(true);

    vi.advanceTimersByTime(450);
    expect(scroller.classList.contains('rok-scrolling')).toBe(false);

    cleanup();
    scroller.remove();
  });

  it('auto-fetches favicon on mount without shifting text, reveals it after probe loads, and opens rich hover card', async () => {
    const stub = installStubImage();
    restoreImage = stub.restore;

    const spy = vi.spyOn(api, 'getLinkPreview').mockResolvedValue({
      ok: false,
      cached: false,
      preview: null,
    });

    render(<MarkdownContent content="[OpenAI Blog](https://openai-example-r72.dev/news)" />);

    // Auto-fetched on mount (no hover yet)
    await waitFor(() => {
      expect(spy).toHaveBeenCalledWith('https://openai-example-r72.dev/news');
    });

    // No inline favicon box is rendered before offscreen Image probe verifies load
    expect(screen.queryByTestId('link-inline-favicon')).not.toBeInTheDocument();
    expect(stub.instances).toHaveLength(1);
    expect(stub.instances[0]!.src).toBe('https://openai-example-r72.dev/favicon.ico');

    // Once the probe loads with non-zero dimensions, inline icon appears
    act(() => {
      stub.instances[0]!.naturalWidth = 32;
      stub.instances[0]!.naturalHeight = 32;
      stub.instances[0]!.onload?.();
    });

    await waitFor(() => {
      expect(screen.getByTestId('link-inline-favicon')).toHaveAttribute(
        'src',
        'https://openai-example-r72.dev/favicon.ico',
      );
    });

    // Hover still opens popover card on Web even when /local/link-preview returns null
    const link = screen.getByRole('link', { name: /OpenAI Blog/i });
    fireEvent.mouseEnter(link);
    await waitFor(() => {
      expect(screen.getByTestId('link-hover-preview-card')).toBeInTheDocument();
    });
    expect(screen.getByTestId('link-hover-preview-card')).toHaveTextContent('OpenAI Blog');
    expect(screen.getByTestId('link-hover-favicon')).toHaveAttribute(
      'src',
      'https://openai-example-r72.dev/favicon.ico',
    );
  });

  it('negative-caches failed origin favicons and dedupes mount-time probes/previews across sibling links and remounts', async () => {
    const stub = installStubImage();
    restoreImage = stub.restore;

    const spy = vi.spyOn(api, 'getLinkPreview').mockResolvedValue({
      ok: false,
      cached: false,
      preview: null,
    });

    const content = [
      '[Post 1](https://linux-do-repro.test/t/topic/1)',
      '[#21](https://linux-do-repro.test/t/topic/1/21)',
      '[#19](https://linux-do-repro.test/t/topic/1/19)',
      '[#18](https://linux-do-repro.test/t/topic/1/18)',
      '[#16](https://linux-do-repro.test/t/topic/1/16)',
      '[#13](https://linux-do-repro.test/t/topic/1/13)',
      '[3255302](https://linux-do-repro.test/t/topic/3255302)',
    ].join('\n');

    const { unmount } = render(<MarkdownContent content={content} />);

    // Only one offscreen probe and one mount-time preview request per origin
    await waitFor(() => {
      expect(spy).toHaveBeenCalledTimes(1);
    });
    expect(stub.instances).toHaveLength(1);
    expect(stub.instances[0]!.src).toBe('https://linux-do-repro.test/favicon.ico');
    expect(screen.queryByTestId('link-inline-favicon')).not.toBeInTheDocument();

    // Simulate HTTP 204 / decode failure
    act(() => {
      stub.instances[0]!.onerror?.();
    });
    expect(screen.queryByTestId('link-inline-favicon')).not.toBeInTheDocument();

    // Remounting must not re-probe the failed favicon or re-fetch auto-preview
    unmount();
    render(<MarkdownContent content={content} />);
    await waitFor(() => {
      expect(screen.getByRole('link', { name: '#21' })).toBeInTheDocument();
    });
    expect(stub.instances).toHaveLength(1);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('link-inline-favicon')).not.toBeInTheDocument();

    // Hovering a secondary link still opens its preview card cleanly without a broken favicon
    fireEvent.mouseEnter(screen.getByRole('link', { name: '#21' }));
    await waitFor(() => {
      expect(screen.getByTestId('link-hover-preview-card')).toBeInTheDocument();
    });
    expect(screen.queryByTestId('link-hover-favicon')).not.toBeInTheDocument();
  });

  it('negative-caches a broken data:image favicon after onError and does not re-show it on remount', async () => {
    const stub = installStubImage();
    restoreImage = stub.restore;

    vi.spyOn(api, 'getLinkPreview').mockResolvedValue({
      ok: true,
      cached: false,
      preview: {
        url: 'https://broken-data-icon.test/page',
        canonicalUrl: 'https://broken-data-icon.test/page',
        title: 'Broken Data Icon',
        description: '',
        siteName: 'Test',
        hostname: 'broken-data-icon.test',
        imageDataUrl: null,
        faviconDataUrl: 'data:image/png;base64,broken',
        fetchedAt: Date.now(),
      },
    });

    const { unmount } = render(
      <MarkdownContent content="[Broken](https://broken-data-icon.test/page)" />,
    );

    const icon = await screen.findByTestId('link-inline-favicon');
    expect(icon).toHaveAttribute('src', 'data:image/png;base64,broken');

    fireEvent.error(icon);
    await waitFor(() => {
      expect(screen.queryByTestId('link-inline-favicon')).not.toBeInTheDocument();
    });

    unmount();
    render(<MarkdownContent content="[Broken](https://broken-data-icon.test/page)" />);
    await waitFor(() => {
      expect(screen.getByRole('link', { name: 'Broken' })).toBeInTheDocument();
    });
    expect(screen.queryByTestId('link-inline-favicon')).not.toBeInTheDocument();
  });

  it('suppresses mount-time favicon probe and preview fetch while streaming is true', async () => {
    const stub = installStubImage();
    restoreImage = stub.restore;

    const spy = vi.spyOn(api, 'getLinkPreview').mockResolvedValue({
      ok: false,
      cached: false,
      preview: null,
    });

    const { rerender } = render(
      <MarkdownContent content="[Live](https://streaming-guard.test/article)" streaming />,
    );

    expect(spy).not.toHaveBeenCalled();
    expect(stub.instances).toHaveLength(0);
    expect(screen.queryByTestId('link-inline-favicon')).not.toBeInTheDocument();

    rerender(
      <MarkdownContent content="[Live](https://streaming-guard.test/article)" streaming={false} />,
    );

    await waitFor(() => {
      expect(spy).toHaveBeenCalledTimes(1);
    });
    expect(stub.instances).toHaveLength(1);
    expect(stub.instances[0]!.src).toBe('https://streaming-guard.test/favicon.ico');
  });
});
