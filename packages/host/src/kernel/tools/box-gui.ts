import { stat } from 'node:fs/promises';
import { BoxdClient, type BoxClientLike } from '../../box/client.js';
import { compactUiTreePayload } from '../../box/compact-ui-tree.js';
import { HostLocalBoxClient } from '../../box/host-local-box.js';
import { sha256Hex } from '../../util/ids.js';
import { assertSafeFetchUrl, type DnsLookupFn } from '../../util/ssrf.js';
import { createBrowserDnsLookup, validateBrowserUrl } from '../box-browser.js';
import { resolveNormalizedCoordinates } from '../computer-tools.js';
import type { ToolExecutionResult, ToolRunnerAccess } from './types.js';

type ScreenAttachment = NonNullable<ToolExecutionResult['imageAttachment']>;
type ScreenFrame = { bytes: Buffer; contentType: string; width: number; height: number };
const MAX_SCREEN_SCOPES = 128;
// A runner owns one Host's attachment store. Keep only the most recent
// digest and attachment per scope, never the image or its base64 payload.
const lastScreens = new WeakMap<ToolRunnerAccess, Map<string, { digest: string; att: ScreenAttachment }>>();

export async function saveScreenAttachment(
  runner: ToolRunnerAccess,
  convId: string,
  userId: string,
  scope: string[],
  fileName: string,
  shot: ScreenFrame,
  caption?: string,
  // Only the in-process Host executor can supply the precomputed digest.
  hostDigest?: string,
) {
  let cache = lastScreens.get(runner);
  if (!cache) {
    cache = new Map();
    lastScreens.set(runner, cache);
  }
  const key = JSON.stringify([userId, convId, ...scope]);
  const digest = hostDigest ?? sha256Hex(shot.bytes);
  const screenHash = digest.slice(0, 16);
  const previous = cache.get(key);
  if (
    previous?.digest === digest &&
    previous.att.mimeType === shot.contentType &&
    previous.att.width === shot.width &&
    previous.att.height === shot.height &&
    (await stat(previous.att.path).catch(() => null))?.size === shot.bytes.length
  ) {
    return { att: { ...previous.att, fileName, caption }, screenHash, screenUnchanged: true };
  }
  const att = await runner.saveImageAttachment(
    convId, userId, fileName, shot.bytes, shot.contentType, shot.width, shot.height, caption,
  );
  cache.delete(key);
  cache.set(key, { digest, att });
  if (cache.size > MAX_SCREEN_SCOPES) cache.delete(cache.keys().next().value!);
  return { att, screenHash };
}

function boxSettleMs(value: unknown, action: string): number {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return Math.min(3000, Math.max(0, Math.round(value)));
  }
  return action === 'move' || action === 'wait' ? 0 : 120;
}

export interface BoxGuiExecOptions {
  allowLocalhost?: boolean;
  lookupFn?: DnsLookupFn;
}

export async function executeBoxGuiAction(
  runner: ToolRunnerAccess,
  client: BoxClientLike,
  args: Record<string, unknown>,
  convId?: string,
  userId?: string,
  opts?: BoxGuiExecOptions,
): Promise<ToolExecutionResult> {
  if (convId && runner.boxManager.getScreenSeat(convId) === 'user') {
    return {
      output: {
        error: 'Screen control is currently held by the user (screenSeat=user). Wait for handBackForeverBox before performing GUI actions.',
      },
      isError: true,
    };
  }

  const buildBoxVisionResult = async (
    outputObj: Record<string, unknown>,
    shotData: ScreenFrame & { logicalWidth?: number; logicalHeight?: number },
    isError = false,
  ): Promise<ToolExecutionResult> => {
    if (!convId || !userId) {
      return { output: outputObj, isError };
    }
    const ext = shotData.contentType.includes('jpeg') ? 'jpg' : 'png';
    const { att, ...fingerprint } = await saveScreenAttachment(
      runner, convId, userId, ['box'], `box-gui-action.${ext}`, shotData,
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
        ...fingerprint,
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

    const settleMs = boxSettleMs(args.settleMs, String(normalizedSteps.at(-1)!.action));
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
        const { screenshotBase64: _drop, dataUrl: _dropUrl, ...cleanBatch } = batchRes;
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
    for (let i = 0; i < normalizedSteps.length; i++) {
      const st = normalizedSteps[i]!;
      const act = String(st.action ?? '');
      try {
        if (act === 'wait') {
          const dur = Math.min(10_000, Math.max(0, Math.round(Number(st.durationMs ?? 250))));
          await new Promise<void>((r) => {
            const t = setTimeout(r, dur);
            t.unref?.();
          });
          stepResults.push({ index: i, action: act, ok: true });
        } else {
          const res = await runner.executeBoxGuiAction(client, { ...st, captureAfter: false }, convId, userId);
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
    if (allOk && captureAfter && settleMs > 0) {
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
    const settleMs = boxSettleMs(args.settleMs, action);
    if (settleMs > 0) {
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
        output: compactUiTreePayload(await client.windowAction('/v1/ui_tree', {
          ...(typeof args.maxDepth === 'number' ? { maxDepth: args.maxDepth } : {}),
          ...(typeof args.maxNodes === 'number' ? { maxNodes: args.maxNodes } : {}),
        })),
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
      const allowLocalhost = Boolean(opts?.allowLocalhost);
      let parsed: URL;
      try {
        const validated = validateBrowserUrl(rawUrl, { allowLocalhost });
        parsed = new URL(validated);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          return { output: { error: 'open_url requires an http:// or https:// URL' }, isError: true };
        }
        parsed = await assertSafeFetchUrl(validated, allowLocalhost, opts?.lookupFn ?? createBrowserDnsLookup());
      } catch (err) {
        return {
          output: { error: err instanceof Error ? err.message : `Invalid URL: ${rawUrl}` },
          isError: true,
        };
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
