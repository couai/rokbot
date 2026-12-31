import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { MAX_ACP_LINE_CHARS, resolveContainedAcpPath, SharedAcpConnection } from '../src/acp/connection.js';
import { parseRokBotInAppUri } from '../src/deep-link.js';

const tempDirs: string[] = [];
const conns: SharedAcpConnection[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (conns.length > 0) {
    conns.pop()!.close();
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function writeMockAcpScript(dir: string): string {
  const scriptPath = path.join(dir, 'mock-acp.mjs');
  fs.writeFileSync(
    scriptPath,
    `import readline from 'node:readline';

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
let lastPromptId = 0;
const pending = new Map();
let nextRpcId = 500;

const callHost = (method, params) => new Promise((resolve) => {
  const id = nextRpcId++;
  pending.set(id, resolve);
  send({ jsonrpc: '2.0', id, method, params });
});

rl.on('line', async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (typeof msg.id === 'number' && !msg.method && pending.has(msg.id)) {
    const fn = pending.get(msg.id);
    pending.delete(msg.id);
    fn(msg);
    return;
  }
  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: { protocolVersion: 1, agentCapabilities: {} },
    });
    return;
  }
  if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-proto-1' } });
    return;
  }
  if (msg.method === 'session/prompt') {
    lastPromptId = msg.id;
    const text = msg.params?.prompt?.[0]?.text || '';
    if (text === 'crash-immediate') {
      process.exit(1);
    }
    if (text === 'flood-unbounded') {
      const oneMib = 'A'.repeat(1024 * 1024);
      for (let i = 0; i < 18; i++) {
        process.stdout.write(oneMib);
      }
      return;
    }
    if (text.startsWith('read:')) {
      const target = text.slice('read:'.length);
      const res = await callHost('fs/read_text_file', { path: target });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'sess-proto-1',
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
          sessionId: 'sess-proto-1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: res.error ? 'ERR:' + res.error.code + ':' + res.error.message : 'WROTE_OK' },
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

describe('SharedAcpConnection security & deep-link percent-encoding guards', () => {
  it('blocks symlink and dangling-symlink escapes in resolveContainedAcpPath and SharedAcpConnection', async () => {
    const tmp = makeTempDir('rokbot-proto-acp-sym-');
    const ws = path.join(tmp, 'workspace');
    const outside = path.join(tmp, 'outside');
    fs.mkdirSync(ws, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(ws, 'inside.txt'), 'safe-inside', 'utf8');
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'top-secret', 'utf8');

    const linkFile = path.join(ws, 'escape-file.txt');
    const linkDir = path.join(ws, 'escape-dir');
    const danglingLink = path.join(ws, 'dangling-escape.txt');
    fs.symlinkSync(path.join(outside, 'secret.txt'), linkFile);
    fs.symlinkSync(outside, linkDir);
    fs.symlinkSync(path.join(outside, 'created-via-dangling.txt'), danglingLink);

    expect(resolveContainedAcpPath(ws, 'inside.txt')).toBe(fs.realpathSync(path.join(ws, 'inside.txt')));
    expect(resolveContainedAcpPath(ws, 'new-subdir/file.txt')).toBe(
      path.join(fs.realpathSync(ws), 'new-subdir', 'file.txt'),
    );
    expect(() => resolveContainedAcpPath(ws, '../outside/secret.txt')).toThrow(/Path outside workspace root/);
    expect(() => resolveContainedAcpPath(ws, 'escape-file.txt')).toThrow(/Path outside workspace root/);
    expect(() => resolveContainedAcpPath(ws, 'escape-dir/secret.txt')).toThrow(/Path outside workspace root/);
    expect(() => resolveContainedAcpPath(ws, 'escape-dir/new.txt')).toThrow(/Path outside workspace root/);
    expect(() => resolveContainedAcpPath(ws, 'dangling-escape.txt')).toThrow(/Path outside workspace root/);

    const script = writeMockAcpScript(tmp);
    const chunks: string[] = [];
    const conn = new SharedAcpConnection({
      command: process.execPath,
      args: [script],
      cwd: ws,
      callbacks: {
        onUpdate: (u) => {
          if (u.type === 'agent_message_chunk') chunks.push(u.text);
        },
        onPermissionRequest: async () => ({ outcome: 'selected', optionId: 'allow_once' }),
      },
    });
    conns.push(conn);

    await conn.start();
    await conn.ensureSession(ws);

    await conn.promptTurn('read:inside.txt');
    expect(chunks.join('')).toBe('OK:safe-inside');

    chunks.length = 0;
    await conn.promptTurn('read:escape-file.txt');
    expect(chunks.join('')).toContain('ERR:Path outside workspace root');

    chunks.length = 0;
    await conn.promptTurn('read:escape-dir/secret.txt');
    expect(chunks.join('')).toContain('ERR:Path outside workspace root');

    chunks.length = 0;
    await conn.promptTurn('write:dangling-escape.txt:pwned');
    expect(chunks.join('')).toContain('Path outside workspace root');
    expect(fs.existsSync(path.join(outside, 'created-via-dangling.txt'))).toBe(false);
  });

  it('fails closed on fs/write_text_file when onPermissionRequest is unset', async () => {
    const tmp = makeTempDir('rokbot-proto-acp-fc-');
    const ws = path.join(tmp, 'workspace');
    fs.mkdirSync(ws, { recursive: true });
    const script = writeMockAcpScript(tmp);

    const chunks: string[] = [];
    const conn = new SharedAcpConnection({
      command: process.execPath,
      args: [script],
      cwd: ws,
      callbacks: {
        onUpdate: (u) => {
          if (u.type === 'agent_message_chunk') chunks.push(u.text);
        },
      },
    });
    conns.push(conn);

    await conn.start();
    await conn.ensureSession(ws);
    await conn.promptTurn('write:blocked.txt:should-not-exist');

    expect(chunks.join('')).toContain('ERR:-32001:');
    expect(fs.existsSync(path.join(ws, 'blocked.txt'))).toBe(false);
  });

  it('handles child exit and stdin EPIPE without throwing uncaught errors', async () => {
    const tmp = makeTempDir('rokbot-proto-acp-epipe-');
    const ws = path.join(tmp, 'workspace');
    fs.mkdirSync(ws, { recursive: true });
    const script = writeMockAcpScript(tmp);

    let exitErr: Error | undefined;
    const conn = new SharedAcpConnection({
      command: process.execPath,
      args: [script],
      cwd: ws,
      callbacks: {
        onExit: (err) => {
          exitErr = err;
        },
      },
    });
    conns.push(conn);

    await conn.start();
    await conn.ensureSession(ws);

    // Trigger immediate exit and also emit an async EPIPE on stdin to verify listener catches it.
    const procStdin = (conn as unknown as { proc?: { stdin?: NodeJS.WritableStream } }).proc?.stdin;
    expect(procStdin).toBeTruthy();
    const epipe = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
    expect(() => procStdin!.emit('error', epipe)).not.toThrow();

    await expect(conn.promptTurn('crash-immediate')).rejects.toThrow(/exited/);
    expect(exitErr?.message).toContain('ACP agent exited');
  });

  it('returns null instead of throwing URIError for malformed %ZZ deep links', () => {
    const malformed = [
      'rokbot://agent/%ZZ',
      'rokbot://agent/main/%ZZ',
      'rokbot://agent/main?panel=%ZZ',
      'rokbot://message/%ZZ/entry-1',
      'rokbot://message/main/%ZZ',
      'rokbot://settings/%ZZ',
      'rokbot://panel/%ZZ',
      'rokbot://panel/skills?agentId=%ZZ',
      'rokbot://plugins/%ZZ',
      'rokbot://connectors/%ZZ',
      'rokbot://admin/%ZZ',
      'rokbot://admin/media/%ZZ',
      'rokbot://computer/%ZZ',
      'rokbot://voice/%ZZ',
    ];
    for (const uri of malformed) {
      expect(() => parseRokBotInAppUri(uri)).not.toThrow();
      expect(parseRokBotInAppUri(uri)).toBeNull();
    }
  });

  it('rejects oversized un-delimited stdout chunks in SharedAcpConnection without uncaught crashes', async () => {
    const tmp = makeTempDir('rokbot-proto-acp-bounds-');
    const ws = path.join(tmp, 'workspace');
    fs.mkdirSync(ws, { recursive: true });
    const script = writeMockAcpScript(tmp);

    let exitErr: Error | undefined;
    const conn = new SharedAcpConnection({
      command: process.execPath,
      args: [script],
      cwd: ws,
      callbacks: {
        onExit: (err) => {
          exitErr = err;
        },
      },
    });
    conns.push(conn);

    await conn.start();
    await conn.ensureSession(ws);

    await expect(conn.promptTurn('flood-unbounded')).rejects.toThrow(
      new RegExp(`exceeded ${MAX_ACP_LINE_CHARS} character limit`),
    );
    expect(exitErr?.message).toContain(`exceeded ${MAX_ACP_LINE_CHARS} character limit`);
    expect(conn.isAlive).toBe(false);
  });
});
