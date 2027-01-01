import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: {
    name: 'RokBot',
    getAppPath: () => process.cwd(),
    getPath: () => os.tmpdir(),
    getVersion: () => '0.3.13',
  },
  BrowserWindow: vi.fn(),
  clipboard: {},
  desktopCapturer: {},
  dialog: {},
  globalShortcut: {},
  ipcMain: { handle: vi.fn(), on: vi.fn(), removeHandler: vi.fn() },
  Menu: {},
  nativeImage: { createEmpty: () => ({ isEmpty: () => true }) },
  nativeTheme: {},
  Notification: { isSupported: () => false },
  powerMonitor: { on: vi.fn() },
  protocol: { registerSchemesAsPrivileged: vi.fn(), handle: vi.fn() },
  safeStorage: { isEncryptionAvailable: () => false },
  screen: {},
  session: {},
  shell: { openExternal: vi.fn() },
  systemPreferences: {},
}));

import {
  createMainWindowOpenHandler,
  isTrustedWindowOpenInitiator,
} from '../src/main/index.js';
import { LocalPermissionStore, LocalToolDeniedError } from '../src/main/local-permissions.js';
import {
  detectCodexTomlConfig,
  detectLocalMcpClients,
  installLocalMcpClient,
  stripCodexManagedBlock,
  uninstallLocalMcpClient,
} from '../src/main/mcp-installer.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe('Wave 58-D P1: setWindowOpenHandler initiating-frame validation', () => {
  it('isTrustedWindowOpenInitiator trusts only rokbot-app://app and allowedDevUrl main frames', () => {
    const devUrl = 'http://127.0.0.1:5173';

    expect(isTrustedWindowOpenInitiator({ frame: { url: 'rokbot-app://app/index.html' } }, null)).toBe(true);
    expect(isTrustedWindowOpenInitiator({ frame: { url: 'rokbot-app://app/chat/1' }, referrer: { url: '' } }, null)).toBe(true);
    expect(isTrustedWindowOpenInitiator({ frame: { url: 'http://127.0.0.1:5173/index.html' } }, devUrl)).toBe(true);
    expect(isTrustedWindowOpenInitiator({ frame: { url: 'http://127.0.0.1:5173/index.html' } }, null)).toBe(false);

    // Untrusted frame.url must NEVER fall back to a trusted referrer
    expect(
      isTrustedWindowOpenInitiator(
        {
          frame: { url: 'rokbot-canvas://app/c1/frame' },
          referrer: { url: 'rokbot-app://app/index.html' },
        },
        devUrl,
      ),
    ).toBe(false);
    expect(
      isTrustedWindowOpenInitiator(
        {
          frame: { url: 'https://evil.example/embed.html' },
          referrer: { url: 'rokbot-app://app/index.html' },
        },
        devUrl,
      ),
    ).toBe(false);
    expect(
      isTrustedWindowOpenInitiator(
        {
          frame: { url: 'about:srcdoc' },
          referrer: { url: 'rokbot-app://app/index.html' },
        },
        devUrl,
      ),
    ).toBe(false);

    // When frame.url is absent, falls back to referrer only if present and allowed
    expect(isTrustedWindowOpenInitiator({ referrer: { url: 'rokbot-app://app/index.html' } }, null)).toBe(true);
    expect(isTrustedWindowOpenInitiator({ referrer: { url: 'http://127.0.0.1:5173/' } }, devUrl)).toBe(true);
    expect(isTrustedWindowOpenInitiator({ referrer: { url: 'https://evil.example/' } }, devUrl)).toBe(false);
    expect(isTrustedWindowOpenInitiator({ referrer: { url: '' } }, devUrl)).toBe(false);
    expect(isTrustedWindowOpenInitiator(null, devUrl)).toBe(false);
  });

  it('mints _rb_proxy_bootstrap and allows rokbot-oauth ONLY for trusted main-app frames while keeping normal external links working', async () => {
    const minted: string[] = [];
    const openedExternal: string[] = [];
    const openedCanvas: string[] = [];
    const downloaded: string[] = [];

    const handler = createMainWindowOpenHandler({
      getAllowedDevUrl: () => 'http://127.0.0.1:5173',
      openCanvasWindow: (id) => openedCanvas.push(id),
      downloadUrl: (u) => downloaded.push(u),
      isAuthorizedDownloadUrl: () => false,
      withLocalProxyBootstrapToken: (u) => {
        minted.push(u);
        const parsed = new URL(u);
        parsed.searchParams.set('__rokbot_token', 'one-time-nonce');
        return parsed.toString();
      },
      openExternal: (u) => openedExternal.push(u),
    });

    // 1. Trusted main-app frame mints bootstrap token and allows rokbot-oauth popup
    const resTrustedProxy = handler({
      url: 'http://127.0.0.1:18996/plugins/agy-remote/',
      frameName: '_blank',
      disposition: 'foreground-tab',
      frame: { url: 'rokbot-app://app/index.html' },
      referrer: { url: '' },
    });
    expect(resTrustedProxy).toEqual({ action: 'deny' });
    expect(minted).toEqual(['http://127.0.0.1:18996/plugins/agy-remote/']);
    expect(openedExternal).toEqual([
      'http://127.0.0.1:18996/plugins/agy-remote/?__rokbot_token=one-time-nonce',
    ]);

    const resTrustedOAuth = handler({
      url: 'https://github.com/login/oauth/authorize',
      frameName: 'rokbot-oauth',
      disposition: 'new-window',
      frame: { url: 'rokbot-app://app/index.html' },
      referrer: { url: 'rokbot-app://app/index.html' },
    });
    expect(resTrustedOAuth).toMatchObject({
      action: 'allow',
      overrideBrowserWindowOptions: {
        webPreferences: {
          partition: 'ephemeral-oauth',
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true,
        },
      },
    });

    // 2. Untrusted embedded subframe (even with allow-popups & trusted referrer) MUST NOT mint bootstrap token or open rokbot-oauth
    minted.length = 0;
    openedExternal.length = 0;

    const untrustedInitiators = [
      {
        frame: { url: 'https://untrusted.example/widget.html' },
        referrer: { url: 'rokbot-app://app/index.html' },
      },
      {
        frame: { url: 'rokbot-canvas://app/c1/frame' },
        referrer: { url: 'rokbot-app://app/index.html' },
      },
      {
        frame: { url: 'about:srcdoc' },
        referrer: { url: 'rokbot-app://app/index.html' },
      },
      {
        referrer: { url: 'https://untrusted.example/widget.html' },
      },
      {
        referrer: { url: '' },
      },
    ];

    for (const initiator of untrustedInitiators) {
      const proxyRes = handler({
        url: 'http://127.0.0.1:18996/plugins/agy-remote/',
        frameName: '_blank',
        disposition: 'foreground-tab',
        ...initiator,
      });
      expect(proxyRes).toEqual({ action: 'deny' });
      expect(minted).toEqual([]);

      const oauthRes = handler({
        url: 'https://github.com/login/oauth/authorize',
        frameName: 'rokbot-oauth',
        disposition: 'new-window',
        ...initiator,
      });
      expect(oauthRes).toEqual({ action: 'deny' });

      const canvasRes = handler({
        url: 'https://untrusted.example/canvas/app/secret',
        frameName: '_blank',
        disposition: 'foreground-tab',
        ...initiator,
      });
      expect(canvasRes).toEqual({ action: 'deny' });
      expect(openedCanvas).toEqual([]);
    }

    // 3. Normal external https:// link still opens externally cleanly without bootstrap token
    openedExternal.length = 0;
    const normalExtRes = handler({
      url: 'https://docs.rokbot.dev/guide',
      frameName: '_blank',
      disposition: 'foreground-tab',
      referrer: { url: '' },
    });
    expect(normalExtRes).toEqual({ action: 'deny' });
    expect(minted).toEqual([]);
    expect(openedExternal).toEqual(['https://docs.rokbot.dev/guide']);

    const indexSrc = await fs.readFile(path.resolve(process.cwd(), 'src/main/index.ts'), 'utf8');
    expect(indexSrc).toContain('setWindowOpenHandler(\n      createMainWindowOpenHandler(');
  });
});

