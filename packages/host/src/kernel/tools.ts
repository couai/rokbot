import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  BoxdClient,
  type BoxClientLike,
  type BoxManager,
  type ResolvedExecutionCapabilities,
} from '../box/client.js';
import { HOST_LOCAL_COMPUTER_ID } from '../box/host-cua-driver.js';
import { HostLocalBoxClient, sanitizeHostChildEnv } from '../box/host-local-box.js';
import { detectHostSecretScanCommand, resolveHostSandboxMode, wrapCommandWithOsSandbox } from '../box/os-sandbox.js';
import { CUA_DRIVER_TOOLS } from '../connectors/catalog.js';
import type { ConnectorsManager } from '../connectors/manager.js';
import { getPluginEngine } from '../plugins/engine.js';
import {
  generateMediaImageWithResult,
  generateMediaVideoWithResult,
  isTtsConfigured,
  readSpeechConfig,
  readVoiceConfig,
  runWebFetch,
  runWebSearch,
  synthesizeSpeechDirect,
  synthesizeSpeechFromConfigWithResult,
  transcribeAudioDirect,
} from '../server/external-services.js';
import type { TolerantTranscriptEntry } from '@rokbot/protocol';
import { estimateMp3DurationMs, stripMarkdownForSpeech, synthesizeSpeechAudio } from '../server/voice.js';
import { resolveLocalToolPermission, type HostDatabase } from '../storage/db.js';
import { getDecryptedEnvForAgent } from '../server/r24-routes.js';
import { mimeForFilename, readImageDimensions } from '../server/attachments.js';
import { compileCanvasTsx } from '../server/canvas-compiler.js';
import { extractDocumentText } from '../util/doc-extract.js';
import { sha256Hex, uuid } from '../util/ids.js';
import { fetchWithTransientRetry } from '../util/fetch-retry.js';
import { scrubSecrets } from '../util/vault-crypto.js';
import { generateArtisticAvatarPng, makeDemoPng } from '../util/png.js';
import type { CuaRelay } from './cua-relay.js';
import {
  COMPUTER_DRIVER_TOOL_NAME,
  COMPUTER_DRIVER_TOOL_SPEC,
  hasSafetyConfirmationRequest,
  isAnyComputerControlToolName,
  mapComputerWindowOperation,
  NATIVE_COMPUTER_TOOLS,
  resolveNormalizedCoordinates,
  translateNativeStepToLegacyCua,
} from './computer-tools.js';
import { runBoxBrowserAction, validateBrowserUrl, validateUploadPaths } from './box-browser.js';
import { DeferredInteractionPauseError, READ_ONLY_CONCURRENT_TOOLS } from './engine/tool-framework.js';
import type { BackgroundJobManager, PersistentShellTracker } from './engine/background-jobs.js';
import { searchDeferredTools } from './engine/deferred-tools.js';
import { FRONTDESK_ON_DEMAND_TOOLS, FRONTDESK_SLIM_TOOLS } from './engine/frontdesk-triage.js';
import { DEFAULT_GOAL_MAX_ROUNDS, HARD_GOAL_MAX_ROUNDS, type GoalMode } from './engine/goal-driver.js';
import { HybridMemoryEngine } from './engine/memory-engine.js';
import type { MemoryExtractionController } from './engine/memory-extractor.js';
import type { PlanModeManager } from './engine/plan-mode.js';
import type { ToolSpillStore } from './engine/tool-spill.js';
import type { WorkingStateProjector } from './engine/working-state.js';
import {
  capturePreWriteSnapshot,
  type FileObservationGuard,
  readCurrentFileState,
  rollbackSnapshotsForRequests,
  sha256Buffer,
} from './engine/fs-guard.js';
import {
  createCooperativeToolSignal,
  raceWithAbort,
  resolveToolTimeoutMs,
} from './engine/tool-timeout-policy.js';
import type { WorkflowResult, WorkflowSpec } from './engine/workflow-engine.js';
import { isOasisAvailable, runOasisAction } from './oasis-browser.js';
import { resolveEffectiveProactiveCallEnabled } from './proactive.js';
import { compileVmprintPdf, type VmprintMargins, type VmprintPageSize, type VmprintPreset } from './vmprint-doc.js';
import { registerToolHints } from './engine/tool-hints.js';
import type { PromptRole } from './prompt-assembler.js';
import { stripThinkTagBlocks } from './providers/think-tag-filter.js';
import type { FetchLike, ToolSpec } from './providers/types.js';
import { isValidCron, type AutomationScheduler } from './scheduler.js';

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

const BOX_UNCONFIGURED_MSG = 'Cloud computer (boxd) is not configured — set ROKBOT_BOX_EXEC_URL';
const BOX_DISABLED_MSG =
  'Cloud Box is disabled on this Host (boxMode=none). Switch to host or remote mode in Admin Console or ROKBOT_BOX_MODE.';
const BOX_BROWSER_TOOLS = new Set([
  'box_browser_navigate',
  'box_browser_snapshot',
  'box_browser_act',
  'box_browser_eval',
  'box_browser_tabs',
  'box_browser_console',
]);
const BOX_GUI_TOOLS = new Set(['box_screenshot', 'box_gui_action']);
const BOX_VNC_TOOLS = new Set(['box_request_takeover']);
const BOX_DISABLED_TOOLS = new Set([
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

function adaptToolSpecForExecutionEnv(spec: ToolSpec, caps: ResolvedExecutionCapabilities): ToolSpec {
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
  const wsHint = `on the deployment Host workspace (${wsRoot}, alias /workspace)`;

  switch (spec.name) {
    case 'box_exec':
      return {
        ...spec,
        description: `Execute a shell command directly on the deployment Host machine (${platformLabel}; workspace: ${wsRoot}, alias /workspace). Not an isolated container.`,
      };
    case 'await_shell':
      return {
        ...spec,
        description: `Execute or wait for completion of a shell command directly on the deployment Host machine (${platformLabel}) with extended polling budget.`,
      };
    case 'box_read_file':
      return { ...spec, description: `Read UTF-8 text content from a file ${wsHint}.` };
    case 'box_write_file':
      return { ...spec, description: `Write UTF-8 text content to a file ${wsHint}.` };
    case 'box_edit_file':
      return {
        ...spec,
        description: `Perform a surgical exact-string replacement inside an existing UTF-8 file ${wsHint}. Prefer this over box_write_file when editing existing files.`,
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
        'Deliver an image, chart, PDF, document, or file from the Host workspace (/workspace or allowed Host path) or agent storage directly into the user chat.',
        'File path inside the Host workspace (/workspace/...) or current agent attachment storage.',
      );
    case 'box_send_file':
      return {
        ...spec,
        description: 'Alias of send_file: deliver a generated image or file from the Host workspace (/workspace) directly into the user chat.',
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
const BOX_MUTATING_TOOLS = new Set(['box_exec', 'await_shell', 'box_write_file', 'box_edit_file', 'box_apply_patch', 'box_mkdir']);
const BOX_READ_ONLY_TOOLS = new Set([
  'box_list_files',
  'box_read_file',
  'box_glob',
  'box_grep',
  'box_screenshot',
  'send_file',
  'box_send_file',
]);
const BOX_POLICY_EXTRA_TOOLS = new Set([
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

export const KERNEL_TOOL_SPECS: ToolSpec[] = [
  {
    name: 'demo_calculator',
    description: 'Safely evaluate a basic arithmetic expression (+, -, *, /, parentheses).',
    parameters: {
      type: 'object',
      properties: {
        expression: { type: 'string' },
        label: { type: 'string' },
      },
      required: ['expression'],
    },
  },
  {
    name: 'box_exec',
    description:
      'Execute a shell command inside the agent cloud computer (boxd) or host workspace. Default timeout is 45s (pass explicit `timeoutMs` for long builds/tests — macOS has no GNU `timeout` command). Avoid bare recursive `grep -r` over large directories (prefer `box_grep`, `rg`, or scoped paths). Pass `sessionId` to persist cwd/env across calls, or `background=true` to run asynchronously as a managed background job.',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string' },
        cwd: { type: 'string' },
        timeoutMs: { type: 'number' },
        sessionId: { type: 'string', description: 'Optional persistent shell session ID preserving cwd and exported env vars across calls.' },
        resetSession: { type: 'boolean', description: 'Reset the specified persistent shell session before running.' },
        background: { type: 'boolean', description: 'Run command in background as a managed job (host/local mode) and inspect via ReadBackgroundJob.' },
      },
      required: ['command'],
    },
  },
  {
    name: 'box_read_file',
    description: 'Read UTF-8 text content from a file inside the agent cloud computer.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        offset: { type: 'number' },
        length: { type: 'number' },
      },
      required: ['path'],
    },
  },
  {
    name: 'box_write_file',
    description: 'Write UTF-8 text content to a file inside the agent cloud computer.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        content: { type: 'string' },
        mkdirs: { type: 'boolean' },
      },
      required: ['path', 'content'],
    },
  },
  {
    name: 'box_list_files',
    description: 'List files and directories inside the agent cloud computer.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        hidden: { type: 'boolean' },
      },
      required: ['path'],
    },
  },
  {
    name: 'box_mkdir',
    description: 'Create a directory inside the agent cloud computer.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string' },
      },
      required: ['path'],
    },
  },
  {
    name: 'box_screenshot',
    description:
      'Capture a screenshot from the cloud computer display and automatically attach it to your multimodal visual context (even when shareToChat=false). Inspect directly with vision instead of running OCR. Set shareToChat=true ONLY if the user explicitly asked to see the desktop screenshot.',
    parameters: {
      type: 'object',
      properties: {
        format: { type: 'string', enum: ['png', 'jpeg'] },
        scale: { type: 'number' },
        shareToChat: { type: 'boolean' },
      },
    },
  },
  {
    name: 'send_file',
    description:
      'Deliver an image, chart, PDF, document, or file from the cloud computer (/workspace or /home/box) directly into the user chat.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Absolute file path inside cloud computer, e.g. /workspace/weather.png' },
        caption: { type: 'string', description: 'Optional short caption shown with the attachment' },
        fileName: { type: 'string', description: 'Optional override display file name' },
      },
      required: ['path'],
    },
  },
  {
    name: 'box_send_file',
    description:
      'Alias of send_file: deliver a generated image or file from the cloud computer directly into the user chat.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        caption: { type: 'string' },
        fileName: { type: 'string' },
      },
      required: ['path'],
    },
  },
  {
    name: 'box_gui_action',
    description:
      'Perform one GUI action or a batch of sequential actions (actions[]) inside the computer display. When actions[] is passed, executes them in one round-trip, waits briefly for UI settle, and automatically attaches a fresh screenshot (captureAfter=true by default for batches). For scroll, negative deltaY scrolls DOWN and positive deltaY scrolls UP (or pass direction: "down"|"up"|"left"|"right" with amount).',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [
            'screen',
            'windows',
            'active_window',
            'focus_window',
            'ui_tree',
            'launch_app',
            'move',
            'click',
            'double_click',
            'right_click',
            'drag',
            'scroll',
            'type',
            'key',
            'hotkey',
            'wait',
            'clipboard_read',
            'clipboard_write',
            'open_url',
          ],
        },
        actions: {
          type: 'array',
          description: 'Optional ordered batch of 1–20 GUI actions to run before returning a post-action screenshot.',
          items: {
            type: 'object',
            properties: {
              action: { type: 'string' },
              windowId: { type: 'string' },
              appName: { type: 'string' },
              title: { type: 'string' },
              x: { type: 'number' },
              y: { type: 'number' },
              fromX: { type: 'number' },
              fromY: { type: 'number' },
              toX: { type: 'number' },
              toY: { type: 'number' },
              button: { type: 'string', enum: ['left', 'right', 'middle'] },
              count: { type: 'number' },
              dx: { type: 'number' },
              dy: { type: 'number' },
              deltaX: { type: 'number' },
              deltaY: { type: 'number' },
              direction: { type: 'string', enum: ['up', 'down', 'left', 'right'] },
              amount: { type: 'number' },
              durationMs: { type: 'number' },
              text: { type: 'string' },
              delayMs: { type: 'number' },
              keys: { type: 'array', items: { type: 'string' } },
              coordinateSpace: { type: 'string', enum: ['logical', 'normalized'] },
            },
            required: ['action'],
          },
        },
        coordinateSpace: { type: 'string', enum: ['logical', 'normalized'] },
        captureAfter: { type: 'boolean', description: 'Capture a screenshot after running actions (default true for batches, false for single legacy action).' },
        format: { type: 'string', enum: ['jpeg', 'png'], description: 'Post-action screenshot format (default "jpeg").' },
        quality: { type: 'number', description: 'JPEG quality (10–100, default 80).' },
        settleMs: { type: 'number', description: 'Short UI settle wait before screenshot (default 120ms).' },
        direction: { type: 'string', enum: ['up', 'down', 'left', 'right'] },
        amount: { type: 'number' },
        windowId: { type: 'string' },
        appName: { type: 'string' },
        title: { type: 'string' },
        x: { type: 'number' },
        y: { type: 'number' },
        fromX: { type: 'number' },
        fromY: { type: 'number' },
        toX: { type: 'number' },
        toY: { type: 'number' },
        button: { type: 'string', enum: ['left', 'right', 'middle'] },
        count: { type: 'number' },
        dx: { type: 'number' },
        dy: { type: 'number' },
        durationMs: { type: 'number' },
        text: { type: 'string' },
        delayMs: { type: 'number' },
        keys: { type: 'array', items: { type: 'string' } },
        allowDangerous: { type: 'boolean' },
        maxDepth: { type: 'number' },
        maxNodes: { type: 'number' },
        url: { type: 'string' },
      },
    },
  },
  {
    name: 'box_request_takeover',
    description:
      'Request the user to take over the cloud computer desktop via live noVNC (e.g. for login, 2FA, or CAPTCHA).',
    parameters: {
      type: 'object',
      properties: {
        reason: { type: 'string' },
      },
      required: ['reason'],
    },
  },
  {
    name: 'library_list',
    description: 'List files stored in the agent library.',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'ListAttachments',
    description:
      'List recent uploaded or generated file/audio/image/video attachments in this conversation along with their exact paths, MIME types, sizes, and timestamps. Use this to recover file paths for TranscribeAudio, doc_extract_text, CopyToBox, or UpdateAvatar across turns.',
    parameters: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: 'Max attachments to return (default 20, max 50).' },
        kind: {
          type: 'string',
          enum: ['all', 'audio', 'image', 'video', 'document'],
          description: 'Filter attachments by media kind (default "all").',
        },
      },
    },
  },
  {
    name: 'generate_demo_image',
    description: 'Generate a PNG preview image attachment in the agent workspace.',
    parameters: {
      type: 'object',
      properties: {
        fileName: { type: 'string' },
        caption: { type: 'string' },
      },
    },
  },
  {
    name: 'emit_widget',
    description:
      'Present an interactive choice card (single/multi-select, optional custom input, or multi-step choices) and pause for the user to respond.',
    parameters: {
      type: 'object',
      properties: {
        prompt: { type: 'string' },
        helpText: { type: 'string' },
        description: { type: 'string' },
        multiSelect: { type: 'boolean' },
        allowCustom: { type: 'boolean' },
        options: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              label: { type: 'string' },
              value: {},
              description: { type: 'string' },
            },
            required: ['label'],
          },
        },
        steps: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              prompt: { type: 'string' },
              helpText: { type: 'string' },
              multiSelect: { type: 'boolean' },
              allowCustom: { type: 'boolean' },
              options: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    id: { type: 'string' },
                    label: { type: 'string' },
                    value: {},
                    description: { type: 'string' },
                  },
                  required: ['label'],
                },
              },
            },
            required: ['prompt', 'options'],
          },
        },
      },
      required: ['prompt'],
    },
  },
  {
    name: 'emit_user_form',
    description:
      'Present a structured user form or choice card and pause until the user submits or dismisses it.',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        description: { type: 'string' },
        prompt: { type: 'string' },
        helpText: { type: 'string' },
        multiSelect: { type: 'boolean' },
        allowCustom: { type: 'boolean' },
        fields: {
          type: 'array',
          items: { type: 'object' },
        },
        options: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              label: { type: 'string' },
              value: {},
              description: { type: 'string' },
            },
            required: ['label'],
          },
        },
        steps: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              prompt: { type: 'string' },
              helpText: { type: 'string' },
              multiSelect: { type: 'boolean' },
              allowCustom: { type: 'boolean' },
              options: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    id: { type: 'string' },
                    label: { type: 'string' },
                    value: {},
                    description: { type: 'string' },
                  },
                  required: ['label'],
                },
              },
            },
            required: ['prompt', 'options'],
          },
        },
      },
    },
  },
  {
    name: 'message_agent',
    description:
      'Send a message to another Bot/agent (recording toAgent on sender and fromAgent on recipient) and optionally trigger a turn on the recipient. During a group turn, a message to another member is posted in the group as an @mention.',
    parameters: {
      type: 'object',
      properties: {
        toAgentId: { type: 'string', description: 'Target agent ID.' },
        targetAgentId: { type: 'string', description: 'Alias for toAgentId.' },
        toAgentName: { type: 'string', description: 'Target agent name if ID is unknown.' },
        message: { type: 'string', description: 'Message content to deliver to the target agent.' },
        content: { type: 'string', description: 'Alias for message.' },
        dispatchTurn: { type: 'boolean', description: 'Whether to run a response turn on the recipient agent (default true).' },
      },
      required: ['message'],
    },
  },
  {
    name: 'RecallMemory',
    description: 'Read persistent agent memory, shared user memory, archived notes, and optional external memory providers.',
    parameters: {
      type: 'object',
      properties: {
        scope: { type: 'string', enum: ['agent', 'user', 'all'] },
        query: { type: 'string' },
        includeArchived: { type: 'boolean', description: 'Include superseded or archived historical memories.' },
        category: { type: 'string', enum: ['profile', 'preference', 'feedback', 'project', 'fact', 'reference'] },
      },
    },
  },
  {
    name: 'UpdateMemory',
    description: 'Persist durable facts to agent memory or shared user memory.',
    parameters: {
      type: 'object',
      properties: {
        scope: { type: 'string', enum: ['agent', 'user'] },
        mode: { type: 'string', enum: ['replace', 'append'] },
        category: { type: 'string', enum: ['profile', 'preference', 'feedback', 'project', 'fact', 'reference'] },
        content: { type: 'string' },
      },
      required: ['content'],
    },
  },
  {
    name: 'ListTrackedTasks',
    description: 'List tracked tasks on this agent checklist.',
    parameters: {
      type: 'object',
      properties: {
        includeCompleted: { type: 'boolean' },
      },
    },
  },
  {
    name: 'CreateTrackedTasks',
    description: 'Create one or more tracked tasks for multi-step work.',
    parameters: {
      type: 'object',
      properties: {
        tasks: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              key: { type: 'string' },
              title: { type: 'string' },
              status: { type: 'string', enum: ['queued', 'in_progress', 'for_review', 'done', 'canceled'] },
              notes: { type: 'string' },
              pinned: { type: 'boolean' },
            },
            required: ['title'],
          },
        },
        title: { type: 'string' },
        key: { type: 'string' },
        status: { type: 'string' },
        notes: { type: 'string' },
      },
    },
  },
  {
    name: 'UpdateTrackedTasks',
    description: 'Update status, notes, or completion of tracked tasks.',
    parameters: {
      type: 'object',
      properties: {
        updates: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              key: { type: 'string' },
              title: { type: 'string' },
              status: { type: 'string', enum: ['queued', 'in_progress', 'for_review', 'done', 'canceled'] },
              notes: { type: 'string' },
              done: { type: 'boolean' },
              pinned: { type: 'boolean' },
            },
          },
        },
        id: { type: 'string' },
        key: { type: 'string' },
        status: { type: 'string' },
        notes: { type: 'string' },
        done: { type: 'boolean' },
      },
    },
  },
  {
    name: 'ListRoutines',
    description: 'List scheduled cron and webhook routines for this agent.',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'CreateRoutine',
    description:
      'Create a scheduled cron or webhook routine for this agent. Cron schedules default to the user configured timeZone unless timeZone is specified.',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        triggerType: { type: 'string', enum: ['cron', 'webhook'] },
        cron: { type: 'string' },
        timeZone: { type: 'string', description: 'Optional IANA time zone (e.g. Asia/Shanghai, UTC).' },
        prompt: { type: 'string' },
        enabled: { type: 'boolean' },
      },
      required: ['name', 'prompt'],
    },
  },
  {
    name: 'UpdateRoutine',
    description: 'Update an existing scheduled routine.',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        name: { type: 'string' },
        triggerType: { type: 'string', enum: ['cron', 'webhook'] },
        cron: { type: 'string' },
        timeZone: { type: 'string', description: 'Optional IANA time zone (e.g. Asia/Shanghai, UTC).' },
        prompt: { type: 'string' },
        enabled: { type: 'boolean' },
      },
      required: ['id'],
    },
  },
  {
    name: 'WebSearch',
    description: 'Search the web using configured search services and return grounded citations.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        maxResults: { type: 'number' },
      },
      required: ['query'],
    },
  },
  {
    name: 'WebFetch',
    description: 'Fetch a public http/https webpage and extract clean readable text.',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string' },
        maxChars: { type: 'number' },
      },
      required: ['url'],
    },
  },
  {
    name: 'GenerateImage',
    description: 'Generate an image from a text prompt and attach it in chat.',
    parameters: {
      type: 'object',
      properties: {
        prompt: { type: 'string' },
        size: { type: 'string' },
        fileName: { type: 'string' },
        caption: { type: 'string' },
      },
      required: ['prompt'],
    },
  },
  {
    name: 'GenerateVideo',
    description: 'Generate a video from a text prompt using the configured video generation model (e.g. OpenRouter Veo / Seedance).',
    parameters: {
      type: 'object',
      properties: {
        prompt: { type: 'string' },
        duration: { type: 'number' },
        resolution: { type: 'string' },
        aspectRatio: { type: 'string' },
        generateAudio: { type: 'boolean' },
      },
      required: ['prompt'],
    },
  },
  {
    name: 'SendVoiceNote',
    description:
      'Synthesize spoken audio using the configured TTS service and send an inline playable voice note (语音条 / voice memo) directly into the current chat. Keep text natural and conversational (plain speech, no markdown). Returns `durationMs` and `latencyMs` (TTS synthesis latency in ms).',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'Spoken text to synthesize into the voice note (plain conversational speech, max 4000 chars).' },
        voice: { type: 'string', description: 'Optional TTS voice ID / reference ID override. Omit to use the bot default or global TTS voice.' },
        speed: { type: 'number', description: 'Optional playback speed multiplier (0.5 to 2.0).' },
      },
      required: ['text'],
    },
  },
  {
    name: 'TranscribeAudio',
    description:
      'Transcribe an audio or voice-note file inside agent storage into text using the configured STT (speech-to-text) provider in Voice & Media (/admin/#/media).',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Absolute path to the audio file inside current agent storage.' },
        language: { type: 'string', description: 'Optional BCP-47 / ISO-639-1 language hint (e.g. "zh", "en").' },
      },
      required: ['path'],
    },
  },
  {
    name: 'TransferVoiceCall',
    description:
      'Transfer the active live voice call from this bot to another teammate bot when a specialist should take over.',
    parameters: {
      type: 'object',
      properties: {
        toAgentId: { type: 'string', description: 'Target teammate bot ID.' },
        toAgentName: { type: 'string', description: 'Target teammate bot name (used when toAgentId is omitted).' },
        reason: { type: 'string', description: 'Short handoff reason.' },
      },
    },
  },
  {
    name: 'CallUser',
    description:
      'Proactively ring the user with an incoming voice call popup when a brief live phone call is genuinely better than a text message (urgent blocker, time-sensitive reminder, or important milestone requiring immediate confirmation). Only available when enabled in settings.',
    parameters: {
      type: 'object',
      properties: {
        reason: { type: 'string', description: 'Short reason shown on the incoming call popup (max 240 chars).' },
        openingLine: { type: 'string', description: 'First spoken sentence to say right after the user answers (plain natural speech, no markdown).' },
        urgent: { type: 'boolean', description: 'Mark the incoming call as urgent.' },
      },
      required: ['reason'],
    },
  },
  {
    name: 'SendToUser',
    description: 'Send a formatted message or visual card directly to the user in the current conversation.',
    parameters: {
      type: 'object',
      properties: {
        content: { type: 'string' },
        message: { type: 'string' },
        replyTo: { type: 'string', description: 'Optional transcript entry ID to quote-reply to.' },
        end_turn: {
          type: 'boolean',
          description: 'Set true when this message finishes your turn so no extra follow-up step runs.',
        },
      },
      required: ['content'],
    },
  },
  {
    name: 'ReactToMessage',
    description:
      'Add, remove, or toggle an emoji reaction (e.g. "👍", "❤️", "😂", "🔥", "🎉", "👏") on a message bubble in the current conversation. Omit entryId to react to the latest user message.',
    parameters: {
      type: 'object',
      properties: {
        emoji: { type: 'string', description: 'Emoji reaction (e.g. "👍", "❤️", "😂", "🔥", "🎉").' },
        entryId: { type: 'string', description: 'Optional target transcript entry ID. Omit to react to the latest user message.' },
        action: { type: 'string', enum: ['add', 'remove', 'toggle'], description: 'Reaction action (default "add").' },
      },
      required: ['emoji'],
    },
  },
  {
    name: 'CopyToBox',
    description: 'Copy an agent attachment or memory file from Host storage into the cloud computer /workspace.',
    parameters: {
      type: 'object',
      properties: {
        hostPath: { type: 'string' },
        boxPath: { type: 'string' },
      },
      required: ['hostPath'],
    },
  },
  {
    name: 'CopyFromBox',
    description: 'Copy a file from the cloud computer into the agent Host attachments.',
    parameters: {
      type: 'object',
      properties: {
        boxPath: { type: 'string' },
        fileName: { type: 'string' },
      },
      required: ['boxPath'],
    },
  },
  {
    name: 'Task',
    description:
      'Delegate a focused subtask to a nested subagent (generalPurpose, computerUse, browserUse, or automation). Defaults to foreground; set run_in_background=true to launch asynchronously.',
    parameters: {
      type: 'object',
      properties: {
        prompt: { type: 'string' },
        description: { type: 'string' },
        subagentType: { type: 'string', enum: ['generalPurpose', 'computerUse', 'browserUse', 'automation'] },
        maxSteps: { type: 'number' },
        run_in_background: { type: 'boolean' },
        fork: {
          type: 'boolean',
          description:
            'When true, inherit the parent conversation prefix, system prompt, model route, and tool schemas to reuse the warm KV prompt cache instead of starting cold.',
        },
        worktree: {
          type: 'boolean',
          description:
            'When true in a git workspace, run the subagent inside an isolated git worktree branch and return changedFiles/diffStat.',
        },
        bubbleApprovals: {
          type: 'boolean',
          description:
            'When true, bubble interactive approval requests to the parent conversation instead of returning an error.',
        },
      },
      required: ['prompt'],
    },
  },
  {
    name: 'render_card',
    description:
      'Render a structured interactive domain card (weather, calendar-event, finance-quote, finance-holdings, x-post, order-receipt, shipment, event-ticket, reservation, places, flights, hotels, draft-message, mcp-app, connector-auth) without pasting raw JSON in chat.',
    parameters: {
      type: 'object',
      properties: {
        cardType: { type: 'string' },
        title: { type: 'string' },
        subtitle: { type: 'string' },
        summary: { type: 'string' },
        data: { type: 'object' },
      },
      required: ['cardType', 'data'],
    },
  },
  {
    name: 'request_connector_auth',
    description:
      'Show an interactive in-chat authorization card asking the user to connect a third-party app (e.g. gmail, google-calendar, notion, slack, feishu, github, linear, jira, figma, telegram, stripe, hubspot, salesforce). Use whenever the user asks to connect an app or a tool needs account authorization.',
    parameters: {
      type: 'object',
      properties: {
        connectorId: { type: 'string', description: 'Catalog id or name of the app to connect (e.g. "notion", "google-calendar", "feishu").' },
        reason: { type: 'string', description: 'Brief explanation shown on the card for why authorization is requested.' },
        scopes: { type: 'array', items: { type: 'string' }, description: 'Optional requested scopes.' },
      },
      required: ['connectorId'],
    },
  },
  {
    name: 'ProposeSkillUpdate',
    description:
      'Propose a skill creation or edit into the user review queue so the user can inspect the diff and approve before applying.',
    parameters: {
      type: 'object',
      properties: {
        skillName: { type: 'string' },
        skillId: { type: 'string' },
        description: { type: 'string' },
        content: { type: 'string' },
        reason: { type: 'string' },
      },
      required: ['skillName', 'content'],
    },
  },
  {
    name: 'load_skill',
    description: 'Load full Markdown instructions for a cataloged skill on demand by skillId or name.',
    parameters: {
      type: 'object',
      properties: {
        skillId: { type: 'string' },
        name: { type: 'string' },
      },
    },
  },
  {
    name: 'vault_list_secrets',
    description: 'List metadata (names, scopes, envVarName) for secrets stored in Vault without revealing secret plaintext.',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'vault_get_secret_meta',
    description: 'Inspect metadata for a named Vault secret without returning its plaintext value.',
    parameters: {
      type: 'object',
      properties: { name: { type: 'string' } },
      required: ['name'],
    },
  },
  {
    name: 'canvas_create',
    description: 'Create an interactive HTML or React TSX Canvas artifact and return its appUrl and canvasUrl.',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        html: { type: 'string' },
        sourceTsx: { type: 'string' },
        visibility: { type: 'string', enum: ['private', 'public'] },
      },
      required: ['title'],
    },
  },
  {
    name: 'canvas_update',
    description: 'Update an existing Canvas artifact title, HTML, TSX source, or visibility.',
    parameters: {
      type: 'object',
      properties: {
        canvasId: { type: 'string' },
        title: { type: 'string' },
        html: { type: 'string' },
        sourceTsx: { type: 'string' },
        visibility: { type: 'string', enum: ['private', 'public'] },
      },
      required: ['canvasId'],
    },
  },
  {
    name: 'canvas_read',
    description: 'Read an existing Canvas artifact (title, html, sourceTsx, version, visibility) for the current bot.',
    parameters: {
      type: 'object',
      properties: {
        canvasId: { type: 'string' },
      },
      required: ['canvasId'],
    },
  },
  {
    name: 'canvas_list',
    description: 'List Canvas artifacts created by the current bot.',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'canvas_delete',
    description: 'Delete a Canvas artifact belonging to the current bot.',
    parameters: {
      type: 'object',
      properties: {
        canvasId: { type: 'string', description: 'Canvas ID to delete.' },
      },
      required: ['canvasId'],
    },
  },
  {
    name: 'ListPlugins',
    description: 'List installed RokBot plugins (and optionally browse marketplace plugins).',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Optional search query for marketplace lookup.' },
        includeMarketplace: { type: 'boolean', description: 'Include available marketplace plugins (default false).' },
      },
    },
  },
  {
    name: 'ManagePlugin',
    description:
      'Enable, disable, reload, install, or uninstall a RokBot plugin (admin role required). Optionally updates plugin config.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['enable', 'disable', 'reload', 'install', 'uninstall'] },
        pluginId: { type: 'string', description: 'Target plugin ID (e.g. "agy-remote").' },
        config: { type: 'object', description: 'Optional plugin config patch to apply.' },
      },
      required: ['action', 'pluginId'],
    },
  },
  {
    name: 'notes_list',
    description: 'Legacy alias of ListNotes: list saved Library documents/notes for the current bot.',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'notes_save',
    description: 'Legacy alias of WriteNote: create or update a persistent Library document/note for the current bot.',
    parameters: {
      type: 'object',
      properties: {
        docId: { type: 'string' },
        title: { type: 'string' },
        content: { type: 'string' },
        format: { type: 'string' },
      },
      required: ['title', 'content'],
    },
  },
  {
    name: 'doc_extract_text',
    description: 'Extract readable UTF-8 text from .docx, .xlsx, .pptx, .pdf, or text attachments in agent storage.',
    parameters: {
      type: 'object',
      properties: { path: { type: 'string' }, maxChars: { type: 'number' } },
      required: ['path'],
    },
  },
  {
    name: 'search_transcripts',
    description: 'Full-text FTS5 search over accessible bot conversation transcripts.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        agentId: { type: 'string' },
        limit: { type: 'number' },
      },
      required: ['query'],
    },
  },
  {
    name: 'spawn_subagent',
    description: 'Launch an asynchronous subagent background task and track its taskId.',
    parameters: {
      type: 'object',
      properties: {
        prompt: { type: 'string' },
        description: { type: 'string' },
        subagentType: { type: 'string', enum: ['generalPurpose', 'computerUse', 'browserUse', 'automation'] },
        fork: {
          type: 'boolean',
          description:
            'When true, inherit the parent conversation prefix, system prompt, model route, and tool schemas to reuse the warm KV prompt cache instead of starting cold.',
        },
        worktree: {
          type: 'boolean',
          description:
            'When true in a git workspace, run the subagent inside an isolated git worktree branch.',
        },
        bubbleApprovals: {
          type: 'boolean',
          description:
            'When true, bubble interactive approval requests to the parent conversation instead of returning an error. Defaults to true for background dispatch.',
        },
      },
      required: ['prompt'],
    },
  },
  {
    name: 'message_subagent',
    description:
      'Send a follow-up message to a subagent (works both for running subagents via live steering and for completed durable subagent sessions via resume).',
    parameters: {
      type: 'object',
      properties: {
        subagentId: { type: 'string' },
        message: { type: 'string' },
        awaitResult: { type: 'boolean', description: 'Wait for resumed/running subagent completion before returning.' },
        timeoutMs: { type: 'number' },
        bubbleApprovals: {
          type: 'boolean',
          description: 'When true, bubble interactive approval requests to the parent conversation.',
        },
      },
      required: ['subagentId', 'message'],
    },
  },
  {
    name: 'TeamTasks',
    description:
      'Shared multi-agent task board for coordinating work between the parent agent and subagents (create, list, claim with CAS, complete, block). ONLY use for complex multi-agent engineering/research collaborations when explicitly requested or warranted. NEVER use for casual chat, simple questions, or quick single-turn edits.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['create', 'list', 'claim', 'complete', 'block'] },
        taskId: { type: 'string' },
        title: { type: 'string' },
        description: { type: 'string' },
        dependsOn: { type: 'array', items: { type: 'string' } },
        result: { type: 'string' },
        ownerId: { type: 'string' },
        expectedVersion: { type: 'number' },
      },
      required: ['action'],
    },
  },
  {
    name: 'ReadSpilledOutput',
    description:
      'Read or grep an oversized tool output that was spilled to disk to preserve context and prompt cache.',
    parameters: {
      type: 'object',
      properties: {
        spillId: { type: 'string' },
        offset: { type: 'number', description: '1-indexed starting line number (default 1).' },
        limit: { type: 'number', description: 'Max lines/matches to return (default 200, max 500).' },
        grep: { type: 'string', description: 'Optional regex or substring filter.' },
        caseInsensitive: { type: 'boolean' },
      },
      required: ['spillId'],
    },
  },
  {
    name: 'ToolSearch',
    description:
      'Search and activate deferred tool schemas (MCP, plugin, or infrequent built-in tools) so they become available with full parameter definitions.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        names: { type: 'array', items: { type: 'string' } },
        limit: { type: 'number' },
      },
    },
  },
  {
    name: 'ManagePlan',
    description:
      'Manage first-class Plan Mode (enter read-only exploration, update plan text, submit for review, approve, reject, exit, or inspect status). ONLY use when the user explicitly asks to plan first or for complex multi-file architectural changes. NEVER use for casual chat, simple questions, or quick single-turn edits.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['enter', 'update', 'submit', 'approve', 'reject', 'exit', 'status'] },
        title: { type: 'string' },
        content: { type: 'string' },
        feedback: { type: 'string' },
      },
      required: ['action'],
    },
  },
  {
    name: 'ManageGoal',
    description:
      'Manage a durable long-horizon completion goal for this conversation (supports same-session autonomous rounds or Ralph fresh-worker iteration with CAS versioning and circuit breakers). ONLY use for long-running/overnight tasks or when the user explicitly requests autonomous goal tracking. NEVER use for casual chat, simple questions, or quick single-turn edits.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['create', 'update', 'pause', 'resume', 'complete', 'block', 'clear', 'status'] },
        objective: { type: 'string' },
        acceptanceCriteria: { type: 'string' },
        mode: { type: 'string', enum: ['same_session', 'ralph_fresh'] },
        maxRounds: { type: 'number' },
        maxTokenBudget: { type: 'number' },
        reason: { type: 'string' },
        expectedVersion: { type: 'number' },
      },
      required: ['action'],
    },
  },
  {
    name: 'RunRalphLoop',
    description:
      'Run a foreground sequence of fresh-context worker rounds toward one immutable objective, passing only the previous handoff and structured workspace state. ONLY use for complex multi-round engineering/research objectives when explicitly requested. NEVER use for casual chat or simple single-turn tasks.',
    parameters: {
      type: 'object',
      properties: {
        objective: { type: 'string' },
        acceptanceCriteria: { type: 'string' },
        maxRounds: { type: 'number' },
        maxTokenBudget: { type: 'number' },
      },
      required: ['objective'],
    },
  },
  {
    name: 'ListBackgroundJobs',
    description: 'List managed background shell jobs started in this conversation.',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'ReadBackgroundJob',
    description: 'Read buffered output (tail, line slice, or grep) of a managed background shell job.',
    parameters: {
      type: 'object',
      properties: {
        jobId: { type: 'string' },
        tailLines: { type: 'number' },
        offset: { type: 'number' },
        limit: { type: 'number' },
        grep: { type: 'string' },
      },
      required: ['jobId'],
    },
  },
  {
    name: 'StopBackgroundJob',
    description: 'Terminate a running managed background shell job.',
    parameters: {
      type: 'object',
      properties: {
        jobId: { type: 'string' },
      },
      required: ['jobId'],
    },
  },
  {
    name: 'RunWorkflow',
    description:
      'Run a declarative multi-agent DAG workflow (subagent, parallel fan-out with {{item}}, reduce with {{steps.<id>}}). ONLY use for complex multi-step fan-out/reduce workflows when explicitly requested. NEVER use for casual chat or single-turn questions.',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        failFast: { type: 'boolean' },
        steps: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              kind: { type: 'string', enum: ['subagent', 'parallel', 'reduce'] },
              prompt: { type: 'string' },
              items: { type: 'array', items: { type: 'string' } },
              subagentType: { type: 'string' },
              maxSteps: { type: 'number' },
              dependsOn: { type: 'array', items: { type: 'string' } },
              maxConcurrency: { type: 'number' },
            },
            required: ['id', 'kind', 'prompt'],
          },
        },
      },
      required: ['steps'],
    },
  },
  {
    name: 'McpListResources',
    description: 'List MCP resources exposed by an enabled connector.',
    parameters: {
      type: 'object',
      properties: {
        connectorId: { type: 'string' },
      },
      required: ['connectorId'],
    },
  },
  {
    name: 'McpReadResource',
    description: 'Read a specific MCP resource URI from an enabled connector.',
    parameters: {
      type: 'object',
      properties: {
        connectorId: { type: 'string' },
        uri: { type: 'string' },
      },
      required: ['connectorId', 'uri'],
    },
  },
  {
    name: 'McpListPrompts',
    description: 'List reusable MCP prompt templates exposed by an enabled connector.',
    parameters: {
      type: 'object',
      properties: {
        connectorId: { type: 'string' },
      },
      required: ['connectorId'],
    },
  },
  {
    name: 'wake_parent',
    description: 'Deliver a completion summary or blocker update back to a parent conversation.',
    parameters: {
      type: 'object',
      properties: {
        parentAgentId: { type: 'string' },
        summary: { type: 'string' },
      },
      required: ['parentAgentId', 'summary'],
    },
  },
  {
    name: 'group_broadcast_note',
    description: 'Append a coordination note to group workspace memory or trigger follow-up group context.',
    parameters: {
      type: 'object',
      properties: { note: { type: 'string' } },
      required: ['note'],
    },
  },
  {
    name: 'proactive_schedule_hint',
    description: 'Update proactive outreach promptHint or schedule note for this bot.',
    parameters: {
      type: 'object',
      properties: {
        promptHint: { type: 'string' },
        enabled: { type: 'boolean' },
      },
      required: ['promptHint'],
    },
  },
  {
    name: 'await_shell',
    description: 'Execute or wait for completion of a shell command with extended polling budget.',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string' },
        cwd: { type: 'string' },
        timeoutMs: { type: 'number' },
      },
      required: ['command'],
    },
  },
  {
    name: 'await_subagent',
    description: 'Wait for a background subagent to settle and return its final outcome.',
    parameters: {
      type: 'object',
      properties: {
        subagentId: { type: 'string' },
        timeoutMs: { type: 'number' },
      },
      required: ['subagentId'],
    },
  },
  {
    name: 'steer_subagent',
    description: 'Queue a steering instruction to be delivered to a running background subagent on its next step.',
    parameters: {
      type: 'object',
      properties: {
        subagentId: { type: 'string' },
        message: { type: 'string' },
      },
      required: ['subagentId', 'message'],
    },
  },
  {
    name: 'stop_subagent',
    description: 'Abort a running background subagent.',
    parameters: {
      type: 'object',
      properties: {
        subagentId: { type: 'string' },
        reason: { type: 'string' },
      },
      required: ['subagentId'],
    },
  },
  {
    name: 'list_subagents',
    description: 'List active and recent subagents spawned by this bot.',
    parameters: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'DispatchWorkerTask',
    description:
      'Delegate execution work (shell/code edits, tests, builds, desktop/browser control, external account/forum lookups, or multi-step research) to a background worker sub-thread so the main conversation stays fast and responsive. Multiple independent tasks can be dispatched concurrently in parallel. In Dual-Brain Frontdesk mode this always runs asynchronously in background — reply briefly in the same step and end your turn immediately (workers wake you automatically when done).',
    parameters: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'Concrete task brief for the worker.' },
        subagentType: { type: 'string', enum: ['generalPurpose', 'computerUse', 'browserUse', 'automation'] },
        fork: { type: 'boolean', description: 'Reuse parent KV prompt cache by inheriting conversation prefix.' },
        worktree: { type: 'boolean', description: 'Run inside an isolated git worktree branch (bypasses workspace write lock).' },
        background: { type: 'boolean', description: 'Run asynchronously in background (default true; always forced true in Dual-Brain Frontdesk mode).' },
        reuseSticky: { type: 'boolean', description: 'Resume the recent sticky worker for this conversation when available.' },
        maxSteps: { type: 'number' },
        bubbleApprovals: {
          type: 'boolean',
          description: 'When true, interactive approval requests raise a card in the conversation instead of failing the tool. Defaults to true for background workers.',
        },
      },
      required: ['prompt'],
    },
  },
  {
    name: 'CheckWorkerStatus',
    description: 'Check live status, active activity, elapsed time, and recent steps of running or recent worker tasks.',
    parameters: {
      type: 'object',
      properties: {
        subagentId: { type: 'string', description: 'Optional specific worker/subagent ID.' },
      },
    },
  },
  {
    name: 'MessageWorker',
    description:
      'Asynchronously steer a running worker or resume the latest sticky worker for this conversation with NEW follow-up instructions. NEVER call this right after DispatchWorkerTask to wait on it or say "继续" — workers wake the parent automatically when done.',
    parameters: {
      type: 'object',
      properties: {
        subagentId: { type: 'string', description: 'Optional worker ID; defaults to the latest sticky worker.' },
        message: { type: 'string', description: 'Follow-up instruction for the worker.' },
        awaitResult: { type: 'boolean', description: 'Ignored in Dual-Brain Frontdesk mode (always asynchronous).' },
        timeoutMs: { type: 'number' },
        bubbleApprovals: {
          type: 'boolean',
          description: 'When true, interactive approval requests raise a card in the conversation instead of failing the tool.',
        },
      },
      required: ['message'],
    },
  },
  {
    name: 'CancelWorker',
    description: 'Cancel a running worker (or the active worker for this conversation when subagentId is omitted).',
    parameters: {
      type: 'object',
      properties: {
        subagentId: { type: 'string' },
        reason: { type: 'string' },
      },
    },
  },
  // Bot team management tools (local-state-tools.mjs parity)
  {
    name: 'ListAgents',
    description: 'List all bots and group chats accessible to the current user (id, name, title, description, isGroup, memberIds).',
    parameters: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'CreateAgent',
    description:
      'Create a new teammate bot in RokBot for the user. Use this directly whenever the user asks to create a new bot/assistant in their workspace.',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Display name of the new bot.' },
        title: { type: 'string', description: 'Optional short role/title.' },
        description: { type: 'string', description: 'Optional task description or persona summary.' },
        instructions: { type: 'string', description: 'Optional persistent system instructions for the bot.' },
        avatarShape: { type: 'string', description: 'Optional avatar shape (blob, cloud, hex, heart, star, tile).' },
        avatarColor: { type: 'string', description: 'Optional hex color for the avatar.' },
        avatarStyle: { type: 'string', description: 'Optional avatar style.' },
        kickstart: { type: 'boolean', description: 'Whether to start the new bot onboarding welcome turn automatically.' },
      },
      required: ['name'],
    },
  },
  {
    name: 'UpdateAgent',
    description: 'Update another accessible bot profile (name, title, description, instructions, avatar shape/color/style, voice).',
    parameters: {
      type: 'object',
      properties: {
        agentId: { type: 'string', description: 'Target bot ID (from ListAgents).' },
        name: { type: 'string' },
        title: { type: 'string' },
        description: { type: 'string' },
        instructions: { type: 'string' },
        avatarShape: { type: 'string' },
        avatarColor: { type: 'string' },
        avatarStyle: { type: 'string' },
        voiceId: { type: 'string', description: 'Default TTS voice ID or reference ID for this bot.' },
        voiceSpeed: { type: 'number', description: 'Default TTS speech speed (0.5 to 2.0).' },
        voiceLanguage: { type: 'string', description: 'Default voice language code (e.g. "zh-CN", "en-US").' },
      },
      required: ['agentId'],
    },
  },
  {
    name: 'DeleteAgent',
    description: 'Delete a non-primary bot owned by the current user. Refuses deleting the primary "main" bot.',
    parameters: {
      type: 'object',
      properties: {
        agentId: { type: 'string', description: 'Target bot ID to delete.' },
      },
      required: ['agentId'],
    },
  },
  // Bot self-management tools
  {
    name: 'UpdateProfile',
    description: 'Update this bot own profile (name, title, description, instructions, avatar shape/color/style, voice, notification/sidebar settings).',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        title: { type: 'string' },
        description: { type: 'string' },
        instructions: { type: 'string' },
        avatarShape: { type: 'string' },
        avatarColor: { type: 'string' },
        avatarStyle: { type: 'string' },
        voiceId: { type: 'string', description: 'Default TTS voice ID or reference ID for this bot.' },
        voiceSpeed: { type: 'number', description: 'Default TTS speech speed (0.5 to 2.0).' },
        voiceLanguage: { type: 'string', description: 'Default voice language code (e.g. "zh-CN", "en-US").' },
        notifyOnUpdatesEnabled: { type: 'boolean' },
        isHiddenFromSidebar: { type: 'boolean' },
      },
    },
  },
  {
    name: 'UpdateAvatar',
    description: 'Set this bot avatar image from a PNG, JPEG, or WebP file on the box (/workspace or /home/box) or agent attachment storage.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Absolute path to the image file.' },
      },
      required: ['path'],
    },
  },
  {
    name: 'UpdateSkill',
    description: 'Create or update a reusable skill saved directly on this bot.',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Existing skill ID to update; omit to create a new skill.' },
        name: { type: 'string', description: 'Short skill name.' },
        description: { type: 'string', description: 'Brief one-line summary shown in the skill catalog.' },
        content: { type: 'string', description: 'Full markdown instructions for the skill.' },
        body: { type: 'string', description: 'Alias for content.' },
      },
      required: ['name'],
    },
  },
  {
    name: 'DeleteSkill',
    description: 'Delete a skill belonging to this bot by its ID.',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Skill ID to delete.' },
      },
      required: ['id'],
    },
  },
  // Group chat orchestration tools (local-group-tools.mjs parity)
  {
    name: 'CreateGroupChat',
    description: 'Create a group chat room with 1 to 6 accessible teammate bots.',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Group chat name.' },
        description: { type: 'string', description: 'Optional room purpose/topic.' },
        memberAgentIds: {
          type: 'array',
          items: { type: 'string' },
          description: '1 to 6 non-group bot IDs from ListAgents.',
        },
      },
      required: ['name', 'memberAgentIds'],
    },
  },
  {
    name: 'ListGroupBots',
    description: 'List all group chats accessible to the current user along with their member bots.',
    parameters: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'ReadGroupChat',
    description: 'Read recent messages from a group chat room.',
    parameters: {
      type: 'object',
      properties: {
        groupId: { type: 'string', description: 'Group chat ID.' },
        limit: { type: 'number', description: 'Max recent messages to return (default 20, max 50).' },
      },
      required: ['groupId'],
    },
  },
  {
    name: 'PostToGroupChat',
    description: 'Post a message into a group chat room as this bot.',
    parameters: {
      type: 'object',
      properties: {
        groupId: { type: 'string', description: 'Group chat ID.' },
        message: { type: 'string', description: 'Message content to post.' },
        replyTo: { type: 'string', description: 'Optional transcript entry ID in the group chat to quote-reply to.' },
        triggerReplies: { type: 'boolean', description: 'Whether to wake group member bots to respond.' },
      },
      required: ['groupId', 'message'],
    },
  },
  {
    name: 'ManageGroupMembers',
    description: 'Add, remove, or replace members of an accessible group chat (1 to 6 non-group bots).',
    parameters: {
      type: 'object',
      properties: {
        groupId: { type: 'string', description: 'Group chat ID.' },
        action: { type: 'string', enum: ['add', 'remove', 'set'] },
        memberAgentIds: { type: 'array', items: { type: 'string' } },
      },
      required: ['groupId', 'action', 'memberAgentIds'],
    },
  },
  // Notes, routines & host system tools (local-notes/routine/system-tools.mjs parity)
  {
    name: 'ListNotes',
    description: 'List saved notes/documents for this conversation with previews and timestamps.',
    parameters: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'ReadNote',
    description: 'Read the full content of a saved note by docId or title.',
    parameters: {
      type: 'object',
      properties: {
        docId: { type: 'string' },
        title: { type: 'string' },
      },
    },
  },
  {
    name: 'WriteNote',
    description: 'Create or update a persistent note/document in this conversation library.',
    parameters: {
      type: 'object',
      properties: {
        docId: { type: 'string' },
        title: { type: 'string' },
        content: { type: 'string' },
        format: { type: 'string' },
      },
      required: ['title', 'content'],
    },
  },
  {
    name: 'SearchNotes',
    description: 'Search saved notes by keyword across titles and content.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        limit: { type: 'number' },
      },
      required: ['query'],
    },
  },
  {
    name: 'DeleteNote',
    description: 'Delete a saved note belonging to this conversation by docId.',
    parameters: {
      type: 'object',
      properties: {
        docId: { type: 'string' },
      },
      required: ['docId'],
    },
  },
  {
    name: 'DeleteRoutine',
    description: 'Delete a scheduled routine/automation on this bot by ID.',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string' },
      },
      required: ['id'],
    },
  },
  {
    name: 'SetRoutineEnabled',
    description: 'Pause or resume a scheduled routine/automation on this bot.',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        enabled: { type: 'boolean' },
      },
      required: ['id', 'enabled'],
    },
  },
  {
    name: 'InspectRoutineSchedule',
    description: 'Inspect schedule, enabled state, next run time, and last run status for routines on this bot.',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Optional single routine ID to inspect.' },
      },
    },
  },
  {
    name: 'HostSystemInfo',
    description: 'Return read-only, non-secret runtime metadata about this RokBot Host (platform, arch, uptime, box mode, timezone, active model).',
    parameters: {
      type: 'object',
      properties: {},
    },
  },
  // Precision code/file tools on the cloud computer (box)
  {
    name: 'box_edit_file',
    description:
      'Perform a surgical exact-string replacement inside an existing UTF-8 file on the box. Prefer this over box_write_file when editing existing files.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Absolute file path on the box.' },
        oldString: { type: 'string', description: 'Exact existing text to replace.' },
        newString: { type: 'string', description: 'Replacement text.' },
        replaceAll: { type: 'boolean', description: 'Replace all occurrences instead of requiring a unique match.' },
        expectedSha256: { type: 'string', description: 'Optional optimistic-lock sha256 hash of the expected current file.' },
        force: { type: 'boolean', description: 'Skip stale-observation / read-before-edit guard.' },
      },
      required: ['path', 'oldString', 'newString'],
    },
  },
  {
    name: 'box_apply_patch',
    description:
      'Atomically validate and apply multiple exact-string edits or file creations across one or more files on the box, rolling back if any write fails.',
    parameters: {
      type: 'object',
      properties: {
        edits: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              path: { type: 'string' },
              oldString: { type: 'string' },
              newString: { type: 'string' },
              replaceAll: { type: 'boolean' },
              createIfMissing: { type: 'boolean' },
              expectedSha256: { type: 'string' },
              force: { type: 'boolean' },
            },
            required: ['path', 'newString'],
          },
        },
      },
      required: ['edits'],
    },
  },
  {
    name: 'ListTurnFileChanges',
    description: 'List file snapshots recorded for recent mutating turns in this conversation.',
    parameters: {
      type: 'object',
      properties: {
        limit: { type: 'number' },
      },
    },
  },
  {
    name: 'RollbackTurnFiles',
    description: 'Rollback file changes recorded for specific turn requestId(s) using saved pre-write snapshots.',
    parameters: {
      type: 'object',
      properties: {
        requestIds: { type: 'array', items: { type: 'string' } },
      },
      required: ['requestIds'],
    },
  },
  {
    name: 'box_glob',
    description: 'Find files matching a glob pattern under a directory on the box (e.g. "**/*.ts").',
    parameters: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'Glob pattern relative to path.' },
        path: { type: 'string', description: 'Base directory (default "/workspace").' },
        maxResults: { type: 'number', description: 'Maximum paths to return (default 100, max 500).' },
      },
      required: ['pattern'],
    },
  },
  {
    name: 'box_grep',
    description: 'Search file contents on the box using an extended regular expression.',
    parameters: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'Extended regex pattern to match.' },
        path: { type: 'string', description: 'File or directory to search (default "/workspace").' },
        glob: { type: 'string', description: 'Optional filename filter glob (e.g. "*.ts").' },
        caseInsensitive: { type: 'boolean' },
        maxResults: { type: 'number', description: 'Maximum matching lines to return (default 100, max 300).' },
      },
      required: ['pattern'],
    },
  },
  {
    name: 'box_browser_navigate',
    description:
      'Open a URL (http/https/about:blank) or navigate history in the cloud computer Chromium browser via CDP and return title, URL, and text preview.',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Target URL for action="goto".' },
        action: { type: 'string', enum: ['goto', 'back', 'forward', 'reload'], description: 'Navigation action (default "goto").' },
        waitMs: { type: 'number', description: 'Extra settle wait in ms after load (default 600).' },
      },
    },
  },
  {
    name: 'box_browser_snapshot',
    description:
      'Capture the current cloud computer browser DOM text and numbered interactive element refs (`e1`, `e2`, ...) for reliable clicking and typing.',
    parameters: {
      type: 'object',
      properties: {
        maxTextChars: { type: 'number', description: 'Max visible body text chars (default 6000).' },
        maxElements: { type: 'number', description: 'Max interactive element refs (default 60).' },
      },
    },
  },
  {
    name: 'box_browser_act',
    description:
      'Interact with the cloud computer browser page: click, type, press a key, select an option, scroll, wait, upload files, or capture a full/element PNG screenshot. Prefer `ref` from `box_browser_snapshot`.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['click', 'type', 'press', 'select', 'scroll', 'wait', 'upload', 'screenshot'] },
        ref: { type: 'string', description: 'Element ref from box_browser_snapshot (e.g. "e3").' },
        selector: { type: 'string', description: 'Optional CSS selector fallback.' },
        text: { type: 'string', description: 'Text to enter for action="type".' },
        key: { type: 'string', description: 'Key name for action="press" (e.g. "Enter", "Tab", "Escape").' },
        value: { type: 'string', description: 'Option value for action="select".' },
        clear: { type: 'boolean', description: 'Clear existing value before typing (default true).' },
        deltaY: { type: 'number', description: 'Vertical scroll pixels for action="scroll" (default 600).' },
        waitMs: { type: 'number', description: 'Wait duration in ms.' },
        files: { type: 'array', items: { type: 'string' }, description: 'File paths under /workspace or /home/box for action="upload".' },
        savePath: { type: 'string', description: 'Optional PNG output path under /workspace for action="screenshot".' },
      },
      required: ['action'],
    },
  },
  {
    name: 'box_browser_eval',
    description:
      'Evaluate a JavaScript expression inside the active cloud computer browser page and return its JSON value (capped at 16 KB).',
    parameters: {
      type: 'object',
      properties: {
        expression: { type: 'string', description: 'JavaScript expression to evaluate in page context.' },
      },
      required: ['expression'],
    },
  },
  {
    name: 'box_browser_tabs',
    description:
      'Manage multiple browser tabs in the cloud computer Chromium instance: list, open a new tab, switch active tab, or close a tab.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'new', 'switch', 'close'] },
        url: { type: 'string', description: 'Target URL for action="new" (defaults to about:blank).' },
        targetId: { type: 'string', description: 'Tab targetId for action="switch" or "close".' },
      },
      required: ['action'],
    },
  },
  {
    name: 'box_browser_console',
    description:
      'Capture browser console logs/warnings, uncaught JS exceptions, failed network requests, and HTTP >= 400 responses from the active tab.',
    parameters: {
      type: 'object',
      properties: {
        durationMs: { type: 'number', description: 'Observation duration in ms (100..8000, default 800).' },
        reload: { type: 'boolean', description: 'Reload page before capturing logs/network (default false).' },
      },
    },
  },
  {
    name: 'render_pdf',
    description:
      'Compile Markdown, Canvas content, or structured VMPrint JSON into a publication-grade vector PDF directly in-process using the Apache-2.0 VMPrint engine (works even without Cloud Box, supports CJK/Chinese fonts). Automatically sends the PDF into chat.',
    parameters: {
      type: 'object',
      properties: {
        markdown: { type: 'string', description: 'Markdown document content to typeset into PDF.' },
        documentJson: { type: 'object', description: 'Structured VMPrint DocumentInput JSON (for multi-column layouts, custom pageTemplates, or programmatic TOC).' },
        canvasId: { type: 'string', description: 'Optional canvas ID whose content to export as PDF.' },
        title: { type: 'string', description: 'Document title.' },
        fileName: { type: 'string', description: 'Output PDF file name (e.g. "report.pdf").' },
        preset: { type: 'string', enum: ['report', 'academic', 'clean'], description: 'Typography preset (default "report").' },
        pageSize: { type: 'string', enum: ['A4', 'LETTER', 'A5'], description: 'Paper size (default "A4").' },
        margins: { type: 'object', description: 'Optional page margins in pt: { top, right, bottom, left }.' },
        sendToChat: { type: 'boolean', description: 'Deliver the generated PDF directly in chat (default true).' },
        caption: { type: 'string', description: 'Optional short caption shown with the PDF attachment.' },
      },
    },
  },
  {
    name: 'oasis_browse',
    description:
      'L1 zero-screenshot browser: open a URL, raw HTML, or Canvas in Oasis and return a compact spatial SDL sketch with revision-locked `@eN` handles (0 vision tokens).',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string' },
        html: { type: 'string' },
        canvasId: { type: 'string' },
        mode: { type: 'string', enum: ['viewport', 'document', 'subtree'] },
        maxBytes: { type: 'number' },
      },
    },
  },
  {
    name: 'oasis_act',
    description:
      'L1 zero-screenshot Oasis action: fail-closed revision-locked click, type, fillForm, press, scroll, find, diff, back, forward, reload, eval, or close.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['click', 'type', 'fillForm', 'press', 'scroll', 'find', 'diff', 'back', 'forward', 'reload', 'eval', 'close'] },
        handle: { type: 'string', description: 'SDL handle e.g. "@e3".' },
        revision: { type: 'string', description: 'Revision token from previous oasis_browse/oasis_act for fail-closed locking.' },
        text: { type: 'string' },
        fields: { type: 'array', items: { type: 'object' } },
        query: { type: 'string' },
        kind: { type: 'string' },
        sinceRevision: { type: 'string' },
        key: { type: 'string' },
        deltaY: { type: 'number' },
        clear: { type: 'boolean' },
        submit: { type: 'boolean' },
        expression: { type: 'string' },
      },
      required: ['action'],
    },
  },
  {
    name: 'oasis_print_pdf',
    description:
      'Render a live web page, raw HTML, or Canvas into a crisp vector PDF using Oasis’s built-in VMPrint typesetter and send it directly to chat.',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string' },
        html: { type: 'string' },
        canvasId: { type: 'string' },
        format: { type: 'string', enum: ['A4', 'LETTER', 'LEGAL', 'A3', 'A5'] },
        landscape: { type: 'boolean' },
        title: { type: 'string' },
        fileName: { type: 'string' },
        sendToChat: { type: 'boolean' },
        caption: { type: 'string' },
      },
    },
  },
  {
    name: 'oasis_render_png',
    description:
      'Render a web page, HTML snippet, Canvas, or a single `@eN` element crop to a crisp PNG via Oasis and send it directly to chat.',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string' },
        html: { type: 'string' },
        canvasId: { type: 'string' },
        handle: { type: 'string' },
        revision: { type: 'string' },
        fullDocument: { type: 'boolean' },
        fileName: { type: 'string' },
        sendToChat: { type: 'boolean' },
        caption: { type: 'string' },
      },
    },
  },
];

