import { createHash } from 'node:crypto';
import { HostLocalBoxClient, type BoxClientLike } from '../../box/host-local-box.js';
import { resolveHostSandboxMode } from '../../box/os-sandbox.js';
import type { HostDatabase, TurnFileSnapshotRow } from '../../storage/db.js';
import { uuid } from '../../util/ids.js';

export interface FileObservation {
  path: string;
  sha256?: string;
  size?: number;
  mtimeMs?: number;
  observedAtMs: number;
  partial?: boolean;
}

export interface WriteCheckResult {
  ok: boolean;
  code?: 'CONFLICT' | 'STALE_OBSERVATION' | 'READ_BEFORE_EDIT';
  error?: string;
}

const MAX_OBSERVATIONS_PER_AGENT = 500;
const DEFAULT_MAX_SNAPSHOT_BYTES = 2 * 1024 * 1024;

function normalizeObservedPath(raw: string): string {
  return String(raw ?? '').trim().replace(/\\/g, '/').replace(/\/+/g, '/');
}

export function sha256Buffer(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

export function isNotFoundBoxError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  const code = (err as { code?: unknown } | null)?.code;
  return (
    code === 'ENOENT' ||
    code === 'not_found' ||
    code === 'file_not_found' ||
    /ENOENT|not found|no such file/i.test(msg)
  );
}

/**
 * Tracks per-agent file observations (hash/size) to prevent clobbering files modified
 * externally since the agent last read them.
 *
 * Anti-friction rule:
 * - Creating a brand-new file does not need a prior read. An explicit digest requires an existing file.
 * - `requireReadBeforeEdit` defaults to `false` unless `ROKBOT_REQUIRE_READ_BEFORE_EDIT=1`.
 * - `force` may override stale/read-first policy, never an explicit `expectedSha256`.
 */
export class FileObservationGuard {
  private readonly byAgent = new Map<string, Map<string, FileObservation>>();

  observe(
    agentId: string,
    filePath: string,
    meta: { sha256?: string; size?: number; mtimeMs?: number; partial?: boolean },
  ): void {
    const key = normalizeObservedPath(filePath);
    if (!key) return;
    let map = this.byAgent.get(agentId);
    if (!map) {
      map = new Map<string, FileObservation>();
      this.byAgent.set(agentId, map);
    }
    // A range read only hashes that chunk. It must not replace an earlier
    // whole-file observation (or masquerade as one when editing).
    if (meta.partial && map.get(key)?.sha256) return;
    map.delete(key);
    map.set(key, {
      path: key,
      sha256: meta.partial ? undefined : meta.sha256,
      ...(meta.partial ? { partial: true } : {}),
      size: meta.size,
      mtimeMs: meta.mtimeMs,
      observedAtMs: Date.now(),
    });
    while (map.size > MAX_OBSERVATIONS_PER_AGENT) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }

  getObservation(agentId: string, filePath: string): FileObservation | undefined {
    const key = normalizeObservedPath(filePath);
    return this.byAgent.get(agentId)?.get(key);
  }

  checkWriteAllowed(
    agentId: string,
    filePath: string,
    currentState: { existed: boolean; sha256?: string; eof?: boolean },
    opts: { force?: boolean; expectedSha256?: unknown; requireReadBeforeEdit?: boolean } = {},
  ): WriteCheckResult {
    // filePath may be a private canonical Host path. The call or batch
    // index already identifies the target in model-visible diagnostics.
    // An explicit digest is a precondition even for forced writes and creates.
    // Reject unverifiable hashes, including digests of partial reads.
    if (opts.expectedSha256 !== undefined) {
      const expected = typeof opts.expectedSha256 === 'string' ? opts.expectedSha256.trim().toLowerCase() : '';
      if (!currentState.existed || currentState.eof === false || !/^[a-f0-9]{64}$/.test(expected) ||
          expected !== currentState.sha256) {
        return {
          ok: false,
          code: 'CONFLICT',
          error: 'expectedSha256 must match the original whole file. Re-read before editing.',
        };
      }
    }
    if (!currentState.existed || opts.force === true) return { ok: true };

    const observed = this.getObservation(agentId, filePath);
    if (observed?.partial) {
      return {
        ok: false,
        code: 'READ_BEFORE_EDIT',
        error: 'Only part of the file was read. Read the whole file before editing.',
      };
    }
    if (
      observed &&
      observed.sha256 &&
      currentState.sha256 &&
      observed.sha256 !== currentState.sha256
    ) {
      return {
        ok: false,
        code: 'STALE_OBSERVATION',
        error: 'File was modified externally since last read. Re-read with box_read_file before writing.',
      };
    }

    const enforceReadBeforeEdit =
      opts.requireReadBeforeEdit ?? process.env.ROKBOT_REQUIRE_READ_BEFORE_EDIT === '1';
    if (enforceReadBeforeEdit && !observed) {
      return {
        ok: false,
        code: 'READ_BEFORE_EDIT',
        error: 'Existing file must be read with box_read_file before overwriting.',
      };
    }

    return { ok: true };
  }

  clearAgent(agentId: string): void {
    this.byAgent.delete(agentId);
  }
}

