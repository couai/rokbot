import { describe, expect, it } from 'vitest';
import {
  CreateLibraryDocRequestSchema,
  CuaActionRequestSchema,
  HostHttpClient,
  RecordVoiceCallRequestSchema,
  SendPromptRequestSchema,
  UpdateCanvasRequestSchema,
  UpdateLibraryDocRequestSchema,
  UploadAttachmentRequestSchema,
  VoiceReplayRequestSchema,
} from '../src/index.js';

describe('Wave 61 protocol schema bounds & approval dispatch', () => {
  it('bounds UpdateCanvasRequestSchema html to 4 MiB chars', () => {
    const maxHtml = 4 * 1024 * 1024;
    expect(
      UpdateCanvasRequestSchema.parse({ title: 'Updated', html: 'x'.repeat(maxHtml) }),
    ).toMatchObject({ title: 'Updated' });
    expect(() =>
      UpdateCanvasRequestSchema.parse({ html: 'x'.repeat(maxHtml + 1) }),
    ).toThrow();
  });

  it('bounds CreateLibraryDocRequestSchema and UpdateLibraryDocRequestSchema content to 2 MiB chars', () => {
    const maxContent = 2 * 1024 * 1024;
    expect(
      CreateLibraryDocRequestSchema.parse({
        agentId: 'agent-1',
        title: 'Doc',
        content: 'c'.repeat(maxContent),
      }),
    ).toMatchObject({ title: 'Doc' });
    expect(() =>
      CreateLibraryDocRequestSchema.parse({
        agentId: 'agent-1',
        title: 'Doc',
        content: 'c'.repeat(maxContent + 1),
      }),
    ).toThrow();

    expect(
      UpdateLibraryDocRequestSchema.parse({ content: 'c'.repeat(maxContent) }),
    ).toBeDefined();
    expect(() =>
      UpdateLibraryDocRequestSchema.parse({ content: 'c'.repeat(maxContent + 1) }),
    ).toThrow();
  });

  it('bounds VoiceReplayRequestSchema text to 64 KiB chars', () => {
    const maxText = 64 * 1024;
    expect(
      VoiceReplayRequestSchema.parse({
        agentId: 'agent-1',
        speaker: 'assistant',
        text: 't'.repeat(maxText),
      }),
    ).toMatchObject({ agentId: 'agent-1', speaker: 'assistant' });
    expect(() =>
      VoiceReplayRequestSchema.parse({
        agentId: 'agent-1',
        speaker: 'assistant',
        text: 't'.repeat(maxText + 1),
      }),
    ).toThrow();
  });

  it('bounds RecordVoiceCallRequestSchema audioBase64 to 26 MiB chars', () => {
    const maxAudio = 26 * 1024 * 1024;
    expect(
      RecordVoiceCallRequestSchema.parse({
        agentId: 'agent-1',
        startedAtMs: 1_700_000_000_000,
        audioBase64: 'A'.repeat(maxAudio),
      }),
    ).toMatchObject({ agentId: 'agent-1' });
    expect(() =>
      RecordVoiceCallRequestSchema.parse({
        agentId: 'agent-1',
        startedAtMs: 1_700_000_000_000,
        audioBase64: 'A'.repeat(maxAudio + 1),
      }),
    ).toThrow();
  });

  it('bounds UploadAttachmentRequestSchema bytesBase64 to 40 MiB chars', () => {
    const maxBytesB64 = 40 * 1024 * 1024;
    expect(
      UploadAttachmentRequestSchema.parse({
        agentId: 'agent-1',
        filename: 'payload.bin',
        bytesBase64: 'B'.repeat(maxBytesB64),
      }),
    ).toMatchObject({ filename: 'payload.bin' });
    expect(() =>
      UploadAttachmentRequestSchema.parse({
        agentId: 'agent-1',
        filename: 'payload.bin',
        bytesBase64: 'B'.repeat(maxBytesB64 + 1),
      }),
    ).toThrow();
  });

  it('bounds SendPromptRequestSchema prompt to 256 KiB chars and attachment arrays to 64 items', () => {
    const maxPrompt = 256 * 1024;
    expect(
      SendPromptRequestSchema.parse({
        agentId: 'agent-1',
        clientNonce: 'nonce-1',
        prompt: 'p'.repeat(maxPrompt),
        attachmentPaths: Array.from({ length: 64 }, (_, i) => `att/${i}.txt`),
        attachmentNames: Array.from({ length: 64 }, (_, i) => `${i}.txt`),
      }),
    ).toMatchObject({ agentId: 'agent-1', clientNonce: 'nonce-1' });

    expect(() =>
      SendPromptRequestSchema.parse({
        agentId: 'agent-1',
        clientNonce: 'nonce-2',
        prompt: 'p'.repeat(maxPrompt + 1),
      }),
    ).toThrow();

    expect(() =>
      SendPromptRequestSchema.parse({
        agentId: 'agent-1',
        clientNonce: 'nonce-3',
        prompt: 'hi',
        attachmentPaths: Array.from({ length: 65 }, (_, i) => `att/${i}.txt`),
      }),
    ).toThrow();

    expect(() =>
      SendPromptRequestSchema.parse({
        agentId: 'agent-1',
        clientNonce: 'nonce-4',
        prompt: 'hi',
        attachmentNames: Array.from({ length: 65 }, (_, i) => `${i}.txt`),
      }),
    ).toThrow();
  });

  it('bounds CuaActionRequestSchema timeoutMs, key, hotkey.keys, and act.actions', () => {
    expect(
      CuaActionRequestSchema.parse({ action: 'screenshot', timeoutMs: 120_000 }),
    ).toMatchObject({ action: 'screenshot', timeoutMs: 120_000 });
    expect(() =>
      CuaActionRequestSchema.parse({ action: 'screenshot', timeoutMs: 120_001 }),
    ).toThrow();

    expect(
      CuaActionRequestSchema.parse({ action: 'key', key: 'k'.repeat(64) }),
    ).toMatchObject({ action: 'key' });
    expect(() =>
      CuaActionRequestSchema.parse({ action: 'key', key: 'k'.repeat(65) }),
    ).toThrow();

    expect(
      CuaActionRequestSchema.parse({
        action: 'hotkey',
        keys: Array.from({ length: 16 }, () => 'k'.repeat(64)),
      }),
    ).toMatchObject({ action: 'hotkey' });
    expect(() =>
      CuaActionRequestSchema.parse({
        action: 'hotkey',
        keys: Array.from({ length: 17 }, () => 'a'),
      }),
    ).toThrow();
    expect(() =>
      CuaActionRequestSchema.parse({
        action: 'hotkey',
        keys: ['cmd', 'k'.repeat(65)],
      }),
    ).toThrow();

    expect(
      CuaActionRequestSchema.parse({
        action: 'act',
        actions: Array.from({ length: 20 }, () => ({ action: 'click', x: 1, y: 1 })),
      }),
    ).toMatchObject({ action: 'act' });
    expect(() =>
      CuaActionRequestSchema.parse({
        action: 'act',
        actions: Array.from({ length: 21 }, () => ({ action: 'click', x: 1, y: 1 })),
      }),
    ).toThrow();
  });

  it('dispatches credential-request approval to /api/resolveCredentialRequest with legacy resolution', async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      calls.push({
        url: String(input),
        body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
      });
      return new Response('null', { status: 200, headers: { 'content-type': 'application/json' } });
    };

    const client = new HostHttpClient({
      baseUrl: 'http://127.0.0.1:18080',
      token: 'tok-1',
      fetchImpl,
    });

    await client.resolveApproval({
      agentId: 'bot-1',
      entryId: 'entry-cred-1',
      requestId: 'cred-1',
      approvalType: 'credential-request',
      decision: 'deny',
    });
    await client.resolveApproval({
      agentId: 'bot-1',
      entryId: 'entry-cred-2',
      requestId: 'cred-2',
      approvalType: 'credential-request',
      decision: 'allow-once',
    });

    expect(calls[0]?.url).toBe('http://127.0.0.1:18080/api/resolveCredentialRequest');
    expect(calls[0]?.body).toEqual({
      agentId: 'bot-1',
      entryId: 'entry-cred-1',
      requestId: 'cred-1',
      decision: 'deny',
      resolution: 'denied',
    });
    expect(calls[1]?.url).toBe('http://127.0.0.1:18080/api/resolveCredentialRequest');
    expect(calls[1]?.body).toEqual({
      agentId: 'bot-1',
      entryId: 'entry-cred-2',
      requestId: 'cred-2',
      decision: 'allow-once',
      resolution: 'approved',
    });
  });
});
