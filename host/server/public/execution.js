import { t, html } from './i18n.js';
import { $, node, button, dropdown } from './ui.js';

const row = (title, control, hint = '') =>
  `<label class="row"><span class="row-copy"><span class="row-title">${title}</span>${hint ? `<span class="row-hint">${hint}</span>` : ''}</span>${control}</label>`;

const infoRow = (title, id) =>
  `<div class="row"><span class="row-copy"><span class="row-title">${title}</span></span><span id="${id}" class="status-text" data-raw></span></div>`;

const kindLabels = { local: '本机', remote: '远程执行节点', instabox: 'Instabox 云电脑' };
const statusLabels = { running: '运行中', unknown: '状态未知', unavailable: '不可用', disabled: '已停用', error: '连接失败' };

export function createExecutionEditor({ api, toast, act }) {
  $('[data-panel=execution]').innerHTML = html(`<header class="page-header"><h1>执行环境</h1></header>
    <section id="boxes-section" class="section"><div class="section-head"><h2 class="section-title">已注册 Box</h2></div>
      <div id="boxes-list" class="card"></div>
      <div class="card">
        ${row('全局默认 Box', '<span id="default-box"></span>', '没有单独指定 Box 的 Bot 都在这里运行')}
      </div>
      <div class="actions"><span id="default-box-status" class="status-text" role="status"></span></div>
      <p class="section-note">本机 Box 由当前部署自带；Instabox 云电脑和远程执行节点在此注册。单独指定某个 Bot 使用哪台 Box，见下方列表。</p>
    </section>
    <section class="section"><div class="section-head"><h2 class="section-title">Bot 使用的 Box</h2><div class="section-actions"><span id="bot-box-badge" class="badge">0 个 Bot</span></div></div>
      <div id="bot-box-list" class="card"></div>
      <p class="section-note">未单独指定的 Bot 跟随全局默认；选择「不使用 Box」的 Bot 不运行命令、文件和桌面能力。</p>
    </section>
    <form id="instabox-form" class="section"><div class="section-head"><h2 class="section-title">接入 Instabox 云电脑</h2></div><div class="card">
      ${row('Instabox API Key', '<input name="apiKey" type="password" autocomplete="off" spellcheck="false" data-private placeholder="ibk_..." required />', '仅在本次接入时于内存中使用，绝不落盘或写入日志')}
      ${row('已有机器 ID', '<input name="machineId" type="text" placeholder="留空自动创建新云电脑" spellcheck="false" />', '可选，填写已有机器 ID（如 m_...）将直接配置并接入该机')}
    </div>
    <div id="instabox-result" class="card" hidden>
      ${infoRow('机器名', 'instabox-machine')}
      ${infoRow('运行状态', 'instabox-state')}
      ${infoRow('桌面屏幕', 'instabox-desktop')}
    </div>
    <p class="section-note">一键完成云电脑准备、宿主直起 box 安装、私有 18443 端口发布与边缘 Cookie 写入。</p>
    <div class="actions"><span id="instabox-status" class="status-text" role="status"></span><button id="instabox-connect" class="btn btn-primary" type="submit">一键接入</button></div></form>
    <form id="execution-form" class="section"><div class="section-head"><h2 class="section-title">远程执行节点（单节点旧入口）</h2></div><div class="card">
      ${row('启用远程节点', '<input type="checkbox" name="enabled" role="switch" />', '仅在没有注册其它 Box 时生效；注册了 Box 后以上方列表和全局默认 Box 为准')}
      ${row('名称', '<input name="name" maxlength="100" required />')}
      ${row('节点地址', '<input name="url" type="text" placeholder="https://computer.example.com" data-private spellcheck="false" />')}
      ${row('节点密钥', '<input name="token" type="password" autocomplete="new-password" spellcheck="false" data-private />')}
      ${row('边缘 Cookie', '<input name="edgeCookie" type="password" autocomplete="new-password" spellcheck="false" data-private />', '可选，用于 Instabox 私有端口等边缘鉴权（如 __Host-instabox_port_auth=...）')}
      ${row('连接方式', '<span id="network-slot"></span>')}
    </div><p class="section-note">文件保存在执行节点。切换节点后，已有文件不会自动迁移。</p>
    <div class="actions"><span id="execution-status" class="status-text" role="status"></span><button id="execution-test" class="btn" type="button">测试连接</button><button class="btn btn-primary" type="submit">保存</button></div></form>`);
  const form = $('#execution-form');
  const instaboxForm = $('#instabox-form');
  const boxesList = $('#boxes-list');
  const botBoxList = $('#bot-box-list');
  const defaultSelect = dropdown({ id: 'default-box-select', label: t('全局默认 Box') });
  defaultSelect.id = 'default-box-select';
  $('#default-box').append(defaultSelect);
  // The connection-mode drop-down carries a name, so it must live inside the form to submit with it.
  const networkSelect = dropdown({ name: 'network', label: t('连接方式') });
  networkSelect.replaceChildren(
    new Option('HTTPS', 'https'), new Option(t('私有网络 / Tailscale'), 'private'), new Option('Tailcat', 'tailcat'));
  // Keep the form's named field working: SandSelect exposes `.name`, so form.elements sees it like a select.
  $('#network-slot').append(networkSelect);
  let boxes = [];
  let bindings = {};
  let defaultBoxId = null;
  let agents = [];

  // One choice list for every selector on the page: each box plus "no box" where it makes sense.
  function boxOptions({ includeNone = false, includeDefault = false } = {}) {
    const options = [];
    if (includeDefault) options.push({ value: 'default', label: t('跟随全局默认') });
    for (const box of boxes) options.push({ value: box.id, label: boxLabel(box) });
    if (includeNone) options.push({ value: 'none', label: t('不使用 Box') });
    return options;
  }

  function boxLabel(box) {
    const kind = kindLabels[box.kind] ?? box.kind;
    const tags = [kind, statusLabels[box.status] ?? box.status, box.builtin ? t('本机内置') : ''].filter(Boolean);
    return `${box.name} · ${tags.join(' · ')}`;
  }

  function selectOf(options, value, label) {
    const select = dropdown({ label });
    select.setAttribute('aria-label', label);
    select.replaceChildren(...options.map(option => new Option(option.label, option.value)));
    select.value = options.some(option => option.value === value) ? value : (options[0]?.value ?? '');
    return select;
  }

  function target(box) {
    return box.endpoint?.url || (box.endpoint?.host ? `${box.endpoint.host}:${box.endpoint.execPort ?? 1337}` : '-');
  }

  function renderBoxes() {
    boxesList.replaceChildren();
    if (!boxes.length) {
      const emptyRow = node('div', 'row');
      emptyRow.textContent = t('尚未注册任何 Box');
      boxesList.append(emptyRow);
      return;
    }
    for (const box of boxes) {
      const item = node('div', 'row');
      const copy = node('span', 'row-copy');
      const title = node('span', 'row-title', `${box.name} (${box.id})`);
      const hint = node('span', 'row-hint',
        `${boxLabel(box)}${box.isDefault ? ` · ${t('全局默认')}` : ''} · ${target(box)}`
        + (box.lastError ? ` · ${box.lastError}` : ''));
      copy.append(title, hint);
      const actions = node('span', 'actions');
      const test = button(t('测试连接'), { onClick: async () => {
        test.disabled = true;
        try {
          const result = await api(`/admin/api/boxes/${encodeURIComponent(box.id)}/test`, { method: 'POST' });
          toast(result.ok ? t('{0} 可用', box.name) : t('{0} 连接失败：{1}', box.name, result.error ?? result.status), !result.ok);
          await refreshBoxes();
        } catch (error) { toast(error.message, true); }
        finally { test.disabled = false; }
      } });
      actions.append(test);
      if (!box.isDefault) {
        actions.append(button(t('设为全局默认'), { onClick: async () => {
          try {
            await api(`/admin/api/boxes/${encodeURIComponent(box.id)}/default`, { method: 'POST' });
            toast(t('已将 {0} 设为全局默认', box.name));
            await refreshBoxes();
          } catch (error) { toast(error.message, true); }
        } }));
      }
      item.append(copy, actions);
      boxesList.append(item);
    }
  }

  function renderDefaultSelector() {
    defaultSelect.replaceChildren(...boxOptions().map(option => new Option(option.label, option.value)));
    defaultSelect.value = defaultBoxId ?? boxes[0]?.id ?? '';
    defaultSelect.disabled = boxes.length === 0;
  }

  async function renderBotBoxes() {
    botBoxList.replaceChildren();
    if (!agents.length) {
      const emptyRow = node('div', 'row');
      emptyRow.textContent = t('Host 尚未报告任何 Bot');
      botBoxList.append(emptyRow);
      $('#bot-box-badge').textContent = t('0 个 Bot');
      return;
    }
    const options = boxOptions({ includeNone: true, includeDefault: true });
    const rows = agents.map(agent => ({ id: agent.id, name: agent.name || agent.id, isGroup: agent.isGroup === true }));
    const resolved = await Promise.all(rows.map(async bot => {
      const value = bindings[bot.id] ?? 'default';
      const choice = selectOf(options, value, t('{0} 使用的 Box', bot.name));
      // The resolved box tells the operator what "跟随全局默认" currently means for this Bot.
      const effective = node('span', 'row-hint');
      effective.textContent = value === 'none'
        ? t('不使用 Box')
        : value === 'default'
          ? t('跟随全局默认：{0}', boxes.find(box => box.id === defaultBoxId)?.name ?? t('未设置'))
          : t('单独指定');
      choice.onchange = async () => {
        choice.disabled = true;
        try {
          if (choice.value === 'default') {
            await api(`/admin/api/bots/${encodeURIComponent(bot.id)}/box`, { method: 'DELETE' });
            delete bindings[bot.id];
          } else {
            await api(`/admin/api/bots/${encodeURIComponent(bot.id)}/box`, { method: 'PUT', body: { executionBoxId: choice.value } });
            bindings[bot.id] = choice.value;
          }
          toast(t('已保存 {0} 的 Box', bot.name));
          await renderBotBoxes();
        } catch (error) {
          toast(error.message, true);
          choice.value = value;
        } finally { choice.disabled = false; }
      };
      return { bot, choice, effective };
    }));
    for (const { bot, choice, effective } of resolved) {
      const item = node('div', 'row');
      const copy = node('span', 'row-copy');
      const title = node('span', 'row-title', bot.name);
      title.append(...(bot.isGroup ? [node('span', 'badge', t('群聊'))] : []));
      copy.append(title, effective);
      item.append(copy, choice);
      botBoxList.append(item);
    }
    $('#bot-box-badge').textContent = t('{0} 个 Bot', rows.length);
  }

  async function refreshBoxes() {
    const payload = await api('/admin/api/boxes');
    boxes = payload?.boxes ?? [];
    bindings = payload?.bindings ?? {};
    defaultBoxId = payload?.defaultBoxId ?? null;
    renderBoxes();
    renderDefaultSelector();
    await renderBotBoxes();
  }

  defaultSelect.onchange = async () => {
    const chosen = boxes.find(box => box.id === defaultSelect.value);
    if (!chosen) return;
    defaultSelect.disabled = true;
    try {
      await api(`/admin/api/boxes/${encodeURIComponent(chosen.id)}/default`, { method: 'POST' });
      $('#default-box-status').textContent = t('全局默认：{0}', chosen.name);
      toast(t('已将 {0} 设为全局默认', chosen.name));
      await refreshBoxes();
    } catch (error) {
      toast(error.message, true);
      await refreshBoxes();
    } finally { defaultSelect.disabled = false; }
  };

  function render(config) {
    for (const key of ['name', 'url']) form.elements[key].value = config[key];
    form.elements.enabled.checked = config.enabled;
    networkSelect.value = config.url.startsWith('tailcat:') ? 'tailcat' : config.privateNetwork ? 'private' : 'https';
    form.elements.token.value = ''; form.elements.token.placeholder = t(config.hasToken ? '已保存，留空保留' : '输入节点密钥');
    form.elements.edgeCookie.value = ''; form.elements.edgeCookie.placeholder = t(config.hasEdgeCookie ? '已保存，留空保留' : '可选，name=value');
    $('#execution-status').textContent = t(config.applied ? '配置已应用' : config.revision ? '任务结束后应用' : '等待节点配置');
  }

  function renderInstaboxResult(result) {
    const machine = result?.machine ?? {};
    const label = machine.name && machine.id && machine.name !== machine.id
      ? `${machine.name} (${machine.id})`
      : (machine.name || machine.id || '-');
    const stateLabel = result?.ok
      ? `${machine.state || 'running'} · ${t('节点就绪')}`
      : `${machine.state || 'unknown'} · ${t('节点未就绪')}`;
    const desktopLabel = result?.desktopReady ? t('可用') : t('不可用');
    $('#instabox-machine').textContent = label;
    $('#instabox-state').textContent = stateLabel;
    $('#instabox-desktop').textContent = desktopLabel;
    $('#instabox-result').hidden = false;
    $('#instabox-status').textContent = t(result?.ok ? 'Instabox 已接入' : '已写入配置，等待节点就绪');
  }

  networkSelect.onchange = () => { form.elements.url.placeholder = networkSelect.value === 'tailcat' ? 'tailcat://connect/…' : 'https://computer.example.com'; };
  const body = () => ({ enabled: form.elements.enabled.checked, name: form.elements.name.value,
    url: form.elements.url.value, token: form.elements.token.value, edgeCookie: form.elements.edgeCookie.value,
    privateNetwork: networkSelect.value === 'private' });
  form.onsubmit = event => { event.preventDefault(); act(event.submitter, async () => {
    try { render(await api('/admin/api/execution', { method: 'PUT', body: body() })); toast(t('配置已保存')); await refreshBoxes(); }
    catch (error) { toast(error.message, true); }
  }); };
  $('#execution-test').onclick = () => act($('#execution-test'), async () => {
    const result = await api('/admin/api/execution/test', { method: 'POST', body: body() });
    $('#execution-status').textContent = t(result.ok ? '节点就绪' : '节点未就绪');
    toast(t(result.ok ? '节点就绪' : '节点未就绪'), !result.ok);
  });
  instaboxForm.onsubmit = event => {
    event.preventDefault();
    act(event.submitter, async () => {
      const payload = {
        apiKey: instaboxForm.elements.apiKey.value.trim(),
        ...(instaboxForm.elements.machineId.value.trim() ? { machineId: instaboxForm.elements.machineId.value.trim() } : {}),
      };
      $('#instabox-status').textContent = t('正在接入 Instabox…');
      try {
        const result = await api('/admin/api/execution/instabox', { method: 'POST', body: payload });
        if (result.execution) render(result.execution);
        renderInstaboxResult(result);
        toast(t(result.ok ? 'Instabox 已接入' : '已写入配置，等待节点就绪'), !result.ok);
        await refreshBoxes();
      } catch (error) {
        toast(error.message, true);
      } finally {
        instaboxForm.elements.apiKey.value = '';
      }
    });
  };

  return {
    async load() {
      for (const input of form.elements) input.disabled = true;
      try {
        const [config] = await Promise.all([api('/admin/api/execution')]);
        render(config);
        await refreshBoxes();
      } catch (error) {
        toast(error.message, true);
      } finally { for (const input of form.elements) input.disabled = false; }
    },
    status(state) {
      const next = state?.host?.agents ?? [];
      const signature = JSON.stringify(next.map(agent => [agent.id, agent.name, agent.isGroup === true]));
      if (signature === JSON.stringify(agents.map(agent => [agent.id, agent.name, agent.isGroup === true]))) return;
      agents = next;
      // Re-render the Bot rows only when the Bot list itself changed; a pending selection survives otherwise.
      renderBotBoxes().catch(() => {});
    },
    reset() {
      boxes = []; bindings = {}; defaultBoxId = null; agents = [];
      boxesList?.replaceChildren();
      botBoxList?.replaceChildren();
      defaultSelect?.replaceChildren();
    },
  };
}
