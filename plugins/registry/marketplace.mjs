import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  normalizePluginId,
  sanitizePluginFiles,
  validatePluginManifest,
} from '../sdk/index.mjs';

const BUILTIN_SKIP_DIRS = new Set(['.git', 'node_modules', '.DS_Store']);

function isPrivateOrLoopbackHost(hostname) {
  let host = String(hostname ?? '').trim().toLowerCase();
  if (!host) return true;
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  if (
    host === 'localhost'
    || host === '::1'
    || host.endsWith('.local')
    || host.endsWith('.internal')
  ) {
    return true;
  }
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (ipv4) {
    const a = Number(ipv4[1]);
    const b = Number(ipv4[2]);
    if (a === 127 || a === 10 || a === 0) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 169 && b === 254) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  }
  if (/^(fe80|fc[0-9a-f]{2}|fd[0-9a-f]{2}):/i.test(host)) return true;
  return false;
}

export function validateRegistryUrl(rawUrl, { allowLocalHttp = false } = {}) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw new Error('Registry URL is required');
  }
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error('Invalid registry URL');
  }
  if (parsed.username || parsed.password) {
    throw new Error('Registry URL must not embed credentials');
  }
  const proto = parsed.protocol.toLowerCase();
  if (allowLocalHttp && proto === 'http:' && (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost')) {
    return parsed.toString();
  }
  if (proto !== 'https:') {
    throw new Error('Registry URL must use HTTPS');
  }
  if (!allowLocalHttp && isPrivateOrLoopbackHost(parsed.hostname)) {
    throw new Error('Private or loopback registry hosts are not allowed');
  }
  return parsed.toString();
}

export function normalizeCatalogEntry(entry, sourceLabel = 'official') {
  if (!entry || typeof entry !== 'object') return null;
  const id = normalizePluginId(entry.id);
  if (!id) return null;
  const name = entry.name && typeof entry.name === 'object'
    ? entry.name
    : { zh: String(entry.name || id), en: String(entry.name || id) };
  const description = entry.description && typeof entry.description === 'object'
    ? entry.description
    : { zh: String(entry.description || ''), en: String(entry.description || '') };
  return {
    id,
    name,
    description,
    version: typeof entry.version === 'string' && entry.version.trim() ? entry.version.trim() : '1.0.0',
    author: typeof entry.author === 'string' && entry.author.trim() ? entry.author.trim() : 'Community',
    category: typeof entry.category === 'string' && entry.category.trim() ? entry.category.trim().toLowerCase() : 'other',
    tags: Array.isArray(entry.tags) ? entry.tags.filter(t => typeof t === 'string').slice(0, 12) : [],
    icon: typeof entry.icon === 'string' ? entry.icon.trim() : 'puzzle',
    experimental: entry.experimental === true,
    builtin: entry.builtin === true,
    thirdParty: entry.builtin !== true,
    platforms: Array.isArray(entry.platforms) ? entry.platforms : ['darwin', 'win32', 'linux'],
    hasUi: Boolean(entry.hasUi || entry.ui),
    source: sourceLabel,
    ...(typeof entry.registryUrl === 'string' ? { registryUrl: entry.registryUrl } : {}),
    ...(typeof entry.exampleDir === 'string' ? { exampleDir: entry.exampleDir } : {}),
    ...(typeof entry.bundleUrl === 'string' ? { bundleUrl: entry.bundleUrl } : {}),
    ...(typeof entry.sha256 === 'string' ? { sha256: entry.sha256 } : {}),
    ...(entry.bundle && typeof entry.bundle === 'object' ? { bundle: entry.bundle } : {}),
  };
}

function entryScore(entry, queryLower, categoryLower, tagLower, sourceLower) {
  if (categoryLower && categoryLower !== 'all' && entry.category !== categoryLower) return -1;
  if (sourceLower && sourceLower !== 'all' && entry.source !== sourceLower) return -1;
  if (tagLower && !entry.tags.some(t => t.toLowerCase() === tagLower)) return -1;
  if (!queryLower) return 100;

  const idLow = entry.id.toLowerCase();
  const zhName = String(entry.name?.zh || '').toLowerCase();
  const enName = String(entry.name?.en || '').toLowerCase();
  const zhDesc = String(entry.description?.zh || '').toLowerCase();
  const enDesc = String(entry.description?.en || '').toLowerCase();
  const authorLow = String(entry.author || '').toLowerCase();
  const tagsJoined = entry.tags.join(' ').toLowerCase();

  if (idLow === queryLower) return 1000;
  if (idLow.includes(queryLower)) return 800;
  if (zhName.includes(queryLower) || enName.includes(queryLower)) return 600;
  if (tagsJoined.includes(queryLower)) return 400;
  if (authorLow.includes(queryLower)) return 300;
  if (zhDesc.includes(queryLower) || enDesc.includes(queryLower)) return 200;
  return -1;
}

