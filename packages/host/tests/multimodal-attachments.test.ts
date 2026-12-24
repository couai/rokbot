import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { HostHttpClient } from '@rokbot/protocol';
import { AgentKernel } from '../src/kernel/kernel.js';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { uuid } from '../src/util/ids.js';

const PNG_1X1_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

describe('Multimodal Attachment LLM Forwarding (Images, Text Excerpts, Media Manifests, Coalescing & Token Budget)', () => {
  const cleanups: (() => Promise<void>)[] = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  async function setupHostWithMockLlm() {
    const capturedOpenAi: Record<string, unknown>[] = [];
    const capturedResponses: Record<string, unknown>[] = [];
    const capturedAnthropic: Record<string, unknown>[] = [];
    let omitUsage = false;

    const llmServer = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      const raw = Buffer.concat(chunks).toString('utf8');
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};

      if (req.url === '/openai/chat/completions') {
        capturedOpenAi.push(body);
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'Saw multimodal attachments.' } }] })}\n\n`);
        res.write(
          `data: ${JSON.stringify({
            choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
            ...(omitUsage ? {} : { usage: { prompt_tokens: 1200, completion_tokens: 10 } }),
          })}\n\n`,
        );
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }

      if (req.url === '/responses/responses') {
        capturedResponses.push(body);
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write('event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"Responses saw image."}\n\n');
        res.write('event: response.completed\ndata: {"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":1050,"output_tokens":5}}}\n\n');
        res.end();
        return;
      }

      if (req.url === '/anthropic/messages') {
        capturedAnthropic.push(body);
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write('event: message_start\ndata: {"type":"message_start","message":{"id":"msg_mm","usage":{"input_tokens":1080,"output_tokens":1}}}\n\n');
        res.write('event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n');
        res.write('event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Anthropic saw image."}}\n\n');
        res.write('event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n');
        res.write('event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":6}}\n\n');
        res.write('event: message_stop\ndata: {"type":"message_stop"}\n\n');
        res.end();
        return;
      }

      res.writeHead(404).end();
    });

    await new Promise<void>((r) => llmServer.listen(0, '127.0.0.1', r));
    const llmPort = (llmServer.address() as { port: number }).port;
    cleanups.push(() => new Promise<void>((r) => llmServer.close(() => r())));

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-mm-'));
    const host: HostServer = createHostServer({ dataDir: tmpDir, port: 0, forceDemoLlm: false });
    host.auth.setupFirstRun({ username: 'admin', password: 'password123' });
    await host.start(false);
    const paired = host.auth.pair(
      { deviceName: 'MM-Tester', platform: 'desktop', clientDeviceId: 'mm-dev-1', password: 'password123' },
      host.url,
    );
    const client = new HostHttpClient({ baseUrl: host.url, token: paired.token });

    cleanups.push(async () => {
      await host.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const configureRoute = (format: 'openai' | 'openai-responses' | 'anthropic') => {
      const baseUrls = {
        openai: `http://127.0.0.1:${llmPort}/openai`,
        'openai-responses': `http://127.0.0.1:${llmPort}/responses`,
        anthropic: `http://127.0.0.1:${llmPort}/anthropic`,
      };
      host.router.updateConfig(
        {
          version: 1,
          providers: [
            { id: 'prov-mm', name: 'MockMM', apiFormat: format, baseUrl: baseUrls[format], apiKey: 'sk-mm-test' },
          ],
          profiles: [{ id: 'prof-mm', name: 'MMProfile', providerId: 'prov-mm', model: 'mm-model-1' }],
          defaultRoute: { profileId: 'prof-mm', effort: 'default', fallbacks: [] },
          botRoutes: {},
          scenarioRoutes: {},
        },
        false,
      );
    };

    configureRoute('openai');

    return {
      host,
      client,
      adminUserId: paired.user.id,
      capturedOpenAi,
      capturedResponses,
      capturedAnthropic,
      configureRoute,
      setOmitUsage: (v: boolean) => {
        omitUsage = v;
      },
    };
  }

  it('forwards image base64 parts, bounded text/code excerpts, and video/audio/pdf metadata manifests to OpenAI Chat and counts image tokens', async () => {
    const { host, client, capturedOpenAi, setOmitUsage } = await setupHostWithMockLlm();

    const upImg = await client.uploadAttachment({
      agentId: 'main',
      filename: 'sample.png',
      bytesBase64: PNG_1X1_BASE64,
    });
    const upCode = await client.uploadAttachment({
      agentId: 'main',
      filename: 'hello.ts',
      bytesBase64: Buffer.from('export const greet = (name: string) => `Hi ${name}`;\n', 'utf8').toString('base64'),
    });
    const oversizedLog = 'A'.repeat(40_000);
    const upBigLog = await client.uploadAttachment({
      agentId: 'main',
      filename: 'big.log',
      bytesBase64: Buffer.from(oversizedLog, 'utf8').toString('base64'),
    });
    const upVideo = await client.uploadAttachment({
      agentId: 'main',
      filename: 'clip.mp4',
      bytesBase64: Buffer.from('mock-mp4-bytes', 'utf8').toString('base64'),
    });
    const upAudio = await client.uploadAttachment({
      agentId: 'main',
      filename: 'voice.mp3',
      bytesBase64: Buffer.from('mock-mp3-bytes', 'utf8').toString('base64'),
    });
    const upPdf = await client.uploadAttachment({
      agentId: 'main',
      filename: 'spec.pdf',
      bytesBase64: Buffer.from('%PDF-1.4 mock', 'utf8').toString('base64'),
    });

    setOmitUsage(true);

    await client.sendPrompt({
      agentId: 'main',
      clientNonce: uuid(),
      prompt: 'Inspect all of these attachments please.',
      attachmentPaths: [upImg.path, upCode.path, upBigLog.path, upVideo.path, upAudio.path, upPdf.path],
      attachmentNames: ['sample.png', 'hello.ts', 'big.log', 'clip.mp4', 'voice.mp3', 'spec.pdf'],
    });
    await host.kernel.drainAgent('main');

    expect(capturedOpenAi.length).toBe(1);
    const reqMessages = capturedOpenAi[0]!.messages as { role: string; content: unknown }[];
    const userMsg = reqMessages.find((m) => m.role === 'user')!;
    expect(Array.isArray(userMsg.content)).toBe(true);

    const parts = userMsg.content as { type: string; text?: string; image_url?: { url: string } }[];
    const textPart = parts.find((p) => p.type === 'text')!;
    const imageParts = parts.filter((p) => p.type === 'image_url');

    expect(imageParts).toHaveLength(1);
    expect(imageParts[0]!.image_url!.url).toBe(`data:image/png;base64,${PNG_1X1_BASE64}`);

    const txt = textPart.text!;
    expect(txt).toContain('Inspect all of these attachments please.');
    expect(txt).toContain(`[Attached image: "sample.png" (image/png, path: "${upImg.path}")]`);
    expect(txt).toContain(`[Attached file: "hello.ts" (text/plain, `);
    expect(txt).toContain('export const greet = (name: string) => `Hi ${name}`;');
    expect(txt).toContain(`[Attached file: "big.log" (text/plain, 40000 bytes, path: "${upBigLog.path}")]`);
    expect(txt).toContain('[truncated at 32 KiB]');
    expect(txt.length).toBeLessThan(40_000);
    expect(txt).toContain(
      `[Attached media/file: name="clip.mp4", mime="video/mp4", sizeBytes=14, workspacePath="${upVideo.path}", streamUrl="/local/attachments/stream?agentId=main&path=${encodeURIComponent(upVideo.path)}"]`,
    );
    expect(txt).toContain(
      `[Attached media/file: name="voice.mp3", mime="audio/mpeg", sizeBytes=14, workspacePath="${upAudio.path}", streamUrl="/local/attachments/stream?agentId=main&path=${encodeURIComponent(upAudio.path)}"]`,
    );
    expect(txt).toContain(
      `[Attached media/file: name="spec.pdf", mime="application/pdf", sizeBytes=13, workspacePath="${upPdf.path}", streamUrl="/local/attachments/stream?agentId=main&path=${encodeURIComponent(upPdf.path)}"]`,
    );

    // Fallback token budget must include ~1000 tokens for the attached image when provider omits usage
    const tail = host.db.getTranscriptTail('main').entries;
    const ended = [...tail].reverse().find((e) => e.kind === 'turn-ended') as { usage?: { input: number } };
    expect(ended.usage!.input).toBeGreaterThanOrEqual(1000);
  });

  it('serializes image blocks cleanly to Anthropic Messages and OpenAI Responses providers', async () => {
    const { host, client, capturedAnthropic, capturedResponses, configureRoute } = await setupHostWithMockLlm();
    const upImg = await client.uploadAttachment({
      agentId: 'main',
      filename: 'photo.png',
      bytesBase64: PNG_1X1_BASE64,
    });

    // 1. Anthropic Messages
    configureRoute('anthropic');
    await client.sendPrompt({
      agentId: 'main',
      clientNonce: uuid(),
      prompt: 'Describe this Anthropic image',
      attachmentPaths: [upImg.path],
      attachmentNames: ['photo.png'],
    });
    await host.kernel.drainAgent('main');

    expect(capturedAnthropic.length).toBe(1);
    const antMsgs = capturedAnthropic[0]!.messages as { role: string; content: unknown }[];
    const antUser = antMsgs.find((m) => m.role === 'user')!;
    const antBlocks = antUser.content as Record<string, unknown>[];
    expect(antBlocks).toEqual(
      expect.arrayContaining([
        {
          type: 'image',
          source: { type: 'base64', media_type: 'image/png', data: PNG_1X1_BASE64 },
        },
        expect.objectContaining({
          type: 'text',
          text: expect.stringContaining('Describe this Anthropic image'),
        }),
      ]),
    );

    // 2. OpenAI Responses
    configureRoute('openai-responses');
    await client.sendPrompt({
      agentId: 'main',
      clientNonce: uuid(),
      prompt: 'Describe this Responses image',
      attachmentPaths: [upImg.path],
      attachmentNames: ['photo.png'],
    });
    await host.kernel.drainAgent('main');

    expect(capturedResponses.length).toBe(1);
    const respInput = capturedResponses[0]!.input as { role: string; content: unknown }[];
    const lastUser = [...respInput].reverse().find((m) => m.role === 'user')!;
    const respParts = lastUser.content as Record<string, unknown>[];
    expect(respParts).toEqual(
      expect.arrayContaining([
        { type: 'input_image', image_url: `data:image/png;base64,${PNG_1X1_BASE64}` },
        expect.objectContaining({
          type: 'input_text',
          text: expect.stringContaining('Describe this Responses image'),
        }),
      ]),
    );
  });

  it('synthesizes a user turn for attachment-only prompts, coalesces legacy batchless entries & inline message.attachments, and enforces image count/size caps', async () => {
    const { host, client, adminUserId, capturedOpenAi } = await setupHostWithMockLlm();

    // 1. Empty prompt with image attachment (sendPrompt appends only user-attachment, no message entry)
    const upImg = await client.uploadAttachment({
      agentId: 'main',
      filename: 'only-img.png',
      bytesBase64: PNG_1X1_BASE64,
    });
    await client.sendPrompt({
      agentId: 'main',
      clientNonce: uuid(),
      prompt: '',
      attachmentPaths: [upImg.path],
      attachmentNames: ['only-img.png'],
    });
    await host.kernel.drainAgent('main');

    expect(capturedOpenAi.length).toBe(1);
    const firstMsgs = capturedOpenAi[0]!.messages as { role: string; content: unknown }[];
    const synthesizedUser = firstMsgs.find((m) => m.role === 'user')!;
    expect(Array.isArray(synthesizedUser.content)).toBe(true);
    const synthParts = synthesizedUser.content as { type: string; text?: string; image_url?: { url: string } }[];
    expect(synthParts.some((p) => p.type === 'image_url' && p.image_url?.url.includes(PNG_1X1_BASE64))).toBe(true);
    expect(synthParts.find((p) => p.type === 'text')!.text).toContain('[Attached image: "only-img.png"');

    // 2. Legacy batchless user-attachment preceding a user message + inline entry.attachments + >8 image cap
    const extraPaths: string[] = [];
    for (let i = 0; i < 10; i++) {
      const res = await client.uploadAttachment({
        agentId: 'main',
        filename: `img-${i}.png`,
        bytesBase64: PNG_1X1_BASE64,
      });
      extraPaths.push(res.path);
    }
    const inlineTxt = await client.uploadAttachment({
      agentId: 'main',
      filename: 'inline.json',
      bytesBase64: Buffer.from('{"ok":true}', 'utf8').toString('base64'),
    });

    host.db.appendTranscriptEntry('main', {
      kind: 'user-attachment',
      id: `att-legacy-${uuid().slice(0, 8)}`,
      file_path: extraPaths[0]!,
      file_name: 'img-0.png',
      timestampMs: Date.now(),
    });
    host.db.appendTranscriptEntry('main', {
      kind: 'message',
      id: `msg-inline-${uuid().slice(0, 8)}`,
      role: 'user',
      content: 'Check batchless + inline attachments',
      attachments: [{ path: inlineTxt.path, fileName: 'inline.json' }],
      attachmentPaths: extraPaths.slice(1),
      attachmentNames: extraPaths.slice(1).map((_, idx) => `img-${idx + 1}.png`),
      timestampMs: Date.now() + 1,
    });

    host.kernel.runFollowUpTurn('main', adminUserId, 'Check batchless + inline attachments');
    await host.kernel.drainAgent('main');

    expect(capturedOpenAi.length).toBe(2);
    const secondMsgs = capturedOpenAi[1]!.messages as { role: string; content: unknown }[];
    const lastUser = [...secondMsgs].reverse().find((m) => m.role === 'user')!;
    const lastParts = lastUser.content as { type: string; text?: string; image_url?: { url: string } }[];
    const sentImages = lastParts.filter((p) => p.type === 'image_url');
    const sentText = lastParts.find((p) => p.type === 'text')!.text!;
    // Max 8 images per turn; 9th & 10th fall back to metadata manifest
    expect(sentImages).toHaveLength(8);
    expect(sentText).toContain('{"ok":true}');
    expect(sentText).toContain('[Attached media/file: name="img-8.png"');
    expect(sentText).toContain('[Attached media/file: name="img-9.png"');

    // 3. >20 MiB image falls back to metadata manifest instead of inlining base64
    let readImageCalled = false;
    const hugeImgKernel = new AgentKernel(host.db, host.bus, host.router, host.boxManager, undefined, undefined, {
      readImageDataUrl: () => {
        readImageCalled = true;
        return { dataUrl: `data:image/png;base64,${PNG_1X1_BASE64}` };
      },
      readText: () => ({ text: '', truncated: false }),
      resolveAttachmentFile: (_agentId, p) => ({
        absPath: p,
        size: 21 * 1024 * 1024,
        contentType: 'image/png',
        name: 'huge.png',
      }),
    });
    host.db.appendTranscriptEntry('main', {
      kind: 'user-attachment',
      id: `att-huge-${uuid().slice(0, 8)}`,
      file_path: '/tmp/huge.png',
      file_name: 'huge.png',
      timestampMs: Date.now() + 10,
    });
    hugeImgKernel.runFollowUpTurn('main', adminUserId, '');
    await hugeImgKernel.drainAgent('main');
    expect(readImageCalled).toBe(false);
    expect(capturedOpenAi.length).toBe(3);
    const hugeMsgs = capturedOpenAi[2]!.messages as { role: string; content: unknown }[];
    const hugeUser = [...hugeMsgs].reverse().find((m) => m.role === 'user')!;
    expect(typeof hugeUser.content).toBe('string');
    expect(String(hugeUser.content)).toContain('name="huge.png"');
    expect(String(hugeUser.content)).toContain(`sizeBytes=${21 * 1024 * 1024}`);

    // 4. Backward-compatible AgentKernel constructor without AttachmentReader does not throw
    const legacyKernel = new AgentKernel(host.db, host.bus, host.router, host.boxManager);
    expect(legacyKernel).toBeTruthy();
    legacyKernel.runFollowUpTurn('main', adminUserId, 'legacy kernel check');
    await legacyKernel.drainAgent('main');
    expect(capturedOpenAi.length).toBe(4);
  });
});
