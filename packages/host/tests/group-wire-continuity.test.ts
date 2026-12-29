import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import type { ChatHistory } from '../src/kernel/chat-history.js';
import { createHostServer } from '../src/server/app.js';

interface Request {
  messages: { role: string; content: string; tool_call_id?: string }[];
  prompt_cache_key: string;
  tools: unknown[];
}

function room(replies: (string | Response | { tool_calls: unknown[] })[] = [], opts?: { boxMode?: 'host'; workspace?: string }) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-group-wire-'));
  const workspace = opts?.workspace ?? path.join(dataDir, 'workspace');
  if (!fs.existsSync(workspace)) fs.mkdirSync(workspace, { recursive: true });
  const requests: Request[] = [];
  const server = createHostServer({
    dataDir, port: 0, forceDemoLlm: false,
    ...(opts?.boxMode === 'host'
      ? { boxMode: 'host' as const, hostBoxGuiEnabled: false, hostBoxWorkspaceDir: workspace, hostBoxWorkspaceIsolation: 'shared' as const, hostBoxFullFs: false }
      : {}),
    fetchImpl: async (_url, init) => {
      const index = requests.length;
      requests.push(JSON.parse(String(init.body)));
      const reply = replies[index];
      if (reply instanceof Response) return reply;
      const delta = typeof reply === 'object' && reply && 'tool_calls' in reply
        ? reply
        : reply === 'lookup' ? {
            tool_calls: [{ id: 'lookup-' + index, index: 0, type: 'function', function: {
              name: 'RecallMemory', arguments: JSON.stringify({ action: 'list', scope: 'agent' }),
            } }],
          } : { content: reply ?? 'Done' };
      const frame = { choices: [{ delta, finish_reason: 'tool_calls' in delta ? 'tool_calls' : 'stop' }] };
      return new Response('data: ' + JSON.stringify(frame) + '\n\ndata: [DONE]\n\n', {
        headers: { 'Content-Type': 'text/event-stream' },
      });
    },
  });
  onTestFinished(async () => {
    await server.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const { id: userId } = server.auth.setupFirstRun({ password: 'test-password' });
  const { db, kernel } = server;
  db.saveMemoryConfig({ enabled: false });
  server.router.updateConfig({
    version: 1, providers: [{ id: 'p', apiFormat: 'openai', baseUrl: 'https://provider.invalid/v1', apiKey: 'placeholder' }],
    profiles: ['task', 'summary'].map(id => ({ id, providerId: 'p', model: 'test' })),
    defaultRoute: { profileId: 'task' }, botRoutes: {}, botVoiceRoutes: {}, scenarioRoutes: { compaction: { profileId: 'summary' } },
  });
  const main = db.getAgentRecord('main')!;
  for (const name of ['Author', 'Reviewer']) db.insertAgent({ ...main, id: name, name, isActive: false });
  db.insertAgent({ ...main, id: 'room', name: 'Room', isActive: false, isGroup: true }, ['main', 'Author', 'Reviewer']);
  return { db, kernel, userId, requests, workspace, connectors: server.connectors };
}

it('retains each speaker’s own tool prefix across handoffs in a room opened by a bot', async () => {
  const { kernel, userId, requests } = room(['lookup', '@Reviewer check the draft', 'lookup', '@Author approved', '@Reviewer filed', 'Done']);
  const post = '@Author prepare the draft';
  await kernel.tools.execute('main', userId, 'PostToGroupChat', { groupId: 'room', message: post, triggerReplies: true });
  await kernel.drainAgent('room');
  expect(requests).toHaveLength(6);
  expect(requests[0]!.messages.filter(m => m.content?.includes(post)).map(m => m.role)).toEqual(['user']);
  expect(requests[0]!.prompt_cache_key).toBeTruthy();
  expect(requests[2]!.prompt_cache_key).not.toBe(requests[0]!.prompt_cache_key);
  for (const [before, after, lookup] of [[1, 4, 0], [3, 5, 2]] as const) {
    const previous = requests[before]!;
    const next = requests[after]!;
    expect(next.prompt_cache_key).toBe(previous.prompt_cache_key);
    expect(next.tools).toEqual(previous.tools);
    expect(next.messages.slice(0, previous.messages.length)).toEqual(previous.messages);
    expect(next.messages.filter(m => m.role === 'tool').map(m => m.tool_call_id)).toEqual(['lookup-' + lookup]);
  }
  expect(requests[4]!.messages.some(m => m.role === 'user' && m.content.includes('@Author approved'))).toBe(true);
});

it('isolates runtime updates even when two speakers share the same user anchor', () => {
  const { db, kernel, userId } = room();
  const history = kernel as unknown as Pick<ChatHistory, 'buildChatHistory'>;
  const build = (name: string, externalMemorySection?: string) =>
    history.buildChatHistory('room', db.getAgentRecord(name)!, { userId, pinSystemBaseline: true, externalMemorySection });
  const initial = build('Author');
  build('Reviewer');
  db.setGroupMembers('room', ['Author', 'Reviewer']);
  db.appendTranscriptEntry('room', { kind: 'runtime-context', id: 'old', content: 'LEGACY_PRIVATE', timestampMs: 1 });
  db.appendTranscriptEntry('room', { kind: 'message', id: 'anchor', role: 'user', content: 'Status?', timestampMs: 1 });
  const author = build('Author', 'AUTHOR_PRIVATE');
  const reviewer = build('Reviewer', 'REVIEWER_PRIVATE');
  expect(author[0]).toEqual(initial[0]);
  expect(JSON.stringify(author)).not.toContain('LEGACY_PRIVATE');
  expect(author.at(-2)?.content).toContain('AUTHOR_PRIVATE');
  expect(reviewer.at(-2)?.content).toContain('REVIEWER_PRIVATE');
  expect(JSON.stringify(reviewer)).not.toContain('AUTHOR_PRIVATE');
  expect(build('Author', 'AUTHOR_PRIVATE')).toEqual(author);
  expect(build('Reviewer', 'REVIEWER_PRIVATE')).toEqual(reviewer);
  expect(JSON.stringify(db.getTranscriptTail('room'))).not.toContain('_PRIVATE');
});

it('keeps a member’s overflow handoff and tool results out of peer turns and room summaries', async () => {
  const overflow = Response.json({ error: {
    code: 'context_length_exceeded', message: 'Maximum context length exceeded',
  } }, { status: 400 });
  const { kernel, userId, requests, db } = room(['lookup', overflow, 'PRIVATE_HANDOFF', '@Reviewer posted', 'Done.']);
  await kernel.tools.execute('main', userId, 'PostToGroupChat', {
    groupId: 'room', message: '@Author review this', triggerReplies: true,
  });
  await kernel.drainAgent('room');
  expect(requests).toHaveLength(5);
  expect(JSON.stringify(requests[3]!.messages)).toContain('PRIVATE_HANDOFF');
  expect(JSON.stringify(requests[4]!.messages)).toContain('@Reviewer posted');
  expect(JSON.stringify(requests[4]!.messages)).not.toContain('PRIVATE_HANDOFF');
  expect(db.getLatestActiveCompaction('room')).toBeNull();
  db.appendTranscriptEntry('room', {
    kind: 'tool-result', id: 'legacy', toolCallId: 'old', output: { secret: 'LEGACY_PRIVATE' }, timestampMs: 2,
  });
  await kernel.compactContext('room');
  const shared = requests.at(-1)!;
  expect(shared.prompt_cache_key).not.toBe(requests[2]!.prompt_cache_key);
  expect(shared.messages.at(-1)!.content).toContain('@Reviewer posted');
  expect(shared.messages.at(-1)!.content).not.toMatch(/tool-result|LEGACY_PRIVATE|PRIVATE_HANDOFF/);
});

it('isolates working state per speaker in group rooms and ignores legacy room-scoped state', async () => {
  const editCall = {
    tool_calls: [{ id: 'edit-1', index: 0, type: 'function', function: {
      name: 'box_edit_file', arguments: JSON.stringify({ path: 'author-secret.txt', oldString: 'old', newString: 'new' }),
    } }],
  };
  const { db, kernel, userId, requests, workspace, connectors } = room(
    [editCall, '@Reviewer please reply', '@Author noted', 'Continued'],
    { boxMode: 'host' },
  );
  fs.writeFileSync(path.join(workspace, 'author-secret.txt'), 'old');
  connectors.setBotToolPermissions('Author', { defaultLevel: 'deny', tools: { box_edit_file: 'allow' } });
  connectors.setBotToolPermissions('Reviewer', { defaultLevel: 'deny', tools: {} });
  // Seed legacy room-scoped working state to verify it never leaks into either speaker.
  kernel.workingState.recordTouchedFile('room', 'legacy-room-secret.txt');
  await kernel.tools.execute('main', userId, 'PostToGroupChat', {
    groupId: 'room', message: '@Author update the file', triggerReplies: true,
  });
  await kernel.drainAgent('room');
  expect(requests).toHaveLength(4);
  expect(kernel.workingState.get('room', 'Author').touchedFiles).toEqual(['author-secret.txt']);
  expect(kernel.workingState.get('room', 'Reviewer').touchedFiles).toEqual([]);
  expect(kernel.workingState.get('Author').touchedFiles).toEqual([]);
  // Reviewer's turn must not see Author's touched file or legacy room-scoped state.
  expect(JSON.stringify(requests[2]!.messages)).not.toContain('author-secret.txt');
  expect(JSON.stringify(requests[2]!.messages)).not.toContain('legacy-room-secret.txt');
  // Author's follow-up turn in the room still sees its own working state, not legacy room state.
  expect(JSON.stringify(requests[3]!.messages)).toContain('author-secret.txt');
  expect(JSON.stringify(requests[3]!.messages)).not.toContain('legacy-room-secret.txt');
  const history = kernel as unknown as Pick<ChatHistory, 'buildChatHistory'>;
  const authorPrompt = JSON.stringify(history.buildChatHistory('room', db.getAgentRecord('Author')!, { userId }));
  const reviewerPrompt = JSON.stringify(history.buildChatHistory('room', db.getAgentRecord('Reviewer')!, { userId }));
  expect(authorPrompt).toContain('author-secret.txt');
  expect(authorPrompt).not.toContain('legacy-room-secret.txt');
  expect(reviewerPrompt).not.toContain('author-secret.txt');
  expect(reviewerPrompt).not.toContain('legacy-room-secret.txt');
});

it('isolates ToolSearch deferred tool activation and rehydration per speaker in group rooms', async () => {
  const searchCall = {
    tool_calls: [{ id: 'ts-1', index: 0, type: 'function', function: {
      name: 'ToolSearch', arguments: JSON.stringify({ names: ['ListPlugins'] }),
    } }],
  };
  const { db, kernel, userId, requests } = room(
    [searchCall, '@Reviewer check status', 'Reviewer done'],
  );
  const toolNames = (req: Request) => (req.tools as { function: { name: string } }[]).map(t => t.function.name);
  await kernel.tools.execute('main', userId, 'PostToGroupChat', {
    groupId: 'room', message: '@Author inspect plugins', triggerReplies: true,
  });
  await kernel.drainAgent('room');
  expect(requests).toHaveLength(3);
  expect(toolNames(requests[0]!)).not.toContain('ListPlugins');
  expect(toolNames(requests[1]!)).toContain('ListPlugins');
  // Reviewer must not inherit Author's activated schema.
  expect(toolNames(requests[2]!)).not.toContain('ListPlugins');
  // Verify rehydration after clearing caches preserves per-speaker isolation.
  kernel.history.clearActivatedTools('room');
  expect(kernel.history.getEffectiveActivatedTools('room', 'Author').has('ListPlugins')).toBe(true);
  expect(kernel.history.getEffectiveActivatedTools('room', 'Reviewer').has('ListPlugins')).toBe(false);
  expect(kernel.history.getEffectiveActivatedTools('room').has('ListPlugins')).toBe(false);
  // Ensure legacy unowned ToolSearch result does not leak to either speaker on rehydration.
  db.appendTranscriptEntry('room', {
    kind: 'tool-result', id: 'legacy-ts', toolCallId: 'legacy-ts',
    output: { ok: true, found: true, activated: ['HostSystemInfo'] }, isError: false, timestampMs: Date.now(),
  });
  kernel.history.clearActivatedTools('room');
  expect(kernel.history.getEffectiveActivatedTools('room', 'Author').has('HostSystemInfo')).toBe(false);
  expect(kernel.history.getEffectiveActivatedTools('room', 'Reviewer').has('HostSystemInfo')).toBe(false);
});
