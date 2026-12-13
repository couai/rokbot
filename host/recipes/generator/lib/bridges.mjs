// Dynamic tail & direct-bundle recovery bridge generator for host-library.cjs,
// sand-eval-library.cjs, and blob-worker-library.cjs (`__rokbotDirectBundle: true`).
// Every minified identifier is resolved via AST locators in `locators.mjs`, and every
// lazy esbuild `__esm` initializer thunk is invoked before reading or mutating bindings.
import { walk } from './ast.mjs';
import {
  locateBlobWorkerSymbols,
  locateHostSymbols,
  locateSandEvalSymbols,
} from './locators.mjs';

export const SHARED_OVERLAY_KEYS = [
  'createContext', 'ConversationStateStructure',
  'RequestContext', 'McpResult', 'McpArgs', 'PrivacyMode', 'ConnectError', 'Code',
  'ActionRequiredError', 'NonRetriableError', 'InputTokenLimitError', 'SandDomainError',
  'errorLogTag', 'ComputerUseArgs', 'ComputerUseAction', 'ScreenshotAction',
  'CursorRule2', 'CursorRuleType', 'CursorRuleTypeGlobal', 'CursorRuleSource',
  'sandTurnDirectionEpochKey', 'computerUseExecutorResource', 'shellExecutorResource',
  'BoxFileUnreadableError', 'buildHostShellArgs', 'SandBoxDaemonUnreachableError',
  'SandBoxNoMonitorAvailableError', 'SandBoxStartFailedError', 'SandBoxNotReadyError',
  'SandBoxCallOutcomeUnknownError', 'SandBoxLookupUnavailableError', 'SandBoxFeatureUnsupportedError',
];

export const HOST_DIRECT_EXPORTS = [
  '__rokbotDirectBundle',
  'AnysphereAgent', 'LoopbackSandBox', 'SharedDesktopSandBox', 'PrivacyMode', 'activateHostLocale',
  'createContext', 'ConversationStateStructure', 'SandHost', 'hostExtensionRegistry',
  'startHostExtensions', 'startGatewayServer', 'bootSandHost', 'getSandRootDir',
  'createHostMcp', 'createBoxSandMcpExec', 'McpResult', 'McpArgs', 'ConnectError', 'Code',
  'ActionRequiredError', 'NonRetriableError', 'InputTokenLimitError',
  'earliestAutomationNextRunAt', 'getSandAgentsRootDir', 'getSandProfilePath',
  'readSandProfileHarness', 'readSandProfileServerId', 'computerUseExecutorResource',
  'shellExecutorResource', 'buildHostShellArgs', 'ComputerUseArgs', 'ComputerUseAction',
  'ScreenshotAction', 'reportHostDiagnostic', 'SandMobilePushNotifier', 'AutoReviewService',
  'SmartModeClassifierResult', 'SAND_AUTO_REVIEW_CLASSIFIER_SYSTEM_PROMPT',
  'CLASSIFY_SAND_AUTO_REVIEW_ACTION_TOOL', 'CursorRule2', 'CursorRuleType',
  'CursorRuleTypeGlobal', 'CursorRuleSource', 'readSandHostEnvironment',
  'sandTurnDirectionEpochKey', 'PROMPT_ACCEPTANCE_STATUSES', 'SAND_DATA_JSON_MAX_BYTES',
  'parseAgentId', 'readSandDataFileIfPresentSync', 'removeSandDataFileSync',
  'reportFallbackUnlessAbsent', 'writeSandDataFileSync', 'createCounter', 'createDeadlinePolicy',
  'brandedHost', 'brandedId', 'assertValidSandAgentId', 'userFormDomainMetricTag',
  'loggerKey', 'metricsKey', 'decideBoxHandBack', 'ExecClientMessage',
  'ExecClientControlMessage', 'RemoteResourceAccessor', 'ExecService',
  'sandLocalToolScopeKey', 'SandDomainError', 'errorLogTag', 'realClock',
  'SandAgentDb', 'SandAgentSessionStore', 'PromptAcceptanceLedger', 'SandRunScheduler',
  'BoxHandoffService', 'BoxFileUnreadableError', 'SandBoxFeatureUnsupportedError',
  'RequestContext', 'RequestContextEnv', 'RequestContextResult', 'RequestContextSuccess',
];

export const HOST_LAZY_SAND_EVAL_EXPORTS = [
  'SandAgentRunner', 'BasePromptBuilder', 'BasePromptExecutor',
  'resolveSandStreamTuning', 'buildSubagentRevivalPrompt', 'createTurnSettle',
  'sanitizePromptSessionUsage', 'createSingleUserComputer', 'resolveSandUserComputer',
  'MemoryFolderView', 'MEMORY_DIRNAME', 'MEMORY_PROFILE_FILENAME', 'MEMORY_LOG_DIRNAME',
  'memoryLogFileName', 'appendMemoryFactToFile', 'parseMemoryFolder', 'recallMemoryFolder',
  'memoryIdFor', 'memoryDedupeKey', 'normalizeMemoryContent', 'removeMemoryFactFromFile',
  'OutputTokensLimitExceededError',
];

export const SAND_EVAL_DIRECT_EXPORTS = [
  '__rokbotDirectBundle',
  'SandAgentRunner', 'BasePromptBuilder', 'BasePromptExecutor', 'AnysphereAgent',
  'resolveSandStreamTuning', 'buildSubagentRevivalPrompt', 'createTurnSettle',
  'sanitizePromptSessionUsage', 'createSingleUserComputer', 'resolveSandUserComputer',
  'sandBaseSystemPromptVariant', 'sandAutomationSubagentSystemPromptVariant',
  'buildSandSubagentSystemPrompt', 'buildSandBaseSystemPromptSections',
  'buildSandAutomationSubagentSystemPromptSections', 'spotlightPromptSection',
  'renderBotFilesPrompt', 'SAND_MODEL_IDENTITY_PROMPT_LINE', 'SAND_SYSTEM_PROMPT_PREAMBLE',
  'MemoryFolderView', 'MEMORY_DIRNAME', 'MEMORY_PROFILE_FILENAME', 'MEMORY_LOG_DIRNAME',
  'memoryLogFileName', 'appendMemoryFactToFile', 'parseMemoryFolder', 'recallMemoryFolder',
  'memoryIdFor', 'memoryDedupeKey', 'normalizeMemoryContent', 'removeMemoryFactFromFile',
  'OutputTokensLimitExceededError',
];