describe('Wave 58-D P2: LocalPermissionStore appName check on one-shot approvals', () => {
  it('rejects omitted or mismatched req.appName when approval is appName-scoped without consuming it', async () => {
    const dir = await makeTempDir('w58-perm-appname-');
    const store = new LocalPermissionStore({
      baseDir: dir,
      defaultPermission: 'ask',
    });

    await store.recordApproval({
      id: 'apr-safari-1',
      tool: 'cua_click',
      appName: 'Safari',
    });

    // Omitted req.appName must be denied and must NOT consume the approval
    await expect(store.checkAndConsume({ tool: 'cua_click' })).rejects.toThrow(LocalToolDeniedError);
    // Empty string req.appName must also be denied
    await expect(store.checkAndConsume({ tool: 'cua_click', appName: '' })).rejects.toThrow(
      LocalToolDeniedError,
    );
    // Mismatched req.appName must be denied
    await expect(store.checkAndConsume({ tool: 'cua_click', appName: 'Terminal' })).rejects.toThrow(
      LocalToolDeniedError,
    );

    // Matching appName (case-insensitive) succeeds and consumes the one-shot approval
    const ok = await store.checkAndConsume({ tool: 'cua_click', appName: 'safari' });
    expect(ok).toEqual({ allowed: true, via: 'approval' });

    // Approval was consumed so a replay is denied
    await expect(store.checkAndConsume({ tool: 'cua_click', appName: 'Safari' })).rejects.toThrow(
      LocalToolDeniedError,
    );

    // Verify symmetry with standing grants
    await store.recordStandingGrant({
      id: 'grant-notes-1',
      tool: 'cua_type_text',
      appName: 'Notes',
    });
    await expect(store.checkAndConsume({ tool: 'cua_type_text' })).rejects.toThrow(LocalToolDeniedError);
    expect(await store.checkAndConsume({ tool: 'cua_type_text', appName: 'NOTES' })).toEqual({
      allowed: true,
      via: 'standing-grant',
    });
  });
});

