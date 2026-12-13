import { createHash, randomUUID } from 'node:crypto';
import {
  DEFAULT_TRANSFER_CHUNK_BYTES,
  ROKBOT_CHUNKED_VARIANT_TOKEN,
  minByteLimit,
  resolveMaxTransferBytes,
} from './file-transfer.mjs';
import { describeLocalExecAction } from './host-local-tool-permission.mjs';
import { PRIMARY_USER_ID } from '../server/tenants.mjs';

const DEFAULT_SAND_COMPUTER_ID = 'this-computer';
const SAND_LOCAL_EXEC_HELLO_WINDOW_MS = 30_000;
const SAND_LOCAL_EXEC_LIVENESS_WINDOW_MS = 90_000;
const FALLBACK_TERMINALS_FOLDER = 'terminals';
const DEFAULT_MAX_LOCAL_EXEC_FILE_BYTES = Infinity;
export const SAND_MACHINE_ID_REQUIRED_MESSAGE = 'More than one user machine is registered. Call ListMachines and retry with machineId so the action is not sent to the wrong machine.';
/** The same refusal, naming the machines: a bare "specify a machine" leaves the caller guessing. */
function machineIdRequiredMessage(computers) {
  const choices = computers
    .map(computer => `${computer.label ?? 'this computer'} (${computer.id})`)
    .join(', ');
  return `${SAND_MACHINE_ID_REQUIRED_MESSAGE} Registered: ${choices}`;
}
export const SAND_NO_LOCAL_MACHINE_MESSAGE = 'No local machine is connected.';

function matchesOwner(provider, ownerUserId) {
  if (typeof ownerUserId !== 'string' || ownerUserId.length === 0) return true;
  return (provider.ownerUserId ?? PRIMARY_USER_ID) === ownerUserId;
}

/** Return the provider's explicit computerId or a stable per-connection fallback id. */
export function computerIdFor(provider) {
  if (typeof provider?.computerId === 'string' && provider.computerId.length > 0) {
    return provider.computerId;
  }
  return `local-${provider.id}`;
}

function computerKindFor(id, provider) {
  if (provider?.kind) return provider.kind;
  if (id.startsWith('ios-')) return 'ios';
  if (id.startsWith('android-')) return 'android';
  return 'desktop';
}

function localExecProviderRank(provider) {
  let rank = 0;
  if (provider.hadHello) rank += 4;
  if (provider.supervised === true) rank += 2;
  if (!provider.hasHeartbeat) rank += 1;
  return rank;
}

export class FrameQueue {
  buffer = [];
  wake;
  closed = false;

  push(frame) {
    if (this.closed) return;
    this.buffer.push(frame);
    this.wake?.();
    this.wake = undefined;
  }

  close() {
    this.closed = true;
    this.wake?.();
    this.wake = undefined;
  }

  async *[Symbol.asyncIterator]() {
    while (true) {
      if (this.buffer.length > 0) {
        yield this.buffer.shift();
        continue;
      }
      if (this.closed) return;
      await new Promise((resolve) => {
        this.wake = resolve;
      });
    }
  }
}

export class SandLocalExecError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SandLocalExecError';
  }
}

function decorateDesktopApprovalMismatch(errorMessage, approvalId) {
  const text = String(errorMessage ?? '');
  if (approvalId && /\bnot approved\b/i.test(text)) {
    return `${text} (Approved on Host, but the connected desktop client rejected the approval token — rebuild/update the desktop client or switch Settings → Bot → Execution on Local Computer to "Always allow".)`;
  }
  return text;
}

async function authorizeLocalExec(gate, bridge, ctx, frame, computerId, library, ownerUserId) {
  const blocked = gate?.blockedReason?.(computerId);
  if (blocked) {
    throw new SandLocalExecError(blocked);
  }
  if (!gate?.requiresApproval?.(computerId)) {
    return undefined;
  }
  if (typeof gate?.authorize !== 'function') {
    throw new SandLocalExecError('Execution on this computer requires approval, but Host approval is unavailable.');
  }
  const scope = ctx?.get?.(library?.sandLocalToolScopeKey);
  const machineLabel = bridge?.routeLabel?.(computerId, ownerUserId) ?? computerId;
  const descriptor = describeLocalExecAction(frame, { machineLabel });
  const decision = await gate.authorize(scope, {
    machineId: computerId,
    machineLabel,
    ...descriptor,
    signal: ctx?.signal,
  });
  if (!decision?.allowed) {
    throw new SandLocalExecError(decision?.reason || 'That action was not approved, so nothing ran.');
  }
  return typeof decision.approvalId === 'string' && decision.approvalId.length > 0
    ? decision.approvalId
    : undefined;
}

