import os from 'node:os';
import path from 'node:path';
import type { ModelRoutingConfig, ScenarioKey } from '@rokbot/protocol';
import { getPluginEngine } from '../../plugins/engine.js';
import { getConfiguredMediaCapabilities } from '../../server/external-services.js';
import type { HostDatabase } from '../../storage/db.js';
import { hasCompactWorkspace } from '../engine/deferred-tools.js';
import { modelSupportsNativeVision } from '../model-catalog.js';
import {
  botModelOverrideDirective,
  GROUP_CHAT_RULES_SECTION,
  GROUP_CHAT_RULES_SECTION_ZH,
  HOST_ENV_PRECEDENCE,
} from './directives.js';
import { permitsBuiltin, type AssemblePromptParams, type PromptRole, type PromptSection } from './types.js';

interface BotPromptContext {
  role: PromptRole;
  isZh: boolean;
  baseContent: string;
  memoryMounts: boolean;
  modelCfg?: ModelRoutingConfig;
}

function inferRouteNativeVision(
  modelCfg: ModelRoutingConfig | null | undefined,
  speakerId: string,
  scenario?: ScenarioKey,
): boolean {
  const validProfileIds = new Set((modelCfg?.profiles ?? []).map((p) => p.id));
  const voiceRoute =
    scenario === 'voiceCall'
      ? (modelCfg?.botVoiceRoutes?.[speakerId]?.profileId &&
        validProfileIds.has(modelCfg.botVoiceRoutes[speakerId]!.profileId)
          ? modelCfg.botVoiceRoutes[speakerId]
          : modelCfg?.scenarioRoutes?.voiceCall?.profileId &&
              validProfileIds.has(modelCfg.scenarioRoutes.voiceCall.profileId)
            ? modelCfg.scenarioRoutes.voiceCall
            : undefined)
      : scenario &&
          modelCfg?.scenarioRoutes?.[scenario]?.profileId &&
          validProfileIds.has(modelCfg.scenarioRoutes[scenario]!.profileId)
        ? modelCfg.scenarioRoutes[scenario]
        : undefined;
  const route = voiceRoute ?? modelCfg?.botRoutes?.[speakerId] ?? modelCfg?.defaultRoute;
  if (!route?.profileId) return false;
  const prof = modelCfg?.profiles?.find((p) => p.id === route.profileId);
  if (!prof) return false;
  const prov = modelCfg?.providers?.find((p) => p.id === prof.providerId);
  if (!prov || prov.baseUrl === 'demo://local') return false;
  return modelSupportsNativeVision(prof.model);
}

