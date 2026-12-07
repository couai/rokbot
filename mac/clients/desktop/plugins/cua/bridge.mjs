import { CuaProcess, findCuaDriver } from './process.mjs';

export const CUA_APP = Object.freeze({ bundleId: 'ai.cua.driver', name: 'Cua Driver' });

const DEFAULT_MAX_TOOLS = 48;
const VALID_CUA_TOOL = /^cua_[a-z][a-z0-9_]{1,63}$/;
const PERMISSION_ERROR_RE = /permissions_pending|accessibility|screen recording|tcc|axerror|not trusted|permission denied.*assistive/i;

const PRIORITY_RAW_TOOLS = [
  'list_apps',
  'list_windows',
  'get_window_state',
  'get_desktop_state',
  'get_accessibility_tree',
  'get_screen_size',
  'screenshot',
  'click',
  'double_click',
  'right_click',
  'move',
  'move_cursor',
  'get_cursor_position',
  'drag',
  'scroll',
  'type_text',
  'set_value',
  'press_key',
  'hotkey',
  'clipboard_read',
  'clipboard_write',
  'launch_app',
  'kill_app',
  'bring_to_front',
  'set_window_frame',
  'invoke_menu',
  'verify_state',
  'zoom',
  'page',
  'parse_visual_regions',
  'run_steps',
  'check_permissions',
  'health_report',
  'wait',
];

const PRIORITY_RANK = new Map(PRIORITY_RAW_TOOLS.map((name, index) => [name, index]));

const text = value => typeof value === 'string' && value.trim().length > 0;

/**
 * Normalize a raw `cua-driver` MCP tool name into a validated `cua_<snake_case>` identifier.
 */
export function normalizeCuaToolName(rawName) {
  if (typeof rawName !== 'string') return null;
  let normalized = rawName.trim().toLowerCase()
    .replace(/[-.\s]+/g, '_')
    .replace(/[^a-z0-9_]/g, '')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '');
  if (!normalized || /^cua_?$/.test(normalized)) return null;
  if (!normalized.startsWith('cua_')) normalized = `cua_${normalized}`;
  return VALID_CUA_TOOL.test(normalized) ? normalized : null;
}

function normalizeImageItem(item) {
  const rawData = typeof item?.data === 'string' ? item.data.trim() : '';
  if (!rawData) return null;
  const dataUrlMatch = /^data:([^;,]+)?(?:;[^,]*)?;base64,(.*)$/is.exec(rawData);
  const mimeType = (dataUrlMatch?.[1] || item?.mimeType || 'image/png').trim().toLowerCase();
  const data = dataUrlMatch ? dataUrlMatch[2] : rawData;
  if (!data) return null;
  return { type: 'image', data, mimeType };
}

/**
 * Normalize MCP `tools/call` output into the `{ isError, content }` contract expected by `native-mcp.mjs`.
 */
export function normalizeMcpOutput(rawResult) {
  const rawContent = Array.isArray(rawResult?.content) ? rawResult.content : [];
  const content = [];
  for (const item of rawContent) {
    if (!item || typeof item !== 'object') continue;
    if (item.type === 'text') {
      content.push({ type: 'text', text: String(item.text ?? '') });
    } else if (item.type === 'image') {
      const image = normalizeImageItem(item);
      if (image) content.push(image);
    } else {
      content.push({ type: 'text', text: JSON.stringify(item) });
    }
  }
  if (!content.length) {
    content.push({ type: 'text', text: rawResult?.isError ? 'Cua Driver action failed' : 'ok' });
  }
  return { isError: Boolean(rawResult?.isError), content };
}

function isPermissionError(value) {
  return typeof value === 'string' && PERMISSION_ERROR_RE.test(value);
}

function sanitizeSchema(schema) {
  if (schema && typeof schema === 'object' && !Array.isArray(schema)) return schema;
  return { type: 'object', properties: {} };
}

function buildToolCatalog(rawTools, maxTools) {
  const candidates = [];
  const seenExternal = new Set();
  for (const raw of rawTools ?? []) {
    if (!raw || typeof raw !== 'object' || typeof raw.name !== 'string') continue;
    const externalName = normalizeCuaToolName(raw.name);
    if (!externalName || seenExternal.has(externalName)) continue;
    seenExternal.add(externalName);
    const strippedRaw = externalName.slice(4);
    const rank = PRIORITY_RANK.get(raw.name.trim().toLowerCase())
      ?? PRIORITY_RANK.get(strippedRaw)
      ?? Number.MAX_SAFE_INTEGER;
    candidates.push({
      rank,
      rawName: raw.name,
      tool: {
        name: externalName,
        description: typeof raw.description === 'string' && raw.description.trim()
          ? raw.description.trim()
          : `Cua Driver tool ${raw.name}`,
        inputSchema: sanitizeSchema(raw.inputSchema),
      },
    });
  }

  candidates.sort((a, b) => {
    if (a.rank !== b.rank) return a.rank - b.rank;
    return a.tool.name < b.tool.name ? -1 : a.tool.name > b.tool.name ? 1 : 0;
  });

  const selected = candidates.slice(0, Math.max(0, maxTools));
  const rawByExternalName = new Map();
  const tools = [];
  for (const entry of selected) {
    rawByExternalName.set(entry.tool.name, entry.rawName);
    tools.push(entry.tool);
  }
  return { tools, rawByExternalName };
}

