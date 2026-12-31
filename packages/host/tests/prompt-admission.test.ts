import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HostHttpClient } from '@rokbot/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { publishJsonSnapshot } from '../src/kernel/engine/atomic-fs.js';
import { PENDING_WORK_SCOPE } from '../src/kernel/turn-continuity.js';
import { createHostServer, type HostServer } from '../src/server/app.js';

describe('atomic prompt admission', () => {
  let dataDir: string;
  let server: HostServer;
  let userId: string;
  const request = { agentId: 'main', clientNonce: 'admitted', prompt: 'specific durable prompt' };

  beforeEach(async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'admission-'));
    server = createHostServer({ dataDir, port: 0, forceDemoLlm: true });
    userId = server.auth.setupFirstRun({ password: 'test-password' }).id;
    await server.start(false);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await server.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  it('discards a staged snapshot superseded during the disk flush', async () => {
    const target = path.join(dataDir, 'race.json');
    fs.writeFileSync(target, '{}');
    let checks = 0;
    await publishJsonSnapshot(target, { stale: true }, () => ++checks === 1);
    expect(checks).toBe(2);
    expect(fs.readFileSync(target, 'utf8')).toBe('{}');
    expect(fs.readdirSync(dataDir).filter(name => name.startsWith('.race.json.'))).toEqual([]);
  });

  it('coalesces admitted mirrors and never publishes stale work over a newer checkpoint', async () => {
    const { db, kernel } = server;
    const ledger = kernel.pendingWorkLedger;
    const mirror = () => JSON.parse(fs.readFileSync(ledger.getMirrorPath()!, 'utf8'));
    const admit = (prompt: string) => {
      const staged = db.db.transaction(() => ledger.stageAdmittedTurn('main', userId, prompt, Date.now()))();
      staged.commit();
      return staged.key;
    };
    const first = admit('one');
    const second = admit('two');
    expect(db.getJsonScope(PENDING_WORK_SCOPE, null)).toMatchObject({ pending: [{ prompt: 'one' }, { prompt: 'two' }] });
    await ledger.drainMirror();
    expect(mirror()).toEqual(db.getJsonScope(PENDING_WORK_SCOPE, null));

    const third = admit('three');
    ledger.endTurn(first);
    ledger.endTurn(second);
    ledger.endTurn(third);
    await ledger.drainMirror();
    expect(mirror().pending).toEqual([]);
    expect(fs.readdirSync(dataDir).filter(name => name.startsWith('.pending-work-handoff.'))).toEqual([]);
  });

  it.each(['transcript', 'pending', 'commit', 'ignored nonce', 'ignored transcript', 'ignored pending'])('rolls back a %s fault, then executes a retry exactly once', async (fault) => {
    const { db, kernel, bus } = server;
    const ledger = kernel.pendingWorkLedger;
    ledger.heartbeat();
    await ledger.drainMirror();
    const mirror = ledger.getMirrorPath()!;
    const before = fs.readFileSync(mirror, 'utf8');
    const draft = `draft:${userId}:main`;
    db.setJsonScope(draft, { text: 'draft before failure' });
    const target = fault.endsWith('nonce') ? 'send_nonces'
      : fault.endsWith('transcript') ? "transcript_entries WHEN NEW.kind = 'message'"
      : "host_settings WHEN NEW.scope = 'pending_work_ledger'";
    const failure = fault === 'commit' ? "INSERT INTO deferred_failure VALUES ('missing-agent')"
      : fault.startsWith('ignored') ? 'SELECT RAISE(IGNORE)' : "SELECT RAISE(ABORT, 'admission fault')";
    db.db.exec(`
      CREATE TABLE deferred_failure (value TEXT REFERENCES agents(id) DEFERRABLE INITIALLY DEFERRED);
      CREATE TRIGGER fail_admission BEFORE INSERT ON ${target} BEGIN ${failure}; END;
    `);
    const publish = vi.spyOn(bus, 'publish');
    const input = {
      ...request, userId, attachmentPaths: [path.join(dataDir, 'evidence.txt')], clearDraft: true,
    };
    fs.writeFileSync(input.attachmentPaths[0]!, 'synthetic attachment');
    expect(() => kernel.sendPrompt(input)).toThrow(fault.startsWith('ignored') ? /was not written/ : /admission fault|FOREIGN KEY/);
    expect(publish).not.toHaveBeenCalled();
    expect(kernel.getPromptAcceptanceStatus(request.clientNonce, userId, 'main')).toBeNull();
    expect(db.getTranscriptTail('main').entries).toEqual([]);
    expect(db.db.prepare("SELECT count(*) FROM search_messages WHERE agent_id = 'main'").pluck().get()).toBe(0);
    expect(db.db.prepare("SELECT count(*) FROM search_media WHERE agent_id = 'main'").pluck().get()).toBe(0);
    expect(db.getAgentRecord('main')?.isRunning).toBe(false);
    expect(db.getJsonScope(draft, null)).toEqual({ text: 'draft before failure' });
    expect(ledger.listLiveWork()).toEqual([]);
    expect(db.getJsonScope(PENDING_WORK_SCOPE, null)).toMatchObject({ pending: [] });
    expect(fs.readFileSync(mirror, 'utf8')).toEqual(before);
    db.db.exec('DROP TRIGGER fail_admission');

    expect(kernel.sendPrompt(input)).toMatchObject({ accepted: true });
    expect(ledger.listLiveWork('main')).toHaveLength(1);
    expect(db.getJsonScope(PENDING_WORK_SCOPE, null)).toMatchObject({
      pending: [{ kind: 'turn', agentId: 'main', prompt: request.prompt, status: 'running' }],
    });
    db.setJsonScope(draft, { text: 'newer unsent draft' });
    expect(kernel.sendPrompt({ ...input, attachmentNames: ['evidence.txt'] })).toMatchObject({ accepted: true });
    expect(db.getJsonScope(draft, null)).toEqual({ text: 'newer unsent draft' });
    for (const change of [{ attachmentPaths: [] }, { attachmentNames: ['other.txt'] }, { replyTo: 'other' }]) {
      expect(() => kernel.sendPrompt({ ...input, ...change })).toThrow(/clientNonce/);
    }
    await kernel.drainAgent('main');
    const entries = db.getTranscriptTail('main').entries;
    expect(entries.filter((e) => e.clientNonce === request.clientNonce)).toHaveLength(2);
    expect(entries.filter((e) => e.kind === 'turn-started')).toHaveLength(1);
    expect(entries.filter((e) => e.kind === 'turn-ended' && e.status === 'completed')).toHaveLength(1);
    expect(ledger.listLiveWork()).toEqual([]);
  });

  it('dispatches committed work even when a post-commit habit write fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const habit = vi.spyOn(server.db, 'recordSuggestionHabit').mockImplementationOnce(() => {
      throw new Error('habit unavailable');
    });
    expect(server.kernel.sendPrompt({ ...request, userId })).toMatchObject({ accepted: true });
    expect(server.kernel.sendPrompt({ ...request, userId })).toMatchObject({ accepted: true });
    await server.kernel.drainAgent('main');
    expect(habit).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('post-admission'), 'Error');
    expect(server.db.getTranscriptTail('main').entries.filter((e) => e.kind === 'turn-ended')).toHaveLength(1);
    expect(server.kernel.pendingWorkLedger.listLiveWork()).toEqual([]);
  });

  it('returns HTTP 409 on payload mismatch and scopes admission and status by owner and agent', async () => {
    const { db, auth, kernel } = server;
    const { token } = auth.pair({
      deviceName: 'Test', platform: 'desktop', clientDeviceId: 'test', password: 'test-password',
    }, server.url);
    const client = new HostHttpClient({ baseUrl: server.url, token });
    const member = auth.createUser({ username: 'member', password: 'member-password' });
    const memberAgent = db.listOwnedAgentRecords(member.id)[0]!;
    kernel.sendPrompt({ ...request, agentId: memberAgent.id, userId: member.id, prompt: 'member only' });
    await expect(client.promptAcceptanceStatus(request.clientNonce)).rejects.toMatchObject({ status: 404 });
    expect(() => kernel.sendPrompt({ ...request, agentId: memberAgent.id, userId })).toThrow(/another user/);
    await Promise.all([client.sendPrompt(request), client.sendPrompt(request)]);
    await expect(client.sendPrompt({ ...request, prompt: 'conflict' })).rejects.toMatchObject({ status: 409 });
    expect(await client.promptAcceptanceStatus(request.clientNonce)).toMatchObject({ accepted: true });
    db.insertAgent({ ...db.getAgentRecord('main')!, id: 'other', isActive: false, isRunning: false });
    await client.sendPrompt({ ...request, agentId: 'other', prompt: 'other bot only' });
    await expect(client.promptAcceptanceStatus(request.clientNonce)).rejects.toMatchObject({ status: 409 });
    for (const id of ['main', 'other', memberAgent.id]) {
      await kernel.drainAgent(id);
      const entries = db.getTranscriptTail(id).entries;
      expect(entries.filter((e) => e.clientNonce === request.clientNonce)).toHaveLength(1);
      expect(entries.filter((e) => e.kind === 'turn-started')).toHaveLength(1);
      if (id !== memberAgent.id) expect(await client.promptAcceptanceStatus(request.clientNonce, id)).toMatchObject({ accepted: true });
    }
  });

  it('migrates globally keyed acknowledgements without replaying old submissions', async () => {
    server.db.appendTranscriptEntry('main', {
      kind: 'message', id: 'prior', role: 'user', clientNonce: request.clientNonce, content: request.prompt,
    });
    server.db.db.exec(`DROP TABLE send_nonces;
      CREATE TABLE send_nonces (client_nonce TEXT PRIMARY KEY, agent_id TEXT NOT NULL,
        user_id TEXT NOT NULL, response_json TEXT NOT NULL, created_at_ms INTEGER NOT NULL)`);
    server.db.db.prepare('INSERT INTO send_nonces VALUES (?, ?, ?, ?, ?)').run(
      request.clientNonce, 'main', userId, '{"accepted":true}', Date.now(),
    );
    await server.stop();
    server = createHostServer({ dataDir, port: 0, forceDemoLlm: true });
    await server.start(false);
    const migratedReplay = server.kernel.sendPrompt({ ...request, userId });
    expect(migratedReplay).toMatchObject({ accepted: true });
    expect(migratedReplay.entries?.map((e) => e.id)).toEqual(['prior']);
    expect(() => server.kernel.sendPrompt({ ...request, userId, prompt: 'changed' })).toThrow(/clientNonce/);
    expect(server.db.db.prepare('SELECT length(payload_fingerprint) FROM send_nonces').pluck().get()).toBe(64);
    expect(server.db.getTranscriptTail('main').entries.map((e) => e.id)).toEqual(['prior']);
    expect(server.kernel.pendingWorkLedger.listLiveWork()).toEqual([]);
  });

  it('publishes transcript appended events before agent-upserted on prompt admission', async () => {
    const events: string[] = [];
    const publishSpy = vi.spyOn(server.bus, 'publish').mockImplementation(function (this: typeof server.bus, channel, payload, opts) {
      if (channel === 'transcript' && (payload as { type?: string })?.type === 'appended') {
        events.push('transcript:appended');
      } else if (channel === 'agent-upserted') {
        events.push('agent-upserted');
      }
      return Object.getPrototypeOf(this).publish.call(this, channel, payload, opts);
    });
    const attPath = path.join(dataDir, 'order.txt');
    fs.writeFileSync(attPath, 'hello');
    server.kernel.sendPrompt({
      agentId: 'main',
      userId,
      clientNonce: 'order-check',
      prompt: 'ordered prompt',
      attachmentPaths: [attPath],
    });
    const firstUpsertIdx = events.indexOf('agent-upserted');
    const transcriptIndices = events
      .map((name, idx) => (name === 'transcript:appended' ? idx : -1))
      .filter((idx) => idx >= 0);
    expect(transcriptIndices.length).toBeGreaterThanOrEqual(2);
    expect(firstUpsertIdx).toBeGreaterThan(Math.max(transcriptIndices[0]!, transcriptIndices[1]!));
    publishSpy.mockRestore();
    await server.kernel.drainAgent('main');
  });

  it('returns sanitized admitted entries on first admission, replay, and acceptance status', async () => {
    const { db, kernel, auth } = server;
    const attPath = path.join(dataDir, 'entry-order.txt');
    fs.writeFileSync(attPath, 'hello');
    const input = {
      agentId: 'main',
      userId,
      clientNonce: 'entries-nonce',
      prompt: 'with attachment',
      attachmentPaths: [attPath],
      attachmentNames: ['entry-order.txt'],
    };
    const first = kernel.sendPrompt(input);
    expect(first).toMatchObject({ accepted: true });
    expect(Array.isArray(first.entries)).toBe(true);
    expect(first.entries!.map((entry) => entry.kind)).toEqual(['user-attachment', 'message']);
    expect(first.entries!.every((entry) => entry.clientNonce === 'entries-nonce')).toBe(true);

    const replay = kernel.sendPrompt(input);
    expect(replay).toMatchObject({ accepted: true });
    expect(replay.entries?.map((entry) => entry.id)).toEqual(first.entries!.map((entry) => entry.id));

    const byAgent = kernel.getPromptAcceptanceStatus('entries-nonce', userId, 'main');
    expect(byAgent).toMatchObject({ accepted: true });
    expect(byAgent?.entries?.map((entry) => entry.id)).toEqual(first.entries!.map((entry) => entry.id));
    const withoutAgent = kernel.getPromptAcceptanceStatus('entries-nonce', userId);
    expect(withoutAgent).toMatchObject({ accepted: true });
    expect(withoutAgent?.entries?.map((entry) => entry.id)).toEqual(first.entries!.map((entry) => entry.id));

    const { token } = auth.pair({
      deviceName: 'Test', platform: 'desktop', clientDeviceId: 'entries-device', password: 'test-password',
    }, server.url);
    const client = new HostHttpClient({ baseUrl: server.url, token });
    const rpcStatus = await client.promptAcceptanceStatus('entries-nonce', 'main');
    expect(rpcStatus).toMatchObject({ accepted: true });
    expect(rpcStatus.entries).toHaveLength(2);

    expect(db.db.prepare('SELECT response_json FROM send_nonces WHERE client_nonce = ?').pluck().get('entries-nonce'))
      .toBe('{"accepted":true}');
    await kernel.drainAgent('main');
  });

  it('omits entries for empty prompt no-ops, deleted rows, and branched rows', async () => {
    const { db, kernel } = server;
    const noop = kernel.sendPrompt({ agentId: 'main', userId, clientNonce: 'empty-nonce', prompt: '   ' });
    expect(noop).toEqual({ accepted: true });
    expect(noop.entries).toBeUndefined();
    expect(kernel.getPromptAcceptanceStatus('empty-nonce', userId, 'main')).toEqual({ accepted: true });

    const deleted = kernel.sendPrompt({ agentId: 'main', userId, clientNonce: 'deleted-nonce', prompt: 'to delete' });
    expect(deleted.entries).toHaveLength(1);
    db.deleteTranscriptEntries('main', deleted.entries!.map((entry) => entry.id));
    expect(kernel.getPromptAcceptanceStatus('deleted-nonce', userId, 'main')).toEqual({ accepted: true });
    expect(kernel.sendPrompt({ agentId: 'main', userId, clientNonce: 'deleted-nonce', prompt: 'to delete' })).toEqual({ accepted: true });

    const branched = kernel.sendPrompt({ agentId: 'main', userId, clientNonce: 'branched-nonce', prompt: 'to branch' });
    expect(branched.entries).toHaveLength(1);
    db.db.prepare('UPDATE transcript_entries SET branched = 1 WHERE client_nonce = ?').run('branched-nonce');
    expect(kernel.getPromptAcceptanceStatus('branched-nonce', userId, 'main')).toEqual({ accepted: true });
    expect(kernel.sendPrompt({ agentId: 'main', userId, clientNonce: 'branched-nonce', prompt: 'to branch' })).toEqual({ accepted: true });
    await kernel.drainAgent('main');
  });
});
