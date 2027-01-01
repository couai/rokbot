import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { HOST_LOCAL_COMPUTER_ID } from '../../box/host-cua-driver.js';
import type { HostScreenshotOutput } from '../../box/host-os-drivers.js';
import { assertNotProtectedHostPath, isSubPathOrSame } from '../../box/local/paths.js';
import { HostLocalBoxClient } from '../../box/host-local-box.js';
import { MAX_CHUNK_BYTES, withPathMutationLock, withPathMutationLocks } from '../../box/local/files.js';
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

const MAX_SEND_FILE_BYTES = 32 * 1024 * 1024;
const MAX_SEND_FILE_PAGES = 100;
const MAX_BOX_READ_CHUNK_BYTES = MAX_CHUNK_BYTES;
const FORBIDDEN_HIDDEN_SEG_RE = /^(?:\.env(?:\..*)?|\.ssh|\.aws|\.npmrc|\.vault-key|\.netrc|vault\.key|host\.db.*|host\.sqlite.*)$/i;
const FORBIDDEN_GREP_GLOB_RE = /(?:^|[\/,{*?!])(?:\.env|\.ssh|\.aws|\.npmrc|\.vault-key|\.netrc)(?:$|[\/,}*?.!])/i;
const BOX_GREP_EXCLUDE_FILES = ['.env*', '.npmrc', '.netrc', '.vault-key'];
const BOX_GREP_EXCLUDE_DIRS = ['.ssh', '.aws'];

export function hasForbiddenHiddenSegment(targetPath: string): boolean {
  const normalized = targetPath.replace(/\\/g, '/');
  return (
    normalized.split('/').some((seg) => FORBIDDEN_HIDDEN_SEG_RE.test(seg)) ||
    detectHostSecretScanCommand(`cat ${normalized}`).blocked
  );
}

function forbiddenHiddenPathResult(toolLabel: string): ToolExecutionResult {
  return {
    output: { error: `access to credential or forbidden path is blocked in ${toolLabel}` },
    isError: true,
  };
}

function isForbiddenBoxPath(rawPath: string, resolvedPath?: string): boolean {
  if (hasForbiddenHiddenSegment(rawPath)) return true;
  const lexical = path.posix.normalize(rawPath.replace(/\\/g, '/'));
  if (lexical !== rawPath && hasForbiddenHiddenSegment(lexical)) return true;
  if (resolvedPath && hasForbiddenHiddenSegment(resolvedPath)) return true;
  return false;
}

async function resolveAndCheckForbiddenBoxPath(
  rawPath: string,
  toolLabel: string,
  resolvePath?: (targetPath: string) => Promise<string>,
): Promise<{ ok: true; key: string } | { ok: false; result: ToolExecutionResult }> {
  if (isForbiddenBoxPath(rawPath)) {
    return { ok: false, result: forbiddenHiddenPathResult(toolLabel) };
  }
  const resolved = resolvePath ? await resolvePath(rawPath) : rawPath;
  if (isForbiddenBoxPath(rawPath, resolved)) {
    return { ok: false, result: forbiddenHiddenPathResult(toolLabel) };
  }
  return { ok: true, key: resolved };
}

