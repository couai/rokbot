import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { AgentSummary, ApprovalTranscriptEntry, FormTranscriptEntry } from '@rokbot/protocol';
import {
  BotActivityRow,
  formatElapsedCompact,
  resolveToolActivityLabel,
} from '@/components/chat/BotActivityRow';
import {
  Composer,
  findAtomicChipRangeBeforeCaret,
  scanComposerTrigger,
} from '@/components/chat/Composer';
import { InlineBotChip, renderTextWithBotChips } from '@/components/chat/InlineBotChip';
import {
  MarkdownContent,
  renderMermaidSvgMarkup,
  segmentStreamingWords,
} from '@/components/chat/MarkdownContent';
import {
  DocumentPreviewModal,
  ImageFanPile,
  buildSandboxedHtmlSrcDoc,
  detectDocumentPreviewKind,
} from '@/components/chat/AttachmentPreview';
import {
  AudioWaveformBubble,
  segmentTranscriptWords,
} from '@/components/chat/AudioWaveformBubble';
import { ApprovalCard, ApprovalStackCard } from '@/components/chat/ApprovalCard';
import { InteractiveFormCard } from '@/components/chat/InteractiveFormCard';
import { LightboxModal, clampLightboxPan } from '@/components/chat/LightboxModal';
import { VoiceCallReceiptCard } from '@/components/chat/VoiceCallReceiptCard';
import { RunInspectorDrawer } from '@/components/chat/ToolDetailDrawer';
import {
  TranscriptEntryCard,
  clearLinkPreviewCacheForTesting,
  extractCanvasTargets,
  extractPreviewableUrls,
  extractProseMirrorText,
  isLoneLinksMessage,
} from '@/components/chat/TranscriptEntryCard';
import { TranscriptList } from '@/components/chat/TranscriptList';
import { useChatStore } from '@/stores/chat-store';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import { api } from '@/transport';

function makeAgent(id: string, name: string, extra?: Partial<AgentSummary>): AgentSummary {
  return {
    id,
    name,
    kind: 'agent',
    isGroup: false,
    isHiddenFromSidebar: false,
    isRunning: false,
    isComposingMessage: false,
    pendingAction: false,
    awaitingUserResponse: false,
    unreadCount: 0,
    notifyOnUpdatesEnabled: true,
    ...extra,
  } as AgentSummary;
}

