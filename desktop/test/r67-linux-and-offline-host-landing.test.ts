import { describe, expect, it } from 'vitest';
import { renderLandingHtml } from '../../scripts/publish-cf-release.mjs';

const BASE = {
  domain: 'https://updates.rokbot.cosfoc.com',
  publishedAt: '2026-12-24T12:40:00.000Z',
  channel: 'update',
  releaseNotes: 'Linux release + offline Host notice',
  android: {
    versionName: '0.1.58',
    versionCode: 58,
    apkSize: 19419692,
    apkUrl: 'https://updates.rokbot.cosfoc.com/releases/android/v0.1.58/RokBot-android-v0.1.58-release-signed.apk',
  },
  mac: {
    version: '0.1.17',
    dmgSize: 131230000,
    dmgUrl: 'https://updates.rokbot.cosfoc.com/releases/mac/v0.1.17/RokBot-mac-arm64-v0.1.17-signed.dmg',
  },
  win: {
    version: '0.1.17',
    exeSize: 126305547,
    exeUrl: 'https://updates.rokbot.cosfoc.com/releases/win/v0.1.17/RokBot-win-x64-v0.1.17-setup.exe',
  },
  linux: {
    ok: true,
    platform: 'linux',
    arch: 'x64',
    version: '0.1.17',
    versionName: '0.1.17',
    appImageUrl: 'https://updates.rokbot.cosfoc.com/releases/linux/v0.1.17/RokBot-linux-x64-v0.1.17.AppImage',
    appImageSha256: 'a'.repeat(64),
    appImageSize: 120 * 1024 * 1024,
    debUrl: 'https://updates.rokbot.cosfoc.com/releases/linux/v0.1.17/RokBot-linux-x64-v0.1.17.deb',
    debSha256: 'b'.repeat(64),
    debSize: 95 * 1024 * 1024,
    arm64: {
      appImageUrl: 'https://updates.rokbot.cosfoc.com/releases/linux/v0.1.17/RokBot-linux-arm64-v0.1.17.AppImage',
      appImageSha256: 'c'.repeat(64),
      appImageSize: 118 * 1024 * 1024,
      debUrl: 'https://updates.rokbot.cosfoc.com/releases/linux/v0.1.17/RokBot-linux-arm64-v0.1.17.deb',
      debSha256: 'd'.repeat(64),
      debSize: 93 * 1024 * 1024,
    },
    deltas: [],
  },
  ios: {
    versionName: '0.1.46',
    versionCode: 46,
    provisioned: true,
    size: 9408120,
    ipaUrl: 'https://updates.rokbot.cosfoc.com/releases/ios/v0.1.46/RokBot-ios-v0.1.46-signed.ipa',
  },
  web: {
    version: '0.1.17',
    size: 4761301,
    downloadUrl: 'https://updates.rokbot.cosfoc.com/releases/web/v0.1.17/rokbot-web-v0.1.17.tar.gz',
  },
};

describe('renderLandingHtml (Linux + offline Host)', () => {
  it('renders Linux x64/arm64 AppImage & DEB card and hides offline Host downloads', () => {
    const html = renderLandingHtml({
      ...BASE,
      host: {
        ok: true,
        disabled: true,
        status: 'in_development',
        platform: 'host',
        message: '请使用旧版 Host，新版 Host 还在开发中，已从更新页面暂时下线。',
      },
    });

    // Linux card & links
    expect(html).toContain('id="dl-linux"');
    expect(html).toContain('RokBot-linux-x64-v0.1.17.AppImage');
    expect(html).toContain('RokBot-linux-x64-v0.1.17.deb');
    expect(html).toContain('RokBot-linux-arm64-v0.1.17.AppImage');
    expect(html).toContain('RokBot-linux-arm64-v0.1.17.deb');
    expect(html).toContain('linux.json');
    expect(html).toContain("href: '#dl-linux'");

    // Offline Host notices
    expect(html).toContain('请使用旧版 Host');
    expect(html).toContain('开发中');
    expect(html).toContain('暂未开放下载（开发中）');

    // No active download links or install scripts for new Host
    expect(html).not.toContain('install-host.sh');
    expect(html).not.toContain('rokbot-host-');
    expect(html).not.toContain('host.json');
    expect(html).not.toContain('Host v');
  });

  it('restores Host section and download card when Host is online', () => {
    const html = renderLandingHtml({
      ...BASE,
      host: {
        ok: true,
        version: '0.1.12',
        size: 5900000,
        downloadUrl: 'https://updates.rokbot.cosfoc.com/releases/host/v0.1.12/rokbot-host-v0.1.12.tar.gz',
        installScriptUrl: 'https://updates.rokbot.cosfoc.com/install-host.sh',
        sha256: 'e'.repeat(64),
      },
    });

    expect(html).toContain('Host v0.1.12');
    expect(html).toContain('install-host.sh');
    expect(html).toContain('rokbot-host-v0.1.12.tar.gz');
    expect(html).toContain('host.json');
    expect(html).not.toContain('暂未开放下载（开发中）');
  });
});
