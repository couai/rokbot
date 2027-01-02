import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { afterEach, describe, expect, it } from 'vitest';
import { estimateTextTokens } from '../src/kernel/engine/context-cache-tracker.js';
import {
  buildBasePromptForRole,
  buildRokBotAppUiDirective,
  CUA_DRIVER_BACKGROUND_PLAYBOOK_ZH,
  DESKTOP_CUA_PLAYBOOK_ZH,
  GROUP_CHAT_RULES_SECTION_ZH,
  LOCAL_MODEL_IDENTITY_PROMPT_LINE_ZH,
  PromptAssembler,
  PromptSettingsStore,
  taskProgressDirective,
} from '../src/kernel/prompt-assembler.js';
import { ADMIN_HTML } from '../src/server/admin-ui.js';
import { createHostServer, type HostServer } from '../src/server/app.js';

const cleanups: Array<{ server?: HostServer; dir?: string }> = [];

afterEach(async () => {
  delete process.env.ROKBOT_PROMPT_LOCALE;
  while (cleanups.length > 0) {
    const item = cleanups.pop()!;
    if (item.server) await item.server.stop();
    if (item.dir) fs.rmSync(item.dir, { recursive: true, force: true });
  }
});

async function startHost() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-bug7-'));
  const server = createHostServer({ dataDir: dir, port: 0, forceDemoLlm: true });
  const setup = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
  await server.start(false);
  cleanups.push({ server, dir });
  return { dir, server, userId: setup.id };
}

