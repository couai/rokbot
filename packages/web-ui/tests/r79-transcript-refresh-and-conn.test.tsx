import React from 'react';
import { render, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TolerantTranscriptEntry } from '@rokbot/protocol';
import { TranscriptList } from '@/components/chat/TranscriptList';
import { useChatStore } from '@/stores/chat-store';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
import { startRealtimeSync, stopRealtimeSync } from '@/stores/sse-coordinator';
import { api } from '@/transport';
import { DesktopTransport } from '@/transport/desktop-transport';
import type { HostConnectionState, RokBotDesktopBridge } from '@/transport/desktop-bridge';

vi.mock('react-virtuoso', () => {
  const ReactActual = require('react');
  return {
    Virtuoso: ReactActual.forwardRef((props: Record<string, unknown>, ref: React.Ref<unknown>) => {
      ReactActual.useImperativeHandle(ref, () => ({ scrollToIndex: vi.fn() }));
      const data = (props.data as unknown[]) ?? [];
      const itemContent = props.itemContent as (idx: number, item: unknown) => React.ReactNode;
      const firstItemIndex = (props.firstItemIndex as number) ?? 0;
      return ReactActual.createElement(
        'div',
        { 'data-testid': 'mock-virtuoso' },
        data.map((item, i) =>
          ReactActual.createElement(ReactActual.Fragment, { key: i }, itemContent(firstItemIndex + i, item)),
        ),
      );
    }),
  };
});

describe('r79 TranscriptList running auto-backfill & connection state sync', () => {
  beforeEach(() => {
    stopRealtimeSync();
    useRosterStore.setState({
      agents: [],
      selectedAgentId: 'colab',
    });
    useChatStore.setState({
      entriesByAgent: {},
      nextBeforeSeqByAgent: {},
      loadingInitialByAgent: {},
      loadingOlderByAgent: {},
      unreadDividerEntryIdByAgent: {},
      optimisticByAgent: {},
      userSentSeqByAgent: {},
    });
    useSessionStore.setState({ connectionState: 'closed', hadSession: false });
  });

  it('auto-backfills older entries when transcriptRows is empty and nextBeforeSeq !== null even while isRunning=true', async () => {
    const loadOlderSpy = vi.fn(async () => undefined);
    const toolOnlyEntries: TolerantTranscriptEntry[] = [
      {
        id: 'tc-1',
        seq: 50,
        kind: 'tool-call',
        toolCallId: 'call-1',
        name: 'box_exec',
        input: { command: 'echo hi' },
        status: 'running',
        timestampMs: Date.now(),
      } as TolerantTranscriptEntry,
    ];

    useChatStore.setState({
      entriesByAgent: { colab: toolOnlyEntries },
      nextBeforeSeqByAgent: { colab: 49 },
      loadingInitialByAgent: { colab: false },
      loadingOlderByAgent: { colab: false },
      loadOlder: loadOlderSpy,
    });

    render(
      <TranscriptList
        agentId="colab"
        agentName="colab"
        isGroup={false}
        isActive
        isRunning
        onOpenToolDrawer={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(loadOlderSpy).toHaveBeenCalledWith('colab');
    });
  });

  it('sse-coordinator self-heals connectionState to open when live events arrive', () => {
    let capturedOnEvent: ((env: { channel: string; payload: unknown }) => void) | null = null;
    const origSubscribe = api.transport.subscribeEvents;
    vi.spyOn(api.transport, 'subscribeEvents').mockImplementation((handlers) => {
      capturedOnEvent = handlers.onEvent as typeof capturedOnEvent;
      return () => undefined;
    });

    try {
      useSessionStore.setState({ connectionState: 'connecting', hadSession: false });
      startRealtimeSync();
      expect(capturedOnEvent).not.toBeNull();
      capturedOnEvent!({ channel: 'box-disk-pressure', payload: null });
      expect(useSessionStore.getState().connectionState).toBe('open');
      expect(useSessionStore.getState().hadSession).toBe(true);
    } finally {
      stopRealtimeSync();
      api.transport.subscribeEvents = origSubscribe;
    }
  });

  it('DesktopTransport.subscribeEvents registers onConnection before calling bridge.host.events', () => {
    const order: string[] = [];
    let connCb: ((s: HostConnectionState) => void) | null = null;
    const receivedStates: string[] = [];

    const fakeBridge = {
      host: {
        onConnection: (cb: (s: HostConnectionState) => void) => {
          order.push('onConnection');
          connCb = cb;
          return () => {
            connCb = null;
          };
        },
        events: (stream: 'events' | 'notifications') => {
          order.push(`events:${stream}`);
          if (stream === 'events') {
            connCb?.({ stream: 'events', state: 'open' });
          }
          return () => undefined;
        },
      },
    } as unknown as RokBotDesktopBridge;

    const transport = new DesktopTransport(fakeBridge);
    const unsub = transport.subscribeEvents({
      onEvent: () => undefined,
      onConnection: (st) => receivedStates.push(`${st.stream}:${st.state}`),
    });

    expect(order[0]).toBe('onConnection');
    expect(order[1]).toBe('events:events');
    expect(order[2]).toBe('events:notifications');
    expect(receivedStates).toEqual(['events:open']);
    unsub();
  });
});
