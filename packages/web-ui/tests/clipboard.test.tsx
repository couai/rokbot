import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { copyTextToClipboard } from '@/lib/clipboard';
import { MarkdownContent } from '@/components/chat/MarkdownContent';
import { useUiStore } from '@/stores/ui-store';

describe('copyTextToClipboard (#468)', () => {
  const originalClipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
  const originalSecureContextDescriptor = Object.getOwnPropertyDescriptor(window, 'isSecureContext');
  const originalExecCommandDescriptor = Object.getOwnPropertyDescriptor(document, 'execCommand');

  const setSecureContext = (val: boolean | undefined) => {
    Object.defineProperty(window, 'isSecureContext', {
      configurable: true,
      writable: true,
      value: val,
    });
  };

  const setNavigatorClipboard = (val: unknown) => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      writable: true,
      value: val,
    });
  };

  const setExecCommand = (fn: ((commandId: string) => boolean) | undefined) => {
    Object.defineProperty(document, 'execCommand', {
      configurable: true,
      writable: true,
      value: fn,
    });
  };

  beforeEach(() => {
    useUiStore.setState({ toasts: [] });
  });

  afterEach(() => {
    cleanup();
    if (originalClipboardDescriptor) {
      Object.defineProperty(navigator, 'clipboard', originalClipboardDescriptor);
    } else {
      delete (navigator as unknown as { clipboard?: unknown }).clipboard;
    }
    if (originalSecureContextDescriptor) {
      Object.defineProperty(window, 'isSecureContext', originalSecureContextDescriptor);
    } else {
      delete (window as unknown as { isSecureContext?: unknown }).isSecureContext;
    }
    if (originalExecCommandDescriptor) {
      Object.defineProperty(document, 'execCommand', originalExecCommandDescriptor);
    } else {
      delete (document as unknown as { execCommand?: unknown }).execCommand;
    }
    vi.restoreAllMocks();
  });

  it('uses navigator.clipboard.writeText directly in a secure context', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    const execCommand = vi.fn().mockReturnValue(true);
    setSecureContext(true);
    setNavigatorClipboard({ writeText });
    setExecCommand(execCommand);

    await copyTextToClipboard('secure-hello');

    expect(writeText).toHaveBeenCalledTimes(1);
    expect(writeText).toHaveBeenCalledWith('secure-hello');
    expect(execCommand).not.toHaveBeenCalled();
  });

  it('falls back to off-screen textarea + execCommand on plain HTTP, cleans up DOM, and restores focus', async () => {
    setSecureContext(false);
    setNavigatorClipboard(undefined);

    const input = document.createElement('input');
    document.body.appendChild(input);
    input.focus();
    expect(document.activeElement).toBe(input);

    let capturedValue = '';
    const execCommand = vi.fn((cmd: string) => {
      if (cmd !== 'copy') return false;
      const active = document.activeElement;
      if (active instanceof HTMLTextAreaElement) {
        capturedValue = active.value;
        return true;
      }
      return false;
    });
    setExecCommand(execCommand);

    try {
      await copyTextToClipboard('lan-http-copy');
      expect(execCommand).toHaveBeenCalledWith('copy');
      expect(capturedValue).toBe('lan-http-copy');
      expect(document.querySelectorAll('textarea')).toHaveLength(0);
      expect(document.activeElement).toBe(input);
    } finally {
      input.remove();
    }
  });

  it('falls back to execCommand when navigator.clipboard.writeText rejects', async () => {
    const writeText = vi.fn().mockRejectedValue(new Error('NotAllowedError'));
    let capturedValue = '';
    const execCommand = vi.fn((cmd: string) => {
      if (cmd === 'copy' && document.activeElement instanceof HTMLTextAreaElement) {
        capturedValue = document.activeElement.value;
        return true;
      }
      return false;
    });
    setSecureContext(true);
    setNavigatorClipboard({ writeText });
    setExecCommand(execCommand);

    await copyTextToClipboard('fallback-after-reject');

    expect(writeText).toHaveBeenCalledWith('fallback-after-reject');
    expect(execCommand).toHaveBeenCalledWith('copy');
    expect(capturedValue).toBe('fallback-after-reject');
    expect(document.querySelectorAll('textarea')).toHaveLength(0);
  });

  it('throws when execCommand returns false or is unavailable', async () => {
    setSecureContext(false);
    setNavigatorClipboard(undefined);
    setExecCommand(vi.fn().mockReturnValue(false));

    await expect(copyTextToClipboard('should-fail')).rejects.toThrow('Clipboard copy failed');
    expect(document.querySelectorAll('textarea')).toHaveLength(0);

    setExecCommand(undefined);
    await expect(copyTextToClipboard('should-fail-no-exec')).rejects.toThrow('Clipboard copy failed');
  });

  it('copies MarkdownContent code block over plain HTTP and shows danger toast when copy fails', async () => {
    setSecureContext(false);
    setNavigatorClipboard(undefined);

    let capturedCode = '';
    const execOk = vi.fn((cmd: string) => {
      if (cmd === 'copy' && document.activeElement instanceof HTMLTextAreaElement) {
        capturedCode = document.activeElement.value;
        return true;
      }
      return false;
    });
    setExecCommand(execOk);

    render(<MarkdownContent content={'```ts\nconst answer = 42;\n```'} />);
    const copyBtn = screen.getByTestId('markdown-code-copy-btn');
    fireEvent.click(copyBtn);

    await waitFor(() => {
      expect(copyBtn).toHaveAttribute('data-copied', 'true');
    });
    expect(capturedCode).toContain('const answer = 42;');
    expect(useUiStore.getState().toasts).toHaveLength(0);

    cleanup();
    useUiStore.setState({ toasts: [] });
    setExecCommand(vi.fn().mockReturnValue(false));

    render(<MarkdownContent content={'```ts\nconst fail = true;\n```'} />);
    const copyBtnFail = screen.getByTestId('markdown-code-copy-btn');
    fireEvent.click(copyBtnFail);

    await waitFor(() => {
      const toasts = useUiStore.getState().toasts;
      expect(toasts.length).toBeGreaterThan(0);
      expect(toasts[toasts.length - 1]!.tone).toBe('danger');
    });
    expect(copyBtnFail).not.toHaveAttribute('data-copied', 'true');
  });
});
