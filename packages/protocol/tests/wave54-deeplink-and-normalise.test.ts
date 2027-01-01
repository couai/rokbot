import { describe, expect, it } from 'vitest';
import {
  derivePendingAction,
  normaliseTranscript,
  normaliseTranscriptEntry,
  parseRokBotConnectUri,
  parseRokBotInAppUri,
  type TolerantTranscriptEntry,
} from '../src/index.js';

describe('Wave 54-P1: deep-link URI length, traversal, control-char, and ID guards', () => {
  it('enforces max URI length of 2048 chars in parseRokBotInAppUri and parseRokBotConnectUri', () => {
    const baseInApp = 'rokbot://search?q=';
    const exactInApp = baseInApp + 'a'.repeat(2048 - baseInApp.length);
    const overInApp = baseInApp + 'a'.repeat(2049 - baseInApp.length);
    expect(exactInApp.length).toBe(2048);
    expect(overInApp.length).toBe(2049);
    expect(parseRokBotInAppUri(exactInApp)).toEqual({
      kind: 'search',
      query: 'a'.repeat(2048 - baseInApp.length),
    });
    expect(parseRokBotInAppUri(overInApp)).toBeNull();

    const baseConnect = 'rokbot-local://connect?url=https://example.com/';
    const exactConnect = baseConnect + 'x'.repeat(2048 - baseConnect.length);
    const overConnect = baseConnect + 'x'.repeat(2049 - baseConnect.length);
    expect(exactConnect.length).toBe(2048);
    expect(overConnect.length).toBe(2049);
    expect(parseRokBotConnectUri(exactConnect)).toEqual({
      url: 'https://example.com/' + 'x'.repeat(2048 - baseConnect.length),
    });
    expect(parseRokBotConnectUri(overConnect)).toBeNull();
    expect(parseRokBotInAppUri(overConnect)).toBeNull();
  });

  it('allows legitimate dot/underscore/hyphen IDs up to 256 chars and rejects invalid or >256-char agentId/pluginId', () => {
    expect(parseRokBotInAppUri('rokbot-local://agent/Agent_Alpha.1')).toEqual({
      kind: 'agent',
      agentId: 'Agent_Alpha.1',
    });
    expect(parseRokBotInAppUri('rokbot://agent/my_bot.v2/entry_9.1')).toEqual({
      kind: 'agent',
      agentId: 'my_bot.v2',
      entryId: 'entry_9.1',
    });
    expect(parseRokBotInAppUri('rokbot://plugins/my_plugin.v1?tab=coding-workbench')).toEqual({
      kind: 'plugin',
      pluginId: 'my_plugin.v1',
      tabId: 'coding-workbench',
      query: { tab: 'coding-workbench' },
    });

    const id256 = 'a'.repeat(256);
    const id257 = 'a'.repeat(257);
    expect(parseRokBotInAppUri(`rokbot://agent/${id256}`)).toEqual({ kind: 'agent', agentId: id256 });
    expect(parseRokBotInAppUri(`rokbot://agent/${id257}`)).toBeNull();
    expect(parseRokBotInAppUri(`rokbot://plugins/${id256}`)).toEqual({
      kind: 'plugin',
      pluginId: id256,
      query: {},
    });
    expect(parseRokBotInAppUri(`rokbot://plugins/${id257}`)).toBeNull();

    // Disallowed characters in agentId / pluginId
    for (const badUri of [
      'rokbot://agent/bad$id',
      'rokbot://agent/bad%20id',
      'rokbot://agent/user@host',
      'rokbot://message/bad$id/entry-1',
      'rokbot://panel/skills?agentId=bad$id',
      'rokbot://plugins/bad$plugin',
      'rokbot://computer/bad$id',
      'rokbot://voice/bad$id',
    ]) {
      expect(parseRokBotInAppUri(badUri)).toBeNull();
    }
  });

  it('rejects raw and percent-encoded traversal (.., /, \\) across single-segment identifiers', () => {
    const badUris = [
      // Raw & URL-normalized path traversal
      'rokbot://agent/..',
      'rokbot://agent/../secret',
      'rokbot://agent/bad/../../path',
      'rokbot://agent/main/../other',
      'rokbot://agent/%2e%2e',
      'rokbot://agent/%2e%2e/secret',
      'rokbot://agent/%2E%2E%2Fsecret',
      'rokbot://agent/foo..bar',
      'rokbot://agent/foo%2e%2ebar',
      'rokbot://agent/foo%2Fbar',
      'rokbot://agent/foo%5Cbar',
      'rokbot://agent/bad\\path',
      'rokbot://agent/.',
      'rokbot://agent?agentId=..',
      'rokbot://agent?agentId=.',
      // entryId (path, query, hash)
      'rokbot://agent/main/..',
      'rokbot://agent/main/a%2Fb',
      'rokbot://agent/main?entryId=..',
      'rokbot://agent/main?entryId=a%2Fb',
      'rokbot://agent/main?entryId=a%5Cb',
      'rokbot://agent/main?entryId=a..b',
      'rokbot://agent/main#..',
      'rokbot://agent/main#a%2Fb',
      'rokbot://message/main/..',
      'rokbot://message/main/a%5Cb',
      // pluginId & plugin tab
      'rokbot://plugins/..',
      'rokbot://plugins/../secret',
      'rokbot://plugins/%2e%2e/secret',
      'rokbot://plugins/foo%2Fbar',
      'rokbot://plugins/foo%5Cbar',
      'rokbot://plugins/my-plugin?tab=..',
      'rokbot://plugins/my-plugin?tab=a%2Fb',
      'rokbot://plugins/my-plugin?tab=a%5Cb',
      // tab (panel, connectors, settings, connect)
      'rokbot://panel/..',
      'rokbot://panel/a%2Fb',
      'rokbot://panel/a%5Cb',
      'rokbot://panel?tab=..',
      'rokbot://connectors/..',
      'rokbot://connectors/a%2Fb',
      'rokbot://connectors?tab=a%5Cb',
      'rokbot://settings/..',
      'rokbot://settings?tab=a%2Fb',
      // page & tab (admin)
      'rokbot://admin/..',
      'rokbot://admin/a%2Fb',
      'rokbot://admin/media/..',
      'rokbot://admin/media/a%2Fb',
      'rokbot://admin?page=a..b',
      'rokbot://admin?page=media&tab=a%5Cb',
      // computer / voice
      'rokbot://computer/..',
      'rokbot://voice/%2e%2e',
    ];

    for (const uri of badUris) {
      expect(parseRokBotInAppUri(uri)).toBeNull();
    }

    expect(
      parseRokBotConnectUri('rokbot-local://connect?url=https://rokbot.local&tab=..'),
    ).toBeNull();
    expect(
      parseRokBotConnectUri('rokbot-local://connect?url=https://rokbot.local&tab=a%2Fb'),
    ).toBeNull();
    expect(
      parseRokBotConnectUri('rokbot-local://connect?url=https://rokbot.local&tab=a%5Cb'),
    ).toBeNull();
  });

  it('rejects raw and percent-encoded ASCII control characters [\\u0000-\\u001f\\u007f]', () => {
    const controlUris = [
      'rokbot://agent/main\u0000',
      'rokbot://agent/main\u001f',
      'rokbot://agent/main\u007f',
      'rokbot://agent/main\n',
      'rokbot://agent/main%00',
      'rokbot://agent/main%0a',
      'rokbot://agent/main%1f',
      'rokbot://agent/main%7f',
      'rokbot://agent/main?entryId=e%001',
      'rokbot://agent/main?panel=p%0d',
      'rokbot://plugins/my-plugin?tab=t%00ab',
      'rokbot://panel/tab%09',
      'rokbot://connectors/acc%7f',
      'rokbot://admin/media%00/overview',
      'rokbot://admin/media/tab%1b',
    ];

    for (const uri of controlUris) {
      expect(parseRokBotInAppUri(uri)).toBeNull();
    }

    expect(
      parseRokBotConnectUri('rokbot-local://connect?url=https://rokbot.local&tab=cfg%00'),
    ).toBeNull();
    expect(
      parseRokBotConnectUri('rokbot-local://connect?url=https://rokbot.local\u0007'),
    ).toBeNull();
  });
});

