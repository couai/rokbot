// Loaded by the desktop preload (macOS, Windows, Linux). Renders interactive
// Coding Task Cards for chat deep links via context-isolated IPC.
(() => {
  if (typeof document === 'undefined' || typeof window === 'undefined' || window !== window.top) return;
  let ipcRenderer;
  try { ({ ipcRenderer } = require('electron')); } catch { return; }
  if (!ipcRenderer || typeof ipcRenderer.invoke !== 'function') return;
  const codingEntry = require('./coding-workbench-entry.cjs');

  let locale = '';
  try { locale = ipcRenderer.sendSync('rokbot-local:locale') || ''; } catch {}

  const start = () => {
    const ui = codingEntry.installCodingWorkbenchEntry({
      document,
      window,
      locale,
      openWorkbench: opts => ipcRenderer.invoke('rokbot-local:plugin-open-ui', {
        pluginId: 'coding-agents',
        sessionId: opts?.sessionId ?? null,
        machineId: opts?.machineId ?? null,
      }),
      openPluginUi: (pluginId, opts) => ipcRenderer.invoke('rokbot-local:plugin-open-ui', {
        pluginId,
        sessionId: opts?.sessionId ?? null,
        machineId: opts?.machineId ?? null,
      }),
      getPlugins: () => ipcRenderer.invoke('rokbot-local:plugins-list'),
      listAgents: () => ipcRenderer.invoke('rokbot-local:group-list-agents'),
      getSession: ({ machineId, sessionId }) => ipcRenderer.invoke('rokbot-local:plugin-command', {
        machineId: machineId || null,
        pluginId: 'coding-agents',
        command: 'sessions.get',
        args: { sessionId },
      }),
      sendCommand: ({ machineId, command, args }) => ipcRenderer.invoke('rokbot-local:plugin-command', {
        machineId: machineId || null,
        pluginId: 'coding-agents',
        command,
        args: args && typeof args === 'object' ? args : {},
      }),
      onPluginsChanged: cb => {
        if (typeof cb !== 'function') return () => {};
        const listener = (_event, snapshot) => cb(snapshot);
        ipcRenderer.on?.('rokbot-local:plugins-changed', listener);
        return () => ipcRenderer.removeListener?.('rokbot-local:plugins-changed', listener);
      },
    });
    ipcRenderer.on?.('rokbot-local:locale', (_event, next) => {
      if (typeof next === 'string') ui.setLocale(next);
    });
  };

  if (document.readyState === 'loading') window.addEventListener('DOMContentLoaded', start, { once: true });
  else start();
})();
