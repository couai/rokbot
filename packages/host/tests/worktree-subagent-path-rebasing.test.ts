import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { HostLocalBoxClient } from '../src/box/host-local-box.js';
import {
  createIsolatedWorktree,
  rebaseWorktreePath,
  rebaseWorktreeToolArgs,
  WorktreePathEscapeError,
} from '../src/kernel/engine/worktree-isolation.js';
import { createHostServer } from '../src/server/app.js';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function initGitRepo(repoDir: string, files: Record<string, string>): void {
  execFileSync('git', ['init'], { cwd: repoDir, stdio: 'pipe' });
  execFileSync('git', ['config', 'core.autocrlf', 'false'], { cwd: repoDir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir, stdio: 'pipe' });
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(repoDir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
  execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'pipe' });
}

async function createMockOpenAi(
  responder: (body: Record<string, unknown>) => {
    text?: string;
    toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
  },
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(Buffer.from(c)));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, unknown>;
      const reply = responder(body);
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      const toolCalls = (reply.toolCalls ?? []).map((tc, i) => ({
        index: i,
        id: tc.id,
        type: 'function',
        function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
      }));
      const delta: Record<string, unknown> = {};
      if (reply.text) delta.content = reply.text;
      if (toolCalls.length > 0) delta.tool_calls = toolCalls;
      res.write(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: null }] })}\n\n`);
      res.write(
        `data: ${JSON.stringify({
          choices: [{ delta: {}, finish_reason: toolCalls.length > 0 ? 'tool_calls' : 'stop' }],
          usage: { prompt_tokens: 100, completion_tokens: 20 },
        })}\n\n`,
      );
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return {
    url: `http://127.0.0.1:${port}/v1`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe('worktree subagent path rebasing', () => {
  const mainRoot = path.resolve(os.tmpdir(), 'rokbot-unit-main-repo');
  const wtRoot = path.join(mainRoot, '.rokbot-worktrees', 'sub-42');

  describe('rebaseWorktreePath', () => {
    it('rebases /workspace aliases, relative paths, normalized subpaths, and preserves worktree paths', () => {
      expect(rebaseWorktreePath('/workspace', wtRoot)).toBe(wtRoot);
      expect(rebaseWorktreePath('/workspace/', wtRoot)).toBe(wtRoot);
      expect(rebaseWorktreePath('/workspace/sub/file.ts', wtRoot)).toBe(path.join(wtRoot, 'sub', 'file.ts'));
      expect(rebaseWorktreePath('/workspace//sub/file.ts', wtRoot)).toBe(path.join(wtRoot, 'sub', 'file.ts'));
      expect(rebaseWorktreePath('/workspace/a/b/../c.ts', wtRoot)).toBe(path.join(wtRoot, 'a', 'c.ts'));
      expect(rebaseWorktreePath('src/foo.ts', wtRoot)).toBe(path.join(wtRoot, 'src', 'foo.ts'));
      expect(rebaseWorktreePath('./src/foo.ts', wtRoot)).toBe(path.join(wtRoot, 'src', 'foo.ts'));
      expect(rebaseWorktreePath('.', wtRoot)).toBe(wtRoot);
      expect(rebaseWorktreePath(wtRoot, wtRoot)).toBe(wtRoot);
      expect(rebaseWorktreePath(path.join(wtRoot, 'already', 'there.ts'), wtRoot)).toBe(
        path.join(wtRoot, 'already', 'there.ts'),
      );
      // Unrelated absolute paths outside workspace/worktree are preserved.
      expect(rebaseWorktreePath('/workspace-other/file.ts', wtRoot)).toBe('/workspace-other/file.ts');
      expect(rebaseWorktreePath('/home/box/notes.txt', wtRoot)).toBe('/home/box/notes.txt');
    });

    it('rebases absolute main-workspace paths into worktree when mainWorkspaceRoot is provided, excluding sibling worktrees', () => {
      const opts = { mainWorkspaceRoot: mainRoot };
      expect(rebaseWorktreePath(mainRoot, wtRoot, opts)).toBe(wtRoot);
      expect(rebaseWorktreePath(path.join(mainRoot, 'src', 'index.ts'), wtRoot, opts)).toBe(
        path.join(wtRoot, 'src', 'index.ts'),
      );
      const sibling = path.join(mainRoot, '.rokbot-worktrees', 'sub-99', 'src', 'index.ts');
      expect(rebaseWorktreePath(sibling, wtRoot, opts)).toBe(sibling);
    });

    it('rejects .. traversal escaping worktreeRoot', () => {
      for (const escaping of [
        '../outside.ts',
        '../../src/main.ts',
        '/workspace/../outside.ts',
        '/workspace/../../src/main.ts',
        '/workspace//../../src/main.ts',
        `${wtRoot}/../../src/main.ts`,
      ]) {
        expect(() => rebaseWorktreePath(escaping, wtRoot)).toThrow(WorktreePathEscapeError);
      }
    });
  });

  describe('rebaseWorktreeToolArgs', () => {
    it('rebases path arguments for box_read_file, box_write_file, box_edit_file, and box_mkdir', () => {
      for (const tool of ['box_read_file', 'box_write_file', 'box_edit_file', 'box_mkdir']) {
        expect(rebaseWorktreeToolArgs(tool, { path: 'src/a.ts' }, wtRoot)).toEqual({
          path: path.join(wtRoot, 'src', 'a.ts'),
        });
        expect(rebaseWorktreeToolArgs(tool, { path: '/workspace/src/a.ts' }, wtRoot)).toEqual({
          path: path.join(wtRoot, 'src', 'a.ts'),
        });
        expect(rebaseWorktreeToolArgs(tool, { path: '/workspace' }, wtRoot)).toEqual({
          path: wtRoot,
        });
        const already = path.join(wtRoot, 'src', 'a.ts');
        expect(rebaseWorktreeToolArgs(tool, { path: already }, wtRoot)).toEqual({
          path: already,
        });
        // Does not inject cwd onto file tools.
        expect(rebaseWorktreeToolArgs(tool, { path: 'src/a.ts' }, wtRoot)).not.toHaveProperty('cwd');
      }
    });

    it('rebases or defaults path to worktreeRoot for box_list_files, box_glob, and box_grep', () => {
      for (const tool of ['box_list_files', 'box_glob', 'box_grep']) {
        expect(rebaseWorktreeToolArgs(tool, { pattern: '*.ts' }, wtRoot)).toEqual({
          pattern: '*.ts',
          path: wtRoot,
        });
        expect(rebaseWorktreeToolArgs(tool, { path: '' }, wtRoot)).toEqual({
          path: wtRoot,
        });
        expect(rebaseWorktreeToolArgs(tool, { path: '/workspace' }, wtRoot)).toEqual({
          path: wtRoot,
        });
        expect(rebaseWorktreeToolArgs(tool, { path: '/workspace/packages/host' }, wtRoot)).toEqual({
          path: path.join(wtRoot, 'packages', 'host'),
        });
        expect(rebaseWorktreeToolArgs(tool, { path: 'packages/host' }, wtRoot)).toEqual({
          path: path.join(wtRoot, 'packages', 'host'),
        });
        const already = path.join(wtRoot, 'packages', 'host');
        expect(rebaseWorktreeToolArgs(tool, { path: already }, wtRoot)).toEqual({
          path: already,
        });
      }
    });

    it('rebases paths array for box_read_files and edits[].path for box_apply_edits and box_apply_patch', () => {
      const already = path.join(wtRoot, 'existing.ts');
      const readArgs = { paths: ['a.ts', '/workspace/sub/b.ts', already] };
      expect(rebaseWorktreeToolArgs('box_read_files', readArgs, wtRoot)).toEqual({
        paths: [path.join(wtRoot, 'a.ts'), path.join(wtRoot, 'sub', 'b.ts'), already],
      });
      // Original args object is not mutated.
      expect(readArgs.paths[0]).toBe('a.ts');

      for (const tool of ['box_apply_edits', 'box_apply_patch']) {
        const editsArgs = {
          edits: [
            { path: 'rel.ts', oldString: 'x', newString: 'y' },
            { path: '/workspace/sub/ws.ts', newString: 'z', createIfMissing: true },
            { path: already, oldString: 'a', newString: 'b' },
          ],
        };
        expect(rebaseWorktreeToolArgs(tool, editsArgs, wtRoot)).toEqual({
          edits: [
            { path: path.join(wtRoot, 'rel.ts'), oldString: 'x', newString: 'y' },
            { path: path.join(wtRoot, 'sub', 'ws.ts'), newString: 'z', createIfMissing: true },
            { path: already, oldString: 'a', newString: 'b' },
          ],
        });
        expect(editsArgs.edits[0]!.path).toBe('rel.ts');
      }
    });

    it('defaults and rebases cwd for box_exec and await_shell', () => {
      for (const tool of ['box_exec', 'await_shell']) {
        expect(rebaseWorktreeToolArgs(tool, { command: 'ls' }, wtRoot)).toEqual({
          command: 'ls',
          cwd: wtRoot,
        });
        expect(rebaseWorktreeToolArgs(tool, { command: 'ls', cwd: '' }, wtRoot)).toEqual({
          command: 'ls',
          cwd: wtRoot,
        });
        expect(rebaseWorktreeToolArgs(tool, { command: 'ls', cwd: '/workspace/src' }, wtRoot)).toEqual({
          command: 'ls',
          cwd: path.join(wtRoot, 'src'),
        });
        expect(rebaseWorktreeToolArgs(tool, { command: 'ls', cwd: 'src' }, wtRoot)).toEqual({
          command: 'ls',
          cwd: path.join(wtRoot, 'src'),
        });
        const already = path.join(wtRoot, 'src');
        expect(rebaseWorktreeToolArgs(tool, { command: 'ls', cwd: already }, wtRoot)).toEqual({
          command: 'ls',
          cwd: already,
        });
      }
    });

    it('leaves non-worktree tools untouched', () => {
      const original = { query: 'test', path: '/workspace/foo.ts' };
      expect(rebaseWorktreeToolArgs('WebSearch', original, wtRoot)).toBe(original);
    });
  });

  describe('real HostLocalBoxClient filesystem isolation', () => {
    it('routes write, read, mkdir, list, batch workspace files, glob/grep paths, and exec solely to the worktree', async () => {
      const baseDir = makeTmpDir('rokbot-wt-box-');
      const repoDir = path.join(baseDir, 'repo');
      const homeDir = path.join(baseDir, 'home');
      const dataDir = path.join(baseDir, 'data');
      fs.mkdirSync(repoDir, { recursive: true });
      fs.mkdirSync(homeDir, { recursive: true });
      fs.mkdirSync(dataDir, { recursive: true });

      initGitRepo(repoDir, {
        'src/app.ts': 'export const version = "main-original";\n',
        'README.md': 'main readme\n',
      });

      const wt = await createIsolatedWorktree(repoDir, 'box-e2e');
      const client = new HostLocalBoxClient({
        agentId: 'main',
        workspaceRoot: repoDir,
        agentHomeDir: homeDir,
        allowedRoots: [],
        fullFs: false,
        guiEnabled: false,
        vncAvailable: false,
        blockedPaths: [],
        hostDataDir: dataDir,
      });

      // 1. box_write_file (relative & /workspace/...)
      const writeRel = rebaseWorktreeToolArgs('box_write_file', { path: 'src/wt-rel.ts', content: 'rel-data' }, wt.worktreePath);
      const writeWs = rebaseWorktreeToolArgs('box_write_file', { path: '/workspace/src/wt-ws.ts', content: 'ws-data' }, wt.worktreePath);
      await client.writeFileChunk({
        path: String(writeRel.path),
        offset: 0,
        data: Buffer.from(String(writeRel.content), 'utf8').toString('base64'),
        truncate: true,
        mkdirs: true,
        final: true,
      });
      await client.writeFileChunk({
        path: String(writeWs.path),
        offset: 0,
        data: Buffer.from(String(writeWs.content), 'utf8').toString('base64'),
        truncate: true,
        mkdirs: true,
        final: true,
      });

      // 2. box_read_file via /workspace alias reads the worktree file
      const readWs = rebaseWorktreeToolArgs('box_read_file', { path: '/workspace/src/wt-ws.ts' }, wt.worktreePath);
      const readChunk = await client.readFileChunk(String(readWs.path));
      expect(Buffer.from(readChunk.data, 'base64').toString('utf8')).toBe('ws-data');

      // 3. box_mkdir creates directory inside worktree only
      const mkdirArgs = rebaseWorktreeToolArgs('box_mkdir', { path: '/workspace/wt-only-dir/sub' }, wt.worktreePath);
      await client.mkdir(String(mkdirArgs.path));

      // 4. box_list_files with omitted path lists worktree root (includes wt-only-dir)
      const listArgs = rebaseWorktreeToolArgs('box_list_files', {}, wt.worktreePath);
      const listed = (await client.listFiles(String(listArgs.path))) as { entries: Array<{ name: string }> };
      expect(listed.entries.map((e) => e.name)).toContain('wt-only-dir');

      // 5. box_glob & box_grep resolve to worktree directory via client.resolvePath
      const globDefault = rebaseWorktreeToolArgs('box_glob', { pattern: '**/*.ts' }, wt.worktreePath);
      const grepSub = rebaseWorktreeToolArgs('box_grep', { pattern: 'version', path: '/workspace/src' }, wt.worktreePath);
      expect(client.resolvePath(String(globDefault.path))).toBe(fs.realpathSync.native(wt.worktreePath));
      expect(client.resolvePath(String(grepSub.path))).toBe(fs.realpathSync.native(path.join(wt.worktreePath, 'src')));

      // 6. Batch workspaceOnly file resolution (box_read_files / box_apply_edits) works on rebased worktree paths
      const batchEdit = rebaseWorktreeToolArgs(
        'box_apply_edits',
        { edits: [{ path: '/workspace/src/app.ts', content: 'export const version = "wt-batch";\n' }] },
        wt.worktreePath,
      );
      const batchTarget = String((batchEdit.edits as Array<{ path: string }>)[0]!.path);
      const resolvedBatch = client.resolveWorkspaceFile(batchTarget);
      expect(resolvedBatch).toBe(fs.realpathSync.native(path.join(wt.worktreePath, 'src', 'app.ts')));
      await client.writeFileChunk({
        path: resolvedBatch,
        offset: 0,
        data: Buffer.from('export const version = "wt-batch";\n', 'utf8').toString('base64'),
        truncate: true,
        mkdirs: false,
        final: true,
        workspaceOnly: true,
      });

      // 7. box_exec runs with cwd inside the worktree
      const execClient = new HostLocalBoxClient({
        agentId: 'main',
        workspaceRoot: repoDir,
        agentHomeDir: homeDir,
        allowedRoots: [],
        fullFs: true,
        guiEnabled: false,
        vncAvailable: false,
        blockedPaths: [],
        hostDataDir: dataDir,
      });
      const execArgs = rebaseWorktreeToolArgs(
        'box_exec',
        { command: 'pwd' },
        wt.worktreePath,
      );
      const execRes = await execClient.exec({
        cmd: [process.execPath, '-p', 'process.cwd()'],
        cwd: String(execArgs.cwd),
      });
      expect(execRes.exitCode).toBe(0);
      expect(fs.realpathSync.native(execRes.stdout.trim())).toBe(fs.realpathSync.native(wt.worktreePath));

      // Main workspace must be completely untouched.
      expect(fs.readFileSync(path.join(repoDir, 'src', 'app.ts'), 'utf8')).toBe('export const version = "main-original";\n');
      expect(fs.existsSync(path.join(repoDir, 'src', 'wt-rel.ts'))).toBe(false);
      expect(fs.existsSync(path.join(repoDir, 'src', 'wt-ws.ts'))).toBe(false);
      expect(fs.existsSync(path.join(repoDir, 'wt-only-dir'))).toBe(false);
    });
  });

  describe('end-to-end WorkerLoop worktree isolation', () => {
    it('executes file, batch, patch, list, mkdir, and exec tools inside the worktree without mutating main workspace', async () => {
      const repoDir = makeTmpDir('rokbot-wt-e2e-repo-');
      const dataDir = makeTmpDir('rokbot-wt-e2e-data-');
      initGitRepo(repoDir, {
        'src/app.ts': 'export const label = "main-v1";\n',
        'src/keep.ts': 'export const keep = "keep-v1";\n',
      });

      let step = 0;
      const observedToolResults: Array<{ toolCallId?: string; content: string }> = [];
      const mock = await createMockOpenAi((body) => {
        step += 1;
        const msgs = (body.messages as Array<{ role: string; tool_call_id?: string; content: string }>) ?? [];
        if (step === 1) {
          return {
            toolCalls: [
              { id: 'c1', name: 'box_write_file', arguments: { path: 'created-rel.txt', content: 'rel-ok' } },
              { id: 'c2', name: 'box_write_file', arguments: { path: '/workspace/created-ws.txt', content: 'ws-v1' } },
              { id: 'c3', name: 'box_mkdir', arguments: { path: '/workspace/wt-dir/nested' } },
              { id: 'c4', name: 'box_read_file', arguments: { path: '/workspace/src/app.ts' } },
            ],
          };
        }
        if (step === 2) {
          return {
            toolCalls: [
              { id: 'c5', name: 'box_list_files', arguments: {} },
              {
                id: 'c6',
                name: 'box_edit_file',
                arguments: { path: '/workspace/src/app.ts', oldString: 'main-v1', newString: 'worktree-edited' },
              },
              {
                id: 'c7',
                name: 'box_apply_patch',
                arguments: {
                  edits: [
                    { path: 'src/keep.ts', oldString: 'keep-v1', newString: 'patched-in-worktree' },
                    { path: '/workspace/patched-new.txt', newString: 'patch-created', createIfMissing: true },
                  ],
                },
              },
              { id: 'c8', name: 'box_read_files', arguments: { paths: ['src/app.ts', '/workspace/created-ws.txt'] } },
            ],
          };
        }
        if (step === 3) {
          return {
            toolCalls: [
              {
                id: 'c9',
                name: 'box_apply_edits',
                arguments: {
                  edits: [{ path: '/workspace/created-ws.txt', oldString: 'ws-v1', newString: 'ws-batch-edited' }],
                },
              },
              {
                id: 'c10',
                name: 'box_write_file',
                arguments: { path: '../../escaped-rel.txt', content: 'must-not-write' },
              },
              {
                id: 'c11',
                name: 'box_write_file',
                arguments: { path: '/workspace/../../escaped-ws.txt', content: 'must-not-write' },
              },
            ],
          };
        }
        for (const m of msgs) {
          if (m.role === 'tool') {
            observedToolResults.push({ toolCallId: m.tool_call_id, content: String(m.content ?? '') });
          }
        }
        return { text: 'Worktree edits completed cleanly.' };
      });
      cleanups.push(mock.close);

      const server = createHostServer({
        dataDir,
        host: '127.0.0.1',
        port: 0,
        forceDemoLlm: false,
        boxMode: 'host',
        hostBoxWorkspaceDir: repoDir,
        hostBoxGuiEnabled: false,
      });
      await server.start();
      cleanups.push(() => server.stop());

      const { id: userId } = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
      server.db.setHostSettings(userId, 'admin', {
        autoApproveTools: true,
        autoReviewMode: 'off',
      });
      server.connectors.setBotToolPermissions('main', {
        tools: {
          box_read_file: 'allow',
          box_write_file: 'allow',
          box_edit_file: 'allow',
          box_apply_patch: 'allow',
          box_read_files: 'allow',
          box_apply_edits: 'allow',
          box_list_files: 'allow',
          box_mkdir: 'allow',
          box_glob: 'allow',
          box_grep: 'allow',
          box_exec: 'allow',
        },
      });
      server.db.saveModelConfig({
        providers: [
          {
            id: 'mock-oai',
            name: 'Mock OpenAI',
            apiFormat: 'openai',
            baseUrl: mock.url,
            apiKey: 'sk-test',
          },
        ],
        profiles: [
          {
            id: 'prof-default',
            name: 'Default',
            providerId: 'mock-oai',
            model: 'mock-gpt',
            contextWindowTokens: 128_000,
            summaryThresholdTokens: 96_000,
          },
        ],
        defaultRoute: { profileId: 'prof-default' },
      });
      server.router.reloadFromDb();

      const subRes = await server.kernel.runSubagent({
        parentAgentId: 'main',
        conversationAgentId: 'main',
        userId,
        prompt: 'Make isolated file edits inside worktree',
        subagentType: 'generalPurpose',
        worktree: true,
      });

      expect(subRes.ok).toBe(true);
      expect(subRes.worktreePath).toBeTruthy();
      const wtPath = subRes.worktreePath!;

      // Verify ALL mutations happened inside the worktree.
      expect(fs.readFileSync(path.join(wtPath, 'created-rel.txt'), 'utf8')).toBe('rel-ok');
      expect(fs.readFileSync(path.join(wtPath, 'created-ws.txt'), 'utf8')).toBe('ws-batch-edited');
      expect(fs.readFileSync(path.join(wtPath, 'src', 'app.ts'), 'utf8')).toBe('export const label = "worktree-edited";\n');
      expect(fs.readFileSync(path.join(wtPath, 'src', 'keep.ts'), 'utf8')).toBe('export const keep = "patched-in-worktree";\n');
      expect(fs.readFileSync(path.join(wtPath, 'patched-new.txt'), 'utf8')).toBe('patch-created');
      expect(fs.existsSync(path.join(wtPath, 'wt-dir', 'nested'))).toBe(true);

      // Verify main workspace was NEVER mutated.
      expect(fs.readFileSync(path.join(repoDir, 'src', 'app.ts'), 'utf8')).toBe('export const label = "main-v1";\n');
      expect(fs.readFileSync(path.join(repoDir, 'src', 'keep.ts'), 'utf8')).toBe('export const keep = "keep-v1";\n');
      expect(fs.existsSync(path.join(repoDir, 'created-rel.txt'))).toBe(false);
      expect(fs.existsSync(path.join(repoDir, 'created-ws.txt'))).toBe(false);
      expect(fs.existsSync(path.join(repoDir, 'patched-new.txt'))).toBe(false);
      expect(fs.existsSync(path.join(repoDir, 'wt-dir'))).toBe(false);
      expect(fs.existsSync(path.join(repoDir, 'escaped-rel.txt'))).toBe(false);
      expect(fs.existsSync(path.join(repoDir, 'escaped-ws.txt'))).toBe(false);

      // Verify worktree diff actually saw the changed files (previously empty because main workspace was mutated).
      expect(subRes.changedFiles).toEqual(
        expect.arrayContaining(['src/app.ts', 'src/keep.ts', 'created-rel.txt', 'created-ws.txt', 'patched-new.txt']),
      );

      // Verify both escape attempts were rejected with worktree_path_escape.
      const escapeResponses = observedToolResults.filter((r) => r.content.includes('worktree_path_escape'));
      expect(escapeResponses).toHaveLength(2);

      // Verify box_list_files({}) listed the worktree root (showing wt-dir), not main workspace.
      const listResult = observedToolResults.find((r) => r.toolCallId === 'c5');
      expect(listResult?.content).toContain('wt-dir');

      // Verify box_read_files read the worktree copies of both relative and /workspace paths.
      const batchReadResult = observedToolResults.find((r) => r.toolCallId === 'c8');
      expect(batchReadResult?.content).toContain('ws-v1');
      expect(batchReadResult?.content).toContain('export const label =');
    });
  });
});
