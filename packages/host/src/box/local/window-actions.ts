import { BoxdError } from '../boxd-types.js';
import { MODIFIER_KEYS, type HostOsAction } from '../host-os-drivers.js';

function finiteNumber(value: unknown, field: string, fallback = 0): number {
  if (value === undefined || value === null) return fallback;
  if (typeof value === 'boolean' || (typeof value === 'string' && value.trim() === '')) {
    throw new BoxdError(400, 'bad_request', `${field} must be a finite number`);
  }
  const num = Number(value);
  if (!Number.isFinite(num)) {
    throw new BoxdError(400, 'bad_request', `${field} must be a finite number`);
  }
  return num;
}

export function mouseAction(route: string, body: Record<string, unknown>): HostOsAction | undefined {
  if (route === '/v1/mouse/move') {
    return {
      type: 'mouseMove',
      x: finiteNumber(body.x, 'x'),
      y: finiteNumber(body.y, 'y'),
    };
  }
  if (route === '/v1/mouse/click' || route === '/v1/mouse/double') {
    const button = body.button === 'right' ? 'right' : body.button === 'middle' ? 'middle' : 'left';
    const rawCount = route === '/v1/mouse/double' ? 2 : finiteNumber(body.count ?? body.clickCount, 'count', 1);
    const clickCount: 1 | 2 | 3 = rawCount >= 3 ? 3 : rawCount === 2 ? 2 : 1;
    return {
      type: 'mouseClick',
      x: finiteNumber(body.x, 'x'),
      y: finiteNumber(body.y, 'y'),
      button,
      clickCount,
    };
  }
  if (route === '/v1/mouse/drag') {
    const button = body.button === 'right' ? 'right' : 'left';
    const durationMs = finiteNumber(body.durationMs, 'durationMs', 250);
    return {
      type: 'mouseDrag',
      fromX: finiteNumber(body.fromX, 'fromX'),
      fromY: finiteNumber(body.fromY, 'fromY'),
      toX: finiteNumber(body.toX, 'toX'),
      toY: finiteNumber(body.toY, 'toY'),
      button,
      durationMs,
    };
  }
  if (route === '/v1/mouse/scroll') {
    return {
      type: 'mouseScroll',
      x: finiteNumber(body.x, 'x'),
      y: finiteNumber(body.y, 'y'),
      deltaX: finiteNumber(body.dx ?? body.deltaX, 'deltaX'),
      deltaY: finiteNumber(body.dy ?? body.deltaY, 'deltaY'),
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