export class GatewayLocalExecManager {
  constructor(bridge, gate, defaultComputerId, getTerminalsFolder, reportFailure, library, ownerUserId) {
    this.bridge = bridge;
    this.gate = gate;
    this.defaultComputerId = defaultComputerId;
    this.getTerminalsFolder = getTerminalsFolder;
    this.reportFailure = reportFailure;
    this.library = library;
    this.ownerUserId = ownerUserId;
  }

  nextId = 0;

  async *createExecInstance(ctx, argsSerializer) {
    const serverMessage = argsSerializer(this.nextId++);
    const computerId = serverMessage.machineId ?? this.defaultComputerId;
    const resolvedComputerId = this.bridge.assertComputerAvailable(
      computerId,
      { site: 'exec', agentId: ctx?.get?.(this.library?.sandLocalToolScopeKey)?.agentId, ownerUserId: this.ownerUserId },
      false,
      this.ownerUserId,
    );
    const serverMessageJson = typeof serverMessage.toJson === 'function' ? serverMessage.toJson() : serverMessage;
    const execFrame = { kind: 'exec', serverMessage: serverMessageJson };
    const approvalId = await authorizeLocalExec(this.gate, this.bridge, ctx, execFrame, resolvedComputerId, this.library, this.ownerUserId);
    const frames = this.bridge.request(
      ctx,
      { ...execFrame, ...(approvalId ? { approvalId } : {}) },
      resolvedComputerId,
      { watchResponse: true, permissionMachineId: resolvedComputerId, ownerUserId: this.ownerUserId },
    );
    for await (const frame of frames) {
      if (frame.kind === 'client') {
        yield this.library.ExecClientMessage.fromJson(frame.message, { ignoreUnknownFields: true });
      } else if (frame.kind === 'control') {
        const control = this.library.ExecClientControlMessage.fromJson(frame.message, { ignoreUnknownFields: true });
        if (control.message.case === 'throw') {
          const thrown = control.message.value;
          const message = decorateDesktopApprovalMismatch(thrown.error, approvalId);
          this.reportFailure?.({ site: 'exec', error: message });
          const error = new Error(message);
          if (thrown.stackTrace) error.stack = thrown.stackTrace;
          throw error;
        }
        if (control.message.case === 'streamClose') return;
      }
    }
  }
}

export class GatewayLocalExecSandBox {
  constructor(bridge, options = {}) {
    this.bridge = bridge;
    this.gate = options.gate;
    this.computerId = options.computerId;
    this.env = options.env;
    this.configuredMaxFileBytes = options.maxFileBytes;
    this.maxFileBytes = options.maxFileBytes ?? resolveMaxTransferBytes(options.env ?? process.env);
    this.reportFailure = options.reportFailure;
    this.library = options.library;
    this.ownerUserId = options.ownerUserId;
  }

  effectiveMaxFileBytes(override) {
    const base = this.configuredMaxFileBytes ?? resolveMaxTransferBytes(this.env ?? process.env);
    return minByteLimit(base, this.maxFileBytes, override);
  }

  supportsChunkedTransfer(computerId = this.computerId) {
    return this.bridge.getProviderInfo(computerId, this.ownerUserId)?.chunkedTransfer === true;
  }

  getTerminalsFolder(computerId = this.computerId) {
    return this.bridge.getProviderInfo(computerId, this.ownerUserId)?.terminalsFolder ?? FALLBACK_TERMINALS_FOLDER;
  }

  requireUsableComputer(ctx, site) {
    const scope = ctx?.get?.(this.library?.sandLocalToolScopeKey);
    const computerId = this.bridge.assertComputerAvailable(
      this.computerId,
      { site, agentId: scope?.agentId, ownerUserId: this.ownerUserId },
      false,
      this.ownerUserId,
    );
    return { computerId, permissionMachineId: computerId };
  }

  async ensureReady() {
    const { RemoteResourceAccessor } = this.library;
    return {
      remoteAccessor: new RemoteResourceAccessor(
        new GatewayLocalExecManager(
          this.bridge,
          this.gate,
          this.computerId,
          (computerId) => this.getTerminalsFolder(computerId),
          this.reportFailure,
          this.library,
          this.ownerUserId,
        ),
      ),
      vncUrl: '',
      terminalsFolder: this.getTerminalsFolder(),
    };
  }

