export const ADMIN_UI_PRIMARY_TASKS_JS = `
  /* ========================== 3. TASKS & PROACTIVE PAGE ========================== */
  async function loadTasks() {
    if (!state.tasksSubTab) state.tasksSubTab = 'board';
    if (state.tasksSubTab === 'proactive') {
      var pRes = await Promise.all([
        api('/proactive/settings').catch(function () { return null; }),
        api('/proactive/history').catch(function () { return { items: [] }; })
      ]);
      state.proactiveSettings = (pRes[0] && (pRes[0].settings || pRes[0].defaults || pRes[0].config || pRes[0])) || {
        enabled: false,
        quietHours: { enabled: true, start: '23:00', end: '08:00' },
        minIntervalMinutes: 60,
        maxDailyPerBot: 5
      };
      state.proactiveHistory = (pRes[1] && (pRes[1].items || pRes[1].history || pRes[1].entries)) || [];
      return;
    }
    var board = await api('/tasks/overview').catch(function () { return null; });
    state.tasksOverview = board || { runningBots: [], recentRuns: [], summary: {} };
  }

  function renderTasksPage() {
    var tab = state.tasksSubTab || 'board';
    var subTabsHtml =
      '<div class="subtab-bar">' +
      '<button type="button" class="subtab-btn' + (tab === 'board' ? ' active' : '') + '" data-tasks-tab="board">' + esc(t('任务进度', 'Task Board')) + '</button>' +
      '<button type="button" class="subtab-btn' + (tab === 'proactive' ? ' active' : '') + '" data-tasks-tab="proactive">' + esc(t('主动互动', 'Proactive')) + '</button>' +
      '</div>';

    var bodyHtml = '';
    if (tab === 'proactive') {
      var ps = state.proactiveSettings || {};
      var hist = state.proactiveHistory || [];
      var histRows = hist.map(function (h) {
        return (
          '<tr>' +
          '<td style="white-space:nowrap;font-size:12px">' + esc(fmtTime(h.createdAtMs || h.atMs || h.sentAtMs)) + '</td>' +
          '<td class="mono" style="font-size:12px">' + esc(h.agentId || h.botId || '-') + '</td>' +
          '<td>' + esc(h.reason || h.trigger || '-') + '</td>' +
          '<td style="max-width:280px;overflow:hidden;text-overflow:ellipsis">' + esc(h.message || h.preview || '-') + '</td>' +
          '<td><span class="badge' + (h.status === 'sent' || h.status === 'ok' ? ' badge-success' : '') + '">' + esc(h.status || 'sent') + '</span></td>' +
          '</tr>'
        );
      }).join('');
      bodyHtml =
        '<form id="proactiveSettingsForm" class="card" style="margin-bottom:14px">' +
        '<div class="row" style="justify-content:space-between;margin-bottom:14px">' +
        '<div><strong>' + esc(t('主动互动默认策略', 'Proactive Outreach Defaults')) + '</strong><div style="font-size:12px;color:var(--text-muted)">' + esc(t('控制 Bot 主动发起提醒或跟进的频率与免打扰时段', 'Control frequency limits and quiet hours for Bot-initiated check-ins')) + '</div></div>' +
        '<div class="row" style="gap:10px">' + switchHtml('proactiveEnabled', Boolean(ps.enabled)) + '<button type="submit" class="btn btn-sm">' + esc(t('保存设置', 'Save Settings')) + '</button></div>' +
        '</div>' +
        '<div class="grid-2">' +
        '<div class="field-group"><label class="field-label">' + esc(t('免打扰开始时间', 'Quiet Hours Start')) + '</label><input class="input mono" id="proQuietStart" value="' + esc((ps.quietHours && ps.quietHours.start) || ps.quietHoursStart || '23:00') + '" placeholder="23:00" /></div>' +
        '<div class="field-group"><label class="field-label">' + esc(t('免打扰结束时间', 'Quiet Hours End')) + '</label><input class="input mono" id="proQuietEnd" value="' + esc((ps.quietHours && ps.quietHours.end) || ps.quietHoursEnd || '08:00') + '" placeholder="08:00" /></div>' +
        '<div class="field-group"><label class="field-label">' + esc(t('冷却间隔 (分钟)', 'Cooldown (Minutes)')) + '</label><input class="input" id="proCooldownMin" type="number" min="1" max="1440" value="' + esc(String(ps.minIntervalMinutes != null ? ps.minIntervalMinutes : (ps.cooldownMinutes != null ? ps.cooldownMinutes : 60))) + '" /></div>' +
        '<div class="field-group"><label class="field-label">' + esc(t('单日最大主动次数', 'Max Per Day')) + '</label><input class="input" id="proMaxPerDay" type="number" min="0" max="50" value="' + esc(String(ps.maxDailyPerBot != null ? ps.maxDailyPerBot : (ps.maxPerDay != null ? ps.maxPerDay : 5))) + '" /></div>' +
        '</div>' +
        '<div class="field-group" style="margin-bottom:0;max-width:260px"><label class="field-label">' + esc(t('默认投递通道', 'Default Channel')) + '</label>' +
        '<select class="select" id="proDefaultChannel">' +
        ['web', 'desktop', 'mobile', 'webhook'].map(function (ch) {
          return '<option value="' + ch + '"' + ((ps.defaultChannel || 'web') === ch ? ' selected' : '') + '>' + ch + '</option>';
        }).join('') +
        '</select></div>' +
        '</form>' +
        '<div class="card-flush">' +
        '<div style="padding:12px 16px;border-bottom:1px solid var(--border-subtle)"><strong style="font-size:13.5px">' + esc(t('主动互动历史', 'Proactive History')) + '</strong></div>' +
        '<div class="table-wrap"><table><thead><tr>' +
        '<th>' + esc(t('时间', 'Time')) + '</th><th>Bot</th><th>' + esc(t('触发原因', 'Trigger')) + '</th><th>' + esc(t('内容摘要', 'Preview')) + '</th><th>' + esc(t('状态', 'Status')) + '</th>' +
        '</tr></thead><tbody>' +
        (histRows || '<tr><td colspan="5" style="color:var(--text-muted);text-align:center;padding:22px">' + esc(t('暂无主动互动记录', 'No proactive outreach history yet')) + '</td></tr>') +
        '</tbody></table></div>' +
        '</div>';
    } else {
      var board = state.tasksOverview || {};
      var botsList = Array.isArray(board.bots) ? board.bots : [];
      var running = board.runningBots || board.activeRuns || botsList.filter(function (b) { return Boolean(b && b.isRunning); });
      var recent = board.recentRuns || board.runs || board.items || (board.proactive && Array.isArray(board.proactive.history) ? board.proactive.history : []);
      var sum = board.summary || {
        runningCount: board.runningCount != null ? board.runningCount : running.length,
        todayRuns: recent.length
      };

      var runningHtml = running.map(function (b) {
        return (
          '<div class="list-row">' +
          '<div class="row" style="gap:10px;min-width:0;flex:1">' +
          RokBotSvg.botAvatar(b.avatarStyle || 'orb', b.avatarColor || 'blue', 34) +
          '<div style="min-width:0">' +
          '<div class="row" style="gap:6px"><strong>' + esc(b.name || b.agentId || b.id) + '</strong><span class="badge badge-success">' + esc(t('执行中', 'Running')) + '</span></div>' +
          '<div style="font-size:12px;color:var(--text-secondary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + esc(b.currentTask || b.title || b.statusText || t('正在处理请求...', 'Processing request...')) + '</div>' +
          '</div>' +
          '</div>' +
          '<span class="mono" style="font-size:12px;color:var(--text-muted)">' + esc(b.elapsedMs ? fmtDurationMs(b.elapsedMs) : (b.startedAtMs ? fmtTime(b.startedAtMs) : '')) + '</span>' +
          '</div>'
        );
      }).join('');

      var recentRows = recent.map(function (r) {
        var st = String(r.status || 'completed').toLowerCase();
        var badgeCls = (st === 'ok' || st === 'completed' || st === 'success') ? 'badge-success' : ((st === 'failed' || st === 'error') ? 'badge-danger' : 'badge-info');
        return (
          '<tr>' +
          '<td style="white-space:nowrap;font-size:12px">' + esc(fmtTime(r.startedAtMs || r.createdAtMs || r.atMs)) + '</td>' +
          '<td class="mono" style="font-size:12px">' + esc(r.agentName || r.agentId || '-') + '</td>' +
          '<td style="max-width:280px;overflow:hidden;text-overflow:ellipsis">' + esc(r.title || r.summary || r.promptPreview || '-') + '</td>' +
          '<td>' + esc(fmtDurationMs(r.durationMs)) + '</td>' +
          '<td><span class="badge ' + badgeCls + '">' + esc(r.status || '-') + '</span></td>' +
          '</tr>'
        );
      }).join('');

      bodyHtml =
        '<div class="kpi-grid-4" style="margin-bottom:14px">' +
        '<div class="kpi-card"><div class="kpi-label">' + esc(t('运行中 Bot', 'Running Bots')) + '</div><div class="kpi-value">' + esc(String(sum.runningCount != null ? sum.runningCount : running.length)) + '</div></div>' +
        '<div class="kpi-card"><div class="kpi-label">' + esc(t('今日运行次数', 'Runs Today')) + '</div><div class="kpi-value">' + esc(String(sum.todayRuns != null ? sum.todayRuns : recent.length)) + '</div></div>' +
        '<div class="kpi-card"><div class="kpi-label">' + esc(t('成功率', 'Success Rate')) + '</div><div class="kpi-value">' + esc(sum.successRate != null ? (Math.round(Number(sum.successRate) * (Number(sum.successRate) <= 1 ? 100 : 1)) + '%') : '-') + '</div></div>' +
        '<div class="kpi-card"><div class="kpi-label">' + esc(t('定时任务数', 'Automations')) + '</div><div class="kpi-value">' + esc(String(sum.automationsCount != null ? sum.automationsCount : 0)) + '</div></div>' +
        '</div>' +
        '<div class="card-flush" style="margin-bottom:14px">' +
        '<div style="padding:12px 16px;border-bottom:1px solid var(--border-subtle)"><strong style="font-size:13.5px">' + esc(t('实时运行中', 'Live Running Bots')) + '</strong></div>' +
        (runningHtml || '<div class="list-row" style="color:var(--text-muted)">' + esc(t('当前没有正在运行的 Bot', 'No Bots are currently running')) + '</div>') +
        '</div>' +
        '<div class="card-flush">' +
        '<div style="padding:12px 16px;border-bottom:1px solid var(--border-subtle)"><strong style="font-size:13.5px">' + esc(t('近期执行记录', 'Recent Runs')) + '</strong></div>' +
        '<div class="table-wrap"><table><thead><tr>' +
        '<th>' + esc(t('时间', 'Time')) + '</th><th>Bot</th><th>' + esc(t('任务摘要', 'Summary')) + '</th><th>' + esc(t('耗时', 'Duration')) + '</th><th>' + esc(t('状态', 'Status')) + '</th>' +
        '</tr></thead><tbody>' +
        (recentRows || '<tr><td colspan="5" style="color:var(--text-muted);text-align:center;padding:22px">' + esc(t('暂无近期任务记录', 'No recent runs recorded')) + '</td></tr>') +
        '</tbody></table></div>' +
        '</div>';
    }

    return (
      '<section data-page="tasks">' +
      '<div class="page-header">' +
      '<div><h1 class="page-title">' + esc(t('任务与主动互动', 'Tasks & Proactive')) + '</h1><p class="page-sub">' + esc(t('实时监控 Bot 执行状态，配置主动提醒与查看互动历史', 'Monitor live Bot executions, configure proactive check-ins & inspect history')) + '</p></div>' +
      '<button type="button" class="btn btn-secondary btn-sm" id="tasksRefreshBtn">' + esc(t('刷新', 'Refresh')) + '</button>' +
      '</div>' +
      subTabsHtml +
      bodyHtml +
      '</section>'
    );
  }

  function bindTasksEvents() {
    var tabBtns = document.querySelectorAll('[data-tasks-tab]');
    for (var i = 0; i < tabBtns.length; i++) {
      tabBtns[i].onclick = function () {
        state.tasksSubTab = this.getAttribute('data-tasks-tab') || 'board';
        if (typeof loadPageData === 'function') loadPageData('tasks');
      };
    }
    var refBtn = document.getElementById('tasksRefreshBtn');
    if (refBtn) refBtn.onclick = function () {
      if (typeof loadPageData === 'function') loadPageData('tasks');
    };
    var form = document.getElementById('proactiveSettingsForm');
    if (form) form.onsubmit = async function (e) {
      e.preventDefault();
      var payload = {
        enabled: Boolean(document.getElementById('proactiveEnabled').checked),
        quietHours: {
          enabled: true,
          start: document.getElementById('proQuietStart').value.trim(),
          end: document.getElementById('proQuietEnd').value.trim()
        },
        minIntervalMinutes: Number(document.getElementById('proCooldownMin').value || 60),
        maxDailyPerBot: Number(document.getElementById('proMaxPerDay').value || 5),
        defaultChannel: document.getElementById('proDefaultChannel').value
      };
      try {
        var res = await api('/proactive/settings', { method: 'PUT', body: JSON.stringify(payload) });
        state.proactiveSettings = (res && (res.settings || res.config || res)) || payload;
        toast(t('主动互动设置已保存', 'Proactive settings saved'), 'success');
        render();
      } catch (err) { toast(err.message, 'danger'); }
    };
  }
`;
