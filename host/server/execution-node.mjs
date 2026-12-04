import { dirname, join } from 'node:path';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { JsonStore, readJson, writePrivate } from './storage.mjs';
import { HttpError, check } from './security.mjs';
import { tailcatLink, TailcatProcess } from '../clients/shared/tailcat-process.mjs';
import { DesktopDisplayResolver, DISPLAY_TOKEN_PARAM, PROBE_COMMAND, socketPath, withDisplayQuery } from '../runtime/box-desktop-display.mjs';
import { TenantBoxManager } from '../deploy/tenant-box-manager.mjs';
import { BoxRegistry } from '../runtime/box-registry.mjs';
import { createBotBoxRouter, createBoxUnavailableError, createNoBoxError } from '../runtime/box-router.mjs';

export { TenantBoxManager };

export function validateExecutionNode(input, previous = {}) {
  check(input && typeof input === 'object' && !Array.isArray(input), 400, 'Invalid execution node');
  const enabled = input.enabled ?? previous.enabled ?? false;
  const privateNetwork = input.privateNetwork ?? previous.privateNetwork ?? false;
  check(typeof enabled === 'boolean' && typeof privateNetwork === 'boolean', 400, 'Invalid execution node state');
  check(input.name === undefined || typeof input.name === 'string', 400, 'Invalid execution node name');
  check(input.token === undefined || typeof input.token === 'string', 400, 'Invalid execution node key');
  check(input.edgeCookie === undefined || typeof input.edgeCookie === 'string', 400, 'Invalid execution node edge cookie');
  const name = (input.name ?? previous.name ?? 'Bot computer').trim();
  check(name && name.length <= 100 && !/[\r\n\0]/.test(name), 400, 'Invalid execution node name');
  let address = String(input.url ?? previous.url ?? '').trim().replace(/\/+$/, '');
  if (address.startsWith('tailcat:')) address = tailcatLink(address);
  else if (address) {
    let url; try { url = new URL(address); } catch { check(false, 400, 'Invalid execution node URL'); }
    check(['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash &&
      !/%2f|%5c|%2e/i.test(url.pathname), 400, 'Invalid execution node URL');
    check(url.protocol === 'https:' || privateNetwork, 400, 'Use HTTPS or select a private network');
    address = url.href.replace(/\/+$/, '');
  }
  const changed = address !== previous.url;
  const token = input.token?.trim() || (changed || input.clearToken ? '' : previous.token ?? '');
  const edgeCookie = input.edgeCookie?.trim() || (changed || input.clearEdgeCookie ? '' : previous.edgeCookie ?? '');
  check(!token || /^[A-Za-z0-9_-]{32,256}$/.test(token), 400, 'Execution node key must contain 32–256 letters, digits, underscores or hyphens');
  check(!edgeCookie || /^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,128}=[^;\r\n\0\s]{1,512}$/.test(edgeCookie), 400, 'Execution node edge cookie must be a single name=value pair');
  check(!enabled || (address && token), 400, 'Execution node URL and key are required');
  return { enabled, name, url: address, privateNetwork, token, edgeCookie };
}

function executionAuthHeaders(config) {
  return {
    authorization: `Bearer ${config.token}`,
    ...(config.edgeCookie ? { cookie: config.edgeCookie } : {}),
  };
}

export async function loadExecutionNode(dataDir) {
  const stored = await readJson(join(dataDir, 'execution-node.json'), null);
  return stored ? { ...validateExecutionNode(stored.config), revision: stored.revision } : null;
}

