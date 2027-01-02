import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { HostLocalBoxClient } from '../../box/host-local-box.js';
import { getPluginEngine, redactPluginConfig } from '../../plugins/engine.js';
import { generateMediaImageWithResult, generateMediaVideoWithResult, isSttConfigured, isTtsConfigured, runWebFetch, runWebSearch, transcribeAudio } from '../../server/external-services.js';
import { extractSpeechRoutingText, stripMarkdownForSpeech } from '../../server/voice-synthesis.js';
import { mimeForFilename, readImageDimensions } from '../../server/attachments.js';
import { sha256Hex, uuid } from '../../util/ids.js';
import { fetchWithTransientRetry } from '../../util/fetch-retry.js';
import { generateArtisticAvatarPng } from '../../util/png.js';
import {
  assertSafeEndpointUrlSync,
  assertSafeFetchAddresses,
  createPinnedFetch,
  readBoundedResponseBuffer,
} from '../../util/ssrf.js';
import { raceWithAbort } from '../engine/tool-timeout-policy.js';
import { isCallUserPermitted } from '../proactive.js';
import type { PromptRole } from '../prompt-assembler.js';
import { stripThinkTagBlocks } from '../providers/think-tag-filter.js';
import {
  containsOnlyInvisibleNonWhitespace,
  hasVisibleText,
  isSilentSentinelText,
  stripLeadingBlankOrInvisible,
} from '../../util/silent-reply.js';
import type { FetchLike } from '../providers/types.js';
import { BOX_DISABLED_MSG, BOX_DISABLED_TOOLS } from './policy.js';
import { hasForbiddenHiddenSegment } from './exec-box-cua.js';
import type { ToolExecutionResult, ToolExecOpts, ToolRunnerAccess } from './types.js';
import { parseSendToUserReason } from '../worker-wakeup-policy.js';

const NATIVE_FETCH = globalThis.fetch;
const MAX_VIDEO_BYTES = 100 * 1024 * 1024;
const MAX_BOX_FILE_BYTES = 32 * 1024 * 1024;

function validateBoxTransferPath(rawPath: string): string | null {
  if (!rawPath || /[\x00-\x1f]/.test(rawPath)) {
    return 'invalid boxPath';
  }
  const normalized = rawPath.replace(/\\/g, '/');
  if (normalized.split('/').includes('..')) {
    return 'path traversal forbidden';
  }
  if (hasForbiddenHiddenSegment(normalized)) {
    return 'access to credential or forbidden path is blocked';
  }
  return null;
}

