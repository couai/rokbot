import type { ScenarioKey } from '@rokbot/protocol';
import { cloneMessagePreservingMarkers, stablePrefixMessageDigest, type SentPrefixState } from '../context-planner.js';
import {
  BROWSER_USE_SPECIALIST_TOOLS, COMPUTER_USE_SPECIALIST_TOOLS,
  MEMORY_WRITE_TOOLS,
  buildByteExactForkMessages, computeToolsSchemaDigest,
  filterToolsForWorkerDomain, memoryCapabilityFor, partitionDeferredTools, planContextImages, verifyForkPrefixParity,
  type SubagentExecutionContext, type WorkerToolDomain,
} from '../engine/index.js';
import { systemPromptMessage } from '../prompt/sections.js';
import type { ChatMessage, ToolSpec } from '../providers/types.js';
import { resolveRoleToolPolicy } from '../tools/role-policy.js';
import type { WorkerSession } from './lifecycle.js';
import { buildNonForkSourceContext } from './source-context.js';

// A fork inherits the parent's selection and byte ordering, never its authorization.
// Rebind selected names to current schemas after a policy, connector or plugin update.
function refreshWorkerSchemas(selected: ToolSpec[], permitted: ToolSpec[]): ToolSpec[] {
  const current = new Map(permitted.map(tool => [tool.name, tool]));
  const result: ToolSpec[] = [];
  for (const prior of selected) {
    const tool = current.get(prior.name);
    if (tool && tool.source === prior.source) result.push(tool);
  }
  return result;
}

