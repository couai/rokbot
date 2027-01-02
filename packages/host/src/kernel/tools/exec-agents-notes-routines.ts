import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { extractSendMessageRelayText, type SendMessageRelayAttachment } from '../../storage/repos/transcript.js';
import { HttpError } from '../../util/http.js';
import { uuid } from '../../util/ids.js';
import { isBuiltinRokBotAppUiSkillRef, ROKBOT_APP_UI_SKILL_ID } from '../prompt-assembler.js';
import { isValidCron } from '../scheduler.js';
import { findAutomation } from '../scheduler/automations.js';
import { validateWorkspaceDirArg, normalizeWorkspaceDirArg, validateInstructionsArg } from './policy.js';
import { isToolDeniedByRolePolicy } from './role-policy.js';
import type { ToolExecutionResult, ToolExecOpts, ToolRunnerAccess } from './types.js';

export async function execAgentsNotesRoutinesTool(
  runner: ToolRunnerAccess,
  agentId: string,
  userId: string,
  convId: string,
  toolName: string,
  args: Record<string, unknown>,
  opts?: ToolExecOpts,
): Promise<ToolExecutionResult | null> {
  const hooks = runner.getHooks();
  if (toolName === 'ListAgents') {
    const agents = runner.db.listOwnedAgentRecords(userId);
    return {
      output: {
        agents: agents.map((a) => ({
          id: a.id,
          name: a.name,
          title: a.title,
          description: a.description,
          isGroup: a.isGroup,
          isRunning: a.isRunning,
          ...(a.isGroup ? { memberIds: runner.db.getGroupMemberIds(a.id) } : {}),
        })),
      },
    };
  }

  if (toolName === 'CreateAgent') {
    const name = String(args.name ?? '').trim();
    if (!name) return { output: { error: 'name is required' }, isError: true };
    if (!hooks.createAgentFn) {
      return { output: { error: 'Agent creation is not available on this host' }, isError: true };
    }
    const hasWorkspaceArg = Object.prototype.hasOwnProperty.call(args, 'workspaceDir') && args.workspaceDir !== undefined;
    const wsArgError = hasWorkspaceArg ? validateWorkspaceDirArg(args.workspaceDir) : null;
    if (wsArgError) return { output: { ok: false, error: wsArgError }, isError: true };
    const hasInstructionsArg =
      Object.prototype.hasOwnProperty.call(args, 'instructions') && args.instructions !== undefined;
    const instrArgError = hasInstructionsArg ? validateInstructionsArg(args.instructions) : null;
    if (instrArgError) return { output: { ok: false, error: instrArgError }, isError: true };
    const created = hooks.createAgentFn({
      userId,
      callerAgentId: agentId,
      ...(hasWorkspaceArg ? { workspaceDir: normalizeWorkspaceDirArg(args.workspaceDir) } : {}),
      name: name.slice(0, 120),
      ...(typeof args.title === 'string' ? { title: args.title.trim() } : {}),
      ...(typeof args.description === 'string' ? { description: args.description.trim() } : {}),
      ...(typeof args.instructions === 'string' ? { instructions: args.instructions } : {}),
      ...(typeof args.avatarShape === 'string' ? { avatarShape: args.avatarShape.trim() } : {}),
      ...(typeof args.avatarColor === 'string' ? { avatarColor: args.avatarColor.trim() } : {}),
      ...(typeof args.avatarStyle === 'string' ? { avatarStyle: args.avatarStyle.trim() } : {}),
      ...(typeof args.kickstart === 'boolean' ? { kickstart: args.kickstart } : {}),
    });
    if (!created.ok || !created.agent) {
      return {
        output: {
          ok: false,
          error: created.error ?? 'Failed to create agent',
          ...(created.duplicateOf ? { duplicateOf: created.duplicateOf } : {}),
        },
        isError: true,
      };
    }
    return {
      output: {
        ok: true,
        id: String(created.agent.id ?? ''),
        name: String(created.agent.name ?? name),
        agent: created.agent,
        ...(hasWorkspaceArg ? { workspaceDir: created.workspaceDir ?? null } : {}),
        ...(created.warnings && created.warnings.length > 0 ? { warnings: created.warnings } : {}),
      },
    };
  }

  if (toolName === 'UpdateAgent') {
    const targetId = String(args.agentId ?? '').trim();
    if (!targetId) return { output: { error: 'agentId is required' }, isError: true };
    if (!hooks.updateAgentFn) {
      return { output: { error: 'Agent updates are not available on this host' }, isError: true };
    }
    const hasWorkspaceArgU = Object.prototype.hasOwnProperty.call(args, 'workspaceDir') && args.workspaceDir !== undefined;
    const wsArgErrorU = hasWorkspaceArgU ? validateWorkspaceDirArg(args.workspaceDir) : null;
    if (wsArgErrorU) return { output: { ok: false, error: wsArgErrorU }, isError: true };
    const hasInstructionsArgU =
      Object.prototype.hasOwnProperty.call(args, 'instructions') && args.instructions !== undefined;
    const instrArgErrorU = hasInstructionsArgU ? validateInstructionsArg(args.instructions) : null;
    if (instrArgErrorU) return { output: { ok: false, error: instrArgErrorU }, isError: true };
    const res = hooks.updateAgentFn({
      userId,
      callerAgentId: agentId,
      ...(hasWorkspaceArgU ? { workspaceDir: normalizeWorkspaceDirArg(args.workspaceDir) } : {}),
      agentId: targetId,
      ...(typeof args.name === 'string' ? { name: args.name.trim() } : {}),
      ...(typeof args.title === 'string' ? { title: args.title.trim() } : {}),
      ...(typeof args.description === 'string' ? { description: args.description.trim() } : {}),
      ...(typeof args.instructions === 'string' ? { instructions: args.instructions } : {}),
      ...(typeof args.avatarShape === 'string' ? { avatarShape: args.avatarShape.trim() } : {}),
      ...(typeof args.avatarColor === 'string' ? { avatarColor: args.avatarColor.trim() } : {}),
      ...(typeof args.avatarStyle === 'string' ? { avatarStyle: args.avatarStyle.trim() } : {}),
      ...(typeof args.voiceId === 'string' ? { voiceId: args.voiceId.trim() } : {}),
      ...(typeof args.voiceSpeed === 'number' ? { voiceSpeed: args.voiceSpeed } : {}),
      ...(typeof args.voiceLanguage === 'string' ? { voiceLanguage: args.voiceLanguage.trim() } : {}),
    });
    return { output: res, isError: !res.ok };
  }

  if (toolName === 'DeleteAgent') {
    const targetId = String(args.agentId ?? '').trim();
    if (!targetId) return { output: { error: 'agentId is required' }, isError: true };
    if (targetId === 'main') {
      return { output: { error: 'Cannot delete the primary main bot' }, isError: true };
    }
    if (!hooks.deleteAgentFn) {
      return { output: { error: 'Agent deletion is not available on this host' }, isError: true };
    }
    const res = hooks.deleteAgentFn({ userId, agentId: targetId });
    return { output: res, isError: !res.ok };
  }

  if (toolName === 'UpdateProfile') {
    if (!hooks.updateAgentFn) {
      return { output: { error: 'Profile updates are not available on this host' }, isError: true };
    }
    const hasInstructionsArgP =
      Object.prototype.hasOwnProperty.call(args, 'instructions') && args.instructions !== undefined;
    const instrArgErrorP = hasInstructionsArgP ? validateInstructionsArg(args.instructions) : null;
    if (instrArgErrorP) return { output: { ok: false, error: instrArgErrorP }, isError: true };
    const res = hooks.updateAgentFn({
      userId,
      agentId,
      ...(typeof args.name === 'string' ? { name: args.name.trim() } : {}),
      ...(typeof args.title === 'string' ? { title: args.title.trim() } : {}),
      ...(typeof args.description === 'string' ? { description: args.description.trim() } : {}),
      ...(typeof args.instructions === 'string' ? { instructions: args.instructions } : {}),
      ...(typeof args.avatarShape === 'string' ? { avatarShape: args.avatarShape.trim() } : {}),
      ...(typeof args.avatarColor === 'string' ? { avatarColor: args.avatarColor.trim() } : {}),
      ...(typeof args.avatarStyle === 'string' ? { avatarStyle: args.avatarStyle.trim() } : {}),
      ...(typeof args.voiceId === 'string' ? { voiceId: args.voiceId.trim() } : {}),
      ...(typeof args.voiceSpeed === 'number' ? { voiceSpeed: args.voiceSpeed } : {}),
      ...(typeof args.voiceLanguage === 'string' ? { voiceLanguage: args.voiceLanguage.trim() } : {}),
      ...(typeof args.notifyOnUpdatesEnabled === 'boolean'
        ? { notifyOnUpdatesEnabled: args.notifyOnUpdatesEnabled }
        : {}),
      ...(typeof args.isHiddenFromSidebar === 'boolean'
        ? { isHiddenFromSidebar: args.isHiddenFromSidebar }
        : {}),
    });
    return { output: res, isError: !res.ok };
  }

  if (toolName === 'UpdateAvatar') {
    const rawPath = String(args.path ?? '').trim();
    if (!rawPath) return { output: { error: 'path is required' }, isError: true };
    if (!hooks.updateAvatarFn) {
      return { output: { error: 'Avatar updates are not available on this host' }, isError: true };
    }
    const MAX_AVATAR_BYTES = 5 * 1024 * 1024;
    let bytes: Buffer | null = null;
    const agentRoot = path.resolve(runner.db.agentsDir, convId);
    const resolvedLocal = path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(agentRoot, rawPath);
    let lst: fs.Stats | null = null;
    try {
      lst = await fs.promises.lstat(resolvedLocal);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        throw err;
      }
    }
    if (lst && !lst.isSymbolicLink() && lst.isFile()) {
      const realRoot = await fs.promises.realpath(agentRoot).catch(() => agentRoot);
      const realLocal = await fs.promises.realpath(resolvedLocal);
      if (realLocal && realLocal.startsWith(realRoot + path.sep)) {
        if (lst.size === 0 || lst.size > MAX_AVATAR_BYTES) {
          return { output: { error: `Avatar image must be between 1 and ${MAX_AVATAR_BYTES} bytes` }, isError: true };
        }
        const nofollowFlag = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0;
        let fh: fs.promises.FileHandle | null = null;
        try {
          fh = await fs.promises.open(realLocal, fs.constants.O_RDONLY | nofollowFlag);
          const fst = await fh.stat();
          if (!fst.isFile()) {
            return { output: { error: 'Avatar path must be a regular file' }, isError: true };
          }
          if (fst.size === 0 || fst.size > MAX_AVATAR_BYTES) {
            return { output: { error: `Avatar image must be between 1 and ${MAX_AVATAR_BYTES} bytes` }, isError: true };
          }
          bytes = await fh.readFile();
        } catch (err) {
          const code = (err as NodeJS.ErrnoException)?.code;
          if (code === 'ELOOP') {
            return { output: { error: 'Avatar path must be a regular file' }, isError: true };
          }
          if (code !== 'ENOENT') {
            throw err;
          }
        } finally {
          await fh?.close();
        }
      }
    }
    if (!bytes) {
      const boxAgentId = convId !== agentId && Boolean(runner.db.getAgentRecord(convId)?.isGroup) ? agentId : convId;
      const readAvatar = await runner.withBoxClientRetry(boxAgentId, userId, (client) =>
        client.readFileChunk(rawPath, 0, MAX_AVATAR_BYTES + 1),
      );
      if (readAvatar.missing) {
        return { output: { error: 'File not found in agent storage and box is unavailable' }, isError: true };
      }
      bytes = Buffer.from(readAvatar.value.data, 'base64');
    }
    if (!bytes || bytes.length === 0 || bytes.length > MAX_AVATAR_BYTES) {
      return { output: { error: `Avatar image must be between 1 and ${MAX_AVATAR_BYTES} bytes` }, isError: true };
    }
    const isPng = bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
    const isJpeg = bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
    const isWebp =
      bytes.length >= 12 &&
      bytes.subarray(0, 4).toString('ascii') === 'RIFF' &&
      bytes.subarray(8, 12).toString('ascii') === 'WEBP';
    if (!isPng && !isJpeg && !isWebp) {
      return { output: { error: 'Avatar file must be a valid PNG, JPEG, or WebP image' }, isError: true };
    }
    const mimeType = isPng ? 'image/png' : isJpeg ? 'image/jpeg' : 'image/webp';
    const res = hooks.updateAvatarFn({ userId, agentId, imageBytes: bytes, mimeType });
    return { output: res, isError: !res.ok };
  }

  if (toolName === 'UpdateSkill') {
    const skillId = typeof args.id === 'string' && args.id.trim() ? args.id.trim() : '';
    const name = String(args.name ?? '').trim();
    const description = typeof args.description === 'string' ? args.description.trim() : '';
    const content = String(args.content ?? args.body ?? '');
    if (!name) return { output: { error: 'name is required' }, isError: true };
    if ((skillId && isBuiltinRokBotAppUiSkillRef(skillId)) || isBuiltinRokBotAppUiSkillRef(name)) {
      return { output: { error: `Built-in read-only skill cannot be modified: ${ROKBOT_APP_UI_SKILL_ID}` }, isError: true };
    }
    const now = Date.now();
    const existing = skillId
      ? (runner.db.db
          .prepare('SELECT id, name, description, content FROM skills WHERE id = ? AND agent_id = ?')
          .get(skillId, agentId) as { id: string; name: string; description: string; content: string } | undefined)
      : undefined;
    let savedId: string;
    if (existing) {
      savedId = existing.id;
      runner.db.db
        .prepare('UPDATE skills SET name = ?, description = ?, content = ?, updated_at_ms = ? WHERE id = ? AND agent_id = ?')
        .run(name, description || existing.description, content || existing.content, now, savedId, agentId);
    } else {
      savedId = skillId || `skill-${uuid().slice(0, 12)}`;
      runner.db.db
        .prepare(
          'INSERT INTO skills (id, agent_id, name, description, content, published_by_user_id, published, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)',
        )
        .run(savedId, agentId, name, description, content, userId, now, now);
    }
    const ownerId = runner.db.getAgentRecord(agentId)?.ownerUserId ?? userId;
    hooks.onSkillsChanged?.(agentId, ownerId);
    return { output: { ok: true, updated: Boolean(existing), skill: { id: savedId, name, description } } };
  }

  if (toolName === 'DeleteSkill') {
    const skillId = String(args.id ?? args.skillId ?? '').trim();
    if (!skillId) return { output: { error: 'id is required' }, isError: true };
    if (isBuiltinRokBotAppUiSkillRef(skillId)) {
      return { output: { error: `Built-in read-only skill cannot be deleted: ${ROKBOT_APP_UI_SKILL_ID}` }, isError: true };
    }
    const info = runner.db.db
      .prepare('DELETE FROM skills WHERE id = ? AND agent_id = ?')
      .run(skillId, agentId);
    if (info.changes === 0) {
      return { output: { error: `Skill not found on this bot: ${skillId}` }, isError: true };
    }
    const ownerId = runner.db.getAgentRecord(agentId)?.ownerUserId ?? userId;
    hooks.onSkillsChanged?.(agentId, ownerId);
    return { output: { ok: true, deleted: true, id: skillId } };
  }

  if (toolName === 'CreateGroupChat') {
    const name = String(args.name ?? '').trim();
    const memberAgentIds = Array.isArray(args.memberAgentIds)
      ? [...new Set(args.memberAgentIds.map((m) => String(m ?? '').trim()).filter(Boolean))]
      : [];
    if (!name) return { output: { error: 'name is required' }, isError: true };
    if (memberAgentIds.length === 0 || memberAgentIds.length > 6) {
      return { output: { error: 'memberAgentIds must contain 1 to 6 bot IDs' }, isError: true };
    }
    if (!hooks.createGroupFn) {
      return { output: { error: 'Group creation is not available on this host' }, isError: true };
    }
    const res = hooks.createGroupFn({
      userId,
      name: name.slice(0, 120),
      ...(typeof args.description === 'string' ? { description: args.description.trim() } : {}),
      memberAgentIds,
    });
    return { output: res, isError: !res.ok };
  }

  if (toolName === 'ListGroupBots') {
    const groups = runner.db.listOwnedAgentRecords(userId).filter((a) => a.isGroup);
    return {
      output: {
        groups: groups.map((g) => {
          const memberIds = runner.db.getGroupMemberIds(g.id);
          const members = memberIds.map((id) => ({
            id,
            name: runner.db.getAgentRecord(id)?.name ?? id,
          }));
          return { id: g.id, name: g.name, description: g.description, memberIds, members };
        }),
      },
    };
  }

  if (toolName === 'ReadGroupChat') {
    const groupId = String(args.groupId ?? '').trim();
    if (!groupId) return { output: { error: 'groupId is required' }, isError: true };
    const groupRec = runner.db.canUserAccessAgent(userId, 'member', groupId);
    if (!groupRec || !groupRec.isGroup) {
      return { output: { error: `Group not found or inaccessible: ${groupId}` }, isError: true };
    }
    const limit = typeof args.limit === 'number' ? Math.max(1, Math.min(50, Math.floor(args.limit))) : 20;
    const messages = runner.db
      .getActiveChatMessagesTail(groupId, limit)
      .map((e) => {
        const rec = e as {
          id?: string;
          role?: string;
          content?: string;
          author?: { id?: string; name?: string };
          message?: { content?: string; text?: string; attachments?: SendMessageRelayAttachment[] };
          timestampMs?: number;
        };
        const content =
          e.kind === 'message'
            ? String(rec.content ?? '')
            : extractSendMessageRelayText(rec);
        const sender =
          rec.author?.name ??
          (e.kind === 'message' && rec.role === 'user' ? 'User' : groupRec.name);
        return { id: rec.id, sender, content: content.slice(0, 2000), timestampMs: rec.timestampMs ?? 0 };
      });
    return { output: { groupId, name: groupRec.name, messages } };
  }

  if (toolName === 'PostToGroupChat') {
    const groupId = String(args.groupId ?? '').trim();
    const message = String(args.message ?? '').trim();
    if (!groupId || !message) {
      return { output: { error: 'groupId and message are required' }, isError: true };
    }
    if (!hooks.postToGroupFn) {
      return { output: { error: 'Posting to group chats is not available on this host' }, isError: true };
    }
    const res = hooks.postToGroupFn({
      fromAgentId: agentId,
      userId,
      groupId,
      message,
      ...(typeof args.replyTo === 'string' && args.replyTo.trim() ? { replyTo: args.replyTo.trim() } : {}),
      triggerReplies: args.triggerReplies === true,
      conversationAgentId: convId,
    });
    return { output: res, isError: !res.ok };
  }

  if (toolName === 'ManageGroupMembers') {
    const groupId = String(args.groupId ?? '').trim();
    const action = String(args.action ?? '').trim() as 'add' | 'remove' | 'set';
    const memberAgentIds = Array.isArray(args.memberAgentIds)
      ? [...new Set(args.memberAgentIds.map((m) => String(m ?? '').trim()).filter(Boolean))]
      : [];
    if (!groupId || !['add', 'remove', 'set'].includes(action)) {
      return { output: { error: 'groupId and valid action (add|remove|set) are required' }, isError: true };
    }
    if (!hooks.manageGroupMembersFn) {
      return { output: { error: 'Group management is not available on this host' }, isError: true };
    }
    const res = hooks.manageGroupMembersFn({ userId, groupId, action, memberAgentIds });
    return { output: res, isError: !res.ok };
  }

  if (toolName === 'ListNotes') {
    const docs = runner.db.listLibraryDocs(convId);
    return {
      output: {
        notes: docs.map((d) => ({
          id: d.id,
          title: d.title,
          format: d.format,
          updatedAtMs: d.updatedAtMs,
          preview: d.content.slice(0, 200),
        })),
      },
    };
  }

  if (toolName === 'ReadNote') {
    const docId = typeof args.docId === 'string' && args.docId.trim() ? args.docId.trim() : '';
    const title = typeof args.title === 'string' && args.title.trim() ? args.title.trim() : '';
    const docs = runner.db.listLibraryDocs(convId);
    const found = docId
      ? docs.find((d) => d.id === docId)
      : title
        ? docs.find((d) => d.title.toLowerCase() === title.toLowerCase())
        : undefined;
    if (!found) return { output: { error: 'note not found' }, isError: true };
    return { output: { ok: true, note: found } };
  }

  if (toolName === 'WriteNote') {
    const title = String(args.title ?? 'Note').trim() || 'Note';
    const content = String(args.content ?? '');
    const docId = typeof args.docId === 'string' && args.docId.trim() ? args.docId.trim() : undefined;
    const format = typeof args.format === 'string' ? args.format : 'markdown';
    const existing = docId ? runner.db.getLibraryDoc(docId) : null;
    const saved =
      existing && existing.agentId === convId
        ? runner.db.updateLibraryDoc(existing.id, { title, content, format })!
        : runner.db.createLibraryDoc({ agentId: convId, userId, title, content, format });
    return { output: { ok: true, note: saved } };
  }

  if (toolName === 'SearchNotes') {
    const query = String(args.query ?? '').trim().toLowerCase();
    if (!query) return { output: { matches: [] } };
    const limit = typeof args.limit === 'number' ? Math.max(1, Math.min(50, Math.floor(args.limit))) : 15;
    const matches = runner.db
      .listLibraryDocs(convId)
      .filter((d) => d.title.toLowerCase().includes(query) || d.content.toLowerCase().includes(query))
      .slice(0, limit)
      .map((d) => {
        const idx = d.content.toLowerCase().indexOf(query);
        const snippet =
          idx >= 0 ? d.content.slice(Math.max(0, idx - 60), idx + query.length + 140) : d.content.slice(0, 200);
        return { id: d.id, title: d.title, format: d.format, snippet, updatedAtMs: d.updatedAtMs };
      });
    return { output: { query, matches } };
  }

  if (toolName === 'DeleteNote') {
    const docId = String(args.docId ?? '').trim();
    if (!docId) return { output: { error: 'docId is required' }, isError: true };
    const existing = runner.db.getLibraryDoc(docId);
    if (!existing || existing.agentId !== convId) {
      return { output: { error: 'note not found' }, isError: true };
    }
    const deleted = runner.db.deleteLibraryDoc(docId);
    return { output: { ok: deleted, deleted, id: docId } };
  }

  if (
    (toolName === 'DeleteRoutine' ||
      toolName === 'SetRoutineEnabled' ||
      toolName === 'CreateRoutine' ||
      toolName === 'UpdateRoutine') &&
    (opts?.role === 'automation' || opts?.automationRun) &&
    isToolDeniedByRolePolicy(toolName, opts?.role, opts?.automationRun, args)
  ) {
    return {
      output: { error: 'Tool not available in automation runs', blockedByRolePolicy: true },
      isError: true,
    };
  }

  if (toolName === 'DeleteRoutine') {
    const id = String(args.id ?? '').trim();
    if (!id) return { output: { error: 'id is required' }, isError: true };
    if (!hooks.scheduler) {
      return { output: { error: 'Scheduler not configured' }, isError: true };
    }
    if (findAutomation(runner.db, agentId, id)?.trigger_type === 'plugin') {
      return { output: { ok: false, error: 'Routine not found' }, isError: true };
    }
    const deleted = hooks.scheduler.deleteAutomation(agentId, id);
    if (!deleted) {
      return { output: { ok: false, error: 'Routine not found' }, isError: true };
    }
    return { output: { ok: true, deleted: true, id } };
  }

  if (toolName === 'SetRoutineEnabled') {
    const id = String(args.id ?? '').trim();
    if (!id) return { output: { error: 'id is required' }, isError: true };
    if (!hooks.scheduler) {
      return { output: { error: 'Scheduler not configured' }, isError: true };
    }
    if (findAutomation(runner.db, agentId, id)?.trigger_type === 'plugin') {
      return { output: { ok: false, error: 'Routine not found' }, isError: true };
    }
    let updated: ReturnType<NonNullable<typeof hooks.scheduler>['updateAutomation']> = null;
    try {
      updated = hooks.scheduler.updateAutomation(agentId, id, { enabled: Boolean(args.enabled) });
    } catch (err) {
      if (err instanceof HttpError && err.status === 404) {
        return { output: { ok: false, error: 'Routine not found' }, isError: true };
      }
      throw err;
    }
    if (!updated) {
      return { output: { ok: false, error: 'Routine not found' }, isError: true };
    }
    return { output: { ok: true, routine: updated } };
  }

  if (toolName === 'InspectRoutineSchedule') {
    const targetId = typeof args.id === 'string' && args.id.trim() ? args.id.trim() : '';
    const list = hooks.scheduler
      ? hooks.scheduler.listForAgent(agentId)
      : (runner.db.db
          .prepare("SELECT * FROM automations WHERE agent_id = ? AND (trigger_type IS NULL OR trigger_type <> 'plugin')")
          .all(agentId) as Array<Record<string, unknown>>);
    const filtered = targetId
      ? list.filter((r) => String((r as { id?: unknown }).id ?? '') === targetId)
      : list;
    return {
      output: {
        routines: filtered.map((r) => {
          const rec = r as Record<string, unknown>;
          const nextRunAtMs =
            typeof rec.nextRunAtMs === 'number'
              ? rec.nextRunAtMs
              : typeof rec.next_run_at_ms === 'number'
                ? rec.next_run_at_ms
                : null;
          return {
            id: rec.id,
            name: rec.name,
            enabled: Boolean(rec.enabled),
            triggerType: rec.triggerType ?? rec.trigger_type,
            cron: rec.cron,
            nextRunAtMs,
            nextRunIso: nextRunAtMs ? new Date(nextRunAtMs).toISOString() : null,
            lastRunAtMs: rec.lastRunAtMs ?? rec.last_run_at_ms ?? null,
            lastStatus: rec.lastStatus ?? rec.last_status ?? null,
          };
        }),
      },
    };
  }

  if (toolName === 'HostSystemInfo') {
    const settings = runner.db.getHostSettings(userId);
    const resolvedBox = runner.boxManager.resolveBoxForAgent(convId, userId);
    return {
      output: {
        platform: process.platform,
        arch: process.arch,
        nodeVersion: process.version,
        hostname: os.hostname(),
        uptimeSec: Math.floor(process.uptime()),
        boxMode: resolvedBox.mode,
        timezone: settings.userTimeZone || 'Asia/Shanghai',
        activeModel: hooks.getModelSummaryLabel?.(agentId) ?? 'default',
      },
    };
  }

  if (toolName === 'ListRoutines' || toolName === 'list_routines') {
    if (hooks.scheduler) {
      return { output: { routines: hooks.scheduler.listForAgent(agentId) } };
    }
    const rows = runner.db.db
      .prepare("SELECT * FROM automations WHERE agent_id = ? AND (trigger_type IS NULL OR trigger_type <> 'plugin')")
      .all(agentId);
    return { output: { routines: rows } };
  }

  if (toolName === 'CreateRoutine') {
    const name = String(args.name ?? '').trim() || 'Routine';
    const triggerType = args.triggerType === 'webhook' ? 'webhook' : 'cron';
    const cron = triggerType === 'webhook' ? '' : String(args.cron ?? '').trim();
    const prompt = String(args.prompt ?? '').trim();
    const explicitTimeZone =
      typeof args.timeZone === 'string' && args.timeZone.trim() ? args.timeZone.trim() : undefined;
    const defaultTimeZone =
      runner.db.getHostSettings(userId).userTimeZone?.trim() ||
      Intl.DateTimeFormat().resolvedOptions().timeZone ||
      undefined;
    const timeZone = triggerType === 'cron' ? (explicitTimeZone ?? defaultTimeZone) : explicitTimeZone;
    if (args.extraAllowedTools !== undefined) {
      return {
        output: { error: 'extraAllowedTools must be explicitly configured by an admin via UI/API, not by a Bot' },
        isError: true,
      };
    }
    let unattendedPolicy: 'ask' | 'allow-read-only' | 'skip' | undefined;
    if (args.unattendedPolicy !== undefined) {
      if (args.unattendedPolicy === 'allow-all') {
        return {
          output: { error: 'unattendedPolicy="allow-all" must be explicitly configured by an admin via UI/API, not by a Bot' },
          isError: true,
        };
      }
      if (args.unattendedPolicy !== 'ask' && args.unattendedPolicy !== 'allow-read-only' && args.unattendedPolicy !== 'skip') {
        return { output: { error: 'unattendedPolicy must be ask, allow-read-only, or skip' }, isError: true };
      }
      unattendedPolicy = args.unattendedPolicy;
    }
    if (triggerType === 'cron' && (!cron || !isValidCron(cron))) {
      return { output: { error: 'invalid cron expression' }, isError: true };
    }
    if (!prompt) {
      return { output: { error: 'prompt is required' }, isError: true };
    }
    if (hooks.scheduler) {
      const created = hooks.scheduler.createAutomation(agentId, {
        name,
        triggerType,
        cron,
        timeZone,
        unattendedPolicy,
        prompt,
        enabled: args.enabled !== false,
      });
      return { output: { ok: true, routine: created } };
    }
    return { output: { error: 'Scheduler not configured' }, isError: true };
  }

  if (toolName === 'UpdateRoutine') {
    const id = String(args.id ?? '').trim();
    if (!id) return { output: { error: 'id is required' }, isError: true };
    if (!hooks.scheduler) {
      return { output: { error: 'Scheduler not configured' }, isError: true };
    }
    const triggerType =
      args.triggerType === 'webhook' || args.triggerType === 'cron' ? args.triggerType : undefined;
    const cron = typeof args.cron === 'string' ? args.cron : undefined;
    const timeZone =
      typeof args.timeZone === 'string' && args.timeZone.trim() ? args.timeZone.trim() : undefined;
    if (args.extraAllowedTools !== undefined) {
      return {
        output: { error: 'extraAllowedTools must be explicitly configured by an admin via UI/API, not by a Bot' },
        isError: true,
      };
    }
    let unattendedPolicy: 'ask' | 'allow-read-only' | 'skip' | undefined;
    if (args.unattendedPolicy !== undefined) {
      if (args.unattendedPolicy === 'allow-all') {
        return {
          output: { error: 'unattendedPolicy="allow-all" must be explicitly configured by an admin via UI/API, not by a Bot' },
          isError: true,
        };
      }
      if (args.unattendedPolicy !== 'ask' && args.unattendedPolicy !== 'allow-read-only' && args.unattendedPolicy !== 'skip') {
        return { output: { error: 'unattendedPolicy must be ask, allow-read-only, or skip' }, isError: true };
      }
      unattendedPolicy = args.unattendedPolicy;
    }
    if (triggerType !== 'webhook' && cron && !isValidCron(cron)) {
      return { output: { error: 'invalid cron expression' }, isError: true };
    }
    if (findAutomation(runner.db, agentId, id)?.trigger_type === 'plugin') {
      return { output: { ok: false, error: 'Routine not found' }, isError: true };
    }
    let updated: ReturnType<NonNullable<typeof hooks.scheduler>['updateAutomation']> = null;
    try {
      updated = hooks.scheduler.updateAutomation(agentId, id, {
        name: typeof args.name === 'string' ? args.name : undefined,
        triggerType,
        cron,
        timeZone,
        unattendedPolicy,
        prompt: typeof args.prompt === 'string' ? args.prompt : undefined,
        enabled: typeof args.enabled === 'boolean' ? args.enabled : undefined,
      });
    } catch (err) {
      if (err instanceof HttpError && err.status === 404) {
        return { output: { ok: false, error: 'Routine not found' }, isError: true };
      }
      throw err;
    }
    if (!updated) {
      return { output: { ok: false, error: 'Routine not found' }, isError: true };
    }
    return { output: { ok: true, routine: updated } };
  }

  return null;
}
