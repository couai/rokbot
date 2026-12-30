import type { CuaCoordinateSpace, CuaDisplayInfo } from '@rokbot/protocol';
import { isTryCuaToolReadOnly } from '../box/trycua-driver-client.js';
import { CUA_DRIVER_TOOLS } from '../connectors/catalog.js';
import type { ToolSpec } from './providers/types.js';

export const COMPUTER_DRIVER_TOOL_NAME = 'computer_driver' as const;

export const NATIVE_COMPUTER_TOOL_NAMES = [
  'computer_observe',
  'computer_zoom',
  'computer_act',
  'computer_window',
  'computer_displays',
  'computer_permissions',
] as const;

export type NativeComputerToolName = (typeof NATIVE_COMPUTER_TOOL_NAMES)[number];

const NATIVE_COMPUTER_TOOL_SET = new Set<string>(NATIVE_COMPUTER_TOOL_NAMES);
const LEGACY_CUA_TOOL_SET = new Set<string>(CUA_DRIVER_TOOLS.map((t) => t.name));

const COMPUTER_ID_PROP = {
  type: 'string',
  description:
    'Optional target computer ID (e.g., paired desktop ID or "host-local" in Host mode). Defaults to the sole online computer when omitted.',
};

const COORDINATE_SPACE_PROP = {
  type: 'string',
  enum: ['logical', 'normalized'],
  description:
    'Coordinate space for x/y/width/height: "logical" uses display logical coordinates (default); "normalized" uses a 0–999 grid mapped onto the target display.',
};

const SAFETY_DECISION_PROP = {
  type: 'string',
  enum: ['allow', 'require_confirmation'],
  description:
    'Set to "require_confirmation" for sensitive or irreversible actions (payments, deletes, account changes) to force explicit user confirmation.',
};

export const NATIVE_COMPUTER_STEP_ACTIONS = [
  'click',
  'double_click',
  'right_click',
  'move',
  'drag',
  'scroll',
  'type',
  'hotkey',
  'wait',
  'focus_window',
  'launch_app',
  'ax_press',
] as const;

