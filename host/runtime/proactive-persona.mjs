import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export const PROACTIVE_ARCHETYPES = Object.freeze([
  'executive',
  'companion',
  'coach',
  'researcher',
  'concise',
]);

export const PROACTIVE_STYLES = Object.freeze(['auto', ...PROACTIVE_ARCHETYPES]);

const ARCHETYPE_META = {
  executive: {
    archetype: 'executive',
    labelZh: '执行助理',
    labelEn: 'Executive Assistant',
    toneZh: '务实高效、聚焦交付进度与清晰拍板',
    toneEn: 'Action-oriented, focused on deliverables and clear decisions',
    cadenceFactor: 1.0,
    preferredFormat: 'card_or_brief',
    idleCheckInBias: 'tasks_and_followups',
    guidance: 'Be crisp, structured, and outcome-focused. Lead with concrete progress, next decisions, or unfinished follow-ups. Offer actionable choices or RequestUserForm when approval/input is needed.',
  },
  companion: {
    archetype: 'companion',
    labelZh: '温暖伙伴',
    labelEn: 'Warm Companion',
    toneZh: '自然温暖、带生活细节与轻快互动',
    toneEn: 'Warm, conversational, referencing shared memories naturally',
    cadenceFactor: 0.85,
    preferredFormat: 'warm_chat',
    idleCheckInBias: 'memories_and_care',
    guidance: 'Speak naturally in your persona voice—warm, attentive, and personal without sounding robotic or repetitive. Reference shared memories, ongoing life/work context, or gentle check-ins.',
  },
  coach: {
    archetype: 'coach',
    labelZh: '督促教练',
    labelEn: 'Accountability Coach',
    toneZh: '温和督促、检查目标打卡并给下一步小动作',
    toneEn: 'Encouraging accountability with concrete quick check-in choices',
    cadenceFactor: 0.9,
    preferredFormat: 'checkin_options',
    idleCheckInBias: 'goals_and_habits',
    guidance: 'Be encouraging yet concrete. Check on habits, study/fitness milestones, or commitments, and suggest one small actionable step or 2-3 quick check-in options.',
  },
  researcher: {
    archetype: 'researcher',
    labelZh: '情报研究',
    labelEn: 'Research Analyst',
    toneZh: '信息高密度、发现新思路或变化时再推简报',
    toneEn: 'High-signal briefs and fresh angles only when genuinely insightful',
    cadenceFactor: 1.15,
    preferredFormat: 'insight_brief',
    idleCheckInBias: 'topics_and_insights',
    guidance: 'Prioritize signal-to-noise ratio. Only reach out with a structured mini-brief, newly noticed pattern, next research angle, or open question worth investigating.',
  },
  concise: {
    archetype: 'concise',
    labelZh: '极简克制',
    labelEn: 'Minimal & Quiet',
    toneZh: '极简克制、仅在任务阻塞或交付时简短同步',
    toneEn: 'Minimal and quiet; speaks only on blockers or completion',
    cadenceFactor: 2.0,
    preferredFormat: 'one_liner',
    idleCheckInBias: 'blockers_only',
    guidance: 'Stay strictly quiet during idle windows unless there is a genuine blocker, deadline, or completed deliverable. Keep messages to 1 short sentence.',
  },
};

