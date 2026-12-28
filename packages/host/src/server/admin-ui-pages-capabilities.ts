import { getUiMediaProviderRegistry } from './media-provider-registry.js';

const SERIALIZED_MEDIA_PROVIDER_REGISTRY = JSON.stringify(getUiMediaProviderRegistry());

export const ADMIN_UI_PAGES_CAPABILITIES_JS = `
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
      '<select class="mq-chart-range" data-quota-range="' + esc(card.accountId) + '">' +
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

  /* ========================== 2. MODELS & ROUTING PAGE ========================== */
  async function loadModels() {
    var tasks = [
      api('/model'),
      api('/models/presets').catch(function () { return { presets: [] }; }),
      api('/model/oauth/catalog').catch(function () { return { catalog: [], accounts: [] }; }),
      api('/model/oauth/quotas').catch(function () { return { cards: [] }; }),
      api('/media-config').catch(function () { return { config: {} }; }),
      api('/model/providers/catalog').catch(function () { return { subscriptions: [], commonProviders: [], installedPlugins: [], pluginMarketplace: [] }; }),
      api('/tenant-settings').catch(function () { return {}; })
    ];
    if (!state.bots || state.bots.length === 0) {
      tasks.push(api('/agents').catch(function () { return { agents: [] }; }));
    }
    var results = await Promise.all(tasks);
    state.modelResp = results[0];
    state.syncedCatalogs = (results[0] && results[0].syncedCatalogs) || {};
    state.modelPresets = results[1].presets || [];
    state.oauthCatalog = results[2].catalog || [];
    state.oauthAccounts = results[2].accounts || [];
    state.oauthQuotas = (results[3] && results[3].cards) || [];
    if (results[4] && results[4].config) {
      state.mediaConfig = results[4].config;
    }
    if (results[5]) {
      state.providerCatalog = results[5].commonProviders || [];
      state.subscriptionCatalog = results[5].subscriptions || [];
      state.installedProviderPlugins = results[5].installedPlugins || [];
      state.providerPluginMarketplace = results[5].pluginMarketplace || [];
      state.magpieInstalledPlugins = results[5].magpieInstalledPlugins || [];
      state.magpieMarketplace = results[5].magpieMarketplace || [];
    }
    state.tenantSettings = results[6] || state.tenantSettings || {};
    if (results[7] && Array.isArray(results[7].agents)) {
      state.bots = results[7].agents;
    }
    if (state.routingLogOpen) {
      var logRes = await api('/model/routing-log').catch(function () { return { entries: [] }; });
      state.routingLog = logRes.entries || [];
    }
  }

  function resolveUiVendorGroup(model) {
    if (model && model.vendor) return model.vendor;
    var id = String((model && model.id) || '').replace(/^~/, '').toLowerCase();
    var slash = id.indexOf('/');
    if (slash <= 0) return t('其他', 'Other');
    var pfx = id.slice(0, slash);
    var map = {
      google: 'Google',
      'z-ai': '智谱',
      zhipu: '智谱',
      thudm: '智谱',
      anthropic: 'Anthropic',
      openai: 'OpenAI',
      deepseek: 'DeepSeek',
      'meta-llama': 'Meta',
      meta: 'Meta',
      qwen: 'Qwen',
      'x-ai': 'xAI',
      mistralai: 'Mistral',
      moonshotai: 'Moonshot',
      minimax: 'MiniMax',
      bytedance: '字节跳动',
      'bytedance-seed': '字节跳动',
      'black-forest-labs': 'FLUX',
      elevenlabs: 'ElevenLabs',
      resembleai: 'Resemble AI',
      tencent: '腾讯',
      sourceful: 'Sourceful',
      recraft: 'Recraft',
      inworld: 'Inworld'
    };
    return map[pfx] || t('其他', 'Other');
  }

  function isUiOpenRouterProvider(p) {
    var hay = (((p && p.id) || '') + ' ' + ((p && p.name) || '') + ' ' + ((p && p.baseUrl) || '')).toLowerCase();
    return hay.indexOf('openrouter.ai') !== -1 || hay.indexOf('openrouter') !== -1;
  }

  function isUiModelFree(m) {
    if (!m) return false;
    var low = String(m.id || '').toLowerCase();
    return Boolean(m.isFree || low.indexOf(':free') !== -1 || low.indexOf('-free') !== -1 || low === 'openrouter/free');
  }

  function getProviderMediaEnabledIds(p, mod, allModItems, curSec) {
    if (p && p.enabledMediaModels && Array.isArray(p.enabledMediaModels[mod])) {
      return p.enabledMediaModels[mod].slice();
    }
    if (isUiOpenRouterProvider(p)) {
      return (allModItems || []).map(function (m) { return m.id; });
    }
    if (curSec && curSec.enabled !== false && curSec.providerId === (p && p.id) && curSec.model) {
      var match = (allModItems || []).some(function (m) { return m.id === curSec.model; });
      if (match) return [curSec.model];
    }
    return [];
  }

  function isUiDecisionModelId(id) {
    var bare = String(id || '').trim().toLowerCase().replace(/^[^/]+\\//, '');
    return bare.indexOf('gemini-decision') === 0 ||
      bare.indexOf('-decision-') !== -1 ||
      /-decision$/.test(bare) ||
      bare.indexOf('omni-moderation') === 0 ||
      bare.indexOf('text-moderation') === 0 ||
      bare.indexOf('-moderation') !== -1 ||
      bare === 'jev-latest' ||
      bare.indexOf('jev-') === 0 ||
      bare.indexOf('llama-guard') !== -1 ||
      bare.indexOf('shieldgemma') !== -1 ||
      bare.indexOf('rerank') !== -1;
  }

  function cleanApiKeyInput(val) {
    return String(val || '').trim().replace(/^bearer\\s+/i, '').trim();
  }

  function isLikelyUrlAsApiKey(val) {
    return /^https?:\\/\\//i.test(cleanApiKeyInput(val));
  }

  function getProviderCatalogByModality(pid, cfg) {
    var providers = (cfg && cfg.providers) || [];
    var profiles = (cfg && cfg.profiles) || [];
    var syncedMap = state.syncedCatalogs || (state.modelResp && state.modelResp.syncedCatalogs) || {};
    var prov = providers.find(function (x) { return x.id === pid; }) || null;
    var provProfiles = profiles.filter(function (pr) { return pr.providerId === pid; });
    var catEntry = syncedMap[pid] || { models: [], syncedAtMs: 0, source: 'fallback' };
    var allCatModels = Array.isArray(catEntry.models) ? catEntry.models : [];

    var profKey = provProfiles.map(function (pr) { return pr.id + ':' + pr.model + ':' + (pr.contextWindowTokens || 0); }).join('|');
    var catLen = Array.isArray(state.providerCatalog) ? state.providerCatalog.length : 0;
    var provBaseKey = prov ? String(prov.baseUrl || '') : '';
    state._provCatCache = state._provCatCache || {};
    var cached = state._provCatCache[pid];
    if (
      cached &&
      cached.modelsRef === catEntry.models &&
      cached.modelsLen === allCatModels.length &&
      cached.profKey === profKey &&
      cached.catLen === catLen &&
      cached.provBaseKey === provBaseKey
    ) {
      return cached.result;
    }

    var nonChatCatIds = {};
    allCatModels.forEach(function (m) {
      if (m && m.modality && m.modality !== 'chat') nonChatCatIds[m.id] = true;
    });
    var chatModels = allCatModels.filter(function (m) { return (!m.modality || m.modality === 'chat') && !isUiDecisionModelId(m.id); });
    var seenChat = {};
    chatModels.forEach(function (m) { seenChat[m.id] = true; });
    var decisionModels = allCatModels.filter(function (m) { return m.modality === 'decision'; });
    var seenDecision = {};
    decisionModels.forEach(function (m) { seenDecision[m.id] = true; });

    if (prov && Array.isArray(state.providerCatalog)) {
      var provBaseLow = String(prov.baseUrl || '').replace(/\\/+$/, '').toLowerCase();
      var provHost = '';
      try { provHost = new URL(prov.baseUrl || '').hostname.toLowerCase(); } catch (e) {}
      var matchedPreset = state.providerCatalog.find(function (item) {
        if (!item) return false;
        if (prov.id === ('prov-' + item.id) || prov.id === item.id) return true;
        if (item.baseUrl && provBaseLow && item.baseUrl.replace(/\\/+$/, '').toLowerCase() === provBaseLow) return true;
        if (provHost && item.baseUrl) {
          try {
            var ih = new URL(item.baseUrl).hostname.toLowerCase();
            if (ih && ih !== 'your-relay.example.com' && ih !== 'your_resource.openai.azure.com' && ih === provHost) return true;
          } catch (e2) {}
        }
        return false;
      });
      if (matchedPreset && Array.isArray(matchedPreset.mediaModels)) {
        matchedPreset.mediaModels.forEach(function (mm) {
          if (mm && mm.modality === 'decision' && mm.id && !seenDecision[mm.id]) {
            seenDecision[mm.id] = true;
            decisionModels.push({
              id: mm.id,
              displayName: mm.displayName || mm.id,
              modality: 'decision',
              source: 'builtin'
            });
          }
        });
      }
    }

    provProfiles.forEach(function (pr) {
      if (isUiDecisionModelId(pr.model)) {
        if (!seenDecision[pr.model]) {
          seenDecision[pr.model] = true;
          decisionModels.push({
            id: pr.model,
            displayName: pr.model,
            modality: 'decision',
            family: pr.model.replace(/-\\d{8}$/, ''),
            source: 'manual'
          });
        }
        return;
      }
      if (!seenChat[pr.model] && !nonChatCatIds[pr.model]) {
        seenChat[pr.model] = true;
        chatModels.push({
          id: pr.model,
          displayName: pr.model,
          modality: 'chat',
          contextWindowTokens: pr.contextWindowTokens || 128000,
          efforts: pr.efforts || [],
          family: pr.model.replace(/-\\d{8}$/, ''),
          isFree: isUiModelFree({ id: pr.model }),
          source: 'manual'
        });
      }
    });

    var result = {
      prov: prov,
      provProfiles: provProfiles,
      catEntry: catEntry,
      chat: chatModels,
      decision: decisionModels,
      image: allCatModels.filter(function (m) { return m.modality === 'image'; }),
      video: allCatModels.filter(function (m) { return m.modality === 'video'; }),
      tts: allCatModels.filter(function (m) { return m.modality === 'tts'; }),
      stt: allCatModels.filter(function (m) { return m.modality === 'stt'; }),
      realtime: allCatModels.filter(function (m) { return m.modality === 'realtime'; })
    };
    state._provCatCache[pid] = {
      modelsRef: catEntry.models,
      modelsLen: allCatModels.length,
      profKey: profKey,
      catLen: catLen,
      provBaseKey: provBaseKey,
      result: result
    };
    return result;
  }

  function modalitySearchAliases(mod) {
    if (mod === 'decision') return 'decision guardrail moderation classifier rerank 决策 审核 路由 重排';
    if (mod === 'image') return 'image img 图像 图片 生图';
    if (mod === 'video') return 'video vid 视频 生成视频';
    if (mod === 'tts') return 'tts speech audio voice 语音 合成 朗读';
    if (mod === 'stt') return 'stt asr transcription audio voice 语音 识别 转写';
    if (mod === 'realtime') return 'realtime live audio voice 实时 语音';
    return 'chat text llm 对话 文字 语言';
  }

  function filterProviderModelsList(items, opts) {
    var list = (items || []).slice();
    var filter = (opts && opts.filter) || 'provider';
    var searchQ = String((opts && opts.searchQ) || '').trim().toLowerCase();
    var isSelectedFn = (opts && opts.isSelectedFn) || function () { return false; };
    var modHint = (opts && opts.modality) || 'chat';
    var modAlias = modalitySearchAliases(modHint);

    if (filter === 'selected') {
      list = list.filter(function (m) { return Boolean(isSelectedFn(m)); });
    } else if (filter === 'latest') {
      var famSeen = {};
      list = list.filter(function (m) {
        var fam = m.family || m.id;
        if (famSeen[fam]) return false;
        famSeen[fam] = true;
        return true;
      });
    } else if (filter === 'free') {
      list = list.filter(isUiModelFree);
    }
    if (searchQ) {
      list = list.filter(function (m) {
        var hay = (
          String(m.displayName || '') + ' ' +
          String(m.id || '') + ' ' +
          String(m.vendor || '') + ' ' +
          modAlias
        ).toLowerCase();
        return hay.indexOf(searchQ) !== -1;
      });
    }
    return list;
  }

  function parsePerModelTokenSpec(raw) {
    var out = { defaultVal: 0, perModel: {} };
    var parts = String(raw || '').split(/[,;\\n]+/);
    for (var i = 0; i < parts.length; i++) {
      var p = parts[i].trim();
      if (!p) continue;
      var eq = p.indexOf('=');
      if (eq > 0) {
        var mk = p.slice(0, eq).trim();
        var mv = parseTokenShorthand(p.slice(eq + 1));
        if (mk && mv > 0) out.perModel[mk] = mv;
      } else {
        var dv = parseTokenShorthand(p);
        if (dv > 0) out.defaultVal = dv;
      }
    }
    return out;
  }

  function formatPerModelTokenSpec(defVal, perMap) {
    var parts = [];
    if (defVal > 0) {
      parts.push(defVal >= 1000000 && defVal % 1000000 === 0 ? ((defVal / 1000000) + 'm') : (defVal >= 1024 && defVal % 1024 === 0 ? (Math.round(defVal / 1024) + 'k') : String(defVal)));
    }
    if (perMap && typeof perMap === 'object') {
      Object.keys(perMap).forEach(function (k) {
        var v = Number(perMap[k]);
        if (v > 0) {
          parts.push(k + '=' + (v >= 1000000 && v % 1000000 === 0 ? ((v / 1000000) + 'm') : (v >= 1024 && v % 1024 === 0 ? (Math.round(v / 1024) + 'k') : String(v))));
        }
      });
    }
    return parts.join(', ');
  }

  function parsePerModelIntSpec(raw) {
    var out = { defaultVal: 0, perModel: {} };
    var parts = String(raw || '').split(/[,;\\n]+/);
    for (var i = 0; i < parts.length; i++) {
      var p = parts[i].trim();
      if (!p) continue;
      var eq = p.indexOf('=');
      if (eq > 0) {
        var mk = p.slice(0, eq).trim();
        var mv = Math.round(Number(p.slice(eq + 1).trim()));
        if (mk && mv > 0) out.perModel[mk] = mv;
      } else {
        var dv = Math.round(Number(p));
        if (dv > 0) out.defaultVal = dv;
      }
    }
    return out;
  }

  function formatPerModelIntSpec(defVal, perMap) {
    var parts = [];
    if (defVal > 0) parts.push(String(defVal));
    if (perMap && typeof perMap === 'object') {
      Object.keys(perMap).forEach(function (k) {
        var v = Math.round(Number(perMap[k]));
        if (v > 0) parts.push(k + '=' + v);
      });
    }
    return parts.join(', ');
  }

  function renderProviderProfileRowHtml(pr, profiles, defRoute) {
    var isDefault = defRoute && defRoute.profileId === pr.id;
    var testRes = state.profileTestResults[pr.id];
    var testBadge = '';
    if (testRes) {
      testBadge = testRes.ok
        ? '<span class="badge badge-success">' + esc(String(testRes.latencyMs || 0)) + 'ms</span>'
        : '<span class="badge badge-danger">' + esc(t('失败', 'Failed')) + '</span>';
    }
    var ctxK = fmtShortCtx(pr.contextWindowTokens || 128000);
    return (
      '<div class="model-profile-row' + (isDefault ? ' is-default' : '') + '">' +
      '<div class="row" style="gap:10px;min-width:0;flex:1;cursor:pointer" data-default-profile="' + esc(pr.id) + '">' +
      '<span class="model-radio' + (isDefault ? ' checked' : '') + '"></span>' +
      '<div style="min-width:0;flex:1">' +
      '<div class="row" style="gap:6px"><strong>' + esc(pr.name) + '</strong><span class="badge mono">' + esc(pr.model) + '</span><span class="badge">' + ctxK + '</span>' + testBadge + '</div>' +
      (testRes && !testRes.ok ? '<div style="font-size:11.5px;color:var(--danger);margin-top:2px">' + esc(testRes.error || 'Error') + '</div>' : '') +
      '</div>' +
      '</div>' +
      '<div class="row" style="gap:6px">' +
      '<button type="button" class="btn btn-secondary btn-sm" data-test-profile="' + esc(pr.id) + '">' + esc(t('测试', 'Test')) + '</button>' +
      '<button type="button" class="btn btn-ghost btn-sm" data-edit-profile="' + esc(pr.id) + '">' + esc(t('编辑', 'Edit')) + '</button>' +
      (profiles.length > 1 ? '<button type="button" class="btn btn-danger btn-sm" data-del-profile="' + esc(pr.id) + '">' + esc(t('删除', 'Delete')) + '</button>' : '') +
      '</div>' +
      '</div>'
    );
  }

  function renderProviderAccountsInnerHtml(p, cfg) {
    var oauthAccounts = state.oauthAccounts || [];
    var oauthQuotas = state.oauthQuotas || [];
    var addKeyOpenMap = state.providerAddKeyOpen || {};
    var editKeyMap = state.providerEditKeyId || {};
    var creditsMap = state.providerCredits || {};
    var isOR = isUiOpenRouterProvider(p);
    var isDemo = p.baseUrl === 'demo://local';
    var isOAuth = p.authType === 'oauth';
    var linkedAccts = isOAuth ? oauthAccounts.filter(function (a) { return a.providerId === p.id; }) : [];

    if (isOAuth && p.oauthProviderId) {
      var acctRowsHtml = linkedAccts.map(function (acc) {
        var qCard = oauthQuotas.find(function (c) { return c.accountId === acc.id; }) || null;
        var primaryW = qCard && qCard.windows && qCard.windows.length > 0
          ? qCard.windows.slice().sort(function (a, b) { return (b.spanSec || 0) - (a.spanSec || 0); })[0]
          : null;
        var inlineBarHtml = '';
        if (primaryW && !primaryW.unlimited) {
          var uPct = Math.max(0, Math.min(100, Number(primaryW.usedPercent || 0)));
          var fCls = 'mq-bar-fill' + (uPct >= 95 ? ' crit' : (uPct >= 80 ? ' warn' : ''));
          var tick = typeof primaryW.elapsedPercent === 'number'
            ? '<span class="mq-pace-tick" style="left:' + Math.max(1, Math.min(99, primaryW.elapsedPercent)) + '%"></span>'
            : '';
          inlineBarHtml =
            '<div class="mq-inline-bar">' +
            '<span>' + esc(t(primaryW.labelZh || primaryW.name, primaryW.name)) + '</span>' +
            '<div class="mq-bar-track"><div class="' + fCls + '" style="width:' + uPct + '%"></div>' + tick + '</div>' +
            '<span><strong>' + esc(t('已用 ', 'Used ') + Math.round(uPct) + '%') + '</strong>' + (primaryW.resetsAtMs ? (' · ' + esc(fmtResetDate(primaryW.resetsAtMs).split(' · ')[1] || '')) : '') + '</span>' +
            '</div>';
        }
        var isAct = acc.isActive !== false && p.oauthAccountId === acc.id;
        return (
          '<div class="mq-acct-row">' +
          '<div class="row" style="gap:10px;align-items:flex-start;min-width:0;flex:1;flex-wrap:nowrap">' +
          '<button type="button" class="mq-acct-check' + (isAct ? ' active' : '') + '" data-oauth-activate="' + esc(acc.id) + '" title="' + esc(t('设为当前使用账号', 'Set active account')) + '">&#10003;</button>' +
          '<div style="min-width:0;flex:1">' +
          '<div class="row" style="gap:7px;flex-wrap:wrap">' +
          '<strong style="font-size:13px">' + esc(acc.accountLabel) + '</strong>' +
          (acc.planType ? '<span class="badge">' + esc(acc.planType) + '</span>' : '') +
          '<button type="button" class="mq-icon-btn" style="width:24px;height:24px" data-oauth-refresh="' + esc(acc.id) + '" title="' + esc(t('刷新令牌', 'Refresh token')) + '">' + REFRESH_SVG + '</button>' +
          '</div>' +
          inlineBarHtml +
          '</div>' +
          '</div>' +
          '<div class="row" style="gap:6px;flex-shrink:0">' +
          (isAct
            ? '<span class="badge badge-success">' + esc(t('使用中', 'Active')) + '</span>'
            : '<button type="button" class="btn btn-secondary btn-xs" data-oauth-activate="' + esc(acc.id) + '">' + esc(t('切换', 'Use')) + '</button>') +
          '<button type="button" class="btn btn-ghost btn-xs" style="color:var(--danger)" data-oauth-disconnect="' + esc(acc.id) + '">' + esc(t('移除', 'Remove')) + '</button>' +
          '</div>' +
          '</div>'
        );
      }).join('');

      var cleanName = cleanOAuthDisplayName(p.name, p.oauthProviderId);
      return (
        acctRowsHtml +
        '<button type="button" class="mq-acct-action" data-oauth-start="' + esc(p.oauthProviderId) + '"><span>&#65291;</span><span>' + esc(t('添加另一个 ' + cleanName + ' 账号', 'Add another ' + cleanName + ' account')) + '</span></button>' +
        '<button type="button" class="mq-acct-action" data-oauth-import-for="' + esc(p.id) + '"><span>&#65291;</span><span>' + esc(t('从文件导入账号...', 'Import account from JSON...')) + '</span></button>' +
        '<button type="button" class="mq-acct-action" data-oauth-remote="' + esc(p.oauthProviderId) + '"><span>&#65291;</span><span>' + esc(t('在另一台电脑上登录...', 'Sign in on another computer...')) + '</span></button>' +
        (linkedAccts[0] ? '<button type="button" class="mq-acct-action" data-oauth-export="' + esc(linkedAccts[0].id) + '"><span>&#8593;</span><span>' + esc(t('导出账号到文件...', 'Export account to JSON...')) + '</span></button>' : '')
      );
    }

    if (isDemo) return '';

    var keyList = (Array.isArray(p.apiKeys) && p.apiKeys.length > 0)
      ? p.apiKeys
      : (p.hasApiKey
          ? [{ id: 'key-primary', keyPreview: p.keyPreview || '****', hasApiKey: true, protocol: 'any', active: true }]
          : []);
    var activeKeyIdx = keyList.findIndex(function (x) { return x && x.active === true; });
    if (activeKeyIdx < 0 && keyList.length > 0) activeKeyIdx = 0;

    var credInfo = creditsMap[p.id] || null;
    var credPillHtml = credInfo
      ? (credInfo.loading
          ? '<span class="badge">' + esc(t('查询中...', 'Checking...')) + '</span>'
          : (credInfo.ok
              ? '<span class="mq-credits-pill">' + esc(t('剩余 $', 'Left $') + Number(credInfo.remainingCredits || 0).toFixed(2) + t(' · 已用 $', ' · Used $') + Number(credInfo.totalUsage || 0).toFixed(2)) + '</span>'
              : '<span class="badge badge-danger" title="' + esc(credInfo.error || '') + '">' + esc(t('查询失败', 'Error')) + '</span>'))
      : '';
    var editingKeyId = editKeyMap[p.id] || '';

    var keyRowsHtml = keyList.map(function (ke, kIdx) {
      var isActKey = kIdx === activeKeyIdx;
      var concTxt = ke.concurrencyLimit > 0 ? (t('并发 ', 'Conc ') + ke.concurrencyLimit) : t('并发不限', 'Unlimited conc');
      var spendTxt = ke.spendLimitUsd > 0 ? (t('上限 $', 'Limit $') + ke.spendLimitUsd) : t('无消费上限', 'No spend cap');
      var protoVal = ke.protocol || 'any';
      var previewText = ke.keyPreview || (ke.hasApiKey ? '****' : t('未设置', 'Unset'));
      var looksLikeUrl = /^https?(?:\\.\\.\\.|[:\\/])/i.test(previewText);
      var isEditingThis = editingKeyId === ke.id;
      var editInputId = 'editApiKeyVal_' + p.id + '_' + ke.id;

      var warnHtml = looksLikeUrl
        ? '<div class="mq-key-warn-row">' + esc(t('当前存储的值疑似网址而非 API Key，请点击编辑图标替换为有效密钥（例如 sk-or-v1-...）。', 'Stored value looks like a URL instead of an API key. Click edit to replace it.')) + '</div>'
        : '';
      var credErrHtml = (isOR && isActKey && credInfo && !credInfo.loading && !credInfo.ok && credInfo.error)
        ? '<div class="mq-key-err-row">' + esc(t('余额查询失败：', 'Credits check failed: ') + String(credInfo.error).slice(0, 160)) + '</div>'
        : '';
      var editFormHtml = isEditingThis
        ? '<div class="mq-key-inline-form">' +
          '<div class="row" style="gap:7px;flex-wrap:wrap;align-items:center">' +
          '<input class="input mono" id="' + esc(editInputId) + '" name="rokbot_edit_key_' + esc(p.id) + '_' + esc(ke.id) + '" type="password" autocomplete="new-password" style="flex:1;min-width:190px;height:30px;font-size:12px" placeholder="' + esc(t('粘贴新 API Key（如 sk-or-v1-...），留空保持原密钥', 'Paste new API key, leave blank to keep')) + '" />' +
          '<button type="button" class="btn btn-ghost btn-xs" data-toggle-secret-vis="' + esc(editInputId) + '">' + esc(t('显示', 'Show')) + '</button>' +
          '<input class="input" id="editApiKeyLabel_' + esc(p.id) + '_' + esc(ke.id) + '" style="width:110px;height:30px;font-size:12px" value="' + esc(ke.label || '') + '" placeholder="' + esc(t('备注（可选）', 'Label')) + '" />' +
          '<select class="select" id="editApiKeyProto_' + esc(p.id) + '_' + esc(ke.id) + '" style="width:112px;height:30px;font-size:11.5px">' +
          [['any', t('任意协议', 'Any')], ['openai', 'OpenAI'], ['anthropic', 'Anthropic'], ['openai-responses', 'Responses']].map(function (opt) {
            return '<option value="' + opt[0] + '"' + (protoVal === opt[0] ? ' selected' : '') + '>' + esc(opt[1]) + '</option>';
          }).join('') +
          '</select>' +
          '</div>' +
          '<div class="row" style="gap:7px;flex-wrap:wrap;justify-content:space-between">' +
          '<div class="row" style="gap:7px">' +
          '<input class="input" id="editApiKeyConc_' + esc(p.id) + '_' + esc(ke.id) + '" type="number" min="0" style="width:115px;height:28px;font-size:11.5px" value="' + esc(ke.concurrencyLimit > 0 ? String(ke.concurrencyLimit) : '') + '" placeholder="' + esc(t('并发限制(0不限)', 'Conc (0=unlim)')) + '" />' +
          '<input class="input" id="editApiKeySpend_' + esc(p.id) + '_' + esc(ke.id) + '" type="number" min="0" step="0.5" style="width:120px;height:28px;font-size:11.5px" value="' + esc(ke.spendLimitUsd > 0 ? String(ke.spendLimitUsd) : '') + '" placeholder="' + esc(t('消费上限($)', 'Spend cap ($)')) + '" />' +
          '</div>' +
          '<div class="row" style="gap:6px">' +
          '<button type="button" class="btn btn-secondary btn-xs" data-cancel-edit-key="' + esc(p.id) + '">' + esc(t('取消', 'Cancel')) + '</button>' +
          '<button type="button" class="btn btn-xs" data-submit-edit-key="' + esc(p.id) + '" data-key-id="' + esc(ke.id) + '">' + esc(t('保存密钥', 'Save Key')) + '</button>' +
          '</div></div></div>'
        : '';

      return (
        '<div class="mq-key-row">' +
        '<button type="button" class="mq-acct-check' + (isActKey ? ' active' : '') + '" data-key-activate="' + esc(p.id) + '" data-key-id="' + esc(ke.id) + '" title="' + esc(t('设为当前使用密钥', 'Use this key')) + '">&#10003;</button>' +
        '<strong class="mono" style="font-size:12.5px' + (looksLikeUrl ? ';color:var(--danger)' : '') + '">' + esc(previewText) + '</strong>' +
        (looksLikeUrl ? '<span class="badge badge-danger">' + esc(t('疑似误填网址，请点击编辑填入 API Key', 'Looks like URL — edit key')) + '</span>' : '') +
        (ke.label ? '<span class="badge">' + esc(ke.label) + '</span>' : '') +
        '<button type="button" class="mq-icon-btn" style="width:22px;height:22px" data-key-copy="' + esc(ke.keyPreview || '') + '" title="' + esc(t('复制掩码标识', 'Copy mask')) + '">&#128203;</button>' +
        '<button type="button" class="mq-icon-btn" style="width:22px;height:22px" data-edit-key-inline="' + esc(p.id) + '" data-key-id="' + esc(ke.id) + '" title="' + esc(t('编辑密钥', 'Edit key')) + '">&#9998;</button>' +
        '<select class="select mq-key-proto-select" data-select-compact="1" data-key-protocol="' + esc(p.id) + '" data-key-id="' + esc(ke.id) + '">' +
        [['any', t('任意协议', 'Any protocol')], ['openai', 'OpenAI'], ['anthropic', 'Anthropic'], ['openai-responses', 'Responses']].map(function (opt) {
          return '<option value="' + opt[0] + '"' + (protoVal === opt[0] ? ' selected' : '') + '>' + esc(opt[1]) + '</option>';
        }).join('') +
        '</select>' +
        '<span class="mq-key-meta-tag">' + esc(concTxt) + '</span>' +
        '<span class="mq-key-meta-tag">' + esc(spendTxt) + '</span>' +
        '<span class="spacer"></span>' +
        (isOR && isActKey ? credPillHtml : '') +
        (isOR && isActKey ? '<button type="button" class="btn btn-secondary btn-xs" data-check-or-credits="' + esc(p.id) + '" data-key-id="' + esc(ke.id) + '">' + esc(t('查询余额', 'Credits')) + '</button>' : '') +
        (isActKey ? '<span class="badge badge-success">' + esc(t('使用中', 'Active')) + '</span>' : '<button type="button" class="btn btn-secondary btn-xs" data-key-activate="' + esc(p.id) + '" data-key-id="' + esc(ke.id) + '">' + esc(t('切换', 'Use')) + '</button>') +
        (keyList.length > 1 ? '<button type="button" class="btn btn-ghost btn-xs" style="color:var(--danger)" data-key-del="' + esc(p.id) + '" data-key-id="' + esc(ke.id) + '">&times;</button>' : '') +
        '</div>' +
        warnHtml +
        credErrHtml +
        editFormHtml
      );
    }).join('');

    var isAddKeyOpen = Boolean(addKeyOpenMap[p.id]);
    var addKeyInputId = 'newApiKeyVal_' + p.id;
    var addKeyFormHtml = isAddKeyOpen
      ? '<div class="mq-key-inline-form">' +
        '<div class="row" style="gap:7px;flex-wrap:wrap;align-items:center">' +
        '<input class="input mono" id="' + esc(addKeyInputId) + '" name="rokbot_add_key_' + esc(p.id) + '" type="password" autocomplete="new-password" style="flex:1;min-width:180px;height:30px;font-size:12px" placeholder="sk-or-v1-..." />' +
        '<button type="button" class="btn btn-ghost btn-xs" data-toggle-secret-vis="' + esc(addKeyInputId) + '">' + esc(t('显示', 'Show')) + '</button>' +
        '<input class="input" id="newApiKeyLabel_' + esc(p.id) + '" style="width:110px;height:30px;font-size:12px" placeholder="' + esc(t('备注（可选）', 'Label')) + '" />' +
        '<select class="select" id="newApiKeyProto_' + esc(p.id) + '" style="width:108px;height:30px;font-size:11.5px">' +
        '<option value="any">' + esc(t('任意协议', 'Any')) + '</option><option value="openai">OpenAI</option><option value="anthropic">Anthropic</option><option value="openai-responses">Responses</option></select>' +
        '</div>' +
        '<div class="row" style="gap:7px;flex-wrap:wrap;justify-content:space-between">' +
        '<div class="row" style="gap:7px">' +
        '<input class="input" id="newApiKeyConc_' + esc(p.id) + '" type="number" min="0" style="width:110px;height:28px;font-size:11.5px" placeholder="' + esc(t('并发限制(0不限)', 'Conc (0=unlim)')) + '" />' +
        '<input class="input" id="newApiKeySpend_' + esc(p.id) + '" type="number" min="0" step="0.5" style="width:120px;height:28px;font-size:11.5px" placeholder="' + esc(t('消费上限($)', 'Spend cap ($)')) + '" />' +
        '</div>' +
        '<div class="row" style="gap:6px">' +
        '<button type="button" class="btn btn-secondary btn-xs" data-toggle-add-key="' + esc(p.id) + '">' + esc(t('取消', 'Cancel')) + '</button>' +
        '<button type="button" class="btn btn-xs" data-submit-add-key="' + esc(p.id) + '">' + esc(t('添加密钥', 'Add Key')) + '</button>' +
        '</div></div></div>'
      : '';

    return (
      (keyRowsHtml || '<div class="mq-key-row" style="color:var(--text-muted);font-size:12px">' + esc(t('尚未添加 API 密钥，点击下方添加。', 'No API key added yet. Click below to add one.')) + '</div>') +
      addKeyFormHtml +
      '<button type="button" class="mq-acct-action" data-toggle-add-key="' + esc(p.id) + '"><span>&#65291;</span><span>' + esc(t('添加另一个密钥', 'Add another API key')) + '</span></button>'
    );
  }

  function renderProviderModelsParts(p, cfg, defRoute) {
    var profiles = (cfg && cfg.profiles) || [];
    var mc = state.mediaConfig || {};
    var filters = state.providerFilters || {};
    var profListOpenMap = state.providerProfListOpen || {};
    var searchMap = state.providerModelSearches || {};
    var modelLimitMap = state.providerModelLimit || {};
    var mediaLimitMap = state.providerMediaLimit || {};
    var lastTestMap = state.providerLastTestResult || {};
    var isOR = isUiOpenRouterProvider(p);

    var catByMod = getProviderCatalogByModality(p.id, cfg);
    var provProfiles = catByMod.provProfiles;
    var profileByModel = {};
    provProfiles.forEach(function (pr) { profileByModel[pr.model] = pr; });
    var chatModels = catByMod.chat;
    var decisionModels = catByMod.decision || [];
    var imageModels = catByMod.image;
    var videoModels = catByMod.video;
    var ttsModels = catByMod.tts;
    var sttModels = catByMod.stt;
    var rtModels = catByMod.realtime;

    var curFilter = filters[p.id] || 'provider';
    var modelSearchQ = String(searchMap[p.id] || '').trim().toLowerCase();
    var allModalitiesList = chatModels.concat(decisionModels, imageModels, videoModels, ttsModels, sttModels, rtModels);
    var totalAllCount = allModalitiesList.length;
    var totalFreeCount = allModalitiesList.filter(isUiModelFree).length;
    var isFilterActive = Boolean(modelSearchQ || curFilter === 'free' || curFilter === 'selected');

    var visibleChatModels = filterProviderModelsList(chatModels, {
      filter: curFilter,
      searchQ: modelSearchQ,
      modality: 'chat',
      isSelectedFn: function (m) { return Boolean(profileByModel[m.id]); }
    });

    var baseLimit = modelSearchQ ? 48 : (isOR ? 18 : 28);
    var customLimit = Number(modelLimitMap[p.id] || 0);
    var limit = customLimit > baseLimit ? customLimit : baseLimit;
    var slicedChatModels = visibleChatModels.slice(0, limit);
    var remainingChat = visibleChatModels.length - slicedChatModels.length;

    var renderOneChatChip = function (m) {
      var pr = profileByModel[m.id];
      var isSel = Boolean(pr);
      var isDef = pr && defRoute && defRoute.profileId === pr.id;
      var cls = 'mq-model-chip' + (isDef ? ' is-default' : (isSel ? ' selected' : ''));
      var ctxLabel = fmtShortCtx(m.contextWindowTokens || (pr && pr.contextWindowTokens) || 0);
      var isFreeChip = isUiModelFree(m);
      var chipPricing = getUiModelPricing(m, pr);
      var priceLbl = (!isFreeChip && chipPricing) ? fmtPriceShort(chipPricing) : '';
      var disp = m.displayName || m.id;
      var tip = m.id + (ctxLabel ? (' · ' + ctxLabel) : '') + (chipPricing ? (' · ' + fmtPriceTooltip(chipPricing)) : '') + (m.efforts && m.efforts.length ? (' · ' + m.efforts.join('/')) : '');
      return (
        '<span class="' + cls + '" style="height:auto;min-height:27px;padding:3px 9px;gap:5px" title="' + esc(tip) + '" data-toggle-model-chip="' + esc(p.id) + '" data-model-id="' + esc(m.id) + '" data-model-name="' + esc(disp) + '" data-model-ctx="' + esc(String(m.contextWindowTokens || 128000)) + '">' +
        ((isDef || isSel) ? '&#10003;' : '') +
        '<span>' + esc(disp) + '</span>' +
        (disp !== m.id && isOR ? '<span class="mq-chip-id">' + esc(m.id) + '</span>' : '') +
        (isFreeChip ? '<span class="mq-chip-free">' + esc(t('免费', 'Free')) + '</span>' : '') +
        (priceLbl ? '<span class="mq-chip-price">' + esc(priceLbl) + '</span>' : '') +
        (ctxLabel ? '<span class="mq-chip-ctx">' + esc(ctxLabel) + '</span>' : '') +
        '<button type="button" class="mq-chip-star" data-apply-default="' + esc(p.id) + '" data-apply-target="chat" data-apply-model="' + esc(m.id) + '" data-apply-name="' + esc(disp) + '" title="' + esc(t('设为默认对话模型', 'Set as default chat model')) + '">' + (isDef ? '&#9733;' : '&#9734;') + '</button>' +
        '</span>'
      );
    };

    var chatChipsHtml = '';
    if (slicedChatModels.length === 0) {
      chatChipsHtml = '<span style="font-size:12px;color:var(--text-muted)">' + esc(isFilterActive ? t('当前筛选下无匹配对话模型', 'No matching chat models') : t('暂无语言模型，点击下方「重新获取模型」。', 'No chat models yet. Click Refetch models below.')) + '</span>';
    } else if (isOR) {
      var groupMap = {};
      var groupOrder = [];
      slicedChatModels.forEach(function (m) {
        var g = resolveUiVendorGroup(m);
        if (!groupMap[g]) {
          groupMap[g] = [];
          groupOrder.push(g);
        }
        groupMap[g].push(m);
      });
      var otherLabel = t('其他', 'Other');
      var otherIdx = groupOrder.indexOf(otherLabel);
      if (otherIdx !== -1) {
        groupOrder.splice(otherIdx, 1);
        groupOrder.push(otherLabel);
      }
      chatChipsHtml = groupOrder.map(function (gName) {
        return (
          '<div class="mq-vendor-group">' +
          '<div class="mq-vendor-group-label">' + esc(gName) + '</div>' +
          '<div class="mq-model-grid">' + groupMap[gName].map(renderOneChatChip).join('') + '</div>' +
          '</div>'
        );
      }).join('');
    } else {
      chatChipsHtml = '<div class="mq-model-grid">' + slicedChatModels.map(renderOneChatChip).join('') + '</div>';
    }

    var expandBtns = [];
    if (remainingChat > 0) {
      expandBtns.push(
        '<button type="button" class="mq-expand-btn" data-expand-more-models="' + esc(p.id) + '" data-base-limit="' + baseLimit + '">' +
        '<span>' + esc(t('展开更多（还有 ' + remainingChat + ' 个）', 'Show more (' + remainingChat + ' left)')) + '</span>' +
        CHEV_DOWN_SVG +
        '</button>'
      );
      expandBtns.push(
        '<button type="button" class="mq-expand-btn" data-expand-all-models="' + esc(p.id) + '" data-total-count="' + visibleChatModels.length + '">' +
        '<span>' + esc(t('显示全部 (' + visibleChatModels.length + ')', 'Show all (' + visibleChatModels.length + ')')) + '</span>' +
        '</button>'
      );
    }
    if (limit > baseLimit && visibleChatModels.length > baseLimit) {
      expandBtns.push(
        '<button type="button" class="mq-expand-btn" data-collapse-models="' + esc(p.id) + '">' +
        '<span>' + esc(t('收起列表', 'Collapse list')) + '</span>' +
        CHEV_UP_SVG +
        '</button>'
      );
    }
    var expandChatBtnHtml = expandBtns.length > 0 ? '<div class="mq-expand-row" style="gap:8px;flex-wrap:wrap">' + expandBtns.join('') + '</div>' : '';

    var firstProvProf = provProfiles[0] || null;
    var inlineTestRes = lastTestMap[p.id] || (firstProvProf ? state.profileTestResults[firstProvProf.id] : null);
    var inlineTestBannerHtml = '';
    if (inlineTestRes) {
      inlineTestBannerHtml = inlineTestRes.ok
        ? '<div class="mq-test-inline-banner is-ok"><span class="badge badge-success">' + esc(String(inlineTestRes.latencyMs || 0)) + 'ms</span><span>' + esc((inlineTestRes.model ? (inlineTestRes.model + ' · ') : '') + String(inlineTestRes.replyPreview || inlineTestRes.reply || 'OK').slice(0, 120)) + '</span></div>'
        : '<div class="mq-test-inline-banner is-err"><span class="badge badge-danger">' + esc(t('测试失败', 'Failed')) + '</span><span>' + esc((inlineTestRes.model ? (inlineTestRes.model + ': ') : '') + String(inlineTestRes.error || inlineTestRes.message || 'Error').slice(0, 220)) + '</span></div>';
    }

    var renderMediaChipsRow = function (label, target, items, curSec, addLabel, forceShow) {
      var allItems = items || [];
      if (allItems.length === 0 && (!forceShow || isFilterActive)) return '';
      var enabledIds = getProviderMediaEnabledIds(p, target, allItems, curSec);
      var enabledSet = {};
      enabledIds.forEach(function (sid) { enabledSet[sid] = true; });
      var filteredItems = filterProviderModelsList(allItems, {
        filter: curFilter,
        searchQ: modelSearchQ,
        modality: target,
        isSelectedFn: function (m) { return Boolean(enabledSet[m.id]); }
      });
      if (isFilterActive && filteredItems.length === 0) return '';

      var mExpKey = p.id + ':' + target;
      var mBaseLimit = 18;
      var mCustomLimit = Number(mediaLimitMap[mExpKey] || 0);
      var mLimit = mCustomLimit > mBaseLimit ? mCustomLimit : mBaseLimit;
      var visibleItems = filteredItems.slice(0, mLimit);
      var mRem = filteredItems.length - visibleItems.length;
      var selectedTotalCount = allItems.filter(function (m) { return Boolean(enabledSet[m.id]); }).length;

      var chips = visibleItems.map(function (m) {
        var isBound = Boolean(curSec && curSec.enabled !== false && curSec.providerId === p.id && curSec.model === m.id);
        var isChecked = Boolean(enabledSet[m.id]);
        var isFreeM = isUiModelFree(m);
        return (
          '<span class="mq-media-chip' + (isChecked ? ' active' : '') + '" data-toggle-media-enabled="' + esc(p.id) + '" data-media-mod="' + esc(target) + '" data-model-id="' + esc(m.id) + '" title="' + esc(m.id + (isBound ? t(' · 当前默认', ' · Current default') : '')) + '">' +
          (isChecked ? '&#10003; ' : '') +
          '<span>' + esc(m.displayName || m.id) + '</span>' +
          (isFreeM ? '<span class="mq-chip-free">' + esc(t('免费', 'Free')) + '</span>' : '') +
          '<button type="button" class="mq-chip-star" data-apply-default="' + esc(p.id) + '" data-apply-target="' + esc(target) + '" data-apply-model="' + esc(m.id) + '" data-apply-name="' + esc(m.displayName || m.id) + '" title="' + esc(isBound ? t('当前默认', 'Current default') : t('设为默认 ' + label, 'Set as default ' + label)) + '">' + (isBound ? '&#9733;' : '&#9734;') + '</button>' +
          '</span>'
        );
      }).join('');
      var countHint = (filteredItems.length !== allItems.length)
        ? t('匹配 ' + filteredItems.length + ' / ' + allItems.length + ' · 已选 ' + selectedTotalCount, 'Showing ' + filteredItems.length + '/' + allItems.length + ' · ' + selectedTotalCount + ' selected')
        : t('已选 ' + selectedTotalCount + ' / ' + allItems.length, selectedTotalCount + '/' + allItems.length + ' selected');
      var headerBtns = (filteredItems.length > 0)
        ? '<div class="row" style="gap:6px;margin-bottom:4px">' +
          '<button type="button" class="btn btn-secondary btn-xs" data-media-select-all="' + esc(p.id) + '" data-media-mod="' + esc(target) + '">' + esc(t('全选', 'Select all')) + '</button>' +
          '<button type="button" class="btn btn-secondary btn-xs" data-media-clear-all="' + esc(p.id) + '" data-media-mod="' + esc(target) + '">' + esc(t('全不选', 'Clear')) + '</button>' +
          '<span style="font-size:11px;color:var(--text-muted)">' + esc(countHint) + '</span>' +
          '</div>'
        : '';
      var mExpBtns = [];
      if (mRem > 0) {
        mExpBtns.push('<button type="button" class="mq-expand-btn" data-toggle-media-expand="' + esc(mExpKey) + '" data-media-next-limit="' + (mLimit + 48) + '"><span>' + esc(t('展开更多（还有 ' + mRem + ' 个）', 'Show more (' + mRem + ' left)')) + '</span>' + CHEV_DOWN_SVG + '</button>');
      }
      if (mLimit > mBaseLimit && filteredItems.length > mBaseLimit) {
        mExpBtns.push('<button type="button" class="mq-expand-btn" data-toggle-media-expand="' + esc(mExpKey) + '" data-media-next-limit="0"><span>' + esc(t('收起', 'Collapse')) + '</span>' + CHEV_UP_SVG + '</button>');
      }
      var expBtn = mExpBtns.length > 0 ? '<div class="mq-expand-row" style="gap:8px">' + mExpBtns.join('') + '</div>' : '';
      return (
        '<div class="mq-section-row">' +
        '<div class="mq-section-label">' + esc(label) + '</div>' +
        '<div class="mq-section-content">' +
        headerBtns +
        '<div class="mq-model-grid">' +
        chips +
        '<button type="button" class="mq-model-chip" data-add-custom-modality="' + esc(p.id) + '" data-modality="' + esc(target) + '">+ ' + esc(addLabel) + '</button>' +
        '</div>' +
        expBtn +
        '</div>' +
        '</div>'
      );
    };

    var decisionHtml = (function () {
      var filteredDecision = filterProviderModelsList(decisionModels, {
        filter: curFilter,
        searchQ: modelSearchQ,
        modality: 'decision',
        isSelectedFn: function (m) { return Boolean(profileByModel[m.id]); }
      });
      if (decisionModels.length === 0 || (isFilterActive && filteredDecision.length === 0)) return '';
      var gateProfId = (cfg && cfg.scenarioRoutes && cfg.scenarioRoutes.decisionGate) ? cfg.scenarioRoutes.decisionGate.profileId : '';
      var dChips = filteredDecision.map(function (m) {
        var pr = profileByModel[m.id];
        var isSel = Boolean(pr);
        var isGate = Boolean(pr && gateProfId && pr.id === gateProfId);
        var disp = m.displayName || m.id;
        var cls = 'mq-model-chip' + (isSel ? ' selected' : '') + (isGate ? ' default-active' : '');
        return (
          '<span class="' + cls + '" style="height:auto;min-height:27px;padding:3px 9px;gap:5px" title="' + esc(m.id) + '" data-toggle-model-chip="' + esc(p.id) + '" data-model-id="' + esc(m.id) + '" data-model-name="' + esc(disp) + '" data-model-ctx="' + esc(String(m.contextWindowTokens || 128000)) + '">' +
          (isSel ? '&#10003;' : '') +
          '<span>' + esc(disp) + '</span>' +
          '<span class="badge badge-info" style="font-size:9.5px;padding:1px 5px">DECISION</span>' +
          '<button type="button" class="mq-chip-star" data-apply-default="' + esc(p.id) + '" data-apply-target="decision" data-apply-model="' + esc(m.id) + '" data-apply-name="' + esc(disp) + '" title="' + esc(isGate ? t('当前快速决策门控', 'Current Decision Gate') : t('设为快速决策门控 (decisionGate)', 'Set as Decision Gate')) + '">' + (isGate ? '&#9733;' : '&#9734;') + '</button>' +
          '</span>'
        );
      }).join('');
      return (
        '<div class="mq-section-row">' +
        '<div class="mq-section-label">' + esc(t('决策 / 审核模型', 'Decision / Guardrail')) + '</div>' +
        '<div class="mq-section-content">' +
        '<div class="mq-model-grid">' +
        dChips +
        '<button type="button" class="mq-model-chip" data-add-custom-modality="' + esc(p.id) + '" data-modality="decision">+ ' + esc(t('添加决策模型', 'Add decision model')) + '</button>' +
        '</div>' +
        '</div>' +
        '</div>'
      );
    })();

    var isProfListOpen = Boolean(profListOpenMap[p.id]);
    var profilesCollapseHtml = isProfListOpen
      ? '<div class="mq-profiles-collapse">' + provProfiles.map(function (pr) { return renderProviderProfileRowHtml(pr, profiles, defRoute); }).join('') + '</div>'
      : '';

    var extraModsHtml =
      decisionHtml +
      renderMediaChipsRow(t('图像模型', 'Image'), 'image', imageModels, mc.imageGen, t('自定义图像模型', 'Add image model'), true) +
      renderMediaChipsRow(t('视频模型', 'Video'), 'video', videoModels, mc.videoGen, t('自定义视频模型', 'Add video model'), isOR) +
      renderMediaChipsRow(t('语音合成', 'TTS'), 'tts', ttsModels, mc.tts, t('自定义 TTS 模型', 'Add TTS model'), isOR) +
      renderMediaChipsRow(t('语音识别', 'STT'), 'stt', sttModels, mc.stt, t('自定义 STT 模型', 'Add STT model'), isOR) +
      renderMediaChipsRow(t('实时语音', 'Realtime'), 'realtime', rtModels, mc.realtimeVoice, t('自定义实时模型', 'Add realtime model'), false);

    return {
      chatSectionHtml: '<div id="provChatModelsArea_' + esc(p.id) + '">' + chatChipsHtml + expandChatBtnHtml + inlineTestBannerHtml + '</div>',
      profilesCollapseHtml: profilesCollapseHtml,
      extraModsHtml: extraModsHtml,
      totalAllCount: totalAllCount,
      totalFreeCount: totalFreeCount,
      provProfiles: provProfiles,
      isProfListOpen: isProfListOpen,
      curFilter: curFilter
    };
  }

  function refreshProviderAccountsSlot(providerId) {
    var cfg = state.modelResp && state.modelResp.config;
    if (!cfg || !providerId) return;
    var p = (cfg.providers || []).find(function (x) { return x.id === providerId; });
    if (!p) return;
    var slot = document.getElementById('pdmAccountsSlot_' + providerId);
    if (!slot) return;
    slot.innerHTML = renderProviderAccountsInnerHtml(p, cfg);
    enhanceCustomSelects(slot);
  }

  function refreshProviderModelsSlot(providerId) {
    var cfg = state.modelResp && state.modelResp.config;
    if (!cfg || !providerId) return;
    var p = (cfg.providers || []).find(function (x) { return x.id === providerId; });
    if (!p) return;
    var defRoute = cfg.defaultRoute || { profileId: '', effort: 'default', fallbacks: [] };
    var parts = renderProviderModelsParts(p, cfg, defRoute);
    var mSlot = document.getElementById('pdmModelsSlot_' + providerId);
    if (mSlot) mSlot.innerHTML = parts.chatSectionHtml;
    var pSlot = document.getElementById('pdmProfilesSlot_' + providerId);
    if (pSlot) pSlot.innerHTML = parts.profilesCollapseHtml;
    var eSlot = document.getElementById('pdmExtraModsSlot_' + providerId);
    if (eSlot) eSlot.innerHTML = parts.extraModsHtml;

    var contentEl = document.getElementById('providerDetailModalContent');
    if (contentEl) {
      var filterBtns = contentEl.querySelectorAll('[data-prov-filter="' + providerId + '"]');
      for (var i = 0; i < filterBtns.length; i++) {
        var fVal = filterBtns[i].getAttribute('data-filter-val') || 'provider';
        filterBtns[i].classList.toggle('active', fVal === parts.curFilter);
        if (fVal === 'free') {
          filterBtns[i].textContent = t('仅免费', 'Free') + (parts.totalFreeCount > 0 ? (' (' + parts.totalFreeCount + ')') : '');
        } else if (fVal === 'all') {
          filterBtns[i].textContent = t('全部', 'All') + ' (' + parts.totalAllCount + ')';
        }
      }
      var toggleProfBtn = document.getElementById('pdmProfListToggle_' + providerId);
      if (toggleProfBtn) {
        toggleProfBtn.innerHTML = '<span>' + esc(parts.isProfListOpen ? t('收起设置', 'Hide Profiles') : t('模型设置', 'Model Settings')) + '</span>' + (parts.isProfListOpen ? CHEV_UP_SVG : CHEV_DOWN_SVG);
      }
      var firstProvProf = parts.provProfiles[0] || null;
      var inlineTestBtn = document.getElementById('pdmInlineTestBtn_' + providerId);
      if (inlineTestBtn) {
        if (firstProvProf) {
          inlineTestBtn.setAttribute('data-test-profile', firstProvProf.id);
          inlineTestBtn.classList.remove('hidden');
        } else {
          inlineTestBtn.removeAttribute('data-test-profile');
          inlineTestBtn.classList.add('hidden');
        }
      }
      var epTestBtn = document.getElementById('pdmEpTestBtn_' + providerId);
      if (epTestBtn) {
        if (firstProvProf) {
          epTestBtn.setAttribute('data-test-profile', firstProvProf.id);
          epTestBtn.classList.remove('hidden');
        } else {
          epTestBtn.removeAttribute('data-test-profile');
          epTestBtn.classList.add('hidden');
        }
      }
    }
  }

  function renderSingleProviderDetailHtml(p, cfg, defRoute) {
    var syncedMap = state.syncedCatalogs || (state.modelResp && state.modelResp.syncedCatalogs) || {};
    var advOpenMap = state.providerAdvOpen || {};
    var searchMap = state.providerModelSearches || {};
    var isOR = isUiOpenRouterProvider(p);
    var isDemo = p.baseUrl === 'demo://local';

    var accountsInnerHtml = renderProviderAccountsInnerHtml(p, cfg);
    var accountsSectionHtml = (!isDemo || p.authType === 'oauth')
      ? '<div class="mq-section-row">' +
        '<div class="mq-section-label">' + esc(p.authType === 'oauth' ? t('账号', 'Accounts') : t('账号', 'Account')) + '</div>' +
        '<div class="mq-section-content">' +
        '<div class="mq-accounts-box" id="pdmAccountsSlot_' + esc(p.id) + '">' +
        accountsInnerHtml +
        '</div>' +
        '</div>' +
        '</div>'
      : '';

    var catEntry = syncedMap[p.id] || { models: [], syncedAtMs: 0, source: 'fallback' };
    var parts = renderProviderModelsParts(p, cfg, defRoute);
    var curFilter = parts.curFilter;
    var totalAllCount = parts.totalAllCount;
    var totalFreeCount = parts.totalFreeCount;
    var provProfiles = parts.provProfiles;
    var isProfListOpen = parts.isProfListOpen;
    var firstProvProf = provProfiles[0] || null;

    var syncedTimeStr = catEntry.syncedAtMs ? (t('供应商列表 · ', 'Provider list · ') + fmtRelativeShort(catEntry.syncedAtMs)) : t('尚未同步', 'Not synced yet');
    var isAdvOpen = Boolean(advOpenMap[p.id]);
    var activeCtx = p.defaultContextWindowTokens || (firstProvProf && firstProvProf.contextWindowTokens) || 128000;
    var allProfs = (cfg && cfg.profiles) || [];
    var extraEps = p.extraEndpoints || {};
    var headersTxt = formatProviderHeadersText(p.headers);
    var ctxSpec = formatPerModelTokenSpec(p.defaultContextWindowTokens || 0, p.modelContextWindows);
    var maxOutSpec = formatMaxOutputSpec(p);
    var maxImgSpec = formatPerModelIntSpec(p.defaultMaxImagesPerRequest || 0, p.modelMaxImagesPerRequest);
    var sumThreshSpec = formatPerModelTokenSpec(p.defaultSummaryThresholdTokens || 0, p.modelSummaryThresholds);

    var epOpenAi = extraEps.openai || p.baseUrl;
    var epAnthropic = extraEps.anthropic || (isOR ? 'https://openrouter.ai/api' : '');
    var epVideo = extraEps.video || (isOR ? 'https://openrouter.ai/api/v1/videos' : '');
    var epTts = extraEps.tts || (isOR ? 'https://openrouter.ai/api/v1/audio/speech' : '');
    var epStt = extraEps.stt || (isOR ? 'https://openrouter.ai/api/v1/audio/transcriptions' : '');
    var epDecision = extraEps.decision || '';

    return (
      '<div class="magpie-prov-card" style="margin-bottom:0;border:0" data-provider-card="' + esc(p.id) + '">' +
      '<div class="magpie-prov-body" style="padding:2px 2px 6px">' +

      /* Identity rows matching Magpie screenshot */
      '<div class="mq-section-row">' +
      '<div class="mq-section-label">' + esc(t('名称', 'Name')) + '</div>' +
      '<div class="mq-section-content">' +
      '<input class="input mq-identity-input" id="pdmProvName" value="' + esc(p.name) + '" placeholder="OpenRouter" />' +
      '</div></div>' +
      '<div class="mq-section-row">' +
      '<div class="mq-section-label">ID</div>' +
      '<div class="mq-section-content">' +
      '<input class="input mono mq-identity-input" id="pdmProvId" value="' + esc(p.id) + '" readonly style="opacity:0.85" />' +
      '<div class="mq-identity-hint">' + esc(t('Agent 里按 ' + p.id + '/... 选它的模型', 'Select models in Agent as ' + p.id + '/...')) + '</div>' +
      '</div></div>' +

      accountsSectionHtml +

      '<div class="mq-section-row">' +
      '<div class="mq-section-label">' + esc(t('模型', 'Models')) + '</div>' +
      '<div class="mq-section-content">' +
      '<div class="mq-filter-bar">' +
      '<button type="button" class="mq-filter-tab' + (curFilter === 'provider' ? ' active' : '') + '" data-prov-filter="' + esc(p.id) + '" data-filter-val="provider">' + esc(t('供应商列表', 'Provider list')) + '</button>' +
      '<button type="button" class="mq-filter-tab' + (curFilter === 'selected' ? ' active' : '') + '" data-prov-filter="' + esc(p.id) + '" data-filter-val="selected">' + esc(t('仅所选', 'Selected')) + '</button>' +
      '<button type="button" class="mq-filter-tab' + (curFilter === 'latest' ? ' active' : '') + '" data-prov-filter="' + esc(p.id) + '" data-filter-val="latest">' + esc(t('每系最新', 'Latest')) + '</button>' +
      '<button type="button" class="mq-filter-tab' + (curFilter === 'free' ? ' active' : '') + '" data-prov-filter="' + esc(p.id) + '" data-filter-val="free">' + esc(t('仅免费', 'Free') + (totalFreeCount > 0 ? (' (' + totalFreeCount + ')') : '')) + '</button>' +
      '<button type="button" class="mq-filter-tab' + (curFilter === 'all' ? ' active' : '') + '" data-prov-filter="' + esc(p.id) + '" data-filter-val="all">' + esc(t('全部', 'All') + ' (' + totalAllCount + ')') + '</button>' +
      '</div>' +
      '<div class="row" style="gap:6px;flex-wrap:wrap">' +
      '<input class="input" style="flex:1;min-width:160px;height:28px;font-size:12px;border-radius:7px" data-prov-model-search="' + esc(p.id) + '" value="' + esc(searchMap[p.id] || '') + '" placeholder="' + esc(t('筛选 ' + totalAllCount + ' 个模型（对话 / 图像 / 视频 / 语音）...', 'Filter ' + totalAllCount + ' models (chat / image / video / voice)...')) + '" />' +
      '<button type="button" class="btn btn-secondary btn-xs" data-prov-select-all="' + esc(p.id) + '">' + esc(t('全选', 'Select all')) + '</button>' +
      '<button type="button" class="btn btn-secondary btn-xs" data-prov-clear-all="' + esc(p.id) + '">' + esc(t('全不选', 'Clear')) + '</button>' +
      '</div>' +
      '<div id="pdmModelsSlot_' + esc(p.id) + '">' + parts.chatSectionHtml + '</div>' +
      '<div class="mq-add-bar">' +
      '<input class="input mono" id="addModelInput_' + esc(p.id) + '" placeholder="' + esc(t('添加模型 ID...', 'Add model ID...')) + '" />' +
      '<button type="button" class="btn btn-secondary btn-xs" data-prov-add-model="' + esc(p.id) + '">' + esc(t('添加模型', 'Add')) + '</button>' +
      '<button type="button" class="btn btn-secondary btn-xs" data-sync-provider-inline="' + esc(p.id) + '">' + esc(t('重新获取模型', 'Refetch models')) + '</button>' +
      '<button type="button" class="btn btn-secondary btn-xs' + (firstProvProf ? '' : ' hidden') + '" id="pdmInlineTestBtn_' + esc(p.id) + '"' + (firstProvProf ? (' data-test-profile="' + esc(firstProvProf.id) + '"') : '') + '>' + esc(t('测试模型', 'Test')) + '</button>' +
      '<button type="button" class="btn btn-ghost btn-xs" style="gap:4px" id="pdmProfListToggle_' + esc(p.id) + '" data-toggle-prof-list="' + esc(p.id) + '"><span>' + esc(isProfListOpen ? t('收起设置', 'Hide Profiles') : t('模型设置', 'Model Settings')) + '</span>' + (isProfListOpen ? CHEV_UP_SVG : CHEV_DOWN_SVG) + '</button>' +
      '<span class="mq-sync-meta">' + esc(syncedTimeStr) + '</span>' +
      '<button type="button" class="btn btn-ghost btn-xs" data-prov-clear-filter="' + esc(p.id) + '">' + esc(t('清除', 'Reset')) + '</button>' +
      '</div>' +
      '<div style="display:flex;flex-direction:column;gap:5px;margin-top:2px">' +
      '<label class="row" style="gap:7px;font-size:12px;color:var(--text-secondary);cursor:pointer;width:fit-content">' +
      '<input type="checkbox" id="pdmOnlyViaRouting"' + (p.onlyViaRouting ? ' checked' : '') + ' />' +
      '<span>' + esc(t('只通过路由分组使用', 'Only use via routing groups')) + '</span></label>' +
      '<label class="row" style="gap:7px;font-size:12px;color:var(--text-secondary);cursor:pointer;width:fit-content">' +
      '<input type="checkbox" id="pdmFetchModelsList"' + (p.fetchModelsList !== false ? ' checked' : '') + ' />' +
      '<span>' + esc(t('拉取模型列表', 'Fetch model list')) + '</span></label>' +
      '<span style="font-size:11px;color:var(--text-muted)">' + esc(t('Agent 看到的是已勾选的模型。', 'Agents see the checked models.')) + '</span>' +
      '</div>' +
      '<div id="pdmProfilesSlot_' + esc(p.id) + '">' + parts.profilesCollapseHtml + '</div>' +
      '</div>' +
      '</div>' +

      '<div id="pdmExtraModsSlot_' + esc(p.id) + '">' + parts.extraModsHtml + '</div>' +

      '<div class="mq-section-row">' +
      '<div class="mq-section-label">' + esc(t('端点', 'Endpoints')) + '</div>' +
      '<div class="mq-section-content">' +
      '<div class="mq-endpoint-grid">' +
      '<span class="mq-endpoint-label">OpenAI</span><span class="mq-endpoint-url">' + esc(epOpenAi) + '</span>' +
      (epAnthropic ? '<span class="mq-endpoint-label">Anthropic</span><span class="mq-endpoint-url">' + esc(epAnthropic) + '</span>' : '') +
      (epDecision ? '<span class="mq-endpoint-label">Decision</span><span class="mq-endpoint-url">' + esc(epDecision) + '</span>' : '') +
      (epVideo ? '<span class="mq-endpoint-label">Video</span><span class="mq-endpoint-url">' + esc(epVideo) + '</span>' : '') +
      (epTts ? '<span class="mq-endpoint-label">TTS</span><span class="mq-endpoint-url">' + esc(epTts) + '</span>' : '') +
      (epStt ? '<span class="mq-endpoint-label">STT</span><span class="mq-endpoint-url">' + esc(epStt) + '</span>' : '') +
      '</div>' +
      '<div class="row" style="gap:8px;flex-wrap:wrap">' +
      '<button type="button" class="btn btn-secondary btn-xs' + (firstProvProf ? '' : ' hidden') + '" id="pdmEpTestBtn_' + esc(p.id) + '"' + (firstProvProf ? (' data-test-profile="' + esc(firstProvProf.id) + '"') : '') + '>' + esc(t('测试', 'Test')) + '</button>' +
      '<button type="button" class="btn btn-secondary btn-xs" data-edit-provider="' + esc(p.id) + '">' + esc(t('编辑服务商配置', 'Edit Provider')) + '</button>' +
      '<button type="button" class="btn btn-ghost btn-xs" style="gap:4px" data-toggle-prov-adv="' + esc(p.id) + '"><span>' + esc(t('高级', 'Advanced')) + '</span>' + (isAdvOpen ? CHEV_UP_SVG : CHEV_DOWN_SVG) + '</button>' +
      '</div>' +
      (isAdvOpen
        ? '<div class="mq-adv-panel" style="display:flex;flex-direction:column;gap:10px">' +
          '<div class="field-group" style="margin:0"><label class="field-label">' + esc(t('自定义请求头（每行 Key: Value）', 'Custom Headers (one Key: Value per line)')) + '</label>' +
          '<textarea class="textarea mono" id="pdmAdvHeaders" rows="2" style="font-size:11.5px;min-height:54px" placeholder="' + esc(isOR ? 'HTTP-Referer: https://rokbot.dev\\nX-Title: RokBot' : 'X-Custom-Header: value') + '">' + esc(headersTxt) + '</textarea></div>' +
          '<div class="row" style="gap:8px;flex-wrap:wrap">' +
          '<div class="field-group" style="margin:0;width:150px"><label class="field-label">' + esc(t('超时（秒）', 'Timeout (sec)')) + '</label>' +
          '<input class="input mono" id="pdmAdvTimeoutSec" type="number" min="5" max="600" placeholder="120" value="' + esc(p.timeoutMs ? String(Math.round(p.timeoutMs / 1000)) : '') + '" /></div>' +
          '<div class="field-group" style="margin:0;flex:1;min-width:180px"><label class="field-label">' + esc(t('官网 URL', 'Website URL')) + '</label>' +
          '<input class="input mono" id="pdmAdvWebsiteUrl" placeholder="https://..." value="' + esc(p.websiteUrl || '') + '" /></div>' +
          '</div>' +
          '<div style="font-size:11.5px;font-weight:600;color:var(--text-secondary)">' + esc(t('更多端点（可选）', 'More Endpoints (optional)')) + '</div>' +
          '<div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:7px">' +
          '<input class="input mono" id="pdmEpOpenai" style="height:30px;font-size:11.5px" placeholder="OpenAI Chat URL" value="' + esc(extraEps.openai || '') + '" />' +
          '<input class="input mono" id="pdmEpResponses" style="height:30px;font-size:11.5px" placeholder="Responses URL" value="' + esc(extraEps['openai-responses'] || '') + '" />' +
          '<input class="input mono" id="pdmEpAnthropic" style="height:30px;font-size:11.5px" placeholder="Anthropic URL" value="' + esc(extraEps.anthropic || '') + '" />' +
          '<input class="input mono" id="pdmEpDecision" style="height:30px;font-size:11.5px" placeholder="Decision / Rerank URL" value="' + esc(extraEps.decision || '') + '" />' +
          '<input class="input mono" id="pdmEpImage" style="height:30px;font-size:11.5px" placeholder="Image URL" value="' + esc(extraEps.image || '') + '" />' +
          '<input class="input mono" id="pdmEpVideo" style="height:30px;font-size:11.5px" placeholder="Video URL" value="' + esc(extraEps.video || '') + '" />' +
          '<input class="input mono" id="pdmEpStt" style="height:30px;font-size:11.5px" placeholder="STT URL" value="' + esc(extraEps.stt || '') + '" />' +
          '<input class="input mono" id="pdmEpTts" style="height:30px;font-size:11.5px" placeholder="TTS URL" value="' + esc(extraEps.tts || '') + '" />' +
          '</div>' +
          '</div>'
        : '') +
      '</div>' +
      '</div>' +

      '<div class="mq-section-row">' +
      '<div class="mq-section-label">' + esc(t('路由', 'Routing')) + '</div>' +
      '<div class="mq-section-content" style="display:flex;flex-direction:column;gap:8px">' +
      '<div class="row" style="gap:10px;align-items:center;flex-wrap:wrap">' +
      '<span style="font-size:12px;color:var(--text-secondary);min-width:60px">' + esc(t('错误', 'Errors')) + '</span>' +
      '<select class="select" id="pdmErrorHandling" style="width:168px;height:30px;font-size:12px">' +
      '<option value="host"' + ((p.errorHandling || 'host') === 'host' ? ' selected' : '') + '>' + esc(t('由 RokBot 处理', 'Handled by RokBot')) + '</option>' +
      '<option value="passthrough"' + (p.errorHandling === 'passthrough' ? ' selected' : '') + '>' + esc(t('直接透传', 'Pass through')) + '</option>' +
      '</select>' +
      '</div>' +
      '<div class="row" style="gap:10px;align-items:center;flex-wrap:wrap">' +
      '<span style="font-size:12px;color:var(--text-secondary);min-width:60px">' + esc(t('流式输出', 'Streaming')) + '</span>' +
      '<label class="row" style="gap:7px;font-size:12px;color:var(--text-secondary);cursor:pointer">' +
      '<input type="checkbox" id="pdmStreamEnabled"' + (p.streamEnabled !== false ? ' checked' : '') + ' />' +
      '<span>' + esc(t('让服务商流式返回回复', 'Stream replies from provider')) + '</span></label>' +
      '</div>' +
      '<div class="row" style="gap:10px;align-items:center;flex-wrap:wrap">' +
      '<span style="font-size:12px;color:var(--text-secondary);min-width:60px">' + esc(t('备用', 'Fallback')) + '</span>' +
      '<select class="select" id="pdmFallbackProfile" style="flex:1;min-width:200px;height:30px;font-size:12px">' +
      '<option value="">' + esc(t('添加模型或路由组（沿用全局备用链）', 'None (use global fallback chain)')) + '</option>' +
      allProfs.filter(function (pr) { return pr.providerId !== p.id; }).map(function (pr) {
        return '<option value="' + esc(pr.id) + '"' + (p.fallbackProfileId === pr.id ? ' selected' : '') + '>' + esc(pr.name + ' (' + pr.model + ')') + '</option>';
      }).join('') +
      '</select>' +
      '</div>' +
      '</div>' +
      '</div>' +

      '<div class="mq-section-row">' +
      '<div class="mq-section-label">' + esc(t('模型', 'Model')) + '</div>' +
      '<div class="mq-section-content" style="display:flex;flex-direction:column;gap:9px">' +
      '<div style="display:flex;flex-direction:column;gap:5px">' +
      '<div class="row" style="gap:8px;align-items:center"><span style="font-size:12px;color:var(--text-secondary);min-width:96px">' + esc(t('上下文窗口', 'Context Window')) + '</span>' +
      '<input class="input mono" id="pdmCtxInput" style="flex:1;height:30px;font-size:12px" placeholder="' + esc(t('如 128k，或 gpt-6=1m，逗号分隔', 'e.g. 128k, or gpt-6=1m')) + '" value="' + esc(ctxSpec) + '" /></div>' +
      '<div class="mq-ctx-pills" style="margin-left:104px">' +
      [128000, 200000, 256000, 400000, 512000, 1000000].map(function (cVal) {
        return '<button type="button" class="mq-ctx-pill' + (activeCtx === cVal ? ' active' : '') + '" data-apply-ctx="' + esc(p.id) + '" data-ctx-val="' + cVal + '">' + fmtShortCtx(cVal) + '</button>';
      }).join('') +
      '</div>' +
      '</div>' +
      '<div style="display:flex;flex-direction:column;gap:5px">' +
      '<div class="row" style="gap:8px;align-items:center"><span style="font-size:12px;color:var(--text-secondary);min-width:96px">' + esc(t('最大输出', 'Max Output')) + '</span>' +
      '<input class="input mono" id="pdmMaxOutInput" style="flex:1;height:30px;font-size:12px" placeholder="' + esc(t('如 32k，或 gpt-6=128k，逗号分隔', 'e.g. 32k, or gpt-6=128k')) + '" value="' + esc(maxOutSpec) + '" /></div>' +
      '<div class="mq-ctx-pills" style="margin-left:104px">' +
      [8192, 16384, 32768, 65536, 131072].map(function (mVal) {
        var lbl = mVal >= 1024 ? (Math.round(mVal / 1024) + 'K') : String(mVal);
        return '<button type="button" class="mq-ctx-pill' + (p.defaultMaxOutputTokens === mVal ? ' active' : '') + '" data-pdm-maxout-pill="' + mVal + '">' + lbl + '</button>';
      }).join('') +
      '</div>' +
      '</div>' +
      '<div class="row" style="gap:8px;align-items:center"><span style="font-size:12px;color:var(--text-secondary);min-width:96px">' + esc(t('每次请求的图片数', 'Images / Request')) + '</span>' +
      '<input class="input mono" id="pdmMaxImgInput" style="flex:1;height:30px;font-size:12px" placeholder="' + esc(t('例如 8，或 gemini-3-flash=10，逗号分隔', 'e.g. 8, or gemini-3-flash=10')) + '" value="' + esc(maxImgSpec) + '" /></div>' +
      '<div style="display:flex;flex-direction:column;gap:5px">' +
      '<div class="row" style="gap:8px;align-items:center"><span style="font-size:12px;color:var(--text-secondary);min-width:96px">' + esc(t('压缩阈值', 'Compaction')) + '</span>' +
      '<input class="input mono" id="pdmSummaryThreshInput" style="flex:1;height:30px;font-size:12px" placeholder="' + esc(t('如 500k，或 deepseek-v4-flash=272k，逗号分隔', 'e.g. 500k, or model=272k')) + '" value="' + esc(sumThreshSpec) + '" /></div>' +
      '<div class="mq-ctx-pills" style="margin-left:104px">' +
      [128000, 200000, 272000, 500000, 1000000].map(function (sVal) {
        return '<button type="button" class="mq-ctx-pill' + (p.defaultSummaryThresholdTokens === sVal ? ' active' : '') + '" data-pdm-sum-pill="' + sVal + '">' + fmtShortCtx(sVal) + '</button>';
      }).join('') +
      '</div>' +
      '</div>' +
      '<div class="row" style="gap:8px;align-items:center;flex-wrap:wrap">' +
      '<span style="font-size:12px;color:var(--text-secondary);min-width:96px">' + esc(t('快捷添加', 'Quick Add')) + '</span>' +
      '<button type="button" class="btn btn-secondary btn-xs" data-add-custom-modality="' + esc(p.id) + '" data-modality="image">+ Image</button>' +
      '<button type="button" class="btn btn-secondary btn-xs" data-add-custom-modality="' + esc(p.id) + '" data-modality="video">+ Video</button>' +
      '<button type="button" class="btn btn-secondary btn-xs" data-add-custom-modality="' + esc(p.id) + '" data-modality="stt">+ STT</button>' +
      '<button type="button" class="btn btn-secondary btn-xs" data-add-custom-modality="' + esc(p.id) + '" data-modality="tts">+ TTS</button>' +
      '<button type="button" class="btn btn-secondary btn-xs" data-add-custom-modality="' + esc(p.id) + '" data-modality="realtime">+ Realtime</button>' +
      '<button type="button" class="btn btn-secondary btn-xs" data-add-custom-modality="' + esc(p.id) + '" data-modality="decision">+ Decision</button>' +
      '</div>' +
      '</div>' +
      '</div>' +

      '<div class="mq-section-row">' +
      '<div class="mq-section-label">' + esc(t('账单与费用', 'Billing')) + '</div>' +
      '<div class="mq-section-content" style="display:flex;flex-direction:column;gap:8px">' +
      '<div class="row" style="gap:8px;align-items:center;flex-wrap:wrap;justify-content:space-between">' +
      '<div class="row" style="gap:8px;align-items:center">' +
      '<select class="select" id="pdmBillingCurrency" style="width:108px;height:28px;font-size:12px">' +
      '<option value="USD"' + ((p.billingCurrency || 'USD') === 'USD' ? ' selected' : '') + '>USD ($)</option>' +
      '<option value="CNY"' + (p.billingCurrency === 'CNY' ? ' selected' : '') + '>CNY (¥)</option>' +
      '</select>' +
      (function () {
        var meta = (state.modelResp && state.modelResp.pricingCatalogMeta) || {};
        var lbl = meta.cacheReady
          ? ('models.dev · ' + meta.modelCount + t(' 条价格', ' prices'))
          : (t('内置预置 · ', 'Builtin · ') + (meta.builtinCount || 90) + t(' 款', ' models'));
        return '<span class="badge">' + esc(lbl) + '</span>';
      })() +
      '</div>' +
      '<button type="button" class="btn btn-secondary btn-xs" data-sync-pricing-catalog="1">' + esc(t('拉取 models.dev 价格表', 'Sync models.dev Prices')) + '</button>' +
      '</div>' +
      (provProfiles.length > 0
        ? '<div style="border:1px solid var(--border-subtle);border-radius:10px;overflow:hidden;background:var(--bg-card)">' +
          '<table class="mq-billing-table"><thead><tr>' +
          '<th>' + esc(t('模型', 'Model')) + '</th>' +
          '<th>' + esc(t('上下文', 'Ctx')) + '</th>' +
          '<th>' + esc(t('输入 / 输出 ($/1M)', 'In / Out (/1M)')) + '</th>' +
          '<th>' + esc(t('缓存读', 'CacheR')) + '</th>' +
          '<th>' + esc(t('来源', 'Source')) + '</th>' +
          '<th></th>' +
          '</tr></thead><tbody>' +
          provProfiles.slice(0, 16).map(function (pr) {
            var pCtx = fmtShortCtx(pr.contextWindowTokens) || '—';
            var pp = pr.pricing;
            var pSym = (pp && pp.currency === 'CNY') ? '¥' : '$';
            var pInOut = pp ? ((pp.input === 0 && pp.output === 0) ? t('免费', 'Free') : (pSym + fmtPriceNum(pp.input) + ' / ' + pSym + fmtPriceNum(pp.output))) : '—';
            var pCR = (pp && pp.cacheRead != null) ? (pSym + fmtPriceNum(pp.cacheRead)) : '—';
            var pSrc = pp ? priceSourceLabel(pp.source) : '';
            return (
              '<tr>' +
              '<td class="mono" style="max-width:200px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="' + esc(pr.model) + '">' + esc(pr.model) + '</td>' +
              '<td><button type="button" class="route-tune-pill" data-quick-tune-profile="' + esc(pr.id) + '">' + esc(pCtx) + '</button></td>' +
              '<td class="mono">' + esc(pInOut) + '</td>' +
              '<td class="mono" style="color:var(--text-muted)">' + esc(pCR) + '</td>' +
              '<td>' + (pSrc ? '<span class="badge">' + esc(pSrc) + '</span>' : '—') + '</td>' +
              '<td style="text-align:right"><button type="button" class="btn btn-ghost btn-xs" data-quick-tune-profile="' + esc(pr.id) + '">' + esc(t('编辑', 'Edit')) + '</button></td>' +
              '</tr>'
            );
          }).join('') +
          '</tbody></table></div>'
        : '') +
      '</div>' +
      '</div>' +
      '</div>' +
      '</div>'
    );
  }

  function renderModelsProviderListHtml(cfg, defRoute) {
    var providers = (cfg && cfg.providers) || [];
    var profiles = (cfg && cfg.profiles) || [];
    var syncedMap = state.syncedCatalogs || (state.modelResp && state.modelResp.syncedCatalogs) || {};
    var mc = state.mediaConfig || {};
    var mq = (state.modelsSearch || '').trim().toLowerCase();

    var cardsHtml = providers.map(function (p) {
      var provProfiles = profiles.filter(function (pr) { return pr.providerId === p.id; });
      var catEntry = syncedMap[p.id] || { models: [], syncedAtMs: 0, source: 'fallback' };
      var allCatModels = Array.isArray(catEntry.models) ? catEntry.models : [];

      if (mq) {
        var hay = (String(p.name || '') + ' ' + String(p.baseUrl || '')).toLowerCase();
        var matchProf = provProfiles.some(function (pr) {
          return (String(pr.name || '') + ' ' + String(pr.model || '')).toLowerCase().indexOf(mq) !== -1;
        });
        var matchCat = allCatModels.some(function (m) {
          return (String(m.id || '') + ' ' + String(m.displayName || '')).toLowerCase().indexOf(mq) !== -1;
        });
        if (hay.indexOf(mq) === -1 && !matchProf && !matchCat) return '';
      }

      var isDemo = p.baseUrl === 'demo://local';
      var isOAuth = p.authType === 'oauth';
      var isDefProv = Boolean(defRoute && provProfiles.some(function (pr) { return pr.id === defRoute.profileId; }));
      var bKey = resolveModelBrandKey(p.name, p.baseUrl, p.oauthProviderId || '');
      var customSvg = findPluginCustomSvg(p.id, p.oauthProviderId || '');

      var statusDot = isDemo
        ? '<span class="badge badge-info">Demo</span>'
        : isOAuth
          ? ((p.oauthStatus === 'expired' || p.oauthStatus === 'error')
              ? '<span class="badge badge-warning">' + esc(t('需重连', 'Expired')) + '</span>'
              : '<span class="mq-dot-on" title="OAuth connected"></span>')
          : (p.hasApiKey ? '<span class="mq-dot-on" title="Key ready"></span>' : '<span class="badge badge-warning">' + esc(t('未设 Key', 'No Key')) + '</span>');

      var capPills = '';
      if (isDefProv) capPills += '<span class="mq-prov-bound-pill">&#9733; ' + esc(t('默认对话', 'Chat')) + '</span>';
      if (mc.imageGen && mc.imageGen.enabled !== false && mc.imageGen.providerId === p.id) capPills += '<span class="mq-prov-bound-pill">' + esc(t('图像', 'Image')) + '</span>';
      if (mc.videoGen && mc.videoGen.enabled !== false && mc.videoGen.providerId === p.id) capPills += '<span class="mq-prov-bound-pill">' + esc(t('视频', 'Video')) + '</span>';
      if (mc.stt && mc.stt.enabled !== false && mc.stt.providerId === p.id) capPills += '<span class="mq-prov-bound-pill">STT</span>';
      if (mc.tts && mc.tts.enabled !== false && mc.tts.providerId === p.id) capPills += '<span class="mq-prov-bound-pill">TTS</span>';
      if (mc.realtimeVoice && mc.realtimeVoice.enabled !== false && mc.realtimeVoice.providerId === p.id) capPills += '<span class="mq-prov-bound-pill">Realtime</span>';

      return (
        '<div class="mq-connected-card" role="button" tabindex="0" data-open-provider-detail="' + esc(p.id) + '">' +
        '<div class="mq-connected-head">' +
        renderProviderIcon(p.iconKey || bKey, 19, p.iconDataUrl || customSvg) +
        '<span class="mq-connected-name">' + esc(p.name) + '</span>' +
        (p.enabled === false ? '<span class="badge badge-warning">' + esc(t('已停用', 'Off')) + '</span>' : statusDot) +
        '<span class="spacer"></span>' +
        '<button type="button" class="btn btn-secondary btn-xs" style="height:22px;padding:0 8px;font-size:11px" data-sync-provider-card="' + esc(p.id) + '">' + esc(t('同步', 'Sync')) + '</button>' +
        '</div>' +
        '<div class="mq-connected-url">' + esc(p.baseUrl) + '</div>' +
        '<div class="mq-connected-meta">' +
        '<span class="badge">' + esc(p.apiFormat) + '</span>' +
        '<span>' + esc(provProfiles.length + t(' 个已启用', ' active')) + (allCatModels.length ? (' · ' + allCatModels.length + t(' 上游', ' upstream')) : '') + '</span>' +
        capPills +
        '</div>' +
        '</div>'
      );
    }).join('');

    return (
      '<div class="mq-sub-panel">' +
      '<div class="mq-section-header" style="flex-wrap:wrap;gap:8px;margin-bottom:10px">' +
      '<div class="mq-section-title-inline"><strong>' + esc(t('已接入的服务商', 'Connected Providers')) + '</strong><span class="badge badge-info">' + providers.length + '</span><span class="mq-sub-hint">' + esc(t('点击卡片查看详情、模型列表与同步上游', 'Click a card for full config, models & upstream sync')) + '</span></div>' +
      '<div class="row" style="gap:6px">' +
      '<input class="input" id="modelsSearchInput" style="width:205px;height:26px;font-size:11.5px;border-radius:7px;padding:0 9px" value="' + esc(state.modelsSearch || '') + '" placeholder="' + esc(t('搜索已接入服务商或模型 ID...', 'Search providers or models...')) + '" />' +
      '<button type="button" class="btn btn-secondary btn-xs" id="addProviderInlineBtn">+ ' + esc(t('添加服务商', 'Add Provider')) + '</button>' +
      '</div>' +
      '</div>' +
      '<div class="mq-connected-grid">' +
      (cardsHtml || '<div style="grid-column:1/-1;color:var(--text-muted);font-size:12.5px;padding:8px 0">' + esc(t('没有匹配的服务商或模型', 'No matching providers or models')) + '</div>') +
      '</div>' +
      '</div>'
    );
  }

  function openProviderDetailModal(providerId) {
    var cfg = state.modelResp && state.modelResp.config;
    if (!cfg) return;
    var p = (cfg.providers || []).find(function (x) { return x.id === providerId; });
    if (!p) return;
    state.activeProviderDetailId = providerId;
    var defRoute = cfg.defaultRoute || { profileId: '', effort: 'default', fallbacks: [] };
    var bKey = resolveModelBrandKey(p.name, p.baseUrl, p.oauthProviderId || '');
    var customSvg = findPluginCustomSvg(p.id, p.oauthProviderId || '');
    var siteUrl = resolveProviderWebsite(p);
    var siteHost = '';
    if (siteUrl) {
      try { siteHost = new URL(siteUrl).hostname.replace(/^www\\./, ''); } catch (e) {}
    }
    var titleHtml =
      '<div class="row" style="gap:9px;align-items:center;flex:1">' +
      renderProviderIcon(p.iconKey || bKey, 20, p.iconDataUrl || customSvg) +
      '<strong style="font-size:15.5px">' + esc(p.name) + '</strong>' +
      '<span class="spacer"></span>' +
      (siteUrl ? '<a class="mq-ext-link" href="' + esc(siteUrl) + '" target="_blank" rel="noopener">' + esc(siteHost || t('官网', 'Site')) + ' &#8599;</a>' : '') +
      '<label class="switch" title="' + esc(t('启用/停用该服务商', 'Enable/disable provider')) + '"><input type="checkbox" id="pdmEnabledSwitch"' + (p.enabled !== false ? ' checked' : '') + ' /><span class="switch-track"></span></label>' +
      '</div>';

    var body =
      '<div id="providerDetailModalContent">' +
      renderSingleProviderDetailHtml(p, cfg, defRoute) +
      '</div>' +
      '<div class="row" style="justify-content:space-between;margin-top:14px;padding-top:12px;border-top:1px solid var(--border-subtle);flex-wrap:wrap;gap:8px">' +
      '<div class="row" style="gap:10px">' +
      ((cfg.providers || []).length > 1 ? '<button type="button" class="btn btn-ghost btn-xs" style="color:var(--danger)" id="pdmDeleteBtn">' + esc(t('移除', 'Remove')) + '</button>' : '') +
      '<button type="button" class="btn btn-ghost btn-xs" id="pdmAddAnotherBtn">' + esc(t('再添加一个 ' + p.name, 'Add another ' + p.name)) + '</button>' +
      '<button type="button" class="btn btn-ghost btn-xs" id="pdmDuplicateBtn">' + esc(t('复制', 'Duplicate')) + '</button>' +
      '</div>' +
      '<div class="row" style="gap:8px">' +
      '<button type="button" class="btn btn-secondary btn-sm" id="pdmCloseBtn">' + esc(t('关闭', 'Close')) + '</button>' +
      '<button type="button" class="btn btn-sm" id="pdmSaveAdvBtn">' + esc(t('保存', 'Save')) + '</button>' +
      '</div>' +
      '</div>';

    openModal(p.name, body, function (close) {
      var origClose = close;
      var wrappedClose = function () {
        state.activeProviderDetailId = null;
        origClose();
      };
      var closeBtn = document.getElementById('modalCloseBtn');
      if (closeBtn) closeBtn.onclick = wrappedClose;
      var backdrop = document.getElementById('modalBackdrop');
      bindModalBackdropClose(backdrop, wrappedClose);
      var pdmClose = document.getElementById('pdmCloseBtn');
      if (pdmClose) pdmClose.onclick = wrappedClose;
      var pdmSaveAdv = document.getElementById('pdmSaveAdvBtn');
      if (pdmSaveAdv) pdmSaveAdv.onclick = async function () {
        var nextCfg = JSON.parse(JSON.stringify(state.modelResp.config));
        var target = (nextCfg.providers || []).find(function (x) { return x.id === providerId; });
        if (!target) return;
        var enEl = document.getElementById('pdmEnabledSwitch');
        if (enEl) target.enabled = Boolean(enEl.checked);
        var nmEl = document.getElementById('pdmProvName');
        if (nmEl && nmEl.value.trim()) target.name = nmEl.value.trim();
        var fbEl = document.getElementById('pdmFallbackProfile');
        if (fbEl) target.fallbackProfileId = fbEl.value.trim() || '';
        var ovrEl = document.getElementById('pdmOnlyViaRouting');
        if (ovrEl) target.onlyViaRouting = Boolean(ovrEl.checked);
        var fmlEl = document.getElementById('pdmFetchModelsList');
        if (fmlEl) target.fetchModelsList = Boolean(fmlEl.checked);
        var seEl = document.getElementById('pdmStreamEnabled');
        if (seEl) target.streamEnabled = Boolean(seEl.checked);
        var ehEl = document.getElementById('pdmErrorHandling');
        if (ehEl) target.errorHandling = ehEl.value === 'passthrough' ? 'passthrough' : 'host';
        var curEl = document.getElementById('pdmBillingCurrency');
        if (curEl) target.billingCurrency = curEl.value === 'CNY' ? 'CNY' : 'USD';
        var ctxEl = document.getElementById('pdmCtxInput');
        if (ctxEl) {
          var ctxSpec = parsePerModelTokenSpec(ctxEl.value);
          target.defaultContextWindowTokens = ctxSpec.defaultVal || 0;
          target.modelContextWindows = Object.keys(ctxSpec.perModel).length > 0 ? ctxSpec.perModel : null;
          if (Object.keys(ctxSpec.perModel).length > 0 && Array.isArray(nextCfg.profiles)) {
            nextCfg.profiles = nextCfg.profiles.map(function (pr) {
              if (pr.providerId !== providerId) return pr;
              var overrideCtx = ctxSpec.perModel[pr.model];
              if (!overrideCtx || !(overrideCtx > 0)) return pr;
              var nextSum = pr.summaryThresholdTokens && pr.summaryThresholdTokens < overrideCtx
                ? pr.summaryThresholdTokens
                : Math.round(overrideCtx * 0.75);
              return Object.assign({}, pr, { contextWindowTokens: overrideCtx, summaryThresholdTokens: nextSum, contextMode: 'manual' });
            });
          }
        }
        var moEl = document.getElementById('pdmMaxOutInput');
        if (moEl) {
          var moSpec = parseMaxOutputSpec(moEl.value);
          target.defaultMaxOutputTokens = moSpec.defaultMax || 0;
          target.modelMaxOutputTokens = Object.keys(moSpec.perModel).length > 0 ? moSpec.perModel : null;
        }
        var miEl = document.getElementById('pdmMaxImgInput');
        if (miEl) {
          var miSpec = parsePerModelIntSpec(miEl.value);
          target.defaultMaxImagesPerRequest = miSpec.defaultVal || 0;
          target.modelMaxImagesPerRequest = Object.keys(miSpec.perModel).length > 0 ? miSpec.perModel : null;
        }
        var stEl = document.getElementById('pdmSummaryThreshInput');
        if (stEl) {
          var stSpec = parsePerModelTokenSpec(stEl.value);
          target.defaultSummaryThresholdTokens = stSpec.defaultVal || 0;
          target.modelSummaryThresholds = Object.keys(stSpec.perModel).length > 0 ? stSpec.perModel : null;
        }
        var hdrEl = document.getElementById('pdmAdvHeaders');
        if (hdrEl) {
          var parsedHdrs = parseProviderHeadersText(hdrEl.value);
          target.headers = Object.keys(parsedHdrs).length > 0 ? parsedHdrs : null;
        }
        var tmoEl = document.getElementById('pdmAdvTimeoutSec');
        if (tmoEl) {
          var tSec = Number(tmoEl.value || 0);
          target.timeoutMs = tSec > 0 ? Math.round(tSec * 1000) : 0;
        }
        var webEl = document.getElementById('pdmAdvWebsiteUrl');
        if (webEl && webEl.value.trim()) target.websiteUrl = webEl.value.trim();
        var epMap = {
          openai: 'pdmEpOpenai',
          'openai-responses': 'pdmEpResponses',
          anthropic: 'pdmEpAnthropic',
          decision: 'pdmEpDecision',
          image: 'pdmEpImage',
          video: 'pdmEpVideo',
          stt: 'pdmEpStt',
          tts: 'pdmEpTts'
        };
        if (document.getElementById('pdmEpOpenai')) {
          var nextEps = {};
          Object.keys(epMap).forEach(function (ek) {
            var inp = document.getElementById(epMap[ek]);
            if (inp && inp.value.trim()) nextEps[ek] = inp.value.trim();
          });
          target.extraEndpoints = Object.keys(nextEps).length > 0 ? nextEps : null;
        }
        try {
          var prevCatalogs = state.syncedCatalogs;
          var saveRes = await api('/model?omitCatalog=1', { method: 'PUT', body: JSON.stringify(nextCfg) });
          if (saveRes && !saveRes.syncedCatalogs && prevCatalogs) saveRes.syncedCatalogs = prevCatalogs;
          state.modelResp = saveRes;
          if (saveRes && saveRes.syncedCatalogs) state.syncedCatalogs = saveRes.syncedCatalogs;
          toast(t('服务商设置已保存', 'Provider settings saved'), 'success');
          refreshProviderDetailModal(providerId, saveCfg);
        } catch (err) {
          toast((err && err.message) || t('保存失败', 'Save failed'), 'danger');
        }
      };
      var pdmEdit = document.getElementById('pdmEditBtn');
      if (pdmEdit) pdmEdit.onclick = function () {
        var latestProv = (state.modelResp && state.modelResp.config && state.modelResp.config.providers || []).find(function (x) { return x.id === providerId; });
        openProviderModal(latestProv || p);
      };
      var pdmAddAnother = document.getElementById('pdmAddAnotherBtn');
      if (pdmAddAnother) pdmAddAnother.onclick = function () {
        var matchedPreset = findCommonOrPluginPreset(isUiOpenRouterProvider(p) ? 'openrouter-free' : p.id.replace(/^prov-/, ''));
        if (matchedPreset) {
          openQuickConnectModal(Object.assign({}, matchedPreset, { id: matchedPreset.id }));
        } else {
          openProviderModal(null);
        }
      };
      var pdmDup = document.getElementById('pdmDuplicateBtn');
      if (pdmDup) pdmDup.onclick = async function () {
        var nextCfg = JSON.parse(JSON.stringify(state.modelResp.config));
        var src = (nextCfg.providers || []).find(function (x) { return x.id === providerId; });
        if (!src) return;
        var newId = src.id + '-copy-' + Date.now().toString(36).slice(-4);
        var cloned = Object.assign({}, src, { id: newId, name: src.name + ' (Copy)' });
        delete cloned.apiKeys;
        nextCfg.providers.push(cloned);
        var srcProfs = (nextCfg.profiles || []).filter(function (pr) { return pr.providerId === providerId; }).slice(0, 4);
        srcProfs.forEach(function (pr, idx) {
          nextCfg.profiles.push(Object.assign({}, pr, { id: 'prof-' + newId + '-' + idx, providerId: newId, name: cloned.name + ' · ' + pr.model }));
        });
        try {
          var prevCatalogs = state.syncedCatalogs;
          var dupRes = await api('/model?omitCatalog=1', { method: 'PUT', body: JSON.stringify(nextCfg) });
          if (dupRes && !dupRes.syncedCatalogs && prevCatalogs) dupRes.syncedCatalogs = prevCatalogs;
          state.modelResp = dupRes;
          if (dupRes && dupRes.syncedCatalogs) state.syncedCatalogs = dupRes.syncedCatalogs;
          toast(t('已复制服务商: ', 'Duplicated: ') + cloned.name, 'success');
          openProviderDetailModal(newId);
        } catch (err) { toast((err && err.message) || t('复制失败', 'Duplicate failed'), 'danger'); }
      };
      var pdmDel = document.getElementById('pdmDeleteBtn');
      if (pdmDel) pdmDel.onclick = function () {
        confirmModal({
          title: t('删除模型服务商', 'Delete Provider'),
          message: t('确定删除服务商「' + (p.name || providerId) + '」及其下所有模型档案吗？', 'Delete provider "' + (p.name || providerId) + '" and all of its model profiles?'),
          confirmLabel: t('删除', 'Delete'),
          cancelLabel: t('取消', 'Cancel'),
          danger: true,
          onConfirm: async function () {
            var nextCfg = JSON.parse(JSON.stringify(state.modelResp.config));
            nextCfg.providers = nextCfg.providers.filter(function (x) { return x.id !== providerId; });
            nextCfg.profiles = nextCfg.profiles.filter(function (pr) { return pr.providerId !== providerId; });
            if (nextCfg.profiles.length === 0) return toast(t('至少保留一个模型档案', 'Keep at least one profile'), 'danger');
            pruneRemovedProfilesFromRoutes(nextCfg);
            var prevCatalogs = state.syncedCatalogs;
            var delRes = await api('/model?omitCatalog=1', { method: 'PUT', body: JSON.stringify(nextCfg) });
            if (delRes && !delRes.syncedCatalogs && prevCatalogs) delRes.syncedCatalogs = prevCatalogs;
            state.modelResp = delRes;
            state.activeProviderDetailId = null;
            toast(t('服务商已删除', 'Provider deleted'), 'info');
            origClose();
            render();
          }
        });
      };

      var contentEl = document.getElementById('providerDetailModalContent');
      var pendingQueueItem = null;
      var savingInFlight = false;
      var flushSaveQueue = async function () {
        if (savingInFlight || !pendingQueueItem) return;
        savingInFlight = true;
        var lastRefreshMode = 'full';
        try {
          while (pendingQueueItem) {
            var reqItem = pendingQueueItem;
            pendingQueueItem = null;
            lastRefreshMode = reqItem.refreshMode || 'full';
            try {
              var prevCatalogs = state.syncedCatalogs;
              var res = await api('/model?omitCatalog=1', { method: 'PUT', body: JSON.stringify(reqItem.cfg) });
              if (res && !res.syncedCatalogs && prevCatalogs) res.syncedCatalogs = prevCatalogs;
              if (!pendingQueueItem) {
                state.modelResp = res;
              } else if (res && res.pricingCatalogMeta && state.modelResp) {
                state.modelResp.pricingCatalogMeta = res.pricingCatalogMeta;
              }
              if (res && res.syncedCatalogs) state.syncedCatalogs = res.syncedCatalogs;
              if (reqItem.toastMsg !== false) {
                toast(typeof reqItem.toastMsg === 'string' && reqItem.toastMsg ? reqItem.toastMsg : t('模型与路由配置已应用', 'Model routing applied'), 'success');
              }
              if (!pendingQueueItem && state.activeProviderDetailId === providerId) {
                if (reqItem.refreshMode === 'accounts') {
                  refreshProviderAccountsSlot(providerId);
                } else if (reqItem.refreshMode === 'models') {
                  refreshProviderModelsSlot(providerId);
                } else {
                  refreshProviderDetailModal(providerId, saveCfg);
                }
              }
            } catch (err) {
              if (reqItem.rollbackCfg && state.modelResp) {
                state.modelResp.config = reqItem.rollbackCfg;
                if (state.activeProviderDetailId === providerId) {
                  if (reqItem.refreshMode === 'models') refreshProviderModelsSlot(providerId);
                  else if (reqItem.refreshMode === 'accounts') refreshProviderAccountsSlot(providerId);
                  else refreshProviderDetailModal(providerId, saveCfg);
                }
              }
              toast((err && err.message) || t('保存失败', 'Save failed'), 'danger');
            }
          }
        } finally {
          savingInFlight = false;
        }
        var bgCfg = state.modelResp && state.modelResp.config;
        if (bgCfg && (lastRefreshMode === 'models' || lastRefreshMode === 'accounts')) {
          var bgDef = bgCfg.defaultRoute || { profileId: '', effort: 'default', fallbacks: [] };
          renderPartial('modelsProviderList', renderModelsProviderListHtml(bgCfg, bgDef), function () {
            bindConnectedProviderCardEvents(saveCfg);
          });
        }
      };

      var saveCfg = async function (nextCfg, toastMsg, opts) {
        var o = opts || {};
        var rollbackCfg = null;
        if (o.optimistic && state.modelResp && state.modelResp.config) {
          rollbackCfg = state.modelResp.config;
          state.modelResp.config = nextCfg;
          if (o.refreshMode === 'models') refreshProviderModelsSlot(providerId);
          else if (o.refreshMode === 'accounts') refreshProviderAccountsSlot(providerId);
        }
        pendingQueueItem = {
          cfg: nextCfg,
          toastMsg: toastMsg,
          refreshMode: o.refreshMode || 'full',
          rollbackCfg: rollbackCfg
        };
        await flushSaveQueue();
      };

      if (contentEl) {
        bindModelsProviderListEvents(saveCfg, contentEl);
      }
    }, { wide: true, titleHtml: titleHtml });
  }

  function refreshProviderDetailModal(providerId, saveCfg, opts) {
    var contentEl = document.getElementById('providerDetailModalContent');
    var cfg = state.modelResp && state.modelResp.config;
    if (!cfg) return;
    var defRoute = cfg.defaultRoute || { profileId: '', effort: 'default', fallbacks: [] };
    if (contentEl && providerId) {
      var p = (cfg.providers || []).find(function (x) { return x.id === providerId; });
      if (p) {
        var modalCardEl = contentEl.closest ? contentEl.closest('.modal-card') : null;
        var prevScrollTop = modalCardEl ? modalCardEl.scrollTop : 0;
        contentEl.innerHTML = renderSingleProviderDetailHtml(p, cfg, defRoute);
        enhanceCustomSelects(contentEl);
        bindModelsProviderListEvents(saveCfg, contentEl);
        if (modalCardEl) modalCardEl.scrollTop = prevScrollTop;
      }
      if (!(opts && opts.syncList === false)) {
        renderPartial('modelsProviderList', renderModelsProviderListHtml(cfg, defRoute), function () {
          bindConnectedProviderCardEvents(saveCfg);
        });
      }
    } else {
      render();
    }
  }

  function renderModelsPage() {
    var resp = state.modelResp;
    if (!resp || !resp.config) {
      return '<section data-page="models"><h1 class="page-title">' + esc(t('模型配置', 'Models & Routing')) + '</h1><div class="card">' + esc(t('加载中...', 'Loading...')) + '</div></section>';
    }
    if (state.modelsSubTab === 'presets') {
      state.modelsSubTab = 'providers';
      state.commonProvCat = 'free_local';
    }
    if (!state.modelsSubTab) state.modelsSubTab = 'providers';
    var cfg = resp.config;
    var providers = cfg.providers || [];
    var profiles = cfg.profiles || [];
    var defRoute = cfg.defaultRoute || { profileId: (profiles[0] && profiles[0].id) || '', effort: 'default', fallbacks: [] };
    var scRoutes = cfg.scenarioRoutes || {};
    var botRoutes = cfg.botRoutes || {};
    var defProfile = profiles.find(function (pr) { return pr.id === defRoute.profileId; }) || profiles[0] || null;
    var defProvider = defProfile ? providers.find(function (p) { return p.id === defProfile.providerId; }) : null;
    var defTest = defProfile ? state.profileTestResults[defProfile.id] : null;
    var overrideCount = SCENARIOS.filter(function (sc) { return Boolean(scRoutes[sc.key] && scRoutes[sc.key].profileId); }).length;
    var fbCount = (defRoute.fallbacks || []).length;

    var customBotOverrideCount = Object.keys(botRoutes).filter(function (bid) {
      var br = botRoutes[bid];
      if (!br || !br.profileId) return false;
      return br.profileId !== defRoute.profileId || (br.effort || 'default') !== (defRoute.effort || 'default');
    }).length;
    var heroEffortChoices = getProfileEfforts(defProfile, defRoute.effort);
    var effortPillsHtml = heroEffortChoices.map(function (ef) {
      var isAct = (defRoute.effort || 'default') === ef;
      return '<button type="button" class="effort-pill' + (isAct ? ' active' : '') + '" data-hero-effort="' + esc(ef) + '">' + esc(effortLabel(ef)) + '</button>';
    }).join('');

    var heroTestHtml = '';
    if (defTest) {
      heroTestHtml = defTest.ok
        ? '<div style="margin-top:10px;padding:8px 12px;border-radius:10px;background:var(--success-bg);font-size:12.5px;display:flex;align-items:center;gap:8px"><span class="badge badge-success">' + esc(String(defTest.latencyMs || 0)) + 'ms</span><span style="color:var(--text-primary)">' + esc(String(defTest.replyPreview || defTest.reply || 'OK').slice(0, 96)) + '</span></div>'
        : '<div style="margin-top:10px;padding:8px 12px;border-radius:10px;background:var(--danger-bg);font-size:12.5px;display:flex;align-items:center;gap:8px"><span class="badge badge-danger">' + esc(t('测试失败', 'Failed')) + '</span><span style="color:var(--danger)">' + esc(defTest.error || defTest.message || 'Error') + '</span></div>';
    }

    var heroBrandKey = resolveProfileBrandKey(defProfile, defProvider);
    var heroCtxLabel = (defProfile && defProfile.contextWindowTokens) ? fmtShortCtx(defProfile.contextWindowTokens) : t('未设置', 'Unset');
    var heroSumLabel = (defProfile && defProfile.summaryThresholdTokens) ? fmtShortCtx(defProfile.summaryThresholdTokens) : '';
    var heroPriceObj = defProfile ? defProfile.pricing : null;
    var heroPriceStr = heroPriceObj ? fmtPriceShort(heroPriceObj) : t('定价未设', 'No price');
    var heroPriceSrc = heroPriceObj ? priceSourceLabel(heroPriceObj.source) : '';
    var heroIsFree = Boolean(heroPriceObj && Number(heroPriceObj.input) === 0 && Number(heroPriceObj.output) === 0);
    var heroQuickTab = defProfile ? (state.heroQuickEditTab || null) : null;

    var heroMetaPillsHtml = defProfile
      ? '<div class="hero-meta-pills">' +
        '<button type="button" class="hero-meta-pill' + (heroQuickTab === 'ctx' ? ' active' : '') + '" id="heroQuickCtxBtn" title="' + esc(t('快速修改当前使用模型的上下文窗口与压缩阈值', 'Quickly customize active model context window')) + '">' +
        '<span>' + esc(t('上下文 ', 'Ctx ')) + '<strong>' + esc(heroCtxLabel) + '</strong>' + (heroSumLabel ? (' · ' + esc(t('压缩 ', 'Compact ')) + esc(heroSumLabel)) : '') + '</span>' +
        '<span class="pill-src">' + esc(t('调整', 'Edit')) + '</span>' +
        '</button>' +
        '<button type="button" class="hero-meta-pill' + (heroIsFree ? ' is-free' : '') + (heroQuickTab === 'price' ? ' active' : '') + '" id="heroQuickPriceBtn" title="' + esc(heroPriceObj ? fmtPriceTooltip(heroPriceObj) : t('设置或同步每百万 Token 价格', 'Set or sync price per 1M tokens')) + '">' +
        '<span class="mono">' + esc(heroPriceStr) + (heroIsFree ? '' : ' /1M') + '</span>' +
        (heroPriceSrc ? '<span class="pill-src">' + esc(heroPriceSrc) + '</span>' : '') +
        '</button>' +
        '</div>'
      : '';

    var heroQuickEditorHtml = '';
    if (defProfile && heroQuickTab) {
      var curCtxTok = Number(defProfile.contextWindowTokens || 0);
      var curSumTok = Number(defProfile.summaryThresholdTokens || 0);
      var curCtxShort = curCtxTok ? (curCtxTok >= 1000000 && curCtxTok % 1000000 === 0 ? ((curCtxTok / 1000000) + 'm') : (curCtxTok % 1024 === 0 ? (Math.round(curCtxTok / 1024) + 'k') : String(curCtxTok))) : '';
      var curSumShort = curSumTok ? (curSumTok >= 1000000 && curSumTok % 1000000 === 0 ? ((curSumTok / 1000000) + 'm') : (curSumTok % 1024 === 0 ? (Math.round(curSumTok / 1024) + 'k') : String(curSumTok))) : '';
      var refHint = state.heroRefLookup && state.heroRefLookup.model === defProfile.model ? state.heroRefLookup : null;
      var refHintHtml = '';
      if (refHint && refHint.contextWindowTokens) {
        refHintHtml = '<button type="button" class="btn btn-ghost btn-xs" id="heroApplyRefCtxBtn">' + esc(t('采用参考: ', 'Use ref: ') + fmtShortCtx(refHint.contextWindowTokens) + (refHint.source ? (' (' + refHint.source + ')') : '')) + '</button>';
      }
      var ctxPresetHtml = [64000, 128000, 200000, 256000, 400000, 512000, 1000000, 2000000].map(function (cv) {
        var lbl = cv >= 1000000 ? ((cv / 1000000) + 'M') : (Math.round(cv / 1000) + 'K');
        var isAct = curCtxTok === cv || (cv === 1000000 && curCtxTok >= 1000000 && curCtxTok <= 1050000);
        return '<button type="button" class="mq-ctx-pill' + (isAct ? ' active' : '') + '" data-hero-ctx-preset="' + cv + '">' + lbl + '</button>';
      }).join('');
      var pCur = heroPriceObj || { input: 0, output: 0, currency: 'USD', source: '' };

      heroQuickEditorHtml =
        '<div class="hero-quick-editor" id="heroQuickEditor">' +
        '<div class="row" style="justify-content:space-between;align-items:center;margin-bottom:10px;gap:8px;flex-wrap:wrap">' +
        '<div class="hero-quick-tabs">' +
        '<button type="button" class="hero-quick-tab' + (heroQuickTab === 'ctx' ? ' active' : '') + '" data-hero-quick-tab="ctx">' + esc(t('上下文与压缩', 'Context & Compaction')) + '</button>' +
        '<button type="button" class="hero-quick-tab' + (heroQuickTab === 'price' ? ' active' : '') + '" data-hero-quick-tab="price">' + esc(t('模型价格 ($/1M)', 'Pricing ($/1M)')) + '</button>' +
        '</div>' +
        '<button type="button" class="btn btn-ghost btn-xs" id="heroQuickCloseBtn">' + esc(t('收起', 'Close')) + '</button>' +
        '</div>' +
        (heroQuickTab === 'ctx'
          ? '<div style="display:flex;flex-direction:column;gap:8px">' +
            '<div class="mq-ctx-pills">' + ctxPresetHtml + refHintHtml + '</div>' +
            '<div class="row" style="gap:8px;flex-wrap:wrap;align-items:flex-end">' +
            '<div class="field-group" style="margin:0;width:160px"><label class="field-label">' + esc(t('上下文窗口', 'Context Window')) + '</label><input class="input mono" id="heroCtxInput" style="height:32px;font-size:12.5px" placeholder="1m / 200k / 128000" value="' + esc(curCtxShort) + '" /></div>' +
            '<div class="field-group" style="margin:0;width:160px"><label class="field-label">' + esc(t('自动压缩阈值', 'Compaction Threshold')) + '</label><input class="input mono" id="heroSumInput" style="height:32px;font-size:12.5px" placeholder="400k / 75%" value="' + esc(curSumShort) + '" /></div>' +
            '<button type="button" class="btn btn-sm" id="heroSaveCtxBtn" style="height:32px">' + esc(t('保存生效', 'Save & Apply')) + '</button>' +
            '</div>' +
            '<div style="font-size:11px;color:var(--text-muted)">' + esc(t('支持简写（如 128k、200k、1m）或精确 token 数；仅修改当前主模型，不会被备用模型压低。', 'Supports shorthand (128k, 200k, 1m) or exact tokens; updates only this model without being clamped by fallbacks.')) + '</div>' +
            '</div>'
          : '<div style="display:flex;flex-direction:column;gap:8px">' +
            '<div class="row" style="gap:8px;flex-wrap:wrap;align-items:flex-end">' +
            '<div class="field-group" style="margin:0;width:118px"><label class="field-label">' + esc(t('输入 $/1M', 'Input $/1M')) + '</label><input class="input mono" id="heroPriceIn" type="number" step="any" min="0" style="height:32px;font-size:12.5px" value="' + esc(String(pCur.input != null ? pCur.input : '')) + '" /></div>' +
            '<div class="field-group" style="margin:0;width:118px"><label class="field-label">' + esc(t('输出 $/1M', 'Output $/1M')) + '</label><input class="input mono" id="heroPriceOut" type="number" step="any" min="0" style="height:32px;font-size:12.5px" value="' + esc(String(pCur.output != null ? pCur.output : '')) + '" /></div>' +
            '<div class="field-group" style="margin:0;width:118px"><label class="field-label">' + esc(t('缓存读 $/1M', 'Cache R $/1M')) + '</label><input class="input mono" id="heroPriceCR" type="number" step="any" min="0" style="height:32px;font-size:12.5px" value="' + esc(pCur.cacheRead != null ? String(pCur.cacheRead) : '') + '" /></div>' +
            '<div class="field-group" style="margin:0;width:118px"><label class="field-label">' + esc(t('缓存写 $/1M', 'Cache W $/1M')) + '</label><input class="input mono" id="heroPriceCW" type="number" step="any" min="0" style="height:32px;font-size:12.5px" value="' + esc(pCur.cacheWrite != null ? String(pCur.cacheWrite) : '') + '" /></div>' +
            '<button type="button" class="btn btn-sm" id="heroSavePriceBtn" style="height:32px">' + esc(t('保存价格', 'Save Price')) + '</button>' +
            '<button type="button" class="btn btn-secondary btn-sm" id="heroResetPriceBtn" style="height:32px">' + esc(t('恢复参考价', 'Reset Ref')) + '</button>' +
            '</div>' +
            '<div style="font-size:11px;color:var(--text-muted)">' + esc(t('默认优先使用 OpenRouter / models.dev（Magpie 同源）与内置参考价；保存自定义值后立即写入用量报表。', 'Defaults use OpenRouter / models.dev (Magpie source) and builtin presets; custom prices apply immediately to usage reports.')) + '</div>' +
            '</div>') +
        '</div>';
    }

    var heroHtml =
      '<div class="model-hero">' +
      '<div class="row" style="justify-content:space-between;align-items:center;gap:14px">' +
      '<div class="row" style="gap:12px;min-width:0;flex:1">' +
      renderBrandLogoTile(heroBrandKey, defProvider ? defProvider.name : (defProfile ? defProfile.name : 'AI'), 'lg') +
      '<div style="min-width:0;flex:1">' +
      '<div class="row" style="gap:6px"><span style="font-size:12px;color:var(--text-muted);font-weight:600">' + esc(t('当前默认主模型', 'Active Primary Model')) + '</span>' +
      (defProfile ? '<span class="badge badge-success">' + esc(t('已就绪', 'Active')) + '</span>' : '<span class="badge badge-warning">' + esc(t('未指定', 'Unset')) + '</span>') +
      (fbCount > 0 ? '<span class="badge">' + fbCount + esc(t(' 个备用', ' fallback')) + '</span>' : '') +
      (customBotOverrideCount > 0 ? '<button type="button" class="badge badge-info" style="border:none;cursor:pointer" data-models-subtab="routing" title="' + esc(t('查看单 Bot 专属路由覆盖', 'View per-Bot route overrides')) + '">' + esc(customBotOverrideCount + t(' 个 Bot 已独立配置', ' Bot(s) customized')) + '</button>' : '') +
      '</div>' +
      '<div class="row" style="gap:6px;margin-top:3px">' +
      '<button type="button" class="mp-hero-switch" id="heroModelPickerBtn" title="' + esc(t('点击切换默认模型', 'Click to switch default model')) + '">' +
      '<strong style="font-size:15.5px">' + esc(defProfile ? defProfile.name : t('尚未配置模型', 'None selected')) + '</strong>' +
      (defProfile ? '<span class="badge mono">' + esc(defProfile.model) + '</span>' : '') +
      CHEV_DOWN_SVG +
      '</button>' +
      '</div>' +
      '<div style="font-size:12px;color:var(--text-secondary);margin-top:2px">' + esc(defProvider ? (defProvider.name + ' · ' + defProvider.apiFormat) : (profiles.length + t(' 个可用档案', ' profiles'))) + '</div>' +
      heroMetaPillsHtml +
      '</div>' +
      '</div>' +
      '<div class="row" style="gap:8px;flex-wrap:wrap;justify-content:flex-end">' +
      '<div class="effort-pills" style="flex-wrap:wrap;max-width:100%" title="' + esc(t('推理强度', 'Reasoning effort')) + '">' + effortPillsHtml + '</div>' +
      (defProfile ? '<button type="button" class="btn btn-secondary btn-sm" id="testDefaultModelBtn">' + esc(t('测试', 'Test')) + '</button>' : '') +
      '</div>' +
      '</div>' +
      heroQuickEditorHtml +
      heroTestHtml +
      '</div>';

    var subTabsHtml =
      '<div class="subtab-bar">' +
      '<button type="button" class="subtab-btn' + (state.modelsSubTab === 'providers' ? ' active' : '') + '" data-models-subtab="providers">' + esc(t('服务商与 OAuth', 'Providers & OAuth')) + '<span class="subtab-count">' + providers.length + ' / ' + profiles.length + '</span></button>' +
      '<button type="button" class="subtab-btn' + (state.modelsSubTab === 'routing' ? ' active' : '') + '" data-models-subtab="routing">' + esc(t('路由与备用', 'Routing & Fallbacks')) + '<span class="subtab-count">' + overrideCount + '</span></button>' +
      '<button type="button" class="subtab-btn' + (state.modelsSubTab === 'plugins' ? ' active' : '') + '" data-models-subtab="plugins">' + esc(t('提供商插件', 'Provider Plugins')) + '<span class="subtab-count">' + ((state.installedProviderPlugins || []).length + (state.magpieInstalledPlugins || []).length) + '</span></button>' +
      '</div>';

    var bodyHtml = '';
    if (state.modelsSubTab === 'providers') {
      var oauthCatalog = state.oauthCatalog || [];
      var oauthAccounts = state.oauthAccounts || [];
      var oauthQuotas = state.oauthQuotas || [];
      var subCatalog = (state.subscriptionCatalog && state.subscriptionCatalog.length > 0) ? state.subscriptionCatalog : oauthCatalog;

      var quotaCardsHtml = oauthQuotas.length > 0
        ? '<div class="magpie-quota-grid">' + oauthQuotas.map(renderMagpieQuotaCardHtml).join('') + '</div>'
        : '';

      var oauthPanelHtml =
        '<div id="oauthOnboardingPanel" style="margin-bottom:14px">' +
        '<div class="mq-section-header">' +
        '<div class="mq-section-title-inline"><strong>' + esc(t('OAuth 订阅与额度', 'OAuth Subscriptions & Quotas')) + '</strong><span class="badge badge-info">' + oauthAccounts.length + esc(t(' 个已连账号', ' connected')) + '</span></div>' +
        '<div class="row" style="gap:6px">' +
        '<button class="btn btn-secondary btn-xs" type="button" id="oauthImportGlobalBtn">' + esc(t('导入 JSON', 'Import JSON')) + '</button>' +
        (oauthAccounts.length > 0 ? '<button class="btn btn-secondary btn-xs" type="button" id="oauthRefreshAllBtn">' + esc(t('刷新', 'Refresh')) + '</button>' : '') +
        '</div>' +
        '</div>' +
        quotaCardsHtml +
        '</div>';

      var subTilesHtml = subCatalog.map(function (tpl) {
        var linkedCount = tpl.connectedCount != null
          ? tpl.connectedCount
          : oauthAccounts.filter(function (a) { return a.oauthProviderId === tpl.oauthProviderId; }).length;
        var iconKey = tpl.iconKey || resolveModelBrandKey(tpl.displayName, tpl.defaultBaseUrl, tpl.oauthProviderId);
        var shortLabel = tpl.shortName || cleanOAuthDisplayName(tpl.displayName, tpl.oauthProviderId);
        var customSvg = tpl.iconSvg || findPluginCustomSvg('', tpl.oauthProviderId);
        var dotHtml = linkedCount > 0
          ? ('<span class="mq-dot-on"></span>' + (linkedCount > 1 ? '<span class="mq-dot-count">' + linkedCount + '</span>' : ''))
          : '';
        var riskHtml = tpl.riskNotice
          ? '<span class="mq-risk-pill"><span class="mq-risk-dot"></span>' + esc(t(tpl.riskNotice, 'Ban risk')) + '</span>'
          : '';
        var tileAttr = tpl.isMagpiePlugin
          ? ('data-magpie-auth-start="' + esc(tpl.magpieProviderId || '') + '" data-magpie-auth-name="' + esc(tpl.displayName || shortLabel) + '"')
          : ('data-oauth-start="' + esc(tpl.oauthProviderId) + '"');
        return (
          '<button type="button" class="mq-sub-tile" ' + tileAttr + ' title="' + esc(tpl.displayName || shortLabel) + '">' +
          renderProviderIcon(iconKey, 17, customSvg) +
          '<span class="mq-sub-tile-name">' + esc(shortLabel) + '</span>' +
          dotHtml +
          riskHtml +
          '</button>'
        );
      }).join('');

      var puzzleSvg = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" style="flex-shrink:0"><path d="M19.439 7.85c-.049.322.059.648.289.878l1.568 1.568c.47.47.706 1.087.706 1.704s-.235 1.233-.706 1.704l-1.611 1.611a.98.98 0 0 1-.837.276c-.47-.07-.802-.48-.968-.925a2.501 2.501 0 1 0-3.214 3.214c.446.166.855.497.925.968a.979.979 0 0 1-.276.837l-1.61 1.61a2.404 2.404 0 0 1-1.705.707 2.402 2.402 0 0 1-1.704-.706l-1.568-1.568a1.026 1.026 0 0 0-.877-.29c-.493.074-.84.504-1.02.968a2.5 2.5 0 1 1-3.237-3.237c.464-.18.894-.527.967-1.02a1.026 1.026 0 0 0-.289-.877l-1.568-1.568A2.402 2.402 0 0 1 1.998 12c0-.617.236-1.234.706-1.704L4.23 8.77c.24-.24.581-.353.917-.303.515.077.877.528 1.073 1.01a2.5 2.5 0 1 0 3.259-3.259c-.482-.196-.933-.558-1.01-1.073-.05-.336.062-.676.303-.917l1.525-1.525A2.402 2.402 0 0 1 12 1.998c.617 0 1.234.236 1.704.706l1.568 1.568c.23.23.556.338.877.29.493-.074.84-.504 1.02-.968a2.5 2.5 0 1 1 3.237 3.237c-.464.18-.894.527-.967 1.02Z"/></svg>';
      subTilesHtml +=
        '<button type="button" class="mq-sub-tile more" data-open-provider-plugins="1">' +
        puzzleSvg +
        '<span class="mq-sub-tile-name">' + esc(t('插件中还有更多', 'More in plugins')) + '</span>' +
        '</button>';

      var subscriptionPanelHtml =
        '<div class="mq-sub-panel">' +
        '<div class="mq-section-header" style="margin-bottom:8px">' +
        '<div class="mq-section-title-inline"><strong>' + esc(t('订阅', 'Subscriptions')) + '</strong><span class="mq-sub-hint">' + esc(t('登录即可，无需密钥', 'Sign in, no API key needed')) + '</span></div>' +
        '</div>' +
        '<div class="mq-sub-grid">' + subTilesHtml + '</div>' +
        '</div>';

      var commonCatalog = state.providerCatalog || [];
      var curCat = state.commonProvCat || 'all';
      var catQuery = (state.commonProvSearch || '').trim().toLowerCase();
      var instPlugins = (state.installedProviderPlugins || []).filter(function (ip) { return ip.enabled && ip.manifest && ip.manifest.authType !== 'oauth'; });
      var combinedCatalog = commonCatalog.slice();
      instPlugins.forEach(function (ip) {
        var m = ip.manifest;
        combinedCatalog.push({
          id: m.id,
          name: m.name,
          nameZh: m.nameZh || m.name,
          category: 'plugin',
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
        });
      });

      var filteredCatalog = combinedCatalog.filter(function (item) {
        if (curCat === 'free_local') {
          if (item.category !== 'local' && !item.freeTier && item.requiresKey !== false) return false;
        } else if (curCat === 'decision') {
          var hasDec = item.category === 'decision' || (Array.isArray(item.mediaModels) && item.mediaModels.some(function (mm) { return mm && mm.modality === 'decision'; }));
          if (!hasDec) return false;
        } else if (curCat !== 'all' && item.category !== curCat) {
          return false;
        }
        if (catQuery) {
          var hay = ((item.name || '') + ' ' + (item.nameZh || '') + ' ' + (item.id || '') + ' ' + (item.baseUrl || '')).toLowerCase();
          if (hay.indexOf(catQuery) === -1) return false;
        }
        return true;
      });

      var catTabsHtml = [
        ['all', t('全部', 'All')],
        ['media', t('语音与媒体', 'Voice & Media')],
        ['decision', t('决策 / 审核', 'Decision & Guardrail')],
        ['free_local', t('免费 / 本地', 'Free & Local')],
        ['global', t('国际常用', 'Global')],
        ['cn', t('国内直连', 'China')],
        ['aggregator', t('聚合网关', 'Aggregators')]
      ].map(function (entry) {
        return '<button type="button" class="mq-filter-tab' + (curCat === entry[0] ? ' active' : '') + '" data-prov-cat="' + entry[0] + '">' + esc(entry[1]) + '</button>';
      }).join('');

      var catalogTilesHtml = filteredCatalog.map(function (item) {
        var matchedProv = providers.find(function (p) {
          if (p.id === ('prov-' + item.id) || p.id === item.id) return true;
          if (item.baseUrl && p.baseUrl && p.baseUrl.replace(/\\/+$/, '').toLowerCase() === item.baseUrl.replace(/\\/+$/, '').toLowerCase()) return true;
          return false;
        });
        var label = t(item.nameZh || item.name, item.name);
        var tagHtml = matchedProv
          ? '<span class="mq-dot-on"></span>'
          : (!item.requiresKey
              ? '<span class="mq-free-tag">' + esc(t('免 Key', 'No Key')) + '</span>'
              : (item.freeTier ? '<span class="mq-free-tag">' + esc(t('免费', 'Free')) + '</span>' : ''));
        return (
          '<button type="button" class="mq-sub-tile" data-quick-provider="' + esc(item.id) + '" title="' + esc(item.baseUrl || label) + '">' +
          renderProviderIcon(item.iconKey || item.id, 17, item.iconSvg || '') +
          '<span class="mq-sub-tile-name">' + esc(label) + '</span>' +
          tagHtml +
          '</button>'
        );
      }).join('');

      var commonCatalogPanelHtml =
        '<div class="mq-sub-panel">' +
        '<div class="mq-section-header" style="flex-wrap:wrap;gap:8px;margin-bottom:10px">' +
        '<div class="mq-section-title-inline"><strong>' + esc(t('常用提供商', 'Common Providers')) + '</strong><span class="mq-sub-hint">' + esc(t('含免费额度与本地模型预设，一键填入端点', 'Includes free tiers & local presets with 1-click setup')) + '</span></div>' +
        '<div class="row" style="gap:6px;flex-wrap:wrap">' +
        catTabsHtml +
        '<input class="input" id="commonProvSearchInput" style="width:155px;height:26px;font-size:11.5px;border-radius:7px;padding:0 9px" value="' + esc(state.commonProvSearch || '') + '" placeholder="' + esc(t('筛选提供商...', 'Filter...')) + '" />' +
        '</div>' +
        '</div>' +
        '<div class="mq-catalog-grid">' + (catalogTilesHtml || '<span style="font-size:12px;color:var(--text-muted);padding:4px">' + esc(t('无匹配提供商', 'No matching providers')) + '</span>') + '</div>' +
        '</div>';

      var connectedProvidersHtml = '<div id="modelsProviderList">' + renderModelsProviderListHtml(cfg, defRoute) + '</div>';
      bodyHtml = oauthQuotas.length > 0
        ? (oauthPanelHtml + connectedProvidersHtml + subscriptionPanelHtml + commonCatalogPanelHtml)
        : (connectedProvidersHtml + oauthPanelHtml + subscriptionPanelHtml + commonCatalogPanelHtml);
    } else if (state.modelsSubTab === 'routing') {
      var effortOpts = function (selectedEffort, profileId) {
        var curEf = selectedEffort || 'default';
        var pf = profileId ? profiles.find(function (x) { return x.id === profileId; }) : null;
        var list = getProfileEfforts(pf || defProfile, curEf);
        if (curEf === 'auto' && list.indexOf('auto') === -1) list.unshift('auto');
        return list.map(function (ef) {
          return '<option value="' + esc(ef) + '"' + (ef === curEf ? ' selected' : '') + '>' + esc(effortLabel(ef)) + '</option>';
        }).join('');
      };

      var profileTunePill = function (pid) {
        var pf = profiles.find(function (x) { return x.id === pid; });
        if (!pf) return '';
        var cTxt = fmtShortCtx(pf.contextWindowTokens) || '—';
        var prTxt = pf.pricing ? fmtPriceShort(pf.pricing) : '';
        return '<button type="button" class="route-tune-pill" data-quick-tune-profile="' + esc(pf.id) + '" title="' + esc(t('点击快速调整上下文窗口与价格', 'Click to tune context window & price')) + '">' + esc(cTxt + (prTxt ? (' · ' + prTxt) : '')) + '</button>';
      };

      var fallbacksHtml = (defRoute.fallbacks || []).map(function (fb, idx) {
        return (
          '<div class="route-chain-row">' +
          '<span class="route-step-badge">' + esc(t('备用 ', 'Fallback ')) + (idx + 1) + '</span>' +
          renderModelPickerTriggerHtml({
            selectedProfileId: fb.profileId,
            dataAttr: 'data-fb-profile',
            dataVal: String(idx),
            triggerDataAttr: 'data-fb-picker',
            triggerDataVal: String(idx),
            wrapStyle: 'flex:1;min-width:180px'
          }) +
          profileTunePill(fb.profileId) +
          '<select class="select" data-select-compact="1" style="width:108px;flex-shrink:0" data-fb-effort="' + idx + '">' + effortOpts(fb.effort, fb.profileId) + '</select>' +
          '<button type="button" class="route-del-btn" data-del-fb="' + idx + '" title="' + esc(t('移除备用模型', 'Remove fallback')) + '">' + CLOSE_X_SVG + '</button>' +
          '</div>'
        );
      }).join('');

      var scenariosHtml = SCENARIOS.map(function (sc) {
        var cur = scRoutes[sc.key] || { profileId: '', effort: 'default' };
        var isCustomSc = Boolean(cur.profileId);
        var isVoiceSc = sc.key === 'voiceCall';
        var meta = SCENARIO_META[sc.key] || { descZh: '', descEn: '', svg: '' };
        return (
          '<div class="scenario-card' + (isCustomSc ? ' is-custom' : '') + '" data-sc-card="' + esc(sc.key) + '">' +
          '<div class="scenario-card-head">' +
          '<div class="scenario-card-title-wrap">' +
          (meta.svg ? '<div class="scenario-icon-box">' + meta.svg + '</div>' : '') +
          '<div style="min-width:0">' +
          '<div style="font-size:13px;font-weight:600;color:var(--text-primary);line-height:1.25">' + esc(t(sc.zh, sc.en)) + '</div>' +
          ((meta.descZh || meta.descEn) ? '<div class="scenario-desc">' + esc(t(meta.descZh, meta.descEn)) + '</div>' : '') +
          '</div>' +
          '</div>' +
          (isCustomSc
            ? '<span class="badge badge-info" data-sc-badge="' + esc(sc.key) + '">' + esc(t('已自定义', 'Custom')) + '</span>'
            : '<span class="scenario-pill-inherit" data-sc-badge="' + esc(sc.key) + '">' + esc(isVoiceSc ? t('跟随 Bot', 'Follow Bot') : t('沿用默认', 'Default')) + '</span>') +
          '</div>' +
          '<div class="row" style="gap:8px;flex-wrap:nowrap">' +
          renderModelPickerTriggerHtml({
            selectedProfileId: cur.profileId,
            allowInherit: true,
            emptyLabel: isVoiceSc ? t('跟随 Bot 模型', 'Follow Bot Model') : undefined,
            dataAttr: 'data-sc-profile',
            dataVal: sc.key,
            triggerDataAttr: 'data-sc-picker',
            triggerDataVal: sc.key,
            wrapStyle: 'flex:1;min-width:140px'
          }) +
          '<select class="select" data-select-compact="1"' + (!isCustomSc ? ' data-select-muted="1"' : '') + ' style="width:108px;flex-shrink:0" data-sc-effort="' + esc(sc.key) + '">' + effortOpts(cur.effort, cur.profileId || defRoute.profileId) + '</select>' +
          '</div>' +
          '</div>'
        );
      }).join('');

      var bots = state.bots || [];
      var botVoiceRoutes = cfg.botVoiceRoutes || {};
      var botRoutesRowsHtml = bots.map(function (b) {
        var curBr = botRoutes[b.id] || { profileId: '', effort: 'default', fallbacks: [] };
        var curBvr = botVoiceRoutes[b.id] || { profileId: '', effort: 'default' };
        var isCustomBot = Boolean(curBr.profileId);
        var botFbs = Array.isArray(curBr.fallbacks) ? curBr.fallbacks : [];
        var botFbRowsHtml = isCustomBot && botFbs.length > 0
          ? '<div class="bot-fb-list">' +
            botFbs.map(function (fb, fi) {
              return (
                '<div class="bot-fb-row">' +
                '<span class="route-step-badge is-bot-fb">' + esc(t('次选 ', 'FB ')) + (fi + 1) + '</span>' +
                renderModelPickerTriggerHtml({
                  selectedProfileId: fb.profileId,
                  dataAttr: 'data-bot-fb-profile="' + esc(b.id) + '" data-bot-fb-index',
                  dataVal: String(fi),
                  triggerDataAttr: 'data-bot-fb-picker="' + esc(b.id) + '" data-bot-fb-index',
                  triggerDataVal: String(fi),
                  wrapStyle: 'flex:1;min-width:160px'
                }) +
                profileTunePill(fb.profileId) +
                '<select class="select" data-select-compact="1" style="width:104px;flex-shrink:0" data-bot-fb-effort="' + esc(b.id) + '" data-bot-fb-index="' + fi + '">' + effortOpts(fb.effort, fb.profileId) + '</select>' +
                '<div class="bot-fb-move-group">' +
                '<button type="button" class="bot-fb-move-btn" data-move-bot-fb-up="' + esc(b.id) + '" data-bot-fb-index="' + fi + '"' + (fi === 0 ? ' disabled' : '') + ' title="' + esc(t('上移', 'Move up')) + '">↑</button>' +
                '<button type="button" class="bot-fb-move-btn" data-move-bot-fb-down="' + esc(b.id) + '" data-bot-fb-index="' + fi + '"' + (fi >= botFbs.length - 1 ? ' disabled' : '') + ' title="' + esc(t('下移', 'Move down')) + '">↓</button>' +
                '</div>' +
                '<button type="button" class="route-del-btn" data-del-bot-fb="' + esc(b.id) + '" data-bot-fb-index="' + fi + '" title="' + esc(t('移除次选模型', 'Remove fallback')) + '">' + CLOSE_X_SVG + '</button>' +
                '</div>'
              );
            }).join('') +
            (botFbs.length < 12
              ? '<div class="row" style="justify-content:flex-end;margin-top:2px"><button type="button" class="btn btn-ghost btn-xs" data-add-bot-fb="' + esc(b.id) + '">+ ' + esc(t('添加次选回退模型', 'Add Fallback')) + ' (' + botFbs.length + '/12)</button></div>'
              : '') +
            '</div>'
          : '';
        return (
          '<div class="bot-route-block">' +
          '<div class="bot-route-primary">' +
          '<div class="row" style="gap:10px;min-width:0;flex:1;flex-wrap:nowrap">' +
          RokBotSvg.botAvatar(b.avatarStyle || 'orb', b.avatarColor || 'blue', 32) +
          '<div style="min-width:0">' +
          '<div style="font-size:13px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + esc(b.name || b.id) + (botFbs.length > 0 ? ' <span class="badge badge-info" style="font-size:10px;padding:1px 6px">' + esc(t(botFbs.length + ' 次选', botFbs.length + ' FB')) + '</span>' : '') + '</div>' +
          '<div class="mono" style="font-size:11px;color:var(--text-muted)">' + esc(b.id) + '</div>' +
          '</div>' +
          '</div>' +
          '<div class="bot-route-controls">' +
          renderModelPickerTriggerHtml({
            selectedProfileId: curBr.profileId,
            allowInherit: true,
            dataAttr: 'data-bot-override-profile',
            dataVal: b.id,
            triggerDataAttr: 'data-bot-override-picker',
            triggerDataVal: b.id,
            wrapStyle: 'width:240px;max-width:42vw'
          }) +
          (isCustomBot ? profileTunePill(curBr.profileId) : '') +
          '<select class="select" data-select-compact="1"' + (!isCustomBot ? ' data-select-muted="1"' : '') + ' style="width:104px;flex-shrink:0" data-bot-override-effort="' + esc(b.id) + '">' + effortOpts(curBr.effort, curBr.profileId || defRoute.profileId) + '</select>' +
          (botFbs.length < 12 ? '<button type="button" class="btn btn-secondary btn-xs" style="white-space:nowrap;flex-shrink:0" data-add-bot-fb="' + esc(b.id) + '" title="' + esc(t('为该 Bot 添加次选回退模型', 'Add fallback model for this Bot')) + '">+ ' + esc(t('次选', 'FB')) + '</button>' : '') +
          '</div>' +
          '</div>' +
          '<div class="row" style="gap:8px;justify-content:flex-end;margin-top:6px;padding-top:6px;border-top:1px dashed var(--border-subtle)">' +
          '<span style="font-size:11.5px;color:var(--text-muted)">' + esc(t('语音通话模型', 'Voice call model')) + '</span>' +
          renderModelPickerTriggerHtml({
            selectedProfileId: curBvr.profileId,
            allowInherit: true,
            emptyLabel: t('跟随 Bot / 全局通话模型', 'Follow Bot / Global Voice'),
            dataAttr: 'data-bot-voice-profile',
            dataVal: b.id,
            triggerDataAttr: 'data-bot-voice-picker',
            triggerDataVal: b.id,
            wrapStyle: 'width:240px;max-width:46vw'
          }) +
          '</div>' +
          botFbRowsHtml +
          '</div>'
        );
      }).join('');

      var botRoutesCardHtml =
        '<div class="card-flush" style="margin-bottom:16px" id="botRoutesCard">' +
        '<div class="row" style="padding:14px 18px;border-bottom:1px solid var(--border-subtle);justify-content:space-between">' +
        '<div><strong style="font-size:14px">' + esc(t('单 Bot 专属模型路由', 'Per-Bot Model Routes')) + '</strong><div style="font-size:12px;color:var(--text-muted);margin-top:2px">' + esc(t('为特定 Bot 指定专属主模型与最多 12 个有序次选回退模型，未指定时沿用默认主路由', 'Assign a primary model and up to 12 ordered fallback models per Bot')) + '</div></div>' +
        '<button type="button" class="btn btn-secondary btn-sm" id="saveBotRoutesBtn">' + esc(t('保存 Bot 路由', 'Save Bot Routes')) + '</button>' +
        '</div>' +
        (botRoutesRowsHtml || '<div class="list-row" style="color:var(--text-muted)">' + esc(state.botsLoading ? t('正在加载 Bot 列表...', 'Loading Bots...') : t('暂无可用 Bot', 'No Bots available')) + '</div>') +
        '</div>';

      var logRows = (state.routingLog || []).map(function (e) {
        var okText = 'OK';
        if (e.label !== undefined || e.latencyMs !== undefined) {
          var metaParts = [];
          if (e.label !== undefined) metaParts.push(e.label === null ? 'null' : String(e.label));
          if (e.latencyMs !== undefined) metaParts.push(String(e.latencyMs) + 'ms');
          if (metaParts.length > 0) okText = 'OK · ' + metaParts.join(' ');
        }
        return '<tr><td>' + esc(fmtTime(e.atMs)) + '</td><td class="mono">' + esc(e.agentId) + '</td><td>' + esc(e.scenario || 'chat') + '</td><td class="mono">' + esc(e.model) + '</td><td>' + esc(String(e.attempt || 1)) + '</td><td>' + (e.ok ? '<span class="badge badge-success">' + esc(okText) + '</span>' : '<span class="badge badge-danger">' + esc(e.error || 'ERR') + '</span>') + '</td></tr>';
      }).join('');

      bodyHtml =
        '<div class="route-chain-card">' +
        '<div class="route-chain-head"><div><strong style="font-size:14px">' + esc(t('主路由与备用链', 'Primary Route & Fallbacks')) + '</strong><div style="font-size:12px;color:var(--text-muted);margin-top:2px">' + esc(t('仅在主模型未输出内容或失败时按顺序降级尝试备用模型', 'Fallbacks trigger sequentially only when primary emits no output')) + '</div></div><button type="button" class="btn btn-sm" id="saveRoutingBtn">' + esc(t('保存路由', 'Save Routing')) + '</button></div>' +
        '<div class="route-chain-body">' +
        '<div class="route-chain-row"><span class="route-step-badge is-primary">' + esc(t('主模型', 'Primary')) + '</span>' +
        renderModelPickerTriggerHtml({
          selectedProfileId: defRoute.profileId,
          inputId: 'defRouteProfile',
          triggerId: 'defRoutePickerBtn',
          wrapStyle: 'flex:1;min-width:180px'
        }) +
        profileTunePill(defRoute.profileId) +
        '<select class="select" data-select-compact="1" id="defRouteEffort" style="width:108px;flex-shrink:0">' + effortOpts(defRoute.effort, defRoute.profileId) + '</select>' +
        '<span class="route-row-spacer" aria-hidden="true"></span></div>' +
        fallbacksHtml +
        '<div class="row" style="margin-top:4px;justify-content:flex-end"><button type="button" class="btn btn-secondary btn-sm" id="addFallbackBtn">+ ' + esc(t('添加备用模型', 'Add Fallback')) + '</button></div>' +
        '</div>' +
        '</div>' +

        '<div class="section-head"><span class="section-title">' + esc(t('场景专属路由', 'Scenario Routes')) + '</span></div>' +
        '<div class="scenario-grid" style="margin-bottom:18px">' + scenariosHtml + '</div>' +

        (function () {
          var ts = state.tenantSettings || {};
          var dbEnabled = Boolean(ts.dualBrainFrontdesk);
          var envForced = Boolean(ts.dualBrainFrontdeskEnvForced);
          return (
            '<div class="card-flush" style="margin-bottom:16px" id="dualBrainFrontdeskCard">' +
            '<div class="row" style="padding:14px 18px;justify-content:space-between;gap:12px;flex-wrap:wrap;align-items:center">' +
            '<div style="flex:1;min-width:240px"><strong style="font-size:14px">' + esc(t('双脑前台统筹模式', 'Dual-Brain Frontdesk Orchestration')) + '</strong>' +
            (envForced ? ' <span class="badge">' + esc(t('环境变量强制开启', 'Forced by env')) + '</span>' : '') +
            '<div style="font-size:12px;color:var(--text-muted);margin-top:2px">' + esc(t('主线程仅负责快速回复与统筹协调，将耗时工具执行（命令、改代码、桌面/浏览器操作、长调研等）自动派发给独立后台工作子线程，避免主线程阻塞与上下文污染（默认关闭，可在此开启或配合 JEV 决策模型使用）', 'Keeps the main thread focused on fast replies and coordination while automatically delegating heavy tool tasks (shell, code edits, desktop/browser automation, deep research) to isolated background workers (disabled by default; opt in here or pair with a JEV decision model)')) + '</div></div>' +
            '<div class="row" style="gap:10px;align-items:center">' +
            switchHtml('dualBrainFrontdeskToggle', dbEnabled || envForced) +
            '<span style="font-size:12.5px">' + esc((dbEnabled || envForced) ? t('已启用', 'Enabled') : t('已关闭', 'Disabled')) + '</span>' +
            '</div>' +
            '</div>' +
            '</div>'
          );
        })() +

        (function () {
          var ar = cfg.adaptiveRouting || {};
          var arEnabled = Boolean(ar.enabled);
          var arModel = ar.classifierModel || '';
          var arTiers = ar.tiers || {};
          var allProfs = (cfg && cfg.profiles) || [];
          var syncedMap = state.syncedCatalogs || (state.modelResp && state.modelResp.syncedCatalogs) || {};
          var dlSeen = {};
          var dlOpts = [];
          Object.keys(syncedMap).forEach(function (pid) {
            var entry = syncedMap[pid];
            var models = (entry && Array.isArray(entry.models)) ? entry.models : [];
            models.forEach(function (m) {
              if (m && m.modality === 'decision' && !dlSeen[m.id]) {
                dlSeen[m.id] = true;
                dlOpts.push('<option value="' + esc(pid + '/' + m.id) + '">' + esc((m.displayName || m.id) + ' (decision)') + '</option>');
              }
            });
          });
          allProfs.forEach(function (pr) {
            if (!dlSeen[pr.id]) {
              dlSeen[pr.id] = true;
              dlOpts.push('<option value="' + esc(pr.id) + '">' + esc(pr.name + ' (' + pr.model + ')') + '</option>');
            }
          });
          var tierDefs = [
            { key: 'simple', zh: '简单任务', en: 'Simple' },
            { key: 'medium', zh: '中等任务', en: 'Medium' },
            { key: 'complex', zh: '复杂任务', en: 'Complex' }
          ];
          var tierRowsHtml = tierDefs.map(function (td) {
            var curTier = arTiers[td.key] || { profileId: '', effort: 'auto' };
            var profOpts = '<option value="">' + esc(t('沿用默认路由', 'Inherit default')) + '</option>' +
              allProfs.map(function (pr) {
                return '<option value="' + esc(pr.id) + '"' + (curTier.profileId === pr.id ? ' selected' : '') + '>' + esc(pr.name + ' (' + pr.model + ')') + '</option>';
              }).join('');
            return (
              '<div class="row" style="gap:8px;align-items:center;flex-wrap:wrap">' +
              '<span style="min-width:86px;font-size:12.5px;font-weight:600;color:var(--text-secondary)">' + esc(t(td.zh, td.en)) + '</span>' +
              '<select class="select" style="flex:1;min-width:180px;height:32px;font-size:12px" data-adaptive-tier-profile="' + esc(td.key) + '">' + profOpts + '</select>' +
              '<select class="select" data-select-compact="1" style="width:108px;flex-shrink:0" data-adaptive-tier-effort="' + esc(td.key) + '">' + effortOpts(curTier.effort || 'auto', curTier.profileId || defRoute.profileId) + '</select>' +
              '</div>'
            );
          }).join('');
          return (
            '<div class="card-flush" style="margin-bottom:16px" id="adaptiveRoutingCard">' +
            '<div class="row" style="padding:14px 18px;border-bottom:1px solid var(--border-subtle);justify-content:space-between;gap:12px;flex-wrap:wrap">' +
            '<div><strong style="font-size:14px">' + esc(t('工作子线程智能选模', 'Worker Sub-Thread Adaptive Routing')) + '</strong><div style="font-size:12px;color:var(--text-muted);margin-top:2px">' + esc(t('主对话线程保持模型固定以保护 KV 缓存与人格稳定性；仅在派发后台或委派子线程时调用可选决策模型（如 JEV）选择合适模型档位（超时或失败自动回退默认路由）', 'Keeps the main conversation thread pinned for KV cache and persona stability; selects a model tier when launching background/delegated workers via an optional decision model such as JEV (fail-safe fallback to default route)')) + '</div></div>' +
            '<div class="row" style="gap:10px;align-items:center">' +
            '<label class="row" style="gap:7px;font-size:12.5px;cursor:pointer"><input type="checkbox" id="adaptiveRoutingEnabled"' + (arEnabled ? ' checked' : '') + ' /><span>' + esc(t('启用', 'Enabled')) + '</span></label>' +
            '<button type="button" class="btn btn-secondary btn-sm" id="saveAdaptiveRoutingBtn">' + esc(t('保存', 'Save')) + '</button>' +
            '</div>' +
            '</div>' +
            '<div style="padding:14px 18px;display:flex;flex-direction:column;gap:10px">' +
            '<div class="row" style="gap:8px;align-items:center;flex-wrap:wrap">' +
            '<span style="min-width:86px;font-size:12.5px;font-weight:600;color:var(--text-secondary)">' + esc(t('分类模型', 'Classifier')) + '</span>' +
            '<input class="input mono" id="adaptiveClassifierModel" list="adaptiveClassifierList" style="flex:1;min-width:220px;height:32px;font-size:12px" placeholder="' + esc(t('如 gemini-decision-1 或 profileId / providerId/modelId', 'e.g. gemini-decision-1, profileId, or providerId/modelId')) + '" value="' + esc(arModel) + '" />' +
            '<datalist id="adaptiveClassifierList">' + dlOpts.join('') + '</datalist>' +
            '</div>' +
            tierRowsHtml +
            '</div>' +
            '</div>'
          );
        })() +

        botRoutesCardHtml +

        '<div class="route-log-bar">' +
        '<span class="section-title">' + esc(t('路由日志', 'Routing Log')) + '</span>' +
        '<button type="button" class="btn btn-secondary btn-sm" style="gap:5px" id="toggleRoutingLogBtn"><span>' + esc(state.routingLogOpen ? t('收起日志', 'Collapse Log') : t('展开日志', 'Show Routing Log')) + '</span>' + (state.routingLogOpen ? CHEV_UP_SVG : CHEV_DOWN_SVG) + '</button>' +
        '</div>' +
        (state.routingLogOpen
          ? '<div class="card-flush table-wrap" style="margin-top:10px"><table><thead><tr><th>' + esc(t('时间', 'Time')) + '</th><th>Bot</th><th>' + esc(t('场景', 'Scenario')) + '</th><th>' + esc(t('模型', 'Model')) + '</th><th>' + esc(t('尝试', 'Attempt')) + '</th><th>' + esc(t('状态', 'Status')) + '</th></tr></thead><tbody>' + (logRows || '<tr><td colspan="6" style="color:var(--text-muted)">' + esc(t('暂无路由记录', 'No routing logs yet')) + '</td></tr>') + '</tbody></table></div>'
          : '');
    } else if (state.modelsSubTab === 'plugins') {
      var instList = state.installedProviderPlugins || [];
      var mktList = state.providerPluginMarketplace || [];
      var magpieInst = state.magpieInstalledPlugins || [];
      var magpieMkt = state.magpieMarketplace || [];

      var magpieInstCardsHtml = magpieInst.map(function (mp) {
        var provs = Array.isArray(mp.providers) ? mp.providers : [];
        var primaryProv = provs[0] || null;
        var iconKey = (primaryProv && primaryProv.iconKey) || resolveModelBrandKey(mp.packageName || '', '', '');
        var iconSvg = (primaryProv && primaryProv.iconSvg) || '';
        var provBtns = provs.map(function (pv) {
          return '<button type="button" class="btn btn-secondary btn-xs" data-magpie-auth-start="' + esc(pv.providerId) + '" data-magpie-auth-name="' + esc(pv.name || pv.providerId) + '">' + esc(provs.length > 1 ? pv.name : t('登录 / 接入', 'Sign in')) + '</button>';
        }).join('');
        var provTags = provs.map(function (pv) {
          return '<span class="badge mono">' + esc(pv.providerId) + '</span>';
        }).join('');
        return (
          '<div class="mq-plugin-card">' +
          '<div class="row" style="gap:8px;align-items:center">' +
          renderProviderIcon(iconKey, 18, iconSvg) +
          '<strong style="font-size:13.5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + esc((primaryProv && primaryProv.name) || mp.packageName) + '</strong>' +
          '<span class="mq-plugin-badge-magpie">Magpie</span>' +
          '<span class="badge">v' + esc(mp.version || '0.0.0') + '</span>' +
          '<span class="spacer"></span>' +
          switchHtml('', mp.enabled !== false, 'data-toggle-magpie-plugin="' + esc(mp.packageName) + '"') +
          '</div>' +
          '<div class="mq-plugin-pkg" title="' + esc(mp.packageName) + '">' + esc(mp.packageName) + '</div>' +
          (provTags ? '<div class="mq-plugin-providers">' + provTags + '</div>' : '') +
          (mp.loadError ? '<div style="font-size:11px;color:var(--danger)">' + esc(mp.loadError) + '</div>' : '') +
          '<div class="row" style="gap:6px;margin-top:auto;padding-top:4px;flex-wrap:wrap">' +
          provBtns +
          '<span class="spacer"></span>' +
          '<button type="button" class="btn btn-ghost btn-xs" style="color:var(--danger)" data-del-magpie-plugin="' + esc(mp.packageName) + '">' + esc(t('卸载', 'Remove')) + '</button>' +
          '</div>' +
          '</div>'
        );
      }).join('');

      var magpieMktCardsHtml = magpieMkt.map(function (mm) {
        var riskHtml = mm.riskNotice
          ? '<span class="mq-risk-pill"><span class="mq-risk-dot"></span>' + esc(t(mm.riskNotice, 'Ban risk')) + '</span>'
          : '';
        var freeHtml = mm.freeTier
          ? '<span class="mq-free-tag">' + esc(t('免费', 'Free')) + '</span>'
          : '';
        var builtinHtml = mm.builtinAvailable
          ? '<span class="badge badge-info">' + esc(t('已内置', 'Built-in')) + '</span>'
          : '';
        var firstProvId = (mm.providers && mm.providers[0]) || '';
        return (
          '<div class="mq-plugin-card">' +
          '<div class="row" style="gap:8px;align-items:center">' +
          renderProviderIcon(mm.iconKey || firstProvId, 18) +
          '<strong style="font-size:13.5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + esc(t(mm.nameZh || mm.name, mm.name)) + '</strong>' +
          freeHtml + builtinHtml + riskHtml +
          '<span class="spacer"></span>' +
          (mm.installed
            ? '<span class="badge badge-success">' + esc(t('已安装', 'Installed')) + '</span>'
            : '<button type="button" class="btn btn-secondary btn-xs" data-install-magpie-pkg="' + esc(mm.package) + '">' + esc(t('安装', 'Install')) + '</button>') +
          '</div>' +
          '<div style="font-size:11.5px;color:var(--text-secondary)">' + esc(t(mm.descriptionZh || mm.description || '', mm.description || '')) + '</div>' +
          '<div class="mq-plugin-pkg" title="' + esc(mm.package) + '">' + esc(mm.package) + '</div>' +
          '<div class="row" style="gap:5px;margin-top:auto;padding-top:4px;flex-wrap:wrap">' +
          (mm.providers || []).slice(0, 3).map(function (pvId) {
            return '<span class="badge mono" style="font-size:10.5px">' + esc(pvId) + '</span>';
          }).join('') +
          (mm.installed && firstProvId
            ? '<span class="spacer"></span><button type="button" class="btn btn-secondary btn-xs" data-magpie-auth-start="' + esc(firstProvId) + '" data-magpie-auth-name="' + esc(t(mm.nameZh || mm.name, mm.name)) + '">' + esc(t('登录 / 接入', 'Sign in')) + '</button>'
            : '') +
          '</div>' +
          '</div>'
        );
      }).join('');

      var instCardsHtml = instList.map(function (ip) {
        var m = ip.manifest || {};
        var isOAuth = m.authType === 'oauth';
        return (
          '<div class="mq-plugin-card">' +
          '<div class="row" style="gap:8px;align-items:center">' +
          renderProviderIcon(m.iconKey || m.id, 18, m.iconSvg || '') +
          '<strong style="font-size:13.5px">' + esc(t(m.nameZh || m.name, m.name)) + '</strong>' +
          '<span class="badge">v' + esc(m.version || '1.0.0') + '</span>' +
          '<span class="spacer"></span>' +
          switchHtml('', ip.enabled !== false, 'data-toggle-prov-plugin="' + esc(m.id) + '"') +
          '</div>' +
          '<div style="font-size:11.5px;color:var(--text-secondary)">' + esc(t(m.descriptionZh || m.description || '', m.description || '')) + '</div>' +
          '<div class="row" style="gap:6px;margin-top:auto;padding-top:4px">' +
          '<span class="badge">' + esc(isOAuth ? 'OAuth' : (m.authType === 'none' ? t('免 Key', 'No Key') : 'API Key')) + '</span>' +
          '<span class="badge mono">' + esc(m.apiFormat || 'openai') + '</span>' +
          '<span class="spacer"></span>' +
          (isOAuth
            ? '<button type="button" class="btn btn-secondary btn-xs" data-oauth-start="' + esc(m.id) + '">' + esc(t('授权', 'Sign in')) + '</button>'
            : '<button type="button" class="btn btn-secondary btn-xs" data-quick-provider="' + esc(m.id) + '">' + esc(t('接入', 'Connect')) + '</button>') +
          '<button type="button" class="btn btn-ghost btn-xs" style="color:var(--danger)" data-del-prov-plugin="' + esc(m.id) + '">' + esc(t('卸载', 'Remove')) + '</button>' +
          '</div>' +
          '</div>'
        );
      }).join('');

      var mktCardsHtml = mktList.map(function (mp) {
        var riskHtml = mp.riskNotice
          ? '<span class="mq-risk-pill"><span class="mq-risk-dot"></span>' + esc(t(mp.riskNotice, 'Ban risk')) + '</span>'
          : '';
        return (
          '<div class="mq-plugin-card">' +
          '<div class="row" style="gap:8px;align-items:center">' +
          renderProviderIcon(mp.iconKey || mp.id, 18, mp.iconSvg || '') +
          '<strong style="font-size:13.5px">' + esc(t(mp.nameZh || mp.name, mp.name)) + '</strong>' +
          riskHtml +
          '<span class="spacer"></span>' +
          (mp.installed
            ? '<span class="badge badge-success">' + esc(t('已安装', 'Installed')) + '</span>'
            : '<button type="button" class="btn btn-secondary btn-xs" data-install-prov-plugin="' + esc(mp.id) + '">' + esc(t('安装', 'Install')) + '</button>') +
          '</div>' +
          '<div style="font-size:11.5px;color:var(--text-secondary)">' + esc(t(mp.descriptionZh || mp.description || '', mp.description || '')) + '</div>' +
          '<div class="row" style="gap:6px;margin-top:auto;padding-top:4px;font-size:11px;color:var(--text-muted)">' +
          '<span class="badge">' + esc(mp.authType === 'oauth' ? 'OAuth' : (mp.authType === 'none' ? t('免 Key', 'No Key') : 'API Key')) + '</span>' +
          '<span class="mono" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + esc(mp.baseUrl || '') + '</span>' +
          '</div>' +
          '</div>'
        );
      }).join('');

      var allInstalledHtml = magpieInstCardsHtml + instCardsHtml;
      var totalInstalled = magpieInst.length + instList.length;

      bodyHtml =
        '<div class="mq-magpie-install-bar">' +
        '<input class="input mono" id="magpiePkgSpecInput" style="flex:1;min-width:220px;height:34px;font-size:12.5px" placeholder="' + esc(t('输入 Magpie / OpenCode npm 包名，如 @magpie-community/opencode-grok-auth', 'Enter Magpie / OpenCode npm package, e.g. @magpie-community/opencode-grok-auth')) + '" />' +
        '<button type="button" class="btn btn-sm" id="installMagpiePkgBtn">' + esc(t('安装 Magpie 插件', 'Install Magpie Plugin')) + '</button>' +
        '<button type="button" class="btn btn-secondary btn-sm" id="addCustomProvPluginBtn">+ ' + esc(t('JSON / URL 插件', 'JSON / URL Plugin')) + '</button>' +
        '</div>' +

        '<div class="mq-section-header">' +
        '<div class="mq-section-title-inline"><strong>' + esc(t('已安装插件', 'Installed Plugins')) + '</strong><span class="badge badge-info">' + totalInstalled + '</span></div>' +
        '</div>' +
        (allInstalledHtml
          ? '<div class="mq-plugin-grid" style="margin-bottom:20px">' + allInstalledHtml + '</div>'
          : '<div class="card" style="margin-bottom:20px;font-size:12.5px;color:var(--text-muted);padding:14px 16px">' + esc(t('暂未安装插件。可直接在上方输入任意 @magpie-community/* 包名安装，或从下方 Magpie 官方市场一键安装。', 'No plugins installed yet. Install any @magpie-community/* package above or pick one from the Magpie marketplace below.')) + '</div>') +

        '<div class="mq-section-header">' +
        '<div class="mq-section-title-inline"><strong>' + esc(t('Magpie 官方插件市场', 'Magpie Official Plugin Marketplace')) + '</strong><span class="mq-plugin-badge-magpie">yetone/magpie</span><span class="mq-sub-hint">' + esc(t('直接兼容 OpenCode 1.x / Magpie npm 插件', 'Directly compatible with OpenCode 1.x / Magpie npm plugins')) + '</span></div>' +
        '<button type="button" class="btn btn-secondary btn-xs" style="gap:4px" id="refreshMagpieMarketBtn">' + REFRESH_SVG + '<span>' + esc(t('刷新市场', 'Refresh')) + '</span></button>' +
        '</div>' +
        '<div class="mq-plugin-grid" style="margin-bottom:22px">' + magpieMktCardsHtml + '</div>' +

        '<div class="mq-section-header"><div class="mq-section-title-inline"><strong>' + esc(t('提供商插件市场 (声明式 API)', 'Provider Plugin Marketplace (Declarative API)')) + '</strong><span class="mq-sub-hint">' + esc(t('支持扩展更多 API / OAuth 供应商与自定义图标', 'Extend with additional API / OAuth providers and custom SVG icons')) + '</span></div></div>' +
        '<div class="mq-plugin-grid">' + mktCardsHtml + '</div>';
    } else {
      var presetsHtml = (state.modelPresets || []).map(function (pr) {
        var provId = 'prov-' + pr.id;
        var existingProv = providers.find(function (p) { return p.id === provId; });
        var connected = Boolean(existingProv && (!pr.requiresKey || existingProv.hasApiKey));
        var keyBadge = pr.requiresKey
          ? '<span class="badge">' + esc(t('需 API Key', 'API Key')) + '</span>'
          : '<span class="badge badge-success">' + esc(t('免 Key 本地', 'No Key')) + '</span>';
        var connBadge = connected
          ? '<span class="badge badge-success">' + esc(t('已接入', 'Connected')) + '</span>'
          : (pr.badge ? '<span class="badge badge-info">' + esc(pr.badge) + '</span>' : '');
        var modelChips = (pr.models || []).slice(0, 4).map(function (m) {
          return '<span class="tool-chip">' + esc(m) + '</span>';
        }).join('');
        return (
          '<div class="connector-card">' +
          '<div class="row" style="gap:10px;align-items:flex-start">' +
          renderProviderBrandTile(pr.name, pr.baseUrl, 'sm') +
          '<div style="min-width:0;flex:1">' +
          '<div class="row" style="gap:6px"><strong>' + esc(pr.name) + '</strong>' + connBadge + keyBadge + '</div>' +
          '<div class="mono" style="font-size:11.5px;color:var(--text-muted);margin-top:3px;overflow:hidden;text-overflow:ellipsis">' + esc(pr.baseUrl) + '</div>' +
          '</div>' +
          '</div>' +
          '<div style="font-size:12px;color:var(--text-secondary)">' + esc(t(pr.descriptionZh || pr.description || '', pr.description || '')) + '</div>' +
          (modelChips ? '<div class="tool-chips">' + modelChips + '</div>' : '') +
          '<div class="row" style="margin-top:auto;padding-top:6px;justify-content:flex-end">' +
          '<button type="button" class="btn btn-secondary btn-xs" data-quick-connect-preset="' + esc(pr.id) + '">' + esc(connected ? t('配置', 'Edit') : t('接入', 'Connect')) + '</button>' +
          '</div>' +
          '</div>'
        );
      }).join('');
      bodyHtml =
        '<div class="section-head"><span class="section-title">' + esc(t('免费 / 本地模型一键接入', 'Free & Local Model Quick-Connect')) + '</span><span style="font-size:12px;color:var(--text-muted)">' + esc(t('安全追加服务与档案，不会覆盖现有默认主模型（除非勾选设为默认）', 'Safely adds providers & profiles without clobbering active defaultRoute')) + '</span></div>' +
        '<div class="connector-grid">' + (presetsHtml || '<div class="card" style="grid-column:1/-1;color:var(--text-muted)">' + esc(t('暂无预设列表', 'No presets available')) + '</div>') + '</div>';
    }

    return (
      '<section data-page="models">' +
      '<div class="page-header">' +
      '<div><h1 class="page-title">' + esc(t('模型配置', 'Models & Routing')) + '</h1><p class="page-sub">' + esc(t('统一管理服务商通道、OAuth 账号、模型档案测试与场景/Bot 路由', 'Manage providers, OAuth accounts, connectivity tests & scenario/Bot routing')) + '</p></div>' +
      '<div class="row" style="gap:8px">' +
      '<button type="button" class="btn btn-secondary btn-sm" id="syncPricingCatalogBtn" title="' + esc((resp.pricingCatalogMeta && resp.pricingCatalogMeta.cacheReady) ? ('models.dev: ' + resp.pricingCatalogMeta.modelCount + ' models') : t('从 models.dev 拉取最新模型价格与上下文规格', 'Sync pricing & context specs from models.dev')) + '">' + esc(t('同步参考价格', 'Sync Prices')) + '</button>' +
      '<button type="button" class="btn btn-secondary btn-sm" id="reloadModelsBtn">' + esc(t('重载', 'Reload')) + '</button>' +
      '<button type="button" class="btn btn-sm" id="addProviderBtn">+ ' + esc(t('添加', 'Add')) + '</button>' +
      '</div>' +
      '</div>' +
      heroHtml +
      subTabsHtml +
      bodyHtml +
      '</section>'
    );
  }

  function bindConnectedProviderCardEvents(saveCfg) {
    var openCards = document.querySelectorAll('[data-open-provider-detail]');
    for (var oc = 0; oc < openCards.length; oc++) {
      openCards[oc].onclick = function (ev) {
        if (ev && ev.target && ev.target.closest && ev.target.closest('[data-sync-provider-card]')) return;
        var pid = this.getAttribute('data-open-provider-detail');
        if (pid) openProviderDetailModal(pid);
      };
      openCards[oc].onkeydown = function (ev) {
        if (ev && (ev.key === 'Enter' || ev.key === ' ')) {
          ev.preventDefault();
          var pid = this.getAttribute('data-open-provider-detail');
          if (pid) openProviderDetailModal(pid);
        }
      };
    }

    var syncCardBtns = document.querySelectorAll('[data-sync-provider-card]');
    for (var sc = 0; sc < syncCardBtns.length; sc++) {
      syncCardBtns[sc].onclick = async function (ev) {
        if (ev && ev.stopPropagation) ev.stopPropagation();
        var pid = this.getAttribute('data-sync-provider-card');
        var btn = this;
        btn.disabled = true;
        try {
          var res = await api('/model/sync', { method: 'POST', body: JSON.stringify({ providerId: pid, autoImportChatProfiles: true }) });
          if (res.syncedCatalog) {
            state.syncedCatalogs = state.syncedCatalogs || {};
            state.syncedCatalogs[pid] = res.syncedCatalog;
          }
          if (res.config) state.modelResp.config = res.config;
          var ids = res.modelIds || (res.models || []).map(function (m) { return m.id; });
          toast(t('已同步模型数: ', 'Synced models: ') + ids.length, 'success');
          render();
        } catch (err) {
          toast((err && err.message) || t('同步失败', 'Sync failed'), 'danger');
        } finally {
          btn.disabled = false;
        }
      };
    }

    var addProvInlineBtn = document.getElementById('addProviderInlineBtn');
    if (addProvInlineBtn) addProvInlineBtn.onclick = function () { openProviderModal(null); };

    var searchModelsEl = document.getElementById('modelsSearchInput');
    if (searchModelsEl) {
      var modelComposing = false;
      var modelSearchTimer = null;
      var updateModelsList = function () {
        state.modelsSearch = searchModelsEl.value;
        var pos = searchModelsEl.selectionStart;
        var cfg = state.modelResp && state.modelResp.config;
        if (!cfg) return;
        var defRoute = cfg.defaultRoute || { profileId: '', effort: 'default', fallbacks: [] };
        renderPartial('modelsProviderList', renderModelsProviderListHtml(cfg, defRoute), function () {
          bindConnectedProviderCardEvents(saveCfg);
        });
        var refocused = document.getElementById('modelsSearchInput');
        if (refocused) {
          refocused.focus();
          try {
            var pPos = typeof pos === 'number' ? pos : refocused.value.length;
            refocused.setSelectionRange(pPos, pPos);
          } catch (e) {}
        }
      };
      var scheduleModelsList = function () {
        if (modelSearchTimer) clearTimeout(modelSearchTimer);
        modelSearchTimer = setTimeout(updateModelsList, 120);
      };
      searchModelsEl.addEventListener('compositionstart', function () { modelComposing = true; });
      searchModelsEl.addEventListener('compositionend', function () { modelComposing = false; scheduleModelsList(); });
      searchModelsEl.oninput = function () {
        if (modelComposing) return;
        scheduleModelsList();
      };
    }
  }

  function bindModelsProviderListEvents(saveCfg, scopeEl) {
    var root = scopeEl || document;
    root._pdmSaveCfg = saveCfg;
    if (root._pdmDelegated) return;
    root._pdmDelegated = true;

    var getSaveCfg = function () { return root._pdmSaveCfg || saveCfg; };
    var getActivePid = function () { return scopeEl ? (state.activeProviderDetailId || null) : null; };
    var notifyRefresh = function () {
      var ap = getActivePid();
      if (scopeEl && ap) {
        refreshProviderDetailModal(ap, getSaveCfg());
      } else {
        render();
      }
    };
    var getMediaSecForMod = function (mod) {
      var mc = state.mediaConfig || {};
      if (mod === 'image') return mc.imageGen;
      if (mod === 'video') return mc.videoGen;
      if (mod === 'tts') return mc.tts;
      if (mod === 'stt') return mc.stt;
      if (mod === 'realtime') return mc.realtimeVoice;
      return null;
    };

    var searchComposing = false;
    var searchTimers = {};
    var runProvSearch = function (inp) {
      if (!inp) return;
      var pid = inp.getAttribute('data-prov-model-search');
      if (!pid) return;
      state.providerModelSearches = state.providerModelSearches || {};
      state.providerModelSearches[pid] = inp.value;
      state.providerModelLimit = state.providerModelLimit || {};
      state.providerModelLimit[pid] = 0;
      refreshProviderModelsSlot(pid);
    };

    root.addEventListener('compositionstart', function (ev) {
      var inp = ev.target && ev.target.closest ? ev.target.closest('[data-prov-model-search]') : null;
      if (inp) searchComposing = true;
    });
    root.addEventListener('compositionend', function (ev) {
      var inp = ev.target && ev.target.closest ? ev.target.closest('[data-prov-model-search]') : null;
      if (!inp) return;
      searchComposing = false;
      var pid = inp.getAttribute('data-prov-model-search');
      if (searchTimers[pid]) clearTimeout(searchTimers[pid]);
      runProvSearch(inp);
    });
    root.addEventListener('input', function (ev) {
      var inp = ev.target && ev.target.closest ? ev.target.closest('[data-prov-model-search]') : null;
      if (!inp || searchComposing) return;
      var pid = inp.getAttribute('data-prov-model-search');
      if (searchTimers[pid]) clearTimeout(searchTimers[pid]);
      searchTimers[pid] = setTimeout(function () { runProvSearch(inp); }, 120);
    });

    root.addEventListener('change', async function (ev) {
      var target = ev.target;
      if (!target || !target.closest) return;
      var protoSel = target.closest('[data-key-protocol]');
      if (protoSel) {
        var pid = protoSel.getAttribute('data-key-protocol');
        var kid = protoSel.getAttribute('data-key-id');
        var proto = protoSel.value || 'any';
        var cfg = JSON.parse(JSON.stringify(state.modelResp.config));
        var prov = (cfg.providers || []).find(function (x) { return x.id === pid; });
        if (!prov || !Array.isArray(prov.apiKeys)) return;
        prov.apiKeys = prov.apiKeys.map(function (k) { return k.id === kid ? Object.assign({}, k, { protocol: proto }) : k; });
        await getSaveCfg()(cfg, false, { refreshMode: 'accounts' });
      }
    });

    root.addEventListener('click', async function (ev) {
      var tEl = ev.target;
      if (!tEl || !tEl.closest) return;
      var el;

      if ((el = tEl.closest('[data-toggle-secret-vis]'))) {
        var inpId = el.getAttribute('data-toggle-secret-vis');
        var sInp = inpId ? document.getElementById(inpId) : null;
        if (sInp) {
          var show = sInp.type === 'password';
          sInp.type = show ? 'text' : 'password';
          el.textContent = show ? t('隐藏', 'Hide') : t('显示', 'Show');
        }
        return;
      }

      if ((el = tEl.closest('[data-apply-default]'))) {
        if (ev.stopPropagation) ev.stopPropagation();
        var pidA = el.getAttribute('data-apply-default');
        var targetMod = el.getAttribute('data-apply-target');
        var modelId = el.getAttribute('data-apply-model');
        var dname = el.getAttribute('data-apply-name') || modelId;
        try {
          var resA = await api('/model/providers/' + encodeURIComponent(pidA) + '/apply-default', {
            method: 'POST',
            body: JSON.stringify({ target: targetMod, model: modelId, displayName: dname })
          });
          if (resA.config) state.modelResp.config = resA.config;
          if (resA.mediaConfig) state.mediaConfig = resA.mediaConfig;
          var labelMap = {
            chat: t('默认对话模型', 'default Chat model'),
            decision: t('快速决策门控 (decisionGate)', 'Decision Gate'),
            image: t('默认生图模型', 'default Image model'),
            video: t('默认视频模型', 'default Video model'),
            stt: t('默认语音识别 (STT)', 'default STT model'),
            tts: t('默认语音合成 (TTS)', 'default TTS model'),
            realtime: t('默认实时语音', 'default Realtime model')
          };
          toast(t('已设为', 'Set as ') + (labelMap[targetMod] || targetMod) + ': ' + dname, 'success');
          refreshProviderModelsSlot(pidA);
        } catch (err) { toast((err && err.message) || t('设置失败', 'Failed'), 'danger'); }
        return;
      }

      if ((el = tEl.closest('[data-toggle-model-chip]'))) {
        var pidC = el.getAttribute('data-toggle-model-chip');
        var midC = el.getAttribute('data-model-id');
        var mnameC = el.getAttribute('data-model-name') || midC;
        var mctxC = Number(el.getAttribute('data-model-ctx')) || 128000;
        var cfgC = JSON.parse(JSON.stringify(state.modelResp.config));
        var existingC = cfgC.profiles.find(function (pr) { return pr.providerId === pidC && pr.model === midC; });
        if (existingC) {
          if (cfgC.profiles.length <= 1) return toast(t('至少保留一个模型档案', 'Keep at least one profile'), 'warning');
          cfgC.profiles = cfgC.profiles.filter(function (pr) { return pr.id !== existingC.id; });
          pruneRemovedProfilesFromRoutes(cfgC);
        } else {
          var provC = cfgC.providers.find(function (p) { return p.id === pidC; });
          var liveEffC = getCatalogModelEfforts(pidC, midC);
          var profEffC = liveEffC ? ['default'].concat(liveEffC.filter(function (e) { return e !== 'default'; })) : ['default', 'low', 'medium', 'high'];
          cfgC.profiles.push({
            id: 'prof-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 5),
            name: ((provC && provC.name) || pidC) + ' · ' + mnameC,
            providerId: pidC,
            model: midC,
            efforts: profEffC,
            contextWindowTokens: mctxC,
            summaryThresholdTokens: Math.round(mctxC * 0.75)
          });
        }
        await getSaveCfg()(cfgC, false, { optimistic: true, refreshMode: 'models' });
        return;
      }

      if ((el = tEl.closest('[data-toggle-media-enabled]'))) {
        var pidM = el.getAttribute('data-toggle-media-enabled');
        var modM = el.getAttribute('data-media-mod');
        var midM = el.getAttribute('data-model-id');
        var cfgM = JSON.parse(JSON.stringify(state.modelResp.config));
        var provM = (cfgM.providers || []).find(function (x) { return x.id === pidM; });
        if (!provM) return;
        var catByModM = getProviderCatalogByModality(pidM, cfgM);
        var allModItemsM = catByModM[modM] || [];
        var curListM = getProviderMediaEnabledIds(provM, modM, allModItemsM, getMediaSecForMod(modM));
        var idxM = curListM.indexOf(midM);
        if (idxM >= 0) curListM.splice(idxM, 1);
        else curListM.push(midM);
        provM.enabledMediaModels = provM.enabledMediaModels || {};
        provM.enabledMediaModels[modM] = curListM;
        await getSaveCfg()(cfgM, false, { optimistic: true, refreshMode: 'models' });
        return;
      }

      if ((el = tEl.closest('[data-prov-filter]'))) {
        var pidF = el.getAttribute('data-prov-filter');
        var valF = el.getAttribute('data-filter-val') || 'provider';
        state.providerFilters = state.providerFilters || {};
        state.providerFilters[pidF] = valF;
        state.providerModelLimit = state.providerModelLimit || {};
        state.providerModelLimit[pidF] = 0;
        refreshProviderModelsSlot(pidF);
        return;
      }

      if ((el = tEl.closest('[data-expand-more-models]'))) {
        var pidEM = el.getAttribute('data-expand-more-models');
        var baseLim = Number(el.getAttribute('data-base-limit') || 18);
        state.providerModelLimit = state.providerModelLimit || {};
        var curLim = Number(state.providerModelLimit[pidEM] || 0);
        state.providerModelLimit[pidEM] = (curLim > baseLim ? curLim : baseLim) + 60;
        refreshProviderModelsSlot(pidEM);
        return;
      }

      if ((el = tEl.closest('[data-expand-all-models]'))) {
        var pidEA = el.getAttribute('data-expand-all-models');
        var totalEA = Number(el.getAttribute('data-total-count') || 9999);
        state.providerModelLimit = state.providerModelLimit || {};
        state.providerModelLimit[pidEA] = totalEA + 1;
        refreshProviderModelsSlot(pidEA);
        return;
      }

      if ((el = tEl.closest('[data-collapse-models]'))) {
        var pidCL = el.getAttribute('data-collapse-models');
        state.providerModelLimit = state.providerModelLimit || {};
        state.providerModelLimit[pidCL] = 0;
        refreshProviderModelsSlot(pidCL);
        return;
      }

      if ((el = tEl.closest('[data-toggle-model-expand]'))) {
        var pidEX = el.getAttribute('data-toggle-model-expand');
        state.providerModelLimit = state.providerModelLimit || {};
        state.providerModelLimit[pidEX] = Number(state.providerModelLimit[pidEX] || 0) > 0 ? 0 : 9999;
        refreshProviderModelsSlot(pidEX);
        return;
      }

      if ((el = tEl.closest('[data-toggle-media-expand]'))) {
        var mKey = el.getAttribute('data-toggle-media-expand');
        var nextLim = Number(el.getAttribute('data-media-next-limit') || 0);
        state.providerMediaLimit = state.providerMediaLimit || {};
        state.providerMediaLimit[mKey] = nextLim;
        refreshProviderModelsSlot(getActivePid() || mKey.split(':')[0]);
        return;
      }

      if ((el = tEl.closest('[data-prov-clear-filter]'))) {
        var pidCF = el.getAttribute('data-prov-clear-filter');
        state.providerModelSearches = state.providerModelSearches || {};
        state.providerModelSearches[pidCF] = '';
        state.providerFilters = state.providerFilters || {};
        state.providerFilters[pidCF] = 'provider';
        state.providerModelLimit = state.providerModelLimit || {};
        state.providerModelLimit[pidCF] = 0;
        var sInpCF = root.querySelector('[data-prov-model-search="' + pidCF + '"]');
        if (sInpCF) sInpCF.value = '';
        refreshProviderModelsSlot(pidCF);
        return;
      }

      if ((el = tEl.closest('[data-toggle-prof-list]'))) {
        var pidPL = el.getAttribute('data-toggle-prof-list');
        state.providerProfListOpen = state.providerProfListOpen || {};
        state.providerProfListOpen[pidPL] = !state.providerProfListOpen[pidPL];
        refreshProviderModelsSlot(pidPL);
        return;
      }

      if ((el = tEl.closest('[data-toggle-prov-adv]'))) {
        var pidAV = el.getAttribute('data-toggle-prov-adv');
        state.providerAdvOpen = state.providerAdvOpen || {};
        state.providerAdvOpen[pidAV] = !state.providerAdvOpen[pidAV];
        refreshProviderDetailModal(getActivePid() || pidAV, getSaveCfg(), { syncList: false });
        return;
      }

      if ((el = tEl.closest('[data-apply-ctx]'))) {
        var ctxVal = Number(el.getAttribute('data-ctx-val')) || 128000;
        var ctxInp = document.getElementById('pdmCtxInput');
        if (ctxInp) {
          ctxInp.value = (ctxVal >= 1000000 && ctxVal % 1000000 === 0 ? ((ctxVal / 1000000) + 'm') : (Math.round(ctxVal / 1000) + 'k'));
        }
        var ctxSibs = root.querySelectorAll('[data-apply-ctx]');
        for (var j1 = 0; j1 < ctxSibs.length; j1++) ctxSibs[j1].classList.toggle('active', ctxSibs[j1] === el);
        return;
      }

      if ((el = tEl.closest('[data-pdm-maxout-pill]'))) {
        var moVal = Number(el.getAttribute('data-pdm-maxout-pill') || 0);
        var moInp = document.getElementById('pdmMaxOutInput');
        if (moInp && moVal > 0) moInp.value = (moVal >= 1024 ? (Math.round(moVal / 1024) + 'k') : String(moVal));
        var moSibs = root.querySelectorAll('[data-pdm-maxout-pill]');
        for (var j2 = 0; j2 < moSibs.length; j2++) moSibs[j2].classList.toggle('active', moSibs[j2] === el);
        return;
      }

      if ((el = tEl.closest('[data-pdm-sum-pill]'))) {
        var smVal = Number(el.getAttribute('data-pdm-sum-pill') || 0);
        var smInp = document.getElementById('pdmSummaryThreshInput');
        if (smInp && smVal > 0) smInp.value = (smVal >= 1000000 && smVal % 1000000 === 0 ? ((smVal / 1000000) + 'm') : (Math.round(smVal / 1000) + 'k'));
        var smSibs = root.querySelectorAll('[data-pdm-sum-pill]');
        for (var j3 = 0; j3 < smSibs.length; j3++) smSibs[j3].classList.toggle('active', smSibs[j3] === el);
        return;
      }

      if ((el = tEl.closest('[data-toggle-add-key]'))) {
        var pidAK = el.getAttribute('data-toggle-add-key');
        state.providerAddKeyOpen = state.providerAddKeyOpen || {};
        state.providerAddKeyOpen[pidAK] = !state.providerAddKeyOpen[pidAK];
        state.providerEditKeyId = state.providerEditKeyId || {};
        state.providerEditKeyId[pidAK] = '';
        refreshProviderAccountsSlot(pidAK);
        return;
      }

      if ((el = tEl.closest('[data-submit-add-key]'))) {
        var pidSAK = el.getAttribute('data-submit-add-key');
        var valEl = document.getElementById('newApiKeyVal_' + pidSAK);
        var secret = cleanApiKeyInput(valEl ? valEl.value : '');
        if (!secret) return toast(t('请输入 API 密钥', 'Enter an API key'), 'warning');
        if (isLikelyUrlAsApiKey(secret)) return toast(t('API Key 不能是网址，请粘贴有效的 API 密钥 (例如 sk-or-v1-...)', 'API Key cannot be a URL'), 'warning');
        var label = (document.getElementById('newApiKeyLabel_' + pidSAK) || {}).value || '';
        var proto = (document.getElementById('newApiKeyProto_' + pidSAK) || {}).value || 'any';
        var conc = Number((document.getElementById('newApiKeyConc_' + pidSAK) || {}).value || 0);
        var spend = Number((document.getElementById('newApiKeySpend_' + pidSAK) || {}).value || 0);
        var cfgK = JSON.parse(JSON.stringify(state.modelResp.config));
        var provK = (cfgK.providers || []).find(function (x) { return x.id === pidSAK; });
        if (!provK) return;
        var listK = Array.isArray(provK.apiKeys) ? provK.apiKeys.slice() : [];
        if (listK.length === 0 && provK.hasApiKey) {
          listK.push({ id: 'key-primary', protocol: 'any', active: false });
        }
        listK.forEach(function (k) { k.active = false; });
        listK.push({
          id: 'key-' + Date.now().toString(36),
          label: label.trim() || undefined,
          apiKey: secret,
          protocol: proto,
          concurrencyLimit: conc > 0 ? Math.round(conc) : undefined,
          spendLimitUsd: spend > 0 ? spend : undefined,
          active: true
        });
        provK.apiKeys = listK;
        state.providerAddKeyOpen = state.providerAddKeyOpen || {};
        state.providerAddKeyOpen[pidSAK] = false;
        if (state.providerCredits) delete state.providerCredits[pidSAK];
        if (state.providerLastTestResult) delete state.providerLastTestResult[pidSAK];
        await getSaveCfg()(cfgK, t('已添加 API 密钥', 'API key added'), { refreshMode: 'accounts' });
        return;
      }

      if ((el = tEl.closest('[data-edit-key-inline]'))) {
        var pidEK = el.getAttribute('data-edit-key-inline');
        var kidEK = el.getAttribute('data-key-id') || '';
        state.providerEditKeyId = state.providerEditKeyId || {};
        state.providerEditKeyId[pidEK] = state.providerEditKeyId[pidEK] === kidEK ? '' : kidEK;
        state.providerAddKeyOpen = state.providerAddKeyOpen || {};
        state.providerAddKeyOpen[pidEK] = false;
        refreshProviderAccountsSlot(pidEK);
        return;
      }

      if ((el = tEl.closest('[data-cancel-edit-key]'))) {
        var pidCK = el.getAttribute('data-cancel-edit-key');
        state.providerEditKeyId = state.providerEditKeyId || {};
        state.providerEditKeyId[pidCK] = '';
        refreshProviderAccountsSlot(pidCK);
        return;
      }

      if ((el = tEl.closest('[data-submit-edit-key]'))) {
        var pidSEK = el.getAttribute('data-submit-edit-key');
        var kidSEK = el.getAttribute('data-key-id') || '';
        var eValEl = document.getElementById('editApiKeyVal_' + pidSEK + '_' + kidSEK);
        var eSecret = cleanApiKeyInput(eValEl ? eValEl.value : '');
        if (eSecret && isLikelyUrlAsApiKey(eSecret)) {
          return toast(t('API Key 不能是网址，请粘贴有效的 API 密钥 (例如 sk-or-v1-...)', 'API Key cannot be a URL'), 'warning');
        }
        var eLabel = ((document.getElementById('editApiKeyLabel_' + pidSEK + '_' + kidSEK) || {}).value || '').trim();
        var eProto = (document.getElementById('editApiKeyProto_' + pidSEK + '_' + kidSEK) || {}).value || 'any';
        var eConcRaw = ((document.getElementById('editApiKeyConc_' + pidSEK + '_' + kidSEK) || {}).value || '').trim();
        var eSpendRaw = ((document.getElementById('editApiKeySpend_' + pidSEK + '_' + kidSEK) || {}).value || '').trim();
        var eConc = eConcRaw === '' ? null : Number(eConcRaw);
        var eSpend = eSpendRaw === '' ? null : Number(eSpendRaw);
        var cfgEK = JSON.parse(JSON.stringify(state.modelResp.config));
        var provEK = (cfgEK.providers || []).find(function (x) { return x.id === pidSEK; });
        if (!provEK) return;
        var listEK = Array.isArray(provEK.apiKeys) && provEK.apiKeys.length > 0
          ? provEK.apiKeys.slice()
          : [{ id: kidSEK || 'key-primary', protocol: eProto, active: true }];
        var updatedActive = false;
        listEK = listEK.map(function (k, idx) {
          if (k.id !== kidSEK && !(kidSEK === 'key-primary' && listEK.length === 1 && idx === 0)) return k;
          var nextEntry = Object.assign({}, k, {
            label: eLabel || null,
            protocol: eProto,
            concurrencyLimit: eConc === null ? null : (eConc > 0 ? Math.round(eConc) : 0),
            spendLimitUsd: eSpend === null ? null : (eSpend > 0 ? eSpend : 0)
          });
          if (eSecret) {
            nextEntry.apiKey = eSecret;
            delete nextEntry.keyPreview;
          }
          if (k.active !== false) updatedActive = true;
          return nextEntry;
        });
        provEK.apiKeys = listEK;
        if (eSecret && (updatedActive || listEK.length === 1)) {
          provEK.apiKey = eSecret;
          delete provEK.keyPreview;
        }
        state.providerEditKeyId = state.providerEditKeyId || {};
        state.providerEditKeyId[pidSEK] = '';
        if (eSecret) {
          if (state.providerCredits) delete state.providerCredits[pidSEK];
          if (state.providerLastTestResult) delete state.providerLastTestResult[pidSEK];
        }
        await getSaveCfg()(cfgEK, t('密钥已更新', 'API key updated'), { refreshMode: 'accounts' });
        return;
      }

      if ((el = tEl.closest('[data-key-activate]'))) {
        var pidKA = el.getAttribute('data-key-activate');
        var kidKA = el.getAttribute('data-key-id');
        var cfgKA = JSON.parse(JSON.stringify(state.modelResp.config));
        var provKA = (cfgKA.providers || []).find(function (x) { return x.id === pidKA; });
        if (!provKA || !Array.isArray(provKA.apiKeys)) return;
        provKA.apiKeys = provKA.apiKeys.map(function (k) { return Object.assign({}, k, { active: k.id === kidKA }); });
        if (state.providerCredits) delete state.providerCredits[pidKA];
        if (state.providerLastTestResult) delete state.providerLastTestResult[pidKA];
        await getSaveCfg()(cfgKA, t('已切换当前使用密钥', 'Switched active key'), { refreshMode: 'accounts' });
        return;
      }

      if ((el = tEl.closest('[data-key-del]'))) {
        var pidKD = el.getAttribute('data-key-del');
        var kidKD = el.getAttribute('data-key-id');
        var cfgKD = JSON.parse(JSON.stringify(state.modelResp.config));
        var provKD = (cfgKD.providers || []).find(function (x) { return x.id === pidKD; });
        if (!provKD || !Array.isArray(provKD.apiKeys)) return;
        provKD.apiKeys = provKD.apiKeys.filter(function (k) { return k.id !== kidKD; });
        if (provKD.apiKeys.length > 0 && !provKD.apiKeys.some(function (k) { return k.active; })) {
          provKD.apiKeys[0].active = true;
        }
        await getSaveCfg()(cfgKD, t('已移除密钥', 'Removed API key'), { refreshMode: 'accounts' });
        return;
      }

      if ((el = tEl.closest('[data-key-copy]'))) {
        var copyVal = el.getAttribute('data-key-copy') || '';
        if (navigator.clipboard && copyVal) navigator.clipboard.writeText(copyVal).catch(function () {});
        toast(t('已复制密钥掩码标识', 'Copied key mask'), 'info');
        return;
      }

      if ((el = tEl.closest('[data-check-or-credits]'))) {
        var pidCR = el.getAttribute('data-check-or-credits');
        var kidCR = el.getAttribute('data-key-id') || '';
        state.providerCredits = state.providerCredits || {};
        state.providerCredits[pidCR] = { loading: true };
        refreshProviderAccountsSlot(pidCR);
        try {
          var resCR = await api('/model/providers/' + encodeURIComponent(pidCR) + '/credits', {
            method: 'POST',
            body: JSON.stringify({ keyId: kidCR || undefined })
          });
          state.providerCredits[pidCR] = resCR;
        } catch (err) {
          state.providerCredits[pidCR] = { ok: false, error: (err && err.message) || t('查询失败', 'Failed') };
        }
        refreshProviderAccountsSlot(pidCR);
        return;
      }

      if ((el = tEl.closest('[data-test-profile]'))) {
        var prIdT = el.getAttribute('data-test-profile');
        if (!prIdT) return;
        var origTxt = el.textContent;
        el.disabled = true;
        el.textContent = t('测试中...', 'Testing...');
        var testRes;
        try {
          testRes = await api('/model/test', { method: 'POST', body: JSON.stringify({ profileId: prIdT }) });
        } catch (e) {
          testRes = { ok: false, error: (e && e.message) || t('测试失败', 'Test failed') };
        }
        state.profileTestResults[prIdT] = testRes;
        var apT = getActivePid();
        if (apT) {
          state.providerLastTestResult = state.providerLastTestResult || {};
          state.providerLastTestResult[apT] = testRes;
        }
        if (testRes && testRes.ok) {
          toast(t('测试成功 (', 'Test OK (') + String(testRes.latencyMs || 0) + 'ms)' + (testRes.replyPreview ? (': ' + String(testRes.replyPreview).slice(0, 60)) : ''), 'success');
        } else {
          toast(t('测试失败：', 'Test failed: ') + String((testRes && (testRes.error || testRes.message)) || 'Error').slice(0, 140), 'danger');
        }
        el.disabled = false;
        el.textContent = origTxt;
        if (apT) refreshProviderModelsSlot(apT);
        else notifyRefresh();
        return;
      }

      if ((el = tEl.closest('[data-prov-add-model]'))) {
        var pidAM = el.getAttribute('data-prov-add-model');
        var inpAM = (scopeEl && scopeEl.querySelector('#addModelInput_' + pidAM)) || document.getElementById('addModelInput_' + pidAM);
        var midAM = inpAM ? inpAM.value.trim() : '';
        if (!midAM) return toast(t('请输入模型 ID', 'Enter a model ID'), 'warning');
        try {
          var resAM = await api('/model/providers/' + encodeURIComponent(pidAM) + '/custom-model', {
            method: 'POST',
            body: JSON.stringify({ model: midAM, enableProfile: true })
          });
          if (resAM.syncedCatalog) {
            state.syncedCatalogs = state.syncedCatalogs || {};
            state.syncedCatalogs[pidAM] = resAM.syncedCatalog;
          }
          if (resAM.config) state.modelResp.config = resAM.config;
          if (inpAM) inpAM.value = '';
          toast(t('已添加模型: ', 'Added model: ') + midAM, 'success');
          refreshProviderModelsSlot(pidAM);
        } catch (err) { toast((err && err.message) || t('添加失败', 'Add failed'), 'danger'); }
        return;
      }

      if ((el = tEl.closest('[data-sync-provider], [data-sync-provider-inline]'))) {
        var pidSP = el.getAttribute('data-sync-provider') || el.getAttribute('data-sync-provider-inline');
        el.disabled = true;
        try {
          var resSP;
          try {
            resSP = await api('/model/sync', { method: 'POST', body: JSON.stringify({ providerId: pidSP, autoImportChatProfiles: true }) });
          } catch (err) {
            resSP = await api('/model/catalog', { method: 'POST', body: JSON.stringify({ providerId: pidSP }) });
          }
          if (resSP.syncedCatalog) {
            state.syncedCatalogs = state.syncedCatalogs || {};
            state.syncedCatalogs[pidSP] = resSP.syncedCatalog;
          }
          if (resSP.config) state.modelResp.config = resSP.config;
          var idsSP = resSP.modelIds || (resSP.models || []).map(function (m) { return m.id; });
          toast(t('已同步模型数: ', 'Synced models: ') + idsSP.length, 'success');
          if (el.hasAttribute('data-sync-provider') && !resSP.syncedCatalog && idsSP.length > 0) {
            openSyncedModelsModal(pidSP, idsSP);
          } else {
            notifyRefresh();
          }
        } catch (e) { toast((e && e.message) || t('同步失败', 'Sync failed'), 'danger'); }
        finally { el.disabled = false; }
        return;
      }

      if ((el = tEl.closest('[data-prov-select-all]'))) {
        var pidSA = el.getAttribute('data-prov-select-all');
        var cfgSA = JSON.parse(JSON.stringify(state.modelResp.config));
        var provSA = cfgSA.providers.find(function (p) { return p.id === pidSA; });
        var catByModSA = getProviderCatalogByModality(pidSA, cfgSA);
        var profileByModelSA = {};
        cfgSA.profiles.filter(function (pr) { return pr.providerId === pidSA; }).forEach(function (pr) { profileByModelSA[pr.model] = pr; });
        var curFilterSA = (state.providerFilters && state.providerFilters[pidSA]) || 'provider';
        var searchQSA = (state.providerModelSearches && state.providerModelSearches[pidSA]) || '';
        var visibleChatSA = filterProviderModelsList(catByModSA.chat, {
          filter: curFilterSA,
          searchQ: searchQSA,
          modality: 'chat',
          isSelectedFn: function (m) { return Boolean(profileByModelSA[m.id]); }
        });
        var MAX_BULK_CHAT = 80;
        var targetListSA = visibleChatSA.slice(0, MAX_BULK_CHAT);
        var addedSA = 0;
        targetListSA.forEach(function (m) {
          if (!cfgSA.profiles.some(function (pr) { return pr.providerId === pidSA && pr.model === m.id; })) {
            var ctxSA = m.contextWindowTokens || 128000;
            var profEffSA = (Array.isArray(m.efforts) && m.efforts.length > 0)
              ? ['default'].concat(m.efforts.filter(function (e) { return e !== 'default'; }))
              : ['default', 'low', 'medium', 'high'];
            cfgSA.profiles.push({
              id: 'prof-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6),
              name: ((provSA && provSA.name) || pidSA) + ' · ' + (m.displayName || m.id),
              providerId: pidSA,
              model: m.id,
              efforts: profEffSA,
              contextWindowTokens: ctxSA,
              summaryThresholdTokens: Math.round(ctxSA * 0.75)
            });
            addedSA++;
          }
        });
        if (addedSA === 0) return toast(t('当前筛选下的对话模型已全部选中', 'All visible chat models already selected'), 'info');
        var msgSA = visibleChatSA.length > MAX_BULK_CHAT
          ? t('已选中前 ' + addedSA + ' 个对话模型（上限 ' + MAX_BULK_CHAT + '，可先搜索筛选）', 'Selected ' + addedSA + ' chat models (cap ' + MAX_BULK_CHAT + ', filter to narrow)')
          : t('已选中 ' + addedSA + ' 个对话模型', 'Selected ' + addedSA + ' chat models');
        await getSaveCfg()(cfgSA, msgSA, { optimistic: true, refreshMode: 'models' });
        return;
      }

      if ((el = tEl.closest('[data-prov-clear-all]'))) {
        var pidCA = el.getAttribute('data-prov-clear-all');
        var cfgCA = JSON.parse(JSON.stringify(state.modelResp.config));
        var catByModCA = getProviderCatalogByModality(pidCA, cfgCA);
        var profileByModelCA = {};
        cfgCA.profiles.filter(function (pr) { return pr.providerId === pidCA; }).forEach(function (pr) { profileByModelCA[pr.model] = pr; });
        var curFilterCA = (state.providerFilters && state.providerFilters[pidCA]) || 'provider';
        var searchQCA = (state.providerModelSearches && state.providerModelSearches[pidCA]) || '';
        var visibleChatCA = filterProviderModelsList(catByModCA.chat, {
          filter: curFilterCA,
          searchQ: searchQCA,
          modality: 'chat',
          isSelectedFn: function (m) { return Boolean(profileByModelCA[m.id]); }
        });
        var targetModelSetCA = {};
        visibleChatCA.forEach(function (m) { targetModelSetCA[m.id] = true; });
        var defPidCA = cfgCA.defaultRoute && cfgCA.defaultRoute.profileId;
        var keptDefaultCA = false;
        var removedCA = 0;
        var nextProfilesCA = cfgCA.profiles.filter(function (pr) {
          if (pr.providerId !== pidCA || !targetModelSetCA[pr.model]) return true;
          if (pr.id === defPidCA) {
            keptDefaultCA = true;
            return true;
          }
          removedCA++;
          return false;
        });
        if (nextProfilesCA.length === 0) {
          return toast(t('至少保留 1 个系统默认模型档案', 'Keep at least 1 default model profile'), 'warning');
        }
        if (removedCA === 0) {
          return toast(keptDefaultCA
            ? t('默认主模型保留未取消，当前无其他可取消模型', 'Default primary model is kept; no other models to clear')
            : t('当前筛选下无可取消的对话模型', 'No selected chat models in current filter'), 'info');
        }
        cfgCA.profiles = nextProfilesCA;
        pruneRemovedProfilesFromRoutes(cfgCA);
        var msgCA = keptDefaultCA
          ? t('已取消 ' + removedCA + ' 个对话模型（默认主模型保留未取消）', 'Cleared ' + removedCA + ' chat models (default kept)')
          : t('已取消 ' + removedCA + ' 个对话模型', 'Cleared ' + removedCA + ' chat models');
        await getSaveCfg()(cfgCA, msgCA, { optimistic: true, refreshMode: 'models' });
        return;
      }

      if ((el = tEl.closest('[data-media-select-all]'))) {
        var pidMS = el.getAttribute('data-media-select-all');
        var modMS = el.getAttribute('data-media-mod');
        var cfgMS = JSON.parse(JSON.stringify(state.modelResp.config));
        var provMS = (cfgMS.providers || []).find(function (x) { return x.id === pidMS; });
        if (!provMS) return;
        var catByModMS = getProviderCatalogByModality(pidMS, cfgMS);
        var allModItemsMS = catByModMS[modMS] || [];
        var curListMS = getProviderMediaEnabledIds(provMS, modMS, allModItemsMS, getMediaSecForMod(modMS));
        var enabledSetMS = {};
        curListMS.forEach(function (id) { enabledSetMS[id] = true; });
        var curFilterMS = (state.providerFilters && state.providerFilters[pidMS]) || 'provider';
        var searchQMS = (state.providerModelSearches && state.providerModelSearches[pidMS]) || '';
        var visibleItemsMS = filterProviderModelsList(allModItemsMS, {
          filter: curFilterMS,
          searchQ: searchQMS,
          modality: modMS,
          isSelectedFn: function (m) { return Boolean(enabledSetMS[m.id]); }
        });
        var addedMS = 0;
        visibleItemsMS.forEach(function (m) {
          if (!enabledSetMS[m.id]) {
            enabledSetMS[m.id] = true;
            curListMS.push(m.id);
            addedMS++;
          }
        });
        provMS.enabledMediaModels = provMS.enabledMediaModels || {};
        provMS.enabledMediaModels[modMS] = curListMS;
        if (addedMS === 0) return toast(t('当前列表已全部选中', 'All visible models already selected'), 'info');
        await getSaveCfg()(cfgMS, t('已选中 ' + addedMS + ' 个模型', 'Selected ' + addedMS + ' models'), { optimistic: true, refreshMode: 'models' });
        return;
      }

      if ((el = tEl.closest('[data-media-clear-all]'))) {
        var pidMC = el.getAttribute('data-media-clear-all');
        var modMC = el.getAttribute('data-media-mod');
        var cfgMC = JSON.parse(JSON.stringify(state.modelResp.config));
        var provMC = (cfgMC.providers || []).find(function (x) { return x.id === pidMC; });
        if (!provMC) return;
        var catByModMC = getProviderCatalogByModality(pidMC, cfgMC);
        var allModItemsMC = catByModMC[modMC] || [];
        var curListMC = getProviderMediaEnabledIds(provMC, modMC, allModItemsMC, getMediaSecForMod(modMC));
        var enabledSetMC = {};
        curListMC.forEach(function (id) { enabledSetMC[id] = true; });
        var curFilterMC = (state.providerFilters && state.providerFilters[pidMC]) || 'provider';
        var searchQMC = (state.providerModelSearches && state.providerModelSearches[pidMC]) || '';
        var visibleItemsMC = filterProviderModelsList(allModItemsMC, {
          filter: curFilterMC,
          searchQ: searchQMC,
          modality: modMC,
          isSelectedFn: function (m) { return Boolean(enabledSetMC[m.id]); }
        });
        var removeSetMC = {};
        visibleItemsMC.forEach(function (m) { removeSetMC[m.id] = true; });
        var nextListMC = curListMC.filter(function (id) { return !removeSetMC[id]; });
        var removedMC = curListMC.length - nextListMC.length;
        provMC.enabledMediaModels = provMC.enabledMediaModels || {};
        provMC.enabledMediaModels[modMC] = nextListMC;
        if (removedMC === 0 && curListMC.length === 0) return toast(t('当前没有已选中的模型', 'No models selected'), 'info');
        await getSaveCfg()(cfgMC, t('已取消选中 ' + removedMC + ' 个模型', 'Cleared ' + removedMC + ' models'), { optimistic: true, refreshMode: 'models' });
        return;
      }

      if ((el = tEl.closest('[data-add-profile-for]'))) {
        openProfileModal(null, el.getAttribute('data-add-profile-for'));
        return;
      }

      if ((el = tEl.closest('[data-edit-profile]'))) {
        var prIdEP = el.getAttribute('data-edit-profile');
        var profEP = (state.modelResp.config.profiles || []).find(function (p) { return p.id === prIdEP; });
        if (profEP) openProfileModal(profEP, profEP.providerId);
        return;
      }

      if ((el = tEl.closest('[data-edit-provider]'))) {
        var pidEP = el.getAttribute('data-edit-provider');
        var provEP = state.modelResp.config.providers.find(function (p) { return p.id === pidEP; });
        openProviderModal(provEP || null);
        return;
      }

      if ((el = tEl.closest('[data-del-provider]'))) {
        var pidDP = el.getAttribute('data-del-provider');
        var provDP = (state.modelResp.config.providers || []).find(function (p) { return p.id === pidDP; });
        confirmModal({
          title: t('删除模型服务商', 'Delete Provider'),
          message: t('确定删除服务商「' + ((provDP && provDP.name) || pidDP) + '」及其下所有模型档案吗？', 'Delete provider "' + ((provDP && provDP.name) || pidDP) + '" and all of its model profiles?'),
          confirmLabel: t('删除', 'Delete'),
          cancelLabel: t('取消', 'Cancel'),
          danger: true,
          onConfirm: async function () {
            var cfgDP = JSON.parse(JSON.stringify(state.modelResp.config));
            cfgDP.providers = cfgDP.providers.filter(function (p) { return p.id !== pidDP; });
            cfgDP.profiles = cfgDP.profiles.filter(function (pr) { return pr.providerId !== pidDP; });
            if (cfgDP.profiles.length === 0) return toast(t('至少保留一个模型档案', 'Keep at least one profile'), 'danger');
            pruneRemovedProfilesFromRoutes(cfgDP);
            await getSaveCfg()(cfgDP);
          }
        });
        return;
      }

      if ((el = tEl.closest('[data-add-custom-modality]'))) {
        var pidCM = el.getAttribute('data-add-custom-modality');
        var modCM = el.getAttribute('data-modality') || 'image';
        var bodyCM =
          '<form id="customModForm">' +
          '<div class="field-group"><label class="field-label">' + esc(t('模型 ID', 'Model ID')) + '</label><input class="input mono" id="cmModelId" placeholder="gpt-image-1 / whisper-1 / tts-1" required /></div>' +
          '<div class="field-group"><label class="field-label">' + esc(t('显示名称 (可选)', 'Display Name (optional)')) + '</label><input class="input" id="cmDisplayName" /></div>' +
          '<div class="field-group"><label class="row" style="gap:8px;font-size:13px">' + switchHtml('cmApplyNow', true) + '<span>' + esc(t('添加后立即设为默认', 'Apply as default immediately')) + '</span></label></div>' +
          '<div class="row" style="justify-content:flex-end;margin-top:14px"><button type="submit" class="btn btn-sm">' + esc(t('添加', 'Add')) + '</button></div>' +
          '</form>';
        openModal(t('添加 ', 'Add ') + modCM.toUpperCase() + t(' 模型', ' model'), bodyCM, function (close) {
          document.getElementById('customModForm').onsubmit = async function (e) {
            e.preventDefault();
            var midCM = document.getElementById('cmModelId').value.trim();
            var dnmCM = document.getElementById('cmDisplayName').value.trim();
            var applyNow = Boolean(document.getElementById('cmApplyNow') && document.getElementById('cmApplyNow').checked);
            try {
              var resCM = await api('/model/providers/' + encodeURIComponent(pidCM) + '/custom-model', {
                method: 'POST',
                body: JSON.stringify({ model: midCM, modality: modCM, displayName: dnmCM || undefined })
              });
              if (resCM.syncedCatalog) {
                state.syncedCatalogs = state.syncedCatalogs || {};
                state.syncedCatalogs[pidCM] = resCM.syncedCatalog;
              }
              if (applyNow) {
                var aRes = await api('/model/providers/' + encodeURIComponent(pidCM) + '/apply-default', {
                  method: 'POST',
                  body: JSON.stringify({ target: modCM, model: midCM, displayName: dnmCM || midCM })
                });
                if (aRes.mediaConfig) state.mediaConfig = aRes.mediaConfig;
              }
              close();
              toast(t('已添加并生效: ', 'Added: ') + midCM, 'success');
              render();
            } catch (err) { toast((err && err.message) || t('添加失败', 'Add failed'), 'danger'); }
          };
        });
        return;
      }

      if ((el = tEl.closest('[data-sync-pricing-catalog]'))) {
        el.disabled = true;
        try {
          var resPR = await api('/model/pricing/sync', { method: 'POST', body: JSON.stringify({ force: true }) });
          if (resPR.config) state.modelResp = Object.assign({}, state.modelResp, { config: resPR.config, pricingCatalogMeta: resPR.pricingCatalogMeta || resPR.meta });
          if (resPR.syncedCatalogs) state.syncedCatalogs = resPR.syncedCatalogs;
          if (resPR.ok) {
            toast(t('已同步 models.dev 价格表: ', 'Synced models.dev prices: ') + (resPR.meta ? resPR.meta.modelCount : 0) + t(' 款模型', ' models'), 'success');
          } else {
            toast(resPR.error || t('价格表同步失败', 'Pricing sync failed'), 'danger');
          }
          notifyRefresh();
        } catch (err) {
          toast((err && err.message) || t('价格表同步失败', 'Pricing sync failed'), 'danger');
        } finally {
          el.disabled = false;
        }
        return;
      }

      if ((el = tEl.closest('[data-quick-tune-profile]'))) {
        if (ev.stopPropagation) ev.stopPropagation();
        var prIdQT = el.getAttribute('data-quick-tune-profile');
        if (prIdQT) openQuickModelTuningModal(prIdQT);
        return;
      }

      if ((el = tEl.closest('[data-default-profile]'))) {
        var prIdDF = el.getAttribute('data-default-profile');
        var cfgDF = JSON.parse(JSON.stringify(state.modelResp.config));
        cfgDF.defaultRoute = cfgDF.defaultRoute || { profileId: prIdDF, effort: 'default', fallbacks: [] };
        cfgDF.defaultRoute.profileId = prIdDF;
        await getSaveCfg()(cfgDF);
        return;
      }

      if ((el = tEl.closest('[data-del-profile]'))) {
        var prIdDL = el.getAttribute('data-del-profile');
        var profDL = (state.modelResp.config.profiles || []).find(function (p) { return p.id === prIdDL; });
        confirmModal({
          title: t('删除模型档案', 'Delete Model Profile'),
          message: t('确定删除模型档案「' + ((profDL && profDL.name) || prIdDL) + '」吗？引用它的路由会自动清理。', 'Delete model profile "' + ((profDL && profDL.name) || prIdDL) + '"? Routes referencing it will be pruned.'),
          confirmLabel: t('删除', 'Delete'),
          cancelLabel: t('取消', 'Cancel'),
          danger: true,
          onConfirm: async function () {
            var cfgDL = JSON.parse(JSON.stringify(state.modelResp.config));
            var nextProfilesDL = cfgDL.profiles.filter(function (pr) { return pr.id !== prIdDL; });
            if (nextProfilesDL.length === 0) return toast(t('至少保留一个模型档案', 'Keep at least one profile'), 'danger');
            cfgDL.profiles = nextProfilesDL;
            pruneRemovedProfilesFromRoutes(cfgDL);
            await getSaveCfg()(cfgDL);
          }
        });
        return;
      }

      if (scopeEl) {
        if ((el = tEl.closest('[data-oauth-start]'))) {
          var opidS = el.getAttribute('data-oauth-start');
          var tplS = (state.subscriptionCatalog || []).find(function (x) { return x.oauthProviderId === opidS; })
            || (state.oauthCatalog || []).find(function (x) { return x.oauthProviderId === opidS; });
          if (tplS) openOAuthOnboardingModal(tplS);
          return;
        }
        if ((el = tEl.closest('[data-oauth-activate]'))) {
          var aidA = el.getAttribute('data-oauth-activate');
          try {
            await api('/model/oauth/accounts/' + encodeURIComponent(aidA) + '/activate', { method: 'POST', body: '{}' });
            toast(t('已切换当前使用账号', 'Switched active account'), 'success');
            await loadModels();
            notifyRefresh();
          } catch (err) { toast((err && err.message) || t('切换失败', 'Failed'), 'danger'); }
          return;
        }
        if ((el = tEl.closest('[data-oauth-refresh]'))) {
          var aidR = el.getAttribute('data-oauth-refresh');
          try {
            await api('/model/oauth/accounts/' + encodeURIComponent(aidR) + '/refresh', { method: 'POST', body: '{}' });
            toast(t('OAuth 令牌已刷新', 'OAuth token refreshed'), 'success');
            await loadModels();
            notifyRefresh();
          } catch (err) { toast((err && err.message) || t('刷新失败', 'Failed'), 'danger'); }
          return;
        }
        if ((el = tEl.closest('[data-oauth-disconnect]'))) {
          var aidD = el.getAttribute('data-oauth-disconnect');
          confirmModal({
            title: t('断开 OAuth 账号', 'Disconnect OAuth Account'),
            message: t('确定断开该 OAuth 授权账号吗？', 'Disconnect this OAuth account?'),
            confirmLabel: t('断开', 'Disconnect'),
            cancelLabel: t('取消', 'Cancel'),
            danger: true,
            onConfirm: async function () {
              await api('/model/oauth/accounts/' + encodeURIComponent(aidD), { method: 'DELETE' });
              toast(t('OAuth 账号已断开', 'OAuth account disconnected'), 'info');
              await loadModels();
              notifyRefresh();
            }
          });
          return;
        }
        if ((el = tEl.closest('[data-oauth-export]'))) {
          var aidE = el.getAttribute('data-oauth-export');
          window.open('/admin/api/model/oauth/accounts/' + encodeURIComponent(aidE) + '/export?download=1', '_blank', 'noopener');
          return;
        }
        if ((el = tEl.closest('[data-oauth-remote]'))) {
          var opidR = el.getAttribute('data-oauth-remote');
          var tplR = (state.subscriptionCatalog || []).find(function (x) { return x.oauthProviderId === opidR; })
            || (state.oauthCatalog || []).find(function (x) { return x.oauthProviderId === opidR; });
          if (tplR) openOAuthOnboardingModal(tplR);
          return;
        }
        if ((el = tEl.closest('[data-oauth-import-for]'))) {
          var fi = document.createElement('input');
          fi.type = 'file';
          fi.accept = '.json,application/json';
          fi.onchange = async function () {
            var file = fi.files && fi.files[0];
            if (!file) return;
            try {
              var parsed = JSON.parse(await file.text());
              var resI = await api('/model/oauth/accounts/import', { method: 'POST', body: JSON.stringify(parsed) });
              toast(t('账号导入成功，已同步模型数: ', 'Account imported, synced models: ') + (resI.syncedModelsCount || 0), 'success');
              await loadModels();
              notifyRefresh();
            } catch (err) { toast((err && err.message) || t('导入失败', 'Import failed'), 'danger'); }
          };
          fi.click();
          return;
        }
      }
    });
  }

  function bindModelEvents() {
    var saveCfg = async function (nextCfg) {
      state.modelResp = await api('/model', { method: 'PUT', body: JSON.stringify(nextCfg) });
      toast(t('模型与路由配置已应用', 'Model routing applied'), 'success');
      render();
    };

    var subTabBtns = document.querySelectorAll('[data-models-subtab]');
    for (var st = 0; st < subTabBtns.length; st++) {
      subTabBtns[st].onclick = async function () {
        var nextTab = this.getAttribute('data-models-subtab') || 'providers';
        state.modelsSubTab = nextTab;
        if (nextTab === 'routing' && (!state.bots || state.bots.length === 0) && !state.botsLoading) {
          state.botsLoading = true;
          render();
          try {
            var br = await api('/agents').catch(function () { return { agents: [] }; });
            state.bots = br.agents || [];
          } finally {
            state.botsLoading = false;
          }
        }
        render();
      };
    }

    var heroPickerBtn = document.getElementById('heroModelPickerBtn');
    if (heroPickerBtn) {
      heroPickerBtn.onclick = function () {
        var curDef = (state.modelResp && state.modelResp.config && state.modelResp.config.defaultRoute && state.modelResp.config.defaultRoute.profileId) || '';
        openModelPickerPopover(heroPickerBtn, {
          selectedProfileId: curDef,
          onSelect: async function (nextProfileId) {
            if (!nextProfileId) return;
            var cfg = JSON.parse(JSON.stringify(state.modelResp.config));
            cfg.defaultRoute = cfg.defaultRoute || { profileId: nextProfileId, effort: 'default', fallbacks: [] };
            cfg.defaultRoute.profileId = nextProfileId;
            await saveCfg(cfg);
          }
        });
      };
    }

    var syncPricingHeaderBtn = document.getElementById('syncPricingCatalogBtn');
    if (syncPricingHeaderBtn) {
      syncPricingHeaderBtn.onclick = async function () {
        syncPricingHeaderBtn.disabled = true;
        try {
          var sRes = await api('/model/pricing/sync', { method: 'POST', body: JSON.stringify({ force: true }) });
          if (sRes.config) state.modelResp = Object.assign({}, state.modelResp, { config: sRes.config, pricingCatalogMeta: sRes.pricingCatalogMeta || sRes.meta });
          if (sRes.syncedCatalogs) state.syncedCatalogs = sRes.syncedCatalogs;
          if (sRes.ok) {
            toast(t('已同步 models.dev 价格表: ', 'Synced models.dev prices: ') + (sRes.meta ? sRes.meta.modelCount : 0) + t(' 款模型', ' models'), 'success');
          } else {
            toast(sRes.error || t('价格表同步失败', 'Pricing sync failed'), 'danger');
          }
          render();
        } catch (err) {
          toast((err && err.message) || t('价格表同步失败', 'Pricing sync failed'), 'danger');
        } finally {
          syncPricingHeaderBtn.disabled = false;
        }
      };
    }

    var activeDefProfId = (state.modelResp && state.modelResp.config && state.modelResp.config.defaultRoute && state.modelResp.config.defaultRoute.profileId) || '';
    var activeDefProf = ((state.modelResp && state.modelResp.config && state.modelResp.config.profiles) || []).find(function (x) { return x.id === activeDefProfId; }) || null;
    var triggerHeroLookup = async function () {
      if (!activeDefProf) return;
      if (state.heroRefLookup && state.heroRefLookup.model === activeDefProf.model) return;
      try {
        var lk = await api('/model/pricing/lookup?model=' + encodeURIComponent(activeDefProf.model) + '&providerId=' + encodeURIComponent(activeDefProf.providerId || ''));
        if (lk && lk.ok) {
          state.heroRefLookup = lk;
          if (state.heroQuickEditTab) render();
        }
      } catch (e) { /* ignore */ }
    };

    var heroQuickCtxBtn = document.getElementById('heroQuickCtxBtn');
    if (heroQuickCtxBtn) {
      heroQuickCtxBtn.onclick = function () {
        state.heroQuickEditTab = state.heroQuickEditTab === 'ctx' ? null : 'ctx';
        render();
        if (state.heroQuickEditTab) void triggerHeroLookup();
      };
    }
    var heroQuickPriceBtn = document.getElementById('heroQuickPriceBtn');
    if (heroQuickPriceBtn) {
      heroQuickPriceBtn.onclick = function () {
        state.heroQuickEditTab = state.heroQuickEditTab === 'price' ? null : 'price';
        render();
        if (state.heroQuickEditTab) void triggerHeroLookup();
      };
    }
    var heroQuickCloseBtn = document.getElementById('heroQuickCloseBtn');
    if (heroQuickCloseBtn) {
      heroQuickCloseBtn.onclick = function () {
        state.heroQuickEditTab = null;
        render();
      };
    }
    var hqTabs = document.querySelectorAll('[data-hero-quick-tab]');
    for (var hqt = 0; hqt < hqTabs.length; hqt++) {
      hqTabs[hqt].onclick = function () {
        state.heroQuickEditTab = this.getAttribute('data-hero-quick-tab') || 'ctx';
        render();
      };
    }
    var heroCtxPresets = document.querySelectorAll('[data-hero-ctx-preset]');
    for (var hcp = 0; hcp < heroCtxPresets.length; hcp++) {
      heroCtxPresets[hcp].onclick = function () {
        var cv = Number(this.getAttribute('data-hero-ctx-preset') || 0);
        if (!cv) return;
        var ctxInp = document.getElementById('heroCtxInput');
        var sumInp = document.getElementById('heroSumInput');
        if (ctxInp) ctxInp.value = cv >= 1000000 && cv % 1000000 === 0 ? ((cv / 1000000) + 'm') : (Math.round(cv / 1000) + 'k');
        if (sumInp) sumInp.value = Math.round((cv * 0.75) / 1000) + 'k';
        for (var j = 0; j < heroCtxPresets.length; j++) heroCtxPresets[j].classList.toggle('active', heroCtxPresets[j] === this);
      };
    }
    var heroApplyRefCtxBtn = document.getElementById('heroApplyRefCtxBtn');
    if (heroApplyRefCtxBtn) {
      heroApplyRefCtxBtn.onclick = function () {
        var rk = state.heroRefLookup;
        if (!rk || !rk.contextWindowTokens) return;
        var ctxInp = document.getElementById('heroCtxInput');
        var sumInp = document.getElementById('heroSumInput');
        if (ctxInp) ctxInp.value = String(rk.contextWindowTokens);
        if (sumInp) sumInp.value = String(Math.round(rk.contextWindowTokens * 0.75));
      };
    }
    var heroSaveCtxBtn = document.getElementById('heroSaveCtxBtn');
    if (heroSaveCtxBtn && activeDefProf) {
      heroSaveCtxBtn.onclick = async function () {
        var ctxRaw = (document.getElementById('heroCtxInput') || {}).value || '';
        var sumRaw = ((document.getElementById('heroSumInput') || {}).value || '').trim();
        var ctxTok = parseTokenShorthand(ctxRaw);
        if (!ctxTok || ctxTok < 1024) {
          toast(t('请输入有效的上下文窗口（例如 128k、200k、1m）', 'Enter a valid context window (e.g. 128k, 200k, 1m)'), 'danger');
          return;
        }
        var sumTok = 0;
        if (sumRaw.endsWith('%')) {
          var pct = Number(sumRaw.slice(0, -1));
          if (Number.isFinite(pct) && pct > 0 && pct < 100) sumTok = Math.round(ctxTok * pct / 100);
        } else if (sumRaw) {
          sumTok = parseTokenShorthand(sumRaw);
        }
        if (!sumTok || sumTok >= ctxTok) sumTok = Math.round(ctxTok * 0.75);
        heroSaveCtxBtn.disabled = true;
        try {
          var pRes = await api('/model/profiles/' + encodeURIComponent(activeDefProf.id), {
            method: 'PATCH',
            body: JSON.stringify({ contextWindowTokens: ctxTok, summaryThresholdTokens: sumTok, contextMode: 'manual' })
          });
          if (pRes.config) state.modelResp = Object.assign({}, state.modelResp, pRes);
          if (pRes.syncedCatalogs) state.syncedCatalogs = pRes.syncedCatalogs;
          state.heroQuickEditTab = null;
          toast(t('已更新当前模型上下文: ', 'Updated active model context: ') + fmtShortCtx(ctxTok), 'success');
          render();
        } catch (err) {
          toast((err && err.message) || t('保存失败', 'Save failed'), 'danger');
        } finally {
          heroSaveCtxBtn.disabled = false;
        }
      };
    }
    var heroSavePriceBtn = document.getElementById('heroSavePriceBtn');
    if (heroSavePriceBtn && activeDefProf) {
      heroSavePriceBtn.onclick = async function () {
        var inpVal = Number((document.getElementById('heroPriceIn') || {}).value);
        var outVal = Number((document.getElementById('heroPriceOut') || {}).value);
        var crRaw = ((document.getElementById('heroPriceCR') || {}).value || '').trim();
        var cwRaw = ((document.getElementById('heroPriceCW') || {}).value || '').trim();
        if (!Number.isFinite(inpVal) || inpVal < 0 || !Number.isFinite(outVal) || outVal < 0) {
          toast(t('请输入有效的输入/输出价格', 'Enter valid input/output prices'), 'danger');
          return;
        }
        var pricingObj = { input: inpVal, output: outVal, currency: 'USD', source: 'custom' };
        if (crRaw !== '' && Number.isFinite(Number(crRaw)) && Number(crRaw) >= 0) pricingObj.cacheRead = Number(crRaw);
        if (cwRaw !== '' && Number.isFinite(Number(cwRaw)) && Number(cwRaw) >= 0) pricingObj.cacheWrite = Number(cwRaw);
        heroSavePriceBtn.disabled = true;
        try {
          var prRes = await api('/model/profiles/' + encodeURIComponent(activeDefProf.id), {
            method: 'PATCH',
            body: JSON.stringify({ pricing: pricingObj })
          });
          if (prRes.config) state.modelResp = Object.assign({}, state.modelResp, prRes);
          state.heroQuickEditTab = null;
          toast(t('已保存自定义模型价格', 'Custom model pricing saved'), 'success');
          render();
        } catch (err) {
          toast((err && err.message) || t('保存失败', 'Save failed'), 'danger');
        } finally {
          heroSavePriceBtn.disabled = false;
        }
      };
    }
    var heroResetPriceBtn = document.getElementById('heroResetPriceBtn');
    if (heroResetPriceBtn && activeDefProf) {
      heroResetPriceBtn.onclick = async function () {
        try {
          var rr = await api('/model/profiles/' + encodeURIComponent(activeDefProf.id), {
            method: 'PATCH',
            body: JSON.stringify({ resetPricing: true })
          });
          if (rr.config) state.modelResp = Object.assign({}, state.modelResp, rr);
          toast(t('已恢复参考价格', 'Restored reference pricing'), 'info');
          render();
        } catch (err) {
          toast((err && err.message) || t('恢复失败', 'Reset failed'), 'danger');
        }
      };
    }

    var pageTuneBtns = document.querySelectorAll('[data-quick-tune-profile]');
    for (var ptb = 0; ptb < pageTuneBtns.length; ptb++) {
      pageTuneBtns[ptb].onclick = function (ev) {
        if (ev && ev.stopPropagation) ev.stopPropagation();
        var prId = this.getAttribute('data-quick-tune-profile');
        if (prId) openQuickModelTuningModal(prId);
      };
    }

    var defRoutePickerBtn = document.getElementById('defRoutePickerBtn');
    if (defRoutePickerBtn) {
      defRoutePickerBtn.onclick = function () {
        openModelPickerPopover(defRoutePickerBtn, {
          onSelect: function (nextProfileId) {
            if (!nextProfileId) return;
            var cfg = state.modelResp.config;
            captureRoutingFormDraft(cfg);
            cfg.defaultRoute = cfg.defaultRoute || { profileId: nextProfileId, effort: 'default', fallbacks: [] };
            cfg.defaultRoute.profileId = nextProfileId;
            render();
          }
        });
      };
    }

    var fbPickers = document.querySelectorAll('[data-fb-picker]');
    for (var fbp = 0; fbp < fbPickers.length; fbp++) {
      fbPickers[fbp].onclick = function () {
        var btnEl = this;
        var idx = Number(btnEl.getAttribute('data-fb-picker'));
        openModelPickerPopover(btnEl, {
          onSelect: function (nextProfileId) {
            if (!nextProfileId) return;
            var cfg = state.modelResp.config;
            captureRoutingFormDraft(cfg);
            if (cfg.defaultRoute && cfg.defaultRoute.fallbacks && cfg.defaultRoute.fallbacks[idx]) {
              cfg.defaultRoute.fallbacks[idx].profileId = nextProfileId;
              render();
            }
          }
        });
      };
    }

    var scPickers = document.querySelectorAll('[data-sc-picker]');
    for (var scp = 0; scp < scPickers.length; scp++) {
      scPickers[scp].onclick = function () {
        var btnEl = this;
        var scKey = btnEl.getAttribute('data-sc-picker');
        openModelPickerPopover(btnEl, {
          allowInherit: true,
          onSelect: function (nextProfileId) {
            var cfg = state.modelResp.config;
            captureRoutingFormDraft(cfg);
            cfg.scenarioRoutes = cfg.scenarioRoutes || {};
            if (nextProfileId) {
              var prevSc = cfg.scenarioRoutes[scKey];
              var scDefEff = (cfg.defaultRoute && cfg.defaultRoute.effort) || 'default';
              cfg.scenarioRoutes[scKey] = { profileId: nextProfileId, effort: (prevSc && prevSc.effort) || scDefEff };
            } else {
              delete cfg.scenarioRoutes[scKey];
            }
            render();
          }
        });
      };
    }

    var botOvPickers = document.querySelectorAll('[data-bot-override-picker]');
    for (var bop = 0; bop < botOvPickers.length; bop++) {
      botOvPickers[bop].onclick = function () {
        var btnEl = this;
        var botId = btnEl.getAttribute('data-bot-override-picker');
        openModelPickerPopover(btnEl, {
          allowInherit: true,
          onSelect: function (nextProfileId) {
            var cfg = state.modelResp.config;
            captureRoutingFormDraft(cfg);
            cfg.botRoutes = cfg.botRoutes || {};
            if (nextProfileId) {
              var prevBr = cfg.botRoutes[botId];
              var botDefEff = (cfg.defaultRoute && cfg.defaultRoute.effort) || 'default';
              cfg.botRoutes[botId] = {
                profileId: nextProfileId,
                effort: (prevBr && prevBr.effort) || botDefEff,
                fallbacks: (prevBr && Array.isArray(prevBr.fallbacks)) ? prevBr.fallbacks : []
              };
            } else {
              delete cfg.botRoutes[botId];
            }
            render();
          }
        });
      };
    }

    var botVoicePickers = document.querySelectorAll('[data-bot-voice-picker]');
    for (var bvp = 0; bvp < botVoicePickers.length; bvp++) {
      botVoicePickers[bvp].onclick = function () {
        var btnEl = this;
        var botId = btnEl.getAttribute('data-bot-voice-picker');
        openModelPickerPopover(btnEl, {
          allowInherit: true,
          onSelect: function (nextProfileId) {
            var cfg = state.modelResp.config;
            captureRoutingFormDraft(cfg);
            cfg.botVoiceRoutes = cfg.botVoiceRoutes || {};
            if (nextProfileId) {
              var prevBvr = cfg.botVoiceRoutes[botId] || {};
              cfg.botVoiceRoutes[botId] = {
                profileId: nextProfileId,
                effort: prevBvr.effort || 'default'
              };
            } else {
              delete cfg.botVoiceRoutes[botId];
            }
            render();
          }
        });
      };
    }

    var botFbPickers = document.querySelectorAll('[data-bot-fb-picker]');
    for (var bfp = 0; bfp < botFbPickers.length; bfp++) {
      botFbPickers[bfp].onclick = function () {
        var btnEl = this;
        var botId = btnEl.getAttribute('data-bot-fb-picker');
        var fbIdx = Number(btnEl.getAttribute('data-bot-fb-index'));
        openModelPickerPopover(btnEl, {
          allowInherit: false,
          onSelect: function (nextProfileId) {
            if (!nextProfileId) return;
            var cfg = state.modelResp.config;
            captureRoutingFormDraft(cfg);
            var br = cfg.botRoutes && cfg.botRoutes[botId];
            if (br && Array.isArray(br.fallbacks) && br.fallbacks[fbIdx]) {
              br.fallbacks[fbIdx].profileId = nextProfileId;
            }
            render();
          }
        });
      };
    }

    var addBotFbBtns = document.querySelectorAll('[data-add-bot-fb]');
    for (var abf = 0; abf < addBotFbBtns.length; abf++) {
      addBotFbBtns[abf].onclick = function () {
        var botId = this.getAttribute('data-add-bot-fb');
        var cfg = state.modelResp.config;
        captureRoutingFormDraft(cfg);
        var profs = cfg.profiles || [];
        if (!profs.length) return;
        cfg.botRoutes = cfg.botRoutes || {};
        var defPid = (cfg.defaultRoute && cfg.defaultRoute.profileId) || profs[0].id;
        var br = cfg.botRoutes[botId];
        if (!br || !br.profileId) {
          br = { profileId: defPid, effort: (cfg.defaultRoute && cfg.defaultRoute.effort) || 'default', fallbacks: [] };
          cfg.botRoutes[botId] = br;
        }
        br.fallbacks = Array.isArray(br.fallbacks) ? br.fallbacks : [];
        if (br.fallbacks.length >= 12) {
          toast(t('每个 Bot 最多支持 12 个次选回退模型', 'Up to 12 fallback models per Bot'), 'warning');
          return;
        }
        var usedIds = {};
        usedIds[br.profileId] = true;
        for (var ui = 0; ui < br.fallbacks.length; ui++) usedIds[br.fallbacks[ui].profileId] = true;
        var nextCand = profs.find(function (p) { return !usedIds[p.id]; }) || profs[1] || profs[0];
        br.fallbacks.push({ profileId: nextCand.id, effort: 'default', order: br.fallbacks.length });
        render();
      };
    }

    var delBotFbBtns = document.querySelectorAll('[data-del-bot-fb]');
    for (var dbf = 0; dbf < delBotFbBtns.length; dbf++) {
      delBotFbBtns[dbf].onclick = function () {
        var botId = this.getAttribute('data-del-bot-fb');
        var fbIdx = Number(this.getAttribute('data-bot-fb-index'));
        var cfg = state.modelResp.config;
        captureRoutingFormDraft(cfg);
        var br = cfg.botRoutes && cfg.botRoutes[botId];
        if (br && Array.isArray(br.fallbacks)) {
          br.fallbacks.splice(fbIdx, 1);
        }
        render();
      };
    }

    var moveBotFbUpBtns = document.querySelectorAll('[data-move-bot-fb-up]');
    for (var mbu = 0; mbu < moveBotFbUpBtns.length; mbu++) {
      moveBotFbUpBtns[mbu].onclick = function () {
        var botId = this.getAttribute('data-move-bot-fb-up');
        var fbIdx = Number(this.getAttribute('data-bot-fb-index'));
        var cfg = state.modelResp.config;
        captureRoutingFormDraft(cfg);
        var br = cfg.botRoutes && cfg.botRoutes[botId];
        if (br && Array.isArray(br.fallbacks) && fbIdx > 0) {
          var tmp = br.fallbacks[fbIdx - 1];
          br.fallbacks[fbIdx - 1] = br.fallbacks[fbIdx];
          br.fallbacks[fbIdx] = tmp;
        }
        render();
      };
    }

    var moveBotFbDownBtns = document.querySelectorAll('[data-move-bot-fb-down]');
    for (var mbd = 0; mbd < moveBotFbDownBtns.length; mbd++) {
      moveBotFbDownBtns[mbd].onclick = function () {
        var botId = this.getAttribute('data-move-bot-fb-down');
        var fbIdx = Number(this.getAttribute('data-bot-fb-index'));
        var cfg = state.modelResp.config;
        captureRoutingFormDraft(cfg);
        var br = cfg.botRoutes && cfg.botRoutes[botId];
        if (br && Array.isArray(br.fallbacks) && fbIdx < br.fallbacks.length - 1) {
          var tmp = br.fallbacks[fbIdx + 1];
          br.fallbacks[fbIdx + 1] = br.fallbacks[fbIdx];
          br.fallbacks[fbIdx] = tmp;
        }
        render();
      };
    }

    var reloadBtn = document.getElementById('reloadModelsBtn');
    if (reloadBtn) reloadBtn.onclick = async function () {
      try {
        await api('/model/reload', { method: 'POST', body: '{}' });
        await loadModels();
        toast(t('已触发配置重载', 'Model reload triggered'), 'info');
        render();
      } catch (e) { toast(e.message, 'danger'); }
    };

    var heroEffortBtns = document.querySelectorAll('[data-hero-effort]');
    for (var he = 0; he < heroEffortBtns.length; he++) {
      heroEffortBtns[he].onclick = async function () {
        var ef = this.getAttribute('data-hero-effort') || 'default';
        var cfg = JSON.parse(JSON.stringify(state.modelResp.config));
        var fallbackId = cfg.profiles[0] ? cfg.profiles[0].id : '';
        cfg.defaultRoute = cfg.defaultRoute || { profileId: fallbackId, effort: ef, fallbacks: [] };
        cfg.defaultRoute.effort = ef;
        await saveCfg(cfg);
      };
    }

    var heroTestBtn = document.getElementById('testDefaultModelBtn');
    if (heroTestBtn) heroTestBtn.onclick = async function () {
      var cfg = state.modelResp && state.modelResp.config;
      var pid = cfg && cfg.defaultRoute && cfg.defaultRoute.profileId;
      if (!pid) return;
      this.disabled = true;
      try {
        state.profileTestResults[pid] = await api('/model/test', { method: 'POST', body: JSON.stringify({ profileId: pid }) });
      } catch (e) {
        state.profileTestResults[pid] = { ok: false, error: e.message };
      }
      render();
    };

    var saveRoutingHandler = async function () {
      try {
        var cfg = JSON.parse(JSON.stringify(state.modelResp.config));
        captureRoutingFormDraft(cfg);
        await saveCfg(cfg);
      } catch (e) { toast(e.message, 'danger'); }
    };
    var saveBtn = document.getElementById('saveRoutingBtn');
    if (saveBtn) saveBtn.onclick = saveRoutingHandler;
    var saveBotRoutesBtn = document.getElementById('saveBotRoutesBtn');
    if (saveBotRoutesBtn) saveBotRoutesBtn.onclick = saveRoutingHandler;
    var saveAdaptiveRoutingBtn = document.getElementById('saveAdaptiveRoutingBtn');
    if (saveAdaptiveRoutingBtn) saveAdaptiveRoutingBtn.onclick = saveRoutingHandler;

    var dualBrainToggle = document.getElementById('dualBrainFrontdeskToggle');
    if (dualBrainToggle) dualBrainToggle.onchange = async function () {
      var enabled = Boolean(this.checked);
      try {
        state.tenantSettings = await api('/tenant-settings', {
          method: 'PUT',
          body: JSON.stringify({ dualBrainFrontdesk: enabled })
        });
        toast(enabled ? t('已启用双脑前台统筹模式', 'Dual-brain frontdesk enabled') : t('已关闭双脑前台统筹模式', 'Dual-brain frontdesk disabled'), 'success');
        render();
      } catch (e) {
        this.checked = !enabled;
        toast(e.message, 'danger');
      }
    };

    var addFbBtn = document.getElementById('addFallbackBtn');
    if (addFbBtn) addFbBtn.onclick = function () {
      var cfg = state.modelResp.config;
      captureRoutingFormDraft(cfg);
      cfg.defaultRoute = cfg.defaultRoute || { profileId: cfg.profiles[0].id, effort: 'default', fallbacks: [] };
      cfg.defaultRoute.fallbacks = cfg.defaultRoute.fallbacks || [];
      if (cfg.defaultRoute.fallbacks.length >= 12) {
        toast(t('最多支持 12 个备用模型', 'Up to 12 fallback models'), 'warning');
        return;
      }
      var fallbackCandidate = cfg.profiles[1] || cfg.profiles[0];
      cfg.defaultRoute.fallbacks.push({ profileId: fallbackCandidate.id, effort: 'default' });
      render();
    };

    var delFbs = document.querySelectorAll('[data-del-fb]');
    for (var f = 0; f < delFbs.length; f++) {
      delFbs[f].onclick = function () {
        var idx = Number(this.getAttribute('data-del-fb'));
        var cfg = state.modelResp.config;
        captureRoutingFormDraft(cfg);
        cfg.defaultRoute.fallbacks.splice(idx, 1);
        render();
      };
    }

    var addProvBtn = document.getElementById('addProviderBtn');
    if (addProvBtn) addProvBtn.onclick = function () { openProviderModal(null); };

    bindConnectedProviderCardEvents(saveCfg);

    var logBtn = document.getElementById('toggleRoutingLogBtn');
    if (logBtn) logBtn.onclick = async function () {
      captureRoutingFormDraft(state.modelResp.config);
      state.routingLogOpen = !state.routingLogOpen;
      if (state.routingLogOpen) {
        var lr = await api('/model/routing-log').catch(function () { return { entries: [] }; });
        state.routingLog = lr.entries || [];
      }
      render();
    };

    var qcBtns = document.querySelectorAll('[data-quick-connect-preset]');
    for (var q = 0; q < qcBtns.length; q++) {
      qcBtns[q].onclick = function () {
        var pid = this.getAttribute('data-quick-connect-preset');
        var preset = (state.modelPresets || []).find(function (p) { return p.id === pid; });
        if (preset) openQuickConnectModal(preset);
      };
    }

    var oauthStartBtns = document.querySelectorAll('[data-oauth-start]');
    for (var oa = 0; oa < oauthStartBtns.length; oa++) {
      oauthStartBtns[oa].onclick = function () {
        var opid = this.getAttribute('data-oauth-start');
        var tpl = (state.subscriptionCatalog || []).find(function (x) { return x.oauthProviderId === opid; })
          || (state.oauthCatalog || []).find(function (x) { return x.oauthProviderId === opid; });
        if (tpl) openOAuthOnboardingModal(tpl);
      };
    }

    var openProvPluginsBtns = document.querySelectorAll('[data-open-provider-plugins]');
    for (var opp = 0; opp < openProvPluginsBtns.length; opp++) {
      openProvPluginsBtns[opp].onclick = function () {
        state.modelsSubTab = 'plugins';
        render();
      };
    }

    var provCatBtns = document.querySelectorAll('[data-prov-cat]');
    for (var pcb = 0; pcb < provCatBtns.length; pcb++) {
      provCatBtns[pcb].onclick = function () {
        state.commonProvCat = this.getAttribute('data-prov-cat') || 'all';
        render();
      };
    }

    var commonProvSearchEl = document.getElementById('commonProvSearchInput');
    if (commonProvSearchEl) {
      var cpComposing = false;
      var applyCommonProvSearch = function (el) {
        if (!el) return;
        var pos = typeof el.selectionStart === 'number' ? el.selectionStart : null;
        state.commonProvSearch = el.value;
        render();
        var nextEl = document.getElementById('commonProvSearchInput');
        if (nextEl) {
          try {
            nextEl.focus();
            if (pos !== null) nextEl.setSelectionRange(pos, pos);
          } catch (e) {}
        }
      };
      commonProvSearchEl.addEventListener('compositionstart', function () { cpComposing = true; });
      commonProvSearchEl.addEventListener('compositionend', function () {
        cpComposing = false;
        if (state._commonProvSearchTimer) {
          clearTimeout(state._commonProvSearchTimer);
          state._commonProvSearchTimer = null;
        }
        applyCommonProvSearch(commonProvSearchEl);
      });
      commonProvSearchEl.oninput = function () {
        if (cpComposing) return;
        if (state._commonProvSearchTimer) clearTimeout(state._commonProvSearchTimer);
        state._commonProvSearchTimer = setTimeout(function () {
          state._commonProvSearchTimer = null;
          applyCommonProvSearch(commonProvSearchEl);
        }, 120);
      };
    }

    var quickProvBtns = document.querySelectorAll('[data-quick-provider]');
    for (var qpb = 0; qpb < quickProvBtns.length; qpb++) {
      quickProvBtns[qpb].onclick = function () {
        var pid = this.getAttribute('data-quick-provider');
        var preset = findCommonOrPluginPreset(pid);
        if (!preset) return;
        var providersList = (state.modelResp && state.modelResp.config && state.modelResp.config.providers) || [];
        var matched = providersList.find(function (p) {
          if (p.id === ('prov-' + preset.id) || p.id === preset.id) return true;
          if (preset.baseUrl && p.baseUrl && p.baseUrl.replace(/\\/+$/, '').toLowerCase() === preset.baseUrl.replace(/\\/+$/, '').toLowerCase()) return true;
          return false;
        });
        if (matched) {
          openProviderDetailModal(matched.id);
        } else {
          openQuickConnectModal(preset);
        }
      };
    }

    var instPluginBtns = document.querySelectorAll('[data-install-prov-plugin]');
    for (var ipb = 0; ipb < instPluginBtns.length; ipb++) {
      instPluginBtns[ipb].onclick = async function () {
        var pluginId = this.getAttribute('data-install-prov-plugin');
        this.disabled = true;
        try {
          await api('/model/provider-plugins/install', {
            method: 'POST',
            body: JSON.stringify({ pluginId: pluginId })
          });
          toast(t('插件已安装', 'Provider plugin installed'), 'success');
          await loadModels();
          render();
        } catch (err) { toast(err.message || t('安装失败', 'Install failed'), 'danger'); }
        finally { this.disabled = false; }
      };
    }

    var togglePluginSwitches = document.querySelectorAll('[data-toggle-prov-plugin]');
    for (var tps = 0; tps < togglePluginSwitches.length; tps++) {
      togglePluginSwitches[tps].onchange = async function () {
        var pluginId = this.getAttribute('data-toggle-prov-plugin');
        try {
          await api('/model/provider-plugins/' + encodeURIComponent(pluginId) + '/toggle', {
            method: 'POST',
            body: JSON.stringify({ enabled: Boolean(this.checked) })
          });
          await loadModels();
          toast(this.checked ? t('插件已启用', 'Plugin enabled') : t('插件已停用', 'Plugin disabled'), 'info');
          render();
        } catch (err) { toast(err.message, 'danger'); }
      };
    }

    var delPluginBtns = document.querySelectorAll('[data-del-prov-plugin]');
    for (var dpb = 0; dpb < delPluginBtns.length; dpb++) {
      delPluginBtns[dpb].onclick = function () {
        var pluginId = this.getAttribute('data-del-prov-plugin');
        confirmModal({
          title: t('卸载提供商插件', 'Uninstall Provider Plugin'),
          message: t('确定卸载插件「' + pluginId + '」吗？已创建的模型服务商不会被自动删除。', 'Uninstall plugin "' + pluginId + '"? Existing providers will be preserved.'),
          confirmLabel: t('卸载', 'Uninstall'),
          cancelLabel: t('取消', 'Cancel'),
          danger: true,
          onConfirm: async function () {
            try {
              await api('/model/provider-plugins/' + encodeURIComponent(pluginId), { method: 'DELETE' });
              toast(t('插件已卸载', 'Plugin uninstalled'), 'info');
              await loadModels();
              render();
            } catch (err) { toast(err.message, 'danger'); }
          }
        });
      };
    }

    var addCustomPluginBtn = document.getElementById('addCustomProvPluginBtn');
    if (addCustomPluginBtn) {
      addCustomPluginBtn.onclick = function () { openCustomProviderPluginModal(); };
    }

    var installMagpiePkg = async function (pkgSpec, btnEl) {
      var trimmed = String(pkgSpec || '').trim();
      if (!trimmed) {
        toast(t('请输入 npm 包名', 'Please enter an npm package name'), 'warning');
        return;
      }
      if (btnEl) btnEl.disabled = true;
      try {
        toast(t('正在下载并加载 Magpie 插件: ', 'Installing Magpie plugin: ') + trimmed, 'info');
        await api('/model/magpie-plugins/install', {
          method: 'POST',
          body: JSON.stringify({ package: trimmed })
        });
        toast(t('Magpie 插件已安装并加载', 'Magpie plugin installed'), 'success');
        await loadModels();
        render();
      } catch (err) {
        toast((err && err.message) || t('Magpie 插件安装失败', 'Magpie plugin install failed'), 'danger');
      } finally {
        if (btnEl) btnEl.disabled = false;
      }
    };

    var instMagpieBtn = document.getElementById('installMagpiePkgBtn');
    if (instMagpieBtn) {
      instMagpieBtn.onclick = function () {
        var inp = document.getElementById('magpiePkgSpecInput');
        installMagpiePkg(inp ? inp.value : '', instMagpieBtn);
      };
    }

    var magpieSpecInput = document.getElementById('magpiePkgSpecInput');
    if (magpieSpecInput) {
      magpieSpecInput.onkeydown = function (ev) {
        if (ev.key === 'Enter') {
          ev.preventDefault();
          installMagpiePkg(magpieSpecInput.value, instMagpieBtn);
        }
      };
    }

    var instMagpieMktBtns = document.querySelectorAll('[data-install-magpie-pkg]');
    for (var imb = 0; imb < instMagpieMktBtns.length; imb++) {
      instMagpieMktBtns[imb].onclick = function () {
        installMagpiePkg(this.getAttribute('data-install-magpie-pkg'), this);
      };
    }

    var toggleMagpieSwitches = document.querySelectorAll('[data-toggle-magpie-plugin]');
    for (var tms = 0; tms < toggleMagpieSwitches.length; tms++) {
      toggleMagpieSwitches[tms].onchange = async function () {
        var pkgName = this.getAttribute('data-toggle-magpie-plugin');
        try {
          await api('/model/magpie-plugins/toggle', {
            method: 'POST',
            body: JSON.stringify({ package: pkgName, enabled: Boolean(this.checked) })
          });
          await loadModels();
          toast(this.checked ? t('Magpie 插件已启用', 'Magpie plugin enabled') : t('Magpie 插件已停用', 'Magpie plugin disabled'), 'info');
          render();
        } catch (err) {
          toast((err && err.message) || t('操作失败', 'Action failed'), 'danger');
        }
      };
    }

    var delMagpieBtns = document.querySelectorAll('[data-del-magpie-plugin]');
    for (var dmb = 0; dmb < delMagpieBtns.length; dmb++) {
      delMagpieBtns[dmb].onclick = function () {
        var pkgName = this.getAttribute('data-del-magpie-plugin');
        confirmModal({
          title: t('卸载 Magpie 插件', 'Uninstall Magpie Plugin'),
          message: t('确定卸载插件「' + pkgName + '」吗？已保存的账号会话不会被强制清除。', 'Uninstall Magpie plugin "' + pkgName + '"? Existing saved accounts are kept until removed.'),
          confirmLabel: t('卸载', 'Uninstall'),
          cancelLabel: t('取消', 'Cancel'),
          danger: true,
          onConfirm: async function () {
            try {
              await api('/model/magpie-plugins/uninstall', {
                method: 'POST',
                body: JSON.stringify({ package: pkgName })
              });
              toast(t('Magpie 插件已卸载', 'Magpie plugin uninstalled'), 'info');
              await loadModels();
              render();
            } catch (err) {
              toast((err && err.message) || t('卸载失败', 'Uninstall failed'), 'danger');
            }
          }
        });
      };
    }

    var refreshMagpieBtn = document.getElementById('refreshMagpieMarketBtn');
    if (refreshMagpieBtn) {
      refreshMagpieBtn.onclick = async function () {
        refreshMagpieBtn.disabled = true;
        try {
          var res = await api('/model/magpie-plugins?refresh=1');
          state.magpieInstalledPlugins = res.installed || [];
          state.magpieMarketplace = res.marketplace || [];
          toast(t('已刷新 Magpie 官方插件市场', 'Refreshed Magpie marketplace'), 'success');
          render();
        } catch (err) {
          toast((err && err.message) || t('刷新失败', 'Refresh failed'), 'danger');
        } finally {
          refreshMagpieBtn.disabled = false;
        }
      };
    }

    var magpieAuthBtns = document.querySelectorAll('[data-magpie-auth-start]');
    for (var mab = 0; mab < magpieAuthBtns.length; mab++) {
      magpieAuthBtns[mab].onclick = function () {
        var mpProvId = this.getAttribute('data-magpie-auth-start');
        var mpName = this.getAttribute('data-magpie-auth-name') || mpProvId;
        if (mpProvId) openMagpiePluginAuthModal(mpProvId, mpName);
      };
    }

    var togglePolBtns = document.querySelectorAll('[data-toggle-quota-policy]');
    for (var tpb = 0; tpb < togglePolBtns.length; tpb++) {
      togglePolBtns[tpb].onclick = function () {
        var aid = this.getAttribute('data-toggle-quota-policy');
        state.oauthPolicyExpanded = state.oauthPolicyExpanded || {};
        state.oauthPolicyExpanded[aid] = !state.oauthPolicyExpanded[aid];
        render();
      };
    }

    var oauthRefreshAllBtn = document.getElementById('oauthRefreshAllBtn');
    if (oauthRefreshAllBtn) {
      oauthRefreshAllBtn.onclick = async function () {
        oauthRefreshAllBtn.disabled = true;
        try {
          var res = await api('/model/oauth/refresh-all', { method: 'POST', body: '{}' });
          toast(
            t('已刷新 ', 'Refreshed ') + (res.refreshed || 0) + (res.failed ? (', ' + t('失败 ', 'failed ') + res.failed) : ''),
            res.failed && !res.refreshed ? 'danger' : 'success'
          );
          await loadModels();
          render();
        } catch (err) {
          toast(err.message || t('批量刷新失败', 'Refresh all failed'), 'danger');
        } finally {
          oauthRefreshAllBtn.disabled = false;
        }
      };
    }

    var oauthRefBtns = document.querySelectorAll('[data-oauth-refresh]');
    for (var orf = 0; orf < oauthRefBtns.length; orf++) {
      oauthRefBtns[orf].onclick = async function () {
        var aid = this.getAttribute('data-oauth-refresh');
        try {
          await api('/model/oauth/accounts/' + encodeURIComponent(aid) + '/refresh', { method: 'POST', body: '{}' });
          toast(t('OAuth 令牌已刷新', 'OAuth token refreshed'), 'success');
          await loadModels();
          render();
        } catch (err) { toast(err.message, 'danger'); }
      };
    }

    var oauthDiscBtns = document.querySelectorAll('[data-oauth-disconnect]');
    for (var odc = 0; odc < oauthDiscBtns.length; odc++) {
      oauthDiscBtns[odc].onclick = function () {
        var aid = this.getAttribute('data-oauth-disconnect');
        confirmModal({
          title: t('断开 OAuth 账号', 'Disconnect OAuth Account'),
          message: t('确定断开该 OAuth 授权账号吗？断开后相关模型将无法调用直到重新授权。', 'Disconnect this OAuth account? Associated models will fail until re-authorized.'),
          confirmLabel: t('断开', 'Disconnect'),
          cancelLabel: t('取消', 'Cancel'),
          danger: true,
          onConfirm: async function () {
            try {
              await api('/model/oauth/accounts/' + encodeURIComponent(aid), { method: 'DELETE' });
              toast(t('OAuth 账号已断开', 'OAuth account disconnected'), 'info');
              await loadModels();
              render();
            } catch (err) { toast(err.message, 'danger'); }
          }
        });
      };
    }

    var quotaRefBtns = document.querySelectorAll('[data-oauth-quota-refresh]');
    for (var qrb = 0; qrb < quotaRefBtns.length; qrb++) {
      quotaRefBtns[qrb].onclick = async function () {
        var aid = this.getAttribute('data-oauth-quota-refresh');
        var range = (state.oauthCardRange && state.oauthCardRange[aid]) || 'cycle';
        this.disabled = true;
        try {
          var res = await api('/model/oauth/accounts/' + encodeURIComponent(aid) + '/quota?range=' + encodeURIComponent(range), { method: 'POST', body: '{}' });
          if (res.card) {
            state.oauthQuotas = (state.oauthQuotas || []).map(function (c) { return c.accountId === aid ? res.card : c; });
          }
          toast(t('额度已刷新', 'Quota refreshed'), 'success');
          render();
        } catch (err) { toast(err.message, 'danger'); }
        finally { this.disabled = false; }
      };
    }

    var quotaCollapseBtns = document.querySelectorAll('[data-oauth-collapse]');
    for (var qcb = 0; qcb < quotaCollapseBtns.length; qcb++) {
      quotaCollapseBtns[qcb].onclick = function () {
        var aid = this.getAttribute('data-oauth-collapse');
        state.oauthCardCollapsed = state.oauthCardCollapsed || {};
        state.oauthCardCollapsed[aid] = !state.oauthCardCollapsed[aid];
        render();
      };
    }

    var quotaRangeEls = document.querySelectorAll('[data-quota-range]');
    for (var qre = 0; qre < quotaRangeEls.length; qre++) {
      quotaRangeEls[qre].onchange = async function () {
        var aid = this.getAttribute('data-quota-range');
        var val = this.value || 'cycle';
        state.oauthCardRange = state.oauthCardRange || {};
        state.oauthCardRange[aid] = val;
        try {
          var qr = await api('/model/oauth/quotas?range=' + encodeURIComponent(val));
          if (qr.cards) state.oauthQuotas = qr.cards;
          render();
        } catch (err) { toast(err.message, 'danger'); }
      };
    }

    var policySwitches = document.querySelectorAll('[data-oauth-policy]');
    for (var psw = 0; psw < policySwitches.length; psw++) {
      policySwitches[psw].onchange = async function () {
        var aid = this.getAttribute('data-oauth-policy');
        var key = this.getAttribute('data-policy-key');
        var patch = {};
        patch[key] = Boolean(this.checked);
        try {
          await api('/model/oauth/accounts/' + encodeURIComponent(aid) + '/policy', {
            method: 'PUT',
            body: JSON.stringify(patch)
          });
          state.oauthQuotas = (state.oauthQuotas || []).map(function (c) {
            if (c.accountId === aid) {
              c.policy = Object.assign({}, c.policy || {}, patch);
            }
            return c;
          });
          toast(t('策略已保存', 'Policy saved'), 'success');
        } catch (err) { toast(err.message, 'danger'); }
      };
    }

    var activateBtns = document.querySelectorAll('[data-oauth-activate]');
    for (var ab = 0; ab < activateBtns.length; ab++) {
      activateBtns[ab].onclick = async function () {
        var aid = this.getAttribute('data-oauth-activate');
        try {
          await api('/model/oauth/accounts/' + encodeURIComponent(aid) + '/activate', { method: 'POST', body: '{}' });
          toast(t('已切换当前使用账号', 'Switched active account'), 'success');
          await loadModels();
          render();
        } catch (err) { toast(err.message, 'danger'); }
      };
    }

    var exportBtns = document.querySelectorAll('[data-oauth-export]');
    for (var exb = 0; exb < exportBtns.length; exb++) {
      exportBtns[exb].onclick = function () {
        var aid = this.getAttribute('data-oauth-export');
        window.open('/admin/api/model/oauth/accounts/' + encodeURIComponent(aid) + '/export?download=1', '_blank', 'noopener');
      };
    }

    var triggerImportFile = function () {
      var fi = document.createElement('input');
      fi.type = 'file';
      fi.accept = '.json,application/json';
      fi.onchange = async function () {
        var file = fi.files && fi.files[0];
        if (!file) return;
        try {
          var text = await file.text();
          var parsed = JSON.parse(text);
          var res = await api('/model/oauth/accounts/import', { method: 'POST', body: JSON.stringify(parsed) });
          toast(t('账号导入成功，已同步模型数: ', 'Account imported, synced models: ') + (res.syncedModelsCount || 0), 'success');
          await loadModels();
          render();
        } catch (err) { toast(err.message || t('导入失败', 'Import failed'), 'danger'); }
      };
      fi.click();
    };
    var impGlobal = document.getElementById('oauthImportGlobalBtn');
    if (impGlobal) impGlobal.onclick = triggerImportFile;
    var impForBtns = document.querySelectorAll('[data-oauth-import-for]');
    for (var ifb = 0; ifb < impForBtns.length; ifb++) {
      impForBtns[ifb].onclick = triggerImportFile;
    }

    var remoteBtns = document.querySelectorAll('[data-oauth-remote]');
    for (var rmb = 0; rmb < remoteBtns.length; rmb++) {
      remoteBtns[rmb].onclick = function () {
        var opid = this.getAttribute('data-oauth-remote');
        var tpl = (state.oauthCatalog || []).find(function (x) { return x.oauthProviderId === opid; });
        if (tpl) openOAuthOnboardingModal(tpl);
      };
    }
  }

  function openMagpiePluginAuthModal(providerId, displayName) {
    var activeSessionId = null;
    var pollTimer = null;
    var closed = false;
    var selectedMethodIdx = 0;
    var methods = [];

    var stopPolling = function () {
      if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
    };

    var body =
      '<div id="mpAuthRoot">' +
      '<div id="mpAuthErr" class="hidden" role="alert" style="margin-bottom:10px;padding:9px 11px;border-radius:10px;border:1px solid rgba(220,38,38,0.28);color:var(--danger);background:var(--danger-bg);font-size:12.5px"></div>' +
      '<div id="mpAuthContent" style="font-size:13px;color:var(--text-secondary)">' + esc(t('正在读取插件登录方式...', 'Loading plugin sign-in methods...')) + '</div>' +
      '</div>';

    openModal('Magpie · ' + (displayName || providerId), body, function (close) {
      var origClose = close;
      var wrappedClose = function () {
        closed = true;
        stopPolling();
        if (activeSessionId) {
          api('/model/magpie-plugins/auth/sessions/' + encodeURIComponent(activeSessionId) + '/cancel', { method: 'POST', body: '{}' }).catch(function () {});
          activeSessionId = null;
        }
        origClose();
      };
      var closeBtn = document.getElementById('modalCloseBtn');
      var backdrop = document.getElementById('modalBackdrop');
      if (closeBtn) closeBtn.onclick = wrappedClose;
      bindModalBackdropClose(backdrop, wrappedClose);

      var setErr = function (msg) {
        var el = document.getElementById('mpAuthErr');
        if (!el) return;
        if (msg) { el.textContent = String(msg); el.classList.remove('hidden'); }
        else { el.textContent = ''; el.classList.add('hidden'); }
      };

      var onAuthCompleted = async function () {
        stopPolling();
        activeSessionId = null;
        toast(t('已成功接入 Magpie 插件: ', 'Connected Magpie plugin: ') + (displayName || providerId), 'success');
        await loadModels();
        origClose();
        render();
      };

      var renderMethodForm = function () {
        var content = document.getElementById('mpAuthContent');
        if (!content || closed) return;
        if (!methods || methods.length === 0) {
          content.innerHTML = '<div style="padding:12px 0;color:var(--text-muted)">' + esc(t('该插件未声明可用登录方式。', 'This plugin does not declare any sign-in methods.')) + '</div>';
          return;
        }
        var cur = methods[selectedMethodIdx] || methods[0];
        var tabsHtml = methods.length > 1
          ? '<div class="row" style="gap:6px;flex-wrap:wrap;margin-bottom:12px">' + methods.map(function (m, idx) {
              return '<button type="button" class="btn ' + (idx === selectedMethodIdx ? 'btn-sm' : 'btn-secondary btn-sm') + '" data-mp-method-idx="' + idx + '">' + esc(m.label || m.type) + '</button>';
            }).join('') + '</div>'
          : '<div style="margin-bottom:10px;font-weight:600;color:var(--text-primary)">' + esc(cur.label || cur.type) + '</div>';

        var promptsHtml = (cur.prompts || []).map(function (pr) {
          if (pr.type === 'select' && Array.isArray(pr.options)) {
            return (
              '<div class="field-group"><label class="field-label">' + esc(pr.message || pr.key) + '</label>' +
              '<select class="select" data-mp-prompt-key="' + esc(pr.key) + '">' +
              pr.options.map(function (o) {
                return '<option value="' + esc(o.value) + '">' + esc(o.label || o.value) + '</option>';
              }).join('') +
              '</select></div>'
            );
          }
          return (
            '<div class="field-group"><label class="field-label">' + esc(pr.message || pr.key) + '</label>' +
            '<input class="input" type="' + (pr.type === 'password' ? 'password' : 'text') + '" data-mp-prompt-key="' + esc(pr.key) + '" placeholder="' + esc(pr.placeholder || '') + '" />' +
            '</div>'
          );
        }).join('');

        content.innerHTML =
          tabsHtml +
          '<form id="mpAuthStartForm">' +
          promptsHtml +
          '<div class="row" style="justify-content:flex-end;gap:8px;margin-top:12px">' +
          '<button type="submit" class="btn btn-sm" id="mpAuthSubmitBtn">' + esc(cur.type === 'api' ? t('保存并接入', 'Save & Connect') : t('开始授权', 'Start Sign-in')) + '</button>' +
          '</div>' +
          '</form>';

        enhanceCustomSelects(content);
        var tabBtns = content.querySelectorAll('[data-mp-method-idx]');
        for (var i = 0; i < tabBtns.length; i++) {
          tabBtns[i].onclick = function () {
            selectedMethodIdx = Number(this.getAttribute('data-mp-method-idx') || 0);
            renderMethodForm();
          };
        }

        var form = document.getElementById('mpAuthStartForm');
        if (form) {
          form.onsubmit = async function (ev) {
            ev.preventDefault();
            setErr('');
            var inputs = {};
            var fields = form.querySelectorAll('[data-mp-prompt-key]');
            for (var fi = 0; fi < fields.length; fi++) {
              inputs[fields[fi].getAttribute('data-mp-prompt-key')] = fields[fi].value;
            }
            var subBtn = document.getElementById('mpAuthSubmitBtn');
            if (subBtn) subBtn.disabled = true;
            try {
              var res = await api('/model/magpie-plugins/providers/' + encodeURIComponent(providerId) + '/auth/start', {
                method: 'POST',
                body: JSON.stringify({ methodIndex: selectedMethodIdx, inputs: inputs })
              });
              if (closed) return;
              if (res.status === 'completed') {
                await onAuthCompleted();
                return;
              }
              activeSessionId = res.sessionId;
              var linkHtml = res.url
                ? '<div class="row" style="gap:8px;margin:10px 0">' +
                  '<a class="btn btn-sm" href="' + esc(res.url) + '" target="_blank" rel="noopener">' + esc(t('打开授权页面', 'Open Authorization Page')) + '</a>' +
                  '<button type="button" class="btn btn-secondary btn-sm" id="mpCopyAuthUrl">' + esc(t('复制链接', 'Copy Link')) + '</button>' +
                  '</div>'
                : '';
              var instrHtml = res.instructions
                ? '<div style="font-size:12px;color:var(--text-secondary);white-space:pre-wrap;margin-bottom:10px">' + esc(res.instructions) + '</div>'
                : '';

              if (res.mode === 'code') {
                content.innerHTML =
                  '<div class="oauth-step-card">' +
                  instrHtml + linkHtml +
                  '<div class="field-group"><label class="field-label">' + esc(t('粘贴授权码 / 回调链接', 'Paste authorization code or callback URL')) + '</label>' +
                  '<input class="input mono" id="mpAuthCodeInput" placeholder="code / callback URL" /></div>' +
                  '<div class="row" style="justify-content:flex-end;gap:8px;margin-top:8px">' +
                  '<button type="button" class="btn btn-sm" id="mpCompleteCodeBtn">' + esc(t('提交完成授权', 'Complete Sign-in')) + '</button>' +
                  '</div></div>';
                var compBtn = document.getElementById('mpCompleteCodeBtn');
                if (compBtn) {
                  compBtn.onclick = async function () {
                    var codeVal = (document.getElementById('mpAuthCodeInput') && document.getElementById('mpAuthCodeInput').value.trim()) || '';
                    compBtn.disabled = true;
                    setErr('');
                    try {
                      await api('/model/magpie-plugins/auth/sessions/' + encodeURIComponent(activeSessionId) + '/complete', {
                        method: 'POST',
                        body: JSON.stringify({ code: codeVal })
                      });
                      await onAuthCompleted();
                    } catch (e2) {
                      setErr((e2 && e2.message) || t('提交失败', 'Submit failed'));
                    } finally {
                      compBtn.disabled = false;
                    }
                  };
                }
              } else {
                content.innerHTML =
                  '<div class="oauth-step-card">' +
                  instrHtml + linkHtml +
                  '<div style="font-size:12px;color:var(--text-muted)">' + esc(t('正在等待授权完成（每 2 秒自动检测）...', 'Waiting for authorization completion (polling every 2s)...')) + '</div>' +
                  '</div>';
                pollTimer = setInterval(async function () {
                  if (closed || !activeSessionId) return;
                  try {
                    var st = await api('/model/magpie-plugins/auth/sessions/' + encodeURIComponent(activeSessionId));
                    if (st.status === 'completed') {
                      await onAuthCompleted();
                    } else if (st.status === 'error') {
                      stopPolling();
                      setErr(st.error || t('授权失败', 'Authorization failed'));
                    }
                  } catch (e3) {
                    stopPolling();
                  }
                }, 2000);
              }
              var copyBtn = document.getElementById('mpCopyAuthUrl');
              if (copyBtn && res.url) {
                copyBtn.onclick = function () {
                  if (navigator.clipboard) navigator.clipboard.writeText(res.url).then(function () { toast(t('已复制授权链接', 'Link copied'), 'success'); });
                };
              }
            } catch (err) {
              setErr((err && err.message) || t('启动授权失败', 'Failed to start authorization'));
            } finally {
              if (subBtn) subBtn.disabled = false;
            }
          };
        }
      };

      (async function () {
        try {
          var mRes = await api('/model/magpie-plugins/providers/' + encodeURIComponent(providerId) + '/methods');
          if (closed) return;
          methods = mRes.methods || [];
          renderMethodForm();
        } catch (err) {
          setErr((err && err.message) || t('读取插件登录方式失败', 'Failed to load sign-in methods'));
        }
      })();
    });
  }

  function openOAuthOnboardingModal(tpl) {
    var isCustom = tpl.oauthProviderId === 'custom-oauth';
    var advExpanded = isCustom;
    var body =
      '<div id="oauthWizardWrap">' +
      '<div id="oaModalError" class="hidden" role="alert" style="margin-bottom:10px;padding:9px 11px;border-radius:10px;border:1px solid rgba(220,38,38,0.28);color:var(--danger,#dc2626);background:var(--danger-bg,rgba(220,38,38,0.08));font-size:12.5px"></div>' +
      '<div id="oauthPendingBox" class="' + (isCustom ? 'hidden' : '') + '">' +
      (!isCustom ? '<div style="padding:18px 8px;text-align:center;color:var(--text-secondary);font-size:13px">' + esc(t('正在创建授权会话...', 'Preparing authorization session...')) + '</div>' : '') +
      '</div>' +
      (isCustom
        ? ''
        : '<div style="margin-top:8px"><button type="button" class="oauth-adv-toggle" id="oaToggleAdvBtn">' + renderOAuthAdvToggleInner(false) + '</button></div>') +
      '<form id="oauthStartForm" class="' + (isCustom ? '' : 'hidden') + '" style="margin-top:10px">' +
      '<div class="field-group"><label class="field-label">' + esc(t('服务商显示名称', 'Provider Name')) + '</label><input class="input" id="oaProvName" value="' + esc(tpl.displayName) + '" required /></div>' +
      (isCustom
        ? '<div class="row"><div class="field-group" style="flex:1"><label class="field-label">' + esc(t('授权流程', 'Flow Type')) + '</label><select class="select" id="oaFlowType"><option value="pkce">PKCE (S256)</option><option value="device">Device Code (RFC 8628)</option></select></div>' +
          '<div class="field-group" style="flex:1"><label class="field-label">' + esc(t('协议格式', 'API Format')) + '</label><select class="select" id="oaApiFormat"><option value="openai">openai</option><option value="openai-responses">openai-responses</option><option value="anthropic">anthropic</option></select></div></div>' +
          '<div class="field-group"><label class="field-label">Base URL</label><input class="input mono" id="oaBaseUrl" placeholder="https://api.example.com/v1" required /></div>' +
          '<div class="field-group"><label class="field-label">Auth / Device URL</label><input class="input mono" id="oaAuthUrl" placeholder="https://auth.example.com/oauth/authorize" required /></div>' +
          '<div class="field-group"><label class="field-label">Token URL</label><input class="input mono" id="oaTokenUrl" placeholder="https://auth.example.com/oauth/token" required /></div>' +
          '<div class="field-group"><label class="field-label">Client ID</label><input class="input mono" id="oaClientId" required /></div>' +
          '<div class="field-group"><label class="field-label">Redirect URI (' + esc(t('可选', 'optional')) + ')</label><input class="input mono" id="oaRedirectUri" placeholder="https://your-host/oauth/callback" /></div>'
        : '<div class="field-group"><label class="field-label">Client ID (' + esc(t('可选覆盖', 'optional override')) + ')</label><input class="input mono" id="oaClientId" placeholder="' + esc(t('留空使用内置官方客户端', 'Leave blank to use built-in client')) + '" /></div>' +
          '<div class="field-group"><label class="field-label">Redirect URI (' + esc(t('可选覆盖', 'optional override')) + ')</label><input class="input mono" id="oaRedirectUri" placeholder="' + esc(t('留空使用默认回调地址', 'Leave blank for default callback')) + '" /></div>' +
          '<div class="field-group"><label class="field-label">Base URL (' + esc(t('可选覆盖', 'optional override')) + ')</label><input class="input mono" id="oaBaseUrl" placeholder="' + esc(tpl.defaultBaseUrl || '') + '" /></div>') +
      (tpl.supportsClientSecret
        ? '<div class="field-group"><label class="field-label">Client Secret (' + esc(t('可选', 'optional')) + ')</label><input class="input" id="oaClientSecret" type="password" /></div>'
        : '') +
      '<div class="row" style="justify-content:flex-end;margin-top:12px"><button type="submit" class="btn btn-sm">' + esc(isCustom ? t('开始 OAuth 授权', 'Start Authorization') : t('重新生成授权', 'Restart Authorization')) + '</button></div>' +
      '</form>' +
      '</div>';

    var pollTimer = null;
    var onMsg = null;
    var closed = false;
    var setModalError = function (msg) {
      var errEl = document.getElementById('oaModalError');
      if (!errEl) return;
      if (msg) {
        errEl.textContent = String(msg);
        errEl.classList.remove('hidden');
      } else {
        errEl.textContent = '';
        errEl.classList.add('hidden');
      }
    };
    var stopMonitors = function () {
      if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
      if (onMsg) { window.removeEventListener('message', onMsg); onMsg = null; }
    };

    openModal('OAuth · ' + cleanOAuthDisplayName(tpl.displayName, tpl.oauthProviderId), body, function (close) {
      var backdrop = document.getElementById('modalBackdrop');
      var closeBtn = document.getElementById('modalCloseBtn');
      var origClose = close;
      var wrappedClose = function () { closed = true; stopMonitors(); origClose(); };
      if (closeBtn) closeBtn.onclick = wrappedClose;
      bindModalBackdropClose(backdrop, wrappedClose);

      var advBtn = document.getElementById('oaToggleAdvBtn');
      if (advBtn) {
        advBtn.onclick = function () {
          advExpanded = !advExpanded;
          var formEl = document.getElementById('oauthStartForm');
          if (formEl) formEl.classList.toggle('hidden', !advExpanded);
          advBtn.innerHTML = renderOAuthAdvToggleInner(advExpanded);
          if (advExpanded) enhanceCustomSelects(formEl);
        };
      }

      var startOAuthFlow = async function () {
        stopMonitors();
        setModalError('');
        var payload = {
          oauthProviderId: tpl.oauthProviderId,
          providerName: (document.getElementById('oaProvName') && document.getElementById('oaProvName').value.trim()) || tpl.displayName,
          autoCreateProfiles: true
        };
        var cidEl = document.getElementById('oaClientId');
        if (cidEl && cidEl.value.trim()) payload.clientId = cidEl.value.trim();
        var csEl = document.getElementById('oaClientSecret');
        if (csEl && csEl.value.trim()) payload.clientSecret = csEl.value.trim();
        var ruEl = document.getElementById('oaRedirectUri');
        if (ruEl && ruEl.value.trim()) payload.redirectUri = ruEl.value.trim();
        var buEl = document.getElementById('oaBaseUrl');
        if (buEl && buEl.value.trim()) payload.baseUrl = buEl.value.trim();
        if (isCustom) {
          payload.flowType = document.getElementById('oaFlowType').value;
          payload.apiFormat = document.getElementById('oaApiFormat').value;
          payload.authUrl = document.getElementById('oaAuthUrl').value.trim();
          payload.tokenUrl = document.getElementById('oaTokenUrl').value.trim();
        }
        try {
          var res = await api('/model/oauth/start', { method: 'POST', body: JSON.stringify(payload) });
          if (closed) return;
          var box = document.getElementById('oauthPendingBox');
          if (!box) return;
          box.classList.remove('hidden');
          if (isCustom) {
            document.getElementById('oauthStartForm').classList.add('hidden');
          } else if (advExpanded) {
            advExpanded = false;
            document.getElementById('oauthStartForm').classList.add('hidden');
            if (advBtn) advBtn.innerHTML = renderOAuthAdvToggleInner(false);
          }

          if (res.flow === 'cursor-poll') {
            box.innerHTML =
              '<div class="oauth-step-card">' +
              '<div style="font-size:12.5px;font-weight:600;margin-bottom:8px">' + esc(t('1. 打开 Cursor 登录页面', '1. Open Cursor sign-in page')) + '</div>' +
              '<div class="row" style="gap:8px;margin-bottom:10px">' +
              '<a class="btn btn-sm" href="' + esc(res.authorizeUrl) + '" target="_blank" rel="noopener">' + esc(t('打开 Cursor 登录', 'Open Cursor Sign-in')) + '</a>' +
              '<button type="button" class="btn btn-secondary btn-sm" id="oaCopyAuthUrl">' + esc(t('复制链接', 'Copy Link')) + '</button>' +
              '</div>' +
              '<span id="oaPollStatus" style="font-size:12px;color:var(--text-secondary)">' + esc(t('等待浏览器登录 Cursor 自动完成...', 'Waiting for Cursor browser sign-in...')) + '</span>' +
              '</div>' +
              '<div class="oauth-step-card">' +
              '<div style="font-size:12.5px;font-weight:600;margin-bottom:6px">' + esc(t('2. 或粘贴 Cursor API Key (key_...) / Access Token', '2. Or paste Cursor API Key (key_...) / Access Token')) + '</div>' +
              '<form id="oauthCursorTokenForm">' +
              '<div class="field-group" style="margin-bottom:10px"><input class="input mono" id="oaCursorTokenInput" placeholder="key_... / eyJ..." required /></div>' +
              '<div class="row" style="justify-content:flex-end"><button type="submit" class="btn btn-sm">' + esc(t('提交并连接', 'Connect')) + '</button></div>' +
              '</form></div>';
            var cpCurBtn = document.getElementById('oaCopyAuthUrl');
            if (cpCurBtn) cpCurBtn.onclick = function () { copyText(res.authorizeUrl); };
            document.getElementById('oauthCursorTokenForm').onsubmit = async function (ev) {
              ev.preventDefault();
              setModalError('');
              var rawTok = (document.getElementById('oaCursorTokenInput').value || '').trim();
              try {
                await api('/model/oauth/complete', {
                  method: 'POST',
                  body: JSON.stringify({ sessionId: res.sessionId, token: rawTok })
                });
                wrappedClose();
                toast(t('Cursor 接入成功', 'Cursor connected'), 'success');
                await loadModels();
                render();
              } catch (errCur) {
                var msgCur = (errCur && errCur.message) || t('Cursor 接入失败', 'Cursor connection failed');
                setModalError(msgCur);
                toast(msgCur, 'danger');
              }
            };
          } else if (res.flow === 'device') {
            box.innerHTML =
              '<div class="oauth-step-card">' +
              '<div style="font-size:12.5px;color:var(--text-secondary);margin-bottom:8px">' + esc(t('1. 打开授权页面并输入以下设备验证码：', '1. Open the verification page and enter this code:')) + '</div>' +
              '<div class="row" style="gap:8px;margin-bottom:12px"><div class="oauth-code-box">' + esc(res.userCode) + '</div><button type="button" class="btn btn-secondary btn-sm" id="oaCopyUserCode">' + esc(t('复制验证码', 'Copy Code')) + '</button></div>' +
              '<div class="row" style="gap:8px">' +
              '<a class="btn btn-sm" href="' + esc(res.verificationUriComplete || res.verificationUri) + '" target="_blank" rel="noopener">' + esc(t('打开授权页面', 'Open Verification Page')) + '</a>' +
              '<span id="oaPollStatus" style="font-size:12px;color:var(--text-secondary)">' + esc(t('等待授权确认中...', 'Waiting for authorization...')) + '</span>' +
              '</div></div>';
            var cpBtn = document.getElementById('oaCopyUserCode');
            if (cpBtn) cpBtn.onclick = function () { copyText(res.userCode); };
          } else {
            var hintHtml = '';
            if (res.loopbackListening) {
              hintHtml = '<div class="oauth-hint-bar ok"><span>&#10003;</span><span>' +
                esc(t('本地回调端口已就绪 (', 'Local callback ready (') + res.redirectUri + t(')，本机浏览器授权后将自动完成。如在远程机器操作，请复制浏览器跳转后的完整地址粘贴到下方。', '). In remote browsers, paste the redirected URL below.')) +
                '</span></div>';
            } else if (tpl.oauthProviderId === 'anthropic-claude') {
              hintHtml = '<div class="oauth-hint-bar"><span>&#8505;</span><span>' +
                esc(t('授权后 Anthropic 页面将显示 code#state，点击复制并粘贴到下方即可完成。', 'After authorizing, Anthropic displays code#state. Copy and paste it below.')) +
                '</span></div>';
            }
            box.innerHTML =
              hintHtml +
              '<div class="oauth-step-card">' +
              '<div style="font-size:12.5px;font-weight:600;margin-bottom:8px">' + esc(t('1. 前往浏览器完成登录授权', '1. Complete sign-in in your browser')) + '</div>' +
              '<div class="row" style="gap:8px">' +
              '<a class="btn btn-sm" href="' + esc(res.authorizeUrl) + '" target="_blank" rel="noopener">' + esc(t('打开授权页面', 'Open Authorization Page')) + '</a>' +
              '<button type="button" class="btn btn-secondary btn-sm" id="oaCopyAuthUrl">' + esc(t('复制授权链接', 'Copy Link')) + '</button>' +
              '</div></div>' +
              '<div class="oauth-step-card">' +
              '<div style="font-size:12.5px;font-weight:600;margin-bottom:6px">' + esc(t('2. 自动回调或手动粘贴', '2. Auto-callback or manual paste')) + '</div>' +
              '<div style="font-size:12px;color:var(--text-secondary);margin-bottom:8px">' + esc(t('粘贴跳转后的完整 URL（含 ?code=...&state=...）或授权码（支持 Claude code#state）：', 'Paste full callback URL or authorization code (supports Claude code#state):')) + '</div>' +
              '<form id="oauthCompleteForm">' +
              '<div class="field-group" style="margin-bottom:10px"><input class="input mono" id="oaManualInput" placeholder="' + esc(tpl.oauthProviderId === 'anthropic-claude' ? 'code#state' : (res.redirectUri || 'http://localhost:1455/auth/callback') + '?code=...&state=...') + '" required /></div>' +
              '<div class="row" style="justify-content:space-between"><span id="oaPollStatus" style="font-size:12px;color:var(--text-muted)">' + esc(t('监听回调中...', 'Waiting for callback...')) + '</span><button type="submit" class="btn btn-sm">' + esc(t('完成授权', 'Complete OAuth')) + '</button></div>' +
              '</form></div>';
            var cpUrlBtn = document.getElementById('oaCopyAuthUrl');
            if (cpUrlBtn) cpUrlBtn.onclick = function () { copyText(res.authorizeUrl); };
            document.getElementById('oauthCompleteForm').onsubmit = async function (ev) {
              ev.preventDefault();
              setModalError('');
              var rawVal = document.getElementById('oaManualInput').value.trim();
              var bodyComplete = { sessionId: res.sessionId };
              if (rawVal.indexOf('http://') === 0 || rawVal.indexOf('https://') === 0 || rawVal.indexOf('code=') !== -1) {
                bodyComplete.callbackUrl = rawVal;
              } else {
                bodyComplete.code = rawVal;
              }
              try {
                await api('/model/oauth/complete', { method: 'POST', body: JSON.stringify(bodyComplete) });
                wrappedClose();
                toast(t('OAuth 接入成功', 'OAuth connected'), 'success');
                await loadModels();
                render();
              } catch (err2) {
                var msg2 = (err2 && err2.message) || t('OAuth 完成失败', 'OAuth completion failed');
                setModalError(msg2);
                toast(msg2, 'danger');
              }
            };
          }

          onMsg = async function (msgEv) {
            if (msgEv && msgEv.data && msgEv.data.type === 'rokbot-model-oauth-callback' && msgEv.data.ok) {
              wrappedClose();
              toast(t('OAuth 自动回调成功', 'OAuth connected via callback'), 'success');
              await loadModels();
              render();
            }
          };
          window.addEventListener('message', onMsg);

          var intervalMs = Math.max(2000, Number(res.intervalSec || 2) * 1000);
          pollTimer = setInterval(async function () {
            try {
              var st = await api('/model/oauth/sessions/' + encodeURIComponent(res.sessionId));
              if (st.status === 'completed') {
                wrappedClose();
                toast(t('OAuth 授权已完成', 'OAuth connected'), 'success');
                await loadModels();
                render();
              } else if (st.status === 'failed' || st.status === 'expired') {
                stopMonitors();
                var errTxt = st.error || st.status;
                var stEl = document.getElementById('oaPollStatus');
                if (stEl) stEl.textContent = errTxt;
                setModalError(errTxt);
              }
            } catch (pollErr) {}
          }, intervalMs);
        } catch (err) {
          var msg = (err && err.message) || t('OAuth 启动失败', 'OAuth start failed');
          var pbox = document.getElementById('oauthPendingBox');
          if (!isCustom && /clientId is required/i.test(msg)) {
            setModalError('');
            advExpanded = true;
            var formEl = document.getElementById('oauthStartForm');
            if (formEl) {
              formEl.classList.remove('hidden');
              enhanceCustomSelects(formEl);
            }
            if (advBtn) advBtn.innerHTML = renderOAuthAdvToggleInner(true);
            if (pbox) {
              pbox.classList.remove('hidden');
              pbox.innerHTML =
                '<div class="oauth-hint-bar"><span>&#8505;</span><span>' +
                esc(
                  tpl.oauthProviderId === 'google-gemini'
                    ? t(
                        '请填写 Google Cloud 桌面端 OAuth Client ID 与 Client Secret（或在 Host 环境变量设置 GEMINI_OAUTH_CLIENT_ID / GEMINI_OAUTH_CLIENT_SECRET），授权回调 URI 请配置为 http://localhost:8085/oauth2callback',
                        'Enter your Google Desktop OAuth Client ID & Client Secret (or set GEMINI_OAUTH_CLIENT_ID / GEMINI_OAUTH_CLIENT_SECRET on Host). Authorized redirect URI: http://localhost:8085/oauth2callback'
                      )
                    : t('请填写 OAuth Client ID 后点击重试。', 'Enter your OAuth Client ID below and retry.')
                ) +
                '</span></div>';
            }
            var cidFocus = document.getElementById('oaClientId');
            if (cidFocus) cidFocus.focus();
            return;
          }
          setModalError(msg);
          if (pbox) {
            pbox.innerHTML = '<div style="padding:8px 0;font-size:12.5px;color:var(--text-secondary)">' + esc(t('可展开下方高级设置检查参数后重试。', 'Open Advanced settings below to adjust parameters and retry.')) + '</div>';
          }
          toast(msg, 'danger');
        }
      };

      document.getElementById('oauthStartForm').onsubmit = function (e) {
        e.preventDefault();
        void startOAuthFlow();
      };

      if (!isCustom) {
        void startOAuthFlow();
      }
    });
  }

  function openCustomProviderPluginModal() {
    var sampleJson = JSON.stringify({
      schemaVersion: 1,
      id: 'my-custom-provider',
      name: 'My Provider',
      nameZh: '我的自定义服务商',
      version: '1.0.0',
      category: 'custom',
      description: 'OpenAI-compatible custom endpoint',
      authType: 'api-key',
      apiFormat: 'openai',
      baseUrl: 'https://api.example.com/v1',
      defaultModels: ['gpt-4o-mini']
    }, null, 2);
    var body =
      '<form id="customProvPluginForm">' +
      '<div class="field-group"><label class="field-label">' + esc(t('方式一：从 HTTPS Manifest URL 安装', 'Option 1: Install from HTTPS Manifest URL')) + '</label>' +
      '<input class="input mono" id="cppUrl" placeholder="https://example.com/provider-plugin.json" /></div>' +
      '<div class="field-group"><label class="field-label">' + esc(t('方式二：粘贴插件 JSON Manifest（URL 留空时生效）', 'Option 2: Paste Plugin JSON Manifest')) + '</label>' +
      '<textarea class="textarea mono" id="cppJson" style="min-height:190px;font-size:11.5px">' + esc(sampleJson) + '</textarea></div>' +
      '<div class="row" style="justify-content:flex-end;margin-top:12px"><button type="submit" class="btn btn-sm">' + esc(t('校验并安装', 'Validate & Install')) + '</button></div>' +
      '</form>';
    openModal(t('安装自定义提供商插件', 'Install Custom Provider Plugin'), body, function (close) {
      document.getElementById('customProvPluginForm').onsubmit = async function (e) {
        e.preventDefault();
        var urlVal = (document.getElementById('cppUrl').value || '').trim();
        var jsonVal = (document.getElementById('cppJson').value || '').trim();
        try {
          var payload;
          if (urlVal) {
            payload = { url: urlVal };
          } else {
            payload = { manifest: JSON.parse(jsonVal) };
          }
          await api('/model/provider-plugins/install', { method: 'POST', body: JSON.stringify(payload) });
          close();
          toast(t('自定义插件已安装', 'Custom provider plugin installed'), 'success');
          await loadModels();
          render();
        } catch (err) {
          toast(err.message || t('安装失败，请检查 JSON 或 URL', 'Install failed'), 'danger');
        }
      };
    });
  }

  function openQuickConnectModal(preset) {
    var modelsList = preset.models || preset.defaultModels || [];
    var mediaModelsList = Array.isArray(preset.mediaModels) ? preset.mediaModels : [];
    var decisionModelsList = mediaModelsList.filter(function (mm) { return mm && mm.modality === 'decision'; });
    var nonDecisionMediaList = mediaModelsList.filter(function (mm) { return mm && mm.modality !== 'decision'; });
    var isDecisionOnly = modelsList.length === 0 && decisionModelsList.length > 0 && nonDecisionMediaList.length === 0;
    var isMediaOnly = modelsList.length === 0 && nonDecisionMediaList.length > 0 && !isDecisionOnly;
    var modelOpts = modelsList.map(function (m) {
      return '<option value="' + esc(m) + '">' + esc(m) + '</option>';
    }).join('');
    var decisionOpts = decisionModelsList.map(function (mm) {
      return '<option value="' + esc(mm.id) + '">' + esc((mm.displayName || mm.id) + ' (' + mm.id + ')') + '</option>';
    }).join('');
    var primaryMedia = nonDecisionMediaList[0] || null;
    var primaryDecision = decisionModelsList[0] || null;
    var providers = (state.modelResp && state.modelResp.config && state.modelResp.config.providers) || [];
    var existingProv = providers.find(function (p) { return p.id === ('prov-' + preset.id) || p.id === preset.id; });
    var keyPlaceholder = preset.requiresKey !== false
      ? (existingProv && existingProv.hasApiKey ? t('已配置（留空保持不变）', 'Configured (leave blank to keep)') : 'sk-... / API Key')
      : t('本地/免费模型无需 API Key（可留空）', 'Optional for local/free servers');
    var keyRequired = (preset.requiresKey !== false) && !(existingProv && existingProv.hasApiKey);
    var docsLink = preset.docsUrl || preset.apiKeyUrl || preset.websiteUrl || '';
    var titleLabel = t(preset.nameZh || preset.name, preset.name);

    var mediaPillsHtml = isMediaOnly
      ? '<div class="field-group"><label class="field-label">' + esc(t('内置语音 / 媒体模型', 'Built-in Voice / Media Models')) + '</label>' +
        '<div class="media-model-chips">' + nonDecisionMediaList.map(function (mm) {
          return '<span class="media-model-chip active" style="cursor:default">' + esc(mm.modality.toUpperCase() + ' · ' + mm.id) + '</span>';
        }).join('') + '</div></div>'
      : '';

    var decisionSectionHtml = isDecisionOnly
      ? ('<div class="field-group"><label class="field-label">' + esc(t('决策 / 重排模型 (Decision Model)', 'Decision / Rerank Model')) + '</label>' +
        '<select class="select mono" id="qcDecisionModel">' + decisionOpts + '</select></div>' +
        '<div class="field-group"><label class="row" style="gap:10px;font-size:12.5px">' + switchHtml('qcApplyDecisionGate', true) + '<span>' + esc(t('接入后立即设为快速决策门控 (decisionGate)', 'Set as Decision Gate (decisionGate) after connect')) + '</span></label></div>')
      : ((!isMediaOnly && decisionModelsList.length > 0)
          ? ('<div class="field-group" style="padding:10px 12px;border-radius:10px;background:var(--bg-subtle);border:1px solid var(--border-subtle)">' +
            '<label class="field-label" style="margin-bottom:6px">' + esc(t('内置决策 / 审核模型（可选）', 'Built-in Decision / Guardrail Model (optional)')) + '</label>' +
            '<select class="select mono" id="qcDecisionModel" style="margin-bottom:8px">' + decisionOpts + '</select>' +
            '<label class="row" style="gap:10px;font-size:12px">' + switchHtml('qcApplyDecisionGate', false) + '<span>' + esc(t('同时接入内置决策模型并设为快速决策门控 (decisionGate)', 'Also connect and bind as Decision Gate (decisionGate)')) + '</span></label>' +
            '</div>')
          : '');

    var body =
      '<div class="row" style="gap:10px;align-items:center;margin-bottom:12px">' +
      renderProviderIcon(preset.iconKey || preset.id, 26, preset.iconSvg || '') +
      '<div style="min-width:0;flex:1">' +
      '<div style="font-size:12.5px;color:var(--text-secondary)">' + esc(t(preset.descriptionZh || preset.description || '', preset.description || '')) + '</div>' +
      '<div class="row" style="gap:8px;margin-top:3px"><span class="mono" style="font-size:11px;color:var(--text-muted)">' + esc(preset.baseUrl) + '</span>' +
      (docsLink ? '<a class="mq-ext-link" href="' + esc(docsLink) + '" target="_blank" rel="noopener">' + esc(t('获取 API Key ↗', 'Get API Key ↗')) + '</a>' : '') +
      '</div></div></div>' +
      '<form id="quickConnectForm">' +
      '<div class="field-group"><label class="field-label">Base URL</label><input class="input mono" id="qcBaseUrl" value="' + esc(preset.baseUrl || '') + '" required /></div>' +
      (isMediaOnly
        ? mediaPillsHtml
        : isDecisionOnly
          ? ''
          : ('<div class="field-group"><label class="field-label">' + esc(t('初始模型 (Model)', 'Starter Model')) + '</label>' +
            (modelOpts ? '<select class="select mono" id="qcModel">' + modelOpts + '</select>' : '<input class="input mono" id="qcModel" placeholder="model-id" required />') +
            '</div>')) +
      '<div class="field-group"><label class="field-label">API Key</label><div class="row" style="gap:8px;flex-wrap:nowrap"><input class="input mono" id="qcApiKey" type="password" autocomplete="new-password" style="flex:1" placeholder="' + esc(keyPlaceholder) + '"' + (keyRequired ? ' required' : '') + ' /><button type="button" class="btn btn-ghost btn-xs" id="qcToggleKeyVisBtn" style="flex-shrink:0">' + esc(t('显示', 'Show')) + '</button></div></div>' +
      (isMediaOnly
        ? '<div class="field-group"><label class="row" style="gap:10px;font-size:12.5px">' + switchHtml('qcApplyMediaDefault', true) + '<span>' + esc(t('接入后立即设为默认 ' + (primaryMedia ? primaryMedia.modality.toUpperCase() : '媒体') + ' 服务', 'Set as default ' + (primaryMedia ? primaryMedia.modality.toUpperCase() : 'media') + ' provider')) + '</span></label></div>'
        : isDecisionOnly
          ? decisionSectionHtml
          : ('<div class="field-group"><label class="row" style="gap:10px;font-size:12.5px">' + switchHtml('qcAutoSync', true) + '<span>' + esc(t('接入后自动同步最新模型列表', 'Auto-sync model list after connect')) + '</span></label></div>' +
            '<div class="field-group"><label class="row" style="gap:10px;font-size:12.5px">' + switchHtml('qcSetAsDefault', false) + '<span>' + esc(t('设为当前默认主模型 (不勾选则保留现有默认路由)', 'Set as default primary model (preserves existing defaultRoute if off)')) + '</span></label></div>' +
            decisionSectionHtml)) +
      '<div class="row" style="justify-content:flex-end;margin-top:14px"><button type="submit" class="btn btn-sm">' + esc(t('立即接入', 'Connect Now')) + '</button></div>' +
      '</form>';

    openModal(t('接入: ', 'Connect: ') + titleLabel, body, function (close) {
      var qcKeyToggle = document.getElementById('qcToggleKeyVisBtn');
      var qcKeyInp = document.getElementById('qcApiKey');
      if (qcKeyToggle && qcKeyInp) {
        qcKeyToggle.onclick = function () {
          var show = qcKeyInp.type === 'password';
          qcKeyInp.type = show ? 'text' : 'password';
          qcKeyToggle.textContent = show ? t('隐藏', 'Hide') : t('显示', 'Show');
        };
      }
      document.getElementById('quickConnectForm').onsubmit = async function (e) {
        e.preventDefault();
        var modelEl = document.getElementById('qcModel');
        var model = modelEl ? modelEl.value : '';
        var decModelEl = document.getElementById('qcDecisionModel');
        var decModel = decModelEl ? decModelEl.value : (primaryDecision ? primaryDecision.id : '');
        var baseUrl = (document.getElementById('qcBaseUrl') && document.getElementById('qcBaseUrl').value.trim()) || preset.baseUrl;
        var apiKey = cleanApiKeyInput(document.getElementById('qcApiKey').value);
        if (apiKey && isLikelyUrlAsApiKey(apiKey)) {
          return toast(t('API Key 不能是网址，请粘贴有效的 API 密钥 (例如 sk-or-v1-...)', 'API Key cannot be a URL'), 'warning');
        }
        var autoSync = Boolean(document.getElementById('qcAutoSync') && document.getElementById('qcAutoSync').checked);
        var setAsDefault = Boolean(document.getElementById('qcSetAsDefault') && document.getElementById('qcSetAsDefault').checked);
        var applyMediaDef = Boolean(document.getElementById('qcApplyMediaDefault') && document.getElementById('qcApplyMediaDefault').checked);
        var applyDecisionGate = Boolean(document.getElementById('qcApplyDecisionGate') && document.getElementById('qcApplyDecisionGate').checked);
        try {
          var payload = {
            presetId: preset.id,
            baseUrl: baseUrl || undefined,
            apiKey: apiKey || undefined,
            setAsDefault: (isMediaOnly || isDecisionOnly) ? false : setAsDefault,
            autoSync: (isMediaOnly || isDecisionOnly) ? false : autoSync
          };
          if (isMediaOnly || isDecisionOnly) {
            payload.models = [];
          } else {
            payload.model = model;
          }
          if (isDecisionOnly) {
            payload.decisionModel = decModel || undefined;
            payload.setAsDecisionGate = applyDecisionGate;
          } else if (applyDecisionGate && decModel) {
            payload.decisionModel = decModel;
            payload.setAsDecisionGate = true;
          }
          var res = await api('/models/quick-connect', {
            method: 'POST',
            body: JSON.stringify(payload)
          });
          if (isMediaOnly && applyMediaDef && primaryMedia && res.providerId) {
            await api('/model/providers/' + encodeURIComponent(res.providerId) + '/set-media-default', {
              method: 'POST',
              body: JSON.stringify({ target: primaryMedia.modality, model: primaryMedia.id })
            }).catch(function () {});
          }
          state.modelResp = {
            ok: true,
            config: res.config,
            configured: res.configured,
            reload: res.reload,
            syncedCatalogs: res.syncedCatalogs || state.syncedCatalogs || {}
          };
          if (res.syncedCatalogs) state.syncedCatalogs = res.syncedCatalogs;
          close();
          toast(t('服务商接入成功: ', 'Connected: ') + titleLabel + (model ? (' (' + model + ')') : (decModel && isDecisionOnly ? (' · ' + decModel) : (primaryMedia ? (' · ' + primaryMedia.id) : ''))) + (res.decisionGateChanged ? (' · ' + t('已设为决策门控', 'Decision Gate set')) : '') + (res.syncedModelsCount ? (' · ' + res.syncedModelsCount + t(' 个模型', ' models')) : ''), 'success');
          await loadModels();
          render();
          if (res.providerId && (preset.id === 'openrouter-free' || preset.id === 'openrouter' || String(preset.baseUrl || '').indexOf('openrouter.ai') !== -1)) {
            openProviderDetailModal(res.providerId);
          }
        } catch (err) { toast(err.message, 'danger'); }
      };
    });
  }

  function parseTokenShorthand(raw) {
    var s = String(raw || '').trim().toLowerCase();
    if (!s) return 0;
    var m = /^(\\d+(?:\\.\\d+)?)\\s*([km]?)$/.exec(s);
    if (!m) return 0;
    var n = Number(m[1]);
    if (!isFinite(n) || n <= 0) return 0;
    if (m[2] === 'm') return Math.round(n * 1000000);
    if (m[2] === 'k') return Math.round(n * 1000);
    return Math.round(n);
  }

  function parseMaxOutputSpec(raw) {
    var out = { defaultMax: 0, perModel: {} };
    var parts = String(raw || '').split(/[,;\\n]+/);
    for (var i = 0; i < parts.length; i++) {
      var p = parts[i].trim();
      if (!p) continue;
      var eq = p.indexOf('=');
      if (eq > 0) {
        var mk = p.slice(0, eq).trim();
        var mv = parseTokenShorthand(p.slice(eq + 1));
        if (mk && mv > 0) out.perModel[mk] = mv;
      } else {
        var dv = parseTokenShorthand(p);
        if (dv > 0) out.defaultMax = dv;
      }
    }
    return out;
  }

  function formatMaxOutputSpec(prov) {
    if (!prov) return '';
    var parts = [];
    if (prov.defaultMaxOutputTokens > 0) {
      var d = prov.defaultMaxOutputTokens;
      parts.push(d >= 1024 && d % 1024 === 0 ? (Math.round(d / 1024) + 'k') : String(d));
    }
    var pm = prov.modelMaxOutputTokens;
    if (pm && typeof pm === 'object') {
      Object.keys(pm).forEach(function (k) {
        var v = Number(pm[k]);
        if (v > 0) parts.push(k + '=' + (v >= 1024 && v % 1024 === 0 ? (Math.round(v / 1024) + 'k') : String(v)));
      });
    }
    return parts.join(', ');
  }

  function parseProviderHeadersText(raw) {
    var out = {};
    var lines = String(raw || '').split(/\\r?\\n/);
    for (var i = 0; i < lines.length; i++) {
      var line = lines[i].trim();
      if (!line) continue;
      var idx = line.indexOf(':');
      if (idx <= 0) continue;
      var k = line.slice(0, idx).trim();
      var v = line.slice(idx + 1).trim();
      if (k && v) out[k] = v;
    }
    return out;
  }

  function formatProviderHeadersText(hdrs) {
    if (!hdrs || typeof hdrs !== 'object') return '';
    return Object.keys(hdrs).map(function (k) { return k + ': ' + hdrs[k]; }).join('\\n');
  }

  function openProviderModal(existing, modalOpts) {
    modalOpts = modalOpts || {};
    var reopenDetailId = (!modalOpts.onSaved && existing && state.activeProviderDetailId === existing.id) ? existing.id : null;
    var closedBySave = false;
    var reopenTimer = null;
    var scheduleReopen = function () {
      if (!reopenDetailId || reopenTimer) return;
      reopenTimer = setTimeout(function () {
        reopenTimer = null;
        openProviderDetailModal(reopenDetailId);
      }, 0);
    };
    var curFmt = existing ? (existing.apiFormat || 'openai') : 'openai';
    var curIconKey = (existing && existing.iconKey) || (existing ? resolveModelBrandKey(existing.name, existing.baseUrl, existing.oauthProviderId || '') : '');
    var curIconDataUrl = (existing && existing.iconDataUrl) || '';
    var curExtraEps = (existing && existing.extraEndpoints) || {};
    var curProfiles = existing ? ((state.modelResp && state.modelResp.config && state.modelResp.config.profiles) || []).filter(function (pr) { return pr.providerId === existing.id; }) : [];
    var initModelsStr = curProfiles.map(function (pr) { return pr.model; }).join(', ');
    var allProfs = (state.modelResp && state.modelResp.config && state.modelResp.config.profiles) || [];
    var iconMap = (typeof window !== 'undefined' && window.ROKBOT_PROVIDER_ICONS) || {};
    var builtinKeys = Object.keys(iconMap).slice(0, 36);

    var curCtxLabel = (existing && existing.defaultContextWindowTokens)
      ? (existing.defaultContextWindowTokens >= 1000000 && existing.defaultContextWindowTokens % 1000000 === 0 ? ((existing.defaultContextWindowTokens / 1000000) + 'm') : (Math.round(existing.defaultContextWindowTokens / 1000) + 'k'))
      : '';

    var titleHtml =
      '<div class="row" style="gap:9px;align-items:center">' +
      '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" style="color:var(--text-secondary)"><path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"/><polyline points="3.27 6.96 12 12.01 20.73 6.96"/><line x1="12" y1="22.08" x2="12" y2="12"/></svg>' +
      '<strong style="font-size:15.5px">' + esc(existing ? t('编辑供应商', 'Edit Provider') : t('自定义供应商', 'Custom Provider')) + '</strong>' +
      '</div>';

    var body =
      '<form id="providerModalForm" class="mq-form-grid">' +

      '<div class="mq-form-row">' +
      '<div class="mq-form-row-label">' + esc(t('名称', 'Name')) + '</div>' +
      '<div class="mq-form-row-body">' +
      '<input class="input" id="pmName" value="' + esc(existing ? existing.name : '') + '" placeholder="' + esc(t('例如 My Relay', 'e.g. My Relay')) + '" required />' +
      '</div>' +
      '</div>' +

      '<div class="mq-form-row">' +
      '<div class="mq-form-row-label">Base URL</div>' +
      '<div class="mq-form-row-body">' +
      '<div class="mq-seg-group" id="pmFormatSeg">' +
      [
        ['openai', t('OpenAI 兼容', 'OpenAI')],
        ['openai-responses', 'OpenAI Responses'],
        ['anthropic', t('Anthropic 兼容', 'Anthropic')],
        ['gemini', t('Gemini 兼容', 'Gemini')]
      ].map(function (entry) {
        return '<button type="button" class="mq-seg-btn' + (curFmt === entry[0] ? ' active' : '') + '" data-pm-fmt="' + entry[0] + '">' + esc(entry[1]) + '</button>';
      }).join('') +
      '</div>' +
      '<input type="hidden" id="pmFormat" value="' + esc(curFmt) + '" />' +
      '<input class="input mono" id="pmBaseUrl" value="' + esc(existing ? existing.baseUrl : '') + '" placeholder="https://.../v1" required />' +
      '<div class="row" style="gap:6px;flex-wrap:wrap">' +
      '<button type="button" class="btn btn-secondary btn-xs" id="pmDetectProtocolBtn" style="height:30px">' + esc(t('检测协议', 'Detect Protocol')) + '</button>' +
      '<input class="input mono" id="pmProbeModel" style="flex:1;min-width:150px;height:30px;font-size:12px" placeholder="' + esc(t('试用的模型 · 留空则自动挑选', 'Probe model (optional)')) + '" />' +
      '<button type="button" class="btn btn-secondary btn-xs" id="pmTestSelectedModelsBtn" style="height:30px">' + esc(t('逐个检测已选模型', 'Test Models')) + '</button>' +
      '</div>' +
      '<div id="pmDetectResultSlot" class="mq-probe-chips"></div>' +
      '</div>' +
      '</div>' +

      '<div class="mq-form-row">' +
      '<div class="mq-form-row-label">' + esc(t('API 密钥', 'API Key')) + '</div>' +
      '<div class="mq-form-row-body">' +
      '<div class="row" style="gap:8px;flex-wrap:nowrap">' +
      '<input class="input mono" id="pmApiKey" type="password" style="flex:1" autocomplete="new-password" placeholder="' + esc(existing && existing.hasApiKey ? t('已配置（留空保持原密钥）', 'Configured (leave blank to keep)') : t('粘贴 API 密钥', 'Paste API key')) + '" />' +
      '<button type="button" class="btn btn-ghost btn-xs" id="pmToggleKeyVisBtn" style="flex-shrink:0">' + esc(t('显示', 'Show')) + '</button>' +
      '</div>' +
      '</div>' +
      '</div>' +

      '<div class="mq-form-row">' +
      '<div class="mq-form-row-label">' + esc(t('图标', 'Icon')) + '</div>' +
      '<div class="mq-form-row-body">' +
      '<div class="row" style="gap:8px;flex-wrap:wrap;align-items:center">' +
      '<span class="mq-icon-preview-box" id="pmIconPreview">' + renderProviderIcon(curIconKey || 'custom', 22, curIconDataUrl) + '</span>' +
      '<button type="button" class="btn btn-secondary btn-xs" id="pmUploadIconBtn">' + esc(t('选择图片...', 'Upload...')) + '</button>' +
      '<input type="file" id="pmIconFileInput" accept="image/*" class="hidden" data-no-enhance="1" />' +
      '<button type="button" class="btn btn-secondary btn-xs" id="pmFetchIconBtn">' + esc(t('获取图标', 'Fetch Icon')) + '</button>' +
      '<button type="button" class="btn btn-secondary btn-xs" id="pmBuiltinIconBtn">' + esc(t('内置图标', 'Built-in')) + '</button>' +
      ((curIconDataUrl || curIconKey) ? '<button type="button" class="btn btn-ghost btn-xs" id="pmClearIconBtn">' + esc(t('清除', 'Clear')) + '</button>' : '') +
      '</div>' +
      '<div id="pmBuiltinIconGrid" class="mq-builtin-icon-grid hidden">' +
      builtinKeys.map(function (bk) {
        return '<button type="button" class="mq-builtin-icon-btn' + (curIconKey === bk && !curIconDataUrl ? ' active' : '') + '" data-pm-pick-icon="' + esc(bk) + '" title="' + esc(bk) + '">' + renderProviderIcon(bk, 18) + '</button>';
      }).join('') +
      '</div>' +
      '</div>' +
      '</div>' +

      '<div class="mq-form-row">' +
      '<div class="mq-form-row-label">' + esc(t('模型', 'Models')) + '</div>' +
      '<div class="mq-form-row-body">' +
      '<div class="row" style="gap:8px;flex-wrap:nowrap">' +
      '<input class="input mono" id="pmModelsInput" style="flex:1" value="' + esc(initModelsStr) + '" placeholder="' + esc(t('模型 ID，逗号分隔 · 例如 gpt-5.4, gemini-decision-1, rerank-v3.5', 'Model IDs, comma-separated (supports chat, decision, rerank)')) + '" />' +
      '<button type="button" class="btn btn-secondary btn-xs" id="pmFetchModelsBtn" style="flex-shrink:0;height:34px">' + esc(t('获取模型', 'Fetch Models')) + '</button>' +
      '</div>' +
      '<label class="row" style="gap:6px;font-size:11.5px;color:var(--text-secondary);cursor:pointer;margin-top:4px;width:fit-content"><input type="checkbox" id="pmBindDecisionGate" /><span>' + esc(t('如包含决策 / 审核 / 重排模型，保存后自动设为快速决策门控 (decisionGate)', 'If decision/moderation/rerank model included, bind as Decision Gate on save')) + '</span></label>' +
      '<div id="pmFetchedModelsSlot" style="display:flex;flex-wrap:wrap;gap:5px;max-height:140px;overflow-y:auto"></div>' +
      '</div>' +
      '</div>' +

      '<div style="display:flex;flex-direction:column;gap:8px;padding-top:4px">' +
      '<button type="button" class="mq-collapse-trigger" id="pmAdvToggle"><span>' + esc(t('高级', 'Advanced')) + '</span><span id="pmAdvChev">' + CHEV_DOWN_SVG + '</span></button>' +
      '<div id="pmAdvBody" class="mq-collapse-body hidden">' +
      '<div class="row" style="gap:10px;flex-wrap:wrap">' +
      '<div class="field-group" style="margin:0;flex:1;min-width:180px"><label class="field-label">' + esc(t('上下文窗口', 'Context Window')) + '</label>' +
      '<input class="input mono" id="pmAdvCtx" value="' + esc(curCtxLabel) + '" placeholder="128k / 1m" />' +
      '<div class="mq-ctx-pills" style="margin-top:5px">' +
      ['128k', '200k', '256k', '400k', '512k', '1m'].map(function (c) {
        return '<button type="button" class="mq-ctx-pill" data-pm-ctx-pill="' + c + '">' + c.toUpperCase() + '</button>';
      }).join('') + '</div></div>' +
      '<div class="field-group" style="margin:0;flex:1;min-width:200px"><label class="field-label">' + esc(t('最大输出', 'Max Output')) + '</label>' +
      '<input class="input mono" id="pmAdvMaxOut" value="' + esc(formatMaxOutputSpec(existing)) + '" placeholder="' + esc(t('如 32k，或 gpt-5.4=128k', 'e.g. 32k, or gpt-5.4=128k')) + '" />' +
      '<div class="mq-ctx-pills" style="margin-top:5px">' +
      ['8k', '16k', '32k', '64k', '128k'].map(function (m) {
        return '<button type="button" class="mq-ctx-pill" data-pm-maxout-pill="' + m + '">' + m.toUpperCase() + '</button>';
      }).join('') + '</div></div>' +
      '</div>' +
      '<div class="field-group" style="margin:0"><label class="field-label">' + esc(t('自定义请求头（每行 Key: Value）', 'Custom Headers (Key: Value per line)')) + '</label>' +
      '<textarea class="textarea mono" id="pmAdvHeaders" rows="2" style="font-size:11.5px;min-height:54px" placeholder="X-Custom-Header: value">' + esc(formatProviderHeadersText(existing && existing.headers)) + '</textarea></div>' +
      '<div class="row" style="gap:10px;flex-wrap:wrap">' +
      '<div class="field-group" style="margin:0;width:130px"><label class="field-label">' + esc(t('超时（秒）', 'Timeout (sec)')) + '</label><input class="input mono" id="pmAdvTimeoutSec" type="number" min="5" max="600" placeholder="120" value="' + esc(existing && existing.timeoutMs ? String(Math.round(existing.timeoutMs / 1000)) : '') + '" /></div>' +
      '<div class="field-group" style="margin:0;flex:1;min-width:170px"><label class="field-label">' + esc(t('备用模型档案', 'Fallback Profile')) + '</label><select class="select" id="pmAdvFallback">' +
      '<option value="">' + esc(t('无', 'None')) + '</option>' +
      allProfs.filter(function (pr) { return !existing || pr.providerId !== existing.id; }).map(function (pr) {
        return '<option value="' + esc(pr.id) + '"' + (existing && existing.fallbackProfileId === pr.id ? ' selected' : '') + '>' + esc(pr.name + ' (' + pr.model + ')') + '</option>';
      }).join('') +
      '</select></div>' +
      '<div class="field-group" style="margin:0;flex:1;min-width:160px"><label class="field-label">' + esc(t('官网 URL', 'Website URL')) + '</label><input class="input mono" id="pmAdvWebsite" placeholder="https://..." value="' + esc((existing && existing.websiteUrl) || '') + '" /></div>' +
      '</div>' +
      '<div class="row" style="gap:16px;flex-wrap:wrap">' +
      '<label class="row" style="gap:6px;font-size:12px;color:var(--text-secondary);cursor:pointer"><input type="checkbox" id="pmAdvOnlyRouting"' + (existing && existing.onlyViaRouting ? ' checked' : '') + ' /><span>' + esc(t('只通过路由分组使用', 'Only use via routing groups')) + '</span></label>' +
      '<label class="row" style="gap:6px;font-size:12px;color:var(--text-secondary);cursor:pointer"><input type="checkbox" id="pmAdvEnabled"' + (!existing || existing.enabled !== false ? ' checked' : '') + ' /><span>' + esc(t('启用该供应商', 'Enable provider')) + '</span></label>' +
      '</div>' +
      '</div>' +

      '<button type="button" class="mq-collapse-trigger" id="pmMoreEpToggle"><span>' + esc(t('更多端点', 'More Endpoints')) + '</span><span id="pmMoreEpChev">' + CHEV_DOWN_SVG + '</span></button>' +
      '<div id="pmMoreEpBody" class="mq-collapse-body hidden">' +
      '<div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:8px">' +
      '<div class="field-group" style="margin:0"><label class="field-label">OpenAI Chat URL</label><input class="input mono" id="pmEpOpenai" placeholder="https://.../v1" value="' + esc(curExtraEps.openai || '') + '" /></div>' +
      '<div class="field-group" style="margin:0"><label class="field-label">OpenAI Responses URL</label><input class="input mono" id="pmEpResponses" placeholder="https://.../v1" value="' + esc(curExtraEps['openai-responses'] || '') + '" /></div>' +
      '<div class="field-group" style="margin:0"><label class="field-label">Anthropic URL</label><input class="input mono" id="pmEpAnthropic" placeholder="https://..." value="' + esc(curExtraEps.anthropic || '') + '" /></div>' +
      '<div class="field-group" style="margin:0"><label class="field-label">Decision / Rerank URL</label><input class="input mono" id="pmEpDecision" placeholder="https://.../rerank" value="' + esc(curExtraEps.decision || '') + '" /></div>' +
      '<div class="field-group" style="margin:0"><label class="field-label">Image URL</label><input class="input mono" id="pmEpImage" placeholder="https://.../v1/images/generations" value="' + esc(curExtraEps.image || '') + '" /></div>' +
      '<div class="field-group" style="margin:0"><label class="field-label">Video URL</label><input class="input mono" id="pmEpVideo" placeholder="https://.../v1/videos" value="' + esc(curExtraEps.video || '') + '" /></div>' +
      '<div class="field-group" style="margin:0"><label class="field-label">STT URL</label><input class="input mono" id="pmEpStt" placeholder="https://.../v1/audio/transcriptions" value="' + esc(curExtraEps.stt || '') + '" /></div>' +
      '<div class="field-group" style="margin:0"><label class="field-label">TTS URL</label><input class="input mono" id="pmEpTts" placeholder="https://.../v1/audio/speech" value="' + esc(curExtraEps.tts || '') + '" /></div>' +
      '<div class="field-group" style="margin:0"><label class="field-label">Realtime WS URL</label><input class="input mono" id="pmEpRealtime" placeholder="wss://.../v1/realtime" value="' + esc(curExtraEps.realtime || '') + '" /></div>' +
      '<div class="field-group" style="margin:0"><label class="field-label">Web Search URL</label><input class="input mono" id="pmEpWebSearch" placeholder="https://.../search" value="' + esc(curExtraEps.webSearch || '') + '" /></div>' +
      '</div>' +
      '</div>' +
      '</div>' +

      '<div class="row" style="justify-content:flex-end;gap:8px;margin-top:8px;padding-top:12px;border-top:1px solid var(--border-subtle)">' +
      '<button type="button" class="btn btn-secondary btn-sm" id="pmCancelBtn">' + esc(t('取消', 'Cancel')) + '</button>' +
      '<button type="submit" class="btn btn-sm">' + esc(existing ? t('保存', 'Save') : t('添加', 'Add')) + '</button>' +
      '</div>' +
      '</form>';

    openModal(existing ? t('编辑供应商', 'Edit Provider') : t('自定义供应商', 'Custom Provider'), body, function (close) {
      var selectedIconKey = curIconKey;
      var selectedIconDataUrl = curIconDataUrl;
      var refreshIconPreview = function () {
        var box = document.getElementById('pmIconPreview');
        if (box) box.innerHTML = renderProviderIcon(selectedIconKey || 'custom', 22, selectedIconDataUrl);
      };

      var cancelBtn = document.getElementById('pmCancelBtn');
      if (cancelBtn) cancelBtn.onclick = close;

      var setFmt = function (fmt) {
        var hid = document.getElementById('pmFormat');
        if (hid) hid.value = fmt === 'gemini' ? 'openai' : fmt;
        var segs = document.querySelectorAll('[data-pm-fmt]');
        for (var i = 0; i < segs.length; i++) {
          segs[i].classList.toggle('active', segs[i].getAttribute('data-pm-fmt') === fmt);
        }
      };
      var segBtns = document.querySelectorAll('[data-pm-fmt]');
      for (var si = 0; si < segBtns.length; si++) {
        segBtns[si].onclick = function () {
          var f = this.getAttribute('data-pm-fmt') || 'openai';
          setFmt(f);
        };
      }

      var keyToggle = document.getElementById('pmToggleKeyVisBtn');
      var keyInp = document.getElementById('pmApiKey');
      if (keyToggle && keyInp) {
        keyToggle.onclick = function () {
          var show = keyInp.type === 'password';
          keyInp.type = show ? 'text' : 'password';
          keyToggle.textContent = show ? t('隐藏', 'Hide') : t('显示', 'Show');
        };
      }

      var toggleCollapse = function (btnId, bodyId, chevId) {
        var btn = document.getElementById(btnId);
        var panel = document.getElementById(bodyId);
        var chev = document.getElementById(chevId);
        if (!btn || !panel) return;
        btn.onclick = function () {
          var willOpen = panel.classList.contains('hidden');
          panel.classList.toggle('hidden', !willOpen);
          if (chev) chev.innerHTML = willOpen ? CHEV_UP_SVG : CHEV_DOWN_SVG;
        };
      };
      toggleCollapse('pmAdvToggle', 'pmAdvBody', 'pmAdvChev');
      toggleCollapse('pmMoreEpToggle', 'pmMoreEpBody', 'pmMoreEpChev');

      var ctxPills = document.querySelectorAll('[data-pm-ctx-pill]');
      for (var cp = 0; cp < ctxPills.length; cp++) {
        ctxPills[cp].onclick = function () {
          var inp = document.getElementById('pmAdvCtx');
          if (inp) inp.value = this.getAttribute('data-pm-ctx-pill') || '';
        };
      }
      var moPills = document.querySelectorAll('[data-pm-maxout-pill]');
      for (var mp = 0; mp < moPills.length; mp++) {
        moPills[mp].onclick = function () {
          var inp = document.getElementById('pmAdvMaxOut');
          if (inp) inp.value = this.getAttribute('data-pm-maxout-pill') || '';
        };
      }

      var upBtn = document.getElementById('pmUploadIconBtn');
      var upInp = document.getElementById('pmIconFileInput');
      if (upBtn && upInp) {
        upBtn.onclick = function () { upInp.click(); };
        upInp.onchange = function () {
          var f = upInp.files && upInp.files[0];
          if (!f) return;
          if (f.size > 48 * 1024) {
            toast(t('图标文件需小于 48KB', 'Icon file must be under 48KB'), 'warning');
            return;
          }
          var rd = new FileReader();
          rd.onload = function () {
            selectedIconDataUrl = String(rd.result || '');
            refreshIconPreview();
          };
          rd.readAsDataURL(f);
          upInp.value = '';
        };
      }

      var fetchIconBtn = document.getElementById('pmFetchIconBtn');
      if (fetchIconBtn) {
        fetchIconBtn.onclick = async function () {
          var bu = document.getElementById('pmBaseUrl').value.trim();
          if (!bu) return toast(t('请先填写 Base URL', 'Enter Base URL first'), 'warning');
          fetchIconBtn.disabled = true;
          try {
            var res = await api('/model/providers/fetch-icon', { method: 'POST', body: JSON.stringify({ baseUrl: bu }) });
            if (res && res.ok && res.dataUrl) {
              selectedIconDataUrl = res.dataUrl;
              refreshIconPreview();
              toast(t('已获取网站图标', 'Fetched favicon'), 'success');
            } else {
              toast((res && res.error) || t('未获取到图标', 'Favicon not found'), 'warning');
            }
          } catch (err) {
            toast((err && err.message) || t('获取图标失败', 'Failed to fetch icon'), 'danger');
          } finally {
            fetchIconBtn.disabled = false;
          }
        };
      }

      var biBtn = document.getElementById('pmBuiltinIconBtn');
      var biGrid = document.getElementById('pmBuiltinIconGrid');
      if (biBtn && biGrid) {
        biBtn.onclick = function () { biGrid.classList.toggle('hidden'); };
        var biPickers = biGrid.querySelectorAll('[data-pm-pick-icon]');
        for (var bkIdx = 0; bkIdx < biPickers.length; bkIdx++) {
          biPickers[bkIdx].onclick = function () {
            selectedIconKey = this.getAttribute('data-pm-pick-icon') || '';
            selectedIconDataUrl = '';
            refreshIconPreview();
            for (var j = 0; j < biPickers.length; j++) biPickers[j].classList.toggle('active', biPickers[j] === this);
            biGrid.classList.add('hidden');
          };
        }
      }

      var clrIconBtn = document.getElementById('pmClearIconBtn');
      if (clrIconBtn) {
        clrIconBtn.onclick = function () {
          selectedIconKey = '';
          selectedIconDataUrl = '';
          refreshIconPreview();
        };
      }

      var renderModelPickChips = function (list) {
        var slot = document.getElementById('pmFetchedModelsSlot');
        if (!slot) return;
        var mInp = document.getElementById('pmModelsInput');
        var curList = (mInp ? mInp.value : '').split(/[,;\\n]+/).map(function (s) { return s.trim(); }).filter(Boolean);
        var curSet = {};
        curList.forEach(function (id) { curSet[id] = true; });
        slot.innerHTML = (list || []).slice(0, 60).map(function (mid) {
          return '<button type="button" class="mq-model-pick-chip' + (curSet[mid] ? ' active' : '') + '" data-pm-toggle-model="' + esc(mid) + '">' + (curSet[mid] ? '&#10003; ' : '+ ') + esc(mid) + '</button>';
        }).join('');
        var chips = slot.querySelectorAll('[data-pm-toggle-model]');
        for (var ci = 0; ci < chips.length; ci++) {
          chips[ci].onclick = function () {
            var mid = this.getAttribute('data-pm-toggle-model') || '';
            var inp = document.getElementById('pmModelsInput');
            if (!inp || !mid) return;
            var arr = inp.value.split(/[,;\\n]+/).map(function (s) { return s.trim(); }).filter(Boolean);
            var pos = arr.indexOf(mid);
            if (pos >= 0) arr.splice(pos, 1);
            else arr.push(mid);
            inp.value = arr.join(', ');
            renderModelPickChips(list);
          };
        }
      };

      var detectBtn = document.getElementById('pmDetectProtocolBtn');
      if (detectBtn) {
        detectBtn.onclick = async function () {
          var bu = document.getElementById('pmBaseUrl').value.trim();
          if (!bu) return toast(t('请先填写 Base URL', 'Enter Base URL first'), 'warning');
          var slot = document.getElementById('pmDetectResultSlot');
          if (slot) slot.innerHTML = '<span class="mq-probe-chip">' + esc(t('检测中...', 'Detecting...')) + '</span>';
          detectBtn.disabled = true;
          try {
            var res = await api('/model/providers/detect-protocol', {
              method: 'POST',
              body: JSON.stringify({
                baseUrl: bu,
                apiKey: document.getElementById('pmApiKey').value.trim() || undefined,
                providerId: existing ? existing.id : undefined,
                model: document.getElementById('pmProbeModel').value.trim() || undefined,
                headers: parseProviderHeadersText(document.getElementById('pmAdvHeaders').value)
              })
            });
            if (res && res.detectedFormat) {
              setFmt(res.detectedFormat);
            }
            if (slot) {
              slot.innerHTML = (res.results || []).map(function (r) {
                return '<span class="mq-probe-chip ' + (r.ok ? 'ok' : 'err') + '" title="' + esc(r.error || '') + '">' + esc(r.format + ' ' + (r.ok ? (r.latencyMs + 'ms') : ('HTTP ' + r.status))) + '</span>';
              }).join('');
            }
            if (res && Array.isArray(res.discoveredModels) && res.discoveredModels.length > 0) {
              renderModelPickChips(res.discoveredModels);
            }
            if (res && res.detectedFormat) toast(t('检测到协议：' + res.detectedFormat, 'Detected: ' + res.detectedFormat), 'success');
          } catch (err) {
            if (slot) slot.innerHTML = '<span class="mq-probe-chip err">' + esc((err && err.message) || 'Error') + '</span>';
          } finally {
            detectBtn.disabled = false;
          }
        };
      }

      var fetchModelsBtn = document.getElementById('pmFetchModelsBtn');
      if (fetchModelsBtn) {
        fetchModelsBtn.onclick = async function () {
          var bu = document.getElementById('pmBaseUrl').value.trim();
          if (!bu) return toast(t('请先填写 Base URL', 'Enter Base URL first'), 'warning');
          fetchModelsBtn.disabled = true;
          try {
            var res = await api('/model/sync', {
              method: 'POST',
              body: JSON.stringify({
                providerId: existing ? existing.id : undefined,
                apiFormat: document.getElementById('pmFormat').value || 'openai',
                baseUrl: bu,
                apiKey: document.getElementById('pmApiKey').value.trim() || undefined,
                autoImportChatProfiles: false
              })
            });
            var list = (res && res.models) ? res.models.map(function (m) { return typeof m === 'string' ? m : m.id; }).filter(Boolean) : [];
            if (list.length > 0) {
              renderModelPickChips(list);
              toast(t('获取到 ' + list.length + ' 个模型，点击即可加入', 'Fetched ' + list.length + ' models'), 'success');
            } else {
              toast(t('未获取到模型列表', 'No models returned'), 'warning');
            }
          } catch (err) {
            toast((err && err.message) || t('获取模型失败', 'Fetch models failed'), 'danger');
          } finally {
            fetchModelsBtn.disabled = false;
          }
        };
      }

      var testModelsBtn = document.getElementById('pmTestSelectedModelsBtn');
      if (testModelsBtn) {
        testModelsBtn.onclick = async function () {
          var bu = document.getElementById('pmBaseUrl').value.trim();
          if (!bu) return toast(t('请先填写 Base URL', 'Enter Base URL first'), 'warning');
          var rawMs = document.getElementById('pmModelsInput').value.split(/[,;\\n]+/).map(function (s) { return s.trim(); }).filter(Boolean);
          var probeM = document.getElementById('pmProbeModel').value.trim();
          var list = probeM ? [probeM] : rawMs;
          if (list.length === 0) return toast(t('请先输入要检测的模型 ID', 'Enter at least one model ID to test'), 'warning');
          var slot = document.getElementById('pmDetectResultSlot');
          if (slot) slot.innerHTML = '<span class="mq-probe-chip">' + esc(t('正在检测 ' + list.length + ' 个模型...', 'Testing ' + list.length + ' models...')) + '</span>';
          testModelsBtn.disabled = true;
          var inlineEps = {};
          [['openai', 'pmEpOpenai'], ['openai-responses', 'pmEpResponses'], ['anthropic', 'pmEpAnthropic'], ['decision', 'pmEpDecision'], ['image', 'pmEpImage'], ['video', 'pmEpVideo'], ['stt', 'pmEpStt'], ['tts', 'pmEpTts'], ['realtime', 'pmEpRealtime'], ['webSearch', 'pmEpWebSearch']].forEach(function (pair) {
            var ev = document.getElementById(pair[1]) ? document.getElementById(pair[1]).value.trim() : '';
            if (ev) inlineEps[pair[0]] = ev;
          });
          try {
            var res = await api('/model/providers/test-models', {
              method: 'POST',
              body: JSON.stringify({
                baseUrl: bu,
                apiFormat: document.getElementById('pmFormat').value || 'openai',
                apiKey: document.getElementById('pmApiKey').value.trim() || undefined,
                providerId: existing ? existing.id : undefined,
                models: list,
                headers: parseProviderHeadersText(document.getElementById('pmAdvHeaders').value),
                extraEndpoints: Object.keys(inlineEps).length > 0 ? inlineEps : undefined
              })
            });
            if (slot) {
              slot.innerHTML = (res.results || []).map(function (r) {
                return '<span class="mq-probe-chip ' + (r.ok ? 'ok' : 'err') + '" title="' + esc(r.error || '') + '">' + esc(r.model + ' ' + (r.ok ? (r.latencyMs + 'ms') : ('HTTP ' + r.status))) + '</span>';
              }).join('');
            }
          } catch (err) {
            if (slot) slot.innerHTML = '<span class="mq-probe-chip err">' + esc((err && err.message) || 'Error') + '</span>';
          } finally {
            testModelsBtn.disabled = false;
          }
        };
      }

      document.getElementById('providerModalForm').onsubmit = async function (e) {
        e.preventDefault();
        var cfg = JSON.parse(JSON.stringify(state.modelResp.config));
        var name = document.getElementById('pmName').value.trim();
        var apiFormat = document.getElementById('pmFormat').value || 'openai';
        var baseUrl = document.getElementById('pmBaseUrl').value.trim();
        var apiKey = cleanApiKeyInput(document.getElementById('pmApiKey').value);
        if (apiKey && isLikelyUrlAsApiKey(apiKey)) {
          return toast(t('API Key 不能是网址，请粘贴有效的 API 密钥 (例如 sk-or-v1-...)', 'API Key cannot be a URL'), 'warning');
        }
        var provId = existing ? existing.id : ('prov-' + Date.now().toString(36));
        var parsedCtx = parseTokenShorthand(document.getElementById('pmAdvCtx').value);
        var moSpec = parseMaxOutputSpec(document.getElementById('pmAdvMaxOut').value);
        var hdrs = parseProviderHeadersText(document.getElementById('pmAdvHeaders').value);
        var tSec = Number(document.getElementById('pmAdvTimeoutSec').value || 0);
        var nextEps = {};
        [['openai', 'pmEpOpenai'], ['openai-responses', 'pmEpResponses'], ['anthropic', 'pmEpAnthropic'], ['decision', 'pmEpDecision'], ['image', 'pmEpImage'], ['video', 'pmEpVideo'], ['stt', 'pmEpStt'], ['tts', 'pmEpTts'], ['realtime', 'pmEpRealtime'], ['webSearch', 'pmEpWebSearch']].forEach(function (pair) {
          var v = document.getElementById(pair[1]) ? document.getElementById(pair[1]).value.trim() : '';
          if (v) nextEps[pair[0]] = v;
        });

        var nextProv = Object.assign({}, existing || {}, {
          id: provId,
          name: name,
          apiFormat: apiFormat,
          baseUrl: baseUrl,
          enabled: document.getElementById('pmAdvEnabled').checked,
          onlyViaRouting: document.getElementById('pmAdvOnlyRouting').checked,
          fallbackProfileId: document.getElementById('pmAdvFallback').value.trim() || '',
          websiteUrl: document.getElementById('pmAdvWebsite').value.trim() || undefined,
          iconKey: selectedIconKey || '',
          iconDataUrl: selectedIconDataUrl || '',
          defaultContextWindowTokens: parsedCtx || 0,
          defaultMaxOutputTokens: moSpec.defaultMax || 0,
          modelMaxOutputTokens: Object.keys(moSpec.perModel).length > 0 ? moSpec.perModel : null,
          headers: Object.keys(hdrs).length > 0 ? hdrs : null,
          extraEndpoints: Object.keys(nextEps).length > 0 ? nextEps : null,
          timeoutMs: tSec > 0 ? Math.round(tSec * 1000) : 0
        });
        if (apiKey) {
          nextProv.apiKey = apiKey;
          delete nextProv.keyPreview;
          if (Array.isArray(nextProv.apiKeys) && nextProv.apiKeys.length > 0) {
            var actIdx = nextProv.apiKeys.findIndex(function (k) { return k && k.active !== false; });
            if (actIdx < 0) actIdx = 0;
            nextProv.apiKeys = nextProv.apiKeys.map(function (k, idx) {
              if (idx !== actIdx) return k;
              var updated = Object.assign({}, k, { apiKey: apiKey });
              delete updated.keyPreview;
              return updated;
            });
          }
        }

        if (existing) {
          cfg.providers = cfg.providers.map(function (p) { return p.id === provId ? nextProv : p; });
        } else {
          cfg.providers.push(nextProv);
        }

        var modelIds = document.getElementById('pmModelsInput').value.split(/[,;\\n]+/).map(function (s) { return s.trim(); }).filter(Boolean);
        var existingModelSet = {};
        cfg.profiles.forEach(function (pr) { if (pr.providerId === provId) existingModelSet[pr.model] = true; });
        modelIds.forEach(function (mid) {
          if (!existingModelSet[mid]) {
            existingModelSet[mid] = true;
            var ctxTok = parsedCtx || 128000;
            var liveEffPM = getCatalogModelEfforts(provId, mid);
            var profEffPM = liveEffPM ? ['default'].concat(liveEffPM.filter(function (e) { return e !== 'default'; })) : ['default', 'low', 'medium', 'high'];
            cfg.profiles.push({
              id: 'prof-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6),
              name: name + ' · ' + mid,
              providerId: provId,
              model: mid,
              efforts: profEffPM,
              contextWindowTokens: ctxTok,
              summaryThresholdTokens: Math.round(ctxTok * 0.75)
            });
          }
        });

        var bindDecEl = document.getElementById('pmBindDecisionGate');
        if (bindDecEl && bindDecEl.checked) {
          var decMid = modelIds.find(function (mid) { return isUiDecisionModelId(mid); });
          var matchedProf = decMid ? cfg.profiles.find(function (pr) { return pr.providerId === provId && pr.model === decMid; }) : null;
          if (matchedProf) {
            cfg.scenarioRoutes = Object.assign({}, cfg.scenarioRoutes || {}, {
              decisionGate: { profileId: matchedProf.id, effort: 'default' }
            });
          }
        }

        try {
          var saveRes = await api('/model', { method: 'PUT', body: JSON.stringify(cfg) });
          var prevCatalogs = state.syncedCatalogs || (state.modelResp && state.modelResp.syncedCatalogs) || {};
          if (saveRes && saveRes.syncedCatalogs) state.syncedCatalogs = saveRes.syncedCatalogs;
          state.modelResp = (saveRes && !saveRes.syncedCatalogs) ? Object.assign({}, saveRes, { syncedCatalogs: prevCatalogs }) : saveRes;
          if (apiKey) {
            if (state.providerCredits) delete state.providerCredits[provId];
            if (state.providerLastTestResult) delete state.providerLastTestResult[provId];
          }
          closedBySave = true;
          close();
          toast(existing ? t('供应商已保存', 'Provider saved') : t('已添加自定义供应商', 'Custom provider added'), 'success');
          if (typeof modalOpts.onSaved === 'function') {
            modalOpts.onSaved(nextProv, saveRes);
          } else {
            render();
            if (reopenDetailId) openProviderDetailModal(reopenDetailId);
          }
        } catch (err) { toast(err.message, 'danger'); }
      };
    }, { wide: true, titleHtml: titleHtml, onClose: function () { if (!closedBySave) scheduleReopen(); } });
  }

  function openQuickModelTuningModal(profileId) {
    var cfg = state.modelResp && state.modelResp.config;
    var prof = cfg && (cfg.profiles || []).find(function (p) { return p.id === profileId; });
    if (!prof) return;
    var curCtx = Number(prof.contextWindowTokens || 0);
    var curSum = Number(prof.summaryThresholdTokens || (curCtx ? Math.round(curCtx * 0.75) : 0));
    var curPrice = prof.pricing || { input: '', output: '', cacheRead: '', cacheWrite: '', currency: 'USD', source: '' };
    var presetHtml = [64000, 128000, 200000, 256000, 400000, 512000, 1000000, 2000000].map(function (cv) {
      var lbl = cv >= 1000000 ? ((cv / 1000000) + 'M') : (Math.round(cv / 1000) + 'K');
      return '<button type="button" class="mq-ctx-pill' + (curCtx === cv ? ' active' : '') + '" data-qt-ctx="' + cv + '">' + lbl + '</button>';
    }).join('');
    var body =
      '<form id="qtModalForm">' +
      '<div style="font-size:12px;color:var(--text-muted);margin-bottom:10px">' + esc(prof.name) + ' · <span class="mono">' + esc(prof.model) + '</span>' +
      (curPrice.source ? (' <span class="badge">' + esc(priceSourceLabel(curPrice.source)) + '</span>') : '') + '</div>' +
      '<div class="field-group"><label class="field-label">' + esc(t('上下文窗口快捷预设', 'Context Window Presets')) + '</label><div class="mq-ctx-pills">' + presetHtml + '</div></div>' +
      '<div class="row" style="gap:10px;margin-bottom:12px">' +
      '<div class="field-group" style="margin:0;flex:1"><label class="field-label">' + esc(t('上下文窗口 (支持 128k / 1m)', 'Context Window')) + '</label><input class="input mono" id="qtCtx" value="' + esc(curCtx ? String(curCtx) : '') + '" placeholder="1048576" /></div>' +
      '<div class="field-group" style="margin:0;flex:1"><label class="field-label">' + esc(t('自动压缩阈值', 'Compaction Threshold')) + '</label><input class="input mono" id="qtSum" value="' + esc(curSum ? String(curSum) : '') + '" placeholder="400000" /></div>' +
      '</div>' +
      '<div style="font-size:12px;font-weight:600;color:var(--text-secondary);margin-bottom:6px">' + esc(t('价格配置 ($ / 1M Tokens)', 'Pricing ($ / 1M Tokens)')) + '</div>' +
      '<div class="row" style="gap:8px;margin-bottom:12px">' +
      '<div class="field-group" style="margin:0;flex:1"><label class="field-label">' + esc(t('输入', 'Input')) + '</label><input class="input mono" id="qtPriceIn" type="number" step="any" min="0" value="' + esc(curPrice.input != null ? String(curPrice.input) : '') + '" /></div>' +
      '<div class="field-group" style="margin:0;flex:1"><label class="field-label">' + esc(t('输出', 'Output')) + '</label><input class="input mono" id="qtPriceOut" type="number" step="any" min="0" value="' + esc(curPrice.output != null ? String(curPrice.output) : '') + '" /></div>' +
      '<div class="field-group" style="margin:0;flex:1"><label class="field-label">' + esc(t('缓存读', 'Cache R')) + '</label><input class="input mono" id="qtPriceCR" type="number" step="any" min="0" value="' + esc(curPrice.cacheRead != null ? String(curPrice.cacheRead) : '') + '" /></div>' +
      '<div class="field-group" style="margin:0;flex:1"><label class="field-label">' + esc(t('缓存写', 'Cache W')) + '</label><input class="input mono" id="qtPriceCW" type="number" step="any" min="0" value="' + esc(curPrice.cacheWrite != null ? String(curPrice.cacheWrite) : '') + '" /></div>' +
      '</div>' +
      '<div class="row" style="justify-content:space-between;gap:8px">' +
      '<button type="button" class="btn btn-secondary btn-sm" id="qtResetPriceBtn">' + esc(t('恢复参考价', 'Reset Ref Price')) + '</button>' +
      '<div class="row" style="gap:8px"><button type="submit" class="btn btn-sm">' + esc(t('保存生效', 'Save & Apply')) + '</button></div>' +
      '</div>' +
      '</form>';
    openModal(t('快速调整模型规格与价格', 'Quick Model Context & Pricing'), body, function (close) {
      var btns = document.querySelectorAll('[data-qt-ctx]');
      for (var i = 0; i < btns.length; i++) {
        btns[i].onclick = function () {
          var v = Number(this.getAttribute('data-qt-ctx') || 0);
          if (!v) return;
          document.getElementById('qtCtx').value = String(v);
          document.getElementById('qtSum').value = String(Math.round(v * 0.75));
          for (var j = 0; j < btns.length; j++) btns[j].classList.toggle('active', btns[j] === this);
        };
      }
      var rBtn = document.getElementById('qtResetPriceBtn');
      if (rBtn) rBtn.onclick = async function () {
        try {
          var res = await api('/model/profiles/' + encodeURIComponent(profileId), { method: 'PATCH', body: JSON.stringify({ resetPricing: true }) });
          if (res.config) state.modelResp = Object.assign({}, state.modelResp, res);
          toast(t('已恢复参考价', 'Reference pricing restored'), 'info');
          close();
          if (state.activeProviderDetailId) refreshProviderDetailModal(state.activeProviderDetailId, async function (c) { state.modelResp = await api('/model', { method: 'PUT', body: JSON.stringify(c) }); });
          render();
        } catch (err) { toast((err && err.message) || t('恢复失败', 'Reset failed'), 'danger'); }
      };
      document.getElementById('qtModalForm').onsubmit = async function (e) {
        e.preventDefault();
        var ctxVal = parseTokenShorthand(document.getElementById('qtCtx').value);
        var sumVal = parseTokenShorthand(document.getElementById('qtSum').value);
        var patch = { contextMode: 'manual' };
        if (ctxVal > 0) patch.contextWindowTokens = ctxVal;
        if (sumVal > 0) patch.summaryThresholdTokens = sumVal;
        var pin = document.getElementById('qtPriceIn').value.trim();
        var pout = document.getElementById('qtPriceOut').value.trim();
        if (pin !== '' && pout !== '') {
          var pObj = { input: Number(pin), output: Number(pout), currency: 'USD', source: 'custom' };
          var pcr = document.getElementById('qtPriceCR').value.trim();
          var pcw = document.getElementById('qtPriceCW').value.trim();
          if (pcr !== '' && Number.isFinite(Number(pcr))) pObj.cacheRead = Number(pcr);
          if (pcw !== '' && Number.isFinite(Number(pcw))) pObj.cacheWrite = Number(pcw);
          patch.pricing = pObj;
        }
        try {
          var res = await api('/model/profiles/' + encodeURIComponent(profileId), { method: 'PATCH', body: JSON.stringify(patch) });
          if (res.config) state.modelResp = Object.assign({}, state.modelResp, res);
          if (res.syncedCatalogs) state.syncedCatalogs = res.syncedCatalogs;
          toast(t('已保存模型规格与价格', 'Model context & pricing saved'), 'success');
          close();
          if (state.activeProviderDetailId) {
            var pdmEl = document.getElementById('providerDetailModalContent');
            if (pdmEl) refreshProviderDetailModal(state.activeProviderDetailId, async function (c) { state.modelResp = await api('/model', { method: 'PUT', body: JSON.stringify(c) }); });
          }
          render();
        } catch (err) { toast((err && err.message) || t('保存失败', 'Save failed'), 'danger'); }
      };
    });
  }

  function openProfileModal(existing, defaultProviderId) {
    var providers = state.modelResp.config.providers || [];
    var chosenProvId = (existing && existing.providerId) || defaultProviderId || (providers[0] && providers[0].id) || '';
    var curCtx = (existing && existing.contextWindowTokens) || 128000;
    var curSum = (existing && existing.summaryThresholdTokens) || Math.round(curCtx * 0.75);
    var curPrice = (existing && existing.pricing) || null;
    var ctxChips = [64, 128, 200, 256, 400, 512, 1000, 2000].map(function (k) {
      return '<button type="button" class="pill-btn" data-ctx-k="' + k + '">' + (k >= 1000 ? ((k / 1000) + 'M') : (k + 'K')) + '</button>';
    }).join('');
    var body =
      '<form id="profileModalForm">' +
      '<div class="field-group"><label class="field-label">' + esc(t('所属模型服务', 'Provider')) + '</label><select class="select" id="prfProvider">' +
      providers.map(function (p) { return '<option value="' + esc(p.id) + '"' + (p.id === chosenProvId ? ' selected' : '') + '>' + esc(p.name) + '</option>'; }).join('') +
      '</select></div>' +
      '<div class="field-group"><label class="field-label">' + esc(t('档案显示名称', 'Profile Name')) + '</label><input class="input" id="prfName" value="' + esc(existing ? existing.name : '') + '" placeholder="GPT-4o / Claude Sonnet" required /></div>' +
      '<div class="field-group"><label class="field-label">Model ID</label><input class="input mono" id="prfModel" value="' + esc(existing ? existing.model : '') + '" placeholder="gpt-4o" required /></div>' +
      '<div class="field-group"><div class="row" style="justify-content:space-between;margin-bottom:6px;flex-wrap:wrap;gap:4px"><label class="field-label" style="margin:0">' + esc(t('上下文窗口 (Tokens)', 'Context Window')) + '</label><div class="row" style="gap:4px;flex-wrap:wrap">' + ctxChips + '</div></div>' +
      '<div class="row" style="gap:8px"><input class="input mono" id="prfCtx" style="flex:1" value="' + esc(String(curCtx)) + '" placeholder="128000 / 1m" /><input class="input mono" id="prfSum" style="flex:1" value="' + esc(String(curSum)) + '" placeholder="96000 / 400k" title="' + esc(t('自动摘要阈值', 'Summary threshold')) + '" /></div></div>' +
      '<div class="field-group"><div class="row" style="justify-content:space-between;margin-bottom:6px"><label class="field-label" style="margin:0">' + esc(t('价格 ($ / 1M Tokens，留空自动使用参考价)', 'Pricing ($ / 1M Tokens)')) + '</label>' +
      '<span class="badge" id="prfPriceSrcBadge">' + esc(curPrice ? priceSourceLabel(curPrice.source) : t('自动参考价', 'Auto ref')) + '</span></div>' +
      '<div class="row" style="gap:6px">' +
      '<input class="input mono" id="prfPriceIn" type="number" step="any" min="0" style="flex:1" placeholder="' + esc(t('输入', 'In')) + '" value="' + esc(curPrice && curPrice.input != null ? String(curPrice.input) : '') + '" />' +
      '<input class="input mono" id="prfPriceOut" type="number" step="any" min="0" style="flex:1" placeholder="' + esc(t('输出', 'Out')) + '" value="' + esc(curPrice && curPrice.output != null ? String(curPrice.output) : '') + '" />' +
      '<input class="input mono" id="prfPriceCR" type="number" step="any" min="0" style="flex:1" placeholder="' + esc(t('缓存读', 'CacheR')) + '" value="' + esc(curPrice && curPrice.cacheRead != null ? String(curPrice.cacheRead) : '') + '" />' +
      '<input class="input mono" id="prfPriceCW" type="number" step="any" min="0" style="flex:1" placeholder="' + esc(t('缓存写', 'CacheW')) + '" value="' + esc(curPrice && curPrice.cacheWrite != null ? String(curPrice.cacheWrite) : '') + '" />' +
      '</div></div>' +
      '<div class="row" style="justify-content:flex-end;margin-top:16px"><button type="submit" class="btn">' + esc(existing ? t('保存修改', 'Save Changes') : t('添加档案', 'Add Profile')) + '</button></div>' +
      '</form>';
    openModal(existing ? t('编辑模型档案', 'Edit Model Profile') : t('添加模型档案', 'Add Model Profile'), body, function (close) {
      var chipBtns = document.querySelectorAll('[data-ctx-k]');
      for (var ci = 0; ci < chipBtns.length; ci++) {
        chipBtns[ci].onclick = function () {
          var k = Number(this.getAttribute('data-ctx-k') || 128);
          var tokens = k * 1000;
          document.getElementById('prfCtx').value = String(tokens);
          document.getElementById('prfSum').value = String(Math.round(tokens * 0.75));
        };
      }
      var prfModelInp = document.getElementById('prfModel');
      var prfPriceDirty = Boolean(curPrice && curPrice.source === 'custom');
      ['prfPriceIn', 'prfPriceOut', 'prfPriceCR', 'prfPriceCW'].forEach(function (fid) {
        var el = document.getElementById(fid);
        if (el) el.oninput = function () { prfPriceDirty = true; };
      });
      if (prfModelInp) prfModelInp.onblur = async function () {
        var mid = prfModelInp.value.trim();
        if (!mid) return;
        try {
          var pid = document.getElementById('prfProvider').value || '';
          var lk = await api('/model/pricing/lookup?model=' + encodeURIComponent(mid) + '&providerId=' + encodeURIComponent(pid));
          if (!lk || !lk.ok) return;
          if (!existing && lk.contextWindowTokens) {
            document.getElementById('prfCtx').value = String(lk.contextWindowTokens);
            document.getElementById('prfSum').value = String(Math.round(lk.contextWindowTokens * 0.75));
          }
          if (!prfPriceDirty && lk.pricing) {
            document.getElementById('prfPriceIn').value = String(lk.pricing.input);
            document.getElementById('prfPriceOut').value = String(lk.pricing.output);
            document.getElementById('prfPriceCR').value = lk.pricing.cacheRead != null ? String(lk.pricing.cacheRead) : '';
            document.getElementById('prfPriceCW').value = lk.pricing.cacheWrite != null ? String(lk.pricing.cacheWrite) : '';
            var bEl = document.getElementById('prfPriceSrcBadge');
            if (bEl) bEl.textContent = priceSourceLabel(lk.pricing.source);
          }
        } catch (e) { /* ignore */ }
      };
      document.getElementById('profileModalForm').onsubmit = async function (e) {
        e.preventDefault();
        var cfg = JSON.parse(JSON.stringify(state.modelResp.config));
        var ctxVal = parseTokenShorthand(document.getElementById('prfCtx').value) || 128000;
        var sumVal = parseTokenShorthand(document.getElementById('prfSum').value) || Math.round(ctxVal * 0.75);
        var liveEffPr = getCatalogModelEfforts(document.getElementById('prfProvider').value, document.getElementById('prfModel').value.trim());
        var profEffPr = (existing && existing.efforts) || (liveEffPr ? ['default'].concat(liveEffPr.filter(function (e) { return e !== 'default'; })) : ['default', 'low', 'medium', 'high']);
        var nextItem = {
          id: existing ? existing.id : ('prof-' + Date.now().toString(36)),
          name: document.getElementById('prfName').value.trim(),
          providerId: document.getElementById('prfProvider').value,
          model: document.getElementById('prfModel').value.trim(),
          efforts: profEffPr,
          contextWindowTokens: ctxVal,
          summaryThresholdTokens: sumVal,
          contextMode: 'manual'
        };
        var pInRaw = document.getElementById('prfPriceIn').value.trim();
        var pOutRaw = document.getElementById('prfPriceOut').value.trim();
        if (prfPriceDirty && pInRaw !== '' && pOutRaw !== '') {
          nextItem.pricing = { input: Number(pInRaw), output: Number(pOutRaw), currency: 'USD', source: 'custom' };
          var pCrRaw = document.getElementById('prfPriceCR').value.trim();
          var pCwRaw = document.getElementById('prfPriceCW').value.trim();
          if (pCrRaw !== '' && Number.isFinite(Number(pCrRaw))) nextItem.pricing.cacheRead = Number(pCrRaw);
          if (pCwRaw !== '' && Number.isFinite(Number(pCwRaw))) nextItem.pricing.cacheWrite = Number(pCwRaw);
        } else if (existing && existing.pricing && existing.pricing.source === 'custom' && pInRaw === '' && pOutRaw === '') {
          nextItem.pricing = null;
        }
        if (existing) {
          cfg.profiles = cfg.profiles.map(function (p) { return p.id === existing.id ? nextItem : p; });
        } else {
          cfg.profiles.push(nextItem);
        }
        try {
          state.modelResp = await api('/model', { method: 'PUT', body: JSON.stringify(cfg) });
          close();
          toast(existing ? t('模型档案已保存', 'Profile updated') : t('模型档案已添加', 'Profile added'), 'success');
          render();
        } catch (err) { toast(err.message, 'danger'); }
      };
    });
  }

  function openSyncedModelsModal(providerId, modelIds) {
    var allIds = (modelIds || []).slice(0, 300);
    var renderChips = function (query) {
      var q = String(query || '').trim().toLowerCase();
      var filtered = q ? allIds.filter(function (m) { return String(m).toLowerCase().indexOf(q) !== -1; }) : allIds;
      if (filtered.length === 0) {
        return '<div style="font-size:12.5px;color:var(--text-muted);padding:12px 0">' + esc(t('没有匹配的模型', 'No matching models')) + '</div>';
      }
      return filtered.map(function (m) {
        return '<button type="button" class="tool-chip" data-quick-add-model="' + esc(m) + '">+ ' + esc(m) + '</button>';
      }).join('');
    };
    var totalNote = (modelIds && modelIds.length > 300)
      ? t('显示前 300 / ' + modelIds.length + ' 个模型，支持关键词检索', 'Showing first 300 / ' + modelIds.length + ' models')
      : t('共 ' + allIds.length + ' 个模型，点击即可添加到档案', allIds.length + ' models synced. Click to add as profile.');
    var body =
      '<div class="field-group" style="margin-bottom:10px">' +
      '<input class="input" id="syncedModelsSearch" placeholder="' + esc(t('筛选模型 ID (例如 gpt-4o / claude / deepseek)...', 'Filter model ID...')) + '" />' +
      '<div style="font-size:11.5px;color:var(--text-muted);margin-top:4px">' + esc(totalNote) + '</div>' +
      '</div>' +
      '<div class="tool-chips" id="syncedModelsChips" style="max-height:360px;overflow-y:auto">' + renderChips('') + '</div>';

    openModal(t('已同步模型列表 (点击添加到档案)', 'Synced Models (click to add profile)'), body, function (close) {
      var bindAddButtons = function () {
        var btns = document.querySelectorAll('[data-quick-add-model]');
        for (var i = 0; i < btns.length; i++) {
          btns[i].onclick = async function () {
            var mid = this.getAttribute('data-quick-add-model');
            var cfg = JSON.parse(JSON.stringify(state.modelResp.config));
            var liveEffQ = getCatalogModelEfforts(providerId, mid);
            var profEffQ = liveEffQ ? ['default'].concat(liveEffQ.filter(function (e) { return e !== 'default'; })) : ['default', 'low', 'medium', 'high'];
            cfg.profiles.push({ id: 'prof-' + Date.now().toString(36), name: mid, providerId: providerId, model: mid, efforts: profEffQ });
            try {
              state.modelResp = await api('/model', { method: 'PUT', body: JSON.stringify(cfg) });
              close();
              toast(t('已添加模型档案: ', 'Added profile: ') + mid, 'success');
              render();
            } catch (err) { toast(err.message, 'danger'); }
          };
        }
      };
      bindAddButtons();
      var searchIn = document.getElementById('syncedModelsSearch');
      if (searchIn) {
        var syncingComp = false;
        var applyFilter = function () {
          renderPartial('syncedModelsChips', renderChips(searchIn.value), bindAddButtons);
        };
        searchIn.addEventListener('compositionstart', function () { syncingComp = true; });
        searchIn.addEventListener('compositionend', function () { syncingComp = false; applyFilter(); });
        searchIn.oninput = function () { if (!syncingComp) applyFilter(); };
      }
    });
  }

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
      '<audio id="ttsPreviewAudioEl" controls src="' + esc(ttsAud.src) + '"></audio></div>';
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

  function renderMediaProviderSelectHtml(selectId, modality, selectedProvId, providers, includeBuiltinLabel) {
    var withModality = [];
    var others = [];
    providers.forEach(function (p) {
      var list = mediaModelsForProviderAndModality(p.id, modality);
      if (list.length > 0) withModality.push({ p: p, count: list.length });
      else others.push({ p: p, count: 0 });
    });
    var renderOpt = function (entry) {
      var p = entry.p;
      var suffix = entry.count > 0 ? (' · ' + entry.count + t(' 个模型', ' models')) : (p.authType === 'oauth' ? ' · OAuth' : '');
      return '<option value="' + esc(p.id) + '"' + (selectedProvId === p.id ? ' selected' : '') + '>' + esc((p.name || p.id) + suffix) + '</option>';
    };
    var html = '<select class="select" id="' + esc(selectId) + '" data-media-prov-select="' + esc(modality) + '">';
    html += '<option value=""' + (!selectedProvId ? ' selected' : '') + '>' + esc(includeBuiltinLabel || t('内置默认 / 未绑定', 'Built-in Default')) + '</option>';
    withModality.forEach(function (entry) { html += renderOpt(entry); });
    others.forEach(function (entry) { html += renderOpt(entry); });
    html += '<option value="__custom__"' + (selectedProvId === '__custom__' ? ' selected' : '') + '>' + esc(t('自定义独立接口...', 'Custom Standalone Endpoint...')) + '</option>';
    html += '</select>';
    return html;
  }

  function renderMediaModelChipsHtml(inputId, modality, providerId, currentModel) {
    var list = mediaModelsForProviderAndModality(providerId, modality);
    if (!list || list.length === 0) return '';
    return '<div class="media-model-chips">' + list.slice(0, 8).map(function (m) {
      var isAct = String(currentModel || '') === m.id;
      return '<button type="button" class="media-model-chip' + (isAct ? ' active' : '') + '" data-pick-media-model="' + esc(inputId) + '" data-media-model-val="' + esc(m.id) + '" title="' + esc(m.displayName || m.id) + '">' + esc(m.id) + '</button>';
    }).join('') + '</div>';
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

    if (hasEl('mcActiveConnLabel')) conn.label = val('mcActiveConnLabel');
    if (hasEl('mcUnifiedProvSelect')) {
      var upVal = val('mcUnifiedProvSelect');
      conn.providerId = upVal === '__custom__' ? '' : upVal;
    }

    if (secKey === 'realtimeVoice') {
      if (hasEl('mcRvEnabled')) active.sec.enabled = chk('mcRvEnabled');
      if (hasEl('mcRvProviderId')) conn.providerId = val('mcRvProviderId') === '__custom__' ? '' : (val('mcRvProviderId') || conn.providerId || '');
      if (hasEl('mcRvUrl')) { conn.baseUrl = val('mcRvUrl'); conn.url = val('mcRvUrl'); conn.endpoint = val('mcRvUrl'); }
      if (hasEl('mcRvModel')) conn.model = val('mcRvModel');
      if (hasEl('mcRvVoice')) conn.voice = val('mcRvVoice');
    } else if (secKey === 'stt') {
      if (hasEl('mcSttEnabled')) active.sec.enabled = chk('mcSttEnabled');
      if (hasEl('mcSttProviderId')) conn.providerId = val('mcSttProviderId') === '__custom__' ? '' : (val('mcSttProviderId') || conn.providerId || '');
      if (hasEl('mcSttUrl')) { conn.baseUrl = val('mcSttUrl'); conn.endpoint = val('mcSttUrl'); }
      if (hasEl('mcSttModel')) conn.model = val('mcSttModel');
      if (hasEl('mcSttLang')) conn.language = val('mcSttLang');
    } else if (secKey === 'tts') {
      if (hasEl('mcTtsEnabled')) active.sec.enabled = chk('mcTtsEnabled');
      if (hasEl('mcTtsProviderId')) conn.providerId = val('mcTtsProviderId') === '__custom__' ? '' : (val('mcTtsProviderId') || conn.providerId || '');
      if (hasEl('mcTtsUrl')) { conn.baseUrl = val('mcTtsUrl'); conn.endpoint = val('mcTtsUrl'); }
      if (hasEl('mcTtsModel')) conn.model = val('mcTtsModel');
      if (hasEl('mcTtsVoice')) { conn.voice = val('mcTtsVoice'); conn.referenceId = val('mcTtsVoice'); }
      if (hasEl('mcTtsSpeed')) conn.speed = Number(val('mcTtsSpeed') || 1.0);
    } else if (secKey === 'imageGen') {
      if (hasEl('mcImgEnabled')) active.sec.enabled = chk('mcImgEnabled');
      if (hasEl('mcImgProviderId')) conn.providerId = val('mcImgProviderId') === '__custom__' ? '' : (val('mcImgProviderId') || conn.providerId || '');
      if (hasEl('mcImgUrl')) conn.baseUrl = val('mcImgUrl');
      if (hasEl('mcImgModel')) conn.model = val('mcImgModel');
      if (hasEl('mcImgSize')) conn.size = val('mcImgSize');
    } else if (secKey === 'videoGen') {
      if (hasEl('mcVidEnabled')) active.sec.enabled = chk('mcVidEnabled');
      if (hasEl('mcVidProviderId')) conn.providerId = val('mcVidProviderId') === '__custom__' ? '' : (val('mcVidProviderId') || conn.providerId || '');
      if (hasEl('mcVidUrl')) conn.baseUrl = val('mcVidUrl');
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
    if (nextModelId) conn.model = nextModelId;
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
      '<div class="row" style="gap:6px;flex-wrap:nowrap;align-items:center">' +
      '<select class="select" id="mcUnifiedProvSelect" style="flex:1;min-width:0">' +
      '<option value="">' + esc(isLegacyStandalone ? t('历史独立连接（兼容模式）', 'Legacy Standalone Connection') : t(capDef.builtinLabelZh, capDef.builtinLabelEn)) + '</option>' +
      providers.map(function (p) {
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
                  '<label><input type="checkbox" data-tts-preview-chk="' + esc(vid) + '"' + (already ? ' disabled' : (checked ? ' checked' : '')) + ' />' +
                  '<span class="media-fetch-item-text">' +
                  '<span class="media-fetch-item-name">' + esc(v.name || vid) + (already ? ' <span class="badge badge-success" style="font-size:9px;padding:0 4px">' + esc(t('已在列表', 'Saved')) + '</span>' : '') + '</span>' +
                  '<span class="media-fetch-item-meta">' + esc(vid.slice(0, 16) + (langStr ? (' · ' + langStr) : '')) + '</span>' +
                  '</span></label>' +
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
        '<div class="row" style="gap:6px;flex-wrap:nowrap;margin-top:6px">' +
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
          ? '<div class="row" style="gap:6px;flex-wrap:nowrap;margin-top:8px">' +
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
        ['1024x1024', '1536x1024', '1024x1536', 'auto'].map(function (sz) { return '<option value="' + sz + '"' + ((conn.size || '1024x1024') === sz ? ' selected' : '') + '>' + sz + '</option>'; }).join('') +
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
        '<div class="field-group"><label class="field-label">' + esc(t('模型（支持 OpenRouter Veo / Seedance / Sora / Kling 等）', 'Model (OpenRouter Veo / Seedance / Sora / Kling)')) + '</label>' +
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
      return '<label class="row" style="gap:6px;font-size:12.5px;padding:6px 10px;border:1px solid var(--border-subtle);border-radius:8px;cursor:pointer">' +
        '<input type="checkbox" data-sc-section="' + esc(b.section) + '" checked />' +
        '<span><strong>' + esc(t(cap.titleZh, cap.titleEn)) + '</strong> · <span class="mono" style="font-size:11.5px;color:var(--text-muted)">' + esc(b.model) + '</span></span>' +
        '</label>';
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
        ? '<label class="row" style="gap:6px;font-size:12.5px;cursor:pointer"><input type="checkbox" id="scAutoFetchVoices" checked /><span>' + esc(t('保存后自动' + voiceActionObj.labelZh, 'Auto ' + voiceActionObj.label + ' after setup')) + '</span></label>'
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

  function persistMediaSectionQuiet(secKey, toastLabel) {
    var payload = {};
    payload[secKey] = buildMediaSectionPayload(secKey);
    return api('/media-config', { method: 'PUT', body: JSON.stringify(payload) }).then(function (resp) {
      if (resp && resp.config && typeof resp.config === 'object') {
        state.mediaConfig = resp.config;
      }
      if (state.mediaPendingApiKeys) {
        Object.keys(state.mediaPendingApiKeys).forEach(function (k) {
          if (k.indexOf(secKey + ':') === 0) delete state.mediaPendingApiKeys[k];
        });
      }
      state.mediaDirty = false;
      if (toastLabel) toast(toastLabel, 'success');
      render();
    }).catch(function (err) {
      state.mediaDirty = true;
      toast((err && err.message) || t('保存失败，请点击右上角保存配置', 'Failed to save; please click Save'), 'danger');
      render();
    });
  }

  function bindMediaEvents() {
    var goModelsBtn = document.getElementById('goModelsFromMediaBtn');
    if (goModelsBtn) {
      goModelsBtn.onclick = function () {
        state.modelsSubTab = 'providers';
        state.commonProvCat = 'media';
        navigate('models');
      };
    }

    var addCustomMediaProvBtn = document.getElementById('addCustomProvFromMediaBtn');
    if (addCustomMediaProvBtn) {
      addCustomMediaProvBtn.onclick = function () {
        openProviderModal(null, {
          onSaved: function (savedProv) {
            if (state.mediaExpandedKey) {
              var act = getActiveMediaConn(state.mediaExpandedKey);
              applyUnifiedProviderToConn(state.mediaExpandedKey, act.conn, savedProv);
              mirrorUiPrimaryToSection(act.sec);
              persistMediaSectionQuiet(state.mediaExpandedKey, t('已绑定自定义供应商 ', 'Bound custom provider ') + (savedProv.name || savedProv.id));
            } else {
              render();
            }
          }
        });
      };
    }

    var scBtns = document.querySelectorAll('[data-media-shortcut]');
    for (var sci = 0; sci < scBtns.length; sci++) {
      scBtns[sci].onclick = function () {
        var scObj = getMediaShortcutPresetById(this.getAttribute('data-media-shortcut') || '');
        if (scObj) openMediaShortcutModal(scObj);
      };
    }

    var markMediaDirty = function () {
      state.mediaDirty = true;
      var sb = document.getElementById('saveMediaBtn');
      if (sb) sb.textContent = t('保存配置', 'Save Settings') + ' *';
    };

    var stopEls = document.querySelectorAll('[data-stop-expand]');
    for (var se = 0; se < stopEls.length; se++) {
      stopEls[se].onclick = function (ev) {
        if (ev && ev.stopPropagation) ev.stopPropagation();
      };
    }

    // Accordion expand / collapse
    var expHeaders = document.querySelectorAll('[data-media-expand]');
    for (var eh = 0; eh < expHeaders.length; eh++) {
      expHeaders[eh].onclick = function () {
        var nextKey = this.getAttribute('data-media-expand') || '';
        syncActiveMediaEditorToState();
        state.mediaExpandedKey = state.mediaExpandedKey === nextKey ? '' : nextKey;
        if (state.mediaExpandedKey) {
          getActiveMediaConn(state.mediaExpandedKey);
        }
        render();
      };
    }

    // Section master enable switches in header
    var secSwitches = document.querySelectorAll('[data-media-sec-switch]');
    for (var ss = 0; ss < secSwitches.length; ss++) {
      (function (wrap) {
        var secKey = wrap.getAttribute('data-media-sec-switch');
        var chkEl = wrap.querySelector('input[type="checkbox"]');
        if (!chkEl) return;
        chkEl.onchange = function (ev) {
          if (ev && ev.stopPropagation) ev.stopPropagation();
          syncActiveMediaEditorToState();
          var mc = state.mediaConfig = state.mediaConfig || {};
          var sec = mc[secKey] = mc[secKey] || {};
          ensureUiSectionConnections(sec, secKey);
          sec.enabled = chkEl.checked;
          markMediaDirty();
          persistMediaSectionQuiet(secKey, chkEl.checked ? t('已启用', 'Enabled') : t('已停用', 'Disabled'));
        };
      })(secSwitches[ss]);
    }

    // Promote connection helper
    var promoteConn = function (secKey, connId, autoSave) {
      syncActiveMediaEditorToState();
      var mc = state.mediaConfig = state.mediaConfig || {};
      var sec = mc[secKey] = mc[secKey] || {};
      var conns = ensureUiSectionConnections(sec, secKey);
      var idx = -1;
      for (var i = 0; i < conns.length; i++) {
        if (conns[i].id === connId) { idx = i; break; }
      }
      if (idx <= 0) return;
      var moved = conns.splice(idx, 1)[0];
      moved.enabled = true;
      conns.unshift(moved);
      mirrorUiPrimaryToSection(sec);
      state.mediaSelectedConnId = state.mediaSelectedConnId || {};
      state.mediaSelectedConnId[secKey] = moved.id;
      var providers = (state.modelResp && state.modelResp.config && state.modelResp.config.providers) || [];
      var label = getConnDisplayTitle(secKey, moved, providers);
      markMediaDirty();
      if (autoSave) {
        persistMediaSectionQuiet(secKey, t('已切换主选为 ', 'Switched primary to ') + label);
      } else {
        render();
      }
    };

    // Quick-switch pills in collapsed header
    var qBtns = document.querySelectorAll('[data-media-quick-switch]');
    for (var qb = 0; qb < qBtns.length; qb++) {
      qBtns[qb].onclick = function (ev) {
        if (ev && ev.stopPropagation) ev.stopPropagation();
        var secKey = this.getAttribute('data-media-quick-switch');
        var connId = this.getAttribute('data-conn-id');
        promoteConn(secKey, connId, true);
      };
    }

    // Set primary button in connection list
    var spBtns = document.querySelectorAll('[data-media-set-primary]');
    for (var sp = 0; sp < spBtns.length; sp++) {
      spBtns[sp].onclick = function (ev) {
        if (ev && ev.stopPropagation) ev.stopPropagation();
        promoteConn(this.getAttribute('data-media-set-primary'), this.getAttribute('data-conn-id'), true);
      };
    }

    // Select connection row to edit
    var selRows = document.querySelectorAll('[data-media-select-conn]');
    for (var sr = 0; sr < selRows.length; sr++) {
      selRows[sr].onclick = function () {
        var secKey = this.getAttribute('data-media-select-conn');
        var connId = this.getAttribute('data-conn-id');
        syncActiveMediaEditorToState();
        state.mediaSelectedConnId = state.mediaSelectedConnId || {};
        state.mediaSelectedConnId[secKey] = connId;
        render();
      };
    }

    // Add new connection
    var addBtns = document.querySelectorAll('[data-media-add-conn]');
    for (var ab = 0; ab < addBtns.length; ab++) {
      addBtns[ab].onclick = function (ev) {
        if (ev && ev.stopPropagation) ev.stopPropagation();
        var secKey = this.getAttribute('data-media-add-conn');
        syncActiveMediaEditorToState();
        var mc = state.mediaConfig = state.mediaConfig || {};
        var sec = mc[secKey] = mc[secKey] || {};
        var conns = ensureUiSectionConnections(sec, secKey);
        var newConn = mediaSectionDefaultConn(secKey);
        newConn.id = secKey + '-' + Date.now().toString(36) + '-' + (conns.length + 1);
        newConn.label = '';
        newConn.enabled = true;
        if (secKey === 'webSearch' && conns[0] && conns[0].provider === 'duckduckgo') {
          newConn.provider = 'tavily';
        }
        conns.push(newConn);
        state.mediaSelectedConnId = state.mediaSelectedConnId || {};
        state.mediaSelectedConnId[secKey] = newConn.id;
        markMediaDirty();
        render();
      };
    }

    // Move connection up / down
    var mvBtns = document.querySelectorAll('[data-media-move-conn]');
    for (var mv = 0; mv < mvBtns.length; mv++) {
      mvBtns[mv].onclick = function (ev) {
        if (ev && ev.stopPropagation) ev.stopPropagation();
        var secKey = this.getAttribute('data-media-move-conn');
        var connId = this.getAttribute('data-conn-id');
        var dir = this.getAttribute('data-dir');
        syncActiveMediaEditorToState();
        var mc = state.mediaConfig = state.mediaConfig || {};
        var sec = mc[secKey] = mc[secKey] || {};
        var conns = ensureUiSectionConnections(sec, secKey);
        var idx = -1;
        for (var i = 0; i < conns.length; i++) {
          if (conns[i].id === connId) { idx = i; break; }
        }
        if (idx === -1) return;
        var target = dir === 'up' ? idx - 1 : idx + 1;
        if (target < 0 || target >= conns.length) return;
        var tmp = conns[idx];
        conns[idx] = conns[target];
        conns[target] = tmp;
        mirrorUiPrimaryToSection(sec);
        markMediaDirty();
        render();
      };
    }

    // Toggle individual connection enabled
    var tgBtns = document.querySelectorAll('[data-media-toggle-conn]');
    for (var tg = 0; tg < tgBtns.length; tg++) {
      tgBtns[tg].onclick = function (ev) {
        if (ev && ev.stopPropagation) ev.stopPropagation();
        var secKey = this.getAttribute('data-media-toggle-conn');
        var connId = this.getAttribute('data-conn-id');
        syncActiveMediaEditorToState();
        var mc = state.mediaConfig = state.mediaConfig || {};
        var sec = mc[secKey] = mc[secKey] || {};
        var conns = ensureUiSectionConnections(sec, secKey);
        for (var i = 0; i < conns.length; i++) {
          if (conns[i].id === connId) {
            conns[i].enabled = conns[i].enabled === false ? true : false;
            break;
          }
        }
        markMediaDirty();
        render();
      };
    }

    // Delete connection
    var delConnBtns = document.querySelectorAll('[data-media-del-conn]');
    for (var dc = 0; dc < delConnBtns.length; dc++) {
      delConnBtns[dc].onclick = function (ev) {
        if (ev && ev.stopPropagation) ev.stopPropagation();
        var secKey = this.getAttribute('data-media-del-conn');
        var connId = this.getAttribute('data-conn-id');
        syncActiveMediaEditorToState();
        var mc = state.mediaConfig = state.mediaConfig || {};
        var sec = mc[secKey] = mc[secKey] || {};
        var conns = ensureUiSectionConnections(sec, secKey);
        if (conns.length <= 1) return;
        sec.connections = conns.filter(function (c) { return c.id !== connId; });
        mirrorUiPrimaryToSection(sec);
        if (state.mediaSelectedConnId && state.mediaSelectedConnId[secKey] === connId) {
          state.mediaSelectedConnId[secKey] = sec.connections[0].id;
        }
        if (state.mediaPendingApiKeys) delete state.mediaPendingApiKeys[secKey + ':' + connId];
        markMediaDirty();
        render();
      };
    }

    // Track edits in active editor inputs
    var activeKey = state.mediaExpandedKey;
    if (activeKey) {
      var unifiedSel = document.getElementById('mcUnifiedProvSelect');
      if (unifiedSel) {
        unifiedSel.onchange = function () {
          syncActiveMediaEditorToState();
          var act = getActiveMediaConn(activeKey);
          var conn = act.conn;
          var nextPid = unifiedSel.value || '';
          var provs = (state.modelResp && state.modelResp.config && state.modelResp.config.providers) || [];
          var pObj = nextPid ? (provs.find(function (p) { return p.id === nextPid; }) || null) : null;
          applyUnifiedProviderToConn(activeKey, conn, pObj);
          mirrorUiPrimaryToSection(act.sec);
          state.mediaAdvOpen = state.mediaAdvOpen || {};
          state.mediaAdvOpen[activeKey + ':' + conn.id] = false;
          persistMediaSectionQuiet(activeKey, pObj ? (t('已切换供应商为 ', 'Switched provider to ') + (pObj.name || pObj.id)) : t('已切换为默认', 'Switched to default'));
        };
      }
      var editUnifiedBtn = document.getElementById('mcEditUnifiedProvBtn');
      if (editUnifiedBtn) {
        editUnifiedBtn.onclick = function () {
          syncActiveMediaEditorToState();
          var act = getActiveMediaConn(activeKey);
          var provs = (state.modelResp && state.modelResp.config && state.modelResp.config.providers) || [];
          var pObj = act.conn.providerId ? provs.find(function (p) { return p.id === act.conn.providerId; }) : null;
          if (!pObj) return;
          openProviderModal(pObj, {
            onSaved: function (savedProv) {
              var actNow = getActiveMediaConn(activeKey);
              applyUnifiedProviderToConn(activeKey, actNow.conn, savedProv);
              mirrorUiPrimaryToSection(actNow.sec);
              persistMediaSectionQuiet(activeKey, t('已同步更新供应商配置', 'Synced updated provider settings'));
            }
          });
        };
      }
      var newUnifiedBtn = document.getElementById('mcNewUnifiedProvBtn');
      if (newUnifiedBtn) {
        newUnifiedBtn.onclick = function () {
          syncActiveMediaEditorToState();
          openProviderModal(null, {
            onSaved: function (savedProv) {
              var actNow = getActiveMediaConn(activeKey);
              applyUnifiedProviderToConn(activeKey, actNow.conn, savedProv);
              mirrorUiPrimaryToSection(actNow.sec);
              persistMediaSectionQuiet(activeKey, t('已添加并绑定供应商 ', 'Added & bound provider ') + (savedProv.name || savedProv.id));
            }
          });
        };
      }
      var promoteLegacyBtn = document.getElementById('mcPromoteLegacyBtn');
      if (promoteLegacyBtn) {
        promoteLegacyBtn.onclick = async function () {
          syncActiveMediaEditorToState();
          var act = getActiveMediaConn(activeKey);
          promoteLegacyBtn.disabled = true;
          try {
            var res = await api('/media-config/promote-provider', {
              method: 'POST',
              body: JSON.stringify({ kind: activeKey, connectionId: act.conn.id })
            });
            if (res && res.config) state.mediaConfig = res.config;
            if (res && res.modelConfig && state.modelResp) state.modelResp.config = res.modelConfig;
            toast(t('已转为统一供应商：', 'Promoted to unified provider: ') + (res.providerName || res.providerId || ''), 'success');
            render();
          } catch (err) {
            toast((err && err.message) || t('迁移失败', 'Promotion failed'), 'danger');
          } finally {
            promoteLegacyBtn.disabled = false;
          }
        };
      }

      var editorInputs = document.querySelectorAll('.media-conn-editor input, .media-conn-editor select');
      for (var ei = 0; ei < editorInputs.length; ei++) {
        var inpNode = editorInputs[ei];
        var idAttr = inpNode.id || '';
        if (idAttr === 'mcUnifiedProvSelect' || idAttr === 'ttsTestText' || idAttr === 'ttsFetchQueryInput' || idAttr === 'ttsVoiceSearchInput' || idAttr === 'imgTestPrompt' || idAttr === 'vidTestPrompt' || idAttr === 'wsTestQuery' || idAttr === 'sttTestFileInput' || idAttr === 'ttsFetchLangSelect') {
          continue;
        }
        inpNode.addEventListener('change', markMediaDirty);
      }
    }

    // Per-connection quick test button in connection list
    var tcBtns = document.querySelectorAll('[data-test-media-conn]');
    for (var tc = 0; tc < tcBtns.length; tc++) {
      tcBtns[tc].onclick = async function (ev) {
        if (ev && ev.stopPropagation) ev.stopPropagation();
        var secKey = this.getAttribute('data-test-media-conn');
        var connId = this.getAttribute('data-conn-id');
        syncActiveMediaEditorToState();
        var mc = state.mediaConfig || {};
        var sec = mc[secKey] || {};
        var conns = ensureUiSectionConnections(sec, secKey);
        var target = null;
        for (var i = 0; i < conns.length; i++) {
          if (conns[i].id === connId) { target = conns[i]; break; }
        }
        if (!target) return;
        state.mediaConnTestResults = state.mediaConnTestResults || {};
        state.mediaConnTestResults[secKey + ':' + connId] = { testing: true };
        render();
        try {
          var res = await api('/media-config/test', {
            method: 'POST',
            body: JSON.stringify({
              kind: secKey,
              service: secKey,
              connectionId: connId,
              config: buildSingleConnPayload(secKey, target)
            })
          });
          state.mediaConnTestResults[secKey + ':' + connId] = {
            ok: Boolean(res && res.ok !== false),
            latencyMs: res && res.latencyMs,
            error: res && (res.error || res.message)
          };
        } catch (err) {
          state.mediaConnTestResults[secKey + ':' + connId] = { ok: false, error: (err && err.message) || 'Error' };
        }
        render();
      };
    }

    var inlineSaveBtns = document.querySelectorAll('[data-save-media-inline]');
    for (var isb = 0; isb < inlineSaveBtns.length; isb++) {
      inlineSaveBtns[isb].onclick = function () {
        var sk = this.getAttribute('data-save-media-inline');
        syncActiveMediaEditorToState();
        persistMediaSectionQuiet(sk, t('语音与媒体配置已保存', 'Media settings saved'));
      };
    }

    var mediaPickerBtns = document.querySelectorAll('[data-media-model-picker]');
    for (var mpb = 0; mpb < mediaPickerBtns.length; mpb++) {
      mediaPickerBtns[mpb].onclick = function () {
        var btnEl = this;
        var mod = btnEl.getAttribute('data-media-model-picker') || 'tts';
        var secKey = btnEl.getAttribute('data-media-picker-key') || (mod === 'realtime' ? 'realtimeVoice' : (mod === 'image' ? 'imageGen' : mod));
        openMediaModelPickerPopover(btnEl, {
          modality: mod,
          onSelect: function (nextProvId, nextModelId, isCustom) {
            syncActiveMediaEditorToState();
            var act = getActiveMediaConn(secKey);
            var conn = act.conn;
            var isPrimary = act.index === 0;
            state.mediaAdvOpen = state.mediaAdvOpen || {};
            var advKey = secKey + ':' + conn.id;
            if (isCustom) {
              conn.providerId = '';
              conn.providerName = '';
              conn.oauthAccountId = '';
              state.mediaAdvOpen[advKey] = true;
              state.mediaDirty = true;
              render();
              return;
            }
            if (!nextProvId) {
              applyUnifiedProviderToConn(secKey, conn, null);
              state.mediaAdvOpen[advKey] = false;
              state.mediaAdvOpen[secKey] = false;
              if (state.mediaPendingApiKeys) delete state.mediaPendingApiKeys[advKey];
            } else {
              var provs = (state.modelResp && state.modelResp.config && state.modelResp.config.providers) || [];
              var pObj = provs.find(function (p) { return p.id === nextProvId; }) || null;
              applyUnifiedProviderToConn(secKey, conn, pObj, nextModelId);
              state.mediaAdvOpen[advKey] = false;
              state.mediaAdvOpen[secKey] = false;
              if (state.mediaPendingApiKeys) delete state.mediaPendingApiKeys[advKey];
              if (isPrimary) act.sec.enabled = true;
            }
            mirrorUiPrimaryToSection(act.sec);
            state.mediaTestResults = state.mediaTestResults || {};
            delete state.mediaTestResults[secKey];
            if (state.mediaConnTestResults) delete state.mediaConnTestResults[advKey];
            var pList = (state.modelResp && state.modelResp.config && state.modelResp.config.providers) || [];
            var toastLabel = !nextProvId
              ? t('已切换为内置默认', 'Switched to built-in default')
              : t('已切换为 ', 'Switched to ') + getConnDisplayTitle(secKey, conn, pList) + (conn.model ? (' · ' + conn.model) : '');
            persistMediaSectionQuiet(secKey, toastLabel);
          }
        });
      };
    }

    var advToggles = document.querySelectorAll('[data-toggle-media-adv]');
    for (var at = 0; at < advToggles.length; at++) {
      advToggles[at].onclick = function () {
        var k = this.getAttribute('data-toggle-media-adv');
        syncActiveMediaEditorToState();
        state.mediaAdvOpen = state.mediaAdvOpen || {};
        state.mediaAdvOpen[k] = !state.mediaAdvOpen[k];
        render();
      };
    }

    var modelChips = document.querySelectorAll('[data-pick-media-model]');
    for (var mcIdx = 0; mcIdx < modelChips.length; mcIdx++) {
      modelChips[mcIdx].onclick = function () {
        var inpId = this.getAttribute('data-pick-media-model');
        var valStr = this.getAttribute('data-media-model-val');
        var inpEl = document.getElementById(inpId);
        if (inpEl) inpEl.value = valStr;
        var siblings = document.querySelectorAll('[data-pick-media-model="' + inpId + '"]');
        for (var s = 0; s < siblings.length; s++) {
          siblings[s].classList.toggle('active', siblings[s].getAttribute('data-media-model-val') === valStr);
        }
      };
    }

    var langSelEl = document.getElementById('ttsFetchLangSelect');
    if (langSelEl) {
      langSelEl.onchange = function () { state.ttsFetchLang = langSelEl.value; };
    }
    var fqEl = document.getElementById('ttsFetchQueryInput');
    if (fqEl) {
      fqEl.oninput = function () { state.ttsFetchQuery = fqEl.value; };
    }
    var ttsTxtEl = document.getElementById('ttsTestText');
    if (ttsTxtEl) {
      ttsTxtEl.oninput = function () { state.ttsTestText = ttsTxtEl.value; };
    }
    var imgPrEl = document.getElementById('imgTestPrompt');
    if (imgPrEl) {
      imgPrEl.oninput = function () { state.imgTestPrompt = imgPrEl.value; };
    }
    var wsQEl = document.getElementById('wsTestQuery');
    if (wsQEl) {
      wsQEl.oninput = function () { state.wsTestQuery = wsQEl.value; };
    }

    var getTtsConnNow = function () {
      syncActiveMediaEditorToState();
      var act = getActiveMediaConn('tts');
      return { id: act.conn.id, payload: buildSingleConnPayload('tts', act.conn) };
    };
    var getTtsCacheKeyNow = function (ttsPayload) {
      return resolveUiTtsCacheKey(ttsPayload);
    };

    var syncTtsPlayButtons = function () {
      var btns = document.querySelectorAll('[data-play-tts-voice]');
      for (var bi = 0; bi < btns.length; bi++) {
        var bvid = btns[bi].getAttribute('data-play-tts-voice') || '';
        var isP = Boolean(state.ttsPlayingVoiceId && state.ttsPlayingVoiceId === bvid);
        var isL = Boolean(state.ttsLoadingVoiceId && state.ttsLoadingVoiceId === bvid);
        btns[bi].classList.toggle('playing', isP);
        btns[bi].classList.toggle('loading', isL);
        btns[bi].innerHTML = isL ? '&#8230;' : (isP ? '&#9632;' : '&#9654;');
        btns[bi].setAttribute('title', isP ? t('停止试听', 'Stop') : (isL ? t('合成中...', 'Synthesizing...') : t('试听', 'Preview')));
      }
      var curBtn = document.getElementById('ttsPlayCurrentBtn');
      if (curBtn) {
        if (state.ttsLoadingVoiceId) {
          curBtn.disabled = true;
          curBtn.textContent = t('合成中...', 'Synthesizing...');
        } else {
          curBtn.disabled = false;
          curBtn.textContent = t('试听当前音色', 'Preview Voice');
        }
      }
    };

    var updateTtsAudioSlot = function (shouldAutoPlay) {
      var slot = document.getElementById('ttsAudioSlot');
      if (!slot) return;
      slot.innerHTML = renderTtsAudioSlotHtml();
      var el = document.getElementById('ttsPreviewAudioEl');
      if (!el) return;
      el.onplay = function () {
        if (state.ttsAudioPreview && state.ttsAudioPreview.voiceId) {
          state.ttsPlayingVoiceId = state.ttsAudioPreview.voiceId;
          syncTtsPlayButtons();
        }
      };
      el.onpause = function () {
        if (!el.ended) {
          state.ttsPlayingVoiceId = '';
          syncTtsPlayButtons();
        }
      };
      el.onended = function () {
        state.ttsPlayingVoiceId = '';
        syncTtsPlayButtons();
      };
      if (shouldAutoPlay) {
        try {
          var p = el.play();
          if (p && p.catch) p.catch(function () {});
        } catch (ep) {}
      }
    };

    var updateSttResultSlot = function () {
      var slot = document.getElementById('sttResultSlot');
      if (slot) slot.innerHTML = renderSttResultHtml();
    };
    var updateImgResultSlot = function () {
      var slot = document.getElementById('imgResultSlot');
      if (slot) slot.innerHTML = renderImgResultHtml();
    };
    var updateVidResultSlot = function () {
      var slot = document.getElementById('vidResultSlot');
      if (slot) slot.innerHTML = renderVidResultHtml();
    };
    var updateWsResultSlot = function () {
      var slot = document.getElementById('wsResultSlot');
      if (slot) slot.innerHTML = renderWsResultHtml();
    };

    var vidPrEl = document.getElementById('vidTestPrompt');
    if (vidPrEl) {
      vidPrEl.oninput = function () { state.vidTestPrompt = vidPrEl.value; };
    }

    var vidGenBtn = document.getElementById('vidGenTestBtn');
    if (vidGenBtn) {
      vidGenBtn.onclick = async function () {
        if (vidGenBtn.disabled) return;
        syncActiveMediaEditorToState();
        var act = getActiveMediaConn('videoGen');
        var vPayload = buildSingleConnPayload('videoGen', act.conn);
        var prompt = (document.getElementById('vidTestPrompt') && document.getElementById('vidTestPrompt').value.trim()) || state.vidTestPrompt || t('阳光洒在海面上的缓慢航拍镜头', 'Slow aerial drone shot over a sunlit ocean');
        state.vidTestPrompt = prompt;
        vidGenBtn.disabled = true;
        vidGenBtn.textContent = t('生成中...', 'Generating...');
        state.vidTestResult = { loading: true };
        updateVidResultSlot();
        try {
          var res = await api('/media-config/test-video', {
            method: 'POST',
            body: JSON.stringify({
              connectionId: act.conn.id,
              prompt: prompt,
              duration: vPayload.duration,
              resolution: vPayload.resolution,
              aspectRatio: vPayload.aspectRatio,
              config: vPayload
            })
          });
          state.vidTestResult = res;
        } catch (err) {
          state.vidTestResult = { ok: false, error: (err && err.message) || t('视频生成失败', 'Video generation failed') };
        } finally {
          var btnNow = document.getElementById('vidGenTestBtn');
          if (btnNow) { btnNow.disabled = false; btnNow.textContent = t('生成测试视频', 'Generate'); }
          updateVidResultSlot();
        }
      };
    }

    var stopActiveTtsAudio = function () {
      var el = document.getElementById('ttsPreviewAudioEl');
      if (el) {
        try { el.pause(); el.currentTime = 0; } catch (e) {}
      }
      state.ttsPlayingVoiceId = '';
    };

    var playVoicePreview = async function (voiceId, voiceName, directPreviewUrl) {
      var tc = getTtsConnNow();
      var txt = (document.getElementById('ttsTestText') && document.getElementById('ttsTestText').value.trim()) || state.ttsTestText || t('你好，欢迎使用 RokBot 语音合成，当前正在试听音色效果。', 'Hello, welcome to RokBot text-to-speech. This is a voice preview.');
      state.ttsTestText = txt;
      if (voiceId && state.ttsPlayingVoiceId === voiceId && !state.ttsLoadingVoiceId) {
        stopActiveTtsAudio();
        syncTtsPlayButtons();
        return;
      }
      if (voiceId && state.ttsLoadingVoiceId === voiceId) return;
      stopActiveTtsAudio();
      if (state._ttsAbortCtrl) {
        try { state._ttsAbortCtrl.abort(); } catch (ea) {}
      }
      var ctrl = (typeof AbortController === 'function') ? new AbortController() : null;
      state._ttsAbortCtrl = ctrl;
      var seq = (state._ttsPreviewSeq = (state._ttsPreviewSeq || 0) + 1);
      if (directPreviewUrl && !voiceId) {
        state.ttsLoadingVoiceId = '';
        state.ttsPlayingVoiceId = '';
        state.ttsAudioPreview = { src: directPreviewUrl, label: voiceName || t('样本试听', 'Sample'), voiceId: '' };
        updateTtsAudioSlot(true);
        syncTtsPlayButtons();
        return;
      }
      state._ttsPreviewCache = state._ttsPreviewCache || {};
      var cacheKey = [tc.payload.providerId || '', tc.payload.model || '', tc.payload.speed || 1, voiceId || '', txt].join('|');
      if (state._ttsPreviewCache[cacheKey]) {
        state.ttsLoadingVoiceId = '';
        state.ttsAudioPreview = Object.assign({}, state._ttsPreviewCache[cacheKey], { voiceId: voiceId || '' });
        state.ttsPlayingVoiceId = voiceId || '';
        updateTtsAudioSlot(true);
        syncTtsPlayButtons();
        return;
      }
      state.ttsLoadingVoiceId = voiceId || '__default__';
      state.ttsAudioPreview = { loading: true, label: voiceName || voiceId || t('默认音色', 'Default') };
      updateTtsAudioSlot(false);
      syncTtsPlayButtons();
      try {
        var res = await api('/media-config/test-tts', {
          method: 'POST',
          signal: ctrl ? ctrl.signal : undefined,
          body: JSON.stringify({
            connectionId: tc.id,
            text: txt,
            voice: voiceId || undefined,
            referenceId: voiceId || undefined,
            config: tc.payload
          })
        });
        if (seq !== state._ttsPreviewSeq) return;
        if (res && res.ok && res.audioBase64) {
          var ct = res.contentType || 'audio/mpeg';
          var entry = {
            src: 'data:' + ct + ';base64,' + res.audioBase64,
            label: (voiceName || voiceId || res.voice || t('默认音色', 'Default')) + (res.model ? (' · ' + res.model) : ''),
            latencyMs: res.latencyMs,
            bytes: res.bytes
          };
          state._ttsPreviewCache[cacheKey] = entry;
          state.ttsLoadingVoiceId = '';
          state.ttsPlayingVoiceId = voiceId || '';
          state.ttsAudioPreview = Object.assign({}, entry, { voiceId: voiceId || '' });
          updateTtsAudioSlot(true);
        } else if (directPreviewUrl) {
          state.ttsLoadingVoiceId = '';
          state.ttsPlayingVoiceId = voiceId || '';
          state.ttsAudioPreview = {
            src: directPreviewUrl,
            label: (voiceName || voiceId) + t('（官方样本）', ' (sample)'),
            voiceId: voiceId || ''
          };
          updateTtsAudioSlot(true);
        } else {
          state.ttsLoadingVoiceId = '';
          state.ttsPlayingVoiceId = '';
          state.ttsAudioPreview = { error: (res && res.error) || t('试听合成失败', 'Preview synthesis failed') };
          updateTtsAudioSlot(false);
        }
      } catch (err) {
        if (seq !== state._ttsPreviewSeq) return;
        if (err && err.name === 'AbortError') return;
        state.ttsLoadingVoiceId = '';
        if (directPreviewUrl) {
          state.ttsPlayingVoiceId = voiceId || '';
          state.ttsAudioPreview = { src: directPreviewUrl, label: (voiceName || voiceId) + t('（官方样本）', ' (sample)'), voiceId: voiceId || '' };
          updateTtsAudioSlot(true);
        } else {
          state.ttsPlayingVoiceId = '';
          state.ttsAudioPreview = { error: (err && err.message) || t('试听合成失败', 'Preview synthesis failed') };
          updateTtsAudioSlot(false);
        }
      } finally {
        if (seq === state._ttsPreviewSeq) {
          state.ttsLoadingVoiceId = '';
          if (state._ttsAbortCtrl === ctrl) state._ttsAbortCtrl = null;
          syncTtsPlayButtons();
        }
      }
    };

    var ttsPlayCurBtn = document.getElementById('ttsPlayCurrentBtn');
    if (ttsPlayCurBtn) {
      ttsPlayCurBtn.onclick = function () {
        var vEl = document.getElementById('mcTtsVoice');
        var vid = vEl ? vEl.value.trim() : '';
        var act = getActiveMediaConn('tts');
        var savedList = getSavedTtsVoicesForConn(act.sec, act.conn);
        var matched = savedList.find(function (v) { return v.id === vid || v.referenceId === vid || v.voice === vid; });
        playVoicePreview(vid, matched ? matched.name : (vid || t('当前音色', 'Current voice')), '');
      };
    }

    var toggleManageBtn = document.getElementById('ttsToggleManageVoicesBtn');
    if (toggleManageBtn) {
      toggleManageBtn.onclick = function () {
        syncActiveMediaEditorToState();
        state.ttsEditVoicesMode = !state.ttsEditVoicesMode;
        render();
      };
    }

    var manualIdInp = document.getElementById('ttsManualVoiceId');
    if (manualIdInp) {
      manualIdInp.oninput = function () { state.ttsManualVoiceId = manualIdInp.value; };
    }
    var manualNameInp = document.getElementById('ttsManualVoiceName');
    if (manualNameInp) {
      manualNameInp.oninput = function () { state.ttsManualVoiceName = manualNameInp.value; };
    }
    var addManualVoiceBtn = document.getElementById('ttsAddManualVoiceBtn');
    if (addManualVoiceBtn) {
      addManualVoiceBtn.onclick = async function () {
        var vid = (document.getElementById('ttsManualVoiceId') && document.getElementById('ttsManualVoiceId').value.trim()) || '';
        var vname = (document.getElementById('ttsManualVoiceName') && document.getElementById('ttsManualVoiceName').value.trim()) || vid;
        if (!vid) {
          toast(t('请先输入 Voice ID / Reference ID', 'Enter a Voice ID / Reference ID first'), 'warning');
          return;
        }
        addManualVoiceBtn.disabled = true;
        var tc = getTtsConnNow();
        var ck = getTtsCacheKeyNow(tc.payload);
        var provName = tc.payload.provider || 'openai';
        try {
          var resp = await api('/media-config/voices/save', {
            method: 'POST',
            body: JSON.stringify({
              cacheKey: ck,
              providerId: tc.payload.providerId || undefined,
              provider: provName,
              mode: 'merge',
              voices: [{ id: vid, referenceId: vid, voice: vid, name: vname, provider: provName, isSelf: true }]
            })
          });
          state.mediaVoicesCache = state.mediaVoicesCache || {};
          state.mediaVoicesCache[resp.cacheKey || ck] = { cacheKey: resp.cacheKey || ck, provider: provName, voices: resp.voices || [], fetchedAtMs: resp.fetchedAtMs || Date.now() };
          var act = getActiveMediaConn('tts');
          act.sec.voiceCandidates = resp.voices || [];
          act.conn.voice = vid;
          act.conn.referenceId = vid;
          mirrorUiPrimaryToSection(act.sec);
          state.ttsManualVoiceId = '';
          state.ttsManualVoiceName = '';
          state.ttsFetchNotice = '';
          toast(t('已保存音色：' + vname, 'Saved voice: ' + vname), 'success');
          render();
        } catch (err) {
          toast((err && err.message) || t('保存音色失败', 'Failed to save voice'), 'danger');
        } finally {
          addManualVoiceBtn.disabled = false;
        }
      };
    }

    var playBtns = document.querySelectorAll('[data-play-tts-voice]');
    for (var plIdx = 0; plIdx < playBtns.length; plIdx++) {
      playBtns[plIdx].onclick = function (ev) {
        if (ev && ev.stopPropagation) ev.stopPropagation();
        playVoicePreview(this.getAttribute('data-play-tts-voice') || '', this.getAttribute('data-play-tts-name') || '', this.getAttribute('data-play-tts-url') || '');
      };
    }

    var delBtns = document.querySelectorAll('[data-remove-tts-voice]');
    for (var dlIdx = 0; dlIdx < delBtns.length; dlIdx++) {
      delBtns[dlIdx].onclick = async function (ev) {
        if (ev && ev.stopPropagation) ev.stopPropagation();
        var vid = this.getAttribute('data-remove-tts-voice') || '';
        var vname = this.getAttribute('data-remove-tts-name') || vid;
        if (!vid) return;
        if (!window.confirm(t('确定从已保存列表中移除音色「' + vname + '」吗？', 'Remove voice "' + vname + '" from saved list?'))) return;
        var tc = getTtsConnNow();
        var ck = getTtsCacheKeyNow(tc.payload);
        var provName = tc.payload.provider || 'openai';
        try {
          var resp = await api('/media-config/voices/save', {
            method: 'POST',
            body: JSON.stringify({
              cacheKey: ck,
              providerId: tc.payload.providerId || undefined,
              provider: provName,
              mode: 'remove',
              voiceId: vid
            })
          });
          state.mediaVoicesCache = state.mediaVoicesCache || {};
          state.mediaVoicesCache[resp.cacheKey || ck] = { cacheKey: resp.cacheKey || ck, provider: provName, voices: resp.voices || [], fetchedAtMs: resp.fetchedAtMs || Date.now() };
          var act = getActiveMediaConn('tts');
          act.sec.voiceCandidates = resp.voices || [];
          toast(t('已移除音色：' + vname, 'Removed: ' + vname), 'info');
          render();
        } catch (err) {
          toast((err && err.message) || t('移除失败', 'Remove failed'), 'danger');
        }
      };
    }

    var fetchVoicesBtn = document.getElementById('fetchTtsVoicesBtn');
    if (fetchVoicesBtn) {
      fetchVoicesBtn.onclick = async function () {
        fetchVoicesBtn.disabled = true;
        var tc = getTtsConnNow();
        var langVal = document.getElementById('ttsFetchLangSelect') ? document.getElementById('ttsFetchLangSelect').value : (state.ttsFetchLang || 'zh');
        var qVal = document.getElementById('ttsFetchQueryInput') ? document.getElementById('ttsFetchQueryInput').value.trim() : (state.ttsFetchQuery || '');
        state.ttsFetchLang = langVal;
        state.ttsFetchQuery = qVal;
        try {
          var res = await api('/media-config/voices/fetch', {
            method: 'POST',
            body: JSON.stringify({
              providerId: tc.payload.providerId || undefined,
              provider: tc.payload.provider || undefined,
              baseUrl: tc.payload.baseUrl || undefined,
              apiKey: tc.payload.apiKey || undefined,
              model: tc.payload.model || undefined,
              scope: 'popular',
              language: langVal || undefined,
              query: qVal || undefined,
              sortBy: 'task_count',
              commit: false
            })
          });
          var list = Array.isArray(res.voices) ? res.voices : [];
          if (list.length === 0 && res.supportsManualInput) {
            state.ttsFetchedPreview = null;
            state.ttsFetchSelectedIds = {};
            state.ttsFetchNotice = t('当前模型/接口使用自定义音色 ID（未提供预设列表），请在上方直接输入任意 Voice ID 或在下方手动添加保存。', 'This model/provider uses custom Voice IDs (no preset list). Enter any Voice ID above or add it manually below.');
            toast(state.ttsFetchNotice, 'info');
          } else {
            state.ttsFetchNotice = '';
            state.ttsFetchedPreview = list;
            state.ttsFetchSelectedIds = {};
            toast(t('已获取 ' + state.ttsFetchedPreview.length + ' 个候选音色，请勾选后确认添加', 'Fetched ' + state.ttsFetchedPreview.length + ' candidates — select to append'), 'success');
          }
          render();
        } catch (err) {
          toast((err && err.message) || t('获取音色失败', 'Failed to fetch voices'), 'danger');
        } finally {
          fetchVoicesBtn.disabled = false;
        }
      };
    }

    var syncPreviewConfirmBtn = function () {
      var btn = document.getElementById('ttsPreviewConfirmBtn');
      if (!btn) return;
      var selMap = state.ttsFetchSelectedIds || {};
      var allChks = document.querySelectorAll('[data-tts-preview-chk]');
      var cnt = 0;
      for (var ci = 0; ci < allChks.length; ci++) {
        if (!allChks[ci].disabled && selMap[allChks[ci].getAttribute('data-tts-preview-chk') || '']) cnt++;
      }
      btn.disabled = cnt === 0;
      btn.textContent = t('确认添加到列表 (+' + cnt + ')', 'Add Selected (+' + cnt + ')');
    };
    var previewChks = document.querySelectorAll('[data-tts-preview-chk]');
    for (var pc = 0; pc < previewChks.length; pc++) {
      previewChks[pc].onchange = function () {
        var vid = this.getAttribute('data-tts-preview-chk') || '';
        state.ttsFetchSelectedIds = state.ttsFetchSelectedIds || {};
        state.ttsFetchSelectedIds[vid] = this.checked;
        syncPreviewConfirmBtn();
      };
    }
    var selAllBtn = document.getElementById('ttsPreviewSelectAllBtn');
    if (selAllBtn) {
      selAllBtn.onclick = function () {
        state.ttsFetchSelectedIds = {};
        var allChks = document.querySelectorAll('[data-tts-preview-chk]');
        for (var ci = 0; ci < allChks.length; ci++) {
          if (!allChks[ci].disabled) {
            allChks[ci].checked = true;
            state.ttsFetchSelectedIds[allChks[ci].getAttribute('data-tts-preview-chk') || ''] = true;
          }
        }
        syncPreviewConfirmBtn();
      };
    }
    var clrAllBtn = document.getElementById('ttsPreviewClearBtn');
    if (clrAllBtn) {
      clrAllBtn.onclick = function () {
        state.ttsFetchSelectedIds = {};
        var allChks = document.querySelectorAll('[data-tts-preview-chk]');
        for (var ci = 0; ci < allChks.length; ci++) {
          if (!allChks[ci].disabled) allChks[ci].checked = false;
        }
        syncPreviewConfirmBtn();
      };
    }
    var cancelPrevBtn = document.getElementById('ttsPreviewCancelBtn');
    if (cancelPrevBtn) {
      cancelPrevBtn.onclick = function () { state.ttsFetchedPreview = null; state.ttsFetchSelectedIds = {}; render(); };
    }
    var confirmPrevBtn = document.getElementById('ttsPreviewConfirmBtn');
    if (confirmPrevBtn) {
      confirmPrevBtn.onclick = async function () {
        var selMap = state.ttsFetchSelectedIds || {};
        var chosen = (state.ttsFetchedPreview || []).filter(function (v) { return Boolean(selMap[String(v.id || v.referenceId || v.voice || '')]); });
        if (chosen.length === 0) return;
        confirmPrevBtn.disabled = true;
        var tc = getTtsConnNow();
        var ck = getTtsCacheKeyNow(tc.payload);
        var provName = tc.payload.provider || 'openai';
        try {
          var resp = await api('/media-config/voices/save', {
            method: 'POST',
            body: JSON.stringify({
              cacheKey: ck,
              providerId: tc.payload.providerId || undefined,
              provider: provName,
              mode: 'merge',
              voices: chosen
            })
          });
          state.mediaVoicesCache = state.mediaVoicesCache || {};
          state.mediaVoicesCache[resp.cacheKey || ck] = { cacheKey: resp.cacheKey || ck, provider: provName, voices: resp.voices || [], fetchedAtMs: resp.fetchedAtMs || Date.now() };
          var act = getActiveMediaConn('tts');
          act.sec.voiceCandidates = resp.voices || [];
          state.ttsFetchedPreview = null;
          state.ttsFetchSelectedIds = {};
          toast(t('已新增 ' + (resp.addedCount || chosen.length) + ' 个音色（当前共 ' + (resp.totalCount || 0) + ' 个）', 'Added ' + (resp.addedCount || chosen.length) + ' voices (total ' + (resp.totalCount || 0) + ')'), 'success');
          render();
        } catch (err) {
          toast((err && err.message) || t('添加音色失败', 'Failed to save voices'), 'danger');
          confirmPrevBtn.disabled = false;
        }
      };
    }

    var scopeBtns = document.querySelectorAll('[data-tts-voice-scope]');
    for (var sb = 0; sb < scopeBtns.length; sb++) {
      scopeBtns[sb].onclick = function () {
        syncActiveMediaEditorToState();
        state.ttsVoiceScope = this.getAttribute('data-tts-voice-scope') || 'all';
        render();
      };
    }
    var vSearchEl = document.getElementById('ttsVoiceSearchInput');
    if (vSearchEl) {
      vSearchEl.oninput = function () {
        syncActiveMediaEditorToState();
        state.ttsVoiceQuery = vSearchEl.value;
        render();
        var rf = document.getElementById('ttsVoiceSearchInput');
        if (rf) { rf.focus(); try { rf.setSelectionRange(rf.value.length, rf.value.length); } catch (e) {} }
      };
    }
    var pickVoiceBtns = document.querySelectorAll('[data-pick-tts-voice]');
    for (var pv = 0; pv < pickVoiceBtns.length; pv++) {
      pickVoiceBtns[pv].onclick = function () {
        var vid = this.getAttribute('data-pick-tts-voice') || '';
        var nameEl = this.querySelector('.media-voice-chip-name');
        var vname = nameEl ? nameEl.textContent.trim() : vid;
        var inp = document.getElementById('mcTtsVoice');
        if (inp) inp.value = vid;
        var badge = document.getElementById('ttsSelectedVoiceBadge');
        if (badge) { badge.textContent = vname; badge.classList.toggle('hidden', !vname); }
        var act = getActiveMediaConn('tts');
        act.conn.voice = vid;
        act.conn.referenceId = vid;
        mirrorUiPrimaryToSection(act.sec);
        for (var s = 0; s < pickVoiceBtns.length; s++) {
          pickVoiceBtns[s].classList.toggle('active', pickVoiceBtns[s].getAttribute('data-pick-tts-voice') === vid);
        }
        markMediaDirty();
      };
    }

    var setSttBusy = function (busy) {
      var up = document.getElementById('sttUploadBtn');
      var lp = document.getElementById('sttAutoLoopBtn');
      if (up) up.disabled = busy;
      if (lp) lp.disabled = busy;
    };
    var submitSttBlob = async function (blob, filename) {
      syncActiveMediaEditorToState();
      var act = getActiveMediaConn('stt');
      var sttPayload = buildSingleConnPayload('stt', act.conn);
      state.sttTestResult = { loading: true, message: t('正在转码并识别音频...', 'Transcribing audio...') };
      setSttBusy(true);
      updateSttResultSlot();
      try {
        var sendBlob = blob;
        var sendName = filename || 'recording.wav';
        if (String(blob.type || '').indexOf('wav') === -1 && typeof (window.AudioContext || window.webkitAudioContext) === 'function') {
          try {
            var AC = window.AudioContext || window.webkitAudioContext;
            var actx = new AC();
            var ab = await blob.arrayBuffer();
            var decoded = await actx.decodeAudioData(ab);
            sendBlob = encodeAudioBufferToWav(decoded);
            sendName = 'recording.wav';
            try { actx.close(); } catch (ec) {}
          } catch (ed) {}
        }
        var dataUrl = await blobToBase64(sendBlob);
        var res = await api('/media-config/test-stt', {
          method: 'POST',
          body: JSON.stringify({
            connectionId: act.conn.id,
            audioBase64: dataUrl,
            mimeType: sendBlob.type || 'audio/wav',
            filename: sendName,
            config: sttPayload
          })
        });
        state.sttTestResult = res;
      } catch (err) {
        state.sttTestResult = { ok: false, error: (err && err.message) || t('识别失败', 'Transcription failed') };
      } finally {
        setSttBusy(false);
        updateSttResultSlot();
      }
    };
    var sttRecBtn = document.getElementById('sttRecordBtn');
    if (sttRecBtn) {
      sttRecBtn.onclick = async function () {
        if (state.sttRecording && state._sttRecorder) { try { state._sttRecorder.stop(); } catch (e) {} return; }
        if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
          toast(t('当前页面无法访问麦克风，请使用「上传音频」或「合成联动测试」', 'Microphone unavailable; use Upload or TTS Loopback'), 'warning');
          return;
        }
        try {
          var stream = await navigator.mediaDevices.getUserMedia({ audio: true });
          var chunks = [];
          var recorder = new MediaRecorder(stream);
          state._sttRecorder = recorder;
          state.sttRecording = true;
          state.sttRecSeconds = 0;
          var btnNow = document.getElementById('sttRecordBtn');
          if (btnNow) { btnNow.classList.add('recording'); btnNow.textContent = t('停止并识别 (0s)', 'Stop & Transcribe (0s)'); }
          if (state._sttRecTimer) clearInterval(state._sttRecTimer);
          state._sttRecTimer = setInterval(function () {
            state.sttRecSeconds = (state.sttRecSeconds || 0) + 1;
            var btn = document.getElementById('sttRecordBtn');
            if (btn && state.sttRecording) btn.textContent = t('停止并识别 (' + state.sttRecSeconds + 's)', 'Stop & Transcribe (' + state.sttRecSeconds + 's)');
          }, 1000);
          recorder.ondataavailable = function (ev) { if (ev.data && ev.data.size > 0) chunks.push(ev.data); };
          recorder.onstop = function () {
            state.sttRecording = false;
            if (state._sttRecTimer) { clearInterval(state._sttRecTimer); state._sttRecTimer = null; }
            var btnEnd = document.getElementById('sttRecordBtn');
            if (btnEnd) { btnEnd.classList.remove('recording'); btnEnd.textContent = t('录音识别', 'Record Audio'); }
            try { stream.getTracks().forEach(function (tr) { tr.stop(); }); } catch (e) {}
            var blob = new Blob(chunks, { type: recorder.mimeType || 'audio/webm' });
            state._sttRecorder = null;
            if (blob.size > 0) submitSttBlob(blob, 'mic.webm');
          };
          recorder.start();
        } catch (err) {
          state.sttRecording = false;
          var btnErr = document.getElementById('sttRecordBtn');
          if (btnErr) { btnErr.classList.remove('recording'); btnErr.textContent = t('录音识别', 'Record Audio'); }
          toast((err && err.message) || t('无法启动录音', 'Failed to start recording'), 'danger');
        }
      };
    }
    var sttUploadBtn = document.getElementById('sttUploadBtn');
    var sttFileInput = document.getElementById('sttTestFileInput');
    if (sttUploadBtn && sttFileInput) {
      sttUploadBtn.onclick = function () { sttFileInput.click(); };
      sttFileInput.onchange = function () {
        var f = sttFileInput.files && sttFileInput.files[0];
        if (!f) return;
        submitSttBlob(f, f.name);
        sttFileInput.value = '';
      };
    }
    var sttAutoBtn = document.getElementById('sttAutoLoopBtn');
    if (sttAutoBtn) {
      sttAutoBtn.onclick = async function () {
        syncActiveMediaEditorToState();
        var act = getActiveMediaConn('stt');
        var sttPayload = buildSingleConnPayload('stt', act.conn);
        state.sttTestResult = { loading: true, message: t('正在用 TTS 合成测试句并送入 STT 识别...', 'Generating TTS sample and transcribing via STT...') };
        setSttBusy(true);
        updateSttResultSlot();
        try {
          var res = await api('/media-config/test-stt', {
            method: 'POST',
            body: JSON.stringify({
              connectionId: act.conn.id,
              autoSampleText: t('你好，这是一段语音识别测试。', 'Hello, this is a speech recognition test.'),
              config: sttPayload
            })
          });
          state.sttTestResult = res;
        } catch (err) {
          state.sttTestResult = { ok: false, error: (err && err.message) || t('联动测试失败', 'Loopback test failed') };
        } finally {
          setSttBusy(false);
          updateSttResultSlot();
        }
      };
    }

    var imgGenBtn = document.getElementById('imgGenTestBtn');
    if (imgGenBtn) {
      imgGenBtn.onclick = async function () {
        if (imgGenBtn.disabled) return;
        syncActiveMediaEditorToState();
        var act = getActiveMediaConn('imageGen');
        var imgPayload = buildSingleConnPayload('imageGen', act.conn);
        var prompt = (document.getElementById('imgTestPrompt') && document.getElementById('imgTestPrompt').value.trim()) || state.imgTestPrompt || t('一只戴着墨镜在海边喝冰美式的柴犬，胶片摄影风格，阳光明媚，高清细节', 'A Shiba Inu wearing sunglasses drinking iced coffee on a sunny beach, film photography, crisp detail');
        state.imgTestPrompt = prompt;
        var elapsed = 0;
        imgGenBtn.disabled = true;
        imgGenBtn.textContent = t('生成中...', 'Generating...');
        state.imgTestResult = { loading: true, elapsedSec: 0 };
        updateImgResultSlot();
        if (state._imgGenTimer) clearInterval(state._imgGenTimer);
        state._imgGenTimer = setInterval(function () {
          elapsed += 1;
          if (state.imgTestResult && state.imgTestResult.loading) state.imgTestResult.elapsedSec = elapsed;
          var msgEl = document.getElementById('imgGenLoadingMsg');
          if (msgEl) msgEl.textContent = t('正在生成测试图片（' + elapsed + 's，通常需要 10-35 秒）...', 'Generating test image (' + elapsed + 's, typically 10-35s)...');
        }, 1000);
        try {
          var res = await api('/media-config/test-image', {
            method: 'POST',
            body: JSON.stringify({ connectionId: act.conn.id, prompt: prompt, config: imgPayload })
          });
          if (res && res.ok && res.imageBase64) {
            state.imgTestResult = { ok: true, src: 'data:' + (res.mimeType || 'image/png') + ';base64,' + res.imageBase64, model: res.model, bytes: res.bytes, latencyMs: res.latencyMs };
          } else {
            state.imgTestResult = { ok: false, error: (res && res.error) || t('生图失败', 'Image generation failed') };
          }
        } catch (err) {
          state.imgTestResult = { ok: false, error: (err && err.message) || t('生图失败', 'Image generation failed') };
        } finally {
          if (state._imgGenTimer) { clearInterval(state._imgGenTimer); state._imgGenTimer = null; }
          var btnNow = document.getElementById('imgGenTestBtn');
          if (btnNow) { btnNow.disabled = false; btnNow.textContent = t('生成测试图', 'Generate'); }
          updateImgResultSlot();
        }
      };
    }

    var wsRunBtn = document.getElementById('wsRunTestBtn');
    if (wsRunBtn) {
      wsRunBtn.onclick = async function () {
        if (wsRunBtn.disabled) return;
        syncActiveMediaEditorToState();
        var act = getActiveMediaConn('webSearch');
        var wsPayload = buildSingleConnPayload('webSearch', act.conn);
        var q = (document.getElementById('wsTestQuery') && document.getElementById('wsTestQuery').value.trim()) || state.wsTestQuery || t('今日 AI 科技新闻', 'today AI technology news');
        state.wsTestQuery = q;
        wsRunBtn.disabled = true;
        wsRunBtn.textContent = t('搜索中...', 'Searching...');
        state.wsTestResult = { loading: true };
        updateWsResultSlot();
        try {
          var res = await api('/media-config/test-web-search', {
            method: 'POST',
            body: JSON.stringify({ connectionId: act.conn.id, query: q, config: wsPayload })
          });
          state.wsTestResult = res;
        } catch (err) {
          state.wsTestResult = { ok: false, error: (err && err.message) || t('搜索失败', 'Search failed') };
        } finally {
          var btnNow = document.getElementById('wsRunTestBtn');
          if (btnNow) { btnNow.disabled = false; btnNow.textContent = t('测试搜索', 'Search'); }
          updateWsResultSlot();
        }
      };
    }

    var saveMedia = document.getElementById('saveMediaBtn');
    if (saveMedia) saveMedia.onclick = async function () {
      var payload = collectMediaPayloadFromDom();
      try {
        var resp = await api('/media-config', { method: 'PUT', body: JSON.stringify(payload) });
        state.mediaConfig = (resp && resp.config && typeof resp.config === 'object') ? resp.config : (resp || payload);
        state.mediaPendingApiKeys = {};
        state.mediaDirty = false;
        toast(t('语音与媒体配置已保存', 'Media settings saved'), 'success');
        render();
      } catch (e) {
        try {
          await api('/tenant-settings', { method: 'PUT', body: JSON.stringify({ mediaConfig: payload }) });
          toast(t('配置已保存', 'Saved'), 'success');
        } catch (err2) {
          toast(err2.message || e.message, 'danger');
        }
      }
    };

    var testBtns = document.querySelectorAll('[data-test-media]');
    for (var i = 0; i < testBtns.length; i++) {
      testBtns[i].onclick = async function () {
        var kind = this.getAttribute('data-test-media');
        var connId = this.getAttribute('data-test-conn-id') || '';
        var btn = this;
        syncActiveMediaEditorToState();
        var act = getActiveMediaConn(kind);
        var connPayload = buildSingleConnPayload(kind, act.conn);
        state.mediaTestResults = state.mediaTestResults || {};
        state.mediaTestResults[kind] = { testing: true };
        var resEl = document.getElementById('mediaTestRes_' + kind);
        if (resEl) { resEl.className = 'inline-test-result badge'; resEl.textContent = t('测试中...', 'Testing...'); }
        btn.disabled = true;
        try {
          var res = await api('/media-config/test', {
            method: 'POST',
            body: JSON.stringify({ kind: kind, service: kind, connectionId: connId || act.conn.id, config: connPayload })
          });
          var ok = Boolean(res && res.ok !== false);
          state.mediaTestResults[kind] = { ok: ok, latencyMs: res && res.latencyMs, error: res && (res.error || res.message) };
          state.mediaConnTestResults = state.mediaConnTestResults || {};
          state.mediaConnTestResults[kind + ':' + (connId || act.conn.id)] = state.mediaTestResults[kind];
        } catch (err) {
          state.mediaTestResults[kind] = { ok: false, error: (err && err.message) || 'Error' };
        } finally {
          btn.disabled = false;
          var r2 = state.mediaTestResults[kind];
          var el2 = document.getElementById('mediaTestRes_' + kind);
          if (el2) {
            if (r2.ok) {
              el2.className = 'inline-test-result badge badge-success';
              el2.textContent = t('连通正常', 'OK') + (r2.latencyMs != null ? (' · ' + r2.latencyMs + 'ms') : '');
            } else {
              el2.className = 'inline-test-result badge badge-danger';
              el2.textContent = t('失败: ', 'Failed: ') + String(r2.error || 'Error').slice(0, 48);
              el2.title = String(r2.error || '');
            }
          }
        }
      };
    }
  }

  /* ========================== 4. CONNECTORS, PLUGINS, SKILLS & AUTOMATIONS ========================== */
  async function loadConnectors() {
    var tasks = [
      api('/connectors').catch(function () { return localApi('/connectors').catch(function () { return { connectors: [] }; }); }),
      api('/connectors/catalog').catch(function () { return localApi('/connectors/catalog').catch(function () { return { catalog: [] }; }); }),
      api('/computers').catch(function () { return api('/boxes').catch(function () { return { computers: [] }; }); }),
      loadPlugins().catch(function () {}),
      loadSkillsAndAutomations().catch(function () {})
    ];
    var res = await Promise.all(tasks);
    state.connectors = res[0].connectors || res[0].items || [];
    var srvCatalog = res[1].catalog || res[1].items || [];
    if (srvCatalog.length > 0) {
      var byId = {};
      BUILTIN_CONNECTOR_CATALOG.forEach(function (c) { byId[c.id] = c; });
      srvCatalog.forEach(function (c) { byId[c.id] = Object.assign({}, byId[c.id] || {}, c); });
      state.connectorCatalog = Object.keys(byId).map(function (k) { return byId[k]; });
    }
    state.computers = res[2].computers || res[2].boxes || [];
    if (typeof res[2].computerControlEnabled === 'boolean') {
      state.computerControlEnabled = res[2].computerControlEnabled;
    } else if (typeof res[2].cuaPluginEnabled === 'boolean') {
      state.computerControlEnabled = res[2].cuaPluginEnabled;
    }
  }

  async function loadPlugins() {
    var res = await Promise.all([
      api('/plugins').catch(function () { return { plugins: [] }; }),
      api('/plugins/marketplace').catch(function () { return { items: [] }; })
    ]);
    state.plugins = (res[0].plugins || []).filter(function (p) { return !isMcpConnectorDuplicate(p.id); });
    state.pluginCatalog = (res[1].items || []).filter(function (p) { return !isMcpConnectorDuplicate(p.id); });
  }

  async function loadSkillsAndAutomations() {
    var res = await Promise.all([
      api('/skills').catch(function () { return { skills: [] }; }),
      api('/automations').catch(function () { return { automations: [] }; }),
      api('/skills/reviews?status=pending').catch(function () { return { reviews: [] }; })
    ]);
    state.skills = res[0].skills || res[0].items || [];
    state.automations = res[1].automations || res[1].items || [];
    state.skillReviews = res[2].reviews || [];
  }

  function renderConnectorsGridHtml() {
    var installedById = {};
    var customInstalled = [];
    (state.connectors || []).forEach(function (c) {
      var key = c.catalogId || c.id;
      installedById[key] = c;
      installedById[c.id] = c;
      var inCatalog = (state.connectorCatalog || []).some(function (cat) { return cat.id === key || cat.id === c.id; });
      if (!inCatalog) customInstalled.push(c);
    });

    var q = (state.connectorSearch || '').trim().toLowerCase();
    var allItems = (state.connectorCatalog || []).concat(customInstalled.map(function (c) {
      return { id: c.id, name: c.name, nameZh: c.name, category: c.category || 'custom', transport: c.kind || 'mcp-http', description: c.url || c.command || 'Custom MCP connector', descriptionZh: c.url || c.command || '自定义 MCP 连接器', tools: c.tools || [] };
    }));

    var filtered = allItems.filter(function (item) {
      if (item.id === 'cua-driver') return false;
      if (state.connectorCategory && state.connectorCategory !== 'all' && (item.category || 'custom') !== state.connectorCategory) return false;
      if (q) {
        var hay = (item.id + ' ' + item.name + ' ' + (item.nameZh || '') + ' ' + (item.description || '')).toLowerCase();
        if (hay.indexOf(q) === -1) return false;
      }
      return true;
    });

    var cardsHtml = filtered.map(function (item) {
      var inst = installedById[item.id];
      var enabled = inst ? Boolean(inst.enabled) : false;
      var disabledTools = (inst && inst.disabledTools) || [];
      var tools = (inst && inst.tools && inst.tools.length > 0) ? inst.tools : (item.tools || []);
      var statusBadge = inst
        ? (inst.status === 'connected' || enabled
            ? '<span class="badge badge-success">' + esc(t('已启用', 'Active')) + '</span>'
            : '<span class="badge">' + esc(t('已安装', 'Installed')) + '</span>')
        : '<span class="badge">' + esc(item.transport || 'mcp') + '</span>';

      var chipsHtml = tools.map(function (tl) {
        var tName = typeof tl === 'string' ? tl : tl.name;
        var isDis = disabledTools.indexOf(tName) >= 0;
        return '<button type="button" class="tool-chip' + (isDis ? ' disabled' : '') + '" data-toggle-tool="' + esc(inst ? inst.id : item.id) + '" data-tool-name="' + esc(tName) + '">' + esc(tName) + '</button>';
      }).join('');

      return (
        '<div class="connector-card">' +
        '<div class="row" style="justify-content:space-between;flex-wrap:nowrap;align-items:flex-start;gap:10px">' +
        '<div class="row" style="gap:10px;min-width:0;flex:1;align-items:flex-start;flex-wrap:nowrap">' +
        renderBrandLogoTile(item.id, item.name, 'sm') +
        '<div style="min-width:0;flex:1">' +
        '<div class="row" style="gap:6px"><strong>' + esc(t(item.nameZh || item.name, item.name)) + '</strong>' + statusBadge + '</div>' +
        '<div style="font-size:12px;color:var(--text-secondary);margin-top:3px">' + esc(t(item.descriptionZh || item.description || '', item.description || '')) + '</div>' +
        '</div>' +
        '</div>' +
        switchHtml('', enabled, 'data-conn-toggle="' + esc(item.id) + '"') +
        '</div>' +
        (chipsHtml ? '<div class="tool-chips">' + chipsHtml + '</div>' : '') +
        '<div class="row" style="margin-top:auto;padding-top:4px;gap:6px">' +
        '<button type="button" class="btn btn-secondary btn-xs" data-conn-test="' + esc(inst ? inst.id : item.id) + '">' + esc(t('测试', 'Test')) + '</button>' +
        '<button type="button" class="btn btn-secondary btn-xs" data-conn-cfg="' + esc(item.id) + '">' + esc(item.authType === 'oauth' || item.kind === 'oauth' ? t('授权', 'Auth') : t('配置', 'Config')) + '</button>' +
        (inst && (item.category === 'custom' || !BUILTIN_CONNECTOR_CATALOG.some(function (b) { return b.id === item.id; }))
          ? '<button type="button" class="btn btn-danger btn-xs" data-conn-del="' + esc(inst.id) + '">' + esc(t('删除', 'Delete')) + '</button>'
          : '') +
        '</div>' +
        '</div>'
      );
    }).join('');

    return cardsHtml || '<div class="card" style="grid-column:1/-1;color:var(--text-muted)">' + esc(t('没有匹配的连接器', 'No matching connectors')) + '</div>';
  }

  function renderPluginsMarketGridHtml() {
    var catalog = (state.pluginCatalog || []).filter(function (p) { return !isMcpConnectorDuplicate(p.id); });
    var q = (state.pluginSearch || '').trim().toLowerCase();
    var filteredMarket = catalog.filter(function (item) {
      if (state.pluginCategory && state.pluginCategory !== 'all' && item.category !== state.pluginCategory) return false;
      if (q) {
        var nm = typeof item.name === 'object' ? (item.name.zh + ' ' + item.name.en) : String(item.name || '');
        var ds = typeof item.description === 'object' ? (item.description.zh + ' ' + item.description.en) : String(item.description || '');
        if ((item.id + ' ' + nm + ' ' + ds).toLowerCase().indexOf(q) === -1) return false;
      }
      return true;
    });

    var marketHtml = filteredMarket.map(function (item) {
      var nm = typeof item.name === 'object' ? t(item.name.zh || item.name.en, item.name.en || item.name.zh) : String(item.name || item.id);
      var ds = typeof item.description === 'object' ? t(item.description.zh || item.description.en, item.description.en || item.description.zh) : String(item.description || '');
      var slotChips = (item.slots || []).map(function (s) { return '<span class="tool-chip">' + esc(s) + '</span>'; }).join('');
      return (
        '<div class="connector-card">' +
        '<div class="row" style="gap:10px;align-items:flex-start;flex-wrap:nowrap">' +
        renderBrandLogoTile(item.id, nm, 'sm') +
        '<div style="min-width:0;flex:1">' +
        '<div class="row" style="gap:6px"><strong>' + esc(nm) + '</strong><span class="badge">' + esc(item.category || 'ui') + '</span>' + (item.installed ? '<span class="badge badge-success">' + esc(t('已安装', 'Installed')) + '</span>' : '') + '</div>' +
        '<div style="font-size:11.5px;color:var(--text-muted);margin-top:2px">v' + esc(item.version || '1.0.0') + ' · ' + esc(item.author || 'RokBot') + '</div>' +
        '</div>' +
        '</div>' +
        '<div style="font-size:12.5px;color:var(--text-secondary)">' + esc(ds) + '</div>' +
        (slotChips ? '<div class="tool-chips">' + slotChips + '</div>' : '') +
        '<div class="row" style="margin-top:auto;padding-top:4px;justify-content:flex-end">' +
        (item.installed
          ? '<span style="font-size:12px;color:var(--text-muted)">' + esc(t('已安装', 'Installed')) + '</span>'
          : '<button type="button" class="btn btn-secondary btn-xs" data-plugin-install="' + esc(item.id) + '">' + esc(t('安装', 'Install')) + '</button>') +
        '</div>' +
        '</div>'
      );
    }).join('');

    return marketHtml || '<div class="card" style="grid-column:1/-1;color:var(--text-muted)">' + esc(t('没有匹配的插件', 'No matching plugins')) + '</div>';
  }

  function renderPluginsInnerHtml() {
    var installed = (state.plugins || []).filter(function (p) { return !isMcpConnectorDuplicate(p.id); });
    var cats = (typeof PLUGIN_CATEGORIES !== 'undefined' && PLUGIN_CATEGORIES) ? PLUGIN_CATEGORIES : [
      { id: 'all', zh: '全部', en: 'All' },
      { id: 'ui', zh: 'UI 槽位与主题', en: 'UI & Themes' },
      { id: 'productivity', zh: '效率工具', en: 'Productivity' },
      { id: 'development', zh: '研发扩展', en: 'Development' },
      { id: 'automation', zh: '自动化', en: 'Automation' },
      { id: 'ai', zh: 'AI 能力', en: 'AI' }
    ];
    var catPills = cats.map(function (c) {
      return '<button type="button" class="pill-btn' + ((state.pluginCategory || 'all') === c.id ? ' active' : '') + '" data-plugin-cat="' + esc(c.id) + '">' + esc(t(c.zh, c.en)) + '</button>';
    }).join('');

    var installedHtml = installed.map(function (p) {
      var caps = (p.capabilities || []).map(function (c) { return '<span class="badge">' + esc(c) + '</span>'; }).join('');
      return (
        '<div class="list-row">' +
        '<div class="row" style="gap:12px;min-width:0;flex:1">' +
        renderBrandLogoTile(p.id, p.name, 'sm') +
        '<div style="min-width:0;flex:1">' +
        '<div class="row" style="gap:6px"><strong>' + esc(p.name) + '</strong><span class="badge">v' + esc(p.version || '1.0.0') + '</span><span class="badge badge-info">' + esc(p.source || 'marketplace') + '</span>' + caps + '</div>' +
        '<div style="font-size:12px;color:var(--text-secondary);margin-top:3px">' + esc(p.description || '') + '</div>' +
        '</div>' +
        '</div>' +
        '<div class="row" style="gap:8px">' +
        switchHtml('', Boolean(p.enabled), 'data-plugin-toggle="' + esc(p.id) + '"') +
        (p.removable !== false ? '<button type="button" class="btn btn-danger btn-sm" data-plugin-uninstall="' + esc(p.id) + '">' + esc(t('卸载', 'Uninstall')) + '</button>' : '') +
        '</div>' +
        '</div>'
      );
    }).join('');

    return (
      '<div data-page="plugins">' +
      '<div class="row" style="justify-content:space-between;margin-bottom:10px">' +
      '<span class="section-title">' + esc(t('已安装插件', 'Installed Plugins')) + '</span>' +
      '<button type="button" class="btn btn-sm" id="installCustomPluginBtn">+ ' + esc(t('导入插件 JSON', 'Import JSON')) + '</button>' +
      '</div>' +
      '<div class="card-flush" style="margin-bottom:18px">' +
      (installedHtml || '<div class="list-row" style="color:var(--text-muted)">' + esc(t('暂无已安装扩展插件', 'No plugins installed yet')) + '</div>') +
      '</div>' +
      '<div class="section-head" style="margin-top:8px"><span class="section-title">' + esc(t('插件市场 (Plugins Marketplace)', 'Plugins Marketplace')) + '</span></div>' +
      '<div class="row" style="margin-bottom:14px;gap:10px">' +
      '<input class="input" id="pluginSearchInput" style="max-width:260px" placeholder="' + esc(t('搜索插件与 UI 扩展...', 'Search plugins...')) + '" value="' + esc(state.pluginSearch || '') + '" />' +
      '<div class="row" style="gap:6px;flex:1">' + catPills + '</div>' +
      '</div>' +
      '<div class="connector-grid" id="pluginsMarketWrap">' + renderPluginsMarketGridHtml() + '</div>' +
      '</div>'
    );
  }

  function renderSkillsAndAutomationsHtml() {
    var skills = state.skills || [];
    var skillReviews = state.skillReviews || [];
    var automations = state.automations || [];

    var skillRows = skills.map(function (s) {
      var scopeBadge = s.agentId
        ? '<span class="badge">' + esc(s.agentId) + '</span>'
        : '<span class="badge badge-info">' + esc(t('全局共享', 'Global')) + '</span>';
      var verBadge = s.version ? '<span class="mono" style="font-size:11px;color:var(--text-muted)">v' + esc(String(s.version)) + '</span>' : '';
      return (
        '<tr>' +
        '<td><div class="row" style="gap:6px;align-items:center;flex-wrap:wrap"><strong>' + esc(s.name || s.id) + '</strong>' + scopeBadge + verBadge + '</div><div class="mono" style="font-size:11px;color:var(--text-muted)">' + esc(s.id) + '</div></td>' +
        '<td style="font-size:12.5px;color:var(--text-secondary)">' + esc(s.description || '-') + '</td>' +
        '<td>' + switchHtml('', s.published !== undefined ? Boolean(s.published) : (s.enabled !== false), 'data-skill-toggle="' + esc(s.id) + '"') + '</td>' +
        '<td class="row" style="gap:6px">' +
        '<button type="button" class="btn btn-secondary btn-xs" data-skill-edit="' + esc(s.id) + '">' + esc(t('编辑', 'Edit')) + '</button>' +
        '<button type="button" class="btn btn-danger btn-xs" data-skill-del="' + esc(s.id) + '">' + esc(t('删除', 'Delete')) + '</button>' +
        '</td>' +
        '</tr>'
      );
    }).join('');

    var reviewRows = skillReviews.map(function (r) {
      var isGlob = Boolean(r.isGlobal || r.scope === 'global');
      var rScopeBadge = isGlob
        ? '<span class="badge badge-warning">' + esc(t('全局共享', 'Global')) + '</span>'
        : '<span class="badge">' + esc(t('Bot 私有', 'Agent')) + '</span>';
      var botLabel = r.agentName || r.agentId || '-';
      return (
        '<tr>' +
        '<td><div class="row" style="gap:6px;align-items:center;flex-wrap:wrap"><strong>' + esc(r.skillName || r.skillId || r.id) + '</strong>' + rScopeBadge + '</div><div class="mono" style="font-size:11px;color:var(--text-muted)">' + esc(r.id) + '</div></td>' +
        '<td style="font-size:12px">' + esc(botLabel) + '</td>' +
        '<td style="font-size:12.5px;color:var(--text-secondary)">' + esc(r.reason || r.description || '-') + '</td>' +
        '<td class="row" style="gap:6px">' +
        '<button type="button" class="btn btn-secondary btn-xs" data-skill-review-diff="' + esc(r.id) + '">' + esc(t('查看差异', 'Diff')) + '</button>' +
        '<button type="button" class="btn btn-xs" data-skill-review-approve="' + esc(r.id) + '">' + esc(t('批准', 'Approve')) + '</button>' +
        '<button type="button" class="btn btn-danger btn-xs" data-skill-review-reject="' + esc(r.id) + '">' + esc(t('拒绝', 'Reject')) + '</button>' +
        '</td>' +
        '</tr>'
      );
    }).join('');

    var autoRows = automations.map(function (a) {
      return (
        '<tr>' +
        '<td><strong>' + esc(a.name || a.title || a.id) + '</strong><div class="mono" style="font-size:11px;color:var(--text-muted)">' + esc(a.agentId || a.agent_id || '-') + '</div></td>' +
        '<td class="mono" style="font-size:12px">' + esc((a.schedule && typeof a.schedule === 'object' ? (a.schedule.cron || a.schedule.rrule || a.schedule.kind) : a.schedule) || a.cron || a.rrule || '-') + '</td>' +
        '<td>' + switchHtml('', Boolean(a.enabled !== false && a.status !== 'paused'), 'data-auto-toggle="' + esc(a.id) + '"') + '</td>' +
        '<td style="font-size:12px">' + esc(a.lastRunAtMs ? fmtTime(a.lastRunAtMs) : '-') + '</td>' +
        '<td class="row" style="gap:6px">' +
        '<button type="button" class="btn btn-secondary btn-xs" data-auto-run="' + esc(a.id) + '">' + esc(t('立即运行', 'Run Now')) + '</button>' +
        '<button type="button" class="btn btn-danger btn-xs" data-auto-del="' + esc(a.id) + '">' + esc(t('删除', 'Delete')) + '</button>' +
        '</td>' +
        '</tr>'
      );
    }).join('');

    return (
      '<div class="card-flush" style="margin-bottom:16px">' +
      '<div class="row" style="padding:12px 16px;border-bottom:1px solid var(--border-subtle);justify-content:space-between">' +
      '<strong style="font-size:14px">' + esc(t('技能库 (Skills)', 'Skills')) + ' <span class="badge">' + skills.length + '</span></strong>' +
      '<button type="button" class="btn btn-sm" id="addSkillBtn">+ ' + esc(t('新建技能', 'New Skill')) + '</button>' +
      '</div>' +
      '<div class="table-wrap"><table><thead><tr><th>' + esc(t('名称 / 范围', 'Name / Scope')) + '</th><th>' + esc(t('描述', 'Description')) + '</th><th>' + esc(t('启用', 'Enabled')) + '</th><th></th></tr></thead><tbody>' +
      (skillRows || '<tr><td colspan="4" style="color:var(--text-muted);text-align:center;padding:20px">' + esc(t('暂无自定义技能', 'No skills configured yet')) + '</td></tr>') +
      '</tbody></table></div>' +
      '</div>' +

      '<div class="card-flush" style="margin-bottom:16px">' +
      '<div class="row" style="padding:12px 16px;border-bottom:1px solid var(--border-subtle);justify-content:space-between">' +
      '<strong style="font-size:14px">' + esc(t('待审技能提案 (Pending Skill Reviews)', 'Pending Skill Reviews')) + ' <span class="badge">' + skillReviews.length + '</span></strong>' +
      '</div>' +
      '<div class="table-wrap"><table><thead><tr><th>' + esc(t('技能 / 范围', 'Skill / Scope')) + '</th><th>' + esc(t('提案 Bot', 'Proposing Bot')) + '</th><th>' + esc(t('原因', 'Reason')) + '</th><th></th></tr></thead><tbody>' +
      (reviewRows || '<tr><td colspan="4" style="color:var(--text-muted);text-align:center;padding:20px">' + esc(t('暂无待审提案', 'No pending skill reviews')) + '</td></tr>') +
      '</tbody></table></div>' +
      '</div>' +

      '<div class="card-flush">' +
      '<div class="row" style="padding:12px 16px;border-bottom:1px solid var(--border-subtle);justify-content:space-between">' +
      '<strong style="font-size:14px">' + esc(t('定时任务 (Automations)', 'Automations')) + ' <span class="badge">' + automations.length + '</span></strong>' +
      '<button type="button" class="btn btn-sm" id="addAutomationBtn">+ ' + esc(t('新建定时任务', 'New Automation')) + '</button>' +
      '</div>' +
      '<div class="table-wrap"><table><thead><tr><th>' + esc(t('任务 / Bot', 'Name / Bot')) + '</th><th>' + esc(t('周期', 'Schedule')) + '</th><th>' + esc(t('启用', 'Enabled')) + '</th><th>' + esc(t('上次执行', 'Last Run')) + '</th><th></th></tr></thead><tbody>' +
      (autoRows || '<tr><td colspan="5" style="color:var(--text-muted);text-align:center;padding:20px">' + esc(t('暂无定时任务', 'No automations configured yet')) + '</td></tr>') +
      '</tbody></table></div>' +
      '</div>'
    );
  }

  function renderConnectorsPage() {
    if (!state.extSubTab) state.extSubTab = 'connectors';
    var installedById = {};
    (state.connectors || []).forEach(function (c) {
      installedById[c.catalogId || c.id] = c;
      installedById[c.id] = c;
    });
    var cuaEnabled = state.computerControlEnabled !== undefined ? Boolean(state.computerControlEnabled) : true;
    var computers = state.computers || [];

    var filterPills = CATEGORY_LABELS.map(function (cat) {
      return '<button type="button" class="pill-btn' + ((state.connectorCategory || 'all') === cat.id ? ' active' : '') + '" data-conn-cat="' + esc(cat.id) + '">' + esc(t(cat.zh, cat.en)) + '</button>';
    }).join('');

    var subTabsHtml =
      '<div class="subtab-bar">' +
      '<button type="button" class="subtab-btn' + (state.extSubTab === 'connectors' ? ' active' : '') + '" data-ext-subtab="connectors">' + esc(t('连接器与 MCP', 'Connectors & MCP')) + '<span class="subtab-count">' + (state.connectors || []).length + '</span></button>' +
      '<button type="button" class="subtab-btn' + (state.extSubTab === 'plugins' ? ' active' : '') + '" data-ext-subtab="plugins">' + esc(t('UI 插件扩展平台', 'Plugins Platform')) + '<span class="subtab-count">' + (state.plugins || []).length + '</span></button>' +
      '<button type="button" class="subtab-btn' + (state.extSubTab === 'skills' ? ' active' : '') + '" data-ext-subtab="skills">' + esc(t('技能与定时任务', 'Skills & Automations')) + '<span class="subtab-count">' + ((state.skills || []).length + (state.automations || []).length) + '</span></button>' +
      '</div>';

    var bodyHtml = '';
    if (state.extSubTab === 'plugins') {
      bodyHtml = renderPluginsInnerHtml();
    } else if (state.extSubTab === 'skills') {
      bodyHtml = renderSkillsAndAutomationsHtml();
    } else {
      bodyHtml =
        '<div class="cua-featured" data-connector="cua-driver">' +
        '<div class="row" style="justify-content:space-between;align-items:flex-start">' +
        '<div class="row" style="gap:14px;align-items:flex-start">' +
        renderBrandLogoTile('cua-driver', 'CUA', 'lg') +
        '<div>' +
        '<div class="row" style="gap:8px">' +
        '<strong style="font-size:16px">' + esc(t('原生电脑控制 (Native CUA)', 'Native Computer Control (CUA)')) + '</strong>' +
        '<span class="badge ' + (cuaEnabled ? 'badge-success' : '') + '">' + esc(cuaEnabled ? t('已启用', 'Enabled') : t('已暂停', 'Paused')) + '</span>' +
        '<span class="badge badge-info">' + computers.length + esc(t(' 台在线桌面', ' Desktop(s)')) + '</span>' +
        '</div>' +
        '<p style="margin:6px 0 10px;font-size:13px;color:var(--text-secondary)">' +
        esc(t('内置原生跨平台桌面控制（非插件），支持 computer_observe / zoom / act（批量动作与 0–999 归一化坐标）、AX 树与急停。', 'Built-in native cross-platform computer control (not a plugin) with computer_observe / zoom / act, AX tree & emergency stop.')) +
        '</p>' +
        '<div class="tool-chips">' +
        ['computer_observe', 'computer_zoom', 'computer_act', 'computer_window', 'computer_displays', 'computer_permissions'].map(function (fn) {
          return '<span class="tool-chip">' + esc(fn) + '</span>';
        }).join('') +
        '</div>' +
        '</div>' +
        '</div>' +
        '<div class="row" style="gap:8px">' +
        switchHtml('cuaDriverSwitch', cuaEnabled) +
        '<button type="button" class="btn btn-secondary btn-xs" id="testCuaBtn">' + esc(t('测试', 'Test')) + '</button>' +
        '</div>' +
        '</div>' +
        '</div>' +

        '<div class="row" style="margin-bottom:14px;gap:10px">' +
        '<input class="input" id="connSearchInput" style="max-width:260px" placeholder="' + esc(t('搜索连接器或工具...', 'Search connectors...')) + '" value="' + esc(state.connectorSearch || '') + '" />' +
        '<div class="row" style="gap:6px;flex:1">' + filterPills + '</div>' +
        '</div>' +

        '<div class="connector-grid" id="connectorsGridWrap">' + renderConnectorsGridHtml() + '</div>';
    }

    return (
      '<section data-page="connectors">' +
      '<div class="page-header">' +
      '<div><h1 class="page-title">' + esc(t('扩展与工具', 'Extensions & Tools')) + '</h1><p class="page-sub">' + esc(t('统一管理外部连接器/MCP、桌面 CUA 驱动、UI 插件扩展平台、技能库与定时任务', 'Manage Connectors/MCP, Desktop CUA, UI Plugins Platform, Skills & Automations')) + '</p></div>' +
      '<div class="row">' +
      '<button type="button" class="btn btn-secondary btn-sm" id="importRokAppBtn">' + esc(t('导入', 'Import')) + '</button>' +
      '<button type="button" class="btn btn-sm" id="addCustomMcpBtn">+ MCP</button>' +
      '</div>' +
      '</div>' +
      subTabsHtml +
      bodyHtml +
      '</section>'
    );
  }

  function renderPluginsPage() {
    return (
      '<section data-page="plugins">' +
      '<div class="page-header">' +
      '<div><h1 class="page-title">' + esc(t('插件扩展平台 (Plugins & UI Slots)', 'Plugins & UI Extensions')) + '</h1><p class="page-sub">' + esc(t('支持声明式 UI 槽位、主题 Token、斜杠命令与自定义插件 JSON 安装', 'Declarative UI slots, theme tokens, slash commands & custom plugin JSON installer')) + '</p></div>' +
      '<div class="row">' +
      '<button type="button" class="btn btn-secondary btn-sm" id="pluginsGoConnectorsBtn">' + esc(t('连接器', 'Connectors')) + '</button>' +
      '</div>' +
      '</div>' +
      renderPluginsInnerHtml() +
      '</section>'
    );
  }

  function bindConnectorGridItemEvents() {
    var toggles = document.querySelectorAll('[data-conn-toggle]');
    for (var tg = 0; tg < toggles.length; tg++) {
      toggles[tg].onchange = async function () {
        var cid = this.getAttribute('data-conn-toggle');
        var enabled = this.checked;
        var cat = (state.connectorCatalog || []).find(function (c) { return c.id === cid; }) || { id: cid, name: cid, kind: 'mcp-http' };
        try {
          await api('/connectors', { method: 'POST', body: JSON.stringify({ id: cid, catalogId: cid, name: cat.name, kind: cat.transport === 'stdio' ? 'mcp-stdio' : (cat.transport || 'mcp-http'), category: cat.category || 'custom', enabled: enabled }) });
          toast((enabled ? t('已启用 ', 'Enabled ') : t('已停用 ', 'Disabled ')) + cat.name, 'success');
          await loadConnectors();
          render();
        } catch (e) {
          this.checked = !enabled;
          toast(e.message, 'danger');
        }
      };
    }
    var tests = document.querySelectorAll('[data-conn-test]');
    for (var ts = 0; ts < tests.length; ts++) {
      tests[ts].onclick = async function () {
        var cid = this.getAttribute('data-conn-test');
        try {
          var r = await api('/connectors/' + encodeURIComponent(cid) + '/test', { method: 'POST', body: '{}' });
          toast((r.ok !== false ? t('连接正常: ', 'Connected: ') : t('连接异常: ', 'Error: ')) + (r.message || r.status || cid), r.ok !== false ? 'success' : 'danger');
          await loadConnectors();
          render();
        } catch (e) { toast(e.message, 'danger'); }
      };
    }
    var cfgs = document.querySelectorAll('[data-conn-cfg]');
    for (var cf = 0; cf < cfgs.length; cf++) {
      cfgs[cf].onclick = function () {
        openConnectorConfigModal(this.getAttribute('data-conn-cfg'));
      };
    }
    var dels = document.querySelectorAll('[data-conn-del]');
    for (var dl = 0; dl < dels.length; dl++) {
      dels[dl].onclick = function () {
        var cid = this.getAttribute('data-conn-del');
        confirmModal({
          title: t('删除连接器', 'Delete Connector'),
          message: t('确定移除连接器「' + cid + '」吗？', 'Remove connector "' + cid + '"?'),
          confirmLabel: t('删除', 'Delete'),
          cancelLabel: t('取消', 'Cancel'),
          danger: true,
          onConfirm: async function () {
            try {
              await api('/connectors/' + encodeURIComponent(cid), { method: 'DELETE' });
              toast(t('连接器已移除', 'Connector deleted'), 'success');
              await loadConnectors();
              render();
            } catch (e) { toast(e.message, 'danger'); }
          }
        });
      };
    }
    var toolBtns = document.querySelectorAll('[data-toggle-tool]');
    for (var tb = 0; tb < toolBtns.length; tb++) {
      toolBtns[tb].onclick = async function () {
        var cid = this.getAttribute('data-toggle-tool');
        var tName = this.getAttribute('data-tool-name');
        var inst = (state.connectors || []).find(function (c) { return c.id === cid || c.catalogId === cid; });
        var curDisabled = (inst && inst.disabledTools) ? inst.disabledTools.slice() : [];
        var idx = curDisabled.indexOf(tName);
        if (idx >= 0) curDisabled.splice(idx, 1); else curDisabled.push(tName);
        try {
          await api('/connectors', { method: 'POST', body: JSON.stringify({ id: cid, catalogId: cid, name: (inst && inst.name) || cid, enabled: true, disabledTools: curDisabled }) });
          await loadConnectors();
          render();
        } catch (e) { toast(e.message, 'danger'); }
      };
    }
  }

  function bindSkillsAndAutomationsEvents() {
    var addSkillBtn = document.getElementById('addSkillBtn');
    if (addSkillBtn) addSkillBtn.onclick = function () {
      var body =
        '<form id="newSkillForm">' +
        '<div class="field-group"><label class="field-label">' + esc(t('技能名称', 'Skill Name')) + '</label><input class="input" id="skName" required /></div>' +
        '<div class="field-group"><label class="field-label">' + esc(t('描述', 'Description')) + '</label><input class="input" id="skDesc" /></div>' +
        '<div class="field-group"><label class="field-label">' + esc(t('指令内容 (Markdown)', 'Instructions (Markdown)')) + '</label><textarea class="textarea" id="skBody" required></textarea></div>' +
        '<div class="row" style="justify-content:flex-end;margin-top:12px"><button type="submit" class="btn">' + esc(t('创建技能', 'Create Skill')) + '</button></div>' +
        '</form>';
      openModal(t('新建技能', 'New Skill'), body, function (close) {
        document.getElementById('newSkillForm').onsubmit = async function (e) {
          e.preventDefault();
          try {
            await api('/skills', {
              method: 'POST',
              body: JSON.stringify({
                name: document.getElementById('skName').value.trim(),
                description: document.getElementById('skDesc').value.trim(),
                content: document.getElementById('skBody').value
              })
            });
            close();
            toast(t('技能已创建', 'Skill created'), 'success');
            await loadSkillsAndAutomations();
            render();
          } catch (err) { toast(err.message, 'danger'); }
        };
      });
    };

    var skTogs = document.querySelectorAll('[data-skill-toggle]');
    for (var i = 0; i < skTogs.length; i++) {
      skTogs[i].onchange = async function () {
        var sid = this.getAttribute('data-skill-toggle');
        var nextChecked = this.checked;
        try {
          await api('/skills/' + encodeURIComponent(sid), { method: 'PATCH', body: JSON.stringify({ published: nextChecked }) });
          toast(nextChecked ? t('技能已启用', 'Skill enabled') : t('技能已停用', 'Skill disabled'), 'success');
        } catch (err) {
          this.checked = !nextChecked;
          toast(err.message, 'danger');
        }
      };
    }

    var skEdits = document.querySelectorAll('[data-skill-edit]');
    for (var se = 0; se < skEdits.length; se++) {
      skEdits[se].onclick = function () {
        var sid = this.getAttribute('data-skill-edit');
        var sk = (state.skills || []).find(function (x) { return x.id === sid; });
        if (!sk) return;
        var scopeLabel = sk.agentId ? sk.agentId : t('全局共享', 'Global');
        var isPub = sk.published !== undefined ? Boolean(sk.published) : (sk.enabled !== false);
        var body =
          '<form id="editSkillForm">' +
          '<div style="margin-bottom:10px;font-size:12px;color:var(--text-secondary)">' + esc(t('范围：', 'Scope: ')) + '<span class="badge' + (sk.agentId ? '' : ' badge-info') + '">' + esc(scopeLabel) + '</span></div>' +
          '<div class="field-group"><label class="field-label">' + esc(t('技能名称', 'Skill Name')) + '</label><input class="input" id="eskName" required /></div>' +
          '<div class="field-group"><label class="field-label">' + esc(t('描述', 'Description')) + '</label><input class="input" id="eskDesc" /></div>' +
          '<div class="field-group"><label class="field-label">' + esc(t('指令内容 (Markdown)', 'Instructions (Markdown)')) + '</label><textarea class="textarea" id="eskBody" style="min-height:180px" required></textarea></div>' +
          '<div class="field-group"><label class="row" style="gap:8px;font-size:12.5px"><input type="checkbox" id="eskPub" ' + (isPub ? 'checked' : '') + ' /><span>' + esc(t('已发布 / 启用', 'Published / Enabled')) + '</span></label></div>' +
          '<div class="row" style="justify-content:flex-end;margin-top:12px"><button type="submit" class="btn">' + esc(t('保存修改', 'Save Changes')) + '</button></div>' +
          '</form>';
        openModal(t('编辑技能', 'Edit Skill') + ': ' + (sk.name || sk.id), body, function (close) {
          document.getElementById('eskName').value = sk.name || '';
          document.getElementById('eskDesc').value = sk.description || '';
          document.getElementById('eskBody').value = sk.content || '';
          document.getElementById('editSkillForm').onsubmit = async function (e) {
            e.preventDefault();
            try {
              await api('/skills/' + encodeURIComponent(sid), {
                method: 'PATCH',
                body: JSON.stringify({
                  name: document.getElementById('eskName').value.trim(),
                  description: document.getElementById('eskDesc').value.trim(),
                  content: document.getElementById('eskBody').value,
                  published: document.getElementById('eskPub').checked
                })
              });
              close();
              toast(t('技能已更新', 'Skill updated'), 'success');
              await loadSkillsAndAutomations();
              render();
            } catch (err) { toast(err.message, 'danger'); }
          };
        });
      };
    }

    var handleReviewDecision = async function (rid, action, closeModalFn) {
      try {
        await api('/skills/reviews/' + encodeURIComponent(rid) + '/' + action, { method: 'POST', body: '{}' });
        if (closeModalFn) closeModalFn();
        toast(action === 'approve' ? t('已批准并应用提案', 'Proposal approved') : t('已拒绝提案', 'Proposal rejected'), 'success');
        await loadSkillsAndAutomations();
        render();
      } catch (err) { toast(err.message, 'danger'); }
    };

    var srDiffs = document.querySelectorAll('[data-skill-review-diff]');
    for (var srd = 0; srd < srDiffs.length; srd++) {
      srDiffs[srd].onclick = function () {
        var rid = this.getAttribute('data-skill-review-diff');
        var rev = (state.skillReviews || []).find(function (x) { return x.id === rid; });
        if (!rev) return;
        var isGlob = Boolean(rev.isGlobal || rev.scope === 'global');
        var scopeWarn = isGlob
          ? '<div style="padding:8px 10px;border-radius:8px;background:rgba(245,158,11,0.12);font-size:12px;margin-bottom:10px">' + esc(t('此提案将直接修改全局共享技能（对所有 Bot 生效），仅管理员可批准。', 'This proposal modifies a global shared skill affecting all bots (admin approval required).')) + '</div>'
          : '';
        var body =
          scopeWarn +
          '<div style="margin-bottom:8px;font-size:12px;color:var(--text-secondary)">' + esc(t('提案原因：', 'Reason: ')) + esc(rev.reason || '-') + '</div>' +
          '<div style="display:grid;grid-template-columns:1fr 1fr;gap:10px">' +
          '<div><div class="field-label">' + esc(t('当前内容', 'Previous Content')) + '</div><pre class="mono" style="white-space:pre-wrap;word-break:break-word;font-size:11.5px;padding:10px;border-radius:8px;border:1px solid var(--border-subtle);max-height:300px;overflow:auto">' + esc(rev.previousContent || '') + '</pre></div>' +
          '<div><div class="field-label">' + esc(t('提案内容', 'Proposed Content')) + '</div><pre class="mono" style="white-space:pre-wrap;word-break:break-word;font-size:11.5px;padding:10px;border-radius:8px;border:1px solid var(--border-subtle);max-height:300px;overflow:auto">' + esc(rev.proposedContent || '') + '</pre></div>' +
          '</div>' +
          '<div class="row" style="justify-content:flex-end;gap:8px;margin-top:14px">' +
          '<button type="button" class="btn btn-danger btn-sm" id="modalSrRejectBtn">' + esc(t('拒绝', 'Reject')) + '</button>' +
          '<button type="button" class="btn btn-sm" id="modalSrApproveBtn">' + esc(t('批准并应用', 'Approve & Apply')) + '</button>' +
          '</div>';
        openModal(t('技能提案差异', 'Skill Review Diff') + ': ' + (rev.skillName || rev.id), body, function (close) {
          var rej = document.getElementById('modalSrRejectBtn');
          if (rej) rej.onclick = function () { handleReviewDecision(rid, 'reject', close); };
          var app = document.getElementById('modalSrApproveBtn');
          if (app) app.onclick = function () { handleReviewDecision(rid, 'approve', close); };
        });
      };
    }

    var srApps = document.querySelectorAll('[data-skill-review-approve]');
    for (var sra = 0; sra < srApps.length; sra++) {
      srApps[sra].onclick = function () {
        var rid = this.getAttribute('data-skill-review-approve');
        handleReviewDecision(rid, 'approve');
      };
    }

    var srRejs = document.querySelectorAll('[data-skill-review-reject]');
    for (var srj = 0; srj < srRejs.length; srj++) {
      srRejs[srj].onclick = function () {
        var rid = this.getAttribute('data-skill-review-reject');
        handleReviewDecision(rid, 'reject');
      };
    }

    var skDels = document.querySelectorAll('[data-skill-del]');
    for (var sd = 0; sd < skDels.length; sd++) {
      skDels[sd].onclick = function () {
        var sid = this.getAttribute('data-skill-del');
        confirmModal({
          title: t('删除技能', 'Delete Skill'),
          message: t('确定删除该技能吗？', 'Delete this skill?'),
          confirmLabel: t('删除', 'Delete'),
          cancelLabel: t('取消', 'Cancel'),
          danger: true,
          onConfirm: async function () {
            try {
              await api('/skills/' + encodeURIComponent(sid), { method: 'DELETE' });
              toast(t('技能已删除', 'Skill deleted'), 'success');
              await loadSkillsAndAutomations();
              render();
            } catch (err) { toast(err.message, 'danger'); }
          }
        });
      };
    }

    var addAutoBtn = document.getElementById('addAutomationBtn');
    if (addAutoBtn) addAutoBtn.onclick = function () {
      var bots = state.bots || [];
      var botOpts = bots.map(function (b) { return '<option value="' + esc(b.id) + '">' + esc(b.name || b.id) + '</option>'; }).join('');
      var body =
        '<form id="newAutoForm">' +
        '<div class="field-group"><label class="field-label">' + esc(t('任务名称', 'Name')) + '</label><input class="input" id="auName" required /></div>' +
        (bots.length > 0 ? '<div class="field-group"><label class="field-label">Bot</label><select class="select" id="auAgent">' + botOpts + '</select></div>' : '<div class="field-group"><label class="field-label">Bot ID</label><input class="input mono" id="auAgent" placeholder="default" required /></div>') +
        '<div class="field-group"><label class="field-label">' + esc(t('Cron 表达式', 'Cron Schedule')) + '</label><input class="input mono" id="auCron" value="0 9 * * *" required /></div>' +
        '<div class="field-group"><label class="field-label">' + esc(t('执行指令 / Prompt', 'Prompt')) + '</label><textarea class="textarea" id="auPrompt" required></textarea></div>' +
        '<div class="row" style="justify-content:flex-end;margin-top:12px"><button type="submit" class="btn">' + esc(t('创建定时任务', 'Create Automation')) + '</button></div>' +
        '</form>';
      openModal(t('新建定时任务', 'New Automation'), body, function (close) {
        document.getElementById('newAutoForm').onsubmit = async function (e) {
          e.preventDefault();
          try {
            await api('/automations', {
              method: 'POST',
              body: JSON.stringify({
                name: document.getElementById('auName').value.trim(),
                agentId: document.getElementById('auAgent').value.trim(),
                cron: document.getElementById('auCron').value.trim(),
                prompt: document.getElementById('auPrompt').value
              })
            });
            close();
            toast(t('定时任务已创建', 'Automation created'), 'success');
            await loadSkillsAndAutomations();
            render();
          } catch (err) { toast(err.message, 'danger'); }
        };
      });
    };

    var auTogs = document.querySelectorAll('[data-auto-toggle]');
    for (var at = 0; at < auTogs.length; at++) {
      auTogs[at].onchange = async function () {
        var aid = this.getAttribute('data-auto-toggle');
        try {
          await api('/automations/' + encodeURIComponent(aid), { method: 'PATCH', body: JSON.stringify({ enabled: this.checked }) });
          toast(this.checked ? t('定时任务已启用', 'Automation enabled') : t('定时任务已暂停', 'Automation paused'), 'success');
        } catch (err) { toast(err.message, 'danger'); }
      };
    }

    var auRuns = document.querySelectorAll('[data-auto-run]');
    for (var ar = 0; ar < auRuns.length; ar++) {
      auRuns[ar].onclick = async function () {
        var aid = this.getAttribute('data-auto-run');
        try {
          await api('/automations/' + encodeURIComponent(aid) + '/run', { method: 'POST', body: '{}' });
          toast(t('已触发执行', 'Automation triggered'), 'success');
          await loadSkillsAndAutomations();
          render();
        } catch (err) { toast(err.message, 'danger'); }
      };
    }

    var auDels = document.querySelectorAll('[data-auto-del]');
    for (var ad = 0; ad < auDels.length; ad++) {
      auDels[ad].onclick = function () {
        var aid = this.getAttribute('data-auto-del');
        confirmModal({
          title: t('删除定时任务', 'Delete Automation'),
          message: t('确定删除该定时任务吗？', 'Delete this automation?'),
          confirmLabel: t('删除', 'Delete'),
          cancelLabel: t('取消', 'Cancel'),
          danger: true,
          onConfirm: async function () {
            try {
              await api('/automations/' + encodeURIComponent(aid), { method: 'DELETE' });
              toast(t('定时任务已删除', 'Automation deleted'), 'success');
              await loadSkillsAndAutomations();
              render();
            } catch (err) { toast(err.message, 'danger'); }
          }
        });
      };
    }
  }

  function bindConnectorEvents() {
    var extTabs = document.querySelectorAll('[data-ext-subtab]');
    for (var et = 0; et < extTabs.length; et++) {
      extTabs[et].onclick = async function () {
        var nextTab = this.getAttribute('data-ext-subtab') || 'connectors';
        state.extSubTab = nextTab;
        if (nextTab === 'plugins' && (!state.pluginCatalog || state.pluginCatalog.length === 0)) {
          await loadPlugins().catch(function () {});
        } else if (nextTab === 'skills') {
          await loadSkillsAndAutomations().catch(function () {});
        }
        render();
      };
    }

    var addMcpBtn = document.getElementById('addCustomMcpBtn');
    if (addMcpBtn) addMcpBtn.onclick = function () { openCustomMcpModal(); };
    var impBtn = document.getElementById('importRokAppBtn');
    if (impBtn) impBtn.onclick = function () { openImportAppModal(); };

    if (state.extSubTab === 'plugins') {
      bindPluginsEvents();
      return;
    }
    if (state.extSubTab === 'skills') {
      bindSkillsAndAutomationsEvents();
      return;
    }

    var searchEl = document.getElementById('connSearchInput');
    if (searchEl) {
      var connComposing = false;
      var updateConnGrid = function () {
        state.connectorSearch = searchEl.value;
        renderPartial('connectorsGridWrap', renderConnectorsGridHtml(), bindConnectorGridItemEvents);
      };
      searchEl.addEventListener('compositionstart', function () { connComposing = true; });
      searchEl.addEventListener('compositionend', function () { connComposing = false; updateConnGrid(); });
      searchEl.oninput = function () {
        if (connComposing) return;
        updateConnGrid();
      };
    }

    var catBtns = document.querySelectorAll('[data-conn-cat]');
    for (var i = 0; i < catBtns.length; i++) {
      catBtns[i].onclick = function () {
        state.connectorCategory = this.getAttribute('data-conn-cat');
        render();
      };
    }

    var cuaSw = document.getElementById('cuaDriverSwitch');
    if (cuaSw) cuaSw.onchange = async function () {
      try {
        await api('/computers/cua/settings', { method: 'PATCH', body: JSON.stringify({ enabled: this.checked }) });
        state.computerControlEnabled = this.checked;
        toast(this.checked ? t('原生电脑控制已启用', 'Computer control enabled') : t('原生电脑控制已暂停', 'Computer control paused'), 'success');
        await loadConnectors();
        render();
      } catch (e) { toast(e.message, 'danger'); }
    };

    var testCua = document.getElementById('testCuaBtn');
    if (testCua) testCua.onclick = async function () {
      try {
        var comps = state.computers || [];
        var target = comps.find(function (c) { return c.connected && c.cuaEnabled; }) || comps[0];
        if (!target) {
          var list = await localApi('/computers');
          toast(t('电脑控制就绪', 'Computer control ready') + ' (' + ((list.computers || []).length) + ' nodes)', 'success');
          return;
        }
        await api('/computers/' + encodeURIComponent(target.id) + '/cua', { method: 'POST', body: JSON.stringify({ action: 'computer_observe' }) });
        toast(t('电脑观测测试成功', 'Computer observe succeeded') + ' (' + target.label + ')', 'success');
      } catch (e) { toast(e.message, 'danger'); }
    };

    bindConnectorGridItemEvents();
  }

  function bindPluginsMarketItemEvents() {
    var instBtns = document.querySelectorAll('[data-plugin-install]');
    for (var j = 0; j < instBtns.length; j++) {
      instBtns[j].onclick = async function () {
        var pid = this.getAttribute('data-plugin-install');
        try {
          await api('/plugins/install', { method: 'POST', body: JSON.stringify({ pluginId: pid }) });
          toast(t('插件已安装: ', 'Installed plugin: ') + pid, 'success');
          await loadPlugins();
          render();
        } catch (err) { toast(err.message, 'danger'); }
      };
    }
  }

  function bindPluginsEvents() {
    var goConnBtn = document.getElementById('pluginsGoConnectorsBtn');
    if (goConnBtn) goConnBtn.onclick = function () {
      state.extSubTab = 'connectors';
      if (typeof navigate === 'function') {
        navigate('connectors');
      } else {
        state.page = 'connectors';
        render();
        if (typeof loadPageData === 'function') loadPageData('connectors');
      }
    };

    var searchEl = document.getElementById('pluginSearchInput');
    if (searchEl) {
      var plugComposing = false;
      var updatePlugGrid = function () {
        state.pluginSearch = searchEl.value;
        renderPartial('pluginsMarketWrap', renderPluginsMarketGridHtml(), bindPluginsMarketItemEvents);
      };
      searchEl.addEventListener('compositionstart', function () { plugComposing = true; });
      searchEl.addEventListener('compositionend', function () { plugComposing = false; updatePlugGrid(); });
      searchEl.oninput = function () {
        if (plugComposing) return;
        updatePlugGrid();
      };
    }

    var catBtns = document.querySelectorAll('[data-plugin-cat]');
    for (var i = 0; i < catBtns.length; i++) {
      catBtns[i].onclick = function () {
        state.pluginCategory = this.getAttribute('data-plugin-cat');
        render();
      };
    }

    bindPluginsMarketItemEvents();

    var togEls = document.querySelectorAll('[data-plugin-toggle]');
    for (var k = 0; k < togEls.length; k++) {
      togEls[k].onchange = async function () {
        var pid = this.getAttribute('data-plugin-toggle');
        try {
          await api('/plugins/toggle', { method: 'POST', body: JSON.stringify({ pluginId: pid, enabled: this.checked }) });
          toast(this.checked ? t('插件已启用', 'Plugin enabled') : t('插件已停用', 'Plugin disabled'), 'success');
          await loadPlugins();
          render();
        } catch (err) { toast(err.message, 'danger'); }
      };
    }

    var uninstBtns = document.querySelectorAll('[data-plugin-uninstall]');
    for (var u = 0; u < uninstBtns.length; u++) {
      uninstBtns[u].onclick = function () {
        var pid = this.getAttribute('data-plugin-uninstall');
        confirmModal({
          title: t('卸载插件', 'Uninstall Plugin'),
          message: t('确定卸载插件「' + pid + '」吗？', 'Uninstall plugin "' + pid + '"?'),
          confirmLabel: t('卸载', 'Uninstall'),
          cancelLabel: t('取消', 'Cancel'),
          danger: true,
          onConfirm: async function () {
            try {
              await api('/plugins/uninstall', { method: 'POST', body: JSON.stringify({ pluginId: pid }) });
              toast(t('插件已卸载', 'Plugin uninstalled'), 'success');
              await loadPlugins();
              render();
            } catch (err) { toast(err.message, 'danger'); }
          }
        });
      };
    }

    var customBtn = document.getElementById('installCustomPluginBtn');
    if (customBtn) customBtn.onclick = function () { openCustomPluginModal(); };
  }

  function openCustomPluginModal() {
    var starter = JSON.stringify({
      id: 'custom-hello-slot',
      name: { zh: '自定义欢迎扩展', en: 'Custom Greeting Plugin' },
      description: { zh: '在聊天顶部展示自定义状态横幅', en: 'Adds a custom banner slot in chat' },
      version: '1.0.0',
      category: 'ui',
      ui: {
        slots: [
          {
            id: 'greeting-badge',
            slot: 'chat.banner',
            title: { zh: '自定义扩展就绪', en: 'Custom Extension Ready' },
            kind: 'badge'
          }
        ]
      }
    }, null, 2);
    var body =
      '<form id="customPluginForm">' +
      '<div class="field-group"><label class="field-label">' + esc(t('选择或粘贴插件 Manifest JSON', 'Upload or paste Plugin Manifest JSON')) + '</label>' +
      '<input type="file" id="cpFilePick" accept=".json,application/json" style="margin-bottom:8px" />' +
      '<textarea class="textarea mono" id="cpJsonText" style="min-height:220px">' + esc(starter) + '</textarea></div>' +
      '<div class="row" style="justify-content:flex-end;margin-top:12px"><button type="submit" class="btn">' + esc(t('安装自定义插件', 'Install Custom Plugin')) + '</button></div>' +
      '</form>';
    openModal(t('安装自定义插件 JSON', 'Install Custom Plugin JSON'), body, function (close) {
      document.getElementById('cpFilePick').onchange = function () {
        var f = this.files && this.files[0];
        if (!f) return;
        var reader = new FileReader();
        reader.onload = function () { document.getElementById('cpJsonText').value = String(reader.result || ''); };
        reader.readAsText(f);
      };
      document.getElementById('customPluginForm').onsubmit = async function (e) {
        e.preventDefault();
        try {
          var parsed = JSON.parse(document.getElementById('cpJsonText').value);
          await api('/plugins/custom', { method: 'POST', body: JSON.stringify({ manifest: parsed }) });
          close();
          toast(t('自定义插件已安装', 'Custom plugin installed'), 'success');
          await loadPlugins();
          render();
        } catch (err) { toast(err.message, 'danger'); }
      };
    });
  }

  function openConnectorConfigModal(cid) {
    var cat = (state.connectorCatalog || []).find(function (c) { return c.id === cid; }) || { id: cid, name: cid, transport: 'http', authType: 'api-key' };
    var inst = (state.connectors || []).find(function (c) { return c.id === cid || c.catalogId === cid; });
    var body =
      '<form id="connCfgForm">' +
      '<div class="field-group"><label class="field-label">' + esc(t('名称', 'Name')) + '</label><input class="input" id="ccName" value="' + esc((inst && inst.name) || cat.name) + '" required /></div>' +
      (cat.transport === 'stdio'
        ? '<div class="field-group"><label class="field-label">' + esc(t('工作目录 / 参数 (JSON 或路径)', 'Root Dir / Path')) + '</label><input class="input mono" id="ccRootDir" value="' + esc((inst && inst.url) || '') + '" placeholder="/workspace" /></div>'
        : '<div class="field-group"><label class="field-label">URL / Endpoint</label><input class="input mono" id="ccUrl" value="' + esc((inst && inst.url) || cat.endpointUrl || '') + '" placeholder="https://mcp.example.com/sse" /></div>') +
      '<div class="field-group"><label class="field-label">' + esc(t('账号标签 / 邮箱 (OAuth 或 PAT)', 'Account Label / Email')) + '</label><input class="input" id="ccAccLabel" placeholder="work@company.com" /></div>' +
      '<div class="field-group"><label class="field-label">' + esc(t('凭据 / Token / API Key', 'Token / API Key')) + '</label><input class="input" id="ccToken" type="password" placeholder="ghp_... / pat_..." /></div>' +
      '<div class="row" style="justify-content:flex-end;margin-top:14px"><button type="submit" class="btn">' + esc(t('保存并启用', 'Save & Enable')) + '</button></div>' +
      '</form>';
    openModal(t('配置连接器: ', 'Configure: ') + cat.name, body, function (close) {
      document.getElementById('connCfgForm').onsubmit = async function (e) {
        e.preventDefault();
        var rootEl = document.getElementById('ccRootDir');
        var urlEl = document.getElementById('ccUrl');
        var token = document.getElementById('ccToken').value.trim();
        var accLabel = document.getElementById('ccAccLabel').value.trim();
        try {
          await api('/connectors', {
            method: 'POST',
            body: JSON.stringify({
              id: cid,
              catalogId: cid,
              name: document.getElementById('ccName').value.trim(),
              kind: cat.transport === 'stdio' ? 'mcp-stdio' : (cat.transport || 'oauth'),
              category: cat.category || 'custom',
              enabled: true,
              url: urlEl ? urlEl.value.trim() : (rootEl ? rootEl.value.trim() : ''),
              config: rootEl ? { rootDir: rootEl.value.trim() } : {}
            })
          });
          if (accLabel || token) {
            await api('/connectors/' + encodeURIComponent(cid) + '/accounts', {
              method: 'POST',
              body: JSON.stringify({ label: accLabel || 'default', token: token || 'demo-oauth-token' })
            }).catch(function () {});
          }
          close();
          toast(t('连接器配置已保存', 'Connector saved'), 'success');
          await loadConnectors();
          render();
        } catch (err) { toast(err.message, 'danger'); }
      };
    });
  }

  function openCustomMcpModal() {
    var body =
      '<form id="customMcpForm">' +
      '<div class="field-group"><label class="field-label">' + esc(t('MCP 服务名称', 'Server Name')) + '</label><input class="input" id="cmName" placeholder="My Internal MCP" required /></div>' +
      '<div class="field-group"><label class="field-label">' + esc(t('传输方式', 'Transport')) + '</label><select class="select" id="cmKind"><option value="mcp-http">HTTP / Streamable HTTP</option><option value="mcp-sse">SSE</option><option value="mcp-stdio">Stdio</option></select></div>' +
      '<div class="field-group"><label class="field-label">' + esc(t('Endpoint URL 或命令', 'URL or Command')) + '</label><input class="input mono" id="cmUrl" placeholder="http://127.0.0.1:8080/mcp" required /></div>' +
      '<div class="field-group"><label class="field-label">Bearer Token (' + esc(t('可选', 'Optional')) + ')</label><input class="input" id="cmToken" type="password" /></div>' +
      '<div class="row" style="justify-content:flex-end;margin-top:14px"><button type="submit" class="btn">' + esc(t('添加服务', 'Add MCP Server')) + '</button></div>' +
      '</form>';
    openModal(t('添加自定义 MCP', 'Add Custom MCP'), body, function (close) {
      document.getElementById('customMcpForm').onsubmit = async function (e) {
        e.preventDefault();
        var name = document.getElementById('cmName').value.trim();
        var kind = document.getElementById('cmKind').value;
        var url = document.getElementById('cmUrl').value.trim();
        var token = document.getElementById('cmToken').value.trim();
        try {
          await api('/connectors', { method: 'POST', body: JSON.stringify({ id: 'mcp-' + Date.now().toString(36), name: name, kind: kind, category: 'custom', url: url, enabled: true, auth: token ? { bearerToken: token } : {} }) });
          close();
          toast(t('自定义 MCP 已添加', 'Custom MCP added'), 'success');
          await loadConnectors();
          render();
        } catch (err) { toast(err.message, 'danger'); }
      };
    });
  }

  function openImportAppModal() {
    var body =
      '<form id="importAppForm">' +
      '<div class="field-group"><label class="field-label">' + esc(t('选择或粘贴 rokbot-app JSON 包', 'Select or paste rokbot-app JSON')) + '</label>' +
      '<input type="file" id="appFilePick" accept=".json,application/json" style="margin-bottom:8px" />' +
      '<textarea class="textarea" id="appJsonText" placeholder="{&quot;id&quot;:&quot;my-app&quot;,&quot;name&quot;:&quot;My App&quot;,&quot;version&quot;:&quot;1.0.0&quot;,&quot;connectors&quot;:[]}"></textarea></div>' +
      '<div class="row" style="justify-content:flex-end;margin-top:12px"><button type="submit" class="btn">' + esc(t('导入应用包', 'Import Package')) + '</button></div>' +
      '</form>';
    openModal(t('导入 rokbot-app', 'Import rokbot-app'), body, function (close) {
      document.getElementById('appFilePick').onchange = function () {
        var f = this.files && this.files[0];
        if (!f) return;
        var reader = new FileReader();
        reader.onload = function () { document.getElementById('appJsonText').value = String(reader.result || ''); };
        reader.readAsText(f);
      };
      document.getElementById('importAppForm').onsubmit = async function (e) {
        e.preventDefault();
        try {
          var parsed = JSON.parse(document.getElementById('appJsonText').value);
          await api('/connectors/import', { method: 'POST', body: JSON.stringify(parsed) });
          close();
          toast(t('rokbot-app 已导入', 'rokbot-app imported'), 'success');
          await loadConnectors();
          render();
        } catch (err) { toast(err.message, 'danger'); }
      };
    });
  }

  /* ========================== 5. GLOBAL WEBHOOKS PAGE ========================== */
  async function loadWebhooks() {
    var res = await Promise.all([
      api('/webhooks').catch(function () { return { webhooks: [] }; }),
      (state.bots && state.bots.length > 0) ? Promise.resolve(null) : api('/agents').catch(function () { return { agents: [] }; })
    ]);
    state.webhooks = res[0].webhooks || [];
    if (res[1] && res[1].agents) state.bots = res[1].agents;
  }

  function renderWebhooksPage() {
    var webhooks = state.webhooks || [];
    var bots = state.bots || [];
    var filterBot = state.webhooksBotFilter || '';
    var pubBase = ((state.sessionMeta && state.sessionMeta.publicUrl) || window.location.origin || '').replace(/\\/+$/, '');

    var filtered = filterBot
      ? webhooks.filter(function (w) { return (w.agent_id || w.agentId || '') === filterBot; })
      : webhooks;

    var botNameMap = {};
    bots.forEach(function (b) { botNameMap[b.id] = b.name || b.id; });

    var rowsHtml = filtered.map(function (w) {
      var aid = w.agent_id || w.agentId || '';
      var inboundUrl = w.inboundUrl || (pubBase + '/webhooks/trigger/' + encodeURIComponent(w.id));
      var targetUrl = w.target_url || w.targetUrl || '';
      return (
        '<tr>' +
        '<td><strong>' + esc(w.name || w.id) + '</strong><div class="mono" style="font-size:11px;color:var(--text-muted)">' + esc(w.id) + '</div></td>' +
        '<td>' + (aid ? ('<span class="badge">' + esc(botNameMap[aid] || aid) + '</span>') : '<span class="badge">' + esc(t('全局', 'Global')) + '</span>') + '</td>' +
        '<td><div class="row" style="gap:6px;flex-wrap:nowrap"><span class="mono" style="font-size:11.5px;max-width:210px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="' + esc(inboundUrl) + '">' + esc(inboundUrl) + '</span><button type="button" class="btn btn-ghost btn-xs" data-copy-wh-url="' + esc(inboundUrl) + '">' + esc(t('复制', 'Copy')) + '</button></div>' +
        (targetUrl ? '<div class="mono" style="font-size:11px;color:var(--text-muted);max-width:240px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + esc(t('出站: ', 'Out: ') + targetUrl) + '</div>' : '') +
        '</td>' +
        '<td>' + switchHtml('', Boolean(w.enabled), 'data-toggle-wh="' + esc(w.id) + '"') + '</td>' +
        '<td style="font-size:12px">' + esc(w.last_status || '-') + '</td>' +
        '<td class="row" style="gap:6px">' +
        '<button type="button" class="btn btn-secondary btn-xs" data-test-wh="' + esc(w.id) + '">' + esc(t('测试', 'Test')) + '</button>' +
        '<button type="button" class="btn btn-secondary btn-xs" data-logs-wh="' + esc(w.id) + '">' + esc(t('日志', 'Logs')) + '</button>' +
        '<button type="button" class="btn btn-danger btn-xs" data-del-wh="' + esc(w.id) + '">' + esc(t('删除', 'Delete')) + '</button>' +
        '</td>' +
        '</tr>'
      );
    }).join('');

    return (
      '<section data-page="webhooks">' +
      '<div class="page-header">' +
      '<div><h1 class="page-title">' + esc(t('全局 Webhooks', 'Global Webhooks')) + '</h1><p class="page-sub">' + esc(t('跨 Bot 管理全部入站触发 URL 与出站回调通知', 'Manage inbound trigger URLs and outbound event deliveries across all Bots')) + '</p></div>' +
      '<div class="row" style="gap:8px">' +
      '<select class="select" id="whBotFilter" style="min-width:170px"><option value="">' + esc(t('全部 Bot', 'All Bots')) + '</option>' +
      bots.map(function (b) { return '<option value="' + esc(b.id) + '"' + (filterBot === b.id ? ' selected' : '') + '>' + esc(b.name || b.id) + '</option>'; }).join('') +
      '</select>' +
      '<button type="button" class="btn btn-sm" id="addGlobalWebhookBtn">+ ' + esc(t('新建 Webhook', 'New Webhook')) + '</button>' +
      '</div>' +
      '</div>' +
      '<div class="card-flush table-wrap"><table><thead><tr>' +
      '<th>' + esc(t('名称', 'Name')) + '</th><th>Bot</th><th>' + esc(t('入站触发 URL / 出站地址', 'Inbound URL / Outbound')) + '</th><th>' + esc(t('启用', 'Enabled')) + '</th><th>' + esc(t('状态', 'Status')) + '</th><th></th>' +
      '</tr></thead><tbody>' +
      (rowsHtml || '<tr><td colspan="6" style="color:var(--text-muted);text-align:center;padding:24px">' + esc(t('暂无 Webhook 记录', 'No webhooks found')) + '</td></tr>') +
      '</tbody></table></div>' +
      '</section>'
    );
  }

  function bindWebhooksEvents() {
    var filterEl = document.getElementById('whBotFilter');
    if (filterEl) filterEl.onchange = function () {
      state.webhooksBotFilter = this.value;
      render();
    };

    var copyBtns = document.querySelectorAll('[data-copy-wh-url]');
    for (var c = 0; c < copyBtns.length; c++) {
      copyBtns[c].onclick = function () {
        copyText(this.getAttribute('data-copy-wh-url'));
      };
    }

    var addBtn = document.getElementById('addGlobalWebhookBtn');
    if (addBtn) addBtn.onclick = function () {
      var bots = state.bots || [];
      var body =
        '<form id="globalWhForm">' +
        '<div class="field-group"><label class="field-label">' + esc(t('绑定 Bot', 'Target Bot')) + '</label><select class="select" id="gwhAgent">' +
        '<option value="">' + esc(t('全局 (不限 Bot)', 'Global (Any Bot)')) + '</option>' +
        bots.map(function (b) { return '<option value="' + esc(b.id) + '">' + esc(b.name || b.id) + '</option>'; }).join('') +
        '</select></div>' +
        '<div class="field-group"><label class="field-label">' + esc(t('名称', 'Name')) + '</label><input class="input" id="gwhName" placeholder="GitHub Deploy Hook" required /></div>' +
        '<div class="field-group"><label class="field-label">' + esc(t('出站 Target URL (可选，留空仅作入站触发)', 'Outbound Target URL (optional)')) + '</label><input class="input mono" id="gwhUrl" placeholder="https://example.com/hooks/rokbot" /></div>' +
        '<div class="row" style="justify-content:flex-end;margin-top:14px"><button type="submit" class="btn">' + esc(t('创建 Webhook', 'Create Webhook')) + '</button></div>' +
        '</form>';
      openModal(t('新建 Webhook', 'New Webhook'), body, function (close) {
        document.getElementById('globalWhForm').onsubmit = async function (e) {
          e.preventDefault();
          try {
            var r = await api('/webhooks', {
              method: 'POST',
              body: JSON.stringify({
                agentId: document.getElementById('gwhAgent').value || null,
                name: document.getElementById('gwhName').value.trim(),
                targetUrl: document.getElementById('gwhUrl').value.trim()
              })
            });
            close();
            openModal(
              t('Webhook 已创建', 'Webhook Created'),
              '<p style="font-size:13px">' + esc(t('请妥善保存签名 Secret：', 'Save your signing secret:')) + '</p><div class="otp-display" style="font-size:14px;letter-spacing:0.04em;width:100%;word-break:break-all">' + esc(r.secret) + '</div>'
            );
            await loadWebhooks();
            render();
          } catch (err) { toast(err.message, 'danger'); }
        };
      });
    };

    var togWh = document.querySelectorAll('[data-toggle-wh]');
    for (var tw = 0; tw < togWh.length; tw++) {
      togWh[tw].onchange = async function () {
        var wid = this.getAttribute('data-toggle-wh');
        try {
          await api('/webhooks/' + encodeURIComponent(wid), { method: 'PATCH', body: JSON.stringify({ enabled: this.checked }) });
          toast(this.checked ? t('Webhook 已启用', 'Webhook enabled') : t('Webhook 已停用', 'Webhook disabled'), 'success');
        } catch (e) { toast(e.message, 'danger'); }
      };
    }

    var testWh = document.querySelectorAll('[data-test-wh]');
    for (var ti = 0; ti < testWh.length; ti++) {
      testWh[ti].onclick = async function () {
        var wid = this.getAttribute('data-test-wh');
        try {
          var r = await api('/webhooks/' + encodeURIComponent(wid) + '/test', { method: 'POST', body: '{}' });
          toast(t('Webhook 测试投递: ', 'Webhook test: ') + (r.ok ? 'OK' : (r.error || 'Done')), r.ok !== false ? 'success' : 'danger');
        } catch (e) { toast(e.message, 'danger'); }
      };
    }

    var logWh = document.querySelectorAll('[data-logs-wh]');
    for (var li = 0; li < logWh.length; li++) {
      logWh[li].onclick = async function () {
        var wid = this.getAttribute('data-logs-wh');
        try {
          var r = await api('/webhooks/' + encodeURIComponent(wid) + '/logs');
          var logs = r.logs || r.deliveries || [];
          var html = logs.length
            ? '<table><thead><tr><th>Time</th><th>Status</th><th>Latency</th></tr></thead><tbody>' + logs.map(function (l) {
                return '<tr><td>' + esc(fmtTime(l.receivedAtMs || l.createdAtMs)) + '</td><td>' + esc(String(l.statusCode || l.status || '-')) + '</td><td>' + esc(String(l.latencyMs || 0)) + 'ms</td></tr>';
              }).join('') + '</tbody></table>'
            : '<div style="color:var(--text-muted)">' + esc(t('暂无投递日志', 'No delivery logs yet')) + '</div>';
          openModal(t('Webhook 投递日志', 'Webhook Delivery Logs'), html);
        } catch (e) { toast(e.message, 'danger'); }
      };
    }

    var delWh = document.querySelectorAll('[data-del-wh]');
    for (var dw = 0; dw < delWh.length; dw++) {
      delWh[dw].onclick = function () {
        var wid = this.getAttribute('data-del-wh');
        confirmModal({
          title: t('删除 Webhook', 'Delete Webhook'),
          message: t('确定删除该 Webhook 吗？删除后入站触发 URL 将立即失效。', 'Delete this webhook? Its inbound trigger URL will stop working immediately.'),
          confirmLabel: t('删除', 'Delete'),
          cancelLabel: t('取消', 'Cancel'),
          danger: true,
          onConfirm: async function () {
            try {
              await api('/webhooks/' + encodeURIComponent(wid), { method: 'DELETE' });
              toast(t('Webhook 已删除', 'Webhook deleted'), 'success');
              await loadWebhooks();
              render();
            } catch (e) { toast(e.message, 'danger'); }
          }
        });
      };
    }
  }

  /* ========================== LONG-TERM MEMORY & EXTERNAL PROVIDERS ========================== */

  async function loadMemory() {
    var r = await api('/memory/config');
    state.memoryData = r || null;
  }

  function renderMemoryPage() {
    var data = state.memoryData || {};
    var cfg = data.config || {
      enabled: true,
      fallbackToChatModel: true,
      extractFromCron: false,
      extractFromGroupChat: true,
      minNewTurns: 3,
      idleSeconds: 90,
      preCompactionFlush: true,
      autoDreamEnabled: true,
      dreamIdleMinutes: 120,
      dreamIntervalHours: 24,
      dreamMinNewItems: 12,
      promptBudgetChars: 4000,
      externalProvider: { provider: 'none', mode: 'recall_only', baseUrl: '', hasApiKey: false, apiKeyMasked: '', namespace: '', timeoutMs: 15000, allowLocalhost: true }
    };
    var ext = cfg.externalProvider || { provider: 'none', mode: 'recall_only', baseUrl: '', hasApiKey: false, apiKeyMasked: '', namespace: '', timeoutMs: 15000, allowLocalhost: true };
    var stats = data.stats || { totalActive: 0, totalArchived: 0, totalSuperseded: 0, agentActive: 0, userActive: 0 };
    var sr = data.scenarioRoute || null;
    var defaultUrls = data.defaultBaseUrls || {
      mem0: 'https://api.mem0.ai',
      supermemory: 'https://api.supermemory.ai',
      honcho: 'https://api.honcho.dev',
      hindsight: 'http://127.0.0.1:8888'
    };
    var testRes = state.memoryTestResult;

    var routeBadge = sr
      ? '<span class="badge badge-ok">' + esc(sr.profileName || sr.profileId) + (sr.model ? ' · ' + esc(sr.model) : '') + '</span>'
      : '<span class="badge badge-muted">' + esc(cfg.fallbackToChatModel !== false ? t('跟随对话模型（回退）', 'Fallback to chat model') : t('未配置记忆模型', 'Not configured')) + '</span>';

    var testBadge = '';
    if (testRes) {
      testBadge = '<div style="margin-top:8px;padding:8px 12px;border-radius:10px;font-size:12.5px;border:1px solid ' +
        (testRes.ok ? 'rgba(16,185,129,0.4)' : 'rgba(239,68,68,0.4)') +
        ';background:' + (testRes.ok ? 'rgba(16,185,129,0.08)' : 'rgba(239,68,68,0.08)') + '">' +
        '<strong>' + esc(testRes.ok ? t('连接成功', 'Connected') : t('连接失败', 'Failed')) + '</strong>' +
        ' · ' + esc(String(testRes.latencyMs || 0)) + 'ms · ' + esc(testRes.detail || '') +
        '</div>';
    }

    var providerHint = '';
    if (ext.provider === 'mem0') providerHint = defaultUrls.mem0;
    else if (ext.provider === 'supermemory') providerHint = defaultUrls.supermemory;
    else if (ext.provider === 'honcho') providerHint = defaultUrls.honcho;
    else if (ext.provider === 'hindsight') providerHint = defaultUrls.hindsight;

    return (
      '<section data-page="memory">' +
      '<div class="page-header">' +
        '<div>' +
          '<h1 class="page-title">' + esc(t('长期记忆与外部提供商', 'Long-Term Memory & Providers')) + '</h1>' +
          '<p class="page-sub">' + esc(t('管理自动记忆提炼、压缩前刷盘、Auto Dream 睡眠整理及可选外部记忆后端（Mem0 / Supermemory / Honcho / Hindsight）', 'Configure automatic memory extraction, pre-compaction flush, Auto Dream consolidation, and pluggable external memory providers.')) + '</p>' +
        '</div>' +
        '<div class="row" style="gap:8px">' +
          '<button type="button" class="btn btn-secondary" id="memDreamRunBtn"' + (state.memoryDreamBusy ? ' disabled' : '') + '>' +
            esc(state.memoryDreamBusy ? t('整理中…', 'Running…') : t('立即整理 (Auto Dream)', 'Run Auto Dream')) +
          '</button>' +
          '<button type="button" class="btn btn-primary" id="memSaveBtn"' + (state.memorySaving ? ' disabled' : '') + '>' +
            esc(state.memorySaving ? t('保存中…', 'Saving…') : t('保存配置', 'Save Config')) +
          '</button>' +
        '</div>' +
      '</div>' +

      '<div class="grid-4" style="margin-bottom:14px">' +
        '<div class="card"><div class="kpi-label">' + esc(t('活跃记忆条目', 'Active Memories')) + '</div><div class="kpi-value">' + esc(String(stats.totalActive || 0)) + '</div><div class="kpi-sub">Bot ' + esc(String(stats.agentActive || 0)) + ' · ' + esc(t('共享', 'Shared')) + ' ' + esc(String(stats.userActive || 0)) + '</div></div>' +
        '<div class="card"><div class="kpi-label">' + esc(t('已替代 (Superseded)', 'Superseded')) + '</div><div class="kpi-value">' + esc(String(stats.totalSuperseded || 0)) + '</div><div class="kpi-sub">' + esc(t('软失效可溯源', 'Soft-replaced')) + '</div></div>' +
        '<div class="card"><div class="kpi-label">' + esc(t('已归档 (Archived)', 'Archived')) + '</div><div class="kpi-value">' + esc(String(stats.totalArchived || 0)) + '</div><div class="kpi-sub">' + esc(t('RecallMemory 可查', 'Searchable')) + '</div></div>' +
        '<div class="card"><div class="kpi-label">' + esc(t('记忆提炼模型路由', 'Extraction Model')) + '</div><div style="margin-top:6px">' + routeBadge + '</div><div class="kpi-sub" style="margin-top:6px"><a href="#models/scenarios" style="color:var(--accent);text-decoration:none">' + esc(t('前往场景路由配置 →', 'Configure scenario route →')) + '</a></div></div>' +
      '</div>' +

      '<div class="card" style="margin-bottom:14px">' +
        '<div class="card-title">' + esc(t('自动提炼与生命周期 (Memory v2)', 'Automatic Extraction & Lifecycle')) + '</div>' +
        '<div class="grid-2" style="gap:12px;margin-top:10px">' +
          '<label class="row" style="gap:8px;cursor:pointer"><input type="checkbox" id="memEnabled"' + (cfg.enabled !== false ? ' checked' : '') + ' /><span>' + esc(t('启用自动记忆提炼', 'Enable automatic memory extraction')) + '</span></label>' +
          '<label class="row" style="gap:8px;cursor:pointer"><input type="checkbox" id="memFallbackChat"' + (cfg.fallbackToChatModel !== false ? ' checked' : '') + ' /><span>' + esc(t('未指定记忆模型时回退到对话模型', 'Fallback to Bot chat model when no memory route is set')) + '</span></label>' +
          '<label class="row" style="gap:8px;cursor:pointer"><input type="checkbox" id="memPreCompaction"' + (cfg.preCompactionFlush !== false ? ' checked' : '') + ' /><span>' + esc(t('压缩上下文前强制刷盘 (Pre-Compaction Flush)', 'Pre-compaction memory flush')) + '</span></label>' +
          '<label class="row" style="gap:8px;cursor:pointer"><input type="checkbox" id="memAutoDream"' + (cfg.autoDreamEnabled !== false ? ' checked' : '') + ' /><span>' + esc(t('启用空闲睡眠整理 (Auto Dream)', 'Enable Auto Dream sleep-time consolidation')) + '</span></label>' +
          '<label class="row" style="gap:8px;cursor:pointer"><input type="checkbox" id="memFromCron"' + (cfg.extractFromCron ? ' checked' : '') + ' /><span>' + esc(t('从定时任务巡检中提炼（默认关闭防噪声）', 'Extract from cron automation turns')) + '</span></label>' +
          '<label class="row" style="gap:8px;cursor:pointer"><input type="checkbox" id="memFromGroup"' + (cfg.extractFromGroupChat !== false ? ' checked' : '') + ' /><span>' + esc(t('从群聊对话中提炼', 'Extract from group chat turns')) + '</span></label>' +
        '</div>' +
        '<div class="grid-3" style="gap:12px;margin-top:14px">' +
          '<div class="field-group"><label class="field-label">' + esc(t('增量提炼最少轮数', 'Min new turns')) + '</label><input class="input" id="memMinTurns" type="number" min="1" max="20" value="' + esc(String(cfg.minNewTurns || 3)) + '" /></div>' +
          '<div class="field-group"><label class="field-label">' + esc(t('提炼空闲防抖 (秒)', 'Idle debounce (s)')) + '</label><input class="input" id="memIdleSeconds" type="number" min="10" max="3600" value="' + esc(String(cfg.idleSeconds || 90)) + '" /></div>' +
          '<div class="field-group"><label class="field-label">' + esc(t('工作记忆注入预算 (字符)', 'Prompt budget (chars)')) + '</label><input class="input" id="memBudgetChars" type="number" min="500" max="16000" value="' + esc(String(cfg.promptBudgetChars || 4000)) + '" /></div>' +
          '<div class="field-group"><label class="field-label">' + esc(t('Dream 空闲阈值 (分钟)', 'Dream idle (min)')) + '</label><input class="input" id="memDreamIdleMin" type="number" min="5" max="1440" value="' + esc(String(cfg.dreamIdleMinutes || 120)) + '" /></div>' +
          '<div class="field-group"><label class="field-label">' + esc(t('Dream 间隔周期 (小时)', 'Dream interval (h)')) + '</label><input class="input" id="memDreamIntervalH" type="number" min="1" max="168" value="' + esc(String(cfg.dreamIntervalHours || 24)) + '" /></div>' +
          '<div class="field-group"><label class="field-label">' + esc(t('Dream 触发新增条数', 'Dream min new items')) + '</label><input class="input" id="memDreamMinItems" type="number" min="2" max="200" value="' + esc(String(cfg.dreamMinNewItems || 12)) + '" /></div>' +
        '</div>' +
      '</div>' +

      '<div class="card">' +
        '<div class="row" style="justify-content:space-between;align-items:center;margin-bottom:10px">' +
          '<div>' +
            '<div class="card-title">' + esc(t('可插拔外部记忆提供商 (External Memory Provider)', 'External Memory Provider')) + '</div>' +
            '<div style="font-size:12.5px;color:var(--text-secondary)">' + esc(t('默认使用内置 SQLite + FTS5 零依赖引擎；按需外接自托管或云端 Mem0 / Supermemory / Honcho / Hindsight。API Key 服务端 AES-256-GCM 加密存储。', 'Built-in SQLite + FTS5 works out of the box. Optionally connect Mem0, Supermemory, Honcho, or Hindsight. API keys are encrypted at rest.')) + '</div>' +
          '</div>' +
          '<button type="button" class="btn btn-secondary btn-sm" id="memTestProviderBtn">' + esc(t('测试连接', 'Test Connection')) + '</button>' +
        '</div>' +
        '<div class="grid-2" style="gap:12px">' +
          '<div class="field-group"><label class="field-label">' + esc(t('提供商类型', 'Provider')) + '</label>' +
            '<select class="select" id="memExtProvider">' +
              '<option value="none"' + (ext.provider === 'none' ? ' selected' : '') + '>' + esc(t('仅使用内置 SQLite（禁用外部）', 'None (Built-in SQLite only)')) + '</option>' +
              '<option value="mem0"' + (ext.provider === 'mem0' ? ' selected' : '') + '>Mem0</option>' +
              '<option value="supermemory"' + (ext.provider === 'supermemory' ? ' selected' : '') + '>Supermemory</option>' +
              '<option value="honcho"' + (ext.provider === 'honcho' ? ' selected' : '') + '>Honcho</option>' +
              '<option value="hindsight"' + (ext.provider === 'hindsight' ? ' selected' : '') + '>Hindsight</option>' +
            '</select>' +
          '</div>' +
          '<div class="field-group"><label class="field-label">' + esc(t('同步模式', 'Mode')) + '</label>' +
            '<select class="select" id="memExtMode">' +
              '<option value="recall_only"' + (ext.mode === 'recall_only' ? ' selected' : '') + '>' + esc(t('仅召回（只读，Recall only）', 'Recall only (read-only)')) + '</option>' +
              '<option value="recall_and_write"' + (ext.mode === 'recall_and_write' ? ' selected' : '') + '>' + esc(t('召回并同步写入（Recall & Write）', 'Recall and write')) + '</option>' +
            '</select>' +
          '</div>' +
          '<div class="field-group"><label class="field-label">' + esc(t('Base URL（留空使用官方默认地址）', 'Base URL (optional)')) + '</label>' +
            '<input class="input mono" id="memExtBaseUrl" value="' + esc(ext.baseUrl || '') + '" placeholder="' + esc(providerHint || 'https://api.mem0.ai') + '" />' +
          '</div>' +
          '<div class="field-group"><label class="field-label">' + esc(t('命名空间 / Workspace / Bank（可选）', 'Namespace / Workspace / Bank')) + '</label>' +
            '<input class="input mono" id="memExtNamespace" value="' + esc(ext.namespace || '') + '" placeholder="rokbot" />' +
          '</div>' +
          '<div class="field-group"><label class="field-label">' + esc(t('API Key（留空保持已存密钥）', 'API Key (leave blank to keep)')) + (ext.hasApiKey ? ' <span class="badge badge-ok" style="margin-left:4px">' + esc(ext.apiKeyMasked || t('已保存', 'Saved')) + '</span>' : '') + '</label>' +
            '<div class="row" style="gap:6px"><input class="input mono" id="memExtApiKey" type="password" placeholder="' + esc(ext.hasApiKey ? t('••••••••（已加密保存）', '•••••••• (encrypted)') : t('输入 API Key', 'Enter API Key')) + '" />' +
            (ext.hasApiKey ? '<label class="row" style="gap:4px;white-space:nowrap;font-size:12px"><input type="checkbox" id="memExtClearKey" />' + esc(t('清除', 'Clear')) + '</label>' : '') +
            '</div>' +
          '</div>' +
          '<div class="field-group"><label class="field-label">' + esc(t('超时时间 (ms)', 'Timeout (ms)')) + '</label>' +
            '<input class="input" id="memExtTimeout" type="number" min="2000" max="30000" value="' + esc(String(ext.timeoutMs || 15000)) + '" />' +
          '</div>' +
        '</div>' +
        '<div style="margin-top:10px">' +
          '<label class="row" style="gap:8px;cursor:pointer"><input type="checkbox" id="memExtAllowLocal"' + (ext.allowLocalhost !== false ? ' checked' : '') + ' /><span>' + esc(t('允许访问本机 / 自托管地址（如 127.0.0.1:8888；仍屏蔽云元数据地址）', 'Allow localhost / self-hosted endpoints (cloud metadata IPs remain blocked)')) + '</span></label>' +
        '</div>' +
        testBadge +
      '</div>' +
      '</section>'
    );
  }

  function readMemoryFormPayload() {
    var apiKeyEl = document.getElementById('memExtApiKey');
    var clearKeyEl = document.getElementById('memExtClearKey');
    return {
      enabled: Boolean((document.getElementById('memEnabled') || {}).checked),
      fallbackToChatModel: Boolean((document.getElementById('memFallbackChat') || {}).checked),
      preCompactionFlush: Boolean((document.getElementById('memPreCompaction') || {}).checked),
      autoDreamEnabled: Boolean((document.getElementById('memAutoDream') || {}).checked),
      extractFromCron: Boolean((document.getElementById('memFromCron') || {}).checked),
      extractFromGroupChat: Boolean((document.getElementById('memFromGroup') || {}).checked),
      minNewTurns: Number((document.getElementById('memMinTurns') || {}).value || 3),
      idleSeconds: Number((document.getElementById('memIdleSeconds') || {}).value || 90),
      promptBudgetChars: Number((document.getElementById('memBudgetChars') || {}).value || 4000),
      dreamIdleMinutes: Number((document.getElementById('memDreamIdleMin') || {}).value || 120),
      dreamIntervalHours: Number((document.getElementById('memDreamIntervalH') || {}).value || 24),
      dreamMinNewItems: Number((document.getElementById('memDreamMinItems') || {}).value || 12),
      externalProvider: {
        provider: (document.getElementById('memExtProvider') || {}).value || 'none',
        mode: (document.getElementById('memExtMode') || {}).value || 'recall_only',
        baseUrl: ((document.getElementById('memExtBaseUrl') || {}).value || '').trim(),
        namespace: ((document.getElementById('memExtNamespace') || {}).value || '').trim(),
        timeoutMs: Number((document.getElementById('memExtTimeout') || {}).value || 15000),
        allowLocalhost: Boolean((document.getElementById('memExtAllowLocal') || {}).checked),
        apiKey: apiKeyEl ? apiKeyEl.value : '',
        clearApiKey: Boolean(clearKeyEl && clearKeyEl.checked)
      }
    };
  }

  function bindMemoryEvents() {
    var providerSel = document.getElementById('memExtProvider');
    var baseUrlInput = document.getElementById('memExtBaseUrl');
    if (providerSel && baseUrlInput) {
      providerSel.onchange = function () {
        var defaultUrls = (state.memoryData && state.memoryData.defaultBaseUrls) || {
          mem0: 'https://api.mem0.ai',
          supermemory: 'https://api.supermemory.ai',
          honcho: 'https://api.honcho.dev',
          hindsight: 'http://127.0.0.1:8888'
        };
        var p = providerSel.value || 'none';
        baseUrlInput.placeholder = p === 'none' ? '' : (defaultUrls[p] || '');
      };
    }

    var saveBtn = document.getElementById('memSaveBtn');
    if (saveBtn) {
      saveBtn.onclick = async function () {
        state.memorySaving = true;
        render();
        try {
          var payload = readMemoryFormPayload();
          var r = await api('/memory/config', { method: 'PUT', body: JSON.stringify(payload) });
          state.memoryData = Object.assign({}, state.memoryData || {}, { config: r.config, stats: r.stats });
          toast(t('长期记忆配置已保存', 'Memory settings saved'), 'success');
        } catch (e) {
          toast((e && e.message) || t('保存失败', 'Save failed'), 'danger');
        } finally {
          state.memorySaving = false;
          render();
        }
      };
    }

    var testBtn = document.getElementById('memTestProviderBtn');
    if (testBtn) {
      testBtn.onclick = async function () {
        try {
          var payload = readMemoryFormPayload();
          var res = await api('/memory/provider/test', {
            method: 'POST',
            body: JSON.stringify(payload.externalProvider)
          });
          state.memoryTestResult = res;
          toast(res.ok ? t('外部记忆服务连接成功', 'External provider connected') : (res.detail || t('连接失败', 'Connection failed')), res.ok ? 'success' : 'danger');
        } catch (e) {
          state.memoryTestResult = { ok: false, latencyMs: 0, detail: (e && e.message) || 'Test failed' };
          toast((e && e.message) || t('测试失败', 'Test failed'), 'danger');
        }
        render();
      };
    }

    var dreamBtn = document.getElementById('memDreamRunBtn');
    if (dreamBtn) {
      dreamBtn.onclick = async function () {
        state.memoryDreamBusy = true;
        render();
        try {
          var res = await api('/memory/dream', { method: 'POST', body: JSON.stringify({ force: true }) });
          if (state.memoryData && res.stats) state.memoryData.stats = res.stats;
          toast(t('Auto Dream 完成：扫描 ' + (res.scannedAgents || 0) + ' 个 Bot，合并 ' + (res.merged || 0) + '，替代 ' + (res.superseded || 0) + '，归档 ' + (res.archived || 0), 'Auto Dream done: scanned ' + (res.scannedAgents || 0) + ', merged ' + (res.merged || 0) + ', superseded ' + (res.superseded || 0) + ', archived ' + (res.archived || 0)), 'success');
        } catch (e) {
          toast((e && e.message) || t('整理失败', 'Dream failed'), 'danger');
        } finally {
          state.memoryDreamBusy = false;
          render();
        }
      };
    }
  }
`;
