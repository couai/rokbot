import { describe, expect, it } from 'vitest';
import {
  buildDemoUsageReport,
  createDemoDataset,
  DEMO_DUAL_BRAIN_030,
  DEMO_INCOMING_CALL_030,
  DEMO_MULTI_THREAD_CONTEXT_030,
  DEMO_TEACH_030,
  DEMO_USAGE_030,
} from '@/demo/demo-fixtures';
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

  it('upgrades demo strings to RokBot 0.3 with zero RokBot 2.0 references', () => {
    for (const lang of ['zh-CN', 'en'] as const) {
      const ds = createDemoDataset(lang);
      const serialized = JSON.stringify(ds);
      expect(serialized).not.toContain('RokBot 2.0');
      expect(serialized).not.toContain('v0.1.31');
      expect(serialized).toContain('RokBot 0.3');
    }
  });

  it('provides RokBot 0.3 incoming-call, teach-demo, and usage analytics fixtures', () => {
    expect(DEMO_INCOMING_CALL_030.agentNameZh).toBe('研发助手');
    expect(DEMO_INCOMING_CALL_030.agentNameEn).toBe('Cody');
    expect(DEMO_INCOMING_CALL_030.zeroDroppedPillZh).toBe('前几个字不漏');
    expect(DEMO_INCOMING_CALL_030.zeroDroppedPillEn).toBe('Zero dropped words');

    expect(DEMO_TEACH_030.steps).toHaveLength(3);
    expect(DEMO_TEACH_030.memoryRecallPct).toBe('6.8%');

    expect(DEMO_USAGE_030.cacheHitRatePct).toBe(99.1);
    expect(DEMO_USAGE_030.ttftSeconds).toBe(0.3);
    const totalShare = DEMO_USAGE_030.roles.reduce((acc, r) => acc + r.pct, 0);
    expect(totalShare).toBe(100);

    const report = buildDemoUsageReport('today');
    expect(report.totals.cacheHitRate).toBe(0.991);
    expect(report.totals.avgTtftMs).toBe(300);
  });

  it('supports dual-brain suggestions and instant 191ms sidecar routing replies', async () => {
    const t = new DemoTransport({ lang: 'zh-CN', enableBroadcastChannel: false });
    t.setDualBrainActive(true);
    t.setDualBrainStep(1);

    const suggRes = await t.request<{ suggestions: Array<{ text: string }> }>({
      method: 'POST',
      path: '/local/suggestions',
      body: { agentId: 'nova' },
    });
    expect(suggRes.data.suggestions[0]?.text).toBe(DEMO_DUAL_BRAIN_030.progressChipZh);

    await t.rpc('sendPrompt', { id: 'nova', prompt: '进展如何' });
    await new Promise((r) => setTimeout(r, 320));
    const nova = await t.rpc<{ entries: Array<{ role?: string; content?: string }> }>('openAgentWindowed', { id: 'nova' });
    const latest = nova.entries[nova.entries.length - 1];
    expect(latest?.role).toBe('assistant');
    expect(latest?.content).toContain('191ms 分流');
    expect(latest?.content).toContain('星云商城 v3.0');
    expect(latest?.content).toContain('64%');

    await t.rpc('sendPrompt', { id: 'nova', prompt: '顺便帮我拟个发布会标题' });
    await new Promise((r) => setTimeout(r, 320));
    const afterCasual = await t.rpc<{ entries: Array<{ role?: string; content?: string }> }>('openAgentWindowed', { id: 'nova' });
    expect(afterCasual.entries[afterCasual.entries.length - 1]?.content).toContain('191ms 分流');

    t.dispose();
  });

  it('supports multi-thread context windows with scoped compaction', async () => {
    const t = new DemoTransport({ lang: 'en', enableBroadcastChannel: false });
    const before = await t.request<{
      threads: Record<'main' | 'worker', { usedTokens: number }>;
    }>({
      method: 'GET',
      path: '/local/context/nova?includeItems=1',
    });
    expect(before.data.threads.main.usedTokens).toBe(DEMO_MULTI_THREAD_CONTEXT_030.main.usedTokens);
    expect(before.data.threads.worker.usedTokens).toBe(DEMO_MULTI_THREAD_CONTEXT_030.worker.usedTokens);

    const compactRes = await t.request<{
      compacted: boolean;
      thread: string;
      threads: Record<'main' | 'worker', { usedTokens: number }>;
    }>({
      method: 'POST',
      path: '/local/context/nova/compact?thread=worker',
    });
    expect(compactRes.data.compacted).toBe(true);
    expect(compactRes.data.thread).toBe('worker');
    expect(compactRes.data.threads.worker.usedTokens).toBeLessThan(
      DEMO_MULTI_THREAD_CONTEXT_030.worker.usedTokens,
    );
    expect(compactRes.data.threads.main.usedTokens).toBe(
      DEMO_MULTI_THREAD_CONTEXT_030.main.usedTokens,
    );
    t.dispose();
  });

  it('acknowledges respondIncomingCall RPC cleanly in demo mode', async () => {
    const t = new DemoTransport({ lang: 'en', enableBroadcastChannel: false });
    const res = await t.rpc<{ ok: boolean; decision: string }>('respondIncomingCall', {
      callId: DEMO_INCOMING_CALL_030.callId,
      decision: 'accept',
    });
    expect(res.ok).toBe(true);
    expect(res.decision).toBe('accept');
    t.dispose();
  });
});
