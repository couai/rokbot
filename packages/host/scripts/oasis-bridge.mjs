#!/usr/bin/env node
/**
 * Standalone Oasis (`@oasiswww/browser`) Companion HTTP Bridge v2.0 for RokBot.
 *
 * Runs on Linux (x64/arm64), Apple Silicon macOS (arm64), or Windows (x64/arm64) hosts where `@oasiswww/browser` ships native binaries,
 * exposing zero-screenshot SDL spatial automation, persistent profiles, fastMode resource filtering,
 * file uploads/downloads, waits, human-in-the-loop show/hide, vector PDF publishing, and PNG rendering
 * to Linux Docker `rokbot-host` over HTTP (e.g. `http://host.docker.internal:5055`).
 */
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const PORT = Number(process.env.ROKBOT_OASIS_PORT || 5055);
const HOST = process.env.ROKBOT_OASIS_HOST || '0.0.0.0';
const TOKEN = (process.env.ROKBOT_OASIS_TOKEN || '').trim();
const IDLE_TTL_MS = Math.max(60_000, Number(process.env.ROKBOT_OASIS_IDLE_TTL_MS || 10 * 60_000));
const DEFAULT_BASE_DIR = path.join(os.homedir(), '.rokbot-oasis');
const PROFILES_DIR = path.resolve(process.env.ROKBOT_OASIS_PROFILES_DIR || path.join(DEFAULT_BASE_DIR, 'profiles'));
const DOWNLOADS_DIR = path.resolve(process.env.ROKBOT_OASIS_DOWNLOADS_DIR || path.join(DEFAULT_BASE_DIR, 'downloads'));
const ALLOW_PROXY_FAKEIP = process.env.ROKBOT_OASIS_ALLOW_PROXY_FAKEIP === '1';

const BLOCKED_TRACKER_HOSTS = [
  'google-analytics.com',
  'googletagmanager.com',
  'doubleclick.net',
  'clarity.ms',
  'hotjar.com',
  'segment.io',
  'segment.com',
  'mixpanel.com',
  'amplitude.com',
  'facebook.net',
];

fs.mkdirSync(PROFILES_DIR, { recursive: true });
fs.mkdirSync(DOWNLOADS_DIR, { recursive: true });

let oasisModPromise = null;
async function loadOasis() {
  if (!oasisModPromise) {
    const customPath = process.env.ROKBOT_OASIS_MODULE_PATH?.trim();
    if (customPath) {
      const target = customPath.startsWith('file:') ? customPath : pathToFileURL(path.resolve(customPath)).href;
      oasisModPromise = import(target);
    } else {
      oasisModPromise = import('@oasiswww/browser');
    }
  }
  return oasisModPromise;
}

const sessions = new Map();

function cleanupIdle() {
  const now = Date.now();
  for (const [id, rec] of sessions.entries()) {
    if (now - rec.lastUsedAt > IDLE_TTL_MS) {
      sessions.delete(id);
      void rec.session.close().catch(() => {});
    }
  }
}
const sweepTimer = setInterval(cleanupIdle, 60_000);
sweepTimer.unref?.();

function isBlockedPrivateIp(ip) {
  const s = String(ip || '').toLowerCase();
  if (!s) return false;
  if (s === '::1' || s.startsWith('fc') || s.startsWith('fd') || s.startsWith('fe80:')) return true;
  if (s.startsWith('127.') || s.startsWith('10.') || s.startsWith('192.168.') || s.startsWith('169.254.') || s.startsWith('0.')) return true;
  const m172 = /^172\.(\d+)\./.exec(s);
  if (m172 && Number(m172[1]) >= 16 && Number(m172[1]) <= 31) return true;
  // Allow 198.18.0.0/15 (Clash/Surge Fake-IP benchmark range) only when explicitly opted in.
  if (!ALLOW_PROXY_FAKEIP && /^198\.(18|19)\./.test(s)) return true;
  return false;
}

function isTrackerUrl(rawUrl) {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    return BLOCKED_TRACKER_HOSTS.some((d) => host === d || host.endsWith(`.${d}`));
  } catch {
    return false;
  }
}

function buildRequestPolicy(fastMode) {
  if (!ALLOW_PROXY_FAKEIP && !fastMode) return null;
  return (req) => {
    const addrs = Array.isArray(req.resolvedAddresses) ? req.resolvedAddresses : [];
    if (addrs.some((ip) => isBlockedPrivateIp(ip))) {
      return { action: 'deny', reason: 'Private/loopback/metadata IP denied by RokBot Oasis SSRF guard' };
    }
    if (fastMode) {
      if (req.resourceType === 'image' || req.resourceType === 'font') {
        return { action: 'deny', reason: `Blocked ${req.resourceType} by fastMode` };
      }
      if (req.url && isTrackerUrl(req.url)) {
        return { action: 'deny', reason: 'Blocked tracker host by fastMode' };
      }
    }
    return 'allow';
  };
}

