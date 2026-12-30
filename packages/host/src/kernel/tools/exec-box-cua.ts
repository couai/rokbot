import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { HOST_LOCAL_COMPUTER_ID } from '../../box/host-cua-driver.js';
import type { HostScreenshotOutput } from '../../box/host-os-drivers.js';
import { HostLocalBoxClient } from '../../box/host-local-box.js';
import { detectHostSecretScanCommand } from '../../box/os-sandbox.js';
import { getDecryptedEnvForAgent } from '../../storage/vault.js';
import { mimeForFilename, readImageDimensions } from '../../server/attachments.js';
import { isBoxVisionImageExtension } from '../../util/doc-extract.js';
import { uuid } from '../../util/ids.js';
import { scrubSecrets } from '../../util/vault-crypto.js';
import { mapComputerWindowOperation, resolveNormalizedCoordinates, translateNativeStepToLegacyCua } from '../computer-tools.js';
import { capturePreWriteSnapshot, FileObservationGuard, readCurrentFileState, sha256Buffer } from '../engine/fs-guard.js';
import { executeBatchFiles } from './batch-files.js';
import { saveScreenAttachment } from './box-gui.js';
import { BOX_UNCONFIGURED_MSG, BOX_DISABLED_MSG } from './policy.js';
import type { ToolExecutionResult, ToolExecOpts, ToolRunnerAccess } from './types.js';

