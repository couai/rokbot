/**
 * Optional JEV-accelerated Voice Screen Intent Triage, Worker Tool-Domain
 * Narrowing, Exclusive Worker Resource Locks, and Phantom-Dispatch Detection.
 *
 * Design rules:
 * - Every `DecisionProvider` (e.g. JEV) call is 100% OPTIONAL.
 * - Optional decision calls enforce a tight fail-safe timeout.
 * - Any missing provider, error, or timeout falls back safely with zero impact.
 */

import type { DecisionProvider } from '../providers/decision.js';
import type { ToolSpec } from '../providers/types.js';
import { isMemoryToolAllowedForContext, memoryCapabilityFor } from './memory-capability.js';

export type VoiceScreenIntent =
  | 'FRESH_SCREEN_QA'
  | 'SCREEN_HISTORY_QA'
  | 'SCREEN_ACTION'
  | 'NO_SCREEN';

export type WorkerToolDomain =
  | 'CODE_WORKSPACE'
  | 'DESKTOP_CUA'
  | 'WEB_RESEARCH'
  | 'ADMIN_MCP'
  | 'GENERAL';

export interface TriageClassification<T extends string> {
  source: 'heuristic' | 'decision' | 'fallback';
  latencyMs?: number;
  value: T;
}

const DEFAULT_TRIAGE_TIMEOUT_MS = 1200;

const UNRELATED_CHAT_ZH_RE =
  /^(?:晚安|早安|午安|早上好|晚上好|下午好|在吗|在不在|睡了吗|吃饭了吗|吃了没|今晚吃啥|晚上吃啥|今天吃啥|明天吃啥|中午吃啥|今天天气|明天天气|周末天气|周末去哪|无聊|抱抱|亲亲|谢谢|辛苦了|哈哈+|呵呵+|嘿嘿+|好的谢谢|好呀谢谢|你觉得呢|聊聊天|陪我聊聊|讲个笑话)[？?！!。.~～\s]*$/i;

