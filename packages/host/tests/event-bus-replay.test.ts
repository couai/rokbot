import { EventEmitter } from 'node:events';
import type { ServerResponse } from 'node:http';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { EventBus } from '../src/events/bus.js';
import type { HostDatabase, UserRole } from '../src/storage/db.js';

interface Frame { id: string; channel: string; payload: unknown }

function setup() {
  const serializeAgent = vi.fn((id: string, slim: boolean) => ({ id, slim }));
  const db = {
    getAgentRecord: vi.fn(() => ({ ownerUserId: 'alice' })),
    listOwnedAgentRecords: vi.fn((userId: string) => [{ id: userId + '-bot' }]),
    toAgentSummary: ({ id }: { id: string }, slim: boolean) => ({
      id, toJSON: () => serializeAgent(id, slim),
    }),
    listTrays: (userId: string) => [{ userId }],
  };
  const bus = new EventBus(db as unknown as HostDatabase);
  onTestFinished(() => bus.closeAll());

  function subscribe(opts: {
    userId?: string; role?: UserRole; channelsQuery?: string; lastEventId?: string;
    slimAvatars?: boolean; writableLength?: number;
  } = {}) {
    const frames: Frame[] = [];
    const events = new EventEmitter();
    const res = Object.assign(events, {
      writableLength: opts.writableLength ?? 0,
      writeHead() {},
      write(chunk: string) {
        const match = chunk.match(/^id: (\S+)\ndata: (.*)\n\n$/);
        if (match) frames.push({ id: match[1], ...JSON.parse(match[2]!) });
        return true;
      },
      end() { events.emit('close'); },
      destroy: vi.fn(() => events.emit('close')),
    });
    bus.subscribeEvents({
      res: res as unknown as ServerResponse, userId: 'alice', role: 'member', slimAvatars: false, ...opts,
    });
    return { frames, close: res.end, destroy: res.destroy };
  }

  function update(content: string, streaming = true, ownerUserId?: string) {
    return bus.publish('transcript', {
      type: 'updated', agentId: 'alice-bot', entry: { id: 'reply', streaming, content },
    }, ownerUserId ? { ownerUserId } : { agentId: 'alice-bot' });
  }

  return { bus, subscribe, update, db, serializeAgent };
}