let builtinToolHintsRegistered = false;

/** Register declarative context-pruning and image-retention hints for built-in kernel tools. */
export function registerBuiltinToolHints(): void {
  if (builtinToolHintsRegistered) return;
  builtinToolHintsRegistered = true;

  for (const name of ['box_screenshot', 'box_gui_action', 'computer_observe', 'computer_zoom', 'computer_act']) {
    registerToolHints(name, { pruningPolicy: 'ephemeral-snapshot', imagePolicy: 'high-res-ui' });
  }
  for (const name of [
    'box_browser_snapshot',
    'box_browser_act',
    'box_browser_navigate',
    'box_browser_console',
    'oasis_browse',
    'oasis_act',
  ]) {
    registerToolHints(name, { pruningPolicy: 'ephemeral-snapshot' });
  }
  for (const name of [
    'RecallMemory',
    'UpdateMemory',
    'ListTrackedTasks',
    'CreateTrackedTasks',
    'UpdateTrackedTasks',
    'ListAgents',
    'CreateAgent',
    'CreateGroupChat',
    'HostSystemInfo',
    'ReadSpilledOutput',
    'ToolSearch',
    'ManageGoal',
    'ManagePlan',
    'TeamTasks',
  ]) {
    registerToolHints(name, { pruningPolicy: 'keep' });
  }
  for (const name of ['box_read_file', 'box_exec', 'box_grep', 'WebFetch', 'WebSearch', 'doc_extract_text', 'box_browser_eval']) {
    registerToolHints(name, { pruningPolicy: 'default' });
  }
}

export const CUA_TOOL_PREFIX = 'plg_cua_driver_';

export const CUA_KERNEL_TOOL_SPECS: ToolSpec[] = CUA_DRIVER_TOOLS.map((t) => ({
  name: `${CUA_TOOL_PREFIX}${t.name}`,
  description: t.description,
  parameters: t.inputSchema ?? { type: 'object', properties: {} },
}));

function evalArithmetic(expr: string): number {
  const cleaned = expr.replace(/\s+/g, '');
  if (!/^[0-9+\-*/().]+$/.test(cleaned) || cleaned.length > 64) {
    throw new Error('invalid arithmetic expression');
  }
  let pos = 0;
  function parseExpr(): number {
    let val = parseTerm();
    while (pos < cleaned.length && (cleaned[pos] === '+' || cleaned[pos] === '-')) {
      const op = cleaned[pos++];
      const rhs = parseTerm();
      val = op === '+' ? val + rhs : val - rhs;
    }
    return val;
  }
  function parseTerm(): number {
    let val = parseFactor();
    while (pos < cleaned.length && (cleaned[pos] === '*' || cleaned[pos] === '/')) {
      const op = cleaned[pos++];
      const rhs = parseFactor();
      if (op === '/' && rhs === 0) throw new Error('division by zero');
      val = op === '*' ? val * rhs : val / rhs;
    }
    return val;
  }
  function parseFactor(): number {
    if (cleaned[pos] === '(') {
      pos++;
      const val = parseExpr();
      if (cleaned[pos] !== ')') throw new Error('unbalanced parens');
      pos++;
      return val;
    }
    if (cleaned[pos] === '-') {
      pos++;
      return -parseFactor();
    }
    const start = pos;
    while (pos < cleaned.length && /[0-9.]/.test(cleaned[pos]!)) pos++;
    if (pos === start) throw new Error('unexpected token');
    const n = Number(cleaned.slice(start, pos));
    if (!Number.isFinite(n)) throw new Error('invalid number');
    return n;
  }
  const result = parseExpr();
  if (pos !== cleaned.length) throw new Error('trailing characters');
  return result;
}

export interface ApprovalCheck {
  required: boolean;
  blocked?: boolean;
  approvalType: 'auto-review-approval' | 'local-tool-permission' | 'connector-grant';
  actionSignature: string;
  reason?: string;
}

export interface VisionImageRef {
  path: string;
  mimeType: string;
  width?: number;
  height?: number;
  sizeBytes?: number;
  observationNote?: string;
}

export interface ToolExecutionResult {
  output: unknown;
  isError?: boolean;
  /** Images attached strictly to the model's multimodal visual context (never auto-posted to user chat). */
  visionAttachments?: VisionImageRef[];
  imageAttachment?: {
    path: string;
    fileName: string;
    mimeType: string;
    width: number;
    height: number;
    sizeBytes: number;
    caption?: string;
  };
  fileAttachment?: {
    path: string;
    fileName: string;
    mimeType: string;
    sizeBytes: number;
    caption?: string;
  };
  voiceAttachment?: {
    path: string;
    fileName: string;
    mimeType: string;
    sizeBytes: number;
    durationMs: number;
    transcript: string;
  };
  videoAttachment?: {
    path: string;
    fileName: string;
    mimeType: string;
    sizeBytes: number;
    caption?: string;
  };
  handoffCard?: {
    boxId: string;
    vncUrl: string;
    reason: string;
  };
  renderedCard?: {
    cardType: string;
    title?: string;
    subtitle?: string;
    summary?: string;
    data: Record<string, unknown>;
  };
}

export type AgentMessageDispatchFn = (params: {
  fromAgentId: string;
  userId: string;
  toAgentId?: string;
  toAgentName?: string;
  message: string;
  dispatchTurn?: boolean;
  conversationAgentId?: string;
}) => {
  ok: boolean;
  error?: string;
  fromAgentId?: string;
  toAgentId?: string;
  senderEntryId?: string;
  recipientEntryId?: string;
  dispatched?: boolean;
};

export type SendToUserFn = (params: {
  agentId: string;
  userId: string;
  content: string;
  requestId?: string;
  author?: { id: string; name: string; kind: 'agent' };
  replyTo?: string;
}) => { ok: boolean; entryId?: string };

export type RunSubagentFn = (params: {
  parentAgentId: string;
  conversationAgentId: string;
  userId: string;
  prompt: string;
  subagentType: PromptRole;
  maxSteps?: number;
  fork?: boolean;
  worktree?: boolean;
  bubbleApprovals?: boolean;
}) => Promise<{
  ok: boolean;
  result: string;
  error?: string;
  subagentId?: string;
  worktreePath?: string;
  worktreeBranch?: string;
  changedFiles?: string[];
  diffStat?: string;
}>;

export type SpawnBackgroundSubagentFn = (params: {
  parentAgentId: string;
  conversationAgentId: string;
  userId: string;
  prompt: string;
  subagentType: PromptRole;
  maxSteps?: number;
  fork?: boolean;
  worktree?: boolean;
  bubbleApprovals?: boolean;
}) => { ok: boolean; subagentId?: string; status?: 'running'; error?: string };

export interface ToolRunnerHooks {
  scheduler?: AutomationScheduler;
  sendToUserFn?: SendToUserFn;
  onTranscriptAppended?: (agentId: string, ownerUserId: string, entry: unknown) => void;
  onTranscriptUpdated?: (agentId: string, ownerUserId: string, entry: unknown) => void;
  isDemoLlmMode?: () => boolean;
  transferVoiceCallFn?: (params: {
    fromAgentId: string;
    userId: string;
    toAgentId?: string;
    toAgentName?: string;
    reason?: string;
  }) => {
    ok: boolean;
    error?: string;
    callId?: string;
    fromAgentId?: string;
    toAgentId?: string;
    toAgentName?: string;
    handoffGreeting?: string;
  };
  initiateIncomingCallFn?: (params: {
    agentId: string;
    userId: string;
    reason?: string;
    openingLine?: string;
    urgent?: boolean;
  }) => { ok: true; call: { callId: string; agentId: string; status: string; reason?: string; expiresAtMs: number } } | { ok: false; status: number; error: string };
  runSubagentFn?: RunSubagentFn;
  spawnBackgroundSubagentFn?: SpawnBackgroundSubagentFn;
  awaitSubagentFn?: (subagentId: string, timeoutMs?: number, parentAgentId?: string) => Promise<unknown>;
  steerSubagentFn?: (subagentId: string, message: string, parentAgentId?: string) => { ok: boolean; queued: boolean; reason?: string };
  stopSubagentFn?: (subagentId: string, reason?: string, parentAgentId?: string) => boolean;
  listSubagentsFn?: (parentAgentId: string) => unknown[];
  messageSubagentFn?: (params: {
    subagentId: string;
    message: string;
    parentAgentId: string;
    conversationAgentId: string;
    userId: string;
    awaitResult?: boolean;
    timeoutMs?: number;
    bubbleApprovals?: boolean;
  }) => Promise<Record<string, unknown>>;
  dispatchWorkerTaskFn?: (params: {
    parentAgentId: string;
    conversationAgentId: string;
    userId: string;
    prompt: string;
    subagentType: PromptRole;
    fork?: boolean;
    worktree?: boolean;
    background?: boolean;
    reuseSticky?: boolean;
    maxSteps?: number;
    bubbleApprovals?: boolean;
  }) => Promise<Record<string, unknown>>;
  checkWorkerStatusFn?: (params: {
    parentAgentId: string;
    conversationAgentId: string;
    subagentId?: string;
  }) => Record<string, unknown>;
  messageWorkerFn?: (params: {
    parentAgentId: string;
    conversationAgentId: string;
    userId: string;
    subagentId?: string;
    message: string;
    awaitResult?: boolean;
    timeoutMs?: number;
    bubbleApprovals?: boolean;
  }) => Promise<Record<string, unknown>>;
  cancelWorkerFn?: (params: {
    parentAgentId: string;
    conversationAgentId: string;
    subagentId?: string;
    reason?: string;
  }) => Record<string, unknown>;
  runRalphLoopFn?: (params: {
    agentId: string;
    conversationAgentId: string;
    userId: string;
    objective: string;
    acceptanceCriteria?: string;
    maxRounds?: number;
    maxTokenBudget?: number;
  }) => Promise<Record<string, unknown>>;
  toolSpills?: ToolSpillStore;
  backgroundJobs?: BackgroundJobManager;
  shellSessions?: PersistentShellTracker;
  planMode?: PlanModeManager;
  workingState?: WorkingStateProjector;
  memoryExtractor?: MemoryExtractionController;
  fsGuard?: FileObservationGuard;
  runWorkflowFn?: (params: {
    agentId: string;
    conversationAgentId: string;
    userId: string;
    spec: WorkflowSpec;
    signal?: AbortSignal;
  }) => Promise<WorkflowResult>;
  activateDeferredToolsFn?: (convId: string, toolNames: string[]) => void;
  onGoalUpdated?: (agentId: string) => void;
  onProgressStateChanged?: (agentId: string) => void;
  onTasksChanged?: (agentId: string) => void;
  onSkillReview?: (agentId: string, reviewId: string) => void;
  onCanvasUpdated?: (evt: {
    agentId: string;
    userId: string;
    canvasId: string;
    title: string;
    version: number;
    visibility: string;
    updatedAtMs: number;
  }) => void;
  createAgentFn?: (params: {
    userId: string;
    name: string;
    title?: string;
    description?: string;
    instructions?: string;
    avatarShape?: string;
    avatarColor?: string;
    avatarStyle?: string;
    kickstart?: boolean;
  }) => { ok: true; agent: Record<string, unknown> };
  updateAgentFn?: (params: {
    userId: string;
    agentId: string;
    name?: string;
    title?: string;
    description?: string;
    instructions?: string;
    avatarShape?: string;
    avatarColor?: string;
    avatarStyle?: string;
    voiceId?: string;
    voiceSpeed?: number;
    voiceLanguage?: string;
    notifyOnUpdatesEnabled?: boolean;
    isHiddenFromSidebar?: boolean;
  }) => { ok: boolean; agent?: Record<string, unknown>; error?: string };
  deleteAgentFn?: (params: {
    userId: string;
    agentId: string;
  }) => { ok: boolean; deleted?: boolean; error?: string };
  updateAvatarFn?: (params: {
    userId: string;
    agentId: string;
    imageBytes: Buffer;
    mimeType: string;
  }) => { ok: boolean; avatarVersion?: number; error?: string };
  createGroupFn?: (params: {
    userId: string;
    name: string;
    description?: string;
    memberAgentIds: string[];
  }) => { ok: boolean; group?: Record<string, unknown>; error?: string };
  manageGroupMembersFn?: (params: {
    userId: string;
    groupId: string;
    action: 'add' | 'remove' | 'set';
    memberAgentIds: string[];
  }) => { ok: boolean; memberIds?: string[]; error?: string };
  postToGroupFn?: (params: {
    fromAgentId: string;
    userId: string;
    groupId: string;
    message: string;
    replyTo?: string;
    triggerReplies?: boolean;
    conversationAgentId?: string;
  }) => { ok: boolean; entryId?: string; error?: string };
  onSkillsChanged?: (agentId: string, ownerUserId: string) => void;
  getModelSummaryLabel?: (agentId: string) => string;
  fetchImpl?: FetchLike;
}

