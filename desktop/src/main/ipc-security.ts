import type { IpcMain, IpcMainEvent, IpcMainInvokeEvent } from 'electron';
import { z } from 'zod';
import { IPC } from '../shared/ipc-channels.js';

export interface SenderValidationOptions {
  devUrl?: string | null;
  allowedOrigins?: readonly string[];
}

export interface SenderFrameLike {
  url?: string | null;
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

/**
 * Validates that an IPC sender frame originates from a trusted local shell origin
 * (`rokbot-app://app`, `file://`, loopback HTTP/HTTPS, or explicit devUrl origin).
 * Explicitly rejects `rokbot-canvas://`, `rokbot-host://`, `about:blank`, `data:`,
 * and arbitrary remote origins.
 */
export function isAllowedSenderFrame(
  senderFrame: SenderFrameLike | null | undefined,
  options: SenderValidationOptions = {},
): boolean {
  const rawUrl = senderFrame?.url;
  if (typeof rawUrl !== 'string' || rawUrl.trim().length === 0) {
    return false;
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }

  if (parsed.protocol === 'rokbot-app:') {
    return parsed.hostname === 'app';
  }

  if (parsed.protocol === 'file:') {
    return true;
  }

  if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
    if (LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
      return true;
    }
    if (options.devUrl) {
      try {
        if (parsed.origin === new URL(options.devUrl).origin) {
          return true;
        }
      } catch {
        // ignore invalid devUrl
      }
    }
    if (options.allowedOrigins && options.allowedOrigins.includes(parsed.origin)) {
      return true;
    }
    return false;
  }

  return false;
}

/**
 * Validates subframe navigations allowed inside the main app window (e.g. `<iframe srcDoc>`
 * navigating to `about:srcdoc`, sandboxed canvases, and local PDF blobs).
 * NOTE: Never broaden `isAllowedSenderFrame` — subframes remain strictly barred from IPC.
 */
export function isAllowedSubframeNavigation(rawUrl: string): boolean {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0) {
    return false;
  }
  if (
    rawUrl === 'about:blank' ||
    rawUrl === 'about:srcdoc' ||
    rawUrl.startsWith('rokbot-canvas://') ||
    rawUrl.startsWith('rokbot-app://') ||
    rawUrl.startsWith('rokbot-host://')
  ) {
    return true;
  }
  if (rawUrl.startsWith('blob:')) {
    try {
      const inner = new URL(rawUrl.slice('blob:'.length));
      return inner.protocol === 'https:' || inner.protocol === 'http:' || inner.protocol === 'rokbot-app:';
    } catch {
      return false;
    }
  }
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

export function assertAllowedSender(
  event: { senderFrame?: SenderFrameLike | null },
  options: SenderValidationOptions = {},
): void {
  if (!isAllowedSenderFrame(event.senderFrame, options)) {
    const originInfo = event.senderFrame?.url ? ` (${event.senderFrame.url})` : ' (missing senderFrame)';
    throw new Error(`Untrusted IPC sender frame${originInfo}`);
  }
}

export function validateIpcPayload<T>(schema: z.ZodType<T>, raw: unknown, channel: string): T {
  const res = schema.safeParse(raw);
  if (!res.success) {
    const issue = res.error.issues[0];
    const detail = issue ? `${issue.path.join('.') || 'payload'}: ${issue.message}` : 'invalid payload';
    throw new Error(`IPC validation failed for ${channel}: ${detail}`);
  }
  return res.data;
}

const soundNameSchema = z.enum([
  'ping-1-open-blip',
  'ping-2-tick',
  'ping-3-double-tick',
  'ping-4-chime-a',
  'ping-5-chime-b',
  'custom',
]);

const agentIdSchema = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[a-zA-Z0-9._-]+$/, 'Invalid agentId format');

