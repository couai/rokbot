import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TolerantTranscriptEntry } from '@rokbot/protocol';
import { DocumentPreviewModal } from '@/components/chat/AttachmentPreview';
import { MarkdownContent } from '@/components/chat/MarkdownContent';
import { TranscriptEntryCard } from '@/components/chat/TranscriptEntryCard';
import { Modal } from '@/components/common/Modal';
import { useChatStore } from '@/stores/chat-store';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';

describe('Responsive elastic sizing for content viewer modals', () => {
  beforeEach(() => {
    useSessionStore.setState({
      initialized: true,
      authenticated: true,
      hostId: 'host-modal-size',
      lang: 'en',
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
  });

  it('Modal preserves default w-full for max-w-* and respects custom responsive width classes without duplicating w-full', () => {
    const { rerender } = render(
      <Modal open onClose={vi.fn()} title="Default" maxWidthClass="max-w-md" testId="m-default">
        <div>body</div>
      </Modal>,
    );
    const defaultDialog = screen.getByRole('dialog');
    expect(defaultDialog.className).toContain('w-full');
    expect(defaultDialog.className).toContain('max-w-md');

    rerender(
      <Modal
        open
        onClose={vi.fn()}
        title="Elastic"
        maxWidthClass="w-full sm:w-fit sm:min-w-[min(94vw,680px)] sm:max-w-[min(94vw,1560px)]"
        testId="m-elastic"
      >
        <div>body</div>
      </Modal>,
    );
    const elasticDialog = screen.getByRole('dialog');
    expect(elasticDialog.className).toContain('sm:w-fit');
    expect(elasticDialog.className).toContain('sm:max-w-[min(94vw,1560px)]');
    expect(elasticDialog.className.match(/\bw-full\b/g)?.length).toBe(1);
  });

  it('Table fullscreen modal expands elastically up to 94vw/1560px and uses full viewport height', () => {
    const md = [
      '| Col A | Col B | Col C |',
      '| --- | --- | --- |',
      '| Value 1 | Value 2 | Value 3 |',
    ].join('\n');

    render(<MarkdownContent content={md} />);
    fireEvent.click(screen.getByTestId('table-fullscreen-btn'));

    const modalRoot = screen.getByTestId('table-fullscreen-modal');
    const dialog = modalRoot.querySelector('[role="dialog"]') as HTMLElement;
    expect(dialog).toBeTruthy();
    expect(dialog.className).toContain('sm:w-fit');
    expect(dialog.className).toContain('sm:max-w-[min(94vw,1560px)]');
    expect(modalRoot.querySelector('.rok-table-fullscreen')).toBeTruthy();
  });

  it('DocumentPreviewModal uses wide viewport-adaptive width and taller preview area', async () => {
    render(
      <DocumentPreviewModal
        open
        onClose={vi.fn()}
        agentId="bot-1"
        name="notes.txt"
        mimeType="text/plain"
        loadBase64={async () => btoa('hello world\nsecond line')}
      />,
    );

    const modalRoot = screen.getByTestId('document-preview-modal');
    const dialog = modalRoot.querySelector('[role="dialog"]') as HTMLElement;
    expect(dialog.className).toContain('sm:max-w-[min(94vw,1400px)]');
    expect(dialog.className).not.toContain('max-w-3xl');

    const textPre = await screen.findByTestId('doc-preview-text');
    expect(textPre.className).toContain('max-h-[calc(92vh-140px)]');
  });

  it('Message fullscreen reader modal uses wide viewport-adaptive width and taller scroll body', () => {
    const entry: TolerantTranscriptEntry = {
      id: 'msg-long-1',
      seq: 1,
      kind: 'message',
      role: 'assistant',
      content: 'Long detailed message body for fullscreen reading.',
      timestampMs: 1_700_000_001_000,
    };

    const { container } = render(
      <TranscriptEntryCard
        agentId="bot-1"
        item={{ kind: 'entry', entry }}
        isGroup={false}
        showAuthorHeader={false}
        onOpenToolDrawer={vi.fn()}
      />,
    );

    const bubble = container.querySelector('.rok-go-bubble') as HTMLElement;
    fireEvent.contextMenu(bubble, { clientX: 100, clientY: 120 });
    fireEvent.click(screen.getByTestId('message-action-fullscreen'));

    const modalRoot = screen.getByTestId('message-fullscreen-modal');
    const dialog = modalRoot.querySelector('[role="dialog"]') as HTMLElement;
    expect(dialog.className).toContain('sm:max-w-[min(92vw,1160px)]');
    expect(dialog.className).not.toContain('max-w-3xl');
  });

  it('Table fullscreen modal fits window width without nested horizontal scrollers and keeps table scrollbars visible at rest', () => {
    const md = [
      '| Principle | Plain Meaning | Consequence |',
      '| --- | --- | --- |',
      '| Single Source of Truth | Keep one authoritative config | Drift between files |',
    ].join('\n');

    render(<MarkdownContent content={md} />);
    fireEvent.click(screen.getByTestId('table-fullscreen-btn'));

    const modalRoot = screen.getByTestId('table-fullscreen-modal');
    const dialog = modalRoot.querySelector('[role="dialog"]') as HTMLElement;
    const modalBody = dialog.lastElementChild as HTMLElement;
    expect(modalBody.className).toContain('min-w-0');

    const css = fs.readFileSync(path.resolve(__dirname, '../src/styles/app.css'), 'utf8');
    expect(css).toMatch(/\.rok-table-wrap\s*\{[^}]*overscroll-behavior-x:\s*contain/s);
    expect(css).toMatch(/\.rok-table-fullscreen\s*\{[^}]*overscroll-behavior-x:\s*contain/s);
    expect(css).toMatch(/\.rok-table-fullscreen\s*>\s*\.rok-table-wrap\s*\{[^}]*overflow:\s*visible/s);
    expect(css).toMatch(/\.rok-table-fullscreen\s+\.rok-table-wrap\s+table\s*\{[^}]*width:\s*100%/s);
    expect(css).toMatch(/\.rok-table-fullscreen\s+\.rok-table-wrap\s+th,\s*\.rok-table-fullscreen\s+\.rok-table-wrap\s+td\s*\{[^}]*max-width:\s*none/s);
    expect(css).toMatch(/\.rok-table-wrap,\s*\.rok-table-fullscreen,\s*\.rok-table-wrap\.rok-scrolling[^{]*\{[^}]*scrollbar-width:\s*auto;\s*scrollbar-color:\s*auto;/s);
    expect(css).toMatch(/\.rok-table-wrap::-webkit-scrollbar-thumb[^{]*\{[^}]*background-color:\s*rgba\(/s);
    expect(css).toMatch(/:is\(\[data-theme="dark"\],\s*\.dark\)\s+\.rok-table-wrap::-webkit-scrollbar-thumb[^{]*\{[^}]*background-color:\s*rgba\(/s);
    expect(css).toMatch(/@supports\s+not\s+selector\(::-webkit-scrollbar\)\s*\{[\s\S]*?scrollbar-width:\s*thin;\s*scrollbar-color:\s*rgba\(/s);
  });
});
