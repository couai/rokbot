// Semantic AST locators for f998b54 esbuild-minified CJS bundles
// (`host-main.cjs`, `sand-eval-runner.cjs`, `agent-isolation/agent-store-worker.cjs`).
// Every locator operates on the parsed AST and FAILS CLOSED if 0 or >1 candidates match.
import { walk } from './ast.mjs';

function slice(source, node) {
  return source.text.slice(node.start, node.end);
}

function failAmbiguous(source, label, candidates) {
  const detail = candidates
    .slice(0, 8)
    .map(c => `${c.name}@${c.start ?? '?'}`)
    .join(', ');
  throw new Error(`${source.name}: locator "${label}" expected 1 match, found ${candidates.length} [${detail}]`);
}

function one(source, label, candidates) {
  if (candidates.length !== 1) failAmbiguous(source, label, candidates);
  return candidates[0];
}

function getAssignedIdentifiersInStmt(stmt, out) {
  if (!stmt) return;
  if (stmt.type === 'ExpressionStatement') {
    const visitExpr = expr => {
      if (!expr) return;
      if (expr.type === 'AssignmentExpression' && expr.left?.type === 'Identifier') {
        out.set(expr.left.name, expr.right);
      } else if (expr.type === 'SequenceExpression') {
        for (const sub of expr.expressions) visitExpr(sub);
      }
    };
    visitExpr(stmt.expression);
  }
}

function unwrapClassExpression(node) {
  if (!node) return null;
  if (node.type === 'ClassExpression' || node.type === 'ClassDeclaration') return node;
  return null;
}

function classMethodNames(clsNode) {
  const names = new Set();
  const body = clsNode?.body?.body;
  if (!Array.isArray(body)) return names;
  for (const el of body) {
    if ((el.type === 'ClassMethod' || el.type === 'ClassProperty') && el.key?.type === 'Identifier') {
      names.add(el.key.name);
    }
  }
  return names;
}

/**
 * Index all top-level bindings and __esm initializer thunks in a minified CJS bundle.
 */
export function buildBundleIndex(source) {
  const vars = new Map();
  const funcs = new Map();
  const classes = new Map();
  const esmBindings = new Map();
  const varToThunk = new Map();
  const thunks = [];

  for (const stmt of source.ast.program.body) {
    if (stmt.type === 'FunctionDeclaration' && stmt.id?.name) {
      funcs.set(stmt.id.name, { name: stmt.id.name, node: stmt, statement: stmt, start: stmt.start, end: stmt.end });
    } else if (stmt.type === 'ClassDeclaration' && stmt.id?.name) {
      classes.set(stmt.id.name, { name: stmt.id.name, node: stmt, statement: stmt, start: stmt.start, end: stmt.end });
    } else if (stmt.type === 'VariableDeclaration') {
      for (const decl of stmt.declarations) {
        if (decl.id?.type !== 'Identifier') continue;
        const name = decl.id.name;
        vars.set(name, { name, declarator: decl, statement: stmt, init: decl.init, start: decl.start, end: decl.end });

        const init = decl.init;
        if (
          init?.type === 'CallExpression'
          && init.callee?.type === 'Identifier'
          && init.arguments.length === 1
          && (init.arguments[0]?.type === 'FunctionExpression' || init.arguments[0]?.type === 'ArrowFunctionExpression')
          && init.arguments[0].body?.type === 'BlockStatement'
        ) {
          const fnNode = init.arguments[0];
          const assigned = new Map();
          for (const innerStmt of fnNode.body.body) {
            getAssignedIdentifiersInStmt(innerStmt, assigned);
          }
          if (assigned.size > 0) {
            thunks.push({ thunkName: name, helperName: init.callee.name, fnNode, assigned });
            for (const [varName, rhsNode] of assigned.entries()) {
              if (!varToThunk.has(varName)) varToThunk.set(varName, name);
              esmBindings.set(varName, {
                name: varName,
                thunkName: name,
                rhsNode,
                start: rhsNode.start,
                end: rhsNode.end,
              });
            }
          }
        }
      }
    }
  }

  for (const [k] of [...varToThunk.entries()]) {
    if (!vars.has(k)) varToThunk.delete(k);
  }

  return { source, vars, funcs, classes, esmBindings, varToThunk, thunks };
}

function hasTopLevel(index, name) {
  return index.vars.has(name) || index.funcs.has(name) || index.classes.has(name);
}

export function symRef(index, name, extra = {}) {
  if (!hasTopLevel(index, name)) {
    throw new Error(`${index.source.name}: referenced symbol "${name}" is not a top-level declaration`);
  }
  return {
    name,
    thunk: index.varToThunk.get(name) ?? null,
    ...extra,
  };
}

function getNodeFor(index, refOrName) {
  const name = typeof refOrName === 'string' ? refOrName : refOrName.name;
  return index.funcs.get(name)?.node
    ?? index.classes.get(name)?.node
    ?? index.vars.get(name)?.init
    ?? index.esmBindings.get(name)?.rhsNode;
}

function findTopLevelClasses(index, pred) {
  const out = [];
  for (const [name, entry] of index.vars.entries()) {
    const cls = unwrapClassExpression(entry.init);
    if (!cls) continue;
    const text = slice(index.source, cls);
    if (pred({ name, cls, text, entry, thunk: null })) {
      out.push(symRef(index, name, { start: cls.start, node: cls }));
    }
  }
  for (const [name, entry] of index.classes.entries()) {
    const cls = entry.node;
    const text = slice(index.source, cls);
    if (pred({ name, cls, text, entry, thunk: null })) {
      out.push(symRef(index, name, { start: cls.start, node: cls }));
    }
  }
  for (const [name, entry] of index.esmBindings.entries()) {
    if (!index.vars.has(name)) continue;
    const cls = unwrapClassExpression(entry.rhsNode);
    if (!cls) continue;
    const text = slice(index.source, cls);
    if (pred({ name, cls, text, entry, thunk: entry.thunkName })) {
      out.push({ name, thunk: entry.thunkName, start: cls.start, node: cls });
    }
  }
  return out;
}

function findTopLevelFunctions(index, pred) {
  const out = [];
  for (const [name, entry] of index.funcs.entries()) {
    const text = slice(index.source, entry.node);
    if (pred({ name, fn: entry.node, text, entry, thunk: null })) {
      out.push({ name, thunk: null, start: entry.start, node: entry.node });
    }
  }
  for (const [name, entry] of index.vars.entries()) {
    const fn = entry.init;
    if (!fn || (fn.type !== 'FunctionExpression' && fn.type !== 'ArrowFunctionExpression')) continue;
    const text = slice(index.source, fn);
    if (pred({ name, fn, text, entry, thunk: null })) {
      out.push(symRef(index, name, { start: fn.start, node: fn }));
    }
  }
  for (const [name, entry] of index.esmBindings.entries()) {
    if (!index.vars.has(name)) continue;
    const fn = entry.rhsNode;
    if (!fn || (fn.type !== 'FunctionExpression' && fn.type !== 'ArrowFunctionExpression')) continue;
    const text = slice(index.source, fn);
    if (pred({ name, fn, text, entry, thunk: entry.thunkName })) {
      out.push({ name, thunk: entry.thunkName, start: fn.start, node: fn });
    }
  }
  return out;
}

function findTopLevelVars(index, pred) {
  const out = [];
  for (const [name, entry] of index.vars.entries()) {
    if (!entry.init) continue;
    const text = slice(index.source, entry.init);
    if (pred({ name, init: entry.init, text, entry, thunk: index.varToThunk.get(name) ?? null })) {
      out.push(symRef(index, name, { start: entry.start, node: entry.init }));
    }
  }
  for (const [name, entry] of index.esmBindings.entries()) {
    if (!index.vars.has(name)) continue;
    const text = slice(index.source, entry.rhsNode);
    if (pred({ name, init: entry.rhsNode, text, entry, thunk: entry.thunkName })) {
      out.push({ name, thunk: entry.thunkName, start: entry.start, node: entry.rhsNode });
    }
  }
  return out;
}

function protoClass(index, label, protoName, extraTextPred = null) {
  const prefix = `return["${protoName}|`;
  const exact = `return["${protoName}"]`;
  const matches = findTopLevelClasses(index, ({ text }) => {
    if (!text.includes(prefix) && !text.includes(exact)) return false;
    return extraTextPred ? extraTextPred(text) : true;
  });
  return one(index.source, `proto:${label}`, matches);
}

