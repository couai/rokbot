import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import {
  MAX_HTML_CARD_BYTES,
  buildOasisCardSnapshotHtml,
  canonicalizeRenderCardType,
  detectInteractiveHtml,
  extractDocumentHighlights,
} from '../src/kernel/card-renderer.js';
import { closeLocalOasisResources, isOasisAvailable } from '../src/kernel/oasis-browser.js';
import { createHostServer, type HostServer } from '../src/server/app.js';

const servers: HostServer[] = [];
const httpServers: http.Server[] = [];
const tmpDirs: string[] = [];

afterEach(async () => {
  delete process.env.ROKBOT_OASIS_URL;
  delete process.env.ROKBOT_OASIS_TOKEN;
  delete process.env.ROKBOT_OASIS_LOCAL;
  await Promise.allSettled(servers.splice(0).map((s) => s.stop()));
  await Promise.allSettled(httpServers.splice(0).map((srv) => new Promise<void>((r) => srv.close(() => r()))));
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

afterAll(async () => {
  await closeLocalOasisResources();
});

async function bootTestHost() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-richcards-'));
  tmpDirs.push(dataDir);
  const server = createHostServer({ dataDir, port: 0, forceDemoLlm: true });
  servers.push(server);
  const admin = server.auth.setupFirstRun({ username: 'admin', displayName: 'Admin', password: 'password123' });
  await server.start(false);
  return { server, userId: admin.id };
}

describe('Host universal rich cards, Oasis snapshot capture, and VMPrint document cards', () => {
  it('canonicalizes all new universal, HTML, and document card aliases', () => {
    expect(canonicalizeRenderCardType('summary-card')).toBe('summary');
    expect(canonicalizeRenderCardType('metrics')).toBe('summary');
    expect(canonicalizeRenderCardType('KPI')).toBe('summary');
    expect(canonicalizeRenderCardType('compare')).toBe('comparison');
    expect(canonicalizeRenderCardType('timeline')).toBe('steps');
    expect(canonicalizeRenderCardType('checklist')).toBe('steps');
    expect(canonicalizeRenderCardType('alert')).toBe('callout');
    expect(canonicalizeRenderCardType('note')).toBe('callout');
    expect(canonicalizeRenderCardType('blocks')).toBe('bento');
    expect(canonicalizeRenderCardType('html')).toBe('html-card');
    expect(canonicalizeRenderCardType('html_card')).toBe('html-card');
    expect(canonicalizeRenderCardType('pdf-card')).toBe('document-card');
    expect(canonicalizeRenderCardType('document')).toBe('document-card');
    expect(canonicalizeRenderCardType('stock')).toBe('finance-quote');
  });

  it('detects static vs interactive HTML and extracts document highlights', () => {
    expect(detectInteractiveHtml('<div class="card"><strong>42%</strong></div>')).toBe(false);
    expect(detectInteractiveHtml('<div><script>alert(1)</script></div>')).toBe(true);
    expect(detectInteractiveHtml('<button onclick="run()">Go</button>')).toBe(true);
    expect(detectInteractiveHtml('<canvas id="c"></canvas>')).toBe(true);
    expect(detectInteractiveHtml('<form><input type="text"></form>')).toBe(true);

    const wrapped = buildOasisCardSnapshotHtml('<div>Hi</div>', { theme: 'dark' });
    expect(wrapped).toContain('data-theme="dark"');
    expect(wrapped).toContain('data-rokbot-card-reset');

    const meta = extractDocumentHighlights([
      '# Quarterly Report',
      '',
      'This report summarizes **key latency improvements** across web and mobile.',
      '',
      '## Performance Summary',
      '- P95 dropped 45%',
      '- Memory stayed flat',
      '## Architecture',
      '### Shadow DOM Static Track',
      '## Next Steps',
      '## Ignored Fifth Heading',
    ].join('\n'));
    expect(meta.excerpt).toBe('This report summarizes key latency improvements across web and mobile.');
    expect(meta.highlights).toEqual([
      'Performance Summary',
      'Architecture',
      'Shadow DOM Static Track',
      'Next Steps',
    ]);
  });

  it('rejects oversized html-card payloads and handles Oasis snapshots + fallback gracefully', async () => {
    const fakePng = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64',
    );
    let failSnapshot = false;
    const oasisSrv = http.createServer(async (req, res) => {
      for await (const _ of req) {
        // drain
      }
      if (failSnapshot) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'boom' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, engine: 'oasis', pngBase64: fakePng.toString('base64'), byteLength: fakePng.length }));
    });
    httpServers.push(oasisSrv);
    await new Promise<void>((r) => oasisSrv.listen(0, '127.0.0.1', () => r()));
    const port = (oasisSrv.address() as { port: number }).port;

    const { server, userId } = await bootTestHost();

    // 1. Oversized rejection
    const tooBig = 'x'.repeat(MAX_HTML_CARD_BYTES + 64);
    const bigRes = await server.kernel.tools.execute('main', userId, 'render_card', {
      cardType: 'html-card',
      data: { html: `<div>${tooBig}</div>` },
    });
    expect(bigRes.isError).toBe(true);
    expect(String((bigRes.output as { error?: string }).error)).toMatch(/exceeds maximum size/i);

    // 2. With Oasis explicitly disabled -> graceful no-snapshot card
    delete process.env.ROKBOT_OASIS_URL;
    process.env.ROKBOT_OASIS_LOCAL = '0';
    expect(isOasisAvailable()).toBe(false);
    const noOasisRes = await server.kernel.tools.execute('main', userId, 'render_card', {
      cardType: 'html',
      title: 'Static Card',
      data: { html: '<div>Pure static</div>' },
    });
    expect(noOasisRes.isError).toBeFalsy();
    expect(noOasisRes.renderedCard?.cardType).toBe('html-card');
    expect(noOasisRes.renderedCard?.data.mode).toBe('static');
    expect(noOasisRes.renderedCard?.data.interactive).toBe(false);
    expect(noOasisRes.renderedCard?.data.previewImagePath).toBeUndefined();
    delete process.env.ROKBOT_OASIS_LOCAL;

    // 3. With Oasis available -> captures snapshot PNG to disk
    process.env.ROKBOT_OASIS_URL = `http://127.0.0.1:${port}`;
    const snapRes = await server.kernel.tools.execute('main', userId, 'render_card', {
      cardType: 'html-card',
      title: 'Interactive Chart',
      data: { html: '<canvas id="chart"></canvas><script>draw()</script>' },
    });
    expect(snapRes.isError).toBeFalsy();
    expect(snapRes.renderedCard?.data.mode).toBe('interactive');
    expect(snapRes.renderedCard?.data.interactive).toBe(true);
    expect(snapRes.renderedCard?.data.snapshotEngine).toBe('oasis');
    const snapPath = String(snapRes.renderedCard?.data.previewImagePath ?? '');
    expect(snapPath.length).toBeGreaterThan(0);
    expect(fs.existsSync(snapPath)).toBe(true);

    // 4. Oasis bridge returns 500 -> graceful fallback without failing render_card
    failSnapshot = true;
    const failRes = await server.kernel.tools.execute('main', userId, 'render_card', {
      cardType: 'html-card',
      data: { html: '<canvas></canvas>' },
    });
    expect(failRes.isError).toBeFalsy();
    expect(failRes.renderedCard?.data.previewImagePath).toBeUndefined();
  });

  it('emits document-card alongside fileAttachment on render_pdf and deduplicates transcript entries', async () => {
    const { server, userId } = await bootTestHost();
    const pdfRes = await server.kernel.tools.execute('main', userId, 'render_pdf', {
      title: 'Architecture Review',
      markdown: [
        '# Architecture Review',
        '',
        'Executive overview of our three-layer card renderer.',
        '',
        '## Universal Cards',
        '- Native 60fps rendering across Web, iOS, and Android',
        '## Shadow DOM HTML',
        '- Zero iframe overhead for static cards',
      ].join('\n'),
      fileName: 'arch-review.pdf',
    });
    expect(pdfRes.isError).toBeFalsy();
    expect(pdfRes.fileAttachment?.mimeType).toBe('application/pdf');
    expect(pdfRes.renderedCard?.cardType).toBe('document-card');
    expect(pdfRes.renderedCard?.data.engine).toBe('oasis');
    expect(pdfRes.renderedCard?.data.pageCount).toBeGreaterThanOrEqual(1);
    expect(pdfRes.renderedCard?.data.highlights).toEqual([
      'Universal Cards',
      'Shadow DOM HTML',
      'Native 60fps rendering across Web, iOS, and Android',
      'Zero iframe overhead for static cards',
    ]);

    // Publishing artifacts should append ONLY 1 render-card (document-card) and NOT a duplicate file- bubble
    const reqId = 'req-doc-dedupe-1';
    const beforeIds = new Set(server.db.getTranscriptTail('main', undefined, 100).entries.map((e) => e.id));
    await (server.kernel as unknown as {
      results: { publishToolArtifacts: (a: string, u: string, r: string, res: unknown) => Promise<void> };
    }).results.publishToolArtifacts('main', userId, reqId, pdfRes);
    const added = server.db.getTranscriptTail('main', undefined, 100).entries.filter((e) => !beforeIds.has(e.id));
    expect(added.filter((e) => e.kind === 'render-card')).toHaveLength(1);
    expect(added.filter((e) => e.kind === 'send-message' && (e as { message?: { type?: string } }).message?.type === 'file')).toHaveLength(0);
  });

  it('captures real PNG snapshots on interactive html-card using built-in default Oasis (no ROKBOT_OASIS_URL)', async () => {
    delete process.env.ROKBOT_OASIS_URL;
    delete process.env.ROKBOT_OASIS_LOCAL;
    expect(isOasisAvailable()).toBe(true);

    const { server, userId } = await bootTestHost();
    const res = await server.kernel.tools.execute('main', userId, 'render_card', {
      cardType: 'html-card',
      title: 'Built-in Oasis Snapshot',
      data: {
        html: '<div style="padding:16px;background:#1d4ed8;color:#fff;font-family:sans-serif"><h3>实时快照</h3><button onclick="this.textContent=\'OK\'">Click</button></div>',
      },
    });
    expect(res.isError).toBeFalsy();
    expect(res.renderedCard?.data.interactive).toBe(true);
    expect(res.renderedCard?.data.snapshotEngine).toBe('oasis');
    const snapPath = String(res.renderedCard?.data.previewImagePath ?? '');
    expect(snapPath.length).toBeGreaterThan(0);
    expect(fs.existsSync(snapPath)).toBe(true);
    const pngHeader = fs.readFileSync(snapPath).subarray(0, 8).toString('hex');
    expect(pngHeader).toBe('89504e470d0a1a0a');
  }, 20_000);
});