  async hibernate() {}

  async runState() {
    return this.bridge.hasProvider(this.ownerUserId) ? 'running' : 'absent';
  }

  async listBoxes() {
    return [];
  }

  async sendFileTransferFrame(ctx, frame, site, { computerId, permissionMachineId }) {
    for await (const response of this.bridge.request(
      ctx,
      frame,
      computerId,
      { permissionMachineId, ownerUserId: this.ownerUserId },
    )) {
      if (response.kind === 'client' && response.message?.rokbotFileTransfer === true) {
        if (response.message.error) {
          const error = new SandLocalExecError(decorateDesktopApprovalMismatch(response.message.error, frame.approvalId));
          if (typeof response.message.code === 'string') error.code = response.message.code;
          throw error;
        }
        return response.message;
      }
      if (response.kind === 'file-error') {
        throw new SandLocalExecError(decorateDesktopApprovalMismatch(response.error, frame.approvalId));
      }
    }
    throw new SandLocalExecError(SAND_NO_LOCAL_MACHINE_MESSAGE);
  }

  async openDownloadStream(ctx, _agentId, boxPath, { chunkBytes = DEFAULT_TRANSFER_CHUNK_BYTES, maxBytes } = {}) {
    const { computerId, permissionMachineId } = this.requireUsableComputer(ctx, 'download');
    const limit = this.effectiveMaxFileBytes(maxBytes);
    if (!this.supportsChunkedTransfer(computerId)) {
      // Legacy unpatched desktop client: fall back to single-frame download.
      const whole = await this.downloadFile(ctx, _agentId, boxPath);
      if (whole.byteLength > limit) {
        throw new SandLocalExecError(`File exceeds local-exec size limit (${whole.byteLength} > ${limit})`);
      }
      return {
        totalBytes: whole.byteLength,
        async *chunks() {
          for (let offset = 0; offset < whole.byteLength; offset += chunkBytes) {
            ctx?.signal?.throwIfAborted();
            yield whole.subarray(offset, Math.min(whole.byteLength, offset + chunkBytes));
          }
        },
      };
    }

    const step = Math.max(64 * 1024, Math.floor(chunkBytes));
    const transferId = randomUUID();
    const firstFrame = { kind: 'file-read-chunk', transferId, path: boxPath, offset: 0, length: step };
    const approvalId = await authorizeLocalExec(this.gate, this.bridge, ctx, firstFrame, computerId, this.library, this.ownerUserId);
    const first = await this.sendFileTransferFrame(
      ctx,
      { ...firstFrame, ...(approvalId ? { approvalId } : {}) },
      'download',
      { computerId, permissionMachineId },
    );
    const totalBytes = first.size;
    if (!Number.isSafeInteger(totalBytes) || totalBytes < 0) {
      throw new SandLocalExecError('Invalid local-exec file metadata');
    }
    if (totalBytes > limit) {
      throw new SandLocalExecError(`File exceeds local-exec size limit (${totalBytes} > ${limit})`);
    }
    const identity = first.identity;
    const firstChunk = first.bytesBase64 ? Buffer.from(first.bytesBase64, 'base64') : Buffer.alloc(0);
    if (firstChunk.length > step || (totalBytes > 0 && firstChunk.length === 0)) {
      throw new SandLocalExecError('Invalid local-exec file chunk');
    }
    const self = this;
    return {
      totalBytes,
      identity,
      async *chunks() {
        let offset = 0;
        if (firstChunk.length > 0) {
          offset += firstChunk.length;
          yield firstChunk;
        }
        while (offset < totalBytes) {
          ctx?.signal?.throwIfAborted();
          const want = Math.min(step, totalBytes - offset);
          const part = await self.sendFileTransferFrame(
            ctx,
            { kind: 'file-read-chunk', transferId, path: boxPath, offset, length: want },
            'download',
            { computerId, permissionMachineId },
          );
          if (part.identity !== identity || part.size !== totalBytes) {
            throw new SandLocalExecError('Local file changed during transfer');
          }
          const chunk = part.bytesBase64 ? Buffer.from(part.bytesBase64, 'base64') : Buffer.alloc(0);
          if (chunk.length === 0 || chunk.length > want) {
            throw new SandLocalExecError('Incomplete or invalid local-exec file chunk');
          }
          offset += chunk.length;
          yield chunk;
        }
      },
    };
  }

