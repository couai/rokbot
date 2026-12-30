import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { VirtuosoMockContext } from 'react-virtuoso';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentSummary, TolerantTranscriptEntry } from '@rokbot/protocol';
import { ChatPane } from '@/components/chat/ChatPane';
import { AudioWaveformBubble, VoiceMemoTranscriptModal } from '@/components/chat/AudioWaveformBubble';
import { InteractiveFormCard } from '@/components/chat/InteractiveFormCard';
import { MarkdownContent } from '@/components/chat/MarkdownContent';
import { SegmentedTabs } from '@/components/common/SegmentedTabs';
import { SearchDialog } from '@/components/workspace/SearchDialog';
import { Sidebar } from '@/components/workspace/Sidebar';
import {
  COMPLETION_LRU_MAX,
  CompletionLruCache,
  Composer,
  inlineCompletionCache,
  readSuggestionsDismissedAt,
} from '@/components/chat/Composer';
import {
  TranscriptEntryCard,
  clearLinkPreviewCacheForTesting,
} from '@/components/chat/TranscriptEntryCard';
import { VoiceCallOverlay } from '@/components/chat/VoiceCallOverlay';
import { stopActiveVoiceReplay } from '@/lib/voice-replay';
import { isEntryRenderable, useChatStore } from '@/stores/chat-store';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import { api, TransportError } from '@/transport';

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

beforeEach(() => {
  localStorage.clear();
  inlineCompletionCache.clear();
  clearLinkPreviewCacheForTesting();
  stopActiveVoiceReplay();
  useSessionStore.setState({
    initialized: true,
    authenticated: true,
    hostId: 'host-test',
    lang: 'en',
    appearance: 'light',
    hostSettings: { pinnedAgentIds: [], sidebarSections: [], notifications: { isEnabled: false } },
  });
  useUiStore.setState({
    searchOpen: false,
    settingsOpen: false,
    connectorsOpen: false,
    newBotOpen: false,
    newGroupOpen: false,
    voiceCallAgentId: null,
    pendingJumpEntryId: null,
    botColorInChatEnabled: true,
    toasts: [],
  });
  useChatStore.setState({
    entriesByAgent: {},
    nextBeforeSeqByAgent: {},
    loadingInitialByAgent: {},
    loadingOlderByAgent: {},
    optimisticByAgent: {},
    draftByAgent: {},
    multiSelectMode: false,
    selectedEntryIds: [],
  });
});

afterEach(() => {
  stopActiveVoiceReplay();
  cleanup();
  vi.restoreAllMocks();
});

describe('In-Chat ChatFindBar & pendingJumpEntryId', () => {
  it('opens inline ChatFindBar via search button & Cmd/Ctrl+F, calls searchConversation, and sets pendingJumpEntryId', async () => {
    const bot = makeAgent('bot-find', 'FinderBot');
    useRosterStore.setState({ agents: [bot], selectedAgentId: 'bot-find' });
    useChatStore.setState({
      entriesByAgent: {
        'bot-find': [
          {
            id: 'e-1',
            kind: 'message',
            role: 'user',
            content: 'Deploy release checklist',
            timestampMs: 1000,
          },
          {
            id: 'e-2',
            kind: 'send-message',
            message: { content: 'Release checklist ready!' },
            timestampMs: 2000,
          } as unknown as TolerantTranscriptEntry,
        ],
      },
      openChat: vi.fn().mockResolvedValue(undefined),
    });

    const searchSpy = vi.spyOn(api, 'searchConversation').mockResolvedValue({
      ok: true,
      items: [
        { entryId: 'e-1', snippet: 'Deploy release checklist', timestampMs: 1000 },
        { entryId: 'e-2', snippet: 'Release checklist ready!', timestampMs: 2000 },
      ],
    });
    const sugSpy = vi.spyOn(api, 'getSuggestions').mockResolvedValue({
      enabled: false,
      aiEnabled: false,
      quickPhrases: [],
      aiSuggestions: [],
      suggestions: [],
      items: [],
      source: 'disabled',
      cached: false,
      lang: 'en',
      agentId: 'bot-find',
      requestId: 'r1',
      historyId: 'h1',
    });
    const plugSpy = vi.spyOn(api, 'listPlugins').mockResolvedValue({ ok: true, machines: [] });

    render(<ChatPane />);

    // Clicking search button opens inline ChatFindBar instead of global SearchDialog
    await userEvent.click(screen.getByTestId('chat-search-btn'));
    expect(useUiStore.getState().searchOpen).toBe(false);
    expect(screen.getByTestId('chat-find-bar')).toBeInTheDocument();

    const input = screen.getByTestId('chat-find-input');
    await userEvent.type(input, 'checklist');

    await waitFor(() => expect(searchSpy).toHaveBeenCalledWith('bot-find', 'checklist'));
    await waitFor(() => expect(screen.getByTestId('chat-find-count')).toHaveTextContent('1/2'));

    // Next hit steps to 2/2
    await userEvent.click(screen.getByTestId('chat-find-next'));
    expect(screen.getByTestId('chat-find-count')).toHaveTextContent('2/2');

    // Escape closes find bar
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(screen.queryByTestId('chat-find-bar')).not.toBeInTheDocument();

    // Ctrl+F re-opens ChatFindBar
    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    expect(screen.getByTestId('chat-find-bar')).toBeInTheDocument();

    searchSpy.mockRestore();
    sugSpy.mockRestore();
    plugSpy.mockRestore();
  });
});

