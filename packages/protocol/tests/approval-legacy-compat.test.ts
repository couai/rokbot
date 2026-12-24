import { describe, expect, it } from 'vitest';
import { HostHttpClient, normaliseTranscriptEntry } from '../src/index.js';

describe('approval legacy host compatibility', () => {
  it('normalises approval.requestId and falls back to approval.summary as title', () => {
    const entry = normaliseTranscriptEntry({
      kind: 'send-message',
      id: 'entry-101',
      seq: 10,
      timestampMs: 1_700_000_000_000,
      message: {
        type: 'auto-review-approval',
        approval: {
          requestId: 'req-uuid-999',
          status: 'pending',
          summary: 'Download proxy core',
          command: 'curl -sS https://example.com',
        },
      },
    }) as Record<string, unknown>;

    expect(entry.kind).toBe('approval');
    expect(entry.requestId).toBe('req-uuid-999');
    expect(entry.title).toBe('Download proxy core');
  });

  it('sends requestId, decision, and exact legacy resolution for each approval type', async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      calls.push({
        url: String(input),
        body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
      });
      return new Response('null', { status: 200, headers: { 'content-type': 'application/json' } });
    };

    const client = new HostHttpClient({
      baseUrl: 'http://127.0.0.1:18080',
      token: 'tok-1',
      fetchImpl,
    });

    await client.resolveApproval({
      agentId: 'bot-1',
      entryId: 'entry-1',
      requestId: 'req-1',
      approvalType: 'auto-review-approval',
      decision: 'allow-once',
    });
    await client.resolveApproval({
      agentId: 'bot-1',
      entryId: 'entry-1',
      requestId: 'req-1',
      approvalType: 'auto-review-approval',
      decision: 'always',
    });
    await client.resolveApproval({
      agentId: 'bot-1',
      entryId: 'entry-2',
      requestId: 'ask-2',
      approvalType: 'local-tool-permission',
      decision: 'allow',
    });
    await client.resolveApproval({
      agentId: 'bot-1',
      entryId: 'entry-3',
      requestId: 'grant-3',
      approvalType: 'connector-grant',
      decision: 'always',
    });

    expect(calls[0]?.body).toEqual({
      agentId: 'bot-1',
      entryId: 'entry-1',
      requestId: 'req-1',
      decision: 'allow',
      resolution: 'approved',
    });
    expect(calls[1]?.body).toEqual({
      agentId: 'bot-1',
      entryId: 'entry-1',
      requestId: 'req-1',
      decision: 'always',
      resolution: 'always',
    });
    expect(calls[2]?.body).toEqual({
      agentId: 'bot-1',
      entryId: 'entry-2',
      requestId: 'ask-2',
      decision: 'allow-once',
      resolution: 'allow-once',
    });
    expect(calls[3]?.body).toEqual({
      agentId: 'bot-1',
      entryId: 'entry-3',
      requestId: 'grant-3',
      decision: 'always',
      resolution: 'always_this_bot',
    });
  });
});
