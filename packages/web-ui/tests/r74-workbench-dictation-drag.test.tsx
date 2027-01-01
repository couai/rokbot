import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ChatPane } from '@/components/chat/ChatPane';
import { mergeDictationDraft } from '@/components/chat/Composer';
import { HiddenCallButton } from '@/components/chat/VoiceCallOverlay';
import { PluginWorkbenchHub } from '@/components/plugins/PluginWorkbenchHub';
import { clearPluginRuntimeCacheForTesting } from '@/components/plugins/PluginSlotRenderer';
import { openPluginDeepLink, parsePluginDeepLink } from '@/lib/plugin-deeplink';
import { useChatStore } from '@/stores/chat-store';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import { api, DESKTOP_BRIDGE_VERSION } from '@/transport';

const originalDesktop = typeof window !== 'undefined' ? window.rokbotDesktop : undefined;
const originalWebSocket = globalThis.WebSocket;
const originalOpenChat = useChatStore.getState().openChat;

afterEach(() => {
  cleanup();
  clearPluginRuntimeCacheForTesting();
  if (typeof window !== 'undefined') {
    window.rokbotDesktop = originalDesktop;
  }
  globalThis.WebSocket = originalWebSocket;
  useRosterStore.setState({ agents: [], selectedAgentId: null });
  useChatStore.setState({ entriesByAgent: {}, openChat: originalOpenChat });
  useUiStore.setState({
    workspaceMode: 'chat',
    activeWorkbenchTabId: null,
    mountedWorkbenchTabs: [],
    workbenchParams: {},
    voiceCallAgentId: null,
    voiceCallPhase: 'idle',
    voiceCallElapsedSec: 0,
    voiceCallMinimized: false,
    rightPanelOpen: false,
    mobileView: 'chat',
  });
  useSessionStore.setState({ appearance: 'light', lang: 'zh', authenticated: true, activeAccount: null });
  vi.restoreAllMocks();
});