/**
 * Bridge local `cua-driver mcp` into the RokBot DesktopCapabilities provider contract.
 */
export async function createCuaBridge({
  root,
  decideLocalUse,
  enabled = () => true,
  executable,
  findExecutable = findCuaDriver,
  processFactory = options => new CuaProcess(options),
  maxTools = DEFAULT_MAX_TOOLS,
  env = process.env,
  platform = process.platform,
} = {}) {
  executable ??= await findExecutable({ env, platform });
  if (!executable) {
    return {
      backend: 'cua',
      executable: null,
      available: false,
      tools: [],
      stop() {},
      close() {},
      async call() {
        return { status: 'failed', error: 'Cua Driver is not installed on this computer.' };
      },
    };
  }

  let activeProcess = null;
  let ready = null;
  let closed = false;

  function clearConnection() {
    const proc = activeProcess;
    activeProcess = null;
    ready = null;
    proc?.close?.();
  }

  async function connection() {
    if (closed) throw new Error('Cua Driver provider is closed');
    if (ready) return ready;
    const proc = processFactory({
      executable,
      args: ['mcp'],
      cwd: root,
      env,
      onExit: () => {
        if (activeProcess === proc) {
          activeProcess = null;
          ready = null;
        }
      },
    });
    activeProcess = proc;
    ready = proc.initialize()
      .then(() => proc)
      .catch(error => {
        if (activeProcess === proc) clearConnection();
        else proc.close?.();
        throw error;
      });
    return ready;
  }

  let tools = [];
  let rawByExternalName = new Map();
  try {
    const client = await connection();
    const discovered = await client.listTools();
    ({ tools, rawByExternalName } = buildToolCatalog(discovered, maxTools));
  } catch {
    clearConnection();
    return {
      backend: 'cua',
      executable,
      available: false,
      tools: [],
      stop() {},
      close() {},
      async call() {
        return { status: 'failed', error: 'Cua Driver failed to initialize.' };
      },
    };
  }

  if (!tools.length) {
    clearConnection();
    return {
      backend: 'cua',
      executable,
      available: false,
      tools: [],
      stop() {},
      close() {},
      async call() {
        return { status: 'failed', error: 'Cua Driver exposed no supported tools.' };
      },
    };
  }

  const stop = () => {
    clearConnection();
  };

  const close = () => {
    closed = true;
    clearConnection();
  };

  return {
    backend: 'cua',
    executable,
    available: true,
    tools,
    stop,
    close,
    async call(request = {}, { signal } = {}) {
      try {
        if (closed || !enabled()) {
          return { status: 'failed', error: 'Cua Driver local execution is disabled' };
        }
        if (!text(request.conversationId)) {
          return { status: 'failed', error: 'Bot identity required' };
        }
        const rawName = rawByExternalName.get(request.toolId);
        if (!rawName) {
          return { status: 'failed', error: 'Unknown Cua Driver capability' };
        }
        const decision = await decideLocalUse({
          approvalId: request.approvalId,
          serverAuthoritative: request.authorizedApp === CUA_APP.bundleId,
          authorization: { kind: request.authorizedApp === CUA_APP.bundleId ? 'approval' : 'none' },
          describes: { action: 'use-app', target: CUA_APP.bundleId, recipient: CUA_APP.bundleId },
        });
        if (decision.kind === 'ask') return { status: 'ask', app: CUA_APP };
        if (decision.kind !== 'allow') return { status: 'failed', error: 'Cua Driver access declined' };
        signal?.throwIfAborted();

        const client = await connection();
        const rawResult = await client.callTool(rawName, request.arguments ?? {}, { signal });
        const normalized = normalizeMcpOutput(rawResult);
        const combinedText = normalized.content
          .filter(item => item.type === 'text')
          .map(item => item.text)
          .join('\n');
        if (normalized.isError && isPermissionError(combinedText)) {
          return { status: 'needs_permission' };
        }
        return { status: 'done', outputJson: JSON.stringify(normalized) };
      } catch (error) {
        const message = error?.message || 'Cua Driver call failed';
        if (isPermissionError(message)) return { status: 'needs_permission' };
        return { status: 'failed', error: message };
      }
    },
  };
}