describe('VoiceCallReceiptCard replay & VoiceCallOverlay alignment', () => {
  it('renders voice-call receipt card with 22px replay buttons, single-active-player concurrency, and 3s 404 error tooltip', async () => {
    const voiceEntry = {
      id: 'vc-1',
      kind: 'voice-call',
      callId: 'call-99',
      startedAtMs: 1700000000000,
      endedAtMs: 1700000095000,
      durationMs: 95_000,
      turns: [
        { id: 't0', speaker: 'user', text: 'Check the build status', timestampMs: 1700000010000 },
        { id: 't1', speaker: 'assistant', text: 'All green on main.', timestampMs: 1700000020000 },
      ],
      timestampMs: 1700000000000,
    } as unknown as TolerantTranscriptEntry;

    expect(isEntryRenderable(voiceEntry)).toBe(true);

    const bot = makeAgent('bot-v', 'VoiceBot');
    useRosterStore.setState({ agents: [bot] });

    const playedAudios: Array<{ pause: ReturnType<typeof vi.fn>; onended: (() => void) | null }> = [];
    const origAudio = globalThis.Audio;
    class FakeAudio {
      src: string;
      onended: (() => void) | null = null;
      onerror: (() => void) | null = null;
      pause = vi.fn();
      play = vi.fn().mockResolvedValue(undefined);
      constructor(src: string) {
        this.src = src;
        playedAudios.push(this);
      }
    }
    (globalThis as unknown as { Audio: unknown }).Audio = FakeAudio;

    vi.spyOn(api, 'createVoiceReplayStream').mockRejectedValue(new TransportError('Not Found', 404));
    const replaySpy = vi
      .spyOn(api, 'replayVoiceTurn')
      .mockResolvedValueOnce({
        ok: true,
        audioBase64: 'UklGRg==',
        mimeType: 'audio/wav',
        source: 'cache',
      })
      .mockRejectedValueOnce(new TransportError('Audio cache expired', 404));

    render(
      <TranscriptEntryCard
        agentId="bot-v"
        allEntries={[voiceEntry]}
        allImages={[]}
        showAuthorHeader={false}
        onOpenToolDrawer={() => {}}
        item={{ kind: 'entry', entry: voiceEntry }}
      />,
    );

    expect(screen.getByTestId('voice-call-receipt-vc-1')).toHaveTextContent('Voice call · 01:35');
    // Default collapsed compact pill (expanded = false initially)
    expect(screen.queryByTestId('voice-call-turns-vc-1')).not.toBeInTheDocument();
    await userEvent.click(screen.getByTestId('voice-call-toggle-vc-1'));
    expect(screen.getByTestId('voice-call-turns-vc-1')).toBeInTheDocument();

    const btn0 = screen.getByTestId('voice-replay-btn-call-99-0');
    const btn1 = screen.getByTestId('voice-replay-btn-call-99-1');
    expect(btn0.className).toContain('w-[22px]');
    expect(btn0.className).toContain('h-[22px]');

    // Play turn 0 -> transitions to playing
    await userEvent.click(btn0);
    await waitFor(() => expect(btn0).toHaveAttribute('data-state', 'playing'));
    expect(replaySpy).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId: 'bot-v',
        speaker: 'user',
        text: 'Check the build status',
        callId: 'call-99',
      }),
    );

    // Clicking turn 1 immediately stops turn 0 (single-active-player) and shows 404 error tooltip
    await userEvent.click(btn1);
    await waitFor(() => expect(btn0).toHaveAttribute('data-state', 'idle'));
    expect(playedAudios[0]?.pause).toHaveBeenCalled();
    await waitFor(() => expect(btn1).toHaveAttribute('data-state', 'error'));
    expect(screen.getByTestId('voice-replay-error-call-99-1')).toHaveTextContent('Audio cache expired');

    // Collapsing hides turns
    await userEvent.click(screen.getByTestId('voice-call-toggle-vc-1'));
    expect(screen.queryByTestId('voice-call-turns-vc-1')).not.toBeInTheDocument();

    (globalThis as unknown as { Audio: unknown }).Audio = origAudio;
  });

  it('aligns VoiceCallOverlay speed slider to 0.5-2.0 step 0.1, passes saved voice to session, and shows feedback status', async () => {
    const bot = makeAgent('bot-vc', 'CallBot', {
      voice: { voiceId: 'nova', speed: 1.3 },
    } as Partial<AgentSummary>);
    useRosterStore.setState({ agents: [bot], selectedAgentId: 'bot-vc' });
    useUiStore.setState({ voiceCallAgentId: 'bot-vc' });

    const origWs = globalThis.WebSocket;
    class FakeWs {
      static OPEN = 1;
      readyState = 1;
      onopen: (() => void) | null = null;
      onmessage: ((ev: { data: string }) => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: (() => void) | null = null;
      constructor() {
        setTimeout(() => this.onopen?.(), 0);
      }
      send() {}
      close() {
        this.readyState = 3;
      }
    }
    (globalThis as unknown as { WebSocket: unknown }).WebSocket = FakeWs;

    vi.spyOn(api, 'getVoiceOptions').mockResolvedValue({
      voices: [
        { id: 'alloy', name: 'Alloy' },
        { id: 'nova', name: 'Nova' },
      ],
      defaults: { voiceId: 'alloy', speed: 1.0 },
    });
    const sessSpy = vi.spyOn(api, 'createVoiceSession').mockResolvedValue({
      websocketUrl: 'ws://127.0.0.1/voice',
      clientSecret: 'sec',
      model: 'realtime',
      expiresAtUnixSeconds: Math.floor(Date.now() / 1000) + 60,
    });
    const prefSpy = vi
      .spyOn(api, 'updateVoicePreference')
      .mockResolvedValueOnce({ ok: true, applied: true, voice: { voiceId: 'alloy', speed: 1.3 } })
      .mockResolvedValueOnce({ ok: true, applied: false, voice: { voiceId: 'alloy', speed: 1.8 } });

    render(<VoiceCallOverlay />);

    await waitFor(() =>
      expect(sessSpy).toHaveBeenCalledWith('bot-vc', 'native-aec-v1', {
        id: 'nova',
        voiceId: 'nova',
        speed: 1.3,
      }),
    );

    await userEvent.click(screen.getByTestId('voice-call-settings-btn'));
    const slider = screen.getByTestId('voice-speed-slider') as HTMLInputElement;
    expect(slider.min).toBe('0.5');
    expect(slider.max).toBe('2.0');
    expect(slider.step).toBe('0.1');
    expect(screen.getByTestId('voice-speed-value')).toHaveTextContent('1.3×');

    // Change voice while active -> Applied from next reply
    await userEvent.click(screen.getByTestId('voice-pill-alloy'));
    await waitFor(() =>
      expect(screen.getByTestId('voice-pref-feedback')).toHaveTextContent('Applied from next reply'),
    );
    expect(prefSpy).toHaveBeenCalled();

    // Change speed when host reports applied: false -> Saved for next call
    fireEvent.change(slider, { target: { value: '1.8' } });
    await waitFor(() =>
      expect(screen.getByTestId('voice-pref-feedback')).toHaveTextContent('Saved for next call'),
    );

    (globalThis as unknown as { WebSocket: unknown }).WebSocket = origWs;
  });
});

