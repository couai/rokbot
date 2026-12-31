import fs from 'node:fs';
import path from 'node:path';
import { badRequest, forbidden, notFound, optBool, optNum, optStr, str, strArray } from '../../util/http.js';
import type { AttachmentService } from '../attachments.js';
import type { RpcCall } from './context.js';

type FileCall = RpcCall<{ attachments: AttachmentService }>;

export function searchMedia({ deps, method, args, auth }: FileCall): unknown {
  const query = (optStr(args, 'query', method) ?? '').trim();
  const targetAgentId = optStr(args, 'agentId', method);
  const kindsFilter = args.kinds !== undefined ? new Set(strArray(args, 'kinds', method)) : null;
  const limit = Math.max(1, Math.min(200, optNum(args, 'limit', method) ?? 50));
  const cursor = Math.max(0, Number(optStr(args, 'cursor', method) ?? '0') || 0);

  const agents = targetAgentId
    ? [deps.auth.assertAgentAccess(auth, targetAgentId)]
    : deps.db.listAgentRecordsForUser(auth.user.id, auth.user.role);
  const { items: page, nextCursor } = deps.db.searchMediaEntries({
    allowedAgentIds: agents.map((a) => a.id),
    query,
    kinds: kindsFilter,
    limit,
    cursorOffset: cursor,
  });

  return {
    ok: true,
    query: query.toLowerCase(),
    items: page,
    matches: page,
    ...(nextCursor ? { nextCursor } : {}),
    coverage: {
      kind: nextCursor ? 'resumable' : 'complete',
      ...(nextCursor ? { continuation: nextCursor } : {}),
    },
  };
}

export async function uploadAttachmentChunk({ deps, method, args, auth }: FileCall): Promise<unknown> {
  const agentId = str(args, 'agentId', method, { min: 1 });
  deps.auth.assertAgentAccess(auth, agentId);
  const uploadId = str(args, 'uploadId', method, { min: 1 });
  const filename = str(args, 'filename', method, { min: 1 });
  const offset = optNum(args, 'offset', method);
  const totalSize = optNum(args, 'totalSize', method);
  const bytesBase64 = str(args, 'bytesBase64', method);
  if (offset === undefined) throw badRequest(`${method}: args.offset: must be number`);
  if (totalSize === undefined) throw badRequest(`${method}: args.totalSize: must be number`);
  return await deps.attachments.uploadChunkBufferAsync({
    agentId,
    userId: auth.user.id,
    uploadId,
    filename,
    offset,
    totalSize,
    chunk: Buffer.from(bytesBase64, 'base64'),
  });
}

export async function uploadAttachment({ deps, method, args, auth }: FileCall): Promise<unknown> {
  const agentId = str(args, 'agentId', method, { min: 1 });
  deps.auth.assertAgentAccess(auth, agentId);
  const filename = str(args, 'filename', method, { min: 1 });
  const bytesBase64 = str(args, 'bytesBase64', method);
  return await deps.attachments.uploadSingleAsync(agentId, auth.user.id, filename, bytesBase64);
}

export async function readAttachmentChunk({ deps, method, args, auth }: FileCall): Promise<unknown> {
  const agentId = str(args, 'agentId', method, { min: 1 });
  deps.auth.assertAgentAccess(auth, agentId);
  const filePath = str(args, 'path', method, { min: 1 });
  const offset = optNum(args, 'offset', method) ?? 0;
  const length = optNum(args, 'length', method) ?? 65536;
  return await deps.attachments.readChunkAsync(agentId, filePath, offset, length);
}

export async function readAttachmentImage({ deps, method, args, auth }: FileCall): Promise<unknown> {
  const filePath = str(args, 'path', method, { min: 1 });
  const cleaned = filePath.startsWith('file://') ? filePath.slice(7) : filePath;
  const explicitAgentId = optStr(args, 'agentId', method);
  const absCleaned = path.isAbsolute(cleaned)
    ? path.resolve(cleaned)
    : path.resolve(deps.db.agentsDir, cleaned);
  let inferredAgentId = explicitAgentId;
  if (!inferredAgentId) {
    const relLogical = path.relative(deps.db.agentsDir, absCleaned);
    let pickedRel =
      relLogical && !relLogical.startsWith('..') && !path.isAbsolute(relLogical)
        ? relLogical
        : '';
    if (!pickedRel) {
      const realAgentsDir = deps.attachments.getRealAgentsDirAsync
        ? await deps.attachments.getRealAgentsDirAsync()
        : await fs.promises.realpath(deps.db.agentsDir).catch(() => path.resolve(deps.db.agentsDir));
      const relReal = path.relative(realAgentsDir, absCleaned);
      if (relReal && !relReal.startsWith('..') && !path.isAbsolute(relReal)) {
        pickedRel = relReal;
      }
    }
    inferredAgentId = pickedRel ? pickedRel.split(path.sep)[0] : undefined;
  }
  if (!inferredAgentId) {
    throw forbidden('readAttachmentImage: cannot infer target agent');
  }
  deps.auth.assertAgentAccess(auth, inferredAgentId);
  const targetPath =
    !explicitAgentId && !path.isAbsolute(cleaned) && !filePath.startsWith('file://')
      ? absCleaned
      : filePath;
  return await deps.attachments.readImageDataUrlAsync(targetPath, false, inferredAgentId);
}

export async function readAttachmentText({ deps, method, args, auth }: FileCall): Promise<unknown> {
  const agentId = str(args, 'agentId', method, { min: 1 });
  deps.auth.assertAgentAccess(auth, agentId);
  const filePath = str(args, 'path', method, { min: 1 });
  const maxBytes = optNum(args, 'maxBytes', method) ?? 256 * 1024;
  return await deps.attachments.readTextAsync(agentId, filePath, maxBytes);
}

export function listLibraryPins({ deps, method, args, auth }: FileCall): unknown {
  const agentId = optStr(args, 'agentId', method) ?? str(args, 'id', method, { min: 1 });
  deps.auth.assertAgentAccess(auth, agentId);
  return { ok: true, pins: deps.db.listLibraryPins(agentId) };
}

export function setLibraryPin({ deps, method, args, auth }: FileCall): unknown {
  const agentId = optStr(args, 'agentId', method) ?? str(args, 'id', method, { min: 1 });
  deps.auth.assertAgentAccess(auth, agentId);
  const targetKind = str(args, 'targetKind', method, { min: 1 });
  if (!['file', 'doc', 'canvas', 'message', 'link'].includes(targetKind)) {
    throw badRequest(`${method}: invalid targetKind`);
  }
  const targetId = str(args, 'targetId', method, { min: 1 });
  const pinned = optBool(args, 'pinned', method) ?? true;
  const result = deps.db.setLibraryPin({
    agentId,
    userId: auth.user.id,
    targetKind: targetKind as 'file' | 'doc' | 'canvas' | 'message' | 'link',
    targetId,
    pinned,
    title: optStr(args, 'title', method),
    subtitle: optStr(args, 'subtitle', method),
    metadata: args.metadata && typeof args.metadata === 'object' && !Array.isArray(args.metadata)
      ? (args.metadata as Record<string, unknown>)
      : undefined,
  });
  return { ok: true, ...result };
}

export function getDocumentPayload({ deps, method, args, auth }: FileCall): unknown {
  const docId = optStr(args, 'docId', method) ?? str(args, 'id', method, { min: 1 });
  const doc = deps.db.getLibraryDoc(docId);
  if (!doc) throw notFound(`document not found: ${docId}`);
  deps.auth.assertAgentAccess(auth, doc.agentId);
  return { ok: true, doc };
}
