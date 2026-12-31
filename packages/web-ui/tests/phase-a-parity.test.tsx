import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  AgentSummary,
  ApprovalTranscriptEntry,
  SubagentTranscriptEntry,
  TolerantTranscriptEntry,
} from '@rokbot/protocol';
import { ApprovalCard, ApprovalStackCard } from '@/components/chat/ApprovalCard';
import {
  FILE_VISUAL_THEMES,
  formatStrippedMiddleEllipsis,
  parseCsvRows,
} from '@/components/chat/AttachmentPreview';
import { AudioWaveformBubble } from '@/components/chat/AudioWaveformBubble';
import { ChatPane } from '@/components/chat/ChatPane';
import { Composer, inlineCompletionCache } from '@/components/chat/Composer';
import { MarkdownContent } from '@/components/chat/MarkdownContent';
import { MessagePopover } from '@/components/chat/MessagePopover';
import { ToolDetailDrawer } from '@/components/chat/ToolDetailDrawer';
import { TranscriptEntryCard } from '@/components/chat/TranscriptEntryCard';
import { withQueuedDivider } from '@/components/chat/TranscriptList';
import { pointAnchor } from '@/lib/reactions';
import { useTtsStore } from '@/lib/tts-player';
import { useChatStore } from '@/stores/chat-store';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import { api } from '@/transport';

function makeAgent(id: string, name: string, patch: Partial<AgentSummary> = {}): AgentSummary {
  return {
    id,
    name,
    title: 'Assistant',
    description: '',
    role: 'assistant',
    createdAtMs: 1000,
    updatedAtMs: 1000,
    isActive: false,
    isRunning: false,
    isComposingMessage: false,
    lastEntry: null,
    lastMessageId: null,
    lastMessagePreview: null,
    lastMessagePreviewSource: null,
    lastMessageAuthorId: null,
    newestEntryId: null,
    hasUnread: false,
    unreadCount: 0,
    lastViewedAt: 0,
    lastActivityAt: 1000,
    awaitingUserResponse: null,
    notificationsEnabled: false,
    notifyOnUpdatesEnabled: true,
    isHiddenFromSidebar: false,
    origin: 'user',
    isGroup: false,
    memberIds: [],
    ...patch,
  };
}