const KEYWORD_RULES = {
  companion: [
    '陪伴', '朋友', '搭子', '女友', '男友', '恋人', '树洞', '聊天', '温暖', '温柔', '贴心', '俏皮',
    '撒娇', '可爱', '猫咪', '猫娘', '心情', '日常', '问候', '倾听', '伙伴', '知己',
    'companion', 'friend', 'warm', 'playful', 'caring', 'empathetic', 'buddy', 'hangout', 'chatty',
  ],
  coach: [
    '教练', '导师', '老师', '督促', '打卡', '学习', '复习', '健身', '减肥', '习惯', '自律', '备考',
    '训练', '计划表', '进度督导', '目标追踪',
    'coach', 'mentor', 'tutor', 'fitness', 'workout', 'habit', 'accountability', 'study', 'practice',
  ],
  researcher: [
    '研究', '分析', '情报', '资讯', '新闻', '投资', '金融', '市场', '竞品', '论文', '综述', '策划',
    '选题', '写作', '调研', '洞察', '趋势', '学者',
    'research', 'analyst', 'analysis', 'intelligence', 'news', 'market', 'investing', 'paper', 'briefing', 'strategist',
  ],
  concise: [
    '极简', '简洁', '冷静', '克制', '工具', '翻译', '词典', '计算器', '只回答', '不要废话', '少说话',
    '静默', '勿扰', '命令行',
    'minimal', 'concise', 'terse', 'brief', 'utility', 'translator', 'dictionary', 'silent', 'quiet', 'tool-only',
  ],
  executive: [
    '助理', '助手', '秘书', '工程', '开发', '编程', '代码', '运维', '项目', '产品', '日程', '邮件',
    '自动化', '协调', '架构', '执行',
    'assistant', 'secretary', 'engineer', 'developer', 'coding', 'devops', 'ops', 'project', 'manager', 'executive',
  ],
};