export async function readCurrentFileState(
  client: BoxClientLike,
  filePath: string,
  maxBytes = 4 * 1024 * 1024,
): Promise<{
  existed: boolean;
  data?: Buffer;
  sha256?: string;
  size?: number;
  eof?: boolean;
}> {
  try {
    const res = await client.readFileChunk(filePath, 0, maxBytes);
    const data = Buffer.from(res.data, 'base64');
    return {
      existed: true,
      data,
      sha256: res.sha256 || (res.eof ? sha256Buffer(data) : undefined),
      size: res.size,
      eof: res.eof,
    };
  } catch (err) {
    if (isNotFoundBoxError(err)) {
      return { existed: false };
    }
    throw err;
  }
}

/**
 * Captures a pre-write snapshot ONLY when a write tool actually executes.
 * Never runs on chat turns or read-only operations.
 */
export async function capturePreWriteSnapshot(
  db: HostDatabase,
  client: BoxClientLike,
  params: {
    agentId: string;
    requestId: string;
    filePath: string;
    afterSha256?: string;
    workspaceOnly?: boolean;
    preReadState?: { existed: boolean; data?: Buffer; sha256?: string; eof?: boolean };
    maxSnapshotBytes?: number;
  },
): Promise<TurnFileSnapshotRow | null> {
  if (!params.requestId) return null;
  const maxBytes = params.maxSnapshotBytes ?? DEFAULT_MAX_SNAPSHOT_BYTES;
  try {
    const state =
      params.preReadState ?? (await readCurrentFileState(client, params.filePath, maxBytes));
    if (state.existed && state.eof === false) {
      // Skip storing incomplete snapshots for huge files exceeding maxSnapshotBytes.
      return null;
    }
    const row: TurnFileSnapshotRow = {
      id: `fsnap-${uuid().slice(0, 12)}`,
      agentId: params.agentId,
      requestId: params.requestId,
      filePath: params.filePath,
      workspaceOnly: params.workspaceOnly,
      existed: state.existed,
      beforeContentB64: state.existed && state.data ? state.data.toString('base64') : null,
      beforeSha256: state.existed ? (state.sha256 ?? null) : null,
      afterSha256: params.afterSha256 ?? null,
      createdAtMs: Date.now(),
    };
    db.recordTurnFileSnapshot(row);
    return row;
  } catch {
    return null;
  }
}

/**
 * Rolls back snapshots belonging to `requestIds` by restoring each file to its
 * earliest pre-write state across the rolled-back requests (or deleting newly created files).
 */
export async function rollbackSnapshotsForRequests(
  db: HostDatabase,
  client: BoxClientLike,
  agentId: string,
  requestIds: readonly string[],
): Promise<{
  restored: string[];
  removed: string[];
  errors: Array<{ path: string; error: string }>;
}> {
  const snapshots = db.listTurnFileSnapshotsForRequests(agentId, requestIds);
  if (snapshots.length === 0) {
    return { restored: [], removed: [], errors: [] };
  }

  // Snapshots come ordered chronologically (ASC); keep the EARLIEST pre-write state per file.
  const earliestByPath = new Map<string, TurnFileSnapshotRow>();
  for (const snap of snapshots) {
    const key = normalizeObservedPath(snap.filePath);
    const earliest = earliestByPath.get(key);
    if (!earliest) earliestByPath.set(key, snap);
    else if (snap.workspaceOnly) earliest.workspaceOnly = true;
  }

  const restored: string[] = [];
  const removed: string[] = [];
  const errors: Array<{ path: string; error: string }> = [];

  // Process in reverse order for clean rollback semantics.
  const targets = [...earliestByPath.values()].reverse();
  for (const snap of targets) {
    try {
      // A later undo must preserve the original workspace boundary, even if
      // the agent has since rebound to a different Host root or a remote box.
      if (snap.workspaceOnly && (
        !(client instanceof HostLocalBoxClient) || resolveHostSandboxMode() === 'read-only' ||
        client.resolveWorkspaceFile(snap.filePath) !== snap.filePath
      )) throw new Error('Original writable Host workspace is required to undo this batch');
      if (snap.existed) {
        await client.writeFileChunk({
          path: snap.filePath,
          offset: 0,
          data: snap.beforeContentB64 ?? '',
          truncate: true,
          mkdirs: true,
          final: true,
          ...(snap.workspaceOnly ? { workspaceOnly: true } : {}),
        });
        restored.push(snap.filePath);
      } else {
        try {
          if (snap.workspaceOnly && client instanceof HostLocalBoxClient) {
            await client.removeFile(snap.filePath, false, true);
          } else {
            await client.removeFile(snap.filePath, false);
          }
        } catch (err) {
          if (!isNotFoundBoxError(err)) throw err;
        }
        removed.push(snap.filePath);
      }
    } catch (err) {
      errors.push({
        path: snap.filePath,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const failed = new Set(errors.map((e) => normalizeObservedPath(e.path)));
  db.deleteTurnFileSnapshots(agentId, snapshots.filter(s => !failed.has(normalizeObservedPath(s.filePath))).map(s => s.id));
  return { restored, removed, errors };
}
