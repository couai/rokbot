import { access, mkdir, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  PLUGIN_API_VERSION,
  definePlugin,
  defineTool,
  namespaceToolName,
  normalizePluginId,
  normalizeRelativeAssetPath,
  sanitizePluginFiles,
  validatePluginManifest,
} from './index.mjs';

const BUILTIN_SKIP_DIRS = new Set(['.git', 'node_modules', '.DS_Store']);

const MIME_BY_EXT = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
};

export function pluginRootDir(profile) {
  if (!profile) return null;
  return path.join(profile, 'plugins');
}

export async function installPluginBundle({ profile, manifest, files, source = 'marketplace', registryUrl = null } = {}) {
  if (!profile) throw new Error('Profile directory is required to install plugins');
  const validManifest = validatePluginManifest(manifest);
  const sanitizedFiles = sanitizePluginFiles(files);

  if (!sanitizedFiles.some(f => f.path === validManifest.entry)) {
    throw new Error(`Plugin bundle missing declared entry "${validManifest.entry}"`);
  }
  if (validManifest.ui?.entry && !sanitizedFiles.some(f => f.path === validManifest.ui.entry)) {
    throw new Error(`Plugin bundle missing declared UI entry "${validManifest.ui.entry}"`);
  }

  const root = pluginRootDir(profile);
  const targetDir = path.join(root, validManifest.id);
  const stageDir = path.join(root, `.staging-${validManifest.id}-${Date.now()}`);

  await mkdir(root, { recursive: true, mode: 0o700 });
  await mkdir(stageDir, { recursive: true, mode: 0o700 });

  try {
    for (const file of sanitizedFiles) {
      const dest = path.join(stageDir, file.path);
      await mkdir(path.dirname(dest), { recursive: true, mode: 0o700 });
      await writeFile(dest, file.buf, { mode: 0o600 });
    }
    await writeFile(path.join(stageDir, 'rokbot-plugin.json'), JSON.stringify(validManifest, null, 2), { mode: 0o600 });
    const meta = {
      id: validManifest.id,
      version: validManifest.version,
      source,
      registryUrl,
      installedAt: new Date().toISOString(),
    };
    await writeFile(path.join(stageDir, '.install-meta.json'), JSON.stringify(meta, null, 2), { mode: 0o600 });

    await rm(targetDir, { recursive: true, force: true });
    // Rename staging directory into place atomically where possible.
    const { rename } = await import('node:fs/promises');
    await rename(stageDir, targetDir);
    return { id: validManifest.id, dir: targetDir, manifest: validManifest, meta };
  } catch (err) {
    await rm(stageDir, { recursive: true, force: true }).catch(() => {});
    throw err;
  }
}

export async function installPluginFromDir({ profile, sourceDir } = {}) {
  if (!sourceDir) throw new Error('sourceDir is required');
  const resolved = await realpath(sourceDir);
  const manifestRaw = await readFile(path.join(resolved, 'rokbot-plugin.json'), 'utf8');
  const manifest = validatePluginManifest(JSON.parse(manifestRaw));

  const files = [];
  async function walk(curDir) {
    const entries = await readdir(curDir, { withFileTypes: true });
    for (const entry of entries) {
      if (BUILTIN_SKIP_DIRS.has(entry.name) || entry.name === '.install-meta.json') continue;
      const full = path.join(curDir, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile()) {
        const rel = path.relative(resolved, full).split(path.sep).join('/');
        const buf = await readFile(full);
        files.push({
          path: rel,
          encoding: 'base64',
          content: buf.toString('base64'),
        });
      }
    }
  }
  await walk(resolved);
  return installPluginBundle({ profile, manifest, files, source: 'local-dir' });
}

export async function uninstallPluginDir({ profile, pluginId } = {}) {
  const cleanId = normalizePluginId(pluginId);
  if (!cleanId) throw new Error(`Cannot uninstall invalid or reserved plugin id: ${pluginId}`);
  const root = pluginRootDir(profile);
  if (!root) throw new Error('Profile directory is not configured');
  const targetDir = path.join(root, cleanId);
  await access(targetDir);
  await rm(targetDir, { recursive: true, force: true });
  return { ok: true, pluginId: cleanId };
}

export async function discoverInstalledPlugins({ profile } = {}) {
  const root = pluginRootDir(profile);
  if (!root) return [];
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch (err) {
    if (err?.code === 'ENOENT') return [];
    throw err;
  }
  const found = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    const dir = path.join(root, entry.name);
    try {
      const raw = await readFile(path.join(dir, 'rokbot-plugin.json'), 'utf8');
      const manifest = validatePluginManifest(JSON.parse(raw));
      if (manifest.id !== entry.name) continue;
      let meta = null;
      try {
        meta = JSON.parse(await readFile(path.join(dir, '.install-meta.json'), 'utf8'));
      } catch {}
      found.push({ id: manifest.id, dir, manifest, meta });
    } catch {
      // Skip malformed or partially removed plugin directories without breaking host boot.
    }
  }
  return found.sort((a, b) => a.id.localeCompare(b.id));
}

