import { HostLocalBoxClient, type BoxClientLike } from '../../box/host-local-box.js';
import { detectHostSecretScanCommand, resolveHostSandboxMode } from '../../box/os-sandbox.js';
import { getDecryptedEnvForAgent } from '../../storage/vault.js';
import { uuid } from '../../util/ids.js';
import { scrubSecrets } from '../../util/vault-crypto.js';
import { capturePreWriteSnapshot, sha256Buffer } from '../engine/fs-guard.js';
import { containsSensitiveCredential } from '../engine/memory-guard.js';
import type { ToolExecutionResult, ToolExecOpts, ToolRunnerAccess } from './types.js';

const MAX_FILES = 10;
const READ_BYTES = 1024 * 1024;
const EDIT_BYTES = 2 * READ_BYTES;
// Keep each spill ID in the live tool result, without a second spill of the JSON envelope.
const OUTPUT_BYTES = 32 * 1024;
const MAX_PATH_JSON_BYTES = 2048;
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

class BatchError extends Error {
  constructor(message: string, readonly code?: string) { super(message); }
}

function failure(err: unknown) {
  // Boxd/OS errors can contain local paths or remote response details.
  return err instanceof BatchError ? err.message : 'Workspace file operation failed or access denied';
}

function assertSafeText(text: string, secrets: readonly string[]) {
  if (containsSensitiveCredential(text) || scrubSecrets(text, secrets) !== text) {
    throw new BatchError('Credential material is forbidden in batch file operations');
  }
}

function checkedName(input: unknown, secrets: readonly string[]): string {
  if (typeof input !== 'string' || !input.trim() || input.trim() !== input ||
      Buffer.byteLength(JSON.stringify(input)) > MAX_PATH_JSON_BYTES || /[\x00-\x1f]/.test(input)) {
    throw new BatchError('Invalid file path');
  }
  assertSafeText(input, secrets);
  return input;
}

function workspacePath(client: HostLocalBoxClient, name: string): string {
  const normalized = name.replace(/\\/g, '/');
  if (normalized.split('/').includes('..') || detectHostSecretScanCommand(`cat ${normalized}`).blocked ||
      /(?:^|\/)(?:\.env(?:\.[^/]*)?|\.ssh|\.aws|\.npmrc|\.vault-key|\.netrc)(?:\/|$)/i.test(normalized)) {
    throw new BatchError('Workspace path forbidden');
  }
  return client.resolveWorkspaceFile(name);
}

interface FileState { existed: boolean; data?: Buffer; sha256?: string; eof: true }

async function readState(client: HostLocalBoxClient, target: string, limit: number): Promise<FileState> {
  try {
    const chunk = await client.readFileChunk(target, 0, limit, true);
    if (!chunk.eof || chunk.size > limit) {
      const hint = limit === READ_BYTES ? ' Search with box_grep or use box_read_file with byte offsets.' : '';
      throw new BatchError(`File exceeds ${limit / READ_BYTES} MiB batch limit.${hint}`);
    }
    const data = Buffer.from(chunk.data, 'base64');
    if (chunk.path !== target || data.length !== chunk.size || chunk.sha256 !== sha256Buffer(data)) {
      throw new BatchError('File changed or incomplete read');
    }
    return { existed: true, data, sha256: chunk.sha256, eof: true };
  } catch (err) {
    // Do not classify errors by matching attacker-controlled path text.
    const code = (err as { code?: string })?.code;
    if (code === 'not_found' || code === 'file_not_found' || code === 'ENOENT') return { existed: false, eof: true };
    throw err;
  }
}

function safeContent(data: Buffer, secrets: readonly string[]) {
  let value: string;
  try { value = decoder.decode(data); }
  catch { throw new BatchError('Expected a UTF-8 text file'); }
  assertSafeText(value, secrets);
  return value;
}

interface Context {
  runner: ToolRunnerAccess;
  client: HostLocalBoxClient;
  agent: string;
  secrets: readonly string[];
  opts?: ToolExecOpts;
}

