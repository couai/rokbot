import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { TolerantTranscriptEntry } from '@rokbot/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChatHistory } from '../src/kernel/chat-history.js';
import { isContextReminder, planContext } from '../src/kernel/context-planner.js';
import { admitPrompt } from '../src/kernel/prompt-admission.js';
import { createStepRequestTurnCache, observeStepToolPolicyRevision, prepareStepRequest } from '../src/kernel/turn-step-request.js';
import type { PendingWorkLedger } from '../src/kernel/turn-continuity.js';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { observeToolPolicyRevision } from '../src/storage/tool-policy-revision.js';

interface RecordedChatBody {
  model?: string;
  prompt_cache_key?: string;
  tools?: Array<{ type: string; function: { name: string } }>;
  messages: Array<{
    role: string;
    content: unknown;
    reasoning_content?: string;
    tool_calls?: unknown[];
    tool_call_id?: string;
  }>;
}

function startMockOpenAiChatServer(
  handler: (body: RecordedChatBody, callIndex: number) => {
    text?: string;
    reasoning?: string;
    toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
  },
) {
  const bodies: RecordedChatBody[] = [];
  const server = http.createServer(async (req, res) => {
    if (req.url === '/v1/chat/completions' && req.method === 'POST') {
      const chunks: Buffer[] = [];
      for await (const ch of req) chunks.push(ch as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as RecordedChatBody;
      const idx = bodies.length;
      bodies.push(body);
      const out = handler(body, idx);

      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      if (out.reasoning) {
        res.write(
          `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: out.reasoning }, finish_reason: null }] })}\n\n`,
        );
      }
      if (out.text) {
        res.write(
          `data: ${JSON.stringify({ choices: [{ delta: { content: out.text }, finish_reason: null }] })}\n\n`,
        );
      }
      if (out.toolCalls && out.toolCalls.length > 0) {
        res.write(
          `data: ${JSON.stringify({
            choices: [
              {
                delta: {
                  tool_calls: out.toolCalls.map((tc, i) => ({
                    index: i,
                    id: tc.id,
                    type: 'function',
                    function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
                  })),
                },
                finish_reason: null,
              },
            ],
          })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] })}\n\n`,
        );
      } else {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`);
      }
      res.write(
        `data: ${JSON.stringify({
          choices: [],
          usage: { prompt_tokens: 20_000, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 19_000 } },
        })}\n\n`,
      );
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }
    res.writeHead(404).end();
  });
  return new Promise<{ url: string; bodies: RecordedChatBody[]; close: () => Promise<void> }>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number };
      resolve({
        url: `http://127.0.0.1:${addr.port}/v1`,
        bodies,
        close: () => new Promise<void>((r) => server.close(() => r())),
      });
    });
  });
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

