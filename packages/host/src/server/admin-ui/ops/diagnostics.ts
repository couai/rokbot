export const ADMIN_UI_OPS_DIAGNOSTICS_JS = `
  /* ========================== 6. BACKUP & DIAGNOSTICS PAGE ========================== */
  async function loadDiagnostics() {
    opsEnsureState();
    var res = await Promise.all([
      api('/diagnostics'),
      api('/boxes').catch(function () { return { boxes: [] }; }),
      api('/webhooks').catch(function () { return { webhooks: [] }; }),
      api('/computers').catch(function () { return localApi('/computers').catch(function () { return { computers: [] }; }); }),
      api('/tenant-settings').catch(function () { return {}; }),
      api('/box/config').catch(function () { return null; }),
      api('/diagnostics/turns?limit=20').catch(function () { return null; }),
      api('/diagnostics/bench').catch(function () { return null; }),
      api('/diagnostics/health').catch(function () { return null; }),
      api('/diagnostics/reports').catch(function () { return { reports: [] }; }),
      api('/diagnostics/scheduler').catch(function () { return null; })
    ]);
    state.diagnostics = res[0];
    state.boxes = res[1].boxes || [];
    state.webhooks = res[2].webhooks || [];
    state.computers = res[3].computers || [];
    state.tenantSettings = res[4] || {};
    state.boxConfig = res[5] || null;
    state.diagTurns = res[6] || null;
    state.diagBench = res[7] || null;
    state.diagHealth = res[8] || null;
    state.diagReports = (res[9] && res[9].reports) || [];
    state.diagScheduler = res[10] || null;
  }

  function opsSyncMigrateDraftsFromDom() {
    opsEnsureState();
    var r = state.legacyMigrateRemoteDraft;
    var el;
    el = document.getElementById('lmRemoteUrl'); if (el) r.baseUrl = el.value;
    el = document.getElementById('lmRemoteUser'); if (el) r.username = el.value;
    el = document.getElementById('lmRemotePass'); if (el) r.password = el.value;
    el = document.getElementById('lmIncludeCreds'); if (el) r.includeCredentials = Boolean(el.checked);
    el = document.getElementById('lmIncludeTranscripts'); if (el) r.includeTranscripts = Boolean(el.checked);
    el = document.getElementById('lmIncludeAttachments'); if (el) r.includeAttachments = Boolean(el.checked);
    el = document.getElementById('lmPauseAutos'); if (el) r.pauseImportedAutomations = Boolean(el.checked);
    el = document.getElementById('lmRemoteRewriteDocker'); if (el) r.rewriteDockerInternalHost = Boolean(el.checked);

    var a = state.legacyMigrateArchiveDraft;
    el = document.getElementById('lmLocalPath'); if (el) a.localPath = el.value;
    el = document.getElementById('lmArchTranscripts'); if (el) a.includeTranscripts = Boolean(el.checked);
    el = document.getElementById('lmArchAttachments'); if (el) a.includeAttachments = Boolean(el.checked);
    el = document.getElementById('lmArchPauseAutos'); if (el) a.pauseImportedAutomations = Boolean(el.checked);
    el = document.getElementById('lmArchUsage'); if (el) a.includeUsage = Boolean(el.checked);
    el = document.getElementById('lmArchDevices'); if (el) a.includeDevices = Boolean(el.checked);
    el = document.getElementById('lmArchRewriteDocker'); if (el) a.rewriteDockerInternalHost = Boolean(el.checked);
  }

  function renderDiagnosticsPage() {
    opsEnsureState();
    var subTab = state.diagSubTab || 'system';
    var d = state.diagnostics || {};
    var ts = state.tenantSettings || {};
    var tsNotif = ts.notifications || {};
    var tsSugg = ts.suggestions || {};
    var boxCount = (state.boxes || []).length;
    var compCount = (state.computers || []).length;
    var oh = d.oauthHealth || null;

    var contentHtml = '';
    if (subTab === 'system') {
      contentHtml =
        '<div class="grid-3" style="margin-bottom:16px">' +
        '<div class="kpi-card"><div class="kpi-label">' + t('Host 版本 / Node', 'Host / Node') + '</div><div class="kpi-value" style="font-size:18px">' + esc(d.hostVersion || '0.1.0-native') + '</div><div class="kpi-sub">Node ' + esc(d.nodeVersion || '-') + (d.pid ? (' · PID ' + esc(String(d.pid))) : '') + '</div></div>' +
        '<div class="kpi-card"><div class="kpi-label">' + t('运行时长 / 模型模式', 'Uptime / LLM Mode') + '</div><div class="kpi-value" style="font-size:18px">' + fmtUptime(d.uptimeSec) + '</div><div class="kpi-sub">' + (d.demoLlm ? 'Demo LLM' : 'Real LLM') + (oh ? (' · OAuth ' + (oh.connected || 0) + '/' + (oh.total || 0)) : '') + '</div></div>' +
        '<div class="kpi-card"><div class="kpi-label">' + t('SQLite / Box / 桌面', 'SQLite / Boxes / CUA') + '</div><div class="kpi-value" style="font-size:18px">' + (d.users || 0) + ' ' + t('用户', 'users') + ' · ' + (d.activeDevices || 0) + ' ' + t('设备', 'dev') + '</div><div class="kpi-sub">Mode: ' + esc(d.boxMode || (state.boxConfig && state.boxConfig.mode) || 'host') + ' · Box: ' + boxCount + ' · CUA: ' + compCount + '</div></div>' +
        '</div>' +

        '<div class="card" style="margin-bottom:18px" id="tenantSettingsCard">' +
        '<div class="row" style="justify-content:space-between;margin-bottom:12px">' +
        '<div><div style="font-size:15px;font-weight:600">' + t('租户与主机默认设置', 'Tenant Settings') + '</div><div style="font-size:12.5px;color:var(--text-secondary)">' + t('配置默认时区、本地工具权限上限、通知与输入建议策略', 'Configure host timezone, local tool permission ceiling, notifications & suggestions defaults') + '</div></div>' +
        '<button type="button" class="btn btn-sm" id="saveTenantSettingsBtn">' + t('保存', 'Save') + '</button>' +
        '</div>' +
        '<div class="grid-2">' +
        '<div class="field-group"><label class="field-label">' + t('默认时区 (IANA)', 'Default Timezone') + '</label><input class="input" id="tsTimeZone" value="' + esc(ts.userTimeZone || ts.timeZone || 'Asia/Shanghai') + '" placeholder="Asia/Shanghai / UTC" /></div>' +
        '<div class="field-group"><label class="field-label">' + t('本地工具权限策略', 'Local Tool Permission') + '</label><select class="select" id="tsLocalToolPerm">' +
        '<option value="ask"' + ((ts.localToolPermission || 'ask') === 'ask' ? ' selected' : '') + '>' + t('每次询问 (ask)', 'Ask (ask)') + '</option>' +
        '<option value="always"' + (ts.localToolPermission === 'always' ? ' selected' : '') + '>' + t('始终允许 (always)', 'Always (always)') + '</option>' +
        '<option value="never"' + (ts.localToolPermission === 'never' ? ' selected' : '') + '>' + t('禁止执行 (never)', 'Never (never)') + '</option>' +
        '</select></div>' +
        '<div class="field-group"><label class="field-label">' + t('通知默认频率', 'Notification Frequency') + '</label><select class="select" id="tsNotifFreq">' +
        '<option value="every-reply"' + ((tsNotif.frequency || 'every-reply') === 'every-reply' ? ' selected' : '') + '>' + t('每条回复', 'Every reply') + '</option>' +
        '<option value="task-complete"' + (tsNotif.frequency === 'task-complete' ? ' selected' : '') + '>' + t('仅任务完成', 'Task complete only') + '</option>' +
        '</select></div>' +
        '<div class="field-group" style="display:flex;flex-direction:column;justify-content:center;gap:10px">' +
        '<div class="row">' + switchHtml('tsNotifEnabled', tsNotif.isEnabled !== false) + '<span style="font-size:13px">' + t('默认开启桌面/主机通知', 'Enable notifications by default') + '</span></div>' +
        '<div class="row">' + switchHtml('tsSuggEnabled', tsSugg.enabled !== false) + '<span style="font-size:13px">' + t('默认开启输入建议与补全', 'Enable input suggestions & completion') + '</span></div>' +
        '<div class="row">' + switchHtml('tsHighRiskApproval', ts.highRiskCommandApprovalEnabled !== false) + '<span style="font-size:13px">' + t('高危命令二次审批（仅管理员可关闭）', 'High-risk command approval (admin-only override)') + '</span></div>' +
        '</div>' +
        '</div>' +
        '<div style="border-top:1px solid var(--border);margin-top:14px;padding-top:14px">' +
        '<div style="font-size:13.5px;font-weight:600;margin-bottom:8px">' + t('输入建议默认提示词与常用语', 'Input Suggestions Defaults') + '</div>' +
        '<div class="field-group" style="margin-bottom:10px">' +
        '<div class="row" style="justify-content:space-between"><label class="field-label" style="margin:0">' + t('AI 建议提示词（留空使用内置默认，最多 2000 字）', 'AI Suggestion Prompt (blank = built-in default, max 2000 chars)') + '</label>' +
        '<button type="button" class="btn btn-secondary btn-sm" id="tsSuggAiPromptReset">' + t('恢复默认', 'Reset') + '</button></div>' +
        '<textarea class="input textarea" id="tsSuggAiPrompt" rows="3" maxlength="2000" style="width:100%;margin-top:4px;resize:vertical" placeholder="' + esc(t('例如：偏好简洁直接的研发排障指令，聚焦下一步可执行动作', 'e.g. Prefer concise engineering follow-ups focused on actionable next steps')) + '">' + esc(tsSugg.aiPrompt || '') + '</textarea>' +
        '<div id="tsSuggAiPromptCount" style="font-size:11.5px;color:var(--text-secondary);text-align:right">' + String((tsSugg.aiPrompt || '').length) + ' / 2000</div>' +
        '</div>' +
        '<div class="field-group" style="margin-bottom:10px">' +
        '<div class="row" style="justify-content:space-between"><label class="field-label" style="margin:0">' + t('输入续写补全提示词（留空使用内置默认，最多 2000 字）', 'Inline Completion Prompt (blank = built-in default, max 2000 chars)') + '</label>' +
        '<button type="button" class="btn btn-secondary btn-sm" id="tsSuggCompletionPromptReset">' + t('恢复默认', 'Reset') + '</button></div>' +
        '<textarea class="input textarea" id="tsSuggCompletionPrompt" rows="2" maxlength="2000" style="width:100%;margin-top:4px;resize:vertical" placeholder="' + esc(t('例如：续写保持简短口语化，不超过 12 个字', 'e.g. Keep completions concise and conversational')) + '">' + esc(tsSugg.completionPrompt || '') + '</textarea>' +
        '<div id="tsSuggCompletionPromptCount" style="font-size:11.5px;color:var(--text-secondary);text-align:right">' + String((tsSugg.completionPrompt || '').length) + ' / 2000</div>' +
        '</div>' +
        '<div class="field-group">' +
        '<div class="row" style="justify-content:space-between"><label class="field-label" style="margin:0">' + t('新用户默认常用语（每行一条，最多 50 条）', 'Default Quick Phrases for New Users (one per line, max 50)') + '</label>' +
        '<button type="button" class="btn btn-secondary btn-sm" id="tsSuggQuickPhrasesReset">' + t('恢复默认', 'Reset') + '</button></div>' +
        '<textarea class="input textarea" id="tsSuggQuickPhrases" rows="3" style="width:100%;margin-top:4px;resize:vertical">' + esc((Array.isArray(tsSugg.quickPhrases) ? tsSugg.quickPhrases.map(function (p) { return (p && p.text) ? String(p.text) : ''; }).filter(Boolean) : ['Summarize our status', 'Run checks and report']).join('\\n')) + '</textarea>' +
        '</div>' +
        '<div style="font-size:11.5px;color:var(--text-secondary);margin-top:6px">' + t('优先级：用户自定义 > 后台默认 > 内置默认。后端固定保留 JSON 数组与纯续写后缀输出契约。', 'Priority: user override > host default > built-in default. JSON array & suffix output contracts remain enforced server-side.') + '</div>' +
        '</div>' +
        '</div>' +

        '<div class="card">' +
        '<div class="row" style="justify-content:space-between;align-items:center">' +
        '<div><div style="font-size:14.5px;font-weight:600">' + t('Box 执行环境与健康自检', 'Box Execution Environment & Doctor') + '</div><div style="font-size:12.5px;color:var(--text-secondary)">' + t('已迁移至独立「执行环境」页面统一管理运行模式、宿主权限与 VNC 会话。', 'Mode selection, host permissions & VNC sessions are now managed in Execution Environment.') + '</div></div>' +
        '<button type="button" class="btn btn-secondary btn-sm" id="diagGoExecBtn">' + t('前往执行环境', 'Open Execution Env') + '</button>' +
        '</div>' +
        '</div>';
    } else if (subTab === 'telemetry') {
      var dt = state.diagTurns || {};
      var db = state.diagBench || {};
      var fe = dt.firstEvent || {};
      var fv = dt.firstVisibleText || {};
      var tt = dt.ttft || {};
      var ca = dt.cache || {};
      var fmtOptMs = function (v) { return v == null ? '—' : (Math.round(Number(v)) + 'ms'); };
      var fmtOptPct = function (v) { return v == null ? '—' : (Math.round(Number(v) * 1000) / 10 + '%'); };
      var turnSteps = dt.steps || [];
      var waterfallRows = turnSteps.slice(0, 10).map(function (st) {
        var sg = st.stagesMs || {};
        var tk = st.tokens || {};
        var tot = Math.max(1, Number(sg.totalDurationMs || 1));
        var segs = [
          ['Prompt', sg.promptAssemblyMs, '#64748B'],
          ['First', sg.firstEventMs, '#2563EB'],
          ['Reason', sg.reasoningMs, '#7C3AED'],
          ['Gen', sg.generationMs, '#10B981'],
          ['Tools', sg.toolExecutionMs, '#EA580C']
        ];
        var barHtml = '<div style="display:flex;height:12px;border-radius:6px;overflow:hidden;background:var(--bg-surface-2);min-width:180px">';
        segs.forEach(function (pair) {
          var val = pair[1];
          if (val != null && Number(val) > 0) {
            var pct = Math.max(2, Math.round((Number(val) / tot) * 100));
            barHtml += '<div title="' + pair[0] + ': ' + val + 'ms" style="width:' + pct + '%;background:' + pair[2] + '"></div>';
          }
        });
        barHtml += '</div>';
        var cacheCell = tk.cacheReadReported === true
          ? ('R:' + fmtOptPct(tk.cacheHitRate) + (tk.cacheWriteReported === true && tk.cacheWrite != null ? (' · W:' + tk.cacheWrite) : ''))
          : (tk.cacheWriteReported === true && tk.cacheWrite != null ? ('R:— · W:' + tk.cacheWrite) : '—');
        return (
          '<tr>' +
          '<td class="mono" style="font-size:11.5px">' + esc(st.scenario || '—') + '</td>' +
          '<td class="mono" style="font-size:11.5px">' + esc(st.model || '—') + '</td>' +
          '<td class="mono" style="font-size:11.5px">' + fmtOptMs(sg.firstEventMs) + ' / ' + fmtOptMs(sg.firstVisibleTextMs) + '</td>' +
          '<td class="mono" style="font-size:11.5px">' + fmtOptMs(sg.ttftMs) + ' / ' + fmtOptMs(sg.totalDurationMs) + '</td>' +
          '<td>' + barHtml + '</td>' +
          '<td class="mono" style="font-size:11px">' + esc(st.prefixStatus || '—') + ' · ' + esc(cacheCell) + (st.changedBlocks && st.changedBlocks.length ? (' (' + esc(st.changedBlocks.join(',')) + ')') : '') + '</td>' +
          '</tr>'
        );
      }).join('');

      var benchComps = db.comparisons || [];
      var benchRows = (db.runs || []).slice(0, 12).map(function (br) {
        return (
          '<tr>' +
          '<td class="mono" style="font-size:11.5px">' + esc(br.scenarioId || br.scenario) + '</td>' +
          '<td><span class="badge">' + esc(br.contextTier) + '</span></td>' +
          '<td class="mono" style="font-size:11.5px">' + esc(br.model) + '</td>' +
          '<td class="mono" style="font-size:11.5px">' + esc(br.hostVersion) + '</td>' +
          '<td class="mono" style="font-size:11.5px">' + fmtOptMs(br.firstEventP50Ms) + ' / ' + fmtOptMs(br.firstVisibleP50Ms) + '</td>' +
          '<td class="mono" style="font-size:11.5px">' + fmtOptMs(br.ttftP50Ms) + ' / ' + fmtOptMs(br.ttftP95Ms) + '</td>' +
          '<td class="mono" style="font-size:11.5px">' + fmtOptPct(br.cacheHitRate) + '</td>' +
          '</tr>'
        );
      }).join('');
      var compRows = benchComps.slice(0, 12).map(function (cp) {
        var dl = cp.deltas || {};
        return (
          '<tr>' +
          '<td class="mono" style="font-size:11.5px">' + esc(cp.scenarioId) + ' (' + esc(cp.contextTier) + ')</td>' +
          '<td class="mono" style="font-size:11.5px">' + esc(cp.base.model + '@' + cp.base.hostVersion) + '</td>' +
          '<td class="mono" style="font-size:11.5px">' + esc(cp.candidate.model + '@' + cp.candidate.hostVersion) + '</td>' +
          '<td class="mono" style="font-size:11.5px">' + (dl.ttftP50DeltaMs == null ? '—' : ((dl.ttftP50DeltaMs > 0 ? '+' : '') + Math.round(dl.ttftP50DeltaMs) + 'ms')) + '</td>' +
          '<td class="mono" style="font-size:11.5px">' + (dl.cacheHitRateDelta == null ? '—' : ((dl.cacheHitRateDelta > 0 ? '+' : '') + (dl.cacheHitRateDelta * 100).toFixed(1) + '%')) + '</td>' +
          '<td>' + (cp.regression ? '<span class="badge badge-danger">REGRESSION</span>' : '<span class="badge badge-success">OK</span>') + '</td>' +
          '</tr>'
        );
      }).join('');

      contentHtml =
        '<div class="grid-4" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:10px;margin-bottom:14px">' +
        '<div class="kpi-card"><div class="kpi-label">' + t('首事件 First P50/P95', 'First Event P50/P95') + '</div><div class="kpi-value" style="font-size:17px">' + fmtOptMs(fe.p50Ms) + ' / ' + fmtOptMs(fe.p95Ms) + '</div><div class="kpi-sub">' + t('覆盖率 ', 'Cov ') + fmtOptPct(fe.coverage) + '</div></div>' +
        '<div class="kpi-card"><div class="kpi-label">' + t('首可见文本 P50/P95', 'First Visible P50/P95') + '</div><div class="kpi-value" style="font-size:17px">' + fmtOptMs(fv.p50Ms) + ' / ' + fmtOptMs(fv.p95Ms) + '</div><div class="kpi-sub">' + t('覆盖率 ', 'Cov ') + fmtOptPct(fv.coverage) + '</div></div>' +
        '<div class="kpi-card"><div class="kpi-label">TTFT P50 / P95</div><div class="kpi-value" style="font-size:17px">' + fmtOptMs(tt.p50Ms) + ' / ' + fmtOptMs(tt.p95Ms) + '</div><div class="kpi-sub">' + esc(String(dt.totalSteps || 0)) + ' steps</div></div>' +
        '<div class="kpi-card"><div class="kpi-label">' + t('加权缓存命中 / 读写上报', 'Weighted Cache Hit / R·W Cov') + '</div><div class="kpi-value" style="font-size:17px">' + fmtOptPct(ca.weightedHitRate != null ? ca.weightedHitRate : ca.avgHitRate) + '</div><div class="kpi-sub">' + t('读 ', 'Read ') + fmtOptPct(ca.readCoverage != null ? ca.readCoverage : ca.coverage) + ' · ' + t('写 ', 'Write ') + fmtOptPct(ca.writeCoverage) + '</div></div>' +
        '</div>' +

        '<div class="card" style="margin-bottom:14px">' +
        '<div class="row" style="justify-content:space-between;margin-bottom:10px">' +
        '<div><div style="font-weight:600;font-size:14.5px">' + t('真实请求阶段耗时瀑布图与前缀归因', 'Turn Stage Waterfall & Prefix Attribution') + '</div><div style="font-size:12px;color:var(--text-secondary)">' + t('缺失值保留为 —，严格区分事实指纹与归因推测，不存原始 Prompt 与密钥', 'Missing values preserved as —; facts separated from hypotheses; zero prompts/secrets stored') + '</div></div>' +
        '</div>' +
        '<div class="table-wrap"><table><thead><tr><th>' + t('场景', 'Scenario') + '</th><th>' + t('模型', 'Model') + '</th><th>First / Vis</th><th>TTFT / Total</th><th>' + t('阶段瀑布图', 'Stage Waterfall') + '</th><th>' + t('前缀归因', 'Prefix Status') + '</th></tr></thead><tbody>' +
        (waterfallRows || '<tr><td colspan="6" style="color:var(--text-muted)">' + t('暂无真实对话遥测记录', 'No turn telemetry recorded yet') + '</td></tr>') +
        '</tbody></table></div></div>' +

        '<div class="card">' +
        '<div class="row" style="justify-content:space-between;margin-bottom:10px">' +
        '<div><div style="font-weight:600;font-size:14.5px">' + t('bench:production 同场景模型 / 上下文 / 版本对比与趋势', 'bench:production Same-Scenario Comparison & Trends') + '</div><div style="font-size:12px;color:var(--text-secondary)">' + t('仅使用隔离测试负载对比同场景各上下文尺寸、模型与版本表现', 'Isolated synthetic benchmark aligned by scenario & context tier') + '</div></div>' +
        '<button type="button" class="btn btn-sm" id="runProdBenchBtn">' + t('运行隔离基准快照', 'Run Isolated Bench') + '</button>' +
        '</div>' +
        (compRows ? '<div class="table-wrap" style="margin-bottom:12px"><table><thead><tr><th>' + t('同场景', 'Scenario (Ctx)') + '</th><th>Base</th><th>Candidate</th><th>TTFT P50 Δ</th><th>Cache Δ</th><th>Status</th></tr></thead><tbody>' + compRows + '</tbody></table></div>' : '') +
        '<div class="table-wrap"><table><thead><tr><th>' + t('场景', 'Scenario') + '</th><th>' + t('上下文', 'Context') + '</th><th>' + t('模型', 'Model') + '</th><th>' + t('版本', 'Version') + '</th><th>First / Vis P50</th><th>TTFT P50 / P95</th><th>Cache</th></tr></thead><tbody>' +
        (benchRows || '<tr><td colspan="7" style="color:var(--text-muted)">' + t('点击右上角运行隔离 bench:production 快照', 'Click Run Isolated Bench to generate baseline trends') + '</td></tr>') +
        '</tbody></table></div></div>';
    } else if (subTab === 'health') {
      var dh = state.diagHealth || {};
      var hs = dh.summary || {};
      var es = dh.errorStratification || {};
      var healthRows = (dh.items || []).map(function (it) {
        var bCls = it.status === 'healthy' ? 'badge-success' : it.status === 'unhealthy' ? 'badge-danger' : it.status === 'degraded' ? 'badge-warning' : '';
        return (
          '<tr>' +
          '<td><strong>' + esc(it.name) + '</strong> <span class="badge">' + esc(it.sourceType) + '</span></td>' +
          '<td><span class="badge ' + bCls + '">' + esc(it.status) + '</span></td>' +
          '<td class="mono">' + esc(String(it.totalCalls || 0)) + ' / ' + esc(String(it.errorCalls || 0)) + '</td>' +
          '<td class="mono">' + (it.avgLatencyMs == null ? '—' : (it.avgLatencyMs + 'ms')) + '</td>' +
          '<td class="mono" style="font-size:11.5px">' + esc(it.lastErrorLayer || '—') + '</td>' +
          '</tr>'
        );
      }).join('');
      var alertRows = (dh.alerts || []).map(function (al) {
        var aCls = al.status === 'firing' ? 'badge-danger' : 'badge-success';
        return (
          '<tr>' +
          '<td><span class="badge ' + aCls + '">' + esc(al.status) + '</span></td>' +
          '<td class="mono" style="font-size:11.5px">' + esc(al.kind) + '</td>' +
          '<td class="mono">' + esc(String(al.sampleCount)) + ' (' + esc(String(al.occurrenceCount)) + 'x)</td>' +
          '<td style="font-size:12px">' + esc(al.summary) + (al.recoveryReason ? ('<div style="color:var(--success);font-size:11px">' + esc(al.recoveryReason) + '</div>') : '') + '</td>' +
          '</tr>'
        );
      }).join('');
      var repRows = (state.diagReports || []).map(function (rp) {
        return (
          '<tr>' +
          '<td class="mono" style="font-size:11.5px">' + esc(rp.reportType) + '</td>' +
          '<td class="mono" style="font-size:11.5px">' + esc(rp.periodKey) + '</td>' +
          '<td class="mono" style="font-size:11.5px">' + esc(rp.hostVersion) + '</td>' +
          '<td><span class="badge">' + esc(rp.outboundPolicy) + '</span></td>' +
          '<td style="font-size:11.5px">' + esc(fmtTime(rp.createdAtMs)) + '</td>' +
          '</tr>'
        );
      }).join('');

      contentHtml =
        '<div class="grid-3" style="margin-bottom:14px">' +
        '<div class="kpi-card"><div class="kpi-label">' + t('插件/连接器健康', 'Plugins & Connectors') + '</div><div class="kpi-value" style="font-size:17px">' + (hs.healthy || 0) + ' OK · ' + (hs.degraded || 0) + ' Warn · ' + (hs.unhealthy || 0) + ' Err</div><div class="kpi-sub">Total ' + (hs.total || 0) + '</div></div>' +
        '<div class="kpi-card"><div class="kpi-label">' + t('分层错误数', 'Stratified Errors') + '</div><div class="kpi-value" style="font-size:17px">' + (es.totalErrors || 0) + '</div><div class="kpi-sub">' + esc(Object.keys(es.byLayer || {}).map(function (k) { return k + ':' + es.byLayer[k]; }).join(', ') || 'none') + '</div></div>' +
        '<div class="kpi-card"><div class="kpi-label">' + t('异常告警（合并/冷却/恢复）', 'Anomaly Alerts') + '</div><div class="kpi-value" style="font-size:17px">' + (dh.alerts || []).filter(function (a) { return a.status === 'firing'; }).length + ' ' + t('告警中', 'firing') + '</div><div class="kpi-sub">' + (dh.alerts || []).filter(function (a) { return a.status === 'resolved'; }).length + ' ' + t('已恢复', 'resolved') + '</div></div>' +
        '</div>' +

        '<div class="card" style="margin-bottom:14px">' +
        '<div style="font-weight:600;font-size:14.5px;margin-bottom:8px">' + t('插件与连接器健康状态', 'Plugin & Connector Health') + '</div>' +
        '<div class="table-wrap"><table><thead><tr><th>' + t('组件', 'Component') + '</th><th>' + t('状态', 'Status') + '</th><th>' + t('调用 / 错误', 'Calls / Errors') + '</th><th>' + t('平均延迟', 'Avg Latency') + '</th><th>' + t('最近错误层', 'Last Error Layer') + '</th></tr></thead><tbody>' +
        (healthRows || '<tr><td colspan="5" style="color:var(--text-muted)">' + t('暂无插件或连接器健康记录', 'No plugins or connectors recorded yet') + '</td></tr>') +
        '</tbody></table></div></div>' +

        '<div class="card" style="margin-bottom:14px">' +
        '<div class="row" style="justify-content:space-between;margin-bottom:8px">' +
        '<div style="font-weight:600;font-size:14.5px">' + t('异常告警（样本门限 / 冷却 / 合并 / 自动恢复）', 'Anomaly Alerts (Sample Gate / Cooldown / Merge / Recovery)') + '</div>' +
        '<button type="button" class="btn btn-secondary btn-sm" id="evalDiagAlertsBtn">' + t('执行告警巡检', 'Evaluate Alerts') + '</button>' +
        '</div>' +
        '<div class="table-wrap"><table><thead><tr><th>' + t('状态', 'Status') + '</th><th>' + t('类型', 'Kind') + '</th><th>' + t('样本 / 合并次数', 'Samples / Merged') + '</th><th>' + t('摘要与恢复说明', 'Summary & Recovery') + '</th></tr></thead><tbody>' +
        (alertRows || '<tr><td colspan="4" style="color:var(--text-muted)">' + t('暂无异常告警', 'No alerts fired') + '</td></tr>') +
        '</tbody></table></div></div>' +

        (function () {
          var ds = state.diagScheduler || {};
          var dsc = ds.config || {};
          var dst = ds.state || {};
          var schedErr = state.diagSchedulerError || '';
          var schedOkMsg = state.diagSchedulerSuccess || '';
          if (!ds.available) {
            return (
              '<div class="card" style="margin-bottom:14px">' +
              '<div style="font-weight:600;font-size:14.5px">' + t('后台诊断调度配置', 'Background Diagnostic Scheduler Config') + '</div>' +
              '<div style="font-size:12px;color:var(--text-muted);margin-top:4px">' + t('当前未获取到后台调度器状态', 'Diagnostic scheduler is unavailable') + '</div>' +
              '</div>'
            );
          }
          return (
            '<div class="card" style="margin-bottom:14px" id="diagSchedulerCard">' +
            '<div class="row" style="justify-content:space-between;margin-bottom:10px">' +
            '<div>' +
            '<div style="font-weight:600;font-size:14.5px">' + t('后台诊断调度配置（默认仅本地保存，不外发）', 'Background Diagnostic Scheduler Config (No Outbound by Default)') + '</div>' +
            '<div style="font-size:11.5px;color:var(--text-muted);margin-top:2px">' +
            'running=' + String(Boolean(ds.running)) +
            ' · ver=' + esc(ds.hostVersion || '-') +
            (dst.previousHostVersion ? (' (prev ' + esc(dst.previousHostVersion) + ')') : '') +
            ' · outbound=' + String(Boolean(dsc.outboundEnabled)) +
            (dst.lastTickAtMs ? (' · lastTick=' + esc(fmtTime(dst.lastTickAtMs))) : '') +
            '</div>' +
            '</div>' +
            '<div class="row" style="gap:8px">' +
            '<button type="button" class="btn btn-secondary btn-sm" id="runSchedulerTickBtn">' + t('触发后台巡检', 'Run Scheduler Tick') + '</button>' +
            '<button type="button" class="btn btn-sm" id="saveDiagSchedulerConfigBtn">' + t('保存调度配置', 'Save Scheduler Config') + '</button>' +
            '</div>' +
            '</div>' +
            (schedErr ? '<div id="diagSchedulerFeedback" data-status="error" style="margin-bottom:10px;padding:8px 10px;border-radius:8px;background:var(--danger-bg);color:var(--danger);font-size:12px">' + esc(schedErr) + '</div>' : (schedOkMsg ? '<div id="diagSchedulerFeedback" data-status="ok" style="margin-bottom:10px;padding:8px 10px;border-radius:8px;background:var(--success-bg);color:var(--success);font-size:12px">' + esc(schedOkMsg) + '</div>' : '<div id="diagSchedulerFeedback"></div>')) +
            '<div style="display:flex;flex-wrap:wrap;gap:14px;margin-bottom:12px;font-size:12.5px">' +
            '<div class="row" style="gap:6px">' + switchHtml('diagSchedEnabled', dsc.enabled !== false) + '<span>' + t('启用后台调度', 'Scheduler Enabled') + '</span></div>' +
            '<div class="row" style="gap:6px">' + switchHtml('diagSchedAlertSweep', dsc.alertSweepEnabled !== false) + '<span>' + t('自动告警巡检', 'Alert Sweep') + '</span></div>' +
            '<div class="row" style="gap:6px">' + switchHtml('diagSchedDailyEnabled', dsc.periodicDailyEnabled !== false) + '<span>' + t('自动生成日报', 'Periodic Daily') + '</span></div>' +
            '<div class="row" style="gap:6px">' + switchHtml('diagSchedWeeklyEnabled', dsc.periodicWeeklyEnabled !== false) + '<span>' + t('自动生成周报', 'Periodic Weekly') + '</span></div>' +
            '<div class="row" style="gap:6px">' + switchHtml('diagSchedVersionEnabled', dsc.versionComparisonEnabled !== false) + '<span>' + t('版本变更自动对比', 'Auto Version Compare') + '</span></div>' +
            '</div>' +
            '<div class="grid-3" style="gap:10px">' +
            '<div class="field-group"><label class="field-label">' + t('巡检周期 (ms, >=100)', 'Tick Interval (ms, >=100)') + '</label><input class="input mono" type="number" id="diagSchedTickMs" value="' + esc(String(dsc.tickIntervalMs != null ? dsc.tickIntervalMs : 300000)) + '" /></div>' +
            '<div class="field-group"><label class="field-label">' + t('限流最小间隔 (ms, >=0)', 'Min Run Interval (ms, >=0)') + '</label><input class="input mono" type="number" id="diagSchedMinRunMs" value="' + esc(String(dsc.minRunIntervalMs != null ? dsc.minRunIntervalMs : 60000)) + '" /></div>' +
            '<div class="field-group"><label class="field-label">' + t('告警最小样本 (>=1)', 'Alert Min Samples (>=1)') + '</label><input class="input mono" type="number" id="diagSchedAlertMinSamples" value="' + esc(String(dsc.alertMinSamples != null ? dsc.alertMinSamples : 5)) + '" /></div>' +
            '<div class="field-group"><label class="field-label">' + t('告警冷却期 (ms, >=0)', 'Alert Cooldown (ms, >=0)') + '</label><input class="input mono" type="number" id="diagSchedAlertCooldownMs" value="' + esc(String(dsc.alertCooldownMs != null ? dsc.alertCooldownMs : 900000)) + '" /></div>' +
            '<div class="field-group"><label class="field-label">' + t('版报最小样本 (>=1)', 'Version Min Samples (>=1)') + '</label><input class="input mono" type="number" id="diagSchedVerMinSamples" value="' + esc(String(dsc.versionMinSamplesPerVersion != null ? dsc.versionMinSamplesPerVersion : 5)) + '" /></div>' +
            '<div class="field-group"><label class="field-label">' + t('版报冷却期 (ms, >=0)', 'Version Cooldown (ms, >=0)') + '</label><input class="input mono" type="number" id="diagSchedVerCooldownMs" value="' + esc(String(dsc.versionReportCooldownMs != null ? dsc.versionReportCooldownMs : 21600000)) + '" /></div>' +
            '<div class="field-group"><label class="field-label">' + t('过期清理天数 (>=1)', 'Retention Days (>=1)') + '</label><input class="input mono" type="number" id="diagSchedRetentionDays" value="' + esc(String(dsc.reportRetentionDays != null ? dsc.reportRetentionDays : 90)) + '" /></div>' +
            '<div class="field-group"><label class="field-label">' + t('报告统计时区 (IANA)', 'Report TimeZone') + '</label><input class="input mono" id="diagSchedTimeZone" value="' + esc(String(dsc.timeZone || 'UTC')) + '" /></div>' +
            '<div class="field-group"><label class="field-label">' + t('外发策略（锁定默认不外发）', 'Outbound Policy') + '</label><div class="mono" style="padding:8px 10px;border:1px solid var(--border);border-radius:8px;font-size:12px;color:var(--text-muted)">disabled_by_default (false)</div></div>' +
            '</div>' +
            '</div>'
          );
        })() +

        '<div class="card">' +
        '<div class="row" style="justify-content:space-between;margin-bottom:8px">' +
        '<div><div style="font-weight:600;font-size:14.5px">' + t('定期与版本性能报告（默认仅本地保存不外发）', 'Periodic & Version Reports (No Outbound by Default)') + '</div></div>' +
        '<div class="row" style="gap:8px">' +
        '<button type="button" class="btn btn-secondary btn-sm" id="genDailyDiagReportBtn">' + t('生成日报', 'Generate Daily') + '</button>' +
        '<button type="button" class="btn btn-sm" id="genVersionDiagReportBtn">' + t('生成版本报告', 'Generate Version Report') + '</button>' +
        '</div></div>' +
        '<div class="table-wrap"><table><thead><tr><th>' + t('类型', 'Type') + '</th><th>' + t('周期 / 版本', 'Period / Version') + '</th><th>' + t('主机版本', 'Host Version') + '</th><th>' + t('外发策略', 'Outbound Policy') + '</th><th>' + t('生成时间', 'Created') + '</th></tr></thead><tbody>' +
        (repRows || '<tr><td colspan="5" style="color:var(--text-muted)">' + t('暂无本地诊断报告', 'No local reports generated yet') + '</td></tr>') +
        '</tbody></table></div></div>';
    } else if (subTab === 'backup') {
      contentHtml =
        '<div class="grid-2">' +
        '<div class="card">' +
        '<div style="font-size:15px;font-weight:600;margin-bottom:8px">' + t('导出配置备份', 'Export Configuration Backup') + '</div>' +
        '<p style="font-size:13px;color:var(--text-secondary);margin:0 0 14px;line-height:1.5">' + t('将 Bot、模型路由、连接器、技能、定时任务、自动审批规则、Webhook 与系统设置导出为完整 JSON 快照。默认脱敏凭据，仅勾选下方开关时包含 API Key / Webhook Secret。', 'Download Bots, model routing, connectors, skills, automations, auto-approve rules, webhooks & settings. Credentials are redacted unless explicitly included below.') + '</p>' +
        '<div class="row" style="justify-content:space-between">' +
        '<div class="row">' + switchHtml('exportIncludeCreds', false) + '<span style="font-size:12.5px">' + t('显式包含 API Key 与 Webhook Secret', 'Explicitly include API keys & secrets') + '</span></div>' +
        '<button type="button" class="btn btn-sm" id="exportBackupBtn">' + t('导出', 'Export') + '</button>' +
        '</div>' +
        '</div>' +

        '<div class="card">' +
        '<div style="font-size:15px;font-weight:600;margin-bottom:8px">' + t('恢复配置（预检确认）', 'Restore Configuration (with Preview)') + '</div>' +
        '<p style="font-size:13px;color:var(--text-secondary);margin:0 0 14px;line-height:1.5">' + t('选择之前导出的 RokBot Host JSON 备份文件。系统将先调用预检接口解析内容数量，经确认后再执行恢复。', 'Select a RokBot Host JSON backup. We first run a server preview showing item counts and only restore after confirmation.') + '</p>' +
        '<div class="row">' +
        '<input type="file" id="restoreFileInput" accept=".json,application/json" style="flex:1;font-size:12.5px" />' +
        '<button type="button" class="btn btn-secondary btn-sm" id="restoreBackupBtn">' + t('预检并恢复', 'Preview & Restore') + '</button>' +
        '</div>' +
        '</div>' +
        '</div>';
    } else {
      contentHtml = (function () {
        var tab = state.legacyMigrateTab || 'remote';
        var pv = state.legacyMigratePreview;
        var res = state.legacyMigrateResult;
        var busy = Boolean(state.legacyMigrateBusy);
        var rd = state.legacyMigrateRemoteDraft;
        var ad = state.legacyMigrateArchiveDraft;
        var sectionItems = [
          ['modelRouting', t('模型路由与 API Key', 'Model Routing & API Keys')],
          ['externalServices', t('语音/搜索/媒体服务', 'Voice / Speech / Media')],
          ['users', t('多用户账号', 'Users')],
          ['agents', t('Bot 与头像', 'Bots & Avatars')],
          ['transcripts', t('聊天记录', 'Chat Transcripts')],
          ['memories', t('长期记忆', 'Memories')],
          ['attachments', t('附件文件', 'Attachments')],
          ['skills', t('技能', 'Skills')],
          ['automations', t('定时任务', 'Automations')],
          ['connectors', t('连接器', 'Connectors')],
          ['autoApproveRules', t('自动审批规则', 'Auto-approve Rules')],
          ['webhooks', t('Webhook', 'Webhooks')],
          ['canvases', t('画布', 'Canvases')],
          ['proactive', t('主动消息', 'Proactive')],
          ['settings', t('系统设置', 'Settings')]
        ];

        var html = '<div class="card" id="legacyMigrateCard">' +
          '<div class="row" style="justify-content:space-between;align-items:flex-start;margin-bottom:12px">' +
          '<div>' +
          '<div style="font-weight:600;font-size:15px">' + t('从旧版 Host 一键迁移', 'One-Click Migrate from Legacy Host') + '</div>' +
          '<div style="font-size:12.5px;color:var(--text-secondary);margin-top:2px">' + t('支持在线拉取（含 API Key、Bot、历史消息、附件与配置）及离线导入旧版 rokbot_host-data.tgz / ZIP / 数据目录。', 'Pull online (including API keys, bots, transcripts & attachments) or import an offline rokbot_host-data.tgz / ZIP / data directory.') + '</div>' +
          '</div>' +
          '<div style="row-gap:4px">' +
          '<div class="row" style="gap:6px">' +
          '<button type="button" class="btn btn-sm' + (tab === 'remote' ? '' : ' btn-secondary') + '" id="legacyMigTabRemote">' + t('在线一键迁移', 'Online Pull') + '</button>' +
          '<button type="button" class="btn btn-sm' + (tab === 'archive' ? '' : ' btn-secondary') + '" id="legacyMigTabArchive">' + t('离线备份包 / 目录', 'Offline Archive / Dir') + '</button>' +
          '</div>' +
          '</div>' +
          '</div>' +
          '<div id="legacyMigrateGuide" style="margin-bottom:14px;padding:10px 12px;border-radius:10px;background:var(--surface-secondary,rgba(128,128,128,0.08));border:1px solid var(--border);font-size:12.5px;line-height:1.55">' +
          '<div style="font-weight:600;margin-bottom:4px">' + t('迁移方式建议与注意事项', 'Migration Guide & Tips') + '</div>' +
          '<div>• ' + t('小型实例（≤500 MB）：可直接使用下方「在线一键迁移」或上传 .tgz / .zip 备份包。', 'Small instances (<=500 MB): use Online Pull or upload a .tgz / .zip archive below.') + '</div>' +
          '<div>• ' + t('大型生产实例 / Docker 迁宿主机 / 需保留原管理员密码与已配对设备：推荐使用「服务端本地路径」或 CLI：', 'Large production instances / Docker-to-host / preserve primary password & devices: use Server Local Path or CLI:') + '</div>' +
          '<div class="mono" style="margin:4px 0 4px 12px;font-size:11.5px;color:var(--text-secondary);word-break:break-all">rokbot-host migrate-legacy --from &lt;dir&gt; --data &lt;data&gt; --conflict overwrite --include-usage --preserve-primary-password --include-devices --rewrite-docker-host</div>' +
          '<div>• ' + t('快照旧版 Docker 数据时请排除 tool-execution-journal、conversation-blobs.db* 等大体积缓存；定时任务导入后默认暂停防双跑（建议先 --dry-run 预检）。完整步骤见 docs/MIGRATION.md。', 'Exclude tool-execution-journal and conversation-blobs.db* when snapshotting legacy Docker volumes; imported automations are paused by default to prevent duplicate runs (preview with --dry-run first). See docs/MIGRATION.md.') + '</div>' +
          '</div>';

        if (tab === 'remote') {
          html += '<div class="grid-3" style="margin-bottom:10px">' +
            '<div class="field-group"><label class="field-label">' + t('旧版 Host 地址', 'Legacy Host URL') + '</label><input class="input mono" id="lmRemoteUrl" value="' + esc(rd.baseUrl || '') + '" placeholder="http://192.168.1.10:3000" /></div>' +
            '<div class="field-group"><label class="field-label">' + t('管理员用户名（可选）', 'Admin Username (optional)') + '</label><input class="input" id="lmRemoteUser" value="' + esc(rd.username || '') + '" placeholder="admin" /></div>' +
            '<div class="field-group"><label class="field-label">' + t('管理员密码', 'Admin Password') + '</label><input class="input" id="lmRemotePass" type="password" value="' + esc(rd.password || '') + '" placeholder="••••••••" /></div>' +
            '</div>' +
            '<div class="row" style="flex-wrap:wrap;gap:14px;margin-bottom:12px">' +
            checkboxHtml('lmIncludeCreds', rd.includeCredentials !== false, t('包含 API Key 与凭据', 'Include API keys & secrets')) +
            checkboxHtml('lmIncludeTranscripts', rd.includeTranscripts !== false, t('导入聊天记录', 'Include transcripts')) +
            checkboxHtml('lmIncludeAttachments', rd.includeAttachments !== false, t('导入附件与头像', 'Include attachments & avatars')) +
            checkboxHtml('lmPauseAutos', rd.pauseImportedAutomations !== false, t('定时任务默认暂停', 'Pause imported automations')) +
            checkboxHtml('lmRemoteRewriteDocker', Boolean(rd.rewriteDockerInternalHost), t('将 host.docker.internal 改写为 127.0.0.1', 'Rewrite host.docker.internal -> 127.0.0.1')) +
            '</div>' +
            '<div class="row" style="gap:8px">' +
            '<button type="button" class="btn btn-secondary btn-sm" id="lmRemotePreviewBtn"' + (busy ? ' disabled' : '') + '>' + t('连接并预览', 'Connect & Preview') + '</button>' +
            '<button type="button" class="btn btn-sm" id="lmRemoteDirectBtn"' + (busy ? ' disabled' : '') + '>' + t('一键完整迁移', 'One-Click Full Migrate') + '</button>' +
            '</div>';
        } else {
          html += '<div class="grid-2" style="margin-bottom:10px">' +
            '<div class="field-group"><label class="field-label">' + t('上传旧版备份文件 (.tgz / .tar.gz / .zip / .json)', 'Upload Archive (.tgz / .tar.gz / .zip / .json)') + '</label><input type="file" id="lmArchiveFile" accept=".tgz,.tar.gz,.tar,.zip,.json" style="font-size:12.5px;width:100%" /></div>' +
            '<div class="field-group"><label class="field-label">' + t('或填写服务端本地路径 / backup.py 目录', 'Or Server Local Path / Data Dir') + '</label><input class="input mono" id="lmLocalPath" value="' + esc(ad.localPath || '') + '" placeholder="/data-legacy 或 /backup/rokbot_host-data.tgz" /></div>' +
            '</div>' +
            '<div class="row" style="flex-wrap:wrap;gap:14px;margin-bottom:12px">' +
            checkboxHtml('lmArchTranscripts', ad.includeTranscripts !== false, t('导入聊天记录', 'Include transcripts')) +
            checkboxHtml('lmArchAttachments', ad.includeAttachments !== false, t('导入附件与头像', 'Include attachments & avatars')) +
            checkboxHtml('lmArchUsage', Boolean(ad.includeUsage), t('导入历史用量', 'Include usage history')) +
            checkboxHtml('lmArchDevices', Boolean(ad.includeDevices), t('保留活跃已配对设备', 'Include active paired devices')) +
            checkboxHtml('lmArchRewriteDocker', Boolean(ad.rewriteDockerInternalHost), t('宿主机部署：将 host.docker.internal 改写为 127.0.0.1', 'Rewrite host.docker.internal -> 127.0.0.1')) +
            checkboxHtml('lmArchPauseAutos', ad.pauseImportedAutomations !== false, t('定时任务默认暂停', 'Pause imported automations')) +
            '</div>' +
            '<div class="row" style="gap:8px">' +
            '<button type="button" class="btn btn-sm" id="lmArchivePreviewBtn"' + (busy ? ' disabled' : '') + '>' + t('解析预览', 'Parse & Preview') + '</button>' +
            '</div>';
        }

        if (pv) {
          var c = pv.counts || {};
          var badgeText = pv.sourceKind === 'remote-full'
            ? t('完整在线迁移（含 API Key）', 'Full Online Export (with API Keys)')
            : pv.sourceKind === 'remote-compat'
              ? t('兼容在线模式（API Key 需补填）', 'Compat Online Mode (fill missing keys)')
              : t('离线包解析: ', 'Offline Source: ') + esc(pv.sourceKind || '');
          html += '<div style="margin-top:16px;padding-top:14px;border-top:1px solid var(--border)">' +
            '<div class="row" style="justify-content:space-between;margin-bottom:10px">' +
            '<div style="font-weight:600">' + t('迁移预览', 'Migration Preview') + ' <span style="font-size:12px;font-weight:500;color:var(--blue-accent);margin-left:8px">' + badgeText + '</span></div>' +
            '<div class="row" style="gap:8px">' +
            '<select class="select" id="lmConflictStrategy" style="width:auto;padding:4px 8px;font-size:12.5px">' +
            '<option value="merge">' + t('合并 (merge)', 'Merge') + '</option>' +
            '<option value="overwrite">' + t('覆盖 (overwrite)', 'Overwrite') + '</option>' +
            '<option value="skip">' + t('跳过已存在 (skip)', 'Skip existing') + '</option>' +
            '</select>' +
            '<button type="button" class="btn btn-sm" id="lmConfirmImportBtn"' + (busy ? ' disabled' : '') + '>' + t('确认一键导入', 'Confirm One-Click Import') + '</button>' +
            '</div>' +
            '</div>' +
            '<div style="font-size:12.5px;color:var(--text-secondary);margin-bottom:10px">' +
            'Providers=' + (c.providers || 0) + ' · Profiles=' + (c.profiles || 0) +
            ' · Users=' + (c.users || 0) + ' · Bots=' + (c.agents || 0) +
            ' · Messages=' + (c.transcripts || 0) + ' · Memories=' + (c.memories || 0) +
            ' · Attachments=' + (c.attachments || 0) + ' · Skills=' + (c.skills || 0) +
            ' · Automations=' + (c.automations || 0) + ' · Connectors=' + (c.connectors || 0) +
            ' · Rules=' + (c.autoApproveRules || 0) + ' · Webhooks=' + (c.webhooks || 0) +
            ' · Canvases=' + (c.canvases || 0) +
            '</div>';

          if (pv.providers && pv.providers.length > 0) {
            html += '<div style="margin-bottom:10px"><div style="font-size:12.5px;font-weight:600;margin-bottom:6px">' + t('模型服务商与 API Key 状态', 'Model Providers & API Key Status') + '</div>';
            for (var pi = 0; pi < pv.providers.length; pi++) {
              var pr = pv.providers[pi];
              html += '<div class="row" style="justify-content:space-between;gap:10px;padding:6px 0;border-bottom:1px solid var(--border-subtle);font-size:12.5px">' +
                '<div><strong>' + esc(pr.name) + '</strong> <span style="color:var(--text-secondary)">(' + esc(pr.apiFormat) + ' · ' + esc(pr.baseUrl) + ')</span></div>' +
                (pr.hasApiKey
                  ? '<span style="color:var(--success);font-weight:600">' + t('✓ 已包含 API Key', '✓ Key included') + '</span>'
                  : '<input class="input" type="password" data-lm-apikey="' + esc(pr.id) + '" value="' + esc((state.legacyMigrateOverrides && state.legacyMigrateOverrides[pr.id]) || '') + '" placeholder="' + t('补填 API Key', 'Fill API Key') + '" style="max-width:240px;padding:4px 8px;font-size:12px" />') +
                '</div>';
            }
            html += '</div>';
          }

          html += '<div style="display:flex;flex-wrap:wrap;gap:10px;margin-bottom:10px">';
          for (var si = 0; si < sectionItems.length; si++) {
            html += checkboxHtml('', true, sectionItems[si][1], 'data-lm-section="' + sectionItems[si][0] + '"');
          }
          html += '</div>';

          if (pv.warnings && pv.warnings.length > 0) {
            html += '<div style="background:var(--warning-bg);border:1px solid rgba(217,119,6,0.3);border-radius:10px;padding:8px 11px;font-size:12px;color:var(--warning)">';
            for (var wi = 0; wi < pv.warnings.length; wi++) {
              html += '<div>• ' + esc(pv.warnings[wi]) + '</div>';
            }
            html += '</div>';
          }
          html += '</div>';
        }

        if (res && res.restored) {
          var rr = res.restored;
          var extraParts = [];
          if (rr.assets) extraParts.push('assets=' + rr.assets);
          if (rr.tasks) extraParts.push('tasks=' + rr.tasks);
          if (rr.voiceCalls) extraParts.push('voiceCalls=' + rr.voiceCalls);
          if (rr.devices) extraParts.push('devices=' + rr.devices);
          if (rr.suggestionHabits) extraParts.push('habits=' + rr.suggestionHabits);
          if (rr.usage) extraParts.push('usage=' + rr.usage);
          html += '<div style="margin-top:12px;padding:10px 12px;border-radius:10px;background:var(--success-bg);border:1px solid rgba(22,163,74,0.3);font-size:12.5px">' +
            '<div style="font-weight:600;color:var(--success);margin-bottom:4px">' + t('迁移完成', 'Migration Complete') + ' (' + esc(res.sourceKind || '') + ')</div>' +
            '<div>models=' + (rr.modelRouting || 0) + ' (keys=' + (rr.modelProvidersWithKeys || 0) + ')' +
            ', users=' + (rr.users || 0) + ', bots=' + (rr.agents || 0) +
            ', msgs=' + (rr.transcripts || 0) + ', memories=' + (rr.memories || 0) +
            ', attachments=' + (rr.attachments || 0) + ', avatars=' + (rr.avatars || 0) +
            ', skills=' + (rr.skills || 0) + ', autos=' + (rr.automations || 0) +
            ', conns=' + (rr.connectors || 0) + ', rules=' + (rr.autoApproveRules || 0) +
            ', hooks=' + (rr.webhooks || 0) + ', canvases=' + (rr.canvases || 0) +
            ', extSvc=' + (rr.externalServices || 0) +
            (extraParts.length ? (', ' + extraParts.join(', ')) : '') + '</div>';
          if (res.warnings && res.warnings.length > 0) {
            html += '<div style="margin-top:8px;padding-top:6px;border-top:1px solid rgba(217,119,6,0.25);color:var(--warning);font-size:12px">';
            for (var rwi = 0; rwi < res.warnings.length; rwi++) {
              html += '<div>• ' + esc(res.warnings[rwi]) + '</div>';
            }
            html += '</div>';
          }
          html += '</div>';
        }

        html += '</div>';
        return html;
      })();
    }

    return (
      '<section data-page="diagnostics">' +
      '<div class="page-header">' +
      '<div><h1 class="page-title">' + t('备份与诊断', 'Backup & Diagnostics') + '</h1><p class="page-sub">' + t('系统运行状态监控、热重载、租户默认设置、JSON 快照备份与旧版 Host 迁移', 'Host diagnostics, hot-reload, tenant settings, JSON backup/restore & legacy migration') + '</p></div>' +
      '<button type="button" class="btn btn-secondary btn-sm" id="diagHotReloadBtn">' + t('重载', 'Reload') + '</button>' +
      '</div>' +

      '<div class="subtab-bar">' +
      '<button type="button" class="subtab-btn' + (subTab === 'system' ? ' active' : '') + '" data-diag-tab="system">' + t('系统状态', 'System') + '</button>' +
      '<button type="button" class="subtab-btn' + (subTab === 'telemetry' ? ' active' : '') + '" data-diag-tab="telemetry">' + t('性能瀑布图与基准', 'Waterfall & Bench') + '</button>' +
      '<button type="button" class="subtab-btn' + (subTab === 'health' ? ' active' : '') + '" data-diag-tab="health">' + t('健康、告警与报告', 'Health & Reports') + '</button>' +
      '<button type="button" class="subtab-btn' + (subTab === 'backup' ? ' active' : '') + '" data-diag-tab="backup">' + t('备份与恢复', 'Backup & Restore') + '</button>' +
      '<button type="button" class="subtab-btn' + (subTab === 'migrate' ? ' active' : '') + '" data-diag-tab="migrate">' + t('旧版迁移', 'Legacy Migrate') + '</button>' +
      '</div>' +

      contentHtml +
      '</section>'
    );
  }

  function bindDiagnosticsEvents() {
    var tabBtns = document.querySelectorAll('[data-diag-tab]');
    for (var ti = 0; ti < tabBtns.length; ti++) {
      tabBtns[ti].onclick = function () {
        opsSyncMigrateDraftsFromDom();
        state.diagSubTab = this.getAttribute('data-diag-tab');
        renderPartial();
      };
    }

    var hotReloadBtn = document.getElementById('diagHotReloadBtn');
    if (hotReloadBtn) hotReloadBtn.onclick = async function () {
      try {
        var res = await api('/reload', { method: 'POST', body: JSON.stringify({ scope: 'all' }) });
        toast(t('已热重载配置 (PID ', 'Hot-reloaded config (PID ') + (res.pid || '-') + ')', 'success');
        await loadDiagnostics();
        renderPartial();
      } catch (e) { toast(e.message, 'danger'); }
    };

    var goExec = document.getElementById('diagGoExecBtn');
    if (goExec) goExec.onclick = function () { navigate('execution'); };

    var runBenchBtn = document.getElementById('runProdBenchBtn');
    if (runBenchBtn) runBenchBtn.onclick = async function () {
      try {
        await api('/diagnostics/bench/run', { method: 'POST', body: JSON.stringify({ runsPerCell: 2 }) });
        toast(t('隔离 bench:production 快照已完成', 'Isolated bench:production snapshot saved'), 'success');
        await loadDiagnostics();
        renderPartial();
      } catch (e) { toast(e.message, 'danger'); }
    };

    var evalAlertsBtn = document.getElementById('evalDiagAlertsBtn');
    if (evalAlertsBtn) evalAlertsBtn.onclick = async function () {
      try {
        await api('/diagnostics/alerts/evaluate', { method: 'POST', body: '{}' });
        toast(t('告警巡检已完成', 'Alert sweep completed'), 'success');
        await loadDiagnostics();
        renderPartial();
      } catch (e) { toast(e.message, 'danger'); }
    };

    var genDailyBtn = document.getElementById('genDailyDiagReportBtn');
    if (genDailyBtn) genDailyBtn.onclick = async function () {
      try {
        await api('/diagnostics/reports/generate', { method: 'POST', body: JSON.stringify({ reportType: 'periodic_daily' }) });
        toast(t('本地日报已生成（默认不外发）', 'Local daily report generated (no outbound)'), 'success');
        await loadDiagnostics();
        renderPartial();
      } catch (e) { toast(e.message, 'danger'); }
    };

    var genVerBtn = document.getElementById('genVersionDiagReportBtn');
    if (genVerBtn) genVerBtn.onclick = async function () {
      try {
        await api('/diagnostics/reports/generate', { method: 'POST', body: JSON.stringify({ reportType: 'version_comparison' }) });
        toast(t('版本性能报告已生成（默认不外发）', 'Version report generated (no outbound)'), 'success');
        await loadDiagnostics();
        renderPartial();
      } catch (e) { toast(e.message, 'danger'); }
    };

    var saveSchedBtn = document.getElementById('saveDiagSchedulerConfigBtn');
    if (saveSchedBtn) saveSchedBtn.onclick = async function () {
      var readIntField = function (id, label, minV, maxV) {
        var el = document.getElementById(id);
        var n = Number(el ? el.value : '');
        if (!Number.isFinite(n) || n < minV || n > maxV) {
          throw new Error(label + ' (' + minV + '..' + maxV + ')');
        }
        return Math.floor(n);
      };
      try {
        var tzEl = document.getElementById('diagSchedTimeZone');
        var patch = {
          enabled: Boolean(document.getElementById('diagSchedEnabled') && document.getElementById('diagSchedEnabled').checked),
          alertSweepEnabled: Boolean(document.getElementById('diagSchedAlertSweep') && document.getElementById('diagSchedAlertSweep').checked),
          periodicDailyEnabled: Boolean(document.getElementById('diagSchedDailyEnabled') && document.getElementById('diagSchedDailyEnabled').checked),
          periodicWeeklyEnabled: Boolean(document.getElementById('diagSchedWeeklyEnabled') && document.getElementById('diagSchedWeeklyEnabled').checked),
          versionComparisonEnabled: Boolean(document.getElementById('diagSchedVersionEnabled') && document.getElementById('diagSchedVersionEnabled').checked),
          tickIntervalMs: readIntField('diagSchedTickMs', 'tickIntervalMs', 100, 86400000),
          minRunIntervalMs: readIntField('diagSchedMinRunMs', 'minRunIntervalMs', 0, 86400000),
          alertMinSamples: readIntField('diagSchedAlertMinSamples', 'alertMinSamples', 1, 10000),
          alertCooldownMs: readIntField('diagSchedAlertCooldownMs', 'alertCooldownMs', 0, 7 * 86400000),
          versionMinSamplesPerVersion: readIntField('diagSchedVerMinSamples', 'versionMinSamplesPerVersion', 1, 10000),
          versionReportCooldownMs: readIntField('diagSchedVerCooldownMs', 'versionReportCooldownMs', 0, 30 * 86400000),
          reportRetentionDays: readIntField('diagSchedRetentionDays', 'reportRetentionDays', 1, 3650),
          timeZone: String(tzEl ? tzEl.value : 'UTC').trim() || 'UTC',
          outboundEnabled: false
        };
        await api('/diagnostics/scheduler', { method: 'PUT', body: JSON.stringify(patch) });
        state.diagSchedulerError = '';
        state.diagSchedulerSuccess = t('后台调度配置已保存并回读（默认不外发）', 'Scheduler config saved and reloaded (no outbound)');
        toast(state.diagSchedulerSuccess, 'success');
        await loadDiagnostics();
        renderPartial();
      } catch (e) {
        state.diagSchedulerSuccess = '';
        state.diagSchedulerError = e && e.message ? e.message : String(e);
        toast(state.diagSchedulerError, 'danger');
        renderPartial();
      }
    };

    var schedTickBtn = document.getElementById('runSchedulerTickBtn');
    if (schedTickBtn) schedTickBtn.onclick = async function () {
      try {
        await api('/diagnostics/scheduler/tick', { method: 'POST', body: JSON.stringify({ force: true }) });
        state.diagSchedulerError = '';
        state.diagSchedulerSuccess = t('后台诊断调度已执行', 'Diagnostic scheduler tick finished');
        toast(state.diagSchedulerSuccess, 'success');
        await loadDiagnostics();
        renderPartial();
      } catch (e) {
        state.diagSchedulerSuccess = '';
        state.diagSchedulerError = e && e.message ? e.message : String(e);
        toast(state.diagSchedulerError, 'danger');
        renderPartial();
      }
    };

    var bindCounter = function (id, countId, resetId, resetVal) {
      var ta = document.getElementById(id);
      var cnt = document.getElementById(countId);
      var rst = document.getElementById(resetId);
      if (ta && cnt) {
        ta.oninput = function () { cnt.textContent = String((ta.value || '').length) + ' / 2000'; };
      }
      if (ta && rst) {
        rst.onclick = function () {
          ta.value = resetVal;
          if (cnt) cnt.textContent = String((ta.value || '').length) + ' / 2000';
        };
      }
    };
    bindCounter('tsSuggAiPrompt', 'tsSuggAiPromptCount', 'tsSuggAiPromptReset', '');
    bindCounter('tsSuggCompletionPrompt', 'tsSuggCompletionPromptCount', 'tsSuggCompletionPromptReset', '');
    var qpRst = document.getElementById('tsSuggQuickPhrasesReset');
    if (qpRst) qpRst.onclick = function () {
      var qpEl = document.getElementById('tsSuggQuickPhrases');
      if (qpEl) qpEl.value = 'Summarize our status\\nRun checks and report';
    };

    var saveTsBtn = document.getElementById('saveTenantSettingsBtn');
    if (saveTsBtn) saveTsBtn.onclick = async function () {
      var tzVal = (document.getElementById('tsTimeZone').value || 'Asia/Shanghai').trim();
      var aiPromptEl = document.getElementById('tsSuggAiPrompt');
      var compPromptEl = document.getElementById('tsSuggCompletionPrompt');
      var qpEl = document.getElementById('tsSuggQuickPhrases');
      var parsedPhrases = qpEl
        ? String(qpEl.value || '').split(/\\r?\\n/).map(function (s) { return s.trim(); }).filter(Boolean).slice(0, 50).map(function (text, idx) {
            return { id: 'qp-def-' + (idx + 1), text: text };
          })
        : undefined;
      var curSugg = (state.tenantSettings && state.tenantSettings.suggestions) || {};
      var suggEnabledVal = Boolean(document.getElementById('tsSuggEnabled').checked);
      var patch = {
        userTimeZone: tzVal,
        timeZone: tzVal,
        localToolPermission: document.getElementById('tsLocalToolPerm').value,
        highRiskCommandApprovalEnabled: Boolean(document.getElementById('tsHighRiskApproval').checked),
        notifications: {
          isEnabled: Boolean(document.getElementById('tsNotifEnabled').checked),
          frequency: document.getElementById('tsNotifFreq').value
        },
        suggestions: Object.assign({}, curSugg, {
          enabled: suggEnabledVal,
          aiEnabled: suggEnabledVal,
          aiPrompt: aiPromptEl ? String(aiPromptEl.value || '').trim() : (curSugg.aiPrompt || ''),
          completionPrompt: compPromptEl ? String(compPromptEl.value || '').trim() : (curSugg.completionPrompt || ''),
          quickPhrases: parsedPhrases !== undefined ? parsedPhrases : curSugg.quickPhrases
        })
      };
      try {
        state.tenantSettings = await api('/tenant-settings', { method: 'PUT', body: JSON.stringify(patch) });
        toast(t('租户设置已保存', 'Tenant settings saved'), 'success');
        renderPartial();
      } catch (e) { toast(e.message, 'danger'); }
    };

    var expBtn = document.getElementById('exportBackupBtn');
    if (expBtn) expBtn.onclick = async function () {
      var inc = document.getElementById('exportIncludeCreds') && document.getElementById('exportIncludeCreds').checked;
      try {
        var bundle = await api('/backup/export?includeCredentials=' + (inc ? '1' : '0'));
        var blob = new Blob([JSON.stringify(bundle, null, 2)], { type: 'application/json' });
        var objUrl = URL.createObjectURL(blob);
        var a = document.createElement('a');
        a.href = objUrl;
        a.download = 'rokbot-host-backup-' + new Date().toISOString().slice(0, 10) + '.json';
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        setTimeout(function () { try { URL.revokeObjectURL(objUrl); } catch (e) {} }, 2000);
        toast(t('配置备份已导出', 'Backup exported'), 'success');
      } catch (e) { toast(e.message, 'danger'); }
    };

    var resBtn = document.getElementById('restoreBackupBtn');
    if (resBtn) resBtn.onclick = async function () {
      var inp = document.getElementById('restoreFileInput');
      var file = inp && inp.files && inp.files[0];
      if (!file) return toast(t('请先选择备份 JSON 文件', 'Select a backup JSON file first'), 'danger');
      resBtn.disabled = true;
      try {
        var text = await file.text();
        var parsed = JSON.parse(text);
        var pv = await api('/backup/preview', { method: 'POST', body: JSON.stringify(parsed) });
        var s = (pv && pv.summary) || {};
        var detailLines = [
          'Bots: ' + (s.agents || 0),
          t('模型路由', 'Model Routing') + ': ' + (pv.legacyFormat ? (s.providers || 0) + ' providers' : (s.modelRouting ? '✓' : '0')),
          t('连接器', 'Connectors') + ': ' + (s.connectors || 0),
          t('技能', 'Skills') + ': ' + (s.skills || 0),
          t('定时任务', 'Automations') + ': ' + (s.automations || 0),
          t('审批规则', 'Rules') + ': ' + (s.autoApproveRules || 0),
          'Webhooks: ' + (s.webhooks || 0),
          t('系统设置', 'Settings') + ': ' + (s.settings ? '✓' : '0')
        ];
        var msgHtml =
          (pv.legacyFormat ? ('<div style="margin-bottom:8px;color:var(--warning);font-weight:600">' + t('检测到旧版 Host 备份格式，将自动兼容转换导入。', 'Legacy Host backup detected; will import via compatibility converter.') + '</div>') : '') +
          '<div style="margin-bottom:8px">' + t('预检通过，确认导入以下配置项？', 'Preview passed. Restore the following items?') + '</div>' +
          '<div class="mono" style="font-size:12px;background:var(--bg-surface-2);border:1px solid var(--border-subtle);border-radius:10px;padding:10px 12px;line-height:1.7">' +
          esc(detailLines.join(' · ')) +
          '</div>';
        confirmModal(
          t('确认恢复配置备份', 'Confirm Backup Restore'),
          msgHtml,
          async function () {
            try {
              var res = await api('/backup/import', { method: 'POST', body: JSON.stringify(parsed) });
              var r = (res && res.restored) || {};
              toast(
                t('配置已恢复: ', 'Restored: ') +
                'bots=' + (r.agents || 0) + ', models=' + (r.modelRouting || 0) + ', rules=' + (r.autoApproveRules || 0) + ', webhooks=' + (r.webhooks || 0),
                'success'
              );
              await loadDiagnostics();
              renderPartial();
            } catch (e2) { toast(e2.message, 'danger'); }
          },
          { danger: false, confirmLabel: t('确认恢复', 'Restore Now') }
        );
      } catch (e) {
        toast(e.message, 'danger');
      } finally {
        resBtn.disabled = false;
      }
    };

    var migIds = [
      'lmRemoteUrl', 'lmRemoteUser', 'lmRemotePass', 'lmLocalPath',
      'lmIncludeCreds', 'lmIncludeTranscripts', 'lmIncludeAttachments', 'lmPauseAutos', 'lmRemoteRewriteDocker',
      'lmArchTranscripts', 'lmArchAttachments', 'lmArchPauseAutos', 'lmArchUsage', 'lmArchDevices', 'lmArchRewriteDocker'
    ];
    for (var mi = 0; mi < migIds.length; mi++) {
      var mel = document.getElementById(migIds[mi]);
      if (mel) {
        mel.oninput = opsSyncMigrateDraftsFromDom;
        mel.onchange = opsSyncMigrateDraftsFromDom;
      }
    }

    var tabRemote = document.getElementById('legacyMigTabRemote');
    if (tabRemote) tabRemote.onclick = function () { opsSyncMigrateDraftsFromDom(); state.legacyMigrateTab = 'remote'; renderPartial(); };
    var tabArchive = document.getElementById('legacyMigTabArchive');
    if (tabArchive) tabArchive.onclick = function () { opsSyncMigrateDraftsFromDom(); state.legacyMigrateTab = 'archive'; renderPartial(); };

    var lmRemotePreviewBtn = document.getElementById('lmRemotePreviewBtn');
    if (lmRemotePreviewBtn) lmRemotePreviewBtn.onclick = async function () {
      opsSyncMigrateDraftsFromDom();
      var baseUrl = (document.getElementById('lmRemoteUrl') || {}).value || '';
      var username = (document.getElementById('lmRemoteUser') || {}).value || '';
      var password = (document.getElementById('lmRemotePass') || {}).value || '';
      if (!baseUrl.trim() || !password) return toast(t('请填写旧版 Host 地址与管理员密码', 'Enter legacy Host URL and admin password'), 'danger');
      var incCredsEl = document.getElementById('lmIncludeCreds');
      var incTransEl = document.getElementById('lmIncludeTranscripts');
      var incAttachEl = document.getElementById('lmIncludeAttachments');
      var incCreds = incCredsEl ? Boolean(incCredsEl.checked) : true;
      var incTrans = incTransEl ? Boolean(incTransEl.checked) : true;
      var incAttach = incAttachEl ? Boolean(incAttachEl.checked) : true;
      state.legacyMigrateBusy = true;
      state.legacyMigrateResult = null;
      renderPartial();
      try {
        var r = await api('/migrate/legacy/remote/preview', {
          method: 'POST',
          body: JSON.stringify({
            baseUrl: baseUrl.trim(),
            username: username.trim() || undefined,
            password: password,
            includeCredentials: incCreds,
            includeTranscripts: incTrans,
            includeAttachments: incAttach
          })
        });
        state.legacyMigratePreview = r.preview;
        state.legacyMigrateOverrides = {};
        toast(t('已连接旧版 Host 并生成迁移预览', 'Preview ready'), 'success');
      } catch (e) {
        toast(e.message, 'danger');
      } finally {
        state.legacyMigrateBusy = false;
        renderPartial();
      }
    };

    var lmRemoteDirectBtn = document.getElementById('lmRemoteDirectBtn');
    if (lmRemoteDirectBtn) lmRemoteDirectBtn.onclick = function () {
      opsSyncMigrateDraftsFromDom();
      var baseUrl = (document.getElementById('lmRemoteUrl') || {}).value || '';
      var username = (document.getElementById('lmRemoteUser') || {}).value || '';
      var password = (document.getElementById('lmRemotePass') || {}).value || '';
      if (!baseUrl.trim() || !password) return toast(t('请填写旧版 Host 地址与管理员密码', 'Enter legacy Host URL and admin password'), 'danger');
      var incCredsEl = document.getElementById('lmIncludeCreds');
      var incTransEl = document.getElementById('lmIncludeTranscripts');
      var incAttachEl = document.getElementById('lmIncludeAttachments');
      var pauseAutosEl = document.getElementById('lmPauseAutos');
      var includeCredentials = incCredsEl ? Boolean(incCredsEl.checked) : false;
      var includeTranscripts = incTransEl ? Boolean(incTransEl.checked) : false;
      var includeAttachments = incAttachEl ? Boolean(incAttachEl.checked) : false;
      var pauseImportedAutomations = pauseAutosEl ? Boolean(pauseAutosEl.checked) : false;
      var remoteRewriteEl = document.getElementById('lmRemoteRewriteDocker');
      var rewriteDockerInternalHost = remoteRewriteEl ? Boolean(remoteRewriteEl.checked) : false;

      var summaryText =
        t('将从 ', 'Pull from ') + esc(baseUrl.trim()) + t(' 直接执行在线迁移（冲突策略：merge）。', ' and merge into this Host.') +
        '<div class="mono" style="margin-top:8px;font-size:12px;color:var(--text-secondary)">' +
        'credentials=' + includeCredentials + ' · transcripts=' + includeTranscripts + ' · attachments=' + includeAttachments + ' · pauseAutos=' + pauseImportedAutomations +
        '</div>';

      confirmModal(
        t('确认一键完整迁移', 'Confirm One-Click Full Migrate'),
        summaryText,
        async function () {
          state.legacyMigrateBusy = true;
          renderPartial();
          try {
            var r = await api('/migrate/legacy/remote/execute', {
              method: 'POST',
              body: JSON.stringify({
                baseUrl: baseUrl.trim(),
                username: username.trim() || undefined,
                password: password,
                includeCredentials: includeCredentials,
                includeTranscripts: includeTranscripts,
                includeAttachments: includeAttachments,
                pauseImportedAutomations: pauseImportedAutomations,
                rewriteDockerInternalHost: rewriteDockerInternalHost,
                conflictStrategy: 'merge'
              })
            });
            state.legacyMigrateResult = r;
            state.legacyMigratePreview = null;
            toast(t('在线一键迁移完成', 'Online migration complete'), 'success');
            await loadDiagnostics();
          } catch (e) {
            toast(e.message, 'danger');
          } finally {
            state.legacyMigrateBusy = false;
            renderPartial();
          }
        },
        { danger: true, confirmLabel: t('确认迁移', 'Start Migration') }
      );
    };

    var lmArchivePreviewBtn = document.getElementById('lmArchivePreviewBtn');
    if (lmArchivePreviewBtn) lmArchivePreviewBtn.onclick = async function () {
      opsSyncMigrateDraftsFromDom();
      var fileInp = document.getElementById('lmArchiveFile');
      var file = fileInp && fileInp.files && fileInp.files[0];
      var localPath = ((document.getElementById('lmLocalPath') || {}).value || '').trim();
      if (!file && !localPath) return toast(t('请选择备份文件或填写服务端路径', 'Select an archive file or enter a local path'), 'danger');
      var incTEl = document.getElementById('lmArchTranscripts');
      var incAEl = document.getElementById('lmArchAttachments');
      var incUEl = document.getElementById('lmArchUsage');
      var incT = incTEl ? Boolean(incTEl.checked) : true;
      var incA = incAEl ? Boolean(incAEl.checked) : true;
      var incU = incUEl ? Boolean(incUEl.checked) : false;
      state.legacyMigrateBusy = true;
      state.legacyMigrateResult = null;
      renderPartial();
      try {
        var r;
        if (file) {
          var q = '?filename=' + encodeURIComponent(file.name) + '&includeTranscripts=' + (incT ? '1' : '0') + '&includeAttachments=' + (incA ? '1' : '0') + '&includeUsage=' + (incU ? '1' : '0');
          var resp = await fetch('/admin/api/migrate/legacy/archive/preview' + q, {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'x-rokbot-csrf': '1', 'Content-Type': 'application/octet-stream' },
            body: file
          });
          r = await resp.json();
          if (!resp.ok) throw new Error((r && (r.error || r.message)) || ('HTTP ' + resp.status));
        } else {
          r = await api('/migrate/legacy/archive/preview', {
            method: 'POST',
            body: JSON.stringify({ localPath: localPath, includeTranscripts: incT, includeAttachments: incA, includeUsage: incU })
          });
        }
        state.legacyMigratePreview = r.preview;
        state.legacyMigrateOverrides = {};
        toast(t('备份解析完成，请确认后导入', 'Archive parsed, review and import'), 'success');
      } catch (e) {
        toast(e.message, 'danger');
      } finally {
        state.legacyMigrateBusy = false;
        renderPartial();
      }
    };

    var keyInputs = document.querySelectorAll('[data-lm-apikey]');
    for (var ki = 0; ki < keyInputs.length; ki++) {
      keyInputs[ki].oninput = function () {
        var pid = this.getAttribute('data-lm-apikey');
        state.legacyMigrateOverrides = state.legacyMigrateOverrides || {};
        state.legacyMigrateOverrides[pid] = this.value;
      };
    }

    var lmConfirmBtn = document.getElementById('lmConfirmImportBtn');
    if (lmConfirmBtn) lmConfirmBtn.onclick = function () {
      var pv = state.legacyMigratePreview;
      if (!pv || !pv.previewId) return;
      opsSyncMigrateDraftsFromDom();
      var secBoxes = document.querySelectorAll('[data-lm-section]');
      var selectedSections = [];
      for (var bi = 0; bi < secBoxes.length; bi++) {
        if (secBoxes[bi].checked) selectedSections.push(secBoxes[bi].getAttribute('data-lm-section'));
      }
      var csEl = document.getElementById('lmConflictStrategy');
      var conflictStrategy = csEl ? csEl.value : 'merge';
      var isRemote = pv.sourceKind === 'remote-full' || pv.sourceKind === 'remote-compat';
      var pauseEl = isRemote ? document.getElementById('lmPauseAutos') : document.getElementById('lmArchPauseAutos');
      var pauseAutos = pauseEl
        ? Boolean(pauseEl.checked)
        : (isRemote ? Boolean(state.legacyMigrateRemoteDraft.pauseImportedAutomations) : Boolean(state.legacyMigrateArchiveDraft.pauseImportedAutomations));
      var devEl = isRemote ? null : document.getElementById('lmArchDevices');
      var includeDevices = devEl ? Boolean(devEl.checked) : (!isRemote && Boolean(state.legacyMigrateArchiveDraft.includeDevices));
      var rwEl = isRemote ? document.getElementById('lmRemoteRewriteDocker') : document.getElementById('lmArchRewriteDocker');
      var rewriteDockerInternalHost = rwEl
        ? Boolean(rwEl.checked)
        : (isRemote ? Boolean(state.legacyMigrateRemoteDraft.rewriteDockerInternalHost) : Boolean(state.legacyMigrateArchiveDraft.rewriteDockerInternalHost));
      var endpoint = isRemote ? '/migrate/legacy/remote/execute' : '/migrate/legacy/archive/execute';

      var msg =
        t('确认导入所选 ', 'Import ') + selectedSections.length + t(' 个模块（冲突策略：', ' selected section(s) with strategy: ') +
        '<strong>' + esc(conflictStrategy) + '</strong>' + t('）？', ')?') +
        (conflictStrategy === 'overwrite'
          ? ('<div style="margin-top:8px;color:var(--danger);font-size:12.5px">' + t('注意：覆盖策略会替换同 ID 的现有数据。', 'Warning: overwrite replaces existing items with the same ID.') + '</div>')
          : '');

      confirmModal(
        t('确认执行迁移导入', 'Confirm Migration Import'),
        msg,
        async function () {
          state.legacyMigrateBusy = true;
          renderPartial();
          try {
            var r = await api(endpoint, {
              method: 'POST',
              body: JSON.stringify({
                previewId: pv.previewId,
                selectedSections: selectedSections,
                conflictStrategy: conflictStrategy,
                apiKeyOverrides: state.legacyMigrateOverrides || {},
                pauseImportedAutomations: pauseAutos,
                includeDevices: includeDevices,
                rewriteDockerInternalHost: rewriteDockerInternalHost
              })
            });
            state.legacyMigrateResult = r;
            state.legacyMigratePreview = null;
            state.legacyMigrateOverrides = {};
            toast(t('一键迁移完成', 'Migration complete'), 'success');
            await loadDiagnostics();
          } catch (e) {
            toast(e.message, 'danger');
          } finally {
            state.legacyMigrateBusy = false;
            renderPartial();
          }
        },
        { danger: conflictStrategy === 'overwrite', confirmLabel: t('确认导入', 'Import Now') }
      );
    };
  }
`;
