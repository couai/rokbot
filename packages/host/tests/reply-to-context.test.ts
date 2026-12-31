import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HostHttpClient } from '@rokbot/protocol';
import { startMockLlmServer } from '../benchmarks/mock-llm-server.js';
import { stablePrefixMessageDigest } from '../src/kernel/context-planner.js';
import { MAX_REPLY_CONTEXT_EXCERPT_CHARS, UNAVAILABLE_REPLY_CONTEXT } from '../src/kernel/reply-context.js';
import type { ChatMessage } from '../src/kernel/providers/types.js';
import { createHostServer, type HostServer } from '../src/server/app.js';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

async function setupDemoHost() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-reply-ctx-'));
  const server: HostServer = createHostServer({ dataDir: dir, port: 0, forceDemoLlm: true });
  const admin = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
  await server.start(false);
  cleanups.push(async () => {
    await server.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const speaker = server.db.getAgentRecord('main')!;
  const login = server.auth.login(
    { deviceName: 'Test', platform: 'desktop', clientDeviceId: 'reply-ctx-1', username: 'admin', password: 'password123' },
    server.url,
  );
  const client = new HostHttpClient({ baseUrl: server.url, token: login.token });
  const buildHistory = (
    server.kernel as unknown as {
      buildChatHistory: (
        id: string,
        ag: typeof speaker,
        opts?: Record<string, unknown>,
      ) => ChatMessage[];
    }
  ).buildChatHistory.bind(server.kernel);
  return { server, adminUserId: admin.id, speaker, client, buildHistory };
}

async function setupMockLlmHost() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-reply-llm-'));
  const mock = await startMockLlmServer();
  const server: HostServer = createHostServer({ dataDir: dir, port: 0, forceDemoLlm: false });
  const admin = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
  server.db.saveModelConfig({
    version: 1,
    providers: [{ id: 'p', name: 'Mock', apiFormat: 'openai', baseUrl: mock.url, apiKey: 'test' }],
    profiles: [{ id: 'model', name: 'Model', providerId: 'p', model: 'local', contextWindowTokens: 32_000, summaryThresholdTokens: 0 }],
    defaultRoute: { profileId: 'model', effort: 'default', fallbacks: [] },
    botRoutes: {},
    botVoiceRoutes: {},
    scenarioRoutes: {},
  });
  server.router.reloadFromDb();
  await server.start(false);
  cleanups.push(async () => {
    await server.stop();
    await mock.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { server, mock, userId: admin.id };
}

describe('replyTo quoted message context injection', () => {
  it('injects quoted user message content into model context end-to-end (real Mac Mini repro)', async () => {
    const { server, mock, userId } = await setupMockLlmHost();
    const requests: Array<Array<{ role: string; content: unknown }>> = [];
    mock.setScript((body) => {
      requests.push(body.messages as Array<{ role: string; content: unknown }>);
      return { text: '已查到：Mac Mini 上的 host 当前版本为 0.3.5。' };
    });

    server.kernel.sendPrompt({
      agentId: 'main',
      userId,
      clientNonce: 'nonce-orig',
      prompt: '检查一下 Mac Mini 上的 host 更新了吗',
    });
    await server.kernel.drainAgent('main');

    const entries = server.db.getTranscriptTail('main', undefined, 20).entries;
    const origUser = entries.find((e) => e.kind === 'message' && e.role === 'user')!;
    expect(origUser?.id).toBeTruthy();

    server.kernel.sendPrompt({
      agentId: 'main',
      userId,
      clientNonce: 'nonce-quote',
      prompt: '这个呢',
      replyTo: origUser.id,
    });
    await server.kernel.drainAgent('main');

    expect(requests.length).toBe(2);
    const secondReqUserMsgs = requests[1]!.filter((m) => m.role === 'user');
    const lastUserContent = String(secondReqUserMsgs.at(-1)?.content ?? '');
    expect(lastUserContent).toContain('这个呢');
    expect(lastUserContent).toContain('[引用 user: 检查一下 Mac Mini 上的 host 更新了吗]');
  });

  it('handles quoting assistant send-message, <think> stripping, and group author names', async () => {
    const { server, adminUserId, client, buildHistory } = await setupDemoHost();
    const bot = server.db.getAgentRecord((await client.createAgent({ name: 'Alice' })).agent.id)!;
    const bob = server.db.getAgentRecord((await client.createAgent({ name: 'Bob' })).agent.id)!;
    const grp = (await client.createGroup({ name: 'Team Room', memberAgentIds: [bot.id, bob.id] })).agent;

    const now = Date.now();
    server.db.appendTranscriptEntry(grp.id, {
      kind: 'send-message',
      id: 'send-a1',
      author: { id: bot.id, name: 'Alice', kind: 'agent' },
      streaming: false,
      message: { type: 'text', content: '<think>private</think>Deployment v0.3.5 succeeded on macmini.' },
      timestampMs: now,
    });
    server.db.appendTranscriptEntry(grp.id, {
      kind: 'message',
      id: 'user-q1',
      role: 'user',
      content: 'Which commit?',
      replyTo: 'send-a1',
      timestampMs: now + 10,
    });

    const msgs = buildHistory(grp.id, bot, { role: 'parent', userId: adminUserId });
    const lastUser = msgs.filter((m) => m.role === 'user').at(-1)!;
    expect(lastUser.content).toContain('Which commit?');
    expect(lastUser.content).toContain('[引用 Alice (assistant): Deployment v0.3.5 succeeded on macmini.]');
    expect(lastUser.content).not.toContain('<think>');
  });

  it('truncates long quoted messages safely and degrades cleanly when deleted or branched', async () => {
    const { server, adminUserId, speaker, buildHistory } = await setupDemoHost();
    const now = Date.now();
    const longContent = '长内容测试🚀'.repeat(120);

    server.db.appendTranscriptEntry('main', {
      kind: 'message',
      id: 'user-long',
      role: 'user',
      content: longContent,
      timestampMs: now,
    });
    server.db.appendTranscriptEntry('main', {
      kind: 'message',
      id: 'user-deleted-target',
      role: 'user',
      content: 'Soon to be deleted',
      timestampMs: now + 1,
    });
    server.db.appendTranscriptEntry('main', {
      kind: 'message',
      id: 'user-branched-target',
      role: 'user',
      content: 'Branched away',
      branched: true,
      timestampMs: now + 2,
    });

    server.db.appendTranscriptEntry('main', {
      kind: 'message',
      id: 'user-reply-long',
      role: 'user',
      content: 'Summarize this',
      replyTo: 'user-long',
      timestampMs: now + 10,
    });
    server.db.appendTranscriptEntry('main', {
      kind: 'message',
      id: 'user-reply-deleted',
      role: 'user',
      content: 'Follow-up on deleted',
      replyTo: 'user-deleted-target',
      timestampMs: now + 20,
    });
    server.db.appendTranscriptEntry('main', {
      kind: 'message',
      id: 'user-reply-branched',
      role: 'user',
      content: 'Follow-up on branched',
      replyTo: 'user-branched-target',
      timestampMs: now + 30,
    });

    server.db.deleteTranscriptEntries('main', ['user-deleted-target']);

    const msgs = buildHistory('main', speaker, { role: 'parent', userId: adminUserId });
    const userMsgs = msgs.filter((m) => m.role === 'user').map((m) => String(m.content));

    const longReply = userMsgs.find((c) => c.includes('Summarize this'))!;
    expect(longReply).toContain('[引用 user: ');
    expect(longReply).toContain('…]');
    const excerptMatch = longReply.match(/\[引用 user: ([\s\S]+)\]/);
    expect(excerptMatch?.[1]?.length).toBeLessThanOrEqual(MAX_REPLY_CONTEXT_EXCERPT_CHARS);

    const deletedReply = userMsgs.find((c) => c.includes('Follow-up on deleted'))!;
    expect(deletedReply).toContain(UNAVAILABLE_REPLY_CONTEXT);

    const branchedReply = userMsgs.find((c) => c.includes('Follow-up on branched'))!;
    expect(branchedReply).toContain(UNAVAILABLE_REPLY_CONTEXT);
  });

  it('supports quoting attachment-only messages and attachment-only replies with replyTo', async () => {
    const { server, adminUserId, speaker, buildHistory } = await setupDemoHost();
    const attDir = path.join(server.db.agentsDir, 'main', 'attachments');
    fs.mkdirSync(attDir, { recursive: true });
    const targetFile = path.join(attDir, 'report.txt');
    const replyFile = path.join(attDir, 'followup.txt');
    fs.writeFileSync(targetFile, 'Original report details', 'utf8');
    fs.writeFileSync(replyFile, 'Followup note', 'utf8');

    server.kernel.sendPrompt({
      agentId: 'main',
      userId: adminUserId,
      clientNonce: 'nonce-att-orig',
      prompt: '',
      attachmentPaths: [targetFile],
      attachmentNames: ['report.txt'],
    });
    await server.kernel.drainAgent('main');

    const origAttEntry = server.db
      .getTranscriptTail('main', undefined, 10)
      .entries.find((e) => e.kind === 'user-attachment')!;
    expect(origAttEntry?.id).toBeTruthy();

    // Attachment-only reply quoting the previous attachment-only message
    server.kernel.sendPrompt({
      agentId: 'main',
      userId: adminUserId,
      clientNonce: 'nonce-att-reply',
      prompt: '',
      attachmentPaths: [replyFile],
      attachmentNames: ['followup.txt'],
      replyTo: origAttEntry.id,
    });
    await server.kernel.drainAgent('main');

    const msgs = buildHistory('main', speaker, { role: 'parent', userId: adminUserId });
    const lastUser = msgs.filter((m) => m.role === 'user').at(-1)!;
    expect(String(lastUser.content)).toContain('[引用 user: [附件: report.txt]]');
    expect(String(lastUser.content)).toContain('Followup note');
  });

  it('preserves prompt cache prefix stability even after compaction or window slide, and respects admission fingerprint', async () => {
    const { server, mock, userId } = await setupMockLlmHost();
    const requests: Array<Array<{ role: string; content: unknown }>> = [];
    mock.setScript((body) => {
      requests.push(body.messages as Array<{ role: string; content: unknown }>);
      return { text: 'Ack' };
    });

    server.kernel.sendPrompt({
      agentId: 'main',
      userId,
      clientNonce: 'nonce-cache-1',
      prompt: 'Target message before compaction',
    });
    await server.kernel.drainAgent('main');
    const origEntry = server.db.getTranscriptTail('main', undefined, 10).entries.find((e) => e.kind === 'message' && e.role === 'user')!;

    // Admission fingerprint rejects mismatched replyTo on same clientNonce, accepts identical replay
    expect(() =>
      server.kernel.sendPrompt({
        agentId: 'main',
        userId,
        clientNonce: 'nonce-cache-2',
        prompt: 'Compare this',
        replyTo: origEntry.id,
      }),
    ).not.toThrow();
    await server.kernel.drainAgent('main');

    // Idempotent replay with same replyTo succeeds
    expect(
      server.kernel.sendPrompt({
        agentId: 'main',
        userId,
        clientNonce: 'nonce-cache-2',
        prompt: 'Compare this',
        replyTo: origEntry.id,
      }),
    ).toMatchObject({ accepted: true });

    // Conflict when clientNonce reused with different replyTo
    expect(() =>
      server.kernel.sendPrompt({
        agentId: 'main',
        userId,
        clientNonce: 'nonce-cache-2',
        prompt: 'Compare this',
        replyTo: 'other-entry-id',
      }),
    ).toThrow(/conflict|payload/i);

    const speaker = server.db.getAgentRecord('main')!;
    const buildHistory = (
      server.kernel as unknown as {
        buildChatHistory: (id: string, ag: typeof speaker, opts?: Record<string, unknown>) => ChatMessage[];
      }
    ).buildChatHistory.bind(server.kernel);

    const beforeMsgs = buildHistory('main', speaker, {
      role: 'parent',
      userId,
      includeUserTimestamps: true,
      pinSystemBaseline: true,
    });
    const quotedMsgBefore = beforeMsgs.find(
      (m) => m.role === 'user' && String(m.content).includes('Compare this'),
    )!;
    expect(String(quotedMsgBefore.content)).toContain('[引用 user: Target message before compaction]');
    const digestBefore = stablePrefixMessageDigest(quotedMsgBefore);

    // Compact through origEntry.seq so origEntry leaves the active slice window, while the quoting message stays active
    server.db.appendTranscriptEntry('main', {
      kind: 'context-compaction',
      id: 'cmp-1',
      summary: 'Earlier turn compacted',
      compactedThroughSeq: origEntry.seq!,
      timestampMs: Date.now(),
    });

    const afterMsgs = buildHistory('main', speaker, {
      role: 'parent',
      userId,
      includeUserTimestamps: true,
      pinSystemBaseline: true,
    });
    const quotedMsgAfter = afterMsgs.find(
      (m) => m.role === 'user' && String(m.content).includes('Compare this'),
    )!;
    expect(stablePrefixMessageDigest(quotedMsgAfter)).toBe(digestBefore);

    // Turn 3 right after compaction sees a compacted boundary; Turn 4 after that is warm-append
    server.kernel.sendPrompt({
      agentId: 'main',
      userId,
      clientNonce: 'nonce-cache-3',
      prompt: 'Third turn',
    });
    await server.kernel.drainAgent('main');
    expect(server.kernel.inspectContext('main').promptCache).toMatchObject({ status: 'compacted' });

    server.kernel.sendPrompt({
      agentId: 'main',
      userId,
      clientNonce: 'nonce-cache-4',
      prompt: 'Fourth turn',
    });
    await server.kernel.drainAgent('main');
    expect(server.kernel.inspectContext('main').promptCache).toMatchObject({ status: 'warm-append' });
  });

  it('injects quoted context when a quote-reply arrives as a mid-turn steer', async () => {
    const { server, mock, userId } = await setupMockLlmHost();
    const seenMessages: Array<Array<{ role: string; content: unknown }>> = [];
    let step = 0;

    server.kernel.sendPrompt({
      agentId: 'main',
      userId,
      clientNonce: 'nonce-steer-target',
      prompt: 'Mac Mini host service version is 0.3.5',
    });
    await server.kernel.drainAgent('main');
    const targetEntry = server.db
      .getTranscriptTail('main', undefined, 10)
      .entries.find((e) => e.kind === 'message' && e.role === 'user')!;

    let releaseFirstCall!: () => void;
    const firstCallStarted = new Promise<void>((resolve) => {
      const gate = new Promise<void>((res) => {
        releaseFirstCall = res;
      });
      mock.setScript(async (body) => {
        seenMessages.push(body.messages as Array<{ role: string; content: unknown }>);
        step += 1;
        if (step === 1) {
          resolve();
          await gate;
          return { toolCalls: [{ id: 'tc-steer', name: 'ListNotes', arguments: {} }] };
        }
        return { text: 'Updated answer considering quoted Mac Mini host version.' };
      });
    });

    server.kernel.sendPrompt({
      agentId: 'main',
      userId,
      clientNonce: 'nonce-steer-main',
      prompt: 'Start checking status',
    });
    await firstCallStarted;

    // Send a quote-reply while step 1 is still running so it enters TurnSteerController
    server.kernel.sendPrompt({
      agentId: 'main',
      userId,
      clientNonce: 'nonce-steer-quote',
      prompt: '这个版本对吗',
      replyTo: targetEntry.id,
    });
    releaseFirstCall();
    await server.kernel.drainAgent('main');

    const step2Msgs = seenMessages.find((msgs) =>
      msgs.some((m) => m.role === 'user' && String(m.content).includes('这个版本对吗')),
    );
    expect(step2Msgs).toBeDefined();
    const steeredUser = step2Msgs!.find(
      (m) => m.role === 'user' && String(m.content).includes('这个版本对吗'),
    )!;
    expect(String(steeredUser.content)).toContain('[引用 user: Mac Mini host service version is 0.3.5]');
  });
});
