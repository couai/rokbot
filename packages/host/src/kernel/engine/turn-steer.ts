/**
 * Mid-turn user steering, yield-to-background handoff signaling, and
 * idle model-sample / active-tool preemption controller.
 *
 * Also provides user-facing semantic tool step labels and task summaries
 * for live progress capsules and widgets.
 */

export interface SteerMessage {
  text: string;
  replyTo?: string;
  entryId?: string;
  pendingWorkKey?: string;
  atMs: number;
}

export interface TurnSteerHandle {
  readonly id: symbol;
}

export interface ActiveToolInfo {
  toolCallId: string;
  toolName: string;
  detail?: string;
  label?: string;
  startedAtMs: number;
  stepIndex: number;
  cancel: () => boolean;
}

export interface ActiveTurnSnapshot {
  stepIndex: number;
  turnElapsedMs: number;
  taskSummary?: string;
  activeTool: {
    toolCallId: string;
    toolName: string;
    detail?: string;
    label?: string;
    startedAtMs: number;
    elapsedMs: number;
    stepIndex: number;
  } | null;
}

interface ActiveTurnSlot {
  handle: TurnSteerHandle;
  queue: SteerMessage[];
  preemptIdleSample?: () => boolean;
  pivotStep?: () => void;
  hadToolWork: boolean;
  yieldRequested: boolean;
  onYieldRequested?: () => void;
  canYieldHandoff?: () => boolean;
  stepIndex: number;
  startedAtMs: number;
  taskSummary?: string;
  activeTool?: ActiveToolInfo;
}

const SECRET_SCRUB_RE =
  /\b(?:sk-[a-zA-Z0-9_-]{8,}|gh[pousr]_[a-zA-Z0-9]{12,}|xox[baprs]-[a-zA-Z0-9-]{12,}|AIza[0-9A-Za-z_-]{12,})\b/g;

function scrubPreview(raw: string, maxLen = 64): string {
  const cleaned = raw
    .replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer ***')
    .replace(SECRET_SCRUB_RE, '***')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
}

const BARE_SHELL_RE = /^(?:\/(?:usr\/)?bin\/)?(?:bash|sh|zsh|dash|fish|pwsh|powershell(?:\.exe)?|cmd(?:\.exe)?)$/i;
const SHELL_FLAG_RE = /^-(?:[il]*c)$|^\/c$/i;

