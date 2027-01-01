import crypto from 'node:crypto';
import type { IpcMain, IpcMainEvent, IpcMainInvokeEvent } from 'electron';
import { z } from 'zod';
import { IPC } from '../shared/ipc-channels.js';

export interface SenderValidationOptions {
  devUrl?: string | null;
  allowedOrigins?: readonly string[];
  allowedFileUrls?: readonly string[];
}

export interface SenderFrameLike {
  url?: string | null;
}

function normalizeFileUrlForCompare(raw: string): string | null {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'file:') return null;
    const base = `${parsed.protocol}//${parsed.hostname}${parsed.pathname}`;
    return process.platform === 'win32' ? base.toLowerCase() : base;
  } catch {
    return null;
  }
}

/**
 * Validates that an IPC sender frame originates from a trusted local shell origin:
 * - `rokbot-app://app/...` (exact `'app'` hostname, no embedded credentials)
 * - Exact configured `devUrl` origin (`ROKBOT_WEB_URL`)
 * - Explicitly registered `allowedOrigins` (loopback proxies registered by main)
 * - Explicitly registered `allowedFileUrls` (setup wizard HTML path registered by main)
 *
 * Rejects arbitrary `file://` URLs, arbitrary loopback ports, `rokbot-canvas://`,
 * `rokbot-host://`, `about:blank`, `data:`, and arbitrary remote origins.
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
    return parsed.hostname === 'app' && !parsed.username && !parsed.password;
  }

  if (parsed.protocol === 'file:') {
    if (!options.allowedFileUrls || options.allowedFileUrls.length === 0) {
      return false;
    }
    const candidate = normalizeFileUrlForCompare(parsed.href);
    if (!candidate) return false;
    for (const allowed of options.allowedFileUrls) {
      const normalizedAllowed = normalizeFileUrlForCompare(allowed);
      if (normalizedAllowed && normalizedAllowed === candidate) {
        return true;
      }
    }
    return false;
  }

  if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
    if (options.devUrl) {
      try {
        const devParsed = new URL(options.devUrl);
        if (
          (devParsed.protocol === 'http:' || devParsed.protocol === 'https:') &&
          parsed.origin === devParsed.origin
        ) {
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
 * Validates top-level navigation in preload-equipped main/popout/overlay windows.
 * Allows ONLY `rokbot-app://app/...` (exact `'app'` host) or the configured `devUrl` origin.
 * Blocks top-level navigation to `rokbot-canvas://` (canvas must remain inside sandboxed
 * subframes or preload-less `canvasWin` windows), `rokbot-host://`, `file://`, and remote origins.
 */
