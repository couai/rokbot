import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  CheckCircle2,
  Cpu,
  FileCode2,
  Loader2,
  Pause,
  Play,
  Target,
  Terminal,
  X,
  XCircle,
} from 'lucide-react';
import { isSimplifiedChinese, type TolerantTranscriptEntry, type ToolCallTranscriptEntry, type ToolResultTranscriptEntry } from '@rokbot/protocol';
import { bi } from '@/lib/i18n';
import { RokBotLivingAvatar, type BotLivingState } from '@/components/common/LivingAvatar';
import type { RightPanelTab } from '@/stores/ui-store';
import { api } from '@/transport/api-client';

export type BotActivityState =
  | 'spawning'
  | 'thinking'
  | 'working'
  | 'typing'
  | 'needs-you'
  | 'turn-failed';

const TOOL_ACTIVITY_LABELS: ReadonlyArray<{
  match: (name: string) => boolean;
  zh: string;
  en: string;
}> = [
  { match: (n) => /web_?search|search_?web|tavily|perplexity|bing|google_search/.test(n), zh: '正在搜索网页…', en: 'Searching the web…' },
  { match: (n) => /web_?fetch|fetch_?url|read_?webpage|scrape|crawl/.test(n), zh: '正在阅读网页…', en: 'Reading webpage…' },
  { match: (n) => /browser_?nav|browser_?open|playwright|puppeteer|^browser/.test(n), zh: '正在操作浏览器…', en: 'Using browser…' },
  { match: (n) => /read_?file|view_?file|^cat$|get_file/.test(n), zh: '正在读取文件…', en: 'Reading file…' },
  { match: (n) => /write_?file|edit_?file|create_?file|patch_?file|replace_file/.test(n), zh: '正在编写文件…', en: 'Writing file…' },
  { match: (n) => /list_?dir|find_?by_?name|find_?files|glob|grep|ripgrep/.test(n), zh: '正在查找文件…', en: 'Searching files…' },
  { match: (n) => /move_?file|organize|rename_?file|delete_?file/.test(n), zh: '正在整理文件…', en: 'Organizing files…' },
  { match: (n) => /box_?exec|run_?command|^bash$|^shell$|^exec$|terminal/.test(n), zh: '正在运行命令…', en: 'Running command…' },
  { match: (n) => /python|node_eval|code_?interpreter|sandbox_run/.test(n), zh: '正在运行代码…', en: 'Running code…' },
  { match: (n) => /computer_observe|cua_?observe|cua_?screenshot|screenshot|capture_screen/.test(n), zh: '正在查看屏幕…', en: 'Capturing screen…' },
  { match: (n) => /computer_zoom|cua_?zoom/.test(n), zh: '正在放大查看细节…', en: 'Zooming screen region…' },
  { match: (n) => /computer_window|cua_?(?:list_windows|focus_window|active_window|launch_app)/.test(n), zh: '正在管理窗口与应用…', en: 'Managing windows & apps…' },
  { match: (n) => /computer_displays|computer_permissions/.test(n), zh: '正在检查显示器与权限…', en: 'Checking displays & permissions…' },
  { match: (n) => /^cua_|^computer_|click|type_text|hotkey|launch_app/.test(n), zh: '正在操作电脑…', en: 'Using computer…' },
  { match: (n) => /generate_?image|image_?gen|dall_?e|imagen/.test(n), zh: '正在生成图片…', en: 'Generating image…' },
  { match: (n) => /generate_?video|video_?gen|veo/.test(n), zh: '正在生成视频…', en: 'Generating video…' },
  { match: (n) => /synthesize_?speech|^tts$|audio_?gen/.test(n), zh: '正在生成语音…', en: 'Generating audio…' },
  { match: (n) => /send_?voice_?note|sendvoicenote/.test(n), zh: '正在合成语音…', en: 'Generating voice note…' },
  { match: (n) => /read_?spilled_?output|readspilledoutput/.test(n), zh: '正在查阅完整输出…', en: 'Reading full output…' },
  { match: (n) => /tool_?search|toolsearch/.test(n), zh: '正在按需加载工具…', en: 'Loading tools on demand…' },
  { match: (n) => /dispatch_?worker_?task|dispatchworkertask/.test(n), zh: '正在处理…', en: 'Working on it…' },
  { match: (n) => /check_?worker_?status|checkworkerstatus/.test(n), zh: '正在查看进度…', en: 'Checking progress…' },
  { match: (n) => /transcribe|whisper|speech_to_text/.test(n), zh: '正在转写语音…', en: 'Transcribing audio…' },
  { match: (n) => /send_?message|sendmessagetoolcall|reply_?user/.test(n), zh: '正在发送消息…', en: 'Sending message…' },
  { match: (n) => /message_?agent|send_?agent_?message|ask_?agent/.test(n), zh: '正在联系其他 Bot…', en: 'Messaging another Bot…' },
  { match: (n) => /subagent|spawn_?agent|delegate/.test(n), zh: '正在处理…', en: 'Working on it…' },
  { match: (n) => /memory_?search|search_?memory|recall/.test(n), zh: '正在检索记忆…', en: 'Searching memory…' },
  { match: (n) => /memory_?write|save_?memory|remember|store_memory/.test(n), zh: '正在记录重点…', en: 'Saving to memory…' },
  { match: (n) => /automation|schedule|routine|cron/.test(n), zh: '正在配置例行任务…', en: 'Configuring routine…' },
  { match: (n) => /emit_?widget|emit_?user_?form/.test(n), zh: '正在准备选项卡片…', en: 'Preparing choice card…' },
  { match: (n) => /canvas/.test(n), zh: '正在构建画布…', en: 'Building canvas…' },
  { match: (n) => /^git_|git_status|git_diff|git_commit/.test(n), zh: '正在操作 Git…', en: 'Running Git operation…' },
  { match: (n) => /sql|query_?db|postgres|sqlite/.test(n), zh: '正在查询数据…', en: 'Querying database…' },
  { match: (n) => /http_?request|^curl$|fetch_api|webhook/.test(n), zh: '正在请求接口…', en: 'Calling API…' },
  { match: (n) => /install_?package|npm|pnpm|pip/.test(n), zh: '正在安装依赖…', en: 'Installing dependencies…' },
  { match: (n) => /^mcp_|:/.test(n), zh: '正在调用连接器…', en: 'Using connector…' },
];

const GENERIC_WORKING_PHRASES: ReadonlyArray<{ zh: string; en: string }> = [
  { zh: '正在一点点推进…', en: 'Making steady progress…' },
  { zh: '正在梳理思路与步骤…', en: 'Working through the steps…' },
  { zh: '正在整理上下文信息…', en: 'Synthesizing context…' },
  { zh: '正在核对细节并准备回复…', en: 'Checking details…' },
];

const THINKING_PHRASES: ReadonlyArray<{ zh: string; en: string }> = [
  { zh: '正在思考…', en: 'Thinking…' },
  { zh: '正在推理分析…', en: 'Reasoning through this…' },
  { zh: '正在权衡方案…', en: 'Weighing options…' },
];

export function resolveToolActivityLabel(
  toolName: string | undefined,
  lang: import('@/lib/i18n').Lang,
): string | null {
  if (!toolName) return null;
  const norm = toolName.trim().toLowerCase();
  if (!norm) return null;
  for (const rule of TOOL_ACTIVITY_LABELS) {
    if (rule.match(norm)) {
      return bi(rule.zh, rule.en, lang);
    }
  }
  return bi('正在处理中…', 'Working on it…', lang);
}

const BARE_SHELL_NAME_RE = /^(?:\/(?:usr\/)?bin\/)?(?:bash|sh|zsh|dash|fish|pwsh|powershell(?:\.exe)?|cmd(?:\.exe)?)$/i;
const SHELL_FLAG_TOKEN_RE = /^-(?:[il]*c)$|^\/c$/i;

