/**
 * Instabox cloud box provider.
 *
 * Instabox runs Linux machines with docker, reachable only through its HTTP API
 * (https://api.instabox.sh) plus per-port HTTPS URLs. A RokBot box is therefore a machine plus the
 * execution gateway (release/Dockerfile.execution) and box container (release/compose.execution.yaml)
 * running inside it, with the gateway's port published as https://<port>-<sandbox>.instabox.tech.
 *
 * This module owns everything that is Instabox-specific: authentication, retries, lifecycle, state
 * mapping and secret redaction. It never provisions anything unless asked to; ensureRunning only
 * resumes a machine that already exists.
 *
 * Credentials come from the environment only (INSTABOX_API_KEY). Nothing here writes the key to
 * disk, logs it, or puts it in an error message.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { BOX_PROVIDER_CODES, BoxProviderError, normalizeBoxState } from './box-provider.mjs';
import {
  INSTABOX_DEFAULT_BOX_IMAGE,
  INSTABOX_DEFAULT_SPEC,
  INSTABOX_DEFAULT_TEMPLATE_ID,
  INSTABOX_EDGE_COOKIE_NAME,
  INSTABOX_HOST_DIRECT_DESKTOP_PORT,
  INSTABOX_HOST_DIRECT_GATEWAY_PORT,
  INSTABOX_HOST_DIRECT_TEMPLATE,
  INSTABOX_MASKED_UNITS,
  INSTABOX_PREFERRED_SNAPSHOTS,
  INSTABOX_ROOTFS_TAR_EXCLUDES,
  INSTABOX_ROOTFS_TIGHT_DISK_KIB,
  packGatewayBundle,
  renderContainerRuntimeRelocationSteps,
  renderGatewayEnv,
  renderHostDirectInstallScript,
  renderHostPreUnpackSlimSteps,
  renderRokbotBoxService,
  renderRokbotGatewayService,
  renderRokbotGuardNft,
  renderRokbotGuardService,
  renderRootSlimSteps,
} from './instabox-template.mjs';

export {
  INSTABOX_DEFAULT_BOX_IMAGE,
  INSTABOX_DEFAULT_SPEC,
  INSTABOX_DEFAULT_TEMPLATE_ID,
  INSTABOX_EDGE_COOKIE_NAME,
  INSTABOX_HOST_DIRECT_DESKTOP_PORT,
  INSTABOX_HOST_DIRECT_GATEWAY_PORT,
  INSTABOX_HOST_DIRECT_TEMPLATE,
  INSTABOX_MASKED_UNITS,
  INSTABOX_PREFERRED_SNAPSHOTS,
  INSTABOX_ROOTFS_TAR_EXCLUDES,
  INSTABOX_ROOTFS_TIGHT_DISK_KIB,
  packGatewayBundle,
  renderContainerRuntimeRelocationSteps,
  renderGatewayEnv,
  renderHostDirectInstallScript,
  renderHostPreUnpackSlimSteps,
  renderRokbotBoxService,
  renderRokbotGatewayService,
  renderRokbotGuardNft,
  renderRokbotGuardService,
  renderRootSlimSteps,
};

export const INSTABOX_DEFAULT_BASE_URL = 'https://api.instabox.sh';
export const INSTABOX_DEFAULT_GATEWAY_PORT = 8443;

/** Retryable transport failures: the connection never produced a usable answer. */
const NETWORK_CODES = new Set(['ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'ETIMEDOUT', 'EAI_AGAIN', 'ENOTFOUND', 'ECONNABORTED', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT']);

