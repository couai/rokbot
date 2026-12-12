require('./workspace-keys.cjs');
require('./suggestions-composer.cjs');
require('./group-create-loader.cjs');
require('./message-delete-loader.cjs');
require('./settings-nav-loader.cjs');
require('./bot-profile-loader.cjs');
require('./tasks-proactive-loader.cjs');
require('./voice-call-settings-loader.cjs');
require('./voice-call-replay-loader.cjs');
require('./migrate-settings.cjs');
require('./plugin-settings-loader.cjs');
require('./coding-workbench-entry-loader.cjs');
require('./about-settings-loader.cjs');
require('./brand-text-loader.cjs');
require('./voice-mic-agc.cjs');
require('../dist/electron-preload/preload.cjs');
const { ipcRenderer, contextBridge } = require('electron');
contextBridge.exposeInMainWorld('localBot', {
  locale: ipcRenderer.sendSync('rokbot-local:locale'),
  openManagement: () => ipcRenderer.send('rokbot-local:open-management'),
  updateProfile: (id, profile) => ipcRenderer.invoke('rokbot-local:update-profile', { id, profile }),
  connectionStatus: () => ipcRenderer.invoke('rokbot-local:status'),
  mintVoiceCredential: agentId => ipcRenderer.invoke('rokbot-local:voice-credential', agentId),
  getVoicePreference: () => ipcRenderer.invoke('rokbot-local:voice-preference'),
  setVoicePreference: enabled => ipcRenderer.invoke('rokbot-local:voice-preference', enabled),
  onVoicePreferenceChanged: callback => {
    const listener = (_event, enabled) => callback(enabled);
    ipcRenderer.on('rokbot-local:voice-preference', listener);
    return () => ipcRenderer.removeListener('rokbot-local:voice-preference', listener);
  },
  pair: args => ipcRenderer.invoke('rokbot-local:pair', args),
  disconnect: () => ipcRenderer.invoke('rokbot-local:disconnect'),
  listAccounts: () => ipcRenderer.invoke('rokbot-local:accounts-list'),
  switchAccount: accountId => ipcRenderer.invoke('rokbot-local:accounts-switch', { accountId }),
  removeAccount: accountId => ipcRenderer.invoke('rokbot-local:accounts-remove', { accountId }),
  changePassword: payload => ipcRenderer.invoke('rokbot-local:change-password', payload),
  getLocalStatus: () => ipcRenderer.invoke('rokbot-local:local-status'),
  getPlugins: () => ipcRenderer.invoke('rokbot-local:plugins-list'),
  togglePlugin: (pluginId, enabled) => ipcRenderer.invoke('rokbot-local:plugin-toggle', { pluginId, enabled }),
  updatePluginConfig: (pluginId, patch) => ipcRenderer.invoke('rokbot-local:plugin-config', { pluginId, patch }),
  runPluginAction: (pluginId, actionId, payload) => ipcRenderer.invoke('rokbot-local:plugin-action', { pluginId, actionId, payload }),
  getMarketplace: opts => ipcRenderer.invoke('rokbot-local:plugins-marketplace', opts ?? {}),
  installPlugin: payload => ipcRenderer.invoke('rokbot-local:plugin-install', payload ?? {}),
  uninstallPlugin: payload => ipcRenderer.invoke('rokbot-local:plugin-uninstall', payload ?? {}),
  pluginRegistries: payload => ipcRenderer.invoke('rokbot-local:plugin-registries', payload ?? {}),
  openPluginUi: (pluginId, opts) => ipcRenderer.invoke('rokbot-local:plugin-open-ui', { pluginId, ...(opts ?? {}) }),
  pluginCommand: (machineId, pluginId, command, args) => ipcRenderer.invoke('rokbot-local:plugin-command', { machineId, pluginId, command, args }),
  onPluginsChanged: callback => {
    const listener = (_event, snapshot) => callback(snapshot);
    ipcRenderer.on('rokbot-local:plugins-changed', listener);
    return () => ipcRenderer.removeListener('rokbot-local:plugins-changed', listener);
  },
  listAgents: () => ipcRenderer.invoke('rokbot-local:group-list-agents'),
  setGroupMembers: (id, memberAgentIds) => ipcRenderer.invoke('rokbot-local:group-members-set', { id, memberAgentIds }),
  getModelConfig: () => ipcRenderer.invoke('rokbot-local:model-get'),
  getUsage: payload => ipcRenderer.invoke('rokbot-local:usage', payload),
  updateModelConfig: payload => ipcRenderer.invoke('rokbot-local:model-put', payload),
  fetchModelCatalog: payload => ipcRenderer.invoke('rokbot-local:model-catalog', payload),
  testModelConfig: payload => ipcRenderer.invoke('rokbot-local:model-test', payload),
  forceReloadModel: payload => ipcRenderer.invoke('rokbot-local:model-force-reload', payload),
  getSuggestionsSettings: () => ipcRenderer.invoke('rokbot-local:suggestions-settings-get'),
  updateSuggestionsSettings: payload => ipcRenderer.invoke('rokbot-local:suggestions-settings-put', payload),
  addQuickPhrase: text => ipcRenderer.invoke('rokbot-local:suggestions-phrase-add', { text }),
  updateQuickPhrase: (id, text) => ipcRenderer.invoke('rokbot-local:suggestions-phrase-update', { id, text }),
  deleteQuickPhrase: id => ipcRenderer.invoke('rokbot-local:suggestions-phrase-delete', { id }),
  reorderQuickPhrases: ids => ipcRenderer.invoke('rokbot-local:suggestions-phrase-reorder', { ids }),
  downloadAttachmentsZip: payload => ipcRenderer.invoke('rokbot-local:download-attachments-zip', payload),
  // Canvases (renderer extensions/canvas.js): frames over sand-canvas://, data from /local/canvases.
  canvasList: ({ agentId } = {}) => ipcRenderer.invoke('rokbot-local:canvas', { action: 'list', agentId }),
  canvasGet: ({ id } = {}) => ipcRenderer.invoke('rokbot-local:canvas', { action: 'get', id }),
  canvasSetVisibility: ({ id, visibility } = {}) => ipcRenderer.invoke('rokbot-local:canvas', { action: 'visibility', id, visibility }),
  canvasRegenerateLink: ({ id } = {}) => ipcRenderer.invoke('rokbot-local:canvas', { action: 'link', id }),
  canvasDelete: ({ id } = {}) => ipcRenderer.invoke('rokbot-local:canvas', { action: 'delete', id }),
  canvasOpenExternal: url => ipcRenderer.invoke('rokbot-local:canvas', { action: 'open-external', url }),
  canvasFrameUrl: ({ id, theme } = {}) => `sand-canvas://rokbot/${encodeURIComponent(String(id ?? ''))}?theme=${theme === 'dark' ? 'dark' : 'light'}`,
  onOpenCanvas: callback => {
    const listener = (_event, id) => callback(id);
    ipcRenderer.on('rokbot-local:open-canvas', listener);
    return () => ipcRenderer.removeListener('rokbot-local:open-canvas', listener);
  },
  onConnectionChanged: callback => {
    const listener = (_event, status) => callback(status);
    ipcRenderer.on('rokbot-local:connection-changed', listener);
    return () => ipcRenderer.removeListener('rokbot-local:connection-changed', listener);
  },
  tasksOverview: () => ipcRenderer.invoke('rokbot-local:tasks-overview'),
  tasksGet: agentId => ipcRenderer.invoke('rokbot-local:tasks-get', { agentId }),
  tasksMutate: (agentId, payload) => ipcRenderer.invoke('rokbot-local:tasks-mutate', { agentId, payload }),
  tasksNudge: (agentId, payload) => ipcRenderer.invoke('rokbot-local:tasks-nudge', { agentId, payload }),
  proactiveSettingsGet: () => ipcRenderer.invoke('rokbot-local:proactive-settings-get'),
  proactiveSettingsPut: payload => ipcRenderer.invoke('rokbot-local:proactive-settings-put', payload),
  proactiveHistory: opts => ipcRenderer.invoke('rokbot-local:proactive-history', opts ?? {}),
  proactiveTrigger: (agentId, payload) => ipcRenderer.invoke('rokbot-local:proactive-trigger', { agentId, payload }),
  contextInspect: (agentId, opts) => ipcRenderer.invoke('rokbot-local:context-inspect', { agentId, ...(opts ?? {}) }),
  contextCompact: (agentId, payload) => ipcRenderer.invoke('rokbot-local:context-compact', { agentId, ...(payload ?? {}) }),
  listMessages: (agentId, limit) => ipcRenderer.invoke('rokbot-local:list-messages', { agentId, limit }),
  deleteMessages: (agentId, ids) => ipcRenderer.invoke('rokbot-local:delete-messages', { agentId, ids }),
  onTaskProgress: callback => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('rokbot-local:task-progress', listener);
    return () => ipcRenderer.removeListener('rokbot-local:task-progress', listener);
  },
  onAutomations: callback => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('rokbot-local:automations', listener);
    return () => ipcRenderer.removeListener('rokbot-local:automations', listener);
  },
});