export function searchMarketplaceCatalog(entries, { q = '', category = 'all', tag = '', source = 'all' } = {}) {
  const queryLower = String(q || '').trim().toLowerCase();
  const categoryLower = String(category || 'all').trim().toLowerCase();
  const tagLower = String(tag || '').trim().toLowerCase();
  const sourceLower = String(source || 'all').trim().toLowerCase();

  const scored = [];
  for (const raw of Array.isArray(entries) ? entries : []) {
    const entry = raw?.id ? raw : normalizeCatalogEntry(raw);
    if (!entry) continue;
    const score = entryScore(entry, queryLower, categoryLower, tagLower, sourceLower);
    if (score >= 0) scored.push({ entry, score });
  }
  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (a.entry.builtin !== b.entry.builtin) return a.entry.builtin ? -1 : 1;
    return a.entry.id.localeCompare(b.entry.id);
  });
  return scored.map(x => x.entry);
}

async function readExampleBundle(examplesDir, exampleDirName) {
  const safeName = String(exampleDirName || '').trim();
  if (!safeName || safeName.includes('..') || safeName.includes('/') || safeName.includes('\\')) {
    throw new Error(`Invalid example directory name: ${exampleDirName}`);
  }
  const target = path.join(examplesDir, safeName);
  const manifest = validatePluginManifest(
    JSON.parse(await readFile(path.join(target, 'rokbot-plugin.json'), 'utf8')),
  );
  const files = [];
  async function walk(cur) {
    const items = await readdir(cur, { withFileTypes: true });
    for (const item of items) {
      if (BUILTIN_SKIP_DIRS.has(item.name)) continue;
      const full = path.join(cur, item.name);
      if (item.isDirectory()) {
        await walk(full);
      } else if (item.isFile()) {
        const rel = path.relative(target, full).split(path.sep).join('/');
        const buf = await readFile(full);
        files.push({ path: rel, encoding: 'base64', content: buf.toString('base64') });
      }
    }
  }
  await walk(target);
  return { manifest, files };
}

