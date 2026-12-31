import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import type { ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuthService } from '../src/auth/service.js';
import { EventBus } from '../src/events/bus.js';
import type { TurnDelivery } from '../src/kernel/turn-delivery.js';
import { createReplyBuffer, type ReplyDraft } from '../src/kernel/turn-reply-buffer.js';
import { HostDatabase, type UserRole } from '../src/storage/db.js';

interface ParsedFrame {
  id: string;
  channel: string;
  payload: unknown;
  raw: string;
}

const tmpDirs: string[] = [];
const openDbs: HostDatabase[] = [];
const openBuses: EventBus[] = [];

function makeDb(prefix = 'w25-perf-'): HostDatabase {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  const db = new HostDatabase(dir);
  openDbs.push(db);
  return db;
}

function makeDelivery(): TurnDelivery {
  return {
    explicitDeliveries: 0,
    toolDeliveries: 0,
    workAfterDelivery: false,
    recordVisibleReply: vi.fn(),
    alreadyDelivered: () => false,
  } as unknown as TurnDelivery;
}

function subscribeMock(
  bus: EventBus,
  opts: {
    userId: string;
    role: UserRole;
    channelsQuery?: string;
    slimAvatars?: boolean;
  },
) {
  const frames: ParsedFrame[] = [];
  const rawWrites: string[] = [];
  const events = new EventEmitter();
  const res = Object.assign(events, {
    writableLength: 0,
    writeHead() {},
    write(chunk: string) {
      rawWrites.push(chunk);
      const match = chunk.match(/^id: (\S+)\ndata: (.*)\n\n$/);
      if (match) {
        const parsed = JSON.parse(match[2]!) as { channel: string; payload: unknown };
        frames.push({ id: match[1]!, channel: parsed.channel, payload: parsed.payload, raw: chunk });
      }
      return true;
    },
    end() {
      events.emit('close');
    },
    destroy() {
      events.emit('close');
    },
  });
  bus.subscribeEvents({
    res: res as unknown as ServerResponse,
    userId: opts.userId,
    role: opts.role,
    channelsQuery: opts.channelsQuery,
    slimAvatars: opts.slimAvatars ?? false,
  });
  // Drop initial box-disk-pressure connection marker so assertions see only published events.
  frames.length = 0;
  rawWrites.length = 0;
  return { frames, rawWrites, close: () => res.end() };
}