function sanitizeProfileName(raw) {
  if (!raw) return null;
  const clean = String(raw).trim();
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(clean)) {
    throw new Error(`Invalid profile name "${clean}" (allowed: [a-zA-Z0-9_-]{1,64})`);
  }
  return clean;
}

function validateUploadFiles(files) {
  if (!Array.isArray(files) || files.length === 0) {
    throw new Error('files must be a non-empty array of file paths');
  }
  const allowedRoots = [DOWNLOADS_DIR, path.resolve(os.tmpdir()), path.resolve('/tmp'), path.resolve('/private/tmp')];
  return files.map((f) => {
    const resolved = path.resolve(String(f));
    const inAllowed = allowedRoots.some((root) => resolved === root || resolved.startsWith(`${root}${path.sep}`));
    if (!inAllowed) {
      throw new Error(`Upload path outside allowed roots (${DOWNLOADS_DIR}, ${os.tmpdir()}): ${resolved}`);
    }
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
      throw new Error(`Upload file not found: ${resolved}`);
    }
    return resolved;
  });
}

async function getSession(sessionId, opts = {}) {
  const id = String(sessionId || 'default').slice(0, 128);
  const existing = sessions.get(id);
  const fastMode = Boolean(opts.fastMode);
  const profileName = sanitizeProfileName(opts.profile);

  if (existing) {
    existing.lastUsedAt = Date.now();
    if (typeof opts.fastMode === 'boolean' && existing.fastMode !== fastMode) {
      existing.fastMode = fastMode;
      existing.session.setRequestPolicy(buildRequestPolicy(fastMode));
    }
    if (opts.viewport && typeof existing.session.setViewport === 'function') {
      await existing.session.setViewport(opts.viewport);
    }
    return existing.session;
  }

  let profileOpts = { downloadsDir: DOWNLOADS_DIR };
  if (profileName) {
    const dir = path.join(PROFILES_DIR, profileName);
    fs.mkdirSync(dir, { recursive: true });
    profileOpts = {
      profileDir: dir,
      cookiesFile: path.join(dir, 'cookies.json'),
      downloadsDir: DOWNLOADS_DIR,
    };
  }

  const oasis = await loadOasis();
  const session = await oasis.launch({
    headless: true,
    executionMode: 'auto',
    callTimeoutMs: 30_000,
    allowPrivateNetwork: ALLOW_PROXY_FAKEIP,
    requestPolicy: buildRequestPolicy(fastMode),
    viewport: opts.viewport || { width: 1280, height: 800 },
    ...profileOpts,
  });
  sessions.set(id, { session, lastUsedAt: Date.now(), fastMode, profileName });
  return session;
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(body);
}

async function readJsonBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > 10 * 1024 * 1024) throw new Error('Request body exceeds 10MB');
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  return raw ? JSON.parse(raw) : {};
}

function isAuthorized(req) {
  if (!TOKEN) return true;
  const auth = String(req.headers.authorization || '').trim();
  return auth === `Bearer ${TOKEN}`;
}

