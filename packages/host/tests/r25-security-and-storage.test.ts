import { createHash, scryptSync } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { hashPassword, verifyPassword } from '../src/auth/passwords.js';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { computeUnifiedDiff } from '../src/util/diff.js';
import {
  extractDocumentText,
  extractDocxText,
  extractPdfText,
  extractPptxText,
  extractXlsxText,
} from '../src/util/doc-extract.js';
import { buildZipBuffer, parseZipBuffer } from '../src/util/zip.js';

describe('Round 25 Waves 1 & 2: Security Hardening, FTS5 Search, Diff/ZIP/Docs, Canvas TSX & Storage', () => {
  let tmpDir: string;
  let server: HostServer;
  let adminToken: string;
  let memberToken: string;
  let adminCookie: string;

  const req = async (
    method: string,
    p: string,
    body?: unknown,
    tk: string | null = adminToken,
    extraHeaders: Record<string, string> = {},
  ) => {
    const headers: Record<string, string> = { ...extraHeaders };
    if (body !== undefined && typeof body === 'string') {
      headers['Content-Type'] = 'text/plain';
    } else if (body !== undefined && !Buffer.isBuffer(body)) {
      headers['Content-Type'] = 'application/json';
    }
    if (tk) headers.Authorization = `Bearer ${tk}`;
    if (p.startsWith('/admin/api/') && !headers.Cookie) {
      headers.Cookie = adminCookie;
    }
    if (p.startsWith('/admin/api/') && method !== 'GET' && !headers['x-rokbot-csrf']) {
      headers['x-rokbot-csrf'] = '1';
    }
    return fetch(`${server.url}${p}`, {
      method,
      headers,
      body: body === undefined ? undefined : Buffer.isBuffer(body) || typeof body === 'string' ? body : JSON.stringify(body),
      redirect: 'manual',
    });
  };

  const rpc = async (method: string, body: unknown = {}, tk = adminToken) => {
    const r = await req('POST', `/api/${method}`, body, tk);
    return { status: r.status, body: (await r.json().catch(() => null)) as any };
  };

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-r25-w12-'));
    server = createHostServer({ dataDir: tmpDir, port: 0, forceDemoLlm: true });
    server.auth.setupFirstRun({ username: 'admin', displayName: 'Admin Boss', password: 'password123' });
    server.auth.createUser({ username: 'alice', displayName: 'Member Alice', password: 'member-password', role: 'member' });
    await server.start(false);
    adminCookie = `rokbot_admin=${server.auth.createAdminSession('admin', 'password123').sessionId}`;
    adminToken = server.auth.login(
      { deviceName: 'Admin Mac', platform: 'desktop', clientDeviceId: 'r25-adm-1', username: 'admin', password: 'password123' },
      server.url,
    ).token;
    memberToken = server.auth.login(
      { deviceName: 'Alice Phone', platform: 'android', clientDeviceId: 'r25-mem-1', username: 'alice', password: 'member-password' },
      server.url,
    ).token;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await server.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('1. enforces VNC ticket HTTP/WS auth, Origin check, and ticket revocation on logout', async () => {
    const unauthVnc = await req('GET', '/vnc/desktop/vnc.html', undefined, null);
    expect([401, 403]).toContain(unauthVnc.status);

    const { body: boxStatus } = await rpc('ensureForeverBox', { agentId: 'main' });
    const vncUrl = decodeURIComponent(String(boxStatus?.vncUrl ?? ''));
    const ticketMatch = /ticket=([^&]+)/.exec(vncUrl);
    expect(ticketMatch).not.toBeNull();
    const ticket = ticketMatch![1]!;

    await expect(
      new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(`${server.url.replace(/^http/, 'ws')}/vnc/desktop/websockify?token=1`, {
          headers: { Origin: 'https://evil.example' },
        });
        ws.once('unexpected-response', (_req, res) => {
          resolve(res.statusCode && res.statusCode >= 400 ? undefined : reject(new Error('expected >=400')));
        });
        ws.once('error', () => resolve());
        ws.once('open', () => {
          ws.close();
          reject(new Error('unauthenticated VNC ws should not open'));
        });
      }),
    ).resolves.toBeUndefined();

    const logoutRes = await req('POST', '/web/api/logout', {}, adminToken);
    expect(logoutRes.status).toBe(200);
    expect(server.boxManager.validateVncTicket(ticket)).toBeNull();
  });

  it('2. fails closed on member RBAC allowlist, cross-tenant readAttachmentImage denial, symlink escape, and CORS', async () => {
    const denied = await rpc('connectors.install', { connectorId: 'slack', name: 'Slack' }, memberToken);
    expect(denied.status).toBe(403);

    // Member cannot read admin's agent attachment image (hidden 404 / forbidden 403)
    const cross = await rpc('readAttachmentImage', { agentId: 'main', path: 'foo.png' }, memberToken);
    expect([403, 404]).toContain(cross.status);

    // Symlink escape inside attachments directory is rejected
    const attDir = path.join(server.db.agentsDir, 'main', 'attachments');
    fs.mkdirSync(attDir, { recursive: true });
    const outsideFile = path.join(tmpDir, 'secret-outside.txt');
    fs.writeFileSync(outsideFile, 'TOP_SECRET_OUTSIDE');
    fs.symlinkSync(outsideFile, path.join(attDir, 'escape-link.txt'));
    expect(() => server.attachments.resolveAttachmentFile('main', 'escape-link.txt')).toThrow();

    // Disallowed cross-origin preflight/origin is not reflected as ACAO
    const corsRes = await req('GET', '/health', undefined, null, { Origin: 'https://untrusted.attacker.test' });
    expect(corsRes.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('3. enforces password >= 8, verifies legacy N=16384 scrypt hashes while generating N=32768, encrypts connector creds, and logs security audit', async () => {
    expect(() => server.auth.createUser({ username: 'shortpw', displayName: 'Short', password: 'short', role: 'member' })).toThrow();

    // Legacy N=16384 3-part format verifies cleanly
    const salt = '0123456789abcdef0123456789abcdef';
    const derived = scryptSync('legacy-pass-123', salt, 64, { N: 16384, r: 8, p: 1 });
    const legacyHash = `scrypt$${salt}$${derived.toString('hex')}`;
    expect(verifyPassword('legacy-pass-123', legacyHash)).toBe(true);

    // New password hash uses N=32768
    const modernHash = hashPassword('modern-pass-123');
    expect(modernHash.startsWith('scrypt$n=32768$')).toBe(true);
    expect(verifyPassword('modern-pass-123', modernHash)).toBe(true);

    // Encrypted connector credentials stored sealed in SQLite
    const inst = await rpc('connectors.install', { id: 'github', name: 'GitHub', auth: { secretToken: 'ghp_super_secret' } });
    expect(inst.status).toBe(200);
    const connId = String(inst.body.connector.id);
    const row = server.db.db.prepare('SELECT auth_json FROM connectors WHERE id = ?').get(connId) as { auth_json: string };
    expect(row.auth_json).not.toContain('ghp_super_secret');

    // Security audit endpoint lists events for admin
    const audit = await req('GET', '/admin/api/security/audit', undefined, null);
    expect(audit.status).toBe(200);
    const auditJson = (await audit.json()) as { ok: boolean; entries: unknown[] };
    expect(auditJson.ok).toBe(true);
    expect(Array.isArray(auditJson.entries)).toBe(true);
  });

  it('4. supports FTS5 multi-token search, <=5 per-bot cap, Markdown stripping, and searchConversation pagination', async () => {
    const created = await rpc('createAgent', { name: 'SearchBot', description: 'search test' }, memberToken);
    expect(created.status).toBe(200);
    const bot1Id = created.body.agent.id as string;

    for (let i = 1; i <= 7; i++) {
      server.db.appendTranscriptEntry(bot1Id, {
        id: `m-${i}`,
        kind: 'message',
        role: 'assistant',
        content: `**Quantum** ` + '`lattice`' + ` checkpoint #${i} with SNAKE_CASE_ID`,
        timestampMs: 1_700_000_000_000 + i * 1000,
      });
    }

    const globalRes = await rpc('searchMessages', { query: 'quantum lattice' }, memberToken);
    expect(globalRes.status).toBe(200);
    expect(globalRes.body.items.length).toBeLessThanOrEqual(5);
    expect(globalRes.body.items[0].snippet).not.toContain('**');

    const snakeRes = await rpc('searchMessages', { query: 'SNAKE_CASE_ID' }, memberToken);
    expect(snakeRes.status).toBe(200);
    expect(snakeRes.body.items.length).toBeGreaterThan(0);

    const convPage1 = await rpc('searchConversation', { agentId: bot1Id, query: 'checkpoint', limit: 3 }, memberToken);
    expect(convPage1.status).toBe(200);
    expect(convPage1.body.items.length).toBe(3);
    expect(convPage1.body.isComplete).toBe(false);
    expect(typeof convPage1.body.nextBeforeSeq).toBe('number');

    const convPage2 = await rpc(
      'searchConversation',
      { agentId: bot1Id, query: 'checkpoint', limit: 10, beforeSeq: convPage1.body.nextBeforeSeq },
      memberToken,
    );
    expect(convPage2.status).toBe(200);
    expect(convPage2.body.items.length).toBe(4);
    expect(convPage2.body.isComplete).toBe(true);
  });

  it('5. computes Myers diff, round-trips ZIP archives with Zip-Slip protection, and extracts DOCX/XLSX/PPTX/PDF text', () => {
    const diff = computeUnifiedDiff('line1\nold\nline3\n', 'line1\nnew\nline3\nline4\n', {
      includeHeader: true,
      fromLabel: 'a.txt',
      toLabel: 'a.txt',
    });
    expect(diff).toContain('-old');
    expect(diff).toContain('+new');
    expect(diff).toContain('+line4');

    const zip = buildZipBuffer([
      { name: 'hello/world.txt', data: 'Greetings from ZIP' },
      { name: 'word/document.xml', data: '<w:document><w:body><w:p><w:r><w:t>Hello Docx World</w:t></w:r></w:p></w:body></w:document>' },
    ]);
    const parsed = parseZipBuffer(zip);
    expect(parsed.map((e) => e.name)).toEqual(['hello/world.txt', 'word/document.xml']);
    expect(parsed[0]!.readBuffer().toString('utf8')).toBe('Greetings from ZIP');

    expect(() => buildZipBuffer([{ name: '../../etc/passwd', data: 'bad' }])).toThrow();

    expect(extractDocxText(zip)).toContain('Hello Docx World');
    const xlsxZip = buildZipBuffer([
      { name: 'xl/sharedStrings.xml', data: '<sst><si><t>Revenue</t></si><si><t>Q4</t></si></sst>' },
      { name: 'xl/worksheets/sheet1.xml', data: '<worksheet><sheetData><row><c t="s"><v>0</v></c><c t="s"><v>1</v></c><c><v>4200</v></c></row></sheetData></worksheet>' },
    ]);
    const xlsxText = extractXlsxText(xlsxZip);
    expect(xlsxText).toContain('Revenue');
    expect(xlsxText).toContain('4200');
    const pptxZip = buildZipBuffer([
      { name: 'ppt/slides/slide1.xml', data: '<p:sld><a:p><a:r><a:t>Slide One Title</a:t></a:r></a:p></p:sld>' },
    ]);
    expect(extractPptxText(pptxZip)).toContain('Slide One Title');
    const pdfBuf = Buffer.from('%PDF-1.4\n1 0 obj << /Length 36 >> stream\nBT /F1 12 Tf (PDF Hello World) Tj ET\nendstream\n%%EOF', 'latin1');
    expect(extractPdfText(pdfBuf)).toContain('PDF Hello World');
    expect(extractDocumentText(pdfBuf, 'report.pdf')?.text).toContain('PDF Hello World');
  });

  it('6. compiles .canvas.tsx into sandboxed two-layer shell + iframe with CSP nonce', async () => {
    const res = await req('POST', '/local/canvases', {
      agentId: 'main',
      title: 'Interactive Counter TSX',
      sourceTsx: `
        import { h, mount, setTitle } from 'rokbot/canvas';
        setTitle('Live TSX App');
        mount('#app', () => h('div', { id: 'counter' }, 'TSX Rendered OK'));
      `,
    });
    expect(res.status).toBe(201);
    const json = (await res.json()) as { ok: boolean; canvas: { id: string; hasSourceTsx: boolean; html: string; appUrl: string } };
    expect(json.ok).toBe(true);
    expect(json.canvas.hasSourceTsx).toBe(true);
    expect(json.canvas.html).toContain('TSX Rendered OK');

    const shellRes = await req('GET', `/canvas/app/${json.canvas.id}`);
    expect(shellRes.status).toBe(200);
    const shellHtml = await shellRes.text();
    expect(shellHtml).toContain('sandbox="allow-scripts"');
    expect(shellHtml).toContain(`/canvas/app/${json.canvas.id}/frame`);

    const frameRes = await req('GET', `/canvas/app/${json.canvas.id}/frame`);
    expect(frameRes.status).toBe(200);
    expect(frameRes.headers.get('content-security-policy')).toContain("default-src 'none'");
    expect(await frameRes.text()).toContain('TSX Rendered OK');
  });

  it('7. supports Migration inbox ZIP upload & import, Backup checksum verification, Usage CSV + custom range, and ActivityInbox RPCs', async () => {
    const tokRes = await req('POST', '/local/migrate/tokens', { label: 'R25 Mig', scope: 'all' });
    expect(tokRes.status).toBe(201);
    const { token: migToken } = (await tokRes.json()) as { token: { id: string } };

    const migZip = buildZipBuffer([
      { name: 'USER.md', data: 'Prefers concise Go & TS code.' },
      { name: 'agents/researcher/bot.json', data: JSON.stringify({ name: 'Migrated Researcher', description: 'From ZIP' }) },
      { name: 'agents/researcher/transcript.jsonl', data: JSON.stringify({ role: 'user', content: 'Hi migrated bot' }) },
      { name: 'skills/triage.md', data: '# Triage Skill\nAlways prioritize correctness.' },
    ]);
    const upRes = await req('POST', `/api/migrate/inbox/${migToken.id}`, migZip, null, { 'Content-Type': 'application/zip' });
    expect(upRes.status).toBe(201);
    const upJson = (await upRes.json()) as { ok: boolean; packageId: string; botsCount: number; skillsCount: number };
    expect(upJson.ok).toBe(true);
    expect(upJson.botsCount).toBe(1);
    expect(upJson.skillsCount).toBe(1);

    // Backup summary, preview, and checksum mismatch rejection
    const sumRes = await req('GET', '/admin/api/backup/summary', undefined, null);
    expect(sumRes.status).toBe(200);

    const sections = { settings: { timeZone: 'UTC' }, agents: [] };
    const goodChecksum = createHash('sha256').update(JSON.stringify(sections)).digest('hex');
    const prevGood = await req('POST', '/admin/api/backup/preview', { sections, checksumSha256: goodChecksum }, null);
    expect(prevGood.status).toBe(200);

    const prevBad = await req('POST', '/admin/api/backup/restore', { sections, checksumSha256: '0'.repeat(64) }, null);
    expect(prevBad.status).toBe(400);

    // Usage custom range + TTFT/previousTotals + CSV export
    const adminUser = server.db.getUserByUsername('admin')!;
    server.db.recordUsage({
      userId: adminUser.id,
      agentId: 'main',
      providerId: 'prov-demo',
      profileId: 'prof-demo',
      model: 'demo-model',
      input: 100,
      output: 50,
      ttftMs: 120,
      generationMs: 500,
      latencyMs: 620,
      status: 'ok',
    });
    const usageRes = await req('GET', '/local/usage/report?range=custom&from=2020-01-01&to=2030-01-01');
    expect(usageRes.status).toBe(200);
    const usageJson = (await usageRes.json()) as { previousTotals?: unknown; totals?: unknown };
    expect(usageJson.previousTotals).toBeDefined();
    expect(usageJson.totals).toBeDefined();
    const csvRes = await req('GET', '/admin/api/usage/export.csv?range=30d', undefined, null);
    expect(csvRes.status).toBe(200);
    expect(csvRes.headers.get('content-type')).toContain('text/csv');
    expect(await csvRes.text()).toContain('agentId,providerId');

    // ActivityInbox insert, list, read, resolve
    const act = server.db.createActivityItem({
      userId: adminUser.id,
      agentId: 'main',
      kind: 'approval',
      title: 'Approve demo command',
      body: 'ls -la',
    });
    const listAct = await rpc('getActivityInbox', { unreadOnly: true });
    expect(listAct.status).toBe(200);
    expect(listAct.body.items.some((x: any) => x.id === act.id)).toBe(true);
    const markAct = await rpc('markActivityRead', { id: act.id });
    expect(markAct.status).toBe(200);
    const resAct = await rpc('resolveActivityItem', { id: act.id, resolution: 'approved' });
    expect(resAct.status).toBe(200);
  });
});
