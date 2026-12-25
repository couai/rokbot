import { createCipheriv, randomBytes, scryptSync } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { gzipSync } from 'node:zlib';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { ADMIN_SCRIPTS } from '../src/server/admin-ui-scripts.js';
import { createHostServer, type HostServer } from '../src/server/app.js';
import {
  LEGACY_CONFIG_BACKUP_KIND,
  LEGACY_EXPORT_SCHEMA,
} from '../src/server/legacy-migrate.js';
import { extractTarArchiveToDir } from '../src/util/tar.js';

function createTarBuffer(entries: Array<{ name: string; content?: Buffer | string; typeflag?: string }>): Buffer {
  const blocks: Buffer[] = [];
  for (const e of entries) {
    const hdr = Buffer.alloc(512, 0);
    const data =
      e.content === undefined ? Buffer.alloc(0) : Buffer.isBuffer(e.content) ? e.content : Buffer.from(e.content, 'utf8');
    const nameBytes = Buffer.from(e.name, 'utf8');
    if (nameBytes.length > 100) {
      // Emit GNU LongName header
      const longHdr = Buffer.alloc(512, 0);
      longHdr.write('././@LongLink', 0, 'utf8');
      longHdr.write('0000755\0', 100, 'ascii');
      longHdr.write('0000000\0', 108, 'ascii');
      longHdr.write('0000000\0', 116, 'ascii');
      longHdr.write(`${(nameBytes.length + 1).toString(8).padStart(11, '0')}\0`, 124, 'ascii');
      longHdr.write('00000000000\0', 136, 'ascii');
      longHdr.write('        ', 148, 'ascii');
      longHdr[156] = 'L'.charCodeAt(0);
      longHdr.write('ustar\0', 257, 'ascii');
      longHdr.write('00', 263, 'ascii');
      let lsum = 0;
      for (let i = 0; i < 512; i++) lsum += longHdr[i]!;
      longHdr.write(`${lsum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii');
      blocks.push(longHdr);
      const longData = Buffer.alloc(Math.ceil((nameBytes.length + 1) / 512) * 512, 0);
      nameBytes.copy(longData, 0);
      blocks.push(longData);
      hdr.write(nameBytes.subarray(0, 99).toString('utf8'), 0, 'utf8');
    } else {
      hdr.write(e.name, 0, 'utf8');
    }
    hdr.write('0000644\0', 100, 'ascii');
    hdr.write('0000000\0', 108, 'ascii');
    hdr.write('0000000\0', 116, 'ascii');
    hdr.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124, 'ascii');
    hdr.write('00000000000\0', 136, 'ascii');
    hdr.write('        ', 148, 'ascii');
    hdr[156] = (e.typeflag ?? '0').charCodeAt(0);
    hdr.write('ustar\0', 257, 'ascii');
    hdr.write('00', 263, 'ascii');
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += hdr[i]!;
    hdr.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii');
    blocks.push(hdr);
    if (data.length > 0) {
      const padded = Buffer.alloc(Math.ceil(data.length / 512) * 512, 0);
      data.copy(padded, 0);
      blocks.push(padded);
    }
  }
  blocks.push(Buffer.alloc(1024, 0));
  return Buffer.concat(blocks);
}

function makeLegacyScrypt(password: string) {
  const salt = randomBytes(16).toString('hex');
  const hash = scryptSync(password, salt, 64, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }).toString('hex');
  return { salt, hash };
}

function buildLegacyDataFixture(rootDir: string): string {
  const dataDir = path.join(rootDir, 'legacy-data');
  const hostDataDir = path.join(dataDir, 'runtime', 'host-data');
  const agentId = 'aa347d5f-2ab7-403a-ba97-678eb64e2d5d';
  const agentDir = path.join(hostDataDir, 'agents', agentId);
  fs.mkdirSync(path.join(agentDir, 'attachments'), { recursive: true });
  fs.mkdirSync(path.join(agentDir, 'automations'), { recursive: true });
  fs.mkdirSync(path.join(hostDataDir, 'user-memory'), { recursive: true });
  fs.mkdirSync(path.join(dataDir, 'connectors'), { recursive: true });
  fs.mkdirSync(path.join(dataDir, 'canvases', 'canvas-abc'), { recursive: true });

  const routing = {
    version: 1,
    providers: [
      {
        id: 'prov-ds',
        name: 'DeepSeek',
        apiFormat: 'openai',
        baseUrl: 'https://api.deepseek.com/v1',
        apiKey: 'sk-deepseek-legacy-secret-12345',
      },
    ],
    profiles: [
      {
        id: 'prof-ds',
        name: 'DeepSeek Chat',
        providerId: 'prov-ds',
        model: 'deepseek-chat',
        efforts: ['default'],
        contextWindowTokens: 128000,
      },
    ],
    defaultRoute: { profileId: 'prof-ds', effort: 'default', fallbacks: [] },
    botRoutes: {},
  };
  fs.writeFileSync(path.join(dataDir, 'model.env'), `ROKBOT_MODEL_ROUTING=${JSON.stringify(routing)}\n`);
  fs.writeFileSync(path.join(dataDir, 'voice.json'), JSON.stringify({ enabled: true, tts: { apiKey: 'tts-legacy-key' } }));

  const adminHash = makeLegacyScrypt('OldAdmin!1234');
  const aliceHash = makeLegacyScrypt('AliceSecret!99');
  fs.writeFileSync(
    path.join(dataDir, 'auth.json'),
    JSON.stringify({
      version: 1,
      admin: adminHash,
      users: [
        { id: 'default', username: 'admin', displayName: 'Admin', role: 'admin', isPrimary: true, passwordHash: adminHash },
        { id: 'alice', username: 'alice', displayName: 'Alice', role: 'member', passwordHash: aliceHash },
      ],
    }),
  );

  fs.writeFileSync(path.join(hostDataDir, 'tenants.json'), JSON.stringify({ agentOwners: { [agentId]: 'alice' } }));
  fs.writeFileSync(path.join(hostDataDir, 'user-memory', 'profile.md'), 'Prefers TypeScript');
  fs.writeFileSync(path.join(agentDir, 'profile.json'), JSON.stringify({ name: 'Nova', title: 'Coding Partner', avatarShape: 'circle', avatarColor: 'blue' }));
  fs.writeFileSync(path.join(agentDir, 'MEMORY.md'), 'Project alpha uses SQLite');
  fs.writeFileSync(path.join(agentDir, 'avatar.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  fs.writeFileSync(path.join(agentDir, 'attachments', 'spec.txt'), 'Spec body content');
  fs.writeFileSync(
    path.join(agentDir, 'automations', 'daily.json'),
    JSON.stringify({ name: 'Morning Brief', cron: '0 9 * * *', prompt: 'Summarize tasks', enabled: true }),
  );

  const db = new Database(path.join(agentDir, 'store.db'));
  db.pragma('journal_mode = WAL');
  db.exec('CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;');
  db.exec('CREATE TABLE transcript_entries (seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, entry TEXT NOT NULL) STRICT;');
  db.prepare('INSERT INTO kv (key, value) VALUES (?, ?)').run('metadata', JSON.stringify({ name: 'Nova' }));
  db.prepare('INSERT INTO transcript_entries (seq, id, entry) VALUES (?, ?, ?)').run(
    1,
    'entry-wal-1',
    JSON.stringify({ kind: 'message', id: 'entry-wal-1', role: 'user', content: 'See /data/runtime/host-data/agents/aa347d5f-2ab7-403a-ba97-678eb64e2d5d/attachments/spec.txt', timestampMs: 1700000000000 }),
  );
  db.close();

  const connKey = randomBytes(32);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', connKey, iv);
  const enc = Buffer.concat([cipher.update(JSON.stringify({ apiKey: 'mcp-secret-token-xyz' })), cipher.final()]);
  fs.writeFileSync(path.join(dataDir, 'connectors', 'encryption.key'), connKey);
  fs.writeFileSync(
    path.join(dataDir, 'connectors', 'catalog.json'),
    JSON.stringify({
      version: 1,
      connectors: [{ id: 'custom-mcp', name: 'Custom MCP', url: 'https://mcp.example.com/sse', transport: 'sse', auth: { type: 'api-key' }, enabled: true }],
      states: [{ id: 'custom-mcp', sealedCredential: { iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: enc.toString('base64') } }],
    }),
  );

  fs.writeFileSync(path.join(dataDir, 'skill-catalog.json'), JSON.stringify({ skills: [{ id: 'sk-1', name: 'Review', current: 'Review checklist' }] }));
  fs.writeFileSync(path.join(dataDir, 'auto-approve-rules.json'), JSON.stringify({ mode: 'apply', rules: [{ id: 'rule-1', instruction: 'allow read' }] }));
  fs.writeFileSync(path.join(dataDir, 'webhooks.json'), JSON.stringify({ hooks: [{ id: 'hook-1', name: 'Deploy', agentId, secret: 'wh-secret-999', enabled: true }] }));
  fs.writeFileSync(path.join(dataDir, 'canvases', 'canvas-abc', 'meta.json'), JSON.stringify({ id: 'canvas-abc', agentId, title: 'Roadmap', visibility: 'private' }));
  fs.writeFileSync(path.join(dataDir, 'canvases', 'canvas-abc', 'source.tsx'), 'export default () => <div>Roadmap</div>;');
  return dataDir;
}

describe('Round 66 — Legacy Host One-Click Migration', () => {
  const servers: HostServer[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      await servers.pop()!.stop();
    }
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  function mkTemp(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  async function startTargetHost(): Promise<{ server: HostServer; baseUrl: string; cookie: string }> {
    const dataDir = mkTemp('rokbot-r66-target-');
    const server = createHostServer({ port: 0, host: '127.0.0.1', dataDir, forceDemoLlm: false });
    server.auth.setupFirstRun({ username: 'admin', displayName: 'Admin', password: 'NewAdminPassword!1' });
    await server.start(false);
    servers.push(server);
    const loginRes = await fetch(`${server.url}/admin/api/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-rokbot-csrf': '1', Origin: server.url },
      body: JSON.stringify({ username: 'admin', password: 'NewAdminPassword!1' }),
    });
    expect(loginRes.status).toBe(200);
    const cookie = (loginRes.headers.get('set-cookie') ?? '').split(';')[0]!;
    return { server, baseUrl: server.url, cookie };
  }

  it('validates ADMIN_SCRIPTS parses cleanly as JS', () => {
    expect(() => new vm.Script(ADMIN_SCRIPTS)).not.toThrow();
    expect(ADMIN_SCRIPTS).toContain('legacyMigrateCard');
    expect(ADMIN_SCRIPTS).toContain('legacyMigrateGuide');
    expect(ADMIN_SCRIPTS).toContain('lmArchUsage');
    expect(ADMIN_SCRIPTS).toContain('lmArchDevices');
    expect(ADMIN_SCRIPTS).toContain('lmArchRewriteDocker');
    expect(ADMIN_SCRIPTS).toContain('lmRemoteRewriteDocker');
    expect(ADMIN_SCRIPTS).toContain('/migrate/legacy/remote/preview');
    expect(ADMIN_SCRIPTS).toContain('/migrate/legacy/archive/preview');
  });

  it('safely extracts USTAR + GNU LongName tar archives and blocks traversal & symlinks', () => {
    const outDir = mkTemp('rokbot-tar-out-');
    const longPath = `a/${'very-long-segment-'.repeat(8)}file.txt`;
    const buf = createTarBuffer([
      { name: './hello.txt', content: 'world' },
      { name: longPath, content: 'long-content' },
      { name: 'evil-link', typeflag: '2', content: '' },
    ]);
    const res = extractTarArchiveToDir(buf, outDir);
    expect(res.filesExtracted).toBe(2);
    expect(res.skippedEntries).toBe(1);
    expect(fs.readFileSync(path.join(outDir, 'hello.txt'), 'utf8')).toBe('world');
    expect(fs.readFileSync(path.join(outDir, longPath), 'utf8')).toBe('long-content');
    expect(fs.existsSync(path.join(outDir, 'evil-link'))).toBe(false);

    const traversal = createTarBuffer([{ name: '../escape.txt', content: 'bad' }]);
    expect(() => extractTarArchiveToDir(traversal, outDir)).toThrow(/traversal/i);
  });

  it('Option 2: imports full offline .tar.gz archive via preview + execute with API keys, legacy scrypt password, WAL transcripts, attachments & idempotency', async () => {
    const srcRoot = mkTemp('rokbot-r66-src-');
    const legacyDir = buildLegacyDataFixture(srcRoot);

    // Pack into real .tar.gz buffer recursively
    const tarEntries: Array<{ name: string; content: Buffer }> = [];
    const walk = (dir: string) => {
      for (const name of fs.readdirSync(dir)) {
        const full = path.join(dir, name);
        const rel = path.relative(legacyDir, full).replace(/\\/g, '/');
        if (fs.statSync(full).isDirectory()) walk(full);
        else tarEntries.push({ name: `./${rel}`, content: fs.readFileSync(full) });
      }
    };
    walk(legacyDir);
    const tgzBuf = gzipSync(createTarBuffer(tarEntries));

    const { server, baseUrl, cookie } = await startTargetHost();
    const hdrs = { Cookie: cookie, Origin: baseUrl, 'x-rokbot-csrf': '1' };

    const pvRes = await fetch(`${baseUrl}/admin/api/migrate/legacy/archive/preview?filename=rokbot_host-data.tgz`, {
      method: 'POST',
      headers: { ...hdrs, 'Content-Type': 'application/octet-stream' },
      body: tgzBuf,
    });
    expect(pvRes.status).toBe(200);
    const pvText = await pvRes.text();
    // Preview MUST NEVER leak raw API keys or secrets
    expect(pvText).not.toContain('sk-deepseek-legacy-secret-12345');
    expect(pvText).not.toContain('mcp-secret-token-xyz');
    expect(pvText).not.toContain('wh-secret-999');

    const pvJson = JSON.parse(pvText) as { preview: { previewId: string; counts: Record<string, number>; providers: Array<{ hasApiKey: boolean }> } };
    expect(pvJson.preview.providers[0]?.hasApiKey).toBe(true);
    expect(pvJson.preview.counts.agents).toBe(1);
    expect(pvJson.preview.counts.transcripts).toBe(1);
    expect(pvJson.preview.counts.attachments).toBe(1);
    expect(pvJson.preview.counts.users).toBe(2);

    const execRes = await fetch(`${baseUrl}/admin/api/migrate/legacy/archive/execute`, {
      method: 'POST',
      headers: { ...hdrs, 'Content-Type': 'application/json' },
      body: JSON.stringify({ previewId: pvJson.preview.previewId, conflictStrategy: 'merge', pauseImportedAutomations: true }),
    });
    expect(execRes.status).toBe(200);
    const execJson = (await execRes.json()) as { ok: boolean; restored: Record<string, number> };
    expect(execJson.ok).toBe(true);
    expect(execJson.restored.modelProvidersWithKeys).toBe(1);
    expect(execJson.restored.agents).toBe(1);
    expect(execJson.restored.transcripts).toBe(1);
    expect(execJson.restored.attachments).toBe(1);
    expect(execJson.restored.avatars).toBe(1);
    expect(execJson.restored.users).toBe(1);

    // Verify API key persisted inside new Host
    const modelCfg = server.db.getModelConfigRow().config;
    expect(modelCfg.providers.find((p) => p.id === 'prov-ds')?.apiKey).toBe('sk-deepseek-legacy-secret-12345');
    // Verify voice.json persisted
    expect(fs.existsSync(path.join(server.db.dataDir, 'voice.json'))).toBe(true);
    // Verify migrated member can sign in with their legacy password!
    const aliceLogin = server.auth.login({ username: 'alice', password: 'AliceSecret!99', deviceName: 'Test', platform: 'web' }, baseUrl);
    expect(aliceLogin.user.username).toBe('alice');
    // Verify imported automation is paused by default
    const autos = server.scheduler.listForAgent('aa347d5f-2ab7-403a-ba97-678eb64e2d5d');
    expect(autos.length).toBe(1);
    expect(autos[0]?.enabled).toBe(false);
    // Verify attachment path rewrite in transcript
    const tr = server.db.getTranscriptEntry('aa347d5f-2ab7-403a-ba97-678eb64e2d5d', 'entry-wal-1');
    expect(String((tr as Record<string, unknown>)?.content ?? '')).not.toContain('/data/runtime/host-data/');

    // Re-run via localPath to verify idempotency (no duplicate transcript / attachment / automation)
    // and ensure includeDevices & rewriteDockerInternalHost flags are forwarded via admin API
    const authJsonPath = path.join(legacyDir, 'auth.json');
    const origAuth = JSON.parse(fs.readFileSync(authJsonPath, 'utf8')) as Record<string, unknown>;
    origAuth.devices = [
      { id: 'dev-api-fwd-1', name: 'Fwd Device', platform: 'web', hash: 'c'.repeat(64), createdAt: '2026-11-20T10:00:00.000Z', revokedAt: null },
    ];
    fs.writeFileSync(authJsonPath, JSON.stringify(origAuth));
    fs.writeFileSync(
      path.join(legacyDir, 'media.json'),
      JSON.stringify({ version: 1, providers: [{ id: 'm-fwd', baseUrl: 'http://host.docker.internal:18765/v1' }], models: [] }),
    );
    const pv2 = await fetch(`${baseUrl}/admin/api/migrate/legacy/archive/preview`, {
      method: 'POST',
      headers: { ...hdrs, 'Content-Type': 'application/json' },
      body: JSON.stringify({ localPath: legacyDir }),
    });
    const pv2Json = (await pv2.json()) as { preview: { previewId: string } };
    const exec2 = await fetch(`${baseUrl}/admin/api/migrate/legacy/archive/execute`, {
      method: 'POST',
      headers: { ...hdrs, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        previewId: pv2Json.preview.previewId,
        conflictStrategy: 'merge',
        includeDevices: true,
        rewriteDockerInternalHost: true,
      }),
    });
    const exec2Json = (await exec2.json()) as { skipped: Record<string, number>; restored: Record<string, number> };
    expect(exec2Json.restored.transcripts).toBe(0);
    expect(exec2Json.skipped.transcripts).toBe(1);
    expect(exec2Json.skipped.attachments).toBe(1);
    expect(exec2Json.skipped.automations).toBe(1);
    expect(exec2Json.restored.devices).toBe(1);
    expect(fs.readFileSync(path.join(server.db.dataDir, 'media.json'), 'utf8')).toContain('http://127.0.0.1:18765/v1');
  });

  it('Option 1: pulls full bundle including API keys from upgraded legacy Host AND falls back cleanly on 404', async () => {
    let supportFullExport = true;
    let revokedDeviceId: string | null = null;

    const mockOldHost = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname === '/admin/api/login') {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Set-Cookie': 'rb_admin=mock-session-123; Path=/; HttpOnly' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (url.pathname === '/admin/api/logout') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (url.pathname === '/admin/api/migrate/host-export') {
        if (!supportFullExport) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'not found' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            schema: LEGACY_EXPORT_SCHEMA,
            exportedAt: new Date().toISOString(),
            includesCredentials: true,
            modelRouting: {
              version: 1,
              providers: [{ id: 'p-remote', name: 'OpenAI Remote', apiFormat: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-remote-full-key-777' }],
              profiles: [{ id: 'prof-r', name: 'GPT-4o', providerId: 'p-remote', model: 'gpt-4o' }],
              defaultRoute: { profileId: 'prof-r', effort: 'default', fallbacks: [] },
              botRoutes: {},
            },
            agents: [
              {
                id: 'bot-remote-1',
                profile: { name: 'Atlas', title: 'Remote Bot' },
                transcriptEntries: [{ seq: 1, id: 'm-1', entry: { kind: 'message', id: 'm-1', role: 'assistant', content: 'Hi from old Host', timestampMs: Date.now() } }],
                attachments: [{ name: 'big.txt', sizeBytes: 12, downloadable: true }],
              },
            ],
            webhooks: [{ id: 'wh-r', name: 'Remote Hook', secret: 'wh-remote-secret', enabled: true }],
            warnings: [],
          }),
        );
        return;
      }
      if (url.pathname === '/admin/api/migrate/host-export/attachment') {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('big-file-ok!');
        return;
      }
      if (url.pathname === '/admin/api/model') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            routing: {
              version: 1,
              providers: [{ id: 'p-compat', name: 'Compat OpenAI', apiFormat: 'openai', baseUrl: 'https://api.openai.com/v1', hasApiKey: true }],
              profiles: [{ id: 'prof-c', name: 'GPT-4o', providerId: 'p-compat', model: 'gpt-4o' }],
              defaultRoute: { profileId: 'prof-c', effort: 'default', fallbacks: [] },
              botRoutes: {},
            },
          }),
        );
        return;
      }
      if (url.pathname === '/admin/api/pairing-keys') {
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 'ABCD-1234' }));
        return;
      }
      if (url.pathname === '/connect/pair') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ token: 'dev-tok-123', deviceId: 'dev-temp-1' }));
        return;
      }
      if (url.pathname === '/admin/api/devices/dev-temp-1/revoke') {
        revokedDeviceId = 'dev-temp-1';
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (url.pathname === '/api/listAgents') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ agents: [{ id: 'bot-compat-1', name: 'CompatBot' }] }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => mockOldHost.listen(0, '127.0.0.1', resolve));
    const oldPort = (mockOldHost.address() as { port: number }).port;
    const oldUrl = `http://127.0.0.1:${oldPort}`;

    try {
      const { server, baseUrl, cookie } = await startTargetHost();
      const hdrs = { Cookie: cookie, Origin: baseUrl, 'x-rokbot-csrf': '1', 'Content-Type': 'application/json' };

      // 1a. Full online pull (1-shot execute)
      const fullRes = await fetch(`${baseUrl}/admin/api/migrate/legacy/remote/execute`, {
        method: 'POST',
        headers: hdrs,
        body: JSON.stringify({ baseUrl: oldUrl, password: 'OldPassword!1' }),
      });
      expect(fullRes.status).toBe(200);
      const fullJson = (await fullRes.json()) as { sourceKind: string; restored: Record<string, number> };
      expect(fullJson.sourceKind).toBe('remote-full');
      expect(fullJson.restored.modelProvidersWithKeys).toBe(1);
      expect(fullJson.restored.attachments).toBe(1);
      expect(server.db.getModelConfigRow().config.providers.find((p) => p.id === 'p-remote')?.apiKey).toBe('sk-remote-full-key-777');

      // 1b. Compatibility fallback when /host-export returns 404
      supportFullExport = false;
      const pvRes = await fetch(`${baseUrl}/admin/api/migrate/legacy/remote/preview`, {
        method: 'POST',
        headers: hdrs,
        body: JSON.stringify({ baseUrl: oldUrl, password: 'OldPassword!1' }),
      });
      expect(pvRes.status).toBe(200);
      const pvJson = (await pvRes.json()) as { preview: { previewId: string; sourceKind: string; missingApiKeyProviders: Array<{ id: string }> } };
      expect(pvJson.preview.sourceKind).toBe('remote-compat');
      expect(pvJson.preview.missingApiKeyProviders.some((p) => p.id === 'p-compat')).toBe(true);
      expect(revokedDeviceId).toBe('dev-temp-1');

      const execRes = await fetch(`${baseUrl}/admin/api/migrate/legacy/remote/execute`, {
        method: 'POST',
        headers: hdrs,
        body: JSON.stringify({
          previewId: pvJson.preview.previewId,
          apiKeyOverrides: { 'p-compat': 'sk-override-compat-555' },
        }),
      });
      expect(execRes.status).toBe(200);
      expect(server.db.getModelConfigRow().config.providers.find((p) => p.id === 'p-compat')?.apiKey).toBe('sk-override-compat-555');

      // 1c. Legacy config-backup JSON via /admin/api/backup/import
      const cbRes = await fetch(`${baseUrl}/admin/api/backup/import`, {
        method: 'POST',
        headers: hdrs,
        body: JSON.stringify({
          kind: LEGACY_CONFIG_BACKUP_KIND,
          schemaVersion: 1,
          sections: {
            skills: [{ id: 'cb-sk1', name: 'BackupSkill', files: [{ path: 'SKILL.md', encoding: 'utf8', content: '# Hi' }] }],
          },
        }),
      });
      expect(cbRes.status).toBe(200);
      const cbJson = (await cbRes.json()) as { ok: boolean; legacyFormat: boolean; restored: Record<string, number> };
      expect(cbJson.legacyFormat).toBe(true);
      expect(cbJson.restored.skills).toBe(1);
    } finally {
      await new Promise<void>((resolve) => mockOldHost.close(() => resolve()));
    }
  });

  it('imports complete legacy layout: botOwners, group.json FK order, nested cron/webhook automations, workflows, send-message subtypes, assets, canvases, tasks, voice calls, devices, settings & historical usage', async () => {
    const srcRoot = mkTemp('rokbot-r66-full-src-');
    const dataDir = path.join(srcRoot, 'legacy-data');
    const hostDataDir = path.join(dataDir, 'runtime', 'host-data');
    // Group ID intentionally sorts BEFORE member ID to verify two-pass FK binding
    const groupId = '0000-group-chat';
    const memberId = 'zzzz-member-bot';
    const blankAgentId = '1111-blank-new-agent';
    const blankBotId = '2222-blank-new-bot';
    const emptyNamedId = '3333-empty-hacker-news';
    const groupDir = path.join(hostDataDir, 'agents', groupId);
    const memberDir = path.join(hostDataDir, 'agents', memberId);
    const blankAgentDir = path.join(hostDataDir, 'agents', blankAgentId);
    const blankBotDir = path.join(hostDataDir, 'agents', blankBotId);
    const emptyNamedDir = path.join(hostDataDir, 'agents', emptyNamedId);

    fs.mkdirSync(path.join(groupDir), { recursive: true });
    fs.mkdirSync(blankAgentDir, { recursive: true });
    fs.mkdirSync(blankBotDir, { recursive: true });
    fs.mkdirSync(emptyNamedDir, { recursive: true });
    fs.mkdirSync(path.join(memberDir, 'assets'), { recursive: true });
    fs.mkdirSync(path.join(memberDir, 'attachments'), { recursive: true });
    fs.mkdirSync(path.join(memberDir, 'automations', 'daily-cron'), { recursive: true });
    fs.mkdirSync(path.join(memberDir, 'automations', 'qq-hook'), { recursive: true });
    fs.mkdirSync(path.join(memberDir, 'voice-calls'), { recursive: true });
    fs.mkdirSync(path.join(hostDataDir, 'tenants'), { recursive: true });
    fs.mkdirSync(path.join(hostDataDir, 'workflows', 'wf-demo'), { recursive: true });
    fs.mkdirSync(path.join(dataDir, 'canvases', 'cv-1'), { recursive: true });
    fs.mkdirSync(path.join(dataDir, 'usage'), { recursive: true });

    const routing = {
      version: 1,
      providers: [
        {
          id: 'prov-local',
          name: 'Local Splash',
          apiFormat: 'openai',
          baseUrl: 'http://host.docker.internal:18000/v1',
          apiKey: 'sk-local-test',
        },
      ],
      profiles: [{ id: 'prof-local', name: 'Local', providerId: 'prov-local', model: 'qwen', efforts: ['default'] }],
      defaultRoute: { profileId: 'prof-local', effort: 'default', fallbacks: [] },
      botRoutes: {},
    };
    fs.writeFileSync(path.join(dataDir, 'model.env'), `ROKBOT_MODEL_ROUTING=${JSON.stringify(routing)}\n`);
    fs.writeFileSync(
      path.join(dataDir, 'media.json'),
      JSON.stringify({ version: 1, providers: [{ id: 'm1', baseUrl: 'http://host.docker.internal:18765/v1' }], models: [] }),
    );
    const adminHash = makeLegacyScrypt('LegacyAdmin!999');
    const huiHash = makeLegacyScrypt('HuiPass!123');
    fs.writeFileSync(
      path.join(dataDir, 'auth.json'),
      JSON.stringify({
        version: 1,
        admin: adminHash,
        users: [
          { id: 'default', username: 'admin', displayName: '管理员', role: 'admin', isPrimary: true, passwordHash: adminHash },
          { id: 'u_hui', username: 'huihui', displayName: '会会', role: 'admin', isPrimary: false, passwordHash: huiHash },
        ],
        devices: [
          { id: 'dev-active-1', name: 'Mac Mini', platform: 'desktop', hash: 'a'.repeat(64), createdAt: '2026-11-15T10:00:00.000Z', revokedAt: null, lastSeenAt: '2026-12-01T10:00:00.000Z' },
          { id: 'dev-revoked-1', name: 'Old', platform: 'android', hash: 'b'.repeat(64), createdAt: '2026-11-15T10:00:00.000Z', revokedAt: '2026-11-16T10:00:00.000Z', lastSeenAt: '2026-11-15T10:00:00.000Z' },
        ],
      }),
    );
    fs.writeFileSync(
      path.join(dataDir, 'user-profile.json'),
      JSON.stringify({ version: 1, displayName: 'IKUN', avatarDataUrl: 'data:image/png;base64,iVBORw0KGgo=' }),
    );
    fs.writeFileSync(
      path.join(hostDataDir, 'tenants', 'bot-owners.json'),
      JSON.stringify({ version: 1, botOwners: { [memberId]: { ownerId: 'u_hui', tenantId: 'u_hui' } } }),
    );
    fs.writeFileSync(
      path.join(dataDir, 'tenants.json'),
      JSON.stringify({ version: 1, userSettings: { u_hui: { userTimeZone: 'Asia/Shanghai' } } }),
    );
    fs.writeFileSync(
      path.join(hostDataDir, 'settings.json'),
      JSON.stringify({
        userTimeZone: 'Asia/Shanghai',
        pinnedAgentIds: [memberId],
        sidebarSections: [
          { id: 'sec-1', name: '核心项目', agentIds: [memberId], isCollapsed: true },
          { id: '__agents__', name: 'Unassigned', agentIds: [], isCollapsed: false },
        ],
        localToolPermission: 'always',
        botColorInChatEnabled: true,
      }),
    );
    fs.writeFileSync(
      path.join(dataDir, 'suggestions-settings.json'),
      JSON.stringify({
        version: 1,
        enabled: true,
        aiEnabled: true,
        completionEnabled: true,
        learningEnabled: true,
        localCompletionEnabled: true,
        quickPhrases: [{ id: 'p_abc123', text: '进展如何' }],
        updatedAt: '2026-12-02T19:24:14.275Z',
      }),
    );
    fs.writeFileSync(
      path.join(dataDir, 'suggestions-habits.json'),
      JSON.stringify({ version: 1, agents: { [memberId]: { profile: { frequent: [{ key: '在吗', text: '在吗', count: 3, at: 1796000000000 }] } } } }),
    );
    fs.writeFileSync(path.join(hostDataDir, 'workflows', 'wf-demo', 'SKILL.md'), '# Workflow Demo\nStep 1');
    fs.writeFileSync(path.join(dataDir, 'canvases', 'cv-1', 'meta.json'), JSON.stringify({ id: 'cv-1', agentId: memberId, title: 'Demo Canvas', visibility: 'private' }));
    fs.writeFileSync(path.join(dataDir, 'canvases', 'cv-1', 'source.canvas.tsx'), 'export default function App() { return <div>Hi</div>; }');
    fs.writeFileSync(path.join(dataDir, 'canvases', 'cv-1', 'bundle.js'), 'console.log("legacy-bundle-ok");');
    fs.writeFileSync(
      path.join(dataDir, 'usage', '2026-11-20.jsonl'),
      JSON.stringify({ id: 'u-hist-1', at: '2026-11-20T08:00:00.000Z', model: 'qwen', kind: 'chat', status: 'ok', input: 100, output: 50, agentId: memberId, userId: 'default', durationMs: 1200, ttftMs: 200, generationMs: 1000 }) + '\n',
    );

    // Group + Member
    fs.writeFileSync(path.join(groupDir, 'profile.json'), JSON.stringify({ name: 'Team Group' }));
    fs.writeFileSync(path.join(groupDir, 'group.json'), JSON.stringify({ version: 1, memberIds: [memberId] }));
    fs.writeFileSync(path.join(memberDir, 'profile.json'), JSON.stringify({ name: 'Member Bot', avatarShape: 'tablet', avatarColor: 'cyan' }));
    fs.writeFileSync(path.join(memberDir, 'settings.json'), JSON.stringify({ voiceId: 'castor' }));
    fs.writeFileSync(path.join(memberDir, 'attachments', 'pic.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    fs.writeFileSync(path.join(memberDir, 'assets', 'gen-1.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    fs.writeFileSync(
      path.join(memberDir, 'automations', 'daily-cron', 'automation.json'),
      JSON.stringify({ name: 'Daily Check', prompt: 'Check status', schedule: '0 9 * * *', enabled: true }),
    );
    fs.mkdirSync(path.join(memberDir, 'automations', 'every-30m'), { recursive: true });
    fs.writeFileSync(
      path.join(memberDir, 'automations', 'every-30m', 'automation.json'),
      JSON.stringify({ name: 'Every 30m', prompt: 'Poll', schedule: '@every 30m', enabled: true }),
    );
    fs.writeFileSync(
      path.join(memberDir, 'automations', 'qq-hook', 'automation.json'),
      JSON.stringify({ name: 'QQ Hook', prompt: 'Handle msg', trigger: { type: 'webhook' }, enabled: true }),
    );
    fs.writeFileSync(
      path.join(memberDir, 'tracked-tasks.json'),
      JSON.stringify({ tasks: [{ key: 'T-1', title: 'Ship v2', status: 'done', notes: 'all green' }] }),
    );
    fs.writeFileSync(
      path.join(memberDir, 'voice-calls', 'vc-1.json'),
      JSON.stringify({ callId: 'vc-1', startedAtMs: 1796000000000, endedAtMs: 1796000010000, durationMs: 10000, ending: 'disconnected', turns: [{ id: 't1', speaker: 'user', text: 'hello' }] }),
    );

    const oldDb = new Database(path.join(memberDir, 'store.db'));
    oldDb.exec('CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;');
    oldDb.exec('CREATE TABLE transcript_entries (seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, entry TEXT NOT NULL) STRICT;');
    oldDb.prepare('INSERT INTO transcript_entries (seq, id, entry) VALUES (?, ?, ?)').run(
      1, 'e-text',
      JSON.stringify({ kind: 'send-message', id: 'e-text', message: { type: 'text', content: 'plain text' }, timestampMs: 1795000000000 }),
    );
    oldDb.prepare('INSERT INTO transcript_entries (seq, id, entry) VALUES (?, ?, ?)').run(
      2, 'e-att',
      JSON.stringify({
        kind: 'send-message', id: 'e-att',
        message: { type: 'attachment', url: `file:///data/runtime/host-data/agents/${memberId}/attachments/pic.png`, source_path: `/data/runtime/host-data/agents/${memberId}/assets/gen-1.png`, file_name: 'pic.png' },
        timestampMs: 1795000005000,
      }),
    );
    oldDb.prepare('INSERT INTO transcript_entries (seq, id, entry) VALUES (?, ?, ?)').run(
      3, 'e-widget',
      JSON.stringify({ kind: 'send-message', id: 'e-widget', message: { type: 'widget', widget: { prompt: 'Choose', options: [{ label: 'A', value: 'a' }] } }, timestampMs: 1795000010000 }),
    );
    oldDb.close();

    // Blank draft New Agent (hex-encoded kv.metadata, numeric createdAt, empty profile) -> should be skipped
    fs.writeFileSync(path.join(blankAgentDir, 'profile.json'), JSON.stringify({ name: 'New Agent', description: '', title: '' }));
    const blankDb = new Database(path.join(blankAgentDir, 'store.db'));
    blankDb.exec('CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;');
    blankDb.exec('CREATE TABLE transcript_entries (seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, entry TEXT NOT NULL) STRICT;');
    blankDb.prepare('INSERT INTO kv (key, value) VALUES (?, ?)').run(
      'metadata',
      Buffer.from(JSON.stringify({ agentId: blankAgentId, name: 'New Agent', createdAt: 1795092967136 }), 'utf8').toString('hex'),
    );
    blankDb.close();

    // Blank draft New Bot (namedBy: app, 0 messages) -> should be skipped
    fs.writeFileSync(path.join(blankBotDir, 'profile.json'), JSON.stringify({ name: 'New Bot', description: '', title: '', namedBy: 'app' }));
    const blankBotDb = new Database(path.join(blankBotDir, 'store.db'));
    blankBotDb.exec('CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;');
    blankBotDb.exec('CREATE TABLE transcript_entries (seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, entry TEXT NOT NULL) STRICT;');
    blankBotDb.prepare('INSERT INTO kv (key, value) VALUES (?, ?)').run(
      'metadata',
      Buffer.from(JSON.stringify({ agentId: blankBotId, name: 'New Agent', createdAt: 1794761396424 }), 'utf8').toString('hex'),
    );
    blankBotDb.close();

    // Legitimate empty user-named bot (hex-encoded kv.metadata, numeric createdAt) -> MUST be kept with historical ts
    fs.writeFileSync(path.join(emptyNamedDir, 'profile.json'), JSON.stringify({ name: 'Hacker News', description: 'HN helper', title: 'HN', namedBy: 'user' }));
    const emptyNamedDb = new Database(path.join(emptyNamedDir, 'store.db'));
    emptyNamedDb.exec('CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;');
    emptyNamedDb.exec('CREATE TABLE transcript_entries (seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, entry TEXT NOT NULL) STRICT;');
    emptyNamedDb.prepare('INSERT INTO kv (key, value) VALUES (?, ?)').run(
      'metadata',
      Buffer.from(JSON.stringify({ agentId: emptyNamedId, name: 'New Agent', createdAt: 1794762628178 }), 'utf8').toString('hex'),
    );
    emptyNamedDb.close();

    const { server, baseUrl } = await startTargetHost();
    const admin = server.db.getFirstAdminUser()!;
    const { parseLegacyDataDirectory, importLegacyHostBundle } = await import('../src/server/legacy-migrate.js');
    const bundle = await parseLegacyDataDirectory(dataDir, { includeTranscripts: true, includeAttachments: true, includeUsage: true });
    const deps = {
      db: server.db, auth: server.auth, bus: server.bus, router: server.router, kernel: server.kernel,
      modelOAuth: server.modelOAuth, boxManager: server.boxManager, scheduler: server.scheduler,
      connectors: server.connectors, cuaRelay: server.cuaRelay, attachments: server.attachments,
    };
    const res = importLegacyHostBundle(deps, admin.id, bundle, {
      conflictStrategy: 'overwrite',
      pauseImportedAutomations: true,
      preservePrimaryPassword: true,
      includeDevices: true,
      rewriteDockerInternalHost: true,
    });

    expect(res.ok).toBe(true);
    expect(res.restored.agents).toBe(3);
    expect(server.db.getAgentRecord(blankAgentId)).toBeNull();
    expect(server.db.getAgentRecord(blankBotId)).toBeNull();
    expect(server.db.getAgentRecord(emptyNamedId)?.name).toBe('Hacker News');
    expect(server.db.getAgentRecord(emptyNamedId)?.createdAtMs).toBe(1794762628178);
    expect(server.db.getAgentRecord(emptyNamedId)?.lastActivityAtMs).toBe(1794762628178);
    expect(res.warnings.some((w) => w.includes('已跳过 2 个旧版空白草稿'))).toBe(true);
    expect(res.restored.assets).toBe(1);
    expect(res.restored.tasks).toBe(1);
    expect(res.restored.voiceCalls).toBe(1);
    expect(res.restored.devices).toBe(1);
    expect(res.restored.suggestionHabits).toBe(1);
    expect(res.restored.automations).toBe(3);
    expect(res.restored.skills).toBe(1);
    expect(res.restored.canvases).toBe(1);
    expect(res.restored.usage).toBe(1);

    // Owner mapping from bot-owners.json
    expect(server.db.getAgentRecord(memberId)?.ownerUserId).toBe('u_hui');
    expect(server.db.getAgentRecord(memberId)?.lastActivityAtMs).toBe(1795000010000);
    // Group members bound cleanly in second pass
    const groupMembers = server.db.db.prepare('SELECT member_agent_id FROM group_members WHERE group_id = ?').all(groupId) as Array<{ member_agent_id: string }>;
    expect(groupMembers.map((m) => m.member_agent_id)).toEqual([memberId]);
    // send-message subtypes preserved while plain text flattened
    expect((server.db.getTranscriptEntry(memberId, 'e-text') as Record<string, unknown>)?.kind).toBe('message');
    const attEntry = server.db.getTranscriptEntry(memberId, 'e-att') as Record<string, unknown>;
    expect(attEntry?.kind).toBe('send-message');
    const attMsg = attEntry?.message as Record<string, string>;
    expect(attMsg.url).toContain(server.db.agentsDir);
    expect(attMsg.source_path).toContain(`${path.join(server.db.agentsDir, memberId, 'assets', 'gen-1.png')}`);
    expect((server.db.getTranscriptEntry(memberId, 'e-widget') as Record<string, unknown>)?.kind).toBe('send-message');
    // Automations: 2 cron (incl. @every 30m -> */30 * * * *) + 1 webhook, all paused
    const autos = server.scheduler.listForAgent(memberId) as Array<{ name: string; triggerType: string; cron: string; enabled: boolean }>;
    expect(autos.map((a) => a.triggerType).sort()).toEqual(['cron', 'cron', 'webhook']);
    expect(autos.find((a) => a.name === 'Every 30m')?.cron).toBe('*/30 * * * *');
    expect(autos.every((a) => a.enabled === false)).toBe(true);
    // Canvas TSX preserved and bundle.js HTML wrapper generated
    const cvRow = server.db.db.prepare('SELECT source_tsx, html FROM canvases WHERE id = ?').get('cv-1') as { source_tsx: string; html: string };
    expect(cvRow.source_tsx).toContain('App');
    expect(cvRow.html).toContain('legacy-bundle-ok');
    expect(cvRow.html).toContain('<div id="root"></div>');
    // Primary password preserved & user profile updated
    const legacyLogin = server.auth.login({ username: 'admin', password: 'LegacyAdmin!999', deviceName: 'Verify', platform: 'web' }, 'http://127.0.0.1');
    expect(legacyLogin.user.displayName).toBe('IKUN');
    // Custom quick phrases migrated to both global 'suggestions' and per-user 'suggestions:<uid>' scopes
    const globalSugg = JSON.parse((server.db.db.prepare('SELECT settings_json FROM host_settings WHERE scope = ?').get('suggestions') as { settings_json: string }).settings_json) as { quickPhrases: Array<{ id: string; text: string }> };
    expect(globalSugg.quickPhrases).toEqual([{ id: 'p_abc123', text: '进展如何' }]);
    const userSuggRow = server.db.db.prepare('SELECT settings_json FROM host_settings WHERE scope = ?').get(`suggestions:${admin.id}`) as { settings_json: string };
    expect((JSON.parse(userSuggRow.settings_json) as { quickPhrases: Array<{ id: string; text: string }> }).quickPhrases).toEqual([{ id: 'p_abc123', text: '进展如何' }]);
    const suggSettingsRes = await fetch(`${baseUrl}/local/suggestions/settings`, {
      headers: { Authorization: `Bearer ${legacyLogin.token}` },
    });
    expect(suggSettingsRes.status).toBe(200);
    const suggSettingsBody = (await suggSettingsRes.json()) as { quickPhrases: Array<{ id: string; text: string }> };
    expect(suggSettingsBody.quickPhrases).toEqual([{ id: 'p_abc123', text: '进展如何' }]);
    const suggPhrasesRes = await fetch(`${baseUrl}/local/suggestions/phrases`, {
      headers: { Authorization: `Bearer ${legacyLogin.token}` },
    });
    expect(suggPhrasesRes.status).toBe(200);
    const suggPhrasesBody = (await suggPhrasesRes.json()) as { quickPhrases: Array<{ id: string; text: string }> };
    expect(suggPhrasesBody.quickPhrases).toEqual([{ id: 'p_abc123', text: '进展如何' }]);
    // Docker internal URLs rewritten
    expect(server.db.getModelConfigRow().config.providers[0]?.baseUrl).toBe('http://127.0.0.1:18000/v1');
    expect(fs.readFileSync(path.join(server.db.dataDir, 'media.json'), 'utf8')).toContain('http://127.0.0.1:18765/v1');
    // Settings pinnedAgentIds & sidebarSections preserved
    const settings = server.db.getHostSettings(admin.id);
    expect(settings.pinnedAgentIds).toEqual([memberId]);
    expect(settings.sidebarSections.map((s) => s.id)).toEqual(['sec-1']);
    expect(settings.sidebarSections[0]?.collapsed).toBe(true);
    // Historical usage timestamp preserved + idempotent re-run
    const usageRow = server.db.db.prepare('SELECT created_at_ms FROM usage_ledger WHERE id = ?').get('u-hist-1') as { created_at_ms: number };
    expect(usageRow.created_at_ms).toBe(Date.parse('2026-11-20T08:00:00.000Z'));
    importLegacyHostBundle(deps, admin.id, bundle, { conflictStrategy: 'merge', pauseImportedAutomations: true });
    expect((server.db.db.prepare('SELECT COUNT(*) as c FROM usage_ledger WHERE id = ?').get('u-hist-1') as { c: number }).c).toBe(1);
    expect((server.db.db.prepare('SELECT COUNT(*) as c FROM devices WHERE id = ?').get('dev-active-1') as { c: number }).c).toBe(1);
    expect((server.db.db.prepare('SELECT COUNT(*) as c FROM devices WHERE id = ?').get('dev-revoked-1') as { c: number }).c).toBe(0);
    // Re-run with merge is idempotent on usage ledger & devices
    importLegacyHostBundle(deps, admin.id, bundle, { conflictStrategy: 'merge', pauseImportedAutomations: true });
    expect((server.db.db.prepare('SELECT COUNT(*) as c FROM usage_ledger WHERE id = ?').get('u-hist-1') as { c: number }).c).toBe(1);
    expect((server.db.db.prepare('SELECT COUNT(*) as c FROM devices WHERE id = ?').get('dev-active-1') as { c: number }).c).toBe(1);
  });
});
