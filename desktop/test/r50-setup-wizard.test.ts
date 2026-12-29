import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildSafeKillRokBotPsScript,
  collectFiles,
  detectSetupWizardMode,
  extractDirFromExeCommand,
  isSafeRemovalDir,
  normalizeInstallDir,
  parseCliFlag,
  parseRegQueryValue,
} from '../src/main/setup-wizard.js';
import { buildSetupWizardHtml } from '../src/main/setup-wizard-html.js';

describe('R50 Embedded Electron Orbital Setup & Uninstall Wizard', () => {
  it('detects setup and uninstall CLI flags cleanly', () => {
    expect(detectSetupWizardMode(['RokBot.exe'])).toBeNull();
    expect(detectSetupWizardMode(['RokBot.exe', '--rokbot-setup'])).toBe('install');
    expect(detectSetupWizardMode(['RokBot.exe', '--rokbot-uninstall'])).toBe('uninstall');
    expect(
      parseCliFlag(['RokBot.exe', '--stage-dir="C:\\Temp\\stage"'], 'stage-dir'),
    ).toBe('C:\\Temp\\stage');
    expect(
      parseCliFlag(['RokBot.exe', '--setup-version', '0.1.4'], 'setup-version'),
    ).toBe('0.1.4');
  });

  it('normalizes install directory with case-insensitive \\RokBot deduplication', () => {
    expect(normalizeInstallDir('D:\\software')).toBe('D:\\software\\RokBot');
    expect(normalizeInstallDir('D:\\software\\')).toBe('D:\\software\\RokBot');
    expect(normalizeInstallDir('D:\\software\\rokbot')).toBe('D:\\software\\rokbot');
    expect(normalizeInstallDir('D:\\software\\RokBot\\')).toBe('D:\\software\\RokBot');
    expect(normalizeInstallDir('D:\\')).toBe('D:\\RokBot');
  });

  it('parses Windows reg.exe query output and exe commands', () => {
    const regOut = [
      'HKEY_CURRENT_USER\\Software\\8b4e2f19-6c3a-4d7e-a915-2f0c8e7d4b31',
      '    InstallLocation    REG_SZ    D:\\software\\rokbot',
      '    ShortcutName    REG_SZ    RokBot',
    ].join('\r\n');
    expect(parseRegQueryValue(regOut, 'InstallLocation')).toBe('D:\\software\\rokbot');
    expect(parseRegQueryValue(regOut, 'Missing')).toBeNull();

    expect(extractDirFromExeCommand('"D:\\software\\rokbot\\RokBot.exe" "%1"')).toBe(
      'D:\\software\\rokbot',
    );
    expect(extractDirFromExeCommand('"D:\\software\\rokbot\\RokBot.exe",0')).toBe(
      'D:\\software\\rokbot',
    );
  });

  it('protects system and root directories from post-uninstall removal', () => {
    expect(isSafeRemovalDir('D:\\')).toBe(false);
    expect(isSafeRemovalDir('C:\\Windows')).toBe(false);
    expect(isSafeRemovalDir('C:\\Program Files')).toBe(false);
    expect(isSafeRemovalDir('C:\\Users\\Alice')).toBe(false);
    expect(isSafeRemovalDir('C:\\Users\\Alice\\AppData\\Local\\Programs')).toBe(false);
    expect(isSafeRemovalDir('D:\\software\\rokbot')).toBe(true);
    expect(isSafeRemovalDir('C:\\Users\\Alice\\AppData\\Roaming\\RokBotDesktop')).toBe(true);
  });

  it('renders orbital install & uninstall wizard HTML with all 7 mascots and compact controls', () => {
    const installHtml = buildSetupWizardHtml({ mode: 'install', appIconDataUrl: 'data:image/png;base64,AAA' });
    for (const m of ['hex', 'star', 'cloud', 'square', 'heart', 'teardrop', 'blob']) {
      expect(installHtml).toContain(`data-mascot="${m}"`);
    }
    expect(installHtml).toContain('开始安装 →');
    expect(installHtml).toContain('更多安装选项');
    expect(installHtml).toContain('window.rokbotSetup.startInstall');

    const unHtml = buildSetupWizardHtml({ mode: 'uninstall', appIconDataUrl: '' });
    expect(unHtml).toContain('确认卸载');
    expect(unHtml).toContain('保留账号、聊天缓存与偏好设置');
    expect(unHtml).toContain('window.rokbotSetup.startUninstall');
  });

  it.each(['install', 'uninstall'] as const)('uses an inner border on the %s wizard panel without a drop shadow', (mode) => {
    const html = buildSetupWizardHtml({ mode, appIconDataUrl: '' });
    const shell = html.match(/^\s*\.shell\s*\{([^}]+)\}/m)?.[1] ?? '';
    expect(shell).toContain('border: 1px solid var(--border);');
    expect(shell).not.toMatch(/\bbox-shadow\s*:|drop-shadow\(/);
  });

  it('includes strict CSP meta tag and window.rokbotSetup guard in generated HTML', () => {
    const html = buildSetupWizardHtml({ mode: 'install', appIconDataUrl: 'data:image/png;base64,AAA' });
    expect(html).toContain('http-equiv="Content-Security-Policy"');
    expect(html).toContain("default-src 'none'");
    expect(html).toContain('if (!window.rokbotSetup)');
  });

  it('collects mock resources/app.asar as a single intact file entry', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rokbot-asar-test-'));
    try {
      const resourcesDir = path.join(tmpDir, 'resources');
      await fs.mkdir(resourcesDir, { recursive: true });
      const payload = Buffer.from('mock-asar-binary-payload-123456');
      await fs.writeFile(path.join(resourcesDir, 'app.asar'), payload);
      await fs.writeFile(path.join(tmpDir, 'RokBot.exe'), Buffer.from('MZ'));

      const files = await collectFiles(tmpDir);
      const asarEntry = files.find((f) => f.rel === path.join('resources', 'app.asar'));
      expect(asarEntry).toBeDefined();
      expect(asarEntry?.size).toBe(payload.length);
      expect(files.find((f) => f.rel === 'RokBot.exe')?.size).toBe(2);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('builds a safe PowerShell kill script that protects the entire Electron process tree and stageDir', () => {
    const installScript = buildSafeKillRokBotPsScript({
      selfPids: [1001, 1002, 1003, 1002],
      stageDir: "C:\\Users\\Alice's PC\\Temp\\stage",
    });
    expect(installScript).toContain('$protected = New-Object');
    expect(installScript).toContain('@(1001, 1002, 1003)');
    expect(installScript).toContain('$p.ParentProcessId');
    expect(installScript).toContain("C:\\Users\\Alice''s PC\\Temp\\stage\\");
    expect(installScript).toContain("RokBot.exe");
    expect(installScript).toContain("rokbot-tailcat.exe");
    expect(installScript).toContain('if ($protected.Contains([int]$p.ProcessId)) { continue }');

    const uninstallScript = buildSafeKillRokBotPsScript({ selfPids: [2001, 2002] });
    expect(uninstallScript).toContain('@(2001, 2002)');
    expect(uninstallScript).not.toContain('ExecutablePath.StartsWith');
  });
});