describe('EventBus replay cursors', () => {
  it('resumes a coalesced chunk with the latest update and final exactly once', () => {
    const { subscribe, update } = setup();
    const first = subscribe({ channelsQuery: 'transcript' });
    update('one');
    const anchor = update('two');
    first.close();
    update('three');
    const latest = update('four');
    const final = update('done', false);

    const resumed = subscribe({ channelsQuery: 'transcript', lastEventId: anchor });
    expect(first.frames.at(-1)?.id).toBe(anchor);
    expect(resumed.frames.map((f) => f.id)).toEqual([latest, final]);
    expect(resumed.frames.at(-1)?.payload).toMatchObject({ entry: { streaming: false, content: 'done' } });
  });

  it('does not evict real events on connection and sends the new marker only after replay', () => {
    const { bus, subscribe } = setup();
    const oldest = bus.publish('transcript', 'start');
    for (let i = 0; i < 1998; i++) bus.publish('transcript', i, { ownerUserId: 'bob' });
    const retained = bus.publish('transcript', 'retained');
    const first = subscribe();
    first.close();
    expect(first.frames.map((f) => f.channel)).toEqual(['box-disk-pressure']);
    const marker = first.frames[0]!.id;
    const fromOldest = subscribe({ lastEventId: oldest });
    fromOldest.close();
    expect(fromOldest.frames.map((f) => f.channel)).toEqual(['transcript', 'box-disk-pressure']);
    expect(fromOldest.frames[0]!.id).toBe(retained);

    const missed = bus.publish('transcript', 'offline');
    const resumed = subscribe({ lastEventId: marker });
    expect(resumed.frames.map((f) => f.channel)).toEqual(['transcript', 'box-disk-pressure']);
    expect(resumed.frames[0]!.id).toBe(missed);
    const narrowed = subscribe({ lastEventId: marker, channelsQuery: 'transcript' });
    expect(narrowed.frames.map((f) => f.id)).toEqual([missed]);
  });

  it('keeps the exact visible order across mid-burst disconnect, replay and live delivery', () => {
    const { bus, subscribe } = setup();
    const channelsQuery = 'transcript';
    const initial = subscribe({ channelsQuery });
    const expected: string[] = [];
    const publish = (n: number) => {
      bus.publish('tray', { n }, { ownerUserId: 'alice' });
      bus.publish('transcript', { n }, { ownerUserId: 'bob' });
      expected.push(bus.publish('transcript', { n, streaming: false }, { ownerUserId: 'alice' }));
    };
    for (let i = 0; i < 10; i++) publish(i);
    initial.close();
    for (let i = 10; i < 60; i++) publish(i);
    const resumed = subscribe({ channelsQuery, lastEventId: initial.frames.at(-1)!.id });
    publish(60);
    const ids = [...initial.frames, ...resumed.frames].map((f) => f.id);
    expect(ids).toEqual(expected);
    expect(new Set(ids).size).toBe(61);
  });

  it('rejects foreign real, coalesced and connection IDs even for admins, and rechecks agent ownership', () => {
    const { bus, subscribe, update, db } = setup();
    const alice = subscribe();
    alice.close();
    const owned = bus.publish('profile', {}, { ownerUserId: 'alice' });
    const retired = update('alice');
    update('later');
    const ownerCursor = update('first', true, 'alice');
    const latest = update('second', true, 'alice');
    update('different owner, same entry ID', true, 'bob');
    const resumed = subscribe({ lastEventId: ownerCursor, channelsQuery: 'transcript' });
    expect(resumed.frames.map((f) => f.id)).toEqual([latest]);
    bus.publish('transcript', 'public');
    for (const lastEventId of [alice.frames[0]!.id, owned, retired, ownerCursor, 'unknown']) {
      const { frames } = subscribe({ userId: 'bob', role: 'admin', lastEventId });
      expect(frames.map((f) => f.channel)).toEqual(['agents', 'tray', 'box-disk-pressure']);
      expect(frames[0]!.payload).toMatchObject({ agents: [{ id: 'bob-bot' }] });
      expect(frames[1]!.payload).toEqual({ trays: [{ userId: 'bob' }] });
    }
    db.getAgentRecord.mockReturnValue({ ownerUserId: 'bob' });
    const { frames } = subscribe({ lastEventId: retired });
    expect(frames.map((f) => f.channel)).toEqual(['agents', 'tray', 'box-disk-pressure']);
  });

  it('invalidates retired cursors on real eviction and bounds IDs even when only one entry streams', () => {
    const { bus, subscribe, update } = setup();
    const channelsQuery = 'agents,tray,transcript';
    const oldest = update('first');
    for (let i = 0; i < 4200; i++) update(String(i));
    const retired = update('newer');
    const real = update('latest');
    const fallback = (lastEventId: string) => {
      const { frames, close } = subscribe({ lastEventId, channelsQuery });
      close();
      expect(frames.map((f) => f.channel)).toEqual(['agents', 'tray']);
    };
    fallback(oldest);
    for (let i = 0; i < 2000; i++) bus.publish('transcript', i, { ownerUserId: 'bob' });
    bus.publish('transcript', 'would be an incomplete replay');
    fallback(retired);
    fallback(real);
  });

  it('enforces backpressure and falls back atomically past the replay event cap', () => {
    const { bus, subscribe } = setup();
    const lastEventId = bus.publish('transcript', 'start');
    for (let i = 0; i < 150; i++) bus.publish('transcript', i);
    const slow = subscribe({ lastEventId, writableLength: 4 * 1024 * 1024 + 1 });
    expect(slow.destroy).toHaveBeenCalledOnce();
    expect(slow.frames).toEqual([]);
    bus.publish('transcript', 150);
    const { frames } = subscribe({ lastEventId });
    expect(frames.map((f) => f.channel)).toEqual(['agents', 'tray', 'box-disk-pressure']);
  });

  it('builds and serializes agents once per user, role and avatar setting per broadcast', () => {
    const { bus, subscribe, db, serializeAgent } = setup();
    const opts = { channelsQuery: 'agents' };
    const first = subscribe(opts);
    const second = subscribe(opts);
    const slim = subscribe({ ...opts, slimAvatars: true });
    subscribe({ ...opts, role: 'admin' });
    const bob = subscribe({ ...opts, userId: 'bob', role: 'admin' });
    bus.publishAgentsSnapshot();
    expect(db.listOwnedAgentRecords).toHaveBeenCalledTimes(4);
    expect(serializeAgent).toHaveBeenCalledTimes(4);
    expect(first.frames).toEqual(second.frames);
    expect(first.frames[0]!.payload).toMatchObject({ agents: [{ id: 'alice-bot', slim: false }] });
    expect(slim.frames[0]!.payload).toMatchObject({ agents: [{ id: 'alice-bot', slim: true }] });
    expect(bob.frames[0]!.payload).toMatchObject({ agents: [{ id: 'bob-bot' }] });

    bus.publishAgentsSnapshot('alice');
    expect(serializeAgent).toHaveBeenCalledTimes(7);
    expect(bob.frames).toHaveLength(1);
    expect(first.frames[1]!.id).not.toBe(first.frames[0]!.id);
    const replay = subscribe({ ...opts, lastEventId: first.frames[0]!.id, slimAvatars: true });
    expect(replay.frames).toEqual([slim.frames[1]]);
  });
});
