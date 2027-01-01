import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { CliError, parseFlags } from '../src/lib/util.mjs';
import {
  cmdMcp,
  installLocalMcpClient,
  resolveClientConfigPath,
  uninstallLocalMcpClient,
} from '../src/mcp/manager.mjs';
import { installExternalTailcat, tailcatPaths } from '../src/tailcat/manager.mjs';

function makeMcpRunner(homeDir, env, fetchImpl) {
  const outLines = [];
  const errLines = [];
  return {
    outLines,
    errLines,
    run: (argv) =>
      cmdMcp(argv, {
        parseFlags,
        out: (...lines) => outLines.push(...lines),
        err: (...lines) => errLines.push(...lines),
        fail: (msg, code = 1) => {
          throw new CliError(msg, code);
        },
        resolveOrigin: async (vals) => vals.url || 'http://127.0.0.1:18990',
        fetchImpl,
        homeDir,
        env,
      }),
  };
}

test('Wave 63 P1 #1: cmdMcp install refuses raw bearer/admin token when mintTokenViaHost fails unless --allow-raw-token is passed', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w63-mcp-mint-'));
  const fakeEnv = {
    ...process.env,
    XDG_CONFIG_HOME: path.join(tmpHome, '.config'),
    CODEX_HOME: path.join(tmpHome, '.codex'),
  };
  try {
    const claudeCfgPath = resolveClientConfigPath('claude-code', tmpHome, fakeEnv);
    const cursorCfgPath = resolveClientConfigPath('cursor', tmpHome, fakeEnv);
    const codexCfgPath = resolveClientConfigPath('codex', tmpHome, fakeEnv);

    // 1. Failing mint without --allow-raw-token aborts and never writes raw bearer token
    const failingFetch = async () => new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401 });
    const runnerFail = makeMcpRunner(tmpHome, fakeEnv, failingFetch);
    await assert.rejects(
      () => runnerFail.run(['install', 'claude-code', '--token', 'admin_bearer_secret_123']),
      (err) => err instanceof CliError && /--allow-raw-token/.test(err.message),
    );
    assert.equal(fs.existsSync(claudeCfgPath), false);

    // Network error during mint also fails closed without writing cursor/codex configs
    const throwingFetch = async () => {
      throw new Error('ECONNREFUSED');
    };
    const runnerThrow = makeMcpRunner(tmpHome, fakeEnv, throwingFetch);
    await assert.rejects(
      () => runnerThrow.run(['install', 'cursor', '--token', 'admin_bearer_secret_123']),
      CliError,
    );
    await assert.rejects(
      () => runnerThrow.run(['install', 'codex', '--token', 'admin_bearer_secret_123']),
      CliError,
    );
    assert.equal(fs.existsSync(cursorCfgPath), false);
    assert.equal(fs.existsSync(codexCfgPath), false);

    // 2. Successful mint writes the minted rbk_mcp_* token instead of the admin bearer token
    let mintCalls = 0;
    const mintingFetch = async (url, init) => {
      if (String(url).endsWith('/local/mcp/tokens')) {
        mintCalls += 1;
        assert.equal(init.headers.Authorization, 'Bearer admin_bearer_secret_123');
        return new Response(JSON.stringify({ token: 'rbk_mcp_minted_tok_1' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('{}', { status: 404 });
    };
    const runnerMint = makeMcpRunner(tmpHome, fakeEnv, mintingFetch);
    const rcMint = await runnerMint.run(['install', 'claude-code', '--token', 'admin_bearer_secret_123']);
    assert.equal(rcMint, 0);
    assert.equal(mintCalls, 1);
    const claudeText = fs.readFileSync(claudeCfgPath, 'utf8');
    assert.equal(claudeText.includes('rbk_mcp_minted_tok_1'), true);
    assert.equal(claudeText.includes('admin_bearer_secret_123'), false);

    // 3. Explicit --allow-raw-token opts into writing raw token when mint fails
    const runnerAllow = makeMcpRunner(tmpHome, fakeEnv, failingFetch);
    const rcAllow = await runnerAllow.run([
      'install',
      'cursor',
      '--token',
      'admin_bearer_secret_123',
      '--allow-raw-token',
    ]);
    assert.equal(rcAllow, 0);
    const cursorText = fs.readFileSync(cursorCfgPath, 'utf8');
    assert.equal(cursorText.includes('admin_bearer_secret_123'), true);

    // 4. Token already prefixed with rbk_mcp_ works directly without calling mint endpoint
    let directMintCalls = 0;
    const shouldNotMintFetch = async () => {
      directMintCalls += 1;
      throw new Error('should not mint');
    };
    const runnerDirect = makeMcpRunner(tmpHome, fakeEnv, shouldNotMintFetch);
    const rcDirect = await runnerDirect.run(['install', 'codex', '--token', 'rbk_mcp_direct_tok_9']);
    assert.equal(rcDirect, 0);
    assert.equal(directMintCalls, 0);
    assert.equal(fs.readFileSync(codexCfgPath, 'utf8').includes('rbk_mcp_direct_tok_9'), true);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('Wave 63 P1 #2: installExternalTailcat validates target, port, relay, and derpMapURL before writing files', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w63-tc-install-'));
  try {
    const invalidCases = [
      { opts: { target: '127.0.0.1:18990\nExecStartPre=/bin/sh' }, pattern: /target/ },
      { opts: { target: '127.0.0.1' }, pattern: /target/ },
      { opts: { target: 'bad..host:18990' }, pattern: /target/ },
      { opts: { port: 0 }, pattern: /端口/ },
      { opts: { port: 65536 }, pattern: /端口/ },
      { opts: { port: 'not-a-port' }, pattern: /端口/ },
      { opts: { relay: 'https://relay.example.com' }, pattern: /relay/ },
      { opts: { relay: 'relay.example.com\nExecStart=/bin/sh' }, pattern: /relay/ },
      { opts: { derpMapURL: 'http://derp.example.com/map.json' }, pattern: /derpMapURL/ },
      { opts: { derpMapURL: 'https://user:pass@derp.example.com/map.json' }, pattern: /derpMapURL/ },
      { opts: { derpMapURL: 'https://derp.example.com/map.json#frag' }, pattern: /derpMapURL/ },
      { opts: { derpMapURL: 'not a url' }, pattern: /derpMapURL/ },
      { opts: { relay: 'relay.example.com:443', derpMapURL: 'https://derp.example.com/map.json' }, pattern: /二选一/ },
    ];

    for (let i = 0; i < invalidCases.length; i += 1) {
      const tcDir = path.join(tmpRoot, `invalid-${i}`);
      assert.throws(
        () =>
          installExternalTailcat({
            dir: tcDir,
            installService: false,
            searchSystem: false,
            ...invalidCases[i].opts,
          }),
        invalidCases[i].pattern,
        `expected case ${i} (${JSON.stringify(invalidCases[i].opts)}) to throw`,
      );
      assert.equal(
        fs.existsSync(tcDir),
        false,
        `expected invalid install case ${i} not to create ${tcDir} or tailcat.json`,
      );
    }

    // Valid options succeed and persist normalized values
    const okDir = path.join(tmpRoot, 'valid-tc');
    const res = installExternalTailcat({
      dir: okDir,
      target: '127.0.0.1:18990',
      port: '9443',
      derpMapURL: 'https://derp.example.com/map.json',
      installService: false,
      searchSystem: false,
    });
    assert.equal(res.configCreated, true);
    assert.equal(res.config.target, '127.0.0.1:18990');
    assert.equal(res.config.port, 9443);
    assert.equal(res.config.derpMapURL, 'https://derp.example.com/map.json');
    assert.equal(fs.existsSync(tailcatPaths(okDir).configFile), true);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Wave 63 P2 #3: atomicWriteFile resists symlink .bak attacks and uninstallLocalMcpClient cleans up .bak credentials', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w63-mcp-bak-'));
  const fakeEnv = {
    ...process.env,
    XDG_CONFIG_HOME: path.join(tmpHome, '.config'),
    CODEX_HOME: path.join(tmpHome, '.codex'),
  };
  try {
    const claudePath = resolveClientConfigPath('claude-code', tmpHome, fakeEnv);
    const claudeBak = `${claudePath}.bak`;
    const victimFile = path.join(tmpHome, 'victim.txt');
    fs.writeFileSync(victimFile, 'DO_NOT_OVERWRITE', 'utf8');

    // Pre-create initial config and a symlinked .bak pointing to victimFile
    installLocalMcpClient({
      toolId: 'claude-code',
      mcpUrl: 'http://127.0.0.1:18990/mcp',
      token: 'rbk_mcp_secret_first',
      homeDir: tmpHome,
      env: fakeEnv,
    });
    if (process.platform !== 'win32') {
      fs.rmSync(claudeBak, { force: true });
      fs.symlinkSync(victimFile, claudeBak);
    }

    // Second install updates claude.json and replaces .bak atomically without following symlink
    installLocalMcpClient({
      toolId: 'claude-code',
      mcpUrl: 'http://127.0.0.1:18990/mcp',
      token: 'rbk_mcp_secret_second',
      homeDir: tmpHome,
      env: fakeEnv,
    });
    assert.equal(fs.readFileSync(victimFile, 'utf8'), 'DO_NOT_OVERWRITE');
    assert.equal(fs.existsSync(claudeBak), true);
    assert.equal(fs.lstatSync(claudeBak).isSymbolicLink(), false);
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(claudeBak).mode & 0o777, 0o600);
    }

    // Uninstalling claude-code removes rokbot entry AND deletes .bak containing old bearer token
    const remClaude = uninstallLocalMcpClient('claude-code', tmpHome, fakeEnv);
    assert.equal(remClaude.removed, true);
    assert.equal(fs.existsSync(claudeBak), false);
    assert.equal(fs.readFileSync(claudePath, 'utf8').includes('rbk_mcp_secret_'), false);

    // Same credential .bak cleanup for Codex TOML
    const codexPath = resolveClientConfigPath('codex', tmpHome, fakeEnv);
    const codexBak = `${codexPath}.bak`;
    installLocalMcpClient({
      toolId: 'codex',
      mcpUrl: 'http://127.0.0.1:18990/mcp',
      token: 'rbk_mcp_codex_1',
      homeDir: tmpHome,
      env: fakeEnv,
    });
    installLocalMcpClient({
      toolId: 'codex',
      mcpUrl: 'http://127.0.0.1:18990/mcp',
      token: 'rbk_mcp_codex_2',
      homeDir: tmpHome,
      env: fakeEnv,
    });
    assert.equal(fs.existsSync(codexBak), true);
    const remCodex = uninstallLocalMcpClient('codex', tmpHome, fakeEnv);
    assert.equal(remCodex.removed, true);
    assert.equal(fs.existsSync(codexBak), false);
    assert.equal(fs.readFileSync(codexPath, 'utf8').includes('rbk_mcp_codex_'), false);

    // Verify no leftover .tmp files in home or .codex
    assert.deepEqual(
      fs.readdirSync(tmpHome).filter((n) => n.endsWith('.tmp')),
      [],
    );
    assert.deepEqual(
      fs.readdirSync(path.dirname(codexPath)).filter((n) => n.endsWith('.tmp')),
      [],
    );
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});