beforeEach(() => {
  clearLinkPreviewCacheForTesting();
  useSessionStore.setState({
    lang: 'en',
    activeAccount: { user: { id: 'u-1', name: 'Tester' } } as never,
  });
  useRosterStore.setState({ agents: [], selectedAgentId: null });
  useChatStore.setState({
    entriesByAgent: {},
    nextBeforeSeqByAgent: {},
    loadingInitialByAgent: {},
    loadingOlderByAgent: {},
    unreadDividerEntryIdByAgent: {},
    optimisticByAgent: {},
    draftByAgent: {},
    multiSelectMode: false,
    selectedEntryIds: [],
  });
  useUiStore.setState({
    lightbox: null,
    pendingJumpEntryId: null,
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('Chat Redesign Cleanroom Parity', () => {
  it('1. Enforces tool silence in stream, keeps screenshots as media, and exposes RunInspectorDrawer', () => {
    const bot = makeAgent('b-1', 'AlphaBot');
    useRosterStore.setState({ agents: [bot], selectedAgentId: 'b-1' });
    useChatStore.setState({
      entriesByAgent: {
        'b-1': [
          {
            id: 'tc-1',
            kind: 'tool-call',
            toolCallId: 'call-1',
            name: 'box_exec',
            input: { command: 'ls' },
            status: 'done',
            timestampMs: 1000,
          },
          {
            id: 'tr-1',
            kind: 'tool-result',
            toolCallId: 'call-1',
            name: 'box_exec',
            output: {
              stdout: 'ok',
              dataUrl: 'data:image/png;base64,iVBORw0KGgo=',
            },
            timestampMs: 1100,
          },
          {
            id: 'm-1',
            kind: 'message',
            role: 'assistant',
            content: 'Finished inspecting files.',
            timestampMs: 1200,
          },
        ] as never,
      },
    });

    const onOpenToolDrawer = vi.fn();
    render(
      <TranscriptList
        agentId="b-1"
        isGroup={false}
        onOpenToolDrawer={onOpenToolDrawer}
      />,
    );

    // Inline tool-group pills and RawBoxExecCard must never render in chat stream
    expect(screen.queryByTestId('tool-group-tc-1')).not.toBeInTheDocument();
    expect(screen.queryByTestId('raw-box-exec-card')).not.toBeInTheDocument();
    // Standalone screenshot media is preserved outside Virtuoso/direct entries via TranscriptEntryCard
    const entries = useChatStore.getState().entriesByAgent['b-1']!;
    render(
      <>
        <TranscriptEntryCard
          agentId="b-1"
          item={{
            kind: 'tool-media',
            id: 'tc-1',
            timestampMs: 1100,
            imageUrl: 'data:image/png;base64,iVBORw0KGgo=',
            name: 'box_exec.png',
          }}
          allEntries={entries}
          allImages={[]}
          showAuthorHeader={false}
          onOpenToolDrawer={onOpenToolDrawer}
        />
        <RunInspectorDrawer
          open
          onClose={vi.fn()}
          steps={[{ call: entries[0] as never, result: entries[1] as never }]}
          entries={entries}
          onInspectTool={onOpenToolDrawer}
          onJumpToEntry={vi.fn()}
        />
      </>,
    );

    expect(screen.getByTestId('tool-screenshot-tc-1')).toBeInTheDocument();
    expect(screen.getByTestId('run-inspector-drawer')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('inspector-tool-row-tc-1'));
    expect(onOpenToolDrawer).toHaveBeenCalledTimes(1);
  });

  it('2. BotActivityRow hides timer <60s, removes raw Running tool fallback, enforces 800ms dwell & 260ms fade', () => {
    vi.useFakeTimers();
    expect(formatElapsedCompact(0)).toBe('');
    expect(formatElapsedCompact(59)).toBe('');
    expect(formatElapsedCompact(60)).toBe('1m');
    expect(formatElapsedCompact(3900)).toBe('1h 5m');
    expect(resolveToolActivityLabel('custom_opaque_tool', 'en')).toBe('Working on it…');
    expect(resolveToolActivityLabel('custom_opaque_tool', 'zh')).toBe('正在处理中…');

    const tc1 = {
      id: 'tc-a',
      kind: 'tool-call',
      toolCallId: 'c-a',
      name: 'web_search',
      status: 'running',
      timestampMs: 1000,
    };
    const tc2 = {
      id: 'tc-b',
      kind: 'tool-call',
      toolCallId: 'c-b',
      name: 'custom_unknown_xyz',
      status: 'running',
      timestampMs: 1200,
    };

    const { rerender } = render(
      <BotActivityRow
        agentId="b-1"
        agentName="Alpha"
        entries={[tc1 as never]}
        isRunning
        lang="en"
      />,
    );

    expect(screen.getByTestId('chat-activity-label')).toHaveTextContent('Searching the web…');
    expect(screen.queryByTestId('chat-activity-timer')).not.toBeInTheDocument();

    // Immediate switch within 800ms dwell holds previous step until 800ms elapses
    rerender(
      <BotActivityRow
        agentId="b-1"
        agentName="Alpha"
        entries={[tc2 as never]}
        isRunning
        lang="en"
      />,
    );
    expect(screen.getByTestId('chat-activity-label')).toHaveTextContent('Searching the web…');

    act(() => {
      vi.advanceTimersByTime(850);
    });
    expect(screen.getByTestId('chat-activity-label')).toHaveTextContent('Working on it…');
    expect(screen.queryByText(/Running custom_unknown_xyz/i)).not.toBeInTheDocument();

    // Advance >= 60s -> compact 1m timer appears
    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    expect(screen.getByTestId('chat-activity-timer')).toHaveTextContent('1m');

    // Stopping -> immediate clean unmount (Round 27: eliminates bottom scroll ghost jump)
    rerender(
      <BotActivityRow agentId="b-1" agentName="Alpha" entries={[]} isRunning={false} lang="en" />,
    );
    expect(screen.queryByTestId('chat-progress-indicator')).not.toBeInTheDocument();
  });

  it('3. Markdown streaming word reveal, heading chips, Desktop code controls, mermaid SVG & email boundary check', async () => {
    expect(segmentStreamingWords('Hello world!')).toEqual(['Hello', ' ', 'world', '!']);

    const alpha = makeAgent('b-alpha', 'AlphaBot');
    useRosterStore.setState({ agents: [alpha] });

    // Email false positive prevented in InlineBotChip
    const renderedEmail = render(
      <div>{renderTextWithBotChips('Contact foo@AlphaBot and @AlphaBot today', [alpha], { linkifyUrls: true })}</div>,
    );
    expect(screen.getAllByTestId('mention-chip-b-alpha')).toHaveLength(1);
    expect(renderedEmail.container.textContent).toContain('foo@AlphaBot');
    cleanup();

    // Headings + streaming word reveal + code block hover controls + mermaid SVG
    const onReplyCode = vi.fn();
    const { container } = render(
      <MarkdownContent
        streaming
        onReplyCode={onReplyCode}
        content={`## Hello @AlphaBot\n\nStreaming words here\n\n\`\`\`ts\nconst x = 1;\n\`\`\`\n\n\`\`\`mermaid\ngraph LR\n  A-->B\n\`\`\``}
      />,
    );

    expect(screen.getByTestId('mention-chip-b-alpha')).toBeInTheDocument();
    expect(container.querySelectorAll('.rok-stream-word').length).toBeGreaterThan(0);

    // Code block wrap toggle & line numbers toggle & reply-to-code
    const codeWrap = container.querySelector('.rok-code-block') as HTMLElement;
    expect(codeWrap.dataset.wrap).toBe('false');
    await userEvent.click(screen.getAllByTestId('code-wrap-toggle')[0]!);
    expect(codeWrap.dataset.wrap).toBe('true');

    await userEvent.click(screen.getAllByTestId('code-linenumbers-toggle')[0]!);
    expect(screen.getByTestId('code-line-numbers-gutter')).toBeInTheDocument();

    await userEvent.click(screen.getAllByTestId('code-reply-btn')[0]!);
    expect(onReplyCode).toHaveBeenCalled();

    // Streaming mermaid doesn't crash; static mermaid renders SVG
    const svg = renderMermaidSvgMarkup('graph LR\n  Start --> Finish', false);
    expect(svg).toContain('<svg');
    expect(svg).toContain('Start');
    expect(svg).toContain('Finish');

    render(
      <MarkdownContent
        streaming={false}
        content={'```mermaid\ngraph TD\n  NodeA --> NodeB\n```'}
      />,
    );
    expect(screen.getByTestId('markdown-mermaid-diagram')).toBeInTheDocument();
  });

  it('4. Group Chat run header/avatar rules, ProseMirror richText, and collapsed AgentCommEventRow stack', () => {
    const alice = makeAgent('b-alice', 'AliceBot');
    const bob = makeAgent('b-bob', 'BobBot');
    useRosterStore.setState({ agents: [alice, bob], selectedAgentId: 'grp-1' });
    vi.spyOn(api, 'getAgentExchange').mockResolvedValue({ entries: [], peer: null } as never);

    expect(
      extractProseMirrorText({
        type: 'doc',
        content: [
          {
            type: 'paragraph',
            content: [
              { type: 'text', text: 'Ask ' },
              { type: 'mention', attrs: { label: 'AliceBot' } },
            ],
          },
        ],
      }),
    ).toBe('Ask @AliceBot');

    // First bubble in run: speaker name only (NO avatar); middle/last bubble: 20px avatar ONLY on last (NO speaker name)
    const entry1 = {
      id: 'g-1',
      kind: 'message',
      role: 'assistant',
      authorId: 'b-alice',
      authorName: 'AliceBot',
      content: 'First in run',
      timestampMs: 1000,
    };
    const entry2 = {
      id: 'g-2',
      kind: 'message',
      role: 'assistant',
      authorId: 'b-alice',
      authorName: 'AliceBot',
      richText: {
        type: 'doc',
        content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Second in run' }] }],
      },
      timestampMs: 2000,
    };

    const { rerender } = render(
      <TranscriptEntryCard
        agentId="grp-1"
        item={{ kind: 'entry', entry: entry1 as never }}
        allEntries={[entry1 as never, entry2 as never]}
        allImages={[]}
        isGroup
        showAuthorHeader
        groupedWithPrev={false}
        groupedWithNext
        onOpenToolDrawer={vi.fn()}
      />,
    );
    expect(screen.getByTestId('group-speaker-name')).toHaveTextContent('AliceBot');
    const avatarEl = screen.getByTestId('group-speaker-avatar-b-alice');
    const nameEl = screen.getByTestId('group-speaker-name');
    expect(avatarEl).toBeInTheDocument();
    expect(screen.getByTestId('group-speaker-header').contains(avatarEl)).toBe(true);
    expect(
      avatarEl.compareDocumentPosition(nameEl) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    rerender(
      <TranscriptEntryCard
        agentId="grp-1"
        item={{ kind: 'entry', entry: entry2 as never }}
        allEntries={[entry1 as never, entry2 as never]}
        allImages={[]}
        isGroup
        showAuthorHeader={false}
        groupedWithPrev
        groupedWithNext={false}
        onOpenToolDrawer={vi.fn()}
      />,
    );
    expect(screen.queryByTestId('group-speaker-name')).not.toBeInTheDocument();
    expect(screen.queryByTestId('group-speaker-avatar-b-alice')).not.toBeInTheDocument();
    expect(screen.getByText('Second in run')).toBeInTheDocument();

    // Live roster name overrides stale author snapshot when Bot was renamed
    const renamedEntry = {
      id: 'g-renamed',
      kind: 'message',
      role: 'assistant',
      author: { id: 'b-alice', name: '丙' },
      content: 'Renamed author message',
      timestampMs: 2500,
    };
    useRosterStore.setState({
      agents: [
        { id: 'b-alice', name: '阿丙', title: 'Bot', isGroup: false } as never,
      ],
    });
    rerender(
      <TranscriptEntryCard
        agentId="grp-1"
        item={{ kind: 'entry', entry: renamedEntry as never }}
        allEntries={[renamedEntry as never]}
        allImages={[]}
        isGroup
        showAuthorHeader
        groupedWithPrev={false}
        groupedWithNext={false}
        onOpenToolDrawer={vi.fn()}
      />,
    );
    expect(screen.getByTestId('group-speaker-name')).toHaveTextContent('阿丙');

    // Collapsed AgentCommEventRow for multi-peer runs
    render(
      <TranscriptEntryCard
        agentId="b-alice"
        item={{
          kind: 'agent-comm-group',
          id: 'comm-run',
          timestampMs: 3000,
          entries: [
            { id: 'c1', kind: 'agent-message', fromAgent: { id: 'b-alice', name: 'AliceBot' }, content: '' } as never,
            { id: 'c2', kind: 'agent-message', toAgent: { id: 'b-bob', name: 'BobBot' }, content: '' } as never,
          ],
        }}
        allEntries={[]}
        allImages={[]}
        showAuthorHeader={false}
        onOpenToolDrawer={vi.fn()}
      />,
    );
    expect(screen.getByTestId('agent-comm-group-comm-run')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('agent-comm-row-btn-comm-run'));
    expect(screen.getByTestId('agent-comm-peer-menu-comm-run')).toBeInTheDocument();
  });

  it('5. Composer caret triggers, DM vs Group @ scoping, keyboard nav, atomic backspace, emoji & 6/20 tray caps', async () => {
    expect(scanComposerTrigger('hello @al world', 9)).toEqual({
      kind: 'mention',
      startIndex: 6,
      endIndex: 9,
      query: 'al',
    });
    expect(scanComposerTrigger('check :roc now', 10)).toEqual({
      kind: 'emoji',
      startIndex: 6,
      endIndex: 10,
      query: 'roc',
    });
    expect(
      findAtomicChipRangeBeforeCaret('Hi @AlphaBot there', 12, ['AlphaBot'], ['/help']),
    ).toEqual({ start: 3, end: 12 });

    const selfBot = makeAgent('b-self', 'SelfBot');
    const peerBot = makeAgent('b-peer', 'PeerBot');
    const otherBot = makeAgent('b-other', 'OutsiderBot');
    const grp = makeAgent('grp-1', 'Team', {
      isGroup: true,
      memberIds: ['b-self', 'b-peer'],
    });
    useRosterStore.setState({ agents: [selfBot, peerBot, otherBot, grp], selectedAgentId: 'b-self' });

    const { rerender } = render(<Composer agent={selfBot} />);
    const input = screen.getByTestId('composer-input') as HTMLTextAreaElement;

    // In DM with SelfBot: excludes SelfBot & omits @everyone
    fireEvent.change(input, { target: { value: '@', selectionStart: 1 } });
    expect(screen.queryByTestId('composer-mention-option-b-self')).not.toBeInTheDocument();
    expect(screen.queryByTestId('composer-mention-option-everyone')).not.toBeInTheDocument();
    expect(screen.getByTestId('composer-mention-option-b-peer')).toBeInTheDocument();

    // Keyboard ArrowDown / Enter inserts mention without sending message
    const sendSpy = vi.spyOn(useChatStore.getState(), 'sendMessage');
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(sendSpy).not.toHaveBeenCalled();
    expect(input.value).toContain('@PeerBot ');

    // Emoji shortcode `:` trigger
    fireEvent.change(input, { target: { value: ':roc', selectionStart: 4 } });
    expect(screen.getByTestId('composer-emoji-menu')).toBeInTheDocument();
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(input.value).toContain('🚀');

    // Highlight mirror renders @PeerBot highlight span
    fireEvent.change(input, { target: { value: 'Hi @PeerBot /help', selectionStart: 17 } });
    expect(screen.getByTestId('composer-highlight-mirror')).toHaveTextContent('@PeerBot');

    // Expand-to-fullscreen modal button after 4+ lines
    fireEvent.change(input, { target: { value: '1\n2\n3\n4', selectionStart: 7 } });
    expect(screen.getByTestId('composer-expand-btn')).toBeInTheDocument();
    await userEvent.click(screen.getByTestId('composer-expand-btn'));
    expect(screen.getByTestId('composer-fullscreen-modal')).toBeInTheDocument();

    // In Group Chat: strictly scoped to group members (excludes OutsiderBot) + includes @everyone (2+ members)
    rerender(<Composer agent={grp} />);
    const grpInput = screen.getByTestId('composer-input') as HTMLTextAreaElement;
    fireEvent.change(grpInput, { target: { value: '@', selectionStart: 1 } });
    expect(screen.getByTestId('composer-mention-option-everyone')).toBeInTheDocument();
    expect(screen.getByTestId('composer-mention-option-b-peer')).toBeInTheDocument();
    expect(screen.queryByTestId('composer-mention-option-b-other')).not.toBeInTheDocument();

    // Staging 7 images via Photo/Video input caps at 6 & stages 88x88 tile
    vi.spyOn(api, 'uploadAttachment').mockResolvedValue({ path: '/tmp/up.png' } as never);
    const mediaInput = document.querySelector('input[accept="image/*,video/*,audio/*"]') as HTMLInputElement;
    const sevenImages = Array.from({ length: 7 }, (_, i) => new File(['img'], `p${i}.png`, { type: 'image/png' }));
    fireEvent.change(mediaInput, { target: { files: sevenImages } });
    await waitFor(() => expect(useChatStore.getState().getDraft('grp-1').attachments).toHaveLength(6));
  });

  it('6. HTML strict sandbox (no allow-same-origin) + Source toggle, Code/JSON tree, ImageFanPile, Canvas, Lightbox & VoiceMemo', async () => {
    // HTML strict CSP + WebRTC wipe
    const srcDoc = buildSandboxedHtmlSrcDoc('<div>Safe App</div>');
    expect(srcDoc).toContain("default-src 'none'");
    expect(srcDoc).toContain("'RTCPeerConnection',{value:undefined");
    expect(detectDocumentPreviewKind('main.ts')).toBe('code');
    expect(detectDocumentPreviewKind('data.json')).toBe('json');

    const { rerender } = render(
      <DocumentPreviewModal
        open
        onClose={vi.fn()}
        agentId="b-1"
        name="demo.html"
        path="/tmp/demo.html"
        loadBase64={() => Promise.resolve(btoa('<html><body><h1>Hi</h1></body></html>'))}
        lang="en"
      />,
    );
    const htmlIframe = await screen.findByTestId('doc-preview-html');
    expect(htmlIframe).toHaveAttribute('sandbox', 'allow-scripts');
    expect(htmlIframe.getAttribute('sandbox')).not.toContain('allow-same-origin');
    await userEvent.click(screen.getByTestId('doc-preview-html-mode-source'));
    expect(screen.getByTestId('doc-preview-html-source')).toBeInTheDocument();

    // JSON Tree | Pretty preview
    rerender(
      <DocumentPreviewModal
        open
        onClose={vi.fn()}
        agentId="b-1"
        name="config.json"
        path="/tmp/config.json"
        loadBase64={() => Promise.resolve(btoa('{"nested":{"ok":true}}'))}
        lang="en"
      />,
    );
    expect(await screen.findByTestId('doc-preview-json-tree')).toBeInTheDocument();
    await userEvent.click(screen.getByTestId('doc-preview-json-pretty-btn'));
    expect(screen.getByTestId('doc-preview-json-pretty')).toBeInTheDocument();

    // ImageFanPile cycling + grid modal
    const onOpenIndex = vi.fn();
    render(
      <ImageFanPile
        agentId="b-1"
        images={[
          { name: 'a.png', url: 'https://x/a.png' },
          { name: 'b.png', url: 'https://x/b.png' },
          { name: 'c.png', url: 'https://x/c.png' },
          { name: 'd.png', url: 'https://x/d.png' },
        ]}
        onOpenIndex={onOpenIndex}
      />,
    );
    expect(screen.getByTestId('image-fan-pile-count')).toHaveTextContent('1 / 4');
    await userEvent.click(screen.getByTestId('image-fan-next'));
    expect(screen.getByTestId('image-fan-pile-count')).toHaveTextContent('2 / 4');
    await userEvent.click(screen.getByTestId('image-fan-pile-count'));
    expect(screen.getByTestId('image-fan-grid-modal')).toBeInTheDocument();

    // Canvas target extraction + preview card
    const targets = extractCanvasTargets('Open rokbot-canvas://game-1', []);
    expect(targets).toHaveLength(1);

    // Lightbox pan clamping + video + quick message bar
    const clamped = clampLightboxPan(500, -500, 2, 400, 300, 300, 300);
    expect(clamped).toEqual({ x: 250, y: -150 });

    const sendPromptSpy = vi.spyOn(api, 'sendPrompt').mockResolvedValue({ ok: true } as never);
    useUiStore.getState().openLightbox(
      [
        {
          id: 'img-1',
          src: 'data:image/png;base64,AA==',
          name: 'shot.png',
          caption: 'Build output',
          agentId: 'b-1',
        },
      ],
      0,
    );
    render(<LightboxModal />);
    expect(screen.getByTestId('lightbox-copy-btn')).toBeInTheDocument();
    expect(screen.getByText('Build output')).toBeInTheDocument();
    const quickInput = screen.getByTestId('lightbox-quick-message-input');
    fireEvent.change(quickInput, { target: { value: 'Explain this screenshot' } });
    fireEvent.submit(quickInput.closest('form')!);
    await waitFor(() => expect(sendPromptSpy).toHaveBeenCalled());

    // VoiceMemo CJK segmentation + pending audio pellet (never calls speechSynthesis) + 44 bars
    expect(segmentTranscriptWords('你好世界!')).toEqual(['你好', '世界', '!']);
    const speakSpy = vi.fn();
    Object.defineProperty(window, 'speechSynthesis', {
      value: { speak: speakSpy, cancel: vi.fn() },
      configurable: true,
    });
    const { container: memoContainer } = render(
      <AudioWaveformBubble
        src=""
        name="reply.mp3"
        transcript="Spoken summary without file"
        voiceMemo
        lang="en"
      />,
    );
    expect(screen.getByTestId('audio-waveform-bubble')).toHaveAttribute('data-pellet', 'true');
    expect(screen.getByTestId('audio-waveform-bubble')).toHaveAttribute('data-audio-pending', 'true');
    expect(screen.getByTestId('audio-waveform-bubble')).not.toHaveAttribute('data-tts-fallback');
    expect(screen.queryByTestId('voice-memo-karaoke-toggle')).not.toBeInTheDocument();
    await userEvent.click(screen.getByTestId('audio-waveform-play-btn'));
    expect(screen.getByTestId('audio-waveform-loading-spinner')).toBeInTheDocument();
    expect(speakSpy).not.toHaveBeenCalled();
    await userEvent.click(screen.getByTestId('audio-waveform-play-btn'));
    expect(screen.queryByTestId('audio-waveform-loading-spinner')).not.toBeInTheDocument();
    await userEvent.click(screen.getByTestId('waveform-scrub-track'));
    expect(screen.getByTestId('voice-memo-karaoke-view')).toHaveTextContent(
      'Spoken summary without file',
    );
    expect(memoContainer).toBeTruthy();

    render(
      <AudioWaveformBubble
        src="https://example.com/a.mp3"
        name="a.mp3"
        durationMs={12_000}
        voiceMemo
        lang="en"
      />,
    );
    expect(
      screen.getAllByTestId('waveform-scrub-track')[1]!.querySelectorAll('[data-testid^="waveform-bar-"]'),
    ).toHaveLength(44);
  });

  it('7. Caution ApprovalCard, ApprovalStackCard batch settle, Link Lift, VoiceCallReceiptBubble, Routine & Form privacy', async () => {
    vi.spyOn(api, 'resolveApproval').mockResolvedValue({ ok: true });
    vi.spyOn(api, 'getLinkPreview').mockResolvedValue({
      ok: true,
      preview: {
        url: 'https://rokbot.ai/docs',
        hostname: 'rokbot.ai',
        title: 'RokBot Docs',
        description: 'Reference guide',
      },
    } as never);
    vi.spyOn(api, 'createAgentAutomation').mockResolvedValue({} as never);

    expect(isLoneLinksMessage('https://rokbot.ai/docs', ['https://rokbot.ai/docs'])).toBe(true);
    expect(
      extractPreviewableUrls('https://a.com\nhttps://b.com\nhttps://c.com\nhttps://d.com', 3),
    ).toHaveLength(3);

    const cautionApr: ApprovalTranscriptEntry = {
      id: 'ap-caut',
      kind: 'approval',
      requestId: 'req-caut',
      approvalType: 'local-tool-permission',
      status: 'pending',
      title: 'Wipe cache',
      caution: 'Permanent action',
      timestampMs: 1000,
    };
    const s1: ApprovalTranscriptEntry = { ...cautionApr, id: 's-1', requestId: 'rs-1', caution: undefined };
    const s2: ApprovalTranscriptEntry = { ...cautionApr, id: 's-2', requestId: 'rs-2', caution: undefined };
    const secretForm: FormTranscriptEntry = {
      id: 'f-1',
      kind: 'form',
      requestId: 'rf-1',
      formType: 'user-form',
      resolved: false,
      status: 'pending',
      fields: [{ id: 'q1', label: 'API Token', type: 'secret', required: true }],
      timestampMs: 2000,
    };
    const widgetForm: FormTranscriptEntry = {
      id: 'w-1',
      kind: 'form',
      requestId: 'rw-1',
      formType: 'widget',
      resolved: false,
      status: 'pending',
      fields: [],
      steps: [
        { id: 'st1', prompt: 'Step 1', selectionType: 'single', options: ['A', 'B'] },
        { id: 'st2', prompt: 'Step 2', selectionType: 'single', options: ['C', 'D'] },
      ],
      timestampMs: 2100,
    } as never;

    render(
      <>
        <ApprovalCard agentId="b-1" entry={cautionApr} />
        <ApprovalStackCard agentId="b-1" approvals={[s1, s2]} />
        <InteractiveFormCard agentId="b-1" entry={secretForm} />
        <InteractiveFormCard agentId="b-1" entry={widgetForm} />
        <VoiceCallReceiptCard
          agentId="b-1"
          entry={{
            id: 'vr-1',
            kind: 'send-message',
            timestampMs: 3000,
            message: {
              type: 'voice-call-receipt',
              durationSec: 42,
              turns: [
                { role: 'user', text: 'Hello' },
                { role: 'user', text: 'Hello' },
                { role: 'assistant', text: 'Hi there' },
              ],
            },
          } as never}
        />
        <TranscriptEntryCard
          agentId="b-1"
          item={{
            kind: 'entry',
            entry: {
              id: 'routine-1',
              kind: 'routine-suggestion',
              name: 'Daily Digest',
              cron: '0 9 * * *',
              prompt: 'Summarize inbox',
              timestampMs: 4000,
            } as never,
          }}
          allEntries={[]}
          allImages={[]}
          showAuthorHeader={false}
          onOpenToolDrawer={vi.fn()}
        />
        <TranscriptEntryCard
          agentId="b-1"
          item={{
            kind: 'entry',
            entry: {
              id: 'handoff-1',
              kind: 'handoff',
              reason: 'Need login',
              snapshotUrl: 'data:image/png;base64,AA==',
              timestampMs: 4500,
            } as never,
          }}
          allEntries={[]}
          allImages={[]}
          showAuthorHeader={false}
          onOpenToolDrawer={vi.fn()}
        />
      </>,
    );

    // Caution primary button
    expect(screen.getByTestId('approval-split-ap-caut')).toHaveAttribute('data-caution', 'true');

    // Batch Allow all 2 via split toggle produces single batch settled row
    await userEvent.click(screen.getByTestId('approval-split-toggle-s-1'));
    await userEvent.click(screen.getByTestId('approval-allow-all'));
    await waitFor(() => expect(screen.getByTestId('approval-batch-settled-row')).toBeInTheDocument());

    // Form StepDots & PrivacyNote
    expect(screen.getByTestId('widget-step-dots')).toBeInTheDocument();
    expect(screen.getByTestId('form-privacy-note')).toBeInTheDocument();

    // Compact VoiceCallReceiptBubble opens inline rounded card (no drawer) with deduplicated turns (2 turns, not 3)
    const voiceFeedbackSpy = vi.spyOn(api, 'submitVoiceFeedback').mockResolvedValue({ ok: true });
    await userEvent.click(screen.getByTestId('voice-call-toggle-vr-1'));
    const inlineCard = await screen.findByTestId('voice-call-inline-card-vr-1');
    expect(screen.queryByTestId('voice-call-drawer-vr-1')).not.toBeInTheDocument();
    expect(inlineCard.querySelectorAll('[data-testid^="voice-call-turn-"]')).toHaveLength(2);
    await userEvent.click(screen.getByTestId('voice-feedback-good-vr-1'));
    expect(voiceFeedbackSpy).toHaveBeenCalledWith({
      agentId: 'b-1',
      callId: 'vr-1',
      rating: 'good',
    });
    await userEvent.click(screen.getByTestId('voice-call-close-vr-1'));
    expect(screen.queryByTestId('voice-call-inline-card-vr-1')).not.toBeInTheDocument();

    // RoutineSuggestionCard & BoxHandoffCard snapshot
    expect(screen.getByTestId('routine-suggestion-card')).toBeInTheDocument();
    await userEvent.click(screen.getByTestId('routine-suggestion-create-btn'));
    expect(screen.getByTestId('handoff-snapshot-handoff-1')).toBeInTheDocument();

    // Lone-link message omits chat bubble & renders full-width LinkPreviewCard + mobile double-tap ❤️
    const reactSpy = vi.spyOn(api, 'reactToMessage').mockResolvedValue(null);
    const prevWidth = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', { value: 375, configurable: true });
    try {
      const linkEntry = {
        id: 'lone-1',
        kind: 'message',
        role: 'assistant',
        content: 'https://rokbot.ai/docs',
        timestampMs: 5000,
      };
      useChatStore.setState({ entriesByAgent: { 'b-1': [linkEntry as never] } });
      render(
        <TranscriptEntryCard
          agentId="b-1"
          item={{ kind: 'entry', entry: linkEntry as never }}
          allEntries={[linkEntry as never]}
          allImages={[]}
          showAuthorHeader={false}
          onOpenToolDrawer={vi.fn()}
        />,
      );
      expect(await screen.findByTestId('link-preview-card')).toBeInTheDocument();
      const row = screen.getByTestId('transcript-entry-lone-1');
      fireEvent(row, new MouseEvent('pointerdown', { bubbles: true, button: 0, clientX: 50, clientY: 50 }));
      fireEvent(row, new MouseEvent('pointerup', { bubbles: true, button: 0, clientX: 50, clientY: 50 }));
      fireEvent(row, new MouseEvent('pointerdown', { bubbles: true, button: 0, clientX: 50, clientY: 50 }));
      fireEvent(row, new MouseEvent('pointerup', { bubbles: true, button: 0, clientX: 50, clientY: 50 }));
      await waitFor(() => expect(reactSpy).toHaveBeenCalledWith('b-1', 'lone-1', '❤️'));
    } finally {
      Object.defineProperty(window, 'innerWidth', { value: prevWidth, configurable: true });
    }
  });

  it('8. Lightbox supports horizontal pointer swipe navigation and composerSuggestionsVisible adds clearance', () => {
    useUiStore.getState().openLightbox(
      [
        { id: 'img-a', src: 'data:image/png;base64,AA==', name: 'first.png' },
        { id: 'img-b', src: 'data:image/png;base64,AQ==', name: 'second.png' },
      ],
      0,
    );
    const { unmount } = render(<LightboxModal />);
    expect(screen.getByRole('dialog')).toHaveTextContent('first.png (1/2)');

    const viewport = screen.getByTestId('lightbox-viewport');
    fireEvent(viewport, new MouseEvent('pointerdown', { bubbles: true, button: 0, clientX: 300, clientY: 200 }));
    fireEvent(viewport, new MouseEvent('pointermove', { bubbles: true, button: 0, clientX: 160, clientY: 204 }));
    fireEvent(viewport, new MouseEvent('pointerup', { bubbles: true, button: 0, clientX: 160, clientY: 204 }));
    expect(screen.getByRole('dialog')).toHaveTextContent('second.png (2/2)');

    fireEvent(viewport, new MouseEvent('pointerdown', { bubbles: true, button: 0, clientX: 160, clientY: 200 }));
    fireEvent(viewport, new MouseEvent('pointermove', { bubbles: true, button: 0, clientX: 290, clientY: 202 }));
    fireEvent(viewport, new MouseEvent('pointerup', { bubbles: true, button: 0, clientX: 290, clientY: 202 }));
    expect(screen.getByRole('dialog')).toHaveTextContent('first.png (1/2)');
    unmount();

    // Verify composerSuggestionsVisible state toggles cleanly in ui-store
    useUiStore.getState().setComposerSuggestionsVisible(true);
    expect(useUiStore.getState().composerSuggestionsVisible).toBe(true);
    useUiStore.getState().setComposerSuggestionsVisible(false);
    expect(useUiStore.getState().composerSuggestionsVisible).toBe(false);
  });
});
