import path from 'node:path';
import type { ResolvedExecutionCapabilities } from '../../box/client.js';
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
  'box_write_file',
  'box_edit_file',
  'box_apply_patch',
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
  // The live prompt and box_exec carry the resolved root. File tools share
  // this alias, including when the absolute workspace is scoped per bot.
  const wsHint = 'in the Host workspace (/workspace)';

  switch (spec.name) {
    case 'box_exec':
      return {
        ...spec,
        description: `Run shell directly on the deployment Host machine (${platformLabel}, ${wsRoot}, alias /workspace). Default 45s, raise timeoutMs for builds.`,
      };
    case 'await_shell':
      return {
        ...spec,
        description: `Run or await shell on the deployment Host machine (${platformLabel}) with extended polling.`,
      };
    case 'box_read_file':
      return { ...spec, description: `Read UTF-8 text content from a file ${wsHint}.` };
    case 'box_write_file':
      return { ...spec, description: `Write UTF-8 text content to a file ${wsHint}.` };
    case 'box_edit_file':
      return {
        ...spec,
        description: `Replace exact UTF-8 text ${wsHint}. Prefer over box_write_file for edits.`,
      };
    case 'box_glob':
      return { ...spec, description: `Find files matching a glob pattern under a directory ${wsHint} (e.g. "**/*.ts").` };
    case 'box_grep':
      return { ...spec, description: `Search file contents ${wsHint} using an extended regular expression.` };
    case 'box_list_files':
      return { ...spec, description: `List files and directories ${wsHint}.` };
    case 'box_mkdir':
      return { ...spec, description: `Create a directory ${wsHint}.` };
    case 'send_file':
      return cloneWithPathDesc(
        'Send a file from the Host workspace or agent storage to chat.',
        '/workspace, allowed Host path or current agent attachment.',
      );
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
export const BOX_MUTATING_TOOLS = new Set(['box_exec', 'await_shell', 'box_write_file', 'box_edit_file', 'box_apply_patch', 'box_mkdir']);
export const BOX_READ_ONLY_TOOLS = new Set([
  'box_list_files',
  'box_read_file',
  'box_glob',
  'box_grep',
  'box_screenshot',
  'send_file',
  'box_send_file',
]);
export const BOX_POLICY_EXTRA_TOOLS = new Set([
  'CopyToBox',
  'CopyFromBox',
  'box_browser_navigate',
  'box_browser_snapshot',
  'box_browser_act',
  'box_browser_eval',
  'box_browser_tabs',
  'box_browser_console',
  'oasis_browse',
  'oasis_act',
  'oasis_print_pdf',
  'oasis_render_png',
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
