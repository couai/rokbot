import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { TolerantTranscriptEntry } from '@rokbot/protocol';
import { TranscriptEntryCard } from '@/components/chat/TranscriptEntryCard';
import { MarkdownContent } from '@/components/chat/MarkdownContent';
import { useChatStore } from '@/stores/chat-store';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';

describe('Separate media vs text right-click and long-press interactions', () => {
  beforeEach(() => {
    vi.useRealTimers();
    useSessionStore.setState({ lang: 'zh' });
    useUiStore.setState({
      activeContextEntryId: null,
      lightbox: null,
    });
    useChatStore.setState({
      multiSelectMode: false,
      selectedEntryIds: [],
      draftByAgent: {},
    });
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it('combined entry: right-clicking text opens message popover, image opens image menu without delete, video opens video menu', () => {
    const entry = {
      id: 'combo-1',
      kind: 'message',
      role: 'assistant',
      content: 'Here is the photo and clip.',
      timestampMs: Date.now(),
      attachments: [
        {
          kind: 'image',
          name: 'photo.png',
          url: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB',
          mimeType: 'image/png',
          width: 100,
          height: 100,
        },
        {
          kind: 'video',
          name: 'clip.mp4',
          url: 'https://example.com/clip.mp4',
          mimeType: 'video/mp4',
        },
      ],
    } as unknown as TolerantTranscriptEntry;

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

    // 1. Right-click text bubble -> message-popover (not media menu)
    const textBubble = screen.getByTestId('transcript-entry-combo-1').querySelector('.rok-go-bubble')!;
    fireEvent.contextMenu(textBubble, { clientX: 80, clientY: 80 });
    expect(screen.getByTestId('message-popover')).toBeInTheDocument();
    expect(screen.queryByTestId('chat-media-context-menu')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('message-popover-backdrop'));

    // 2. Right-click image -> chat-media-context-menu (copy/save/quote image, no delete, no reactions bar)
    const imgBtn = screen.getByTestId('after-bubble-images').querySelector('button[data-media-interactive="true"]')!;
    fireEvent.contextMenu(imgBtn, { clientX: 120, clientY: 160 });
    expect(screen.getByTestId('chat-media-context-menu')).toBeInTheDocument();
    expect(screen.queryByTestId('message-popover')).not.toBeInTheDocument();
    expect(screen.getByTestId('media-menu-item-open')).toHaveTextContent('查看大图');
    expect(screen.getByTestId('media-menu-item-copy')).toHaveTextContent('复制图片');
    expect(screen.getByTestId('media-menu-item-save')).toHaveTextContent('保存图片');
    expect(screen.getByTestId('media-menu-item-reply')).toHaveTextContent('引用图片');
    expect(screen.queryByTestId('media-menu-item-delete')).not.toBeInTheDocument();
    expect(screen.queryByTestId('chat-media-context-menu-reactions')).not.toBeInTheDocument();

    // Clicking quote quotes the image name, NOT the text body
    fireEvent.click(screen.getByTestId('media-menu-item-reply'));
    expect(useChatStore.getState().draftByAgent['bot-1']?.quote?.excerpt).toBe('[图片] photo.png');

    // 3. Right-click video -> chat-media-context-menu with Play/Save/Quote video (no copy image)
    const vidBtn = screen.getByTestId('video-attachment-card');
    fireEvent.contextMenu(vidBtn, { clientX: 140, clientY: 180 });
    expect(screen.getByTestId('chat-media-context-menu')).toBeInTheDocument();
    expect(screen.getByTestId('media-menu-item-open')).toHaveTextContent('播放视频');
    expect(screen.getByTestId('media-menu-item-save')).toHaveTextContent('保存视频');
    expect(screen.getByTestId('media-menu-item-reply')).toHaveTextContent('引用视频');
    expect(screen.queryByTestId('media-menu-item-copy')).not.toBeInTheDocument();
    expect(screen.queryByTestId('media-menu-item-delete')).not.toBeInTheDocument();
  });

  it('standalone media entry includes reaction bar and delete in media context menu', () => {
    const entry = {
      id: 'solo-img-1',
      kind: 'send-message',
      timestampMs: Date.now(),
      message: {
        type: 'image',
        content: '',
        attachments: [
          {
            kind: 'image',
            name: 'solo.png',
            url: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB',
            mimeType: 'image/png',
            width: 100,
            height: 100,
          },
        ],
      },
    } as unknown as TolerantTranscriptEntry;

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

    const imgBtn = screen.getByTestId('after-bubble-images').querySelector('button[data-media-interactive="true"]')!;
    fireEvent.contextMenu(imgBtn, { clientX: 100, clientY: 100 });
    expect(screen.getByTestId('chat-media-context-menu')).toBeInTheDocument();
    expect(screen.getByTestId('chat-media-context-menu-reactions')).toBeInTheDocument();
    expect(screen.getByTestId('media-menu-item-delete')).toBeInTheDocument();
  });

  it('touch long-press on image opens media menu (not message popover) and suppresses lightbox click', () => {
    vi.useFakeTimers();
    const entry = {
      id: 'touch-img-1',
      kind: 'message',
      role: 'user',
      content: 'Check this',
      timestampMs: Date.now(),
      attachments: [
        {
          kind: 'image',
          name: 'touch.png',
          url: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB',
          mimeType: 'image/png',
          width: 100,
          height: 100,
        },
      ],
    } as unknown as TolerantTranscriptEntry;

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

    const imgBtn = screen.getByTestId('user-images-block').querySelector('button[data-media-interactive="true"]')!;
    const downEvent = new MouseEvent('pointerdown', {
      bubbles: true,
      cancelable: true,
      button: 0,
      clientX: 90,
      clientY: 120,
    });
    Object.defineProperty(downEvent, 'pointerType', { value: 'touch' });
    fireEvent(imgBtn, downEvent);
    act(() => {
      vi.advanceTimersByTime(400);
    });

    expect(screen.getByTestId('chat-media-context-menu')).toBeInTheDocument();
    expect(screen.queryByTestId('message-popover')).not.toBeInTheDocument();

    // Release click right after long press must NOT open lightbox
    const upEvent = new MouseEvent('pointerup', {
      bubbles: true,
      cancelable: true,
      button: 0,
      clientX: 90,
      clientY: 120,
    });
    Object.defineProperty(upEvent, 'pointerType', { value: 'touch' });
    fireEvent(imgBtn, upEvent);
    fireEvent.click(imgBtn);
    expect(useUiStore.getState().lightbox).toBeNull();
  });

  it('ImageFanPile (3+ images) supports right-clicking front card', () => {
    const entry = {
      id: 'fan-1',
      kind: 'message',
      role: 'assistant',
      content: 'Gallery',
      timestampMs: Date.now(),
      attachments: [
        { kind: 'image', name: 'one.png', url: 'data:image/png;base64,AAA', mimeType: 'image/png' },
        { kind: 'image', name: 'two.png', url: 'data:image/png;base64,BBB', mimeType: 'image/png' },
        { kind: 'image', name: 'three.png', url: 'data:image/png;base64,CCC', mimeType: 'image/png' },
      ],
    } as unknown as TolerantTranscriptEntry;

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

    const frontCard = screen.getByTestId('image-fan-front-card');
    fireEvent.contextMenu(frontCard, { clientX: 110, clientY: 140 });
    expect(screen.getByTestId('chat-media-context-menu')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('media-menu-item-reply'));
    expect(useChatStore.getState().draftByAgent['bot-1']?.quote?.excerpt).toBe('[图片] one.png');
  });

  it('extracts standalone markdown image outside text bubble and handles inline MdImg right-click', () => {
    const entry = {
      id: 'md-split-1',
      kind: 'message',
      role: 'assistant',
      content: 'Before text\n\n![chart](https://example.com/chart.png)\n\nAfter text',
      timestampMs: Date.now(),
    } as unknown as TolerantTranscriptEntry;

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

    const standaloneImg = screen.getByTestId('markdown-standalone-image');
    expect(standaloneImg.closest('.rok-go-bubble')).toBeNull();
    fireEvent.contextMenu(standaloneImg, { clientX: 100, clientY: 120 });
    expect(screen.getByTestId('chat-media-context-menu')).toBeInTheDocument();
    expect(screen.getByTestId('media-menu-item-copy')).toHaveTextContent('复制图片');
    fireEvent.keyDown(document, { key: 'Escape' });
    cleanup();

    // Direct MarkdownContent inline image right-click
    render(<MarkdownContent content="![inline-pic](https://example.com/inline.png)" />);
    const inlineWrap = document.querySelector('[data-media-interactive="true"]')!;
    fireEvent.contextMenu(inlineWrap, { clientX: 60, clientY: 60 });
    expect(screen.getByTestId('chat-media-context-menu')).toBeInTheDocument();
  });

  it('keeps media menu open on synthetic mousedown after touch long-press and marks img non-draggable', () => {
    vi.useFakeTimers();
    const entry = {
      id: 'touch-mousedown-1',
      kind: 'send-message',
      timestampMs: Date.now(),
      message: {
        type: 'image',
        content: 'Caption under image',
        attachments: [
          {
            kind: 'image',
            name: 'pic.png',
            url: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB',
            mimeType: 'image/png',
            width: 100,
            height: 100,
            caption: 'Caption under image',
          },
        ],
      },
    } as unknown as TolerantTranscriptEntry;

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

    const imgBtn = screen.getByTestId('after-bubble-images').querySelector('button[data-media-interactive="true"]')!;
    const imgEl = imgBtn.querySelector('img')!;
    expect(imgEl.getAttribute('draggable')).toBe('false');

    const downEvent = new MouseEvent('pointerdown', {
      bubbles: true,
      cancelable: true,
      button: 0,
      clientX: 90,
      clientY: 120,
    });
    Object.defineProperty(downEvent, 'pointerType', { value: 'touch' });
    fireEvent(imgBtn, downEvent);
    act(() => {
      vi.advanceTimersByTime(400);
    });

    expect(screen.getByTestId('chat-media-context-menu')).toBeInTheDocument();

    // Synthetic compatibility mousedown fired on finger lift must NOT dismiss the menu
    fireEvent.mouseDown(imgBtn, { button: 0, clientX: 90, clientY: 120 });
    expect(screen.getByTestId('chat-media-context-menu')).toBeInTheDocument();

    // Real pointerdown outside must dismiss it
    fireEvent.pointerDown(document.body, { button: 0, clientX: 10, clientY: 10 });
    expect(screen.queryByTestId('chat-media-context-menu')).not.toBeInTheDocument();
  });

  it('touch long-press on below-media caption opens message popover targeting the caption', () => {
    vi.useFakeTimers();
    const entry = {
      id: 'touch-cap-1',
      kind: 'send-message',
      timestampMs: Date.now(),
      message: {
        type: 'image',
        content: 'Below caption text',
        attachments: [
          {
            kind: 'image',
            name: 'cap.png',
            url: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB',
            mimeType: 'image/png',
            width: 100,
            height: 100,
            caption: 'Below caption text',
          },
        ],
      },
    } as unknown as TolerantTranscriptEntry;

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

    const captionEl = screen.getByTestId('media-caption-below');
    const downEvent = new MouseEvent('pointerdown', {
      bubbles: true,
      cancelable: true,
      button: 0,
      clientX: 100,
      clientY: 220,
    });
    Object.defineProperty(downEvent, 'pointerType', { value: 'touch' });
    fireEvent(captionEl, downEvent);
    act(() => {
      vi.advanceTimersByTime(360);
    });

    expect(screen.getByTestId('message-popover')).toBeInTheDocument();
    expect(screen.queryByTestId('chat-media-context-menu')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('message-action-quote'));
    expect(useChatStore.getState().draftByAgent['bot-1']?.quote?.excerpt).toBe('Below caption text');
  });
});
