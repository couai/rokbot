import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ApprovalTranscriptEntry } from '@rokbot/protocol';
import { api } from '../src/transport';
import { useChatStore } from '../src/stores/chat-store';

describe('r63 approval legacy host compatibility', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    useChatStore.setState({ entriesByAgent: {} });
  });

  it('sends distinct requestId and exact legacy resolution across approval types', async () => {
    const rpcMock = vi.fn().mockResolvedValue(null);
    const prevTransport = (api as unknown as { transport: { rpc: typeof rpcMock } }).transport;
    (api as unknown as { transport: { rpc: typeof rpcMock } }).transport = {
      ...prevTransport,
      rpc: rpcMock,
    };

    try {
      await api.resolveApproval({
        agentId: 'bot-1',
        entryId: 'entry-1',
        requestId: 'req-uuid-1',
        approvalType: 'auto-review-approval',
        decision: 'always',
      });
      await api.resolveApproval({
        agentId: 'bot-1',
        entryId: 'entry-2',
        requestId: 'ask-uuid-2',
        approvalType: 'local-tool-permission',
        decision: 'allow',
      });
      await api.resolveApproval({
        agentId: 'bot-1',
        entryId: 'entry-3',
        requestId: 'grant-uuid-3',
        approvalType: 'connector-grant',
        decision: 'deny',
      });
      await api.resolveApproval({
        agentId: 'bot-1',
        entryId: 'entry-4',
        requestId: 'vc-uuid-4',
        approvalType: 'virtual-card-approval',
        decision: 'allow-once',
      });

      expect(rpcMock).toHaveBeenNthCalledWith(1, 'resolveAutoReviewApproval', {
        agentId: 'bot-1',
        entryId: 'entry-1',
        requestId: 'req-uuid-1',
        decision: 'always',
        resolution: 'always',
      });
      expect(rpcMock).toHaveBeenNthCalledWith(2, 'resolveLocalToolPermission', {
        agentId: 'bot-1',
        entryId: 'entry-2',
        requestId: 'ask-uuid-2',
        decision: 'allow-once',
        resolution: 'allow-once',
      });
      expect(rpcMock).toHaveBeenNthCalledWith(3, 'resolveConnectorGrant', {
        agentId: 'bot-1',
        entryId: 'entry-3',
        requestId: 'grant-uuid-3',
        decision: 'deny',
        resolution: 'skipped',
      });
      expect(rpcMock).toHaveBeenNthCalledWith(4, 'resolveVirtualCardApproval', {
        agentId: 'bot-1',
        entryId: 'entry-4',
        requestId: 'vc-uuid-4',
        decision: 'allow-once',
        resolution: 'approved',
      });
    } finally {
      (api as unknown as { transport: typeof prevTransport }).transport = prevTransport;
    }
  });

  it('chat-store resolves requestId from store entry and rolls back optimistic status on failure', async () => {
    const entry: ApprovalTranscriptEntry = {
      id: 'entry-apr-9',
      kind: 'approval',
      requestId: 'req-apr-9',
      approvalType: 'auto-review-approval',
      status: 'pending',
      title: 'Manual review',
      timestampMs: 1000,
    };
    useChatStore.setState({ entriesByAgent: { 'bot-9': [entry] } });

    const spy = vi.spyOn(api, 'resolveApproval').mockRejectedValueOnce(new Error('boom'));

    await expect(
      useChatStore.getState().resolveApproval('bot-9', 'entry-apr-9', 'auto-review-approval', 'allow-once'),
    ).rejects.toThrow('boom');

    expect(spy).toHaveBeenCalledWith({
      agentId: 'bot-9',
      entryId: 'entry-apr-9',
      approvalType: 'auto-review-approval',
      decision: 'allow-once',
      requestId: 'req-apr-9',
    });
    const after = useChatStore.getState().entriesByAgent['bot-9']?.[0] as ApprovalTranscriptEntry;
    expect(after.status).toBe('pending');
  });
});
