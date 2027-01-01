import fs from 'node:fs';
import path from 'node:path';
import { badRequest } from '../../util/http.js';
import { uuid } from '../../util/ids.js';
import { extractSafeTarGz, findExtractedWebRoot } from './archive.js';
import type { VerifiedUpdateBundle } from './download.js';
import { activateWebDistWithRollback } from './rollback.js';
import type { ApplyWebUpdateResult } from './types.js';

export const WEB_DIST_ACTIVE_DIRNAME = 'web-dist-active';
export const WEB_DIST_VERSION_FILE = '.rokbot-web-version.json';

let webDistActivationEpoch = 0;

export function getWebDistActivationEpoch(): number {
  return webDistActivationEpoch;
}

export function bumpWebDistActivationEpoch(): void {
  webDistActivationEpoch += 1;
}

export function readWebVersion(activeDir: string): string | null {
  const metaPath = path.join(activeDir, WEB_DIST_VERSION_FILE);
  if (!fs.existsSync(metaPath)) return null;
  try {
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as { version?: string };
    return typeof meta.version === 'string' && meta.version.trim() ? meta.version.trim() : null;
  } catch {
    return null;
  }
}

export function applyWebBundle(dataDir: string, bundle: VerifiedUpdateBundle): ApplyWebUpdateResult {
  const { version, downloadUrl, archiveBuf, actualSha } = bundle;
  const stagingDir = path.join(dataDir, `web-dist-staging-${uuid().slice(0, 8)}`);
  const activeDir = path.join(dataDir, WEB_DIST_ACTIVE_DIRNAME);
  const prevDir = path.join(dataDir, `web-dist-prev-${Date.now()}`);
  const previousVersion = readWebVersion(activeDir);

  try {
    fs.mkdirSync(stagingDir, { recursive: true });
    extractSafeTarGz(archiveBuf, stagingDir);
    const webRoot = findExtractedWebRoot(stagingDir);
    if (!webRoot) {
      throw badRequest('web update archive does not contain index.html');
    }
    const appliedAt = new Date().toISOString();
    fs.writeFileSync(
      path.join(webRoot, WEB_DIST_VERSION_FILE),
      JSON.stringify({ version, appliedAt, sha256: actualSha, downloadUrl }, null, 2),
      'utf8',
    );
    activateWebDistWithRollback(webRoot, activeDir, prevDir);
    return {
      ok: true,
      version,
      previousVersion,
      appliedAt,
      downloadUrl,
      sha256: actualSha,
    };
  } finally {
    bumpWebDistActivationEpoch();
    fs.rmSync(stagingDir, { recursive: true, force: true });
    fs.rmSync(prevDir, { recursive: true, force: true });
  }
}
