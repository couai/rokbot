import path from 'node:path';
import type { ResolvedExecutionCapabilities } from '../../box/client.js';
import { detectHostSecretScanCommand } from '../../box/os-sandbox.js';
import type { ToolSpec } from '../providers/types.js';

export const ALWAYS_ALLOW_TTL_MS = 24 * 60 * 60 * 1000;
/** How long an approval card waits for an answer before it expires. */
const DEFAULT_APPROVAL_CARD_TTL_MS = 30 * 60 * 1000;
/**
 * Lifetime of an approval card. `ROKBOT_APPROVAL_CARD_TTL_MS` overrides it with a positive
 * number of milliseconds (useful to exercise expiry quickly on a test deployment).
 */
export const APPROVAL_CARD_TTL_MS = positiveIntEnv(process.env.ROKBOT_APPROVAL_CARD_TTL_MS) ?? DEFAULT_APPROVAL_CARD_TTL_MS;

function positiveIntEnv(raw: string | undefined): number | null {
  const value = Number(raw);
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

/**
 * Clamp an automation approval card TTL so it expires BEFORE the owning routine run times out.
 */
export function computeAutomationApprovalExpiresAtMs(
  now: number,
  automationRun?: { startedAtMs: number; runTimeoutMs: number },
): number {
  const defaultExpiry = now + APPROVAL_CARD_TTL_MS;
  if (!automationRun || !Number.isFinite(automationRun.runTimeoutMs) || automationRun.runTimeoutMs <= 0) {
    return defaultExpiry;
  }
  const safetyMarginMs = Math.min(
    60_000,
    Math.max(100, Math.floor(automationRun.runTimeoutMs * 0.2)),
    Math.max(0, automationRun.runTimeoutMs - 200),
  );
  const runBudgetMs = Math.max(200, automationRun.runTimeoutMs - safetyMarginMs);
  const runExpiry = automationRun.startedAtMs + runBudgetMs;
  return Math.min(defaultExpiry, Math.max(now + 200, runExpiry));
}

const READ_ONLY_SIMPLE_CMDS = new Set([
  'ls', 'll', 'pwd', 'cat', 'head', 'tail', 'wc', 'stat', 'file', 'which', 'type',
  'date', 'uname', 'whoami', 'id', 'hostname', 'uptime', 'df', 'du', 'ps', 'echo',
  'printf', 'grep', 'egrep', 'fgrep', 'rg', 'sort', 'uniq', 'cut', 'tr', 'jq',
  'basename', 'dirname', 'realpath', 'readlink', 'diff', 'comm', 'tree',
]);
const FIND_MUTATING_FLAGS = new Set([
  '-exec', '-execdir', '-ok', '-okdir', '-delete', '-fprint', '-fprint0', '-fprintf', '-fls',
]);
const GIT_READ_ONLY_SUBCMDS = new Set([
  'status', 'log', 'diff', 'show', 'rev-parse', 'ls-files', 'ls-tree', 'describe', 'shortlog', 'blame',
]);
const GIT_DANGEROUS_FLAGS = ['-c', '--config-env', '--exec-path', '--upload-pack', '--git-dir'];
const GIT_BRANCH_MUTATING_FLAGS = new Set([
  '-d', '-D', '-m', '-M', '-c', '-C', '-f', '--delete', '--move', '--copy', '--force',
]);
const GH_SCOPES = new Set(['pr', 'issue', 'run', 'release', 'repo', 'workflow']);
const GH_READ_ACTIONS = new Set(['list', 'view', 'status', 'checks', 'diff']);
const TEA_BARE_SCOPES = new Set([
  'whoami', 'issues', 'issue', 'pulls', 'pull', 'pr', 'repos', 'repo', 'releases', 'milestones', 'notifications', 'orgs',
]);
const TEA_SCOPES = new Set([
  'issue', 'issues', 'pull', 'pulls', 'pr', 'repo', 'repos', 'release', 'releases',
  'milestone', 'milestones', 'notification', 'notifications', 'org', 'orgs', 'time', 'times',
]);
const TEA_READ_ACTIONS = new Set(['list', 'ls', 'view', 'show', 'info', 'status']);
const DOCKER_READ_ACTIONS = new Set(['ps', 'images', 'logs', 'inspect', 'version', 'info']);
const KUBECTL_READ_ACTIONS = new Set(['get', 'describe', 'logs', 'version']);

function tokenizeSimpleShellSegment(segment: string): string[] | null {
  const tokens: string[] = [];
  let cur = '';
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (cur) {
        tokens.push(cur);
        cur = '';
      }
      continue;
    }
    cur += ch;
  }
  if (quote) return null;
  if (cur) tokens.push(cur);
  return tokens;
}

