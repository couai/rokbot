import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  buildReleaseMarkdown,
  buildSha256Sums,
  classifyArtifact,
  isInstallerFile,
  mergeArtifacts,
  parseSha256Sums,
  scanArtifacts,
} from './generate-gh-release-notes.mjs';

test('isInstallerFile accepts complete installers and skips metadata', () => {
  assert.equal(isInstallerFile('RokBot-mac-arm64-v0.1.12-signed.dmg'), true);
  assert.equal(isInstallerFile('RokBot-win-x64-v0.1.12-setup.exe'), true);
  assert.equal(isInstallerFile('RokBot-linux-x64-v0.1.12.AppImage'), true);
  assert.equal(isInstallerFile('RokBot-linux-arm64-v0.1.12.deb'), true);
  assert.equal(isInstallerFile('RokBot-android-v0.1.53-release-signed.apk'), true);
  assert.equal(isInstallerFile('RokBot-ios-v0.1.41-devsigned.ipa'), true);
  assert.equal(isInstallerFile('rokbot-host-v0.1.6.tar.gz'), true);
  assert.equal(isInstallerFile('RokBot-win-x64-v0.1.12-app.asar.gz'), true);
  assert.equal(isInstallerFile('SHA256SUMS.txt'), false);
  assert.equal(isInstallerFile('foo.exe.blockmap'), false);
  assert.equal(isInstallerFile('foo.apk.idsig'), false);
  assert.equal(isInstallerFile('README.md'), false);
});

test('classifyArtifact maps platforms accurately', () => {
  assert.equal(classifyArtifact('RokBot-mac-arm64-v0.1.12-signed.dmg'), 'macOS');
  assert.equal(classifyArtifact('RokBot-win-x64-v0.1.12-setup.exe'), 'Windows');
  assert.equal(classifyArtifact('RokBot-win-x64-v0.1.12-app.asar.gz'), 'Windows');
  assert.equal(classifyArtifact('RokBot-linux-x64-v0.1.12.AppImage'), 'Linux');
  assert.equal(classifyArtifact('RokBot-android-v0.1.53-release-signed.apk'), 'Android');
  assert.equal(classifyArtifact('RokBot-ios-v0.1.41-devsigned.ipa'), 'iOS');
  assert.equal(classifyArtifact('rokbot-web-v0.1.12.tar.gz'), 'Web & Host');
  assert.equal(classifyArtifact('rokbot-host-v0.1.6.tar.gz'), 'Web & Host');
  assert.equal(classifyArtifact('rokbot-box-native-v0.1.6.tar.gz'), 'Web & Host');
  assert.equal(classifyArtifact('rokbot-box-v0.1.13.tar.gz'), 'Web & Host');
  assert.equal(classifyArtifact('rokbot-tailcat-linux-amd64.tar.gz'), 'Tailcat Helper');
  assert.equal(classifyArtifact('rokbot-tailcat-darwin-arm64.tar.gz'), 'Tailcat Helper');
  assert.equal(classifyArtifact('rokbot-tailcat-windows-amd64.zip'), 'Tailcat Helper');
});