describe('issue #507 Bug 7: compact Chinese base prompt, upgrade-resilient overrides & Admin UI', () => {
  it('provides compact Chinese base prompt with on-demand rokbot-app-ui stub retaining core tools and security guardrails', async () => {
    const zhParent = buildBasePromptForRole('parent', undefined, { locale: 'zh' });
    const zhTok = estimateTextTokens(zhParent);
    expect(zhParent.length).toBeLessThan(5_800);
    expect(zhTok).toBeLessThan(4_600);
    expect(zhParent).toContain('load_skill({ skillId: "rokbot-app-ui" })');
    expect(zhParent).not.toContain('rokbot://app/v1/settings/models');
    expect(zhParent).not.toContain('rokbot://app/v1/settings/appearance');

    for (const marker of [
      'rokbot-app-ui',
      'request_connector_auth',
      'SendToUser',
      'render_card',
      'render_pdf',
      'canvas_create',
      'box_exec',
      'box_edit_file',
      'box_browser_navigate',
      'oasis_browse',
      'ToolSearch',
      'CreateAgent',
      'CreateRoutine',
      'UpdateMemory',
      'vault_list_secrets',
      'rokbot-office',
      'rokbot-stealth',
      '(no reply needed)',
      'NO_REPLY',
      'kickstart: false',
      'draft-message',
      'summary',
      'comparison',
      'steps',
      'callout',
      'bento',
      'html-card',
      'Shadow DOM',
      'Oasis',
      'spotlight',
      'Auto-review',
    ]) {
      expect(zhParent, `missing marker ${marker}`).toContain(marker);
    }

    const enParent = buildBasePromptForRole('parent', undefined, { locale: 'en' });
    expect(Buffer.byteLength(enParent, 'utf8')).toBeLessThanOrEqual(9_500);
    for (const marker of ['summary', 'comparison', 'steps', 'callout', 'bento', 'html-card', 'render_card', 'canvas_create']) {
      expect(enParent, `missing EN marker ${marker}`).toContain(marker);
    }

    const zhUiDirective = buildRokBotAppUiDirective(undefined, { locale: 'zh' });
    for (const section of [
      'models',
      'usage',
      'appearance',
      'suggestions',
      'proactive',
      'computers',
      'connectors',
      'autoreview',
      'diagnostics',
      'updates',
      'about',
      'account',
    ]) {
      expect(zhUiDirective, `missing settings/${section}`).toContain(`rokbot://app/v1/settings/${section}`);
    }
    for (const link of [
      'sand-skill:list',
      'rokbot://app/v1/connectors?tab=catalog',
      'rokbot://app/v1/connectors?tab=cua',
      'rokbot://app/v1/connectors?tab=accounts',
      'rokbot://app/v1/connectors?tab=permissions',
      '/admin/#/models',
      '/admin/#/media',
    ]) {
      expect(zhUiDirective, `missing link ${link}`).toContain(link);
    }

    const zhUiWithUrl = buildRokBotAppUiDirective('https://bot.example.com', { locale: 'zh' });
    expect(zhUiWithUrl).toContain('https://bot.example.com/admin/#/models');
    expect(zhUiWithUrl).toContain('https://bot.example.com/admin/#/media');

    const zhUiNoBox = buildRokBotAppUiDirective(undefined, { boxMode: 'none', locale: 'zh' });
    expect(zhUiNoBox).not.toContain('rokbot://app/v1/computer/<agentId>');
    expect(zhUiNoBox).toContain('rokbot://app/v1/voice/<agentId>');

    // Live built-in read-only skill honors locale, publicUrl, boxMode, alias lookup, and rejects writes/deletes/reviews
    const { server, userId } = await startHost();
    server.kernel.prompts.settingsStore.setLocale('zh');
    server.db.setHostSettings(userId, 'admin', { publicUrl: 'https://live.example.com' });
    const prevBoxMode = process.env.ROKBOT_BOX_MODE;
    process.env.ROKBOT_BOX_MODE = 'none';
    try {
      const res = await server.kernel.tools.execute('main', userId, 'load_skill', { skillId: 'rokbot-app-ui' });
      expect(res.isError).toBeFalsy();
      const out = res.output as { ok: boolean; readOnly: boolean; builtin: boolean; locale: string; boxMode: string; content: string };
      expect(out.ok).toBe(true);
      expect(out.readOnly).toBe(true);
      expect(out.builtin).toBe(true);
      expect(out.locale).toBe('zh');
      expect(out.content).toContain('https://live.example.com/admin/#/models');
      expect(out.content).toContain('https://live.example.com/admin/#/media');
      expect(out.content).not.toContain('rokbot://app/v1/computer/<agentId>');
      expect(out.content).toContain('rokbot://app/v1/voice/<agentId>');
      expect(out.content).toContain('`main`');

      const aliasRes = await server.kernel.tools.execute('main', userId, 'load_skill', { name: 'app-ui' });
      expect(aliasRes.isError).toBeFalsy();
      expect((aliasRes.output as { id?: string }).id).toBe('rokbot-app-ui');

      const updRes = await server.kernel.tools.execute('main', userId, 'UpdateSkill', {
        id: 'rokbot-app-ui',
        name: 'rokbot-app-ui',
        content: 'tampered',
      });
      expect(updRes.isError).toBe(true);

      const delRes = await server.kernel.tools.execute('main', userId, 'DeleteSkill', {
        skillId: 'rokbot-app-ui',
      });
      expect(delRes.isError).toBe(true);

      const propRes = await server.kernel.tools.execute('main', userId, 'ProposeSkillUpdate', {
        skillId: 'rokbot-app-ui',
        skillName: 'rokbot-app-ui',
        content: 'tampered',
      });
      expect(propRes.isError).toBe(true);
    } finally {
      if (prevBoxMode === undefined) delete process.env.ROKBOT_BOX_MODE;
      else process.env.ROKBOT_BOX_MODE = prevBoxMode;
    }
  });

  it('adapts Chinese base prompts accurately across host and none modes and uses Chinese cohort directives', async () => {
    const zhHostGui = buildBasePromptForRole('parent', { boxMode: 'host', boxGuiAvailable: true, boxWorkspaceRoot: '/tmp/ws' }, { locale: 'zh' });
    expect(zhHostGui).toContain('boxMode=host');
    expect(zhHostGui).toContain('/tmp/ws');
    expect(zhHostGui).not.toContain('rokbot-office');
    expect(zhHostGui).not.toContain('rokbot-stealth');

    const zhNone = buildBasePromptForRole('parent', { boxMode: 'none' }, { locale: 'zh' });
    expect(zhNone).toContain('boxMode=none');
    expect(zhNone).not.toContain('rokbot-office');
    expect(zhNone).not.toContain('rokbot-stealth');
    expect(zhNone).not.toContain('云电脑与精确改码');

    const zhCuHost = buildBasePromptForRole('computerUse', { boxMode: 'host', boxGuiAvailable: true }, { locale: 'zh' });
    expect(zhCuHost).toContain(DESKTOP_CUA_PLAYBOOK_ZH);
    const zhBuNone = buildBasePromptForRole('browserUse', { boxMode: 'none' }, { locale: 'zh' });
    expect(zhBuNone).toContain('boxMode=none');

    const { server, userId } = await startHost();
    const agent = server.db.getAgentRecord('main')!;
    const assembler = new PromptAssembler(server.db);

    const assembled1 = assembler.assemble({
      role: 'parent',
      locale: 'zh',
      speaker: agent,
      conversation: agent,
      userId,
      isGroup: true,
      boxMode: 'host',
      boxGuiAvailable: true,
      cuaAvailable: true,
      tryCuaDriverAvailable: true,
    });
    const assembled2 = assembler.assemble({
      role: 'parent',
      locale: 'zh',
      speaker: agent,
      conversation: agent,
      userId,
      isGroup: true,
      boxMode: 'host',
      boxGuiAvailable: true,
      cuaAvailable: true,
      tryCuaDriverAvailable: true,
    });
    expect(assembled1.staticDigest).toBe(assembled2.staticDigest);
    expect(assembled1.prompt).toContain(DESKTOP_CUA_PLAYBOOK_ZH);
    expect(assembled1.prompt).toContain(CUA_DRIVER_BACKGROUND_PLAYBOOK_ZH);
    expect(assembled1.prompt).toContain(LOCAL_MODEL_IDENTITY_PROMPT_LINE_ZH);
    expect(assembled1.prompt).toContain(taskProgressDirective('zh'));
    expect(assembled1.prompt).toContain(GROUP_CHAT_RULES_SECTION_ZH);
  });

  it('keeps role-based custom overrides across upstream digest changes, warns on missing guardrails, and supports undo/reset', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-bug7-store-'));
    cleanups.push({ dir });
    const store = new PromptSettingsStore(dir);

    // Default locale falls back to ROKBOT_PROMPT_LOCALE when unset
    process.env.ROKBOT_PROMPT_LOCALE = 'zh';
    expect(store.getLocale()).toBe('zh');
    store.setLocale('en');
    expect(store.getLocale()).toBe('en');

    // Save custom override with missing guardrails -> non-blocking warnings returned
    const saved = store.save('parent', { content: 'You are RokBot Custom.\nBe concise.' });
    expect(saved.modified).toBe(true);
    expect(saved.revision).toBe(1);
    expect(saved.warnings.length).toBeGreaterThanOrEqual(2);

    // Simulate upstream template upgrade by changing basedOnDigest in prompt-settings.json
    const raw = JSON.parse(fs.readFileSync(store.settingsPath, 'utf8')) as {
      roleOverrides: { parent: { basedOnDigest: string } };
    };
    raw.roleOverrides.parent.basedOnDigest = '0000000000000000000000000000000000000000000000000000000000000000';
    fs.writeFileSync(store.settingsPath, JSON.stringify(raw, null, 2), 'utf8');

    const active = store.getActiveBasePrompt('parent');
    expect(active.content).toBe('You are RokBot Custom.\nBe concise.');
    expect(active.modified).toBe(true);
    expect(active.upstreamUpdated).toBe(true);

    // Restore original clears modified while keeping previous revision for undo
    const reset = store.save('parent', { restore: 'original' });
    expect(reset.modified).toBe(false);
    expect(reset.previous?.content).toBe('You are RokBot Custom.\nBe concise.');

    // Undo reset via restore: 'previous'
    const undone = store.save('parent', { restore: 'previous' });
    expect(undone.modified).toBe(true);
    expect(undone.content).toBe('You are RokBot Custom.\nBe concise.');

    // Legacy hash-based lookup remains readable
    const listed = store.list().find((p) => p.role === 'parent')!;
    const fetchedById = store.get(listed.id);
    expect(fetchedById.content).toBe('You are RokBot Custom.\nBe concise.');
  });

  it('exposes /admin/api/prompts endpoints and renders valid Admin UI prompt editor markup', async () => {
    const { server } = await startHost();
    const loginRes = await fetch(`${server.url}/admin/api/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-rokbot-csrf': '1' },
      body: JSON.stringify({ username: 'admin', password: 'password123' }),
    });
    expect(loginRes.status).toBe(200);
    const cookie = loginRes.headers.get('set-cookie')?.split(';')[0] ?? '';

    const list1 = await fetch(`${server.url}/admin/api/prompts`, {
      headers: { Cookie: cookie, 'x-rokbot-csrf': '1' },
    });
    expect(list1.status).toBe(200);
    const list1Json = (await list1.json()) as { ok: boolean; locale: string; prompts: Array<{ role: string }> };
    expect(list1Json.ok).toBe(true);
    expect(list1Json.locale).toBe('en');
    expect(list1Json.prompts.length).toBe(5);

    const setZh = await fetch(`${server.url}/admin/api/prompts/locale`, {
      method: 'PUT',
      headers: { Cookie: cookie, 'x-rokbot-csrf': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ locale: 'zh' }),
    });
    expect(setZh.status).toBe(200);
    const setZhJson = (await setZh.json()) as { locale: string; prompts: Array<{ role: string; charCount: number }> };
    expect(setZhJson.locale).toBe('zh');
    const zhParentMeta = setZhJson.prompts.find((p) => p.role === 'parent')!;
    expect(zhParentMeta.charCount).toBeLessThan(5_800);

    const getDetail = await fetch(`${server.url}/admin/api/prompts/parent?includePresets=1`, {
      headers: { Cookie: cookie, 'x-rokbot-csrf': '1' },
    });
    expect(getDetail.status).toBe(200);
    const detailJson = (await getDetail.json()) as { presets?: { en?: string; zh?: string } };
    expect(detailJson.presets?.en).toContain('You are RokBot');
    expect(detailJson.presets?.zh).toContain('你是 RokBot');

    const badLocale = await fetch(`${server.url}/admin/api/prompts/locale`, {
      method: 'PUT',
      headers: { Cookie: cookie, 'x-rokbot-csrf': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ locale: 'fr' }),
    });
    expect(badLocale.status).toBe(400);

    // Admin UI includes prompt card controls and all inline scripts parse cleanly
    expect(ADMIN_HTML).toContain('systemPromptsCard');
    expect(ADMIN_HTML).toContain('promptLocaleSelect');
    expect(ADMIN_HTML).toContain('togglePromptEditorBtn');
    expect(ADMIN_HTML).toContain('/prompts/locale');
    const re = /<script\b[^>]*>([\s\S]*?)<\/script>/gi;
    let m: RegExpExecArray | null;
    while ((m = re.exec(ADMIN_HTML)) !== null) {
      expect(() => new vm.Script(m![1] ?? '')).not.toThrow();
    }
  });
});