export const NATIVE_COMPUTER_TOOLS: ToolSpec[] = [
  {
    name: 'computer_observe',
    readOnlyHint: true,
    description:
      'Observe the target desktop screen directly with vision. Captures a screenshot (automatically attached to vision), active window metadata, display topology, and optionally the accessibility/UI element tree (AX/UIA) for exact button/input grounding.',
    parameters: {
      type: 'object',
      properties: {
        computerId: COMPUTER_ID_PROP,
        displayId: { type: 'string', description: 'Optional display ID.' },
        includeUiTree: {
          type: 'boolean',
          description: 'Include structured accessibility/UI element tree alongside the screenshot.',
        },
        maxDepth: { type: 'number', description: 'Max UI tree traversal depth (1–8, default 4).' },
        maxNodes: { type: 'number', description: 'Max UI tree nodes (10–500, default 120).' },
        format: { type: 'string', enum: ['png', 'jpeg'], description: 'Screenshot format (default "jpeg" for speed).' },
        quality: { type: 'number', description: 'JPEG quality (10–100, default 80).' },
        shareToChat: {
          type: 'boolean',
          description: 'Whether to also post the screenshot into the user chat transcript (default true).',
        },
        timeoutMs: { type: 'number' },
      },
    },
  },
  {
    name: 'computer_zoom',
    readOnlyHint: true,
    description:
      'Crop and upscale a rectangular region of the target screen for inspecting small buttons, icons, or dense tables. IMPORTANT: coordinates for subsequent clicks still use full-screen coordinates (logical or normalized 0–999), NOT zoomed-image pixels.',
    parameters: {
      type: 'object',
      properties: {
        computerId: COMPUTER_ID_PROP,
        displayId: { type: 'string' },
        x: { type: 'number', description: 'Left coordinate of the crop region.' },
        y: { type: 'number', description: 'Top coordinate of the crop region.' },
        width: { type: 'number', description: 'Width of the crop region.' },
        height: { type: 'number', description: 'Height of the crop region.' },
        coordinateSpace: COORDINATE_SPACE_PROP,
        targetWidth: {
          type: 'number',
          description: 'Upscaled width in pixels (default 1024, max 2560).',
        },
        format: { type: 'string', enum: ['png', 'jpeg'], description: 'Output format (default "jpeg").' },
        quality: { type: 'number' },
        shareToChat: { type: 'boolean', description: 'Share zoom image in chat (default false).' },
        timeoutMs: { type: 'number' },
      },
      required: ['x', 'y', 'width', 'height'],
    },
  },
  {
    name: 'computer_act',
    readOnlyHint: false,
    description:
      'Execute a single desktop action or a batch of sequential actions (actions[]) in one round-trip, wait briefly for UI settle, then automatically return a fresh screenshot for vision verification. Supports logical or normalized 0–999 coordinates, intent descriptions, expectChange early-stop, safetyDecision confirmation, and background ax_press. For scroll, negative deltaY scrolls DOWN and positive deltaY scrolls UP (or pass direction: "down"|"up"|"left"|"right" with amount).',
    parameters: {
      type: 'object',
      properties: {
        computerId: COMPUTER_ID_PROP,
        displayId: { type: 'string' },
        actions: {
          type: 'array',
          description: 'Ordered list of 1–20 actions to run sequentially before capturing a final screenshot.',
          items: {
            type: 'object',
            properties: {
              action: { type: 'string', enum: [...NATIVE_COMPUTER_STEP_ACTIONS] },
              x: { type: 'number' },
              y: { type: 'number' },
              fromX: { type: 'number' },
              fromY: { type: 'number' },
              toX: { type: 'number' },
              toY: { type: 'number' },
              button: { type: 'string', enum: ['left', 'right', 'middle'] },
              clickCount: { type: 'number' },
              deltaX: { type: 'number', description: 'Horizontal scroll delta (negative scrolls right, positive scrolls left).' },
              deltaY: { type: 'number', description: 'Vertical scroll delta (negative scrolls DOWN, positive scrolls UP).' },
              direction: { type: 'string', enum: ['up', 'down', 'left', 'right'], description: 'Optional scroll direction shorthand.' },
              amount: { type: 'number', description: 'Scroll wheel steps when direction is set (default 3).' },
              text: { type: 'string' },
              keys: { type: 'array', items: { type: 'string' } },
              key: { type: 'string' },
              modifiers: { type: 'array', items: { type: 'string' } },
              durationMs: { type: 'number' },
              windowId: { type: 'string' },
              appName: { type: 'string' },
              title: { type: 'string' },
              role: { type: 'string' },
              pid: { type: 'number' },
              fallbackToClick: { type: 'boolean' },
              coordinateSpace: COORDINATE_SPACE_PROP,
              intent: { type: 'string', description: 'Short human-readable explanation of this step.' },
              expectChange: {
                type: 'boolean',
                description: 'Stop the batch early if this step produces no visible screen change.',
              },
              delayMs: { type: 'number' },
              safetyDecision: SAFETY_DECISION_PROP,
            },
            required: ['action'],
          },
        },
        // Single-action shorthand fields:
        action: { type: 'string', enum: [...NATIVE_COMPUTER_STEP_ACTIONS] },
        x: { type: 'number' },
        y: { type: 'number' },
        fromX: { type: 'number' },
        fromY: { type: 'number' },
        toX: { type: 'number' },
        toY: { type: 'number' },
        button: { type: 'string', enum: ['left', 'right', 'middle'] },
        clickCount: { type: 'number' },
        deltaX: { type: 'number', description: 'Horizontal scroll delta (negative scrolls right, positive scrolls left).' },
        deltaY: { type: 'number', description: 'Vertical scroll delta (negative scrolls DOWN, positive scrolls UP).' },
        direction: { type: 'string', enum: ['up', 'down', 'left', 'right'], description: 'Optional scroll direction shorthand.' },
        amount: { type: 'number', description: 'Scroll wheel steps when direction is set (default 3).' },
        text: { type: 'string' },
        keys: { type: 'array', items: { type: 'string' } },
        key: { type: 'string' },
        modifiers: { type: 'array', items: { type: 'string' } },
        durationMs: { type: 'number' },
        windowId: { type: 'string' },
        appName: { type: 'string' },
        title: { type: 'string' },
        role: { type: 'string' },
        pid: { type: 'number' },
        fallbackToClick: { type: 'boolean' },
        coordinateSpace: COORDINATE_SPACE_PROP,
        intent: { type: 'string' },
        expectChange: { type: 'boolean' },
        delayMs: { type: 'number' },
        safetyDecision: SAFETY_DECISION_PROP,
        settleMs: {
          type: 'number',
          description: 'Optional UI settle delay in ms before capturing the post-action screenshot (default 150, max 3000).',
        },
        captureAfter: {
          type: 'boolean',
          description: 'Capture a screenshot after finishing actions (default true).',
        },
        format: { type: 'string', enum: ['png', 'jpeg'], description: 'Post-action screenshot format (default "jpeg" for speed).' },
        quality: { type: 'number', description: 'JPEG quality (10–100, default 80).' },
        shareToChat: { type: 'boolean', description: 'Share post-action screenshot in chat (default false).' },
        stepSummary: { type: 'string', description: 'Short summary shown in the live stop indicator.' },
        timeoutMs: { type: 'number' },
      },
    },
  },
  {
    name: 'computer_window',
    readOnlyHint: false,
    description:
      'Inspect or control windows, applications, clipboard, or local shell commands on the target computer.',
    parameters: {
      type: 'object',
      properties: {
        computerId: COMPUTER_ID_PROP,
        operation: {
          type: 'string',
          enum: [
            'list',
            'active',
            'focus',
            'launch_app',
            'clipboard_read',
            'clipboard_write',
            'local_exec',
          ],
        },
        windowId: { type: 'string' },
        appName: { type: 'string' },
        title: { type: 'string' },
        path: { type: 'string' },
        args: { type: 'array', items: { type: 'string' } },
        text: { type: 'string' },
        command: { type: 'string' },
        cwd: { type: 'string' },
        timeoutMs: { type: 'number' },
      },
      required: ['operation'],
    },
  },
  {
    name: 'computer_displays',
    readOnlyHint: true,
    description: 'List connected displays, logical bounds, scale factors, and primary display on the target computer.',
    parameters: {
      type: 'object',
      properties: {
        computerId: COMPUTER_ID_PROP,
        timeoutMs: { type: 'number' },
      },
    },
  },
  {
    name: 'computer_permissions',
    readOnlyHint: true,
    description: 'Check OS Accessibility and Screen Recording permissions on the target computer.',
    parameters: {
      type: 'object',
      properties: {
        computerId: COMPUTER_ID_PROP,
        timeoutMs: { type: 'number' },
      },
    },
  },
];

