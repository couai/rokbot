import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { StdioMcpPool } from '../src/connectors/stdio-pool.js';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

function makeTempDir(prefix = 'rokbot-w28c-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function waitForPidDead(pid: number, timeoutMs = 4_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return !isPidAlive(pid);
}

describe('Wave 28C: StdioMcpPool process-group cleanup & JSON-RPC cancellation', () => {
  const itPosix = process.platform === 'win32' ? it.skip : it;

  itPosix('kills both shell wrapper and spawned grandchild cleanly via process group on SIGTERM', async () => {
    const dir = makeTempDir();
    const scriptPath = path.join(dir, 'mcp-child.mjs');
    fs.writeFileSync(
      scriptPath,
      `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id === undefined) return;
  process.stdout.write(JSON.stringify({
    jsonrpc: '2.0',
    id: msg.id,
    result: { wrapperPid: process.ppid, childPid: process.pid }
  }) + '\\n');
});
`,
      'utf8',
    );

    const pool = new StdioMcpPool({});
    cleanups.push(() => pool.shutdownAll());

    // Preserve stdin across dash/POSIX non-interactive `&` (/dev/null default) by staging on fd 3 first.
    const cfg = {
      command: 'sh',
      args: ['-c', `exec 3<&0; ${JSON.stringify(process.execPath)} ${JSON.stringify(scriptPath)} <&3 3<&- & wait`],
    };

    const res = (await pool.request('pgroup-term', cfg, 'tools/call', {})) as {
      wrapperPid: number;
      childPid: number;
    };

    expect(res.wrapperPid).toBeGreaterThan(0);
    expect(res.childPid).toBeGreaterThan(0);
    expect(res.childPid).not.toBe(res.wrapperPid);
    expect(isPidAlive(res.wrapperPid)).toBe(true);
    expect(isPidAlive(res.childPid)).toBe(true);

    cleanups.push(() => {
      try {
        process.kill(res.childPid, 'SIGKILL');
      } catch {
        // already dead
      }
      try {
        process.kill(res.wrapperPid, 'SIGKILL');
      } catch {
        // already dead
      }
    });

    const startMs = Date.now();
    pool.close('pgroup-term');
    expect(pool.isRunning('pgroup-term')).toBe(false);

    const [wrapperDead, childDead] = await Promise.all([
      waitForPidDead(res.wrapperPid, 1_500),
      waitForPidDead(res.childPid, 1_500),
    ]);
    const elapsedMs = Date.now() - startMs;

    expect(wrapperDead).toBe(true);
    expect(childDead).toBe(true);
    // Exits promptly on SIGTERM without waiting for the 2s SIGKILL escalation timer
    expect(elapsedMs).toBeLessThan(1_500);
  });

  itPosix('escalates to SIGKILL on process group after 2s when SIGTERM is trapped', async () => {
    const dir = makeTempDir();
    const scriptPath = path.join(dir, 'mcp-trap-term.mjs');
    fs.writeFileSync(
      scriptPath,
      `
import readline from 'node:readline';
process.on('SIGTERM', () => {});
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id === undefined) return;
  process.stdout.write(JSON.stringify({
    jsonrpc: '2.0',
    id: msg.id,
    result: { wrapperPid: process.ppid, childPid: process.pid }
  }) + '\\n');
});
`,
      'utf8',
    );

    const pool = new StdioMcpPool({});
    cleanups.push(() => pool.shutdownAll());

    // Preserve stdin across dash/POSIX non-interactive `&` (/dev/null default) by staging on fd 3 first.
    const cfg = {
      command: 'sh',
      args: [
        '-c',
        `trap '' TERM; exec 3<&0; ${JSON.stringify(process.execPath)} ${JSON.stringify(scriptPath)} <&3 3<&- & wait`,
      ],
    };

    const res = (await pool.request('pgroup-sigkill', cfg, 'tools/call', {})) as {
      wrapperPid: number;
      childPid: number;
    };

    expect(res.childPid).not.toBe(res.wrapperPid);
    expect(isPidAlive(res.wrapperPid)).toBe(true);
    expect(isPidAlive(res.childPid)).toBe(true);

    cleanups.push(() => {
      try {
        process.kill(res.childPid, 'SIGKILL');
      } catch {
        // already dead
      }
      try {
        process.kill(res.wrapperPid, 'SIGKILL');
      } catch {
        // already dead
      }
    });

    pool.close('pgroup-sigkill');
    expect(pool.isRunning('pgroup-sigkill')).toBe(false);

    // Still alive shortly after SIGTERM because SIGTERM is trapped
    await new Promise((r) => setTimeout(r, 200));
    expect(isPidAlive(res.wrapperPid)).toBe(true);
    expect(isPidAlive(res.childPid)).toBe(true);

    // Reaped after 2s SIGKILL escalation
    const [wrapperDead, childDead] = await Promise.all([
      waitForPidDead(res.wrapperPid, 4_000),
      waitForPidDead(res.childPid, 4_000),
    ]);
    expect(wrapperDead).toBe(true);
    expect(childDead).toBe(true);
  }, 10_000);

  it('sends JSON-RPC notifications/cancelled on AbortSignal abort and rejects promptly', async () => {
    const dir = makeTempDir();
    const seenLog = path.join(dir, 'seen-messages.jsonl');
    const scriptPath = path.join(dir, 'mcp-cancel-observer.mjs');
    fs.writeFileSync(
      scriptPath,
      `
import fs from 'node:fs';
import readline from 'node:readline';
const seenLog = ${JSON.stringify(seenLog)};
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  fs.appendFileSync(seenLog, line + '\\n', 'utf8');
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'cancel-test', version: '1.0' } }
    }) + '\\n');
    return;
  }
  if (msg.method === 'tools/call' && msg.params?.hang) {
    // Intentionally never respond so client aborts while in-flight
    return;
  }
  if (msg.id !== undefined) {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { ok: true, id: msg.id }
    }) + '\\n');
  }
});
`,
      'utf8',
    );

    const pool = new StdioMcpPool({});
    cleanups.push(() => pool.shutdownAll());

    const cfg = { command: process.execPath, args: [scriptPath] };

    // Warm session first so we can verify both the exact hanging request id and initialized state
    const warm = (await pool.request('cancel-conn', cfg, 'tools/call', { hang: false })) as {
      ok: boolean;
      id: number;
    };
    expect(warm.ok).toBe(true);

    const ac = new AbortController();
    const startMs = Date.now();
    const inflight = pool.request('cancel-conn', cfg, 'tools/call', { hang: true }, { signal: ac.signal, timeoutMs: 30_000 });

    setTimeout(() => ac.abort(), 50);

    await expect(inflight).rejects.toMatchObject({ name: 'AbortError' });
    expect(Date.now() - startMs).toBeLessThan(1_000);
    expect(pool.isRunning('cancel-conn')).toBe(true);

    // Wait briefly for child stdin readline to flush the notification line to disk
    const deadline = Date.now() + 2_000;
    let cancelledMsg: Record<string, unknown> | undefined;
    let hungRequestId: number | undefined;
    while (Date.now() < deadline) {
      if (fs.existsSync(seenLog)) {
        const parsed = fs
          .readFileSync(seenLog, 'utf8')
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((l) => JSON.parse(l) as Record<string, unknown>);
        const hungReq = parsed.find(
          (m) => m.method === 'tools/call' && (m.params as { hang?: boolean } | undefined)?.hang === true,
        );
        if (typeof hungReq?.id === 'number') {
          hungRequestId = hungReq.id;
        }
        cancelledMsg = parsed.find((m) => m.method === 'notifications/cancelled');
        if (cancelledMsg && hungRequestId !== undefined) break;
      }
      await new Promise((r) => setTimeout(r, 20));
    }

    expect(hungRequestId).toBeTypeOf('number');
    expect(cancelledMsg).toEqual({
      jsonrpc: '2.0',
      method: 'notifications/cancelled',
      params: {
        requestId: hungRequestId,
        reason: 'Client cancelled request',
      },
    });

    // Session remains healthy and handles subsequent calls
    const followUp = (await pool.request('cancel-conn', cfg, 'tools/call', { hang: false })) as {
      ok: boolean;
      id: number;
    };
    expect(followUp.ok).toBe(true);
    expect(followUp.id).toBeGreaterThan(hungRequestId!);
  });
});