const UNRELATED_CHAT_EN_RE =
  /^(?:hi|hello|hey|good morning|good night|good afternoon|good evening|gn|gm|you there|are you there|thanks|thank you|haha+|lol|tell me a joke|what'?s the weather|weather tomorrow|what should i eat)[?!.~,\s]*$/i;

const VOICE_SIMPLE_CHAT_RE =
  /^(?:你好|您好|哈喽|嗨|在吗|收到|好的|好呀|好滴|好哒|行|行的|可以|嗯|嗯嗯|哦|哦哦|明白了?|知道了?|了解了?|没问题|没事|谢谢|感谢|辛苦了|再见|拜拜|ok|okay|got it|i see|sure|alright|sounds good|makes sense|cool|nice|great|fine|yep|yeah|nope|no thanks|bye|goodbye)[？?！!。.~～,\s]*$/i;

const TASK_REFERENCE_HINT_RE =
  /(?:任务|刚才|上面|那个|这个|报错|错误|日志|代码|文件|测试|语音|tts|接口|命令|部署|构建|编译|截图|窗口|浏览器|git|pr|bug|error|log|file|test|build|deploy|fix|change|instead|skip|cancel|stop|also|wait|actually|另外|顺便|顺带|改成|换成|别|不要|记得|加一个|加上|顺手)/i;

const VOICE_SCREEN_ACTION_RE =
  /(?:帮我点|点一下|点击|打开.*(?:应用|窗口|网页|Safari|Chrome)|操作.*(?:电脑|桌面|屏幕|MBP|Mac)|修一下屏幕上|帮我填|帮我关掉|切换窗口|滚动|\b(?:click|tap|press|type into|scroll|open\s+(?:the\s+|my\s+)?(?:app|window|browser|safari|chrome)|operate|control\s+(?:my|the)\s+(?:mac|pc|computer|desktop|screen))\b)/i;

const VOICE_SCREEN_QA_RE =
  /(?:屏幕|画面|页面|界面|窗口|上面写|上面是|显示.*什么|看.*屏幕|看到了吗|看见.*吗|这是什么|这页|这个报错|报错|错误信息|这里怎么|图里|图中|截图|切过来|换页面|现在.*看|what'?s on (?:my |the )?screen|what do you see|look at (?:this|my screen)|read (?:this|the screen)|on screen|current screen|this window|this error|this page|can you see)/i;

const VOICE_SCREEN_HISTORY_RE =
  /(?:刚才|刚刚|之前|前面|开头|一开始|最开始|片头|上一段|上一幕|上一个|几分钟前|\d+\s*(?:分钟|小时|秒)(?:前|之前)|半小时前|到目前为止|目前为止|整部|这部(?:电影|剧|视频)|剧情|伏笔|总结一下(?:前面|刚才|剧情)|对比|变化|演了什么|讲了什么|发生了什么|谁杀|谁是|那个(?:男|女|人|配角|反派|角色|报错|窗口|页面)|那句台词|那把|那张|第\s*\d{1,2}[:：]\d{2}|what happened (?:earlier|before|so far|at the beginning)|earlier|previously|minutes?\s*ago|hours?\s*ago|at the start|beginning of|so far|recap|summarize (?:the )?(?:movie|video|plot|story)|who was that|what did (?:he|she|they) say|previous scene|just flashed)/i;

const VISUAL_DETAIL_QA_RE =
  /(?:穿.*什么|颜色|长什么样|上面写|字写|画面里|左边|右边|背景|表情|细节|什么样子|手里拿|长啥样|什么装|什么样|\b(?:what color|wearing|written|look like|holding|background|detail)\b)/i;

export function isVisualDetailQuestion(text: string): boolean {
  return VISUAL_DETAIL_QA_RE.test(String(text ?? '').trim());
}

const DESKTOP_CUA_DOMAIN_RE =
  /(?:桌面|屏幕|截屏|截图|窗口|点击|鼠标|键盘|按键|打开应用|mac\s*应用|finder|wechat|微信|chrome\s*窗口|safari|gui|cua|screenshot|click|window|desktop|launch app|press key|hotkey)/i;

const WEB_RESEARCH_DOMAIN_RE =
  /(?:搜索|联网|网页|新闻|官网|文档链接|抓取|调研|对比|论文|百科|股价|天气|search|web|browse|url|http|research|fetch|docs|pricing|compare|news)/i;

const CODE_WORKSPACE_DOMAIN_RE =
  /(?:代码|文件|目录|仓库|分支|提交|重构|调试|报错|测试|编译|构建|脚本|函数|类|接口|数据库|sql|git|pr|typescript|python|swift|kotlin|rust|node|pnpm|npm|vitest|pytest|jest|code|repo|branch|commit|refactor|debug|error|stack|test|build|grep|glob|edit)/i;

const ADMIN_MCP_DOMAIN_RE =
  /(?:mcp|连接器|connector|oauth|插件|plugin|反重力|\bagy\b|coding.?workbench|日历|calendar|邮件|email|gmail|outlook|gdrive|google\s*(?:drive|docs|sheets|calendar)|notion|linear|slack|github|jira|confluence|asana|airtable|sqlite|飞书|钉钉|企业微信|telegram|discord|自动化|routine|webhook|权限|审批|secret|vault)/i;

const WORKER_CORE_KEEP_TOOLS: ReadonlySet<string> = new Set([
  'SendToUser',
  'send_file',
  'box_send_file',
  'ReadSpilledOutput',
  'ToolSearch',
  'ListAttachments',
  'doc_extract_text',
  'search_transcripts',
  'TranscribeAudio',
  'CopyToBox',
  'CopyFromBox',
  'load_skill',
  ...(memoryCapabilityFor('worker').durable ? ['RecallMemory'] : []),
  ...(memoryCapabilityFor('worker').toolWrites ? ['UpdateMemory', 'ManageMemory'] : []),
  'ListTrackedTasks',
  'CreateTrackedTasks',
  'UpdateTrackedTasks',
  'ListNotes',
  'ReadNote',
  'WriteNote',
  'SearchNotes',
  'DeleteNote',
  // Bot-to-bot & group chat coordination
  'message_agent',
  'ListAgents',
  'ListGroupBots',
  'ReadGroupChat',
  'PostToGroupChat',
  'CreateGroupChat',
  'ManageGroupMembers',
  // Canvas & profile/team management
  'canvas_create',
  'canvas_update',
  'canvas_read',
  'canvas_list',
  'canvas_delete',
  'UpdateProfile',
  'UpdateAvatar',
  'CreateAgent',
  'UpdateAgent',
  'DeleteAgent',
  'CallUser',
  // Active orchestration & background shell job control
  'ManagePlan',
  'ManageGoal',
  'ListBackgroundJobs',
  'ReadBackgroundJob',
  'StopBackgroundJob',
]);

const DOMAIN_TOOL_PREDICATES: Record<Exclude<WorkerToolDomain, 'GENERAL'>, (name: string) => boolean> = {
  CODE_WORKSPACE: (n) =>
    /^(?:box_|shell_|await_shell|read_file|write_file|edit_file|search_|doc_extract|git_|lsp_|ast_)/i.test(n) ||
    /(?:exec|file|glob|grep|patch|test|build|terminal)/i.test(n),
  DESKTOP_CUA: (n) =>
    /^(?:computer_|box_gui_|box_screenshot|box_browser_|oasis_)/i.test(n) ||
    /(?:screenshot|gui|window|click|mouse|keyboard|cua)/i.test(n),
  WEB_RESEARCH: (n) =>
    /^(?:WebSearch|WebFetch|browser_|oasis_|box_browser_|doc_extract|search_transcripts)/i.test(n) ||
    /(?:search|fetch|browse|web|url|link)/i.test(n),
  ADMIN_MCP: (n) =>
    /^(?:mcp_|connector_|vault_|ListRoutines|InspectRoutine|CreateRoutine|UpdateRoutine|DeleteRoutine|SetRoutineEnabled|ListPlugins|ManagePlugin|request_connector_auth|proactive_schedule_hint|ListAgents|ListGroupBots|ReadGroupChat|HostSystemInfo|DiagnoseUsage|DiagnoseLatencyAndCache|DiagnoseSystemHealth)/i.test(
      n,
    ) ||
    /(?:routine|webhook|plugin|mcp|connector|calendar|mail|gmail|gcal|gdrive|gdocs|gsheets|outlook|notion|slack|linear|feishu|dingtalk|wecom|telegram|discord|github|jira|confluence|asana|airtable|sqlite)/i.test(
      n,
    ),
};

function isUsableDecisionProvider(provider: DecisionProvider | null | undefined): provider is DecisionProvider {
  return Boolean(provider && provider.kind !== 'openai-moderation');
}

function clampTimeoutMs(timeoutMs?: number): number {
  if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return DEFAULT_TRIAGE_TIMEOUT_MS;
  }
  return Math.max(50, Math.min(2000, Math.floor(timeoutMs)));
}

function isVoiceCasualChat(text: string): boolean {
  const s = text.trim();
  if (!s || s.length > 48 || s.includes('\n')) return false;
  if (TASK_REFERENCE_HINT_RE.test(s)) return false;
  return (
    UNRELATED_CHAT_ZH_RE.test(s) ||
    UNRELATED_CHAT_EN_RE.test(s) ||
    (s.length <= 32 && VOICE_SIMPLE_CHAT_RE.test(s))
  );
}

function raceWithDeadline<T>(
  start: (remainingMs: number) => Promise<T>,
  deadlineMs: number,
  signal?: AbortSignal,
): Promise<T | null> {
  if (signal?.aborted) return Promise.resolve(null);
  const remaining = deadlineMs - Date.now();
  if (remaining <= 0) return Promise.resolve(null);
  let promise: Promise<T>;
  try {
    promise = start(remaining);
  } catch {
    return Promise.resolve(null);
  }
  return new Promise<T | null>((resolve) => {
    let settled = false;
    const finish = (val: T | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve(val);
    };
    const onAbort = () => finish(null);
    const timer = setTimeout(() => finish(null), remaining);
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (val) => finish(signal?.aborted || Date.now() > deadlineMs ? null : val),
      () => finish(null),
    );
  });
}

