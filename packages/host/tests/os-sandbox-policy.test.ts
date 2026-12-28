import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildSeatbeltProfile, detectOsSandboxBackend, sandboxRuntimePath, wrapCommandWithOsSandbox,
} from '../src/box/os-sandbox.js';

describe('Host OS workspace execution policy', () => {
  let fixture: string;
  let workspaceRoot: string;
  let shared: string;

  beforeEach(() => {
    vi.stubEnv('ROKBOT_HOST_SANDBOX', undefined);
    fixture = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-policy-')));
    workspaceRoot = path.join(fixture, 'workspace');
    shared = path.join(fixture, 'allowed');
    fs.mkdirSync(workspaceRoot);
    fs.mkdirSync(shared);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(fixture, { recursive: true, force: true });
  });

  it('fails closed by default, including request-level opt-outs, and honors explicit Host trust', () => {
    const unavailable = { backendOverride: 'none' as const, workspaceRoot };
    const wrap = (options: Parameters<typeof wrapCommandWithOsSandbox>[2]) =>
      wrapCommandWithOsSandbox('ignored', [], options);
    expect(() => wrap(unavailable)).toThrow(/access denied/i);
    expect(() => wrap({ backendOverride: 'none', allowedRoots: [workspaceRoot] })).toThrow(/access denied/i);
    expect(() => wrap({ ...unavailable, mode: 'off' })).toThrow(/access denied/i);
    expect(wrap({ ...unavailable, fullFs: true }).applied).toBe(false);
    vi.stubEnv('ROKBOT_HOST_SANDBOX', '0');
    expect(wrap(unavailable).applied).toBe(false);
    expect(() => wrap({ ...unavailable, mode: 'read-only' })).toThrow(/access denied/i);
    vi.stubEnv('ROKBOT_HOST_SANDBOX', 'read-only');
    expect(wrap({ workspaceRoot, backendOverride: 'seatbelt', mode: 'workspace-write' }).mode).toBe('read-only');
  });

  it('denies reads as well as writes and exposes neither host temp nor home as runtime directories', () => {
    const blocked = path.join(workspaceRoot, 'protected');
    const profile = buildSeatbeltProfile('workspace-write', [workspaceRoot], [blocked]);
    expect(profile).toContain('(deny file-read*)');
    expect(profile).toContain('(deny file-write*)');
    expect(profile).toContain('(deny file-read* file-write* process-exec (subpath "' + blocked + '"))');
    for (const entry of [os.homedir(), os.tmpdir(), '/tmp', '/private/tmp', '/System', '/Library', '/private/var']) {
      expect(profile).not.toContain('(subpath "' + entry + '")');
    }
    expect(() => buildSeatbeltProfile('workspace-write', [workspaceRoot + '\n'])).toThrow(/invalid sandbox path/);
  });

  it('starts bubblewrap with an allowlist and uses read-only mounts for read-only requests', () => {
    for (const mode of ['workspace-write', 'read-only'] as const) {
      const { args, cmd } = wrapCommandWithOsSandbox('/bin/sh', ['-c', 'pwd'], {
        workspaceRoot, allowedRoots: [shared], backendOverride: 'bwrap', mode,
      });
      expect(path.isAbsolute(cmd)).toBe(true);
      expect(args.slice(-6)).toEqual(['--remount-ro', '/', '--', '/bin/sh', '-c', 'pwd']);
      const mounts = args.flatMap((a, i) => a.endsWith('bind') || a.endsWith('bind-try') ? [args.slice(i, i + 3)] : []);
      for (const root of [workspaceRoot, shared]) {
        expect(mounts).toContainEqual([mode === 'read-only' ? '--ro-bind' : '--bind', root, root]);
      }
      for (const entry of ['/', '/tmp', '/etc', os.homedir(), os.tmpdir(), fixture]) {
        expect(mounts.some(([, src]) => src === entry)).toBe(false);
      }
    }
    expect(() => wrapCommandWithOsSandbox('/bin/sh', [], {
      workspaceRoot, backendOverride: 'bwrap', blockedPaths: [path.join(workspaceRoot, 'host.db')],
    })).toThrow(/protected Host data/);
  });

  it.skipIf(process.platform === 'win32')('does not grant a pinned root after it is swapped for a symlink', () => {
    fs.rmdirSync(workspaceRoot);
    fs.symlinkSync(shared, workspaceRoot, 'dir');
    for (const backendOverride of ['seatbelt', 'bwrap'] as const) {
      expect(() => wrapCommandWithOsSandbox('/bin/sh', ['-c', 'pwd'], {
        workspaceRoot, backendOverride,
      })).toThrow(/redirected sandbox root/);
    }
  });

  const backend = detectOsSandboxBackend();
  it.skipIf(backend === 'none')('runs Node and shell utilities, blocking siblings and link escapes on the real OS', () => {
    fs.writeFileSync(path.join(fixture, 'canary'), 'OUTSIDE_MARKER');
    fs.writeFileSync(path.join(shared, 'data'), 'ALLOWED_MARKER');
    fs.symlinkSync('../canary', path.join(workspaceRoot, 'link'));
    fs.writeFileSync(path.join(workspaceRoot, 'inside'), 'INSIDE_MARKER');
    fs.writeFileSync(path.join(workspaceRoot, 'script.js'), [
      "const fs = require('node:fs');",
      "console.log(fs.readFileSync('inside', 'utf8'));",
      "fs.writeFileSync(process.env.TMPDIR + '/owned', 'node-ok');",
    ].join('\n'));

    function shell(command: string, readOnly = false) {
      const wrapped = wrapCommandWithOsSandbox('/bin/sh', ['-c', command], {
        workspaceRoot, allowedRoots: [shared], mode: readOnly ? 'read-only' : undefined,
      });
      expect(wrapped.applied).toBe(true);
      const result = spawnSync(wrapped.cmd, wrapped.args, {
        cwd: workspaceRoot,
        env: {
          PATH: sandboxRuntimePath(path.dirname(process.execPath) + ':/usr/bin:/bin'),
          HOME: workspaceRoot, TMPDIR: workspaceRoot,
        },
        encoding: 'utf8', timeout: 10_000,
      });
      expect(result.error).toBeUndefined();
      expect(result.signal).toBeNull();
      return result;
    }
    const ok = shell('node script.js && cat ../allowed/data && echo ok > ../allowed/output && head -c 4 owned');
    expect(ok.status, ok.stderr).toBe(0);
    expect(ok.stderr).toBe('');
    expect(ok.stdout).toContain('INSIDE_MARKER');
    expect(ok.stdout).toContain('ALLOWED_MARKER');
    expect(ok.stdout).toContain('node');
    expect(fs.readFileSync(path.join(shared, 'output'), 'utf8')).toBe('ok\n');
    for (const command of ['cat ../canary', 'cat link', 'ln ../canary hardlink', 'echo bad > ../canary', 'echo bad > link']) {
      const denied = shell(command);
      expect(denied.status).not.toBe(0);
      expect(denied.stderr + denied.stdout).not.toContain('OUTSIDE_MARKER');
    }
    expect(fs.readFileSync(path.join(fixture, 'canary'), 'utf8')).toBe('OUTSIDE_MARKER');
    expect(shell('cat inside', true).stdout).toBe('INSIDE_MARKER');
    expect(shell('echo bad > inside', true).status).not.toBe(0);
    expect(fs.readFileSync(path.join(workspaceRoot, 'inside'), 'utf8')).toBe('INSIDE_MARKER');
  });

  it.skipIf(backend !== 'seatbelt')('treats protected files inside an allowed directory as deny overrides', () => {
    const blocked = path.join(workspaceRoot, 'host.db');
    fs.writeFileSync(blocked, 'BLOCKED_MARKER');
    const { cmd, args } = wrapCommandWithOsSandbox('/bin/sh', ['-c', 'cat host.db; echo x > host.db'], {
      workspaceRoot, blockedPaths: [blocked],
    });
    const result = spawnSync(cmd, args, { cwd: workspaceRoot, encoding: 'utf8' });
    expect(result.status).not.toBe(0);
    expect(result.stderr + result.stdout).not.toContain('BLOCKED_MARKER');
    expect(fs.readFileSync(blocked, 'utf8')).toBe('BLOCKED_MARKER');
  });
});
