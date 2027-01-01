import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentSummary, TolerantTranscriptEntry } from '@rokbot/protocol';
import { ChatPane } from '@/components/chat/ChatPane';
import {
  COMPLETION_DEBOUNCE_MS,
  COMPLETION_MIN_CHARS,
  Composer,
  inlineCompletionCache,
} from '@/components/chat/Composer';
import { clampLightboxPan, LightboxModal } from '@/components/chat/LightboxModal';
import { MarkdownContent } from '@/components/chat/MarkdownContent';
import { TranscriptList } from '@/components/chat/TranscriptList';
import { parseInlineRichSegments } from '@/lib/i18n';
import { VoiceCallOverlay } from '@/components/chat/VoiceCallOverlay';
import { CloudComputerModal } from '@/components/computer/CloudComputerModal';
import { useChatStore } from '@/stores/chat-store';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import { api } from '@/transport';

if (typeof window !== 'undefined' && typeof window.PointerEvent === 'undefined') {
  class PolyfillPointerEvent extends MouseEvent {
    readonly pointerId: number;
    readonly pointerType: string;
    constructor(type: string, params: PointerEventInit = {}) {
      super(type, params);
      this.pointerId = params.pointerId ?? 1;
      this.pointerType = params.pointerType ?? 'mouse';
    }
  }
  (window as unknown as { PointerEvent: typeof PointerEvent }).PointerEvent =
    PolyfillPointerEvent as unknown as typeof PointerEvent;
}

const scrollToIndexSpy = vi.fn();
let latestVirtuosoProps: {
  atBottomStateChange?: (bottom: boolean) => void;
  scrollerRef?: (el: HTMLElement | Window | null) => void;
} = {};

vi.mock('react-virtuoso', () => ({
  Virtuoso: React.forwardRef(
    (
      props: {
        data?: unknown[];
        firstItemIndex?: number;
        itemContent?: (index: number, item: unknown) => React.ReactNode;
        className?: string;
        atBottomStateChange?: (bottom: boolean) => void;
        scrollerRef?: (el: HTMLElement | Window | null) => void;
      },
      ref: React.Ref<{ scrollToIndex: typeof scrollToIndexSpy }>,
    ) => {
      latestVirtuosoProps = {
        atBottomStateChange: props.atBottomStateChange,
        scrollerRef: props.scrollerRef,
      };
      React.useImperativeHandle(ref, () => ({
        scrollToIndex: scrollToIndexSpy,
      }));
      const base = props.firstItemIndex ?? 0;
      return (
        <div
          data-testid="mock-virtuoso"
          ref={(el) => {
            props.scrollerRef?.(el);
          }}
          className={props.className}
        >
          {(props.data ?? []).map((item, idx) => (
            <React.Fragment key={idx}>{props.itemContent?.(base + idx, item)}</React.Fragment>
          ))}
        </div>
      );
    },
  ),
}));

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

