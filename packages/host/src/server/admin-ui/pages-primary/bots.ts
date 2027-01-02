export const ADMIN_UI_PRIMARY_BOTS_JS = `
  /* ========================== 4. BOTS & PERMISSIONS PAGE ========================== */
  var CUA_PERM_TOOLS = [
    'computer_observe',
    'computer_zoom',
    'computer_act',
    'computer_window',
    'computer_displays',
    'computer_permissions',
    'local_exec'
  ];

  async function loadBots() {
    var res = await Promise.all([
      api('/agents').catch(function () { return { agents: [] }; }),
      api('/model').catch(function () { return null; }),
      api('/connectors').catch(function () { return { connectors: [] }; }),
      api('/webhooks').catch(function () { return { webhooks: [] }; }),
      api('/boxes').catch(function () { return null; })
    ]);
    state.bots = res[0].agents || [];
    if (res[1]) state.modelResp = res[1];
    state.connectors = res[2].connectors || res[2].items || [];
    state.webhooks = res[3].webhooks || [];
    if (res[4]) state.boxRegistry = res[4];
    if (!state.selectedBotId && state.bots.length > 0) {
      state.selectedBotId = state.bots[0].id;
    }
    var permsEntries = await Promise.all(
      state.bots.map(function (b) {
        return api('/agents/' + encodeURIComponent(b.id) + '/tool-permissions')
          .then(function (p) { return [b.id, p]; })
          .catch(function () { return [b.id, { agentId: b.id, defaultLevel: 'ask', tools: {}, connectors: {} }]; });
      })
    );
    var map = {};
    permsEntries.forEach(function (pair) { map[pair[0]] = pair[1]; });
    state.botPermissionsById = map;

    var diagEntries = await Promise.all(
      state.bots.map(function (b) {
        return api('/agents/' + encodeURIComponent(b.id) + '/diagnostic-grant')
          .then(function (r) { return [b.id, r && r.grant ? r.grant : null]; })
          .catch(function () { return [b.id, null]; });
      })
    );
    var diagMap = {};
    diagEntries.forEach(function (pair) { diagMap[pair[0]] = pair[1]; });
    state.botDiagnosticGrantsById = diagMap;
  }

  function renderBotsPage() {
    var bots = state.bots || [];
    var modelCfg = (state.modelResp && state.modelResp.config) || {};
    var profiles = modelCfg.profiles || [];
    var botRoutes = modelCfg.botRoutes || {};

    var profileSelectOptions = function (selectedProfileId) {
      var opts = '<option value=""' + (!selectedProfileId ? ' selected' : '') + '>' + esc(t('沿用默认路由', 'Follow Default Route')) + '</option>';
      opts += profiles.map(function (p) {
        return '<option value="' + esc(p.id) + '"' + (selectedProfileId === p.id ? ' selected' : '') + '>' + esc((p.name || p.model || p.id) + (p.model && p.name !== p.model ? (' (' + p.model + ')') : '')) + '</option>';
      }).join('');
      return opts;
    };

    var selected = bots.find(function (b) { return b.id === state.selectedBotId; }) || bots[0] || null;
    var selectedPerms = selected
      ? (state.botPermissionsById[selected.id] || { agentId: selected.id, defaultLevel: 'ask', tools: {}, connectors: {} })
      : null;

    var botRows = bots.map(function (b) {
      var perms = state.botPermissionsById[b.id] || { defaultLevel: 'ask', tools: {}, connectors: {} };
      var customRoute = botRoutes[b.id] || null;
      var curProfileId = (customRoute && customRoute.profileId) || '';
      var isSel = selected && selected.id === b.id;
      var lvlBadge = perms.defaultLevel === 'allow'
        ? '<span class="badge badge-success">allow</span>'
        : (perms.defaultLevel === 'deny' ? '<span class="badge badge-danger">deny</span>' : '<span class="badge badge-info">ask</span>');
      var reg = state.boxRegistry || { boxes: [], bindings: {} };
      var regBoxes = reg.boxes || [];
      var botBindings = reg.bindings || {};
      var curBoxVal = botBindings[b.id] || 'default';
      var boxOptsHtml =
        '<option value="default"' + (curBoxVal === 'default' ? ' selected' : '') + '>' + esc(t('跟随默认 / 用户 Box', 'Follow Default / User')) + '</option>' +
        regBoxes.map(function (bx) {
          var kLabel = bx.kind === 'local' ? t('本机', 'Local') : (bx.kind === 'instabox' ? 'Instabox' : t('远程', 'Remote'));
          return '<option value="' + esc(bx.id) + '"' + (curBoxVal === bx.id ? ' selected' : '') + '>' + esc(bx.name + ' · ' + kLabel) + '</option>';
        }).join('') +
        '<option value="host"' + (curBoxVal === 'host' ? ' selected' : '') + '>' + esc(t('宿主机直跑', 'Host Direct')) + '</option>' +
        '<option value="none"' + (curBoxVal === 'none' ? ' selected' : '') + '>' + esc(t('不使用 Box', 'No Box')) + '</option>';
      return (
        '<tr style="' + (isSel ? 'background:var(--bg-surface-2)' : '') + '">' +
        '<td><div class="row" style="gap:10px;flex-wrap:nowrap">' +
        RokBotSvg.botAvatar(b.avatarStyle || 'orb', b.avatarColor || 'blue', 34) +
        '<div><strong>' + esc(b.name || b.id) + '</strong><div style="font-size:11.5px;color:var(--text-muted)" class="mono">' + esc(b.id) + '</div></div>' +
        '</div></td>' +
        '<td>' + (b.isGroup ? '<span class="badge badge-info">' + esc(t('群聊', 'Group')) + '</span>' : '<span class="badge">Bot</span>') + '</td>' +
        '<td style="min-width:220px">' + renderModelPickerTriggerHtml({
          selectedProfileId: curProfileId,
          allowInherit: true,
          triggerDataAttr: 'data-bot-route-picker',
          triggerDataVal: b.id,
          dataAttr: 'data-bot-route-select',
          dataVal: b.id
        }) + '</td>' +
        '<td style="min-width:170px"><select class="select" style="padding:6px 10px;font-size:12.5px" data-bots-page-box-select="' + esc(b.id) + '">' + boxOptsHtml + '</select></td>' +
        '<td>' + lvlBadge + '</td>' +
        '<td><button type="button" class="btn btn-secondary btn-xs" data-select-bot="' + esc(b.id) + '">' + esc(t('权限', 'Policy')) + '</button></td>' +
        '</tr>'
      );
    }).join('');

    var permEditorHtml = '';
    if (selected && selectedPerms) {
      var connList = [{ id: 'computer', name: t('内置电脑控制 (Native CUA)', 'Native Computer Control (CUA)') }].concat(
        (state.connectors || []).filter(function (c) { return c.id !== 'cua-driver' && c.id !== 'computer'; }).map(function (c) { return { id: c.id, name: c.name || c.id }; })
      );
      var connRows = connList.map(function (c) {
        var cur = (selectedPerms.connectors && selectedPerms.connectors[c.id]) || '';
        return (
          '<div class="row" style="justify-content:space-between;padding:6px 0;border-bottom:1px solid var(--border-subtle)">' +
          '<span style="font-size:13px">' + esc(c.name) + ' <span class="mono" style="font-size:11px;color:var(--text-muted)">(' + esc(c.id) + ')</span></span>' +
          '<select class="select" style="width:140px" data-bot-conn-perm="' + esc(c.id) + '">' +
          '<option value=""' + (!cur ? ' selected' : '') + '>' + esc(t('继承默认', 'Inherit')) + '</option>' +
          '<option value="allow"' + (cur === 'allow' ? ' selected' : '') + '>allow</option>' +
          '<option value="ask"' + (cur === 'ask' ? ' selected' : '') + '>ask</option>' +
          '<option value="deny"' + (cur === 'deny' ? ' selected' : '') + '>deny</option>' +
          '</select>' +
          '</div>'
        );
      }).join('');

      var toolNames = CUA_PERM_TOOLS.slice();
      Object.keys(selectedPerms.tools || {}).forEach(function (tk) {
        if (toolNames.indexOf(tk) < 0) toolNames.push(tk);
      });
      var toolRows = toolNames.map(function (tn) {
        var cur = (selectedPerms.tools && selectedPerms.tools[tn]) || '';
        return (
          '<div class="row" style="justify-content:space-between;padding:5px 0;border-bottom:1px solid var(--border-subtle)">' +
          '<span class="mono" style="font-size:12.5px">' + esc(tn) + '</span>' +
          '<select class="select" style="width:140px" data-bot-tool-perm="' + esc(tn) + '">' +
          '<option value=""' + (!cur ? ' selected' : '') + '>' + esc(t('继承默认', 'Inherit')) + '</option>' +
          '<option value="allow"' + (cur === 'allow' ? ' selected' : '') + '>allow</option>' +
          '<option value="ask"' + (cur === 'ask' ? ' selected' : '') + '>ask</option>' +
          '<option value="deny"' + (cur === 'deny' ? ' selected' : '') + '>deny</option>' +
          '</select>' +
          '</div>'
        );
      }).join('');

      var botWebhooks = (state.webhooks || []).filter(function (w) {
        return (w.agent_id || w.agentId) === selected.id;
      });
      var botWhRows = botWebhooks.map(function (w) {
        return (
          '<tr>' +
          '<td><strong>' + esc(w.name) + '</strong></td>' +
          '<td class="mono" style="max-width:220px;overflow:hidden;text-overflow:ellipsis">' + esc(w.target_url || w.targetUrl || '') + '</td>' +
          '<td>' + switchHtml('', Boolean(w.enabled), 'data-toggle-wh="' + esc(w.id) + '"') + '</td>' +
          '<td>' + esc(w.last_status || '-') + '</td>' +
          '<td class="row" style="gap:6px">' +
          (w.direction === 'outbound' ? '' : '<button type="button" class="btn btn-secondary btn-sm" data-edit-wh-auth="' + esc(w.id) + '">' + esc(t('入站认证', 'Inbound Auth')) + '</button>') +
          '<button type="button" class="btn btn-secondary btn-sm" data-test-wh="' + esc(w.id) + '">' + esc(t('测试', 'Test')) + '</button>' +
          '<button type="button" class="btn btn-secondary btn-sm" data-logs-wh="' + esc(w.id) + '">' + esc(t('日志', 'Logs')) + '</button>' +
          '<button type="button" class="btn btn-danger btn-sm" data-del-wh="' + esc(w.id) + '">' + esc(t('删除', 'Delete')) + '</button>' +
          '</td>' +
          '</tr>'
        );
      }).join('');

      var botWebhooksHtml = (
        '<div class="card" style="margin-top:16px" id="botWebhooksCard">' +
        '<div class="row" style="justify-content:space-between;margin-bottom:10px">' +
        '<div><strong style="font-size:15px">' + esc(selected.name || selected.id) + ' · ' + esc(t('任务 Webhooks', 'Per-Bot Task Webhooks')) + '</strong>' +
        '<div style="font-size:12px;color:var(--text-secondary)">' + esc(t('仅绑定当前 Bot 的入站/出站任务触发器', 'Scoped inbound & outbound task triggers for this Bot only')) + '</div></div>' +
        '</div>' +
        '<form id="newBotWebhookForm" data-bot-webhook-agent="' + esc(selected.id) + '" class="row ops-inline-form" style="margin-bottom:12px">' +
        '<input class="input" id="botWhName" style="width:180px" placeholder="' + esc(t('Webhook 名称', 'Webhook name')) + '" required />' +
        '<input class="input" id="botWhUrl" style="flex:1;min-width:220px" placeholder="https://example.com/hooks/rokbot (' + esc(t('可选，留空为入站触发', 'optional for inbound-only')) + ')" />' +
        '<button type="submit" class="btn btn-sm">' + esc(t('添加 Webhook', 'Add')) + '</button>' +
        '</form>' +
        '<div class="table-wrap"><table><thead><tr><th>' + esc(t('名称', 'Name')) + '</th><th>Target URL</th><th>' + esc(t('启用', 'Enabled')) + '</th><th>' + esc(t('状态', 'Status')) + '</th><th></th></tr></thead><tbody>' +
        (botWhRows || '<tr><td colspan="5" style="color:var(--text-muted)">' + esc(t('该 Bot 暂无任务 Webhook', 'No webhooks for this Bot')) + '</td></tr>') +
        '</tbody></table></div>' +
        '</div>'
      );

      var botDiagGrant = (state.botDiagnosticGrantsById && state.botDiagnosticGrantsById[selected.id]) || null;
      var diagStatus = (botDiagGrant && botDiagGrant.status) || 'none';
      var diagBadge = diagStatus === 'active'
        ? '<span class="badge badge-success">' + esc(t('已授权', 'Active')) + '</span>'
        : diagStatus === 'expired'
          ? '<span class="badge badge-warning">' + esc(t('已过期', 'Expired')) + '</span>'
          : diagStatus === 'revoked'
            ? '<span class="badge badge-danger">' + esc(t('已撤销', 'Revoked')) + '</span>'
            : '<span class="badge">' + esc(t('未授权', 'None')) + '</span>';
      var diagPresetVal = (botDiagGrant && botDiagGrant.preset) || 'none';
      var diagScenariosVal = (botDiagGrant && Array.isArray(botDiagGrant.allowedScenarios)) ? botDiagGrant.allowedScenarios.join(',') : '';
      var diagCrossScenario = Boolean(botDiagGrant && botDiagGrant.allowCrossScenario);
      var diagExpiresTxt = (botDiagGrant && botDiagGrant.expiresAtMs)
        ? fmtTime(botDiagGrant.expiresAtMs)
        : t('不过期（需手动撤销）', 'No expiry (manual revoke)');

      var botDiagHtml = (
        '<div class="card" style="margin-top:16px" id="botDiagnosticsGrantCard">' +
        '<div class="row" style="justify-content:space-between;margin-bottom:10px">' +
        '<div><strong style="font-size:15px">' + esc(selected.name || selected.id) + ' · ' + esc(t('只读自我诊断授权', 'Read-Only Diagnostics Grant')) + '</strong> ' + diagBadge +
        '<div style="font-size:12px;color:var(--text-secondary)">' + esc(t('细粒度按 Bot / 用户 / 场景隔离，禁止跨用户与底层原始数据访问，所有调用记录安全审计', 'Isolated by Bot, user & scenario; no raw data access; all invocations audited')) + '</div></div>' +
        '<div class="row" style="gap:8px">' +
        '<button type="button" class="btn btn-sm" id="saveBotDiagGrantBtn" data-diag-grant-agent="' + esc(selected.id) + '">' + esc(t('应用授权', 'Apply Grant')) + '</button>' +
        '<button type="button" class="btn btn-danger btn-sm" id="revokeBotDiagGrantBtn" data-diag-revoke-agent="' + esc(selected.id) + '">' + esc(t('立即撤销', 'Revoke')) + '</button>' +
        '</div>' +
        '</div>' +
        '<div class="grid-3" style="gap:10px">' +
        '<div class="field-group"><label class="field-label">' + esc(t('授权预设', 'Grant Preset')) + '</label>' +
        '<select class="select" id="botDiagPreset">' +
        '<option value="none"' + (diagPresetVal === 'none' ? ' selected' : '') + '>' + esc(t('未授权 (none)', 'None (none)')) + '</option>' +
        '<option value="usage_readonly"' + (diagPresetVal === 'usage_readonly' ? ' selected' : '') + '>' + esc(t('只读用量 (usage_readonly)', 'Usage Read-Only')) + '</option>' +
        '<option value="perf_readonly"' + (diagPresetVal === 'perf_readonly' ? ' selected' : '') + '>' + esc(t('用量 + 延迟与缓存 (perf_readonly)', 'Usage + Perf & Cache')) + '</option>' +
        '<option value="full_readonly"' + (diagPresetVal === 'full_readonly' ? ' selected' : '') + '>' + esc(t('全量只读自我诊断 (full_readonly)', 'Full Read-Only Diagnostics')) + '</option>' +
        '</select></div>' +
        '<div class="field-group"><label class="field-label">' + esc(t('有效期', 'Expiration TTL')) + '</label>' +
        '<select class="select" id="botDiagTtlSec">' +
        '<option value="3600">' + esc(t('1 小时', '1 Hour')) + '</option>' +
        '<option value="86400" selected>' + esc(t('24 小时', '24 Hours')) + '</option>' +
        '<option value="604800">' + esc(t('7 天', '7 Days')) + '</option>' +
        '<option value="0">' + esc(t('长期有效（手动撤销）', 'No Expiry')) + '</option>' +
        '</select></div>' +
        '<div class="field-group"><label class="field-label">' + esc(t('允许场景（逗号分隔，留空不限）', 'Allowed Scenarios (comma-separated, blank = all)')) + '</label>' +
        '<input class="input mono" id="botDiagScenarios" value="' + esc(diagScenariosVal) + '" placeholder="chat,subagent,automation" /></div>' +
        '</div>' +
        '<div class="row" style="justify-content:space-between;margin-top:8px;font-size:12px;color:var(--text-secondary)">' +
        checkboxHtml('botDiagCrossScenario', Boolean(diagCrossScenario), t('允许查询授权范围内的其他场景', 'Allow querying other authorized scenarios')) +
        '<span>' + esc(t('到期时间: ', 'Expires: ')) + esc(diagExpiresTxt) + '</span>' +
        '</div>' +
        '</div>'
      );

      permEditorHtml = (
        '<div class="card" style="margin-top:16px" id="botPermissionsCard">' +
        '<div class="row" style="justify-content:space-between;margin-bottom:12px">' +
        '<div class="row" style="gap:10px">' +
        RokBotSvg.botAvatar(selected.avatarStyle || 'orb', selected.avatarColor || 'blue', 38) +
        '<div><strong style="font-size:15px">' + esc(selected.name || selected.id) + ' · ' + esc(t('工具权限策略', 'Tool Permission Policy')) + '</strong>' +
        '<div style="font-size:12px;color:var(--text-secondary)">' + esc(selected.title || selected.description || selected.id) + '</div></div>' +
        '</div>' +
        '<button type="button" class="btn" id="saveBotPermsBtn" data-save-bot-perms="' + esc(selected.id) + '">' + esc(t('保存权限策略', 'Save Permissions')) + '</button>' +
        '</div>' +
        '<div class="field-group">' +
        '<label class="field-label">' + esc(t('默认工具审批策略', 'Default Tool Permission Level')) + '</label>' +
        '<select class="select" id="botDefaultPermLevel" style="max-width:220px">' +
        '<option value="allow"' + (selectedPerms.defaultLevel === 'allow' ? ' selected' : '') + '>' + esc(t('允许 (allow)', 'Allow (allow)')) + '</option>' +
        '<option value="ask"' + (selectedPerms.defaultLevel === 'ask' ? ' selected' : '') + '>' + esc(t('每次询问 (ask)', 'Ask (ask)')) + '</option>' +
        '<option value="deny"' + (selectedPerms.defaultLevel === 'deny' ? ' selected' : '') + '>' + esc(t('禁止 (deny)', 'Deny (deny)')) + '</option>' +
        '</select>' +
        '</div>' +
        '<div class="grid-2">' +
        '<div><div style="font-weight:600;font-size:13px;margin-bottom:6px">' + esc(t('连接器级权限覆盖', 'Connector Overrides')) + '</div>' + connRows + '</div>' +
        '<div><div style="font-weight:600;font-size:13px;margin-bottom:6px">' + esc(t('工具级权限覆盖 (CUA / 工具)', 'Per-Tool Overrides (CUA / Tools)')) + '</div>' + toolRows + '</div>' +
        '</div>' +
        '</div>' +
        botDiagHtml +
        botWebhooksHtml
      );
    }

    return (
      '<section data-page="bots">' +
      '<div class="page-header">' +
      '<div><h1 class="page-title">' + esc(t('Bot 与权限管理', 'Bots & Permissions')) + '</h1><p class="page-sub">' + esc(t('查看主机全部 Bot、内联切换专属模型路由与配置逐 Bot 工具/连接器权限策略', 'Inspect all Bots, switch per-Bot model routes inline & configure tool/connector policies')) + '</p></div>' +
      '<button type="button" class="btn btn-secondary" id="refreshBotsBtn">' + esc(t('刷新列表', 'Refresh')) + '</button>' +
      '</div>' +
      '<div class="card-flush table-wrap"><table><thead><tr><th>Bot</th><th>' + esc(t('类型', 'Type')) + '</th><th>' + esc(t('模型路由', 'Model Route')) + '</th><th>' + esc(t('执行 Box', 'Execution Box')) + '</th><th>' + esc(t('默认权限', 'Default Policy')) + '</th><th></th></tr></thead><tbody>' +
      (botRows || '<tr><td colspan="6" style="color:var(--text-muted)">' + esc(t('暂无 Bot', 'No bots found')) + '</td></tr>') +
      '</tbody></table></div>' +
      permEditorHtml +
      '</section>'
    );
  }

  function bindBotsEvents() {
    var refBtn = document.getElementById('refreshBotsBtn');
    if (refBtn) refBtn.onclick = function () { if (typeof loadPageData === 'function') loadPageData('bots'); };

    var selBtns = document.querySelectorAll('[data-select-bot]');
    for (var i = 0; i < selBtns.length; i++) {
      selBtns[i].onclick = function () {
        state.selectedBotId = this.getAttribute('data-select-bot');
        render();
      };
    }

    var routePickers = document.querySelectorAll('[data-bot-route-picker]');
    for (var rs = 0; rs < routePickers.length; rs++) {
      routePickers[rs].onclick = function () {
        var btnEl = this;
        var botId = btnEl.getAttribute('data-bot-route-picker');
        openModelPickerPopover(btnEl, {
          allowInherit: true,
          onSelect: async function (nextProfileId) {
            if (!state.modelResp || !state.modelResp.config) {
              toast(t('模型配置尚未加载', 'Model config not loaded yet'), 'danger');
              return;
            }
            try {
              var cfg = JSON.parse(JSON.stringify(state.modelResp.config));
              cfg.botRoutes = cfg.botRoutes || {};
              if (nextProfileId) {
                var prev = cfg.botRoutes[botId] || {};
                cfg.botRoutes[botId] = {
                  profileId: nextProfileId,
                  effort: prev.effort || 'default',
                  fallbacks: Array.isArray(prev.fallbacks) ? prev.fallbacks : []
                };
              } else {
                delete cfg.botRoutes[botId];
              }
              state.modelResp = await api('/model', { method: 'PUT', body: JSON.stringify(cfg) });
              toast(t('Bot 模型路由已更新', 'Bot model route updated'), 'success');
              render();
            } catch (err) {
              toast(err.message || t('更新路由失败', 'Failed to update route'), 'danger');
              render();
            }
          }
        });
      };
    }

    var botBoxSelects = document.querySelectorAll('[data-bots-page-box-select]');
    for (var bx = 0; bx < botBoxSelects.length; bx++) {
      botBoxSelects[bx].onchange = async function () {
        var sel = this;
        var botId = sel.getAttribute('data-bots-page-box-select');
        var val = sel.value;
        sel.disabled = true;
        try {
          if (val === 'default') {
            await api('/bots/' + encodeURIComponent(botId) + '/box', { method: 'DELETE' });
          } else {
            await api('/bots/' + encodeURIComponent(botId) + '/box', {
              method: 'PUT',
              body: JSON.stringify({ executionBoxId: val })
            });
          }
          state.boxRegistry = await api('/boxes').catch(function () { return state.boxRegistry; });
          toast(t('Bot 执行 Box 已更新', 'Bot execution Box updated'), 'success');
          render();
        } catch (err) {
          toast(err.message || t('更新 Box 失败', 'Failed to update Box'), 'danger');
          render();
        } finally {
          sel.disabled = false;
        }
      };
    }

    var saveBtn = document.getElementById('saveBotPermsBtn');
    if (saveBtn) saveBtn.onclick = async function () {
      var botId = this.getAttribute('data-save-bot-perms');
      var defaultLevel = document.getElementById('botDefaultPermLevel').value;
      var connectors = {};
      var connEls = document.querySelectorAll('[data-bot-conn-perm]');
      for (var c = 0; c < connEls.length; c++) {
        var cid = connEls[c].getAttribute('data-bot-conn-perm');
        connectors[cid] = connEls[c].value || 'inherit';
        if (cid === 'computer') connectors['cua-driver'] = 'inherit';
      }
      var tools = {};
      var toolEls = document.querySelectorAll('[data-bot-tool-perm]');
      for (var k = 0; k < toolEls.length; k++) {
        var tid = toolEls[k].getAttribute('data-bot-tool-perm');
        tools[tid] = toolEls[k].value || 'inherit';
      }
      try {
        var updated = await api('/agents/' + encodeURIComponent(botId) + '/tool-permissions', {
          method: 'PUT',
          body: JSON.stringify({ defaultLevel: defaultLevel, connectors: connectors, tools: tools })
        });
        state.botPermissionsById[botId] = updated;
        toast(t('Bot 工具权限已保存', 'Bot tool permissions saved'), 'success');
        render();
      } catch (e) { toast(e.message, 'danger'); }
    };

    var saveDiagBtn = document.getElementById('saveBotDiagGrantBtn');
    if (saveDiagBtn) saveDiagBtn.onclick = async function () {
      var botId = this.getAttribute('data-diag-grant-agent');
      var preset = document.getElementById('botDiagPreset').value;
      var ttlSec = Number(document.getElementById('botDiagTtlSec').value || '0');
      var rawScenarios = (document.getElementById('botDiagScenarios').value || '').trim();
      var allowedScenarios = rawScenarios
        ? rawScenarios.split(',').map(function (s) { return s.trim(); }).filter(Boolean)
        : null;
      var allowCrossScenario = Boolean(document.getElementById('botDiagCrossScenario').checked);
      try {
        var r = await api('/agents/' + encodeURIComponent(botId) + '/diagnostic-grant', {
          method: 'PUT',
          body: JSON.stringify({
            preset: preset,
            allowedScenarios: allowedScenarios,
            allowCrossScenario: allowCrossScenario,
            expiresInSec: ttlSec > 0 ? ttlSec : null
          })
        });
        state.botDiagnosticGrantsById = state.botDiagnosticGrantsById || {};
        state.botDiagnosticGrantsById[botId] = r.grant || null;
        toast(t('诊断授权已更新', 'Diagnostic grant updated'), 'success');
        render();
      } catch (e) { toast(e.message, 'danger'); }
    };

    var revokeDiagBtn = document.getElementById('revokeBotDiagGrantBtn');
    if (revokeDiagBtn) revokeDiagBtn.onclick = async function () {
      var botId = this.getAttribute('data-diag-revoke-agent');
      try {
        var r = await api('/agents/' + encodeURIComponent(botId) + '/diagnostic-grant/revoke', {
          method: 'POST',
          body: JSON.stringify({ reason: 'Revoked via Admin UI' })
        });
        state.botDiagnosticGrantsById = state.botDiagnosticGrantsById || {};
        state.botDiagnosticGrantsById[botId] = r.grant || null;
        toast(t('诊断授权已撤销', 'Diagnostic grant revoked'), 'success');
        render();
      } catch (e) { toast(e.message, 'danger'); }
    };

    bindWebhookInboundAuthEvents(loadBots);
    var botWhForm = document.getElementById('newBotWebhookForm');
    if (botWhForm) botWhForm.onsubmit = async function (e) {
      e.preventDefault();
      var agentId = this.getAttribute('data-bot-webhook-agent');
      try {
        var r = await api('/webhooks', {
          method: 'POST',
          body: JSON.stringify({
            agentId: agentId,
            name: document.getElementById('botWhName').value.trim(),
            targetUrl: document.getElementById('botWhUrl').value.trim()
          })
        });
        openModal(
          t('Bot Webhook 已创建', 'Bot Webhook Created'),
          '<p style="font-size:13px">' + esc(t('请妥善保存签名 Secret：', 'Save your signing secret:')) + '</p><div class="otp-display" style="font-size:14px;letter-spacing:0.04em;width:100%;word-break:break-all">' + esc(r.secret) + '</div>'
        );
        await loadBots();
        render();
      } catch (err) { toast(err.message, 'danger'); }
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

    var delWh = document.querySelectorAll('[data-del-wh]');
    for (var dw = 0; dw < delWh.length; dw++) {
      delWh[dw].onclick = function () {
        var wid = this.getAttribute('data-del-wh');
        confirmModal({
          title: t('删除 Webhook', 'Delete Webhook'),
          message: t('确定删除该任务 Webhook 吗？删除后外部回调将立即失效。', 'Delete this task webhook? External triggers will stop working immediately.'),
          confirmLabel: t('删除', 'Delete'),
          cancelLabel: t('取消', 'Cancel'),
          danger: true,
          onConfirm: async function () {
            try {
              await api('/webhooks/' + encodeURIComponent(wid), { method: 'DELETE' });
              toast(t('Webhook 已删除', 'Webhook deleted'), 'success');
              await loadBots();
              render();
            } catch (e) { toast(e.message, 'danger'); }
          }
        });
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
  }
`;
