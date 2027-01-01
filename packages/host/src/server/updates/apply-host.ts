import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { EventBus } from '../../events/bus.js';
import { badRequest } from '../../util/http.js';
import { uuid } from '../../util/ids.js';
import { bumpWebDistActivationEpoch, WEB_DIST_ACTIVE_DIRNAME, WEB_DIST_VERSION_FILE } from './apply-web.js';
import { extractSafeTarGz, findExtractedHostRoot } from './archive.js';
import type { VerifiedUpdateBundle } from './download.js';
import type { ApplyHostUpdateResult } from './types.js';

export const HOST_DIST_ACTIVE_DIRNAME = 'host-dist-active';
export const HOST_DIST_META_FILE = '.rokbot-host-active.json';

function readDepsJson(pkgPath: string): string {
  try {
    if (!fs.existsSync(pkgPath)) return '';
    const raw = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { dependencies?: Record<string, unknown> };
    return JSON.stringify(raw.dependencies ?? {});
  } catch {
    return '';
  }
}

function swapFileAtomically(src: string, dst: string): void {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  const tmp = `${dst}.rokbot-tmp-${uuid().slice(0, 6)}`;
  fs.copyFileSync(src, tmp);
  fs.renameSync(tmp, dst);
}

function writeHostBundleToDir(hostRoot: string, targetDir: string): void {
  fs.mkdirSync(targetDir, { recursive: true });
  swapFileAtomically(
    path.join(hostRoot, 'dist', 'cli.standalone.mjs'),
    path.join(targetDir, 'dist', 'cli.standalone.mjs'),
  );
  swapFileAtomically(
    path.join(hostRoot, 'dist', 'doc-extract-worker.mjs'),
    path.join(targetDir, 'dist', 'doc-extract-worker.mjs'),
  );

  const newPkgSrc = path.join(hostRoot, 'package.json');
  if (fs.existsSync(newPkgSrc)) {
    swapFileAtomically(newPkgSrc, path.join(targetDir, 'package.json'));
  }
  const startShSrc = path.join(hostRoot, 'start.sh');
  if (fs.existsSync(startShSrc)) {
    const startDst = path.join(targetDir, 'start.sh');
    swapFileAtomically(startShSrc, startDst);
    try {
      fs.chmodSync(startDst, 0o755);
    } catch {
      // ignore
    }
  }
  const localesSrc = path.join(hostRoot, 'locales');
  if (fs.existsSync(localesSrc)) {
    const localesDst = path.join(targetDir, 'locales');
    const localesTmp = `${localesDst}.rokbot-tmp-${uuid().slice(0, 6)}`;
    const localesPrev = `${localesDst}.rokbot-prev-${Date.now()}`;
    fs.cpSync(localesSrc, localesTmp, { recursive: true });
    if (fs.existsSync(localesDst)) {
      fs.renameSync(localesDst, localesPrev);
    }
    fs.renameSync(localesTmp, localesDst);
    fs.rmSync(localesPrev, { recursive: true, force: true });
  }
}

function ensureNodeModulesSymlink(sourceDir: string, targetDir: string): void {
  if (sourceDir === targetDir) return;
  const srcModules = path.join(sourceDir, 'node_modules');
  const dstModules = path.join(targetDir, 'node_modules');
  if (fs.existsSync(dstModules)) return;
  try {
    fs.lstatSync(dstModules);
    fs.unlinkSync(dstModules);
  } catch {
    // does not exist
  }
  if (!fs.existsSync(srcModules)) return;
  try {
    fs.symlinkSync(srcModules, dstModules, 'dir');
  } catch {
    // Best-effort (e.g., restricted filesystem or Windows privilege rules).
  }
}

function runNpmInstall(cwd: string): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    execFile(
      'npm',
      ['install', '--omit=dev', '--no-audit', '--no-fund', '--ignore-scripts'],
      { cwd, timeout: 120_000 },
      (err) => resolve(!err),
    );
  });
}

function resolveInstallDirFromArgv1(argv1: string | undefined): string | null {
  if (!argv1) return null;
  let resolved = argv1;
  try {
    resolved = fs.realpathSync(argv1);
  } catch {
    // Fall back to raw argv1 when the path does not resolve on disk.
  }
  if (!resolved.endsWith('cli.standalone.mjs')) return null;
  const dir = path.dirname(resolved);
  return path.basename(dir) === 'dist' ? path.resolve(dir, '..') : path.resolve(dir);
}

