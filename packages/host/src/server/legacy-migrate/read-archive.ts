import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { badRequest } from '../../util/http.js';
import { extractTarFileToDir } from '../../util/tar.js';
import { parseZipBuffer } from '../../util/zip.js';
import { isPlainObject, type LegacyHostMigrationBundle } from './bundle.js';
import { parseLegacyDataDirectory } from './read-directory.js';
import { parseLegacyBundleJson } from './read-json.js';

export async function parseLegacyArchiveFile(
  archivePath: string,
  filename: string,
  opts: { includeTranscripts?: boolean; includeAttachments?: boolean; includeUsage?: boolean } = {},
): Promise<{ bundle: LegacyHostMigrationBundle; tempDirs: string[] }> {
  const tempDirs: string[] = [];
  const lower = filename.toLowerCase();

  // Detect by magic bytes too in case filename lacks extension
  const head = Buffer.alloc(4);
  const fd = fs.openSync(archivePath, 'r');
  try {
    fs.readSync(fd, head, 0, 4, 0);
  } finally {
    fs.closeSync(fd);
  }
  const isGzip = head[0] === 0x1f && head[1] === 0x8b;
  const isZip = head[0] === 0x50 && head[1] === 0x4b && head[2] === 0x03 && head[3] === 0x04;

  if (lower.endsWith('.json') && !isGzip && !isZip) {
    const raw = JSON.parse(fs.readFileSync(archivePath, 'utf8')) as unknown;
    if (!isPlainObject(raw)) throw badRequest('迁移 JSON 必须是对象');
    return { bundle: parseLegacyBundleJson(raw), tempDirs };
  }

  if (isGzip || lower.endsWith('.tar.gz') || lower.endsWith('.tgz') || lower.endsWith('.tar')) {
    const extractDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-tgz-extract-'));
    tempDirs.push(extractDir);
    await extractTarFileToDir(archivePath, extractDir);
    const bundle = await parseLegacyDataDirectory(extractDir, {
      ...opts,
      sourceKind: 'archive-tgz',
      tempDirsToCleanup: tempDirs,
    });
    return { bundle, tempDirs };
  }

  if (isZip || lower.endsWith('.zip')) {
    const buf = fs.readFileSync(archivePath);
    const extractDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-zip-extract-'));
    tempDirs.push(extractDir);
    const entries = parseZipBuffer(buf, { maxTotalUncompressedBytes: 512 * 1024 * 1024 });
    for (const entry of entries) {
      const cleaned = entry.name.replace(/\\/g, '/').replace(/^(\.\/)+/, '').replace(/^\/+/, '');
      if (!cleaned || cleaned.split('/').includes('..')) continue;
      const target = path.resolve(extractDir, cleaned);
      if (!target.startsWith(extractDir + path.sep)) continue;
      if (entry.name.endsWith('/')) {
        fs.mkdirSync(target, { recursive: true });
      } else {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, entry.readBuffer());
      }
    }
    const bundle = await parseLegacyDataDirectory(extractDir, {
      ...opts,
      sourceKind: 'archive-zip',
      tempDirsToCleanup: tempDirs,
    });
    return { bundle, tempDirs };
  }

  // Fallback: try parsing as JSON
  try {
    const raw = JSON.parse(fs.readFileSync(archivePath, 'utf8')) as unknown;
    if (isPlainObject(raw)) {
      return { bundle: parseLegacyBundleJson(raw), tempDirs };
    }
  } catch {
    // ignore
  }
  throw badRequest('不支持的迁移文件格式，请上传 .tar.gz、.tgz、.tar、.zip 或 .json 文件');
}
