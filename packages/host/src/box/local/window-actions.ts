import { BoxdError } from '../boxd-types.js';
import { MODIFIER_KEYS, type HostOsAction } from '../host-os-drivers.js';

export function mouseAction(route: string, body: Record<string, unknown>): HostOsAction | undefined {
  if (route === '/v1/mouse/move') {
    return {
      type: 'mouseMove',
      x: Number(body.x ?? 0),
      y: Number(body.y ?? 0),
    };
  }
  if (route === '/v1/mouse/click' || route === '/v1/mouse/double') {
    const button = body.button === 'right' ? 'right' : body.button === 'middle' ? 'middle' : 'left';
    const rawCount = route === '/v1/mouse/double' ? 2 : Number(body.count ?? body.clickCount ?? 1);
    const clickCount: 1 | 2 | 3 = rawCount >= 3 ? 3 : rawCount === 2 ? 2 : 1;
    return {
      type: 'mouseClick',
      x: Number(body.x ?? 0),
      y: Number(body.y ?? 0),
      button,
      clickCount,
    };
  }
  if (route === '/v1/mouse/drag') {
    const button = body.button === 'right' ? 'right' : 'left';
    const durationMs =
      typeof body.durationMs === 'number' && Number.isFinite(body.durationMs) ? body.durationMs : 250;
    return {
      type: 'mouseDrag',
      fromX: Number(body.fromX ?? 0),
      fromY: Number(body.fromY ?? 0),
      toX: Number(body.toX ?? 0),
      toY: Number(body.toY ?? 0),
      button,
      durationMs,
    };
  }
  if (route === '/v1/mouse/scroll') {
    return {
      type: 'mouseScroll',
      x: Number(body.x ?? 0),
      y: Number(body.y ?? 0),
      deltaX: Number(body.dx ?? body.deltaX ?? 0),
      deltaY: Number(body.dy ?? body.deltaY ?? 0),
    };
  }
}

export function keySequence(body: Record<string, unknown>) {
  const keys = Array.isArray(body.keys) ? body.keys.map(String).filter(Boolean) : [String(body.keys ?? '')].filter(Boolean);
  if (keys.length === 0) {
    throw new BoxdError(400, 'bad_request', 'keys is required');
  }
  const hasModifierPrefix = keys.length > 1 && keys.slice(0, -1).every((k) => MODIFIER_KEYS.has(k.trim().toLowerCase()));
  return { keys, hasModifierPrefix };
}
