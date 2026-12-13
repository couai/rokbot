// Local Mini-App publish & hosting store (AppPublishService/* + GET /apps/<slug>/*).
// Pure-JS gzip + POSIX tar extractor with strict confinement: rejects path traversal, leading
// slashes, symlinks/hardlinks/device entries, > 500 entries, or > 20 MB uncompressed payload.
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { extname, join, resolve, sep } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { check, HttpError } from './security.mjs';
import { readJson, writePrivate } from './storage.mjs';

const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,60}[a-z0-9])?$/;
const MAX_ARCHIVE_COMPRESSED = 10 * 1024 * 1024;
const MAX_ARCHIVE_UNCOMPRESSED = 20 * 1024 * 1024;
const MAX_ARCHIVE_ENTRIES = 500;

const MIME_BY_EXT = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};

function normalizeSlug(raw) {
  const s = String(raw ?? '').trim().toLowerCase();
  check(SLUG_RE.test(s), 400, 'Invalid app slug');
  return s;
}

function readTarString(buf, start, len) {
  const slice = buf.subarray(start, start + len);
  const zero = slice.indexOf(0);
  return slice.subarray(0, zero === -1 ? len : zero).toString('utf8');
}

function sanitizeTarPath(rawName, prefix) {
  const combined = prefix ? `${prefix}/${rawName}` : rawName;
  let cleaned = combined.replace(/^\.\//, '');
  if (!cleaned || cleaned === '.') return '';
  if (cleaned.startsWith('/') || cleaned.includes('\\') || cleaned.includes('\0')) {
    throw new HttpError(400, `Unsafe archive path: ${combined}`);
  }
  const parts = cleaned.split('/').filter(Boolean);
  if (parts.some(p => p === '.' || p === '..')) {
    throw new HttpError(400, `Path traversal rejected: ${combined}`);
  }
  return parts.join('/');
}

/**
 * Safely unpacks a gzipped tar buffer in memory, rejecting symlinks, hardlinks, device nodes,
 * absolute paths, path traversal (`..`), excessive file counts, and excessive uncompressed sizes.
 */
export function extractSafeTarGz(tarGzBuf) {
  check(Buffer.isBuffer(tarGzBuf) && tarGzBuf.length > 0 && tarGzBuf.length <= MAX_ARCHIVE_COMPRESSED, 400, 'Archive missing or too large');
  let tar;
  try {
    tar = gunzipSync(tarGzBuf, { maxOutputLength: MAX_ARCHIVE_UNCOMPRESSED + 512 * 1024 });
  } catch {
    throw new HttpError(400, 'Invalid gzip archive');
  }
  const files = new Map();
  let totalBytes = 0;
  let offset = 0;
  let paxPath = null;

  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    offset += 512;
    if (header.every(b => b === 0)) break;

    const rawName = readTarString(header, 0, 100);
    const sizeStr = readTarString(header, 124, 12).trim();
    const size = sizeStr ? Number.parseInt(sizeStr, 8) : 0;
    const typeFlag = header[156] === 0 ? '0' : String.fromCharCode(header[156]);
    const prefix = readTarString(header, 345, 155);
    check(Number.isInteger(size) && size >= 0 && offset + size <= tar.length, 400, 'Malformed tar entry size');

    const dataStart = offset;
    const dataEnd = offset + size;
    const blocks = Math.ceil(size / 512) * 512;
    offset += blocks;

    if (typeFlag === 'x' || typeFlag === 'g') {
      // Optional POSIX PAX header: look for explicit `path=...` override
      const paxText = tar.subarray(dataStart, dataEnd).toString('utf8');
      const m = /\d+ path=([^\n]+)\n/.exec(paxText);
      if (m && typeFlag === 'x') paxPath = m[1];
      continue;
    }

    const effectivePath = paxPath ? sanitizeTarPath(paxPath, '') : sanitizeTarPath(rawName, prefix);
    paxPath = null;

    if (typeFlag === '5') continue; // directory entry
    if (typeFlag === '1' || typeFlag === '2' || !['0', '7'].includes(typeFlag)) {
      throw new HttpError(400, `Unsupported or unsafe tar entry type: ${typeFlag}`);
    }
    if (!effectivePath) continue;

    check(files.size < MAX_ARCHIVE_ENTRIES, 400, 'Too many files in app archive');
    totalBytes += size;
    check(totalBytes <= MAX_ARCHIVE_UNCOMPRESSED, 413, 'Uncompressed app exceeds 20 MB');

    files.set(effectivePath, Buffer.from(tar.subarray(dataStart, dataEnd)));
  }

  check(files.size > 0, 400, 'App archive is empty');
  return files;
}

