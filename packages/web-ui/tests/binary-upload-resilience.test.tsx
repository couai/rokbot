import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Composer } from '@/components/chat/Composer';
import { useChatStore } from '@/stores/chat-store';
import { useRosterStore } from '@/stores/roster-store';
import { useUiStore } from '@/stores/ui-store';
import {
  api,
  resetTransportForTesting,
  TransportError,
  type RokBotTransport,
} from '@/transport';

function makeBrowserTransportMock(opts: {
  getBaseUrl: () => string;
  request: RokBotTransport['request'];
  rpc: RokBotTransport['rpc'];
}): RokBotTransport {
  return {
    mode: 'browser',
    lastEventId: undefined,
    routeType: 'direct',
    init: vi.fn().mockResolvedValue(null),
    listAccounts: vi.fn().mockResolvedValue([]),
    getActiveAccount: vi.fn().mockResolvedValue(null),
    pair: vi.fn(),
    switchAccount: vi.fn(),
    removeAccount: vi.fn(),
    setAdminPassword: vi.fn(),
    request: opts.request,
    rpc: opts.rpc,
    subscribeEvents: vi.fn(() => () => {}),
    assetUrl: (p) => `${opts.getBaseUrl()}${p}`,
    getActiveBaseUrl: () => opts.getBaseUrl(),
    saveFile: vi.fn().mockResolvedValue(null),
  };
}

