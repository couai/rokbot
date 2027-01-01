import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getPluginEngine } from '../src/plugins/engine.js';
import { rewritePluginUiHtmlWithTicket } from '../src/plugins/ui-html-rewrite.js';
import { handlePluginRoutes } from '../src/plugins/routes.js';
import { pluginInstallDir } from '../src/plugins/hot-plug.js';
import { HostDatabase } from '../src/storage/db.js';

function createMockRes(): { res: ServerResponse; statusCode: () => number; headers: () => Record<string, string>; bodyText: () => string } {
  let code = 200;
  let hdrs: Record<string, string> = {};
  const chunks: Buffer[] = [];
  const emitter = new EventEmitter();
  const res = Object.assign(emitter, {
    headersSent: false,
    writeHead(status: number, headers?: Record<string, string | number>) {
      code = status;
      if (headers) for (const [k, v] of Object.entries(headers)) hdrs[k.toLowerCase()] = String(v);
      res.headersSent = true;
      return res;
    },
    setHeader(k: string, v: string | number) {
      hdrs[k.toLowerCase()] = String(v);
    },
    end(chunk?: string | Buffer) {
      if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
    },
    bodyText: () => Buffer.concat(chunks).toString('utf8'),
  });
  return { res: res as unknown as ServerResponse, statusCode: () => code, headers: () => hdrs, bodyText: () => res.bodyText() };
}

describe('Plugin UI asset ticket rewriting', () => {
  it('keeps relative assets reachable inside the sandboxed iframe by appending the ticket', () => {
    const html = '<link rel="stylesheet" href="./app.css" /><script src="./app.js"></script>';
    const out = rewritePluginUiHtmlWithTicket(html, 'agent-notes', 'TICKET');
    expect(out).toContain('href="/plugin-ui/agent-notes/app.css?ticket=TICKET"');
    expect(out).toContain('src="/plugin-ui/agent-notes/app.js?ticket=TICKET"');
  });

  it('leaves external, data:, hash and already-ticketed URLs alone', () => {
    const html = [
      '<a href="https://example.com/x.js">ext</a>',
      '<img src="data:image/png;base64,AAA" />',
      '<a href="#top">top</a>',
      '<script src="/plugin-ui/p/app.js?ticket=ALREADY"></script>',
    ].join('');
    expect(rewritePluginUiHtmlWithTicket(html, 'p', 'NEW')).toBe(html);
  });

  it('resolves sub-directory assets against the plugin UI mount and preserves query strings', () => {
    const out = rewritePluginUiHtmlWithTicket('<script src="js/main.js?v=2"></script>', 'p', 'T');
    expect(out).toContain('src="/plugin-ui/p/js/main.js?v=2&amp;ticket=T"');
  });

  it('never appends the ticket outside the plugin mount (root-relative, traversal, protocol-relative)', () => {
    const html = [
      '<script src="/api/secret.js"></script>',
      '<script src="/plugin-ui/other-plugin/app.js"></script>',
      '<script src="../other-plugin/app.js"></script>',
      '<script src="..\\..\\etc\\passwd"></script>',
      '<a href="\\\\evil.com\\x.js">x</a>',
      '<img src="//evil.com/x.png">',
    ].join('');
    const out = rewritePluginUiHtmlWithTicket(html, 'p', 'T');
    expect(out).toBe(html);
    expect(out).not.toContain('ticket=T');
  });

  it('preserves fragments and the original quote delimiter', () => {
    const out = rewritePluginUiHtmlWithTicket("<link href='./app.css#frag'><script src='./app.js'></script>", 'p', 'T');
    expect(out).toContain("href='/plugin-ui/p/app.css?ticket=T#frag'");
    expect(out).toContain("src='/plugin-ui/p/app.js?ticket=T'");
  });

  it('round-trips &amp; in query strings instead of mangling multi-param URLs', () => {
    const out = rewritePluginUiHtmlWithTicket('<link href="./app.css?a=1&amp;b=2" />', 'p', 'T');
    expect(out).toContain('href="/plugin-ui/p/app.css?a=1&amp;b=2&amp;ticket=T"');
  });

  it('leaves inline <script>/<style> bodies untouched (raw text) but rewrites the opening tag', () => {
    const html =
      '<script src="./app.js"></script>' +
      '<script>const s = "<img src=\'foo.png\'>"; const t = "<a href=\'./x.css\'>";</script>' +
      '<style>.a { background: url("./bg.png"); }</style>';
    const out = rewritePluginUiHtmlWithTicket(html, 'p', 'T');
    expect(out).toContain('src="/plugin-ui/p/app.js?ticket=T"');
    expect(out).toContain('const s = "<img src=\'foo.png\'>"; const t = "<a href=\'./x.css\'>";');
    expect(out).toContain('.a { background: url("./bg.png"); }');
  });

  it('resolves relative references of a nested page against its own directory', () => {
    const out = rewritePluginUiHtmlWithTicket(
      '<script src="./helper.js"></script><a href="../index.html">up</a>',
      'p',
      'T',
      { baseDir: '/plugin-ui/p/sub/' },
    );
    expect(out).toContain('src="/plugin-ui/p/sub/helper.js?ticket=T"');
    expect(out).toContain('href="/plugin-ui/p/index.html?ticket=T"');
  });

  it('ignores a baseDir outside the plugin mount', () => {
    const out = rewritePluginUiHtmlWithTicket('<script src="./a.js"></script>', 'p', 'T', {
      baseDir: '/plugin-ui/other/',
    });
    expect(out).toContain('src="/plugin-ui/p/a.js?ticket=T"');
  });

  it('does not rewrite anything after an unterminated <script> open tag', () => {
    const html = '<script src="./a.js"></script><script>const s = \'<img src="./b.png">\';';
    const out = rewritePluginUiHtmlWithTicket(html, 'p', 'T');
    expect(out).toContain('src="/plugin-ui/p/a.js?ticket=T"');
    expect(out).toContain('const s = \'<img src="./b.png">\';');
  });
});

