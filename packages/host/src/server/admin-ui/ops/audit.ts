export const ADMIN_UI_OPS_AUDIT_JS = `
  /* ========================== 5. AUTO-APPROVE & SECURITY AUDIT PAGE ========================== */
  var OPS_RULE_TEMPLATES = [
    {
      id: 'allow-readonly-git',
      action: 'allow',
      nameZh: '放行只读 git/ls',
      nameEn: 'Allow read-only git/ls',
      instZh: '允许执行只读命令，如 git status、git diff、git log、ls、cat、pwd',
      instEn: 'Allow read-only inspection commands such as git status, git diff, git log, ls, cat, pwd'
    },
    {
      id: 'block-rm-rf',
      action: 'block',
      nameZh: '拦截危险 rm -rf',
      nameEn: 'Block destructive rm -rf',
      instZh: '严格拦截递归强制删除命令（如 rm -rf /、rm -rf ~ 或删除关键系统目录）',
      instEn: 'Block destructive recursive deletions such as rm -rf /, rm -rf ~, or system directories'
    },
    {
      id: 'block-sudo',
      action: 'block',
      nameZh: '拦截 sudo 提权',
      nameEn: 'Block sudo escalation',
      instZh: '拦截所有 sudo、su、chmod 777 等提权与高危权限变更命令',
      instEn: 'Block privilege escalation commands including sudo, su, and chmod 777'
    },
    {
      id: 'allow-check-cmds',
      action: 'allow',
      nameZh: '放行只读构建检查',
      nameEn: 'Allow read-only checks',
      instZh: '允许运行只读类型检查与单元测试（如 tsc --noEmit、pnpm test）',
      instEn: 'Allow read-only typecheck and test commands such as tsc --noEmit and pnpm test'
    }
  ];

  async function loadAudit() {
    opsEnsureState();
    var secPromise = api('/security/audit?limit=120').catch(function () { return { entries: [] }; });
    try {
      var res = await api('/auto-approve');
      state.autoApprove = {
        enabled: Boolean(res.enabled),
        rules: res.rules || [],
        audit: res.audit || res.entries || []
      };
    } catch (e) {
      var ts = await api('/tenant-settings').catch(function () { return {}; });
      var ari = ts.autoReviewInstructions || { isEnabled: false, allowInstructions: [], blockInstructions: [] };
      var rules = [];
      (ari.allowInstructions || []).forEach(function (inst, idx) {
        rules.push({ id: 'allow-' + idx, name: 'Allow #' + (idx + 1), action: 'allow', instruction: inst, enabled: true });
      });
      (ari.blockInstructions || []).forEach(function (inst, idx) {
        rules.push({ id: 'block-' + idx, name: 'Block #' + (idx + 1), action: 'block', instruction: inst, enabled: true });
      });
      state.autoApprove = { enabled: Boolean(ari.isEnabled), rules: rules, audit: [] };
    }
    var secRes = await secPromise;
    state.securityAudit = (secRes && (secRes.entries || secRes.logs)) || [];
  }

  function renderAuditPage() {
    opsEnsureState();
    var subTab = state.auditSubTab || 'rules';
    var aa = state.autoApprove || { enabled: false, rules: [], audit: [] };
    var secList = state.securityAudit || [];

    var rulesHtml = '';
    if (subTab === 'rules') {
      var tplPills = OPS_RULE_TEMPLATES.map(function (tpl) {
        var cls = tpl.action === 'block' ? 'btn-danger' : 'btn-secondary';
        return '<button type="button" class="btn ' + cls + ' btn-xs" data-rule-template="' + tpl.id + '">+ ' + t(tpl.nameZh, tpl.nameEn) + '</button>';
      }).join('');

      var rulesRows = (aa.rules || []).map(function (r) {
        var actBadge = r.action === 'block' || r.action === 'deny'
          ? '<span class="badge badge-danger">BLOCK</span>'
          : '<span class="badge badge-success">ALLOW</span>';
        return (
          '<tr>' +
          '<td><strong>' + esc(r.name || r.id) + '</strong></td>' +
          '<td>' + actBadge + '</td>' +
          '<td style="max-width:340px">' + esc(r.instruction) + '</td>' +
          '<td>' + switchHtml('', r.enabled !== false, 'data-toggle-rule="' + esc(r.id) + '"') + '</td>' +
          '<td><button type="button" class="btn btn-danger btn-xs" data-del-rule="' + esc(r.id) + '">' + t('删除', 'Delete') + '</button></td>' +
          '</tr>'
        );
      }).join('');

      rulesHtml =
        '<div class="card" style="margin-bottom:16px">' +
        '<div style="font-weight:600;margin-bottom:8px">' + t('一键安全规则模板', 'Quick Safe Rule Templates') + '</div>' +
        '<div class="row" style="gap:8px;margin-bottom:14px">' + tplPills + '</div>' +
        '<div style="font-weight:600;margin-bottom:10px;padding-top:12px;border-top:1px solid var(--border-subtle)">' + t('新增自动审批规则', 'Add Auto-Approve Rule') + '</div>' +
        '<form id="newRuleForm" class="row ops-inline-form">' +
        '<input class="input" id="ruleName" style="width:160px" placeholder="' + t('规则名称', 'Rule name') + '" required />' +
        '<select class="select" id="ruleAction" style="width:128px"><option value="allow">' + t('允许 (Allow)', 'Allow') + '</option><option value="block">' + t('拦截 (Block)', 'Block') + '</option></select>' +
        '<input class="input" id="ruleInstruction" style="flex:1;min-width:220px" placeholder="' + t('例如：允许只读 git status 与 ls 命令', 'e.g. Allow read-only git status & ls commands') + '" required />' +
        '<button type="submit" class="btn btn-sm">' + t('添加', 'Add') + '</button>' +
        '</form>' +
        '</div>' +
        '<div class="card-flush table-wrap"><table><thead><tr><th>' + t('名称', 'Name') + '</th><th>' + t('动作', 'Action') + '</th><th>' + t('规则说明 / 匹配指令', 'Instruction') + '</th><th>' + t('启用', 'Enabled') + '</th><th></th></tr></thead><tbody>' + (rulesRows || '<tr><td colspan="5" style="color:var(--text-muted)">' + t('暂无自动审批规则', 'No rules configured') + '</td></tr>') + '</tbody></table></div>';
    }

    var approvalsHtml = '';
    if (subTab === 'approvals') {
      var auditRows = (aa.audit || []).map(function (a) {
        var decBadge = a.decision === 'allow'
          ? '<span class="badge badge-success">allow</span>'
          : (a.decision === 'deny' ? '<span class="badge badge-danger">deny</span>' : '<span class="badge badge-info">ask</span>');
        return (
          '<tr>' +
          '<td>' + esc(fmtTime(a.decidedAtMs)) + '</td>' +
          '<td class="mono">' + esc(a.agentId) + '</td>' +
          '<td class="mono">' + esc(a.toolName) + '</td>' +
          '<td>' + decBadge + '</td>' +
          '<td>' + esc(a.reason || a.command || '-') + '</td>' +
          '</tr>'
        );
      }).join('');
      approvalsHtml =
        '<div class="card-flush table-wrap"><table><thead><tr><th>' + t('时间', 'Time') + '</th><th>Bot</th><th>' + t('工具', 'Tool') + '</th><th>' + t('决策', 'Decision') + '</th><th>' + t('原因 / 详情', 'Reason / Command') + '</th></tr></thead><tbody>' + (auditRows || '<tr><td colspan="5" style="color:var(--text-muted)">' + t('暂无审批日志', 'No approval audit entries yet') + '</td></tr>') + '</tbody></table></div>';
    }

    var securityHtml = '';
    if (subTab === 'security') {
      var secRows = secList.map(function (s) {
        var outcome = String(s.outcome || 'allowed');
        var outBadge = outcome === 'allowed' || outcome === 'ok' || outcome === 'success'
          ? '<span class="badge badge-success">' + esc(outcome) + '</span>'
          : '<span class="badge badge-danger">' + esc(outcome) + '</span>';
        var actor = s.actorUserId || s.actorDeviceId || '-';
        return (
          '<tr>' +
          '<td>' + esc(fmtTime(s.createdAtMs)) + '</td>' +
          '<td><span class="badge badge-info mono">' + esc(s.eventType || '-') + '</span></td>' +
          '<td data-private class="mono">' + esc(actor) + '</td>' +
          '<td class="mono">' + esc(s.targetId || '-') + '</td>' +
          '<td data-private class="mono">' + esc(s.remoteIp || '-') + '</td>' +
          '<td>' + outBadge + '</td>' +
          '</tr>'
        );
      }).join('');
      securityHtml =
        '<div class="card-flush table-wrap"><table><thead><tr><th>' + t('时间', 'Time') + '</th><th>' + t('事件类型', 'Event Type') + '</th><th>' + t('操作者', 'Actor') + '</th><th>' + t('目标对象', 'Target') + '</th><th>' + t('来源 IP', 'Remote IP') + '</th><th>' + t('结果', 'Outcome') + '</th></tr></thead><tbody>' + (secRows || '<tr><td colspan="6" style="color:var(--text-muted)">' + t('暂无安全审计记录', 'No security audit entries yet') + '</td></tr>') + '</tbody></table></div>';
    }

    return (
      '<section data-page="audit">' +
      '<div class="page-header">' +
      '<div><h1 class="page-title">' + t('自动审批与审计', 'Auto-Approve & Audit') + '</h1><p class="page-sub">' + t('配置高风险工具自动放行/拦截规则，审查审批决策与系统安全审计事件', 'Configure auto-approve rules, tool decisions & security audit logs') + '</p></div>' +
      '<div class="row" style="gap:12px">' +
      '<div class="row" style="gap:8px"><span style="font-size:13px;font-weight:600">' + t('启用自动审批', 'Enable Auto-Approve') + '</span>' + switchHtml('aaGlobalSwitch', Boolean(aa.enabled)) + '</div>' +
      '<button type="button" class="btn btn-secondary btn-sm" id="refreshAuditBtn">' + t('刷新', 'Refresh') + '</button>' +
      '</div>' +
      '</div>' +

      '<div class="subtab-bar">' +
      '<button type="button" class="subtab-btn' + (subTab === 'rules' ? ' active' : '') + '" data-audit-tab="rules">' + t('规则管理', 'Rules') + '<span class="subtab-count">' + (aa.rules || []).length + '</span></button>' +
      '<button type="button" class="subtab-btn' + (subTab === 'approvals' ? ' active' : '') + '" data-audit-tab="approvals">' + t('审批日志', 'Approvals') + '<span class="subtab-count">' + (aa.audit || []).length + '</span></button>' +
      '<button type="button" class="subtab-btn' + (subTab === 'security' ? ' active' : '') + '" data-audit-tab="security">' + t('安全审计', 'Security') + '<span class="subtab-count">' + secList.length + '</span></button>' +
      '</div>' +

      rulesHtml + approvalsHtml + securityHtml +
      '</section>'
    );
  }

  function bindAuditEvents() {
    var tabBtns = document.querySelectorAll('[data-audit-tab]');
    for (var ti = 0; ti < tabBtns.length; ti++) {
      tabBtns[ti].onclick = function () {
        state.auditSubTab = this.getAttribute('data-audit-tab');
        renderPartial();
      };
    }

    var sw = document.getElementById('aaGlobalSwitch');
    if (sw) sw.onchange = async function () {
      var enabled = this.checked;
      state.autoApprove.enabled = enabled;
      try {
        await api('/auto-approve', { method: 'PUT', body: JSON.stringify({ enabled: enabled }) });
      } catch (e) {
        await api('/tenant-settings', { method: 'PUT', body: JSON.stringify({ autoReviewInstructions: { isEnabled: enabled, allowInstructions: [], blockInstructions: [] } }) }).catch(function () {});
      }
      toast(enabled ? t('已启用自动审批', 'Auto-approve enabled') : t('已停用自动审批', 'Auto-approve disabled'), 'success');
    };

    var refBtn = document.getElementById('refreshAuditBtn');
    if (refBtn) refBtn.onclick = async function () {
      await loadAudit();
      renderPartial();
    };

    var tplBtns = document.querySelectorAll('[data-rule-template]');
    for (var tp = 0; tp < tplBtns.length; tp++) {
      tplBtns[tp].onclick = async function () {
        var tid = this.getAttribute('data-rule-template');
        var tpl = OPS_RULE_TEMPLATES.find(function (x) { return x.id === tid; });
        if (!tpl) return;
        var name = t(tpl.nameZh, tpl.nameEn);
        var instruction = t(tpl.instZh, tpl.instEn);
        var dup = (state.autoApprove && state.autoApprove.rules || []).some(function (r) {
          return r.name === name || r.instruction === instruction;
        });
        if (dup) return toast(t('该模板规则已存在', 'Template rule already exists'), 'success');
        try {
          await api('/auto-approve/rules', {
            method: 'POST',
            body: JSON.stringify({ name: name, action: tpl.action, instruction: instruction, enabled: true })
          });
          toast(t('已添加模板规则：', 'Added template rule: ') + name, 'success');
          await loadAudit();
          renderPartial();
        } catch (err) { toast(err.message, 'danger'); }
      };
    }

    var form = document.getElementById('newRuleForm');
    if (form) form.onsubmit = async function (e) {
      e.preventDefault();
      var name = document.getElementById('ruleName').value.trim();
      var action = document.getElementById('ruleAction').value;
      var instruction = document.getElementById('ruleInstruction').value.trim();
      try {
        await api('/auto-approve/rules', { method: 'POST', body: JSON.stringify({ name: name, action: action, instruction: instruction, enabled: true }) });
        toast(t('规则已添加', 'Rule added'), 'success');
        await loadAudit();
        renderPartial();
      } catch (err) { toast(err.message, 'danger'); }
    };

    var delBtns = document.querySelectorAll('[data-del-rule]');
    for (var i = 0; i < delBtns.length; i++) {
      delBtns[i].onclick = function () {
        var rid = this.getAttribute('data-del-rule');
        var rule = ((state.autoApprove && state.autoApprove.rules) || []).find(function (x) { return x.id === rid; });
        confirmModal(
          t('删除自动审批规则', 'Delete Rule'),
          t('确认删除规则「', 'Delete rule "') + esc((rule && rule.name) || rid) + t('」？', '"?'),
          async function () {
            try {
              await api('/auto-approve/rules/' + encodeURIComponent(rid), { method: 'DELETE' });
              toast(t('规则已删除', 'Rule deleted'), 'success');
              await loadAudit();
              renderPartial();
            } catch (err) { toast(err.message, 'danger'); }
          },
          { danger: true, confirmLabel: t('确认删除', 'Delete') }
        );
      };
    }

    var togBtns = document.querySelectorAll('[data-toggle-rule]');
    for (var j = 0; j < togBtns.length; j++) {
      togBtns[j].onchange = async function () {
        var rid = this.getAttribute('data-toggle-rule');
        try {
          await api('/auto-approve/rules/' + encodeURIComponent(rid), { method: 'PUT', body: JSON.stringify({ enabled: this.checked }) });
        } catch (err) { toast(err.message, 'danger'); }
      };
    }
  }
`;