function collectConstNames(source) {
  const consts = new Set();
  for (const stmt of source.ast.program.body) {
    if (stmt.type === 'VariableDeclaration' && stmt.kind === 'const') {
      for (const d of stmt.declarations) {
        if (d.id?.type === 'Identifier') consts.add(d.id.name);
      }
    }
  }
  return consts;
}

function thunkCallsFor(refs) {
  const thunks = new Set();
  for (const r of refs) {
    if (r?.thunk) thunks.add(r.thunk);
  }
  return [...thunks].sort().map(t => `  ${t}();`);
}

function renderShimHelpers(lines, missingMap) {
  for (const [canon, code] of Object.entries(missingMap)) {
    lines.push(code);
  }
}

function renderBindingMap(entries) {
  // entries: Array<[canonName, refOrExpr]> where refOrExpr is either `{ name, thunk }` or `{ expr, isLocal }`
  const refs = [];
  const pairs = [];
  for (const [canon, target] of entries) {
    if (typeof target === 'string') {
      pairs.push(`${canon}: ${target}`);
    } else if (target?.expr) {
      pairs.push(`${canon}: ${target.expr}`);
    } else if (target?.name) {
      refs.push(target);
      pairs.push(`${canon}: ${target.name}`);
    } else {
      throw new Error(`Invalid binding entry for ${canon}`);
    }
  }
  return { thunks: thunkCallsFor(refs), body: `{ ${pairs.join(', ')} }` };
}

function renderDirectFamilyBlock({
  planVar,
  installedVar,
  getFn,
  installFn,
  label,
  sourcePath,
  sourceSha256,
  entries,
  mutableConsts,
  extraSpreadExpr = null,
  extraInstallCall = null,
}) {
  const refs = [];
  const mutable = [];
  const pairs = [];
  for (const [canon, target] of entries) {
    if (!target) continue;
    if (typeof target === 'string') {
      pairs.push(`${canon}: ${target}`);
    } else if (target.expr) {
      pairs.push(`${canon}: ${target.expr}`);
    } else if (target.name) {
      refs.push(target);
      pairs.push(`${canon}: ${target.name}`);
      if (!target.readonly && !mutableConsts.has(target.name)) {
        mutable.push([canon, target.name]);
      }
    }
  }
  const thunks = thunkCallsFor(refs);
  const spreadPrefix = extraSpreadExpr ? `...${extraSpreadExpr}, ` : '';
  const plan = {
    directBundle: true,
    source: sourcePath,
    sourceSha256,
    factoryLifetime: 'direct-bundle',
    bindingPolicy: 'live-lexical-mutation',
    modules: [],
  };

  const lines = [];
  lines.push(`const ${planVar} = ${JSON.stringify(plan)};`);
  lines.push(`let ${installedVar} = false;`);
  lines.push(`const __${getFn}Overrides = Object.create(null);`);
  lines.push(`function ${getFn}() {`);
  for (const t of thunks) lines.push(t);
  lines.push(`  return { ${spreadPrefix}${pairs.join(', ')}, ...__${getFn}Overrides };`);
  lines.push(`}`);
  lines.push(`function ${installFn}(core) {`);
  lines.push(`  if (${installedVar}) throw new Error('${label} recovery already installed');`);
  lines.push(`  if (core && typeof core === 'object') {`);
  for (const t of thunks) lines.push(`  ${t}`);
  lines.push(`    for (const [k, v] of Object.entries(core)) {`);
  lines.push(`      if (v !== undefined) __${getFn}Overrides[k] = v;`);
  lines.push(`    }`);
  for (const [canon, localVar] of mutable) {
    lines.push(`    if (Object.hasOwn(core, ${JSON.stringify(canon)}) && core[${JSON.stringify(canon)}] !== undefined) ${localVar} = core[${JSON.stringify(canon)}];`);
  }
  if (extraInstallCall) {
    lines.push(`    ${extraInstallCall}`);
  }
  lines.push(`  }`);
  lines.push(`  ${installedVar} = true;`);
  lines.push(`  return Object.keys(__${getFn}Overrides);`);
  lines.push(`}`);
  return lines.join('\n');
}

