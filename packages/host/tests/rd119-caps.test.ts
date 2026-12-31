import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ToolSpillStore } from '../src/kernel/engine/tool-spill.js';
import { capToolResultContent } from '../src/kernel/tool-results.js';

// RD-119: tighter inline caps so a single tool result cannot flood the context.
const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

function temporaryDirectory(prefix: string) {
  const dir = fs.mkdtempSync(path.join(process.cwd(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function payload(bytes: number): string {
  // Distinct line numbers keep head/tail assertions unambiguous.
  const lines: string[] = [];
  let total = 0;
  for (let i = 0; total < bytes; i++) {
    const line = `line-${String(i).padStart(6, '0')} ${'x'.repeat(48)}\n`;
    lines.push(line);
    total += Buffer.byteLength(line);
  }
  return lines.join('');
}

describe('RD-119 #1 live inline cap is 16 KB', () => {
  it('returns a 12 KB output verbatim', () => {
    const text = payload(12 * 1024);
    expect(Buffer.byteLength(text)).toBeLessThan(16_384);
    expect(JSON.parse(capToolResultContent({ stdout: text }, { toolName: 'web_fetch' })).stdout).toBe(text);
  });

  it('truncates a 20 KB output at 16 KB when no spill store is configured', () => {
    const text = payload(20 * 1024);
    const out = capToolResultContent({ stdout: text }, { toolName: 'web_fetch' });
    expect(out).toContain('...[truncated at 16 KB]...');
    expect(out.length).toBeLessThan(16_384);
    expect(out.startsWith('{"stdout":"line-000000')).toBe(true);
    expect(out.endsWith('\\n"}')).toBe(true);
  });

  it('spills a 20 KB output instead of truncating once a store is available', () => {
    const store = new ToolSpillStore(temporaryDirectory('.tmp-rd119-caps-'));
    const text = payload(20 * 1024);
    const out = capToolResultContent({ stdout: text }, { toolName: 'web_fetch', agentId: 'bot', spillStore: store });
    expect(out).toContain('ReadSpilledOutput');
    expect(out).not.toContain('truncated at 16 KB');
    expect(Buffer.byteLength(out)).toBeLessThan(16_384);
  });
});

describe('RD-119 #2 non-command spill preview keeps a 3 000-char head', () => {
  it('defaults to head 3 000 / tail 4 000 and stays readable through the spill store', () => {
    const store = new ToolSpillStore(temporaryDirectory('.tmp-rd119-caps-'));
    const text = payload(40 * 1024);
    const rec = store.save('bot', 'web_fetch', text);
    const preview = store.formatPreview(text, rec);
    expect(preview.startsWith(text.slice(0, 3_000))).toBe(true);
    expect(preview).toContain(`spillId="${rec.spillId}"`);
    expect(preview.endsWith(text.slice(-4_000))).toBe(true);
    expect(preview.length).toBeLessThan(8_000);
    expect(store.read('bot', rec.spillId).ok).toBe(true);
  });

  it('still honours an explicit headChars with a 200-char floor', () => {
    const store = new ToolSpillStore(temporaryDirectory('.tmp-rd119-caps-'));
    const text = payload(40 * 1024);
    const rec = store.save('bot', 'web_fetch', text);
    expect(store.formatPreview(text, rec, { headChars: 200, tailChars: 100 }).startsWith(text.slice(0, 200))).toBe(true);
    expect(store.formatPreview(text, rec, { headChars: 10 }).startsWith(text.slice(0, 200))).toBe(true);
  });
});
