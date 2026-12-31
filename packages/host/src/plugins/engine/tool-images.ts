import { constants as fsConstants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { HostDatabase } from '../../storage/db.js';
import {
  AGY_MAX_IMAGES_PER_MESSAGE,
  AGY_MAX_IMAGE_BYTES,
  AGY_MAX_TOTAL_IMAGE_BYTES,
  detectAgyImageMime,
  type AgyImageMediaInput,
} from '../agy-remote-client.js';

export interface SafeAgentLocalFileResult {
  bytes: Buffer;
  fileName: string;
}

export interface SyncedWorkspaceAttachmentMatch {
  absPath: string;
  ownerAgentId: string;
  displayName: string;
}

export async function readSafeAgentLocalFile(
  agentsDir: string,
  absCandidate: string,
  ownerAgentId: string,
  displayLabel: string,
): Promise<SafeAgentLocalFileResult> {
  const agentRoot = path.resolve(agentsDir, ownerAgentId);
  const realRoot = await realpathOrFallback(agentRoot);
  let lst: Awaited<ReturnType<typeof fs.lstat>>;
  try {
    lst = await fs.lstat(absCandidate);
  } catch {
    throw new Error(`Image file not found: "${displayLabel}"`);
  }
  if (lst.isSymbolicLink() || !lst.isFile()) {
    throw new Error(`Symlinks and non-regular files are forbidden for image "${displayLabel}"`);
  }
  const realCandidate = await fs.realpath(absCandidate);
  if (!realCandidate.startsWith(realRoot + path.sep)) {
    throw new Error(`Image path escapes current agent storage: "${displayLabel}"`);
  }
  const openFlags = fsConstants.O_RDONLY | (typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0);
  const handle = await fs.open(realCandidate, openFlags);
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) {
      throw new Error(`Symlinks and non-regular files are forbidden for image "${displayLabel}"`);
    }
    if (stat.size <= 0) {
      throw new Error(`Image file is empty: "${displayLabel}"`);
    }
    if (stat.size > AGY_MAX_IMAGE_BYTES) {
      throw new Error(
        `Image file "${displayLabel}" exceeds ${Math.round(AGY_MAX_IMAGE_BYTES / (1024 * 1024))} MiB limit (${(stat.size / (1024 * 1024)).toFixed(2)} MiB)`,
      );
    }
    return {
      bytes: await handle.readFile(),
      fileName: path.basename(realCandidate),
    };
  } finally {
    await handle.close();
  }
}

export async function findSyncedWorkspaceAttachment(
  db: HostDatabase,
  fileName: string,
  scopedAgentIds: string[],
): Promise<SyncedWorkspaceAttachmentMatch | null> {
  const cleanBase = path.posix.basename(fileName);
  if (!cleanBase || cleanBase === '.' || cleanBase === '..') return null;

  for (const ownerId of scopedAgentIds) {
    const rows = db.db
      .prepare(
        'SELECT file_name, file_path FROM attachments WHERE agent_id = ? ORDER BY created_at_ms DESC LIMIT 200',
      )
      .all(ownerId) as Array<{ file_name?: string; file_path?: string }>;
    for (const row of rows) {
      const storedPath = typeof row.file_path === 'string' ? row.file_path : '';
      if (!storedPath || !(await pathExistsAsync(storedPath))) continue;
      const storedBase = path.basename(storedPath);
      const origName = typeof row.file_name === 'string' ? row.file_name : storedBase;
      const safeBoxBase = path.basename(origName).replace(/[^A-Za-z0-9._-]/g, '_') || 'attachment.bin';
      if (storedBase === cleanBase || origName === cleanBase || safeBoxBase === cleanBase) {
        return { absPath: storedPath, ownerAgentId: ownerId, displayName: origName };
      }
    }

    const attDir = path.join(db.agentsDir, ownerId, 'attachments');
    let dirNames: string[];
    try {
      dirNames = await fs.readdir(attDir);
    } catch {
      continue;
    }
    const statResults = await Promise.all(
      dirNames.map(async (name) => {
        const full = path.join(attDir, name);
        try {
          const st = await fs.lstat(full);
          if (st.isFile() && !st.isSymbolicLink()) return { name, full, mtimeMs: st.mtimeMs };
        } catch {
          // ignore unreadable entries
        }
        return null;
      }),
    );
    const entries = statResults
      .filter((x): x is { name: string; full: string; mtimeMs: number } => Boolean(x))
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const entry of entries) {
      const safeEntry = entry.name.replace(/[^A-Za-z0-9._-]/g, '_');
      if (
        entry.name === cleanBase ||
        safeEntry === cleanBase ||
        entry.name.endsWith(`-${cleanBase}`) ||
        safeEntry.endsWith(`-${cleanBase}`)
      ) {
        return { absPath: entry.full, ownerAgentId: ownerId, displayName: cleanBase };
      }
    }
  }
  return null;
}

