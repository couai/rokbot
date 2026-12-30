import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { writePidFileIfConfigured } from '../src/util/pid-file.js';

const dirs: string[] = [];

afterEach(() => {
  while (dirs.length > 0) {
    fs.rmSync(dirs.pop()!, { recursive: true, force: true });
  }
});

describe('Issue #609: writePidFileIfConfigured', () => {
  it('atomically creates and updates ROKBOT_PID_FILE with the given PID', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-pidfile-'));
    dirs.push(dir);
    const pidPath = path.join(dir, 'nested', 'host.pid');

    expect(writePidFileIfConfigured(12345, pidPath)).toBe(true);
    expect(fs.readFileSync(pidPath, 'utf8')).toBe('12345\n');

    expect(writePidFileIfConfigured(67890, pidPath)).toBe(true);
    expect(fs.readFileSync(pidPath, 'utf8')).toBe('67890\n');
    expect(fs.readdirSync(path.dirname(pidPath))).toEqual(['host.pid']);
  });

  it('ignores unset/blank pidPath or non-positive/non-integer PIDs', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-pidfile-'));
    dirs.push(dir);
    const pidPath = path.join(dir, 'host.pid');

    expect(writePidFileIfConfigured(12345, '')).toBe(false);
    expect(writePidFileIfConfigured(12345, '   ')).toBe(false);
    expect(writePidFileIfConfigured(0, pidPath)).toBe(false);
    expect(writePidFileIfConfigured(-1, pidPath)).toBe(false);
    expect(writePidFileIfConfigured(12.5, pidPath)).toBe(false);
    expect(fs.existsSync(pidPath)).toBe(false);
  });
});