describe('Binary upload resilience and per-host capability scoping', () => {
  const originalTransport = api.transport;
  const originalDesktop = typeof window !== 'undefined' ? window.rokbotDesktop : undefined;

  beforeEach(() => {
    window.rokbotDesktop = undefined;
    useRosterStore.setState({
      selectedAgentId: 'bot-u1',
      agents: [{ id: 'bot-u1', name: 'Uploader', isGroup: false } as never],
    });
    useChatStore.setState({
      entriesByAgent: { 'bot-u1': [] },
      draftByAgent: {},
      multiSelectMode: false,
    });
    useUiStore.setState({
      workspaceMode: 'chat',
      voiceCallAgentId: null,
      voiceCallPhase: 'idle',
      rightPanelOpen: false,
      mobileView: 'chat',
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    window.rokbotDesktop = originalDesktop;
    resetTransportForTesting(originalTransport);
    useRosterStore.setState({ agents: [], selectedAgentId: null });
    useChatStore.setState({ entriesByAgent: {}, draftByAgent: {} });
  });

  it('scopes binaryUploadSupported per active Host origin', async () => {
    let activeBase = 'https://legacy-host.example';
    const requestMock = vi.fn().mockImplementation(async () => {
      if (activeBase === 'https://legacy-host.example') {
        throw new TransportError('Not found', 404);
      }
      return { status: 200, headers: {}, data: { committedPath: '/tmp/modern.bin' } };
    });
    const rpcMock = vi.fn().mockResolvedValue({ committedPath: '/tmp/legacy.bin' });

    resetTransportForTesting(
      makeBrowserTransportMock({
        getBaseUrl: () => activeBase,
        request: requestMock,
        rpc: rpcMock,
      }),
    );

    expect(api.canParallelBinaryUpload()).toBe(true);
    const legacyRes = await api.uploadAttachmentChunk({
      agentId: 'bot-u1',
      uploadId: 'u-legacy',
      filename: 'a.bin',
      offset: 0,
      totalSize: 4,
      bytesBase64: '',
      rawBytes: new Uint8Array([1, 2, 3, 4]),
    });
    expect(legacyRes.committedPath).toBe('/tmp/legacy.bin');
    expect(api.canParallelBinaryUpload()).toBe(false);
    expect(rpcMock).toHaveBeenCalledTimes(1);

    // Switching to another Host origin starts with a fresh capability entry.
    activeBase = 'https://modern-host.example';
    expect(api.canParallelBinaryUpload()).toBe(true);
    const modernRes = await api.uploadAttachmentChunk({
      agentId: 'bot-u1',
      uploadId: 'u-modern',
      filename: 'b.bin',
      offset: 0,
      totalSize: 4,
      bytesBase64: '',
      rawBytes: new Uint8Array([5, 6, 7, 8]),
    });
    expect(modernRes.committedPath).toBe('/tmp/modern.bin');
    expect(api.canParallelBinaryUpload()).toBe(true);
    expect(requestMock).toHaveBeenCalledTimes(2);
    expect(rpcMock).toHaveBeenCalledTimes(1);

    // Switching back to the legacy Host remembers that it lacked binary upload.
    activeBase = 'https://legacy-host.example';
    expect(api.canParallelBinaryUpload()).toBe(false);
  });

  it('aborts sibling workers and settles them before marking the draft upload as error', async () => {
    const requestMock = vi.fn().mockResolvedValue({ status: 200, headers: {}, data: {} });
    const rpcMock = vi.fn().mockResolvedValue({});
    resetTransportForTesting(
      makeBrowserTransportMock({
        getBaseUrl: () => 'https://modern-host.example',
        request: requestMock,
        rpc: rpcMock,
      }),
    );

    vi.spyOn(api, 'getInlineCompletion').mockResolvedValue({
      enabled: false,
      text: '',
      completion: '',
      source: 'model',
      cached: false,
    });
    vi.spyOn(api, 'listPlugins').mockResolvedValue({ ok: true, machines: [] });

    let chunk2Settled = false;
    let chunk2Aborted = false;
    let signalAtFailure: AbortSignal | undefined;
    const seenOffsets: number[] = [];

    const uploadSpy = vi
      .spyOn(api, 'uploadAttachmentChunk')
      .mockImplementation(async (body, opts) => {
        seenOffsets.push(body.offset);
        if (body.offset === 0) {
          return {};
        }
        if (body.offset === 2 * 1024 * 1024) {
          await new Promise((resolve) => setTimeout(resolve, 10));
          throw new Error('Chunk 1 failed');
        }
        if (body.offset === 4 * 1024 * 1024) {
          signalAtFailure = opts?.signal;
          return new Promise((_, reject) => {
            const onAbort = () => {
              chunk2Aborted = true;
              setTimeout(() => {
                chunk2Settled = true;
                reject(new Error('Aborted'));
              }, 25);
            };
            if (opts?.signal?.aborted) {
              onAbort();
            } else {
              opts?.signal?.addEventListener('abort', onAbort, { once: true });
            }
          });
        }
        if (body.offset === 6 * 1024 * 1024 || body.offset === 8 * 1024 * 1024) {
          return new Promise((_, reject) => {
            const onAbort = () => reject(new Error('Aborted'));
            if (opts?.signal?.aborted) {
              onAbort();
            } else {
              opts?.signal?.addEventListener('abort', onAbort, { once: true });
            }
          });
        }
        throw new Error(`Unexpected chunk offset ${body.offset}`);
      });

    let errorObservedAtChunk2Settled: boolean | null = null;
    const unsub = useChatStore.subscribe((state) => {
      const att = state.draftByAgent['bot-u1']?.attachments?.[0];
      if (att?.status === 'error' && errorObservedAtChunk2Settled === null) {
        errorObservedAtChunk2Settled = chunk2Settled;
      }
    });

    try {
      const bot = { id: 'bot-u1', name: 'Uploader', isGroup: false } as never;
      render(<Composer agent={bot} />);
      const input = screen.getByTestId('composer-input');

      // 12 MiB -> 6 chunks (0, 2M, 4M, 6M, 8M, 10M). With UPLOAD_CONCURRENCY=4,
      // offsets 2M, 4M, 6M, 8M start after 0; wait — make offset 8M abortable too so only 10M is queued.
      const bigBytes = new Uint8Array(12 * 1024 * 1024);
      const bigFile = new File([bigBytes], 'big.bin', { type: 'application/octet-stream' });
      fireEvent.paste(input, {
        clipboardData: {
          files: [bigFile],
          items: [{ kind: 'file', type: bigFile.type, getAsFile: () => bigFile }],
          getData: () => '',
        },
      });

      await waitFor(() => {
        const att = useChatStore.getState().draftByAgent['bot-u1']?.attachments?.[0];
        expect(att?.status).toBe('error');
      });

      expect(signalAtFailure?.aborted).toBe(true);
      expect(chunk2Aborted).toBe(true);
      expect(chunk2Settled).toBe(true);
      expect(errorObservedAtChunk2Settled).toBe(true);
      expect(seenOffsets).not.toContain(10 * 1024 * 1024);
      expect(seenOffsets).toEqual([
        0,
        2 * 1024 * 1024,
        4 * 1024 * 1024,
        6 * 1024 * 1024,
        8 * 1024 * 1024,
      ]);
      expect(uploadSpy).toHaveBeenCalledTimes(5);
      // Confirm no late progress update overwrote error status.
      const finalAtt = useChatStore.getState().draftByAgent['bot-u1']?.attachments?.[0];
      expect(finalAtt?.status).toBe('error');
    } finally {
      unsub();
    }
  });
});