  async uploadFileStream(ctx, _agentId, boxPath, chunkIterable, {
    expectedBytes,
    getExpectedDigest,
    chunkBytes = DEFAULT_TRANSFER_CHUNK_BYTES,
    maxBytes,
  } = {}) {
    const { computerId, permissionMachineId } = this.requireUsableComputer(ctx, 'upload');
    const limit = this.effectiveMaxFileBytes(maxBytes);
    if (expectedBytes !== undefined && expectedBytes > limit) {
      throw new SandLocalExecError(`File exceeds local-exec size limit (${expectedBytes} > ${limit})`);
    }
    if (!this.supportsChunkedTransfer(computerId)) {
      // Legacy unpatched desktop client: coalesce and send single upload frame.
      const parts = [];
      let total = 0;
      for await (const raw of chunkIterable) {
        ctx?.signal?.throwIfAborted();
        if (!raw || raw.byteLength === 0) continue;
        const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
        total += buf.length;
        if (total > limit) {
          throw new SandLocalExecError(`File exceeds local-exec size limit (${total} > ${limit})`);
        }
        parts.push(buf);
      }
      await this.uploadFile(ctx, _agentId, boxPath, Buffer.concat(parts, total));
      return;
    }

    const transferId = randomUUID();
    const step = Math.max(64 * 1024, Math.floor(chunkBytes));
    const beginFrame = {
      kind: 'file-write-begin',
      transferId,
      path: boxPath,
      ...(expectedBytes !== undefined ? { totalSize: expectedBytes } : {}),
    };
    const approvalId = await authorizeLocalExec(this.gate, this.bridge, ctx, beginFrame, computerId, this.library, this.ownerUserId);
    await this.sendFileTransferFrame(
      ctx,
      { ...beginFrame, ...(approvalId ? { approvalId } : {}) },
      'upload',
      { computerId, permissionMachineId },
    );

    const hash = createHash('sha256');
    let offset = 0;
    try {
      for await (const raw of chunkIterable) {
        ctx?.signal?.throwIfAborted();
        if (!raw || raw.byteLength === 0) continue;
        const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
        for (let pos = 0; pos < buf.length; pos += step) {
          ctx?.signal?.throwIfAborted();
          const slice = buf.subarray(pos, Math.min(buf.length, pos + step));
          if (offset + slice.length > limit) {
            throw new SandLocalExecError(`File exceeds local-exec size limit (${offset + slice.length} > ${limit})`);
          }
          hash.update(slice);
          await this.sendFileTransferFrame(
            ctx,
            {
              kind: 'file-write-chunk',
              transferId,
              offset,
              bytesBase64: slice.toString('base64'),
            },
            'upload',
            { computerId, permissionMachineId },
          );
          offset += slice.length;
        }
      }
      ctx?.signal?.throwIfAborted();
      const actualSha256 = hash.digest('hex');
      const expectedSummary = getExpectedDigest?.();
      if (expectedSummary?.sha256 && expectedSummary.sha256 !== actualSha256) {
        throw new SandLocalExecError(`Transfer SHA-256 mismatch before commit (${actualSha256} != ${expectedSummary.sha256})`);
      }
      if (expectedBytes !== undefined && offset !== expectedBytes) {
        throw new SandLocalExecError(`Transfer byte count mismatch (${offset} != ${expectedBytes})`);
      }
      await this.sendFileTransferFrame(
        ctx,
        {
          kind: 'file-write-commit',
          transferId,
          expectedSha256: actualSha256,
          expectedBytes: offset,
        },
        'upload',
        { computerId, permissionMachineId },
      );
    } catch (error) {
      await this.sendFileTransferFrame(
        {},
        { kind: 'file-write-abort', transferId },
        'upload',
        { computerId, permissionMachineId },
      ).catch(() => {});
      throw error;
    }
  }

