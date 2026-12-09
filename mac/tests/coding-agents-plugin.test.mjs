import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { execFile } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import {
  collectVersionManagerBinDirs,
  enrichAdapterEnv,
  normalizePermissionMode,
  stopProcessTree,
  stripParentAgentEnv,
  usableBinary,
  validateProjectDir,
} from '../clients/desktop/plugins/coding-agents/adapters/base.mjs';
import {
  collectGitDiff,
  createWorktree,
  getCurrentBranch,
  isGitRepo,
  removeWorktree,
  sanitizeBranchName,
} from '../clients/desktop/plugins/coding-agents/worktree.mjs';
import {
  createCodexSessionAdapter,
  detectCodex,
  discoverCodexModels,
} from '../clients/desktop/plugins/coding-agents/adapters/codex-adapter.mjs';
import {
  createClaudeSessionAdapter,
  detectClaude,
  discoverClaudeModels,
  findClaude,
} from '../clients/desktop/plugins/coding-agents/adapters/claude-adapter.mjs';
import {
  createAntigravitySessionAdapter,
  detectAntigravity,
  discoverAntigravityModels,
  findAntigravity,
  parseAntigravityModelsOutput,
} from '../clients/desktop/plugins/coding-agents/adapters/antigravity-adapter.mjs';
import {
  CODING_AGENTS_PLUGIN_ID,
  createCodingAgentsPlugin,
} from '../clients/desktop/plugins/coding-agents/index.mjs';

const execFileAsync = promisify(execFile);

async function makeMockExecutable(dir, name, jsBody) {
  const filePath = path.join(dir, name);
  const content = `#!${process.execPath}\n${jsBody}\n`;
  await writeFile(filePath, content, { mode: 0o755 });
  await chmod(filePath, 0o755);
  return filePath;
}

async function initTempGitRepo(dir) {
  await execFileAsync('git', ['init', '-b', 'main'], { cwd: dir });
  await execFileAsync('git', ['config', 'user.email', 'test@rokbot.local'], { cwd: dir });
  await execFileAsync('git', ['config', 'user.name', 'RokBot Test'], { cwd: dir });
  await writeFile(path.join(dir, 'README.md'), 'hello\nworld\n', 'utf8');
  await execFileAsync('git', ['add', 'README.md'], { cwd: dir });
  await execFileAsync('git', ['commit', '-m', 'init'], { cwd: dir });
}

const MOCK_CODEX_SCRIPT = `
let buf = '';
let turnCounter = 0;
let cancelled = false;
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  buf += chunk;
  let at;
  while ((at = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, at).trim();
    buf = buf.slice(at + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === 'initialize') {
      process.stdout.write(JSON.stringify({ id: msg.id, result: { userAgent: 'mock-codex' } }) + '\\n');
    } else if (msg.method === 'thread/start') {
      process.stdout.write(JSON.stringify({ id: msg.id, result: { thread: { id: 'codex-thread-1' } } }) + '\\n');
    } else if (msg.method === 'thread/resume') {
      process.stdout.write(JSON.stringify({ id: msg.id, result: { thread: { id: msg.params.threadId } } }) + '\\n');
    } else if (msg.method === 'turn/start') {
      turnCounter += 1;
      cancelled = false;
      const tid = msg.params.threadId;
      const turnId = 'turn-' + turnCounter;
      const text = msg.params.input?.[0]?.text || '';
      process.stdout.write(JSON.stringify({ id: msg.id, result: { turn: { id: turnId } } }) + '\\n');
      process.stdout.write(JSON.stringify({ method: 'turn/started', params: { threadId: tid, turn: { id: turnId } } }) + '\\n');
      if (text.includes('NEED_APPROVAL')) {
        process.stdout.write(JSON.stringify({
          id: 9001,
          method: 'item/commandExecution/requestApproval',
          params: { threadId: tid, turnId, command: 'npm test', reason: 'Run tests' },
        }) + '\\n');
      } else if (text.includes('NEED_INPUT')) {
        process.stdout.write(JSON.stringify({
          id: 9002,
          method: 'item/tool/requestUserInput',
          params: { threadId: tid, turnId, questions: [{ id: 'q1', header: 'Target', question: 'Which env?' }] },
        }) + '\\n');
      } else if (text.includes('WAIT_CANCEL')) {
        setTimeout(() => {
          if (!cancelled) {
            process.stdout.write(JSON.stringify({ method: 'turn/completed', params: { threadId: tid, turn: { id: turnId, status: 'completed' } } }) + '\\n');
          }
        }, 5000);
      } else {
        process.stdout.write(JSON.stringify({ method: 'item/reasoning/summaryTextDelta', params: { threadId: tid, turnId, itemId: 'r1', delta: 'Thinking... ' } }) + '\\n');
        process.stdout.write(JSON.stringify({ method: 'item/agentMessage/delta', params: { threadId: tid, turnId, itemId: 'm1', delta: 'Codex ' } }) + '\\n');
        process.stdout.write(JSON.stringify({ method: 'item/agentMessage/delta', params: { threadId: tid, turnId, itemId: 'm1', delta: 'reply: ' + text } }) + '\\n');
        process.stdout.write(JSON.stringify({ method: 'item/completed', params: { threadId: tid, turnId, item: { id: 'cmd1', type: 'commandExecution', command: 'echo ok', status: 'completed', exitCode: 0 } } }) + '\\n');
        process.stdout.write(JSON.stringify({ method: 'item/completed', params: { threadId: tid, turnId, item: { id: 'fc1', type: 'fileChange', status: 'completed', changes: [{ path: 'a.txt', kind: 'update' }] } } }) + '\\n');
        process.stdout.write(JSON.stringify({ method: 'item/completed', params: { threadId: tid, turnId, item: { id: 'm1', type: 'agentMessage', phase: 'final_answer', text: 'Codex reply: ' + text } } }) + '\\n');
        process.stdout.write(JSON.stringify({ method: 'turn/completed', params: { threadId: tid, turn: { id: turnId, status: 'completed' } } }) + '\\n');
      }
    } else if (msg.method === 'turn/interrupt') {
      cancelled = true;
      process.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + '\\n');
      process.stdout.write(JSON.stringify({ method: 'turn/completed', params: { threadId: msg.params.threadId, turn: { id: msg.params.turnId, status: 'interrupted' } } }) + '\\n');
    } else if (msg.id === 9001) {
      const decision = msg.result?.decision || 'decline';
      process.stdout.write(JSON.stringify({ method: 'item/completed', params: { threadId: 'codex-thread-1', item: { id: 'm-app', type: 'agentMessage', phase: 'final_answer', text: 'decision=' + decision } } }) + '\\n');
      process.stdout.write(JSON.stringify({ method: 'turn/completed', params: { threadId: 'codex-thread-1', turn: { id: 'turn-' + turnCounter, status: 'completed' } } }) + '\\n');
    } else if (msg.id === 9002) {
      const ans = JSON.stringify(msg.result?.answers || {});
      process.stdout.write(JSON.stringify({ method: 'item/completed', params: { threadId: 'codex-thread-1', item: { id: 'm-inp', type: 'agentMessage', phase: 'final_answer', text: 'answers=' + ans } } }) + '\\n');
      process.stdout.write(JSON.stringify({ method: 'turn/completed', params: { threadId: 'codex-thread-1', turn: { id: 'turn-' + turnCounter, status: 'completed' } } }) + '\\n');
    }
  }
});
`;

