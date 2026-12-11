// Loaded by the desktop preload (macOS, Windows, Linux). Installs chat message single &
// multi-select delete (message-delete.cjs) on the official renderer, talking to the Host
// through the main process (rokbot-local:list-messages, rokbot-local:delete-messages).
(() => {
  if (typeof document === 'undefined' || typeof window === 'undefined' || window !== window.top) return;
  let ipcRenderer;
  try { ({ ipcRenderer } = require('electron')); } catch { return; }
  if (!ipcRenderer || typeof ipcRenderer.invoke !== 'function') return;
  const messageDelete = require('./message-delete.cjs');

  let locale = '';
  try { locale = ipcRenderer.sendSync('rokbot-local:locale') || ''; } catch {}
  let viewingAgentId = '';
  try { viewingAgentId = ipcRenderer.sendSync('rokbot-local:viewing-agent-get') || ''; } catch {}
  ipcRenderer.on?.('rokbot-local:viewing-agent', (_event, id) => { if (typeof id === 'string') viewingAgentId = id; });

  const start = () => messageDelete.installMessageDelete({
    document,
    window,
    locale,
    getViewingAgentId: () => viewingAgentId,
    listMessages: payload => ipcRenderer.invoke('rokbot-local:list-messages', payload),
    deleteMessages: payload => ipcRenderer.invoke('rokbot-local:delete-messages', payload),
  });

  if (document.readyState === 'loading') window.addEventListener('DOMContentLoaded', start, { once: true });
  else start();
})();
