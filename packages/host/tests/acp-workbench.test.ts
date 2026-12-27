import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AcpAgentClient } from '../src/plugins/coding-workbench/acp-client.js';
import { CodingWorkbenchService } from '../src/plugins/coding-workbench/index.js';
import type { WorkbenchEvent } from '../src/plugins/coding-workbench/types.js';

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

function createMockAcpScript(dir: string): string {
  const scriptPath = path.join(dir, 'mock-acp-agent.mjs');
  fs.writeFileSync(
    scriptPath,
    `import fs from 'node:fs';
import readline from 'node:readline';

const logFile = process.env.MOCK_ACP_LOG;
const log = (entry) => {
  if (logFile) fs.appendFileSync(logFile, JSON.stringify(entry) + '\\n');
};
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');

let turnCount = 0;
let pendingFsReadId = null;

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  log(msg);
  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { mcpCapabilities: { http: true } },
      },
    });
    return;
  }
  if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-mock-1' } });
    return;
  }
  if (msg.method === 'session/prompt') {
    turnCount += 1;
    const myTurn = turnCount;
    const promptText = msg.params?.prompt?.[0]?.text || '';
    if (promptText.includes('read-file')) {
      pendingFsReadId = 900 + myTurn;
      send({
        jsonrpc: '2.0',
        id: pendingFsReadId,
        method: 'fs/read_text_file',
        params: { path: promptText.includes('traversal') ? '../secret.txt' : 'hello.txt' },
      });
      return;
    }
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'sess-mock-1',
        update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking-' + myTurn } },
      },
    });
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'sess-mock-1',
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-' + myTurn,
          title: 'Run echo',
          kind: 'execute',
          status: 'in_progress',
          rawInput: { command: 'echo ok' },
        },
      },
    });
    if (myTurn === 1) {
      send({
        jsonrpc: '2.0',
        id: 701,
        method: 'session/request_permission',
        params: {
          toolCall: { toolCallId: 'tc-1', title: 'Approve echo', kind: 'execute', rawInput: { command: 'echo ok' } },
          options: [
            { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
          ],
        },
      });
    } else {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'sess-mock-1',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'reply-' + myTurn } },
        },
      });
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
    }
    return;
  }
  if (msg.id === 701) {
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'sess-mock-1',
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'reply-1-' + (msg.result?.outcome?.optionId || '') } },
      },
    });
    // Find last session/prompt id from reply log not needed: hardcode response ID tracked via stdin? track below:
    send({ jsonrpc: '2.0', id: lastPromptId, result: { stopReason: 'end_turn' } });
    return;
  }
  if (pendingFsReadId && msg.id === pendingFsReadId) {
    pendingFsReadId = null;
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'sess-mock-1',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: msg.error ? 'ERR:' + msg.error.message : 'FILE:' + msg.result?.content },
        },
      },
    });
    send({ jsonrpc: '2.0', id: lastPromptId, result: { stopReason: 'end_turn' } });
  }
});

let lastPromptId = 0;
const origOn = rl.on.bind(rl);
`,
    'utf8',
  );
  // Write cleanly with lastPromptId tracked directly
  fs.writeFileSync(
    scriptPath,
    `import fs from 'node:fs';
import readline from 'node:readline';

const logFile = process.env.MOCK_ACP_LOG;
const log = (entry) => {
  if (logFile) fs.appendFileSync(logFile, JSON.stringify(entry) + '\\n');
};
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');

let turnCount = 0;
let lastPromptId = 0;
let pendingFsReadId = null;

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  log(msg);
  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { mcpCapabilities: { http: true } },
      },
    });
    return;
  }
  if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-mock-1' } });
    return;
  }
  if (msg.method === 'session/prompt') {
    turnCount += 1;
    lastPromptId = msg.id;
    const myTurn = turnCount;
    const promptText = msg.params?.prompt?.[0]?.text || '';
    if (promptText.includes('read-file')) {
      pendingFsReadId = 900 + myTurn;
      send({
        jsonrpc: '2.0',
        id: pendingFsReadId,
        method: 'fs/read_text_file',
        params: { path: promptText.includes('traversal') ? '../secret.txt' : 'hello.txt' },
      });
      return;
    }
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'sess-mock-1',
        update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking-' + myTurn } },
      },
    });
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'sess-mock-1',
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-' + myTurn,
          title: 'Run echo',
          kind: 'execute',
          status: 'completed',
          rawInput: { command: 'echo ok' },
        },
      },
    });
    if (promptText.includes('need-perm')) {
      send({
        jsonrpc: '2.0',
        id: 701,
        method: 'session/request_permission',
        params: {
          toolCall: { toolCallId: 'tc-1', title: 'Approve echo', kind: 'execute', rawInput: { command: 'echo ok' } },
          options: [
            { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
          ],
        },
      });
      return;
    }
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'sess-mock-1',
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'reply-' + myTurn } },
      },
    });
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
    return;
  }
  if (msg.id === 701) {
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'sess-mock-1',
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'approved:' + (msg.result?.outcome?.optionId || '') } },
      },
    });
    send({ jsonrpc: '2.0', id: lastPromptId, result: { stopReason: 'end_turn' } });
    return;
  }
  if (pendingFsReadId && msg.id === pendingFsReadId) {
    pendingFsReadId = null;
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'sess-mock-1',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: msg.error ? 'ERR:' + msg.error.message : 'FILE:' + msg.result?.content },
        },
      },
    });
    send({ jsonrpc: '2.0', id: lastPromptId, result: { stopReason: 'end_turn' } });
  }
});
`,
    'utf8',
  );
  return scriptPath;
}

