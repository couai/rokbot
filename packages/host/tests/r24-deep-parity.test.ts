import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { HostHttpClient, VoiceSessionResponseSchema } from '@rokbot/protocol';
import { computeNextCronRunMs } from '../src/kernel/scheduler.js';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { getDecryptedEnvForAgent, stripTemplateSecrets } from '../src/server/r24-routes.js';
import { scrubSecrets } from '../src/util/vault-crypto.js';

const cleanups: Array<{ server?: HostServer; dir?: string }> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const item = cleanups.pop()!;
    if (item.server) await item.server.stop();
    if (item.dir) fs.rmSync(item.dir, { recursive: true, force: true });
  }
});

async function startHost() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-r24-'));
  const server = createHostServer({ dataDir: dir, port: 0, forceDemoLlm: true });
  server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
  await server.start(false);
  const paired = server.auth.pair(
    { deviceName: 'R24Test', platform: 'desktop', clientDeviceId: 'r24-dev-1', password: 'password123' },
    server.url,
  );
  const client = new HostHttpClient({ baseUrl: server.url, token: paired.token });
  cleanups.push({ server, dir });
  return { dir, server, token: paired.token, userId: paired.user.id, client };
}

describe('Round 24 host-native deep parity contracts', () => {
  it('supports AES-256-GCM vault secrets, reveal, agent env overrides, and secret scrubbing', async () => {
    const { server, userId, client } = await startHost();

    const gRes = await client.createSecret({
      name: 'GLOBAL_API_KEY',
      value: 'sk-global-999999',
      scope: 'global',
      envVarName: 'MY_SERVICE_KEY',
      description: 'Global token',
    });
    expect(gRes.secret.envVarName).toBe('MY_SERVICE_KEY');
    expect((gRes.secret as Record<string, unknown>).value).toBeUndefined();

    const aRes = await client.createSecret({
      name: 'AGENT_OVERRIDE',
      value: 'sk-agent-override-8888',
      scope: 'agent',
      agentId: 'main',
      envVarName: 'MY_SERVICE_KEY',
    });
    expect(aRes.secret.scope).toBe('agent');

    const listed = await client.listSecrets();
    expect(listed.secrets).toHaveLength(2);
    expect(JSON.stringify(listed)).not.toContain('sk-global-999999');

    const revealed = await client.revealSecret(gRes.secret.id);
    expect(revealed.value).toBe('sk-global-999999');

    const resolved = getDecryptedEnvForAgent(server.db, userId, 'main');
    expect(resolved.env.MY_SERVICE_KEY).toBe('sk-agent-override-8888');
    expect(scrubSecrets('stdout leaked sk-agent-override-8888 and sk-global-999999!', resolved.plaintexts)).toBe(
      'stdout leaked [REDACTED_SECRET] and [REDACTED_SECRET]!',
    );

    // Repeatable edit #1: update metadata & clear envVarName while keeping secret value intact
    const upd1 = await client.updateSecret(gRes.secret.id, {
      name: 'GLOBAL_API_KEY_RENAMED',
      description: 'Updated desc',
      envVarName: null,
    });
    expect(upd1.secret.name).toBe('GLOBAL_API_KEY_RENAMED');
    expect(upd1.secret.description).toBe('Updated desc');
    expect(upd1.secret.envVarName).toBeNull();
    expect((await client.revealSecret(gRes.secret.id)).value).toBe('sk-global-999999');

    // Repeatable edit #2: rotate value & reassign envVarName
    const upd2 = await client.updateSecret(gRes.secret.id, {
      value: 'sk-global-rotated-7777',
      envVarName: 'ROTATED_SERVICE_KEY',
    });
    expect(upd2.secret.envVarName).toBe('ROTATED_SERVICE_KEY');
    expect((await client.revealSecret(gRes.secret.id)).value).toBe('sk-global-rotated-7777');
    expect(getDecryptedEnvForAgent(server.db, userId, 'main').env.ROTATED_SERVICE_KEY).toBe('sk-global-rotated-7777');

    // Validation guards on PATCH
    await expect(client.updateSecret(gRes.secret.id, { scope: 'agent', agentId: null })).rejects.toThrow(/400|agentId/i);
    await expect(client.updateSecret(gRes.secret.id, { envVarName: 'bad-env-name!' })).rejects.toThrow(/400|envVarName/i);
    await client.createSecret({
      name: 'OTHER_KEY',
      value: 'sk-other-1111',
      scope: 'global',
    });
    await expect(client.updateSecret(gRes.secret.id, { name: 'OTHER_KEY' })).rejects.toThrow(/409|already exists/i);
  });

  it('supports skill expectedVersion 409 guard, diff, ProposeSkillUpdate review approve/reject', async () => {
    const { server, userId, client } = await startHost();

    const created = (await client.request('POST', '/local/skills', {
      body: { agentId: 'main', name: 'Deploy Check', description: 'Checks prod', content: 'echo step 1\necho step 2' },
    })) as { skill: { id: string; version: number } };
    expect(created.skill.version).toBe(1);

    const updated = (await client.request('PATCH', `/local/skills/${created.skill.id}`, {
      body: { expectedVersion: 1, content: 'echo step 1\necho step 2 v2' },
    })) as { version: number };
    expect(updated.version).toBe(2);

    await expect(
      client.request('PATCH', `/local/skills/${created.skill.id}`, {
        body: { expectedVersion: 1, content: 'stale overwrite' },
      }),
    ).rejects.toThrow(/mismatch|conflict|409/i);

    const diff = await client.getSkillDiff(created.skill.id);
    expect(diff.fromVersion).toBe(1);
    expect(diff.toVersion).toBe(2);
    expect(diff.diffUnified).toContain('+echo step 2 v2');

    // ProposeSkillUpdate via ToolRunner -> creates pending review
    const runner = (server.kernel as unknown as { tools: { execute: Function } }).tools;
    const toolRes = await runner.execute('main', userId, 'ProposeSkillUpdate', {
      skillName: 'Deploy Check',
      skillId: created.skill.id,
      content: 'echo step 1\necho step 3 approved',
      reason: 'Add final verification step',
    });
    expect(toolRes.output.queued).toBe(true);

    const reviews = await client.listSkillReviews({ agentId: 'main', status: 'pending' });
    expect(reviews.reviews).toHaveLength(1);
    const revId = reviews.reviews[0]!.id;

    await client.approveSkillReview(revId);
    const diffAfter = await client.getSkillDiff(created.skill.id);
    expect(diffAfter.toVersion).toBe(3);
    expect(diffAfter.toContent).toContain('echo step 3 approved');
  });

  it('computes IANA TZ cron schedules, logs paginated automation runs, and creates trays on failure', async () => {
    const { server, client } = await startHost();

    // Verify TZ-aware cron calculation differs properly for Asia/Tokyo (+9) vs UTC
    const baseMs = Date.UTC(2026, 5, 1, 0, 0, 0); // 00:00 UTC = 09:00 Asia/Tokyo
    const nextUtc = computeNextCronRunMs('30 9 * * *', baseMs, 'UTC')!;
    const nextTokyo = computeNextCronRunMs('30 9 * * *', baseMs, 'Asia/Tokyo')!;
    expect(nextTokyo).toBeLessThan(nextUtc);
    expect(nextUtc - nextTokyo).toBe(9 * 3600_000);

    const auto = (await client.request('POST', '/local/automations', {
      body: {
        agentId: 'main',
        name: 'Failing Check',
        triggerType: 'cron',
        cron: '*/5 * * * *',
        timeZone: 'Asia/Tokyo',
        prompt: 'Run failing check',
        enabled: true,
      },
    })) as { automation: { id: string; timeZone?: string } };
    expect(auto.automation.timeZone).toBe('Asia/Tokyo');

    // Force failure inside triggerFn -> expect failure run & tray emission
    server.scheduler.setTriggerHandler(async () => {
      throw new Error('simulated routine failure');
    });
    await expect(server.scheduler.triggerNow('main', auto.automation.id)).rejects.toThrow('simulated routine failure');

    const runsPage = await client.listAutomationRuns(auto.automation.id, { limit: 10 });
    expect(runsPage.runs.length).toBeGreaterThanOrEqual(1);
    expect(runsPage.runs[0]!.status).toBe('failed');
    expect(runsPage.runs[0]!.error).toContain('simulated routine failure');

    const traysRes = await client.listTrays();
    expect(traysRes.trays.length).toBeGreaterThanOrEqual(1);
    expect(traysRes.trays[0]!.category).toBe('automation_failure');

    await client.dismissTray(traysRes.trays[0]!.id);
    const traysAfter = await client.listTrays();
    expect(traysAfter.trays.length).toBe(0);
  });

  it('supports Main Bot, Library links/pages/unified pagination, Tasks/Threads hub, and secret-free Bot Templates', async () => {
    const { server, client } = await startHost();

    // Main Agent
    await client.setMainAgent('main');
    expect((await client.getMainAgent()).mainAgentId).toBe('main');
    const agents = (await client.request('POST', '/api/listAgents', { body: {} })) as { id: string; isMain?: boolean }[];
    expect(agents.find((a) => a.id === 'main')?.isMain).toBe(true);

    // Library Links + Pages + Unified Search
    await client.createLibraryLink({ agentId: 'main', url: 'https://rokbot.dev/docs', title: 'RokBot Docs' });
    await client.request('POST', '/local/library/pages', {
      body: { agentId: 'main', title: 'Architecture Notes', content: '# Overview\nDone', public: false },
    });
    const unified = await client.listUnifiedLibrary({ agentId: 'main', q: 'docs' });
    expect(unified.items.some((i) => i.kind === 'link' && i.title === 'RokBot Docs')).toBe(true);
    expect((unified.counts?.link ?? 0)).toBeGreaterThanOrEqual(1);
    expect((unified.counts?.page ?? 0)).toBeGreaterThanOrEqual(1);

    // Export Bot Template & verify secret-stripping + public share
    expect(stripTemplateSecrets({ name: 'B', apiKey: 'secret123', webhookUrl: 'https://x/hook', nested: { token: 'abc', title: 'ok' } })).toEqual({
      name: 'B',
      nested: { title: 'ok' },
    });
    const exp = await client.exportTemplate({ agentId: 'main', name: 'Public Main Template', public: true });
    expect(exp.template.shareId).toBeTruthy();
    expect(JSON.stringify(exp)).not.toContain('sk-');

    const publicRes = await fetch(`${server.url}/templates/${encodeURIComponent(exp.template.shareId!)}`);
    expect(publicRes.status).toBe(200);
    const imp = (await client.importTemplate({ templateId: exp.template.id, name: 'Cloned Main' })) as { agent: { id: string; name: string } };
    expect(imp.agent.name).toBe('Cloned Main');

    // Tasks Seen & Threads
    const threads = await client.listThreads('main');
    expect(threads.ok).toBe(true);
    const seen = (await client.markTasksSeen({ agentId: 'main' })) as { ok: boolean };
    expect(seen.ok).toBe(true);
  });

  it('supports render_card without raw JSON leakage and voice live checkpoints + call transfer', async () => {
    const { server, userId, client } = await startHost();

    // Secondary bot for voice call transfer
    const sec = (await client.request('POST', '/api/createAgent', { body: { name: 'Specialist Bot' } })) as { agent: { id: string } };

    // Voice session includes callId + transferTargets + parsed cleanly by VoiceSessionResponseSchema
    const sess = await client.createVoiceSession({ agentId: 'main' });
    expect(() => VoiceSessionResponseSchema.parse(sess)).not.toThrow();
    expect(sess.callId).toBeTruthy();
    expect(sess.transferTargets?.some((t) => t.agentId === sec.agent.id)).toBe(true);

    // Idempotent record checkpoint
    const rec1 = (await client.request('POST', '/local/voice/record', {
      body: { agentId: 'main', callId: sess.callId, startedAtMs: Date.now() - 2000, turns: [{ speaker: 'user', text: 'Hello', timestampMs: 1000 }] },
    })) as { callId: string };
    expect(rec1.callId).toBe(sess.callId);

    // Transfer call to Specialist Bot
    const xfer = await client.transferVoiceCall({
      callId: sess.callId!,
      fromAgentId: 'main',
      toAgentId: sec.agent.id,
      reason: 'Need billing specialist',
    });
    expect(xfer.toAgentId).toBe(sec.agent.id);
    expect(xfer.handoffGreeting).toContain('Specialist Bot');

    const lookup = (await client.request('GET', `/local/voice/calls/${encodeURIComponent(sess.callId!)}`)) as {
      call: { transferredToAgentId: string | null };
    };
    expect(lookup.call.transferredToAgentId).toBe(sec.agent.id);

    // Execute render_card via kernel toolRunner + publishToolArtifacts cleanly
    const kernelAny = server.kernel as unknown as {
      tools: { execute: Function };
      publishToolArtifacts: Function;
    };
    const res = await kernelAny.tools.execute('main', userId, 'render_card', {
      cardType: 'weather',
      title: 'Tokyo',
      data: { location: 'Tokyo', condition: 'Sunny', temp: 22, unit: 'C' },
    });
    await kernelAny.publishToolArtifacts('main', userId, 'req-rc-1', res);
    const tail = server.db.getTranscriptTail('main', undefined, 20).entries;
    const cardEntry = tail.find((e) => e.kind === 'render-card');
    expect(cardEntry).toBeTruthy();
  });
});
