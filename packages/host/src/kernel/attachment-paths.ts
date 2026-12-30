import { createHash } from 'node:crypto';
import path from 'node:path';

/** Compute the deterministic synced Box workspace path for a host attachment. */
export function computeBoxAttachmentPath(params: {
  ownerUserId?: string | null;
  conversationAgentId: string;
  fileName: string;
  hostAbsPath: string;
  usedBoxPaths?: Set<string>;
}): string {
  const rawBase = path.basename(params.fileName || path.basename(params.hostAbsPath));
  const sanitized = rawBase.replace(/[^A-Za-z0-9._-]/g, '_') || 'attachment.bin';
  const ownerSeg = (params.ownerUserId ?? 'shared').replace(/[^A-Za-z0-9._-]/g, '_');
  const agentSeg = params.conversationAgentId.replace(/[^A-Za-z0-9._-]/g, '_');
  const attDir = `/workspace/u_${ownerSeg}/a_${agentSeg}/attachments`;
  const plainBoxPath = `${attDir}/${sanitized}`;
  const needsTag = sanitized !== rawBase || Boolean(params.usedBoxPaths?.has(plainBoxPath));
  const safeBase = needsTag
    ? (() => {
        const ext = path.extname(sanitized);
        const stem = ext ? sanitized.slice(0, -ext.length) : sanitized;
        const tag = createHash('sha256').update(params.hostAbsPath).digest('hex').slice(0, 6);
        return `${stem || 'attachment'}_${tag}${ext}`;
      })()
    : sanitized;
  const boxPath = `${attDir}/${safeBase}`;
  params.usedBoxPaths?.add(boxPath);
  return boxPath;
}
