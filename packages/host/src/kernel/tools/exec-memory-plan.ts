import path from 'node:path';
import { getDecryptedEnvForAgent } from '../../storage/vault.js';
import type { BackgroundJobManager } from '../engine/background-jobs.js';
import {
  CORE_ALWAYS_ON_TOOLS,
  isCoreWorkspaceTool,
  isShellCommandSearchQuery,
  searchDeferredTools,
} from '../engine/deferred-tools.js';
import { DEFAULT_GOAL_MAX_ROUNDS, HARD_GOAL_MAX_ROUNDS, type GoalMode } from '../engine/goal-driver.js';
import { HybridMemoryEngine } from '../engine/memory-engine.js';
import { memoryCapabilityFor, resolveTurnMemoryContextKind } from '../engine/memory-capability.js';
import { evaluateMemoryWrite } from '../engine/memory-guard.js';
import { toExternalRetainItem } from '../engine/memory-manager.js';
import type { PlanModeManager } from '../engine/plan-mode.js';
import type { ToolSpillStore } from '../engine/tool-spill.js';
import { rollbackSnapshotsForRequests } from '../engine/fs-guard.js';
import type { WorkflowSpec } from '../engine/workflow-engine.js';
import { BOX_UNCONFIGURED_MSG } from './policy.js';
import { evalArithmetic, type ToolExecutionResult, type ToolExecOpts, type ToolRunnerAccess } from './types.js';

