import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HostLocalBoxClient } from '../src/box/host-local-box.js';
import { FileObservationGuard, sha256Buffer } from '../src/kernel/engine/fs-guard.js';
import { ToolSpillStore } from '../src/kernel/engine/tool-spill.js';
import type { ChatMessage } from '../src/kernel/providers/types.js';
import { capToolResultContent } from '../src/kernel/tool-results.js';
import { createHostServer } from '../src/server/app.js';

const root = '/private/var/folders/staged-projects/local/workspace-0123456789abcdef';
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length) await cleanups.pop()!();
});

function temporaryDirectory() {
  const dir = fs.mkdtempSync(path.join(process.cwd(), '.tmp-workspace-output-'));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe('workspace tool results on the model wire', () => {
  it('compacts whole-file reads without losing text or the digest, and keeps range reads unambiguous', () => {
    const content = 'const label = "猫";\r\n';
    const sha256 = sha256Buffer(Buffer.from(content));
    const length = Buffer.byteLength(content);
    const full = { path: root + '/file.js', content, offset: 0, length, size: length, eof: true, sha256 };
    const opts = { toolName: 'box_read_file' };
    const live = capToolResultContent(full, opts);
    expect(JSON.parse(live)).toEqual({ content, sha256 });
    expect(capToolResultContent(JSON.parse(JSON.stringify(full)), { ...opts, replay: true })).toBe(live);
    expect(full.path).toBe(root + '/file.js');
    for (const [offset, eof] of [[0, false], [4, true]] as const) {
      const range = { content, offset, length, size: length + 4, eof, sha256, sha256Scope: 'chunk' };
      expect(JSON.parse(capToolResultContent({ path: full.path, ...range }, opts))).toEqual(range);
    }
    const image = { path: 'photo.jpg', attachedToVision: true, width: 5, height: 2 };
    expect(capToolResultContent(image, opts)).toBe(JSON.stringify(image));
  });

  it('spills oversized reads as physical lines and bounds the preview without hiding range limits', () => {
    const spillStore = new ToolSpillStore(temporaryDirectory());
    const options = { agentId: 'bot', toolName: 'box_read_file', spillStore };
    const noise = '📦\t\u0001"'.repeat(4000);
    const content = `start${noise}\nneedle "x"\n${noise}end`;
    const length = Buffer.byteLength(content);
    const sha256 = sha256Buffer(Buffer.from(content));
    const full = { path: 'app.log', content, size: length, offset: 0, length, eof: true, sha256 };
    for (const offset of [0, 128]) {
      const read = offset ? { ...full, offset, size: length + offset, sha256Scope: 'chunk' } : full;
      const wire = capToolResultContent(read, options);
      expect(Buffer.byteLength(wire)).toBeLessThanOrEqual(4096);
      const receipt = JSON.parse(wire);
      expect(receipt).toMatchObject({ truncated: true, read: 'ReadSpilledOutput', size: read.size, sha256 });
      expect(receipt.preview).toMatch(/^start.*…\[clipped\]….*end$/u);
      expect(receipt.preview).toBe(Buffer.from(receipt.preview).toString());
      if (offset) expect(receipt).toMatchObject({ offset, length, eof: true, sha256Scope: 'chunk', hint: expect.stringContaining('box_grep') });
      else expect(receipt.sha256Scope).toBeUndefined();
      expect(spillStore.read('bot', receipt.spillId, { grep: '^needle' }))
        .toMatchObject({ totalLines: 3, totalBytes: length, matchCount: 1, content: '2: needle "x"' });
      expect(spillStore.read('bot', receipt.spillId, { offset: 2, limit: 1 }).content).toBe('2: needle "x"');
      expect(capToolResultContent(read, { ...options, replay: true })).toBe(wire);
    }
  });

  it('preserves file order, exact bytes and error evidence while trimming successful edit receipts', () => {
    const files = [{ path: 'a.ts', content: 'x' }, { path: 'b.ts', content: '猫' }]
      .map(f => ({ ...f, ok: true, bytes: Buffer.byteLength(f.content) }));
    const reads = { files: files.map(f => ({ ...f, truncated: false })) };
    const digest = sha256Buffer(Buffer.from('abc'));
    const edit = { ok: true, path: root + '/file.js', replacements: 2, sha256: digest };
    const write = { path: edit.path, offset: 0, written: 3, size: 3, sha256: digest };
    const patched = [{ path: 'a.ts', replacements: 2, created: false }, { path: 'b.ts', replacements: 1, created: true }];
    const patch = { ok: true, filesChanged: patched.map(f => ({ ...f, sha256: digest })) };
    const changes = files.map(({ path, bytes }) => ({ path, bytes }));
    const batch = { ok: true, files: changes.map(f => ({ ...f, sha256: digest })) };
    for (const [toolName, raw, expected] of [
      ['box_read_files', reads, { files }],
      ['box_edit_file', edit, { ok: true, replacements: 2 }],
      ['box_write_file', write, { ok: true, written: 3 }],
      ['box_write_file', { ...write, fileSha256: digest }, { ok: true, written: 3 }],
      ['box_apply_patch', patch, { ok: true, filesChanged: patched }],
      ['box_apply_edits', batch, { ok: true, files: changes }],
    ] as const) {
      const original = JSON.stringify(raw);
      const wire = capToolResultContent(raw, { toolName });
      expect(JSON.parse(wire)).toEqual(expected);
      expect(Buffer.byteLength(wire)).toBeLessThan(Buffer.byteLength(original));
      expect(capToolResultContent(JSON.parse(original), { toolName, replay: true })).toBe(wire);
      expect(JSON.stringify(raw)).toBe(original);
      expect(capToolResultContent(raw, { toolName: 'other' })).toBe(original);
      const failed = { ...raw, ok: false, error: 'conflict', rollbackFailed: ['a.ts'] };
      expect(capToolResultContent(failed, { toolName })).toBe(JSON.stringify(failed));
    }
    for (const partial of [{ offset: 1 }, { size: 4 }, { fileSha256: 'different' }]) {
      const raw = { ...write, ...partial };
      expect(capToolResultContent(raw, { toolName: 'box_write_file' })).toBe(JSON.stringify(raw));
    }
  });

  it('keeps the canonical Host path private on rejected edits, including a forced SHA mismatch', () => {
    const guard = new FileObservationGuard();
    const target = root + '/file.js';
    const current = { existed: true, sha256: 'a'.repeat(64) };
    const check = () => guard.checkWriteAllowed('bot', target, current, { requireReadBeforeEdit: true });
    const unread = check();
    guard.observe('bot', target, { partial: true });
    const partial = check();
    guard.observe('bot', target, { sha256: 'b'.repeat(64) });
    const stale = check();
    const conflict = guard.checkWriteAllowed('bot', target, current, { force: true, expectedSha256: 'c'.repeat(64) });
    expect([unread, partial, stale, conflict].map(r => r.code))
      .toEqual(['READ_BEFORE_EDIT', 'READ_BEFORE_EDIT', 'STALE_OBSERVATION', 'CONFLICT']);
    for (const result of [unread, partial, stale, conflict]) {
      expect(result.ok).toBe(false);
      expect(result.error).not.toContain(root);
    }
  });

  it('distinguishes full glob pages from truncated results and propagates upstream byte caps', async () => {
    const dir = temporaryDirectory();
    const wsDir = path.join(dir, 'workspace');
    const server = createHostServer({
      dataDir: dir, port: 0, forceDemoLlm: true, boxMode: 'host', hostBoxWorkspaceDir: wsDir,
    });
    cleanups.push(() => server.stop());
    const { id } = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
    const response = (stdout: string, truncated = false) => ({
      id: 'test', exitCode: 0, stdout, stderr: '', stdoutBase64: false, stderrBase64: false,
      timedOut: false, cancelled: false, signal: null, durationMs: 1, truncated,
    });
    const paths = ['/workspace/a', '/workspace/b'];

    // Local HostLocalBoxClient native glob pagination
    fs.mkdirSync(wsDir, { recursive: true });
    fs.writeFileSync(path.join(wsDir, 'a'), 'a');
    fs.writeFileSync(path.join(wsDir, 'b'), 'b');
    const glob = () => server.kernel.tools.execute('main', id, 'box_glob', { pattern: '*', maxResults: 2 });
    const realWsDir = fs.realpathSync(wsDir);
    expect((await glob()).output).toMatchObject({ matches: [path.join(realWsDir, 'a'), path.join(realWsDir, 'b')], truncated: false });
    fs.writeFileSync(path.join(wsDir, 'c'), 'c');
    expect((await glob()).output).toMatchObject({ matches: [path.join(realWsDir, 'a'), path.join(realWsDir, 'b')], truncated: true });

    // Remote client python3 glob pagination + upstream byte cap propagation
    const remoteExec = vi.fn();
    vi.spyOn(server.kernel.tools, 'withBoxClientRetry').mockImplementation(async (_a, _u, fn) => ({
      missing: false as const,
      value: await fn({ exec: remoteExec } as unknown as Parameters<typeof fn>[0]),
    }));
    remoteExec.mockResolvedValueOnce(response(JSON.stringify(paths)));
    expect((await glob()).output).toMatchObject({ matches: paths, truncated: false });
    expect(remoteExec.mock.calls[0]?.[0].cmd?.at(-1)).toBe('3');
    remoteExec.mockResolvedValueOnce(response(JSON.stringify([...paths, '/workspace/c'])));
    expect((await glob()).output).toMatchObject({ matches: paths, truncated: true });
    remoteExec.mockResolvedValueOnce(response(JSON.stringify(paths), true));
    expect((await glob()).output).toMatchObject({ matches: paths, truncated: true });

    vi.restoreAllMocks();
    const remoteGrepExec = vi.fn().mockResolvedValueOnce(response('/workspace/a:1:partial', true));
    vi.spyOn(server.kernel.tools, 'withBoxClientRetry').mockImplementationOnce(async (_a, _u, fn) => ({
      missing: false as const,
      value: await fn({ exec: remoteGrepExec } as unknown as Parameters<typeof fn>[0]),
    }));
    expect((await server.kernel.tools.execute('main', id, 'box_grep', { pattern: 'partial' })).output)
      .toMatchObject({ matches: ['/workspace/a:1:partial'], truncated: true });
  });

  it('factors out only a complete base directory, preserving line numbers, source and raw evidence', () => {
    const matches = [root + '/src/main.ts:3:import "' + root + '/dep"', root + '-alt/file.ts:1:abc', '4:' + root + '/foo'];
    const raw = { ok: true, path: root, pattern: 'import', matches: [...matches], truncated: true };
    const wire = JSON.parse(capToolResultContent(raw, { toolName: 'box_grep' }));
    expect(wire).toEqual({ ...raw, matchesRelativeToPath: true,
      matches: ['src/main.ts:3:import "' + root + '/dep"', ...matches.slice(1)] });
    expect(raw.matches).toEqual(matches);
    const single = { ...raw, matches: ['11:found', '12:found'] };
    expect(JSON.parse(capToolResultContent(single, { toolName: 'box_grep' }))).toEqual(single);
    expect(capToolResultContent(raw, { toolName: 'other' })).toBe(JSON.stringify(raw));
  });

  it('keeps glob paths complete and ordered while avoiding repeated roots', () => {
    const paths = Array.from({ length: 100 }, (_, i) => 'lib/' + i + '/config.json');
    const raw = { ok: true, path: root + '/', pattern: '**/*.json', matches: paths.map(p => root + '/' + p), truncated: false };
    const wire = capToolResultContent(raw, { toolName: 'box_glob' });
    expect(Buffer.byteLength(wire)).toBeLessThan(Buffer.byteLength(JSON.stringify(raw)) / 3);
    expect(JSON.parse(wire)).toEqual({ ...raw, matchesRelativeToPath: true, matches: paths });
    const windows = { ...raw, path: 'C:\\repo', matches: ['C:\\repo\\a.txt'] };
    expect(JSON.parse(capToolResultContent(windows, { toolName: 'box_glob' })).matches).toEqual(['a.txt']);
  });

  it('normalizes only exact absolute single-file grep prefixes and keeps the numbered source intact', () => {
    const path = root + '/events:42';
    const numbered = `17:${path}:19:original`;
    const raw = { ok: true, path, matches: [`${path}:${numbered}`, numbered, `${path}:other`, `${path}2:17:sibling`] };
    const opts = { toolName: 'box_grep' };
    expect(JSON.parse(capToolResultContent(raw, opts)).matches).toEqual([numbered, ...raw.matches.slice(1)]);
    expect(raw.matches[0]).toBe(`${path}:${numbered}`);
    const ambiguous = { ok: true, path: '17', matches: ['17:19:source'] };
    expect(JSON.parse(capToolResultContent(ambiguous, opts))).toEqual(ambiguous);
  });

  it('retains every stat column, unfamiliar listing fields and ordered batch read receipts', () => {
    const entries = Array.from({ length: 40 }, (_, i) =>
      ({ name: 'file-' + i, type: 'file', size: i, mode: '0644', mtimeMs: 100000 + i }));
    const raw = { path: root, entries };
    const wire = capToolResultContent(raw, { toolName: 'box_list_files' });
    expect(Buffer.byteLength(wire)).toBeLessThan(0.6 * Buffer.byteLength(JSON.stringify(raw)));
    const listing = JSON.parse(wire);
    expect(listing.entryFields).toEqual(Object.keys(entries[0]!));
    expect(listing.entries).toEqual(entries.map(entry => Object.values(entry)));
    const unknown = { ...raw, entries: [...entries, { name: 'new', linkTarget: '../other' }] };
    expect(capToolResultContent(unknown, { toolName: 'box_list_files' })).toBe(JSON.stringify(unknown));
    const reads = { files: [
      { ok: true, path: root + '/file-0', content: '猫', bytes: 3, truncated: false },
      { ok: false, path: 'missing', error: 'File not found', bytes: 0, truncated: false },
      { ok: true, path: 'big', content: '', bytes: 0, truncated: true, size: 123456, spillId: 'sp-abc' },
    ] };
    expect(capToolResultContent(reads, { toolName: 'box_read_files' })).toBe(JSON.stringify(reads));
  });

  it('caps broad and minified searches, with complete searchable rows retrievable by the same agent', () => {
    const spillStore = new ToolSpillStore(temporaryDirectory());
    const matches = Array.from({ length: 100 }, (_, i) => root + '/app/' + i + '.ts:22:' + 'field '.repeat(20));
    matches[0] += '🎈'.repeat(15_000) + 'near-end';
    matches[45] += 'specific-evidence';
    const raw = { ok: true, path: root, pattern: 'field', matches, truncated: false };
    const options = { toolName: 'box_grep', agentId: 'bot', spillStore };
    const wire = capToolResultContent(raw, options);
    expect(Buffer.byteLength(wire)).toBeLessThanOrEqual(4096);
    const preview = JSON.parse(wire);
    expect(preview).toMatchObject({ ok: true, truncated: true, spillRows: 100, read: 'ReadSpilledOutput' });
    expect(preview.sourceTruncated).toBeUndefined();
    expect(JSON.parse(capToolResultContent({ ...raw, truncated: true }, options)))
      .toMatchObject({ truncated: true, sourceTruncated: true });
    expect(preview.matches[0]).toMatch(/^app\/0\.ts:22:.*…\[clipped\]….*near-end$/u);
    expect(preview.matches[0]).toBe(Buffer.from(preview.matches[0]).toString('utf8'));
    expect(preview.matches.at(-1)).toContain('app/99.ts:22:');
    expect(wire).not.toContain('specific-evidence');
    expect(spillStore.read('bot', preview.spillId, { grep: 'specific-evidence' }))
      .toMatchObject({ ok: true, matchCount: 1, content: expect.stringContaining('app/45.ts:22:') });
    expect(spillStore.read('bot', preview.spillId, { grep: 'near-end' }).content).toContain('near-end');
    expect(spillStore.read('other', preview.spillId).ok).toBe(false);
    expect(capToolResultContent(raw, options)).toBe(wire);
  });

  it('replays command spill previews read-only and never resurrects an evicted spill', () => {
    const spillStore = new ToolSpillStore(temporaryDirectory(), { maxFilesPerAgent: 1 });
    const opts = { agentId: 'bot', toolName: 'box_exec', spillStore };
    const raw = { exitCode: 1, stdout: 'log\n'.repeat(10_000), stderr: 'diagnostic' };
    const live = capToolResultContent(raw, opts);
    const replay = () => capToolResultContent(raw, { ...opts, replay: true });
    expect(live).toContain('ReadSpilledOutput');
    expect(replay()).toBe(live);
    const newer = spillStore.save('bot', 'box_exec', 'later output');
    const writes = vi.spyOn(fs, 'writeFileSync');
    expect(replay()).not.toContain('ReadSpilledOutput');
    expect(writes).not.toHaveBeenCalled();
    expect(spillStore.read('bot', newer.spillId)).toMatchObject({ ok: true, content: '1: later output' });
  });

  it('replays search digest previews byte-identical on the next turn and never writes during replay', async () => {
    const dir = temporaryDirectory();
    const server = createHostServer({
      dataDir: dir, port: 0, forceDemoLlm: true, boxMode: 'host', hostBoxWorkspaceDir: path.join(dir, 'workspace'),
    });
    cleanups.push(() => server.stop());
    const { id } = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
    server.connectors.setBotToolPermissions('main', { connectors: { box: 'allow' }, tools: { box_glob: 'allow' } });
    const speaker = server.db.getAgentRecord('main')!;
    const matches = Array.from({ length: 300 }, (_, i) => root + '/project/' + i + '/main.ts');
    const output = { ok: true, path: root, matches, pattern: '**/*.ts', truncated: false };
    const live = capToolResultContent(output, { agentId: 'main', spillStore: server.kernel.toolSpills, toolName: 'box_glob' });
    expect(JSON.parse(live).spillId).toBeDefined();
    server.db.appendTranscriptEntry('main', { kind: 'message', id: 'user', role: 'user', content: 'find files', timestampMs: 1 });
    server.db.appendTranscriptEntry('main', { kind: 'tool-call', id: 'tc', toolCallId: 'call', status: 'done',
      name: 'box_glob', input: { pattern: '**/*.ts' }, timestampMs: 2 });
    server.db.appendTranscriptEntry('main', { kind: 'tool-result', id: 'tr', toolCallId: 'call', output, isError: false, timestampMs: 3 });
    const kernel = server.kernel as unknown as {
      buildChatHistory(agent: string, bot: typeof speaker, opts: { userId: string }): ChatMessage[];
    };
    const save = vi.spyOn(server.kernel.toolSpills, 'save');
    const toolMessage = kernel.buildChatHistory('main', speaker, { userId: id }).find(m => m.role === 'tool');
    const content = String(toolMessage?.content);
    // Wave 33: workspace search digests are already <= 4 KB, so replay keeps them byte-identical
    // to the live turn (preserving warm KV prefix cache and ReadSpilledOutput spillId).
    expect(content).toBe(live);
    expect(content).toContain('ReadSpilledOutput');
    expect(content).toContain(JSON.parse(live).spillId);
    expect(toolMessage?.isError).toBeUndefined();
    expect(save).not.toHaveBeenCalled();
    expect(server.db.getTranscriptEntry('main', 'tr')).toMatchObject({ output });
  });
});
