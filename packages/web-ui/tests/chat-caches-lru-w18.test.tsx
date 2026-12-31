import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TolerantTranscriptEntry } from '@rokbot/protocol';
import {
  AgentExchangeDrawer,
  clearAgentExchangeCache,
  getAgentExchangeCacheStatsForTesting,
} from '@/components/chat/AgentExchangeDrawer';
import {
  MarkdownContent,
  clearHoverLinkPreviewCacheForTesting,
  getHoverLinkPreviewCacheStatsForTesting,
} from '@/components/chat/MarkdownContent';
import {
  TranscriptEntryCard,
  clearLinkPreviewCacheForTesting,
  getLinkPreviewCacheStatsForTesting,
} from '@/components/chat/TranscriptEntryCard';
import {
  VoiceCallReceiptCard,
  clearVoiceCallDetailCache,
  getVoiceCallCacheStatsForTesting,
} from '@/components/chat/VoiceCallReceiptCard';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
import { api } from '@/transport';

function makeExchangeEntry(id: string, content: string): TolerantTranscriptEntry {
  return {
    id,
    kind: 'agent-message',
    role: 'user',
    content,
    fromAgent: { id: 'peer-agent', name: 'Peer' },
    toAgent: { id: 'self-agent', name: 'Self' },
    timestampMs: 1_700_000_000_000,
  } as unknown as TolerantTranscriptEntry;
}

function makeVoiceCallEntry(callId: string): TolerantTranscriptEntry {
  return {
    kind: 'voice-call',
    id: `voice-call-${callId}`,
    timestampMs: 1_735_000_077_000,
    call: {
      callId,
      durationMs: 15_000,
      endedAtMs: 1_735_000_077_000,
      ending: 'hung-up',
      turnCount: 1,
    },
  } as unknown as TolerantTranscriptEntry;
}

function makeTextEntry(id: string, content: string): TolerantTranscriptEntry {
  return {
    id,
    kind: 'message',
    role: 'assistant',
    content,
    timestampMs: 1_700_000_000_000,
  } as unknown as TolerantTranscriptEntry;
}