export async function execMemoryPlanTool(
  runner: ToolRunnerAccess,
  agentId: string,
  userId: string,
  convId: string,
  toolName: string,
  args: Record<string, unknown>,
  opts?: ToolExecOpts,
): Promise<ToolExecutionResult | null> {
  const hooks = runner.getHooks();
  if (toolName === 'demo_calculator') {
    const expr = String(args.expression ?? '0');
    const value = evalArithmetic(expr);
    return { output: { expression: expr, result: value, label: args.label ?? null } };
  }

  if (toolName === 'RecallMemory') {
    const policy = runner.db.getAgentMemoryPolicy(agentId);
    let scope = (args.scope === 'agent' || args.scope === 'user' ? args.scope : 'all') as
      | 'agent'
      | 'user'
      | 'all';
    if (policy.sharedMemoryAccess === 'disabled') {
      if (scope === 'user') {
        return {
          output: {
            ok: false,
            error: 'shared_memory_disabled',
            reason: 'Shared cross-Bot user memory is disabled for this Bot.',
          },
          isError: true,
        };
      }
      scope = 'agent';
    }
    const query = typeof args.query === 'string' ? args.query.trim() : '';
    const action = args.action === 'list' || !query ? 'list' : 'search';
    const includeArchived = Boolean(args.includeArchived);
    const category = typeof args.category === 'string' ? args.category : undefined;
    const limit = typeof args.limit === 'number' && Number.isFinite(args.limit)
      ? Math.max(1, Math.min(50, Math.floor(args.limit)))
      : 25;
    const queryLower = query.toLowerCase();
    const filterLines = (txt: string) =>
      !queryLower
        ? txt
        : txt
            .split('\n')
            .filter((line) => line.toLowerCase().includes(queryLower))
            .join('\n');
    const agentMem = scope === 'user' ? '' : filterLines(runner.db.getAgentMemory(agentId).content);
    const userMem = scope === 'agent' ? '' : filterLines(runner.db.getUserMemory(userId).content);
    const memEngine = new HybridMemoryEngine(runner.db);

    const owners: Array<{ scope: 'agent' | 'user'; ownerId: string }> = [];
    if (scope !== 'user') owners.push({ scope: 'agent', ownerId: agentId });
    if (scope !== 'agent') owners.push({ scope: 'user', ownerId: userId });

    let items =
      action === 'list'
        ? runner.db.listMemoryItems({
            owners,
            status: includeArchived ? 'all' : 'active',
            category,
            limit,
          })
        : memEngine.search({ scope, agentId, userId, query, limit, includeArchived, category });
    let externalItems: unknown[] = [];
    if (action === 'search' && query) {
      if (hooks.memoryManager) {
        const rawExternal = await hooks.memoryManager.recall({
          scope,
          agentId,
          userId,
          query,
          limit: Math.min(10, limit),
        });
        const normText = (s: string) => s.trim().toLowerCase().replace(/\s+/g, ' ');
        const localIds = new Set(items.map((it) => it.id.trim()).filter(Boolean));
        const localContents = new Set(items.map((it) => normText(it.content)).filter(Boolean));
        externalItems = rawExternal.filter((h) => {
          if (h.id && localIds.has(h.id.trim())) return false;
          const docId = h.metadata && typeof h.metadata.document_id === 'string' ? h.metadata.document_id.trim() : '';
          if (docId && localIds.has(docId)) return false;
          if (localContents.has(normText(h.content))) return false;
          return true;
        });
      } else if (hooks.memoryExtractor) {
        const res = await hooks.memoryExtractor.recallWithExternalProvider({
          scope,
          agentId,
          userId,
          query,
          limit,
          includeArchived,
          category,
        });
        items = res.localItems;
        externalItems = res.externalItems;
      }
    }
    const budget = {
      ...(scope !== 'user' ? { agent: memEngine.getScopeBudgetStatus('agent', agentId) } : {}),
      ...(scope !== 'agent' ? { user: memEngine.getScopeBudgetStatus('user', userId) } : {}),
    };
    return {
      output: {
        action,
        scope,
        ...(scope !== 'user' ? { agentMemory: agentMem } : {}),
        ...(scope !== 'agent' ? { userMemory: userMem } : {}),
        items,
        budget,
        searchMode:
          action === 'list'
            ? 'list'
            : externalItems.length > 0
              ? 'hybrid+external'
              : 'hybrid',
        ...(externalItems.length > 0 ? { externalItems } : {}),
      },
    };
  }

  if (toolName === 'ManageMemory') {
    const memContext = resolveTurnMemoryContextKind({
      isWorker: opts?.isWorker,
      role: opts?.role,
      automationRun: opts?.automationRun,
      memoryContextKind: opts?.memoryContextKind,
    });
    if (!memoryCapabilityFor(memContext).toolWrites) {
      return {
        output: {
          ok: false,
          error: 'worker_memory_write_blocked',
          reason: 'Workers have read-only memory access (RecallMemory only). ManageMemory is disabled inside workers; include durable conclusions in your final summary for the parent Bot.',
        },
        isError: true,
      };
    }
    const actionRaw = String(args.action ?? 'list').toLowerCase();
    const validActions = new Set(['list', 'add', 'replace', 'archive', 'remove', 'restore']);
    if (!validActions.has(actionRaw)) {
      return { output: { ok: false, error: `Invalid action: ${actionRaw}` }, isError: true };
    }
    const scope: 'agent' | 'user' = args.scope === 'user' ? 'user' : 'agent';
    const ownerId = scope === 'user' ? userId : agentId;
    const convRec = runner.db.getAgentRecord(convId);
    const policy = runner.db.getAgentMemoryPolicy(agentId);
    const memEngine = new HybridMemoryEngine(runner.db);

    if (actionRaw === 'list') {
      if (scope === 'user' && policy.sharedMemoryAccess === 'disabled') {
        return {
          output: { ok: false, error: 'shared_memory_disabled', reason: 'Shared user memory is disabled for this Bot.' },
          isError: true,
        };
      }
      const includeArchived = Boolean(args.includeArchived);
      const items = runner.db.listMemoryItems({
        owners: [{ scope, ownerId }],
        status: includeArchived ? 'all' : 'active',
        limit: 100,
      });
      return {
        output: {
          ok: true,
          action: 'list',
          scope,
          items,
          budget: memEngine.getScopeBudgetStatus(scope, ownerId),
        },
      };
    }

    if (scope === 'user') {
      if (policy.sharedMemoryAccess !== 'read_write') {
        return {
          output: {
            ok: false,
            error: 'shared_memory_read_only',
            reason: `Shared cross-Bot user memory is ${policy.sharedMemoryAccess} for this Bot. Store Bot-specific facts with scope="agent" instead.`,
          },
          isError: true,
        };
      }
      if (convRec?.isGroup) {
        return {
          output: {
            ok: false,
            error: 'group_chat_user_memory_blocked',
            reason: 'Writing cross-Bot global user memory from a shared group chat is blocked to prevent cross-context contamination. Use scope="agent".',
          },
          isError: true,
        };
      }
    }

    const validCats = new Set(['profile', 'preference', 'feedback', 'project', 'fact', 'reference']);
    const category =
      typeof args.category === 'string' && validCats.has(args.category)
        ? (args.category as 'profile' | 'preference' | 'feedback' | 'project' | 'fact' | 'reference')
        : undefined;
    const tags = Array.isArray(args.tags)
      ? args.tags.filter((t): t is string => typeof t === 'string')
      : undefined;
    const { plaintexts } = getDecryptedEnvForAgent(runner.db, userId, agentId);
    const res = memEngine.manageItem({
      action: actionRaw as 'add' | 'replace' | 'archive' | 'remove' | 'restore',
      scope,
      ownerId,
      ...(typeof args.itemId === 'string' ? { itemId: args.itemId } : {}),
      ...(typeof args.matchText === 'string' ? { matchText: args.matchText } : {}),
      ...(typeof args.content === 'string' ? { content: args.content } : {}),
      ...(category ? { category } : {}),
      ...(tags !== undefined ? { tags } : {}),
      ...(typeof args.pinned === 'boolean' ? { pinned: args.pinned } : {}),
      source: 'tool',
      vaultPlaintexts: plaintexts,
    });

    if (!res.ok) {
      return { output: res, isError: true };
    }

    // In-turn edits flow through the next memory runtime delta. Only explicit
    // settings edits or a context reset should unpin active system prompts.
    hooks.onMemoryUpdated?.({ agentId, userId, scope, action: actionRaw });

    if (hooks.memoryManager) {
      const isGroup = Boolean(convRec?.isGroup);
      if ((actionRaw === 'add' || actionRaw === 'restore') && res.item) {
        void hooks.memoryManager.syncLocalMemoryDelta({
          agentId,
          userId,
          scope,
          retained: [toExternalRetainItem(res.item)],
          isGroup,
        });
      } else if ((actionRaw === 'archive' || actionRaw === 'remove') && res.previousItem) {
        void hooks.memoryManager.syncLocalMemoryDelta({
          agentId,
          userId,
          scope,
          forgotten: [{ itemId: res.previousItem.id, content: res.previousItem.content }],
          isGroup,
        });
      } else if (actionRaw === 'replace' && res.item) {
        void hooks.memoryManager.syncLocalMemoryDelta({
          agentId,
          userId,
          scope,
          ...(res.previousItem && res.previousItem.id !== res.item.id
            ? { forgotten: [{ itemId: res.previousItem.id, content: res.previousItem.content }] }
            : {}),
          retained: [toExternalRetainItem(res.item)],
          isGroup,
        });
      }
    }

    return { output: res };
  }

  if (toolName === 'UpdateMemory') {
    const memContext = resolveTurnMemoryContextKind({
      isWorker: opts?.isWorker,
      role: opts?.role,
      automationRun: opts?.automationRun,
      memoryContextKind: opts?.memoryContextKind,
    });
    if (!memoryCapabilityFor(memContext).toolWrites) {
      return {
        output: {
          ok: false,
          error: 'worker_memory_write_blocked',
          reason: 'Workers have read-only memory access (RecallMemory only). UpdateMemory is disabled inside workers; include durable conclusions in your final summary for the parent Bot.',
        },
        isError: true,
      };
    }
    const scope: 'agent' | 'user' = args.scope === 'user' ? 'user' : 'agent';
    const mode = args.mode === 'append' ? 'append' : 'replace';
    const incoming = String(args.content ?? '');
    const ownerId = scope === 'user' ? userId : agentId;
    const convRec = runner.db.getAgentRecord(convId);
    const policy = runner.db.getAgentMemoryPolicy(agentId);

    if (scope === 'user') {
      if (policy.sharedMemoryAccess !== 'read_write') {
        return {
          output: {
            ok: false,
            error: 'shared_memory_read_only',
            reason: `Shared cross-Bot user memory is ${policy.sharedMemoryAccess} for this Bot. Use scope="agent".`,
          },
          isError: true,
        };
      }
      if (convRec?.isGroup) {
        return {
          output: {
            ok: false,
            error: 'group_chat_user_memory_blocked',
            reason: 'Writing cross-Bot global user memory from a shared group chat is blocked. Use scope="agent".',
          },
          isError: true,
        };
      }
    }

    const cfg = runner.db.getMemoryConfigRaw();
    const { plaintexts } = getDecryptedEnvForAgent(runner.db, userId, agentId);
    if (incoming.trim()) {
      const verdict = evaluateMemoryWrite({
        content: incoming,
        source: 'tool',
        vaultPlaintexts: plaintexts,
        enforceAntiPoisoning: cfg.writeGuardEnabled,
      });
      if (!verdict.allowed) {
        return {
          output: {
            ok: false,
            error: 'memory_write_rejected',
            code: verdict.code,
            reason: verdict.reason,
            hint: verdict.hint,
          },
          isError: true,
        };
      }
    }

    const memEngine = new HybridMemoryEngine(runner.db);
    const cur = scope === 'user' ? runner.db.getUserMemory(userId).content : runner.db.getAgentMemory(agentId).content;
    const next = mode === 'append' && cur.trim() ? `${cur.trimEnd()}\n${incoming}` : incoming;
    const budgetChars = memEngine.getBudgetChars(scope);
    if (next.trim().length > budgetChars) {
      return {
        output: {
          ok: false,
          error: 'memory_budget_exceeded',
          reason: `Updated ${scope} memory (${next.trim().length}/${budgetChars} chars) exceeds the character budget.`,
          hint: 'Use mode="replace" to condense/remove stale lines, or ManageMemory(action="archive" | "remove").',
          usedChars: cur.trim().length,
          projectedChars: next.trim().length,
          budgetChars,
        },
        isError: true,
      };
    }

    const saved =
      scope === 'user' ? runner.db.setUserMemory(userId, next) : runner.db.setAgentMemory(agentId, next);
    const isGroup = Boolean(convRec?.isGroup);
    if (mode === 'replace') {
      const diff = memEngine.reconcileMarkdownToItems(scope, ownerId, next, 'tool');
      void hooks.memoryManager?.syncLocalMemoryDelta({
        agentId,
        userId,
        scope,
        forgotten: diff.archivedItems.map((i) => ({ itemId: i.id, content: i.content })),
        retained: diff.retainedItems.map(toExternalRetainItem),
        isGroup,
      });
    } else {
      const validCats = new Set(['profile', 'preference', 'feedback', 'project', 'fact', 'reference']);
      const category = typeof args.category === 'string' && validCats.has(args.category)
        ? (args.category as 'profile' | 'preference' | 'feedback' | 'project' | 'fact' | 'reference')
        : undefined;
      // Single write path (no duplicate upsert when category is supplied)
      const trimmedIn = incoming.trim();
      let retained: ReturnType<HybridMemoryEngine['syncMarkdown']> = [];
      if (trimmedIn.includes('\n')) {
        retained = memEngine.syncMarkdown(scope, ownerId, trimmedIn, 'tool');
      } else if (trimmedIn) {
        const upserted = memEngine.upsertItem({
          scope,
          ownerId,
          category: category ?? (scope === 'user' ? 'preference' : 'fact'),
          content: trimmedIn.replace(/^[-*•]\s+/, '').trim(),
          confidence: 1.0,
          source: 'tool',
        });
        if (upserted) retained = [upserted];
      }
      if (retained.length > 0) {
        void hooks.memoryManager?.syncLocalMemoryDelta({
          agentId,
          userId,
          scope,
          retained: retained.map(toExternalRetainItem),
          isGroup,
        });
      }
    }
    hooks.onMemoryUpdated?.({ agentId, userId, scope, action: mode });
    return {
      output: {
        ok: true,
        scope,
        mode,
        budget: memEngine.getScopeBudgetStatus(scope, ownerId),
        updatedAtMs: saved.updatedAtMs,
      },
    };
  }

  if (toolName === 'ReadSpilledOutput') {
    const spillId = String(args.spillId ?? '').trim();
    if (!hooks.toolSpills) {
      return { output: { error: 'ToolSpillStore is not configured' }, isError: true };
    }
    const res = await hooks.toolSpills.readAsync(convId, spillId, {
      ...(typeof args.offset === 'number' ? { offset: args.offset } : {}),
      ...(typeof args.limit === 'number' ? { limit: args.limit } : {}),
      ...(typeof args.grep === 'string' ? { grep: args.grep } : {}),
      ...(typeof args.caseInsensitive === 'boolean' ? { caseInsensitive: args.caseInsensitive } : {}),
    });
    return { output: res, isError: !res.ok };
  }

  if (toolName === 'ToolSearch') {
    const allPermitted = runner.getToolsForAgent(agentId, {
      conversationAgentId: convId, userId, modelSupportsVision: opts?.modelSupportsVision, proactiveTurn: opts?.proactiveTurn,
    });
    const searchable = allPermitted.filter(t => !opts?.excludedTools?.has(t.name));
    if (!searchable.some(t => t.name === 'ToolSearch' && (!t.source || t.source === 'builtin'))) {
      return { output: { ok: true, found: false, activated: [], tools: [], message: 'Tool discovery is disabled.' } };
    }
    const activeNames = opts?.sessionTools
      ? new Set(opts.sessionTools.map(t => t.name))
      : new Set(CORE_ALWAYS_ON_TOOLS);
    if (!opts?.sessionTools) {
      for (const name of hooks.getActivatedDeferredToolsFn?.(convId) ?? []) activeNames.add(name);
    }
    const matches = searchDeferredTools(searchable, {
      ...(typeof args.query === 'string' ? { query: args.query } : {}),
      ...(Array.isArray(args.names) ? { names: args.names.map(String) } : {}),
      ...(typeof args.limit === 'number' ? { limit: args.limit } : {}),
      activeNames,
    });
    // Without a session snapshot only the core workspace tools are certain.
    // Direct API lookups can still explicitly pin an automatic plan/goal.
    const matched = matches.filter(t => t.name !== 'ToolSearch' &&
      !(opts?.sessionTools ? activeNames.has(t.name) : isCoreWorkspaceTool(t)));
    const names = matched.map((t) => t.name);
    if (names.length > 0) {
      if (!opts?.sessionTools) hooks.activateDeferredToolsFn?.(convId, names);
      return {
        output: {
          ok: true,
          found: true,
          activated: names,
          tools: matched,
        },
      };
    }
    if (matches.length) {
      return { output: {
        ok: true, found: true, activated: [], tools: [],
        message: `Already available: ${matches.map(t => t.name).join(', ')}.`,
      } };
    }
    if (Array.isArray(args.names) || /^\s*(?:select\s*:|box_\w+\s*$)/i.test(String(args.query ?? ''))) {
      return { output: { ok: true, found: false, activated: [], tools: [], message: 'Unavailable. Use the offered tools.' } };
    }
    const rawSearchQuery = String(args.query ?? '');
    const hasBuiltinShell = searchable.some(
      (t) => (!t.source || t.source === 'builtin') && (t.name === 'box_exec' || t.name === 'await_shell'),
    );
    if (!hasBuiltinShell && isShellCommandSearchQuery(rawSearchQuery)) {
      return {
        output: {
          ok: true,
          found: false,
          activated: [],
          tools: [],
          message:
            'Shell execution is disabled in this environment. Complete the task with your offered tools; do not search for shell tools or delegate shell work.',
        },
      };
    }
    const groupSet = new Set<string>();
    for (const tool of searchable) {
      if (activeNames.has(tool.name)) continue;
      const m = /^\[([^\]]+)\]/.exec(String(tool.description ?? '').trim());
      const label = m?.[1]?.trim();
      if (label) groupSet.add(label);
    }
    const availableGroups = [...groupSet].sort((a, b) => a.localeCompare(b)).slice(0, 20);
    const message =
      availableGroups.length > 0
        ? `Unavailable. Other groups: ${availableGroups.join(', ')}.`
        : 'Unavailable. Use the offered tools.';
    return {
      output: {
        ok: true,
        found: false,
        activated: [],
        tools: [],
        availableGroups,
        message,
      },
    };
  }

  if (toolName === 'TeamTasks') {
    const action = String(args.action ?? 'list');
    if (action === 'list') {
      return { output: { ok: true, tasks: runner.db.listTeamTasks(convId) } };
    }
    if (action === 'create') {
      const title = String(args.title ?? '').trim();
      if (!title) return { output: { error: 'title is required' }, isError: true };
      const task = runner.db.createTeamTask({
        conversationAgentId: convId,
        title,
        ...(typeof args.description === 'string' ? { description: args.description } : {}),
        ...(Array.isArray(args.dependsOn) ? { dependsOn: args.dependsOn.map(String) } : {}),
      });
      return { output: { ok: true, task } };
    }
    const taskId = String(args.taskId ?? '').trim();
    if (!taskId) return { output: { error: 'taskId is required' }, isError: true };
    if (action === 'claim') {
      const ownerId = typeof args.ownerId === 'string' && args.ownerId.trim() ? args.ownerId.trim() : agentId;
      const expectedVersion = typeof args.expectedVersion === 'number' ? args.expectedVersion : undefined;
      const res = runner.db.claimTeamTask(convId, taskId, ownerId, expectedVersion);
      return { output: res, isError: !res.ok };
    }
    if (action === 'complete' || action === 'block') {
      const taskOpts = {
        ...(typeof args.ownerId === 'string' && args.ownerId.trim() ? { ownerId: args.ownerId.trim() } : {}),
        ...(typeof args.expectedVersion === 'number' ? { expectedVersion: args.expectedVersion } : {}),
      };
      const res =
        action === 'complete'
          ? runner.db.completeTeamTask(convId, taskId, typeof args.result === 'string' ? args.result : undefined, taskOpts)
          : runner.db.blockTeamTask(convId, taskId, typeof args.result === 'string' ? args.result : undefined, taskOpts);
      return { output: res, isError: !res.ok };
    }
    return { output: { error: `Unknown TeamTasks action: ${action}` }, isError: true };
  }

  if (toolName === 'ManagePlan') {
    if (!hooks.planMode) {
      return { output: { error: 'PlanModeManager is not configured' }, isError: true };
    }
    const action = String(args.action ?? 'status');
    const title = typeof args.title === 'string' ? args.title : undefined;
    const content = typeof args.content === 'string' ? args.content : undefined;
    const feedback = typeof args.feedback === 'string' ? args.feedback : '';
    let plan;
    if (action === 'enter') plan = hooks.planMode.enter(convId, { title, content });
    else if (action === 'update') plan = hooks.planMode.update(convId, { title, content });
    else if (action === 'submit') plan = hooks.planMode.submit(convId, { title, content });
    else if (action === 'approve') plan = hooks.planMode.approve(convId, feedback);
    else if (action === 'reject') plan = hooks.planMode.reject(convId, feedback);
    else if (action === 'exit') plan = hooks.planMode.exit(convId);
    else plan = hooks.planMode.get(convId);
    if (action !== 'status') {
      hooks.onProgressStateChanged?.(convId);
    }
    return { output: { ok: true, plan } };
  }

  if (toolName === 'ManageGoal') {
    const action = String(args.action ?? 'status');
    if (action === 'status') {
      return { output: { ok: true, goal: runner.db.getAgentGoal(convId) } };
    }
    if (action === 'clear') {
      runner.db.clearAgentGoal(convId);
      hooks.onGoalUpdated?.(convId);
      return { output: { ok: true, goal: null } };
    }
    const existing = runner.db.getAgentGoal(convId);
    if (
      existing &&
      typeof args.expectedVersion === 'number' &&
      existing.version !== args.expectedVersion
    ) {
      return {
        output: {
          ok: false,
          error: `Version conflict: expected ${args.expectedVersion}, current is ${existing.version}`,
          goal: existing,
        },
        isError: true,
      };
    }
    const now = Date.now();
    if (action === 'create') {
      const objective = String(args.objective ?? '').trim();
      if (!objective) return { output: { error: 'objective is required' }, isError: true };
      const mode: GoalMode = args.mode === 'ralph_fresh' ? 'ralph_fresh' : 'same_session';
      const maxRounds = Math.max(
        1,
        Math.min(HARD_GOAL_MAX_ROUNDS, Math.floor(typeof args.maxRounds === 'number' ? args.maxRounds : DEFAULT_GOAL_MAX_ROUNDS)),
      );
      const maxTokenBudget =
        typeof args.maxTokenBudget === 'number' && args.maxTokenBudget > 0
          ? Math.floor(args.maxTokenBudget)
          : null;
      const goal = runner.db.upsertAgentGoal({
        agentId: convId,
        objective,
        acceptanceCriteria: typeof args.acceptanceCriteria === 'string' ? args.acceptanceCriteria.trim() : '',
        status: 'active',
        mode,
        roundsCompleted: 0,
        maxRounds,
        tokensUsed: 0,
        maxTokenBudget,
        consecutiveNoProgress: 0,
        consecutiveErrors: 0,
        lastProgressFingerprint: hooks.workingState?.computeProgressFingerprint(convId) ?? '',
        lastHandoff: '',
        blockCode: null,
        blockReason: null,
        version: (existing?.version ?? 0) + 1,
        updatedAtMs: now,
        ...(typeof args.expectedVersion === 'number'
          ? { expectedVersion: existing ? args.expectedVersion : 0 }
          : {}),
      });
      if (!goal) {
        return {
          output: {
            ok: false,
            error: 'Version conflict: goal was modified concurrently',
            goal: runner.db.getAgentGoal(convId),
          },
          isError: true,
        };
      }
      hooks.onGoalUpdated?.(convId);
      return { output: { ok: true, goal } };
    }
    if (!existing) {
      return { output: { ok: false, error: 'No active goal found for this conversation' }, isError: true };
    }
    let nextStatus = existing.status;
    let blockCode = existing.blockCode;
    let blockReason = existing.blockReason;
    if (action === 'pause') nextStatus = 'paused';
    else if (action === 'resume') {
      nextStatus = 'active';
      blockCode = null;
      blockReason = null;
    } else if (action === 'complete') {
      nextStatus = 'completed';
      blockCode = null;
      blockReason = null;
    } else if (action === 'block') {
      nextStatus = 'blocked';
      blockCode = 'USER_OR_AGENT_BLOCKED';
      blockReason = typeof args.reason === 'string' ? args.reason : 'Blocked';
    }
    const goal = runner.db.upsertAgentGoal({
      ...existing,
      objective: typeof args.objective === 'string' && args.objective.trim() ? args.objective.trim() : existing.objective,
      acceptanceCriteria:
        typeof args.acceptanceCriteria === 'string' ? args.acceptanceCriteria.trim() : existing.acceptanceCriteria,
      mode: args.mode === 'ralph_fresh' ? 'ralph_fresh' : args.mode === 'same_session' ? 'same_session' : existing.mode,
      maxRounds:
        typeof args.maxRounds === 'number'
          ? Math.max(1, Math.min(HARD_GOAL_MAX_ROUNDS, Math.floor(args.maxRounds)))
          : existing.maxRounds,
      maxTokenBudget:
        typeof args.maxTokenBudget === 'number'
          ? args.maxTokenBudget > 0
            ? Math.floor(args.maxTokenBudget)
            : null
          : existing.maxTokenBudget,
      status: nextStatus,
      blockCode,
      blockReason,
      version: existing.version + 1,
      updatedAtMs: now,
      expectedVersion: existing.version,
    });
    if (!goal) {
      return {
        output: {
          ok: false,
          error: 'Version conflict: goal was modified or cleared concurrently',
          goal: runner.db.getAgentGoal(convId),
        },
        isError: true,
      };
    }
    hooks.onGoalUpdated?.(convId);
    return { output: { ok: true, goal } };
  }

  if (toolName === 'RunRalphLoop') {
    if (!hooks.runRalphLoopFn) {
      return { output: { error: 'Ralph loop runner is not configured' }, isError: true };
    }
    const objective = String(args.objective ?? '').trim();
    if (!objective) return { output: { error: 'objective is required' }, isError: true };
    const res = await hooks.runRalphLoopFn({
      agentId,
      conversationAgentId: convId,
      userId,
      ...(opts?.role ? { role: opts.role } : {}),
      ...(opts?.automationRun ? { automationRun: opts.automationRun } : {}),
      objective,
      ...(typeof args.acceptanceCriteria === 'string' ? { acceptanceCriteria: args.acceptanceCriteria } : {}),
      ...(typeof args.maxRounds === 'number' ? { maxRounds: args.maxRounds } : {}),
      ...(typeof args.maxTokenBudget === 'number' ? { maxTokenBudget: args.maxTokenBudget } : {}),
      ...(opts?.signal ? { signal: opts.signal } : {}),
    });
    return { output: res, isError: res.ok === false };
  }

  if (toolName === 'RunWorkflow') {
    if (!hooks.runWorkflowFn) {
      return { output: { error: 'Workflow runner is not configured' }, isError: true };
    }
    const steps = Array.isArray(args.steps) ? (args.steps as WorkflowSpec['steps']) : [];
    const res = await hooks.runWorkflowFn({
      agentId,
      conversationAgentId: convId,
      userId,
      ...(opts?.role ? { role: opts.role } : {}),
      ...(opts?.automationRun ? { automationRun: opts.automationRun } : {}),
      spec: {
        ...(typeof args.name === 'string' ? { name: args.name } : {}),
        ...(typeof args.failFast === 'boolean' ? { failFast: args.failFast } : {}),
        steps,
      },
      signal: opts?.signal,
    });
    return { output: res, isError: !res.ok };
  }

  if (toolName === 'McpListResources' || toolName === 'McpReadResource' || toolName === 'McpListPrompts') {
    if (!runner.connectors) {
      return { output: { error: 'Connectors manager is not configured' }, isError: true };
    }
    const connectorId = String(args.connectorId ?? '').trim();
    if (!connectorId) return { output: { error: 'connectorId is required' }, isError: true };
    const callerRole: 'admin' | 'member' = runner.db.getUserById(userId)?.role === 'admin' ? 'admin' : 'member';
    if (toolName === 'McpListResources') {
      return runner.connectors.listResources(connectorId, { userId, role: callerRole }, opts?.signal);
    }
    if (toolName === 'McpListPrompts') {
      return runner.connectors.listPrompts(connectorId, { userId, role: callerRole }, opts?.signal);
    }
    const uri = String(args.uri ?? '').trim();
    if (!uri) return { output: { error: 'uri is required' }, isError: true };
    return runner.connectors.readResource(connectorId, uri, { userId, role: callerRole }, opts?.signal);
  }

  if (toolName === 'ListTurnFileChanges') {
    const boxAgentId = convId !== agentId && Boolean(runner.db.getAgentRecord(convId)?.isGroup) ? agentId : convId;
    const limit = typeof args.limit === 'number' ? Math.max(1, Math.min(200, Math.floor(args.limit))) : 50;
    const rows = runner.db.listTurnFileSnapshots(boxAgentId, limit).map((r) => ({
      id: r.id,
      requestId: r.requestId,
      filePath: r.filePath,
      existed: r.existed,
      beforeSha256: r.beforeSha256,
      afterSha256: r.afterSha256,
      createdAtMs: r.createdAtMs,
    }));
    return { output: { ok: true, snapshots: rows } };
  }

  if (toolName === 'RollbackTurnFiles') {
    const boxAgentId = convId !== agentId && Boolean(runner.db.getAgentRecord(convId)?.isGroup) ? agentId : convId;
    const requestIds = Array.isArray(args.requestIds)
      ? args.requestIds.map((x) => String(x ?? '').trim()).filter(Boolean)
      : [];
    if (requestIds.length === 0) {
      return { output: { error: 'requestIds must be a non-empty array' }, isError: true };
    }
    const outcome = await runner.withBoxClientRetry(boxAgentId, userId, (client) =>
      rollbackSnapshotsForRequests(runner.db, client, boxAgentId, requestIds),
    );
    if (outcome.missing) {
      return { output: { error: BOX_UNCONFIGURED_MSG }, isError: true };
    }
    return {
      output: { ok: outcome.value.errors.length === 0, ...outcome.value },
      isError: outcome.value.errors.length > 0,
    };
  }

  if (toolName === 'ListBackgroundJobs') {
    if (!hooks.backgroundJobs) {
      return { output: { jobs: [] } };
    }
    return { output: { jobs: hooks.backgroundJobs.listJobs(convId) } };
  }

  if (toolName === 'ReadBackgroundJob') {
    const jobId = String(args.jobId ?? '').trim();
    if (!jobId) return { output: { error: 'jobId is required' }, isError: true };
    if (!hooks.backgroundJobs) {
      return { output: { error: 'BackgroundJobManager is not configured' }, isError: true };
    }
    const res = hooks.backgroundJobs.readJob(convId, jobId, {
      ...(typeof args.tailLines === 'number' ? { tailLines: args.tailLines } : {}),
      ...(typeof args.offset === 'number' ? { offset: args.offset } : {}),
      ...(typeof args.limit === 'number' ? { limit: args.limit } : {}),
      ...(typeof args.grep === 'string' ? { grep: args.grep } : {}),
    });
    return { output: res, isError: !res.ok };
  }

  if (toolName === 'StopBackgroundJob') {
    const jobId = String(args.jobId ?? '').trim();
    if (!jobId) return { output: { error: 'jobId is required' }, isError: true };
    if (!hooks.backgroundJobs) {
      return { output: { error: 'BackgroundJobManager is not configured' }, isError: true };
    }
    const res = hooks.backgroundJobs.stopJob(convId, jobId);
    return { output: res, isError: !res.ok };
  }

  if (toolName === 'ListTrackedTasks') {
    const includeCompleted = args.includeCompleted !== false;
    const all = runner.db.listAgentTasks(agentId);
    const tasks = includeCompleted
      ? all
      : all.filter((t) => t.status !== 'done' && t.status !== 'canceled');
    return { output: { tasks } };
  }

  if (toolName === 'CreateTrackedTasks') {
    const rawList = Array.isArray(args.tasks)
      ? (args.tasks as Array<Record<string, unknown>>)
      : typeof args.title === 'string'
        ? [args]
        : [];
    if (rawList.length === 0) {
      return { output: { error: 'tasks array or title is required' }, isError: true };
    }
    let snapshot = null;
    let succeeded = 0;
    const failed: Array<{ title?: string; key?: string; error: string }> = [];
    for (const item of rawList) {
      try {
        snapshot = runner.db.mutateAgentTask(agentId, {
          op: 'create',
          key: typeof item.key === 'string' ? item.key : undefined,
          title: String(item.title ?? ''),
          status: typeof item.status === 'string' ? item.status : undefined,
          notes: typeof item.notes === 'string' ? item.notes : undefined,
          pinned: Boolean(item.pinned),
        });
        succeeded += 1;
      } catch (err) {
        failed.push({
          ...(typeof item.title === 'string' ? { title: item.title } : {}),
          ...(typeof item.key === 'string' ? { key: item.key } : {}),
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    if (succeeded > 0) hooks.onTasksChanged?.(agentId);
    if (failed.length > 0) {
      return {
        output: {
          ok: false,
          error: failed.map((f) => f.error).join('; '),
          failed,
          ...(snapshot ? { snapshot } : {}),
        },
        isError: true,
      };
    }
    return { output: { ok: true, snapshot } };
  }

  if (toolName === 'UpdateTrackedTasks' || toolName === 'UpdateTrackedTask') {
    const rawUpdates = Array.isArray(args.updates)
      ? (args.updates as Array<Record<string, unknown>>)
      : args.id || args.key
        ? [args]
        : [];
    if (rawUpdates.length === 0) {
      return { output: { error: 'updates array or id/key is required' }, isError: true };
    }
    let snapshot = null;
    let succeeded = 0;
    const failed: Array<{ id?: string; key?: string; error: string }> = [];
    for (const item of rawUpdates) {
      try {
        snapshot = runner.db.mutateAgentTask(agentId, {
          op: 'update',
          id: typeof item.id === 'string' ? item.id : undefined,
          key: typeof item.key === 'string' ? item.key : undefined,
          title: typeof item.title === 'string' ? item.title : undefined,
          status: typeof item.status === 'string' ? item.status : undefined,
          notes: typeof item.notes === 'string' ? item.notes : undefined,
          done: typeof item.done === 'boolean' ? item.done : undefined,
          pinned: typeof item.pinned === 'boolean' ? item.pinned : undefined,
        });
        succeeded += 1;
      } catch (err) {
        failed.push({
          ...(typeof item.id === 'string' ? { id: item.id } : {}),
          ...(typeof item.key === 'string' ? { key: item.key } : {}),
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    if (succeeded > 0) hooks.onTasksChanged?.(agentId);
    if (failed.length > 0) {
      return {
        output: {
          ok: false,
          error: failed.map((f) => f.error).join('; '),
          failed,
          ...(snapshot ? { snapshot } : {}),
        },
        isError: true,
      };
    }
    return { output: { ok: true, snapshot } };
  }

  return null;
}
