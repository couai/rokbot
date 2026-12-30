import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { execWebMediaCommsTool } from '../src/kernel/tools/exec-web-media-comms.js';

describe('publishToolArtifacts attachment captions', () => {
  let tmpDir: string;
  let server: HostServer;
  let adminUserId: string;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-media-caption-'));
    server = createHostServer({ dataDir: tmpDir, port: 0, forceDemoLlm: true });
    adminUserId = server.auth.setupFirstRun({ username: 'admin', password: 'password123' }).id;
    await server.start(false);
  });

  afterEach(async () => {
    await server.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const publish = (reqId: string, execRes: Record<string, unknown>) =>
    (
      server.kernel as unknown as {
        publishToolArtifacts: (a: string, u: string, r: string, res: Record<string, unknown>) => Promise<void>;
      }
    ).publishToolArtifacts('main', adminUserId, reqId, execRes);

  it('keeps captioned imageAttachment as one image send-message with attachment.caption', async () => {
    await publish('req-img-cap', {
      output: { ok: true },
      imageAttachment: {
        path: '/tmp/sample.png',
        fileName: 'sample.png',
        mimeType: 'image/png',
        width: 100,
        height: 100,
        sizeBytes: 123,
        caption: 'Look at this chart',
      },
    });

    const entries = server.db
      .getTranscriptTail('main', undefined, 20)
      .entries.filter((e) => e.kind === 'send-message' && (e as { requestId?: string }).requestId === 'req-img-cap') as Array<{
      id: string;
      message: { type: string; content: string; attachments?: Array<{ kind: string; caption?: string }> };
    }>;

    expect(entries).toHaveLength(1);
    expect(entries[0]!.id.startsWith('img-')).toBe(true);
    expect(entries[0]!.message.type).toBe('image');
    expect(entries[0]!.message.content).toBe('Look at this chart');
    expect(entries[0]!.message.attachments?.[0]?.kind).toBe('image');
    expect(entries[0]!.message.attachments?.[0]?.caption).toBe('Look at this chart');
  });

  it('keeps captioned videoAttachment as one video send-message with attachment.caption', async () => {
    await publish('req-vid-cap', {
      output: { ok: true },
      videoAttachment: {
        path: '/tmp/sample.mp4',
        fileName: 'sample.mp4',
        mimeType: 'video/mp4',
        sizeBytes: 456,
        caption: 'Watch this demo',
      },
    });

    const entries = server.db
      .getTranscriptTail('main', undefined, 20)
      .entries.filter((e) => e.kind === 'send-message' && (e as { requestId?: string }).requestId === 'req-vid-cap') as Array<{
      id: string;
      message: { type: string; content: string; attachments?: Array<{ kind: string; caption?: string }> };
    }>;

    expect(entries).toHaveLength(1);
    expect(entries[0]!.id.startsWith('vid-')).toBe(true);
    expect(entries[0]!.message.type).toBe('video');
    expect(entries[0]!.message.content).toBe('Watch this demo');
    expect(entries[0]!.message.attachments?.[0]?.kind).toBe('video');
    expect(entries[0]!.message.attachments?.[0]?.caption).toBe('Watch this demo');
  });

  it('omits attachment.caption and uses empty content when caption is absent or whitespace-only', async () => {
    await publish('req-img-bare', {
      output: { ok: true },
      imageAttachment: {
        path: '/tmp/bare.png',
        fileName: 'bare.png',
        mimeType: 'image/png',
        width: 100,
        height: 100,
        sizeBytes: 123,
        caption: '   ',
      },
    });
    await publish('req-vid-bare', {
      output: { ok: true },
      videoAttachment: {
        path: '/tmp/bare.mp4',
        fileName: 'bare.mp4',
        mimeType: 'video/mp4',
        sizeBytes: 456,
      },
    });

    const entries = server.db.getTranscriptTail('main', undefined, 20).entries.filter((e) => {
      const rid = (e as { requestId?: string }).requestId;
      return rid === 'req-img-bare' || rid === 'req-vid-bare';
    }) as Array<{ message: { content: string; attachments?: Array<{ caption?: string }> } }>;

    expect(entries).toHaveLength(2);
    expect(entries.every((e) => e.message.content === '')).toBe(true);
    expect(entries.every((e) => e.message.attachments?.[0]?.caption === undefined)).toBe(true);
  });

  it('GenerateImage leaves caption undefined when args.caption is omitted', async () => {
    let savedCaption: string | undefined = 'SENTINEL';
    const res = await execWebMediaCommsTool(
      {
        db: server.db,
        getHooks: () => ({ isDemoLlmMode: () => true }),
        saveImageAttachment: async (
          _agentId: string,
          _userId: string,
          fileName: string,
          buf: Buffer,
          mimeType = 'image/png',
          width = 0,
          height = 0,
          caption?: string,
        ) => {
          savedCaption = caption;
          return {
            path: `/tmp/${fileName}`,
            fileName,
            mimeType,
            width,
            height,
            sizeBytes: buf.length,
            ...(caption ? { caption } : {}),
          };
        },
      } as never,
      'main',
      adminUserId,
      'main',
      'GenerateImage',
      { prompt: 'A long English prompt that should not become a caption automatically' },
    );

    expect(res?.isError).not.toBe(true);
    expect(savedCaption).toBeUndefined();
    expect(res?.imageAttachment?.caption).toBeUndefined();
  });
});
