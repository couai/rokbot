import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HostLocalBoxClient, type BoxClientLike } from '../src/box/host-local-box.js';
import { rollbackSnapshotsForRequests } from '../src/kernel/engine/fs-guard.js';
import { capToolResultContent } from '../src/kernel/tool-results.js';
import { executeBatchFiles } from '../src/kernel/tools/batch-files.js';
import { buildActionSignature } from '../src/kernel/tools/types.js';
import { classifyWorkSideEffect } from '../src/kernel/turn-continuity.js';
import { createHostServer } from '../src/server/app.js';

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  while (cleanup.length) await cleanup.pop()!();
});

function setup() {
  const dir = fs.mkdtempSync(path.join(process.cwd(), '.tmp-batch-files-'));
  const root = path.join(dir, 'workspace');
  fs.mkdirSync(root);
  const server = createHostServer({
    dataDir: dir, port: 0, forceDemoLlm: true, boxMode: 'host', hostBoxGuiEnabled: false,
    hostBoxWorkspaceDir: root, hostBoxFullFs: true, hostBoxAllowedRoots: [dir],
  });
  cleanup.push(async () => {
    await server.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const { id: userId } = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
  const runner = server.kernel.tools;
  const file = (name: string) => path.join(root, name);
  const read = (paths: unknown[]) => runner.execute('main', userId, 'box_read_files', { paths });
  const apply = (edits: unknown[], requestId = 'edit') =>
    runner.execute('main', userId, 'box_apply_edits', { edits }, { requestId });
  return { dir, file, server, runner, read, apply, userId };
}

describe('batch workspace tools', () => {
  it('isolates missing, sensitive and escaped inputs even with full Host access and extra allowed roots', async () => {
    const { dir, file, read, server } = setup();
    const outside = path.join(dir, 'outside.txt');
    fs.writeFileSync(outside, 'outside-canary');
    fs.writeFileSync(file('a'), '猫');
    fs.writeFileSync(file('b'), 'hello');
    fs.symlinkSync(outside, file('link'));
    fs.symlinkSync(dir, file('linked-dir'), 'dir');
    fs.writeFileSync(file('sensitive'), '-----BEGIN PRIVATE KEY-----');
    const result = await read(['a', 'missing', 'link', '../outside.txt', outside, 'linked-dir/outside.txt',
      '.env', 'sensitive', '/workspace/b']);
    expect(result.isError).toBeFalsy();
    const { files } = result.output as { files: Array<Record<string, unknown>> };
    expect(files[0]).toEqual({ path: 'a', ok: true, content: '猫', bytes: 3, truncated: false });
    expect(files.at(-1)).toMatchObject({ path: '/workspace/b', ok: true, content: 'hello' });
    for (const entry of files.slice(1, -1)) {
      expect(entry).toMatchObject({ ok: false, error: expect.any(String), bytes: 0, truncated: false });
      expect(entry).not.toHaveProperty('content');
    }
    expect(JSON.stringify(files)).not.toMatch(/outside-canary|BEGIN PRIVATE KEY/);
    expect(server.kernel.fsGuard.getObservation('main', 'a')?.size).toBe(3);
  });

  it('keeps escaped UTF-8 JSON within the live cap and exposes complete overflow via ReadSpilledOutput', async () => {
    const { file, read, server, runner, userId } = setup();
    const text = '🌱"\\\t'.repeat(4200);
    fs.writeFileSync(file('first'), text);
    fs.writeFileSync(file('second'), 'x'.repeat(1024 * 1024 - 9) + '\nlast-row');
    fs.writeFileSync(file('small'), '终');
    const { output } = await read(['first', 'second', 'small']);
    expect(Buffer.byteLength(JSON.stringify(output))).toBeLessThanOrEqual(32 * 1024);
    expect(JSON.parse(capToolResultContent(output))).toEqual(output);
    const { files } = output as { files: Array<{ spillId: string }> };
    expect(files[0]).toMatchObject({ truncated: true, size: Buffer.byteLength(text), spillId: expect.any(String) });
    expect(files[1]).toMatchObject({ truncated: true, size: 1024 * 1024, spillId: expect.any(String) });
    expect(files[2]).toMatchObject({ truncated: false, content: '终', bytes: 3 });
    expect(server.kernel.fsGuard.getObservation('main', 'second')).toBeUndefined();
    const spill = await runner.execute('main', userId, 'ReadSpilledOutput', {
      spillId: files[1]!.spillId, grep: 'last-row',
    });
    expect(spill.output).toMatchObject({ ok: true, content: '2: last-row' });
    expect(server.kernel.toolSpills.read('other', files[1]!.spillId).ok).toBe(false);
  });

  it('commits ordered writes and exact replacements, journals once and persists one undo record per file', async () => {
    const { file, read, apply, server, runner, userId } = setup();
    fs.writeFileSync(file('a.ts'), 'alpha');
    vi.stubEnv('ROKBOT_REQUIRE_READ_BEFORE_EDIT', '1');
    await read(['/workspace/a.ts']);
    const edits = [
      { path: 'a.ts', oldString: 'alpha', newString: 'β' },
      { path: 'dir/b.ts', content: 'gamma' },
      { path: '/workspace/a.ts', oldString: 'β', newString: '$&' },
    ];
    const execute = vi.fn(() => apply(edits));
    const params = { conversationId: 'main', turnId: 'turn:1', toolCallId: 't1',
      toolName: 'box_apply_edits', args: { edits }, execute };
    expect(await server.kernel.toolJournal.run(params)).toMatchObject({
      status: 'executed', value: { output: { ok: true, files: [
        { path: '/workspace/a.ts', bytes: 2 }, { path: 'dir/b.ts', bytes: 5 },
      ] } },
    });
    expect(await server.kernel.toolJournal.run(params)).toMatchObject({ status: 'replayed' });
    expect(execute).toHaveBeenCalledOnce();
    expect(fs.readFileSync(file('a.ts'), 'utf8')).toBe('$&');
    expect(fs.readFileSync(file('dir/b.ts'), 'utf8')).toBe('gamma');
    expect(server.db.listTurnFileSnapshotsForRequests('main', ['edit'])).toHaveLength(2);
    await runner.execute('main', userId, 'RollbackTurnFiles', { requestIds: ['edit'] });
    expect(fs.readFileSync(file('a.ts'), 'utf8')).toBe('alpha');
    expect(fs.existsSync(file('dir/b.ts'))).toBe(false);
  });

  it('preflights escapes, dangling and linked parents, stale reads and ambiguous edits before any write', async () => {
    const { dir, file, server, read, apply, runner, userId } = setup();
    const outside = path.join(dir, 'outside');
    fs.writeFileSync(outside, 'untouched');
    fs.symlinkSync(outside, file('redirect'));
    fs.linkSync(outside, file('hardlink'));
    fs.symlinkSync(path.join(dir, 'missing-dir'), file('dangling'), 'dir');
    fs.symlinkSync(dir, file('linked-dir'), 'dir');
    fs.writeFileSync(file('a'), 'one one');
    const writes = vi.spyOn(HostLocalBoxClient.prototype, 'writeFileChunk');
    for (const name of [outside, '../outside', '/workspace/../outside', 'redirect', 'hardlink', 'dangling/new', 'linked-dir/outside']) {
      expect((await apply([{ path: 'new', content: 'a' }, { path: name, content: 'b' }])).isError).toBe(true);
    }
    expect((await apply([{ path: 'a', oldString: 'one', newString: 'two' }])).isError).toBe(true);
    await read(['a']);
    fs.writeFileSync(file('a'), 'external');
    expect((await apply([{ path: 'new', content: 'a' }, { path: '/workspace/a', content: 'b' }])).output)
      .toMatchObject({ ok: false, code: 'STALE_OBSERVATION' });
    fs.writeFileSync(file('b'), 'before');
    await runner.execute('main', userId, 'box_read_file', { path: 'b' });
    fs.writeFileSync(file('b'), 'external');
    expect((await apply([{ path: '/workspace/b', content: 'changed' }])).output)
      .toMatchObject({ ok: false, code: 'STALE_OBSERVATION' });
    expect(writes).not.toHaveBeenCalled();
    expect(server.db.listTurnFileSnapshotsForRequests('main', ['edit'])).toEqual([]);
    expect(fs.existsSync(path.join(dir, 'missing-dir'))).toBe(false);
    expect(fs.readFileSync(outside, 'utf8')).toBe('untouched');
    expect(fs.readFileSync(file('a'), 'utf8')).toBe('external');
  });

  it('persists workspace confinement across later undo, even if the box or a file was swapped', async () => {
    const { server, runner, userId, dir, file, apply } = setup();
    const outside = path.join(dir, 'outside');
    fs.writeFileSync(outside, 'untouched');
    fs.writeFileSync(file('a'), 'before');
    expect((await apply([{ path: 'a', content: 'after' }])).isError).toBeFalsy();
    const snapshots = () => server.db.listTurnFileSnapshotsForRequests('main', ['edit']);
    expect(snapshots()[0]?.workspaceOnly).toBe(true);
    const remote = { readFileChunk: vi.fn(), writeFileChunk: vi.fn() } as unknown as BoxClientLike;
    const result = await executeBatchFiles(runner, remote, 'main', userId, 'box_read_files', { paths: ['a'] });
    expect(result.isError).toBe(true);
    expect((await rollbackSnapshotsForRequests(server.db, remote, 'main', ['edit'])).errors).toHaveLength(1);
    expect(remote.readFileChunk).not.toHaveBeenCalled();
    expect(remote.writeFileChunk).not.toHaveBeenCalled();
    fs.unlinkSync(file('a'));
    fs.symlinkSync(outside, file('a'));
    const undo = await runner.execute('main', userId, 'RollbackTurnFiles', { requestIds: ['edit'] });
    expect(undo.isError).toBe(true);
    expect(fs.readFileSync(outside, 'utf8')).toBe('untouched');
    expect(snapshots()).toHaveLength(1);
  });

  it('restores existing and newly created files in reverse even after a partial write throws', async () => {
    const { file, apply, read, server } = setup();
    fs.writeFileSync(file('a'), 'old');
    fs.writeFileSync(file('b'), 'untouched');
    await read(['a', 'b']);
    const oldObservation = server.kernel.fsGuard.getObservation('main', 'a');
    const original = HostLocalBoxClient.prototype.writeFileChunk;
    let count = 0;
    vi.spyOn(HostLocalBoxClient.prototype, 'writeFileChunk').mockImplementation(async function (this: HostLocalBoxClient, args) {
      if (++count === 3) {
        expect(server.db.listTurnFileSnapshotsForRequests('main', ['edit'])).toHaveLength(3);
        await original.call(this, { ...args, data: '' });
        throw new Error('simulated post-truncate failure');
      }
      return original.call(this, args);
    });
    const result = await apply([{ path: 'a', content: 'changed' }, { path: 'deep/sub/new', content: 'new' },
      { path: 'b', content: 'write fails' }]);
    expect(result).toMatchObject({ isError: true, output: {
      ok: false, rolledBack: ['b', 'deep/sub/new', 'a'], rollbackFailed: [],
    } });
    expect(fs.readFileSync(file('a'), 'utf8')).toBe('old');
    expect(fs.readFileSync(file('b'), 'utf8')).toBe('untouched');
    expect(fs.existsSync(file('deep'))).toBe(false);
    expect(server.kernel.fsGuard.getObservation('main', 'a')).toEqual(oldObservation);
    expect(server.db.listTurnFileSnapshotsForRequests('main', ['edit'])).toEqual([]);
  });

  it('fails closed on missing snapshots, malformed batches and read-only sandbox mode', async () => {
    const { server, apply, file, read } = setup();
    const edits = [{ path: 'a', content: 'test' }];
    for (const bad of [[], Array(11).fill('a')]) {
      expect((await read(bad)).isError).toBe(true);
      expect((await apply(bad.map(path => ({ path, content: 'x' })))).isError).toBe(true);
    }
    expect((await apply([{ path: 'a', content: '\ud800' }])).isError).toBe(true);
    vi.spyOn(server.db, 'recordTurnFileSnapshot').mockImplementationOnce(() => { throw new Error('storage fault'); });
    expect((await apply(edits)).output).toMatchObject({ ok: false, error: expect.stringMatching(/snapshot/) });
    vi.stubEnv('ROKBOT_HOST_SANDBOX', 'read-only');
    expect((await apply(edits)).output).toMatchObject({ ok: false, error: expect.stringMatching(/read-only/) });
    expect(fs.existsSync(file('a'))).toBe(false);
  });

  it('checks current denies before reusing an exact grant and never inherits a single-file grant', () => {
    const { runner, userId, server } = setup();
    const edit = { path: 'a', content: 'x' };
    const args = { edits: [edit] };
    const review = () => runner.checkAutoReview('main', userId, 'box_apply_edits', args);
    server.connectors.setBotToolPermissions('main', { tools: { box_apply_edits: 'allow', box_write_file: 'ask' } });
    runner.recordAlwaysAllow('main', 'single', 'local-tool-permission', buildActionSignature('box_write_file', edit));
    expect(review().required).toBe(true);
    runner.recordAlwaysAllow('main', 'batch', 'local-tool-permission', review().actionSignature);
    expect(review().required).toBe(false);
    server.connectors.setBotToolPermissions('main', { tools: { box_write_file: 'deny' } });
    expect(review().blocked).toBe(true);
  });

  it('uses the normal review, read-only, plan-mode, continuity and approval boundaries', () => {
    const { runner, userId, server } = setup();
    const args = { edits: [{ path: 'a', content: 'x' }] };
    expect(runner.isReadOnlyTool('main', 'box_read_files')).toBe(true);
    expect(runner.isReadOnlyTool('main', 'box_apply_edits')).toBe(false);
    expect(classifyWorkSideEffect({ lastActivity: 'box_apply_edits', toolCallCount: 1 })).toBe('mutating');
    expect(classifyWorkSideEffect({ lastActivity: 'box_read_files', toolCallCount: 1 })).toBe('read-only');
    expect(buildActionSignature('box_apply_edits', args)).not.toBe(
      buildActionSignature('box_apply_edits', { edits: [{ path: 'b', content: 'x' }] }));
    server.connectors.setBotToolPermissions('main', { tools: {
      box_apply_edits: 'allow', box_read_files: 'allow', box_write_file: 'deny',
      box_edit_file: 'ask', box_read_file: 'deny',
    } });
    expect(runner.checkAutoReview('main', userId, 'box_apply_edits', args).blocked).toBe(true);
    expect(runner.checkAutoReview('main', userId, 'box_apply_edits', {
      edits: [{ path: 'b', oldString: 'b', newString: 'c' }],
    }).required).toBe(true);
    expect(runner.checkAutoReview('main', userId, 'box_read_files', { paths: ['a'] }).blocked).toBe(true);
    server.kernel.planMode.enter('main');
    expect(runner.checkAutoReview('main', userId, 'box_apply_edits', args).reason).toMatch(/plan mode/i);
  });
});
