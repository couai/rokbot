// CreateGroupChat: a Bot starts a group chat and names the other Bots in it.
// The tool answers through the same local `createGroup` the clients' "+ 创建群聊" uses, adds the
// caller as a member itself, and sees only the Bots the Host lists for it.
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createRunnerForSession, decorateHostExtensionsFor2bb5e41, installLocalHarnessBridge,
} from '../runtime/local-harness-bridge.mjs';
import { installLocalGroups, withLocalGroups } from '../runtime/local-groups.mjs';
import {
  createLocalGroupTools, LOCAL_GROUP_TOOL_NAMES, parseCreateGroupArgs,
} from '../runtime/local-group-tools.mjs';

const CALLER = 'bot-caller';
const ALPHA = 'bot-alpha';
const BETA = 'bot-beta';
const HIDDEN = 'bot-of-another-user';
const GROUP = 'group-existing';

// The tool framework bindings the real library hands out (see makeLocalHarnessTool in
// local-state-tools.mjs); the tests read the text the model would see, as local-extra-tools does.
function fakeLibrary() {
  const proto = (typeName) => class {
    constructor(init = {}) {
      Object.assign(this, init);
      this.typeName = typeName;
    }
  };
  const bindings = Object.fromEntries([
    'ToolCall', 'McpToolCall', 'McpArgs', 'McpToolResult', 'McpSuccess', 'McpToolResultContentItem', 'McpTextContent',
  ].map((name) => [name, proto(name)]));
  return { getToolFrameworkRecoveryBindings: () => bindings };
}

function roster() {
  return {
    listAgentsSync: () => [
      { id: CALLER, name: 'Caller', description: '', isGroup: false },
      { id: ALPHA, name: 'Alpha', description: '', isGroup: false },
      { id: BETA, name: 'Beta', description: '', isGroup: false },
      { id: HIDDEN, name: 'Someone else\'s Bot', description: '', isGroup: false },
      { id: GROUP, name: 'Existing room', isGroup: true },
    ],
  };
}

async function callTool(tools, name, args) {
  const tool = tools.find((item) => item.name === name);
  assert.ok(tool, `Missing tool ${name}`);
  const out = await tool.execute({}, null, (async function* () { yield JSON.stringify(args); })(), { toolCallId: `call-${name}` });
  const text = (out?.result?.value?.content ?? []).map((item) => item?.content?.value?.text ?? '').join('\n');
  return { isError: Boolean(out?.result?.value?.isError), text };
}

/** What local-groups.mjs hands the manager: it translates memberAgentIds to memberIds. */
const localGroupArgs = (args) => ({ ...args, memberIds: args.memberAgentIds });

/** A stand-in for the kernel's TranscriptManager#createGroup (the group dir, config and roster event). */
function fakeManager() {
  const calls = [];
  return {
    calls,
    createGroup: async (args) => {
      // Reached through withLocalGroups, which turns the client's memberAgentIds into memberIds.
      calls.push(args);
      return { agent: { id: `group-${calls.length}`, name: args.name },
        transcript: [{ kind: 'roster', memberIds: args.memberIds }] };
    },
  };
}

