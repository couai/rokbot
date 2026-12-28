/**
 * Mid-turn user steering, instant non-blocking status responses, and
 * idle model-sample / active-tool preemption controller.
 *
 * When a user sends a follow-up message while a bot turn is already running:
 * - Short status/progress queries ("进展如何", "status") get an instant
 *   non-blocking reply from the live turn snapshot without interrupting work.
 * - Explicit stop/cancel/redirect messages ("停", "换方式", "stop") enqueue
 *   the steer AND cancel the currently hanging tool via AbortSignal so the
 *   model immediately picks up the new directive on the next step.
 * - Other follow-up instructions enqueue onto the active turn and preempt
 *   any idle model sample before visible output begins.
 */

import type { DecisionProvider } from '../providers/decision.js';

export interface SteerMessage {
  text: string;
  entryId?: string;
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
  stepIndex: number;
  startedAtMs: number;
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
  if (!trimmed || trimmed.length > 36) return false;
  if (/[|;&`\n]|\$\(|<<|>>/.test(trimmed)) return false;
  return true;
}

export function classifyShellCommandIntent(
  cmd: string,
  lang: 'zh' | 'en' = 'zh',
): string | null {
  const lower = cmd.trim().toLowerCase();
  if (!lower) return null;
  const isZh = lang === 'zh';
  if (/\b(?:ego-browser|playwright|puppeteer|chromium|chrome)\b/.test(lower)) {
    return isZh ? '操作浏览器采集页面' : 'Automating browser';
  }
  if (/\b(?:ssh|scp|rsync)\b/.test(lower)) {
    return isZh ? '连接远程主机' : 'Connecting to remote host';
  }
  if (/\b(?:vitest|pytest|jest|go\s+test|swift\s+test|cargo\s+test|npm\s+test|pnpm\s+test)\b|gradlew.*\btest\b/.test(lower)) {
    return isZh ? '运行测试' : 'Running tests';
  }
  if (/\b(?:pnpm\s+build|npm\s+run\s+build|tsc|xcodebuild|gradle|cargo\s+build|vite\s+build|esbuild)\b/.test(lower)) {
    return isZh ? '编译构建' : 'Building project';
  }
  if (/\bgit\b/.test(lower)) {
    return isZh ? '执行 Git 操作' : 'Running Git operation';
  }
  if (/\b(?:grep|rg|ripgrep|find)\b/.test(lower)) {
    return isZh ? '检索代码与日志' : 'Searching files & logs';
  }
  if (/\b(?:curl|wget)\b/.test(lower)) {
    return isZh ? '请求网络接口' : 'Calling web API';
  }
  if (/\b(?:diff|jq|awk|sed)\b/.test(lower)) {
    return isZh ? '比对与处理数据' : 'Processing data';
  }
  if (/\b(?:python3?|node|tsx|ts-node|ruby|perl)\b/.test(lower)) {
    return isZh ? '运行脚本' : 'Running script';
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
  if (norm === 'box_apply_patch' && Array.isArray(args.edits) && args.edits.length > 0) {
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

  const rawDetail = detail ? scrubPreview(detail, 64) : '';
  const cleanDetail = rawDetail && !isBareShellToken(rawDetail) ? scrubPreview(rawDetail, 32) : '';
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
  if (/^(?:box_read_file|read_file|doc_extract_text)$/.test(lower)) {
    return withDetail(isZh ? '读取文件' : 'Reading file', scrubPreview(fileBase, 28));
  }
  if (/^(?:box_write_file|write_file)$/.test(lower)) {
    return withDetail(isZh ? '写入文件' : 'Writing file', scrubPreview(fileBase, 28));
  }
  if (/^(?:box_edit_file|box_apply_patch|edit_file)$/.test(lower)) {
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

const STATUS_CHECK_ZH_RE =
  /^(?:现在|目前|请问|喂|嘿)?\s*(?:进展|进度|情况|测试|任务)?\s*(?:如何|怎么样|咋样|咋样了|怎么样了|好了吗|好了没|弄好了吗|做完了吗|搞定了吗|完成了吗|卡住了吗|卡了吗|还在跑吗|还在做吗|还在弄吗|在干嘛|在做什么|什么情况|跑到哪了|哪一步了|还要多久|多久)[？?！!。.\s]*$/i;

const STATUS_CHECK_EN_RE =
  /^(?:status|progress|update|any updates?|how(?:'s| is) it going|how far along|are you done|done yet|still running|still working|stuck|what are you doing|eta)[?!.\s]*$/i;

/**
 * Deterministic zero-LLM detector for short progress/status inquiries during an active turn.
 */
export function isStatusCheckMessage(text: string): boolean {
  const s = String(text ?? '').trim();
  if (!s || s.length > 48) return false;
  if (s.includes('\n')) return false;
  return STATUS_CHECK_ZH_RE.test(s) || STATUS_CHECK_EN_RE.test(s);
}

const CANCEL_OR_REDIRECT_ZH_RE =
  /^(?:停|停止|停下|停下来|停一下|停一停|先停一下|暂停|先停|别扫了|别搜了|别找了|别查了|别跑了|不用查了|不用找了|不用扫了|取消|中止|终止|打断|换个方法|换方式|换个方式|换个思路|换个快办法|直接测|直接发|直接回复|跳过这步|跳过|别弄了)(?:[，,。.！!？?\s].*)?$/i;

const CANCEL_OR_REDIRECT_EN_RE =
  /^(?:stop|cancel|abort|halt|kill it|stop searching|stop scanning|stop that|skip that|skip this step|never ?mind|try another way|try a faster way|switch approach|just test it)(?:[,.\s!?].*)?$/i;

const PURE_STOP_ONLY_ZH_RE =
  /^(?:停|停止|停下|停下来|停一下|停一停|先停一下|暂停|先停|别扫了|别搜了|别找了|别查了|别跑了|不用查了|不用找了|不用扫了|取消|中止|终止|打断|别弄了|算了)[，,。.！!？?\s]*$/i;

const PURE_STOP_ONLY_EN_RE =
  /^(?:stop|cancel|abort|halt|kill it|stop searching|stop scanning|stop that|never ?mind)[,.\s!?]*$/i;

/**
 * Deterministic zero-LLM detector for explicit stop/cancel/redirect directives that should
 * abort a hanging tool immediately rather than waiting for its timeout.
 */
export function isCancelOrRedirectToolMessage(text: string): boolean {
  const s = String(text ?? '').trim();
  if (!s || s.length > 64) return false;
  return CANCEL_OR_REDIRECT_ZH_RE.test(s) || CANCEL_OR_REDIRECT_EN_RE.test(s);
}

/**
 * Deterministic detector for standalone stop/cancel messages with NO follow-up pivot instruction.
 * Returns false for redirect phrases like "停一下，改成查 B" or "stop and run tests instead".
 */
export function isPureStopOnlyMessage(text: string): boolean {
  const s = String(text ?? '').trim();
  if (!s || s.length > 32) return false;
  return PURE_STOP_ONLY_ZH_RE.test(s) || PURE_STOP_ONLY_EN_RE.test(s);
}

export function formatLiveStatusReply(
  snapshot: ActiveTurnSnapshot | null,
  incomingText: string,
): string {
  const isZh = /[\u4e00-\u9fff]/.test(incomingText);
  if (!snapshot) {
    return isZh
      ? '当前没有正在执行的耗时步骤，马上为你处理。'
      : 'No active long-running step right now — handling your message shortly.';
  }
  const step = Math.max(1, snapshot.stepIndex);
  const turnSec = Math.max(1, Math.round(snapshot.turnElapsedMs / 1000));
  if (snapshot.activeTool) {
    const tool = snapshot.activeTool;
    const toolSec = Math.max(1, Math.round(tool.elapsedMs / 1000));
    const detailPart = tool.detail ? (isZh ? `（\`${tool.detail}\`）` : ` (\`${tool.detail}\`)`) : '';
    return isZh
      ? `还在执行中（第 ${step} 步）：正在运行 \`${tool.toolName}\`${detailPart}，该步骤已耗时 ${toolSec} 秒（本轮累计 ${turnSec} 秒）。完成后会继续汇报，如需中止当前步骤可以直接说「停」或「换方式」。`
      : `Still running (step ${step}): executing \`${tool.toolName}\`${detailPart} — ${toolSec}s elapsed on this step (${turnSec}s total). I will report back when it finishes, or say "stop" / "try another way" to interrupt it immediately.`;
  }
  return isZh
    ? `还在处理中（第 ${step} 步，本轮已耗时 ${turnSec} 秒），正在等待模型生成下一步。完成后会立刻回复你。`
    : `Still working (step ${step}, ${turnSec}s elapsed), waiting for the next model response. I will reply as soon as it completes.`;
}

