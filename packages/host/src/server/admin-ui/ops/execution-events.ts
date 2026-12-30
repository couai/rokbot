export const ADMIN_UI_OPS_EXECUTION_EVENTS_JS = `
  function bindExecutionEvents() {
    var modeBtns = document.querySelectorAll('[data-select-box-mode]');
    for (var mi = 0; mi < modeBtns.length; mi++) {
      modeBtns[mi].onclick = function () {
        opsSyncBoxDraftFromDom();
        state.execBoxDraft = state.execBoxDraft || opsBuildBoxDraft(state.boxConfig, state.diagnostics);
        state.execBoxDraft.mode = this.getAttribute('data-select-box-mode');
        renderPartial();
      };
    }

    var liveIds = [
      'boxHostWorkspace', 'boxHostRoots', 'boxHostVncUrl',
      'boxRemoteExecUrl', 'boxRemoteWindowUrl', 'boxRemoteVncUrl',
      'boxRemoteDesktopVncUrl', 'boxRemoteToken'
    ];
    for (var li = 0; li < liveIds.length; li++) {
      var inp = document.getElementById(liveIds[li]);
      if (inp) inp.oninput = opsSyncBoxDraftFromDom;
    }

    var isoSw = document.getElementById('boxHostWorkspaceIsolation');
    if (isoSw) isoSw.onchange = function () {
      opsSyncBoxDraftFromDom();
      renderPartial();
    };

    var guiSw = document.getElementById('boxHostGuiEnabled');
    if (guiSw) guiSw.onchange = opsSyncBoxDraftFromDom;

    var fullFsSw = document.getElementById('boxHostFullFs');
    if (fullFsSw) fullFsSw.onchange = function () {
      opsSyncBoxDraftFromDom();
      renderPartial();
    };

    var goConn = document.getElementById('execGoConnectorsBtn');
    if (goConn) goConn.onclick = function () { navigate('connectors'); };
    var execBoxUpdBtn = document.getElementById('execOpenBoxUpdateBtn');
    if (execBoxUpdBtn) execBoxUpdBtn.onclick = function () { void openSystemUpdateModal(true); };

    async function runDoctorAction() {
      var btn = document.getElementById('runBoxDoctorBtn');
      if (btn) btn.disabled = true;
      try {
        var r = await api('/box/doctor', { method: 'POST', body: JSON.stringify({ agentId: 'main' }) });
        state.boxDoctor = r.doctor || r;
        var passed = state.boxDoctor && state.boxDoctor.ok !== false && !state.boxDoctor.error;
        toast(passed ? t('Box 自检通过', 'Box doctor passed') : t('Box 自检发现问题', 'Box doctor reported an issue'), passed ? 'success' : 'danger');
        renderPartial();
      } catch (e) {
        toast(e.message, 'danger');
      } finally {
        if (btn) btn.disabled = false;
      }
    }

    var docBtn = document.getElementById('runBoxDoctorBtn');
    if (docBtn) docBtn.onclick = runDoctorAction;
    var docEmptyBtn = document.getElementById('doctorEmptyRunBtn');
    if (docEmptyBtn) docEmptyBtn.onclick = runDoctorAction;

    var saveBtn = document.getElementById('saveBoxConfigBtn');
    if (saveBtn) saveBtn.onclick = async function () {
      opsSyncBoxDraftFromDom();
      var draft = state.execBoxDraft || opsBuildBoxDraft(state.boxConfig, state.diagnostics);
      var rootsRaw = String(draft.hostAllowedRoots || '');
      var payload = {
        mode: draft.mode || 'host',
        hostWorkspaceDir: String(draft.hostWorkspaceDir || '').trim(),
        hostWorkspaceIsolation: draft.hostWorkspaceIsolation === 'isolated' ? 'isolated' : 'shared',
        hostAllowedRoots: rootsRaw.split(':').map(function (s) { return s.trim(); }).filter(Boolean),
        hostFullFs: Boolean(draft.hostFullFs),
        hostGuiEnabled: Boolean(draft.hostGuiEnabled),
        hostVncUrl: String(draft.hostVncUrl || '').trim(),
        hostVncUsername: String(draft.hostVncUsername || '').trim(),
        remoteExecUrl: String(draft.remoteExecUrl || '').trim(),
        remoteWindowUrl: String(draft.remoteWindowUrl || '').trim(),
        remoteVncUrl: String(draft.remoteVncUrl || '').trim(),
        remoteDesktopVncUrl: String(draft.remoteDesktopVncUrl || '').trim()
      };
      if (draft.remoteToken && String(draft.remoteToken).trim()) {
        payload.remoteToken = String(draft.remoteToken).trim();
      }
      if (draft.hostVncPassword && String(draft.hostVncPassword).trim()) {
        payload.hostVncPassword = String(draft.hostVncPassword);
      }
      saveBtn.disabled = true;
      try {
        state.boxConfig = await api('/box/config', { method: 'PUT', body: JSON.stringify(payload) });
        state.boxDoctor = null;
        state.execBoxDraft = opsBuildBoxDraft(state.boxConfig, state.diagnostics);
        toast(t('Box 运行模式已保存并生效', 'Box runtime mode saved & applied'), 'success');
        await loadExecution();
        renderPartial();
      } catch (e) {
        toast(e.message, 'danger');
      } finally {
        saveBtn.disabled = false;
      }
    };

    var compToggles = document.querySelectorAll('[data-toggle-comp-cua]');
    for (var ct = 0; ct < compToggles.length; ct++) {
      compToggles[ct].onchange = async function () {
        var cid = this.getAttribute('data-toggle-comp-cua');
        var checked = Boolean(this.checked);
        try {
          await api('/computers/' + encodeURIComponent(cid), { method: 'PATCH', body: JSON.stringify({ cuaEnabled: checked }) });
          toast(checked ? t('节点 CUA 已开启', 'Node CUA enabled') : t('节点 CUA 已暂停', 'Node CUA disabled'), 'success');
          await loadExecution();
          renderPartial();
        } catch (e) { toast(e.message, 'danger'); }
      };
    }

    var compStopBtns = document.querySelectorAll('[data-stop-comp-cua]');
    for (var cs = 0; cs < compStopBtns.length; cs++) {
      compStopBtns[cs].onclick = async function () {
        var cid = this.getAttribute('data-stop-comp-cua');
        try {
          await api('/computers/' + encodeURIComponent(cid) + '/cua/stop', { method: 'POST', body: JSON.stringify({ reason: 'Admin UI emergency stop' }) });
          toast(t('已发送紧急停止指令', 'Emergency stop sent'), 'success');
          await loadExecution();
          renderPartial();
        } catch (e) { toast(e.message, 'danger'); }
      };
    }

    var renBtns = document.querySelectorAll('[data-rename-comp]');
    for (var rn = 0; rn < renBtns.length; rn++) {
      renBtns[rn].onclick = function () {
        var cid = this.getAttribute('data-rename-comp');
        var comp = (state.computers || []).find(function (x) { return x.id === cid; });
        var body =
          '<form id="renameCompForm">' +
          '<div class="field-group"><label class="field-label">' + t('节点名称', 'Machine Label') + '</label><input class="input" id="rcLabel" value="' + esc((comp && comp.label) || cid) + '" required /></div>' +
          '<div class="row" style="justify-content:flex-end;margin-top:14px"><button type="submit" class="btn btn-sm">' + t('保存', 'Save') + '</button></div>' +
          '</form>';
        openModal(t('重命名桌面节点', 'Rename Desktop Node'), body, function (close) {
          document.getElementById('renameCompForm').onsubmit = async function (ev) {
            ev.preventDefault();
            try {
              await api('/computers/' + encodeURIComponent(cid), { method: 'PATCH', body: JSON.stringify({ label: document.getElementById('rcLabel').value.trim() }) });
              close();
              toast(t('节点已重命名', 'Machine renamed'), 'success');
              await loadExecution();
              renderPartial();
            } catch (e) { toast(e.message, 'danger'); }
          };
        });
      };
    }

    var delComps = document.querySelectorAll('[data-del-comp]');
    for (var dc = 0; dc < delComps.length; dc++) {
      delComps[dc].onclick = function () {
        var cid = this.getAttribute('data-del-comp');
        var comp = (state.computers || []).find(function (x) { return x.id === cid; });
        var label = (comp && comp.label) || cid;
        confirmModal(
          t('移除桌面节点', 'Remove Desktop Node'),
          t('确认移除桌面 CUA 节点「', 'Remove Desktop CUA node "') + esc(label) + t('」？移除后需重新配对接入。', '"? It must re-pair to reconnect.'),
          async function () {
            try {
              await api('/computers/' + encodeURIComponent(cid), { method: 'DELETE' });
              toast(t('桌面节点已移除', 'Desktop node removed'), 'success');
              await loadExecution();
              renderPartial();
            } catch (e) { toast(e.message, 'danger'); }
          },
          { danger: true, confirmLabel: t('确认移除', 'Remove') }
        );
      };
    }

    var mainVncBtn = document.getElementById('execOpenMainVncBtn');
    if (mainVncBtn) mainVncBtn.onclick = function () { opsOpenVncViewer('main', 'desktop'); };

    var vncBtns = document.querySelectorAll('[data-open-vnc-agent]');
    for (var vi = 0; vi < vncBtns.length; vi++) {
      vncBtns[vi].onclick = function () {
        opsOpenVncViewer(this.getAttribute('data-open-vnc-agent'), this.getAttribute('data-open-vnc-slot'));
      };
    }

    var addBoxBtn = document.getElementById('addRegisteredBoxBtn');
    if (addBoxBtn) addBoxBtn.onclick = function () {
      opsOpenBoxModal(null, async function () { await loadExecution(); renderPartial(); });
    };

    var defSel = document.getElementById('execDefaultBoxSelect');
    if (defSel) defSel.onchange = async function () {
      var bid = this.value;
      defSel.disabled = true;
      try {
        await api('/boxes/' + encodeURIComponent(bid) + '/default', { method: 'POST' });
        toast(t('已更新全局默认 Box', 'Default Box updated'), 'success');
        await loadExecution();
        renderPartial();
      } catch (e) { toast(e.message, 'danger'); }
      finally { defSel.disabled = false; }
    };

    var testBtns = document.querySelectorAll('[data-test-box-id]');
    for (var tb = 0; tb < testBtns.length; tb++) {
      testBtns[tb].onclick = async function () {
        var btn = this;
        var bid = btn.getAttribute('data-test-box-id');
        btn.disabled = true;
        try {
          var r = await api('/boxes/' + encodeURIComponent(bid) + '/test', { method: 'POST' });
          toast(r.ok ? t('Box 连接正常', 'Box healthy') : (t('Box 连接失败：', 'Box failed: ') + (r.error || r.status)), r.ok ? 'success' : 'danger');
          await loadExecution();
          renderPartial();
        } catch (e) { toast(e.message, 'danger'); }
        finally { btn.disabled = false; }
      };
    }

    var setDefBtns = document.querySelectorAll('[data-default-box-id]');
    for (var sd = 0; sd < setDefBtns.length; sd++) {
      setDefBtns[sd].onclick = async function () {
        var bid = this.getAttribute('data-default-box-id');
        try {
          await api('/boxes/' + encodeURIComponent(bid) + '/default', { method: 'POST' });
          toast(t('已设为全局默认 Box', 'Set as global default Box'), 'success');
          await loadExecution();
          renderPartial();
        } catch (e) { toast(e.message, 'danger'); }
      };
    }

    var editBoxBtns = document.querySelectorAll('[data-edit-box-id]');
    for (var eb = 0; eb < editBoxBtns.length; eb++) {
      editBoxBtns[eb].onclick = function () {
        var bid = this.getAttribute('data-edit-box-id');
        var list = (state.boxRegistry && state.boxRegistry.boxes) || [];
        var found = list.find(function (x) { return x.id === bid; });
        if (found) opsOpenBoxModal(found, async function () { await loadExecution(); renderPartial(); });
      };
    }

    var delBoxBtns = document.querySelectorAll('[data-del-box-id]');
    for (var db = 0; db < delBoxBtns.length; db++) {
      delBoxBtns[db].onclick = function () {
        var bid = this.getAttribute('data-del-box-id');
        confirmModal(
          t('删除 Box 节点', 'Delete Box Node'),
          t('确认删除 Box「', 'Delete Box "') + esc(bid) + t('」？已显式绑定该 Box 的 Bot 将无法执行工具（不会静默回退）。', '"? Bots explicitly bound to it will fail closed without silent fallback.'),
          async function () {
            try {
              await api('/boxes/' + encodeURIComponent(bid), { method: 'DELETE' });
              toast(t('Box 节点已删除', 'Box deleted'), 'success');
              await loadExecution();
              renderPartial();
            } catch (e) { toast(e.message, 'danger'); }
          },
          { danger: true, confirmLabel: t('确认删除', 'Delete') }
        );
      };
    }

    var ibAdvBtn = document.getElementById('instaboxAdvToggle');
    if (ibAdvBtn) ibAdvBtn.onclick = function () {
      state.instaboxAdvOpen = !state.instaboxAdvOpen;
      renderPartial();
    };

    var ibFetchBtn = document.getElementById('instaboxFetchMachinesBtn');
    if (ibFetchBtn) ibFetchBtn.onclick = async function () {
      var keyEl = document.getElementById('instaboxApiKey');
      var apiKey = keyEl ? keyEl.value.trim() : '';
      if (!apiKey) return toast(t('请先填写 Instabox API Key', 'Enter Instabox API Key first'), 'danger');
      ibFetchBtn.disabled = true;
      try {
        var r = await api('/boxes/instabox/machines', { method: 'POST', body: JSON.stringify({ apiKey: apiKey }) });
        state.instaboxMachines = r.machines || [];
        toast(t('已查询到 ', 'Found ') + state.instaboxMachines.length + t(' 台机器', ' machine(s)'), 'success');
        renderPartial();
      } catch (e) { toast(e.message, 'danger'); }
      finally { ibFetchBtn.disabled = false; }
    };

    var ibPickBtns = document.querySelectorAll('[data-pick-ib-machine]');
    for (var pm = 0; pm < ibPickBtns.length; pm++) {
      ibPickBtns[pm].onclick = function () {
        var idEl = document.getElementById('instaboxMachineId');
        if (idEl) idEl.value = this.getAttribute('data-pick-ib-machine') || '';
      };
    }

    var ibForm = document.getElementById('instaboxOnboardForm');
    if (ibForm) ibForm.onsubmit = async function (ev) {
      ev.preventDefault();
      var keyEl = document.getElementById('instaboxApiKey');
      var apiKey = keyEl ? keyEl.value.trim() : '';
      if (!apiKey) return toast(t('请输入 Instabox API Key', 'Enter Instabox API Key'), 'danger');
      var payload = {
        apiKey: apiKey,
        machineId: (document.getElementById('instaboxMachineId') && document.getElementById('instaboxMachineId').value.trim()) || undefined,
        name: (document.getElementById('instaboxName') && document.getElementById('instaboxName').value.trim()) || undefined
      };
      if (state.instaboxAdvOpen) {
        var vc = Number((document.getElementById('instaboxVcpus') && document.getElementById('instaboxVcpus').value) || 4);
        var mm = Number((document.getElementById('instaboxMem') && document.getElementById('instaboxMem').value) || 8192);
        var gp = Number((document.getElementById('instaboxPort') && document.getElementById('instaboxPort').value) || 18443);
        payload.spec = { vcpus: vc, memMiB: mm };
        payload.gatewayPort = gp;
        var bi = document.getElementById('instaboxBoxImage') && document.getElementById('instaboxBoxImage').value.trim();
        if (bi) payload.boxImage = bi;
        payload.setAsDefault = Boolean(document.getElementById('instaboxSetDefault') && document.getElementById('instaboxSetDefault').checked);
        var ab = document.getElementById('instaboxAssignBot') && document.getElementById('instaboxAssignBot').value;
        if (ab) payload.assignBotId = ab;
        var au = document.getElementById('instaboxAssignUser') && document.getElementById('instaboxAssignUser').value;
        if (au) payload.assignUserId = au;
      }
      var cBtn = document.getElementById('instaboxConnectBtn');
      if (cBtn) cBtn.disabled = true;
      try {
        var res = await api('/boxes/instabox', { method: 'POST', body: JSON.stringify(payload) });
        state.instaboxResult = res;
        toast(res.ok ? t('Instabox 云电脑已接入并就绪', 'Instabox connected & ready') : t('已注册 Instabox，等待节点就绪', 'Instabox registered, awaiting readiness'), res.ok ? 'success' : 'warning');
        await loadExecution();
        renderPartial();
      } catch (e) {
        toast(e.message, 'danger');
      } finally {
        if (keyEl) keyEl.value = '';
        if (cBtn) cBtn.disabled = false;
      }
    };

    var botBoxSels = document.querySelectorAll('[data-bot-box-select]');
    for (var bb = 0; bb < botBoxSels.length; bb++) {
      botBoxSels[bb].onchange = async function () {
        var sel = this;
        var botId = sel.getAttribute('data-bot-box-select');
        var val = sel.value;
        sel.disabled = true;
        try {
          await api('/bots/' + encodeURIComponent(botId) + '/box', { method: 'PUT', body: JSON.stringify({ executionBoxId: val === 'default' ? 'default' : val }) });
          toast(t('Bot Box 绑定已保存', 'Bot Box binding saved'), 'success');
          await loadExecution();
          renderPartial();
        } catch (e) { toast(e.message, 'danger'); }
        finally { sel.disabled = false; }
      };
    }

    var botWsBtns = document.querySelectorAll('[data-edit-bot-ws]');
    for (var bw = 0; bw < botWsBtns.length; bw++) {
      botWsBtns[bw].onclick = function () {
        var botId = this.getAttribute('data-edit-bot-ws');
        var agent = (state.agents || []).find(function (a) { return a.id === botId; });
        var wsMap = (state.boxRegistry && state.boxRegistry.botWorkspaceDirs) || {};
        if (agent) {
          opsOpenBotWorkspaceModal(agent, wsMap[botId] || '', state.boxConfig, async function () {
            await loadExecution();
            renderPartial();
          });
        }
      };
    }

    var userBoxSels = document.querySelectorAll('[data-user-box-select]');
    for (var ub = 0; ub < userBoxSels.length; ub++) {
      userBoxSels[ub].onchange = async function () {
        var sel = this;
        var uid = sel.getAttribute('data-user-box-select');
        var val = sel.value;
        sel.disabled = true;
        try {
          if (val === 'default') {
            await api('/users/' + encodeURIComponent(uid) + '/box', { method: 'PUT', body: JSON.stringify({ executionBoxId: 'default', enabled: true }) });
          } else if (val === 'none') {
            await api('/users/' + encodeURIComponent(uid) + '/box', { method: 'PUT', body: JSON.stringify({ executionBoxId: 'none', enabled: false }) });
          } else {
            await api('/users/' + encodeURIComponent(uid) + '/box', { method: 'PUT', body: JSON.stringify({ executionBoxId: val, enabled: true }) });
          }
          toast(t('用户 Box 分配已更新', 'User Box assignment updated'), 'success');
          await loadExecution();
          renderPartial();
        } catch (e) { toast(e.message, 'danger'); }
        finally { sel.disabled = false; }
      };
    }

    var editUserBoxBtns = document.querySelectorAll('[data-exec-edit-user-box]');
    for (var eu = 0; eu < editUserBoxBtns.length; eu++) {
      editUserBoxBtns[eu].onclick = function () {
        var uid = this.getAttribute('data-exec-edit-user-box');
        var user = (state.users || []).find(function (u) { return u.id === uid; });
        var boxes = (state.boxRegistry && state.boxRegistry.boxes) || [];
        if (user) opsOpenUserBoxModal(user, boxes, async function () { await loadExecution(); renderPartial(); });
      };
    }

    var policyBtn = document.getElementById('execConfigTenantPolicyBtn');
    if (policyBtn) policyBtn.onclick = function () {
      opsOpenTenantBoxPolicyModal(state.tenantBoxPolicy, async function () { await loadExecution(); renderPartial(); });
    };

    function splitPathsInput(raw) {
      return raw ? raw.split(/[,\\n]+/).map(function (s) { return s.trim(); }).filter(Boolean) : [];
    }

    function appendAcpEnvRow(key, value) {
      var wrap = document.getElementById('acpEnvRows');
      if (!wrap) return;
      var secrets = state.vaultSecrets || [];
      var row = document.createElement('div');
      row.className = 'row acp-env-row';
      row.style.gap = '6px';
      var vaultOpts = '<option value="">' + esc(t('从 Vault 插入...', 'Insert Vault...')) + '</option>' +
        secrets.map(function (s) {
          var ref = '{{vault:' + (s.envVarName || s.name) + '}}';
          return '<option value="' + esc(ref) + '">' + esc(s.name + (s.envVarName && s.envVarName !== s.name ? ' (' + s.envVarName + ')' : '')) + '</option>';
        }).join('');
      row.innerHTML =
        '<input class="input mono" style="flex:1" data-acp-env-key placeholder="ANTHROPIC_API_KEY" value="' + esc(key || '') + '" />' +
        '<input class="input mono" style="flex:1.4" data-acp-env-val placeholder="{{vault:ANTHROPIC_API_KEY}}" value="' + esc(value || '') + '" />' +
        (secrets.length > 0 ? '<select class="select" style="width:155px" data-acp-env-vault>' + vaultOpts + '</select>' : '') +
        '<button type="button" class="btn btn-secondary btn-xs" data-acp-env-rm>&times;</button>';
      var vaultSel = row.querySelector('[data-acp-env-vault]');
      if (vaultSel) {
        vaultSel.onchange = function () {
          if (!this.value) return;
          var valEl = row.querySelector('[data-acp-env-val]');
          if (valEl) valEl.value = this.value;
          this.value = '';
        };
      }
      var rmBtn = row.querySelector('[data-acp-env-rm]');
      if (rmBtn) rmBtn.onclick = function () { row.remove(); };
      wrap.appendChild(row);
    }

    function collectAcpEnvObject() {
      var envObj = {};
      var rows = document.querySelectorAll('#acpEnvRows .acp-env-row');
      for (var i = 0; i < rows.length; i++) {
        var kEl = rows[i].querySelector('[data-acp-env-key]');
        var vEl = rows[i].querySelector('[data-acp-env-val]');
        var k = kEl ? kEl.value.trim() : '';
        var v = vEl ? vEl.value : '';
        if (k) envObj[k] = v;
      }
      return envObj;
    }

    function setAllowedAgentSelected(el, selected) {
      el.setAttribute('data-selected', selected ? '1' : '0');
      if (selected) el.classList.add('active');
      else el.classList.remove('active');
    }

    function collectAllowedAgentIds() {
      var out = [];
      var pills = document.querySelectorAll('[data-acp-allowed-agent]');
      for (var i = 0; i < pills.length; i++) {
        if (pills[i].getAttribute('data-selected') === '1') out.push(pills[i].getAttribute('data-acp-allowed-agent'));
      }
      return out;
    }

    function formatProbeSummary(res, fallbackLabel) {
      if (!res || !res.ok) {
        return '❌ ' + ((res && res.error) || 'probe failed');
      }
      var info = res.agentInfo && res.agentInfo.name
        ? (res.agentInfo.name + (res.agentInfo.version ? ' v' + res.agentInfo.version : ''))
        : fallbackLabel;
      var caps = res.agentCapabilities || {};
      var parts = ['✅ ' + info + ' (' + (res.latencyMs || 0) + 'ms)'];
      if (caps.loadSession) parts.push('loadSession ✅');
      if (caps.promptCapabilities && caps.promptCapabilities.image) parts.push('image ✅');
      if (caps.mcpCapabilities && caps.mcpCapabilities.http) parts.push('mcp.http ✅');
      if (Array.isArray(res.authMethods) && res.authMethods.length > 0) {
        parts.push('auth:' + res.authMethods.length);
      }
      return parts.join(' · ');
    }

    function resetAcpForm() {
      var ids = ['acpFormPresetId', 'acpFormId', 'acpFormName', 'acpFormCommand', 'acpFormArgs', 'acpFormDefaultMode', 'acpFormDefaultModel', 'acpFormDescription', 'acpFormAllowedCwds', 'acpFormExtraRead', 'acpFormExtraWrite', 'acpFormIdleTtl', 'acpFormTimeoutMs'];
      for (var i = 0; i < ids.length; i++) {
        var el = document.getElementById(ids[i]);
        if (el) el.value = '';
      }
      var enEl = document.getElementById('acpFormEnabled');
      if (enEl) enEl.value = 'true';
      var sbEl = document.getElementById('acpFormSandbox');
      if (sbEl) sbEl.value = 'workspace-write';
      var scEl = document.getElementById('acpFormAccessScope');
      if (scEl) scEl.value = 'admin';
      var mcpEl = document.getElementById('acpFormInjectMcp');
      if (mcpEl) mcpEl.checked = true;
      var wrap = document.getElementById('acpEnvRows');
      if (wrap) wrap.innerHTML = '';
      var boxes = document.querySelectorAll('[data-acp-allowed-agent]');
      for (var b = 0; b < boxes.length; b++) setAllowedAgentSelected(boxes[b], false);
    }

    function populateAcpForm(ag) {
      resetAcpForm();
      if (!ag) return;
      var setVal = function (id, v) { var el = document.getElementById(id); if (el) el.value = v != null ? String(v) : ''; };
      setVal('acpFormPresetId', ag.presetId || '');
      setVal('acpFormEnabled', ag.enabled === false ? 'false' : 'true');
      setVal('acpFormId', ag.id || '');
      setVal('acpFormName', ag.name || '');
      setVal('acpFormCommand', ag.command || '');
      setVal('acpFormArgs', (ag.args || []).join(' '));
      setVal('acpFormSandbox', ag.sandbox || 'workspace-write');
      setVal('acpFormAccessScope', ag.accessScope || 'admin');
      setVal('acpFormDefaultMode', ag.defaultMode || '');
      setVal('acpFormDefaultModel', ag.defaultModel || '');
      setVal('acpFormDescription', ag.description || '');
      setVal('acpFormAllowedCwds', (ag.allowedCwds || []).join('\\n'));
      setVal('acpFormExtraRead', (ag.extraReadPaths || []).join(', '));
      setVal('acpFormExtraWrite', (ag.extraWritePaths || []).join(', '));
      setVal('acpFormIdleTtl', ag.idleTtlMs != null ? ag.idleTtlMs : '');
      setVal('acpFormTimeoutMs', ag.timeoutMs != null ? ag.timeoutMs : '');
      var mcpEl = document.getElementById('acpFormInjectMcp');
      if (mcpEl) mcpEl.checked = ag.injectRokbotMcp !== false;
      var envObj = ag.env && typeof ag.env === 'object' ? ag.env : {};
      Object.keys(envObj).forEach(function (k) { appendAcpEnvRow(k, envObj[k]); });
      var allowed = Array.isArray(ag.allowedAgentIds) ? ag.allowedAgentIds : [];
      var boxes = document.querySelectorAll('[data-acp-allowed-agent]');
      for (var b = 0; b < boxes.length; b++) {
        setAllowedAgentSelected(boxes[b], allowed.indexOf(boxes[b].getAttribute('data-acp-allowed-agent')) >= 0);
      }
    }

    var allowedPills = document.querySelectorAll('[data-acp-allowed-agent]');
    for (var al = 0; al < allowedPills.length; al++) {
      allowedPills[al].onclick = function () {
        setAllowedAgentSelected(this, this.getAttribute('data-selected') !== '1');
      };
    }

    var addEnvBtn = document.getElementById('acpAddEnvRowBtn');
    if (addEnvBtn) addEnvBtn.onclick = function () { appendAcpEnvRow('', ''); };

    var resetBtn = document.getElementById('acpFormResetBtn');
    if (resetBtn) resetBtn.onclick = function () { resetAcpForm(); };

    var acpEditBtns = document.querySelectorAll('[data-acp-edit]');
    for (var ed = 0; ed < acpEditBtns.length; ed++) {
      acpEditBtns[ed].onclick = function () {
        var pid = this.getAttribute('data-acp-edit');
        var found = (state.acpAgents || []).find(function (x) { return x.id === pid; });
        if (found) populateAcpForm(found);
      };
    }

    var acpPresetBtns = document.querySelectorAll('[data-acp-preset]');
    for (var ap = 0; ap < acpPresetBtns.length; ap++) {
      acpPresetBtns[ap].onclick = function () {
        var pid = this.getAttribute('data-acp-preset');
        var preset = (state.acpPresets || []).find(function (x) { return x.id === pid; });
        if (!preset) return;
        resetAcpForm();
        var setVal = function (id, v) { var el = document.getElementById(id); if (el) el.value = v; };
        setVal('acpFormPresetId', preset.id);
        setVal('acpFormId', preset.id);
        setVal('acpFormName', preset.name);
        setVal('acpFormCommand', preset.command);
        setVal('acpFormArgs', (preset.args || []).join(' '));
        setVal('acpFormSandbox', preset.sandbox || 'workspace-write');
        setVal('acpFormDescription', preset.description || '');
        setVal('acpFormExtraRead', (preset.recommendedReadPaths || []).join(', '));
        var hintEl = document.getElementById('acpPresetHint');
        if (hintEl) {
          if (preset.available) {
            hintEl.textContent = '● ' + t('已检测到可执行文件：', 'Detected executable: ') + (preset.executablePath || preset.command);
          } else {
            hintEl.textContent = '○ ' + t('未检测到命令 ', 'Executable not found: ') + preset.command + (preset.installHint ? (' · ' + t('安装建议：', 'Install: ') + preset.installHint) : '');
          }
        }
      };
    }

    function buildAcpFormPayload() {
      var getVal = function (id) { var el = document.getElementById(id); return el ? (el.value || '').trim() : ''; };
      var argsRaw = getVal('acpFormArgs');
      var idleTtlRaw = getVal('acpFormIdleTtl');
      var timeoutRaw = getVal('acpFormTimeoutMs');
      var mcpEl = document.getElementById('acpFormInjectMcp');
      var enabledEl = document.getElementById('acpFormEnabled');
      var payload = {
        name: getVal('acpFormName') || getVal('acpFormId'),
        command: getVal('acpFormCommand'),
        args: argsRaw ? argsRaw.split(/\\s+/) : [],
        env: collectAcpEnvObject(),
        sandbox: getVal('acpFormSandbox') || 'workspace-write',
        accessScope: getVal('acpFormAccessScope') || 'admin',
        allowedAgentIds: collectAllowedAgentIds(),
        allowedCwds: splitPathsInput(getVal('acpFormAllowedCwds')),
        extraReadPaths: splitPathsInput(getVal('acpFormExtraRead')),
        extraWritePaths: splitPathsInput(getVal('acpFormExtraWrite')),
        idleTtlMs: idleTtlRaw !== '' ? Number(idleTtlRaw) : 300000,
        injectRokbotMcp: mcpEl ? Boolean(mcpEl.checked) : true,
        enabled: enabledEl ? enabledEl.value !== 'false' : true
      };
      var defMode = getVal('acpFormDefaultMode');
      var defModel = getVal('acpFormDefaultModel');
      var desc = getVal('acpFormDescription');
      var presetId = getVal('acpFormPresetId');
      if (defMode) payload.defaultMode = defMode;
      if (defModel) payload.defaultModel = defModel;
      if (desc) payload.description = desc;
      if (presetId) payload.presetId = presetId;
      if (timeoutRaw !== '') payload.timeoutMs = Number(timeoutRaw);
      return payload;
    }

    var testConnBtn = document.getElementById('acpTestConnBtn');
    if (testConnBtn) {
      testConnBtn.onclick = async function () {
        var statusEl = document.getElementById('acpProbeStatus');
        var payload = buildAcpFormPayload();
        if (!payload.command) {
          toast(t('请先填写可执行命令', 'Command is required'), 'warning');
          return;
        }
        if (statusEl) statusEl.textContent = t('正在测试连接...', 'Testing connection...');
        try {
          var res = await api('/acp/agents/probe', {
            method: 'POST',
            body: JSON.stringify({
              command: payload.command,
              args: payload.args,
              env: payload.env,
              sandbox: payload.sandbox,
              allowedCwds: payload.allowedCwds,
              extraReadPaths: payload.extraReadPaths,
              extraWritePaths: payload.extraWritePaths
            })
          });
          var msg = formatProbeSummary(res, payload.command);
          if (statusEl) statusEl.textContent = msg;
          toast(msg, res && res.ok ? 'success' : 'danger');
        } catch (e) {
          if (statusEl) statusEl.textContent = '❌ ' + e.message;
          toast(e.message, 'danger');
        }
      };
    }

    var runsRefreshBtn = document.getElementById('acpRunsRefreshBtn');
    if (runsRefreshBtn) {
      runsRefreshBtn.onclick = async function () {
        try {
          var runsRes = await api('/acp/runs?limit=50');
          state.acpRuns = (runsRes && runsRes.runs) || [];
          renderPartial();
        } catch (e) { toast(e.message, 'danger'); }
      };
    }

    var acpForm = document.getElementById('acpAgentForm');
    if (acpForm) {
      acpForm.onsubmit = async function (ev) {
        ev.preventDefault();
        var id = (document.getElementById('acpFormId').value || '').trim();
        var payload = buildAcpFormPayload();
        if (!id || !payload.command) return;
        try {
          await api('/acp/agents/' + encodeURIComponent(id), {
            method: 'PUT',
            body: JSON.stringify(payload)
          });
          toast(t('已保存 ACP Agent', 'ACP Agent saved'), 'success');
          await loadExecution();
          renderPartial();
        } catch (e) { toast(e.message, 'danger'); }
      };
    }

    var acpProbeBtns = document.querySelectorAll('[data-acp-probe]');
    for (var pr = 0; pr < acpProbeBtns.length; pr++) {
      acpProbeBtns[pr].onclick = async function () {
        var pid = this.getAttribute('data-acp-probe');
        var statusEl = document.getElementById('acpProbeStatus');
        if (statusEl) statusEl.textContent = t('正在探测 ', 'Probing ') + pid + '...';
        try {
          var res = await api('/acp/agents/' + encodeURIComponent(pid) + '/probe', { method: 'POST', body: '{}' });
          var msg = formatProbeSummary(res, pid);
          if (statusEl) statusEl.textContent = msg;
          toast(msg, res && res.ok ? 'success' : 'danger');
        } catch (e) {
          if (statusEl) statusEl.textContent = e.message;
          toast(e.message, 'danger');
        }
      };
    }

    var acpToggleBtns = document.querySelectorAll('[data-acp-toggle]');
    for (var tg = 0; tg < acpToggleBtns.length; tg++) {
      acpToggleBtns[tg].onclick = async function () {
        var pid = this.getAttribute('data-acp-toggle');
        var found = (state.acpAgents || []).find(function (x) { return x.id === pid; });
        if (!found) return;
        try {
          await api('/acp/agents/' + encodeURIComponent(pid), {
            method: 'PUT',
            body: JSON.stringify(Object.assign({}, found, { enabled: !found.enabled }))
          });
          toast(t('状态已更新', 'Status updated'), 'success');
          await loadExecution();
          renderPartial();
        } catch (e) { toast(e.message, 'danger'); }
      };
    }

    var acpDelBtns = document.querySelectorAll('[data-acp-del]');
    for (var dl = 0; dl < acpDelBtns.length; dl++) {
      acpDelBtns[dl].onclick = async function () {
        var pid = this.getAttribute('data-acp-del');
        try {
          await api('/acp/agents/' + encodeURIComponent(pid), { method: 'DELETE' });
          toast(t('已删除 ACP Agent', 'ACP Agent deleted'), 'success');
          await loadExecution();
          renderPartial();
        } catch (e) { toast(e.message, 'danger'); }
      };
    }
  }
`;
