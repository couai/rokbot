import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createHostServer, type HostServer } from '../src/server/app.js';

describe('load_skill id/name fallback lookup (#335)', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  async function setupHostWithSkill() {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-issue335-'));
    const server: HostServer = createHostServer({
      dataDir: tmpDir,
      port: 0,
      forceDemoLlm: true,
    });
    const admin = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
    await server.start(false);

    const now = Date.now();
    server.db.db
      .prepare(
        `INSERT INTO skills (id, agent_id, name, description, content, published_by_user_id, published, created_at_ms, updated_at_ms, version, author_type)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        'p-local-worker-dispatch-4a2d2969',
        'main',
        'Local Worker Dispatch',
        'Dispatch async worker tasks',
        '# Local Worker Dispatch\nRun tasks safely.',
        admin.id,
        1,
        now,
        now,
        1,
        'user',
      );

    cleanups.push(async () => {
      await server.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    return { server, adminUserId: admin.id };
  }

  it('loads a skill when its id is passed in the name argument', async () => {
    const { server, adminUserId } = await setupHostWithSkill();

    const byIdInName = await server.kernel.tools.execute('main', adminUserId, 'load_skill', {
      name: 'p-local-worker-dispatch-4a2d2969',
    });
    expect(byIdInName.isError).toBeFalsy();
    expect(byIdInName.output).toMatchObject({
      ok: true,
      id: 'p-local-worker-dispatch-4a2d2969',
      name: 'Local Worker Dispatch',
      content: '# Local Worker Dispatch\nRun tasks safely.',
    });
  });

  it('loads a skill by skillId, case-insensitive name, or name passed in skillId, and errors on missing skills', async () => {
    const { server, adminUserId } = await setupHostWithSkill();

    const bySkillId = await server.kernel.tools.execute('main', adminUserId, 'load_skill', {
      skillId: 'p-local-worker-dispatch-4a2d2969',
    });
    expect(bySkillId.isError).toBeFalsy();
    expect((bySkillId.output as { id?: string }).id).toBe('p-local-worker-dispatch-4a2d2969');

    const byName = await server.kernel.tools.execute('main', adminUserId, 'load_skill', {
      name: 'local worker dispatch',
    });
    expect(byName.isError).toBeFalsy();
    expect((byName.output as { id?: string }).id).toBe('p-local-worker-dispatch-4a2d2969');

    const byNameInSkillId = await server.kernel.tools.execute('main', adminUserId, 'load_skill', {
      skillId: 'Local Worker Dispatch',
    });
    expect(byNameInSkillId.isError).toBeFalsy();
    expect((byNameInSkillId.output as { id?: string }).id).toBe('p-local-worker-dispatch-4a2d2969');

    const missing = await server.kernel.tools.execute('main', adminUserId, 'load_skill', {
      name: 'does-not-exist',
    });
    expect(missing.isError).toBe(true);
    expect(missing.output).toEqual({ error: 'skill not found' });
  });
});