describe('Composer inline ghost completion, suggestions strip & LRU cache', () => {
  it('enforces 60-entry LRU eviction', () => {
    const cache = new CompletionLruCache(COMPLETION_LRU_MAX);
    expect(COMPLETION_LRU_MAX).toBe(60);
    for (let i = 0; i < 65; i += 1) {
      cache.set(`k-${i}`, `v-${i}`);
    }
    expect(cache.size).toBe(60);
    expect(cache.get('k-0')).toBeUndefined();
    expect(cache.get('k-64')).toBe('v-64');
  });

  it('triggers inline ghost completion at >=2 chars, supports ArrowRight/Tab/Esc, IME guard, and bolt vs sparkle suggestion chips', async () => {
    const bot = makeAgent('bot-comp', 'CompBot');
    useRosterStore.setState({ agents: [bot] });

    const sugSpy = vi.spyOn(api, 'getSuggestions').mockResolvedValue({
      enabled: true,
      aiEnabled: true,
      quickPhrases: [{ id: 'qp1', text: 'Summarize our status' }],
      aiSuggestions: ['List top priorities'],
      frequentSuggestions: [],
      suggestions: [],
      items: [],
      source: 'model',
      cached: false,
      lang: 'en',
      agentId: 'bot-comp',
      requestId: 'r1',
      historyId: 'h1',
    });
    vi.spyOn(api, 'listPlugins').mockResolvedValue({ ok: true, machines: [] });
    const compSpy = vi.spyOn(api, 'getInlineCompletion').mockResolvedValue({
      enabled: true,
      text: 'De',
      completion: 'ploy the release now',
      source: 'model',
      cached: false,
    });

    render(<Composer agent={bot} />);

    // Focus-gated: suggestions hidden before focus, appear when composer input is focused
    expect(screen.queryByTestId('suggestions-bar')).not.toBeInTheDocument();
    const input = screen.getByTestId('composer-input') as HTMLTextAreaElement;
    fireEvent.focus(input);

    // Bolt (phrase) vs Sparkle (ai) chip distinction
    await waitFor(() => expect(screen.getByTestId('suggestion-chip-0')).toBeInTheDocument());
    expect(screen.getByTestId('suggestion-chip-0')).toHaveAttribute('data-suggestion-type', 'phrase');
    expect(screen.getByTestId('suggestion-icon-bolt')).toBeInTheDocument();
    expect(screen.getByTestId('suggestion-chip-1')).toHaveAttribute('data-suggestion-type', 'ai');
    expect(screen.getByTestId('suggestion-icon-sparkle')).toBeInTheDocument();

    // Dismiss persists timestamp per (hostId, agentId)
    await userEvent.click(screen.getByTestId('suggestions-dismiss-btn'));
    expect(readSuggestionsDismissedAt('host-test', 'bot-comp')).toBeGreaterThan(0);

    // Inline ghost completion triggers at 2 chars
    fireEvent.change(input, { target: { value: 'De', selectionStart: 2, selectionEnd: 2 } });

    await waitFor(() => expect(screen.getByTestId('composer-ghost-text')).toBeInTheDocument(), {
      timeout: 2000,
    });
    expect(screen.getByTestId('composer-ghost-text')).toHaveTextContent('ploy the release now');
    expect(screen.getByTestId('composer-ghost-tab-hint')).toHaveTextContent('Tab');
    expect(compSpy).toHaveBeenCalledTimes(1);

    // Escape dismisses ghost
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(screen.queryByTestId('composer-ghost-text')).not.toBeInTheDocument();

    // Typing again hits LRU cache (no extra network call for exact cached text after re-entry)
    fireEvent.change(input, { target: { value: 'D', selectionStart: 1, selectionEnd: 1 } });
    fireEvent.change(input, { target: { value: 'De', selectionStart: 2, selectionEnd: 2 } });
    await waitFor(() => expect(screen.getByTestId('composer-ghost-text')).toBeInTheDocument());
    expect(compSpy).toHaveBeenCalledTimes(1);

    // ArrowRight at end accepts ghost completion
    fireEvent.keyDown(input, { key: 'ArrowRight' });
    expect(input.value).toBe('Deploy the release now');

    sugSpy.mockRestore();
  });

  it('fills draft on single click with Undo + active highlight, and sends on double-click', async () => {
    const bot = makeAgent('bot-direct-chip', 'DirectChipBot');
    useRosterStore.setState({ agents: [bot] });

    const sugSpy = vi.spyOn(api, 'getSuggestions').mockResolvedValue({
      enabled: true,
      aiEnabled: true,
      quickPhrases: [{ id: 'qp1', text: 'Summarize our status' }],
      aiSuggestions: ['List top priorities'],
      frequentSuggestions: [],
      suggestions: [],
      items: [],
      source: 'model',
      cached: false,
      lang: 'en',
      agentId: 'bot-direct-chip',
      requestId: 'r-direct',
      historyId: 'h-direct',
    });
    const listPluginsSpy = vi.spyOn(api, 'listPlugins').mockResolvedValue({ ok: true, machines: [] });
    const feedbackSpy = vi.spyOn(api, 'sendSuggestionFeedback').mockResolvedValue(undefined);
    const sendPromptSpy = vi.spyOn(api, 'sendPrompt').mockResolvedValue({ ok: true, runId: 'run-1' } as never);

    try {
      render(<Composer agent={bot} />);
      const input = screen.getByTestId('composer-input') as HTMLTextAreaElement;
      fireEvent.focus(input);

      await waitFor(() => expect(screen.getByTestId('suggestion-chip-0')).toBeInTheDocument());
      expect(screen.getByTestId('suggestion-chip-1')).toBeInTheDocument();

      // AI suggestion: single click fills draft without auto-sending, highlights chip, and reveals Undo
      fireEvent.click(screen.getByTestId('suggestion-chip-1'));
      expect(sendPromptSpy).not.toHaveBeenCalled();
      expect(input.value).toBe('List top priorities');
      expect(screen.getByTestId('suggestion-chip-1')).toHaveAttribute('data-suggestion-filled', 'true');
      expect(screen.getByTestId('suggestions-undo-btn')).toBeInTheDocument();
      expect(feedbackSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          agentId: 'bot-direct-chip',
          action: 'tap',
          text: 'List top priorities',
        }),
      );

      // Clicking Undo restores previous draft
      fireEvent.click(screen.getByTestId('suggestions-undo-btn'));
      expect(input.value).toBe('');
      expect(screen.queryByTestId('suggestions-undo-btn')).not.toBeInTheDocument();

      // Quick phrase: single click sends directly immediately
      fireEvent.click(screen.getByTestId('suggestion-chip-0'));
      await waitFor(() =>
        expect(sendPromptSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            agentId: 'bot-direct-chip',
            prompt: 'Summarize our status',
          }),
        ),
      );
      expect(input.value).toBe('');

      // Re-focus and verify AI suggestion double-click sends directly
      fireEvent.focus(input);
      await waitFor(() => expect(screen.getByTestId('suggestion-chip-1')).toBeInTheDocument());
      fireEvent.doubleClick(screen.getByTestId('suggestion-chip-1'));
      await waitFor(() =>
        expect(sendPromptSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            agentId: 'bot-direct-chip',
            prompt: 'List top priorities',
          }),
        ),
      );
      expect(input.value).toBe('');
    } finally {
      sugSpy.mockRestore();
      listPluginsSpy.mockRestore();
      feedbackSpy.mockRestore();
      sendPromptSpy.mockRestore();
    }
  });

  it('renders optimistic user bubble matching confirmed geometry without opacity-60 flicker and keeps bottom clearance steady', async () => {
    const bot = makeAgent('bot-seamless', 'SeamlessBot');
    useRosterStore.setState({ agents: [bot], selectedAgentId: 'bot-seamless' });
    useChatStore.setState({
      entriesByAgent: {
        'bot-seamless': [
          {
            id: 'e-prev',
            kind: 'message',
            role: 'assistant',
            content: 'Ready',
            timestampMs: 1000,
          },
        ],
      },
      draftByAgent: {
        'bot-seamless': { text: '', attachments: [], updatedAt: Date.now() },
      },
    });

    const sugSpy = vi.spyOn(api, 'getSuggestions').mockResolvedValue({
      enabled: true,
      aiEnabled: true,
      quickPhrases: [{ id: 'qp1', text: 'Next step' }],
      aiSuggestions: [],
      frequentSuggestions: [],
      suggestions: [],
      items: [],
      source: 'model',
      cached: false,
      lang: 'en',
      agentId: 'bot-seamless',
      requestId: 'r-seamless',
      historyId: 'h-seamless',
    });
    const listPluginsSpy = vi.spyOn(api, 'listPlugins').mockResolvedValue({ ok: true, machines: [] });
    const sendPromptSpy = vi.spyOn(api, 'sendPrompt').mockResolvedValue({ ok: true, runId: 'run-s1' } as never);

    try {
      render(
        <VirtuosoMockContext.Provider value={{ viewportHeight: 800, itemHeight: 80 }}>
          <ChatPane />
        </VirtuosoMockContext.Provider>,
      );
      const clearance = await screen.findByTestId('transcript-bottom-clearance');
      expect(clearance.className).toContain('h-[52px]');

      const input = screen.getByTestId('composer-input') as HTMLTextAreaElement;
      fireEvent.focus(input);
      await waitFor(() => expect(screen.getByTestId('suggestions-bar')).toBeInTheDocument());

      // Toggle composerSuggestionsVisible -> clearance class stays h-[52px]
      expect(screen.getByTestId('transcript-bottom-clearance').className).toContain('h-[52px]');

      // Send message and inspect optimistic bubble styling
      useChatStore.getState().setDraftText('bot-seamless', 'Hello seamless');
      await useChatStore.getState().sendMessage('bot-seamless');
      const optRow = await screen.findByText('Hello seamless');
      const optBubble = optRow.closest('.rounded-\\[18px\\]');
      expect(optBubble).not.toBeNull();
      expect(optBubble!.className).toContain('px-3.5');
      expect(optBubble!.className).toContain('py-2');
      expect(optBubble!.className).not.toContain('opacity-60');
      expect(screen.getByTestId('transcript-bottom-clearance').className).toContain('h-[52px]');
    } finally {
      sugSpy.mockRestore();
      listPluginsSpy.mockRestore();
      sendPromptSpy.mockRestore();
    }
  });
});

