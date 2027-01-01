import type { BoxManager } from '../../box/client.js';
import { badRequest, optNum, optStr, str } from '../../util/http.js';
import { uuid } from '../../util/ids.js';
import type { RpcCall } from './context.js';

type BoxCall = RpcCall<{ boxManager: BoxManager }>;

export function getForeverBoxStatus({ deps, method, args, auth }: BoxCall): unknown {
  const id = optStr(args, 'id', method) ?? optStr(args, 'agentId', method);
  if (!id) throw badRequest(`${method}: args.id: must be string`);
  deps.auth.assertAgentAccess(auth, id);
  return deps.boxManager.getStatus(id, { userId: auth.user.id, deviceId: auth.device?.id });
}

export async function ensureForeverBox({ deps, method, args, auth }: BoxCall): Promise<unknown> {
  const id = optStr(args, 'id', method) ?? optStr(args, 'agentId', method);
  if (!id) throw badRequest(`${method}: args.id: must be string`);
  deps.auth.assertAgentAccess(auth, id);
  const st = await deps.boxManager.ensureBox(id, { userId: auth.user.id, deviceId: auth.device?.id });
  deps.bus.publish('forever-box', st, { ownerUserId: auth.user.id, agentId: id });
  return st;
}

export function handBackForeverBox({ deps, method, args, auth }: BoxCall): unknown {
  const id = optStr(args, 'id', method) ?? optStr(args, 'agentId', method);
  if (!id) throw badRequest(`${method}: args.id: must be string`);
  deps.auth.assertAgentAccess(auth, id);
  deps.boxManager.setHandoff(id, null);
  deps.boxManager.setScreenSeat(id, 'agent');
  deps.db.updateAgentFields(id, { awaitingUserResponse: null });
  deps.bus.publish('forever-box', { agentId: id, handoff: null, screenSeat: 'agent' }, { ownerUserId: auth.user.id, agentId: id });
  const resumeMessage = optStr(args, 'message', method);
  if (resumeMessage && resumeMessage.trim()) {
    deps.kernel.sendPrompt({
      agentId: id,
      userId: auth.user.id,
      clientNonce: uuid(),
      prompt: resumeMessage.trim(),
      recordHabit: false,
    });
  }
  return { ok: true, agentId: id, screenSeat: 'agent' };
}

export function setScreenSeat({ deps, method, args, auth }: BoxCall): unknown {
  const id = optStr(args, 'agentId', method) ?? str(args, 'id', method, { min: 1 });
  deps.auth.assertAgentAccess(auth, id);
  const rawSeat = optStr(args, 'seat', method) ?? optStr(args, 'mode', method) ?? 'agent';
  const seat = rawSeat === 'user' || rawSeat === 'shared' ? rawSeat : 'agent';
  deps.boxManager.setScreenSeat(id, seat);
  deps.bus.publish('forever-box', { agentId: id, screenSeat: seat }, { ownerUserId: auth.user.id, agentId: id });
  return { ok: true, agentId: id, screenSeat: seat };
}

export function getScreenSeat({ deps, method, args, auth }: BoxCall): unknown {
  const id = optStr(args, 'agentId', method) ?? str(args, 'id', method, { min: 1 });
  deps.auth.assertAgentAccess(auth, id);
  return { ok: true, agentId: id, screenSeat: deps.boxManager.getScreenSeat(id) };
}

export async function getBoxRuntimeInfo({ deps, method, args, auth }: BoxCall): Promise<unknown> {
  const id = optStr(args, 'agentId', method) ?? str(args, 'id', method, { min: 1 });
  deps.auth.assertAgentAccess(auth, id);
  const st = await deps.boxManager.getStatus(id);
  return {
    ok: true,
    agentId: id,
    state: st.state,
    screenSeat: deps.boxManager.getScreenSeat(id),
    hostVersion: st.hostVersion,
    windows: st.windows,
  };
}

export async function listBoxWindows({ deps, method, args, auth }: BoxCall): Promise<unknown> {
  const id = optStr(args, 'agentId', method) ?? str(args, 'id', method, { min: 1 });
  deps.auth.assertAgentAccess(auth, id);
  const client = deps.boxManager.currentClientForOperation(
    await deps.boxManager.ensureClientForAgent(id, auth.user.id), id, auth.user.id,
  );
  if (client) {
    try {
      const winRes = await client.listWindows();
      if (Array.isArray(winRes.windows)) {
        return { ok: true, agentId: id, windows: winRes.windows };
      }
    } catch {
      // fall through to status summary
    }
  }
  const st = await deps.boxManager.getStatus(id);
  return { ok: true, agentId: id, windows: st.windows };
}

export async function focusBoxWindow({ deps, method, args, auth }: BoxCall): Promise<unknown> {
  const id = optStr(args, 'agentId', method) ?? str(args, 'id', method, { min: 1 });
  deps.auth.assertAgentAccess(auth, id);
  const windowId = optStr(args, 'windowId', method) ?? String(optNum(args, 'windowIndex', method) ?? 1);
  const client = deps.boxManager.currentClientForOperation(
    await deps.boxManager.ensureClientForAgent(id, auth.user.id), id, auth.user.id,
  );
  let focused = false;
  if (client) {
    try {
      const res = await client.focusWindow(windowId);
      focused = res.ok !== false;
    } catch {
      focused = false;
    }
  }
  return { ok: true, agentId: id, focusedWindowId: windowId, focused };
}

export async function resizeBoxViewport({ deps, method, args, auth }: BoxCall): Promise<unknown> {
  const id = optStr(args, 'agentId', method) ?? str(args, 'id', method, { min: 1 });
  deps.auth.assertAgentAccess(auth, id);
  const rawWidth = optNum(args, 'width', method) ?? 1280;
  const rawHeight = optNum(args, 'height', method) ?? 800;
  if (!Number.isFinite(rawWidth) || !Number.isFinite(rawHeight)) {
    throw badRequest(`${method}: width and height must be finite numbers`);
  }
  const width = Math.max(320, Math.min(3840, Math.round(rawWidth)));
  const height = Math.max(240, Math.min(2160, Math.round(rawHeight)));
  const client = deps.boxManager.currentClientForOperation(
    await deps.boxManager.ensureClientForAgent(id, auth.user.id), id, auth.user.id,
  );
  let applied = false;
  if (client) {
    try {
      const info = await client.screenInfo();
      const disp = typeof info?.display === 'string' && info.display.trim() ? info.display.trim() : ':1';
      const execRes = await client.exec({
        cmd: ['sh', '-c', `xrandr --fb ${width}x${height} >/dev/null 2>&1 || true`],
        env: { DISPLAY: disp },
      });
      applied = execRes.exitCode === 0;
    } catch {
      applied = false;
    }
  }
  return { ok: true, agentId: id, width, height, applied };
}

export async function resetForeverBox({ deps, method, args, auth }: BoxCall): Promise<unknown> {
  const id = optStr(args, 'agentId', method) ?? str(args, 'id', method, { min: 1 });
  deps.auth.assertAgentAccess(auth, id);
  deps.boxManager.setHandoff(id, null);
  deps.boxManager.setScreenSeat(id, 'agent');
  const st = await deps.boxManager.ensureBox(id, { userId: auth.user.id, deviceId: auth.device?.id });
  return { ok: true, status: st };
}