/**
 * Decide whether a voice turn needs the current live frame, watch-along screen history recall,
 * a screen action dispatch, or no screen context at all (0ms heuristics + optional fast JEV decision fallback).
 */
export async function classifyVoiceScreenIntent(params: {
  userText: string;
  screenVisionActive: boolean;
  hasBufferedFrame: boolean;
  hasScreenHistory?: boolean;
  decisionProvider?: DecisionProvider | null;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<{
  intent: VoiceScreenIntent;
  source: 'heuristic' | 'decision' | 'fallback';
  latencyMs?: number;
  usage?: { input: number; output: number; cacheRead?: number; cacheWrite?: number };
}> {
  const hasHistory = Boolean(params.hasScreenHistory);
  if (!params.screenVisionActive && !params.hasBufferedFrame && !hasHistory) {
    return { intent: 'NO_SCREEN', source: 'heuristic' };
  }
  const text = String(params.userText ?? '').trim();
  if (!text) {
    return { intent: 'NO_SCREEN', source: 'fallback' };
  }
  if (VOICE_SCREEN_ACTION_RE.test(text)) {
    return { intent: 'SCREEN_ACTION', source: 'heuristic' };
  }
  if (VOICE_SCREEN_HISTORY_RE.test(text)) {
    return { intent: 'SCREEN_HISTORY_QA', source: 'heuristic' };
  }
  if (VOICE_SCREEN_QA_RE.test(text)) {
    return { intent: 'FRESH_SCREEN_QA', source: 'heuristic' };
  }
  if (isVoiceCasualChat(text)) {
    return { intent: 'NO_SCREEN', source: 'heuristic' };
  }

  if ((params.screenVisionActive || hasHistory) && isUsableDecisionProvider(params.decisionProvider)) {
    const candidates: VoiceScreenIntent[] = hasHistory
      ? ['FRESH_SCREEN_QA', 'SCREEN_HISTORY_QA', 'SCREEN_ACTION', 'NO_SCREEN']
      : ['FRESH_SCREEN_QA', 'SCREEN_ACTION', 'NO_SCREEN'];
    try {
      const res = await params.decisionProvider.decide({
        instruction: [
          'The caller is using live screen sharing / watch-along during a voice call. Classify their utterance into exactly ONE label:',
          '- FRESH_SCREEN_QA: asking about what is RIGHT NOW on the current screen.',
          hasHistory
            ? '- SCREEN_HISTORY_QA: asking about earlier scenes, past screens, plot recap, characters, subtitles, or events seen earlier in this watch-along session.'
            : '',
          '- SCREEN_ACTION: asking the assistant to perform an action on the screen, computer, app, or browser.',
          '- NO_SCREEN: casual chat or topic unrelated to what is or was on screen.',
          'Reply with only the label.',
        ]
          .filter(Boolean)
          .join('\n'),
        input: text.slice(0, 600),
        candidates,
        timeoutMs: clampTimeoutMs(params.timeoutMs ?? 350),
        signal: params.signal,
      });
      const label = res.label;
      if (
        label === 'FRESH_SCREEN_QA' ||
        (label === 'SCREEN_HISTORY_QA' && hasHistory) ||
        label === 'SCREEN_ACTION' ||
        label === 'NO_SCREEN'
      ) {
        return {
          intent: label,
          source: 'decision',
          latencyMs: res.latencyMs,
          ...(res.usage ? { usage: res.usage } : {}),
        };
      }
    } catch {
      // Fail-safe fallback below
    }
  }

  return {
    intent:
      params.screenVisionActive || params.hasBufferedFrame
        ? 'FRESH_SCREEN_QA'
        : hasHistory
          ? 'SCREEN_HISTORY_QA'
          : 'NO_SCREEN',
    source: 'fallback',
  };
}

/**
 * Narrow a non-forked worker's tool schema list to its primary domain.
 */
export async function classifyWorkerToolDomain(params: {
  promptText: string;
  subagentType?: string;
  decisionProvider?: DecisionProvider | null;
  resolveDecisionProvider?: () => Promise<DecisionProvider | null>;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<WorkerToolDomain> {
  if (params.subagentType === 'computerUse') return 'DESKTOP_CUA';
  if (params.subagentType === 'browserUse') return 'WEB_RESEARCH';

  const text = String(params.promptText ?? '').trim();
  if (!text) return 'GENERAL';

  const scores: Record<Exclude<WorkerToolDomain, 'GENERAL'>, number> = {
    CODE_WORKSPACE: CODE_WORKSPACE_DOMAIN_RE.test(text) ? 1 : 0,
    DESKTOP_CUA: DESKTOP_CUA_DOMAIN_RE.test(text) ? 1 : 0,
    WEB_RESEARCH: WEB_RESEARCH_DOMAIN_RE.test(text) ? 1 : 0,
    ADMIN_MCP: ADMIN_MCP_DOMAIN_RE.test(text) ? 1 : 0,
  };
  const matched = (Object.entries(scores) as Array<[Exclude<WorkerToolDomain, 'GENERAL'>, number]>).filter(
    ([, v]) => v > 0,
  );
  if (matched.length === 1) {
    return matched[0]![0];
  }
  if (matched.length > 1) {
    return 'GENERAL';
  }

  const budgetMs = clampTimeoutMs(params.timeoutMs);
  const deadlineMs = Date.now() + budgetMs;
  try {
    let decisionProvider = params.decisionProvider ?? null;
    if (!decisionProvider && params.resolveDecisionProvider) {
      const resolveProvider = params.resolveDecisionProvider;
      decisionProvider = await raceWithDeadline(
        () => resolveProvider().catch(() => null),
        deadlineMs,
        params.signal,
      );
    }
    if (!isUsableDecisionProvider(decisionProvider) || params.signal?.aborted) {
      return 'GENERAL';
    }
    const provider = decisionProvider;
    const res = await raceWithDeadline(
      (remainingMs) =>
        provider.decide({
          instruction:
            'Classify the worker task tool domain into exactly ONE label: CODE_WORKSPACE, DESKTOP_CUA, WEB_RESEARCH, ADMIN_MCP, or GENERAL. Reply with only the label.',
          input: text.slice(0, 800),
          candidates: ['CODE_WORKSPACE', 'DESKTOP_CUA', 'WEB_RESEARCH', 'ADMIN_MCP', 'GENERAL'],
          timeoutMs: remainingMs,
          signal: params.signal,
        }),
      deadlineMs,
      params.signal,
    );
    const label = res?.label;
    if (
      label === 'CODE_WORKSPACE' ||
      label === 'DESKTOP_CUA' ||
      label === 'WEB_RESEARCH' ||
      label === 'ADMIN_MCP' ||
      label === 'GENERAL'
    ) {
      return label;
    }
  } catch {
    // Fail-safe
  }
  return 'GENERAL';
}

export function filterToolsForWorkerDomain(tools: ToolSpec[], domain: WorkerToolDomain): ToolSpec[] {
  const allowedTools = tools.filter((t) => isMemoryToolAllowedForContext(t.name, 'worker'));
  if (domain === 'GENERAL') return allowedTools;
  const matcher = DOMAIN_TOOL_PREDICATES[domain];
  const filtered = allowedTools.filter(
    (t) =>
      WORKER_CORE_KEEP_TOOLS.has(t.name) ||
      t.source === 'connector' ||
      t.source === 'plugin' ||
      matcher(t.name),
  );
  // Safety guard: if narrowing removed every domain tool (e.g. custom MCP naming), return original list.
  const hasDomainTool = filtered.some((t) => !WORKER_CORE_KEEP_TOOLS.has(t.name));
  return hasDomainTool ? filtered : allowedTools;
}

/**
 * Exclusive in-memory resource lock for shared worker resources such as
 * `desktop-gui` or `workspace:<root>`. Read-only and git-worktree workers
 * bypass workspace write locks so they run concurrently safely.
 */
export class WorkerResourceLock {
  private readonly holders = new Map<string, string>();
  private readonly keysByOwner = new Map<string, Set<string>>();

  acquire(resourceKey: string, ownerId: string): { acquired: boolean; holderId?: string } {
    const existing = this.holders.get(resourceKey);
    if (existing && existing !== ownerId) {
      return { acquired: false, holderId: existing };
    }
    this.holders.set(resourceKey, ownerId);
    let owned = this.keysByOwner.get(ownerId);
    if (!owned) {
      owned = new Set();
      this.keysByOwner.set(ownerId, owned);
    }
    owned.add(resourceKey);
    return { acquired: true };
  }

  release(ownerId: string): void {
    const owned = this.keysByOwner.get(ownerId);
    if (!owned) return;
    for (const key of owned) {
      if (this.holders.get(key) === ownerId) {
        this.holders.delete(key);
      }
    }
    this.keysByOwner.delete(ownerId);
  }

  getHolder(resourceKey: string): string | undefined {
    return this.holders.get(resourceKey);
  }
}

const PHANTOM_DISPATCH_ZH_RE =
  /(?:我先去|我现在去|我去|这就去|马上去|马上帮你|我来帮你|正在帮你|已派出|已经派出|已转交|重新派一次|先去统计|先去查|先去排查|先去看看).{0,80}(?:再告诉你|稍后|完成后|结果发给你|回复你|查一下|统计|看看|处理|(?<!安)排查|汇报|告诉你|同步给你)/;
const PHANTOM_DISPATCH_EN_RE =
  /\b(?:i(?:'ll| will) (?:go |start )?(?:check|investigate|run|count|look into|dispatch|inspect)|dispatched|re-?dispatched|starting that now)\b.{0,80}\b(?:get back to you|let you know|shortly|once done|when it finishes|report back|in a moment)\b/i;
const PREAMBLE_ONLY_ZH_RE =
  /^(?:(?:好的|收到|明白|行|嗯|那)[，,。！!、\s]*)?(?:我|咱们)?(?:先|来|这就|马上|现在|去|再)?(?:看一看|看一下(?!午)|查一下|查一查|检查一下|拉取|查看|翻一下|翻看|搜一下|搜索一下|确认一下|核实一下|核对一下|看看|查查|读一下|读取|跑一下|测一下|试一下)/;
const PREAMBLE_ONLY_ZH_EXCLUDE_RE =
  /(?:已经|刚查|查过|看过|结果|目前|暂时|没有|找不到|无法|不能|没法|需要你|请提供|请问|了一下)/;
const PREAMBLE_ONLY_EN_RE =
  /^(?:(?:sure|ok(?:ay)?|got it|alright)[,!. ]+)?(?:let me|i(?:'ll| will|'m going to| am going to)) (?:check|look up|look into|fetch|pull|inspect|query|read|run|search|verify|see|grab|get)\b/i;
const PREAMBLE_ONLY_EN_EXCLUDE_RE =
  /(?:\balready\b|\bfound\b|\bhere (?:is|are)\b|\bcannot\b|\bcan't\b|\bunable\b|\bplease provide\b)/i;

/**
 * Detect short replies that promise background/deferred execution without delivering a
 * concrete result, so the kernel guardrail can prevent phantom dispatches when zero tools
 * and zero background workers were actually started.
 */
export function detectPhantomDispatchText(text: string): boolean {
  const s = String(text ?? '').trim();
  if (!s || s.length > 260) return false;
  if (s.includes('```') || /\n\s*[-*]\s+/.test(s) || /\|\s*[^|]+\s*\|/.test(s)) return false;
  // Exclude questions asking the user for clarification/confirmation
  if (/[？?]\s*$/.test(s)) return false;
  if (PHANTOM_DISPATCH_ZH_RE.test(s) || PHANTOM_DISPATCH_EN_RE.test(s)) return true;
  if (!s.includes('\n') && !/[:：]/.test(s)) {
    if (s.length <= 120 && PREAMBLE_ONLY_ZH_RE.test(s) && !PREAMBLE_ONLY_ZH_EXCLUDE_RE.test(s)) {
      return true;
    }
    if (s.length <= 160 && PREAMBLE_ONLY_EN_RE.test(s) && !PREAMBLE_ONLY_EN_EXCLUDE_RE.test(s)) {
      return true;
    }
  }
  return false;
}