async function makeServer(baseUrl?: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w21-'));
  const wsDir = path.join(dir, 'workspace');
  fs.mkdirSync(wsDir, { recursive: true });
  const server = createHostServer({
    dataDir: dir,
    port: 0,
    forceDemoLlm: !baseUrl,
    boxMode: 'host',
    hostBoxGuiEnabled: false,
    hostBoxWorkspaceDir: wsDir,
  });
  const admin = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
  server.db.saveMemoryConfig({ enabled: false, preCompactionFlush: false, autoDreamEnabled: false });
  if (baseUrl) {
    server.db.saveModelConfig({
      providers: [
        { id: 'mock-prov', name: 'Mock Provider', apiFormat: 'openai', baseUrl, apiKey: 'sk-test-123456' },
      ],
      profiles: [
        { id: 'mock-prof', name: 'Mock Profile', providerId: 'mock-prov', model: 'mock-model' },
      ],
      defaultRoute: { profileId: 'mock-prof' },
    });
    server.router.reloadFromDb();
  }
  await server.start(false);
  cleanups.push(async () => {
    await server.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const history = (server.kernel as unknown as { history: ChatHistory }).history;
  const ledger = (server.kernel as unknown as { pendingWorkLedger: PendingWorkLedger }).pendingWorkLedger;
  return { server, admin, dir, wsDir, history, ledger };
}

describe('Wave 21A: snapshotReminder baseline diffing & placement', () => {
  it('diffed snapshotReminder omits unchanged baseline sections, wraps with turnReminder, and splices before trailing user message', () => {
    return makeServer().then(({ server, admin, history }) => {
      const bot = server.db.getAgentRecord('main')!;
      // Seed rich baseline runtime sections: memory, skills, tasks (+ timezone & deferred_tools)
      server.db.setAgentMemory('main', 'Remember user prefers concise answers.');
      server.db.db
        .prepare("INSERT INTO skills (id, agent_id, name, description, status, created_at_ms, updated_at_ms) VALUES ('sk-1', 'main', 'SkillOne', 'First skill', 'active', 1, 1)")
        .run();
      server.db.mutateAgentTask('main', { op: 'create', key: 't-1', title: 'Initial baseline task', status: 'pending' });

      // Turn 1: pins baseline (skills, memory, deferred_tools, timezone, initial task)
      const u1 = server.db.appendTranscriptEntry('main', {
        kind: 'message', id: 'u-1', role: 'user', content: 'Turn 1 prompt', timestampMs: 1000,
      });
      const turn1Msgs = history.buildChatHistory('main', bot, {
        role: 'parent', userId: admin.id, includeUserTimestamps: true, pinSystemBaseline: true,
      });
      expect(turn1Msgs[0]!.content).toContain('SkillOne');
      expect(turn1Msgs[0]!.content).toContain('Remember user prefers concise answers.');
      expect(turn1Msgs[0]!.content).toContain('Initial baseline task');

      // Turn 2: mutate ONLY tasks -> runtime-context delta persisted, lastRuntimeDigest !== initialRuntimeDigest
      server.db.mutateAgentTask('main', { op: 'create', key: 't-2', title: 'Added post-baseline task', status: 'in_progress' });
      server.db.appendTranscriptEntry('main', {
        kind: 'message', id: 'u-2', role: 'user', content: 'Turn 2 prompt', timestampMs: 2000,
      });
      const turn2Msgs = history.buildChatHistory('main', bot, {
        role: 'parent', userId: admin.id, includeUserTimestamps: true, pinSystemBaseline: true,
      });
      expect(turn2Msgs.some((m) => m.role === 'user' && String(m.content).includes('Added post-baseline task'))).toBe(true);

      // Compact past the Turn 2 runtime-context entry so slice drops it
      const maxSeqRow = server.db.db
        .prepare('SELECT MAX(seq) AS maxSeq FROM transcript_entries WHERE agent_id = ?')
        .get('main') as { maxSeq: number };
      server.db.appendTranscriptEntry('main', {
        kind: 'context-compaction',
        id: 'cmp-1',
        summary: 'Summary of turns 1-2.',
        compactedThroughSeq: maxSeqRow.maxSeq,
        timestampMs: 3000,
      } as unknown as TolerantTranscriptEntry);

      // Turn 3: new real user prompt after compaction
      server.db.appendTranscriptEntry('main', {
        kind: 'message', id: 'u-3', role: 'user', content: 'Turn 3 real question', timestampMs: 4000,
      });
      const turn3Msgs = history.buildChatHistory('main', bot, {
        role: 'parent', userId: admin.id, includeUserTimestamps: true, pinSystemBaseline: true,
      });

      // Trailing message must remain the real user prompt (spliced snapshotReminder comes right before it)
      const trailing = turn3Msgs.at(-1)!;
      const snapshotMsg = turn3Msgs.at(-2)!;
      expect(trailing.role).toBe('user');
      expect(String(trailing.content)).toContain('Turn 3 real question');
      expect(isContextReminder(trailing)).toBe(false);

      expect(snapshotMsg.role).toBe('user');
      expect(isContextReminder(snapshotMsg)).toBe(true);
      expect(snapshotMsg.role === 'user' ? snapshotMsg.turnContinuation : false).toBe(true);

      const snapshotText = String(snapshotMsg.content);
      expect(snapshotText).toContain('Added post-baseline task');
      // Unchanged baseline sections must NOT be re-emitted
      expect(snapshotText).not.toContain('SkillOne');
      expect(snapshotText).not.toContain('Remember user prefers concise answers.');
      expect(snapshotText).not.toContain('## Additional tools');
      expect(snapshotText).not.toContain('## Current date & time zone');
      expect(u1.id).toBe('u-1');

      // Also verify removal notice when a baseline section is deleted and compacted later
      server.db.db.prepare('DELETE FROM agent_tasks WHERE agent_id = ?').run('main');
      server.db.appendTranscriptEntry('main', {
        kind: 'message', id: 'u-4-pre', role: 'user', content: 'Update before removal cmp', timestampMs: 4500,
      });
      history.buildChatHistory('main', bot, {
        role: 'parent', userId: admin.id, includeUserTimestamps: true, pinSystemBaseline: true,
      });
      const maxSeqBeforeRem = server.db.db
        .prepare('SELECT MAX(seq) AS maxSeq FROM transcript_entries WHERE agent_id = ?')
        .get('main') as { maxSeq: number };
      server.db.appendTranscriptEntry('main', {
        kind: 'context-compaction',
        id: 'cmp-2',
        summary: 'Compacted removal.',
        compactedThroughSeq: maxSeqBeforeRem.maxSeq,
        timestampMs: 5000,
      } as unknown as TolerantTranscriptEntry);
      server.db.appendTranscriptEntry('main', {
        kind: 'message', id: 'u-4', role: 'user', content: 'Turn 4 after task deletion', timestampMs: 5500,
      });
      const turn4Msgs = history.buildChatHistory('main', bot, {
        role: 'parent', userId: admin.id, includeUserTimestamps: true, pinSystemBaseline: true,
      });
      // Since tasks was present in baseline, snapshotReminder reports its removal without re-emitting skills/memory
      const snap4 = turn4Msgs.at(-2)!;
      expect(isContextReminder(snap4)).toBe(true);
      expect(String(snap4.content)).toContain('[Removed runtime context section(s): tasks.');
      expect(String(snap4.content)).not.toContain('SkillOne');
      expect(String(snap4.content)).not.toContain('Remember user prefers concise answers.');
    });
  });

  it('pushes snapshotReminder at end when no trailing user message exists or group relay injectedUserPrompt follows', async () => {
    const { server, admin, history } = await makeServer();
    const bot = server.db.getAgentRecord('main')!;
    server.db.mutateAgentTask('main', { op: 'create', key: 't-a', title: 'Task A', status: 'pending' });
    server.db.appendTranscriptEntry('main', {
      kind: 'message', id: 'u-init', role: 'user', content: 'Start', timestampMs: 1000,
    });
    history.buildChatHistory('main', bot, { role: 'parent', userId: admin.id, pinSystemBaseline: true });

    server.db.mutateAgentTask('main', { op: 'create', key: 't-b', title: 'Task B', status: 'pending' });
    server.db.appendTranscriptEntry('main', {
      kind: 'message', id: 'u-2', role: 'user', content: 'Update', timestampMs: 2000,
    });
    history.buildChatHistory('main', bot, { role: 'parent', userId: admin.id, pinSystemBaseline: true });

    const maxSeqRow = server.db.db
      .prepare('SELECT MAX(seq) AS maxSeq FROM transcript_entries WHERE agent_id = ?')
      .get('main') as { maxSeq: number };
    server.db.appendTranscriptEntry('main', {
      kind: 'context-compaction',
      id: 'cmp-end',
      summary: 'Compacted.',
      compactedThroughSeq: maxSeqRow.maxSeq,
      timestampMs: 3000,
    } as unknown as TolerantTranscriptEntry);
    server.db.appendTranscriptEntry('main', {
      kind: 'message', id: 'a-end', role: 'assistant', content: 'Assistant tail.', timestampMs: 3500,
    });

    const msgs = history.buildChatHistory('main', bot, { role: 'parent', userId: admin.id, pinSystemBaseline: true });
    expect(msgs.at(-1)!.role).toBe('user');
    expect(isContextReminder(msgs.at(-1)!)).toBe(true);
    expect(String(msgs.at(-1)!.content)).toContain('Task B');
  });

  it('preserves openai-chat lastUserIndex reasoning replay, bot-loop lastUserPromptText, and context-planner KV stability across post-compaction turns', async () => {
    const mockLlm = startMockOpenAiChatServer((_body, callIndex) => {
      // Call 0: Turn 1; Call 1: Turn 2; Call 2: Turn 3 step 1 (tool call + reasoning); Call 3: Turn 3 step 2; Call 4: Turn 4
      if (callIndex === 2) {
        return {
          reasoning: 'Checking notes after compaction.',
          toolCalls: [{ id: 'tc_notes_1', name: 'ListNotes', arguments: {} }],
        };
      }
      return { text: `Reply ${callIndex}` };
    });
    const serverAddr = await mockLlm;
    cleanups.push(serverAddr.close);

    const { server, admin } = await makeServer(serverAddr.url);
    server.db.db
      .prepare("INSERT INTO skills (id, agent_id, name, description, status, created_at_ms, updated_at_ms) VALUES ('sk-kv', 'main', 'KvSkill', 'KV stability skill', 'active', 1, 1)")
      .run();
    server.db.mutateAgentTask('main', { op: 'create', key: 'kv-1', title: 'Initial KV task', status: 'pending' });

    const noteTurnSpy = vi.spyOn(
      (server.kernel as unknown as { memoryExtractor: { noteTurnCompleted: (p: { userText: string }) => void } }).memoryExtractor,
      'noteTurnCompleted',
    );

    // Turn 1: establishes baseline
    server.kernel.sendPrompt({ agentId: 'main', userId: admin.id, prompt: 'First prompt', clientNonce: 'kv-1' });
    await server.kernel.drainAgent('main');

    // Turn 2: updates task -> creates runtime-context delta & changes lastRuntimeDigest !== initialRuntimeDigest
    server.db.mutateAgentTask('main', { op: 'create', key: 'kv-2', title: 'Second KV task', status: 'in_progress' });
    server.kernel.sendPrompt({ agentId: 'main', userId: admin.id, prompt: 'Second prompt', clientNonce: 'kv-2' });
    await server.kernel.drainAgent('main');

    // Compaction drops the runtime-context entry
    const maxSeqKv = server.db.db
      .prepare('SELECT MAX(seq) AS maxSeq FROM transcript_entries WHERE agent_id = ?')
      .get('main') as { maxSeq: number };
    server.db.appendTranscriptEntry('main', {
      kind: 'context-compaction',
      id: 'cmp-kv',
      summary: 'Compacted turns 1 and 2.',
      compactedThroughSeq: maxSeqKv.maxSeq,
      timestampMs: Date.now() - 10,
    } as unknown as TolerantTranscriptEntry);

    await new Promise((r) => setTimeout(r, 30));
    noteTurnSpy.mockClear();

    // Turn 3: post-compaction multi-step turn (tool call with reasoning -> final text)
    server.kernel.sendPrompt({ agentId: 'main', userId: admin.id, prompt: 'Real post-compaction question', clientNonce: 'kv-3' });
    await server.kernel.drainAgent('main');

    // Turn 4: follow-up turn must keep SentPrefixState KV-warm (rebuildReason === 'none')
    server.kernel.sendPrompt({ agentId: 'main', userId: admin.id, prompt: 'Follow-up after snapshot', clientNonce: 'kv-4' });
    await server.kernel.drainAgent('main');

    expect(serverAddr.bodies).toHaveLength(5);

    const turn3Step1 = serverAddr.bodies[2]!;
    const turn3Step2 = serverAddr.bodies[3]!;
    const turn4 = serverAddr.bodies[4]!;

    // 1. Real user prompt is last in Turn 3 Step 1, preceded by concise snapshotReminder (no KvSkill re-emission)
    expect(String(turn3Step1.messages.at(-1)!.content)).toContain('Real post-compaction question');
    expect(String(turn3Step1.messages.at(-2)!.content)).toContain('Second KV task');
    expect(String(turn3Step1.messages.at(-2)!.content)).not.toContain('KvSkill');

    // 2. openai-chat lastUserIndex pointed to real user prompt, so Turn 3 Step 2 preserves Step 1 reasoning_content!
    const step1AssistantInStep2 = turn3Step2.messages.find((m) => m.role === 'assistant' && m.tool_calls?.length);
    expect(step1AssistantInStep2?.reasoning_content).toBe('Checking notes after compaction.');

    // 3. bot-loop read real lastUserPromptText instead of <system-reminder>
    await new Promise((r) => setTimeout(r, 30));
    expect(noteTurnSpy.mock.calls.map((c) => c[0].userText)).toEqual([
      expect.stringContaining('Real post-compaction question'),
      expect.stringContaining('Follow-up after snapshot'),
    ]);

    // 4. context-planner kept Turn 4 KV-warm (rebuildReason === 'none', exact prefix match with Turn 3 Step 2)
    expect(server.kernel.inspectContext('main').promptCache?.rebuildReason).toBe('none');
    const stripReasoning = (msgs: RecordedChatBody['messages']) =>
      msgs.map((m) => {
        const c = { ...m } as Record<string, unknown>;
        delete c.reasoning_content;
        return c;
      });
    expect(stripReasoning(turn4.messages.slice(0, turn3Step2.messages.length))).toEqual(
      stripReasoning(turn3Step2.messages),
    );

    // Also verify planContext directly does not treat snapshotReminder position shift as window_stepped
    const fakeState = await planContext(
      [
        { role: 'system', content: 'S' },
        { role: 'user', content: 'U1' },
        { role: 'assistant', content: 'A1' },
      ],
      { maxContextTokens: 128_000 },
    );
    expect(fakeState.rebuildReason).toBe('none');
  });
});

describe('Wave 21A: Unified observeToolPolicyRevision & runtime-scope filtering', () => {
  it('installs only one 51-trigger tool_policy_* set on SQLite (no duplicate step_tool_policy_* triggers)', async () => {
    const { server, admin } = await makeServer();
    const db = server.db.db;

    const r1 = observeToolPolicyRevision(db);
    const r2 = observeStepToolPolicyRevision(db);
    expect(r1()).toBe(r2());

    // Trigger ToolLookupCache as well
    server.kernel.tools.getToolsForAgent('main', { userId: admin.id });

    const triggers = db
      .prepare("SELECT name FROM sqlite_temp_master WHERE type = 'trigger' ORDER BY name")
      .all() as Array<{ name: string }>;
    const tables = db
      .prepare("SELECT name FROM sqlite_temp_master WHERE type = 'table' ORDER BY name")
      .all() as Array<{ name: string }>;

    expect(triggers.some((t) => t.name.startsWith('step_tool_policy_'))).toBe(false);
    expect(triggers.filter((t) => t.name.startsWith('tool_policy_'))).toHaveLength(51);
    expect(triggers.some((t) => t.name === 'tool_policy_agent_goals_INSERT')).toBe(true);
    expect(triggers.some((t) => t.name === 'tool_policy_agent_plans_INSERT')).toBe(true);
    expect(triggers.some((t) => t.name === 'tool_policy_diagnostic_grants_INSERT')).toBe(true);
    expect(tables.map((t) => t.name)).toContain('tool_policy_revision');
    expect(tables.map((t) => t.name)).not.toContain('step_tool_policy_revision');
  });

  it('keeps ToolLookupCache and stepToolSurfaceCache hot across runtime-scope writes while invalidating on real policy changes', () => {
    return makeServer().then(({ server, admin, ledger }) => {
      const db = server.db.db;
      const agent = server.db.getAgentRecord('main')!;
      const rev = observeToolPolicyRevision(db);
      const stepRev = observeStepToolPolicyRevision(db);

      // Prime ToolLookupCache and stepToolSurfaceCache via prepareStepRequest
      const turnCache = createStepRequestTurnCache();
      const routeSnapshot = server.router.snapshotRoute('main');
      const runPrepare = () =>
        prepareStepRequest(
          {
            db: server.db,
            router: server.router,
            tools: server.kernel.tools,
            history: (server.kernel as unknown as { history: ChatHistory }).history,
            lastObservedContext: new Map(),
            planRequestContext: async () => ({
              messages: [],
              nextSentState: { sourceHashes: [], messages: [], rebuiltTokens: 0, appends: 0 },
              rebuildReason: 'none',
              estimatedTokens: 0,
              selectMessagesForProvider: () => [],
            }),
          },
          {
            conversation: agent,
            speaker: agent,
            userId: admin.id,
            requestId: 'req-w21',
            messages: [{ role: 'user', content: 'hi' }],
            sentState: null,
            routeSnapshot,
            lastStepWasCuaVisual: false,
            stepSignal: new AbortController().signal,
            turnCache,
          },
        );

      const getToolsSpy = vi.spyOn(server.kernel.tools, 'getToolsForAgent');
      const resolveCapsSpy = vi.spyOn(server.kernel.tools.boxManager, 'resolveExecutionCapabilitiesForAgent');

      // Initial warm-up
      server.kernel.tools.getToolsForAgent('main', { userId: admin.id });
      runPrepare();
      expect(getToolsSpy).toHaveBeenCalledTimes(2);
      expect(resolveCapsSpy).toHaveBeenCalledTimes(1);

      const baselineRev = rev();
      expect(stepRev()).toBe(baselineRev);

      // Subsequent calls hit caches with 0 new box capability resolutions
      server.kernel.tools.getToolsForAgent('main', { userId: admin.id });
      runPrepare();
      expect(resolveCapsSpy).toHaveBeenCalledTimes(1);

      // 1. stageAdmittedTurn + beginTurn + updateTurnProgress + endTurn (pending_work_ledger)
      const staged = ledger.stageAdmittedTurn('main', admin.id, 'Hello world', Date.now());
      staged.commit();
      const turnKey = ledger.beginTurn('main', 'req-1', 'Hello', Date.now(), { userId: admin.id, role: 'parent' });
      ledger.updateTurnProgress(turnKey, { toolCallCount: 1, lastActivity: 'box_read_file' });
      ledger.endTurn(turnKey);

      // 2. admitPrompt with clearDraft: true (draft:<userId>:<agentId> + send_nonces + agents heartbeat fields)
      admitPrompt(server.db, ledger, {
        agentId: 'main',
        userId: admin.id,
        clientNonce: 'w21-nonce-1',
        prompt: 'Test draft clear',
        clearDraft: true,
      });

      // 3. box_fork_origins write & delete
      server.db.setJsonScope('box_fork_origins', { main: { primaryExecOrigin: 'http://127.0.0.1:1', forkExecUrl: 'http://127.0.0.1:2', forkId: 1 } });
      db.prepare("DELETE FROM host_settings WHERE scope = 'box_fork_origins'").run();

      // 4. harmony:runs:% write & delete
      server.db.setJsonScope('harmony:runs:main', [{ runId: 'r1', state: 'running' }]);
      db.prepare("DELETE FROM host_settings WHERE scope = 'harmony:runs:main'").run();

      // 5. draft:% direct update & delete
      server.db.setJsonScope(`draft:${admin.id}:main`, { text: 'wip' });
      db.prepare('DELETE FROM host_settings WHERE scope LIKE ?').run('draft:%');

      expect(rev()).toBe(baselineRev);
      expect(stepRev()).toBe(baselineRev);

      // Caches MUST still be hot across all runtime writes above
      server.kernel.tools.getToolsForAgent('main', { userId: admin.id });
      runPrepare();
      expect(resolveCapsSpy).toHaveBeenCalledTimes(1);

      // Now verify ACTUAL policy changes DO bump revision and invalidate caches:
      // A. bot_tool_permissions
      server.connectors.setBotToolPermissions('main', { tools: { WebFetch: 'deny' } });
      const revAfterPerm = rev();
      expect(revAfterPerm).not.toBe(baselineRev);
      const stepAfterPerm = runPrepare();
      expect(stepAfterPerm.offeredToolNames.has('WebFetch')).toBe(false);
      expect(resolveCapsSpy).toHaveBeenCalledTimes(2);
      const toolsAfterPerm = server.kernel.tools.getToolsForAgent('main', { userId: admin.id });
      expect(toolsAfterPerm.some((t) => t.name === 'WebFetch')).toBe(false);
      expect(resolveCapsSpy).toHaveBeenCalledTimes(2);

      // B. connectors
      server.connectors.installConnector({
        id: 'conn-w21',
        name: 'W21 Conn',
        kind: 'mcp-http',
        url: 'https://example.invalid/mcp',
        tools: [{ name: 'w21_ping', description: 'ping', inputSchema: { type: 'object' } }],
      });
      const revAfterConn = rev();
      expect(revAfterConn).not.toBe(revAfterPerm);
      expect(server.kernel.tools.getToolsForAgent('main', { userId: admin.id }).some((t) => t.name === 'w21_ping')).toBe(true);

      // C. computer_control host_settings
      server.db.setJsonScope('computer_control', { enabled: true });
      const revAfterComputer = rev();
      expect(revAfterComputer).not.toBe(revAfterConn);

      // D. other host_settings (e.g. global)
      server.db.setJsonScope('global', { ...server.db.getJsonScope('global', {}), localToolPermission: 'never' });
      const revAfterGlobal = rev();
      expect(revAfterGlobal).not.toBe(revAfterComputer);

      // E. DELETE of non-runtime host_settings scope busts revision
      db.prepare("DELETE FROM host_settings WHERE scope = 'computer_control'").run();
      expect(rev()).not.toBe(revAfterGlobal);
    });
  });
});