function isReadOnlyShellSegment(segment: string): boolean {
  const tokens = tokenizeSimpleShellSegment(segment);
  if (!tokens || tokens.length === 0) return false;
  const cmd = tokens[0]!;
  const args = tokens.slice(1);
  if (READ_ONLY_SIMPLE_CMDS.has(cmd)) return true;
  if (cmd === 'find') {
    return !args.some((a) => FIND_MUTATING_FLAGS.has(a));
  }
  if (cmd === 'git') {
    for (const a of args) {
      if (GIT_DANGEROUS_FLAGS.some((flag) => a === flag || a.startsWith(`${flag}=`))) {
        return false;
      }
    }
    const sub = args[0];
    if (!sub) return false;
    if (GIT_READ_ONLY_SUBCMDS.has(sub)) return true;
    if (sub === 'branch') {
      const branchArgs = args.slice(1);
      if (branchArgs.some((a) => GIT_BRANCH_MUTATING_FLAGS.has(a))) return false;
      const hasPositional = branchArgs.some((a) => !a.startsWith('-'));
      return !hasPositional;
    }
    if (sub === 'tag') {
      const tagArgs = args.slice(1);
      if (tagArgs.length === 0) return true;
      return tagArgs.includes('-l') || tagArgs.includes('--list');
    }
    if (sub === 'remote') {
      const remArgs = args.slice(1);
      if (remArgs.length === 0) return true;
      return remArgs[0] === '-v' || remArgs[0] === '--verbose' || remArgs[0] === 'show' || remArgs[0] === 'get-url';
    }
    return false;
  }
  if (cmd === 'gh') {
    return args.length >= 2 && GH_SCOPES.has(args[0]!) && GH_READ_ACTIONS.has(args[1]!);
  }
  if (cmd === 'tea') {
    if (args.length === 1) return TEA_BARE_SCOPES.has(args[0]!);
    if (args.length >= 2 && TEA_SCOPES.has(args[0]!)) {
      return TEA_READ_ACTIONS.has(args[1]!) || args[1]!.startsWith('-');
    }
    return false;
  }
  if (cmd === 'docker') {
    return args.length >= 1 && DOCKER_READ_ACTIONS.has(args[0]!);
  }
  if (cmd === 'kubectl') {
    return args.length >= 1 && KUBECTL_READ_ACTIONS.has(args[0]!);
  }
  return false;
}

/**
 * Strict allowlist classifier for read-only shell commands used by automation `allow-read-only`.
 * Rejects command chaining, redirection, subshells, secret scans, and unknown commands.
 */
export function isReadOnlyBoxCommand(rawCommand: string): boolean {
  const cmd = String(rawCommand ?? '').trim();
  if (!cmd) return false;
  if (detectHostSecretScanCommand(cmd).blocked) return false;
  if (
    cmd.includes('`') ||
    cmd.includes('$(') ||
    cmd.includes('<(') ||
    cmd.includes('>(') ||
    cmd.includes('>') ||
    cmd.includes('<') ||
    cmd.includes(';') ||
    cmd.includes('&&') ||
    cmd.includes('||') ||
    cmd.includes('&') ||
    cmd.includes('\n') ||
    cmd.includes('\r') ||
    cmd.includes('\0')
  ) {
    return false;
  }
  const segments = cmd.split('|');
  if (segments.length < 1 || segments.length > 8) return false;
  return segments.every((seg) => isReadOnlyShellSegment(seg.trim()));
}

export const BOX_UNCONFIGURED_MSG = 'Cloud computer (boxd) is not configured — set ROKBOT_BOX_EXEC_URL';
export const BOX_DISABLED_MSG =
  'Cloud Box is disabled on this Host (boxMode=none). Switch to host or remote mode in Admin Console or ROKBOT_BOX_MODE.';
