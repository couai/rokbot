import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

/**
 * electron-builder afterPack hook for Windows:
 * Injects the rounded RGBA RokBot icon and VersionInfo into win-unpacked/RokBot.exe
 * directly via pure-JS `resedit` so no Wine installation is needed on macOS.
 */
export default async function afterPackWin(context) {
  if (context.electronPlatformName !== 'win32') return;

  const productName = context.packager.appInfo.productFilename || 'RokBot';
  const version = context.packager.appInfo.version || '0.1.4';
  const exePath = path.join(context.appOutDir, `${productName}.exe`);
  const projectDir = context.packager.projectDir;
  const icoPath = path.join(projectDir, 'assets', 'logo', 'rokbot-icon-win.ico');

  try {
    await fs.access(exePath);
    await fs.access(icoPath);
  } catch (err) {
    console.warn(`[after-pack-win] Skipping PE patch (missing file): ${err?.message || err}`);
    return;
  }

  let ResEdit;
  try {
    ResEdit = require('resedit');
  } catch {
    // Fallback to nested app-builder-lib pnpm location
    const nested = require.resolve('resedit', {
      paths: [
        path.join(projectDir, 'node_modules', 'electron-builder'),
        path.join(projectDir, 'node_modules', 'app-builder-lib'),
      ],
    });
    ResEdit = require(nested);
  }

  const exeBuf = await fs.readFile(exePath);
  const icoBuf = await fs.readFile(icoPath);

  const exe = ResEdit.NtExecutable.from(exeBuf, { ignoreCert: true });
  const res = ResEdit.NtExecutableResource.from(exe);

  const iconFile = ResEdit.Data.IconFile.from(icoBuf);
  ResEdit.Resource.IconGroupEntry.replaceIconsForResource(
    res.entries,
    1,
    1033,
    iconFile.icons.map((icon) => icon.data),
  );

  // Also replace any alternate icon group IDs Electron may ship (e.g., 101)
  for (const group of ResEdit.Resource.IconGroupEntry.fromEntries(res.entries)) {
    if (group.id !== 1) {
      ResEdit.Resource.IconGroupEntry.replaceIconsForResource(
        res.entries,
        group.id,
        group.lang,
        iconFile.icons.map((icon) => icon.data),
      );
    }
  }

  const parts = version.split('-')[0].split('.').map((n) => Number.parseInt(n, 10) || 0);
  const [maj = 0, min = 1, pat = 4, bld = 0] = parts;

  const viList = ResEdit.Resource.VersionInfo.fromEntries(res.entries);
  const vi = viList[0] ?? ResEdit.Resource.VersionInfo.createEmpty();
  vi.setFileVersion(maj, min, pat, bld, 1033);
  vi.setProductVersion(maj, min, pat, bld, 1033);
  vi.setStringValues(
    { lang: 1033, codepage: 1200 },
    {
      ProductName: 'RokBot',
      FileDescription: 'RokBot Desktop',
      CompanyName: 'RokBot Contributors',
      InternalName: 'RokBot',
      OriginalFilename: 'RokBot.exe',
      LegalCopyright: 'Copyright © 2026 RokBot Contributors',
    },
  );
  vi.outputToResourceEntries(res.entries);

  res.outputResource(exe);
  const outBuf = Buffer.from(exe.generate());
  await fs.writeFile(exePath, outBuf);
  console.log(
    `[after-pack-win] Patched ${path.basename(exePath)} with rounded icon (${iconFile.icons.length} sizes) & VersionInfo v${version}`,
  );

  // Prune unused Chromium locale .pak packs to shrink installer payload (~40 MB faster extraction/copy).
  const localesDir = path.join(context.appOutDir, 'locales');
  const keepLocales = new Set(['en-US.pak', 'en-GB.pak', 'zh-CN.pak', 'zh-TW.pak', 'ja.pak']);
  try {
    const entries = await fs.readdir(localesDir);
    let removed = 0;
    for (const entry of entries) {
      if (entry.endsWith('.pak') && !keepLocales.has(entry)) {
        await fs.unlink(path.join(localesDir, entry)).catch(() => undefined);
        removed += 1;
      }
    }
    if (removed > 0) {
      console.log(`[after-pack-win] Pruned ${removed} unused Chromium locale packs (kept ${keepLocales.size})`);
    }
  } catch {
    // ignore if locales dir missing
  }
}
