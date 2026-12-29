import fsSync from 'node:fs';
import path from 'node:path';
import type { HostDatabase } from '../../storage/db.js';
import {
  AGY_MAX_IMAGES_PER_MESSAGE,
  AGY_MAX_IMAGE_BYTES,
  AGY_MAX_TOTAL_IMAGE_BYTES,
  detectAgyImageMime,
  type AgyImageMediaInput,
} from '../agy-remote-client.js';

export function readSafeAgentLocalFile(
  agentsDir: string,
  absCandidate: string,
  ownerAgentId: string,
  displayLabel: string,
): { bytes: Buffer; fileName: string } {
  const agentRoot = path.resolve(agentsDir, ownerAgentId);
  const realRoot = fsSync.existsSync(agentRoot) ? fsSync.realpathSync(agentRoot) : agentRoot;
  if (!fsSync.existsSync(absCandidate)) {
    throw new Error(`Image file not found: "${displayLabel}"`);
  }
  const lst = fsSync.lstatSync(absCandidate);
  if (lst.isSymbolicLink() || !lst.isFile()) {
    throw new Error(`Symlinks and non-regular files are forbidden for image "${displayLabel}"`);
  }
  const realCandidate = fsSync.realpathSync(absCandidate);
  if (!realCandidate.startsWith(realRoot + path.sep)) {
    throw new Error(`Image path escapes current agent storage: "${displayLabel}"`);
  }
  const stat = fsSync.statSync(realCandidate);
  if (stat.size <= 0) {
    throw new Error(`Image file is empty: "${displayLabel}"`);
  }
  if (stat.size > AGY_MAX_IMAGE_BYTES) {
    throw new Error(
      `Image file "${displayLabel}" exceeds ${Math.round(AGY_MAX_IMAGE_BYTES / (1024 * 1024))} MiB limit (${(stat.size / (1024 * 1024)).toFixed(2)} MiB)`,
    );
  }
  return {
    bytes: fsSync.readFileSync(realCandidate),
    fileName: path.basename(realCandidate),
  };
}

export function findSyncedWorkspaceAttachment(
  db: HostDatabase,
  fileName: string,
  scopedAgentIds: string[],
): { absPath: string; ownerAgentId: string; displayName: string } | null {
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
      if (!storedPath || !fsSync.existsSync(storedPath)) continue;
      const storedBase = path.basename(storedPath);
      const origName = typeof row.file_name === 'string' ? row.file_name : storedBase;
      const safeBoxBase = path.basename(origName).replace(/[^A-Za-z0-9._-]/g, '_') || 'attachment.bin';
      if (storedBase === cleanBase || origName === cleanBase || safeBoxBase === cleanBase) {
        return { absPath: storedPath, ownerAgentId: ownerId, displayName: origName };
      }
    }

    const attDir = path.join(db.agentsDir, ownerId, 'attachments');
    if (!fsSync.existsSync(attDir)) continue;
    let entries: Array<{ name: string; full: string; mtimeMs: number }> = [];
    try {
      entries = fsSync
        .readdirSync(attDir)
        .map((name) => {
          const full = path.join(attDir, name);
          try {
            const st = fsSync.lstatSync(full);
            if (st.isFile() && !st.isSymbolicLink()) return { name, full, mtimeMs: st.mtimeMs };
          } catch {
            // ignore unreadable entries
          }
          return null;
        })
        .filter((x): x is { name: string; full: string; mtimeMs: number } => Boolean(x))
        .sort((a, b) => b.mtimeMs - a.mtimeMs);
    } catch {
      entries = [];
    }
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

interface ImageSource {
  agentsDir: string;
  readSafeAgentLocalFile(path: string, ownerAgentId: string, label: string): ReturnType<typeof readSafeAgentLocalFile>;
  findSyncedWorkspaceAttachment(name: string, agentIds: string[]): ReturnType<typeof findSyncedWorkspaceAttachment>;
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

  const convId = conversationAgentId?.trim() || agentId;
  const scopedAgentIds = convId !== agentId ? [convId, agentId] : [convId];
  const agentsDirResolved = path.resolve(source.agentsDir);
  const agentsDirReal = fsSync.existsSync(agentsDirResolved) ? fsSync.realpathSync(agentsDirResolved) : agentsDirResolved;

  const loaded: AgyImageMediaInput[] = [];
  let totalBytes = 0;

  for (let i = 0; i < rawImages.length; i++) {
    const entry = rawImages[i];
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

    let bytes: Buffer | null = null;
    let fileName = path.posix.basename(normSlash) || `image-${i + 1}`;

    // 1. Box read-only mount alias: /data/agents/<agentId>/...
    const dataMountMatch = /^\/data\/agents\/([^/]+)\/(.+)$/.exec(normSlash);
    if (dataMountMatch?.[1] && dataMountMatch[2]) {
      const targetAgent = dataMountMatch[1];
      if (!scopedAgentIds.includes(targetAgent)) {
        throw new Error(`Access denied to other agent storage in images[${i}]: "${rawPath}"`);
      }
      const hostCand = path.resolve(source.agentsDir, targetAgent, dataMountMatch[2]);
      const read = source.readSafeAgentLocalFile(hostCand, targetAgent, rawPath);
      bytes = read.bytes;
      fileName = read.fileName;
    }

    // 2. Box synced attachment alias: /workspace/attachments/<name>
    if (!bytes) {
      const wsAttMatch = /^\/workspace\/attachments\/([^/]+)$/.exec(normSlash);
      if (wsAttMatch?.[1]) {
        const synced = source.findSyncedWorkspaceAttachment(wsAttMatch[1], scopedAgentIds);
        if (synced) {
          const read = source.readSafeAgentLocalFile(synced.absPath, synced.ownerAgentId, rawPath);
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
        const hit = fsSync.existsSync(directCand) ? directCand : (fsSync.existsSync(attCand) ? attCand : null);
        if (hit) {
          const read = source.readSafeAgentLocalFile(hit, ownerId, rawPath);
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
        for (const ownerId of scopedAgentIds) {
          const rootLogical = path.resolve(source.agentsDir, ownerId);
          const rootReal = fsSync.existsSync(rootLogical) ? fsSync.realpathSync(rootLogical) : rootLogical;
          if (
            resolvedAbs.startsWith(rootLogical + path.sep) ||
            resolvedAbs.startsWith(rootReal + path.sep)
          ) {
            matchedOwner = ownerId;
            break;
          }
        }
        if (!matchedOwner) {
          throw new Error(`Access denied to other agent storage in images[${i}]: "${rawPath}"`);
        }
        const read = source.readSafeAgentLocalFile(resolvedAbs, matchedOwner, rawPath);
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