function formatSketch(obs) {
  if (!obs) return '';
  if (typeof obs.sketch === 'string') return obs.sketch;
  if (typeof obs.text === 'string') return obs.text;
  return JSON.stringify(obs).slice(0, 12000);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
  if (url.pathname === '/health' && req.method === 'GET') {
    return sendJson(res, 200, {
      ok: true,
      engine: 'oasis',
      bridgeVersion: '2.0',
      platform: process.platform,
      arch: process.arch,
      profilesDir: PROFILES_DIR,
      downloadsDir: DOWNLOADS_DIR,
      allowProxyFakeIp: ALLOW_PROXY_FAKEIP,
      activeSessions: sessions.size,
    });
  }

  if (!isAuthorized(req)) {
    return sendJson(res, 401, { ok: false, error: 'Unauthorized' });
  }

  if (req.method !== 'POST') {
    return sendJson(res, 405, { ok: false, error: 'Method not allowed' });
  }

  let body;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    return sendJson(res, 400, { ok: false, error: String(err?.message || err) });
  }

  const sessionId = String(body.sessionId || 'default');

  try {
    if (url.pathname === '/v1/open') {
      const session = await getSession(sessionId, {
        viewport: body.viewport,
        profile: body.profile,
        fastMode: body.fastMode,
      });
      if (body.html) {
        await session.loadHtml(String(body.html), body.baseUrl ? { baseUrl: String(body.baseUrl) } : undefined);
      } else if (body.url) {
        await session.open(String(body.url));
      } else {
        throw new Error('url or html is required');
      }
      if (body.waitSelector) {
        await session.waitForSelector(String(body.waitSelector), { timeoutMs: Number(body.timeoutMs || 15_000) });
      }
      const obs = await session.observeSpatialScene({
        mode: body.mode || 'viewport',
        maxBytes: Number(body.maxBytes || 16000),
      });
      return sendJson(res, 200, {
        ok: true,
        engine: 'oasis',
        url: session.url,
        title: session.title,
        revision: session.revision,
        fastMode: Boolean(body.fastMode),
        profile: body.profile ? sanitizeProfileName(body.profile) : null,
        sketch: formatSketch(obs),
        nodeCount: Array.isArray(obs?.snapshot?.nodes)
          ? obs.snapshot.nodes.length
          : Array.isArray(obs?.nodes)
            ? obs.nodes.length
            : undefined,
      });
    }

    if (url.pathname === '/v1/observe') {
      const session = await getSession(sessionId, { profile: body.profile, fastMode: body.fastMode });
      if (body.query || body.kind) {
        const resFind = await session.findInScene({
          ...(body.query ? { query: String(body.query) } : {}),
          ...(body.kind ? { kind: String(body.kind) } : {}),
          maxResults: Number(body.maxResults || 25),
        });
        return sendJson(res, 200, { ok: true, engine: 'oasis', ...resFind });
      }
      if (body.sinceRevision) {
        const resDiff = await session.diffSpatialScene({
          sinceRevision: String(body.sinceRevision),
          mode: body.mode || 'viewport',
          maxBytes: Number(body.maxBytes || 16000),
        });
        return sendJson(res, 200, {
          ok: true,
          engine: 'oasis',
          url: session.url,
          title: session.title,
          revision: session.revision,
          ...resDiff,
        });
      }
      const obs = await session.observeSpatialScene({
        mode: body.mode || 'viewport',
        ...(body.handle ? { handle: String(body.handle) } : {}),
        maxBytes: Number(body.maxBytes || 16000),
      });
      return sendJson(res, 200, {
        ok: true,
        engine: 'oasis',
        url: session.url,
        title: session.title,
        revision: session.revision,
        sketch: formatSketch(obs),
        nodeCount: Array.isArray(obs?.snapshot?.nodes)
          ? obs.snapshot.nodes.length
          : Array.isArray(obs?.nodes)
            ? obs.nodes.length
            : undefined,
      });
    }

    if (url.pathname === '/v1/act') {
      const session = await getSession(sessionId, { profile: body.profile, fastMode: body.fastMode });
      const action = String(body.action || '').trim();
      const rev = body.revision ? String(body.revision) : undefined;
      let result;
      if (action === 'click') {
        result = await session.clickHandle({ handle: String(body.handle), ...(rev ? { revision: rev } : {}) });
      } else if (action === 'type') {
        result = await session.typeIntoHandle({
          handle: String(body.handle),
          text: String(body.text ?? ''),
          clear: body.clear !== false,
          submit: Boolean(body.submit),
          ...(rev ? { revision: rev } : {}),
        });
      } else if (action === 'fillForm') {
        result = await session.fillForm({
          fields: Array.isArray(body.fields) ? body.fields : [],
          submit: Boolean(body.submit),
          ...(rev ? { revision: rev } : {}),
        });
      } else if (action === 'upload') {
        const files = validateUploadFiles(body.files);
        result = await session.setInputFiles({
          handle: String(body.handle),
          files,
          ...(rev ? { revision: rev } : {}),
        });
      } else if (action === 'downloads') {
        const downloads = await session.listDownloads({ waitForPending: body.waitForPending !== false });
        result = { ok: true, downloads };
      } else if (action === 'waitForSelector') {
        await session.waitForSelector(String(body.selector || ''), { timeoutMs: Number(body.timeoutMs || 15_000) });
        result = { ok: true, waited: 'selector', selector: String(body.selector || '') };
      } else if (action === 'waitForScript') {
        await session.waitForScript(String(body.expression || ''), { timeoutMs: Number(body.timeoutMs || 15_000) });
        result = { ok: true, waited: 'script' };
      } else if (action === 'show') {
        await session.show();
        result = { ok: true, visible: true };
      } else if (action === 'hide') {
        await session.hide();
        result = { ok: true, visible: false };
      } else if (action === 'press') {
        result = await session.pressKey({
          key: String(body.key || 'Enter'),
          ...(body.handle ? { handle: String(body.handle) } : {}),
          ...(rev ? { revision: rev } : {}),
        });
      } else if (action === 'scroll') {
        result = await session.scroll({
          ...(typeof body.deltaY === 'number' ? { deltaY: body.deltaY } : { deltaY: 600 }),
          ...(typeof body.deltaX === 'number' ? { deltaX: body.deltaX } : {}),
        });
      } else if (action === 'back') {
        await session.back();
        result = { ok: true, url: session.url, title: session.title, revision: session.revision };
      } else if (action === 'forward') {
        await session.forward();
        result = { ok: true, url: session.url, title: session.title, revision: session.revision };
      } else if (action === 'reload') {
        await session.reload();
        result = { ok: true, url: session.url, title: session.title, revision: session.revision };
      } else if (action === 'eval') {
        const value = await session.evaluate(String(body.expression || ''));
        result = { ok: true, value, url: session.url, revision: session.revision };
      } else {
        throw new Error(`Unsupported Oasis action: ${action}`);
      }
      return sendJson(res, 200, {
        engine: 'oasis',
        url: session.url,
        title: session.title,
        revision: session.revision,
        ...(result && typeof result === 'object' ? result : { ok: true, result }),
      });
    }

    if (url.pathname === '/v1/print') {
      const session = await getSession(sessionId, {
        viewport: body.viewport,
        profile: body.profile,
        fastMode: body.fastMode,
      });
      if (body.html) {
        await session.loadHtml(String(body.html), body.baseUrl ? { baseUrl: String(body.baseUrl) } : undefined);
      } else if (body.url) {
        await session.open(String(body.url));
      }
      const pdfBytes = await session.renderPdf({
        format: body.format || 'A4',
        landscape: Boolean(body.landscape),
        ...(body.margins && typeof body.margins === 'object' ? { margins: body.margins } : {}),
        layoutMode: body.layoutMode || 'paged',
        shrinkToFit: body.shrinkToFit !== false,
        ...(body.title ? { title: String(body.title) } : {}),
      });
      const buf = Buffer.from(pdfBytes);
      return sendJson(res, 200, {
        ok: true,
        engine: 'oasis',
        pdfBase64: buf.toString('base64'),
        byteLength: buf.length,
        url: session.url,
        title: session.title,
      });
    }

    if (url.pathname === '/v1/screenshot') {
      const session = await getSession(sessionId, {
        viewport: body.viewport,
        profile: body.profile,
        fastMode: body.fastMode,
      });
      if (body.html) {
        await session.loadHtml(String(body.html), body.baseUrl ? { baseUrl: String(body.baseUrl) } : undefined);
      } else if (body.url) {
        await session.open(String(body.url));
      }
      const pngBytes = await session.renderPng({
        ...(body.handle ? { handle: String(body.handle) } : {}),
        ...(body.revision ? { revision: String(body.revision) } : {}),
        ...(typeof body.padding === 'number' ? { padding: body.padding } : {}),
        ...(typeof body.scale === 'number' ? { scale: body.scale } : {}),
        fullDocument: Boolean(body.fullDocument),
      });
      const buf = Buffer.from(pngBytes);
      return sendJson(res, 200, {
        ok: true,
        engine: 'oasis',
        pngBase64: buf.toString('base64'),
        byteLength: buf.length,
        url: session.url,
        title: session.title,
      });
    }

    if (url.pathname === '/v1/close') {
      const rec = sessions.get(sessionId);
      sessions.delete(sessionId);
      if (rec) await rec.session.close().catch(() => {});
      return sendJson(res, 200, { ok: true, closed: Boolean(rec) });
    }

    return sendJson(res, 404, { ok: false, error: `Unknown endpoint: ${url.pathname}` });
  } catch (err) {
    return sendJson(res, 500, { ok: false, error: String(err?.message || err) });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`[rokbot-oasis-bridge v2.0] listening on http://${HOST}:${PORT} (auth=${TOKEN ? 'on' : 'off'}, fakeIp=${ALLOW_PROXY_FAKEIP ? 'on' : 'off'}, profiles=${PROFILES_DIR}, downloads=${DOWNLOADS_DIR})`);
});

const shutdown = async () => {
  clearInterval(sweepTimer);
  for (const [, rec] of sessions.entries()) {
    await rec.session.close().catch(() => {});
  }
  sessions.clear();
  server.close(() => process.exit(0));
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