/** Viewer refresh is cheap (one /proc read plus one noVNC HEAD); keep it close to real time. */
const DISPLAY_REFRESH_MS = 5_000;
/** After a failed refresh, retry promptly: the session desktop appears a moment after the image's :1. */
const DISPLAY_RETRY_MS = 15_000;
// A box that has no desktop answer yet (its fork window still starting) is asked again this soon.
const DISPLAY_PENDING_RETRY_MS = 3_000;
export class ExecutionNode {
  constructor(dataDir, { network, boxViewerOrigin, builtinBox = false, tenantBoxes = null, instaboxFactory = null, hostDataDir = null, agentsRootDir = null } = {}) {
    this.dataDir = dataDir;
    this.network = network;
    this.tenantBoxes = tenantBoxes;
    this.store = new JsonStore(join(dataDir, 'execution-node.json'), { version: 1, revision: '', config: validateExecutionNode({}) });
    const resolvedAgentsDir = agentsRootDir ?? (hostDataDir ? join(hostDataDir, 'agents') : join(dataDir, 'host-data', 'agents'));
    this.boxRegistry = new BoxRegistry(dataDir, { agentsRootDir: resolvedAgentsDir, network });
    this.boxRouter = createBotBoxRouter({ registry: this.boxRegistry, network, autoReload: false });
    // A built-in box (the default deployment) has no execution node: both containers share a network
    // and the Host reaches the box's shared noVNC directly. The origin it would resolve against is
    // handed in by index.mjs from ROKBOT_VNC_URL, so the built-in box resolves its session display
    // the same way an execution node does (issue #92).
    this.boxViewerOrigin = boxViewerOrigin ?? null;
    this.builtinBox = builtinBox === true;
    this.instaboxFactory = instaboxFactory;
  }
  tenantBoxStatus(userId) {
    return this.tenantBoxes ? this.tenantBoxes.statusForUser(userId) : null;
  }
  listTenantBoxes(userIds) {
    return this.tenantBoxes ? this.tenantBoxes.listStatuses(userIds) : [];
  }
  async ensureTenantBox(userId) {
    check(this.tenantBoxes, 503, '每用户独立 Box 管理器未启用');
    return this.tenantBoxes.ensureBox(userId);
  }
  async stopTenantBox(userId, options = {}) {
    if (!this.tenantBoxes) return null;
    return this.tenantBoxes.stopBox(userId, options);
  }
  /**
   * The viewer origin to resolve a built-in box's display against, or null when this is not one.
   * Only the image deployment enables it (`ROKBOT_BOX_BUILTIN`, set by both compose files): there the
   * Host always runs beside the box it forwards to. Any other Host without an execution node keeps the
   * old behaviour, so a viewer proxy to a foreign noVNC is never probed with guessed tokens.
   */
  builtinViewerOrigin() {
    if (this.active()?.config?.enabled) return null;
    if (this.boxViewerOrigin === null || this.boxViewerOrigin === undefined) return null;
    if (!this.builtinBox) return null;
    try {
      const url = new URL(this.boxViewerOrigin);
      return url.protocol === 'http:' || url.protocol === 'https:' ? url.origin : null;
    } catch { return null; }
  }
  async load() { await this.store.load(); await this.boxRegistry.load(); return this; }
  active() {
    try { return JSON.parse(readFileSync(join(this.dataDir, 'execution-active.json'), 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  }
  publicConfig() {
    const { token, edgeCookie, ...config } = this.store.value.config, active = this.active();
    return { ...config, hasToken: Boolean(token), hasEdgeCookie: Boolean(edgeCookie), revision: this.store.value.revision,
      applied: active?.revision === this.store.value.revision, activeName: active?.config?.name ?? null };
  }
  async save(input, { syncRegistry = true, boxId = 'default-execution-node', boxKind = 'remote', providerConfig = null } = {}) {
    await this.store.mutate(state => { state.config = validateExecutionNode(input, state.config); state.revision = randomUUID(); });
    if (syncRegistry) {
      await this.boxRegistry.syncFromExecutionNode(this.store.value.config, {
        id: boxId,
        kind: boxKind,
        providerConfig,
        isDefault: true,
      });
    }
    // Shares the existing idle/quiesce/restart mechanism with model changes.
    await writePrivate(join(this.dataDir, 'model-reload-request.json'), JSON.stringify({
      revision: randomUUID(), reason: 'execution-node', requestedAt: new Date().toISOString(),
    }));
    return this.publicConfig();
  }
  async test(input = {}) {
    const config = validateExecutionNode(input, this.store.value.config);
    check(config.url && config.token, 400, 'Execution node URL and key are required');
    try {
      const url = this.network ? await this.network.resolve(config.url) : config.url;
      const response = await fetch(`${url}/health`, { headers: executionAuthHeaders(config),
        signal: AbortSignal.timeout(15000), redirect: 'error' });
      if (!response.ok) return { ok: false, status: response.status };
      const body = await response.json();
      return { ok: body.protocol === 'rokbot-execution/v1' && body.ready === true,
        protocol: body.protocol, services: body.services };
    } catch { return { ok: false, error: 'Execution node is unavailable' }; }
  }
  async onboardInstabox(input = {}) {
    check(input && typeof input === 'object' && !Array.isArray(input), 400, 'Invalid Instabox onboarding request');
    const rawKey = typeof input.apiKey === 'string' ? input.apiKey.trim() : '';
    const apiKey = rawKey || String(process.env.INSTABOX_API_KEY ?? '').trim();
    check(apiKey, 400, 'Instabox API key is required');
    check(/^ibk_[A-Za-z0-9_-]{16,}$/.test(apiKey), 400, 'Instabox API key must start with ibk_');
    const machineId = typeof input.machineId === 'string' ? input.machineId.trim() : '';
    check(!machineId || /^(m_[a-z2-7]{26}|[A-Za-z0-9][A-Za-z0-9-]{0,62})$/.test(machineId), 400, 'Invalid Instabox machine ID');
    const name = typeof input.name === 'string' ? input.name.trim() : '';
    check(!name || (name.length <= 63 && !/[\r\n\0]/.test(name)), 400, 'Invalid Instabox machine name');
    const snapshotId = typeof input.snapshotId === 'string' ? input.snapshotId.trim() : '';
    const templateId = typeof input.templateId === 'string' ? input.templateId.trim() : '';
    check(!(snapshotId && templateId), 400, 'Provide at most one of snapshotId or templateId');
    const gatewayPort = input.gatewayPort === undefined || input.gatewayPort === '' ? undefined : Number(input.gatewayPort);
    check(gatewayPort === undefined || (Number.isInteger(gatewayPort) && gatewayPort >= 1024 && gatewayPort <= 65535 && gatewayPort !== 22),
      400, 'Invalid gateway port');

    const { createInstaboxProvider, redact } = await import('../runtime/instabox-provider.mjs');
    const { BOX_PROVIDER_CODES } = await import('../runtime/box-provider.mjs');
    const env = {
      ...process.env,
      INSTABOX_API_KEY: apiKey,
      ...(machineId ? { INSTABOX_MACHINE_ID: machineId } : { INSTABOX_MACHINE_ID: '' }),
      ...(gatewayPort ? { INSTABOX_GATEWAY_PORT: String(gatewayPort) } : {}),
    };
    try {
      const created = this.instaboxFactory
        ? await this.instaboxFactory({ env, input })
        : { provider: createInstaboxProvider(env), onboardOptions: {} };
      const provider = created?.provider ?? created;
      const extraOptions = created?.onboardOptions ?? {};
      const executionNodeProxy = {
        save: cfg => this.save(cfg, { syncRegistry: false }),
        test: cfg => this.test(cfg),
      };
      const onboardResult = await provider.onboard({
        executionNode: executionNodeProxy,
        name: name || undefined,
        machineId: machineId || undefined,
        snapshotId: snapshotId || undefined,
        templateId: templateId || undefined,
        spec: input.spec,
        gatewayPort,
        slimRoot: typeof input.slimRoot === 'boolean' ? input.slimRoot : undefined,
        rotateToken: input.rotateToken === true,
        ...extraOptions,
      });
      if (onboardResult?.machine?.id && this.store.value.config?.url) {
        const boxId = typeof input.boxId === 'string' && input.boxId.trim()
          ? input.boxId.trim()
          : `instabox-${onboardResult.machine.id}`;
        await this.boxRegistry.syncFromExecutionNode(this.store.value.config, {
          id: boxId,
          kind: 'instabox',
          providerConfig: {
            machineId: onboardResult.machine.id,
            gatewayPort: onboardResult.gatewayPort,
          },
          isDefault: input.isDefault !== false,
        });
      }
      return onboardResult;
    } catch (error) {
      if (error instanceof HttpError) throw new HttpError(error.status, redact(error.message, [apiKey]));
      const statusByCode = {
        [BOX_PROVIDER_CODES.API_KEY_MISSING]: 400,
        [BOX_PROVIDER_CODES.UNAUTHORIZED]: 401,
        [BOX_PROVIDER_CODES.MACHINE_NOT_FOUND]: 404,
        [BOX_PROVIDER_CODES.MACHINE_BUSY]: 409,
        [BOX_PROVIDER_CODES.MACHINE_COOLDOWN]: 409,
        [BOX_PROVIDER_CODES.TIMEOUT]: 504,
        [BOX_PROVIDER_CODES.UNSUPPORTED]: 400,
      };
      const status = statusByCode[error?.code] ?? 502;
      const httpError = new HttpError(status, redact(error?.message ?? 'Instabox onboarding failed', [apiKey]));
      if (error?.detail) {
        httpError.detail = {
          code: error.detail.code ?? null,
          retryAfterSeconds: error.detail.retryAfterSeconds ?? null,
        };
      }
      throw httpError;
    }
  }
  vnc(slot, path, { boxId = null, botId = null } = {}) {
    if (botId || boxId) {
      let conn = null;
      let isSyntheticBuiltin = false;
      if (botId) {
        const resolved = this.boxRegistry.resolveConnectionForBot(botId);
        if (resolved.mode === 'none') {
          if (resolved.binding === 'none') throw createNoBoxError(botId, 'desktop VNC');
          conn = null;
        } else if (resolved.mode === 'unavailable') {
          throw createBoxUnavailableError({
            botId,
            boxId: resolved.box?.id ?? resolved.binding,
            boxName: resolved.box?.name ?? null,
            boxStatus: resolved.box?.status ?? 'unavailable',
            reason: resolved.reason,
          });
        } else {
          if (resolved.connection?.hasDesktop === false) throw createNoBoxError(botId, 'desktop VNC');
          conn = resolved.connection;
          isSyntheticBuiltin = resolved.entry?.synthetic === true;
        }
      } else if (boxId) {
        const entry = this.boxRegistry.getInternalBox(boxId);
        if (!entry || entry.enabled === false) return null;
        conn = {
          executionUrl: entry.endpoint?.url ?? null,
          host: entry.endpoint?.host ?? '127.0.0.1',
          vncPort: entry.endpoint?.vncPort ?? 6081,
          token: entry.endpoint?.token ?? '',
          edgeCookie: entry.endpoint?.edgeCookie ?? '',
        };
      }
      if (conn) {
        if (conn.executionUrl) {
          const target = new URL(conn.executionUrl);
          return {
            target,
            path: `${target.pathname.replace(/\/$/, '')}/vnc/${slot}${path}`,
            token: conn.token,
            ...(conn.edgeCookie ? { extraHeaders: { cookie: conn.edgeCookie } } : {}),
            revision: this.boxRegistry.revision(),
            isRemoteBox: true,
          };
        }
        if (!isSyntheticBuiltin) {
          const target = new URL(`http://${conn.host}:${conn.vncPort ?? 6081}`);
          return {
            target,
            path,
            token: conn.token,
            revision: this.boxRegistry.revision(),
            isBotLocalBox: true,
          };
        }
      }
    }
    const active = this.active(); if (!active?.config?.enabled) return null;
    const target = new URL(active.config.url);
    return {
      target,
      path: `${target.pathname.replace(/\/$/, '')}/vnc/${slot}${path}`,
      token: active.config.token,
      ...(active.config.edgeCookie ? { extraHeaders: { cookie: active.config.edgeCookie } } : {}),
      revision: active.revision,
    };
  }
  /**
   * Viewer target per slot in the box container (issue #61). Both slots are desktops of the same box,
   * so they share the box's process listing; they are remembered separately because the fork desktop
   * only exists on the older multi-desktop protocol. :1 (the image's own desktop that box-doctor
   * checks) is never reported as a session.
   */
  async viewerTarget(slot) {
    const viewer = await this.viewerFor(slot);
    if (!viewer) return null;
    return this.settleMemory(slot, await viewer.resolve());
  }
  /**
   * The viewer target for a socket that names a window in its vncUrl (`websockify?token=N`, issue #175).
   * On a box whose shared websockify is asked directly, the window the ticket names is checked first:
   * see DesktopDisplayResolver#targetForWindow. Every other deployment resolves as `viewerTarget` does.
   */
  async viewerTargetForWindow(slot, display) {
    const viewer = await this.viewerFor(slot);
    if (!viewer) return null;
    return this.settleMemory(slot, await viewer.targetForWindow(display));
  }
  /** `viewerTarget`/`viewerTargetForWindow` without the ticket's window, for callers that have none. */
  async viewerFor(slot) {
    const active = this.active();
    const builtin = active?.config?.enabled ? null : this.builtinViewerOrigin();
    if (!active?.config?.enabled && !builtin) return null;
    // A configured viewer URL may carry a display selection from an older Host; the resolver builds it.
    const origin = new URL(builtin ?? active.config.url);
    origin.search = '';
    if (origin.protocol !== 'http:' && origin.protocol !== 'https:') return null;
    if (!this.viewers) this.viewers = new Map();
    let viewer = this.viewers.get(slot);
    if (!viewer) {
      viewer = this.createViewer({
        slot,
        origin: origin.origin,
        probe: () => this.probeViewerSession(),
        // Only a built-in box has no Exec: it asks the shared websockify which token it accepts.
        discover: builtin ? origin => this.discoverBuiltinViewer(origin) : undefined,
        // The same transport for the one window a ticket names (issue #175).
        discoverToken: builtin ? token => this.probeBuiltinToken(origin.origin, token) : undefined,
        fetchImpl: fetch,
        ttlMs: DISPLAY_REFRESH_MS,
        retryAfterMs: DISPLAY_RETRY_MS,
        noDisplayRetryAfterMs: DISPLAY_PENDING_RETRY_MS,
        lastSeen: (await this.readRememberedViewers())[slot] ?? null,
        log: line => console.warn(line),
      });
      this.viewers.set(slot, viewer);
    }
    return viewer;
  }
  /** Keep the display each slot resolved, so a restart asks for it first instead of rescanning. */
  async settleMemory(slot, resolved) {
    const remembered = await this.readRememberedViewers();
    const shown = resolved.state.source === 'session' || resolved.state.source === 'ticket' || resolved.state.source === 'last-seen';
    if (shown && remembered[slot]?.display !== resolved.state.display) {
      // Only the display is remembered: on a box the port is always the shared noVNC's, never 6080 + N.
      await this.writeRememberedViewer({ ...remembered, [slot]: {
        display: resolved.state.display, at: resolved.state.checkedAt ?? new Date().toISOString(),
      } }).catch(error => console.warn('[vnc] could not remember the session display:', error?.message ?? error));
    }
    return resolved;
  }
  /**
   * One upgrade for a window token the box itself named in a vncUrl: 101 means the box answers it now.
   * A box that has not written that token yet (its fork desktop starts after websockify) answers 404.
   */
  async probeBuiltinToken(origin, token) {
    const { probeTokenUpgrade } = await import('../runtime/box-desktop-display.mjs');
    const url = new URL(origin), protocol = url.protocol;
    return probeTokenUpgrade({
      host: url.hostname, port: Number(url.port || (protocol === 'https:' ? 443 : 80)),
      token, timeoutMs: 2_500,
    });
  }
  createViewer(options) { return new DesktopDisplayResolver(options); }
  /** What the last resolution for a slot concluded, without probing again (status pages). */
  viewerState(slot) {
    return this.viewers?.get(slot)?.state() ?? { slot, source: 'unknown', fallback: true, reason: 'viewer has not been resolved yet' };
  }
  /**
   * The path a viewer request should be forwarded with (issue #61): the request keeps its own query,
   * and the display's token is added when it names a session display and the request carries none.
   * An image display (:1) needs no token and gets none.
   */
  viewerPath(target, pathAndSearch) {
    // noVNC builds its socket URL from the page's `path=` setting, so a page's socket may arrive as
    // `/websockify?path=%2Fwebsockify`; the display selects that socket, not the request's query.
    const query = String(target?.query ?? '');
    const selectsDisplay = new URLSearchParams(query).get(DISPLAY_TOKEN_PARAM);
    return withDisplayQuery(socketPath(pathAndSearch), selectsDisplay ? query : '');
  }
  /** One read of the box process listing over the local Exec daemon; never touches a desktop. */
  async probeViewerSession() {
    const base = this.active()?.config?.url;
    if (!base) throw new Error('execution node is not active');
    const url = `${String(base).replace(/\/+$/, '')}/exec/agent.v1.ControlService/Exec`;
    const response = await fetch(url, {
      method: 'POST',
      headers: { ...executionAuthHeaders(this.active().config), 'content-type': 'application/json' },
      body: JSON.stringify([{ id: 1, shellStreamArgs: { command: PROBE_COMMAND, workingDirectory: '/workspace',
        stdio: [{ case: 'stdoutPipe' }, { case: 'stderrPipe' }] } }]),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new Error(`Exec answered HTTP ${response.status}`);
    // The daemon streams one JSON frame per line; stdout arrives as base64 in a stdout frame.
    const frames = (await response.text()).split('\n').filter(line => line.trim())
      .map(line => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean);
    const stdout = frames.filter(frame => frame.event?.case === 'stdout')
      .map(frame => Buffer.from(frame.event.value?.data ?? [], frame.event.value?.encoding ?? 'base64').toString('utf8')).join('');
    return { result: { case: 'success', value: { exitCode: 0, stdout } } };
  }
  /**
   * Displays the built-in box's shared websockify accepts, read over its own socket (issue #92).
   * A built-in box has no Exec daemon to read /proc from, but the shared noVNC selects a display
   * only by the token it is asked for and refuses an unknown one, so offering one WebSocket upgrade
   * per candidate display tells the Host exactly which displays exist. Nothing is bypassed: the
   * token stays required up front, and only the Host's own selection query is filled in from what
   * the box accepted. Runs newest-first and stops at the first accepted display.
   */
  async discoverBuiltinViewer(origin) {
    const { discoverDisplaysByUpgrade, probeWebsocketUpgrade } = await import('../runtime/box-desktop-display.mjs');
    const url = new URL(origin);
    return discoverDisplaysByUpgrade(display => probeWebsocketUpgrade({
      host: url.hostname, port: Number(url.port || (url.protocol === 'https:' ? 443 : 80)), secure: url.protocol === 'https:',
      display, timeoutMs: 2_500,
    }));
  }

  viewerStatePath() { return join(this.dataDir, 'vnc-viewer-state.json'); }
  /** Last displays that answered as noVNC, written once so a restarted Host does not forget them. */
  async readRememberedViewers() {
    try {
      const stored = JSON.parse(await readFile(this.viewerStatePath(), 'utf8'));
      const viewers = stored && typeof stored.viewers === 'object' && stored.viewers ? stored.viewers : {};
      return Object.fromEntries(Object.entries(viewers).filter(([, seen]) =>
        seen && Number.isInteger(seen.display)));
    } catch { return {}; }
  }
  async writeRememberedViewer(viewers) {
    const file = this.viewerStatePath();
    await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    const temporary = `${file}.${randomUUID()}.tmp`;
    await writeFile(temporary, JSON.stringify({ viewers, savedAt: new Date().toISOString() }, null, 2) + '\n', { mode: 0o600 });
    await rename(temporary, file);
  }}

export async function connectExecutionNode(config, dataDir) {
  if (!config?.enabled || !config.url.startsWith('tailcat:')) return { config, close: async () => {} };
  const file = join(dataDir, 'execution-tailcat-identity.json'), identity = await readJson(file, null);
  const tunnel = new TailcatProcess({ mode: 'forward', link: config.url, identity }, {
    onIdentity: value => writePrivate(file, JSON.stringify(value)),
  });
  try {
    const state = await tunnel.start();
    return { config: { ...config, sourceURL: config.url, url: state.localURL }, close: () => tunnel.close() };
  } catch (error) { await tunnel.close(); throw error; }
}