export async function execWebMediaCommsTool(
  runner: ToolRunnerAccess,
  agentId: string,
  userId: string,
  convId: string,
  toolName: string,
  args: Record<string, unknown>,
  opts?: ToolExecOpts,
): Promise<ToolExecutionResult | null> {
  const hooks = runner.getHooks();
  if (toolName === 'WebSearch') {
    const query = String(args.query ?? '').trim();
    const maxResults = typeof args.maxResults === 'number' ? Math.max(1, Math.min(20, args.maxResults)) : 8;
    const res = await runWebSearch(runner.db.dataDir, query, maxResults, hooks.fetchImpl);
    return { output: res, isError: !res.ok };
  }

  if (toolName === 'WebFetch') {
    const rawUrl = String(args.url ?? '').trim();
    const maxChars = typeof args.maxChars === 'number' ? Math.max(500, Math.min(100_000, args.maxChars)) : 20_000;
    const res = await raceWithAbort(
      runWebFetch(runner.db.dataDir, rawUrl, maxChars, hooks.fetchImpl),
      opts?.signal,
      'WebFetch',
    );
    return { output: res, isError: !res.ok };
  }

  if (toolName === 'GenerateImage') {
    const prompt = String(args.prompt ?? '').trim();
    if (!prompt) return { output: { error: 'prompt is required' }, isError: true };
    const size = typeof args.size === 'string' && args.size.trim() ? args.size.trim() : undefined;
    const genStartMs = Date.now();
    const genRes = await generateMediaImageWithResult(runner.db.dataDir, {
      prompt,
      size,
      signal: opts?.signal,
      fetchImpl: hooks.fetchImpl,
    });
    const elapsedMs = () => Math.max(1, Date.now() - genStartMs);
    if (!genRes.ok) {
      const allowDemoFallback = hooks.isDemoLlmMode?.() === true && !genRes.configured;
      if (!allowDemoFallback) {
        return { output: { ok: false, error: genRes.error, latencyMs: elapsedMs() }, isError: true };
      }
      const buf = generateArtisticAvatarPng(prompt, 256);
      const rawName = String(args.fileName ?? `generated-${Date.now()}.png`).replace(/[^A-Za-z0-9._-]/g, '_');
      const fileName = rawName.includes('.') ? rawName : `${rawName}.png`;
      const att = await runner.saveImageAttachment(
        convId,
        userId,
        fileName,
        buf,
        'image/png',
        256,
        256,
        typeof args.caption === 'string' && args.caption.trim() ? args.caption.trim() : undefined,
      );
      return {
        output: {
          ok: true,
          path: att.path,
          fileName: att.fileName,
          mimeType: 'image/png',
          sizeBytes: buf.length,
          latencyMs: elapsedMs(),
          source: 'fallback-procedural',
        },
        imageAttachment: att,
      };
    }
    const buf = genRes.buffer;
    const mimeType = genRes.mimeType;
    const ext = mimeType === 'image/jpeg' ? 'jpg' : mimeType === 'image/webp' ? 'webp' : 'png';
    const rawName = String(args.fileName ?? `generated-${Date.now()}.png`).replace(/[^A-Za-z0-9._-]/g, '_');
    const finalName = rawName.includes('.') ? rawName.replace(/\.[^.]+$/, `.${ext}`) : `${rawName}.${ext}`;
    const dims = readImageDimensions(buf) ?? { width: 1024, height: 1024 };
    const att = await runner.saveImageAttachment(
      convId,
      userId,
      finalName,
      buf,
      mimeType,
      dims.width,
      dims.height,
      typeof args.caption === 'string' && args.caption.trim() ? args.caption.trim() : undefined,
    );
    return {
      output: {
        ok: true,
        path: att.path,
        fileName: att.fileName,
        mimeType,
        sizeBytes: buf.length,
        latencyMs: elapsedMs(),
        source: `media:${genRes.model}`,
      },
      imageAttachment: att,
    };
  }

  if (toolName === 'GenerateVideo') {
    const prompt = String(args.prompt ?? '').trim();
    if (!prompt) return { output: { error: 'prompt is required' }, isError: true };
    const vidGenStartMs = Date.now();
    const genRes = await generateMediaVideoWithResult(runner.db.dataDir, {
      prompt,
      duration: typeof args.duration === 'number' && args.duration > 0 ? Math.round(args.duration) : undefined,
      resolution: typeof args.resolution === 'string' && args.resolution.trim() ? args.resolution.trim() : undefined,
      aspectRatio: typeof args.aspectRatio === 'string' && args.aspectRatio.trim() ? args.aspectRatio.trim() : undefined,
      generateAudio: typeof args.generateAudio === 'boolean' ? args.generateAudio : undefined,
      signal: opts?.signal,
      fetchImpl: hooks.fetchImpl,
    });
    const latencyMs = Math.max(1, Date.now() - vidGenStartMs);
    if (!genRes.ok) {
      return {
        output: { ok: false, error: genRes.error, latencyMs },
        isError: true,
      };
    }
    const sendToChat = args.sendToChat !== false;
    const caption = typeof args.caption === 'string' && args.caption.trim() ? args.caption.trim() : undefined;
    if (genRes.videoUrl && sendToChat) {
      try {
        const hasCustomFetch = Boolean(
          hooks.fetchImpl &&
            hooks.fetchImpl !== (globalThis.fetch as unknown as FetchLike) &&
            hooks.fetchImpl !== (NATIVE_FETCH as unknown as FetchLike),
        );
        let safeUrl: URL;
        let fetchFn: FetchLike;
        if (hasCustomFetch) {
          safeUrl = assertSafeEndpointUrlSync(genRes.videoUrl, false);
          const rawFetch = hooks.fetchImpl!;
          fetchFn = async (input, init = {}) => {
            const resp = await rawFetch(input, { ...init, redirect: 'error' });
            if (resp.status >= 300 && resp.status < 400) {
              await resp.body?.cancel?.().catch(() => {});
              throw Object.assign(new Error(`unexpected redirect (HTTP ${resp.status})`), {
                cause: { message: 'unexpected redirect' },
              });
            }
            return resp;
          };
        } else {
          const checked = await assertSafeFetchAddresses(genRes.videoUrl, false);
          safeUrl = checked.url;
          fetchFn = createPinnedFetch(checked.addresses) as unknown as FetchLike;
        }
        const timeoutSignal = AbortSignal.timeout(90_000);
        const vidSignal = opts?.signal
          ? AbortSignal.any([opts.signal, timeoutSignal])
          : timeoutSignal;
        const vidResp = await fetchWithTransientRetry(
          fetchFn,
          safeUrl,
          {
            method: 'GET',
            redirect: 'error',
            signal: vidSignal,
          },
          { delaysMs: [400, 1000], signal: vidSignal, retryOn5xx: true },
        );
        if (!vidResp.ok) {
          await vidResp.body?.cancel?.().catch(() => {});
          return {
            output: {
              ...genRes,
              sentToChat: false,
              downloadWarning: `Failed to download video URL (HTTP ${vidResp.status})`,
            },
          };
        }
        const declaredLen = Number(vidResp.headers.get('content-length') ?? 0);
        if (Number.isFinite(declaredLen) && declaredLen > MAX_VIDEO_BYTES) {
          await vidResp.body?.cancel?.().catch(() => {});
          return {
            output: {
              ...genRes,
              sentToChat: false,
              downloadWarning: `Video too large (${declaredLen} bytes > 100MB)`,
            },
          };
        }
        const { buffer: vidBuf } = await readBoundedResponseBuffer(vidResp, MAX_VIDEO_BYTES, {
          throwOnExceed: true,
          label: 'Generated video',
        });
        if (vidBuf.length === 0) {
          return {
            output: { ...genRes, sentToChat: false, downloadWarning: 'Downloaded video is empty' },
          };
        }
        const rawCt = (vidResp.headers.get('content-type') ?? '').toLowerCase();
        const mimeType = rawCt.includes('webm')
          ? 'video/webm'
          : rawCt.includes('quicktime')
            ? 'video/quicktime'
            : 'video/mp4';
        const ext = mimeType === 'video/webm' ? 'webm' : mimeType === 'video/quicktime' ? 'mov' : 'mp4';
        const rawName = String(args.fileName ?? `generated-video-${Date.now()}.${ext}`).replace(/[^A-Za-z0-9._-]/g, '_');
        const fileName = rawName.toLowerCase().endsWith(`.${ext}`) ? rawName : `${rawName}.${ext}`;
        const attDir = path.join(runner.db.agentsDir, convId, 'attachments');
        await fs.promises.mkdir(attDir, { recursive: true });
        const absPath = path.join(attDir, `${Date.now()}-${uuid().slice(0, 8)}-${fileName}`);
        await fs.promises.writeFile(absPath, vidBuf);
        runner.db.db
          .prepare(
            `INSERT INTO attachments (id, agent_id, user_id, file_name, file_path, mime_type, size_bytes, sha256, created_at_ms)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(uuid(), convId, userId, fileName, absPath, mimeType, vidBuf.length, sha256Hex(vidBuf), Date.now());
        return {
          output: {
            ...genRes,
            latencyMs,
            path: absPath,
            fileName,
            mimeType,
            sizeBytes: vidBuf.length,
            sentToChat: true,
          },
          videoAttachment: {
            path: absPath,
            fileName,
            mimeType,
            sizeBytes: vidBuf.length,
            ...(caption ? { caption } : {}),
          },
        };
      } catch (err) {
        return {
          output: {
            ...genRes,
            sentToChat: false,
            downloadWarning: err instanceof Error ? err.message : String(err),
          },
        };
      }
    }
    return { output: genRes };
  }

  if (toolName === 'SendVoiceNote' || toolName === 'send_voice_note') {
    const rawVoiceText = String(args.text ?? '').trim();
    const spokenText = stripMarkdownForSpeech(rawVoiceText);
    const displayTranscript = extractSpeechRoutingText(rawVoiceText);
    if (!spokenText) {
      return { output: { ok: false, error: 'text is required' }, isError: true };
    }
    if (spokenText.length > 4000 || displayTranscript.length > 8000) {
      return {
        output: { ok: false, error: 'Voice note text is too long (max 4000 characters); keep it concise.' },
        isError: true,
      };
    }
    const agentRec = runner.db.getAgentRecord(agentId);
    const botVoice =
      (typeof agentRec?.voice?.voiceId === 'string' && agentRec.voice.voiceId.trim()) ||
      (typeof agentRec?.voice?.id === 'string' && agentRec.voice.id.trim()) ||
      undefined;
    const botSpeed =
      typeof agentRec?.voice?.speed === 'number' && Number.isFinite(agentRec.voice.speed)
        ? Math.round(Math.max(0.5, Math.min(2.0, agentRec.voice.speed)) * 100) / 100
        : undefined;
    const requestedVoice =
      (typeof args.voice === 'string' && args.voice.trim()) || botVoice || undefined;
    const speed =
      typeof args.speed === 'number' && Number.isFinite(args.speed)
        ? Math.round(Math.max(0.5, Math.min(2.0, args.speed)) * 100) / 100
        : botSpeed;

    const hasConfiguredTts = runner.hasConfiguredTtsEndpoint();
    if (!hasConfiguredTts && !isTtsConfigured(runner.db.dataDir)) {
      return {
        output: { ok: false, error: 'No TTS provider is configured in Voice & Media (/admin/#/media).' },
        isError: true,
      };
    }

    if (opts?.isHiddenTurn && hooks.isDuplicateHiddenReply?.(convId, spokenText)) {
      return { output: { ok: true, suppressedSilent: true, endTurn: true }, isError: false };
    }

    const entryId = `voice-${uuid().slice(0, 12)}`;
    const ownerUserId = runner.db.getAgentRecord(convId)?.ownerUserId ?? userId;
    const voiceEntry = runner.db.appendTranscriptEntry(convId, {
      kind: 'send-message',
      id: entryId,
      streaming: false,
      ...(opts?.requestId ? { requestId: opts.requestId } : {}),
      voice_memo: true,
      ...(opts?.author ? { author: opts.author } : {}),
      message: {
        type: 'voice',
        voice_memo: true,
        content: '',
        attachments: [
          {
            kind: 'audio',
            fileName: `${entryId}.mp3`,
            mimeType: 'audio/mpeg',
            transcript: displayTranscript || spokenText,
            ...(spokenText !== (displayTranscript || spokenText) ? { spokenText } : {}),
            audioStatus: 'synthesizing',
            liveStreamUrl: `/local/voice/memo/stream?agentId=${encodeURIComponent(convId)}&entryId=${encodeURIComponent(entryId)}`,
          },
        ],
      },
      timestampMs: Date.now(),
    });
    hooks.onTranscriptAppended?.(convId, ownerUserId, voiceEntry);

    void runner.startVoiceMemoSynthesis({
      convId,
      userId,
      ownerUserId,
      entryId,
      spokenText,
      requestedVoice,
      speed,
      hasConfiguredTts,
      fetchImpl: hooks.fetchImpl,
    });

    return {
      output: {
        ok: true,
        entryId,
        status: 'synthesizing',
        voice: requestedVoice ?? '',
        transcript: spokenText,
        sentToChat: true,
        note: 'Voice note bubble already delivered to chat; TTS audio is synthesizing in the background and will attach automatically. End the turn silently without repeating the spoken text verbatim — unless the user asked for a test report, benchmark, or summary, in which case write that concise text report now.',
      },
    };
  }

  if (toolName === 'TranscribeAudio' || toolName === 'transcribe_audio') {
    opts?.signal?.throwIfAborted();
    const rawPath = String(args.path ?? '').trim();
    if (!rawPath) return { output: { ok: false, error: 'path is required' }, isError: true };
    const resolved = path.resolve(rawPath);
    const agentRoot = path.resolve(runner.db.agentsDir, convId);
    const realRoot = await fs.promises.realpath(agentRoot).catch(() => agentRoot);
    let lst: fs.Stats;
    try {
      lst = await fs.promises.lstat(resolved);
    } catch {
      return { output: { ok: false, error: 'file not found' }, isError: true };
    }
    if (lst.isSymbolicLink() || !lst.isFile()) {
      return { output: { ok: false, error: 'symlinks and non-regular files are forbidden' }, isError: true };
    }
    const realPath = await fs.promises.realpath(resolved);
    if (!realPath.startsWith(realRoot + path.sep)) {
      return { output: { ok: false, error: 'path outside agent storage' }, isError: true };
    }
    const stat = await fs.promises.stat(realPath);
    if (stat.size > 25 * 1024 * 1024) {
      return { output: { ok: false, error: `audio file too large (${stat.size} bytes > 25MB)` }, isError: true };
    }
    if (!isSttConfigured(runner.db.dataDir)) {
      return {
        output: {
          ok: false,
          error: 'No STT (speech-to-text) provider is configured in Voice & Media (/admin/#/media).',
        },
        isError: true,
      };
    }
    opts?.signal?.throwIfAborted();
    const audioBuf = await fs.promises.readFile(realPath);
    opts?.signal?.throwIfAborted();
    if (audioBuf.length === 0) {
      return { output: { ok: false, error: 'Audio file is empty' }, isError: true };
    }
    const mimeType = mimeForFilename(realPath);
    let sttError = '';
    const res = await transcribeAudio(runner.db.dataDir, {
      audio: audioBuf,
      mimeType,
      filename: path.basename(realPath),
      language: typeof args.language === 'string' && args.language.trim() ? args.language.trim() : undefined,
      signal: opts?.signal,
      fetchImpl: hooks.fetchImpl,
      onError: (err) => {
        sttError = err;
      },
    });
    if (!res) {
      return { output: { ok: false, error: sttError || 'Speech transcription failed' }, isError: true };
    }
    return {
      output: {
        ok: true,
        path: rawPath,
        text: res.text,
        ...(res.language ? { language: res.language } : {}),
        provider: res.provider,
      },
    };
  }

  if (toolName === 'TransferVoiceCall' || toolName === 'transfer_voice_call' || toolName === 'transfer_the_call') {
    if (!hooks.transferVoiceCallFn) {
      return { output: { ok: false, error: 'Voice call transfer is unavailable' }, isError: true };
    }
    const out = hooks.transferVoiceCallFn({
      fromAgentId: agentId,
      userId,
      toAgentId: typeof args.toAgentId === 'string' ? args.toAgentId.trim() : undefined,
      toAgentName: typeof args.toAgentName === 'string' ? args.toAgentName.trim() : undefined,
      reason: typeof args.reason === 'string' ? args.reason.trim() : undefined,
    });
    return { output: out, isError: !out.ok };
  }

  if (
    toolName === 'EndVoiceCall' ||
    toolName === 'end_voice_call' ||
    toolName === 'hang_up_voice_call' ||
    toolName === 'hangup_voice_call' ||
    toolName === 'hang_up'
  ) {
    if (!hooks.endVoiceCallFn) {
      return { output: { ok: false, error: 'Voice call hangup is unavailable' }, isError: true };
    }
    const reason =
      typeof args.reason === 'string' && args.reason.trim() ? args.reason.trim().slice(0, 240) : undefined;
    const farewell =
      typeof args.farewell === 'string' && args.farewell.trim()
        ? stripMarkdownForSpeech(args.farewell).trim().slice(0, 600)
        : undefined;
    const out = hooks.endVoiceCallFn({
      agentId,
      userId,
      ...(reason ? { reason } : {}),
      ...(farewell ? { farewell } : {}),
    });
    return { output: out, isError: !out.ok };
  }

  if (toolName === 'CallUser' || toolName === 'call_user') {
    const convRec = runner.db.getAgentRecord(convId);
    if (!convRec || convRec.isGroup) {
      return { output: { ok: false, error: 'CallUser is only supported for individual bots' }, isError: true };
    }
    if (!isCallUserPermitted(runner.db, agentId, userId, { proactiveTurn: opts?.proactiveTurn })) {
      return {
        output: {
          ok: false,
          error: opts?.proactiveTurn
            ? 'Proactive Bot calls are disabled in settings'
            : 'Voice calls are disabled for this bot in settings',
        },
        isError: true,
      };
    }
    if (!hooks.initiateIncomingCallFn) {
      return { output: { ok: false, error: 'Incoming call service is unavailable' }, isError: true };
    }
    const openingLine =
      typeof args.openingLine === 'string' ? stripMarkdownForSpeech(args.openingLine).slice(0, 600) : undefined;
    const rawReason = typeof args.reason === 'string' ? args.reason.trim().slice(0, 240) : '';
    const botName = runner.db.getAgentRecord(agentId)?.name ?? agentId;
    const reason = rawReason || (openingLine ? openingLine.slice(0, 120) : `${botName} 正在向你发起语音通话`);
    const urgent = args.urgent === true;
    const result = hooks.initiateIncomingCallFn({
      agentId,
      userId,
      reason,
      openingLine: openingLine || undefined,
      urgent,
    });
    if (!result.ok) {
      return { output: { ok: false, error: result.error }, isError: true };
    }
    if (opts?.proactiveTurn) {
      try {
        const ownerId = convRec.ownerUserId ?? userId;
        const histKey = `proactive_history:${ownerId}`;
        const curHist = runner.db.getJsonScope<Record<string, unknown>[]>(histKey, []);
        curHist.unshift({
          agentId,
          botName,
          trigger: 'call',
          archetype: 'executive',
          decision: 'sent',
          preview: reason,
          atMs: Date.now(),
        });
        runner.db.setJsonScope(histKey, curHist.slice(0, 100));
      } catch {
        // non-fatal history log
      }
    }
    return {
      output: {
        ok: true,
        callId: result.call.callId,
        status: result.call.status,
        reason: result.call.reason ?? reason,
        expiresAtMs: result.call.expiresAtMs,
        note: 'The user’s device is now ringing with the incoming call popup. Keep any chat text to one short line (or stay silent if you already said you are calling) and do not send a voice note while ringing.',
      },
    };
  }

  if (toolName === 'ListPlugins') {
    const isAdmin = runner.db.getUserById(userId)?.role === 'admin';
    const engine = getPluginEngine(runner.db);
    const rawInstalled = engine.listInstalled();
    const installed = isAdmin
      ? rawInstalled
      : rawInstalled.map((p) => ({ ...p, config: redactPluginConfig(p.config) }));
    const includeMarketplace = args.includeMarketplace === true;
    const query = typeof args.query === 'string' ? args.query.trim() : '';
    const marketplace = includeMarketplace
      ? (() => {
          const mkt = engine.listMarketplace(query);
          return isAdmin
            ? mkt
            : {
                ...mkt,
                items: mkt.items.map((item) => ({ ...item, config: redactPluginConfig(item.config) })),
              };
        })()
      : undefined;
    return {
      output: {
        ok: true,
        installed,
        ...(marketplace ? { marketplace } : {}),
      },
    };
  }

  if (toolName === 'ManagePlugin') {
    const user = runner.db.getUserById(userId);
    if (user?.role !== 'admin') {
      return { output: { ok: false, error: 'Admin role required to manage plugins' }, isError: true };
    }
    const action = String(args.action ?? '').trim().toLowerCase();
    const pluginId = String(args.pluginId ?? '').trim();
    if (!pluginId) {
      return { output: { ok: false, error: 'pluginId is required' }, isError: true };
    }
    const engine = getPluginEngine(runner.db);
    try {
      if (args.config && typeof args.config === 'object' && !Array.isArray(args.config) && action !== 'install') {
        engine.updateConfig(pluginId, args.config as Record<string, unknown>);
      }
      if (action === 'enable') {
        const plugin = engine.togglePlugin(pluginId, true);
        return { output: { ok: true, action, pluginId, plugin } };
      }
      if (action === 'disable') {
        const plugin = engine.togglePlugin(pluginId, false);
        return { output: { ok: true, action, pluginId, plugin } };
      }
      if (action === 'reload') {
        const reloaded = await engine.reloadPlugin(pluginId);
        return { output: { ...reloaded, action } };
      }
      if (action === 'install') {
        const cfg = args.config && typeof args.config === 'object' && !Array.isArray(args.config)
          ? (args.config as Record<string, unknown>)
          : undefined;
        const plugin = engine.installPlugin({ pluginId, config: cfg });
        return { output: { ok: true, action, pluginId, plugin } };
      }
      if (action === 'uninstall') {
        const out = engine.uninstallPlugin(pluginId);
        return { output: { ok: true, action, pluginId, ...out } };
      }
      return { output: { ok: false, error: `Unsupported plugin action: ${action}` }, isError: true };
    } catch (err) {
      return { output: { ok: false, error: err instanceof Error ? err.message : String(err) }, isError: true };
    }
  }

  if (toolName === 'ReactToMessage' || toolName === 'react_to_message' || toolName === 'add_reaction') {
    const emoji = String(args.emoji ?? args.reaction ?? '').trim();
    if (emoji.length < 1 || emoji.length > 32) {
      return { output: { ok: false, error: 'emoji must be 1..32 characters' }, isError: true };
    }
    const actionRaw = typeof args.action === 'string' && args.action.trim() ? args.action.trim().toLowerCase() : 'add';
    if (!['add', 'remove', 'toggle'].includes(actionRaw)) {
      return { output: { ok: false, error: 'action must be add|remove|toggle' }, isError: true };
    }
    const requestedId =
      (typeof args.entryId === 'string' && args.entryId.trim()) ||
      (typeof args.messageId === 'string' && args.messageId.trim()) ||
      '';
    let entry = requestedId ? runner.db.getTranscriptEntry(convId, requestedId) : null;
    if (!entry && !requestedId) {
      const tail = runner.db.getTranscriptTail(convId, undefined, 40).entries;
      for (let i = tail.length - 1; i >= 0; i--) {
        const e = tail[i]!;
        if (
          (e.kind === 'message' && (e as { role?: string }).role === 'user') ||
          e.kind === 'user-attachment'
        ) {
          entry = e;
          break;
        }
      }
      if (!entry) {
        for (let i = tail.length - 1; i >= 0; i--) {
          const e = tail[i]!;
          if (e.kind === 'message' || e.kind === 'send-message') {
            entry = e;
            break;
          }
        }
      }
    }
    if (!entry || !entry.id) {
      return { output: { ok: false, error: 'Target message not found' }, isError: true };
    }
    const reactorId = `agent:${agentId}`;
    const reactions: Record<string, string[]> = {};
    const prev = (entry as { reactions?: unknown }).reactions;
    if (prev && typeof prev === 'object') {
      for (const [k, v] of Object.entries(prev as Record<string, unknown>)) {
        if (Array.isArray(v)) reactions[k] = [...new Set(v.filter((x): x is string => typeof x === 'string'))];
      }
    }
    const users = reactions[emoji] ?? [];
    const has = users.includes(reactorId);
    const reacted = actionRaw === 'toggle' ? !has : actionRaw === 'add';
    const next = users.filter((u) => u !== reactorId);
    if (reacted) next.push(reactorId);
    if (next.length > 0) reactions[emoji] = next;
    else delete reactions[emoji];

    const updated = runner.db.updateTranscriptEntry(convId, { ...entry, reactions });
    const convOwnerUserId = runner.db.getAgentRecord(convId)?.ownerUserId ?? userId;
    hooks.onTranscriptUpdated?.(convId, convOwnerUserId, updated);
    return {
      output: {
        ok: true,
        agentId: convId,
        entryId: entry.id,
        emoji,
        reacted,
        reactions: (updated as { reactions?: Record<string, string[]> }).reactions ?? {},
      },
    };
  }

  if (toolName === 'SendToUser') {
    const rawCleaned = stripThinkTagBlocks(String(args.content ?? args.message ?? ''));
    if (!hasVisibleText(rawCleaned)) {
      if (containsOnlyInvisibleNonWhitespace(rawCleaned) && !opts?.requireVisibleReply) {
        return { output: { ok: true, suppressedSilent: true, endTurn: true }, isError: false };
      }
      return { output: { error: 'content is required' }, isError: true };
    }
    if (isSilentSentinelText(rawCleaned)) {
      if (opts?.requireVisibleReply) {
        return {
          output: {
            ok: false,
            error: 'The user is waiting for your answer — deliver a clear first-person reply instead of NO_REPLY.',
          },
          isError: true,
        };
      }
      return { output: { ok: true, suppressedSilent: true, endTurn: true }, isError: false };
    }
    const content = stripLeadingBlankOrInvisible(rawCleaned).trim();
    const explicitReplyTo = typeof args.replyTo === 'string' && args.replyTo.trim() ? args.replyTo.trim() : undefined;
    const reason = parseSendToUserReason(args.reason);
    const endTurnRequested = args.end_turn === true || args.endTurn === true;
    if (hooks.sendToUserFn) {
      const res = hooks.sendToUserFn({
        agentId: convId,
        userId,
        content,
        requestId: opts?.requestId,
        author: opts?.author,
        isHiddenTurn: opts?.isHiddenTurn,
        requireVisibleReply: opts?.requireVisibleReply,
        ...(explicitReplyTo ? { replyTo: explicitReplyTo } : {}),
        ...(opts?.defaultReplyTo ? { defaultReplyTo: opts.defaultReplyTo } : {}),
        ...(reason ? { reason } : {}),
      });
      return {
        output: {
          ...res,
          ...(reason && res.ok && !res.suppressedSilent && !res.reason ? { reason } : {}),
          ...(endTurnRequested && res.ok ? { endTurn: true } : {}),
        },
        isError: !res.ok,
      };
    }
    return {
      output: {
        ok: true,
        content,
        ...(reason ? { reason } : {}),
        ...(endTurnRequested ? { endTurn: true } : {}),
      },
    };
  }

  let cachedBoxAgentId: string | undefined;
  const getBoxAgentId = () => {
    cachedBoxAgentId ??= convId !== agentId && Boolean(runner.db.getAgentRecord(convId)?.isGroup) ? agentId : convId;
    return cachedBoxAgentId;
  };

  if (BOX_DISABLED_TOOLS.has(toolName)) {
    const resolvedBox = runner.boxManager.resolveBoxForAgent(getBoxAgentId(), userId);
    if (resolvedBox.kind === 'none') {
      return {
        output: {
          error: resolvedBox.source === 'global'
            ? BOX_DISABLED_MSG
            : `${resolvedBox.errorCode ?? 'E_NO_BOX'}: ${resolvedBox.reason ?? BOX_DISABLED_MSG} (boxMode=none)`,
          ...(resolvedBox.errorCode ? { code: resolvedBox.errorCode } : {}),
        },
        isError: true,
      };
    }
    if (resolvedBox.kind === 'unavailable' && resolvedBox.errorCode === 'E_BOX_UNAVAILABLE') {
      return {
        output: {
          error: `${resolvedBox.errorCode}: ${resolvedBox.reason ?? 'Bound box is unavailable'}`,
          code: resolvedBox.errorCode,
          ...(resolvedBox.boxId ? { boxId: resolvedBox.boxId } : {}),
        },
        isError: true,
      };
    }
  }

  if (toolName === 'CopyToBox') {
    const hostPathRaw = String(args.hostPath ?? '').trim();
    if (!hostPathRaw || hostPathRaw.includes('\0')) {
      return { output: { error: 'invalid hostPath' }, isError: true };
    }
    const normInput = hostPathRaw.replace(/\\/g, '/');
    if (normInput.split('/').includes('..')) {
      return { output: { error: 'path traversal forbidden' }, isError: true };
    }
    let explicitBoxPath: string | undefined;
    if (args.boxPath !== undefined) {
      if (typeof args.boxPath !== 'string' || !args.boxPath.trim()) {
        return { output: { error: 'invalid boxPath' }, isError: true };
      }
      explicitBoxPath = args.boxPath.trim();
      const boxPathErr = validateBoxTransferPath(explicitBoxPath);
      if (boxPathErr) {
        return { output: { error: boxPathErr }, isError: true };
      }
    }
    const resolved = path.resolve(hostPathRaw);
    const agentRoot = path.resolve(runner.db.agentsDir, convId);
    const userMemRoot = path.resolve(runner.db.userMemoryDir, userId);
    const userMemFile = path.resolve(runner.db.getUserMemoryPath(userId));
    const resolveRoot = async (p: string) => fs.promises.realpath(p).catch(() => p);
    const allowedRoots = await Promise.all([
      resolveRoot(agentRoot),
      resolveRoot(userMemRoot),
      resolveRoot(userMemFile),
    ]);
    let lst: fs.Stats;
    try {
      lst = await fs.promises.lstat(resolved);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        return { output: { error: 'host file not found' }, isError: true };
      }
      throw err;
    }
    if (lst.isSymbolicLink() || !lst.isFile()) {
      return { output: { error: 'hostPath must be a regular file inside this agent or user memory directory' }, isError: true };
    }
    const realResolved = await fs.promises.realpath(resolved);
    if (!allowedRoots.some((root) => realResolved.startsWith(root + path.sep) || realResolved === root)) {
      return { output: { error: 'hostPath outside allowed agent/memory directories' }, isError: true };
    }
    if (lst.size > MAX_BOX_FILE_BYTES) {
      return {
        output: { error: `Host file exceeds maximum size (${lst.size} bytes > ${MAX_BOX_FILE_BYTES} bytes)` },
        isError: true,
      };
    }
    const base = path.basename(resolved);
    const boxPath = explicitBoxPath ?? `/workspace/${base}`;
    const boxPathErr = validateBoxTransferPath(boxPath);
    if (boxPathErr) {
      return { output: { error: boxPathErr }, isError: true };
    }
    const CHUNK_SIZE = 4 * 1024 * 1024;
    const fh = await fs.promises.open(realResolved, 'r');
    let expectedSize = 0;
    let writeRes: { missing: true } | { missing: false; value: unknown };
    try {
      const fst = await fh.stat();
      if (!fst.isFile()) {
        return { output: { error: 'hostPath must be a regular file inside this agent or user memory directory' }, isError: true };
      }
      if (fst.size > MAX_BOX_FILE_BYTES) {
        return {
          output: { error: `Host file exceeds maximum size (${fst.size} bytes > ${MAX_BOX_FILE_BYTES} bytes)` },
          isError: true,
        };
      }
      if (fst.size !== lst.size) {
        return { output: { error: 'Host file size changed while opening' }, isError: true };
      }
      expectedSize = fst.size;
      writeRes = await runner.withBoxClientRetry(getBoxAgentId(), userId, async (client) => {
        const workspaceOnly = client instanceof HostLocalBoxClient ? { workspaceOnly: true as const } : {};
        if (expectedSize === 0) {
          opts?.signal?.throwIfAborted();
          return client.writeFileChunk({
            path: boxPath,
            offset: 0,
            data: '',
            truncate: true,
            mkdirs: true,
            final: true,
            ...workspaceOnly,
          });
        }
        const chunkBuf = Buffer.allocUnsafe(Math.min(CHUNK_SIZE, expectedSize));
        let offset = 0;
        let last: unknown = null;
        while (offset < expectedSize) {
          opts?.signal?.throwIfAborted();
          const toRead = Math.min(chunkBuf.length, expectedSize - offset);
          const { bytesRead } = await fh.read(chunkBuf, 0, toRead, offset);
          if (bytesRead <= 0) {
            throw new Error('Host file truncated while reading');
          }
          const end = offset + bytesRead;
          last = await client.writeFileChunk({
            path: boxPath,
            offset,
            data: chunkBuf.subarray(0, bytesRead).toString('base64'),
            truncate: offset === 0,
            mkdirs: offset === 0,
            final: end >= expectedSize,
            ...workspaceOnly,
          });
          offset = end;
        }
        const afterStat = await fh.stat();
        if (afterStat.size !== expectedSize) {
          throw new Error('Host file size changed while reading');
        }
        return last;
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg === 'Host file truncated while reading' || msg === 'Host file size changed while reading') {
        return { output: { error: msg }, isError: true };
      }
      throw err;
    } finally {
      await fh.close();
    }
    if (writeRes.missing) {
      return { output: { error: 'Cloud computer box is unavailable' }, isError: true };
    }
    return { output: { ok: true, hostPath: resolved, boxPath, sizeBytes: expectedSize, boxResult: writeRes.value } };
  }

  if (toolName === 'CopyFromBox') {
    if (args.boxPath !== undefined && typeof args.boxPath !== 'string') {
      return { output: { error: 'invalid boxPath' }, isError: true };
    }
    const boxPath = String(args.boxPath ?? '').trim();
    if (!boxPath) return { output: { error: 'boxPath is required' }, isError: true };
    const boxPathErr = validateBoxTransferPath(boxPath);
    if (boxPathErr) {
      return { output: { error: boxPathErr }, isError: true };
    }
    const rawName = String(args.fileName ?? path.posix.basename(boxPath) ?? 'file.bin').replace(/[^A-Za-z0-9._-]/g, '_');
    const attDir = path.join(runner.db.agentsDir, convId, 'attachments');
    await fs.promises.mkdir(attDir, { recursive: true });
    const storedName = `${Date.now()}-${uuid().slice(0, 8)}-${rawName}`;
    const absPath = path.join(attDir, storedName);
    const tempPath = `${absPath}.part-${uuid().slice(0, 8)}`;

    const copyFromRes = await runner.withBoxClientRetry(getBoxAgentId(), userId, async (client) => {
      const hash = createHash('sha256');
      let totalBytes = 0;
      const fh = await fs.promises.open(tempPath, 'w');
      let fhClosed = false;
      let committed = false;
      try {
        let offset = 0;
        while (true) {
          opts?.signal?.throwIfAborted();
          const res =
            client instanceof HostLocalBoxClient
              ? await client.readFileChunk(boxPath, offset, 1048576, true)
              : await client.readFileChunk(boxPath, offset, 1048576);
          if (typeof res.size === 'number' && res.size > MAX_BOX_FILE_BYTES) {
            return {
              tooLarge: true as const,
              error: `Box file exceeds maximum size (${res.size} bytes > ${MAX_BOX_FILE_BYTES} bytes)`,
            };
          }
          const chunkBuf = Buffer.from(res.data, 'base64');
          if (totalBytes + chunkBuf.length > MAX_BOX_FILE_BYTES) {
            return {
              tooLarge: true as const,
              error: `Box file exceeds maximum size (> ${MAX_BOX_FILE_BYTES} bytes)`,
            };
          }
          if (chunkBuf.length > 0) {
            let written = 0;
            while (written < chunkBuf.length) {
              const w = await fh.write(chunkBuf, written, chunkBuf.length - written, offset + written);
              if (w.bytesWritten <= 0) {
                throw new Error('Failed to write attachment chunk to disk');
              }
              written += w.bytesWritten;
            }
            hash.update(chunkBuf);
            totalBytes += chunkBuf.length;
            offset += chunkBuf.length;
          }
          if (res.eof) break;
          if (offset >= MAX_BOX_FILE_BYTES) {
            return {
              tooLarge: true as const,
              error: `Box file exceeds maximum size (> ${MAX_BOX_FILE_BYTES} bytes)`,
            };
          }
          if (chunkBuf.length === 0) break;
        }
        await fh.close();
        fhClosed = true;
        await fs.promises.rename(tempPath, absPath);
        committed = true;
        return {
          tooLarge: false as const,
          sizeBytes: totalBytes,
          sha256: hash.digest('hex'),
        };
      } finally {
        if (!fhClosed) {
          await fh.close().catch(() => {});
        }
        if (!committed) {
          await fs.promises.unlink(tempPath).catch(() => {});
        }
      }
    });
    if (copyFromRes.missing) {
      return { output: { error: 'Cloud computer box is unavailable' }, isError: true };
    }
    if (copyFromRes.value.tooLarge) {
      return { output: { error: copyFromRes.value.error }, isError: true };
    }
    const { sizeBytes, sha256 } = copyFromRes.value;
    try {
      runner.db.db
        .prepare(
          `INSERT INTO attachments (id, agent_id, user_id, file_name, file_path, mime_type, size_bytes, sha256, created_at_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(uuid(), convId, userId, rawName, absPath, 'application/octet-stream', sizeBytes, sha256, Date.now());
    } catch (err) {
      await fs.promises.unlink(absPath).catch(() => {});
      throw err;
    }
    return { output: { ok: true, boxPath, path: absPath, fileName: rawName, sizeBytes } };
  }

  if (toolName === 'Task') {
    const prompt = String(args.prompt ?? '').trim();
    if (!prompt) return { output: { error: 'prompt is required' }, isError: true };
    const rawType = String(args.subagentType ?? 'generalPurpose');
    const subagentType: PromptRole =
      rawType === 'computerUse' || rawType === 'browserUse' || rawType === 'automation'
        ? rawType
        : 'generalPurpose';
    const maxSteps = typeof args.maxSteps === 'number' ? Math.max(1, Math.min(64, Math.floor(args.maxSteps))) : 24;
    const effectiveFork =
      typeof args.fork === 'boolean'
        ? args.fork
        : rawType !== 'explore' && subagentType !== 'computerUse';
    if (args.run_in_background === true && hooks.spawnBackgroundSubagentFn) {
      const bg = hooks.spawnBackgroundSubagentFn({
        parentAgentId: agentId,
        conversationAgentId: convId,
        userId,
        prompt,
        subagentType,
        ...(opts?.role ? { role: opts.role } : {}),
        ...(opts?.automationRun ? { automationRun: opts.automationRun } : {}),
        maxSteps,
        fork: effectiveFork,
        ...(args.worktree === true ? { worktree: true } : {}),
        ...(opts?.targetUserEntryId ? { sourceUserEntryId: opts.targetUserEntryId } : {}),
        bubbleApprovals: typeof args.bubbleApprovals === 'boolean' ? args.bubbleApprovals : true,
      });
      return {
        output: { ok: bg.ok, subagentId: bg.subagentId, status: bg.status, subagentType, ...(bg.error ? { error: bg.error } : {}) },
        isError: !bg.ok,
      };
    }
    if (!hooks.runSubagentFn) {
      return { output: { error: 'Subagent runner not configured' }, isError: true };
    }
    const res = await hooks.runSubagentFn({
      parentAgentId: agentId,
      conversationAgentId: convId,
      userId,
      prompt,
      subagentType,
      ...(opts?.role ? { role: opts.role } : {}),
      ...(opts?.automationRun ? { automationRun: opts.automationRun } : {}),
      maxSteps,
      fork: effectiveFork,
      ...(args.worktree === true ? { worktree: true } : {}),
      ...(opts?.targetUserEntryId ? { sourceUserEntryId: opts.targetUserEntryId } : {}),
      ...(args.bubbleApprovals === true ? { bubbleApprovals: true } : {}),
    });
    return {
      output: {
        ok: res.ok,
        subagentType,
        ...(res.subagentId ? { subagentId: res.subagentId } : {}),
        result: res.result,
        ...(res.worktreePath ? { worktreePath: res.worktreePath } : {}),
        ...(res.worktreeBranch ? { worktreeBranch: res.worktreeBranch } : {}),
        ...(res.changedFiles ? { changedFiles: res.changedFiles } : {}),
        ...(res.diffStat ? { diffStat: res.diffStat } : {}),
        ...(res.error ? { error: res.error } : {}),
      },
      isError: !res.ok,
    };
  }

  return null;
}
