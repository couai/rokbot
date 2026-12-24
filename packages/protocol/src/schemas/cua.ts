import { z } from 'zod';
import { LocalToolPermissionSchema } from './agent.js';
import { PlatformSchema } from './common.js';

export const CuaDriverStatusSchema = z
  .object({
    available: z.boolean(),
    running: z.boolean(),
    version: z.string().optional(),
    platform: PlatformSchema.or(z.string()),
    machineId: z.string().optional(),
    activeDisplayId: z.string().nullable().optional(),
    activeWindowId: z.string().nullable().optional(),
    capabilities: z.array(z.string()).default([]),
    error: z.string().nullable().optional(),
    updatedAtMs: z.number().optional(),
  })
  .passthrough();
export type CuaDriverStatus = z.infer<typeof CuaDriverStatusSchema>;

export const CuaDisplayInfoSchema = z
  .object({
    id: z.string().min(1),
    name: z.string().optional(),
    width: z.number().int().positive(),
    height: z.number().int().positive(),
    scaleFactor: z.number().positive().default(1),
    x: z.number().default(0),
    y: z.number().default(0),
    isPrimary: z.boolean().default(false),
  })
  .passthrough();
export type CuaDisplayInfo = z.infer<typeof CuaDisplayInfoSchema>;

export const CuaWindowBoundsSchema = z.object({
  x: z.number(),
  y: z.number(),
  width: z.number().nonnegative(),
  height: z.number().nonnegative(),
});
export type CuaWindowBounds = z.infer<typeof CuaWindowBoundsSchema>;

export const CuaWindowInfoSchema = z
  .object({
    id: z.string().min(1),
    title: z.string().default(''),
    appName: z.string().default(''),
    bundleId: z.string().optional(),
    pid: z.number().int().nonnegative().optional(),
    displayId: z.string().optional(),
    bounds: CuaWindowBoundsSchema,
    isFocused: z.boolean().default(false),
    isMinimized: z.boolean().default(false),
  })
  .passthrough();
export type CuaWindowInfo = z.infer<typeof CuaWindowInfoSchema>;

export const CuaPermissionGrantStateSchema = z.enum([
  'granted',
  'denied',
  'not-determined',
  'unsupported',
]);
export type CuaPermissionGrantState = z.infer<typeof CuaPermissionGrantStateSchema>;

export const CuaPermissionStatusSchema = z
  .object({
    accessibility: CuaPermissionGrantStateSchema.default('not-determined'),
    screenRecording: CuaPermissionGrantStateSchema.default('not-determined'),
    automation: CuaPermissionGrantStateSchema.optional(),
    platform: PlatformSchema.or(z.string()).optional(),
    canPrompt: z.boolean().default(true),
  })
  .passthrough();
export type CuaPermissionStatus = z.infer<typeof CuaPermissionStatusSchema>;

const CuaActionBase = {
  displayId: z.string().optional(),
  windowId: z.string().optional(),
  timeoutMs: z.number().int().positive().optional(),
};

export const CuaActionRequestSchema = z.discriminatedUnion('action', [
  z
    .object({
      ...CuaActionBase,
      action: z.literal('screenshot'),
      format: z.enum(['png', 'jpeg']).optional(),
      quality: z.number().int().min(1).max(100).optional(),
    })
    .passthrough(),
  z
    .object({
      ...CuaActionBase,
      action: z.literal('click'),
      x: z.number(),
      y: z.number(),
      button: z.enum(['left', 'right', 'middle']).optional(),
      clickCount: z.number().int().positive().max(3).optional(),
    })
    .passthrough(),
  z
    .object({
      ...CuaActionBase,
      action: z.literal('move'),
      x: z.number(),
      y: z.number(),
    })
    .passthrough(),
  z
    .object({
      ...CuaActionBase,
      action: z.literal('drag'),
      fromX: z.number(),
      fromY: z.number(),
      toX: z.number(),
      toY: z.number(),
      button: z.enum(['left', 'right']).optional(),
      durationMs: z.number().int().nonnegative().optional(),
    })
    .passthrough(),
  z
    .object({
      ...CuaActionBase,
      action: z.literal('scroll'),
      x: z.number(),
      y: z.number(),
      deltaX: z.number().optional(),
      deltaY: z.number().optional(),
    })
    .passthrough(),
  z
    .object({
      ...CuaActionBase,
      action: z.literal('type'),
      text: z.string(),
      delayMs: z.number().int().nonnegative().optional(),
    })
    .passthrough(),
  z
    .object({
      ...CuaActionBase,
      action: z.literal('key'),
      key: z.string().min(1),
      modifiers: z.array(z.enum(['ctrl', 'alt', 'shift', 'meta', 'cmd'])).optional(),
    })
    .passthrough(),
  z
    .object({
      ...CuaActionBase,
      action: z.literal('hotkey'),
      keys: z.array(z.string().min(1)).min(1),
    })
    .passthrough(),
  z
    .object({
      ...CuaActionBase,
      action: z.literal('focus_window'),
      windowId: z.string().min(1),
    })
    .passthrough(),
  z
    .object({
      ...CuaActionBase,
      action: z.literal('wait'),
      durationMs: z.number().int().nonnegative(),
    })
    .passthrough(),
]);
export type CuaActionRequest = z.infer<typeof CuaActionRequestSchema>;

export const CuaActionResultSchema = z
  .object({
    ok: z.boolean(),
    action: z.string().min(1),
    durationMs: z.number().nonnegative().optional(),
    screenshotBase64: z.string().optional(),
    mimeType: z.string().optional(),
    width: z.number().int().positive().optional(),
    height: z.number().int().positive().optional(),
    error: z.string().nullable().optional(),
    metadata: z.record(z.string(), z.unknown()).optional(),
  })
  .passthrough();
export type CuaActionResult = z.infer<typeof CuaActionResultSchema>;

export const RegisteredDesktopComputerSchema = z
  .object({
    id: z.string().min(1),
    label: z.string().min(1),
    hostname: z.string().optional(),
    platform: PlatformSchema.or(z.string()),
    arch: z.string().optional(),
    connected: z.boolean(),
    cuaReady: z.boolean().default(false),
    displays: z.array(CuaDisplayInfoSchema).default([]),
    permissions: CuaPermissionStatusSchema.optional(),
    capabilities: z.array(z.string()).default([]),
    localToolPermission: LocalToolPermissionSchema.optional(),
    lastSeenAtMs: z.number().optional(),
  })
  .passthrough();
export type RegisteredDesktopComputer = z.infer<typeof RegisteredDesktopComputerSchema>;