describe('Milestone M3c — Deep R3 UX Alignment', () => {
  beforeEach(() => {
    localStorage.clear();
    inlineCompletionCache.clear();
    scrollToIndexSpy.mockClear();
    latestVirtuosoProps = {};
    vi.restoreAllMocks();

    useSessionStore.setState({
      initialized: true,
      authenticated: true,
      hostId: 'host-m3c',
      lang: 'en',
      appearance: 'light',
      connectionState: 'open',
      hostSettings: { pinnedAgentIds: [], sidebarSections: [], notifications: { isEnabled: false } },
      modelSummary: {
        ok: true,
        revision: '1',
        defaultRoute: { profileId: 'prof-1', effort: 'default', fallbacks: [] },
        botRoutes: {},
        profiles: [
          {
            id: 'prof-1',
            name: 'GPT-5.4',
            providerId: 'openai-oauth',
            providerName: 'OpenAI',
            model: 'gpt-5.4',
            authType: 'oauth',
            efforts: ['default', 'low', 'medium', 'high'],
            contextWindowTokens: 200000,
          },
        ],
        canEditDefaultRoute: true,
      },
    });
    useRosterStore.setState({ agents: [], selectedAgentId: null });
    useUiStore.setState({
      toasts: [],
      pendingJumpEntryId: null,
      settingsOpen: false,
      connectorsOpen: false,
      searchOpen: false,
      newBotOpen: false,
      newGroupOpen: false,
      voiceCallAgentId: null,
      voiceCallMinimized: false,
      lightbox: null,
      computerModal: null,
      composerSuggestionsVisible: false,
      suggestionsEnabled: true,
      runningChipsEnabled: true,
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
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('1. Scroll physics: manual scroll-up shows Jump to latest / new arrivals pill, user send scrolls smoothly to bottom, sticky date & unread dividers render', async () => {
    const bot = makeAgent('bot-scroll', 'ScrollBot');
    useRosterStore.setState({ agents: [bot], selectedAgentId: 'bot-scroll' });
    const msg1: TolerantTranscriptEntry = {
      id: 'e-1',
      seq: 1,
      kind: 'message',
      role: 'user',
      content: 'Earlier question',
      timestampMs: 1_700_000_000_000,
    };
    const msg2: TolerantTranscriptEntry = {
      id: 'e-2',
      seq: 2,
      kind: 'message',
      role: 'assistant',
      content: 'Earlier reply',
      timestampMs: 1_700_000_001_000,
    };
    useChatStore.setState({
      entriesByAgent: { 'bot-scroll': [msg1, msg2] },
      unreadDividerEntryIdByAgent: { 'bot-scroll': 'e-2' },
    });

    render(
      <TranscriptList
        agentId="bot-scroll"
        isGroup={false}
        onOpenToolDrawer={vi.fn()}
      />,
    );

    // Date divider & pill unread divider
    const dateDivider = screen.getByTestId('chat-date-divider');
    expect(dateDivider.className).toContain('pointer-events-none');
    expect(dateDivider.textContent?.trim().length).toBeGreaterThan(0);
    expect(screen.getByTestId('chat-unread-divider')).toHaveTextContent('NEW');

    // Small upward scroll (< 340px) pauses auto-follow without showing Jump pill prematurely
    const scroller = screen.getByTestId('mock-virtuoso');
    Object.defineProperty(scroller, 'scrollHeight', { value: 1200, configurable: true });
    Object.defineProperty(scroller, 'clientHeight', { value: 500, configurable: true });
    const scrollTopSpy = vi.fn(() => 580); // distFromBottom = 120 < 340
    let mockScrollTop = 580;
    Object.defineProperty(scroller, 'scrollTop', {
      get: () => mockScrollTop,
      set: (v: number) => {
        mockScrollTop = v;
        scrollTopSpy();
      },
      configurable: true,
    });

    fireEvent.wheel(scroller, { deltaY: -40 });
    fireEvent.scroll(scroller);
    expect(screen.queryByTestId('chat-jump-to-bottom')).not.toBeInTheDocument();

    // Further upward scroll (>= 340px) shows Jump pill
    mockScrollTop = 200; // distFromBottom = 500 >= 340
    fireEvent.wheel(scroller, { deltaY: -80 });
    fireEvent.scroll(scroller);

    // "Jump to latest" pill appears with clear label
    const jumpBtn = await screen.findByTestId('chat-jump-to-bottom');
    expect(screen.getByTestId('chat-jump-latest-label')).toHaveTextContent('Jump to latest');

    // New arrival while scrolled up switches pill to "1 new message"
    const msg3: TolerantTranscriptEntry = {
      id: 'e-3',
      seq: 3,
      kind: 'message',
      role: 'assistant',
      content: 'Fresh arrival',
      timestampMs: 1_700_000_005_000,
    };
    act(() => {
      useChatStore.setState({
        entriesByAgent: { 'bot-scroll': [msg1, msg2, msg3] },
      });
    });

    await waitFor(() =>
      expect(screen.getByTestId('chat-new-arrivals-label')).toHaveTextContent('1 new message'),
    );

    // Clicking Jump pill pins back to bottom and hides pill
    await userEvent.click(jumpBtn);
    expect(mockScrollTop).toBe(700);
    expect(screen.queryByTestId('chat-jump-to-bottom')).not.toBeInTheDocument();

    // Scroll up again and send a message -> pins back to bottom & hides Jump pill
    mockScrollTop = 200;
    fireEvent.wheel(scroller, { deltaY: -80 });
    fireEvent.scroll(scroller);
    await screen.findByTestId('chat-jump-to-bottom');
    act(() => {
      useChatStore.setState((s) => ({
        userSentSeqByAgent: { ...s.userSentSeqByAgent, 'bot-scroll': 1 },
        optimisticByAgent: {
          ...s.optimisticByAgent,
          'bot-scroll': [
            {
              clientNonce: 'n-smooth-1',
              agentId: 'bot-scroll',
              prompt: 'New message',
              attachmentNames: [],
              timestampMs: Date.now(),
              status: 'sending',
            },
          ],
        },
      }));
    });

    await waitFor(() => expect(mockScrollTop).toBe(700));
    expect(screen.queryByTestId('chat-jump-to-bottom')).not.toBeInTheDocument();
  });

  it('2. Composer: 350ms ghost completion debounce, 2+ char minimum, prefix slicing, and IME composition guard (isComposing / keyCode 229)', async () => {
    expect(COMPLETION_DEBOUNCE_MS).toBe(350);
    expect(COMPLETION_MIN_CHARS).toBe(2);

    const bot = makeAgent('bot-ime', 'ImeBot');
    useRosterStore.setState({ agents: [bot], selectedAgentId: 'bot-ime' });

    vi.spyOn(api, 'getSuggestions').mockResolvedValue({
      enabled: true,
      aiEnabled: false,
      quickPhrases: [],
      aiSuggestions: [],
      frequentSuggestions: [],
      suggestions: [],
      items: [],
      source: 'empty',
      cached: false,
      lang: 'en',
      agentId: 'bot-ime',
      requestId: 'r-ime',
      historyId: 'h-ime',
    });
    vi.spyOn(api, 'listPlugins').mockResolvedValue({ ok: true, machines: [] });
    const compSpy = vi.spyOn(api, 'getInlineCompletion').mockResolvedValue({
      enabled: true,
      text: 'He',
      completion: 'llo world',
      source: 'model',
      cached: false,
    });
    const sendSpy = vi.spyOn(api, 'sendPrompt').mockResolvedValue({ ok: true } as never);

    vi.useFakeTimers();
    render(<Composer agent={bot} />);
    const input = screen.getByTestId('composer-input') as HTMLTextAreaElement;

    // 1 char -> never requests completion
    fireEvent.change(input, { target: { value: 'H', selectionStart: 1, selectionEnd: 1 } });
    await act(async () => {
      vi.advanceTimersByTime(400);
    });
    expect(compSpy).not.toHaveBeenCalled();

    // 2 chars -> waits full 350ms debounce before firing
    fireEvent.change(input, { target: { value: 'He', selectionStart: 2, selectionEnd: 2 } });
    await act(async () => {
      vi.advanceTimersByTime(280);
    });
    expect(compSpy).not.toHaveBeenCalled();

    await act(async () => {
      vi.advanceTimersByTime(80);
    });
    expect(compSpy).toHaveBeenCalledTimes(1);
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.getByTestId('composer-ghost-text')).toHaveTextContent('llo world');

    // Prefix slicing on typing 'l'
    fireEvent.change(input, { target: { value: 'Hel', selectionStart: 3, selectionEnd: 3 } });
    expect(screen.getByTestId('composer-ghost-text')).toHaveTextContent('lo world');

    // IME composition guard: keyCode 229 & compositionStart prevent Enter send
    fireEvent.compositionStart(input);
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(sendSpy).not.toHaveBeenCalled();

    fireEvent.compositionEnd(input);
    fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 });
    expect(sendSpy).not.toHaveBeenCalled();

    // Shift+Enter inserts newline rather than sending
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: true });
    expect(sendSpy).not.toHaveBeenCalled();
  });

  it('3. ChatPane + QuickModelSwitcher spring-damped popovers & Escape dismissal', async () => {
    const bot = makeAgent('bot-spring', 'SpringBot');
    useRosterStore.setState({ agents: [bot], selectedAgentId: 'bot-spring' });
    useChatStore.setState({
      entriesByAgent: { 'bot-spring': [] },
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
      lang: 'en',
      agentId: 'bot-spring',
      requestId: 'r-sp',
      historyId: 'h-sp',
    });
    vi.spyOn(api, 'listPlugins').mockResolvedValue({ ok: true, machines: [] });

    render(<ChatPane />);

    // Composer stays clean (model switcher only lives in Bot Detail Settings)
    expect(screen.queryByTestId('quick-model-switcher')).not.toBeInTheDocument();

    // ChatPane more menu uses rok-pop-spring, stays open on mouseLeave, and closes on Escape
    await userEvent.click(screen.getByTestId('chat-more-btn'));
    const moreMenu = screen.getByTestId('chat-more-menu');
    expect(moreMenu.className).toContain('rok-pop-spring');
    fireEvent.mouseLeave(moreMenu);
    expect(screen.getByTestId('chat-more-menu')).toBeInTheDocument();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByTestId('chat-more-menu')).not.toBeInTheDocument();
  });

  it('4. MarkdownContent: sticky code header with copy checkmark, table scroll wrapper, KaTeX, Mermaid arrows, and rokbot:// + cnv-* + unsafe link handling', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.assign(navigator, { clipboard: { writeText } });

    const canvasEvents: string[] = [];
    const onCanvas = (ev: Event) => {
      canvasEvents.push((ev as CustomEvent<{ canvasId: string }>).detail.canvasId);
    };
    window.addEventListener('rokbot:open-canvas', onCanvas);

    const md = [
      'Inline math $x^2 + y^2 = z^2$',
      '',
      '```ts:utils.ts',
      'export const add = (a: number, b: number) => a + b;',
      '```',
      '',
      '```mermaid',
      'graph TD',
      'A[Start] --> B[Finish]',
      '```',
      '',
      '| Col 1 | Col 2 | Col 3 |',
      '| --- | --- | --- |',
      '| Alpha | Beta | Gamma |',
      '',
      '[Canvas URI](canvas://cnv-alpha99)',
      '[Bare Canvas](cnv-beta77)',
      '[Unsafe](javascript:alert(1))',
    ].join('\n');

    render(<MarkdownContent content={md} />);

    // Sticky code header
    const codeOverlay = screen.getByTestId('ui-code-block-copy-overlay');
    expect(codeOverlay.className).toContain('rok-code-header');
    expect(screen.getByTestId('code-block-lang-badge')).toHaveTextContent('utils.ts');
    await userEvent.click(screen.getByTestId('markdown-code-copy-btn'));
    expect(writeText).toHaveBeenCalledWith('export const add = (a: number, b: number) => a + b;');
    await waitFor(() =>
      expect(screen.getByTestId('markdown-code-copy-btn')).toHaveAttribute('data-copied', 'true'),
    );

    // Table scroll wrapper
    const tableCard = screen.getByTestId('markdown-table-card');
    expect(tableCard.querySelector('.rok-table-wrap')).not.toBeNull();

    // Mermaid flowchart SVG has arrowheads (<polygon>)
    const mermaidEl = screen.getByTestId('markdown-mermaid-diagram');
    expect(mermaidEl.querySelector('polygon')).not.toBeNull();

    // canvas:// and bare cnv-* links open canvas without navigating away
    const deepLinks = screen.getAllByTestId('inapp-deep-link');
    expect(deepLinks).toHaveLength(2);
    await userEvent.click(deepLinks[0]!);
    await userEvent.click(deepLinks[1]!);
    expect(canvasEvents).toEqual(['cnv-alpha99', 'cnv-beta77']);

    // javascript: link is rendered safely as non-clickable span
    expect(screen.getByTestId('markdown-unsafe-link')).toHaveTextContent('Unsafe');
    expect(screen.getByTestId('markdown-unsafe-link').tagName).toBe('SPAN');

    window.removeEventListener('rokbot:open-canvas', onCanvas);
  });

  it('5. LightboxModal: edge-clamped pan, wheel zoom, keyboard nav, and drag-down dismiss with backdrop dim', async () => {
    // Centered when smaller than viewport; zero gap when zoomed
    expect(clampLightboxPan(100, -100, 1.5, 400, 300, 1000, 800)).toEqual({ x: 0, y: 0 });
    expect(clampLightboxPan(999, -999, 2.5, 600, 400, 1000, 800)).toEqual({ x: 250, y: -100 });

    useUiStore.getState().openLightbox(
      [
        { id: 'img-1', name: 'one.png', src: 'data:image/png;base64,iVBORw0KGgo=' },
        { id: 'img-2', name: 'two.png', src: 'data:image/png;base64,iVBORw0KGgo=' },
      ],
      0,
    );

    render(<LightboxModal />);
    expect(screen.getByTestId('lightbox-header')).toHaveTextContent('one.png (1/2)');

    // ArrowRight navigates to 2/2
    fireEvent.keyDown(window, { key: 'ArrowRight' });
    expect(screen.getByTestId('lightbox-header')).toHaveTextContent('two.png (2/2)');

    // Wheel zoom in & out
    const viewport = screen.getByTestId('lightbox-viewport');
    fireEvent.wheel(viewport, { deltaY: -300, ctrlKey: true });
    expect(screen.getByTestId('lightbox-header')).not.toHaveTextContent('100%');
    fireEvent.keyDown(window, { key: '0' });
    expect(screen.getByTestId('lightbox-header')).toHaveTextContent('100%');

    // Drag-down dismiss dims dedicated backdrop and closes past threshold
    fireEvent.pointerDown(viewport, { pointerId: 1, button: 0, clientX: 200, clientY: 100 });
    fireEvent.pointerMove(viewport, { pointerId: 1, clientX: 200, clientY: 170 });
    const backdrop = screen.getByTestId('lightbox-backdrop');
    expect(Number(backdrop.style.opacity)).toBeLessThan(1);

    fireEvent.pointerUp(viewport, { pointerId: 1, clientX: 200, clientY: 260 });
    expect(useUiStore.getState().lightbox).toBeNull();
  });

  it('6. VoiceCallOverlay & CloudComputerModal: barge-in on reply, waveform state, VNC hold-frame shimmer, latency pill & Enter quick key', async () => {
    const bot = makeAgent('bot-av', 'AudioVncBot');
    useRosterStore.setState({ agents: [bot], selectedAgentId: 'bot-av' });
    useUiStore.setState({ voiceCallAgentId: 'bot-av' });

    const sentFrames: string[] = [];
    const origWs = globalThis.WebSocket;
    let fakeWsInstance: {
      onmessage: ((ev: { data: string }) => void) | null;
      onopen: (() => void) | null;
    } | null = null;
    class FakeWs {
      static OPEN = 1;
      readyState = 1;
      onopen: (() => void) | null = null;
      onmessage: ((ev: { data: string }) => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: (() => void) | null = null;
      constructor() {
        fakeWsInstance = this;
        setTimeout(() => this.onopen?.(), 0);
      }
      send(data: string) {
        sentFrames.push(data);
      }
      close() {}
    }
    (globalThis as unknown as { WebSocket: unknown }).WebSocket = FakeWs;
    vi.spyOn(api, 'getVoiceOptions').mockResolvedValue({ voices: [], defaults: { voiceId: '', speed: 1 } });
    vi.spyOn(api, 'createVoiceSession').mockResolvedValue({
      websocketUrl: 'ws://127.0.0.1/voice',
      clientSecret: 'sec',
      model: 'realtime',
      expiresAtUnixSeconds: Math.floor(Date.now() / 1000) + 60,
    });

    const { unmount } = render(<VoiceCallOverlay />);
    await waitFor(() => expect(screen.getByTestId('voice-call-level-bar')).toBeInTheDocument());

    // Simulate agent speaking transcript delta -> waveform shows agent-speaking
    act(() => {
      fakeWsInstance?.onmessage?.({
        data: JSON.stringify({ type: 'response.output_item.added', item: { id: 'item-1' } }),
      });
      fakeWsInstance?.onmessage?.({
        data: JSON.stringify({ type: 'response.audio_transcript.delta', delta: 'Working on it' }),
      });
    });
    expect(screen.getByTestId('voice-call-level-bar')).toHaveAttribute('data-activity', 'agent-speaking');
    expect(screen.getByTestId('voice-call-hero')).toHaveAttribute('data-compact', 'true');
    expect(screen.getByTestId('voice-call-transcript-panel')).toHaveTextContent('Working on it');
    expect(screen.getByTestId('voice-call-rolling-caption')).toHaveTextContent('Working on it');

    // Typing a live reply during agent speech triggers barge-in (response.cancel)
    await userEvent.type(screen.getByTestId('voice-call-send-input'), 'Wait, stop');
    await userEvent.click(screen.getByTestId('voice-call-send-btn'));
    expect(sentFrames.some((f) => f.includes('response.cancel'))).toBe(true);

    unmount();
    (globalThis as unknown as { WebSocket: unknown }).WebSocket = origWs;

    // CloudComputerModal: hold-frame shimmer + latency pill + Enter quick key
    vi.spyOn(api, 'getForeverBoxStatus').mockResolvedValue({
      agentId: 'bot-av',
      state: 'running',
      vncUrl: '/vnc/desktop/vnc.html?ticket=t-m3c',
    });
    const origResolve = api.transport.resolveVncUrl;
    api.transport.resolveVncUrl = vi.fn(async (p: string) => `http://127.0.0.1:18990${p}`);

    try {
      useUiStore.getState().openComputerModal('bot-av', { initialInteractive: true });
      render(<CloudComputerModal />);

      const iframe = (await screen.findByTestId('novnc-iframe')) as HTMLIFrameElement;
      const postMessageMock = vi.fn();
      Object.defineProperty(iframe, 'contentWindow', {
        value: { postMessage: postMessageMock },
        configurable: true,
      });

      // Connected + latencyMs reports crisp latency pill
      act(() => {
        window.dispatchEvent(
          new MessageEvent('message', {
            source: iframe.contentWindow,
            data: { rokbotVnc: 1, phase: 'connected', connected: true, latencyMs: 18 },
          }),
        );
      });
      expect(screen.getByTestId('computer-latency-pill')).toHaveTextContent('18ms');

      // Reconnecting shows hold-frame shimmer sweep
      act(() => {
        window.dispatchEvent(
          new MessageEvent('message', {
            source: iframe.contentWindow,
            data: {
              rokbotVnc: 1,
              phase: 'reconnecting',
              holdFrame: 'data:image/png;base64,iVBORw0KGgo=',
            },
          }),
        );
      });
      expect(screen.getByTestId('computer-hold-frame-shimmer')).toBeInTheDocument();

      // Quick keys toolbar includes Enter
      await userEvent.click(screen.getByTestId('computer-quick-keys-toggle-btn'));
      expect(screen.getByTestId('computer-keys-popover').className).toContain('rok-pop-spring');
      await userEvent.click(screen.getByTestId('computer-key-enter'));
      expect(postMessageMock).toHaveBeenCalledWith(
        expect.objectContaining({ rokbotVncCmd: 'sendKey', key: 'Enter' }),
        'http://127.0.0.1:18990',
      );
    } finally {
      api.transport.resolveVncUrl = origResolve;
    }
  });

  it('7. parseInlineRichSegments preserves bold/code/italic inline formatting and closes truncated markers cleanly', () => {
    expect(parseInlineRichSegments('- **杭州** `3~6°C` *小雨* [详情](https://example.com)')).toEqual([
      { kind: 'bold', text: '杭州' },
      { kind: 'text', text: ' ' },
      { kind: 'code', text: '3~6°C' },
      { kind: 'text', text: ' ' },
      { kind: 'italic', text: '小雨' },
      { kind: 'text', text: ' 详情' },
    ]);
    expect(parseInlineRichSegments('**杭州今天阴有雨')).toEqual([
      { kind: 'bold', text: '杭州今天阴有雨' },
    ]);
  });
});
