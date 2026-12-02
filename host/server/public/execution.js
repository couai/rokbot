import { t, html } from './i18n.js';
import { $ } from './ui.js';

const row = (title, control, hint = '') =>
  `<label class="row"><span class="row-copy"><span class="row-title">${title}</span>${hint ? `<span class="row-hint">${hint}</span>` : ''}</span>${control}</label>`;

const infoRow = (title, id) =>
  `<div class="row"><span class="row-copy"><span class="row-title">${title}</span></span><span id="${id}" class="status-text" data-raw></span></div>`;

export function createExecutionEditor({ api, toast, act }) {
  $('[data-panel=execution]').innerHTML = html(`<header class="page-header"><h1>执行环境</h1></header>
    <form id="instabox-form" class="section"><div class="section-head"><h2 class="section-title">接入 Instabox</h2></div><div class="card">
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
    <form id="execution-form" class="section"><div class="section-head"><h2 class="section-title">执行电脑</h2></div><div class="card">
      ${row('启用远程节点', '<input type="checkbox" name="enabled" role="switch" />', 'Bot 的命令、文件与桌面在此节点运行')}
      ${row('名称', '<input name="name" maxlength="100" required />')}
      ${row('节点地址', '<input name="url" type="text" placeholder="https://computer.example.com" data-private spellcheck="false" />')}
      ${row('节点密钥', '<input name="token" type="password" autocomplete="new-password" spellcheck="false" data-private />')}
      ${row('边缘 Cookie', '<input name="edgeCookie" type="password" autocomplete="new-password" spellcheck="false" data-private />', '可选，用于 Instabox 私有端口等边缘鉴权（如 __Host-instabox_port_auth=...）')}
      ${row('连接方式', '<select name="network"><option value="https">HTTPS</option><option value="private">私有网络 / Tailscale</option><option value="tailcat">Tailcat</option></select>')}
    </div><p class="section-note">文件保存在执行节点。切换节点后，已有文件不会自动迁移。</p>
    <div class="actions"><span id="execution-status" class="status-text" role="status"></span><button id="execution-test" class="btn" type="button">测试连接</button><button class="btn btn-primary" type="submit">保存</button></div></form>`);
  const form = $('#execution-form');
  const instaboxForm = $('#instabox-form');
  function render(config) {
    for (const key of ['name', 'url']) form.elements[key].value = config[key];
    form.elements.enabled.checked = config.enabled;
    form.elements.network.value = config.url.startsWith('tailcat:') ? 'tailcat' : config.privateNetwork ? 'private' : 'https';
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
  form.elements.network.onchange = () => { form.elements.url.placeholder = form.elements.network.value === 'tailcat' ? 'tailcat://connect/…' : 'https://computer.example.com'; };
  const body = () => ({ enabled: form.elements.enabled.checked, name: form.elements.name.value,
    url: form.elements.url.value, token: form.elements.token.value, edgeCookie: form.elements.edgeCookie.value,
    privateNetwork: form.elements.network.value === 'private' });
  form.onsubmit = event => { event.preventDefault(); act(event.submitter, async () => { render(await api('/admin/api/execution', { method: 'PUT', body: body() })); toast(t('配置已保存')); }); };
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
      } finally {
        instaboxForm.elements.apiKey.value = '';
      }
    });
  };

  return {
    async load() {
      for (const input of form.elements) input.disabled = true;
      try { render(await api('/admin/api/execution')); }
      finally { for (const input of form.elements) input.disabled = false; }
    },
  };
}