export function buildHostLibraryTail(sourcesByName, _families = []) {
  const hm = sourcesByName['host-main.cjs'];
  const ser = sourcesByName['sand-eval-runner.cjs'];
  const hmLoc = locateHostSymbols(hm);
  const serLoc = locateSandEvalSymbols(ser);
  const consts = collectConstNames(hm);
  consts.delete('__import_meta_url');

  const lines = ['', 'const __rokbotDirectBundle = true;'];

  // Shims only for removed upstream helpers still read on library.* by host/runtime
  lines.push(`function activateHostLocale() {}`);
  lines.push(`class BoxFileUnreadableError extends Error { constructor(m, o) { super(m, o); this.name = 'BoxFileUnreadableError'; } }`);
  lines.push(`const PROMPT_ACCEPTANCE_STATUSES = ['accepted', 'rejected', 'pending', 'unknown-durability'];`);
  lines.push(`function removeSandDataFileSync(p) { try { require('node:fs').unlinkSync(p); } catch (e) { if (e?.code !== 'ENOENT') throw e; } }`);
  lines.push(`const brandedHost = v => v;`);
  lines.push(`const brandedId = v => v;`);
  lines.push(`const loggerKey = { symbol: Symbol.for('sand.logger') };`);
  lines.push(`const metricsKey = { symbol: Symbol.for('sand.metrics') };`);
  lines.push(`function userFormDomainMetricTag(d) { return ({ auth: 'auth', checkout: 'payment', profile: 'other', other: 'other' })[d] ?? 'other'; }`);

  // Ensure direct bindings that come from lazy __esm thunks are initialized cleanly via getter helpers
  const hostMap = new Map([
    ['__rokbotDirectBundle', { expr: 'true' }],
    ['LoopbackSandBox', hmLoc.LoopbackSandBox],
    ['SharedDesktopSandBox', hmLoc.SharedDesktopSandBox],
    ['PrivacyMode', hmLoc.PrivacyMode],
    ['activateHostLocale', 'activateHostLocale'],
    ['createContext', hmLoc.createContext],
    ['ConversationStateStructure', hmLoc.ConversationStateStructure],
    ['SandHost', hmLoc.SandHost],
    ['hostExtensionRegistry', hmLoc.hostExtensionRegistry],
    ['startHostExtensions', hmLoc.startHostExtensions],
    ['startGatewayServer', hmLoc.startGatewayServer],
    ['bootSandHost', hmLoc.bootSandHost],
    ['getSandRootDir', hmLoc.getSandRootDir],
    ['createHostMcp', hmLoc.createHostMcp],
    ['createBoxSandMcpExec', hmLoc.createBoxSandMcpExec],
    ['McpResult', hmLoc.McpResult],
    ['McpArgs', hmLoc.McpArgs],
    ['ConnectError', hmLoc.ConnectError],
    ['Code', hmLoc.Code],
    ['ActionRequiredError', hmLoc.ActionRequiredError],
    ['NonRetriableError', hmLoc.NonRetriableError],
    ['InputTokenLimitError', hmLoc.InputTokenLimitError],
    ['earliestAutomationNextRunAt', hmLoc.earliestAutomationNextRunAt],
    ['getSandAgentsRootDir', hmLoc.getSandAgentsRootDir],
    ['getSandProfilePath', hmLoc.getSandProfilePath],
    ['readSandProfileHarness', hmLoc.readSandProfileHarness],
    ['readSandProfileServerId', hmLoc.readSandProfileServerId],
    ['computerUseExecutorResource', hmLoc.computerUseExecutorResource],
    ['shellExecutorResource', hmLoc.shellExecutorResource],
    ['readExecutorResource', hmLoc.readExecutorResource],
    ['writeExecutorResource', hmLoc.writeExecutorResource],
    ['buildHostShellArgs', hmLoc.buildHostShellArgs],
    ['ComputerUseArgs', hmLoc.ComputerUseArgs],
    ['ComputerUseAction', hmLoc.ComputerUseAction],
    ['ScreenshotAction', hmLoc.ScreenshotAction],
    ['reportHostDiagnostic', hmLoc.reportHostDiagnostic],
    ['SandMobilePushNotifier', hmLoc.SandMobilePushNotifier],
    ['AutoReviewService', hmLoc.AutoReviewService],
    ['SmartModeClassifierResult', hmLoc.SmartModeClassifierResult],
    ['SAND_AUTO_REVIEW_CLASSIFIER_SYSTEM_PROMPT', hmLoc.SAND_AUTO_REVIEW_CLASSIFIER_SYSTEM_PROMPT],
    ['CLASSIFY_SAND_AUTO_REVIEW_ACTION_TOOL', hmLoc.CLASSIFY_SAND_AUTO_REVIEW_ACTION_TOOL],
    ['CursorRule2', hmLoc.CursorRule2],
    ['CursorRuleType', hmLoc.CursorRuleType],
    ['CursorRuleTypeGlobal', hmLoc.CursorRuleTypeGlobal],
    ['CursorRuleSource', hmLoc.CursorRuleSource],
    ['readSandHostEnvironment', hmLoc.readSandHostEnvironment],
    ['sandTurnDirectionEpochKey', hmLoc.sandTurnDirectionEpochKey],
    ['PROMPT_ACCEPTANCE_STATUSES', 'PROMPT_ACCEPTANCE_STATUSES'],
    ['SAND_DATA_JSON_MAX_BYTES', hmLoc.SAND_DATA_JSON_MAX_BYTES],
    ['parseAgentId', hmLoc.parseAgentId],
    ['readSandDataFileIfPresentSync', hmLoc.readSandDataFileIfPresentSync],
    ['removeSandDataFileSync', 'removeSandDataFileSync'],
    ['reportFallbackUnlessAbsent', hmLoc.reportFallbackUnlessAbsent],
    ['writeSandDataFileSync', hmLoc.writeSandDataFileSync],
    ['createCounter', hmLoc.createCounter],
    ['createDeadlinePolicy', hmLoc.createDeadlinePolicy],
    ['brandedHost', 'brandedHost'],
    ['brandedId', 'brandedId'],
    ['assertValidSandAgentId', hmLoc.assertValidSandAgentId],
    ['userFormDomainMetricTag', 'userFormDomainMetricTag'],
    ['loggerKey', 'loggerKey'],
    ['metricsKey', 'metricsKey'],
    ['decideBoxHandBack', hmLoc.decideBoxHandBack],
    ['ExecClientMessage', hmLoc.ExecClientMessage],
    ['ExecClientControlMessage', hmLoc.ExecClientControlMessage],
    ['RemoteResourceAccessor', hmLoc.RemoteResourceAccessor],
    ['ExecService', hmLoc.ExecService],
    ['sandLocalToolScopeKey', hmLoc.sandLocalToolScopeKey],
    ['SandDomainError', hmLoc.SandDomainError],
    ['errorLogTag', hmLoc.errorLogTag],
    ['realClock', hmLoc.realClock],
    ['SandAgentDb', hmLoc.SandAgentDb],
    ['SandAgentSessionStore', hmLoc.SandAgentSessionStore],
    ['PromptAcceptanceLedger', hmLoc.PromptAcceptanceLedger],
    ['SandRunScheduler', hmLoc.SandRunScheduler],
    ['BoxHandoffService', hmLoc.BoxHandoffService],
    ['BoxFileUnreadableError', 'BoxFileUnreadableError'],
    ['SandBoxFeatureUnsupportedError', hmLoc.SandBoxFeatureUnsupportedError],
    ['RequestContext', hmLoc.RequestContext],
    ['RequestContextEnv', hmLoc.RequestContextEnv],
    ['RequestContextResult', hmLoc.RequestContextResult],
    ['RequestContextSuccess', hmLoc.RequestContextSuccess],
    // Lazy cross-bundle direct exports forwarded from sand-eval-library
    ['AnysphereAgent', { expr: 'getSandEvalLib().AnysphereAgent' }],
  ]);

  const sharedKeysInHm = SHARED_OVERLAY_KEYS.filter(k => hostMap.has(k));
  const sharedOverlayRender = renderBindingMap(sharedKeysInHm.map(k => [k, hostMap.get(k)]));

  lines.push(`function getSandEvalLib() {`);
  lines.push(`  if (__sandEvalLib) return __sandEvalLib;`);
  lines.push(`  __sandEvalLib = require(__sandEvalLibPath());`);
  lines.push(`  __sandEvalLib.setSharedCoreBindings(getSharedCanonicalOverlay());`);
  lines.push(`  return __sandEvalLib;`);
  lines.push(`}`);
  lines.push(`function getSharedCanonicalOverlay() {`);
  for (const t of sharedOverlayRender.thunks) lines.push(t);
  lines.push(`  return ${sharedOverlayRender.body};`);
  lines.push(`}`);

  // Core family
  lines.push(renderDirectFamilyBlock({
    planVar: 'coreRecoveryPlan',
    installedVar: 'recoveredCoreInstalled',
    getFn: 'getCoreRecoveryBindings',
    installFn: 'installRecoveredCore',
    label: 'Core',
    sourcePath: 'sand-host/host-main.cjs',
    sourceSha256: hm.sha256,
    mutableConsts: consts,
    entries: [
      ['SandRunScheduler', hmLoc.SandRunScheduler],
      ['PromptAcceptanceLedger', hmLoc.PromptAcceptanceLedger],
      ['BoxHandoffService', hmLoc.BoxHandoffService],
    ],
  }));

  lines.push(renderDirectFamilyBlock({
    planVar: 'storageRecoveryPlan',
    installedVar: 'recoveredStorageInstalled',
    getFn: 'getStorageRecoveryBindings',
    installFn: 'installRecoveredStorage',
    label: 'Storage',
    sourcePath: 'sand-host/host-main.cjs',
    sourceSha256: hm.sha256,
    mutableConsts: consts,
    entries: [
      ['SandAgentDb', hmLoc.SandAgentDb],
      ['SandAgentSessionStore', hmLoc.SandAgentSessionStore],
      ['PromptAcceptanceLedger', hmLoc.PromptAcceptanceLedger],
      ['SandRunScheduler', hmLoc.SandRunScheduler],
      ['publishTranscriptMutation', hmLoc.publishTranscriptMutation],
    ],
  }));

  lines.push(renderDirectFamilyBlock({
    planVar: 'workerPoolRecoveryPlan',
    installedVar: 'recoveredWorkerPoolInstalled',
    getFn: 'getWorkerPoolRecoveryBindings',
    installFn: 'installRecoveredWorkerPool',
    label: 'Worker pool',
    sourcePath: 'sand-host/host-main.cjs',
    sourceSha256: hm.sha256,
    mutableConsts: consts,
    entries: [
      ['SandAgentDb', hmLoc.SandAgentDb],
      ['SandAgentSessionStore', hmLoc.SandAgentSessionStore],
      ['__import_meta_url', { name: '__import_meta_url' }],
    ],
  }));

  lines.push(renderDirectFamilyBlock({
    planVar: 'hostKernelRecoveryPlan',
    installedVar: 'recoveredHostKernelInstalled',
    getFn: 'getHostKernelRecoveryBindings',
    installFn: 'installRecoveredHostKernel',
    label: 'Host kernel',
    sourcePath: 'sand-host/host-main.cjs',
    sourceSha256: hm.sha256,
    mutableConsts: consts,
    entries: [
      ['SandHost', hmLoc.SandHost],
      ['HostGatewayApi', hmLoc.HostGatewayApi],
      ['GATEWAY_METHOD_DECLARATIONS', hmLoc.GATEWAY_METHOD_DECLARATIONS],
      ['AutomationRuntime', hmLoc.AutomationRuntime],
      ['SandSecretStoreFailedError', hmLoc.SandSecretStoreFailedError],
      ['startGatewayServer', hmLoc.startGatewayServer],
      ['startHostExtensions', hmLoc.startHostExtensions],
      ['classifyGatewayCommandError', hmLoc.classifyGatewayCommandError],
    ],
  }));

  lines.push(renderDirectFamilyBlock({
    planVar: 'hostFlowRecoveryPlan',
    installedVar: 'recoveredHostFlowInstalled',
    getFn: 'getHostFlowRecoveryBindings',
    installFn: 'installRecoveredHostFlow',
    label: 'Host flow',
    sourcePath: 'sand-host/host-main.cjs',
    sourceSha256: hm.sha256,
    mutableConsts: consts,
    extraSpreadExpr: 'getSandEvalLib().getTurnSettleRecoveryBindings()',
    extraInstallCall: 'getSandEvalLib().installRecoveredTurnSettle(core);',
    entries: [
      ['SendPipeline', hmLoc.SendPipeline],
      ['TurnExecutionRegistry', hmLoc.TurnExecutionRegistry],
      ['TranscriptManager', hmLoc.TranscriptManager],
      ['createSendMessageEntry', hmLoc.createSendMessageEntry],
      ['nextEntryId', hmLoc.nextEntryId],
      ['PromptAcceptanceLedger', hmLoc.PromptAcceptanceLedger],
      ['BoxHandoffService', hmLoc.BoxHandoffService],
    ],
  }));

  lines.push(renderDirectFamilyBlock({
    planVar: 'hostExecutionRecoveryPlan',
    installedVar: 'recoveredHostExecutionInstalled',
    getFn: 'getHostExecutionRecoveryBindings',
    installFn: 'installRecoveredHostExecution',
    label: 'Host execution/session',
    sourcePath: 'sand-host/host-main.cjs',
    sourceSha256: hm.sha256,
    mutableConsts: consts,
    extraSpreadExpr: '{ SandAgentRunner: getSandEvalLib().SandAgentRunner }',
    entries: [
      ['TranscriptManager', hmLoc.TranscriptManager],
      ['SessionRuntime', hmLoc.SessionRuntime],
      ['RunLifecycle', hmLoc.RunLifecycle],
      ['AgentLifecycle', hmLoc.AgentLifecycle],
      ['AgentToAgentMessaging', hmLoc.AgentToAgentMessaging],
      ['AutomationRuntime', hmLoc.AutomationRuntime],
      ['BackgroundWakes', hmLoc.BackgroundWakes],
      ['SandRunScheduler', hmLoc.SandRunScheduler],
      ['classifyAgentError', hmLoc.classifyAgentError],
      ['publishTranscriptMutation', hmLoc.publishTranscriptMutation],
    ],
  }));

  lines.push(renderDirectFamilyBlock({
    planVar: 'hostSessionRecoveryPlan',
    installedVar: 'recoveredHostSessionInstalled',
    getFn: 'getHostSessionRecoveryBindings',
    installFn: 'installRecoveredHostSession',
    label: 'Host session',
    sourcePath: 'sand-host/host-main.cjs',
    sourceSha256: hm.sha256,
    mutableConsts: consts,
    entries: [
      ['SessionRuntime', hmLoc.SessionRuntime],
      ['SandAgentSessionStore', hmLoc.SandAgentSessionStore],
      ['AgentLifecycle', hmLoc.AgentLifecycle],
      ['RunLifecycle', hmLoc.RunLifecycle],
    ],
  }));

  lines.push(renderDirectFamilyBlock({
    planVar: 'computerRecoveryPlan',
    installedVar: 'recoveredComputerInstalled',
    getFn: 'getComputerRecoveryBindings',
    installFn: 'installRecoveredComputer',
    label: 'Computer/Box',
    sourcePath: 'sand-host/host-main.cjs',
    sourceSha256: hm.sha256,
    mutableConsts: consts,
    extraSpreadExpr: 'getSandEvalLib().getComputerRunnerRecoveryBindings()',
    extraInstallCall: 'getSandEvalLib().installRecoveredComputerRunner(core);',
    entries: [
      ['LoopbackSandBox', hmLoc.LoopbackSandBox],
      ['SharedDesktopSandBox', hmLoc.SharedDesktopSandBox],
      ['createSandBox', hmLoc.createSandBox],
      ['formatSandBoxStartupSummary', hmLoc.formatSandBoxStartupSummary],
      ['shellExecutorResource', hmLoc.shellExecutorResource],
      ['computerUseExecutorResource', hmLoc.computerUseExecutorResource],
      ['readExecutorResource', hmLoc.readExecutorResource],
      ['writeExecutorResource', hmLoc.writeExecutorResource],
      ['buildHostShellArgs', hmLoc.buildHostShellArgs],
      ['BoxFileUnreadableError', 'BoxFileUnreadableError'],
      ['SandBoxFeatureUnsupportedError', hmLoc.SandBoxFeatureUnsupportedError],
      ['SandBoxDaemonUnreachableError', hmLoc.SandBoxDaemonUnreachableError],
      ['SandBoxNoMonitorAvailableError', hmLoc.SandBoxNoMonitorAvailableError],
      ['SandBoxStartFailedError', hmLoc.SandBoxStartFailedError],
      ['SandBoxNotReadyError', hmLoc.SandBoxNotReadyError],
      ['realClock', hmLoc.realClock],
      ['reportHostDiagnostic', hmLoc.reportHostDiagnostic],
    ],
  }));

  const bridgeExports = [
    'getSandEvalLib', 'getSharedCanonicalOverlay',
    'coreRecoveryPlan', 'getCoreRecoveryBindings', 'installRecoveredCore',
    'storageRecoveryPlan', 'getStorageRecoveryBindings', 'installRecoveredStorage',
    'workerPoolRecoveryPlan', 'getWorkerPoolRecoveryBindings', 'installRecoveredWorkerPool',
    'hostKernelRecoveryPlan', 'getHostKernelRecoveryBindings', 'installRecoveredHostKernel',
    'hostFlowRecoveryPlan', 'getHostFlowRecoveryBindings', 'installRecoveredHostFlow',
    'hostExecutionRecoveryPlan', 'getHostExecutionRecoveryBindings', 'installRecoveredHostExecution',
    'hostSessionRecoveryPlan', 'getHostSessionRecoveryBindings', 'installRecoveredHostSession',
    'computerRecoveryPlan', 'getComputerRecoveryBindings', 'installRecoveredComputer',
  ];

  // Static module.exports object with live getters for mutable/lazy bindings
  lines.push(`module.exports = {`);
  for (const name of bridgeExports) {
    lines.push(`  ${name},`);
  }
  lines.push(`};`);

  const allGetterProps = [];
  for (const name of HOST_DIRECT_EXPORTS) {
    const target = hostMap.get(name);
    if (!target) {
      throw new Error(`HOST_DIRECT_EXPORTS missing mapping for ${name}`);
    }
    if (typeof target === 'string') {
      allGetterProps.push(`  ${name}: { enumerable: true, get: () => ${target} },`);
    } else if (target.expr) {
      allGetterProps.push(`  ${name}: { enumerable: true, get: () => ${target.expr} },`);
    } else {
      const thunkCall = target.thunk ? `${target.thunk}(), ` : '';
      allGetterProps.push(`  ${name}: { enumerable: true, get: () => (${thunkCall}${target.name}) },`);
    }
  }
  for (const name of HOST_LAZY_SAND_EVAL_EXPORTS) {
    allGetterProps.push(`  ${name}: { enumerable: true, get: () => getSandEvalLib().${name} },`);
  }
  for (const [planProp, getProp, installProp, fam] of [
    ['toolFrameworkRecoveryPlan', 'getToolFrameworkRecoveryBindings', 'installRecoveredToolFramework', 'toolFramework'],
    ['engineRecoveryPlan', 'getEngineRecoveryBindings', 'installRecoveredEngine', 'engine'],
    ['promptToolsRecoveryPlan', 'getPromptToolsRecoveryBindings', 'installRecoveredPromptTools', 'promptTools'],
    ['harnessRecoveryPlan', 'getHarnessRecoveryBindings', 'installRecoveredHarness', 'harness'],
  ]) {
    allGetterProps.push(`  ${planProp}: { enumerable: true, get: () => getSandEvalLib().${planProp} },`);
    if (fam === 'harness') {
      allGetterProps.push(`  ${getProp}: { enumerable: true, value: () => ({ ...getSandEvalLib().${getProp}(), ...getSharedCanonicalOverlay(), createTurnSettle: getSandEvalLib().createTurnSettle, sanitizePromptSessionUsage: getSandEvalLib().sanitizePromptSessionUsage }) },`);
    } else {
      allGetterProps.push(`  ${getProp}: { enumerable: true, value: () => ({ ...getSandEvalLib().${getProp}(), ...getSharedCanonicalOverlay() }) },`);
    }
    allGetterProps.push(`  ${installProp}: { enumerable: true, value: core => getSandEvalLib().${installProp}(core) },`);
  }

  lines.push(`Object.defineProperties(module.exports, {\n${allGetterProps.join('\n')}\n});`);
  lines.push('');

  return {
    tail: lines.join('\n'),
    exported: [
      ...HOST_DIRECT_EXPORTS,
      ...HOST_LAZY_SAND_EVAL_EXPORTS,
      ...bridgeExports,
      'harnessRecoveryPlan', 'getHarnessRecoveryBindings', 'installRecoveredHarness',
      'engineRecoveryPlan', 'getEngineRecoveryBindings', 'installRecoveredEngine',
      'promptToolsRecoveryPlan', 'getPromptToolsRecoveryBindings', 'installRecoveredPromptTools',
      'toolFrameworkRecoveryPlan', 'getToolFrameworkRecoveryBindings', 'installRecoveredToolFramework',
    ],
  };
}

