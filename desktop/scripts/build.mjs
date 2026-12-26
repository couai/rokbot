import { build } from 'esbuild';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const isRelease = process.argv.includes('--release');

async function ensureMacIcns(logoDir) {
  const icnsPath = path.join(logoDir, 'rokbot-icon-mac.icns');
  try {
    const st = await fs.stat(icnsPath);
    if (st.size > 0) return;
  } catch {
    // Missing: generate on macOS from 1024px source icon
  }
  if (process.platform !== 'darwin') return;
  const candidates = [
    path.join(logoDir, 'rokbot-icon-mac-1024.png'),
    path.join(logoDir, 'rokbot-icon-1024.png'),
  ];
  let sourcePng = null;
  for (const c of candidates) {
    try {
      await fs.stat(c);
      sourcePng = c;
      break;
    } catch {
      // continue
    }
  }
  if (!sourcePng) return;
  const iconsetDir = path.join('/tmp', `rokbot-build-icon-${process.pid}.iconset`);
  await fs.rm(iconsetDir, { recursive: true, force: true });
  await fs.mkdir(iconsetDir, { recursive: true });
  const sizes = [
    [16, 'icon_16x16.png'],
    [32, 'icon_16x16@2x.png'],
    [32, 'icon_32x32.png'],
    [64, 'icon_32x32@2x.png'],
    [128, 'icon_128x128.png'],
    [256, 'icon_128x128@2x.png'],
    [256, 'icon_256x256.png'],
    [512, 'icon_256x256@2x.png'],
    [512, 'icon_512x512.png'],
    [1024, 'icon_512x512@2x.png'],
  ];
  try {
    for (const [px, name] of sizes) {
      await execFileAsync('sips', ['-z', String(px), String(px), sourcePng, '--out', path.join(iconsetDir, name)]);
    }
    await execFileAsync('iconutil', ['-c', 'icns', iconsetDir, '-o', icnsPath]);
    console.log('Generated desktop/assets/logo/rokbot-icon-mac.icns');
  } finally {
    await fs.rm(iconsetDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function ensureWinIco(logoDir) {
  const icoPath = path.join(logoDir, 'rokbot-icon-win.ico');
  const entries = [
    [16, 'rokbot-icon-16.png'],
    [24, 'rokbot-icon-24.png'],
    [32, 'rokbot-icon-32.png'],
    [48, 'rokbot-icon-48.png'],
    [64, 'rokbot-icon-64.png'],
    [128, 'rokbot-icon-128.png'],
    [256, 'rokbot-icon-256.png'],
  ];
  const images = [];
  let maxSrcMtime = 0;
  for (const [px, name] of entries) {
    const p = path.join(logoDir, name);
    try {
      const st = await fs.stat(p);
      maxSrcMtime = Math.max(maxSrcMtime, st.mtimeMs);
      images.push({ px, data: await fs.readFile(p) });
    } catch {
      // skip missing icon size
    }
  }
  if (images.length === 0) return;
  try {
    const st = await fs.stat(icoPath);
    if (st.size > 0 && st.mtimeMs >= maxSrcMtime) return;
  } catch {
    // Missing: regenerate
  }
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type: ICO
  header.writeUInt16LE(images.length, 4);
  const dir = Buffer.alloc(16 * images.length);
  let offset = header.length + dir.length;
  images.forEach((img, idx) => {
    const base = idx * 16;
    dir.writeUInt8(img.px >= 256 ? 0 : img.px, base + 0); // width (0 = 256)
    dir.writeUInt8(img.px >= 256 ? 0 : img.px, base + 1); // height (0 = 256)
    dir.writeUInt8(0, base + 2); // palette colors
    dir.writeUInt8(0, base + 3); // reserved
    dir.writeUInt16LE(1, base + 4); // planes
    dir.writeUInt16LE(32, base + 6); // bpp
    dir.writeUInt32LE(img.data.length, base + 8); // size
    dir.writeUInt32LE(offset, base + 12); // offset
    offset += img.data.length;
  });
  await fs.writeFile(icoPath, Buffer.concat([header, dir, ...images.map((i) => i.data)]));
  console.log(`Generated desktop/assets/logo/rokbot-icon-win.ico (${images.length} sizes)`);
}

async function copyDir(src, dst) {
  await fs.mkdir(dst, { recursive: true });
  const entries = await fs.readdir(src, { withFileTypes: true });
  for (const entry of entries) {
    const s = path.join(src, entry.name);
    const d = path.join(dst, entry.name);
    if (entry.isDirectory()) {
      await copyDir(s, d);
    } else if (entry.isFile()) {
      await fs.copyFile(s, d);
    }
  }
}

async function run() {
  const distDir = path.join(root, 'dist');
  await fs.mkdir(path.join(distDir, 'main'), { recursive: true });
  await fs.mkdir(path.join(distDir, 'preload'), { recursive: true });

  await Promise.all([
    build({
      entryPoints: [path.join(root, 'src/main/index.ts')],
      outfile: path.join(distDir, 'main/index.cjs'),
      bundle: true,
      platform: 'node',
      format: 'cjs',
      target: 'node22',
      external: ['electron', 'original-fs'],
      sourcemap: !isRelease,
      minify: isRelease,
    }),
    build({
      entryPoints: [path.join(root, 'src/preload/index.ts')],
      outfile: path.join(root, 'dist/preload/index.cjs'),
      bundle: true,
      platform: 'node',
      format: 'cjs',
      target: 'node22',
      external: ['electron', 'original-fs'],
      sourcemap: !isRelease,
      minify: isRelease,
    }),
    build({
      entryPoints: [path.join(root, 'src/preload/toast-preload.ts')],
      outfile: path.join(root, 'dist/preload/toast-preload.cjs'),
      bundle: true,
      platform: 'node',
      format: 'cjs',
      target: 'node22',
      external: ['electron', 'original-fs'],
      sourcemap: !isRelease,
      minify: isRelease,
    }),
    build({
      entryPoints: [path.join(root, 'src/preload/setup-preload.ts')],
      outfile: path.join(root, 'dist/preload/setup-preload.cjs'),
      bundle: true,
      platform: 'node',
      format: 'cjs',
      target: 'node22',
      external: ['electron', 'original-fs'],
      sourcemap: !isRelease,
      minify: isRelease,
    }),
  ]);

  // Bundle Android's canonical VNC embed bridge HTML so Electron subframes
  // get full noVNC chrome hiding + live setViewOnly/clipboard/focus control on Legacy Host.
  const vncBridgeSrc = path.resolve(
    root,
    '..',
    'android',
    'app',
    'src',
    'main',
    'assets',
    'vnc_embed_bridge.html',
  );
  const vncBridgeDst = path.join(distDir, 'main', 'vnc_embed_bridge.html');
  await fs.copyFile(vncBridgeSrc, vncBridgeDst);
  console.log('Copied vnc_embed_bridge.html -> desktop/dist/main/vnc_embed_bridge.html');

  // Copy logos and notification sounds from @rokbot/design-tokens into desktop/assets.
  const tokensAssets = path.resolve(root, '..', 'packages', 'design-tokens', 'assets');
  const localAssets = path.join(root, 'assets');
  await copyDir(tokensAssets, localAssets);
  await ensureMacIcns(path.join(localAssets, 'logo'));
  await ensureWinIco(path.join(localAssets, 'logo'));

  // Bundle platform-appropriate rokbot-tailcat sidecar binary cleanly.
  const buildTarget = (process.env.ROKBOT_BUILD_TARGET || '').trim().toLowerCase();
  const destBinDir = path.join(localAssets, 'bin');
  const destMacBinPath = path.join(destBinDir, 'rokbot-tailcat');
  const destWinBinPath = path.join(destBinDir, 'rokbot-tailcat.exe');
  const destMacCuaHelperPath = path.join(destBinDir, 'rokbot-cua-helper');
  if (buildTarget === 'win') {
    await fs.rm(destMacBinPath, { force: true }).catch(() => {});
    await fs.rm(destMacCuaHelperPath, { force: true }).catch(() => {});
    const winCandidates = [
      process.env.ROKBOT_TAILCAT_WIN_BIN || '',
      path.join(root, 'build', 'tailcat-win', 'rokbot-tailcat.exe'),
    ].filter(Boolean);
    for (const candidate of winCandidates) {
      try {
        const st = await fs.stat(candidate);
        if (st.isFile() && st.size > 0) {
          await fs.mkdir(destBinDir, { recursive: true });
          await fs.copyFile(candidate, destWinBinPath);
          console.log(`Bundled Windows rokbot-tailcat.exe from ${candidate} -> desktop/assets/bin/rokbot-tailcat.exe`);
          break;
        }
      } catch {
        // try next candidate
      }
    }
  } else if (buildTarget === 'linux') {
    await fs.rm(destMacBinPath, { force: true }).catch(() => {});
    await fs.rm(destWinBinPath, { force: true }).catch(() => {});
    await fs.rm(destMacCuaHelperPath, { force: true }).catch(() => {});
  } else if (process.platform === 'darwin') {
    await fs.rm(destWinBinPath, { force: true }).catch(() => {});
    const tailcatCandidates = [
      process.env.ROKBOT_TAILCAT_BIN || '',
      path.join(root, 'build', 'tailcat-mac', 'rokbot-tailcat'),
      '/Applications/RokBot.app/Contents/Resources/rokbot-tailcat',
    ].filter(Boolean);
    for (const candidate of tailcatCandidates) {
      try {
        const st = await fs.stat(candidate);
        if (st.isFile() && st.size > 0) {
          await fs.mkdir(destBinDir, { recursive: true });
          await fs.copyFile(candidate, destMacBinPath);
          await fs.chmod(destMacBinPath, 0o755);
          console.log(`Bundled rokbot-tailcat from ${candidate} -> desktop/assets/bin/rokbot-tailcat`);
          break;
        }
      } catch {
        // try next candidate
      }
    }
    // Compile native macOS ScreenCaptureKit + AXUIElement CUA helper when swiftc is available.
    const helperSrc = path.join(root, 'native', 'macos-cua-helper', 'RokBotCuaHelper.swift');
    try {
      const srcStat = await fs.stat(helperSrc);
      let needsCompile = true;
      try {
        const binStat = await fs.stat(destMacCuaHelperPath);
        if (binStat.isFile() && binStat.mtimeMs >= srcStat.mtimeMs) needsCompile = false;
      } catch {
        needsCompile = true;
      }
      if (needsCompile) {
        await fs.mkdir(destBinDir, { recursive: true });
        await execFileAsync(
          'swiftc',
          [
            '-O',
            '-framework', 'ScreenCaptureKit',
            '-framework', 'CoreGraphics',
            '-framework', 'ApplicationServices',
            '-framework', 'AppKit',
            '-framework', 'ImageIO',
            '-framework', 'UniformTypeIdentifiers',
            helperSrc,
            '-o', destMacCuaHelperPath,
          ],
        );
        await fs.chmod(destMacCuaHelperPath, 0o755);
        console.log('Compiled macOS ScreenCaptureKit CUA helper -> desktop/assets/bin/rokbot-cua-helper');
      }
    } catch (err) {
      console.warn('[build] Skipping macOS rokbot-cua-helper compilation:', err instanceof Error ? err.message : String(err));
    }
  }

  // Copy built web-ui dist when available; otherwise fall back to stub-web.
  const webUiDist = path.resolve(root, '..', 'packages', 'web-ui', 'dist');
  const destWebDist = path.join(root, 'web-dist');
  await fs.rm(destWebDist, { recursive: true, force: true });
  try {
    const st = await fs.stat(webUiDist);
    if (!st.isDirectory()) {
      throw new Error(`${webUiDist} is not a directory`);
    }
    await copyDir(webUiDist, destWebDist);
    console.log('Copied @rokbot/web-ui dist -> desktop/web-dist');
  } catch (err) {
    if (isRelease) {
      throw new Error(
        `Missing @rokbot/web-ui dist at ${webUiDist}. Build @rokbot/web-ui before running desktop release build.`,
        { cause: err },
      );
    }
    await copyDir(path.join(root, 'stub-web'), destWebDist);
    console.log('Using stub-web -> desktop/web-dist (packages/web-ui/dist not built yet)');
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