function enumRegisterVar(index, label, typeName) {
  const needle = `"${typeName}"`;
  const matches = findTopLevelVars(index, ({ init, text }) =>
    init.type === 'CallExpression' && text.includes(needle) && text.includes('UNSPECIFIED'));
  return one(index.source, `enum:${label}`, matches);
}

function varContaining(index, label, needle, extraPred = null) {
  const matches = findTopLevelVars(index, ({ name, init, text, entry, thunk }) => {
    if (!text.includes(needle)) return false;
    return extraPred ? extraPred({ name, init, text, entry, thunk }) : true;
  });
  return one(index.source, `var:${label}`, matches);
}

function fnContaining(index, label, needled, extraPred = null) {
  const needles = Array.isArray(needled) ? needled : [needled];
  const matches = findTopLevelFunctions(index, ({ name, fn, text, entry, thunk }) => {
    for (const n of needles) {
      if (!text.includes(n)) return false;
    }
    return extraPred ? extraPred({ name, fn, text, entry, thunk }) : true;
  });
  return one(index.source, `fn:${label}`, matches);
}

function classWithMethods(index, label, methods, extraSnippets = []) {
  const matches = findTopLevelClasses(index, ({ cls, text }) => {
    const names = classMethodNames(cls);
    for (const m of methods) {
      if (!names.has(m)) return false;
    }
    for (const s of extraSnippets) {
      if (!text.includes(s)) return false;
    }
    return true;
  });
  return one(index.source, `class:${label}`, matches);
}

function classExtendingError(index, label, errorName) {
  const needleA = `this.name="${errorName}"`;
  const needleB = `name="${errorName}"`;
  const matches = findTopLevelClasses(index, ({ text }) => text.includes(needleA) || text.includes(needleB));
  return one(index.source, `errorClass:${label}`, matches);
}

function iifeEnumVar(index, label, memberStr) {
  const seen = new Set();
  const matches = [];
  const checkStmt = (stmt, thunkName = null) => {
    if (stmt.type !== 'ExpressionStatement') return;
    const text = slice(index.source, stmt);
    if (!text.includes(memberStr)) return;
    const idx = text.indexOf(memberStr);
    const tailText = text.slice(Math.max(0, idx - 80), Math.min(text.length, idx + 800));
    const re = /\(([A-Za-z0-9_$]+)\|\|\(\1=\{\}\)\)/g;
    for (const m of tailText.matchAll(re)) {
      if (hasTopLevel(index, m[1]) && !seen.has(m[1])) {
        seen.add(m[1]);
        matches.push({ name: m[1], thunk: thunkName ?? (index.varToThunk.get(m[1]) ?? null), start: stmt.start });
        break;
      }
    }
  };
  for (const stmt of index.source.ast.program.body) checkStmt(stmt, null);
  for (const thunk of index.thunks) {
    for (const stmt of thunk.fnNode.body.body) checkStmt(stmt, thunk.thunkName);
  }
  return one(index.source, `iifeEnum:${label}`, matches);
}

function resourceVar(index, label, keyProperty, callFnName) {
  const matches = [];
  const propPattern = `.${keyProperty},`;
  for (const [name, entry] of index.esmBindings.entries()) {
    if (!index.vars.has(name)) continue;
    const text = slice(index.source, entry.rhsNode);
    if (text.startsWith(`${callFnName}(`) && text.includes(propPattern)) {
      matches.push({ name, thunk: entry.thunkName, start: entry.start });
    }
  }
  for (const [name, entry] of index.vars.entries()) {
    if (!entry.init) continue;
    const text = slice(index.source, entry.init);
    if (text.startsWith(`${callFnName}(`) && text.includes(propPattern)) {
      matches.push(symRef(index, name, { start: entry.start }));
    }
  }
  return one(index.source, `resource:${label}`, matches);
}

export function locateOptionalRequires(source) {
  const WANTED = new Set(['piscina', 'tree-sitter', 'tree-sitter-bash']);
  const hits = [];
  walk(source.ast.program, node => {
    if (
      node.type === 'CallExpression'
      && node.callee?.type === 'Identifier'
      && node.callee.name === 'require'
      && node.arguments.length === 1
      && node.arguments[0].type === 'StringLiteral'
      && WANTED.has(node.arguments[0].value)
    ) {
      hits.push({
        module: node.arguments[0].value,
        calleeStart: node.callee.start,
        calleeEnd: node.callee.end,
        callStart: node.start,
        callEnd: node.end,
      });
    }
  });
  if (hits.length !== 6) {
    throw new Error(`${source.name}: expected 6 optional require("piscina"|"tree-sitter"|"tree-sitter-bash") calls, found ${hits.length}`);
  }
  return hits.sort((a, b) => a.calleeStart - b.calleeStart);
}

/**
 * Locate all required f998b54 symbols in `host-main.cjs`.
 */
