import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HostDatabase } from '../src/storage/db.js';
import { extractSearchableTranscriptText } from '../src/storage/search.js';
import { EventBus } from '../src/events/bus.js';
import { AutomationScheduler, sanitizeWebhookHeaders } from '../src/kernel/scheduler.js';
import { detectCanvasRequiredConnectors } from '../src/server/local-routes.js';

function seedUser(db: HostDatabase, id: string, role: 'admin' | 'member' = 'member') {
  const now = Date.now();
  db.insertUser({
    id,
    username: `u_${id}`,
    displayName: `User ${id}`,
    role,
    passwordHash: 'hash',
    avatarDataUrl: null,
    createdAtMs: now,
    updatedAtMs: now,
  });
}

function seedAgent(db: HostDatabase, ownerUserId: string, id: string, name: string) {
  const now = Date.now();
  db.insertAgent({
    id,
    ownerUserId,
    name,
    title: name,
    description: '',
    instructions: '',
    role: 'assistant',
    avatarPath: null,
    avatarVersion: 1,
    avatarShape: 'circle',
    avatarColor: 'blue',
    avatarStyle: 'orb',
    isActive: true,
    isRunning: false,
    isComposingMessage: false,
    hasUnread: false,
    unreadCount: 0,
    lastViewedAtMs: 0,
    lastActivityAtMs: 0,
    awaitingUserResponse: null,
    activeProgress: null,
    notificationsEnabled: true,
    notifyOnUpdatesEnabled: true,
    isHiddenFromSidebar: false,
    origin: 'user',
    isGroup: false,
    voice: {},
    createdAtMs: now,
    updatedAtMs: now,
  });
}

const origFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = origFetch;
  vi.restoreAllMocks();
});

