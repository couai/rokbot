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
  if (lower.startsWith('rokbot-tailcat-')) return 'Tailcat Helper';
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

const PLATFORM_ORDER = ['macOS', 'Windows', 'Linux', 'Android', 'iOS', 'Web & Host', 'Tailcat Helper', 'Other'];

export function parseSha256Sums(text) {
  const map = new Map();
  if (!text) return map;
  for (const line of String(text).split(/\r?\n/)) {
    const m = /^([a-fA-F0-9]{64})\s+\*?(.+)$/.exec(line.trim());
    if (!m) continue;
    map.set(m[2].trim(), m[1].toLowerCase());
  }
  return map;
}

export function mergeArtifacts(localArtifacts, { existingAssets = [], existingSumsText = '' } = {}) {
  const byName = new Map(localArtifacts.map((a) => [a.name, a]));
  const sumsMap = parseSha256Sums(existingSumsText);
  const assetsList = Array.isArray(existingAssets)
    ? existingAssets
    : Array.isArray(existingAssets?.assets)
      ? existingAssets.assets
      : [];

  if (assetsList.length > 0) {
    for (const asset of assetsList) {
      if (!asset?.name || !isInstallerFile(asset.name) || byName.has(asset.name)) continue;
      const digestHash =
        typeof asset.digest === 'string' && /^sha256:[a-fA-F0-9]{64}$/.test(asset.digest)
          ? asset.digest.slice(7).toLowerCase()
          : '';
      const sha256 = sumsMap.get(asset.name) || digestHash;
      const size = Number.isFinite(asset.size) && asset.size >= 0 ? asset.size : null;
      const sizeHuman = size !== null ? formatBytes(size) : '—';
      byName.set(asset.name, {
        name: asset.name,
        platform: classifyArtifact(asset.name),
        size,
        sizeHuman,
        sha256,
      });
    }
  } else if (sumsMap.size > 0) {
    for (const [name, sha256] of sumsMap) {
      if (!isInstallerFile(name) || byName.has(name)) continue;
      byName.set(name, {
        name,
        platform: classifyArtifact(name),
        size: null,
        sizeHuman: '—',
        sha256,
      });
    }
  }

  return Array.from(byName.values()).sort((a, b) => a.name.localeCompare(b.name));
}

export function buildSha256Sums(artifacts) {
  const valid = artifacts.filter((a) => a.sha256 && /^[a-f0-9]{64}$/i.test(a.sha256));
  return valid.map((a) => `${a.sha256.toLowerCase()}  ${a.name}`).join('\n') + (valid.length ? '\n' : '');
}

