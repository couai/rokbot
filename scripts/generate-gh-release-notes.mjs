#!/usr/bin/env node
/**
 * Generates SHA256SUMS.txt and bilingual (English + 简体中文) GitHub Release notes
 * for complete multi-platform RokBot installers.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const INSTALLER_EXTENSIONS = [
  '.dmg',
  '.zip',
  '.exe',
  '.appimage',
  '.deb',
  '.apk',
  '.ipa',
  '.tar.gz',
  '.asar.gz',
];

export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function isInstallerFile(fileName) {
  const lower = fileName.toLowerCase();
  if (lower === 'sha256sums.txt' || lower.endsWith('.blockmap') || lower.endsWith('.idsig')) return false;
  return INSTALLER_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

export function classifyArtifact(fileName) {
  const lower = fileName.toLowerCase();
  if (lower.includes('mac') || lower.endsWith('.dmg')) return 'macOS';
  if (lower.includes('win') || lower.endsWith('.exe') || lower.endsWith('.asar.gz')) return 'Windows';
  if (lower.includes('linux') || lower.endsWith('.appimage') || lower.endsWith('.deb')) return 'Linux';
  if (lower.includes('android') || lower.endsWith('.apk')) return 'Android';
  if (lower.includes('ios') || lower.endsWith('.ipa')) return 'iOS';
  if (lower.includes('web') || lower.includes('host') || lower.includes('box-native') || lower.includes('rokbot-box-')) return 'Web & Host';
  return 'Other';
}

export function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  const buf = fs.readFileSync(filePath);
  hash.update(buf);
  return hash.digest('hex');
}

export function scanArtifacts(artifactsDir) {
  if (!fs.existsSync(artifactsDir)) return [];
  const entries = fs.readdirSync(artifactsDir, { withFileTypes: true });
  const results = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (!isInstallerFile(entry.name)) continue;
    const fullPath = path.join(artifactsDir, entry.name);
    const stat = fs.statSync(fullPath);
    results.push({
      name: entry.name,
      platform: classifyArtifact(entry.name),
      size: stat.size,
      sizeHuman: formatBytes(stat.size),
      sha256: sha256File(fullPath),
    });
  }
  results.sort((a, b) => a.name.localeCompare(b.name));
  return results;
}

const PLATFORM_ORDER = ['macOS', 'Windows', 'Linux', 'Android', 'iOS', 'Web & Host', 'Other'];

export function buildSha256Sums(artifacts) {
  return artifacts.map((a) => `${a.sha256}  ${a.name}`).join('\n') + (artifacts.length ? '\n' : '');
}

export function buildReleaseMarkdown({ tag, notes = '', artifacts = [], repo = 'hongfaqiu/rokbot' }) {
  const releaseBaseUrl = `https://github.com/${repo}/releases/download/${tag}`;
  const groups = new Map();
  for (const a of artifacts) {
    if (!groups.has(a.platform)) groups.set(a.platform, []);
    groups.get(a.platform).push(a);
  }

  const lines = [];
  lines.push(`# RokBot ${tag}`);
  lines.push('');
  lines.push('Complete self-hosted multi-platform release packages for RokBot (native rebuild).');
  lines.push('RokBot 全新自研版本多端完整安装包。');
  lines.push('');
  if (notes && notes.trim()) {
    lines.push('## Release Notes / 更新说明');
    lines.push('');
    lines.push(notes.trim());
    lines.push('');
  }

  lines.push('## Downloads / 下载清单');
  lines.push('');
  if (artifacts.length === 0) {
    lines.push('_No installer artifacts were found in this directory._');
    lines.push('');
  } else {
    for (const platform of PLATFORM_ORDER) {
      const list = groups.get(platform);
      if (!list || list.length === 0) continue;
      lines.push(`### ${platform}`);
      lines.push('');
      lines.push('| File | Size | SHA-256 |');
      lines.push('| :--- | ---: | :--- |');
      for (const item of list) {
        const shortHash = item.sha256.slice(0, 16);
        lines.push(`| [${item.name}](${releaseBaseUrl}/${encodeURIComponent(item.name)}) | ${item.sizeHuman} | \`${shortHash}…\` |`);
      }
      lines.push('');
    }
  }

  lines.push('## Quick Installation / 安装说明');
  lines.push('');
  lines.push('- **macOS**: Open the `.dmg` and drag **RokBot** to Applications. (If unsigned, right-click → Open on first launch, or run `xattr -cr /Applications/RokBot.app`.)');
  lines.push('- **Windows**: Run the `*-setup.exe` installer wizard, or extract the portable `.zip`.');
  lines.push('- **Linux**: Run `chmod +x *.AppImage && ./RokBot-*.AppImage`, or install via `sudo dpkg -i RokBot-*.deb`.');
  lines.push('- **Android**: Install the `.apk` directly. Signed builds support seamless in-place upgrades and `RBDELTA1` delta OTA.');
  lines.push('- **iOS**: Sideload the `.ipa` using AltStore, Sideloadly, TrollStore, or your Apple Developer team signing.');
  lines.push('- **Web & Host**: Extract `rokbot-host-*.tar.gz` and `rokbot-web-*.tar.gz`, or run `cd box && docker compose up -d --build`.');
  lines.push('');
  lines.push('## Links / 相关链接');
  lines.push('');
  lines.push('- Official Website / 官网: https://rokbot.cosfoc.com');
  lines.push('- CDN & Delta OTA Hub / CDN 增量更新站: https://updates.rokbot.cosfoc.com/');
  lines.push('- Full Checksums / 完整校验和: `SHA256SUMS.txt` attached to this release');
  lines.push('');
  lines.push('> Licensed under **AGPL-3.0-or-later + No Claude**. Free to self-host (copyleft for network/distributed modifications); commercial licenses available.');
  lines.push('');
  return lines.join('\n');
}

function parseArgs(argv) {
  const opts = {
    dir: null,
    tag: 'v0.0.0',
    outDir: null,
    notes: '',
    repo: 'hongfaqiu/rokbot',
  };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    const v = argv[i + 1];
    if (k === '--dir' && v) { opts.dir = path.resolve(v); i++; }
    else if (k === '--tag' && v) { opts.tag = v; i++; }
    else if (k === '--out-dir' && v) { opts.outDir = path.resolve(v); i++; }
    else if (k === '--notes' && v !== undefined) { opts.notes = v; i++; }
    else if (k === '--repo' && v) { opts.repo = v; i++; }
  }
  return opts;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.dir) {
    console.error('Usage: node scripts/generate-gh-release-notes.mjs --dir <artifacts-dir> --tag <tag> [--out-dir <dir>] [--notes <text>] [--repo <owner/repo>]');
    process.exit(2);
  }
  const outDir = opts.outDir || opts.dir;
  fs.mkdirSync(outDir, { recursive: true });
  const artifacts = scanArtifacts(opts.dir);
  const sumsText = buildSha256Sums(artifacts);
  const notesText = buildReleaseMarkdown({ tag: opts.tag, notes: opts.notes, artifacts, repo: opts.repo });
  const sumsPath = path.join(outDir, 'SHA256SUMS.txt');
  const notesPath = path.join(outDir, 'RELEASE_NOTES.md');
  fs.writeFileSync(sumsPath, sumsText, 'utf8');
  fs.writeFileSync(notesPath, notesText, 'utf8');
  console.log(`Scanned ${artifacts.length} installer artifact(s).`);
  console.log(`Wrote ${sumsPath}`);
  console.log(`Wrote ${notesPath}`);
}
