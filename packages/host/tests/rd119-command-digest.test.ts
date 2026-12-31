import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ToolSpillStore } from '../src/kernel/engine/tool-spill.js';
import { capToolResultContent } from '../src/kernel/tool-results.js';

// RD-119 #4: command output above 8 KB is spilled and answered with a status digest.
const cleanups: Array<() => void> = [];
afterEach(() => {
  vi.restoreAllMocks();
  while (cleanups.length) cleanups.pop()!();
});

function temporaryDirectory(prefix: string) {
  const dir = fs.mkdtempSync(path.join(process.cwd(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** `lines` copies of `line`, each newline-terminated; ASCII by default so byte math stays simple. */
function logOf(lines: number, line = 'event'): string {
  return Array.from({ length: lines }, () => line).join('\n') + '\n';
}

const DIGEST_RE = /^\[(box_exec|await_shell) · exit=(-?\d+)(?: · (\d+)ms)? · (\d+) lines · [\d.]+ KB\]\n/;

describe('RD-119 #4 command output digest', () => {
  it('still inlines a 7 KB command output verbatim', () => {
    const raw = { exitCode: 0, stdout: logOf(1_000), stderr: '' };
    expect(Buffer.byteLength(JSON.stringify(raw))).toBeLessThan(8_192);
    expect(JSON.parse(capToolResultContent(raw, { toolName: 'box_exec', agentId: 'bot', spillStore: new ToolSpillStore(temporaryDirectory('.tmp-rd119-cmd-')) }))).toEqual(raw);
  });

  it.each(['box_exec', 'await_shell'])('digests a 12 KB %s output: status, line count, error|fail|warn lines and a readable spill', (toolName) => {
    const store = new ToolSpillStore(temporaryDirectory('.tmp-rd119-cmd-'));
    const onSpill = vi.fn();
    const raw = { exitCode: 1, durationMs: 1234.4, stdout: `${logOf(1_500)}ERROR: build failed`, stderr: 'warning: deprecated flag' };
    expect(Buffer.byteLength(JSON.stringify(raw))).toBeGreaterThan(8_192);
    expect(Buffer.byteLength(JSON.stringify(raw))).toBeLessThan(16_384);
    const out = capToolResultContent(raw, { toolName, agentId: 'bot', spillStore: store, onSpill });
    const [, name, exit, ms, lines] = DIGEST_RE.exec(out)!;
    // Spill text = metadata line + "stdout:" + 1,501 stdout lines + "stderr:" + 1 stderr line.
    expect([name, exit, ms, lines]).toEqual([toolName, '1', '1234', '1505']);
    expect(out).toContain('Lines matching error|fail|warn (showing 2 of 2):');
    expect(out).toMatch(/\n  L1503: ERROR: build failed\n  L1505: warning: deprecated flag\n/);
    expect(out).toContain('Call ReadSpilledOutput({ spillId: "sp-');
    expect(out).not.toContain('event');
    expect(out.length).toBeLessThan(600);
    expect(onSpill).toHaveBeenCalledTimes(1);
    // Guard: the full log stays readable through the existing spill path.
    expect(store.read('bot', /spillId="(sp-[a-f0-9]+)"/.exec(out)![1], { grep: '^ERROR' }))
      .toMatchObject({ ok: true, matchCount: 1, content: '1503: ERROR: build failed' });
  });

  it('caps diagnostic lines at 20 and reports how many matched in total', () => {
    const store = new ToolSpillStore(temporaryDirectory('.tmp-rd119-cmd-'));
    const raw = { exitCode: 1, stdout: logOf(1_000, 'warning: flaky'), stderr: '' };
    expect(Buffer.byteLength(JSON.stringify(raw))).toBeGreaterThan(8_192);
    const out = capToolResultContent(raw, { toolName: 'box_exec', agentId: 'bot', spillStore: store });
    expect(out).toContain('Lines matching error|fail|warn (showing 20 of 1000):');
    expect(out.match(/\n  L\d+: warning: flaky/g)).toHaveLength(20);
    expect(out).toContain('  L22: warning: flaky');
    expect(out).not.toContain('  L23: ');
  });

  it('clips a single huge diagnostic line', () => {
    const store = new ToolSpillStore(temporaryDirectory('.tmp-rd119-cmd-'));
    const raw = { exitCode: 1, stdout: `${logOf(600)}error: ${'x'.repeat(5_000)}`, stderr: '' };
    expect(Buffer.byteLength(JSON.stringify(raw))).toBeGreaterThan(8_192);
    const out = capToolResultContent(raw, { toolName: 'box_exec', agentId: 'bot', spillStore: store });
    const shown = /\n  (L\d+: error: x+)\n/.exec(out)![1];
    expect(shown.length).toBeLessThan(240);
    expect(out.length).toBeLessThan(1_000);
  });

  it('keeps a tail preview when nothing matched, so a clean run needs no extra round-trip', () => {
    const store = new ToolSpillStore(temporaryDirectory('.tmp-rd119-cmd-'));
    const raw = { exitCode: 0, stdout: `${logOf(1_500)}All 212 tests passed in 4.1s\n`, stderr: '' };
    expect(Buffer.byteLength(JSON.stringify(raw))).toBeGreaterThan(8_192);
    const out = capToolResultContent(raw, { toolName: 'box_exec', agentId: 'bot', spillStore: store });
    expect(out).toMatch(/^\[box_exec · exit=0 · \d+ lines · [\d.]+ KB\]\nNo lines matched error\|fail\|warn\.\nLast \d+ lines:\n {2}L\d+: /);
    expect(out).toContain('All 212 tests passed in 4.1s');
    expect(out).toContain('Full output: spillId="sp-');
    expect(out.length).toBeLessThan(1_500);
  });

  it('caps the tail preview at 15 numbered lines', () => {
    const store = new ToolSpillStore(temporaryDirectory('.tmp-rd119-cmd-'));
    const raw = { exitCode: 0, stdout: logOf(1_500), stderr: 'done' };
    const out = capToolResultContent(raw, { toolName: 'await_shell', agentId: 'bot', spillStore: store });
    expect(out).toContain('Last 15 lines:');
    expect(out.match(/\n {2}L\d+: /g)).toHaveLength(15);
    // Numbered from the end of the spilled text, so offsets match ReadSpilledOutput.
    expect(out).toMatch(/\n {2}L1504: stderr:\n {2}L1505: done\n/);
    expect(out).not.toContain('L1: event');
  });

  it('still answers with only the matching lines when there are some', () => {
    const store = new ToolSpillStore(temporaryDirectory('.tmp-rd119-cmd-'));
    const raw = { exitCode: 0, stdout: `${logOf(1_500)}warning: deprecated flag\n`, stderr: '' };
    const out = capToolResultContent(raw, { toolName: 'box_exec', agentId: 'bot', spillStore: store });
    expect(out).toMatch(/^\[box_exec · exit=0 · [^\]]+\]\nLines matching error\|fail\|warn \(showing 1 of 1\):\n {2}L1503: warning: deprecated flag\nFull output: spillId="/);
    expect(out).not.toContain('Last ');
    expect(out).not.toContain(': event');
  });

  it('leaves the 16 KB cap in place for non-command tools', () => {
    const store = new ToolSpillStore(temporaryDirectory('.tmp-rd119-cmd-'));
    const raw = { stdout: logOf(1_500), url: 'https://example.test' };
    expect(Buffer.byteLength(JSON.stringify(raw))).toBeGreaterThan(8_192);
    expect(Buffer.byteLength(JSON.stringify(raw))).toBeLessThan(16_384);
    const out = capToolResultContent(raw, { toolName: 'web_fetch', agentId: 'bot', spillStore: store });
    expect(out.startsWith('{"stdout":"event')).toBe(true);
    expect(out).not.toMatch(DIGEST_RE);
  });

  it('without a spill store, 8–16 KB stays inline and larger output truncates', () => {
    const fourteenKb = { exitCode: 0, stdout: logOf(2_000), stderr: '' };
    expect(Buffer.byteLength(JSON.stringify(fourteenKb))).toBeGreaterThan(8_192);
    expect(capToolResultContent(fourteenKb, { toolName: 'box_exec' })).toBe(JSON.stringify(fourteenKb));
    const twentyKb = { exitCode: 0, stdout: logOf(3_000), stderr: '' };
    expect(Buffer.byteLength(JSON.stringify(twentyKb))).toBeGreaterThan(16_384);
    expect(capToolResultContent(twentyKb, { toolName: 'box_exec' })).toContain('...[truncated at 16 KB]...');
  });
});