test('scanArtifacts, buildSha256Sums, and buildReleaseMarkdown emit valid outputs', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-relnotes-test-'));
  try {
    fs.writeFileSync(path.join(dir, 'RokBot-mac-arm64-v0.1.12-signed.dmg'), 'mac-bytes');
    fs.writeFileSync(path.join(dir, 'RokBot-android-v0.1.53-release-signed.apk'), 'apk-bytes');
    fs.writeFileSync(path.join(dir, 'ignored.txt'), 'nope');
    fs.writeFileSync(path.join(dir, 'RokBot-android-v0.1.53-release-signed.apk.idsig'), 'sig');

    const items = scanArtifacts(dir);
    assert.equal(items.length, 2);
    const sums = buildSha256Sums(items);
    assert.match(sums, /^[a-f0-9]{64}  RokBot-android-v0\.1\.53-release-signed\.apk$/m);
    assert.match(sums, /^[a-f0-9]{64}  RokBot-mac-arm64-v0\.1\.12-signed\.dmg$/m);

    const md = buildReleaseMarkdown({
      tag: 'v0.1.12',
      notes: 'Mobile lightbox fix & pinned bot fix',
      artifacts: items,
      repo: 'hongfaqiu/rokbot',
    });
    assert.match(md, /# RokBot v0\.1\.12/);
    assert.match(md, /\[English\]\(#english\) · \[简体中文\]\(#简体中文\)/);
    assert.match(md, /## English/);
    assert.match(md, /### Quick Installation/);
    assert.match(md, /## 简体中文/);
    assert.match(md, /### 快速安装/);
    assert.match(md, /## Downloads \/ 下载清单/);
    assert.match(md, /### macOS/);
    assert.match(md, /### Android/);
    assert.match(md, /Mobile lightbox fix & pinned bot fix/);
    assert.match(md, /https:\/\/rokbot\.cosfoc\.com\/en\//);
    assert.match(md, /https:\/\/rokbot\.cosfoc\.com\//);
    assert.match(md, /https:\/\/testflight\.apple\.com\/join\/fkxkCeAz/);
    assert.match(md, /https:\/\/updates\.rokbot\.cosfoc\.com\//);
    assert.match(md, /SHA256SUMS\.txt/);
    assert.match(md, /AGPL-3\.0-or-later \+ No Claude/);
    assert.match(md, /cd box && docker compose pull && docker compose up -d/);
    assert.match(md, /cd box && docker compose up -d --build/);

    const splitMd = buildReleaseMarkdown({
      tag: 'v0.1.24',
      notesEn: 'English-only highlight line',
      notesZh: '仅中文更新说明行',
      artifacts: items,
      repo: 'hongfaqiu/rokbot',
    });
    const zhIndex = splitMd.indexOf('## 简体中文');
    const enIndex = splitMd.indexOf('## English');
    const enNotesIndex = splitMd.indexOf('English-only highlight line');
    const zhNotesIndex = splitMd.indexOf('仅中文更新说明行');
    const dlIndex = splitMd.indexOf('## Downloads / 下载清单');
    assert.ok(enIndex < enNotesIndex && enNotesIndex < zhIndex, 'notesEn should be inside English section');
    assert.ok(zhIndex < zhNotesIndex && zhNotesIndex < dlIndex, 'notesZh should be inside Chinese section');
    assert.equal(splitMd.indexOf('仅中文更新说明行', enIndex), zhNotesIndex);
    assert.equal(splitMd.lastIndexOf('English-only highlight line'), enNotesIndex);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('parseSha256Sums and mergeArtifacts preserve remote Apple assets and let local override', () => {
  const macSha = 'a'.repeat(64);
  const iosSha = 'b'.repeat(64);
  const oldApkSha = 'c'.repeat(64);
  const newApkSha = 'd'.repeat(64);
  const digestIosSha = 'e'.repeat(64);

  const parsed = parseSha256Sums(
    `${macSha}  RokBot-mac-arm64-v0.3.3-signed.dmg\n${oldApkSha} *RokBot-android-v0.3.3-release-signed.apk\nnot-a-hash  ignore.txt\n`,
  );
  assert.equal(parsed.get('RokBot-mac-arm64-v0.3.3-signed.dmg'), macSha);
  assert.equal(parsed.get('RokBot-android-v0.3.3-release-signed.apk'), oldApkSha);
  assert.equal(parsed.size, 2);

  const localArtifacts = [
    {
      name: 'RokBot-android-v0.3.3-release-signed.apk',
      platform: 'Android',
      size: 2048,
      sizeHuman: '2.0 KB',
      sha256: newApkSha,
    },
  ];
  const existingAssets = {
    assets: [
      { name: 'RokBot-mac-arm64-v0.3.3-signed.dmg', size: 1024 * 1024 * 120 },
      { name: 'RokBot-ios-v0.3.0-signed.ipa', size: 1024 * 1024 * 35, digest: `sha256:${digestIosSha}` },
      { name: 'RokBot-android-v0.3.3-release-signed.apk', size: 1024 },
      { name: 'SHA256SUMS.txt', size: 512 },
      { name: 'RokBot-android-v0.3.3-release-signed.apk.idsig', size: 128 },
    ],
  };
  const existingSumsText = `${macSha}  RokBot-mac-arm64-v0.3.3-signed.dmg\n${oldApkSha}  RokBot-android-v0.3.3-release-signed.apk\n`;

  const merged = mergeArtifacts(localArtifacts, { existingAssets, existingSumsText });
  assert.equal(merged.length, 3);
  const byName = new Map(merged.map((m) => [m.name, m]));
  assert.equal(byName.get('RokBot-android-v0.3.3-release-signed.apk').sha256, newApkSha);
  assert.equal(byName.get('RokBot-android-v0.3.3-release-signed.apk').size, 2048);
  assert.equal(byName.get('RokBot-mac-arm64-v0.3.3-signed.dmg').sha256, macSha);
  assert.equal(byName.get('RokBot-mac-arm64-v0.3.3-signed.dmg').sizeHuman, '120.00 MB');
  assert.equal(byName.get('RokBot-ios-v0.3.0-signed.ipa').sha256, digestIosSha);
  assert.equal(byName.get('RokBot-ios-v0.3.0-signed.ipa').platform, 'iOS');

  const sums = buildSha256Sums(merged);
  assert.match(sums, new RegExp(`^${macSha}  RokBot-mac-arm64-v0\\.3\\.3-signed\\.dmg$`, 'm'));
  assert.match(sums, new RegExp(`^${newApkSha}  RokBot-android-v0\\.3\\.3-release-signed\\.apk$`, 'm'));
  assert.match(sums, new RegExp(`^${digestIosSha}  RokBot-ios-v0\\.3\\.0-signed\\.ipa$`, 'm'));

  const sumsOnly = mergeArtifacts(localArtifacts, {
    existingSumsText: `${iosSha}  RokBot-ios-v0.3.0-signed.ipa\n`,
  });
  assert.equal(sumsOnly.length, 2);
  assert.equal(sumsOnly.find((x) => x.name === 'RokBot-ios-v0.3.0-signed.ipa').sizeHuman, '—');

  const md = buildReleaseMarkdown({
    tag: 'v0.3.3',
    artifacts: [
      { name: 'RokBot-ios-v0.3.0-signed.ipa', platform: 'iOS', size: null, sizeHuman: '—', sha256: '' },
    ],
  });
  assert.match(md, /\| \[RokBot-ios-v0\.3\.0-signed\.ipa\]\([^)]+\) \| — \| — \|/);
});