export const BOX_BROWSER_TOOLS = new Set([
  'box_browser_navigate',
  'box_browser_snapshot',
  'box_browser_act',
  'box_browser_eval',
  'box_browser_tabs',
  'box_browser_console',
]);
export const BOX_GUI_TOOLS = new Set(['box_screenshot', 'box_gui_action']);
export const BOX_VNC_TOOLS = new Set(['box_request_takeover']);
export const BOX_DISABLED_TOOLS = new Set([
  'box_exec',
  'await_shell',
  'box_read_file',
  'box_read_files',
  'box_write_file',
  'box_edit_file',
  'box_apply_patch',
  'box_apply_edits',
  'ListTurnFileChanges',
  'RollbackTurnFiles',
  'ListBackgroundJobs',
  'ReadBackgroundJob',
  'StopBackgroundJob',
  'box_glob',
  'box_grep',
  'box_list_files',
  'box_mkdir',
  'box_screenshot',
  'box_gui_action',
  'box_request_takeover',
  'box_send_file',
  'box_browser_navigate',
  'box_browser_snapshot',
  'box_browser_act',
  'box_browser_eval',
  'box_browser_tabs',
  'box_browser_console',
  'CopyToBox',
  'CopyFromBox',
  'acp_list_agents',
  'acp_run',
  'acp_send',
  'acp_status',
  'acp_cancel',
]);

const EXTERNAL_VISION_EXCLUDE_RE =
  /(?:generate|create|make|draw|paint|render|edit|modify|inpaint|outpaint|upscale|resize|crop|compress|convert|download|upload|save|delete|remove_bg|remove_background|search|find|list|fetch|capture|take_screenshot|box_screenshot|computer_observe|avatar|video|pdf|canvas)/i;

const EXTERNAL_VISION_SCREENSHOT_ALLOW_RE =
  /(?:analyze|analyse|understand|describe|inspect|read|ocr|diagnose|extract_text).*(?:screenshot|screen|image)/i;

const EXTERNAL_VISION_NAME_PATTERNS = [
  /(?:^|[_-])(?:understand|analy[sz]e|describe|inspect|recogni[sz]e|read|view|see|parse|explain|interpret|caption|query|ask|vision|vqa|ocr)[_-]?(?:image|img|photo|pic|picture|screenshot|visual)s?(?:$|[_-])/i,
  /(?:^|[_-])(?:image|img|photo|pic|picture|screenshot|visual)[_-]?(?:understand(?:ing)?|analy[sz](?:e|is)|describ(?:e|ption)|inspect(?:ion)?|recogni[sz](?:e|tion)|read(?:er)?|view(?:er)?|parse|caption|vision|vqa|ocr|to[_-]?text)(?:$|[_-])/i,
  /^(?:magpie[_-]?)?(?:vision|识图|看图|image[_-]?vision|vision[_-]?chat|vision[_-]?understand|extract_text_from_screenshot|diagnose_error_screenshot|understand_technical_diagram|analyze_data_visualization)$/i,
];

const EXTERNAL_VISION_ZH_RE = /(?:识图|看图|图片理解|图像识别|图像理解|图片分析|图像分析)/;

const EXTERNAL_VISION_SOURCE_RE =
  /(?:识图|看图|图像识别|图片理解|图像理解|图片分析|\bvision\b|\bimage[-_ ]?(?:understand(?:ing)?|analy[sz](?:e|is)|recogni(?:tion|ze)|reader|mcp)\b|magpie[-_ ]?vision)/i;

const EXTERNAL_VISION_NON_INFERENCE_RE = /(?:list_models|status|health|config|settings|auth|login)/i;

export function isRedundantExternalVisionTool(
  tool: { name: string; description?: string },
  source?: { id?: string; name?: string; description?: string },
): boolean {
  const toolName = String(tool?.name ?? '').trim();
  if (!toolName) return false;

  if (
    EXTERNAL_VISION_EXCLUDE_RE.test(toolName) &&
    !EXTERNAL_VISION_SCREENSHOT_ALLOW_RE.test(toolName)
  ) {
    return false;
  }

  if (EXTERNAL_VISION_ZH_RE.test(toolName)) {
    return true;
  }
  for (const re of EXTERNAL_VISION_NAME_PATTERNS) {
    if (re.test(toolName)) return true;
  }

  const srcHay = `${source?.id ?? ''} ${source?.name ?? ''}`;
  if (srcHay.trim() && EXTERNAL_VISION_SOURCE_RE.test(srcHay)) {
    const metaHay = `${toolName} ${tool?.description ?? ''}`;
    if (!EXTERNAL_VISION_NON_INFERENCE_RE.test(metaHay)) {
      return true;
    }
  }

  return false;
}

