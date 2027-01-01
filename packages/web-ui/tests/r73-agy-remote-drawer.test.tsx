import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { PluginSandboxedDrawer, resolvePluginPanelUrl } from '@/components/plugins/PluginSlotRenderer';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import { api } from '@/transport';
import { TransportError } from '@/transport/transport';

afterEach(() => {
  cleanup();
  useUiStore.setState({ pluginDrawer: null });
  useSessionStore.setState({ activeAccount: null });
  vi.restoreAllMocks();
});

describe('AGY Remote plugin drawer & searchMessages fallback', () => {
  it('resolvePluginPanelUrl prefers resolvePluginUiUrl over rokbot-host:// assetUrl', async () => {
    const assetSpy = vi.spyOn(api.transport, 'assetUrl').mockReturnValue('rokbot-host://active/plugins/agy-remote/?ticket=t1');
    const orig = api.transport.resolvePluginUiUrl;
    api.transport.resolvePluginUiUrl = vi
      .fn()
      .mockResolvedValue('https://host.rokbot.example/plugins/agy-remote/?ticket=t1');

    try {
      const resolved = await resolvePluginPanelUrl('/plugins/agy-remote/?ticket=t1');
      expect(resolved).toBe('https://host.rokbot.example/plugins/agy-remote/?ticket=t1');
      expect(assetSpy).not.toHaveBeenCalled();
    } finally {
      api.transport.resolvePluginUiUrl = orig;
    }
  });

  it('PluginSandboxedDrawer renders loading overlay for agy-remote until iframe loads and exposes reload + external link', () => {
    useSessionStore.setState({
      activeAccount: {
        id: 'acc-r73',
        label: 'Test Host',
        gatewayUrl: 'https://host.rokbot.example',
        token: 'tok-r73',
        deviceId: 'dev-r73',
        pairedAt: 1,
      },
    });
    useUiStore.setState({
      pluginDrawer: {
        pluginId: 'agy-remote',
        title: '反重力远程 (AGY Remote)',
        url: 'https://host.rokbot.example/plugins/agy-remote/?ticket=t1',
      },
    });
    render(<PluginSandboxedDrawer />);

    const iframe = screen.getByTestId('plugin-interactive-iframe') as HTMLIFrameElement;
    expect(iframe.src).toBe('https://host.rokbot.example/plugins/agy-remote/?ticket=t1');
    expect(screen.getByTestId('plugin-drawer-loading')).toBeInTheDocument();
    expect(screen.getByTestId('plugin-drawer-reload-btn')).toBeInTheDocument();

    fireEvent.load(iframe);
    expect(screen.queryByTestId('plugin-drawer-loading')).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId('plugin-drawer-reload-btn'));
    expect(screen.getByTestId('plugin-drawer-loading')).toBeInTheDocument();
  });

  it('api.searchMessages falls back on HTTP 400 unknown gateway method and preserves matches / SearchGrokBotTranscripts results', async () => {
    const rpcSpy = vi.spyOn(api.transport, 'rpc').mockImplementation(async (method) => {
      if (method === 'searchMessages') {
        throw new TransportError('unknown gateway method: searchMessages', 400);
      }
      if (method === 'searchAgents') {
        return {
          matches: [
            { agentId: 'bot-1', entryId: 'e-1', snippet: 'found ego here', timestampMs: 1000, role: 'assistant' },
          ],
          coverage: { kind: 'complete' },
        };
      }
      throw new Error(`unexpected rpc: ${method}`);
    });

    const res = await api.searchMessages({ query: 'ego', limit: 30 });
    expect(res.ok).toBe(true);
    expect(res.matches).toHaveLength(1);
    expect(res.items[0]).toMatchObject({ agentId: 'bot-1', entryId: 'e-1', snippet: 'found ego here' });

    // When searchAgents returns no message matches, fall back to SearchGrokBotTranscripts
    rpcSpy.mockImplementation(async (method) => {
      if (method === 'searchMessages') {
        throw new TransportError('unknown gateway method: searchMessages', 400);
      }
      if (method === 'searchAgents') {
        return { matches: [], coverage: { kind: 'complete' } };
      }
      throw new Error(`unexpected rpc: ${method}`);
    });
    const reqSpy = vi.spyOn(api.transport, 'request').mockResolvedValue({
      status: 200,
      headers: {},
      data: {
        messageMatches: [
          { agentId: 'bot-2', entryId: 'e-2', seq: 9, role: 'assistant', timestampMs: 2000, snippet: 'ego transcript hit' },
        ],
      },
    });

    const res2 = await api.searchMessages({ query: 'ego', limit: 30 });
    expect(reqSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        method: 'POST',
        path: '/aiserver.v1.GrokBotService/SearchGrokBotTranscripts',
      }),
    );
    expect(res2.ok).toBe(true);
    expect(res2.items[0]).toMatchObject({ agentId: 'bot-2', entryId: 'e-2', snippet: 'ego transcript hit' });
  });
});
