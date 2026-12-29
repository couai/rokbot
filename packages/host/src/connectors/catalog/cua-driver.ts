import type { ConnectorToolDef } from '@rokbot/protocol';
import type { CatalogEntry } from './types.js';

const RAW_CUA_DRIVER_TOOLS: ConnectorToolDef[] = [
  {
    name: 'cua_displays',
    title: 'List Displays',
    description: 'List connected desktop displays and DPI scale factors.',
    inputSchema: { type: 'object', properties: {} },
    readOnlyHint: true,
    enabled: true,
  },
  {
    name: 'cua_active_window',
    title: 'Active Window',
    description: 'Get the currently focused desktop window on the registered desktop computer.',
    inputSchema: {
      type: 'object',
      properties: {
        computerId: { type: 'string', description: 'Registered desktop computer id; defaults to the connected local desktop.' },
      },
    },
    readOnlyHint: true,
    enabled: true,
  },
  {
    name: 'cua_list_windows',
    title: 'List Windows',
    description: 'List visible desktop application windows.',
    inputSchema: { type: 'object', properties: {} },
    readOnlyHint: true,
    enabled: true,
  },
  {
    name: 'cua_screenshot',
    title: 'Capture Screenshot',
    description: 'Capture a DPI-aware PNG screenshot of the desktop display or active window.',
    inputSchema: {
      type: 'object',
      properties: {
        displayId: { type: 'string' },
        windowId: { type: 'string' },
        format: { type: 'string', enum: ['png', 'jpeg'] },
      },
    },
    readOnlyHint: true,
    enabled: true,
  },
  {
    name: 'cua_ui_tree',
    title: 'Inspect UI Tree',
    description: 'Inspect the accessibility element tree of the frontmost window.',
    inputSchema: {
      type: 'object',
      properties: {
        windowId: { type: 'string' },
        maxDepth: { type: 'number' },
      },
    },
    readOnlyHint: true,
    enabled: true,
  },
  {
    name: 'cua_click',
    title: 'Mouse Click',
    description: 'Click at desktop coordinates (x, y).',
    inputSchema: {
      type: 'object',
      properties: {
        x: { type: 'number' },
        y: { type: 'number' },
        button: { type: 'string', enum: ['left', 'right', 'middle'] },
        clickCount: { type: 'number' },
      },
      required: ['x', 'y'],
    },
    destructiveHint: true,
    enabled: true,
  },
  {
    name: 'cua_type_text',
    title: 'Type Text',
    description: 'Type text into the currently focused desktop field.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string' },
        delayMs: { type: 'number' },
      },
      required: ['text'],
    },
    destructiveHint: true,
    enabled: true,
  },
  {
    name: 'cua_hotkey',
    title: 'Press Hotkey',
    description: 'Press a keyboard shortcut combination (e.g. ["cmd", "c"]).',
    inputSchema: {
      type: 'object',
      properties: {
        keys: { type: 'array', items: { type: 'string' } },
      },
      required: ['keys'],
    },
    destructiveHint: true,
    enabled: true,
  },
  {
    name: 'cua_scroll',
    title: 'Scroll',
    description: 'Scroll at coordinates (x, y) by deltaX/deltaY.',
    inputSchema: {
      type: 'object',
      properties: {
        x: { type: 'number' },
        y: { type: 'number' },
        deltaX: { type: 'number' },
        deltaY: { type: 'number' },
      },
      required: ['x', 'y'],
    },
    enabled: true,
  },
  {
    name: 'cua_drag',
    title: 'Drag Pointer',
    description: 'Drag mouse pointer from (fromX, fromY) to (toX, toY).',
    inputSchema: {
      type: 'object',
      properties: {
        fromX: { type: 'number' },
        fromY: { type: 'number' },
        toX: { type: 'number' },
        toY: { type: 'number' },
        button: { type: 'string', enum: ['left', 'right'] },
      },
      required: ['fromX', 'fromY', 'toX', 'toY'],
    },
    destructiveHint: true,
    enabled: true,
  },
  {
    name: 'cua_clipboard_read',
    title: 'Read Clipboard',
    description: 'Read current text content from the desktop clipboard.',
    inputSchema: { type: 'object', properties: {} },
    readOnlyHint: true,
    enabled: true,
  },
  {
    name: 'cua_clipboard_write',
    title: 'Write Clipboard',
    description: 'Write text content to the desktop clipboard.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string' },
      },
      required: ['text'],
    },
    destructiveHint: true,
    enabled: true,
  },
  {
    name: 'cua_focus_window',
    title: 'Focus Window',
    description: 'Bring a desktop window to the foreground.',
    inputSchema: {
      type: 'object',
      properties: {
        windowId: { type: 'string' },
        appName: { type: 'string' },
      },
    },
    enabled: true,
  },
  {
    name: 'cua_launch_app',
    title: 'Launch Application',
    description: 'Launch or activate an application on the desktop.',
    inputSchema: {
      type: 'object',
      properties: {
        appName: { type: 'string' },
        bundleId: { type: 'string' },
      },
      required: ['appName'],
    },
    destructiveHint: true,
    enabled: true,
  },
  {
    name: 'local_exec',
    title: 'Desktop Local Command',
    description:
      'Run a shell command on the registered desktop computer (the user\'s paired desktop), NOT on the Host machine. Use box_exec for the Host itself. Subject to the desktop local-tool permission policy and sensitive-path guard; returns exitCode/stdout/stderr under data.',
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Command line to run on the desktop computer.' },
        args: { type: 'array', items: { type: 'string' }, description: 'Optional argv; when given, command is spawned without a shell.' },
        cwd: { type: 'string', description: 'Working directory on the desktop computer; defaults to the desktop user home.' },
        timeoutMs: { type: 'number', description: 'Command timeout in milliseconds.' },
        computerId: { type: 'string', description: 'Registered desktop computer id; defaults to the connected local desktop.' },
      },
      required: ['command'],
    },
    destructiveHint: true,
    enabled: true,
  },
  {
    name: 'cua_batch',
    title: 'Batch GUI Actions',
    description:
      'Execute a planned sequence of up to 20 CUA GUI actions in one call and return a single final screenshot. Stops on error, emergency stop, or expectChange with no visible screen change.',
    inputSchema: {
      type: 'object',
      properties: {
        steps: {
          type: 'array',
          minItems: 1,
          maxItems: 20,
          items: {
            type: 'object',
            properties: {
              tool: {
                type: 'string',
                enum: [
                  'cua_click',
                  'cua_mouse_move',
                  'cua_drag',
                  'cua_scroll',
                  'cua_type_text',
                  'cua_hotkey',
                  'cua_wait',
                  'cua_focus_window',
                  'cua_launch_app',
                ],
              },
              args: { type: 'object', description: 'Tool arguments for this step.' },
              expectChange: {
                type: 'boolean',
                description: 'Stop the batch early if this step produces no visible screen change.',
              },
              delayMs: {
                type: 'number',
                description: 'Optional settle delay in ms after this step (0..5000).',
              },
            },
            required: ['tool', 'args'],
          },
        },
        displayId: { type: 'string' },
        format: { type: 'string', enum: ['png', 'jpeg'] },
        quality: { type: 'number' },
        stepSummary: { type: 'string', maxLength: 120 },
      },
      required: ['steps'],
    },
    readOnlyHint: false,
    enabled: true,
  },
];

