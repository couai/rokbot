export const ADMIN_UI_CAP_VOICE_MEDIA_RENDER_JS = `
  /* ========================== 3. VOICE & MEDIA PAGE (UNIFIED PROVIDER SELECTOR) ========================== */
  function hasMediaKeyConfigured(sec) {
    if (!sec) return false;
    return Boolean(sec.hasApiKey || sec.apiKeyConfigured || (typeof sec.apiKey === 'string' && sec.apiKey.length > 0));
  }

  function mediaModelsForProviderAndModality(providerId, modality) {
    if (!providerId || providerId === '__custom__') return [];
    var syncedMap = state.syncedCatalogs || (state.modelResp && state.modelResp.syncedCatalogs) || {};
    var cat = syncedMap[providerId];
    if (!cat || !Array.isArray(cat.models)) return [];
    return cat.models.filter(function (m) { return m && m.modality === modality && !m.hidden; });
  }

  function getUiMediaProvDesc(providerKind) {
    var key = String(providerKind || '').trim().toLowerCase();
    var list = (MEDIA_PROVIDER_REGISTRY && MEDIA_PROVIDER_REGISTRY.providers) || [];
    for (var i = 0; i < list.length; i++) {
      if (list[i].id === key) return list[i];
    }
    return null;
  }

  function getUiMediaProtocolsForSection(secKey, currentVal) {
    var list = (MEDIA_PROVIDER_REGISTRY && MEDIA_PROVIDER_REGISTRY.providers) || [];
    var out = [];
    var seen = {};
    list.forEach(function (p) {
      if (p.sections && p.sections.indexOf(secKey) !== -1) {
        out.push({ id: p.id, label: p.labelZh ? t(p.labelZh, p.label) : p.label });
        seen[p.id] = true;
      }
    });
    var cur = String(currentVal || '').trim();
    if (cur && !seen[cur]) out.push({ id: cur, label: cur });
    return out;
  }

  function getUiWebSearchProtocols(currentVal) {
    var list = (MEDIA_PROVIDER_REGISTRY && MEDIA_PROVIDER_REGISTRY.webSearch) || [];
    var out = list.map(function (w) { return [w.id, w.label]; });
    var cur = String(currentVal || '').trim();
    if (cur && !out.some(function (entry) { return entry[0] === cur; })) {
      out.push([cur, cur]);
    }
    return out;
  }

  function resolveUiTtsCacheKey(conn) {
    if (!conn) return 'default';
    return conn.providerId || conn.provider || 'default';
  }

  function getSavedTtsVoicesForConn(sec, conn) {
    var voicesCache = state.mediaVoicesCache || {};
    var ck = resolveUiTtsCacheKey(conn);
    var entry = voicesCache[ck] || (conn && conn.provider ? voicesCache[conn.provider] : null) || null;
    if (entry && Array.isArray(entry.voices) && entry.voices.length > 0) {
      return entry.voices;
    }
    if (sec && Array.isArray(sec.voiceCandidates) && sec.voiceCandidates.length > 0) {
      return sec.voiceCandidates.map(function (c) {
        var refId = String((c && (c.referenceId || c.voice || c.id)) || '').trim();
        var cid = String((c && c.id) || refId).trim();
        return Object.assign({}, c, {
          id: cid,
          referenceId: refId || cid,
          voice: String((c && c.voice) || refId || cid).trim(),
          name: String((c && c.name) || refId || cid).trim()
        });
      }).filter(function (c) { return Boolean(c.id); });
    }
    if (conn && conn.provider === 'fish' && voicesCache.fish && Array.isArray(voicesCache.fish.voices)) {
      return voicesCache.fish.voices;
    }
    return [];
  }

  function detectUiMediaProviderKind(prov) {
    var base = String((prov && prov.baseUrl) || '').toLowerCase();
    var oid = String((prov && prov.oauthProviderId) || '').toLowerCase();
    var pid = String((prov && prov.id) || '').toLowerCase();
    var list = (MEDIA_PROVIDER_REGISTRY && MEDIA_PROVIDER_REGISTRY.providers) || [];
    if (oid) {
      for (var i = 0; i < list.length; i++) {
        var oids = list[i].matchOAuthIds || [];
        if (oids.some(function (x) { return oid === String(x).toLowerCase(); })) return list[i].id;
      }
    }
    for (var j = 0; j < list.length; j++) {
      var hosts = list[j].matchHosts || [];
      if (hosts.some(function (h) { return base.indexOf(String(h).toLowerCase()) !== -1; })) return list[j].id;
      var mids = list[j].matchIds || [];
      if (pid && mids.some(function (m) { return pid.indexOf(String(m).toLowerCase()) !== -1; })) return list[j].id;
    }
    return 'openai';
  }

  function deriveUiMediaEndpoint(secKey, providerKind, rawBase) {
    var cleanBase = String(rawBase || '').replace(/\\/+$/, '');
    var origin = cleanBase.replace(/\\/v1$/i, '');
    try { origin = new URL(cleanBase).origin; } catch (e) {}
    var desc = getUiMediaProvDesc(providerKind) || getUiMediaProvDesc('openai');
    var fallbackDesc = getUiMediaProvDesc('openai');
    var tpl = (desc && desc.endpointTemplates && desc.endpointTemplates[secKey]) || (fallbackDesc && fallbackDesc.endpointTemplates && fallbackDesc.endpointTemplates[secKey]);
    if (!tpl) return { baseUrl: cleanBase, endpoint: cleanBase };
    if (tpl.alreadyTerminalPattern && new RegExp(tpl.alreadyTerminalPattern, 'i').test(cleanBase)) {
      return { baseUrl: cleanBase, endpoint: cleanBase };
    }
    if (tpl.mode === 'fixed' && tpl.fixedUrl) {
      return { baseUrl: cleanBase, endpoint: tpl.fixedUrl };
    }
    if (tpl.mode === 'origin-path') {
      return { baseUrl: cleanBase, endpoint: origin + (tpl.path || '') };
    }
    if (tpl.mode === 'websocket') {
      var wsBase = cleanBase.replace(/^https:\\/\\//i, 'wss://').replace(/^http:\\/\\//i, 'ws://');
      var suffix = tpl.path || '/realtime';
      var wsUrl = wsBase.slice(-suffix.length) === suffix ? wsBase : (wsBase + suffix);
      return { baseUrl: wsUrl, endpoint: wsUrl, url: wsUrl };
    }
    if (tpl.mode === 'base-as-is') {
      return { baseUrl: cleanBase, endpoint: cleanBase };
    }
    return { baseUrl: cleanBase, endpoint: cleanBase + (tpl.path || '') };
  }

  async function loadMedia() {
    var tasks = [
      api('/media-config').catch(function () { return null; }),
      api('/model').catch(function () { return null; }),
      api('/media-config/voices').catch(function () { return { cache: {} }; })
    ];
    if (!state.providerCatalog || state.providerCatalog.length === 0) {
      tasks.push(api('/model/providers/catalog').catch(function () { return null; }));
    }
    var results = await Promise.all(tasks);
    if (results[0]) {
      state.mediaConfig = (results[0].config && typeof results[0].config === 'object') ? results[0].config : (results[0] || {});
    } else {
      var settings = await api('/tenant-settings').catch(function () { return {}; });
      state.mediaConfig = settings.mediaConfig || {
        realtimeVoice: { enabled: false, baseUrl: '', model: 'gpt-4o-realtime-preview', voice: 'alloy' },
        stt: { enabled: false, provider: 'host-native', baseUrl: '', model: 'whisper-1', language: 'auto' },
        tts: { enabled: false, provider: 'host-native', baseUrl: '', model: 'tts-1', voice: 'alloy', speed: 1.0 },
        imageGen: { enabled: false, provider: 'openai', baseUrl: '', model: 'gpt-image-1' },
        webSearch: { enabled: false, provider: 'duckduckgo', maxResults: 5 }
      };
    }
    if (results[1]) {
      state.modelResp = results[1];
      state.syncedCatalogs = (results[1] && results[1].syncedCatalogs) || {};
    }
    state.mediaVoicesCache = (results[2] && results[2].cache) || {};
    if (results[3] && Array.isArray(results[3].commonProviders)) {
      state.providerCatalog = results[3].commonProviders;
    }
    state.mediaAdvOpen = state.mediaAdvOpen || {};
    state.mediaTestResults = state.mediaTestResults || {};
    state.mediaConnTestResults = state.mediaConnTestResults || {};
    if (typeof state.mediaExpandedKey !== 'string') state.mediaExpandedKey = '';
    state.mediaSelectedConnId = state.mediaSelectedConnId || {};
    state.mediaPendingApiKeys = state.mediaPendingApiKeys || {};
    state.ttsVoiceScope = state.ttsVoiceScope || 'all';
    state.ttsVoiceQuery = state.ttsVoiceQuery || '';
    state.ttsFetchLang = state.ttsFetchLang != null ? state.ttsFetchLang : 'zh';
    state.ttsFetchQuery = state.ttsFetchQuery || '';
    state.ttsFetchedPreview = state.ttsFetchedPreview || null;
    state.ttsFetchSelectedIds = state.ttsFetchSelectedIds || {};
    state.ttsTestText = state.ttsTestText || t('你好，欢迎使用 RokBot 语音合成，当前正在试听音色效果。', 'Hello, welcome to RokBot text-to-speech. This is a voice preview.');
    state.ttsAudioPreview = state.ttsAudioPreview || null;
    state.ttsPlayingVoiceId = state.ttsPlayingVoiceId || '';
    state.ttsLoadingVoiceId = state.ttsLoadingVoiceId || '';
    state.ttsEditVoicesMode = Boolean(state.ttsEditVoicesMode);
    state._ttsPreviewSeq = state._ttsPreviewSeq || 0;
    state._ttsPreviewCache = state._ttsPreviewCache || {};
    state.mediaDirty = Boolean(state.mediaDirty);
    state.sttTestResult = state.sttTestResult || null;
    state.sttRecording = Boolean(state.sttRecording);
    state.sttRecSeconds = state.sttRecSeconds || 0;
    state.imgTestPrompt = state.imgTestPrompt || t('一只戴着墨镜在海边喝冰美式的柴犬，胶片摄影风格，阳光明媚，高清细节', 'A Shiba Inu wearing sunglasses drinking iced coffee on a sunny beach, film photography, crisp detail');
    state.imgTestResult = state.imgTestResult || null;
    state.vidTestPrompt = state.vidTestPrompt || t('阳光洒在海面上的缓慢航拍镜头，海浪轻拍金色沙滩，电影感画质', 'Slow aerial drone shot over a sunlit ocean with gentle waves hitting a golden beach, cinematic quality');
    state.vidTestResult = state.vidTestResult || null;
    state.wsTestQuery = state.wsTestQuery || t('今日 AI 科技新闻', 'today AI technology news');
    state.wsTestResult = state.wsTestResult || null;
  }

  function renderTtsAudioSlotHtml() {
    var ttsAud = state.ttsAudioPreview;
    if (!ttsAud) return '';
    if (ttsAud.error) {
      return '<div class="media-test-output err">' + esc(ttsAud.error) + '</div>';
    }
    if (ttsAud.loading) {
      return '<div class="media-test-output" style="color:var(--text-muted)">' + esc(t('正在合成试听音频: ', 'Synthesizing preview: ') + (ttsAud.label || '')) + '</div>';
    }
    return '<div class="media-audio-bar">' +
      '<div class="row" style="justify-content:space-between;font-size:11.5px;color:var(--text-secondary)"><span>' + esc(ttsAud.label || t('试听音频', 'Preview')) + '</span><span>' + esc((ttsAud.latencyMs != null ? (ttsAud.latencyMs + 'ms') : '') + (ttsAud.bytes ? (' · ' + Math.round(ttsAud.bytes / 1024) + 'KB') : '')) + '</span></div>' +
      '<div class="rok-audio">' +
      '<audio id="ttsPreviewAudioEl" preload="metadata" class="hidden" src="' + esc(ttsAud.src) + '"></audio>' +
      '<button type="button" class="rok-audio-play" aria-label="' + esc(t('播放', 'Play')) + '"></button>' +
      '<div class="rok-audio-track" role="slider" aria-label="' + esc(t('播放进度', 'Audio progress')) + '"><div class="rok-audio-fill"></div></div>' +
      '<span class="rok-audio-time">0:00 / 0:00</span>' +
      '</div></div>';
  }

  function renderSttResultHtml() {
    var sttRes = state.sttTestResult;
    if (!sttRes) return '';
    if (sttRes.loading) {
      return '<div class="media-test-output" style="color:var(--text-muted)">' + esc(sttRes.message || t('正在识别音频...', 'Transcribing audio...')) + '</div>';
    }
    if (sttRes.ok) {
      return '<div class="media-test-output">' +
        '<div style="font-weight:600;margin-bottom:2px">' + esc(sttRes.text || t('（未识别到文字）', '(empty transcript)')) + '</div>' +
        '<div style="font-size:11px;color:var(--text-muted)">' + esc((sttRes.language ? ('lang=' + sttRes.language + ' · ') : '') + (sttRes.latencyMs != null ? (sttRes.latencyMs + 'ms') : '') + (sttRes.usedAutoSample ? t(' · TTS合成样本联动', ' · TTS loopback') : '')) + '</div></div>';
    }
    return '<div class="media-test-output err">' + esc(sttRes.error || t('识别失败', 'Transcription failed')) + '</div>';
  }

  function renderImgResultHtml() {
    var imgRes = state.imgTestResult;
    if (!imgRes) return '';
    if (imgRes.loading) {
      var elapsed = imgRes.elapsedSec != null ? imgRes.elapsedSec : 0;
      return '<div class="media-test-output" style="color:var(--text-muted)" id="imgGenLoadingMsg">' + esc(t('正在生成测试图片（' + elapsed + 's，通常需要 10-35 秒）...', 'Generating test image (' + elapsed + 's, typically 10-35s)...')) + '</div>';
    }
    if (imgRes.ok) {
      return '<div class="media-test-img-wrap">' +
        '<a href="' + esc(imgRes.src) + '" target="_blank" rel="noopener"><img class="media-test-img-preview" src="' + esc(imgRes.src) + '" alt="test" /></a>' +
        '<span style="font-size:11px;color:var(--text-muted)">' + esc((imgRes.model || '') + (imgRes.latencyMs != null ? (' · ' + (imgRes.latencyMs / 1000).toFixed(1) + 's') : '') + (imgRes.bytes ? (' · ' + Math.round(imgRes.bytes / 1024) + 'KB') : '')) + '</span></div>';
    }
    return '<div class="media-test-output err">' + esc(imgRes.error || t('生图失败', 'Image generation failed')) + '</div>';
  }

  function renderVidResultHtml() {
    var vidRes = state.vidTestResult;
    if (!vidRes) return '';
    if (vidRes.loading) {
      return '<div class="media-test-output" style="color:var(--text-muted)">' + esc(t('正在提交视频生成任务并轮询状态（通常需要 20-90 秒）...', 'Submitting video generation job and polling...')) + '</div>';
    }
    if (vidRes.ok) {
      if (vidRes.videoUrl) {
        return '<div class="media-test-output">' +
          '<div style="font-size:11.5px;color:var(--success);margin-bottom:4px">' + esc(t('视频生成完成', 'Video ready') + (vidRes.model ? (' · ' + vidRes.model) : '') + (vidRes.latencyMs != null ? (' · ' + (vidRes.latencyMs / 1000).toFixed(1) + 's') : '')) + '</div>' +
          '<video class="media-video-preview" controls src="' + esc(vidRes.videoUrl) + '"></video>' +
          '<div style="margin-top:4px;font-size:11px"><a href="' + esc(vidRes.videoUrl) + '" target="_blank" rel="noopener">' + esc(t('新窗口打开视频 ↗', 'Open video ↗')) + '</a></div>' +
          '</div>';
      }
      return '<div class="media-test-output">' +
        '<div>' + esc(t('任务已提交: ', 'Job submitted: ') + (vidRes.jobId || 'pending') + ' (' + (vidRes.status || 'processing') + ')') + '</div>' +
        (vidRes.pollingUrl ? '<div class="mono" style="font-size:11px;color:var(--text-muted);margin-top:2px">' + esc(vidRes.pollingUrl) + '</div>' : '') +
        '</div>';
    }
    return '<div class="media-test-output err">' + esc(vidRes.error || t('视频生成失败', 'Video generation failed')) + '</div>';
  }

  function renderWsResultHtml() {
    var wsRes = state.wsTestResult;
    if (!wsRes) return '';
    if (wsRes.loading) {
      return '<div class="media-test-output" style="color:var(--text-muted)">' + esc(t('正在搜索...', 'Searching...')) + '</div>';
    }
    if (wsRes.ok) {
      return '<div class="media-search-results">' +
        (wsRes.answer ? '<div class="media-test-output">' + esc(wsRes.answer) + '</div>' : '') +
        ((wsRes.results && wsRes.results.length > 0)
          ? wsRes.results.slice(0, 5).map(function (it) {
              return '<div class="media-search-item"><a href="' + esc(it.url || '#') + '" target="_blank" rel="noopener">' + esc(it.title || it.url) + '</a>' +
                (it.snippet ? '<div style="color:var(--text-secondary);margin-top:2px">' + esc(String(it.snippet).slice(0, 140)) + '</div>' : '') +
                '</div>';
            }).join('')
          : (!wsRes.answer ? '<div class="media-test-output" style="color:var(--text-muted)">' + esc(t('未返回结果', 'No results returned')) + '</div>' : '')) +
        '<div style="font-size:11px;color:var(--text-muted)">' + esc((wsRes.provider || '') + (wsRes.latencyMs != null ? (' · ' + wsRes.latencyMs + 'ms') : '')) + '</div></div>';
    }
    return '<div class="media-test-output err">' + esc(wsRes.error || t('搜索失败', 'Search failed')) + '</div>';
  }

  function encodeAudioBufferToWav(audioBuffer) {
    var srcRate = audioBuffer.sampleRate || 48000;
    var dstRate = 16000;
    var ch0 = audioBuffer.getChannelData(0);
    var ratio = srcRate / dstRate;
    var dstLen = Math.max(1, Math.round(ch0.length / ratio));
    var out = new Int16Array(dstLen);
    for (var i = 0; i < dstLen; i++) {
      var idx = Math.min(ch0.length - 1, Math.floor(i * ratio));
      var s = Math.max(-1, Math.min(1, ch0[idx]));
      out[i] = s < 0 ? s * 0x8000 : s * 0x7FFF;
    }
    var buf = new ArrayBuffer(44 + out.length * 2);
    var v = new DataView(buf);
    var ws = function (off, str) { for (var j = 0; j < str.length; j++) v.setUint8(off + j, str.charCodeAt(j)); };
    ws(0, 'RIFF'); v.setUint32(4, 36 + out.length * 2, true); ws(8, 'WAVE');
    ws(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
    v.setUint32(24, dstRate, true); v.setUint32(28, dstRate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
    ws(36, 'data'); v.setUint32(40, out.length * 2, true);
    var off = 44;
    for (var k = 0; k < out.length; k++) { v.setInt16(off, out[k], true); off += 2; }
    return new Blob([buf], { type: 'audio/wav' });
  }

  function blobToBase64(blob) {
    return new Promise(function (resolve, reject) {
      var reader = new FileReader();
      reader.onload = function () { resolve(String(reader.result || '')); };
      reader.onerror = function () { reject(new Error(t('读取音频失败', 'Failed to read audio'))); };
      reader.readAsDataURL(blob);
    });
  }

  function renderMediaTestBadge(kind) {
    var r = state.mediaTestResults && state.mediaTestResults[kind];
    if (!r) return '<span class="inline-test-result" id="mediaTestRes_' + esc(kind) + '"></span>';
    if (r.testing) {
      return '<span class="inline-test-result badge" id="mediaTestRes_' + esc(kind) + '">' + esc(t('测试中...', 'Testing...')) + '</span>';
    }
    if (r.ok) {
      return '<span class="inline-test-result badge badge-success" id="mediaTestRes_' + esc(kind) + '">' + esc(t('连通正常', 'OK') + (r.latencyMs != null ? (' · ' + r.latencyMs + 'ms') : '')) + '</span>';
    }
    return '<span class="inline-test-result badge badge-danger" id="mediaTestRes_' + esc(kind) + '" title="' + esc(r.error || r.message || '') + '">' + esc(t('失败: ', 'Failed: ') + String(r.error || r.message || 'Error').slice(0, 48)) + '</span>';
  }

  var MEDIA_CAP_DEFS = [
    { key: 'realtimeVoice', titleZh: '实时语音', titleEn: 'Realtime Voice', subZh: '低延迟 WebSocket 通话', subEn: 'Realtime WebSocket call', modality: 'realtime', color: '#6366F1', bg: 'rgba(99, 102, 241, 0.12)', builtinLabelZh: '内置 / 组合链路', builtinLabelEn: 'Built-in / Pipeline', iconSvg: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"><path d="M12 3a3 3 0 0 0-3 3v6a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3Z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/><path d="M12 19v3"/></svg>' },
    { key: 'stt', titleZh: '语音识别 (STT)', titleEn: 'Speech-to-Text', subZh: '语音转文字', subEn: 'Audio transcription', modality: 'stt', color: '#0EA5E9', bg: 'rgba(14, 165, 233, 0.12)', builtinLabelZh: '内置 Host Native', builtinLabelEn: 'Built-in Host Native', iconSvg: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"><path d="M3 12h2"/><path d="M7 8v8"/><path d="M11 5v14"/><path d="M15 9v6"/><path d="M19 12h2"/></svg>' },
    { key: 'tts', titleZh: '语音合成 (TTS)', titleEn: 'Text-to-Speech', subZh: '自然音色朗读与语音条', subEn: 'Natural voices & memos', modality: 'tts', color: '#10B981', bg: 'rgba(16, 185, 129, 0.12)', builtinLabelZh: '内置 Host Native', builtinLabelEn: 'Built-in Host Native', iconSvg: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M11 5 6 9H2v6h4l5 4V5Z"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/></svg>' },
    { key: 'imageGen', titleZh: '图像生成', titleEn: 'Image Generation', subZh: '文生图与配图', subEn: 'Text-to-image', modality: 'image', color: '#8B5CF6', bg: 'rgba(139, 92, 246, 0.12)', builtinLabelZh: '内置 Demo / 手动', builtinLabelEn: 'Built-in Demo / Manual', iconSvg: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="3"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="m21 15-5-5L5 21"/></svg>' },
    { key: 'videoGen', titleZh: '视频生成', titleEn: 'Video Generation', subZh: '文生视频任务', subEn: 'Text-to-video', modality: 'video', color: '#F59E0B', bg: 'rgba(245, 158, 11, 0.13)', builtinLabelZh: 'OpenRouter / 手动', builtinLabelEn: 'OpenRouter / Manual', iconSvg: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="5" width="15" height="14" rx="2.5"/><path d="m17 10 5-3v10l-5-3"/></svg>' },
    { key: 'webSearch', titleZh: '联网搜索', titleEn: 'Web Search', subZh: '实时检索与摘要', subEn: 'Live web search', modality: 'web', color: '#14B8A6', bg: 'rgba(20, 184, 166, 0.12)', builtinLabelZh: 'DuckDuckGo 默认', builtinLabelEn: 'DuckDuckGo Default', iconSvg: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M3.6 9h16.8"/><path d="M3.6 15h16.8"/><path d="M12 3a14 14 0 0 1 0 18"/><path d="M12 3a14 14 0 0 0 0 18"/></svg>' }
  ];

  function getMediaCapDef(secKey) {
    for (var i = 0; i < MEDIA_CAP_DEFS.length; i++) {
      if (MEDIA_CAP_DEFS[i].key === secKey) return MEDIA_CAP_DEFS[i];
    }
    return MEDIA_CAP_DEFS[0];
  }

  function mediaSectionDefaultConn(secKey) {
    if (secKey === 'realtimeVoice') return { enabled: true, provider: 'openai', baseUrl: '', endpoint: '', url: '', model: 'gpt-4o-realtime-preview', voice: 'alloy' };
    if (secKey === 'stt') return { enabled: true, provider: 'host-native', baseUrl: '', endpoint: '', model: 'whisper-1', language: 'auto' };
    if (secKey === 'tts') return { enabled: true, provider: 'host-native', baseUrl: '', endpoint: '', model: 'tts-1', voice: 'alloy', speed: 1.0 };
    if (secKey === 'imageGen') return { enabled: true, provider: 'demo', baseUrl: '', endpoint: '', model: 'gpt-image-1', size: '1024x1024' };
    if (secKey === 'videoGen') return { enabled: true, provider: 'openrouter', baseUrl: '', endpoint: '', model: 'bytedance/seedance-2.6-flash', resolution: '720p', aspectRatio: '16:9', duration: 5, generateAudio: true };
    return { enabled: true, provider: 'duckduckgo', baseUrl: '', endpoint: '', model: '', maxResults: 5 };
  }

  function mirrorUiPrimaryToSection(sec) {
    if (!sec || !Array.isArray(sec.connections) || sec.connections.length === 0) return sec;
    var p = sec.connections[0];
    Object.keys(p).forEach(function (k) {
      if (k === 'id' || k === 'label' || k === 'enabled') return;
      sec[k] = p[k];
    });
    return sec;
  }

  function ensureUiSectionConnections(sec, secKey) {
    state.mediaConfig = state.mediaConfig || {};
    if (!sec || typeof sec !== 'object') {
      sec = mediaSectionDefaultConn(secKey);
      sec.enabled = secKey !== 'videoGen';
      state.mediaConfig[secKey] = sec;
    }
    if (!Array.isArray(sec.connections) || sec.connections.length === 0) {
      var first = {};
      Object.keys(sec).forEach(function (k) {
        if (k === 'connections' || k === 'voiceCandidates') return;
        first[k] = sec[k];
      });
      first.id = secKey + '-1';
      first.enabled = true;
      sec.connections = [first];
    } else {
      for (var i = 0; i < sec.connections.length; i++) {
        var c = sec.connections[i];
        if (!c.id) c.id = secKey + '-' + (i + 1);
        if (typeof c.enabled !== 'boolean') c.enabled = true;
      }
    }
    mirrorUiPrimaryToSection(sec);
    return sec.connections;
  }

  function getActiveMediaConn(secKey) {
    var mc = state.mediaConfig = state.mediaConfig || {};
    var sec = mc[secKey] = mc[secKey] || {};
    var conns = ensureUiSectionConnections(sec, secKey);
    state.mediaSelectedConnId = state.mediaSelectedConnId || {};
    var selId = state.mediaSelectedConnId[secKey];
    for (var i = 0; i < conns.length; i++) {
      if (conns[i].id === selId) return { sec: sec, conns: conns, conn: conns[i], index: i };
    }
    state.mediaSelectedConnId[secKey] = conns[0].id;
    return { sec: sec, conns: conns, conn: conns[0], index: 0 };
  }

  function getConnDisplayTitle(secKey, conn, providers) {
    if (conn && conn.label && String(conn.label).trim()) return String(conn.label).trim();
    if (secKey === 'webSearch') {
      var pk = String((conn && conn.provider) || 'duckduckgo').toLowerCase();
      var wsList = (MEDIA_PROVIDER_REGISTRY && MEDIA_PROVIDER_REGISTRY.webSearch) || [];
      for (var wi = 0; wi < wsList.length; wi++) {
        if (wsList[wi].id === pk || wsList[wi].adapter === pk) return wsList[wi].label;
      }
      return pk;
    }
    var prov = conn && conn.providerId ? providers.find(function (p) { return p.id === conn.providerId; }) : null;
    if (prov) return prov.name || prov.id;
    if (conn && conn.providerName) return String(conn.providerName);
    if (conn && conn.baseUrl) return String(conn.baseUrl).replace(/^https?:\\/\\//i, '').replace(/\\/.*$/, '');
    var def = getMediaCapDef(secKey);
    return t(def.builtinLabelZh, def.builtinLabelEn);
  }

  function getConnIconKey(secKey, conn, providers) {
    if (secKey === 'webSearch') {
      var pk = String((conn && conn.provider) || '').toLowerCase();
      if (pk.indexOf('deepseek') !== -1) return 'deepseek';
      if (pk.indexOf('responses') !== -1) return 'openai';
      return '';
    }
    var prov = conn && conn.providerId ? providers.find(function (p) { return p.id === conn.providerId; }) : null;
    if (prov) return resolveModelBrandKey(prov.name, prov.baseUrl, prov.oauthProviderId || '');
    if (conn && conn.provider) return resolveModelBrandKey(conn.provider, conn.baseUrl || '', '');
    if (conn && conn.baseUrl) return resolveModelBrandKey('', conn.baseUrl, '');
    return '';
  }

  function getMediaConnBadgeText(idx) {
    if (idx === 0) return t('主选', 'Primary');
    if (idx === 1) return t('次选', 'Secondary');
    return t('备选 ' + (idx + 1), 'Backup ' + (idx + 1));
  }

  function getMediaConnShortBadge(idx) {
    if (idx === 0) return t('主', '1');
    if (idx === 1) return t('次', '2');
    return t('备', String(idx + 1));
  }

  function syncActiveMediaEditorToState() {
    var secKey = state.mediaExpandedKey;
    if (!secKey) return;
    var el = function (id) { return document.getElementById(id); };
    var hasEl = function (id) { return Boolean(el(id)); };
    var val = function (id) { var node = el(id); return node ? node.value.trim() : ''; };
    var chk = function (id) { var node = el(id); return Boolean(node && node.checked); };
    var active = getActiveMediaConn(secKey);
    var conn = active.conn;
    state.mediaPendingApiKeys = state.mediaPendingApiKeys || {};
    var keyStoreId = secKey + ':' + conn.id;

    var hasUnifiedSel = hasEl('mcUnifiedProvSelect');
    if (hasEl('mcActiveConnLabel')) conn.label = val('mcActiveConnLabel');
    if (hasUnifiedSel) {
      var upVal = val('mcUnifiedProvSelect');
      conn.providerId = upVal === '__custom__' ? '' : upVal;
    }

    if (secKey === 'realtimeVoice') {
      if (hasEl('mcRvEnabled')) active.sec.enabled = chk('mcRvEnabled');
      if (!hasUnifiedSel && hasEl('mcRvProviderId')) conn.providerId = val('mcRvProviderId') === '__custom__' ? '' : (val('mcRvProviderId') || conn.providerId || '');
      if (hasEl('mcRvUrl')) { conn.baseUrl = val('mcRvUrl'); conn.url = val('mcRvUrl'); conn.endpoint = val('mcRvUrl'); }
      if (hasEl('mcRvModel')) conn.model = val('mcRvModel');
      if (hasEl('mcRvVoice')) conn.voice = val('mcRvVoice');
    } else if (secKey === 'stt') {
      if (hasEl('mcSttEnabled')) active.sec.enabled = chk('mcSttEnabled');
      if (!hasUnifiedSel && hasEl('mcSttProviderId')) conn.providerId = val('mcSttProviderId') === '__custom__' ? '' : (val('mcSttProviderId') || conn.providerId || '');
      if (hasEl('mcSttUrl')) { conn.baseUrl = val('mcSttUrl'); conn.endpoint = val('mcSttUrl'); }
      if (hasEl('mcSttModel')) conn.model = val('mcSttModel');
      if (hasEl('mcSttLang')) conn.language = val('mcSttLang');
    } else if (secKey === 'tts') {
      if (hasEl('mcTtsEnabled')) active.sec.enabled = chk('mcTtsEnabled');
      if (!hasUnifiedSel && hasEl('mcTtsProviderId')) conn.providerId = val('mcTtsProviderId') === '__custom__' ? '' : (val('mcTtsProviderId') || conn.providerId || '');
      if (hasEl('mcTtsUrl')) { conn.baseUrl = val('mcTtsUrl'); conn.endpoint = val('mcTtsUrl'); }
      if (hasEl('mcTtsModel')) conn.model = val('mcTtsModel');
      if (hasEl('mcTtsVoice')) { conn.voice = val('mcTtsVoice'); conn.referenceId = val('mcTtsVoice'); }
      if (hasEl('mcTtsSpeed')) conn.speed = Number(val('mcTtsSpeed') || 1.0);
    } else if (secKey === 'imageGen') {
      if (hasEl('mcImgEnabled')) active.sec.enabled = chk('mcImgEnabled');
      if (!hasUnifiedSel && hasEl('mcImgProviderId')) conn.providerId = val('mcImgProviderId') === '__custom__' ? '' : (val('mcImgProviderId') || conn.providerId || '');
      if (hasEl('mcImgUrl')) {
        var nextImgUrl = val('mcImgUrl');
        if (nextImgUrl !== String(conn.baseUrl || '').trim()) {
          conn.baseUrl = nextImgUrl;
          conn.endpoint = nextImgUrl;
        }
      }
      if (hasEl('mcImgModel')) conn.model = val('mcImgModel');
      if (hasEl('mcImgSize')) conn.size = val('mcImgSize');
    } else if (secKey === 'videoGen') {
      if (hasEl('mcVidEnabled')) active.sec.enabled = chk('mcVidEnabled');
      if (!hasUnifiedSel && hasEl('mcVidProviderId')) conn.providerId = val('mcVidProviderId') === '__custom__' ? '' : (val('mcVidProviderId') || conn.providerId || '');
      if (hasEl('mcVidUrl')) {
        var nextVidUrl = val('mcVidUrl');
        if (nextVidUrl !== String(conn.baseUrl || '').trim()) {
          conn.baseUrl = nextVidUrl;
          conn.endpoint = nextVidUrl;
        }
      }
      if (hasEl('mcVidModel')) conn.model = val('mcVidModel');
      if (hasEl('mcVidResolution')) conn.resolution = val('mcVidResolution') || '720p';
      if (hasEl('mcVidAspect')) conn.aspectRatio = val('mcVidAspect') || '16:9';
      if (hasEl('mcVidDuration')) conn.duration = Number(val('mcVidDuration') || 5);
    } else if (secKey === 'webSearch') {
      if (hasEl('mcWsEnabled')) active.sec.enabled = chk('mcWsEnabled');
      if (hasEl('mcWsProvider')) conn.provider = val('mcWsProvider');
      if (hasEl('mcWsUrl')) { conn.baseUrl = val('mcWsUrl'); conn.endpoint = val('mcWsUrl'); }
      if (hasEl('mcWsModel')) conn.model = val('mcWsModel');
      if (hasEl('mcWsMax')) conn.maxResults = Number(val('mcWsMax') || 5);
    }
    mirrorUiPrimaryToSection(active.sec);
  }

  function buildSingleConnPayload(secKey, conn) {
    var pending = (state.mediaPendingApiKeys && state.mediaPendingApiKeys[secKey + ':' + conn.id]) || '';
    var copy = {};
    Object.keys(conn || {}).forEach(function (k) {
      if (k === 'apiKey' || k === 'clearApiKey' || k === 'hasApiKey') return;
      copy[k] = conn[k];
    });
    if (pending) {
      copy.apiKey = pending;
    } else if (
      secKey !== 'webSearch' &&
      !copy.providerId &&
      !copy.baseUrl &&
      ((secKey === 'stt' || secKey === 'tts') && copy.provider === 'host-native' ||
       (secKey === 'imageGen' && copy.provider === 'demo') ||
       secKey === 'realtimeVoice')
    ) {
      copy.clearApiKey = true;
    }
    return copy;
  }

  function buildMediaSectionPayload(secKey) {
    var mc = state.mediaConfig = state.mediaConfig || {};
    var sec = mc[secKey] = mc[secKey] || {};
    var conns = ensureUiSectionConnections(sec, secKey);
    var builtConns = conns.map(function (c) { return buildSingleConnPayload(secKey, c); });
    var primary = builtConns[0] || {};
    var payload = {};
    Object.keys(primary).forEach(function (k) {
      if (k === 'id' || k === 'label' || k === 'enabled') return;
      payload[k] = primary[k];
    });
    payload.enabled = sec.enabled !== false;
    payload.connections = builtConns;
    if (secKey === 'tts') {
      var savedCands = getSavedTtsVoicesForConn(sec, primary);
      if (savedCands.length > 0) {
        payload.voiceCandidates = savedCands.slice(0, 40);
      }
    }
    return payload;
  }

  function collectMediaPayloadFromDom() {
    syncActiveMediaEditorToState();
    var out = {};
    MEDIA_CAP_DEFS.forEach(function (d) {
      out[d.key] = buildMediaSectionPayload(d.key);
    });
    return out;
  }

  var MEDIA_SECTION_EP_KEY = {
    realtimeVoice: 'realtime',
    stt: 'stt',
    tts: 'tts',
    imageGen: 'image',
    videoGen: 'video',
    webSearch: 'webSearch'
  };

  function applyUnifiedProviderToConn(secKey, conn, pObj, nextModelId) {
    if (!pObj) {
      var builtinProv = (secKey === 'stt' || secKey === 'tts') ? 'host-native' : (secKey === 'imageGen' ? 'demo' : (secKey === 'videoGen' ? 'openrouter' : (secKey === 'webSearch' ? 'duckduckgo' : 'openai')));
      conn.providerId = '';
      conn.providerName = '';
      conn.provider = builtinProv;
      conn.baseUrl = '';
      conn.endpoint = '';
      conn.url = '';
      conn.oauthAccountId = '';
      conn.hasApiKey = false;
      return;
    }
    var pKind = secKey === 'webSearch'
      ? (String(pObj.baseUrl || '').toLowerCase().indexOf('deepseek') !== -1 ? 'deepseek-tools' : (conn.provider && conn.provider !== 'duckduckgo' ? conn.provider : 'responses-search'))
      : detectUiMediaProviderKind(pObj);
    var derived = secKey === 'webSearch'
      ? { baseUrl: pObj.baseUrl || '', endpoint: pObj.baseUrl || '', url: pObj.baseUrl || '' }
      : deriveUiMediaEndpoint(secKey, pKind, pObj.baseUrl || '');
    var prevProvId = conn.providerId || '';
    var epOverride = pObj.extraEndpoints && pObj.extraEndpoints[MEDIA_SECTION_EP_KEY[secKey]];
    conn.enabled = true;
    conn.providerId = pObj.id;
    conn.providerName = pObj.name || '';
    conn.provider = pKind;
    conn.baseUrl = derived.baseUrl || pObj.baseUrl || '';
    conn.endpoint = epOverride || derived.endpoint || derived.baseUrl || pObj.baseUrl || '';
    conn.url = (secKey === 'realtimeVoice' && epOverride) ? epOverride : (derived.url || '');
    conn.oauthAccountId = (pObj.authType === 'oauth' && pObj.oauthAccountId) ? pObj.oauthAccountId : '';
    conn.hasApiKey = Boolean(pObj.hasApiKey);
    if (prevProvId !== pObj.id && secKey === 'tts' && pKind === 'volcengine-agent-plan') {
      conn.voice = getUiMediaProvDesc(pKind).tts.defaultVoice;
      delete conn.referenceId;
    }
    if (nextModelId) {
      conn.model = nextModelId;
    } else if (secKey !== 'webSearch' && prevProvId !== pObj.id) {
      var capDefMod = getMediaCapDef(secKey).modality;
      var provModels = collectMediaModelsForProvider(pObj, capDefMod);
      if (provModels.length > 0) {
        var curMod = String(conn.model || '').trim();
        var hasCur = curMod && provModels.some(function (m) { return m.id === curMod; });
        if (!hasCur) {
          var pDesc = getUiMediaProvDesc(pKind);
          var defM = pDesc && pDesc.defaultModels && pDesc.defaultModels[secKey];
          var defHit = defM && provModels.find(function (m) { return m.id === defM; });
          conn.model = defHit ? defHit.id : provModels[0].id;
        }
      }
    }
  }

  function renderMediaCapEditorHtml(secKey, sec, conn, connIdx, providers) {
    var advMap = state.mediaAdvOpen || {};
    var findProv = function (pid) { return pid ? providers.find(function (p) { return p.id === pid; }) : null; };
    var renderLinkedStrip = function (prov, c) {
      if (!prov) return '';
      var bKey = resolveModelBrandKey(prov.name, prov.baseUrl, prov.oauthProviderId || '');
      var badge = prov.authType === 'oauth'
        ? '<span class="badge badge-success">OAuth</span>'
        : (prov.hasApiKey ? '<span class="badge badge-success">API Key</span>' : '<span class="badge badge-warning">' + esc(t('未填 Key', 'No Key')) + '</span>');
      var hdrCnt = prov.headers && typeof prov.headers === 'object' ? Object.keys(prov.headers).length : 0;
      return (
        '<div class="media-linked-strip">' +
        renderProviderIcon(bKey, 16) +
        '<span style="font-weight:600;color:var(--text-primary);white-space:nowrap">' + esc(prov.name) + '</span>' +
        '<span class="media-linked-strip-url">' + esc((c && (c.endpoint || c.baseUrl)) || prov.baseUrl || '') + '</span>' +
        (hdrCnt > 0 ? '<span class="badge">' + esc(hdrCnt + ' Headers') + '</span>' : '') +
        badge +
        '</div>'
      );
    };
    var renderAdvToggle = function (kind, isOpen) {
      return '<button type="button" class="media-adv-toggle" data-toggle-media-adv="' + esc(kind) + '">' +
        (isOpen ? CHEV_UP_SVG : CHEV_DOWN_SVG) +
        '<span>' + esc(isOpen ? t('收起端点覆盖', 'Hide endpoint override') : t('端点覆盖（可选）', 'Endpoint override (optional)')) + '</span>' +
        '</button>';
    };

    var prov = findProv(conn.providerId);
    var isLegacyStandalone = Boolean(!prov && !conn.providerId && (conn.baseUrl || conn.endpoint || hasMediaKeyConfigured(conn)));
    var advKey = secKey + ':' + conn.id;
    var isCustomOpen = isLegacyStandalone || Boolean(advMap[advKey]) || Boolean(advMap[secKey]);
    var capDef = getMediaCapDef(secKey);

    var unifiedProvRowHtml =
      '<div class="field-group"><label class="field-label">' + esc(t('统一供应商（复用「模型接入」中的地址、密钥与 Headers）', 'Unified Provider (reuses Model Access URL, API Key & Headers)')) + '</label>' +
      '<div class="row media-editor-row" style="gap:6px;flex-wrap:nowrap;align-items:center">' +
      '<select class="select" id="mcUnifiedProvSelect" style="flex:1;min-width:0">' +
      '<option value="">' + esc(isLegacyStandalone ? t('历史独立连接（兼容模式）', 'Legacy Standalone Connection') : t(capDef.builtinLabelZh, capDef.builtinLabelEn)) + '</option>' +
      providers.filter(function (p) { return p && p.baseUrl !== 'demo://local'; }).map(function (p) {
        var authLbl = p.authType === 'oauth' ? 'OAuth' : (p.hasApiKey ? 'Key' : t('无Key', 'No Key'));
        return '<option value="' + esc(p.id) + '"' + (conn.providerId === p.id ? ' selected' : '') + '>' + esc((p.name || p.id) + ' (' + authLbl + ')') + '</option>';
      }).join('') +
      '</select>' +
      (prov ? '<button type="button" class="btn btn-secondary btn-xs" id="mcEditUnifiedProvBtn" style="flex-shrink:0;height:34px">' + esc(t('编辑供应商', 'Edit Provider')) + '</button>' : '') +
      '<button type="button" class="btn btn-secondary btn-xs" id="mcNewUnifiedProvBtn" style="flex-shrink:0;height:34px">+ ' + esc(t('自定义供应商', 'Custom Provider')) + '</button>' +
      '</div>' +
      (isLegacyStandalone
        ? '<div class="media-info-strip row" style="margin-top:6px;justify-content:space-between;gap:8px;align-items:center">' +
          '<span style="font-size:11.5px">' + esc(t('当前为历史独立媒体配置（仍可正常工作），可一键迁移为统一供应商。', 'Running in legacy standalone mode (fully compatible). Promote it to a unified provider anytime.')) + '</span>' +
          '<button type="button" class="btn btn-xs" id="mcPromoteLegacyBtn" style="flex-shrink:0">' + esc(t('转为统一供应商', 'Promote to Provider')) + '</button>' +
          '</div>'
        : '') +
      '</div>';

    var body = '';
    if (secKey === 'realtimeVoice') {
      body =
        unifiedProvRowHtml +
        '<div class="field-group"><label class="field-label">' + esc(t('模型与音色', 'Model & Voice')) + '</label>' +
        '<div class="row" style="gap:8px;flex-wrap:nowrap">' +
        renderMediaModelPickerTriggerHtml({
          modality: 'realtime',
          providerId: conn.providerId || '',
          model: conn.model || 'gpt-4o-realtime-preview',
          providerInputId: 'mcRvProviderId',
          modelInputId: 'mcRvModel',
          triggerId: 'mcRvModelPickerBtn',
          triggerDataAttr: 'data-media-picker-key',
          triggerDataVal: 'realtimeVoice',
          builtinLabel: t('内置 / 手动配置', 'Built-in / Manual'),
          wrapStyle: 'flex:1;min-width:0'
        }) +
        '<input class="input" id="mcRvVoice" style="width:110px;height:34px;flex-shrink:0" value="' + esc(conn.voice || 'alloy') + '" placeholder="alloy" title="' + esc(t('音色', 'Voice')) + '" />' +
        '</div></div>' +
        renderLinkedStrip(prov, conn) +
        ((!prov && !conn.baseUrl && !conn.url)
          ? '<div class="media-info-strip" style="margin-top:8px">' + esc(t('未单独配置 Realtime WebSocket 时，语音通话将自动走 STT + 对话模型 + TTS 组合链路。', 'When no standalone Realtime WebSocket is set, voice calls automatically use the STT + LLM + TTS pipeline.')) + '</div>'
          : '') +
        renderAdvToggle(advKey, isCustomOpen) +
        '<div id="mediaAdv_realtimeVoice" class="' + (isCustomOpen ? '' : 'hidden') + '" style="margin-top:8px">' +
        '<div class="field-group"><label class="field-label">' + esc(t('WebSocket / API 端点覆盖', 'WS / API Endpoint Override')) + '</label><input class="input mono" id="mcRvUrl" value="' + esc(conn.baseUrl || conn.url || conn.websocketUrl || '') + '" placeholder="wss://api.openai.com/v1/realtime" /></div>' +
        '</div>';
    } else if (secKey === 'stt') {
      body =
        unifiedProvRowHtml +
        '<div class="field-group"><label class="field-label">' + esc(t('模型与识别语言', 'Model & Language')) + '</label>' +
        '<div class="row" style="gap:8px;flex-wrap:nowrap">' +
        renderMediaModelPickerTriggerHtml({
          modality: 'stt',
          providerId: conn.providerId || '',
          model: conn.model || 'whisper-1',
          providerInputId: 'mcSttProviderId',
          modelInputId: 'mcSttModel',
          triggerId: 'mcSttModelPickerBtn',
          triggerDataAttr: 'data-media-picker-key',
          triggerDataVal: 'stt',
          builtinLabel: t('内置 Host Native', 'Built-in Host Native'),
          wrapStyle: 'flex:1;min-width:0'
        }) +
        '<input class="input" id="mcSttLang" style="width:92px;height:34px;flex-shrink:0" value="' + esc(conn.language || 'auto') + '" placeholder="auto" title="' + esc(t('识别语言', 'Language')) + '" />' +
        '</div></div>' +
        renderLinkedStrip(prov, conn) +
        renderAdvToggle(advKey, isCustomOpen) +
        '<div id="mediaAdv_stt" class="' + (isCustomOpen ? '' : 'hidden') + '" style="margin-top:8px">' +
        '<div class="field-group"><label class="field-label">' + esc(t('STT 端点覆盖', 'STT Endpoint Override')) + '</label><input class="input mono" id="mcSttUrl" value="' + esc(conn.endpoint || conn.baseUrl || '') + '" placeholder="https://api.openai.com/v1/audio/transcriptions" /></div>' +
        '</div>' +
        '</div>' +
        '<div class="media-test-box">' +
        '<div class="media-test-box-title"><span>' + esc(t('实测语音识别', 'Live Transcription Test')) + '</span></div>' +
        '<div class="row" style="gap:6px;flex-wrap:wrap">' +
        '<button type="button" class="btn btn-secondary btn-xs media-rec-btn' + (state.sttRecording ? ' recording' : '') + '" id="sttRecordBtn">' + esc(state.sttRecording ? t('停止并识别 (' + state.sttRecSeconds + 's)', 'Stop & Transcribe (' + state.sttRecSeconds + 's)') : t('录音识别', 'Record Audio')) + '</button>' +
        '<button type="button" class="btn btn-secondary btn-xs" id="sttUploadBtn">' + esc(t('上传音频', 'Upload Audio')) + '</button>' +
        '<input type="file" id="sttTestFileInput" accept="audio/*" class="hidden" data-no-enhance="1" />' +
        '<button type="button" class="btn btn-secondary btn-xs" id="sttAutoLoopBtn">' + esc(t('合成联动测试', 'TTS Loopback Test')) + '</button>' +
        '</div>' +
        '<div id="sttResultSlot">' + renderSttResultHtml() + '</div>' +
        '</div>';
    } else if (secKey === 'tts') {
      var ttsProvKind = String(conn.provider || (prov ? detectUiMediaProviderKind(prov) : 'host-native')).toLowerCase();
      var ttsDesc = getUiMediaProvDesc(ttsProvKind);
      var ttsMeta = (ttsDesc && ttsDesc.tts) || { supportsManualVoiceInput: true, supportsVoiceFetch: false };
      var fetchedVoices = getSavedTtsVoicesForConn(sec, conn);
      var hasSelfVoices = fetchedVoices.some(function (v) { return Boolean(v && v.isSelf); });
      var curVoiceVal = String(conn.voice || conn.referenceId || '');
      var voiceDefaultFallback = ttsMeta.defaultVoice != null ? String(ttsMeta.defaultVoice) : '';
      var voiceLabelText = ttsMeta.voiceInputLabelZh
        ? t(ttsMeta.voiceInputLabelZh, ttsMeta.voiceInputLabel || ttsMeta.voiceInputLabelZh)
        : t('当前默认音色 (Voice ID / Reference ID)', 'Default Voice (Voice ID / Reference ID)');
      var voicePhText = ttsMeta.voiceInputPlaceholderZh
        ? t(ttsMeta.voiceInputPlaceholderZh, ttsMeta.voiceInputPlaceholder || ttsMeta.voiceInputPlaceholderZh)
        : t('输入任意 Voice ID / Reference ID，或从下方列表点选', 'Enter any Voice ID / Reference ID or pick from saved list below');
      var defaultModelFallback = (ttsDesc && ttsDesc.defaultModels && ttsDesc.defaultModels.tts) || 'tts-1';
      var baseUrlPlaceholder = (ttsDesc && ttsDesc.placeholderBaseUrl && ttsDesc.placeholderBaseUrl.tts) || 'https://api.openai.com/v1';
      var voiceQueryLow = String(state.ttsVoiceQuery || '').trim().toLowerCase();
      var visibleVoices = fetchedVoices.filter(function (v) {
        if (state.ttsVoiceScope === 'self' && !v.isSelf) return false;
        if (voiceQueryLow) {
          var hay = ((v.name || '') + ' ' + (v.id || '') + ' ' + (v.description || '')).toLowerCase();
          if (hay.indexOf(voiceQueryLow) === -1) return false;
        }
        return true;
      });
      var savedIdSet = {};
      fetchedVoices.forEach(function (v) {
        if (v && v.id) savedIdSet[String(v.id)] = true;
        if (v && v.referenceId) savedIdSet[String(v.referenceId)] = true;
        if (v && v.voice) savedIdSet[String(v.voice)] = true;
      });
      var previewCandidates = Array.isArray(state.ttsFetchedPreview) ? state.ttsFetchedPreview : null;
      var previewSelMap = state.ttsFetchSelectedIds || {};
      var selectedAddCount = 0;
      if (previewCandidates) {
        previewCandidates.forEach(function (v) {
          var vid = String((v && (v.id || v.referenceId || v.voice)) || '');
          if (vid && !savedIdSet[vid] && previewSelMap[vid]) selectedAddCount++;
        });
      }
      var previewPanelHtml = previewCandidates
        ? '<div class="media-fetch-preview">' +
          '<div class="row" style="justify-content:space-between;gap:6px;flex-wrap:wrap;margin-bottom:6px">' +
          '<strong style="font-size:12px">' + esc(t('获取结果预览（共 ' + previewCandidates.length + ' 个，勾选后确认添加）', 'Fetched preview (' + previewCandidates.length + ' found — select to append)')) + '</strong>' +
          '<div class="row" style="gap:6px">' +
          '<button type="button" class="btn btn-secondary btn-xs" id="ttsPreviewSelectAllBtn">' + esc(t('全选未添加', 'Select New')) + '</button>' +
          '<button type="button" class="btn btn-secondary btn-xs" id="ttsPreviewClearBtn">' + esc(t('取消勾选', 'Clear')) + '</button>' +
          '</div></div>' +
          (previewCandidates.length > 0
            ? '<div data-keep-scroll="tts-fetch-list" style="display:flex;flex-direction:column;gap:5px;max-height:200px;overflow-y:auto">' + previewCandidates.slice(0, 40).map(function (v) {
                var vid = String(v.id || v.referenceId || v.voice || '');
                var already = Boolean(savedIdSet[vid]);
                var checked = !already && Boolean(previewSelMap[vid]);
                var langStr = (v.languages && v.languages.length > 0) ? v.languages.join(',') : '';
                var isP = state.ttsPlayingVoiceId === vid;
                var isL = state.ttsLoadingVoiceId === vid;
                return '<div class="media-fetch-item">' +
                  checkboxHtml(
                    '',
                    checked,
                    '<span class="media-fetch-item-text">' +
                    '<span class="media-fetch-item-name">' + esc(v.name || vid) + (already ? ' <span class="badge badge-success" style="font-size:9px;padding:0 4px">' + esc(t('已在列表', 'Saved')) + '</span>' : '') + '</span>' +
                    '<span class="media-fetch-item-meta">' + esc(vid.slice(0, 16) + (langStr ? (' · ' + langStr) : '')) + '</span>' +
                    '</span>',
                    'data-tts-preview-chk="' + esc(vid) + '"' + (already ? ' disabled' : ''),
                    { disabled: already }
                  ) +
                  '<button type="button" class="media-voice-play-btn' + (isP ? ' playing' : '') + (isL ? ' loading' : '') + '" data-play-tts-voice="' + esc(vid) + '" data-play-tts-name="' + esc(v.name || vid) + '" data-play-tts-url="' + esc(v.previewUrl || '') + '" title="' + esc(isP ? t('停止试听', 'Stop') : t('试听此音色', 'Preview voice')) + '">' + (isL ? '&#8230;' : (isP ? '&#9632;' : '&#9654;')) + '</button>' +
                  '</div>';
              }).join('') + '</div>'
            : '<div style="font-size:11.5px;color:var(--text-muted)">' + esc(t('当前语言/关键词下未找到音色', 'No voices found for selected language/query')) + '</div>') +
          '<div class="row" style="justify-content:flex-end;gap:6px;margin-top:8px">' +
          '<button type="button" class="btn btn-secondary btn-xs" id="ttsPreviewCancelBtn">' + esc(t('取消', 'Cancel')) + '</button>' +
          '<button type="button" class="btn btn-xs" id="ttsPreviewConfirmBtn"' + (selectedAddCount === 0 ? ' disabled' : '') + '>' + esc(t('确认添加到列表 (+' + selectedAddCount + ')', 'Add Selected (+' + selectedAddCount + ')')) + '</button>' +
          '</div></div>'
        : '';
      var fetchNoticeHtml = state.ttsFetchNotice
        ? '<div class="media-info-strip" style="margin-top:8px">' + esc(state.ttsFetchNotice) + '</div>'
        : '';
      var curVoiceObj = curVoiceVal ? fetchedVoices.find(function (v) { return v && (v.id === curVoiceVal || v.referenceId === curVoiceVal || v.voice === curVoiceVal); }) : null;
      var isManageMode = Boolean(state.ttsEditVoicesMode);
      var voicePanelHtml =
        '<div class="media-voice-panel' + (isManageMode ? ' media-voice-manage-active' : '') + '">' +
        '<div class="row" style="gap:6px;flex-wrap:wrap;justify-content:space-between">' +
        '<div class="row" style="gap:5px;align-items:center">' +
        '<span style="font-size:11.5px;color:var(--text-secondary);font-weight:600">' + esc(t('已保存音色 (' + fetchedVoices.length + ')', 'Saved Voices (' + fetchedVoices.length + ')')) + '</span>' +
        (hasSelfVoices
          ? '<button type="button" class="mq-filter-tab' + (state.ttsVoiceScope === 'all' ? ' active' : '') + '" data-tts-voice-scope="all">' + esc(t('全部', 'All')) + '</button>' +
            '<button type="button" class="mq-filter-tab' + (state.ttsVoiceScope === 'self' ? ' active' : '') + '" data-tts-voice-scope="self">' + esc(t('我的音色', 'Mine')) + '</button>'
          : '') +
        (fetchedVoices.length > 0
          ? '<button type="button" class="btn btn-secondary btn-xs" id="ttsToggleManageVoicesBtn" style="height:22px;padding:0 8px;font-size:11px">' + esc(isManageMode ? t('完成', 'Done') : t('管理列表', 'Manage')) + '</button>'
          : '') +
        '</div>' +
        (fetchedVoices.length > 4 ? '<input class="input" id="ttsVoiceSearchInput" style="width:140px;height:24px;font-size:11px;border-radius:7px;padding:0 8px" value="' + esc(state.ttsVoiceQuery || '') + '" placeholder="' + esc(t('筛选已保存...', 'Filter saved...')) + '" />' : '') +
        '</div>' +
        '<div class="row media-voice-add-row" style="gap:6px;flex-wrap:nowrap;margin-top:6px">' +
        '<input class="input mono" id="ttsManualVoiceId" style="flex:1;min-width:0;height:28px;font-size:11.5px" value="' + esc(state.ttsManualVoiceId || '') + '" placeholder="' + esc(t('手动输入任意 Voice ID / Reference ID...', 'Manual Voice ID / Reference ID...')) + '" />' +
        '<input class="input" id="ttsManualVoiceName" style="width:120px;height:28px;font-size:11.5px;flex-shrink:0" value="' + esc(state.ttsManualVoiceName || '') + '" placeholder="' + esc(t('显示名称（可选）', 'Name (optional)')) + '" />' +
        '<button type="button" class="btn btn-secondary btn-xs" id="ttsAddManualVoiceBtn" style="height:28px;flex-shrink:0">' + esc(t('添加音色', 'Add Voice')) + '</button>' +
        '</div>' +
        (visibleVoices.length > 0
          ? '<div class="media-voice-grid" data-keep-scroll="tts-voice-grid">' + visibleVoices.slice(0, 60).map(function (v) {
              var vid = String(v.voice || v.referenceId || v.id || '');
              var vname = String(v.name || vid);
              var isSel = curVoiceVal && (curVoiceVal === v.id || curVoiceVal === v.referenceId || curVoiceVal === v.voice);
              var isPlay = state.ttsPlayingVoiceId === vid;
              var isLoad = state.ttsLoadingVoiceId === vid;
              return '<div class="media-voice-chip' + (isSel ? ' active' : '') + '" data-pick-tts-voice="' + esc(vid) + '" role="button" tabindex="0" title="' + esc(v.description || vid) + '">' +
                '<div class="media-voice-chip-head">' +
                '<span class="media-voice-chip-name">' + esc(vname) + '</span>' +
                '<span class="media-voice-chip-actions">' +
                '<button type="button" class="media-voice-play-btn' + (isPlay ? ' playing' : '') + (isLoad ? ' loading' : '') + '" data-play-tts-voice="' + esc(vid) + '" data-play-tts-name="' + esc(vname) + '" data-play-tts-url="' + esc(v.previewUrl || '') + '" title="' + esc(isPlay ? t('停止试听', 'Stop') : t('试听', 'Preview')) + '">' + (isLoad ? '&#8230;' : (isPlay ? '&#9632;' : '&#9654;')) + '</button>' +
                (isManageMode ? '<button type="button" class="media-voice-del-btn" data-remove-tts-voice="' + esc(vid) + '" data-remove-tts-name="' + esc(vname) + '" title="' + esc(t('从列表移除', 'Remove')) + '">&times;</button>' : '') +
                '</span></div>' +
                '<span class="media-voice-chip-meta">' + esc(vid.slice(0, 14) + (v.languages && v.languages[0] ? (' · ' + v.languages[0]) : '')) + '</span>' +
                '</div>';
            }).join('') + '</div>'
          : '<div style="font-size:11.5px;color:var(--text-muted);margin-top:6px">' + esc(fetchedVoices.length > 0 ? t('无匹配音色', 'No matching voices') : t('暂无已保存音色，可点击「一键获取音色」或在上方手动添加任意 Voice ID。', 'No saved voices yet — click Fetch Voices or add any Voice ID manually above.')) + '</div>') +
        '</div>';

      body =
        unifiedProvRowHtml +
        '<div class="field-group"><label class="field-label">' + esc(t('模型与语速', 'Model & Speed')) + '</label>' +
        '<div class="row" style="gap:8px;flex-wrap:nowrap">' +
        renderMediaModelPickerTriggerHtml({
          modality: 'tts',
          providerId: conn.providerId || '',
          model: conn.model || defaultModelFallback,
          providerInputId: 'mcTtsProviderId',
          modelInputId: 'mcTtsModel',
          triggerId: 'mcTtsModelPickerBtn',
          triggerDataAttr: 'data-media-picker-key',
          triggerDataVal: 'tts',
          builtinLabel: t('内置 Host Native', 'Built-in Host Native'),
          wrapStyle: 'flex:1;min-width:0'
        }) +
        '<input class="input" id="mcTtsSpeed" type="number" step="0.1" min="0.5" max="2.5" style="width:76px;height:34px;flex-shrink:0" value="' + esc(String(conn.speed != null ? conn.speed : 1.0)) + '" title="' + esc(t('语速', 'Speed')) + '" />' +
        '</div></div>' +
        renderLinkedStrip(prov, conn) +
        '<div class="field-group"><label class="field-label">' + esc(voiceLabelText) + '<span id="ttsSelectedVoiceBadge" class="media-voice-active-pill' + (curVoiceObj ? '' : ' hidden') + '">' + esc(curVoiceObj ? curVoiceObj.name : '') + '</span></label>' +
        '<input class="input mono" id="mcTtsVoice" style="width:100%;height:34px" value="' + esc(curVoiceVal || voiceDefaultFallback) + '" placeholder="' + esc(voicePhText) + '" />' +
        (ttsMeta.supportsVoiceFetch !== false
          ? '<div class="row media-voice-fetch-row" style="gap:6px;flex-wrap:nowrap;margin-top:8px">' +
            '<select class="select" id="ttsFetchLangSelect" style="width:108px;height:32px;flex-shrink:0" title="' + esc(t('获取音色语言', 'Voice language')) + '">' +
            [['zh', t('中文', 'Chinese')], ['en', t('英文', 'English')], ['ja', t('日语', 'Japanese')], ['ko', t('韩语', 'Korean')], ['', t('全部语言', 'All')]].map(function (opt) {
              return '<option value="' + opt[0] + '"' + (String(state.ttsFetchLang) === opt[0] ? ' selected' : '') + '>' + esc(opt[1]) + '</option>';
            }).join('') +
            '</select>' +
            '<input class="input" id="ttsFetchQueryInput" style="flex:1;min-width:0;height:32px;font-size:12px" value="' + esc(state.ttsFetchQuery || '') + '" placeholder="' + esc(t('关键词筛选（可选）', 'Keyword filter (optional)')) + '" />' +
            '<button type="button" class="btn btn-secondary btn-sm" style="gap:5px;flex-shrink:0;height:32px" id="fetchTtsVoicesBtn">' + REFRESH_SVG + '<span>' + esc(t('一键获取音色', 'Fetch Voices')) + '</span></button>' +
            '</div>'
          : '') +
        fetchNoticeHtml +
        previewPanelHtml +
        voicePanelHtml +
        '</div>' +
        '<div class="media-test-box">' +
        '<div class="media-test-box-title"><span>' + esc(t('音色试听测试', 'Voice Synthesis Preview')) + '</span></div>' +
        '<div class="row" style="gap:6px;flex-wrap:nowrap">' +
        '<input class="input" id="ttsTestText" style="flex:1;min-width:0;height:32px;font-size:12px" value="' + esc(state.ttsTestText || '') + '" placeholder="' + esc(t('输入试听文本...', 'Enter preview text...')) + '" />' +
        '<button type="button" class="btn btn-secondary btn-sm" style="flex-shrink:0;height:32px" id="ttsPlayCurrentBtn">' + esc(t('试听当前音色', 'Preview Voice')) + '</button>' +
        '</div>' +
        '<div id="ttsAudioSlot">' + renderTtsAudioSlotHtml() + '</div>' +
        '</div>' +
        renderAdvToggle(advKey, isCustomOpen) +
        '<div id="mediaAdv_tts" class="' + (isCustomOpen ? '' : 'hidden') + '" style="margin-top:8px">' +
        '<div class="field-group"><label class="field-label">' + esc(t('TTS 端点覆盖', 'TTS Endpoint Override')) + '</label><input class="input mono" id="mcTtsUrl" value="' + esc(conn.endpoint || conn.baseUrl || '') + '" placeholder="' + esc(baseUrlPlaceholder) + '" /></div>' +
        '</div>';
    } else if (secKey === 'imageGen') {
      body =
        unifiedProvRowHtml +
        '<div class="field-group"><label class="field-label">' + esc(t('模型与尺寸', 'Model & Size')) + '</label>' +
        '<div class="row" style="gap:8px;flex-wrap:nowrap">' +
        renderMediaModelPickerTriggerHtml({
          modality: 'image',
          providerId: conn.providerId || '',
          model: conn.model || 'gpt-image-1',
          providerInputId: 'mcImgProviderId',
          modelInputId: 'mcImgModel',
          triggerId: 'mcImgModelPickerBtn',
          triggerDataAttr: 'data-media-picker-key',
          triggerDataVal: 'imageGen',
          builtinLabel: t('内置 Demo / 手动配置', 'Built-in Demo / Manual'),
          wrapStyle: 'flex:1;min-width:0'
        }) +
        '<select class="select" id="mcImgSize" style="width:118px;height:34px;flex-shrink:0">' +
        (conn.provider === 'volcengine-agent-plan' ? ['2K', '1.5K', '1K', '2048x2048', '2496x1664', '1664x2496'] : ['1024x1024', '1536x1024', '1024x1536', 'auto']).map(function (sz) { return '<option value="' + sz + '"' + ((conn.size || '1024x1024') === sz ? ' selected' : '') + '>' + sz + '</option>'; }).join('') +
        '</select>' +
        '</div></div>' +
        renderLinkedStrip(prov, conn) +
        renderAdvToggle(advKey, isCustomOpen) +
        '<div id="mediaAdv_imageGen" class="' + (isCustomOpen ? '' : 'hidden') + '" style="margin-top:8px">' +
        '<div class="field-group"><label class="field-label">' + esc(t('生图端点覆盖', 'Image Endpoint Override')) + '</label><input class="input mono" id="mcImgUrl" value="' + esc(conn.baseUrl || '') + '" placeholder="https://api.openai.com/v1/images/generations" /></div>' +
        '</div>' +
        '<div class="media-test-box">' +
        '<div class="media-test-box-title"><span>' + esc(t('实测生成图片', 'Live Image Generation Test')) + '</span></div>' +
        '<div class="row" style="gap:6px;flex-wrap:nowrap">' +
        '<input class="input" id="imgTestPrompt" style="flex:1;min-width:0;height:32px;font-size:12px" value="' + esc(state.imgTestPrompt || '') + '" placeholder="' + esc(t('输入图片描述...', 'Enter image prompt...')) + '" />' +
        '<button type="button" class="btn btn-secondary btn-sm" style="flex-shrink:0;height:32px" id="imgGenTestBtn">' + esc(t('生成测试图', 'Generate')) + '</button>' +
        '</div>' +
        '<div id="imgResultSlot">' + renderImgResultHtml() + '</div>' +
        '</div>';
    } else if (secKey === 'videoGen') {
      body =
        unifiedProvRowHtml +
        '<div class="field-group"><label class="field-label">' + esc(t('模型（Seedance / Veo / Sora / Kling 等）', 'Model (Seedance / Veo / Sora / Kling)')) + '</label>' +
        renderMediaModelPickerTriggerHtml({
          modality: 'video',
          providerId: conn.providerId || '',
          model: conn.model || 'bytedance/seedance-2.6-flash',
          providerInputId: 'mcVidProviderId',
          modelInputId: 'mcVidModel',
          triggerId: 'mcVidModelPickerBtn',
          triggerDataAttr: 'data-media-picker-key',
          triggerDataVal: 'videoGen',
          builtinLabel: t('OpenRouter / 手动配置', 'OpenRouter / Manual'),
          wrapStyle: 'width:100%'
        }) +
        '</div>' +
        renderLinkedStrip(prov, conn) +
        '<div class="row" style="gap:8px;flex-wrap:wrap;margin-top:8px">' +
        '<div class="field-group" style="flex:1;min-width:90px;margin:0"><label class="field-label">' + esc(t('分辨率', 'Resolution')) + '</label><select class="select" id="mcVidResolution">' +
        ['720p', '1080p', '480p'].map(function (r) { return '<option value="' + r + '"' + ((conn.resolution || '720p') === r ? ' selected' : '') + '>' + r + '</option>'; }).join('') +
        '</select></div>' +
        '<div class="field-group" style="flex:1;min-width:90px;margin:0"><label class="field-label">' + esc(t('画幅', 'Aspect')) + '</label><select class="select" id="mcVidAspect">' +
        ['16:9', '9:16', '1:1', '4:3', '21:9'].map(function (ar) { return '<option value="' + ar + '"' + ((conn.aspectRatio || '16:9') === ar ? ' selected' : '') + '>' + ar + '</option>'; }).join('') +
        '</select></div>' +
        '<div class="field-group" style="width:82px;margin:0"><label class="field-label">' + esc(t('时长(s)', 'Sec')) + '</label><input class="input" id="mcVidDuration" type="number" min="1" max="30" value="' + esc(String(conn.duration || 5)) + '" /></div>' +
        '</div>' +
        renderAdvToggle(advKey, isCustomOpen) +
        '<div id="mediaAdv_videoGen" class="' + (isCustomOpen ? '' : 'hidden') + '" style="margin-top:8px">' +
        '<div class="field-group"><label class="field-label">' + esc(t('视频端点覆盖', 'Video Endpoint Override')) + '</label><input class="input mono" id="mcVidUrl" value="' + esc(conn.baseUrl || '') + '" placeholder="https://openrouter.ai/api/v1/videos" /></div>' +
        '</div>' +
        '<div class="media-test-box" style="margin-top:10px">' +
        '<div class="media-test-box-title"><span>' + esc(t('实测生成视频', 'Live Video Generation Test')) + '</span></div>' +
        '<div class="row" style="gap:6px;flex-wrap:nowrap">' +
        '<input class="input" id="vidTestPrompt" style="flex:1;min-width:0;height:32px;font-size:12px" value="' + esc(state.vidTestPrompt || '') + '" placeholder="' + esc(t('输入视频描述...', 'Enter video prompt...')) + '" />' +
        '<button type="button" class="btn btn-secondary btn-sm" style="flex-shrink:0;height:32px" id="vidGenTestBtn">' + esc(t('生成测试视频', 'Generate')) + '</button>' +
        '</div>' +
        '<div id="vidResultSlot">' + renderVidResultHtml() + '</div>' +
        '</div>';
    } else if (secKey === 'webSearch') {
      var ws = conn;
      var curWsProv = String(ws.provider || 'duckduckgo').trim();
      var opts = getUiWebSearchProtocols(curWsProv);
      body =
        unifiedProvRowHtml +
        renderLinkedStrip(prov, conn) +
        '<div class="row" style="gap:8px">' +
        '<div class="field-group" style="flex:1"><label class="field-label">' + esc(t('搜索适配器', 'Search Adapter')) + '</label>' +
        '<select class="select" id="mcWsProvider">' +
        opts.map(function (entry) { return '<option value="' + esc(entry[0]) + '"' + (curWsProv === entry[0] ? ' selected' : '') + '>' + esc(entry[1]) + '</option>'; }).join('') +
        '</select></div>' +
        '<div class="field-group" style="width:150px"><label class="field-label">' + esc(t('模型（可选）', 'Model (optional)')) + '</label><input class="input mono" id="mcWsModel" value="' + esc(conn.model || '') + '" placeholder="grok/grok-4.7" /></div>' +
        '<div class="field-group" style="width:96px"><label class="field-label">' + esc(t('最大条数', 'Max')) + '</label><input class="input" id="mcWsMax" type="number" min="1" max="20" value="' + esc(String(conn.maxResults || 5)) + '" /></div>' +
        '</div>' +
        renderAdvToggle(advKey, isCustomOpen) +
        '<div id="mediaAdv_webSearch" class="' + (isCustomOpen ? '' : 'hidden') + '" style="margin-top:8px">' +
        '<div class="field-group"><label class="field-label">' + esc(t('搜索端点覆盖', 'Search Endpoint Override')) + '</label><input class="input mono" id="mcWsUrl" value="' + esc(conn.baseUrl || conn.endpoint || '') + '" placeholder="https://api.exa.ai" /></div>' +
        '</div>' +
        '<div class="media-test-box">' +
        '<div class="media-test-box-title"><span>' + esc(t('实测联网搜索', 'Live Web Search Test')) + '</span></div>' +
        '<div class="row" style="gap:6px;flex-wrap:nowrap">' +
        '<input class="input" id="wsTestQuery" style="flex:1;min-width:0;height:32px;font-size:12px" value="' + esc(state.wsTestQuery || '') + '" placeholder="' + esc(t('输入搜索词...', 'Enter query...')) + '" />' +
        '<button type="button" class="btn btn-secondary btn-sm" style="flex-shrink:0;height:32px" id="wsRunTestBtn">' + esc(t('测试搜索', 'Search')) + '</button>' +
        '</div>' +
        '<div id="wsResultSlot">' + renderWsResultHtml() + '</div>' +
        '</div>';
    }

    var rankCls = connIdx === 0 ? 'is-primary' : (connIdx === 1 ? 'is-secondary' : 'is-backup');
    return (
      '<div class="media-conn-editor">' +
      '<div class="media-conn-editor-head">' +
      '<div class="row" style="gap:8px;min-width:0">' +
      '<span class="media-conn-rank ' + rankCls + '">' + esc(getMediaConnBadgeText(connIdx)) + '</span>' +
      '<strong style="font-size:12.5px">' + esc(t('详细配置', 'Connection Settings')) + '</strong>' +
      '</div>' +
      '<input class="input media-conn-label-input" id="mcActiveConnLabel" value="' + esc(conn.label || '') + '" placeholder="' + esc(t('备注名称（如：备用账号）', 'Label (optional)')) + '" />' +
      '</div>' +
      body +
      '<div class="media-conn-editor-foot">' +
      renderMediaTestBadge(secKey) +
      '<span class="spacer"></span>' +
      '<button type="button" class="btn btn-secondary btn-xs" data-test-media="' + esc(secKey) + '" data-test-conn-id="' + esc(conn.id) + '">' + esc(t('测试连通', 'Test Connection')) + '</button>' +
      '<button type="button" class="btn btn-xs" data-save-media-inline="' + esc(secKey) + '">' + esc(t('保存配置', 'Save')) + '</button>' +
      '</div>' +
      '</div>'
    );
  }

  function getMediaShortcutPresetById(id) {
    var list = (MEDIA_PROVIDER_REGISTRY && MEDIA_PROVIDER_REGISTRY.shortcuts) || [];
    for (var i = 0; i < list.length; i++) {
      if (list[i].id === id) return list[i];
    }
    return null;
  }

  function openMediaShortcutModal(shortcut) {
    if (!shortcut) return;
    var providers = (state.modelResp && state.modelResp.config && state.modelResp.config.providers) || [];
    var existingProv = providers.find(function (p) {
      return p.id === ('prov-' + shortcut.catalogPresetId) || p.id === shortcut.id;
    }) || null;
    var extraKeys = shortcut.extraEndpoints ? Object.keys(shortcut.extraEndpoints) : [];
    var hasVoiceAction = (shortcut.quickActions || []).some(function (qa) { return qa.action === 'fetch-voices'; });
    var voiceActionObj = hasVoiceAction ? shortcut.quickActions.find(function (qa) { return qa.action === 'fetch-voices'; }) : null;

    var secChecksHtml = (shortcut.bindings || []).map(function (b) {
      var cap = getMediaCapDef(b.section);
      return checkboxHtml(
        '',
        true,
        '<strong>' + esc(t(cap.titleZh, cap.titleEn)) + '</strong> · <span class="mono" style="font-size:11.5px;color:var(--text-muted)">' + esc(b.model) + '</span>',
        'data-sc-section="' + esc(b.section) + '"',
        { card: true }
      );
    }).join('');

    var body =
      '<form id="mediaShortcutForm" class="stack" style="gap:12px">' +
      '<div class="row" style="gap:10px;align-items:center">' +
      '<div class="provider-card-icon">' + renderProviderIcon(shortcut.iconKey || shortcut.providerKind, 22) + '</div>' +
      '<div style="flex:1;min-width:0">' +
      '<div style="font-weight:600;font-size:14px">' + esc(t(shortcut.nameZh, shortcut.name)) + '</div>' +
      '<div style="font-size:12px;color:var(--text-muted)">' + esc(t(shortcut.descriptionZh, shortcut.description)) + '</div>' +
      '</div></div>' +
      '<div class="field-group"><label class="field-label">' + esc(t('API Key（将同步写入「模型接入」供应商）', 'API Key (saved to unified Model Access provider)')) + '</label>' +
      '<input class="input" id="scApiKey" type="password" value="" autocomplete="new-password" placeholder="' + esc(existingProv && existingProv.hasApiKey ? t('已配置密钥（留空自动复用）', 'Key already configured — leave blank to reuse') : (shortcut.requiresKey ? 'sk-...' : t('可选', 'Optional'))) + '" /></div>' +
      '<div class="field-group"><label class="field-label">Base URL</label><input class="input mono" id="scBaseUrl" value="' + esc((existingProv && existingProv.baseUrl) || shortcut.baseUrl || '') + '" /></div>' +
      (extraKeys.length > 0
        ? '<div class="field-group"><label class="field-label">' + esc(t('预置能力端点（将自动写入供应商 extraEndpoints）', 'Preset Capability Endpoints')) + '</label>' +
          '<div class="stack" style="gap:4px;font-size:11.5px">' +
          extraKeys.map(function (ek) {
            return '<div class="row" style="gap:8px"><span class="badge">' + esc(ek) + '</span><span class="mono" style="color:var(--text-secondary)">' + esc(shortcut.extraEndpoints[ek]) + '</span></div>';
          }).join('') +
          '</div></div>'
        : '') +
      '<div class="field-group"><label class="field-label">' + esc(t('一键绑定到以下媒体能力', 'Capabilities to bind')) + '</label><div class="stack" style="gap:6px">' + secChecksHtml + '</div></div>' +
      (voiceActionObj
        ? checkboxHtml('scAutoFetchVoices', true, esc(t('保存后自动' + voiceActionObj.labelZh, 'Auto ' + voiceActionObj.label + ' after setup')))
        : '') +
      '<div class="row" style="justify-content:flex-end;gap:8px;padding-top:8px;border-top:1px solid var(--border-subtle)">' +
      '<button type="button" class="btn btn-secondary btn-sm" id="scCancelBtn">' + esc(t('取消', 'Cancel')) + '</button>' +
      '<button type="submit" class="btn btn-sm" id="scApplyBtn">' + esc(t('一键配置并绑定', 'Apply Shortcut')) + '</button>' +
      '</div></form>';

    openModal(t('快捷接入：' + shortcut.nameZh, 'Quick Shortcut: ' + shortcut.name), body, function (close) {
      var cancelBtn = document.getElementById('scCancelBtn');
      if (cancelBtn) cancelBtn.onclick = close;
      document.getElementById('mediaShortcutForm').onsubmit = async function (ev) {
        ev.preventDefault();
        var chks = document.querySelectorAll('[data-sc-section]');
        var sections = [];
        for (var ci = 0; ci < chks.length; ci++) {
          if (chks[ci].checked) sections.push(chks[ci].getAttribute('data-sc-section'));
        }
        var btn = document.getElementById('scApplyBtn');
        if (btn) btn.disabled = true;
        try {
          var res = await api('/media-config/apply-shortcut', {
            method: 'POST',
            body: JSON.stringify({
              shortcutId: shortcut.id,
              apiKey: document.getElementById('scApiKey').value.trim() || undefined,
              baseUrl: document.getElementById('scBaseUrl').value.trim() || undefined,
              sections: sections,
              autoFetchVoices: Boolean(document.getElementById('scAutoFetchVoices') && document.getElementById('scAutoFetchVoices').checked)
            })
          });
          if (res && res.config) state.mediaConfig = res.config;
          if (res && res.modelConfig && state.modelResp) state.modelResp.config = res.modelConfig;
          state.mediaSelectedConnId = state.mediaSelectedConnId || {};
          if (sections.indexOf('tts') !== -1) state.mediaExpandedKey = 'tts';
          else if (sections.length > 0) state.mediaExpandedKey = sections[0];
          if (state.mediaExpandedKey && res && res.config && res.config[state.mediaExpandedKey]) {
            var ac = res.config[state.mediaExpandedKey].activeConnectionId || (res.config[state.mediaExpandedKey].connections && res.config[state.mediaExpandedKey].connections[0] && res.config[state.mediaExpandedKey].connections[0].id);
            if (ac) state.mediaSelectedConnId[state.mediaExpandedKey] = ac;
          }
          if (res && res.voicesFetch && Array.isArray(res.voicesFetch.voices) && res.voicesFetch.voices.length > 0) {
            state.ttsFetchedPreview = res.voicesFetch.voices;
            state.ttsFetchSelectedIds = {};
            state.ttsFetchNotice = '';
          }
          close();
          toast(t('已配置并绑定 ' + shortcut.nameZh, 'Configured & bound ' + shortcut.name), 'success');
          render();
        } catch (err) {
          toast((err && err.message) || t('快捷配置失败', 'Shortcut setup failed'), 'danger');
        } finally {
          if (btn) btn.disabled = false;
        }
      };
    });
  }

  function renderMediaPage() {
    var mc = state.mediaConfig = state.mediaConfig || {};
    var providers = (state.modelResp && state.modelResp.config && state.modelResp.config.providers) || [];
    var expandedKey = state.mediaExpandedKey || '';
    var connTests = state.mediaConnTestResults || {};

    var cardsHtml = MEDIA_CAP_DEFS.map(function (def) {
      var secKey = def.key;
      var sec = mc[secKey] = mc[secKey] || {};
      var conns = ensureUiSectionConnections(sec, secKey);
      var primary = conns[0];
      var isExp = expandedKey === secKey;
      var isEnabled = sec.enabled !== false;
      var pIconKey = getConnIconKey(secKey, primary, providers);
      var pTitle = getConnDisplayTitle(secKey, primary, providers);
      var pModel = primary.model ? String(primary.model) : '';
      var switchId = secKey === 'realtimeVoice' ? 'mcRvEnabled'
        : secKey === 'stt' ? 'mcSttEnabled'
        : secKey === 'tts' ? 'mcTtsEnabled'
        : secKey === 'imageGen' ? 'mcImgEnabled'
        : secKey === 'videoGen' ? 'mcVidEnabled'
        : 'mcWsEnabled';

      var quickPillsHtml = conns.slice(0, 4).map(function (c, idx) {
        var cTitle = getConnDisplayTitle(secKey, c, providers);
        var shortName = cTitle.length > 14 ? cTitle.slice(0, 14) + '…' : cTitle;
        var isPri = idx === 0;
        var pillCls = 'media-quick-pill' + (isPri ? ' is-primary' : '') + (c.enabled === false ? ' is-disabled' : '');
        return '<button type="button" class="' + pillCls + '" data-media-quick-switch="' + esc(secKey) + '" data-conn-id="' + esc(c.id) + '" title="' + esc(isPri ? t('当前主选: ', 'Active primary: ') + cTitle : t('点击切换为主选: ', 'Click to set as primary: ') + cTitle) + '">' +
          '<span class="media-quick-pill-rank">' + esc(getMediaConnShortBadge(idx)) + '</span>' +
          '<span>' + esc(shortName) + '</span>' +
          '</button>';
      }).join('') + (conns.length > 4 ? '<span class="media-quick-more">+' + (conns.length - 4) + '</span>' : '');

      var summaryLine = '';
      if (pIconKey) summaryLine += renderProviderIcon(pIconKey, 13) + ' ';
      summaryLine += esc(pTitle) + (pModel ? (' <span class="media-cap-model">' + esc(pModel) + '</span>') : '');
      if (secKey === 'tts' && (primary.voice || primary.referenceId)) {
        var entryVoices = getSavedTtsVoicesForConn(sec, primary);
        var vId = String(primary.voice || primary.referenceId || '');
        var vObj = entryVoices.find(function (v) { return v && (v.id === vId || v.referenceId === vId || v.voice === vId); }) || null;
        if (vObj && vObj.name) {
          summaryLine += ' <span class="media-cap-voice-pill">' + esc(vObj.name) + '</span>';
        }
      }

      var headerHtml =
        '<div class="media-cap-header" data-media-expand="' + esc(secKey) + '" role="button" tabindex="0">' +
        '<div class="media-cap-main">' +
        '<span class="media-cap-icon" style="color:' + def.color + ';background:' + def.bg + '">' + def.iconSvg + '</span>' +
        '<div class="media-cap-meta">' +
        '<div class="media-cap-title-row">' +
        '<strong class="media-cap-title">' + esc(t(def.titleZh, def.titleEn)) + '</strong>' +
        (conns.length > 1 ? '<span class="media-cap-count">' + esc(t(conns.length + ' 通道', conns.length + ' routes')) + '</span>' : '') +
        '</div>' +
        '<div class="media-cap-sub">' + summaryLine + '</div>' +
        '</div>' +
        '</div>' +
        '<div class="media-quick-bar" data-stop-expand="1">' + quickPillsHtml + '</div>' +
        '<div class="media-cap-actions" data-stop-expand="1">' +
        '<span class="media-cap-switch-wrap" data-media-sec-switch="' + esc(secKey) + '">' + switchHtml(switchId, isEnabled) + '</span>' +
        '<span class="media-cap-chev">' + (isExp ? CHEV_UP_SVG : CHEV_DOWN_SVG) + '</span>' +
        '</div>' +
        '</div>';

      var bodyHtml = '';
      if (isExp) {
        var activeInfo = getActiveMediaConn(secKey);
        var connRowsHtml = conns.map(function (c, idx) {
          var isSel = c.id === activeInfo.conn.id;
          var cIcon = getConnIconKey(secKey, c, providers);
          var cTitle = getConnDisplayTitle(secKey, c, providers);
          var cTest = connTests[secKey + ':' + c.id];
          var rankCls = idx === 0 ? 'is-primary' : (idx === 1 ? 'is-secondary' : 'is-backup');
          var authTag = c.oauthAccountId
            ? '<span class="badge badge-success" style="font-size:10px;padding:0 6px;height:18px">OAuth</span>'
            : hasMediaKeyConfigured(c)
              ? '<span class="badge badge-success" style="font-size:10px;padding:0 6px;height:18px">Key</span>'
              : (!c.providerId && !c.baseUrl ? '<span class="badge" style="font-size:10px;padding:0 6px;height:18px">' + esc(t('内置', 'Built-in')) + '</span>' : '');
          var testTag = '';
          if (cTest) {
            if (cTest.testing) testTag = '<span class="badge" style="font-size:10px;padding:0 6px;height:18px">...</span>';
            else if (cTest.ok) testTag = '<span class="badge badge-success" style="font-size:10px;padding:0 6px;height:18px">' + esc((cTest.latencyMs != null ? cTest.latencyMs + 'ms' : 'OK')) + '</span>';
            else testTag = '<span class="badge badge-danger" style="font-size:10px;padding:0 6px;height:18px" title="' + esc(cTest.error || '') + '">' + esc(t('失败', 'Err')) + '</span>';
          }
          return (
            '<div class="media-conn-row' + (isSel ? ' selected' : '') + (c.enabled === false ? ' is-disabled' : '') + '" data-media-select-conn="' + esc(secKey) + '" data-conn-id="' + esc(c.id) + '">' +
            '<span class="media-conn-rank ' + rankCls + '">' + esc(getMediaConnBadgeText(idx)) + '</span>' +
            '<div class="media-conn-info">' +
            (cIcon ? renderProviderIcon(cIcon, 15) : '') +
            '<span class="media-conn-name">' + esc(cTitle) + '</span>' +
            (c.model ? '<span class="media-conn-model mono">' + esc(c.model) + '</span>' : '') +
            authTag +
            testTag +
            '</div>' +
            '<div class="media-conn-ops" data-stop-expand="1">' +
            (idx > 0 ? '<button type="button" class="btn btn-secondary btn-xs" data-media-set-primary="' + esc(secKey) + '" data-conn-id="' + esc(c.id) + '">' + esc(t('设为主选', 'Set Primary')) + '</button>' : '') +
            (conns.length > 1 ? '<button type="button" class="media-icon-btn" data-media-move-conn="' + esc(secKey) + '" data-conn-id="' + esc(c.id) + '" data-dir="up" title="' + esc(t('上移优先级', 'Move up')) + '"' + (idx === 0 ? ' disabled' : '') + '>&uarr;</button>' : '') +
            (conns.length > 1 ? '<button type="button" class="media-icon-btn" data-media-move-conn="' + esc(secKey) + '" data-conn-id="' + esc(c.id) + '" data-dir="down" title="' + esc(t('下移优先级', 'Move down')) + '"' + (idx === conns.length - 1 ? ' disabled' : '') + '>&darr;</button>' : '') +
            '<button type="button" class="btn btn-secondary btn-xs" data-test-media-conn="' + esc(secKey) + '" data-conn-id="' + esc(c.id) + '">' + esc(t('测试', 'Test')) + '</button>' +
            '<button type="button" class="media-icon-btn" data-media-toggle-conn="' + esc(secKey) + '" data-conn-id="' + esc(c.id) + '" title="' + esc(c.enabled === false ? t('启用此通道', 'Enable') : t('停用此通道', 'Disable')) + '">' + (c.enabled === false ? '&#9675;' : '&#9679;') + '</button>' +
            (conns.length > 1 ? '<button type="button" class="media-icon-btn is-danger" data-media-del-conn="' + esc(secKey) + '" data-conn-id="' + esc(c.id) + '" title="' + esc(t('删除通道', 'Delete')) + '">&times;</button>' : '') +
            '</div>' +
            '</div>'
          );
        }).join('');

        bodyHtml =
          '<div class="media-cap-body">' +
          '<div class="media-conn-section">' +
          '<div class="media-conn-section-head">' +
          '<div><strong>' + esc(t('接入通道与容灾顺序', 'Connections & Failover Order')) + '</strong><span class="media-conn-hint">' + esc(t('主选失败时自动依次切换至次选 / 备选', 'Auto-fails over from primary to secondary/backups')) + '</span></div>' +
          '<button type="button" class="btn btn-secondary btn-xs" data-media-add-conn="' + esc(secKey) + '">+ ' + esc(t('添加接入', 'Add Connection')) + '</button>' +
          '</div>' +
          '<div class="media-conn-list">' + connRowsHtml + '</div>' +
          '</div>' +
          renderMediaCapEditorHtml(secKey, sec, activeInfo.conn, activeInfo.index, providers) +
          '</div>';
      }

      return '<div class="media-cap-card' + (isExp ? ' expanded' : '') + (isEnabled ? '' : ' is-off') + '" data-media-card="' + esc(secKey) + '">' + headerHtml + bodyHtml + '</div>';
    }).join('');

    return (
      '<section data-page="media">' +
      '<div class="page-header">' +
      '<div><h1 class="page-title">' + esc(t('语音与媒体', 'Voice & Media')) + '</h1><p class="page-sub">' + esc(t('支持每项能力配置多条接入通道，设置主选/次选自动容灾，点击任意条目展开详细配置', 'Configure multiple connections per capability with primary/secondary failover; click to expand')) + '</p></div>' +
      '<button type="button" class="btn" id="saveMediaBtn">' + esc(t('保存配置', 'Save Settings') + (state.mediaDirty ? ' *' : '')) + '</button>' +
      '</div>' +

      '<div class="media-unified-banner">' +
      '<div class="row" style="gap:10px;min-width:0">' +
      '<span style="display:inline-flex;color:var(--accent);flex-shrink:0"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3a3 3 0 0 0-3 3v6a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3Z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/><path d="M12 19v3"/></svg></span>' +
      '<div style="font-size:12.5px;font-weight:500;color:var(--text-secondary)">' + esc(t('所有媒体能力统一复用「模型接入」中的 ' + providers.length + ' 个供应商（支持自定义地址、密钥与 Headers）', 'All media capabilities share the ' + providers.length + ' unified Model Access providers (including custom URLs, keys & headers)')) + '</div>' +
      '</div>' +
      '<div class="row" style="gap:6px;flex-shrink:0">' +
      '<button type="button" class="btn btn-secondary btn-xs" id="addCustomProvFromMediaBtn">+ ' + esc(t('自定义供应商', 'Custom Provider')) + '</button>' +
      '<button type="button" class="btn btn-secondary btn-xs" id="goModelsFromMediaBtn">' + esc(t('管理服务商', 'Manage Providers')) + '</button>' +
      '</div>' +
      '</div>' +

      '<div class="media-shortcut-bar" style="display:flex;flex-wrap:wrap;align-items:center;gap:6px;margin-bottom:12px">' +
      '<span style="font-size:11.5px;color:var(--text-muted);font-weight:600;margin-right:2px">' + esc(t('常用服务商快捷接入：', 'Quick Presets:')) + '</span>' +
      (((MEDIA_PROVIDER_REGISTRY && MEDIA_PROVIDER_REGISTRY.shortcuts) || []).map(function (sc) {
        return '<button type="button" class="btn btn-secondary btn-xs" data-media-shortcut="' + esc(sc.id) + '" style="gap:5px;height:28px">' +
          renderProviderIcon(sc.iconKey || sc.providerKind, 14) +
          '<span>' + esc(t(sc.nameZh, sc.name)) + '</span>' +
          (sc.badge ? '<span class="badge" style="font-size:9.5px;padding:0 5px">' + esc(t(sc.badgeZh || sc.badge, sc.badge)) + '</span>' : '') +
          '</button>';
      }).join('')) +
      '</div>' +

      '<div class="media-cap-list">' + cardsHtml + '</div>' +
      '</section>'
    );
  }

`;
