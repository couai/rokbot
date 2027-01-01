import { describe, expect, it } from 'vitest';
import {
  ChangePasswordRequestSchema,
  CreateAgentRequestSchema,
  CreateLibraryLinkRequestSchema,
  CuaActionRequestSchema,
  DeleteAgentsRequestSchema,
  HostHttpClient,
  HostSettingsSchema,
  ImportBotTemplateRequestSchema,
  LinkPreviewRequestSchema,
  RecordVoiceCallRequestSchema,
  SearchMessagesRequestSchema,
  SubmitUserFormRequestSchema,
  SuggestionsRequestSchema,
  TaskMutateRequestSchema,
  TranscriptWindowRequestSchema,
  UpdateAgentRequestSchema,
  UploadAttachmentChunkRequestSchema,
  parseRokBotConnectUri,
  parseRokBotInAppUri,
} from '../src/index.js';

describe('Wave 62-P1 #5: deep-link percent-decoded control char & length checks', () => {
  it('rejects percent-decoded control chars and overlong fields in parseRokBotConnectUri', () => {
    const badConnectUris = [
      'rokbot-local://connect?url=https%3A%2F%2Frokbot.local&username=alice%00bob',
      'rokbot-local://connect?url=https%3A%2F%2Frokbot.local&password=pw%0a123',
      'rokbot-local://connect?url=https%3A%2F%2Frokbot.local&token=tok%1f1',
      'rokbot-local://connect?url=https%3A%2F%2Frokbot.local%0d&username=alice',
      'rokbot-local://connect?url=https%3A%2F%2Frokbot.local&auto=true%00',
      'rokbot-local://connect?url=https%3A%2F%2Frokbot.local&theme=dark%7f',
      `rokbot-local://connect?url=https://rokbot.local&username=${'u'.repeat(257)}`,
      `rokbot-local://connect?url=https://rokbot.local&password=${'p'.repeat(257)}`,
      `rokbot-local://connect?url=https://rokbot.local&token=${'t'.repeat(1025)}`,
    ];

    for (const uri of badConnectUris) {
      expect(parseRokBotConnectUri(uri)).toBeNull();
      expect(parseRokBotInAppUri(uri)).toBeNull();
    }

    expect(
      parseRokBotConnectUri(
        `rokbot-local://connect?url=https://rokbot.local&username=${'u'.repeat(256)}&password=${'p'.repeat(256)}&token=${'t'.repeat(1024)}`,
      ),
    ).toEqual({
      url: 'https://rokbot.local',
      username: 'u'.repeat(256),
      password: 'p'.repeat(256),
      token: 't'.repeat(1024),
    });
  });

  it('rejects percent-decoded control chars and unsafe/overlong searchParams in parseRokBotInAppUri', () => {
    const badInAppUris = [
      'rokbot://search?q=hello%00world',
      'rokbot://search?query=line1%0aline2',
      'rokbot://template/import?token=tok%001',
      'rokbot://template/import?url=https%3A%2F%2Fexample.com%2Ft.json%1b',
      'rokbot://template/import?data=%7B%22a%22%3A%22b%07%22%7D',
      `rokbot://template/import?token=${'t'.repeat(1025)}`,
      'rokbot://plugins/my-plugin?c=conv%001',
      'rokbot://plugins/my-plugin?conversationId=..%2Fsecret',
      'rokbot://plugins/my-plugin?machine=mac%7f1',
      'rokbot://plugins/my-plugin?machine=a%2Fb',
      `rokbot://plugins/my-plugin?c=${'c'.repeat(257)}`,
      `rokbot://plugins/my-plugin?machine=${'m'.repeat(257)}`,
      'rokbot://plugins/my-plugin?extra=ok&evil=bad%0a',
      'rokbot://plugins/my-plugin?bad%00key=ok',
    ];

    for (const uri of badInAppUris) {
      expect(parseRokBotInAppUri(uri)).toBeNull();
    }

    // Valid plugin deep-link with conversationId and machineId still succeeds
    expect(
      parseRokBotInAppUri('rokbot://plugins/coding-workbench?tab=files&c=conv-1&machine=mac_1&view=split'),
    ).toEqual({
      kind: 'plugin',
      pluginId: 'coding-workbench',
      tabId: 'files',
      conversationId: 'conv-1',
      machineId: 'mac_1',
      query: { tab: 'files', c: 'conv-1', machine: 'mac_1', view: 'split' },
    });
  });
});

