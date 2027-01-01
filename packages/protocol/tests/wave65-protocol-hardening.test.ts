import { describe, expect, it } from 'vitest';
import {
  derivePendingAction,
  normaliseTranscript,
  parseRokBotConnectUri,
  parseRokBotInAppUri,
  type TolerantTranscriptEntry,
} from '../src/index.js';

describe('Wave 65-P1 #2: normaliseTranscript cache resists in-place mutation & same-length ring shift', () => {
  const mkCanon = (id: string, seq: number): TolerantTranscriptEntry => ({
    kind: 'message',
    id,
    seq,
    timestampMs: 1_000 + seq,
    role: 'assistant',
    content: `msg-${id}`,
  });

  const mkWireThinking = (id: string, seq: number): TolerantTranscriptEntry =>
    ({
      kind: 'thinking',
      id,
      seq,
      timestampMs: 1_000 + seq,
      text: `thought-${id}`,
    }) as TolerantTranscriptEntry;

  const mkWireApproval = (id: string, seq: number): TolerantTranscriptEntry => ({
    kind: 'send-message',
    id,
    seq,
    timestampMs: 1_000 + seq,
    message: {
      type: 'local-tool-permission',
      ask: { requestId: `req-${id}`, status: 'pending', title: 'Run tool' },
    },
  });

  it('detects same-length ring shifts and middle/edge in-place replacements on mutable arrays', () => {
    const arr: TolerantTranscriptEntry[] = [
      mkCanon('a', 1),
      mkCanon('b', 2),
      mkCanon('c', 3),
    ];

    expect(normaliseTranscript(arr, 2_000)).toBe(arr);

    // 1. Middle-element replacement with identical length, first, last, firstSeq, lastSeq
    arr[1] = mkWireThinking('b-wire', 2);
    const afterMiddleReplace = normaliseTranscript(arr, 2_000);
    expect(afterMiddleReplace).not.toBe(arr);
    expect(afterMiddleReplace[1]).toMatchObject({
      kind: 'reasoning',
      id: 'b-wire',
      content: 'thought-b-wire',
    });

    // 2. Same-length ring shift (shift + push) on a previously canonical mutable array
    const ring: TolerantTranscriptEntry[] = [mkCanon('r1', 1), mkCanon('r2', 2)];
    expect(normaliseTranscript(ring, 2_000)).toBe(ring);
    ring.shift();
    ring.push(mkWireApproval('r3', 3));
    expect(ring).toHaveLength(2);

    const afterRingShift = normaliseTranscript(ring, 2_000);
    expect(afterRingShift).not.toBe(ring);
    expect(afterRingShift[1]).toMatchObject({
      kind: 'approval',
      id: 'r3',
      status: 'pending',
    });
    expect(derivePendingAction(afterRingShift, 2_000)).toEqual({
      kind: 'approval',
      since: 1_003,
      entryId: 'r3',
    });

    // 3. In-place entry property mutation on a mutable array
    const mutatedEntry = { ...mkCanon('m1', 1) } as Record<string, unknown>;
    const inPlaceArr = [mutatedEntry as TolerantTranscriptEntry];
    expect(normaliseTranscript(inPlaceArr, 2_000)).toBe(inPlaceArr);
    mutatedEntry.kind = 'thinking';
    delete mutatedEntry.content;
    mutatedEntry.text = 'mutated-in-place';
    const afterPropMutation = normaliseTranscript(inPlaceArr, 2_000);
    expect(afterPropMutation).not.toBe(inPlaceArr);
    expect(afterPropMutation[0]).toMatchObject({
      kind: 'reasoning',
      id: 'm1',
      content: 'mutated-in-place',
    });
  });

  it('freezes produced normalised arrays and caches frozen arrays in O(1) without freezing caller mutable arrays', () => {
    const mutable = [mkCanon('1', 1), mkWireThinking('2', 2)];
    const norm = normaliseTranscript(mutable, 2_000);
    expect(norm).not.toBe(mutable);
    expect(Object.isFrozen(norm)).toBe(true);
    expect(Object.isFrozen(mutable)).toBe(false);
    expect(normaliseTranscript(norm, 3_000)).toBe(norm);
    expect(() => {
      (norm as TolerantTranscriptEntry[]).push(mkCanon('3', 3));
    }).toThrow(TypeError);

    // Caller-owned frozen canonical array is memoized and returned unchanged
    const frozenCanon = Object.freeze([mkCanon('f1', 1), mkCanon('f2', 2)]);
    expect(normaliseTranscript(frozenCanon, 2_000)).toBe(frozenCanon);
    expect(normaliseTranscript(frozenCanon, 3_000)).toBe(frozenCanon);
  });
});