export function createMarketplaceManager({
  dataDir = null,
  builtinCatalogPath,
  examplesDir = null,
  fetchImpl = globalThis.fetch,
  allowLocalHttp = false,
} = {}) {
  const registriesFile = dataDir ? path.join(dataDir, 'plugin-registries.json') : null;
  let loaded = false;
  let customRegistries = [];
  const remoteCache = new Map();

  async function ensureLoaded() {
    if (loaded) return;
    loaded = true;
    if (!registriesFile) return;
    try {
      const raw = JSON.parse(await readFile(registriesFile, 'utf8'));
      if (Array.isArray(raw?.registries)) {
        customRegistries = raw.registries.filter(r => r && typeof r.url === 'string');
      }
    } catch {}
  }

  async function saveRegistries() {
    if (!registriesFile) return;
    await mkdir(path.dirname(registriesFile), { recursive: true });
    await writeFile(registriesFile, JSON.stringify({ version: 1, registries: customRegistries }, null, 2));
  }

  async function readBuiltinCatalog() {
    if (!builtinCatalogPath) return [];
    const raw = JSON.parse(await readFile(builtinCatalogPath, 'utf8'));
    const list = Array.isArray(raw?.plugins) ? raw.plugins : [];
    return list.map(item => normalizeCatalogEntry(item, item.builtin ? 'official' : 'community')).filter(Boolean);
  }

  async function fetchRemoteRegistry(reg) {
    const cached = remoteCache.get(reg.url);
    if (cached && Date.now() - cached.fetchedAt < 60_000) {
      return cached.items;
    }
    if (typeof fetchImpl !== 'function') throw new Error('HTTP fetch unavailable');
    const res = await fetchImpl(reg.url, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = await res.json();
    const list = Array.isArray(body?.plugins) ? body.plugins : [];
    const items = list
      .map(item => normalizeCatalogEntry({ ...item, builtin: false, registryUrl: reg.url }, 'third-party'))
      .filter(Boolean);
    remoteCache.set(reg.url, { fetchedAt: Date.now(), items });
    return items;
  }

  return {
    async listRegistries() {
      await ensureLoaded();
      return [
        { id: 'official', name: 'RokBot Official & Community Registry', url: 'builtin://index.json', builtin: true },
        ...customRegistries,
      ];
    },

    async addRegistry({ url, name } = {}) {
      await ensureLoaded();
      const validUrl = validateRegistryUrl(url, { allowLocalHttp });
      if (customRegistries.some(r => r.url === validUrl)) {
        return { ok: true, registries: await this.listRegistries() };
      }
      if (customRegistries.length >= 20) throw new Error('Too many third-party registries');
      const cleanName = typeof name === 'string' && name.trim()
        ? name.trim().slice(0, 80)
        : new URL(validUrl).hostname;
      customRegistries.push({ id: `reg-${Date.now()}`, name: cleanName, url: validUrl, builtin: false });
      remoteCache.delete(validUrl);
      await saveRegistries();
      return { ok: true, registries: await this.listRegistries() };
    },

    async removeRegistry(url) {
      await ensureLoaded();
      const target = String(url || '').trim();
      customRegistries = customRegistries.filter(r => r.url !== target);
      remoteCache.delete(target);
      await saveRegistries();
      return { ok: true, registries: await this.listRegistries() };
    },

    async search({ q = '', category = 'all', tag = '', source = 'all', machines = [] } = {}) {
      await ensureLoaded();
      const builtinItems = await readBuiltinCatalog();
      const allById = new Map();
      for (const item of builtinItems) allById.set(item.id, item);

      const errors = [];
      for (const reg of customRegistries) {
        try {
          const items = await fetchRemoteRegistry(reg);
          for (const item of items) {
            if (!allById.has(item.id) || !allById.get(item.id).builtin) {
              allById.set(item.id, item);
            }
          }
        } catch (err) {
          errors.push({ url: reg.url, error: err?.message || 'Failed to fetch registry' });
        }
      }

      const installedByPlugin = new Map();
      for (const m of Array.isArray(machines) ? machines : []) {
        for (const p of Array.isArray(m?.plugins) ? m.plugins : []) {
          if (!p?.id) continue;
          let set = installedByPlugin.get(p.id);
          if (!set) {
            set = new Set();
            installedByPlugin.set(p.id, set);
          }
          if (m.machineId) set.add(m.machineId);
        }
      }

      const filtered = searchMarketplaceCatalog([...allById.values()], { q, category, tag, source }).map(entry => {
        const installedOn = [...(installedByPlugin.get(entry.id) ?? [])];
        const publicEntry = { ...entry };
        delete publicEntry.bundle;
        return {
          ...publicEntry,
          installed: installedOn.length > 0,
          installedOn,
        };
      });

      const categories = ['all', 'development', 'automation', 'productivity', 'utilities'];
      return {
        items: filtered,
        categories,
        registries: await this.listRegistries(),
        errors,
      };
    },

    async resolveBundle({ pluginId, registryUrl, inlineBundle } = {}) {
      await ensureLoaded();
      if (inlineBundle && typeof inlineBundle === 'object') {
        const manifest = validatePluginManifest(inlineBundle.manifest);
        sanitizePluginFiles(inlineBundle.files);
        return { manifest, files: inlineBundle.files, source: 'inline', registryUrl: registryUrl ?? null };
      }

      const cleanId = normalizePluginId(pluginId);
      if (!cleanId) throw new Error(`Invalid pluginId: ${pluginId}`);

      const builtinItems = await readBuiltinCatalog();
      let found = builtinItems.find(item => item.id === cleanId) || null;

      if (!found && registryUrl) {
        const validUrl = validateRegistryUrl(registryUrl, { allowLocalHttp });
        const remoteItems = await fetchRemoteRegistry({ url: validUrl });
        found = remoteItems.find(item => item.id === cleanId) || null;
      }
      if (!found) {
        for (const reg of customRegistries) {
          try {
            const remoteItems = await fetchRemoteRegistry(reg);
            found = remoteItems.find(item => item.id === cleanId) || null;
            if (found) break;
          } catch {}
        }
      }
      if (!found) throw new Error(`Plugin "${cleanId}" not found in marketplace`);
      if (found.builtin) throw new Error(`Built-in plugin "${cleanId}" is already preinstalled`);

      if (found.bundle && found.bundle.manifest && Array.isArray(found.bundle.files)) {
        const manifest = validatePluginManifest(found.bundle.manifest);
        sanitizePluginFiles(found.bundle.files);
        return { manifest, files: found.bundle.files, source: found.source, registryUrl: found.registryUrl ?? null };
      }

      if (found.exampleDir && examplesDir) {
        const loadedExample = await readExampleBundle(examplesDir, found.exampleDir);
        return { ...loadedExample, source: found.source, registryUrl: null };
      }

      if (found.bundleUrl) {
        const validBundleUrl = validateRegistryUrl(found.bundleUrl, { allowLocalHttp });
        if (typeof fetchImpl !== 'function') throw new Error('HTTP fetch unavailable');
        const res = await fetchImpl(validBundleUrl, {
          headers: { accept: 'application/json' },
          signal: AbortSignal.timeout(15000),
        });
        if (!res.ok) throw new Error(`Failed to fetch plugin bundle (HTTP ${res.status})`);
        const rawText = await res.text();
        if (found.sha256) {
          const digest = createHash('sha256').update(rawText).digest('hex');
          if (digest !== found.sha256.toLowerCase()) {
            throw new Error(`Plugin bundle SHA-256 mismatch for ${cleanId}`);
          }
        }
        const parsed = JSON.parse(rawText);
        const manifest = validatePluginManifest(parsed.manifest);
        sanitizePluginFiles(parsed.files);
        return { manifest, files: parsed.files, source: 'third-party', registryUrl: found.registryUrl ?? validBundleUrl };
      }

      throw new Error(`Plugin "${cleanId}" does not contain an installable bundle`);
    },
  };
}
