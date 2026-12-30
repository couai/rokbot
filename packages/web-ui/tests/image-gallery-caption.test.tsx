import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { TolerantTranscriptEntry } from '@rokbot/protocol';
import {
  canMergeConsecutiveImageEntries,
  extractMediaEntryAttachmentsWithCaptions,
  mergeReactionsAcrossEntries,
} from '@/lib/image-gallery-grouping';
import { TranscriptEntryCard } from '@/components/chat/TranscriptEntryCard';
import { useChatStore } from '@/stores/chat-store';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';

function makeImageEntry(id: string, caption: string, ts: number, opts?: { requestId?: string; replyTo?: string; reactions?: Record<string, string[]> }): TolerantTranscriptEntry {
  return {
    id,
    kind: 'send-message',
    timestampMs: ts,
    ...(opts?.requestId ? { requestId: opts.requestId } : {}),
    ...(opts?.replyTo ? { replyTo: opts.replyTo } : {}),
    ...(opts?.reactions ? { reactions: opts.reactions } : {}),
    message: {
      type: 'image',
      content: caption,
      attachments: [
        {
          kind: 'image',
          name: `${id}.png`,
          url: `data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB`,
          mimeType: 'image/png',
          ...(caption ? { caption } : {}),
        },
      ],
    },
  } as unknown as TolerantTranscriptEntry;
}