describe('chat module-level caches LRU bounds & session cleanup', () => {
  beforeEach(() => {
    clearHoverLinkPreviewCacheForTesting();
    clearLinkPreviewCacheForTesting();
    clearAgentExchangeCache();
    clearVoiceCallDetailCache();
    useRosterStore.setState({ agents: [], selectedAgentId: null });
    useSessionStore.setState({
      initialized: true,
      authenticated: true,
      hostId: 'host-a',
      lang: 'en',
      activeAccount: {
        id: 'acc-a',
        label: 'Host A',
        gatewayUrl: 'https://host-a.example',
        deviceId: 'dev-a',
        pairedAt: 1,
      },
    });
  });

  afterEach(() => {
    cleanup();
    clearHoverLinkPreviewCacheForTesting();
    clearLinkPreviewCacheForTesting();
    clearAgentExchangeCache();
    clearVoiceCallDetailCache();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('bounds hoverLinkPreviewCache at 256 with LRU eviction and recency refresh on hit', async () => {
    const getLinkPreviewSpy = vi.spyOn(api, 'getLinkPreview').mockImplementation(async (url: string) => ({
      ok: true,
      cached: false,
      preview: {
        url,
        canonicalUrl: url,
        title: `Title ${url}`,
        description: '',
        siteName: '',
        hostname: new URL(url).hostname,
        imageDataUrl: null,
        faviconDataUrl: null,
        fetchedAt: 1,
      },
    }));

    // Insert 256 distinct-origin links via MarkdownContent auto-preview
    const md256 = Array.from(
      { length: 256 },
      (_, i) => `[Link ${i}](https://hover-${i}.example/p)`,
    ).join(' ');
    const { rerender } = render(<MarkdownContent content={md256} />);

    await waitFor(
      () => {
        expect(getHoverLinkPreviewCacheStatsForTesting().size).toBe(256);
      },
      { timeout: 10_000 },
    );
    expect(getHoverLinkPreviewCacheStatsForTesting().maxSize).toBe(256);
    expect(getHoverLinkPreviewCacheStatsForTesting().keys[0]).toBe('https://hover-0.example/p');
    const callsAfter256 = getLinkPreviewSpy.mock.calls.length;
    expect(callsAfter256).toBe(256);

    // Hit hover-0 -> refreshes LRU recency without issuing a network request
    rerender(<MarkdownContent content="[Link 0](https://hover-0.example/p)" />);
    expect(getLinkPreviewSpy).toHaveBeenCalledTimes(callsAfter256);
    const statsAfterHit = getHoverLinkPreviewCacheStatsForTesting();
    expect(statsAfterHit.keys[statsAfterHit.keys.length - 1]).toBe('https://hover-0.example/p');
    expect(statsAfterHit.keys[0]).toBe('https://hover-1.example/p');

    // Insert 257th item -> evicts hover-1 (LRU), preserves hover-0, keeps size at 256
    rerender(<MarkdownContent content="[Link 256](https://hover-256.example/p)" />);
    await waitFor(() => {
      expect(getLinkPreviewSpy).toHaveBeenCalledWith('https://hover-256.example/p');
    });
    const statsAfterEvict = getHoverLinkPreviewCacheStatsForTesting();
    expect(statsAfterEvict.size).toBe(256);
    expect(statsAfterEvict.keys).not.toContain('https://hover-1.example/p');
    expect(statsAfterEvict.keys).toContain('https://hover-0.example/p');

    // Hovering evicted hover-1 must re-fetch; hovering preserved hover-0 must NOT re-fetch
    rerender(
      <MarkdownContent content="[Evicted 1](https://hover-1.example/p) [Kept 0](https://hover-0.example/p)" />,
    );
    vi.useFakeTimers();
    fireEvent.mouseEnter(screen.getByRole('link', { name: /Kept 0/i }));
    await act(async () => {
      vi.advanceTimersByTime(200);
    });
    expect(getLinkPreviewSpy).toHaveBeenCalledTimes(callsAfter256 + 1);

    fireEvent.mouseEnter(screen.getByRole('link', { name: /Evicted 1/i }));
    await act(async () => {
      vi.advanceTimersByTime(200);
    });
    vi.useRealTimers();
    await waitFor(() => {
      expect(getLinkPreviewSpy).toHaveBeenCalledTimes(callsAfter256 + 2);
      expect(getLinkPreviewSpy).toHaveBeenLastCalledWith('https://hover-1.example/p');
    });
  }, 15_000);

  it('bounds linkPreviewCache at 256 with LRU eviction and recency refresh on hit', async () => {
    const getLinkPreviewSpy = vi.spyOn(api, 'getLinkPreview').mockImplementation(async (url: string) => ({
      ok: true,
      cached: false,
      preview: {
        url,
        canonicalUrl: url,
        title: `Card ${url}`,
        description: '',
        siteName: '',
        hostname: new URL(url).hostname,
        imageDataUrl: null,
        faviconDataUrl: null,
        fetchedAt: 1,
      },
    }));

    const renderUrls = (
      rerenderFn: ((ui: React.ReactElement) => void) | null,
      id: string,
      urls: string[],
    ) => {
      const entry = makeTextEntry(id, urls.join('\n'));
      const el = (
        <TranscriptEntryCard
          agentId="bot-1"
          item={{ kind: 'entry', entry }}
          allEntries={[entry]}
          allImages={[]}
          showAuthorHeader={false}
          onOpenToolDrawer={vi.fn()}
        />
      );
      if (rerenderFn) {
        rerenderFn(el);
        return null;
      }
      return render(el);
    };

    const initialRender = renderUrls(null, 'e-0', [
      'https://card-0.example/p',
      'https://card-1.example/p',
      'https://card-2.example/p',
    ])!;
    const { rerender } = initialRender;

    // Fill up to 256 URLs (3 per TranscriptEntryCard)
    for (let start = 3; start < 256; start += 3) {
      const batch: string[] = [];
      for (let j = start; j < Math.min(start + 3, 256); j += 1) {
        batch.push(`https://card-${j}.example/p`);
      }
      renderUrls(rerender, `e-${start}`, batch);
      await waitFor(() => {
        expect(getLinkPreviewCacheStatsForTesting().size).toBe(Math.min(start + 3, 256));
      });
    }

    expect(getLinkPreviewCacheStatsForTesting().size).toBe(256);
    expect(getLinkPreviewCacheStatsForTesting().maxSize).toBe(256);
    expect(getLinkPreviewCacheStatsForTesting().keys[0]).toBe('https://card-0.example/p');
    const callsAfter256 = getLinkPreviewSpy.mock.calls.length;
    expect(callsAfter256).toBe(256);

    // Hit card-0 -> refreshes LRU recency without calling api.getLinkPreview
    renderUrls(rerender, 'e-hit-0', ['https://card-0.example/p']);
    await act(async () => {
      await Promise.resolve();
    });
    expect(getLinkPreviewSpy).toHaveBeenCalledTimes(callsAfter256);
    const statsAfterHit = getLinkPreviewCacheStatsForTesting();
    expect(statsAfterHit.keys[statsAfterHit.keys.length - 1]).toBe('https://card-0.example/p');
    expect(statsAfterHit.keys[0]).toBe('https://card-1.example/p');

    // Insert 257th URL -> evicts card-1 (LRU), preserves card-0, keeps size at 256
    renderUrls(rerender, 'e-256', ['https://card-256.example/p']);
    await waitFor(() => {
      expect(getLinkPreviewSpy).toHaveBeenCalledWith('https://card-256.example/p');
    });
    const statsAfterEvict = getLinkPreviewCacheStatsForTesting();
    expect(statsAfterEvict.size).toBe(256);
    expect(statsAfterEvict.keys).not.toContain('https://card-1.example/p');
    expect(statsAfterEvict.keys).toContain('https://card-0.example/p');

    // Re-render card-0 (cached -> no new fetch) then card-1 (evicted -> re-fetches)
    renderUrls(rerender, 'e-check-0', ['https://card-0.example/p']);
    await act(async () => {
      await Promise.resolve();
    });
    expect(getLinkPreviewSpy).toHaveBeenCalledTimes(callsAfter256 + 1);

    renderUrls(rerender, 'e-check-1', ['https://card-1.example/p']);
    await waitFor(() => {
      expect(getLinkPreviewSpy).toHaveBeenCalledTimes(callsAfter256 + 2);
      expect(getLinkPreviewSpy).toHaveBeenLastCalledWith('https://card-1.example/p');
    });
  }, 15_000);

  it('bounds exchangeMemoryCache at 64 with LRU eviction and clears on logout, host switch, and inflight race', async () => {
    const getExchangeSpy = vi.spyOn(api, 'getAgentExchange').mockImplementation(
      async (_agentId: string, peerAgentId: string) => ({
        entries: [makeExchangeEntry(`msg-${peerAgentId}`, `hello from ${peerAgentId}`)],
      }),
    );

    const { rerender } = render(
      <AgentExchangeDrawer
        target={{ agentId: 'bot-self', peerAgentId: 'peer-0', peerName: 'Peer 0' }}
        onClose={vi.fn()}
      />,
    );
    await waitFor(() => {
      expect(getAgentExchangeCacheStatsForTesting().size).toBe(1);
    });

    for (let i = 1; i < 64; i += 1) {
      rerender(
        <AgentExchangeDrawer
          target={{ agentId: 'bot-self', peerAgentId: `peer-${i}`, peerName: `Peer ${i}` }}
          onClose={vi.fn()}
        />,
      );
      await waitFor(() => {
        expect(getAgentExchangeCacheStatsForTesting().size).toBe(i + 1);
      });
    }

    expect(getAgentExchangeCacheStatsForTesting().size).toBe(64);
    expect(getAgentExchangeCacheStatsForTesting().maxSize).toBe(64);
    expect(getAgentExchangeCacheStatsForTesting().keys[0]).toBe('https://host-a.example::bot-self::peer-0');

    // Re-visit peer-0 -> LRU recency refreshed AND cached message renders synchronously while RPC is pending
    let resolvePending0!: (v: unknown) => void;
    getExchangeSpy.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolvePending0 = resolve;
        }) as never,
    );
    rerender(
      <AgentExchangeDrawer
        target={{ agentId: 'bot-self', peerAgentId: 'peer-0', peerName: 'Peer 0' }}
        onClose={vi.fn()}
      />,
    );
    expect(screen.getByText('hello from peer-0')).toBeInTheDocument();
    const statsAfterHit = getAgentExchangeCacheStatsForTesting();
    expect(statsAfterHit.keys[statsAfterHit.keys.length - 1]).toBe(
      'https://host-a.example::bot-self::peer-0',
    );
    expect(statsAfterHit.keys[0]).toBe('https://host-a.example::bot-self::peer-1');
    await act(async () => {
      resolvePending0({ entries: [makeExchangeEntry('msg-peer-0', 'hello from peer-0')] });
      await Promise.resolve();
    });

    // Visit peer-64 -> evicts peer-1 (LRU), preserves peer-0, keeps size at 64
    rerender(
      <AgentExchangeDrawer
        target={{ agentId: 'bot-self', peerAgentId: 'peer-64', peerName: 'Peer 64' }}
        onClose={vi.fn()}
      />,
    );
    await waitFor(() => {
      expect(getAgentExchangeCacheStatsForTesting().keys).toContain(
        'https://host-a.example::bot-self::peer-64',
      );
    });
    const statsAfterEvict = getAgentExchangeCacheStatsForTesting();
    expect(statsAfterEvict.size).toBe(64);
    expect(statsAfterEvict.keys).not.toContain('https://host-a.example::bot-self::peer-1');
    expect(statsAfterEvict.keys).toContain('https://host-a.example::bot-self::peer-0');

    // Re-visiting evicted peer-1 with a pending RPC does NOT display stale cached message synchronously
    let resolvePending1!: (v: unknown) => void;
    getExchangeSpy.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolvePending1 = resolve;
        }) as never,
    );
    rerender(
      <AgentExchangeDrawer
        target={{ agentId: 'bot-self', peerAgentId: 'peer-1', peerName: 'Peer 1' }}
        onClose={vi.fn()}
      />,
    );
    expect(screen.queryByText('hello from peer-1')).not.toBeInTheDocument();
    await act(async () => {
      resolvePending1({ entries: [makeExchangeEntry('msg-peer-1', 'hello from peer-1')] });
      await Promise.resolve();
    });

    // Logout clears exchangeMemoryCache
    act(() => {
      useSessionStore.setState({ authenticated: false, hostId: null, activeAccount: null });
    });
    expect(getAgentExchangeCacheStatsForTesting().size).toBe(0);

    // Re-authenticate, populate cache, then switch host/account -> clears cache and drops inflight write
    act(() => {
      useSessionStore.setState({
        authenticated: true,
        hostId: 'host-a',
        activeAccount: {
          id: 'acc-a',
          label: 'Host A',
          gatewayUrl: 'https://host-a.example',
          deviceId: 'dev-a',
          pairedAt: 1,
        },
      });
    });
    rerender(
      <AgentExchangeDrawer
        target={{ agentId: 'bot-self', peerAgentId: 'peer-keep', peerName: 'Keep' }}
        onClose={vi.fn()}
      />,
    );
    await waitFor(() => {
      expect(getAgentExchangeCacheStatsForTesting().size).toBe(1);
    });

    let resolveInflight!: (v: unknown) => void;
    getExchangeSpy.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveInflight = resolve;
        }) as never,
    );
    rerender(
      <AgentExchangeDrawer
        target={{ agentId: 'bot-self', peerAgentId: 'peer-inflight', peerName: 'Inflight' }}
        onClose={vi.fn()}
      />,
    );

    // Switch hostId while keeping drawer mounted (in-flight request from host-a must be dropped by epoch guard)
    act(() => {
      useSessionStore.setState({
        authenticated: true,
        hostId: 'host-b',
      });
    });
    expect(getAgentExchangeCacheStatsForTesting().size).toBe(0);

    await act(async () => {
      resolveInflight({ entries: [makeExchangeEntry('msg-stale', 'stale host a data')] });
      await Promise.resolve();
    });
    expect(getAgentExchangeCacheStatsForTesting().size).toBe(0);

    // Also verify switching activeAccount gatewayUrl clears cache
    rerender(
      <AgentExchangeDrawer
        target={{ agentId: 'bot-self', peerAgentId: 'peer-b-1', peerName: 'Peer B1' }}
        onClose={vi.fn()}
      />,
    );
    await waitFor(() => {
      expect(getAgentExchangeCacheStatsForTesting().size).toBe(1);
    });
    act(() => {
      useSessionStore.setState({
        activeAccount: {
          id: 'acc-b',
          label: 'Host B',
          gatewayUrl: 'https://host-b.example',
          deviceId: 'dev-b',
          pairedAt: 2,
        },
      });
    });
    expect(getAgentExchangeCacheStatsForTesting().size).toBe(0);
  }, 15_000);

  it('bounds voiceCallDetailCache at 64 with LRU eviction and clears on logout, host switch, and inflight race', async () => {
    const getVoiceCallSpy = vi.spyOn(api, 'getVoiceCall').mockImplementation(
      async (_agentId: string, callId?: string) => ({
        callId: callId ?? '',
        durationMs: 15_000,
        turns: [{ id: `t-${callId ?? ''}`, speaker: 'user' as const, text: `turn for ${callId ?? ''}` }],
      }),
    );

    for (let i = 0; i < 64; i += 1) {
      const callId = `call-${i}`;
      const { unmount } = render(
        <VoiceCallReceiptCard agentId="agent-1" entry={makeVoiceCallEntry(callId)} />,
      );
      fireEvent.click(screen.getByTestId(`voice-call-toggle-voice-call-${callId}`));
      await waitFor(() => {
        expect(getVoiceCallCacheStatsForTesting().size).toBe(i + 1);
      });
      unmount();
    }

    expect(getVoiceCallCacheStatsForTesting().size).toBe(64);
    expect(getVoiceCallCacheStatsForTesting().maxSize).toBe(64);
    expect(getVoiceCallCacheStatsForTesting().keys[0]).toBe('agent-1:call-0');
    const callsAfter64 = getVoiceCallSpy.mock.calls.length;
    expect(callsAfter64).toBe(64);

    // Mount call-0 -> cache hit refreshes LRU recency without calling api.getVoiceCall
    const hitRender = render(
      <VoiceCallReceiptCard agentId="agent-1" entry={makeVoiceCallEntry('call-0')} />,
    );
    expect(getVoiceCallSpy).toHaveBeenCalledTimes(callsAfter64);
    const statsAfterHit = getVoiceCallCacheStatsForTesting();
    expect(statsAfterHit.keys[statsAfterHit.keys.length - 1]).toBe('agent-1:call-0');
    expect(statsAfterHit.keys[0]).toBe('agent-1:call-1');
    hitRender.unmount();

    // Expand call-64 -> evicts call-1 (LRU), preserves call-0, keeps size at 64
    const render64 = render(
      <VoiceCallReceiptCard agentId="agent-1" entry={makeVoiceCallEntry('call-64')} />,
    );
    fireEvent.click(screen.getByTestId('voice-call-toggle-voice-call-call-64'));
    await waitFor(() => {
      expect(getVoiceCallCacheStatsForTesting().keys).toContain('agent-1:call-64');
    });
    render64.unmount();

    const statsAfterEvict = getVoiceCallCacheStatsForTesting();
    expect(statsAfterEvict.size).toBe(64);
    expect(statsAfterEvict.keys).not.toContain('agent-1:call-1');
    expect(statsAfterEvict.keys).toContain('agent-1:call-0');

    // Expanding evicted call-1 must re-fetch via api.getVoiceCall
    const evictedRender = render(
      <VoiceCallReceiptCard agentId="agent-1" entry={makeVoiceCallEntry('call-1')} />,
    );
    fireEvent.click(screen.getByTestId('voice-call-toggle-voice-call-call-1'));
    await waitFor(() => {
      expect(getVoiceCallSpy).toHaveBeenCalledWith('agent-1', 'call-1');
      expect(getVoiceCallSpy).toHaveBeenCalledTimes(callsAfter64 + 2);
    });
    evictedRender.unmount();

    // Logout clears voiceCallDetailCache
    act(() => {
      useSessionStore.setState({ authenticated: false, hostId: null, activeAccount: null });
    });
    expect(getVoiceCallCacheStatsForTesting().size).toBe(0);

    // Re-authenticate, populate cache, then switch host -> clears cache and drops inflight write
    act(() => {
      useSessionStore.setState({
        authenticated: true,
        hostId: 'host-a',
        activeAccount: {
          id: 'acc-a',
          label: 'Host A',
          gatewayUrl: 'https://host-a.example',
          deviceId: 'dev-a',
          pairedAt: 1,
        },
      });
    });
    const keepRender = render(
      <VoiceCallReceiptCard agentId="agent-1" entry={makeVoiceCallEntry('call-keep')} />,
    );
    fireEvent.click(screen.getByTestId('voice-call-toggle-voice-call-call-keep'));
    await waitFor(() => {
      expect(getVoiceCallCacheStatsForTesting().size).toBe(1);
    });
    keepRender.unmount();

    let resolveInflight!: (v: unknown) => void;
    getVoiceCallSpy.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveInflight = resolve;
        }) as never,
    );
    const inflightRender = render(
      <VoiceCallReceiptCard agentId="agent-1" entry={makeVoiceCallEntry('call-inflight')} />,
    );
    fireEvent.click(screen.getByTestId('voice-call-toggle-voice-call-call-inflight'));

    act(() => {
      useSessionStore.setState({
        authenticated: true,
        hostId: 'host-b',
        activeAccount: {
          id: 'acc-b',
          label: 'Host B',
          gatewayUrl: 'https://host-b.example',
          deviceId: 'dev-b',
          pairedAt: 2,
        },
      });
    });
    expect(getVoiceCallCacheStatsForTesting().size).toBe(0);

    await act(async () => {
      resolveInflight({
        callId: 'call-inflight',
        durationMs: 5_000,
        turns: [{ id: 't-stale', speaker: 'user', text: 'stale' }],
      });
      await Promise.resolve();
    });
    expect(getVoiceCallCacheStatsForTesting().size).toBe(0);
    inflightRender.unmount();
  }, 15_000);
});
