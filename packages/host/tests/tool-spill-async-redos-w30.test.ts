import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { compileSafeGrepRegex, ToolSpillStore } from '../src/kernel/engine/tool-spill.js';
import { execMemoryPlanTool } from '../src/kernel/tools/exec-memory-plan.js';
import type { ToolRunnerAccess } from '../src/kernel/tools/types.js';

describe('ToolSpillStore readAsync and ReDoS guard (w30)', () => {
  let dir: string;
  let store: ToolSpillStore;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-spill-async-'));
    store = new ToolSpillStore(dir);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('readAsync uses zero sync fs calls and matches read() parity across edge cases', async () => {
    const trailing = store.save('agent-1', 'box_exec', 'alpha\nbeta\n');
    const empty = store.save('agent-1', 'box_exec', '');
    const crlf = store.save('agent-1', 'box_exec', 'one\r\ntwo\r\nthree');
    const chunk = '😄中"\\\u0001'.repeat(10_000);
    const largeText = [
      'header',
      chunk + ' MARKER=987 ' + chunk,
      ...Array(30).fill('MARKER=' + chunk.slice(0, 900)),
    ].join('\n');
    const budgeted = store.save('agent-1', 'box_exec', largeText);
    const multiMatch = store.save(
      'agent-1',
      'box_exec',
      JSON.stringify({
        head: '𠮷'.repeat(60_000),
        audit: '[Token-123',
        middle: '中'.repeat(45_000),
        tail: '[TOKEN-456',
      }),
    );

    const expectedCases: Array<[string, Parameters<ToolSpillStore['read']>[2]]> = [
      [trailing.spillId, {}],
      [trailing.spillId, { offset: 2, limit: 1 }],
      [trailing.spillId, { offset: 10, limit: 5 }],
      [empty.spillId, {}],
      [crlf.spillId, { offset: 1, limit: 2 }],
      [budgeted.spillId, { offset: 2 }],
      [budgeted.spillId, { grep: 'MARKER' }],
      [budgeted.spillId, { grep: '(?=中)' }],
      [multiMatch.spillId, { grep: '[token' }],
      [multiMatch.spillId, { grep: 'TOKEN-\\d+', caseInsensitive: true, limit: 1 }],
      [multiMatch.spillId, { grep: 'TOKEN-\\d+', caseInsensitive: false }],
      ['../invalid', {}],
      ['sp-0000000000000000', {}],
    ];

    const expectedResults = expectedCases.map(([id, opts]) => store.read('agent-1', id, opts));

    const readFileSyncSpy = vi.spyOn(fs, 'readFileSync');
    const realpathSyncSpy = vi.spyOn(fs, 'realpathSync');
    const lstatSyncSpy = vi.spyOn(fs, 'lstatSync');
    const existsSyncSpy = vi.spyOn(fs, 'existsSync');

    for (let i = 0; i < expectedCases.length; i++) {
      const [id, opts] = expectedCases[i]!;
      const actual = await store.readAsync('agent-1', id, opts);
      expect(actual).toEqual(expectedResults[i]);
    }

    expect(readFileSyncSpy).not.toHaveBeenCalled();
    expect(realpathSyncSpy).not.toHaveBeenCalled();
    expect(lstatSyncSpy).not.toHaveBeenCalled();
    expect(existsSyncSpy).not.toHaveBeenCalled();
  });

  it('readAsync streams across 64 KiB chunks cleanly, including huge single lines and symlinks', async () => {
    // Multi-byte UTF-8 characters spanning 64 KiB chunk boundaries and trailing empty line.
    const line1 = '界'.repeat(25_000); // 75,000 UTF-8 bytes (> 64 KiB)
    const line2 = 'x'.repeat(70_000) + 'NEEDLE_AFTER_64K';
    const spill = store.save('agent-2', 'box_exec', `${line1}\n${line2}\n`);

    const syncOffset = store.read('agent-2', spill.spillId, { offset: 1, limit: 2 });
    const asyncOffset = await store.readAsync('agent-2', spill.spillId, { offset: 1, limit: 2 });
    expect(asyncOffset).toEqual(syncOffset);
    expect(asyncOffset.totalLines).toBe(3);

    const syncGrep = store.read('agent-2', spill.spillId, { grep: 'NEEDLE_AFTER_64K' });
    const asyncGrep = await store.readAsync('agent-2', spill.spillId, { grep: 'NEEDLE_AFTER_64K' });
    expect(asyncGrep).toEqual(syncGrep);
    expect(asyncGrep.matchCount).toBe(1);

    // Reject symlinks in agent spill directory without sync fs calls
    const targetFile = path.join(dir, 'outside.txt');
    fs.writeFileSync(targetFile, 'secret');
    const linkPath = path.join(dir, 'agent-2', 'sp-symlinktest0001.txt');
    fs.symlinkSync(targetFile, linkPath);
    const linkRead = await store.readAsync('agent-2', 'sp-symlinktest0001');
    expect(linkRead).toEqual(store.read('agent-2', 'sp-symlinktest0001'));
    expect(linkRead.ok).toBe(false);
  });

  it('compileSafeGrepRegex neutralizes ReDoS hazards while preserving normal regex features', async () => {
    const adversarialLine = 'a'.repeat(50) + '!';
    const redosPatterns = [
      '(a+)+b',
      '([a-z]+)*c',
      '(a|ab)+c',
      '(?:a+){2,}b',
      '(a)\\1+',
      'a'.repeat(300),
    ];

    for (const pattern of redosPatterns) {
      const started = performance.now();
      const re = compileSafeGrepRegex(pattern, false);
      expect(re.test(adversarialLine)).toBe(false);
      expect(performance.now() - started).toBeLessThan(50);
    }

    // Literal fallback still matches the literal text if it appears in the spill.
    const literalRec = store.save('agent-redos', 'box_exec', `${adversarialLine}\nliteral (a+)+b here`);
    const started = performance.now();
    const res = await store.readAsync('agent-redos', literalRec.spillId, { grep: '(a+)+b' });
    expect(performance.now() - started).toBeLessThan(50);
    expect(res.ok).toBe(true);
    expect(res.matchCount).toBe(1);
    expect(res.content).toBe('2: literal (a+)+b here');

    // Normal safe regexes continue to work as expected.
    expect(compileSafeGrepRegex('^(result|error)=', false).test('result=42')).toBe(true);
    expect(compileSafeGrepRegex('TOKEN-\\d+', true).test('token-99')).toBe(true);
    expect(compileSafeGrepRegex('BEGIN中+END', false).test('BEGIN中中END')).toBe(true);
    expect(compileSafeGrepRegex('(?=中)', false).test('中')).toBe(true);
    expect(compileSafeGrepRegex('[token', true).test('prefix [TOKEN suffix')).toBe(true);
  });

  it('ReadSpilledOutput tool handler awaits ToolSpillStore.readAsync without calling sync read()', async () => {
    const rec = store.save('conv-1', 'box_exec', 'line-1\nline-2 target\nline-3');
    const syncSpy = vi.spyOn(store, 'read');
    const asyncSpy = vi.spyOn(store, 'readAsync');

    const runner = {
      getHooks: () => ({ toolSpills: store }),
    } as unknown as ToolRunnerAccess;

    const result = await execMemoryPlanTool(runner, 'agent-main', 'user-1', 'conv-1', 'ReadSpilledOutput', {
      spillId: rec.spillId,
      grep: 'target',
    });

    expect(syncSpy).not.toHaveBeenCalled();
    expect(asyncSpy).toHaveBeenCalledTimes(1);
    expect(asyncSpy).toHaveBeenCalledWith('conv-1', rec.spillId, { grep: 'target' });
    expect(result).toEqual({
      output: {
        ok: true,
        spillId: rec.spillId,
        content: '2: line-2 target',
        totalLines: 3,
        totalBytes: Buffer.byteLength('line-1\nline-2 target\nline-3'),
        matchCount: 1,
        truncated: false,
      },
      isError: false,
    });
  });
});
