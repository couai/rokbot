import { createHash } from 'node:crypto';
import { createNativeDesktop } from './native-desktop.mjs';
import { clearToolHintsForPrefix, registerToolHints } from './tool-hints.mjs';

const providerFor = machineId => `local_mac_${createHash('sha256').update(machineId).digest('hex').slice(0, 12)}`;
const values = args => Object.fromEntries(Object.entries(args ?? {}).map(([key, value]) =>
  [key, typeof value?.toJson === 'function' ? value.toJson() : value]));
const asMcpResult = (library, result) => library.McpResult.fromJson({ success: {
  isError: Boolean(result.isError), content: (result.content ?? []).map(item => item.type === 'text'
    ? { text: { text: item.text } } : item.type === 'image'
      ? { image: { data: item.data, mimeType: item.mimeType } } : { text: { text: JSON.stringify(item) } }),
} });

function describeSavedImage(saved) {
  const dimensions = saved?.width != null && saved?.height != null ? ` (${saved.width}x${saved.height})` : '';
  const lead = `Saved this image to disk at ${saved.fileUrl}${dimensions}.`;
  const offBox = saved?.storedOffBox === true ? `${lead}\nIt is stored off your box; open it with Read.` : lead;
  return `${offBox} To show it to the user, pass that path to SendToUser as {"type":"attachment","url":"${saved.fileUrl}"}.`;
}

function createFallbackExecutor(backend, [persistImage, spillLargeText], library) {
  return {
    async execute(ctx, call) {
      const raw = await backend.executeTool(ctx, call);
      const rawJson = typeof raw?.toJson === 'function' ? raw.toJson() : null;
      const notes = [];
      if (typeof persistImage === 'function' && rawJson?.success && Array.isArray(rawJson.success.content)) {
        for (const item of rawJson.success.content) {
          const image = item?.image;
          if (!image) continue;
          const bytes = typeof image.data === 'string' ? Buffer.from(image.data, 'base64') : image.data;
          if (!bytes || bytes.length === 0) {
            notes.push(undefined);
            continue;
          }
          let saved = null;
          try {
            saved = await persistImage(bytes, image.mimeType);
          } catch {}
          notes.push(saved == null ? undefined : describeSavedImage(saved));
        }
      }
      const notesBytes = notes.reduce(
        (total, note) => total + (note === undefined ? 0 : Buffer.byteLength(`\n\n${note}`, 'utf8')),
        0,
      );
      const spilled = typeof spillLargeText === 'function' ? await spillLargeText(ctx, raw, notesBytes) : raw;
      if (notes.every(note => note === undefined)) return spilled;
      const spilledJson = typeof spilled?.toJson === 'function' ? spilled.toJson() : null;
      if (!spilledJson?.success || !Array.isArray(spilledJson.success.content) || typeof library?.McpResult?.fromJson !== 'function') {
        return spilled;
      }
      const augmented = [];
      let imageIndex = 0;
      for (const item of spilledJson.success.content) {
        augmented.push(item);
        if (!item?.image) continue;
        const note = notes[imageIndex];
        imageIndex += 1;
        if (note !== undefined) augmented.push({ text: { text: note } });
      }
      spilledJson.success.content = augmented;
      return library.McpResult.fromJson(spilledJson);
    },
  };
}

/** Use original dynamic tool discovery, result/image persistence and permission cards. */
export async function decorateNativeMcp(original, { library, permission, enabled, request, base, prepareProvider }) {
  const native = await createNativeDesktop({ permission, enabled, request, base });
  let computers = [];
  const computersByAgent = new Map();
  const listForAgent = agentId => agentId ? (computersByAgent.get(agentId) ?? []) : computers;
  async function discover(agentId = null) {
    const found = await native.list(agentId ? { agentId } : {}).catch(() => []);
    if (agentId) computersByAgent.set(agentId, found);
    else computers = found;
    return found.flatMap(computer => {
      const prefix = providerFor(computer.machineId);
      clearToolHintsForPrefix(`${prefix}-`);
      return (computer.tools ?? []).map(tool => {
        const fullName = `${prefix}-${tool.name}`;
        registerToolHints(fullName, tool.hints);
        if (tool.hints) registerToolHints(tool.name, tool.hints);
        return {
          providerIdentifier: prefix,
          name: fullName,
          toolName: tool.name,
          description: `${computer.label}: ${tool.description}`,
          inputSchema: tool.inputSchema,
        };
      });
    });
  }
  function buildFacade(scopedAgentId = null) {
    return {
      ...original,
      forAgent: (agentId) => buildFacade(agentId),
      getTools: async (...args) => [...await original.getTools(...args), ...await discover(scopedAgentId)],
      resolveToolTransport: async identifier => {
        await prepareProvider?.(identifier);
        return identifier.startsWith('local_mac_') ? 'http' : original.resolveToolTransport(identifier);
      },
      createStateExecutor(...args) {
        const executor = original.createStateExecutor(...args);
        return { async execute(...callArgs) {
          const result = await executor.execute(...callArgs), json = result.toJson();
          const tools = await discover(scopedAgentId);
          if (!json.success) return result;
          const servers = listForAgent(scopedAgentId).map(computer => ({ serverIdentifier: providerFor(computer.machineId),
            serverName: computer.label, status: 'connected', tools: tools.filter(tool => tool.providerIdentifier === providerFor(computer.machineId)) }));
          json.success.servers = [...(json.success.servers ?? []), ...servers];
          return result.constructor.fromJson(json);
        } };
      },
      createExecutor(...args) {
        const executor = original.createExecutor(...args), identity = args[2];
        const backend = { async executeTool(ctx, call) {
          const effectiveAgentId = scopedAgentId ?? identity?.agentId ?? null;
          const computer = listForAgent(scopedAgentId).find(value => providerFor(value.machineId) === call.providerIdentifier);
          const grants = typeof permission === 'function' ? permission() : permission;
          const epochOf = id => (typeof grants?.directionEpoch === 'function' ? grants.directionEpoch(id) : 0);
          const scope = { agentId: identity?.agentId, toolCallId: call.toolCallId,
            directionEpoch: library.sandTurnDirectionEpochKey
              ? ctx.get(library.sandTurnDirectionEpochKey) ?? epochOf(identity?.agentId)
              : epochOf(identity?.agentId) };
          try {
            if (!computer || !computer.tools.some(tool => tool.name === call.toolName)) throw new Error('Computer tool is unavailable');
            return asMcpResult(library, await native.call({
              scope: effectiveAgentId && !scope.agentId ? { ...scope, agentId: effectiveAgentId } : scope,
              machineId: computer.machineId,
              toolId: call.toolName,
              arguments: values(call.args),
              signal: ctx.signal,
            }));
          } finally { grants?.completeScope?.(scope); }
        } };
        const ExecutorCtor = typeof executor?.constructor === 'function'
          && executor.constructor !== Object
          && typeof executor.constructor.prototype?.execute === 'function'
          ? executor.constructor
          : null;
        const nativeExecutor = ExecutorCtor
          ? new ExecutorCtor(backend, ...args)
          : createFallbackExecutor(backend, args, library);
        return { async execute(ctx, call) {
          await prepareProvider?.(call.providerIdentifier);
          return call.providerIdentifier.startsWith('local_mac_')
            ? nativeExecutor.execute(ctx, call) : executor.execute(ctx, call);
        } };
      },
    };
  }
  return buildFacade(null);
}