describe('Wave 54-P2: normaliseTranscript & derivePendingAction fast-path equivalence', () => {
  it('avoids unnecessary array allocations on already-canonical entries and preserves immutability', () => {
    const empty: TolerantTranscriptEntry[] = [];
    expect(normaliseTranscript(empty)).toBe(empty);

    const canonical: TolerantTranscriptEntry[] = [
      { kind: 'message', id: 'm1', timestampMs: 1000, role: 'user', content: 'hi' },
      { kind: 'reasoning', id: 'r1', timestampMs: 1100, content: 'thinking' },
      {
        kind: 'send-message',
        id: 'sm1',
        timestampMs: 1200,
        message: { type: 'text', content: 'hello' },
      },
      {
        kind: 'approval',
        id: 'a1',
        timestampMs: 1300,
        requestId: 'req-1',
        approvalType: 'local-tool-permission',
        status: 'approved',
      },
      {
        kind: 'form',
        id: 'f1',
        timestampMs: 1400,
        requestId: 'req-2',
        formType: 'widget',
        prompt: 'Pick one',
        fields: [],
        status: 'submitted',
        resolved: true,
      },
    ];

    const first = normaliseTranscript(canonical, 2000);
    expect(first).toBe(canonical);
    const second = normaliseTranscript(first, 3000);
    expect(second).toBe(canonical);

    // Mutating length (e.g. pushing a wire entry) invalidates length-keyed fast-path
    const mutable = [...canonical];
    expect(normaliseTranscript(mutable, 2000)).toBe(mutable);
    mutable.push({
      kind: 'thinking',
      id: 'th-1',
      timestampMs: 1500,
      text: 'legacy thinking',
    } as TolerantTranscriptEntry);
    const afterPush = normaliseTranscript(mutable, 2000);
    expect(afterPush).not.toBe(mutable);
    expect(afterPush).toHaveLength(6);
    expect(afterPush[5]).toMatchObject({
      kind: 'reasoning',
      id: 'th-1',
      content: 'legacy thinking',
    });
    // Original wire object and input array remain untouched
    expect(mutable[5]?.kind).toBe('thinking');
    // Subsequent call on the normalised output is O(1) and returns the same array reference
    expect(normaliseTranscript(afterPush, 4000)).toBe(afterPush);
  });

  it('produces identical derivePendingAction results for wire and pre-normalised transcripts', () => {
    const now = 50_000;
    const transcripts: TolerantTranscriptEntry[][] = [
      // 1. Pending approval takes priority over earlier settled/question entries
      [
        {
          kind: 'send-message',
          id: 'w-old',
          timestampMs: 10_000,
          message: { type: 'widget', widget: { prompt: 'Old?' } },
          respondedValue: null,
        },
        {
          kind: 'send-message',
          id: 'bot-msg',
          timestampMs: 20_000,
          message: { type: 'text', content: 'working' },
        },
        {
          kind: 'send-message',
          id: 'apr-pending',
          timestampMs: 30_000,
          message: {
            type: 'local-tool-permission',
            ask: { requestId: 'req-p', status: 'pending', title: 'Run cmd', expiresAtMs: 90_000 },
          },
        },
      ],
      // 2. Expired approval + unresolved widget with steps
      [
        {
          kind: 'send-message',
          id: 'apr-exp',
          timestampMs: 10_000,
          message: {
            type: 'local-tool-permission',
            ask: { requestId: 'req-e', status: 'pending', expiresAtMs: 20_000 },
          },
        },
        {
          kind: 'send-message',
          id: 'w-step',
          timestampMs: 35_000,
          message: {
            type: 'widget',
            widget: {
              prompt: '',
              steps: [{ prompt: 'Step 1', options: ['A', 'B'] }],
            },
          },
          respondedValue: null,
        },
      ],
      // 3. Question settled by subsequent user message, while earlier pending approval still surfaces
      [
        {
          kind: 'send-message',
          id: 'apr-1',
          timestampMs: 5_000,
          message: {
            type: 'connector-grant',
            ask: { requestId: 'req-c', status: 'pending' },
          },
        },
        {
          kind: 'send-message',
          id: 'uf-1',
          timestampMs: 10_000,
          message: { type: 'user-form', form: { prompt: 'Form' } },
          formResolution: null,
        },
        { kind: 'message', id: 'u-1', timestampMs: 12_000, role: 'user', content: 'never mind' },
      ],
      // 4. Question superseded by bot activity > 120s later
      [
        {
          kind: 'send-message',
          id: 'w-stale',
          timestampMs: 10_000,
          message: { type: 'widget', widget: { prompt: 'Stale?' } },
          respondedValue: null,
        },
        {
          kind: 'send-message',
          id: 'bot-late',
          timestampMs: 140_000,
          message: { type: 'text', content: 'moved on' },
        },
      ],
      // 5. Branched approval/widget ignored
      [
        {
          kind: 'send-message',
          id: 'apr-branched',
          timestampMs: 40_000,
          branched: true,
          message: {
            type: 'local-tool-permission',
            ask: { requestId: 'req-b', status: 'pending' },
          },
        },
        { kind: 'message', id: 'm-ok', timestampMs: 45_000, role: 'assistant', content: 'done' },
      ],
    ];

    for (const wire of transcripts) {
      const normalised = normaliseTranscript(wire, now);
      const fromWire = derivePendingAction(wire, now);
      const fromNorm = derivePendingAction(normalised, now);
      expect(fromWire).toEqual(fromNorm);

      // Verify parity against element-wise normaliseTranscriptEntry
      const elementNorm = wire.map((e) => normaliseTranscriptEntry(e, now));
      expect(normalised).toEqual(elementNorm);
    }
  });
});
