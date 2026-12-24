import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { mergeDictationDraft } from '@/components/chat/Composer';
import { HiddenCallButton } from '@/components/chat/VoiceCallOverlay';
import { PluginWorkbenchHub } from '@/components/plugins/PluginWorkbenchHub';
import { clearPluginRuntimeCacheForTesting } from '@/components/plugins/PluginSlotRenderer';
import { openPluginDeepLink, parsePluginDeepLink } from '@/lib/plugin-deeplink';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import { api } from '@/transport';

afterEach(() => {
  cleanup();
  clearPluginRuntimeCacheForTesting();
  useUiStore.setState({
    workspaceMode: 'chat',
    activeWorkbenchTabId: null,
    mountedWorkbenchTabs: [],
    workbenchParams: {},
    voiceCallAgentId: null,
    voiceCallPhase: 'idle',
    voiceCallElapsedSec: 0,
    voiceCallMinimized: false,
  });
  useSessionStore.setState({ appearance: 'light', lang: 'zh', authenticated: true });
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

      await waitFor(() => {
        expect(postMessageSpy).toHaveBeenCalledWith(
          { type: 'rokbot:theme', theme: 'dark', lang: 'en' },
          '*',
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
