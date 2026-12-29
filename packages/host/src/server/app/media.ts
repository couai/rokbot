import { createHmac, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { badRequest, forbidden, notFound } from '../../util/http.js';
import { computeFileEtag, resolveScaledImageThumbnail, serveRangeFile } from '../attachments.js';
import type { RequestContext } from './context.js';
import { matchesIfNoneMatch } from './static-assets.js';

export function serveAvatar(ctx: RequestContext, encodedId: string): void {
  const { req, res, url, method, services } = ctx;
  let agentId: string;
  try {
    agentId = decodeURIComponent(encodedId);
  } catch {
    throw badRequest('invalid avatar id');
  }
  const rec = services.db.getAgentRecord(agentId);
  if (!rec || !rec.avatarPath) {
    throw notFound('avatar not found');
  }
  const sigParam = url.searchParams.get('sig');
  const verParam = url.searchParams.get('v') ?? String(rec.avatarVersion);
  let authorizedAvatar = services.db.verifyAvatarSig(agentId, verParam, sigParam);
  if (!authorizedAvatar) {
    try {
      const devAuth = services.auth.authenticateDeviceRequest(req);
      authorizedAvatar =
        rec.ownerUserId === devAuth.user.id || devAuth.user.role === 'admin';
    } catch {
      try {
        const admAuth = services.auth.authenticateAdminSession(req, false);
        authorizedAvatar = admAuth.user.role === 'admin';
      } catch {
        authorizedAvatar = false;
      }
    }
  }
  if (!authorizedAvatar) {
    throw notFound('avatar not found');
  }
  const resolvedRoot = path.resolve(services.db.agentsDir) + path.sep;
  const resolvedPath = path.resolve(rec.avatarPath);
  if (!resolvedPath.startsWith(resolvedRoot) || !fs.existsSync(resolvedPath) || !fs.statSync(resolvedPath).isFile()) {
    throw notFound('avatar not found');
  }
  const etag = `"av-${rec.avatarVersion}"`;
  if (matchesIfNoneMatch(req.headers['if-none-match'], etag)) {
    res.writeHead(304, {
      'Cache-Control': 'private, max-age=3600',
      ETag: etag,
    });
    res.end();
    return;
  }
  const buf = fs.readFileSync(resolvedPath);
  res.writeHead(200, {
    'Content-Type': 'image/png',
    'Content-Length': buf.length,
    'Cache-Control': 'private, max-age=3600',
    ETag: etag,
  });
  res.end(method === 'HEAD' ? undefined : buf);
}

export async function serveTicketedMedia(ctx: RequestContext, streamTicket: string): Promise<void> {
  const { req, res, url, services } = ctx;
  const agentId = url.searchParams.get('agentId') ?? '';
  const rawPath = url.searchParams.get('path') ?? '';
  const expStr = url.searchParams.get('exp') ?? '0';
  const exp = Number(expStr);
  if (!Number.isFinite(exp) || exp <= Date.now()) {
    throw forbidden('expired audio stream ticket');
  }
  const secret = services.db.getJsonScope<{ key?: string }>('audio_ticket_secret', {}).key ?? '';
  const expected = secret
    ? createHmac('sha256', secret).update(`${agentId}|${rawPath}|${expStr}`).digest('hex')
    : '';
  const gotBuf = Buffer.from(streamTicket, 'utf8');
  const expBuf = Buffer.from(expected, 'utf8');
  if (!expected || gotBuf.length !== expBuf.length || !timingSafeEqual(gotBuf, expBuf)) {
    throw forbidden('invalid audio stream ticket');
  }
  const file = services.attachments.resolveAttachmentFile(agentId, rawPath);
  const download = url.searchParams.get('download') === '1' || url.searchParams.get('disposition') === 'attachment';
  const st = fs.statSync(file.absPath);
  let servePath = file.absPath;
  let serveSize = file.size;
  let serveType = file.contentType;
  let serveEtag = computeFileEtag(file.absPath, file.size, st.mtimeMs);
  const maxW = Number(url.searchParams.get('w'));
  const qVal = Number(url.searchParams.get('q'));
  if (!download && Number.isFinite(maxW) && maxW >= 128 && file.contentType.startsWith('image/')) {
    const thumb = await resolveScaledImageThumbnail({
      absPath: file.absPath,
      size: file.size,
      mtimeMs: st.mtimeMs,
      contentType: file.contentType,
      maxWidth: maxW,
      quality: Number.isFinite(qVal) ? qVal : undefined,
      cacheDir: path.join(services.attachments.dataDir, 'thumb-cache'),
    });
    if (thumb) {
      servePath = thumb.absPath;
      serveSize = thumb.size;
      serveType = thumb.contentType;
      serveEtag = thumb.etag;
    }
  }
  serveRangeFile(req, res, {
    absPath: servePath,
    size: serveSize,
    contentType: serveType,
    name: file.name,
    disposition: download ? 'attachment' : 'inline',
    cacheControl: 'private, max-age=86400, immutable',
    etag: serveEtag,
  });
}