export async function readExternalPluginUiAsset({ dir, manifest }, requestedPath = '/') {
  if (!manifest?.ui?.entry) return null;
  const uiDirRel = path.posix.dirname(manifest.ui.entry);
  const uiBase = uiDirRel === '.' ? dir : path.resolve(dir, uiDirRel);
  const cleanReq = String(requestedPath || '/').split('?')[0];
  let relAsset = cleanReq === '/' || cleanReq === ''
    ? path.posix.basename(manifest.ui.entry)
    : cleanReq.replace(/^\/+/, '');
  relAsset = normalizeRelativeAssetPath(relAsset);

  const realUiBase = await realpath(uiBase);
  const candidate = path.resolve(realUiBase, relAsset);
  const realCandidate = await realpath(candidate);
  const relCheck = path.relative(realUiBase, realCandidate);
  if (!relCheck || relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
    throw new Error('Asset escapes plugin ui directory');
  }
  const st = await stat(realCandidate);
  if (!st.isFile() || st.size > 2 * 1024 * 1024) return null;
  const ext = path.extname(realCandidate).toLowerCase();
  const contentType = MIME_BY_EXT[ext] || 'application/octet-stream';
  const buf = await readFile(realCandidate);
  return { contentBase64: buf.toString('base64'), contentType };
}

export async function loadExternalPluginRecord({ id, dir, manifest, meta }) {
  const entryPath = path.join(dir, manifest.entry);
  const realDir = await realpath(dir);
  const realEntry = await realpath(entryPath);
  const rel = path.relative(realDir, realEntry);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Plugin ${id} entry escapes plugin directory`);
  }

  const mod = await import(`${pathToFileURL(realEntry).href}?t=${Date.now()}`);
  const exported = mod.default ?? mod.plugin ?? mod.createPlugin;
  let spec = null;

  const factory = async ctx => {
    const rawInstance = typeof exported === 'function' ? await exported(ctx) : exported;
    if (!rawInstance || typeof rawInstance !== 'object') {
      throw new Error(`Plugin ${id} must export a plugin object or factory`);
    }
    spec = rawInstance;

    const toolMap = new Map();
    const wrapTools = rawTools => {
      toolMap.clear();
      const list = Array.isArray(rawTools) ? rawTools : [];
      return list.map(tool => {
        const namespaced = namespaceToolName(id, tool.name);
        toolMap.set(namespaced, tool.name);
        return {
          ...tool,
          name: namespaced,
          hints: {
            ...(tool.hints ?? {}),
            pluginId: id,
          },
        };
      });
    };

    const startImpl = typeof rawInstance.start === 'function'
      ? rawInstance.start.bind(rawInstance)
      : (typeof rawInstance.setup === 'function' ? rawInstance.setup.bind(rawInstance) : null);

    let currentTools = wrapTools(
      typeof rawInstance.getTools === 'function' ? rawInstance.getTools() : rawInstance.tools,
    );

    const uiDescriptor = manifest.ui
      ? {
          path: `/plugin-ui/${id}/`,
          title: manifest.ui.title ?? manifest.name,
        }
      : undefined;

    return {
      id: manifest.id,
      name: manifest.name,
      description: manifest.description,
      version: manifest.version,
      author: manifest.author,
      homepage: manifest.homepage,
      category: manifest.category,
      tags: manifest.tags,
      icon: manifest.icon || 'puzzle',
      experimental: Boolean(manifest.experimental),
      platforms: manifest.platforms,
      slot: manifest.slot || 'extension',
      priority: 20,
      thirdParty: true,
      removable: true,
      ...(uiDescriptor ? { ui: uiDescriptor } : {}),
      ...(manifest.actions ? { actions: manifest.actions } : {}),
      ...(manifest.settingsSchema ? { settingsSchema: manifest.settingsSchema } : {}),

      async start(innerCtx) {
        if (startImpl) {
          await startImpl({
            ...innerCtx,
            pluginDir: dir,
            manifest,
            meta,
            sdk: {
              apiVersion: PLUGIN_API_VERSION,
              defineTool,
              definePlugin,
            },
          });
        }
        currentTools = wrapTools(
          typeof rawInstance.getTools === 'function' ? rawInstance.getTools() : rawInstance.tools,
        );
        return { tools: currentTools };
      },

      getTools() {
        return [...currentTools];
      },

      getStatus() {
        const base = typeof rawInstance.getStatus === 'function' ? rawInstance.getStatus() : {};
        return {
          available: true,
          ...(base && typeof base === 'object' ? base : {}),
          toolCount: currentTools.length,
          thirdParty: true,
          version: manifest.version,
        };
      },

      async call(request, opts) {
        if (typeof rawInstance.call !== 'function') {
          return { status: 'failed', error: `Plugin ${id} does not handle tool calls` };
        }
        const originalTool = toolMap.get(request?.toolId) ?? request?.toolId;
        return rawInstance.call({ ...request, toolId: originalTool, namespacedToolId: request?.toolId }, opts);
      },

      async handleCommand(command, args, opts) {
        if (typeof rawInstance.handleCommand !== 'function') {
          throw new Error(`Plugin ${id} does not support commands`);
        }
        return rawInstance.handleCommand(command, args, opts);
      },

      async runAction(actionId, payload, actionCtx) {
        if (typeof rawInstance.runAction !== 'function') {
          throw new Error(`Plugin ${id} does not support actions`);
        }
        return rawInstance.runAction(actionId, payload, actionCtx);
      },

      async readUiAsset(assetPath) {
        return readExternalPluginUiAsset({ dir, manifest }, assetPath);
      },

      stop() {
        rawInstance.stop?.();
      },

      async close() {
        await rawInstance.close?.();
      },
    };
  };
  factory.id = manifest.id;
  factory.thirdParty = true;
  factory.removable = true;
  return { factory, manifest, meta, dir };
}