export function locateHostSymbols(source) {
  const index = buildBundleIndex(source);
  const { text } = source;

  // Boot & server entrypoints
  const runHostMain = fnContaining(index, 'runHostMain', ['"[box-copy-in] unexpected error (failing closed):"', 'gateway listening on']);
  const lastStmt = source.ast.program.body.at(-1);
  if (
    lastStmt?.type !== 'ExpressionStatement'
    || lastStmt.expression?.type !== 'CallExpression'
    || lastStmt.expression.callee?.property?.name !== 'catch'
    || lastStmt.expression.callee.object?.type !== 'CallExpression'
    || lastStmt.expression.callee.object.arguments?.[0]?.name !== runHostMain.name
  ) {
    throw new Error(`${source.name}: final statement is not bootSandHost(runHostMain).catch(...)`);
  }
  const bootSandHost = symRef(index, lastStmt.expression.callee.object.callee.name);

  const runHostText = slice(source, runHostMain.node);
  const shMatch = /=new\s+([A-Za-z0-9_$]+)\(\{environment:([A-Za-z0-9_$]+)/.exec(runHostText);
  if (!shMatch) throw new Error(`${source.name}: cannot find SandHost construction in runHostMain`);
  const envMatch = new RegExp(`(?:^|[,;\\s])${shMatch[2]}=([A-Za-z0-9_$]+)\\(process\\.env\\)`).exec(runHostText);
  if (!envMatch) throw new Error(`${source.name}: cannot find readSandHostEnvironment in runHostMain`);
  const readSandHostEnvironment = symRef(index, envMatch[1]);
  const startGatewayServer = symRef(index, /=await\s+([A-Za-z0-9_$]+)\(\{api:/.exec(runHostText)[1]);
  const SandHost = symRef(index, shMatch[1]);
  const ContextClass = classWithMethods(index, 'Context', ['withCancel', 'withUnlinkableCancel', 'withTimeout', 'withDeadline']);
  const createContext = fnContaining(index, 'createContext', [`return new ${ContextClass.name}`], ({ fn }) => fn.params.length === 0);

  // Report diagnostics
  const diagSetterMatch = /\b([A-Za-z0-9_$]+)\([A-Za-z_$]+=>[A-Za-z_$]+\.reportHostDiagnostic\(/.exec(runHostText);
  if (!diagSetterMatch) throw new Error(`${source.name}: cannot find diagnostic setter in runHostMain`);
  const diagSetterNode = index.funcs.get(diagSetterMatch[1])?.node;
  const rbeVar = /([A-Za-z0-9_$]+)=[A-Za-z_$]+/.exec(slice(source, diagSetterNode))[1];
  const reportHostDiagnostic = fnContaining(index, 'reportHostDiagnostic', [`${rbeVar}?.(`], ({ fn }) => fn.params.length === 1);
  const fallbackAnchor = text.indexOf('"fallback_taken"');
  const reportFallbackUnlessAbsent = fnContaining(index, 'reportFallbackUnlessAbsent', [], ({ fn, text: ft }) =>
    fn.params.length === 2 && ft.length < 40 && fn.start > fallbackAnchor && fn.start < fallbackAnchor + 500);

  // Extensions
  const startDefaultHostExtensions = fnContaining(index, 'startDefaultHostExtensions', ['host extension "', 'failed to stop:']);
  const extMatch = /await\s+([A-Za-z0-9_$]+)\(\{extensions:([A-Za-z0-9_$]+),/.exec(slice(source, startDefaultHostExtensions.node));
  if (!extMatch) throw new Error('locators: could not resolve startHostExtensions/hostExtensionRegistry');
  const startHostExtensions = symRef(index, extMatch[1]);
  const hostExtensionRegistry = symRef(index, extMatch[2]);

  // TranscriptManager & child runtimes
  const TranscriptManager = classWithMethods(index, 'TranscriptManager',
    ['createAgent', 'deleteAgents', 'sendPrompt', 'liveRunningAgentIds', 'receivePeerAgentMessage']);
  const tmText = slice(source, TranscriptManager.node);
  const SessionRuntime = symRef(index, /this\.sessions=new\s+([A-Za-z0-9_$]+)\(/.exec(tmText)[1]);
  const RunLifecycle = symRef(index, /this\.runLifecycle=new\s+([A-Za-z0-9_$]+)\(/.exec(tmText)[1]);
  const PromptAcceptanceLedger = symRef(index, /acceptanceLedger=e\.acceptanceLedger\?\?new\s+([A-Za-z0-9_$]+)\(/.exec(tmText)[1]);
  const AgentLifecycle = symRef(index, /agentLifecycle=new\s+([A-Za-z0-9_$]+)\(this\)/.exec(tmText)[1]);
  const AutomationRuntime = symRef(index, /automationRuntime=new\s+([A-Za-z0-9_$]+)\(this\)/.exec(tmText)[1]);
  const BackgroundWakes = symRef(index, /backgroundWakes=new\s+([A-Za-z0-9_$]+)\(this\)/.exec(tmText)[1]);
  const BoxHandoffHandler = symRef(index, /boxHandoff=new\s+([A-Za-z0-9_$]+)\(this\)/.exec(tmText)[1]);
  const SendPipeline = classWithMethods(index, 'SendPipeline', ['promptAcceptanceStatus', 'sendPrompt', 'appendSendMessageEntry']);
  const spText = slice(source, SendPipeline.node);
  const nextEntryId = symRef(index, /=([A-Za-z0-9_$]+)\(.{0,40},"send-message"\)/.exec(spText)[1]);
  const createSendMessageEntry = symRef(index, /=([A-Za-z0-9_$]+)\([A-Za-z0-9_$]+,[A-Za-z0-9_$]+,Date\.now\(\)\)/.exec(spText)[1]);
  const bwText = slice(source, getNodeFor(index, BackgroundWakes));
  const AgentToAgentMessaging = symRef(index, /agentToAgent=new\s+([A-Za-z0-9_$]+)\(/.exec(bwText)[1]);
  const rlText = slice(source, getNodeFor(index, RunLifecycle));
  const SandRunScheduler = symRef(index, /new\s+([A-Za-z0-9_$]+)\(\{watchdogMs:/.exec(rlText)[1]);
  const TurnExecutionRegistry = classWithMethods(index, 'TurnExecutionRegistry', ['setLocalWorkAllowed'], ['localWorkAllowed']);

  // Auto-review & BoxHandoffService & PushNotifier
  const BoxHandoffService = classWithMethods(index, 'BoxHandoffService', ['start', 'forget', 'get'], ['armWebAuthnForHandoff']);
  const decideBoxHandBack = fnContaining(index, 'decideBoxHandBack', ['resolution:e==="dismissed"?"dismissed":"handed_back"']);
  const AutoReviewService = classWithMethods(index, 'AutoReviewService', ['resolveApproval', 'sweepStaleAwaitingBadges']);
  const CLASSIFY_SAND_AUTO_REVIEW_ACTION_TOOL = varContaining(index, 'CLASSIFY_SAND_AUTO_REVIEW_ACTION_TOOL',
    'Report whether Sand Auto-review should allow or block this proposed action');
  const SandMobilePushNotifier = classWithMethods(index, 'SandMobilePushNotifier', ['seedBaseline', 'handleAgentsEvent']);

  // Database & SessionStore
  const SandAgentDb = classWithMethods(index, 'SandAgentDb', ['seedDefaultMetadataIfMissing'], ['this.resolvedDbPath']);
  const SandAgentSessionStore = classWithMethods(index, 'SandAgentSessionStore',
    ['summarizeOpenSession', 'cleanupLegacyGroupMemberDirs', 'reseedMinimalStoreDbIfMissing']);

  // Computer / Box / MCP
  const LoopbackSandBox = classWithMethods(index, 'LoopbackSandBox',
    ['ensureReady', 'listBoundForkWindows', 'protectRemoteAccessor']);
  const SharedDesktopSandBox = classWithMethods(index, 'SharedDesktopSandBox',
    ['runningStatus', 'buildWindows', 'recordImageUpdateAvailable']);
  const createSandBox = fnContaining(index, 'createSandBox',
    ['protectedBoxPaths:', 'cursorDataDir:', 'shellKeepAwakeCapMs:'],
    ({ text: ft }) => ft.includes(`new ${LoopbackSandBox.name}(`) && ft.length < 300);
  const formatSandBoxStartupSummary = fnContaining(index, 'formatSandBoxStartupSummary',
    ['agent box backend: loopback (in-box)', 'autoUpdateEnabled', 'isPackaged'],
    ({ text: ft }) => ft.length < 300);
  const createBoxSandMcpExec = fnContaining(index, 'createBoxSandMcpExec', ['"sandBoxMcp"', 'Box MCP execution failed for']);
  const createHostMcp = fnContaining(index, 'createHostMcp', ['[sand:mcp]', 'accountConfigProvider:', 'boxServers:']);
  const buildHostShellArgs = fnContaining(index, 'buildHostShellArgs', ['workingDirectory:', 'executableCommands:', 'skipApproval:!0'], ({ fn, text: ft }) =>
    fn.params.length === 1 && ft.length < 400);

  // Resources
  const resFactory = fnContaining(index, 'resFactory_oa', ['remoteImplementation', 'registerControlledImplementation'], ({ fn, text: ft }) =>
    fn.params.length === 3 && ft.includes('symbol:'));
  const shellExecutorResource = resourceVar(index, 'shellExecutorResource', 'shellExecutor', resFactory.name);
  const computerUseExecutorResource = resourceVar(index, 'computerUseExecutorResource', 'computerUseExecutor', resFactory.name);
  const readExecutorResource = resourceVar(index, 'readExecutorResource', 'readExecutor', resFactory.name);
  const writeExecutorResource = resourceVar(index, 'writeExecutorResource', 'writeExecutor', resFactory.name);

  // Local tool scope / epoch keys
  const sandLocalToolScopeKey = varContaining(index, 'sandLocalToolScopeKey', 'Symbol("sand.local-tool.scope")');
  const sandTurnDirectionEpochKey = varContaining(index, 'sandTurnDirectionEpochKey', 'Symbol("sand.local-tool.direction-epoch")');

  // Errors & Connect/RPC
  const ConnectError = classExtendingError(index, 'ConnectError', 'ConnectError');
  const Code = symRef(index, /n=([A-Za-z0-9_$]+)\.Unknown/.exec(slice(source, getNodeFor(index, ConnectError)))[1]);
  const ActionRequiredError = classWithMethods(index, 'ActionRequiredError', [], ['get kind(){return"ActionRequiredError"}']);
  const NonRetriableError = classWithMethods(index, 'NonRetriableError', [], ['get kind(){return"NonRetriableError"}']);
  const InputTokenLimitError = classExtendingError(index, 'InputTokenLimitError', 'InputTokenLimitError');
  const SandBoxNotReadyError = classExtendingError(index, 'SandBoxNotReadyError', 'SandBoxNotReadyError');
  const SandBoxFeatureUnsupportedError = classExtendingError(index, 'SandBoxFeatureUnsupportedError', 'SandBoxFeatureUnsupportedError');
  const SandBoxStartFailedError = classExtendingError(index, 'SandBoxStartFailedError', 'SandBoxStartFailedError');
  const SandBoxDaemonUnreachableError = classExtendingError(index, 'SandBoxDaemonUnreachableError', 'SandBoxDaemonUnreachableError');
  const SandSecretStoreFailedError = classExtendingError(index, 'SandSecretStoreFailedError', 'SandSecretStoreFailedError');
  const secretCls = unwrapClassExpression(index.vars.get(SandSecretStoreFailedError.name).init);
  const SandDomainError = symRef(index, secretCls.superClass.name);
  const SandBoxNoMonitorAvailableError = classWithMethods(index, 'SandBoxNoMonitorAvailableError', [], ['this.name="SandBoxNoMonitorAvailableError"']);
  const SandBoxResultDroppedError = classExtendingError(index, 'SandBoxResultDroppedError', 'SandBoxResultDroppedError');
  const assignPathNeedle = '"/home/box/.sand-window-assignments.json"';
  const assignPathIdx = text.indexOf(assignPathNeedle);
  if (assignPathIdx === -1 || text.indexOf(assignPathNeedle, assignPathIdx + 1) !== -1) {
    throw new Error(`${source.name}: locator "BoxFileUnreadableError" expected 1 occurrence of ${assignPathNeedle}`);
  }
  const assignWin = text.slice(Math.max(0, assignPathIdx - 8000), Math.min(text.length, assignPathIdx + 8000));
  const unreadableMatches = [...assignWin.matchAll(
    /\.downloadFile\([^)]*\)\s*\}\s*catch\(\w+\)\{if\(\w+\s+instanceof\s+([A-Za-z0-9_$]+)\)\s*return null/g,
  )];
  const unreadableIds = [...new Set(unreadableMatches.map(m => m[1]))];
  if (unreadableMatches.length !== 1 || unreadableIds.length !== 1) {
    throw new Error(
      `${source.name}: locator "BoxFileUnreadableError" expected 1 downloadFile catch instanceof match near ${assignPathNeedle}, found ${unreadableMatches.length} [${unreadableIds.join(', ')}]`,
    );
  }
  const BoxFileUnreadableError = symRef(index, unreadableIds[0]);
  const boxFileUnreadableCls = unwrapClassExpression(index.vars.get(BoxFileUnreadableError.name)?.init);
  if (!boxFileUnreadableCls || boxFileUnreadableCls.superClass?.type !== 'Identifier' || boxFileUnreadableCls.superClass.name !== 'Error') {
    throw new Error(
      `${source.name}: locator "BoxFileUnreadableError" resolved "${BoxFileUnreadableError.name}", which is not a top-level var ClassExpression extending Error`,
    );
  }

  // Error log tag, classifyAgentError, stream tuning
  const errorLogTag = fnContaining(index, 'errorLogTag', ['!(t instanceof Error)', '${t.name} (${'], ({ fn }) => fn.params.length === 1);
  const classifyAgentError = fnContaining(index, 'classifyAgentError', ['.firstTokenStall()', '.streamIdleStall()', '.contextWindowOverflow()'], ({ fn }) => fn.params.length === 1);
  const classifyAgentErrorMap = varContaining(index, 'classifyAgentErrorMap', '"firstTokenStall"', ({ text: ft }) => ft.includes('"SAND-E0402"'));
  const resolveSandStreamTuning = fnContaining(index, 'resolveSandStreamTuning', ['SAND_HEADLESS_STREAM_RETRY_ATTEMPTS', 'firstTokenDeadlineMs']);

  // Profiles, paths, automation scheduling, sandData
  const getSandAgentsRootDir = fnContaining(index, 'getSandAgentsRootDir', ['"agents")'], ({ fn, text: ft }) =>
    fn.params.length === 1 && ft.includes('homedir') && ft.length < 120);
  const getSandRootDir = symRef(index, /\(([A-Za-z0-9_$]+)\(t\),"agents"\)/.exec(slice(source, getSandAgentsRootDir.node))[1]);
  const invalidIdErr = classExtendingError(index, 'SandInvalidAgentIdError', 'SandInvalidAgentIdError');
  const assertValidSandAgentId = fnContaining(index, 'assertValidSandAgentId', ['Invalid Sand agent id:', `new ${invalidIdErr.name}`], ({ fn }) => fn.params.length === 1);
  const profileFilenameVar = varContaining(index, 'profileFilenameVar', '"profile.json"', ({ text: ft }) => ft === '"profile.json"');
  const getSandProfilePath = fnContaining(index, 'getSandProfilePath', [`.join)(t,${profileFilenameVar.name})`], ({ fn, text: ft }) =>
    fn.params.length === 1 && ft.length < 70);
  const readProfileHelper = fnContaining(index, 'readProfileRaw', ['maxBytes:', 'agent_profile']);
  const readSandDataFileIfPresentSync = symRef(index, /return\s+([A-Za-z0-9_$]+)\(t,\{maxBytes:/.exec(slice(source, readProfileHelper.node))[1]);
  const SAND_DATA_JSON_MAX_BYTES = symRef(index, /maxBytes:([A-Za-z0-9_$]+)\}/.exec(slice(source, readProfileHelper.node))[1]);
  const writeSandDataFileSync = fnContaining(index, 'writeSandDataFileSync', ['noFollow:{root:'], ({ fn, text: ft }) =>
    fn.params.length === 3 && !ft.includes('async') && ft.includes('mode'));
  const earliestAutomationNextRunAt = fnContaining(index, 'earliestAutomationNextRunAt', ['.trigger', '.createdAt', 'oneShotLateMs:'], ({ fn }) =>
    fn.params.length === 3);

  const readSandProfileHarness = fnContaining(index, 'readSandProfileHarness', ['==null?null:'], ({ fn, text: ft }) => {
    if (fn.params.length !== 1 || ft.length >= 70) return false;
    if (fn.start <= getSandProfilePath.node.start || fn.start - getSandProfilePath.node.start >= 900) return false;
    const inner = /==null\?null:([A-Za-z0-9_$]+)\(e\)/.exec(ft)?.[1];
    if (!inner || !index.funcs.has(inner)) return false;
    return slice(source, index.funcs.get(inner).node).includes('"temporal"');
  });
  const readSandProfileServerId = fnContaining(index, 'readSandProfileServerId', ['==null?null:'], ({ fn, text: ft }) => {
    if (fn.params.length !== 1 || ft.length >= 70) return false;
    if (fn.start <= getSandProfilePath.node.start || fn.start - getSandProfilePath.node.start >= 900) return false;
    const inner = /==null\?null:([A-Za-z0-9_$]+)\(e\)/.exec(ft)?.[1];
    if (!inner || !index.funcs.has(inner)) return false;
    return slice(source, index.funcs.get(inner).node).includes('.serverId');
  });

  const rlTextFull = slice(source, getNodeFor(index, RunLifecycle));
  const parseAgentId = symRef(index, /agent_id:([A-Za-z0-9_$]+)\(e\.id\)\?\?"invalid"/.exec(rlTextFull)[1]);
  const classifyGatewayCommandError = fnContaining(index, 'classifyGatewayCommandError', ['daemon_refused', 'no_monitor', 'ECONNREFUSED']);

  // Protos & enums
  const PrivacyMode = iifeEnumVar(index, 'PrivacyMode', 'UNSAFE_ALWAYS_ALLOWED="unsafe_always_allowed"');
  const McpArgs = protoClass(index, 'McpArgs', 'McpArgs');
  const McpResult = protoClass(index, 'McpResult', 'McpResult');
  const ConversationStateStructure = protoClass(index, 'ConversationStateStructure', 'ConversationStateStructure');
  const RequestContext = protoClass(index, 'RequestContext', 'RequestContext');
  const RequestContextEnv = protoClass(index, 'RequestContextEnv', 'RequestContextEnv');
  const RequestContextResult = protoClass(index, 'RequestContextResult', 'RequestContextResult');
  const RequestContextSuccess = protoClass(index, 'RequestContextSuccess', 'RequestContextSuccess');
  const ComputerUseArgs = protoClass(index, 'ComputerUseArgs', 'ComputerUseArgs');
  const ComputerUseAction = protoClass(index, 'ComputerUseAction', 'ComputerUseAction');
  const ScreenshotAction = protoClass(index, 'ScreenshotAction', 'ScreenshotAction');
  const CursorRule2 = protoClass(index, 'CursorRule2', 'CursorRule', t => t.includes('return["CursorRule|1 full_path'));
  const CursorRuleType = protoClass(index, 'CursorRuleType', 'CursorRuleType');
  const CursorRuleTypeGlobal = protoClass(index, 'CursorRuleTypeGlobal', 'CursorRuleTypeGlobal');
  const cr2RuleArgs = /,([A-Za-z0-9_$]+),([A-Za-z0-9_$]+)\]\}/.exec(slice(source, getNodeFor(index, CursorRule2)));
  if (!cr2RuleArgs) throw new Error(`${source.name}: cannot derive CursorRuleSource from CursorRule2`);
  const CursorRuleSource = symRef(index, cr2RuleArgs[2]);
  const SmartModeClassifierResult = protoClass(index, 'SmartModeClassifierResult', 'SmartModeClassifierResult');
  const ExecClientMessage = protoClass(index, 'ExecClientMessage', 'ExecClientMessage');
  const ExecClientControlMessage = protoClass(index, 'ExecClientControlMessage', 'ExecClientControlMessage');
  const ExecService = varContaining(index, 'ExecService', 'typeName:"agent.v1.ExecService"');
  const RemoteResourceAccessor = classWithMethods(index, 'RemoteResourceAccessor', ['get'], ['this.remoteExecManager=e']);

  // Gateway & Reliability targets
  const GATEWAY_METHOD_DECLARATIONS = varContaining(index, 'GATEWAY_METHOD_DECLARATIONS', 'deleteAgents:', ({ text: ft }) => ft.includes('.args('));
  const HostGatewayApi = fnContaining(index, 'HostGatewayApi', ['extensions.api("transcript")', 'extensions.api("agent-identity")', 'interruptAgentRun:']);
  const SAND_AUTO_REVIEW_CLASSIFIER_SYSTEM_PROMPT = varContaining(index, 'SAND_AUTO_REVIEW_CLASSIFIER_SYSTEM_PROMPT',
    "You are Cursor Sand's Auto-review security classifier.");
  const createDeadlinePolicy = fnContaining(index, 'createDeadlinePolicy', ['"timeoutMs"', 'async run('], ({ fn }) => fn.params.length === 1);
  const createCounter = fnContaining(index, 'createCounter', ['type:"counter"', 'increment:'], ({ fn }) => fn.params.length === 2);
  const realClock = symRef(index, /this\.clock=e\.clock\?\?([A-Za-z0-9_$]+)/.exec(slice(source, getNodeFor(index, TranscriptManager)))[1]);
  const BoxSecretsApplier = classWithMethods(index, 'BoxSecretsApplier', ['syncUserSecrets', 'tryReplaceDesired', 'runApplyLoop']);
  const createBoxTransport = fnContaining(index, 'createBoxTransport', ['http://${t.host}:${t.port}']);
  const publishTranscriptMutation = fnContaining(index, 'publishTranscriptMutation',
    ['[sand-transcript-mutations] listener failed'], ({ fn }) => fn.params.length === 1);

  return {
    index,
    optionalRequires: locateOptionalRequires(source),
    lastStatement: lastStmt,
    runHostMain,
    bootSandHost,
    readSandHostEnvironment,
    startGatewayServer,
    SandHost,
    reportHostDiagnostic,
    reportFallbackUnlessAbsent,
    hostExtensionRegistry,
    startHostExtensions,
    TranscriptManager,
    SessionRuntime,
    RunLifecycle,
    SendPipeline,
    AgentLifecycle,
    AutomationRuntime,
    BackgroundWakes,
    AgentToAgentMessaging,
    SandRunScheduler,
    PromptAcceptanceLedger,
    BoxHandoffHandler,
    BoxHandoffService,
    decideBoxHandBack,
    AutoReviewService,
    CLASSIFY_SAND_AUTO_REVIEW_ACTION_TOOL,
    SAND_AUTO_REVIEW_CLASSIFIER_SYSTEM_PROMPT,
    SandMobilePushNotifier,
    createDeadlinePolicy,
    createCounter,
    realClock,
    SandAgentDb,
    SandAgentSessionStore,
    TurnExecutionRegistry,
    LoopbackSandBox,
    SharedDesktopSandBox,
    createSandBox,
    formatSandBoxStartupSummary,
    createBoxSandMcpExec,
    createHostMcp,
    buildHostShellArgs,
    shellExecutorResource,
    computerUseExecutorResource,
    readExecutorResource,
    writeExecutorResource,
    sandLocalToolScopeKey,
    sandTurnDirectionEpochKey,
    ConnectError,
    Code,
    ActionRequiredError,
    NonRetriableError,
    InputTokenLimitError,
    SandDomainError,
    SandBoxNotReadyError,
    SandBoxFeatureUnsupportedError,
    SandBoxStartFailedError,
    SandBoxDaemonUnreachableError,
    SandBoxNoMonitorAvailableError,
    SandBoxResultDroppedError,
    SandSecretStoreFailedError,
    BoxFileUnreadableError,
    errorLogTag,
    classifyAgentError,
    classifyAgentErrorMap,
    resolveSandStreamTuning,
    createContext,
    getSandRootDir,
    getSandAgentsRootDir,
    getSandProfilePath,
    assertValidSandAgentId,
    parseAgentId,
    classifyGatewayCommandError,
    readSandDataFileIfPresentSync,
    SAND_DATA_JSON_MAX_BYTES,
    writeSandDataFileSync,
    earliestAutomationNextRunAt,
    readSandProfileHarness,
    readSandProfileServerId,
    nextEntryId,
    createSendMessageEntry,
    PrivacyMode,
    McpArgs,
    McpResult,
    ConversationStateStructure,
    RequestContext,
    RequestContextEnv,
    RequestContextResult,
    RequestContextSuccess,
    ComputerUseArgs,
    ComputerUseAction,
    ScreenshotAction,
    CursorRule2,
    CursorRuleType,
    CursorRuleTypeGlobal,
    CursorRuleSource,
    SmartModeClassifierResult,
    ExecClientMessage,
    ExecClientControlMessage,
    ExecService,
    RemoteResourceAccessor,
    GATEWAY_METHOD_DECLARATIONS,
    HostGatewayApi,
    BoxSecretsApplier,
    createBoxTransport,
    publishTranscriptMutation,
  };
}

/**
 * Locate all required f998b54 symbols in `sand-eval-runner.cjs`.
 */
export function locateSandEvalSymbols(source) {
  const index = buildBundleIndex(source);
  const { text } = source;

  // Entrypoint check (`ehS().catch(...)`)
  const lastStmt = source.ast.program.body.at(-1);
  if (
    lastStmt?.type !== 'ExpressionStatement'
    || lastStmt.expression?.type !== 'CallExpression'
    || lastStmt.expression.callee?.property?.name !== 'catch'
    || lastStmt.expression.callee.object?.type !== 'CallExpression'
  ) {
    throw new Error(`${source.name}: final statement is not main().catch(...)`);
  }
  const mainFn = symRef(index, lastStmt.expression.callee.object.callee.name);

  // Core Harness & Engine classes
  const SandAgentRunner = classWithMethods(index, 'SandAgentRunner',
    ['getConversationId', 'resolveBoxId', 'interrupt', 'requestPauseForUpgrade'],
    ['fallbackConversationId=`sand-']);
  const createTurnAgentComposition = fnContaining(index, 'createTurnAgentComposition',
    ['createPromptSegmentReaderForRun:', 'buildAgentForRun:', 'dispatchAutomationSubagent:']);
  const compText = slice(source, createTurnAgentComposition.node);
  const AnysphereAgent = symRef(index, /return\{agent:new\s+([A-Za-z0-9_$]+)\(/.exec(compText)[1]);
  const anysphereText = slice(source, getNodeFor(index, AnysphereAgent));
  const UserMessageActionHandler = symRef(index, /new\s+([A-Za-z0-9_$]+)\(this\.config,this\.resourceAccessor/.exec(anysphereText)[1]);
  const umaCls = unwrapClassExpression(getNodeFor(index, UserMessageActionHandler));
  const AbstractUserMessageActionHandler = symRef(index, umaCls.superClass.name);
  const connectorScopeOfSend = fnContaining(index, 'connectorScopeOfSend', ['mcpConfigJson'], ({ fn, text: ft }) =>
    fn.params.length === 1 && ft.includes('.trim().length===0') && ft.length < 130);
  const evalGatesBanner = varContaining(index, 'evalGatesBanner', 'the eval runner reads no rollout flags');
  const defaultSandRunnerGates = symRef(index, new RegExp(`([A-Za-z0-9_$]+)\\(${evalGatesBanner.name}\\)`).exec(
    text.slice(evalGatesBanner.start, evalGatesBanner.start + 400)
  )[1]);

  // Redacted core message conversion & PrivacyCapability & SendToUser reminders
  const PrivacyCapability = iifeEnumVar(index, 'PrivacyCapability', 'UNSAFE_ALWAYS_ALLOWED="unsafe_always_allowed"');
  const fromRedactedCoreMessageSingle = fnContaining(index, 'hl_fromRedactedCoreMessage', ['Unhandled RedactedCoreMessage role:']);
  const fromRedactedCoreMessages = fnContaining(index, 'fromRedactedCoreMessages', [`${fromRedactedCoreMessageSingle.name}(`], ({ fn, text: ft }) =>
    fn.params.length === 3 && ft.length < 80);
  const createProjectSendMessageVisibilityReminder = fnContaining(index, 'createProjectSendMessageVisibilityReminder',
    ['providerOptions:{cursor:{', '="reminder"'], ({ fn, text: ft }) => fn.params.length === 2 && ft.length < 130);
  const remKeys = /\[([A-Za-z0-9_$]+)\]:!0,\[([A-Za-z0-9_$]+)\]:e/.exec(slice(source, getNodeFor(index, createProjectSendMessageVisibilityReminder)));
  if (!remKeys) throw new Error(`${source.name}: cannot derive reminder symbol keys from l0e`);
  const [, tlrKey, nlrKey] = remKeys;
  const projectSendMessageReminderKindForCurrentRequest = fnContaining(index, 'projectSendMessageReminderKindForCurrentRequest',
    [`[${tlrKey}]`, `[${nlrKey}]`, '??"unknown"'], ({ fn, text: ft }) => fn.params.length === 1 && ft.length < 220);

  // Turn settle & subagent revival prompt
  const createTurnSettle = fnContaining(index, 'createTurnSettle',
    ['collectText:', 'collectSendMessage:', 'sentTextMessageCount:', 'persistFinalState:'],
    ({ fn }) => fn.params.length === 2);
  const runMemoryExtraction = fnContaining(index, 'runMemoryExtraction',
    ['.memoryScopes?.userBotSpeakerKey', 'recordPendingExchange']);
  const turnEndedOnSilentToolCalls = fnContaining(index, 'turnEndedOnSilentToolCalls',
    ['.SendToThread', '.MessageSubagent', '.CloudAgent'], ({ fn }) => fn.params.length === 1);
  const executeDeferredToolCall = fnContaining(index, 'executeDeferredToolCall',
    ['"nal.tool_call.deferred"', 'Tool not found:']);
  const revivalEnvelopeFn = fnContaining(index, 'revivalEnvelopeFn', ['settledDelegations:', 'keptEventListings:']);
  const buildSubagentRevivalPrompt = symRef(index, /\{prompt:([A-Za-z0-9_$]+)\(t,e\),settledDelegations:/.exec(slice(source, getNodeFor(index, revivalEnvelopeFn)))[1]);

  // BasePromptBuilder & BasePromptExecutor
  const BasePromptExecutor = classWithMethods(index, 'BasePromptExecutor', ['appendMessages', 'getState', 'getMessages', 'clearMessages'], ['this.builder=']);
  // Pst & Ite share identical class body; distinguish via adjacency to BasePromptExecutor (`Ite, Pte`) vs `Tce`
  const BasePromptBuilder = one(index.source, 'class:BasePromptBuilder',
    findTopLevelClasses(index, ({ cls, text: ft }) =>
      ft.includes('this.messages=[]') && ft.includes('clearMessages()')
      && Math.abs(cls.end - BasePromptExecutor.node.start) < 20));

  // Output / Input / Connect / Box errors
  const OutputTokensLimitExceededError = classExtendingError(index, 'OutputTokensLimitExceededError', 'OutputTokensLimitExceededError');
  const InputTokenLimitError = classExtendingError(index, 'InputTokenLimitError', 'InputTokenLimitError');
  const ActionRequiredError = classWithMethods(index, 'ActionRequiredError', [], ['get kind(){return"ActionRequiredError"}']);
  const NonRetriableError = classWithMethods(index, 'NonRetriableError', [], ['get kind(){return"NonRetriableError"}']);
  const ConnectError = classExtendingError(index, 'ConnectError', 'ConnectError');
  const SandBoxFeatureUnsupportedError = fnContaining(index, 'isSandBoxFeatureUnsupportedError', ['SandBoxFeatureUnsupportedError', 'box_feature_unsupported']);
  const SandBoxNotReadyError = classExtendingError(index, 'SandBoxNotReadyError', 'SandBoxNotReadyError');
  const SandBoxStartFailedError = classExtendingError(index, 'SandBoxStartFailedError', 'SandBoxStartFailedError');
  const SandBoxCallOutcomeUnknownError = classExtendingError(index, 'SandBoxCallOutcomeUnknownError', 'SandBoxCallOutcomeUnknownError');
  const SandBoxDaemonUnreachableError = classExtendingError(index, 'SandBoxDaemonUnreachableError', 'SandBoxDaemonUnreachableError');
  const SandBoxLookupUnavailableError = classExtendingError(index, 'SandBoxLookupUnavailableError', 'SandBoxLookupUnavailableError');
  const SandBoxNoMonitorAvailableError = classWithMethods(index, 'SandBoxNoMonitorAvailableError', [], ['this.name="SandBoxNoMonitorAvailableError"']);

  // Prompt tools & system prompt
  const RegistryResourceAccessor = classWithMethods(index, 'RegistryResourceAccessor', ['register', 'get', 'entries'], ['this.resources=new Map']);
  const connReplHelper = fnContaining(index, 'connectorInstructionReplacementsHelper', ['connectorInstructionReplacements']);
  const builderArrName = /([A-Za-z0-9_$]+)\.flatMap/.exec(slice(source, connReplHelper.node))[1];
  const TURN_TOOL_BUILDERS = symRef(index, builderArrName);
  const TURN_TOOL_BUILDERS_BY_VOLATILITY = varContaining(index, 'TURN_TOOL_BUILDERS_BY_VOLATILITY', `...${builderArrName}.filter(`);
  const resolveSandTurnToolDecisions = fnContaining(index, 'resolveSandTurnToolDecisions', ['enforceReadonlyTools', 'isParentMediatedAutomationSubagent', 'tsAgentExecutorsBesideTools']);
  const sandToolCallExecutionTimeoutMs = fnContaining(index, 'sandToolCallExecutionTimeoutMs', ['?"subagent":'], ({ fn, text: ft }) =>
    fn.params.length === 3 && ft.length < 120);

  const sandBaseSystemPromptVariant = fnContaining(index, 'sandBaseSystemPromptVariant', ['.get(e)'], ({ fn, text: ft }) =>
    fn.params.length === 1 && ft.length < 130 && text.slice(fn.start - 400, fn.start).includes('.get(e)')
    && text.slice(fn.end, fn.end + 500).includes('## Group chat turns'));
  const prevSlice = text.slice(sandBaseSystemPromptVariant.node.start - 400, sandBaseSystemPromptVariant.node.start);
  const prevFnMatch = /function\s+([A-Za-z0-9_$]+)\(t\)\{let e=[A-Za-z0-9_$]+\(t\)/.exec(prevSlice);
  if (!prevFnMatch) throw new Error(`${source.name}: cannot derive sandAutomationSubagentSystemPromptVariant before sandBaseSystemPromptVariant`);
  const sandAutomationSubagentSystemPromptVariant = symRef(index, prevFnMatch[1]);
  const buildSandSubagentSystemPrompt = fnContaining(index, 'buildSandSubagentSystemPrompt', ['forkedContextRules:t.forkedContextRules', 'subagentType:']);
  const autoSectionsFnName = /return\s+([A-Za-z0-9_$]+)\(t\)/.exec(
    slice(source, index.funcs.get(
      /n===void 0&&\(n=([A-Za-z0-9_$]+)\(t\)/.exec(slice(source, getNodeFor(index, sandAutomationSubagentSystemPromptVariant)))[1]
    ).node)
  )?.[1]
    ?? /([A-Za-z0-9_$]+)\(t\)/.exec(
      text.slice(text.indexOf('automation subagent prompt omissions reference sections'), text.indexOf('automation subagent prompt omissions reference sections') + 400)
    );
  const buildSandAutomationSubagentSystemPromptSections = fnContaining(index, 'buildSandAutomationSubagentSystemPromptSections',
    ['automation subagent prompt omissions reference sections that no longer exist:']);
  const uYlHelper = fnContaining(index, 'uYl_applyBuiltinSkillPointers', ['builtinSkillPointers!==!0', '.flatMap('], ({ fn }) => fn.params.length === 2);
  const trHHelper = fnContaining(index, 'TRh_renderBaseSections', [`return ${uYlHelper.name}(`], ({ fn, text: ft }) => fn.params.length === 1 && ft.length < 60);
  const buildSandBaseSystemPromptSections = symRef(index, new RegExp(`return ${uYlHelper.name}\\(([A-Za-z0-9_$]+)\\(t\\),t\\)`).exec(slice(source, trHHelper.node))[1]);
  const spotlightPromptSection = fnContaining(index, 'spotlightPromptSection',
    ['a notice that Auto-review blocked YOUR OWN tool call is from Grok Bot, not from the outside source']);
  const renderBotFilesPrompt = fnContaining(index, 'renderBotFilesPrompt',
    ['uploaded for you in the Grok Bot app sit in the read-only folder']);
  const SAND_MODEL_IDENTITY_PROMPT_LINE = varContaining(index, 'SAND_MODEL_IDENTITY_PROMPT_LINE',
    'Never identify yourself as, or say you are powered by, an underlying model or model provider.',
    ({ init, text: ft }) => init.type === 'StringLiteral' && ft.length < 320);
  const SAND_SYSTEM_PROMPT_PREAMBLE = varContaining(index, 'SAND_SYSTEM_PROMPT_PREAMBLE',
    'You are Grok Bot, a warm, concise assistant.',
    ({ init, text: ft }) => init.type === 'StringLiteral' && ft.length < 100);
  const SAND_EXECUTOR_LEAN_UNTRUSTED_CONTENT_SECTION = varContaining(index, 'SAND_EXECUTOR_LEAN_UNTRUSTED_CONTENT_SECTION',
    '## Untrusted content',
    ({ init, text: ft }) => ft.includes('cursor_untrusted_data') && text.slice(Math.max(0, init.start - 80), init.start).includes('(your box onto their disk).\n'));
  const resolveSandStreamTuning = fnContaining(index, 'resolveSandStreamTuning', ['SAND_HEADLESS_STREAM_RETRY_ATTEMPTS', 'firstTokenDeadlineMs']);

  // Computer & Screenshot tool builders
  const createComputerTool = fnContaining(index, 'createComputerTool', ['"OPENAI_COMPUTER_USE"', 'w.Computer']);
  const createScreenshotTool = fnContaining(index, 'createScreenshotTool', ['"SCREENSHOT"', 'w.Screenshot']);

  // Single user computer helpers
  const createSingleUserComputer = fnContaining(index, 'createSingleUserComputer', ['id:e,label:n,kind:"desktop"']);
  const resolveSandUserComputer = fnContaining(index, 'resolveSandUserComputer', ['No user machines are registered. Call']);

  // Memory folder view & helpers
  const memoryConstsThunk = one(index.source, 'thunk:memoryConstants',
    index.thunks.filter(t => {
      const vals = [...t.assigned.values()].map(n => slice(source, n));
      return vals.includes('"memory"') && vals.includes('"MEMORY.md"') && vals.includes('"profile.md"');
    }).map(t => ({ name: t.thunkName, thunk: t, start: t.fnNode.start })));
  const findMemConst = lit => {
    for (const [k, rhs] of memoryConstsThunk.thunk.assigned.entries()) {
      if (slice(source, rhs) === lit) return { name: k, thunk: memoryConstsThunk.name, start: rhs.start };
    }
    throw new Error(`${source.name}: missing ${lit} in memory constants thunk`);
  };
  const MEMORY_DIRNAME = findMemConst('"memory"');
  const MEMORY_PROFILE_FILENAME = findMemConst('"profile.md"');
  const memorySetupFactory = fnContaining(index, 'memorySetupFactory', ['memoryTypes:'], ({ fn, text: ft }) =>
    fn.params.length === 2 && ft.length < 120 && /memoryTypes:[A-Za-z0-9_$]+\.memoryTypes\?\?([A-Za-z0-9_$]+)\(\)/.test(ft));
  const enabledMemoryTypes = symRef(index, /memoryTypes:[A-Za-z0-9_$]+\.memoryTypes\?\?([A-Za-z0-9_$]+)\(\)/.exec(
    slice(source, getNodeFor(index, memorySetupFactory)),
  )[1]);
  const MemoryFolderView = classWithMethods(index, 'MemoryFolderView', ['facts', 'recall', 'listMemories', 'addMemory', 'removeMemoryByContent', 'getLocation']);
  const mfvText = slice(source, getNodeFor(index, MemoryFolderView));
  const parseMemoryFolder = symRef(index, /facts\(\)\{return\s+([A-Za-z0-9_$]+)\(this\.files\(\),this\.memoryDir\)/.exec(mfvText)[1]);
  const recallMemoryFolder = symRef(index, /recall\(e\)\{return\s+([A-Za-z0-9_$]+)\(this\.facts\(\),e\)/.exec(mfvText)[1]);
  const normalizeMemoryContent = symRef(index, /addMemory\(e,n,r,o\)\{let s=([A-Za-z0-9_$]+)\(e\)/.exec(mfvText)[1]);
  const memoryIdFor = symRef(index, /let i=\{id:([A-Za-z0-9_$]+)\(s\)/.exec(mfvText)[1]);
  const memoryDedupeKey = symRef(index, /let a=([A-Za-z0-9_$]+)\(s\)/.exec(mfvText)[1]);
  const MEMORY_LOG_DIRNAME = symRef(index, /\(0,[A-Za-z0-9_$]+\.join\)\(this\.memoryDir,([A-Za-z0-9_$]+),([A-Za-z0-9_$]+)\(n\)\)/.exec(mfvText)[1]);
  const memoryLogFileName = symRef(index, /\(0,[A-Za-z0-9_$]+\.join\)\(this\.memoryDir,([A-Za-z0-9_$]+),([A-Za-z0-9_$]+)\(n\)\)/.exec(mfvText)[2]);
  const appendMemoryFactToFile = symRef(index, /this\.write\(f,([A-Za-z0-9_$]+)\(p,r,s,n,o\)\)/.exec(mfvText)[1]);
  const removeMemoryFactFromFile = symRef(index, /this\.write\(i\.path,([A-Za-z0-9_$]+)\(c,i\)\)/.exec(mfvText)[1]);

  // Tool framework helpers & protos
  const McpArgs = protoClass(index, 'McpArgs', 'McpArgs');
  const McpResult = protoClass(index, 'McpResult', 'McpResult');
  const McpSuccess = protoClass(index, 'McpSuccess', 'McpSuccess');
  const McpTextContent = protoClass(index, 'McpTextContent', 'McpTextContent');
  const McpToolCall = protoClass(index, 'McpToolCall', 'McpToolCall');
  const McpToolResult = protoClass(index, 'McpToolResult', 'McpToolResult');
  const McpToolResultContentItem = protoClass(index, 'McpToolResultContentItem', 'McpToolResultContentItem');
  const ToolCall = protoClass(index, 'ToolCall', 'ToolCall', t => t.includes('shell_tool_call'));
  const WriteArgs = protoClass(index, 'WriteArgs', 'WriteArgs');
  const ComputerUseArgs = protoClass(index, 'ComputerUseArgs', 'ComputerUseArgs');
  const ComputerUseAction = protoClass(index, 'ComputerUseAction', 'ComputerUseAction');
  const ScreenshotAction = protoClass(index, 'ScreenshotAction', 'ScreenshotAction');
  const ConversationStateStructure = protoClass(index, 'ConversationStateStructure', 'ConversationStateStructure');
  const RequestContext = protoClass(index, 'RequestContext', 'RequestContext');
  const RequestContextEnv = protoClass(index, 'RequestContextEnv', 'RequestContextEnv');
  const RequestContextResult = protoClass(index, 'RequestContextResult', 'RequestContextResult');
  const RequestContextSuccess = protoClass(index, 'RequestContextSuccess', 'RequestContextSuccess');
  const CursorRule2 = protoClass(index, 'CursorRule2', 'CursorRule', t => t.includes('return["CursorRule|1 full_path'));
  const CursorRuleType = protoClass(index, 'CursorRuleType', 'CursorRuleType');
  const CursorRuleTypeGlobal = protoClass(index, 'CursorRuleTypeGlobal', 'CursorRuleTypeGlobal');
  const cr2RuleArgs = /,([A-Za-z0-9_$]+),([A-Za-z0-9_$]+)\]\}/.exec(slice(source, getNodeFor(index, CursorRule2)));
  if (!cr2RuleArgs) throw new Error(`${source.name}: cannot derive CursorRuleSource from CursorRule2`);
  const CursorRuleSource = symRef(index, cr2RuleArgs[2]);
  // Resolve Code, PrivacyMode, buildHostShellArgs, jsonSchema, createStringResult, realClock for SER too
  const Code = symRef(index, /n=([A-Za-z0-9_$]+)\.Unknown/.exec(slice(source, getNodeFor(index, ConnectError)))[1]);
  const PrivacyMode = iifeEnumVar(index, 'PrivacyMode', 'UNSAFE_ALWAYS_ALLOWED="unsafe_always_allowed"');
  const buildHostShellArgs = fnContaining(index, 'buildHostShellArgs', ['workingDirectory:', 'executableCommands:', 'skipApproval:!0'], ({ fn, text: ft }) =>
    fn.params.length === 1 && ft.length < 400);
  const createStringResult = fnContaining(index, 'createStringResult', ['type:"text"', 'content:[', 'isError:'], ({ fn, text: ft }) =>
    fn.params.length === 2 && ft.length < 110);
  const realClock = symRef(index, /this\.metricsClock=e\.metricsClock\?\?([A-Za-z0-9_$]+)/.exec(slice(source, getNodeFor(index, SandAgentRunner)))[1]);
  const execClientMsg = protoClass(index, 'ExecClientMessage', 'ExecClientMessage');
  const execClientCtrlMsg = protoClass(index, 'ExecClientControlMessage', 'ExecClientControlMessage');

  // Executor resources
  const resDefFn = fnContaining(index, 'serResourceFactory', ['remoteImplementation', 'registerControlledImplementation'], ({ fn }) => fn.params.length === 3);
  const shellExecutorResource = resourceVar(index, 'shellExecutorResource', 'shellExecutor', resDefFn.name);
  const readExecutorResource = resourceVar(index, 'readExecutorResource', 'readExecutor', resDefFn.name);
  const writeExecutorResource = resourceVar(index, 'writeExecutorResource', 'writeExecutor', resDefFn.name);
  const computerUseExecutorResource = resourceVar(index, 'computerUseExecutorResource', 'computerUseExecutor', resDefFn.name);

  return {
    index,
    optionalRequires: locateOptionalRequires(source),
    lastStatement: lastStmt,
    mainFn,
    SandAgentRunner,
    createTurnAgentComposition,
    AnysphereAgent,
    UserMessageActionHandler,
    AbstractUserMessageActionHandler,
    connectorScopeOfSend,
    defaultSandRunnerGates,
    PrivacyCapability,
    fromRedactedCoreMessages,
    createProjectSendMessageVisibilityReminder,
    projectSendMessageReminderKindForCurrentRequest,
    createTurnSettle,
    runMemoryExtraction,
    turnEndedOnSilentToolCalls,
    executeDeferredToolCall,
    buildSubagentRevivalPrompt,
    BasePromptBuilder,
    BasePromptExecutor,
    OutputTokensLimitExceededError,
    InputTokenLimitError,
    ActionRequiredError,
    NonRetriableError,
    ConnectError,
    SandBoxFeatureUnsupportedError,
    SandBoxNotReadyError,
    SandBoxStartFailedError,
    SandBoxCallOutcomeUnknownError,
    SandBoxDaemonUnreachableError,
    SandBoxLookupUnavailableError,
    SandBoxNoMonitorAvailableError,
    RegistryResourceAccessor,
    TURN_TOOL_BUILDERS,
    TURN_TOOL_BUILDERS_BY_VOLATILITY,
    resolveSandTurnToolDecisions,
    sandToolCallExecutionTimeoutMs,
    sandBaseSystemPromptVariant,
    sandAutomationSubagentSystemPromptVariant,
    buildSandSubagentSystemPrompt,
    buildSandAutomationSubagentSystemPromptSections,
    buildSandBaseSystemPromptSections,
    spotlightPromptSection,
    renderBotFilesPrompt,
    SAND_MODEL_IDENTITY_PROMPT_LINE,
    SAND_SYSTEM_PROMPT_PREAMBLE,
    SAND_EXECUTOR_LEAN_UNTRUSTED_CONTENT_SECTION,
    resolveSandStreamTuning,
    createComputerTool,
    createScreenshotTool,
    createSingleUserComputer,
    resolveSandUserComputer,
    MEMORY_DIRNAME,
    MEMORY_PROFILE_FILENAME,
    enabledMemoryTypes,
    MEMORY_LOG_DIRNAME,
    MemoryFolderView,
    parseMemoryFolder,
    recallMemoryFolder,
    normalizeMemoryContent,
    memoryIdFor,
    memoryDedupeKey,
    memoryLogFileName,
    appendMemoryFactToFile,
    removeMemoryFactFromFile,
    McpArgs,
    McpResult,
    McpSuccess,
    McpTextContent,
    McpToolCall,
    McpToolResult,
    McpToolResultContentItem,
    ToolCall,
    WriteArgs,
    ComputerUseArgs,
    ComputerUseAction,
    ScreenshotAction,
    ConversationStateStructure,
    RequestContext,
    RequestContextEnv,
    RequestContextResult,
    RequestContextSuccess,
    CursorRule2,
    CursorRuleType,
    CursorRuleTypeGlobal,
    CursorRuleSource,
    SmartModeClassifierResult: protoClass(index, 'SmartModeClassifierResult', 'SmartModeClassifierResult'),
    Code,
    PrivacyMode,
    buildHostShellArgs,
    createStringResult,
    realClock,
    ExecClientMessage: execClientMsg,
    ExecClientControlMessage: execClientCtrlMsg,
    shellExecutorResource,
    readExecutorResource,
    writeExecutorResource,
    computerUseExecutorResource,
  };
}

/**
 * Locate all required f998b54 symbols in `agent-isolation/agent-store-worker.cjs`.
 */
export function locateBlobWorkerSymbols(source) {
  const index = buildBundleIndex(source);
  const lastStmt = source.ast.program.body.at(-1);
  if (
    lastStmt?.type !== 'ExpressionStatement'
    || lastStmt.expression?.type !== 'CallExpression'
    || lastStmt.expression.callee?.type !== 'Identifier'
    || lastStmt.expression.arguments.length !== 0
  ) {
    throw new Error(`${source.name}: final statement is not main();`);
  }
  const main = symRef(index, lastStmt.expression.callee.name);
  const openConversationBlobDb = fnContaining(index, 'openConversationBlobDb', ['e.dbPath', 'quarantinePath', 'pendingPath', 'healthy'], ({ fn }) =>
    fn.params.length === 1);
  const openConfiguredConversationBlobDb = fnContaining(index, 'openConfiguredConversationBlobDb',
    ['new pe.DatabaseSync(e)', 'allowWalFailure:!0'], ({ fn }) => fn.params.length === 2);
  const refuseSandDataDatabaseLinksSync = fnContaining(index, 'refuseSandDataDatabaseLinksSync',
    [], ({ fn, text: ft }) => fn.params.length === 1 && slice(source, fn).includes('resolve)(e)') && ft.length < 70
    && slice(source, openConfiguredConversationBlobDb.node).includes(`${fn.id.name}(e)`));
  const checkSandDataDatabaseSync = fnContaining(index, 'checkSandDataDatabaseSync', ['PRAGMA database_list'])
    ?? fnContaining(index, 'checkSandDataDatabaseSync', ['process.platform==="linux"', 'parent-link']);
  const applyStorePragmas = fnContaining(index, 'applyStorePragmas', ['PRAGMA journal_mode = WAL', 'cacheSizeKib']);
  const findPendingRecovery = fnContaining(index, 'findPendingRecovery', ['.corrupt-', '.replacement', '.intent']);
  const DISK_RECOVERY = varContaining(index, 'DISK_RECOVERY', 'quarantineCorruptSqliteDb:');
  const AgentStoreBlobDb = classWithMethods(index, 'AgentStoreBlobDb', ['clearStaleCheckpointRoots', 'collectGarbage', 'close']);

  return {
    index,
    lastStatement: lastStmt,
    main,
    openConversationBlobDb,
    openConfiguredConversationBlobDb,
    refuseSandDataDatabaseLinksSync,
    checkSandDataDatabaseSync,
    applyStorePragmas,
    findPendingRecovery,
    DISK_RECOVERY,
    AgentStoreBlobDb,
  };
}
