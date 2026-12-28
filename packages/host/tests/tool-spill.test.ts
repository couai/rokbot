import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { formatSpillText, ToolSpillStore } from '../src/kernel/engine/tool-spill.js';

describe('ToolSpillStore retrieval and retention', () => {
  let dir: string;
  let store: ToolSpillStore;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-spill-'));
    store = new ToolSpillStore(dir);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('preserves actual stdout and stderr lines alongside command metadata', () => {
    const raw = { exitCode: 1, stdout: 'start\nresult=42', stderr: 'warn\nerror=99' };
    const text = formatSpillText(raw, JSON.stringify(raw));
    expect(text).toBe('{"exitCode":1}\nstdout:\nstart\nresult=42\nstderr:\nwarn\nerror=99');
    const { spillId } = store.save('a', 'box_exec', text);
    expect(store.read('a', spillId, { grep: '^(result|error)=' }).content).toBe('4: result=42\n7: error=99');
    expect(formatSpillText({ events: ['line\nline'] }, 'serialized')).toBe('serialized');
  });

  it('finds disjoint offsets in one huge JSON line, including literal fallback and case-sensitive regex', () => {
    const text = JSON.stringify({
      head: '𠮷'.repeat(60_000), audit: '[Token-123', middle: '中'.repeat(45_000), tail: '[TOKEN-456',
    });
    const { spillId } = store.save('a', 'box_exec', text);
    const read = store.read('a', spillId, { grep: '[token' });
    expect(read.matchCount).toBe(1);
    expect(read.content).toContain('"audit":"[Token-123"');
    expect(read.content).toContain('"tail":"[TOKEN-456"');
    expect(read.content).toBe(Buffer.from(read.content!).toString());
    expect(read.truncated).toBe(true);
    const exact = store.read('a', spillId, { grep: 'TOKEN-\\d+', caseInsensitive: true, limit: 1 });
    expect(exact.content).toContain('Token-123');
    expect(exact.content).not.toContain('TOKEN-456');
    const sensitive = store.read('a', spillId, { grep: 'TOKEN-\\d+', caseInsensitive: false });
    expect(sensitive.content).toContain('TOKEN-456');
    expect(sensitive.content).not.toContain('Token-123');
  });

  it('budgets the full JSON response, including escaped characters, UTF-8, line numbers and separators', () => {
    const chunk = '😄中"\\\u0001'.repeat(10_000);
    const text = ['header', chunk + ' MARKER=987 ' + chunk, ...Array(30).fill('MARKER=' + chunk.slice(0, 900))].join('\n');
    const { spillId } = store.save('a', 'box_exec', text);
    const offset = store.read('a', spillId, { offset: 2 });
    const grep = store.read('a', spillId, { grep: 'MARKER' });
    expect(offset.content).toMatch(/^2: 😄中/);
    expect(grep.content).toContain('MARKER=987');
    expect(grep.matchCount).toBe(31);
    for (const read of [offset, grep, store.read('a', spillId, { grep: '(?=中)' })]) {
      expect(read.truncated).toBe(true);
      expect(read.content).toBe(Buffer.from(read.content!).toString());
      expect(Buffer.byteLength(read.content!)).toBeLessThanOrEqual(32 * 1024);
      expect(Buffer.byteLength(JSON.stringify(read))).toBeLessThanOrEqual(32 * 1024);
    }
  });

  it('keeps a large match intact when escaped leading context would exhaust the page', () => {
    const match = 'BEGIN' + '中'.repeat(10_500) + 'END';
    const { spillId } = store.save('a', 'box_exec', '\u0001'.repeat(100_000) + match + 'z'.repeat(100_000));
    const read = store.read('a', spillId, { grep: 'BEGIN中+END' });
    expect(read.content).toContain(match);
    expect(Buffer.byteLength(JSON.stringify(read))).toBeLessThanOrEqual(32 * 1024);
  });

  it('does not evict a recreated content ID using its stale queue entry', () => {
    const scoped = new ToolSpillStore(dir, { maxFilesPerAgent: 2 });
    const first = scoped.save('a', 'box_exec', 'one');
    const second = scoped.save('a', 'box_exec', 'two');
    fs.unlinkSync(first.path);
    scoped.save('a', 'box_exec', 'one');
    scoped.save('a', 'box_exec', 'three');
    expect(fs.existsSync(first.path)).toBe(true);
    expect(fs.existsSync(second.path)).toBe(false);
  });

  it('enforces count, byte and age quotas without scanning the directory on each save', () => {
    const scoped = new ToolSpillStore(dir, { maxFilesPerAgent: 2, maxBytesPerAgent: 8, maxAgeMs: 5000 });
    const scans = vi.spyOn(fs, 'readdirSync');
    const first = scoped.save('a', 'box_exec', 'one');
    const second = scoped.save('a', 'box_exec', 'two');
    const third = scoped.save('a', 'box_exec', '3');
    expect(fs.existsSync(first.path)).toBe(false);
    expect(fs.existsSync(second.path)).toBe(true);
    const fourth = scoped.save('a', 'box_exec', '1234567');
    expect(fs.existsSync(second.path)).toBe(false);
    expect(fs.existsSync(third.path)).toBe(true);
    vi.spyOn(Date, 'now').mockReturnValue(fourth.createdAtMs + 6000);
    const fresh = scoped.save('a', 'box_exec', 'x');
    expect(fs.existsSync(fourth.path)).toBe(false);
    expect(fs.existsSync(fresh.path)).toBe(true);
    expect(scans).toHaveBeenCalledTimes(1);
  });
});