describe('MessagePopover Edit / Regenerate / Branch / Delete confirm / LinkPreview / Group Hues', () => {
  it('wires Edit, Branch, Delete confirmation, Link Preview card, and per-author group color hues', async () => {
    const m1 = makeAgent('m1', 'Code Assistant', { avatarColor: 'green' });
    useRosterStore.setState({ agents: [m1] });

    const userEntry = {
      id: 'u-edit-1',
      kind: 'message',
      role: 'user',
      content: 'Check this out:\nhttps://rokbot.dev/docs',
      timestampMs: 1000,
    } as TolerantTranscriptEntry;

    const botEntry = {
      id: 'a-regen-1',
      kind: 'message',
      role: 'assistant',
      content: 'Reviewed the docs cleanly.',
      author: { id: 'm1', name: 'Code Assistant' },
      timestampMs: 2000,
    } as unknown as TolerantTranscriptEntry;

    useChatStore.setState({ entriesByAgent: { 'grp-1': [userEntry, botEntry] } });

    const lpSpy = vi.spyOn(api, 'getLinkPreview').mockResolvedValue({
      ok: true,
      cached: false,
      preview: {
        url: 'https://rokbot.dev/docs',
        canonicalUrl: 'https://rokbot.dev/docs',
        title: 'RokBot Documentation',
        description: 'Official guides and API reference',
        siteName: 'RokBot Docs',
        hostname: 'rokbot.dev',
        imageDataUrl: null,
        faviconDataUrl: null,
        fetchedAt: Date.now(),
      },
    });
    const editSpy = vi.spyOn(api, 'editMessage').mockResolvedValue({
      ok: true,
      agentId: 'grp-1',
      entry: { ...userEntry, content: 'Updated prompt' },
      rerun: true,
      branchedIds: ['a-regen-1'],
    });
    const regenSpy = vi.spyOn(api, 'regenerateMessage').mockResolvedValue({
      ok: true,
      accepted: true,
      agentId: 'grp-1',
      branchedIds: ['a-regen-1'],
    });
    const branchSpy = vi.spyOn(api, 'branchConversation').mockResolvedValue({
      ok: true,
      agent: makeAgent('grp-branch', 'Group (Branch)'),
      transcript: [],
      branchedFrom: { agentId: 'grp-1', entryId: 'a-regen-1' },
    });
    const delSpy = vi.spyOn(api, 'deleteMessages').mockResolvedValue({
      ok: true,
      agentId: 'grp-1',
      deletedIds: ['u-edit-1'],
      remainingCount: 1,
    });

    render(
      <>
        <TranscriptEntryCard
          agentId="grp-1"
          isGroup
          allEntries={[userEntry, botEntry]}
          allImages={[]}
          showAuthorHeader={false}
          onOpenToolDrawer={() => {}}
          item={{ kind: 'entry', entry: userEntry }}
        />
        <TranscriptEntryCard
          agentId="grp-1"
          isGroup
          allEntries={[userEntry, botEntry]}
          allImages={[]}
          showAuthorHeader
          onOpenToolDrawer={() => {}}
          item={{ kind: 'entry', entry: botEntry }}
        />
      </>,
    );

    // Link preview card unfurls and renders
    await waitFor(() => expect(screen.getByTestId('link-preview-card')).toBeInTheDocument());
    expect(screen.getByTestId('link-preview-card')).toHaveTextContent('RokBot Documentation');
    expect(lpSpy).toHaveBeenCalledWith('https://rokbot.dev/docs');

    // Group author name uses per-author green hue (#36B36C -> rgb(54, 179, 108))
    const speakerName = screen.getByTestId('group-speaker-name');
    expect(speakerName.style.color).toBe('rgb(54, 179, 108)');

    // Open user message popover -> Edit flow
    fireEvent.contextMenu(screen.getByTestId('transcript-entry-u-edit-1').querySelector('.rok-go-bubble')!);
    await userEvent.click(screen.getByTestId('message-action-edit'));
    const editInput = screen.getByTestId('edit-message-input-u-edit-1');
    await userEvent.clear(editInput);
    await userEvent.type(editInput, 'Updated prompt');
    await userEvent.click(screen.getByTestId('edit-message-save-rerun-u-edit-1'));
    await waitFor(() =>
      expect(editSpy).toHaveBeenCalledWith('grp-1', 'u-edit-1', 'Updated prompt', true),
    );

    // Delete requires explicit confirmation dialog before calling deleteMessages
    fireEvent.contextMenu(screen.getByTestId('transcript-entry-u-edit-1').querySelector('.rok-go-bubble')!);
    await userEvent.click(screen.getByTestId('message-action-delete'));
    expect(delSpy).not.toHaveBeenCalled();
    expect(screen.getByTestId('confirm-delete-entry-u-edit-1')).toBeInTheDocument();
    await userEvent.click(screen.getByTestId('confirm-delete-entry-btn-u-edit-1'));
    await waitFor(() => expect(delSpy).toHaveBeenCalledWith('grp-1', ['u-edit-1']));

    // Open assistant message popover -> Regenerate & Branch
    fireEvent.contextMenu(screen.getByTestId('transcript-entry-a-regen-1').querySelector('.rok-go-bubble')!);
    await userEvent.click(screen.getByTestId('message-action-regenerate'));
    await waitFor(() => expect(regenSpy).toHaveBeenCalledWith('grp-1', 'a-regen-1'));

    fireEvent.contextMenu(screen.getByTestId('transcript-entry-a-regen-1').querySelector('.rok-go-bubble')!);
    await userEvent.click(screen.getByTestId('message-action-branch'));
    await waitFor(() => expect(branchSpy).toHaveBeenCalledWith('grp-1', 'a-regen-1', undefined));
  });
});

