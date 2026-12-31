import { getUiMediaProviderRegistry } from '../../media-provider-registry.js';

const SERIALIZED_MEDIA_PROVIDER_REGISTRY = JSON.stringify(getUiMediaProviderRegistry());

export const ADMIN_UI_CAP_SHARED_JS = `
  /* ========================== CAPABILITY PAGES: MODELS, MEDIA, EXTENSIONS, WEBHOOKS ========================== */
  var MEDIA_PROVIDER_REGISTRY = ${SERIALIZED_MEDIA_PROVIDER_REGISTRY};

  var CHEV_DOWN_SVG = '<svg class="ui-chev-svg" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 6l4 4 4-4"/></svg>';
  var CHEV_UP_SVG = '<svg class="ui-chev-svg is-up" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 6l4 4 4-4"/></svg>';
  var CHEV_RIGHT_SVG = '<svg class="ui-chev-svg is-right" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 6l4 4 4-4"/></svg>';
  var REFRESH_SVG = '<svg class="ui-icon-svg" width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M13.5 8a5.5 5.5 0 1 1-1.45-3.73"/><path d="M13.5 2.75v2.75h-2.75"/></svg>';
  var CLOSE_X_SVG = '<svg class="ui-icon-svg" width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8"/></svg>';

  var SCENARIO_META = {
    suggestions: {
      descZh: '输入回复建议与快捷补全',
      descEn: 'Quick replies & input completions',
      svg: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="m12 3-1.9 5.8a2 2 0 0 1-1.3 1.3L3 12l5.8 1.9a2 2 0 0 1 1.3 1.3L12 21l1.9-5.8a2 2 0 0 1 1.3-1.3L21 12l-5.8-1.9a2 2 0 0 1-1.3-1.3Z"/></svg>'
    },
    compaction: {
      descZh: '长对话历史摘要与窗口压缩',
      descEn: 'Summarize & compress long context',
      svg: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M4 14h6v6M20 10h-6V4M14 10l7-7M3 21l7-7"/></svg>'
    },
    memory: {
      descZh: '长期记忆提炼与事实归档',
      descEn: 'Extract long-term memories & facts',
      svg: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 5a3 3 0 1 0-5.997.125 4 4 0 0 0-2.526 5.77 4 4 0 0 0 .556 6.588A4 4 0 1 0 12 18Z"/><path d="M12 5a3 3 0 1 1 5.997.125 4 4 0 0 1 2.526 5.77 4 4 0 0 1-.556 6.588A4 4 0 1 1 12 18Z"/></svg>'
    },
    autoReview: {
      descZh: '工具调用与输出安全审核',
      descEn: 'Safety review for tools & outputs',
      svg: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><path d="m9 12 2 2 4-4"/></svg>'
    },
    decisionGate: {
      descZh: '自动审核前置快速决策模型（可选，支持 createDecision / Moderation / 快模型）',
      descEn: 'Optional fast pre-screen gate for Auto-review (createDecision / Moderation / fast classifier)',
      svg: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/></svg>'
    },
    subagent: {
      descZh: '并行子任务与后台 Agent 执行',
      descEn: 'Parallel subtasks & worker agents',
      svg: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="3" width="6" height="5" rx="1.5"/><rect x="3" y="16" width="6" height="5" rx="1.5"/><rect x="15" y="16" width="6" height="5" rx="1.5"/><path d="M12 8v4M6 16v-2a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v2"/></svg>'
    },
    automation: {
      descZh: '定时计划与自动触发任务',
      descEn: 'Scheduled & automated workflows',
      svg: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>'
    },
    voiceCall: {
      descZh: '语音通话独立模型（未设时默认跟随各 Bot 自身模型；低延迟口语对话，复杂操作异步派单主线程）',
      descEn: 'Dedicated voice call model (defaults to each Bot’s model; low-latency spoken frontdesk that dispatches tasks to main thread)',
      svg: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z"/></svg>'
    }
  };

  function renderOAuthAdvToggleInner(isOpen) {
    return (isOpen ? CHEV_DOWN_SVG : CHEV_RIGHT_SVG) +
      '<span>' + esc(isOpen ? t('收起高级设置', 'Hide Advanced') : t('高级设置 / 自定义参数', 'Advanced / Custom Overrides')) + '</span>';
  }

  function cleanOAuthDisplayName(rawName, pid) {
    var cleaned = String(rawName || pid || '').split(' (OAuth)').join('').split(' / ChatGPT').join(' / Codex').trim();
    if (cleaned.indexOf('Google Gemini') === 0) return 'Gemini';
    if (cleaned.indexOf('Qwen Portal') === 0) return 'Qwen Portal';
    if (cleaned.indexOf('Anthropic / Claude') === 0) return 'Claude';
    if (pid === 'cursor' || cleaned.indexOf('Cursor') === 0) return 'Cursor';
    if (cleaned.indexOf('Custom OAuth') === 0) return t('自定义 OAuth', 'Custom');
    return cleaned;
  }

  function effortLabel(ef) {
    var k = String(ef || 'default').toLowerCase();
    if (k === 'default' || k === '') return t('默认', 'Default');
    if (k === 'auto') return t('自动', 'Auto');
    if (k === 'none') return t('关闭', 'Off');
    if (k === 'minimal') return t('极简', 'Minimal');
    if (k === 'low') return t('低', 'Low');
    if (k === 'medium') return t('中', 'Med');
    if (k === 'high') return t('高', 'High');
    if (k === 'xhigh') return 'xHigh';
    if (k === 'max') return 'Max';
    if (k === 'ultra') return 'Ultra';
    if (k === 'persistent') return t('持久', 'Persistent');
    return k.charAt(0).toUpperCase() + k.slice(1);
  }

  function getCatalogModelEfforts(providerId, modelId) {
    var syncedMap = state.syncedCatalogs || (state.modelResp && state.modelResp.syncedCatalogs) || {};
    var entry = syncedMap[providerId];
    var list = (entry && Array.isArray(entry.models)) ? entry.models : [];
    var low = String(modelId || '').toLowerCase();
    for (var i = 0; i < list.length; i++) {
      var m = list[i];
      if (m && String(m.id || '').toLowerCase() === low && Array.isArray(m.efforts) && m.efforts.length > 0) {
        return m.efforts;
      }
    }
    return null;
  }

  function getProfileEfforts(profile, selectedEffort) {
    var out = ['default'];
    var raw = (profile && Array.isArray(profile.efforts) && profile.efforts.length > 0)
      ? profile.efforts
      : (profile ? getCatalogModelEfforts(profile.providerId, profile.model) : null);
    if (!raw || raw.length === 0) raw = ['low', 'medium', 'high'];
    for (var i = 0; i < raw.length; i++) {
      var e = String(raw[i] || '').trim();
      if (e && out.indexOf(e) === -1) out.push(e);
    }
    var sel = String(selectedEffort || '').trim();
    if (sel && sel !== 'default' && out.indexOf(sel) === -1) {
      out.push(sel);
    }
    return out;
  }

  function pruneRemovedProfilesFromRoutes(cfg) {
    var valid = {};
    for (var i = 0; i < (cfg.profiles || []).length; i++) valid[cfg.profiles[i].id] = true;
    var firstValid = cfg.profiles && cfg.profiles[0] ? cfg.profiles[0].id : '';
    if (cfg.defaultRoute) {
      if (!valid[cfg.defaultRoute.profileId] && firstValid) cfg.defaultRoute.profileId = firstValid;
      cfg.defaultRoute.fallbacks = (cfg.defaultRoute.fallbacks || []).filter(function (f) { return f && valid[f.profileId]; });
    }
    if (cfg.botRoutes) {
      var nextBots = {};
      Object.keys(cfg.botRoutes).forEach(function (bid) {
        var br = cfg.botRoutes[bid];
        if (!br || !valid[br.profileId]) return;
        br.fallbacks = (br.fallbacks || []).filter(function (f) { return f && valid[f.profileId]; });
        nextBots[bid] = br;
      });
      cfg.botRoutes = nextBots;
    }
    if (cfg.scenarioRoutes) {
      Object.keys(cfg.scenarioRoutes).forEach(function (sk) {
        var sr = cfg.scenarioRoutes[sk];
        if (!sr || !valid[sr.profileId]) delete cfg.scenarioRoutes[sk];
      });
    }
    if (cfg.botVoiceRoutes) {
      Object.keys(cfg.botVoiceRoutes).forEach(function (bid) {
        var vr = cfg.botVoiceRoutes[bid];
        if (!vr || !valid[vr.profileId]) delete cfg.botVoiceRoutes[bid];
      });
    }
    if (cfg.adaptiveRouting && cfg.adaptiveRouting.tiers) {
      Object.keys(cfg.adaptiveRouting.tiers).forEach(function (tk) {
        var tr = cfg.adaptiveRouting.tiers[tk];
        if (!tr || !valid[tr.profileId]) delete cfg.adaptiveRouting.tiers[tk];
      });
    }
  }

  function captureRoutingFormDraft(cfg) {
    if (!cfg) return cfg;
    var defProfEl = document.getElementById('defRouteProfile');
    var defEffEl = document.getElementById('defRouteEffort');
    if (defProfEl || defEffEl) {
      var fallbackFirst = (cfg.profiles && cfg.profiles[0] && cfg.profiles[0].id) || '';
      cfg.defaultRoute = cfg.defaultRoute || { profileId: fallbackFirst, effort: 'default', fallbacks: [] };
      if (defProfEl) cfg.defaultRoute.profileId = defProfEl.value;
      if (defEffEl) cfg.defaultRoute.effort = defEffEl.value;
    }
    var fbEls = document.querySelectorAll('[data-fb-profile]');
    if (fbEls && fbEls.length > 0) {
      var nextFallbacks = [];
      for (var i = 0; i < fbEls.length; i++) {
        var idx = fbEls[i].getAttribute('data-fb-profile');
        var efEl = document.querySelector('[data-fb-effort="' + idx + '"]');
        nextFallbacks.push({
          profileId: fbEls[i].value,
          effort: efEl ? efEl.value : 'default',
          order: i
        });
      }
      cfg.defaultRoute = cfg.defaultRoute || { profileId: '', effort: 'default', fallbacks: [] };
      cfg.defaultRoute.fallbacks = nextFallbacks;
    }
    var scAny = document.querySelector('[data-sc-profile]');
    if (scAny) {
      cfg.scenarioRoutes = cfg.scenarioRoutes || {};
      SCENARIOS.forEach(function (sc) {
        var pEl = document.querySelector('[data-sc-profile="' + sc.key + '"]');
        var eEl = document.querySelector('[data-sc-effort="' + sc.key + '"]');
        if (pEl && pEl.value) {
          cfg.scenarioRoutes[sc.key] = { profileId: pEl.value, effort: eEl ? eEl.value : 'default' };
        } else if (pEl) {
          delete cfg.scenarioRoutes[sc.key];
        }
      });
    }
    var arEnabledEl = document.getElementById('adaptiveRoutingEnabled');
    var arModelEl = document.getElementById('adaptiveClassifierModel');
    if (arEnabledEl || arModelEl) {
      var arEnabled = Boolean(arEnabledEl && arEnabledEl.checked);
      var arModel = arModelEl ? String(arModelEl.value || '').trim() : '';
      var arTiers = {};
      ['simple', 'medium', 'complex'].forEach(function (tierKey) {
        var tpEl = document.querySelector('[data-adaptive-tier-profile="' + tierKey + '"]');
        var teEl = document.querySelector('[data-adaptive-tier-effort="' + tierKey + '"]');
        if (tpEl && tpEl.value) {
          arTiers[tierKey] = { profileId: tpEl.value, effort: teEl ? teEl.value : 'auto' };
        }
      });
      if (arModel) {
        cfg.adaptiveRouting = {
          enabled: arEnabled,
          classifierModel: arModel,
          tiers: Object.keys(arTiers).length > 0 ? arTiers : null
        };
      } else {
        cfg.adaptiveRouting = null;
      }
    }
    var botOverrideEls = document.querySelectorAll('[data-bot-override-profile]');
    if (botOverrideEls && botOverrideEls.length > 0) {
      cfg.botRoutes = cfg.botRoutes || {};
      for (var bi = 0; bi < botOverrideEls.length; bi++) {
        var bid = botOverrideEls[bi].getAttribute('data-bot-override-profile');
        var beEl = document.querySelector('[data-bot-override-effort="' + bid + '"]');
        var val = botOverrideEls[bi].value;
        if (val) {
          var prevBr = cfg.botRoutes[bid] || {};
          var botFbEls = document.querySelectorAll('[data-bot-fb-profile="' + bid + '"]');
          var nextBotFbs = [];
          if (botFbEls && botFbEls.length > 0) {
            for (var bfi = 0; bfi < botFbEls.length; bfi++) {
              var fbPid = botFbEls[bfi].value;
              if (!fbPid) continue;
              var fbIdx = botFbEls[bfi].getAttribute('data-bot-fb-index');
              var fbEfEl = document.querySelector('[data-bot-fb-effort="' + bid + '"][data-bot-fb-index="' + fbIdx + '"]');
              nextBotFbs.push({
                profileId: fbPid,
                effort: fbEfEl ? fbEfEl.value : 'default',
                order: nextBotFbs.length
              });
              if (nextBotFbs.length >= 12) break;
            }
          } else if (Array.isArray(prevBr.fallbacks)) {
            nextBotFbs = prevBr.fallbacks.slice(0, 12);
          }
          cfg.botRoutes[bid] = {
            profileId: val,
            effort: beEl ? beEl.value : (prevBr.effort || 'default'),
            fallbacks: nextBotFbs
          };
        } else {
          delete cfg.botRoutes[bid];
        }
      }
    }
    var botVoiceEls = document.querySelectorAll('[data-bot-voice-profile]');
    if (botVoiceEls && botVoiceEls.length > 0) {
      cfg.botVoiceRoutes = cfg.botVoiceRoutes || {};
      for (var bvi = 0; bvi < botVoiceEls.length; bvi++) {
        var bvid = botVoiceEls[bvi].getAttribute('data-bot-voice-profile');
        var bvVal = botVoiceEls[bvi].value;
        if (bvVal) {
          var prevBvr = cfg.botVoiceRoutes[bvid] || {};
          cfg.botVoiceRoutes[bvid] = {
            profileId: bvVal,
            effort: prevBvr.effort || 'default'
          };
        } else {
          delete cfg.botVoiceRoutes[bvid];
        }
      }
    }
    return cfg;
  }

  function fmtRelativeShort(ts) {
    if (!ts) return '';
    var diff = Math.max(0, Date.now() - Number(ts));
    var min = Math.floor(diff / 60000);
    if (min < 1) return t('刚刚', 'just now');
    if (min < 60) return min + t(' 分钟前', 'm ago');
    var hr = Math.floor(min / 60);
    if (hr < 24) return hr + t(' 小时前', 'h ago');
    return Math.floor(hr / 24) + t(' 天前', 'd ago');
  }

  function fmtShortCtx(tokens) {
    var n = Number(tokens || 0);
    if (!n) return '';
    if (n >= 1000000) return (n % 1000000 === 0 ? (n / 1000000) : (n / 1000000).toFixed(1)) + 'M';
    return Math.round(n / 1000) + 'K';
  }

  function fmtPriceNum(n) {
    var v = Number(n);
    if (!Number.isFinite(v)) return '0';
    if (v === 0) return '0';
    if (v < 0.01) return v.toFixed(4).replace(/0+$/, '').replace(/\\.$/, '');
    if (v < 1) return v.toFixed(3).replace(/0+$/, '').replace(/\\.$/, '');
    return v.toFixed(2).replace(/\\.00$/, '');
  }

  function fmtPriceShort(pricing) {
    if (!pricing || typeof pricing !== 'object') return '';
    var inp = Number(pricing.input);
    var out = Number(pricing.output);
    if (!Number.isFinite(inp) || !Number.isFinite(out)) return '';
    var sym = pricing.currency === 'CNY' ? '¥' : '$';
    if (inp === 0 && out === 0) return t('免费', 'Free');
    return sym + fmtPriceNum(inp) + ' / ' + sym + fmtPriceNum(out);
  }

  function priceSourceLabel(src) {
    if (src === 'custom') return t('自定义', 'Custom');
    if (src === 'openrouter') return 'OpenRouter';
    if (src === 'models.dev') return 'models.dev';
    if (src === 'builtin') return t('预置', 'Preset');
    return '';
  }

  /** Tri-state context mode; profiles saved before have no value and mean inherit. */
  function contextModeOf(profile) {
    var raw = profile && profile.contextMode;
    return raw === 'manual' || raw === 'auto' ? raw : 'inherit';
  }

  /** Global compaction defaults every inherit profile follows (compaction.defaults on the model config). */
  function globalCompactionDefaults() {
    var cfg = state.modelResp && state.modelResp.config;
    return (cfg && cfg.compaction && cfg.compaction.defaults) || {};
  }

  function contextModeLabel(mode) {
    if (mode === 'manual') return t('手动', 'manual');
    if (mode === 'auto') return t('自动', 'auto');
    return t('继承全局', 'inherit');
  }

  /** Three-option selector for a profile's context mode. */
  function contextModeSelectHtml(id, selected, extraAttrs) {
    var opts = ['inherit', 'auto', 'manual'].map(function (m) {
      return '<option value="' + m + '"' + (m === selected ? ' selected' : '') + '>' + esc(contextModeLabel(m)) + '</option>';
    }).join('');
    return '<select class="select" data-select-compact="1" id="' + esc(id) + '" style="width:132px;flex-shrink:0"' + (extraAttrs || '') + '>' + opts + '</select>';
  }

  /**
   * How an inherit profile resolves right now, mirroring the host: global manual disables
   * automatic compaction, a positive global threshold is used as-is, otherwise the old derivation.
   */
  function inheritedCompactionNote() {
    var d = globalCompactionDefaults();
    if (d.mode === 'manual') return t('（继承全局：手动，不自动压缩）', ' (inherits global: manual, no automatic compaction)');
    var gt = Number(d.thresholdTokens);
    if (Number.isFinite(gt) && gt > 0) return t('（继承全局：自动，阈值 ', ' (inherits global: auto, threshold ') + fmtShortCtx(gt) + t('）', ')');
    return t('（继承全局：自动，阈值按模型自身配置，未配置时按窗口的 75% 自动算）', ' (inherits global: auto, threshold from the model itself, or 75% of its window)');
  }

  /** Live description of what the global defaults panel will do for inherit profiles. */
  function compactionDefaultsHintHtml(mode, thresholdRaw) {
    var thr = parseTokenShorthand(String(thresholdRaw || '').trim());
    if (mode === 'manual') {
      return esc(t('全局手动：所有「继承全局」的模型都不会自动压缩（仍可手动触发）。', 'Global manual: every "inherit" model skips automatic compaction (manual trigger still works).'));
    }
    if (thr) {
      return esc(t('所有「继承全局」的模型在 ', 'Every "inherit" model compacts automatically at ') + fmtShortCtx(thr) + t(' 时自动压缩。', '.'));
    }
    return esc(t('未设全局阈值：「继承全局」的模型按各自模型窗口自动算阈值。', 'No global threshold: "inherit" models derive their own threshold from the model window.'));
  }

  function contextModeHintHtml(profile) {
    var mode = contextModeOf(profile);
    var isManual = mode === 'manual';
    var note = mode === 'inherit'
      ? inheritedCompactionNote()
      : (isManual
        ? t('（手动：不自动压缩，仅手动触发；下方阈值不生效）', ' (manual: no automatic compaction, manual trigger only; the threshold below is inactive)')
        : t('（自动：用本模型自己配置的阈值，未配置时按窗口的 75% 自动算）', ' (auto: compacts at the threshold configured for this model, or 75% of its window when unset)'));
    return '<div style="font-size:11px;color:var(--text-muted)">' +
      esc(t('当前模式：', 'Mode: ')) +
      '<strong style="color:' + (isManual ? 'var(--warning)' : 'var(--text-secondary)') + '">' + esc(contextModeLabel(mode)) + '</strong>' +
      esc(note) +
      '</div>';
  }

  /**
   * Keep a tri-state mode select, its threshold input and hint in sync: while the profile
   * inherits, the threshold input is greyed out because the global default decides; manual
   * greys it out too because that mode never compacts automatically.
   */
  function bindContextModeInputs(modeSel, sumInput, hintEl) {
    if (!modeSel) return;
    var refresh = function () {
      var mode = modeSel.value;
      // The threshold only drives automatic compaction, so it is inert for inherit and manual.
      var thresholdInert = mode === 'inherit' || mode === 'manual';
      if (sumInput) {
        sumInput.disabled = thresholdInert;
        sumInput.style.opacity = thresholdInert ? '0.55' : '';
      }
      if (hintEl) hintEl.innerHTML = contextModeHintHtml({ contextMode: mode });
    };
    modeSel.onchange = refresh;
    refresh();
  }

  function fmtPriceTooltip(pricing) {
    if (!pricing || typeof pricing !== 'object') return '';
    var sym = pricing.currency === 'CNY' ? '¥' : '$';
    var parts = [
      t('输入 ', 'In ') + sym + fmtPriceNum(pricing.input) + '/M',
      t('输出 ', 'Out ') + sym + fmtPriceNum(pricing.output) + '/M'
    ];
    if (pricing.cacheRead != null) parts.push(t('缓存读 ', 'CacheR ') + sym + fmtPriceNum(pricing.cacheRead) + '/M');
    if (pricing.cacheWrite != null) parts.push(t('缓存写 ', 'CacheW ') + sym + fmtPriceNum(pricing.cacheWrite) + '/M');
    var src = priceSourceLabel(pricing.source);
    if (src) parts.push('[' + src + ']');
    return parts.join(' · ');
  }

  function getUiModelPricing(m, pr) {
    if (pr && pr.pricing && typeof pr.pricing.input === 'number') return pr.pricing;
    if (m && m.costPerMillion && typeof m.costPerMillion.input === 'number') return m.costPerMillion;
    if (m && m.pricing && (m.pricing.prompt != null || m.pricing.completion != null)) {
      var pin = Number(m.pricing.prompt);
      var pout = Number(m.pricing.completion);
      if (Number.isFinite(pin) && pin >= 0 && Number.isFinite(pout) && pout >= 0) {
        return {
          input: Math.round(pin * 1e6 * 1e4) / 1e4,
          output: Math.round(pout * 1e6 * 1e4) / 1e4,
          currency: 'USD',
          source: 'openrouter'
        };
      }
    }
    return null;
  }

  function fmtResetDate(ts) {
    if (!ts) return '';
    var d = new Date(Number(ts));
    var weekdays = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
    var hh = String(d.getHours()).padStart(2, '0');
    var mm = String(d.getMinutes()).padStart(2, '0');
    var diffMs = Number(ts) - Date.now();
    var rel = '';
    if (diffMs > 0) {
      var hrs = diffMs / 3600000;
      if (hrs >= 24) rel = Math.round(hrs / 24) + t(' 天后', 'd left');
      else if (hrs >= 1) rel = Math.round(hrs) + t(' 小时后', 'h left');
      else rel = Math.max(1, Math.round(diffMs / 60000)) + t(' 分钟后', 'm left');
    } else {
      rel = t('即将重置', 'resetting');
    }
    return t('重置于 ' + weekdays[d.getDay()] + ' ' + hh + ':' + mm, 'Resets ' + hh + ':' + mm) + ' · ' + rel;
  }

  function fmtAxisDate(ts) {
    if (!ts) return '';
    var d = new Date(Number(ts));
    var hh = String(d.getHours()).padStart(2, '0');
    var mm = String(d.getMinutes()).padStart(2, '0');
    return t(
      (d.getMonth() + 1) + '月' + d.getDate() + '日 ' + hh + ':' + mm,
      (d.getMonth() + 1) + '/' + d.getDate() + ' ' + hh + ':' + mm,
    );
  }

  function resolveProviderWebsite(p) {
    if (p.websiteUrl) return p.websiteUrl;
    var bu = String(p.baseUrl || '').toLowerCase();
    if (bu.indexOf('chatgpt.com') !== -1 || p.oauthProviderId === 'openai-codex') return 'https://chatgpt.com';
    if (bu.indexOf('anthropic.com') !== -1 || p.oauthProviderId === 'anthropic-claude') return 'https://claude.ai';
    if (bu.indexOf('googleapis.com') !== -1 || p.oauthProviderId === 'google-gemini') return 'https://aistudio.google.com';
    if (bu.indexOf('githubcopilot.com') !== -1 || p.oauthProviderId === 'github-copilot') return 'https://github.com/features/copilot';
    if (bu.indexOf('api2.cursor.sh') !== -1 || p.oauthProviderId === 'cursor') return 'https://cursor.com';
    if (bu.indexOf('qwen') !== -1 || p.oauthProviderId === 'qwen-portal') return 'https://chat.qwen.ai';
    if (bu.indexOf('api.openai.com') !== -1) return 'https://platform.openai.com';
    if (bu.indexOf('deepseek.com') !== -1) return 'https://platform.deepseek.com';
    if (bu.indexOf('siliconflow') !== -1) return 'https://cloud.siliconflow.cn';
    if (bu.indexOf('openrouter.ai') !== -1) return 'https://openrouter.ai';
    return '';
  }

  function renderQuotaChartSvg(card, primaryWin) {
    var W = 360;
    var H = 58;
    var padTop = 6;
    var padBot = 6;
    var plotH = H - padTop - padBot;
    var startMs = (primaryWin && primaryWin.startsAtMs) || (Date.now() - 7 * 86400000);
    var endMs = (primaryWin && primaryWin.resetsAtMs) || (Date.now() + 3600000);
    if (endMs <= startMs) endMs = startMs + 3600000;
    var spanMs = endMs - startMs;

    var xOf = function (ms) {
      return Math.max(0, Math.min(W, ((ms - startMs) / spanMs) * W));
    };
    var yOf = function (remPct) {
      var clamped = Math.max(0, Math.min(100, Number(remPct || 0)));
      return padTop + (1 - clamped / 100) * plotH;
    };

    var pts = (card.history || []).slice();
    var nowMs = Date.now();
    var curRem = primaryWin ? Number(primaryWin.remainingPercent != null ? primaryWin.remainingPercent : (100 - (primaryWin.usedPercent || 0))) : 100;
    if (pts.length === 0) {
      pts = [
        { atMs: Math.max(startMs, nowMs - Math.min(spanMs * 0.25, 3600000)), remainingPercent: 100 },
        { atMs: Math.min(endMs, nowMs), remainingPercent: curRem }
      ];
    } else {
      if (pts.length === 1 && pts[0].atMs > startMs) {
        pts.unshift({ atMs: startMs, remainingPercent: 100 });
      }
      if (pts[pts.length - 1].atMs < nowMs - 1000) {
        pts.push({ atMs: Math.min(endMs, nowMs), remainingPercent: curRem });
      }
    }

    var pathD = pts.map(function (pt, idx) {
      return (idx === 0 ? 'M' : 'L') + xOf(pt.atMs).toFixed(1) + ',' + yOf(pt.remainingPercent).toFixed(1);
    }).join(' ');
    var lastPt = pts[pts.length - 1];
    var nowX = xOf(Math.min(endMs, nowMs)).toFixed(1);
    var lastY = yOf(lastPt.remainingPercent).toFixed(1);

    return (
      '<svg viewBox="0 0 ' + W + ' ' + H + '" class="mq-chart-svg" preserveAspectRatio="none">' +
      '<line x1="0" y1="' + padTop + '" x2="' + W + '" y2="' + padTop + '" stroke="var(--border)" stroke-width="1" />' +
      '<line x1="0" y1="' + (padTop + plotH / 2) + '" x2="' + W + '" y2="' + (padTop + plotH / 2) + '" stroke="var(--border-subtle)" stroke-width="1" />' +
      '<line x1="0" y1="' + (padTop + plotH) + '" x2="' + W + '" y2="' + (padTop + plotH) + '" stroke="var(--border)" stroke-width="1" />' +
      '<line x1="0" y1="' + padTop + '" x2="' + W + '" y2="' + (padTop + plotH) + '" stroke="#93B4FA" stroke-width="1.2" stroke-dasharray="4 3" />' +
      '<line x1="' + nowX + '" y1="' + padTop + '" x2="' + nowX + '" y2="' + (padTop + plotH) + '" stroke="var(--text-muted)" stroke-opacity="0.45" stroke-width="1" stroke-dasharray="2 2" />' +
      '<path d="' + pathD + '" fill="none" stroke="#2563EB" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" />' +
      '<circle cx="' + nowX + '" cy="' + lastY + '" r="2.6" fill="#2563EB" />' +
      '</svg>'
    );
  }

  function findPluginCustomSvg(providerId, oauthProviderId) {
    var list = state.installedProviderPlugins || [];
    for (var i = 0; i < list.length; i++) {
      var m = list[i] && list[i].manifest;
      if (!m || !m.iconSvg) continue;
      if (m.id === oauthProviderId || ('prov-' + m.id) === providerId || m.id === providerId) {
        return m.iconSvg;
      }
    }
    return '';
  }

  function findCommonOrPluginPreset(presetId) {
    var list = state.providerCatalog || [];
    for (var i = 0; i < list.length; i++) {
      if (list[i].id === presetId) return list[i];
    }
    var legacy = state.modelPresets || [];
    for (var j = 0; j < legacy.length; j++) {
      if (legacy[j].id === presetId) return legacy[j];
    }
    var inst = state.installedProviderPlugins || [];
    for (var k = 0; k < inst.length; k++) {
      var m = inst[k] && inst[k].manifest;
      if (m && m.id === presetId) {
        return {
          id: m.id,
          name: m.name,
          nameZh: m.nameZh || m.name,
          category: m.category || 'custom',
          iconKey: m.iconKey || m.id,
          iconSvg: m.iconSvg || '',
          apiFormat: m.apiFormat || 'openai',
          baseUrl: m.baseUrl,
          requiresKey: m.authType !== 'none',
          models: m.defaultModels || [],
          description: m.description || '',
          descriptionZh: m.descriptionZh || m.description || '',
          websiteUrl: m.websiteUrl || '',
          docsUrl: m.apiKeyUrl || m.websiteUrl || ''
        };
      }
    }
    return null;
  }

  function renderMagpieQuotaCardHtml(card) {
    var collapsedMap = state.oauthCardCollapsed || {};
    var isCollapsed = Boolean(collapsedMap[card.accountId]);
    var range = (state.oauthCardRange && state.oauthCardRange[card.accountId]) || 'cycle';
    var brandKey = resolveModelBrandKey(card.providerName, '', card.oauthProviderId);
    var customSvg = findPluginCustomSvg('', card.oauthProviderId);
    var windows = card.windows || [];
    var primaryWin = windows.slice().sort(function (a, b) { return (b.spanSec || 0) - (a.spanSec || 0); })[0] || null;
    var planBadge = card.planType || (card.status === 'expired' ? t('已过期', 'Expired') : t('已连接', 'Connected'));
    var acctMatch = (state.oauthAccounts || []).find(function (a) { return a.id === card.accountId; });
    var expiryBadgeHtml = '';
    if (acctMatch && typeof acctMatch.expiresAtMs === 'number') {
      var remMs = acctMatch.expiresAtMs - Date.now();
      if (remMs <= 0 || card.status === 'expired') {
        expiryBadgeHtml = '<span class="badge badge-danger">' + esc(t('已过期', 'Expired')) + '</span>';
      } else if (remMs <= 30 * 60 * 1000) {
        expiryBadgeHtml = '<span class="badge badge-warning">' + esc(t('即将过期', 'Expiring soon')) + ' (' + Math.max(1, Math.ceil(remMs / 60000)) + 'm)</span>';
      }
    }
    var pol = card.policy || {};
    var isCodex = card.oauthProviderId === 'openai-codex';
    var polExpanded = Boolean(state.oauthPolicyExpanded && state.oauthPolicyExpanded[card.accountId]);

    var windowsHtml = windows.map(function (w) {
      var used = Math.max(0, Math.min(100, Number(w.usedPercent || 0)));
      var usedRound = Math.round(used);
      var fillCls = 'mq-bar-fill' + (used >= 95 ? ' crit' : (used >= 80 ? ' warn' : ''));
      var tickHtml = (typeof w.elapsedPercent === 'number' && !w.unlimited)
        ? '<span class="mq-pace-tick" style="left:' + Math.max(1, Math.min(99, w.elapsedPercent)) + '%"></span>'
        : '';
      var paceTxt = '';
      if (typeof w.paceDelta === 'number' && !w.unlimited) {
        var pSign = w.paceDelta > 0 ? '+' : '';
        var pCls = w.paceDelta <= 0 ? 'mq-pace-ok' : 'mq-pace-fast';
        paceTxt = ' · <span class="' + pCls + '">' + esc(t('配速 ', 'pace ') + pSign + w.paceDelta + '%') + '</span>';
      }
      var forecastSub = '';
      if (w.forecast === 'insufficient') forecastSub = t('整窗: 数据不足', 'Window: collecting');
      else if (w.forecast === 'on_track') forecastSub = t('整窗: 节奏平稳', 'Window: on track');
      else if (w.forecast === 'will_exhaust') forecastSub = t('整窗: 消耗偏快', 'Window: running hot');
      return (
        '<div class="mq-win-block">' +
        '<div class="mq-win-head">' +
        '<span>' + esc(t(w.labelZh || w.name, w.name)) + '</span>' +
        '<span class="mq-win-used">' + esc(w.unlimited ? t('无限制', 'Unlimited') : (w.display ? w.display : (t('已用 ', 'Used ') + usedRound + '%'))) + '</span>' +
        '</div>' +
        '<div class="mq-bar-track"><div class="' + fillCls + '" style="width:' + (w.unlimited ? 0 : used) + '%"></div>' + tickHtml + '</div>' +
        '<div class="mq-win-sub">' + (w.resetsAtMs ? esc(fmtResetDate(w.resetsAtMs)) : '') + paceTxt + '</div>' +
        (forecastSub ? '<div class="mq-win-sub" style="color:var(--text-muted)">' + esc(forecastSub) + '</div>' : '') +
        '</div>'
      );
    }).join('');

    var forecastHeadline = primaryWin
      ? (primaryWin.forecast === 'on_track'
          ? t('按此速度，能撑到重置', 'On track through reset')
          : primaryWin.forecast === 'will_exhaust'
            ? t('按此速度，重置前可能用尽', 'May exhaust before reset')
            : t('等待更多采样', 'Collecting readings'))
      : t('已授权连接', 'Authorized');

    var chartHtml = primaryWin ? (
      '<div class="mq-chart-box">' +
      '<div class="mq-chart-head">' +
      '<span>' + esc(t('剩余额度走势', 'Remaining quota')) + '</span>' +
      '<span class="mq-chart-forecast">' + esc(forecastHeadline) + '</span>' +
      '<select class="select mq-chart-range" data-select-pill="1" data-quota-range="' + esc(card.accountId) + '">' +
      '<option value="cycle"' + (range === 'cycle' ? ' selected' : '') + '>' + esc(t('本周期', 'Cycle')) + '</option>' +
      '<option value="7d"' + (range === '7d' ? ' selected' : '') + '>' + esc(t('近 7 天', '7d')) + '</option>' +
      '<option value="30d"' + (range === '30d' ? ' selected' : '') + '>' + esc(t('近 30 天', '30d')) + '</option>' +
      '</select>' +
      '</div>' +
      renderQuotaChartSvg(card, primaryWin) +
      '<div class="mq-chart-axis"><span>' + esc(fmtAxisDate(primaryWin.startsAtMs)) + '</span><span>' + esc(fmtAxisDate(primaryWin.resetsAtMs)) + '</span></div>' +
      '<div class="mq-chart-legend">' +
      '<div><span class="mq-legend-dot"></span>' + esc(t(primaryWin.labelZh || primaryWin.name, primaryWin.name) + ' ' + Math.round(primaryWin.remainingPercent != null ? primaryWin.remainingPercent : 100) + '%') + (card.creditsLabel ? (' · ' + esc(card.creditsLabel)) : '') + '</div>' +
      '<div style="font-size:10.5px;color:var(--text-muted)">' + esc(card.fetchedAtMs ? (fmtRelativeShort(card.fetchedAtMs) + t('更新', ' updated')) : '') + (card.error ? (' · <span style="color:var(--warning)">' + esc(card.error) + '</span>') : '') + '</div>' +
      '</div>' +
      '</div>'
    ) : (
      '<div class="mq-win-sub" style="padding:6px 0;color:var(--text-muted)">' +
      esc(card.error ? (t('额度获取失败: ', 'Quota fetch failed: ') + card.error) : t('该平台暂不返回订阅剩余额度曲线，OAuth 令牌状态正常。', 'Provider does not expose rolling quota windows. OAuth token is active.')) +
      '</div>'
    );

    var policyHtml = isCodex ? (
      '<div class="mq-policy-section">' +
      '<div class="mq-policy-row"><span>' + esc(t('使用积分：额度用尽时继续用积分', 'Use credits when quota is exhausted')) + '</span>' + switchHtml('', pol.useCredits !== false, 'data-oauth-policy="' + esc(card.accountId) + '" data-policy-key="useCredits"') + '</div>' +
      '<button type="button" class="mq-policy-toggle-btn" data-toggle-quota-policy="' + esc(card.accountId) + '"><span>' + esc(polExpanded ? t('收起策略', 'Hide policies') : t('更多策略 (4)', 'More policies (4)')) + '</span>' + (polExpanded ? CHEV_UP_SVG : CHEV_DOWN_SVG) + '</button>' +
      (polExpanded ? (
        '<div class="mq-policy-extra">' +
        '<div class="mq-policy-row"><span>' + esc(t('周额度用完时自动使用重置卡', 'Auto reset when weekly limit ends')) + '</span>' + switchHtml('', Boolean(pol.autoResetOnExhaust), 'data-oauth-policy="' + esc(card.accountId) + '" data-policy-key="autoResetOnExhaust"') + '</div>' +
        '<div class="mq-policy-row"><span>' + esc(t('重置卡到期前自动使用', 'Auto reset before card expiry')) + '</span>' + switchHtml('', Boolean(pol.autoResetBeforeExpiry), 'data-oauth-policy="' + esc(card.accountId) + '" data-policy-key="autoResetBeforeExpiry"') + '</div>' +
        '<div class="mq-policy-row"><span>' + esc(t('先用完积分再换账号', 'Spend credits before switching')) + '</span>' + switchHtml('', Boolean(pol.creditsBeforeSwitch), 'data-oauth-policy="' + esc(card.accountId) + '" data-policy-key="creditsBeforeSwitch"') + '</div>' +
        '<div class="mq-policy-row"><span>' + esc(t('仅在其他账号和备用都不可用时', 'Use only as last fallback')) + '</span>' + switchHtml('', Boolean(pol.lastResortOnly), 'data-oauth-policy="' + esc(card.accountId) + '" data-policy-key="lastResortOnly"') + '</div>' +
        '</div>'
      ) : '') +
      '</div>'
    ) : (
      '<div class="mq-policy-section">' +
      '<div class="mq-policy-row"><span>' + esc(t('额度耗尽时自动切换备用账号', 'Auto-failover when quota runs out')) + '</span>' + switchHtml('', pol.autoFailover !== false, 'data-oauth-policy="' + esc(card.accountId) + '" data-policy-key="autoFailover"') + '</div>' +
      '<button type="button" class="mq-policy-toggle-btn" data-toggle-quota-policy="' + esc(card.accountId) + '"><span>' + esc(polExpanded ? t('收起策略', 'Hide policies') : t('更多策略 (1)', 'More policies (1)')) + '</span>' + (polExpanded ? CHEV_UP_SVG : CHEV_DOWN_SVG) + '</button>' +
      (polExpanded ? (
        '<div class="mq-policy-extra">' +
        '<div class="mq-policy-row"><span>' + esc(t('令牌过期前自动后台刷新', 'Auto-refresh token before expiry')) + '</span>' + switchHtml('', pol.autoRefresh !== false, 'data-oauth-policy="' + esc(card.accountId) + '" data-policy-key="autoRefresh"') + '</div>' +
        '</div>'
      ) : '') +
      '</div>'
    );

    return (
      '<div class="magpie-quota-card" data-quota-card="' + esc(card.accountId) + '">' +
      '<div class="mq-card-head">' +
      renderProviderIcon(brandKey, 18, customSvg) +
      '<span class="mq-card-title">' + esc(card.providerName) + '</span>' +
      '<span class="spacer"></span>' +
      '<button type="button" class="mq-icon-btn" data-oauth-quota-refresh="' + esc(card.accountId) + '" title="' + esc(t('刷新额度', 'Refresh quota')) + '">' + REFRESH_SVG + '</button>' +
      '<button type="button" class="mq-icon-btn" data-oauth-collapse="' + esc(card.accountId) + '" title="' + esc(isCollapsed ? t('展开', 'Expand') : t('收起', 'Collapse')) + '" aria-expanded="' + (isCollapsed ? 'false' : 'true') + '">' + (isCollapsed ? CHEV_DOWN_SVG : CHEV_UP_SVG) + '</button>' +
      '</div>' +
      '<div class="mq-acct-meta">' +
      '<span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + esc(card.accountLabel) + '</span>' +
      '<span class="mq-plan-label">' + esc(planBadge) + (expiryBadgeHtml ? (' ' + expiryBadgeHtml) : '') + '</span>' +
      '</div>' +
      (isCollapsed ? '' : (windowsHtml + chartHtml + policyHtml)) +
      '</div>'
    );
  }

`;