function isForbiddenGrepGlob(glob: string): boolean {
  const normalized = glob.replace(/\\/g, '/');
  return (
    normalized.split('/').some((seg) => FORBIDDEN_HIDDEN_SEG_RE.test(seg)) ||
    FORBIDDEN_GREP_GLOB_RE.test(normalized) ||
    detectHostSecretScanCommand(`cat ${normalized}`).blocked
  );
}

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
          prepared = await hostClient.prepareExecAsync({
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
        const rawIntent =
          typeof args.intent === 'string' && args.intent.trim()
            ? args.intent.trim()
            : typeof args.stepSummary === 'string' && args.stepSummary.trim()
              ? args.stepSummary.trim()
              : undefined;
        const jobOptions = {
          agentId: convId,
          command: cmd,
          ...(rawIntent ? { intent: rawIntent } : {}),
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
    if (isForbiddenBoxPath(rawPath)) {
      return forbiddenHiddenPathResult(toolName);
    }
    const caption = typeof args.caption === 'string' ? args.caption.trim() : undefined;
    const requestedName =
      typeof args.fileName === 'string' && args.fileName.trim()
        ? path.basename(args.fileName.trim())
        : path.basename(rawPath) || 'attachment.bin';
    const safeName = requestedName.replace(/[^A-Za-z0-9._\-\u4e00-\u9fff]/g, '_') || 'attachment.bin';
    const mime = mimeForFilename(safeName);
    const inlineImagePreviewLimit = 32 * 1024 * 1024;
    opts?.signal?.throwIfAborted();
    const attDir = path.join(runner.db.agentsDir, convId, 'attachments');
    await fs.promises.mkdir(attDir, { recursive: true });
    const absPath = path.join(attDir, `${Date.now()}-${uuid().slice(0, 8)}-${safeName}`);
    let sizeBytes = 0;
    let fileSha256 = '';

    try {
      const agentStorageRoot = path.resolve(runner.db.agentsDir, convId);
      const realAgentStorageRoot = await fs.promises.realpath(agentStorageRoot).catch(() => agentStorageRoot);
      const agentsRoot = path.resolve(runner.db.agentsDir);
      const realAgentsRoot = await fs.promises.realpath(agentsRoot).catch(() => agentsRoot);
      const resolvedLocal = path.resolve(rawPath);
      if (isForbiddenBoxPath(rawPath, resolvedLocal)) {
        return forbiddenHiddenPathResult(toolName);
      }
      const inCurrentAgentStorage =
        resolvedLocal.startsWith(agentStorageRoot + path.sep) ||
        resolvedLocal.startsWith(realAgentStorageRoot + path.sep);
      const inAnyAgentStorage =
        resolvedLocal.startsWith(agentsRoot + path.sep) ||
        resolvedLocal.startsWith(realAgentsRoot + path.sep);
      const localLstat = inCurrentAgentStorage
        ? await fs.promises.lstat(resolvedLocal).catch(() => null)
        : null;
      if (inCurrentAgentStorage && localLstat) {
        if (localLstat.isSymbolicLink() || !localLstat.isFile()) {
          return { output: { error: 'symlinks and non-regular files are forbidden in send_file' }, isError: true };
        }
        if (localLstat.size > MAX_SEND_FILE_BYTES) {
          return {
            output: { error: `File exceeds maximum send_file size (${localLstat.size} bytes > ${MAX_SEND_FILE_BYTES} bytes)` },
            isError: true,
          };
        }
        const realLocal = await fs.promises.realpath(resolvedLocal);
        if (!realLocal.startsWith(realAgentStorageRoot + path.sep)) {
          return { output: { error: 'resolved path escapes current agent storage' }, isError: true };
        }
        if (isForbiddenBoxPath(rawPath, realLocal)) {
          return forbiddenHiddenPathResult(toolName);
        }
        opts?.signal?.throwIfAborted();
        const stat = await fs.promises.lstat(resolvedLocal);
        if (stat.isSymbolicLink() || !stat.isFile()) {
          return { output: { error: 'symlinks and non-regular files are forbidden in send_file' }, isError: true };
        }
        if (stat.size > MAX_SEND_FILE_BYTES) {
          return {
            output: { error: `File exceeds maximum send_file size (${stat.size} bytes > ${MAX_SEND_FILE_BYTES} bytes)` },
            isError: true,
          };
        }
        sizeBytes = stat.size;
        await fs.promises.copyFile(resolvedLocal, absPath);
        opts?.signal?.throwIfAborted();
        const hash = createHash('sha256');
        const buf = Buffer.allocUnsafe(1024 * 1024);
        const fh = await fs.promises.open(
          absPath,
          fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0),
        );
        let pos = 0;
        try {
          const opened = await fh.stat();
          if (!opened.isFile()) {
            return { output: { error: 'symlinks and non-regular files are forbidden in send_file' }, isError: true };
          }
          while (true) {
            opts?.signal?.throwIfAborted();
            const { bytesRead } = await fh.read(buf, 0, buf.length, pos);
            if (bytesRead <= 0) break;
            pos += bytesRead;
            if (pos > MAX_SEND_FILE_BYTES) {
              throw new Error(`File exceeds maximum send_file size (> ${MAX_SEND_FILE_BYTES} bytes)`);
            }
            hash.update(bytesRead === buf.length ? buf : buf.subarray(0, bytesRead));
          }
          sizeBytes = pos;
        } finally {
          await fh.close().catch(() => {});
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
          const resolvedBoxPath =
            client instanceof HostLocalBoxClient ? await client.resolvePathAsync(rawPath) : rawPath;
          if (isForbiddenBoxPath(rawPath, resolvedBoxPath)) {
            throw new Error(`access to credential or forbidden path is blocked in ${toolName}`);
          }
          const hash = createHash('sha256');
          const fh = await fs.promises.open(absPath, 'w');
          let offset = 0;
          let totalRead = 0;
          let pages = 0;
          try {
            while (true) {
              opts?.signal?.throwIfAborted();
              if (pages >= MAX_SEND_FILE_PAGES) {
                throw new Error(`Box file exceeds maximum send_file page limit (${MAX_SEND_FILE_PAGES} pages)`);
              }
              const res = await client.readFileChunk(rawPath, offset, 1048576);
              if (res.path && isForbiddenBoxPath(rawPath, res.path)) {
                throw new Error(`access to credential or forbidden path is blocked in ${toolName}`);
              }
              pages += 1;
              opts?.signal?.throwIfAborted();
              if (typeof res.size === 'number' && res.size > MAX_SEND_FILE_BYTES) {
                throw new Error(`Box file exceeds maximum send_file size (${res.size} bytes > ${MAX_SEND_FILE_BYTES} bytes)`);
              }
              const chunk = Buffer.from(res.data ?? '', 'base64');
              if (totalRead + chunk.length > MAX_SEND_FILE_BYTES) {
                throw new Error(`Box file exceeds maximum send_file size (> ${MAX_SEND_FILE_BYTES} bytes)`);
              }
              if (chunk.length > 0) {
                let written = 0;
                while (written < chunk.length) {
                  const { bytesWritten } = await fh.write(
                    chunk,
                    written,
                    chunk.length - written,
                    offset + written,
                  );
                  if (bytesWritten <= 0) {
                    throw new Error('Failed to write attachment chunk to disk');
                  }
                  written += bytesWritten;
                }
                hash.update(chunk);
                totalRead += chunk.length;
                offset += chunk.length;
              }
              if (res.eof || chunk.length === 0 || (res.size > 0 && offset >= res.size)) {
                break;
              }
              if (pages >= MAX_SEND_FILE_PAGES) {
                throw new Error(`Box file exceeds maximum send_file page limit (${MAX_SEND_FILE_PAGES} pages)`);
              }
            }
          } catch (err) {
            await fh.close().catch(() => {});
            await fs.promises.rm(absPath, { force: true }).catch(() => {});
            throw err;
          }
          await fh.close().catch(() => {});
          return { sizeBytes: totalRead, sha256: hash.digest('hex') };
        });
        if (readForSend.missing) {
          await fs.promises.rm(absPath, { force: true }).catch(() => {});
          return { output: { error: BOX_UNCONFIGURED_MSG }, isError: true };
        }
        sizeBytes = readForSend.value.sizeBytes;
        fileSha256 = readForSend.value.sha256;
      }

      if (mime.startsWith('image/') && sizeBytes <= inlineImagePreviewLimit) {
        const st = await fs.promises.stat(absPath);
        if (st.size <= inlineImagePreviewLimit) {
          const fileBuf = await fs.promises.readFile(absPath);
          await fs.promises.rm(absPath, { force: true }).catch(() => {});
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
      await fs.promises.rm(absPath, { force: true }).catch(() => {});
      if (opts?.signal?.aborted || (err instanceof Error && err.name === 'AbortError')) {
        throw err;
      }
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
        const resolveLocalMemo =
          client instanceof HostLocalBoxClient ? createMemoizedResolvePath(client) : null;
        const fileKey = async (name: string) =>
          resolveLocalMemo ? await resolveLocalMemo(name) : name;
        if (toolName === 'box_read_file') {
          opts?.signal?.throwIfAborted();
          const filePath = String(args.path ?? '');
          const pathCheck = await resolveAndCheckForbiddenBoxPath(filePath, 'box_read_file', fileKey);
          if (!pathCheck.ok) return pathCheck.result;
          const offset = typeof args.offset === 'number' && Number.isFinite(args.offset) ? Math.max(0, Math.floor(args.offset)) : 0;
          const rawLength = typeof args.length === 'number' && !Number.isNaN(args.length) ? Math.floor(args.length) : 1048576;
          const length = Math.max(1, Math.min(MAX_BOX_READ_CHUNK_BYTES, rawLength));
          const res = await client.readFileChunk(filePath, offset, length);
          if (res.path && isForbiddenBoxPath(filePath, res.path)) {
            return forbiddenHiddenPathResult('box_read_file');
          }
          const ext = path.extname(filePath).toLowerCase();
          const isImageExt = isBoxVisionImageExtension(ext);
          if (isImageExt && offset === 0 && res.size > 0 && res.size <= 20 * 1024 * 1024) {
            const chunks: Buffer[] = [Buffer.from(res.data, 'base64')];
            let curOffset = res.offset + chunks[0]!.length;
            let eof = res.eof;
            while (!eof && curOffset < res.size && curOffset < 20 * 1024 * 1024) {
              opts?.signal?.throwIfAborted();
              const next = await client.readFileChunk(filePath, curOffset, 1024 * 1024);
              if (next.path && isForbiddenBoxPath(filePath, next.path)) {
                return forbiddenHiddenPathResult('box_read_file');
              }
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
          const rawContent = Buffer.from(res.data, 'base64').toString('utf8');
          const { plaintexts } = getDecryptedEnvForAgent(runner.db, userId, boxAgentId);
          const content = scrubSecrets(rawContent, plaintexts);
          const partial = res.offset !== 0 || !res.eof;
          for (const key of new Set([pathCheck.key, res.path])) {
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
          const pathCheck = await resolveAndCheckForbiddenBoxPath(filePath, 'box_write_file', fileKey);
          if (!pathCheck.ok) return pathCheck.result;
          const key = pathCheck.key;
          return withPathMutationLock(`canon:${key}`, async (): Promise<ToolExecutionResult> => {
            const preState = await readCurrentFileState(client, filePath, 2 * 1024 * 1024);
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
          });
        }

        if (toolName === 'box_edit_file') {
          const filePath = String(args.path ?? '').trim();
          const oldString = String(args.oldString ?? '');
          const newString = String(args.newString ?? '');
          const replaceAll = args.replaceAll === true;
          const force = args.force === true;
          if (filePath && isForbiddenBoxPath(filePath)) {
            return forbiddenHiddenPathResult('box_edit_file');
          }
          if (!filePath || !oldString) {
            return { output: { error: 'path and non-empty oldString are required' }, isError: true };
          }
          const pathCheck = await resolveAndCheckForbiddenBoxPath(filePath, 'box_edit_file', fileKey);
          if (!pathCheck.ok) return pathCheck.result;
          const key = pathCheck.key;
          return withPathMutationLock(`canon:${key}`, async (): Promise<ToolExecutionResult> => {
            const readRes = await client.readFileChunk(filePath, 0, 4 * 1024 * 1024);
            if (!readRes.eof) {
              return {
                output: { error: `File exceeds 4 MiB edit limit (${readRes.size ?? 'unknown'} bytes): ${filePath}` },
                isError: true,
              };
            }
            const preBuf = Buffer.from(readRes.data, 'base64');
            const preSha = readRes.sha256 || sha256Buffer(preBuf);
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
          });
        }

        if (toolName === 'box_apply_patch') {
          const rawEdits = Array.isArray(args.edits) ? (args.edits as Array<Record<string, unknown>>) : [];
          if (rawEdits.length === 0) {
            return { output: { ok: false, error: 'edits must be a non-empty array' }, isError: true };
          }
          const lockKeys: string[] = [];
          for (let i = 0; i < rawEdits.length; i++) {
            const p = String(rawEdits[i]?.path ?? '').trim();
            if (!p) {
              return { output: { ok: false, error: `edits[${i}].path is required` }, isError: true };
            }
            const pathCheck = await resolveAndCheckForbiddenBoxPath(p, 'box_apply_patch', fileKey);
            if (!pathCheck.ok) return pathCheck.result;
            lockKeys.push(`canon:${pathCheck.key}`);
          }
          return withPathMutationLocks(lockKeys, async (): Promise<ToolExecutionResult> => {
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
            const key = await fileKey(filePath);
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
          });
        }

        if (toolName === 'box_glob') {
          opts?.signal?.throwIfAborted();
          const pattern = String(args.pattern ?? '').trim();
          const rawBasePath = String(args.path ?? '/workspace').trim() || '/workspace';
          if (pattern.split(/[\\/]+/).includes('..') || rawBasePath.split(/[\\/]+/).includes('..')) {
            return { output: { error: 'path traversal forbidden in box_glob' }, isError: true };
          }
          if (isForbiddenBoxPath(rawBasePath) || hasForbiddenHiddenSegment(pattern)) {
            return forbiddenHiddenPathResult('box_glob');
          }
          const isLocal = client instanceof HostLocalBoxClient;
          const basePath = isLocal
            ? await (resolveLocalMemo ? resolveLocalMemo(rawBasePath) : client.resolvePathAsync(rawBasePath))
            : rawBasePath;
          if (isForbiddenBoxPath(rawBasePath, basePath)) {
            return forbiddenHiddenPathResult('box_glob');
          }
          const maxResults =
            typeof args.maxResults === 'number' ? Math.max(1, Math.min(500, Math.floor(args.maxResults))) : 100;
          if (!pattern) return { output: { error: 'pattern is required' }, isError: true };

          if (isLocal) {
            const { matches, truncated } = await globLocalWorkspace(
              client,
              basePath,
              pattern,
              maxResults,
              opts?.signal,
            );
            opts?.signal?.throwIfAborted();
            return {
              output: { ok: true, path: basePath, pattern, matches, truncated },
            };
          }

          const py =
            'import sys, pathlib, json, re; r = pathlib.Path(sys.argv[1]).resolve(); pat = sys.argv[2]; lim = int(sys.argv[3]); ' +
            'skip = {".git", "node_modules", "dist", ".next"}; ' +
            'forb = re.compile(r"^(?:\\.env(?:\\..*)?|\\.ssh|\\.aws|\\.npmrc|\\.vault-key|\\.netrc|vault\\.key|host\\.db.*|host\\.sqlite.*)$", re.I); ' +
            'out = [];\n' +
            'for p in sorted(r.glob(pat)):\n' +
            '    rel_parts = p.relative_to(r).parts\n' +
            '    if any(part in skip for part in rel_parts[:-1]) or any(forb.match(part) for part in rel_parts):\n' +
            '        continue\n' +
            '    rp = p.resolve()\n' +
            '    if (rp == r or str(rp).startswith(str(r) + "/")) and not any(forb.match(part) for part in rp.parts):\n' +
            '        out.append(str(p))\n' +
            '    if len(out) >= lim:\n' +
            '        break\n' +
            'print(json.dumps(out))';
          const res = await client.exec({
            // A full page can still be complete. Probe for one extra match.
            cmd: ['python3', '-c', py, basePath, pattern, String(maxResults + 1)],
            timeoutMs: 15_000,
          }, opts?.signal);
          opts?.signal?.throwIfAborted();
          if (res.exitCode !== 0) {
            return { output: { error: res.stderr || res.stdout || 'box_glob failed' }, isError: true };
          }
          let matches: string[] = [];
          try {
            matches = JSON.parse(res.stdout.trim()) as string[];
          } catch {
            matches = res.stdout.split('\n').filter(Boolean).slice(0, maxResults + 1);
          }
          const filteredMatches = matches.filter((m) => !hasForbiddenHiddenSegment(m));
          return { output: {
            ok: true, path: basePath, pattern, matches: filteredMatches.slice(0, maxResults),
            truncated: filteredMatches.length > maxResults || res.truncated === true,
          } };
        }

        if (toolName === 'box_grep') {
          opts?.signal?.throwIfAborted();
          const pattern = String(args.pattern ?? '');
          const rawSearchPath = String(args.path ?? '/workspace').trim() || '/workspace';
          const glob = typeof args.glob === 'string' && args.glob.trim() ? args.glob.trim() : '';
          if (rawSearchPath.split(/[\\/]+/).includes('..') || glob.split(/[\\/]+/).includes('..')) {
            return { output: { error: 'path traversal forbidden in box_grep' }, isError: true };
          }
          if (hasForbiddenHiddenSegment(rawSearchPath) || (glob && isForbiddenGrepGlob(glob))) {
            return { output: { error: 'access to credential or forbidden path is blocked in box_grep' }, isError: true };
          }
          const isLocal = client instanceof HostLocalBoxClient;
          const searchPath = isLocal
            ? await (resolveLocalMemo ? resolveLocalMemo(rawSearchPath) : client.resolvePathAsync(rawSearchPath))
            : rawSearchPath;
          if (hasForbiddenHiddenSegment(searchPath)) {
            return { output: { error: 'access to credential or forbidden path is blocked in box_grep' }, isError: true };
          }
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
            // Keep --include before --exclude/--exclude-dir so broad globs like `*` cannot override secret exclusions on BSD grep.
            if (glob) cmd.push(`--include=${glob}`);
            for (const exclFile of BOX_GREP_EXCLUDE_FILES) {
              cmd.push(`--exclude=${exclFile}`);
            }
            for (const exclDir of BOX_GREP_EXCLUDE_DIRS) {
              cmd.push(`--exclude-dir=${exclDir}`);
            }
            if (isLocal) {
              for (const skipDir of BOX_GLOB_SKIP_DIRS) {
                cmd.push(`--exclude-dir=${skipDir}`);
              }
            }
            cmd.push('--', pattern, searchPath);
            return cmd;
          };
          const secretCheck = detectHostSecretScanCommand(buildCmd(false).join(' '));
          if (secretCheck.blocked) {
            return {
              output: { ok: false, blocked: true, error: secretCheck.reason },
              isError: true,
            };
          }
          const { plaintexts } = getDecryptedEnvForAgent(runner.db, userId, boxAgentId);
          const safety = isLocal ? analyzeLocalGrepRegexSafety(pattern) : null;
          if (isLocal) {
            const localOutcome = await grepLocalWorkspace(client, {
              pattern,
              searchPath,
              glob,
              filesOnly,
              caseInsensitive,
              contextLines,
              maxResults,
              plaintexts,
              signal: opts?.signal,
            });
            if (localOutcome.status === 'error') {
              return { output: { error: localOutcome.error }, isError: true };
            }
            if (localOutcome.status === 'ok') {
              return {
                output: {
                  ok: true,
                  pattern,
                  path: searchPath,
                  matches: localOutcome.matches,
                  truncated: localOutcome.truncated,
                },
              };
            }
            // localOutcome.status === 'fallback': fall through to client.exec for unsupported regex/glob syntax
            // or worker unavailability. Non-safeLinear regexes must never fall back to main-thread JS evaluation.
          }
          opts?.signal?.throwIfAborted();
          let usedNullSep = filesOnly;
          let res: Awaited<ReturnType<typeof client.exec>> | null = null;
          let execErr: unknown = null;
          try {
            res = await client.exec({ cmd: buildCmd(usedNullSep), timeoutMs: 15_000 }, opts?.signal);
            if (filesOnly && res.exitCode >= 2) {
              opts?.signal?.throwIfAborted();
              usedNullSep = false;
              res = await client.exec({ cmd: buildCmd(false), timeoutMs: 15_000 }, opts?.signal);
            }
          } catch (err) {
            execErr = err;
          }
          if (execErr !== null) {
            if (opts?.signal?.aborted || (execErr instanceof Error && execErr.name === 'AbortError')) {
              throw execErr;
            }
            if (isLocal) {
              const errMsg = execErr instanceof Error ? execErr.message : String(execErr);
              const detail = safety && !safety.safeLinear
                ? `box_grep refused unsafe main-thread regex fallback after worker/grep failure: ${errMsg}`
                : errMsg;
              return { output: { error: scrubSecrets(detail, plaintexts) }, isError: true };
            }
            throw execErr;
          }
          if (!res || (res.exitCode !== 0 && res.exitCode !== 1)) {
            const rawStderr = res?.stderrBase64 ? Buffer.from(res.stderr, 'base64').toString('utf8') : (res?.stderr ?? '');
            const rawStdout = res?.stdoutBase64 ? Buffer.from(res.stdout, 'base64').toString('utf8') : (res?.stdout ?? '');
            return { output: { error: scrubSecrets(rawStderr || rawStdout || 'box_grep failed', plaintexts) }, isError: true };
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
          const filteredLines = lines.filter((line) => {
            if (filesOnly) return !hasForbiddenHiddenSegment(line);
            const match = /^(.*?)(?::\d+:|-\d+-)/.exec(line);
            return !match?.[1] || !hasForbiddenHiddenSegment(match[1]);
          });
          const scrubbedMatches = filteredLines
            .slice(0, maxResults)
            .map((line) => scrubSecrets(line, plaintexts));
          return {
            output: {
              ok: true,
              pattern,
              path: searchPath,
              matches: scrubbedMatches,
              truncated: filteredLines.length > maxResults || res.truncated === true,
            },
          };
        }

        if (toolName === 'box_list_files') {
          opts?.signal?.throwIfAborted();
          const dirPath = String(args.path ?? '/workspace');
          const pathCheck = await resolveAndCheckForbiddenBoxPath(dirPath, 'box_list_files', fileKey);
          if (!pathCheck.ok) return pathCheck.result;
          const hidden = Boolean(args.hidden);
          const listed = await client.listFiles(dirPath, hidden);
          opts?.signal?.throwIfAborted();
          const returnedPath = typeof listed?.path === 'string' ? listed.path : undefined;
          if (returnedPath && isForbiddenBoxPath(dirPath, returnedPath)) {
            return forbiddenHiddenPathResult('box_list_files');
          }
          if (listed && Array.isArray(listed.entries)) {
            const filteredEntries = listed.entries.filter((entry) => {
              if (!entry || typeof entry !== 'object') return true;
              const name = (entry as { name?: unknown }).name;
              return typeof name !== 'string' || !hasForbiddenHiddenSegment(name);
            });
            return { output: { ...listed, entries: filteredEntries } };
          }
          return { output: listed };
        }

        if (toolName === 'box_mkdir') {
          opts?.signal?.throwIfAborted();
          const dirPath = String(args.path ?? '');
          const pathCheck = await resolveAndCheckForbiddenBoxPath(dirPath, 'box_mkdir', fileKey);
          if (!pathCheck.ok) return pathCheck.result;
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
      if (opts?.signal?.aborted || (err instanceof Error && err.name === 'AbortError')) {
        throw err;
      }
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

function createMemoizedResolvePath(client: HostLocalBoxClient): (targetPath: string) => Promise<string> {
  const cache = new Map<string, Promise<string>>();
  return (targetPath: string) => {
    let pending = cache.get(targetPath);
    if (!pending) {
      pending =
        typeof client.resolvePathAsync === 'function'
          ? client.resolvePathAsync(targetPath)
          : Promise.resolve().then(() => client.resolvePath(targetPath));
      pending.catch(() => {});
      cache.set(targetPath, pending);
    }
    return pending;
  };
}

const BOX_GLOB_SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', '.next']);

function globPatternToRegExp(glob: string): RegExp {
  let out = '^';
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i]!;
    if (ch === '*') {
      if (glob[i + 1] === '*') {
        if (glob[i + 2] === '/') {
          out += '(?:[^/]+/)*';
          i += 2;
        } else {
          out += '.*';
          i += 1;
        }
      } else {
        out += '[^/]*';
      }
    } else if (ch === '?') {
      out += '[^/]';
    } else if (ch === '[') {
      const closeIdx = glob.indexOf(']', i + 1);
      const slashIdx = glob.indexOf('/', i + 1);
      if (closeIdx > i + 1 && (slashIdx === -1 || closeIdx < slashIdx)) {
        let body = glob.slice(i + 1, closeIdx);
        if (body.startsWith('!')) {
          body = `^${body.slice(1)}`;
        }
        out += `[${body.replace(/\\/g, '\\\\')}]`;
        i = closeIdx;
      } else {
        out += '\\[';
      }
    } else {
      out += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }
  }
  out += '$';
  return new RegExp(out, 'u');
}

async function globLocalWorkspace(
  client: HostLocalBoxClient,
  basePath: string,
  pattern: string,
  maxResults: number,
  signal?: AbortSignal,
): Promise<{ matches: string[]; truncated: boolean }> {
  const dirsOnly = pattern.endsWith('/');
  const normPattern = pattern.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  if (!normPattern) {
    return { matches: [], truncated: false };
  }

  const baseStat = await fs.promises.stat(basePath).catch(() => null);
  if (!baseStat?.isDirectory()) {
    return { matches: [], truncated: false };
  }
  const baseReal = await fs.promises.realpath(basePath).catch(() => basePath);

  const parts = normPattern.split('/');
  const firstDoubleStar = parts.findIndex((p) => p.includes('**'));
  const maxDepth = firstDoubleStar >= 0 ? Infinity : parts.length;
  const prefixParts = firstDoubleStar >= 0 ? parts.slice(0, firstDoubleStar) : parts.slice(0, -1);
  const segmentRes = prefixParts.map(globPatternToRegExp);
  const re = globPatternToRegExp(normPattern);

  const matches: string[] = [];
  const visitedRealDirs = new Set<string>([baseReal]);
  const resolvePathMemo = createMemoizedResolvePath(client);
  let visitedDirs = 0;

  const walk = async (dirAbs: string, dirReal: string, dirRel: string, depth: number): Promise<void> => {
    signal?.throwIfAborted();
    if (matches.length > maxResults) return;
    visitedDirs += 1;
    if (visitedDirs % 32 === 0) {
      await new Promise<void>((r) => setImmediate(r));
      signal?.throwIfAborted();
      if (matches.length > maxResults) return;
    }

    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(dirAbs, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

    for (const entry of entries) {
      signal?.throwIfAborted();
      if (matches.length > maxResults) break;
      if (FORBIDDEN_HIDDEN_SEG_RE.test(entry.name)) continue;
      const fullAbs = path.join(dirAbs, entry.name);
      const childRel = dirRel ? `${dirRel}/${entry.name}` : entry.name;

      let isDir = false;
      let childRealDir: string | undefined;

      if (entry.isSymbolicLink()) {
        let realTarget: string;
        let targetStat: fs.Stats;
        try {
          realTarget = await fs.promises.realpath(fullAbs);
          targetStat = await fs.promises.stat(realTarget);
        } catch {
          continue;
        }
        if (!isSubPathOrSame(realTarget, baseReal) || hasForbiddenHiddenSegment(realTarget)) {
          continue;
        }
        try {
          await resolvePathMemo(fullAbs);
        } catch {
          continue;
        }
        isDir = targetStat.isDirectory();
        if (isDir) {
          if (BOX_GLOB_SKIP_DIRS.has(entry.name)) continue;
          childRealDir = realTarget;
        }
        if (re.test(childRel) && (!dirsOnly || isDir)) {
          matches.push(fullAbs);
          if (matches.length > maxResults) break;
        }
      } else {
        isDir = entry.isDirectory();
        if (isDir && BOX_GLOB_SKIP_DIRS.has(entry.name)) {
          continue;
        }
        if (isDir) {
          childRealDir = path.join(dirReal, entry.name);
        }
        if (re.test(childRel) && (!dirsOnly || isDir)) {
          try {
            await resolvePathMemo(fullAbs);
            matches.push(fullAbs);
            if (matches.length > maxResults) break;
          } catch {
            // Skip protected or forbidden paths
          }
        }
      }

      if (isDir && depth + 1 < maxDepth && childRealDir) {
        if (depth < segmentRes.length && !segmentRes[depth]!.test(entry.name)) {
          continue;
        }
        if (visitedRealDirs.has(childRealDir)) {
          continue;
        }
        if (!entry.isSymbolicLink()) {
          try {
            await resolvePathMemo(fullAbs);
          } catch {
            continue;
          }
        }
        visitedRealDirs.add(childRealDir);
        await walk(fullAbs, childRealDir, childRel, depth + 1);
      }
    }
  };

  await walk(basePath, baseReal, '', 0);
  const filteredMatches = matches.filter((m) => !hasForbiddenHiddenSegment(m));
  const truncated = filteredMatches.length > maxResults;
  const sliced = filteredMatches.slice(0, maxResults).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return { matches: sliced, truncated };
}

const MAX_LOCAL_GREP_FILE_BYTES = 8 * 1024 * 1024;
const LOCAL_GREP_FILE_BATCH_SIZE = 8;
const BOX_GREP_SKIP_DIRS = new Set([...BOX_GLOB_SKIP_DIRS, ...BOX_GREP_EXCLUDE_DIRS]);
const BOX_GREP_EXCLUDE_FILE_RES = BOX_GREP_EXCLUDE_FILES.map(globPatternToRegExp);

interface GitIgnoreRule {
  negated: boolean;
  dirOnly: boolean;
  matchFullRel: boolean;
  baseRel: string;
  ancestorPrefix?: string;
  regex: RegExp;
}

function expandSimpleGlobBraces(glob: string): string[] | null {
  const openIdx = glob.indexOf('{');
  if (openIdx === -1) return [glob];
  const closeIdx = glob.indexOf('}', openIdx + 1);
  if (closeIdx === -1) return null;
  // Fall back to external grep for multiple/nested brace groups or extglobs.
  if (glob.indexOf('{', openIdx + 1) !== -1 || glob.indexOf('}', closeIdx + 1) !== -1) {
    return null;
  }
  const prefix = glob.slice(0, openIdx);
  const suffix = glob.slice(closeIdx + 1);
  const body = glob.slice(openIdx + 1, closeIdx);
  const alts = body.split(',');
  if (alts.length === 0 || alts.some((a) => a.length === 0)) return null;
  return alts.map((alt) => `${prefix}${alt}${suffix}`);
}

function compileGrepGlobFilter(
  glob: string,
): ((relPath: string, fileName: string) => boolean) | null {
  if (!glob) return () => true;
  if (glob.includes('\\') || /[@+?!*]\(/.test(glob)) return null;
  const expanded = expandSimpleGlobBraces(glob);
  if (!expanded) return null;
  const matchers = expanded.map((rawPat) => {
    const norm = rawPat.replace(/\\/g, '/').replace(/^\.\//, '');
    const matchPath = norm.includes('/');
    const re = globPatternToRegExp(norm);
    return (relPath: string, fileName: string) => re.test(matchPath ? relPath : fileName);
  });
  return (relPath: string, fileName: string) => matchers.some((fn) => fn(relPath, fileName));
}

const LOCAL_GREP_WORKER_TIMEOUT_MS = 2_000;

const LOCAL_GREP_WORKER_CODE = `'use strict';
const fs = require('node:fs');
const { parentPort, workerData } = require('node:worker_threads');
const regex = new RegExp(workerData.pattern, workerData.flags);
const filesOnly = workerData.filesOnly === true;
const ctx = Number(workerData.contextLines) || 0;
const maxFileBytes = Number(workerData.maxFileBytes) || (8 * 1024 * 1024);
const noFollow = fs.constants.O_NOFOLLOW || 0;

async function grepOne(filePath, remainingBudget) {
  if (remainingBudget <= 0) return [];
  let fh;
  try {
    fh = await fs.promises.open(filePath, fs.constants.O_RDONLY | noFollow);
    const st = await fh.stat();
    if (!st.isFile() || st.size === 0 || st.size > maxFileBytes) return [];
    const buf = await fh.readFile();
    const probeLen = Math.min(buf.length, 8192);
    if (buf.subarray(0, probeLen).includes(0)) return [];
    const text = buf.toString('utf8');
    const lines = text.split('\\n');
    if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
    if (filesOnly) {
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i].endsWith('\\r') ? lines[i].slice(0, -1) : lines[i];
        if (regex.test(line)) return [filePath];
      }
      return [];
    }
    const out = [];
    if (ctx === 0) {
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i].endsWith('\\r') ? lines[i].slice(0, -1) : lines[i];
        if (regex.test(line)) {
          out.push(filePath + ':' + (i + 1) + ':' + line);
          if (out.length >= remainingBudget) break;
        }
      }
      return out;
    }
    let lastEmitted = -1;
    let pendingAfterUntil = -1;
    for (let i = 0; i < lines.length && out.length < remainingBudget; i++) {
      const line = lines[i].endsWith('\\r') ? lines[i].slice(0, -1) : lines[i];
      if (regex.test(line)) {
        const beforeStart = Math.max(lastEmitted + 1, i - ctx);
        for (let b = beforeStart; b < i && out.length < remainingBudget; b++) {
          const bLine = lines[b].endsWith('\\r') ? lines[b].slice(0, -1) : lines[b];
          out.push(filePath + '-' + (b + 1) + '-' + bLine);
          lastEmitted = b;
        }
        if (out.length < remainingBudget) {
          out.push(filePath + ':' + (i + 1) + ':' + line);
          lastEmitted = i;
        }
        pendingAfterUntil = Math.min(lines.length - 1, i + ctx);
      } else if (i <= pendingAfterUntil) {
        if (i > lastEmitted) {
          out.push(filePath + '-' + (i + 1) + '-' + line);
          lastEmitted = i;
        }
      }
    }
    return out;
  } catch {
    return [];
  } finally {
    if (fh) await fh.close().catch(() => {});
  }
}

parentPort.on('message', async (msg) => {
  try {
    const results = [];
    let budget = msg.remainingBudget;
    for (const filePath of msg.filePaths) {
      if (budget <= 0) {
        results.push([]);
        continue;
      }
      const fileMatches = await grepOne(filePath, budget);
      results.push(fileMatches);
      budget -= fileMatches.length;
    }
    parentPort.postMessage({ id: msg.id, ok: true, results });
  } catch (err) {
    parentPort.postMessage({ id: msg.id, ok: false, error: err && err.message ? err.message : String(err) });
  }
});
`;

/**
 * Classifies whether a JS regex pattern is trivially safe to evaluate on the main thread
 * without catastrophic backtracking risk. Patterns with nested quantifiers, quantified
 * alternations, multiple unbounded quantifiers, backreferences, or lookarounds are
 * isolated in a time-bounded worker thread.
 */
interface FirstCharMask {
  words: [number, number, number, number];
  nonAscii: Set<string>;
  hasNonAsciiWs: boolean;
}

function createFirstCharMask(): FirstCharMask {
  return { words: [0, 0, 0, 0], nonAscii: new Set<string>(), hasNonAsciiWs: false };
}

function addCharToMask(mask: FirstCharMask, ch: string): void {
  const code = ch.charCodeAt(0);
  if (code < 128) {
    mask.words[code >>> 5]! |= 1 << (code & 31);
    const lower = ch.toLowerCase();
    const upper = ch.toUpperCase();
    if (lower !== ch) {
      const lc = lower.charCodeAt(0);
      if (lc < 128) mask.words[lc >>> 5]! |= 1 << (lc & 31);
    }
    if (upper !== ch) {
      const uc = upper.charCodeAt(0);
      if (uc < 128) mask.words[uc >>> 5]! |= 1 << (uc & 31);
    }
    return;
  }
  mask.nonAscii.add(ch.toLowerCase());
}

function addAsciiRangeToMask(mask: FirstCharMask, startCode: number, endCode: number): void {
  for (let c = startCode; c <= endCode; c++) {
    addCharToMask(mask, String.fromCharCode(c));
  }
}

function addEscapeClassToMask(mask: FirstCharMask, esc: string): boolean {
  if (esc === 'd') {
    addAsciiRangeToMask(mask, 48, 57);
    return true;
  }
  if (esc === 'w') {
    addAsciiRangeToMask(mask, 48, 57);
    addAsciiRangeToMask(mask, 65, 90);
    addAsciiRangeToMask(mask, 97, 122);
    addCharToMask(mask, '_');
    return true;
  }
  if (esc === 's') {
    for (const ws of [' ', '\t', '\n', '\r', '\f', '\v']) addCharToMask(mask, ws);
    mask.hasNonAsciiWs = true;
    return true;
  }
  if (
    esc === 'D' ||
    esc === 'W' ||
    esc === 'S' ||
    esc === 'b' ||
    esc === 'B' ||
    esc === 'x' ||
    esc === 'u' ||
    esc === 'c' ||
    esc === 'p' ||
    esc === 'P' ||
    /^[1-9k]$/.test(esc)
  ) {
    return false;
  }
  if (esc === 't') addCharToMask(mask, '\t');
  else if (esc === 'n') addCharToMask(mask, '\n');
  else if (esc === 'r') addCharToMask(mask, '\r');
  else if (esc === 'f') addCharToMask(mask, '\f');
  else if (esc === 'v') addCharToMask(mask, '\v');
  else if (esc === '0') addCharToMask(mask, '\0');
  else addCharToMask(mask, esc);
  return true;
}

function parseCharClassFirstMask(inner: string): FirstCharMask | null {
  if (!inner || inner.startsWith('^')) return null;
  const mask = createFirstCharMask();
  const tokens: Array<{ code: number | null; esc?: string }> = [];
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!;
    if (ch === '\\') {
      i += 1;
      if (i >= inner.length) return null;
      const esc = inner[i]!;
      if (esc === 'd' || esc === 'w' || esc === 's') {
        tokens.push({ code: null, esc });
      } else if (
        esc === 'D' ||
        esc === 'W' ||
        esc === 'S' ||
        esc === 'x' ||
        esc === 'u' ||
        esc === 'c' ||
        esc === 'p' ||
        esc === 'P'
      ) {
        return null;
      } else {
        const mapped =
          esc === 't'
            ? '\t'
            : esc === 'n'
              ? '\n'
              : esc === 'r'
                ? '\r'
                : esc === 'f'
                  ? '\f'
                  : esc === 'v'
                    ? '\v'
                    : esc === '0'
                      ? '\0'
                      : esc;
        tokens.push({ code: mapped.charCodeAt(0) });
      }
    } else {
      tokens.push({ code: ch.charCodeAt(0) });
    }
  }
  for (let i = 0; i < tokens.length; i++) {
    const cur = tokens[i]!;
    if (cur.esc) {
      if (!addEscapeClassToMask(mask, cur.esc)) return null;
      continue;
    }
    if (
      i + 2 < tokens.length &&
      tokens[i + 1]!.code === 45 &&
      !tokens[i + 1]!.esc &&
      tokens[i + 2]!.code !== null
    ) {
      const startCode = cur.code!;
      const endCode = tokens[i + 2]!.code!;
      if (startCode > endCode || endCode >= 128) return null;
      addAsciiRangeToMask(mask, startCode, endCode);
      i += 2;
      continue;
    }
    if (cur.code !== null) {
      addCharToMask(mask, String.fromCharCode(cur.code));
    }
  }
  return mask;
}

function masksOverlap(a: FirstCharMask, b: FirstCharMask): boolean {
  for (let w = 0; w < 4; w++) {
    if ((a.words[w]! & b.words[w]!) !== 0) return true;
  }
  if (a.hasNonAsciiWs && b.hasNonAsciiWs) return true;
  if ((a.hasNonAsciiWs && b.nonAscii.size > 0) || (b.hasNonAsciiWs && a.nonAscii.size > 0)) return true;
  for (const ch of a.nonAscii) {
    if (b.nonAscii.has(ch)) return true;
  }
  return false;
}

function mergeMaskInto(target: FirstCharMask, src: FirstCharMask): void {
  for (let w = 0; w < 4; w++) {
    target.words[w]! |= src.words[w]!;
  }
  if (src.hasNonAsciiWs) target.hasNonAsciiWs = true;
  for (const ch of src.nonAscii) {
    target.nonAscii.add(ch);
  }
}

interface GrepGroupState {
  hasQuantifier: boolean;
  hasAlternation: boolean;
  hasNestedGroup: boolean;
  hasEmptyBranch: boolean;
  hasAmbiguousAlternation: boolean;
  currentBranchNonEmpty: boolean;
  currentBranchFirstSet: boolean;
  accumulatedFirstMask: FirstCharMask;
}

export function analyzeLocalGrepRegexSafety(pattern: string): {
  safeLinear: boolean;
  catastrophicNested: boolean;
} {
  let safeLinear = true;
  let catastrophicNested = false;
  let inCharClass = false;
  let charClassStart = -1;
  let escaped = false;
  let unboundedCount = 0;
  const groupStack: GrepGroupState[] = [];
  let lastClosedGroup: GrepGroupState | null = null;
  let lastWasGroupClose = false;

  const recordBranchFirstAtom = (group: GrepGroupState, mask: FirstCharMask | null) => {
    if (group.currentBranchFirstSet) return;
    group.currentBranchFirstSet = true;
    if (!mask) {
      group.hasAmbiguousAlternation = true;
      return;
    }
    if (masksOverlap(group.accumulatedFirstMask, mask)) {
      group.hasAmbiguousAlternation = true;
      return;
    }
    mergeMaskInto(group.accumulatedFirstMask, mask);
  };

  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    const top = groupStack.length > 0 ? groupStack[groupStack.length - 1]! : null;
    if (escaped) {
      if (!inCharClass) {
        if (/^[1-9k]$/.test(ch)) {
          safeLinear = false;
        }
        if (top) {
          if (ch !== 'b' && ch !== 'B') {
            top.currentBranchNonEmpty = true;
          }
          if (!top.currentBranchFirstSet) {
            const mask = createFirstCharMask();
            recordBranchFirstAtom(top, addEscapeClassToMask(mask, ch) ? mask : null);
          }
        }
      }
      escaped = false;
      lastWasGroupClose = false;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      lastWasGroupClose = false;
      continue;
    }
    if (inCharClass) {
      if (ch === ']') {
        inCharClass = false;
        if (top) {
          top.currentBranchNonEmpty = true;
          if (!top.currentBranchFirstSet) {
            const inner = pattern.slice(charClassStart + 1, i);
            recordBranchFirstAtom(top, parseCharClassFirstMask(inner));
          }
        }
      }
      lastWasGroupClose = false;
      continue;
    }
    if (ch === '[') {
      inCharClass = true;
      charClassStart = i;
      lastWasGroupClose = false;
      continue;
    }
    if (ch === '(') {
      const group: GrepGroupState = {
        hasQuantifier: false,
        hasAlternation: false,
        hasNestedGroup: false,
        hasEmptyBranch: false,
        hasAmbiguousAlternation: false,
        currentBranchNonEmpty: false,
        currentBranchFirstSet: false,
        accumulatedFirstMask: createFirstCharMask(),
      };
      groupStack.push(group);
      if (pattern[i + 1] === '?') {
        const next = pattern[i + 2];
        const next2 = pattern[i + 3];
        if (next === '=' || next === '!' || (next === '<' && (next2 === '=' || next2 === '!'))) {
          safeLinear = false;
          group.hasAmbiguousAlternation = true;
          i += next === '<' ? 3 : 2;
        } else if (next === ':') {
          i += 2;
        } else if (next === '<') {
          const gtIdx = pattern.indexOf('>', i + 3);
          if (gtIdx > i + 3 && !/[()[\]\\]/.test(pattern.slice(i + 3, gtIdx))) {
            i = gtIdx;
          } else {
            group.hasAmbiguousAlternation = true;
            i += 1;
          }
        } else {
          group.hasAmbiguousAlternation = true;
          i += 1;
        }
      }
      lastWasGroupClose = false;
      continue;
    }
    if (ch === ')') {
      lastClosedGroup = groupStack.pop() ?? null;
      if (lastClosedGroup) {
        if (lastClosedGroup.hasAlternation && !lastClosedGroup.currentBranchNonEmpty) {
          lastClosedGroup.hasEmptyBranch = true;
        }
        if (groupStack.length > 0) {
          const parent = groupStack[groupStack.length - 1]!;
          parent.hasNestedGroup = true;
          parent.currentBranchNonEmpty = true;
          if (!parent.currentBranchFirstSet) {
            recordBranchFirstAtom(parent, null);
          }
          if (lastClosedGroup.hasQuantifier) parent.hasQuantifier = true;
          if (lastClosedGroup.hasAlternation) parent.hasAlternation = true;
          if (lastClosedGroup.hasEmptyBranch) parent.hasEmptyBranch = true;
          if (lastClosedGroup.hasAmbiguousAlternation) parent.hasAmbiguousAlternation = true;
        }
      }
      lastWasGroupClose = true;
      continue;
    }
    if (ch === '|') {
      if (top) {
        top.hasAlternation = true;
        if (!top.currentBranchNonEmpty) {
          top.hasEmptyBranch = true;
        }
        top.currentBranchNonEmpty = false;
        top.currentBranchFirstSet = false;
      }
      lastWasGroupClose = false;
      continue;
    }

    let isQuantifier = false;
    let isUnbounded = false;
    let isMulti = false;
    if (ch === '+' || ch === '*' || ch === '?') {
      isQuantifier = true;
      isUnbounded = ch === '+' || ch === '*';
      isMulti = ch !== '?';
    } else if (ch === '{') {
      const m = /^\{(\d+)(?:,(\d*))?\}/.exec(pattern.slice(i));
      if (m) {
        isQuantifier = true;
        const min = Number(m[1]);
        const hasComma = m[2] !== undefined;
        const maxStr = m[2] ?? '';
        isUnbounded = hasComma && maxStr === '';
        isMulti = isUnbounded || (hasComma ? Number(maxStr) > 1 : min > 1);
        i += m[0].length - 1;
      }
    }

    if (isQuantifier) {
      if (pattern[i + 1] === '?' || pattern[i + 1] === '+') {
        i += 1;
      }
      if (lastWasGroupClose && lastClosedGroup) {
        const riskyGroup =
          lastClosedGroup.hasQuantifier ||
          lastClosedGroup.hasNestedGroup ||
          (lastClosedGroup.hasAlternation &&
            (lastClosedGroup.hasEmptyBranch || lastClosedGroup.hasAmbiguousAlternation));
        if (riskyGroup && isMulti) {
          catastrophicNested = true;
          safeLinear = false;
        }
        if (top) {
          top.hasQuantifier = true;
        }
      } else if (top) {
        top.hasQuantifier = true;
      }
      if (isUnbounded) {
        unboundedCount += 1;
        if (unboundedCount >= 2) {
          safeLinear = false;
        }
      }
      lastWasGroupClose = false;
      continue;
    }
    if (top) {
      if (ch === '^' || ch === '$') {
        if (!top.currentBranchFirstSet) {
          recordBranchFirstAtom(top, null);
        }
      } else if (ch === '.') {
        top.currentBranchNonEmpty = true;
        if (!top.currentBranchFirstSet) {
          recordBranchFirstAtom(top, null);
        }
      } else {
        top.currentBranchNonEmpty = true;
        if (!top.currentBranchFirstSet) {
          const mask = createFirstCharMask();
          addCharToMask(mask, ch);
          recordBranchFirstAtom(top, mask);
        }
      }
    }
    lastWasGroupClose = false;
  }

  return { safeLinear, catastrophicNested };
}

class LocalGrepWorkerError extends Error {
  constructor(
    message: string,
    readonly kind: 'timeout' | 'aborted' | 'runtime',
  ) {
    super(message);
    this.name = 'LocalGrepWorkerError';
  }
}

interface LocalGrepWorkerMatcher {
  grepBatch(filePaths: readonly string[], remainingBudget: number): Promise<string[][]>;
  close(): Promise<void>;
}

function createLocalGrepWorkerMatcher(opts: {
  pattern: string;
  flags: string;
  filesOnly: boolean;
  contextLines: number;
  signal?: AbortSignal;
}): LocalGrepWorkerMatcher | null {
  let worker: Worker;
  try {
    worker = new Worker(LOCAL_GREP_WORKER_CODE, {
      eval: true,
      workerData: {
        pattern: opts.pattern,
        flags: opts.flags,
        filesOnly: opts.filesOnly,
        contextLines: opts.contextLines,
        maxFileBytes: MAX_LOCAL_GREP_FILE_BYTES,
      },
    });
  } catch {
    return null;
  }

  let nextId = 1;
  let closed = false;
  let fatalError: LocalGrepWorkerError | null = null;
  const pending = new Map<
    number,
    { resolve: (results: string[][]) => void; reject: (err: Error) => void }
  >();

  let timer: NodeJS.Timeout | null = null;
  const clearBatchTimer = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  };
  const armBatchTimer = () => {
    clearBatchTimer();
    timer = setTimeout(() => {
      failAll(
        new LocalGrepWorkerError(
          'box_grep regex search timed out (possible catastrophic backtracking)',
          'timeout',
        ),
      );
      void worker.terminate().catch(() => undefined);
    }, LOCAL_GREP_WORKER_TIMEOUT_MS);
    timer.unref?.();
  };

  const failAll = (err: LocalGrepWorkerError) => {
    if (!fatalError) fatalError = err;
    clearBatchTimer();
    for (const entry of pending.values()) {
      entry.reject(err);
    }
    pending.clear();
  };

  const onAbort = () => {
    failAll(new LocalGrepWorkerError('box_grep aborted', 'aborted'));
    void worker.terminate().catch(() => undefined);
  };
  opts.signal?.addEventListener('abort', onAbort, { once: true });

  worker.on('message', (msg: { id: number; ok: boolean; results?: string[][]; error?: string }) => {
    const entry = pending.get(msg.id);
    if (!entry) return;
    pending.delete(msg.id);
    if (pending.size === 0) {
      clearBatchTimer();
    } else {
      armBatchTimer();
    }
    if (msg.ok) {
      entry.resolve(msg.results ?? []);
    } else {
      entry.reject(new LocalGrepWorkerError(msg.error || 'box_grep worker error', 'runtime'));
    }
  });
  worker.on('error', (err) => {
    failAll(
      new LocalGrepWorkerError(
        err instanceof Error ? err.message : String(err),
        'runtime',
      ),
    );
  });
  worker.on('exit', (code) => {
    if (!closed && pending.size > 0) {
      failAll(
        new LocalGrepWorkerError(
          `box_grep worker exited unexpectedly (${code})`,
          'runtime',
        ),
      );
    }
  });

  return {
    grepBatch(filePaths: readonly string[], remainingBudget: number): Promise<string[][]> {
      if (opts.signal?.aborted) {
        return Promise.reject(new LocalGrepWorkerError('box_grep aborted', 'aborted'));
      }
      if (fatalError) {
        return Promise.reject(fatalError);
      }
      if (filePaths.length === 0 || remainingBudget <= 0) {
        return Promise.resolve(filePaths.map(() => []));
      }
      const id = nextId++;
      return new Promise<string[][]>((resolve, reject) => {
        const wasEmpty = pending.size === 0;
        pending.set(id, { resolve, reject });
        if (wasEmpty) {
          armBatchTimer();
        }
        try {
          worker.postMessage({ id, filePaths, remainingBudget });
        } catch (err) {
          pending.delete(id);
          if (pending.size === 0) {
            clearBatchTimer();
          }
          reject(
            new LocalGrepWorkerError(
              err instanceof Error ? err.message : String(err),
              'runtime',
            ),
          );
        }
      });
    },
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      clearBatchTimer();
      opts.signal?.removeEventListener('abort', onAbort);
      await worker.terminate().catch(() => undefined);
    },
  };
}

function compileLocalGrepRegex(
  pattern: string,
  caseInsensitive: boolean,
): { regex?: RegExp; unsupported?: boolean; error?: string } {
  // POSIX bracket classes like [[:digit:]] differ from JS RegExp; delegate to external grep.
  if (/\[:[a-z]+:\]/i.test(pattern)) {
    return { unsupported: true };
  }
  try {
    return { regex: new RegExp(pattern, caseInsensitive ? 'iu' : 'u') };
  } catch {
    try {
      return { regex: new RegExp(pattern, caseInsensitive ? 'i' : '') };
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  }
}

function parseGitIgnoreContent(content: string, baseRel: string): GitIgnoreRule[] {
  const rules: GitIgnoreRule[] = [];
  for (const rawLine of content.split(/\r?\n/)) {
    // Strip unescaped trailing spaces while keeping `\ `.
    let line = rawLine.replace(/(?<!\\) +$/, '');
    if (!line || (line.startsWith('#') && !rawLine.startsWith('\\#'))) continue;
    let negated = false;
    if (line.startsWith('!') && !rawLine.startsWith('\\!')) {
      negated = true;
      line = line.slice(1);
    }
    if (!line) continue;
    if (line.startsWith('\\#') || line.startsWith('\\!')) {
      line = line.slice(1);
    }
    let dirOnly = false;
    if (line.endsWith('/') && !line.endsWith('\\/')) {
      dirOnly = true;
      line = line.slice(0, -1);
    }
    if (!line) continue;
    const anchored = line.startsWith('/');
    if (anchored) line = line.slice(1);
    const hasInternalSlash = line.includes('/');
    const matchFullRel = anchored || hasInternalSlash;
    const pat = line.replace(/\\(.)/g, '$1');
    const regex = globPatternToRegExp(pat);
    rules.push({ negated, dirOnly, matchFullRel, baseRel, regex });
  }
  return rules;
}

function isExcludedByGitIgnore(
  childRel: string,
  entryName: string,
  isDir: boolean,
  rules: readonly GitIgnoreRule[],
): boolean {
  let ignored = false;
  for (let i = 0; i < rules.length; i++) {
    const rule = rules[i]!;
    if (rule.dirOnly && !isDir) continue;
    let target: string;
    if (!rule.matchFullRel) {
      target = entryName;
    } else if (rule.ancestorPrefix !== undefined) {
      target = rule.ancestorPrefix ? `${rule.ancestorPrefix}/${childRel}` : childRel;
    } else if (!rule.baseRel) {
      target = childRel;
    } else if (childRel.startsWith(rule.baseRel + '/')) {
      target = childRel.slice(rule.baseRel.length + 1);
    } else {
      continue;
    }
    if (rule.regex.test(target)) {
      ignored = !rule.negated;
    }
  }
  return ignored;
}

function isExcludedSecretFile(fileName: string, fullAbs: string): boolean {
  if (hasForbiddenHiddenSegment(fileName) || hasForbiddenHiddenSegment(fullAbs)) return true;
  return BOX_GREP_EXCLUDE_FILE_RES.some((re) => re.test(fileName));
}

async function readGitIgnoreFileNoFollow(filePath: string): Promise<string | null> {
  let fh: fs.promises.FileHandle | undefined;
  try {
    fh = await fs.promises.open(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    const st = await fh.stat();
    if (!st.isFile() || st.size === 0 || st.size > 512 * 1024) return null;
    const buf = await fh.readFile();
    return buf.toString('utf8');
  } catch {
    return null;
  } finally {
    await fh?.close().catch(() => {});
  }
}

async function grepLocalFile(
  filePath: string,
  regex: RegExp,
  opts: { filesOnly: boolean; contextLines: number; remainingBudget: number; signal?: AbortSignal },
): Promise<string[]> {
  if (opts.signal?.aborted || opts.remainingBudget <= 0) return [];
  let fh: fs.promises.FileHandle | undefined;
  try {
    fh = await fs.promises.open(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    const st = await fh.stat();
    if (!st.isFile() || st.size === 0 || st.size > MAX_LOCAL_GREP_FILE_BYTES) return [];
    const buf = await fh.readFile();
    if (opts.signal?.aborted) return [];
    const probeLen = Math.min(buf.length, 8192);
    if (buf.subarray(0, probeLen).includes(0)) return [];
    const text = buf.toString('utf8');
    const lines = text.split('\n');
    if (lines.length > 0 && lines[lines.length - 1] === '') {
      lines.pop();
    }
    if (opts.filesOnly) {
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!.endsWith('\r') ? lines[i]!.slice(0, -1) : lines[i]!;
        if (regex.test(line)) {
          return [filePath];
        }
      }
      return [];
    }

    const out: string[] = [];
    const ctx = opts.contextLines;
    if (ctx === 0) {
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!.endsWith('\r') ? lines[i]!.slice(0, -1) : lines[i]!;
        if (regex.test(line)) {
          out.push(`${filePath}:${i + 1}:${line}`);
          if (out.length >= opts.remainingBudget) break;
        }
      }
      return out;
    }

    let lastEmitted = -1;
    let pendingAfterUntil = -1;
    for (let i = 0; i < lines.length && out.length < opts.remainingBudget; i++) {
      const line = lines[i]!.endsWith('\r') ? lines[i]!.slice(0, -1) : lines[i]!;
      if (regex.test(line)) {
        const beforeStart = Math.max(lastEmitted + 1, i - ctx);
        for (let b = beforeStart; b < i && out.length < opts.remainingBudget; b++) {
          const bLine = lines[b]!.endsWith('\r') ? lines[b]!.slice(0, -1) : lines[b]!;
          out.push(`${filePath}-${b + 1}-${bLine}`);
          lastEmitted = b;
        }
        if (out.length < opts.remainingBudget) {
          out.push(`${filePath}:${i + 1}:${line}`);
          lastEmitted = i;
        }
        pendingAfterUntil = Math.min(lines.length - 1, i + ctx);
      } else if (i <= pendingAfterUntil) {
        if (i > lastEmitted) {
          out.push(`${filePath}-${i + 1}-${line}`);
          lastEmitted = i;
        }
      }
    }
    return out;
  } catch {
    return [];
  } finally {
    await fh?.close().catch(() => {});
  }
}

async function grepLocalWorkspace(
  client: HostLocalBoxClient,
  opts: {
    pattern: string;
    searchPath: string;
    glob: string;
    filesOnly: boolean;
    caseInsensitive: boolean;
    contextLines: number;
    maxResults: number;
    plaintexts: readonly string[];
    signal?: AbortSignal;
  },
): Promise<
  | { status: 'ok'; matches: string[]; truncated: boolean }
  | { status: 'error'; error: string }
  | { status: 'fallback' }
> {
  const globFilter = compileGrepGlobFilter(opts.glob);
  if (!globFilter) return { status: 'fallback' };
  const compiled = compileLocalGrepRegex(opts.pattern, opts.caseInsensitive);
  if (compiled.unsupported) return { status: 'fallback' };
  if (!compiled.regex) {
    return { status: 'error', error: scrubSecrets(compiled.error || 'Invalid regex pattern', opts.plaintexts) };
  }
  const regex = compiled.regex;
  const safety = analyzeLocalGrepRegexSafety(opts.pattern);
  if (opts.signal?.aborted) {
    return { status: 'error', error: 'box_grep aborted' };
  }
  const workerMatcher = safety.safeLinear
    ? null
    : createLocalGrepWorkerMatcher({
        pattern: opts.pattern,
        flags: regex.flags,
        filesOnly: opts.filesOnly,
        contextLines: opts.contextLines,
        signal: opts.signal,
      });
  if (!safety.safeLinear && !workerMatcher) {
    if (safety.catastrophicNested) {
      return { status: 'error', error: 'box_grep pattern rejected due to catastrophic backtracking risk' };
    }
    return { status: 'fallback' };
  }

  const grepBatchFiles = async (filePaths: readonly string[], remainingBudget: number): Promise<string[][]> => {
    if (workerMatcher) {
      return workerMatcher.grepBatch(filePaths, remainingBudget);
    }
    return Promise.all(
      filePaths.map((filePath) =>
        grepLocalFile(filePath, regex, {
          filesOnly: opts.filesOnly,
          contextLines: opts.contextLines,
          remainingBudget,
          signal: opts.signal,
        }),
      ),
    );
  };

  try {
    let rootLstat: fs.Stats;
    try {
      rootLstat = await fs.promises.lstat(opts.searchPath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      const msg =
        code === 'ENOENT' || code === 'ENOTDIR'
          ? `grep: ${opts.searchPath}: No such file or directory`
          : err instanceof Error
            ? err.message
            : String(err);
      return { status: 'error', error: scrubSecrets(msg, opts.plaintexts) };
    }
    if (rootLstat.isSymbolicLink()) {
      return { status: 'error', error: 'symlinks are forbidden in box_grep' };
    }

    if (rootLstat.isFile()) {
      const baseName = path.basename(opts.searchPath);
      if (isExcludedSecretFile(baseName, opts.searchPath) || !globFilter(baseName, baseName)) {
        return { status: 'ok', matches: [], truncated: false };
      }
      const [rawMatches = []] = await grepBatchFiles([opts.searchPath], opts.maxResults + 1);
      const truncated = rawMatches.length > opts.maxResults;
      return {
        status: 'ok',
        matches: rawMatches.slice(0, opts.maxResults).map((line) => scrubSecrets(line, opts.plaintexts)),
        truncated,
      };
    }

    if (!rootLstat.isDirectory()) {
      return { status: 'ok', matches: [], truncated: false };
    }

    const resolvePathMemo = createMemoizedResolvePath(client);
    const baseReal = await fs.promises.realpath(opts.searchPath).catch(() => opts.searchPath);
    try {
      await resolvePathMemo(baseReal);
      assertNotProtectedHostPath(baseReal);
    } catch (err) {
      return { status: 'error', error: scrubSecrets(err instanceof Error ? err.message : String(err), opts.plaintexts) };
    }

    // Load ancestor .gitignore rules between workspaceRealRoot and baseReal if searching a subdirectory.
    const initialRules: GitIgnoreRule[] = [];
    if (isSubPathOrSame(baseReal, client.workspaceRealRoot) && baseReal !== client.workspaceRealRoot) {
      const relFromWs = path.relative(client.workspaceRealRoot, baseReal);
      const segments = relFromWs.split(path.sep).filter(Boolean);
      let curDir = client.workspaceRealRoot;
      for (let i = 0; i < segments.length; i++) {
        const content = await readGitIgnoreFileNoFollow(path.join(curDir, '.gitignore'));
        if (content) {
          const ancestorPrefix = segments.slice(i).join('/');
          for (const r of parseGitIgnoreContent(content, '')) {
            initialRules.push(r.matchFullRel ? { ...r, ancestorPrefix } : r);
          }
        }
        curDir = path.join(curDir, segments[i]!);
      }
    }

    const matches: string[] = [];
    const visitedRealDirs = new Set<string>([baseReal]);
    let visitedDirs = 0;

    const walk = async (
      dirAbs: string,
      dirReal: string,
      dirRel: string,
      parentRules: readonly GitIgnoreRule[],
    ): Promise<void> => {
      if (opts.signal?.aborted || matches.length > opts.maxResults) return;
      visitedDirs += 1;
      if (visitedDirs % 32 === 0) {
        await new Promise<void>((r) => setImmediate(r));
        if (opts.signal?.aborted || matches.length > opts.maxResults) return;
      }

      let entries: fs.Dirent[];
      try {
        entries = await fs.promises.readdir(dirAbs, { withFileTypes: true });
      } catch {
        return;
      }
      entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

      let activeRules = parentRules;
      const giEntry = entries.find((e) => e.name === '.gitignore' && !e.isSymbolicLink() && e.isFile());
      if (giEntry) {
        const giContent = await readGitIgnoreFileNoFollow(path.join(dirAbs, '.gitignore'));
        if (giContent) {
          const parsed = parseGitIgnoreContent(giContent, dirRel);
          if (parsed.length > 0) {
            activeRules = [...parentRules, ...parsed];
          }
        }
      }

      const subdirs: Array<{ fullAbs: string; childReal: string; childRel: string }> = [];
      const candidateFiles: string[] = [];

      for (const entry of entries) {
        if (opts.signal?.aborted || matches.length > opts.maxResults) break;
        // Mirror `grep -r`: never traverse symlinks during recursive walk.
        if (entry.isSymbolicLink()) continue;
        const fullAbs = path.join(dirAbs, entry.name);
        const childRel = dirRel ? `${dirRel}/${entry.name}` : entry.name;

        if (entry.isDirectory()) {
          if (BOX_GREP_SKIP_DIRS.has(entry.name) || hasForbiddenHiddenSegment(entry.name)) continue;
          if (isExcludedByGitIgnore(childRel, entry.name, true, activeRules)) continue;
          try {
            const resolvedDir = await resolvePathMemo(fullAbs);
            if (!isSubPathOrSame(resolvedDir, baseReal) || visitedRealDirs.has(resolvedDir)) continue;
            visitedRealDirs.add(resolvedDir);
            subdirs.push({ fullAbs, childReal: resolvedDir, childRel });
          } catch {
            // Skip protected or out-of-jail directory
          }
        } else if (entry.isFile()) {
          if (isExcludedSecretFile(entry.name, fullAbs)) continue;
          if (isExcludedByGitIgnore(childRel, entry.name, false, activeRules)) continue;
          if (!globFilter(childRel, entry.name)) continue;
          try {
            const resolvedFile = await resolvePathMemo(fullAbs);
            if (!isSubPathOrSame(resolvedFile, baseReal)) continue;
            candidateFiles.push(fullAbs);
          } catch {
            // Skip protected or out-of-jail file
          }
        }
      }

      for (let i = 0; i < candidateFiles.length && matches.length <= opts.maxResults; i += LOCAL_GREP_FILE_BATCH_SIZE) {
        if (opts.signal?.aborted) break;
        const batch = candidateFiles.slice(i, i + LOCAL_GREP_FILE_BATCH_SIZE);
        const remainingBudget = opts.maxResults + 1 - matches.length;
        const batchResults = await grepBatchFiles(batch, remainingBudget);
        for (const fileMatches of batchResults) {
          for (const m of fileMatches) {
            matches.push(m);
            if (matches.length > opts.maxResults) break;
          }
          if (matches.length > opts.maxResults) break;
        }
      }

      for (const sub of subdirs) {
        if (opts.signal?.aborted || matches.length > opts.maxResults) break;
        await walk(sub.fullAbs, sub.childReal, sub.childRel, activeRules);
      }
    };

    await walk(opts.searchPath, baseReal, '', initialRules);
    const truncated = matches.length > opts.maxResults;
    const sliced = matches
      .slice(0, opts.maxResults)
      .map((line) => scrubSecrets(line, opts.plaintexts));
    return { status: 'ok', matches: sliced, truncated };
  } catch (err) {
    if (err instanceof LocalGrepWorkerError) {
      if (err.kind === 'runtime' && !safety.catastrophicNested) {
        return { status: 'fallback' };
      }
      return { status: 'error', error: scrubSecrets(err.message, opts.plaintexts) };
    }
    return { status: 'error', error: scrubSecrets(err instanceof Error ? err.message : String(err), opts.plaintexts) };
  } finally {
    await workerMatcher?.close();
  }
}
