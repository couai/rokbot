import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ToolSpillStore } from '../src/kernel/engine/tool-spill.js';
import type { ChatMessage } from '../src/kernel/providers/types.js';
import { capToolResultContent, capToolResultContentAsync, formatHistoricalToolStub } from '../src/kernel/tool-results.js';
import { createHostServer } from '../src/server/app.js';

// history replay stubs only what the live loop already spilled. Everything else —
// including 1–16 KB output that never reached the spill store and command digests that are
// already sub-2 KB — replays byte-for-byte, so a warm KV prefix cache survives the turn boundary
// and no payload is silently lost.
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length) await cleanups.pop()!();
});

function temporaryDirectory(prefix: string) {
  const dir = fs.mkdtempSync(path.join(process.cwd(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const LINES = 2_000;
function commandOutput(lines: number) {
  return {
    exitCode: 1, durationMs: 1234,
    stdout: Array.from({ length: lines }, (_, i) => `step ${i} ok`).join('\n') + '\nERROR: build failed\n',
    stderr: 'warning: deprecated flag',
  };
}
/** Just under the 16 KB inline cap, so the live loop never spills it. */
const FIFTEEN_KB = { note: 'x'.repeat(15_000) };

const STUB_RE = /^\[tool ([\w.-]+): ([^\]]*)\] Output from an earlier turn omitted; (.*)\.$/;
const kbOf = (raw: unknown) => (Buffer.byteLength(JSON.stringify(raw)) / 1024).toFixed(1);
const serialized = (raw: unknown) => JSON.stringify(raw);

describe(' formatHistoricalToolStub', () => {
  // Any non-command tool above the inline cap stubs; the payload keeps exit/stdout so every fact is checkable.
  it('stubs a spilled non-command result with exit, line count, error flag and a readable spill id', () => {
    const store = new ToolSpillStore(temporaryDirectory('.tmp-stub-'));
    const raw = commandOutput(LINES);
    const live = capToolResultContent(raw, { toolName: 'http_fetch', agentId: 'bot', spillStore: store });
    const liveSpillId = /spillId="(sp-[a-f0-9]+)"/.exec(live)![1];
    const stub = formatHistoricalToolStub(raw, { toolName: 'http_fetch', agentId: 'bot', spillStore: store, isError: true });
    const [, name, facts, hint] = STUB_RE.exec(stub)!;
    expect(name).toBe('http_fetch');
    expect(facts).toBe(`exit=1, ${LINES + 6} lines, ${kbOf(raw)} KB, isError=true, spillId=${liveSpillId}`);
    expect(hint).toBe(`call ReadSpilledOutput({ spillId: "${liveSpillId}", offset, limit, grep }) to read it back`);
    expect(stub).not.toContain('build failed');
    expect(stub.length).toBeLessThan(256);
    // Guard: the spill stays readable through the existing path.
    expect(store.read('bot', liveSpillId, { grep: '^ERROR' })).toMatchObject({ ok: true, matchCount: 1, content: `${LINES + 3}: ERROR: build failed` });
  });

  // a command already answered with a sub-2 KB digest, so stubbing it saves almost
  // nothing while rewriting the warm prefix. It replays byte-identical to the live turn.
  it('replays a spilled command result byte-identical to the live digest instead of stubbing it', () => {
    const store = new ToolSpillStore(temporaryDirectory('.tmp-stub-'));
    const raw = commandOutput(LINES);
    const live = capToolResultContent(raw, { toolName: 'box_exec', agentId: 'bot', spillStore: store });
    expect(live).toMatch(/^\[box_exec · exit=1 · 1234ms · \d+ lines · [\d.]+ KB\]\n/);
    expect(live).toContain('ERROR: build failed');
    expect(live.length).toBeLessThan(2_000);
    for (const isError of [true, false]) {
      const replayed = formatHistoricalToolStub(raw, { toolName: 'box_exec', agentId: 'bot', spillStore: store, isError });
      expect(replayed).toBe(live);
      expect(replayed).not.toMatch(STUB_RE);
    }
    const shell = { exitCode: 0, stdout: `${'step ok\n'.repeat(LINES)}` };
    const shellLive = capToolResultContent(shell, { toolName: 'await_shell', agentId: 'bot', spillStore: store });
    expect(shellLive).toMatch(/^\[await_shell · exit=0 · \d+ lines · [\d.]+ KB\]/);
    expect(formatHistoricalToolStub(shell, { toolName: 'await_shell', agentId: 'bot', spillStore: store })).toBe(shellLive);
  });

  it('replays 1–16 KB output verbatim because the live loop never spilled it', () => {
    const store = new ToolSpillStore(temporaryDirectory('.tmp-stub-'));
    expect(Buffer.byteLength(serialized(FIFTEEN_KB))).toBeGreaterThan(1_024);
    expect(Buffer.byteLength(serialized(FIFTEEN_KB))).toBeLessThan(16_384);
    const live = capToolResultContent(FIFTEEN_KB, { toolName: 'web_fetch', agentId: 'bot', spillStore: store });
    expect(live).toBe(serialized(FIFTEEN_KB));
    expect(formatHistoricalToolStub(FIFTEEN_KB, { toolName: 'web_fetch', agentId: 'bot', spillStore: store, isError: true })).toBe(live);
    expect(formatHistoricalToolStub(FIFTEEN_KB, { toolName: 'web_fetch', agentId: 'bot', spillStore: store })).not.toMatch(STUB_RE);
  });

  it('replays small command output verbatim too', () => {
    const store = new ToolSpillStore(temporaryDirectory('.tmp-stub-'));
    const raw = { exitCode: 0, stdout: `${'step ok\n'.repeat(400)}`, stderr: '' };
    expect(Buffer.byteLength(serialized(raw))).toBeLessThan(8_192);
    const stub = formatHistoricalToolStub(raw, { toolName: 'await_shell', agentId: 'bot', spillStore: store });
    expect(stub).toBe(serialized(raw));
    expect(stub).not.toContain('earlier turn');
  });

  it('keeps tiny outputs verbatim so cheap back-references survive', () => {
    const tiny = { ok: true, path: '/workspace/a.ts', bytes: 12 };
    expect(formatHistoricalToolStub(tiny, { toolName: 'box_read_file' })).toBe(capToolResultContent(tiny, { toolName: 'box_read_file' }));
    expect(formatHistoricalToolStub('done', { toolName: 'await_shell' })).toBe('done');
  });

  it('falls back to the inline cap when the spill is gone, and never writes during replay', () => {
    const raw = commandOutput(LINES);
    const store = new ToolSpillStore(temporaryDirectory('.tmp-stub-'), { maxFilesPerAgent: 1 });
    const opts = { toolName: 'http_fetch', agentId: 'bot', spillStore: store };
    capToolResultContent(raw, opts);
    store.save('bot', 'http_fetch', 'newer output'); // evicts the earlier spill
    const writes = vi.spyOn(fs, 'writeFileSync');
    const replayed = formatHistoricalToolStub(raw, opts);
    expect(replayed).not.toMatch(STUB_RE);
    expect(replayed).not.toContain('spillId=');
    expect(replayed).toContain('step 0 ok');
    expect(writes).not.toHaveBeenCalled();

    // Without a store the same thing happens: the inline cap, not a stub.
    const noStore = formatHistoricalToolStub(raw, { toolName: 'http_fetch' });
    expect(noStore).toContain('...[truncated at 16 KB]...');
    expect(noStore).not.toMatch(STUB_RE);
  });

  it('defaults the tool label and stays deterministic across calls', () => {
    const store = new ToolSpillStore(temporaryDirectory('.tmp-stub-'));
    const raw = commandOutput(LINES);
    const live = capToolResultContent(raw, { agentId: 'bot', spillStore: store });
    const spillId = /spillId="(sp-[a-f0-9]+)"/.exec(live)![1];
    const opts = { agentId: 'bot', spillStore: store };
    const a = formatHistoricalToolStub(raw, opts);
    expect(a).toBe(`[tool tool: exit=1, ${LINES + 6} lines, ${kbOf(raw)} KB, spillId=${spillId}] Output from an earlier turn omitted; call ReadSpilledOutput({ spillId: "${spillId}", offset, limit, grep }) to read it back.`);
    expect(a).toBe(formatHistoricalToolStub(raw, opts));
  });

  it('replays spilled box_read_file (>16 KB) byte-identical with sha256 and range preserved', () => {
    const store = new ToolSpillStore(temporaryDirectory('.tmp-stub-'));
    const content = Array.from({ length: 500 }, (_, i) => `line ${i + 1}: const value_${i} = "${'x'.repeat(30)}";`).join('\n');
    const byteLen = Buffer.byteLength(content);
    expect(byteLen).toBeGreaterThan(16_384);

    const wholeRead = {
      ok: true,
      path: '/workspace/big.ts',
      content,
      offset: 0,
      length: byteLen,
      size: byteLen,
      eof: true,
      sha256: 'abc123wholehash',
    };
    const wholeLive = capToolResultContent(wholeRead, { toolName: 'box_read_file', agentId: 'bot', spillStore: store });
    expect(wholeLive).toContain('"sha256":"abc123wholehash"');
    expect(wholeLive).toContain('"spillId":"sp-');
    expect(formatHistoricalToolStub(wholeRead, { toolName: 'box_read_file', agentId: 'bot', spillStore: store })).toBe(wholeLive);
    expect(formatHistoricalToolStub(wholeRead, { toolName: 'box_read_file', agentId: 'bot', spillStore: store })).not.toMatch(STUB_RE);

    const partialRead = {
      ok: true,
      path: '/workspace/big.ts',
      content,
      offset: 4096,
      length: byteLen,
      size: byteLen + 8192,
      eof: false,
      sha256: 'def456chunkhash',
      sha256Scope: 'chunk',
    };
    const partialLive = capToolResultContent(partialRead, { toolName: 'box_read_file', agentId: 'bot', spillStore: store });
    expect(partialLive).toContain('"sha256":"def456chunkhash"');
    expect(partialLive).toContain('"offset":4096');
    expect(partialLive).toContain(`"length":${byteLen}`);
    expect(partialLive).toContain('"eof":false');
    expect(partialLive).toContain('"sha256Scope":"chunk"');
    expect(formatHistoricalToolStub(partialRead, { toolName: 'box_read_file', agentId: 'bot', spillStore: store })).toBe(partialLive);
    expect(formatHistoricalToolStub(partialRead, { toolName: 'box_read_file', agentId: 'bot', spillStore: store })).not.toMatch(STUB_RE);
  });

  it('replays spilled box_grep (>4 KB) byte-identical instead of stubbing it', () => {
    const store = new ToolSpillStore(temporaryDirectory('.tmp-stub-'));
    const grepRaw = {
      ok: true,
      path: '/workspace/src',
      pattern: 'needle',
      matches: Array.from({ length: 120 }, (_, i) => `/workspace/src/mod_${i}.ts:${i + 1}: const needle = ${i};`),
    };
    expect(Buffer.byteLength(JSON.stringify(grepRaw))).toBeGreaterThan(4_096);
    const live = capToolResultContent(grepRaw, { toolName: 'box_grep', agentId: 'bot', spillStore: store });
    expect(live).toContain('"spillId":"sp-');
    expect(live).toContain('"spillRows":120');
    const replayed = formatHistoricalToolStub(grepRaw, { toolName: 'box_grep', agentId: 'bot', spillStore: store });
    expect(replayed).toBe(live);
    expect(replayed).not.toMatch(STUB_RE);
  });
});

describe(' buildChatHistory replays stubs only for earlier turns', () => {
  it('stubs the spilled historical result, keeps isError, and leaves the live turn output readable', async () => {
    const dir = temporaryDirectory('.tmp-stub-');
    const server = createHostServer({
      dataDir: dir, port: 0, forceDemoLlm: true, boxMode: 'host', hostBoxWorkspaceDir: path.join(dir, 'workspace'),
    });
    cleanups.push(() => server.stop());
    const { id } = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
    server.connectors.setBotToolPermissions('main', { connectors: { box: 'allow' }, tools: { box_read_files: 'allow' } });
    const speaker = server.db.getAgentRecord('main')!;
    // A multi-file read above the 16 KB cap: the largest non-command shape the live loop spills.
    const output = { files: [{ ok: true, path: 'build.log', content: `needle "x"\n${'compiled module\n'.repeat(1_500)}`, bytes: 24_000, truncated: false }] };
    const live = capToolResultContent(output, { agentId: 'main', spillStore: server.kernel.toolSpills, toolName: 'box_read_files' });
    const liveSpillId = /spillId="(sp-[a-f0-9]+)"/.exec(live)![1];
    expect(live).toContain('Output spilled to disk');

    server.db.appendTranscriptEntry('main', { kind: 'message', id: 'u1', role: 'user', content: 'read the build log', timestampMs: 1 });
    server.db.appendTranscriptEntry('main', { kind: 'tool-call', id: 'tc', toolCallId: 'call', status: 'error',
      name: 'box_read_files', input: { paths: ['build.log'] }, timestampMs: 2 });
    server.db.appendTranscriptEntry('main', { kind: 'tool-result', id: 'tr', toolCallId: 'call', output, isError: true, timestampMs: 3 });

    const kernel = server.kernel as unknown as {
      buildChatHistory(agent: string, bot: typeof speaker, opts: { userId: string }): ChatMessage[];
    };
    const save = vi.spyOn(server.kernel.toolSpills, 'save');
    const history = kernel.buildChatHistory('main', speaker, { userId: id });
    const toolMessage = history.find(m => m.role === 'tool')!;
    expect(toolMessage.isError).toBe(true);
    expect(String(toolMessage.content)).toMatch(new RegExp(`^\\[tool box_read_files: \\d+ lines, [\\d.]+ KB, isError=true, spillId=${liveSpillId}\\] `));
    expect(String(toolMessage.content)).not.toContain('compiled module');
    expect(save).not.toHaveBeenCalled();

    // Guard: the current turn still reads the same output in full (only history is stubbed).
    expect(live).not.toMatch(STUB_RE);
    expect(server.kernel.toolSpills.read('main', liveSpillId, { grep: 'needle' })).toMatchObject({ ok: true, matchCount: 1 });
    expect(server.db.getTranscriptEntry('main', 'tr')).toMatchObject({ output, isError: true });
  });

  // a command digest is already sub-2 KB, so it replays byte-identical rather than stubbed.
  it('replays a spilled box_exec digest byte-identical on the next turn', async () => {
    const dir = temporaryDirectory('.tmp-stub-');
    const server = createHostServer({
      dataDir: dir, port: 0, forceDemoLlm: true, boxMode: 'host', hostBoxWorkspaceDir: path.join(dir, 'workspace'),
    });
    cleanups.push(() => server.stop());
    const { id } = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
    server.connectors.setBotToolPermissions('main', { connectors: { box: 'allow' }, tools: { box_exec: 'allow' } });
    const speaker = server.db.getAgentRecord('main')!;
    const output = commandOutput(LINES);
    const live = capToolResultContent(output, { agentId: 'main', spillStore: server.kernel.toolSpills, toolName: 'box_exec' });
    expect(live).toContain('ERROR: build failed');

    server.db.appendTranscriptEntry('main', { kind: 'message', id: 'u1', role: 'user', content: 'run build', timestampMs: 1 });
    server.db.appendTranscriptEntry('main', { kind: 'tool-call', id: 'tc', toolCallId: 'call', status: 'error',
      name: 'box_exec', input: { cmd: 'make' }, timestampMs: 2 });
    server.db.appendTranscriptEntry('main', { kind: 'tool-result', id: 'tr', toolCallId: 'call', output, isError: true, timestampMs: 3 });

    const kernel = server.kernel as unknown as {
      buildChatHistory(agent: string, bot: typeof speaker, opts: { userId: string }): ChatMessage[];
    };
    const save = vi.spyOn(server.kernel.toolSpills, 'save');
    const first = kernel.buildChatHistory('main', speaker, { userId: id }).find(m => m.role === 'tool')!;
    const second = kernel.buildChatHistory('main', speaker, { userId: id }).find(m => m.role === 'tool')!;
    expect(first.isError).toBe(true);
    // Byte-identical to the live turn and across rebuilds: the KV prefix never moves.
    expect(String(first.content)).toBe(live);
    expect(String(second.content)).toBe(live);
    expect(save).not.toHaveBeenCalled();
  });

  it('replays a never-spilled 15 KB result byte-for-byte on the next turn', async () => {
    const dir = temporaryDirectory('.tmp-stub-');
    const server = createHostServer({
      dataDir: dir, port: 0, forceDemoLlm: true, boxMode: 'host', hostBoxWorkspaceDir: path.join(dir, 'workspace'),
    });
    cleanups.push(() => server.stop());
    const { id } = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
    server.connectors.setBotToolPermissions('main', { connectors: { box: 'allow' }, tools: { box_read_file: 'allow' } });
    const speaker = server.db.getAgentRecord('main')!;
    const live = capToolResultContent(FIFTEEN_KB, { agentId: 'main', spillStore: server.kernel.toolSpills, toolName: 'box_read_file' });
    // 15 KB is under the 16 KB inline cap, so the live turn keeps it whole and never spills.
    expect(live).toContain('x'.repeat(15_000));
    expect(live).not.toContain('earlier turn');

    server.db.appendTranscriptEntry('main', { kind: 'message', id: 'u1', role: 'user', content: 'read it', timestampMs: 1 });
    server.db.appendTranscriptEntry('main', { kind: 'tool-call', id: 'tc', toolCallId: 'call', status: 'done',
      name: 'box_read_file', input: { path: '/workspace/note.md' }, timestampMs: 2 });
    server.db.appendTranscriptEntry('main', { kind: 'tool-result', id: 'tr', toolCallId: 'call', output: FIFTEEN_KB, timestampMs: 3 });

    const kernel = server.kernel as unknown as {
      buildChatHistory(agent: string, bot: typeof speaker, opts: { userId: string }): ChatMessage[];
    };
    const first = kernel.buildChatHistory('main', speaker, { userId: id }).find(m => m.role === 'tool')!;
    const second = kernel.buildChatHistory('main', speaker, { userId: id }).find(m => m.role === 'tool')!;
    // Byte-identical to the live turn and across rebuilds: the KV prefix never moves.
    expect(String(first.content)).toBe(live);
    expect(String(second.content)).toBe(live);
  });

  it('replays spilled box_read_file (>16 KB) and box_grep (>4 KB) byte-identical on Turn N+1 with sha256/range preserved', async () => {
    const dir = temporaryDirectory('.tmp-stub-');
    const server = createHostServer({
      dataDir: dir, port: 0, forceDemoLlm: true, boxMode: 'host', hostBoxWorkspaceDir: path.join(dir, 'workspace'),
    });
    cleanups.push(() => server.stop());
    const { id } = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
    server.connectors.setBotToolPermissions('main', { connectors: { box: 'allow' }, tools: { box_read_file: 'allow', box_grep: 'allow' } });
    const speaker = server.db.getAgentRecord('main')!;

    const readContent = Array.from({ length: 450 }, (_, i) => `row ${i + 1}: payload_${i}_${'a'.repeat(30)}`).join('\n');
    const readBytes = Buffer.byteLength(readContent);
    const readOutput = {
      ok: true,
      path: '/workspace/data.log',
      content: readContent,
      offset: 512,
      length: readBytes,
      size: readBytes + 2048,
      eof: false,
      sha256: 'deadbeef1234',
      sha256Scope: 'chunk',
    };
    const readLive = capToolResultContent(readOutput, { agentId: 'main', spillStore: server.kernel.toolSpills, toolName: 'box_read_file' });

    const grepOutput = {
      ok: true,
      path: '/workspace/src',
      pattern: 'payload',
      matches: Array.from({ length: 100 }, (_, i) => `/workspace/src/f_${i}.ts:${i + 1}: payload_${i}`),
    };
    const grepLive = capToolResultContent(grepOutput, { agentId: 'main', spillStore: server.kernel.toolSpills, toolName: 'box_grep' });

    server.db.appendTranscriptEntry('main', { kind: 'message', id: 'u1', role: 'user', content: 'inspect files', timestampMs: 1 });
    server.db.appendTranscriptEntry('main', {
      kind: 'tool-call', id: 'tc1', toolCallId: 'call1', status: 'done',
      name: 'box_read_file', input: { path: '/workspace/data.log', offset: 512 }, timestampMs: 2,
    });
    server.db.appendTranscriptEntry('main', { kind: 'tool-result', id: 'tr1', toolCallId: 'call1', output: readOutput, timestampMs: 3 });
    server.db.appendTranscriptEntry('main', {
      kind: 'tool-call', id: 'tc2', toolCallId: 'call2', status: 'done',
      name: 'box_grep', input: { path: '/workspace/src', pattern: 'payload' }, timestampMs: 4,
    });
    server.db.appendTranscriptEntry('main', { kind: 'tool-result', id: 'tr2', toolCallId: 'call2', output: grepOutput, timestampMs: 5 });

    const kernel = server.kernel as unknown as {
      buildChatHistory(agent: string, bot: typeof speaker, opts: { userId: string }): ChatMessage[];
    };
    const save = vi.spyOn(server.kernel.toolSpills, 'save');
    const history = kernel.buildChatHistory('main', speaker, { userId: id });
    const toolMsgs = history.filter((m) => m.role === 'tool');
    expect(toolMsgs).toHaveLength(2);
    expect(String(toolMsgs[0]!.content)).toBe(readLive);
    expect(String(toolMsgs[0]!.content)).toContain('"sha256":"deadbeef1234"');
    expect(String(toolMsgs[0]!.content)).toContain('"offset":512');
    expect(String(toolMsgs[0]!.content)).toContain('"sha256Scope":"chunk"');
    expect(String(toolMsgs[1]!.content)).toBe(grepLive);
    expect(save).not.toHaveBeenCalled();
  });

  it('preserves semantically compressed Conclusion and Turn T->T+1 KV prefix for >64 KB non-command output', async () => {
    const dir = temporaryDirectory('.tmp-stub-');
    const server = createHostServer({
      dataDir: dir, port: 0, forceDemoLlm: true, boxMode: 'host', hostBoxWorkspaceDir: path.join(dir, 'workspace'),
    });
    cleanups.push(() => server.stop());
    const { id } = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
    server.connectors.setBotToolPermissions('main', { connectors: { box: 'allow' }, tools: { box_read_files: 'allow' } });
    const speaker = server.db.getAgentRecord('main')!;
    const hugeOutput = {
      files: [{ ok: true, path: 'build.log', content: `${'ok line\n'.repeat(8_500)}ERROR: upstream timeout\n${'tail line\n'.repeat(1_000)}`, bytes: 80_000, truncated: false }],
    };
    const conclusion = 'Read 9.5k lines; 1 upstream timeout at L8503.';
    const live = await capToolResultContentAsync(hugeOutput, {
      toolName: 'box_read_files',
      agentId: 'main',
      spillStore: server.kernel.toolSpills,
      isError: false,
      compress: async () => conclusion,
    });
    expect(live).toContain('Conclusion:\n' + conclusion);
    expect(live).toContain('Lines matching error|fail|warn (showing 1 of 1):');
    const spillId = /spillId="(sp-[a-f0-9]+)"/.exec(live)![1];

    server.db.appendTranscriptEntry('main', { kind: 'message', id: 'u1', role: 'user', content: 'read remote log', timestampMs: 1 });
    server.db.appendTranscriptEntry('main', {
      kind: 'tool-call', id: 'tc', toolCallId: 'call', status: 'done',
      name: 'box_read_files', input: { paths: ['build.log'] }, timestampMs: 2,
    });
    server.db.appendTranscriptEntry('main', { kind: 'tool-result', id: 'tr', toolCallId: 'call', output: hugeOutput, isError: false, timestampMs: 3 });

    const kernel = server.kernel as unknown as {
      buildChatHistory(agent: string, bot: typeof speaker, opts: { userId: string }): ChatMessage[];
    };
    const save = vi.spyOn(server.kernel.toolSpills, 'save');
    const writes = vi.spyOn(fs, 'writeFileSync');
    const first = kernel.buildChatHistory('main', speaker, { userId: id }).find((m) => m.role === 'tool')!;
    const second = kernel.buildChatHistory('main', speaker, { userId: id }).find((m) => m.role === 'tool')!;

    expect(String(first.content)).toBe(live);
    expect(String(second.content)).toBe(live);
    expect(save).not.toHaveBeenCalled();
    expect(writes).not.toHaveBeenCalled();

    // Mismatched isError must not replay the non-error compressed summary header.
    const errStub = formatHistoricalToolStub(hugeOutput, {
      toolName: 'box_read_files',
      agentId: 'main',
      spillStore: server.kernel.toolSpills,
      isError: true,
    });
    expect(errStub).toMatch(STUB_RE);
    expect(errStub).toContain(`isError=true, spillId=${spillId}`);
  });

  it('cleans up compressed preview sidecars when spills are evicted and stays read-only on replay', async () => {
    const store = new ToolSpillStore(temporaryDirectory('.tmp-stub-'), { maxFilesPerAgent: 1 });
    const hugeOutput = { body: 'z'.repeat(70_000) };
    const live = await capToolResultContentAsync(hugeOutput, {
      toolName: 'http_fetch',
      agentId: 'bot',
      spillStore: store,
      isError: true,
      compress: async () => 'Summary of 70 KB response.',
    });
    const spillId = /spillId="(sp-[a-f0-9]+)"/.exec(live)![1];
    expect(live).toContain('· compressed · ERROR]');

    const writes = vi.spyOn(fs, 'writeFileSync');
    expect(formatHistoricalToolStub(hugeOutput, { toolName: 'http_fetch', agentId: 'bot', spillStore: store, isError: true })).toBe(live);
    expect(writes).not.toHaveBeenCalled();

    // Evicting the spill must also remove its compressed preview sidecar.
    store.save('bot', 'http_fetch', 'newer spill');
    writes.mockClear();
    expect(store.findCompressedPreview('bot', spillId, true)).toBeUndefined();
    const afterEvict = formatHistoricalToolStub(hugeOutput, { toolName: 'http_fetch', agentId: 'bot', spillStore: store, isError: true });
    expect(afterEvict).toContain('...[truncated at 16 KB]...');
    expect(afterEvict).not.toContain('Conclusion:');
    expect(writes).not.toHaveBeenCalled();
  });
});
