import { createHmac, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { badRequest, forbidden, HttpError, notFound, sendJson } from '../../util/http.js';
import { computeFileEtag, resolveScaledImageThumbnail, serveRangeFile } from '../attachments.js';
import type { RequestContext } from './context.js';
import { BoundedStaticFileCache, matchesIfNoneMatch } from './static-assets.js';

const MAX_AVATAR_CACHE_ENTRIES = 256;
const MAX_AVATAR_CACHE_TOTAL_BYTES = 16 * 1024 * 1024;
const MAX_AVATAR_CACHE_FILE_BYTES = 2 * 1024 * 1024;
const avatarFileCache = new BoundedStaticFileCache(
  MAX_AVATAR_CACHE_ENTRIES,
  MAX_AVATAR_CACHE_TOTAL_BYTES,
  MAX_AVATAR_CACHE_FILE_BYTES,
);

async function statFile(absPath: string): Promise<fs.Stats | null> {
  try {
    const st = await fs.promises.stat(absPath);
    return st.isFile() ? st : null;
  } catch {
    return null;
  }
}

async function lstatAvatarFile(absPath: string): Promise<fs.Stats | null> {
  try {
    const st = await fs.promises.lstat(absPath);
    return st.isFile() ? st : null;
  } catch {
    return null;
  }
}

export type AvatarMimeType = 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif';

export function detectAvatarMimeType(buf: Buffer): AvatarMimeType | null {
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return 'image/png';
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'image/jpeg';
  }
  if (buf.length >= 6) {
    const head6 = buf.subarray(0, 6).toString('ascii');
    if (head6 === 'GIF87a' || head6 === 'GIF89a') return 'image/gif';
  }
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }
  return null;
}

async function readAvatarNoFollow(absPath: string, expectedStat: fs.Stats): Promise<Buffer | null> {
  let handle: fs.promises.FileHandle;
  try {
    handle = await fs.promises.open(absPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ELOOP' || code === 'ENOTDIR') {
      return null;
    }
    throw err;
  }
  try {
    const fst = await handle.stat();
    if (!fst.isFile() || fst.dev !== expectedStat.dev || fst.ino !== expectedStat.ino) {
      return null;
    }
    return await handle.readFile();
  } finally {
    await handle.close().catch(() => {});
  }
}

export async function resolveContainedAvatar(
  agentsDir: string,
  avatarPath: string,
): Promise<{ resolvedPath: string; stat: fs.Stats } | null> {
  const resolvedRootBase = path.resolve(agentsDir);
  const resolvedRoot = resolvedRootBase.endsWith(path.sep) ? resolvedRootBase : resolvedRootBase + path.sep;
  const resolvedPath = path.resolve(avatarPath);
  if (!resolvedPath.startsWith(resolvedRoot)) {
    return null;
  }
  const st = await lstatAvatarFile(resolvedPath);
  if (!st) {
    return null;
  }
  try {
    const [realRoot, realPath] = await Promise.all([
      fs.promises.realpath(agentsDir),
      fs.promises.realpath(resolvedPath),
    ]);
    const realRootPrefix = realRoot.endsWith(path.sep) ? realRoot : realRoot + path.sep;
    if (!realPath.startsWith(realRootPrefix)) {
      return null;
    }
  } catch {
    return null;
  }
  return { resolvedPath, stat: st };
}

export async function readContainedAvatarNoFollow(
  agentsDir: string,
  avatarPath: string,
): Promise<{ buf: Buffer; mime: AvatarMimeType } | null> {
  const verified = await resolveContainedAvatar(agentsDir, avatarPath);
  if (!verified) return null;
  const buf = await readAvatarNoFollow(verified.resolvedPath, verified.stat);
  if (!buf) return null;
  return { buf, mime: detectAvatarMimeType(buf) ?? 'image/png' };
}