  async uploadFile(ctx, _agentId, boxPath, data) {
    const limit = this.effectiveMaxFileBytes();
    if (data.length > limit) {
      throw new SandLocalExecError(`File exceeds local-exec size limit (${data.length} > ${limit})`);
    }
    const { computerId, permissionMachineId } = this.requireUsableComputer(ctx, 'upload');
    if (this.supportsChunkedTransfer(computerId) && data.length > DEFAULT_TRANSFER_CHUNK_BYTES) {
      async function* chunks() {
        for (let offset = 0; offset < data.length; offset += DEFAULT_TRANSFER_CHUNK_BYTES) {
          yield data.subarray(offset, Math.min(data.length, offset + DEFAULT_TRANSFER_CHUNK_BYTES));
        }
      }
      await this.uploadFileStream(ctx, _agentId, boxPath, chunks(), { expectedBytes: data.length });
      return;
    }
    const uploadFrame = { kind: 'upload', path: boxPath, bytesBase64: Buffer.from(data).toString('base64') };
    const approvalId = await authorizeLocalExec(this.gate, this.bridge, ctx, uploadFrame, computerId, this.library, this.ownerUserId);
    for await (const frame of this.bridge.request(
      ctx,
      { ...uploadFrame, ...(approvalId ? { approvalId } : {}) },
      computerId,
      { permissionMachineId, ownerUserId: this.ownerUserId },
    )) {
      if (frame.kind === 'file') return;
      if (frame.kind === 'file-error') throw new SandLocalExecError(decorateDesktopApprovalMismatch(frame.error, approvalId));
    }
    throw new SandLocalExecError(SAND_NO_LOCAL_MACHINE_MESSAGE);
  }

  async downloadFile(ctx, _agentId, boxPath) {
    const { computerId, permissionMachineId } = this.requireUsableComputer(ctx, 'download');
    if (this.supportsChunkedTransfer(computerId)) {
      const stream = await this.openDownloadStream(ctx, _agentId, boxPath);
      const parts = [];
      let total = 0;
      for await (const chunk of stream.chunks()) {
        parts.push(chunk);
        total += chunk.length;
      }
      return new Uint8Array(Buffer.concat(parts, total));
    }
    const downloadFrame = { kind: 'download', path: boxPath };
    const approvalId = await authorizeLocalExec(this.gate, this.bridge, ctx, downloadFrame, computerId, this.library, this.ownerUserId);
    for await (const frame of this.bridge.request(
      ctx,
      { ...downloadFrame, ...(approvalId ? { approvalId } : {}) },
      computerId,
      { permissionMachineId, ownerUserId: this.ownerUserId },
    )) {
      if (frame.kind === 'file') {
        const bytes = new Uint8Array(Buffer.from(frame.bytesBase64 ?? '', 'base64'));
        const limit = this.effectiveMaxFileBytes();
        if (bytes.byteLength > limit) {
          throw new SandLocalExecError(`File exceeds local-exec size limit (${bytes.byteLength} > ${limit})`);
        }
        return bytes;
      }
      if (frame.kind === 'file-error') throw new SandLocalExecError(decorateDesktopApprovalMismatch(frame.error, approvalId));
    }
    throw new SandLocalExecError(SAND_NO_LOCAL_MACHINE_MESSAGE);
  }
}

export function createBridgeUserComputers(bridge, gate, reportFailure, library, ownerUserId) {
  return {
    list: () => bridge.listComputers(ownerUserId).map((computer) => ({
      id: computer.id,
      label: computer.label,
      kind: computer.kind,
      connected: computer.connected,
    })),
    resolve: (id) => {
      const match = id === undefined
        ? bridge.activeComputer(ownerUserId)
        : bridge.listComputers(ownerUserId).find((computer) => computer.id === id);
      if (match === undefined) return undefined;
      const box = new GatewayLocalExecSandBox(bridge, {
        gate,
        computerId: match.id,
        reportFailure,
        library,
        ownerUserId,
      });
      return {
        id: match.id,
        label: match.label,
        box,
        terminalsFolder: () => box.getTerminalsFolder(),
      };
    },
  };
}