export async function applyHostBundle(
  dataDir: string,
  bundle: VerifiedUpdateBundle,
  opts: { installDir?: string; skipNpmInstall?: boolean },
  context: {
    bus: EventBus;
    recordUpdate: (update: Pick<ApplyHostUpdateResult, 'version' | 'previousVersion' | 'appliedAt'>) => void;
    onHostUpdatedRestart?: (
      info: Pick<ApplyHostUpdateResult, 'version' | 'previousVersion' | 'installDir' | 'activeScriptPath'>,
    ) => void;
  },
): Promise<ApplyHostUpdateResult> {
  const { version, downloadUrl, archiveBuf, actualSha } = bundle;
  const stagingDir = path.join(dataDir, `host-update-staging-${uuid().slice(0, 8)}`);
  const activeHostDir = path.resolve(path.join(dataDir, HOST_DIST_ACTIVE_DIRNAME));
  const defaultInstallDir =
    opts.installDir?.trim() ||
    process.env.ROKBOT_HOST_INSTALL_DIR?.trim() ||
    resolveInstallDirFromArgv1(process.argv[1]) ||
    activeHostDir;
  const installDir = path.resolve(defaultInstallDir);

  let previousVersion: string | null = null;
  const oldPkgPath = path.join(installDir, 'package.json');
  const oldDepsSig = readDepsJson(oldPkgPath);
  if (fs.existsSync(oldPkgPath)) {
    try {
      const oldPkg = JSON.parse(fs.readFileSync(oldPkgPath, 'utf8')) as { version?: string };
      if (typeof oldPkg.version === 'string' && oldPkg.version.trim()) {
        previousVersion = oldPkg.version.trim();
      }
    } catch {
      // ignore
    }
  }

  let webUpdated = false;
  try {
    fs.mkdirSync(stagingDir, { recursive: true });
    extractSafeTarGz(archiveBuf, stagingDir);
    const hostRoot = findExtractedHostRoot(stagingDir);
    if (!hostRoot) {
      throw badRequest('host update archive does not contain dist/cli.standalone.mjs and dist/doc-extract-worker.mjs');
    }

    const appliedAt = new Date().toISOString();
    const appliedAtMs = Date.now();

    // Always persist the updated bundle in <dataDir>/host-dist-active so Docker restarts
    // and future container launches seamlessly boot the newest version without losing state.
    writeHostBundleToDir(hostRoot, activeHostDir);
    fs.writeFileSync(
      path.join(activeHostDir, HOST_DIST_META_FILE),
      JSON.stringify(
        { version, previousVersion, appliedAt, appliedAtMs, sha256: actualSha, downloadUrl },
        null,
        2,
      ),
      'utf8',
    );

    // Also mirror atomically into installDir when distinct and writable (bare-metal / explicit opts).
    if (installDir !== activeHostDir) {
      try {
        writeHostBundleToDir(hostRoot, installDir);
      } catch (err) {
        if (opts.installDir) {
          throw err;
        }
        // Non-fatal in immutable/read-only container layers since host-dist-active is written.
      }
    }

    // If bundled with web-dist, atomically update active Web UI dir in lockstep.
    const bundledWeb = path.join(hostRoot, 'web-dist');
    if (fs.existsSync(path.join(bundledWeb, 'index.html'))) {
      const activeWebDir = path.join(dataDir, WEB_DIST_ACTIVE_DIRNAME);
      const webTmp = path.join(dataDir, `web-dist-host-tmp-${uuid().slice(0, 6)}`);
      const webPrev = path.join(dataDir, `web-dist-host-prev-${Date.now()}`);
      fs.cpSync(bundledWeb, webTmp, { recursive: true });
      fs.writeFileSync(
        path.join(webTmp, WEB_DIST_VERSION_FILE),
        JSON.stringify({ version, appliedAt, sha256: actualSha, downloadUrl }, null, 2),
        'utf8',
      );
      if (fs.existsSync(activeWebDir)) {
        fs.renameSync(activeWebDir, webPrev);
      }
      fs.renameSync(webTmp, activeWebDir);
      fs.rmSync(webPrev, { recursive: true, force: true });
      bumpWebDistActivationEpoch();
      webUpdated = true;
    }

    const newDepsSig = readDepsJson(path.join(activeHostDir, 'package.json'));
    if (
      newDepsSig &&
      newDepsSig !== oldDepsSig &&
      !opts.skipNpmInstall &&
      process.env.VITEST !== 'true'
    ) {
      let installed = false;
      if (installDir !== activeHostDir) {
        installed = await runNpmInstall(installDir);
      }
      if (!installed) {
        const activeModules = path.join(activeHostDir, 'node_modules');
        try {
          if (fs.lstatSync(activeModules).isSymbolicLink()) {
            fs.unlinkSync(activeModules);
          }
        } catch {
          // does not exist
        }
        await runNpmInstall(activeHostDir);
      }
    }
    // ESM resolution ignores NODE_PATH, so always link installDir/node_modules into host-dist-active.
    ensureNodeModulesSymlink(installDir, activeHostDir);

    context.recordUpdate({ version, previousVersion, appliedAt });

    const activeScriptPath = path.join(activeHostDir, 'dist', 'cli.standalone.mjs');
    const restarting = Boolean(context.onHostUpdatedRestart);
    context.bus.publish('host-updating', {
      version,
      previousVersion,
      phase: restarting ? 'restarting' : 'applied',
      seamless: true,
      webUpdated,
      appliedAt,
    });

    if (context.onHostUpdatedRestart) {
      const restartFn = context.onHostUpdatedRestart;
      const timer = setTimeout(() => {
        restartFn({ version, previousVersion, installDir, activeScriptPath });
      }, 350);
      timer.unref?.();
    }

    return {
      ok: true,
      version,
      previousVersion,
      appliedAt,
      downloadUrl,
      installDir,
      activeHostDir,
      activeScriptPath,
      webUpdated,
      restarting,
      seamless: true,
      sha256: actualSha,
    };
  } finally {
    fs.rmSync(stagingDir, { recursive: true, force: true });
  }
}
