import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AutomationSummarySchema,
  AutomationWebhookCredentialSchema,
  HostHttpClient,
  normaliseTranscript,
} from '@rokbot/protocol';
import { signWebhookHmac } from '../src/kernel/scheduler.js';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { uuid } from '../src/util/ids.js';

const cleanups: Array<{ server?: HostServer; httpServer?: http.Server; dir?: string }> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const item = cleanups.pop()!;
    if (item.server) await item.server.stop();
    if (item.httpServer) {
      await new Promise<void>((r) => item.httpServer!.close(() => r()));
    }
    if (item.dir) fs.rmSync(item.dir, { recursive: true, force: true });
  }
});

async function startHost(opts: { forceDemoLlm?: boolean } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-trackb-'));
  const server = createHostServer({
    dataDir: dir,
    port: 0,
    forceDemoLlm: opts.forceDemoLlm ?? true,
  });
  server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
  await server.start(false);
  const paired = server.auth.pair(
    { deviceName: 'TestRunner', platform: 'desktop', clientDeviceId: 'trackb-1', password: 'password123' },
    server.url,
  );
  const client = new HostHttpClient({ baseUrl: server.url, token: paired.token });
  cleanups.push({ server, dir });
  return { dir, server, token: paired.token, client };
}

describe('Track B Host Contracts A, B, C', () => {
  it('Contract A: supports webhook & cron routines, Bearer + HMAC auth, paused 409, 16KB bounded payload, secret rotation, and schema migration', async () => {
    const { server, token, client } = await startHost();

    // 1. Create webhook-triggered routine via nested RPC (no cron required)
    const webhookRoutine = (await client.request('POST', '/api/createAgentAutomation', {
      body: {
        id: 'main',
        automation: {
          name: 'Deploy Hook',
          triggerType: 'webhook',
          prompt: 'Handle inbound deploy event',
          enabled: true,
        },
      },
    })) as Record<string, unknown>;

    expect(webhookRoutine.triggerType).toBe('webhook');
    expect(webhookRoutine.cron).toBe('');
    expect(webhookRoutine.schedule).toEqual({ kind: 'webhook' });
    expect(webhookRoutine.nextRunAt).toBeUndefined();
    expect(webhookRoutine.lastStatus).toBeNull();
    expect(() => AutomationSummarySchema.parse(webhookRoutine)).not.toThrow();

    // Defensive flat fallback on createAgentAutomation
    const flatWebhookRoutine = (await client.request('POST', '/api/createAgentAutomation', {
      body: {
        id: 'main',
        name: 'Flat Hook',
        schedule: { kind: 'webhook' },
        prompt: 'Handle flat payload',
      },
    })) as Record<string, unknown>;
    expect(flatWebhookRoutine.triggerType).toBe('webhook');
    expect(flatWebhookRoutine.cron).toBe('');

    // REST POST /local/automations with triggerType=webhook + GET /local/automations/:id/webhook
    const restCreateRes = await fetch(`${server.url}/local/automations`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        agentId: 'main',
        name: 'REST Webhook Routine',
        triggerType: 'webhook',
        prompt: 'Process REST webhook',
      }),
    });
    expect(restCreateRes.status).toBe(201);
    const restCreated = ((await restCreateRes.json()) as { automation: { id: string; triggerType: string } }).automation;
    expect(restCreated.triggerType).toBe('webhook');

    const restHookRes = await fetch(`${server.url}/local/automations/${restCreated.id}/webhook`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(restHookRes.status).toBe(200);
    const restHookJson = (await restHookRes.json()) as Record<string, unknown>;
    expect(restHookJson.automationId).toBe(restCreated.id);
    expect(restHookJson.webhookId).toBeTruthy();
    expect(restHookJson.url).toBe(`/webhooks/trigger/${restHookJson.webhookId}`);
    expect(restHookJson.webhookUrl).toBe(restHookJson.url);
    expect(restHookJson.key).toBe(restHookJson.secret);
    expect(restHookJson.header).toBe(`Authorization: Bearer ${restHookJson.secret}`);
    expect(restHookJson.hasSecret).toBe(true);
    expect(() => AutomationWebhookCredentialSchema.parse(restHookJson)).not.toThrow();

    // 2. Credential shape via RPC + Bearer auth + JSON payload forwarding
    const cred = (await client.request('POST', '/api/getAutomationWebhookCredential', {
      body: { id: 'main', automationId: webhookRoutine.id },
    })) as {
      automationId: string;
      webhookId: string;
      url: string;
      webhookUrl: string;
      secret: string;
      key: string;
      header: string;
      hasSecret: boolean;
    };
    expect(cred.automationId).toBe(webhookRoutine.id);
    expect(cred.secret).toMatch(/^[a-f0-9]{64}$/);
    expect(cred.key).toBe(cred.secret);
    expect(cred.header).toBe(`Authorization: Bearer ${cred.secret}`);
    expect(() => AutomationWebhookCredentialSchema.parse(cred)).not.toThrow();

    // Unauthorized request -> 401
    const unauth = await fetch(`${server.url}${cred.url}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ env: 'prod' }),
    });
    expect(unauth.status).toBe(401);

    // Bearer auth -> 200 & forwards JSON payload (bounded <= 16KB)
    const oversizedNote = 'X'.repeat(20_000);
    const bearerRes = await fetch(`${server.url}${cred.url}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${cred.secret}`,
      },
      body: JSON.stringify({ event: 'deploy.ready', version: '2.1.0', padding: oversizedNote }),
    });
    expect(bearerRes.status).toBe(200);
    await server.kernel.drainAgent('main');

    const tailAfterBearer = (await client.getAgentTranscriptTail({ id: 'main' })).entries;
    const triggeredUserMsg = [...tailAfterBearer]
      .reverse()
      .find((e) => e.kind === 'message' && (e as { role?: string }).role === 'user') as { content: string };
    expect(triggeredUserMsg.content).toContain('Handle inbound deploy event');
    expect(triggeredUserMsg.content).toContain('[Inbound Webhook Payload]');
    expect(Buffer.byteLength(triggeredUserMsg.content, 'utf8')).toBeLessThanOrEqual(17_000);

    // Automation metadata updated
    const listAfterRun = await client.getAgentAutomations('main');
    const updatedAuto = listAfterRun.find((a) => a.id === webhookRoutine.id)!;
    expect(updatedAuto.lastStatus).toBe('ok');
    expect(updatedAuto.lastRunAtMs).toBeGreaterThan(0);

    // 3. HMAC auth also works on the same webhook routine
    const hmacPayload = JSON.stringify({ event: 'deploy.verify' });
    const hmacSig = signWebhookHmac(cred.secret, hmacPayload);
    const hmacRes = await fetch(`${server.url}${cred.url}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-rokbot-signature-256': `sha256=${hmacSig}`,
      },
      body: hmacPayload,
    });
    expect(hmacRes.status).toBe(200);
    await server.kernel.drainAgent('main');

    // 4. Pause routine -> inbound webhook returns 409 without firing
    const beforePauseCount = (await client.getAgentTranscriptTail({ id: 'main' })).entries.length;
    await client.request('POST', '/api/setAgentAutomationEnabled', {
      body: { id: 'main', automationId: webhookRoutine.id, enabled: false },
    });
    const pausedRes = await fetch(`${server.url}${cred.url}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cred.secret}` },
      body: JSON.stringify({ shouldNotFire: true }),
    });
    expect(pausedRes.status).toBe(409);
    expect(await pausedRes.json()).toEqual({ ok: false, error: 'routine is paused' });
    expect((await client.getAgentTranscriptTail({ id: 'main' })).entries.length).toBe(beforePauseCount);

    // 5. Switch webhook <-> cron, pause and re-enable without passing cron
    const switchedToCron = (await client.request('POST', '/api/updateAgentAutomation', {
      body: {
        id: 'main',
        automation: {
          id: webhookRoutine.id,
          triggerType: 'cron',
          cron: '*/5 * * * *',
          enabled: false,
        },
      },
    })) as { triggerType: string; cron: string; enabled: boolean; nextRunAt?: number; nextRunAtMs?: number | null };
    expect(switchedToCron.triggerType).toBe('cron');
    expect(switchedToCron.cron).toBe('*/5 * * * *');
    expect(switchedToCron.enabled).toBe(false);
    expect(switchedToCron.nextRunAt).toBeUndefined();

    // Re-enable without passing cron -> recomputes nextRunAt
    const reenabled = (await client.request('POST', '/api/updateAgentAutomation', {
      body: { id: 'main', automationId: webhookRoutine.id, enabled: true },
    })) as { enabled: boolean; nextRunAt?: number; nextRunAtMs?: number };
    expect(reenabled.enabled).toBe(true);
    expect(reenabled.nextRunAt).toBeGreaterThan(Date.now());

    // Switch back to webhook
    const switchedToWebhook = (await client.request('POST', '/api/updateAgentAutomation', {
      body: { id: 'main', automationId: webhookRoutine.id, triggerType: 'webhook' },
    })) as { triggerType: string; cron: string; nextRunAt?: number };
    expect(switchedToWebhook.triggerType).toBe('webhook');
    expect(switchedToWebhook.cron).toBe('');
    expect(switchedToWebhook.nextRunAt).toBeUndefined();

    const customCredential = await client.request('PATCH', `/local/automations/${webhookRoutine.id}/webhook`, {
      body: { inboundTokenHeader: 'X-Codeup-Token' },
    });
    expect(customCredential).toMatchObject({
      inboundTokenHeader: 'x-codeup-token',
      header: `x-codeup-token: ${cred.secret}`,
    });

    // Rotate the secret while retaining the configured token header.
    const rotated = (await client.request('POST', '/api/rotateAutomationWebhookSecret', {
      body: { id: 'main', automationId: webhookRoutine.id },
    })) as { secret: string; header: string; url: string };
    expect(rotated.secret).not.toBe(cred.secret);
    expect(rotated.header).toBe(`x-codeup-token: ${rotated.secret}`);

    const oldAuthRes = await fetch(`${server.url}${rotated.url}`, {
      method: 'POST',
      headers: { 'X-Codeup-Token': cred.secret, 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(oldAuthRes.status).toBe(401);

    const newAuthRes = await fetch(`${server.url}${rotated.url}`, {
      method: 'POST',
      headers: { 'X-Codeup-Token': rotated.secret, 'Content-Type': 'application/json' },
      body: JSON.stringify({ rotated: true }),
    });
    expect(newAuthRes.status).toBe(200);
    await server.kernel.drainAgent('main');

    const signatureOnly = await client.request('PATCH', `/local/automations/${webhookRoutine.id}/webhook`, {
      body: { inboundTokenHeader: null, inboundSignatureHeader: 'X-Hub-Signature-256' },
    });
    expect(signatureOnly).toMatchObject({
      inboundTokenHeader: null,
      inboundSignatureHeader: 'x-hub-signature-256',
      header: 'x-hub-signature-256: sha256=<HMAC>',
    });
  });

  it('Contract A: migrates legacy automations table missing trigger_type/last_status and lazily creates webhook row', async () => {
    const legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-legacy-auto-'));
    cleanups.push({ dir: legacyDir });
    const legacyDbPath = path.join(legacyDir, 'host.db');
    const rawDb = new Database(legacyDbPath);
    rawDb.exec(`
      CREATE TABLE users (id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE, display_name TEXT NOT NULL, role TEXT NOT NULL, password_hash TEXT NOT NULL, avatar_data_url TEXT, created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL);
      CREATE TABLE agents (id TEXT PRIMARY KEY, owner_user_id TEXT NOT NULL, name TEXT NOT NULL, title TEXT NOT NULL DEFAULT '', description TEXT NOT NULL DEFAULT '', role TEXT NOT NULL DEFAULT 'assistant', avatar_path TEXT, avatar_version INTEGER NOT NULL DEFAULT 1, avatar_shape TEXT NOT NULL DEFAULT 'circle', avatar_color TEXT NOT NULL DEFAULT 'blue', is_active INTEGER NOT NULL DEFAULT 0, is_running INTEGER NOT NULL DEFAULT 0, is_composing_message INTEGER NOT NULL DEFAULT 0, has_unread INTEGER NOT NULL DEFAULT 0, unread_count INTEGER NOT NULL DEFAULT 0, last_viewed_at_ms INTEGER NOT NULL DEFAULT 0, last_activity_at_ms INTEGER NOT NULL DEFAULT 0, awaiting_user_response_json TEXT, active_progress_json TEXT, notifications_enabled INTEGER NOT NULL DEFAULT 1, notify_on_updates_enabled INTEGER NOT NULL DEFAULT 1, is_hidden_from_sidebar INTEGER NOT NULL DEFAULT 0, origin TEXT NOT NULL DEFAULT 'user', is_group INTEGER NOT NULL DEFAULT 0, voice_json TEXT NOT NULL DEFAULT '{}', created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL);
      CREATE TABLE automations (id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, name TEXT NOT NULL, cron TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, prompt TEXT NOT NULL, last_run_at_ms INTEGER, next_run_at_ms INTEGER, webhook_id TEXT, created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL);
    `);
    const now = Date.now();
    rawDb.prepare("INSERT INTO users VALUES ('u1', 'admin', 'Admin', 'admin', 'hash', NULL, ?, ?)").run(now, now);
    rawDb.prepare("INSERT INTO agents (id, owner_user_id, name, created_at_ms, updated_at_ms) VALUES ('main', 'u1', 'Main', ?, ?)").run(now, now);
    rawDb.prepare("INSERT INTO automations (id, agent_id, name, cron, enabled, prompt, webhook_id, created_at_ms, updated_at_ms) VALUES ('legacy-1', 'main', 'Legacy Cron', '0 * * * *', 1, 'run legacy', NULL, ?, ?)").run(now, now);
    rawDb.close();

    const server = createHostServer({ dataDir: legacyDir, port: 0, forceDemoLlm: true });
    await server.start(false);
    cleanups.push({ server });

    const list = server.scheduler.listForAgent('main');
    expect(list).toHaveLength(1);
    expect(list[0]!.triggerType).toBe('cron');
    expect(list[0]!.lastStatus).toBeNull();

    const lazyCred = server.scheduler.getWebhookCredential('main', 'legacy-1');
    expect(lazyCred).not.toBeNull();
    expect(lazyCred!.webhookId).toBeTruthy();
    expect(lazyCred!.url).toBe(`/webhooks/trigger/${lazyCred!.webhookId}`);
  });

  it('Contract B: registers emit_widget/emit_user_form, preserves rich choice fields, and auto-resumes Bot turn idempotently', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-contractb-'));
    cleanups.push({ dir });

    let llmCalls = 0;
    let sawSelectionInSecondPass = false;
    const mockUpstream = http.createServer((req, res) => {
      if (req.url === '/v1/chat/completions' && req.method === 'POST') {
        const chunks: Buffer[] = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
          llmCalls += 1;
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
            messages: Array<{ role: string; content: string }>;
          };
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          if (llmCalls === 1) {
            res.write(
              `data: ${JSON.stringify({
                choices: [
                  {
                    delta: {
                      tool_calls: [
                        {
                          index: 0,
                          id: 'tc-widget-1',
                          type: 'function',
                          function: {
                            name: 'emit_widget',
                            arguments: JSON.stringify({
                              prompt: 'Pick deployment targets',
                              helpText: 'Select one or more regions',
                              multiSelect: true,
                              allowCustom: true,
                              options: [
                                { id: 'opt-us', label: 'US East', value: 'us-east', description: 'Primary Virginia region' },
                                { id: 'opt-eu', label: 'EU West', value: 'eu-west', description: 'Ireland region' },
                              ],
                              steps: [
                                {
                                  id: 'step-1',
                                  prompt: 'Step 1: Region',
                                  helpText: 'Choose region',
                                  multiSelect: true,
                                  allowCustom: false,
                                  options: [{ id: 's1', label: 'US', value: 'us', description: 'United States' }],
                                },
                              ],
                            }),
                          },
                        },
                      ],
                    },
                    finish_reason: null,
                  },
                ],
              })}\n\n`,
            );
            res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] })}\n\n`);
          } else {
            sawSelectionInSecondPass = body.messages.some(
              (m) => m.role === 'user' && m.content.includes('us-east'),
            );
            res.write(
              `data: ${JSON.stringify({
                choices: [{ delta: { content: 'Deploying to us-east and custom-ap now!' }, finish_reason: null }],
              })}\n\n`,
            );
            res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`);
          }
          res.write('data: [DONE]\n\n');
          res.end();
        });
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => mockUpstream.listen(0, '127.0.0.1', r));
    cleanups.push({ httpServer: mockUpstream });
    const port = (mockUpstream.address() as { port: number }).port;

    const server = createHostServer({ dataDir: dir, port: 0, forceDemoLlm: false });
    server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
    await server.start(false);
    cleanups.push({ server });

    const paired = server.auth.pair(
      { deviceName: 'Desktop', platform: 'desktop', clientDeviceId: 'b-1', password: 'password123' },
      server.url,
    );
    const client = new HostHttpClient({ baseUrl: server.url, token: paired.token });

    // Verify tool specs exist
    const toolNames = server.kernel.tools.getToolsForAgent('main').map((t) => t.name);
    expect(toolNames).toContain('emit_widget');
    expect(toolNames).toContain('emit_user_form');

    await fetch(`${server.url}/local/model`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${paired.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        version: 1,
        providers: [{ id: 'p-mock', name: 'Mock', apiFormat: 'openai', baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'sk-test' }],
        profiles: [{ id: 'prof-mock', name: 'Mock', providerId: 'p-mock', model: 'gpt-mock' }],
        defaultRoute: { profileId: 'prof-mock', effort: 'default', fallbacks: [] },
        botRoutes: {},
        scenarioRoutes: {},
      }),
    });

    await client.sendPrompt({ agentId: 'main', clientNonce: uuid(), prompt: 'Deploy app' });
    await server.kernel.drainAgent('main');

    const tail1 = (await client.getAgentTranscriptTail({ id: 'main' })).entries;
    const rawWidget = tail1.find(
      (e) => e.kind === 'send-message' && (e as { message?: { type?: string } }).message?.type === 'widget',
    ) as {
      id: string;
      message: {
        widget: {
          helpText?: string;
          multiSelect?: boolean;
          allowCustom?: boolean;
          options: Array<{ id?: string; label: string; value?: unknown; description?: string }>;
          steps?: Array<{ id?: string; prompt: string; helpText?: string; multiSelect?: boolean; allowCustom?: boolean }>;
        };
      };
    };
    expect(rawWidget).toBeTruthy();
    expect(rawWidget.message.widget.helpText).toBe('Select one or more regions');
    expect(rawWidget.message.widget.multiSelect).toBe(true);
    expect(rawWidget.message.widget.allowCustom).toBe(true);
    expect(rawWidget.message.widget.options[0]).toMatchObject({
      id: 'opt-us',
      label: 'US East',
      value: 'us-east',
      description: 'Primary Virginia region',
    });
    expect(rawWidget.message.widget.steps?.[0]).toMatchObject({
      id: 'step-1',
      prompt: 'Step 1: Region',
      helpText: 'Choose region',
      multiSelect: true,
      allowCustom: false,
    });

    const norm = normaliseTranscript(tail1);
    const normWidget = norm.find((e) => e.id === rawWidget.id) as {
      kind: string;
      helpText?: string;
      multiSelect?: boolean;
      allowCustom?: boolean;
      steps?: Array<{ id?: string }>;
    };
    expect(normWidget.kind).toBe('form');
    expect(normWidget.helpText).toBe('Select one or more regions');
    expect(normWidget.multiSelect).toBe(true);
    expect(normWidget.allowCustom).toBe(true);
    expect(normWidget.steps?.[0]?.id).toBe('step-1');

    // Respond to widget -> auto-resumes Bot turn
    await client.request('POST', '/api/respondToWidget', {
      body: { agentId: 'main', entryId: rawWidget.id, value: { selected: ['us-east', 'custom-ap'] } },
    });
    await server.kernel.drainAgent('main');

    expect(llmCalls).toBe(2);
    expect(sawSelectionInSecondPass).toBe(true);

    const tail2 = (await client.getAgentTranscriptTail({ id: 'main' })).entries;
    expect(
      tail2.some(
        (e) =>
          e.kind === 'send-message' &&
          (e as { message?: { content?: string } }).message?.content === 'Deploying to us-east and custom-ap now!',
      ),
    ).toBe(true);

    // Idempotent: second respondToWidget call does NOT re-trigger LLM turn
    await client.request('POST', '/api/respondToWidget', {
      body: { agentId: 'main', entryId: rawWidget.id, value: { selected: ['eu-west'] } },
    });
    await server.kernel.drainAgent('main');
    expect(llmCalls).toBe(2);

    // Dismissed widget -> responding after dismiss does NOT resume
    const dismissedEntry = server.db.appendTranscriptEntry('main', {
      kind: 'send-message',
      id: `card-${uuid().slice(0, 8)}`,
      streaming: false,
      message: { type: 'widget', widget: { requestId: 'r-dismiss', prompt: 'Skip me', options: [] } },
      widgetDismissed: false,
      respondedValue: null,
      timestampMs: Date.now(),
    });
    await client.request('POST', '/api/dismissWidget', { body: { agentId: 'main', entryId: dismissedEntry.id } });
    await client.request('POST', '/api/respondToWidget', {
      body: { agentId: 'main', entryId: dismissedEntry.id, value: 'late' },
    });
    await server.kernel.drainAgent('main');
    expect(llmCalls).toBe(2);
  });

  it('Contract C: keeps fromAgent entries in AgentSummary, executes message_agent tool, and returns getAgentExchange', async () => {
    const { server, client } = await startHost({ forceDemoLlm: true });

    const toolNames = server.kernel.tools.getToolsForAgent('main').map((t) => t.name);
    expect(toolNames).toContain('message_agent');

    const botB = await client.createAgent({ name: 'ReviewerBot' });
    const botBId = botB.agent.id;

    // 1. Bot main sends a message to ReviewerBot via message_agent tool (with dispatchTurn: true)
    const ownerUserId = server.db.getAgentRecord('main')!.ownerUserId;
    const exec1 = await server.kernel.tools.execute('main', ownerUserId, 'message_agent', {
      toAgentId: botBId,
      message: 'Please review PR #42',
      dispatchTurn: true,
    });
    expect(exec1.isError).toBe(false);
    await server.kernel.drainAgent(botBId);

    // 2. Check ReviewerBot summary includes fromAgent message (drop filter removed!)
    const botBRec = server.db.getAgentRecord(botBId)!;
    const botBSummary = server.db.toAgentSummary(botBRec, true);
    const botBTail = (await client.getAgentTranscriptTail({ id: botBId })).entries;
    const incoming = botBTail.find((e) => e.kind === 'message' && Boolean((e as { fromAgent?: unknown }).fromAgent)) as {
      fromAgent: { id: string; name: string };
      content: string;
    };
    expect(incoming).toBeTruthy();
    expect(incoming.fromAgent.id).toBe('main');
    expect(incoming.content).toBe('Please review PR #42');
    // ReviewerBot also auto-replied in its triggered turn!
    expect(
      botBTail.some(
        (e) =>
          e.kind === 'send-message' &&
          String((e as { message?: { content?: string } }).message?.content).includes('Please review PR #42'),
      ),
    ).toBe(true);
    expect(botBSummary.lastMessagePreview).toBeTruthy();

    // Check explicit fromAgent-only summary when no subsequent reply exists
    const botC = await client.createAgent({ name: 'SilentPeer' });
    await server.kernel.tools.execute('main', ownerUserId, 'message_agent', {
      toAgentId: botC.agent.id,
      message: 'Direct handoff note',
      dispatchTurn: false,
    });
    const botCSummary = server.db.toAgentSummary(server.db.getAgentRecord(botC.agent.id)!, true);
    expect(botCSummary.lastMessagePreview).toBe('Direct handoff note');

    // 3. ReviewerBot replies back to main (without dispatching to keep sequence deterministic)
    const exec2 = await server.kernel.tools.execute(botBId, ownerUserId, 'message_agent', {
      toAgentId: 'main',
      message: 'LGTM on PR #42',
      dispatchTurn: false,
    });
    expect(exec2.isError).toBe(false);

    // 4. getAgentExchange returns chronological entries between main and ReviewerBot
    const exchange = (await client.request('POST', '/api/getAgentExchange', {
      body: { id: 'main', peerAgentId: botBId, limit: 50 },
    })) as {
      ok: boolean;
      agentId: string;
      peerAgentId: string;
      entries: Array<{ content: string; fromAgent?: { id: string }; toAgent?: { id: string } }>;
    };
    expect(exchange.ok).toBe(true);
    expect(exchange.entries).toHaveLength(2);
    expect(exchange.entries[0]!.content).toBe('Please review PR #42');
    expect(exchange.entries[0]!.toAgent?.id).toBe(botBId);
    expect(exchange.entries[1]!.content).toBe('LGTM on PR #42');
    expect(exchange.entries[1]!.fromAgent?.id).toBe(botBId);
  });
});