describe('Wave 21B 1:1 Desktop Shell, Sidebar, Cmd-K Search, Floating Chat Header & Composer + Menu', () => {
  it('renders 1:1 Sidebar drop zone, Cmd-K palette, floating glass ChatPane header, and compact + menu', async () => {
    const pinnedBot = makeAgent('bot-pin', 'ikun 总管');
    const rowBot = makeAgent('bot-row', '赚米', {
      hasUnread: true,
      lastMessagePreview: '进度报告：已全部完成',
    });
    useSessionStore.setState({
      lang: 'zh',
      hostSettings: { pinnedAgentIds: ['bot-pin'], sidebarSections: [], notifications: { isEnabled: false } },
    });
    useRosterStore.setState({
      agents: [pinnedBot, rowBot],
      selectedAgentId: 'bot-row',
      listArrangement: 'lastMessage',
      collapsedSections: { pending: false, running: false, unread: false, read: false, custom: {} },
    });
    useChatStore.setState({
      entriesByAgent: { 'bot-row': [] },
      openChat: vi.fn().mockResolvedValue(undefined),
    });
    useUiStore.setState({ searchOpen: true });

    vi.spyOn(api, 'getSuggestions').mockResolvedValue({
      enabled: false,
      aiEnabled: false,
      quickPhrases: [],
      aiSuggestions: [],
      frequentSuggestions: [],
      suggestions: [],
      items: [],
      source: 'disabled',
      cached: false,
      lang: 'zh',
      agentId: 'bot-row',
      requestId: 'r1',
      historyId: 'h1',
    });
    vi.spyOn(api, 'listPlugins').mockResolvedValue({ ok: true, machines: [] });
    vi.spyOn(api, 'searchAgents').mockResolvedValue({ items: [] });

    render(
      <>
        <Sidebar />
        <ChatPane />
        <SearchDialog />
      </>,
    );

    // Sidebar 1:1: empty pending group hidden + pinned grid without label + unread dot without timestamp
    expect(screen.queryByTestId('sidebar-group-pending')).not.toBeInTheDocument();
    expect(screen.queryByTestId('sidebar-section-toggle-pinned')).not.toBeInTheDocument();
    expect(screen.getByTestId('sidebar-unread-dot-bot-row')).toBeInTheDocument();

    // Floating glass ChatPane header pill + right toggle
    const header = screen.getByTestId('chat-agent-pill').closest('header');
    expect(header?.className).toContain('absolute');
    expect(screen.getByTestId('chat-detail-toggle-btn')).toBeInTheDocument();

    // Cmd-K Search palette with exact placeholder
    expect(screen.getByTestId('search-dialog-input')).toHaveAttribute(
      'placeholder',
      '搜索 Bot、文件和操作',
    );
    expect(screen.getByTestId('search-bot-hit-bot-row')).toBeInTheDocument();

    // Composer compact + menu items
    await userEvent.click(screen.getByTestId('composer-attach-btn'));
    expect(screen.getByTestId('composer-attach-file-btn')).toHaveTextContent('选择文件');
    expect(screen.getByTestId('composer-attach-media-btn')).toHaveTextContent('照片或视频');
    expect(screen.getByTestId('composer-teach-task-btn')).toHaveTextContent('教它做一项任务');
    await userEvent.click(screen.getByTestId('composer-teach-task-btn'));
    expect(screen.getByTestId('teach-recorder-panel')).toBeInTheDocument();
  });
});

