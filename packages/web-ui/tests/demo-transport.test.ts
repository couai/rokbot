import { describe, expect, it } from 'vitest';
import { createDemoDataset } from '@/demo/demo-fixtures';
import { DemoTransport } from '@/demo/DemoTransport';
import type { HostSseEnvelope } from '@rokbot/protocol';

describe('DemoTransport & demo fixtures', () => {
  it('contains zero Claude or Anthropic references in zh-CN and en fixtures', () => {
    for (const lang of ['zh-CN', 'en'] as const) {
      const ds = createDemoDataset(lang);
      const serialized = JSON.stringify(ds).toLowerCase();
      expect(serialized).not.toContain('claude');
      expect(serialized).not.toContain('anthropic');
    }
  });

  it('initializes authenticated demo account and returns 5 specialized agents', async () => {
    const t = new DemoTransport({ lang: 'zh-CN', enableBroadcastChannel: false });
    const acc = await t.init();
    expect(acc?.id).toBe('demo-account');
    expect(acc?.user?.role).toBe('admin');

    const agents = await t.rpc<Array<{ id: string; pendingAction?: unknown; isGroup?: boolean }>>('listAgents');
    expect(agents.map((a) => a.id)).toEqual(['nova', 'atlas', 'echo', 'forge', 'squad']);
    expect(agents.find((a) => a.id === 'atlas')?.pendingAction).toBeTruthy();
    expect(agents.find((a) => a.id === 'squad')?.isGroup).toBe(true);
    t.dispose();
  });

  it('exposes Canvas, pending approval, and voice call receipt transcripts', async () => {
    const t = new DemoTransport({ lang: 'en', enableBroadcastChannel: false });
    const nova = await t.rpc<{ entries: Array<{ canvas?: { id: string } }> }>('openAgentWindowed', { id: 'nova' });
    expect(nova.entries.some((e) => e.canvas?.id === 'cnv-demo-usage')).toBe(true);

    const atlas = await t.rpc<{ entries: Array<{ kind: string; status?: string }> }>('openAgentWindowed', { id: 'atlas' });
    expect(atlas.entries.some((e) => e.kind === 'approval' && e.status === 'pending')).toBe(true);

    const echo = await t.rpc<{ entries: Array<{ kind: string; message?: { type?: string } }> }>('openAgentWindowed', { id: 'echo' });
    expect(echo.entries.some((e) => e.kind === 'send-message' && e.message?.type === 'voice-call-receipt')).toBe(true);
    t.dispose();
  });

  it('supports approval resolution clearing pendingAction and canvas visibility toggling', async () => {
    const t = new DemoTransport({ lang: 'en', enableBroadcastChannel: false });
    const events: HostSseEnvelope[] = [];
    const unsub = t.subscribeEvents({ onEvent: (env) => events.push(env) });

    await t.rpc('resolveAutoReviewApproval', {
      agentId: 'atlas',
      entryId: 'atlas-approval-1',
      decision: 'allow',
    });
    const atlasAgent = await t.rpc<{ pendingAction?: unknown }>('getAgent', { id: 'atlas' });
    expect(atlasAgent.pendingAction).toBeNull();
    expect(events.some((e) => e.channel === 'transcript')).toBe(true);

    const visRes = await t.request<{ canvas: { visibility: string; publicUrl: string | null } }>({
      method: 'PUT',
      path: '/local/canvases/cnv-demo-usage/visibility',
      body: { visibility: 'public' },
    });
    expect(visRes.data.canvas.visibility).toBe('public');
    expect(visRes.data.canvas.publicUrl).toContain('cnv-demo-usage');

    unsub();
    t.dispose();
  });

  it('serves rich context items and proactive care endpoints', async () => {
    const t = new DemoTransport({ lang: 'zh-CN', enableBroadcastChannel: false });
    const ctx = await t.request<{ usedTokens: number; items: unknown[] }>({
      method: 'GET',
      path: '/local/context/nova?includeItems=1',
    });
    expect(ctx.data.usedTokens).toBeGreaterThan(0);
    expect(ctx.data.items.length).toBeGreaterThanOrEqual(4);

    const proactive = await t.request<{ enabled: boolean }>({
      method: 'GET',
      path: '/local/proactive/settings',
    });
    expect(proactive.data.enabled).toBe(true);

    const history = await t.request<{ items: unknown[] }>({
      method: 'GET',
      path: '/local/proactive/history?limit=10',
    });
    expect(history.data.items.length).toBeGreaterThanOrEqual(3);
    t.dispose();
  });

  it('streams assistant replies when sendPrompt is invoked', async () => {
    const t = new DemoTransport({ lang: 'en', enableBroadcastChannel: false });
    const events: HostSseEnvelope[] = [];
    const unsub = t.subscribeEvents({ onEvent: (env) => events.push(env) });

    await t.rpc('sendPrompt', { id: 'nova', prompt: 'Show me canvas status' });
    await new Promise((r) => setTimeout(r, 900));

    expect(events.some((e) => e.channel === 'agent-state')).toBe(true);
    const nova = await t.rpc<{ entries: Array<{ role?: string; content?: string }> }>('openAgentWindowed', { id: 'nova' });
    expect(nova.entries.some((e) => e.role === 'user' && e.content === 'Show me canvas status')).toBe(true);
    expect(nova.entries.length).toBeGreaterThanOrEqual(4);

    unsub();
    t.dispose();
  });
});