async function readFiles({ runner, client, agent, secrets, opts }: Context, paths: unknown[]) {
  const { fsGuard, toolSpills } = runner.getHooks();
  // Reserve all names and metadata first, including errors for invalid paths.
  const names = paths.map((raw) => {
    try { return checkedName(raw, secrets); } catch { return ''; }
  });
  let remaining = OUTPUT_BYTES - Buffer.byteLength(JSON.stringify(names)) - 256 * names.length - 32;
  const files = [];
  for (const name of names) {
    opts?.signal?.throwIfAborted();
    try {
      if (!name) throw new BatchError('Invalid or sensitive file path');
      const target = workspacePath(client, name);
      const state = await readState(client, target, READ_BYTES);
      if (!state.data) throw new BatchError('File not found');
      const content = safeContent(state.data, secrets);
      const cost = Buffer.byteLength(JSON.stringify(content));
      if (cost > remaining) {
        if (!toolSpills) throw new BatchError('Output too large. Use box_read_file with offsets.');
        const { spillId } = toolSpills.save(agent, 'box_read_files', content);
        files.push({ path: name, ok: true, content: '', bytes: 0, truncated: true, size: state.data.length, spillId });
        continue;
      }
      remaining -= cost;
      files.push({ path: name, ok: true, content, bytes: state.data.length, truncated: false });
      for (const key of new Set([name, target])) {
        fsGuard?.observe(agent, key, { sha256: state.sha256, size: state.data.length });
      }
    } catch (err) {
      files.push({ path: name, ok: false, error: failure(err), bytes: 0, truncated: false });
    }
  }
  return { output: { files }, isError: files.every((f) => !f.ok) };
}

interface StagedFile {
  path: string;
  target: string;
  before: FileState;
  text: string;
  after: Buffer;
  sha256: string;
  snapshotId?: string;
  removeParents?: () => void;
}

async function stageEdits({ runner, client, agent, secrets, opts }: Context, edits: unknown[]) {
  const { fsGuard } = runner.getHooks();
  if (!fsGuard) throw new BatchError('File observation guard is unavailable');
  const staged = new Map<string, StagedFile>();
  for (const [i, raw] of edits.entries()) {
    opts?.signal?.throwIfAborted();
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new BatchError('Invalid edit');
    const { expectedSha256, ...edit } = raw as Record<string, unknown>;
    const name = checkedName(edit.path, secrets);
    const target = workspacePath(client, name);
    const previous = staged.get(target);
    const before = previous?.before ?? await readState(client, target, EDIT_BYTES);
    // Single and batch reads both observe the canonical Host path. An older
    // alias must never override that observation (even within the same ms).
    const check = fsGuard.checkWriteAllowed(agent, target, before, { expectedSha256 });
    if (!check.ok) {
      const advice = check.code === 'CONFLICT' ? 'expectedSha256 must match the original whole file' : 'Re-read the whole file';
      throw new BatchError(`edits[${i}]: ${advice}`, check.code);
    }
    const original = previous?.text ?? (before.data && safeContent(before.data, secrets));
    let text: string;
    const hasReplaceAll = typeof edit.replaceAll === 'boolean';
    if (typeof edit.content === 'string' && !hasReplaceAll && Object.keys(edit).length === 2) {
      text = edit.content;
    } else if (typeof edit.oldString === 'string' && edit.oldString && typeof edit.newString === 'string' &&
               Object.keys(edit).length === (hasReplaceAll ? 4 : 3)) {
      if (original === undefined) throw new BatchError(`edits[${i}]: Cannot replace text in a missing file`);
      const index = original.indexOf(edit.oldString);
      if (index < 0) throw new BatchError(`edits[${i}]: oldString not found. Match exact text after prior edits.`);
      if (edit.replaceAll === true) {
        let count = 0;
        let searchFrom = index;
        while ((searchFrom = original.indexOf(edit.oldString, searchFrom)) >= 0) {
          count += 1;
          searchFrom += edit.oldString.length;
        }
        const projectedBytes =
          Buffer.byteLength(original) + count * (Buffer.byteLength(edit.newString) - Buffer.byteLength(edit.oldString));
        if (projectedBytes > EDIT_BYTES) throw new BatchError('Edit exceeds 2 MiB limit');
        text = original.split(edit.oldString).join(edit.newString);
      } else {
        if (index !== original.lastIndexOf(edit.oldString)) {
          throw new BatchError(`edits[${i}]: oldString matched multiple times. Include surrounding text.`);
        }
        text = original.slice(0, index) + edit.newString + original.slice(index + edit.oldString.length);
      }
    } else {
      throw new BatchError(`edits[${i}]: Use path and either content or nonempty oldString + newString`);
    }
    if (Buffer.byteLength(text) > EDIT_BYTES) throw new BatchError('Edit exceeds 2 MiB limit');
    assertSafeText(text, secrets);
    const after = Buffer.from(text);
    if (after.toString('utf8') !== text) throw new BatchError('Invalid UTF-8 edit');
    staged.set(target, { path: name, target, before, text, after, sha256: sha256Buffer(after) });
  }
  return [...staged.values()];
}

async function writeFile(client: HostLocalBoxClient, target: string, data: Buffer) {
  await client.writeFileChunk({
    path: target, data: data.toString('base64'), offset: 0, truncate: true, mkdirs: false, final: true, workspaceOnly: true,
  });
  const result = await readState(client, target, EDIT_BYTES);
  if (!result.data?.equals(data)) throw new BatchError('Write verification failed');
}