describe('Wave 65-P1 #3: deep-link parser avoids double-decoding URLSearchParams values', () => {
  it('decodes query params exactly once in parseRokBotConnectUri', () => {
    expect(
      parseRokBotConnectUri('rokbot-local://connect?url=https%3A%2F%2Frokbot.local&tab=foo%2520bar'),
    ).toEqual({
      url: 'https://rokbot.local',
      tab: 'foo%20bar',
    });

    expect(
      parseRokBotConnectUri('rokbot-local://connect?url=https%3A%2F%2Frokbot.local&tab=100%25'),
    ).toEqual({
      url: 'https://rokbot.local',
      tab: '100%',
    });

    expect(
      parseRokBotConnectUri('rokbot-local://connect?url=https%3A%2F%2Frokbot.local&tab=a%252Fb'),
    ).toEqual({
      url: 'https://rokbot.local',
      tab: 'a%2Fb',
    });

    expect(
      parseRokBotConnectUri('rokbot-local://connect?url=https%3A%2F%2Frokbot.local&tab=%ZZ'),
    ).toBeNull();
  });

  it('decodes query params once and path segments once across parseRokBotInAppUri routes', () => {
    expect(
      parseRokBotInAppUri('rokbot://agent/main?entryId=id%25201&panel=pan%252F1'),
    ).toEqual({
      kind: 'agent',
      agentId: 'main',
      entryId: 'id%201',
      panel: 'pan%2F1',
    });

    expect(
      parseRokBotInAppUri('rokbot://agent/main?entryId=100%25&panel=50%25'),
    ).toEqual({
      kind: 'agent',
      agentId: 'main',
      entryId: '100%',
      panel: '50%',
    });

    expect(parseRokBotInAppUri('rokbot://settings?tab=tab%2520name')).toEqual({
      kind: 'settings',
      anchor: 'tab%20name',
    });

    expect(parseRokBotInAppUri('rokbot://panel?tab=tab%2520name')).toEqual({
      kind: 'panel',
      tab: 'tab%20name',
    });

    expect(parseRokBotInAppUri('rokbot://plugins/my-plugin?tab=tab%2520name')).toEqual({
      kind: 'plugin',
      pluginId: 'my-plugin',
      tabId: 'tab%20name',
      query: { tab: 'tab%20name' },
    });

    expect(parseRokBotInAppUri('rokbot://connectors?tab=tab%2520name')).toEqual({
      kind: 'connectors',
      tab: 'tab%20name',
    });

    expect(parseRokBotInAppUri('rokbot://admin?page=p%25201&tab=t%25201')).toEqual({
      kind: 'admin',
      page: 'p%201',
      tab: 't%201',
    });

    // Strict ID query params must NOT double-decode %2561 -> a
    for (const uri of [
      'rokbot://agent?agentId=a%2561b',
      'rokbot://panel/skills?agentId=a%2561b',
      'rokbot://computer?agentId=a%2561b',
      'rokbot://voice?agentId=a%2561b',
      'rokbot://template/import?id=t%25611',
      'rokbot://agent/main?panel=%ZZ',
      'rokbot://agent/main?entryId=%ZZ',
      'rokbot://settings?tab=%ZZ',
      'rokbot://panel?tab=%ZZ',
      'rokbot://plugins/my-plugin?tab=%ZZ',
      'rokbot://connectors?tab=%ZZ',
      'rokbot://admin?page=%ZZ',
      'rokbot://admin?page=ok&tab=%ZZ',
    ]) {
      expect(parseRokBotInAppUri(uri)).toBeNull();
    }

    // Raw path segments still perform single decoding
    expect(parseRokBotInAppUri('rokbot://agent/main/entry%201')).toEqual({
      kind: 'agent',
      agentId: 'main',
      entryId: 'entry 1',
    });
    expect(parseRokBotInAppUri('rokbot://settings/my%20section')).toEqual({
      kind: 'settings',
      anchor: 'my section',
    });
    expect(parseRokBotInAppUri('rokbot://panel/my%20tab')).toEqual({
      kind: 'panel',
      tab: 'my tab',
    });
    expect(parseRokBotInAppUri('rokbot://admin/my%20page/my%20tab')).toEqual({
      kind: 'admin',
      page: 'my page',
      tab: 'my tab',
    });
  });
});
