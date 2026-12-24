export type IpcResultEnvelope<T> =
  | { ok: true; value: T }
  | { ok: false; error: { status: number; message: string; body?: unknown } };

export function serializeRpcFailure(err: unknown): IpcResultEnvelope<never> {
  const e = err as { status?: unknown; message?: unknown; body?: unknown } | null | undefined;
  const status = typeof e?.status === 'number' ? e.status : 500;
  const message =
    err instanceof Error
      ? err.message
      : typeof e?.message === 'string' && e.message
        ? e.message
        : String(err ?? 'Unknown error');
  const out: { status: number; message: string; body?: unknown } = { status, message };
  if (e && e.body !== undefined) {
    out.body = e.body;
  }
  return { ok: false, error: out };
}

export function unwrapIpcEnvelope<T>(raw: unknown): T {
  if (raw && typeof raw === 'object' && 'ok' in raw) {
    const env = raw as IpcResultEnvelope<T>;
    if (env.ok === true && 'value' in env) {
      return env.value;
    }
    if (env.ok === false && env.error) {
      const err = new Error(env.error.message || 'Host RPC failed') as Error & {
        status?: number;
        body?: unknown;
      };
      if (typeof env.error.status === 'number') err.status = env.error.status;
      if (env.error.body !== undefined) err.body = env.error.body;
      throw err;
    }
  }
  return raw as T;
}
