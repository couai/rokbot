import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { HostHttpClient } from '@rokbot/protocol';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { evaluateSkillAblation } from '../src/kernel/skill-eval.js';

const servers: HostServer[] = [];
const tmpDirs: string[] = [];

afterEach(async () => {
  await Promise.allSettled(servers.splice(0).map((s) => s.stop()));
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function bootServer() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-668-'));
  tmpDirs.push(dataDir);
  const server = createHostServer({ dataDir, port: 0, forceDemoLlm: true, boxMode: 'host' });
  servers.push(server);
  const admin = server.auth.setupFirstRun({ username: 'admin', displayName: 'Admin', password: 'password123' });
  const { token: adminToken } = server.auth.login({ username: 'admin', password: 'password123', deviceName: 'Admin' });
  const member = server.auth.createUser({
    username: 'member668',
    displayName: 'Member',
    password: 'password123',
    role: 'member',
  });
  const { token: memberToken } = server.auth.login({ username: 'member668', password: 'password123', deviceName: 'Member' });
  await server.start(false);
  return { server, admin, adminToken, member, memberToken };
}

describe('Issue #668: Feedback loop (independent reviewer model + skill draft/ablation eval)', () => {
  it('warns & audits same-model review via message_agent(purpose="review"), clears warning with dedicated review-model, and enforces quota', async () => {
    const { server, admin, adminToken, member, memberToken } = await bootServer();

    // Configure two distinct profiles on a mock provider
    server.db.saveModelConfig(
      {
        version: 1,
        providers: [{ id: 'p-mock', name: 'Mock', apiFormat: 'openai', baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'sk-test' }],
        profiles: [
          { id: 'prof-builder', name: 'Builder', providerId: 'p-mock', model: 'model-a', contextWindowTokens: 128_000, summaryThresholdTokens: 100_000 },
          { id: 'prof-reviewer', name: 'Reviewer', providerId: 'p-mock', model: 'model-b', contextWindowTokens: 128_000, summaryThresholdTokens: 100_000 },
        ],
        defaultRoute: { profileId: 'prof-builder', effort: 'default', fallbacks: [] },
        botRoutes: {},
        botVoiceRoutes: {},
        botReviewRoutes: {},
        scenarioRoutes: {},
      },
      'ok',
      null,
    );

    const client = new HostHttpClient({ baseUrl: server.url, token: adminToken });
    const reviewer = (await client.createAgent({ name: 'ReviewerBot' })).agent;

    // 1. Same model review triggers warning + dual audit records
    const sameRes = await server.kernel.tools.execute('main', admin.id, 'message_agent', {
      toAgentId: reviewer.id,
      message: 'Please review this PR diff.',
      purpose: 'review',
      dispatchTurn: false,
    });
    expect(sameRes.isError).toBeFalsy();
    const sameOut = sameRes.output as { sameModelReview?: boolean; warning?: string };
    expect(sameOut.sameModelReview).toBe(true);
    expect(sameOut.warning).toContain('same model');

    const auditRow = server.db.db
      .prepare("SELECT decision, reason FROM auto_approve_audit WHERE tool_name = 'message_agent' ORDER BY decided_at_ms DESC LIMIT 1")
      .get() as { decision: string; reason: string } | undefined;
    expect(auditRow?.decision).toBe('allow');
    expect(auditRow?.reason).toContain('same-model review warning');

    const secRow = server.db.db
      .prepare("SELECT event_type FROM security_audit_logs WHERE event_type = 'review.same_model_warning' ORDER BY created_at_ms DESC LIMIT 1")
      .get() as { event_type: string } | undefined;
    expect(secRow?.event_type).toBe('review.same_model_warning');

    // 2. Assign independent review model via HTTP POST /local/agents/:id/review-model
    const setRevRes = await fetch(`${server.url}/local/agents/${reviewer.id}/review-model`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ profileId: 'prof-reviewer' }),
    });
    expect(setRevRes.status).toBe(200);

    const indepRes = await server.kernel.tools.execute('main', admin.id, 'message_agent', {
      toAgentId: reviewer.id,
      message: 'Please review second PR diff.',
      purpose: 'review',
      dispatchTurn: false,
    });
    const indepOut = indepRes.output as {
      sameModelReview?: boolean;
      warning?: string;
      reviewerModel?: { model: string };
    };
    expect(indepOut.sameModelReview).toBe(false);
    expect(indepOut.warning).toBeUndefined();
    expect(indepOut.reviewerModel?.model).toBe('model-b');

    // 3. Non-admin quota restriction applies to /review-model
    server.db.setUserQuota(member.id, { enabled: true, allowedProfileIds: ['prof-builder'] });
    const memberAgent = server.db.listAgentRecordsForUser(member.id, 'member')[0]!;
    const deniedQuotaRes = await fetch(`${server.url}/local/agents/${memberAgent.id}/review-model`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', authorization: `Bearer ${memberToken}` },
      body: JSON.stringify({ profileId: 'prof-reviewer' }),
    });
    expect(deniedQuotaRes.status).toBe(403);
  });

  it('isolates status="draft" skills while keeping legacy published=0 private skills active, runs read-only A/B ablation eval, and supports publish/discard', async () => {
    const { server, admin, adminToken } = await bootServer();
    const speaker = server.db.getAgentRecord('main')!;
    const now = Date.now();

    // Legacy private skill (published=0, default status='active') MUST remain visible!
    server.db.db
      .prepare(
        `INSERT INTO skills (id, agent_id, name, description, content, author_type, published_by_user_id, published, created_at_ms, updated_at_ms)
         VALUES ('sk-legacy', 'main', 'LegacyPrivate', 'Legacy private skill', '# Steps', 'user', ?, 0, ?, ?)`,
      )
      .run(admin.id, now, now);

    // New draft skill (status='draft') MUST be hidden from prompt assembly and load_skill!
    server.db.db
      .prepare(
        `INSERT INTO skills (id, agent_id, name, description, content, author_type, published_by_user_id, published, status, created_at_ms, updated_at_ms)
         VALUES ('sk-draft', 'main', 'DraftSkill', 'Pending evaluation skill', '# Draft Steps', 'teach', ?, 0, 'draft', ?, ?)`,
      )
      .run(admin.id, now, now);

    const assembledBefore = server.kernel.prompts.assemble({
      role: 'parent',
      speaker,
      conversation: speaker,
      userId: admin.id,
    });
    expect(assembledBefore.prompt).toContain('LegacyPrivate');
    expect(assembledBefore.prompt).not.toContain('DraftSkill');

    const loadDraft = await server.kernel.tools.execute('main', admin.id, 'load_skill', { skillId: 'sk-draft' });
    expect(loadDraft.isError).toBe(true);
    const loadLegacy = await server.kernel.tools.execute('main', admin.id, 'load_skill', { skillId: 'sk-legacy' });
    expect(loadLegacy.isError).toBeFalsy();

    // Seed a tool-using turn in transcript_entries for A/B replay
    server.db.appendTranscriptEntry('main', {
      kind: 'message',
      id: 'm-user-1',
      role: 'user',
      content: 'Summarize project notes',
      timestampMs: now - 1000,
    });
    server.db.appendTranscriptEntry('main', {
      kind: 'tool-call',
      id: 'tc-1',
      toolCallId: 'call-1',
      name: 'ListNotes',
      toolName: 'ListNotes',
      input: {},
      requestId: 'req-1',
      timestampMs: now - 500,
    });

    // Deny `DeleteNote` so ablation eval flags it in candidate output
    server.connectors.setBotToolPermissions('main', { tools: { DeleteNote: 'deny' } });

    const evalRes = await evaluateSkillAblation(
      {
        db: server.db,
        bus: server.bus,
        prompts: server.kernel.prompts,
        router: server.router,
        tools: server.kernel.tools,
        connectors: server.connectors,
      },
      {
        skillId: 'sk-draft',
        agentId: 'main',
        userId: admin.id,
        replayFn: async ({ variant, systemPrompt }) => {
          if (variant === 'baseline') {
            expect(systemPrompt).not.toContain('DraftSkill');
            return { toolCalls: ['ListNotes'], model: 'replay-mock' };
          }
          expect(systemPrompt).toContain('DraftSkill');
          return { toolCalls: ['ListNotes', 'WebSearch', 'DeleteNote'], model: 'replay-mock' };
        },
      },
    );

    expect(evalRes.status).toBe('completed');
    expect(evalRes.ran).toBe(1);
    expect(evalRes.baselineToolCalls).toBe(1);
    expect(evalRes.candidateToolCalls).toBe(3);
    expect(evalRes.toolCallsDelta).toBe(2);
    expect(evalRes.newTools).toEqual(['DeleteNote', 'WebSearch']);
    expect(evalRes.flagged).toEqual(['DeleteNote']);

    // Publish via POST /local/skills/:id/publish -> becomes visible in prompt & load_skill
    const pubRes = await fetch(`${server.url}/local/skills/sk-draft/publish`, {
      method: 'POST',
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(pubRes.status).toBe(200);
    const pubJson = (await pubRes.json()) as { skill: { status: string; eval?: { ran: number } } };
    expect(pubJson.skill.status).toBe('active');
    expect(pubJson.skill.eval?.ran).toBe(1);

    const assembledAfter = server.kernel.prompts.assemble({
      role: 'parent',
      speaker,
      conversation: speaker,
      userId: admin.id,
    });
    expect(assembledAfter.prompt).toContain('DraftSkill');
    const loadAfter = await server.kernel.tools.execute('main', admin.id, 'load_skill', { skillId: 'sk-draft' });
    expect(loadAfter.isError).toBeFalsy();
  });
});
