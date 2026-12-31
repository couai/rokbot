export const ADMIN_UI_PRIMARY_USAGE_JS = `
  /* ========================== 2. USAGE REPORT PAGE ========================== */
  function ensureUsageState() {
    if (!state.usageRange) state.usageRange = '7d';
    if (!state.usageFilters) state.usageFilters = { agentId: '', model: '', providerId: '', kind: '', role: '', status: '' };
    if (state.usageOffset == null) state.usageOffset = 0;
    if (!state.usageLimit) state.usageLimit = 25;
  }

  function adminKindLabel(kind) {
    var k = String(kind || 'chat').toLowerCase();
    var map = {
      chat: ['主线程对话', 'Main Chat'],
      subagent: ['工作子线程', 'Workers'],
      worker: ['工作子线程', 'Workers'],
      decision: ['智能决策', 'Decision'],
      classifier: ['智能决策', 'Decision'],
      routing: ['智能决策', 'Decision'],
      sidecar: ['旁路快回复', 'Quick Sidecar'],
      compaction: ['压缩摘要', 'Compaction'],
      compact: ['压缩摘要', 'Compaction'],
      summary: ['压缩摘要', 'Compaction'],
      memory: ['记忆', 'Memory'],
      voice: ['语音', 'Voice'],
      'voice-call': ['语音', 'Voice'],
      review: ['自动审查', 'Auto Review'],
      suggestions: ['输入建议', 'Suggestions'],
      proactive: ['主动互动', 'Proactive'],
      automation: ['例行任务', 'Routine'],
      title: ['标题', 'Title']
    };
    var hit = map[k];
    return hit ? t(hit[0], hit[1]) : (kind || t('其他', 'Other'));
  }

  async function loadUsage() {
    ensureUsageState();
    var f = state.usageFilters;
    var tz = '';
    try { tz = Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch (e) {}
    var qs = 'range=' + encodeURIComponent(state.usageRange) +
      '&offset=' + encodeURIComponent(String(state.usageOffset || 0)) +
      '&limit=' + encodeURIComponent(String(state.usageLimit || 25));
    if (tz) qs += '&timeZone=' + encodeURIComponent(tz);
    if (f.agentId) qs += '&agentId=' + encodeURIComponent(f.agentId);
    if (f.model) qs += '&model=' + encodeURIComponent(f.model);
    if (f.providerId) qs += '&providerId=' + encodeURIComponent(f.providerId);
    if (f.kind) qs += '&kind=' + encodeURIComponent(f.kind);
    if (f.role) qs += '&role=' + encodeURIComponent(f.role);
    if (f.status) qs += '&status=' + encodeURIComponent(f.status);

    state._usageReqSeq = (state._usageReqSeq || 0) + 1;
    var reqSeq = state._usageReqSeq;

    var res = await Promise.all([
      api('/usage/report?' + qs).catch(function () { return null; }),
      (state.bots && state.bots.length > 0) ? Promise.resolve(null) : api('/agents').catch(function () { return { agents: [] }; }),
      state.modelResp ? Promise.resolve(null) : api('/model').catch(function () { return null; })
    ]);
    if (reqSeq !== state._usageReqSeq) return;
    state.usageReport = res[0] || { items: [], total: 0, summary: {}, buckets: [], byModel: [], facets: {} };
    if (res[1] && res[1].agents) state.bots = res[1].agents;
    if (res[2]) state.modelResp = res[2];
  }

  function renderUsagePage() {
    ensureUsageState();
    var rep = state.usageReport || {};
    var sum = rep.summary || rep.totals || {};
    var items = rep.items || rep.rows || [];
    var totalRows = Number(rep.total != null ? rep.total : items.length);
    var offset = Number(state.usageOffset || 0);
    var limit = Number(state.usageLimit || 25);
    var totalTokens = Number(sum.totalTokens != null ? sum.totalTokens : (Number(sum.input || sum.inputTokens || 0) + Number(sum.output || sum.outputTokens || 0)));
    var inputTok = Number(sum.inputTokens != null ? sum.inputTokens : (sum.input || 0));
    var cachedTok = Number(sum.cachedTokens != null ? sum.cachedTokens : (sum.cached || 0));
    var reqCount = Number(sum.requests != null ? sum.requests : totalRows);
    var cacheRate = sum.cacheHitRate != null
      ? Math.round(Number(sum.cacheHitRate) * (Number(sum.cacheHitRate) <= 1 ? 100 : 1))
      : (inputTok > 0 ? Math.round((cachedTok / inputTok) * 100) : 0);
    var avgDur = Number(sum.avgDurationMs != null ? sum.avgDurationMs : (sum.averageDurationMs || 0));
    var fmtCostUsd = function (v) {
      if (v == null || !Number.isFinite(Number(v))) return '—';
      var n = Number(v);
      if (n === 0) return '$0.00';
      if (n < 0.0001) return '<$0.0001';
      if (n < 0.01) return '$' + n.toFixed(4);
      if (n < 1) return '$' + n.toFixed(3);
      return '$' + n.toFixed(2);
    };
    var totalCost = sum.cost != null ? Number(sum.cost) : null;
    var costRecorded = Number(sum.costRecorded || 0);
    var costSub = costRecorded > 0
      ? (reqCount > 0 ? (Math.round((costRecorded / reqCount) * 100) + '% ' + t('已计价', 'priced')) : t('参考价估算', 'est.'))
      : t('未匹配价格', 'unpriced');

    var fmtTokenShort = function (n) {
      var v = Number(n || 0);
      if (!isFinite(v) || v <= 0) return '0';
      var abs = Math.abs(v);
      if (abs < 1000) return String(Math.round(v));
      if (abs >= 999500000) {
        var b = v / 1000000000;
        return (b >= 10 ? String(Math.round(b)) : b.toFixed(1).replace(/\\.0$/, '')) + 'B';
      }
      if (abs >= 999500) {
        var m = v / 1000000;
        return (m >= 10 ? String(Math.round(m)) : m.toFixed(1).replace(/\\.0$/, '')) + 'M';
      }
      var k = v / 1000;
      return (k >= 100 ? String(Math.round(k)) : k.toFixed(1).replace(/\\.0$/, '')) + 'K';
    };
    var fmtCacheHit = function (rate, cached, input) {
      var r = (rate != null && isFinite(Number(rate)) && Number(rate) >= 0)
        ? Math.min(1, Number(rate))
        : (Number(input || 0) > 0 ? Math.min(1, Math.max(0, Number(cached || 0) / Number(input))) : null);
      if (r == null) return '—';
      var pct = r * 100;
      if (pct <= 0) return '0%';
      if (pct < 1) return pct.toFixed(1) + '%';
      return Math.round(pct) + '%';
    };
    var fmtTtft = function (ms) {
      if (ms == null || !isFinite(Number(ms)) || Number(ms) < 0) return '—';
      var n = Number(ms);
      if (n < 1000) return Math.round(n) + 'ms';
      return (n / 1000).toFixed(n >= 10000 ? 1 : 2).replace(/\\.?0+$/, '') + 's';
    };
    var fmtSpeedTps = function (item) {
      var hasServerTps = item.outputTokensPerSec !== undefined;
      var tps = (item.outputTokensPerSec != null && isFinite(Number(item.outputTokensPerSec)) && Number(item.outputTokensPerSec) > 0)
        ? Number(item.outputTokensPerSec)
        : null;
      if (tps == null && !hasServerTps) {
        var outTok = Number(item.output || item.outputTokens || 0);
        var reasonTok = Number(item.reasoning || item.reasoningTokens || 0);
        var visibleOut = Math.max(0, (isFinite(outTok) ? outTok : 0) - (isFinite(reasonTok) && reasonTok > 0 ? reasonTok : 0));
        var genMs = (item.generationMs != null && isFinite(Number(item.generationMs)) && Number(item.generationMs) > 0)
          ? Number(item.generationMs)
          : null;
        var durMs = (item.durationMs != null && isFinite(Number(item.durationMs)) && Number(item.durationMs) > 0)
          ? Number(item.durationMs)
          : null;
        var minValidGenMs = durMs != null ? Math.max(50, 0.05 * durMs) : 50;
        var effMs = (genMs != null && genMs >= minValidGenMs) ? genMs : durMs;
        if (visibleOut > 0 && effMs != null && effMs > 0) {
          tps = Math.round((visibleOut / (effMs / 1000)) * 10) / 10;
        }
      }
      if (tps == null || !isFinite(tps) || tps <= 0) return '—';
      return (tps >= 100 ? Math.round(tps) : tps.toFixed(1)) + ' tok/s';
    };

    var facets = rep.facets || rep.filterOptions || rep.options || {};
    var botOpts = (state.bots || []).map(function (b) { return { id: b.id, label: b.name || b.id }; });
    var botSeen = {};
    botOpts.forEach(function (b) { botSeen[b.id] = true; });
    (facets.bots || facets.agent || []).forEach(function (b) {
      var id = typeof b === 'string' ? b : (b && (b.key || b.id || b.value));
      if (!id || id === '(none)' || botSeen[id]) return;
      botSeen[id] = true;
      botOpts.push({ id: id, label: (typeof b === 'object' && b && b.label) ? b.label : id });
    });
    var modelSet = {};
    (facets.models || facets.model || []).forEach(function (m) {
      var v = typeof m === 'string' ? m : (m && (m.key || m.id || m.value || m.label));
      if (v && v !== '(none)') modelSet[v] = true;
    });
    ((state.modelResp && state.modelResp.config && state.modelResp.config.profiles) || []).forEach(function (p) { if (p && p.model) modelSet[p.model] = true; });
    items.forEach(function (it) { if (it && it.model) modelSet[it.model] = true; });
    var provSet = {};
    (facets.providers || facets.provider || []).forEach(function (p) {
      var v = typeof p === 'string' ? p : (p && (p.key || p.id || p.value));
      if (v && v !== '(none)') provSet[v] = (typeof p === 'object' && p && p.label) ? p.label : v;
    });
    ((state.modelResp && state.modelResp.config && state.modelResp.config.providers) || []).forEach(function (p) { if (p && p.id) provSet[p.id] = p.name || p.id; });
    items.forEach(function (it) { if (it && it.providerId && !provSet[it.providerId]) provSet[it.providerId] = it.providerId; });

    var f = state.usageFilters;
    var rangePills = [
      { id: 'today', zh: '今天', en: 'Today' },
      { id: '7d', zh: '近 7 天', en: '7 Days' },
      { id: '30d', zh: '近 30 天', en: '30 Days' },
      { id: 'all', zh: '全部', en: 'All' }
    ].map(function (rp) {
      return '<button type="button" class="pill-btn' + (state.usageRange === rp.id ? ' active' : '') + '" data-usage-range="' + rp.id + '">' + esc(t(rp.zh, rp.en)) + '</button>';
    }).join('');

    var chartObj = {
      tokenUsage: {
        hourlyBuckets: rep.hourlyBuckets || rep.buckets || [],
        dailyBuckets: rep.dailyBuckets || rep.buckets || []
      },
      buckets: rep.buckets || []
    };
    var byModel = rep.byModel || rep.models || (rep.dimensions && rep.dimensions.model) || [];
    var csvTz = '';
    try { csvTz = Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch (e) {}
    var csvUrl = '/admin/api/usage/export.csv?range=' + encodeURIComponent(state.usageRange);
    if (csvTz) csvUrl += '&timeZone=' + encodeURIComponent(csvTz);
    if (f.agentId) csvUrl += '&agentId=' + encodeURIComponent(f.agentId);
    if (f.model) csvUrl += '&model=' + encodeURIComponent(f.model);
    if (f.providerId) csvUrl += '&providerId=' + encodeURIComponent(f.providerId);
    if (f.kind) csvUrl += '&kind=' + encodeURIComponent(f.kind);
    if (f.role) csvUrl += '&role=' + encodeURIComponent(f.role);
    if (f.status) csvUrl += '&status=' + encodeURIComponent(f.status);
    var kindSet = { chat: true, subagent: true, decision: true, sidecar: true, compaction: true, summary: true, voice: true, review: true };
    (facets.kinds || facets.kind || []).forEach(function (k) {
      var v = typeof k === 'string' ? k : (k && (k.key || k.id || k.value));
      if (v && v !== '(none)') kindSet[v] = true;
    });
    var roleBreakdown = Array.isArray(rep.roleBreakdown) ? rep.roleBreakdown : [];
    var roleCardsHtml = roleBreakdown.length > 0
      ? '<div class="grid-4" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:10px;margin-bottom:14px">' +
        roleBreakdown.map(function (rb) {
          var isActive = f.role === rb.role;
          var rTok = Number(rb.total || 0);
          var rShare = Math.round(Number(rb.share || 0) * 100);
          var rIn = Number(rb.input || 0);
          var rCached = Number(rb.cached || 0);
          var rCacheTxt = rb.cacheHitRate != null
            ? (Math.round(Number(rb.cacheHitRate) * 100) + '%')
            : (rIn > 0 ? (Math.round((rCached / rIn) * 100) + '%') : '—');
          var rLatTxt = rb.avgDurationMs != null && Number(rb.avgDurationMs) > 0 ? fmtDurationMs(rb.avgDurationMs) : '—';
          return '<button type="button" class="kpi-card" data-usage-role="' + esc(rb.role) + '" style="text-align:left;cursor:pointer;' + (isActive ? 'border-color:var(--accent);box-shadow:0 0 0 1px var(--accent);' : '') + '">' +
            '<div class="row" style="justify-content:space-between;align-items:center">' +
              '<span class="kpi-label">' + esc(t(rb.labelZh || rb.role, rb.labelEn || rb.role)) + '</span>' +
              '<span class="badge">' + rShare + '%</span>' +
            '</div>' +
            '<div class="kpi-value" style="font-size:18px;margin-top:4px">' + esc(fmtTokenShort(rTok)) + ' <span style="font-size:11px;font-weight:500;color:var(--text-muted)">' + esc(fmtCostUsd(rb.cost)) + '</span></div>' +
            '<div style="font-size:11px;color:var(--text-muted);margin-top:4px">' + esc(t('缓存 ', 'Cache ')) + esc(rCacheTxt) + ' · ' + esc(t('耗时 ', 'Lat ')) + esc(rLatTxt) + ' · ' + esc(String(rb.requests || 0)) + ' req</div>' +
          '</button>';
        }).join('') +
        '</div>'
      : '';
    var rowsHtml = items.map(function (r) {
      var st = String(r.status || 'ok').toLowerCase();
      var okBadge = (st === 'ok' || st === 'success' || st === 'completed')
        ? '<span class="badge badge-success">OK</span>'
        : '<span class="badge badge-danger">' + esc(r.status || 'ERR') + '</span>';
      var rIn = Number(r.input || r.inputTokens || 0);
      var rOut = Number(r.output || r.outputTokens || 0);
      var rCached = Number(r.cached || r.cachedTokens || 0);
      var cacheTitle = rCached.toLocaleString() + ' / ' + rIn.toLocaleString() + ' tokens';
      return (
        '<tr>' +
        '<td style="white-space:nowrap;font-size:12px">' + esc(fmtTime(r.createdAtMs || r.atMs)) + '</td>' +
        '<td class="mono" style="font-size:12px">' + esc(r.agentId || '-') + '</td>' +
        '<td style="white-space:nowrap;font-size:12px"><span class="badge">' + esc(adminKindLabel(r.kind)) + '</span>' + (r.subagentId ? '<div class="mono" style="font-size:10px;color:var(--text-muted);margin-top:2px">' + esc(String(r.subagentId).slice(0, 12)) + '</div>' : '') + '</td>' +
        '<td class="mono" style="font-size:12px">' + esc(r.model || '-') + '</td>' +
        '<td style="font-size:12px">' + esc(r.providerId || '-') + '</td>' +
        '<td class="mono" title="' + esc(rIn.toLocaleString() + ' tokens') + '">' + esc(fmtTokenShort(rIn)) + '</td>' +
        '<td class="mono" title="' + esc(rOut.toLocaleString() + ' tokens') + '">' + esc(fmtTokenShort(rOut)) + '</td>' +
        '<td class="mono" title="' + esc(cacheTitle) + '">' + esc(fmtCacheHit(r.cacheHitRate, rCached, rIn)) + '</td>' +
        '<td class="mono" style="font-size:12px">' + esc(fmtCostUsd(r.cost)) + '</td>' +
        '<td class="mono" style="white-space:nowrap">' + esc(fmtTtft(r.ttftMs)) + '</td>' +
        '<td class="mono" style="white-space:nowrap">' + esc(fmtSpeedTps(r)) + '</td>' +
        '<td class="mono" style="white-space:nowrap">' + esc(fmtDurationMs(r.durationMs)) + '</td>' +
        '<td>' + okBadge + '</td>' +
        '</tr>'
      );
    }).join('');

    var hasPrev = offset > 0;
    var hasNext = offset + limit < totalRows;
    var pageNum = Math.floor(offset / limit) + 1;
    var pageMax = Math.max(1, Math.ceil(totalRows / limit));

    return (
      '<section data-page="usage">' +
      '<div class="page-header">' +
      '<div><h1 class="page-title">' + esc(t('用量报表', 'Usage & Analytics')) + '</h1><p class="page-sub">' + esc(t('按时间、Bot、模型、服务商与状态分析 Token 消耗和延迟', 'Inspect token consumption and latency by range, Bot, model, provider and status')) + '</p></div>' +
      '<div class="row" style="gap:8px">' +
      '<a class="btn btn-secondary btn-sm" href="' + esc(csvUrl) + '" download="usage-export.csv" id="usageExportCsvBtn">' + esc(t('导出 CSV', 'Export CSV')) + '</a>' +
      '<button type="button" class="btn btn-secondary btn-sm" id="usageRefreshBtn">' + esc(t('刷新', 'Refresh')) + '</button>' +
      '</div>' +
      '</div>' +

      '<div class="card" style="margin-bottom:14px">' +
      '<div class="row usage-filter-bar" style="gap:10px;justify-content:space-between">' +
      '<div class="row" style="gap:6px">' + rangePills + '</div>' +
      '<div class="row usage-filter-controls" style="gap:8px;flex:1;justify-content:flex-end">' +
      '<select class="select" id="usageFilterBot" style="max-width:160px"><option value="">' + esc(t('全部 Bot', 'All Bots')) + '</option>' +
      botOpts.map(function (b) { return '<option value="' + esc(b.id) + '"' + (f.agentId === b.id ? ' selected' : '') + '>' + esc(b.label) + '</option>'; }).join('') +
      '</select>' +
      '<select class="select" id="usageFilterModel" style="max-width:170px"><option value="">' + esc(t('全部模型', 'All Models')) + '</option>' +
      Object.keys(modelSet).map(function (m) { return '<option value="' + esc(m) + '"' + (f.model === m ? ' selected' : '') + '>' + esc(m) + '</option>'; }).join('') +
      '</select>' +
      '<select class="select" id="usageFilterProvider" style="max-width:160px"><option value="">' + esc(t('全部服务商', 'All Providers')) + '</option>' +
      Object.keys(provSet).map(function (pid) { return '<option value="' + esc(pid) + '"' + (f.providerId === pid ? ' selected' : '') + '>' + esc(typeof provSet[pid] === 'string' ? provSet[pid] : pid) + '</option>'; }).join('') +
      '</select>' +
      '<select class="select" id="usageFilterKind" style="max-width:140px"><option value="">' + esc(t('全部场景', 'All Scenes')) + '</option>' +
      Object.keys(kindSet).map(function (k) { return '<option value="' + esc(k) + '"' + (f.kind === k ? ' selected' : '') + '>' + esc(adminKindLabel(k)) + '</option>'; }).join('') +
      '</select>' +
      '<select class="select" id="usageFilterStatus" style="max-width:128px">' +
      '<option value=""' + (!f.status ? ' selected' : '') + '>' + esc(t('全部状态', 'All Status')) + '</option>' +
      '<option value="ok"' + (f.status === 'ok' ? ' selected' : '') + '>' + esc(t('成功', 'OK')) + '</option>' +
      '<option value="error"' + (f.status === 'error' ? ' selected' : '') + '>' + esc(t('失败', 'Error')) + '</option>' +
      '</select>' +
      '<button type="button" class="btn btn-ghost btn-sm" id="usageResetFiltersBtn">' + esc(t('重置', 'Reset')) + '</button>' +
      '</div>' +
      '</div>' +
      '</div>' +

      '<div class="kpi-grid-5">' +
      '<div class="kpi-card"><div class="kpi-label">' + esc(t('总 Token', 'Total Tokens')) + '</div><div class="kpi-value">' + esc(fmtTokens(totalTokens)) + '</div></div>' +
      '<div class="kpi-card"><div class="kpi-label">' + esc(t('预估费用', 'Est. Cost')) + '</div><div class="kpi-value">' + esc(fmtCostUsd(totalCost)) + '</div><div style="font-size:11px;color:var(--text-muted);margin-top:2px">' + esc(costSub) + '</div></div>' +
      '<div class="kpi-card"><div class="kpi-label">' + esc(t('请求次数', 'Requests')) + '</div><div class="kpi-value">' + esc(String(reqCount)) + '</div></div>' +
      '<div class="kpi-card"><div class="kpi-label">' + esc(t('缓存命中率', 'Cache Hit Rate')) + '</div><div class="kpi-value">' + esc(String(cacheRate)) + '%</div></div>' +
      '<div class="kpi-card"><div class="kpi-label">' + esc(t('平均耗时', 'Avg Latency')) + '</div><div class="kpi-value">' + esc(fmtDurationMs(avgDur)) + '</div></div>' +
      '</div>' +

      roleCardsHtml +

      '<div class="grid-2" style="margin-bottom:14px">' +
      '<div class="card"><div style="font-size:13.5px;font-weight:600;margin-bottom:10px">' + esc(t('Token 消耗趋势', 'Token Usage Trend')) + '</div>' + renderStackedBarChart(chartObj) + '</div>' +
      '<div class="card"><div style="font-size:13.5px;font-weight:600;margin-bottom:10px">' + esc(t('模型占比分布', 'Model Share')) + '</div>' + renderModelShareBars(byModel) + '</div>' +
      '</div>' +

      '<div class="card-flush">' +
      '<div class="row" style="padding:12px 16px;border-bottom:1px solid var(--border-subtle);justify-content:space-between">' +
      '<strong style="font-size:13.5px">' + esc(t('调用明细', 'Usage Details')) + ' <span class="badge">' + esc(String(totalRows)) + '</span></strong>' +
      '<div class="row" style="gap:6px">' +
      '<button type="button" class="btn btn-secondary btn-xs" id="usagePrevBtn"' + (hasPrev ? '' : ' disabled') + '>' + esc(t('上一页', 'Prev')) + '</button>' +
      '<span style="font-size:12px;color:var(--text-secondary)">' + pageNum + ' / ' + pageMax + '</span>' +
      '<button type="button" class="btn btn-secondary btn-xs" id="usageNextBtn"' + (hasNext ? '' : ' disabled') + '>' + esc(t('下一页', 'Next')) + '</button>' +
      '</div>' +
      '</div>' +
      '<div class="table-wrap"><table><thead><tr>' +
      '<th>' + esc(t('时间', 'Time')) + '</th><th>Bot</th><th>' + esc(t('场景', 'Scene')) + '</th><th>' + esc(t('模型', 'Model')) + '</th><th>' + esc(t('服务商', 'Provider')) + '</th>' +
      '<th>Input</th><th>Output</th><th>' + esc(t('缓存命中率', 'Cache Hit')) + '</th><th>' + esc(t('费用', 'Cost')) + '</th><th title="' + esc(t('首次可见输出延迟（不含思考缓冲阶段）', 'Time to first visible output (excludes buffered reasoning)')) + '">' + esc(t('首字延迟', 'TTFT')) + '</th><th>' + esc(t('Token 速度', 'Speed')) + '</th><th>' + esc(t('耗时', 'Latency')) + '</th><th>' + esc(t('状态', 'Status')) + '</th>' +
      '</tr></thead><tbody>' +
      (rowsHtml || '<tr><td colspan="13" style="color:var(--text-muted);text-align:center;padding:24px">' + esc(t('当前筛选条件下暂无用量记录', 'No usage records for the current filter')) + '</td></tr>') +
      '</tbody></table></div>' +
      '</div>' +
      '</section>'
    );
  }

  function bindUsageEvents() {
    ensureUsageState();
    var rBtns = document.querySelectorAll('[data-usage-range]');
    for (var i = 0; i < rBtns.length; i++) {
      rBtns[i].onclick = function () {
        state.usageRange = this.getAttribute('data-usage-range') || '7d';
        state.usageOffset = 0;
        if (typeof render === 'function') render();
        if (typeof loadPageData === 'function') loadPageData('usage');
      };
    }
    var bindFilter = function (id, key) {
      var el = document.getElementById(id);
      if (el) el.onchange = function () {
        state.usageFilters[key] = this.value;
        state.usageOffset = 0;
        if (typeof loadPageData === 'function') loadPageData('usage');
      };
    };
    bindFilter('usageFilterBot', 'agentId');
    bindFilter('usageFilterModel', 'model');
    bindFilter('usageFilterProvider', 'providerId');
    bindFilter('usageFilterKind', 'kind');
    bindFilter('usageFilterStatus', 'status');

    var roleBtns = document.querySelectorAll('[data-usage-role]');
    for (var ri = 0; ri < roleBtns.length; ri++) {
      roleBtns[ri].onclick = function () {
        var rKey = this.getAttribute('data-usage-role') || '';
        state.usageFilters.role = state.usageFilters.role === rKey ? '' : rKey;
        state.usageOffset = 0;
        if (typeof render === 'function') render();
        if (typeof loadPageData === 'function') loadPageData('usage');
      };
    }

    var resetBtn = document.getElementById('usageResetFiltersBtn');
    if (resetBtn) resetBtn.onclick = function () {
      state.usageFilters = { agentId: '', model: '', providerId: '', kind: '', role: '', status: '' };
      state.usageOffset = 0;
      if (typeof render === 'function') render();
      if (typeof loadPageData === 'function') loadPageData('usage');
    };
    var refBtn = document.getElementById('usageRefreshBtn');
    if (refBtn) refBtn.onclick = function () {
      if (typeof loadPageData === 'function') loadPageData('usage');
    };
    var prevBtn = document.getElementById('usagePrevBtn');
    if (prevBtn) prevBtn.onclick = function () {
      state.usageOffset = Math.max(0, Number(state.usageOffset || 0) - Number(state.usageLimit || 25));
      if (typeof loadPageData === 'function') loadPageData('usage');
    };
    var nextBtn = document.getElementById('usageNextBtn');
    if (nextBtn) nextBtn.onclick = function () {
      state.usageOffset = Number(state.usageOffset || 0) + Number(state.usageLimit || 25);
      if (typeof loadPageData === 'function') loadPageData('usage');
    };
  }
`;