test('CreateGroupChat creates a group with the caller and the named Bots and returns its id and members', async () => {
  const manager = fakeManager();
  // `withLocalGroups` is what the Host's gateway API answers createGroup with (local-groups.mjs).
  const gateway = withLocalGroups({ createGroup: async () => { throw new Error('server'); } }, manager);
  const { tools } = createLocalGroupTools({
    library: fakeLibrary(), agentId: CALLER, tm: { roster: roster() },
    canReach: (id) => id !== HIDDEN, createGroup: (args) => gateway.createGroup(args),
  });
  assert.deepEqual(tools.map((tool) => tool.name), LOCAL_GROUP_TOOL_NAMES);

  const res = await callTool(tools, 'CreateGroupChat', { name: '  Launch   squad ', memberBotIds: [ALPHA, BETA, ALPHA] });
  assert.equal(res.isError, false, res.text);
  assert.equal(manager.calls.length, 1);
  assert.deepEqual(manager.calls[0], {
    name: 'Launch squad', description: '', memberIds: [CALLER, ALPHA, BETA], namedBy: 'app',
  });
  assert.match(res.text, /Created group "Launch squad" \(group-1\)/);
  assert.match(res.text, /Members \(3\): Caller, Alpha, Beta/);
  assert.match(res.text, /PostToGroupChat \{ groupBotId: "group-1"/);
});

test('CreateGroupChat refuses a Bot id that does not exist and creates nothing', async () => {
  const manager = fakeManager();
  const { tools } = createLocalGroupTools({
    library: fakeLibrary(), agentId: CALLER, tm: { roster: roster() },
    canReach: () => true, createGroup: (args) => manager.createGroup(localGroupArgs(args)),
  });
  const res = await callTool(tools, 'CreateGroupChat', { name: 'Squad', memberBotIds: [ALPHA, 'bot-nope'] });
  assert.equal(res.isError, true);
  assert.match(res.text, /Unknown Bot id\(s\): bot-nope/);
  assert.equal(manager.calls.length, 0, 'no group is made when a member is missing');
});

test('CreateGroupChat treats another user\'s Bot as unknown, so the tool cannot reach outside the caller\'s Bots', async () => {
  const manager = fakeManager();
  const { tools } = createLocalGroupTools({
    library: fakeLibrary(), agentId: CALLER, tm: { roster: roster() },
    canReach: (id) => id !== HIDDEN, createGroup: (args) => manager.createGroup(localGroupArgs(args)),
  });
  const res = await callTool(tools, 'CreateGroupChat', { name: 'Squad', memberBotIds: [HIDDEN] });
  assert.equal(res.isError, true);
  assert.match(res.text, /Unknown Bot id\(s\): bot-of-another-user/);
  assert.doesNotMatch(res.text, /Someone else/, 'the refusal does not reveal the other Bot\'s name');
  assert.equal(manager.calls.length, 0);
});

test('CreateGroupChat rejects a duplicate name, a group as a member, and a group with no other Bot', async () => {
  const manager = fakeManager();
  const { tools } = createLocalGroupTools({
    library: fakeLibrary(), agentId: CALLER, tm: { roster: roster() },
    canReach: () => true, createGroup: (args) => manager.createGroup(localGroupArgs(args)),
  });

  const dup = await callTool(tools, 'CreateGroupChat', { name: 'Existing room', memberBotIds: [ALPHA] });
  assert.equal(dup.isError, true);
  assert.match(dup.text, /already exists \(group-existing\)/);

  const nested = await callTool(tools, 'CreateGroupChat', { name: 'Nested', memberBotIds: [GROUP] });
  assert.equal(nested.isError, true);
  assert.match(nested.text, /Not a Bot \(group chats cannot nest\): group-existing/);

  const alone = await callTool(tools, 'CreateGroupChat', { name: 'Solo', memberBotIds: [CALLER] });
  assert.equal(alone.isError, true);
  assert.match(alone.text, /at least one other Bot/);

  const unnamed = await callTool(tools, 'CreateGroupChat', { name: '   ', memberBotIds: [ALPHA] });
  assert.equal(unnamed.isError, true);
  assert.match(unnamed.text, /group name is required/);

  const tooMany = await callTool(tools, 'CreateGroupChat', {
    name: 'Big', memberBotIds: ['a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7'],
  });
  assert.equal(tooMany.isError, true);
  assert.match(tooMany.text, /at most 6 Bots; 7 were given/);

  assert.equal(manager.calls.length, 0, 'nothing above reached createGroup');
});

test('CreateGroupChat surfaces a createGroup failure instead of claiming a group', async () => {
  const { tools } = createLocalGroupTools({
    library: fakeLibrary(), agentId: CALLER, tm: { roster: roster() }, canReach: () => true,
    createGroup: async () => { throw new Error('A group needs at least one existing member agent.'); },
  });
  const res = await callTool(tools, 'CreateGroupChat', { name: 'Squad', memberBotIds: [ALPHA] });
  assert.equal(res.isError, true);
  assert.match(res.text, /at least one existing member/);
});

test('parseCreateGroupArgs trims the name, caps its length, and dedupes member ids', () => {
  assert.deepEqual(parseCreateGroupArgs({ name: '  a \n b  ', memberBotIds: 'x, y, x' }), { name: 'a b', memberBotIds: ['x', 'y'] });
  assert.equal(parseCreateGroupArgs({ name: 'n'.repeat(100), memberBotIds: ['x'] }).name.length, 72);
  assert.throws(() => parseCreateGroupArgs({ name: 'n', memberBotIds: [1] }), /list of Bot ids/);
});

test('installLocalGroups answers createGroup locally, so the tool works on the Host\'s own gateway API', async () => {
  const manager = fakeManager();
  class SandHost {
    constructor() { this.transcript = manager; }
    getApi() { return { createGroup: async () => { throw new Error('official account'); }, listAgents: async () => [] }; }
  }
  installLocalGroups({ SandHost });
  const api = new SandHost().getApi();
  const { tools } = createLocalGroupTools({
    library: fakeLibrary(), agentId: CALLER, tm: { roster: roster() }, canReach: () => true,
    createGroup: (args) => api.createGroup(args),
  });
  const res = await callTool(tools, 'CreateGroupChat', { name: 'From the Host', memberBotIds: [ALPHA, BETA] });
  assert.equal(res.isError, false, res.text);
  assert.deepEqual(manager.calls[0].memberIds, [CALLER, ALPHA, BETA]);
  assert.equal(manager.calls[0].namedBy, 'app');
});

test('createRunnerForSession offers CreateGroupChat to the model and lists it in the tool catalog', async (t) => {
  // The bridge patches the kernel once per library; a fresh one per test keeps this representative.
  const manager = fakeManager();
  const sameOwner = new Set([CALLER, ALPHA]);
  const agents = roster().listAgentsSync();
  const tm = {
    sessionStore: { getAgentDir: () => '' },
    roster: { listAgentsSync: () => agents },
    sessions: { get activeSession() { return { id: CALLER }; } },
  };
  let composition;
  const bindings = fakeLibrary().getToolFrameworkRecoveryBindings();
  const library = {
    SandAgentRunner: class { constructor(options) { this.options = options; } },
    getPromptToolsRecoveryBindings: () => ({}),
    getHostFlowRecoveryBindings: () => ({}),
    getToolFrameworkRecoveryBindings: () => bindings,
    // The harness build step this Host wraps: it offers one upstream tool, which the bridge
    // then extends with the local ones.
    getHarnessRecoveryBindings: () => ({
      createTurnAgentComposition: (opts) => { composition = opts; return opts; },
    }),
    ConversationStateStructure: class {},
  };
  installLocalHarnessBridge(library, { extensions: () => undefined });
  const runner = createRunnerForSession(library, tm, { id: CALLER, db: { isOpen: true } }, {
    extensions: (id) => (id === 'memory' ? { createAgentStore: () => ({}) } : undefined),
    createGroup: (args) => withLocalGroups({}, manager).createGroup(args),
    canReachAgent: (id) => sameOwner.has(id),
  });
  // The runner was given the bridge's step, which calls the harness one with the local tools added.
  assert.equal(typeof runner.options.createTurnAgentComposition, 'function');
  runner.options.createTurnAgentComposition({ buildTurnTools: () => [] });
  assert.ok(composition, 'the bridge installed its tool composition');
  const built = composition.buildTurnTools(() => [], {});
  const names = (Array.isArray(built) ? built : built.tools ?? []).map((tool) => tool?.name ?? tool?.toolIdentifier);
  assert.ok(names.includes('CreateGroupChat'), `built: ${names.join(', ')}`);
});

test('a runner started under its Host API gets CreateGroupChat, which creates through that API\'s own group store', async () => {
  const manager = fakeManager();
  let composition;
  const library = {
    SandAgentRunner: class { constructor(options) { this.options = options; } },
    getPromptToolsRecoveryBindings: () => ({}),
    getHostFlowRecoveryBindings: () => ({}),
    getToolFrameworkRecoveryBindings: () => fakeLibrary().getToolFrameworkRecoveryBindings(),
    getHarnessRecoveryBindings: () => ({
      createTurnAgentComposition: (opts) => { composition = opts; return opts; },
    }),
    ConversationStateStructure: class {},
  };
  installLocalHarnessBridge(library, { extensions: () => undefined });
  // Instance stand-ins for the manager the Host hands the bridge: enough for a runner, no more.
  const agents = roster().listAgentsSync();
  const tm = {
    sessionStore: { getAgentDir: () => '' },
    roster: { listAgentsSync: () => agents },
    sessions: { get activeSession() { return { id: CALLER }; } },
  };
  // The transcript extension is where the bridge meets the Host API; that API owns the group store,
  // and installLocalGroups is what answers its createGroup locally (the gateway one is replaced).
  const store = withLocalGroups({ createGroup: async () => { throw new Error('server'); } }, manager);
  const hostApi = {
    // The Host API answers ensureRunnerRegistry; the bridge binds its runners (and the tool) to it.
    transcript: tm,
    createGroup: store.createGroup,
  };
  assert.equal(decorateHostExtensionsFor2bb5e41({ id: 'transcript' }, hostApi, { library, apis: new Map(), context: {} }), hostApi);

  // A runner built here reads the owner per call, exactly as the bridge's own runners do.
  const runner = createRunnerForSession(library, tm, { id: CALLER, db: { isOpen: true } }, {
    extensions: (id) => (id === 'memory' ? { createAgentStore: () => ({}) } : undefined),
  });
  runner.options.createTurnAgentComposition({ buildTurnTools: () => [] });
  const names = composition.buildTurnTools(() => [], {}).map((tool) => tool?.name ?? tool?.toolIdentifier);
  assert.ok(names.includes('CreateGroupChat'), `built: ${names.join(', ')}`);

  const tool = composition.buildTurnTools(() => [], {}).find((item) => item.name === 'CreateGroupChat');
  const out = await tool.execute({}, null, (async function* () { yield JSON.stringify({ name: 'Wake room', memberBotIds: [ALPHA] }); })(), {});
  const text = out.result.value.content[0].content.value.text;
  assert.match(text, /Created group "Wake room"/);
  assert.deepEqual(manager.calls[0].memberIds, [CALLER, ALPHA]);
  assert.equal(out.result.value.isError, false);
});