export const COMPUTER_DRIVER_TOOL_SPEC: ToolSpec = {
  name: COMPUTER_DRIVER_TOOL_NAME,
  readOnlyHint: false,
  description:
    'Drive native desktop apps and browsers in the BACKGROUND (without stealing the user mouse/focus) via trycua/cua `cua-driver` (MCP). Workflow: 1) `list_windows` / `launch_app` to get `pid` and `window_id`; 2) `get_window_state({ pid, window_id, query })` (use `since: "latest"` on re-reads) to get AX element tokens `<snapshot_id>:N`; 3) batch actions in `run_steps({ steps: [{ tool, args }], observe: {} })` using `element_token`, `invoke_menu`, `set_value`, or `type_text` (`delivery_mode: "background"` default); 4) `verify_state` at checkpoints. Also supports `list_tools` / `describe_tool` to inspect all available tools and schemas. Screenshots returned by `get_window_state`, `get_desktop_state`, or `zoom` are attached to vision automatically. Blocked for safety: `install_extension`, recording, and daemon config mutation.',
  parameters: {
    type: 'object',
    properties: {
      computerId: COMPUTER_ID_PROP,
      tool: {
        type: 'string',
        description:
          'cua-driver MCP tool name (e.g. "list_tools", "describe_tool", "list_apps", "list_windows", "launch_app", "get_window_state", "get_desktop_state", "run_steps", "click", "double_click", "right_click", "type_text", "hotkey", "press_key", "scroll", "drag", "set_value", "invoke_menu", "verify_state", "zoom", "get_browser_state", "browser_click", "browser_type", "check_permissions").',
      },
      args: {
        type: 'object',
        description: 'JSON arguments passed directly to the selected cua-driver tool.',
      },
      shareToChat: {
        type: 'boolean',
        description: 'Whether to also post any returned screenshot into the chat transcript (default false).',
      },
      stepSummary: {
        type: 'string',
        description: 'Short human-readable summary shown in the live stop indicator.',
      },
      safetyDecision: SAFETY_DECISION_PROP,
      timeoutMs: {
        type: 'number',
        description: 'Optional timeout in milliseconds (1000–120000).',
      },
    },
    required: ['tool'],
  },
};