describe('r74 workbench, deep-link, drag guard & streaming dictation', () => {
  it('mergeDictationDraft replaces streaming partial cleanly without duplicating base text', () => {
    expect(mergeDictationDraft('', '你好')).toBe('你好');
    expect(mergeDictationDraft('前面', '你好世界')).toBe('前面 你好世界');
    expect(mergeDictationDraft('前面 ', '你好世界')).toBe('前面 你好世界');
    expect(mergeDictationDraft('前面', '   ')).toBe('前面');
  });

  it('parsePluginDeepLink and openPluginDeepLink route plugin links into workspace workbench', () => {
    const parsed = parsePluginDeepLink('rokbot://plugins/agy-remote?c=conv-9&machine=mbp-1');
    expect(parsed).toEqual({
      pluginId: 'agy-remote',
      tabId: undefined,
      conversationId: 'conv-9',
      machineId: 'mbp-1',
      prompt: undefined,
      query: { c: 'conv-9', machine: 'mbp-1' },
    });
    openPluginDeepLink(parsed!);
    const ui = useUiStore.getState();
    expect(ui.workspaceMode).toBe('workbench');
    expect(ui.activeWorkbenchTabId).toBe('agy-remote');
    expect(ui.workbenchParams['agy-remote']).toMatchObject({
      conversationId: 'conv-9',
      machineId: 'mbp-1',
    });
  });

  it('HiddenCallButton marks itself rok-titlebar-no-drag so Electron drag does not hijack clicks', () => {
    useUiStore.setState({
      voiceCallAgentId: 'bot-1',
      voiceCallPhase: 'live',
      voiceCallElapsedSec: 12,
      voiceCallMinimized: true,
    });
    render(<HiddenCallButton />);
    const btn = screen.getByTestId('hidden-call-button');
    expect(btn.className).toContain('rok-titlebar-no-drag');
  });

  it('PluginWorkbenchHub keeps iframe mounted across tabs and syncs theme via postMessage without reloading', async () => {
    vi.spyOn(api, 'getPluginRuntime').mockResolvedValue({
      ok: true,
      themeTokens: {},
      slots: {
        'home.banner': [],
        'chat.banner': [],
        'chat.header.actions': [],
        'chat.composer.actions': [],
        'chat.message.actions': [],
        'botDetail.sections': [],
        'computer.node.card': [],
        'settings.panel': [],
        'workspace.workbench': [],
        'message.card': [],
      },
      workbenchTabs: [
        {
          id: 'agy-remote',
          pluginId: 'agy-remote',
          title: { zh: 'Antigravity 远程', en: 'Antigravity Remote' },
          icon: 'monitor',
          renderMode: 'iframe',
          uiPath: '/plugins/agy-remote/',
          keepAlive: true,
          order: 10,
        },
        {
          id: 'agy-lan-ports',
          pluginId: 'agy-remote',
          title: { zh: '本地端口预览', en: 'Local Ports' },
          icon: 'globe',
          renderMode: 'ports-grid',
          keepAlive: true,
          order: 30,
        },
      ],
      slashCommands: [],
      tools: [],
      plugins: [],
    });
    vi.spyOn(api, 'listAgyMachines').mockResolvedValue([
      { machineId: 'mbp-1', label: 'MacBook Pro', hubOnline: true, source: 'tunnel', caffeinate: { enabled: false, pid: null, since: null } },
    ]);
    const ticketSpy = vi.spyOn(api, 'issuePluginUiTicket').mockResolvedValue({
      ok: true,
      ticket: 't-123',
      uiUrl: '/plugins/agy-remote/?ticket=t-123',
    });
    vi.spyOn(api, 'getAgyLanPorts').mockResolvedValue([]);
    const origResolve = api.transport.resolvePluginUiUrl;
    api.transport.resolvePluginUiUrl = vi
      .fn()
      .mockImplementation(async (raw: string) => `https://host.rokbot.test${raw}`);

    try {
      useSessionStore.setState({
        activeAccount: {
          id: 'acc-r74',
          label: 'Test Host',
          gatewayUrl: 'https://host.rokbot.test',
          token: 'tok-r74',
          deviceId: 'dev-r74',
          pairedAt: 1,
        },
      });
      useUiStore.getState().openWorkbenchTab('agy-remote', { machineId: 'mbp-1' });
      render(<PluginWorkbenchHub />);

      await waitFor(() => {
        expect(screen.getByTitle('Antigravity 远程')).toBeInTheDocument();
      });
      const iframe = screen.getByTitle('Antigravity 远程') as HTMLIFrameElement;
      const postMessageSpy = vi.fn();
      Object.defineProperty(iframe, 'contentWindow', {
        value: { postMessage: postMessageSpy },
        configurable: true,
      });

      const initialTicketCalls = ticketSpy.mock.calls.length;
      useSessionStore.setState({ appearance: 'dark', lang: 'en' });

      expect(iframe.getAttribute('sandbox')).toContain('allow-same-origin');
      await waitFor(() => {
        expect(postMessageSpy).toHaveBeenCalledWith(
          { type: 'rokbot:theme', theme: 'dark', lang: 'en' },
          'https://host.rokbot.test',
        );
      });
      // Theme/language change must NOT reload the iframe or re-issue ticket
      expect(ticketSpy.mock.calls.length).toBe(initialTicketCalls);

      // Switching tabs hides agy-remote instead of unmounting it (keep-alive)
      fireEvent.click(screen.getByTestId('workbench-tab-agy-lan-ports'));
      expect(screen.getByTestId('workbench-pane-agy-remote').className).toContain('hidden');
      expect(screen.getByTitle('Antigravity Remote')).toBeInTheDocument();
    } finally {
      api.transport.resolvePluginUiUrl = origResolve;
    }
  });
});