/** The worker owns its prompt, selected schemas and discovery order, including on sticky resumes. */
export async function prepareWorkerContext(
  session: WorkerSession,
  ctx: SubagentExecutionContext,
  subScenario: ScenarioKey | undefined,
  preclassifiedDomain: WorkerToolDomain,
  subVisionSupported: boolean,
) {
  const { deps, params, conv, speaker } = session;
  const isFork = params.fork === true;
  const peerDelegation = params.peerDelegation;
  const scopeAgentId = peerDelegation ? speaker.id : conv.id;
  const scopeConv = peerDelegation ? speaker : conv;
  const effectiveRole =
    params.role === 'automation' || params.subagentType === 'automation'
      ? 'automation'
      : params.role;
  const isAutomationWorker = effectiveRole === 'automation' || Boolean(params.automationRun);
  const rolePolicy = resolveRoleToolPolicy(effectiveRole, params.automationRun);
  const roleDeniedTools = [...rolePolicy.deny].filter((name) => !rolePolicy.selfScoped.has(name));
  const workerMemoryCapability = memoryCapabilityFor('worker');
  const excludedTools = new Set([
    'Task',
    'spawn_subagent',
    'await_subagent',
    'steer_subagent',
    'stop_subagent',
    'DispatchWorkerTask',
    'MessageWorker',
    'CancelWorker',
    'emit_widget',
    'emit_user_form',
    'RunRalphLoop',
    ...(!workerMemoryCapability.toolWrites ? MEMORY_WRITE_TOOLS : []),
    ...roleDeniedTools,
    ...(peerDelegation
      ? [
          'SendToUser',
          'PostToGroupChat',
          'CreateGroupChat',
          'message_agent',
          'wake_parent',
          'SendVoiceNote',
          'send_voice_note',
          'ReactToMessage',
          'react_to_message',
          'add_reaction',
          'CallUser',
          'call_user',
          'TransferVoiceCall',
          'transfer_voice_call',
          'transfer_the_call',
          'EndVoiceCall',
          'end_voice_call',
          'hang_up_voice_call',
          'hangup_voice_call',
          'hang_up',
          'render_card',
          'RunWorkflow',
          'message_subagent',
          'ProposeSkillUpdate',
        ]
      : []),
  ]);
  const readPermitted = () => deps.tools.getToolsForAgent(speaker.id, {
    conversationAgentId: scopeAgentId,
    userId: params.userId,
    modelSupportsVision: subVisionSupported,
  });
  let allPermitted = readPermitted();
  const boxEnv = deps.resolvePromptBoxEnv(scopeAgentId, params.userId, allPermitted);
  await session.prepareWorkspace(ctx, boxEnv.boxWorkspaceRoot);
  const { activeWorktree } = session;
  const worktreeNotice = activeWorktree
    ? `\n\n[Isolated git worktree active: path=\`${activeWorktree.worktreePath}\`, branch=\`${activeWorktree.branch}\`. Make edits inside this worktree so you do not conflict with sibling agents.]`
    : '';

  const initialImgs =
    subVisionSupported && Array.isArray(params.initialImages) && params.initialImages.length > 0
      ? params.initialImages.slice(-2)
      : undefined;

  let messages: ChatMessage[];
  let tools: ToolSpec[];
  let baseToolCount: number | undefined;
  let initialForkSentState: SentPrefixState | null = null;
  let shareParentCacheKey = false;
  const partitionOptions = deps.history.getDeferredPartitionOptions(scopeAgentId, speaker, false, params.userId);
  const workerPartitionOptions = {
    ...partitionOptions,
    memoryWriteEnabled: workerMemoryCapability.toolWrites,
  };
  const buildWorkerCandidateTools = (): ToolSpec[] => {
    const base = allPermitted.filter((t) => !excludedTools.has(t.name));
    const filtered = filterToolsForWorkerDomain(base, preclassifiedDomain);
    const toolSearchSpec = base.find((t) => t.name === 'ToolSearch');
    if (toolSearchSpec && !filtered.some((t) => t.name === 'ToolSearch')) {
      return [...filtered, toolSearchSpec];
    }
    return filtered;
  };
  const getWorkerActivatedTools = (): Set<string> => {
    // Non-forks have their own prompt and discovery history. Only
    // conversation-wide plan and goal state carry over from the parent.
    const activated = new Set<string>([...deps.history.getEffectiveActivatedTools(scopeAgentId, undefined, { includeBgControls: false })]
      .filter(name => name === 'ManagePlan' || name === 'ManageGoal'));
    if (params.subagentType === 'computerUse') {
      for (const name of COMPUTER_USE_SPECIALIST_TOOLS) activated.add(name);
    } else if (params.subagentType === 'browserUse') {
      for (const name of BROWSER_USE_SPECIALIST_TOOLS) activated.add(name);
    }
    return activated;
  };
  const appendDiscoveries = (names: readonly unknown[], available: ToolSpec[]) => {
    const currentNames = new Set(tools.map(t => t.name));
    for (const name of names) {
      if (typeof name !== 'string' || currentNames.has(name) || excludedTools.has(name)) continue;
      const spec = available.find(t => t.name === name);
      if (spec) {
        tools.push(spec);
        currentNames.add(name);
        shareParentCacheKey = false;
      }
    }
  };
  if (params.handoff) {
    messages = params.handoff.messages.map(cloneMessagePreservingMarkers);
    tools = refreshWorkerSchemas(params.handoff.tools, allPermitted);
    const parity = verifyForkPrefixParity({
      parentMessages: params.handoff.messages,
      forkMessages: messages,
      parentTools: params.handoff.tools,
      forkTools: tools,
    });
    deps.observations.lastForkParityByAgent.set(conv.id, {
      ...parity,
      atMs: Date.now(),
      subagentId: ctx.subagentId,
    });
    shareParentCacheKey = parity.parityOk;
    const prevSent = params.handoff.sentState;
    if (shareParentCacheKey && typeof prevSent?.baseToolCount === 'number' && prevSent.baseToolCount <= tools.length) {
      baseToolCount = prevSent.baseToolCount;
    }
    if (prevSent && prevSent.messages.length > 0) {
      const sourceHashes =
        prevSent.sourceHashes.length === prevSent.messages.length
          ? [...prevSent.sourceHashes]
          : prevSent.messages.map(stablePrefixMessageDigest);
      initialForkSentState = {
        sourceHashes,
        messages: prevSent.messages.map(cloneMessagePreservingMarkers),
        rebuiltTokens: prevSent.rebuiltTokens,
        appends: prevSent.appends,
        compactionSeq: prevSent.compactionSeq ?? 0,
        ...(prevSent.prunedTools ? { prunedTools: new Map(prevSent.prunedTools) } : {}),
        ...(typeof prevSent.baseToolCount === 'number' ? { baseToolCount: prevSent.baseToolCount } : {}),
        ...(prevSent.tools ? { tools } : {}),
        ...(prevSent.model ? { model: prevSent.model } : {}),
        ...(prevSent.providerId ? { providerId: prevSent.providerId } : {}),
      };
    }
  } else if (params.resumeMessages && params.resumeMessages.length > 0) {
    messages = params.resumeMessages.map(cloneMessagePreservingMarkers);
    const resumePartitioned = partitionDeferredTools(
      isFork ? allPermitted : buildWorkerCandidateTools(),
      isFork
        ? deps.history.getEffectiveActivatedTools(conv.id, undefined, { includeBgControls: false })
        : getWorkerActivatedTools(),
      isFork ? partitionOptions : workerPartitionOptions,
    );
    tools = resumePartitioned.activeTools;
    baseToolCount = resumePartitioned.baseToolCount;
    // Restore discoveries from the worker's own retained tool results.
    // An explicit lookup can extend the initial domain. Append it in the
    // same order as a live result, rebinding to current permissions.
    for (const message of messages) {
      if (message.role !== 'tool' || message.name !== 'ToolSearch' || message.isError) continue;
      try {
        const result = JSON.parse(message.content);
        if (result?.ok && Array.isArray(result.activated)) {
          appendDiscoveries(result.activated, allPermitted);
        }
      } catch { /* A truncated or spilled result can be looked up again. */ }
    }
  } else if (isFork) {
    const cachedParent = deps.getSentPrefixState(`${conv.id}:${speaker.id}:chat`);
    const parentMsgs =
      cachedParent && cachedParent.messages.length > 0
        ? cachedParent.messages.map(cloneMessagePreservingMarkers)
        : await (async () => {
            const rawParentMsgs = deps.history.buildChatHistory(conv.id, speaker, {
              role: 'parent',
              userId: params.userId,
              includeUserTimestamps: true,
              pinSystemBaseline: true,
              deferImageReads: true,
            });
            await deps.turnAttachments.prewarmHeicForMessages(rawParentMsgs);
            return planContextImages(rawParentMsgs);
          })();
    messages = buildByteExactForkMessages({
      parentMessages: parentMsgs,
      taskPrompt: params.prompt,
      worktreeNotice,
      ...(initialImgs ? { initialImages: initialImgs } : {}),
      cloneMessage: cloneMessagePreservingMarkers,
    });
    // Keep the parent's recursive tools masked at execution, preserving a warm fork when policy is unchanged.
    const fallbackPartitioned = partitionDeferredTools(
      allPermitted,
      deps.history.getEffectiveActivatedTools(conv.id, undefined, { includeBgControls: false }),
      partitionOptions,
    );
    const fallbackParentTools = fallbackPartitioned.activeTools;
    tools =
      cachedParent?.tools && cachedParent.tools.length > 0
        ? refreshWorkerSchemas(cachedParent.tools, allPermitted)
        : fallbackParentTools;
    const parity = verifyForkPrefixParity({
      parentMessages: parentMsgs,
      forkMessages: messages,
      parentTools: cachedParent?.tools && cachedParent.tools.length > 0 ? cachedParent.tools : fallbackParentTools,
      forkTools: tools,
    });
    deps.observations.lastForkParityByAgent.set(conv.id, {
      ...parity,
      atMs: Date.now(),
      subagentId: ctx.subagentId,
    });
    shareParentCacheKey = parity.parityOk;
    if (cachedParent?.tools && cachedParent.tools.length > 0) {
      if (shareParentCacheKey && typeof cachedParent.baseToolCount === 'number' && cachedParent.baseToolCount <= tools.length) {
        baseToolCount = cachedParent.baseToolCount;
      }
    } else {
      baseToolCount = fallbackPartitioned.baseToolCount;
    }
    if (cachedParent && cachedParent.messages.length > 0) {
      const sourceHashes =
        cachedParent.sourceHashes.length === cachedParent.messages.length
          ? [...cachedParent.sourceHashes]
          : cachedParent.messages.map(stablePrefixMessageDigest);
      initialForkSentState = {
        sourceHashes,
        messages: cachedParent.messages.map(cloneMessagePreservingMarkers),
        rebuiltTokens: cachedParent.rebuiltTokens,
        appends: cachedParent.appends,
        compactionSeq: cachedParent.compactionSeq ?? 0,
        ...(cachedParent.prunedTools ? { prunedTools: new Map(cachedParent.prunedTools) } : {}),
        ...(typeof cachedParent.baseToolCount === 'number' ? { baseToolCount: cachedParent.baseToolCount } : {}),
        ...(cachedParent.tools ? { tools } : {}),
        ...(cachedParent.model ? { model: cachedParent.model } : {}),
        ...(cachedParent.providerId ? { providerId: cachedParent.providerId } : {}),
      };
    }
  } else {
    const workerPartitioned = partitionDeferredTools(
      buildWorkerCandidateTools(),
      getWorkerActivatedTools(),
      workerPartitionOptions,
    );
    baseToolCount = workerPartitioned.baseToolCount;
    const assembled = deps.prompts.assemble({
      role: params.subagentType,
      speaker,
      conversation: scopeConv,
      userId: params.userId,
      isGroup: false,
      scenario: subScenario,
      modelSupportsVision: subVisionSupported,
      ...boxEnv,
      extraRuntimeSections: deps.history.buildExtraRuntimeSections(scopeAgentId, workerPartitioned.deferredCatalog, {
        speaker,
      }),
    });
    const promptPrefix = peerDelegation
      ? `[Internal task delegated by teammate "${peerDelegation.callerAgentName}" — execute all needed tools directly and return ONLY the final result. Do not emit placeholder progress replies or call message_agent.]\n\n`
      : '';
    const shouldAttachSource =
      params.attachSourceUserContext !== false &&
      !peerDelegation &&
      params.origin !== 'voice' &&
      !isAutomationWorker;
    const sourceBlock = shouldAttachSource
      ? buildNonForkSourceContext({
          db: deps.db,
          conv,
          userId: params.userId,
          delegatedPrompt: params.prompt,
          sourceUserEntryId: params.sourceUserEntryId,
        })
      : null;
    const taskContent = sourceBlock
      ? `${sourceBlock}\n\n[Delegated task]\n${params.prompt}`
      : params.prompt;
    messages = [
      systemPromptMessage(assembled),
      {
        role: 'user',
        content: `${promptPrefix}${taskContent}${worktreeNotice}`,
        ...(initialImgs ? { images: initialImgs } : {}),
      },
    ];
    tools = workerPartitioned.activeTools;
  }

  function refreshTools(): ToolSpec[] {
    const current = readPermitted();
    if (current.length !== allPermitted.length || current.some((tool, i) => tool !== allPermitted[i])) {
      allPermitted = current;
      const refreshed = refreshWorkerSchemas(tools, current);
      // A catalog eviction can change object identities without changing
      // the wire schema. Only a real change ends parent cache sharing.
      if (shareParentCacheKey && computeToolsSchemaDigest(refreshed) !== computeToolsSchemaDigest(tools)) {
        shareParentCacheKey = false;
      }
      if (typeof baseToolCount === 'number' && refreshed.length < baseToolCount) {
        baseToolCount = refreshed.length;
      }
      tools = refreshed;
    }
    return tools;
  }

  return {
    messages,
    initialForkSentState,
    excludedTools,
    modelSupportsVision: subVisionSupported,
    refreshTools,
    get baseToolCount() { return baseToolCount; },
    get shareParentCacheKey() { return shareParentCacheKey; },
    discover(names: readonly unknown[]) {
      appendDiscoveries(names, readPermitted());
    },
  };
}

export type WorkerContext = Awaited<ReturnType<typeof prepareWorkerContext>>;
