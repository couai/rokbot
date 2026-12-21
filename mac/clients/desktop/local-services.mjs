// Unavailable local-app errors attach error.localFailure ({ code, detail }, read via localFailureFor).
// main.mjs 后续应优先用 error.localFailure（覆盖其默认的 edge/handler-failed 失败码）。
import { rokText } from './i18n.mjs';
import { createConnectorHandlers } from './connectors.mjs';
import { externalHttpUrl } from './external-url.mjs';
import { createLinkPreview } from './link-preview.mjs';
import { createClientPersistence } from './client-persistence.mjs';
import { createDictation } from './dictation.mjs';
import { fetchSandMachines } from './sand-machines.mjs';
import { createAvatarImageGenerator } from './avatar-image.mjs';
export const auth = {
  kind: "logged-in",
  authId: "rokbot-local-workspace",
  email: "",
  displayName: "本地工作区",
  profileReady: true,
  isAnysphereUser: false,
  freshness: 0,
};
export const theme = {
  preference: "system",
  resolved: "light",
  systemAccentColor: null,
};
export const language = { preference: "en", resolved: "en" };
export const experiments = {
  featureGates: {
    sand_create_temporal_agents: false,
    sand_client_pause: false,
    grok_bot_box_harness_turns_blocked: false,
    sand_profile_photo_edit: true,
    sand_teach_by_demonstration: true,
    publish_user_skills: true,
    agent_prompted_cookie_sync: true,
    sand_voice_call: false,
    sand_voice_resumption: false,
  },
  dynamicConfigs: {},
};
export const boot = {
  mainEdge: "served",
  theme,
  language,
  experiments,
  isAssistiveTechEnabled: false,
  isEgressTunnelEnabled: false,
  isWebauthnProxyEnabled: true,
  isBotColorInChatEnabled: false,
  egressTunnelStatus: { enabled: false, active: false },
  rosterPhotos: null,
  computerUseHelperName: "Grok Bot Computer Use",
};
const access = {
  state: "granted",
  reason: "none",
  privacyDisclaimerRequired: false,
  purchasableTiers: [],
  proAndSuperGrokPlansGrantAccess: false,
  isUnified: false,
};
export function probeLocalMethod(trusted, declared, call, method) {
  return { ok: Boolean(trusted), value: Boolean(trusted && declared.has(method) && call?.supports(method)) };
}

export function localFailureFor(error) {
  const failure = error?.localFailure;
  if (!failure || typeof failure.code !== 'string' || !failure.code) return null;
  return {
    code: failure.code,
    detail: typeof failure.detail === 'string' ? failure.detail : (error?.message ?? ''),
  };
}

function localUnavailableError(detail, code = 'device-tool/unavailable') {
  const error = new Error(detail);
  error.localFailure = { code, detail };
  return error;
}

/**
 * Methods of each RPC edge in the official preload. The minified declaration
 * helper is renamed per build (`t()` in 0.71.2, `n()` in 1.1.0). Edges other
 * than `main` declare their methods inline; `main` keeps everything else.
 */