export class TurnSteerController {
  private readonly slots = new Map<string, ActiveTurnSlot>();

  registerTurn(agentId: string): TurnSteerHandle {
    const handle: TurnSteerHandle = { id: Symbol(`steer:${agentId}`) };
    this.slots.set(agentId, {
      handle,
      queue: [],
      stepIndex: 0,
      startedAtMs: Date.now(),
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
      activeTool,
    };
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
    msg: { text: string; entryId?: string },
  ): { steered: boolean; preemptedIdleSample: boolean } {
    const slot = this.slots.get(agentId);
    if (!slot) return { steered: false, preemptedIdleSample: false };
    slot.queue.push({
      text: msg.text,
      ...(msg.entryId ? { entryId: msg.entryId } : {}),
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

export type MidTurnSteerDecision = 'INTERRUPT_STEER' | 'QUEUE_NEXT_TURN';

/**
 * Fail-safe mid-turn intent classifier: determines whether an incoming user message
 * during an active turn should interrupt/steer the running step or queue as the next turn.
 * Content-safety-only moderation models are skipped and errors return `null`.
 */
export async function decideMidTurnSteerIntent(
  provider: DecisionProvider,
  params: {
    activeTurnSummary: string;
    incomingMessage: string;
    timeoutMs?: number;
    signal?: AbortSignal;
  },
): Promise<{ decision: MidTurnSteerDecision | null; latencyMs?: number }> {
  if (provider.kind === 'openai-moderation') {
    return { decision: null };
  }
  try {
    const res = await provider.decide({
      instruction:
        'A bot is currently executing an active turn. Decide whether the incoming user message should steer the active turn immediately (INTERRUPT_STEER: correction, stop, constraint, clarification for the current task) or wait as a separate follow-up turn (QUEUE_NEXT_TURN: unrelated new request). Reply with exactly one label.',
      input: `Active turn:\n${params.activeTurnSummary.slice(0, 1200)}\n\nIncoming user message:\n${params.incomingMessage.slice(0, 1200)}`,
      candidates: ['INTERRUPT_STEER', 'QUEUE_NEXT_TURN'],
      timeoutMs: params.timeoutMs ?? 1500,
      signal: params.signal,
    });
    const decision =
      res.label === 'INTERRUPT_STEER' || res.label === 'QUEUE_NEXT_TURN' ? res.label : null;
    return { decision, latencyMs: res.latencyMs };
  } catch {
    return { decision: null };
  }
}
