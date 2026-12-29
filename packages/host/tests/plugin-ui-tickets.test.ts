import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getPluginEngine, PluginEngine } from '../src/plugins/engine.js';
import { HostDatabase } from '../src/storage/db.js';

describe('Plugin UI tickets', () => {
  let db: HostDatabase;
  let engine: PluginEngine;

  beforeEach(() => {
    db = new HostDatabase(fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-plugin-tickets-')));
    engine = getPluginEngine(db);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    db.close();
    fs.rmSync(db.dataDir, { recursive: true, force: true });
  });

  it('binds the user and plugin to the issuing engine for exactly five minutes', () => {
    engine.installPlugin({ pluginId: 'agy-remote' });
    engine.installPlugin({ pluginId: 'coding-workbench' });
    const start = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    const { ticket, expiresAt } = engine.issueUiTicket('agy-remote', 'alice');
    expect(expiresAt).toBe(start + 5 * 60_000);
    expect(engine.verifyUiTicket('coding-workbench', ticket)).toBe(false);
    expect(new PluginEngine(db).verifyUiTicket('agy-remote', ticket)).toBe(false);

    clock.mockReturnValue(expiresAt - 1);
    expect(getPluginEngine(db).verifyUiTicketDetails('agy-remote', ticket)).toEqual({
      userId: 'alice', pluginId: 'agy-remote', expiresAtMs: expiresAt,
    });
    clock.mockReturnValue(expiresAt);
    expect(engine.verifyUiTicketDetails('agy-remote', ticket)).toBeNull();
  });

  it('issues URLs on the same mounts advertised by the runtime', () => {
    const mounts = {
      'agy-remote': '/plugins/agy-remote',
      'coding-workbench': '/plugins/coding-workbench',
      'markdown-exporter': '/plugin-ui/markdown-exporter',
    };
    for (const [pluginId, mountPrefix] of Object.entries(mounts)) {
      engine.installPlugin({ pluginId });
      const { ticket, url } = engine.issueUiTicket(pluginId, 'bob');
      expect(url).toBe(`${mountPrefix}/?ticket=${ticket}`);
      expect(engine.buildRuntime()).toMatchObject({
        mountedPlugins: expect.arrayContaining([expect.objectContaining({ id: pluginId, mountPrefix })]),
      });
    }
  });

  it('checks the current install and enablement before rendering a panel', () => {
    const pluginId = 'markdown-exporter';
    expect(() => engine.issueUiTicket(pluginId, 'alice')).toThrow(/not found/);
    engine.installPlugin({ pluginId });
    engine.issueUiTicket(pluginId, 'alice');
    engine.togglePlugin(pluginId, false);
    expect(() => engine.renderPluginUiHtml(pluginId)).toThrow(/disabled/);
    engine.togglePlugin(pluginId, true);
    expect(engine.renderPluginUiHtml(pluginId).csp).toContain("sandbox; default-src 'none'");
  });
});
