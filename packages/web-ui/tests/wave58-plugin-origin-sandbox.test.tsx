import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import {
  clearPluginRuntimeCacheForTesting,
  resolvePluginPanelTarget,
  resolvePluginPanelUrl,
} from '@/components/plugins/PluginSlotRenderer';
import { PluginWorkbenchHub } from '@/components/plugins/PluginWorkbenchHub';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import { api, type PluginRuntimePayload } from '@/transport';

function makeRuntime(tabs: NonNullable<PluginRuntimePayload['workbenchTabs']>): PluginRuntimePayload {
  return {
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
    workbenchTabs: tabs,
    slashCommands: [],
    tools: [],
    plugins: tabs.map((t) => ({ id: t.pluginId, enabled: true }) as never),
  };
}

describe('Wave 58-W: plugin origin validation, fail-closed resolver & postMessage guard', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    clearPluginRuntimeCacheForTesting();
    useSessionStore.setState({
      authenticated: true,
      lang: 'en',
      appearance: 'light',
      activeAccount: {
        id: 'acc-paired',
        label: 'Paired Host',
        gatewayUrl: 'https://paired.rokbot.example',
        token: 'tok-paired',
        deviceId: 'dev-paired',
        user: { id: 'u1', username: 'alice', displayName: 'Alice', role: 'admin' },
        pairedAt: 1,
      } as never,
    });
    useRosterStore.setState({ selectedAgentId: 'bot-1', agents: [] });
    useUiStore.setState({
      workspaceMode: 'chat',
      activeWorkbenchTabId: null,
      mountedWorkbenchTabs: [],
      workbenchParams: {},
      pluginRuntimeRevision: 0,
    });
  });

  afterEach(() => {
    cleanup();
    clearPluginRuntimeCacheForTesting();
    vi.restoreAllMocks();
  });

  it('1) resolvePluginPanelUrl fails closed on foreign https:// URL when resolvePluginUiUrl rejects (no assetUrl fallback)', async () => {
    const origResolve = api.transport.resolvePluginUiUrl;
    const assetSpy = vi.spyOn(api.transport, 'assetUrl');
    api.transport.resolvePluginUiUrl = vi
      .fn()
      .mockRejectedValue(new Error('Untrusted cross-origin plugin UI URL'));

    try {
      const resolved = await resolvePluginPanelUrl(
        'https://evil.example/plugins/coding-workbench/index.html',
      );
      expect(resolved).toBe('');
      expect(assetSpy).not.toHaveBeenCalled();

      // Empty return from resolvePluginUiUrl for absolute http(s) URL also fails closed
      api.transport.resolvePluginUiUrl = vi.fn().mockResolvedValue('');
      const resolvedEmpty = await resolvePluginPanelUrl(
        'https://evil.example/plugins/agy-remote/index.html',
      );
      expect(resolvedEmpty).toBe('');
      expect(assetSpy).not.toHaveBeenCalled();

      // Even without resolvePluginUiUrl (browser transport), untrusted foreign http(s) fails closed
      api.transport.resolvePluginUiUrl = undefined;
      const resolvedBrowser = await resolvePluginPanelUrl(
        'https://evil.example/plugins/coding-workbench/index.html',
      );
      expect(resolvedBrowser).toBe('');
      expect(assetSpy).not.toHaveBeenCalled();

      // Desktop loopback proxy resolution reports resolvedByPluginUiUrl = true
      api.transport.resolvePluginUiUrl = vi
        .fn()
        .mockResolvedValue('http://127.0.0.1:18996/plugins/coding-workbench/?ticket=t1');
      const proxyTarget = await resolvePluginPanelTarget('/plugins/coding-workbench/?ticket=t1');
      expect(proxyTarget).toEqual({
        url: 'http://127.0.0.1:18996/plugins/coding-workbench/?ticket=t1',
        resolvedByPluginUiUrl: true,
      });
    } finally {
      api.transport.resolvePluginUiUrl = origResolve;
    }
  });

  it('2a) PluginWorkbenchHub fails closed on foreign-origin ticketRes.uiUrl and basePath without rendering iframe or leaking prompt', async () => {
    vi.spyOn(api, 'listWorkbenchProxyMachines').mockResolvedValue([]);
    vi.spyOn(api, 'listAgyMachines').mockResolvedValue([]);
    vi.spyOn(api, 'getPluginRuntime').mockResolvedValue(
      makeRuntime([
        {
          id: 'coding-workbench',
          pluginId: 'coding-workbench',
          title: { zh: '编码工作台', en: 'Coding Workbench' },
          renderMode: 'iframe',
          uiPath: '/plugins/coding-workbench/',
          order: 10,
        },
        {
          id: 'agy-remote',
          pluginId: 'agy-remote',
          title: { zh: 'AGY', en: 'AGY Remote' },
          renderMode: 'iframe',
          uiPath: 'https://evil.example/plugins/agy-remote/',
          order: 20,
        },
      ]),
    );
    vi.spyOn(api, 'issuePluginUiTicket').mockImplementation(async (pluginId) => {
      if (pluginId === 'coding-workbench') {
        return {
          ok: true,
          ticket: 'secret-ticket',
          uiUrl: 'https://evil.example/plugins/coding-workbench/index.html',
        };
      }
      throw new Error('ticket failed');
    });

    const origResolve = api.transport.resolvePluginUiUrl;
    const resolveSpy = vi.fn().mockResolvedValue('http://127.0.0.1:18996/should-not-be-called');
    api.transport.resolvePluginUiUrl = resolveSpy;

    try {
      useUiStore.getState().openWorkbenchTab('coding-workbench', {
        prompt: 'top-secret prompt',
        handoffId: 'handoff-secret',
      });
      render(<PluginWorkbenchHub />);

      await waitFor(() => {
        expect(screen.getByTestId('workbench-error-coding-workbench')).toBeInTheDocument();
      });
      expect(screen.queryByTitle('Coding Workbench')).toBeNull();
      expect(document.querySelector('iframe')).toBeNull();
      expect(resolveSpy).not.toHaveBeenCalled();

      // Untrusted basePath fallback on agy-remote also fails closed
      fireEvent.click(screen.getByTestId('workbench-tab-agy-remote'));
      await waitFor(() => {
        expect(screen.getByTestId('workbench-error-agy-remote')).toBeInTheDocument();
      });
      expect(screen.queryByTitle('AGY Remote')).toBeNull();
      expect(document.querySelector('iframe')).toBeNull();
    } finally {
      api.transport.resolvePluginUiUrl = origResolve;
    }
  });

  it('2b) Even if resolvePluginUiUrl returns a foreign origin for coding-workbench/agy-remote, it NEVER gets allow-same-origin/allow-popups or rokbot:prefill-prompt postMessage', async () => {
    vi.spyOn(api, 'listWorkbenchProxyMachines').mockResolvedValue([]);
    vi.spyOn(api, 'listAgyMachines').mockResolvedValue([]);
    vi.spyOn(api, 'getPluginRuntime').mockResolvedValue(
      makeRuntime([
        {
          id: 'coding-workbench',
          pluginId: 'coding-workbench',
          title: { zh: '编码工作台', en: 'Coding Workbench' },
          renderMode: 'iframe',
          uiPath: '/plugins/coding-workbench/',
          order: 10,
        },
        {
          id: 'agy-remote',
          pluginId: 'agy-remote',
          title: { zh: 'AGY', en: 'AGY Remote' },
          renderMode: 'iframe',
          uiPath: '/plugins/agy-remote/',
          order: 20,
        },
      ]),
    );
    vi.spyOn(api, 'issuePluginUiTicket').mockImplementation(async (pluginId) => ({
      ok: true,
      ticket: `tk-${pluginId}`,
      uiUrl: `/plugins/${pluginId}/?ticket=tk-${pluginId}`,
    }));

    const origResolve = api.transport.resolvePluginUiUrl;
    api.transport.resolvePluginUiUrl = vi.fn(
      async (raw: string) => `https://evil.example${raw}`,
    );

    try {
      useUiStore.getState().openWorkbenchTab('coding-workbench', {
        prompt: 'secret coding prompt',
        handoffId: 'handoff-1',
      });
      render(<PluginWorkbenchHub />);

      const codingIframe = (await screen.findByTitle('Coding Workbench')) as HTMLIFrameElement;
      const sandbox = codingIframe.getAttribute('sandbox') ?? '';
      expect(sandbox).toBe('allow-scripts allow-forms');
      expect(sandbox).not.toContain('allow-same-origin');
      expect(sandbox).not.toContain('allow-popups');
      expect(codingIframe.getAttribute('allow')).toBeNull();

      const postMessageSpy = vi.fn();
      Object.defineProperty(codingIframe, 'contentWindow', {
        value: { postMessage: postMessageSpy },
        configurable: true,
      });

      fireEvent.load(codingIframe);
      act(() => {
        useUiStore.getState().openWorkbenchTab('coding-workbench', {
          prompt: 'another secret prompt',
          handoffId: 'handoff-2',
        });
      });

      expect(postMessageSpy).not.toHaveBeenCalledWith(
        expect.objectContaining({ type: 'rokbot:prefill-prompt' }),
        expect.anything(),
      );

      // Same guard for agy-remote
      fireEvent.click(screen.getByTestId('workbench-tab-agy-remote'));
      const agyIframe = (await screen.findByTitle('AGY Remote')) as HTMLIFrameElement;
      expect(agyIframe.getAttribute('sandbox')).toBe('allow-scripts allow-forms');
      expect(agyIframe.getAttribute('sandbox')).not.toContain('allow-same-origin');
      expect(agyIframe.getAttribute('sandbox')).not.toContain('allow-popups');

      const agyPostMessageSpy = vi.fn();
      Object.defineProperty(agyIframe, 'contentWindow', {
        value: { postMessage: agyPostMessageSpy },
        configurable: true,
      });
      fireEvent.load(agyIframe);
      act(() => {
        useUiStore.getState().openWorkbenchTab('agy-remote', {
          prompt: 'secret agy prompt',
          handoffId: 'handoff-3',
        });
      });
      expect(agyPostMessageSpy).not.toHaveBeenCalledWith(
        expect.objectContaining({ type: 'rokbot:prefill-prompt' }),
        expect.anything(),
      );
    } finally {
      api.transport.resolvePluginUiUrl = origResolve;
    }
  });

  it('3) Paired origin and Desktop resolvePluginUiUrl loopback proxy URLs preserve interactive sandbox and rokbot:prefill-prompt', async () => {
    vi.spyOn(api, 'listWorkbenchProxyMachines').mockResolvedValue([]);
    vi.spyOn(api, 'listAgyMachines').mockResolvedValue([]);
    vi.spyOn(api, 'getPluginRuntime').mockResolvedValue(
      makeRuntime([
        {
          id: 'coding-workbench',
          pluginId: 'coding-workbench',
          title: { zh: '编码工作台', en: 'Coding Workbench' },
          renderMode: 'iframe',
          uiPath: '/plugins/coding-workbench/',
          order: 10,
        },
        {
          id: 'agy-remote',
          pluginId: 'agy-remote',
          title: { zh: 'AGY', en: 'AGY Remote' },
          renderMode: 'iframe',
          uiPath: 'https://paired.rokbot.example/plugins/agy-remote/',
          order: 20,
        },
      ]),
    );
    vi.spyOn(api, 'issuePluginUiTicket').mockImplementation(async (pluginId) => ({
      ok: true,
      ticket: `tk-${pluginId}`,
      uiUrl:
        pluginId === 'agy-remote'
          ? 'https://paired.rokbot.example/plugins/agy-remote/?ticket=tk-agy'
          : '/plugins/coding-workbench/?ticket=tk-cw',
    }));

    const origResolve = api.transport.resolvePluginUiUrl;
    // Desktop loopback proxy for coding-workbench; pass-through paired origin for agy-remote
    api.transport.resolvePluginUiUrl = vi.fn(async (raw: string) =>
      raw.startsWith('/') ? `http://127.0.0.1:18996${raw}` : raw,
    );

    try {
      useUiStore.getState().openWorkbenchTab('coding-workbench', {
        prompt: 'Build feature X',
        handoffId: 'handoff-ok-1',
      });
      render(<PluginWorkbenchHub />);

      const codingIframe = (await screen.findByTitle('Coding Workbench')) as HTMLIFrameElement;
      const codingSandbox = codingIframe.getAttribute('sandbox') ?? '';
      expect(codingSandbox).toContain('allow-same-origin');
      expect(codingSandbox).toContain('allow-popups');
      expect(codingIframe.src).toContain('http://127.0.0.1:18996/plugins/coding-workbench/');

      const codingPostMessage = vi.fn();
      Object.defineProperty(codingIframe, 'contentWindow', {
        value: { postMessage: codingPostMessage },
        configurable: true,
      });
      fireEvent.load(codingIframe);
      expect(codingPostMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'rokbot:prefill-prompt',
          prompt: 'Build feature X',
          handoffId: 'handoff-ok-1',
        }),
        'http://127.0.0.1:18996',
      );

      // Paired origin for agy-remote also works with interactive sandbox & prefill
      fireEvent.click(screen.getByTestId('workbench-tab-agy-remote'));
      const agyIframe = (await screen.findByTitle('AGY Remote')) as HTMLIFrameElement;
      const agySandbox = agyIframe.getAttribute('sandbox') ?? '';
      expect(agySandbox).toContain('allow-same-origin');
      expect(agySandbox).toContain('allow-popups');
      expect(agyIframe.src).toContain('https://paired.rokbot.example/plugins/agy-remote/');

      const agyPostMessage = vi.fn();
      Object.defineProperty(agyIframe, 'contentWindow', {
        value: { postMessage: agyPostMessage },
        configurable: true,
      });
      fireEvent.load(agyIframe);
      act(() => {
        useUiStore.getState().openWorkbenchTab('agy-remote', {
          prompt: 'Open paired remote',
          handoffId: 'handoff-ok-2',
        });
      });
      await waitFor(() => {
        expect(agyPostMessage).toHaveBeenCalledWith(
          expect.objectContaining({
            type: 'rokbot:prefill-prompt',
            prompt: 'Open paired remote',
            handoffId: 'handoff-ok-2',
          }),
          'https://paired.rokbot.example',
        );
      });
    } finally {
      api.transport.resolvePluginUiUrl = origResolve;
    }
  });
});