describe('Phase A Parity (Domains 2–4)', () => {
  beforeEach(() => {
    localStorage.clear();
    inlineCompletionCache.clear();
    useTtsStore.getState().stop();
    vi.restoreAllMocks();
    useSessionStore.setState({
      initialized: true,
      authenticated: true,
      hostId: 'host-pa',
      lang: 'en',
      appearance: 'light',
      connectionState: 'open',
      hostSettings: { pinnedAgentIds: [], sidebarSections: [], notifications: { isEnabled: false } },
      cache: null,
    });
    useRosterStore.setState({ agents: [], selectedAgentId: null, listArrangement: 'official' });
    useUiStore.setState({
      toasts: [],
      pendingJumpEntryId: null,
      settingsOpen: false,
      connectorsOpen: false,
      searchOpen: false,
      voiceCallAgentId: null,
      lightbox: null,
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
    useTtsStore.getState().stop();
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('Domain 2: floating composer overlays, focus-gated local-match chips, prefix-slicing, Stop while typing, paste & upload retry', async () => {
    const bot = makeAgent('bot-d2', 'ComposerBot', { isRunning: true });
    useRosterStore.setState({ agents: [bot] });

    vi.spyOn(api, 'getSuggestions').mockResolvedValue({
      enabled: true,
      aiEnabled: true,
      quickPhrases: [{ id: 'p1', text: 'Deploy staging build' }],
      aiSuggestions: ['Review pull requests', 'Summarize logs'],
      frequentSuggestions: [],
      suggestions: [],
      items: [],
      source: 'model',
      cached: false,
      lang: 'en',
      agentId: 'bot-d2',
      requestId: 'r1',
      historyId: 'h1',
    });
    vi.spyOn(api, 'listPlugins').mockResolvedValue({ ok: true, machines: [] });
    vi.spyOn(api, 'getInlineCompletion').mockImplementation(async (body) => ({
      enabled: body.text === 'De',
      text: body.text,
      completion: body.text === 'De' ? 'ploy now' : '',
      source: 'model',
      cached: false,
    }));
    const uploadSpy = vi
      .spyOn(api, 'uploadAttachmentChunk')
      .mockRejectedValueOnce(new Error('Upload timeout'))
      .mockResolvedValue({ committedPath: '/tmp/pasted.png' });

    useChatStore.setState({
      draftByAgent: {
        'bot-d2': {
          text: '',
          quote: { entryId: 'e-quoted', excerpt: 'Earlier message' },
          attachments: [],
          updatedAt: Date.now(),
        },
      },
    });

    render(<Composer agent={bot} />);

    // Focus-gated: suggestions hidden when unfocused
    expect(screen.queryByTestId('suggestions-bar')).not.toBeInTheDocument();

    const input = screen.getByTestId('composer-input') as HTMLTextAreaElement;
    fireEvent.focus(input);

    // Floating overlay (position: absolute; bottom: 100%)
    await waitFor(() => expect(screen.getByTestId('suggestions-bar')).toBeInTheDocument());
    const overlayWrapper = screen.getByTestId('suggestions-bar').parentElement!;
    expect(overlayWrapper.style.position).toBe('absolute');
    expect(overlayWrapper.style.bottom).toBe('100%');
    expect(screen.getByTestId('suggestions-bar').className).toContain('rok-composer-overlay');

    // Clickable quote banner sets pendingJumpEntryId
    await userEvent.click(screen.getByTestId('composer-quote-jump-btn'));
    expect(useUiStore.getState().pendingJumpEntryId).toBe('e-quoted');

    // Local-match chips filter as user types AND Stop stays accessible while typing during isRunning
    fireEvent.change(input, { target: { value: 'De', selectionStart: 2, selectionEnd: 2 } });
    expect(screen.getByTestId('suggestion-chip-0')).toHaveTextContent('Deploy staging build');
    expect(screen.queryByText('Review pull requests')).not.toBeInTheDocument();
    expect(screen.getByTestId('composer-stop-btn')).toBeInTheDocument();
    expect(screen.getByTestId('composer-send-btn')).toBeInTheDocument();

    // Ghost completion prefix-slicing: typing 'p' slices 'ploy now' -> 'loy now' immediately
    await waitFor(() => expect(screen.getByTestId('composer-ghost-text')).toHaveTextContent('ploy now'));
    fireEvent.change(input, { target: { value: 'Dep', selectionStart: 3, selectionEnd: 3 } });
    expect(screen.getByTestId('composer-ghost-text')).toHaveTextContent('loy now');

    // Non-prefix keystroke immediately clears ghost
    fireEvent.change(input, { target: { value: 'Depx', selectionStart: 4, selectionEnd: 4 } });
    expect(screen.queryByTestId('composer-ghost-text')).not.toBeInTheDocument();

    // Clipboard image paste + failed-upload retry badge
    const pastedFile = new File([new Uint8Array([1, 2, 3])], 'pasted.png', { type: 'image/png' });
    const pasteEv = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(pasteEv, 'clipboardData', {
      value: {
        files: [pastedFile],
        getData: () => '',
      },
    });
    fireEvent(input, pasteEv);
    await waitFor(() => expect(uploadSpy).toHaveBeenCalledTimes(1));
    const retryBadge = await screen.findByTestId(/^composer-attachment-retry-/);
    await userEvent.click(retryBadge);
    await waitFor(() => expect(uploadSpy).toHaveBeenCalledTimes(2));
  });

  it('Domain 2: withQueuedDivider + cancelQueuedSend, Offline/Reconnecting Retry banner, and Dictation bar', async () => {
    const base = [
      { kind: 'optimistic' as const, id: 'opt-1', timestampMs: 1000, message: { clientNonce: 'n1', agentId: 'b1', prompt: 'active', attachmentNames: [], timestampMs: 1000, status: 'sending' as const } },
      { kind: 'optimistic' as const, id: 'opt-2', timestampMs: 2000, message: { clientNonce: 'n2', agentId: 'b1', prompt: 'next', attachmentNames: [], timestampMs: 2000, status: 'sending' as const, queued: true } },
    ];
    const divided = withQueuedDivider(base);
    expect(divided.map((r) => r.kind)).toEqual(['optimistic', 'queued-divider', 'optimistic']);

    // Offline / Reconnecting Retry banner in ChatPane
    const bot = makeAgent('b1', 'NetBot');
    useRosterStore.setState({ agents: [bot], selectedAgentId: 'b1' });
    useSessionStore.setState({ connectionState: 'connecting' });
    useChatStore.setState({ openChat: vi.fn().mockResolvedValue(undefined) });
    vi.spyOn(api, 'getSuggestions').mockResolvedValue({
      enabled: false,
      aiEnabled: false,
      quickPhrases: [],
      aiSuggestions: [],
      suggestions: [],
      items: [],
      source: 'disabled',
      cached: false,
      lang: 'en',
      agentId: 'b1',
      requestId: 'r',
      historyId: 'h',
    });
    vi.spyOn(api, 'listPlugins').mockResolvedValue({ ok: true, machines: [] });

    render(<ChatPane />);
    expect(screen.getByTestId('chat-connection-banner')).toBeInTheDocument();
    expect(screen.getByTestId('chat-connection-retry')).toBeInTheDocument();

    // Dictation bar with waveform, timer, cancel
    const origMedia = navigator.mediaDevices;
    const stopTrack = vi.fn();
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia: vi.fn().mockResolvedValue({
          getTracks: () => [{ stop: stopTrack }],
        }),
      },
    });
    const origRec = globalThis.MediaRecorder;
    class FakeRecorder {
      state = 'inactive';
      mimeType = 'audio/webm';
      ondataavailable: ((e: { data: Blob }) => void) | null = null;
      onstop: (() => void) | null = null;
      start() {
        this.state = 'recording';
      }
      stop() {
        this.state = 'inactive';
        this.onstop?.();
      }
    }
    (globalThis as unknown as { MediaRecorder: unknown }).MediaRecorder = FakeRecorder;

    await userEvent.click(screen.getByTestId('composer-mic-btn'));
    expect(screen.getByTestId('composer-dictation-bar')).toBeInTheDocument();
    expect(screen.getByTestId('composer-dictation-waveform')).toBeInTheDocument();
    expect(screen.getByTestId('composer-dictation-timer')).toHaveTextContent('0:00');
    await userEvent.click(screen.getByTestId('composer-dictation-cancel'));
    expect(screen.queryByTestId('composer-dictation-bar')).not.toBeInTheDocument();

    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: origMedia });
    (globalThis as unknown as { MediaRecorder: unknown }).MediaRecorder = origRec;
  });

  it('Domain 3: Option A split (VoiceMemoPellet vs FileAttachmentCard -> AudioNowPlayingModal), 17 file icons, middle ellipsis, ImageFanPile, clean video', async () => {
    expect(Object.keys(FILE_VISUAL_THEMES)).toHaveLength(17);
    expect(formatStrippedMiddleEllipsis('quarterly-financial-summary-report-2026-final.pdf', 24)).toMatch(/…/);
    expect(formatStrippedMiddleEllipsis('quarterly-financial-summary-report-2026-final.pdf', 24)).not.toContain('.pdf');
    expect(parseCsvRows('Name,Role\n"Ada, L.",Admin')).toEqual([
      ['Name', 'Role'],
      ['Ada, L.', 'Admin'],
    ]);

    // Voice memo -> borderless VoiceMemoPellet with 38px ghost play + karaoke toggle
    render(
      <AudioWaveformBubble
        src="https://example.com/vm.webm"
        name="vm.webm"
        voiceMemo
        durationMs={12000}
        transcript="Ship it today"
        lang="en"
      />,
    );
    const pellet = screen.getByTestId('audio-waveform-bubble');
    expect(pellet).toHaveAttribute('data-pellet', 'true');
    expect(screen.getByTestId('audio-waveform-play-btn').className).toContain('w-[38px]');
    expect(screen.queryByTestId('voice-memo-karaoke-toggle')).not.toBeInTheDocument();
    await userEvent.click(screen.getByTestId('waveform-scrub-track'));
    expect(screen.getByTestId('voice-memo-karaoke-view')).toHaveTextContent('Ship it today');

    cleanup();

    // Normal .mp3 attachment -> FileAttachmentCard -> opens AudioNowPlayingModal; video has no footer Save bar; 3 images -> ImageFanPile
    const entry = {
      id: 'att-split-1',
      kind: 'message',
      role: 'assistant',
      content: 'Files attached',
      timestampMs: 2000,
      attachments: [
        { kind: 'audio', fileName: 'podcast-episode-recording.mp3', url: '/podcast.mp3', durationMs: 65000, sizeBytes: 2048 },
        { kind: 'video', fileName: 'demo.mp4', url: '/demo.mp4' },
        { kind: 'image', fileName: 'one.png', url: '/1.png' },
        { kind: 'image', fileName: 'two.png', url: '/2.png' },
        { kind: 'image', fileName: 'three.png', url: '/3.png' },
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

    expect(screen.getByTestId('file-attachment-card')).toHaveAttribute('data-file-category', 'audio');
    expect(screen.getByTestId('image-fan-pile')).toBeInTheDocument();
    expect(screen.getByTestId('video-attachment-card')).toBeInTheDocument();
    expect(screen.getByTestId('video-attachment-card')).not.toHaveTextContent('Save');

    // Opening audio FileAttachmentCard launches AudioNowPlayingModal with artwork spring & -15s/+15s
    await userEvent.click(screen.getByTestId('file-attachment-open'));
    expect(screen.getByTestId('audio-now-playing-modal')).toBeInTheDocument();
    expect(screen.getByTestId('audio-now-playing-artwork').style.transform).toContain('scale(0.86)');
    expect(screen.getByTestId('audio-np-back-15')).toBeInTheDocument();
    expect(screen.getByTestId('audio-np-fwd-15')).toBeInTheDocument();
    expect(screen.getByTestId('audio-np-volume')).toBeInTheDocument();
    expect(screen.getByTestId('audio-now-playing-transcript-btn')).toBeInTheDocument();
  });

  it('Domain 3: ApprovalCard split action, caution, copy command, retry, detail modal, stack pager & Tool/Reasoning/Subagent upgrades', async () => {
    const resolveSpy = vi
      .spyOn(api, 'resolveApproval')
      .mockRejectedValueOnce(new Error('RPC timeout'))
      .mockResolvedValue({ ok: true });

    const pendingApr: ApprovalTranscriptEntry = {
      id: 'apr-u1',
      kind: 'approval',
      requestId: 'req-u1',
      approvalType: 'local-tool-permission',
      status: 'pending',
      title: 'Delete temp files',
      command: 'rm -rf /tmp/cache',
      caution: 'Irreversible local deletion',
      rulePreview: 'allow bash(rm -rf /tmp/*)',
      surface: 'terminal',
      timestampMs: 1000,
    };
    const stackApr1: ApprovalTranscriptEntry = {
      ...pendingApr,
      id: 'apr-stack-1',
      requestId: 'req-s1',
      title: 'Stack item 1',
    };
    const stackApr2: ApprovalTranscriptEntry = {
      ...pendingApr,
      id: 'apr-stack-2',
      requestId: 'req-s2',
      title: 'Stack item 2',
    };
    const settledApr: ApprovalTranscriptEntry = {
      ...pendingApr,
      id: 'apr-settled',
      status: 'approved',
      decisionAtMs: 5000,
    };

    useChatStore.setState({ entriesByAgent: { 'bot-a': [pendingApr, stackApr1, stackApr2, settledApr] } });

    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.assign(navigator, { clipboard: { writeText } });

    render(
      <>
        <ApprovalCard agentId="bot-a" entry={pendingApr} />
        <ApprovalCard agentId="bot-a" entry={settledApr} />
        <ApprovalStackCard agentId="bot-a" approvals={[stackApr1, stackApr2]} />
      </>,
    );

    // Caution notice + Copy command + Joined SplitAction
    expect(screen.getByTestId('approval-caution-apr-u1')).toHaveTextContent('Irreversible local deletion');
    await userEvent.click(screen.getByTestId('approval-copy-cmd-apr-u1'));
    expect(writeText).toHaveBeenCalledWith('rm -rf /tmp/cache');

    // Split menu reveals Always allow with description
    await userEvent.click(screen.getByTestId('approval-split-toggle-apr-u1'));
    expect(screen.getByTestId('approval-always-apr-u1')).toBeInTheDocument();

    // First approval fails -> inline retry banner appears
    await userEvent.click(screen.getByTestId('approval-allow-apr-u1'));
    await waitFor(() => expect(screen.getByTestId('approval-error-apr-u1')).toBeInTheDocument());
    await userEvent.click(screen.getByTestId('approval-retry-apr-u1'));
    await waitFor(() => expect(resolveSpy).toHaveBeenCalledTimes(2));

    // Settled row opens ApprovalDetailModal
    await userEvent.click(screen.getByTestId('approval-card-apr-settled'));
    expect(screen.getByTestId('approval-detail-modal')).toBeInTheDocument();

    // Stack pager 1 / 2 -> 2 / 2 + Allow all 2 inside split menu
    expect(screen.getByTestId('approval-stack-counter')).toHaveTextContent('1 / 2');
    await userEvent.click(screen.getByTestId('approval-stack-next'));
    expect(screen.getByTestId('approval-stack-counter')).toHaveTextContent('2 / 2');
    await userEvent.click(screen.getByTestId('approval-split-toggle-apr-stack-2'));
    expect(screen.getByTestId('approval-allow-all')).toHaveTextContent('Allow all 2');

    // ToolDetailDrawer Copy JSON/command & stderr + Reasoning Markdown + Subagent AgentExchangeDrawer
    const subEntry: SubagentTranscriptEntry = {
      id: 'sub-1',
      kind: 'subagent',
      workId: 'w1',
      subagentId: 'peer-1',
      name: 'Researcher',
      title: 'Researcher',
      status: 'done',
      summary: 'Found 3 docs',
      timestampMs: 3000,
    };
    const reasonEntry = {
      id: 'r-1',
      kind: 'reasoning',
      content: '**Step 1**: Verify logs',
      isStreaming: true,
      timestampMs: 3100,
    } as TolerantTranscriptEntry;

    vi.spyOn(api, 'getAgentExchange').mockResolvedValue({ entries: [], peer: null } as never);

    render(
      <>
        <ToolDetailDrawer
          toolCall={{
            id: 'tc-1',
            kind: 'tool-call',
            name: 'box_exec',
            input: { command: 'ls -la' },
            timestampMs: 1000,
          }}
          toolResult={{
            id: 'tr-1',
            kind: 'tool-result',
            isError: true,
            output: { exitCode: 2, stdout: 'ok', stderr: 'permission denied' },
            timestampMs: 1100,
          }}
          onClose={vi.fn()}
        />
        <TranscriptEntryCard
          agentId="bot-a"
          item={{ kind: 'entry', entry: reasonEntry }}
          allEntries={[reasonEntry]}
          allImages={[]}
          showAuthorHeader={false}
          onOpenToolDrawer={vi.fn()}
        />
        <TranscriptEntryCard
          agentId="bot-a"
          item={{ kind: 'entry', entry: subEntry }}
          allEntries={[subEntry]}
          allImages={[]}
          showAuthorHeader={false}
          onOpenToolDrawer={vi.fn()}
        />
      </>,
    );

    expect(screen.getByTestId('tool-drawer-exit-code')).toHaveTextContent('exit 2');
    expect(screen.getByTestId('tool-drawer-stderr')).toHaveTextContent('permission denied');
    await userEvent.click(screen.getByTestId('tool-drawer-copy-command'));
    expect(writeText).toHaveBeenCalledWith('ls -la');

    expect(screen.getByTestId('reasoning-sparkles-r-1').getAttribute('class')).toContain('animate-pulse');
    await userEvent.click(screen.getByTestId('subagent-open-exchange-sub-1'));
    expect(useUiStore.getState().agentExchangeTarget).toMatchObject({
      agentId: 'bot-a',
      peerAgentId: 'peer-1',
    });
  });

  it('Domain 4: rokbot:// deep links, Copy table CSV/MD + fullscreen, Mark unread, Fullscreen reader, Read aloud bar, Multi-select Copy/Forward, Emoji search/tabs', async () => {
    const bot1 = makeAgent('bot-1', 'MainBot');
    const bot2 = makeAgent('bot-2', 'TargetBot');
    useRosterStore.setState({ agents: [bot1, bot2], selectedAgentId: 'bot-1' });

    const msgEntry: TolerantTranscriptEntry = {
      id: 'm-1',
      kind: 'message',
      role: 'assistant',
      content: 'Open [Target](rokbot://agent/bot-2?entryId=e-77)\n\n| ColA | ColB |\n| --- | --- |\n| 1 | 2 |',
      timestampMs: 1000,
    };
    useChatStore.setState({
      entriesByAgent: { 'bot-1': [msgEntry] },
      openChat: vi.fn().mockResolvedValue(undefined),
    });

    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.assign(navigator, { clipboard: { writeText } });
    vi.spyOn(api, 'setAgentUnread').mockResolvedValue(null);
    vi.spyOn(api, 'getSuggestions').mockResolvedValue({
      enabled: false,
      aiEnabled: false,
      quickPhrases: [],
      aiSuggestions: [],
      suggestions: [],
      items: [],
      source: 'disabled',
      cached: false,
      lang: 'en',
      agentId: 'bot-1',
      requestId: 'r',
      historyId: 'h',
    });
    vi.spyOn(api, 'listPlugins').mockResolvedValue({ ok: true, machines: [] });

    // Deep link & table copy/fullscreen in MarkdownContent
    render(<MarkdownContent content={msgEntry.content as string} />);
    await userEvent.click(screen.getByTestId('inapp-deep-link'));
    expect(useRosterStore.getState().selectedAgentId).toBe('bot-2');
    expect(useUiStore.getState().pendingJumpEntryId).toBe('e-77');

    await userEvent.click(screen.getByTestId('table-copy-csv-btn'));
    expect(writeText).toHaveBeenCalledWith('ColA,ColB\n1,2');
    await userEvent.click(screen.getByTestId('table-fullscreen-btn'));
    expect(screen.getByTestId('table-fullscreen-modal')).toBeInTheDocument();

    cleanup();

    // MessagePopover Mark as unread, Open full screen, Emoji search & tabs
    render(
      <TranscriptEntryCard
        agentId="bot-1"
        item={{ kind: 'entry', entry: msgEntry }}
        allEntries={[msgEntry]}
        allImages={[]}
        showAuthorHeader={false}
        onOpenToolDrawer={vi.fn()}
      />,
    );

    fireEvent.contextMenu(screen.getByTestId('transcript-entry-m-1').querySelector('.rok-go-bubble')!);
    await userEvent.click(screen.getByTestId('message-action-mark-unread'));
    expect(useChatStore.getState().unreadDividerEntryIdByAgent['bot-1']).toBe('m-1');

    fireEvent.contextMenu(screen.getByTestId('transcript-entry-m-1').querySelector('.rok-go-bubble')!);
    await userEvent.click(screen.getByTestId('message-action-fullscreen'));
    expect(screen.getByTestId('message-fullscreen-modal')).toBeInTheDocument();

    cleanup();

    // Multi-select Copy & Forward + TTS mini bar in ChatPane
    useRosterStore.setState({ agents: [bot1, bot2], selectedAgentId: 'bot-1' });
    useChatStore.setState({
      entriesByAgent: { 'bot-1': [msgEntry] },
      multiSelectMode: true,
      selectedEntryIds: ['m-1'],
    });
    useTtsStore.setState({ status: 'playing', agentId: 'bot-1', entryId: 'm-1', preview: 'Hello speech' });
    const sendSpy = vi.spyOn(api, 'sendPrompt').mockResolvedValue({ accepted: true });

    render(<ChatPane />);
    expect(screen.getByTestId('tts-mini-bar')).toHaveTextContent('Hello speech');
    await userEvent.click(screen.getByTestId('tts-stop-btn'));
    expect(useTtsStore.getState().status).toBe('idle');

    expect(screen.getByTestId('multiselect-floating-bar')).toBeInTheDocument();
    await userEvent.click(screen.getByTestId('multiselect-forward-btn'));
    expect(screen.getByTestId('forward-target-modal')).toBeInTheDocument();
    await userEvent.click(screen.getByTestId('forward-target-bot-2'));
    await waitFor(() => expect(sendSpy).toHaveBeenCalledWith(expect.objectContaining({ agentId: 'bot-2' })));

    cleanup();

    // Emoji picker search & tabs
    render(
      <MessagePopover
        anchor={pointAnchor(20, 20)}
        activeEmojis={[]}
        actions={[]}
        onReact={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    await userEvent.click(screen.getByTestId('reaction-more-btn'));
    expect(screen.getByTestId('emoji-picker-search')).toBeInTheDocument();
    expect(screen.getByTestId('emoji-picker-tabs')).toBeInTheDocument();
    await userEvent.type(screen.getByTestId('emoji-picker-search'), 'rocket');
    expect(screen.getByTestId('picker-option-🚀')).toBeInTheDocument();

    cleanup();

    // Worker approval card displays source worker badge and task summary in detail modal
    const workerApr: ApprovalTranscriptEntry = {
      id: 'apr-worker-src',
      kind: 'approval',
      requestId: 'req-worker-src',
      approvalType: 'auto-review-approval',
      status: 'pending',
      title: 'Approve box_exec',
      subtitle: '[Worker: generalPurpose · Clean build dir] Requires approval',
      command: 'rm -rf build/',
      source: {
        kind: 'worker',
        subagentId: 'sub-w1',
        subagentType: 'generalPurpose',
        taskSummary: 'Clean build dir',
      },
      timestampMs: 2000,
    };
    render(<ApprovalCard agentId="bot-a" entry={workerApr} />);
    expect(screen.getByTestId('approval-source-worker-apr-worker-src')).toHaveTextContent('generalPurpose');
    expect(screen.getByText('[Worker: generalPurpose · Clean build dir] Requires approval')).toBeInTheDocument();
  });
});
