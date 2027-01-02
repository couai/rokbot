import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { HostLocalBoxClient, isSubPathOrSame } from '../../box/host-local-box.js';
import { compileCanvasTsx } from '../../server/canvas-compiler.js';
import { createDocExtractAbortError, extractDocumentTextAsync, isBoxVisionImageExtension, isRichDocumentExtension } from '../../util/doc-extract.js';
import { uuid } from '../../util/ids.js';
import { makeDemoPng } from '../../util/png.js';
import { buildRokBotAppUiDirective, formatLocalTimestamp, isBuiltinRokBotAppUiSkillRef, ROKBOT_APP_UI_SKILL_ID, type PromptLocale, type PromptRole } from '../prompt-assembler.js';
import { computeBoxAttachmentPath } from '../attachment-paths.js';
import {
  MAX_HTML_CARD_BYTES,
  canonicalizeRenderCardType,
  captureHtmlCardSnapshotWithOasis,
  detectInteractiveHtml,
} from '../card-renderer.js';
import type { OasisClientConfig } from '../oasis-browser.js';
import type { ToolExecutionResult, ToolExecOpts, ToolRunnerAccess } from './types.js';

export async function execContentSubagentsTool(
  runner: ToolRunnerAccess,
  agentId: string,
  userId: string,
  convId: string,
  toolName: string,
  args: Record<string, unknown>,
  opts?: ToolExecOpts,
): Promise<ToolExecutionResult | null> {
  const hooks = runner.getHooks();
  if (toolName === 'message_agent') {
    if (!runner.agentMessageFn) {
      return { output: { error: 'Inter-agent messaging is not configured' }, isError: true };
    }
    const rawMessage = typeof args.message === 'string' ? args.message.trim() : '';
    const rawContent = typeof args.content === 'string' ? args.content.trim() : '';
    const rawText = typeof args.text === 'string' ? args.text.trim() : '';
    const message = rawMessage || rawContent || rawText;
    const fallbackContent = rawMessage && rawContent && rawMessage !== rawContent ? rawContent : undefined;
    if (!message) {
      return { output: { error: 'message is required' }, isError: true };
    }
    const toAgentId =
      typeof args.toAgentId === 'string' && args.toAgentId.trim()
        ? args.toAgentId.trim()
        : typeof args.targetAgentId === 'string' && args.targetAgentId.trim()
          ? args.targetAgentId.trim()
          : typeof args.agentId === 'string' && args.agentId.trim()
            ? args.agentId.trim()
            : undefined;
    const toAgentName =
      typeof args.toAgentName === 'string' && args.toAgentName.trim()
        ? args.toAgentName.trim()
        : typeof args.name === 'string' && args.name.trim()
          ? args.name.trim()
          : undefined;
    const dispatchTurn = args.dispatchTurn !== false;
    const internal = args.internal === true || args.silent === true;
    const awaitResult = typeof args.awaitResult === 'boolean' ? args.awaitResult : internal;
    const rawTimeoutMs = typeof args.timeoutMs === 'number' ? args.timeoutMs : undefined;
    const outerBudgetMs =
      typeof opts?.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 100
        ? Math.max(50, Math.floor(opts.timeoutMs) - 50)
        : undefined;
    const timeoutMs =
      outerBudgetMs !== undefined
        ? Math.min(rawTimeoutMs ?? 60_000, outerBudgetMs)
        : rawTimeoutMs;
    const purpose =
      typeof args.purpose === 'string' && args.purpose.trim()
        ? args.purpose.trim()
        : undefined;
    const dispatchParams = {
      fromAgentId: agentId,
      userId,
      toAgentId,
      toAgentName,
      message,
      ...(fallbackContent ? { fallbackContent } : {}),
      dispatchTurn,
      conversationAgentId: convId,
      ...(internal ? { internal: true } : {}),
      ...(typeof args.awaitResult === 'boolean' || internal ? { awaitResult } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      ...(purpose ? { purpose } : {}),
      ...(opts?.activeModel ? { callerModel: opts.activeModel } : {}),
      ...(opts?.signal ? { signal: opts.signal } : {}),
    };
    const res =
      (internal || awaitResult) && hooks.dispatchAgentMessageAsyncFn
        ? await hooks.dispatchAgentMessageAsyncFn(dispatchParams)
        : runner.agentMessageFn(dispatchParams);
    return { output: res, isError: !res.ok };
  }

  if (toolName === 'render_card') {
    const rawCardType = String(args.cardType ?? 'mcp-app').trim() || 'mcp-app';
    const cardType = canonicalizeRenderCardType(rawCardType);
    const data =
      args.data && typeof args.data === 'object' && !Array.isArray(args.data)
        ? (args.data as Record<string, unknown>)
        : {};
    const nextData: Record<string, unknown> = { ...data };
    const title = typeof args.title === 'string' && args.title.trim() ? args.title.trim() : undefined;
    const subtitle = typeof args.subtitle === 'string' && args.subtitle.trim() ? args.subtitle.trim() : undefined;
    const summary = typeof args.summary === 'string' && args.summary.trim() ? args.summary.trim() : undefined;

    if (
      (cardType === 'html-card' || cardType === 'mcp-app') &&
      typeof nextData.html === 'string' &&
      nextData.html.trim().length > 0
    ) {
      const htmlBytes = Buffer.byteLength(nextData.html, 'utf8');
      if (htmlBytes > MAX_HTML_CARD_BYTES) {
        return {
          output: {
            ok: false,
            error: `HTML card payload exceeds maximum size (${htmlBytes} bytes > ${MAX_HTML_CARD_BYTES} bytes)`,
          },
          isError: true,
        };
      }
      const interactive =
        typeof nextData.interactive === 'boolean'
          ? nextData.interactive
          : nextData.mode === 'static'
            ? false
            : nextData.mode === 'interactive'
              ? true
              : detectInteractiveHtml(nextData.html);
      nextData.interactive = interactive;
      nextData.mode = interactive ? 'interactive' : 'static';

      if (
        nextData.skipSnapshot !== true &&
        !nextData.previewImagePath &&
        !nextData.previewImageUrl
      ) {
        const oasisCfg: OasisClientConfig = {
          ...(hooks.fetchImpl ? { fetchImpl: hooks.fetchImpl as unknown as typeof fetch } : {}),
          ...(opts?.signal ? { signal: opts.signal } : {}),
        };
        const snap = await captureHtmlCardSnapshotWithOasis({
          runner,
          convId,
          userId,
          html: nextData.html,
          title: typeof nextData.title === 'string' ? nextData.title : title,
          width: typeof nextData.width === 'number' ? nextData.width : undefined,
          height: typeof nextData.height === 'number' ? nextData.height : undefined,
          theme: nextData.theme === 'dark' ? 'dark' : 'light',
          oasisCfg,
        });
        if (snap) {
          nextData.previewImagePath = snap.previewImagePath;
          nextData.previewWidth = snap.previewWidth;
          nextData.previewHeight = snap.previewHeight;
          nextData.snapshotEngine = snap.snapshotEngine;
        }
      }
    }

    return {
      output: {
        ok: true,
        rendered: true,
        cardType,
        ...(typeof nextData.mode === 'string' ? { mode: nextData.mode } : {}),
        ...(typeof nextData.previewImagePath === 'string'
          ? { hasSnapshot: true, snapshotEngine: nextData.snapshotEngine ?? 'oasis' }
          : {}),
      },
      renderedCard: {
        cardType,
        ...(title ? { title } : {}),
        ...(subtitle ? { subtitle } : {}),
        ...(summary ? { summary } : {}),
        data: nextData,
      },
    };
  }

  if (toolName === 'ProposeSkillUpdate') {
    const skillName = String(args.skillName ?? '').trim();
    const proposedContent = String(args.content ?? args.proposedContent ?? '');
    if (!skillName) {
      return { output: { error: 'skillName is required' }, isError: true };
    }
    const callerUser = runner.db.getUserById(userId);
    const isAdmin = callerUser?.role === 'admin';
    const explicitSkillId = typeof args.skillId === 'string' && args.skillId.trim() ? args.skillId.trim() : null;
    if ((explicitSkillId && isBuiltinRokBotAppUiSkillRef(explicitSkillId)) || isBuiltinRokBotAppUiSkillRef(skillName)) {
      return { output: { error: `Built-in read-only skill cannot be modified: ${ROKBOT_APP_UI_SKILL_ID}` }, isError: true };
    }
    const existing = explicitSkillId
      ? (runner.db.db
          .prepare(
            `SELECT id, agent_id, name, description, content, published
             FROM skills
             WHERE id = ? AND (agent_id = ? OR (agent_id IS NULL AND (published = 1 OR ? = 1)))`,
          )
          .get(explicitSkillId, agentId, isAdmin ? 1 : 0) as Record<string, unknown> | undefined)
      : (runner.db.db
          .prepare(
            `SELECT id, agent_id, name, description, content, published
             FROM skills
             WHERE name = ? AND (agent_id = ? OR (agent_id IS NULL AND (published = 1 OR ? = 1)))
             ORDER BY CASE WHEN agent_id = ? THEN 0 ELSE 1 END, published DESC, updated_at_ms DESC
             LIMIT 1`,
          )
          .get(skillName, agentId, isAdmin ? 1 : 0, agentId) as Record<string, unknown> | undefined);
    const reviewId = `srev-${uuid().slice(0, 12)}`;
    const now = Date.now();
    runner.db.db
      .prepare(
        `INSERT INTO skill_reviews (id, skill_id, agent_id, skill_name, description, proposed_content, previous_content, reason, author_type, turn_id, status, created_at_ms, resolved_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'agent', NULL, 'pending', ?, NULL)`,
      )
      .run(
        reviewId,
        existing ? String(existing.id) : null,
        agentId,
        skillName,
        typeof args.description === 'string' ? args.description : existing ? String(existing.description ?? '') : '',
        proposedContent,
        existing ? String(existing.content ?? '') : '',
        typeof args.reason === 'string' ? args.reason : '',
        now,
      );
    hooks.onSkillReview?.(agentId, reviewId);
    const isGlobal = Boolean(existing && existing.agent_id == null);
    return {
      output: {
        ok: true,
        queued: true,
        reviewId,
        skillId: existing ? String(existing.id) : null,
        skillName,
        scope: isGlobal ? 'global' : 'agent',
        requiresAdminApproval: isGlobal,
        status: 'pending',
      },
    };
  }

  if (toolName === 'library_list') {
    const rows = runner.db.db
      .prepare('SELECT name, size_bytes, content_type, updated_at_ms FROM library_files WHERE agent_id = ? ORDER BY name ASC')
      .all(agentId);
    return { output: { files: rows } };
  }

  if (toolName === 'ListAttachments' || toolName === 'list_attachments') {
    const limit = typeof args.limit === 'number' && Number.isFinite(args.limit)
      ? Math.max(1, Math.min(50, Math.round(args.limit)))
      : 20;
    const kindFilter = typeof args.kind === 'string' && args.kind.trim() ? args.kind.trim().toLowerCase() : 'all';
    const fetchLimit = Math.max(limit, 200);
    const rows = runner.db.db
      .prepare(
        'SELECT id, file_name, file_path, mime_type, size_bytes, sha256, created_at_ms FROM attachments WHERE agent_id = ? ORDER BY created_at_ms DESC LIMIT ?',
      )
      .all(convId, fetchLimit) as Array<{
      id: string;
      file_name: string;
      file_path: string;
      mime_type: string;
      size_bytes: number;
      sha256: string | null;
      created_at_ms: number;
    }>;
    const classifyKind = (fileName: string, mimeType: string): 'audio' | 'image' | 'video' | 'document' => {
      const m = mimeType.toLowerCase();
      const ext = path.extname(fileName).toLowerCase();
      if (m.startsWith('audio/') || ['.mp3', '.wav', '.m4a', '.ogg', '.opus', '.webm', '.weba', '.aac', '.flac', '.3gp', '.amr'].includes(ext)) {
        return 'audio';
      }
      if (m.startsWith('image/') || ['.png', '.jpg', '.jpeg', '.webp', '.gif', '.heic', '.avif'].includes(ext)) {
        return 'image';
      }
      if (m.startsWith('video/') || ['.mp4', '.mov', '.mkv', '.avi'].includes(ext)) {
        return 'video';
      }
      return 'document';
    };
    const convRecord = runner.db.getAgentRecord(convId);
    const ownerUserId = convRecord?.ownerUserId;
    const boxAgentId = convId !== agentId && Boolean(convRecord?.isGroup) ? agentId : convId;
    const sharedWorkspace = boxAgentId === convId && !opts?.isolatedWorktree;
    let boxClient: ReturnType<typeof runner.boxManager.getClientForAgent> = null;
    if (sharedWorkspace) {
      try {
        if (!runner.boxManager.isBoxDisabledForAgent(boxAgentId)) {
          boxClient = runner.boxManager.getClientForAgent(boxAgentId, userId);
        }
      } catch {
        boxClient = null;
      }
    }
    const localBoxClient = boxClient instanceof HostLocalBoxClient ? boxClient : null;
    const usedBoxPaths = new Set<string>();
    const MAX_HASH_BYTES = 1024 * 1024;
    const MAX_HASH_ATTEMPTS = 6;
    let hashAttempts = 0;
    const allFiltered = rows
      .map((r) => ({
        row: r,
        kind: classifyKind(r.file_name, r.mime_type),
      }))
      .filter((it) => kindFilter === 'all' || it.kind === kindFilter);
    const chronoExpectedByRowId = new Map<string, Map<string, string>>();
    if (localBoxClient) {
      const chronoUsed = new Set<string>();
      for (let i = allFiltered.length - 1; i >= 0; i--) {
        const r = allFiltered[i]!.row;
        const storageBase = path.basename(r.file_path);
        const primaryName = r.file_name || storageBase;
        const expectedByVariant = new Map<string, string>();
        expectedByVariant.set(
          primaryName,
          computeBoxAttachmentPath({
            ownerUserId,
            conversationAgentId: convId,
            fileName: primaryName,
            hostAbsPath: r.file_path,
            usedBoxPaths: chronoUsed,
          }),
        );
        chronoExpectedByRowId.set(r.id, expectedByVariant);
      }
    }
    const filtered = allFiltered.slice(0, limit);
    const rawAgentsDir = path.resolve(runner.db.agentsDir);
    const agentsRootReal = await fs.promises.realpath(rawAgentsDir).catch(() => rawAgentsDir);
    const confinedPathByRow = new Map<string, string>();
    const items = [];
    for (const { row: r, kind: itemKind } of filtered) {
      if (opts?.signal?.aborted) break;
      const candidatePath = path.resolve(r.file_path);
      let confinedPath: string | null = null;
      if (
        (candidatePath !== rawAgentsDir && isSubPathOrSame(candidatePath, rawAgentsDir)) ||
        (candidatePath !== agentsRootReal && isSubPathOrSame(candidatePath, agentsRootReal))
      ) {
        try {
          const realFile = await fs.promises.realpath(candidatePath);
          if (realFile !== agentsRootReal && isSubPathOrSame(realFile, agentsRootReal)) {
            confinedPath = realFile;
          }
        } catch {
          confinedPath = null;
        }
      }
      let srcStat: fs.Stats | null = null;
      if (confinedPath) {
        try {
          srcStat = await fs.promises.stat(confinedPath);
        } catch {
          srcStat = null;
        }
      }
      const srcExists = Boolean(srcStat?.isFile());
      if (srcExists && confinedPath) {
        confinedPathByRow.set(r.id, confinedPath);
      }
      let cachedSrcHash: string | undefined;
      const getLiveSrcHash = async (): Promise<string | undefined> => {
        if (cachedSrcHash !== undefined) return cachedSrcHash;
        if (!confinedPath || !srcStat || srcStat.size > MAX_HASH_BYTES) return undefined;
        cachedSrcHash = createHash('sha256').update(await fs.promises.readFile(confinedPath)).digest('hex');
        return cachedSrcHash;
      };
      let knownBoxPath: string | undefined;
      if (sharedWorkspace && localBoxClient && srcExists) {
        try {
          knownBoxPath = hooks.getSyncedBoxAttachmentPath?.(convId, r.file_path);
        } catch {
          knownBoxPath = undefined;
        }
      }
      let workspacePath: string | undefined;
      let workspaceSynced = false;
      const checkedDiskPaths = new Set<string>();
      if (localBoxClient && srcStat && srcStat.size <= MAX_HASH_BYTES && hashAttempts < MAX_HASH_ATTEMPTS) {
        const verifyCandidate = async (cand: string): Promise<boolean> => {
          if (hashAttempts >= MAX_HASH_ATTEMPTS || opts?.signal?.aborted) return false;
          try {
            const diskPath = await localBoxClient.resolvePathAsync(cand);
            if (checkedDiskPaths.has(diskPath)) return false;
            const st = await fs.promises.stat(diskPath);
            if (!st.isFile() || st.size !== srcStat.size) return false;
            checkedDiskPaths.add(diskPath);
            hashAttempts++;
            const [srcHash, diskHash] = await Promise.all([
              getLiveSrcHash(),
              fs.promises.readFile(diskPath).then((buf) => createHash('sha256').update(buf).digest('hex')),
            ]);
            return Boolean(srcHash && srcHash === diskHash);
          } catch {
            return false;
          }
        };
        if (knownBoxPath && await verifyCandidate(knownBoxPath)) {
          workspacePath = knownBoxPath;
          workspaceSynced = true;
          usedBoxPaths.add(knownBoxPath);
        }
        if (!workspaceSynced && hashAttempts < MAX_HASH_ATTEMPTS) {
          const storageBase = path.basename(r.file_path);
          const nameVariants = r.file_name && r.file_name !== storageBase ? [r.file_name, storageBase] : [r.file_name || storageBase];
          const candidates: string[] = [];
          const seenCand = new Set<string>();
          const pushCandidate = (cand: string) => {
            if (!usedBoxPaths.has(cand) && !seenCand.has(cand)) {
              seenCand.add(cand);
              candidates.push(cand);
            }
          };
          const chronoMap = chronoExpectedByRowId.get(r.id);
          for (const variant of nameVariants) {
            const chronoCand = chronoMap?.get(variant);
            if (chronoCand) pushCandidate(chronoCand);
            const primary = computeBoxAttachmentPath({
              ownerUserId,
              conversationAgentId: convId,
              fileName: variant,
              hostAbsPath: r.file_path,
              usedBoxPaths: new Set(usedBoxPaths),
            });
            pushCandidate(primary);
            const rawBase = path.basename(variant);
            const sanitized = rawBase.replace(/[^A-Za-z0-9._-]/g, '_') || 'attachment.bin';
            if (sanitized === rawBase) {
              pushCandidate(
                computeBoxAttachmentPath({
                  ownerUserId,
                  conversationAgentId: convId,
                  fileName: variant,
                  hostAbsPath: r.file_path,
                  usedBoxPaths: new Set([...usedBoxPaths, primary]),
                }),
              );
            }
          }
          for (const cand of candidates) {
            if (await verifyCandidate(cand)) {
              workspacePath = cand;
              workspaceSynced = true;
              usedBoxPaths.add(cand);
              break;
            }
          }
        }
      }
      items.push({
        id: r.id,
        fileName: r.file_name,
        path: r.file_path,
        ...(workspaceSynced && workspacePath ? { workspacePath, workspaceSynced: true } : { workspaceSynced: false }),
        mimeType: r.mime_type,
        kind: itemKind,
        sizeBytes: r.size_bytes,
        createdAtMs: r.created_at_ms,
        exists: srcExists,
      });
    }
    const hasSynced = items.some((it) => it.workspaceSynced);
    let usageHint: string | undefined;
    if (hasSynced) {
      try {
        const offered = new Set(
          runner
            .getToolsForAgent(agentId, {
              conversationAgentId: convId,
              userId,
              modelSupportsVision: opts?.modelSupportsVision,
              proactiveTurn: opts?.proactiveTurn,
            })
            .filter((t) => !t.source || t.source === 'builtin')
            .map((t) => t.name),
        );
        const syncedItems = items.filter((it) => it.workspaceSynced);
        const hasPdfMagicAt = async (id: string): Promise<boolean> => {
          const confined = confinedPathByRow.get(id);
          if (!confined) return false;
          try {
            const st = await fs.promises.lstat(confined);
            if (!st.isFile()) return false;
            const head = Buffer.alloc(5);
            const fh = await fs.promises.open(
              confined,
              fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0),
            );
            try {
              const opened = await fh.stat();
              if (!opened.isFile()) return false;
              const { bytesRead } = await fh.read(head, 0, 5, 0);
              return bytesRead === 5 && head.toString('latin1') === '%PDF-';
            } finally {
              await fh.close().catch(() => {});
            }
          } catch {
            return false;
          }
        };
        const pdfMatches = await Promise.all(
          items.map(async (it) => ((await hasPdfMagicAt(it.id)) ? it.id : undefined)),
        );
        const pdfMagicIds = new Set(pdfMatches.filter((id): id is string => Boolean(id)));
        const isItemRichDoc = (it: { id: string; fileName: string }) =>
          isRichDocumentExtension(it.fileName) || pdfMagicIds.has(it.id);
        const hasSyncedPlainText = syncedItems.some(
          (it) =>
            it.kind === 'document' &&
            !isItemRichDoc(it) &&
            !isBoxVisionImageExtension(it.fileName) &&
            !/\.(?:bmp|heic|avif|tiff?|ico|zip|tar|gz|tgz|bz2|xz|7z|bin|exe|dmg|sqlite|db)$/i.test(it.fileName),
        );
        const hasSyncedImage = syncedItems.some(
          (it) => it.kind === 'image' && isBoxVisionImageExtension(it.fileName) && !pdfMagicIds.has(it.id),
        );
        const hasAudio = items.some((it) => it.kind === 'audio' && !pdfMagicIds.has(it.id));
        const hasDoc = items.some((it) => isItemRichDoc(it));
        const wsTools = [
          ...(hasSyncedPlainText ? ['box_read_files'] : []),
          ...(hasSyncedPlainText || hasSyncedImage ? ['box_read_file'] : []),
          'send_file',
        ].filter((n) => offered.has(n));
        const hostTools = [
          ...(hasAudio ? ['TranscribeAudio'] : []),
          ...(hasDoc ? ['doc_extract_text'] : []),
        ].filter((n) => offered.has(n));
        if (wsTools.length > 0 || hostTools.length > 0) {
          const parts: string[] = [];
          if (wsTools.length > 0) {
            parts.push(`Use workspacePath with ${wsTools.join(' / ')} when workspaceSynced is true`);
          }
          if (hostTools.length > 0) {
            parts.push(`use path (host storage) for ${hostTools.join(' / ')}`);
          }
          usageHint = parts.join('; ') + '.';
        }
      } catch {
        usageHint = undefined;
      }
    }
    return {
      output: {
        ok: true,
        attachments: items,
        ...(usageHint ? { usageHint } : {}),
      },
    };
  }

  if (toolName === 'generate_demo_image') {
    const rawName = String(args.fileName ?? 'demo-preview.png').replace(/[^A-Za-z0-9._-]/g, '_');
    const fileName = rawName.endsWith('.png') ? rawName : `${rawName}.png`;
    const png = makeDemoPng(96, 96);
    const att = await runner.saveImageAttachment(
      convId,
      userId,
      fileName,
      png,
      'image/png',
      96,
      96,
      typeof args.caption === 'string' ? args.caption : undefined,
    );
    return {
      output: { path: att.path, fileName, width: 96, height: 96, sizeBytes: png.length },
      imageAttachment: att,
    };
  }

  if (toolName === 'load_skill') {
    const skillId = typeof (args.skillId ?? args.id) === 'string' ? String(args.skillId ?? args.id).trim() : '';
    const name = typeof args.name === 'string' ? args.name.trim() : '';
    if (!skillId && !name) return { output: { error: 'skillId or name is required' }, isError: true };
    if (isBuiltinRokBotAppUiSkillRef(skillId) || isBuiltinRokBotAppUiSkillRef(name)) {
      const hostSettingsForUrl = runner.db.getHostSettings(userId) as { publicUrl?: string };
      const livePublicUrl =
        String(hostSettingsForUrl?.publicUrl || process.env.ROKBOT_PUBLIC_URL || '')
          .trim()
          .replace(/\/+$/, '') || undefined;
      const resolvedBox = runner.boxManager.resolveBoxForAgent(convId, userId);
      const locale: PromptLocale = hooks.getPromptLocale?.() ?? 'en';
      const guide = buildRokBotAppUiDirective(livePublicUrl, { boxMode: resolvedBox.mode, locale });
      const agentHint =
        locale === 'zh'
          ? `\n\n> 当前会话 \`agentId\` 为 \`${agentId}\`（链接中出现 \`<agentId>\` 时请直接替换为 \`${agentId}\`）。`
          : `\n\n> Current session \`agentId\`: \`${agentId}\` (replace \`<agentId>\` with \`${agentId}\` where applicable).`;
      return {
        output: {
          ok: true,
          id: ROKBOT_APP_UI_SKILL_ID,
          name: 'RokBot App UI & Settings Links',
          description: 'Live verified RokBot Desktop/Web settings, drawer, connector, action, and Admin Console links.',
          readOnly: true,
          builtin: true,
          locale,
          boxMode: resolvedBox.mode,
          content: `${guide}${agentHint}`,
        },
      };
    }
    type SkillRow = { id: string; name: string; description: string; content: string };
    let row: SkillRow | undefined;
    if (skillId) {
      row = runner.db.db
        .prepare(
          `SELECT id, name, description, content FROM skills
           WHERE ((agent_id = ? AND status = 'active') OR (agent_id IS NULL AND published = 1 AND status = 'active'))
             AND (id = ? OR LOWER(name) = LOWER(?))
           ORDER BY CASE WHEN id = ? THEN 0 ELSE 1 END,
                    CASE WHEN agent_id = ? THEN 0 ELSE 1 END
           LIMIT 1`,
        )
        .get(agentId, skillId, skillId, skillId, agentId) as SkillRow | undefined;
    }
    if (!row && name) {
      row = runner.db.db
        .prepare(
          `SELECT id, name, description, content FROM skills
           WHERE ((agent_id = ? AND status = 'active') OR (agent_id IS NULL AND published = 1 AND status = 'active'))
             AND (LOWER(name) = LOWER(?) OR id = ?)
           ORDER BY CASE WHEN LOWER(name) = LOWER(?) THEN 0 ELSE 1 END,
                    CASE WHEN agent_id = ? THEN 0 ELSE 1 END
           LIMIT 1`,
        )
        .get(agentId, name, name, name, agentId) as SkillRow | undefined;
    }
    if (!row) return { output: { error: 'skill not found' }, isError: true };
    return { output: { ok: true, id: row.id, name: row.name, description: row.description, content: row.content } };
  }

  if (toolName === 'vault_list_secrets') {
    const rows = runner.db.db
      .prepare(
        "SELECT id, name, scope, agent_id, env_var_name, description, updated_at_ms FROM vault_secrets WHERE user_id = ? AND (scope = 'global' OR agent_id = ?) ORDER BY updated_at_ms DESC",
      )
      .all(userId, convId) as Record<string, unknown>[];
    return {
      output: {
        secrets: rows.map((r) => ({
          id: String(r.id),
          name: String(r.name),
          scope: String(r.scope),
          agentId: r.agent_id ? String(r.agent_id) : null,
          envVarName: r.env_var_name ? String(r.env_var_name) : null,
          description: String(r.description ?? ''),
        })),
      },
    };
  }

  if (toolName === 'vault_get_secret_meta') {
    const name = String(args.name ?? '').trim();
    const row = runner.db.db
      .prepare("SELECT id, name, scope, agent_id, env_var_name, description, updated_at_ms FROM vault_secrets WHERE user_id = ? AND name = ? AND (scope = 'global' OR agent_id = ?)")
      .get(userId, name, convId) as Record<string, unknown> | undefined;
    if (!row) return { output: { error: `secret not found: ${name}` }, isError: true };
    return {
      output: {
        id: String(row.id),
        name: String(row.name),
        scope: String(row.scope),
        envVarName: row.env_var_name ? String(row.env_var_name) : null,
        description: String(row.description ?? ''),
        redacted: true,
      },
    };
  }

  if (toolName === 'canvas_create' || toolName === 'canvas_update' || toolName === 'canvas_read' || toolName === 'canvas_list') {
    const now = Date.now();
    if (toolName === 'canvas_list') {
      const rows = runner.db.db
        .prepare('SELECT id, title, version, visibility, updated_at_ms FROM canvases WHERE agent_id = ? ORDER BY updated_at_ms DESC LIMIT 50')
        .all(convId) as Array<Record<string, unknown>>;
      return {
        output: {
          canvases: rows.map((r) => ({
            id: String(r.id),
            title: String(r.title ?? 'Canvas'),
            version: Number(r.version ?? 1),
            visibility: String(r.visibility ?? 'private'),
            updatedAtMs: Number(r.updated_at_ms ?? 0),
            appUrl: `/canvas/app/${String(r.id)}`,
            canvasUrl: `rokbot://app/v1/canvas/${String(r.id)}`,
          })),
        },
      };
    }
    if (toolName === 'canvas_read') {
      const canvasId = String(args.canvasId ?? '').trim();
      const row = runner.db.db.prepare('SELECT * FROM canvases WHERE id = ? AND agent_id = ?').get(canvasId, convId) as Record<string, unknown> | undefined;
      if (!row) return { output: { error: `canvas not found: ${canvasId}` }, isError: true };
      return {
        output: {
          id: String(row.id),
          title: String(row.title ?? 'Canvas'),
          html: String(row.html ?? ''),
          sourceTsx: typeof row.source_tsx === 'string' ? row.source_tsx : null,
          version: Number(row.version ?? 1),
          visibility: String(row.visibility ?? 'private'),
          appUrl: `/canvas/app/${String(row.id)}`,
          canvasUrl: `rokbot://app/v1/canvas/${String(row.id)}`,
        },
      };
    }
    if (toolName === 'canvas_create') {
      const id = uuid();
      const title = String(args.title ?? 'Interactive Canvas').trim() || 'Interactive Canvas';
      const requestedVis = args.visibility === 'public' ? 'public' : 'private';
      const settings = runner.db.getHostSettings(userId) as Record<string, unknown>;
      const coercedPrivate = requestedVis === 'public' && settings.publicCanvasSharingEnabled === false;
      const visibility = coercedPrivate ? 'private' : requestedVis;
      const sourceTsx = typeof args.sourceTsx === 'string' && args.sourceTsx.trim() ? args.sourceTsx : null;
      let html = typeof args.html === 'string' ? args.html : '';
      if (sourceTsx) {
        try {
          const compiled = await compileCanvasTsx(sourceTsx, title);
          html = compiled.html;
        } catch (err) {
          return {
            output: { error: `TSX compile error: ${err instanceof Error ? err.message : String(err)}` },
            isError: true,
          };
        }
      }
      if (!html.trim()) {
        return { output: { error: 'canvas_create requires non-empty html or sourceTsx' }, isError: true };
      }
      const publicToken = visibility === 'public' ? randomBytes(32).toString('base64url') : null;
      const publishedAtMs = visibility === 'public' ? now : null;
      runner.db.db
        .prepare(
          `INSERT INTO canvases (id, agent_id, user_id, title, html, source_tsx, version, published_at_ms, visibility, public_token, created_at_ms, updated_at_ms)
           VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)`,
        )
        .run(id, convId, userId, title, html, sourceTsx, publishedAtMs, visibility, publicToken, now, now);
      hooks.onCanvasUpdated?.({
        agentId: convId,
        userId,
        canvasId: id,
        title,
        version: 1,
        visibility,
        updatedAtMs: now,
      });
      return {
        output: {
          ok: true,
          id,
          title,
          visibility,
          ...(publicToken ? { publicUrl: `/canvas/${publicToken}` } : {}),
          ...(coercedPrivate ? { visibilityNotice: 'Public canvas sharing is disabled by host settings' } : {}),
          appUrl: `/canvas/app/${id}`,
          canvasUrl: `rokbot://app/v1/canvas/${id}`,
        },
      };
    }
    const canvasId = String(args.canvasId ?? '').trim();
    const row = runner.db.db.prepare('SELECT * FROM canvases WHERE id = ? AND agent_id = ?').get(canvasId, convId) as Record<string, unknown> | undefined;
    if (!row) return { output: { error: `canvas not found: ${canvasId}` }, isError: true };
    const title = typeof args.title === 'string' && args.title.trim() ? args.title.trim() : String(row.title);
    const requestedVis = args.visibility === 'public' || args.visibility === 'private' ? args.visibility : String(row.visibility ?? 'private');
    const settings = runner.db.getHostSettings(userId) as Record<string, unknown>;
    const coercedPrivate = requestedVis === 'public' && settings.publicCanvasSharingEnabled === false;
    const visibility = coercedPrivate ? 'private' : requestedVis;
    const hasNewTsx = typeof args.sourceTsx === 'string' && args.sourceTsx.trim().length > 0;
    const nextSourceTsx = hasNewTsx ? String(args.sourceTsx) : (typeof row.source_tsx === 'string' ? row.source_tsx : null);
    let html = typeof args.html === 'string' ? args.html : String(row.html ?? '');
    if (hasNewTsx) {
      try {
        const compiled = await compileCanvasTsx(nextSourceTsx!, title);
        html = compiled.html;
      } catch (err) {
        return {
          output: { error: `TSX compile error: ${err instanceof Error ? err.message : String(err)}` },
          isError: true,
        };
      }
    }
    const publicToken =
      visibility === 'public'
        ? typeof row.public_token === 'string' && row.public_token
          ? row.public_token
          : randomBytes(32).toString('base64url')
        : null;
    const publishedAtMs =
      visibility === 'public'
        ? typeof row.published_at_ms === 'number'
          ? row.published_at_ms
          : now
        : null;
    const nextVersion = Number(row.version ?? 1) + 1;
    runner.db.db
      .prepare(
        'UPDATE canvases SET title = ?, html = ?, source_tsx = ?, visibility = ?, public_token = ?, published_at_ms = ?, version = ?, updated_at_ms = ? WHERE id = ?',
      )
      .run(title, html, nextSourceTsx, visibility, publicToken, publishedAtMs, nextVersion, now, canvasId);
    hooks.onCanvasUpdated?.({
      agentId: convId,
      userId,
      canvasId,
      title,
      version: nextVersion,
      visibility,
      updatedAtMs: now,
    });
    return {
      output: {
        ok: true,
        id: canvasId,
        title,
        visibility,
        ...(publicToken ? { publicUrl: `/canvas/${publicToken}` } : {}),
        ...(coercedPrivate ? { visibilityNotice: 'Public canvas sharing is disabled by host settings' } : {}),
        appUrl: `/canvas/app/${canvasId}`,
        canvasUrl: `rokbot://app/v1/canvas/${canvasId}`,
      },
    };
  }

  if (toolName === 'canvas_delete') {
    const canvasId = String(args.canvasId ?? '').trim();
    if (!canvasId) return { output: { ok: false, error: 'canvasId is required' }, isError: true };
    const res = runner.db.db.prepare('DELETE FROM canvases WHERE id = ? AND agent_id = ?').run(canvasId, convId);
    if (res.changes === 0) {
      return { output: { ok: false, error: `canvas not found: ${canvasId}` }, isError: true };
    }
    return { output: { ok: true, deleted: true, canvasId } };
  }

  if (toolName === 'notes_list') {
    return { output: { docs: runner.db.listLibraryDocs(convId) } };
  }

  if (toolName === 'notes_save') {
    const title = String(args.title ?? 'Note').trim() || 'Note';
    const content = String(args.content ?? '');
    const docId = typeof args.docId === 'string' && args.docId.trim() ? args.docId.trim() : undefined;
    const format = typeof args.format === 'string' ? args.format : 'markdown';
    const existing = docId ? runner.db.getLibraryDoc(docId) : null;
    const saved =
      existing && existing.agentId === convId
        ? runner.db.updateLibraryDoc(existing.id, { title, content, format }) ??
          runner.db.createLibraryDoc({ agentId: convId, userId, title, content, format })
        : runner.db.createLibraryDoc({ agentId: convId, userId, title, content, format });
    return { output: { ok: true, doc: saved } };
  }

  if (toolName === 'doc_extract_text') {
    const rawPath = String(args.path ?? '').trim();
    if (!rawPath) return { output: { error: 'path required' }, isError: true };
    const resolved = path.resolve(rawPath);
    const agentRoot = path.resolve(runner.db.agentsDir, convId);
    let realRoot = agentRoot;
    try {
      realRoot = await fs.promises.realpath(agentRoot);
    } catch (err) {
      if ((err as { code?: string } | null)?.code !== 'ENOENT') throw err;
    }
    let lst: fs.Stats;
    try {
      lst = await fs.promises.lstat(resolved);
    } catch (err) {
      if ((err as { code?: string } | null)?.code === 'ENOENT') {
        return { output: { error: 'file not found' }, isError: true };
      }
      throw err;
    }
    if (lst.isSymbolicLink() || !lst.isFile()) {
      return { output: { ok: false, error: 'symlinks and non-regular files are forbidden' }, isError: true };
    }
    const realPath = await fs.promises.realpath(resolved);
    if (!realPath.startsWith(realRoot + path.sep)) {
      return { output: { error: 'path outside agent storage' }, isError: true };
    }
    const extLower = path.extname(realPath).toLowerCase();
    const nofollowFlag = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0;
    const nonblockFlag = typeof fs.constants.O_NONBLOCK === 'number' ? fs.constants.O_NONBLOCK : 0;
    let probeHandle: fs.promises.FileHandle;
    try {
      probeHandle = await fs.promises.open(realPath, fs.constants.O_RDONLY | nofollowFlag | nonblockFlag);
    } catch (err) {
      const code = (err as { code?: string } | null)?.code;
      if (code === 'ENOENT') {
        return { output: { error: 'file not found' }, isError: true };
      }
      if (code === 'ELOOP') {
        return { output: { ok: false, error: 'symlinks and non-regular files are forbidden' }, isError: true };
      }
      throw err;
    }
    let buf: Buffer;
    let isPdfMagic = false;
    try {
      // 16-byte magic header check avoids loading multi-MB audio/media binaries before rejection.
      const headBuf = Buffer.alloc(16);
      const { bytesRead: headLen } = await probeHandle.read(headBuf, 0, headBuf.length, 0);
      const probe = headBuf.subarray(0, headLen);
      isPdfMagic = probe.length >= 5 && probe.subarray(0, 5).toString('latin1') === '%PDF-';
      if (!isPdfMagic && ['.mp3', '.wav', '.m4a', '.ogg', '.opus', '.webm', '.weba', '.aac', '.flac', '.3gp', '.amr'].includes(extLower)) {
        return {
          output: {
            ok: false,
            error: 'Binary audio file detected; call TranscribeAudio to transcribe audio attachments.',
          },
          isError: true,
        };
      }
      const MAX_DOC_EXTRACT_BYTES = 32 * 1024 * 1024;
      const st = await probeHandle.stat();
      if (!st.isFile()) {
        return { output: { ok: false, error: 'symlinks and non-regular files are forbidden' }, isError: true };
      }
      if (st.size > MAX_DOC_EXTRACT_BYTES) {
        return {
          output: {
            ok: false,
            error: `File too large for doc_extract_text (${(st.size / (1024 * 1024)).toFixed(1)} MiB exceeds ${Math.round(MAX_DOC_EXTRACT_BYTES / (1024 * 1024))} MiB limit).`,
          },
          isError: true,
        };
      }
      if (st.size <= headLen) {
        buf = probe.subarray(0, st.size);
      } else {
        const chunks: Buffer[] = [Buffer.from(probe)];
        let offset = headLen;
        while (offset <= MAX_DOC_EXTRACT_BYTES) {
          if (opts?.signal?.aborted) {
            throw createDocExtractAbortError(opts.signal);
          }
          const toRead = Math.min(256 * 1024, MAX_DOC_EXTRACT_BYTES + 1 - offset);
          if (toRead <= 0) break;
          const chunk = Buffer.allocUnsafe(toRead);
          const { bytesRead } = await probeHandle.read(chunk, 0, toRead, offset);
          if (opts?.signal?.aborted) {
            throw createDocExtractAbortError(opts.signal);
          }
          if (bytesRead <= 0) break;
          chunks.push(bytesRead === toRead ? chunk : chunk.subarray(0, bytesRead));
          offset += bytesRead;
        }
        buf = Buffer.concat(chunks, offset);
        if (buf.length > MAX_DOC_EXTRACT_BYTES) {
          return {
            output: {
              ok: false,
              error: `File too large for doc_extract_text (${(buf.length / (1024 * 1024)).toFixed(1)} MiB exceeds ${Math.round(MAX_DOC_EXTRACT_BYTES / (1024 * 1024))} MiB limit).`,
            },
            isError: true,
          };
        }
      }
    } finally {
      await probeHandle.close().catch(() => undefined);
    }
    const isBinaryImageMagic =
      (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) ||
      (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) ||
      (buf.length >= 6 && (buf.subarray(0, 6).toString('ascii') === 'GIF87a' || buf.subarray(0, 6).toString('ascii') === 'GIF89a')) ||
      (buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') ||
      (buf.length >= 14 && buf[0] === 0x42 && buf[1] === 0x4d && buf[6] === 0 && buf[7] === 0 && buf[8] === 0 && buf[9] === 0) ||
      (buf.length >= 12 && buf.subarray(4, 8).toString('ascii') === 'ftyp' && /^(?:heic|heix|hevc|hevx|mif1|msf1|avif|avis)$/i.test(buf.subarray(8, 12).toString('ascii')));
    if (isBinaryImageMagic) {
      return {
        output: {
          ok: false,
          error: 'Binary image file detected; inspect images with box_read_file instead of doc_extract_text.',
        },
        isError: true,
      };
    }
    const maxChars = typeof args.maxChars === 'number' ? Math.max(200, Math.min(200_000, args.maxChars)) : 32_768;
    const extracted = await extractDocumentTextAsync(
      buf,
      isPdfMagic ? 'magic-header.pdf' : realPath,
      { maxChars, signal: opts?.signal },
    );
    if (extracted) {
      return {
        output: {
          ok: true,
          path: rawPath,
          text: extracted.text.slice(0, maxChars),
          truncated: extracted.truncated || extracted.text.length > maxChars,
        },
      };
    }
    if (
      buf.includes(0) ||
      (buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && (buf[2] === 0x03 || buf[2] === 0x05)) ||
      (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) ||
      (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff)
    ) {
      return {
        output: {
          ok: false,
          error: 'Binary non-document file; inspect images with box_read_file or audio with TranscribeAudio.',
        },
        isError: true,
      };
    }
    const utf = buf.toString('utf8');
    return { output: { ok: true, path: rawPath, text: utf.slice(0, maxChars), truncated: utf.length > maxChars } };
  }

  if (toolName === 'search_transcripts') {
    const query = String(args.query ?? '').trim();
    if (!query) {
      return { output: { error: 'query is required' }, isError: true };
    }
    const targetAgentId = typeof args.agentId === 'string' && args.agentId.trim() ? args.agentId.trim() : undefined;
    const isCrossBot = args.scope === 'all' || targetAgentId === '*' || targetAgentId === 'all';
    let agents: NonNullable<ReturnType<typeof runner.db.getAgentRecord>>[];
    let singleAgentId: string | undefined;
    let scopeLabel: string;
    if (isCrossBot) {
      agents = runner.db.listOwnedAgentRecords(userId);
      singleAgentId = undefined;
      scopeLabel = 'all owned bots';
    } else if (targetAgentId) {
      const rec = runner.db.canUserAccessAgent(userId, 'member', targetAgentId);
      if (!rec) {
        return { output: { error: 'agent not found or inaccessible' }, isError: true };
      }
      agents = [rec];
      singleAgentId = targetAgentId;
      scopeLabel = `${rec.name} (${rec.id})`;
    } else {
      const rec = runner.db.canUserAccessAgent(userId, 'member', convId);
      if (!rec) {
        return { output: { error: 'conversation not found or inaccessible' }, isError: true };
      }
      agents = [rec];
      singleAgentId = convId;
      scopeLabel = rec.isGroup ? `room ${rec.name} (${rec.id})` : 'current conversation';
    }
    const limit =
      typeof args.limit === 'number' && Number.isFinite(args.limit)
        ? Math.max(1, Math.min(25, Math.floor(args.limit)))
        : 10;
    const beforeSeq =
      typeof args.beforeSeq === 'number' && Number.isFinite(args.beforeSeq)
        ? Math.floor(args.beforeSeq)
        : undefined;
    const includeArchived = args.includeArchived === true;
    const res = runner.db.searchTranscriptEntries({
      agents,
      query,
      limit,
      cursorOffset: 0,
      ...(beforeSeq !== undefined ? { beforeSeq } : {}),
      singleAgentId,
      includeArchived,
    });
    if (res.matches.length === 0) {
      const cursorNote = beforeSeq !== undefined ? ` before seq=${beforeSeq}` : '';
      const archivedNote =
        !includeArchived && agents.some((a) => runner.db.hasArchivedTopics(a.id))
          ? ' (Archived topics exist; pass includeArchived=true to search earlier topics.)'
          : '';
      return { output: `No matching transcripts in ${scopeLabel}${cursorNote}.${archivedNote}` };
    }
    const userTz = runner.db.getHostSettings(userId).userTimeZone || 'Asia/Shanghai';
    const showBotPrefix = !singleAgentId;
    const lines = res.matches.map((hit) => {
      const timeStr = formatLocalTimestamp(hit.timestampMs, userTz);
      const botPart = showBotPrefix ? `bot=${hit.agentName} (${hit.agentId}), ` : '';
      const archivedPart = hit.archived ? ', archived' : '';
      return `[${botPart}seq=${hit.seq}, ${timeStr}, ${hit.role}${archivedPart}] ${hit.snippet}`;
    });
    const header = `Transcript matches (${scopeLabel}, ${res.matches.length} shown):`;
    const parts = [header, ...lines];
    if (!res.isComplete) {
      if (res.nextBeforeSeq !== undefined) {
        parts.push(`[More earlier matches available; call search_transcripts with beforeSeq=${res.nextBeforeSeq} to load older turns.]`);
      } else {
        parts.push('[More matches exist; refine query or pass a specific agentId with beforeSeq to paginate.]');
      }
    }
    return { output: parts.join('\n') };
  }

  if (toolName === 'spawn_subagent') {
    const prompt = String(args.prompt ?? '').trim();
    if (!prompt) return { output: { error: 'prompt required' }, isError: true };
    const rawType = String(args.subagentType ?? 'generalPurpose');
    const subagentType: PromptRole = (
      ['generalPurpose', 'computerUse', 'browserUse', 'automation'].includes(rawType)
        ? rawType
        : 'generalPurpose'
    ) as PromptRole;
    const effectiveFork =
      typeof args.fork === 'boolean'
        ? args.fork
        : rawType !== 'explore' && subagentType !== 'computerUse';
    if (hooks.spawnBackgroundSubagentFn) {
      const bg = hooks.spawnBackgroundSubagentFn({
        parentAgentId: agentId,
        conversationAgentId: convId,
        userId,
        prompt,
        subagentType,
        ...(opts?.role ? { role: opts.role } : {}),
        ...(opts?.automationRun ? { automationRun: opts.automationRun } : {}),
        fork: effectiveFork,
        ...(args.worktree === true ? { worktree: true } : {}),
        ...(opts?.targetUserEntryId ? { sourceUserEntryId: opts.targetUserEntryId } : {}),
        bubbleApprovals: typeof args.bubbleApprovals === 'boolean' ? args.bubbleApprovals : true,
        ...(args.notifyOnComplete === true ? { notifyOnComplete: true } : {}),
      });
      return {
        output: {
          ok: bg.ok,
          taskId: bg.subagentId,
          subagentId: bg.subagentId,
          status: bg.status ?? 'running',
          subagentType,
          ...(bg.error ? { error: bg.error } : {}),
        },
        isError: !bg.ok,
      };
    }
    const taskId = `sub-${uuid().slice(0, 10)}`;
    if (hooks.runSubagentFn) {
      const res = await hooks.runSubagentFn({
        parentAgentId: agentId,
        conversationAgentId: convId,
        userId,
        prompt,
        subagentType,
        ...(opts?.role ? { role: opts.role } : {}),
        ...(opts?.automationRun ? { automationRun: opts.automationRun } : {}),
        fork: effectiveFork,
        ...(args.worktree === true ? { worktree: true } : {}),
        ...(opts?.targetUserEntryId ? { sourceUserEntryId: opts.targetUserEntryId } : {}),
        ...(args.bubbleApprovals === true ? { bubbleApprovals: true } : {}),
      });
      return { output: { taskId, status: 'completed', ...res } };
    }
    return { output: { ok: true, taskId, status: 'queued' } };
  }

  if (toolName === 'message_subagent') {
    const subagentId = String(args.subagentId ?? '').trim();
    const message = String(args.message ?? '').trim();
    if (!subagentId || !message) {
      return { output: { error: 'subagentId and message are required' }, isError: true };
    }
    if (!hooks.messageSubagentFn) {
      return { output: { error: 'Subagent messaging not configured' }, isError: true };
    }
    const res = await hooks.messageSubagentFn({
      subagentId,
      message,
      parentAgentId: agentId,
      conversationAgentId: convId,
      userId,
      ...(opts?.role ? { role: opts.role } : {}),
      ...(opts?.automationRun ? { automationRun: opts.automationRun } : {}),
      awaitResult: args.awaitResult === true,
      ...(typeof args.timeoutMs === 'number' ? { timeoutMs: args.timeoutMs } : {}),
      ...(typeof args.bubbleApprovals === 'boolean' ? { bubbleApprovals: args.bubbleApprovals } : {}),
    });
    return { output: res, isError: res.ok === false };
  }

  if (toolName === 'await_subagent') {
    const subagentId = String(args.subagentId ?? '').trim();
    if (!subagentId) return { output: { error: 'subagentId required' }, isError: true };
    if (!hooks.awaitSubagentFn) return { output: { error: 'Subagent runtime unavailable' }, isError: true };
    const timeoutMs = typeof args.timeoutMs === 'number' && Number.isFinite(args.timeoutMs) ? args.timeoutMs : undefined;
    const outcome = await hooks.awaitSubagentFn(subagentId, timeoutMs, agentId);
    if (outcome === null) {
      return { output: { ok: false, subagentId, status: 'unknown_or_timeout' }, isError: false };
    }
    return { output: { ok: true, subagentId, outcome } };
  }

  if (toolName === 'steer_subagent') {
    const subagentId = String(args.subagentId ?? '').trim();
    const message = String(args.message ?? '').trim();
    if (!subagentId || !message) return { output: { error: 'subagentId and message required' }, isError: true };
    if (!hooks.steerSubagentFn) return { output: { error: 'Subagent runtime unavailable' }, isError: true };
    const res = hooks.steerSubagentFn(subagentId, message, agentId);
    return { output: res, isError: !res.ok };
  }

  if (toolName === 'stop_subagent') {
    const subagentId = String(args.subagentId ?? '').trim();
    if (!subagentId) return { output: { error: 'subagentId required' }, isError: true };
    if (!hooks.stopSubagentFn) return { output: { error: 'Subagent runtime unavailable' }, isError: true };
    const reason = typeof args.reason === 'string' && args.reason.trim() ? args.reason.trim() : undefined;
    const stopped = hooks.stopSubagentFn(subagentId, reason, agentId);
    return { output: { ok: stopped, subagentId, status: stopped ? 'aborted' : 'not-running' } };
  }

  if (toolName === 'list_subagents') {
    const items = hooks.listSubagentsFn ? hooks.listSubagentsFn(agentId) : [];
    return { output: { items } };
  }

  if (toolName === 'DispatchWorkerTask') {
    const prompt = String(args.prompt ?? '').trim();
    if (!prompt) return { output: { error: 'prompt required' }, isError: true };
    const rawType = String(args.subagentType ?? 'generalPurpose');
    const subagentType: PromptRole = (
      ['generalPurpose', 'computerUse', 'browserUse', 'automation'].includes(rawType)
        ? rawType
        : 'generalPurpose'
    ) as PromptRole;
    if (hooks.dispatchWorkerTaskFn) {
      const res = await hooks.dispatchWorkerTaskFn({
        parentAgentId: agentId,
        conversationAgentId: convId,
        userId,
        prompt,
        subagentType,
        ...(opts?.role ? { role: opts.role } : {}),
        ...(opts?.automationRun ? { automationRun: opts.automationRun } : {}),
        ...(typeof args.fork === 'boolean' ? { fork: args.fork } : {}),
        ...(args.worktree === true ? { worktree: true } : {}),
        ...(args.background !== undefined ? { background: args.background === true } : { background: true }),
        ...(args.reuseSticky === true ? { reuseSticky: true } : {}),
        ...(typeof args.maxSteps === 'number' ? { maxSteps: args.maxSteps } : {}),
        ...(typeof args.bubbleApprovals === 'boolean' ? { bubbleApprovals: args.bubbleApprovals } : {}),
        ...(opts?.targetUserEntryId ? { sourceUserEntryId: opts.targetUserEntryId } : {}),
        ...(args.notifyOnComplete === true ? { notifyOnComplete: true } : {}),
      });
      return { output: res, isError: res.ok === false };
    }
    if (hooks.spawnBackgroundSubagentFn) {
      const bg = hooks.spawnBackgroundSubagentFn({
        parentAgentId: agentId,
        conversationAgentId: convId,
        userId,
        prompt,
        subagentType,
        ...(opts?.role ? { role: opts.role } : {}),
        ...(opts?.automationRun ? { automationRun: opts.automationRun } : {}),
        ...(typeof args.fork === 'boolean' ? { fork: args.fork } : {}),
        ...(args.worktree === true ? { worktree: true } : {}),
        ...(opts?.targetUserEntryId ? { sourceUserEntryId: opts.targetUserEntryId } : {}),
        bubbleApprovals: typeof args.bubbleApprovals === 'boolean' ? args.bubbleApprovals : true,
        ...(args.notifyOnComplete === true ? { notifyOnComplete: true } : {}),
      });
      return {
        output: {
          ok: bg.ok,
          subagentId: bg.subagentId,
          status: bg.status ?? 'running',
          ...(bg.error ? { error: bg.error } : {}),
        },
        isError: !bg.ok,
      };
    }
    return { output: { error: 'Worker runtime unavailable' }, isError: true };
  }

  if (toolName === 'CheckWorkerStatus') {
    const subagentId = typeof args.subagentId === 'string' && args.subagentId.trim() ? args.subagentId.trim() : undefined;
    if (hooks.checkWorkerStatusFn) {
      return {
        output: hooks.checkWorkerStatusFn({
          parentAgentId: agentId,
          conversationAgentId: convId,
          ...(subagentId ? { subagentId } : {}),
        }),
      };
    }
    const items = hooks.listSubagentsFn ? hooks.listSubagentsFn(agentId) : [];
    return { output: { items } };
  }

  if (toolName === 'MessageWorker') {
    const message = String(args.message ?? '').trim();
    if (!message) return { output: { error: 'message required' }, isError: true };
    const subagentId = typeof args.subagentId === 'string' && args.subagentId.trim() ? args.subagentId.trim() : undefined;
    if (hooks.messageWorkerFn) {
      const res = await hooks.messageWorkerFn({
        parentAgentId: agentId,
        conversationAgentId: convId,
        userId,
        ...(opts?.role ? { role: opts.role } : {}),
        ...(opts?.automationRun ? { automationRun: opts.automationRun } : {}),
        ...(subagentId ? { subagentId } : {}),
        message,
        awaitResult: args.awaitResult === true,
        ...(typeof args.timeoutMs === 'number' ? { timeoutMs: args.timeoutMs } : {}),
        ...(typeof args.bubbleApprovals === 'boolean' ? { bubbleApprovals: args.bubbleApprovals } : {}),
      });
      return { output: res, isError: res.ok === false };
    }
    if (subagentId && hooks.messageSubagentFn) {
      const res = await hooks.messageSubagentFn({
        subagentId,
        message,
        parentAgentId: agentId,
        conversationAgentId: convId,
        userId,
        ...(opts?.role ? { role: opts.role } : {}),
        ...(opts?.automationRun ? { automationRun: opts.automationRun } : {}),
        awaitResult: args.awaitResult === true,
        ...(typeof args.timeoutMs === 'number' ? { timeoutMs: args.timeoutMs } : {}),
        ...(typeof args.bubbleApprovals === 'boolean' ? { bubbleApprovals: args.bubbleApprovals } : {}),
      });
      return { output: res, isError: res.ok === false };
    }
    return { output: { error: 'No worker target available' }, isError: true };
  }

  if (toolName === 'CancelWorker') {
    const subagentId = typeof args.subagentId === 'string' && args.subagentId.trim() ? args.subagentId.trim() : undefined;
    const reason = typeof args.reason === 'string' && args.reason.trim() ? args.reason.trim() : undefined;
    if (hooks.cancelWorkerFn) {
      return {
        output: hooks.cancelWorkerFn({
          parentAgentId: agentId,
          conversationAgentId: convId,
          ...(subagentId ? { subagentId } : {}),
          ...(reason ? { reason } : {}),
        }),
      };
    }
    if (subagentId && hooks.stopSubagentFn) {
      const stopped = hooks.stopSubagentFn(subagentId, reason, agentId);
      return { output: { ok: stopped, subagentId, status: stopped ? 'aborted' : 'not-running' } };
    }
    return { output: { ok: false, status: 'not-running' } };
  }

  if (toolName === 'wake_parent') {
    const parentId = String(args.parentAgentId ?? '').trim();
    const summary = String(args.summary ?? '').trim();
    if (!parentId || !summary) return { output: { error: 'parentAgentId and summary required' }, isError: true };
    if (runner.agentMessageFn) {
      const res = await runner.agentMessageFn({ fromAgentId: convId, userId, toAgentId: parentId, message: summary });
      return { output: { ok: true, delivered: res.ok } };
    }
    return { output: { error: 'inter-agent relay unavailable' }, isError: true };
  }



  if (toolName === 'group_broadcast_note') {
    const note = String(args.note ?? '').trim();
    if (!note) return { output: { error: 'note required' }, isError: true };
    const cur = runner.db.getAgentMemory(convId).content;
    const next = cur.trim() ? `${cur.trimEnd()}\n- [Group Note] ${note}` : `- [Group Note] ${note}`;
    runner.db.setAgentMemory(convId, next);
    return { output: { ok: true, convId, recorded: true } };
  }

  if (toolName === 'proactive_schedule_hint') {
    const promptHint = String(args.promptHint ?? '').trim();
    const enabled = args.enabled !== false;
    const now = Date.now();
    runner.db.db
      .prepare(
        `INSERT INTO proactive_configs (agent_id, enabled, cooldown_minutes, custom_hint, updated_at_ms)
         VALUES (?, ?, 60, ?, ?)
         ON CONFLICT(agent_id) DO UPDATE SET
           enabled = excluded.enabled,
           custom_hint = excluded.custom_hint,
           updated_at_ms = excluded.updated_at_ms`,
      )
      .run(convId, enabled ? 1 : 0, promptHint, now);
    return { output: { ok: true, agentId: convId, enabled, promptHint } };
  }

  return null;
}