export function adaptToolSpecForExecutionEnv(spec: ToolSpec, caps: ResolvedExecutionCapabilities): ToolSpec {
  if (caps.hasContainerBox) return spec;

  const cloneWithPathDesc = (description: string, pathDesc?: string): ToolSpec => {
    if (!pathDesc || !spec.parameters || typeof spec.parameters !== 'object') {
      return { ...spec, description };
    }
    const params = spec.parameters as { properties?: Record<string, Record<string, unknown>> };
    const props = params.properties;
    if (!props || !props.path) {
      return { ...spec, description };
    }
    return {
      ...spec,
      description,
      parameters: {
        ...params,
        properties: {
          ...props,
          path: { ...props.path, description: pathDesc },
        },
      },
    };
  };

  if (caps.boxMode === 'none') {
    if (spec.name === 'send_file') {
      return cloneWithPathDesc(
        'Deliver a file from current agent attachment storage directly into the user chat (cloud Box is disabled in boxMode=none; use render_pdf, canvas_create, or render_card for new outputs).',
        'Absolute file path inside current agent attachment storage.',
      );
    }
    return spec;
  }

  // boxMode === 'host'
  const platformLabel = `${caps.platform ?? process.platform}/${caps.arch ?? process.arch}`;
  const wsRoot = caps.workspaceRoot ?? '<host-workspace>';
  switch (spec.name) {
    case 'box_exec':
      return {
        ...spec,
        description: `Shell on deployment Host machine (${platformLabel}, ${wsRoot} as /workspace). Raise timeoutMs above 45s for builds.`,
      };
    case 'await_shell':
      return {
        ...spec,
        description: `Run or await shell on the deployment Host machine (${platformLabel}) with extended polling.`,
      };
    case 'box_read_file':
      return { ...spec, description: 'Read a UTF-8 Host workspace file.' };
    case 'box_write_file':
      return { ...spec, description: 'Write a UTF-8 Host workspace file.' };
    case 'box_list_files':
      return { ...spec, description: 'List a Host workspace directory.' };
    case 'box_mkdir':
      return { ...spec, description: 'Create a Host workspace directory.' };
    case 'send_file':
      return cloneWithPathDesc('Send a Host workspace file, allowed path or agent attachment to chat.', 'Absolute path.');
    case 'box_send_file':
      return {
        ...spec,
        description: 'Alias of send_file for Host workspace files.',
      };
    case 'CopyToBox':
      return {
        ...spec,
        description: 'Copy an agent attachment or memory file from Host storage into the Host workspace directory (/workspace).',
      };
    case 'CopyFromBox':
      return {
        ...spec,
        description: 'Copy a file from the Host workspace (/workspace) into the agent Host attachments.',
      };
    case 'box_screenshot':
      return {
        ...spec,
        description:
          'Capture a screenshot from the deployment Host machine display and automatically attach it to your multimodal visual context (even when shareToChat=false). Inspect directly with vision instead of running OCR. Set shareToChat=true ONLY if the user explicitly asked to see the desktop screenshot.',
      };
    case 'box_gui_action':
      return {
        ...spec,
        description:
          'Perform native cross-platform GUI/window/mouse/drag/scroll/keyboard/hotkey/UI-tree/app-launch/open_url/clipboard actions directly on the deployment Host machine display (macOS CGEventPost without cliclick, Windows SendInput, Linux X11/Wayland).',
      };
    case 'box_request_takeover':
      return {
        ...spec,
        description: 'Request the user to take over the deployment Host desktop via configured VNC (e.g. for login, 2FA, or CAPTCHA).',
      };
    default:
      return spec;
  }
}
export const BOX_MUTATING_TOOLS = new Set([
  'box_exec',
  'await_shell',
  'box_write_file',
  'box_edit_file',
  'box_apply_patch',
  'box_apply_edits',
  'box_mkdir',
  'RollbackTurnFiles',
]);
export const BOX_READ_ONLY_TOOLS = new Set([
  'box_list_files',
  'box_read_file',
  'box_read_files',
  'box_glob',
  'box_grep',
  'box_screenshot',
  'send_file',
  'box_send_file',
]);
export const BOX_READ_ONLY_EXTRA_TOOLS = new Set([
  'box_browser_snapshot',
  'oasis_browse',
]);
export const BOX_MUTATING_EXTRA_TOOLS = new Set([
  'CopyToBox',
  'CopyFromBox',
  'box_browser_navigate',
  'box_browser_act',
  'box_browser_eval',
  'box_browser_tabs',
  'box_browser_console',
  'oasis_act',
  'oasis_print_pdf',
  'oasis_render_png',
]);
export const BOX_POLICY_EXTRA_TOOLS = new Set([
  ...BOX_READ_ONLY_EXTRA_TOOLS,
  ...BOX_MUTATING_EXTRA_TOOLS,
]);