const IMAGE_LOAD_CONCURRENCY = 4;

type MaybePromise<T> = T | Promise<T>;

async function realpathOrFallback(targetPath: string): Promise<string> {
  try {
    return await fs.realpath(targetPath);
  } catch {
    return targetPath;
  }
}

async function pathExistsAsync(targetPath: string): Promise<boolean> {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

interface ImageSource {
  agentsDir: string;
  readSafeAgentLocalFile(
    path: string,
    ownerAgentId: string,
    label: string,
  ): MaybePromise<SafeAgentLocalFileResult>;
  findSyncedWorkspaceAttachment(
    name: string,
    agentIds: string[],
  ): MaybePromise<SyncedWorkspaceAttachmentMatch | null>;
  readBoxFile?: (path: string, maxBytes: number) => Promise<
    | { ok: true; bytes: Buffer; fileName: string }
    | { ok: false; error: string }
  >;
}

export async function resolveAndLoadAgyImages(
  source: ImageSource,
  rawImages: unknown,
  agentId: string,
  conversationAgentId?: string,
): Promise<AgyImageMediaInput[]> {
  if (rawImages === undefined || rawImages === null) return [];
  if (!Array.isArray(rawImages)) {
    throw new Error('images must be an array of file path strings');
  }
  if (rawImages.length === 0) return [];
  if (rawImages.length > AGY_MAX_IMAGES_PER_MESSAGE) {
    throw new Error(
      `Too many images (${rawImages.length} > max ${AGY_MAX_IMAGES_PER_MESSAGE} per message)`,
    );
  }

  const normalizedInputs = rawImages.map((entry, i) => {
    if (typeof entry !== 'string' || !entry.trim()) {
      throw new Error(`images[${i}] must be a non-empty file path string`);
    }
    let rawPath = entry.trim();
    if (rawPath.startsWith('file://')) {
      try {
        rawPath = decodeURIComponent(new URL(rawPath).pathname);
      } catch {
        rawPath = rawPath.slice('file://'.length);
      }
    }
    if (rawPath.includes('\0')) {
      throw new Error(`images[${i}] contains invalid NUL byte`);
    }
    const normSlash = rawPath.replace(/\\/g, '/');
    if (normSlash.split('/').includes('..')) {
      throw new Error(`Path traversal ("..") is forbidden in images[${i}]: "${rawPath}"`);
    }
    return { index: i, rawPath, normSlash };
  });

  const convId = conversationAgentId?.trim() || agentId;
  const scopedAgentIds = convId !== agentId ? [convId, agentId] : [convId];
  const agentsDirResolved = path.resolve(source.agentsDir);
  const agentsDirReal = await realpathOrFallback(agentsDirResolved);
  const scopedRoots = await Promise.all(
    scopedAgentIds.map(async (ownerId) => {
      const rootLogical = path.resolve(source.agentsDir, ownerId);
      const rootReal = await realpathOrFallback(rootLogical);
      return { ownerId, rootLogical, rootReal };
    }),
  );

  const resolveSingle = async ({ index, rawPath, normSlash }: (typeof normalizedInputs)[number]) => {
    let bytes: Buffer | null = null;
    let fileName = path.posix.basename(normSlash) || `image-${index + 1}`;

    // 1. Box read-only mount alias: /data/agents/<agentId>/...
    const dataMountMatch = /^\/data\/agents\/([^/]+)\/(.+)$/.exec(normSlash);
    if (dataMountMatch?.[1] && dataMountMatch[2]) {
      const targetAgent = dataMountMatch[1];
      if (!scopedAgentIds.includes(targetAgent)) {
        throw new Error(`Access denied to other agent storage in images[${index}]: "${rawPath}"`);
      }
      const hostCand = path.resolve(source.agentsDir, targetAgent, dataMountMatch[2]);
      const read = await source.readSafeAgentLocalFile(hostCand, targetAgent, rawPath);
      bytes = read.bytes;
      fileName = read.fileName;
    }

    // 2. Box synced attachment alias: /workspace/attachments/<name>
    if (!bytes) {
      const wsAttMatch = /^\/workspace\/attachments\/([^/]+)$/.exec(normSlash);
      if (wsAttMatch?.[1]) {
        const synced = await source.findSyncedWorkspaceAttachment(wsAttMatch[1], scopedAgentIds);
        if (synced) {
          const read = await source.readSafeAgentLocalFile(synced.absPath, synced.ownerAgentId, rawPath);
          bytes = read.bytes;
          fileName = synced.displayName || read.fileName;
        }
      }
    }

    // 3. Relative path inside current agent storage (e.g. attachments/foo.png or foo.png)
    if (!bytes && !path.isAbsolute(rawPath)) {
      for (const ownerId of scopedAgentIds) {
        const directCand = path.resolve(source.agentsDir, ownerId, rawPath);
        const attCand = path.resolve(source.agentsDir, ownerId, 'attachments', rawPath);
        const hit = (await pathExistsAsync(directCand))
          ? directCand
          : ((await pathExistsAsync(attCand)) ? attCand : null);
        if (hit) {
          const read = await source.readSafeAgentLocalFile(hit, ownerId, rawPath);
          bytes = read.bytes;
          fileName = read.fileName;
          break;
        }
      }
    }

    // 4. Absolute path inside RokBot agentsDir (strictly current conversation/speaker only)
    if (!bytes && path.isAbsolute(rawPath)) {
      const resolvedAbs = path.resolve(rawPath);
      const insideAgentsDir =
        resolvedAbs.startsWith(agentsDirResolved + path.sep) ||
        resolvedAbs.startsWith(agentsDirReal + path.sep);
      if (insideAgentsDir) {
        let matchedOwner: string | null = null;
        for (const { ownerId, rootLogical, rootReal } of scopedRoots) {
          if (
            resolvedAbs.startsWith(rootLogical + path.sep) ||
            resolvedAbs.startsWith(rootReal + path.sep)
          ) {
            matchedOwner = ownerId;
            break;
          }
        }
        if (!matchedOwner) {
          throw new Error(`Access denied to other agent storage in images[${index}]: "${rawPath}"`);
        }
        const read = await source.readSafeAgentLocalFile(resolvedAbs, matchedOwner, rawPath);
        bytes = read.bytes;
        fileName = read.fileName;
      }
    }

    // 5. Fallback to active Box filesystem (supports /workspace/..., /home/box/..., or host-local allowed roots)
    if (!bytes && source.readBoxFile) {
      const boxRes = await source.readBoxFile(rawPath, AGY_MAX_IMAGE_BYTES);
      if (boxRes.ok) {
        bytes = boxRes.bytes;
        fileName = boxRes.fileName || fileName;
      } else {
        throw new Error(`Failed to read image "${rawPath}": ${boxRes.error}`);
      }
    }

    if (!bytes) {
      throw new Error(
        `Image file not found or outside allowed agent storage: "${rawPath}" (use a path from ListAttachments, /workspace/attachments/..., or a Box workspace path)`,
      );
    }

    return { rawPath, bytes, fileName };
  };

  const resolvedItems: Array<{ rawPath: string; bytes: Buffer; fileName: string }> = new Array(normalizedInputs.length);
  let nextCursor = 0;
  const workerCount = Math.min(IMAGE_LOAD_CONCURRENCY, normalizedInputs.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (true) {
        const idx = nextCursor++;
        if (idx >= normalizedInputs.length) return;
        resolvedItems[idx] = await resolveSingle(normalizedInputs[idx]!);
      }
    }),
  );

  const loaded: AgyImageMediaInput[] = [];
  let totalBytes = 0;

  for (const { rawPath, bytes, fileName } of resolvedItems) {
    if (bytes.length === 0) {
      throw new Error(`Image file is empty: "${rawPath}"`);
    }
    if (bytes.length > AGY_MAX_IMAGE_BYTES) {
      throw new Error(
        `Image file "${rawPath}" exceeds ${Math.round(AGY_MAX_IMAGE_BYTES / (1024 * 1024))} MiB per-image limit (${(bytes.length / (1024 * 1024)).toFixed(2)} MiB)`,
      );
    }
    totalBytes += bytes.length;
    if (totalBytes > AGY_MAX_TOTAL_IMAGE_BYTES) {
      throw new Error(
        `Total image size exceeds ${Math.round(AGY_MAX_TOTAL_IMAGE_BYTES / (1024 * 1024))} MiB limit (${(totalBytes / (1024 * 1024)).toFixed(2)} MiB)`,
      );
    }

    const detected = detectAgyImageMime(bytes, fileName);
    if (!detected.ok) {
      throw new Error(detected.error);
    }

    loaded.push({
      mimeType: detected.mimeType,
      dataBase64: bytes.toString('base64'),
      fileName,
      sizeBytes: bytes.length,
    });
  }

  return loaded;
}
