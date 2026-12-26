import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ModelRoutingConfig } from '@rokbot/protocol';
import { isDockerInternalBoxUrl, resolveStoredOrEnvBoxUrl } from '../src/box/client.js';
import { modelIdentityDirective } from '../src/kernel/prompt-assembler.js';
import { createHostServer, type HostServer } from '../src/server/app.js';

const servers: HostServer[] = [];
const tmpDirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.allSettled(servers.splice(0).map((s) => s.stop()));
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function waitForAgentIdle(server: HostServer, agentId: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const rec = server.db.getAgentRecord(agentId);
    if (rec && !rec.isRunning) return;
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error(`Timed out waiting for agent ${agentId} to finish turn`);
}

describe('Automation push delivery, Docker-to-native Box URL fallback, and scenario model identity', () => {
  it('still delivers reply notifications and push for automation turns when a foreground client is connected', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-auto-push-'));
    tmpDirs.push(tmpDir);
    const server = createHostServer({ dataDir: tmpDir, port: 0, forceDemoLlm: true });
    servers.push(server);
    const user = server.auth.setupFirstRun({
      username: 'admin',
      displayName: 'Admin',
      password: 'password123',
    });
    await server.start(false);

    const agents = server.db.listAgentRecordsForUser(user.id, 'admin');
    expect(agents.length).toBeGreaterThanOrEqual(1);
    const agent = agents[0]!;
    server.db.updateAgentFields(agent.id, { isActive: true, notifyOnUpdatesEnabled: true });

    // Simulate an active foreground desktop/web tab for this user.
    vi.spyOn(server.bus, 'hasForegroundClient').mockReturnValue(true);
    const pushSpy = vi.spyOn(server.push, 'dispatchToUserDevices').mockResolvedValue({
      sent: 1,
      failed: 0,
      results: [],
    });

    // 1. A regular user turn should stay suppressed while viewing the active agent in foreground.
    server.kernel.sendPrompt({
      agentId: agent.id,
      userId: user.id,
      text: 'hello from foreground tab',
      clientNonce: 'nonce-fg-1',
    });
    await waitForAgentIdle(server, agent.id);
    const afterNormal = server.db.db
      .prepare('SELECT COUNT(*) as c FROM notifications WHERE user_id = ?')
      .get(user.id) as { c: number };
    expect(afterNormal.c).toBe(0);
    expect(pushSpy).not.toHaveBeenCalled();

    // 2. A scheduled automation turn MUST NOT be suppressed by an idle foreground tab.
    await server.kernel.runHiddenTurn(agent.id, user.id, 'Reminder: time to drink water', {
      role: 'automation',
    });
    await waitForAgentIdle(server, agent.id);
    const afterAutomation = server.db.db
      .prepare('SELECT COUNT(*) as c FROM notifications WHERE user_id = ?')
      .get(user.id) as { c: number };
    expect(afterAutomation.c).toBe(1);
    expect(pushSpy).toHaveBeenCalledTimes(1);
    expect(pushSpy).toHaveBeenCalledWith(
      user.id,
      expect.objectContaining({
        agentId: agent.id,
        title: agent.name,
      }),
    );
  });

  it('falls back from stale Docker-internal Box URLs to reachable host/env URLs outside Docker', async () => {
    expect(isDockerInternalBoxUrl('http://box:1339')).toBe(true);
    expect(isDockerInternalBoxUrl('http://rokbot-box:6080')).toBe(true);
    expect(isDockerInternalBoxUrl('http://127.0.0.1:13390')).toBe(false);
    expect(isDockerInternalBoxUrl('https://box.example.com:1339')).toBe(false);

    // Outside Docker: stale compose hostname falls back to reachable opt/env URL.
    expect(resolveStoredOrEnvBoxUrl('http://box:1339', undefined, 'http://127.0.0.1:13390', false)).toBe(
      'http://127.0.0.1:13390',
    );
    expect(
      resolveStoredOrEnvBoxUrl('http://rokbot-box:6080', 'http://box:6080', 'http://127.0.0.1:60800', false),
    ).toBe('http://127.0.0.1:60800');
    // Outside Docker: real remote URLs are preserved.
    expect(resolveStoredOrEnvBoxUrl('https://box.example.com:1339', undefined, 'http://127.0.0.1:13390', false)).toBe(
      'https://box.example.com:1339',
    );
    // Inside Docker: compose hostname is preserved.
    expect(resolveStoredOrEnvBoxUrl('http://box:1339', undefined, 'http://127.0.0.1:13390', true)).toBe(
      'http://box:1339',
    );

    if (!fs.existsSync('/.dockerenv')) {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-box-fallback-'));
      tmpDirs.push(tmpDir);
      const server = createHostServer({
        dataDir: tmpDir,
        port: 0,
        forceDemoLlm: true,
        boxExecUrl: 'http://127.0.0.1:13390',
        boxWindowUrl: 'http://127.0.0.1:13380',
        boxVncUrl: 'http://127.0.0.1:60800',
        boxDesktopVncUrl: 'http://127.0.0.1:60810',
      });
      servers.push(server);

      // Simulate a host.db migrated from Docker Compose to native Host.
      server.db.setJsonScope('box_config', {
        mode: 'local',
        remoteExecUrl: 'http://box:1339',
        remoteWindowUrl: 'http://box:1338',
        remoteVncUrl: 'http://box:6080',
        remoteDesktopVncUrl: 'http://box:6081',
      });
      server.db.setJsonScope('box_registry', {
        version: 1,
        boxes: [
          {
            id: 'local',
            name: '本机 Box',
            kind: 'local',
            builtin: true,
            enabled: true,
            isDefault: true,
            hasDesktop: true,
            status: 'unknown',
            endpoint: {
              execUrl: 'http://box:1339',
              windowUrl: 'http://box:1338',
              vncUrl: 'http://box:6080',
              desktopVncUrl: 'http://box:6081',
            },
            createdAtMs: Date.now(),
            updatedAtMs: Date.now(),
          },
        ],
        policy: { defaultBoxId: 'local', allowUserRemoteBoxes: true },
      });

      const cfg = server.boxManager.getConfig();
      expect(cfg.remoteExecUrl).toBe('http://127.0.0.1:13390');
      expect(cfg.remoteWindowUrl).toBe('http://127.0.0.1:13380');
      expect(cfg.remoteVncUrl).toBe('http://127.0.0.1:60800');
      expect(cfg.remoteDesktopVncUrl).toBe('http://127.0.0.1:60810');

      const boxes = server.boxManager.listRegisteredBoxes();
      const localBox = boxes.find((b) => b.id === 'local');
      expect(localBox?.endpoint.execUrl).toBe('http://127.0.0.1:13390');
      expect(localBox?.endpoint.windowUrl).toBe('http://127.0.0.1:13380');
    }
  });

  it('reports the active scenario route model in modelIdentityDirective and assembled prompts', async () => {
    const config: ModelRoutingConfig = {
      providers: [
        { id: 'prov-main', name: 'Main Relay', kind: 'openai-compatible', baseUrl: 'https://relay.example.com/v1', enabled: true },
        { id: 'prov-ds', name: 'DeepSeek', kind: 'openai-compatible', baseUrl: 'https://api.deepseek.com/v1', enabled: true },
      ],
      profiles: [
        { id: 'prof-main', providerId: 'prov-main', model: 'gpt-6.3-astra', enabled: true },
        { id: 'prof-ds', providerId: 'prov-ds', model: 'deepseek-chat', enabled: true },
      ],
      defaultRoute: { profileId: 'prof-main', fallbacks: [] },
      botRoutes: {},
      scenarioRoutes: {
        automation: { profileId: 'prof-ds', fallbacks: [] },
        subagent: { profileId: 'prof-main', fallbacks: [] },
      },
    };

    const defaultNote = modelIdentityDirective(config, 'bot-1');
    expect(defaultNote).toContain('`gpt-6.3-astra` (Main Relay)');
    expect(defaultNote).not.toContain('scenario route');

    const automationNote = modelIdentityDirective(config, 'bot-1', 'automation');
    expect(automationNote).toContain('`gpt-6.3-astra` (Main Relay)');
    expect(automationNote).toContain('configured "automation" scenario route using `deepseek-chat` (DeepSeek)');
    expect(automationNote).toContain('report `deepseek-chat` (DeepSeek)');

    // When a scenario points to the exact same model as the default/bot route, avoid a redundant override sentence.
    const sameModelScenario = modelIdentityDirective(config, 'bot-1', 'subagent');
    expect(sameModelScenario).not.toContain('scenario route');

    // Verify PromptAssembler threads the scenario parameter into the assembled system prompt.
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-scenario-id-'));
    tmpDirs.push(tmpDir);
    const server = createHostServer({ dataDir: tmpDir, port: 0, forceDemoLlm: true });
    servers.push(server);
    const user = server.auth.setupFirstRun({
      username: 'admin',
      displayName: 'Admin',
      password: 'password123',
    });
    server.db.saveModelConfig(config);
    const agent = server.db.listAgentRecordsForUser(user.id, 'admin')[0]!;
    const assembled = server.kernel['prompts'].assemble({
      role: 'automation',
      speaker: agent,
      conversation: agent,
      userId: user.id,
      isGroup: false,
      scenario: 'automation',
    });
    expect(assembled.prompt).toContain('configured "automation" scenario route using `deepseek-chat` (DeepSeek)');
  });
});
