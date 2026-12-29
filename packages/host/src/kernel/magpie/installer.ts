import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { badRequest } from '../../util/http.js';
import { uuid } from '../../util/ids.js';
import { validateOAuthUrl } from '../oauth-providers.js';
import type { FetchLike } from '../providers/types.js';
import type { InstalledMagpiePluginRecord, RawPluginHookBundle } from './types.js';

const MAGPIE_TARBALL_MAX_BYTES = 30 * 1024 * 1024;

const NPM_PKG_SPEC_RE =
  /^(@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*(@[a-z0-9-._^+~]+)?$/i;

const INDEX_FILES = ['opencode.mjs', 'index.mjs', 'index.js'] as const;

export function parseNpmPackageSpec(raw: string): { pkgName: string; versionTag: string } {
  const spec = String(raw || '').trim();
  if (!spec || spec.length > 214) {
    throw badRequest('Invalid npm package specification');
  }
  if (
    spec.includes('..') ||
    spec.includes('\\') ||
    /\s/.test(spec) ||
    /^(?:file|http|https|git|ssh|ftp):/i.test(spec) ||
    !NPM_PKG_SPEC_RE.test(spec)
  ) {
    throw badRequest('Invalid npm package name; expected e.g. @magpie-community/opencode-grok-auth');
  }

  if (spec.startsWith('@')) {
    const slashIdx = spec.indexOf('/');
    if (slashIdx <= 1) throw badRequest('Invalid scoped npm package name');
    const atIdx = spec.indexOf('@', slashIdx + 1);
    if (atIdx === -1) return { pkgName: spec, versionTag: 'latest' };
    const pkgName = spec.slice(0, atIdx);
    const versionTag = spec.slice(atIdx + 1) || 'latest';
    if (!pkgName || pkgName.endsWith('/')) throw badRequest('Invalid scoped npm package name');
    return { pkgName, versionTag };
  }

  const atIdx = spec.indexOf('@');
  if (atIdx === -1) return { pkgName: spec, versionTag: 'latest' };
  const pkgName = spec.slice(0, atIdx);
  const versionTag = spec.slice(atIdx + 1) || 'latest';
  if (!pkgName) throw badRequest('Invalid npm package name');
  return { pkgName, versionTag };
}

function encodeNpmPackageName(pkgName: string): string {
  if (pkgName.startsWith('@')) {
    return `@${encodeURIComponent(pkgName.slice(1))}`;
  }
  return encodeURIComponent(pkgName);
}

function safePluginDirName(pkgName: string): string {
  return pkgName
    .toLowerCase()
    .replace(/^@/, '')
    .replace(/[^a-z0-9._-]+/g, '__')
    .replace(/\.{2,}/g, '_')
    .slice(0, 120);
}

function pickExportPath(val: unknown): string | null {
  if (typeof val === 'string' && val.trim()) return val.trim();
  if (val && typeof val === 'object') {
    const obj = val as Record<string, unknown>;
    if (typeof obj.import === 'string' && obj.import.trim()) return obj.import.trim();
    if (typeof obj.default === 'string' && obj.default.trim()) return obj.default.trim();
  }
  return null;
}

export function resolvePluginEntryFile(targetDir: string): string {
  const realRoot = path.resolve(targetDir);
  const candidates: string[] = [];
  const add = (rel: unknown) => {
    if (typeof rel !== 'string' || !rel.trim()) return;
    const resolved = path.resolve(realRoot, rel.trim());
    if (!resolved.startsWith(realRoot + path.sep)) return;
    candidates.push(resolved);
  };

  const pkgPath = path.join(realRoot, 'package.json');
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as Record<string, unknown>;
      const ex = pkg.exports;
      if (ex && typeof ex === 'object' && !Array.isArray(ex)) {
        add(pickExportPath((ex as Record<string, unknown>)['./server']));
      }
      add(pkg.main);
      if (ex && typeof ex === 'object' && !Array.isArray(ex)) {
        add(pickExportPath((ex as Record<string, unknown>)['.']));
      } else if (typeof ex === 'string') {
        add(ex);
      }
    } catch {
      // fall through to index files
    }
  }
  for (const f of INDEX_FILES) {
    add(f);
  }
  for (const cand of candidates) {
    if (fs.existsSync(cand) && fs.statSync(cand).isFile()) {
      return cand;
    }
  }
  throw badRequest('Package does not expose a loadable OpenCode/Magpie entry file (main/exports/opencode.mjs)');
}