describe('image-gallery-grouping and below-media captions', () => {
  beforeEach(() => {
    useSessionStore.setState({ lang: 'zh' });
    useUiStore.setState({ activeContextEntryId: null, lightbox: null });
    useChatStore.setState({ multiSelectMode: false, selectedEntryIds: [], draftByAgent: {} });
  });

  afterEach(() => {
    cleanup();
  });

  it('merges consecutive bot image send-messages (including reacted ones) and respects boundaries', () => {
    const t0 = 1_700_000_000_000;
    const e1 = makeImageEntry('img-1', '01 | 封面', t0, { requestId: 'r1', reactions: { '❤️': ['u1'] } });
    const e2 = makeImageEntry('img-2', '02 | 目录', t0 + 15_000, { requestId: 'r1', reactions: { '👍': ['u2'] } });
    const e3 = makeImageEntry('img-3', '', t0 + 200_000, { requestId: 'r1' });
    const eFarNoReq = makeImageEntry('img-4', '04 | 很久以后', t0 + 300_000);
    const eReply = makeImageEntry('img-5', '05 | 引用回复', t0 + 16_000, { replyTo: 'msg-x' });

    expect(canMergeConsecutiveImageEntries(e1, e1, e2)).toBe(true);
    expect(canMergeConsecutiveImageEntries(e1, e2, e3)).toBe(true);
    expect(canMergeConsecutiveImageEntries(e1, e2, eFarNoReq)).toBe(false);
    expect(canMergeConsecutiveImageEntries(e1, e1, eReply)).toBe(false);

    const textEntry = {
      id: 'txt-1',
      kind: 'send-message',
      timestampMs: t0 + 10_000,
      message: { type: 'text', content: '一段普通正文' },
    } as unknown as TolerantTranscriptEntry;
    expect(canMergeConsecutiveImageEntries(e1, e1, textEntry)).toBe(false);

    expect(mergeReactionsAcrossEntries([e1, e2])).toEqual({ '❤️': ['u1'], '👍': ['u2'] });
    expect(extractMediaEntryAttachmentsWithCaptions(e1)[0]?.caption).toBe('01 | 封面');
  });

  it('single captioned image renders caption below (not above) with independent menus', () => {
    const entry = makeImageEntry('solo-cap', '08 | 女子新学社', Date.now());
    render(
      <TranscriptEntryCard
        agentId="bot-1"
        item={{ kind: 'entry', entry }}
        allEntries={[entry]}
        allImages={[]}
        showAuthorHeader={false}
        onOpenToolDrawer={vi.fn()}
      />,
    );

    expect(screen.getByTestId('transcript-entry-solo-cap').querySelector('.rok-go-bubble')).toBeNull();
    const cap = screen.getByTestId('media-caption-below');
    expect(cap).toHaveTextContent('08 | 女子新学社');

    const imgBtn = screen.getByTestId('after-bubble-images').querySelector('button[data-media-interactive="true"]')!;
    fireEvent.contextMenu(imgBtn, { clientX: 80, clientY: 80 });
    expect(screen.getByTestId('chat-media-context-menu')).toBeInTheDocument();
    expect(screen.getByTestId('chat-media-context-menu-reactions')).toBeInTheDocument();
    expect(screen.getByTestId('media-menu-item-delete')).toBeInTheDocument();
    fireEvent.keyDown(document, { key: 'Escape' });

    fireEvent.contextMenu(cap, { clientX: 90, clientY: 160 });
    expect(screen.getByTestId('message-popover')).toBeInTheDocument();
    expect(screen.queryByTestId('chat-media-context-menu')).not.toBeInTheDocument();
  });

  it('merged 3+ captioned images render stacked ImageFanPile with dynamic caption, grid captions, and lightbox captions', () => {
    const t0 = Date.now();
    const e1 = makeImageEntry('g-1', '01 | 人物志', t0, { requestId: 'req-g' });
    const e2 = makeImageEntry('g-2', '02 | 女子新学社', t0 + 1000, { requestId: 'req-g' });
    const e3 = makeImageEntry('g-3', '03 | 夜课剧情', t0 + 2000, { requestId: 'req-g' });

    render(
      <TranscriptEntryCard
        agentId="bot-1"
        item={{ kind: 'entry', entry: e1, mergedEntries: [e1, e2, e3] }}
        allEntries={[e1, e2, e3]}
        allImages={[]}
        showAuthorHeader={false}
        onOpenToolDrawer={vi.fn()}
      />,
    );

    expect(screen.getByTestId('image-fan-pile-count')).toHaveTextContent('1 / 3');
    expect(screen.getByTestId('image-fan-active-caption')).toHaveTextContent('01 | 人物志');

    fireEvent.click(screen.getByTestId('image-fan-next'));
    expect(screen.getByTestId('image-fan-pile-count')).toHaveTextContent('2 / 3');
    expect(screen.getByTestId('image-fan-active-caption')).toHaveTextContent('02 | 女子新学社');

    // Right-clicking front card targets card 2's own sourceEntryId
    const frontCard = screen.getByTestId('image-fan-front-card');
    fireEvent.contextMenu(frontCard, { clientX: 120, clientY: 120 });
    expect(screen.getByTestId('chat-media-context-menu')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('media-menu-item-reply'));
    expect(useChatStore.getState().draftByAgent['bot-1']?.quote?.entryId).toBe('g-2');

    // Opening lightbox populates captions on all items
    fireEvent.click(frontCard);
    const lb = useUiStore.getState().lightbox;
    expect(lb?.images.map((i) => i.caption)).toEqual(['01 | 人物志', '02 | 女子新学社', '03 | 夜课剧情']);
    expect(lb?.index).toBe(1);

    // Grid modal shows per-tile captions
    fireEvent.click(screen.getByTestId('image-fan-pile-count'));
    expect(screen.getByTestId('image-fan-grid-caption-0')).toHaveTextContent('01 | 人物志');
    expect(screen.getByTestId('image-fan-grid-caption-1')).toHaveTextContent('02 | 女子新学社');
    expect(screen.getByTestId('image-fan-grid-caption-2')).toHaveTextContent('03 | 夜课剧情');
  });

  it('single captioned video renders caption below video card with independent context menus', () => {
    const vidEntry = {
      id: 'vid-cap-1',
      kind: 'send-message',
      timestampMs: Date.now(),
      message: {
        type: 'video',
        content: '09 | 实机演示',
        attachments: [
          {
            kind: 'video',
            name: 'demo.mp4',
            url: 'https://example.com/demo.mp4',
            mimeType: 'video/mp4',
            caption: '09 | 实机演示',
          },
        ],
      },
    } as unknown as TolerantTranscriptEntry;

    render(
      <TranscriptEntryCard
        agentId="bot-1"
        item={{ kind: 'entry', entry: vidEntry }}
        allEntries={[vidEntry]}
        allImages={[]}
        showAuthorHeader={false}
        onOpenToolDrawer={vi.fn()}
      />,
    );

    expect(screen.getByTestId('transcript-entry-vid-cap-1').querySelector('.rok-go-bubble')).toBeNull();
    const vidCap = screen.getByTestId('video-caption-below');
    expect(vidCap).toHaveTextContent('09 | 实机演示');

    fireEvent.contextMenu(screen.getByTestId('video-attachment-card'), { clientX: 90, clientY: 90 });
    expect(screen.getByTestId('chat-media-context-menu')).toBeInTheDocument();
    fireEvent.keyDown(document, { key: 'Escape' });

    fireEvent.contextMenu(vidCap, { clientX: 90, clientY: 160 });
    expect(screen.getByTestId('message-popover')).toBeInTheDocument();
  });
});