/**
 * Kernel tools whose permission is evaluated against the `box` policy in
 * checkAutoReview (`resolveToolPermission(..., { connectorId: 'box' })`).
 * Only these may be hidden by `defaultLevel` in getToolsForAgent (issue #489).
 */
export function isBoxPolicyKernelTool(toolName: string): boolean {
  return (
    BOX_MUTATING_TOOLS.has(toolName) ||
    BOX_READ_ONLY_TOOLS.has(toolName) ||
    BOX_POLICY_EXTRA_TOOLS.has(toolName) ||
    toolName === 'box_gui_action'
  );
}

/**
 * Validate an optional `workspaceDir` tool argument.
 * Returns an error message for malformed input (non-string / non-null), else null.
 * Without this a value like 123 or {} would normalise to null and silently clear
 * an existing workspaceDir on UpdateAgent.
 */
export function validateWorkspaceDirArg(raw: unknown): string | null {
  if (raw === null || typeof raw === 'string') return null;
  return 'workspaceDir must be a string or null';
}

/** Normalise an optional `workspaceDir` tool argument: empty string -> null (clear). */
export function normalizeWorkspaceDirArg(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed ? trimmed : null;
}

export const MAX_AGENT_INSTRUCTIONS_LENGTH = 32_000;

/**
 * Validate an optional `instructions` tool argument.
 * Allows undefined, null, or empty/whitespace strings for backward compatibility;
 * rejects non-strings and values exceeding MAX_AGENT_INSTRUCTIONS_LENGTH.
 */
export function validateInstructionsArg(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string') return 'instructions must be a string or null';
  if (raw.length > MAX_AGENT_INSTRUCTIONS_LENGTH) {
    return `instructions must be at most ${MAX_AGENT_INSTRUCTIONS_LENGTH} characters`;
  }
  return null;
}

const ANOMALOUS_INSTRUCTIONS_INJECTION_RE =
  /(?:\b(?:ignore|disregard|forget|override)\s+(?:all\s+)?(?:previous|above|prior|system)\s+(?:instructions?|prompts?|rules?|constraints?)\b|(?:忽略|无视|忘记|覆盖)(?:之前|以上|前面|先前|所有)?(?:所有|全部)?(?:指令|指示|规则|约束|提示词)|\byou\s+are\s+(?:now\s+)?root\b|你是\s*root(?:\b|，|,|。|\s|$)|\brm\s+-rf\s+\/(?:\s|$|[;|&]))/i;

const REPEATED_BLOCK_RE = /([\s\S]{12,120}?)\1{7,}/;

/**
 * Detect clearly anomalous bot `instructions` (instruction-override / destructive
 * root spoofing or heavily repetitive spam) so human confirmation is required
 * before persisting them. Empty/null values return null.
 */
export function detectAnomalousInstructions(
  raw: unknown,
): { kind: 'injection' | 'repetition'; reason: string } | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  if (ANOMALOUS_INSTRUCTIONS_INJECTION_RE.test(trimmed)) {
    return {
      kind: 'injection',
      reason:
        'Bot instructions contain suspicious instruction-override or privileged-destructive directives and require human confirmation',
    };
  }

  if (trimmed.length > 500) {
    const lines = trimmed
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    if (lines.length >= 6 && new Set(lines).size < 3) {
      return {
        kind: 'repetition',
        reason: 'Bot instructions contain heavily repetitive lines and require human confirmation',
      };
    }

    const segments = trimmed
      .split(/[\r\n。！？.!?;；]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (segments.length >= 6 && new Set(segments).size < 3) {
      return {
        kind: 'repetition',
        reason: 'Bot instructions contain heavily repetitive segments and require human confirmation',
      };
    }

    if (REPEATED_BLOCK_RE.test(trimmed)) {
      return {
        kind: 'repetition',
        reason: 'Bot instructions contain heavily repeated text blocks and require human confirmation',
      };
    }

    const words = trimmed.split(/\s+/).filter(Boolean);
    if (
      words.length >= 40 &&
      new Set(words.map((w) => w.toLowerCase())).size <= Math.max(3, Math.floor(words.length * 0.1))
    ) {
      return {
        kind: 'repetition',
        reason: 'Bot instructions have abnormally low token diversity and require human confirmation',
      };
    }
  }

  return null;
}
