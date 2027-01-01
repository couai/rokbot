import { describe, expect, it } from 'vitest';
import {
  CreateCanvasRequestSchema,
  CuaActionRequestSchema,
  UploadAttachmentChunkRequestSchema,
  VoiceTranscriptionRequestSchema,
} from '../src/index.js';

describe('Wave 60 schema max bounds', () => {
  it('bounds CuaActionRequestSchema type.text to 10_000 chars and wait.durationMs to 30_000ms', () => {
    expect(
      CuaActionRequestSchema.parse({ action: 'type', text: 'a'.repeat(10_000) }),
    ).toMatchObject({ action: 'type' });
    expect(() =>
      CuaActionRequestSchema.parse({ action: 'type', text: 'a'.repeat(10_001) }),
    ).toThrow();

    expect(
      CuaActionRequestSchema.parse({ action: 'wait', durationMs: 30_000 }),
    ).toMatchObject({ action: 'wait', durationMs: 30_000 });
    expect(() =>
      CuaActionRequestSchema.parse({ action: 'wait', durationMs: 30_001 }),
    ).toThrow();
  });

  it('bounds CreateCanvasRequestSchema html to 4 MiB chars', () => {
    const maxHtmlLen = 4 * 1024 * 1024;
    expect(
      CreateCanvasRequestSchema.parse({
        agentId: 'agent-1',
        title: 'Demo',
        html: 'x'.repeat(maxHtmlLen),
      }),
    ).toMatchObject({ agentId: 'agent-1', title: 'Demo' });

    expect(() =>
      CreateCanvasRequestSchema.parse({
        agentId: 'agent-1',
        title: 'Demo',
        html: 'x'.repeat(maxHtmlLen + 1),
      }),
    ).toThrow();
  });

  it('bounds VoiceTranscriptionRequestSchema audioBase64 to 26 MiB chars', () => {
    const maxAudioLen = 26 * 1024 * 1024;
    expect(
      VoiceTranscriptionRequestSchema.parse({
        audioBase64: 'A'.repeat(maxAudioLen),
        mimeType: 'audio/wav',
      }),
    ).toMatchObject({ mimeType: 'audio/wav' });

    expect(() =>
      VoiceTranscriptionRequestSchema.parse({
        audioBase64: 'A'.repeat(maxAudioLen + 1),
        mimeType: 'audio/wav',
      }),
    ).toThrow();
  });

  it('bounds UploadAttachmentChunkRequestSchema bytesBase64 to 40 MiB chars', () => {
    const maxChunkB64Len = 40 * 1024 * 1024;
    expect(
      UploadAttachmentChunkRequestSchema.parse({
        agentId: 'agent-1',
        uploadId: 'up-1',
        filename: 'video.mp4',
        offset: 0,
        totalSize: 1024,
        bytesBase64: 'B'.repeat(maxChunkB64Len),
      }),
    ).toMatchObject({ uploadId: 'up-1', filename: 'video.mp4' });

    expect(() =>
      UploadAttachmentChunkRequestSchema.parse({
        agentId: 'agent-1',
        uploadId: 'up-1',
        filename: 'video.mp4',
        offset: 0,
        totalSize: 1024,
        bytesBase64: 'B'.repeat(maxChunkB64Len + 1),
      }),
    ).toThrow();
  });
});