export function desktopEdges(preload) {
  const declared = source => [...source.matchAll(/([A-Za-z_$][\w$]*):[A-Za-z_$][\w$]*\(\)\.(?:args|noArgs)/g)].map(match => match[1]);
  const counts = new Map();
  for (const name of declared(preload)) counts.set(name, (counts.get(name) ?? 0) + 1);
  const others = new Map();
  for (const match of preload.matchAll(/\("([a-z][a-z-]*)",\{methods:\{/g)) {
    if (match[1] === 'main') continue;
    let end = match.index + match[0].length - 1;
    for (let depth = 0; end < preload.length; end++) {
      if (preload[end] === '{') depth++;
      else if (preload[end] === '}' && --depth === 0) break;
    }
    const names = declared(preload.slice(match.index, end));
    others.set(match[1], new Set(names));
    for (const name of names) counts.set(name, counts.get(name) - 1);
  }
  return { main: new Set([...counts].filter(([, count]) => count > 0).map(([name]) => name)), others };
}

export async function createLocalServices(profile, window, { command, request, attachment, attachmentHandlers = {}, connection, disconnect, notifications, updater, pickAvatarFile, openExternal, settings = {}, appVersion, persistence = createClientPersistence(profile), emit = () => {} }) {
  const linkPreview = createLinkPreview({ profile });
  let restartRequest = null;
  const known = {
    getLinkMetadata: args => linkPreview.getMetadata(args),
    resolveAttachmentMedia: attachment,
    ...attachmentHandlers,
    // 0.71.2 sends a finished recording; 1.1.0 streams it through the dictation methods.
    transcribeAudio: ({ audio, mimeType, language }) => request('/local/audio/transcriptions', {
      audioBase64: Buffer.from(audio).toString('base64'), mimeType,
      ...(language ? { language } : {}),
    }, AbortSignal.timeout(120000)),
    ...createDictation({ request, emit: value => emit('dictation-text', value) }),
    // Reading a reply aloud. The Host answers in the TextToSpeech JSON shape { audio, mimeType };
    // the renderer wants { audioBase64, mimeType } and plays it as a data: URL.
    synthesizeSpeech: async ({ text, voiceId } = {}) => {
      const reply = await request('/local/audio/speech', { text, ...(voiceId ? { voiceId } : {}) },
        AbortSignal.timeout(60000), 'POST', { Accept: 'application/json' });
      if (typeof reply?.audio !== 'string' || typeof reply?.mimeType !== 'string') {
        throw new Error(rokText('Host 没有返回语音。', 'The Host returned no speech audio.'));
      }
      return { audioBase64: reply.audio, mimeType: reply.mimeType };
    },
    openSelfHostedConnection: connection,
    loginCursor: connection,
    logoutCursor: disconnect,
    addCursorAccount: connection,
    pickAvatarFile,
    // Avatar editor > Generate: a data: URL from the Host image model (see avatar-image.mjs).
    generateAgentAvatarImage: createAvatarImageGenerator({ request }),
    listGrokBotAgentFiles: ({ agentId }) => request(`/local/files?agentId=${encodeURIComponent(agentId)}`, null, AbortSignal.timeout(15000), 'GET'),
    uploadGrokBotAgentFile: ({ agentId, fileName, contentType, bytes }) => request('/local/files',
      { agentId, fileName, contentType, base64: Buffer.from(bytes).toString('base64') }, AbortSignal.timeout(60000)),
    deleteGrokBotAgentFile: async ({ agentId, name }) => { await request('/local/files', { agentId, name }, AbortSignal.timeout(15000), 'DELETE'); },
    // 1.1.0 also lists files a cloud Bot keeps per user; Host Bots keep only their library.
    listGrokBotUserStoreFiles: () => ({ files: [] }),
    deleteGrokBotUserStoreFile: () => null,
    getAutoReviewInstructions: async () => (await command('getHostSettings')).autoReviewInstructions ?? { isEnabled: false, allowInstructions: [], blockInstructions: [] },
    setAutoReviewInstructions: async ({ instructions }) => {
      await command('setHostSettings', { autoReviewInstructions: instructions });
      return (await command('getHostSettings')).autoReviewInstructions;
    },
    getDesktopNotificationPreferences: () => notifications.getPreferences(),
    setDesktopNotificationPreferences: ({ preferences }) => notifications.setPreferences(preferences),
    setComposingAgent: () => null,
    clearLocalToolApprovals: () => null,
    peekUsageWarningAssignment: () => null,
    getCursorWeeklyUsage: () => null,
    reportClientFailure: () => null,
    getTimeZone: () => ({
      detectedTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      overrideTimeZone: null,
    }),
    signalBoxIntent: () => null,
    setComputerViewOpen: () => null,
    getOnboardingSeen: () => true,
    setOnboardingSeen: () => null,
    markDeepLinksReady: () => null,
    setViewingAgent: ({ agentId }) => notifications.noteViewingAgent(agentId),
    getCursorPrReviewPreferences: () => ({}),
    getCursorUsageSummary: () => null,
    getBoxMigrationStatus: () => null,
    getBoxHostPhase: () => "settled",
    getTeamMemberPolicy: () => null,
    // null lets the original migration read Host pins; [] would mean a cloud-side clear.
    getServerPinnedAgents: () => null,
    // These are desktop IPC methods; the Host persists both in its settings RPC.
    getHostPinnedAgents: async () => (await command('getHostSettings')).pinnedAgentIds ?? null,
    setHostPinnedAgents: async ({ pinnedAgentIds }) =>
      (await command('setHostSettings', { pinnedAgentIds })).pinnedAgentIds ?? null,
    getHostSidebarSections: async () => (await command('getHostSettings')).sidebarSections ?? null,
    setHostSidebarSections: async ({ sections }) =>
      (await command('setHostSettings', { sidebarSections: sections })).sidebarSections ?? null,

    getCursorAuthStatus: () => auth,
    getCursorLoginFlight: () => ({ kind: "idle" }),
    listCursorAccounts: () => ({
      accounts: [auth],
      activeAccountId: auth.authId,
      corrupt: false,
    }),
    getCursorSelectedTeam: () => ({ selectedTeamId: null, fallback: null }),
    listCursorTeamMemberships: () => [],
    listCursorTeamMembers: () => ({ members: [] }),
    getGrokBotInviteByEmailEligibility: () => 'unknown',
    // 1.7.0 checks SCIM/Okta Bot creation availability before opening the local "+ Create a Bot" flow.
    // An unimplemented error maps to undefined and blocks creation with "Couldn't check how to create Bots".
    getOktaBotCreateAvailability: () => ({ kind: 'unavailable' }),
    createOktaBot: () => ({ kind: 'unserved' }),
    findOktaCreatedBot: () => ({ agentId: null }),
    getCursorAvatar: () => null,
    getSandAccess: () => access,
    getSandAccessFresh: () => access,
    getGrokBotTermsRecord: () => ({ seenAtMs: Date.now(), version: 1 }),
    getThemeState: () => theme,
    getLanguageState: () => language,
    getExperimentsSnapshot: () => experiments,
    getWindowState: () => ({
      isMaximized: window.isMaximized(),
      isFullScreen: window.isFullScreen(),
      isFocused: window.isFocused(),
    }),
    isWindowShown: () => window.isVisible() && !window.isMinimized(),
    minimizeWindow: () => window.minimize(),
    focusWindow: () => window.focus(),
    closeWindow: () => window.close(),
    toggleMaximizeWindow: () =>
      window.isMaximized() ? window.unmaximize() : window.maximize(),
    ...persistence,
    getEgressTunnelEnabled: () => false,
    getEgressTunnelForcedByAdmin: () => false,
    claimEgressTunnel: () => null,
    getWebauthnProxyEnabled: () => true,
    getBotColorInChatEnabled: () => false,
    getEgressTunnelStatus: () => boot.egressTunnelStatus,
    getNotificationPreferences: () => notifications.getPreferences(),
    getHardwareAcceleration: () => true,
    getUpdateStatus: () => updater ? updater.status() : ({
      state: { type: "disabled", reason: "disabled-by-env" },
      currentVersion: appVersion,
      currentTrack: "stable",
      trackOverride: null,
      buildDefaultTrack: null,
      availableTracks: ["stable"],
      isTrackManagedByPolicy: true,
      delivery: "package-manager",
      isBelowMinimumVersion: false,
      autoUpdateWhenIdle: false,
    }),
    checkForUpdates: () => updater ? updater.check({ download: true }) : known.getUpdateStatus(),
    setUpdateTrack: args => updater ? updater.setTrack(args) : known.getUpdateStatus(),
    setAutoUpdateWhenIdle: args => updater ? updater.setAutoUpdateWhenIdle(args) : known.getUpdateStatus(),
    quitAndInstallUpdate: args => updater ? updater.quitAndInstall(args) : ({ status: 'unsupported' }),
    getCredentialsState: () => ({
      connections: [],
      credentials: [],
      catalogRevision: "local",
    }),
    ...createConnectorHandlers({ command, openExternal }),
    getCursorPrivacyModeEnabled: () => false,
    getCursorStorageAllowed: () => false,
    getCursorUnifyCta: () => null,
    // The original signed-out answers: nothing is offered and nothing is sent to a cloud account.
    getCursorTrainingOptIn: () => "unavailable",
    getCursorTrainingSetting: () => "signed-out",
    getCursorBonfireStatus: () => ({ kind: "ineligible" }),
    getLocalPitmanState: () => ({ isRecorderReady: false, session: null }),
    // Upstream meaning (main-app.cjs applicationMenu): a pending *request from the user* to restart,
    // made from the app menu, not "an update is staged". The renderer answers a non-null value by
    // calling confirmRestartToUpdate and then quitAndInstallUpdate at once, without a dialog. So
    // reporting every staged update here made the app install and quit on each start (#27).
    // The staged update itself is shown through getUpdateStatus (state "ready").
    getPendingRestartToUpdate: () => restartRequest,
    confirmRestartToUpdate: ({ version } = {}) => {
      if (restartRequest?.version === version) restartRequest = null;
      return null;
    },
    getMicrosoftTeamsAccountLinkStatus: () => ({ links: [], teamEnablement: null }),
    getCurrentMachineMessagesEnabled: () => false,
    getMessagesCapabilities: () => ({ read: false, send: false }),
    setMessagesCapabilities: () => { throw new Error(rokText('信息服务不可用。', 'Messages service unavailable.')); },
    getMacMailSendEnabled: () => false,
    setMacMailSendEnabled: () => { throw new Error(rokText('邮件发送服务不可用。', 'Mail send service unavailable.')); },
    getLocalToolActionGrant: () => ({ granted: false }),
    setLocalToolActionGrant: () => ({ stored: false }),
    // No existing device-tool permission or Obsidian vault schema exists in local-services.mjs;
    // return minimal usable unavailable shapes and throw device-tool/unavailable errors for actions.
    readDeviceToolPermission: () => ({ tools: {}, unavailable: true }),
    requestDeviceToolPermission: () => { throw localUnavailableError(rokText('本机应用权限服务不可用。', 'Local device tool permission service unavailable.')); },
    openDeviceToolPermissionSettings: () => { throw localUnavailableError(rokText('本机应用权限设置不可用。', 'Local device tool permission settings unavailable.')); },
    disconnectDeviceTool: () => { throw localUnavailableError(rokText('本机应用连接服务不可用。', 'Local device tool service unavailable.')); },
    readObsidianVault: () => ({ vault: null, available: false }),
    chooseObsidianVault: () => { throw localUnavailableError(rokText('Obsidian 仓库连接不可用。', 'Obsidian vault connection unavailable.')); },
    clearObsidianVault: () => { throw localUnavailableError(rokText('Obsidian 仓库连接不可用。', 'Obsidian vault connection unavailable.')); },
    getDesktopNotificationPermission: () => ({ status: 'granted', canOpenSettings: false }),
    requestDesktopNotificationPermission: () => ({ status: 'granted', canOpenSettings: false }),
    openDesktopNotificationSettings: () => false,
    listSecrets: () => [],
    listMeetings: () => [],
    listMessagesAllowedRecipients: () => [],
    listComputerUseAllowedApps: () => [],
    attachProdBoxStatus: () => ({ enabled: false }),
    getGrokBotAutomationPurchase: () => null,
    getSandMachines: () => fetchSandMachines({ request, command, signal: AbortSignal.timeout(10000) }),
    getFinanceOverview: () => ({ connections: [] }),
    forceReconnectGateway: async () => { await command("listAgents"); return { connected: true }; },
    openExternal: async ({ url }) => {
      if (url?.startsWith('rokbot-local:')) return null;
      const target = externalHttpUrl(url);
      if (!target) throw new Error(rokText('链接地址无效。', 'Invalid link address.'));
      await openExternal(target);
      return null;
    },
    getComputerProxyAccess: () => ({ kind: 'reachable' }),
    reprobeComputerProxy: () => null,
    recheckNetworkBlock: () => null,
    getCursorPrepaidCardCheck: () => null,
    getGrokBotGlobalPreference: () => null,
    setGrokBotGlobalPreference: () => null,
    getGrokBotAgentPreferenceTrialOptIn: () => false,
    setGrokBotAgentPreferenceTrialOptIn: () => false,
    getMcpTeamCatalog: () => [],
    getPersonalTailnetExitNode: () => null,
    setPersonalTailnetExitNode: () => null,
    updatePersonalTailnetCas: () => null,
    getGrokBotPaymentsTeamPlacement: () => null,
    listCanvasAccessRequests: () => ({ kind: 'ready', requests: [] }),
    resolveCanvasAccessRequest: () => { throw localUnavailableError(rokText('画布访问请求服务不可用。', 'Canvas access request service unavailable.')); },
    listGrokBotMeetingAccounts: () => [],
    listGrokBotVaultNeedsTeamSecrets: () => ({ secrets: [] }),
    listLibraryOrders: () => [],
    referenceWirePhotos: () => [],
    setBotUpdateChoice: () => null,
    stopLocalPitmanMeeting: () => null,
    openChangelog: () => null,
    relayDesktopEdgeFailure: () => null,
    recordCloudAgentLivePreviewFailure: () => null,
    wireCall: async ({ route, body } = {}) => {
      // The renderer still asks Cursor's team roster over wireCall. A local workspace has no
      // remote team, so an empty roster is the successful result (not an unimplemented RPC).
      if (route === 'cursor:aiserver.v1.DashboardService/GetTeams') {
        return { kind: 'reply', json: { teams: [] } };
      }
      if (typeof route === 'string' && route.startsWith('box:')) {
        const method = route.slice('box:'.length);
        if (!method) return { kind: 'rpc', code: 'invalid_argument', message: 'Missing box wireCall method' };
        try {
          const value = await command(method, body ?? {});
          return { kind: 'reply', json: value ?? null };
        } catch (error) {
          return { kind: 'rpc', code: 'unknown', message: error?.message ?? String(error) };
        }
      }
      return { kind: 'rpc', code: 'unimplemented', message: 'Local RokBot Host uses box harness' };
    },
    getHostSettings: () => command("getHostSettings"),
    setHostSettings: (args) => command("setHostSettings", args),
  };
  Object.assign(known, settings);
  const supports = method => typeof method === 'string' && Object.hasOwn(known, method) && typeof known[method] === 'function';
  const call = async (method, args = {}) => {
    if (supports(method)) return known[method](args);
    if (
      /^(report|note|expose|log|setTitleBar|setUnreadFilter|setWindow|markGrokBotTerms)/.test(
        method,
      )
    )
      return null;
    console.error("[missing local method]", method);
    throw new Error(`Local desktop does not implement ${method}`);
  };
  // For a "restart to update" menu or tray item: the renderer picks the request up and installs.
  const requestRestartToUpdate = version => {
    if (typeof version !== 'string' || !version) return;
    restartRequest = { version };
    emit('restart-to-update', restartRequest);
  };
  // Passive compatibility notices above are not implemented capabilities.
  return Object.assign(call, { supports, requestRestartToUpdate });
}
