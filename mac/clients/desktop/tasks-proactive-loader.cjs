// Loaded by the desktop preload (macOS, Windows, Linux). Installs the shared Task Progress
// strip/drawer, sidebar progress badges, and Proactive Interaction settings pane on the
// official renderer, communicating with the Host via main-process IPC channels.
(() => {
  if (typeof document === 'undefined' || typeof window === 'undefined' || window !== window.top) return;
  let ipcRenderer;
  try { ({ ipcRenderer } = require('electron')); } catch { return; }
  if (!ipcRenderer || typeof ipcRenderer.invoke !== 'function') return;
  const tasksProactive = require('./tasks-proactive.cjs');

  let locale = '';
  try { locale = ipcRenderer.sendSync('rokbot-local:locale') || ''; } catch {}
  let viewingAgentId = '';
  try { viewingAgentId = ipcRenderer.sendSync('rokbot-local:viewing-agent-get') || ''; } catch {}
  let controller = null;
  ipcRenderer.on?.('rokbot-local:viewing-agent', (_event, id) => {
    if (typeof id !== 'string' || id === viewingAgentId) return;
    viewingAgentId = id;
    controller?.onAgentChange?.(id);
  });

  const start = () => {
    controller = tasksProactive.installTasksProactive({
      document,
      window,
      locale,
      getViewingAgentId: () => viewingAgentId,
      listOverview: () => ipcRenderer.invoke('rokbot-local:tasks-overview'),
      getSnapshot: (agentId) => ipcRenderer.invoke('rokbot-local:tasks-get', { agentId }),
      mutateTask: (agentId, payload) => ipcRenderer.invoke('rokbot-local:tasks-mutate', { agentId, payload }),
      nudgeTask: (agentId, payload) => ipcRenderer.invoke('rokbot-local:tasks-nudge', { agentId, payload }),
      getProactiveSettings: () => ipcRenderer.invoke('rokbot-local:proactive-settings-get'),
      saveProactiveSettings: (payload) => ipcRenderer.invoke('rokbot-local:proactive-settings-put', payload),
      getProactiveHistory: (opts) => ipcRenderer.invoke('rokbot-local:proactive-history', opts ?? {}),
      triggerProactive: (agentId, payload) => ipcRenderer.invoke('rokbot-local:proactive-trigger', { agentId, payload }),
      onTaskProgress: (cb) => {
        const listener = (_event, payload) => cb(payload);
        ipcRenderer.on('rokbot-local:task-progress', listener);
        return () => ipcRenderer.removeListener('rokbot-local:task-progress', listener);
      },
    });
    globalThis.__rokbotTasksProactiveController = controller;
    ipcRenderer.on?.('rokbot-local:locale', (_event, next) => { if (typeof next === 'string') controller?.setLocale?.(next); });
  };
  if (document.readyState === 'loading') window.addEventListener('DOMContentLoaded', start, { once: true });
  else start();
})();