const MOCK_CLAUDE_SCRIPT = `
let buf = '';
const args = process.argv.slice(2);
const envCheck = process.env.CLAUDECODE || process.env.CLAUDE_CODE_SESSION || '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  buf += chunk;
  let at;
  while ((at = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, at).trim();
    buf = buf.slice(at + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.type === 'user') {
      const prompt = msg.message?.content || '';
      const sid = args.includes('--resume') ? args[args.indexOf('--resume') + 1] : 'claude-sess-1';
      process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: sid, model: 'claude-sonnet' }) + '\\n');
      if (prompt.includes('NEED_APPROVAL')) {
        process.stdout.write(JSON.stringify({
          type: 'control_request',
          request_id: 'ctrl-1',
          request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'rm -rf tmp' } },
        }) + '\\n');
      } else if (prompt.includes('WAIT_CANCEL')) {
        setTimeout(() => {}, 5000);
      } else {
        process.stdout.write(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'Plan...' } } }) + '\\n');
        process.stdout.write(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Claude ' } } }) + '\\n');
        process.stdout.write(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'says: ' + prompt + '|env=' + envCheck } } }) + '\\n');
        process.stdout.write(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tu-1', name: 'Read', input: { file: 'x.js' } }] } }) + '\\n');
        process.stdout.write(JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu-1', content: 'ok' }] } }) + '\\n');
        process.stdout.write(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'Claude says: ' + prompt + '|env=' + envCheck }] } }) + '\\n');
        process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: sid, result: 'Claude says: ' + prompt + '|env=' + envCheck }) + '\\n');
      }
    } else if (msg.type === 'control_response') {
      const behavior = msg.response?.response?.behavior || 'deny';
      process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 'claude-sess-1', result: 'behavior=' + behavior }) + '\\n');
    }
  }
});
`;

const MOCK_AGY_SCRIPT = `
let buf = '';
let activePromptId = null;
const envCheck = process.env.AGY_SESSION_ID || '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  buf += chunk;
  let at;
  while ((at = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, at).trim();
    buf = buf.slice(at + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === 'initialize') {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
      }) + '\\n');
    } else if (msg.method === 'session/new') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'agy-sess-1' } }) + '\\n');
    } else if (msg.method === 'session/load') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: msg.params.sessionId } }) + '\\n');
    } else if (msg.method === 'session/prompt') {
      const text = msg.params.prompt?.[0]?.text || '';
      const sid = msg.params.sessionId;
      activePromptId = msg.id;
      if (text.includes('NEED_APPROVAL')) {
        process.stdout.write(JSON.stringify({
          jsonrpc: '2.0',
          id: 77,
          method: 'session/request_permission',
          params: {
            sessionId: sid,
            toolCall: { toolCallId: 'tc-1', kind: text.includes('EDIT') ? 'edit' : 'execute', title: 'Run action', rawInput: { cmd: 'ls' } },
            options: [
              { optionId: 'opt-once', name: 'Allow once', kind: 'allow_once' },
              { optionId: 'opt-always', name: 'Allow always', kind: 'allow_always' },
              { optionId: 'opt-reject', name: 'Reject', kind: 'reject_once' },
            ],
          },
        }) + '\\n');
      } else if (text.includes('WAIT_CANCEL')) {
        // wait for session/cancel notification
      } else {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'plan', entries: [{ status: 'in_progress', content: 'Step 1' }] } } }) + '\\n');
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Agy thinking ' } } } }) + '\\n');
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'tool_call', toolCallId: 'tc-run', title: 'ReadFile', status: 'in_progress', rawInput: { path: 'a.txt' } } } }) + '\\n');
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-run', status: 'completed', content: 'done' } } }) + '\\n');
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Agy: ' + text + '|env=' + envCheck } } } }) + '\\n');
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }) + '\\n');
        activePromptId = null;
      }
    } else if (msg.method === 'session/cancel') {
      if (activePromptId !== null) {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: activePromptId, result: { stopReason: 'cancelled' } }) + '\\n');
        activePromptId = null;
      }
    } else if (msg.id === 77) {
      const outcome = msg.result?.outcome;
      const summary = outcome?.outcome === 'selected' ? 'selected:' + outcome.optionId : 'cancelled';
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'agy-sess-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: summary } } } }) + '\\n');
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: activePromptId, result: { stopReason: 'end_turn' } }) + '\\n');
      activePromptId = null;
    }
  }
});
`;