export function buildBotSections(db: HostDatabase, params: AssemblePromptParams, context: BotPromptContext) {
  const { speaker, userId } = params;
  const { role, isZh } = context;
  const sections: PromptSection[] = [];
  const profileLines = [`## Bot profile`, `- Name: ${speaker.name}`];
  if (speaker.title) profileLines.push(`- Title: ${speaker.title}`);
  if (speaker.description) profileLines.push(`- Description: ${speaker.description}`);
  if (speaker.instructions && speaker.instructions.trim()) {
    profileLines.push(`- Instructions:\n${speaker.instructions.trim()}`);
  }
  if (speaker.voice && Object.keys(speaker.voice).length > 0) {
    const voiceId = typeof speaker.voice.voiceId === 'string' ? speaker.voice.voiceId : typeof speaker.voice.id === 'string' ? speaker.voice.id : '';
    if (voiceId) profileLines.push(`- Voice preference: ${voiceId}`);
  }
  sections.push({ tier: 'bot', key: 'profile', content: profileLines.join('\n') });

  const modelCfg = context.modelCfg ?? db.getModelConfigRow().config;
  const botModelLines: string[] = [];
  const botOverrideNote = botModelOverrideDirective(modelCfg, speaker.id);
  if (botOverrideNote) botModelLines.push(botOverrideNote);
  const hasNativeVision =
    typeof params.modelSupportsVision === 'boolean'
      ? params.modelSupportsVision
      : inferRouteNativeVision(modelCfg, speaker.id, params.scenario);
  if (hasNativeVision) {
    botModelLines.push(
      isZh
        ? '- **原生多模态视觉**：当前模型可直接识别图片与截图，请直接查看，勿调用外部识图/OCR 连接器（除非用户明确要求）。'
        : '- **Native multimodal vision**: Your active model directly sees user-attached images, screen picks, and tool screenshots in its visual input. Inspect them directly with your built-in vision — do NOT call external image-recognition, vision, 识图, or OCR tools/connectors unless the user explicitly asks for external OCR.',
    );
  }
  if (botModelLines.length > 0) {
    sections.push({
      tier: 'bot',
      key: 'bot_model_identity',
      content: botModelLines.join('\n\n'),
    });
  }

  const userRow = db.getUserById(userId);
  if (userRow) {
    sections.push({
      tier: 'bot',
      key: 'user_identity',
      content: `## User\n- Display name: ${userRow.displayName} (@${userRow.username}, role: ${userRow.role})`,
    });
  }

  const hostSettings = db.getHostSettings(userId);
  const tz = hostSettings.userTimeZone || 'Asia/Shanghai';

  if (params.isGroup) {
    sections.push({
      tier: 'bot',
      key: 'group_rules',
      content: isZh ? GROUP_CHAT_RULES_SECTION_ZH : GROUP_CHAT_RULES_SECTION,
    });
  }

  const mcpLines: string[] = [];
  for (const [k, v] of Object.entries(hostSettings.mcpCustomInstructions ?? {}).sort((a, b) =>
    a[0].localeCompare(b[0]),
  )) {
    if (typeof v === 'string' && v.trim()) mcpLines.push(`- ${k}: ${v.trim()}`);
  }
  for (const [k, v] of Object.entries(hostSettings.mcpCustomInstructionsByServerId ?? {}).sort((a, b) =>
    a[0].localeCompare(b[0]),
  )) {
    if (typeof v === 'string' && v.trim()) mcpLines.push(`- Server ${k}: ${v.trim()}`);
  }
  if (mcpLines.length > 0) {
    sections.push({
      tier: 'bot',
      key: 'mcp_instructions',
      content: `## MCP instructions\n${mcpLines.join('\n')}`,
    });
  }

  if (role === 'parent' || role === 'automation') {
    const mediaCaps = getConfiguredMediaCapabilities(db.dataDir);
    const compactWorkspaceRestricted =
      !params.isGroup &&
      Array.isArray(params.permittedTools) &&
      params.permittedTools.length > 0 &&
      hasCompactWorkspace(params.permittedTools.map((t) => ({ name: t.name, description: '', parameters: {}, source: t.source })));
    const capLines: string[] = [];
    if (mediaCaps.tts && permitsBuiltin(params, 'SendVoiceNote') && !compactWorkspaceRestricted) {
      capLines.push('- **TTS Voice Notes (`SendVoiceNote`)**: configured and ready — call directly when asked for a voice note / 语音条 / 语音消息.');
    }
    if (params.proactiveCallEnabled && permitsBuiltin(params, 'CallUser')) {
      capLines.push('- **Voice Calls (`CallUser`)**: enabled for this Bot — call `CallUser({ reason?, openingLine?, urgent? })` when the user asks you to call them in chat or when a brief live phone call is genuinely better than text (urgent blocker, time-sensitive reminder, or important confirmation). Avoid spamming; if declined or missed, follow up briefly in text.');
    } else if (params.sessionCallEnabled && permitsBuiltin(params, 'CallUser') && !compactWorkspaceRestricted) {
      capLines.push('- **Voice Calls (`CallUser`)**: ready in this chat — call `CallUser({ reason?, openingLine?, urgent? })` when the user asks you to call them or a live call fits best.');
    }
    if (mediaCaps.stt && permitsBuiltin(params, 'TranscribeAudio') && !compactWorkspaceRestricted) {
      capLines.push('- **STT Transcription (`TranscribeAudio`)**: configured and ready — call directly to transcribe audio file attachments.');
    }
    if (mediaCaps.image && permitsBuiltin(params, 'GenerateImage') && !compactWorkspaceRestricted) {
      capLines.push('- **Image Generation (`GenerateImage`)**: configured and ready.');
    }
    if (mediaCaps.video && permitsBuiltin(params, 'GenerateVideo') && !compactWorkspaceRestricted) {
      capLines.push('- **Video Generation (`GenerateVideo`)**: configured and ready.');
    }
    if (capLines.length > 0) {
      sections.push({
        tier: 'bot',
        key: 'media_capabilities',
        content: isZh
          ? [
              '## 已配置媒体能力',
              ...capLines,
              '- 以上能力已就绪，勿声称缺失或让用户去「语音与媒体」配置。',
            ].join('\n')
          : [
              '## Configured media capabilities',
              ...capLines,
              '- Do NOT claim any capability listed above is missing or tell the user to configure it in Voice & Media.',
            ].join('\n'),
      });
    }
  }

  const pluginInstr = [...getPluginEngine(db).getEnabledPromptInstructions()].sort((a, b) =>
    a.pluginId.localeCompare(b.pluginId),
  );
  if (pluginInstr.length > 0) {
    const pLines = pluginInstr.map((p) => `- **${p.name}** (\`${p.pluginId}\`): ${p.instructions}`);
    sections.push({
      tier: 'bot',
      key: 'plugin_instructions',
      content: `## Plugin instructions\n${pLines.join('\n')}`,
    });
  }

  sections.push({ tier: 'bot', key: 'remote_box', content: executionContext(db, params, context) });
  return { sections, tz };
}

