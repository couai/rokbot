import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AcpAgentClient } from '../src/main/coding-workbench/acp-client.js';

const tempDirs: string[] = [];
const clients: AcpAgentClient[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (clients.length > 0) {
    clients.pop()!.close();
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function createMockDesktopAcpScript(dir: string): string {
  const scriptPath = path.join(dir, 'mock-desktop-acp.mjs');
  fs.writeFileSync(
    scriptPath,
    `import readline from 'node:readline';

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
let lastPromptId = 0;
const pending = new Map();
let nextRpcId = 800;

const callHost = (method, params) => new Promise((resolve) => {
  const id = nextRpcId++;
  pending.set(id, resolve);
  send({ jsonrpc: '2.0', id, method, params });
});

rl.on('line', async (line) => {
  const s = line.trim();
  if (!s) return;
  const msg = JSON.parse(s);
  if (typeof msg.id === 'number' && !msg.method && pending.has(msg.id)) {
    const fn = pending.get(msg.id);
    pending.delete(msg.id);
    fn(msg);
    return;
  }
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    return;
  }
  if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'desk-sess-1' } });
    return;
  }
  if (msg.method === 'session/prompt') {
    lastPromptId = msg.id;
    const text = msg.params?.prompt?.[0]?.text || '';
    if (text === 'crash') {
      process.exit(1);
    }
    if (text.startsWith('read:')) {
      const res = await callHost('fs/read_text_file', { path: text.slice(5) });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'desk-sess-1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: res.error ? 'ERR:' + res.error.message : 'OK:' + res.result?.content },
          },
        },
      });
      send({ jsonrpc: '2.0', id: lastPromptId, result: { stopReason: 'end_turn' } });
      return;
    }
    if (text.startsWith('write:')) {
      const [, target, content] = text.split(':');
      const res = await callHost('fs/write_text_file', { path: target, content });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'desk-sess-1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: res.error ? 'ERR:' + res.error.message : 'WROTE_OK' },
          },
        },
      });
      send({ jsonrpc: '2.0', id: lastPromptId, result: { stopReason: 'end_turn' } });
      return;
    }
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
  }
});
`,
    'utf8',
  );
  return scriptPath;
}

describe('Desktop AcpAgentClient path containment & EPIPE safety', () => {
  it('enforces validatePath realpath containment against symlink escapes and handles child crash', async () => {
    const tmp = makeTempDir('rokbot-desk-acp-');
    const ws = path.join(tmp, 'workspace');
    const outside = path.join(tmp, 'outside');
    fs.mkdirSync(ws, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(ws, 'ok.txt'), 'hello-desk', 'utf8');
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'secret-desk', 'utf8');
    fs.symlinkSync(outside, path.join(ws, 'escape-dir'));
    fs.symlinkSync(path.join(outside, 'dangling-out.txt'), path.join(ws, 'dangling-out.txt'));

    const script = createMockDesktopAcpScript(tmp);
    const texts: string[] = [];
    let exitedErr: Error | undefined;

    const client = new AcpAgentClient({
      executable: process.execPath,
      args: [script],
      cwd: ws,
      permissionMode: 'fullAccess',
      callbacks: {
        onTextDelta: (t) => texts.push(t),
        onThoughtDelta: () => {},
        onToolCall: () => {},
        onApprovalRequest: async () => 'accept',
        onExit: (err) => {
          exitedErr = err;
        },
      },
    });
    clients.push(client);

    await client.start();
    await client.ensureSession(ws);

    await client.promptTurn('read:ok.txt');
    expect(texts.join('')).toBe('OK:hello-desk');

    texts.length = 0;
    await client.promptTurn('read:../outside/secret.txt');
    expect(texts.join('')).toContain('ERR:Path outside workspace root');

    texts.length = 0;
    await client.promptTurn('read:escape-dir/secret.txt');
    expect(texts.join('')).toContain('ERR:Path outside workspace root');

    texts.length = 0;
    await client.promptTurn('write:dangling-out.txt:blocked');
    expect(texts.join('')).toContain('ERR:Path outside workspace root');
    expect(fs.existsSync(path.join(outside, 'dangling-out.txt'))).toBe(false);

    texts.length = 0;
    await client.promptTurn('write:inside-new.txt:allowed');
    expect(texts.join('')).toBe('WROTE_OK');
    expect(fs.readFileSync(path.join(ws, 'inside-new.txt'), 'utf8')).toBe('allowed');

    await expect(client.promptTurn('crash')).rejects.toThrow(/exited/);
    expect(exitedErr?.message).toContain('ACP agent exited');
  });
});