test('base helpers: usableBinary, validateProjectDir, stripParentAgentEnv, normalizePermissionMode', async () => {
  const tmp = await mkdtemp(path.join(tmpdir(), 'rokbot-base-'));
  try {
    const projectDir = path.join(tmp, 'proj');
    await mkdir(projectDir);
    const resolved = await validateProjectDir(projectDir);
    assert.ok(path.isAbsolute(resolved));

    await assert.rejects(() => validateProjectDir('relative/path'), /absolute/);
    await assert.rejects(() => validateProjectDir(path.parse(tmp).root), /home or filesystem root/);
    await assert.rejects(() => validateProjectDir(homedir()), /home or filesystem root/);

    const filePath = path.join(tmp, 'non-exec.sh');
    await writeFile(filePath, '#!/bin/sh\necho hi\n', { mode: 0o644 });
    assert.equal(await usableBinary(filePath), false);
    await chmod(filePath, 0o755);
    assert.equal(await usableBinary(filePath), true);
    assert.equal(await usableBinary(path.join(tmp, 'missing')), false);

    const cleaned = stripParentAgentEnv({
      PATH: '/usr/bin',
      CODEX_THREAD_ID: 't1',
      CODEX_SESSION_ID: 's1',
      CLAUDECODE: '1',
      CLAUDE_CODE_ENTRYPOINT: 'cli',
      AGY_TRACE_ID: 'a1',
      ROKBOT_KEEP: 'yes',
    });
    assert.equal(cleaned.PATH, '/usr/bin');
    assert.equal(cleaned.ROKBOT_KEEP, 'yes');
    assert.equal('CODEX_THREAD_ID' in cleaned, false);
    assert.equal('CODEX_SESSION_ID' in cleaned, false);
    assert.equal('CLAUDECODE' in cleaned, false);
    assert.equal('CLAUDE_CODE_ENTRYPOINT' in cleaned, false);
    assert.equal('AGY_TRACE_ID' in cleaned, false);

    assert.equal(normalizePermissionMode('acceptEdits'), 'acceptEdits');
    assert.equal(normalizePermissionMode('accept_edits'), 'acceptEdits');
    assert.equal(normalizePermissionMode('plan'), 'plan');
    assert.equal(normalizePermissionMode('unknown'), 'default');
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('worktree & collectGitDiff on real temp git repository', async () => {
  const tmp = await mkdtemp(path.join(tmpdir(), 'rokbot-wt-'));
  try {
    const repoDir = path.join(tmp, 'repo');
    const nonGitDir = path.join(tmp, 'plain');
    const worktreeBase = path.join(tmp, 'worktrees');
    await mkdir(repoDir);
    await mkdir(nonGitDir);
    await initTempGitRepo(repoDir);

    assert.equal(await isGitRepo(repoDir), true);
    assert.equal(await isGitRepo(nonGitDir), false);
    assert.equal(await getCurrentBranch(repoDir), 'main');

    const nonGitDiff = await collectGitDiff(nonGitDir);
    assert.equal(nonGitDiff.isGit, false);
    assert.deepEqual(nonGitDiff.files, []);

    assert.throws(() => sanitizeBranchName('-bad'), /Invalid git branch/);
    assert.throws(() => sanitizeBranchName('bad..name'), /Invalid git branch/);
    assert.equal(sanitizeBranchName('', 'abcdef123456'), 'rokbot/abcdef12');

    const wt = await createWorktree({
      repoDir,
      baseDir: worktreeBase,
      sessionId: 'sess123456',
      branch: 'feat/test-wt',
    });
    assert.equal(wt.enabled, true);
    assert.equal(wt.branch, 'feat/test-wt');
    assert.equal(wt.baseBranch, 'main');
    assert.equal(await getCurrentBranch(wt.path), 'feat/test-wt');

    // Modify tracked file + create untracked text file + oversized untracked file
    await writeFile(path.join(wt.path, 'README.md'), 'hello\nupdated\nadded line\n', 'utf8');
    await writeFile(path.join(wt.path, 'notes.txt'), 'line 1\nline 2\n', 'utf8');
    await writeFile(path.join(wt.path, 'huge.txt'), 'x'.repeat(12000), 'utf8');

    const diff = await collectGitDiff(wt.path);
    assert.equal(diff.isGit, true);
    assert.equal(diff.branch, 'feat/test-wt');
    const readmeEntry = diff.files.find(f => f.path === 'README.md');
    assert.ok(readmeEntry);
    assert.equal(readmeEntry.status, 'modified');
    assert.equal(readmeEntry.additions, 2);
    assert.equal(readmeEntry.deletions, 1);

    const notesEntry = diff.files.find(f => f.path === 'notes.txt');
    assert.ok(notesEntry);
    assert.equal(notesEntry.status, 'untracked');
    assert.equal(notesEntry.additions, 2);

    const hugeEntry = diff.files.find(f => f.path === 'huge.txt');
    assert.ok(hugeEntry);
    assert.match(hugeEntry.diff, /preview truncated at 8 KB/);

    const bounded = await collectGitDiff(wt.path, { maxBytes: 120 });
    assert.equal(bounded.truncated, true);
    assert.ok(Buffer.byteLength(bounded.rawDiff, 'utf8') <= 120);

    await removeWorktree({ repoDir, worktreePath: wt.path });
    assert.equal(await isGitRepo(wt.path), false);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('codex adapter: streaming, approval, input, resume, and cancel', async () => {
  const tmp = await mkdtemp(path.join(tmpdir(), 'rokbot-codex-'));
  try {
    const codexBin = await makeMockExecutable(tmp, 'codex', MOCK_CODEX_SCRIPT);
    const detected = await detectCodex({ env: { PATH: tmp } });
    assert.equal(detected.available, true);
    assert.equal(detected.executable, codexBin);

    const events = [];
    const approvalCalls = [];
    const adapter = createCodexSessionAdapter({
      executable: codexBin,
      cwd: tmp,
      permissionMode: 'default',
      onEvent: ev => events.push(ev),
      onApprovalRequest: async req => {
        approvalCalls.push(req);
        return 'allow_session';
      },
      onInputRequest: async questions => ({ [questions[0].id]: ['staging'] }),
    });

    const res1 = await adapter.send('hello world');
    assert.equal(res1.status, 'completed');
    assert.equal(res1.externalSessionId, 'codex-thread-1');
    assert.match(res1.text, /Codex reply: hello world/);
    assert.ok(events.some(e => e.type === 'thought_delta'));
    assert.ok(events.some(e => e.type === 'text_delta'));
    assert.ok(events.some(e => e.type === 'tool_call' && e.name === 'commandExecution'));
    assert.ok(events.some(e => e.type === 'file_change'));

    const res2 = await adapter.send('NEED_APPROVAL');
    assert.equal(res2.status, 'completed');
    assert.equal(approvalCalls.length, 1);
    assert.equal(res2.text, 'decision=acceptForSession');

    const res3 = await adapter.send('NEED_INPUT');
    assert.equal(res3.status, 'completed');
    assert.match(res3.text, /staging/);

    const cancelPromise = adapter.send('WAIT_CANCEL');
    await new Promise(r => setTimeout(r, 40));
    await adapter.cancel();
    const res4 = await cancelPromise;
    assert.equal(res4.status, 'interrupted');

    await adapter.close();
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('claude adapter: stream-json flags, env stripping, control_request, and resume', async () => {
  const tmp = await mkdtemp(path.join(tmpdir(), 'rokbot-claude-'));
  try {
    const claudeBin = await makeMockExecutable(tmp, 'claude', MOCK_CLAUDE_SCRIPT);
    const found = await findClaude({ env: { ROKBOT_CLAUDE_PATH: claudeBin } });
    assert.equal(found, claudeBin);
    const detected = await detectClaude({ env: { PATH: tmp } });
    assert.equal(detected.available, true);

    const events = [];
    const adapter = createClaudeSessionAdapter({
      executable: claudeBin,
      cwd: tmp,
      permissionMode: 'acceptEdits',
      env: { PATH: process.env.PATH, CLAUDECODE: '1', CLAUDE_CODE_SESSION: 'parent' },
      onEvent: ev => events.push(ev),
      onApprovalRequest: async () => 'allow',
    });

    const res1 = await adapter.send('hi claude');
    assert.equal(res1.status, 'completed');
    assert.equal(res1.externalSessionId, 'claude-sess-1');
    assert.equal(res1.text, 'Claude says: hi claude|env=');
    assert.ok(events.some(e => e.type === 'thought_delta' && e.text === 'Plan...'));
    assert.ok(events.some(e => e.type === 'tool_call' && e.id === 'tu-1' && e.status === 'completed'));

    const res2 = await adapter.send('NEED_APPROVAL');
    assert.equal(res2.status, 'completed');
    assert.equal(res2.text, 'behavior=allow');

    await adapter.close();
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('antigravity adapter: ACP initialize/session/prompt, permission & acceptEdits, cancel', async () => {
  const tmp = await mkdtemp(path.join(tmpdir(), 'rokbot-agy-'));
  try {
    const agyBin = await makeMockExecutable(tmp, 'agy', MOCK_AGY_SCRIPT);
    const found = await findAntigravity({ env: { ROKBOT_AGY_PATH: agyBin } });
    assert.equal(found, agyBin);
    const detected = await detectAntigravity({ env: { PATH: tmp } });
    assert.equal(detected.available, true);

    const events = [];
    let approvalCount = 0;
    const adapter = createAntigravitySessionAdapter({
      executable: agyBin,
      cwd: tmp,
      permissionMode: 'default',
      env: { PATH: process.env.PATH, AGY_SESSION_ID: 'parent-agy' },
      onEvent: ev => events.push(ev),
      onApprovalRequest: async () => {
        approvalCount += 1;
        return approvalCount === 1 ? 'allow' : 'deny';
      },
    });

    const res1 = await adapter.send('hello agy');
    assert.equal(res1.status, 'completed');
    assert.equal(res1.externalSessionId, 'agy-sess-1');
    assert.equal(res1.text, 'Agy: hello agy|env=');
    assert.ok(events.some(e => e.type === 'thought' && e.text.includes('Step 1')));
    assert.ok(events.some(e => e.type === 'tool_call' && e.id === 'tc-run' && e.status === 'completed'));

    const res2 = await adapter.send('NEED_APPROVAL');
    assert.equal(res2.text, 'selected:opt-once');

    const res3 = await adapter.send('NEED_APPROVAL');
    assert.equal(res3.text, 'cancelled');

    const res4 = await adapter.send('NEED_APPROVAL EDIT', { permissionMode: 'acceptEdits' });
    assert.equal(res4.text, 'selected:opt-once');
    assert.equal(approvalCount, 2);

    const cancelPromise = adapter.send('WAIT_CANCEL');
    await new Promise(r => setTimeout(r, 40));
    await adapter.cancel();
    const res5 = await cancelPromise;
    assert.equal(res5.status, 'interrupted');

    await adapter.close();
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('coding-agents plugin: commands, engine switching, approval, worktree diff, persistence, and MCP auth', async () => {
  const tmp = await mkdtemp(path.join(tmpdir(), 'rokbot-plugin-'));
  try {
    const binDir = path.join(tmp, 'bin');
    const profileDir = path.join(tmp, 'profile');
    const repoDir = path.join(tmp, 'repo');
    await mkdir(binDir);
    await mkdir(profileDir);
    await mkdir(repoDir);
    await initTempGitRepo(repoDir);

    const codexBin = await makeMockExecutable(binDir, 'codex', MOCK_CODEX_SCRIPT);
    const claudeBin = await makeMockExecutable(binDir, 'claude', MOCK_CLAUDE_SCRIPT);
    const agyBin = await makeMockExecutable(binDir, 'agy', MOCK_AGY_SCRIPT);

    const emittedEvents = [];
    const authChecks = [];
    let authDecision = { kind: 'ask' };

    const plugin = createCodingAgentsPlugin({
      profile: profileDir,
      config: { server: 'https://rok.local', deviceId: 'dev-1' },
      env: { PATH: `${binDir}:${process.env.PATH}` },
      decideLocalUse: async req => {
        authChecks.push(req);
        return authDecision;
      },
      emitEvent: (name, payload) => emittedEvents.push({ name, payload }),
    });

    assert.equal(plugin.id, CODING_AGENTS_PLUGIN_ID);
    assert.equal(plugin.slot, 'coding-agent');
    assert.equal(plugin.priority, 100);
    const diffTool = plugin.tools.find(t => t.name === 'coding_diff');
    assert.equal(diffTool.hints.pluginId, 'coding-agents');
    assert.equal(diffTool.hints.pruningPolicy, 'ephemeral-snapshot');

    await plugin.init({ emitEvent: (name, payload) => emittedEvents.push({ name, payload }) });

    // Direct GUI handleCommand bypasses Bot decideLocalUse even when authDecision is 'ask'
    const enginesRes = await plugin.handleCommand('engines', { refresh: true });
    assert.equal(enginesRes.engines.codex.executable, codexBin);
    assert.equal(enginesRes.engines.claude.executable, claudeBin);
    assert.equal(enginesRes.engines.antigravity.executable, agyBin);
    assert.ok(emittedEvents.some(e => e.name === 'engines.updated'));

    // Create session with worktree on Claude
    const created = await plugin.handleCommand('sessions.create', {
      engine: 'claude',
      cwd: repoDir,
      worktree: true,
      branch: 'feat/plugin-wt',
      prompt: 'initial claude task',
      waitMs: 5000,
    });
    const sessionId = created.session.id;
    assert.equal(created.session.engine, 'claude');
    assert.ok(created.session.worktree.enabled);
    assert.notEqual(created.session.cwd, repoDir);

    // Wait briefly for turn completion if turn_started woke waitMs early
    for (let i = 0; i < 20; i += 1) {
      const check = await plugin.handleCommand('sessions.get', { sessionId });
      if (check.session.status === 'completed') break;
      await new Promise(r => setTimeout(r, 30));
    }
    const afterClaude = await plugin.handleCommand('sessions.get', { sessionId });
    assert.equal(afterClaude.session.status, 'completed');
    assert.equal(afterClaude.session.externalSessionId, 'claude-sess-1');
    assert.match(afterClaude.session.lastText, /Claude says: initial claude task/);

    // Switch engine mid-session to Codex on the SAME cwd/worktree
    await plugin.handleCommand('sessions.send', {
      sessionId,
      engine: 'codex',
      prompt: 'NEED_APPROVAL',
      waitMs: 5000,
    });
    for (let i = 0; i < 30; i += 1) {
      const check = await plugin.handleCommand('sessions.get', { sessionId });
      if (check.session.status === 'needs_approval') break;
      await new Promise(r => setTimeout(r, 30));
    }
    const awaiting = await plugin.handleCommand('sessions.get', { sessionId });
    assert.equal(awaiting.session.engine, 'codex');
    assert.equal(awaiting.session.cwd, created.session.cwd);
    assert.equal(awaiting.session.status, 'needs_approval');
    assert.ok(awaiting.session.timeline.some(e => e.type === 'system' && e.text === 'Switched engine to codex'));

    // Approve pending request
    await plugin.handleCommand('sessions.approve', {
      sessionId,
      requestId: awaiting.session.pendingApproval.id,
      decision: 'allow',
    });
    for (let i = 0; i < 30; i += 1) {
      const check = await plugin.handleCommand('sessions.get', { sessionId });
      if (check.session.status === 'completed') break;
      await new Promise(r => setTimeout(r, 30));
    }
    const afterCodex = await plugin.handleCommand('sessions.get', { sessionId });
    assert.equal(afterCodex.session.status, 'completed');
    assert.equal(afterCodex.session.lastText, 'decision=accept');

    // Switch to Antigravity in same worktree
    await plugin.handleCommand('sessions.send', {
      sessionId,
      engine: 'antigravity',
      prompt: 'polish in agy',
      waitMs: 5000,
    });
    for (let i = 0; i < 30; i += 1) {
      const check = await plugin.handleCommand('sessions.get', { sessionId });
      if (check.session.status === 'completed') break;
      await new Promise(r => setTimeout(r, 30));
    }
    const afterAgy = await plugin.handleCommand('sessions.get', { sessionId });
    assert.equal(afterAgy.session.engine, 'antigravity');
    assert.equal(afterAgy.session.externalSessionId, 'agy-sess-1');
    assert.match(afterAgy.session.lastText, /Agy: polish in agy/);

    // Check worktree diff via sessions.diff
    await writeFile(path.join(afterAgy.session.cwd, 'worktree-change.txt'), 'new file\n', 'utf8');
    const diffRes = await plugin.handleCommand('sessions.diff', { sessionId });
    assert.equal(diffRes.isGit, true);
    assert.ok(diffRes.files.some(f => f.path === 'worktree-change.txt'));

    // Bot MCP call() authorization checks
    const askRes = await plugin.call({
      conversationId: 'bot-1',
      toolId: 'coding_start',
      arguments: { engine: 'antigravity', prompt: 'hi', cwd: repoDir },
    });
    assert.equal(askRes.status, 'ask');
    assert.equal(askRes.app.bundleId, 'com.google.antigravity');

    authDecision = { kind: 'allow' };
    const botStart = await plugin.call({
      conversationId: 'bot-1',
      toolId: 'coding_start',
      arguments: { engine: 'codex', prompt: 'bot task', cwd: repoDir, waitMs: 5000 },
    });
    assert.equal(botStart.status, 'done');
    const botSession = JSON.parse(JSON.parse(botStart.outputJson).content[0].text).session;
    assert.equal(authChecks.some(c => c.describes.target === 'com.openai.codex'), true);

    // Other bot cannot access bot-1's session
    const forbidden = await plugin.call({
      conversationId: 'bot-2',
      toolId: 'coding_status',
      arguments: { sessionId: botSession.id },
    });
    assert.equal(forbidden.status, 'failed');

    // Clean up & verify persistence file permissions + reload downgrade
    await plugin.close();

    // Inject an active session in sessions.json to test reload downgrade to 'interrupted'
    const filesInStore = await execFileAsync('find', [path.join(profileDir, 'coding-agents'), '-name', 'sessions.json']);
    const storeFile = filesInStore.stdout.trim();
    assert.ok(storeFile);
    const dirStat = await stat(path.dirname(storeFile));
    const fileStat = await stat(storeFile);
    assert.equal(dirStat.mode & 0o777, 0o700);
    assert.equal(fileStat.mode & 0o777, 0o600);

    const saved = JSON.parse(await readFile(storeFile, 'utf8'));
    saved.sessions.push({
      id: 'stale-1',
      title: 'Stale',
      engine: 'codex',
      cwd: repoDir,
      permissionMode: 'default',
      status: 'running',
      timeline: Array.from({ length: 450 }, (_, idx) => ({ id: String(idx), type: 'system', text: String(idx) })),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    await writeFile(storeFile, JSON.stringify(saved), { mode: 0o600 });

    const reloaded = createCodingAgentsPlugin({
      profile: profileDir,
      config: { server: 'https://rok.local', deviceId: 'dev-1' },
      env: { PATH: `${binDir}:${process.env.PATH}` },
    });
    const staleDetail = await reloaded.handleCommand('sessions.get', { sessionId: 'stale-1' });
    assert.equal(staleDetail.session.status, 'interrupted');
    assert.equal(staleDetail.session.timeline.length, 400);

    // Delete worktree session cleans up worktree
    await reloaded.handleCommand('sessions.delete', { sessionId });
    assert.equal(await isGitRepo(created.session.cwd), false);

    await reloaded.close();
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('MCP tools round-trips and 50ms delta batching', async () => {
  const tmp = await mkdtemp(path.join(tmpdir(), 'rokbot-mcp-'));
  try {
    const binDir = path.join(tmp, 'bin');
    const profileDir = path.join(tmp, 'profile');
    const repoDir = path.join(tmp, 'repo');
    await mkdir(binDir);
    await mkdir(profileDir);
    await mkdir(repoDir);
    await initTempGitRepo(repoDir);

    await makeMockExecutable(binDir, 'codex', MOCK_CODEX_SCRIPT);
    await makeMockExecutable(binDir, 'claude', MOCK_CLAUDE_SCRIPT);
    await makeMockExecutable(binDir, 'agy', MOCK_AGY_SCRIPT);

    const batchedDeltas = [];
    const plugin = createCodingAgentsPlugin({
      profile: profileDir,
      config: { server: 'https://rok.test', deviceId: 'dev-mcp' },
      env: { PATH: `${binDir}:${process.env.PATH}` },
      decideLocalUse: async () => ({ kind: 'allow' }),
      emitEvent: (name, payload) => {
        if (name === 'session.updated' && payload?.delta?.type === 'text_delta') {
          batchedDeltas.push(payload.delta.text);
        }
      },
    });

    const enginesOut = await plugin.call({ conversationId: 'bot-mcp', toolId: 'coding_engines', arguments: {} });
    assert.equal(enginesOut.status, 'done');
    const enginesParsed = JSON.parse(JSON.parse(enginesOut.outputJson).content[0].text);
    assert.equal(enginesParsed.engines.codex.available, true);

    const startOut = await plugin.call({
      conversationId: 'bot-mcp',
      toolId: 'coding_start',
      arguments: { engine: 'codex', prompt: 'hello batch', cwd: repoDir, waitMs: 5000 },
    });
    assert.equal(startOut.status, 'done');
    const sess = JSON.parse(JSON.parse(startOut.outputJson).content[0].text).session;
    assert.ok(sess.workbenchUrl, 'coding_start must return workbenchUrl');
    const wbUrl = new URL(sess.workbenchUrl);
    assert.equal(wbUrl.origin, 'https://rok.test');
    assert.equal(wbUrl.pathname, '/plugin-ui/coding-agents/');
    assert.equal(wbUrl.searchParams.get('session'), sess.id);
    assert.ok(wbUrl.searchParams.get('machine').includes('dev-mcp'));
    assert.equal(wbUrl.searchParams.get('engine'), 'codex');

    for (let i = 0; i < 20; i += 1) {
      const st = await plugin.call({ conversationId: 'bot-mcp', toolId: 'coding_status', arguments: { sessionId: sess.id } });
      const parsed = JSON.parse(JSON.parse(st.outputJson).content[0].text).session;
      if (parsed.status === 'completed') break;
      await new Promise(r => setTimeout(r, 30));
    }

    // Two codex text_delta chunks ('Codex ' + 'reply: hello batch') were coalesced into 1 delta
    assert.equal(batchedDeltas.length, 1);
    assert.equal(batchedDeltas[0], 'Codex reply: hello batch');

    const sendOut = await plugin.call({
      conversationId: 'bot-mcp',
      toolId: 'coding_send',
      arguments: { sessionId: sess.id, prompt: 'NEED_APPROVAL', waitMs: 5000 },
    });
    assert.equal(sendOut.status, 'done');

    for (let i = 0; i < 30; i += 1) {
      const st = await plugin.call({ conversationId: 'bot-mcp', toolId: 'coding_status', arguments: { sessionId: sess.id } });
      const parsed = JSON.parse(JSON.parse(st.outputJson).content[0].text).session;
      if (parsed.status === 'needs_approval') break;
      await new Promise(r => setTimeout(r, 30));
    }
    assert.equal(plugin.getStatus().activeSessionCount, 1);
    assert.equal(plugin.getStatus().needsApprovalCount, 1);

    const approveOut = await plugin.call({
      conversationId: 'bot-mcp',
      toolId: 'coding_approve',
      arguments: { sessionId: sess.id, decision: 'allow_session' },
    });
    assert.equal(approveOut.status, 'done');

    for (let i = 0; i < 30; i += 1) {
      const st = await plugin.call({ conversationId: 'bot-mcp', toolId: 'coding_status', arguments: { sessionId: sess.id } });
      const parsed = JSON.parse(JSON.parse(st.outputJson).content[0].text).session;
      if (parsed.status === 'completed') break;
      await new Promise(r => setTimeout(r, 30));
    }

    const waitCancelOut = await plugin.call({
      conversationId: 'bot-mcp',
      toolId: 'coding_send',
      arguments: { sessionId: sess.id, engine: 'claude', prompt: 'WAIT_CANCEL' },
    });
    assert.equal(waitCancelOut.status, 'done');
    await new Promise(r => setTimeout(r, 40));

    const cancelOut = await plugin.call({
      conversationId: 'bot-mcp',
      toolId: 'coding_cancel',
      arguments: { sessionId: sess.id },
    });
    assert.equal(cancelOut.status, 'done');
    assert.equal(JSON.parse(JSON.parse(cancelOut.outputJson).content[0].text).session.status, 'interrupted');

    const diffOut = await plugin.call({
      conversationId: 'bot-mcp',
      toolId: 'coding_diff',
      arguments: { sessionId: sess.id },
    });
    assert.equal(diffOut.status, 'done');
    assert.equal(JSON.parse(JSON.parse(diffOut.outputJson).content[0].text).isGit, true);

    const listOut = await plugin.call({ conversationId: 'bot-mcp', toolId: 'coding_list', arguments: {} });
    assert.equal(listOut.status, 'done');
    assert.equal(JSON.parse(JSON.parse(listOut.outputJson).content[0].text).sessions.length, 1);

    await plugin.close();
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('stopProcessTree safely terminates a child process', async () => {
  const { spawn } = await import('node:child_process');
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], {
    stdio: 'ignore',
    windowsHide: true,
  });
  const exited = new Promise(resolve => child.once('exit', resolve));
  stopProcessTree(child, false);
  await exited;
});

test('Orca git source control, terminal runner, repo discovery, file explorer, and Tailcat URL safety', async () => {
  const tmp = await mkdtemp(path.join(tmpdir(), 'rokbot-orca-primitives-'));
  try {
    const repoDir = path.join(tmp, 'workspace', 'sample-repo');
    await mkdir(repoDir, { recursive: true });
    await initTempGitRepo(repoDir);

    // Linked worktree created inside tmp/workspace/wt-linked should resolve back cleanly in repos.list
    await mkdir(path.join(tmp, 'nvm-home', '.nvm', 'versions', 'node', 'v24.5.0', 'bin'), { recursive: true });
    const fakeNvmClaude = path.join(tmp, 'nvm-home', '.nvm', 'versions', 'node', 'v24.5.0', 'bin', 'claude');
    await writeFile(fakeNvmClaude, '#!/bin/sh\necho ok\n', { mode: 0o755 });
    await chmod(fakeNvmClaude, 0o755);

    const foundClaude = await findClaude({
      env: { PATH: '/usr/bin:/bin' },
      home: path.join(tmp, 'nvm-home'),
      platform: 'darwin',
    });
    assert.equal(foundClaude, fakeNvmClaude);

    const binDirs = collectVersionManagerBinDirs(path.join(tmp, 'nvm-home'), 'darwin');
    assert.ok(binDirs.some(d => d.includes('.nvm/versions/node/v24.5.0/bin')));

    const enriched = enrichAdapterEnv({ PATH: '/usr/bin:/bin', CLAUDECODE: '1' }, fakeNvmClaude, path.join(tmp, 'nvm-home'), 'darwin');
    assert.equal(enriched.CLAUDECODE, undefined);
    assert.ok(enriched.PATH.startsWith(path.dirname(fakeNvmClaude)));

    const emittedEvents = [];
    const plugin = createCodingAgentsPlugin({
      profile: path.join(tmp, 'profile'),
      home: tmp,
      machineId: 'mac-tailcat-test',
      config: {
        deviceId: 'tailcat-dev',
        tailcat: true,
        server: 'http://127.0.0.1:45555',
        publicServer: 'https://public.rokbot.test',
      },
      engines: { codex: { executable: process.execPath } },
      emitEvent: (ev, data) => emittedEvents.push({ ev, data }),
    });
    await plugin.init();

    const created = await plugin.handleCommand('sessions.create', {
      engine: 'codex',
      cwd: repoDir,
      worktree: true,
      branch: 'feat/orca-unit',
    });
    const session = created.session;
    assert.ok(session.workbenchUrl.startsWith('https://public.rokbot.test/plugin-ui/coding-agents/'));
    assert.ok(!session.workbenchUrl.includes('127.0.0.1'));
    assert.equal(session.repoName, 'sample-repo');

    // Safe https://rokbot.local workbenchUrl fallback when only loopback or LAN server is present (no publicServer)
    const loopbackPlugin = createCodingAgentsPlugin({
      profile: path.join(tmp, 'profile-loop'),
      home: tmp,
      machineId: 'mac-loop',
      config: { deviceId: 'loop', server: 'http://127.0.0.1:45555' },
      engines: { codex: { executable: process.execPath } },
    });
    await loopbackPlugin.init();
    const loopCreated = await loopbackPlugin.handleCommand('sessions.create', { engine: 'codex', cwd: repoDir });
    assert.ok(loopCreated.session.workbenchUrl.startsWith('https://rokbot.local/plugin-ui/coding-agents/?'));
    await loopbackPlugin.close();

    const lanPlugin = createCodingAgentsPlugin({
      profile: path.join(tmp, 'profile-lan'),
      home: tmp,
      machineId: 'mac-lan',
      config: { deviceId: 'lan', server: 'http://192.168.1.50:8000' },
      engines: { codex: { executable: process.execPath } },
    });
    await lanPlugin.init();
    const lanCreated = await lanPlugin.handleCommand('sessions.create', { engine: 'codex', cwd: repoDir });
    assert.ok(lanCreated.session.workbenchUrl.startsWith('https://rokbot.local/plugin-ui/coding-agents/?'));
    assert.ok(!lanCreated.session.workbenchUrl.includes('192.168.1.50'));
    await lanPlugin.close();

    // Edit file in worktree & inspect staged/unstaged diff + git stage/unstage/commit/log
    await writeFile(path.join(session.cwd, 'notes.txt'), 'line 1\nline 2\n', 'utf8');
    let diff = await plugin.handleCommand('sessions.diff', { sessionId: session.id });
    assert.equal(diff.stats.files, 1);
    assert.equal(diff.files[0].staged, false);

    await plugin.handleCommand('git.stage', { sessionId: session.id, paths: ['notes.txt'] });
    diff = await plugin.handleCommand('sessions.diff', { sessionId: session.id });
    assert.equal(diff.files[0].staged, true);

    await plugin.handleCommand('git.unstage', { sessionId: session.id, paths: ['notes.txt'] });
    diff = await plugin.handleCommand('sessions.diff', { sessionId: session.id });
    assert.equal(diff.files[0].staged, false);

    // Discard untracked file safely & verify traversal guard
    await assert.rejects(
      plugin.handleCommand('git.discard', { sessionId: session.id, filePath: '../escape.txt' }),
      /escapes workspace/i,
    );
    await plugin.handleCommand('git.discard', { sessionId: session.id, filePath: 'notes.txt' });
    diff = await plugin.handleCommand('sessions.diff', { sessionId: session.id });
    assert.equal(diff.files.length, 0);

    // Write & commit
    await writeFile(path.join(session.cwd, 'feature.txt'), 'orca commit test\n', 'utf8');
    const commitRes = await plugin.handleCommand('git.commit', {
      sessionId: session.id,
      message: 'feat: add feature.txt',
      stageAll: true,
    });
    assert.ok(commitRes.shortSha);
    const logRes = await plugin.handleCommand('git.log', { sessionId: session.id, limit: 5 });
    assert.equal(logRes.commits[0].subject, 'feat: add feature.txt');

    // files.list & files.read + traversal rejection
    const filesRes = await plugin.handleCommand('files.list', { sessionId: session.id });
    assert.ok(filesRes.files.some(f => f.path === 'feature.txt'));
    const readRes = await plugin.handleCommand('files.read', { sessionId: session.id, path: 'feature.txt' });
    assert.equal(readRes.content, 'orca commit test\n');
    await assert.rejects(
      plugin.handleCommand('files.read', { sessionId: session.id, path: '../../etc/passwd' }),
      /escapes workspace/i,
    );

    // repos.list
    const reposRes = await plugin.handleCommand('repos.list', {});
    assert.ok(reposRes.repos.some(r => r.name === 'sample-repo'));

    // terminal.exec + terminal.state + terminal.clear
    await plugin.handleCommand('terminal.exec', { sessionId: session.id, command: 'echo ORCA_UNIT_TERM' });
    await new Promise(r => setTimeout(r, 200));
    const termState = await plugin.handleCommand('terminal.state', { sessionId: session.id });
    assert.ok(termState.entries.some(e => e.text?.includes('ORCA_UNIT_TERM')));
    assert.ok(emittedEvents.some(e => e.ev === 'terminal.output'));
    const cleared = await plugin.handleCommand('terminal.clear', { sessionId: session.id });
    assert.equal(cleared.entries.length, 0);

    await plugin.close();
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('fs.dirs visual folder picker and external.list / external.import resume Claude & Antigravity history', async () => {
  const tmp = await mkdtemp(path.join(tmpdir(), 'rokbot-history-dirs-'));
  try {
    const wsDir = path.join(tmp, 'workspace');
    const gitProj = path.join(wsDir, 'git-proj');
    const plainProj = path.join(wsDir, 'plain-folder');
    await mkdir(gitProj, { recursive: true });
    await mkdir(plainProj, { recursive: true });
    await initTempGitRepo(gitProj);

    // Seed mock Claude JSONL history under tmp/.claude/projects/
    const claudeProj = path.join(tmp, '.claude', 'projects', '-tmp-git-proj');
    await mkdir(claudeProj, { recursive: true });
    const claudeId = 'cl-hist-1111';
    const claudeFile = path.join(claudeProj, `${claudeId}.jsonl`);
    await writeFile(
      claudeFile,
      [
        JSON.stringify({
          type: 'user',
          sessionId: claudeId,
          cwd: gitProj,
          gitBranch: 'main',
          timestamp: '2026-12-07T01:00:00Z',
          message: { role: 'user', content: 'Refactor auth helper cleanly' },
        }),
        JSON.stringify({
          type: 'assistant',
          sessionId: claudeId,
          cwd: gitProj,
          timestamp: '2026-12-07T01:01:00Z',
          message: { role: 'assistant', content: [{ type: 'text', text: 'Done refactoring auth helper.' }] },
        }),
      ].join('\n') + '\n',
      'utf8',
    );

    // Seed mock Antigravity brain transcript + mock agy ACP binary supporting session/list
    const agyId = 'agy-hist-2222';
    const agyLogDir = path.join(tmp, '.gemini', 'antigravity', 'brain', agyId, '.system_generated', 'logs');
    await mkdir(agyLogDir, { recursive: true });
    await writeFile(
      path.join(agyLogDir, 'transcript.jsonl'),
      [
        JSON.stringify({
          step_index: 0,
          type: 'USER_INPUT',
          created_at: '2026-12-07T02:00:00Z',
          content: '<USER_REQUEST>\nFix layout padding on mobile\n</USER_REQUEST>',
        }),
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-07T02:00:10Z',
          content: 'Adjusted mobile padding to 12px.',
        }),
      ].join('\n') + '\n',
      'utf8',
    );

    const mockBinDir = path.join(tmp, 'bin');
    await mkdir(mockBinDir, { recursive: true });
    const mockAgy = await makeMockExecutable(
      mockBinDir,
      'agy',
      `
      let buf = '';
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', c => {
        buf += c;
        let idx;
        while ((idx = buf.indexOf('\\n')) >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          const msg = JSON.parse(line);
          if (msg.method === 'initialize') {
            process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } }) + '\\n');
          } else if (msg.method === 'session/list') {
            process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessions: [{ sessionId: ${JSON.stringify(agyId)}, cwd: ${JSON.stringify(gitProj)}, title: 'Fix layout padding on mobile', updatedAt: '2026-12-07T02:00:10Z' }] } }) + '\\n');
          }
        }
      });
      `,
    );

    const plugin = createCodingAgentsPlugin({
      profile: path.join(tmp, 'profile'),
      home: tmp,
      machineId: 'mac-hist',
      engines: { antigravity: { executable: mockAgy }, claude: { executable: process.execPath } },
    });
    await plugin.init();

    // 1. fs.dirs default root + subfolder flags + home selection guard
    const dirsWs = await plugin.handleCommand('fs.dirs', {});
    assert.equal(dirsWs.currentDir.endsWith('/workspace'), true);
    assert.equal(dirsWs.canSelectCurrent, true);
    assert.ok(dirsWs.entries.some(e => e.name === 'git-proj' && e.isGit === true));
    assert.ok(dirsWs.entries.some(e => e.name === 'plain-folder' && e.isGit === false));

    const dirsHome = await plugin.handleCommand('fs.dirs', { dir: tmp });
    assert.equal(dirsHome.canSelectCurrent, false, 'Home directory itself cannot be selected');

    // 2. external.list finds both mocked Claude JSONL and Antigravity session/list entries
    const extList = await plugin.handleCommand('external.list', {});
    const foundClaude = extList.sessions.find(s => s.engine === 'claude' && s.externalSessionId === claudeId);
    const foundAgy = extList.sessions.find(s => s.engine === 'antigravity' && s.externalSessionId === agyId);
    assert.ok(foundClaude, 'Should discover local Claude JSONL session');
    assert.equal(foundClaude.title, 'Refactor auth helper cleanly');
    assert.ok(foundAgy, 'Should discover local Antigravity ACP session');
    assert.equal(foundAgy.title, 'Fix layout padding on mobile');

    // 3. external.import hydrates timeline, preserves externalSessionId, and is idempotent
    const importedClaude = await plugin.handleCommand('external.import', foundClaude);
    assert.equal(importedClaude.imported, true);
    assert.equal(importedClaude.session.externalSessionId, claudeId);
    assert.equal(importedClaude.session.timeline.length, 2);
    assert.equal(importedClaude.session.timeline[0].type, 'user_message');
    assert.equal(importedClaude.session.timeline[1].text, 'Done refactoring auth helper.');

    const reimportedClaude = await plugin.handleCommand('external.import', foundClaude);
    assert.equal(reimportedClaude.alreadyImported, true);
    assert.equal(reimportedClaude.session.id, importedClaude.session.id);

    const importedAgy = await plugin.handleCommand('external.import', foundAgy);
    assert.equal(importedAgy.imported, true);
    assert.equal(importedAgy.session.externalSessionId, agyId);
    assert.equal(importedAgy.session.timeline.length, 2);
    assert.equal(importedAgy.session.timeline[0].text, 'Fix layout padding on mobile');
    assert.equal(importedAgy.session.timeline[1].text, 'Adjusted mobile padding to 12px.');

    await plugin.close();
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});


test('coding-agents files.attach writes attachment inside session folder and Antigravity sends session/set_model', async () => {
  const tmp = await mkdtemp(path.join(tmpdir(), 'rokbot-attach-model-'));
  try {
    const proj = path.join(tmp, 'proj');
    await mkdir(proj, { recursive: true });
    const mockBinDir = path.join(tmp, 'bin');
    await mkdir(mockBinDir, { recursive: true });

    const seenMethodsFile = path.join(tmp, 'seen-methods.json');
    const mockAgy = await makeMockExecutable(
      mockBinDir,
      'agy',
      `
      const fs = require('node:fs');
      const seen = [];
      let buf = '';
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', c => {
        buf += c;
        let idx;
        while ((idx = buf.indexOf('\\n')) >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          const msg = JSON.parse(line);
          seen.push({ method: msg.method, params: msg.params });
          fs.writeFileSync(${JSON.stringify(seenMethodsFile)}, JSON.stringify(seen));
          if (msg.method === 'initialize') {
            process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } }) + '\\n');
          } else if (msg.method === 'session/new') {
            process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp-m1' } }) + '\\n');
          } else if (msg.method === 'session/set_model') {
            process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\\n');
          } else if (msg.method === 'session/prompt') {
            process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-m1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OK' } } } }) + '\\n');
            process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }) + '\\n');
          }
        }
      });
      `,
    );

    const { createCodingAgentsPlugin } = await import('../clients/desktop/plugins/coding-agents/index.mjs');
    const profileDir = path.join(tmp, 'profile');
    const plugin = createCodingAgentsPlugin({
      profile: profileDir,
      home: tmp,
      machineId: 'mac-attach',
      engines: { antigravity: { executable: mockAgy }, claude: { executable: process.execPath } },
    });
    await plugin.init();

    const created = await plugin.handleCommand('sessions.create', {
      engine: 'antigravity',
      cwd: proj,
      worktree: false,
      model: 'gemini-3-pro',
      prompt: 'Check model pass-through',
    });
    const sessionId = created.session.id;

    // Wait briefly for ACP initialize -> session/new -> session/set_model -> session/prompt
    const deadline = Date.now() + 5000;
    let seen = [];
    while (Date.now() < deadline) {
      try {
        seen = JSON.parse(await readFile(seenMethodsFile, 'utf8'));
        if (seen.some(m => m.method === 'session/prompt')) break;
      } catch {}
      await new Promise(r => setTimeout(r, 30));
    }
    const setModelCall = seen.find(m => m.method === 'session/set_model');
    assert.ok(setModelCall, 'Antigravity adapter must send session/set_model when model is selected');
    assert.equal(setModelCall.params.modelId, 'gemini-3-pro');

    // files.attach writes PNG bytes safely and rejects > 1.5 MB
    const pngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    const attachRes = await plugin.handleCommand('files.attach', {
      sessionId,
      name: '../shot.png',
      mimeType: 'image/png',
      dataBase64: `data:image/png;base64,${pngBase64}`,
    });
    assert.equal(attachRes.name, 'shot.png');
    assert.ok(attachRes.size > 0);
    assert.ok(attachRes.path.includes(path.join('attachments', sessionId)));
    const written = await readFile(attachRes.path);
    assert.equal(written.toString('base64'), pngBase64);

    await assert.rejects(() => plugin.handleCommand('files.attach', {
      sessionId,
      name: 'huge.bin',
      dataBase64: Buffer.alloc(1600 * 1024).toString('base64'),
    }));

    await plugin.close();
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('coding-agents defaults to disabled and discovers real local CLI models', async () => {
  const { createCodingAgentsPlugin } = await import('../clients/desktop/plugins/coding-agents/index.mjs');
  const tmp = await mkdtemp(path.join(tmpdir(), 'rokbot-models-disc-'));
  try {
    // 1. parseAntigravityModelsOutput handles spinner frames + spacing
    const rawAgy = '\r⠋ Fetching available models...\r⠙ Fetching available models...\ngemini-4-neon-high             Gemini 4 Neon (High)\nclaude-opus-5-5-high           Claude Opus 5.5 (High)\n';
    assert.deepEqual(parseAntigravityModelsOutput(rawAgy), [
      { id: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
      { id: 'claude-opus-5-5-high', name: 'Claude Opus 5.5 (High)' },
    ]);

    const agyRes = await discoverAntigravityModels({
      executable: '/usr/local/bin/agy',
      execFileImpl: async () => ({ stdout: rawAgy }),
    });
    assert.equal(agyRes.defaultModel, 'gemini-4-neon-high');
    assert.equal(agyRes.models.length, 2);

    // 2. discoverClaudeModels reads ~/.claude/settings.json
    const claudeDir = path.join(tmp, '.claude');
    await mkdir(claudeDir, { recursive: true });
    await writeFile(path.join(claudeDir, 'settings.json'), JSON.stringify({ model: 'claude-opus-5-5' }));
    const claudeRes = await discoverClaudeModels({ home: tmp, env: {} });
    assert.equal(claudeRes.defaultModel, 'claude-opus-5-5');
    assert.equal(claudeRes.models[0].id, 'claude-opus-5-5');
    assert.ok(claudeRes.models.some(m => m.id === 'sonnet'));

    // 3. discoverCodexModels reads ~/.codex/config.toml & models_cache.json
    const codexDir = path.join(tmp, '.codex');
    await mkdir(codexDir, { recursive: true });
    await writeFile(path.join(codexDir, 'config.toml'), 'model = "gpt-5.3-codex"\n');
    await writeFile(path.join(codexDir, 'models_cache.json'), JSON.stringify({
      models: [{ slug: 'gpt-5.4', display_name: 'GPT-5.4' }],
    }));
    const codexRes = await discoverCodexModels({ home: tmp, env: {} });
    assert.equal(codexRes.defaultModel, 'gpt-5.3-codex');
    assert.deepEqual(codexRes.models.map(m => m.id), ['gpt-5.3-codex', 'gpt-5.4']);

    // 4. coding-agents descriptor has defaultEnabled: false and models.list returns live catalogs
    const plugin = createCodingAgentsPlugin({
      profile: tmp,
      config: { server: 'http://127.0.0.1:0' },
      decideLocalUse: async () => ({ kind: 'allow' }),
      home: tmp,
      engines: {
        antigravity: { executable: '/mock/agy', models: agyRes.models, defaultModel: agyRes.defaultModel },
        claude: { executable: '/mock/claude', models: claudeRes.models, defaultModel: claudeRes.defaultModel },
        codex: { executable: '/mock/codex', models: codexRes.models, defaultModel: codexRes.defaultModel },
      },
    });
    assert.equal(plugin.defaultEnabled, false);
    assert.equal(plugin.descriptor.defaultEnabled, false);
    await plugin.init();
    const listed = await plugin.handleCommand('models.list', {});
    assert.equal(listed.modelsByEngine.antigravity.defaultModel, 'gemini-4-neon-high');
    assert.equal(listed.modelsByEngine.claude.models[0].id, 'claude-opus-5-5');
    assert.equal(listed.modelsByEngine.codex.models[1].id, 'gpt-5.4');
    await plugin.close();
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('per-CLI skills/tools discovery, tab-separated agy models, tools.list command, and Claude --effort flag', async () => {
  const { discoverCliTools } = await import('../clients/desktop/plugins/coding-agents/cli-tools.mjs');
  const tmp = await mkdtemp(path.join(tmpdir(), 'rokbot-cli-tools-'));
  try {
    // 1. Tab-separated real `agy models` output parses cleanly
    const tabAgy = 'Fetching available models...\ngemini-4-neon-high\tGemini 4 Neon (High)\ngemini-pro-orchestrator-neon\tOrchestrator (Neon)\n';
    assert.deepEqual(parseAntigravityModelsOutput(tabAgy), [
      { id: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
      { id: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
    ]);

    // 2. Seed Antigravity, Claude, Codex local skills, commands, MCP servers, and effort config
    const agySkillDir = path.join(tmp, '.gemini', 'antigravity', 'builtin', 'skills', 'generative_ui');
    await mkdir(agySkillDir, { recursive: true });
    await writeFile(path.join(agySkillDir, 'SKILL.md'), '---\nname: generative_ui\ndescription: Render interactive UI artifacts\n---\nBody\n');

    const claudeCmdDir = path.join(tmp, '.claude', 'commands');
    const claudeSkillDir = path.join(tmp, '.claude', 'skills', 'frontend-design');
    await mkdir(claudeCmdDir, { recursive: true });
    await mkdir(claudeSkillDir, { recursive: true });
    await writeFile(path.join(claudeCmdDir, 'ship.md'), '---\ndescription: Ship release branch cleanly\n---\n');
    await writeFile(path.join(claudeSkillDir, 'SKILL.md'), '---\nname: frontend-design\ndescription: Distinct UI polish\n---\n');
    await writeFile(path.join(tmp, '.claude', 'settings.json'), JSON.stringify({
      model: 'claude-opus-5-5',
      mcpServers: { github: { command: 'npx' }, sentry: { command: 'npx' } },
    }));

    const codexSkillDir = path.join(tmp, '.codex', 'skills', 'codex-audit');
    const codexPromptDir = path.join(tmp, '.codex', 'prompts');
    await mkdir(codexSkillDir, { recursive: true });
    await mkdir(codexPromptDir, { recursive: true });
    await writeFile(path.join(codexSkillDir, 'SKILL.md'), '---\nname: codex-audit\ndescription: Security audit workflow\n---\n');
    await writeFile(path.join(codexPromptDir, 'fixup.md'), 'Quick fixup commit\n');
    await writeFile(path.join(tmp, '.codex', 'config.toml'), 'model = "gpt-5.3-codex"\nmodel_reasoning_effort = "xhigh"\n');

    const [agyTools, claudeTools, codexTools, codexMod] = await Promise.all([
      discoverCliTools({ engine: 'antigravity', home: tmp, env: {} }),
      discoverCliTools({ engine: 'claude', home: tmp, env: {} }),
      discoverCliTools({ engine: 'codex', home: tmp, env: {} }),
      discoverCodexModels({ home: tmp, env: {} }),
    ]);

    assert.equal(agyTools.capabilities.groupModelsByFamily, true);
    assert.ok(agyTools.skills.some(s => s.name === 'generative_ui' && s.description.includes('interactive')));
    assert.ok(agyTools.commands.some(c => c.name === '/plan'));

    assert.equal(claudeTools.capabilities.supportsEffort, true);
    assert.deepEqual(claudeTools.mcpServers.sort(), ['github', 'sentry']);
    assert.ok(claudeTools.commands.some(c => c.name === '/ship'));
    assert.ok(claudeTools.skills.some(s => s.name === 'frontend-design'));

    assert.equal(codexTools.capabilities.supportsEffort, true);
    assert.equal(codexMod.defaultEffort, 'xhigh');
    assert.ok(codexTools.skills.some(s => s.name === 'codex-audit'));
    assert.ok(codexTools.commands.some(c => c.name === '/fixup'));

    // 3. Claude adapter forwards --effort flag and coding-agents serves tools.list
    const seenArgs = [];
    const adapter = createClaudeSessionAdapter({
      executable: '/mock/claude',
      cwd: tmp,
      effort: 'max',
      spawnImpl(cmd, args) {
        seenArgs.push([cmd, ...args]);
        const fake = new EventEmitter();
        fake.stdin = new PassThrough();
        fake.stdout = new PassThrough();
        fake.stderr = new PassThrough();
        fake.exitCode = null;
        fake.kill = () => { fake.exitCode = 0; fake.emit('close', 0, null); };
        setTimeout(() => {
          fake.stdout.write(`${JSON.stringify({ type: 'system', subtype: 'init', session_id: 'cs-1', slash_commands: ['/compact'], mcp_servers: [{ name: 'github' }] })}\n`);
          fake.stdout.write(`${JSON.stringify({ type: 'result', subtype: 'success', result: 'ok' })}\n`);
          fake.exitCode = 0;
          fake.emit('close', 0, null);
        }, 10);
        return fake;
      },
    });
    await adapter.send('hello', { effort: 'high' });
    assert.ok(seenArgs[0].includes('--effort'));
    assert.equal(seenArgs[0][seenArgs[0].indexOf('--effort') + 1], 'high');

    const plugin = createCodingAgentsPlugin({
      profile: tmp,
      config: { server: 'http://127.0.0.1:0' },
      decideLocalUse: async () => ({ kind: 'allow' }),
      home: tmp,
      engines: {
        antigravity: { executable: '/mock/agy', models: [] },
        claude: { executable: '/mock/claude', models: [] },
        codex: { executable: '/mock/codex', models: [] },
      },
    });
    await plugin.init();
    const tRes = await plugin.handleCommand('tools.list', { engine: 'claude' });
    assert.equal(tRes.engine, 'claude');
    assert.ok(tRes.tools.skills.some(s => s.name === 'frontend-design'));
    assert.ok(tRes.tools.mcpServers.includes('github'));
    await plugin.close();
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});
