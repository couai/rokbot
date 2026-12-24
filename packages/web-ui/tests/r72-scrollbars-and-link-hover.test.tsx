import React from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { installAutoHideScrollbars } from '@/lib/auto-hide-scrollbars';
import { MarkdownContent } from '@/components/chat/MarkdownContent';
import { api } from '@/transport';

describe('r72: auto-hide scrollbars & link hover/favicon parity', () => {
  afterEach(() => {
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

  it('auto-fetches favicon on mount without hovering and opens rich hover card even when backend preview returns empty', async () => {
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

    // Direct origin favicon renders immediately in front of the link
    const inlineIcon = screen.getByTestId('link-inline-favicon');
    expect(inlineIcon).toHaveAttribute('src', 'https://openai-example-r72.dev/favicon.ico');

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
});