export function buildReleaseMarkdown({
  tag,
  notes = '',
  notesEn = '',
  notesZh = '',
  artifacts = [],
  repo = 'hongfaqiu/rokbot',
}) {
  const releaseBaseUrl = `https://github.com/${repo}/releases/download/${tag}`;
  const groups = new Map();
  for (const a of artifacts) {
    if (!groups.has(a.platform)) groups.set(a.platform, []);
    groups.get(a.platform).push(a);
  }

  const enNotes = notesEn.trim() || notes.trim();
  const zhNotes = notesZh.trim() || notes.trim();

  const lines = [];
  lines.push(`# RokBot ${tag}`);
  lines.push('');
  lines.push('[English](#english) · [简体中文](#简体中文)');
  lines.push('');
  lines.push('---');
  lines.push('');

  // English section
  lines.push('## English');
  lines.push('');
  lines.push('Complete self-hosted multi-platform release packages for RokBot (native rebuild).');
  lines.push('');
  if (enNotes) {
    lines.push('### Release Notes');
    lines.push('');
    lines.push(enNotes);
    lines.push('');
  }
  lines.push('### Quick Installation');
  lines.push('');
  lines.push('- **macOS**: Open the `.dmg` and drag **RokBot** to Applications. (If unsigned, right-click → Open on first launch, or run `xattr -cr /Applications/RokBot.app`.)');
  lines.push('- **Windows**: Run the `*-setup.exe` installer wizard, or extract the portable `.zip`.');
  lines.push('- **Linux**: Run `chmod +x *.AppImage && ./RokBot-*.AppImage`, or install via `sudo dpkg -i RokBot-*.deb`.');
  lines.push('- **Android**: Install the `.apk` directly. Signed builds support seamless in-place upgrades and `RBDELTA1` delta OTA.');
  lines.push('- **iOS**: Join the [TestFlight Public Beta](https://testflight.apple.com/join/fkxkCeAz) for one-tap install and auto-updates, or sideload the `.ipa` using AltStore, Sideloadly, TrollStore, or your Apple Developer team signing.');
  lines.push('- **Web & Host**: Extract `rokbot-host-*.tar.gz` and `rokbot-web-*.tar.gz`, run `curl -fsSL https://updates.rokbot.cosfoc.com/install-host.sh | sh`, or deploy with Docker (`cd box && docker compose pull && docker compose up -d` for prebuilt GHCR images, or `cd box && docker compose up -d --build` to build from source).');
  lines.push('- **Tailcat Helper**: `rokbot-tailcat-<os>-<arch>.*` static P2P helper binaries (auto-downloaded by `npx rokbot tailcat install`, and baked into `ghcr.io/hongfaqiu/rokbot-host`).');
  lines.push('- **Verify Checksums**: `shasum -a 256 -c SHA256SUMS.txt`');
  lines.push('');
  lines.push('### Links & License');
  lines.push('');
  lines.push('- Official Website: https://rokbot.cosfoc.com/en/');
  lines.push('- iOS TestFlight Public Beta: https://testflight.apple.com/join/fkxkCeAz');
  lines.push('- CDN & Delta OTA Hub: https://updates.rokbot.cosfoc.com/');
  lines.push('- Full Checksums: `SHA256SUMS.txt` attached to this release');
  lines.push('');
  lines.push('> Licensed under **AGPL-3.0-or-later + No Claude**. Free to self-host (copyleft for network/distributed modifications); commercial licenses available.');
  lines.push('');
  lines.push('---');
  lines.push('');

  // Simplified Chinese section
  lines.push('## 简体中文');
  lines.push('');
  lines.push('RokBot 全新自研版本多端完整安装包，支持自托管与多端协同。');
  lines.push('');
  if (zhNotes) {
    lines.push('### 更新说明');
    lines.push('');
    lines.push(zhNotes);
    lines.push('');
  }
  lines.push('### 快速安装');
  lines.push('');
  lines.push('- **macOS**：打开 `.dmg` 并将 **RokBot** 拖入「应用程序」。如未签名，首次启动请右键点击 →「打开」，或执行 `xattr -cr /Applications/RokBot.app`。');
  lines.push('- **Windows**：运行 `*-setup.exe` 安装向导，或解压便携版 `.zip` 直接使用。');
  lines.push('- **Linux**：执行 `chmod +x *.AppImage && ./RokBot-*.AppImage`，或使用 `sudo dpkg -i RokBot-*.deb` 安装。');
  lines.push('- **Android**：直接安装 `.apk`。签名版本支持无缝覆盖升级与 `RBDELTA1` 增量 OTA。');
  lines.push('- **iOS**：推荐加入 [TestFlight 公测](https://testflight.apple.com/join/fkxkCeAz) 一键安装并自动更新，或通过 AltStore、Sideloadly、TrollStore、Apple 开发者团队签名侧载安装 `.ipa`。');
  lines.push('- **Web & Host**：解压 `rokbot-host-*.tar.gz` 与 `rokbot-web-*.tar.gz`，执行一键安装 `curl -fsSL https://updates.rokbot.cosfoc.com/install-host.sh | sh`，或使用 Docker 部署（预构建 GHCR 镜像：`cd box && docker compose pull && docker compose up -d`；源码本地构建：`cd box && docker compose up -d --build`）。');
  lines.push('- **Tailcat Helper**：`rokbot-tailcat-<os>-<arch>.*` 静态 P2P 穿透辅助二进制（`npx rokbot tailcat install` 支持自动下载并校验，同时已内置于 `ghcr.io/hongfaqiu/rokbot-host` 镜像）。');
  lines.push('- **校验文件完整性**：`shasum -a 256 -c SHA256SUMS.txt`');
  lines.push('');
  lines.push('### 相关链接与许可协议');
  lines.push('');
  lines.push('- 官方网站：https://rokbot.cosfoc.com/');
  lines.push('- iOS TestFlight 公测：https://testflight.apple.com/join/fkxkCeAz');
  lines.push('- CDN 与增量更新站：https://updates.rokbot.cosfoc.com/');
  lines.push('- 完整校验和：本 Release 附件中的 `SHA256SUMS.txt`');
  lines.push('');
  lines.push('> 基于 **AGPL-3.0-or-later + No Claude** 协议开源。支持免费自托管（网络服务/分发修改需遵守传染性开源条款）；如需商业授权请联系作者。');
  lines.push('');
  lines.push('---');
  lines.push('');

  // Shared Downloads table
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
        const hashCell = item.sha256 ? `\`${item.sha256.slice(0, 16)}…\`` : '—';
        lines.push(`| [${item.name}](${releaseBaseUrl}/${encodeURIComponent(item.name)}) | ${item.sizeHuman} | ${hashCell} |`);
      }
      lines.push('');
    }
  }

  return lines.join('\n');
}