export function isAllowedMainAppNavigation(rawUrl: string, devUrl?: string | null): boolean {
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
    return parsed.hostname === 'app' && !parsed.username && !parsed.password;
  }
  if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
    const trimmedDev = devUrl?.trim();
    if (!trimmedDev) return false;
    try {
      const devParsed = new URL(trimmedDev);
      if (devParsed.protocol !== 'http:' && devParsed.protocol !== 'https:') return false;
      return parsed.origin === devParsed.origin;
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * Builds a hardened `Content-Security-Policy` header for `rokbot-app://app/...` responses.
 * Computes SHA-256 hashes for any static inline `<script>` blocks present in the served HTML
 * so `'unsafe-inline'` is never needed in `script-src`.
 */
export function buildRokbotAppCspHeader(htmlContent?: string | Buffer): string {
  const scriptHashes: string[] = [];
  if (htmlContent !== undefined) {
    const htmlStr = Buffer.isBuffer(htmlContent) ? htmlContent.toString('utf8') : htmlContent;
    const scriptTagRe = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
    let match: RegExpExecArray | null;
    while ((match = scriptTagRe.exec(htmlStr)) !== null) {
      const attrs = match[1] ?? '';
      const body = (match[2] ?? '').replace(/\r\n/g, '\n');
      if (/\bsrc\s*=/i.test(attrs) || body.trim().length === 0) continue;
      const digest = crypto.createHash('sha256').update(body, 'utf8').digest('base64');
      scriptHashes.push(`'sha256-${digest}'`);
    }
  }
  const scriptSrc = ["'self'", 'rokbot-app:', "'wasm-unsafe-eval'", ...scriptHashes].join(' ');
  return [
    "default-src 'self' rokbot-app: rokbot-host: rokbot-canvas: data: blob: https: http://127.0.0.1:* http://localhost:* ws: wss:",
    `script-src ${scriptSrc}`,
    "style-src 'self' 'unsafe-inline' rokbot-app:",
    "img-src 'self' rokbot-app: rokbot-host: data: blob: https: http://127.0.0.1:* http://localhost:*",
    "media-src 'self' rokbot-app: rokbot-host: data: blob: https: http://127.0.0.1:* http://localhost:*",
    "font-src 'self' rokbot-app: data: blob:",
    "connect-src 'self' rokbot-app: rokbot-host: data: blob: https: http://127.0.0.1:* http://localhost:* ws: wss:",
    "frame-src 'self' rokbot-app: rokbot-host: rokbot-canvas: data: blob: https: http://127.0.0.1:* http://localhost:*",
    "worker-src 'self' rokbot-app: blob:",
    "object-src 'none'",
    "base-uri 'self'",
  ].join('; ');
}

export interface BeforeSendHeadersContext {
  initiator?: string | null;
  frameUrl?: string | null;
  frameParentUrl?: string | null;
  frameTopUrl?: string | null;
  webContentsUrl?: string | null;
  resourceType?: string | null;
}

export interface BeforeSendHeadersTrustOptions {
  devUrl?: string | null;
  trustedOrigins?: readonly string[];
}

function isTrustedRequestOrigin(rawUrl: string, options: BeforeSendHeadersTrustOptions): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed === 'null') return false;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  if (parsed.username || parsed.password) {
    return false;
  }
  if (parsed.protocol === 'rokbot-app:') {
    return parsed.hostname === 'app';
  }
  if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
    if (options.devUrl) {
      try {
        const devParsed = new URL(options.devUrl);
        if (
          (devParsed.protocol === 'http:' || devParsed.protocol === 'https:') &&
          parsed.origin === devParsed.origin
        ) {
          return true;
        }
      } catch {
        // ignore invalid devUrl
      }
    }
    if (options.trustedOrigins && options.trustedOrigins.includes(parsed.origin)) {
      return true;
    }
  }
  return false;
}

/**
 * Verifies that a `webRequest.onBeforeSendHeaders` request originates from a trusted RokBot
 * renderer, active Host, Tailcat tunnel, or local proxy context — preventing untrusted
 * third-party `http(s)` subframes or sandboxed/canvas frames from receiving privileged headers.
 */
