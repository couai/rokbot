import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  OASIS_MAX_HTML_BYTES,
  OASIS_MAX_PDF_BYTES,
  OASIS_MAX_PNG_BYTES,
  OASIS_MAX_RESPONSE_BYTES,
  runOasisAction,
} from '../src/kernel/oasis-browser.js';
import {
  BOX_MUTATING_TOOLS,
  BOX_READ_ONLY_TOOLS,
  isBoxPolicyKernelTool,
} from '../src/kernel/tools/policy.js';
import { buildActionSignature } from '../src/kernel/tools/types.js';
import { createHostServer, type HostServer } from '../src/server/app.js';

describe('Tools, Policy, Approval & Oasis Hardening (w15)', () => {
  let tmpDir: string;
  let server: HostServer;
  let adminUserId: string;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w15-'));
    server = createHostServer({ dataDir: tmpDir, port: 0, forceDemoLlm: true, boxMode: 'host' });
    const admin = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
    adminUserId = admin.id;
    await server.start(false);
  });

  afterEach(async () => {
    delete process.env.ROKBOT_OASIS_URL;
    delete process.env.ROKBOT_OASIS_TOKEN;
    await server.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('1. prevents box_gui_action batch actions[] from bypassing approval or reusing single screen grants', () => {
    server.db.setHostSettings(adminUserId, 'admin', { localToolPermission: 'ask' });

    // Single read-only GUI actions stay read-only
    expect(server.kernel.tools.isReadOnlyTool('main', 'box_gui_action', { action: 'screen' })).toBe(true);
    expect(server.kernel.tools.checkAutoReview('main', adminUserId, 'box_gui_action', { action: 'screen' }).required).toBe(false);
    expect(server.kernel.tools.checkAutoReview('main', adminUserId, 'box_gui_action', { action: 'windows' }).required).toBe(false);

    // Batch actions[] disguised with action: 'screen' must NOT be read-only
    const disguisedBatch = {
      action: 'screen',
      actions: [{ action: 'click', x: 100, y: 200 }],
    };
    expect(server.kernel.tools.isReadOnlyTool('main', 'box_gui_action', disguisedBatch)).toBe(false);
    const batchCheck = server.kernel.tools.checkAutoReview('main', adminUserId, 'box_gui_action', disguisedBatch);
    expect(batchCheck.required).toBe(true);
    expect(batchCheck.blocked).not.toBe(true);
    expect(batchCheck.actionSignature).toMatch(/^box_gui_action:batch:[0-9a-f]{16}$/);
    expect(batchCheck.actionSignature).not.toBe('box_gui_action:screen');

    // Even a batch containing only screen actions requires batch handling & gets a distinct batch signature
    const screenOnlyBatch = { action: 'screen', actions: [{ action: 'screen' }] };
    const screenBatchCheck = server.kernel.tools.checkAutoReview('main', adminUserId, 'box_gui_action', screenOnlyBatch);
    expect(screenBatchCheck.required).toBe(true);
    expect(screenBatchCheck.actionSignature).toMatch(/^box_gui_action:batch:[0-9a-f]{16}$/);
    expect(screenBatchCheck.actionSignature).not.toBe(batchCheck.actionSignature);

    // Always-allow on single `screen` or on `[screen]` batch must NEVER allow `[click]` batch
    server.kernel.tools.recordAlwaysAllow('main', 'apr-gui-single', 'local-tool-permission', 'box_gui_action:screen');
    server.kernel.tools.recordAlwaysAllow('main', 'apr-gui-ro-batch', 'local-tool-permission', screenBatchCheck.actionSignature);
    expect(server.kernel.tools.checkAutoReview('main', adminUserId, 'box_gui_action', disguisedBatch).required).toBe(true);

    // Under localToolPermission='never', batch actions[] disguised as 'screen' is blocked
    server.db.setHostSettings(adminUserId, 'admin', { localToolPermission: 'never' });
    expect(server.kernel.tools.checkAutoReview('main', adminUserId, 'box_gui_action', disguisedBatch).blocked).toBe(true);
  });

  it('2. prevents shell-chaining/subshell/redirection bypass of 24h always-allowed grants and normalizes file paths', () => {
    server.db.setHostSettings(adminUserId, 'admin', { localToolPermission: 'ask' });

    // Simple commands keep per-binary signature (even with harmless quoted punctuation)
    expect(buildActionSignature('box_exec', { command: 'ls -la' })).toBe('box_exec:ls');
    expect(buildActionSignature('box_exec', { command: 'echo "hello; world | ok"' })).toBe('box_exec:echo');
    expect(buildActionSignature('await_shell', { command: 'ls -la' })).toBe('await_shell:ls');

    // Grant 24h always-allow for simple `ls`
    server.kernel.tools.recordAlwaysAllow('main', 'apr-ls', 'local-tool-permission', 'box_exec:ls');
    server.kernel.tools.recordAlwaysAllow('main', 'apr-await-ls', 'local-tool-permission', 'await_shell:ls');
    expect(server.kernel.tools.checkAutoReview('main', adminUserId, 'box_exec', { command: 'ls /tmp' }).required).toBe(false);

    // Compound / chained / subshell / redirected / multiline variants must NOT match box_exec:ls
    const bypassPayloads = [
      'ls && rm -rf /',
      'ls || rm -rf /',
      'ls; rm -rf /',
      'ls | sh',
      'ls & rm -rf /',
      'ls `id`',
      'ls $(id)',
      'ls "$(id)"',
      'ls "`id`"',
      'ls > /tmp/pwned',
      'ls < /etc/passwd',
      'ls\nrm -rf /',
      'ls\rrm -rf /',
      '(ls)',
    ];
    for (const cmd of bypassPayloads) {
      const sig = buildActionSignature('box_exec', { command: cmd });
      expect(sig, `expected compound signature for ${JSON.stringify(cmd)}`).toMatch(/^box_exec:compound:[0-9a-f]{16}$/);
      expect(server.kernel.tools.checkAutoReview('main', adminUserId, 'box_exec', { command: cmd }).required, cmd).toBe(true);

      const awaitSig = buildActionSignature('await_shell', { command: cmd });
      expect(awaitSig).toMatch(/^await_shell:compound:[0-9a-f]{16}$/);
      expect(server.kernel.tools.checkAutoReview('main', adminUserId, 'await_shell', { command: cmd }).required, cmd).toBe(true);
    }

    // Granting always-allow for one compound command does not cover a different compound command
    const benignCompoundSig = buildActionSignature('box_exec', { command: 'ls && echo ok' });
    server.kernel.tools.recordAlwaysAllow('main', 'apr-compound-ok', 'local-tool-permission', benignCompoundSig);
    expect(server.kernel.tools.checkAutoReview('main', adminUserId, 'box_exec', { command: 'ls && echo ok' }).required).toBe(false);
    expect(server.kernel.tools.checkAutoReview('main', adminUserId, 'box_exec', { command: 'ls && rm -rf /' }).required).toBe(true);

    // Path normalization for box_write_file / box_edit_file prevents traversal & backslash bypass
    expect(buildActionSignature('box_write_file', { path: '/workspace/src/app.ts' })).toBe('box_write_file:/workspace/src');
    expect(buildActionSignature('box_write_file', { path: '/workspace/src/../etc/passwd' })).toBe('box_write_file:/workspace/etc');
    expect(buildActionSignature('box_edit_file', { path: '/workspace/src\\..\\..\\etc\\shadow' })).toBe('box_edit_file:/etc');
    expect(buildActionSignature('box_edit_file', { path: 'C:\\workspace\\src\\..\\secret\\k.txt' })).toBe('box_edit_file:C:/workspace/secret');

    server.kernel.tools.recordAlwaysAllow('main', 'apr-write-src', 'local-tool-permission', 'box_write_file:/workspace/src');
    expect(
      server.kernel.tools.checkAutoReview('main', adminUserId, 'box_write_file', { path: '/workspace/src/new.ts', content: 'ok' }).required,
    ).toBe(false);
    expect(
      server.kernel.tools.checkAutoReview('main', adminUserId, 'box_write_file', { path: '/workspace/src\\..\\secret.txt', content: 'x' }).required,
    ).toBe(true);
  });

  it('3. gates RollbackTurnFiles via BOX_MUTATING_TOOLS and box policy while keeping read-only ListTurnFileChanges discoverable', () => {
    expect(BOX_MUTATING_TOOLS.has('RollbackTurnFiles')).toBe(true);
    expect(isBoxPolicyKernelTool('RollbackTurnFiles')).toBe(true);
    expect(isBoxPolicyKernelTool('ListTurnFileChanges')).toBe(false);

    // ask -> RollbackTurnFiles requires approval, ListTurnFileChanges is allowed
    server.db.setHostSettings(adminUserId, 'admin', { localToolPermission: 'ask' });
    const rbAsk = server.kernel.tools.checkAutoReview('main', adminUserId, 'RollbackTurnFiles', { requestIds: ['req-1'] });
    expect(rbAsk.required).toBe(true);
    expect(rbAsk.blocked).not.toBe(true);

    const listAsk = server.kernel.tools.checkAutoReview('main', adminUserId, 'ListTurnFileChanges', {});
    expect(listAsk.required).toBe(false);
    expect(listAsk.blocked).not.toBe(true);

    // never -> RollbackTurnFiles blocked
    server.db.setHostSettings(adminUserId, 'admin', { localToolPermission: 'never' });
    expect(server.kernel.tools.checkAutoReview('main', adminUserId, 'RollbackTurnFiles', { requestIds: ['req-1'] }).blocked).toBe(true);

    // connector box: deny -> RollbackTurnFiles blocked in checkAutoReview and omitted from getToolsForAgent
    server.db.setHostSettings(adminUserId, 'admin', { localToolPermission: 'always' });
    server.connectors.setBotToolPermissions('main', { connectors: { box: 'deny' } });
    expect(server.kernel.tools.checkAutoReview('main', adminUserId, 'RollbackTurnFiles', { requestIds: ['req-1'] }).blocked).toBe(true);
    const listedTools = server.kernel.tools.getToolsForAgent('main').map((t) => t.name);
    expect(listedTools).not.toContain('RollbackTurnFiles');
  });

  it('4. enforces Oasis bridge abort propagation, bounded timeout, readBoundedResponseText cap, and html/pdf/png payload caps', async () => {
    process.env.ROKBOT_OASIS_URL = 'http://127.0.0.1:49999';
    expect(OASIS_MAX_RESPONSE_BYTES).toBe(32 * 1024 * 1024);

    // 4a. Caller AbortSignal is forwarded and aborts in-flight fetch & tool execution
    let observedFetchSignal: AbortSignal | undefined;
    const ac = new AbortController();
    server.kernel.tools.setHooks({
      fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
        observedFetchSignal = init?.signal ?? undefined;
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => reject(init.signal?.reason ?? new DOMException('Aborted', 'AbortError')),
            { once: true },
          );
        });
      }) as typeof fetch,
    });
    const abortTimer = setTimeout(() => ac.abort(new Error('caller aborted')), 25);
    await expect(
      server.kernel.tools.execute(
        'main',
        adminUserId,
        'oasis_browse',
        { url: 'https://example.com' },
        { signal: ac.signal },
      ),
    ).rejects.toThrow(/caller aborted/);
    clearTimeout(abortTimer);
    expect(observedFetchSignal).toBeDefined();
    expect(observedFetchSignal?.aborted).toBe(true);

    // 4b. Bounded timeout aborts hanging stream even if mock fetch ignores init.signal
    let hangingStreamCancelled = false;
    await expect(
      runOasisAction(
        'main',
        'open',
        { url: 'https://example.com' },
        {
          timeoutMs: 40,
          fetchImpl: (async () => {
            const stream = new ReadableStream({
              cancel() {
                hangingStreamCancelled = true;
              },
            });
            return new Response(stream, { status: 200, headers: { 'content-type': 'application/json' } });
          }) as typeof fetch,
        },
      ),
    ).rejects.toThrow();
    expect(hangingStreamCancelled).toBe(true);

    // 4c. readBoundedResponseText enforces response size cap (both Content-Length and chunked stream)
    let declaredCancelled = false;
    await expect(
      runOasisAction(
        'main',
        'open',
        { url: 'https://example.com' },
        {
          maxResponseBytes: 1024,
          fetchImpl: (async () =>
            new Response(
              new ReadableStream({
                cancel() {
                  declaredCancelled = true;
                },
              }),
              { status: 200, headers: { 'content-length': '2048' } },
            )) as typeof fetch,
        },
      ),
    ).rejects.toThrow(/exceeds maximum size/i);
    expect(declaredCancelled).toBe(true);

    let chunkedCancelled = false;
    await expect(
      runOasisAction(
        'main',
        'open',
        { url: 'https://example.com' },
        {
          maxResponseBytes: 1024,
          fetchImpl: (async () =>
            new Response(
              new ReadableStream<Uint8Array>({
                pull(controller) {
                  controller.enqueue(new Uint8Array(600));
                },
                cancel() {
                  chunkedCancelled = true;
                },
              }),
              { status: 200 },
            )) as typeof fetch,
        },
      ),
    ).rejects.toThrow(/exceeds maximum size/i);
    expect(chunkedCancelled).toBe(true);

    // 4d. exec-pdf-browser-plugins caps html, pdfBase64, and pngBase64 without calling bridge or writing disk
    let fetchCalledForOversizedHtml = false;
    server.kernel.tools.setHooks({
      fetchImpl: (async () => {
        fetchCalledForOversizedHtml = true;
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }) as typeof fetch,
    });
    const hugeHtmlRes = await server.kernel.tools.execute('main', adminUserId, 'oasis_browse', {
      html: 'x'.repeat(OASIS_MAX_HTML_BYTES + 1),
    });
    expect(hugeHtmlRes.isError).toBe(true);
    expect(String((hugeHtmlRes.output as { error?: string }).error)).toMatch(/html payload exceeds maximum size/i);
    expect(fetchCalledForOversizedHtml).toBe(false);

    // Oversized pdfBase64 rejected before Buffer decode / file write
    const oversizedPdfB64 = 'A'.repeat(Math.ceil(((OASIS_MAX_PDF_BYTES + 16) * 4) / 3) + 8);
    server.kernel.tools.setHooks({
      fetchImpl: (async () =>
        new Response(JSON.stringify({ ok: true, pdfBase64: oversizedPdfB64, url: 'https://example.com' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })) as typeof fetch,
    });
    const hugePdfRes = await server.kernel.tools.execute('main', adminUserId, 'oasis_print_pdf', {
      url: 'https://example.com',
    });
    expect(hugePdfRes.isError).toBe(true);
    expect(hugePdfRes.fileAttachment).toBeUndefined();
    expect(String((hugePdfRes.output as { error?: string }).error)).toMatch(/PDF payload exceeds maximum size/i);

    // Oversized pngBase64 rejected before Buffer decode / saveImageAttachment
    const oversizedPngB64 = 'A'.repeat(Math.ceil(((OASIS_MAX_PNG_BYTES + 16) * 4) / 3) + 8);
    server.kernel.tools.setHooks({
      fetchImpl: (async () =>
        new Response(JSON.stringify({ ok: true, pngBase64: oversizedPngB64, url: 'https://example.com' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })) as typeof fetch,
    });
    const hugePngRes = await server.kernel.tools.execute('main', adminUserId, 'oasis_render_png', {
      url: 'https://example.com',
    });
    expect(hugePngRes.isError).toBe(true);
    expect(hugePngRes.imageAttachment).toBeUndefined();
    expect(String((hugePngRes.output as { error?: string }).error)).toMatch(/PNG payload exceeds maximum size/i);
  });
});
