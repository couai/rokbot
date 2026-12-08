import { existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9_-]{1,63}$/;
const RESERVED_IDS = new Set(['__host__', 'system', 'core', 'marketplace']);

function isPrivateHost(hostname) {
  let host = String(hostname ?? '').trim().toLowerCase();
  if (!host) return true;
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  if (host === 'localhost' || host === '::1' || host.endsWith('.local') || host.endsWith('.internal')) return true;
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

function validateRegistryUrl(rawUrl, { allowLocalHttp = false } = {}) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) throw new Error('Registry URL is required');
  const parsed = new URL(rawUrl.trim());
  if (parsed.username || parsed.password) throw new Error('Registry URL must not contain credentials');
  const proto = parsed.protocol.toLowerCase();
  if (allowLocalHttp && proto === 'http:' && (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost')) {
    return parsed.toString();
  }
  if (proto !== 'https:') throw new Error('Registry URL must use HTTPS');
  if (!allowLocalHttp && isPrivateHost(parsed.hostname)) {
    throw new Error('Private or loopback registry hosts are not allowed');
  }
  return parsed.toString();
}

function normalizeEntry(entry, sourceLabel) {
  if (!entry || typeof entry !== 'object') return null;
  const id = typeof entry.id === 'string' ? entry.id.trim().toLowerCase() : '';
  if (!PLUGIN_ID_RE.test(id) || RESERVED_IDS.has(id)) return null;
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

/**
 * Resolves the Host plugin marketplace manager, using the monorepo `/plugins/` catalog &
 * module when present and falling back cleanly to `host/server/plugin-registry.json` in Docker images.
 */
export async function createHostMarketplace({
  dataDir = null,
  fetchImpl = globalThis.fetch,
  allowLocalHttp = false,
} = {}) {
  const serverDir = path.dirname(fileURLToPath(import.meta.url));
  const monorepoMarketplace = path.resolve(serverDir, '../../plugins/registry/marketplace.mjs');
  const monorepoCatalog = path.resolve(serverDir, '../../plugins/registry/index.json');
  const monorepoExamples = path.resolve(serverDir, '../../plugins/examples');
  const fallbackCatalog = path.join(serverDir, 'plugin-registry.json');
  const builtinCatalogPath = existsSync(monorepoCatalog) ? monorepoCatalog : fallbackCatalog;

  if (existsSync(monorepoMarketplace)) {
    const mod = await import(monorepoMarketplace);
    return mod.createMarketplaceManager({
      dataDir,
      builtinCatalogPath,
      examplesDir: existsSync(monorepoExamples) ? monorepoExamples : null,
      fetchImpl,
      allowLocalHttp,
    });
  }

  // Standalone Docker fallback implementation with identical API contract.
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
      if (Array.isArray(raw?.registries)) customRegistries = raw.registries.filter(r => r && typeof r.url === 'string');
    } catch {}
  }

  async function saveRegistries() {
    if (!registriesFile) return;
    await mkdir(path.dirname(registriesFile), { recursive: true });
    await writeFile(registriesFile, JSON.stringify({ version: 1, registries: customRegistries }, null, 2));
  }

  async function readBuiltin() {
    const raw = JSON.parse(await readFile(builtinCatalogPath, 'utf8'));
    return (Array.isArray(raw?.plugins) ? raw.plugins : [])
      .map(item => normalizeEntry(item, item.builtin ? 'official' : 'community'))
      .filter(Boolean);
  }

  async function fetchRemote(reg) {
    const cached = remoteCache.get(reg.url);
    if (cached && Date.now() - cached.fetchedAt < 60_000) return cached.items;
    const res = await fetchImpl(reg.url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(8000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = await res.json();
    const items = (Array.isArray(body?.plugins) ? body.plugins : [])
      .map(item => normalizeEntry({ ...item, builtin: false, registryUrl: reg.url }, 'third-party'))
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
      if (!customRegistries.some(r => r.url === validUrl)) {
        if (customRegistries.length >= 20) throw new Error('Too many third-party registries');
        const cleanName = typeof name === 'string' && name.trim() ? name.trim().slice(0, 80) : new URL(validUrl).hostname;
        customRegistries.push({ id: `reg-${Date.now()}`, name: cleanName, url: validUrl, builtin: false });
        remoteCache.delete(validUrl);
        await saveRegistries();
      }
      return { ok: true, registries: await this.listRegistries() };
    },
    async removeRegistry(url) {
      await ensureLoaded();
      customRegistries = customRegistries.filter(r => r.url !== String(url || '').trim());
      remoteCache.delete(String(url || '').trim());
      await saveRegistries();
      return { ok: true, registries: await this.listRegistries() };
    },
    async search({ q = '', category = 'all', tag = '', source = 'all', machines = [] } = {}) {
      await ensureLoaded();
      const allById = new Map();
      for (const item of await readBuiltin()) allById.set(item.id, item);
      const errors = [];
      for (const reg of customRegistries) {
        try {
          for (const item of await fetchRemote(reg)) {
            if (!allById.has(item.id) || !allById.get(item.id).builtin) allById.set(item.id, item);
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
          if (!set) { set = new Set(); installedByPlugin.set(p.id, set); }
          if (m.machineId) set.add(m.machineId);
        }
      }
      const ql = String(q || '').trim().toLowerCase();
      const cl = String(category || 'all').trim().toLowerCase();
      const tl = String(tag || '').trim().toLowerCase();
      const sl = String(source || 'all').trim().toLowerCase();
      const items = [...allById.values()]
        .filter(e => (cl === 'all' || e.category === cl) && (sl === 'all' || e.source === sl)
          && (!tl || e.tags.some(t => t.toLowerCase() === tl))
          && (!ql || `${e.id} ${e.name?.zh || ''} ${e.name?.en || ''} ${e.description?.zh || ''} ${e.description?.en || ''} ${e.tags.join(' ')} ${e.author}`.toLowerCase().includes(ql)))
        .map(e => {
          const installedOn = [...(installedByPlugin.get(e.id) ?? [])];
          const copy = { ...e };
          delete copy.bundle;
          return { ...copy, installed: installedOn.length > 0, installedOn };
        });
      return {
        items,
        categories: ['all', 'development', 'automation', 'productivity', 'utilities'],
        registries: await this.listRegistries(),
        errors,
      };
    },
    async resolveBundle({ pluginId, registryUrl, inlineBundle } = {}) {
      await ensureLoaded();
      if (inlineBundle && inlineBundle.manifest && Array.isArray(inlineBundle.files)) {
        return { manifest: inlineBundle.manifest, files: inlineBundle.files, source: 'inline', registryUrl: registryUrl ?? null };
      }
      const cleanId = String(pluginId || '').trim().toLowerCase();
      if (!PLUGIN_ID_RE.test(cleanId) || RESERVED_IDS.has(cleanId)) throw new Error(`Invalid pluginId: ${pluginId}`);
      let found = (await readBuiltin()).find(item => item.id === cleanId) || null;
      if (!found && registryUrl) {
        const items = await fetchRemote({ url: validateRegistryUrl(registryUrl, { allowLocalHttp }) });
        found = items.find(item => item.id === cleanId) || null;
      }
      if (!found) {
        for (const reg of customRegistries) {
          try {
            found = (await fetchRemote(reg)).find(item => item.id === cleanId) || null;
            if (found) break;
          } catch {}
        }
      }
      if (!found) throw new Error(`Plugin "${cleanId}" not found in marketplace`);
      if (found.builtin) throw new Error(`Built-in plugin "${cleanId}" is already preinstalled`);
      if (found.bundle?.manifest && Array.isArray(found.bundle.files)) {
        return { manifest: found.bundle.manifest, files: found.bundle.files, source: found.source, registryUrl: found.registryUrl ?? null };
      }
      if (found.bundleUrl) {
        const validBundleUrl = validateRegistryUrl(found.bundleUrl, { allowLocalHttp });
        const res = await fetchImpl(validBundleUrl, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(15000) });
        if (!res.ok) throw new Error(`Failed to fetch plugin bundle (HTTP ${res.status})`);
        const rawText = await res.text();
        if (found.sha256 && createHash('sha256').update(rawText).digest('hex') !== found.sha256.toLowerCase()) {
          throw new Error(`Plugin bundle SHA-256 mismatch for ${cleanId}`);
        }
        const parsed = JSON.parse(rawText);
        return { manifest: parsed.manifest, files: parsed.files, source: 'third-party', registryUrl: found.registryUrl ?? validBundleUrl };
      }
      throw new Error(`Plugin "${cleanId}" does not contain an installable bundle`);
    },
  };
}
