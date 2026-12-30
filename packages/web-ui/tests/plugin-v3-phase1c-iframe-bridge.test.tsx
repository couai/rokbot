import React from 'react';
import { act, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PluginSandboxedDrawer } from '@/components/plugins/PluginSlotRenderer';
import { useRosterStore } from '@/stores/roster-store';
import { useUiStore } from '@/stores/ui-store';
import { api } from '@/transport';

describe('Plugin Platform v3 Phase 1C: sandboxed iframe postMessage bridge', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    useRosterStore.setState({ selectedAgentId: 'bot-notes' });
    useUiStore.setState({
      pluginDrawer: {
        pluginId: 'agent-notes',
        title: 'Agent Notes',
        url: 'http://127.0.0.1:18990/plugin-ui/agent-notes/?ticket=t1',
      },
    });
  });

  it('uses allow-scripts allow-forms without allow-same-origin, enforces event.source, pins pluginId, and replies to opaque origin', async () => {
    const getStateSpy = vi.spyOn(api, 'getPluginState').mockResolvedValue({
      ok: true,
      found: true,
      key: 'notes',
      scope: 'agent',
      agentId: 'bot-notes',
      value: [{ id: 'n1', text: 'Hello' }],
    });

    render(<PluginSandboxedDrawer />);
    const iframe = screen.getByTestId('plugin-sandboxed-iframe') as HTMLIFrameElement;
    expect(iframe.getAttribute('sandbox')).toBe('allow-scripts allow-forms');
    expect(iframe.getAttribute('sandbox')).not.toContain('allow-same-origin');

    const postMessageSpy = vi.fn();
    Object.defineProperty(iframe, 'contentWindow', {
      value: { postMessage: postMessageSpy },
      configurable: true,
    });

    // Forged message from wrong source window must be ignored
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent('message', {
          origin: 'null',
          source: window,
          data: { type: 'rokbot:plugin:request', id: 'bad-1', method: 'state.get', params: { key: 'notes' } },
        }),
      );
    });
    expect(getStateSpy).not.toHaveBeenCalled();

    // Legitimate message from opaque-origin iframe attempting to spoof another pluginId must stay pinned to 'agent-notes'
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent('message', {
          origin: 'null',
          source: iframe.contentWindow,
          data: {
            type: 'rokbot:plugin:request',
            id: 'ok-1',
            method: 'state.get',
            params: { pluginId: 'other-plugin', key: 'notes', scope: 'agent' },
          },
        }),
      );
    });

    await waitFor(() =>
      expect(getStateSpy).toHaveBeenCalledWith('agent-notes', 'notes', {
        scope: 'agent',
        agentId: 'bot-notes',
      }),
    );
    await waitFor(() =>
      expect(postMessageSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'rokbot:plugin:response',
          id: 'ok-1',
          ok: true,
        }),
        '*',
      ),
    );
  });
});
