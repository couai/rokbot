import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MarkdownContent } from '@/components/chat/MarkdownContent';
import { useChatStore } from '@/stores/chat-store';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';

describe('MarkdownContent safe <br> rendering', () => {
  beforeEach(() => {
    useSessionStore.setState({
      initialized: true,
      authenticated: true,
      hostId: 'host-md-br',
      lang: 'zh',
      appearance: 'light',
      connectionState: 'open',
      hostSettings: { pinnedAgentIds: [], sidebarSections: [], notifications: { isEnabled: false } },
    });
    useRosterStore.setState({ agents: [], selectedAgentId: null });
    useUiStore.setState({ toasts: [], activeContextEntryId: null });
    useChatStore.setState({
      entriesByAgent: {},
      draftByAgent: {},
      multiSelectMode: false,
      selectedEntryIds: [],
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('renders <br>, <br/>, and <br /> inside GFM table cells and fullscreen table modal as real line breaks', () => {
    const md = [
      '| 原则 | 说明 |',
      '| --- | --- |',
      '| 单一数据源 <br>(Single Source of Truth) | **同一份信息只认一个来源。**<br>比如配置<br/>与状态<BR />分离 |',
    ].join('\n');

    const { container } = render(<MarkdownContent content={md} />);
    const cells = container.querySelectorAll('tbody td');
    expect(cells).toHaveLength(2);
    expect(cells[0]!.querySelectorAll('br')).toHaveLength(1);
    expect(cells[0]!.textContent).not.toContain('<br>');
    expect(cells[1]!.querySelectorAll('br')).toHaveLength(3);
    expect(cells[1]!.textContent).not.toMatch(/<br/i);

    fireEvent.click(screen.getByTestId('table-fullscreen-btn'));
    const modal = screen.getByTestId('table-fullscreen-modal');
    const modalCells = modal.querySelectorAll('tbody td');
    expect(modalCells).toHaveLength(2);
    expect(modalCells[0]!.querySelectorAll('br')).toHaveLength(1);
    expect(modalCells[1]!.querySelectorAll('br')).toHaveLength(3);
  });

  it('renders <br> inside paragraphs, lists, and streaming mode while preserving code spans, fenced blocks, escaped tags, and XSS safety', () => {
    const md = [
      '第一行<br>第二行<br />第三行',
      '',
      '- 列表项A<br>续行A',
      '',
      '行内代码 `<br>` 和转义 \\<br> 保持原样。',
      '',
      '| Safe | Raw |',
      '| --- | --- |',
      '| <br onclick="alert(1)"> | <script>alert(1)</script><img src=x onerror=alert(1)> |',
      '',
      '```html',
      '<br>',
      '```',
    ].join('\n');

    const { container } = render(<MarkdownContent content={md} streaming />);
    const paragraphs = container.querySelectorAll('p');
    expect(paragraphs[0]!.querySelectorAll('br')).toHaveLength(2);
    expect(paragraphs[0]!.textContent).not.toContain('<br>');

    const listItem = container.querySelector('li');
    expect(listItem?.querySelectorAll('br')).toHaveLength(1);

    const inlineCode = container.querySelector('p code');
    expect(inlineCode?.textContent).toBe('<br>');
    expect(paragraphs[1]!.textContent).toContain('转义 <br>');

    // Raw HTML tags and <br> with attributes must remain escaped plain text, never injected as DOM elements
    const tbodyCells = container.querySelectorAll('tbody td');
    expect(tbodyCells[0]!.querySelectorAll('br')).toHaveLength(0);
    expect(tbodyCells[0]!.textContent).toContain('<br onclick="alert(1)">');
    expect(container.querySelector('script')).toBeNull();
    expect(container.querySelector('img[onerror]')).toBeNull();
    expect(tbodyCells[1]!.textContent).toContain('<script>alert(1)</script>');

    // Fenced code block preserves literal <br>
    const codeBlock = container.querySelector('[data-testid="markdown-code-block"]');
    expect(codeBlock?.textContent).toContain('<br>');
  });

  it('separates <br>-delimited table cell lines cleanly when copying CSV', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });

    const md = ['| Col |', '| --- |', '| Alpha<br>Beta |'].join('\n');
    render(<MarkdownContent content={md} />);
    fireEvent.click(screen.getByTestId('table-copy-csv-btn'));

    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith('Col\nAlpha Beta');
    });
  });
});