describe('Plugin UI HTML served with ticket-bearing assets', () => {
  let db: HostDatabase;

  beforeEach(() => {
    db = new HostDatabase(fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-plugin-ui-rewrite-')));
  });

  afterEach(() => {
    db.close();
    fs.rmSync(db.dataDir, { recursive: true, force: true });
  });

  function installDemoPlugin() {
    const dir = pluginInstallDir(db.dataDir, 'demo-ticket-ui');
    fs.mkdirSync(path.join(dir, 'ui'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'rokbot-plugin.json'),
      JSON.stringify({ id: 'demo-ticket-ui', apiVersion: 3, name: { en: 'Demo' }, version: '1.0.0' }),
    );
    fs.writeFileSync(
      path.join(dir, 'ui', 'index.html'),
      '<!doctype html><html><head><link rel="stylesheet" href="./app.css"></head><body><script src="./app.js"></script></body></html>',
    );
    fs.writeFileSync(path.join(dir, 'ui', 'app.css'), 'body{}');
    fs.writeFileSync(path.join(dir, 'ui', 'app.js'), 'console.log(1)');
    const engine = getPluginEngine(db);
    engine.createCustomPlugin({
      manifest: {
        id: 'demo-ticket-ui',
        apiVersion: 3,
        name: { en: 'Demo' },
        version: '1.0.0',
        ui: { entry: 'ui/index.html' },
      },
      enabled: true,
      allowBuiltinId: true,
      allowBuiltinOverride: true,
    });
    return engine;
  }

  it('rewrites the served HTML so the sandboxed iframe loads ./app.js and ./app.css with the ticket', async () => {
    const engine = installDemoPlugin();
    const ticket = engine.issueUiTicket('demo-ticket-ui', 'alice').ticket;
    const req = { method: 'GET', headers: {} } as IncomingMessage;
    const out = createMockRes();
    const handled = await handlePluginRoutes(
      req,
      out.res,
      new URL(`http://127.0.0.1/plugin-ui/demo-ticket-ui/?ticket=${ticket}`),
      null,
      { db, bus: {} as never, cuaRelay: {} as never },
    );
    expect(handled).toBe(true);
    expect(out.statusCode()).toBe(200);
    expect(out.bodyText()).toContain(`/plugin-ui/demo-ticket-ui/app.js?ticket=${ticket}`);
    expect(out.bodyText()).toContain(`/plugin-ui/demo-ticket-ui/app.css?ticket=${ticket}`);

    // The rewritten asset URL must actually be authorised by the same ticket.
    const assetOut = createMockRes();
    await handlePluginRoutes(
      req,
      assetOut.res,
      new URL(`http://127.0.0.1/plugin-ui/demo-ticket-ui/app.js?ticket=${ticket}`),
      null,
      { db, bus: {} as never, cuaRelay: {} as never },
    );
    expect(assetOut.statusCode()).toBe(200);
    expect(assetOut.bodyText()).toContain('console.log(1)');
  });

  it('resolves ./helper.js in a nested page relative to that page directory', async () => {
    const engine = installDemoPlugin();
    const dir = pluginInstallDir(db.dataDir, 'demo-ticket-ui');
    fs.mkdirSync(path.join(dir, 'ui', 'sub'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'ui', 'sub', 'page.html'),
      '<!doctype html><html><body><script src="./helper.js"></script><a href="../index.html">up</a></body></html>',
    );
    fs.writeFileSync(path.join(dir, 'ui', 'sub', 'helper.js'), 'window.helper = 1');
    const ticket = engine.issueUiTicket('demo-ticket-ui', 'alice').ticket;
    const req = { method: 'GET', headers: {} } as IncomingMessage;
    const out = createMockRes();
    await handlePluginRoutes(
      req,
      out.res,
      new URL(`http://127.0.0.1/plugin-ui/demo-ticket-ui/sub/page.html?ticket=${ticket}`),
      null,
      { db, bus: {} as never, cuaRelay: {} as never },
    );
    expect(out.statusCode()).toBe(200);
    expect(out.bodyText()).toContain(`/plugin-ui/demo-ticket-ui/sub/helper.js?ticket=${ticket}`);
    expect(out.bodyText()).toContain(`/plugin-ui/demo-ticket-ui/index.html?ticket=${ticket}`);
  });

  it('does not leak a ticket into HTML for unauthenticated callers without a valid ticket', async () => {
    installDemoPlugin();
    const req = { method: 'GET', headers: {} } as IncomingMessage;
    const out = createMockRes();
    await expect(
      handlePluginRoutes(req, out.res, new URL('http://127.0.0.1/plugin-ui/demo-ticket-ui/'), null, {
        db,
        bus: {} as never,
        cuaRelay: {} as never,
      }),
    ).rejects.toMatchObject({ status: 401 });
  });
});
