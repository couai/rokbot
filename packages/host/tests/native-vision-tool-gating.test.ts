import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  inferModelVisionCapability,
  modelSupportsNativeVision,
} from '../src/kernel/model-catalog.js';
import { parseModelsDevPayload, resolveModelReference } from '../src/kernel/model-pricing.js';
import { isRedundantExternalVisionTool } from '../src/kernel/tools.js';
import { createHostServer, type HostServer } from '../src/server/app.js';

describe('native vision detection & external vision tool gating', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it('captures inputModalities from models.dev payload and resolves them in resolveModelReference', () => {
    const parsed = parseModelsDevPayload({
      openai: {
        models: {
          'gpt-5.4': {
            id: 'gpt-5.4',
            cost: { input: 2.5, output: 15 },
            limit: { context: 1050000, output: 128000 },
            modalities: { input: ['text', 'image'], output: ['text'] },
          },
        },
      },
      deepseek: {
        models: {
          'deepseek-chat': {
            id: 'deepseek-chat',
            cost: { input: 0.27, output: 1.1 },
            limit: { context: 128000, output: 8192 },
            modalities: { input: ['text'], output: ['text'] },
          },
        },
      },
      customonly: {
        models: {
          'my-vision-only-entry': {
            id: 'my-vision-only-entry',
            modalities: { input: ['text', 'IMAGE'] },
          },
        },
      },
    });

    expect(parsed.entries['openai/gpt-5.4']?.inputModalities).toEqual(['text', 'image']);
    expect(parsed.entries['deepseek/deepseek-chat']?.inputModalities).toEqual(['text']);
    expect(parsed.entries['my-vision-only-entry']?.inputModalities).toEqual(['text', 'image']);

    const ref = resolveModelReference('gpt-5.4', {
      mdCache: {
        version: 1,
        fetchedAtMs: Date.now(),
        providerCount: 2,
        modelCount: 3,
        entries: parsed.entries,
      },
    });
    expect(ref.inputModalities).toEqual(['text', 'image']);
  });

  it('classifies native vision, text-only, and unknown models accurately', () => {
    // Explicit inputModalities always win
    expect(inferModelVisionCapability('custom-model-x', { inputModalities: ['text', 'image'] })).toBe('supported');
    expect(inferModelVisionCapability('gpt-5.4', { inputModalities: ['text'] })).toBe('unsupported');
    expect(modelSupportsNativeVision('custom-model-x', { inputModalities: ['vision'] })).toBe(true);

    // Known native vision models
    for (const m of [
      'claude-sonnet-4-6',
      'anthropic/claude-opus-4.5',
      'gpt-4o',
      'openai/gpt-5.4',
      'gpt-4.1-mini',
      'o3',
      'o4-mini',
      'gemini-2.5-pro',
      'google/gemini-2.5-flash:free',
      'grok-4',
      'qwen2.5-vl-72b',
      'qwen3.5-plus',
      'kimi-k2.5',
      'glm-4.5v',
      'llama-4-maverick',
      'doubao-seed-1.6',
      'mistral-small-3.1',
    ]) {
      expect(inferModelVisionCapability(m), m).toBe('supported');
      expect(modelSupportsNativeVision(m), m).toBe(true);
    }

    // Known text-only models
    for (const m of [
      'rokbot-demo-1',
      'demo',
      'deepseek-chat',
      'deepseek/deepseek-v3.2',
      'deepseek-r1',
      'o1-mini',
      'o3-mini',
      'gpt-3.5-turbo',
      'codestral-latest',
      'qwen3-coder-plus',
      'glm-4-flash',
      'glm-4.5',
      'kimi-k2-0905',
      'minimax-m2.5',
    ]) {
      expect(inferModelVisionCapability(m), m).toBe('unsupported');
      expect(modelSupportsNativeVision(m), m).toBe(false);
    }

    // Unknown custom models default to unknown (false -> keep external vision tools)
    expect(inferModelVisionCapability('acme-custom-llm-v9')).toBe('unknown');
    expect(modelSupportsNativeVision('acme-custom-llm-v9')).toBe(false);
  });

  it('detects redundant external vision tools without hiding generation/screenshot/admin tools', () => {
    expect(isRedundantExternalVisionTool({ name: 'understand_image' })).toBe(true);
    expect(isRedundantExternalVisionTool({ name: 'analyze_image' })).toBe(true);
    expect(isRedundantExternalVisionTool({ name: 'describe_image' })).toBe(true);
    expect(isRedundantExternalVisionTool({ name: 'ocr_image' })).toBe(true);
    expect(isRedundantExternalVisionTool({ name: 'extract_text_from_screenshot' })).toBe(true);
    expect(isRedundantExternalVisionTool({ name: 'diagnose_error_screenshot' })).toBe(true);
    expect(isRedundantExternalVisionTool({ name: 'magpie_vision' })).toBe(true);
    expect(
      isRedundantExternalVisionTool(
        { name: 'analyze', description: 'Analyze image via gateway' },
        { id: 'magpie-vision', name: 'Magpie 识图' },
      ),
    ).toBe(true);
    expect(
      isRedundantExternalVisionTool(
        { name: 'vision', description: 'Describe an image' },
        { id: 'conn-1', name: 'Magpie 识图' },
      ),
    ).toBe(true);

    // Exclusions: non-recognition tools must NOT be filtered
    expect(isRedundantExternalVisionTool({ name: 'GenerateImage' })).toBe(false);
    expect(isRedundantExternalVisionTool({ name: 'generate_image' })).toBe(false);
    expect(isRedundantExternalVisionTool({ name: 'edit_image' })).toBe(false);
    expect(isRedundantExternalVisionTool({ name: 'search_images' })).toBe(false);
    expect(isRedundantExternalVisionTool({ name: 'computer_observe' })).toBe(false);
    expect(isRedundantExternalVisionTool({ name: 'box_screenshot' })).toBe(false);
    expect(isRedundantExternalVisionTool({ name: 'send_file' })).toBe(false);
    expect(
      isRedundantExternalVisionTool(
        { name: 'list_models', description: 'List available models' },
        { id: 'magpie-vision', name: 'Magpie 识图' },
      ),
    ).toBe(false);
  });

  it('hides Magpie 识图 connector tools & adds native-vision directive for vision models, keeps them for text-only models', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-vision-gate-'));
    const server: HostServer = createHostServer({ dataDir: tmpDir, port: 0, forceDemoLlm: false });
    server.auth.setupFirstRun({ username: 'admin', password: 'admin-password-123' });
    await server.start(false);
    cleanups.push(async () => {
      await server.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const admin = server.db.getUserByUsername('admin')!;
    const agent = server.db.listAgentRecordsForUser(admin.id, 'admin')[0]!;

    // Seed Magpie 识图 connector + normal GitHub connector
    server.db.db
      .prepare(
        `INSERT INTO connectors (id, name, kind, category, url, enabled, status, tools_json, config_json, auth_json, created_at_ms, updated_at_ms)
         VALUES (?, ?, ?, ?, ?, 1, 'connected', ?, '{}', '{}', ?, ?)`,
      )
      .run(
        'magpie-vision',
        'Magpie 识图',
        'mcp-http',
        'custom',
        'http://127.0.0.1:9999/mcp',
        JSON.stringify([
          { name: 'analyze', description: 'Analyze an image URL or base64', inputSchema: { type: 'object', properties: {} } },
          { name: 'understand_image', description: 'Understand image', inputSchema: { type: 'object', properties: {} } },
        ]),
        Date.now(),
        Date.now(),
      );

    server.db.db
      .prepare(
        `INSERT INTO connectors (id, name, kind, category, url, enabled, status, tools_json, config_json, auth_json, created_at_ms, updated_at_ms)
         VALUES (?, ?, ?, ?, ?, 1, 'connected', ?, '{}', '{}', ?, ?)`,
      )
      .run(
        'github-test',
        'GitHub',
        'mcp-http',
        'dev',
        'http://127.0.0.1:9998/mcp',
        JSON.stringify([
          { name: 'list_pull_requests', description: 'List pull requests', inputSchema: { type: 'object', properties: {} } },
        ]),
        Date.now(),
        Date.now(),
      );

    // 1. Vision-capable model route (claude-sonnet-4-6)
    server.db.mutateModelConfig((cfg) => ({
      config: {
        ...cfg,
        providers: [
          ...cfg.providers,
          {
            id: 'prov-anthropic-test',
            name: 'Anthropic Test',
            apiFormat: 'anthropic',
            baseUrl: 'https://api.anthropic.com',
            apiKey: 'sk-ant-test',
            enabled: true,
          },
        ],
        profiles: [
          ...cfg.profiles,
          {
            id: 'prof-claude-vision',
            name: 'Claude Sonnet 4.6',
            providerId: 'prov-anthropic-test',
            model: 'claude-sonnet-4-6',
          },
        ],
        defaultRoute: { profileId: 'prof-claude-vision', effort: 'default', fallbacks: [] },
      },
    }));

    const visionCand = server.router.resolveCandidates(agent.id)[0]!;
    expect(visionCand.model).toBe('claude-sonnet-4-6');
    expect(visionCand.supportsVision).toBe(true);

    const visionTools = server.kernel.tools.getToolsForAgent(agent.id, {
      conversationAgentId: agent.id,
      userId: admin.id,
      modelSupportsVision: true,
    });
    const visionNames = visionTools.map((t) => t.name);
    expect(visionNames).not.toContain('analyze');
    expect(visionNames).not.toContain('understand_image');
    expect(visionNames).toContain('list_pull_requests');

    const visionPrompt = server.kernel.prompts.assemble({
      role: 'parent',
      speaker: agent,
      conversation: agent,
      userId: admin.id,
      modelSupportsVision: true,
    }).prompt;
    expect(visionPrompt).toContain('Native multimodal vision');

    // 2. Text-only model route (deepseek-chat)
    server.db.mutateModelConfig((cfg) => ({
      config: {
        ...cfg,
        providers: [
          ...cfg.providers,
          {
            id: 'prov-deepseek-test',
            name: 'DeepSeek Test',
            apiFormat: 'openai',
            baseUrl: 'https://api.deepseek.com/v1',
            apiKey: 'sk-ds-test',
            enabled: true,
          },
        ],
        profiles: [
          ...cfg.profiles,
          {
            id: 'prof-ds-text',
            name: 'DeepSeek Chat',
            providerId: 'prov-deepseek-test',
            model: 'deepseek-chat',
          },
        ],
        defaultRoute: { profileId: 'prof-ds-text', effort: 'default', fallbacks: [] },
      },
    }));

    const textCand = server.router.resolveCandidates(agent.id)[0]!;
    expect(textCand.model).toBe('deepseek-chat');
    expect(textCand.supportsVision).toBe(false);

    const textTools = server.kernel.tools.getToolsForAgent(agent.id, {
      conversationAgentId: agent.id,
      userId: admin.id,
      modelSupportsVision: false,
    });
    const textNames = textTools.map((t) => t.name);
    expect(textNames).toContain('analyze');
    expect(textNames).toContain('understand_image');
    expect(textNames).toContain('list_pull_requests');

    const textPrompt = server.kernel.prompts.assemble({
      role: 'parent',
      speaker: agent,
      conversation: agent,
      userId: admin.id,
      modelSupportsVision: false,
    }).prompt;
    expect(textPrompt).not.toContain('Native multimodal vision');
  });
});
