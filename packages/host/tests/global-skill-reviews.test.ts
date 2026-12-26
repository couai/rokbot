import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { afterEach, describe, expect, it } from 'vitest';
import { ADMIN_UI_PAGES_CAPABILITIES_JS } from '../src/server/admin-ui-pages-capabilities.js';
import { createHostServer, type HostServer } from '../src/server/app.js';

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

async function bootServer() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-global-skills-'));
  const server: HostServer = createHostServer({ dataDir: tmpDir, port: 0, forceDemoLlm: true });
  await server.start(false);
  const admin = server.auth.setupFirstRun({
    username: 'admin',
    displayName: 'Admin',
    password: 'admin-password-123',
  });
  const member = server.auth.createUser({
    username: 'alice',
    displayName: 'Alice',
    password: 'alice-password-123',
    role: 'member',
  });
  const memberToken = server.auth.login({
    username: 'alice',
    password: 'alice-password-123',
    deviceName: 'Alice Desk',
  }).token;
  const adminLoginRes = await fetch(`${server.url}/admin/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-rokbot-csrf': '1' },
    body: JSON.stringify({ username: 'admin', password: 'admin-password-123' }),
  });
  const adminCookie = (adminLoginRes.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
  const memberAgentId = server.db.listAgentRecordsForUser(member.id, 'member')[0]!.id;
  cleanups.push(async () => {
    await server.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
  return { server, admin, member, memberToken, adminCookie, memberAgentId };
}

describe('Issue #357: global shared skills in ProposeSkillUpdate and Admin review UI', () => {
  it('matches published global skills, blocks member approval, and updates in place on admin approval', async () => {
    const { server, member, memberToken, adminCookie, memberAgentId } = await bootServer();
    const now = Date.now();

    server.db.db
      .prepare(
        `INSERT INTO skills (id, agent_id, name, description, content, published, version, created_at_ms, updated_at_ms)
         VALUES (?, NULL, ?, ?, ?, 1, 1, ?, ?)`,
      )
      .run('global-pub-1', 'Shared Runbook', 'Global ops guide', 'v1 global instructions', now, now);

    server.db.db
      .prepare(
        `INSERT INTO skills (id, agent_id, name, description, content, published, version, created_at_ms, updated_at_ms)
         VALUES (?, NULL, ?, ?, ?, 0, 1, ?, ?)`,
      )
      .run('global-unpub-1', 'Hidden Global Draft', 'Internal draft', 'secret draft content', now, now);

    const runner = (server.kernel as unknown as { tools: { execute: Function } }).tools;

    // 1. Propose by name against published global skill
    const byName = await runner.execute(memberAgentId, member.id, 'ProposeSkillUpdate', {
      skillName: 'Shared Runbook',
      content: 'v2 global instructions',
      reason: 'Clarify rollback step',
    });
    expect(byName.output.ok).toBe(true);
    expect(byName.output.skillId).toBe('global-pub-1');
    expect(byName.output.scope).toBe('global');
    expect(byName.output.requiresAdminApproval).toBe(true);

    // 2. Propose by explicit skillId against published global skill
    const byId = await runner.execute(memberAgentId, member.id, 'ProposeSkillUpdate', {
      skillId: 'global-pub-1',
      skillName: 'Shared Runbook',
      content: 'v3 global draft',
      reason: 'Add verification note',
    });
    expect(byId.output.skillId).toBe('global-pub-1');
    expect(byId.output.scope).toBe('global');

    // 3. Non-admin member cannot match unpublished global skills
    const unpub = await runner.execute(memberAgentId, member.id, 'ProposeSkillUpdate', {
      skillId: 'global-unpub-1',
      skillName: 'Hidden Global Draft',
      content: 'overwrite attempt',
    });
    expect(unpub.output.skillId).toBeNull();
    expect(unpub.output.scope).toBe('agent');

    // 4. Member gets 403 when trying to approve a global skill proposal
    const memberApprove = await fetch(
      `${server.url}/local/skills/reviews/${encodeURIComponent(byName.output.reviewId)}/approve`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${memberToken}` },
      },
    );
    expect(memberApprove.status).toBe(403);

    // Verify global skill was NOT modified
    const beforeRow = server.db.db.prepare('SELECT content, version, agent_id, published FROM skills WHERE id = ?').get('global-pub-1') as {
      content: string;
      version: number;
      agent_id: string | null;
      published: number;
    };
    expect(beforeRow.content).toBe('v1 global instructions');
    expect(beforeRow.version).toBe(1);

    // 5. Admin lists pending reviews with global scope metadata
    const listRes = await fetch(`${server.url}/admin/api/skills/reviews?status=pending`, {
      headers: { Cookie: adminCookie },
    });
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as {
      ok: boolean;
      reviews: Array<{ id: string; skillId: string | null; isGlobal: boolean; scope: string; previousContent: string }>;
    };
    expect(listJson.ok).toBe(true);
    const targetRev = listJson.reviews.find((r) => r.id === byName.output.reviewId);
    expect(targetRev?.skillId).toBe('global-pub-1');
    expect(targetRev?.isGlobal).toBe(true);
    expect(targetRev?.scope).toBe('global');
    expect(targetRev?.previousContent).toBe('v1 global instructions');

    // 6. Admin approves via /admin/api/skills/reviews/:id/approve -> updates global skill in place without duplicate
    const approveRes = await fetch(
      `${server.url}/admin/api/skills/reviews/${encodeURIComponent(byName.output.reviewId)}/approve`,
      {
        method: 'POST',
        headers: { Cookie: adminCookie, 'x-rokbot-csrf': '1' },
      },
    );
    expect(approveRes.status).toBe(200);
    const approveJson = (await approveRes.json()) as { ok: boolean; review: { status: string; isGlobal: boolean } };
    expect(approveJson.review.status).toBe('approved');
    expect(approveJson.review.isGlobal).toBe(true);

    const matchingSkills = server.db.db
      .prepare('SELECT id, agent_id, content, version, published FROM skills WHERE name = ?')
      .all('Shared Runbook') as Array<{ id: string; agent_id: string | null; content: string; version: number; published: number }>;
    expect(matchingSkills).toHaveLength(1);
    expect(matchingSkills[0]!.id).toBe('global-pub-1');
    expect(matchingSkills[0]!.agent_id).toBeNull();
    expect(matchingSkills[0]!.published).toBe(1);
    expect(matchingSkills[0]!.version).toBe(2);
    expect(matchingSkills[0]!.content).toBe('v2 global instructions');

    // 7. Admin rejects second review and edits global skill via PATCH /admin/api/skills/:id
    const rejectRes = await fetch(
      `${server.url}/admin/api/skills/reviews/${encodeURIComponent(byId.output.reviewId)}/reject`,
      {
        method: 'POST',
        headers: { Cookie: adminCookie, 'x-rokbot-csrf': '1' },
      },
    );
    expect(rejectRes.status).toBe(200);
    expect(((await rejectRes.json()) as { review: { status: string } }).review.status).toBe('rejected');

    const patchRes = await fetch(`${server.url}/admin/api/skills/global-pub-1`, {
      method: 'PATCH',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json', 'x-rokbot-csrf': '1' },
      body: JSON.stringify({
        name: 'Shared Runbook',
        description: 'Updated global description',
        content: 'v3 admin edited instructions',
        published: true,
      }),
    });
    expect(patchRes.status).toBe(200);
    const patchJson = (await patchRes.json()) as { skill: { version: number; content: string; description: string } };
    expect(patchJson.skill.version).toBe(3);
    expect(patchJson.skill.description).toBe('Updated global description');
    expect(patchJson.skill.content).toBe('v3 admin edited instructions');
  });

  it('compiles Admin UI capabilities JS and includes skill edit and pending review queue controls', () => {
    expect(() => new vm.Script(ADMIN_UI_PAGES_CAPABILITIES_JS)).not.toThrow();
    expect(ADMIN_UI_PAGES_CAPABILITIES_JS).toContain('data-skill-edit=');
    expect(ADMIN_UI_PAGES_CAPABILITIES_JS).toContain('data-skill-review-diff=');
    expect(ADMIN_UI_PAGES_CAPABILITIES_JS).toContain('data-skill-review-approve=');
    expect(ADMIN_UI_PAGES_CAPABILITIES_JS).toContain('data-skill-review-reject=');
    expect(ADMIN_UI_PAGES_CAPABILITIES_JS).toContain('/skills/reviews?status=pending');
  });
});
