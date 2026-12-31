import type { AuthContext } from '../../auth/service.js';
import { badRequest, notFound, sendJson } from '../../util/http.js';
import { renderCanvasShellHtml, renderSandboxedCanvasFrame } from '../canvas-compiler.js';
import type { RequestContext } from './context.js';

interface CanvasView {
  id: string;
  title: string;
  source: string;
  version: number;
  isFrame: boolean;
  framePath: string;
}

function serveCanvas(ctx: RequestContext, view: CanvasView): void {
  const { res, url } = ctx;
  const { id, title, source, version, isFrame, framePath } = view;
  const theme = url.searchParams.get('theme') === 'dark' ? 'dark' : 'light';
  if (!isFrame) {
    const shell = renderCanvasShellHtml({
      title,
      frameSrc: `${framePath}?theme=${theme}`,
      theme,
      version,
    });
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(shell);
    return;
  }
  const { html, csp } = renderSandboxedCanvasFrame(source, title, theme, id);
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Security-Policy': csp,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(html);
}

export function handlePublicShares(ctx: RequestContext): boolean {
  const { services, res, url, method } = ctx;
  const { pathname } = url;
  const publicCanvasFrameMatch = /^\/canvas\/([A-Za-z0-9_-]{43})(\/frame)?$/.exec(pathname);
  if (publicCanvasFrameMatch && method === 'GET') {
    const token = publicCanvasFrameMatch[1]!;
    const isFrame = Boolean(publicCanvasFrameMatch[2]) || url.searchParams.get('shell') !== '1';
    const globalSettings = services.db.getJsonScope<Record<string, unknown>>('global', {});
    if (globalSettings.publicCanvasSharingEnabled === false) {
      throw notFound('canvas not found');
    }
    const row = services.db.db
      .prepare("SELECT * FROM canvases WHERE visibility = 'public' AND public_token = ?")
      .get(token) as Record<string, unknown> | undefined;
    let resolvedTitle = row ? String(row.title ?? 'Canvas') : '';
    let resolvedHtml = row ? String(row.html ?? '') : '';
    const resolvedVersion = row ? Number(row.version ?? 1) : 1;
    let resolvedId = row ? String(row.id ?? '') : '';
    if (!row) {
      const libPage = services.db.db
        .prepare('SELECT * FROM library_pages WHERE is_public = 1 AND public_token = ?')
        .get(token) as Record<string, unknown> | undefined;
      if (!libPage) throw notFound('canvas not found');
      resolvedId = String(libPage.id);
      resolvedTitle = String(libPage.title ?? 'Page');
      resolvedHtml = `<article style="padding:20px;max-width:760px;margin:0 auto;white-space:pre-wrap;line-height:1.6">${String(libPage.content ?? '').replace(/</g, '&lt;')}</article>`;
    }
    serveCanvas(ctx, {
      id: resolvedId,
      title: resolvedTitle,
      source: resolvedHtml,
      version: resolvedVersion,
      isFrame,
      framePath: `/canvas/${encodeURIComponent(token)}/frame`,
    });
    return true;
  }

  const publicTemplateMatch = /^\/templates\/([^/]+)$/.exec(pathname);
  if (publicTemplateMatch && method === 'GET') {
    let shareId: string;
    try {
      shareId = decodeURIComponent(publicTemplateMatch[1]!);
    } catch {
      throw badRequest('invalid template share id');
    }
    const row = services.db.db
      .prepare('SELECT id, share_id, name, title, description, payload_json, is_public, created_at_ms, updated_at_ms FROM bot_templates WHERE share_id = ? AND is_public = 1')
      .get(shareId) as Record<string, unknown> | undefined;
    if (!row) throw notFound('template not found');
    let payload: Record<string, unknown> = {};
    try {
      payload = JSON.parse(String(row.payload_json ?? '{}')) as Record<string, unknown>;
    } catch {
      payload = {};
    }
    sendJson(res, 200, {
      ok: true,
      template: {
        ...payload,
        id: String(row.id),
        shareId: String(row.share_id),
        name: String(row.name),
        title: String(row.title ?? ''),
        description: String(row.description ?? ''),
        public: true,
        createdAtMs: Number(row.created_at_ms),
        updatedAtMs: Number(row.updated_at_ms),
      },
    });
    return true;
  }
  return false;
}

export function handleDeviceCanvas(ctx: RequestContext, auth: AuthContext): boolean {
  const { services, url: { pathname }, method } = ctx;
  const canvasAppMatch = /^\/canvas\/app\/([^/]+)(\/frame)?$/.exec(pathname);
  if (canvasAppMatch && method === 'GET') {
    let canvasId: string;
    try {
      canvasId = decodeURIComponent(canvasAppMatch[1]!);
    } catch {
      throw badRequest('invalid canvas id');
    }
    const isFrame = Boolean(canvasAppMatch[2]);
    const row = services.db.db.prepare('SELECT * FROM canvases WHERE id = ?').get(canvasId) as Record<string, unknown> | undefined;
    let title = '';
    let htmlSrc = '';
    let version = 1;
    if (row) {
      services.auth.assertAgentAccess(auth, String(row.agent_id));
      title = String(row.title ?? 'Canvas');
      htmlSrc = String(row.html ?? '');
      version = Number(row.version ?? 1);
    } else {
      const libPage = services.db.db.prepare('SELECT * FROM library_pages WHERE id = ?').get(canvasId) as Record<string, unknown> | undefined;
      if (!libPage) throw notFound('canvas not found');
      services.auth.assertAgentAccess(auth, String(libPage.agent_id));
      title = String(libPage.title ?? 'Page');
      htmlSrc = `<article style="padding:20px;max-width:760px;margin:0 auto;white-space:pre-wrap;line-height:1.6">${String(libPage.content ?? '').replace(/</g, '&lt;')}</article>`;
    }
    serveCanvas(ctx, {
      id: canvasId,
      title,
      source: htmlSrc,
      version,
      isFrame,
      framePath: `/canvas/app/${encodeURIComponent(canvasId)}/frame`,
    });
    return true;
  }
  return false;
}