function isBareShellToken(raw: string): boolean {
  const s = raw.trim().replace(/^['"]|['"]$/g, '');
  if (!s) return true;
  return BARE_SHELL_RE.test(s);
}

function unwrapShellCommand(command: string, rawArgs?: unknown): string {
  const cmd = command.trim();
  const argList = Array.isArray(rawArgs)
    ? rawArgs.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
    : [];

  if (isBareShellToken(cmd)) {
    if (argList.length === 0) return '';
    // e.g. command: 'bash', args: ['-lc', 'ego-browser ...']
    const flagIdx = argList.findIndex((a) => SHELL_FLAG_RE.test(a.trim()));
    if (flagIdx >= 0 && flagIdx + 1 < argList.length) {
      return argList.slice(flagIdx + 1).join(' ').trim();
    }
    const joined = argList.filter((a) => !SHELL_FLAG_RE.test(a.trim())).join(' ').trim();
    return isBareShellToken(joined) ? '' : joined;
  }

  // Handle single string command like `bash -lc "ego-browser ..."` or `/bin/sh -c '...'`
  const inlineMatch = cmd.match(
    /^(?:\/(?:usr\/)?bin\/)?(?:bash|sh|zsh|dash|pwsh|powershell(?:\.exe)?|cmd(?:\.exe)?)\s+(?:-[il]*c|\/c)\s+([\s\S]+)$/i,
  );
  if (inlineMatch?.[1]) {
    const inner = inlineMatch[1].trim().replace(/^(['"])([\s\S]*)\1$/, '$2').trim();
    return isBareShellToken(inner) ? '' : inner;
  }

  if (argList.length > 0) {
    return `${cmd} ${argList.join(' ')}`.trim();
  }
  return cmd;
}

function extractBasename(rawPath: string): string {
  const trimmed = rawPath.trim().replace(/[\\/]+$/, '');
  if (!trimmed) return '';
  const parts = trimmed.split(/[\\/]/);
  return parts[parts.length - 1] || trimmed;
}

function extractCleanHostname(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  try {
    return new URL(trimmed).hostname.replace(/^www\./i, '');
  } catch {
    const match = trimmed.match(/^(?:https?:\/\/)?([^/\s?#]+)/i);
    return match?.[1]?.replace(/^www\./i, '') ?? '';
  }
}

function isSimpleCommandPreview(cmd: string): boolean {
  const trimmed = cmd.trim();
  if (!trimmed || trimmed.length > 24) return false;
  if (/[|;&`\n'"=~/\\]|\$\(|<<|>>|--|\s-[A-Za-z]/.test(trimmed)) return false;
  if (/^(?:ssh|scp|rsync|cd|bash|sh|zsh|dash|fish|curl|wget)\b/i.test(trimmed)) return false;
  return true;
}

const RAW_SHELL_COMMAND_START_RE =
  /^(?:\/(?:usr|bin|opt|var|tmp|home|Users)\/\S+|~\/\S+|\.{1,2}\/\S+|[A-Z_][A-Z0-9_]*=\S+\s+|(?:ssh|scp|rsync|cd|git|pnpm|npm|npx|yarn|bun|bash|sh|zsh|dash|fish|pwsh|powershell|cmd|curl|wget|python3?|node|tsx|ts-node|ruby|perl|go|cargo|swift|xcodebuild|(?:\.\/)?gradlew|gradle|mvn|docker|kubectl|gh|rg|grep|find|ls|cat|head|tail|sed|awk|jq|mkdir|rm|cp|mv|chmod|chown|touch|sleep|kill|pkill|lsof|ps|env|export|source|eval|sudo|sqlite3|psql|mysql|vitest|pytest|jest|ffmpeg|sips|tar|unzip|zip)(?:\s|$))/i;

const RAW_SHELL_SYNTAX_RE =
  /(?:\s-[A-Za-z](?:\s|$)|\s--[A-Za-z0-9_-]+|&&|\|\||\|[^|]|;\s*\S|\$\(|`[^`]+`|~\/|\/(?:Users|home|var|tmp)\/)/;

export function looksLikeRawShellCommand(raw: string): boolean {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return false;
  if (RAW_SHELL_COMMAND_START_RE.test(trimmed)) return true;
  if (RAW_SHELL_SYNTAX_RE.test(trimmed)) return true;
  return false;
}

const SSH_ARG_FLAGS = new Set([
  '-b', '-c', '-D', '-E', '-e', '-F', '-I', '-i', '-J', '-L', '-l', '-m',
  '-O', '-o', '-p', '-Q', '-R', '-S', '-W', '-w',
]);

function formatSshHostDisplay(rawHost: string): string | undefined {
  const cleaned = rawHost.trim().replace(/^[^@]+@/, '');
  if (!cleaned || cleaned.startsWith('-')) return undefined;
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(cleaned) || cleaned.includes(':')) return undefined;
  if (cleaned.length > 32 || !/^[a-zA-Z0-9._-]+$/.test(cleaned)) return undefined;
  const shortAcronyms = new Set(['mbp', 'imac', 'mac', 'vm', 'nas', 'ci', 'dev', 'prod', 'gpu', 'ssh']);
  if (shortAcronyms.has(cleaned.toLowerCase())) return cleaned.toUpperCase();
  return cleaned;
}

export function extractSshTargetInfo(cmd: string): { host?: string; innerCmd: string } | null {
  const trimmed = cmd.trim();
  if (!/^ssh(?:\s|$)/i.test(trimmed)) return null;
  // Tokenize keeping quoted segments intact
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
      if (SSH_ARG_FLAGS.has(tok) && idx + 1 < tokens.length) {
        idx += 2;
      } else {
        idx += 1;
      }
      continue;
    }
    break;
  }
  const hostToken = idx < tokens.length ? tokens[idx]! : '';
  const host = formatSshHostDisplay(hostToken);
  const innerCmd = idx + 1 < tokens.length ? tokens.slice(idx + 1).join(' ').trim() : '';
  return { ...(host ? { host } : {}), innerCmd };
}

export function extractExplicitToolIntent(args?: Record<string, unknown>): string {
  if (!args) return '';
  for (const key of ['intent', 'stepSummary', 'summary'] as const) {
    const raw = args[key];
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (isBareShellToken(trimmed) || RAW_TOOL_ID_RE.test(trimmed) || looksLikeRawShellCommand(trimmed)) {
      continue;
    }
    return scrubPreview(trimmed, 48);
  }
  return '';
}

const INTERNAL_PROMPT_PREFIX_RE =
  /^\s*(?:\[(?:background command finished|system|message from|voice call|automation|reminder|heartbeat|tool|subagent)\b|<system\b)/i;
const FORKED_HEADER_RE = /^\[Forked subagent task[^\]]*\]\s*/i;
const ROUND_OR_STEP_HEADER_RE = /^(?:round\s+\d+(?:\s*\/\s*\d+)?|第\s*\d+\s*[轮步]|step\s*#?\d+)\s*(?:[·•:：—\-]\s*|\s+)/i;
const POLITE_LEAD_IN_ZH_RE = /^(?:麻烦你?|请)?(?:能不能|可以|能否)?(?:再)?(?:帮我|给我|为我|请你|帮忙|我想让你)\s*/;
const POLITE_LEAD_IN_EN_RE = /^(?:please\s+)?(?:could\s+you\s+|can\s+you\s+)?(?:help\s+me\s+|please\s+)/i;
const CHITCHAT_ONLY_RE =
  /^(?:你好|您好|在吗|在不在|好的?|嗯+|哦+|啊+|谢谢|多谢|辛苦了?|收到|行|可以|ok|okay|hi|hello|hey|thanks?|thx|got it|sure|yes|no|好的谢谢|没问题|知道了|明白)[。！!？?,.，\s]*$/i;
const BARE_SCRIPT_INVOCATION_RE =
  /^(?:\/(?:usr\/)?bin\/)?(?:bash|sh|zsh|dash|fish|python3?|node|tsx|ts-node|ruby|perl)\s+(?:-[a-zA-Z]*[ce]|\/c)\b/i;
const RAW_TOOL_ID_RE = /^[a-zA-Z][a-zA-Z0-9]*(?:_[a-zA-Z0-9]+)+$/;

/**
 * Extracts a concise, user-facing natural-language task intent from a user prompt
 * or worker prompt. Returns '' for internal system framing, status checks, bare
 * shell invocations, raw tool IDs, or short greetings/acknowledgments.
 */
export function summarizeTaskIntent(raw: string, maxLen = 44): string {
  const input = String(raw ?? '').trim();
  if (!input) return '';
  if (INTERNAL_PROMPT_PREFIX_RE.test(input)) return '';

  let text = input
    .replace(FORKED_HEADER_RE, '')
    .replace(/<think>[\s\S]*?(?:<\/think>|$)/gi, ' ')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/[*_~]+/g, '')
    .replace(/^\s{0,3}(?:#{1,6}|>|[-*+])\s+/gm, '')
    .trim();

  // Take first non-empty line
  const firstLine = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0 && !INTERNAL_PROMPT_PREFIX_RE.test(line));
  if (!firstLine) return '';

  text = firstLine.replace(/\s+/g, ' ').trim();
  // Strip repeated round/step prefixes
  for (let i = 0; i < 2; i++) {
    const next = text.replace(ROUND_OR_STEP_HEADER_RE, '').trim();
    if (next === text) break;
    text = next;
  }
  // Take first meaningful sentence before sentence-ending punctuation
  const sentenceMatch = text.match(/^([^。！？!?；;\n]{2,})/);
  if (sentenceMatch?.[1]) {
    text = sentenceMatch[1].trim();
  }
  // Strip polite lead-in wrappers
  text = text
    .replace(POLITE_LEAD_IN_ZH_RE, '')
    .replace(POLITE_LEAD_IN_EN_RE, '')
    .replace(/[。！!？?，,;；:：\s]+$/g, '')
    .trim();

  if (!text) return '';
  if (CHITCHAT_ONLY_RE.test(text)) return '';
  if (isBareShellToken(text) || BARE_SCRIPT_INVOCATION_RE.test(text)) return '';
  if (RAW_TOOL_ID_RE.test(text)) return '';

  const cjkCount = (text.match(/[\u4e00-\u9fff]/g) ?? []).length;
  if (cjkCount > 0 && text.replace(/\s+/g, '').length <= 2) return '';
  if (cjkCount === 0 && text.length < 4) return '';

  return scrubPreview(text, maxLen);
}

export function classifyShellCommandIntent(
  cmd: string,
  lang: 'zh' | 'en' = 'zh',
): string | null {
  const lower = cmd.trim().toLowerCase();
  if (!lower) return null;
  const isZh = lang === 'zh';

  const sshInfo = extractSshTargetInfo(cmd);
  if (sshInfo) {
    const innerLower = sshInfo.innerCmd.toLowerCase();
    const hostSuffixZh = sshInfo.host ? `（${sshInfo.host}）` : '';
    const hostSuffixEn = sshInfo.host ? ` (${sshInfo.host})` : '';
    if (/\b(?:gh\s+(?:run\s+watch|pr\s+checks\b.*--watch)|circleci|buildkite)\b/.test(innerLower)) {
      return isZh ? `等待 CI${hostSuffixZh}` : `Waiting for CI${hostSuffixEn}`;
    }
    if (/\b(?:vitest|pytest|jest|go\s+test|swift\s+test|cargo\s+test|npm\s+test|pnpm\s+test)\b|gradlew.*\btest\b/.test(innerLower)) {
      return isZh ? `在远程主机运行测试${hostSuffixZh}` : `Running remote tests${hostSuffixEn}`;
    }
    if (/\b(?:pnpm\s+build|npm\s+run\s+build|tsc|xcodebuild|gradle|cargo\s+build|vite\s+build|esbuild)\b/.test(innerLower)) {
      return isZh ? `在远程主机编译构建${hostSuffixZh}` : `Building on remote host${hostSuffixEn}`;
    }
    if (/\bgit\b/.test(innerLower)) {
      return isZh ? `在远程主机操作代码库${hostSuffixZh}` : `Running Git on remote host${hostSuffixEn}`;
    }
    return sshInfo.host
      ? (isZh ? `正在执行命令（${sshInfo.host}）` : `Running command (${sshInfo.host})`)
      : (isZh ? '正在远程主机执行命令' : 'Running remote command');
  }
  if (/\b(?:gh\s+(?:run\s+watch|pr\s+checks\b.*--watch))\b/.test(lower)) {
    return isZh ? '等待 CI' : 'Waiting for CI';
  }
  if (/\b(?:gh\s+(?:run|pr)|circleci|buildkite)\b/.test(lower)) {
    return isZh ? '检查 CI 状态' : 'Checking CI status';
  }
  if (/\b(?:ego-browser|playwright|puppeteer|chromium|chrome)\b/.test(lower)) {
    return isZh ? '操作浏览器采集页面' : 'Automating browser';
  }
  if (/\b(?:scp|rsync)\b/.test(lower)) {
    return isZh ? '连接远程主机' : 'Connecting to remote host';
  }
  if (/\bsleep\b/.test(lower)) {
    return isZh ? '等待任务完成' : 'Waiting for completion';
  }
  if (/\b(?:vitest|pytest|jest|go\s+test|swift\s+test|cargo\s+test|npm\s+test|pnpm\s+test)\b|gradlew.*\btest\b/.test(lower)) {
    return isZh ? '运行测试' : 'Running tests';
  }
  if (/\b(?:pnpm\s+build|npm\s+run\s+build|tsc|xcodebuild|gradle|cargo\s+build|vite\s+build|esbuild)\b/.test(lower)) {
    return isZh ? '编译构建' : 'Building project';
  }
  if (/\bgit\b/.test(lower)) {
    if (/\bgit\s+(?:log|diff|show)\b/.test(lower)) {
      return isZh ? '查阅代码变更' : 'Reviewing code changes';
    }
    if (/\bgit\s+(?:status|branch)\b/.test(lower)) {
      return isZh ? '检查仓库状态' : 'Checking repo status';
    }
    return isZh ? '执行 Git 操作' : 'Running Git operation';
  }
  if (/\b(?:sqlite3|psql|mysql)\b/.test(lower)) {
    return isZh ? '查询数据' : 'Querying database';
  }
  if (/\b(?:grep|rg|ripgrep|find)\b/.test(lower)) {
    return isZh ? '检索代码与日志' : 'Searching files & logs';
  }
  if (/\b(?:curl|wget)\b/.test(lower)) {
    return isZh ? '请求网络接口' : 'Calling web API';
  }
  if (/\b(?:ffmpeg|sips|pdftoppm|pdfinfo|canvas)\b/.test(lower)) {
    return isZh ? '处理媒体与文档' : 'Processing media & docs';
  }
  if (/\b(?:cat|head|tail|wc|ls|du|df)\b/.test(lower)) {
    return isZh ? '查看文件与日志' : 'Inspecting files & logs';
  }
  if (/\b(?:diff|jq|awk|sed)\b/.test(lower)) {
    return isZh ? '比对与处理数据' : 'Processing data';
  }
  if (/\b(?:python3?|node|tsx|ts-node|ruby|perl)\b/.test(lower)) {
    if (/\b(?:test|spec|check|verify|assert)\b/.test(lower)) {
      return isZh ? '运行测试' : 'Running tests';
    }
    if (/\b(?:build|release|publish|bundle|compile)\b/.test(lower)) {
      return isZh ? '编译构建' : 'Building project';
    }
    if (/\b(?:fetch|http|requests|crawl|scrape|api|urllib)\b/.test(lower)) {
      return isZh ? '获取网络数据' : 'Fetching web data';
    }
    return isZh ? '分析与处理数据' : 'Processing data';
  }
  return null;
}

export function summarizeToolDetail(toolName: string, args: Record<string, unknown>): string {
  const norm = toolName.trim().toLowerCase();
  if (typeof args.stepSummary === 'string' && args.stepSummary.trim()) {
    return scrubPreview(args.stepSummary, 64);
  }
  if (norm === 'computer_window') {
    const op = typeof args.operation === 'string' ? args.operation.trim().toLowerCase() : '';
    if (op === 'local_exec' || typeof args.command === 'string') {
      const unwrapped = typeof args.command === 'string' ? unwrapShellCommand(args.command, args.args) : '';
      return unwrapped ? scrubPreview(unwrapped, 64) : '';
    }
    if (op === 'launch_app' || op === 'focus') {
      const target =
        typeof args.appName === 'string' && args.appName.trim()
          ? args.appName
          : typeof args.title === 'string' && args.title.trim()
            ? args.title
            : typeof args.path === 'string' && args.path.trim()
              ? extractBasename(args.path)
              : '';
      return target ? scrubPreview(target, 48) : '';
    }
    if (op === 'list' || op === 'active' || op === 'clipboard_read' || op === 'clipboard_write') {
      return '';
    }
  }
  if (/^box_exec$|^await_shell$|^run_command$|^shell$|^bash$/.test(norm)) {
    if (typeof args.command === 'string') {
      const unwrapped = unwrapShellCommand(args.command, args.args);
      return unwrapped ? scrubPreview(unwrapped, 64) : '';
    }
  }
  if (norm === 'box_read_files' && Array.isArray(args.paths) && typeof args.paths[0] === 'string') {
    return scrubPreview(extractBasename(args.paths[0]), 48);
  }
  if ((norm === 'box_apply_patch' || norm === 'box_apply_edits') && Array.isArray(args.edits) && args.edits.length > 0) {
    const first = args.edits[0] as { path?: unknown } | null;
    if (first && typeof first.path === 'string' && first.path.trim()) {
      return scrubPreview(extractBasename(first.path), 48);
    }
  }
  if (/^(?:manageplan|writenote|canvas_create|canvas_update)$/.test(norm)) {
    if (typeof args.title === 'string' && args.title.trim()) {
      return scrubPreview(args.title, 48);
    }
  }
  if (/^(?:managegoal|runralphloop)$/.test(norm)) {
    if (typeof args.objective === 'string' && args.objective.trim()) {
      return scrubPreview(args.objective, 48);
    }
  }
  const candidate =
    typeof args.command === 'string'
      ? unwrapShellCommand(args.command, args.args)
      : typeof args.path === 'string'
        ? args.path
        : typeof args.query === 'string'
          ? args.query
          : typeof args.url === 'string'
            ? args.url
            : typeof args.pattern === 'string'
              ? args.pattern
              : typeof args.text === 'string' && /voice/i.test(toolName)
                ? args.text
                : '';
  return candidate ? scrubPreview(candidate, 64) : '';
}

/**
 * Formats a concise, user-facing semantic label for an active tool call
 * across task capsules, desktop widgets, and Live Activities.
 * Never leaks raw snake_case/camelCase tool IDs or bare shell names like `bash`.
 */
export function formatSemanticToolStep(
  toolName: string,
  detail?: string,
  lang: 'zh' | 'en' = 'zh',
  args?: Record<string, unknown>,
): string {
  const n = toolName.trim();
  const lower = n.toLowerCase();
  const isZh = lang === 'zh';

  const explicitIntent = extractExplicitToolIntent(args);
  if (explicitIntent) {
    return explicitIntent;
  }

  const rawDetail = detail ? scrubPreview(detail, 64) : '';
  const cleanDetail =
    rawDetail && !isBareShellToken(rawDetail) && !looksLikeRawShellCommand(rawDetail)
      ? scrubPreview(rawDetail, 32)
      : '';
  const withDetail = (base: string, d = cleanDetail) => (d ? `${base} · ${d}` : base);

  // Computer window: operation-aware (never leak `computer_window` or bare `bash`)
  if (lower === 'computer_window') {
    const op = typeof args?.operation === 'string' ? args.operation.trim().toLowerCase() : '';
    const isLocalExec =
      op === 'local_exec' ||
      (typeof args?.command === 'string' && args.command.trim().length > 0) ||
      (!op && Boolean(rawDetail) && classifyShellCommandIntent(rawDetail, lang) !== null);
    if (isLocalExec) {
      const unwrappedCmd =
        typeof args?.command === 'string'
          ? unwrapShellCommand(args.command, args.args)
          : rawDetail;
      const intent = classifyShellCommandIntent(unwrappedCmd, lang);
      if (intent) {
        return isZh ? `在远程电脑${intent}` : `Remote ${intent.toLowerCase()}`;
      }
      if (unwrappedCmd && !isBareShellToken(unwrappedCmd) && isSimpleCommandPreview(unwrappedCmd)) {
        return withDetail(isZh ? '在远程电脑执行命令' : 'Running remote command', scrubPreview(unwrappedCmd, 28));
      }
      return isZh ? '在远程电脑执行命令' : 'Running remote command';
    }
    if (op === 'launch_app') {
      const app =
        typeof args?.appName === 'string' && args.appName.trim()
          ? scrubPreview(args.appName, 24)
          : cleanDetail;
      return withDetail(isZh ? '打开应用' : 'Launching app', app);
    }
    if (op === 'focus') {
      const target =
        typeof args?.title === 'string' && args.title.trim()
          ? scrubPreview(args.title, 24)
          : typeof args?.appName === 'string' && args.appName.trim()
            ? scrubPreview(args.appName, 24)
            : cleanDetail;
      return withDetail(isZh ? '切换窗口' : 'Focusing window', target);
    }
    if (op === 'list' || op === 'active') {
      return isZh ? '查看桌面窗口' : 'Inspecting windows';
    }
    if (op === 'clipboard_read' || op === 'clipboard_write') {
      return isZh ? '读写剪贴板' : 'Accessing clipboard';
    }
    return isZh ? '管理桌面窗口' : 'Managing windows';
  }

  // Screen & GUI computer control
  if (/^(?:computer_observe|box_screenshot|screenshot|cua_observe|cua_screenshot)$/.test(lower)) {
    return isZh ? '查看屏幕画面' : 'Viewing screen';
  }
  if (/^(?:computer_zoom|cua_zoom)$/.test(lower)) {
    return isZh ? '放大查看屏幕细节' : 'Zooming screen detail';
  }
  if (/^(?:computer_displays|computer_permissions)$/.test(lower)) {
    return isZh ? '检查电脑权限与显示器' : 'Checking display & permissions';
  }
  if (/^(?:computer_act|computer_driver|box_gui_action)$|^cua_/.test(lower)) {
    const stepSummary =
      typeof args?.stepSummary === 'string' && args.stepSummary.trim()
        ? scrubPreview(args.stepSummary, 32)
        : '';
    return stepSummary || (isZh ? '操作电脑界面' : 'Operating computer');
  }

  // Browser & Oasis document rendering
  if (/^box_browser_|^oasis_browse$|^oasis_act$|^browser_/.test(lower)) {
    const urlStr = typeof args?.url === 'string' ? args.url : rawDetail;
    const host = urlStr && /^https?:\/\//i.test(urlStr) ? extractCleanHostname(urlStr) : '';
    return withDetail(isZh ? '操作浏览器' : 'Using browser', host);
  }
  if (/^(?:oasis_print_pdf|oasis_render_png|render_pdf)$/.test(lower)) {
    return isZh ? '生成文档与截图' : 'Rendering document';
  }

  // Web search & fetch
  if (/^(?:websearch|web_search|search_web)$/.test(lower)) {
    return withDetail(isZh ? '搜索网页' : 'Searching web');
  }
  if (/^(?:webfetch|web_fetch|fetch_url|read_webpage)$/.test(lower)) {
    const urlStr = typeof args?.url === 'string' ? args.url : rawDetail;
    const host = urlStr ? extractCleanHostname(urlStr) : '';
    return withDetail(isZh ? '阅读网页' : 'Reading webpage', host || cleanDetail);
  }

  // Shell execution
  if (/^(?:box_exec|await_shell|run_command|shell|bash|zsh|sh)$/.test(lower)) {
    const unwrappedCmd =
      typeof args?.command === 'string'
        ? unwrapShellCommand(args.command, args.args)
        : rawDetail && !isBareShellToken(rawDetail)
          ? unwrapShellCommand(rawDetail)
          : '';
    const intent = classifyShellCommandIntent(unwrappedCmd, lang);
    if (intent) {
      if (unwrappedCmd && isSimpleCommandPreview(unwrappedCmd)) {
        return `${intent} · ${scrubPreview(unwrappedCmd, 28)}`;
      }
      return intent;
    }
    if (unwrappedCmd && !isBareShellToken(unwrappedCmd) && isSimpleCommandPreview(unwrappedCmd)) {
      return withDetail(isZh ? '执行命令' : 'Running command', scrubPreview(unwrappedCmd, 32));
    }
    return isZh ? '执行命令' : 'Running command';
  }

  // File operations (show crisp basename instead of long absolute path)
  const fileBase = (() => {
    if (typeof args?.path === 'string' && args.path.trim()) return extractBasename(args.path);
    if (rawDetail && (rawDetail.includes('/') || rawDetail.includes('\\'))) return extractBasename(rawDetail);
    return cleanDetail;
  })();
  if (/^(?:box_read_files?|read_file|doc_extract_text)$/.test(lower)) {
    return withDetail(isZh ? '读取文件' : 'Reading file', scrubPreview(fileBase, 28));
  }
  if (/^(?:box_write_file|write_file)$/.test(lower)) {
    return withDetail(isZh ? '写入文件' : 'Writing file', scrubPreview(fileBase, 28));
  }
  if (/^(?:box_edit_file|box_apply_patch|box_apply_edits|edit_file)$/.test(lower)) {
    return withDetail(isZh ? '修改代码' : 'Editing file', scrubPreview(fileBase, 28));
  }
  if (/^(?:box_grep|grep|search_files)$/.test(lower)) {
    return withDetail(isZh ? '检索代码' : 'Searching code');
  }
  if (/^(?:box_glob|box_list_files|list_files)$/.test(lower)) {
    return isZh ? '浏览目录文件' : 'Listing files';
  }
  if (/^(?:box_mkdir)$/.test(lower)) {
    return isZh ? '创建目录' : 'Creating folder';
  }
  if (/^(?:copytobox|copyfrombox|box_send_file|send_file)$/.test(lower)) {
    return withDetail(isZh ? '传输文件' : 'Transferring file', scrubPreview(fileBase, 28));
  }
  if (/^(?:rollbackturnfiles|listturnfilechanges)$/.test(lower)) {
    return isZh ? '管理文件变更' : 'Managing file changes';
  }

  // Workers, subagents, background jobs
  if (/^(?:dispatchworkertask|spawn_subagent|task|runworkflow|runralphloop)$/.test(lower)) {
    return isZh ? '开始处理' : 'Starting task';
  }
  if (/^(?:checkworkerstatus|await_subagent|list_subagents|listbackgroundjobs|readbackgroundjob)$/.test(lower)) {
    return isZh ? '查看处理进度' : 'Checking progress';
  }
  if (/^(?:messageworker|steer_subagent|wake_parent)$/.test(lower)) {
    return isZh ? '补充处理要求' : 'Updating task';
  }
  if (/^(?:cancelworker|stop_subagent|stopbackgroundjob)$/.test(lower)) {
    return isZh ? '停止当前处理' : 'Stopping task';
  }

  // Media & voice
  if (/^(?:sendvoicenote|tts|synthesize_speech)$/.test(lower)) {
    return withDetail(isZh ? '合成语音' : 'Synthesizing voice');
  }
  if (/^(?:transcribeaudio|transcribe)$/.test(lower)) {
    return isZh ? '转写语音' : 'Transcribing audio';
  }
  if (/^(?:generateimage|generate_demo_image)$/.test(lower)) {
    return isZh ? '生成图片' : 'Generating image';
  }
  if (/^(?:generatevideo)$/.test(lower)) {
    return isZh ? '生成视频' : 'Generating video';
  }
  if (/^(?:transfervoicecall)$/.test(lower)) {
    return isZh ? '转接语音通话' : 'Transferring voice call';
  }

  // Memory, notes & skills
  if (/^(?:recallmemory|searchnotes|search_transcripts)$/.test(lower)) {
    return withDetail(isZh ? '检索记忆与笔记' : 'Searching memory & notes');
  }
  if (/^(?:updatememory)$/.test(lower)) {
    return isZh ? '更新记忆' : 'Updating memory';
  }
  if (/^(?:writenote|notes_save)$/.test(lower)) {
    return withDetail(isZh ? '保存笔记' : 'Saving note');
  }
  if (/^(?:readnote|listnotes|notes_list|library_list|listattachments)$/.test(lower)) {
    return isZh ? '查阅资料与笔记' : 'Reading notes & library';
  }
  if (/^(?:deletenote|deleteskill)$/.test(lower)) {
    return isZh ? '删除资料' : 'Deleting item';
  }
  if (/^(?:load_skill|updateskill|proposeskillupdate)$/.test(lower)) {
    return isZh ? '加载与更新技能' : 'Managing skill';
  }

  // Plan, goal, tracked tasks & routines
  if (/^(?:manageplan|planmode)$/.test(lower)) {
    return withDetail(isZh ? '更新执行计划' : 'Updating plan');
  }
  if (/^(?:managegoal)$/.test(lower)) {
    return withDetail(isZh ? '推进长期目标' : 'Advancing goal');
  }
  if (/^(?:createtrackedtasks|updatetrackedtasks|listtrackedtasks|teamtasks)$/.test(lower)) {
    return isZh ? '更新任务清单' : 'Updating task list';
  }
  if (/routine|proactive_schedule_hint/.test(lower)) {
    return isZh ? '管理例行任务' : 'Managing routine';
  }

  // Chat, groups, cards, canvas, system & MCP
  if (/^(?:sendtouser|reacttomessage|message_agent)$/.test(lower)) {
    return isZh ? '发送消息' : 'Sending message';
  }
  if (/group|listagents|createagent|updateagent|deleteagent|updateavatar|updateprofile/.test(lower)) {
    return isZh ? '协同群聊与成员' : 'Managing bots & group';
  }
  if (/^(?:emit_widget|emit_user_form|render_card)$/.test(lower)) {
    return isZh ? '准备交互卡片' : 'Preparing card';
  }
  if (/^canvas_/.test(lower)) {
    return withDetail(isZh ? '更新画布' : 'Updating canvas');
  }
  if (/^(?:readspilledoutput)$/.test(lower)) {
    return isZh ? '查阅完整输出' : 'Reading full output';
  }
  if (/^(?:toolsearch)$/.test(lower)) {
    return isZh ? '加载所需工具' : 'Loading tools';
  }
  if (/^(?:hostsysteminfo|listplugins|manageplugin|vault_list_secrets|vault_get_secret_meta|request_connector_auth)$/.test(lower)) {
    return isZh ? '读取系统与连接信息' : 'Checking system & connectors';
  }
  if (/^mcp/.test(lower)) {
    return isZh ? '调用外部工具' : 'Calling external tool';
  }

  // Never leak raw tool identifiers into user-facing progress surfaces
  return isZh ? '执行操作' : 'Running action';
}

/**
 * Formats a concise, non-command secondary detail / "waiting for" hint for
 * `activeProgress.liveStep.detail` and background job previews.
 * Never returns raw shell commands, long CLI flags, or secrets.
 */
export function formatUserFacingLiveStepDetail(
  toolName: string,
  args?: Record<string, unknown>,
  rawDetail?: string,
  semanticLabel?: string,
  lang: 'zh' | 'en' = 'zh',
): string {
  const lower = toolName.trim().toLowerCase();
  const isZh = lang === 'zh';
  const normSemantic = (semanticLabel ?? '').trim();

  if (
    /^(?:box_exec|await_shell|run_command|shell|bash|zsh|sh)$/.test(lower) ||
    (lower === 'computer_window' &&
      (String(args?.operation ?? '').trim().toLowerCase() === 'local_exec' ||
        typeof args?.command === 'string'))
  ) {
    const cmd =
      typeof args?.command === 'string'
        ? unwrapShellCommand(args.command, args.args)
        : rawDetail
          ? unwrapShellCommand(rawDetail)
          : '';
    const sshInfo = cmd ? extractSshTargetInfo(cmd) : null;
    if (sshInfo) {
      if (/\b(?:gh\s+run|gh\s+pr\s+checks|circleci|buildkite)\b/i.test(sshInfo.innerCmd)) {
        return isZh ? '等待 CI 检查结果' : 'Waiting for CI check';
      }
      if (/\b(?:vitest|pytest|jest|gradlew.*test|pnpm\s+test|npm\s+test|swift\s+test|go\s+test|cargo\s+test)\b/i.test(sshInfo.innerCmd)) {
        return isZh ? '等待远程测试结果' : 'Waiting for remote tests';
      }
      return sshInfo.host
        ? (isZh ? `等待远程主机 ${sshInfo.host} 返回` : `Waiting for ${sshInfo.host}`)
        : (isZh ? '等待远程命令返回' : 'Waiting for remote command');
    }
    const lowerCmd = cmd.toLowerCase();
    if (/\b(?:gh\s+run\s+watch|gh\s+pr\s+checks\b.*--watch)\b/.test(lowerCmd)) {
      return isZh ? '等待 CI 工作流完成' : 'Waiting for CI workflow';
    }
    if (/\b(?:vitest|pytest|jest|go\s+test|swift\s+test|cargo\s+test|npm\s+test|pnpm\s+test)\b|gradlew.*\btest\b/.test(lowerCmd)) {
      return isZh ? '等待测试结果' : 'Waiting for test results';
    }
    if (/\b(?:pnpm\s+build|npm\s+run\s+build|tsc|xcodebuild|gradle|cargo\s+build|vite\s+build|esbuild)\b/.test(lowerCmd)) {
      return isZh ? '等待编译构建完成' : 'Waiting for build';
    }
    if (/\bsleep\b/.test(lowerCmd)) {
      return isZh ? '等待延时结束' : 'Waiting for timer';
    }
    if (args?.background === true) {
      return isZh ? '后台执行中，等待完成' : 'Running in background';
    }
    return '';
  }

  if (/^(?:checkworkerstatus|await_subagent|listbackgroundjobs|readbackgroundjob)$/.test(lower)) {
    return isZh ? '等待后台任务完成' : 'Waiting for background task';
  }

  const candidate = rawDetail ? scrubPreview(rawDetail, 40) : '';
  if (!candidate || isBareShellToken(candidate) || looksLikeRawShellCommand(candidate)) {
    return '';
  }
  return candidate;
}

export class TurnSteerController {
  private readonly slots = new Map<string, ActiveTurnSlot>();

  registerTurn(agentId: string, taskSummary?: string): TurnSteerHandle {
    const handle: TurnSteerHandle = { id: Symbol(`steer:${agentId}`) };
    const cleanSummary = taskSummary?.trim() || undefined;
    this.slots.set(agentId, {
      handle,
      queue: [],
      hadToolWork: false,
      yieldRequested: false,
      stepIndex: 0,
      startedAtMs: Date.now(),
      ...(cleanSummary ? { taskSummary: cleanSummary } : {}),
    });
    return handle;
  }

  /** Unregister only if `handle` owns the current slot. Returns any undrained steered messages. */
  unregisterTurn(agentId: string, handle: TurnSteerHandle): SteerMessage[] {
    const slot = this.slots.get(agentId);
    if (!slot || slot.handle.id !== handle.id) return [];
    this.slots.delete(agentId);
    return slot.queue.splice(0);
  }

  isActive(agentId: string): boolean {
    return this.slots.has(agentId);
  }

  setHadToolWork(agentId: string, handle: TurnSteerHandle): void {
    const slot = this.slots.get(agentId);
    if (!slot || slot.handle.id !== handle.id) return;
    slot.hadToolWork = true;
  }

  setYieldNotifier(
    agentId: string,
    handle: TurnSteerHandle,
    notifier: (() => void) | undefined,
  ): void {
    const slot = this.slots.get(agentId);
    if (!slot || slot.handle.id !== handle.id) return;
    slot.onYieldRequested = notifier;
    if (notifier && slot.yieldRequested) {
      try {
        notifier();
      } catch {
        // non-fatal yield notifier error
      }
    }
  }

  setCanYieldHandoff(
    agentId: string,
    handle: TurnSteerHandle,
    checker: (() => boolean) | undefined,
  ): void {
    const slot = this.slots.get(agentId);
    if (!slot || slot.handle.id !== handle.id) return;
    slot.canYieldHandoff = checker;
  }

  isYieldRequested(agentId: string, handle: TurnSteerHandle): boolean {
    const slot = this.slots.get(agentId);
    return Boolean(slot && slot.handle.id === handle.id && slot.yieldRequested);
  }

  /**
   * Ask the active turn to yield its main-thread slot to a queued user message
   * by handing ongoing work off to a background worker cleanly.
   * Preempts an idle LLM sample only after at least one tool batch has completed
   * so hand-off always occurs at a clean message boundary.
   */
  requestYield(agentId: string): { active: boolean; preemptedIdleSample: boolean } {
    const slot = this.slots.get(agentId);
    if (!slot) return { active: false, preemptedIdleSample: false };
    slot.yieldRequested = true;
    if (slot.onYieldRequested) {
      try {
        slot.onYieldRequested();
      } catch {
        // non-fatal yield notifier error
      }
    }
    let preemptedIdleSample = false;
    if (
      slot.preemptIdleSample &&
      (slot.hadToolWork
        ? !slot.canYieldHandoff || slot.canYieldHandoff()
        : Boolean(slot.canYieldHandoff?.()))
    ) {
      try {
        preemptedIdleSample = slot.preemptIdleSample();
      } catch {
        preemptedIdleSample = false;
      }
    }
    return { active: true, preemptedIdleSample };
  }

  setStepIndex(agentId: string, handle: TurnSteerHandle, stepIndex: number): void {
    const slot = this.slots.get(agentId);
    if (!slot || slot.handle.id !== handle.id) return;
    slot.stepIndex = Math.max(1, Math.floor(stepIndex));
  }

  setActiveTool(agentId: string, handle: TurnSteerHandle, info: ActiveToolInfo): void {
    const slot = this.slots.get(agentId);
    if (!slot || slot.handle.id !== handle.id) return;
    slot.activeTool = info;
  }

  clearActiveTool(agentId: string, handle: TurnSteerHandle, toolCallId: string): void {
    const slot = this.slots.get(agentId);
    if (!slot || slot.handle.id !== handle.id) return;
    if (slot.activeTool?.toolCallId === toolCallId) {
      slot.activeTool = undefined;
    }
  }

  getTurnSnapshot(agentId: string, now = Date.now()): ActiveTurnSnapshot | null {
    const slot = this.slots.get(agentId);
    if (!slot) return null;
    const activeTool = slot.activeTool
      ? {
          toolCallId: slot.activeTool.toolCallId,
          toolName: slot.activeTool.toolName,
          ...(slot.activeTool.detail ? { detail: slot.activeTool.detail } : {}),
          ...(slot.activeTool.label ? { label: slot.activeTool.label } : {}),
          startedAtMs: slot.activeTool.startedAtMs,
          elapsedMs: Math.max(0, now - slot.activeTool.startedAtMs),
          stepIndex: slot.activeTool.stepIndex,
        }
      : null;
    return {
      stepIndex: slot.stepIndex,
      turnElapsedMs: Math.max(0, now - slot.startedAtMs),
      ...(slot.taskSummary ? { taskSummary: slot.taskSummary } : {}),
      activeTool,
    };
  }

  /** Keep messages in the slot while an asynchronous classification is in progress.
   * A cancelling generation can transfer them until each is explicitly consumed. */
  pending(agentId: string, handle: TurnSteerHandle): readonly SteerMessage[] {
    const slot = this.slots.get(agentId);
    return slot?.handle.id === handle.id ? slot.queue.slice() : [];
  }

  consume(agentId: string, handle: TurnSteerHandle, message: SteerMessage): boolean {
    const slot = this.slots.get(agentId);
    if (slot?.handle.id !== handle.id || slot.queue[0] !== message) return false;
    slot.queue.shift();
    return true;
  }

  setStepPivot(agentId: string, handle: TurnSteerHandle, pivot: () => void): void {
    const slot = this.slots.get(agentId);
    if (slot?.handle.id === handle.id) slot.pivotStep = pivot;
  }

  /** A redirect stops the entire sampled batch, including parallel reads and pending siblings. */
  pivot(agentId: string): void {
    const slot = this.slots.get(agentId);
    if (slot?.pivotStep) slot.pivotStep();
    else this.cancelActiveTool(agentId);
  }

  cancelActiveTool(agentId: string): boolean {
    const slot = this.slots.get(agentId);
    if (!slot?.activeTool) return false;
    try {
      return slot.activeTool.cancel();
    } catch {
      return false;
    }
  }

  setIdleSamplePreempter(
    agentId: string,
    handle: TurnSteerHandle,
    preempter: (() => boolean) | undefined,
  ): void {
    const slot = this.slots.get(agentId);
    if (!slot || slot.handle.id !== handle.id) return;
    slot.preemptIdleSample = preempter;
  }

  /** Enqueue a steer onto an active turn and preempt any idle model sample if possible. */
  trySteer(
    agentId: string,
    msg: Omit<SteerMessage, 'atMs'>,
  ): { steered: boolean; preemptedIdleSample: boolean } {
    const slot = this.slots.get(agentId);
    if (!slot) return { steered: false, preemptedIdleSample: false };
    slot.queue.push({
      text: msg.text,
      ...(msg.replyTo ? { replyTo: msg.replyTo } : {}),
      ...(msg.entryId ? { entryId: msg.entryId } : {}),
      ...(msg.pendingWorkKey ? { pendingWorkKey: msg.pendingWorkKey } : {}),
      atMs: Date.now(),
    });
    let preemptedIdleSample = false;
    if (slot.preemptIdleSample) {
      try {
        preemptedIdleSample = slot.preemptIdleSample();
      } catch {
        preemptedIdleSample = false;
      }
    }
    return { steered: true, preemptedIdleSample };
  }

  drain(agentId: string, handle?: TurnSteerHandle): SteerMessage[] {
    const slot = this.slots.get(agentId);
    if (!slot) return [];
    if (handle && slot.handle.id !== handle.id) return [];
    return slot.queue.splice(0);
  }

  hasPending(agentId: string): boolean {
    const slot = this.slots.get(agentId);
    return Boolean(slot && slot.queue.length > 0);
  }
}