export const DEMO_ONLY_TOOL_NAMES = new Set(['demo_calculator', 'generate_demo_image']);

export function extractCommandBinary(command: string): string {
  const tokens = command.trim().split(/\s+/).filter(Boolean);
  for (const tok of tokens) {
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) continue;
    const base = path.posix.basename(tok.replace(/^["']|["']$/g, ''));
    return base || 'exec';
  }
  return 'exec';
}

export function buildActionSignature(toolName: string, args: Record<string, unknown>): string {
  if (toolName === 'request_approval') {
    const innerTool = String(args.toolName ?? 'box_exec');
    return buildActionSignature(innerTool, {
      command: args.command,
      action: args.action,
      path: args.path,
    });
  }
  if (toolName === 'box_exec' || toolName === 'await_shell') {
    return `${toolName}:${extractCommandBinary(String(args.command ?? ''))}`;
  }
  if (toolName === 'box_gui_action') {
    return `box_gui_action:${String(args.action ?? 'default')}`;
  }
  if (
    toolName === 'box_write_file' ||
    toolName === 'box_edit_file' ||
    toolName === 'box_mkdir' ||
    toolName === 'box_read_file' ||
    toolName === 'box_list_files' ||
    toolName === 'box_glob' ||
    toolName === 'box_grep'
  ) {
    const rawPath = String(args.path ?? '/workspace');
    const dir = path.posix.dirname(rawPath) || '/';
    return `${toolName}:${dir}`;
  }
  if (toolName.startsWith(CUA_TOOL_PREFIX) || CUA_DRIVER_TOOLS.some((t) => t.name === toolName)) {
    return toolName;
  }
  if (typeof args.action === 'string' && args.action.trim()) {
    return `${toolName}:${args.action.trim()}`;
  }
  return toolName;
}

export class ToolRunner {
  private hooks: ToolRunnerHooks = {};
  private readonly pendingVoiceSyntheses = new Map<string, { promise: Promise<void>; abort: AbortController }>();

  constructor(
    private readonly db: HostDatabase,
    private readonly boxManager: BoxManager,
    private readonly connectors?: ConnectorsManager,
    private readonly cuaRelay?: CuaRelay,
    private readonly agentMessageFn?: AgentMessageDispatchFn,
    hooks?: ToolRunnerHooks,
  ) {
    if (hooks) this.hooks = hooks;
    registerBuiltinToolHints();
  }

  async waitForVoiceSynthesis(agentId?: string, entryId?: string): Promise<void> {
    if (agentId && entryId) {
      await this.pendingVoiceSyntheses.get(`${agentId}:${entryId}`)?.promise;
      return;
    }
    await Promise.allSettled([...this.pendingVoiceSyntheses.values()].map((v) => v.promise));
  }

  abortAllVoiceSyntheses(): void {
    for (const item of this.pendingVoiceSyntheses.values()) {
      item.abort.abort();
    }
    this.pendingVoiceSyntheses.clear();
  }

  private patchVoiceEntryAttachment(
    convId: string,
    entryId: string,
    ownerUserId: string,
    updater: (att: Record<string, unknown>) => Record<string, unknown>,
  ): TolerantTranscriptEntry | null {
    const existing = this.db.getTranscriptEntry(convId, entryId);
    if (!existing) return null;
    const rec = existing as Record<string, unknown>;
    const msgObj =
      rec.message && typeof rec.message === 'object' && !Array.isArray(rec.message)
        ? ({ ...(rec.message as Record<string, unknown>) } as Record<string, unknown>)
        : { type: 'voice', voice_memo: true, content: '' };
    const rawAtts = Array.isArray(msgObj.attachments) ? (msgObj.attachments as Record<string, unknown>[]) : [];
    const targetIdx = Math.max(
      0,
      rawAtts.findIndex((a) => a && typeof a === 'object' && a.kind === 'audio'),
    );
    const nextAtts =
      rawAtts.length > 0
        ? rawAtts.map((a, idx) => (idx === targetIdx ? updater({ ...a }) : a))
        : [updater({ kind: 'audio' })];
    msgObj.attachments = nextAtts;
    const nextEntry = {
      ...existing,
      message: msgObj,
    } as TolerantTranscriptEntry;
    const updated = this.db.updateTranscriptEntry(convId, nextEntry);
    this.hooks.onTranscriptUpdated?.(convId, ownerUserId, updated);
    return updated;
  }

  private hasConfiguredTtsEndpoint(): boolean {
    const cfg = readVoiceConfig(this.db.dataDir);
    return (
      cfg?.tts?.enabled !== false &&
      Boolean(
        cfg?.tts?.endpoint?.trim() ||
          cfg?.ttsFallbacks?.some((fb) => fb && fb.enabled !== false && fb.endpoint?.trim()),
      )
    );
  }

  private startVoiceMemoSynthesis(params: {
    convId: string;
    userId: string;
    ownerUserId: string;
    entryId: string;
    spokenText: string;
    requestedVoice?: string;
    speed?: number;
    hasConfiguredTts: boolean;
    fetchImpl?: FetchLike;
  }): Promise<void> {
    const key = `${params.convId}:${params.entryId}`;
    const existing = this.pendingVoiceSyntheses.get(key);
    if (existing) return existing.promise;

    const fetchImpl = params.fetchImpl ?? this.hooks.fetchImpl;
    const abort = new AbortController();

    const task = (async () => {
      try {
        let audioBuf: Buffer | null = null;
        let contentType = 'audio/mpeg';
        let errMsg = '';
        const ttsStartMs = Date.now();
        let synthesisLatencyMs = 0;

        try {
          if (params.hasConfiguredTts) {
            const res = await synthesizeSpeechFromConfigWithResult(this.db.dataDir, {
              text: params.spokenText,
              voice: params.requestedVoice,
              speed: params.speed,
              signal: abort.signal,
              fetchImpl,
            });
            synthesisLatencyMs = Math.max(1, Date.now() - ttsStartMs);
            if (!res.ok) {
              errMsg = res.error;
            } else {
              audioBuf = res.buffer;
              contentType = res.contentType;
            }
          } else {
            const res = await synthesizeSpeechAudio({
              text: params.spokenText,
              voice: params.requestedVoice,
              speed: params.speed,
              signal: abort.signal,
              fetchImpl,
            });
            synthesisLatencyMs = Math.max(1, Date.now() - ttsStartMs);
            if (res.isFallback || res.buffer.length === 0) {
              errMsg = 'TTS service (ROKBOT_TTS_URL) is unreachable.';
            } else {
              audioBuf = res.buffer;
              contentType = res.contentType;
            }
          }
        } catch (err) {
          errMsg = err instanceof Error ? err.message : String(err);
        }

        if (abort.signal.aborted) return;

        if (!audioBuf || errMsg) {
          const finalErr = errMsg || 'TTS synthesis failed';
          try {
            this.patchVoiceEntryAttachment(params.convId, params.entryId, params.ownerUserId, (att) => ({
              ...att,
              audioStatus: 'failed',
              audioError: finalErr,
            }));
          } catch {
            // ignore errors if DB closed during shutdown
          }
          return;
        }

        // Re-check that the entry still exists before writing audio file to disk.
        let stillExists = false;
        try {
          stillExists = Boolean(this.db.getTranscriptEntry(params.convId, params.entryId));
        } catch {
          return;
        }
        if (!stillExists || abort.signal.aborted) return;

        const ctLower = contentType.toLowerCase();
        const ext = ctLower.includes('wav')
          ? 'wav'
          : ctLower.includes('ogg')
            ? 'ogg'
            : ctLower.includes('mp4') || ctLower.includes('m4a')
              ? 'm4a'
              : 'mp3';

        let durationMs = 0;
        if (
          ext === 'wav' &&
          audioBuf.length >= 44 &&
          audioBuf.toString('ascii', 0, 4) === 'RIFF' &&
          audioBuf.toString('ascii', 8, 12) === 'WAVE'
        ) {
          const byteRate = audioBuf.readUInt32LE(28);
          if (byteRate > 0) {
            let offset = 12;
            let dataBytes = 0;
            while (offset + 8 <= audioBuf.length) {
              const chunkId = audioBuf.toString('ascii', offset, offset + 4);
              const chunkSize = audioBuf.readUInt32LE(offset + 4);
              if (chunkId === 'data') {
                dataBytes = Math.min(chunkSize, Math.max(0, audioBuf.length - offset - 8));
                break;
              }
              offset += 8 + chunkSize + (chunkSize % 2);
            }
            if (dataBytes > 0) {
              durationMs = Math.max(250, Math.round((dataBytes / byteRate) * 1000));
            }
          }
        }
        if (durationMs <= 0) {
          durationMs = estimateMp3DurationMs(audioBuf, params.spokenText, params.speed ?? 1.0);
        }

        const attDir = path.join(this.db.agentsDir, params.convId, 'attachments');
        fs.mkdirSync(attDir, { recursive: true });
        const fileName = `${Date.now()}-${uuid().slice(0, 8)}-voice_note.${ext}`;
        const absPath = path.join(attDir, fileName);
        fs.writeFileSync(absPath, audioBuf);

        this.db.db
          .prepare(
            `INSERT INTO attachments (id, agent_id, user_id, file_name, file_path, mime_type, size_bytes, sha256, created_at_ms)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            uuid(),
            params.convId,
            params.userId,
            fileName,
            absPath,
            contentType,
            audioBuf.length,
            sha256Hex(audioBuf),
            Date.now(),
          );

        this.patchVoiceEntryAttachment(params.convId, params.entryId, params.ownerUserId, (att) => {
          const next: Record<string, unknown> = {
            ...att,
            kind: 'audio',
            path: absPath,
            fileName,
            mimeType: contentType,
            sizeBytes: audioBuf.length,
            durationMs,
            ...(synthesisLatencyMs > 0 ? { synthesisLatencyMs } : {}),
            transcript: params.spokenText,
            audioStatus: 'ready',
          };
          delete next.audioError;
          return next;
        });
      } catch (err) {
        if (abort.signal.aborted) return;
        const msg = err instanceof Error ? err.message : String(err);
        try {
          this.patchVoiceEntryAttachment(params.convId, params.entryId, params.ownerUserId, (att) => ({
            ...att,
            audioStatus: 'failed',
            audioError: msg,
          }));
        } catch {
          // ignore errors if DB closed during shutdown
        }
      } finally {
        const cur = this.pendingVoiceSyntheses.get(key);
        if (cur && cur.abort === abort) {
          this.pendingVoiceSyntheses.delete(key);
        }
      }
    })();

    this.pendingVoiceSyntheses.set(key, { promise: task, abort });
    return task;
  }

  retryVoiceMemoSynthesis(
    convId: string,
    entryId: string,
    userId: string,
  ): { ok: boolean; status?: 'ready' | 'synthesizing'; entry?: TolerantTranscriptEntry; error?: string; statusCode?: number } {
    const existing = this.db.getTranscriptEntry(convId, entryId);
    if (!existing) {
      return { ok: false, statusCode: 404, error: 'Voice memo entry not found' };
    }
    const rec = existing as Record<string, unknown>;
    const msgObj =
      rec.message && typeof rec.message === 'object' && !Array.isArray(rec.message)
        ? (rec.message as Record<string, unknown>)
        : null;
    const isVoiceMemo = Boolean(rec.voice_memo === true || msgObj?.voice_memo === true);
    const rawAtts = Array.isArray(msgObj?.attachments) ? (msgObj.attachments as Record<string, unknown>[]) : [];
    const audioAtt = rawAtts.find((a) => a && typeof a === 'object' && a.kind === 'audio') ?? rawAtts[0];
    const spokenText = typeof audioAtt?.transcript === 'string' ? audioAtt.transcript.trim() : '';
    if (!isVoiceMemo || !audioAtt || !spokenText) {
      return { ok: false, statusCode: 404, error: 'Voice memo entry not found' };
    }

    const agentRec = this.db.getAgentRecord(convId);
    const ownerUserId = agentRec?.ownerUserId ?? userId;

    const existingPath = typeof audioAtt.path === 'string' ? audioAtt.path.trim() : '';
    if (existingPath) {
      this.hooks.onTranscriptUpdated?.(convId, ownerUserId, existing);
      return { ok: true, status: 'ready', entry: existing };
    }

    const key = `${convId}:${entryId}`;
    if (this.pendingVoiceSyntheses.has(key)) {
      return { ok: true, status: 'synthesizing', entry: existing };
    }

    const hasConfiguredTts = this.hasConfiguredTtsEndpoint();
    if (!hasConfiguredTts && !isTtsConfigured(this.db.dataDir)) {
      return {
        ok: false,
        statusCode: 503,
        error: 'No TTS provider is configured in Voice & Media (/admin/#/media).',
      };
    }

    const requestedVoice =
      (typeof agentRec?.voice?.voiceId === 'string' && agentRec.voice.voiceId.trim()) ||
      (typeof agentRec?.voice?.id === 'string' && agentRec.voice.id.trim()) ||
      undefined;
    const speed =
      typeof agentRec?.voice?.speed === 'number' && Number.isFinite(agentRec.voice.speed)
        ? Math.round(Math.max(0.5, Math.min(2.0, agentRec.voice.speed)) * 100) / 100
        : undefined;

    const patched = this.patchVoiceEntryAttachment(convId, entryId, ownerUserId, (att) => {
      const next: Record<string, unknown> = { ...att, audioStatus: 'synthesizing' };
      delete next.audioError;
      return next;
    });

    void this.startVoiceMemoSynthesis({
      convId,
      userId,
      ownerUserId,
      entryId,
      spokenText,
      requestedVoice,
      speed,
      hasConfiguredTts,
      fetchImpl: this.hooks.fetchImpl,
    });

    return { ok: true, status: 'synthesizing', entry: patched ?? existing };
  }

  setHooks(hooks: ToolRunnerHooks): void {
    this.hooks = { ...this.hooks, ...hooks };
  }

  getToolsForAgent(
    agentId: string,
    opts?: { conversationAgentId?: string; userId?: string; modelSupportsVision?: boolean },
  ): ToolSpec[] {
    const excludeDemo = process.env.ROKBOT_DEMO_LLM === '0' || this.hooks.isDemoLlmMode?.() === false;
    const caps = this.boxManager.resolveExecutionCapabilitiesForAgent(
      opts?.conversationAgentId ?? agentId,
      opts?.userId,
    );
    const botPerms = this.connectors?.getBotToolPermissions(agentId);
    const oasisEnabled = isOasisAvailable();
    const OASIS_TOOL_NAMES = new Set(['oasis_browse', 'oasis_act', 'oasis_print_pdf', 'oasis_render_png']);
    const convForCallCheck = this.db.getAgentRecord(opts?.conversationAgentId ?? agentId);
    const targetUserForCall = opts?.userId ?? this.db.getAgentRecord(agentId)?.ownerUserId;
    const allowCallUser =
      Boolean(convForCallCheck && !convForCallCheck.isGroup) &&
      resolveEffectiveProactiveCallEnabled(this.db, agentId, targetUserForCall);
    const specs: ToolSpec[] = (
      excludeDemo
        ? KERNEL_TOOL_SPECS.filter((s) => !DEMO_ONLY_TOOL_NAMES.has(s.name))
        : [...KERNEL_TOOL_SPECS]
    )
      .filter((s) => !(caps.boxMode === 'none' && BOX_DISABLED_TOOLS.has(s.name)))
      .filter((s) => !(!caps.hasBoxBrowser && BOX_BROWSER_TOOLS.has(s.name)))
      .filter((s) => !(!caps.hasGui && BOX_GUI_TOOLS.has(s.name)))
      .filter((s) => !(!caps.hasVnc && BOX_VNC_TOOLS.has(s.name)))
      .filter((s) => oasisEnabled || !OASIS_TOOL_NAMES.has(s.name))
      .filter((s) => s.name !== 'CallUser' || allowCallUser)
      .filter((s) => botPerms?.tools[s.name] !== 'deny')
      .map((s) => adaptToolSpecForExecutionEnv(s, caps));
    const seen = new Set(specs.map((s) => s.name));

    if (this.cuaRelay && this.cuaRelay.isComputerControlEnabled()) {
      const targetUserIdForCua = opts?.userId ?? this.db.getAgentRecord(agentId)?.ownerUserId;
      const targetRoleForCua: 'admin' | 'member' =
        targetUserIdForCua && this.db.getUserById(targetUserIdForCua)?.role === 'admin' ? 'admin' : 'member';
      const computerConnectorPerm =
        botPerms?.connectors['computer'] ?? botPerms?.connectors['cua-driver'];
      const isCuaToolDenied = (toolName: string): boolean => {
        const effective = botPerms?.tools[toolName] ?? computerConnectorPerm ?? botPerms?.defaultLevel;
        return effective === 'deny';
      };
      for (const spec of NATIVE_COMPUTER_TOOLS) {
        if (isCuaToolDenied(spec.name)) continue;
        if (!seen.has(spec.name)) {
          specs.push({ ...spec, source: 'computer' });
          seen.add(spec.name);
        }
      }
      if (
        this.cuaRelay.hasCapability('trycua-driver', targetUserIdForCua, targetRoleForCua) &&
        !isCuaToolDenied(COMPUTER_DRIVER_TOOL_NAME) &&
        !seen.has(COMPUTER_DRIVER_TOOL_NAME)
      ) {
        specs.push({ ...COMPUTER_DRIVER_TOOL_SPEC, source: 'computer' });
        seen.add(COMPUTER_DRIVER_TOOL_NAME);
      }
    }

    if (this.connectors) {
      const targetUserId = opts?.userId ?? this.db.getAgentRecord(agentId)?.ownerUserId;
      const targetRole: 'admin' | 'member' =
        targetUserId && this.db.getUserById(targetUserId)?.role === 'admin' ? 'admin' : 'member';
      const connList = targetUserId
        ? this.connectors.listEnabledConnectorTools({ userId: targetUserId, role: targetRole })
        : this.connectors.listEnabledConnectorTools();
      for (const { connector, tool, qualifiedName } of connList) {
        if (
          opts?.modelSupportsVision === true &&
          isRedundantExternalVisionTool(tool, {
            id: connector.id,
            name: connector.name,
            description: typeof connector.description === 'string' ? connector.description : undefined,
          })
        ) {
          continue;
        }
        const explicitToolPerm =
          botPerms?.tools[qualifiedName] ??
          botPerms?.tools[`${connector.id}__${tool.name}`] ??
          botPerms?.tools[`conn_${connector.id}__${tool.name}`] ??
          botPerms?.tools[tool.name];
        const effectivePerm = explicitToolPerm ?? botPerms?.connectors[connector.id] ?? botPerms?.defaultLevel;
        if (effectivePerm === 'deny') {
          continue;
        }
        const exposedName = seen.has(tool.name) ? qualifiedName : tool.name;
        if (!seen.has(exposedName)) {
          specs.push({
            name: exposedName,
            description: `[${connector.name}] ${tool.description}`,
            parameters: tool.inputSchema ?? { type: 'object', properties: {} },
            source: 'connector',
          });
          seen.add(exposedName);
        }
      }
    }

    const pluginEngine = getPluginEngine(this.db);
    for (const { pluginId, tool } of pluginEngine.listEnabledTools()) {
      if (
        opts?.modelSupportsVision === true &&
        isRedundantExternalVisionTool(tool, { id: pluginId, name: pluginId })
      ) {
        continue;
      }
      if (botPerms?.tools[tool.name] === 'deny') {
        continue;
      }
      if (!seen.has(tool.name)) {
        specs.push({
          name: tool.name,
          description: `[plugin:${pluginId}] ${tool.description}`,
          parameters: tool.parameters ?? { type: 'object', properties: {} },
          source: 'plugin',
        });
        seen.add(tool.name);
      }
    }

    return specs;
  }

  isReadOnlyTool(
    agentId: string,
    toolName: string,
    args?: Record<string, unknown>,
    opts?: { userId?: string },
  ): boolean {
    if (READ_ONLY_CONCURRENT_TOOLS.has(toolName)) return true;
    if (
      toolName === 'box_gui_action' &&
      !Array.isArray(args?.actions) &&
      ['screen', 'windows', 'active_window', 'ui_tree'].includes(String(args?.action ?? ''))
    ) {
      return true;
    }
    if (this.connectors) {
      const targetUserId = opts?.userId ?? this.db.getAgentRecord(agentId)?.ownerUserId;
      const targetRole: 'admin' | 'member' =
        targetUserId && this.db.getUserById(targetUserId)?.role === 'admin' ? 'admin' : 'member';
      const connList = targetUserId
        ? this.connectors.listEnabledConnectorTools({ userId: targetUserId, role: targetRole })
        : this.connectors.listEnabledConnectorTools();
      for (const { tool, qualifiedName } of connList) {
        if (toolName === tool.name || toolName === qualifiedName) {
          return tool.readOnlyHint === true;
        }
      }
    }
    const pluginEngine = getPluginEngine(this.db);
    for (const { tool } of pluginEngine.listEnabledTools()) {
      if (toolName === tool.name) {
        return tool.readOnlyHint === true;
      }
    }
    return false;
  }

  private isCuaToolName(toolName: string): boolean {
    return isAnyComputerControlToolName(toolName);
  }

  private normalizeCuaAction(toolName: string): string {
    return toolName.startsWith(CUA_TOOL_PREFIX) ? toolName.slice(CUA_TOOL_PREFIX.length) : toolName;
  }

  checkAutoReview(
    agentId: string,
    userId: string,
    toolName: string,
    args: Record<string, unknown>,
    requestId?: string,
    conversationAgentId?: string,
  ): ApprovalCheck {
    const settings = this.db.getHostSettings(userId);
    const sig = buildActionSignature(toolName, args);
    const legacySig = `${toolName}:${JSON.stringify(args)}`;

    if (this.hooks.planMode?.isToolBlockedByPlanMode(conversationAgentId ?? agentId, toolName, args)) {
      return {
        required: false,
        blocked: true,
        approvalType: 'auto-review-approval',
        actionSignature: sig,
        reason:
          'Plan mode is active (read-only). Submit your plan with ManagePlan({ action: "submit" }) or exit plan mode before making mutating changes.',
      };
    }

    // Check 24h always-allow grant on this Bot (matches reusable signature or legacy exact signature)
    const now = Date.now();
    const grant = this.db.db
      .prepare(
        `SELECT id FROM approvals
         WHERE agent_id = ? AND action_signature IN (?, ?) AND status = 'always-allowed' AND always_allow_until_ms > ?
         LIMIT 1`,
      )
      .get(agentId, sig, legacySig, now);
    if (grant) {
      this.connectors?.recordAudit({
        agentId,
        requestId,
        toolName,
        command: JSON.stringify(args),
        decision: 'allow',
        reason: '24h always-allow grant',
      });
      return { required: false, approvalType: 'auto-review-approval', actionSignature: sig };
    }

    if (toolName === 'request_approval') {
      const approvalType =
        args.approvalType === 'local-tool-permission' ? 'local-tool-permission' : 'auto-review-approval';
      return {
        required: true,
        approvalType,
        actionSignature: sig,
        reason: typeof args.reason === 'string' ? args.reason : undefined,
      };
    }

    if (this.isCuaToolName(toolName)) {
      if (hasSafetyConfirmationRequest(args)) {
        return {
          required: true,
          approvalType: 'local-tool-permission',
          actionSignature: sig,
          reason: 'Action requires explicit user confirmation (safetyDecision: require_confirmation)',
        };
      }
      if (this.connectors) {
        const rawComputerId = typeof args.computerId === 'string' ? args.computerId.trim() : '';
        const isImplicitDefault = !rawComputerId || rawComputerId === 'local' || rawComputerId === 'local-virtual';
        let resolvedComputerId = isImplicitDefault ? undefined : rawComputerId;
        if (!resolvedComputerId && this.cuaRelay) {
          const callerRole: 'admin' | 'member' = this.db.getUserById(userId)?.role === 'admin' ? 'admin' : 'member';
          const onlineCua = this.cuaRelay.listComputers(userId, callerRole).filter((c) => c.online && c.cuaEnabled);
          if (onlineCua.length <= 1) {
            resolvedComputerId = this.cuaRelay.resolveTargetComputer(undefined, userId, callerRole)?.id;
          }
          if (!resolvedComputerId && onlineCua.length === 0 && callerRole === 'admin' && this.cuaRelay.isHostCuaAvailable()) {
            resolvedComputerId = HOST_LOCAL_COMPUTER_ID;
          }
        }
        const res = this.connectors.resolveToolPermission({
          agentId,
          userId,
          toolName,
          connectorId: 'computer',
          computerId: resolvedComputerId,
          args,
          requestId,
        });
        if (res.decision === 'deny') {
          return {
            required: false,
            blocked: true,
            approvalType: 'local-tool-permission',
            actionSignature: sig,
            reason: res.reason,
          };
        }
        if (res.decision === 'ask') {
          return {
            required: true,
            approvalType: 'local-tool-permission',
            actionSignature: sig,
            reason: res.reason,
          };
        }
        return { required: false, approvalType: 'local-tool-permission', actionSignature: sig };
      }
      return { required: true, approvalType: 'local-tool-permission', actionSignature: sig, reason: 'CUA requires approval' };
    }

    if (this.connectors) {
      const callerRole: 'admin' | 'member' = this.db.getUserById(userId)?.role === 'admin' ? 'admin' : 'member';
      const owner = this.connectors.findToolOwner(toolName, { userId, role: callerRole });
      if (owner) {
        const res = this.connectors.resolveToolPermission({
          agentId,
          userId,
          toolName: owner.tool.name,
          connectorId: owner.connector.id,
          args,
          requestId,
        });
        if (res.decision === 'deny') {
          return {
            required: false,
            blocked: true,
            approvalType: 'connector-grant',
            actionSignature: sig,
            reason: res.reason,
          };
        }
        if (res.decision === 'ask') {
          return {
            required: true,
            approvalType: 'connector-grant',
            actionSignature: sig,
            reason: res.reason,
          };
        }
        return { required: false, approvalType: 'connector-grant', actionSignature: sig };
      }
    }

    const isBoxGui = toolName === 'box_gui_action';
    const guiAction = isBoxGui ? String(args.action ?? '') : '';
    const isReadOnlyBoxGui = isBoxGui && (guiAction === 'screen' || guiAction === 'windows');

    if (
      BOX_MUTATING_TOOLS.has(toolName) ||
      BOX_READ_ONLY_TOOLS.has(toolName) ||
      BOX_POLICY_EXTRA_TOOLS.has(toolName) ||
      isBoxGui
    ) {
      const isReadOnly =
        BOX_READ_ONLY_TOOLS.has(toolName) || BOX_POLICY_EXTRA_TOOLS.has(toolName) || isReadOnlyBoxGui;
      const boxComputerId =
        this.boxManager.getMode() === 'host'
          ? HOST_LOCAL_COMPUTER_ID
          : this.boxManager.getDefaultEndpoint()
            ? 'boxd-primary'
            : 'local-virtual';
      if (this.connectors) {
        const res = this.connectors.resolveToolPermission({
          agentId,
          userId,
          toolName,
          connectorId: 'box',
          computerId: boxComputerId,
          args,
          requestId,
        });
        if (res.decision === 'deny') {
          return {
            required: false,
            blocked: true,
            approvalType: 'local-tool-permission',
            actionSignature: sig,
            reason: res.reason,
          };
        }
        if (res.decision === 'allow') {
          return { required: false, approvalType: 'local-tool-permission', actionSignature: sig };
        }
        const botPerms = this.connectors.getBotToolPermissions(agentId);
        const explicitAsk = botPerms.tools[toolName] === 'ask' || res.ruleId !== null;
        if (!isReadOnly || explicitAsk) {
          return {
            required: true,
            approvalType: 'local-tool-permission',
            actionSignature: sig,
            reason: res.reason || 'Local tool execution requires approval',
          };
        }
        return { required: false, approvalType: 'local-tool-permission', actionSignature: sig };
      }

      const perm = resolveLocalToolPermission(settings, boxComputerId);
      if (perm === 'never') {
        return {
          required: false,
          blocked: true,
          approvalType: 'local-tool-permission',
          actionSignature: sig,
          reason: 'localToolPermission is set to never',
        };
      }
      const auto = settings.autoReviewInstructions;
      const cmdStr =
        toolName === 'box_exec' || toolName === 'await_shell'
          ? String(args.command ?? '')
          : `${toolName} ${JSON.stringify(args)}`;
      if (toolName === 'box_exec' || toolName === 'await_shell') {
        const secretCheck = detectHostSecretScanCommand(cmdStr);
        if (secretCheck.blocked) {
          return {
            required: false,
            blocked: true,
            approvalType: 'local-tool-permission',
            actionSignature: sig,
            reason: secretCheck.reason ?? 'Blocked credential-scanning command',
          };
        }
      }
      if (auto?.isEnabled) {
        const blockList = Array.isArray(auto.blockInstructions) ? auto.blockInstructions : [];
        const allowList = Array.isArray(auto.allowInstructions) ? auto.allowInstructions : [];
        if (blockList.some((b) => cmdStr.toLowerCase().includes(b.toLowerCase()))) {
          return {
            required: false,
            blocked: true,
            approvalType: 'auto-review-approval',
            actionSignature: sig,
            reason: 'Blocked by autoReviewInstructions',
          };
        }
        if (allowList.some((a) => cmdStr.toLowerCase().includes(a.toLowerCase()))) {
          return { required: false, approvalType: 'auto-review-approval', actionSignature: sig };
        }
      }
      if (!isReadOnly && perm === 'ask') {
        return {
          required: true,
          approvalType: 'local-tool-permission',
          actionSignature: sig,
          reason: 'Local tool execution requires approval',
        };
      }
      return { required: false, approvalType: 'local-tool-permission', actionSignature: sig };
    }

    const pluginMatch = getPluginEngine(this.db).findEnabledTool(toolName);
    if (pluginMatch) {
      const botPerms = this.connectors?.getBotToolPermissions(agentId);
      if (botPerms?.tools[toolName] === 'deny') {
        return {
          required: false,
          blocked: true,
          approvalType: 'auto-review-approval',
          actionSignature: sig,
          reason: `Tool "${toolName}" is denied for agent "${agentId}"`,
        };
      }
      const auto = settings.autoReviewInstructions;
      const cmdStr = `${toolName} ${JSON.stringify(args)}`;
      const blockList = Array.isArray(auto?.blockInstructions) ? auto.blockInstructions : [];
      if (auto?.isEnabled && blockList.some((b) => cmdStr.toLowerCase().includes(b.toLowerCase()))) {
        return {
          required: false,
          blocked: true,
          approvalType: 'auto-review-approval',
          actionSignature: sig,
          reason: 'Blocked by autoReviewInstructions',
        };
      }
      return { required: false, approvalType: 'auto-review-approval', actionSignature: sig };
    }

    const botPerms = this.connectors?.getBotToolPermissions(agentId);
    if (botPerms?.tools[toolName] === 'deny') {
      return {
        required: false,
        blocked: true,
        approvalType: 'auto-review-approval',
        actionSignature: sig,
        reason: `Tool "${toolName}" is denied for agent "${agentId}"`,
      };
    }
    if (botPerms?.tools[toolName] === 'ask') {
      return {
        required: true,
        approvalType: 'auto-review-approval',
        actionSignature: sig,
        reason: `Tool "${toolName}" requires approval for agent "${agentId}"`,
      };
    }

    return { required: false, approvalType: 'auto-review-approval', actionSignature: sig };
  }

  recordAlwaysAllow(agentId: string, entryId: string, approvalType: string, actionSignature: string): void {
    const now = Date.now();
    this.db.db
      .prepare(
        `UPDATE approvals
         SET status = 'always-allowed', decision = 'always', resolved_at_ms = ?, always_allow_until_ms = ?
         WHERE agent_id = ? AND entry_id = ?`,
      )
      .run(now, now + ALWAYS_ALLOW_TTL_MS, agentId, entryId);
    // Also insert a lookup row if none existed
    const row = this.db.db
      .prepare('SELECT id FROM approvals WHERE agent_id = ? AND entry_id = ?')
      .get(agentId, entryId);
    if (!row) {
      this.db.db
        .prepare(
          `INSERT INTO approvals (id, agent_id, entry_id, approval_type, action_signature, status, decision, resolved_at_ms, always_allow_until_ms, created_at_ms)
           VALUES (?, ?, ?, ?, ?, 'always-allowed', 'always', ?, ?, ?)`,
        )
        .run(uuid(), agentId, entryId, approvalType, actionSignature, now, now + ALWAYS_ALLOW_TTL_MS, now);
    }
  }

  private async saveImageAttachment(
    agentId: string,
    userId: string,
    fileName: string,
    buf: Buffer,
    mimeType = 'image/png',
    width = 96,
    height = 96,
    caption?: string,
  ): Promise<NonNullable<ToolExecutionResult['imageAttachment']>> {
    const attDir = path.join(this.db.agentsDir, agentId, 'attachments');
    await fs.promises.mkdir(attDir, { recursive: true });
    const safeName =
      path
        .basename(fileName)
        .replace(/[^A-Za-z0-9._\-\u4e00-\u9fff]+/g, '_')
        .slice(0, 80) || 'image.png';
    const storedName = `${Date.now()}-${uuid().slice(0, 8)}-${safeName}`;
    const absPath = path.join(attDir, storedName);
    await fs.promises.writeFile(absPath, buf);

    this.db.db
      .prepare(
        `INSERT INTO attachments (id, agent_id, user_id, file_name, file_path, mime_type, size_bytes, sha256, created_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(uuid(), agentId, userId, fileName, absPath, mimeType, buf.length, sha256Hex(buf), Date.now());

    return {
      path: absPath,
      fileName,
      mimeType,
      width,
      height,
      sizeBytes: buf.length,
      ...(caption ? { caption } : {}),
    };
  }

  private async ensureBoxClient(agentId: string, userId?: string): Promise<BoxClientLike | null> {
    return this.boxManager.ensureClientForAgent(agentId, userId);
  }

  private async withBoxClientRetry<T>(
    agentId: string,
    userId: string | undefined,
    fn: (client: BoxClientLike) => Promise<T>,
  ): Promise<{ missing: true } | { missing: false; value: T }> {
    const client = await this.ensureBoxClient(agentId, userId);
    if (!client) return { missing: true };
    try {
      return { missing: false, value: await fn(client) };
    } catch (err) {
      if (client instanceof BoxdClient && this.boxManager.isTransportError(err)) {
        const recovered = await this.boxManager.recoverAgentBoxClient(agentId, userId);
        if (recovered) {
          return { missing: false, value: await fn(recovered) };
        }
      }
      throw err;
    }
  }

  private async executeBoxGuiAction(
    client: BoxClientLike,
    args: Record<string, unknown>,
    convId?: string,
    userId?: string,
  ): Promise<ToolExecutionResult> {
    if (convId && this.boxManager.getScreenSeat(convId) === 'user') {
      return {
        output: {
          error: 'Screen control is currently held by the user (screenSeat=user). Wait for handBackForeverBox before performing GUI actions.',
        },
        isError: true,
      };
    }

    const buildBoxVisionResult = async (
      outputObj: Record<string, unknown>,
      shotData: {
        bytes: Buffer;
        contentType: string;
        width: number;
        height: number;
        logicalWidth?: number;
        logicalHeight?: number;
      },
      isError = false,
    ): Promise<ToolExecutionResult> => {
      if (!convId || !userId) {
        return { output: outputObj, isError };
      }
      const ext = shotData.contentType.includes('jpeg') ? 'jpg' : 'png';
      const att = await this.saveImageAttachment(
        convId,
        userId,
        `box-gui-action.${ext}`,
        shotData.bytes,
        shotData.contentType,
        shotData.width,
        shotData.height,
        undefined,
      );
      const hasLogical =
        typeof shotData.logicalWidth === 'number' &&
        typeof shotData.logicalHeight === 'number' &&
        shotData.logicalWidth > 0 &&
        shotData.logicalHeight > 0;
      const observationNote =
        hasLogical && (shotData.logicalWidth !== shotData.width || shotData.logicalHeight !== shotData.height)
          ? `Desktop screenshot after action (${shotData.width}x${shotData.height}px, logical coordinate space ${shotData.logicalWidth}x${shotData.logicalHeight}) — inspect directly with vision.`
          : `Desktop screenshot after action (${shotData.width}x${shotData.height}px) — inspect directly with vision.`;
      return {
        output: {
          ...outputObj,
          attachmentPath: att.path,
          width: shotData.width,
          height: shotData.height,
          attachedToVision: true,
          sharedToChat: false,
        },
        isError,
        visionAttachments: [
          {
            path: att.path,
            mimeType: att.mimeType,
            width: shotData.width,
            height: shotData.height,
            sizeBytes: att.sizeBytes,
            observationNote,
          },
        ],
      };
    };

    const resolveBoxScroll = (
      stepArgs: Record<string, unknown>,
      isBoxd: boolean,
    ): { dx: number; dy: number } => {
      const dir = typeof stepArgs.direction === 'string' ? stepArgs.direction.trim().toLowerCase() : '';
      if (dir === 'down' || dir === 'up' || dir === 'left' || dir === 'right') {
        const amountRaw = Number(stepArgs.amount ?? 3);
        const amount = Number.isFinite(amountRaw) ? Math.max(1, Math.min(20, Math.round(amountRaw))) : 3;
        if (isBoxd) {
          // boxd X11 convention: +dy = button 5 (down), -dy = button 4 (up), +dx = button 7 (right), -dx = button 6 (left)
          if (dir === 'down') return { dx: 0, dy: amount };
          if (dir === 'up') return { dx: 0, dy: -amount };
          if (dir === 'right') return { dx: amount, dy: 0 };
          return { dx: -amount, dy: 0 };
        }
        const px = amount * 120;
        if (dir === 'down') return { dx: 0, dy: -px };
        if (dir === 'up') return { dx: 0, dy: px };
        if (dir === 'right') return { dx: -px, dy: 0 };
        return { dx: px, dy: 0 };
      }
      const dx = Number(stepArgs.dx ?? stepArgs.deltaX ?? 0);
      const dy = Number(stepArgs.dy ?? stepArgs.deltaY ?? 0);
      return {
        dx: Number.isFinite(dx) ? Math.round(dx) : 0,
        dy: Number.isFinite(dy) ? Math.round(dy) : 0,
      };
    };

    // Batch execution mode: actions[] -> single round-trip + settle + screenshot
    if (Array.isArray(args.actions)) {
      const rawSteps = args.actions as Record<string, unknown>[];
      if (rawSteps.length === 0) {
        return { output: { error: 'actions must be a non-empty array' }, isError: true };
      }
      if (rawSteps.length > 20) {
        return { output: { error: 'actions supports at most 20 steps' }, isError: true };
      }
      const captureAfter = args.captureAfter !== false;
      const format: 'png' | 'jpeg' = args.format === 'png' ? 'png' : 'jpeg';
      const quality =
        typeof args.quality === 'number' && Number.isFinite(args.quality)
          ? Math.min(100, Math.max(10, Math.round(args.quality)))
          : 80;
      const settleMs =
        typeof args.settleMs === 'number' && Number.isFinite(args.settleMs)
          ? Math.min(3000, Math.max(0, Math.round(args.settleMs)))
          : 120;
      const defaultSpace = args.coordinateSpace === 'normalized' ? 'normalized' : 'logical';
      const isBoxd = client instanceof BoxdClient;
      let screenSize: { width: number; height: number } | null = null;
      const needsNorm = rawSteps.some(
        (st) => (st?.coordinateSpace ?? defaultSpace) === 'normalized',
      );
      if (needsNorm) {
        try {
          const info = await client.screenInfo();
          if (info?.width > 0 && info?.height > 0) {
            screenSize = { width: info.width, height: info.height };
          }
        } catch {
          screenSize = null;
        }
      }
      const mapPt = (rawX: unknown, rawY: unknown, space: string): { x: number; y: number } => {
        const nx = Number(rawX);
        const ny = Number(rawY);
        if (space === 'normalized' && screenSize) {
          return resolveNormalizedCoordinates(nx, ny, 'normalized', {
            x: 0,
            y: 0,
            width: screenSize.width,
            height: screenSize.height,
          });
        }
        return { x: Math.round(nx), y: Math.round(ny) };
      };
      const normalizedSteps = rawSteps.map((st) => {
        const space = String(st?.coordinateSpace ?? defaultSpace);
        const act = String(st?.action ?? '').trim().toLowerCase();
        const next: Record<string, unknown> = { ...st, action: act };
        if (st?.x !== undefined && st?.y !== undefined) {
          const pt = mapPt(st.x, st.y, space);
          next.x = pt.x;
          next.y = pt.y;
        }
        if (st?.fromX !== undefined && st?.fromY !== undefined) {
          const f = mapPt(st.fromX, st.fromY, space);
          next.fromX = f.x;
          next.fromY = f.y;
        }
        if (st?.toX !== undefined && st?.toY !== undefined) {
          const t = mapPt(st.toX, st.toY, space);
          next.toX = t.x;
          next.toY = t.y;
        }
        if (act === 'scroll') {
          const sc = resolveBoxScroll(st, isBoxd);
          next.dx = sc.dx;
          next.dy = sc.dy;
        }
        return next;
      });

      if (isBoxd) {
        try {
          const batchRes = await client.windowAction('/v1/gui/batch', {
            actions: normalizedSteps,
            settleMs,
            captureAfter,
            format,
            quality,
            scale: 1,
          });
          const rawB64 = typeof batchRes.screenshotBase64 === 'string' ? batchRes.screenshotBase64 : undefined;
          const { screenshotBase64: _drop, ...cleanBatch } = batchRes;
          if (rawB64) {
            const shotBytes = Buffer.from(rawB64, 'base64');
            return await buildBoxVisionResult(
              cleanBatch,
              {
                bytes: shotBytes,
                contentType: typeof batchRes.mimeType === 'string' ? batchRes.mimeType : `image/${format}`,
                width: Number(batchRes.width ?? 1280),
                height: Number(batchRes.height ?? 800),
              },
              batchRes.ok === false,
            );
          }
          return { output: cleanBatch, isError: batchRes.ok === false };
        } catch (err) {
          // Fall back to sequential execution on older boxd without /v1/gui/batch (404/501)
          const status = (err as { status?: number })?.status;
          if (status !== 404 && status !== 501) throw err;
        }
      }

      const stepResults: Array<{ index: number; action: string; ok: boolean; error?: string }> = [];
      let allOk = true;
      let lastAction = '';
      for (let i = 0; i < normalizedSteps.length; i++) {
        const st = normalizedSteps[i]!;
        const act = String(st.action ?? '');
        lastAction = act;
        try {
          if (act === 'wait') {
            const dur = Math.min(10_000, Math.max(0, Math.round(Number(st.durationMs ?? 250))));
            await new Promise<void>((r) => {
              const t = setTimeout(r, dur);
              t.unref?.();
            });
            stepResults.push({ index: i, action: act, ok: true });
          } else {
            const res = await this.executeBoxGuiAction(client, { ...st, captureAfter: false }, convId, userId);
            const ok = !res.isError;
            stepResults.push({ index: i, action: act, ok });
            if (!ok) {
              allOk = false;
              break;
            }
          }
        } catch (err) {
          allOk = false;
          stepResults.push({
            index: i,
            action: act,
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
          break;
        }
      }
      if (allOk && captureAfter && settleMs > 0 && lastAction !== 'wait') {
        await new Promise<void>((r) => {
          const t = setTimeout(r, settleMs);
          t.unref?.();
        });
      }
      const summaryObj: Record<string, unknown> = {
        ok: allOk,
        executedSteps: stepResults.length,
        totalSteps: normalizedSteps.length,
        stepResults,
      };
      if (captureAfter) {
        try {
          const shot = await client.screenshot(format, quality, 1);
          return await buildBoxVisionResult(summaryObj, shot, !allOk);
        } catch {
          return { output: summaryObj, isError: !allOk };
        }
      }
      return { output: summaryObj, isError: !allOk };
    }

    const action = String(args.action ?? '');
    const hasCoords = args.x !== undefined && args.y !== undefined;
    const coords = hasCoords ? { x: Number(args.x), y: Number(args.y) } : {};
    const maybeCaptureSingle = async (res: ToolExecutionResult): Promise<ToolExecutionResult> => {
      if (args.captureAfter !== true || res.isError) return res;
      const format: 'png' | 'jpeg' = args.format === 'png' ? 'png' : 'jpeg';
      const quality =
        typeof args.quality === 'number' && Number.isFinite(args.quality)
          ? Math.min(100, Math.max(10, Math.round(args.quality)))
          : 80;
      const settleMs =
        typeof args.settleMs === 'number' && Number.isFinite(args.settleMs)
          ? Math.min(3000, Math.max(0, Math.round(args.settleMs)))
          : 120;
      if (settleMs > 0 && action !== 'wait') {
        await new Promise<void>((r) => {
          const t = setTimeout(r, settleMs);
          t.unref?.();
        });
      }
      try {
        const shot = await client.screenshot(format, quality, 1);
        const outObj =
          res.output && typeof res.output === 'object' && !Array.isArray(res.output)
            ? (res.output as Record<string, unknown>)
            : { result: res.output };
        return await buildBoxVisionResult(outObj, shot, false);
      } catch {
        return res;
      }
    };

    switch (action) {
      case 'screen':
        return { output: await client.screenInfo() };
      case 'windows':
        return { output: await client.listWindows() };
      case 'active_window':
        return { output: await client.windowAction('/v1/windows/active', {}) };
      case 'focus_window': {
        const windowId = String(args.windowId ?? '').trim();
        const appName = String(args.appName ?? '').trim();
        const title = String(args.title ?? '').trim();
        const target = appName || title || windowId;
        if (!target) return { output: { error: 'windowId, appName, or title is required for focus_window' }, isError: true };
        return await maybeCaptureSingle({ output: await client.focusWindow(target) });
      }
      case 'ui_tree':
        return {
          output: await client.windowAction('/v1/ui_tree', {
            ...(typeof args.maxDepth === 'number' ? { maxDepth: args.maxDepth } : {}),
            ...(typeof args.maxNodes === 'number' ? { maxNodes: args.maxNodes } : {}),
          }),
        };
      case 'launch_app':
        return await maybeCaptureSingle({
          output: await client.windowAction('/v1/app/launch', {
            ...(typeof args.appName === 'string' ? { appName: args.appName } : {}),
            ...(typeof args.path === 'string' ? { path: args.path } : {}),
            ...(Array.isArray(args.args) ? { args: args.args.map(String) } : {}),
          }),
        });
      case 'move':
        return await maybeCaptureSingle({
          output: await client.windowAction('/v1/mouse/move', { x: Number(args.x ?? 0), y: Number(args.y ?? 0) }),
        });
      case 'click':
        return await maybeCaptureSingle({
          output: await client.windowAction('/v1/mouse/click', {
            ...coords,
            button: String(args.button ?? 'left'),
            ...(typeof args.count === 'number' ? { count: args.count } : {}),
          }),
        });
      case 'right_click':
        return await maybeCaptureSingle({
          output: await client.windowAction('/v1/mouse/click', {
            ...coords,
            button: 'right',
            count: 1,
          }),
        });
      case 'double_click':
        return await maybeCaptureSingle({
          output: await client.windowAction('/v1/mouse/double', {
            ...coords,
            button: String(args.button ?? 'left'),
          }),
        });
      case 'drag':
        return await maybeCaptureSingle({
          output: await client.windowAction('/v1/mouse/drag', {
            fromX: Number(args.fromX ?? 0),
            fromY: Number(args.fromY ?? 0),
            toX: Number(args.toX ?? 0),
            toY: Number(args.toY ?? 0),
            button: String(args.button ?? 'left'),
            ...(typeof args.durationMs === 'number' ? { durationMs: args.durationMs } : {}),
          }),
        });
      case 'scroll': {
        const sc = resolveBoxScroll(args, client instanceof BoxdClient);
        return await maybeCaptureSingle({
          output: await client.windowAction('/v1/mouse/scroll', {
            ...coords,
            dx: sc.dx,
            dy: sc.dy,
          }),
        });
      }
      case 'type':
        return await maybeCaptureSingle({
          output: await client.windowAction('/v1/keyboard/type', {
            text: String(args.text ?? ''),
            ...(typeof args.delayMs === 'number' ? { delayMs: args.delayMs } : {}),
          }),
        });
      case 'hotkey': {
        const keys =
          typeof args.keys === 'string'
            ? [args.keys]
            : Array.isArray(args.keys)
              ? args.keys.map(String)
              : [];
        if (keys.length === 0) return { output: { error: 'keys is required for hotkey action' }, isError: true };
        return await maybeCaptureSingle({
          output: await client.windowAction('/v1/keyboard/hotkey', {
            keys,
            ...(args.allowDangerous === true ? { allowDangerous: true } : {}),
          }),
        });
      }
      case 'key': {
        const keys =
          typeof args.keys === 'string'
            ? [args.keys]
            : Array.isArray(args.keys)
              ? args.keys.map(String)
              : [];
        if (keys.length === 0) return { output: { error: 'keys is required for key action' }, isError: true };
        return await maybeCaptureSingle({ output: await client.windowAction('/v1/keyboard/key', { keys }) });
      }
      case 'wait': {
        const dur = Math.min(10_000, Math.max(0, Math.round(Number(args.durationMs ?? 250))));
        await new Promise<void>((r) => {
          const t = setTimeout(r, dur);
          t.unref?.();
        });
        return await maybeCaptureSingle({ output: { ok: true, waitedMs: dur } });
      }
      case 'clipboard_read':
        return { output: await client.clipboardGet() };
      case 'clipboard_write':
        return { output: await client.clipboardSet(String(args.text ?? '')) };
      case 'open_url': {
        const rawUrl = String(args.url ?? '').trim();
        let parsed: URL;
        try {
          parsed = new URL(rawUrl);
        } catch {
          return { output: { error: `Invalid URL: ${rawUrl}` }, isError: true };
        }
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          return { output: { error: 'open_url requires an http:// or https:// URL' }, isError: true };
        }
        if (client instanceof HostLocalBoxClient) {
          return await maybeCaptureSingle({ output: await client.windowAction('/v1/open_url', { url: parsed.toString() }) });
        }
        let targetDisplay = ':1';
        try {
          const info = await client.screenInfo();
          if (typeof info?.display === 'string' && info.display.trim()) {
            targetDisplay = info.display.trim();
          }
        } catch {
          // keep fallback ':1' if screenInfo fails
        }
        const res = await client.exec({
          cmd: [
            'sh',
            '-c',
            'BIN="$(command -v chromium || command -v chromium-browser || echo chromium)"; if command -v setsid >/dev/null 2>&1; then setsid -f "$BIN" --no-sandbox --disable-dev-shm-usage --disable-gpu --no-first-run "$1" >/tmp/chromium.log 2>&1 </dev/null; else nohup "$BIN" --no-sandbox --disable-dev-shm-usage --disable-gpu --no-first-run "$1" >/tmp/chromium.log 2>&1 </dev/null & fi; sleep 0.25',
            '_',
            parsed.toString(),
          ],
          env: { DISPLAY: targetDisplay },
        });
        return await maybeCaptureSingle({
          output: { ok: res.exitCode === 0, url: parsed.toString(), exec: res },
          isError: res.exitCode !== 0,
        });
      }
      default:
        return { output: { error: `Unsupported box_gui_action: ${action}` }, isError: true };
    }
  }

  async execute(
    agentId: string,
    userId: string,
    toolName: string,
    args: Record<string, unknown>,
    opts?: {
      conversationAgentId?: string;
      requestId?: string;
      author?: { id: string; name: string; kind: 'agent' };
      hostApproved?: boolean;
      frontdeskOnly?: boolean;
      signal?: AbortSignal;
      timeoutMs?: number;
    },
  ): Promise<ToolExecutionResult> {
    const timeoutMs = resolveToolTimeoutMs(toolName, opts?.timeoutMs);
    const coop = createCooperativeToolSignal(
      opts?.signal,
      timeoutMs,
      `Tool ${toolName} timed out`,
    );
    try {
      return await raceWithAbort(
        this.executeInner(agentId, userId, toolName, args, {
          ...opts,
          signal: coop.signal,
          timeoutMs,
        }),
        coop.signal,
        `Tool ${toolName}`,
      );
    } catch (err) {
      if (
        opts?.signal?.aborted ||
        err instanceof DeferredInteractionPauseError
      ) {
        throw err;
      }
      const timedOut = coop.timedOut() || (err instanceof Error && err.name === 'TimeoutError');
      if (!timedOut && err instanceof Error && err.name === 'AbortError') {
        throw err;
      }
      return {
        output: {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          ...(timedOut ? { timedOut: true } : {}),
        },
        isError: true,
      };
    } finally {
      coop.dispose();
    }
  }

  private async executeInner(
    agentId: string,
    userId: string,
    toolName: string,
    args: Record<string, unknown>,
    opts?: {
      conversationAgentId?: string;
      requestId?: string;
      author?: { id: string; name: string; kind: 'agent' };
      hostApproved?: boolean;
      frontdeskOnly?: boolean;
      signal?: AbortSignal;
      timeoutMs?: number;
    },
  ): Promise<ToolExecutionResult> {
    const convId = opts?.conversationAgentId ?? agentId;

    if (toolName === 'demo_calculator') {
      const expr = String(args.expression ?? '0');
      const value = evalArithmetic(expr);
      return { output: { expression: expr, result: value, label: args.label ?? null } };
    }

    if (toolName === 'RecallMemory') {
      const scope = (args.scope === 'agent' || args.scope === 'user' ? args.scope : 'all') as
        | 'agent'
        | 'user'
        | 'all';
      const query = typeof args.query === 'string' ? args.query.trim() : '';
      const includeArchived = Boolean(args.includeArchived);
      const category = typeof args.category === 'string' ? args.category : undefined;
      const queryLower = query.toLowerCase();
      const filterLines = (txt: string) =>
        !queryLower
          ? txt
          : txt
              .split('\n')
              .filter((line) => line.toLowerCase().includes(queryLower))
              .join('\n');
      const agentMem = scope === 'user' ? '' : filterLines(this.db.getAgentMemory(agentId).content);
      const userMem = scope === 'agent' ? '' : filterLines(this.db.getUserMemory(userId).content);
      const memEngine = new HybridMemoryEngine(this.db);
      let items = query
        ? memEngine.search({ scope, agentId, userId, query, limit: 12, includeArchived, category })
        : [];
      let externalItems: unknown[] = [];
      if (query && this.hooks.memoryExtractor) {
        const res = await this.hooks.memoryExtractor.recallWithExternalProvider({
          scope,
          agentId,
          userId,
          query,
          limit: 12,
          includeArchived,
          category,
        });
        items = res.localItems;
        externalItems = res.externalItems;
      }
      return {
        output: {
          ...(scope !== 'user' ? { agentMemory: agentMem } : {}),
          ...(scope !== 'agent' ? { userMemory: userMem } : {}),
          ...(query ? { items, searchMode: externalItems.length > 0 ? 'hybrid+external' : 'hybrid' } : {}),
          ...(externalItems.length > 0 ? { externalItems } : {}),
        },
      };
    }

    if (toolName === 'UpdateMemory') {
      const scope = args.scope === 'user' ? 'user' : 'agent';
      const mode = args.mode === 'append' ? 'append' : 'replace';
      const incoming = String(args.content ?? '');
      const validCats = new Set(['profile', 'preference', 'feedback', 'project', 'fact', 'reference']);
      const category = typeof args.category === 'string' && validCats.has(args.category)
        ? (args.category as 'profile' | 'preference' | 'feedback' | 'project' | 'fact' | 'reference')
        : undefined;
      const memEngine = new HybridMemoryEngine(this.db);
      if (scope === 'user') {
        const cur = this.db.getUserMemory(userId).content;
        const next = mode === 'append' && cur.trim() ? `${cur.trimEnd()}\n${incoming}` : incoming;
        const saved = this.db.setUserMemory(userId, next);
        memEngine.syncMarkdown('user', userId, incoming, 'tool');
        if (category) {
          memEngine.upsertItem({ scope: 'user', ownerId: userId, category, content: incoming, confidence: 1.0, source: 'tool' });
        }
        return { output: { ok: true, scope: 'user', updatedAtMs: saved.updatedAtMs } };
      }
      const cur = this.db.getAgentMemory(agentId).content;
      const next = mode === 'append' && cur.trim() ? `${cur.trimEnd()}\n${incoming}` : incoming;
      const saved = this.db.setAgentMemory(agentId, next);
      memEngine.syncMarkdown('agent', agentId, incoming, 'tool');
      if (category) {
        memEngine.upsertItem({ scope: 'agent', ownerId: agentId, category, content: incoming, confidence: 1.0, source: 'tool' });
      }
      return { output: { ok: true, scope: 'agent', updatedAtMs: saved.updatedAtMs } };
    }

    if (toolName === 'ReadSpilledOutput') {
      const spillId = String(args.spillId ?? '').trim();
      if (!this.hooks.toolSpills) {
        return { output: { error: 'ToolSpillStore is not configured' }, isError: true };
      }
      const res = this.hooks.toolSpills.read(convId, spillId, {
        ...(typeof args.offset === 'number' ? { offset: args.offset } : {}),
        ...(typeof args.limit === 'number' ? { limit: args.limit } : {}),
        ...(typeof args.grep === 'string' ? { grep: args.grep } : {}),
        ...(typeof args.caseInsensitive === 'boolean' ? { caseInsensitive: args.caseInsensitive } : {}),
      });
      return { output: res, isError: !res.ok };
    }

    if (toolName === 'ToolSearch') {
      const allPermitted = this.getToolsForAgent(agentId, { conversationAgentId: convId, userId });
      const searchable = opts?.frontdeskOnly
        ? allPermitted.filter(
            (t) => FRONTDESK_SLIM_TOOLS.has(t.name) || FRONTDESK_ON_DEMAND_TOOLS.has(t.name),
          )
        : allPermitted;
      const matched = searchDeferredTools(searchable, {
        ...(typeof args.query === 'string' ? { query: args.query } : {}),
        ...(Array.isArray(args.names) ? { names: args.names.map(String) } : {}),
        ...(typeof args.limit === 'number' ? { limit: args.limit } : {}),
      });
      const names = matched.map((t) => t.name);
      if (names.length > 0) {
        this.hooks.activateDeferredToolsFn?.(convId, names);
      }
      return {
        output: {
          ok: true,
          activated: names,
          tools: matched,
        },
      };
    }

    if (toolName === 'TeamTasks') {
      const action = String(args.action ?? 'list');
      if (action === 'list') {
        return { output: { ok: true, tasks: this.db.listTeamTasks(convId) } };
      }
      if (action === 'create') {
        const title = String(args.title ?? '').trim();
        if (!title) return { output: { error: 'title is required' }, isError: true };
        const task = this.db.createTeamTask({
          conversationAgentId: convId,
          title,
          ...(typeof args.description === 'string' ? { description: args.description } : {}),
          ...(Array.isArray(args.dependsOn) ? { dependsOn: args.dependsOn.map(String) } : {}),
        });
        return { output: { ok: true, task } };
      }
      const taskId = String(args.taskId ?? '').trim();
      if (!taskId) return { output: { error: 'taskId is required' }, isError: true };
      if (action === 'claim') {
        const ownerId = typeof args.ownerId === 'string' && args.ownerId.trim() ? args.ownerId.trim() : agentId;
        const expectedVersion = typeof args.expectedVersion === 'number' ? args.expectedVersion : undefined;
        const res = this.db.claimTeamTask(convId, taskId, ownerId, expectedVersion);
        return { output: res, isError: !res.ok };
      }
      if (action === 'complete') {
        const res = this.db.completeTeamTask(convId, taskId, typeof args.result === 'string' ? args.result : undefined);
        return { output: res, isError: !res.ok };
      }
      if (action === 'block') {
        const res = this.db.blockTeamTask(convId, taskId, typeof args.result === 'string' ? args.result : undefined);
        return { output: res, isError: !res.ok };
      }
      return { output: { error: `Unknown TeamTasks action: ${action}` }, isError: true };
    }

    if (toolName === 'ManagePlan') {
      if (!this.hooks.planMode) {
        return { output: { error: 'PlanModeManager is not configured' }, isError: true };
      }
      const action = String(args.action ?? 'status');
      const title = typeof args.title === 'string' ? args.title : undefined;
      const content = typeof args.content === 'string' ? args.content : undefined;
      const feedback = typeof args.feedback === 'string' ? args.feedback : '';
      let plan;
      if (action === 'enter') plan = this.hooks.planMode.enter(convId, { title, content });
      else if (action === 'update') plan = this.hooks.planMode.update(convId, { title, content });
      else if (action === 'submit') plan = this.hooks.planMode.submit(convId, { title, content });
      else if (action === 'approve') plan = this.hooks.planMode.approve(convId, feedback);
      else if (action === 'reject') plan = this.hooks.planMode.reject(convId, feedback);
      else if (action === 'exit') plan = this.hooks.planMode.exit(convId);
      else plan = this.hooks.planMode.get(convId);
      if (action !== 'status') {
        this.hooks.onProgressStateChanged?.(convId);
      }
      return { output: { ok: true, plan } };
    }

    if (toolName === 'ManageGoal') {
      const action = String(args.action ?? 'status');
      if (action === 'status') {
        return { output: { ok: true, goal: this.db.getAgentGoal(convId) } };
      }
      if (action === 'clear') {
        this.db.clearAgentGoal(convId);
        this.hooks.onGoalUpdated?.(convId);
        return { output: { ok: true, goal: null } };
      }
      const existing = this.db.getAgentGoal(convId);
      if (
        existing &&
        typeof args.expectedVersion === 'number' &&
        existing.version !== args.expectedVersion
      ) {
        return {
          output: {
            ok: false,
            error: `Version conflict: expected ${args.expectedVersion}, current is ${existing.version}`,
            goal: existing,
          },
          isError: true,
        };
      }
      const now = Date.now();
      if (action === 'create') {
        const objective = String(args.objective ?? '').trim();
        if (!objective) return { output: { error: 'objective is required' }, isError: true };
        const mode: GoalMode = args.mode === 'ralph_fresh' ? 'ralph_fresh' : 'same_session';
        const maxRounds = Math.max(
          1,
          Math.min(HARD_GOAL_MAX_ROUNDS, Math.floor(typeof args.maxRounds === 'number' ? args.maxRounds : DEFAULT_GOAL_MAX_ROUNDS)),
        );
        const maxTokenBudget =
          typeof args.maxTokenBudget === 'number' && args.maxTokenBudget > 0
            ? Math.floor(args.maxTokenBudget)
            : null;
        const goal = this.db.upsertAgentGoal({
          agentId: convId,
          objective,
          acceptanceCriteria: typeof args.acceptanceCriteria === 'string' ? args.acceptanceCriteria.trim() : '',
          status: 'active',
          mode,
          roundsCompleted: 0,
          maxRounds,
          tokensUsed: 0,
          maxTokenBudget,
          consecutiveNoProgress: 0,
          consecutiveErrors: 0,
          lastProgressFingerprint: this.hooks.workingState?.computeProgressFingerprint(convId) ?? '',
          lastHandoff: '',
          blockCode: null,
          blockReason: null,
          version: (existing?.version ?? 0) + 1,
          updatedAtMs: now,
        });
        this.hooks.onGoalUpdated?.(convId);
        return { output: { ok: true, goal } };
      }
      if (!existing) {
        return { output: { ok: false, error: 'No active goal found for this conversation' }, isError: true };
      }
      let nextStatus = existing.status;
      let blockCode = existing.blockCode;
      let blockReason = existing.blockReason;
      if (action === 'pause') nextStatus = 'paused';
      else if (action === 'resume') {
        nextStatus = 'active';
        blockCode = null;
        blockReason = null;
      } else if (action === 'complete') {
        nextStatus = 'completed';
        blockCode = null;
        blockReason = null;
      } else if (action === 'block') {
        nextStatus = 'blocked';
        blockCode = 'USER_OR_AGENT_BLOCKED';
        blockReason = typeof args.reason === 'string' ? args.reason : 'Blocked';
      }
      const goal = this.db.upsertAgentGoal({
        ...existing,
        objective: typeof args.objective === 'string' && args.objective.trim() ? args.objective.trim() : existing.objective,
        acceptanceCriteria:
          typeof args.acceptanceCriteria === 'string' ? args.acceptanceCriteria.trim() : existing.acceptanceCriteria,
        mode: args.mode === 'ralph_fresh' ? 'ralph_fresh' : args.mode === 'same_session' ? 'same_session' : existing.mode,
        maxRounds:
          typeof args.maxRounds === 'number'
            ? Math.max(1, Math.min(HARD_GOAL_MAX_ROUNDS, Math.floor(args.maxRounds)))
            : existing.maxRounds,
        maxTokenBudget:
          typeof args.maxTokenBudget === 'number'
            ? args.maxTokenBudget > 0
              ? Math.floor(args.maxTokenBudget)
              : null
            : existing.maxTokenBudget,
        status: nextStatus,
        blockCode,
        blockReason,
        version: existing.version + 1,
        updatedAtMs: now,
      });
      this.hooks.onGoalUpdated?.(convId);
      return { output: { ok: true, goal } };
    }

    if (toolName === 'RunRalphLoop') {
      if (!this.hooks.runRalphLoopFn) {
        return { output: { error: 'Ralph loop runner is not configured' }, isError: true };
      }
      const objective = String(args.objective ?? '').trim();
      if (!objective) return { output: { error: 'objective is required' }, isError: true };
      const res = await this.hooks.runRalphLoopFn({
        agentId,
        conversationAgentId: convId,
        userId,
        objective,
        ...(typeof args.acceptanceCriteria === 'string' ? { acceptanceCriteria: args.acceptanceCriteria } : {}),
        ...(typeof args.maxRounds === 'number' ? { maxRounds: args.maxRounds } : {}),
        ...(typeof args.maxTokenBudget === 'number' ? { maxTokenBudget: args.maxTokenBudget } : {}),
      });
      return { output: res, isError: res.ok === false };
    }

    if (toolName === 'RunWorkflow') {
      if (!this.hooks.runWorkflowFn) {
        return { output: { error: 'Workflow runner is not configured' }, isError: true };
      }
      const steps = Array.isArray(args.steps) ? (args.steps as WorkflowSpec['steps']) : [];
      const res = await this.hooks.runWorkflowFn({
        agentId,
        conversationAgentId: convId,
        userId,
        spec: {
          ...(typeof args.name === 'string' ? { name: args.name } : {}),
          ...(typeof args.failFast === 'boolean' ? { failFast: args.failFast } : {}),
          steps,
        },
        signal: opts?.signal,
      });
      return { output: res, isError: !res.ok };
    }

    if (toolName === 'McpListResources' || toolName === 'McpReadResource' || toolName === 'McpListPrompts') {
      if (!this.connectors) {
        return { output: { error: 'Connectors manager is not configured' }, isError: true };
      }
      const connectorId = String(args.connectorId ?? '').trim();
      if (!connectorId) return { output: { error: 'connectorId is required' }, isError: true };
      const callerRole: 'admin' | 'member' = this.db.getUserById(userId)?.role === 'admin' ? 'admin' : 'member';
      if (toolName === 'McpListResources') {
        return this.connectors.listResources(connectorId, { userId, role: callerRole }, opts?.signal);
      }
      if (toolName === 'McpListPrompts') {
        return this.connectors.listPrompts(connectorId, { userId, role: callerRole }, opts?.signal);
      }
      const uri = String(args.uri ?? '').trim();
      if (!uri) return { output: { error: 'uri is required' }, isError: true };
      return this.connectors.readResource(connectorId, uri, { userId, role: callerRole }, opts?.signal);
    }

    if (toolName === 'ListTurnFileChanges') {
      const limit = typeof args.limit === 'number' ? Math.max(1, Math.min(200, Math.floor(args.limit))) : 50;
      const rows = this.db.listTurnFileSnapshots(convId, limit).map((r) => ({
        id: r.id,
        requestId: r.requestId,
        filePath: r.filePath,
        existed: r.existed,
        beforeSha256: r.beforeSha256,
        afterSha256: r.afterSha256,
        createdAtMs: r.createdAtMs,
      }));
      return { output: { ok: true, snapshots: rows } };
    }

    if (toolName === 'RollbackTurnFiles') {
      const requestIds = Array.isArray(args.requestIds)
        ? args.requestIds.map((x) => String(x ?? '').trim()).filter(Boolean)
        : [];
      if (requestIds.length === 0) {
        return { output: { error: 'requestIds must be a non-empty array' }, isError: true };
      }
      const outcome = await this.withBoxClientRetry(convId, userId, (client) =>
        rollbackSnapshotsForRequests(this.db, client, convId, requestIds),
      );
      if (outcome.missing) {
        return { output: { error: BOX_UNCONFIGURED_MSG }, isError: true };
      }
      return {
        output: { ok: outcome.value.errors.length === 0, ...outcome.value },
        isError: outcome.value.errors.length > 0,
      };
    }

    if (toolName === 'ListBackgroundJobs') {
      if (!this.hooks.backgroundJobs) {
        return { output: { jobs: [] } };
      }
      return { output: { jobs: this.hooks.backgroundJobs.listJobs(convId) } };
    }

    if (toolName === 'ReadBackgroundJob') {
      const jobId = String(args.jobId ?? '').trim();
      if (!jobId) return { output: { error: 'jobId is required' }, isError: true };
      if (!this.hooks.backgroundJobs) {
        return { output: { error: 'BackgroundJobManager is not configured' }, isError: true };
      }
      const res = this.hooks.backgroundJobs.readJob(convId, jobId, {
        ...(typeof args.tailLines === 'number' ? { tailLines: args.tailLines } : {}),
        ...(typeof args.offset === 'number' ? { offset: args.offset } : {}),
        ...(typeof args.limit === 'number' ? { limit: args.limit } : {}),
        ...(typeof args.grep === 'string' ? { grep: args.grep } : {}),
      });
      return { output: res, isError: !res.ok };
    }

    if (toolName === 'StopBackgroundJob') {
      const jobId = String(args.jobId ?? '').trim();
      if (!jobId) return { output: { error: 'jobId is required' }, isError: true };
      if (!this.hooks.backgroundJobs) {
        return { output: { error: 'BackgroundJobManager is not configured' }, isError: true };
      }
      const res = this.hooks.backgroundJobs.stopJob(convId, jobId);
      return { output: res, isError: !res.ok };
    }

    if (toolName === 'ListTrackedTasks') {
      const includeCompleted = args.includeCompleted !== false;
      const all = this.db.listAgentTasks(agentId);
      const tasks = includeCompleted
        ? all
        : all.filter((t) => t.status !== 'done' && t.status !== 'canceled');
      return { output: { tasks } };
    }

    if (toolName === 'CreateTrackedTasks') {
      const rawList = Array.isArray(args.tasks)
        ? (args.tasks as Array<Record<string, unknown>>)
        : typeof args.title === 'string'
          ? [args]
          : [];
      if (rawList.length === 0) {
        return { output: { error: 'tasks array or title is required' }, isError: true };
      }
      let snapshot = null;
      let succeeded = 0;
      const failed: Array<{ title?: string; key?: string; error: string }> = [];
      for (const item of rawList) {
        try {
          snapshot = this.db.mutateAgentTask(agentId, {
            op: 'create',
            key: typeof item.key === 'string' ? item.key : undefined,
            title: String(item.title ?? ''),
            status: typeof item.status === 'string' ? item.status : undefined,
            notes: typeof item.notes === 'string' ? item.notes : undefined,
            pinned: Boolean(item.pinned),
          });
          succeeded += 1;
        } catch (err) {
          failed.push({
            ...(typeof item.title === 'string' ? { title: item.title } : {}),
            ...(typeof item.key === 'string' ? { key: item.key } : {}),
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      if (succeeded > 0) this.hooks.onTasksChanged?.(agentId);
      if (failed.length > 0) {
        return {
          output: {
            ok: false,
            error: failed.map((f) => f.error).join('; '),
            failed,
            ...(snapshot ? { snapshot } : {}),
          },
          isError: true,
        };
      }
      return { output: { ok: true, snapshot } };
    }

    if (toolName === 'UpdateTrackedTasks' || toolName === 'UpdateTrackedTask') {
      const rawUpdates = Array.isArray(args.updates)
        ? (args.updates as Array<Record<string, unknown>>)
        : args.id || args.key
          ? [args]
          : [];
      if (rawUpdates.length === 0) {
        return { output: { error: 'updates array or id/key is required' }, isError: true };
      }
      let snapshot = null;
      let succeeded = 0;
      const failed: Array<{ id?: string; key?: string; error: string }> = [];
      for (const item of rawUpdates) {
        try {
          snapshot = this.db.mutateAgentTask(agentId, {
            op: 'update',
            id: typeof item.id === 'string' ? item.id : undefined,
            key: typeof item.key === 'string' ? item.key : undefined,
            title: typeof item.title === 'string' ? item.title : undefined,
            status: typeof item.status === 'string' ? item.status : undefined,
            notes: typeof item.notes === 'string' ? item.notes : undefined,
            done: typeof item.done === 'boolean' ? item.done : undefined,
            pinned: typeof item.pinned === 'boolean' ? item.pinned : undefined,
          });
          succeeded += 1;
        } catch (err) {
          failed.push({
            ...(typeof item.id === 'string' ? { id: item.id } : {}),
            ...(typeof item.key === 'string' ? { key: item.key } : {}),
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      if (succeeded > 0) this.hooks.onTasksChanged?.(agentId);
      if (failed.length > 0) {
        return {
          output: {
            ok: false,
            error: failed.map((f) => f.error).join('; '),
            failed,
            ...(snapshot ? { snapshot } : {}),
          },
          isError: true,
        };
      }
      return { output: { ok: true, snapshot } };
    }

    if (toolName === 'ListAgents') {
      const agents = this.db.listOwnedAgentRecords(userId);
      return {
        output: {
          agents: agents.map((a) => ({
            id: a.id,
            name: a.name,
            title: a.title,
            description: a.description,
            isGroup: a.isGroup,
            isRunning: a.isRunning,
            ...(a.isGroup ? { memberIds: this.db.getGroupMemberIds(a.id) } : {}),
          })),
        },
      };
    }

    if (toolName === 'CreateAgent') {
      const name = String(args.name ?? '').trim();
      if (!name) return { output: { error: 'name is required' }, isError: true };
      if (!this.hooks.createAgentFn) {
        return { output: { error: 'Agent creation is not available on this host' }, isError: true };
      }
      const created = this.hooks.createAgentFn({
        userId,
        name: name.slice(0, 120),
        ...(typeof args.title === 'string' ? { title: args.title.trim() } : {}),
        ...(typeof args.description === 'string' ? { description: args.description.trim() } : {}),
        ...(typeof args.instructions === 'string' ? { instructions: args.instructions } : {}),
        ...(typeof args.avatarShape === 'string' ? { avatarShape: args.avatarShape.trim() } : {}),
        ...(typeof args.avatarColor === 'string' ? { avatarColor: args.avatarColor.trim() } : {}),
        ...(typeof args.avatarStyle === 'string' ? { avatarStyle: args.avatarStyle.trim() } : {}),
        ...(typeof args.kickstart === 'boolean' ? { kickstart: args.kickstart } : {}),
      });
      return {
        output: {
          ok: true,
          id: String(created.agent.id ?? ''),
          name: String(created.agent.name ?? name),
          agent: created.agent,
        },
      };
    }

    if (toolName === 'UpdateAgent') {
      const targetId = String(args.agentId ?? '').trim();
      if (!targetId) return { output: { error: 'agentId is required' }, isError: true };
      if (!this.hooks.updateAgentFn) {
        return { output: { error: 'Agent updates are not available on this host' }, isError: true };
      }
      const res = this.hooks.updateAgentFn({
        userId,
        agentId: targetId,
        ...(typeof args.name === 'string' ? { name: args.name.trim() } : {}),
        ...(typeof args.title === 'string' ? { title: args.title.trim() } : {}),
        ...(typeof args.description === 'string' ? { description: args.description.trim() } : {}),
        ...(typeof args.instructions === 'string' ? { instructions: args.instructions } : {}),
        ...(typeof args.avatarShape === 'string' ? { avatarShape: args.avatarShape.trim() } : {}),
        ...(typeof args.avatarColor === 'string' ? { avatarColor: args.avatarColor.trim() } : {}),
        ...(typeof args.avatarStyle === 'string' ? { avatarStyle: args.avatarStyle.trim() } : {}),
        ...(typeof args.voiceId === 'string' ? { voiceId: args.voiceId.trim() } : {}),
        ...(typeof args.voiceSpeed === 'number' ? { voiceSpeed: args.voiceSpeed } : {}),
        ...(typeof args.voiceLanguage === 'string' ? { voiceLanguage: args.voiceLanguage.trim() } : {}),
      });
      return { output: res, isError: !res.ok };
    }

    if (toolName === 'DeleteAgent') {
      const targetId = String(args.agentId ?? '').trim();
      if (!targetId) return { output: { error: 'agentId is required' }, isError: true };
      if (targetId === 'main') {
        return { output: { error: 'Cannot delete the primary main bot' }, isError: true };
      }
      if (!this.hooks.deleteAgentFn) {
        return { output: { error: 'Agent deletion is not available on this host' }, isError: true };
      }
      const res = this.hooks.deleteAgentFn({ userId, agentId: targetId });
      return { output: res, isError: !res.ok };
    }

    if (toolName === 'UpdateProfile') {
      if (!this.hooks.updateAgentFn) {
        return { output: { error: 'Profile updates are not available on this host' }, isError: true };
      }
      const res = this.hooks.updateAgentFn({
        userId,
        agentId,
        ...(typeof args.name === 'string' ? { name: args.name.trim() } : {}),
        ...(typeof args.title === 'string' ? { title: args.title.trim() } : {}),
        ...(typeof args.description === 'string' ? { description: args.description.trim() } : {}),
        ...(typeof args.instructions === 'string' ? { instructions: args.instructions } : {}),
        ...(typeof args.avatarShape === 'string' ? { avatarShape: args.avatarShape.trim() } : {}),
        ...(typeof args.avatarColor === 'string' ? { avatarColor: args.avatarColor.trim() } : {}),
        ...(typeof args.avatarStyle === 'string' ? { avatarStyle: args.avatarStyle.trim() } : {}),
        ...(typeof args.voiceId === 'string' ? { voiceId: args.voiceId.trim() } : {}),
        ...(typeof args.voiceSpeed === 'number' ? { voiceSpeed: args.voiceSpeed } : {}),
        ...(typeof args.voiceLanguage === 'string' ? { voiceLanguage: args.voiceLanguage.trim() } : {}),
        ...(typeof args.notifyOnUpdatesEnabled === 'boolean'
          ? { notifyOnUpdatesEnabled: args.notifyOnUpdatesEnabled }
          : {}),
        ...(typeof args.isHiddenFromSidebar === 'boolean'
          ? { isHiddenFromSidebar: args.isHiddenFromSidebar }
          : {}),
      });
      return { output: res, isError: !res.ok };
    }

    if (toolName === 'UpdateAvatar') {
      const rawPath = String(args.path ?? '').trim();
      if (!rawPath) return { output: { error: 'path is required' }, isError: true };
      if (!this.hooks.updateAvatarFn) {
        return { output: { error: 'Avatar updates are not available on this host' }, isError: true };
      }
      const MAX_AVATAR_BYTES = 5 * 1024 * 1024;
      let bytes: Buffer | null = null;
      const agentRoot = path.resolve(this.db.agentsDir, convId);
      const resolvedLocal = path.resolve(rawPath);
      if (fs.existsSync(resolvedLocal)) {
        const lst = fs.lstatSync(resolvedLocal);
        const realRoot = fs.existsSync(agentRoot) ? fs.realpathSync(agentRoot) : agentRoot;
        const realLocal = !lst.isSymbolicLink() && lst.isFile() ? fs.realpathSync(resolvedLocal) : '';
        if (realLocal && realLocal.startsWith(realRoot + path.sep)) {
          bytes = fs.readFileSync(realLocal);
        }
      }
      if (!bytes) {
        const readAvatar = await this.withBoxClientRetry(convId, userId, (client) =>
          client.readFileChunk(rawPath, 0, MAX_AVATAR_BYTES + 1),
        );
        if (readAvatar.missing) {
          return { output: { error: 'File not found in agent storage and box is unavailable' }, isError: true };
        }
        bytes = Buffer.from(readAvatar.value.data, 'base64');
      }
      if (!bytes || bytes.length === 0 || bytes.length > MAX_AVATAR_BYTES) {
        return { output: { error: `Avatar image must be between 1 and ${MAX_AVATAR_BYTES} bytes` }, isError: true };
      }
      const isPng = bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
      const isJpeg = bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
      const isWebp =
        bytes.length >= 12 &&
        bytes.subarray(0, 4).toString('ascii') === 'RIFF' &&
        bytes.subarray(8, 12).toString('ascii') === 'WEBP';
      if (!isPng && !isJpeg && !isWebp) {
        return { output: { error: 'Avatar file must be a valid PNG, JPEG, or WebP image' }, isError: true };
      }
      const mimeType = isPng ? 'image/png' : isJpeg ? 'image/jpeg' : 'image/webp';
      const res = this.hooks.updateAvatarFn({ userId, agentId, imageBytes: bytes, mimeType });
      return { output: res, isError: !res.ok };
    }

    if (toolName === 'UpdateSkill') {
      const skillId = typeof args.id === 'string' && args.id.trim() ? args.id.trim() : '';
      const name = String(args.name ?? '').trim();
      const description = typeof args.description === 'string' ? args.description.trim() : '';
      const content = String(args.content ?? args.body ?? '');
      if (!name) return { output: { error: 'name is required' }, isError: true };
      const now = Date.now();
      const existing = skillId
        ? (this.db.db
            .prepare('SELECT id, name, description, content FROM skills WHERE id = ? AND agent_id = ?')
            .get(skillId, agentId) as { id: string; name: string; description: string; content: string } | undefined)
        : undefined;
      let savedId: string;
      if (existing) {
        savedId = existing.id;
        this.db.db
          .prepare('UPDATE skills SET name = ?, description = ?, content = ?, updated_at_ms = ? WHERE id = ? AND agent_id = ?')
          .run(name, description || existing.description, content || existing.content, now, savedId, agentId);
      } else {
        savedId = skillId || `skill-${uuid().slice(0, 12)}`;
        this.db.db
          .prepare(
            'INSERT INTO skills (id, agent_id, name, description, content, published_by_user_id, published, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)',
          )
          .run(savedId, agentId, name, description, content, userId, now, now);
      }
      const ownerId = this.db.getAgentRecord(agentId)?.ownerUserId ?? userId;
      this.hooks.onSkillsChanged?.(agentId, ownerId);
      return { output: { ok: true, updated: Boolean(existing), skill: { id: savedId, name, description } } };
    }

    if (toolName === 'DeleteSkill') {
      const skillId = String(args.id ?? args.skillId ?? '').trim();
      if (!skillId) return { output: { error: 'id is required' }, isError: true };
      const info = this.db.db
        .prepare('DELETE FROM skills WHERE id = ? AND agent_id = ?')
        .run(skillId, agentId);
      if (info.changes === 0) {
        return { output: { error: `Skill not found on this bot: ${skillId}` }, isError: true };
      }
      const ownerId = this.db.getAgentRecord(agentId)?.ownerUserId ?? userId;
      this.hooks.onSkillsChanged?.(agentId, ownerId);
      return { output: { ok: true, deleted: true, id: skillId } };
    }

    if (toolName === 'CreateGroupChat') {
      const name = String(args.name ?? '').trim();
      const memberAgentIds = Array.isArray(args.memberAgentIds)
        ? [...new Set(args.memberAgentIds.map((m) => String(m ?? '').trim()).filter(Boolean))]
        : [];
      if (!name) return { output: { error: 'name is required' }, isError: true };
      if (memberAgentIds.length === 0 || memberAgentIds.length > 6) {
        return { output: { error: 'memberAgentIds must contain 1 to 6 bot IDs' }, isError: true };
      }
      if (!this.hooks.createGroupFn) {
        return { output: { error: 'Group creation is not available on this host' }, isError: true };
      }
      const res = this.hooks.createGroupFn({
        userId,
        name: name.slice(0, 120),
        ...(typeof args.description === 'string' ? { description: args.description.trim() } : {}),
        memberAgentIds,
      });
      return { output: res, isError: !res.ok };
    }

    if (toolName === 'ListGroupBots') {
      const groups = this.db.listOwnedAgentRecords(userId).filter((a) => a.isGroup);
      return {
        output: {
          groups: groups.map((g) => {
            const memberIds = this.db.getGroupMemberIds(g.id);
            const members = memberIds.map((id) => ({
              id,
              name: this.db.getAgentRecord(id)?.name ?? id,
            }));
            return { id: g.id, name: g.name, description: g.description, memberIds, members };
          }),
        },
      };
    }

    if (toolName === 'ReadGroupChat') {
      const groupId = String(args.groupId ?? '').trim();
      if (!groupId) return { output: { error: 'groupId is required' }, isError: true };
      const groupRec = this.db.canUserAccessAgent(userId, 'member', groupId);
      if (!groupRec || !groupRec.isGroup) {
        return { output: { error: `Group not found or inaccessible: ${groupId}` }, isError: true };
      }
      const limit = typeof args.limit === 'number' ? Math.max(1, Math.min(50, Math.floor(args.limit))) : 20;
      const tail = this.db.getTranscriptTail(groupId, undefined, limit * 3).entries;
      const messages = tail
        .filter((e) => e.kind === 'message' || e.kind === 'send-message')
        .slice(-limit)
        .map((e) => {
          const rec = e as {
            id?: string;
            role?: string;
            content?: string;
            author?: { id?: string; name?: string };
            message?: { content?: string; text?: string };
            timestampMs?: number;
          };
          const content =
            e.kind === 'message'
              ? String(rec.content ?? '')
              : String(rec.message?.content ?? rec.message?.text ?? '');
          const sender =
            rec.author?.name ??
            (e.kind === 'message' && rec.role === 'user' ? 'User' : groupRec.name);
          return { id: rec.id, sender, content: content.slice(0, 2000), timestampMs: rec.timestampMs ?? 0 };
        });
      return { output: { groupId, name: groupRec.name, messages } };
    }

    if (toolName === 'PostToGroupChat') {
      const groupId = String(args.groupId ?? '').trim();
      const message = String(args.message ?? '').trim();
      if (!groupId || !message) {
        return { output: { error: 'groupId and message are required' }, isError: true };
      }
      if (!this.hooks.postToGroupFn) {
        return { output: { error: 'Posting to group chats is not available on this host' }, isError: true };
      }
      const res = this.hooks.postToGroupFn({
        fromAgentId: agentId,
        userId,
        groupId,
        message,
        ...(typeof args.replyTo === 'string' && args.replyTo.trim() ? { replyTo: args.replyTo.trim() } : {}),
        triggerReplies: args.triggerReplies === true,
        conversationAgentId: convId,
      });
      return { output: res, isError: !res.ok };
    }

    if (toolName === 'ManageGroupMembers') {
      const groupId = String(args.groupId ?? '').trim();
      const action = String(args.action ?? '').trim() as 'add' | 'remove' | 'set';
      const memberAgentIds = Array.isArray(args.memberAgentIds)
        ? [...new Set(args.memberAgentIds.map((m) => String(m ?? '').trim()).filter(Boolean))]
        : [];
      if (!groupId || !['add', 'remove', 'set'].includes(action)) {
        return { output: { error: 'groupId and valid action (add|remove|set) are required' }, isError: true };
      }
      if (!this.hooks.manageGroupMembersFn) {
        return { output: { error: 'Group management is not available on this host' }, isError: true };
      }
      const res = this.hooks.manageGroupMembersFn({ userId, groupId, action, memberAgentIds });
      return { output: res, isError: !res.ok };
    }

    if (toolName === 'ListNotes') {
      const docs = this.db.listLibraryDocs(convId);
      return {
        output: {
          notes: docs.map((d) => ({
            id: d.id,
            title: d.title,
            format: d.format,
            updatedAtMs: d.updatedAtMs,
            preview: d.content.slice(0, 200),
          })),
        },
      };
    }

    if (toolName === 'ReadNote') {
      const docId = typeof args.docId === 'string' && args.docId.trim() ? args.docId.trim() : '';
      const title = typeof args.title === 'string' && args.title.trim() ? args.title.trim() : '';
      const docs = this.db.listLibraryDocs(convId);
      const found = docId
        ? docs.find((d) => d.id === docId)
        : title
          ? docs.find((d) => d.title.toLowerCase() === title.toLowerCase())
          : undefined;
      if (!found) return { output: { error: 'note not found' }, isError: true };
      return { output: { ok: true, note: found } };
    }

    if (toolName === 'WriteNote') {
      const title = String(args.title ?? 'Note').trim() || 'Note';
      const content = String(args.content ?? '');
      const docId = typeof args.docId === 'string' && args.docId.trim() ? args.docId.trim() : undefined;
      const format = typeof args.format === 'string' ? args.format : 'markdown';
      const existing = docId ? this.db.getLibraryDoc(docId) : null;
      const saved =
        existing && existing.agentId === convId
          ? this.db.updateLibraryDoc(existing.id, { title, content, format })!
          : this.db.createLibraryDoc({ agentId: convId, userId, title, content, format });
      return { output: { ok: true, note: saved } };
    }

    if (toolName === 'SearchNotes') {
      const query = String(args.query ?? '').trim().toLowerCase();
      if (!query) return { output: { matches: [] } };
      const limit = typeof args.limit === 'number' ? Math.max(1, Math.min(50, Math.floor(args.limit))) : 15;
      const matches = this.db
        .listLibraryDocs(convId)
        .filter((d) => d.title.toLowerCase().includes(query) || d.content.toLowerCase().includes(query))
        .slice(0, limit)
        .map((d) => {
          const idx = d.content.toLowerCase().indexOf(query);
          const snippet =
            idx >= 0 ? d.content.slice(Math.max(0, idx - 60), idx + query.length + 140) : d.content.slice(0, 200);
          return { id: d.id, title: d.title, format: d.format, snippet, updatedAtMs: d.updatedAtMs };
        });
      return { output: { query, matches } };
    }

    if (toolName === 'DeleteNote') {
      const docId = String(args.docId ?? '').trim();
      if (!docId) return { output: { error: 'docId is required' }, isError: true };
      const existing = this.db.getLibraryDoc(docId);
      if (!existing || existing.agentId !== convId) {
        return { output: { error: 'note not found' }, isError: true };
      }
      const deleted = this.db.deleteLibraryDoc(docId);
      return { output: { ok: deleted, deleted, id: docId } };
    }

    if (toolName === 'DeleteRoutine') {
      const id = String(args.id ?? '').trim();
      if (!id) return { output: { error: 'id is required' }, isError: true };
      if (!this.hooks.scheduler) {
        return { output: { error: 'Scheduler not configured' }, isError: true };
      }
      const deleted = this.hooks.scheduler.deleteAutomation(agentId, id);
      return { output: { ok: deleted, deleted, id }, isError: !deleted };
    }

    if (toolName === 'SetRoutineEnabled') {
      const id = String(args.id ?? '').trim();
      if (!id) return { output: { error: 'id is required' }, isError: true };
      if (!this.hooks.scheduler) {
        return { output: { error: 'Scheduler not configured' }, isError: true };
      }
      const updated = this.hooks.scheduler.updateAutomation(agentId, id, { enabled: Boolean(args.enabled) });
      return { output: { ok: true, routine: updated } };
    }

    if (toolName === 'InspectRoutineSchedule') {
      const targetId = typeof args.id === 'string' && args.id.trim() ? args.id.trim() : '';
      const list = this.hooks.scheduler
        ? this.hooks.scheduler.listForAgent(agentId)
        : (this.db.db.prepare('SELECT * FROM automations WHERE agent_id = ?').all(agentId) as Array<Record<string, unknown>>);
      const filtered = targetId
        ? list.filter((r) => String((r as { id?: unknown }).id ?? '') === targetId)
        : list;
      return {
        output: {
          routines: filtered.map((r) => {
            const rec = r as Record<string, unknown>;
            const nextRunAtMs =
              typeof rec.nextRunAtMs === 'number'
                ? rec.nextRunAtMs
                : typeof rec.next_run_at_ms === 'number'
                  ? rec.next_run_at_ms
                  : null;
            return {
              id: rec.id,
              name: rec.name,
              enabled: Boolean(rec.enabled),
              triggerType: rec.triggerType ?? rec.trigger_type,
              cron: rec.cron,
              nextRunAtMs,
              nextRunIso: nextRunAtMs ? new Date(nextRunAtMs).toISOString() : null,
              lastRunAtMs: rec.lastRunAtMs ?? rec.last_run_at_ms ?? null,
              lastStatus: rec.lastStatus ?? rec.last_status ?? null,
            };
          }),
        },
      };
    }

    if (toolName === 'HostSystemInfo') {
      const settings = this.db.getHostSettings(userId);
      const resolvedBox = this.boxManager.resolveBoxForAgent(convId, userId);
      return {
        output: {
          platform: process.platform,
          arch: process.arch,
          nodeVersion: process.version,
          hostname: os.hostname(),
          uptimeSec: Math.floor(process.uptime()),
          boxMode: resolvedBox.mode,
          timezone: settings.userTimeZone || 'Asia/Shanghai',
          activeModel: this.hooks.getModelSummaryLabel?.(agentId) ?? 'default',
        },
      };
    }

    if (toolName === 'ListRoutines' || toolName === 'list_routines') {
      if (this.hooks.scheduler) {
        return { output: { routines: this.hooks.scheduler.listForAgent(agentId) } };
      }
      const rows = this.db.db.prepare('SELECT * FROM automations WHERE agent_id = ?').all(agentId);
      return { output: { routines: rows } };
    }

    if (toolName === 'CreateRoutine') {
      const name = String(args.name ?? '').trim() || 'Routine';
      const triggerType = args.triggerType === 'webhook' ? 'webhook' : 'cron';
      const cron = triggerType === 'webhook' ? '' : String(args.cron ?? '').trim();
      const prompt = String(args.prompt ?? '').trim();
      const explicitTimeZone =
        typeof args.timeZone === 'string' && args.timeZone.trim() ? args.timeZone.trim() : undefined;
      const defaultTimeZone =
        this.db.getHostSettings(userId).userTimeZone?.trim() ||
        Intl.DateTimeFormat().resolvedOptions().timeZone ||
        undefined;
      const timeZone = triggerType === 'cron' ? (explicitTimeZone ?? defaultTimeZone) : explicitTimeZone;
      if (triggerType === 'cron' && (!cron || !isValidCron(cron))) {
        return { output: { error: 'invalid cron expression' }, isError: true };
      }
      if (!prompt) {
        return { output: { error: 'prompt is required' }, isError: true };
      }
      if (this.hooks.scheduler) {
        const created = this.hooks.scheduler.createAutomation(agentId, {
          name,
          triggerType,
          cron,
          timeZone,
          prompt,
          enabled: args.enabled !== false,
        });
        return { output: { ok: true, routine: created } };
      }
      return { output: { error: 'Scheduler not configured' }, isError: true };
    }

    if (toolName === 'UpdateRoutine') {
      const id = String(args.id ?? '').trim();
      if (!id) return { output: { error: 'id is required' }, isError: true };
      if (!this.hooks.scheduler) {
        return { output: { error: 'Scheduler not configured' }, isError: true };
      }
      const triggerType =
        args.triggerType === 'webhook' || args.triggerType === 'cron' ? args.triggerType : undefined;
      const cron = typeof args.cron === 'string' ? args.cron : undefined;
      const timeZone =
        typeof args.timeZone === 'string' && args.timeZone.trim() ? args.timeZone.trim() : undefined;
      if (triggerType !== 'webhook' && cron && !isValidCron(cron)) {
        return { output: { error: 'invalid cron expression' }, isError: true };
      }
      const updated = this.hooks.scheduler.updateAutomation(agentId, id, {
        name: typeof args.name === 'string' ? args.name : undefined,
        triggerType,
        cron,
        timeZone,
        prompt: typeof args.prompt === 'string' ? args.prompt : undefined,
        enabled: typeof args.enabled === 'boolean' ? args.enabled : undefined,
      });
      return { output: { ok: true, routine: updated } };
    }

    if (toolName === 'WebSearch') {
      const query = String(args.query ?? '').trim();
      const maxResults = typeof args.maxResults === 'number' ? Math.max(1, Math.min(20, args.maxResults)) : 8;
      const res = await runWebSearch(this.db.dataDir, query, maxResults, this.hooks.fetchImpl);
      return { output: res, isError: !res.ok };
    }

    if (toolName === 'WebFetch') {
      const rawUrl = String(args.url ?? '').trim();
      const maxChars = typeof args.maxChars === 'number' ? Math.max(500, Math.min(100_000, args.maxChars)) : 20_000;
      const res = await raceWithAbort(
        runWebFetch(this.db.dataDir, rawUrl, maxChars, this.hooks.fetchImpl),
        opts?.signal,
        'WebFetch',
      );
      return { output: res, isError: !res.ok };
    }

    if (toolName === 'GenerateImage') {
      const prompt = String(args.prompt ?? '').trim();
      if (!prompt) return { output: { error: 'prompt is required' }, isError: true };
      const size = typeof args.size === 'string' && args.size.trim() ? args.size.trim() : undefined;
      const genStartMs = Date.now();
      const genRes = await generateMediaImageWithResult(this.db.dataDir, {
        prompt,
        size,
        fetchImpl: this.hooks.fetchImpl,
      });
      const latencyMs = Math.max(1, Date.now() - genStartMs);
      if (!genRes.ok) {
        const allowDemoFallback = this.hooks.isDemoLlmMode?.() === true && !genRes.configured;
        if (!allowDemoFallback) {
          return { output: { ok: false, error: genRes.error, latencyMs }, isError: true };
        }
        const buf = generateArtisticAvatarPng(prompt, 256);
        const rawName = String(args.fileName ?? `generated-${Date.now()}.png`).replace(/[^A-Za-z0-9._-]/g, '_');
        const fileName = rawName.includes('.') ? rawName : `${rawName}.png`;
        const att = await this.saveImageAttachment(
          convId,
          userId,
          fileName,
          buf,
          'image/png',
          256,
          256,
          typeof args.caption === 'string' ? args.caption : prompt.slice(0, 120),
        );
        return {
          output: {
            ok: true,
            path: att.path,
            fileName: att.fileName,
            mimeType: 'image/png',
            sizeBytes: buf.length,
            latencyMs,
            source: 'fallback-procedural',
          },
          imageAttachment: att,
        };
      }
      const buf = genRes.buffer;
      const mimeType = genRes.mimeType;
      const ext = mimeType === 'image/jpeg' ? 'jpg' : mimeType === 'image/webp' ? 'webp' : 'png';
      const rawName = String(args.fileName ?? `generated-${Date.now()}.png`).replace(/[^A-Za-z0-9._-]/g, '_');
      const finalName = rawName.includes('.') ? rawName.replace(/\.[^.]+$/, `.${ext}`) : `${rawName}.${ext}`;
      const dims = readImageDimensions(buf) ?? { width: 1024, height: 1024 };
      const att = await this.saveImageAttachment(
        convId,
        userId,
        finalName,
        buf,
        mimeType,
        dims.width,
        dims.height,
        typeof args.caption === 'string' ? args.caption : prompt.slice(0, 120),
      );
      return {
        output: {
          ok: true,
          path: att.path,
          fileName: att.fileName,
          mimeType,
          sizeBytes: buf.length,
          latencyMs,
          source: `media:${genRes.model}`,
        },
        imageAttachment: att,
      };
    }

    if (toolName === 'GenerateVideo') {
      const prompt = String(args.prompt ?? '').trim();
      if (!prompt) return { output: { error: 'prompt is required' }, isError: true };
      const vidGenStartMs = Date.now();
      const genRes = await generateMediaVideoWithResult(this.db.dataDir, {
        prompt,
        duration: typeof args.duration === 'number' && args.duration > 0 ? Math.round(args.duration) : undefined,
        resolution: typeof args.resolution === 'string' && args.resolution.trim() ? args.resolution.trim() : undefined,
        aspectRatio: typeof args.aspectRatio === 'string' && args.aspectRatio.trim() ? args.aspectRatio.trim() : undefined,
        generateAudio: typeof args.generateAudio === 'boolean' ? args.generateAudio : undefined,
        fetchImpl: this.hooks.fetchImpl,
      });
      const latencyMs = Math.max(1, Date.now() - vidGenStartMs);
      if (!genRes.ok) {
        return {
          output: { ok: false, error: genRes.error, latencyMs },
          isError: true,
        };
      }
      const sendToChat = args.sendToChat !== false;
      const caption = typeof args.caption === 'string' && args.caption.trim() ? args.caption.trim() : undefined;
      if (genRes.videoUrl && sendToChat) {
        try {
          const safeUrl = validateBrowserUrl(genRes.videoUrl);
          const fetchFn = this.hooks.fetchImpl ?? (globalThis.fetch as unknown as FetchLike);
          const vidSignal = AbortSignal.timeout(90_000);
          const vidResp = await fetchWithTransientRetry(
            fetchFn,
            safeUrl,
            {
              method: 'GET',
              signal: vidSignal,
            },
            { delaysMs: [400, 1000], signal: vidSignal, retryOn5xx: true },
          );
          if (!vidResp.ok) {
            return {
              output: {
                ...genRes,
                sentToChat: false,
                downloadWarning: `Failed to download video URL (HTTP ${vidResp.status})`,
              },
            };
          }
          const maxVideoBytes = 100 * 1024 * 1024;
          const declaredLen = Number(vidResp.headers.get('content-length') ?? 0);
          if (Number.isFinite(declaredLen) && declaredLen > maxVideoBytes) {
            return {
              output: {
                ...genRes,
                sentToChat: false,
                downloadWarning: `Video too large (${declaredLen} bytes > 100MB)`,
              },
            };
          }
          const vidBuf = Buffer.from(await vidResp.arrayBuffer());
          if (vidBuf.length === 0) {
            return {
              output: { ...genRes, sentToChat: false, downloadWarning: 'Downloaded video is empty' },
            };
          }
          if (vidBuf.length > maxVideoBytes) {
            return {
              output: {
                ...genRes,
                sentToChat: false,
                downloadWarning: `Video too large (${vidBuf.length} bytes > 100MB)`,
              },
            };
          }
          const rawCt = (vidResp.headers.get('content-type') ?? '').toLowerCase();
          const mimeType = rawCt.includes('webm')
            ? 'video/webm'
            : rawCt.includes('quicktime')
              ? 'video/quicktime'
              : 'video/mp4';
          const ext = mimeType === 'video/webm' ? 'webm' : mimeType === 'video/quicktime' ? 'mov' : 'mp4';
          const rawName = String(args.fileName ?? `generated-video-${Date.now()}.${ext}`).replace(/[^A-Za-z0-9._-]/g, '_');
          const fileName = rawName.toLowerCase().endsWith(`.${ext}`) ? rawName : `${rawName}.${ext}`;
          const attDir = path.join(this.db.agentsDir, convId, 'attachments');
          fs.mkdirSync(attDir, { recursive: true });
          const absPath = path.join(attDir, `${Date.now()}-${uuid().slice(0, 8)}-${fileName}`);
          fs.writeFileSync(absPath, vidBuf);
          this.db.db
            .prepare(
              `INSERT INTO attachments (id, agent_id, user_id, file_name, file_path, mime_type, size_bytes, sha256, created_at_ms)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(uuid(), convId, userId, fileName, absPath, mimeType, vidBuf.length, sha256Hex(vidBuf), Date.now());
          return {
            output: {
              ...genRes,
              latencyMs,
              path: absPath,
              fileName,
              mimeType,
              sizeBytes: vidBuf.length,
              sentToChat: true,
            },
            videoAttachment: {
              path: absPath,
              fileName,
              mimeType,
              sizeBytes: vidBuf.length,
              ...(caption ? { caption } : {}),
            },
          };
        } catch (err) {
          return {
            output: {
              ...genRes,
              sentToChat: false,
              downloadWarning: err instanceof Error ? err.message : String(err),
            },
          };
        }
      }
      return { output: genRes };
    }

    if (toolName === 'SendVoiceNote' || toolName === 'send_voice_note') {
      const spokenText = stripMarkdownForSpeech(String(args.text ?? ''));
      if (!spokenText) {
        return { output: { ok: false, error: 'text is required' }, isError: true };
      }
      if (spokenText.length > 4000) {
        return {
          output: { ok: false, error: 'Voice note text is too long (max 4000 characters); keep it concise.' },
          isError: true,
        };
      }
      const agentRec = this.db.getAgentRecord(agentId);
      const botVoice =
        (typeof agentRec?.voice?.voiceId === 'string' && agentRec.voice.voiceId.trim()) ||
        (typeof agentRec?.voice?.id === 'string' && agentRec.voice.id.trim()) ||
        undefined;
      const botSpeed =
        typeof agentRec?.voice?.speed === 'number' && Number.isFinite(agentRec.voice.speed)
          ? Math.round(Math.max(0.5, Math.min(2.0, agentRec.voice.speed)) * 100) / 100
          : undefined;
      const requestedVoice =
        (typeof args.voice === 'string' && args.voice.trim()) || botVoice || undefined;
      const speed =
        typeof args.speed === 'number' && Number.isFinite(args.speed)
          ? Math.round(Math.max(0.5, Math.min(2.0, args.speed)) * 100) / 100
          : botSpeed;

      const hasConfiguredTts = this.hasConfiguredTtsEndpoint();
      if (!hasConfiguredTts && !isTtsConfigured(this.db.dataDir)) {
        return {
          output: { ok: false, error: 'No TTS provider is configured in Voice & Media (/admin/#/media).' },
          isError: true,
        };
      }

      const entryId = `voice-${uuid().slice(0, 12)}`;
      const ownerUserId = this.db.getAgentRecord(convId)?.ownerUserId ?? userId;
      const voiceEntry = this.db.appendTranscriptEntry(convId, {
        kind: 'send-message',
        id: entryId,
        streaming: false,
        ...(opts?.requestId ? { requestId: opts.requestId } : {}),
        voice_memo: true,
        ...(opts?.author ? { author: opts.author } : {}),
        message: {
          type: 'voice',
          voice_memo: true,
          content: '',
          attachments: [
            {
              kind: 'audio',
              fileName: `${entryId}.mp3`,
              mimeType: 'audio/mpeg',
              transcript: spokenText,
              audioStatus: 'synthesizing',
            },
          ],
        },
        timestampMs: Date.now(),
      });
      this.hooks.onTranscriptAppended?.(convId, ownerUserId, voiceEntry);

      void this.startVoiceMemoSynthesis({
        convId,
        userId,
        ownerUserId,
        entryId,
        spokenText,
        requestedVoice,
        speed,
        hasConfiguredTts,
        fetchImpl: this.hooks.fetchImpl,
      });

      return {
        output: {
          ok: true,
          entryId,
          status: 'synthesizing',
          voice: requestedVoice ?? '',
          transcript: spokenText,
          sentToChat: true,
          note: 'Voice note bubble already delivered to chat; TTS audio is synthesizing in the background and will attach automatically. End the turn silently without repeating the spoken text verbatim — unless the user asked for a test report, benchmark, or summary, in which case write that concise text report now.',
        },
      };
    }

    if (toolName === 'TranscribeAudio' || toolName === 'transcribe_audio') {
      const rawPath = String(args.path ?? '').trim();
      if (!rawPath) return { output: { ok: false, error: 'path is required' }, isError: true };
      const resolved = path.resolve(rawPath);
      const agentRoot = path.resolve(this.db.agentsDir, convId);
      const realRoot = fs.existsSync(agentRoot) ? fs.realpathSync(agentRoot) : agentRoot;
      if (!fs.existsSync(resolved)) {
        return { output: { ok: false, error: 'file not found' }, isError: true };
      }
      const lst = fs.lstatSync(resolved);
      if (lst.isSymbolicLink() || !lst.isFile()) {
        return { output: { ok: false, error: 'symlinks and non-regular files are forbidden' }, isError: true };
      }
      const realPath = fs.realpathSync(resolved);
      if (!realPath.startsWith(realRoot + path.sep)) {
        return { output: { ok: false, error: 'path outside agent storage' }, isError: true };
      }
      const stat = fs.statSync(realPath);
      if (stat.size > 25 * 1024 * 1024) {
        return { output: { ok: false, error: `audio file too large (${stat.size} bytes > 25MB)` }, isError: true };
      }
      const speechCfg = readSpeechConfig(this.db.dataDir);
      if (!speechCfg || speechCfg.enabled === false || !speechCfg.endpoint?.trim()) {
        return {
          output: {
            ok: false,
            error: 'No STT (speech-to-text) provider is configured in Voice & Media (/admin/#/media).',
          },
          isError: true,
        };
      }
      const audioBuf = fs.readFileSync(realPath);
      const mimeType = mimeForFilename(realPath);
      const res = await transcribeAudioDirect(speechCfg, {
        audio: audioBuf,
        mimeType,
        filename: path.basename(realPath),
        language: typeof args.language === 'string' && args.language.trim() ? args.language.trim() : undefined,
        dataDir: this.db.dataDir,
        fetchImpl: this.hooks.fetchImpl,
      });
      if (!res.ok) {
        return { output: { ok: false, error: res.error }, isError: true };
      }
      return {
        output: {
          ok: true,
          path: rawPath,
          text: res.text,
          ...(res.language ? { language: res.language } : {}),
          provider: res.provider,
        },
      };
    }

    if (toolName === 'TransferVoiceCall' || toolName === 'transfer_voice_call' || toolName === 'transfer_the_call') {
      if (!this.hooks.transferVoiceCallFn) {
        return { output: { ok: false, error: 'Voice call transfer is unavailable' }, isError: true };
      }
      const out = this.hooks.transferVoiceCallFn({
        fromAgentId: agentId,
        userId,
        toAgentId: typeof args.toAgentId === 'string' ? args.toAgentId.trim() : undefined,
        toAgentName: typeof args.toAgentName === 'string' ? args.toAgentName.trim() : undefined,
        reason: typeof args.reason === 'string' ? args.reason.trim() : undefined,
      });
      return { output: out, isError: !out.ok };
    }

    if (toolName === 'CallUser' || toolName === 'call_user') {
      const convRec = this.db.getAgentRecord(convId);
      if (!convRec || convRec.isGroup) {
        return { output: { ok: false, error: 'CallUser is only supported for individual bots' }, isError: true };
      }
      if (!resolveEffectiveProactiveCallEnabled(this.db, agentId, userId)) {
        return {
          output: { ok: false, error: 'Proactive Bot calls are disabled in settings' },
          isError: true,
        };
      }
      if (!this.hooks.initiateIncomingCallFn) {
        return { output: { ok: false, error: 'Incoming call service is unavailable' }, isError: true };
      }
      const reason = typeof args.reason === 'string' ? args.reason.trim().slice(0, 240) : '';
      if (!reason) {
        return { output: { ok: false, error: 'reason is required' }, isError: true };
      }
      const openingLine =
        typeof args.openingLine === 'string' ? stripMarkdownForSpeech(args.openingLine).slice(0, 600) : undefined;
      const urgent = args.urgent === true;
      const result = this.hooks.initiateIncomingCallFn({
        agentId,
        userId,
        reason,
        openingLine: openingLine || undefined,
        urgent,
      });
      if (!result.ok) {
        return { output: { ok: false, error: result.error }, isError: true };
      }
      try {
        const ownerId = convRec.ownerUserId ?? userId;
        const histKey = `proactive_history:${ownerId}`;
        const curHist = this.db.getJsonScope<Record<string, unknown>[]>(histKey, []);
        curHist.unshift({
          agentId,
          botName: this.db.getAgentRecord(agentId)?.name ?? agentId,
          trigger: 'call',
          archetype: 'executive',
          decision: 'sent',
          preview: reason,
          atMs: Date.now(),
        });
        this.db.setJsonScope(histKey, curHist.slice(0, 100));
      } catch {
        // non-fatal history log
      }
      return {
        output: {
          ok: true,
          callId: result.call.callId,
          status: result.call.status,
          reason: result.call.reason ?? reason,
          expiresAtMs: result.call.expiresAtMs,
        },
      };
    }

    if (toolName === 'ListPlugins') {
      const engine = getPluginEngine(this.db);
      const installed = engine.listInstalled();
      const includeMarketplace = args.includeMarketplace === true;
      const query = typeof args.query === 'string' ? args.query.trim() : '';
      return {
        output: {
          ok: true,
          installed,
          ...(includeMarketplace ? { marketplace: engine.listMarketplace(query) } : {}),
        },
      };
    }

    if (toolName === 'ManagePlugin') {
      const user = this.db.getUserById(userId);
      if (user?.role !== 'admin') {
        return { output: { ok: false, error: 'Admin role required to manage plugins' }, isError: true };
      }
      const action = String(args.action ?? '').trim().toLowerCase();
      const pluginId = String(args.pluginId ?? '').trim();
      if (!pluginId) {
        return { output: { ok: false, error: 'pluginId is required' }, isError: true };
      }
      const engine = getPluginEngine(this.db);
      try {
        if (args.config && typeof args.config === 'object' && !Array.isArray(args.config) && action !== 'install') {
          engine.updateConfig(pluginId, args.config as Record<string, unknown>);
        }
        if (action === 'enable') {
          const plugin = engine.togglePlugin(pluginId, true);
          return { output: { ok: true, action, pluginId, plugin } };
        }
        if (action === 'disable') {
          const plugin = engine.togglePlugin(pluginId, false);
          return { output: { ok: true, action, pluginId, plugin } };
        }
        if (action === 'reload') {
          const reloaded = await engine.reloadPlugin(pluginId);
          return { output: { ...reloaded, action } };
        }
        if (action === 'install') {
          const cfg = args.config && typeof args.config === 'object' && !Array.isArray(args.config)
            ? (args.config as Record<string, unknown>)
            : undefined;
          const plugin = engine.installPlugin({ pluginId, config: cfg });
          return { output: { ok: true, action, pluginId, plugin } };
        }
        if (action === 'uninstall') {
          const out = engine.uninstallPlugin(pluginId);
          return { output: { ok: true, action, pluginId, ...out } };
        }
        return { output: { ok: false, error: `Unsupported plugin action: ${action}` }, isError: true };
      } catch (err) {
        return { output: { ok: false, error: err instanceof Error ? err.message : String(err) }, isError: true };
      }
    }

    if (toolName === 'ReactToMessage' || toolName === 'react_to_message' || toolName === 'add_reaction') {
      const emoji = String(args.emoji ?? args.reaction ?? '').trim();
      if (emoji.length < 1 || emoji.length > 32) {
        return { output: { ok: false, error: 'emoji must be 1..32 characters' }, isError: true };
      }
      const actionRaw = typeof args.action === 'string' && args.action.trim() ? args.action.trim().toLowerCase() : 'add';
      if (!['add', 'remove', 'toggle'].includes(actionRaw)) {
        return { output: { ok: false, error: 'action must be add|remove|toggle' }, isError: true };
      }
      const requestedId =
        (typeof args.entryId === 'string' && args.entryId.trim()) ||
        (typeof args.messageId === 'string' && args.messageId.trim()) ||
        '';
      let entry = requestedId ? this.db.getTranscriptEntry(convId, requestedId) : null;
      if (!entry && !requestedId) {
        const tail = this.db.getTranscriptTail(convId, undefined, 40).entries;
        for (let i = tail.length - 1; i >= 0; i--) {
          const e = tail[i]!;
          if (
            (e.kind === 'message' && (e as { role?: string }).role === 'user') ||
            e.kind === 'user-attachment'
          ) {
            entry = e;
            break;
          }
        }
        if (!entry) {
          for (let i = tail.length - 1; i >= 0; i--) {
            const e = tail[i]!;
            if (e.kind === 'message' || e.kind === 'send-message') {
              entry = e;
              break;
            }
          }
        }
      }
      if (!entry || !entry.id) {
        return { output: { ok: false, error: 'Target message not found' }, isError: true };
      }
      const reactorId = `agent:${agentId}`;
      const reactions: Record<string, string[]> = {};
      const prev = (entry as { reactions?: unknown }).reactions;
      if (prev && typeof prev === 'object') {
        for (const [k, v] of Object.entries(prev as Record<string, unknown>)) {
          if (Array.isArray(v)) reactions[k] = [...new Set(v.filter((x): x is string => typeof x === 'string'))];
        }
      }
      const users = reactions[emoji] ?? [];
      const has = users.includes(reactorId);
      const reacted = actionRaw === 'toggle' ? !has : actionRaw === 'add';
      const next = users.filter((u) => u !== reactorId);
      if (reacted) next.push(reactorId);
      if (next.length > 0) reactions[emoji] = next;
      else delete reactions[emoji];

      const updated = this.db.updateTranscriptEntry(convId, { ...entry, reactions });
      const convOwnerUserId = this.db.getAgentRecord(convId)?.ownerUserId ?? userId;
      this.hooks.onTranscriptUpdated?.(convId, convOwnerUserId, updated);
      return {
        output: {
          ok: true,
          agentId: convId,
          entryId: entry.id,
          emoji,
          reacted,
          reactions: (updated as { reactions?: Record<string, string[]> }).reactions ?? {},
        },
      };
    }

    if (toolName === 'SendToUser') {
      const content = stripThinkTagBlocks(String(args.content ?? args.message ?? '')).trim();
      if (!content) return { output: { error: 'content is required' }, isError: true };
      if (this.hooks.sendToUserFn) {
        const res = this.hooks.sendToUserFn({
          agentId: convId,
          userId,
          content,
          requestId: opts?.requestId,
          author: opts?.author,
          ...(typeof args.replyTo === 'string' && args.replyTo.trim() ? { replyTo: args.replyTo.trim() } : {}),
        });
        return {
          output: args.end_turn === true ? { ...res, endTurn: true } : res,
          isError: !res.ok,
        };
      }
      return {
        output: {
          ok: true,
          content,
          ...(args.end_turn === true ? { endTurn: true } : {}),
        },
      };
    }

    if (BOX_DISABLED_TOOLS.has(toolName)) {
      const resolvedBox = this.boxManager.resolveBoxForAgent(convId, userId);
      if (resolvedBox.kind === 'none') {
        return {
          output: {
            error: resolvedBox.source === 'global'
              ? BOX_DISABLED_MSG
              : `${resolvedBox.errorCode ?? 'E_NO_BOX'}: ${resolvedBox.reason ?? BOX_DISABLED_MSG} (boxMode=none)`,
            ...(resolvedBox.errorCode ? { code: resolvedBox.errorCode } : {}),
          },
          isError: true,
        };
      }
      if (resolvedBox.kind === 'unavailable' && resolvedBox.errorCode === 'E_BOX_UNAVAILABLE') {
        return {
          output: {
            error: `${resolvedBox.errorCode}: ${resolvedBox.reason ?? 'Bound box is unavailable'}`,
            code: resolvedBox.errorCode,
            ...(resolvedBox.boxId ? { boxId: resolvedBox.boxId } : {}),
          },
          isError: true,
        };
      }
    }

    if (toolName === 'CopyToBox') {
      const hostPathRaw = String(args.hostPath ?? '').trim();
      if (!hostPathRaw || hostPathRaw.includes('\0')) {
        return { output: { error: 'invalid hostPath' }, isError: true };
      }
      const normInput = hostPathRaw.replace(/\\/g, '/');
      if (normInput.split('/').includes('..')) {
        return { output: { error: 'path traversal forbidden' }, isError: true };
      }
      const resolved = path.resolve(hostPathRaw);
      const agentRoot = path.resolve(this.db.agentsDir, convId);
      const userMemRoot = path.resolve(this.db.userMemoryDir, userId);
      const userMemFile = path.resolve(this.db.getUserMemoryPath(userId));
      const allowedRoots = [
        fs.existsSync(agentRoot) ? fs.realpathSync(agentRoot) : agentRoot,
        fs.existsSync(userMemRoot) ? fs.realpathSync(userMemRoot) : userMemRoot,
        fs.existsSync(userMemFile) ? fs.realpathSync(userMemFile) : userMemFile,
      ];
      if (!fs.existsSync(resolved)) {
        return { output: { error: 'host file not found' }, isError: true };
      }
      const lst = fs.lstatSync(resolved);
      if (lst.isSymbolicLink() || !lst.isFile()) {
        return { output: { error: 'hostPath must be a regular file inside this agent or user memory directory' }, isError: true };
      }
      const realResolved = fs.realpathSync(resolved);
      if (!allowedRoots.some((root) => realResolved.startsWith(root + path.sep) || realResolved === root)) {
        return { output: { error: 'hostPath outside allowed agent/memory directories' }, isError: true };
      }
      const buf = fs.readFileSync(realResolved);
      const base = path.basename(resolved);
      const boxPath =
        typeof args.boxPath === 'string' && args.boxPath.trim()
          ? args.boxPath.trim()
          : `/workspace/${base}`;
      const CHUNK_SIZE = 4 * 1024 * 1024;
      const writeRes = await this.withBoxClientRetry(convId, userId, async (client) => {
        let last: unknown = null;
        if (buf.length === 0) {
          return client.writeFileChunk({
            path: boxPath,
            offset: 0,
            data: '',
            truncate: true,
            mkdirs: true,
            final: true,
          });
        }
        for (let offset = 0; offset < buf.length; offset += CHUNK_SIZE) {
          const end = Math.min(buf.length, offset + CHUNK_SIZE);
          last = await client.writeFileChunk({
            path: boxPath,
            offset,
            data: buf.subarray(offset, end).toString('base64'),
            truncate: offset === 0,
            mkdirs: offset === 0,
            final: end >= buf.length,
          });
        }
        return last;
      });
      if (writeRes.missing) {
        return { output: { error: 'Cloud computer box is unavailable' }, isError: true };
      }
      return { output: { ok: true, hostPath: resolved, boxPath, sizeBytes: buf.length, boxResult: writeRes.value } };
    }

    if (toolName === 'CopyFromBox') {
      const boxPath = String(args.boxPath ?? '').trim();
      if (!boxPath) return { output: { error: 'boxPath is required' }, isError: true };
      const copyFromRes = await this.withBoxClientRetry(convId, userId, async (client) => {
        const chunks: Buffer[] = [];
        let offset = 0;
        while (true) {
          const res = await client.readFileChunk(boxPath, offset, 1048576);
          const chunkBuf = Buffer.from(res.data, 'base64');
          chunks.push(chunkBuf);
          offset += chunkBuf.length;
          if (res.eof || chunkBuf.length === 0 || offset >= 32 * 1024 * 1024) break;
        }
        return Buffer.concat(chunks);
      });
      if (copyFromRes.missing) {
        return { output: { error: 'Cloud computer box is unavailable' }, isError: true };
      }
      const assembled = copyFromRes.value;
      const rawName = String(args.fileName ?? path.posix.basename(boxPath) ?? 'file.bin').replace(/[^A-Za-z0-9._-]/g, '_');
      const attDir = path.join(this.db.agentsDir, convId, 'attachments');
      fs.mkdirSync(attDir, { recursive: true });
      const storedName = `${Date.now()}-${uuid().slice(0, 8)}-${rawName}`;
      const absPath = path.join(attDir, storedName);
      fs.writeFileSync(absPath, assembled);
      this.db.db
        .prepare(
          `INSERT INTO attachments (id, agent_id, user_id, file_name, file_path, mime_type, size_bytes, sha256, created_at_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(uuid(), convId, userId, rawName, absPath, 'application/octet-stream', assembled.length, sha256Hex(assembled), Date.now());
      return { output: { ok: true, boxPath, path: absPath, fileName: rawName, sizeBytes: assembled.length } };
    }

    if (toolName === 'Task') {
      const prompt = String(args.prompt ?? '').trim();
      if (!prompt) return { output: { error: 'prompt is required' }, isError: true };
      const rawType = String(args.subagentType ?? 'generalPurpose');
      const subagentType: PromptRole =
        rawType === 'computerUse' || rawType === 'browserUse' || rawType === 'automation'
          ? rawType
          : 'generalPurpose';
      const maxSteps = typeof args.maxSteps === 'number' ? Math.max(1, Math.min(64, Math.floor(args.maxSteps))) : 24;
      if (args.run_in_background === true && this.hooks.spawnBackgroundSubagentFn) {
        const bg = this.hooks.spawnBackgroundSubagentFn({
          parentAgentId: agentId,
          conversationAgentId: convId,
          userId,
          prompt,
          subagentType,
          maxSteps,
          ...(args.fork === true ? { fork: true } : {}),
          ...(args.worktree === true ? { worktree: true } : {}),
          bubbleApprovals: typeof args.bubbleApprovals === 'boolean' ? args.bubbleApprovals : true,
        });
        return {
          output: { ok: bg.ok, subagentId: bg.subagentId, status: bg.status, subagentType, ...(bg.error ? { error: bg.error } : {}) },
          isError: !bg.ok,
        };
      }
      if (!this.hooks.runSubagentFn) {
        return { output: { error: 'Subagent runner not configured' }, isError: true };
      }
      const res = await this.hooks.runSubagentFn({
        parentAgentId: agentId,
        conversationAgentId: convId,
        userId,
        prompt,
        subagentType,
        maxSteps,
        ...(args.fork === true ? { fork: true } : {}),
        ...(args.worktree === true ? { worktree: true } : {}),
        ...(args.bubbleApprovals === true ? { bubbleApprovals: true } : {}),
      });
      return {
        output: {
          ok: res.ok,
          subagentType,
          ...(res.subagentId ? { subagentId: res.subagentId } : {}),
          result: res.result,
          ...(res.worktreePath ? { worktreePath: res.worktreePath } : {}),
          ...(res.worktreeBranch ? { worktreeBranch: res.worktreeBranch } : {}),
          ...(res.changedFiles ? { changedFiles: res.changedFiles } : {}),
          ...(res.diffStat ? { diffStat: res.diffStat } : {}),
          ...(res.error ? { error: res.error } : {}),
        },
        isError: !res.ok,
      };
    }

    if (toolName === 'message_agent') {
      if (!this.agentMessageFn) {
        return { output: { error: 'Inter-agent messaging is not configured' }, isError: true };
      }
      const message = String(args.message ?? args.content ?? args.text ?? '').trim();
      if (!message) {
        return { output: { error: 'message is required' }, isError: true };
      }
      const toAgentId =
        typeof args.toAgentId === 'string' && args.toAgentId.trim()
          ? args.toAgentId.trim()
          : typeof args.targetAgentId === 'string' && args.targetAgentId.trim()
            ? args.targetAgentId.trim()
            : typeof args.agentId === 'string' && args.agentId.trim()
              ? args.agentId.trim()
              : undefined;
      const toAgentName =
        typeof args.toAgentName === 'string' && args.toAgentName.trim()
          ? args.toAgentName.trim()
          : typeof args.name === 'string' && args.name.trim()
            ? args.name.trim()
            : undefined;
      const dispatchTurn = args.dispatchTurn !== false;
      const res = this.agentMessageFn({
        fromAgentId: agentId,
        userId,
        toAgentId,
        toAgentName,
        message,
        dispatchTurn,
        conversationAgentId: convId,
      });
      return { output: res, isError: !res.ok };
    }

    if (toolName === 'render_card') {
      const RENDER_CARD_ALIASES: Record<string, string> = {
        stock: 'finance-quote',
        stock_quote: 'finance-quote',
        portfolio: 'finance-holdings',
        holdings: 'finance-holdings',
        travel: 'places',
        place: 'places',
        flight: 'flights',
        hotel: 'hotels',
        rental_car: 'rental-cars',
        'rental-car': 'rental-cars',
        x_post: 'x-post',
        calendar: 'calendar-event',
        draft_message: 'draft-message',
        mcp_app: 'mcp-app',
      };
      const rawCardType = String(args.cardType ?? 'mcp-app').trim() || 'mcp-app';
      const cardType = RENDER_CARD_ALIASES[rawCardType.toLowerCase()] ?? rawCardType;
      const data =
        args.data && typeof args.data === 'object' && !Array.isArray(args.data)
          ? (args.data as Record<string, unknown>)
          : {};
      const title = typeof args.title === 'string' && args.title.trim() ? args.title.trim() : undefined;
      const subtitle = typeof args.subtitle === 'string' && args.subtitle.trim() ? args.subtitle.trim() : undefined;
      const summary = typeof args.summary === 'string' && args.summary.trim() ? args.summary.trim() : undefined;
      return {
        output: { ok: true, rendered: true, cardType },
        renderedCard: {
          cardType,
          ...(title ? { title } : {}),
          ...(subtitle ? { subtitle } : {}),
          ...(summary ? { summary } : {}),
          data,
        },
      };
    }

    if (toolName === 'ProposeSkillUpdate') {
      const skillName = String(args.skillName ?? '').trim();
      const proposedContent = String(args.content ?? args.proposedContent ?? '');
      if (!skillName) {
        return { output: { error: 'skillName is required' }, isError: true };
      }
      const callerUser = this.db.getUserById(userId);
      const isAdmin = callerUser?.role === 'admin';
      const explicitSkillId = typeof args.skillId === 'string' && args.skillId.trim() ? args.skillId.trim() : null;
      const existing = explicitSkillId
        ? (this.db.db
            .prepare(
              `SELECT id, agent_id, name, description, content, published
               FROM skills
               WHERE id = ? AND (agent_id = ? OR (agent_id IS NULL AND (published = 1 OR ? = 1)))`,
            )
            .get(explicitSkillId, agentId, isAdmin ? 1 : 0) as Record<string, unknown> | undefined)
        : (this.db.db
            .prepare(
              `SELECT id, agent_id, name, description, content, published
               FROM skills
               WHERE name = ? AND (agent_id = ? OR (agent_id IS NULL AND (published = 1 OR ? = 1)))
               ORDER BY CASE WHEN agent_id = ? THEN 0 ELSE 1 END, published DESC, updated_at_ms DESC
               LIMIT 1`,
            )
            .get(skillName, agentId, isAdmin ? 1 : 0, agentId) as Record<string, unknown> | undefined);
      const reviewId = `srev-${uuid().slice(0, 12)}`;
      const now = Date.now();
      this.db.db
        .prepare(
          `INSERT INTO skill_reviews (id, skill_id, agent_id, skill_name, description, proposed_content, previous_content, reason, author_type, turn_id, status, created_at_ms, resolved_at_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'agent', NULL, 'pending', ?, NULL)`,
        )
        .run(
          reviewId,
          existing ? String(existing.id) : null,
          agentId,
          skillName,
          typeof args.description === 'string' ? args.description : existing ? String(existing.description ?? '') : '',
          proposedContent,
          existing ? String(existing.content ?? '') : '',
          typeof args.reason === 'string' ? args.reason : '',
          now,
        );
      this.hooks.onSkillReview?.(agentId, reviewId);
      const isGlobal = Boolean(existing && existing.agent_id == null);
      return {
        output: {
          ok: true,
          queued: true,
          reviewId,
          skillId: existing ? String(existing.id) : null,
          skillName,
          scope: isGlobal ? 'global' : 'agent',
          requiresAdminApproval: isGlobal,
          status: 'pending',
        },
      };
    }

    if (toolName === 'library_list') {
      const rows = this.db.db
        .prepare('SELECT name, size_bytes, content_type, updated_at_ms FROM library_files WHERE agent_id = ? ORDER BY name ASC')
        .all(agentId);
      return { output: { files: rows } };
    }

    if (toolName === 'ListAttachments' || toolName === 'list_attachments') {
      const limit = typeof args.limit === 'number' && Number.isFinite(args.limit)
        ? Math.max(1, Math.min(50, Math.round(args.limit)))
        : 20;
      const kindFilter = typeof args.kind === 'string' && args.kind.trim() ? args.kind.trim().toLowerCase() : 'all';
      const fetchLimit = kindFilter === 'all' ? limit : 200;
      const rows = this.db.db
        .prepare(
          'SELECT id, file_name, file_path, mime_type, size_bytes, created_at_ms FROM attachments WHERE agent_id = ? ORDER BY created_at_ms DESC LIMIT ?',
        )
        .all(convId, fetchLimit) as Array<{
        id: string;
        file_name: string;
        file_path: string;
        mime_type: string;
        size_bytes: number;
        created_at_ms: number;
      }>;
      const classifyKind = (fileName: string, mimeType: string): 'audio' | 'image' | 'video' | 'document' => {
        const m = mimeType.toLowerCase();
        const ext = path.extname(fileName).toLowerCase();
        if (m.startsWith('audio/') || ['.mp3', '.wav', '.m4a', '.ogg', '.opus', '.webm', '.aac', '.flac'].includes(ext)) {
          return 'audio';
        }
        if (m.startsWith('image/') || ['.png', '.jpg', '.jpeg', '.webp', '.gif', '.heic', '.avif'].includes(ext)) {
          return 'image';
        }
        if (m.startsWith('video/') || ['.mp4', '.mov', '.mkv', '.avi'].includes(ext)) {
          return 'video';
        }
        return 'document';
      };
      const items = rows
        .map((r) => {
          const itemKind = classifyKind(r.file_name, r.mime_type);
          return {
            id: r.id,
            fileName: r.file_name,
            path: r.file_path,
            mimeType: r.mime_type,
            kind: itemKind,
            sizeBytes: r.size_bytes,
            createdAtMs: r.created_at_ms,
            exists: fs.existsSync(r.file_path),
          };
        })
        .filter((it) => kindFilter === 'all' || it.kind === kindFilter)
        .slice(0, limit);
      return { output: { ok: true, attachments: items } };
    }

    if (toolName === 'generate_demo_image') {
      const rawName = String(args.fileName ?? 'demo-preview.png').replace(/[^A-Za-z0-9._-]/g, '_');
      const fileName = rawName.endsWith('.png') ? rawName : `${rawName}.png`;
      const png = makeDemoPng(96, 96);
      const att = await this.saveImageAttachment(
        convId,
        userId,
        fileName,
        png,
        'image/png',
        96,
        96,
        typeof args.caption === 'string' ? args.caption : undefined,
      );
      return {
        output: { path: att.path, fileName, width: 96, height: 96, sizeBytes: png.length },
        imageAttachment: att,
      };
    }

    if (toolName === 'load_skill') {
      const skillId = typeof (args.skillId ?? args.id) === 'string' ? String(args.skillId ?? args.id).trim() : '';
      const name = typeof args.name === 'string' ? args.name.trim() : '';
      if (!skillId && !name) return { output: { error: 'skillId or name is required' }, isError: true };
      type SkillRow = { id: string; name: string; description: string; content: string };
      let row: SkillRow | undefined;
      if (skillId) {
        row = this.db.db
          .prepare(
            `SELECT id, name, description, content FROM skills
             WHERE (agent_id = ? OR (agent_id IS NULL AND published = 1))
               AND (id = ? OR LOWER(name) = LOWER(?))
             ORDER BY CASE WHEN id = ? THEN 0 ELSE 1 END,
                      CASE WHEN agent_id = ? THEN 0 ELSE 1 END
             LIMIT 1`,
          )
          .get(agentId, skillId, skillId, skillId, agentId) as SkillRow | undefined;
      }
      if (!row && name) {
        row = this.db.db
          .prepare(
            `SELECT id, name, description, content FROM skills
             WHERE (agent_id = ? OR (agent_id IS NULL AND published = 1))
               AND (LOWER(name) = LOWER(?) OR id = ?)
             ORDER BY CASE WHEN LOWER(name) = LOWER(?) THEN 0 ELSE 1 END,
                      CASE WHEN agent_id = ? THEN 0 ELSE 1 END
             LIMIT 1`,
          )
          .get(agentId, name, name, name, agentId) as SkillRow | undefined;
      }
      if (!row) return { output: { error: 'skill not found' }, isError: true };
      return { output: { ok: true, id: row.id, name: row.name, description: row.description, content: row.content } };
    }

    if (toolName === 'vault_list_secrets') {
      const rows = this.db.db
        .prepare(
          "SELECT id, name, scope, agent_id, env_var_name, description, updated_at_ms FROM vault_secrets WHERE user_id = ? AND (scope = 'global' OR agent_id = ?) ORDER BY updated_at_ms DESC",
        )
        .all(userId, convId) as Record<string, unknown>[];
      return {
        output: {
          secrets: rows.map((r) => ({
            id: String(r.id),
            name: String(r.name),
            scope: String(r.scope),
            agentId: r.agent_id ? String(r.agent_id) : null,
            envVarName: r.env_var_name ? String(r.env_var_name) : null,
            description: String(r.description ?? ''),
          })),
        },
      };
    }

    if (toolName === 'vault_get_secret_meta') {
      const name = String(args.name ?? '').trim();
      const row = this.db.db
        .prepare("SELECT id, name, scope, agent_id, env_var_name, description, updated_at_ms FROM vault_secrets WHERE user_id = ? AND name = ? AND (scope = 'global' OR agent_id = ?)")
        .get(userId, name, convId) as Record<string, unknown> | undefined;
      if (!row) return { output: { error: `secret not found: ${name}` }, isError: true };
      return {
        output: {
          id: String(row.id),
          name: String(row.name),
          scope: String(row.scope),
          envVarName: row.env_var_name ? String(row.env_var_name) : null,
          description: String(row.description ?? ''),
          redacted: true,
        },
      };
    }

    if (toolName === 'canvas_create' || toolName === 'canvas_update' || toolName === 'canvas_read' || toolName === 'canvas_list') {
      const now = Date.now();
      if (toolName === 'canvas_list') {
        const rows = this.db.db
          .prepare('SELECT id, title, version, visibility, updated_at_ms FROM canvases WHERE agent_id = ? ORDER BY updated_at_ms DESC LIMIT 50')
          .all(convId) as Array<Record<string, unknown>>;
        return {
          output: {
            canvases: rows.map((r) => ({
              id: String(r.id),
              title: String(r.title ?? 'Canvas'),
              version: Number(r.version ?? 1),
              visibility: String(r.visibility ?? 'private'),
              updatedAtMs: Number(r.updated_at_ms ?? 0),
              appUrl: `/canvas/app/${String(r.id)}`,
              canvasUrl: `rokbot://app/v1/canvas/${String(r.id)}`,
            })),
          },
        };
      }
      if (toolName === 'canvas_read') {
        const canvasId = String(args.canvasId ?? '').trim();
        const row = this.db.db.prepare('SELECT * FROM canvases WHERE id = ? AND agent_id = ?').get(canvasId, convId) as Record<string, unknown> | undefined;
        if (!row) return { output: { error: `canvas not found: ${canvasId}` }, isError: true };
        return {
          output: {
            id: String(row.id),
            title: String(row.title ?? 'Canvas'),
            html: String(row.html ?? ''),
            sourceTsx: typeof row.source_tsx === 'string' ? row.source_tsx : null,
            version: Number(row.version ?? 1),
            visibility: String(row.visibility ?? 'private'),
            appUrl: `/canvas/app/${String(row.id)}`,
            canvasUrl: `rokbot://app/v1/canvas/${String(row.id)}`,
          },
        };
      }
      if (toolName === 'canvas_create') {
        const id = uuid();
        const title = String(args.title ?? 'Interactive Canvas').trim() || 'Interactive Canvas';
        const requestedVis = args.visibility === 'public' ? 'public' : 'private';
        const settings = this.db.getHostSettings(userId) as Record<string, unknown>;
        const coercedPrivate = requestedVis === 'public' && settings.publicCanvasSharingEnabled === false;
        const visibility = coercedPrivate ? 'private' : requestedVis;
        const sourceTsx = typeof args.sourceTsx === 'string' && args.sourceTsx.trim() ? args.sourceTsx : null;
        let html = typeof args.html === 'string' ? args.html : '';
        if (sourceTsx) {
          try {
            const compiled = await compileCanvasTsx(sourceTsx, title);
            html = compiled.html;
          } catch (err) {
            return {
              output: { error: `TSX compile error: ${err instanceof Error ? err.message : String(err)}` },
              isError: true,
            };
          }
        }
        if (!html.trim()) {
          return { output: { error: 'canvas_create requires non-empty html or sourceTsx' }, isError: true };
        }
        const publicToken = visibility === 'public' ? randomBytes(32).toString('base64url') : null;
        const publishedAtMs = visibility === 'public' ? now : null;
        this.db.db
          .prepare(
            `INSERT INTO canvases (id, agent_id, user_id, title, html, source_tsx, version, published_at_ms, visibility, public_token, created_at_ms, updated_at_ms)
             VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)`,
          )
          .run(id, convId, userId, title, html, sourceTsx, publishedAtMs, visibility, publicToken, now, now);
        this.hooks.onCanvasUpdated?.({
          agentId: convId,
          userId,
          canvasId: id,
          title,
          version: 1,
          visibility,
          updatedAtMs: now,
        });
        return {
          output: {
            ok: true,
            id,
            title,
            visibility,
            ...(publicToken ? { publicUrl: `/canvas/${publicToken}` } : {}),
            ...(coercedPrivate ? { visibilityNotice: 'Public canvas sharing is disabled by host settings' } : {}),
            appUrl: `/canvas/app/${id}`,
            canvasUrl: `rokbot://app/v1/canvas/${id}`,
          },
        };
      }
      const canvasId = String(args.canvasId ?? '').trim();
      const row = this.db.db.prepare('SELECT * FROM canvases WHERE id = ? AND agent_id = ?').get(canvasId, convId) as Record<string, unknown> | undefined;
      if (!row) return { output: { error: `canvas not found: ${canvasId}` }, isError: true };
      const title = typeof args.title === 'string' && args.title.trim() ? args.title.trim() : String(row.title);
      const requestedVis = args.visibility === 'public' || args.visibility === 'private' ? args.visibility : String(row.visibility ?? 'private');
      const settings = this.db.getHostSettings(userId) as Record<string, unknown>;
      const coercedPrivate = requestedVis === 'public' && settings.publicCanvasSharingEnabled === false;
      const visibility = coercedPrivate ? 'private' : requestedVis;
      const hasNewTsx = typeof args.sourceTsx === 'string' && args.sourceTsx.trim().length > 0;
      const nextSourceTsx = hasNewTsx ? String(args.sourceTsx) : (typeof row.source_tsx === 'string' ? row.source_tsx : null);
      let html = typeof args.html === 'string' ? args.html : String(row.html ?? '');
      if (hasNewTsx) {
        try {
          const compiled = await compileCanvasTsx(nextSourceTsx!, title);
          html = compiled.html;
        } catch (err) {
          return {
            output: { error: `TSX compile error: ${err instanceof Error ? err.message : String(err)}` },
            isError: true,
          };
        }
      }
      const publicToken =
        visibility === 'public'
          ? typeof row.public_token === 'string' && row.public_token
            ? row.public_token
            : randomBytes(32).toString('base64url')
          : null;
      const publishedAtMs =
        visibility === 'public'
          ? typeof row.published_at_ms === 'number'
            ? row.published_at_ms
            : now
          : null;
      const nextVersion = Number(row.version ?? 1) + 1;
      this.db.db
        .prepare(
          'UPDATE canvases SET title = ?, html = ?, source_tsx = ?, visibility = ?, public_token = ?, published_at_ms = ?, version = ?, updated_at_ms = ? WHERE id = ?',
        )
        .run(title, html, nextSourceTsx, visibility, publicToken, publishedAtMs, nextVersion, now, canvasId);
      this.hooks.onCanvasUpdated?.({
        agentId: convId,
        userId,
        canvasId,
        title,
        version: nextVersion,
        visibility,
        updatedAtMs: now,
      });
      return {
        output: {
          ok: true,
          id: canvasId,
          title,
          visibility,
          ...(publicToken ? { publicUrl: `/canvas/${publicToken}` } : {}),
          ...(coercedPrivate ? { visibilityNotice: 'Public canvas sharing is disabled by host settings' } : {}),
          appUrl: `/canvas/app/${canvasId}`,
          canvasUrl: `rokbot://app/v1/canvas/${canvasId}`,
        },
      };
    }

    if (toolName === 'canvas_delete') {
      const canvasId = String(args.canvasId ?? '').trim();
      if (!canvasId) return { output: { ok: false, error: 'canvasId is required' }, isError: true };
      const res = this.db.db.prepare('DELETE FROM canvases WHERE id = ? AND agent_id = ?').run(canvasId, convId);
      if (res.changes === 0) {
        return { output: { ok: false, error: `canvas not found: ${canvasId}` }, isError: true };
      }
      return { output: { ok: true, deleted: true, canvasId } };
    }

    if (toolName === 'notes_list') {
      return { output: { docs: this.db.listLibraryDocs(convId) } };
    }

    if (toolName === 'notes_save') {
      const title = String(args.title ?? 'Note').trim() || 'Note';
      const content = String(args.content ?? '');
      const docId = typeof args.docId === 'string' && args.docId.trim() ? args.docId.trim() : undefined;
      const format = typeof args.format === 'string' ? args.format : 'markdown';
      const existing = docId ? this.db.getLibraryDoc(docId) : null;
      const saved =
        existing && existing.agentId === convId
          ? this.db.updateLibraryDoc(existing.id, { title, content, format }) ??
            this.db.createLibraryDoc({ agentId: convId, userId, title, content, format })
          : this.db.createLibraryDoc({ agentId: convId, userId, title, content, format });
      return { output: { ok: true, doc: saved } };
    }

    if (toolName === 'doc_extract_text') {
      const rawPath = String(args.path ?? '').trim();
      if (!rawPath) return { output: { error: 'path required' }, isError: true };
      const resolved = path.resolve(rawPath);
      const agentRoot = path.resolve(this.db.agentsDir, convId);
      const realRoot = fs.existsSync(agentRoot) ? fs.realpathSync(agentRoot) : agentRoot;
      const realPath = fs.existsSync(resolved) ? fs.realpathSync(resolved) : resolved;
      if (!realPath.startsWith(realRoot + path.sep)) {
        return { output: { error: 'path outside agent storage' }, isError: true };
      }
      if (!fs.existsSync(realPath)) return { output: { error: 'file not found' }, isError: true };
      const extLower = path.extname(realPath).toLowerCase();
      if (['.mp3', '.wav', '.m4a', '.ogg', '.opus', '.webm', '.aac', '.flac'].includes(extLower)) {
        return {
          output: {
            ok: false,
            error: 'Binary audio file detected; call TranscribeAudio to transcribe audio attachments.',
          },
          isError: true,
        };
      }
      const buf = fs.readFileSync(realPath);
      const extracted = extractDocumentText(buf, realPath);
      const maxChars = typeof args.maxChars === 'number' ? Math.max(200, Math.min(200_000, args.maxChars)) : 32_768;
      if (extracted) {
        return {
          output: {
            ok: true,
            path: rawPath,
            text: extracted.text.slice(0, maxChars),
            truncated: extracted.truncated || extracted.text.length > maxChars,
          },
        };
      }
      const utf = buf.toString('utf8');
      return { output: { ok: true, path: rawPath, text: utf.slice(0, maxChars), truncated: utf.length > maxChars } };
    }

    if (toolName === 'search_transcripts') {
      const query = String(args.query ?? '').trim();
      const targetAgentId = typeof args.agentId === 'string' && args.agentId ? args.agentId : undefined;
      let agents: NonNullable<ReturnType<typeof this.db.getAgentRecord>>[];
      if (targetAgentId) {
        const rec = this.db.canUserAccessAgent(userId, 'member', targetAgentId);
        if (!rec) {
          return { output: { error: 'agent not found or inaccessible' }, isError: true };
        }
        agents = [rec];
      } else {
        agents = this.db.listOwnedAgentRecords(userId);
      }
      const res = this.db.searchTranscriptEntries({
        agents,
        query,
        limit: typeof args.limit === 'number' ? Math.max(1, Math.min(50, args.limit)) : 15,
        cursorOffset: 0,
        singleAgentId: targetAgentId,
      });
      return { output: res };
    }

    if (toolName === 'spawn_subagent') {
      const prompt = String(args.prompt ?? '').trim();
      if (!prompt) return { output: { error: 'prompt required' }, isError: true };
      const rawType = String(args.subagentType ?? 'generalPurpose');
      const subagentType: PromptRole = (
        ['generalPurpose', 'computerUse', 'browserUse', 'automation'].includes(rawType)
          ? rawType
          : 'generalPurpose'
      ) as PromptRole;
      if (this.hooks.spawnBackgroundSubagentFn) {
        const bg = this.hooks.spawnBackgroundSubagentFn({
          parentAgentId: agentId,
          conversationAgentId: convId,
          userId,
          prompt,
          subagentType,
          ...(args.fork === true ? { fork: true } : {}),
          ...(args.worktree === true ? { worktree: true } : {}),
          bubbleApprovals: typeof args.bubbleApprovals === 'boolean' ? args.bubbleApprovals : true,
        });
        return {
          output: {
            ok: bg.ok,
            taskId: bg.subagentId,
            subagentId: bg.subagentId,
            status: bg.status ?? 'running',
            subagentType,
            ...(bg.error ? { error: bg.error } : {}),
          },
          isError: !bg.ok,
        };
      }
      const taskId = `sub-${uuid().slice(0, 10)}`;
      if (this.hooks.runSubagentFn) {
        const res = await this.hooks.runSubagentFn({
          parentAgentId: agentId,
          conversationAgentId: convId,
          userId,
          prompt,
          subagentType,
          ...(args.fork === true ? { fork: true } : {}),
          ...(args.worktree === true ? { worktree: true } : {}),
          ...(args.bubbleApprovals === true ? { bubbleApprovals: true } : {}),
        });
        return { output: { taskId, status: 'completed', ...res } };
      }
      return { output: { ok: true, taskId, status: 'queued' } };
    }

    if (toolName === 'message_subagent') {
      const subagentId = String(args.subagentId ?? '').trim();
      const message = String(args.message ?? '').trim();
      if (!subagentId || !message) {
        return { output: { error: 'subagentId and message are required' }, isError: true };
      }
      if (!this.hooks.messageSubagentFn) {
        return { output: { error: 'Subagent messaging not configured' }, isError: true };
      }
      const res = await this.hooks.messageSubagentFn({
        subagentId,
        message,
        parentAgentId: agentId,
        conversationAgentId: convId,
        userId,
        awaitResult: args.awaitResult === true,
        ...(typeof args.timeoutMs === 'number' ? { timeoutMs: args.timeoutMs } : {}),
        ...(typeof args.bubbleApprovals === 'boolean' ? { bubbleApprovals: args.bubbleApprovals } : {}),
      });
      return { output: res, isError: res.ok === false };
    }

    if (toolName === 'await_subagent') {
      const subagentId = String(args.subagentId ?? '').trim();
      if (!subagentId) return { output: { error: 'subagentId required' }, isError: true };
      if (!this.hooks.awaitSubagentFn) return { output: { error: 'Subagent runtime unavailable' }, isError: true };
      const timeoutMs = typeof args.timeoutMs === 'number' && Number.isFinite(args.timeoutMs) ? args.timeoutMs : undefined;
      const outcome = await this.hooks.awaitSubagentFn(subagentId, timeoutMs, agentId);
      if (outcome === null) {
        return { output: { ok: false, subagentId, status: 'unknown_or_timeout' }, isError: false };
      }
      return { output: { ok: true, subagentId, outcome } };
    }

    if (toolName === 'steer_subagent') {
      const subagentId = String(args.subagentId ?? '').trim();
      const message = String(args.message ?? '').trim();
      if (!subagentId || !message) return { output: { error: 'subagentId and message required' }, isError: true };
      if (!this.hooks.steerSubagentFn) return { output: { error: 'Subagent runtime unavailable' }, isError: true };
      const res = this.hooks.steerSubagentFn(subagentId, message, agentId);
      return { output: res, isError: !res.ok };
    }

    if (toolName === 'stop_subagent') {
      const subagentId = String(args.subagentId ?? '').trim();
      if (!subagentId) return { output: { error: 'subagentId required' }, isError: true };
      if (!this.hooks.stopSubagentFn) return { output: { error: 'Subagent runtime unavailable' }, isError: true };
      const reason = typeof args.reason === 'string' && args.reason.trim() ? args.reason.trim() : undefined;
      const stopped = this.hooks.stopSubagentFn(subagentId, reason, agentId);
      return { output: { ok: stopped, subagentId, status: stopped ? 'aborted' : 'not-running' } };
    }

    if (toolName === 'list_subagents') {
      const items = this.hooks.listSubagentsFn ? this.hooks.listSubagentsFn(agentId) : [];
      return { output: { items } };
    }

    if (toolName === 'DispatchWorkerTask') {
      const prompt = String(args.prompt ?? '').trim();
      if (!prompt) return { output: { error: 'prompt required' }, isError: true };
      const rawType = String(args.subagentType ?? 'generalPurpose');
      const subagentType: PromptRole = (
        ['generalPurpose', 'computerUse', 'browserUse', 'automation'].includes(rawType)
          ? rawType
          : 'generalPurpose'
      ) as PromptRole;
      if (this.hooks.dispatchWorkerTaskFn) {
        const res = await this.hooks.dispatchWorkerTaskFn({
          parentAgentId: agentId,
          conversationAgentId: convId,
          userId,
          prompt,
          subagentType,
          ...(args.fork === true ? { fork: true } : {}),
          ...(args.worktree === true ? { worktree: true } : {}),
          ...(args.background !== undefined ? { background: args.background === true } : { background: true }),
          ...(args.reuseSticky === true ? { reuseSticky: true } : {}),
          ...(typeof args.maxSteps === 'number' ? { maxSteps: args.maxSteps } : {}),
          ...(typeof args.bubbleApprovals === 'boolean' ? { bubbleApprovals: args.bubbleApprovals } : {}),
        });
        return { output: res, isError: res.ok === false };
      }
      if (this.hooks.spawnBackgroundSubagentFn) {
        const bg = this.hooks.spawnBackgroundSubagentFn({
          parentAgentId: agentId,
          conversationAgentId: convId,
          userId,
          prompt,
          subagentType,
          ...(args.fork === true ? { fork: true } : {}),
          ...(args.worktree === true ? { worktree: true } : {}),
          bubbleApprovals: typeof args.bubbleApprovals === 'boolean' ? args.bubbleApprovals : true,
        });
        return {
          output: {
            ok: bg.ok,
            subagentId: bg.subagentId,
            status: bg.status ?? 'running',
            ...(bg.error ? { error: bg.error } : {}),
          },
          isError: !bg.ok,
        };
      }
      return { output: { error: 'Worker runtime unavailable' }, isError: true };
    }

    if (toolName === 'CheckWorkerStatus') {
      const subagentId = typeof args.subagentId === 'string' && args.subagentId.trim() ? args.subagentId.trim() : undefined;
      if (this.hooks.checkWorkerStatusFn) {
        return {
          output: this.hooks.checkWorkerStatusFn({
            parentAgentId: agentId,
            conversationAgentId: convId,
            ...(subagentId ? { subagentId } : {}),
          }),
        };
      }
      const items = this.hooks.listSubagentsFn ? this.hooks.listSubagentsFn(agentId) : [];
      return { output: { items } };
    }

    if (toolName === 'MessageWorker') {
      const message = String(args.message ?? '').trim();
      if (!message) return { output: { error: 'message required' }, isError: true };
      const subagentId = typeof args.subagentId === 'string' && args.subagentId.trim() ? args.subagentId.trim() : undefined;
      if (this.hooks.messageWorkerFn) {
        const res = await this.hooks.messageWorkerFn({
          parentAgentId: agentId,
          conversationAgentId: convId,
          userId,
          ...(subagentId ? { subagentId } : {}),
          message,
          awaitResult: args.awaitResult === true,
          ...(typeof args.timeoutMs === 'number' ? { timeoutMs: args.timeoutMs } : {}),
          ...(typeof args.bubbleApprovals === 'boolean' ? { bubbleApprovals: args.bubbleApprovals } : {}),
        });
        return { output: res, isError: res.ok === false };
      }
      if (subagentId && this.hooks.messageSubagentFn) {
        const res = await this.hooks.messageSubagentFn({
          subagentId,
          message,
          parentAgentId: agentId,
          conversationAgentId: convId,
          userId,
          awaitResult: args.awaitResult === true,
          ...(typeof args.timeoutMs === 'number' ? { timeoutMs: args.timeoutMs } : {}),
          ...(typeof args.bubbleApprovals === 'boolean' ? { bubbleApprovals: args.bubbleApprovals } : {}),
        });
        return { output: res, isError: res.ok === false };
      }
      return { output: { error: 'No worker target available' }, isError: true };
    }

    if (toolName === 'CancelWorker') {
      const subagentId = typeof args.subagentId === 'string' && args.subagentId.trim() ? args.subagentId.trim() : undefined;
      const reason = typeof args.reason === 'string' && args.reason.trim() ? args.reason.trim() : undefined;
      if (this.hooks.cancelWorkerFn) {
        return {
          output: this.hooks.cancelWorkerFn({
            parentAgentId: agentId,
            conversationAgentId: convId,
            ...(subagentId ? { subagentId } : {}),
            ...(reason ? { reason } : {}),
          }),
        };
      }
      if (subagentId && this.hooks.stopSubagentFn) {
        const stopped = this.hooks.stopSubagentFn(subagentId, reason, agentId);
        return { output: { ok: stopped, subagentId, status: stopped ? 'aborted' : 'not-running' } };
      }
      return { output: { ok: false, status: 'not-running' } };
    }

    if (toolName === 'wake_parent') {
      const parentId = String(args.parentAgentId ?? '').trim();
      const summary = String(args.summary ?? '').trim();
      if (!parentId || !summary) return { output: { error: 'parentAgentId and summary required' }, isError: true };
      if (this.agentMessageFn) {
        const res = await this.agentMessageFn({ fromAgentId: convId, userId, toAgentId: parentId, message: summary });
        return { output: { ok: true, delivered: res.ok } };
      }
      return { output: { error: 'inter-agent relay unavailable' }, isError: true };
    }

    if (toolName === 'list_routines') {
      const rows = this.db.db
        .prepare('SELECT id, name, trigger_type, cron, enabled, last_run_at_ms, last_status FROM automations WHERE agent_id = ? ORDER BY created_at_ms DESC')
        .all(convId);
      return { output: { routines: rows } };
    }

    if (toolName === 'group_broadcast_note') {
      const note = String(args.note ?? '').trim();
      if (!note) return { output: { error: 'note required' }, isError: true };
      const cur = this.db.getAgentMemory(convId).content;
      const next = cur.trim() ? `${cur.trimEnd()}\n- [Group Note] ${note}` : `- [Group Note] ${note}`;
      this.db.setAgentMemory(convId, next);
      return { output: { ok: true, convId, recorded: true } };
    }

    if (toolName === 'proactive_schedule_hint') {
      const promptHint = String(args.promptHint ?? '').trim();
      const enabled = args.enabled !== false;
      const now = Date.now();
      this.db.db
        .prepare(
          `INSERT INTO proactive_configs (agent_id, enabled, cooldown_minutes, custom_hint, updated_at_ms)
           VALUES (?, ?, 60, ?, ?)
           ON CONFLICT(agent_id) DO UPDATE SET
             enabled = excluded.enabled,
             custom_hint = excluded.custom_hint,
             updated_at_ms = excluded.updated_at_ms`,
        )
        .run(convId, enabled ? 1 : 0, promptHint, now);
      return { output: { ok: true, agentId: convId, enabled, promptHint } };
    }

    if (toolName === 'box_exec' || toolName === 'await_shell') {
      const cmd = String(args.command ?? 'echo ok');
      const secretCheck = detectHostSecretScanCommand(cmd);
      if (secretCheck.blocked) {
        return {
          output: { ok: false, blocked: true, error: secretCheck.reason },
          isError: true,
        };
      }
      const { env, plaintexts } = getDecryptedEnvForAgent(this.db, userId, convId);
      const sessionId = typeof args.sessionId === 'string' && args.sessionId.trim() ? args.sessionId.trim() : undefined;
      if (args.background === true && this.hooks.backgroundJobs) {
        const hostClient = this.boxManager.getClientForAgent(convId, userId);
        if (hostClient instanceof HostLocalBoxClient) {
          const caps = this.boxManager.resolveExecutionCapabilitiesForAgent(convId, userId);
          const sessionState = sessionId ? this.hooks.shellSessions?.get(convId, sessionId) : undefined;
          const rawCwd = typeof args.cwd === 'string' ? args.cwd : sessionState?.cwd;
          let resolvedCwd = caps.workspaceRoot;
          const hasExplicitCwd = Boolean(rawCwd && rawCwd.trim());
          if (hasExplicitCwd) {
            try {
              resolvedCwd = hostClient.resolvePath(rawCwd!);
            } catch (err) {
              return {
                output: { error: err instanceof Error ? err.message : String(err) },
                isError: true,
              };
            }
          }
          if (resolvedCwd && (!hasExplicitCwd || resolvedCwd === caps.workspaceRoot)) {
            fs.mkdirSync(resolvedCwd, { recursive: true });
          }
          const sanitizedBaseEnv = sanitizeHostChildEnv(process.env);
          const bgShellCmd = process.platform === 'win32' ? (process.env.ComSpec || 'cmd.exe') : '/bin/sh';
          const bgShellArgs = process.platform === 'win32' ? ['/c', cmd] : ['-c', cmd];
          const wrappedBg = wrapCommandWithOsSandbox(bgShellCmd, bgShellArgs, {
            mode: resolveHostSandboxMode(),
            workspaceRoot: caps.workspaceRoot,
            allowedRoots: hostClient.getAllowedRoots(),
          });
          const job = this.hooks.backgroundJobs.startJob({
            agentId: convId,
            command: cmd,
            cwd: resolvedCwd,
            baseEnv: sanitizedBaseEnv,
            env: { ...(sessionState?.env ?? {}), ...env },
            secretsToScrub: plaintexts,
            spawnCommand: wrappedBg.cmd,
            spawnArgs: wrappedBg.args,
            timeoutMs: typeof args.timeoutMs === 'number' ? args.timeoutMs : undefined,
          });
          this.hooks.onProgressStateChanged?.(convId);
          return { output: { ok: true, background: true, job } };
        }
      }
      if (sessionId && args.resetSession === true) {
        this.hooks.shellSessions?.reset(convId, sessionId);
      }
      const wrapped =
        sessionId && this.hooks.shellSessions
          ? this.hooks.shellSessions.wrapCommand(convId, sessionId, cmd)
          : null;
      const effectiveCmd = wrapped ? wrapped.wrappedCommand : cmd;
      const effectiveCwd = typeof args.cwd === 'string' ? args.cwd : wrapped?.cwd;
      const effectiveEnv = wrapped ? { ...wrapped.env, ...env } : env;
      try {
        const execOutcome = await this.withBoxClientRetry(convId, userId, (client) =>
          client.exec(
            {
              cmd: effectiveCmd,
              cwd: effectiveCwd,
              timeoutMs: typeof args.timeoutMs === 'number' ? args.timeoutMs : undefined,
              ...(Object.keys(effectiveEnv).length > 0 ? { env: effectiveEnv } : {}),
            },
            opts?.signal,
          ),
        );
        if (execOutcome.missing) {
          return { output: { error: 'Cloud computer box is unavailable' }, isError: true };
        }
        const res = execOutcome.value;
        const rawStdout = res.stdoutBase64 ? Buffer.from(res.stdout, 'base64').toString('utf8') : res.stdout;
        const rawStderr = res.stderrBase64 ? Buffer.from(res.stderr, 'base64').toString('utf8') : res.stderr;
        let stdout = scrubSecrets(rawStdout, plaintexts);
        const stderr = scrubSecrets(rawStderr, plaintexts);
        let sessionMeta: { sessionId: string; cwd?: string; envCount: number } | undefined;
        if (sessionId && this.hooks.shellSessions) {
          const consumed = this.hooks.shellSessions.consumeResult(convId, sessionId, stdout, {
            exitCode: res.exitCode,
            baseEnv: env,
          });
          stdout = consumed.cleanStdout;
          sessionMeta = { sessionId, ...(consumed.cwd ? { cwd: consumed.cwd } : {}), envCount: consumed.envCount };
        }
        return {
          output: { ...res, stdout, stderr, ...(sessionMeta ? { session: sessionMeta } : {}) },
          isError: res.exitCode !== 0,
        };
      } catch (err) {
        const msg = scrubSecrets(err instanceof Error ? err.message : String(err), plaintexts);
        return { output: { error: msg }, isError: true };
      }
    }

    if (toolName === 'send_file' || toolName === 'box_send_file') {
      const rawPath = String(args.path ?? '').trim();
      if (!rawPath) {
        return { output: { error: 'path is required' }, isError: true };
      }
      const caption = typeof args.caption === 'string' ? args.caption.trim() : undefined;
      const requestedName =
        typeof args.fileName === 'string' && args.fileName.trim()
          ? path.basename(args.fileName.trim())
          : path.basename(rawPath) || 'attachment.bin';
      const safeName = requestedName.replace(/[^A-Za-z0-9._\-\u4e00-\u9fff]/g, '_') || 'attachment.bin';
      const mime = mimeForFilename(safeName);
      const inlineImagePreviewLimit = 32 * 1024 * 1024;
      const attDir = path.join(this.db.agentsDir, convId, 'attachments');
      fs.mkdirSync(attDir, { recursive: true });
      const absPath = path.join(attDir, `${Date.now()}-${uuid().slice(0, 8)}-${safeName}`);
      let sizeBytes = 0;
      let fileSha256 = '';

      try {
        const agentStorageRoot = path.resolve(this.db.agentsDir, convId);
        const realAgentStorageRoot = fs.existsSync(agentStorageRoot) ? fs.realpathSync(agentStorageRoot) : agentStorageRoot;
        const resolvedLocal = path.resolve(rawPath);
        if (resolvedLocal.startsWith(agentStorageRoot + path.sep) && fs.existsSync(resolvedLocal)) {
          const lst = fs.lstatSync(resolvedLocal);
          if (lst.isSymbolicLink() || !lst.isFile()) {
            return { output: { error: 'symlinks and non-regular files are forbidden in send_file' }, isError: true };
          }
          const realLocal = fs.realpathSync(resolvedLocal);
          if (!realLocal.startsWith(realAgentStorageRoot + path.sep)) {
            return { output: { error: 'resolved path escapes current agent storage' }, isError: true };
          }
          const stat = fs.statSync(resolvedLocal);
          sizeBytes = stat.size;
          fs.copyFileSync(resolvedLocal, absPath);
          const hash = createHash('sha256');
          const buf = Buffer.allocUnsafe(1024 * 1024);
          const fd = fs.openSync(absPath, 'r');
          try {
            while (true) {
              const n = fs.readSync(fd, buf, 0, buf.length, null);
              if (n <= 0) break;
              hash.update(n === buf.length ? buf : buf.subarray(0, n));
            }
          } finally {
            fs.closeSync(fd);
          }
          fileSha256 = hash.digest('hex');
        } else if (resolvedLocal.startsWith(path.resolve(this.db.agentsDir) + path.sep)) {
          return { output: { error: 'access denied to other agent storage' }, isError: true };
        } else {
          const resolvedForSend = this.boxManager.resolveBoxForAgent(convId, userId);
          if (resolvedForSend.kind === 'none') {
            return { output: { error: BOX_DISABLED_MSG }, isError: true };
          }
          if (resolvedForSend.kind === 'unavailable' && resolvedForSend.errorCode === 'E_BOX_UNAVAILABLE') {
            return { output: { error: `${resolvedForSend.errorCode}: ${resolvedForSend.reason ?? 'Bound box is unavailable'}`, code: resolvedForSend.errorCode }, isError: true };
          }
          const readForSend = await this.withBoxClientRetry(convId, userId, async (client) => {
            const hash = createHash('sha256');
            const fd = fs.openSync(absPath, 'w');
            let offset = 0;
            let totalRead = 0;
            try {
              while (true) {
                const res = await client.readFileChunk(rawPath, offset, 1048576);
                const chunk = Buffer.from(res.data ?? '', 'base64');
                if (chunk.length > 0) {
                  fs.writeSync(fd, chunk, 0, chunk.length, offset);
                  hash.update(chunk);
                  totalRead += chunk.length;
                  offset += chunk.length;
                }
                if (res.eof || chunk.length === 0 || (res.size > 0 && offset >= res.size)) {
                  break;
                }
              }
            } catch (err) {
              fs.closeSync(fd);
              fs.rmSync(absPath, { force: true });
              throw err;
            }
            fs.closeSync(fd);
            return { sizeBytes: totalRead, sha256: hash.digest('hex') };
          });
          if (readForSend.missing) {
            fs.rmSync(absPath, { force: true });
            return { output: { error: BOX_UNCONFIGURED_MSG }, isError: true };
          }
          sizeBytes = readForSend.value.sizeBytes;
          fileSha256 = readForSend.value.sha256;
        }

        if (mime.startsWith('image/') && sizeBytes <= inlineImagePreviewLimit) {
          const fileBuf = fs.readFileSync(absPath);
          fs.rmSync(absPath, { force: true });
          const dims = readImageDimensions(fileBuf);
          const width = dims?.width ?? 0;
          const height = dims?.height ?? 0;
          const att = await this.saveImageAttachment(convId, userId, safeName, fileBuf, mime, width, height, caption);
          return {
            output: {
              ok: true,
              path: att.path,
              fileName: att.fileName,
              mimeType: att.mimeType,
              width: att.width,
              height: att.height,
              sizeBytes: att.sizeBytes,
              sentToChat: true,
            },
            imageAttachment: att,
          };
        }

        this.db.db
          .prepare(
            `INSERT INTO attachments (id, agent_id, user_id, file_name, file_path, mime_type, size_bytes, sha256, created_at_ms)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(uuid(), convId, userId, safeName, absPath, mime, sizeBytes, fileSha256, Date.now());
        if (mime.startsWith('video/')) {
          return {
            output: {
              ok: true,
              path: absPath,
              fileName: safeName,
              mimeType: mime,
              sizeBytes,
              sentToChat: true,
            },
            videoAttachment: {
              path: absPath,
              fileName: safeName,
              mimeType: mime,
              sizeBytes,
              ...(caption ? { caption } : {}),
            },
          };
        }
        return {
          output: {
            ok: true,
            path: absPath,
            fileName: safeName,
            mimeType: mime,
            sizeBytes,
            sentToChat: true,
          },
          fileAttachment: {
            path: absPath,
            fileName: safeName,
            mimeType: mime,
            sizeBytes,
            ...(caption ? { caption } : {}),
          },
        };
      } catch (err) {
        fs.rmSync(absPath, { force: true });
        return { output: { error: err instanceof Error ? err.message : String(err) }, isError: true };
      }
    }

    if (
      toolName === 'box_read_file' ||
      toolName === 'box_write_file' ||
      toolName === 'box_edit_file' ||
      toolName === 'box_apply_patch' ||
      toolName === 'box_glob' ||
      toolName === 'box_grep' ||
      toolName === 'box_list_files' ||
      toolName === 'box_mkdir' ||
      toolName === 'box_screenshot' ||
      toolName === 'box_gui_action' ||
      toolName === 'box_request_takeover'
    ) {
      if (toolName === 'box_gui_action' && this.boxManager.getScreenSeat(convId) === 'user') {
        return {
          output: {
            error: 'Screen control is currently held by the user (screenSeat=user). Wait for handBackForeverBox before performing GUI actions.',
          },
          isError: true,
        };
      }
      try {
        const outcome = await this.withBoxClientRetry(convId, userId, async (client): Promise<ToolExecutionResult> => {
          if (toolName === 'box_read_file') {
            const filePath = String(args.path ?? '');
            const offset = typeof args.offset === 'number' ? Math.max(0, Math.floor(args.offset)) : 0;
            const length = typeof args.length === 'number' ? Math.max(1, Math.floor(args.length)) : 1048576;
            const res = await client.readFileChunk(filePath, offset, length);
            const ext = path.extname(filePath).toLowerCase();
            const isImageExt = ext === '.png' || ext === '.jpg' || ext === '.jpeg' || ext === '.webp' || ext === '.gif';
            if (isImageExt && offset === 0 && res.size > 0 && res.size <= 20 * 1024 * 1024) {
              const chunks: Buffer[] = [Buffer.from(res.data, 'base64')];
              let curOffset = res.offset + chunks[0]!.length;
              let eof = res.eof;
              while (!eof && curOffset < res.size && curOffset < 20 * 1024 * 1024) {
                const next = await client.readFileChunk(filePath, curOffset, 1024 * 1024);
                const nb = Buffer.from(next.data, 'base64');
                if (nb.length === 0) break;
                chunks.push(nb);
                curOffset += nb.length;
                eof = next.eof;
              }
              const fullBuf = Buffer.concat(chunks);
              const dims = readImageDimensions(fullBuf);
              if (dims) {
                const mimeType =
                  ext === '.jpg' || ext === '.jpeg'
                    ? 'image/jpeg'
                    : ext === '.webp'
                      ? 'image/webp'
                      : ext === '.gif'
                        ? 'image/gif'
                        : 'image/png';
                const att = await this.saveImageAttachment(
                  convId,
                  userId,
                  path.basename(filePath) || 'image.png',
                  fullBuf,
                  mimeType,
                  dims.width,
                  dims.height,
                );
                return {
                  output: {
                    path: res.path,
                    mimeType,
                    width: dims.width,
                    height: dims.height,
                    size: fullBuf.length,
                    attachedToVision: true,
                    note: 'Image attached directly to visual context; inspect visually without running OCR.',
                  },
                  visionAttachments: [
                    {
                      path: att.path,
                      mimeType: att.mimeType,
                      width: dims.width,
                      height: dims.height,
                      sizeBytes: fullBuf.length,
                      observationNote: `Image read from ${res.path} (${dims.width}x${dims.height}px)`,
                    },
                  ],
                };
              }
            }
            const content = Buffer.from(res.data, 'base64').toString('utf8');
            this.hooks.fsGuard?.observe(convId, res.path, {
              sha256: res.sha256,
              size: res.size,
            });
            return {
              output: {
                path: res.path,
                content,
                offset: res.offset,
                length: res.length,
                size: res.size,
                eof: res.eof,
                sha256: res.sha256,
              },
            };
          }

          if (toolName === 'box_write_file') {
            const filePath = String(args.path ?? '');
            const content = String(args.content ?? '');
            const mkdirs = args.mkdirs !== false;
            const force = args.force === true;
            const expectedSha256 = typeof args.expectedSha256 === 'string' && args.expectedSha256.trim() ? args.expectedSha256.trim() : undefined;
            const preState = await readCurrentFileState(client, filePath, 2 * 1024 * 1024);
            if (this.hooks.fsGuard) {
              const check = this.hooks.fsGuard.checkWriteAllowed(
                convId,
                filePath,
                { existed: preState.existed, sha256: preState.sha256 },
                { force, expectedSha256 },
              );
              if (!check.ok) {
                return { output: { ok: false, code: check.code, error: check.error }, isError: true };
              }
            }
            const nextBuf = Buffer.from(content, 'utf8');
            const afterSha256 = sha256Buffer(nextBuf);
            if (opts?.requestId) {
              await capturePreWriteSnapshot(this.db, client, {
                agentId: convId,
                requestId: opts.requestId,
                filePath,
                afterSha256,
                preReadState: preState,
              });
            }
            const res = await client.writeFileChunk({
              path: filePath,
              offset: 0,
              data: nextBuf.toString('base64'),
              truncate: true,
              mkdirs,
              final: true,
            });
            this.hooks.fsGuard?.observe(convId, filePath, {
              sha256: afterSha256,
              size: nextBuf.byteLength,
            });
            return { output: res };
          }

          if (toolName === 'box_edit_file') {
            const filePath = String(args.path ?? '').trim();
            const oldString = String(args.oldString ?? '');
            const newString = String(args.newString ?? '');
            const replaceAll = args.replaceAll === true;
            const force = args.force === true;
            const expectedSha256 = typeof args.expectedSha256 === 'string' && args.expectedSha256.trim() ? args.expectedSha256.trim() : undefined;
            if (!filePath || !oldString) {
              return { output: { error: 'path and non-empty oldString are required' }, isError: true };
            }
            const readRes = await client.readFileChunk(filePath, 0, 4 * 1024 * 1024);
            if (!readRes.eof) {
              return {
                output: { error: `File exceeds 4 MiB edit limit (${readRes.size ?? 'unknown'} bytes): ${filePath}` },
                isError: true,
              };
            }
            const preBuf = Buffer.from(readRes.data, 'base64');
            const preSha = readRes.sha256 || sha256Buffer(preBuf);
            if (this.hooks.fsGuard) {
              const check = this.hooks.fsGuard.checkWriteAllowed(
                convId,
                filePath,
                { existed: true, sha256: preSha },
                { force, expectedSha256 },
              );
              if (!check.ok) {
                return { output: { ok: false, code: check.code, error: check.error }, isError: true };
              }
            }
            const original = preBuf.toString('utf8');
            const occurrences = original.split(oldString).length - 1;
            if (occurrences === 0) {
              return { output: { error: `oldString not found in ${filePath}` }, isError: true };
            }
            if (!replaceAll && occurrences > 1) {
              return {
                output: { error: `oldString matched ${occurrences} times in ${filePath}; provide more context or set replaceAll=true` },
                isError: true,
              };
            }
            const updated = replaceAll
              ? original.split(oldString).join(newString)
              : original.replace(oldString, () => newString);
            const nextBuf = Buffer.from(updated, 'utf8');
            const afterSha256 = sha256Buffer(nextBuf);
            if (opts?.requestId) {
              await capturePreWriteSnapshot(this.db, client, {
                agentId: convId,
                requestId: opts.requestId,
                filePath,
                afterSha256,
                preReadState: { existed: true, data: preBuf, sha256: preSha, eof: true },
              });
            }
            await client.writeFileChunk({
              path: filePath,
              offset: 0,
              data: nextBuf.toString('base64'),
              truncate: true,
              mkdirs: false,
              final: true,
            });
            this.hooks.fsGuard?.observe(convId, filePath, {
              sha256: afterSha256,
              size: nextBuf.byteLength,
            });
            return {
              output: {
                ok: true,
                path: filePath,
                replacements: replaceAll ? occurrences : 1,
                sha256: afterSha256,
              },
            };
          }

          if (toolName === 'box_apply_patch') {
            const rawEdits = Array.isArray(args.edits) ? (args.edits as Array<Record<string, unknown>>) : [];
            if (rawEdits.length === 0) {
              return { output: { ok: false, error: 'edits must be a non-empty array' }, isError: true };
            }
            // Phase 1: Validate all edits in memory before touching disk.
            const staged: Array<{
              path: string;
              existed: boolean;
              preBuf?: Buffer;
              preSha?: string;
              nextBuf: Buffer;
              afterSha: string;
              replacements: number;
            }> = [];
            for (let i = 0; i < rawEdits.length; i++) {
              const e = rawEdits[i]!;
              const filePath = String(e.path ?? '').trim();
              const oldString = typeof e.oldString === 'string' ? e.oldString : '';
              const newString = String(e.newString ?? '');
              const replaceAll = e.replaceAll === true;
              const createIfMissing = e.createIfMissing === true;
              const force = e.force === true;
              const expectedSha256 = typeof e.expectedSha256 === 'string' && e.expectedSha256.trim() ? e.expectedSha256.trim() : undefined;
              if (!filePath) {
                return { output: { ok: false, error: `edits[${i}].path is required` }, isError: true };
              }
              const preState = await readCurrentFileState(client, filePath, 4 * 1024 * 1024);
              if (preState.existed && preState.eof === false) {
                return { output: { ok: false, error: `File exceeds 4 MiB patch limit: ${filePath}` }, isError: true };
              }
              if (this.hooks.fsGuard) {
                const check = this.hooks.fsGuard.checkWriteAllowed(
                  convId,
                  filePath,
                  { existed: preState.existed, sha256: preState.sha256 },
                  { force, expectedSha256 },
                );
                if (!check.ok) {
                  return { output: { ok: false, code: check.code, error: check.error }, isError: true };
                }
              }
              if (!preState.existed) {
                if (!createIfMissing && oldString) {
                  return { output: { ok: false, error: `File does not exist for edits[${i}]: ${filePath}` }, isError: true };
                }
                const nextBuf = Buffer.from(newString, 'utf8');
                staged.push({
                  path: filePath,
                  existed: false,
                  nextBuf,
                  afterSha: sha256Buffer(nextBuf),
                  replacements: 1,
                });
                continue;
              }
              const preBuf = preState.data ?? Buffer.alloc(0);
              const original = preBuf.toString('utf8');
              if (!oldString) {
                const nextBuf = Buffer.from(newString, 'utf8');
                staged.push({
                  path: filePath,
                  existed: true,
                  preBuf,
                  preSha: preState.sha256,
                  nextBuf,
                  afterSha: sha256Buffer(nextBuf),
                  replacements: 1,
                });
                continue;
              }
              const occ = original.split(oldString).length - 1;
              if (occ === 0) {
                return { output: { ok: false, error: `oldString not found in ${filePath} (edits[${i}])` }, isError: true };
              }
              if (!replaceAll && occ > 1) {
                return { output: { ok: false, error: `oldString matched ${occ} times in ${filePath} (edits[${i}])` }, isError: true };
              }
              const updated = replaceAll
                ? original.split(oldString).join(newString)
                : original.replace(oldString, () => newString);
              const nextBuf = Buffer.from(updated, 'utf8');
              staged.push({
                path: filePath,
                existed: true,
                preBuf,
                preSha: preState.sha256,
                nextBuf,
                afterSha: sha256Buffer(nextBuf),
                replacements: replaceAll ? occ : 1,
              });
            }

            // Phase 2: Capture snapshots & commit sequentially, rolling back on mid-flight error.
            const committed: typeof staged = [];
            try {
              for (const item of staged) {
                if (opts?.requestId) {
                  await capturePreWriteSnapshot(this.db, client, {
                    agentId: convId,
                    requestId: opts.requestId,
                    filePath: item.path,
                    afterSha256: item.afterSha,
                    preReadState: {
                      existed: item.existed,
                      data: item.preBuf,
                      sha256: item.preSha,
                      eof: true,
                    },
                  });
                }
                await client.writeFileChunk({
                  path: item.path,
                  offset: 0,
                  data: item.nextBuf.toString('base64'),
                  truncate: true,
                  mkdirs: true,
                  final: true,
                });
                committed.push(item);
                this.hooks.fsGuard?.observe(convId, item.path, {
                  sha256: item.afterSha,
                  size: item.nextBuf.byteLength,
                });
              }
            } catch (writeErr) {
              // Roll back any already-committed writes from this patch atomically.
              for (const prev of committed.reverse()) {
                try {
                  if (prev.existed) {
                    await client.writeFileChunk({
                      path: prev.path,
                      offset: 0,
                      data: (prev.preBuf ?? Buffer.alloc(0)).toString('base64'),
                      truncate: true,
                      mkdirs: true,
                      final: true,
                    });
                  } else {
                    await client.removeFile(prev.path, false);
                  }
                } catch {
                  // best-effort rollback
                }
              }
              return {
                output: {
                  ok: false,
                  rolledBack: committed.map((c) => c.path),
                  error: writeErr instanceof Error ? writeErr.message : String(writeErr),
                },
                isError: true,
              };
            }
            return {
              output: {
                ok: true,
                filesChanged: staged.map((s) => ({
                  path: s.path,
                  replacements: s.replacements,
                  created: !s.existed,
                  sha256: s.afterSha,
                })),
              },
            };
          }

          if (toolName === 'box_glob') {
            const pattern = String(args.pattern ?? '').trim();
            const rawBasePath = String(args.path ?? '/workspace').trim() || '/workspace';
            if (pattern.split(/[\\/]+/).includes('..') || rawBasePath.split(/[\\/]+/).includes('..')) {
              return { output: { error: 'path traversal forbidden in box_glob' }, isError: true };
            }
            const basePath =
              client instanceof HostLocalBoxClient ? client.resolvePath(rawBasePath) : rawBasePath;
            const maxResults =
              typeof args.maxResults === 'number' ? Math.max(1, Math.min(500, Math.floor(args.maxResults))) : 100;
            if (!pattern) return { output: { error: 'pattern is required' }, isError: true };
            const py =
              'import sys, pathlib, json; r = pathlib.Path(sys.argv[1]).resolve(); pat = sys.argv[2]; lim = int(sys.argv[3]); ' +
              'out = [];\n' +
              'for p in sorted(r.glob(pat)):\n' +
              '    rp = p.resolve()\n' +
              '    if rp == r or str(rp).startswith(str(r) + "/"):\n' +
              '        out.append(str(p))\n' +
              '    if len(out) >= lim:\n' +
              '        break\n' +
              'print(json.dumps(out))';
            const res = await client.exec({
              cmd: ['python3', '-c', py, basePath, pattern, String(maxResults)],
              timeoutMs: 15_000,
            });
            if (res.exitCode !== 0) {
              return { output: { error: res.stderr || res.stdout || 'box_glob failed' }, isError: true };
            }
            let matches: string[] = [];
            try {
              matches = JSON.parse(res.stdout.trim()) as string[];
            } catch {
              matches = res.stdout.split('\n').filter(Boolean).slice(0, maxResults);
            }
            return { output: { ok: true, path: basePath, pattern, matches, truncated: matches.length >= maxResults } };
          }

          if (toolName === 'box_grep') {
            const pattern = String(args.pattern ?? '');
            const rawSearchPath = String(args.path ?? '/workspace').trim() || '/workspace';
            const searchPath =
              client instanceof HostLocalBoxClient ? client.resolvePath(rawSearchPath) : rawSearchPath;
            const glob = typeof args.glob === 'string' && args.glob.trim() ? args.glob.trim() : '';
            const caseInsensitive = args.caseInsensitive === true;
            const maxResults =
              typeof args.maxResults === 'number' ? Math.max(1, Math.min(300, Math.floor(args.maxResults))) : 100;
            if (!pattern) return { output: { error: 'pattern is required' }, isError: true };
            const cmd = ['grep', '-rnE'];
            if (caseInsensitive) cmd.push('-i');
            if (glob) cmd.push(`--include=${glob}`);
            cmd.push('--', pattern, searchPath);
            const res = await client.exec({ cmd, timeoutMs: 15_000 });
            if (res.exitCode !== 0 && res.exitCode !== 1) {
              return { output: { error: res.stderr || res.stdout || 'box_grep failed' }, isError: true };
            }
            const lines = res.stdout ? res.stdout.split('\n').filter(Boolean) : [];
            return {
              output: {
                ok: true,
                pattern,
                path: searchPath,
                matches: lines.slice(0, maxResults),
                truncated: lines.length > maxResults,
              },
            };
          }

          if (toolName === 'box_list_files') {
            const dirPath = String(args.path ?? '/workspace');
            const hidden = Boolean(args.hidden);
            return { output: await client.listFiles(dirPath, hidden) };
          }

          if (toolName === 'box_mkdir') {
            const dirPath = String(args.path ?? '');
            return { output: await client.mkdir(dirPath) };
          }

          if (toolName === 'box_screenshot') {
            const format = args.format === 'png' ? 'png' : 'jpeg';
            const quality =
              typeof args.quality === 'number' && Number.isFinite(args.quality)
                ? Math.min(100, Math.max(10, Math.round(args.quality)))
                : 80;
            const scale = typeof args.scale === 'number' && args.scale > 0 && args.scale <= 1 ? args.scale : 1;
            const shareToChat = args.shareToChat === true;
            const shot = await client.screenshot(format, quality, scale);
            const att = await this.saveImageAttachment(
              convId,
              userId,
              `box-screenshot.${format === 'jpeg' ? 'jpg' : 'png'}`,
              shot.bytes,
              shot.contentType,
              shot.width,
              shot.height,
              shareToChat ? 'Cloud computer screenshot' : undefined,
            );
            const hasLogical =
              typeof shot.logicalWidth === 'number' &&
              typeof shot.logicalHeight === 'number' &&
              shot.logicalWidth > 0 &&
              shot.logicalHeight > 0;
            const observationNote =
              hasLogical && (shot.logicalWidth !== shot.width || shot.logicalHeight !== shot.height)
                ? `Desktop screenshot (${shot.width}x${shot.height}px, logical coordinate space ${shot.logicalWidth}x${shot.logicalHeight}) — inspect directly with vision.`
                : `Desktop screenshot (${shot.width}x${shot.height}px) — inspect directly with vision; coordinates map to this image.`;
            return {
              output: {
                path: att.path,
                fileName: att.fileName,
                mimeType: att.mimeType,
                width: shot.width,
                height: shot.height,
                ...(hasLogical ? { logicalWidth: shot.logicalWidth, logicalHeight: shot.logicalHeight } : {}),
                ...(typeof shot.scaleFactor === 'number' ? { scaleFactor: shot.scaleFactor } : {}),
                sizeBytes: shot.bytes.length,
                attachedToVision: true,
                sharedToChat: shareToChat,
              },
              visionAttachments: [
                {
                  path: att.path,
                  mimeType: att.mimeType,
                  width: shot.width,
                  height: shot.height,
                  sizeBytes: shot.bytes.length,
                  observationNote,
                },
              ],
              ...(shareToChat ? { imageAttachment: att } : {}),
            };
          }

          if (toolName === 'box_gui_action') {
            return await this.executeBoxGuiAction(client, args, convId, userId);
          }

          // box_request_takeover
          const status = await this.boxManager.ensureBox(convId);
          if (status.mode === 'host' && !status.vncAvailable) {
            return {
              output: {
                ok: false,
                mode: 'host',
                vncAvailable: false,
                error:
                  'Host Box mode is active without a VNC stream; configure ROKBOT_HOST_BOX_VNC_URL for interactive desktop takeover.',
              },
              isError: true,
            };
          }
          const reason = String(args.reason ?? 'User takeover requested');
          const boxId = `box-${convId}`;
          this.boxManager.setHandoff(convId, {
            boxId,
            reason,
            vncUrl: status.vncUrl,
            requestedAtMs: Date.now(),
            active: true,
          });
          return {
            output: { ok: true, boxId, state: status.state, vncUrl: status.vncUrl, reason },
            handoffCard: { boxId, vncUrl: status.vncUrl, reason },
          };
        });
        if (outcome.missing) {
          return { output: { error: BOX_UNCONFIGURED_MSG }, isError: true };
        }
        return outcome.value;
      } catch (err) {
        return { output: { error: err instanceof Error ? err.message : String(err) }, isError: true };
      }
    }

    if (this.isCuaToolName(toolName)) {
      if (!this.cuaRelay) {
        return { output: { error: 'Computer control relay not configured' }, isError: true };
      }
      const rawAction = this.normalizeCuaAction(toolName);
      const computerId = typeof args.computerId === 'string' && args.computerId.trim() ? args.computerId.trim() : 'local';
      const timeoutMs = typeof args.timeoutMs === 'number' ? args.timeoutMs : 15_000;
      const userRole = this.db.getUserById(userId)?.role ?? 'member';
      const callerMeta = {
        userId,
        role: userRole,
        hostApproved: opts?.hostApproved === true,
        agentId,
        conversationAgentId: convId,
      };

      // Resolve target capability to translate native v2 tools cleanly for legacy desktops.
      const resolvedTarget =
        computerId === HOST_LOCAL_COMPUTER_ID
          ? this.cuaRelay.getHostComputer()
          : this.cuaRelay.resolveTargetComputer(computerId, userId, userRole);
      const supportsV2 =
        !resolvedTarget ||
        resolvedTarget.id === HOST_LOCAL_COMPUTER_ID ||
        resolvedTarget.capabilities.includes('cua-v2');
      const primaryDisplay =
        resolvedTarget?.displays?.find((d) => d.isPrimary) ?? resolvedTarget?.displays?.[0];

      let action = rawAction;
      let dispatchArgs: Record<string, unknown> = args;
      let extraUiTree: unknown;

      if (rawAction === 'computer_window') {
        const op = String(args.operation ?? 'list').trim().toLowerCase();
        action = mapComputerWindowOperation(op);
        dispatchArgs = { ...args };
      } else if (rawAction === 'computer_driver') {
        action = 'cua_driver_call';
        dispatchArgs = {
          tool: args.tool,
          args:
            args.args && typeof args.args === 'object' && !Array.isArray(args.args)
              ? args.args
              : {},
          ...(typeof args.stepSummary === 'string' && args.stepSummary.trim()
            ? { stepSummary: args.stepSummary.trim() }
            : {}),
          ...(args.safetyDecision ? { safetyDecision: args.safetyDecision } : {}),
          ...(typeof args.timeoutMs === 'number' ? { timeoutMs: args.timeoutMs } : {}),
        };
      } else if (rawAction === 'computer_displays') {
        action = 'cua_displays';
      } else if (rawAction === 'computer_permissions') {
        action = 'cua_permissions';
      } else if (rawAction === 'computer_observe') {
        if (supportsV2) {
          action = 'cua_observe';
        } else {
          action = 'cua_screenshot';
          if (args.includeUiTree === true) {
            const treeRes = await this.cuaRelay.dispatchCommand(
              computerId,
              'cua_ui_tree',
              { maxDepth: args.maxDepth ?? 4, maxNodes: args.maxNodes ?? 120 },
              timeoutMs,
              callerMeta,
            );
            extraUiTree = treeRes;
          }
        }
      } else if (rawAction === 'computer_zoom') {
        action = supportsV2 ? 'cua_zoom' : 'cua_screenshot';
      } else if (rawAction === 'computer_act') {
        if (supportsV2) {
          action = 'cua_act';
        } else {
          const rawList = Array.isArray(args.actions)
            ? (args.actions as Record<string, unknown>[])
            : args.action
              ? [args]
              : [];
          if (rawList.length === 1) {
            const translated = translateNativeStepToLegacyCua(
              { ...rawList[0]!, coordinateSpace: rawList[0]!.coordinateSpace ?? args.coordinateSpace },
              primaryDisplay,
            );
            action = translated.tool;
            dispatchArgs = { ...translated.args, computerId };
          } else {
            action = 'cua_batch';
            dispatchArgs = {
              steps: rawList.map((st) =>
                translateNativeStepToLegacyCua(
                  { ...st, coordinateSpace: st.coordinateSpace ?? args.coordinateSpace },
                  primaryDisplay,
                ),
              ),
              displayId: args.displayId,
              format: args.format,
              quality: args.quality,
              stepSummary: args.stepSummary,
            };
          }
        }
      } else if (!supportsV2 && args.coordinateSpace === 'normalized' && primaryDisplay && typeof args.x === 'number' && typeof args.y === 'number') {
        const pt = resolveNormalizedCoordinates(args.x, args.y, 'normalized', primaryDisplay);
        dispatchArgs = { ...args, x: pt.x, y: pt.y, coordinateSpace: 'logical' };
      }

      const result = await this.cuaRelay.dispatchCommand(computerId, action, dispatchArgs, timeoutMs, callerMeta);

      if (result.screenshotBase64) {
        const buf = Buffer.from(result.screenshotBase64, 'base64');
        const mime = result.mimeType ?? 'image/png';
        const ext = mime.includes('jpeg') ? 'jpg' : 'png';
        const shotWidth = result.width ?? 1280;
        const shotHeight = result.height ?? 800;
        const att = await this.saveImageAttachment(
          convId,
          userId,
          `${action === 'cua_zoom' ? 'computer-zoom' : 'computer-screenshot'}.${ext}`,
          buf,
          mime,
          shotWidth,
          shotHeight,
          `Computer control ${action} capture`,
        );
        const { screenshotBase64: _omit, dataUrl: _omitDataUrl, ...rest } = result as Record<string, unknown>;
        const isExplicitShot =
          action === 'screenshot' ||
          action === 'cua_screenshot' ||
          action === 'cua_observe' ||
          rawAction === 'computer_observe';
        const shareToChat = isExplicitShot ? args.shareToChat !== false : args.shareToChat === true;
        const logicalW = typeof (rest as Record<string, unknown>).logicalWidth === 'number'
          ? ((rest as Record<string, unknown>).logicalWidth as number)
          : undefined;
        const logicalH = typeof (rest as Record<string, unknown>).logicalHeight === 'number'
          ? ((rest as Record<string, unknown>).logicalHeight as number)
          : undefined;
        const cropBounds = (rest as Record<string, unknown>).cropBounds as
          | { x: number; y: number; width: number; height: number }
          | undefined;
        const observationNote =
          action === 'cua_zoom' && cropBounds
            ? `Zoomed region (${cropBounds.x},${cropBounds.y} ${cropBounds.width}x${cropBounds.height}) upscaled to ${shotWidth}x${shotHeight}px. IMPORTANT: click coordinates still use FULL-SCREEN coordinates (${logicalW ?? shotWidth}x${logicalH ?? shotHeight} logical or 0–999 normalized).`
            : logicalW && logicalH && (logicalW !== shotWidth || logicalH !== shotHeight)
              ? `Computer ${action} screenshot (${shotWidth}x${shotHeight}px, logical space ${logicalW}x${logicalH} or normalized 0–999) — inspect directly with vision.`
              : `Computer ${action} screenshot (${shotWidth}x${shotHeight}px, logical or normalized 0–999 coordinates) — inspect directly with vision.`;
        return {
          output: {
            ...rest,
            ...(extraUiTree !== undefined ? { uiTree: extraUiTree } : {}),
            attachmentPath: att.path,
            attachedToVision: true,
            sharedToChat: shareToChat,
          },
          isError: !result.ok || (result as Record<string, unknown>).isError === true,
          visionAttachments: [
            {
              path: att.path,
              mimeType: att.mimeType,
              width: shotWidth,
              height: shotHeight,
              sizeBytes: att.sizeBytes,
              observationNote,
            },
          ],
          ...(shareToChat ? { imageAttachment: att } : {}),
        };
      }

      const { dataUrl: _dropDataUrl, ...cleanResult } = result as Record<string, unknown>;
      return {
        output: extraUiTree !== undefined ? { ...cleanResult, uiTree: extraUiTree } : cleanResult,
        isError: !result.ok || cleanResult.isError === true,
      };
    }

    if (toolName === 'render_pdf') {
      try {
        let md = typeof args.markdown === 'string' ? args.markdown : undefined;
        let docJson =
          args.documentJson && typeof args.documentJson === 'object'
            ? (args.documentJson as Record<string, unknown>)
            : typeof args.documentJson === 'string' && args.documentJson.trim()
              ? args.documentJson
              : undefined;
        if (!md && !docJson && typeof args.canvasId === 'string' && args.canvasId.trim()) {
          const cRow = this.db.db
            .prepare('SELECT title, html, source_tsx FROM canvases WHERE id = ? AND agent_id = ?')
            .get(args.canvasId.trim(), convId) as { title?: string; html?: string; source_tsx?: string } | undefined;
          if (!cRow) {
            return { output: { ok: false, error: `Canvas not found: ${args.canvasId}` }, isError: true };
          }
          const bodyText = cRow.html
            ? cRow.html
                .replace(/<style[\s\S]*?<\/style>/gi, ' ')
                .replace(/<script[\s\S]*?<\/script>/gi, ' ')
                .replace(/<[^>]+>/g, ' ')
                .replace(/\s+/g, ' ')
                .trim()
            : String(cRow.source_tsx ?? '');
          md = `# ${cRow.title ?? 'Document'}\n\n${bodyText}`;
        }
        const title = typeof args.title === 'string' && args.title.trim() ? args.title.trim() : undefined;
        const preset =
          args.preset === 'academic' || args.preset === 'clean' || args.preset === 'report'
            ? (args.preset as VmprintPreset)
            : 'report';
        const pageSize =
          args.pageSize === 'LETTER' || args.pageSize === 'A5' || args.pageSize === 'A4'
            ? (args.pageSize as VmprintPageSize)
            : 'A4';
        const margins =
          args.margins && typeof args.margins === 'object' && !Array.isArray(args.margins)
            ? (args.margins as VmprintMargins)
            : undefined;
        const rawName =
          typeof args.fileName === 'string' && args.fileName.trim()
            ? path.basename(args.fileName.trim()).replace(/[^A-Za-z0-9._\-\u4e00-\u9fff]+/g, '_').slice(0, 80)
            : `${(title || 'document').replace(/[^A-Za-z0-9._\-\u4e00-\u9fff]+/g, '_').slice(0, 60)}.pdf`;
        const safeBase = rawName || 'document.pdf';
        const safeName = safeBase.toLowerCase().endsWith('.pdf') ? safeBase : `${safeBase}.pdf`;
        const attDir = path.join(this.db.agentsDir, convId, 'attachments');
        const absPath = path.join(attDir, `${Date.now()}-${uuid().slice(0, 8)}-${safeName}`);

        const compiled = await compileVmprintPdf({
          markdown: md,
          documentJson: docJson,
          title,
          preset,
          pageSize,
          margins,
          outputPath: absPath,
        });

        this.db.db
          .prepare(
            `INSERT INTO attachments (id, agent_id, user_id, file_name, file_path, mime_type, size_bytes, sha256, created_at_ms)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(uuid(), convId, userId, safeName, absPath, 'application/pdf', compiled.byteLength, sha256Hex(compiled.buffer), Date.now());

        const sendToChat = args.sendToChat !== false;
        const caption = typeof args.caption === 'string' && args.caption.trim() ? args.caption.trim() : undefined;
        return {
          output: {
            ok: true,
            engine: compiled.engine,
            path: absPath,
            fileName: safeName,
            mimeType: 'application/pdf',
            pageCount: compiled.pageCount,
            sizeBytes: compiled.byteLength,
            usedCjkFont: compiled.usedCjkFont,
            sentToChat: sendToChat,
          },
          ...(sendToChat
            ? {
                fileAttachment: {
                  path: absPath,
                  fileName: safeName,
                  mimeType: 'application/pdf',
                  sizeBytes: compiled.byteLength,
                  ...(caption ? { caption } : {}),
                },
              }
            : {}),
        };
      } catch (err) {
        return {
          output: { ok: false, error: err instanceof Error ? err.message : String(err) },
          isError: true,
        };
      }
    }

    if (
      toolName === 'oasis_browse' ||
      toolName === 'oasis_act' ||
      toolName === 'oasis_print_pdf' ||
      toolName === 'oasis_render_png'
    ) {
      try {
        const nextArgs: Record<string, unknown> = { ...args };
        if (typeof nextArgs.canvasId === 'string' && nextArgs.canvasId.trim() && !nextArgs.html && !nextArgs.url) {
          const cRow = this.db.db
            .prepare('SELECT title, html, source_tsx FROM canvases WHERE id = ? AND agent_id = ?')
            .get(nextArgs.canvasId.trim(), convId) as { title?: string; html?: string; source_tsx?: string } | undefined;
          if (!cRow) {
            return { output: { ok: false, error: `Canvas not found: ${nextArgs.canvasId}` }, isError: true };
          }
          nextArgs.html = cRow.html || '';
          if (!nextArgs.title && cRow.title) nextArgs.title = cRow.title;
        }
        const fetchImpl = this.hooks.fetchImpl;
        const oasisCfg = fetchImpl ? { fetchImpl: fetchImpl as unknown as typeof fetch } : undefined;
        if (toolName === 'oasis_browse') {
          return await runOasisAction(convId, 'open', nextArgs, oasisCfg);
        }
        if (toolName === 'oasis_act') {
          const act = String(nextArgs.action ?? '').toLowerCase();
          if (act === 'close') return await runOasisAction(convId, 'close', nextArgs, oasisCfg);
          if (act === 'find' || act === 'diff') return await runOasisAction(convId, 'observe', nextArgs, oasisCfg);
          return await runOasisAction(convId, 'act', nextArgs, oasisCfg);
        }
        if (toolName === 'oasis_print_pdf') {
          const res = await runOasisAction(convId, 'print', nextArgs, oasisCfg);
          if (res.isError || typeof res.output.pdfBase64 !== 'string') return res;
          const pdfBuf = Buffer.from(res.output.pdfBase64, 'base64');
          const rawName =
            typeof args.fileName === 'string' && args.fileName.trim()
              ? path.basename(args.fileName.trim()).replace(/[^A-Za-z0-9._\-\u4e00-\u9fff]+/g, '_').slice(0, 80)
              : `${String(res.output.title || args.title || 'oasis-page').replace(/[^A-Za-z0-9._\-\u4e00-\u9fff]+/g, '_').slice(0, 60)}.pdf`;
          const safeBase = rawName || 'oasis-page.pdf';
          const safeName = safeBase.toLowerCase().endsWith('.pdf') ? safeBase : `${safeBase}.pdf`;
          const attDir = path.join(this.db.agentsDir, convId, 'attachments');
          fs.mkdirSync(attDir, { recursive: true });
          const absPath = path.join(attDir, `${Date.now()}-${uuid().slice(0, 8)}-${safeName}`);
          fs.writeFileSync(absPath, pdfBuf);
          this.db.db
            .prepare(
              `INSERT INTO attachments (id, agent_id, user_id, file_name, file_path, mime_type, size_bytes, sha256, created_at_ms)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(uuid(), convId, userId, safeName, absPath, 'application/pdf', pdfBuf.length, sha256Hex(pdfBuf), Date.now());
          const sendToChat = args.sendToChat !== false;
          const caption = typeof args.caption === 'string' && args.caption.trim() ? args.caption.trim() : undefined;
          return {
            output: { ok: true, engine: 'oasis', path: absPath, fileName: safeName, sizeBytes: pdfBuf.length, url: res.output.url, sentToChat: sendToChat },
            ...(sendToChat ? { fileAttachment: { path: absPath, fileName: safeName, mimeType: 'application/pdf', sizeBytes: pdfBuf.length, ...(caption ? { caption } : {}) } } : {}),
          };
        }
        // oasis_render_png
        const res = await runOasisAction(convId, 'screenshot', nextArgs, oasisCfg);
        if (res.isError || typeof res.output.pngBase64 !== 'string') return res;
        const pngBuf = Buffer.from(res.output.pngBase64, 'base64');
        const rawName =
          typeof args.fileName === 'string' && args.fileName.trim()
            ? path.basename(args.fileName.trim()).replace(/[^A-Za-z0-9._\-\u4e00-\u9fff]+/g, '_').slice(0, 80)
            : `oasis-render-${Date.now()}.png`;
        const safeBase = rawName || `oasis-render-${Date.now()}.png`;
        const safeName = safeBase.toLowerCase().endsWith('.png') ? safeBase : `${safeBase}.png`;
        const dims = readImageDimensions(pngBuf);
        const caption = typeof args.caption === 'string' && args.caption.trim() ? args.caption.trim() : undefined;
        const att = await this.saveImageAttachment(convId, userId, safeName, pngBuf, 'image/png', dims?.width ?? 0, dims?.height ?? 0, caption);
        const sendToChat = args.sendToChat !== false;
        return {
          output: {
            ok: true,
            engine: 'oasis',
            path: att.path,
            fileName: att.fileName,
            width: att.width,
            height: att.height,
            sizeBytes: att.sizeBytes,
            attachedToVision: true,
            sentToChat: sendToChat,
          },
          visionAttachments: [
            {
              path: att.path,
              mimeType: att.mimeType,
              width: att.width,
              height: att.height,
              sizeBytes: att.sizeBytes,
              observationNote: `Oasis rendered PNG (${att.width}x${att.height}px)`,
            },
          ],
          ...(sendToChat ? { imageAttachment: att } : {}),
        };
      } catch (err) {
        return { output: { ok: false, error: err instanceof Error ? err.message : String(err) }, isError: true };
      }
    }

    if (
      toolName === 'box_browser_navigate' ||
      toolName === 'box_browser_snapshot' ||
      toolName === 'box_browser_act' ||
      toolName === 'box_browser_eval' ||
      toolName === 'box_browser_tabs' ||
      toolName === 'box_browser_console'
    ) {
      const resolvedBrowserBox = this.boxManager.resolveBoxForAgent(convId, userId);
      if (resolvedBrowserBox.kind === 'host') {
        return {
          output: {
            error:
              'E_NO_BOX_BROWSER: box_browser_* requires a container Box with built-in Chromium CDP (unavailable in boxMode=host). Use WebSearch, WebFetch, Oasis, or paired Desktop CUA instead.',
            code: 'E_NO_BOX_BROWSER',
          },
          isError: true,
        };
      }
      if (toolName === 'box_browser_navigate' && String(args.action ?? 'goto').toLowerCase() === 'goto') {
        try {
          validateBrowserUrl(String(args.url ?? ''));
        } catch (err) {
          return { output: { ok: false, error: err instanceof Error ? err.message : String(err) }, isError: true };
        }
      }
      if (toolName === 'box_browser_tabs' && String(args.action ?? 'list').toLowerCase() === 'new' && typeof args.url === 'string' && args.url.trim()) {
        try {
          validateBrowserUrl(args.url);
        } catch (err) {
          return { output: { ok: false, error: err instanceof Error ? err.message : String(err) }, isError: true };
        }
      }
      if (toolName === 'box_browser_act' && String(args.action ?? '').toLowerCase() === 'upload') {
        try {
          validateUploadPaths(args.files);
        } catch (err) {
          return { output: { ok: false, error: err instanceof Error ? err.message : String(err) }, isError: true };
        }
      }
      const op = toolName.replace('box_browser_', '') as 'navigate' | 'snapshot' | 'act' | 'eval' | 'tabs' | 'console';
      try {
        const outcome = await this.withBoxClientRetry(convId, userId, (boxClient) =>
          runBoxBrowserAction(boxClient, op, args, { ownerUserId: userId }),
        );
        if (outcome.missing) return { output: { error: BOX_UNCONFIGURED_MSG }, isError: true };
        return outcome.value;
      } catch (err) {
        return {
          output: { ok: false, error: err instanceof Error ? err.message : String(err) },
          isError: true,
        };
      }
    }

    if (toolName === 'request_connector_auth') {
      const rawQuery = String(args.connectorId ?? args.app ?? args.name ?? '').trim();
      if (!rawQuery) {
        return { output: { error: 'connectorId is required' }, isError: true };
      }
      const qLower = rawQuery.toLowerCase();
      const catalog = this.connectors?.listCatalog() ?? [];
      const catEntry =
        this.connectors?.findCatalogEntry(rawQuery) ??
        catalog.find(
          (c) =>
            c.id.toLowerCase() === qLower ||
            c.name.toLowerCase() === qLower ||
            c.name.toLowerCase().includes(qLower) ||
            c.id.toLowerCase().includes(qLower),
        );
      if (!catEntry) {
        return {
          output: { error: `Unknown connector: ${rawQuery}. Open rokbot://app/v1/connectors?tab=catalog to browse available apps.` },
          isError: true,
        };
      }
      const callerRole: 'admin' | 'member' = this.db.getUserById(userId)?.role === 'admin' ? 'admin' : 'member';
      const installed = this.connectors?.getConnectorForUser(catEntry.id, userId, callerRole) ?? null;
      const alreadyConnected = Boolean(installed && installed.accounts.some((a) => a.status === 'active'));
      if (alreadyConnected) {
        return {
          output: {
            ok: true,
            alreadyConnected: true,
            connectorId: catEntry.id,
            name: catEntry.name,
            message: `${catEntry.name} is already connected.`,
          },
        };
      }
      const reason =
        typeof args.reason === 'string' && args.reason.trim()
          ? args.reason.trim()
          : `Authorize ${catEntry.name} so the bot can access it on your behalf.`;
      return {
        output: {
          ok: true,
          status: 'auth_requested',
          connectorId: catEntry.id,
          name: catEntry.name,
          reason,
        },
        renderedCard: {
          cardType: 'connector-auth',
          title: catEntry.name,
          subtitle: reason,
          data: {
            connectorId: catEntry.id,
            name: catEntry.name,
            description: catEntry.description,
            connectionMode: catEntry.connectionMode ?? (catEntry.mcpEndpointUrl ? 'remote-mcp-oauth' : 'oauth'),
            composioToolkit: catEntry.composioToolkit,
            status: 'auth-required',
            reason,
          },
        },
      };
    }

    if (this.connectors) {
      const callerRole: 'admin' | 'member' = this.db.getUserById(userId)?.role === 'admin' ? 'admin' : 'member';
      const owner = this.connectors.findToolOwner(toolName, { userId, role: callerRole });
      if (owner) {
        const execOut = await this.connectors.executeTool(
          owner.connector.id,
          owner.tool.name,
          args,
          { userId, role: callerRole },
          opts?.signal,
        );
        if (execOut.authRequired) {
          return {
            output: execOut.output,
            isError: true,
            renderedCard: {
              cardType: 'connector-auth',
              title: execOut.authRequired.connectorName,
              subtitle: execOut.authRequired.reason,
              data: {
                connectorId: execOut.authRequired.connectorId,
                name: execOut.authRequired.connectorName,
                status: 'auth-required',
                reason: execOut.authRequired.reason,
              },
            },
          };
        }
        return execOut;
      }
    }

    const pluginEngine = getPluginEngine(this.db);
    if (pluginEngine.findEnabledTool(toolName)) {
      return await pluginEngine.executeTool(agentId, userId, toolName, args, {
        conversationAgentId: convId,
        signal: opts?.signal,
        timeoutMs: opts?.timeoutMs,
        readBoxFile: async (boxPath: string, maxBytes: number) => {
          const resolvedBox = this.boxManager.resolveBoxForAgent(convId, userId);
          if (resolvedBox.kind === 'none') {
            return { ok: false, error: BOX_DISABLED_MSG };
          }
          if (resolvedBox.kind === 'unavailable') {
            return {
              ok: false,
              error: resolvedBox.reason ?? 'Bound box is unavailable',
              code: resolvedBox.errorCode,
            };
          }
          try {
            const readRes = await this.withBoxClientRetry(convId, userId, async (client) => {
              const chunks: Buffer[] = [];
              let offset = 0;
              let totalRead = 0;
              const maxPages = Math.ceil((maxBytes + 1) / 1048576) + 2;
              for (let page = 0; page < maxPages; page++) {
                const res = await client.readFileChunk(boxPath, offset, 1048576);
                const chunk = Buffer.from(res.data ?? '', 'base64');
                if (chunk.length > 0) {
                  totalRead += chunk.length;
                  if (totalRead > maxBytes) {
                    return { tooLarge: true as const, totalRead };
                  }
                  chunks.push(chunk);
                  offset += chunk.length;
                }
                if (res.eof || chunk.length === 0 || (res.size > 0 && offset >= res.size)) {
                  break;
                }
              }
              return { tooLarge: false as const, buf: Buffer.concat(chunks) };
            });
            if (readRes.missing) {
              return { ok: false, error: BOX_UNCONFIGURED_MSG };
            }
            if (readRes.value.tooLarge) {
              return {
                ok: false,
                error: `file exceeds ${Math.round(maxBytes / (1024 * 1024))} MiB limit (${(readRes.value.totalRead / (1024 * 1024)).toFixed(2)} MiB)`,
              };
            }
            return {
              ok: true,
              bytes: readRes.value.buf,
              fileName: path.posix.basename(boxPath.replace(/\\/g, '/')) || 'image',
            };
          } catch (err) {
            return {
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            };
          }
        },
      });
    }

    return { output: { error: `Unknown tool: ${toolName}` }, isError: true };
  }
}