export function buildSandEvalLibraryTail(sourcesByName, _families = []) {
  const se = sourcesByName['sand-eval-runner.cjs'];
  const serLoc = locateSandEvalSymbols(se);
  const consts = collectConstNames(se);

  const lines = ['', 'const __rokbotDirectBundle = true;'];
  lines.push(`function sanitizePromptSessionUsage(u) { return u; }`);
  lines.push(`function jsonSchemaCompat(schema) { return { jsonSchema: schema }; }`);
  lines.push(`let __sharedCoreBindings = {};`);

  const serMap = new Map([
    ['__rokbotDirectBundle', { expr: 'true' }],
    ['SandAgentRunner', serLoc.SandAgentRunner],
    ['BasePromptBuilder', serLoc.BasePromptBuilder],
    ['BasePromptExecutor', serLoc.BasePromptExecutor],
    ['AnysphereAgent', serLoc.AnysphereAgent],
    ['resolveSandStreamTuning', serLoc.resolveSandStreamTuning],
    ['buildSubagentRevivalPrompt', serLoc.buildSubagentRevivalPrompt],
    ['createTurnSettle', serLoc.createTurnSettle],
    ['sanitizePromptSessionUsage', 'sanitizePromptSessionUsage'],
    ['createSingleUserComputer', serLoc.createSingleUserComputer],
    ['resolveSandUserComputer', serLoc.resolveSandUserComputer],
    ['sandBaseSystemPromptVariant', serLoc.sandBaseSystemPromptVariant],
    ['sandAutomationSubagentSystemPromptVariant', serLoc.sandAutomationSubagentSystemPromptVariant],
    ['buildSandSubagentSystemPrompt', serLoc.buildSandSubagentSystemPrompt],
    ['buildSandBaseSystemPromptSections', serLoc.buildSandBaseSystemPromptSections],
    ['buildSandAutomationSubagentSystemPromptSections', serLoc.buildSandAutomationSubagentSystemPromptSections],
    ['spotlightPromptSection', serLoc.spotlightPromptSection],
    ['renderBotFilesPrompt', serLoc.renderBotFilesPrompt],
    ['SAND_MODEL_IDENTITY_PROMPT_LINE', serLoc.SAND_MODEL_IDENTITY_PROMPT_LINE],
    ['SAND_SYSTEM_PROMPT_PREAMBLE', serLoc.SAND_SYSTEM_PROMPT_PREAMBLE],
    ['MemoryFolderView', serLoc.MemoryFolderView],
    ['MEMORY_DIRNAME', serLoc.MEMORY_DIRNAME],
    ['MEMORY_PROFILE_FILENAME', serLoc.MEMORY_PROFILE_FILENAME],
    ['MEMORY_LOG_DIRNAME', serLoc.MEMORY_LOG_DIRNAME],
    ['memoryLogFileName', serLoc.memoryLogFileName],
    ['appendMemoryFactToFile', serLoc.appendMemoryFactToFile],
    ['parseMemoryFolder', serLoc.parseMemoryFolder],
    ['recallMemoryFolder', serLoc.recallMemoryFolder],
    ['memoryIdFor', serLoc.memoryIdFor],
    ['memoryDedupeKey', serLoc.memoryDedupeKey],
    ['normalizeMemoryContent', serLoc.normalizeMemoryContent],
    ['removeMemoryFactFromFile', serLoc.removeMemoryFactFromFile],
    ['OutputTokensLimitExceededError', serLoc.OutputTokensLimitExceededError],
  ]);

  // Shared overlay targets that exist directly inside sand-eval-runner.cjs
  const sharedSerRefs = [
    ['ConversationStateStructure', serLoc.ConversationStateStructure],
    ['RequestContext', serLoc.RequestContext],
    ['McpResult', serLoc.McpResult],
    ['McpArgs', serLoc.McpArgs],
    ['PrivacyMode', serLoc.PrivacyMode],
    ['ConnectError', serLoc.ConnectError],
    ['Code', serLoc.Code],
    ['ActionRequiredError', serLoc.ActionRequiredError],
    ['NonRetriableError', serLoc.NonRetriableError],
    ['InputTokenLimitError', serLoc.InputTokenLimitError],
    ['ComputerUseArgs', serLoc.ComputerUseArgs],
    ['ComputerUseAction', serLoc.ComputerUseAction],
    ['ScreenshotAction', serLoc.ScreenshotAction],
    ['CursorRule2', serLoc.CursorRule2],
    ['CursorRuleType', serLoc.CursorRuleType],
    ['CursorRuleTypeGlobal', serLoc.CursorRuleTypeGlobal],
    ['CursorRuleSource', serLoc.CursorRuleSource],
    ['computerUseExecutorResource', serLoc.computerUseExecutorResource],
    ['shellExecutorResource', serLoc.shellExecutorResource],
    ['buildHostShellArgs', serLoc.buildHostShellArgs],
    ['SandBoxDaemonUnreachableError', serLoc.SandBoxDaemonUnreachableError],
    ['SandBoxNoMonitorAvailableError', serLoc.SandBoxNoMonitorAvailableError],
    ['SandBoxStartFailedError', serLoc.SandBoxStartFailedError],
    ['SandBoxNotReadyError', serLoc.SandBoxNotReadyError],
    ['SandBoxCallOutcomeUnknownError', serLoc.SandBoxCallOutcomeUnknownError],
    ['SandBoxLookupUnavailableError', serLoc.SandBoxLookupUnavailableError],
  ];

  const overlayThunks = thunkCallsFor(sharedSerRefs.map(([, ref]) => ref));
  lines.push(`function setSharedCoreBindings(shared) {`);
  lines.push(`  __sharedCoreBindings = { ...shared };`);
  for (const t of overlayThunks) lines.push(t);
  for (const [canon, ref] of sharedSerRefs) {
    if (!consts.has(ref.name)) {
      lines.push(`  if (shared[${JSON.stringify(canon)}] !== undefined) ${ref.name} = shared[${JSON.stringify(canon)}];`);
    }
  }
  lines.push(`}`);
  lines.push(`function getSharedCanonicalOverlay() { return __sharedCoreBindings || {}; }`);

  lines.push(renderDirectFamilyBlock({
    planVar: 'turnSettleRecoveryPlan',
    installedVar: 'recoveredTurnSettleInstalled',
    getFn: 'getTurnSettleRecoveryBindings',
    installFn: 'installRecoveredTurnSettle',
    label: 'Turn settle',
    sourcePath: 'sand-host/sand-eval-runner.cjs',
    sourceSha256: se.sha256,
    mutableConsts: consts,
    entries: [
      ['createTurnSettle', serLoc.createTurnSettle],
      ['runMemoryExtraction', serLoc.runMemoryExtraction],
      ['turnEndedOnSilentToolCalls', serLoc.turnEndedOnSilentToolCalls],
    ],
  }));

  lines.push(renderDirectFamilyBlock({
    planVar: 'computerRunnerRecoveryPlan',
    installedVar: 'recoveredComputerRunnerInstalled',
    getFn: 'getComputerRunnerRecoveryBindings',
    installFn: 'installRecoveredComputerRunner',
    label: 'Computer runner',
    sourcePath: 'sand-host/sand-eval-runner.cjs',
    sourceSha256: se.sha256,
    mutableConsts: consts,
    entries: [
      ['createComputerTool', serLoc.createComputerTool],
      ['createScreenshotTool', serLoc.createScreenshotTool],
      ['ToolCall', serLoc.ToolCall],
      ['WriteArgs', serLoc.WriteArgs],
      ['readExecutorResource', serLoc.readExecutorResource],
      ['writeExecutorResource', serLoc.writeExecutorResource],
      ['shellExecutorResource', serLoc.shellExecutorResource],
      ['computerUseExecutorResource', serLoc.computerUseExecutorResource],
      ['buildHostShellArgs', serLoc.buildHostShellArgs],
      ['realClock', serLoc.realClock],
      ['SandBoxCallOutcomeUnknownError', serLoc.SandBoxCallOutcomeUnknownError],
      ['SandBoxLookupUnavailableError', serLoc.SandBoxLookupUnavailableError],
      ['SandBoxDaemonUnreachableError', serLoc.SandBoxDaemonUnreachableError],
      ['SandBoxNoMonitorAvailableError', serLoc.SandBoxNoMonitorAvailableError],
      ['SandBoxStartFailedError', serLoc.SandBoxStartFailedError],
      ['SandBoxNotReadyError', serLoc.SandBoxNotReadyError],
    ],
  }));

  lines.push(renderDirectFamilyBlock({
    planVar: 'toolFrameworkRecoveryPlan',
    installedVar: 'recoveredToolFrameworkInstalled',
    getFn: 'getToolFrameworkRecoveryBindings',
    installFn: 'installRecoveredToolFramework',
    label: 'Tool framework',
    sourcePath: 'sand-host/sand-eval-runner.cjs',
    sourceSha256: se.sha256,
    mutableConsts: consts,
    entries: [
      ['McpArgs', serLoc.McpArgs],
      ['McpResult', serLoc.McpResult],
      ['McpSuccess', serLoc.McpSuccess],
      ['McpTextContent', serLoc.McpTextContent],
      ['McpToolCall', serLoc.McpToolCall],
      ['McpToolResult', serLoc.McpToolResult],
      ['McpToolResultContentItem', serLoc.McpToolResultContentItem],
      ['ToolCall', serLoc.ToolCall],
      ['WriteArgs', serLoc.WriteArgs],
      ['createStringResult', serLoc.createStringResult],
      ['jsonSchema', 'jsonSchemaCompat'],
      ['readExecutorResource', serLoc.readExecutorResource],
      ['writeExecutorResource', serLoc.writeExecutorResource],
    ],
  }));

  lines.push(renderDirectFamilyBlock({
    planVar: 'engineRecoveryPlan',
    installedVar: 'recoveredEngineInstalled',
    getFn: 'getEngineRecoveryBindings',
    installFn: 'installRecoveredEngine',
    label: 'Engine',
    sourcePath: 'sand-host/sand-eval-runner.cjs',
    sourceSha256: se.sha256,
    mutableConsts: consts,
    entries: [
      ['AbstractUserMessageActionHandler', serLoc.AbstractUserMessageActionHandler],
      ['fromRedactedCoreMessages', serLoc.fromRedactedCoreMessages],
      ['PrivacyCapability', serLoc.PrivacyCapability],
      ['hasProjectSendMessageReminderForCurrentRequest', { expr: 'undefined' }],
      ['projectSendMessageReminderKindForCurrentRequest', serLoc.projectSendMessageReminderKindForCurrentRequest],
      ['createProjectSendMessageVisibilityReminder', serLoc.createProjectSendMessageVisibilityReminder],
      ['OutputTokensLimitExceededError', serLoc.OutputTokensLimitExceededError],
    ],
  }));

  lines.push(renderDirectFamilyBlock({
    planVar: 'promptToolsRecoveryPlan',
    installedVar: 'recoveredPromptToolsInstalled',
    getFn: 'getPromptToolsRecoveryBindings',
    installFn: 'installRecoveredPromptTools',
    label: 'Prompt/tools',
    sourcePath: 'sand-host/sand-eval-runner.cjs',
    sourceSha256: se.sha256,
    mutableConsts: consts,
    entries: [
      ['RegistryResourceAccessor', serLoc.RegistryResourceAccessor],
      ['defaultSandRunnerGates', serLoc.defaultSandRunnerGates],
      ['enabledMemoryTypes', serLoc.enabledMemoryTypes],
      ['readExecutorResource', serLoc.readExecutorResource],
      ['spotlightPromptSection', serLoc.spotlightPromptSection],
      ['renderBotFilesPrompt', serLoc.renderBotFilesPrompt],
      ['SAND_MODEL_IDENTITY_PROMPT_LINE', serLoc.SAND_MODEL_IDENTITY_PROMPT_LINE],
      ['SAND_SYSTEM_PROMPT_PREAMBLE', serLoc.SAND_SYSTEM_PROMPT_PREAMBLE],
      ['SAND_EXECUTOR_LEAN_UNTRUSTED_CONTENT_SECTION', serLoc.SAND_EXECUTOR_LEAN_UNTRUSTED_CONTENT_SECTION],
      ['sandBaseSystemPromptVariant', serLoc.sandBaseSystemPromptVariant],
      ['sandAutomationSubagentSystemPromptVariant', serLoc.sandAutomationSubagentSystemPromptVariant],
      ['buildSandSubagentSystemPrompt', serLoc.buildSandSubagentSystemPrompt],
      ['buildSandBaseSystemPromptSections', serLoc.buildSandBaseSystemPromptSections],
      ['buildSandAutomationSubagentSystemPromptSections', serLoc.buildSandAutomationSubagentSystemPromptSections],
      ['TURN_TOOL_BUILDERS', serLoc.TURN_TOOL_BUILDERS],
      ['TURN_TOOL_BUILDERS_BY_VOLATILITY', serLoc.TURN_TOOL_BUILDERS_BY_VOLATILITY],
      ['resolveSandTurnToolDecisions', serLoc.resolveSandTurnToolDecisions],
      ['sandToolCallExecutionTimeoutMs', serLoc.sandToolCallExecutionTimeoutMs],
      ['SandBoxDaemonUnreachableError', serLoc.SandBoxDaemonUnreachableError],
      ['SandBoxNoMonitorAvailableError', serLoc.SandBoxNoMonitorAvailableError],
      ['SandBoxStartFailedError', serLoc.SandBoxStartFailedError],
      ['SandBoxNotReadyError', serLoc.SandBoxNotReadyError],
      ['SandBoxCallOutcomeUnknownError', serLoc.SandBoxCallOutcomeUnknownError],
      ['SandBoxLookupUnavailableError', serLoc.SandBoxLookupUnavailableError],
    ],
  }));

  lines.push(renderDirectFamilyBlock({
    planVar: 'harnessRecoveryPlan',
    installedVar: 'recoveredHarnessInstalled',
    getFn: 'getHarnessRecoveryBindings',
    installFn: 'installRecoveredHarness',
    label: 'Harness',
    sourcePath: 'sand-host/sand-eval-runner.cjs',
    sourceSha256: se.sha256,
    mutableConsts: consts,
    entries: [
      ['SandAgentRunner', serLoc.SandAgentRunner],
      ['AnysphereAgent', serLoc.AnysphereAgent],
      ['createTurnAgentComposition', serLoc.createTurnAgentComposition],
      ['createTurnSettle', serLoc.createTurnSettle],
      ['sanitizePromptSessionUsage', 'sanitizePromptSessionUsage'],
      ['connectorScopeOfSend', serLoc.connectorScopeOfSend],
      ['SandBoxDaemonUnreachableError', serLoc.SandBoxDaemonUnreachableError],
      ['SandBoxNoMonitorAvailableError', serLoc.SandBoxNoMonitorAvailableError],
      ['SandBoxStartFailedError', serLoc.SandBoxStartFailedError],
      ['SandBoxNotReadyError', serLoc.SandBoxNotReadyError],
      ['SandBoxCallOutcomeUnknownError', serLoc.SandBoxCallOutcomeUnknownError],
      ['SandBoxLookupUnavailableError', serLoc.SandBoxLookupUnavailableError],
    ],
  }));

  const bridgeExports = [
    'setSharedCoreBindings', 'getSharedCanonicalOverlay',
    'turnSettleRecoveryPlan', 'getTurnSettleRecoveryBindings', 'installRecoveredTurnSettle',
    'computerRunnerRecoveryPlan', 'getComputerRunnerRecoveryBindings', 'installRecoveredComputerRunner',
    'toolFrameworkRecoveryPlan', 'getToolFrameworkRecoveryBindings', 'installRecoveredToolFramework',
    'engineRecoveryPlan', 'getEngineRecoveryBindings', 'installRecoveredEngine',
    'promptToolsRecoveryPlan', 'getPromptToolsRecoveryBindings', 'installRecoveredPromptTools',
    'harnessRecoveryPlan', 'getHarnessRecoveryBindings', 'installRecoveredHarness',
  ];

  lines.push(`module.exports = {`);
  for (const name of bridgeExports) {
    lines.push(`  ${name},`);
  }
  lines.push(`};`);

  const serGetterProps = [];
  for (const name of SAND_EVAL_DIRECT_EXPORTS) {
    const target = serMap.get(name);
    if (!target) throw new Error(`SAND_EVAL_DIRECT_EXPORTS missing mapping for ${name}`);
    if (typeof target === 'string') {
      serGetterProps.push(`  ${name}: { enumerable: true, get: () => ${target} },`);
    } else if (target.expr) {
      serGetterProps.push(`  ${name}: { enumerable: true, get: () => ${target.expr} },`);
    } else {
      const thunkCall = target.thunk ? `${target.thunk}(), ` : '';
      serGetterProps.push(`  ${name}: { enumerable: true, get: () => (${thunkCall}${target.name}) },`);
    }
  }
  lines.push(`Object.defineProperties(module.exports, {\n${serGetterProps.join('\n')}\n});`);
  lines.push('');

  return {
    tail: lines.join('\n'),
    exported: [...SAND_EVAL_DIRECT_EXPORTS, ...bridgeExports],
  };
}