const DEFAULT_CUA_COMPUTER_ID_SCHEMA = {
  type: 'string',
  description:
    'Optional registered desktop computer ID. Required when multiple CUA-enabled computers are online; defaults to the sole online computer when only one is connected.',
};

export const CUA_DRIVER_TOOLS: ConnectorToolDef[] = RAW_CUA_DRIVER_TOOLS.map((tool) => {
  const baseSchema = (tool.inputSchema ?? { type: 'object', properties: {} }) as Record<string, unknown>;
  const baseProps =
    baseSchema.properties && typeof baseSchema.properties === 'object' && !Array.isArray(baseSchema.properties)
      ? (baseSchema.properties as Record<string, unknown>)
      : {};
  return {
    ...tool,
    inputSchema: {
      ...baseSchema,
      type: 'object',
      properties: {
        ...baseProps,
        computerId: baseProps.computerId ?? DEFAULT_CUA_COMPUTER_ID_SCHEMA,
      },
    },
  };
});

export const CUA_DRIVER_CATALOG_ITEM: CatalogEntry = {
  id: 'cua-driver',
  slug: 'cua-driver',
  name: 'CUA 图形驱动 / CUA GUI Driver',
  description:
    'Built-in cleanroom Desktop CUA GUI automation, screen capture, pointer/keyboard input, and accessibility tree driver.',
  category: 'local',
  transport: 'builtin',
  kind: 'builtin',
  authType: 'none',
  iconName: 'monitor',
  featured: true,
  official: true,
  tags: ['cua', 'screen', 'input', 'accessibility', 'desktop'],
  defaultTools: CUA_DRIVER_TOOLS,
};