function verifyTarballSafety(tarPath: string): void {
  const listing = execFileSync('tar', ['-tvzf', tarPath], {
    encoding: 'utf8',
    maxBuffer: 8 * 1024 * 1024,
  });
  const lines = listing.split(/\r?\n/).filter(Boolean);
  if (lines.length === 0) {
    throw badRequest('Empty plugin tarball');
  }
  for (const line of lines) {
    const typeChar = line[0];
    if (typeChar === 'l' || typeChar === 'h' || typeChar === 'b' || typeChar === 'c') {
      throw badRequest('Plugin tarball contains forbidden link or device entry');
    }
    const parts = line.trim().split(/\s+/);
    const entryName = parts[parts.length - 1] || '';
    if (!entryName) continue;
    const normalized = entryName.replace(/\\/g, '/');
    if (normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized)) {
      throw badRequest(`Plugin tarball contains unsafe absolute path: ${entryName}`);
    }
    const segments = normalized.split('/');
    if (segments.some((seg) => seg === '..')) {
      throw badRequest(`Plugin tarball contains unsafe path traversal: ${entryName}`);
    }
  }
}

interface RegistryContext {
  npmRegistry: string;
  fetchImpl: FetchLike;
  installFromTarballBuffer(pkgName: string, version: string, tarballBuf: Buffer): Promise<InstalledMagpiePluginRecord>;
}

export async function installPackage(ctx: RegistryContext, pkgSpec: string): Promise<InstalledMagpiePluginRecord> {
  const { pkgName, versionTag } = parseNpmPackageSpec(pkgSpec);
  const metaUrl = `${ctx.npmRegistry}/${encodeNpmPackageName(pkgName)}/${encodeURIComponent(versionTag)}`;
  const metaResp = await ctx.fetchImpl(metaUrl, {
    method: 'GET',
    headers: { Accept: 'application/json', 'User-Agent': 'rokbot-host-native' },
  });
  if (!metaResp.ok) {
    throw badRequest(`npm registry lookup failed for ${pkgName}@${versionTag} (HTTP ${metaResp.status})`);
  }
  const meta = (await metaResp.json()) as {
    name?: string;
    version?: string;
    dist?: { tarball?: string };
  };
  const tarballUrl = meta.dist?.tarball;
  if (!tarballUrl || typeof tarballUrl !== 'string') {
    throw badRequest(`npm metadata for ${pkgName} is missing dist.tarball`);
  }
  const isLocalTestRegistry =
    (process.env.VITEST === 'true' ||
      ctx.npmRegistry.startsWith('http://127.0.0.1') ||
      ctx.npmRegistry.startsWith('http://localhost')) &&
    (tarballUrl.startsWith('http://127.0.0.1:') || tarballUrl.startsWith('http://localhost:'));
  if (!isLocalTestRegistry) {
    validateOAuthUrl(tarballUrl, 'tarballUrl');
  }

  const tbResp = await ctx.fetchImpl(tarballUrl, {
    method: 'GET',
    headers: { 'User-Agent': 'rokbot-host-native' },
  });
  if (!tbResp.ok) {
    throw badRequest(`Failed to download tarball for ${pkgName} (HTTP ${tbResp.status})`);
  }
  const arr = await tbResp.arrayBuffer();
  if (arr.byteLength > MAGPIE_TARBALL_MAX_BYTES) {
    throw badRequest('Plugin tarball exceeds maximum allowed size (30MB)');
  }
  return ctx.installFromTarballBuffer(
    meta.name || pkgName,
    meta.version || versionTag,
    Buffer.from(arr),
  );
}