export function buildBlobWorkerLibraryTail(sourcesByName, _families = []) {
  const bw = sourcesByName['agent-isolation/agent-store-worker.cjs'];
  const bwLoc = locateBlobWorkerSymbols(bw);
  const consts = collectConstNames(bw);

  const lines = [
    '',
    '// Original automatic worker entry removed; runtime owns lifecycle.',
    'const __rokbotDirectBundle = true;',
    renderDirectFamilyBlock({
      planVar: 'blobWorkerRecoveryPlan',
      installedVar: 'recoveredBlobWorkerInstalled',
      getFn: 'getBlobWorkerRecoveryBindings',
      installFn: 'installRecoveredBlobWorker',
      label: 'Blob worker',
      sourcePath: 'sand-host/agent-isolation/agent-store-worker.cjs',
      sourceSha256: bw.sha256,
      mutableConsts: consts,
      entries: [
        ['main', bwLoc.main],
        ['openConversationBlobDb', bwLoc.openConversationBlobDb],
        ['openConfiguredConversationBlobDb', bwLoc.openConfiguredConversationBlobDb],
        ['refuseSandDataDatabaseLinksSync', bwLoc.refuseSandDataDatabaseLinksSync],
        ['checkSandDataDatabaseSync', bwLoc.checkSandDataDatabaseSync],
        ['applyStorePragmas', bwLoc.applyStorePragmas],
        ['findPendingRecovery', bwLoc.findPendingRecovery],
        ['DISK_RECOVERY', bwLoc.DISK_RECOVERY],
        ['AgentStoreBlobDb', bwLoc.AgentStoreBlobDb],
      ],
    }),
    `module.exports = { __rokbotDirectBundle, blobWorkerRecoveryPlan, getBlobWorkerRecoveryBindings, installRecoveredBlobWorker };`,
    '',
  ];

  return {
    tail: lines.join('\n'),
    bindings: ['main', 'openConversationBlobDb', 'openConfiguredConversationBlobDb', 'refuseSandDataDatabaseLinksSync', 'checkSandDataDatabaseSync', 'applyStorePragmas', 'findPendingRecovery', 'AgentStoreBlobDb'],
    sharedBindings: ['DISK_RECOVERY'],
  };
}