/** Replace anything that looks like a credential before it can reach a log line or an error. */
export function redact(value, secrets = []) {
  let out = String(value ?? '')
    .replace(/\b(ibk|ibp)_[A-Za-z0-9_-]{8,}/g, '$1_<redacted>')
    .replace(/\bBearer\s+[A-Za-z0-9._-]{8,}/gi, 'Bearer <redacted>')
    .replace(/__Host-instabox_port_auth=[^\s;,'"]+/g, '__Host-instabox_port_auth=<redacted>')
    .replace(/\bROKBOT_NODE_TOKEN=[^\s'"]+/g, 'ROKBOT_NODE_TOKEN=<redacted>')
    .replace(/([?&]_token=)[^\s&'"]+/g, '$1<redacted>');
  for (const secret of secrets ?? []) {
    const token = String(secret ?? '');
    if (token.length >= 8) out = out.replaceAll(token, '<redacted>');
  }
  return out;
}

function sanitizeError(error, secrets = []) {
  if (!error) return error;
  const message = redact(error.message ?? error, secrets);
  if (error instanceof BoxProviderError) {
    const cleaned = new BoxProviderError(error.code, message, {
      status: error.status,
      retryable: error.retryable,
      detail: error.detail,
    });
    if (error.stdout !== undefined) cleaned.stdout = redact(error.stdout, secrets);
    if (error.stderr !== undefined) cleaned.stderr = redact(error.stderr, secrets);
    return cleaned;
  }
  const cleaned = new Error(message);
  if (error.code) cleaned.code = error.code;
  if (error.status) cleaned.status = error.status;
  return cleaned;
}

function normalizeMachineName(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return `rokbot-box-${randomBytes(3).toString('hex')}`;
  }
  const value = String(raw).trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(value)) {
    throw new BoxProviderError(BOX_PROVIDER_CODES.BAD_RESPONSE,
      'Instabox machine name must be 1-63 lowercase letters, digits or hyphens starting with a letter or digit');
  }
  return value;
}

function normalizeSpec(spec) {
  if (spec === null) return null;
  const input = { ...INSTABOX_DEFAULT_SPEC, ...(spec ?? {}) };
  const fields = ['vcpus', 'memMiB', 'rootDiskGiB', 'persistentDiskGiB'];
  const out = {};
  for (const field of fields) {
    if (input[field] === undefined || input[field] === null) continue;
    const value = Number(input[field]);
    if (!Number.isInteger(value) || value <= 0) {
      throw new BoxProviderError(BOX_PROVIDER_CODES.BAD_RESPONSE, `Instabox spec.${field} must be a positive integer`);
    }
    out[field] = value;
  }
  return out;
}

export function readInstaboxConfig(env = process.env) {
  const apiKey = String(env.INSTABOX_API_KEY ?? '').trim();
  if (!apiKey) {
    throw new BoxProviderError(BOX_PROVIDER_CODES.API_KEY_MISSING,
      'INSTABOX_API_KEY is not set; the Instabox box provider needs it to reach the Instabox API');
  }
  if (!/^ibk_[A-Za-z0-9_-]{16,}$/.test(apiKey)) {
    throw new BoxProviderError(BOX_PROVIDER_CODES.UNAUTHORIZED,
      'INSTABOX_API_KEY is malformed (expected an ibk_ key)');
  }
  const baseUrl = String(env.INSTABOX_BASE_URL ?? INSTABOX_DEFAULT_BASE_URL).trim().replace(/\/+$/, '');
  let parsed; try { parsed = new URL(baseUrl); } catch { parsed = null; }
  if (!parsed || parsed.protocol !== 'https:' || parsed.username || parsed.password) {
    throw new BoxProviderError(BOX_PROVIDER_CODES.BAD_RESPONSE, 'INSTABOX_BASE_URL must be an https URL');
  }
  const machineId = String(env.INSTABOX_MACHINE_ID ?? '').trim();
  if (machineId && !/^(m_[a-z2-7]{26}|[A-Za-z0-9][A-Za-z0-9-]{0,62})$/.test(machineId)) {
    throw new BoxProviderError(BOX_PROVIDER_CODES.BAD_RESPONSE, 'INSTABOX_MACHINE_ID is not a machine id or name');
  }
  const gatewayPort = Number(env.INSTABOX_GATEWAY_PORT ?? INSTABOX_DEFAULT_GATEWAY_PORT);
  if (!Number.isInteger(gatewayPort) || gatewayPort < 1024 || gatewayPort > 65535) {
    throw new BoxProviderError(BOX_PROVIDER_CODES.BAD_RESPONSE, 'INSTABOX_GATEWAY_PORT must be a port between 1024 and 65535');
  }
  return {
    apiKey, baseUrl, machineId: machineId || null, gatewayPort,
    allowDestroy: String(env.INSTABOX_ALLOW_DESTROY ?? '') === '1',
    requestTimeoutMs: clampInt(env.INSTABOX_REQUEST_TIMEOUT_MS, 1_000, 120_000, 30_000),
    readyTimeoutMs: clampInt(env.INSTABOX_READY_TIMEOUT_MS, 5_000, 900_000, 180_000),
    retries: clampInt(env.INSTABOX_RETRIES, 0, 8, 4),
    retryBaseMs: clampInt(env.INSTABOX_RETRY_BASE_MS, 10, 10_000, 250),
    retryMaxMs: clampInt(env.INSTABOX_RETRY_MAX_MS, 100, 60_000, 8_000),
  };
}

function clampInt(raw, min, max, fallback) {
  const value = Number(raw);
  if (raw === undefined || raw === null || raw === '' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

/** Exponential backoff with a little jitter, capped. Exported so tests can pin the schedule. */
export function backoffDelay(attempt, baseMs, maxMs, random = Math.random) {
  const exponential = Math.min(maxMs, baseMs * 2 ** Math.max(0, attempt));
  return Math.round(exponential * (0.5 + random() * 0.5));
}

function isRetryableStatus(status) {
  return status === 408 || status === 425 || status === 429 || status === 500 || status === 502 || status === 503 || status === 504;
}

export class InstaboxClient {
  constructor(config, { fetchImpl = globalThis.fetch, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), random = Math.random } = {}) {
    this.config = config;
    this.fetch = fetchImpl;
    this.sleep = sleep;
    this.random = random;
    this.stats = { requests: 0, retries: 0 };
  }

  url(path) { return `${this.config.baseUrl}${path}`; }

  async request(method, path, { body, headers = {}, retry = true, timeoutMs, signal } = {}) {
    const maxAttempts = retry ? this.config.retries + 1 : 1;
    let lastError;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      if (attempt > 0) {
        this.stats.retries += 1;
        await this.sleep(backoffDelay(attempt - 1, this.config.retryBaseMs, this.config.retryMaxMs, this.random));
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs ?? this.config.requestTimeoutMs);
      const onAbort = () => controller.abort();
      signal?.addEventListener?.('abort', onAbort, { once: true });
      try {
        this.stats.requests += 1;
        const response = await this.fetch(this.url(path), {
          method,
          headers: {
            'X-API-Key': this.config.apiKey,
            accept: 'application/json',
            ...(body === undefined ? {} : { 'content-type': 'application/json' }),
            ...headers,
          },
          body: body === undefined ? undefined : JSON.stringify(body),
          redirect: 'error',
          signal: controller.signal,
        });
        const text = await response.text();
        let payload = null;
        if (text) { try { payload = JSON.parse(text); } catch { payload = null; } }
        if (response.ok) return { status: response.status, payload };
        const error = httpError(response.status, payload, [this.config.apiKey]);
        // 409 operation_conflict is a busy machine, not a bad request: back off and ask again.
        if (retry && isRetryableStatus(response.status)) { lastError = error; continue; }
        throw error;
      } catch (cause) {
        if (cause instanceof BoxProviderError) throw cause;
        const code = cause?.cause?.code ?? cause?.code ?? cause?.name ?? 'UNKNOWN';
        const network = NETWORK_CODES.has(code) || cause?.name === 'AbortError' || cause?.name === 'TimeoutError';
        const error = new BoxProviderError(
          cause?.name === 'AbortError' ? BOX_PROVIDER_CODES.TIMEOUT : (network ? BOX_PROVIDER_CODES.NETWORK : BOX_PROVIDER_CODES.BAD_RESPONSE),
          redact(`${method} ${path} failed: ${cause?.message ?? cause}`, [this.config.apiKey]),
          { retryable: network, cause });
        if (!retry || !error.retryable) throw error;
        lastError = error;
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener?.('abort', onAbort);
      }
    }
    throw lastError ?? new BoxProviderError(BOX_PROVIDER_CODES.NETWORK, `${method} ${path} failed`);
  }
}

function httpError(status, payload, secrets = []) {
  const body = payload?.error ?? payload ?? {};
  const message = redact(body.message ?? `HTTP ${status}`, secrets);
  const requestId = body.requestId ?? null;
  if (status === 401 || status === 403) {
    return new BoxProviderError(BOX_PROVIDER_CODES.UNAUTHORIZED, `Instabox refused the request (${body.code ?? status}): ${message}`,
      { status, detail: { code: body.code ?? null, requestId } });
  }
  if (status === 404) {
    return new BoxProviderError(BOX_PROVIDER_CODES.MACHINE_NOT_FOUND, `Instabox machine not found: ${message}`,
      { status, detail: { code: body.code ?? null, requestId } });
  }
  if (status === 409) {
    const rawRetryAfter = body.retryAfterSeconds;
    const parsedRetryAfter = (rawRetryAfter !== null && rawRetryAfter !== undefined && rawRetryAfter !== '' && typeof rawRetryAfter !== 'boolean')
      ? Number(rawRetryAfter)
      : NaN;
    const retryAfterSeconds = Number.isFinite(parsedRetryAfter) && parsedRetryAfter > 0 ? parsedRetryAfter : null;
    if (body.code === 'machine_cooldown' || retryAfterSeconds !== null) {
      return new BoxProviderError(
        BOX_PROVIDER_CODES.MACHINE_COOLDOWN,
        `Instabox machine is in cooldown: ${message}`,
        { status, retryable: false, detail: { code: body.code ?? null, requestId, retryAfterSeconds } },
      );
    }
    return new BoxProviderError(
      BOX_PROVIDER_CODES.MACHINE_BUSY,
      `Instabox machine is busy: ${message}`,
      { status, retryable: false, detail: { code: body.code ?? null, requestId } },
    );
  }
  return new BoxProviderError(BOX_PROVIDER_CODES.BAD_RESPONSE, `Instabox answered ${status}: ${message}`,
    { status, retryable: isRetryableStatus(status), detail: { code: body.code ?? null, requestId } });
}

/** Parse one machine record into the small shape the provider cares about. */
export function summarizeMachine(machine) {
  if (!machine || typeof machine !== 'object') return null;
  return {
    id: String(machine.id ?? ''),
    name: machine.name ?? null,
    state: machine.state ?? null,
    desiredState: machine.desiredState ?? null,
    ready: machine.runtime?.ready === true,
    operationId: machine.operationId ?? null,
  };
}

function boxStateOf(machine) {
  if (!machine) return 'unknown';
  const state = normalizeBoxState(machine.state);
  if (state === 'running' && machine.ready !== true) return 'starting';
  return state;
}

/**
 * Start a docker pull inside the machine and wait for it, retrying the transport flakes Instabox
 * shows against ghcr ("read: connection reset by peer"). The reason travels back verbatim (last
 * lines of docker's output) so a failure can be reported instead of hidden.
 */
export function imagePullScript(image, { attempts = 3, sleepSeconds = 4, logFile = '/data/rokbot-pull.log' } = {}) {
  const safeImage = String(image);
  if (!/^[a-z0-9][a-z0-9._\-/]*:[A-Za-z0-9._-]+$/i.test(safeImage)) throw new BoxProviderError(BOX_PROVIDER_CODES.BAD_RESPONSE, 'Invalid box image reference');
  return [
    `set -u`,
    `log=${logFile}`,
    `i=0`,
    `while [ $i -lt ${attempts} ]; do`,
    `  i=$((i+1))`,
    `  if docker pull ${safeImage} >"$log" 2>&1; then echo "pulled ${safeImage} on attempt $i"; exit 0; fi`,
    `  echo "attempt $i failed" >>"$log"`,
    `  sleep ${sleepSeconds}`,
    `done`,
    `echo "pull of ${safeImage} failed after ${attempts} attempts" >&2`,
    `tail -n 20 "$log" >&2`,
    `exit 1`,
  ].join('\n');
}

export class InstaboxBoxProvider {
  constructor(config, { client, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), gatewayPath = '/data/rokbot' } = {}) {
    this.config = config;
    this.client = client ?? new InstaboxClient(config, { sleep });
    this.sleep = sleep;
    this.gatewayPath = gatewayPath;
    this.machineCache = null;
  }
  id() { return 'instabox'; }
  describe() { return { kind: 'instabox', machineId: this.config.machineId ?? this.machineCache?.id ?? null, baseUrl: this.config.baseUrl, gatewayPort: this.config.gatewayPort }; }

  requireMachineId() {
    const id = this.config.machineId ?? this.machineCache?.id;
    if (!id) throw new BoxProviderError(BOX_PROVIDER_CODES.MACHINE_NOT_FOUND, 'INSTABOX_MACHINE_ID is not set');
    return id;
  }

  async getMachine(signal) {
    const { payload } = await this.client.request('GET', `/v1/machines/${encodeURIComponent(this.requireMachineId())}`, { signal });
    const machine = summarizeMachine(payload);
    if (!machine?.id) throw new BoxProviderError(BOX_PROVIDER_CODES.BAD_RESPONSE, 'Instabox returned an empty machine record');
    this.machineCache = machine;
    return machine;
  }

  async status(signal) {
    const machine = await this.getMachine(signal);
    return { state: boxStateOf(machine), machine };
  }

  /** Lifecycle calls are asynchronous on Instabox: 202 plus an operation to poll. */
  async lifecycle(verb, idempotencyKey) {
    const id = this.requireMachineId();
    const { status } = await this.client.request('POST', `/v1/machines/${encodeURIComponent(id)}/${verb}`, {
      body: {}, headers: { 'Idempotency-Key': idempotencyKey ?? randomUUID() }, retry: false,
    });
    if (status !== 200 && status !== 201 && status !== 202) {
      throw new BoxProviderError(BOX_PROVIDER_CODES.BAD_RESPONSE, `Instabox ${verb} answered ${status}`);
    }
  }

  async waitUntilRunning({ signal, timeoutMs = this.config.readyTimeoutMs } = {}) {
    const deadline = Date.now() + timeoutMs;
    let delay = 500;
    for (;;) {
      const machine = await this.getMachine(signal);
      const state = boxStateOf(machine);
      if (state === 'running') return machine;
      if (state === 'stopped' || state === 'unknown') {
        throw new BoxProviderError(BOX_PROVIDER_CODES.MACHINE_NOT_FOUND, `Instabox machine is ${state} while waiting for it to run`);
      }
      if (Date.now() >= deadline) {
        throw new BoxProviderError(BOX_PROVIDER_CODES.TIMEOUT, `Instabox machine did not become ready within ${Math.round(timeoutMs / 1000)}s (last state: ${state})`, { retryable: true });
      }
      await this.sleep(delay);
      delay = Math.min(5_000, Math.round(delay * 1.5));
    }
  }

  async listSnapshots({ signal } = {}) {
    const { payload } = await this.client.request('GET', '/v1/snapshots', { signal });
    return Array.isArray(payload?.snapshots) ? payload.snapshots : [];
  }

  async listTemplates({ signal } = {}) {
    const { payload } = await this.client.request('GET', '/v1/templates', { signal });
    return Array.isArray(payload?.templates) ? payload.templates : [];
  }

  async listMachines({ signal } = {}) {
    const { payload } = await this.client.request('GET', '/v1/machines', { signal });
    const machines = Array.isArray(payload?.machines) ? payload.machines : [];
    return machines.map(summarizeMachine).filter(Boolean);
  }

  /**
   * Pick the best snapshot or template for creating a RokBot host-direct machine.
   * Prefers ready pre-baked snapshots (box-native-root-v2-slim -> box-native-root-v1 -> box-7891cb0),
   * falling back to the default `agent-browser` template when none are ready or readable.
   */
  async selectTemplateOrSnapshot({
    snapshotId,
    templateId,
    templateVersion,
    preferredSnapshots = INSTABOX_PREFERRED_SNAPSHOTS,
    signal,
  } = {}) {
    if (snapshotId && templateId) {
      throw new BoxProviderError(BOX_PROVIDER_CODES.BAD_RESPONSE, 'Provide at most one of snapshotId or templateId');
    }
    if (templateId) {
      return {
        kind: 'template',
        templateId: String(templateId).trim(),
        ...(templateVersion ? { templateVersion: String(templateVersion).trim() } : {}),
      };
    }
    if (snapshotId) {
      const target = String(snapshotId).trim();
      if (/^sn_[a-z2-7]{26}$/.test(target)) {
        return { kind: 'snapshot', snapshotId: target, snapshotName: null, defaultSpec: null, sizeLocked: false };
      }
      const snapshots = await this.listSnapshots({ signal });
      const byName = snapshots.find(item => item?.name === target && item?.status === 'ready');
      if (!byName?.id) {
        throw new BoxProviderError(BOX_PROVIDER_CODES.MACHINE_NOT_FOUND, `Ready Instabox snapshot not found: ${target}`);
      }
      return {
        kind: 'snapshot',
        snapshotId: byName.id,
        snapshotName: byName.name ?? null,
        defaultSpec: byName.defaultSpec ?? null,
        sizeLocked: byName.sizeLocked === true,
      };
    }
    let snapshots = [];
    try {
      snapshots = await this.listSnapshots({ signal });
    } catch (error) {
      // Keys without `images:read` can still create machines from the default template.
      if (error?.code !== BOX_PROVIDER_CODES.UNAUTHORIZED) throw error;
    }
    for (const preferred of preferredSnapshots ?? []) {
      const ready = snapshots.find(item =>
        (item?.name === preferred || item?.id === preferred) && item?.status === 'ready' && item?.id);
      if (ready) {
        return {
          kind: 'snapshot',
          snapshotId: ready.id,
          snapshotName: ready.name ?? null,
          defaultSpec: ready.defaultSpec ?? null,
          sizeLocked: ready.sizeLocked === true,
        };
      }
    }
    return { kind: 'template', templateId: INSTABOX_DEFAULT_TEMPLATE_ID };
  }

  /**
   * Create a new Instabox machine from a snapshot or template with the requested spec.
   * Sets this provider's active machineId to the created machine so subsequent calls target it.
   */
  async createMachine({
    name,
    snapshotId,
    templateId,
    templateVersion,
    spec,
    desiredState = 'running',
    metadata,
    signal,
    idempotencyKey,
  } = {}) {
    if (snapshotId && templateId) {
      throw new BoxProviderError(BOX_PROVIDER_CODES.BAD_RESPONSE, 'Provide at most one of snapshotId or templateId');
    }
    const machineName = normalizeMachineName(name);
    const body = { name: machineName, desiredState };
    if (snapshotId) {
      body.snapshotId = String(snapshotId).trim();
    } else {
      body.templateId = String(templateId ?? INSTABOX_DEFAULT_TEMPLATE_ID).trim();
      if (templateVersion) body.templateVersion = String(templateVersion).trim();
    }
    const normalizedSpec = normalizeSpec(spec);
    if (normalizedSpec) Object.assign(body, normalizedSpec);
    if (metadata && typeof metadata === 'object' && !Array.isArray(metadata)) {
      body.metadata = metadata;
    }
    const { status, payload } = await this.client.request('POST', '/v1/machines', {
      body,
      headers: { 'Idempotency-Key': idempotencyKey ?? randomUUID() },
      retry: false,
      signal,
    });
    if (status !== 200 && status !== 201 && status !== 202) {
      throw new BoxProviderError(BOX_PROVIDER_CODES.BAD_RESPONSE, `Instabox createMachine answered ${status}`);
    }
    const machineId = payload?.machineId ?? payload?.machine?.id ?? (typeof payload?.id === 'string' && payload.id.startsWith('m_') ? payload.id : null);
    if (!machineId) {
      throw new BoxProviderError(BOX_PROVIDER_CODES.BAD_RESPONSE, 'Instabox createMachine did not return a machineId');
    }
    this.config.machineId = machineId;
    const summary = payload?.machine ? summarizeMachine(payload.machine) : {
      id: machineId,
      name: machineName,
      state: 'creating',
      desiredState,
      ready: false,
      operationId: payload?.id ?? null,
    };
    this.machineCache = summary;
    return {
      machineId,
      name: summary.name ?? machineName,
      operationId: payload?.id ?? null,
      state: payload?.state ?? 'queued',
      machine: summary,
    };
  }

  /** The public URL of the execution gateway, published on demand. */
  async publishedGatewayUrl(machine, { signal } = {}) {
    const id = machine.id;
    const port = this.config.gatewayPort;
    const { payload } = await this.client.request('GET', `/v1/machines/${encodeURIComponent(id)}/ports`, { signal });
    const ports = Array.isArray(payload?.ports) ? payload.ports : [];
    const existing = ports.find(entry => Number(entry.port) === port && entry.protocol === 'http' && entry.url);
    if (existing) return { url: existing.url, access: existing.access ?? 'public', published: false };
    const created = await this.client.request('POST', `/v1/machines/${encodeURIComponent(id)}/ports`, {
      body: { port, name: 'rokbot-execution', protocol: 'http' }, signal,
    });
    if (!created.payload?.url) throw new BoxProviderError(BOX_PROVIDER_CODES.BAD_RESPONSE, 'Instabox did not return a URL for the execution gateway port');
    return { url: created.payload.url, access: created.payload.access ?? 'public', published: true };
  }

  /**
   * Publish the execution gateway port as `private` (default) and obtain its URL and fresh `ibp_`
   * edge token. Because Instabox only returns `token` on creation or rotation, an already-published
   * private port is rotated (`rotateToken: true`) so the caller always receives a valid edge cookie.
   */
  async publishGatewayPort(machine, {
    port = INSTABOX_HOST_DIRECT_GATEWAY_PORT,
    name = 'rokbot-gateway',
    access = 'private',
    rotateToken = false,
    signal,
  } = {}) {
    const id = typeof machine === 'string' ? machine : (machine?.id ?? this.requireMachineId());
    const targetPort = Number(port);
    if (!Number.isInteger(targetPort) || targetPort < 1024 || targetPort > 65535) {
      throw new BoxProviderError(BOX_PROVIDER_CODES.BAD_RESPONSE, 'Gateway port must be between 1024 and 65535');
    }
    if (access !== 'private' && access !== 'public') {
      throw new BoxProviderError(BOX_PROVIDER_CODES.BAD_RESPONSE, 'Port access must be private or public');
    }
    let needRotate = Boolean(rotateToken);
    if (access === 'private' && !needRotate) {
      const listed = await this.client.request('GET', `/v1/machines/${encodeURIComponent(id)}/ports`, { signal });
      const ports = Array.isArray(listed.payload?.ports) ? listed.payload.ports : [];
      const existing = ports.find(entry => Number(entry.port) === targetPort && (entry.protocol ?? 'http') === 'http');
      if (existing?.access === 'private') needRotate = true;
    }
    const body = {
      port: targetPort,
      name,
      protocol: 'http',
      access,
      ...(access === 'private' && needRotate ? { rotateToken: true } : {}),
    };
    const published = await this.client.request('POST', `/v1/machines/${encodeURIComponent(id)}/ports`, {
      body,
      signal,
    });
    const payload = published.payload ?? {};
    if (!payload.url) {
      throw new BoxProviderError(BOX_PROVIDER_CODES.BAD_RESPONSE, 'Instabox did not return a URL for the execution gateway port');
    }
    const token = typeof payload.token === 'string' ? payload.token.trim() : '';
    if (access === 'private' && !/^ibp_[A-Za-z0-9_-]{8,}$/.test(token)) {
      throw new BoxProviderError(BOX_PROVIDER_CODES.BAD_RESPONSE, 'Instabox did not return a valid private port token');
    }
    return {
      id: payload.id ?? null,
      port: targetPort,
      url: String(payload.url).replace(/\/+$/, ''),
      access: payload.access ?? access,
      token: token || null,
      edgeCookie: token ? `${INSTABOX_EDGE_COOKIE_NAME}=${token}` : '',
      rotated: needRotate,
    };
  }

  /** Rotate an existing private gateway port's token and return the fresh edge cookie. */
  async rotateGatewayPortToken(machine, options = {}) {
    return this.publishGatewayPort(machine, { ...options, access: 'private', rotateToken: true });
  }

  /**
   * Install/configure the host-direct RokBot box + loopback execution gateway + nftables guard
   * inside the Instabox machine via `/exec`. `ROKBOT_NODE_TOKEN` travels only in exec `envs`
   * (never interpolated into the command string) and is scrubbed from any error or output.
   */
  async installHostDirectBox({
    nodeToken = generateNodeToken(),
    gatewayPort = INSTABOX_HOST_DIRECT_GATEWAY_PORT,
    desktopPort = INSTABOX_HOST_DIRECT_DESKTOP_PORT,
    boxImage = INSTABOX_DEFAULT_BOX_IMAGE,
    slimRoot = false,
    installGatewayBundle = true,
    updateGatewayEnv = true,
    timeoutSeconds = 600,
    signal,
  } = {}) {
    const secrets = [this.config.apiKey, nodeToken];
    try {
      const gatewayBundleB64 = installGatewayBundle ? await packGatewayBundle() : null;
      const script = renderHostDirectInstallScript({
        gatewayPort,
        desktopPort,
        boxImage,
        slimRoot,
        gatewayBundleB64,
        updateGatewayEnv,
      });
      const result = await this.execChecked(script, {
        envs: updateGatewayEnv ? { ROKBOT_NODE_TOKEN: nodeToken } : undefined,
        timeoutSeconds,
        signal,
      });
      return {
        nodeToken,
        gatewayPort,
        desktopPort,
        stdout: redact(result.stdout, secrets),
      };
    } catch (error) {
      throw sanitizeError(error, secrets);
    }
  }

  /**
   * End-to-end one-click Instabox onboarding:
   * 1. Select best ready snapshot/template & create machine (or wake existing machineId), wait ready.
   * 2. Configure host-direct box, systemd units, nft guard (preserving port 22), and gateway env.
   * 3. Publish gateway port (default 18443) as `private` and obtain `url` + `ibp_` edge token.
   * 4. Save `url`, gateway `token`, and `edgeCookie` (`__Host-instabox_port_auth=<ibp_>`) into the
   *    Host's ExecutionNode store (API key stays in memory only and is never written to disk).
   * 5. Verify `/health` through the private edge and report machine + desktop readiness.
   */
  async onboard({
    executionNode = null,
    name,
    machineId,
    snapshotId,
    templateId,
    templateVersion,
    spec,
    gatewayPort = INSTABOX_HOST_DIRECT_GATEWAY_PORT,
    desktopPort = INSTABOX_HOST_DIRECT_DESKTOP_PORT,
    boxImage = INSTABOX_DEFAULT_BOX_IMAGE,
    slimRoot,
    rotateToken = false,
    installGatewayBundle = true,
    privateNetwork = false,
    verifyHealth = true,
    healthAttempts = 5,
    healthRetryDelayMs = 1500,
    signal,
  } = {}) {
    const secrets = [this.config.apiKey];
    let nodeToken = '';
    try {
      let machine;
      let created = false;
      let source;
      const targetMachineId = String(machineId ?? this.config.machineId ?? '').trim();

      if (targetMachineId) {
        this.config.machineId = targetMachineId;
        machine = await this.getMachine(signal);
        const currentState = boxStateOf(machine);
        if (currentState === 'suspended' || currentState === 'stopped') {
          await this.lifecycle(currentState === 'stopped' ? 'start' : 'resume');
          machine = await this.waitUntilRunning({ signal });
        } else if (currentState === 'starting') {
          machine = await this.waitUntilRunning({ signal });
        } else if (currentState === 'unknown') {
          throw new BoxProviderError(BOX_PROVIDER_CODES.MACHINE_NOT_FOUND, `Instabox machine ${machine.id} is in an unknown state`);
        }
        source = { kind: 'existing', machineId: machine.id };
      } else {
        const selection = await this.selectTemplateOrSnapshot({ snapshotId, templateId, templateVersion, signal });
        source = selection;
        const effectiveSpec = spec !== undefined ? spec : (selection.defaultSpec ?? INSTABOX_DEFAULT_SPEC);
        await this.createMachine({
          name,
          snapshotId: selection.snapshotId,
          templateId: selection.templateId,
          templateVersion: selection.templateVersion,
          spec: effectiveSpec,
          signal,
        });
        created = true;
        machine = await this.waitUntilRunning({ signal });
      }

      nodeToken = generateNodeToken();
      secrets.push(nodeToken);

      const effectiveSlimRoot = slimRoot ?? (source.kind === 'template');

      await this.installHostDirectBox({
        nodeToken,
        gatewayPort,
        desktopPort,
        boxImage,
        slimRoot: effectiveSlimRoot,
        installGatewayBundle,
        signal,
      });

      const published = await this.publishGatewayPort(machine, {
        port: gatewayPort,
        name: 'rokbot-gateway',
        access: 'private',
        rotateToken,
        signal,
      });
      if (published.token) secrets.push(published.token);

      const displayName = String(name ?? '').trim() || machine.name || `Instabox (${machine.id})`;
      let execution = null;
      if (executionNode) {
        execution = await executionNode.save({
          enabled: true,
          name: displayName,
          url: published.url,
          privateNetwork: Boolean(privateNetwork),
          token: nodeToken,
          edgeCookie: published.edgeCookie,
        });
      }

      let health = null;
      if (verifyHealth && executionNode) {
        const attempts = Math.max(1, Math.trunc(healthAttempts));
        for (let attempt = 0; attempt < attempts; attempt += 1) {
          health = await executionNode.test({});
          if (health?.ok) break;
          if (attempt + 1 < attempts) await this.sleep(healthRetryDelayMs);
        }
      }

      return {
        ok: health ? health.ok === true : true,
        created,
        source,
        machine: {
          id: machine.id,
          name: machine.name ?? displayName,
          state: boxStateOf(machine),
          ready: machine.ready === true,
        },
        endpoint: published.url,
        access: published.access,
        gatewayPort,
        rotated: published.rotated,
        health,
        desktopReady: Boolean(health?.services?.desktop),
        execution,
      };
    } catch (error) {
      throw sanitizeError(error, secrets);
    }
  }

  /** Bring an existing machine up and report where its execution gateway is. Creates nothing. */
  async ensureRunning({ signal } = {}) {
    let machine = await this.getMachine(signal);
    let state = boxStateOf(machine);
    if (state === 'suspended' || state === 'stopped') {
      await this.lifecycle(state === 'stopped' ? 'start' : 'resume');
      machine = await this.waitUntilRunning({ signal });
    } else if (state === 'starting') {
      machine = await this.waitUntilRunning({ signal });
    } else if (state === 'unknown') {
      throw new BoxProviderError(BOX_PROVIDER_CODES.MACHINE_NOT_FOUND, `Instabox machine ${machine.id} is in an unknown state`);
    }
    state = boxStateOf(machine);
    const gateway = await this.publishedGatewayUrl(machine, { signal });
    return { state, endpoint: gateway.url, access: gateway.access, machine, managed: 'instabox' };
  }

  async exec(cmd, { timeoutSeconds = 60, cwd, envs, signal } = {}) {
    if (typeof cmd !== 'string' || cmd.length === 0) throw new BoxProviderError(BOX_PROVIDER_CODES.REMOTE_EXIT, 'exec needs a non-empty command');
    const id = this.requireMachineId();
    const body = { cmd, timeoutSeconds: Math.min(600, Math.max(1, Math.trunc(timeoutSeconds))), noHistory: true };
    if (cwd) body.cwd = cwd;
    if (envs) body.envs = envs;
    const { payload } = await this.client.request('POST', `/v1/machines/${encodeURIComponent(id)}/exec`, {
      body, signal, timeoutMs: (timeoutSeconds + 30) * 1000,
    });
    if (!payload || typeof payload.exitCode !== 'number') {
      throw new BoxProviderError(BOX_PROVIDER_CODES.BAD_RESPONSE, 'Instabox exec returned no exit code');
    }
    return {
      stdout: payload.stdout ?? '', stderr: payload.stderr ?? '', exitCode: payload.exitCode,
      timedOut: payload.timedOut === true, truncated: payload.truncated === true,
    };
  }

  async execChecked(cmd, options) {
    const result = await this.exec(cmd, options);
    if (result.exitCode !== 0) {
      const secrets = [this.config.apiKey, ...Object.values(options?.envs ?? {})];
      const error = new BoxProviderError(BOX_PROVIDER_CODES.REMOTE_EXIT,
        `Box command failed with exit ${result.exitCode}: ${redact((result.stderr || result.stdout || '').trim().slice(-600), secrets)}`,
        { detail: { exitCode: result.exitCode, timedOut: result.timedOut } });
      error.stdout = redact(result.stdout, secrets);
      error.stderr = redact(result.stderr, secrets);
      throw error;
    }
    return result;
  }

  async pullImage(image) {
    const result = await this.exec(imagePullScript(image), { timeoutSeconds: 600 });
    if (result.exitCode !== 0) {
      throw new BoxProviderError(BOX_PROVIDER_CODES.IMAGE_PULL,
        `Could not pull ${image} in the box: ${redact((result.stderr || result.stdout || '').trim().slice(-800), [this.config.apiKey])}`,
        { detail: { exitCode: result.exitCode, timedOut: result.timedOut } });
    }
    return result;
  }

  /**
   * Pull the box image and start (or reuse) the box container. The container runs on the machine,
   * not on the Host, and keeps its data under the persistent /data volume.
   */
  async ensureBox({ image, name = 'rokbot-box' } = {}) {
    if (!image) throw new BoxProviderError(BOX_PROVIDER_CODES.BAD_RESPONSE, 'ensureBox needs an image');
    await this.pullImage(image);
    const inspect = await this.exec(`docker inspect -f '{{.State.Running}}' ${shellQuote(name)} 2>/dev/null || true`);
    if (inspect.stdout.trim() === 'true') return { containerId: null, image, reused: true };
    await this.exec(`docker rm -f ${shellQuote(name)} >/dev/null 2>&1 || true`);
    const started = await this.execChecked(
      `docker run -d --name ${shellQuote(name)} --shm-size 1g ` +
      `-v ${shellQuote(`${name}-home`)}:/home/box -v ${shellQuote(`${name}-workspace`)}:/workspace ` +
      `${shellQuote(image)}`, { timeoutSeconds: 120 });
    return { containerId: started.stdout.trim().split('\n').pop() ?? null, image, reused: false };
  }

  async suspend() { await this.lifecycle('suspend'); }

  async destroy() {
    if (!this.config.allowDestroy) {
      throw new BoxProviderError(BOX_PROVIDER_CODES.UNSUPPORTED,
        'Refusing to delete the Instabox machine; set INSTABOX_ALLOW_DESTROY=1 to allow it');
    }
    const id = this.requireMachineId();
    await this.client.request('DELETE', `/v1/machines/${encodeURIComponent(id)}`, {
      headers: { 'X-Confirm-Delete': id, 'Idempotency-Key': randomUUID() }, retry: false,
    });
  }

  async close() {}
}

export function shellQuote(value) {
  return `'${String(value).replaceAll("'", `'\\''`)}'`;
}

/** A node token for the execution gateway, generated per call and never persisted by us. */
export function generateNodeToken(random = randomBytes) {
  return random(32).toString('base64url');
}

export function createInstaboxProvider(env = process.env, deps = {}) {
  return new InstaboxBoxProvider(readInstaboxConfig(env), deps);
}
