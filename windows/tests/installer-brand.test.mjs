import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

// brand.go, paint.go and wizard*.go are Windows-only Go files that import
// user32/gdi32, so a non-Windows host can neither run nor import them. These
// tests read the sources and keep them consistent with brand_shared.go, the
// palette and wording the reviewer-facing contract lists.

const windowsRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const installerDir = path.join(windowsRoot, 'installer');
const read = name => readFile(path.join(installerDir, name), 'utf8');

const WINDOWS_ONLY_SOURCES = ['brand.go', 'paint.go', 'wizard.go', 'wizard_paint.go'];

test('the Windows wizard palette matches the shared contract in brand_shared.go', async () => {
  const shared = await read('brand_shared.go');
  const brand = await read('brand.go');

  const palette = {};
  for (const [, role, hex] of shared.matchAll(/"(\w+)":\s+"#([0-9a-f]{6})"/g)) palette[role] = hex;
  assert.ok(Object.keys(palette).length >= 10, 'brand_shared.go should list every palette role');
  assert.equal(palette.Ink, '1b1f29');
  assert.equal(palette.Sky, '38bdf8');
  assert.equal(palette.Paper, 'ffffff');

  // brand.go declares brand<Role> = rgb(0xr, 0xg, 0xb); compare channels.
  const declared = {};
  for (const [, role, r, g, b] of brand.matchAll(/brand(\w+)\s*=\s*rgb\(0x([0-9a-f]{2}),\s*0x([0-9a-f]{2}),\s*0x([0-9a-f]{2})\)/g)) {
    declared[role] = `${r}${g}${b}`;
  }
  assert.deepEqual(Object.keys(declared).sort(), Object.keys(palette).sort());
  for (const [role, hex] of Object.entries(palette)) {
    assert.equal(declared[role], hex, `brand${role} drifted from #${hex}`);
  }
});

test('the install wizard is a branded screen, not the stock grey dialog', async () => {
  const wizard = await read('wizard.go');
  const paint = await read('wizard_paint.go');

  // Branded chrome: painted background, sidebar and a heading badge.
  assert.match(wizard, /case wmPaint:/);
  assert.match(wizard, /wmEraseBkgnd/);
  assert.match(wizard, /w\.banner = banner\(dc, dpi\)/);
  assert.match(wizard, /w\.badge = brandIcon\(dc, badgeSize\)/);
  assert.match(paint, /bitBlt\.Call\(dc, 0, 0, uintptr\(bannerW\)/);

  // Owner-drawn primary and secondary buttons and a custom progress bar, so the
  // wizard does not fall back to the grey Win32 button face.
  assert.equal((wizard.match(/bsOwnerDraw/g) ?? []).length >= 5, true);
  assert.match(wizard, /case wmDrawItem:/);
  assert.match(paint, /func \(w \*wizardState\) drawButton/);
  assert.match(paint, /func \(w \*wizardState\) drawProgress/);
  assert.match(paint, /brandSky\)/);

  // Three visible steps and a finish page with an explicit launch opt-in.
  for (const word of ['选择位置', '安装文件', '完成']) assert.ok(paint.includes(word), `steps should mention ${word}`);
  assert.match(wizard, /立即启动 RokBot/);
  assert.match(wizard, /Launch RokBot now/);

  // Window title is the product, and the folder is still changeable before install.
  assert.match(wizard, /text\("安装 RokBot", "Install RokBot"\)/);
  assert.match(wizard, /browseForInstallFolder/);
});

test('the progress window and the uninstaller reuse the brand surfaces', async () => {
  const wizard = await read('wizard.go');
  const progress = wizard.slice(wizard.indexOf('func showAsyncProgress'));
  assert.ok(progress.length > 0, 'showAsyncProgress should exist');

  // The window shown during non-wizard installs and uninstalls paints the paper
  // background, the brand mark and a sky accent bar instead of stock grey.
  assert.match(progress, /brandIcon\(hdc, scale\(28\)\)/);
  assert.match(progress, /createSolidBrush\.Call\(uintptr\(brandPaper\)\)/);
  assert.match(progress, /createSolidBrush\.Call\(uintptr\(brandSky\)\)/);
  assert.match(progress, /setTextColor\.Call\(wParam, uintptr\(brandInk\)\)/);

  // The same executable is installed as the uninstaller, so its icon resource is
  // the record the shell shows; the resolver loads resource id 1 (the group icon).
  assert.match(wizard, /icon, _, _ := loadIconW\.Call\(hInstance, 1\)/);
  assert.match(wizard, /RokBotLocalProgressWindow/);
});

test('the Windows-only sources stay free of the stock grey dialog colours for new chrome', async () => {
  const sources = await Promise.all(WINDOWS_ONLY_SOURCES.map(read));
  const joined = sources.join('\n');
  // colorBtnFace is still the documented system constant list entry, but the
  // wizard must not paint its window or labels with it any more.
  const wizard = await read('wizard.go');
  assert.equal(/hbrBackground: syscall\.Handle\(colorBtnFace \+ 1\)/.test(wizard), false);
  assert.equal(/getSysColorBrush\.Call\(colorBtnFace\)/.test(wizard), false);
  assert.ok(joined.includes('brandPaper'));
});

test('wizard.go calls Win32 RedrawWindow with 4 args and prompts before closing a running app', async () => {
  const wizard = await read('wizard.go');
  const main = await read('main.go');

  const calls = wizard.match(/redrawWindow\.Call\(.+/g) ?? [];
  assert.ok(calls.length >= 6, 'wizard.go should call redrawWindow.Call for progress, phase, hover, and checkbox updates');
  for (const call of calls) {
    assert.equal(call.split(',').length, 4, `RedrawWindow expects 4 args, found ${call}`);
  }
  assert.match(wizard, /redrawWindow\.Call\(w\.hwnd,\s*0,\s*0,\s*rdwInvalidate\|rdwErase\|rdwUpdNow\|rdwAll\)/);

  assert.match(wizard, /running := inUse\(chosenDir\)/);
  assert.match(wizard, /自动关闭当前运行的 RokBot 应用/);
  assert.match(wizard, /automatically close the running RokBot app/);
  assert.match(main, /正在关闭运行中的 RokBot/);
});