async function restore(client: HostLocalBoxClient, file: StagedFile, partial: boolean) {
  const current = await readState(client, file.target, EDIT_BYTES);
  if (current.sha256 === file.before.sha256) return false;
  // Never clobber an unrelated external edit during cleanup. The last write may
  // have thrown after truncation or a short write, before returning a receipt.
  if (current.sha256 !== file.sha256 &&
      !(partial && current.data && file.after.subarray(0, current.data.length).equals(current.data))) {
    throw new BatchError('Concurrent change during rollback');
  }
  if (file.before.data) {
    await writeFile(client, file.target, file.before.data);
  } else {
    await client.removeFile(file.target, false, true);
  }
  return true;
}

async function applyEdits(ctx: Context, edits: unknown[]): Promise<ToolExecutionResult> {
  const { client, runner, agent, opts } = ctx;
  if (resolveHostSandboxMode() === 'read-only') {
    throw new BatchError('Host sandbox is read-only');
  }
  if (runner.getHooks().planMode?.isToolBlockedByPlanMode(agent, 'box_apply_edits')) {
    throw new BatchError('Plan mode is read-only');
  }
  const staged = await stageEdits(ctx, edits);
  const requestId = opts?.requestId || `batch-${uuid()}`;
  const attempted: StagedFile[] = [];
  let writing: StagedFile | undefined;
  try {
    for (const file of staged) {
      opts?.signal?.throwIfAborted();
      const snapshot = await capturePreWriteSnapshot(runner.db, client, {
        agentId: agent, requestId, filePath: file.target, workspaceOnly: true, afterSha256: file.sha256, preReadState: file.before,
      });
      if (!snapshot) throw new BatchError('Failed to persist pre-write snapshot');
      file.snapshotId = snapshot.id;
    }
    for (const file of staged) {
      const current = await readState(client, file.target, EDIT_BYTES);
      if (current.sha256 !== file.before.sha256) throw new BatchError('File changed before commit', 'CONFLICT');
      opts?.signal?.throwIfAborted();
      attempted.push(file);
      writing = file;
      if (!file.before.existed) {
        file.removeParents = client.createWorkspaceParents(file.target);
      }
      await writeFile(client, file.target, file.after);
      writing = undefined;
      opts?.signal?.throwIfAborted();
    }
  } catch (err) {
    const rolledBack: string[] = [];
    const rollbackFailed: string[] = [];
    for (const file of attempted.reverse()) {
      try {
        const changed = await restore(client, file, file === writing);
        file.removeParents?.();
        if (changed) rolledBack.push(file.path);
      } catch {
        rollbackFailed.push(file.path);
      }
    }
    // Only leave undo records for effects we could not confidently reverse.
    const redundant = staged.flatMap((f) => f.snapshotId && !rollbackFailed.includes(f.path) ? [f.snapshotId] : []);
    let cleanupFailed = false;
    try { if (redundant.length) runner.db.deleteTurnFileSnapshots(agent, redundant); }
    catch { cleanupFailed = true; }
    return {
      output: { ok: false, error: failure(err), rolledBack, rollbackFailed, ...(cleanupFailed ? { cleanupFailed } : {}) },
      isError: true,
    };
  }
  const files = staged.map(({ path, target, sha256, after }) => {
    for (const key of new Set([target, path])) {
      runner.getHooks().fsGuard?.observe(agent, key, { sha256, size: after.length });
    }
    return { path, bytes: after.length, sha256 };
  });
  return { output: { ok: true, files } };
}

export async function executeBatchFiles(
  runner: ToolRunnerAccess, client: BoxClientLike, agent: string, userId: string,
  toolName: 'box_read_files' | 'box_apply_edits', args: Record<string, unknown>, opts?: ToolExecOpts,
): Promise<ToolExecutionResult> {
  try {
    if (!(client instanceof HostLocalBoxClient)) throw new BatchError('Batch tools require a Host workspace');
    const items = toolName === 'box_read_files' ? args.paths : args.edits;
    if (!Array.isArray(items) || !items.length || items.length > MAX_FILES) {
      throw new BatchError('Expected 1–10 files');
    }
    const { plaintexts } = getDecryptedEnvForAgent(runner.db, userId, agent);
    const ctx = { runner, client, agent, opts, secrets: plaintexts };
    return toolName === 'box_read_files' ? await readFiles(ctx, items) : await applyEdits(ctx, items);
  } catch (err) {
    // Keep mutation failures inside withBoxClientRetry: do not replay a partial batch.
    return { output: { ok: false, error: failure(err), code: err instanceof BatchError ? err.code : undefined }, isError: true };
  }
}