describe('Batch 3: FTS5 cross-bot messages & media search', () => {
  it('enforces multi-tenant isolation, excludes reasoning/thinking, and supports English & CJK search', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-b3-fts-'));
    try {
      const db = new HostDatabase(dir);
      seedUser(db, 'userA');
      seedUser(db, 'userB');
      seedAgent(db, 'userA', 'agentA1', 'Alpha');
      seedAgent(db, 'userA', 'agentA2', 'Beta');
      seedAgent(db, 'userB', 'agentB1', 'SecretBot');

      expect(
        extractSearchableTranscriptText({ id: 'r1', kind: 'reasoning', content: 'hidden chain' } as never),
      ).toBeNull();
      expect(
        extractSearchableTranscriptText({ id: 't1', kind: 'thinking', content: 'internal thought' } as never),
      ).toBeNull();

      db.appendTranscriptEntry('agentA1', {
        id: 'm1',
        kind: 'message',
        role: 'assistant',
        content: 'Quarterly roadmap deployment finalized.',
        timestampMs: Date.now() - 2000,
      } as never);
      db.appendTranscriptEntry('agentA1', {
        id: 'm-reason',
        kind: 'reasoning',
        content: 'SECRET_REASONING_TOKEN quarterly',
        timestampMs: Date.now() - 1500,
      } as never);
      db.appendTranscriptEntry('agentA2', {
        id: 'm2',
        kind: 'message',
        role: 'user',
        content: '请帮我整理下周的产品发布会清单',
        timestampMs: Date.now() - 1000,
      } as never);
      db.appendTranscriptEntry('agentB1', {
        id: 'm3',
        kind: 'message',
        role: 'assistant',
        content: 'Quarterly roadmap classified for userB only.',
        timestampMs: Date.now(),
      } as never);

      const userAAgents = db.listAgentRecordsForUser('userA', 'member');
      const enHits = db.searchTranscriptEntries({
        agents: userAAgents,
        query: 'roadmap',
        limit: 20,
        cursorOffset: 0,
      });
      expect(enHits.matches.map((m) => m.entryId)).toEqual(['m1']);

      const reasonHits = db.searchTranscriptEntries({
        agents: userAAgents,
        query: 'SECRET_REASONING_TOKEN',
        limit: 20,
        cursorOffset: 0,
      });
      expect(reasonHits.matches).toHaveLength(0);

      const zhHits = db.searchTranscriptEntries({
        agents: userAAgents,
        query: '发布会',
        limit: 20,
        cursorOffset: 0,
      });
      expect(zhHits.matches.map((m) => m.entryId)).toEqual(['m2']);

      // Media triggers & FTS5 search
      const now = Date.now();
      const insAtt = db.db.prepare(
        `INSERT INTO attachments (id, agent_id, user_id, file_name, file_path, mime_type, size_bytes, sha256, created_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      insAtt.run('att1', 'agentA1', 'userA', 'architecture-diagram.png', '/tmp/a1.png', 'image/png', 100, 'h1', now);
      insAtt.run('att2', 'agentA2', 'userA', '发布会预算表.pdf', '/tmp/a2.pdf', 'application/pdf', 200, 'h2', now);
      insAtt.run('att3', 'agentB1', 'userB', 'architecture-secret.png', '/tmp/b1.png', 'image/png', 300, 'h3', now);

      const allowedA = userAAgents.map((a) => a.id);
      const enMedia = db.searchMediaEntries({ allowedAgentIds: allowedA, query: 'architect', limit: 20, cursorOffset: 0 });
      expect(enMedia.items.map((i) => i.entryId)).toEqual(['att1']);

      const zhMedia = db.searchMediaEntries({ allowedAgentIds: allowedA, query: '预算表', limit: 20, cursorOffset: 0 });
      expect(zhMedia.items.map((i) => i.entryId)).toEqual(['att2']);

      const imgOnly = db.searchMediaEntries({
        allowedAgentIds: allowedA,
        kinds: new Set(['image']),
        limit: 20,
        cursorOffset: 0,
      });
      expect(imgOnly.items.map((i) => i.entryId)).toEqual(['att1']);

      db.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Batch 3: Webhook headers sanitization & outbound delivery', () => {
  it('validates custom headers and rejects CR/LF, invalid names, reserved HMAC, and >20 entries', () => {
    expect(sanitizeWebhookHeaders({ 'X-Team-Token': 'abc123' })).toEqual({ 'X-Team-Token': 'abc123' });
    expect(() => sanitizeWebhookHeaders({ 'X-Bad': 'line1\r\nline2' })).toThrow();
    expect(() => sanitizeWebhookHeaders({ 'Bad Header': 'val' })).toThrow();
    expect(() => sanitizeWebhookHeaders({ 'x-rokbot-signature-256': 'spoof' })).toThrow();
    const tooMany: Record<string, string> = {};
    for (let i = 0; i < 21; i += 1) tooMany[`X-H-${i}`] = '1';
    expect(() => sanitizeWebhookHeaders(tooMany)).toThrow();
  });

  it('persists targetUrl/headers, rotates secret, and sends custom headers without breaking HMAC', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-b3-wh-'));
    try {
      const db = new HostDatabase(dir);
      const bus = new EventBus(db);
      seedUser(db, 'userW');
      seedAgent(db, 'userW', 'agentW', 'HookBot');
      const scheduler = new AutomationScheduler(db, bus);
      const created = scheduler.createAutomation('agentW', {
        name: 'Deploy Hook',
        triggerType: 'webhook',
        cron: '',
        prompt: 'Handle deploy event',
      });
      const initial = scheduler.getWebhookCredential('agentW', created.id);
      expect(initial).toBeTruthy();

      const updated = scheduler.updateWebhookConfig('agentW', created.id, {
        targetUrl: 'https://hooks.example.com/callback',
        headers: { 'X-Team-Token': 'tok-xyz' },
        rotateSecret: true,
      });
      expect(updated?.targetUrl).toBe('https://hooks.example.com/callback');
      expect(updated?.headers).toEqual({ 'X-Team-Token': 'tok-xyz' });
      expect(updated?.secret).not.toBe(initial?.secret);

      const fetchMock = vi.fn(async () => new Response('{}', { status: 200 }));
      globalThis.fetch = fetchMock as unknown as typeof fetch;

      const delivered = await scheduler.deliverOutboundWebhook(updated!.webhookId, 'deploy.ok', { rev: 'abc' });
      expect(delivered.delivered).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const reqInit = (fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1];
      const hdrs = reqInit.headers as Record<string, string>;
      expect(hdrs['X-Team-Token']).toBe('tok-xyz');
      expect(hdrs['x-rokbot-signature-256']).toMatch(/^sha256=[a-f0-9]+$/);

      db.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Batch 3: Canvas annotations & connector detection', () => {
  it('supports full annotation CRUD and detects required connectors', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-b3-cnv-'));
    try {
      const db = new HostDatabase(dir);
      seedUser(db, 'userC');
      seedAgent(db, 'userC', 'agentC', 'Designer');
      const now = Date.now();
      db.db
        .prepare(
          `INSERT INTO canvases (id, agent_id, user_id, title, html, visibility, created_at_ms, updated_at_ms)
           VALUES (?, ?, ?, ?, ?, 'private', ?, ?)`,
        )
        .run('cnv-test-1', 'agentC', 'userC', 'Dashboard', '<div>hi</div>', now, now);

      const a = db.createCanvasAnnotation({
        canvasId: 'cnv-test-1',
        userId: 'userC',
        xPct: 42.5,
        yPct: 18.2,
        comment: 'Make chart larger',
      });
      expect(a.status).toBe('open');
      expect(db.listCanvasAnnotations('cnv-test-1')).toHaveLength(1);

      const resolved = db.updateCanvasAnnotationStatus('cnv-test-1', a.id, 'resolved');
      expect(resolved?.status).toBe('resolved');

      expect(db.deleteCanvasAnnotation('cnv-test-1', a.id)).toBe(true);
      expect(db.listCanvasAnnotations('cnv-test-1')).toHaveLength(0);

      const detected = detectCanvasRequiredConnectors(
        `const requiredConnectors = ['notion', 'github', 'unknown-fake']; useConnector('slack');`,
        `<div data-rokbot-connector="gmail"></div>`,
      );
      expect(detected.sort()).toEqual(['github', 'gmail', 'notion', 'slack']);

      db.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