afterEach(() => {
  vi.restoreAllMocks();
  while (openBuses.length > 0) {
    openBuses.pop()!.closeAll();
  }
  while (openDbs.length > 0) {
    try {
      openDbs.pop()!.close();
    } catch {
      // ignore
    }
  }
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe('W25 EventBus.publish N+1 & serialization deduplication', () => {
  it('resolves db.getAgentRecord at most once per publish across admin/member subscribers and skips when lazy-filtered', () => {
    const ownedRecords = new Map<string, string>([
      ['alice-bot', 'alice'],
      ['admin-bot', 'admin-1'],
    ]);
    const db = {
      getAgentRecord: vi.fn((agentId: string) => {
        const ownerUserId = ownedRecords.get(agentId);
        return ownerUserId ? { ownerUserId } : null;
      }),
      listOwnedAgentRecords: vi.fn((userId: string) => [{ id: `${userId}-bot` }]),
      toAgentSummary: ({ id }: { id: string }) => ({ id }),
      listTrays: (userId: string) => [{ userId }],
    };
    const bus = new EventBus(db as unknown as HostDatabase, { keepaliveMs: 60_000 });
    openBuses.push(bus);

    // 0 subscribers -> 0 lookups
    bus.publish('transcript', { type: 'updated', agentId: 'alice-bot', entry: { id: 'e0', streaming: true } }, { agentId: 'alice-bot' });
    expect(db.getAgentRecord).toHaveBeenCalledTimes(0);

    // Subscribe multiple admins and non-admins across owners
    const adminOther1 = subscribeMock(bus, { userId: 'admin-1', role: 'admin', channelsQuery: 'transcript,agent-upserted' });
    const adminOther2 = subscribeMock(bus, { userId: 'admin-2', role: 'admin', channelsQuery: 'transcript,agent-upserted' });
    const bobMember = subscribeMock(bus, { userId: 'bob', role: 'member', channelsQuery: 'transcript,agent-upserted' });

    // Only non-owners subscribed + ownerUserId present -> short-circuits before getAgentRecord (0 lookups)
    bus.publish(
      'transcript',
      { type: 'appended', agentId: 'alice-bot', entry: { id: 'e1', streaming: true } },
      { ownerUserId: 'alice', agentId: 'alice-bot' },
    );
    expect(db.getAgentRecord).toHaveBeenCalledTimes(0);
    expect(adminOther1.frames).toHaveLength(0);
    expect(adminOther2.frames).toHaveLength(0);
    expect(bobMember.frames).toHaveLength(0);

    // Add multiple subscribers for alice (both member and admin roles, multiple devices)
    const aliceWeb = subscribeMock(bus, { userId: 'alice', role: 'member', channelsQuery: 'transcript,agent-upserted', slimAvatars: false });
    const aliceMobile = subscribeMock(bus, { userId: 'alice', role: 'member', channelsQuery: 'transcript,agent-upserted', slimAvatars: true });
    const aliceAdmin = subscribeMock(bus, { userId: 'alice', role: 'admin', channelsQuery: 'transcript,agent-upserted', slimAvatars: false });

    // Publish with ONLY agentId (no ownerUserId) across 6 subscribers:
    // getAgentRecord must be called ONCE total, and only alice's 3 subscribers receive the frame.
    bus.publish(
      'transcript',
      { type: 'updated', agentId: 'alice-bot', entry: { id: 'e2', streaming: true, content: 'hi' } },
      { agentId: 'alice-bot' },
    );
    expect(db.getAgentRecord).toHaveBeenCalledTimes(1);
    expect(adminOther1.frames).toHaveLength(0);
    expect(adminOther2.frames).toHaveLength(0);
    expect(bobMember.frames).toHaveLength(0);
    expect(aliceWeb.frames).toHaveLength(1);
    expect(aliceMobile.frames).toHaveLength(1);
    expect(aliceAdmin.frames).toHaveLength(1);
    expect(aliceWeb.rawWrites[0]).toBe(aliceMobile.rawWrites[0]);
    expect(aliceWeb.rawWrites[0]).toBe(aliceAdmin.rawWrites[0]);

    // Missing/deleted agent remains fail-closed even for admin subscribers, with at most 1 lookup
    db.getAgentRecord.mockClear();
    bus.publish(
      'transcript',
      { type: 'updated', agentId: 'deleted-bot', entry: { id: 'e3', streaming: false } },
      { agentId: 'deleted-bot' },
    );
    expect(db.getAgentRecord).toHaveBeenCalledTimes(1);
    expect(aliceWeb.frames).toHaveLength(1);
    expect(aliceAdmin.frames).toHaveLength(1);
    expect(adminOther1.frames).toHaveLength(0);
  });

  it('deduplicates JSON serialization and scoping per transformation bucket', () => {
    const db = {
      getAgentRecord: vi.fn((agentId: string) => ({ ownerUserId: agentId.startsWith('bob') ? 'bob' : 'alice' })),
      listOwnedAgentRecords: vi.fn((userId: string) => [{ id: `${userId}-bot` }]),
      toAgentSummary: ({ id }: { id: string }) => ({ id }),
      listTrays: (userId: string) => [{ userId }],
    };
    const bus = new EventBus(db as unknown as HostDatabase, { keepaliveMs: 60_000 });
    openBuses.push(bus);

    const aliceDesktop = subscribeMock(bus, { userId: 'alice', role: 'member', slimAvatars: false });
    const aliceWeb = subscribeMock(bus, { userId: 'alice', role: 'admin', slimAvatars: false });
    const aliceIos1 = subscribeMock(bus, { userId: 'alice', role: 'member', slimAvatars: true });
    const aliceIos2 = subscribeMock(bus, { userId: 'alice', role: 'member', slimAvatars: true });
    const bobWeb = subscribeMock(bus, { userId: 'bob', role: 'member', slimAvatars: false });

    const stringifySpy = vi.spyOn(JSON, 'stringify');

    // 1. Transcript event -> 1 shared JSON.stringify across all 4 authorized alice subscribers
    stringifySpy.mockClear();
    bus.publish(
      'transcript',
      { type: 'updated', agentId: 'alice-bot', entry: { id: 'r1', streaming: true, content: 'hello' } },
      { ownerUserId: 'alice', agentId: 'alice-bot' },
    );
    expect(stringifySpy).toHaveBeenCalledTimes(1);
    expect(aliceDesktop.rawWrites).toHaveLength(1);
    expect(aliceIos1.rawWrites[0]).toBe(aliceDesktop.rawWrites[0]);

    // 2. agent-upserted -> 2 JSON.stringify calls (slimAvatars=false vs slimAvatars=true), shared across 4 subscribers
    stringifySpy.mockClear();
    bus.publish(
      'agent-upserted',
      { agent: { id: 'alice-bot', avatarDataUrl: 'data:image/png;base64,AAA' } },
      { ownerUserId: 'alice', agentId: 'alice-bot' },
    );
    expect(stringifySpy).toHaveBeenCalledTimes(2);
    expect((aliceDesktop.frames[1]!.payload as { agent: { avatarDataUrl: string | null } }).agent.avatarDataUrl).toBe(
      'data:image/png;base64,AAA',
    );
    expect((aliceWeb.frames[1]!.payload as { agent: { avatarDataUrl: string | null } }).agent.avatarDataUrl).toBe(
      'data:image/png;base64,AAA',
    );
    expect((aliceIos1.frames[1]!.payload as { agent: { avatarDataUrl: string | null } }).agent.avatarDataUrl).toBeNull();
    expect((aliceIos2.frames[1]!.payload as { agent: { avatarDataUrl: string | null } }).agent.avatarDataUrl).toBeNull();
    expect(aliceIos1.rawWrites[1]).toBe(aliceIos2.rawWrites[1]);

    // 3. model-config with changedAgentId -> scoped & serialized once per userId (alice once, bob once)
    stringifySpy.mockClear();
    db.listOwnedAgentRecords.mockClear();
    bus.publish('model-config', { version: 1, changedAgentId: 'alice-bot' });
    expect(db.listOwnedAgentRecords).toHaveBeenCalledTimes(2);
    expect(stringifySpy).toHaveBeenCalledTimes(2);
    expect(aliceDesktop.frames[2]!.payload).toEqual({ version: 1, changedAgentId: 'alice-bot' });
    expect(aliceIos1.frames[2]!.payload).toEqual({ version: 1, changedAgentId: 'alice-bot' });
    expect(bobWeb.frames[0]!.payload).toEqual({ version: 1 });
  });
});

describe('W25 TurnReplyBuffer first-token & composing write coalescing', () => {
  it('emits first streaming transcript SSE frame before updateAgentFields and avoids redundant composing writes', () => {
    const db = makeDb('w25-reply-stream-');
    const auth = new AuthService(db);
    auth.setupFirstRun({ username: 'admin', password: 'password123' });
    const conv = db.getAgentRecord('main')!;
    const bus = new EventBus(db, { keepaliveMs: 60_000 });
    openBuses.push(bus);

    const callOrder: string[] = [];
    const origAppendEntry = db.appendTranscriptEntry.bind(db);
    vi.spyOn(db, 'appendTranscriptEntry').mockImplementation((agentId, entry) => {
      callOrder.push('db.appendTranscriptEntry');
      return origAppendEntry(agentId, entry);
    });
    const origUpdateAgent = db.updateAgentFields.bind(db);
    const updateAgentSpy = vi.spyOn(db, 'updateAgentFields').mockImplementation((id, patch, outcome) => {
      callOrder.push(`db.updateAgentFields(composing=${String(patch.isComposingMessage)})`);
      return origUpdateAgent(id, patch, outcome);
    });
    const origPublish = bus.publish.bind(bus);
    let transcriptEntryExistsWhenPublished = false;
    vi.spyOn(bus, 'publish').mockImplementation(((channel: string, payload: unknown, opts?: unknown) => {
      callOrder.push(`bus.publish(${channel})`);
      if (channel === 'transcript' && payload && typeof payload === 'object') {
        const p = payload as { type?: string; entry?: { id?: string } };
        if (p.type === 'appended' && p.entry?.id) {
          transcriptEntryExistsWhenPublished = Boolean(db.getTranscriptEntry('main', p.entry.id));
        }
      }
      return origPublish(channel, payload, opts as never);
    }) as typeof bus.publish);

    const buffer = createReplyBuffer(
      { db, bus },
      {
        conversation: conv,
        requestId: 'req-w25-stream',
        streamingRepliesEnabled: true,
        isSilenceAllowedTurn: false,
        delivery: makeDelivery(),
        verifyingReply: false,
      } as never,
      new AbortController().signal,
      () => {},
    );

    buffer.append('Hello ');
    expect(transcriptEntryExistsWhenPublished).toBe(true);
    expect(callOrder).toEqual([
      'db.appendTranscriptEntry',
      'bus.publish(transcript)',
      'db.updateAgentFields(composing=true)',
    ]);
    expect(db.getAgentRecord('main')?.isComposingMessage).toBe(true);

    // Additional chunks and remove()+re-append must not redundantly write isComposingMessage=true
    buffer.append('world');
    buffer.remove();
    buffer.append('Corrected reply');
    expect(updateAgentSpy).toHaveBeenCalledTimes(1);

    // flushPreTool + duplicate clearComposing calls must clear composing at most once
    buffer.flushPreTool();
    buffer.clearComposing();
    buffer.clearComposing();
    expect(updateAgentSpy).toHaveBeenCalledTimes(2);
    expect(updateAgentSpy).toHaveBeenLastCalledWith('main', { isComposingMessage: false });
    expect(db.getAgentRecord('main')?.isComposingMessage).toBe(false);

    const persisted = db.getTranscriptTail('main', undefined, 10).entries.find(
      (e) => e.kind === 'send-message',
    ) as { streaming?: boolean; message?: { content?: string } } | undefined;
    expect(persisted?.streaming).toBe(false);
    expect(persisted?.message?.content).toBe('Corrected reply');
  });

  it('skips redundant composing writes across continued drafts and non-streaming chunks', () => {
    const db = makeDb('w25-reply-nonstream-');
    const auth = new AuthService(db);
    auth.setupFirstRun({ username: 'admin', password: 'password123' });
    const conv = db.getAgentRecord('main')!;
    const bus = new EventBus(db, { keepaliveMs: 60_000 });
    openBuses.push(bus);

    const updateSpy = vi.spyOn(db, 'updateAgentFields');

    // Non-streaming mode: multiple chunks -> 1 composing=true; flushPreTool + clearComposing -> 1 composing=false
    const nonStream = createReplyBuffer(
      { db, bus },
      {
        conversation: conv,
        requestId: 'req-w25-nonstream',
        streamingRepliesEnabled: false,
        isSilenceAllowedTurn: false,
        delivery: makeDelivery(),
        verifyingReply: false,
      } as never,
      new AbortController().signal,
      () => {},
    );
    nonStream.append('Part 1 ');
    nonStream.append('Part 2');
    expect(updateSpy).toHaveBeenCalledTimes(1);
    nonStream.flushPreTool();
    nonStream.clearComposing();
    nonStream.clearComposing();
    expect(updateSpy).toHaveBeenCalledTimes(2);
    expect(db.getAgentRecord('main')?.isComposingMessage).toBe(false);

    // Continued draft with existing entryId does not re-write isComposingMessage=true
    updateSpy.mockClear();
    const seeded = db.appendTranscriptEntry('main', {
      kind: 'send-message',
      id: 'reply-cont',
      streaming: true,
      requestId: 'req-w25-cont',
      message: { type: 'text', content: 'Prefix ' },
      timestampMs: Date.now(),
    });
    const draft: ReplyDraft = {
      text: 'Prefix ',
      entryId: 'reply-cont',
      seq: seeded.seq ?? null,
      timestampMs: seeded.timestampMs,
    };
    const continued = createReplyBuffer(
      { db, bus },
      {
        conversation: conv,
        requestId: 'req-w25-cont',
        streamingRepliesEnabled: true,
        isSilenceAllowedTurn: false,
        delivery: makeDelivery(),
        verifyingReply: false,
      } as never,
      new AbortController().signal,
      () => {},
      draft,
    );
    continued.append('suffix');
    continued.remove();
    continued.append('Replacement');
    expect(updateSpy).toHaveBeenCalledTimes(0);
    continued.clearComposing();
    continued.clearComposing();
    expect(updateSpy).toHaveBeenCalledTimes(1);
    expect(updateSpy).toHaveBeenCalledWith('main', { isComposingMessage: false });
  });
});
