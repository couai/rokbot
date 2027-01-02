import fs from 'node:fs';
import path from 'node:path';
import type { BoxManager } from '../box/client.js';
import { isSubPathOrSame, resolveLongestExistingRealPath } from '../box/host-local-box.js';
import type { EventBus } from '../events/bus.js';
import { normalizeAvatarStyle, type AgentRecord, type HostDatabase } from '../storage/db.js';
import { uuid } from '../util/ids.js';
import { removeIsolatedWorktree } from './engine/worktree-isolation.js';
import { detectAnomalousInstructions, validateInstructionsArg } from './tools/policy.js';
import type { ToolRunnerHooks } from './tools.js';

const KERNEL_ORGANIC_SHAPES = ['blob', 'cloud', 'hex', 'heart', 'star', 'tile'] as const;
const KERNEL_ORGANIC_COLORS = ['#3B82F6', '#8B5CF6', '#EC4899', '#F59E0B', '#10B981', '#06B6D4', '#EF4444'] as const;

function kernelNameHash(name: string): number {
  let h = 2166136261;
  for (let i = 0; i < name.length; i++) {
    h ^= name.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

interface AgentToolDeps {
  db: HostDatabase;
  bus: EventBus;
  boxManager: BoxManager;
  resetAgentRuntime: (id: string, opts: { deleted: boolean }) => void;
  interruptAgentRun: (id: string, opts: { discardSteers: boolean }) => void;
  scheduleOnboarding: (id: string, userId: string, opts: { force: boolean }) => void;
  forgetDeletedAgentMemory?: (agentId: string, ownerUserId: string) => void;
}

/** Management actions available to bots, including workspace confinement and group membership. */
export function createAgentToolHooks(deps: AgentToolDeps): Pick<ToolRunnerHooks,
  'createAgentFn' | 'updateAgentFn' | 'deleteAgentFn' | 'updateAvatarFn' | 'createGroupFn' | 'manageGroupMembersFn'
> {
  /**
   * Effective workspace confinement of the *calling* bot (issue #455 guardrails):
   * returns whether its workspace is narrowed and the resolved workspaceRoot it
   * may hand down to teammate bots.
   */
  function resolveCallerWorkspaceScope(callerAgentId: string | undefined): { scoped: boolean; root: string | null } {
    if (!callerAgentId) return { scoped: false, root: null };
    try {
      const ws = deps.boxManager.resolveHostWorkspaceForAgent(callerAgentId);
      if (!ws.scoped) return { scoped: false, root: null };
      // Resolve symlinks so containment compares real paths.
      return { scoped: true, root: resolveLongestExistingRealPath(path.resolve(ws.workspaceRoot)) };
    } catch {
      // Fail closed: an unexpected lookup error must never bypass confinement.
      return { scoped: true, root: null };
    }
  }

  return {
    createAgentFn: ({ userId, callerAgentId, workspaceDir, name, title, description, instructions, avatarShape, avatarColor, avatarStyle, kickstart }) => {
      const cleanName = name.trim().slice(0, 120) || 'Assistant';
      const instrError = validateInstructionsArg(instructions);
      if (instrError) return { ok: false, error: instrError };
      const now = Date.now();
      const id = `bot-${uuid().slice(0, 12)}`;
      // Optional per-bot workspaceDir: admin-only, validated BEFORE the agent
      // is inserted so an invalid path never leaves an orphan agent record.
      let nextWorkspaceDir: string | null = null;
      if (workspaceDir !== undefined) {
        const callerRole = deps.db.getUserById(userId)?.role ?? 'member';
        if (callerRole !== 'admin') return { ok: false, error: 'workspaceDir requires an admin caller' };
        const scope = resolveCallerWorkspaceScope(callerAgentId);
        const wantsDir = typeof workspaceDir === 'string' && workspaceDir.trim() ? workspaceDir.trim() : null;
        if (scope.scoped) {
          if (!wantsDir) {
            return {
              ok: false,
              error: 'A workspace-restricted bot must assign a workspaceDir inside its own workspace root when creating a teammate bot',
            };
          }
          if (
            !scope.root ||
            !isSubPathOrSame(resolveLongestExistingRealPath(path.resolve(wantsDir)), resolveLongestExistingRealPath(scope.root))
          ) {
            return {
              ok: false,
              error: `workspaceDir must stay inside the caller bot's workspace root (${scope.root ?? 'unknown'})`,
            };
          }
        }
        if (wantsDir) {
          try {
            nextWorkspaceDir = deps.boxManager.validateBotWorkspaceDirForBot(id, wantsDir);
          } catch (err) {
            return { ok: false, error: err instanceof Error ? err.message : String(err) };
          }
        }
      }
      const rec: AgentRecord = {
        id,
        ownerUserId: userId,
        name: cleanName,
        title: title ?? '',
        description: description ?? '',
        instructions: instructions ?? '',
        role: 'assistant',
        avatarPath: null,
        avatarVersion: 1,
        avatarShape: avatarShape || KERNEL_ORGANIC_SHAPES[kernelNameHash(cleanName) % KERNEL_ORGANIC_SHAPES.length]!,
        avatarColor: avatarColor || KERNEL_ORGANIC_COLORS[(kernelNameHash(`color:${cleanName}`) >>> 3) % KERNEL_ORGANIC_COLORS.length]!,
        avatarStyle: normalizeAvatarStyle(avatarStyle),
        isActive: false,
        isRunning: false,
        isComposingMessage: false,
        hasUnread: false,
        unreadCount: 0,
        lastViewedAtMs: now,
        lastActivityAtMs: now,
        awaitingUserResponse: null,
        activeProgress: null,
        notificationsEnabled: true,
        notifyOnUpdatesEnabled: true,
        isHiddenFromSidebar: false,
        origin: 'agent',
        isGroup: false,
        voice: {},
        createdAtMs: now,
        updatedAtMs: now,
      };
      // Atomic same-owner duplicate-name guard + insert inside a single write transaction
      // so concurrent retries never create duplicate bots or leave orphans.
      const needle = cleanName.toLowerCase();
      const dup = deps.db.db
        .transaction(() => {
          const existingSameName = deps.db
            .listOwnedAgentRecords(userId)
            .find((a) => !a.isGroup && a.name.trim().toLowerCase() === needle);
          if (existingSameName) {
            return {
              duplicateOf: existingSameName.id,
              error: `A bot named "${cleanName}" already exists (${existingSameName.id}). Use UpdateAgent to modify it, or call CreateAgent with a different name.`,
            };
          }
          deps.db.insertAgent(rec);
          return null;
        })
        .immediate();
      if (dup) {
        return { ok: false, error: dup.error, duplicateOf: dup.duplicateOf };
      }
      if (nextWorkspaceDir) {
        try {
          const ws = deps.boxManager.setBotWorkspaceDir(id, nextWorkspaceDir);
          nextWorkspaceDir = ws.workspaceDir;
        } catch (err) {
          // Validation already passed, so this is unexpected: roll the agent back
          // before anything was published to clients.
          deps.db.deleteAgents([id]);
          deps.resetAgentRuntime(id, { deleted: true });
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      }
      const summary = deps.db.toAgentSummary(deps.db.getAgentRecord(id) ?? rec, false);
      if (nextWorkspaceDir) {
        deps.bus.publish('forever-box', {
          agentId: id,
          executionBoxId: deps.boxManager.getBotBinding(id),
          workspaceDir: nextWorkspaceDir,
          updatedAtMs: Date.now(),
        });
      }
      deps.bus.publish('agent-upserted', { activeAgentId: id, agent: summary }, { ownerUserId: userId, agentId: id });
      deps.bus.publishAgentsSnapshot(userId);
      if (kickstart === true) {
        deps.scheduleOnboarding(id, userId, { force: true });
      }
      const anomaly = detectAnomalousInstructions(instructions);
      return {
        ok: true,
        agent: summary as unknown as Record<string, unknown>,
        workspaceDir: nextWorkspaceDir,
        ...(anomaly ? { warnings: [anomaly.reason] } : {}),
      };
    },
    updateAgentFn: ({ userId, callerAgentId, workspaceDir, agentId: targetId, name, title, description, instructions, avatarShape, avatarColor, avatarStyle, notifyOnUpdatesEnabled, isHiddenFromSidebar, voiceId, voiceSpeed, voiceLanguage }) => {
      const instrError = validateInstructionsArg(instructions);
      if (instrError) return { ok: false, error: instrError };
      const userRole = deps.db.getUserById(userId)?.role ?? 'member';
      const existing = deps.db.canUserAccessAgent(userId, userRole, targetId);
      if (!existing) return { ok: false, error: `Agent not found or inaccessible: ${targetId}` };
      // Optional per-bot workspaceDir override (issue #455): validate first, persist after.
      let nextWorkspaceDir: string | null | undefined;
      if (workspaceDir !== undefined) {
        const targetOwnerRole = deps.db.getUserById(existing.ownerUserId)?.role ?? 'member';
        if (userRole !== 'admin' || targetOwnerRole !== 'admin') {
          return { ok: false, error: 'workspaceDir requires an admin caller and an admin-owned target bot' };
        }
        const wantsDir = typeof workspaceDir === 'string' && workspaceDir.trim() ? workspaceDir.trim() : null;
        const callerScope = resolveCallerWorkspaceScope(callerAgentId);
        if (callerScope.scoped) {
          const isSelf = Boolean(callerAgentId) && callerAgentId === targetId;
          if (isSelf) {
            return { ok: false, error: 'A workspace-restricted bot cannot change its own workspaceDir' };
          }
          if (wantsDir) {
            if (
              !callerScope.root ||
              !isSubPathOrSame(
                resolveLongestExistingRealPath(path.resolve(wantsDir)),
                resolveLongestExistingRealPath(callerScope.root),
              )
            ) {
              return {
                ok: false,
                error: `workspaceDir must stay inside the caller bot's workspace root (${callerScope.root ?? 'unknown'})`,
              };
            }
          } else {
            // Clearing an override widens the teammate to the effective root it
            // falls back to: shared -> hostWorkspaceDir, isolated -> its own dir.
            // Compare THAT root (not the old override) with the caller's root.
            const wsCfg = deps.boxManager.getConfig();
            const postClearRoot =
              wsCfg.hostWorkspaceIsolation === 'isolated'
                ? path.join(wsCfg.hostWorkspaceDir, targetId)
                : wsCfg.hostWorkspaceDir;
            const realPostClear = resolveLongestExistingRealPath(path.resolve(postClearRoot));
            const realCaller = callerScope.root ? resolveLongestExistingRealPath(callerScope.root) : null;
            const widened = !realCaller || !isSubPathOrSame(realPostClear, realCaller);
            if (widened) {
              return { ok: false, error: "Clearing this bot's workspaceDir would widen it outside the caller bot's workspace root" };
            }
          }
        }
        if (wantsDir) {
          try {
            nextWorkspaceDir = deps.boxManager.validateBotWorkspaceDirForBot(targetId, wantsDir);
          } catch (err) {
            return { ok: false, error: err instanceof Error ? err.message : String(err) };
          }
        } else {
          nextWorkspaceDir = null;
        }
      }
      const patch: Partial<AgentRecord> = {};
      if (name !== undefined && name.trim()) patch.name = name.trim().slice(0, 120);
      if (title !== undefined) patch.title = title;
      if (description !== undefined) patch.description = description;
      if (instructions !== undefined) patch.instructions = instructions;
      if (avatarShape !== undefined && avatarShape) patch.avatarShape = avatarShape;
      if (avatarColor !== undefined && avatarColor) patch.avatarColor = avatarColor;
      if (avatarStyle !== undefined && avatarStyle) patch.avatarStyle = normalizeAvatarStyle(avatarStyle);
      if (notifyOnUpdatesEnabled !== undefined) patch.notifyOnUpdatesEnabled = notifyOnUpdatesEnabled;
      if (isHiddenFromSidebar !== undefined) patch.isHiddenFromSidebar = isHiddenFromSidebar;
      if (voiceId !== undefined || voiceSpeed !== undefined || voiceLanguage !== undefined) {
        const nextVoice: Record<string, unknown> = { ...(existing.voice ?? {}) };
        if (typeof voiceId === 'string' && voiceId.trim()) {
          nextVoice.id = voiceId.trim();
          nextVoice.voiceId = voiceId.trim();
        }
        if (typeof voiceSpeed === 'number' && Number.isFinite(voiceSpeed)) {
          nextVoice.speed = Math.round(Math.max(0.5, Math.min(2.0, voiceSpeed)) * 100) / 100;
        }
        if (typeof voiceLanguage === 'string') {
          nextVoice.language = voiceLanguage.trim();
        }
        patch.voice = nextVoice;
      }
      const updated = deps.db.updateAgentFields(targetId, patch);
      if (!updated) return { ok: false, error: `Agent not found: ${targetId}` };
      if (nextWorkspaceDir !== undefined) {
        try {
          const ws = deps.boxManager.setBotWorkspaceDir(targetId, nextWorkspaceDir);
          nextWorkspaceDir = ws.workspaceDir;
          deps.bus.publish('forever-box', {
            agentId: targetId,
            executionBoxId: deps.boxManager.getBotBinding(targetId),
            workspaceDir: ws.workspaceDir,
            updatedAtMs: Date.now(),
          });
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      }
      const anomaly = detectAnomalousInstructions(instructions);
      const summary = deps.db.toAgentSummary(updated, false);
      deps.bus.publish('agent-upserted', { activeAgentId: targetId, agent: summary }, { ownerUserId: updated.ownerUserId, agentId: targetId });
      return {
        ok: true,
        agent: summary as unknown as Record<string, unknown>,
        ...(nextWorkspaceDir !== undefined ? { workspaceDir: nextWorkspaceDir } : {}),
        ...(anomaly ? { warnings: [anomaly.reason] } : {}),
      };
    },
    deleteAgentFn: ({ userId, agentId: targetId }) => {
      if (targetId === 'main') return { ok: false, error: 'Cannot delete the primary main bot' };
      const existing = deps.db.canUserAccessAgent(userId, 'member', targetId);
      if (!existing) return { ok: false, error: `Agent not found or inaccessible: ${targetId}` };
      deps.interruptAgentRun(targetId, { discardSteers: true });
      const persistedWorktrees = deps.db.listSubagentWorktreesForAgents([targetId]);
      const deletedIds = deps.db.deleteAgents([targetId]);
      if (deletedIds.length === 0) return { ok: false, error: `Failed to delete agent: ${targetId}` };
      for (const wt of persistedWorktrees) {
        void removeIsolatedWorktree(wt.worktreePath, wt.worktreePath, wt.worktreeBranch, true).catch(() => {});
      }
      for (const id of deletedIds) {
        deps.resetAgentRuntime(id, { deleted: true });
        deps.forgetDeletedAgentMemory?.(id, existing.ownerUserId);
      }
      deps.bus.publish('agent-deleted', { id: targetId }, { ownerUserId: existing.ownerUserId });
      deps.bus.publishAgentsSnapshot(existing.ownerUserId);
      return { ok: true, deleted: true };
    },
    updateAvatarFn: ({ userId, agentId: targetId, imageBytes, mimeType }) => {
      const existing = deps.db.canUserAccessAgent(userId, 'member', targetId);
      if (!existing) return { ok: false, error: `Agent not found or inaccessible: ${targetId}` };
      const ext = mimeType === 'image/jpeg' ? 'jpg' : mimeType === 'image/webp' ? 'webp' : 'png';
      const dir = path.join(deps.db.agentsDir, targetId);
      fs.mkdirSync(dir, { recursive: true });
      const outPath = path.join(dir, `avatar.${ext}`);
      fs.writeFileSync(outPath, imageBytes);
      const nextVersion = (existing.avatarVersion ?? 0) + 1;
      const updated = deps.db.updateAgentFields(targetId, { avatarPath: outPath, avatarVersion: nextVersion });
      if (updated) {
        deps.bus.publish(
          'agent-upserted',
          { activeAgentId: targetId, agent: deps.db.toAgentSummary(updated, false) },
          { ownerUserId: updated.ownerUserId, agentId: targetId },
        );
      }
      return { ok: true, avatarVersion: nextVersion };
    },
    createGroupFn: ({ userId, name, description, memberAgentIds }) => {
      const validMembers: string[] = [];
      for (const mid of memberAgentIds) {
        const rec = deps.db.canUserAccessAgent(userId, 'member', mid);
        if (!rec || rec.isGroup) return { ok: false, error: `Unknown or invalid member bot: ${mid}` };
        validMembers.push(mid);
      }
      if (validMembers.length === 0 || validMembers.length > 6) {
        return { ok: false, error: 'Group requires 1 to 6 non-group bot members' };
      }
      const now = Date.now();
      const id = `grp-${uuid().slice(0, 12)}`;
      const rec: AgentRecord = {
        id,
        ownerUserId: userId,
        name: name.trim() || 'Group Chat',
        title: 'Group Chat',
        description: description ?? '',
        instructions: '',
        role: 'assistant',
        avatarPath: null,
        avatarVersion: 1,
        avatarShape: KERNEL_ORGANIC_SHAPES[kernelNameHash(name) % KERNEL_ORGANIC_SHAPES.length]!,
        avatarColor: KERNEL_ORGANIC_COLORS[(kernelNameHash(`color:${name}`) >>> 3) % KERNEL_ORGANIC_COLORS.length]!,
        avatarStyle: 'orb',
        isActive: false,
        isRunning: false,
        isComposingMessage: false,
        hasUnread: false,
        unreadCount: 0,
        lastViewedAtMs: now,
        lastActivityAtMs: now,
        awaitingUserResponse: null,
        activeProgress: null,
        notificationsEnabled: true,
        notifyOnUpdatesEnabled: true,
        isHiddenFromSidebar: false,
        origin: 'agent',
        isGroup: true,
        voice: {},
        createdAtMs: now,
        updatedAtMs: now,
      };
      deps.db.insertAgent(rec, validMembers);
      const summary = deps.db.toAgentSummary(rec, false);
      deps.bus.publish('agent-upserted', { activeAgentId: id, agent: summary }, { ownerUserId: userId, agentId: id });
      deps.bus.publishAgentsSnapshot(userId);
      return { ok: true, group: summary as unknown as Record<string, unknown> };
    },
    manageGroupMembersFn: ({ userId, groupId, action, memberAgentIds }) => {
      const groupRec = deps.db.canUserAccessAgent(userId, 'member', groupId);
      if (!groupRec || !groupRec.isGroup) {
        return { ok: false, error: `Group not found or inaccessible: ${groupId}` };
      }
      const current = new Set(deps.db.getGroupMemberIds(groupId));
      const validatedTargets: string[] = [];
      for (const mid of memberAgentIds) {
        if (action === 'remove') {
          validatedTargets.push(mid);
          continue;
        }
        const rec = deps.db.canUserAccessAgent(userId, 'member', mid);
        if (!rec || rec.isGroup || rec.ownerUserId !== groupRec.ownerUserId) {
          return { ok: false, error: `Unknown or invalid member bot: ${mid}` };
        }
        validatedTargets.push(mid);
      }
      let nextIds: string[];
      if (action === 'add') {
        for (const mid of validatedTargets) current.add(mid);
        nextIds = [...current];
      } else if (action === 'remove') {
        for (const mid of validatedTargets) current.delete(mid);
        nextIds = [...current];
      } else {
        nextIds = [...new Set(validatedTargets)];
      }
      if (nextIds.length === 0 || nextIds.length > 6) {
        return { ok: false, error: `Group must keep 1 to 6 members (got ${nextIds.length})` };
      }
      deps.db.setGroupMembers(groupId, nextIds);
      const updated = deps.db.updateAgentFields(groupId, { updatedAtMs: Date.now() });
      if (updated) {
        deps.bus.publish(
          'agent-upserted',
          { activeAgentId: groupId, agent: deps.db.toAgentSummary(updated, false) },
          { ownerUserId: updated.ownerUserId, agentId: groupId },
        );
      }
      return { ok: true, memberIds: nextIds };
    },
  };
}