interface InstallContext {
  pluginsRoot: string;
  getRecordsMap(): Record<string, InstalledMagpiePluginRecord>;
  saveRecordsMap(map: Record<string, InstalledMagpiePluginRecord>): void;
  loadPlugin(pkgName: string, forceReload: boolean): Promise<RawPluginHookBundle[]>;
}

export async function installFromTarballBuffer(
  ctx: InstallContext,
  pkgName: string,
  version: string,
  tarballBuf: Buffer,
): Promise<InstalledMagpiePluginRecord> {
  parseNpmPackageSpec(pkgName);
  if (tarballBuf.byteLength === 0) throw badRequest('Plugin tarball is empty');
  if (tarballBuf.byteLength > MAGPIE_TARBALL_MAX_BYTES) {
    throw badRequest('Plugin tarball exceeds maximum allowed size (30MB)');
  }

  const dirName = safePluginDirName(pkgName);
  const tmpDir = path.join(ctx.pluginsRoot, '.tmp');
  const stageDir = path.join(tmpDir, `stage-${dirName}-${uuid().slice(0, 8)}`);
  const tmpTar = path.join(tmpDir, `${dirName}-${uuid().slice(0, 8)}.tgz`);
  const targetDir = path.join(ctx.pluginsRoot, dirName);

  fs.mkdirSync(tmpDir, { recursive: true });
  fs.mkdirSync(stageDir, { recursive: true });

  try {
    fs.writeFileSync(tmpTar, tarballBuf);
    verifyTarballSafety(tmpTar);
    execFileSync('tar', ['-xzf', tmpTar, '-C', stageDir, '--strip-components=1'], {
      stdio: 'pipe',
    });

    const pkgJsonPath = path.join(stageDir, 'package.json');
    if (fs.existsSync(pkgJsonPath)) {
      const pkgJson = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8')) as {
        version?: string;
        dependencies?: Record<string, string>;
      };
      if (pkgJson.version && typeof pkgJson.version === 'string') {
        version = pkgJson.version;
      }
      if (pkgJson.dependencies && Object.keys(pkgJson.dependencies).length > 0) {
        execFileSync('npm', ['install', '--omit=dev', '--no-audit', '--no-fund', '--ignore-scripts'], {
          cwd: stageDir,
          timeout: 60_000,
          stdio: 'pipe',
        });
      }
    }

    const entryAbs = resolvePluginEntryFile(stageDir);
    const entryRel = path.relative(stageDir, entryAbs);

    // Atomic swap into targetDir
    const backupDir = `${targetDir}.bak-${uuid().slice(0, 6)}`;
    if (fs.existsSync(targetDir)) {
      fs.renameSync(targetDir, backupDir);
    }
    try {
      fs.renameSync(stageDir, targetDir);
      if (fs.existsSync(backupDir)) {
        fs.rmSync(backupDir, { recursive: true, force: true });
      }
    } catch (swapErr) {
      if (fs.existsSync(backupDir) && !fs.existsSync(targetDir)) {
        fs.renameSync(backupDir, targetDir);
      }
      throw swapErr;
    }

    const now = Date.now();
    const map = ctx.getRecordsMap();
    const prev = map[pkgName];
    const rec: InstalledMagpiePluginRecord = {
      packageName: pkgName,
      version,
      dirName,
      entryFile: entryRel,
      enabled: true,
      installedAtMs: prev?.installedAtMs ?? now,
      updatedAtMs: now,
      providers: [],
    };
    map[pkgName] = rec;
    ctx.saveRecordsMap(map);

    // Load and inspect providers immediately
    const bundles = await ctx.loadPlugin(pkgName, true);
    rec.providers = bundles.map((b) => b.summary);
    delete rec.loadError;
    map[pkgName] = rec;
    ctx.saveRecordsMap(map);
    return rec;
  } finally {
    fs.rmSync(tmpTar, { force: true });
    fs.rmSync(stageDir, { recursive: true, force: true });
  }
}