describe('Round 15 Web & Desktop Composer Cleanup, Header Phone, Phone-Call Modal & Rich Renderers', () => {
  it('removes composer-voice-wave-btn and puts circular Phone button in ChatPane header while hiding center pill during active call', async () => {
    const bot = makeAgent('bot-r15', 'PhoneBot');
    const grp = makeAgent('grp-r15', 'TeamGrp', { isGroup: true, memberIds: ['bot-r15'] });
    useSessionStore.setState({ lang: 'zh' });
    useRosterStore.setState({ agents: [bot, grp], selectedAgentId: 'bot-r15' });
    useChatStore.setState({
      entriesByAgent: { 'bot-r15': [], 'grp-r15': [] },
      openChat: vi.fn().mockResolvedValue(undefined),
    });

    vi.spyOn(api, 'getSuggestions').mockResolvedValue({
      enabled: false,
      aiEnabled: false,
      quickPhrases: [],
      aiSuggestions: [],
      frequentSuggestions: [],
      suggestions: [],
      items: [],
      source: 'disabled',
      cached: false,
      lang: 'zh',
      agentId: 'bot-r15',
      requestId: 'r1',
      historyId: 'h1',
    });
    vi.spyOn(api, 'listPlugins').mockResolvedValue({ ok: true, machines: [] });
    vi.spyOn(api, 'getVoiceOptions').mockResolvedValue({ voices: [], defaults: { voiceId: '', speed: 1 } });
    vi.spyOn(api, 'createVoiceSession').mockResolvedValue({
      websocketUrl: 'ws://127.0.0.1/voice',
      clientSecret: 'sec',
      model: 'realtime',
      expiresAtUnixSeconds: Math.floor(Date.now() / 1000) + 60,
    });

    const origWs = globalThis.WebSocket;
    class FakeWs {
      static OPEN = 1;
      readyState = 1;
      onopen: (() => void) | null = null;
      constructor() {
        setTimeout(() => this.onopen?.(), 0);
      }
      send() {}
      close() {}
    }
    (globalThis as unknown as { WebSocket: unknown }).WebSocket = FakeWs;

    render(<ChatPane />);

    // Composer keeps ONLY mic button on right when empty & idle
    expect(screen.getByTestId('composer-mic-btn')).toBeInTheDocument();
    expect(screen.queryByTestId('composer-voice-wave-btn')).not.toBeInTheDocument();

    // Header has circular Phone button next to detail toggle
    const phoneBtn = screen.getByTestId('chat-header-phone-btn');
    expect(phoneBtn).toBeInTheDocument();
    expect(screen.getByTestId('chat-agent-pill').parentElement).not.toHaveAttribute('aria-hidden', 'true');

    // Clicking header Phone button opens Phone-Call Popup Modal & hides center floating pill
    await userEvent.click(phoneBtn);
    expect(useUiStore.getState().voiceCallAgentId).toBe('bot-r15');
    expect(screen.getByTestId('voice-call-popup-modal')).toBeInTheDocument();
    expect(screen.getByTestId('voice-call-speaker-btn')).toBeInTheDocument();
    expect(screen.getByTestId('chat-agent-pill').parentElement).toHaveAttribute('aria-hidden', 'true');

    // Minimize to Floating Call Island at top-[10px], then expand back to Phone Modal
    await userEvent.click(screen.getByTestId('voice-call-minimize-btn'));
    expect(screen.getByTestId('voice-call-island')).toBeInTheDocument();
    expect(screen.queryByTestId('voice-call-popup-modal')).not.toBeInTheDocument();
    expect(screen.getByTestId('voice-call-overlay').className).toContain('top-[10px]');

    await userEvent.click(screen.getByTestId('voice-call-expand-btn'));
    expect(screen.getByTestId('voice-call-popup-modal')).toBeInTheDocument();

    // Group bots omit header Phone button
    useUiStore.setState({ voiceCallAgentId: null });
    useRosterStore.setState({ selectedAgentId: 'grp-r15' });
    await waitFor(() => expect(screen.queryByTestId('chat-header-phone-btn')).not.toBeInTheDocument());

    (globalThis as unknown as { WebSocket: unknown }).WebSocket = origWs;
  });

  it('suppresses MarkdownContent thinking blocks while preserving fenced code, task checkboxes, blockquotes, math, tables, and code copy feedback', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.assign(navigator, { clipboard: { writeText } });

    const md = [
      '<think>Analyzing dependencies step by step</think>',
      '',
      '```xml',
      '<think>keep inside fence</think>',
      '```',
      '',
      '> Key takeaway note',
      '',
      '- [x] Completed task',
      '- [ ] Pending task',
      '',
      '$$E = mc^2$$',
      '',
      '| Name | Value |',
      '| --- | --- |',
      '| Latency | 12ms |',
      '',
      '```ts',
      'const ok = true;',
      '```',
    ].join('\n');

    render(<MarkdownContent content={md} />);

    // Thinking blocks are completely suppressed from visible chat bubbles
    expect(screen.queryByTestId('markdown-thinking-accordion')).not.toBeInTheDocument();
    expect(screen.queryByText('Analyzing dependencies step by step')).not.toBeInTheDocument();
    // Fenced code examples containing <think> are preserved
    expect(screen.getByText('<think>keep inside fence</think>')).toBeInTheDocument();

    // Task checkboxes
    const checkboxes = screen.getAllByTestId('markdown-task-checkbox');
    expect(checkboxes).toHaveLength(2);
    expect(checkboxes[0]).toHaveAttribute('aria-checked', 'true');
    expect(checkboxes[1]).toHaveAttribute('aria-checked', 'false');

    // Table, math & code block copy feedback
    expect(screen.getByTestId('markdown-table-card')).toBeInTheDocument();
    const codeBlocks = screen.getAllByTestId('markdown-code-block');
    expect(codeBlocks).toHaveLength(2);
    const copyButtons = screen.getAllByTestId('markdown-code-copy-btn');
    await userEvent.click(copyButtons[1]!);
    expect(writeText).toHaveBeenCalledWith('const ok = true;');
    await waitFor(() =>
      expect(screen.getAllByTestId('markdown-code-copy-btn')[1]).toHaveTextContent('Copied'),
    );
  });

  it('renders AudioWaveformBubble with scrubbable bars, 1x/1.5x/2x speed toggle, and tabular-nums timer', async () => {
    render(
      <AudioWaveformBubble
        src="https://example.com/voice-memo.mp3"
        name="voice-memo.mp3"
        onDownload={vi.fn()}
      />,
    );

    expect(screen.getByTestId('audio-waveform-bubble')).toBeInTheDocument();
    expect(screen.getByTestId('waveform-scrub-track')).toBeInTheDocument();
    expect(screen.getByTestId('audio-waveform-timer')).toHaveClass('tabular-nums');

    const speedBtn = screen.getByTestId('audio-waveform-speed-btn');
    expect(speedBtn).toHaveTextContent('1×');
    await userEvent.click(speedBtn);
    expect(speedBtn).toHaveTextContent('1.5×');
    await userEvent.click(speedBtn);
    expect(speedBtn).toHaveTextContent('2×');
    await userEvent.click(speedBtn);
    expect(speedBtn).toHaveTextContent('1×');
  });

  it('renders InteractiveFormCard with A/B/C badges, RokBotSwitch, slider, validation, and SegmentedTabs', async () => {
    const submitSpy = vi.spyOn(api, 'submitUserForm').mockResolvedValue({ ok: true } as never);
    const onTabChange = vi.fn();

    const choiceEntry = {
      id: 'form-choice-1',
      seq: 1,
      timestampMs: 1000,
      kind: 'form' as const,
      requestId: 'req-c1',
      formType: 'widget' as const,
      prompt: 'Pick one',
      fields: [],
      options: [{ label: 'Alpha' }, { label: 'Beta' }, { label: 'Gamma' }],
      status: 'pending' as const,
      resolved: false,
    };

    const formEntry = {
      id: 'form-fields-1',
      seq: 2,
      timestampMs: 2000,
      kind: 'form' as const,
      requestId: 'req-f1',
      formType: 'user-form' as const,
      title: 'Deploy Config',
      fields: [
        { id: 'env', label: 'Environment', type: 'text' as const, required: true },
        { id: 'auto', label: 'Auto Rollback', type: 'boolean' as const, defaultValue: false },
        { id: 'replicas', label: 'Replicas', type: 'number' as const, min: 1, max: 10, defaultValue: 3 },
      ],
      status: 'pending' as const,
      resolved: false,
    };

    useChatStore.setState({ entriesByAgent: { 'bot-form': [choiceEntry, formEntry] } });

    render(
      <>
        <SegmentedTabs
          testId="r15-tabs"
          value="chat"
          onChange={onTabChange}
          items={[
            { id: 'chat', label: 'Chat' },
            { id: 'files', label: 'Files', badge: 3 },
          ]}
        />
        <InteractiveFormCard agentId="bot-form" entry={choiceEntry} />
        <InteractiveFormCard agentId="bot-form" entry={formEntry} />
      </>,
    );

    // SegmentedTabs indicator + tab switching
    expect(screen.getByTestId('r15-tabs-indicator')).toBeInTheDocument();
    await userEvent.click(screen.getByTestId('r15-tabs-tab-files'));
    expect(onTabChange).toHaveBeenCalledWith('files');

    // A/B/C rounded badges on choice cards
    expect(screen.getByTestId('choice-badge-0')).toHaveTextContent('A');
    expect(screen.getByTestId('choice-badge-1')).toHaveTextContent('B');
    expect(screen.getByTestId('choice-badge-2')).toHaveTextContent('C');
    expect(screen.getByRole('button', { name: 'Alpha' })).toBeInTheDocument();

    // RokBotSwitch boolean toggle + required validation + submit
    await userEvent.click(screen.getByTestId('form-switch-auto'));
    expect(screen.getByTestId('form-switch-auto')).toHaveAttribute('aria-checked', 'true');

    const submitBtn = screen.getByRole('button', { name: 'Submit' });
    await userEvent.click(submitBtn);
    expect(screen.getByTestId('form-validation-error-form-fields-1')).toBeInTheDocument();
    expect(submitSpy).not.toHaveBeenCalled();

    const envInput = screen.getByTestId('form-card-form-fields-1').querySelector('input[type="text"]')!;
    await userEvent.type(envInput, 'production');
    await userEvent.click(submitBtn);
    await waitFor(() =>
      expect(submitSpy).toHaveBeenCalledWith('bot-form', 'form-fields-1', {
        env: 'production',
        auto: true,
        replicas: 3,
      }),
    );
  });

  it('opens VoiceMemoTranscriptModal on waveform tap (not drag) and covers all 4 modal states', async () => {
    const onOpenTranscript = vi.fn();
    const { rerender } = render(
      <AudioWaveformBubble
        src="https://example.com/memo.m4a"
        name="memo.m4a"
        durationMs={4200}
        peaks={[0.2, 0.7, 0.9, 0.4]}
        voiceMemo
        onOpenTranscript={onOpenTranscript}
        lang="en"
      />,
    );

    expect(screen.getByTestId('audio-waveform-timer')).toHaveTextContent('0:04');
    const track = screen.getByTestId('waveform-scrub-track');

    // Horizontal scrubbing drag (>= 6px) must NOT trigger transcript modal
    fireEvent(track, new MouseEvent('pointerdown', { bubbles: true, clientX: 10, clientY: 10 }));
    fireEvent(track, new MouseEvent('pointermove', { bubbles: true, clientX: 40, clientY: 10 }));
    fireEvent(track, new MouseEvent('pointerup', { bubbles: true, clientX: 40, clientY: 10 }));
    fireEvent.click(track);
    expect(onOpenTranscript).not.toHaveBeenCalled();

    // Clean click without drag opens transcript modal
    fireEvent.click(track);
    expect(onOpenTranscript).toHaveBeenCalledTimes(1);

    // VoiceMemoTranscriptModal 4 states: loading / ready + Copy / failed + Retry / gone
    const onRetry = vi.fn();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.assign(navigator, { clipboard: { writeText } });

    rerender(
      <VoiceMemoTranscriptModal
        open
        onClose={vi.fn()}
        state="loading"
        lang="en"
      />,
    );
    expect(screen.getByTestId('voice-memo-transcript-loading')).toBeInTheDocument();

    rerender(
      <VoiceMemoTranscriptModal
        open
        onClose={vi.fn()}
        state="ready"
        transcript="**Hello** voice memo"
        lang="en"
      />,
    );
    expect(screen.getByTestId('voice-memo-transcript-ready')).toHaveTextContent('Hello voice memo');
    await userEvent.click(screen.getByTestId('voice-memo-transcript-copy'));
    expect(writeText).toHaveBeenCalledWith('**Hello** voice memo');

    rerender(
      <VoiceMemoTranscriptModal
        open
        onClose={vi.fn()}
        state="failed"
        error="Network timeout"
        onRetry={onRetry}
        lang="en"
      />,
    );
    expect(screen.getByTestId('voice-memo-transcript-failed')).toHaveTextContent('Network timeout');
    await userEvent.click(screen.getByTestId('voice-memo-transcript-retry'));
    expect(onRetry).toHaveBeenCalledTimes(1);

    rerender(
      <VoiceMemoTranscriptModal
        open
        onClose={vi.fn()}
        state="gone"
        lang="en"
      />,
    );
    expect(screen.getByTestId('voice-memo-transcript-gone')).toBeInTheDocument();

    // TranscriptEntryCard with voice_memo + preloaded attachment transcript expands inline card (no modal)
    rerender(
      <TranscriptEntryCard
        agentId="bot-1"
        item={{
          kind: 'entry',
          entry: {
            id: 'vm-entry-1',
            kind: 'message',
            role: 'user',
            content: '',
            timestampMs: 1000,
            voice_memo: true,
            attachments: [
              {
                kind: 'audio',
                fileName: 'memo.webm',
                url: 'https://example.com/memo.webm',
                durationMs: 3000,
                peaks: [0.3, 0.8, 0.5],
                transcript: 'Ship the release',
              },
            ],
          },
        }}
        allEntries={[]}
        allImages={[]}
        showAuthorHeader={false}
        onOpenToolDrawer={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByTestId('waveform-scrub-track'));
    await waitFor(() => expect(screen.getByTestId('voice-memo-inline-ready')).toBeInTheDocument());
    expect(screen.getByTestId('voice-memo-karaoke-view')).toHaveTextContent('Ship the release');
    expect(screen.queryByTestId('voice-memo-transcript-modal')).not.toBeInTheDocument();
  });
});