export const IPC_ARG_SCHEMAS = {
  [IPC.APP_SET_UPDATE_PREFS]: z.object({
    track: z.enum(['update', 'stable', 'beta']).optional(),
    autoUpdateWhenIdle: z.boolean().optional(),
  }),
  [IPC.APP_SET_SPELLCHECK]: z.boolean(),
  [IPC.APP_SET_HW_ACCEL]: z.boolean(),
  [IPC.APP_SET_CUA_INDICATOR_ENABLED]: z.boolean(),
  [IPC.APP_SET_OPEN_AT_LOGIN]: z.boolean(),
  [IPC.APP_SET_LANGUAGE]: z.string().min(2).max(16),
  [IPC.APP_OPEN_EXTERNAL]: z.string().min(1).max(4096),
  [IPC.APP_FETCH_LINK_PREVIEW]: z.string().min(1).max(4096),

  [IPC.ACCOUNTS_PAIR]: z
    .object({
      gatewayUrl: z.string().min(1).max(2048),
      username: z.string().max(256).optional(),
      password: z.string().max(1024).optional(),
      pairingKey: z.string().max(64).optional(),
      deviceName: z.string().max(256).optional(),
      keepPrevious: z.boolean().optional(),
      tailcatLink: z.string().max(2048).optional(),
      publicServer: z.string().max(2048).optional(),
      preferTailcat: z.boolean().optional(),
    })
    .refine(
      (v) =>
        (typeof v.password === 'string' && v.password.length > 0) ||
        (typeof v.pairingKey === 'string' && v.pairingKey.trim().length > 0),
      { message: 'Provide password or pairingKey' },
    ),
  [IPC.ACCOUNTS_SWITCH]: z.string().min(1).max(128),
  [IPC.ACCOUNTS_REMOVE]: z.string().min(1).max(128),

  [IPC.HOST_REQUEST]: z.object({
    requestId: z.string().max(256).optional(),
    method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']),
    path: z.string().min(1).max(8192),
    body: z.unknown().optional(),
    headers: z.record(z.string(), z.string()).optional(),
    timeoutMs: z.number().finite().positive().max(600_000).optional(),
    responseType: z.enum(['auto', 'json', 'text', 'base64']).optional(),
  }),
  [IPC.HOST_ABORT]: z.string().min(1).max(256),
  [IPC.HOST_RPC]: z.tuple([z.string().min(1).max(256), z.unknown().optional()]),
  [IPC.HOST_RESOLVE_VNC_URL]: z.string().min(1).max(2048),
  [IPC.HOST_RESOLVE_PLUGIN_UI_URL]: z.string().min(1).max(2048),
  [IPC.HOST_RESOLVE_VOICE_WS_URL]: z.string().min(1).max(4096),
  [IPC.HOST_STREAM_SUBSCRIBE]: z.object({
    stream: z.enum(['events', 'notifications']),
    channels: z.array(z.string().max(128)).max(64).optional(),
  }),
  [IPC.HOST_STREAM_UNSUBSCRIBE]: z.object({
    stream: z.enum(['events', 'notifications']),
  }),

  [IPC.NOTIFY_SHOW]: z.object({
    title: z.string().min(1).max(500),
    body: z.string().max(4000).optional(),
    agentId: z.string().max(256).optional(),
    messageId: z.string().max(256).optional(),
    sound: soundNameSchema.nullable().optional(),
    silent: z.boolean().optional(),
    force: z.boolean().optional(),
  }),
  [IPC.NOTIFY_PLAY_SOUND]: soundNameSchema,
  [IPC.NOTIFY_SET_BADGE]: z.number().finite().min(0).max(999_999),
  [IPC.NOTIFY_SET_PREFS]: z.object({
    enabled: z.boolean().optional(),
    playSound: z.boolean().optional(),
    sound: soundNameSchema.optional(),
    frequency: z.enum(['every-reply', 'task-complete']).optional(),
    showBadge: z.boolean().optional(),
    customSoundPath: z.string().max(1024).nullable().optional(),
    customSoundName: z.string().max(256).nullable().optional(),
  }),

  [IPC.WINDOW_SET_THEME_SOURCE]: z.enum(['light', 'dark', 'system']),
  [IPC.WINDOW_SET_TITLEBAR_OVERLAY_TONE]: z.enum(['light', 'dark']),
  [IPC.WINDOW_SET_VIEWING_AGENT]: z.string().max(256).nullable(),
  [IPC.WINDOW_SET_FULLSCREEN]: z.boolean(),
  [IPC.WINDOW_OPEN_POPOUT]: agentIdSchema,
  [IPC.WINDOW_SHOW_CONTEXT_MENU]: z
    .object({
      x: z.number().finite().optional(),
      y: z.number().finite().optional(),
      selectedText: z.string().max(50_000).optional(),
      isEditable: z.boolean().optional(),
      agentId: z.string().max(256).nullable().optional(),
      items: z
        .array(
          z.object({
            id: z.string().min(1).max(128),
            label: z.string().max(256),
            enabled: z.boolean().optional(),
            type: z.enum(['normal', 'separator']).optional(),
          }),
        )
        .max(64)
        .optional(),
    })
    .optional(),

  [IPC.FILES_SAVE]: z.object({
    defaultName: z.string().min(1).max(255),
    dataBase64: z.string().max(150_000_000),
    filters: z
      .array(
        z.object({
          name: z.string().min(1).max(128),
          extensions: z.array(z.string().min(1).max(32)).max(32),
        }),
      )
      .max(32)
      .optional(),
  }),

  [IPC.FILES_SAVE_BATCH]: z.object({
    files: z
      .array(
        z.object({
          defaultName: z.string().min(1).max(255),
          dataBase64: z.string().max(150_000_000),
        }),
      )
      .min(1)
      .max(200),
  }),
  [IPC.FILES_SHOW_IN_FOLDER]: z.string().min(1).max(4096),
  [IPC.FILES_OPEN_PATH]: z.string().min(1).max(4096),

  [IPC.EXEC_RUN]: z.object({
    command: z.string().min(1).max(1024),
    args: z.array(z.string().max(32_768)).max(256).optional(),
    cwd: z.string().max(4096).optional(),
    timeoutMs: z.number().finite().positive().max(300_000).optional(),
    approvalId: z.string().max(256).optional(),
  }),

  [IPC.LOCAL_TOOL_SET_PERMISSION]: z.enum(['ask', 'always', 'never']),
  [IPC.LOCAL_TOOL_RECORD_APPROVAL]: z.object({
    id: z.string().max(256).optional(),
    tool: z.string().min(1).max(256),
    target: z.string().max(2048).optional(),
    appName: z.string().max(256).optional(),
    ttlMs: z.number().finite().positive().max(30 * 24 * 60 * 60 * 1000).optional(),
    standing: z.boolean().optional(),
    scope: z.string().max(512).optional(),
  }),

  [IPC.PLUGINS_CALL_TOOL]: z.tuple([
    z.string().min(1).max(128),
    z.string().min(1).max(128),
    z.unknown().optional(),
  ]),
  [IPC.PLUGINS_RUN_ACTION]: z.tuple([
    z.string().min(1).max(128),
    z.string().min(1).max(128),
    z.unknown().optional(),
  ]),

  [IPC.CUA_SET_ENABLED]: z.boolean(),
  [IPC.CUA_OPEN_PERMISSION_SETTINGS]: z.enum(['screenRecording', 'accessibility']),
  [IPC.CUA_EXECUTE]: z.tuple([
    z.string().min(1).max(128),
    z.record(z.string(), z.unknown()).optional(),
  ]),
  [IPC.CUA_SCREENSHOT]: z
    .object({
      displayId: z.string().max(128).optional(),
      format: z.enum(['png', 'jpeg']).optional(),
      quality: z.number().finite().min(1).max(100).optional(),
    })
    .optional(),
  [IPC.CUA_UI_TREE]: z
    .object({
      maxDepth: z.number().finite().min(1).max(16).optional(),
      maxNodes: z.number().finite().min(1).max(2000).optional(),
    })
    .optional(),
  [IPC.CUA_EMERGENCY_STOP]: z.string().max(512).optional(),
  [IPC.CUA_SET_EMERGENCY_STOP_SHORTCUT]: z.string().max(128),
  [IPC.WORKBENCH_DETECT_ENGINES]: z.boolean().optional(),
  [IPC.WORKBENCH_ADD_PROJECT]: z.string().min(1).max(4096),
  [IPC.WORKBENCH_REMOVE_PROJECT]: z.string().min(1).max(128),
  [IPC.WORKBENCH_CREATE_THREAD]: z.object({
    projectId: z.string().min(1).max(128),
    title: z.string().max(256).optional(),
    engine: z.enum(['codex', 'claude', 'agy', 'acp']).optional(),
    model: z.string().max(256).optional(),
    effort: z.string().max(32).optional(),
    permissionMode: z.enum(['default', 'acceptEdits', 'plan', 'fullAccess']).optional(),
    useWorktree: z.boolean().optional(),
    branch: z.string().max(200).optional(),
  }),
  [IPC.WORKBENCH_DELETE_THREAD]: z.string().min(1).max(128),
  [IPC.WORKBENCH_SEND_TURN]: z.object({
    threadId: z.string().min(1).max(128),
    prompt: z.string().min(1).max(200_000),
    engine: z.enum(['codex', 'claude', 'agy', 'acp']).optional(),
    model: z.string().max(256).optional(),
    effort: z.string().max(32).optional(),
    permissionMode: z.enum(['default', 'acceptEdits', 'plan', 'fullAccess']).optional(),
  }),
  [IPC.WORKBENCH_INTERRUPT]: z.string().min(1).max(128),
  [IPC.WORKBENCH_RESOLVE_APPROVAL]: z.object({
    approvalId: z.string().min(1).max(128),
    decision: z.enum(['accept', 'acceptForSession', 'decline']),
  }),
  [IPC.WORKBENCH_GET_DIFF]: z.string().min(1).max(128),
  [IPC.WORKBENCH_DISCARD_FILE]: z.object({
    threadId: z.string().min(1).max(128),
    filePath: z.string().min(1).max(2048),
  }),
  [IPC.WORKBENCH_COMMIT]: z.object({
    threadId: z.string().min(1).max(128),
    message: z.string().min(1).max(4000),
  }),
  [IPC.WORKBENCH_RUN_COMMAND]: z.object({
    threadId: z.string().min(1).max(128),
    command: z.string().min(1).max(8000),
  }),
  [IPC.TAILCAT_SET_ENABLED]: z.boolean(),
  [IPC.MCP_BRIDGE_INSTALL]: z.object({
    toolId: z.enum(['antigravity', 'claude-code', 'codex', 'cursor', 'windsurf', 'gemini-cli', 'vscode', 'opencode']),
    mcpUrl: z.string().min(1).max(2048),
    token: z.string().min(1).max(1024),
    mode: z.enum(['http', 'stdio']).optional(),
  }),
  [IPC.MCP_BRIDGE_UNINSTALL]: z.object({
    toolId: z.enum(['antigravity', 'claude-code', 'codex', 'cursor', 'windsurf', 'gemini-cli', 'vscode', 'opencode']),
  }),
} as const;