export async function execBoxCuaTool(
  runner: ToolRunnerAccess,
  agentId: string,
  userId: string,
  convId: string,
  toolName: string,
  args: Record<string, unknown>,
  opts?: ToolExecOpts,
): Promise<ToolExecutionResult | null> {
  const hooks = runner.getHooks();
  // Group rooms route approval checks and path grants to the speaker bot, so box execution must use the same identity.
  const boxAgentId = convId !== agentId && Boolean(runner.db.getAgentRecord(convId)?.isGroup) ? agentId : convId;
  if (toolName === 'box_exec' || toolName === 'await_shell') {
    const cmd = String(args.command ?? 'echo ok');
    const secretCheck = detectHostSecretScanCommand(cmd);
    if (secretCheck.blocked) {
      return {
        output: { ok: false, blocked: true, error: secretCheck.reason },
        isError: true,
      };
    }
    const { env, plaintexts } = getDecryptedEnvForAgent(runner.db, userId, boxAgentId);
    const sessionId = typeof args.sessionId === 'string' && args.sessionId.trim() ? args.sessionId.trim() : undefined;
    const autoPromoteMs = Number(process.env.ROKBOT_AUTO_BG_PROMOTE_MS ?? 15_000);
    const canPromote = args.background === undefined && args.waitForCompletion !== true &&
      !sessionId && Number.isFinite(autoPromoteMs) && autoPromoteMs > 0 &&
      (typeof args.timeoutMs !== 'number' || args.timeoutMs > autoPromoteMs);
    if (!opts?.disableBackgroundShell && hooks.backgroundJobs && (args.background === true || canPromote)) {
      const hostClient = runner.boxManager.getClientForAgent(boxAgentId, userId);
      if (hostClient instanceof HostLocalBoxClient) {
        const sessionState = sessionId ? hooks.shellSessions?.get(convId, sessionId) : undefined;
        let prepared;
        try {
          prepared = hostClient.prepareExec({
            cmd,
            cwd: typeof args.cwd === 'string' ? args.cwd : sessionState?.cwd,
            env: { ...sessionState?.env, ...env },
          }, { managed: true });
        } catch (err) {
          return {
            output: { error: scrubSecrets(err instanceof Error ? err.message : String(err), plaintexts) },
            isError: true,
          };
        }
        const jobOptions = {
          agentId: convId,
          command: cmd,
          cwd: prepared.cwd,
          baseEnv: prepared.env,
          secretsToScrub: plaintexts,
          spawnCommand: prepared.cmd,
          spawnArgs: prepared.args,
          timeoutMs: typeof args.timeoutMs === 'number' ? args.timeoutMs : undefined,
        };
        if (args.background === true) {
          const job = hooks.backgroundJobs.startJob(jobOptions);
          hooks.onProgressStateChanged?.(convId);
          return { output: { ok: true, background: true, job } };
        }
        const autoRes = await hooks.backgroundJobs.runWithAutoPromote({
          ...jobOptions,
          promoteAfterMs: autoPromoteMs,
          ...(opts?.promoteSignal ? { promoteSignal: opts.promoteSignal } : {}),
          signal: opts?.signal,
        });
        if (!autoRes.promoted) {
          return {
            output: {
              exitCode: autoRes.exitCode,
              stdout: autoRes.stdout,
              stderr: autoRes.stderr,
              durationMs: autoRes.durationMs,
              ...(autoRes.killed ? { killed: true } : {}),
            },
            isError: autoRes.exitCode !== 0,
          };
        }
        hooks.onProgressStateChanged?.(convId);
        return {
          output: {
            ok: true,
            background: true,
            promotedToBackground: true,
            job: autoRes.job,
            partialOutput: autoRes.partialOutput,
            note: `Command exceeded ${Math.round(autoPromoteMs / 1000)}s. Continue other work or use ReadBackgroundJob with jobId ${autoRes.job.jobId}. Completion is reported automatically.`,
          },
        };
      }
    }
    if (sessionId && args.resetSession === true) {
      hooks.shellSessions?.reset(convId, sessionId);
    }
    const wrapped =
      sessionId && hooks.shellSessions
        ? hooks.shellSessions.wrapCommand(convId, sessionId, cmd)
        : null;
    const effectiveCmd = wrapped ? wrapped.wrappedCommand : cmd;
    const effectiveCwd = typeof args.cwd === 'string' ? args.cwd : wrapped?.cwd;
    const effectiveEnv = wrapped ? { ...wrapped.env, ...env } : env;
    try {
      const execOutcome = await runner.withBoxClientRetry(boxAgentId, userId, (client) =>
        client.exec(
          {
            cmd: effectiveCmd,
            cwd: effectiveCwd,
            timeoutMs: typeof args.timeoutMs === 'number' ? args.timeoutMs : undefined,
            ...(Object.keys(effectiveEnv).length > 0 ? { env: effectiveEnv } : {}),
          },
          opts?.signal,
        ),
      );
      if (execOutcome.missing) {
        return { output: { error: 'Cloud computer box is unavailable' }, isError: true };
      }
      const res = execOutcome.value;
      const rawStdout = res.stdoutBase64 ? Buffer.from(res.stdout, 'base64').toString('utf8') : res.stdout;
      const rawStderr = res.stderrBase64 ? Buffer.from(res.stderr, 'base64').toString('utf8') : res.stderr;
      let stdout = scrubSecrets(rawStdout, plaintexts);
      const stderr = scrubSecrets(rawStderr, plaintexts);
      let sessionMeta: { sessionId: string; cwd?: string; envCount: number } | undefined;
      if (sessionId && hooks.shellSessions) {
        const consumed = hooks.shellSessions.consumeResult(convId, sessionId, stdout, {
          exitCode: res.exitCode,
          baseEnv: env,
        });
        stdout = consumed.cleanStdout;
        sessionMeta = { sessionId, ...(consumed.cwd ? { cwd: consumed.cwd } : {}), envCount: consumed.envCount };
      }
      return {
        output: { ...res, stdout, stderr, ...(sessionMeta ? { session: sessionMeta } : {}) },
        isError: res.exitCode !== 0,
      };
    } catch (err) {
      const msg = scrubSecrets(err instanceof Error ? err.message : String(err), plaintexts);
      return { output: { error: msg }, isError: true };
    }
  }

  if (toolName === 'send_file' || toolName === 'box_send_file') {
    const rawPath = String(args.path ?? '').trim();
    if (!rawPath) {
      return { output: { error: 'path is required' }, isError: true };
    }
    const caption = typeof args.caption === 'string' ? args.caption.trim() : undefined;
    const requestedName =
      typeof args.fileName === 'string' && args.fileName.trim()
        ? path.basename(args.fileName.trim())
        : path.basename(rawPath) || 'attachment.bin';
    const safeName = requestedName.replace(/[^A-Za-z0-9._\-\u4e00-\u9fff]/g, '_') || 'attachment.bin';
    const mime = mimeForFilename(safeName);
    const inlineImagePreviewLimit = 32 * 1024 * 1024;
    const attDir = path.join(runner.db.agentsDir, convId, 'attachments');
    fs.mkdirSync(attDir, { recursive: true });
    const absPath = path.join(attDir, `${Date.now()}-${uuid().slice(0, 8)}-${safeName}`);
    let sizeBytes = 0;
    let fileSha256 = '';

    try {
      const agentStorageRoot = path.resolve(runner.db.agentsDir, convId);
      const realAgentStorageRoot = fs.existsSync(agentStorageRoot) ? fs.realpathSync(agentStorageRoot) : agentStorageRoot;
      const agentsRoot = path.resolve(runner.db.agentsDir);
      const realAgentsRoot = fs.existsSync(agentsRoot) ? fs.realpathSync(agentsRoot) : agentsRoot;
      const resolvedLocal = path.resolve(rawPath);
      const inCurrentAgentStorage =
        resolvedLocal.startsWith(agentStorageRoot + path.sep) ||
        resolvedLocal.startsWith(realAgentStorageRoot + path.sep);
      const inAnyAgentStorage =
        resolvedLocal.startsWith(agentsRoot + path.sep) ||
        resolvedLocal.startsWith(realAgentsRoot + path.sep);
      if (inCurrentAgentStorage && fs.existsSync(resolvedLocal)) {
        const lst = fs.lstatSync(resolvedLocal);
        if (lst.isSymbolicLink() || !lst.isFile()) {
          return { output: { error: 'symlinks and non-regular files are forbidden in send_file' }, isError: true };
        }
        const realLocal = fs.realpathSync(resolvedLocal);
        if (!realLocal.startsWith(realAgentStorageRoot + path.sep)) {
          return { output: { error: 'resolved path escapes current agent storage' }, isError: true };
        }
        const stat = fs.statSync(resolvedLocal);
        sizeBytes = stat.size;
        fs.copyFileSync(resolvedLocal, absPath);
        const hash = createHash('sha256');
        const buf = Buffer.allocUnsafe(1024 * 1024);
        const fd = fs.openSync(absPath, 'r');
        try {
          while (true) {
            const n = fs.readSync(fd, buf, 0, buf.length, null);
            if (n <= 0) break;
            hash.update(n === buf.length ? buf : buf.subarray(0, n));
          }
        } finally {
          fs.closeSync(fd);
        }
        fileSha256 = hash.digest('hex');
      } else if (inAnyAgentStorage) {
        return { output: { error: 'access denied to other agent storage' }, isError: true };
      } else {
        const resolvedForSend = runner.boxManager.resolveBoxForAgent(boxAgentId, userId);
        if (resolvedForSend.kind === 'none') {
          return { output: { error: BOX_DISABLED_MSG }, isError: true };
        }
        if (resolvedForSend.kind === 'unavailable' && resolvedForSend.errorCode === 'E_BOX_UNAVAILABLE') {
          return { output: { error: `${resolvedForSend.errorCode}: ${resolvedForSend.reason ?? 'Bound box is unavailable'}`, code: resolvedForSend.errorCode }, isError: true };
        }
        const readForSend = await runner.withBoxClientRetry(boxAgentId, userId, async (client) => {
          const hash = createHash('sha256');
          const fd = fs.openSync(absPath, 'w');
          let offset = 0;
          let totalRead = 0;
          try {
            while (true) {
              const res = await client.readFileChunk(rawPath, offset, 1048576);
              const chunk = Buffer.from(res.data ?? '', 'base64');
              if (chunk.length > 0) {
                fs.writeSync(fd, chunk, 0, chunk.length, offset);
                hash.update(chunk);
                totalRead += chunk.length;
                offset += chunk.length;
              }
              if (res.eof || chunk.length === 0 || (res.size > 0 && offset >= res.size)) {
                break;
              }
            }
          } catch (err) {
            fs.closeSync(fd);
            fs.rmSync(absPath, { force: true });
            throw err;
          }
          fs.closeSync(fd);
          return { sizeBytes: totalRead, sha256: hash.digest('hex') };
        });
        if (readForSend.missing) {
          fs.rmSync(absPath, { force: true });
          return { output: { error: BOX_UNCONFIGURED_MSG }, isError: true };
        }
        sizeBytes = readForSend.value.sizeBytes;
        fileSha256 = readForSend.value.sha256;
      }

      if (mime.startsWith('image/') && sizeBytes <= inlineImagePreviewLimit) {
        const fileBuf = fs.readFileSync(absPath);
        fs.rmSync(absPath, { force: true });
        const dims = readImageDimensions(fileBuf);
        const width = dims?.width ?? 0;
        const height = dims?.height ?? 0;
        const att = await runner.saveImageAttachment(convId, userId, safeName, fileBuf, mime, width, height, caption);
        return {
          output: {
            ok: true,
            path: att.path,
            fileName: att.fileName,
            mimeType: att.mimeType,
            width: att.width,
            height: att.height,
            sizeBytes: att.sizeBytes,
            sentToChat: true,
          },
          skipImageVisionFeedback: true,
          imageAttachment: att,
        };
      }

      runner.db.db
        .prepare(
          `INSERT INTO attachments (id, agent_id, user_id, file_name, file_path, mime_type, size_bytes, sha256, created_at_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(uuid(), convId, userId, safeName, absPath, mime, sizeBytes, fileSha256, Date.now());
      if (mime.startsWith('video/')) {
        return {
          output: {
            ok: true,
            path: absPath,
            fileName: safeName,
            mimeType: mime,
            sizeBytes,
            sentToChat: true,
          },
          videoAttachment: {
            path: absPath,
            fileName: safeName,
            mimeType: mime,
            sizeBytes,
            ...(caption ? { caption } : {}),
          },
        };
      }
      return {
        output: {
          ok: true,
          path: absPath,
          fileName: safeName,
          mimeType: mime,
          sizeBytes,
          sentToChat: true,
        },
        fileAttachment: {
          path: absPath,
          fileName: safeName,
          mimeType: mime,
          sizeBytes,
          ...(caption ? { caption } : {}),
        },
      };
    } catch (err) {
      fs.rmSync(absPath, { force: true });
      return { output: { error: err instanceof Error ? err.message : String(err) }, isError: true };
    }
  }

  if (
    toolName === 'box_read_files' ||
    toolName === 'box_apply_edits' ||
    toolName === 'box_read_file' ||
    toolName === 'box_write_file' ||
    toolName === 'box_edit_file' ||
    toolName === 'box_apply_patch' ||
    toolName === 'box_glob' ||
    toolName === 'box_grep' ||
    toolName === 'box_list_files' ||
    toolName === 'box_mkdir' ||
    toolName === 'box_screenshot' ||
    toolName === 'box_gui_action' ||
    toolName === 'box_request_takeover'
  ) {
    if (toolName === 'box_gui_action' && runner.boxManager.getScreenSeat(boxAgentId) === 'user') {
      return {
        output: {
          error: 'Screen control is currently held by the user (screenSeat=user). Wait for handBackForeverBox before performing GUI actions.',
        },
        isError: true,
      };
    }
    try {
      const outcome = await runner.withBoxClientRetry(boxAgentId, userId, async (client): Promise<ToolExecutionResult> => {
        if (toolName === 'box_read_files' || toolName === 'box_apply_edits') {
          return executeBatchFiles(runner, client, boxAgentId, userId, toolName, args, opts);
        }
        // Single-file and batch tools must share the same Host observation
        // across relative, /workspace and real paths.
        const fileKey = (name: string) => client instanceof HostLocalBoxClient ? client.resolvePath(name) : name;
        if (toolName === 'box_read_file') {
          const filePath = String(args.path ?? '');
          const offset = typeof args.offset === 'number' ? Math.max(0, Math.floor(args.offset)) : 0;
          const length = typeof args.length === 'number' ? Math.max(1, Math.floor(args.length)) : 1048576;
          const res = await client.readFileChunk(filePath, offset, length);
          const ext = path.extname(filePath).toLowerCase();
          const isImageExt = isBoxVisionImageExtension(ext);
          if (isImageExt && offset === 0 && res.size > 0 && res.size <= 20 * 1024 * 1024) {
            const chunks: Buffer[] = [Buffer.from(res.data, 'base64')];
            let curOffset = res.offset + chunks[0]!.length;
            let eof = res.eof;
            while (!eof && curOffset < res.size && curOffset < 20 * 1024 * 1024) {
              const next = await client.readFileChunk(filePath, curOffset, 1024 * 1024);
              const nb = Buffer.from(next.data, 'base64');
              if (nb.length === 0) break;
              chunks.push(nb);
              curOffset += nb.length;
              eof = next.eof;
            }
            const fullBuf = Buffer.concat(chunks);
            const dims = readImageDimensions(fullBuf);
            if (dims) {
              const mimeType =
                ext === '.jpg' || ext === '.jpeg'
                  ? 'image/jpeg'
                  : ext === '.webp'
                    ? 'image/webp'
                    : ext === '.gif'
                      ? 'image/gif'
                      : 'image/png';
              const att = await runner.saveImageAttachment(
                convId,
                userId,
                path.basename(filePath) || 'image.png',
                fullBuf,
                mimeType,
                dims.width,
                dims.height,
              );
              return {
                output: {
                  path: res.path,
                  mimeType,
                  width: dims.width,
                  height: dims.height,
                  size: fullBuf.length,
                  attachedToVision: true,
                  note: 'Image attached directly to visual context; inspect visually without running OCR.',
                },
                visionAttachments: [
                  {
                    path: att.path,
                    mimeType: att.mimeType,
                    width: dims.width,
                    height: dims.height,
                    sizeBytes: fullBuf.length,
                    observationNote: `Image read from ${res.path} (${dims.width}x${dims.height}px)`,
                  },
                ],
              };
            }
          }
          const content = Buffer.from(res.data, 'base64').toString('utf8');
          const partial = res.offset !== 0 || !res.eof;
          for (const key of new Set([fileKey(filePath), res.path])) {
            hooks.fsGuard?.observe(boxAgentId, key, {
              sha256: res.sha256, size: res.size, partial,
            });
          }
          return {
            output: {
              path: res.path,
              content,
              offset: res.offset,
              length: res.length,
              size: res.size,
              eof: res.eof,
              sha256: res.sha256,
              ...(partial ? { sha256Scope: 'chunk' } : {}),
            },
          };
        }

        if (toolName === 'box_write_file') {
          const filePath = String(args.path ?? '');
          const content = String(args.content ?? '');
          const mkdirs = args.mkdirs !== false;
          const force = args.force === true;
          const preState = await readCurrentFileState(client, filePath, 2 * 1024 * 1024);
          const key = fileKey(filePath);
          const check = (hooks.fsGuard ?? new FileObservationGuard()).checkWriteAllowed(
            boxAgentId, key, preState, { force, expectedSha256: args.expectedSha256 },
          );
          if (!check.ok) return { output: { ok: false, code: check.code, error: check.error }, isError: true };
          const nextBuf = Buffer.from(content, 'utf8');
          const afterSha256 = sha256Buffer(nextBuf);
          if (opts?.requestId) {
            await capturePreWriteSnapshot(runner.db, client, {
              agentId: boxAgentId,
              requestId: opts.requestId,
              filePath,
              afterSha256,
              preReadState: preState,
            });
          }
          const res = await client.writeFileChunk({
            path: filePath,
            offset: 0,
            data: nextBuf.toString('base64'),
            truncate: true,
            mkdirs,
            final: true,
          });
          for (const name of new Set([key, filePath])) {
            hooks.fsGuard?.observe(boxAgentId, name, { sha256: afterSha256, size: nextBuf.byteLength });
          }
          return { output: res };
        }

        if (toolName === 'box_edit_file') {
          const filePath = String(args.path ?? '').trim();
          const oldString = String(args.oldString ?? '');
          const newString = String(args.newString ?? '');
          const replaceAll = args.replaceAll === true;
          const force = args.force === true;
          if (!filePath || !oldString) {
            return { output: { error: 'path and non-empty oldString are required' }, isError: true };
          }
          const readRes = await client.readFileChunk(filePath, 0, 4 * 1024 * 1024);
          if (!readRes.eof) {
            return {
              output: { error: `File exceeds 4 MiB edit limit (${readRes.size ?? 'unknown'} bytes): ${filePath}` },
              isError: true,
            };
          }
          const preBuf = Buffer.from(readRes.data, 'base64');
          const preSha = readRes.sha256 || sha256Buffer(preBuf);
          const key = fileKey(filePath);
          const check = (hooks.fsGuard ?? new FileObservationGuard()).checkWriteAllowed(
            boxAgentId, key, { existed: true, sha256: preSha }, { force, expectedSha256: args.expectedSha256 },
          );
          if (!check.ok) return { output: { ok: false, code: check.code, error: check.error }, isError: true };
          const original = preBuf.toString('utf8');
          const occurrences = original.split(oldString).length - 1;
          if (occurrences === 0) {
            return { output: { error: `oldString not found in ${filePath}. Match exact text including whitespace.` }, isError: true };
          }
          if (!replaceAll && occurrences > 1) {
            return {
              output: { error: `oldString matched ${occurrences} times in ${filePath}; provide more context or set replaceAll=true` },
              isError: true,
            };
          }
          const updated = replaceAll
            ? original.split(oldString).join(newString)
            : original.replace(oldString, () => newString);
          const nextBuf = Buffer.from(updated, 'utf8');
          const afterSha256 = sha256Buffer(nextBuf);
          if (opts?.requestId) {
            await capturePreWriteSnapshot(runner.db, client, {
              agentId: boxAgentId,
              requestId: opts.requestId,
              filePath,
              afterSha256,
              preReadState: { existed: true, data: preBuf, sha256: preSha, eof: true },
            });
          }
          await client.writeFileChunk({
            path: filePath,
            offset: 0,
            data: nextBuf.toString('base64'),
            truncate: true,
            mkdirs: false,
            final: true,
          });
          for (const name of new Set([key, filePath])) {
            hooks.fsGuard?.observe(boxAgentId, name, { sha256: afterSha256, size: nextBuf.byteLength });
          }
          return {
            output: {
              ok: true,
              path: filePath,
              replacements: replaceAll ? occurrences : 1,
              sha256: afterSha256,
            },
          };
        }

        if (toolName === 'box_apply_patch') {
          const rawEdits = Array.isArray(args.edits) ? (args.edits as Array<Record<string, unknown>>) : [];
          if (rawEdits.length === 0) {
            return { output: { ok: false, error: 'edits must be a non-empty array' }, isError: true };
          }
          // Validate each ordered edit against the staged text. Check every
          // explicit digest against the same on-disk preimage, then write once.
          const guard = hooks.fsGuard ?? new FileObservationGuard();
          const byFile = new Map<string, {
            path: string;
            before: Awaited<ReturnType<typeof readCurrentFileState>>;
            nextBuf: Buffer;
            afterSha: string;
            replacements: number;
            snapshotId?: string;
          }>();
          for (let i = 0; i < rawEdits.length; i++) {
            const e = rawEdits[i]!;
            const filePath = String(e.path ?? '').trim();
            const oldString = typeof e.oldString === 'string' ? e.oldString : '';
            const newString = String(e.newString ?? '');
            const replaceAll = e.replaceAll === true;
            if (!filePath) {
              return { output: { ok: false, error: `edits[${i}].path is required` }, isError: true };
            }
            const key = fileKey(filePath);
            const previous = byFile.get(key);
            const before = previous?.before ?? await readCurrentFileState(client, filePath, 4 * 1024 * 1024);
            if (before.existed && before.eof === false) {
              return { output: { ok: false, error: `File exceeds 4 MiB patch limit: ${filePath}` }, isError: true };
            }
            const check = guard.checkWriteAllowed(boxAgentId, key, before, {
              force: e.force === true, expectedSha256: e.expectedSha256,
            });
            if (!check.ok) {
              return { output: { ok: false, code: check.code, error: `edits[${i}]: ${check.error}` }, isError: true };
            }
            const original = previous?.nextBuf ?? before.data;
            let updated = newString;
            let replacements = 1;
            if (!original && oldString && e.createIfMissing !== true) {
              return { output: { ok: false, error: `File does not exist for edits[${i}]: ${filePath}` }, isError: true };
            }
            if (original && oldString) {
              const text = original.toString('utf8');
              const parts = text.split(oldString);
              replacements = parts.length - 1;
              if (!replacements) {
                return { output: { ok: false, error: `edits[${i}]: oldString not found in ${filePath} after prior edits` }, isError: true };
              }
              if (!replaceAll && replacements > 1) {
                return { output: { ok: false, error: `edits[${i}]: oldString matched ${replacements} times in ${filePath}. Include surrounding text.` }, isError: true };
              }
              updated = parts.join(newString);
            }
            const nextBuf = Buffer.from(updated, 'utf8');
            byFile.set(key, {
              path: filePath, before, nextBuf, afterSha: sha256Buffer(nextBuf),
              replacements: (previous?.replacements ?? 0) + replacements,
            });
          }
          const staged = [...byFile.values()];

          // Phase 2: Capture snapshots & commit sequentially, rolling back on mid-flight error.
          const attempted: typeof staged = [];
          try {
            for (const item of staged) {
              if (opts?.requestId) {
                item.snapshotId = (await capturePreWriteSnapshot(runner.db, client, {
                  agentId: boxAgentId,
                  requestId: opts.requestId,
                  filePath: item.path,
                  afterSha256: item.afterSha,
                  preReadState: item.before,
                }))?.id;
              }
              attempted.push(item);
              await client.writeFileChunk({
                path: item.path,
                offset: 0,
                data: item.nextBuf.toString('base64'),
                truncate: true,
                mkdirs: true,
                final: true,
              });
            }
          } catch (writeErr) {
            // An exception can follow a successful write. Restore only bytes
            // attributable to this patch, retaining undo records on uncertainty.
            const rolledBack: string[] = [];
            const rollbackFailed: string[] = [];
            const redundant: string[] = [];
            for (const prev of attempted.reverse()) {
              try {
                const current = await readCurrentFileState(client, prev.path, Math.max(prev.nextBuf.length, 4 * 1024 * 1024));
                if (current.eof === false) throw new Error('Incomplete rollback read');
                if (current.sha256 !== prev.before.sha256) {
                  if (current.sha256 !== prev.afterSha) throw new Error('Unexpected file contents');
                  if (prev.before.existed) {
                    await client.writeFileChunk({
                      path: prev.path, offset: 0, data: prev.before.data!.toString('base64'),
                      truncate: true, mkdirs: true, final: true,
                    });
                  } else {
                    await client.removeFile(prev.path, false);
                  }
                  const restored = await readCurrentFileState(client, prev.path);
                  if (restored.eof === false || restored.sha256 !== prev.before.sha256) throw new Error('Rollback failed');
                  rolledBack.push(prev.path);
                }
                if (prev.snapshotId) redundant.push(prev.snapshotId);
              } catch {
                rollbackFailed.push(prev.path);
              }
            }
            let cleanupFailed = false;
            try { if (redundant.length) runner.db.deleteTurnFileSnapshots(boxAgentId, redundant); }
            catch { cleanupFailed = true; }
            return {
              output: {
                ok: false, rolledBack, rollbackFailed, ...(cleanupFailed ? { cleanupFailed } : {}),
                error: writeErr instanceof Error ? writeErr.message : String(writeErr),
              },
              isError: true,
            };
          }
          for (const [key, item] of byFile) {
            for (const name of new Set([key, item.path])) {
              hooks.fsGuard?.observe(boxAgentId, name, { sha256: item.afterSha, size: item.nextBuf.byteLength });
            }
          }
          return {
            output: {
              ok: true,
              filesChanged: staged.map((s) => ({
                path: s.path,
                replacements: s.replacements,
                created: !s.before.existed,
                sha256: s.afterSha,
              })),
            },
          };
        }

        if (toolName === 'box_glob') {
          const pattern = String(args.pattern ?? '').trim();
          const rawBasePath = String(args.path ?? '/workspace').trim() || '/workspace';
          if (pattern.split(/[\\/]+/).includes('..') || rawBasePath.split(/[\\/]+/).includes('..')) {
            return { output: { error: 'path traversal forbidden in box_glob' }, isError: true };
          }
          const basePath =
            client instanceof HostLocalBoxClient ? client.resolvePath(rawBasePath) : rawBasePath;
          const maxResults =
            typeof args.maxResults === 'number' ? Math.max(1, Math.min(500, Math.floor(args.maxResults))) : 100;
          if (!pattern) return { output: { error: 'pattern is required' }, isError: true };
          const py =
            'import sys, pathlib, json; r = pathlib.Path(sys.argv[1]).resolve(); pat = sys.argv[2]; lim = int(sys.argv[3]); ' +
            'out = [];\n' +
            'for p in sorted(r.glob(pat)):\n' +
            '    rp = p.resolve()\n' +
            '    if rp == r or str(rp).startswith(str(r) + "/"):\n' +
            '        out.append(str(p))\n' +
            '    if len(out) >= lim:\n' +
            '        break\n' +
            'print(json.dumps(out))';
          const res = await client.exec({
            // A full page can still be complete. Probe for one extra match.
            cmd: ['python3', '-c', py, basePath, pattern, String(maxResults + 1)],
            timeoutMs: 15_000,
          });
          if (res.exitCode !== 0) {
            return { output: { error: res.stderr || res.stdout || 'box_glob failed' }, isError: true };
          }
          let matches: string[] = [];
          try {
            matches = JSON.parse(res.stdout.trim()) as string[];
          } catch {
            matches = res.stdout.split('\n').filter(Boolean).slice(0, maxResults + 1);
          }
          return { output: {
            ok: true, path: basePath, pattern, matches: matches.slice(0, maxResults),
            truncated: matches.length > maxResults || res.truncated === true,
          } };
        }

        if (toolName === 'box_grep') {
          const pattern = String(args.pattern ?? '');
          const rawSearchPath = String(args.path ?? '/workspace').trim() || '/workspace';
          const searchPath =
            client instanceof HostLocalBoxClient ? client.resolvePath(rawSearchPath) : rawSearchPath;
          const glob = typeof args.glob === 'string' && args.glob.trim() ? args.glob.trim() : '';
          const filesOnly = args.filesOnly === true;
          const caseInsensitive = args.caseInsensitive === true;
          const contextLines =
            typeof args.contextLines === 'number' && Number.isFinite(args.contextLines)
              ? Math.max(0, Math.min(20, Math.floor(args.contextLines)))
              : 0;
          const maxResults =
            typeof args.maxResults === 'number' ? Math.max(1, Math.min(300, Math.floor(args.maxResults))) : 100;
          if (!pattern) return { output: { error: 'pattern is required' }, isError: true };
          const buildCmd = (useNullSep: boolean) => {
            const cmd = filesOnly ? (useNullSep ? ['grep', '-rlE', '--null'] : ['grep', '-rlE']) : ['grep', '-rnE'];
            if (caseInsensitive) cmd.push('-i');
            if (!filesOnly && contextLines > 0) cmd.push('-C', String(contextLines));
            if (glob) cmd.push(`--include=${glob}`);
            cmd.push('--', pattern, searchPath);
            return cmd;
          };
          let usedNullSep = filesOnly;
          let res = await client.exec({ cmd: buildCmd(usedNullSep), timeoutMs: 15_000 });
          if (filesOnly && res.exitCode >= 2) {
            usedNullSep = false;
            res = await client.exec({ cmd: buildCmd(false), timeoutMs: 15_000 });
          }
          if (res.exitCode !== 0 && res.exitCode !== 1) {
            const rawStderr = res.stderrBase64 ? Buffer.from(res.stderr, 'base64').toString('utf8') : res.stderr;
            const rawStdout = res.stdoutBase64 ? Buffer.from(res.stdout, 'base64').toString('utf8') : res.stdout;
            return { output: { error: rawStderr || rawStdout || 'box_grep failed' }, isError: true };
          }
          let lines: string[];
          if (filesOnly && usedNullSep && res.stdoutBase64) {
            const rawBuf = res.stdout ? Buffer.from(res.stdout, 'base64') : Buffer.alloc(0);
            const segments: Buffer[] = [];
            let start = 0;
            for (let idx = 0; idx < rawBuf.length; idx++) {
              if (rawBuf[idx] === 0) {
                if (idx > start) segments.push(rawBuf.subarray(start, idx));
                start = idx + 1;
              }
            }
            if (start < rawBuf.length && res.truncated !== true) {
              segments.push(rawBuf.subarray(start));
            }
            lines = segments.map((seg) => seg.toString('utf8')).filter(Boolean);
          } else {
            const rawStdout = res.stdoutBase64 ? Buffer.from(res.stdout, 'base64').toString('utf8') : res.stdout;
            const sep = usedNullSep ? '\0' : '\n';
            let parts = rawStdout ? rawStdout.split(sep) : [];
            if (filesOnly && res.truncated === true && parts.length > 0 && !rawStdout.endsWith(sep)) {
              parts = parts.slice(0, -1);
            }
            lines = parts.filter(Boolean);
          }
          return {
            output: {
              ok: true,
              pattern,
              path: searchPath,
              matches: lines.slice(0, maxResults),
              truncated: lines.length > maxResults || res.truncated === true,
            },
          };
        }

        if (toolName === 'box_list_files') {
          const dirPath = String(args.path ?? '/workspace');
          const hidden = Boolean(args.hidden);
          return { output: await client.listFiles(dirPath, hidden) };
        }

        if (toolName === 'box_mkdir') {
          const dirPath = String(args.path ?? '');
          return { output: await client.mkdir(dirPath) };
        }

        if (toolName === 'box_screenshot') {
          const format = args.format === 'png' ? 'png' : 'jpeg';
          const quality =
            typeof args.quality === 'number' && Number.isFinite(args.quality)
              ? Math.min(100, Math.max(10, Math.round(args.quality)))
              : 80;
          const scale = typeof args.scale === 'number' && args.scale > 0 && args.scale <= 1 ? args.scale : 1;
          const shareToChat = args.shareToChat === true;
          const shot = await client.screenshot(format, quality, scale);
          const { att, ...fingerprint } = await saveScreenAttachment(
            runner, convId, userId, ['box'],
            `box-screenshot.${format === 'jpeg' ? 'jpg' : 'png'}`,
            shot,
            shareToChat ? 'Cloud computer screenshot' : undefined,
          );
          const hasLogical =
            typeof shot.logicalWidth === 'number' &&
            typeof shot.logicalHeight === 'number' &&
            shot.logicalWidth > 0 &&
            shot.logicalHeight > 0;
          const observationNote =
            hasLogical && (shot.logicalWidth !== shot.width || shot.logicalHeight !== shot.height)
              ? `Desktop screenshot (${shot.width}x${shot.height}px, logical coordinate space ${shot.logicalWidth}x${shot.logicalHeight}) — inspect directly with vision.`
              : `Desktop screenshot (${shot.width}x${shot.height}px) — inspect directly with vision; coordinates map to this image.`;
          return {
            output: {
              ...fingerprint,
              path: att.path,
              fileName: att.fileName,
              mimeType: att.mimeType,
              width: shot.width,
              height: shot.height,
              ...(hasLogical ? { logicalWidth: shot.logicalWidth, logicalHeight: shot.logicalHeight } : {}),
              ...(typeof shot.scaleFactor === 'number' ? { scaleFactor: shot.scaleFactor } : {}),
              sizeBytes: shot.bytes.length,
              attachedToVision: true,
              sharedToChat: shareToChat,
            },
            visionAttachments: [
              {
                path: att.path,
                mimeType: att.mimeType,
                width: shot.width,
                height: shot.height,
                sizeBytes: shot.bytes.length,
                observationNote,
              },
            ],
            ...(shareToChat ? { imageAttachment: att } : {}),
          };
        }

        if (toolName === 'box_gui_action') {
          if (runner.boxManager.getScreenSeat(boxAgentId) === 'user') {
            return {
              output: {
                error: 'Screen control is currently held by the user (screenSeat=user). Wait for handBackForeverBox before performing GUI actions.',
              },
              isError: true,
            };
          }
          return await runner.executeBoxGuiAction(client, args, convId, userId);
        }

        // box_request_takeover
        const status = await runner.boxManager.ensureBox(boxAgentId);
        if (status.mode === 'host' && !status.vncAvailable) {
          return {
            output: {
              ok: false,
              mode: 'host',
              vncAvailable: false,
              error:
                'Host Box mode is active without a VNC stream; configure ROKBOT_HOST_BOX_VNC_URL for interactive desktop takeover.',
            },
            isError: true,
          };
        }
        const reason = String(args.reason ?? 'User takeover requested');
        const boxId = `box-${convId}`;
        runner.boxManager.setHandoff(convId, {
          boxId,
          reason,
          vncUrl: status.vncUrl,
          requestedAtMs: Date.now(),
          active: true,
        });
        return {
          output: { ok: true, boxId, state: status.state, vncUrl: status.vncUrl, reason },
          handoffCard: { boxId, vncUrl: status.vncUrl, reason },
        };
      });
      if (outcome.missing) {
        return { output: { error: BOX_UNCONFIGURED_MSG }, isError: true };
      }
      return outcome.value;
    } catch (err) {
      return { output: { error: err instanceof Error ? err.message : String(err) }, isError: true };
    }
  }

  if (runner.isCuaToolName(toolName)) {
    if (!runner.cuaRelay) {
      return { output: { error: 'Computer control relay not configured' }, isError: true };
    }
    const rawAction = runner.normalizeCuaAction(toolName);
    const computerId = typeof args.computerId === 'string' && args.computerId.trim() ? args.computerId.trim() : 'local';
    const timeoutMs = typeof args.timeoutMs === 'number' ? args.timeoutMs : 15_000;
    const userRole = runner.db.getUserById(userId)?.role ?? 'member';
    const callerMeta = {
      userId,
      role: userRole,
      hostApproved: opts?.hostApproved === true,
      agentId,
      conversationAgentId: convId,
    };

    // Resolve target capability to translate native v2 tools cleanly for legacy desktops.
    const resolvedTarget =
      computerId === HOST_LOCAL_COMPUTER_ID
        ? runner.cuaRelay.getHostComputer()
        : runner.cuaRelay.resolveTargetComputer(computerId, userId, userRole);
    const supportsV2 =
      !resolvedTarget ||
      resolvedTarget.id === HOST_LOCAL_COMPUTER_ID ||
      resolvedTarget.capabilities.includes('cua-v2');
    const primaryDisplay =
      resolvedTarget?.displays?.find((d) => d.isPrimary) ?? resolvedTarget?.displays?.[0];

    let action = rawAction;
    let dispatchArgs: Record<string, unknown> = args;
    let extraUiTree: unknown;

    if (rawAction === 'computer_window') {
      const op = String(args.operation ?? 'list').trim().toLowerCase();
      action = mapComputerWindowOperation(op);
      dispatchArgs = { ...args };
    } else if (rawAction === 'computer_driver') {
      action = 'cua_driver_call';
      dispatchArgs = {
        tool: args.tool,
        args:
          args.args && typeof args.args === 'object' && !Array.isArray(args.args)
            ? args.args
            : {},
        ...(typeof args.stepSummary === 'string' && args.stepSummary.trim()
          ? { stepSummary: args.stepSummary.trim() }
          : {}),
        ...(args.safetyDecision ? { safetyDecision: args.safetyDecision } : {}),
        ...(typeof args.timeoutMs === 'number' ? { timeoutMs: args.timeoutMs } : {}),
      };
    } else if (rawAction === 'computer_displays') {
      action = 'cua_displays';
    } else if (rawAction === 'computer_permissions') {
      action = 'cua_permissions';
    } else if (rawAction === 'computer_observe') {
      if (supportsV2) {
        action = 'cua_observe';
      } else {
        action = 'cua_screenshot';
        if (args.includeUiTree === true) {
          const treeRes = await runner.cuaRelay.dispatchCommand(
            computerId,
            'cua_ui_tree',
            { maxDepth: args.maxDepth ?? 4, maxNodes: args.maxNodes ?? 120 },
            timeoutMs,
            callerMeta,
          );
          extraUiTree = treeRes;
        }
      }
    } else if (rawAction === 'computer_zoom') {
      action = supportsV2 ? 'cua_zoom' : 'cua_screenshot';
    } else if (rawAction === 'computer_act') {
      if (supportsV2) {
        action = 'cua_act';
      } else {
        const rawList = Array.isArray(args.actions)
          ? (args.actions as Record<string, unknown>[])
          : args.action
            ? [args]
            : [];
        if (rawList.length === 1) {
          const translated = translateNativeStepToLegacyCua(
            { ...rawList[0]!, coordinateSpace: rawList[0]!.coordinateSpace ?? args.coordinateSpace },
            primaryDisplay,
          );
          action = translated.tool;
          dispatchArgs = { ...translated.args, computerId };
        } else {
          action = 'cua_batch';
          dispatchArgs = {
            steps: rawList.map((st) =>
              translateNativeStepToLegacyCua(
                { ...st, coordinateSpace: st.coordinateSpace ?? args.coordinateSpace },
                primaryDisplay,
              ),
            ),
            displayId: args.displayId,
            format: args.format,
            quality: args.quality,
            stepSummary: args.stepSummary,
          };
        }
      }
    } else if (!supportsV2 && args.coordinateSpace === 'normalized' && primaryDisplay && typeof args.x === 'number' && typeof args.y === 'number') {
      const pt = resolveNormalizedCoordinates(args.x, args.y, 'normalized', primaryDisplay);
      dispatchArgs = { ...args, x: pt.x, y: pt.y, coordinateSpace: 'logical' };
    }

    // Only the local provider receives this out-of-band sink. Keep the buffer
    // until the scoped cache checks the attachment, including deletion races.
    let hostFrame: (HostScreenshotOutput & { digest: string }) | undefined;
    const result = await runner.cuaRelay.dispatchCommand(computerId, action, dispatchArgs, timeoutMs, {
      ...callerMeta,
      hostOptions: { signal: opts?.signal, onFrame: (frame) => { hostFrame = frame; } },
    });

    if (hostFrame || result.screenshotBase64) {
      const buf = hostFrame?.bytes ?? Buffer.from(result.screenshotBase64!, 'base64');
      const mime = result.mimeType ?? 'image/png';
      const ext = mime.includes('jpeg') ? 'jpg' : 'png';
      const shotWidth = result.width ?? 1280;
      const shotHeight = result.height ?? 800;
      const { screenshotBase64: _omit, dataUrl: _omitDataUrl, screenUnchanged: _driverHint, ...rest } =
        result as Record<string, unknown>;
      // Never trust hashes/hints from a paired driver or another viewer.
      const targetId = hostFrame ? HOST_LOCAL_COMPUTER_ID : resolvedTarget?.id ?? computerId;
      const { att, ...fingerprint } = await saveScreenAttachment(
        runner, convId, userId,
        ['cua', agentId, targetId, String(rest.displayId ?? args.displayId ?? ''), action === 'cua_zoom' ? 'zoom' : 'full'],
        `${action === 'cua_zoom' ? 'computer-zoom' : 'computer-screenshot'}.${ext}`,
        { bytes: buf, contentType: mime, width: shotWidth, height: shotHeight },
        `Computer control ${action} capture`,
        hostFrame?.digest,
      );
      const isExplicitShot =
        action === 'screenshot' ||
        action === 'cua_screenshot' ||
        action === 'cua_observe' ||
        rawAction === 'computer_observe';
      const shareToChat = isExplicitShot ? args.shareToChat !== false : args.shareToChat === true;
      const logicalW = typeof (rest as Record<string, unknown>).logicalWidth === 'number'
        ? ((rest as Record<string, unknown>).logicalWidth as number)
        : undefined;
      const logicalH = typeof (rest as Record<string, unknown>).logicalHeight === 'number'
        ? ((rest as Record<string, unknown>).logicalHeight as number)
        : undefined;
      const cropBounds = (rest as Record<string, unknown>).cropBounds as
        | { x: number; y: number; width: number; height: number }
        | undefined;
      const observationNote =
        action === 'cua_zoom' && cropBounds
          ? `Zoomed region (${cropBounds.x},${cropBounds.y} ${cropBounds.width}x${cropBounds.height}) upscaled to ${shotWidth}x${shotHeight}px. IMPORTANT: click coordinates still use FULL-SCREEN coordinates (${logicalW ?? shotWidth}x${logicalH ?? shotHeight} logical or 0–999 normalized).`
          : logicalW && logicalH && (logicalW !== shotWidth || logicalH !== shotHeight)
            ? `Computer ${action} screenshot (${shotWidth}x${shotHeight}px, logical space ${logicalW}x${logicalH} or normalized 0–999) — inspect directly with vision.`
            : `Computer ${action} screenshot (${shotWidth}x${shotHeight}px, logical or normalized 0–999 coordinates) — inspect directly with vision.`;
      return {
        output: {
          ...rest,
          ...fingerprint,
          ...(extraUiTree !== undefined ? { uiTree: extraUiTree } : {}),
          attachmentPath: att.path,
          attachedToVision: true,
          sharedToChat: shareToChat,
        },
        isError: !result.ok || (result as Record<string, unknown>).isError === true,
        visionAttachments: [
          {
            path: att.path,
            mimeType: att.mimeType,
            width: shotWidth,
            height: shotHeight,
            sizeBytes: att.sizeBytes,
            observationNote,
          },
        ],
        ...(shareToChat ? { imageAttachment: att } : {}),
      };
    }

    const { dataUrl: _dropDataUrl, ...cleanResult } = result as Record<string, unknown>;
    return {
      output: extraUiTree !== undefined ? { ...cleanResult, uiTree: extraUiTree } : cleanResult,
      isError: !result.ok || cleanResult.isError === true,
    };
  }

  return null;
}
