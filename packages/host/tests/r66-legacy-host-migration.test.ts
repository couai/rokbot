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
    const pv2 = await fetch(`${baseUrl}/admin/api/migrate/legacy/archive/preview`, {
      method: 'POST',
      headers: { ...hdrs, 'Content-Type': 'application/json' },
      body: JSON.stringify({ localPath: legacyDir }),
    });
    const pv2Json = (await pv2.json()) as { preview: { previewId: string } };
    const exec2 = await fetch(`${baseUrl}/admin/api/migrate/legacy/archive/execute`, {
      method: 'POST',
      headers: { ...hdrs, 'Content-Type': 'application/json' },
      body: JSON.stringify({ previewId: pv2Json.preview.previewId, conflictStrategy: 'merge' }),
    });
    const exec2Json = (await exec2.json()) as { skipped: Record<string, number>; restored: Record<string, number> };
    expect(exec2Json.restored.transcripts).toBe(0);
    expect(exec2Json.skipped.transcripts).toBe(1);
    expect(exec2Json.skipped.attachments).toBe(1);
    expect(exec2Json.skipped.automations).toBe(1);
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
});