export interface IpcRegistrar {
  handle<TArgs extends unknown[], TResult>(
    channel: string,
    handler: (event: IpcMainInvokeEvent, ...args: TArgs) => TResult | Promise<TResult>,
  ): void;
  handleValidated<T>(
    channel: string,
    schema: z.ZodType<T>,
    handler: (event: IpcMainInvokeEvent, payload: T) => unknown,
  ): void;
  handleValidatedTuple<TSchema extends z.ZodType<readonly unknown[]>>(
    channel: string,
    schema: TSchema,
    handler: (event: IpcMainInvokeEvent, ...args: z.output<TSchema>) => unknown,
  ): void;
  on(
    channel: string,
    handler: (event: IpcMainEvent, ...args: unknown[]) => void,
  ): void;
  onValidated<T>(
    channel: string,
    schema: z.ZodType<T>,
    handler: (event: IpcMainEvent, payload: T) => void,
  ): void;
  onSync(
    channel: string,
    handler: (event: IpcMainEvent, ...args: unknown[]) => unknown,
  ): void;
}

/**
 * Wraps Electron `ipcMain` so every registered channel enforces `senderFrame` origin checks
 * and optional Zod schema validation before executing privileged main-process logic.
 */
export function createSecureIpcRegistrar(
  ipc: Pick<IpcMain, 'handle' | 'on'>,
  getOptions: () => SenderValidationOptions,
): IpcRegistrar {
  return {
    handle(channel, handler) {
      ipc.handle(channel, (event, ...args) => {
        assertAllowedSender(event, getOptions());
        return handler(event, ...(args as never));
      });
    },
    handleValidated(channel, schema, handler) {
      ipc.handle(channel, (event, rawPayload) => {
        assertAllowedSender(event, getOptions());
        const parsed = validateIpcPayload(schema, rawPayload, channel);
        return handler(event, parsed);
      });
    },
    handleValidatedTuple(channel, schema, handler) {
      ipc.handle(channel, (event, ...rawArgs) => {
        assertAllowedSender(event, getOptions());
        const parsed = validateIpcPayload(schema, rawArgs, channel);
        return handler(event, ...(parsed as never));
      });
    },
    on(channel, handler) {
      ipc.on(channel, (event, ...args) => {
        if (!isAllowedSenderFrame(event.senderFrame, getOptions())) return;
        handler(event, ...args);
      });
    },
    onValidated(channel, schema, handler) {
      ipc.on(channel, (event, rawPayload) => {
        if (!isAllowedSenderFrame(event.senderFrame, getOptions())) return;
        const parsed = schema.safeParse(rawPayload);
        if (!parsed.success) return;
        handler(event, parsed.data);
      });
    },
    onSync(channel, handler) {
      ipc.on(channel, (event, ...args) => {
        if (!isAllowedSenderFrame(event.senderFrame, getOptions())) {
          event.returnValue = null;
          return;
        }
        event.returnValue = handler(event, ...args);
      });
    },
  };
}