function executionContext(db: HostDatabase, params: AssemblePromptParams, context: BotPromptContext): string {
  const { speaker, conversation } = params;
  const { role, isZh, baseContent, memoryMounts } = context;
  const attDir = path.join(db.agentsDir, conversation.id, 'attachments');
  if (params.boxMode === 'none' && /^## 5\. (?:Execution environment|执行环境)/m.test(baseContent)) {
    return isZh
      ? '运行环境优先：当前 `boxMode=none` 覆盖旧记忆或技能里的容器描述。'
      : 'Runtime environment precedence: `boxMode=none` overrides older Box instructions in memory or skills.';
  } else if (params.boxMode === 'none') {
    return isZh
      ? [
          '## 执行环境',
          '- 服务端云电脑（Box）已**禁用**（`boxMode=none`），勿调用 `box_*`、`await_shell`、`CopyToBox`、`CopyFromBox`。',
          '- 使用记忆、笔记、`render_pdf`、`canvas_create`、`render_card`、`WebSearch`/`WebFetch`、`doc_extract_text`、已连接 MCP、插件或配对桌面完成任务。',
          '- **运行环境优先**：以当前 `boxMode=none` 为准，忽略旧记忆/技能里的容器描述。',
        ].join('\n')
      : [
          '## Computer & execution environment',
          '- Cloud Computer (Box) is **disabled** on this Host (`boxMode=none`).',
          '- Do NOT attempt to invoke `box_*`, `await_shell`, `CopyToBox`, or `CopyFromBox` tools.',
          '- Fulfill requests using memory (`RecallMemory`' +
            (role === 'parent' || role === 'automation' ? ', `UpdateMemory`' : '') +
            '), notes (`WriteNote`, `ListNotes`), `render_pdf` (built-in Oasis/VMPrint), interactive Canvas (`canvas_create`), structured cards (`render_card`), web tools (`WebSearch`, `WebFetch`), documents (`doc_extract_text`), connected MCP apps, plugins, or paired Desktop computers (if available).',
          '- **Runtime environment precedence**: If any older memory, skill, or migrated legacy instruction mentions a Docker/Linux Box container (container home paths, `boxd`, `box_browser_*`, container Office tools, or `noVNC`), follow THIS live `boxMode=none` environment instead.',
        ].join('\n');
  } else if (params.boxMode === 'host') {
    const hostName = params.boxHostname || os.hostname();
    const platformLabel = `${params.boxPlatform || process.platform}/${params.boxArch || process.arch}`;
    const wsRoot = params.boxWorkspaceRoot || path.join(db.dataDir, 'host-workspace');
    const fsScopeNote = params.hostFullFs
      ? isZh
        ? '文件范围：全盘可见（敏感系统与 Host 密钥/数据库路径仍受阻拦）。'
        : 'Filesystem access: full Host filesystem enabled (sensitive system & Host secret/DB paths remain blocked).'
      : params.hostAllowedRoots && params.hostAllowedRoots.length > 0
        ? isZh
          ? `文件范围：\`${wsRoot}\` 及授权目录（${params.hostAllowedRoots.map((r) => `\`${r}\``).join(', ')}）。`
          : `Access limited to this workspace and ${params.hostAllowedRoots.map((r) => `\`${r}\``).join(', ')}.`
        : isZh
          ? `文件范围：仅工作区 \`${wsRoot}\`。`
          : `Filesystem access: scoped to workspace \`${wsRoot}\`.`;
    const hasHostRules = role === 'parent' && /^## 5\. (?:Host execution environment|宿主机直接执行环境)/m.test(baseContent);
    // Keep per-bot workspace paths out of the shared English prefix. Custom
    // prompts and specialist roles can lack the mode-specific parent section.
    const lines = [
      isZh ? `## 宿主机 ${hostName}` : `## Workspace on ${hostName}`,
      isZh
        ? `- 工作区：\`${wsRoot}\`（别名 \`/workspace\`）。${fsScopeNote}`
        : `- Workspace root: \`${wsRoot}\` (alias \`/workspace\`). ${fsScopeNote}`,
    ];
    if (!hasHostRules) {
      lines.push(...(isZh
        ? [
            `- 直接运行于 ${platformLabel}（\`boxMode=host\`），无独立容器、容器 CDP 或 Office。`,
            params.boxGuiAvailable
              ? '- 使用获准的桌面工具。截图自动进视觉上下文，勿写临时 OCR 或 shell GUI 脚本。'
              : '- 宿主机无界面（GUI 禁用）。',
            params.boxVncAvailable ? '- 接管用 `box_request_takeover`。' : '- 未配置 VNC 接管流。',
            '- 禁止破坏性系统命令或访问 Host 认证/数据库/Vault；文件经 `send_file` 交付。',
          ]
        : [
            `- Direct Host (${platformLabel}, \`boxMode=host\`). NO separate Docker/Linux Box container, CDP or bundled Office.`,
            params.boxGuiAvailable
              ? '- Use permitted GUI tools. Inspect attached screenshots directly. No ad-hoc OCR or GUI scripts.'
              : '- Host is headless (GUI tools disabled).',
            params.boxVncAvailable ? '- Host VNC takeover (`box_request_takeover`) is configured.' : '- No VNC takeover stream is configured.',
            '- Never run destructive system commands or access Host auth/DB/vault files. Deliver via `send_file`.',
          ]));
      lines.push(HOST_ENV_PRECEDENCE[isZh ? 'zh' : 'en']);
    }
    return lines.join('\n');
  } else {
    const boxHeading =
      params.boxMode === 'local'
        ? '## Local Box computer & storage (`boxMode=local`)'
        : '## Remote computer & storage';
    const boxLines = [
      boxHeading,
      `- Workspace directory: \`/workspace\`, Home directory: \`/home/box\``,
      `- Computer status: ${params.boxAvailable ? 'connected' : 'check with box_exec / box_list_files when needed'}`,
    ];
    if (params.boxGuiAvailable === false) {
      boxLines.push('- Desktop GUI / VNC is disabled on this Box (headless mode); use shell, file, and browser tools.');
    }
    if (memoryMounts) {
      boxLines.push(
        `- Host attachments & memory are mounted read-only on Box at \`/data/agents/${conversation.id}/attachments\` (host path: \`${attDir}\`), \`/data/agents/${speaker.id}/memory/profile.md\`, and \`/data/user-memory/profile.md\`.`,
      );
    }
    return boxLines.join('\n');
  }
}