function parseArgs(argv) {
  const opts = {
    dir: null,
    tag: 'v0.0.0',
    outDir: null,
    notes: '',
    notesEn: '',
    notesZh: '',
    notesEnFile: null,
    notesZhFile: null,
    existingAssetsJson: null,
    existingSumsFile: null,
    repo: 'hongfaqiu/rokbot',
  };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    const v = argv[i + 1];
    if (k === '--dir' && v) { opts.dir = path.resolve(v); i++; }
    else if (k === '--tag' && v) { opts.tag = v; i++; }
    else if (k === '--out-dir' && v) { opts.outDir = path.resolve(v); i++; }
    else if (k === '--notes' && v !== undefined) { opts.notes = v; i++; }
    else if (k === '--notes-en' && v !== undefined) { opts.notesEn = v; i++; }
    else if (k === '--notes-zh' && v !== undefined) { opts.notesZh = v; i++; }
    else if (k === '--notes-en-file' && v) { opts.notesEnFile = path.resolve(v); i++; }
    else if (k === '--notes-zh-file' && v) { opts.notesZhFile = path.resolve(v); i++; }
    else if (k === '--existing-assets-json' && v) { opts.existingAssetsJson = path.resolve(v); i++; }
    else if (k === '--existing-sums-file' && v) { opts.existingSumsFile = path.resolve(v); i++; }
    else if (k === '--repo' && v) { opts.repo = v; i++; }
  }
  return opts;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.dir) {
    console.error('Usage: node scripts/generate-gh-release-notes.mjs --dir <artifacts-dir> --tag <tag> [--out-dir <dir>] [--notes <text>] [--notes-en <text>] [--notes-zh <text>] [--notes-en-file <path>] [--notes-zh-file <path>] [--existing-assets-json <path>] [--existing-sums-file <path>] [--repo <owner/repo>]');
    process.exit(2);
  }
  const notesEn = opts.notesEnFile ? fs.readFileSync(opts.notesEnFile, 'utf8') : opts.notesEn;
  const notesZh = opts.notesZhFile ? fs.readFileSync(opts.notesZhFile, 'utf8') : opts.notesZh;
  const outDir = opts.outDir || opts.dir;
  fs.mkdirSync(outDir, { recursive: true });
  const localArtifacts = scanArtifacts(opts.dir);
  let existingAssets = [];
  if (opts.existingAssetsJson && fs.existsSync(opts.existingAssetsJson)) {
    const rawAssets = fs.readFileSync(opts.existingAssetsJson, 'utf8').trim();
    if (rawAssets) {
      existingAssets = JSON.parse(rawAssets);
    }
  }
  let existingSumsText = '';
  if (opts.existingSumsFile && fs.existsSync(opts.existingSumsFile)) {
    existingSumsText = fs.readFileSync(opts.existingSumsFile, 'utf8');
  }
  const artifacts = mergeArtifacts(localArtifacts, { existingAssets, existingSumsText });
  const sumsText = buildSha256Sums(artifacts);
  const notesText = buildReleaseMarkdown({
    tag: opts.tag,
    notes: opts.notes,
    notesEn,
    notesZh,
    artifacts,
    repo: opts.repo,
  });
  const sumsPath = path.join(outDir, 'SHA256SUMS.txt');
  const notesPath = path.join(outDir, 'RELEASE_NOTES.md');
  fs.writeFileSync(sumsPath, sumsText, 'utf8');
  fs.writeFileSync(notesPath, notesText, 'utf8');
  console.log(`Scanned ${localArtifacts.length} local artifact(s); merged total ${artifacts.length} installer artifact(s).`);
  console.log(`Wrote ${sumsPath}`);
  console.log(`Wrote ${notesPath}`);
}
