import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { HostDatabase } from '../storage/db.js';
import { badRequest, HttpError, notFound, sendJson } from '../util/http.js';
import { serveRangeFile } from './attachments.js';

const SCHEMA = 'rokbot-harmony-update/v1';
const RELEASES = 'harmony:releases';
const TRACKS = ['stable', 'nightly', 'dogfood'];
const MAX_PACKAGE_BYTES = 512 * 1024 * 1024;
const PACKAGE_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,190}\.(?:hap|app)$/i;
const MANIFEST_FIELDS = ['schema', 'track', 'available', 'versionName', 'versionCode', 'bundleName', 'sizeBytes',
  'sha256', 'releaseNotes', 'downloadUrl', 'appGalleryUrl', 'enterpriseInstallUrl', 'publishedAt',
  'version', 'build', 'bundleId', 'size', 'latest'];

interface HarmonyRelease {
  filename: string;
  versionName: string;
  versionCode: number;
  bundleName: string;
  sizeBytes: number;
  sha256: string;
  releaseNotes: string;
  appGalleryUrl: string;
  enterpriseInstallUrl: string;
  publishedAt: string;
}

function installLink(raw: string | null, storeTarget: string): string {
  if (!raw?.trim()) return '';
  const url = URL.parse(raw);
  if (!url || raw.length > 2048 || url.username || url.password || (url.protocol !== 'https:' &&
      (url.protocol !== 'store:' || url.host + url.pathname !== storeTarget))) throw badRequest('invalid installation URL');
  return url.toString();
}

function updateDir(db: HostDatabase) {
  return path.join(db.dataDir, 'harmony-updates');
}

function signingKey(db: HostDatabase) {
  const dir = updateDir(db);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const filename = path.join(dir, 'signing-p256.pem');
  if (!fs.existsSync(filename)) {
    const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const temp = path.join(dir, 'signing-' + randomUUID() + '.tmp');
    try {
      fs.writeFileSync(temp, privateKey.export({ type: 'pkcs8', format: 'pem' }), { flag: 'wx', mode: 0o600 });
      // Publish the complete key without replacing a key created by another process.
      try {
        fs.linkSync(temp, filename);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
    } finally {
      fs.rmSync(temp, { force: true });
    }
  }
  return createPrivateKey(fs.readFileSync(filename));
}

function releases(db: HostDatabase) {
  return db.getJsonScope<Record<string, HarmonyRelease>>(RELEASES, {});
}

export async function publishHarmonyUpdate(req: IncomingMessage, url: URL, db: HostDatabase): Promise<HarmonyRelease> {
  const q = url.searchParams;
  const filename = q.get('filename') ?? '';
  const versionName = (q.get('versionName') ?? '').trim();
  const versionCode = Number(q.get('versionCode'));
  const bundleName = q.get('bundleName') ?? 'dev.rokbot.local';
  const track = q.get('track') ?? 'stable';
  if (!PACKAGE_NAME.test(filename) || !versionName || versionName.length > 64 || /[\x00-\x1f\x7f]/.test(versionName) ||
      !Number.isSafeInteger(versionCode) || versionCode <= 0 || !/^[A-Za-z]\w*(?:\.\w+)+$/.test(bundleName) ||
      bundleName.length > 128 || !TRACKS.includes(track)) throw badRequest('invalid HarmonyOS release metadata');
  if (Number(req.headers['content-length']) > MAX_PACKAGE_BYTES) throw new HttpError(413, 'HarmonyOS package is too large');
  const appGalleryUrl = installLink(q.get('appGalleryUrl'), 'appgallery.huawei.com/app/detail');
  const enterpriseInstallUrl = installLink(q.get('enterpriseInstallUrl'), 'enterprise/manifest');
  const releaseNotes = (q.get('releaseNotes') ?? '').slice(0, 8192);
  const dir = updateDir(db);
  signingKey(db);
  const temp = path.join(dir, randomUUID() + '.part');
  const hash = createHash('sha256');
  let sizeBytes = 0;
  try {
    await pipeline(req, new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        sizeBytes += chunk.length;
        if (sizeBytes > MAX_PACKAGE_BYTES) return callback(new HttpError(413, 'HarmonyOS package is too large'));
        hash.update(chunk);
        callback(null, chunk);
      },
    }), fs.createWriteStream(temp, { flags: 'wx', mode: 0o600 }));
    if (sizeBytes === 0) throw badRequest('empty HarmonyOS package');
    const sha256 = hash.digest('hex');
    const artifact = path.join(dir, sha256);
    if (!fs.existsSync(artifact)) fs.renameSync(temp, artifact);
    const release = { filename, versionName, versionCode, bundleName, sizeBytes, sha256, releaseNotes,
      appGalleryUrl, enterpriseInstallUrl, publishedAt: new Date().toISOString() };
    const previous = releases(db);
    const updated = { ...previous, [track]: release };
    db.setJsonScope(RELEASES, updated);
    const oldSha = previous[track]?.sha256;
    if (oldSha && !Object.values(updated).some((row) => row.sha256 === oldSha)) {
      try {
        fs.rmSync(path.join(dir, oldSha), { force: true });
      } catch {
        // A download can still hold the previous artifact open.
      }
    }
    return release;
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

export function listHarmonyReleases(db: HostDatabase) {
  return releases(db);
}

export function handleHarmonyUpdate(
  req: IncomingMessage, res: ServerResponse, url: URL, origin: string, db: HostDatabase,
): boolean {
  const feed = /^\/local\/updates\/harmony(?:-(stable|nightly|dogfood))?\.json$/.exec(url.pathname);
  if (feed && req.method === 'GET') {
    const track = feed[1] ?? 'stable';
    const release = releases(db)[track];
    const latest = release ? { ...release, version: release.versionName, build: String(release.versionCode),
      bundleId: release.bundleName, size: release.sizeBytes,
      downloadUrl: `${origin}/local/updates/files/harmony/${release.sha256}-${encodeURIComponent(release.filename)}` } : null;
    const manifest = { schema: SCHEMA, track, available: Boolean(latest), ...latest, latest };
    const key = signingKey(db);
    const publicKey = createPublicKey(key);
    sendJson(res, 200, {
      ...manifest,
      signatureAlgorithm: 'ecdsa-p256-sha256',
      publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }),
      publicKeySpkiBase64: publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
      signature: sign('sha256', Buffer.from(JSON.stringify(manifest, MANIFEST_FIELDS)), key).toString('base64'),
    }, { 'Cache-Control': 'no-store' });
    return true;
  }
  const file = /^\/local\/updates\/files\/harmony\/([a-f0-9]{64})-([^/]+)$/.exec(url.pathname);
  if (file && (req.method === 'GET' || req.method === 'HEAD')) {
    const release = Object.values(releases(db)).find((row) => row.sha256 === file[1] && row.filename === file[2]);
    if (!release) throw notFound('HarmonyOS release not found');
    serveRangeFile(req, res, { absPath: path.join(updateDir(db), release.sha256), size: release.sizeBytes,
      contentType: 'application/octet-stream', name: release.filename, disposition: 'attachment', etag: `"${release.sha256}"` });
    return true;
  }
  return false;
}
