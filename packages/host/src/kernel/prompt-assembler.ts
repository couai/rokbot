import type { HostDatabase } from '../storage/db.js';
import { buildBotSections } from './prompt/bot-context.js';
import { buildCohortSections } from './prompt/cohort.js';
import { buildRuntimeSections } from './prompt/runtime-context.js';
import { hashPromptSections, RUNTIME_CONTEXT_SECTION_KEYS } from './prompt/sections.js';
import { PromptSettingsStore } from './prompt/settings-store.js';
import { permitsBuiltin, type AssembledPrompt, type AssemblePromptParams, type PromptRole, type RuntimeContextSection } from './prompt/types.js';

export {
  normalizePromptLocale, PROMPT_ROLES,
  type AssembledPrompt, type AssemblePromptParams, type ExecutionPromptEnv, type PromptLocale,
  type PromptRole, type PromptSection, type RuntimeContextSection,
} from './prompt/types.js';
export {
  buildRokBotAppUiDirective, buildRokBotAppUiStub, isBuiltinRokBotAppUiSkillRef,
  ROKBOT_APP_UI_DIRECTIVE_MARKER, ROKBOT_APP_UI_SKILL_ALIASES, ROKBOT_APP_UI_SKILL_ID, ROKBOT_SETTINGS_CATALOG,
} from './prompt/app-ui.js';
export {
  CUA_DRIVER_BACKGROUND_PLAYBOOK, CUA_DRIVER_BACKGROUND_PLAYBOOK_ZH,
  DESKTOP_CUA_PLAYBOOK, DESKTOP_CUA_PLAYBOOK_ZH, frontdeskTaskProgressDirective,
  GROUP_CHAT_RULES_SECTION, GROUP_CHAT_RULES_SECTION_ZH, LOCAL_MODEL_IDENTITY_PROMPT_LINE,
  LOCAL_MODEL_IDENTITY_PROMPT_LINE_ZH, memoryAccessDirective, MODEL_SETTINGS_LOCATION,
  modelIdentityDirective, taskProgressDirective, VOICE_CALL_DIRECTIVE,
} from './prompt/directives.js';
export { adaptBasePromptForExecutionEnv } from './prompt/execution-env.js';
export { buildBasePromptForRole, buildDualBrainFrontdeskBasePrompt } from './prompt/role-templates.js';
export { formatLocalDate, formatLocalTimestamp } from './prompt/runtime-context.js';
export { formatRuntimeContextDeltaReminder, hashPromptSections, RUNTIME_CONTEXT_SECTION_KEYS } from './prompt/sections.js';
export {
  inspectPromptGuardrailWarnings, promptDigest, promptId, PromptSettingsStore, validatePromptContent,
  type PromptCatalogEntry,
} from './prompt/settings-store.js';

export class PromptAssembler {
  readonly settingsStore: PromptSettingsStore;

  constructor(private readonly db: HostDatabase) {
    this.settingsStore = new PromptSettingsStore(this.db.dataDir);
  }

  assemble(params: AssemblePromptParams): AssembledPrompt {
    if (params.extraRuntimeSections && !permitsBuiltin(params, 'ToolSearch')) {
      params = { ...params, extraRuntimeSections: params.extraRuntimeSections.filter(s => s?.key !== 'deferred_tools') };
    }
    const role: PromptRole = params.role ?? 'parent';
    const { speaker, conversation } = params;
    const basePrompt = this.settingsStore.getActiveBasePrompt(role);

    const cohort = buildCohortSections(this.db, params, basePrompt);
    const bot = buildBotSections(this.db, params, cohort);
    const runtime = buildRuntimeSections(this.db, params, {
      tz: bot.tz,
      memoryMounts: cohort.memoryMounts,
      memPolicy: cohort.memPolicy,
    });
    // The permitted catalog is independent of tool activation. Place it before
    // bot names, workspace roots and session IDs so equal catalogs share those
    // bytes. It remains runtime context, so changes still use anchored deltas.
    const sections = [...cohort.sections];
    const extras = params.extraRuntimeSections?.filter(s => s?.key && s.content?.trim()) ?? [];
    for (const { key, content } of extras) {
      if (key === 'deferred_tools') sections.push({ tier: 'bot', key, content: content.trim() });
    }
    sections.push(...bot.sections, ...runtime);

    const sessionLines = [
      '## Current session',
      params.voiceCallMode
        ? '- Mode: Live Voice Call (concise natural spoken plain text, NO markdown/URLs, NO dispatch jargon like "主线程"/"派单"/"后台线程"; use `RunVoiceTask`, `SteerVoiceTask`, `CancelVoiceTask`, `CheckVoiceTaskStatus`, `TransferVoiceCall`, and `EndVoiceCall` after a brief goodbye; never repeat pre-tool text).'
        : params.isGroup
          ? `- Mode: Group Chat ("${conversation.name}", id: \`${conversation.id}\`). You are speaking as ${speaker.name} (\`${speaker.id}\`).`
          : `- Mode: Direct Message with ${speaker.name} (\`${speaker.id}\`)`,
    ];
    sections.push({ tier: 'conversation', key: 'current_session', content: sessionLines.join('\n') });
    for (const { key, content } of extras) {
      if (key !== 'deferred_tools') sections.push({ tier: 'bot', key, content: content.trim() });
    }

    const staticSections = sections.filter((s) => !RUNTIME_CONTEXT_SECTION_KEYS.has(s.key));
    const runtimeSections: RuntimeContextSection[] = sections
      .filter((s) => RUNTIME_CONTEXT_SECTION_KEYS.has(s.key))
      .map((s) => ({ key: s.key, content: s.content }));

    return {
      role,
      promptId: basePrompt.id,
      prompt: sections.map((s) => s.content).filter(Boolean).join('\n\n'),
      sections,
      staticDigest: hashPromptSections(staticSections),
      runtimeContext: {
        sections: runtimeSections,
        digest: hashPromptSections(runtimeSections),
      },
    };
  }
}
