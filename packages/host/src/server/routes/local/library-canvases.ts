import { createHmac } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { handlePluginRoutes } from '../../../plugins/routes.js';
import { HttpError, badRequest, forbidden, notFound, readBody, readJson, sendJson } from '../../../util/http.js';
import { newToken, uuid } from '../../../util/ids.js';
import {
  computeFileEtag,
  maxSizeForFilename,
  resolveScaledImageThumbnail,
  serveRangeFile,
  validateFilename,
} from '../../attachments.js';
import { compileCanvasTsx } from '../../canvas-compiler.js';
import { mapCanvasRow as mapCanvasRowWithOrigin, type LocalRouteContext } from './helpers.js';

export async function handleLocalLibraryCanvasesRoutes(ctx: LocalRouteContext): Promise<boolean> {
  const { req, res, url, pathname, method, auth, deps, origin } = ctx;

  /* ------------------------- 25-28. Library Files ------------------------- */
  if (pathname === '/local/files' && method === 'GET') {
    const agentId = url.searchParams.get('agentId') ?? '';
    deps.auth.assertAgentAccess(auth, agentId);
    const listing = deps.attachments.listLibraryFiles(agentId);
    const q = (url.searchParams.get('q') ?? '').trim().toLowerCase();
    const limitParam = Number(url.searchParams.get('limit') ?? 0);
    const cursor = Number(url.searchParams.get('cursor') ?? 0) || 0;
    const filtered = q ? listing.files.filter((f) => f.name.toLowerCase().includes(q) || f.contentType.toLowerCase().includes(q)) : listing.files;
    if (limitParam > 0) {
      const limit = Math.min(200, Math.max(1, limitParam));
      const slice = filtered.slice(cursor, cursor + limit);
      const nextCursor = cursor + slice.length < filtered.length ? String(cursor + slice.length) : null;
      sendJson(res, 200, { ...listing, files: slice, total: filtered.length, nextCursor });
      return true;
    }
    sendJson(res, 200, { ...listing, files: filtered, total: filtered.length });
    return true;
  }

  if (pathname === '/local/files' && method === 'POST') {
    const body = (await readJson(req, 28 * 1024 * 1024)) as Record<string, unknown>;
    const agentId = String(body.agentId ?? '');
    deps.auth.assertAgentAccess(auth, agentId);
    const fileName = String(body.fileName ?? '');
    const base64 = String(body.base64 ?? '');
    const contentType = typeof body.contentType === 'string' ? body.contentType : undefined;
    sendJson(res, 200, await deps.attachments.saveLibraryFileAsync(agentId, fileName, base64, contentType));
    return true;
  }

  if (pathname === '/local/files' && method === 'DELETE') {
    const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
    const agentId = String(body.agentId ?? '');
    deps.auth.assertAgentAccess(auth, agentId);
    const name = String(body.name ?? '');
    await deps.attachments.deleteLibraryFileAsync(agentId, name);
    sendJson(res, 200, { ok: true });
    return true;
  }

  if (pathname === '/local/files/content' && (method === 'GET' || method === 'HEAD')) {
    const agentId = url.searchParams.get('agentId') ?? '';
    const name = url.searchParams.get('name') ?? '';
    deps.auth.assertAgentAccess(auth, agentId);
    const file = await deps.attachments.resolveLibraryFileAsync(agentId, name);
    const inline = url.searchParams.get('inline') === '1' || url.searchParams.get('disposition') === 'inline';
    const etag = computeFileEtag(file.absPath, file.size, file.mtimeMs);
    serveRangeFile(req, res, {
      absPath: file.absPath,
      size: file.size,
      contentType: file.contentType,
      name: file.name,
      disposition: inline ? 'inline' : 'attachment',
      cacheControl: 'private, max-age=300',
      etag,
    });
    return true;
  }

  if (pathname === '/local/audio/ticket' && method === 'POST') {
    const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
    const agentId = String(body.agentId ?? '');
    const rawPath = String(body.path ?? '');
    deps.auth.assertAgentAccess(auth, agentId);
    await deps.attachments.resolveAttachmentFileAsync(agentId, rawPath);
    let secret = deps.db.getJsonScope<{ key?: string }>('audio_ticket_secret', {}).key;
    if (!secret) {
      secret = newToken();
      deps.db.setJsonScope('audio_ticket_secret', { key: secret });
    }
    const exp = String(Date.now() + 5 * 60 * 1000);
    const ticket = createHmac('sha256', secret).update(`${agentId}|${rawPath}|${exp}`).digest('hex');
    const streamUrl = `/local/attachments/stream?agentId=${encodeURIComponent(agentId)}&path=${encodeURIComponent(rawPath)}&exp=${exp}&ticket=${encodeURIComponent(ticket)}`;
    sendJson(res, 200, { ok: true, ticket, exp: Number(exp), streamUrl });
    return true;
  }

  if (pathname === '/local/attachments/stream' && (method === 'GET' || method === 'HEAD')) {
    const agentId = url.searchParams.get('agentId') ?? '';
    const rawPath = url.searchParams.get('path') ?? '';
    deps.auth.assertAgentAccess(auth, agentId);
    const file = await deps.attachments.resolveAttachmentFileAsync(agentId, rawPath);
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
        cacheDir: path.join(deps.attachments.dataDir, 'thumb-cache'),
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
    return true;
  }

  if (pathname === '/local/attachments/upload' && method === 'POST') {
    const agentId = (url.searchParams.get('agentId') ?? '').trim();
    const uploadId = (url.searchParams.get('uploadId') ?? '').trim();
    const filename = (url.searchParams.get('filename') ?? '').trim();
    const offsetRaw = url.searchParams.get('offset');
    const totalSizeRaw = url.searchParams.get('totalSize');
    if (!agentId) throw badRequest('missing agentId');
    deps.auth.assertAgentAccess(auth, agentId);
    if (!uploadId) throw badRequest('missing uploadId');
    if (!filename) throw badRequest('missing filename');
    const safeFilename = validateFilename(filename);
    const offset = offsetRaw === null ? 0 : Number(offsetRaw);
    const totalSize = totalSizeRaw === null ? Number.NaN : Number(totalSizeRaw);
    if (!Number.isSafeInteger(offset) || offset < 0) throw badRequest('invalid offset');
    if (!Number.isSafeInteger(totalSize) || totalSize < 0) throw badRequest('invalid totalSize');
    const maxAllowedBytes = maxSizeForFilename(safeFilename);
    if (totalSize > maxAllowedBytes) {
      throw new HttpError(413, `attachment exceeds size limit (${maxAllowedBytes} bytes)`);
    }
    if (offset > totalSize) throw badRequest('offset exceeds totalSize');
    const declaredLen = Number(req.headers['content-length'] ?? '0');
    if (Number.isFinite(declaredLen) && declaredLen > 0 && offset + declaredLen > totalSize) {
      throw badRequest('chunk exceeds totalSize');
    }
    const chunk = await readBody(req, 16 * 1024 * 1024);
    if (offset + chunk.length > totalSize) {
      throw badRequest('chunk exceeds totalSize');
    }
    const result = await deps.attachments.uploadChunkBufferAsync({
      agentId,
      userId: auth.user.id,
      uploadId,
      filename: safeFilename,
      offset,
      totalSize,
      chunk,
    });
    res.setHeader('X-RokBot-Upload-Idempotent', '1');
    sendJson(res, 200, result);
    return true;
  }

  /* ------------------------- 28b. Library Pins & Docs ------------------------- */
  if (pathname === '/local/library/pins' && method === 'GET') {
    const agentId = url.searchParams.get('agentId') ?? '';
    deps.auth.assertAgentAccess(auth, agentId);
    sendJson(res, 200, { ok: true, pins: deps.db.listLibraryPins(agentId) });
    return true;
  }

  if (pathname === '/local/library/pins' && (method === 'PUT' || method === 'POST')) {
    const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
    const agentId = String(body.agentId ?? '');
    deps.auth.assertAgentAccess(auth, agentId);
    const targetKind = String(body.targetKind ?? '');
    if (!['file', 'doc', 'canvas', 'message', 'link'].includes(targetKind)) {
      throw badRequest('targetKind must be one of: file, doc, canvas, message, link');
    }
    const targetId = String(body.targetId ?? '').trim();
    if (!targetId) throw badRequest('targetId is required');
    const pinned = body.pinned !== false;
    const result = deps.db.setLibraryPin({
      agentId,
      userId: auth.user.id,
      targetKind: targetKind as 'file' | 'doc' | 'canvas' | 'message' | 'link',
      targetId,
      pinned,
      title: typeof body.title === 'string' ? body.title : undefined,
      subtitle: typeof body.subtitle === 'string' ? body.subtitle : undefined,
      metadata: body.metadata && typeof body.metadata === 'object' && !Array.isArray(body.metadata)
        ? (body.metadata as Record<string, unknown>)
        : undefined,
    });
    sendJson(res, 200, { ok: true, ...result });
    return true;
  }

  const pinDelMatch = /^\/local\/library\/pins\/([^/]+)$/.exec(pathname);
  if (pinDelMatch && method === 'DELETE') {
    const pinId = decodeURIComponent(pinDelMatch[1]!);
    const existing = deps.db.db.prepare('SELECT agent_id FROM library_pins WHERE id = ?').get(pinId) as
      | { agent_id: string }
      | undefined;
    if (!existing) throw notFound('library pin not found');
    deps.auth.assertAgentAccess(auth, existing.agent_id);
    deps.db.deleteLibraryPin(pinId);
    sendJson(res, 200, { ok: true, id: pinId });
    return true;
  }

  if (pathname === '/local/docs' && method === 'GET') {
    const agentId = url.searchParams.get('agentId') ?? '';
    deps.auth.assertAgentAccess(auth, agentId);
    const allDocs = deps.db.listLibraryDocs(agentId);
    const q = (url.searchParams.get('q') ?? '').trim().toLowerCase();
    const limitParam = Number(url.searchParams.get('limit') ?? 0);
    const cursor = Number(url.searchParams.get('cursor') ?? 0) || 0;
    const filtered = q ? allDocs.filter((d) => d.title.toLowerCase().includes(q) || (d.content ?? '').toLowerCase().includes(q)) : allDocs;
    if (limitParam > 0) {
      const limit = Math.min(200, Math.max(1, limitParam));
      const slice = filtered.slice(cursor, cursor + limit);
      const nextCursor = cursor + slice.length < filtered.length ? String(cursor + slice.length) : null;
      sendJson(res, 200, { ok: true, docs: slice, total: filtered.length, nextCursor });
      return true;
    }
    sendJson(res, 200, { ok: true, docs: filtered, total: filtered.length });
    return true;
  }

  if (pathname === '/local/docs' && method === 'POST') {
    const body = (await readJson(req, 2 * 1024 * 1024)) as Record<string, unknown>;
    const agentId = String(body.agentId ?? '');
    deps.auth.assertAgentAccess(auth, agentId);
    const title = String(body.title ?? '').trim();
    if (!title || title.length > 200) throw badRequest('title must be 1..200 chars');
    const content = typeof body.content === 'string' ? body.content : '';
    const format = typeof body.format === 'string' && body.format.trim() ? body.format.trim() : 'markdown';
    const doc = deps.db.createLibraryDoc({ agentId, userId: auth.user.id, title, content, format });
    sendJson(res, 201, { ok: true, doc });
    return true;
  }

  const docMatch = /^\/local\/docs\/([^/]+)$/.exec(pathname);
  if (docMatch) {
    const docId = decodeURIComponent(docMatch[1]!);
    const existing = deps.db.getLibraryDoc(docId);
    if (!existing) throw notFound('doc not found');
    deps.auth.assertAgentAccess(auth, existing.agentId);
    if (method === 'GET') {
      sendJson(res, 200, { ok: true, doc: existing });
      return true;
    }
    if (method === 'PUT' || method === 'PATCH') {
      const body = (await readJson(req, 2 * 1024 * 1024)) as Record<string, unknown>;
      const title = typeof body.title === 'string' ? body.title.trim() : undefined;
      if (title !== undefined && (!title || title.length > 200)) throw badRequest('title must be 1..200 chars');
      const content = typeof body.content === 'string' ? body.content : undefined;
      const format = typeof body.format === 'string' && body.format.trim() ? body.format.trim() : undefined;
      const updated = deps.db.updateLibraryDoc(docId, { title, content, format })!;
      sendJson(res, 200, { ok: true, doc: updated });
      return true;
    }
    if (method === 'DELETE') {
      deps.db.deleteLibraryDoc(docId);
      sendJson(res, 200, { ok: true, id: docId });
      return true;
    }
  }

  /* ------------------------- 29-33. Canvases ------------------------- */
  const mapCanvasRow = (r: Record<string, unknown>) => mapCanvasRowWithOrigin(r, origin);

  if (pathname === '/local/canvases' && method === 'GET') {
    const agentId = url.searchParams.get('agentId') ?? '';
    if (agentId) deps.auth.assertAgentAccess(auth, agentId);
    const q = (url.searchParams.get('q') ?? '').trim().toLowerCase();
    const includeHtml =
      url.searchParams.get('includeHtml') === '1' ||
      url.searchParams.get('includeHtml') === 'true' ||
      url.searchParams.get('includeContent') === '1' ||
      url.searchParams.get('includeContent') === 'true';

    const whereParts: string[] = [agentId ? 'agent_id = ?' : 'user_id = ?'];
    const whereParams: unknown[] = [agentId || auth.user.id];
    if (q) {
      const escapedQ = q.replace(/[\\%_]/g, '\\$&');
      whereParts.push("LOWER(title) LIKE ? ESCAPE '\\'");
      whereParams.push(`%${escapedQ}%`);
    }
    const whereSql = whereParts.join(' AND ');
    const cols = includeHtml
      ? '*'
      : "id, agent_id, user_id, title, visibility, public_token, version, published_at_ms, (source_tsx IS NOT NULL AND source_tsx != '') AS has_source_tsx, created_at_ms, updated_at_ms";
    const mapRow = (r: Record<string, unknown>) => {
      const mapped = mapCanvasRow(r);
      if (!includeHtml && r.has_source_tsx !== undefined) {
        mapped.hasSourceTsx = Boolean(r.has_source_tsx);
      }
      return mapped;
    };

    const rawLimit = Number(url.searchParams.get('limit'));
    const maxAllowedLimit = includeHtml ? 50 : 200;
    const defaultLimit = includeHtml ? 50 : 100;
    const requestedLimit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.floor(rawLimit) : defaultLimit;
    const limit = Math.min(maxAllowedLimit, Math.max(1, requestedLimit));
    const cursor = Math.max(0, Math.floor(Number(url.searchParams.get('cursor') ?? 0) || 0));

    const totalRow = deps.db.db
      .prepare(`SELECT COUNT(*) AS cnt FROM canvases WHERE ${whereSql}`)
      .get(...whereParams) as { cnt: number } | undefined;
    const total = Number(totalRow?.cnt ?? 0);
    const rows = deps.db.db
      .prepare(`SELECT ${cols} FROM canvases WHERE ${whereSql} ORDER BY updated_at_ms DESC LIMIT ? OFFSET ?`)
      .all(...whereParams, limit, cursor) as Record<string, unknown>[];
    const slice = rows.map(mapRow);
    const truncated = cursor + slice.length < total;
    const nextCursor = truncated ? String(cursor + slice.length) : null;
    sendJson(res, 200, {
      canvases: slice,
      total,
      limit,
      nextCursor,
      truncated,
    });
    return true;
  }

  if (pathname === '/local/canvases' && method === 'POST') {
    const body = (await readJson(req, 4 * 1024 * 1024)) as Record<string, unknown>;
    const agentId = String(body.agentId ?? '');
    deps.auth.assertAgentAccess(auth, agentId);
    const title = String(body.title ?? '').trim() || 'Untitled Canvas';
    const sourceTsx = typeof body.sourceTsx === 'string' ? body.sourceTsx : typeof body.tsx === 'string' ? body.tsx : null;
    let html = typeof body.html === 'string' ? body.html : '';
    if (sourceTsx) {
      const compiled = await compileCanvasTsx(sourceTsx, title);
      html = compiled.html;
    }
    const vis = body.visibility === 'public' ? 'public' : 'private';
    const settings = deps.db.getHostSettings(auth.user.id) as Record<string, unknown>;
    if (vis === 'public' && settings.publicCanvasSharingEnabled === false) {
      throw forbidden('public canvas sharing disabled');
    }
    const id = `cnv-${uuid().slice(0, 12)}`;
    const now = Date.now();
    const token = vis === 'public' ? newToken() : null;
    const publishedAtMs = vis === 'public' ? now : null;
    deps.db.db
      .prepare(
        `INSERT INTO canvases (id, agent_id, user_id, title, html, source_tsx, version, published_at_ms, visibility, public_token, created_at_ms, updated_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)`,
      )
      .run(id, agentId, auth.user.id, title, html, sourceTsx, publishedAtMs, vis, token, now, now);
    const created = deps.db.db.prepare('SELECT * FROM canvases WHERE id = ?').get(id) as Record<string, unknown>;
    const ag = deps.db.getAgentRecord(agentId);
    deps.bus.publish(
      'task-progress',
      {
        agentId,
        snapshot: deps.db.getAgentProgressSnapshot(agentId),
        canvasUpdated: { id, title, version: 1, visibility: vis, updatedAtMs: now },
      },
      { ownerUserId: ag?.ownerUserId ?? auth.user.id, agentId },
    );
    sendJson(res, 201, { ok: true, canvas: mapCanvasRow(created) });
    return true;
  }

  const canvasAnnMatch = /^\/local\/canvases\/([^/]+)\/annotations(?:\/([^/]+))?$/.exec(pathname);
  if (canvasAnnMatch) {
    const canvasId = decodeURIComponent(canvasAnnMatch[1]!);
    const annId = canvasAnnMatch[2] ? decodeURIComponent(canvasAnnMatch[2]) : '';
    const row = deps.db.db.prepare('SELECT * FROM canvases WHERE id = ?').get(canvasId) as Record<string, unknown> | undefined;
    if (!row) throw notFound('canvas not found');
    const targetAgentId = String(row.agent_id);
    deps.auth.assertAgentAccess(auth, targetAgentId);

    if (!annId && method === 'GET') {
      sendJson(res, 200, { ok: true, annotations: deps.db.listCanvasAnnotations(canvasId) });
      return true;
    }
    if (!annId && method === 'POST') {
      const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
      const xPct = Number(body.xPct);
      const yPct = Number(body.yPct);
      if (!Number.isFinite(xPct) || xPct < 0 || xPct > 100 || !Number.isFinite(yPct) || yPct < 0 || yPct > 100) {
        throw badRequest('xPct and yPct must be numbers between 0 and 100');
      }
      const comment = typeof body.comment === 'string' ? body.comment.trim() : '';
      if (!comment || comment.length > 2000) {
        throw badRequest('comment must be 1 to 2000 characters');
      }
      const selector = typeof body.selector === 'string' ? body.selector.trim().slice(0, 240) : '';
      const annotation = deps.db.createCanvasAnnotation({
        canvasId,
        userId: auth.user.id,
        xPct,
        yPct,
        selector,
        comment,
      });
      const sendToBot = body.sendToBot === true;
      if (sendToBot) {
        const title = String(row.title ?? 'Canvas');
        const locPart = selector ? `selector "${selector}"` : `position (${xPct.toFixed(1)}%, ${yPct.toFixed(1)}%)`;
        const prompt = `[Canvas Feedback] Canvas "${title}" (${canvasId}) at ${locPart}:\n${comment}\n\nPlease update the canvas accordingly.`;
        deps.kernel.sendPrompt({
          agentId: targetAgentId,
          userId: auth.user.id,
          clientNonce: uuid(),
          prompt,
          recordHabit: false,
        });
      }
      sendJson(res, 201, { ok: true, annotation, sentToBot: sendToBot });
      return true;
    }
    if (annId && (method === 'PATCH' || method === 'PUT')) {
      const body = (await readJson(req, 16 * 1024)) as Record<string, unknown>;
      const status = body.status === 'resolved' ? 'resolved' : body.status === 'open' ? 'open' : null;
      if (!status) throw badRequest('status must be open or resolved');
      const updated = deps.db.updateCanvasAnnotationStatus(canvasId, annId, status);
      if (!updated) throw notFound('annotation not found');
      sendJson(res, 200, { ok: true, annotation: updated });
      return true;
    }
    if (annId && method === 'DELETE') {
      const deleted = deps.db.deleteCanvasAnnotation(canvasId, annId);
      if (!deleted) throw notFound('annotation not found');
      sendJson(res, 200, { ok: true, id: annId });
      return true;
    }
  }

  const canvasMatch = /^\/local\/canvases\/([^/]+)(\/visibility|\/link)?$/.exec(pathname);
  if (canvasMatch) {
    const canvasId = decodeURIComponent(canvasMatch[1]!);
    const sub = canvasMatch[2];
    const row = deps.db.db.prepare('SELECT * FROM canvases WHERE id = ?').get(canvasId) as Record<string, unknown> | undefined;
    if (!row) throw notFound('canvas not found');
    deps.auth.assertAgentAccess(auth, String(row.agent_id));
    const emitCanvasUpdate = (updatedRow: Record<string, unknown>) => {
      const targetAgentId = String(updatedRow.agent_id);
      const ag = deps.db.getAgentRecord(targetAgentId);
      deps.bus.publish(
        'task-progress',
        {
          agentId: targetAgentId,
          snapshot: deps.db.getAgentProgressSnapshot(targetAgentId),
          canvasUpdated: {
            id: String(updatedRow.id),
            title: String(updatedRow.title ?? 'Canvas'),
            version: Number(updatedRow.version ?? 1),
            visibility: String(updatedRow.visibility ?? 'private'),
            updatedAtMs: Number(updatedRow.updated_at_ms ?? Date.now()),
          },
        },
        { ownerUserId: ag?.ownerUserId ?? auth.user.id, agentId: targetAgentId },
      );
    };

    if (!sub && method === 'GET') {
      sendJson(res, 200, { canvas: mapCanvasRow(row) });
      return true;
    }
    if (!sub && (method === 'PUT' || method === 'PATCH')) {
      const body = (await readJson(req, 4 * 1024 * 1024)) as Record<string, unknown>;
      const nextTitle = typeof body.title === 'string' && body.title.trim() ? body.title.trim() : String(row.title);
      const nextSourceTsx =
        typeof body.sourceTsx === 'string'
          ? body.sourceTsx
          : typeof body.tsx === 'string'
            ? body.tsx
            : row.source_tsx
              ? String(row.source_tsx)
              : null;
      let nextHtml = typeof body.html === 'string' ? body.html : String(row.html);
      if (typeof body.sourceTsx === 'string' || typeof body.tsx === 'string') {
        const compiled = await compileCanvasTsx(nextSourceTsx ?? '', nextTitle);
        nextHtml = compiled.html;
      }
      deps.db.db
        .prepare('UPDATE canvases SET title = ?, html = ?, source_tsx = ?, version = COALESCE(version, 1) + 1, updated_at_ms = ? WHERE id = ?')
        .run(nextTitle, nextHtml, nextSourceTsx, Date.now(), canvasId);
      const updated = deps.db.db.prepare('SELECT * FROM canvases WHERE id = ?').get(canvasId) as Record<string, unknown>;
      emitCanvasUpdate(updated);
      sendJson(res, 200, { ok: true, canvas: mapCanvasRow(updated) });
      return true;
    }
    if (!sub && method === 'DELETE') {
      deps.db.db.prepare('DELETE FROM canvases WHERE id = ?').run(canvasId);
      sendJson(res, 200, { ok: true, canvasId });
      return true;
    }
    if (sub === '/visibility' && method === 'POST') {
      const body = (await readJson(req, 16 * 1024)) as Record<string, unknown>;
      const vis = String(body.visibility ?? 'private');
      if (vis !== 'private' && vis !== 'public') throw badRequest('invalid visibility');
      const settings = deps.db.getHostSettings(auth.user.id) as Record<string, unknown>;
      if (vis === 'public' && settings.publicCanvasSharingEnabled === false) {
        throw forbidden('public canvas sharing disabled');
      }
      const token = vis === 'public' ? (row.public_token ? String(row.public_token) : newToken()) : null;
      const pubAt = vis === 'public' ? (row.published_at_ms ? Number(row.published_at_ms) : Date.now()) : null;
      deps.db.db
        .prepare('UPDATE canvases SET visibility = ?, public_token = ?, published_at_ms = ?, updated_at_ms = ? WHERE id = ?')
        .run(vis, token, pubAt, Date.now(), canvasId);
      const updated = deps.db.db.prepare('SELECT * FROM canvases WHERE id = ?').get(canvasId) as Record<string, unknown>;
      emitCanvasUpdate(updated);
      sendJson(res, 200, { canvas: mapCanvasRow(updated) });
      return true;
    }
    if (sub === '/link' && method === 'POST') {
      const settings = deps.db.getHostSettings(auth.user.id) as Record<string, unknown>;
      if (settings.publicCanvasSharingEnabled === false) {
        throw forbidden('public canvas sharing disabled');
      }
      const now = Date.now();
      const token = newToken();
      deps.db.db
        .prepare("UPDATE canvases SET visibility = 'public', public_token = ?, published_at_ms = COALESCE(published_at_ms, ?), updated_at_ms = ? WHERE id = ?")
        .run(token, now, now, canvasId);
      const updated = deps.db.db.prepare('SELECT * FROM canvases WHERE id = ?').get(canvasId) as Record<string, unknown>;
      emitCanvasUpdate(updated);
      sendJson(res, 200, { canvas: mapCanvasRow(updated) });
      return true;
    }
  }

  /* ------------------------- 34-43. Plugins ------------------------- */
  if (
    pathname === '/local/plugins' ||
    pathname.startsWith('/local/plugins/') ||
    pathname.startsWith('/plugin-ui/')
  ) {
    const handled = await handlePluginRoutes(req, res, url, auth, {
      db: deps.db,
      bus: deps.bus,
      cuaRelay: deps.cuaRelay,
      auth: deps.auth,
      agyRuntime: deps.agyRuntime,
      workbenchRuntime: deps.workbenchRuntime,
    });
    if (handled) return true;
  }


  return false;
}