export class LocalAppsStore {
  constructor(dataDir) {
    this.root = join(dataDir, 'local-apps');
    this.indexFile = join(this.root, 'index.json');
    this.tail = Promise.resolve();
  }

  #enqueue(fn) {
    const p = this.tail.then(fn, fn);
    this.tail = p.catch(() => {});
    return p;
  }

  async #readState() {
    const data = await readJson(this.indexFile, { version: 1, apps: {}, publishes: {}, proposals: {} });
    return {
      version: 1,
      apps: data?.apps && typeof data.apps === 'object' ? data.apps : {},
      publishes: data?.publishes && typeof data.publishes === 'object' ? data.publishes : {},
      proposals: data?.proposals && typeof data.proposals === 'object' ? data.proposals : {},
    };
  }

  async #writeState(state) {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    await writePrivate(this.indexFile, JSON.stringify(state, null, 2) + '\n');
  }

  #appView(record, origin) {
    const base = typeof origin === 'string' ? origin.replace(/\/+$/, '') : '';
    const url = `${base}/apps/${encodeURIComponent(record.slug)}/`;
    return {
      slug: record.slug,
      apex: record.apex || 'rokbot.local',
      visibility: record.visibility || 'APP_VISIBILITY_PRIVATE',
      bcId: record.bcId || '',
      projectDir: record.projectDir || '',
      url,
      deploymentId: record.deploymentId || '',
      muteRedeployPrompts: Boolean(record.muteRedeployPrompts),
      requireConfirmationForUpdates: Boolean(record.requireConfirmationForUpdates),
      updatedAtMs: String(record.updatedAtMs || Date.now()),
      deployments: record.deploymentId
        ? [{ deploymentId: record.deploymentId, url, status: 'APP_DEPLOYMENT_STATUS_READY' }]
        : [],
    };
  }

  async publish({ userId = 'default', slug: rawSlug, archiveTarGzBase64, visibility = 'APP_VISIBILITY_PRIVATE', bcId = '', projectDir = '', commitSha = '', dirty = false, redeploy = false, apex = 'rokbot.local', origin = '' }) {
    const slug = rawSlug ? normalizeSlug(rawSlug) : `app-${randomBytes(4).toString('hex')}`;
    const normVis = ['APP_VISIBILITY_PUBLIC', 'APP_VISIBILITY_PRIVATE', 'APP_VISIBILITY_TEAM'].includes(visibility)
      ? visibility : 'APP_VISIBILITY_PRIVATE';

    return this.#enqueue(async () => {
      const state = await this.#readState();
      const existing = state.apps[slug];
      if (existing) check(existing.userId === userId, 403, 'App belongs to another user');

      const filesDir = join(this.root, 'files', slug);
      let fileCount = existing?.fileCount ?? 0;
      if (archiveTarGzBase64 && String(archiveTarGzBase64).length > 0) {
        const buf = Buffer.from(String(archiveTarGzBase64), 'base64');
        const files = extractSafeTarGz(buf);
        await rm(filesDir, { recursive: true, force: true });
        await mkdir(filesDir, { recursive: true, mode: 0o700 });
        for (const [relPath, bytes] of files.entries()) {
          const target = resolve(filesDir, relPath);
          check(target === filesDir || target.startsWith(filesDir + sep), 400, 'Unsafe target path');
          await mkdir(resolve(target, '..'), { recursive: true, mode: 0o700 });
          await writeFile(target, bytes, { mode: 0o600 });
        }
        fileCount = files.size;
      } else {
        check(redeploy && existing, 400, 'Missing app archive');
      }

      const publishId = `pub_${randomBytes(6).toString('hex')}`;
      const deploymentId = `dep_${randomBytes(6).toString('hex')}`;
      const now = Date.now();
      const record = {
        slug,
        userId,
        visibility: existing && !visibility ? existing.visibility : normVis,
        bcId: bcId || existing?.bcId || '',
        projectDir: projectDir || existing?.projectDir || '',
        commitSha: commitSha || existing?.commitSha || '',
        dirty: Boolean(dirty),
        apex: apex || existing?.apex || 'rokbot.local',
        deploymentId,
        fileCount,
        muteRedeployPrompts: existing?.muteRedeployPrompts ?? false,
        requireConfirmationForUpdates: existing?.requireConfirmationForUpdates ?? false,
        updatedAtMs: now,
      };
      state.apps[slug] = record;
      state.publishes[publishId] = {
        publishId,
        userId,
        slug,
        step: 'APP_PUBLISH_STEP_DONE',
        steps: ['APP_PUBLISH_STEP_DONE'],
        deploymentId,
        visibility: record.visibility,
        commitSha: record.commitSha,
        dirty: record.dirty,
        projectDir: record.projectDir,
        apex: record.apex,
        unpublished: false,
        updatedAtMs: now,
      };
      await this.#writeState(state);
      const url = this.#appView(record, origin).url;
      return {
        publishId,
        slug,
        step: 'APP_PUBLISH_STEP_DONE',
        url,
        apex: record.apex,
        provisioningDetail: '',
      };
    });
  }

  async list({ userId = 'default', bcId = '', origin = '' } = {}) {
    const state = await this.#readState();
    const apps = Object.values(state.apps)
      .filter(a => a && a.userId === userId && (!bcId || a.bcId === bcId))
      .sort((a, b) => (b.updatedAtMs || 0) - (a.updatedAtMs || 0))
      .map(a => this.#appView(a, origin));
    return { apps, repoScoped: false };
  }

  async getPublishStatus({ userId = 'default', publishId, origin = '' }) {
    const state = await this.#readState();
    const pub = state.publishes[String(publishId ?? '')];
    check(pub && pub.userId === userId, 404, 'Publish record not found');
    const app = state.apps[pub.slug];
    const baseUrl = app ? this.#appView(app, origin).url : `${origin}/apps/${encodeURIComponent(pub.slug)}/`;
    return { ...pub, url: baseUrl };
  }

  async updateApp({ userId = 'default', slug: rawSlug, newSlug, visibility, muteRedeployPrompts, requireConfirmationForUpdates, origin = '' }) {
    const slug = normalizeSlug(rawSlug);
    return this.#enqueue(async () => {
      const state = await this.#readState();
      const current = state.apps[slug];
      check(current && current.userId === userId, 404, 'App not found');
      let targetSlug = slug;
      if (newSlug && String(newSlug).trim() && String(newSlug).trim() !== slug) {
        targetSlug = normalizeSlug(newSlug);
        check(!state.apps[targetSlug], 409, 'Target slug already exists');
        delete state.apps[slug];
        current.slug = targetSlug;
      }
      if (visibility && ['APP_VISIBILITY_PUBLIC', 'APP_VISIBILITY_PRIVATE', 'APP_VISIBILITY_TEAM'].includes(visibility)) {
        current.visibility = visibility;
      }
      if (typeof muteRedeployPrompts === 'boolean') current.muteRedeployPrompts = muteRedeployPrompts;
      if (typeof requireConfirmationForUpdates === 'boolean') current.requireConfirmationForUpdates = requireConfirmationForUpdates;
      current.updatedAtMs = Date.now();
      state.apps[targetSlug] = current;
      await this.#writeState(state);
      return { app: this.#appView(current, origin) };
    });
  }

  async listProposals({ userId = 'default', bcId = '' }) {
    const state = await this.#readState();
    const proposals = Object.values(state.proposals)
      .filter(p => p && p.userId === userId && (!bcId || p.bcId === bcId));
    return { proposals };
  }

  async addProposal({ userId = 'default', bcId = '', suggestedSlug = 'my-app', projectDir = '', title = '' }) {
    const slug = normalizeSlug(suggestedSlug);
    return this.#enqueue(async () => {
      const state = await this.#readState();
      const proposalId = `prop_${randomBytes(5).toString('hex')}`;
      const proposal = { proposalId, userId, bcId, suggestedSlug: slug, projectDir, title, status: 'pending', createdAtMs: Date.now() };
      state.proposals[proposalId] = proposal;
      await this.#writeState(state);
      return { proposal };
    });
  }

  async confirmProposal({ userId = 'default', proposalId, slug: rawSlug, visibility = 'APP_VISIBILITY_PRIVATE', origin = '' }) {
    const state = await this.#readState();
    const prop = state.proposals[String(proposalId ?? '')];
    check(prop && prop.userId === userId, 404, 'Publish proposal not found');
    const slug = normalizeSlug(rawSlug || prop.suggestedSlug);
    let publish = null;
    if (state.apps[slug]?.userId === userId) {
      publish = await this.publish({ userId, slug, visibility, redeploy: true, origin });
    } else {
      const html = Buffer.from(`<!doctype html><meta charset="utf-8"><title>${slug}</title><h1>${slug}</h1><p>Published via RokBot</p>`);
      // Build a minimal tar buffer dynamically via publish helper or write directly
      await this.#enqueue(async () => {
        const nextState = await this.#readState();
        const filesDir = join(this.root, 'files', slug);
        await mkdir(filesDir, { recursive: true, mode: 0o700 });
        await writeFile(join(filesDir, 'index.html'), html, { mode: 0o600 });
        const publishId = `pub_${randomBytes(6).toString('hex')}`;
        const deploymentId = `dep_${randomBytes(6).toString('hex')}`;
        const now = Date.now();
        nextState.apps[slug] = {
          slug, userId, visibility, bcId: prop.bcId || '', projectDir: prop.projectDir || '',
          apex: 'rokbot.local', deploymentId, fileCount: 1, updatedAtMs: now,
        };
        nextState.publishes[publishId] = { publishId, userId, slug, step: 'APP_PUBLISH_STEP_DONE', steps: ['APP_PUBLISH_STEP_DONE'], deploymentId, visibility, updatedAtMs: now };
        nextState.proposals[proposalId] = { ...prop, status: 'confirmed' };
        await this.#writeState(nextState);
        publish = { publishId, slug, step: 'APP_PUBLISH_STEP_DONE', url: `${origin}/apps/${slug}/`, apex: 'rokbot.local', provisioningDetail: '' };
      });
    }
    const after = await this.#readState();
    after.proposals[proposalId] = { ...prop, status: 'confirmed' };
    await this.#writeState(after);
    return { proposal: after.proposals[proposalId], publish };
  }

  async dismissProposal({ userId = 'default', proposalId }) {
    return this.#enqueue(async () => {
      const state = await this.#readState();
      const prop = state.proposals[String(proposalId ?? '')];
      check(prop && prop.userId === userId, 404, 'Publish proposal not found');
      prop.status = 'dismissed';
      await this.#writeState(state);
      return { proposal: prop };
    });
  }

  /** Serves GET/HEAD `/apps/<slug>/*` with owner auth check for non-public apps. */
  async serveHttp(request, response, path, { authorize } = {}) {
    if (path !== '/apps' && !path.startsWith('/apps/')) return false;
    if (!['GET', 'HEAD'].includes(request.method)) {
      response.writeHead(405, { 'content-type': 'text/plain; charset=utf-8' });
      response.end('Method Not Allowed');
      return true;
    }
    const rest = path.slice('/apps/'.length);
    const slash = rest.indexOf('/');
    const rawSlug = slash === -1 ? rest : rest.slice(0, slash);
    let slug = '';
    try { slug = normalizeSlug(decodeURIComponent(rawSlug)); } catch { slug = ''; }
    if (!slug) {
      response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      response.end('Not Found');
      return true;
    }
    const state = await this.#readState();
    const record = state.apps[slug];
    if (!record) {
      response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      response.end('Not Found');
      return true;
    }
    if (record.visibility !== 'APP_VISIBILITY_PUBLIC') {
      const dev = authorize ? await authorize(request) : null;
      if (!dev || (dev.userId ?? 'default') !== record.userId) {
        response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
        response.end('Not Found');
        return true;
      }
    }
    let rel = slash === -1 ? 'index.html' : rest.slice(slash + 1);
    if (!rel || rel.endsWith('/')) rel += 'index.html';
    try { rel = decodeURIComponent(rel); } catch { rel = 'index.html'; }
    if (rel.includes('\0') || rel.includes('\\') || rel.startsWith('/')) {
      response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      response.end('Not Found');
      return true;
    }
    const rootDir = resolve(this.root, 'files', slug);
    const filePath = resolve(rootDir, rel);
    if (filePath !== rootDir && !filePath.startsWith(rootDir + sep)) {
      response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      response.end('Not Found');
      return true;
    }
    try {
      const bytes = await readFile(filePath);
      const mime = MIME_BY_EXT[extname(filePath).toLowerCase()] || 'application/octet-stream';
      response.writeHead(200, {
        'content-type': mime,
        'content-length': bytes.length,
        'cache-control': 'no-cache',
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer',
      });
      response.end(request.method === 'HEAD' ? undefined : bytes);
      return true;
    } catch {
      response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      response.end('Not Found');
      return true;
    }
  }
}
