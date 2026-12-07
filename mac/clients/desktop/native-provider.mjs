import { hostname } from 'node:os';
import { subscribe } from './streams.mjs';

export function startNativeProvider({ config, computer, onUnauthorized }) {
  const abort = new AbortController(), calls = new Map();
  let providerId, heartbeat;
  const post = async (frames, session = providerId) => {
    if (!session || abort.signal.aborted) return;
    const response = await fetch(`${config.server}/desktop-capabilities/responses`, {
      method: 'POST', headers: { authorization: `Bearer ${config.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ providerId: session, frames }), redirect: 'error',
      signal: AbortSignal.any([abort.signal, AbortSignal.timeout(15000)]),
    });
    await response.body?.cancel();
    if (!response.ok) {
      const err = new Error(`Computer provider HTTP ${response.status}`);
      err.status = response.status;
      throw err;
    }
  };
  const stripToolHints = tools => (Array.isArray(tools) ? tools : []).map(({ hints: _hints, ...rest }) => rest);
  const buildHelloFrame = (tier = 'full') => {
    const rawTools = Array.isArray(computer.tools) ? computer.tools : [];
    if (tier === 'full') {
      return {
        kind: 'hello',
        label: hostname(),
        tools: rawTools,
        ...(typeof computer.getPlugins === 'function' ? { plugins: computer.getPlugins() } : {}),
      };
    }
    if (tier === 'pre-plugin') {
      return {
        kind: 'hello',
        label: hostname(),
        tools: stripToolHints(rawTools.filter(t => /^(computer_|codex_|cua_)/.test(String(t?.name ?? '')))).slice(0, 32),
      };
    }
    return {
      kind: 'hello',
      label: hostname(),
      tools: stripToolHints(rawTools.filter(t => /^(computer_|codex_)/.test(String(t?.name ?? '')))).slice(0, 32),
    };
  };
  const sendHello = async session => {
    try {
      await post([buildHelloFrame('full')], session);
    } catch (err) {
      if (err?.status !== 400 && err?.status !== 413) throw err;
      try {
        await post([buildHelloFrame('pre-plugin')], session);
      } catch (err2) {
        if (err2?.status !== 400 && err2?.status !== 413) throw err2;
        await post([buildHelloFrame('legacy')], session);
      }
    }
  };
  let unsubscribePluginEvent = typeof computer.onPluginEvent === 'function'
    ? computer.onPluginEvent(evt => void post([{ kind: 'plugin_event', ...evt }]).catch(() => {}))
    : null;
  const cleanupPluginEvents = () => {
    const unsub = unsubscribePluginEvent;
    unsubscribePluginEvent = null;
    if (typeof unsub === 'function') {
      try { unsub(); } catch {}
    }
  };
  const clear = () => { clearInterval(heartbeat); providerId = undefined; for (const call of calls.values()) call.abort(); calls.clear(); };
  const accept = async ({ data }) => {
    if (data.kind === 'welcome') {
      clear(); providerId = data.providerId;
      await sendHello(providerId);
      heartbeat = setInterval(() => post([{ kind: 'ping' }]).catch(() => {}), 10000); heartbeat.unref();
    } else if (data.kind === 'cancel') calls.get(data.requestId)?.abort();
    else if (data.kind === 'call' && !calls.has(data.requestId)) {
      const controller = new AbortController(), session = providerId;
      calls.set(data.requestId, controller);
      void computer.call(data, { signal: AbortSignal.any([abort.signal, controller.signal]),
        onProgress: state => void post([{ kind: 'progress', requestId: data.requestId, state }], session).catch(() => {}),
      }).catch(error => ({ status: 'failed', error: error.message })).then(outcome =>
        post([{ kind: 'result', requestId: data.requestId, outcome }], session)
      ).catch(() => {}).finally(() => calls.delete(data.requestId));
    } else if (data.kind === 'plugin_command' && !calls.has(data.requestId)) {
      const controller = new AbortController(), session = providerId;
      calls.set(data.requestId, controller);
      const runCommand = async () => {
        if (typeof computer.handleCommand !== 'function') {
          throw new Error('Plugin commands are not supported');
        }
        return computer.handleCommand(data.pluginId, data.command, data.args, {
          signal: AbortSignal.any([abort.signal, controller.signal]),
        });
      };
      void runCommand().then(
        result => post([{ kind: 'plugin_command_result', requestId: data.requestId, ok: true, data: result }], session),
        error => post([{ kind: 'plugin_command_result', requestId: data.requestId, ok: false, error: error?.message || 'Plugin command failed' }], session),
      ).catch(() => {}).finally(() => calls.delete(data.requestId));
    }
  };
  // Older Hosts assume macOS; other platforms name themselves so machine IDs match local execution.
  const endpoint = process.platform === 'darwin' ? '/desktop-capabilities/requests'
    : `/desktop-capabilities/requests?platform=${encodeURIComponent(process.platform)}`;
  void subscribe(config, endpoint, accept, abort.signal, {
    onUnauthorized: () => { clear(); cleanupPluginEvents(); computer.close(); onUnauthorized?.(); },
    onDisconnected: () => { clear(); computer.disconnected?.(); },
  });
  return {
    close() { abort.abort(); clear(); cleanupPluginEvents(); computer.close(); },
    async refreshCatalog() {
      if (!providerId || abort.signal.aborted) return false;
      await sendHello(providerId);
      return true;
    },
  };
}