describe('Wave 62-P1 #6: CuaActionRequestSchema act.actions, durations, modifiers, finite coords', () => {
  it('validates act.actions sub-actions and rejects nested act or malformed sub-actions', () => {
    expect(
      CuaActionRequestSchema.parse({
        action: 'act',
        actions: [
          { action: 'click', x: 10, y: 20, intent: 'Click button' },
          { action: 'type', text: 'hello', delayMs: 30_000 },
          { action: 'drag', fromX: 0, fromY: 0, toX: 100, toY: 100, durationMs: 30_000 },
          { action: 'key', key: 'a', modifiers: ['ctrl', 'shift'] },
          { action: 'wait', durationMs: 500 },
        ],
      }),
    ).toMatchObject({ action: 'act' });

    expect(() =>
      CuaActionRequestSchema.parse({
        action: 'act',
        actions: [{ action: 'act', actions: [{ action: 'screenshot' }] }],
      }),
    ).toThrow();

    expect(() =>
      CuaActionRequestSchema.parse({
        action: 'act',
        actions: [{ action: 'unknown_op', x: 1, y: 2 }],
      }),
    ).toThrow();

    expect(() =>
      CuaActionRequestSchema.parse({
        action: 'act',
        actions: [{ action: 'click', x: 'bad', y: 2 }],
      }),
    ).toThrow();
  });

  it('bounds drag.durationMs, type.delayMs, key.modifiers, and enforces finite coordinates', () => {
    expect(() =>
      CuaActionRequestSchema.parse({
        action: 'drag',
        fromX: 0,
        fromY: 0,
        toX: 10,
        toY: 10,
        durationMs: 30_001,
      }),
    ).toThrow();

    expect(() =>
      CuaActionRequestSchema.parse({
        action: 'type',
        text: 'hi',
        delayMs: 30_001,
      }),
    ).toThrow();

    expect(() =>
      CuaActionRequestSchema.parse({
        action: 'key',
        key: 'a',
        modifiers: Array.from({ length: 9 }, () => 'ctrl'),
      }),
    ).toThrow();

    expect(
      CuaActionRequestSchema.parse({
        action: 'key',
        key: 'a',
        modifiers: Array.from({ length: 8 }, () => 'ctrl'),
      }),
    ).toMatchObject({ action: 'key' });

    const nonFiniteCases = [
      { action: 'click', x: Number.POSITIVE_INFINITY, y: 0 },
      { action: 'click', x: 0, y: Number.NaN },
      { action: 'move', x: Number.NEGATIVE_INFINITY, y: 0 },
      { action: 'drag', fromX: Number.POSITIVE_INFINITY, fromY: 0, toX: 1, toY: 1 },
      { action: 'drag', fromX: 0, fromY: 0, toX: 1, toY: Number.NaN },
      { action: 'scroll', x: 0, y: 0, deltaX: Number.POSITIVE_INFINITY },
      { action: 'scroll', x: 0, y: 0, deltaY: Number.NaN },
      { action: 'zoom', x: Number.NaN, y: 0, width: 10, height: 10 },
      { action: 'ax_press', x: Number.POSITIVE_INFINITY, y: 0 },
    ];
    for (const c of nonFiniteCases) {
      expect(() => CuaActionRequestSchema.parse(c)).toThrow();
    }
  });
});

