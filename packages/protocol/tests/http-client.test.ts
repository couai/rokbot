import { describe, expect, it } from 'vitest';
import {
  GOLDEN_CANVASES,
  GOLDEN_GROUP_CHAT,
  GOLDEN_PLUGINS,
  GOLDEN_TRANSCRIPT_ENTRIES,
  GOLDEN_USAGE_REPORT,
  GOLDEN_VOICE,
  HostApiError,
  HostHttpClient,
} from '../src/index.js';

interface RecordedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

function createMockFetch(
  handler: (req: RecordedRequest) => { status: number; body: unknown },
): { fetchImpl: typeof fetch; requests: RecordedRequest[] } {
  const requests: RecordedRequest[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const headers: Record<string, string> = {};
    if (init?.headers) {
      const h = new Headers(init.headers);
      h.forEach((v, k) => {
        headers[k.toLowerCase()] = v;
      });
    }
    let body: unknown = undefined;
    if (typeof init?.body === 'string' && init.body.length > 0) {
      body = JSON.parse(init.body);
    }
    const recorded: RecordedRequest = {
      url,
      method: init?.method ?? 'GET',
      headers,
      body,
    };
    requests.push(recorded);
    const res = handler(recorded);
    return new Response(res.body === null ? '' : JSON.stringify(res.body), {
      status: res.status,
      headers: { 'Content-Type': 'application/json' },
    });
  };
  return { fetchImpl, requests };
}

describe('HostHttpClient', () => {
  it('handles pairing without auth and attaches Bearer + slim-avatars headers on RPCs', async () => {
    const { fetchImpl, requests } = createMockFetch((req) => {
      if (req.url.endsWith('/health')) {
        return { status: 200, body: { ok: true, initialized: true } };
      }
      if (req.url.endsWith('/connect/login') || req.url.endsWith('/connect/pair')) {
        return {
          status: 201,
          body: {
            deviceId: 'dev-1',
            token: 'tok-secret',
            gatewayUrl: 'http://127.0.0.1:18080',
            notificationUrl: 'http://127.0.0.1:18080/notifications/events',
          },
        };
      }
      if (req.url.endsWith('/api/listAgents')) {
        return { status: 200, body: [GOLDEN_GROUP_CHAT.group] };
      }
      if (req.url.endsWith('/api/openAgentWindowed')) {
        return {
          status: 200,
          body: { entries: GOLDEN_TRANSCRIPT_ENTRIES, nextBeforeSeq: null, threadCounts: {} },
        };
      }
      if (req.url.includes('/local/usage/report')) {
        return { status: 200, body: GOLDEN_USAGE_REPORT };
      }
      if (req.url.endsWith('/local/plugins')) {
        return { status: 200, body: GOLDEN_PLUGINS.list };
      }
      if (req.url.includes('/local/canvases')) {
        return { status: 200, body: GOLDEN_CANVASES };
      }
      if (req.url.endsWith('/local/voice/session')) {
        return { status: 200, body: GOLDEN_VOICE.session };
      }
      return { status: 404, body: { error: 'Not found' } };
    });

    const client = new HostHttpClient({
      baseUrl: 'http://127.0.0.1:18080/',
      clientLabel: 'rokbot-native-test',
      fetchImpl,
    });

    const health = await client.health();
    expect(health.ok).toBe(true);
    expect(requests[0]?.headers.authorization).toBeUndefined();

    const paired = await client.login({
      deviceName: 'Test Phone',
      platform: 'ios',
      username: 'admin',
      password: 'secret-password',
    });
    client.setToken(paired.token);

    const agents = await client.listAgents();
    expect(agents).toHaveLength(1);
    expect(requests[2]?.headers.authorization).toBe('Bearer tok-secret');
    expect(requests[2]?.headers['x-sand-slim-avatars']).toBe('1');
    expect(requests[2]?.headers['x-rokbot-client']).toBe('rokbot-native-test');

    const transcript = await client.openAgentWindowed({ id: 'group-release-ops', limit: 50 });
    expect(transcript.entries).toHaveLength(14);

    const usage = await client.getUsageReport({ range: '7d', timeZone: 'UTC' });
    expect(usage.totals.requests).toBe(12);
    expect(requests[4]?.url).toContain('range=7d');

    const plugins = await client.listPlugins();
    expect(plugins.machines[0]?.machineId).toBe('mac-studio-e2e');

    const canvases = await client.listCanvases('agent-default');
    expect(canvases.canvases[0]?.visibility).toBe('public');

    const voice = await client.createVoiceSession({ agentId: 'agent-default' });
    expect(voice.clientSecret).toBe(GOLDEN_VOICE.session.clientSecret);
  });

  it('throws HostApiError with status and code on HTTP errors', async () => {
    const { fetchImpl } = createMockFetch(() => ({
      status: 403,
      body: { error: 'Admin password required', code: 'admin-auth-required' },
    }));

    const client = new HostHttpClient({
      baseUrl: 'http://127.0.0.1:18080',
      token: 'tok-1',
      fetchImpl,
    });

    await expect(client.getModelConfig()).rejects.toSatisfy((err: unknown) => {
      return (
        err instanceof HostApiError &&
        err.status === 403 &&
        err.code === 'admin-auth-required' &&
        err.message === 'Admin password required'
      );
    });
  });

  it('supports legacy {agents} listAgents, resolveApproval dispatch, and markAgentRead/Viewed', async () => {
    const { fetchImpl, requests } = createMockFetch((req) => {
      if (req.url.endsWith('/api/listAgents')) {
        return { status: 200, body: { agents: [GOLDEN_GROUP_CHAT.group] } };
      }
      return { status: 200, body: null };
    });

    const client = new HostHttpClient({
      baseUrl: 'http://127.0.0.1:18080',
      token: 'tok-1',
      fetchImpl,
    });

    const agents = await client.listAgents();
    expect(agents).toHaveLength(1);

    await client.resolveApproval({
      agentId: 'agent-default',
      entryId: 'entry-7',
      approvalType: 'local-tool-permission',
      decision: 'allow-once',
    });
    expect(requests[1]?.url.endsWith('/api/resolveLocalToolPermission')).toBe(true);

    await client.markAgentRead('agent-default');
    await client.markAgentViewed('agent-default');
    expect(requests[2]?.url.endsWith('/api/markAgentRead')).toBe(true);
    expect(requests[3]?.url.endsWith('/api/markAgentViewed')).toBe(true);
  });
});
