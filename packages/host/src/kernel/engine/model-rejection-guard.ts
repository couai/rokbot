/**
 * Process-level guard for contained unhandled model-stream rejections.
 * Never swallows unrelated defects; never prints provider text or credentials.
 *
 * Ported from `host/runtime/model-rejection-guard.mjs`.
 */

function modelFailureDetails(
  reason: unknown,
): { name: string; status?: number | null; code?: string } | undefined {
  let current: unknown = reason;
  for (let depth = 0; current && depth < 5; depth++) {
    if (typeof current === 'object') {
      const rec = current as { name?: unknown; status?: unknown; code?: unknown; cause?: unknown };
      if (rec.name === 'ProviderError' || rec.name === 'ModelRequestError') {
        return {
          name: rec.name,
          ...(typeof rec.status === 'number' || rec.status === null ? { status: rec.status } : {}),
          ...(typeof rec.code === 'string' ? { code: rec.code } : {}),
        };
      }
      current = rec.cause;
    } else {
      break;
    }
  }
  return undefined;
}

export function isContainedModelRejection(reason: unknown): boolean {
  return modelFailureDetails(reason) !== undefined;
}

export function installModelRejectionGuard(
  target: Pick<NodeJS.Process, 'on'> = process,
  log: (line: string) => void = (line) => console.error(line),
): void {
  target.on('unhandledRejection', (reason: unknown) => {
    const failure = modelFailureDetails(reason);
    if (failure) {
      log(`[host-native] contained unhandled model rejection ${JSON.stringify(failure)}`);
      return;
    }
    // Preserve default crash semantics for unrelated defects.
    throw reason;
  });
}