describe('ChatPane header drag & minimized voice call compatibility', () => {
  const setupChatPaneMocks = () => {
    useRosterStore.setState({
      selectedAgentId: 'bot-current',
      agents: [
        { id: 'bot-current', name: 'CurrentBot', isGroup: false } as never,
        { id: 'bot-other', name: 'OtherBot', isGroup: false } as never,
      ],
    });
    useChatStore.setState({
      entriesByAgent: { 'bot-current': [], 'bot-other': [] },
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
      agentId: 'bot-current',
      requestId: 'r1',
      historyId: 'h1',
    });
    vi.spyOn(api, 'listPlugins').mockResolvedValue({ ok: true, machines: [] });
    vi.spyOn(api, 'getPluginRuntime').mockResolvedValue({
      ok: true,
      themeTokens: {},
      slots: {
        'home.banner': [],
        'chat.banner': [],
        'chat.header.actions': [],
        'chat.composer.actions': [],
        'chat.message.actions': [],
        'botDetail.sections': [],
        'computer.node.card': [],
        'settings.panel': [],
        'workspace.workbench': [],
        'message.card': [],
      },
      workbenchTabs: [],
      slashCommands: [],
      tools: [],
      plugins: [],
    });
    vi.spyOn(api, 'getVoiceOptions').mockResolvedValue({
      voices: [],
      defaults: { voiceId: '', speed: 1 },
    });
    vi.spyOn(api, 'createVoiceSession').mockResolvedValue({
      websocketUrl: 'ws://127.0.0.1/voice',
      clientSecret: 'sec',
      model: 'realtime',
      expiresAtUnixSeconds: Math.floor(Date.now() / 1000) + 60,
    });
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
  };

  const mockWindowsDesktop = () => {
    window.rokbotDesktop = {
      version: DESKTOP_BRIDGE_VERSION,
      platform: 'win32',
      bootSnapshot: {
        platform: 'win32',
        windowState: { isFullscreen: false },
      },
    } as never;
  };

  it('makes empty Windows desktop header draggable and shrink-wraps right actions container', () => {
    mockWindowsDesktop();
    setupChatPaneMocks();

    render(<ChatPane />);

    const header = screen.getByTestId('chat-header');
    expect(header.className).toContain('rok-titlebar-drag');
    expect(header.className).toContain('pointer-events-auto');
    expect(header.className).not.toContain('pointer-events-none');
    expect(header.className).toContain('pr-[148px]');

    const actions = screen.getByTestId('chat-header-actions');
    expect(actions.className).toContain('rok-titlebar-no-drag');
    expect(actions.className).toContain('justify-self-end');
    expect(actions.className).toContain('pointer-events-auto');

    const centerPillWrapper = screen.getByTestId('chat-agent-pill').parentElement!;
    expect(centerPillWrapper.className).toContain('rok-titlebar-no-drag');
  });

  it('keeps HiddenCallButton clickable inside shrink-wrapped header actions when another bot call is active', () => {
    mockWindowsDesktop();
    setupChatPaneMocks();
    useUiStore.setState({
      voiceCallAgentId: 'bot-other',
      voiceCallPhase: 'live',
      voiceCallElapsedSec: 18,
      voiceCallMinimized: true,
    });

    render(<ChatPane />);

    const actions = screen.getByTestId('chat-header-actions');
    const hiddenCallBtn = screen.getByTestId('hidden-call-button');
    expect(actions.contains(hiddenCallBtn)).toBe(true);
    expect(hiddenCallBtn.className).toContain('rok-titlebar-no-drag');
    expect(hiddenCallBtn.className).toContain('pointer-events-auto');

    fireEvent.click(hiddenCallBtn);
    expect(useRosterStore.getState().selectedAgentId).toBe('bot-other');
    expect(useUiStore.getState().voiceCallMinimized).toBe(false);
  });

  it('places minimized VoiceCallOverlay after chat header and drops no-drag on hidden center pills', () => {
    mockWindowsDesktop();
    setupChatPaneMocks();
    useUiStore.setState({
      voiceCallAgentId: 'bot-current',
      voiceCallPhase: 'live',
      voiceCallElapsedSec: 42,
      voiceCallMinimized: true,
    });

    render(<ChatPane />);

    const header = screen.getByTestId('chat-header');
    const centerPillWrapper = screen.getByTestId('chat-agent-pill').parentElement!;
    expect(centerPillWrapper).toHaveAttribute('aria-hidden', 'true');
    expect(centerPillWrapper.className).not.toContain('rok-titlebar-no-drag');

    const overlay = screen.getByTestId('voice-call-overlay');
    const island = screen.getByTestId('voice-call-island');
    expect(
      Boolean(header.compareDocumentPosition(overlay) & Node.DOCUMENT_POSITION_FOLLOWING),
    ).toBe(true);
    expect(overlay.className).not.toContain('rok-titlebar-no-drag');
    expect(island.className).toContain('rok-titlebar-no-drag');
    expect(island.className).toContain('pointer-events-auto');
  });

  it('keeps chat header pointer-events-none and non-draggable in Web mode', () => {
    window.rokbotDesktop = undefined;
    setupChatPaneMocks();

    render(<ChatPane />);

    const header = screen.getByTestId('chat-header');
    expect(header.className).toContain('pointer-events-none');
    expect(header.className).not.toContain('rok-titlebar-drag');
  });
});