export function isTrustedBeforeSendHeadersContext(
  ctx: BeforeSendHeadersContext,
  options: BeforeSendHeadersTrustOptions = {},
): boolean {
  const initiator = typeof ctx.initiator === 'string' ? ctx.initiator.trim() : '';
  const webContentsUrl = typeof ctx.webContentsUrl === 'string' ? ctx.webContentsUrl.trim() : '';
  const frameTopUrl = typeof ctx.frameTopUrl === 'string' ? ctx.frameTopUrl.trim() : '';
  const frameParentUrl = typeof ctx.frameParentUrl === 'string' ? ctx.frameParentUrl.trim() : '';
  const frameUrl = typeof ctx.frameUrl === 'string' ? ctx.frameUrl.trim() : '';

  if (initiator.length > 0 && !isTrustedRequestOrigin(initiator, options)) {
    return false;
  }
  if (webContentsUrl.length > 0 && !isTrustedRequestOrigin(webContentsUrl, options)) {
    return false;
  }
  if (frameTopUrl.length > 0 && !isTrustedRequestOrigin(frameTopUrl, options)) {
    return false;
  }
  if (frameParentUrl.length > 0 && !isTrustedRequestOrigin(frameParentUrl, options)) {
    return false;
  }
  const hasCommittedFrameUrl =
    frameUrl.length > 0 && frameUrl !== 'about:blank' && frameUrl !== 'about:srcdoc';
  if (hasCommittedFrameUrl && ctx.resourceType !== 'subFrame' && !isTrustedRequestOrigin(frameUrl, options)) {
    return false;
  }

  return Boolean(
    (initiator.length > 0 && isTrustedRequestOrigin(initiator, options)) ||
      (webContentsUrl.length > 0 && isTrustedRequestOrigin(webContentsUrl, options)) ||
      (hasCommittedFrameUrl && isTrustedRequestOrigin(frameUrl, options)),
  );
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
  if (rawUrl === 'about:blank' || rawUrl === 'about:srcdoc') {
    return true;
  }
  if (rawUrl.startsWith('blob:')) {
    try {
      const inner = new URL(rawUrl.slice('blob:'.length));
      if (inner.username || inner.password) return false;
      if (inner.protocol === 'rokbot-app:') {
        return inner.hostname === 'app';
      }
      return inner.protocol === 'https:' || inner.protocol === 'http:';
    } catch {
      return false;
    }
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.username || parsed.password) {
    return false;
  }
  if (parsed.protocol === 'rokbot-app:') {
    return parsed.hostname === 'app';
  }
  if (parsed.protocol === 'rokbot-canvas:' || parsed.protocol === 'rokbot-host:') {
    return parsed.hostname.length > 0;
  }
  return parsed.protocol === 'https:' || parsed.protocol === 'http:';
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

const cookieDomainSchema = z
  .string()
  .trim()
  .min(1)
  .max(255)
  .transform((d) => d.toLowerCase().replace(/^\.+|\.+$/g, ''))
  .refine(
    (d) =>
      d === 'localhost' ||
      (d.length <= 253 &&
        /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(d)),
    'Invalid cookie domain',
  );

const callBarStatePatchSchema = z
  .object({
    visible: z.boolean().optional(),
    showSeq: z.number().finite().min(0).max(1_000_000_000).optional(),
    agentId: z.string().max(256).optional(),
    agentName: z.string().max(256).optional(),
    avatarColor: z.string().max(64).optional(),
    avatarShape: z.string().max(64).optional(),
    avatarStyle: z.string().max(64).optional(),
    avatarUrl: z.string().max(2048).optional(),
    phase: z.enum(['idle', 'connecting', 'live', 'ended', 'failed']).optional(),
    activity: z.enum(['quiet', 'caller-speaking', 'agent-thinking', 'agent-speaking']).optional(),
    caption: z.string().max(4000).optional(),
    transcript: z
      .array(
        z.object({
          id: z.string().min(1).max(256),
          role: z.enum(['user', 'assistant']),
          text: z.string().max(16_000),
          timestampMs: z.number().finite().optional(),
        }),
      )
      .max(200)
      .optional(),
    streamingText: z.string().max(32_000).optional(),
    muted: z.boolean().optional(),
    screenVisionEnabled: z.boolean().optional(),
    elapsedSec: z.number().finite().min(0).max(86_400).optional(),
  })
  .strict()
  .optional();

const teachCursorMetaSchema = z.object({
  x: z.number().finite(),
  y: z.number().finite(),
  nx: z.number().finite().min(0).max(999),
  ny: z.number().finite().min(0).max(999),
  displayWidth: z.number().finite().positive().max(32_768),
  displayHeight: z.number().finite().positive().max(32_768),
  appName: z.string().max(256).optional(),
  windowTitle: z.string().max(1024).optional(),
  element: z
    .object({
      role: z.string().max(128).optional(),
      roleDescription: z.string().max(256).optional(),
      label: z.string().max(1024).optional(),
      value: z.string().max(4096).optional(),
      url: z.string().max(4096).optional(),
    })
    .optional(),
});

const teachBarPatchSchema = z
  .object({
    visible: z.boolean().optional(),
    agentId: z.string().max(256).optional(),
    agentName: z.string().max(256).optional(),
    title: z.string().max(500).optional(),
    elapsedSec: z.number().finite().min(0).max(86_400).optional(),
    framesCount: z.number().finite().int().min(0).max(1_000_000).optional(),
    annotationsCount: z.number().finite().int().min(0).max(1_000_000).optional(),
    narrationsCount: z.number().finite().int().min(0).max(1_000_000).optional(),
    micEnabled: z.boolean().optional(),
    cursor: teachCursorMetaSchema.nullable().optional(),
  })
  .optional();

const screenPickBotMetaSchema = z.object({
  agentId: z.string().min(1).max(256),
  name: z.string().max(256),
  color: z.string().max(64).optional(),
  avatarUrl: z.string().max(2048).optional(),
  avatarShape: z.string().max(64).optional(),
  avatarStyle: z.string().max(64).optional(),
  avatarDataUrl: z.string().max(1_000_000).optional(),
});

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
  [IPC.WINDOW_SET_ALWAYS_ON_TOP]: z.boolean(),
  [IPC.WINDOW_SET_FULLSCREEN]: z.boolean(),
  [IPC.WINDOW_OPEN_POPOUT]: agentIdSchema,
  [IPC.WINDOW_OPEN_WORKBENCH_POPOUT]: z.object({
    tabId: z
      .string()
      .trim()
      .min(1)
      .max(80)
      .regex(/^[a-zA-Z0-9._:-]+$/, 'Invalid tabId format'),
    title: z.string().max(120).optional(),
    alwaysOnTop: z.boolean().optional(),
    machineId: z
      .string()
      .min(1)
      .max(128)
      .regex(/^[a-zA-Z0-9._:-]+$/, 'Invalid machineId format')
      .optional(),
  }),
  [IPC.ATTACHMENT_STAGE_OPEN_PORT]: z.object({
    filename: z.string().max(255).optional(),
    mimeType: z.string().max(128).optional(),
    totalSize: z.number().finite().nonnegative().max(2 * 1024 * 1024 * 1024).optional(),
  }),
  [IPC.ATTACHMENT_STAGE_READ_CHUNK]: z.object({
    stageId: z.string().regex(/^stg_[a-f0-9-]{8,64}$/i, 'Invalid stageId format'),
    offset: z.number().finite().int().min(0).max(2 * 1024 * 1024 * 1024),
    length: z.number().finite().int().min(0).max(16 * 1024 * 1024),
  }),
  [IPC.ATTACHMENT_STAGE_RELEASE]: z
    .string()
    .regex(/^stg_[a-f0-9-]{8,64}$/i, 'Invalid stageId format'),
  [IPC.DESKTOP_MOUNT_SHOW]: z.string().max(256).optional(),
  [IPC.DESKTOP_MOUNT_SET_IGNORE_MOUSE]: z.boolean(),
  [IPC.DESKTOP_MOUNT_MOVE]: z.object({
    x: z.number().finite(),
    y: z.number().finite(),
  }),
  [IPC.DESKTOP_MOUNT_RESIZE]: z.object({
    width: z.number().finite().positive().max(4000),
    height: z.number().finite().positive().max(4000),
    focusable: z.boolean().optional(),
  }),
  [IPC.DESKTOP_MOUNT_DRAG_END]: z.boolean().optional(),
  [IPC.DESKTOP_MOUNT_SET_AGENT]: z.string().max(256),

  [IPC.CALL_BAR_SHOW]: callBarStatePatchSchema,
  [IPC.CALL_BAR_UPDATE_STATE]: callBarStatePatchSchema,
  [IPC.CALL_BAR_SET_INTERACTIVE]: z.boolean(),
  [IPC.CALL_BAR_RESIZE]: z
    .object({
      width: z.number().finite().positive().max(4000).optional(),
      height: z.number().finite().positive().max(4000).optional(),
      focusable: z.boolean().optional(),
    })
    .optional(),
  [IPC.CALL_BAR_SEND_TEXT]: z.string().max(32_000),
  [IPC.CALL_BAR_ACTION]: z.enum(['hangup', 'toggle-mute', 'focus-chat', 'toggle-vision']),
  [IPC.VOICE_RESET_VISION_SESSION]: z.string().max(256).nullable().optional(),

  [IPC.TEACH_CAPTURE_STEP_FRAME]: z
    .object({
      sessionId: z.string().min(1).max(256).optional(),
      trigger: z.string().min(1).max(64).optional(),
      force: z.boolean().optional(),
      inspectCursor: z.boolean().optional(),
    })
    .optional(),
  [IPC.TEACH_RESET_SESSION]: z.string().max(256).nullable().optional(),
  [IPC.TEACH_BAR_SHOW]: teachBarPatchSchema,
  [IPC.TEACH_BAR_UPDATE]: teachBarPatchSchema,
  [IPC.TEACH_BAR_SET_INTERACTIVE]: z.boolean(),
  [IPC.TEACH_BAR_ACTION]: z.enum([
    'stop',
    'cancel',
    'toggle-mic',
    'open-annotate',
    'pick-element',
    'capture-step',
  ]),
  [IPC.TEACH_ANNOTATE_OPEN]: z
    .object({
      visible: z.boolean().optional(),
      agentId: z.string().max(256).optional(),
      agentName: z.string().max(256).optional(),
      title: z.string().max(500).optional(),
    })
    .optional(),
  [IPC.TEACH_ANNOTATE_SUBMIT]: z.object({
    strokes: z
      .array(
        z.object({
          tool: z.enum(['pen', 'arrow', 'rect']),
          color: z.string().max(64).optional(),
          label: z.string().max(256).optional(),
          points: z
            .array(
              z.object({
                x: z.number().finite(),
                y: z.number().finite(),
              }),
            )
            .max(10_000),
        }),
      )
      .max(500),
    caption: z.string().max(4000).optional(),
  }),

  [IPC.SCREEN_PICK_START]: z
    .object({
      bot: screenPickBotMetaSchema.nullable().optional(),
      voiceActive: z.boolean().optional(),
    })
    .optional(),
  [IPC.SCREEN_PICK_SET_BOT]: screenPickBotMetaSchema.nullable(),
  [IPC.SCREEN_PICK_UNSELECT]: z.string().min(1).max(256),
  [IPC.SCREEN_PICK_OVERLAY_HOVER]: z.object({
    x: z.number().finite(),
    y: z.number().finite(),
  }),
  [IPC.SCREEN_PICK_OVERLAY_PICK]: z
    .object({
      point: z
        .object({
          x: z.number().finite(),
          y: z.number().finite(),
        })
        .optional(),
      additive: z.boolean().optional(),
    })
    .optional(),
  [IPC.SCREEN_PICK_OVERLAY_PICK_AREA]: z.object({
    rect: z.object({
      x: z.number().finite(),
      y: z.number().finite(),
      width: z.number().finite().nonnegative(),
      height: z.number().finite().nonnegative(),
    }),
    additive: z.boolean().optional(),
  }),
  [IPC.SCREEN_PICK_OVERLAY_TAB_SWITCH]: z.union([z.literal(1), z.literal(-1)]),

  [IPC.FLOATING_APPROVAL_SHOW]: z
    .object({
      agentId: z.string().max(256).optional(),
      agentName: z.string().max(256).optional(),
      avatarColor: z.string().max(64).optional(),
      avatarShape: z.string().max(64).optional(),
      avatarStyle: z.string().max(64).optional(),
      avatarUrl: z.string().max(2048).optional(),
      entryId: z.string().max(256).optional(),
      requestId: z.string().max(256).optional(),
      approvalType: z.string().max(128).optional(),
      title: z.string().max(500).optional(),
      subtitle: z.string().max(1000).optional(),
      detail: z.string().max(16_000).optional(),
      caution: z.string().max(2000).optional(),
      appName: z.string().max(256).optional(),
      tool: z.string().max(256).optional(),
    })
    .optional(),
  [IPC.FLOATING_APPROVAL_RESOLVE]: z.object({
    agentId: z.string().min(1).max(256),
    entryId: z.string().min(1).max(256),
    requestId: z.string().max(256).optional(),
    approvalType: z.string().min(1).max(128),
    decision: z.enum(['deny', 'allow-once', 'always']),
    appName: z.string().max(256).optional(),
    tool: z.string().max(256).optional(),
  }),
  [IPC.FLOATING_APPROVAL_SET_IGNORE_MOUSE]: z.boolean(),
  [IPC.CUA_INDICATOR_SET_IGNORE_MOUSE]: z.boolean(),
  [IPC.SHARED_BROWSER_OPEN_LOGIN]: z
    .string()
    .trim()
    .min(1)
    .max(4096)
    .refine((raw) => {
      try {
        const parsed = new URL(raw);
        return (
          (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
          !parsed.username &&
          !parsed.password
        );
      } catch {
        return false;
      }
    }, 'Only valid http(s) URLs without embedded credentials are allowed'),
  [IPC.SHARED_BROWSER_EXTRACT_COOKIES]: z.array(cookieDomainSchema).min(1).max(32),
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
  [IPC.SPOTLIGHT_RESIZE]: z
    .object({
      width: z.number().finite().positive().max(4000).optional(),
      height: z.number().finite().positive().max(4000).optional(),
    })
    .optional(),
  [IPC.SPOTLIGHT_SET_IGNORE_MOUSE]: z.boolean(),
  [IPC.SPOTLIGHT_OPEN_WITH_BOT]: z
    .object({
      agentId: z.string().max(256).optional(),
      startPick: z.boolean().optional(),
      trigger: z.enum(['shortcut', 'floating-button']).optional(),
    })
    .optional(),
  [IPC.SPOTLIGHT_SET_PREFS]: z
    .object({
      shortcut: z.string().max(128).optional(),
      cursorFollow: z.boolean().optional(),
      autoPickOnShortcut: z.boolean().optional(),
      autoPickOnFloatingButton: z.boolean().optional(),
      holdPickKey: z.enum(['Alt', 'Control', 'Meta', 'Shift', 'off']).optional(),
    })
    .optional(),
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
    approvalId: z.string().max(256).optional(),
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