export function isReadOnlyComputerDriverArgs(args: Record<string, unknown>): boolean {
  const tool = typeof args.tool === 'string' ? args.tool.trim() : '';
  const subArgs =
    args.args && typeof args.args === 'object' && !Array.isArray(args.args)
      ? (args.args as Record<string, unknown>)
      : undefined;
  return isTryCuaToolReadOnly(tool, subArgs);
}

export function isNativeComputerToolName(toolName: string): boolean {
  return NATIVE_COMPUTER_TOOL_SET.has(toolName) || toolName === COMPUTER_DRIVER_TOOL_NAME;
}

export function isAnyComputerControlToolName(toolName: string): boolean {
  if (NATIVE_COMPUTER_TOOL_SET.has(toolName)) return true;
  if (toolName === COMPUTER_DRIVER_TOOL_NAME) return true;
  if (toolName.startsWith('plg_cua_driver_')) return true;
  if (toolName.startsWith('cua_')) return true;
  if (LEGACY_CUA_TOOL_SET.has(toolName)) return true;
  return false;
}

/**
 * Convert logical or normalized (0–999) coordinates onto a display's logical space.
 */
export function resolveNormalizedCoordinates(
  x: number,
  y: number,
  coordinateSpace: CuaCoordinateSpace | string | undefined,
  display: Pick<CuaDisplayInfo, 'x' | 'y' | 'width' | 'height'>,
): { x: number; y: number } {
  if (coordinateSpace === 'normalized') {
    const clampedX = Math.max(0, Math.min(999, x));
    const clampedY = Math.max(0, Math.min(999, y));
    return {
      x: Math.round(display.x + (clampedX / 999) * Math.max(1, display.width - 1)),
      y: Math.round(display.y + (clampedY / 999) * Math.max(1, display.height - 1)),
    };
  }
  return { x: Math.round(x), y: Math.round(y) };
}

/**
 * Return true when the caller explicitly marked an action or batch step with
 * `safetyDecision: 'require_confirmation'`.
 */
export function hasSafetyConfirmationRequest(args: Record<string, unknown>): boolean {
  if (args.safetyDecision === 'require_confirmation') return true;
  if (Array.isArray(args.actions)) {
    for (const step of args.actions) {
      if (step && typeof step === 'object' && (step as Record<string, unknown>).safetyDecision === 'require_confirmation') {
        return true;
      }
    }
  }
  return false;
}

/**
 * Map a native `computer_window` operation string to the canonical relay/driver action.
 */
export function mapComputerWindowOperation(operation: string): string {
  switch (operation) {
    case 'list':
      return 'cua_list_windows';
    case 'active':
      return 'cua_active_window';
    case 'focus':
      return 'cua_focus_window';
    case 'launch_app':
      return 'cua_launch_app';
    case 'clipboard_read':
      return 'cua_clipboard_read';
    case 'clipboard_write':
      return 'cua_clipboard_write';
    case 'local_exec':
      return 'cua_local_exec';
    default:
      return operation;
  }
}

/**
 * Map a single native `computer_act` action name + args to a legacy CUA tool name + args
 * for older paired desktop clients that do not yet advertise `cua-v2`.
 */
