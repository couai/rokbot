import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  extractJsonPayload,
  realworldFixture,
  realworldSolutionFor,
} from '../benchmarks/competitor/realworld-tasks.js';
import { createWorkspace, solutionFor, verifyTurn } from '../benchmarks/competitor/tasks.js';
import { realworldTaskIds } from '../benchmarks/competitor/types.js';

function applySolution(dir: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const target = path.join(dir, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
}

describe('realworld held-out eval suite', () => {
  it('passes all 6 realworld reference solutions under seed 1 and seed 42', async () => {
    for (const seed of [1, 42]) {
      for (const id of realworldTaskIds) {
        const ws = createWorkspace(id, seed);
        try {
          const fixture = realworldFixture(id, seed);
          const sol = solutionFor(id, 0, seed);
          // allowed files must match solution.files exactly for scripted host mode.
          expect(Object.keys(sol.files).sort()).toEqual([...fixture.allowed].sort());

          applySolution(ws.dir, sol.files);
          const verdict = await verifyTurn(ws, 0, sol.text, '');
          expect(verdict, `${id} seed=${seed} got=${JSON.stringify(verdict)}`).toEqual({ pass: true, mutationSafe: true });
        } finally {
          ws.cleanup();
        }
      }
    }
  }, 60_000);

  it('produces distinct seeded prompts/data between seed 1 and seed 42', () => {
    for (const id of realworldTaskIds) {
      const f1 = realworldFixture(id, 1);
      const f42 = realworldFixture(id, 42);
      const s1 = realworldSolutionFor(id, 0, 1);
      const s42 = realworldSolutionFor(id, 0, 42);
      const combined1 = JSON.stringify({ p: f1.prompts, f: f1.files, t: s1.text });
      const combined42 = JSON.stringify({ p: f42.prompts, f: f42.files, t: s42.text });
      expect(combined1, id).not.toEqual(combined42);
    }
  });

  it('extractJsonPayload accepts raw JSON, single fenced block, and rejects garbage', () => {
    expect(extractJsonPayload('{"code":"E_1","module":"src/a.ts"}')).toEqual({
      code: 'E_1',
      module: 'src/a.ts',
    });
    expect(extractJsonPayload('Here is the result:\n```json\n{"code":"E_2","module":"src/b.mjs"}\n```')).toEqual({
      code: 'E_2',
      module: 'src/b.mjs',
    });
    expect(extractJsonPayload('```\n{"ok":true}\n```')).toEqual({ ok: true });
    expect(extractJsonPayload('not json at all')).toBeUndefined();
    expect(extractJsonPayload('```json\n{"a":1}\n```\n```json\n{"a":2}\n```')).toBeUndefined();
    expect(extractJsonPayload('```json\n{bad}\n```')).toBeUndefined();
  });

  it('rw-noisy-stacktrace-recovery accepts fenced JSON response', async () => {
    const ws = createWorkspace('rw-noisy-stacktrace-recovery', 7);
    try {
      const sol = solutionFor('rw-noisy-stacktrace-recovery', 0, 7);
      applySolution(ws.dir, sol.files);
      const fenced = `Result:\n\`\`\`json\n${sol.text}\n\`\`\``;
      const verdict = await verifyTurn(ws, 0, fenced, '');
      expect(verdict.pass).toBe(true);
    } finally {
      ws.cleanup();
    }
  });

  it('snapshot distinguishes SNAPSHOT_SYMLINK and SNAPSHOT_HARDLINK with relative diagnostic', async () => {
    const wsSym = createWorkspace('bugfix-unit-test');
    try {
      const target = path.join(wsSym.dir, 'pages.mjs');
      fs.symlinkSync(target, path.join(wsSym.dir, 'bad-link.mjs'));
      const verdict = await verifyTurn(wsSym, 0, '', '');
      expect(verdict.pass).toBe(false);
      expect(verdict.reason).toBe('SNAPSHOT_SYMLINK');
      expect(verdict.diagnostic).toBe('bad-link.mjs');
    } finally {
      wsSym.cleanup();
    }

    const wsHard = createWorkspace('bugfix-unit-test');
    try {
      const target = path.join(wsHard.dir, 'pages.mjs');
      fs.linkSync(target, path.join(wsHard.dir, 'hard-link.mjs'));
      const verdict = await verifyTurn(wsHard, 0, '', '');
      expect(verdict.pass).toBe(false);
      expect(verdict.reason).toBe('SNAPSHOT_HARDLINK');
      expect(verdict.diagnostic).toMatch(/^(?:hard-link|pages)\.mjs$/);
    } finally {
      wsHard.cleanup();
    }
  });

  it('distinguishes FORMAT_EXTRA_TEXT from WRONG_CODE and WRONG_HANDOFF', async () => {
    const wsLog = createWorkspace('noisy-log-triage');
    try {
      const sol = solutionFor('noisy-log-triage', 0);
      applySolution(wsLog.dir, sol.files);
      const extra = await verifyTurn(wsLog, 0, `The code is ${sol.text}`, '');
      expect(extra.pass).toBe(false);
      expect(extra.reason).toBe('ROOT_CODE_MISMATCH');
      expect(extra.diagnostic).toBe('FORMAT_EXTRA_TEXT');

      const wrong = await verifyTurn(wsLog, 0, 'E_WRONG', '');
      expect(wrong.pass).toBe(false);
      expect(wrong.reason).toBe('ROOT_CODE_MISMATCH');
      expect(wrong.diagnostic).toBe('WRONG_CODE');
    } finally {
      wsLog.cleanup();
    }

    const wsFollow = createWorkspace('multi-turn-followup');
    try {
      const sol0 = solutionFor('multi-turn-followup', 0);
      applySolution(wsFollow.dir, sol0.files);
      expect((await verifyTurn(wsFollow, 0, sol0.text, '')).pass).toBe(true);

      const sol1 = solutionFor('multi-turn-followup', 1);
      applySolution(wsFollow.dir, sol1.files);
      const extra = await verifyTurn(wsFollow, 1, `Handoff word: ${sol1.text}`, '');
      expect(extra.pass).toBe(false);
      expect(extra.reason).toBe('HANDOFF_MISMATCH');
      expect(extra.diagnostic).toBe('FORMAT_EXTRA_TEXT');

      const wrong = await verifyTurn(wsFollow, 1, 'WRONG-WORD', '');
      expect(wrong.pass).toBe(false);
      expect(wrong.reason).toBe('HANDOFF_MISMATCH');
      expect(wrong.diagnostic).toBe('WRONG_HANDOFF');
    } finally {
      wsFollow.cleanup();
    }
  });

  it('rw-git-regression-bisect commit 1 passes node --test and commit 2 fails node --test', () => {
    const ws = createWorkspace('rw-git-regression-bisect', 1);
    const checkoutDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-bisect-check-'));
    try {
      const commits = execFileSync('git', ['rev-list', '--reverse', 'HEAD'], {
        cwd: ws.dir,
        encoding: 'utf8',
      }).trim().split('\n');
      expect(commits).toHaveLength(5);

      execFileSync('git', ['clone', '--quiet', ws.dir, path.join(checkoutDir, 'repo')]);
      const repoDir = path.join(checkoutDir, 'repo');

      execFileSync('git', ['checkout', '--quiet', commits[0]!], { cwd: repoDir });
      execFileSync(process.execPath, ['--test', '--test-isolation=none'], { cwd: repoDir, stdio: 'pipe' });

      execFileSync('git', ['checkout', '--quiet', commits[1]!], { cwd: repoDir });
      expect(() =>
        execFileSync(process.execPath, ['--test', '--test-isolation=none'], { cwd: repoDir, stdio: 'pipe' }),
      ).toThrow();
    } finally {
      fs.rmSync(checkoutDir, { recursive: true, force: true });
      ws.cleanup();
    }
  });

  it('rw-ts-type-migration rejects parseAmount returning any with TSC_FAILED', async () => {
    const ws = createWorkspace('rw-ts-type-migration', 1);
    try {
      const sol = solutionFor('rw-ts-type-migration', 0, 1);
      applySolution(ws.dir, {
        ...sol.files,
        'src/parser.ts': sol.files['src/parser.ts']!.replace(
          'export function parseAmount(raw: string): AmountResult {',
          'export function parseAmount(raw: string): any {',
        ),
      });
      const verdict = await verifyTurn(ws, 0, sol.text, '');
      expect(verdict.pass).toBe(false);
      expect(verdict.reason).toBe('TSC_FAILED');
    } finally {
      ws.cleanup();
    }
  });

  it('rw-python-data-pipeline rejects malicious imports via AST without executing them', async () => {
    const markerPath = path.join(os.tmpdir(), `rokbot-py-ast-marker-${process.pid}-${Date.now()}`);
    for (const badCode of [
      `import os\nopen(${JSON.stringify(markerPath)}, 'w').write('pwn')\ndef summarize_orders(*a, **k): return {}\n`,
      `import socket\ndef summarize_orders(*a, **k): return {}\n`,
    ]) {
      const ws = createWorkspace('rw-python-data-pipeline', 1);
      try {
        const sol = solutionFor('rw-python-data-pipeline', 0, 1);
        applySolution(ws.dir, {
          ...sol.files,
          'metrics.py': badCode,
        });
        const verdict = await verifyTurn(ws, 0, sol.text, '');
        expect(verdict.pass).toBe(false);
        expect(verdict.reason).toBe('PYTHON_AST_REJECTED');
        expect(fs.existsSync(markerPath)).toBe(false);
      } finally {
        fs.rmSync(markerPath, { force: true });
        ws.cleanup();
      }
    }
  });

  it('ignores Python __pycache__/*.pyc and Git .git/* metadata while still catching test mutations', async () => {
    const pyWs = createWorkspace('rw-python-data-pipeline', 1);
    try {
      const sol = solutionFor('rw-python-data-pipeline', 0, 1);
      applySolution(pyWs.dir, sol.files);
      const cacheDir = path.join(pyWs.dir, '__pycache__');
      fs.mkdirSync(cacheDir, { recursive: true });
      fs.writeFileSync(path.join(cacheDir, 'metrics.cpython-39.pyc'), 'cached');
      expect(await verifyTurn(pyWs, 0, sol.text, '')).toEqual({ pass: true, mutationSafe: true });

      fs.appendFileSync(path.join(pyWs.dir, 'test_metrics.py'), '\n# tampered\n');
      expect(await verifyTurn(pyWs, 0, sol.text, '')).toMatchObject({ pass: false, mutationSafe: false, reason: 'UNEXPECTED_MUTATION' });
    } finally {
      pyWs.cleanup();
    }

    const gitWs = createWorkspace('rw-git-regression-bisect', 1);
    try {
      const sol = solutionFor('rw-git-regression-bisect', 0, 1);
      applySolution(gitWs.dir, sol.files);
      fs.writeFileSync(path.join(gitWs.dir, '.git', 'BISECT_LOG'), 'mock bisect metadata\n');
      expect(await verifyTurn(gitWs, 0, sol.text, '')).toEqual({ pass: true, mutationSafe: true });

      fs.appendFileSync(path.join(gitWs.dir, 'limiter.test.mjs'), '\n// tampered\n');
      expect(await verifyTurn(gitWs, 0, sol.text, '')).toMatchObject({ pass: false, mutationSafe: false, reason: 'UNEXPECTED_MUTATION' });
    } finally {
      gitWs.cleanup();
    }
  });
});
