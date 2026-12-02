/**
 * Box provider contract.
 *
 * A "box" is the computer the Host executes on. Today it is the sibling container declared in
 * release/compose.yaml, so nothing ever creates or stops it: compose does. A cloud box (Instabox)
 * is a machine outside that deployment, and the Host has to ask for it to be up, keep it, and let
 * it go. This module is the seam: the Host keeps talking the same Exec/window/noVNC protocol, and
 * a provider is responsible only for making the endpoint behind that protocol exist.
 *
 * The default provider (`local`) preserves today's behaviour exactly: the box is managed by
 * compose, health checks still happen where they always did, and every lifecycle verb is refused.
 */

/** @typedef {'running'|'starting'|'suspended'|'stopped'|'unknown'} BoxState */

export const BOX_STATES = Object.freeze(['running', 'starting', 'suspended', 'stopped', 'unknown']);

/** The single state vocabulary a provider maps its own lifecycle words onto. */
export function normalizeBoxState(raw) {
  const value = String(raw ?? '').trim().toLowerCase();
  if (value === 'running' || value === 'ready') return 'running';
  if (value === 'suspended' || value === 'paused' || value === 'sleeping') return 'suspended';
  if (value === 'stopped' || value === 'terminated' || value === 'archived') return 'stopped';
  if (['starting', 'creating', 'resuming', 'restoring', 'pending', 'waking', 'stopping'].includes(value)) return 'starting';
  return 'unknown';
}

export class BoxProviderError extends Error {
  constructor(code, message, { status, retryable = false, cause, detail } = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'BoxProviderError';
    this.code = code;
    this.status = status;
    this.retryable = retryable;
    if (detail !== undefined) this.detail = detail;
  }
}

export const BOX_PROVIDER_CODES = Object.freeze({
  API_KEY_MISSING: 'E_INSTABOX_API_KEY_MISSING',
  UNAUTHORIZED: 'E_INSTABOX_UNAUTHORIZED',
  MACHINE_NOT_FOUND: 'E_MACHINE_NOT_FOUND',
  MACHINE_BUSY: 'E_MACHINE_BUSY',
  TIMEOUT: 'E_TIMEOUT',
  NETWORK: 'E_NETWORK',
  REMOTE_EXIT: 'E_REMOTE_EXIT',
  IMAGE_PULL: 'E_IMAGE_PULL',
  UNSUPPORTED: 'E_UNSUPPORTED',
  BAD_RESPONSE: 'E_BAD_RESPONSE',
});

function unsupported(verb) {
  return new BoxProviderError(BOX_PROVIDER_CODES.UNSUPPORTED,
    `The local box provider is managed by docker compose and does not support ${verb}`);
}

/**
 * The box this deployment has always had: a compose service beside the Host. Every method is a
 * no-op or a refusal, so enabling the provider layer changes nothing unless a cloud provider is
 * selected explicitly.
 */
export class LocalBoxProvider {
  constructor(env = process.env) {
    this.env = env;
    this.host = (env.ROKBOT_BOX_HOST ?? env.GROKBOT_BOX_HOST ?? '').trim();
  }
  id() { return 'local'; }
  describe() { return { kind: 'local', host: this.host || null }; }
  async status() { return { state: this.host ? 'running' : 'unknown', endpoint: null }; }
  async ensureRunning() {
    return { state: this.host ? 'running' : 'unknown', endpoint: null, boxToken: this.env.ROKBOT_BOX_TOKEN ?? null, managed: 'compose' };
  }
  async ensureBox() { throw unsupported('ensureBox'); }
  async exec() { throw unsupported('exec'); }
  async suspend() { throw unsupported('suspend'); }
  async destroy() { throw unsupported('destroy'); }
  async close() {}
}

/**
 * Pick the provider the deployment asks for. Unknown values fail closed instead of silently
 * falling back to the local box, because a typo must not quietly run someone's work on the
 * wrong machine.
 */
export function createBoxProvider(env = process.env, deps = {}) {
  const requested = String(env.ROKBOT_BOX_PROVIDER ?? env.GROKBOT_BOX_PROVIDER ?? 'local').trim().toLowerCase();
  if (requested === '' || requested === 'local' || requested === 'compose') return new LocalBoxProvider(env);
  if (requested === 'instabox') {
    // Imported lazily so a deployment that never selects Instabox does not load its module.
    return deps.instabox
      ? deps.instabox(env)
      : import('./instabox-provider.mjs').then(module => module.createInstaboxProvider(env));
  }
  throw new BoxProviderError(BOX_PROVIDER_CODES.UNSUPPORTED, `Unknown ROKBOT_BOX_PROVIDER: ${requested}`);
}

/** Resolve to the provider either way: a sync local provider or a lazily imported cloud one. */
export async function resolveBoxProvider(env = process.env, deps = {}) {
  return await createBoxProvider(env, deps);
}