describe('Wave 62-P2 #11: HostHttpClient buildUrl same-origin & composeSignal finite timeout', () => {
  it('blocks protocol-relative / cross-origin request paths in HostHttpClient', async () => {
    let called = false;
    const client = new HostHttpClient({
      baseUrl: 'http://127.0.0.1:18080',
      token: 'secret-tok',
      fetchImpl: async () => {
        called = true;
        return new Response('{}', { status: 200 });
      },
    });

    await expect(client.request('GET', '//evil.example/steal')).rejects.toThrow(/cross-origin/i);
    await expect(client.request('GET', '///evil.example/steal')).rejects.toThrow(/cross-origin/i);
    await expect(client.request('GET', '/\\evil.example/steal')).rejects.toThrow(/cross-origin/i);
    expect(called).toBe(false);
  });

  it('ignores non-finite timeoutMs in composeSignal instead of throwing RangeError/TypeError', async () => {
    const signals: Array<AbortSignal | undefined> = [];
    const client = new HostHttpClient({
      baseUrl: 'http://127.0.0.1:18080',
      timeoutMs: Number.POSITIVE_INFINITY,
      fetchImpl: async (_input, init) => {
        signals.push(init?.signal ?? undefined);
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    });

    await client.request('GET', '/health');
    await client.request('GET', '/health', { timeoutMs: Number.NaN });
    await client.request('GET', '/health', { timeoutMs: -5 });
    expect(signals).toEqual([undefined, undefined, undefined]);

    await client.request('GET', '/health', { timeoutMs: 5000 });
    expect(signals[3]).toBeDefined();
  });
});

describe('Wave 62-P2 #12: remaining protocol schema bounds & URL validation', () => {
  it('enforces UploadAttachmentChunkRequestSchema totalSize/offset bounds and offset <= totalSize', () => {
    const maxBytes = 1024 * 1024 * 1024;
    expect(
      UploadAttachmentChunkRequestSchema.parse({
        agentId: 'a1',
        uploadId: 'u1',
        filename: 'clip.mp4',
        offset: maxBytes,
        totalSize: maxBytes,
        bytesBase64: 'AA==',
      }),
    ).toMatchObject({ totalSize: maxBytes });

    expect(() =>
      UploadAttachmentChunkRequestSchema.parse({
        agentId: 'a1',
        uploadId: 'u1',
        filename: 'clip.mp4',
        offset: 0,
        totalSize: maxBytes + 1,
        bytesBase64: 'AA==',
      }),
    ).toThrow();

    expect(() =>
      UploadAttachmentChunkRequestSchema.parse({
        agentId: 'a1',
        uploadId: 'u1',
        filename: 'clip.mp4',
        offset: 200,
        totalSize: 100,
        bytesBase64: 'AA==',
      }),
    ).toThrow();
  });

  it('enforces RecordVoiceCallRequestSchema turns, summary, and finite nonnegative timestamps', () => {
    expect(() =>
      RecordVoiceCallRequestSchema.parse({
        startedAtMs: -1,
      }),
    ).toThrow();
    expect(() =>
      RecordVoiceCallRequestSchema.parse({
        startedAtMs: Number.POSITIVE_INFINITY,
      }),
    ).toThrow();
    expect(() =>
      RecordVoiceCallRequestSchema.parse({
        startedAtMs: 1000,
        endedAtMs: -5,
      }),
    ).toThrow();
    expect(() =>
      RecordVoiceCallRequestSchema.parse({
        startedAtMs: 1000,
        turns: Array.from({ length: 5001 }, () => ({ text: 'hi' })),
      }),
    ).toThrow();
    expect(() =>
      RecordVoiceCallRequestSchema.parse({
        startedAtMs: 1000,
        summary: 's'.repeat(32 * 1024 + 1),
      }),
    ).toThrow();
  });

  it('enforces http(s) URL scheme on CreateLibraryLinkRequestSchema and LinkPreviewRequestSchema', () => {
    expect(
      CreateLibraryLinkRequestSchema.parse({
        agentId: 'main',
        url: 'https://example.com/docs',
      }).url,
    ).toBe('https://example.com/docs');

    expect(
      LinkPreviewRequestSchema.parse({
        url: 'http://example.com/article',
      }).url,
    ).toBe('http://example.com/article');

    for (const bad of ['javascript:alert(1)', 'file:///etc/passwd', '/relative/path', 'not a url']) {
      expect(() =>
        CreateLibraryLinkRequestSchema.parse({ agentId: 'main', url: bad }),
      ).toThrow();
      expect(() => LinkPreviewRequestSchema.parse({ url: bad })).toThrow();
    }
  });

  it('enforces bounds on Suggestions, TranscriptWindow, SubmitUserForm, Agent CRUD, HostSettings, ChangePassword, TaskMutate, and ImportBotTemplate', () => {
    expect(() =>
      SuggestionsRequestSchema.parse({
        agentId: 'main',
        excludeSuggestions: Array.from({ length: 33 }, (_, i) => `s${i}`),
      }),
    ).toThrow();

    expect(() =>
      TranscriptWindowRequestSchema.parse({ id: 'main', beforeSeq: -1 }),
    ).toThrow();
    expect(() =>
      TranscriptWindowRequestSchema.parse({ id: 'main', afterSeq: 1.5 }),
    ).toThrow();
    expect(
      TranscriptWindowRequestSchema.parse({ id: 'main', beforeSeq: 0, afterSeq: 10 }),
    ).toMatchObject({ beforeSeq: 0, afterSeq: 10 });

    expect(() =>
      SubmitUserFormRequestSchema.parse({
        agentId: 'main',
        entryId: 'e1',
        values: Object.fromEntries(Array.from({ length: 257 }, (_, i) => [`k${i}`, 'v'])),
      }),
    ).toThrow();
    expect(() =>
      SubmitUserFormRequestSchema.parse({
        agentId: 'main',
        entryId: 'e1',
        values: { note: 'x'.repeat(64 * 1024 + 1) },
      }),
    ).toThrow();

    expect(() =>
      CreateAgentRequestSchema.parse({ name: 'a'.repeat(121) }),
    ).toThrow();
    expect(() =>
      UpdateAgentRequestSchema.parse({ id: 'a1', profile: { title: 't'.repeat(201) } }),
    ).toThrow();
    expect(() =>
      DeleteAgentsRequestSchema.parse({
        ids: Array.from({ length: 501 }, (_, i) => `a${i}`),
      }),
    ).toThrow();
    expect(() =>
      SearchMessagesRequestSchema.parse({ query: 'q'.repeat(1025) }),
    ).toThrow();

    expect(() =>
      HostSettingsSchema.parse({
        sidebarSections: Array.from({ length: 65 }, (_, i) => ({
          id: `s${i}`,
          title: `Sec ${i}`,
          agentIds: [],
        })),
      }),
    ).toThrow();
    expect(() =>
      HostSettingsSchema.parse({
        localToolPermissionByMachineId: Object.fromEntries(
          Array.from({ length: 501 }, (_, i) => [`m${i}`, 'ask']),
        ),
      }),
    ).toThrow();

    expect(() =>
      ChangePasswordRequestSchema.parse({
        currentPassword: 'p'.repeat(129),
        newPassword: 'valid-password',
      }),
    ).toThrow();

    expect(() =>
      TaskMutateRequestSchema.parse({
        op: 'create',
        title: 't'.repeat(1001),
      }),
    ).toThrow();

    expect(() =>
      ImportBotTemplateRequestSchema.parse({
        template: {
          skills: Array.from({ length: 101 }, (_, i) => ({ name: `sk-${i}` })),
        },
      }),
    ).toThrow();
  });
});