export function translateNativeStepToLegacyCua(
  rawStep: Record<string, unknown>,
  display?: Pick<CuaDisplayInfo, 'x' | 'y' | 'width' | 'height'>,
): { tool: string; args: Record<string, unknown>; expectChange?: boolean; delayMs?: number } {
  const action = String(rawStep.action ?? '').trim().toLowerCase();
  const coordSpace = rawStep.coordinateSpace as CuaCoordinateSpace | undefined;
  const mapPt = (x: unknown, y: unknown): { x: number; y: number } => {
    const nx = Number(x);
    const ny = Number(y);
    if (!Number.isFinite(nx) || !Number.isFinite(ny) || !display) {
      return { x: Math.round(nx), y: Math.round(ny) };
    }
    return resolveNormalizedCoordinates(nx, ny, coordSpace, display);
  };

  const meta = {
    ...(rawStep.expectChange === true ? { expectChange: true } : {}),
    ...(typeof rawStep.delayMs === 'number' ? { delayMs: rawStep.delayMs } : {}),
  };

  switch (action) {
    case 'click': {
      const pt = mapPt(rawStep.x, rawStep.y);
      return {
        tool: 'cua_click',
        args: {
          ...pt,
          button: rawStep.button ?? 'left',
          clickCount: rawStep.clickCount ?? 1,
        },
        ...meta,
      };
    }
    case 'double_click': {
      const pt = mapPt(rawStep.x, rawStep.y);
      return { tool: 'cua_click', args: { ...pt, button: 'left', clickCount: 2 }, ...meta };
    }
    case 'right_click': {
      const pt = mapPt(rawStep.x, rawStep.y);
      return { tool: 'cua_click', args: { ...pt, button: 'right', clickCount: 1 }, ...meta };
    }
    case 'ax_press': {
      const pt = mapPt(rawStep.x ?? 0, rawStep.y ?? 0);
      return { tool: 'cua_click', args: { ...pt, button: 'left', clickCount: 1 }, ...meta };
    }
    case 'move': {
      const pt = mapPt(rawStep.x, rawStep.y);
      return { tool: 'cua_mouse_move', args: pt, ...meta };
    }
    case 'drag': {
      const from = mapPt(rawStep.fromX, rawStep.fromY);
      const to = mapPt(rawStep.toX, rawStep.toY);
      return {
        tool: 'cua_drag',
        args: {
          fromX: from.x,
          fromY: from.y,
          toX: to.x,
          toY: to.y,
          button: rawStep.button ?? 'left',
          ...(typeof rawStep.durationMs === 'number' ? { durationMs: rawStep.durationMs } : {}),
        },
        ...meta,
      };
    }
    case 'scroll': {
      const pt = mapPt(rawStep.x ?? 0, rawStep.y ?? 0);
      return {
        tool: 'cua_scroll',
        args: {
          ...pt,
          deltaX: rawStep.deltaX ?? 0,
          deltaY: rawStep.deltaY ?? -120,
        },
        ...meta,
      };
    }
    case 'type':
      return {
        tool: 'cua_type_text',
        args: {
          text: rawStep.text ?? '',
          ...(typeof rawStep.delayMs === 'number' ? { delayMs: rawStep.delayMs } : {}),
        },
        ...meta,
      };
    case 'hotkey':
      return {
        tool: 'cua_hotkey',
        args: {
          ...(Array.isArray(rawStep.keys) ? { keys: rawStep.keys } : {}),
          ...(typeof rawStep.key === 'string' ? { key: rawStep.key } : {}),
          ...(Array.isArray(rawStep.modifiers) ? { modifiers: rawStep.modifiers } : {}),
        },
        ...meta,
      };
    case 'wait':
      return { tool: 'cua_wait', args: { durationMs: rawStep.durationMs ?? 500 }, ...meta };
    case 'focus_window':
      return {
        tool: 'cua_focus_window',
        args: {
          ...(rawStep.windowId ? { windowId: rawStep.windowId } : {}),
          ...(rawStep.appName ? { appName: rawStep.appName } : {}),
          ...(rawStep.title ? { title: rawStep.title } : {}),
        },
        ...meta,
      };
    case 'launch_app':
      return {
        tool: 'cua_launch_app',
        args: {
          ...(rawStep.appName ? { appName: rawStep.appName } : {}),
          ...(rawStep.path ? { path: rawStep.path } : {}),
          ...(Array.isArray(rawStep.args) ? { args: rawStep.args } : {}),
        },
        ...meta,
      };
    default:
      return { tool: action, args: { ...rawStep }, ...meta };
  }
}