function unwrapWebShellCommand(command: string, rawArgs?: unknown): string {
  const cmd = command.trim();
  const argList = Array.isArray(rawArgs)
    ? rawArgs.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
    : [];
  if (BARE_SHELL_NAME_RE.test(cmd)) {
    if (argList.length === 0) return '';
    const flagIdx = argList.findIndex((a) => SHELL_FLAG_TOKEN_RE.test(a.trim()));
    if (flagIdx >= 0 && flagIdx + 1 < argList.length) {
      return argList.slice(flagIdx + 1).join(' ').trim();
    }
    const joined = argList.filter((a) => !SHELL_FLAG_TOKEN_RE.test(a.trim())).join(' ').trim();
    return BARE_SHELL_NAME_RE.test(joined) ? '' : joined;
  }
  const inlineMatch = cmd.match(
    /^(?:\/(?:usr\/)?bin\/)?(?:bash|sh|zsh|dash|pwsh|powershell(?:\.exe)?|cmd(?:\.exe)?)\s+(?:-[il]*c|\/c)\s+([\s\S]+)$/i,
  );
  if (inlineMatch?.[1]) {
    const inner = inlineMatch[1].trim().replace(/^(['"])([\s\S]*)\1$/, '$2').trim();
    return BARE_SHELL_NAME_RE.test(inner) ? '' : inner;
  }
  if (argList.length > 0) {
    return `${cmd} ${argList.join(' ')}`.trim();
  }
  return cmd;
}

const WEB_RAW_SHELL_START_RE =
  /^(?:\/(?:usr|bin|opt|var|tmp|home|Users)\/\S+|~\/\S+|\.{1,2}\/\S+|[A-Z_][A-Z0-9_]*=\S+\s+|(?:ssh|scp|rsync|cd|git|pnpm|npm|npx|yarn|bun|bash|sh|zsh|dash|fish|pwsh|powershell|cmd|curl|wget|python3?|node|tsx|ts-node|ruby|perl|go|cargo|swift|xcodebuild|(?:\.\/)?gradlew|gradle|mvn|docker|kubectl|gh|rg|grep|find|ls|cat|head|tail|sed|awk|jq|mkdir|rm|cp|mv|chmod|chown|touch|sleep|kill|pkill|lsof|ps|env|export|source|eval|sudo|sqlite3|psql|mysql|vitest|pytest|jest|ffmpeg|sips|tar|unzip|zip)(?:\s|$))/i;

const WEB_RAW_SHELL_SYNTAX_RE =
  /(?:\s-[A-Za-z](?:\s|$)|\s--[A-Za-z0-9_-]+|&&|\|\||\|[^|]|;\s*\S|\$\(|`[^`]+`|~\/|\/(?:Users|home|var|tmp)\/)/;

const WEB_SIMPLE_KEEP_SUFFIX_RE =
  /^(?:(?:pnpm|npm|yarn|vitest|pytest|jest|swift|cargo|go|git)\s+(?:test|build|status|diff|log|check|lint)(?:\s+[a-zA-Z0-9_.-]+)?|vitest|pytest|jest)$/i;

export function looksLikeCommandOrCode(raw: string | null | undefined): boolean {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return false;
  if (WEB_RAW_SHELL_START_RE.test(trimmed)) return true;
  if (WEB_RAW_SHELL_SYNTAX_RE.test(trimmed)) return true;
  return false;
}

const WEB_SSH_ARG_FLAGS = new Set([
  '-b', '-c', '-D', '-E', '-e', '-F', '-I', '-i', '-J', '-L', '-l', '-m',
  '-O', '-o', '-p', '-Q', '-R', '-S', '-W', '-w',
]);

function formatWebSshHost(rawHost: string): string | undefined {
  const cleaned = rawHost.trim().replace(/^[^@]+@/, '');
  if (!cleaned || cleaned.startsWith('-')) return undefined;
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(cleaned) || cleaned.includes(':')) return undefined;
  if (cleaned.length > 32 || !/^[a-zA-Z0-9._-]+$/.test(cleaned)) return undefined;
  const shortAcronyms = new Set(['mbp', 'imac', 'mac', 'vm', 'nas', 'ci', 'dev', 'prod', 'gpu', 'ssh']);
  if (shortAcronyms.has(cleaned.toLowerCase())) return cleaned.toUpperCase();
  return cleaned;
}

function extractWebSshTarget(cmd: string): { host?: string; innerCmd: string } | null {
  const trimmed = cmd.trim();
  if (!/^ssh(?:\s|$)/i.test(trimmed)) return null;
  const tokens: string[] = [];
  const tokenRe = /'([^']*)'|"([^"]*)"|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = tokenRe.exec(trimmed)) !== null) {
    tokens.push(m[1] ?? m[2] ?? m[3] ?? '');
  }
  if (tokens.length === 0 || tokens[0]!.toLowerCase() !== 'ssh') return null;
  let idx = 1;
  while (idx < tokens.length) {
    const tok = tokens[idx]!;
    if (tok === '--') {
      idx += 1;
      break;
    }
    if (tok.startsWith('-')) {
      if (WEB_SSH_ARG_FLAGS.has(tok) && idx + 1 < tokens.length) idx += 2;
      else idx += 1;
      continue;
    }
    break;
  }
  const host = idx < tokens.length ? formatWebSshHost(tokens[idx]!) : undefined;
  const innerCmd = idx + 1 < tokens.length ? tokens.slice(idx + 1).join(' ').trim() : '';
  return { ...(host ? { host } : {}), innerCmd };
}

function truncateProgressLabel(text: string, maxChars = 40): string {
  const chars = Array.from(text);
  if (chars.length <= maxChars) return text;
  return `${chars.slice(0, maxChars).join('').trimEnd()}…`;
}

function classifyWebShellIntent(
  rawCmd: string,
  lang: import('@/lib/i18n').Lang,
  remotePrefix: boolean,
): string | null {
  const cmd = rawCmd.toLowerCase();
  if (!cmd) return null;
  const sshInfo = !remotePrefix ? extractWebSshTarget(rawCmd) : null;
  if (sshInfo) {
    const innerLower = sshInfo.innerCmd.toLowerCase();
    const hostSuffixZh = sshInfo.host ? `（${sshInfo.host}）` : '';
    const hostSuffixEn = sshInfo.host ? ` (${sshInfo.host})` : '';
    if (/\b(?:gh\s+(?:run\s+watch|pr\s+checks\b.*--watch)|circleci|buildkite)\b/.test(innerLower)) {
      return hostSuffixZh
        ? bi(`在远程主机等待 CI${hostSuffixZh}…`, `Waiting for CI${hostSuffixEn}…`, lang)
        : bi('等待 CI…', 'Waiting for CI…', lang);
    }
    if (/\b(?:vitest|pytest|jest|go\s+test|swift\s+test|cargo\s+test|npm\s+test|pnpm\s+test)\b|gradlew.*\btest\b/.test(innerLower)) {
      return bi(`在远程主机运行测试${hostSuffixZh}…`, `Running remote tests${hostSuffixEn}…`, lang);
    }
    if (/\b(?:pnpm\s+build|npm\s+run\s+build|tsc|xcodebuild|gradle|cargo\s+build|vite\s+build|esbuild)\b/.test(innerLower)) {
      return bi(`在远程主机编译构建${hostSuffixZh}…`, `Building on remote host${hostSuffixEn}…`, lang);
    }
    if (/\bgit\b/.test(innerLower)) {
      return bi(`在远程主机操作代码库${hostSuffixZh}…`, `Running Git on remote host${hostSuffixEn}…`, lang);
    }
    return sshInfo.host
      ? bi(`正在远程主机执行命令${hostSuffixZh}…`, `Running remote command${hostSuffixEn}…`, lang)
      : bi('正在连接远程主机…', 'Connecting to remote host…', lang);
  }
  if (/\b(?:gh\s+(?:run\s+watch|pr\s+checks\b.*--watch))\b/.test(cmd)) {
    return remotePrefix
      ? bi('正在远程电脑等待 CI…', 'Waiting for CI on remote host…', lang)
      : bi('等待 CI…', 'Waiting for CI…', lang);
  }
  if (/\b(?:gh\s+(?:run|pr)|circleci|buildkite)\b/.test(cmd)) {
    return remotePrefix
      ? bi('正在远程电脑检查 CI 状态…', 'Checking CI on remote host…', lang)
      : bi('正在检查 CI 状态…', 'Checking CI status…', lang);
  }
  if (/\b(?:ego-browser|playwright|puppeteer|chromium|chrome)\b/.test(cmd)) {
    return remotePrefix
      ? bi('正在远程电脑操作浏览器…', 'Automating remote browser…', lang)
      : bi('正在操作浏览器…', 'Using browser…', lang);
  }
  if (/\b(?:scp|rsync)\b/.test(cmd)) {
    return remotePrefix
      ? bi('正在远程电脑连接主机…', 'Connecting via remote host…', lang)
      : bi('正在连接远程主机…', 'Connecting to remote host…', lang);
  }
  if (/\bsleep\b/.test(cmd)) {
    return bi('正在等待执行完成…', 'Waiting for completion…', lang);
  }
  if (/\b(?:grep|rg|ripgrep|find)\b/.test(cmd)) {
    return remotePrefix
      ? bi('正在远程电脑检索日志与文件…', 'Searching files on remote host…', lang)
      : bi('正在检索日志与文件…', 'Searching logs & files…', lang);
  }
  if (/\b(?:vitest|pytest|jest|go\s+test|swift\s+test|cargo\s+test|npm\s+test|pnpm\s+test)\b|gradlew.*\btest\b/.test(cmd)) {
    return remotePrefix
      ? bi('正在远程电脑运行测试…', 'Running tests on remote host…', lang)
      : bi('正在运行测试…', 'Running tests…', lang);
  }
  if (/\b(?:pnpm\s+build|npm\s+run\s+build|tsc|xcodebuild|gradle|cargo\s+build|vite\s+build|esbuild)\b/.test(cmd)) {
    return remotePrefix
      ? bi('正在远程电脑编译构建…', 'Building on remote host…', lang)
      : bi('正在编译检查…', 'Building & typechecking…', lang);
  }
  if (/\bgit\b/.test(cmd)) {
    return remotePrefix
      ? bi('正在远程电脑执行 Git 操作…', 'Running Git on remote host…', lang)
      : bi('正在执行 Git 操作…', 'Running Git operation…', lang);
  }
  if (/\b(?:cat|head|tail|less)\b/.test(cmd)) {
    return remotePrefix
      ? bi('正在远程电脑读取文件…', 'Reading file on remote host…', lang)
      : bi('正在读取文件…', 'Reading file…', lang);
  }
  if (/\b(?:curl|wget)\b/.test(cmd)) {
    return remotePrefix
      ? bi('正在远程电脑请求接口…', 'Calling API from remote host…', lang)
      : bi('正在请求接口…', 'Calling endpoint…', lang);
  }
  if (/\b(?:diff|jq|awk|sed)\b/.test(cmd)) {
    return remotePrefix
      ? bi('正在远程电脑比对与处理数据…', 'Processing data on remote host…', lang)
      : bi('正在比对与处理数据…', 'Processing data…', lang);
  }
  if (/\b(?:python3?|node|tsx|ts-node|ruby|perl)\b/.test(cmd)) {
    return remotePrefix
      ? bi('正在远程电脑运行脚本…', 'Running script on remote host…', lang)
      : bi('正在运行脚本…', 'Running script…', lang);
  }
  return null;
}

/**
 * Refine shell/exec and `computer_window` labels with a concise command-aware
 * description while keeping `extractToolActivityDetail` showing the redacted preview.
 */
export function resolveCommandAwareToolLabel(
  toolName: string | undefined,
  detail: string | null | undefined,
  lang: import('@/lib/i18n').Lang,
  input?: Record<string, unknown> | null,
): string | null {
  if (!toolName) return null;
  const norm = toolName.trim().toLowerCase();
  const op = typeof input?.operation === 'string' ? input.operation.trim().toLowerCase() : '';
  const hasCommandInput = typeof input?.command === 'string' && input.command.trim().length > 0;
  const looksLikeShellDetail = Boolean(
    detail &&
      (BARE_SHELL_NAME_RE.test(detail.trim()) ||
        classifyWebShellIntent(detail, lang, false) !== null),
  );

  if (norm === 'computer_window') {
    if (op === 'local_exec' || hasCommandInput || (!op && looksLikeShellDetail)) {
      const unwrapped = hasCommandInput
        ? unwrapWebShellCommand(String(input!.command), input?.args)
        : detail ?? '';
      return (
        classifyWebShellIntent(unwrapped, lang, true) ??
        bi('正在远程电脑执行命令…', 'Running remote command…', lang)
      );
    }
    if (op === 'launch_app') return bi('正在打开应用…', 'Launching app…', lang);
    if (op === 'focus') return bi('正在切换窗口…', 'Focusing window…', lang);
    if (op === 'list' || op === 'active') return bi('正在查看桌面窗口…', 'Inspecting windows…', lang);
    if (op === 'clipboard_read' || op === 'clipboard_write') {
      return bi('正在读写剪贴板…', 'Accessing clipboard…', lang);
    }
  }

  if (/box_?exec|await_?shell|run_?command|^bash$|^zsh$|^sh$|^shell$|^exec$|terminal/.test(norm)) {
    const unwrapped = hasCommandInput
      ? unwrapWebShellCommand(String(input!.command), input?.args)
      : detail ?? '';
    const intent = classifyWebShellIntent(unwrapped, lang, false);
    if (intent) return intent;
  }

  return resolveToolActivityLabel(toolName, lang);
}

const RAW_STEP_PREFIX_RE = /^(?:第\s*\d+\s*步|step\s*#?\d+)\s*[·:\-]\s*/i;
const RAW_TOOL_TOKEN_RE = /^[a-zA-Z][a-zA-Z0-9]*(?:_[a-zA-Z0-9]+)+$|^(?:computer|box|cua|oasis|mcp)[_a-zA-Z0-9.:-]*$/i;

/**
 * Sanitizes legacy/raw host progress strings like `第 3 步 · computer_window · bash`
 * into friendly localized phrasing while preserving natural-language task titles.
 */
const HOST_ZH_STEP_LABELS: ReadonlyArray<[string, string]> = [
  // Remote computer shell-intent variants (`turn-steer.ts`: `在远程电脑${intent}`)
  ['在远程电脑操作浏览器采集页面', 'Automating remote browser'],
  ['在远程电脑检索代码与日志', 'Searching remote files & logs'],
  ['在远程电脑查看文件与日志', 'Inspecting remote files & logs'],
  ['在远程电脑处理媒体与文档', 'Processing remote media & docs'],
  ['在远程电脑比对与处理数据', 'Processing remote data'],
  ['在远程电脑分析与处理数据', 'Processing remote data'],
  ['在远程电脑执行 Git 操作', 'Running remote Git operation'],
  ['在远程电脑连接远程主机', 'Connecting via remote host'],
  ['在远程电脑查阅代码变更', 'Reviewing remote code changes'],
  ['在远程电脑检查仓库状态', 'Checking remote repo status'],
  ['在远程电脑请求网络接口', 'Calling remote web API'],
  ['在远程电脑获取网络数据', 'Fetching remote web data'],
  ['在远程电脑执行命令', 'Running remote command'],
  ['在远程电脑运行测试', 'Running remote tests'],
  ['在远程电脑编译构建', 'Building remote project'],
  ['在远程电脑查询数据', 'Querying remote database'],
  // Shell-intent labels (`classifyShellCommandIntent`)
  ['操作浏览器采集页面', 'Automating browser'],
  ['检索代码与日志', 'Searching files & logs'],
  ['查看文件与日志', 'Inspecting files & logs'],
  ['处理媒体与文档', 'Processing media & docs'],
  ['比对与处理数据', 'Processing data'],
  ['分析与处理数据', 'Processing data'],
  ['执行 Git 操作', 'Running Git operation'],
  ['连接远程主机', 'Connecting to remote host'],
  ['查阅代码变更', 'Reviewing code changes'],
  ['检查仓库状态', 'Checking repo status'],
  ['请求网络接口', 'Calling web API'],
  ['获取网络数据', 'Fetching web data'],
  ['查询数据', 'Querying database'],
  ['运行测试', 'Running tests'],
  ['编译构建', 'Building project'],
  // Semantic tool step labels (`formatSemanticToolStep`) and Host status labels
  ['检查电脑权限与显示器', 'Checking display & permissions'],
  ['读取系统与连接信息', 'Checking system & connectors'],
  ['放大查看屏幕细节', 'Zooming screen detail'],
  ['检索记忆与笔记', 'Searching memory & notes'],
  ['查阅资料与笔记', 'Reading notes & library'],
  ['加载与更新技能', 'Managing skill'],
  ['协同群聊与成员', 'Managing bots & group'],
  ['生成文档与截图', 'Rendering document'],
  ['管理文件变更', 'Managing file changes'],
  ['浏览目录文件', 'Listing files'],
  ['加载所需工具', 'Loading tools'],
  ['查阅完整输出', 'Reading full output'],
  ['查看处理进度', 'Checking progress'],
  ['补充处理要求', 'Updating task'],
  ['停止当前处理', 'Stopping task'],
  ['转接语音通话', 'Transferring voice call'],
  ['更新任务清单', 'Updating task list'],
  ['管理例行任务', 'Managing routine'],
  ['准备交互卡片', 'Preparing card'],
  ['更新执行计划', 'Updating plan'],
  ['推进长期目标', 'Advancing goal'],
  ['操作电脑界面', 'Operating computer'],
  ['查看桌面窗口', 'Inspecting windows'],
  ['管理桌面窗口', 'Managing windows'],
  ['查看屏幕画面', 'Viewing screen'],
  ['调用外部工具', 'Calling external tool'],
  ['等待你的回复', 'Waiting for your reply'],
  ['等待远程命令返回', 'Waiting for remote command'],
  ['等待 CI 工作流完成', 'Waiting for CI workflow'],
  ['等待 CI 检查结果', 'Waiting for CI check'],
  ['等待远程测试结果', 'Waiting for remote tests'],
  ['等待测试结果', 'Waiting for test results'],
  ['等待编译构建完成', 'Waiting for build'],
  ['等待后台任务完成', 'Waiting for background task'],
  ['后台执行中，等待完成', 'Running in background'],
  ['等待任务完成', 'Waiting for completion'],
  ['等待 CI', 'Waiting for CI'],
  ['检查 CI 状态', 'Checking CI status'],
  ['操作浏览器', 'Using browser'],
  ['读写剪贴板', 'Accessing clipboard'],
  ['后台处理中', 'Running in background'],
  ['后台执行命令', 'Running background command'],
  ['计划待确认', 'Plan awaiting approval'],
  ['执行命令', 'Running command'],
  ['读取文件', 'Reading file'],
  ['写入文件', 'Writing file'],
  ['修改代码', 'Editing file'],
  ['检索代码', 'Searching code'],
  ['创建目录', 'Creating folder'],
  ['传输文件', 'Transferring file'],
  ['开始处理', 'Starting task'],
  ['合成语音', 'Synthesizing voice'],
  ['转写语音', 'Transcribing audio'],
  ['生成图片', 'Generating image'],
  ['生成视频', 'Generating video'],
  ['更新记忆', 'Updating memory'],
  ['保存笔记', 'Saving note'],
  ['删除资料', 'Deleting item'],
  ['发送消息', 'Sending message'],
  ['更新画布', 'Updating canvas'],
  ['打开应用', 'Launching app'],
  ['切换窗口', 'Focusing window'],
  ['搜索网页', 'Searching web'],
  ['阅读网页', 'Reading webpage'],
  ['执行操作', 'Running action'],
  ['运行脚本', 'Running script'],
  ['制定计划', 'Planning'],
  ['目标受阻', 'Goal blocked'],
  ['处理中', 'Working'],
];

const HOST_ZH_PENDING_APPROVAL_RE = /^待确认操作（(\d+)）$/;
const HOST_ZH_PLAN_APPROVAL_RE = /^计划待确认：([\s\S]+)$/;
const HOST_ZH_TARGET_SUFFIX_RE = /^([\s\S]+?)（([A-Za-z0-9._-]+)）$/;
const HOST_ZH_WAITING_HOST_RE = /^等待远程主机\s+([A-Za-z0-9._-]+)\s+返回$/;

/**
 * Localizes known host-generated Simplified Chinese step/status labels (e.g. `执行命令 · npm test`)
 * for non-zh-CN UIs while preserving zh-TW, Japanese, and arbitrary natural-language CJK titles.
 */
export function localizeHostProgressText(text: string, lang: import('@/lib/i18n').Lang): string {
  if (isSimplifiedChinese(lang) || !/[\u3400-\u9FFF]/.test(text)) return text;
  const [rawHead, ...rest] = text.split(' · ');
  const head = (rawHead ?? '').trim();
  const suffix = rest.length ? ` · ${rest.join(' · ')}` : '';

  const approvalMatch = head.match(HOST_ZH_PENDING_APPROVAL_RE);
  if (approvalMatch?.[1]) {
    return `${bi('待确认操作', 'Needs approval', lang)} (${approvalMatch[1]})${suffix}`;
  }

  const planMatch = head.match(HOST_ZH_PLAN_APPROVAL_RE);
  if (planMatch?.[1]) {
    return `${bi('计划待确认', 'Plan awaiting approval', lang)}: ${planMatch[1].trim()}${suffix}`;
  }

  const waitingHostMatch = head.match(HOST_ZH_WAITING_HOST_RE);
  if (waitingHostMatch?.[1]) {
    return `${bi(`等待远程主机 ${waitingHostMatch[1]} 返回`, `Waiting for ${waitingHostMatch[1]}`, lang)}${suffix}`;
  }

  const targetMatch = head.match(HOST_ZH_TARGET_SUFFIX_RE);
  const headCore = (targetMatch?.[1] ?? head).trim();
  const targetHost = targetMatch?.[2]?.trim();
  const hostSuffix = targetHost ? ` (${targetHost})` : '';

  const hadEllipsis = headCore.endsWith('…');
  const core = headCore.replace(/^正在/, '').replace(/…$/, '');
  for (const [zh, en] of HOST_ZH_STEP_LABELS) {
    if (core === zh) {
      const translated = bi(zh, en, lang);
      const withHost = `${translated}${hostSuffix}`;
      const withEllipsis = hadEllipsis && !withHost.endsWith('…') ? `${withHost}…` : withHost;
      return `${withEllipsis}${suffix}`;
    }
  }

  return text;
}

export function humanizeProgressText(
  raw: string | null | undefined,
  lang: import('@/lib/i18n').Lang,
  opts?: { preserveEllipsis?: boolean },
): string {
  const result = humanizeProgressTextInner(raw, lang, opts);
  return localizeHostProgressText(result, lang);
}

function humanizeProgressTextInner(
  raw: string | null | undefined,
  lang: import('@/lib/i18n').Lang,
  opts?: { preserveEllipsis?: boolean },
): string {
  const original = (raw ?? '').trim();
  if (!original) return '';
  const maybeTrimEllipsis = (s: string) => (opts?.preserveEllipsis ? s : s.replace(/…$/, ''));

  // Strip step prefix if paired with a raw tool token (`第 3 步 · computer_window · bash`)
  const withoutStep = original.replace(RAW_STEP_PREFIX_RE, '').trim();
  const hasStepPrefix = withoutStep !== original;

  // Match `tool_name · detail` or `tool_name: detail`
  const sepMatch = withoutStep.match(/^([A-Za-z][A-Za-z0-9_.:-]*)\s*(?:·|:)\s*([\s\S]+)$/);
  if (sepMatch?.[1] && sepMatch[2]) {
    const toolToken = sepMatch[1].trim();
    const tail = sepMatch[2].trim();
    if (
      RAW_TOOL_TOKEN_RE.test(toolToken) ||
      /^(?:bash|sh|zsh|shell|exec)$/i.test(toolToken) ||
      hasStepPrefix
    ) {
      const cleanTail = BARE_SHELL_NAME_RE.test(tail) ? '' : tail;
      const base = (
        resolveCommandAwareToolLabel(toolToken, cleanTail || (BARE_SHELL_NAME_RE.test(tail) ? tail : null), lang) ??
        bi('正在处理中…', 'Working on it…', lang)
      ).replace(/…$/, '');
      if (!cleanTail || BARE_SHELL_NAME_RE.test(cleanTail) || looksLikeCommandOrCode(cleanTail)) {
        return base;
      }
      return `${base} · ${truncateProgressLabel(cleanTail, 32)}`;
    }
  }

  // Handle already-semantic Host labels paired with a raw command tail (`执行命令 · ssh -o ...`)
  const zhSepIdx = withoutStep.indexOf(' · ');
  if (zhSepIdx > 0) {
    const zhHead = withoutStep.slice(0, zhSepIdx).trim();
    const zhTail = withoutStep.slice(zhSepIdx + 3).trim();
    if (zhTail && looksLikeCommandOrCode(zhTail) && !WEB_SIMPLE_KEEP_SUFFIX_RE.test(zhTail)) {
      const cmdIntent = classifyWebShellIntent(unwrapWebShellCommand(zhTail) || zhTail, lang, false);
      return maybeTrimEllipsis(cmdIntent ?? zhHead);
    }
  }

  // Single raw tool token (`computer_window`, `box_exec`, `dispatch_worker_task`)
  if (RAW_TOOL_TOKEN_RE.test(withoutStep) || BARE_SHELL_NAME_RE.test(withoutStep)) {
    const label = resolveCommandAwareToolLabel(
      withoutStep,
      BARE_SHELL_NAME_RE.test(withoutStep) ? withoutStep : null,
      lang,
    );
    return maybeTrimEllipsis(label ?? bi('正在处理中…', 'Working on it…', lang));
  }

  // Never show raw shell commands or CLI flags/paths verbatim
  const unwrapped = unwrapWebShellCommand(withoutStep) || withoutStep;
  if (looksLikeCommandOrCode(withoutStep) || looksLikeCommandOrCode(unwrapped)) {
    const intent = classifyWebShellIntent(unwrapped, lang, false);
    return maybeTrimEllipsis(intent ?? bi('正在执行终端命令…', 'Running command…', lang));
  }

  // Strip trailing bare `· bash` / `· sh` / `· zsh` if somehow still attached
  const strippedBareShell = (hasStepPrefix ? withoutStep : original).replace(
    /\s*·\s*(?:\/(?:usr\/)?bin\/)?(?:bash|sh|zsh|dash|fish)\s*$/i,
    '',
  ).trim();

  const finalText = (hasStepPrefix && strippedBareShell ? strippedBareShell : strippedBareShell || original).trim();
  return truncateProgressLabel(finalText, 40);
}

/**
 * Formats a concise, non-command secondary detail / "waiting for" hint for
 * Task Progress panels. Never leaks raw shell commands.
 */
export function humanizeLiveStepDetail(
  rawDetail: string | null | undefined,
  toolName: string | null | undefined,
  stepTitle: string | null | undefined,
  lang: import('@/lib/i18n').Lang,
): string {
  const detail = (rawDetail ?? '').trim();
  if (!detail || BARE_SHELL_NAME_RE.test(detail)) return '';
  if (looksLikeCommandOrCode(detail)) {
    const sshInfo = extractWebSshTarget(detail);
    if (sshInfo) {
      if (/\b(?:gh\s+run|gh\s+pr\s+checks|circleci|buildkite)\b/i.test(sshInfo.innerCmd)) {
        return bi('等待 CI 检查结果', 'Waiting for CI check', lang);
      }
      if (/\b(?:vitest|pytest|jest|gradlew.*test|pnpm\s+test|npm\s+test|swift\s+test|go\s+test|cargo\s+test)\b/i.test(sshInfo.innerCmd)) {
        return bi('等待远程测试结果', 'Waiting for remote tests', lang);
      }
      return sshInfo.host
        ? bi(`等待远程主机 ${sshInfo.host} 返回`, `Waiting for ${sshInfo.host}`, lang)
        : bi('等待远程命令返回', 'Waiting for remote command', lang);
    }
    const lower = detail.toLowerCase();
    if (/\b(?:gh\s+(?:run\s+watch|pr\s+checks\b.*--watch))\b/.test(lower)) {
      return bi('等待 CI 工作流完成', 'Waiting for CI workflow', lang);
    }
    if (/\b(?:vitest|pytest|jest|go\s+test|swift\s+test|cargo\s+test|npm\s+test|pnpm\s+test)\b|gradlew.*\btest\b/.test(lower)) {
      return bi('等待测试结果', 'Waiting for test results', lang);
    }
    if (/\b(?:pnpm\s+build|npm\s+run\s+build|tsc|xcodebuild|gradle|cargo\s+build|vite\s+build|esbuild)\b/.test(lower)) {
      return bi('等待编译构建完成', 'Waiting for build', lang);
    }
    if (/\bsleep\b/.test(lower)) {
      return bi('等待任务完成', 'Waiting for completion', lang);
    }
    return bi('等待命令执行返回', 'Waiting for command output', lang);
  }
  const localized = localizeHostProgressText(detail, lang);
  const normTitle = (stepTitle ?? '').trim().toLowerCase().replace(/^正在/, '').replace(/…$/, '');
  const normLoc = localized.trim().toLowerCase().replace(/^正在/, '').replace(/…$/, '');
  if (!normLoc || (normTitle && (normTitle === normLoc || normTitle.includes(normLoc)))) {
    return '';
  }
  return truncateProgressLabel(localized, 40);
}

export function formatElapsedCompact(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  if (s < 60) return '';
  const totalMinutes = Math.floor(s / 60);
  if (totalMinutes < 60) return `${totalMinutes}m`;
  const h = Math.floor(totalMinutes / 60);
  const m = totalMinutes % 60;
  return m > 0 ? `${h}h ${m}m` : `${h}h`;
}

export function formatToolElapsed(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  if (s < 10) return '';
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return rem > 0 ? `${m}m ${rem}s` : `${m}m`;
}

const TOOL_DETAIL_SECRET_RE =
  /\b(?:sk-[a-zA-Z0-9_-]{8,}|gh[pousr]_[a-zA-Z0-9]{12,}|xox[baprs]-[a-zA-Z0-9-]{12,}|AIza[0-9A-Za-z_-]{12,})\b/g;

export function extractToolActivityDetail(tc: ToolCallTranscriptEntry): string | null {
  const input = (tc as { input?: unknown }).input;
  if (!input || typeof input !== 'object') return null;
  const rec = input as Record<string, unknown>;
  const toolName = String(tc.name ?? tc.toolName ?? '').trim().toLowerCase();

  let raw = '';
  if (typeof rec.stepSummary === 'string' && rec.stepSummary.trim()) {
    raw = rec.stepSummary;
  } else if (toolName === 'computer_window') {
    const op = typeof rec.operation === 'string' ? rec.operation.trim().toLowerCase() : '';
    if (op === 'local_exec' || typeof rec.command === 'string') {
      raw = typeof rec.command === 'string' ? unwrapWebShellCommand(rec.command, rec.args) : '';
    } else if (op === 'launch_app' || op === 'focus') {
      raw =
        typeof rec.appName === 'string' && rec.appName.trim()
          ? rec.appName
          : typeof rec.title === 'string' && rec.title.trim()
            ? rec.title
            : '';
    }
  } else if (typeof rec.command === 'string') {
    raw = unwrapWebShellCommand(rec.command, rec.args);
  } else if (typeof rec.path === 'string') {
    raw = rec.path;
  } else if (typeof rec.query === 'string') {
    raw = rec.query;
  } else if (typeof rec.url === 'string') {
    raw = rec.url;
  } else if (typeof rec.pattern === 'string') {
    raw = rec.pattern;
  }

  const cleaned = raw
    .replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer ***')
    .replace(TOOL_DETAIL_SECRET_RE, '***')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned || BARE_SHELL_NAME_RE.test(cleaned)) return null;
  return cleaned.length > 44 ? `${cleaned.slice(0, 43)}…` : cleaned;
}

export interface ActivityEvaluation {
  active: boolean;
  state: BotActivityState;
  activeToolName: string | null;
  activeToolDetail: string | null;
  activeToolInput?: Record<string, unknown> | null;
  activeToolStartedAtMs: number | null;
  turnToolCount: number;
  graceMs: number;
}

export function hasVisibleStreamingMessage(entries: readonly TolerantTranscriptEntry[]): boolean {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const e = entries[i]!;
    if (e.kind === 'turn-ended') return false;
    if (e.kind !== 'message' && e.kind !== 'send-message' && e.kind !== 'agent-message') continue;
    const rec = e as {
      role?: string;
      isStreaming?: boolean;
      streaming?: boolean;
      content?: unknown;
      text?: unknown;
      message?: { content?: unknown; text?: unknown };
    };
    if (rec.role === 'user') continue;
    if (rec.isStreaming !== true && rec.streaming !== true) continue;
    const raw =
      (typeof rec.content === 'string' && rec.content) ||
      (typeof rec.text === 'string' && rec.text) ||
      (typeof rec.message?.content === 'string' && rec.message.content) ||
      (typeof rec.message?.text === 'string' && rec.message.text) ||
      '';
    if (raw.trim().length > 0) return true;
  }
  return false;
}

export function inferActiveTranscriptRun(
  entries: readonly TolerantTranscriptEntry[],
  nowMs = Date.now(),
): boolean {
  const completedIds = new Set<string>();
  for (const e of entries) {
    if (e.kind === 'tool-result') {
      const tr = e as ToolResultTranscriptEntry;
      const key = tr.toolCallId ?? tr.callId;
      if (key) completedIds.add(key);
    }
  }
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const e = entries[i]!;
    if (e.kind === 'turn-ended') return false;
    if (e.kind === 'message' && (e as { role?: string }).role === 'user') break;
    if (e.kind === 'tool-call') {
      const tc = e as ToolCallTranscriptEntry;
      const key = tc.toolCallId ?? tc.callId ?? tc.id;
      const status = String(tc.status ?? '').toLowerCase();
      const done =
        status === 'done' ||
        status === 'completed' ||
        status === 'error' ||
        status === 'failed' ||
        status === 'cancelled' ||
        (key ? completedIds.has(key) : false);
      if (!done) {
        if (status === 'running' || status === 'pending' || status === 'in_progress') {
          return true;
        }
        if (typeof tc.timestampMs === 'number' && nowMs - tc.timestampMs < 10 * 60 * 1000) {
          return true;
        }
      }
    }
    if (e.kind === 'reasoning') {
      const rec = e as { isStreaming?: boolean; streaming?: boolean };
      if (rec.isStreaming === true || rec.streaming === true) {
        return true;
      }
    }
  }
  return false;
}

interface ActiveProgressWorkerPreviewItem {
  id: string;
  title?: string;
  activity?: string;
  model?: string;
  steps?: number;
  startedAtMs?: number;
  kind?: 'subagent' | 'job' | 'acp';
}

interface ParsedActiveProgressForActivity {
  currentStep?: string;
  title?: string;
  summary?: string;
  runningWorkers: number;
  runningJobs: number;
  planStatus?: string;
  planTitle?: string;
  goalStatus?: string;
  goalObjective?: string;
  goalRound?: number;
  goalMaxRounds?: number;
  touchedFilesCount: number;
  lastVerificationPassed: boolean | null;
  liveStep?: {
    stepIndex?: number;
    toolName?: string;
    detail?: string;
    startedAtMs?: number;
  };
  workersPreview: ActiveProgressWorkerPreviewItem[];
}

function parseActiveProgressForActivity(raw: unknown): ParsedActiveProgressForActivity | null {
  if (!raw || typeof raw !== 'object') return null;
  const ap = raw as Record<string, unknown>;
  const toCount = (v: unknown) =>
    typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0;
  return {
    currentStep: typeof ap.currentStep === 'string' ? ap.currentStep : undefined,
    title: typeof ap.title === 'string' ? ap.title : undefined,
    summary: typeof ap.summary === 'string' ? ap.summary : undefined,
    runningWorkers: toCount(ap.runningWorkers),
    runningJobs: toCount(ap.runningJobs),
    planStatus: typeof ap.planStatus === 'string' ? ap.planStatus : undefined,
    planTitle: typeof ap.planTitle === 'string' ? ap.planTitle : undefined,
    goalStatus: typeof ap.goalStatus === 'string' ? ap.goalStatus : undefined,
    goalObjective: typeof ap.goalObjective === 'string' ? ap.goalObjective : undefined,
    goalRound: typeof ap.goalRound === 'number' && Number.isFinite(ap.goalRound) ? ap.goalRound : undefined,
    goalMaxRounds: typeof ap.goalMaxRounds === 'number' && Number.isFinite(ap.goalMaxRounds) ? ap.goalMaxRounds : undefined,
    touchedFilesCount: toCount(ap.touchedFilesCount),
    lastVerificationPassed:
      typeof ap.lastVerificationPassed === 'boolean' ? ap.lastVerificationPassed : null,
    liveStep:
      ap.liveStep && typeof ap.liveStep === 'object'
        ? (ap.liveStep as ParsedActiveProgressForActivity['liveStep'])
        : undefined,
    workersPreview: Array.isArray(ap.workersPreview)
      ? (ap.workersPreview.filter((x) => x && typeof x === 'object') as ActiveProgressWorkerPreviewItem[])
      : [],
  };
}

export function evaluateBotActivity(params: {
  entries: readonly TolerantTranscriptEntry[];
  isRunning: boolean;
  isComposingMessage?: boolean;
  needsUser?: boolean;
  hasFailedSend?: boolean;
  runStartedAtMs?: number | null;
  nowMs?: number;
  streamingRepliesEnabled?: boolean;
  activeProgress?: unknown;
}): ActivityEvaluation {
  const {
    entries,
    isRunning,
    isComposingMessage = false,
    needsUser = false,
    hasFailedSend = false,
    runStartedAtMs,
    nowMs = Date.now(),
    streamingRepliesEnabled = true,
    activeProgress,
  } = params;
  const parsedAp = parseActiveProgressForActivity(activeProgress);
  const bgWorkerCount = Math.max(
    (parsedAp?.runningWorkers ?? 0) + (parsedAp?.runningJobs ?? 0),
    parsedAp?.workersPreview?.length ?? 0,
  );

  // Suppressed on failed user send
  if (hasFailedSend) {
    return { active: false, state: 'working', activeToolName: null, activeToolDetail: null, activeToolStartedAtMs: null, turnToolCount: 0, graceMs: 0 };
  }

  // Hidden immediately only when live streaming is enabled and a visible assistant message is actively streaming text
  if (streamingRepliesEnabled && hasVisibleStreamingMessage(entries)) {
    return { active: false, state: 'typing', activeToolName: null, activeToolDetail: null, activeToolStartedAtMs: null, turnToolCount: 0, graceMs: 0 };
  }

  // If streaming is disabled and an assistant entry is still streaming, keep composing activity row visible
  if (!streamingRepliesEnabled && hasVisibleStreamingMessage(entries)) {
    return { active: true, state: 'typing', activeToolName: null, activeToolDetail: null, activeToolStartedAtMs: null, turnToolCount: 0, graceMs: 0 };
  }

  // Check tail turn-ended error
  const lastEntry = entries[entries.length - 1];
  if (!isRunning && lastEntry?.kind === 'turn-ended' && (lastEntry as { status?: string }).status === 'error') {
    return { active: true, state: 'turn-failed', activeToolName: null, activeToolDetail: null, activeToolStartedAtMs: null, turnToolCount: 0, graceMs: 0 };
  }

  if (needsUser && !isRunning) {
    return { active: true, state: 'needs-you', activeToolName: null, activeToolDetail: null, activeToolStartedAtMs: null, turnToolCount: 0, graceMs: 0 };
  }

  if (!isRunning && !isComposingMessage) {
    if (bgWorkerCount > 0) {
      return { active: true, state: 'working', activeToolName: null, activeToolDetail: null, activeToolStartedAtMs: null, turnToolCount: 0, graceMs: 0 };
    }
    return { active: false, state: 'working', activeToolName: null, activeToolDetail: null, activeToolStartedAtMs: null, turnToolCount: 0, graceMs: 0 };
  }

  if (isComposingMessage) {
    return { active: true, state: 'typing', activeToolName: null, activeToolDetail: null, activeToolStartedAtMs: null, turnToolCount: 0, graceMs: 0 };
  }

  // Detect active pending/running tool-call at tail & count tool steps in current turn
  const completedIds = new Set<string>();
  for (const e of entries) {
    if (e.kind === 'tool-result') {
      const tr = e as ToolResultTranscriptEntry;
      const key = tr.toolCallId ?? tr.callId;
      if (key) completedIds.add(key);
    }
  }
  let activeToolName: string | null = null;
  let activeToolDetail: string | null = null;
  let activeToolInput: Record<string, unknown> | null = null;
  let activeToolStartedAtMs: number | null = null;
  let turnToolCount = 0;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const e = entries[i]!;
    if (e.kind === 'message' && (e as { role?: string }).role === 'user') break;
    if (e.kind === 'tool-call') {
      turnToolCount += 1;
      const tc = e as ToolCallTranscriptEntry;
      const key = tc.toolCallId ?? tc.callId ?? tc.id;
      const done =
        tc.status === 'done' ||
        tc.status === 'completed' ||
        tc.status === 'error' ||
        tc.status === 'failed' ||
        tc.status === 'cancelled' ||
        (key ? completedIds.has(key) : false);
      if (!done && !activeToolName) {
        activeToolName = tc.name ?? tc.toolName ?? null;
        activeToolDetail = extractToolActivityDetail(tc);
        activeToolInput =
          tc.input && typeof tc.input === 'object' ? (tc.input as Record<string, unknown>) : null;
        activeToolStartedAtMs = typeof tc.timestampMs === 'number' ? tc.timestampMs : null;
      }
    }
  }

  if (activeToolName) {
    return { active: true, state: 'working', activeToolName, activeToolDetail, activeToolInput, activeToolStartedAtMs, turnToolCount, graceMs: 0 };
  }

  // Recent reasoning -> thinking (immediate living motion)
  if (lastEntry?.kind === 'reasoning') {
    return { active: true, state: 'thinking', activeToolName: null, activeToolDetail: null, activeToolStartedAtMs: null, turnToolCount, graceMs: 0 };
  }

  // Show living Bot avatar motion immediately when spawning/working (matching mobile)
  const elapsed = runStartedAtMs ? nowMs - runStartedAtMs : 0;
  if (elapsed < 2500) {
    return { active: true, state: 'spawning', activeToolName: null, activeToolDetail: null, activeToolStartedAtMs: null, turnToolCount, graceMs: 0 };
  }
  return { active: true, state: 'working', activeToolName: null, activeToolDetail: null, activeToolStartedAtMs: null, turnToolCount, graceMs: 0 };
}

export interface BotActivityRowProps {
  agentId: string;
  agentName: string;
  avatarStyle?: string | null;
  avatarShape?: string | null;
  avatarColor?: string | null;
  avatarUrl?: string | null;
  avatarDataUrl?: string | null;
  avatarVersion?: string | number | null;
  entries: readonly TolerantTranscriptEntry[];
  isRunning: boolean;
  isComposingMessage?: boolean;
  needsUser?: boolean;
  hasFailedSend?: boolean;
  lang: import('@/lib/i18n').Lang;
  /** Skip quiet-onset grace in unit tests or when immediately visible. */
  immediate?: boolean;
  /** When false, keep the activity row visible while an assistant entry is still streaming. */
  streamingRepliesEnabled?: boolean;
  /** Optional quick control callback rendered when a tool runs for >= 15s. */
  onQuickAction?: (text: string) => void;
  /** Structured active progress summary (dual-brain workers, jobs, plan, goal). */
  activeProgress?: unknown;
  /** Optional callback to open right detail panel tab (e.g. 'context' worker inspector). */
  onOpenDetailTab?: (tab: RightPanelTab) => void;
}

type ActivityProjection = Awaited<ReturnType<typeof api.getSessionProjection>>['projection'];

const ACTIVITY_VERIFICATION_FRESHNESS_MS = 30 * 60 * 1000;

export interface ActivityPopoverWorkerDisplay {
  id: string;
  title: string;
  activity?: string;
  model?: string;
  steps?: number;
  startedAtMs?: number;
  kind: 'subagent' | 'acp';
}

export interface ActivityPopoverJobDisplay {
  jobId: string;
  command: string;
  label?: string;
  waitingFor?: string;
  status: string;
  startedAtMs?: number;
}

export interface ActivityPopoverResolved {
  workers: ActivityPopoverWorkerDisplay[];
  jobs: ActivityPopoverJobDisplay[];
  planStatus?: string;
  planTitle?: string;
  hasPlan: boolean;
  goalStatus?: string;
  goalObjective?: string;
  goalRound?: number;
  goalMaxRounds?: number;
  hasGoal: boolean;
  touchedFilesCount: number;
  freshVerificationPassed: boolean | null;
  earliestStartedAtMs: number | null;
  activeBgCount: number;
  needsAttention: boolean;
}

function isRunningSubagentStatus(status: string | undefined): boolean {
  if (!status || !status.trim()) return true;
  const s = status.trim().toLowerCase();
  return s === 'running' || s === 'in_progress';
}

function formatCompactActivityElapsed(sec: number): string {
  const safe = Math.max(0, Math.floor(sec));
  if (safe < 60) return `${safe}s`;
  if (safe < 3600) {
    const m = Math.floor(safe / 60);
    const s = safe % 60;
    return s === 0 ? `${m}m` : `${m}m ${String(s).padStart(2, '0')}s`;
  }
  const h = Math.floor(safe / 3600);
  const m = Math.floor((safe % 3600) / 60);
  return `${h}h ${String(m).padStart(2, '0')}m`;
}

export function resolveActivityPopoverItems(params: {
  activeProgress: unknown;
  projection: ActivityProjection | null;
  isRunning: boolean;
  nowMs?: number;
  fallbackTaskLabel?: string;
}): ActivityPopoverResolved {
  const { activeProgress, projection, isRunning, nowMs = Date.now(), fallbackTaskLabel = 'Background task' } = params;
  const parsedAp = parseActiveProgressForActivity(activeProgress);
  const previewWorkers = parsedAp?.workersPreview ?? [];

  let workers: ActivityPopoverWorkerDisplay[];
  if (projection) {
    const liveSubs: ActivityPopoverWorkerDisplay[] = (projection.activeSubagents ?? [])
      .filter((s) => isRunningSubagentStatus(s.status))
      .slice(0, 8)
      .map((sub) => {
        const prompt = typeof sub.prompt === 'string' && sub.prompt.trim() ? sub.prompt.trim() : '';
        const explicitTitle = typeof sub.title === 'string' && sub.title.trim() ? sub.title.trim() : '';
        const title = prompt ? prompt.slice(0, 60) : explicitTitle || fallbackTaskLabel;
        return {
          id: sub.id,
          title,
          activity: sub.currentActivity || undefined,
          model: sub.model || undefined,
          steps: typeof sub.stepsCompleted === 'number' && sub.stepsCompleted > 0 ? sub.stepsCompleted : undefined,
          startedAtMs: typeof sub.startedAtMs === 'number' && sub.startedAtMs > 0 ? sub.startedAtMs : undefined,
          kind: 'subagent',
        };
      });
    const existingIds = new Set(liveSubs.map((w) => w.id));
    const acpPreview: ActivityPopoverWorkerDisplay[] = previewWorkers
      .filter((w) => w.kind === 'acp' && !existingIds.has(w.id))
      .map((w) => ({
        id: w.id,
        title: (w.title && w.title.trim()) || fallbackTaskLabel,
        activity: w.activity || undefined,
        model: w.model || undefined,
        steps: typeof w.steps === 'number' && w.steps > 0 ? w.steps : undefined,
        startedAtMs: typeof w.startedAtMs === 'number' && w.startedAtMs > 0 ? w.startedAtMs : undefined,
        kind: 'acp',
      }));
    workers = [...liveSubs, ...acpPreview].slice(0, 8);
  } else {
    workers = previewWorkers
      .filter((w) => w.kind !== 'job')
      .slice(0, 8)
      .map((w) => ({
        id: w.id,
        title: (w.title && w.title.trim()) || fallbackTaskLabel,
        activity: w.activity || undefined,
        model: w.model || undefined,
        steps: typeof w.steps === 'number' && w.steps > 0 ? w.steps : undefined,
        startedAtMs: typeof w.startedAtMs === 'number' && w.startedAtMs > 0 ? w.startedAtMs : undefined,
        kind: w.kind === 'acp' ? 'acp' : 'subagent',
      }));
  }

  let jobs: ActivityPopoverJobDisplay[];
  if (projection) {
    jobs = (projection.backgroundJobs ?? [])
      .filter((j) => (j.status ?? '').toLowerCase() === 'running')
      .slice(0, 6)
      .map((j) => ({
        jobId: j.jobId,
        command: j.command ?? '',
        label: j.label || undefined,
        waitingFor: j.waitingFor || undefined,
        status: j.status,
        startedAtMs: typeof j.startedAtMs === 'number' && j.startedAtMs > 0 ? j.startedAtMs : undefined,
      }));
  } else {
    jobs = previewWorkers
      .filter((w) => w.kind === 'job')
      .slice(0, 6)
      .map((w) => ({
        jobId: w.id,
        command: w.title ?? '',
        label: w.title || undefined,
        waitingFor: w.activity || undefined,
        status: 'running',
        startedAtMs: typeof w.startedAtMs === 'number' && w.startedAtMs > 0 ? w.startedAtMs : undefined,
      }));
  }

  const planStatus = projection?.plan?.status ?? parsedAp?.planStatus;
  const planTitle = projection?.plan?.title || parsedAp?.planTitle;
  const hasPlan = planStatus === 'planning' || planStatus === 'awaiting_approval';

  const goalStatus = projection?.goal?.status ?? parsedAp?.goalStatus;
  const goalObjective = projection?.goal?.objective || parsedAp?.goalObjective;
  const goalRound = projection?.goal?.roundsCompleted ?? parsedAp?.goalRound;
  const goalMaxRounds = projection?.goal?.maxRounds ?? parsedAp?.goalMaxRounds;
  const hasGoal = goalStatus === 'active' || goalStatus === 'paused' || goalStatus === 'blocked';

  const activeStartCandidates: number[] = [];
  for (const w of workers) {
    if (typeof w.startedAtMs === 'number' && w.startedAtMs > 0) activeStartCandidates.push(w.startedAtMs);
  }
  for (const j of jobs) {
    if (typeof j.startedAtMs === 'number' && j.startedAtMs > 0) activeStartCandidates.push(j.startedAtMs);
  }
  if (isRunning && typeof parsedAp?.liveStep?.startedAtMs === 'number' && parsedAp.liveStep.startedAtMs > 0) {
    activeStartCandidates.push(parsedAp.liveStep.startedAtMs);
  }
  const earliestStartedAtMs = activeStartCandidates.length > 0 ? Math.min(...activeStartCandidates) : null;

  const touchedFilesCount =
    projection?.workingState?.touchedFiles?.length ?? parsedAp?.touchedFilesCount ?? 0;
  const lastVerif =
    projection?.workingState?.verifications && projection.workingState.verifications.length > 0
      ? projection.workingState.verifications[projection.workingState.verifications.length - 1]
      : null;

  let freshVerificationPassed: boolean | null = null;
  if (lastVerif != null) {
    const at = typeof lastVerif.atMs === 'number' && Number.isFinite(lastVerif.atMs) && lastVerif.atMs > 0
      ? lastVerif.atMs
      : null;
    if (at !== null) {
      const withinWindow = nowMs - at <= ACTIVITY_VERIFICATION_FRESHNESS_MS;
      const afterActiveStart = earliestStartedAtMs === null || at >= earliestStartedAtMs - 60_000;
      freshVerificationPassed = withinWindow && afterActiveStart ? Boolean(lastVerif.passed) : null;
    } else {
      freshVerificationPassed = Boolean(lastVerif.passed);
    }
  } else if (!projection) {
    freshVerificationPassed = parsedAp?.lastVerificationPassed ?? null;
  }

  const activeBgCount = workers.length + jobs.length;
  const needsAttention = planStatus === 'awaiting_approval' || goalStatus === 'blocked';

  return {
    workers,
    jobs,
    planStatus,
    planTitle,
    hasPlan,
    goalStatus,
    goalObjective,
    goalRound,
    goalMaxRounds,
    hasGoal,
    touchedFilesCount,
    freshVerificationPassed,
    earliestStartedAtMs,
    activeBgCount,
    needsAttention,
  };
}

export const BotActivityRow: React.FC<BotActivityRowProps> = ({
  agentId,
  agentName,
  avatarStyle,
  avatarShape,
  avatarColor,
  avatarUrl,
  avatarDataUrl,
  avatarVersion,
  entries,
  isRunning,
  isComposingMessage = false,
  needsUser = false,
  hasFailedSend = false,
  lang,
  immediate = false,
  streamingRepliesEnabled = true,
  onQuickAction,
  activeProgress,
}) => {
  const parsedAp = useMemo(() => parseActiveProgressForActivity(activeProgress), [activeProgress]);
  const activeBgCount = Math.max(
    (parsedAp?.runningWorkers ?? 0) + (parsedAp?.runningJobs ?? 0),
    parsedAp?.workersPreview?.length ?? 0,
  );
  const [expanded, setExpanded] = useState(false);
  const [popoverMounted, setPopoverMounted] = useState(false);
  const [popoverClosing, setPopoverClosing] = useState(false);
  const popoverCloseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [projection, setProjection] = useState<ActivityProjection | null>(null);
  const [actionBusy, setActionBusy] = useState<string | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const [popoverPos, setPopoverPos] = useState<{
    left: number;
    top: number;
    placement: 'above' | 'below';
  }>({ left: 12, top: 12, placement: 'above' });

  const [runStartedAtMs, setRunStartedAtMs] = useState<number | null>(() =>
    isRunning || isComposingMessage || activeBgCount > 0 ? Date.now() : null,
  );
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [phraseIdx, setPhraseIdx] = useState(0);
  const [pokeTick, setPokeTick] = useState(0);

  // Enforce >= 800ms min dwell across ALL step transitions (toolA -> toolB AND tool -> generic)
  const [displayedToolName, setDisplayedToolName] = useState<string | null>(
    () =>
      evaluateBotActivity({
        entries,
        isRunning,
        isComposingMessage,
        needsUser,
        hasFailedSend,
        activeProgress,
      }).activeToolName,
  );
  const stepShownAtRef = useRef<number>(Date.now());
  const stepDwellTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const latestTargetToolRef = useRef<string | null>(displayedToolName);

  // 260ms cubic exit fade + scale
  const [mounted, setMounted] = useState(
    () =>
      !hasFailedSend &&
      !(streamingRepliesEnabled && hasVisibleStreamingMessage(entries)) &&
      evaluateBotActivity({
        entries,
        isRunning,
        isComposingMessage,
        needsUser,
        hasFailedSend,
        streamingRepliesEnabled,
        activeProgress,
      }).active,
  );
  const [fadingOut, setFadingOut] = useState(false);
  const exitTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const projectionEpochRef = useRef(0);
  const projectionRequestSeqRef = useRef(0);
  const currentAgentIdRef = useRef(agentId);
  currentAgentIdRef.current = agentId;

  useEffect(() => {
    projectionEpochRef.current += 1;
    setProjection(null);
    return () => {
      projectionEpochRef.current += 1;
    };
  }, [agentId]);

  const loadProjection = useCallback(async () => {
    if (typeof api.getSessionProjection !== 'function') return;
    const requestAgentId = agentId;
    const requestEpoch = projectionEpochRef.current;
    const requestSeq = ++projectionRequestSeqRef.current;
    try {
      const res = await api.getSessionProjection(requestAgentId);
      if (
        projectionEpochRef.current !== requestEpoch ||
        currentAgentIdRef.current !== requestAgentId ||
        projectionRequestSeqRef.current !== requestSeq
      ) {
        return;
      }
      if (res?.ok && res.projection) {
        setProjection(res.projection);
      }
    } catch {
      // Fall back gracefully to activeProgress.workersPreview
    }
  }, [agentId]);

  useEffect(() => {
    if (popoverCloseTimerRef.current) {
      clearTimeout(popoverCloseTimerRef.current);
      popoverCloseTimerRef.current = null;
    }
    if (expanded) {
      setPopoverMounted(true);
      setPopoverClosing(false);
    } else if (popoverMounted) {
      setPopoverClosing(true);
      popoverCloseTimerRef.current = setTimeout(() => {
        popoverCloseTimerRef.current = null;
        setPopoverMounted(false);
        setPopoverClosing(false);
      }, 140);
    }
    return () => {
      if (popoverCloseTimerRef.current) {
        clearTimeout(popoverCloseTimerRef.current);
        popoverCloseTimerRef.current = null;
      }
    };
  }, [expanded, popoverMounted]);

  useEffect(() => {
    if (isRunning || isComposingMessage || activeBgCount > 0) {
      setRunStartedAtMs((prev) => prev ?? Date.now());
    } else {
      projectionEpochRef.current += 1;
      setRunStartedAtMs(null);
      setExpanded(false);
      setProjection(null);
    }
  }, [isRunning, isComposingMessage, activeBgCount]);

  useEffect(() => {
    if (!expanded) return;
    void loadProjection();
    if (!isRunning && activeBgCount === 0) return;
    const t = setInterval(() => {
      void loadProjection();
    }, 3000);
    return () => clearInterval(t);
  }, [expanded, isRunning, activeBgCount, loadProjection]);

  useEffect(() => {
    if (!expanded) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setExpanded(false);
    };
    const onResize = () => setExpanded(false);
    document.addEventListener('keydown', onKeyDown);
    window.addEventListener('resize', onResize);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('resize', onResize);
    };
  }, [expanded]);

  const evalResult = useMemo(
    () =>
      evaluateBotActivity({
        entries,
        isRunning,
        isComposingMessage,
        needsUser,
        hasFailedSend,
        runStartedAtMs,
        nowMs,
        streamingRepliesEnabled,
        activeProgress,
      }),
    [entries, isRunning, isComposingMessage, needsUser, hasFailedSend, runStartedAtMs, nowMs, streamingRepliesEnabled, activeProgress],
  );

  // 800ms minimum dwell across all step transitions (toolA -> toolB, tool -> generic, generic -> tool)
  useEffect(() => {
    const nextTool = evalResult.activeToolName;
    latestTargetToolRef.current = nextTool;

    if (stepDwellTimerRef.current) {
      clearTimeout(stepDwellTimerRef.current);
      stepDwellTimerRef.current = null;
    }

    if (!evalResult.active) {
      setDisplayedToolName(null);
      return;
    }

    if (nextTool === displayedToolName) {
      return;
    }

    const elapsedDwell = Date.now() - stepShownAtRef.current;
    if (!mounted || elapsedDwell >= 800) {
      stepShownAtRef.current = Date.now();
      setDisplayedToolName(nextTool);
    } else {
      const remaining = Math.max(16, 800 - elapsedDwell);
      stepDwellTimerRef.current = setTimeout(() => {
        stepDwellTimerRef.current = null;
        stepShownAtRef.current = Date.now();
        setDisplayedToolName(latestTargetToolRef.current);
      }, remaining);
    }

    return () => {
      if (stepDwellTimerRef.current) {
        clearTimeout(stepDwellTimerRef.current);
        stepDwellTimerRef.current = null;
      }
    };
  }, [evalResult.activeToolName, evalResult.active, displayedToolName, mounted]);

  // Tick elapsed timer & phrase rotation while active
  useEffect(() => {
    if (!evalResult.active) return;
    const t = setInterval(() => {
      const n = Date.now();
      setNowMs(n);
    }, 500);
    return () => clearInterval(t);
  }, [evalResult.active]);

  useEffect(() => {
    if (!evalResult.active) return;
    const t = setInterval(() => setPhraseIdx((i) => i + 1), 3500);
    return () => clearInterval(t);
  }, [evalResult.active]);

  const effectiveTool = displayedToolName;
  const effectiveGraceMs = immediate || evalResult.activeToolName || effectiveTool ? 0 : evalResult.graceMs;
  const elapsedMs = runStartedAtMs ? Math.max(0, nowMs - runStartedAtMs) : 0;

  const hasStreamingEntry = useMemo(
    () => streamingRepliesEnabled && hasVisibleStreamingMessage(entries),
    [entries, streamingRepliesEnabled],
  );

  const shouldBeVisible =
    !hasFailedSend &&
    !hasStreamingEntry &&
    evalResult.active &&
    (effectiveGraceMs === 0 || elapsedMs >= effectiveGraceMs);

  // Schedule wakeup when grace period expires
  useEffect(() => {
    if (!evalResult.active || shouldBeVisible || effectiveGraceMs <= elapsedMs) return;
    const remaining = Math.max(16, effectiveGraceMs - elapsedMs);
    const t = setTimeout(() => setNowMs(Date.now()), remaining);
    return () => clearTimeout(t);
  }, [evalResult.active, shouldBeVisible, effectiveGraceMs, elapsedMs]);

  // Immediate mount/unmount so living Bot motion appears cleanly and never leaves a bottom jump ghost
  useEffect(() => {
    if (exitTimerRef.current) {
      clearTimeout(exitTimerRef.current);
      exitTimerRef.current = null;
    }
    if (shouldBeVisible) {
      if (!mounted) {
        stepShownAtRef.current = Date.now();
      }
      setMounted(true);
      setFadingOut(false);
    } else if (mounted) {
      setMounted(false);
      setFadingOut(false);
    }
    return () => {
      if (exitTimerRef.current) clearTimeout(exitTimerRef.current);
    };
  }, [shouldBeVisible, mounted]);

  const workerSnippet = useMemo(() => {
    const first = parsedAp?.workersPreview?.[0];
    const candidate = first?.activity || first?.title || parsedAp?.currentStep || '';
    if (!candidate) return '';
    return humanizeProgressText(candidate, lang);
  }, [parsedAp, lang]);

  const popoverData = useMemo(
    () =>
      resolveActivityPopoverItems({
        activeProgress,
        projection,
        isRunning,
        nowMs,
        fallbackTaskLabel: bi('后台任务', 'Background task', lang),
      }),
    [activeProgress, projection, isRunning, nowMs, lang],
  );
  const panelSubagents = popoverData.workers;
  const panelJobs = popoverData.jobs;

  useLayoutEffect(() => {
    if (!popoverMounted || typeof window === 'undefined') return;
    const anchorEl = triggerRef.current;
    if (!anchorEl) return;
    const anchor = anchorEl.getBoundingClientRect();
    const vw = window.innerWidth || 1024;
    const vh = window.innerHeight || 768;
    const width = popoverRef.current?.offsetWidth || Math.min(328, Math.max(240, vw - 24));
    const height = popoverRef.current?.offsetHeight || 140;
    const aboveTop = anchor.top - 8 - height;
    const placement: 'above' | 'below' = aboveTop >= 12 ? 'above' : 'below';
    const top =
      placement === 'above'
        ? aboveTop
        : Math.min(vh - height - 12, Math.max(12, anchor.bottom + 8));
    const left = Math.max(12, Math.min(anchor.left, vw - width - 12));
    setPopoverPos((prev) =>
      prev.left === left && prev.top === top && prev.placement === placement
        ? prev
        : { left, top, placement },
    );
  }, [popoverMounted, expanded, projection, panelSubagents.length, panelJobs.length, popoverData.hasPlan, popoverData.hasGoal]);

  if (!mounted) return null;

  const displayState: BotActivityState = evalResult.state;

  const label = (() => {
    if (displayState === 'turn-failed') return bi('这一轮遇到了一点问题', 'Turn ran into an issue', lang);
    if (displayState === 'needs-you') return bi('等待你的确认…', 'Needs your input…', lang);
    if (displayState === 'typing') return bi('正在输入回复…', 'Typing reply…', lang);
    if (!isRunning && activeBgCount > 0) {
      if (workerSnippet) {
        const raw = workerSnippet.replace(/[…\.]+$/, '').trim();
        if (isSimplifiedChinese(lang)) {
          const prefixed = /^(正在|在)/.test(raw) ? raw : `正在${raw}`;
          return `${prefixed}…`;
        }
        return `${raw}…`;
      }
      return bi('正在处理中…', 'Working on it…', lang);
    }
    if (effectiveTool) {
      return resolveCommandAwareToolLabel(effectiveTool, evalResult.activeToolDetail, lang, evalResult.activeToolInput)!;
    }
    if (evalResult.turnToolCount >= 2) {
      return bi(
        `正在推进第 ${evalResult.turnToolCount} 步…`,
        `Working on step ${evalResult.turnToolCount}…`,
        lang,
      );
    }
    if (displayState === 'thinking' || displayState === 'spawning') {
      const p = THINKING_PHRASES[phraseIdx % THINKING_PHRASES.length]!;
      return bi(p.zh, p.en, lang);
    }
    const p = GENERIC_WORKING_PHRASES[phraseIdx % GENERIC_WORKING_PHRASES.length]!;
    return bi(p.zh, p.en, lang);
  })();

  const avatarLivingState: BotLivingState = (() => {
    if (displayState === 'turn-failed') return 'failed';
    if (displayState === 'needs-you') return 'blocked';
    if (displayState === 'typing') return 'streaming';
    if (displayState === 'spawning') return 'spawning';
    if (displayState === 'thinking') return 'thinking';
    if (effectiveTool && /web_?search|search_?web|tavily|perplexity|bing|google_search|list_?dir|find_|glob|grep|ripgrep|memory_?search/i.test(effectiveTool)) {
      return 'searching';
    }
    return 'working';
  })();

  const elapsedSec = Math.floor(elapsedMs / 1000);
  const showTimer =
    runStartedAtMs !== null &&
    elapsedSec >= 60 &&
    displayState !== 'turn-failed' &&
    displayState !== 'needs-you';

  const toolElapsedSec =
    effectiveTool && evalResult.activeToolStartedAtMs !== null
      ? Math.floor(Math.max(0, nowMs - evalResult.activeToolStartedAtMs) / 1000)
      : 0;
  const showQuickActions = Boolean(
    onQuickAction &&
      effectiveTool &&
      toolElapsedSec >= 15 &&
      displayState !== 'turn-failed' &&
      displayState !== 'needs-you',
  );

  const canExpand =
    displayState !== 'turn-failed' &&
    (isRunning || activeBgCount > 0 || Boolean(parsedAp?.planStatus) || Boolean(parsedAp?.goalStatus));

  const runPanelAction = async (key: string, fn: () => Promise<unknown>) => {
    setActionBusy(key);
    try {
      await fn();
      await loadProjection();
    } catch {
      // non-fatal
    } finally {
      setActionBusy(null);
    }
  };

  const planStatus = popoverData.planStatus;
  const planTitle = popoverData.planTitle;
  const goalStatus = popoverData.goalStatus;
  const goalObjective = popoverData.goalObjective;
  const goalRound = popoverData.goalRound;
  const goalMaxRounds = popoverData.goalMaxRounds;
  const touchedFilesCount = popoverData.touchedFilesCount;
  const lastVerificationPassed = popoverData.freshVerificationPassed;
  const hasMainStep = isRunning && Boolean(effectiveTool || parsedAp?.liveStep);
  const popoverHeaderElapsed =
    popoverData.earliestStartedAtMs !== null && nowMs >= popoverData.earliestStartedAtMs
      ? formatCompactActivityElapsed((nowMs - popoverData.earliestStartedAtMs) / 1000)
      : elapsedSec >= 1
        ? formatCompactActivityElapsed(elapsedSec)
        : '';
  const popoverBadgeLabel =
    planStatus === 'awaiting_approval'
      ? bi('待确认', 'Review', lang)
      : goalStatus === 'blocked'
        ? bi('受阻', 'Blocked', lang)
        : popoverData.activeBgCount > 0
          ? bi(`${popoverData.activeBgCount} 个运行中`, `${popoverData.activeBgCount} active`, lang)
          : bi('进行中', 'Live', lang);

  return (
    <div
      data-testid="chat-progress-indicator"
      data-activity-state={displayState}
      style={{
        transition: 'opacity 260ms cubic-bezier(0.22, 1, 0.36, 1), transform 260ms cubic-bezier(0.22, 1, 0.36, 1)',
        opacity: fadingOut ? 0 : 1,
        transform: fadingOut ? 'scale(0.92)' : 'scale(1)',
        transformOrigin: 'left center',
      }}
      className="mx-auto w-full max-w-[800px] px-4 sm:px-6 py-1.5 min-h-[40px] flex flex-col gap-1.5 select-none"
    >
      <div className="flex items-center gap-2.5 min-w-0">
        <button
          type="button"
          data-testid="chat-activity-avatar-poke"
          onClick={() => setPokeTick((n) => n + 1)}
          title={bi('点一下互动', 'Tap to poke', lang)}
          className="rok-activity-mark-pop relative shrink-0 rounded-full cursor-pointer focus:outline-none"
        >
          <RokBotLivingAvatar
            id={agentId}
            name={agentName}
            avatarStyle={avatarStyle}
            avatarShape={avatarShape}
            avatarColor={avatarColor}
            avatarUrl={avatarUrl}
            avatarDataUrl={avatarDataUrl}
            avatarVersion={avatarVersion}
            size={28}
            livingState={avatarLivingState}
            pokeTrigger={pokeTick}
            showPendingDot={displayState === 'needs-you'}
          />
        </button>

        <div className="flex items-center gap-1.5 min-w-0 flex-wrap text-[13.5px]">
          <button
            ref={triggerRef}
            type="button"
            data-testid="chat-activity-expand-toggle"
            aria-expanded={canExpand ? expanded : undefined}
            disabled={!canExpand}
            onClick={() => {
              if (canExpand) setExpanded((v) => !v);
            }}
            className={`inline-flex items-center gap-1.5 min-w-0 max-w-full text-left ${
              canExpand ? 'cursor-pointer hover:opacity-80 transition' : 'cursor-default'
            }`}
          >
            <span
              data-testid="chat-activity-label"
              className={`truncate font-medium ${
                displayState === 'turn-failed'
                  ? 'text-[var(--rok-danger)]'
                  : 'rok-shimmer-text rok-activity-shimmer'
              }`}
            >
              {label}
            </span>
            {effectiveTool && evalResult.activeToolDetail && (
              <span
                data-testid="chat-activity-detail"
                className="truncate text-[12px] text-[var(--rok-text-muted)] max-w-[220px] font-mono"
              >
                · {evalResult.activeToolDetail}
              </span>
            )}
            {effectiveTool &&
              !showTimer &&
              evalResult.activeToolStartedAtMs !== null &&
              nowMs - evalResult.activeToolStartedAtMs >= 10_000 && (
                <span
                  data-testid="chat-activity-tool-timer"
                  className="text-[12px] text-[var(--rok-text-muted)] tabular-nums shrink-0"
                >
                  · {formatToolElapsed(Math.floor((nowMs - evalResult.activeToolStartedAtMs) / 1000))}
                </span>
              )}
            {showTimer && (
              <span
                data-testid="chat-activity-timer"
                className="text-[12px] text-[var(--rok-text-muted)] tabular-nums shrink-0"
              >
                · {formatElapsedCompact(elapsedSec)}
              </span>
            )}
          </button>
          {showQuickActions && onQuickAction && (
            <span className="inline-flex items-center gap-1 ml-1 shrink-0">
              <button
                type="button"
                data-testid="chat-activity-action-skip"
                onClick={() => onQuickAction(bi('跳过这步', 'Skip this step', lang))}
                className="h-[20px] px-2 rounded-full border border-[var(--rok-border-subtle)] bg-[var(--rok-bg-card)] text-[11px] font-medium text-[var(--rok-text-secondary)] hover:text-[var(--rok-text-primary)] hover:bg-[var(--rok-bg-surface-2)] transition cursor-pointer whitespace-nowrap"
              >
                {bi('跳过这步', 'Skip step', lang)}
              </button>
              <button
                type="button"
                data-testid="chat-activity-action-pivot"
                onClick={() => onQuickAction(bi('换个方式', 'Try another way', lang))}
                className="h-[20px] px-2 rounded-full border border-[var(--rok-border-subtle)] bg-[var(--rok-bg-card)] text-[11px] font-medium text-[var(--rok-text-secondary)] hover:text-[var(--rok-text-primary)] hover:bg-[var(--rok-bg-surface-2)] transition cursor-pointer whitespace-nowrap"
              >
                {bi('换个方式', 'Try another way', lang)}
              </button>
            </span>
          )}
        </div>
      </div>

      {popoverMounted &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            data-testid="chat-activity-popover-backdrop"
            className={`fixed inset-0 z-[70] ${popoverClosing ? 'rok-activity-scrim-out' : 'rok-activity-scrim-in'}`}
            onClick={() => setExpanded(false)}
          >
            <div
              ref={popoverRef}
              data-testid="chat-activity-detail-panel"
              data-placement={popoverPos.placement}
              style={
                {
                  left: popoverPos.left,
                  top: popoverPos.top,
                  '--rok-pop-origin': popoverPos.placement === 'above' ? '18px 100%' : '18px 0%',
                } as React.CSSProperties
              }
              onClick={(e) => e.stopPropagation()}
              className={`rok-pop-glass ${popoverClosing ? 'rok-activity-pop-out' : 'rok-activity-pop-in'} fixed rounded-[18px] shadow-[var(--rok-shadow-popover)] p-3 space-y-2 text-[12px] w-[308px] sm:w-[328px] max-w-[calc(100vw-24px)] max-h-[min(380px,68vh)] overflow-y-auto`}
            >
              {/* Compact header row */}
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 min-w-0">
                  <span className="w-5 h-5 rounded-full bg-[var(--rok-blue-accent)]/12 text-[var(--rok-blue-accent)] inline-flex items-center justify-center shrink-0">
                    <Loader2 className="w-3 h-3 animate-spin" />
                  </span>
                  <span className="text-[13px] font-semibold truncate text-[var(--rok-text-primary)]">
                    {bi('任务进展', 'Task Progress', lang)}
                  </span>
                  <span
                    className={`px-1.5 py-0.5 rounded-full text-[10px] font-semibold shrink-0 leading-none ${
                      popoverData.needsAttention
                        ? 'bg-[var(--rok-warning,#d97706)]/14 text-[var(--rok-warning,#d97706)]'
                        : 'bg-[var(--rok-blue-accent)]/12 text-[var(--rok-blue-accent)]'
                    }`}
                  >
                    {popoverBadgeLabel}
                  </span>
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  {popoverHeaderElapsed && (
                    <span className="text-[11px] text-[var(--rok-text-muted)] tabular-nums font-mono">
                      {popoverHeaderElapsed}
                    </span>
                  )}
                  <button
                    type="button"
                    aria-label={bi('关闭', 'Close', lang)}
                    onClick={() => setExpanded(false)}
                    className="w-[22px] h-[22px] rounded-full bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-secondary)] hover:text-[var(--rok-text-primary)] inline-flex items-center justify-center transition cursor-pointer"
                  >
                    <X className="w-3 h-3" />
                  </button>
                </div>
              </div>

              {/* Action-first Plan card when awaiting approval */}
              {popoverData.hasPlan && planStatus === 'awaiting_approval' && (
                <div className="rounded-[12px] border border-[var(--rok-warning,#d97706)]/30 bg-[var(--rok-warning,#d97706)]/10 px-2.5 py-[7px] flex items-center justify-between gap-2">
                  <span className="flex items-center gap-1.5 min-w-0 text-[12px] font-medium text-[var(--rok-text-primary)]">
                    <span className="rok-live-beacon text-[var(--rok-warning,#d97706)]" />
                    <span className="truncate">{planTitle || bi('执行计划', 'Plan', lang)}</span>
                  </span>
                  <div className="flex items-center gap-1 shrink-0">
                    <button
                      type="button"
                      disabled={actionBusy === 'plan-approve'}
                      onClick={() =>
                        void runPanelAction('plan-approve', () => api.resolvePlanMode(agentId, 'approve'))
                      }
                      className="px-2.5 py-[3px] rounded-full bg-[var(--rok-blue-accent)] text-white text-[10.5px] font-semibold leading-tight cursor-pointer disabled:opacity-50"
                    >
                      {bi('批准', 'Approve', lang)}
                    </button>
                    <button
                      type="button"
                      disabled={actionBusy === 'plan-reject'}
                      onClick={() =>
                        void runPanelAction('plan-reject', () => api.resolvePlanMode(agentId, 'reject'))
                      }
                      className="px-2.5 py-[3px] rounded-full bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)] text-[var(--rok-text-secondary)] text-[10.5px] font-medium leading-tight cursor-pointer disabled:opacity-50"
                    >
                      {bi('驳回', 'Reject', lang)}
                    </button>
                  </div>
                </div>
              )}

              {/* Compact Main thread live step */}
              {hasMainStep && (() => {
                const mainStepTitle = parsedAp?.currentStep
                  ? humanizeProgressText(parsedAp.currentStep, lang)
                  : (resolveCommandAwareToolLabel(effectiveTool ?? parsedAp?.liveStep?.toolName, evalResult.activeToolDetail ?? parsedAp?.liveStep?.detail ?? null, lang, evalResult.activeToolInput) ?? bi('执行中', 'Running', lang)).replace(/…$/, '');
                const mainStepDetail = humanizeLiveStepDetail(
                  parsedAp?.liveStep?.detail || evalResult.activeToolDetail,
                  effectiveTool ?? parsedAp?.liveStep?.toolName,
                  mainStepTitle,
                  lang,
                );
                return (
                <div className="rounded-[13px] border border-[var(--rok-border-subtle)] bg-[var(--rok-bg-surface-2)]/70 px-2.5 py-2 space-y-0.5">
                  <div className="flex items-center gap-1.5 min-w-0">
                    <span className="rok-live-beacon text-[var(--rok-blue-accent)]" />
                    <span className="text-[10.5px] font-semibold text-[var(--rok-blue-accent)] shrink-0">
                      {bi('主线程', 'Main', lang)}
                    </span>
                    <span className="text-[10.5px] text-[var(--rok-text-muted)] shrink-0">·</span>
                    <span className="truncate text-[12.5px] font-medium text-[var(--rok-text-primary)] flex-1 min-w-0">
                      {mainStepTitle}
                    </span>
                    {(parsedAp?.liveStep?.startedAtMs ?? evalResult.activeToolStartedAtMs) && (
                      <span className="tabular-nums font-mono text-[11px] text-[var(--rok-text-muted)] shrink-0">
                        {formatCompactActivityElapsed(
                          (nowMs - (parsedAp?.liveStep?.startedAtMs ?? evalResult.activeToolStartedAtMs!)) / 1000,
                        )}
                      </span>
                    )}
                  </div>
                  {mainStepDetail && (
                    <div className="pl-[18px] text-[11px] text-[var(--rok-text-secondary)] truncate">
                      {mainStepDetail}
                    </div>
                  )}
                </div>
                );
              })()}

              {/* Unified grouped container for running background tasks */}
              {(panelSubagents.length > 0 || panelJobs.length > 0) && (
                <div data-testid="activity-panel-workers" className="space-y-1">
                  <div className="flex items-center justify-between px-0.5 text-[10.5px] font-semibold text-[var(--rok-text-muted)]">
                    <span>{bi('后台任务', 'Background Tasks', lang)}</span>
                    {(hasMainStep || popoverData.needsAttention) && (
                      <span className="tabular-nums text-[10px] font-normal">
                        {bi(`${popoverData.activeBgCount} 个运行中`, `${popoverData.activeBgCount} running`, lang)}
                      </span>
                    )}
                  </div>
                  <div className="rounded-[13px] border border-[var(--rok-border-subtle)] bg-[var(--rok-bg-surface-2)]/70 overflow-hidden">
                    {panelSubagents.map((sub, idx) => {
                      const isAcp = sub.kind === 'acp';
                      const elapsedSubSec =
                        sub.startedAtMs && Number.isFinite(sub.startedAtMs) && nowMs >= sub.startedAtMs
                          ? Math.floor((nowMs - sub.startedAtMs) / 1000)
                          : null;
                      const safeSubTitle = looksLikeCommandOrCode(sub.title)
                        ? humanizeProgressText(sub.title, lang)
                        : sub.title;
                      const metaParts: string[] = [];
                      const humanizedAct = sub.activity ? humanizeProgressText(sub.activity, lang) : '';
                      if (humanizedAct && humanizedAct.toLowerCase() !== safeSubTitle.toLowerCase()) {
                        metaParts.push(humanizedAct);
                      }
                      if (sub.model) metaParts.push(sub.model);
                      if (typeof sub.steps === 'number' && sub.steps > 0) {
                        metaParts.push(bi(`${sub.steps} 步`, `${sub.steps} steps`, lang));
                      }
                      return (
                        <React.Fragment key={sub.id}>
                          {idx > 0 && <div className="h-px bg-[var(--rok-border-subtle)] ml-7 mr-2.5" />}
                          <div className="px-2.5 py-[7px] space-y-0.5">
                            <div className="flex items-center gap-1.5 min-w-0">
                              <span
                                className={`rok-live-beacon ${
                                  isAcp ? 'text-[var(--rok-semantic-purple,#7c3aed)]' : 'text-[var(--rok-blue-accent)]'
                                }`}
                              />
                              <span className="truncate text-[12.5px] font-medium text-[var(--rok-text-primary)] flex-1 min-w-0">
                                {safeSubTitle}
                              </span>
                              {isAcp && (
                                <span className="px-1 py-[1px] rounded bg-[var(--rok-semantic-purple,#7c3aed)]/14 text-[var(--rok-semantic-purple,#7c3aed)] text-[9.5px] font-semibold leading-none shrink-0">
                                  ACP
                                </span>
                              )}
                              {elapsedSubSec !== null && (
                                <span className="tabular-nums font-mono text-[11px] text-[var(--rok-text-muted)] shrink-0">
                                  {formatCompactActivityElapsed(elapsedSubSec)}
                                </span>
                              )}
                            </div>
                            {metaParts.length > 0 && (
                              <div className="pl-[18px] text-[11px] text-[var(--rok-text-secondary)] truncate">
                                {metaParts.join(' · ')}
                              </div>
                            )}
                          </div>
                        </React.Fragment>
                      );
                    })}
                    {panelJobs.map((job, idx) => {
                      const jobElapsed =
                        job.startedAtMs && Number.isFinite(job.startedAtMs) && nowMs >= job.startedAtMs
                          ? formatCompactActivityElapsed((nowMs - job.startedAtMs) / 1000)
                          : '';
                      const jobTitle =
                        (job.label ? humanizeProgressText(job.label, lang) : '') ||
                        humanizeProgressText(job.command, lang) ||
                        bi('正在后台执行命令', 'Running background command', lang);
                      const jobWaiting =
                        (job.waitingFor ? localizeHostProgressText(job.waitingFor, lang) : '') ||
                        humanizeLiveStepDetail(job.command, 'box_exec', jobTitle, lang);
                      return (
                        <React.Fragment key={job.jobId}>
                          {(idx > 0 || panelSubagents.length > 0) && (
                            <div className="h-px bg-[var(--rok-border-subtle)] ml-7 mr-2.5" />
                          )}
                          <div className="px-2.5 py-[7px] space-y-0.5 text-[11px]">
                            <div className="flex items-center gap-1.5 min-w-0">
                              <span className="rok-live-beacon text-[var(--rok-blue-accent)]" />
                              <Terminal className="w-3 h-3 text-[var(--rok-text-muted)] shrink-0" />
                              <span className="truncate font-medium text-[12px] text-[var(--rok-text-primary)] flex-1 min-w-0">
                                {jobTitle}
                              </span>
                              {jobElapsed && (
                                <span className="tabular-nums font-mono text-[11px] text-[var(--rok-text-muted)] shrink-0">
                                  {jobElapsed}
                                </span>
                              )}
                            </div>
                            {jobWaiting && jobWaiting !== jobTitle && (
                              <div className="pl-[18px] text-[11px] text-[var(--rok-text-secondary)] truncate">
                                {jobWaiting}
                              </div>
                            )}
                          </div>
                        </React.Fragment>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* Non-blocking Plan card (planning only) */}
              {popoverData.hasPlan && planStatus !== 'awaiting_approval' && (
                <div className="rounded-[12px] border border-[var(--rok-border-subtle)] bg-[var(--rok-bg-surface-2)]/70 px-2.5 py-[7px] flex items-center gap-1.5">
                  <span className="truncate text-[12px] font-medium text-[var(--rok-text-primary)]">
                    {planTitle || bi('执行计划', 'Plan', lang)}
                  </span>
                </div>
              )}

              {/* Compact Goal card */}
              {popoverData.hasGoal && (
                <div className="rounded-[12px] border border-[var(--rok-border-subtle)] bg-[var(--rok-bg-surface-2)]/70 px-2.5 py-[7px] space-y-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className="flex items-center gap-1.5 min-w-0 text-[12px] font-medium text-[var(--rok-text-primary)]">
                      <Target className="w-3 h-3 text-[var(--rok-blue-accent)] shrink-0" />
                      <span className="truncate">{goalObjective || bi('长期目标', 'Goal', lang)}</span>
                      {typeof goalMaxRounds === 'number' && goalMaxRounds > 0 && (
                        <span className="text-[10.5px] text-[var(--rok-text-muted)] tabular-nums shrink-0">
                          {goalRound ?? 0}/{goalMaxRounds}
                        </span>
                      )}
                    </span>
                    {goalStatus === 'active' ? (
                      <button
                        type="button"
                        disabled={actionBusy === 'goal-pause'}
                        onClick={() =>
                          void runPanelAction('goal-pause', () => api.controlAgentGoal(agentId, 'pause'))
                        }
                        className="px-2 py-[3px] rounded-full bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)] text-[10.5px] font-medium inline-flex items-center gap-0.5 leading-tight cursor-pointer shrink-0 disabled:opacity-50"
                      >
                        <Pause className="w-2.5 h-2.5" />
                        <span>{bi('暂停', 'Pause', lang)}</span>
                      </button>
                    ) : (
                      <button
                        type="button"
                        disabled={actionBusy === 'goal-resume'}
                        onClick={() =>
                          void runPanelAction('goal-resume', () => api.controlAgentGoal(agentId, 'resume'))
                        }
                        className="px-2 py-[3px] rounded-full bg-[var(--rok-blue-accent)]/14 text-[var(--rok-blue-accent)] text-[10.5px] font-medium inline-flex items-center gap-0.5 leading-tight cursor-pointer shrink-0 disabled:opacity-50"
                      >
                        <Play className="w-2.5 h-2.5" />
                        <span>{bi('恢复', 'Resume', lang)}</span>
                      </button>
                    )}
                  </div>
                  {typeof goalMaxRounds === 'number' && goalMaxRounds > 0 && (
                    <div className="h-[2.5px] w-full rounded-full bg-[var(--rok-bg-card)] overflow-hidden">
                      <div
                        className="h-full rounded-full bg-[var(--rok-blue-accent)] transition-[width] duration-300"
                        style={{
                          width: `${Math.min(100, Math.max(0, ((goalRound ?? 0) / goalMaxRounds) * 100))}%`,
                        }}
                      />
                    </div>
                  )}
                </div>
              )}

              {/* Fallback summary when no sections are active */}
              {!hasMainStep &&
                panelSubagents.length === 0 &&
                panelJobs.length === 0 &&
                !popoverData.hasPlan &&
                !popoverData.hasGoal && (
                  <div className="rounded-[13px] border border-[var(--rok-border-subtle)] bg-[var(--rok-bg-surface-2)]/70 px-2.5 py-2 flex items-center gap-1.5 text-[12px] text-[var(--rok-text-secondary)]">
                    <span className="rok-live-beacon text-[var(--rok-blue-accent)]" />
                    <span>{humanizeProgressText(parsedAp?.currentStep || parsedAp?.title || label, lang) || label}</span>
                  </div>
                )}

              {/* Flat inline footer metadata */}
              {(touchedFilesCount > 0 || lastVerificationPassed !== null) && (
                <div className="pt-1.5 border-t border-[var(--rok-border-subtle)] flex items-center gap-1.5 text-[11px] px-0.5">
                  {touchedFilesCount > 0 && (
                    <span className="inline-flex items-center gap-1 text-[var(--rok-text-muted)]">
                      <FileCode2 className="w-3 h-3" />
                      <span>{bi(`${touchedFilesCount} 个改动文件`, `${touchedFilesCount} file(s)`, lang)}</span>
                    </span>
                  )}
                  {touchedFilesCount > 0 && lastVerificationPassed !== null && (
                    <span className="text-[var(--rok-text-muted)]">·</span>
                  )}
                  {lastVerificationPassed !== null && (
                    <span
                      className={`inline-flex items-center gap-0.5 font-semibold ${
                        lastVerificationPassed ? 'text-[var(--rok-success)]' : 'text-[var(--rok-danger)]'
                      }`}
                    >
                      {lastVerificationPassed ? (
                        <CheckCircle2 className="w-3 h-3" />
                      ) : (
                        <XCircle className="w-3 h-3" />
                      )}
                      <span>
                        {lastVerificationPassed
                          ? bi('验证通过', 'Verified', lang)
                          : bi('验证失败', 'Check failed', lang)}
                      </span>
                    </span>
                  )}
                </div>
              )}
            </div>
          </div>,
          document.body,
        )}
    </div>
  );
};
