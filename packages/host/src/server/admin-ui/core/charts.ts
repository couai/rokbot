export const ADMIN_UI_CORE_CHARTS_JS = `
  /* ==================== SHARED DATA & CHART HELPERS ==================== */
  function isMcpConnectorDuplicate(id) {
    if (!id || id === 'cua-driver') return false;
    if (id.indexOf('mcp-') === 0) return true;
    return BUILTIN_CONNECTOR_CATALOG.some(function (c) { return c.id === id; });
  }

  function normKpi(raw) {
    raw = raw || {};
    return {
      totalTokens: Number(raw.totalTokens != null ? raw.totalTokens : (raw.total || 0)),
      inputTokens: Number(raw.inputTokens != null ? raw.inputTokens : (raw.input || 0)),
      outputTokens: Number(raw.outputTokens != null ? raw.outputTokens : (raw.output || 0)),
      cachedTokens: Number(raw.cachedTokens != null ? raw.cachedTokens : (raw.cached || 0)),
      requests: Number(raw.requests || 0),
      cacheHitRate: raw.cacheHitRate
    };
  }

  function renderStackedBarChart(ov) {
    var palette = ['#2563EB', '#EA580C', '#06B6D4', '#7C3AED', '#10B981'];
    var tu = ov.tokenUsage || {};
    var buckets = state.chartGranularity === 'day'
      ? (tu.dailyBuckets || ov.daily || ov.dailyBuckets || [])
      : (tu.hourlyBuckets || ov.hourly || ov.hourlyBuckets || ov.buckets || []);
    var hasAny = buckets && buckets.some(function (b) { return Number(b.total || b.totalTokens || 0) > 0; });
    if (!buckets || buckets.length === 0 || !hasAny) {
      return '<div style="padding:30px 12px;text-align:center;color:var(--text-muted);font-size:13px">' + t('暂无用量桶数据，发送对话后将自动汇总展示', 'No token usage buckets yet. Start a chat to populate analytics.') + '</div>';
    }
    var maxTotal = 10;
    buckets.forEach(function (b) {
      var tot = Number(b.total || b.totalTokens || 0);
      if (tot > maxTotal) maxTotal = tot;
    });
    var w = 780, h = 210, padL = 48, padR = 16, padT = 14, padB = 28;
    var plotW = w - padL - padR;
    var plotH = h - padT - padB;
    var step = plotW / Math.max(1, buckets.length);
    var barW = Math.min(22, Math.max(6, step * 0.62));

    var gridSvg = '';
    for (var g = 0; g <= 3; g++) {
      var gy = padT + (plotH * g) / 3;
      var val = Math.round((maxTotal * (3 - g)) / 3);
      gridSvg += '<line x1="' + padL + '" y1="' + gy + '" x2="' + (w - padR) + '" y2="' + gy + '" stroke="var(--border-subtle)" stroke-width="1"/>';
      gridSvg += '<text x="' + (padL - 8) + '" y="' + (gy + 4) + '" text-anchor="end" font-size="10.5" fill="var(--text-muted)">' + esc(fmtTokens(val)) + '</text>';
    }

    var modelIndex = {};
    var modelCounter = 0;
    var barsSvg = '';
    buckets.forEach(function (b, idx) {
      var cx = padL + idx * step + (step - barW) / 2;
      var models = b.models || [];
      if (models.length === 0 && (b.total || b.totalTokens || 0) > 0) {
        models = [{ model: 'default', total: b.total || b.totalTokens || 0 }];
      }
      var curY = padT + plotH;
      models.forEach(function (m) {
        var key = m.model || 'default';
        if (modelIndex[key] == null) modelIndex[key] = modelCounter++;
        var color = palette[modelIndex[key] % palette.length];
        var mVal = Number(m.total || m.totalTokens || 0);
        var bh = maxTotal > 0 ? Math.max(2, (mVal / maxTotal) * plotH) : 0;
        curY -= bh;
        barsSvg += '<rect x="' + cx.toFixed(1) + '" y="' + curY.toFixed(1) + '" width="' + barW.toFixed(1) + '" height="' + bh.toFixed(1) + '" rx="3" fill="' + color + '"><title>' + esc(b.label || b.start || '') + ' · ' + esc(key) + ': ' + fmtTokens(mVal) + '</title></rect>';
      });

      var showLabel = buckets.length <= 12 || idx % Math.ceil(buckets.length / 10) === 0;
      if (showLabel) {
        var startStr = String(b.start || '');
        var lbl = b.label || (startStr.length === 7 ? startStr : (startStr.slice(11, 16) || startStr.slice(5, 10))) || String(idx);
        barsSvg += '<text x="' + (cx + barW / 2).toFixed(1) + '" y="' + (h - 8) + '" text-anchor="middle" font-size="10.5" fill="var(--text-muted)">' + esc(lbl) + '</text>';
      }
    });

    return (
      '<div class="chart-wrap">' +
      '<svg viewBox="0 0 ' + w + ' ' + h + '" width="100%" style="min-width:480px;display:block">' +
      gridSvg + barsSvg +
      '</svg>' +
      '</div>'
    );
  }

  function renderModelShareBars(items) {
    if (!items || items.length === 0) {
      return '<div style="color:var(--text-muted);font-size:13px">' + t('暂无模型分布统计', 'No model distribution data yet.') + '</div>';
    }
    var palette = ['#2563EB', '#EA580C', '#06B6D4', '#7C3AED', '#10B981'];
    var totalAll = items.reduce(function (acc, it) { return acc + Number(it.totalTokens || it.total || 0); }, 0) || 1;
    return items.map(function (it, idx) {
      var color = palette[idx % palette.length];
      var tok = Number(it.totalTokens || it.total || 0);
      var pct = it.share != null ? Math.round(Number(it.share) * 100) : Math.round((tok / totalAll) * 100);
      return (
        '<div class="share-row">' +
        '<div class="row" style="gap:8px;flex-wrap:nowrap;overflow:hidden">' +
        '<span style="width:9px;height:9px;border-radius:3px;background:' + color + ';flex-shrink:0"></span>' +
        '<span class="mono" style="font-size:12.5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + esc(it.model || it.key || 'unknown') + '</span>' +
        '</div>' +
        '<div class="share-track"><div class="share-fill" style="width:' + Math.max(2, pct) + '%;background:' + color + '"></div></div>' +
        '<div style="text-align:right;font-size:12.5px;color:var(--text-secondary)"><strong>' + pct + '%</strong> · ' + fmtTokens(tok) +
        (it.cost != null && Number.isFinite(Number(it.cost)) ? (' · <span class="mono" style="color:var(--text-primary)">$' + (Number(it.cost) < 0.01 && Number(it.cost) > 0 ? Number(it.cost).toFixed(4) : Number(it.cost).toFixed(2)) + '</span>') : '') +
        '</div>' +
        '</div>'
      );
    }).join('');
  }
`;