describe('Wave 58-D P2: Codex TOML table-aware parsing, removal, and detection', () => {
  it('detectCodexTomlConfig ignores comments, multiline strings, sibling tables, and parses CRLF/stdio configs', () => {
    const commentedAndMultilineOnly = [
      '# [mcp_servers.rokbot]',
      '# url = "https://commented.example/mcp"',
      '',
      '[mcp_servers.other]',
      'description = """',
      '[mcp_servers.rokbot]',
      'url = "https://inside-multiline-double.example/mcp"',
      '"""',
      "raw_doc = '''",
      '[mcp_servers.rokbot]',
      "url = 'https://inside-multiline-single.example/mcp'",
      "'''",
      'url = "https://other.example/mcp"',
      '',
      '[mcp_servers.rokbot_other]',
      'url = "https://rokbot-other.example/mcp"',
    ].join('\r\n');

    expect(detectCodexTomlConfig(commentedAndMultilineOnly)).toEqual({
      installed: false,
      mode: null,
      endpointUrl: null,
    });

    // Markerless [mcp_servers.rokbot] with CRLF, inline comment, subtable, and subsequent table
    const markerlessHttp = [
      '[mcp_servers.rokbot]',
      'url = "https://127.0.0.1:8443/mcp" # inline comment',
      '',
      '[mcp_servers.rokbot.http_headers]',
      '"Authorization" = "Bearer tok"',
      '',
      '[mcp_servers.other]',
      'url = "https://other.example/mcp"',
    ].join('\r\n');
    expect(detectCodexTomlConfig(markerlessHttp)).toEqual({
      installed: true,
      mode: 'http',
      endpointUrl: 'https://127.0.0.1:8443/mcp',
    });

    // Markerless quoted table header + CRLF multiline stdio args
    const markerlessStdio = [
      '[mcp_servers."rokbot"]',
      'command = "rokbot"',
      'args = [',
      '  "mcp",',
      '  "serve",',
      '  "--url",',
      '  "https://127.0.0.1:9443/mcp",',
      ']',
      '',
      '[mcp_servers.rokbot.env]',
      'ROKBOT_MCP_TOKEN = "secret"',
    ].join('\r\n');
    expect(detectCodexTomlConfig(markerlessStdio)).toEqual({
      installed: true,
      mode: 'stdio',
      endpointUrl: 'https://127.0.0.1:9443/mcp',
    });

    // Empty [mcp_servers.rokbot] followed by [mcp_servers.other] must not steal other.url
    const emptyRokbotThenOther = [
      '[mcp_servers.rokbot]',
      '',
      '[mcp_servers.other]',
      'url = "https://not-rokbot.example/mcp"',
    ].join('\n');
    expect(detectCodexTomlConfig(emptyRokbotThenOther)).toEqual({
      installed: true,
      mode: null,
      endpointUrl: null,
    });
  });

  it('stripCodexManagedBlock, installLocalMcpClient, uninstallLocalMcpClient, and detectLocalMcpClients handle markerless/CRLF/commented TOML', async () => {
    const home = await makeTempDir('w58-codex-toml-');
    const codexDir = path.join(home, '.codex');
    const configPath = path.join(codexDir, 'config.toml');
    await fs.mkdir(codexDir, { recursive: true });

    // 1. Only commented & multiline fake [mcp_servers.rokbot] -> not detected, uninstall returns removed: false
    const fakeOnly = [
      '# [mcp_servers.rokbot]',
      '[mcp_servers.other]',
      'note = """',
      '[mcp_servers.rokbot]',
      'url = "https://fake.example"',
      '"""',
      'url = "https://real-other.example"',
    ].join('\r\n');
    await fs.writeFile(configPath, fakeOnly, 'utf8');

    const beforeFake = detectLocalMcpClients(home).find((c) => c.id === 'codex')!;
    expect(beforeFake.installed).toBe(false);
    expect(uninstallLocalMcpClient('codex', home).removed).toBe(false);
    expect(await fs.readFile(configPath, 'utf8')).toBe(fakeOnly);

    // 2. Markerless CRLF [mcp_servers.rokbot] + [mcp_servers.rokbot.http_headers] + sibling [mcp_servers.rokbot_other]
    const markerless = [
      'model = "gpt-5"\r\n',
      '[mcp_servers.rokbot]\r\n',
      'url = "https://legacy.rokbot.example/mcp" # old\r\n',
      '\r\n',
      '[mcp_servers.rokbot.http_headers]\r\n',
      '"Authorization" = "Bearer old"\r\n',
      '\r\n',
      '[mcp_servers.rokbot_other]\r\n',
      'url = "https://sibling.example/mcp"\r\n',
      '\r\n',
      '[mcp_servers.other]\r\n',
      'note = """\r\n',
      '[mcp_servers.rokbot]\r\n',
      '"""\r\n',
      'url = "https://other.example/mcp"\r\n',
    ].join('');
    await fs.writeFile(configPath, markerless, 'utf8');

    const detectedLegacy = detectLocalMcpClients(home).find((c) => c.id === 'codex')!;
    expect(detectedLegacy.installed).toBe(true);
    expect(detectedLegacy.mode).toBe('http');
    expect(detectedLegacy.endpointUrl).toBe('https://legacy.rokbot.example/mcp');

    // Re-installing replaces markerless rokbot sections without duplicating or damaging siblings/multiline strings
    installLocalMcpClient({
      toolId: 'codex',
      mcpUrl: 'https://127.0.0.1:8000/mcp',
      token: 'new-token',
      homeDir: home,
    });
    const afterInstall = await fs.readFile(configPath, 'utf8');
    expect(afterInstall).not.toContain('legacy.rokbot.example');
    expect(afterInstall).toContain('[mcp_servers.rokbot_other]');
    expect(afterInstall).toContain('https://sibling.example/mcp');
    expect(afterInstall).toContain('https://other.example/mcp');
    expect(afterInstall).toContain('note = """');

    const detectedInstalled = detectLocalMcpClients(home).find((c) => c.id === 'codex')!;
    expect(detectedInstalled.installed).toBe(true);
    expect(detectedInstalled.mode).toBe('http');
    expect(detectedInstalled.endpointUrl).toBe('https://127.0.0.1:8000/mcp');

    // Uninstall removes managed block cleanly while keeping siblings & multiline strings intact
    const uninst = uninstallLocalMcpClient('codex', home);
    expect(uninst.removed).toBe(true);
    const afterUninstall = await fs.readFile(configPath, 'utf8');
    expect(afterUninstall).toContain('model = "gpt-5"');
    expect(afterUninstall).toContain('[mcp_servers.rokbot_other]');
    expect(afterUninstall).toContain('https://other.example/mcp');
    expect(afterUninstall).toContain('note = """');
    expect(detectLocalMcpClients(home).find((c) => c.id === 'codex')!.installed).toBe(false);

    // Direct stripCodexManagedBlock removes markerless sections completely when no siblings remain
    expect(
      stripCodexManagedBlock('[mcp_servers.rokbot]\r\nurl = "https://x"\r\n\r\n[mcp_servers.rokbot.env]\r\nA = "B"\r\n'),
    ).toBe('');
  });
});