describe('ACP Client & Coding Workbench Integration', () => {
  it('injects RokBot MCP into session/new, enforces fs scoping, and handles cancel', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-acp-'));
    const ws = path.join(tmp, 'workspace');
    fs.mkdirSync(ws, { recursive: true });
    fs.writeFileSync(path.join(ws, 'hello.txt'), 'world', 'utf8');
    fs.writeFileSync(path.join(tmp, 'secret.txt'), 'nope', 'utf8');
    const logPath = path.join(tmp, 'acp.log');
    const mockScript = createMockAcpScript(tmp);

    const texts: string[] = [];
    const client = new AcpAgentClient({
      executable: process.execPath,
      args: [mockScript],
      cwd: ws,
      env: { ...process.env, MOCK_ACP_LOG: logPath },
      mcpConfig: { url: 'http://127.0.0.1:18990/mcp', token: 'rbk_mcp_injected', name: 'rokbot' },
      callbacks: {
        onTextDelta: (t) => texts.push(t),
        onThoughtDelta: () => {},
        onToolCall: () => {},
        onApprovalRequest: async () => 'accept',
        onExit: () => {},
      },
    });
    cleanups.push(() => {
      client.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    });

    await client.start();
    const sid = await client.ensureSession(ws);
    expect(sid).toBe('sess-mock-1');

    // Allowed workspace file read
    await client.promptTurn('read-file ok');
    expect(texts.join('')).toContain('FILE:world');

    // Traversal rejected
    texts.length = 0;
    await client.promptTurn('read-file traversal');
    expect(texts.join('')).toContain('ERR:Path outside workspace root');

    // Cancel sends session/cancel
    client.cancel();
    await new Promise((r) => setTimeout(r, 50));

    const logged = fs
      .readFileSync(logPath, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { method?: string; params?: Record<string, unknown> });
    const sessionNew = logged.find((m) => m.method === 'session/new');
    expect(sessionNew?.params?.mcpServers).toEqual([
      {
        type: 'http',
        name: 'rokbot',
        url: 'http://127.0.0.1:18990/mcp',
        headers: [{ name: 'Authorization', value: 'Bearer rbk_mcp_injected' }],
      },
    ]);
    expect(logged.some((m) => m.method === 'session/cancel')).toBe(true);
  });

  it('runs multi-turn ACP threads with separate assistant bubbles and approval routing', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-wb-acp-'));
    const ws = path.join(tmp, 'repo');
    fs.mkdirSync(ws, { recursive: true });
    const mockScript = createMockAcpScript(tmp);

    const events: WorkbenchEvent[] = [];
    let approvalSeen: string | null = null;
    const svc = new CodingWorkbenchService(
      tmp,
      (ev) => {
        events.push(ev);
        if (ev.type === 'approval_requested' && ev.approval) {
          approvalSeen = ev.approval.id;
          svc.resolveApproval(ev.approval.id, 'accept');
        }
      },
      {
        acpCommand: `${process.execPath} ${mockScript}`,
        getMcpInjectionConfig: async () => ({
          url: 'http://127.0.0.1:18990/mcp',
          token: 'rbk_mcp_wb',
          name: 'rokbot',
        }),
      },
    );
    cleanups.push(() => {
      svc.dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
    });

    const project = await svc.addProject(ws);
    const thread = await svc.createThread({ projectId: project.id, engine: 'acp', title: 'ACP Test' });

    await svc.sendTurn({ threadId: thread.id, prompt: 'first turn need-perm' });
    expect(approvalSeen).toBeTruthy();

    await svc.sendTurn({ threadId: thread.id, prompt: 'second turn' });

    const snap = await svc.getSnapshot();
    const updated = snap.threads.find((t) => t.id === thread.id)!;
    const assistantItems = updated.items.filter((i) => i.kind === 'assistant');
    const thoughtItems = updated.items.filter((i) => i.kind === 'reasoning');
    expect(assistantItems).toHaveLength(2);
    expect(assistantItems[0]!.text).toContain('approved:allow_once');
    expect(assistantItems[1]!.text).toBe('reply-2');
    expect(thoughtItems).toHaveLength(2);
    expect(thoughtItems[0]!.text).toBe('thinking-1');
    expect(thoughtItems[1]!.text).toBe('thinking-2');
    expect(updated.status).toBe('completed');
    expect(events.some((e) => e.type === 'approval_resolved')).toBe(true);
  });
});