export async function serveAvatar(ctx: RequestContext, encodedId: string): Promise<void> {
  const { req, res, url, method, services } = ctx;
  try {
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
        const devAuth = await services.auth.authenticateDeviceRequestAsync(req);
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
    const verified = await resolveContainedAvatar(services.db.agentsDir, rec.avatarPath);
    if (!verified) {
      avatarFileCache.delete(path.resolve(rec.avatarPath));
      throw notFound('avatar not found');
    }
    const { resolvedPath, stat: st } = verified;
    const etag = `"av-${rec.avatarVersion}"`;
    if (matchesIfNoneMatch(req.headers['if-none-match'], etag)) {
      if (!res.headersSent && !res.writableEnded) {
        res.writeHead(304, {
          'Cache-Control': 'private, max-age=3600',
          ETag: etag,
        });
        res.end();
      }
      return;
    }

    const cached = avatarFileCache.get(resolvedPath, st.mtimeMs, st.size);
    let buf: Buffer;
    if (cached?.buf && cached.etag === etag) {
      buf = cached.buf;
    } else {
      const readBuf = await readAvatarNoFollow(resolvedPath, st);
      if (!readBuf) {
        avatarFileCache.delete(resolvedPath);
        throw notFound('avatar not found');
      }
      buf = readBuf;
      avatarFileCache.set(resolvedPath, st.mtimeMs, st.size, etag, buf);
    }

    if (res.headersSent || res.writableEnded || res.destroyed) return;
    const contentType = detectAvatarMimeType(buf) ?? 'image/png';
    res.writeHead(200, {
      'Content-Type': contentType,
      'Content-Length': buf.length,
      'Cache-Control': 'private, max-age=3600',
      ETag: etag,
    });
    res.end(method === 'HEAD' ? undefined : buf);
  } catch (err) {
    if (res.headersSent || res.writableEnded || res.destroyed) return;
    if (err instanceof HttpError) {
      sendJson(res, err.status, err.body ?? { error: err.message }, err.headers);
    } else {
      const msg = err instanceof Error ? err.message : String(err);
      sendJson(res, 500, { error: msg });
    }
  }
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
  const file = await services.attachments.resolveAttachmentFileAsync(agentId, rawPath);
  const download = url.searchParams.get('download') === '1' || url.searchParams.get('disposition') === 'attachment';
  let servePath = file.absPath;
  let serveSize = file.size;
  let serveType = file.contentType;
  let serveEtag = computeFileEtag(file.absPath, file.size, file.mtimeMs);
  const maxW = Number(url.searchParams.get('w'));
  const qVal = Number(url.searchParams.get('q'));
  if (!download && Number.isFinite(maxW) && maxW >= 128 && file.contentType.startsWith('image/')) {
    const thumb = await resolveScaledImageThumbnail({
      absPath: file.absPath,
      size: file.size,
      mtimeMs: file.mtimeMs,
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
    allowCrossSite: true,
  });
}

export function verifyMemoStreamTicket(
  db: RequestContext['services']['db'],
  agentId: string,
  entryId: string,
  expStr: string,
  ticket: string,
): boolean {
  const exp = Number(expStr);
  if (!agentId || !entryId || !ticket || !Number.isFinite(exp) || exp <= Date.now()) {
    return false;
  }
  const secret = db.getJsonScope<{ key?: string }>('audio_ticket_secret', {}).key ?? '';
  const expected = secret
    ? createHmac('sha256', secret).update(`memo|${agentId}|${entryId}|${expStr}`).digest('hex')
    : '';
  const gotBuf = Buffer.from(ticket, 'utf8');
  const expBuf = Buffer.from(expected, 'utf8');
  return Boolean(expected) && gotBuf.length === expBuf.length && timingSafeEqual(gotBuf, expBuf);
}

export async function serveVoiceMemoStream(
  req: RequestContext['req'],
  res: RequestContext['res'],
  deps: {
    agentId: string;
    entryId: string;
    kernel: RequestContext['services']['kernel'];
    db: RequestContext['services']['db'];
    attachments: RequestContext['services']['attachments'];
  },
): Promise<void> {
  if (!deps.agentId || !deps.entryId) {
    throw badRequest('agentId and entryId are required');
  }
  const liveBuf = deps.kernel.tools.getLiveVoiceMemoStream(deps.agentId, deps.entryId);
  if (liveBuf) {
    const { pipeLiveAudioBufferToResponse } = await import('../voice/live-audio-stream.js');
    await pipeLiveAudioBufferToResponse(req, res, liveBuf, {
      cacheControl: 'private, max-age=86400, immutable',
      fileName: `${deps.entryId}.mp3`,
    });
    return;
  }

  const entry = deps.db.getTranscriptEntry(deps.agentId, deps.entryId) as Record<string, unknown> | null;
  const msgObj =
    entry?.message && typeof entry.message === 'object' && !Array.isArray(entry.message)
      ? (entry.message as Record<string, unknown>)
      : null;
  const rawAtts = Array.isArray(msgObj?.attachments) ? (msgObj.attachments as Record<string, unknown>[]) : [];
  const audioAtt = rawAtts.find((a) => a && typeof a === 'object' && a.kind === 'audio') ?? rawAtts[0];
  const rawPath = typeof audioAtt?.path === 'string' ? audioAtt.path.trim() : '';
  if (!rawPath) {
    throw notFound('voice memo audio not available');
  }
  const file = await deps.attachments.resolveAttachmentFileAsync(deps.agentId, rawPath);
  serveRangeFile(req, res, {
    absPath: file.absPath,
    size: file.size,
    contentType: file.contentType,
    name: file.name,
    disposition: 'inline',
    cacheControl: 'private, max-age=86400, immutable',
    etag: computeFileEtag(file.absPath, file.size, file.mtimeMs),
  });
}

export async function serveStreamTicket(
  req: RequestContext['req'],
  res: RequestContext['res'],
  voice: RequestContext['services']['voice'],
  ticket: string,
): Promise<void> {
  if (req.headers['sec-fetch-site'] === 'cross-site') {
    throw forbidden('cross-site media access forbidden');
  }
  const entry = voice.getStreamTicket(ticket);
  if (!entry) {
    throw forbidden('invalid or expired audio stream ticket');
  }
  if (entry.kind === 'file') {
    if (entry.readyPromise) {
      await entry.readyPromise.catch(() => {});
    }
    const st = await statFile(entry.absPath);
    if (!st) {
      throw notFound('cached audio file not found');
    }
    serveRangeFile(req, res, {
      absPath: entry.absPath,
      size: st.size,
      contentType: entry.contentType,
      name: entry.fileName,
      disposition: 'inline',
      cacheControl: 'private, max-age=300',
      etag: computeFileEtag(entry.absPath, st.size, st.mtimeMs),
    });
    return;
  }
  const { pipeLiveAudioBufferToResponse } = await import('../voice/live-audio-stream.js');
  await pipeLiveAudioBufferToResponse(req, res, entry.buffer, {
    cacheControl: 'private, max-age=300',
  });
}