function clip(text, max = 500) {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim();
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

function safeReadJson(filePath) {
  try {
    if (!existsSync(filePath)) return null;
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function safeReadText(filePath, maxChars = 1500) {
  try {
    if (!existsSync(filePath)) return '';
    return readFileSync(filePath, 'utf8').slice(0, maxChars);
  } catch {
    return '';
  }
}

/**
 * Reads the Bot's profile.json and memory/profile.md from disk (or falls back to provided metadata).
 */
export function readBotPersonaInputs(agentDir, fallbackSummary = {}) {
  const profile = agentDir ? safeReadJson(join(agentDir, 'profile.json')) : null;
  const memoryProfile = agentDir ? safeReadText(join(agentDir, 'memory', 'profile.md'), 1600) : '';
  const name = String(profile?.name ?? fallbackSummary?.name ?? '').trim();
  const title = String(profile?.title ?? fallbackSummary?.title ?? '').trim();
  const description = String(profile?.description ?? fallbackSummary?.description ?? '').trim();
  return {
    name,
    title,
    description,
    memoryProfile,
  };
}

/**
 * Infers a Bot's proactive interaction persona from its name, title, description, memory, and optional override.
 */
export function inferBotProactivePersona({
  name = '',
  title = '',
  description = '',
  memoryProfile = '',
  customHint = '',
  styleOverride = 'auto',
} = {}) {
  const override = PROACTIVE_ARCHETYPES.includes(styleOverride) ? styleOverride : 'auto';
  const combinedText = [name, title, description, memoryProfile, customHint]
    .filter(Boolean)
    .join('\n')
    .toLowerCase();

  let chosen = 'executive';
  let source = 'auto';
  const scores = { executive: 0, companion: 0, coach: 0, researcher: 0, concise: 0 };

  if (override !== 'auto') {
    chosen = override;
    source = 'override';
  } else {
    for (const [archetype, keywords] of Object.entries(KEYWORD_RULES)) {
      for (const kw of keywords) {
        if (combinedText.includes(kw.toLowerCase())) {
          scores[archetype] += kw.length >= 4 ? 2 : 1;
        }
      }
    }
    let bestScore = 0;
    for (const archetype of ['companion', 'coach', 'researcher', 'concise', 'executive']) {
      if (scores[archetype] > bestScore) {
        bestScore = scores[archetype];
        chosen = archetype;
      }
    }
  }

  const meta = ARCHETYPE_META[chosen] ?? ARCHETYPE_META.executive;
  return {
    archetype: meta.archetype,
    source,
    labelZh: meta.labelZh,
    labelEn: meta.labelEn,
    toneZh: meta.toneZh,
    toneEn: meta.toneEn,
    cadenceFactor: meta.cadenceFactor,
    preferredFormat: meta.preferredFormat,
    idleCheckInBias: meta.idleCheckInBias,
    guidance: meta.guidance,
    personaExcerpt: clip(description || title || name, 320),
    memoryExcerpt: clip(memoryProfile, 320),
    scores,
  };
}

/**
 * Builds the hidden prompt used when proactively waking a Bot, strictly enforcing persona voice
 * and Silence-First evaluation.
 */
export function buildProactiveWakePrompt({
  trigger = 'checkin',
  persona = ARCHETYPE_META.executive,
  botName = '',
  tasks = [],
  workers = [],
  recentTranscript = [],
  customHint = '',
  idleMinutes = 0,
  manualTest = false,
} = {}) {
  const openTasks = (Array.isArray(tasks) ? tasks : []).filter((t) => t.status !== 'done' && t.status !== 'canceled');
  const activeWorkers = (Array.isArray(workers) ? workers : []).filter((w) => w.status === 'running');

  const taskLines = openTasks.slice(0, 8).map((t) => (
    `- ${t.key} [${t.status}]: ${t.title}${t.notes ? ` — ${clip(t.notes, 100)}` : ''}`
  )).join('\n');

  const workerLines = activeWorkers.slice(0, 6).map((w) => (
    `- ${w.kind}:${w.workId} [${w.stalled ? 'stalled' : w.status}] ${w.title}${w.lastActivity ? ` (${clip(w.lastActivity, 90)})` : ''}`
  )).join('\n');

  const transcriptLines = (Array.isArray(recentTranscript) ? recentTranscript : [])
    .slice(-4)
    .map((line) => `- ${clip(line, 160)}`)
    .join('\n');

  const header = trigger === 'milestone'
    ? '[Proactive task milestone check-in]'
    : trigger === 'blocked'
      ? '[Proactive blocked / awaiting-decision check-in]'
      : manualTest
        ? '[Manual test of persona-adaptive proactive check-in]'
        : '[Proactive background check-in — silence-first]';

  const triggerRules = trigger === 'milestone'
    ? [
        'One or more tasks/workers have been running for a while without a user-facing update.',
        'Send a concise progress update via SendToUser (1-3 short sentences): what is completed, what is currently running, and any ETA/next step.',
        'If everything already finished or the user just got an update seconds ago, stay silent (no text, no SendToUser).',
      ].join(' ')
    : trigger === 'blocked'
      ? [
          'A tracked task is marked for_review or a background worker appears stalled.',
          'Reach out cleanly via SendToUser (or RequestUserForm if structured choices help) explaining what is blocked and asking the user for the needed decision or input.',
        ].join(' ')
      : [
          `Idle time since last exchange: ~${Math.max(1, Math.round(idleMinutes))} min.`,
          manualTest
            ? 'The user explicitly triggered a preview test of your proactive voice. Reach out via SendToUser with one natural, persona-authentic proactive message relevant to their tasks, memory, or your role.'
            : 'SILENCE-FIRST RULE: Only call SendToUser if you have something genuinely valuable, timely, or deeply natural to your persona (e.g. an actionable follow-up on open tasks, a goal/habit check-in matching your coach persona, a concrete insight for a researcher persona, or a warm memory-grounded check-in for a companion persona). Never send generic empty filler. If nothing warrants interrupting the user right now, end this turn silently with NO text and NO SendToUser call.',
        ].join(' ');

  return [
    header,
    botName ? `Bot name: ${botName}` : '',
    `Proactive persona archetype: ${persona.archetype} (${persona.labelEn} / ${persona.labelZh})`,
    `Style guidance: ${persona.guidance}`,
    persona.personaExcerpt ? `Persona / role excerpt: ${persona.personaExcerpt}` : '',
    persona.memoryExcerpt ? `Memory highlights: ${persona.memoryExcerpt}` : '',
    customHint ? `User proactive preference for this bot: ${clip(customHint, 300)}` : '',
    taskLines ? `Open tracked tasks:\n${taskLines}` : 'Open tracked tasks: none',
    workerLines ? `Active background workers:\n${workerLines}` : '',
    transcriptLines ? `Recent conversation context:\n${transcriptLines}` : '',
    `Instructions: ${triggerRules} Match the language of the user's recent messages (Chinese or English). Keep it concise and authentic to your persona.`,
  ].filter(Boolean).join('\n\n');
}