export function createLocalExecBridge({ clock = Date, gate, logs, onComputerAttached, library } = {}) {
  const providers = new Set();
  const byId = new Map();
  const pendingRequests = new Map();
  let everRegistered = false;
  let emptySince = clock.now();

  const bridge = {
    providers,
    byId,
    registerProvider(send) {
      const now = clock.now();
      const provider = {
        id: randomUUID(),
        registeredAt: now,
        hadHello: false,
        ownerUserId: undefined,
        computerIdPresent: false,
        computerId: undefined,
        label: undefined,
        terminalsFolder: undefined,
        messagesOp: false,
        lastSeenAt: now,
        hasHeartbeat: false,
        supervised: undefined,
        variant: undefined,
        send,
        requests: new Set(),
      };
      providers.add(provider);
      byId.set(provider.id, provider);
      everRegistered = true;
      logs?.reportLocalExecProvider?.({
        phase: 'registered',
        providerId: provider.id,
        providerCount: providers.size,
      });
      try {
        send({ kind: 'welcome', providerId: provider.id });
      } catch {}
      onComputerAttached?.();
      return () => {
        if (!providers.delete(provider)) return;
        byId.delete(provider.id);
        for (const reqId of provider.requests) {
          const entry = pendingRequests.get(reqId);
          if (entry) {
            entry.queue.close();
            pendingRequests.delete(reqId);
          }
        }
        const detachedAt = clock.now();
        if (providers.size === 0) emptySince = detachedAt;
        logs?.reportLocalExecProvider?.({
          phase: 'detached',
          providerId: provider.id,
          providerCount: providers.size,
          ageMs: detachedAt - provider.registeredAt,
          hadHello: provider.hadHello,
          hasHeartbeat: provider.hasHeartbeat,
          wasLive: bridge.isLive(provider, detachedAt),
          emptied: providers.size === 0,
        });
      };
    },

    submitResponses(batch) {
      const frames = Array.isArray(batch?.frames) ? batch.frames : [];
      const provider = bridge.providerForBatch(batch?.providerId, frames);
      if (provider === undefined) return;
      if (typeof batch?.ownerUserId === 'string' && batch.ownerUserId.trim().length > 0) {
        provider.ownerUserId = batch.ownerUserId.trim();
      }
      for (const frame of frames) {
        if (frame.kind === 'hello') {
          const rehello = provider.hadHello;
          provider.hadHello = true;
          if (typeof frame.computerId === 'string' && frame.computerId.trim().length > 0) {
            provider.computerIdPresent = true;
            provider.computerId = frame.computerId.trim();
          }
          if (typeof frame.label === 'string' && frame.label.trim().length > 0) {
            provider.label = frame.label.trim();
          }
          if (frame.terminalsFolder !== undefined && frame.terminalsFolder.length > 0) {
            provider.terminalsFolder = frame.terminalsFolder;
          }
          if (frame.capabilities?.messagesOp !== undefined) {
            provider.messagesOp = frame.capabilities.messagesOp === true;
          }
          if (frame.supervised !== undefined) provider.supervised = frame.supervised;
          if (frame.variant !== undefined && frame.variant.length > 0) {
            provider.variant = frame.variant;
          }
          provider.lastSeenAt = clock.now();
          logs?.reportLocalExecProvider?.({
            phase: 'hello',
            providerId: provider.id,
            providerCount: providers.size,
            helloDelayMs: provider.lastSeenAt - provider.registeredAt,
            computerIdPresent: provider.computerIdPresent,
            rehello,
          });
        } else if (frame.kind === 'ping') {
          provider.hasHeartbeat = true;
          provider.lastSeenAt = clock.now();
          if (frame.supervised !== undefined) provider.supervised = frame.supervised;
        } else if (frame.requestId) {
          provider.lastSeenAt = clock.now();
          const pending = pendingRequests.get(frame.requestId);
          if (pending) {
            pending.queue.push(frame);
            if (
              frame.kind === 'file' ||
              frame.kind === 'file-error' ||
              frame.kind === 'messages-result' ||
              frame.kind === 'messages-error' ||
              (frame.kind === 'client' && frame.message?.rokbotFileTransfer === true)
            ) {
              pending.queue.close();
              pendingRequests.delete(frame.requestId);
              provider.requests.delete(frame.requestId);
            }
          }
        }
      }
    },

    providerForBatch(providerId, frames = []) {
      if (typeof providerId === 'string' && providerId.length > 0) {
        return byId.get(providerId);
      }
      const list = [...providers];
      if (list.length === 0) return undefined;
      const helloFrame = frames.find((frame) => frame?.kind === 'hello');
      if (helloFrame) {
        const awaitingHello = list.find((provider) => !provider.hadHello);
        if (awaitingHello !== undefined) return awaitingHello;
        if (typeof helloFrame.computerId === 'string' && helloFrame.computerId.trim().length > 0) {
          const cid = helloFrame.computerId.trim();
          const matching = list.findLast((provider) => provider.computerId === cid);
          if (matching !== undefined) return matching;
        }
        return list.length === 1 ? list[0] : undefined;
      }
      for (const frame of frames) {
        if (frame?.requestId) {
          const pendingProvider = pendingRequests.get(frame.requestId)?.provider;
          if (pendingProvider !== undefined && byId.has(pendingProvider.id)) {
            return pendingProvider;
          }
        }
      }
      return list.length === 1 ? list[0] : undefined;
    },

    hasProvider(ownerUserId) {
      if (typeof ownerUserId !== 'string' || ownerUserId.length === 0) return providers.size > 0;
      return [...providers].some((provider) => matchesOwner(provider, ownerUserId));
    },

    providerComputerId(provider) {
      return computerIdFor(provider);
    },

    isLive(provider, now = clock.now()) {
      if (!provider.hadHello) {
        return now - provider.lastSeenAt <= SAND_LOCAL_EXEC_HELLO_WINDOW_MS;
      }
      if (!provider.hasHeartbeat) return true;
      return now - provider.lastSeenAt <= SAND_LOCAL_EXEC_LIVENESS_WINDOW_MS;
    },

    liveProviders(ownerUserId) {
      const now = clock.now();
      return [...providers].filter((provider) => bridge.isLive(provider, now) && matchesOwner(provider, ownerUserId));
    },

    best(candidates) {
      let best;
      for (const provider of candidates) {
        if (best === undefined) {
          best = provider;
          continue;
        }
        const rank = localExecProviderRank(provider);
        const bestRank = localExecProviderRank(best);
        if (rank > bestRank || (rank === bestRank && provider.lastSeenAt >= best.lastSeenAt)) {
          best = provider;
        }
      }
      return best;
    },

    resolveProvider(computerId, live = bridge.liveProviders()) {
      if (computerId === DEFAULT_SAND_COMPUTER_ID) {
        const candidates = live.some((provider) => provider.hadHello)
          ? live.filter((provider) => provider.hadHello)
          : live;
        return candidates.length === 1 ? candidates[0] : undefined;
      }
      const matching = computerId === undefined
        ? live
        : live.filter((provider) => bridge.providerComputerId(provider) === computerId);
      return bridge.best(matching);
    },

    isComputerLive(computerId, ownerUserId) {
      return bridge.resolveProvider(computerId, bridge.liveProviders(ownerUserId)) !== undefined;
    },

    requireProvider(computerId, reqGate = { site: 'exec' }, allowImplicitSelection = false, ownerUserId = reqGate?.ownerUserId) {
      const scopedComputers = bridge.listComputers(ownerUserId);
      const isImplicit = computerId === undefined || computerId === DEFAULT_SAND_COMPUTER_ID;
      if (computerId === undefined && !allowImplicitSelection && scopedComputers.length > 1) {
        bridge.reportRefused('computer_ambiguous', reqGate);
        throw new SandLocalExecError(machineIdRequiredMessage(scopedComputers));
      }
      const allScopedLive = bridge.liveProviders(ownerUserId);
      const live = reqGate.site === 'messages-op'
        ? allScopedLive.filter((provider) => provider.messagesOp === true)
        : allScopedLive;
      const provider = bridge.resolveProvider(computerId, live);
      if (provider !== undefined) return provider;
      if (isImplicit && live.length > 1) {
        bridge.reportRefused('computer_ambiguous', reqGate);
        throw new SandLocalExecError(machineIdRequiredMessage(scopedComputers));
      }
      if (!bridge.hasProvider(ownerUserId)) {
        bridge.reportRefused('no_providers', reqGate);
        throw new SandLocalExecError(SAND_NO_LOCAL_MACHINE_MESSAGE);
      }
      if (!isImplicit && !bridge.hasComputerId(computerId, ownerUserId)) {
        bridge.reportRefused('computer_unknown', reqGate);
        throw new SandLocalExecError(SAND_NO_LOCAL_MACHINE_MESSAGE);
      }
      bridge.reportRefused('stale_heartbeat', reqGate);
      throw new SandLocalExecError(`${bridge.routeLabel(computerId, ownerUserId) ?? 'The local computer'} is currently unavailable.`);
    },

    assertComputerAvailable(computerId, reqGate = { site: 'exec' }, allowImplicitSelection = false, ownerUserId = reqGate?.ownerUserId) {
      return bridge.providerComputerId(bridge.requireProvider(computerId, reqGate, allowImplicitSelection, ownerUserId));
    },

    checkLiveComputerForAsk(agentId) {
      if (bridge.resolveProvider(undefined) !== undefined) return true;
      bridge.reportRefused(providers.size === 0 ? 'no_providers' : 'stale_heartbeat', {
        site: 'ask_gate',
        agentId,
      });
      return false;
    },

    reportRefused(cause, reqGate) {
      logs?.reportLocalExecRefused?.({
        cause,
        site: reqGate?.site,
        ...(reqGate?.agentId !== undefined ? { conversationId: reqGate.agentId } : {}),
        providerCount: providers.size,
        liveProviderCount: bridge.liveProviders().length,
        everRegistered,
        ...(cause === 'no_providers' ? { emptyForMs: clock.now() - emptySince } : {}),
      });
    },

    listComputers(ownerUserId) {
      const now = clock.now();
      const byComputerId = new Map();
      for (const provider of providers) {
        if (!provider.hadHello || !matchesOwner(provider, ownerUserId)) continue;
        const id = bridge.providerComputerId(provider);
        const existing = byComputerId.get(id);
        if (existing === undefined) {
          byComputerId.set(id, provider);
          continue;
        }
        const providerLive = bridge.isLive(provider, now);
        const existingLive = bridge.isLive(existing, now);
        if (
          (providerLive && !existingLive) ||
          (providerLive === existingLive && provider.lastSeenAt >= existing.lastSeenAt)
        ) {
          byComputerId.set(id, provider);
        }
      }
      return [...byComputerId.entries()].map(([id, provider]) => ({
        id,
        label: provider.label ?? (provider.computerIdPresent ? id : 'this computer'),
        kind: computerKindFor(id, provider),
        connected: bridge.isLive(provider, now),
        aliases: provider.computerIdPresent ? [] : [DEFAULT_SAND_COMPUTER_ID],
        ...(provider.ownerUserId ? { ownerUserId: provider.ownerUserId } : {}),
      }));
    },

    activeComputer(ownerUserId) {
      if (bridge.listComputers(ownerUserId).length !== 1) return undefined;
      const provider = bridge.resolveProvider(undefined, bridge.liveProviders(ownerUserId));
      if (provider === undefined) return undefined;
      const id = bridge.providerComputerId(provider);
      return {
        id,
        label: provider.label ?? 'this computer',
        kind: computerKindFor(id, provider),
        connected: true,
      };
    },

    hasComputerId(computerId, ownerUserId) {
      for (const provider of providers) {
        if (matchesOwner(provider, ownerUserId) && bridge.providerComputerId(provider) === computerId) return true;
      }
      return false;
    },

    routeLabel(computerId, ownerUserId) {
      if (computerId !== undefined) {
        for (const provider of providers) {
          if (matchesOwner(provider, ownerUserId) && bridge.providerComputerId(provider) === computerId) return provider.label ?? computerId;
        }
        return computerId;
      }
      return bridge.activeComputer(ownerUserId)?.label;
    },

    getProviderInfo(computerId, ownerUserId) {
      const provider = bridge.resolveProvider(computerId, bridge.liveProviders(ownerUserId));
      if (provider === undefined) return undefined;
      return {
        computerId: bridge.providerComputerId(provider),
        label: provider.label ?? 'this computer',
        terminalsFolder: provider.terminalsFolder ?? FALLBACK_TERMINALS_FOLDER,
        variant: provider.variant,
        chunkedTransfer: typeof provider.variant === 'string' && provider.variant.includes(ROKBOT_CHUNKED_VARIANT_TOKEN),
      };
    },

    async *request(ctx, frame, computerId, options = {}) {
      const provider = bridge.requireProvider(
        computerId,
        { site: frame.kind, ownerUserId: options?.ownerUserId },
        false,
        options?.ownerUserId,
      );
      const requestId = randomUUID();
      const queue = new FrameQueue();
      pendingRequests.set(requestId, { queue, provider });
      provider.requests.add(requestId);
      const onAbort = () => {
        try { provider.send({ kind: 'cancel', requestId }); } catch {}
        queue.close();
      };
      ctx?.signal?.addEventListener?.('abort', onAbort, { once: true });
      try {
        if (ctx?.signal?.aborted) {
          queue.close();
          ctx.signal.throwIfAborted();
        }
        provider.send({ ...frame, requestId });
        for await (const responseFrame of queue) {
          yield responseFrame;
        }
      } finally {
        ctx?.signal?.removeEventListener?.('abort', onAbort);
        queue.close();
        pendingRequests.delete(requestId);
        provider.requests.delete(requestId);
      }
    },
  };

  bridge.userComputers = createBridgeUserComputers(bridge, gate, undefined, library);
  bridge.userComputersForOwner = (ownerUserId) => createBridgeUserComputers(bridge, gate, undefined, library, ownerUserId);
  bridge.box = new GatewayLocalExecSandBox(bridge, {
    gate,
    library,
  });
  bridge.boxForOwner = (ownerUserId) => new GatewayLocalExecSandBox(bridge, {
    gate,
    library,
    ownerUserId,
  });
  return bridge;
}
