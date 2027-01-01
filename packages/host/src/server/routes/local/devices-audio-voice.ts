import { createHmac } from 'node:crypto';
import { NOTIFICATION_SOUND_IDS, type NotificationSound } from '@rokbot/protocol';

import { buildWidgetDeck } from '../../../kernel/widget-deck.js';
import { getMcpServerForBus, getMcpServerForDb } from '../../../mcp/server.js';
import { badRequest, HttpError, notFound, readBody, readJson, sendJson } from '../../../util/http.js';
import { newToken, uuid } from '../../../util/ids.js';
import { generateArtisticAvatarPng } from '../../../util/png.js';
import { assertSafeEndpointUrlSync } from '../../../util/ssrf.js';

import { serveStreamTicket, serveVoiceMemoStream } from '../../app/media.js';
import { generateMediaImage, getVoiceOptions, transcribeAudio } from '../../external-services.js';
import * as voiceModule from '../../voice.js';
import { normalizeVoicePreference, synthesizeDemoWav, synthesizeSpeechRawStreamAudio } from '../../voice.js';
import { enforceMemberMediaQuota, type SynthesizeSpeechAudioFn, getUserNotificationSettings, type LocalRouteContext } from './helpers.js';

function isValidBase64AudioString(b64: string): boolean {
  if (b64.length === 0 || b64.length % 4 !== 0) return false;
  let end = b64.length;
  if (b64[end - 1] === '=') end--;
  if (end > 0 && b64[end - 1] === '=' && b64.length - end === 1) end--;
  if (end === 0) return false;
  for (let i = 0; i < end; i++) {
    const c = b64.charCodeAt(i);
    if (
      !((c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 43 || c === 47)
    ) {
      return false;
    }
  }
  return true;
}

export async function handleLocalDevicesAudioVoiceRoutes(ctx: LocalRouteContext): Promise<boolean> {
  const { req, res, url, pathname, method, auth, deps, origin } = ctx;

  /* ---------------------- 51-54. Device & Push ---------------------- */
  if (pathname === '/local/device' && method === 'GET') {
    const dev = auth.device;
    sendJson(res, 200, {
      deviceId: dev?.id ?? 'admin-session',
      name: dev?.deviceName ?? auth.user.displayName,
      kind: dev?.clientKind ?? 'web',
      pushCapable: dev?.pushCapable ?? false,
      push: dev?.pushConfig ?? { provider: 'none' },
      locale: dev ? (deps.db.getDeviceLocale(dev.id) ?? null) : null,
    });
    return true;
  }

  if (pathname === '/local/device' && method === 'PUT') {
    if (!auth.device) throw badRequest('no device bound to request');
    const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
    const rawPush = body.push !== undefined ? body.push : auth.device.pushConfig;
    if (!rawPush || typeof rawPush !== 'object' || Array.isArray(rawPush)) {
      throw badRequest('push must be an object');
    }
    const { topic: _strippedTopic, ...push } = rawPush as Record<string, unknown>;
    for (const key of ['barkUrl', 'ntfyUrl', 'webhookUrl', 'endpoint', 'url', 'serverUrl'] as const) {
      const val = push[key];
      if (val === undefined || val === null) continue;
      if (typeof val !== 'string') {
        throw badRequest(`push.${key} must be a string`);
      }
      const trimmed = val.trim();
      if (!trimmed) {
        delete push[key];
        continue;
      }
      if (trimmed.length > 2048) {
        throw badRequest(`push.${key} exceeds maximum length`);
      }
      let parsedUrl: URL;
      try {
        parsedUrl = assertSafeEndpointUrlSync(trimmed, false, false);
      } catch (err) {
        throw badRequest(err instanceof Error ? err.message : `invalid push.${key}`);
      }
      if (parsedUrl.username || parsedUrl.password) {
        throw badRequest(`push.${key} must not contain embedded credentials`);
      }
      push[key] = trimmed;
    }
    const provider = String(push.provider ?? 'none');
    const harmony = auth.device.platform === 'harmonyos' || auth.device.clientKind === 'harmonyos';
    if (provider === 'huawei' && (!harmony || typeof push.huaweiToken !== 'string' || !push.huaweiToken ||
        push.huaweiToken.length > 4096)) throw badRequest('invalid Huawei device registration');
    if (provider !== 'none') {
      const hasTarget = Boolean(push.barkUrl || push.fcmToken || push.ntfyUrl || push.endpoint || push.webhookUrl ||
        push.deviceToken || provider === 'huawei');
      if (!hasTarget) throw badRequest(`push provider ${provider} requires a token or URL`);
    }
    if (typeof body.locale === 'string' && body.locale.trim().length > 0 && body.locale.trim().length <= 32) {
      deps.db.setDeviceLocale(auth.device.id, body.locale.trim());
    }
    deps.db.db
      .prepare(
        `UPDATE devices SET device_name = ?, client_kind = ?, bundle_id = ?, app_version = ?, push_capable = ?, push_config_json = ? WHERE id = ?`,
      )
      .run(
        typeof body.name === 'string' ? body.name : auth.device.deviceName,
        harmony ? 'harmonyos' : typeof body.kind === 'string' && body.kind.toLowerCase() !== 'harmonyos'
          ? body.kind : auth.device.clientKind,
        typeof body.bundleId === 'string' ? body.bundleId : auth.device.bundleId,
        typeof body.appVersion === 'string' ? body.appVersion : auth.device.appVersion,
        body.pushCapable !== undefined ? (body.pushCapable ? 1 : 0) : auth.device.pushCapable ? 1 : 0,
        JSON.stringify(push),
        auth.device.id,
      );
    if (typeof body.foreground === 'boolean') deps.bus.setDeviceForeground(auth.device.id, body.foreground);
    const updated = deps.db.getDeviceById(auth.device.id)!;
    sendJson(res, 200, {
      deviceId: updated.id,
      name: updated.deviceName,
      kind: updated.clientKind,
      pushCapable: updated.pushCapable,
      push: updated.pushConfig,
      locale: deps.db.getDeviceLocale(updated.id) ?? null,
    });
    return true;
  }

  if (pathname === '/local/device/push/test' && method === 'POST') {
    const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
    const rawAgentId = typeof body.agentId === 'string' && body.agentId.trim() ? body.agentId.trim() : '';
    let agentId = rawAgentId;
    if (agentId) {
      deps.auth.assertAgentAccess(auth, agentId);
    } else {
      const owned = deps.db.db
        .prepare('SELECT id FROM agents WHERE owner_user_id = ? ORDER BY created_at_ms ASC LIMIT 1')
        .get(auth.user.id) as { id?: string } | undefined;
      agentId = owned?.id ?? '';
    }
    const bypassForeground = body.bypassForeground !== false;
    const fg = deps.bus.hasForegroundClient(auth.user.id);
    const suppressed = fg && !bypassForeground;
    const notificationId = uuid();
    const createdAt = new Date().toISOString();
    const notif = {
      id: notificationId,
      type: 'test',
      agentId,
      title: 'Test Notification',
      body: 'Push delivery check from RokBot Host',
      createdAt,
      deepLink: `rokbot-local://agent/${agentId}`,
    };
    deps.db.db
      .prepare(
        'INSERT INTO notifications (id, user_id, agent_id, type, title, body, deep_link, created_at_iso, created_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(notificationId, auth.user.id, agentId, 'test', notif.title, notif.body, notif.deepLink, createdAt, Date.now());
    deps.bus.publishNotification(auth.user.id, notif);
    const pushResults = suppressed || !deps.push
      ? []
      : await deps.push.dispatchToUserDevices(auth.user.id, notif);
    sendJson(res, 200, {
      ok: true,
      delivered: !suppressed,
      suppressed,
      ...(suppressed ? { reason: 'foreground' } : {}),
      provider: String(auth.device?.pushConfig?.provider ?? 'sse'),
      ...(pushResults.length > 0 ? { pushResults } : {}),
      notificationId,
    });
    return true;
  }

  if (pathname === '/local/device/revoke' && method === 'POST') {
    if (!auth.device) throw badRequest('no device bound');
    deps.db.revokeDevice(auth.device.id);
    deps.boxManager.revokeTicketsForDevice(auth.device.id);
    deps.bus.disconnectDevice(auth.device.id);
    deps.voice?.disconnectDevice(auth.device.id);
    if (auth.device.tokenHash) {
      (getMcpServerForDb(deps.db) ?? getMcpServerForBus(deps.bus))?.disconnectTokenHashes([auth.device.tokenHash]);
    }
    sendJson(res, 200, { ok: true, deviceId: auth.device.id });
    return true;
  }

  /* ------------------ 55-56. Notification Settings ------------------ */
  if (pathname === '/local/notification-settings' && (method === 'GET' || method === 'PUT')) {
    const key = `notif_settings:${auth.user.id}`;
    const cur = getUserNotificationSettings(deps.db, auth.user.id);
    if (method === 'GET') {
      sendJson(res, 200, cur);
      return true;
    }
    const body = (await readJson(req, 16 * 1024)) as Record<string, unknown>;
    let frequency = cur.frequency;
    if (body.frequency !== undefined) {
      if (
        body.frequency !== 'every-reply' &&
        body.frequency !== 'task-complete' &&
        body.frequency !== 'action-needed'
      ) {
        throw badRequest('frequency must be every-reply | task-complete | action-needed');
      }
      frequency = body.frequency;
    }
    let sound = cur.sound;
    if (body.sound !== undefined) {
      if (typeof body.sound !== 'string' || !(NOTIFICATION_SOUND_IDS as readonly string[]).includes(body.sound)) {
        throw badRequest(`sound must be one of: ${NOTIFICATION_SOUND_IDS.join(', ')}`);
      }
      sound = body.sound as NotificationSound;
    }
    let playSound = cur.playSound;
    if (body.playSound !== undefined) {
      if (typeof body.playSound !== 'boolean') throw badRequest('playSound must be boolean');
      playSound = body.playSound;
    }
    const next = { frequency, sound, playSound };
    deps.db.setJsonScope(key, next);
    deps.bus.publishNotificationSettingsEvent(auth.user.id, next);
    sendJson(res, 200, next);
    return true;
  }

  if (pathname === '/local/notification-settings/events' && method === 'GET') {
    const initial = getUserNotificationSettings(deps.db, auth.user.id);
    deps.bus.subscribeSimpleStream('notification-settings', res, auth.user.id, initial);
    return true;
  }

  const notifSoundMatch = /^\/local\/notification-sounds\/([^/]+)\.wav$/.exec(pathname);
  if (notifSoundMatch && method === 'GET') {
    const soundId = decodeURIComponent(notifSoundMatch[1]!);
    if (!(NOTIFICATION_SOUND_IDS as readonly string[]).includes(soundId) || soundId === 'none') {
      throw notFound(`unknown notification sound: ${soundId}`);
    }
    const { wav } = synthesizeDemoWav(`notification:${soundId}`, { voiceId: 'nova', speed: 1.5 });
    res.writeHead(200, {
      'Content-Type': 'audio/wav',
      'Content-Length': wav.length,
      'Cache-Control': 'public, max-age=86400',
    });
    res.end(wav);
    return true;
  }

  /* ------------------------- 57-63. Audio & Voice ------------------------- */
  if (pathname === '/local/audio/transcriptions' && method === 'POST') {
    enforceMemberMediaQuota(deps.db, auth, 'voice');
    const contentType = String(req.headers['content-type'] ?? '');
    let lang = '';
    let audioBuf: Buffer | null = null;
    let mimeType = 'audio/wav';
    let filename = '';

    if (contentType.toLowerCase().includes('multipart/form-data')) {
      try {
        const rawBody = await readBody(req, 26 * 1024 * 1024);
        const webReq = new Request('http://localhost/local/audio/transcriptions', {
          method: 'POST',
          headers: { 'content-type': contentType },
          body: new Uint8Array(rawBody),
        });
        const form = await webReq.formData();
        const langField = form.get('language');
        if (typeof langField === 'string' && langField.trim()) lang = langField.trim();
        const fileField = form.get('file');
        if (fileField instanceof Blob) {
          audioBuf = Buffer.from(await fileField.arrayBuffer());
          if (fileField.type) mimeType = fileField.type;
          if ('name' in fileField && typeof (fileField as File).name === 'string' && (fileField as File).name) {
            filename = (fileField as File).name;
          }
        }
      } catch (err) {
        if (err instanceof HttpError) throw err;
        sendJson(res, 400, { ok: false, error: 'Malformed multipart/form-data audio payload' });
        return true;
      }
    } else {
      let bodyRaw: unknown = null;
      try {
        bodyRaw = await readJson(req, 26 * 1024 * 1024);
      } catch (err) {
        if (err instanceof HttpError) throw err;
      }
      if (!bodyRaw || typeof bodyRaw !== 'object' || Array.isArray(bodyRaw)) {
        sendJson(res, 400, { ok: false, error: 'Invalid JSON request body' });
        return true;
      }
      const body = bodyRaw as Record<string, unknown>;
      lang = typeof body.language === 'string' && body.language.trim() ? body.language.trim() : '';
      const rawB64 =
        typeof body.audioBase64 === 'string'
          ? body.audioBase64
          : typeof body.audio === 'string'
            ? body.audio
            : '';
      const dataUrlMatch = /^data:([^;,]+)(?:;[^;,]+)*;base64,/i.exec(rawB64);
      const dataUrlMime = dataUrlMatch?.[1]?.trim();
      const strippedB64 = (dataUrlMatch ? rawB64.slice(dataUrlMatch[0].length) : rawB64).replace(/\s+/g, '');
      if (strippedB64) {
        if (!isValidBase64AudioString(strippedB64)) {
          sendJson(res, 400, { ok: false, error: 'Invalid base64 audio encoding' });
          return true;
        }
        audioBuf = Buffer.from(strippedB64, 'base64');
      }
      if (typeof body.mimeType === 'string' && body.mimeType.trim()) {
        mimeType = body.mimeType.trim();
      } else if (dataUrlMime) {
        mimeType = dataUrlMime;
      }
      if (typeof body.filename === 'string' && body.filename.trim()) {
        filename = body.filename.trim();
      }
    }

    if (!audioBuf || audioBuf.length === 0) {
      sendJson(res, 400, {
        ok: false,
        error: 'Audio data is required and must be valid non-empty base64 or file payload',
      });
      return true;
    }

    let sttError: string | undefined;
    const stt = await transcribeAudio(deps.db.dataDir, {
      audio: audioBuf,
      mimeType,
      filename: filename || undefined,
      language: lang || undefined,
      fetchImpl: deps.fetchImpl,
      onError: (err) => {
        sttError = err;
      },
    });
    if (stt) {
      const resolvedLang = stt.language ?? (lang || undefined);
      sendJson(res, 200, {
        ok: true,
        text: stt.text,
        ...(resolvedLang ? { language: resolvedLang } : {}),
        provider: stt.provider,
      });
      return true;
    }

    if (!sttError && (deps.kernel?.isDemoLlmMode() || process.env.ROKBOT_ALLOW_DEMO_STT === '1')) {
      sendJson(res, 200, { text: 'Transcribed audio sample.', duration: 1.2, language: lang || 'en' });
      return true;
    }
    sendJson(res, sttError ? 502 : 503, {
      ok: false,
      error: sttError || 'Speech transcription failed or STT provider is not configured',
    });
    return true;
  }

  if (pathname === '/local/audio/speech' && method === 'POST') {
    enforceMemberMediaQuota(deps.db, auth, 'voice');
    const body = (await readJson(req, 256 * 1024)) as Record<string, unknown>;
    const rawText = typeof body.text === 'string' ? body.text : typeof body.input === 'string' ? body.input : '';
    const text = rawText.trim();
    const agentId = typeof body.agentId === 'string' && body.agentId.trim() ? body.agentId.trim() : undefined;
    if (agentId) {
      deps.auth.assertAgentAccess(auth, agentId);
    }
    if (!text) {
      sendJson(res, 400, { ok: false, error: 'TTS text is empty' });
      return true;
    }
    const agentVoice = agentId ? deps.db.getAgentRecord(agentId)?.voice : undefined;
    const requestedVoice =
      typeof body.voice === 'string' && body.voice.trim()
        ? body.voice.trim()
        : typeof body.voiceId === 'string' && body.voiceId.trim()
          ? body.voiceId.trim()
          : typeof agentVoice?.voiceId === 'string' && agentVoice.voiceId.trim()
            ? agentVoice.voiceId.trim()
            : undefined;
    const rawSpeed = typeof body.speed === 'number' && Number.isFinite(body.speed)
      ? body.speed
      : typeof agentVoice?.speed === 'number' && Number.isFinite(agentVoice.speed)
        ? agentVoice.speed
        : undefined;
    const speed = rawSpeed !== undefined ? Math.max(0.25, Math.min(4.0, rawSpeed)) : undefined;

    if ((req.headers.accept ?? '').includes('application/json')) {
      const voiceExports = voiceModule as Record<string, unknown>;
      const synth = typeof voiceExports['synthesizeSpeechAudio'] === 'function'
        ? (voiceExports['synthesizeSpeechAudio'] as SynthesizeSpeechAudioFn)
        : undefined;
      let audioBuffer: Buffer;
      let contentType: string;
      let ttsError: string | undefined;
      if (typeof synth === 'function') {
        const result = await synth({
          text: text || ' ',
          voice: requestedVoice,
          speed,
          dataDir: deps.db.dataDir,
          fetchImpl: deps.fetchImpl,
          onError: (err: string) => {
            ttsError = err;
          },
        } as Parameters<SynthesizeSpeechAudioFn>[0]);
        if (ttsError && result.isFallback) {
          const status = ttsError === 'TTS text is empty' ? 400 : 502;
          sendJson(res, status, { ok: false, error: ttsError });
          return true;
        }
        audioBuffer = result.buffer;
        contentType = result.contentType || 'audio/mpeg';
      } else {
        const demo = synthesizeDemoWav(text || ' ', { voiceId: requestedVoice, speed });
        audioBuffer = demo.wav;
        contentType = 'audio/wav';
      }
      sendJson(res, 200, { audio: audioBuffer.toString('base64'), mimeType: contentType });
      return true;
    }

    const abortController = new AbortController();
    const onResClose = () => {
      if (!res.writableEnded) abortController.abort();
    };
    const onReqAborted = () => abortController.abort();
    res.once('close', onResClose);
    req.once('aborted', onReqAborted);
    let headersSent = false;
    let ttsError: string | undefined;
    try {
      for await (const chunk of synthesizeSpeechRawStreamAudio({
        text,
        voice: requestedVoice,
        speed,
        signal: abortController.signal,
        dataDir: deps.db.dataDir,
        fetchImpl: deps.fetchImpl,
        allowDemoFallback: false,
        onError: (err: string) => {
          if (!ttsError) ttsError = err;
        },
      })) {
        if (abortController.signal.aborted || res.destroyed) return true;
        if (!headersSent) {
          headersSent = true;
          res.writeHead(200, {
            'Content-Type': chunk.contentType || 'audio/mpeg',
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
          });
        }
        const ok = res.write(chunk.data);
        if (!ok && !abortController.signal.aborted && !res.destroyed) {
          await new Promise<void>((resolve) => {
            const finish = () => {
              res.removeListener('drain', finish);
              res.removeListener('close', finish);
              res.removeListener('error', finish);
              abortController.signal.removeEventListener('abort', finish);
              resolve();
            };
            res.once('drain', finish);
            res.once('close', finish);
            res.once('error', finish);
            abortController.signal.addEventListener('abort', finish, { once: true });
          });
        }
      }
      if (!headersSent && !abortController.signal.aborted && !res.destroyed) {
        if (ttsError && ttsError !== 'TTS provider is unavailable') {
          const status = ttsError === 'TTS text is empty' ? 400 : 502;
          sendJson(res, status, { ok: false, error: ttsError });
          return true;
        }
        const demo = synthesizeDemoWav(text || ' ', { voiceId: requestedVoice, speed });
        res.writeHead(200, {
          'Content-Type': 'audio/wav',
          'Content-Length': demo.wav.length,
          'Cache-Control': 'no-store',
        });
        res.end(demo.wav);
        return true;
      }
      if (!res.destroyed && !res.writableEnded) {
        res.end();
      }
    } catch (err) {
      if (!headersSent && !res.destroyed && !res.writableEnded) {
        sendJson(res, 502, { ok: false, error: err instanceof Error ? err.message : String(err) });
      } else if (!res.destroyed) {
        res.destroy();
      }
    } finally {
      res.removeListener('close', onResClose);
      req.removeListener('aborted', onReqAborted);
    }
    return true;
  }

  if (pathname === '/local/audio/speech/stream' && method === 'POST') {
    enforceMemberMediaQuota(deps.db, auth, 'voice');
    const body = (await readJson(req, 256 * 1024)) as Record<string, unknown>;
    const rawText = typeof body.text === 'string' ? body.text : typeof body.input === 'string' ? body.input : '';
    const text = rawText.trim();
    const agentId = typeof body.agentId === 'string' && body.agentId.trim() ? body.agentId.trim() : undefined;
    if (agentId) {
      deps.auth.assertAgentAccess(auth, agentId);
    }
    const agentVoice = agentId ? deps.db.getAgentRecord(agentId)?.voice : undefined;
    const requestedVoice =
      typeof body.voice === 'string' && body.voice.trim()
        ? body.voice.trim()
        : typeof body.voiceId === 'string' && body.voiceId.trim()
          ? body.voiceId.trim()
          : typeof agentVoice?.voiceId === 'string' && agentVoice.voiceId.trim()
            ? agentVoice.voiceId.trim()
            : undefined;
    const rawSpeed = typeof body.speed === 'number' && Number.isFinite(body.speed)
      ? body.speed
      : typeof agentVoice?.speed === 'number' && Number.isFinite(agentVoice.speed)
        ? agentVoice.speed
        : undefined;
    const speed = rawSpeed !== undefined ? Math.max(0.25, Math.min(4.0, rawSpeed)) : undefined;
    const result = deps.voice.createSpeechStream({
      text: text || ' ',
      voice: requestedVoice,
      speed,
      userId: auth.user.id,
    });
    sendJson(res, 200, result);
    return true;
  }

  if (
    (pathname === '/local/audio/speech/stream' || pathname === '/local/voice/replay/stream') &&
    (method === 'GET' || method === 'HEAD')
  ) {
    const ticket = url.searchParams.get('ticket') ?? '';
    await serveStreamTicket(req, res, deps.voice, ticket);
    return true;
  }

  if (pathname === '/local/voice/session' && method === 'POST') {
    enforceMemberMediaQuota(deps.db, auth, 'voice');
    const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
    const agentId = String(body.agentId ?? '');
    deps.auth.assertAgentAccess(auth, agentId);
    const incomingCallId =
      typeof body.incomingCallId === 'string' && body.incomingCallId.trim()
        ? body.incomingCallId.trim()
        : undefined;
    const sess = deps.voice.createSession({
      agentId,
      userId: auth.user.id,
      deviceId: auth.device?.id ?? null,
      audioProcessing: typeof body.audioProcessing === 'string' ? body.audioProcessing : 'native-aec-v1',
      voice: body.voice,
      origin,
      incomingCallId,
    });
    sendJson(res, 200, sess);
    return true;
  }

  if (pathname === '/local/voice/incoming' && method === 'GET') {
    sendJson(res, 200, { ok: true, call: deps.voice.getActiveIncomingCallForUser(auth.user.id) });
    return true;
  }

  const incRespMatch = /^\/local\/voice\/incoming\/([^/]+)\/respond$/.exec(pathname);
  if (incRespMatch && method === 'POST') {
    const callId = decodeURIComponent(incRespMatch[1]!);
    const body = (await readJson(req, 8 * 1024)) as Record<string, unknown>;
    const action = body.action === 'accept' || body.action === 'decline' ? body.action : null;
    if (!action) throw badRequest('action must be "accept" or "decline"');
    const result = deps.voice.respondToIncomingCall({
      callId,
      userId: auth.user.id,
      action,
      deviceId: auth.device?.id ?? null,
    });
    if (!result.ok) {
      throw new HttpError(result.status, result.error);
    }
    sendJson(res, 200, {
      ok: true,
      callId: result.call.callId,
      status: result.call.status,
      alreadyResolved: result.alreadyResolved,
      call: result.call,
    });
    return true;
  }

  if (pathname === '/local/voice/status' && method === 'GET') {
    sendJson(res, 200, deps.voice.getStatus());
    return true;
  }

  if (pathname === '/local/voice/options' && method === 'GET') {
    sendJson(res, 200, getVoiceOptions(deps.db.dataDir));
    return true;
  }

  if (pathname === '/local/voice/preference' && method === 'PUT') {
    const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
    const agentId = String(body.agentId ?? '');
    const rec = deps.auth.assertAgentAccess(auth, agentId);
    const voiceInput =
      body.voice && typeof body.voice === 'object' ? (body.voice as Record<string, unknown>) : body;
    const voice = normalizeVoicePreference(voiceInput, normalizeVoicePreference(rec.voice));
    deps.db.updateAgentFields(agentId, { voice: { ...voice } });
    const applied = deps.voice.updateActiveSessionVoice(agentId, voice);
    sendJson(res, 200, { ok: true, applied, voice });
    return true;
  }

  if (pathname === '/local/voice/replay' && method === 'POST') {
    enforceMemberMediaQuota(deps.db, auth, 'voice');
    const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
    const agentId = String(body.agentId ?? '');
    deps.auth.assertAgentAccess(auth, agentId);
    const speaker = body.speaker === 'user' ? 'user' : 'assistant';
    const text = String(body.text ?? '');
    const replay = await deps.voice.replayTurnAsync({
      agentId,
      speaker,
      text,
      voice: body.voice,
      callId: typeof body.callId === 'string' ? body.callId : undefined,
    });
    sendJson(res, 200, replay);
    return true;
  }

  if (pathname === '/local/voice/replay/stream' && method === 'POST') {
    enforceMemberMediaQuota(deps.db, auth, 'voice');
    const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
    const agentId = String(body.agentId ?? '');
    deps.auth.assertAgentAccess(auth, agentId);
    const speaker = body.speaker === 'user' ? 'user' : 'assistant';
    const text = String(body.text ?? '');
    const result = await deps.voice.createReplayStreamAsync({
      agentId,
      speaker,
      text,
      voice: body.voice,
      userId: auth.user.id,
    });
    sendJson(res, 200, result);
    return true;
  }

  if (pathname === '/local/voice/memo/ticket' && method === 'POST') {
    const body = (await readJson(req, 16 * 1024)) as Record<string, unknown>;
    const agentId = typeof body.agentId === 'string' ? body.agentId.trim() : '';
    const entryId = typeof body.entryId === 'string' ? body.entryId.trim() : '';
    if (!agentId || !entryId) {
      throw badRequest('agentId and entryId are required');
    }
    deps.auth.assertAgentAccess(auth, agentId);
    const hasLive = Boolean(deps.kernel.tools.getLiveVoiceMemoStream(agentId, entryId));
    const hasEntry = Boolean(deps.db.getTranscriptEntry(agentId, entryId));
    if (!hasLive && !hasEntry) {
      throw notFound('voice memo not found');
    }
    let secret = deps.db.getJsonScope<{ key?: string }>('audio_ticket_secret', {}).key;
    if (!secret) {
      secret = newToken();
      deps.db.setJsonScope('audio_ticket_secret', { key: secret });
    }
    const exp = String(Date.now() + 5 * 60 * 1000);
    const ticket = createHmac('sha256', secret).update(`memo|${agentId}|${entryId}|${exp}`).digest('hex');
    const streamUrl = `/local/voice/memo/stream?agentId=${encodeURIComponent(agentId)}&entryId=${encodeURIComponent(entryId)}&exp=${exp}&ticket=${encodeURIComponent(ticket)}`;
    sendJson(res, 200, { ok: true, ticket, exp: Number(exp), streamUrl });
    return true;
  }

  if (pathname === '/local/voice/memo/stream' && (method === 'GET' || method === 'HEAD')) {
    const agentId = url.searchParams.get('agentId') ?? '';
    const entryId = url.searchParams.get('entryId') ?? '';
    deps.auth.assertAgentAccess(auth, agentId);
    await serveVoiceMemoStream(req, res, {
      agentId,
      entryId,
      kernel: deps.kernel,
      db: deps.db,
      attachments: deps.attachments,
    });
    return true;
  }

  if (pathname === '/local/voice/memo/retry' && method === 'POST') {
    enforceMemberMediaQuota(deps.db, auth, 'voice');
    const body = (await readJson(req, 16 * 1024)) as Record<string, unknown>;
    const agentId = typeof body.agentId === 'string' ? body.agentId.trim() : '';
    const entryId = typeof body.entryId === 'string' ? body.entryId.trim() : '';
    if (!agentId || !entryId) {
      sendJson(res, 400, { ok: false, error: 'agentId and entryId are required' });
      return true;
    }
    deps.auth.assertAgentAccess(auth, agentId);
    const result = deps.kernel.tools.retryVoiceMemoSynthesis(agentId, entryId, auth.user.id);
    if (!result.ok) {
      sendJson(res, result.statusCode ?? 400, { ok: false, error: result.error ?? 'Retry failed' });
      return true;
    }
    sendJson(res, 200, { ok: true, status: result.status, entry: result.entry });
    return true;
  }

  /* ------------------------- 65. Avatar Generate ------------------------- */
  if (pathname === '/local/avatar/generate' && method === 'POST') {
    enforceMemberMediaQuota(deps.db, auth, 'avatar');
    const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
    const prompt = String(body.prompt ?? '').trim();
    if (!prompt) {
      sendJson(res, 400, { error: { error: 'prompt required' } }, { 'x-rokbot-avatar-failure': 'invalid' });
      return true;
    }
    const generated = await generateMediaImage(deps.db.dataDir, {
      prompt,
      size: typeof body.size === 'string' ? body.size : undefined,
      fetchImpl: deps.fetchImpl,
    });
    if (generated) {
      const imageBase64 = generated.buffer.toString('base64');
      sendJson(res, 200, {
        ok: true,
        imageBase64,
        dataUrl: `data:${generated.mimeType};base64,${imageBase64}`,
        model: generated.model,
      });
      return true;
    }
    const png = generateArtisticAvatarPng(prompt, 256);
    const imageBase64 = png.toString('base64');
    sendJson(res, 200, { ok: true, imageBase64, dataUrl: `data:image/png;base64,${imageBase64}` });
    return true;
  }

  /* ------------------------- 65b. Mobile Widget Deck ------------------------- */
  if (pathname === '/local/widget/deck' && method === 'GET') {
    const rawLimit = Number(url.searchParams.get('limit'));
    const deck = buildWidgetDeck(deps.db, {
      userId: auth.user.id,
      role: auth.user.role,
      timeZone: url.searchParams.get('tz') ?? url.searchParams.get('timeZone'),
      context: url.searchParams.get('ctx') ?? url.searchParams.get('context'),
      limit: Number.isFinite(rawLimit) && rawLimit > 0 ? rawLimit : undefined,
    });
    sendJson(res, 200, deck);
    return true;
  }

  return false;
}
