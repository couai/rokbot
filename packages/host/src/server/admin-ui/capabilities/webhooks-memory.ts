export const ADMIN_UI_CAP_WEBHOOKS_MEMORY_JS = `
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
        (w.direction === 'outbound' ? '' : '<button type="button" class="btn btn-secondary btn-xs" data-edit-wh-auth="' + esc(w.id) + '">' + esc(t('入站认证', 'Inbound Auth')) + '</button>') +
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

  function webhookInboundAuthField(webhook) {
    return !webhook.inboundTokenHeader && webhook.inboundSignatureHeader ? 'inboundSignatureHeader' : 'inboundTokenHeader';
  }

  function webhookInboundAuthFields(webhook) {
    var field = webhookInboundAuthField(webhook);
    var label = field === 'inboundSignatureHeader' ? t('自定义签名请求头', 'Custom Signature Header') : t('自定义请求头', 'Custom Request Header');
    return (
      '<div class="field-group"><label class="field-label" for="whInboundHeader">' + esc(label) + '</label>' +
      '<input class="input mono" id="whInboundHeader" placeholder="X-Rokbot-Token" value="' + esc(webhook[field] || '') + '" /></div>'
    );
  }

  function readWebhookInboundAuthFields(webhook) {
    var field = webhookInboundAuthField(webhook);
    var name = document.getElementById('whInboundHeader').value.trim();
    if (name.toLowerCase() === (webhook[field] || '').toLowerCase()) return {};
    return { [field]: name || null };
  }

  function bindWebhookInboundAuthEvents(reload) {
    document.querySelectorAll('[data-edit-wh-auth]').forEach(function (button) {
      button.onclick = function () {
        var webhook = (state.webhooks || []).find(function (w) { return w.id === button.getAttribute('data-edit-wh-auth'); });
        if (!webhook) return;
        openModal(
          t('入站认证', 'Inbound Auth'),
          '<form id="editWebhookInboundAuthForm">' + webhookInboundAuthFields(webhook) +
          '<div class="row" style="justify-content:flex-end"><button type="submit" class="btn">' + esc(t('保存', 'Save')) + '</button></div></form>',
          function (close) {
            document.getElementById('editWebhookInboundAuthForm').onsubmit = async function (event) {
              event.preventDefault();
              try {
                await api('/webhooks/' + encodeURIComponent(webhook.id), {
                  method: 'PATCH',
                  body: JSON.stringify(readWebhookInboundAuthFields(webhook))
                });
                close();
                await reload();
                render();
              } catch (err) { toast(err.message, 'danger'); }
            };
          }
        );
      };
    });
  }

  function bindWebhooksEvents() {
    bindWebhookInboundAuthEvents(loadWebhooks);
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
        webhookInboundAuthFields({}) +
        '<div class="row" style="justify-content:flex-end;margin-top:14px"><button type="submit" class="btn">' + esc(t('创建 Webhook', 'Create Webhook')) + '</button></div>' +
        '</form>';
      openModal(t('新建 Webhook', 'New Webhook'), body, function (close) {
        document.getElementById('globalWhForm').onsubmit = async function (e) {
          e.preventDefault();
          try {
            var r = await api('/webhooks', {
              method: 'POST',
              body: JSON.stringify(Object.assign({
                agentId: document.getElementById('gwhAgent').value || null,
                name: document.getElementById('gwhName').value.trim(),
                targetUrl: document.getElementById('gwhUrl').value.trim()
              }, readWebhookInboundAuthFields({})))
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
            ? '<div class="table-wrap"><table><thead><tr><th>Time</th><th>Status</th><th>Latency</th></tr></thead><tbody>' + logs.map(function (l) {
                return '<tr><td>' + esc(fmtTime(l.receivedAtMs || l.createdAtMs)) + '</td><td>' + esc(String(l.statusCode || l.status || '-')) + '</td><td>' + esc(String(l.latencyMs || 0)) + 'ms</td></tr>';
              }).join('') + '</tbody></table></div>'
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

  /* ========================== LONG-TERM MEMORY & EXTERNAL PROVIDERS (V3) ========================== */

  async function loadMemory() {
    var r = await api('/memory/config');
    state.memoryData = r || null;
  }

  function renderMemoryPage() {
    var data = state.memoryData || {};
    var cfg = data.config || {
      enabled: false,
      fallbackToChatModel: true,
      extractFromCron: false,
      extractFromGroupChat: false,
      minNewTurns: 3,
      idleSeconds: 90,
      preCompactionFlush: false,
      autoDreamEnabled: false,
      dreamIdleMinutes: 120,
      dreamIntervalHours: 24,
      dreamMinNewItems: 12,
      writeGuardEnabled: true,
      agentBudgetChars: 3000,
      userBudgetChars: 2000,
      promptBudgetChars: 3000,
      externalProvider: { provider: 'none', mode: 'recall_only', baseUrl: '', hasApiKey: false, apiKeyMasked: '', namespace: '', timeoutMs: 15000, retainTimeoutMs: 60000, allowLocalhost: true, allowPrivateNetworks: false, pluginId: '', mcpConnectorId: '', mcpTools: {}, scopePolicy: 'both', prefetchEnabled: false, prefetchTimeoutMs: 1200, syncTurnEnabled: false, forgetEnabled: true }
    };
    var ext = cfg.externalProvider || { provider: 'none', mode: 'recall_only', baseUrl: '', hasApiKey: false, apiKeyMasked: '', namespace: '', timeoutMs: 15000, retainTimeoutMs: 60000, allowLocalhost: true, allowPrivateNetworks: false, pluginId: '', mcpConnectorId: '', mcpTools: {}, scopePolicy: 'both', prefetchEnabled: false, prefetchTimeoutMs: 1200, syncTurnEnabled: false, forgetEnabled: true };
    var mcpTools = ext.mcpTools || {};
    var stats = data.stats || { totalActive: 0, totalArchived: 0, totalSuperseded: 0, agentActive: 0, userActive: 0 };
    var sr = data.scenarioRoute || null;
    var plugins = data.availablePlugins || [];
    var mcpConns = data.availableMcpConnectors || [];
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
    else if (ext.provider === 'http_custom') providerHint = 'http://127.0.0.1:8080';

    var pluginOptions = '<option value="">' + esc(t('选择已启用记忆插件…', 'Select memory plugin…')) + '</option>' +
      plugins.map(function (pl) {
        return '<option value="' + esc(pl.id) + '"' + (ext.pluginId === pl.id ? ' selected' : '') + '>' + esc(pl.name || pl.id) + ' (' + esc(pl.scopeSupport || 'both') + ')</option>';
      }).join('');

    var mcpOptions = '<option value="">' + esc(t('选择已启用 MCP 连接器…', 'Select MCP connector…')) + '</option>' +
      mcpConns.map(function (mc) {
        return '<option value="' + esc(mc.id) + '"' + (ext.mcpConnectorId === mc.id ? ' selected' : '') + '>' + esc(mc.name || mc.id) + ' (' + esc(String((mc.tools || []).length)) + ' tools)</option>';
      }).join('');

    return (
      '<section data-page="memory">' +
      '<div class="page-header">' +
        '<div>' +
          '<h1 class="page-title">' + esc(t('长期记忆与外部提供商 (Memory v3)', 'Long-Term Memory & Plugins (v3)')) + '</h1>' +
          '<p class="page-sub">' + esc(t('透明单源核心记忆（Bot / 全局双预算隔离）、防反噬防火墙、以及可插拔记忆后端（Mem0 / Supermemory / Honcho / Hindsight / 自定义 HTTP / 插件 / MCP）', 'Transparent single-source core memory with per-Bot & global budgets, anti-poisoning guard, and pluggable memory providers.')) + '</p>' +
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
        '<div class="card-title">' + esc(t('核心记忆策略与防毒护栏', 'Core Memory Policy & Write Guard')) + '</div>' +
        '<div class="grid-2" style="gap:10px;margin-top:10px">' +
          switchRowHtml('memWriteGuard', cfg.writeGuardEnabled !== false, esc(t('启用防反噬与注入扫描防火墙（强烈推荐）', 'Enable anti-poisoning & prompt-injection Write Guard'))) +
          switchRowHtml('memEnabled', cfg.enabled === true, esc(t('默认开启后台自动提炼（默认关闭，推荐显式管理）', 'Enable background auto-extraction globally (opt-in)'))) +
          switchRowHtml('memFallbackChat', cfg.fallbackToChatModel !== false, esc(t('未指定记忆模型时回退到对话模型', 'Fallback to Bot chat model when no memory route is set'))) +
          switchRowHtml('memPreCompaction', cfg.preCompactionFlush === true, esc(t('压缩上下文前强制刷盘 (Pre-Compaction Flush)', 'Pre-compaction memory flush'))) +
          switchRowHtml('memAutoDream', cfg.autoDreamEnabled === true, esc(t('启用空闲睡眠整理 (Auto Dream)', 'Enable Auto Dream sleep-time consolidation'))) +
          switchRowHtml('memFromCron', Boolean(cfg.extractFromCron), esc(t('从定时任务巡检中提炼（默认关闭）', 'Extract from cron automation turns'))) +
          switchRowHtml('memFromGroup', cfg.extractFromGroupChat === true, esc(t('从群聊对话中提炼（默认关闭防串味）', 'Extract from group chat turns'))) +
        '</div>' +
        '<div class="grid-3" style="gap:12px;margin-top:14px">' +
          '<div class="field-group"><label class="field-label">' + esc(t('单 Bot 记忆预算 (字符)', 'Per-Bot budget (chars)')) + '</label><input class="input" id="memAgentBudgetChars" type="number" min="500" max="16000" value="' + esc(String(cfg.agentBudgetChars || 3000)) + '" /></div>' +
          '<div class="field-group"><label class="field-label">' + esc(t('全局共享记忆预算 (字符)', 'Shared user budget (chars)')) + '</label><input class="input" id="memUserBudgetChars" type="number" min="500" max="16000" value="' + esc(String(cfg.userBudgetChars || 2000)) + '" /></div>' +
          '<div class="field-group"><label class="field-label">' + esc(t('增量提炼最少轮数', 'Min new turns')) + '</label><input class="input" id="memMinTurns" type="number" min="1" max="20" value="' + esc(String(cfg.minNewTurns || 3)) + '" /></div>' +
          '<div class="field-group"><label class="field-label">' + esc(t('提炼空闲防抖 (秒)', 'Idle debounce (s)')) + '</label><input class="input" id="memIdleSeconds" type="number" min="10" max="3600" value="' + esc(String(cfg.idleSeconds || 90)) + '" /></div>' +
          '<div class="field-group"><label class="field-label">' + esc(t('Dream 空闲阈值 (分钟)', 'Dream idle (min)')) + '</label><input class="input" id="memDreamIdleMin" type="number" min="5" max="1440" value="' + esc(String(cfg.dreamIdleMinutes || 120)) + '" /></div>' +
          '<div class="field-group"><label class="field-label">' + esc(t('Dream 间隔周期 (小时)', 'Dream interval (h)')) + '</label><input class="input" id="memDreamIntervalH" type="number" min="1" max="168" value="' + esc(String(cfg.dreamIntervalHours || 24)) + '" /></div>' +
        '</div>' +
      '</div>' +

      '<div class="card">' +
        '<div class="row" style="justify-content:space-between;align-items:center;margin-bottom:10px">' +
          '<div>' +
            '<div class="card-title">' + esc(t('可插拔记忆插件与外部后端 (External Memory Provider)', 'External Memory Provider & Plugins')) + '</div>' +
            '<div style="font-size:12.5px;color:var(--text-secondary)">' + esc(t('核心记忆始终透明可用；可选叠加 Mem0 / Supermemory / Honcho / Hindsight、标准 REST 自定义后端、热插拔插件（manifest.memoryProvider）或 MCP 记忆服务器。', 'Core memory is always transparent. Optionally attach Mem0, Supermemory, Honcho, Hindsight, Custom HTTP, a Memory Plugin, or an MCP Server.')) + '</div>' +
          '</div>' +
          '<button type="button" class="btn btn-secondary btn-sm" id="memTestProviderBtn">' + esc(t('测试连接', 'Test Connection')) + '</button>' +
        '</div>' +
        '<div class="grid-2" style="gap:12px">' +
          '<div class="field-group"><label class="field-label">' + esc(t('提供商类型', 'Provider')) + '</label>' +
            '<select class="select" id="memExtProvider">' +
              '<option value="none"' + (ext.provider === 'none' ? ' selected' : '') + '>' + esc(t('仅使用内置核心记忆（禁用外部）', 'None (Built-in core memory only)')) + '</option>' +
              '<option value="mem0"' + (ext.provider === 'mem0' ? ' selected' : '') + '>Mem0</option>' +
              '<option value="supermemory"' + (ext.provider === 'supermemory' ? ' selected' : '') + '>Supermemory</option>' +
              '<option value="honcho"' + (ext.provider === 'honcho' ? ' selected' : '') + '>Honcho</option>' +
              '<option value="hindsight"' + (ext.provider === 'hindsight' ? ' selected' : '') + '>Hindsight</option>' +
              '<option value="http_custom"' + (ext.provider === 'http_custom' ? ' selected' : '') + '>' + esc(t('自定义 HTTP 协议 (REST)', 'Custom HTTP Protocol')) + '</option>' +
              '<option value="plugin"' + (ext.provider === 'plugin' ? ' selected' : '') + '>' + esc(t('已安装记忆插件 (Plugin)', 'Installed Memory Plugin')) + '</option>' +
              '<option value="mcp"' + (ext.provider === 'mcp' ? ' selected' : '') + '>' + esc(t('MCP 记忆服务器桥接 (MCP)', 'MCP Memory Server')) + '</option>' +
            '</select>' +
          '</div>' +
          '<div class="field-group"><label class="field-label">' + esc(t('同步模式', 'Mode')) + '</label>' +
            '<select class="select" id="memExtMode">' +
              '<option value="recall_only"' + (ext.mode === 'recall_only' ? ' selected' : '') + '>' + esc(t('仅召回（只读，Recall only）', 'Recall only (read-only)')) + '</option>' +
              '<option value="recall_and_write"' + (ext.mode === 'recall_and_write' ? ' selected' : '') + '>' + esc(t('召回并同步写入（Recall & Write）', 'Recall and write')) + '</option>' +
            '</select>' +
          '</div>' +
          '<div class="field-group"><label class="field-label">' + esc(t('作用域隔离策略 (Scope Policy)', 'Scope Policy')) + '</label>' +
            '<select class="select" id="memExtScopePolicy">' +
              '<option value="both"' + (ext.scopePolicy !== 'agent_only' && ext.scopePolicy !== 'user_only' ? ' selected' : '') + '>' + esc(t('单 Bot 与全局均隔离支持 (Both)', 'Both (isolated agent & user)')) + '</option>' +
              '<option value="agent_only"' + (ext.scopePolicy === 'agent_only' ? ' selected' : '') + '>' + esc(t('仅单 Bot 记忆 (Agent only)', 'Agent scope only')) + '</option>' +
              '<option value="user_only"' + (ext.scopePolicy === 'user_only' ? ' selected' : '') + '>' + esc(t('仅全局共享记忆 (User only)', 'User scope only')) + '</option>' +
            '</select>' +
          '</div>' +
          '<div class="field-group"><label class="field-label">' + esc(t('命名空间 / Workspace / Bank（可选）', 'Namespace / Workspace / Bank')) + '</label>' +
            '<input class="input mono" id="memExtNamespace" value="' + esc(ext.namespace || '') + '" placeholder="rokbot" />' +
          '</div>' +
          '<div class="field-group" id="memExtPluginWrap" style="display:' + (ext.provider === 'plugin' ? 'block' : 'none') + '"><label class="field-label">' + esc(t('绑定记忆插件', 'Memory Plugin')) + '</label>' +
            '<select class="select" id="memExtPluginId">' + pluginOptions + '</select>' +
          '</div>' +
          '<div class="field-group" id="memExtMcpWrap" style="display:' + (ext.provider === 'mcp' ? 'block' : 'none') + '"><label class="field-label">' + esc(t('绑定 MCP 连接器', 'MCP Connector')) + '</label>' +
            '<select class="select" id="memExtMcpConnectorId">' + mcpOptions + '</select>' +
          '</div>' +
          '<div class="field-group" id="memExtMcpToolsWrap" style="display:' + (ext.provider === 'mcp' ? 'block' : 'none') + '"><label class="field-label">' + esc(t('MCP 工具映射（留空自动匹配）', 'MCP Tool Mapping (optional)')) + '</label>' +
            '<div class="row" style="gap:6px"><input class="input mono" id="memMcpRecallTool" value="' + esc(mcpTools.recall || '') + '" placeholder="recall tool" /><input class="input mono" id="memMcpRetainTool" value="' + esc(mcpTools.retain || '') + '" placeholder="retain tool" /><input class="input mono" id="memMcpForgetTool" value="' + esc(mcpTools.forget || '') + '" placeholder="forget tool" /></div>' +
          '</div>' +
          '<div class="field-group"><label class="field-label">' + esc(t('Base URL（留空使用默认地址）', 'Base URL (optional)')) + '</label>' +
            '<input class="input mono" id="memExtBaseUrl" value="' + esc(ext.baseUrl || '') + '" placeholder="' + esc(providerHint || 'https://api.mem0.ai') + '" />' +
          '</div>' +
          '<div class="field-group"><label class="field-label">' + esc(t('API Key（留空保持已存密钥）', 'API Key (leave blank to keep)')) + (ext.hasApiKey ? ' <span class="badge badge-ok" style="margin-left:4px">' + esc(ext.apiKeyMasked || t('已保存', 'Saved')) + '</span>' : '') + '</label>' +
            '<div class="row" style="gap:8px;flex-wrap:nowrap"><input class="input mono" id="memExtApiKey" type="password" placeholder="' + esc(ext.hasApiKey ? t('••••••••（已加密保存）', '•••••••• (encrypted)') : t('输入 API Key', 'Enter API Key')) + '" />' +
            (ext.hasApiKey ? checkboxHtml('memExtClearKey', false, esc(t('清除', 'Clear'))) : '') +
            '</div>' +
          '</div>' +
          '<div class="field-group"><label class="field-label">' + esc(t('超时 / Retain / Prefetch 超时 (ms)', 'Timeout / Retain / Prefetch timeout (ms)')) + '</label>' +
            '<div class="row" style="gap:6px"><input class="input" id="memExtTimeout" type="number" min="2000" max="30000" value="' + esc(String(ext.timeoutMs || 15000)) + '" title="' + esc(t('Recall / Forget 超时 (ms)', 'Recall / Forget timeout (ms)')) + '" /><input class="input" id="memExtRetainTimeout" type="number" min="5000" max="120000" value="' + esc(String(ext.retainTimeoutMs || 60000)) + '" title="' + esc(t('Retain 写入超时 (ms)', 'Retain write timeout (ms)')) + '" /><input class="input" id="memExtPrefetchTimeout" type="number" min="200" max="5000" value="' + esc(String(ext.prefetchTimeoutMs || 1200)) + '" title="' + esc(t('Prefetch 预取超时 (ms)', 'Prefetch timeout (ms)')) + '" /></div>' +
          '</div>' +
        '</div>' +
        '<div id="memExtHindsightTip" style="display:' + (ext.provider === 'hindsight' ? 'block' : 'none') + ';margin-top:8px;padding:8px 12px;border-radius:10px;font-size:12px;color:var(--text-secondary);background:var(--bg-muted, rgba(127,127,127,0.08));border:1px solid var(--border-color, rgba(127,127,127,0.2))">' +
          esc(t('Hindsight 提示：RokBot 写入单条结构化事实，并在首次访问每个 bank 时自动将 enable_observations 设为 false（避免 recall 出现 observation 与 world 重复条目并占掉配额）；建议保持较长的 Retain 超时（默认 60s），「测试连接」仅做只读 recall 探测。', 'Hindsight tip: RokBot writes structured single-fact items and automatically sets enable_observations=false on each bank on first use to prevent duplicate observation/world recall hits. Keep Retain timeout generous (default 60s); Test Connection runs a read-only recall probe.')) +
        '</div>' +
        '<div class="grid-2" style="gap:10px;margin-top:10px">' +
          switchRowHtml('memExtPrefetch', ext.prefetchEnabled === true, esc(t('每轮自动预取相关外部记忆 (Prefetch)', 'Prefetch relevant external memories per turn'))) +
          switchRowHtml('memExtSyncTurn', ext.syncTurnEnabled === true, esc(t('每轮结束异步同步对话到外部后端 (Sync Turn)', 'Sync completed turns to external backend'))) +
          switchRowHtml('memExtForget', ext.forgetEnabled !== false, esc(t('删除/归档时联动外部忘记 (Forget)', 'Propagate delete/archive to external forget'))) +
          switchRowHtml('memExtAllowLocal', ext.allowLocalhost !== false, esc(t('允许本机回环地址 (localhost / 127.0.0.1)', 'Allow localhost (loopback only)'))) +
          switchRowHtml('memExtAllowPrivate', ext.allowPrivateNetworks === true, esc(t('允许内网 / 局域网地址（RFC1918 / CGNAT / ULA，屏蔽云元数据 IP）', 'Allow private / LAN networks (RFC1918 / CGNAT / ULA; cloud metadata stays blocked)'))) +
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
      writeGuardEnabled: Boolean((document.getElementById('memWriteGuard') || {}).checked),
      enabled: Boolean((document.getElementById('memEnabled') || {}).checked),
      fallbackToChatModel: Boolean((document.getElementById('memFallbackChat') || {}).checked),
      preCompactionFlush: Boolean((document.getElementById('memPreCompaction') || {}).checked),
      autoDreamEnabled: Boolean((document.getElementById('memAutoDream') || {}).checked),
      extractFromCron: Boolean((document.getElementById('memFromCron') || {}).checked),
      extractFromGroupChat: Boolean((document.getElementById('memFromGroup') || {}).checked),
      agentBudgetChars: Number((document.getElementById('memAgentBudgetChars') || {}).value || 3000),
      userBudgetChars: Number((document.getElementById('memUserBudgetChars') || {}).value || 2000),
      promptBudgetChars: Number((document.getElementById('memAgentBudgetChars') || {}).value || 3000),
      minNewTurns: Number((document.getElementById('memMinTurns') || {}).value || 3),
      idleSeconds: Number((document.getElementById('memIdleSeconds') || {}).value || 90),
      dreamIdleMinutes: Number((document.getElementById('memDreamIdleMin') || {}).value || 120),
      dreamIntervalHours: Number((document.getElementById('memDreamIntervalH') || {}).value || 24),
      externalProvider: {
        provider: (document.getElementById('memExtProvider') || {}).value || 'none',
        mode: (document.getElementById('memExtMode') || {}).value || 'recall_only',
        scopePolicy: (document.getElementById('memExtScopePolicy') || {}).value || 'both',
        pluginId: ((document.getElementById('memExtPluginId') || {}).value || '').trim(),
        mcpConnectorId: ((document.getElementById('memExtMcpConnectorId') || {}).value || '').trim(),
        mcpTools: {
          recall: ((document.getElementById('memMcpRecallTool') || {}).value || '').trim(),
          retain: ((document.getElementById('memMcpRetainTool') || {}).value || '').trim(),
          forget: ((document.getElementById('memMcpForgetTool') || {}).value || '').trim(),
        },
        baseUrl: ((document.getElementById('memExtBaseUrl') || {}).value || '').trim(),
        namespace: ((document.getElementById('memExtNamespace') || {}).value || '').trim(),
        timeoutMs: Number((document.getElementById('memExtTimeout') || {}).value || 15000),
        retainTimeoutMs: Number((document.getElementById('memExtRetainTimeout') || {}).value || 60000),
        prefetchTimeoutMs: Number((document.getElementById('memExtPrefetchTimeout') || {}).value || 1200),
        prefetchEnabled: Boolean((document.getElementById('memExtPrefetch') || {}).checked),
        syncTurnEnabled: Boolean((document.getElementById('memExtSyncTurn') || {}).checked),
        forgetEnabled: Boolean((document.getElementById('memExtForget') || {}).checked),
        allowLocalhost: Boolean((document.getElementById('memExtAllowLocal') || {}).checked),
        allowPrivateNetworks: Boolean((document.getElementById('memExtAllowPrivate') || {}).checked),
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
        baseUrlInput.placeholder = p === 'none' ? '' : (p === 'http_custom' ? 'http://127.0.0.1:8080' : (defaultUrls[p] || ''));
        var pluginWrap = document.getElementById('memExtPluginWrap');
        var mcpWrap = document.getElementById('memExtMcpWrap');
        var mcpToolsWrap = document.getElementById('memExtMcpToolsWrap');
        var hindsightTip = document.getElementById('memExtHindsightTip');
        if (pluginWrap) pluginWrap.style.display = p === 'plugin' ? 'block' : 'none';
        if (mcpWrap) mcpWrap.style.display = p === 'mcp' ? 'block' : 'none';
        if (mcpToolsWrap) mcpToolsWrap.style.display = p === 'mcp' ? 'block' : 'none';
        if (hindsightTip) hindsightTip.style.display = p === 'hindsight' ? 'block' : 'none';
      };
    }

    var saveBtn = document.getElementById('memSaveBtn');
    if (saveBtn) {
      saveBtn.onclick = async function () {
        // Read the form BEFORE touching state / re-rendering: render() rebuilds the page
        // from the stored state.memoryData, which would wipe the user's unsaved edits and
        // make the PUT send the old values back (saved settings kept reverting to defaults).
        var payload = readMemoryFormPayload();
        state.memorySaving = true;
        saveBtn.disabled = true;
        saveBtn.textContent = t('保存中…', 'Saving…');
        try {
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
