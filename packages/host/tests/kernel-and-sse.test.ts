import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { HostHttpClient, normaliseTranscript, type TolerantTranscriptEntry } from '@rokbot/protocol';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { uuid } from '../src/util/ids.js';

describe('Kernel, Demo LLM, Groups, Approvals, Forms, SSE + Last-Event-ID', () => {
  let tmpDir: string;
  let server: HostServer;
  let token: string;
  let client: HostHttpClient;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-kernel-'));
    server = createHostServer({ dataDir: tmpDir, port: 0, forceDemoLlm: true, keepaliveMs: 1000 });
    server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
    await server.start(false);
    const paired = server.auth.pair(
      { deviceName: 'TestRunner', platform: 'desktop', clientDeviceId: 'test-1', password: 'password123' },
      server.url,
    );
    token = paired.token;
    client = new HostHttpClient({ baseUrl: server.url, token });
  });

  afterEach(async () => {
    await server.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('produces table+code, suppresses visible reasoning cards, tool-call+result, approval, form, image, and group multi-bot replies', async () => {
    // Seed historical reasoning/thinking rows to ensure query-layer filtering hides legacy rows too.
    server.db.appendTranscriptEntry('main', {
      kind: 'reasoning',
      id: 'rsn-legacy-1',
      content: 'legacy hidden thought',
      isStreaming: false,
      durationMs: 1000,
      timestampMs: Date.now() - 5000,
    });
    server.db.appendTranscriptEntry('main', {
      kind: 'thinking',
      id: 'thk-legacy-2',
      content: 'legacy thinking entry',
      timestampMs: Date.now() - 4000,
    });

    const sseReasoningEvents: unknown[] = [];
    const origPublish = server.bus.publish.bind(server.bus);
    server.bus.publish = (channel, payload, opts) => {
      if (channel === 'reasoning') sseReasoningEvents.push({ channel, payload });
      if (
        channel === 'transcript' &&
        (payload as { entry?: { kind?: string } })?.entry?.kind === 'reasoning'
      ) {
        sseReasoningEvents.push({ channel, payload });
      }
      return origPublish(channel, payload, opts);
    };

    // 1. Table + code (model emits reasoning internally, but transcript & SSE stay clean)
    try {
      await client.sendPrompt({ agentId: 'main', clientNonce: uuid(), prompt: 'think and show a table' });
      await server.kernel.drainAgent('main');
    } finally {
      server.bus.publish = origPublish;
    }
    expect(sseReasoningEvents).toHaveLength(0);
    const tail1 = await client.getAgentTranscriptTail({ id: 'main' });
    const kinds1 = tail1.entries.map((e) => e.kind);
    expect(kinds1).toContain('turn-started');
    expect(kinds1).not.toContain('reasoning');
    expect(kinds1).not.toContain('thinking');
    expect(kinds1).toContain('send-message');
    expect(kinds1).toContain('turn-ended');
    const win1 = await client.openAgentWindowed({ id: 'main', limit: 10 });
    expect(win1.entries.some((e) => e.kind === 'reasoning' || e.kind === 'thinking')).toBe(false);
    const textMsg = tail1.entries.find(
      (e) => e.kind === 'send-message' && (e as { message?: { type?: string } }).message?.type === 'text',
    ) as { message: { content: string } };
    expect(textMsg.message.content).toContain('| Service | Status |');
    expect(textMsg.message.content).toContain('```ts');

    // 2. Tool call + tool result
    await client.sendPrompt({ agentId: 'main', clientNonce: uuid(), prompt: 'use tool calc' });
    await server.kernel.drainAgent('main');
    const tail2 = await client.getAgentTranscriptTail({ id: 'main' });
    expect(tail2.entries.some((e) => e.kind === 'tool-call' && (e as { name?: string }).name === 'demo_calculator')).toBe(true);
    expect(tail2.entries.some((e) => e.kind === 'tool-result')).toBe(true);

    // 3. Approval card (30-min TTL) + resolution
    await client.sendPrompt({ agentId: 'main', clientNonce: uuid(), prompt: 'please approve this command' });
    await server.kernel.drainAgent('main');
    const tail3 = await client.getAgentTranscriptTail({ id: 'main' });
    const norm3 = normaliseTranscript(tail3.entries);
    const apr = norm3.find((e) => e.kind === 'approval') as { id: string; status: string; expiresAtMs?: number; approvalType: string };
    expect(apr).toBeTruthy();
    expect(apr.status).toBe('pending');
    expect(apr.expiresAtMs).toBeGreaterThan(Date.now() + 20 * 60_000);

    await client.resolveApproval({
      agentId: 'main',
      entryId: apr.id,
      approvalType: 'auto-review-approval',
      decision: 'allow',
    });
    const tail3After = normaliseTranscript((await client.getAgentTranscriptTail({ id: 'main' })).entries);
    const aprAfter = tail3After.find((e) => e.id === apr.id) as { status: string };
    expect(aprAfter.status).toBe('approved');

    // 4. Form card + submission
    await client.sendPrompt({ agentId: 'main', clientNonce: uuid(), prompt: 'show me a form' });
    await server.kernel.drainAgent('main');
    const norm4 = normaliseTranscript((await client.getAgentTranscriptTail({ id: 'main' })).entries);
    const form = norm4.find((e) => e.kind === 'form') as { id: string; resolved: boolean };
    expect(form).toBeTruthy();
    expect(form.resolved).toBe(false);
    await client.submitForm({ agentId: 'main', entryId: form.id, values: { env: 'staging', tag: 'v1.0.0' } });
    const formAfter = normaliseTranscript((await client.getAgentTranscriptTail({ id: 'main' })).entries).find(
      (e) => e.id === form.id,
    ) as { resolved: boolean };
    expect(formAfter.resolved).toBe(true);

    // 5. Image attachment + readAttachmentImage
    await client.sendPrompt({ agentId: 'main', clientNonce: uuid(), prompt: 'generate an image' });
    await server.kernel.drainAgent('main');
    const tail5 = (await client.getAgentTranscriptTail({ id: 'main' })).entries;
    const imgCard = tail5.find(
      (e) => e.kind === 'send-message' && (e as { message?: { type?: string } }).message?.type === 'image',
    ) as { message: { attachments: { path: string; mimeType: string }[] } };
    expect(imgCard).toBeTruthy();
    const imgPath = imgCard.message.attachments[0]!.path;
    const imgData = await client.readAttachmentImage(imgPath);
    expect(imgData.dataUrl.startsWith('data:image/png;base64,')).toBe(true);

    // 6. Group chat multi-bot reply
    const b1 = await client.createAgent({ name: 'Alpha' });
    const b2 = await client.createAgent({ name: 'Beta' });
    const grp = await client.createGroup({ name: 'Squad', memberAgentIds: [b1.agent.id, b2.agent.id] });
    await client.sendPrompt({ agentId: grp.agent.id, clientNonce: uuid(), prompt: 'Hello group' });
    await server.kernel.drainAgent(grp.agent.id);
    const grpTail = (await client.getAgentTranscriptTail({ id: grp.agent.id })).entries;
    const authorIds = new Set(
      grpTail
        .filter((e) => e.kind === 'send-message')
        .map((e) => (e as { author?: { id?: string } }).author?.id)
        .filter(Boolean),
    );
    expect(authorIds.has(b1.agent.id)).toBe(true);
    expect(authorIds.has(b2.agent.id)).toBe(true);
  });

  it('handles clientNonce idempotency, interruptAgentRun, ordered sends, context compact, and SSE Last-Event-ID replay', async () => {
    // 1. Idempotency
    const nonce = uuid();
    const r1 = await client.sendPrompt({ agentId: 'main', clientNonce: nonce, prompt: 'ping once' });
    const r2 = await client.sendPrompt({ agentId: 'main', clientNonce: nonce, prompt: 'ping once' });
    expect(r1.accepted).toBe(true);
    expect(r2.accepted).toBe(true);
    const st = await client.promptAcceptanceStatus(nonce, 'main');
    expect(st.accepted).toBe(true);
    await server.kernel.drainAgent('main');
    const tail = (await client.getAgentTranscriptTail({ id: 'main' })).entries;
    expect(tail.filter((e) => e.kind === 'message' && (e as { role?: string }).role === 'user').length).toBe(1);

    // 2. SSE connection + Last-Event-ID replay
    const ac1 = new AbortController();
    const sse1 = await fetch(`${server.url}/events?channels=transcript,box-disk-pressure`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: ac1.signal,
    });
    expect(sse1.status).toBe(200);
    const reader1 = sse1.body!.getReader();
    const dec = new TextDecoder();
    let initialChunk = '';
    while (!initialChunk.includes('box-disk-pressure')) {
      const { value } = await reader1.read();
      initialChunk += dec.decode(value, { stream: true });
    }
    expect(initialChunk).toContain('retry: 1000');
    const idMatches = [...initialChunk.matchAll(/^id:\s*(\S+)$/gm)];
    const lastId = idMatches[idMatches.length - 1]![1]!;
    ac1.abort();

    // Emit events while disconnected
    await client.sendPrompt({ agentId: 'main', clientNonce: uuid(), prompt: 'missed while offline' });
    await server.kernel.drainAgent('main');

    // Reconnect with Last-Event-ID and verify missed transcript frames replay
    const ac2 = new AbortController();
    const sse2 = await fetch(`${server.url}/events?channels=transcript`, {
      headers: { Authorization: `Bearer ${token}`, 'Last-Event-ID': lastId },
      signal: ac2.signal,
    });
    const reader2 = sse2.body!.getReader();
    let replayed = '';
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline && !replayed.includes('missed while offline')) {
      const { value, done } = await reader2.read();
      if (done) break;
      replayed += dec.decode(value, { stream: true });
    }
    ac2.abort();
    expect(replayed).toContain('missed while offline');

    // 3. Interrupt slow run
    await client.sendPrompt({ agentId: 'main', clientNonce: uuid(), prompt: 'slow streaming run' });
    await new Promise((r) => setTimeout(r, 120));
    const intr = await client.interruptAgentRun('main');
    expect(intr.accepted).toBe(true);
    await server.kernel.drainAgent('main');
    const tailAfterAbort = (await client.getAgentTranscriptTail({ id: 'main' })).entries;
    const lastEnded = [...tailAfterAbort].reverse().find((e) => e.kind === 'turn-ended') as { status?: string };
    expect(lastEnded.status).toBe('interrupted');

    // 4. Context inspect & compact
    const ctxRes = await fetch(`${server.url}/local/context/main?includeItems=1`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(ctxRes.status).toBe(200);
    const ctxJson = (await ctxRes.json()) as { usedTokens: number; items: TolerantTranscriptEntry[] };
    expect(ctxJson.usedTokens).toBeGreaterThan(0);
    expect(ctxJson.items.length).toBeGreaterThan(0);

    const cmpRes = await fetch(`${server.url}/local/context/main/compact`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(cmpRes.status).toBe(200);
    expect(((await cmpRes.json()) as { ok: boolean }).ok).toBe(true);
  });

  it('openAgentWindowed counts visible chat messages rather than trailing tool-call/tool-result rows', async () => {
    const baseTs = Date.now() - 100_000;
    for (let i = 1; i <= 25; i += 1) {
      server.db.appendTranscriptEntry('main', {
        kind: i % 2 === 1 ? 'message' : 'send-message',
        id: `vis-${i}`,
        ...(i % 2 === 1
          ? { role: 'user', content: `user msg ${i}` }
          : { message: { type: 'text', content: `bot msg ${i}` } }),
        timestampMs: baseTs + i * 1000,
      });
    }
    for (let i = 1; i <= 45; i += 1) {
      server.db.appendTranscriptEntry('main', {
        kind: 'tool-call',
        id: `tc-heavy-${i}`,
        toolCallId: `call-heavy-${i}`,
        name: 'box_exec',
        input: { command: `echo ${i}` },
        status: 'done',
        timestampMs: baseTs + 30_000 + i * 100,
      });
      server.db.appendTranscriptEntry('main', {
        kind: 'tool-result',
        id: `tr-heavy-${i}`,
        toolCallId: `call-heavy-${i}`,
        output: { stdout: `ok ${i}` },
        isError: false,
        timestampMs: baseTs + 30_050 + i * 100,
      });
    }

    const win = await client.openAgentWindowed({ id: 'main', limit: 20 });
    const visible = win.entries.filter((e) => e.kind === 'message' || e.kind === 'send-message');
    const tools = win.entries.filter((e) => e.kind === 'tool-call' || e.kind === 'tool-result');
    expect(visible).toHaveLength(20);
    expect(tools.length).toBeLessThanOrEqual(16);
    expect(win.nextBeforeSeq).toBeTypeOf('number');
    // Verify sidebar preview fallback also preserves the latest visible message across heavy tool turns
    const rec = server.db.getAgentRecord('main')!;
    const summary = server.db.toAgentSummary(rec, true);
    expect(summary.lastMessagePreview).toBe('user msg 25');
  });
});
