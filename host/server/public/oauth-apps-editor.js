// Admin editor for the official OAuth application directory.
// Rules mirrored from the official client: Add is not Connect, every write tool
// starts switched off, and each connection gets a label so several accounts of
// the same app can live side by side.
import { t, html } from './i18n.js';
import { $, node, badge, button, toggle, confirmAction, dialog, errorText, menu } from './ui.js';
import { icon } from './icons.js';

const copy = value => typeof value === 'string' ? value : (value?.[document.documentElement.lang?.startsWith('zh') ? 'zh-CN' : 'en'] ?? value?.en ?? '');
const stateNames = { not_added: '未添加', needs_auth: '需要授权', connected: '已连接', product_managed: '由客户端负责' };
const deployNames = {
  ready: '',
  'deploy-domain-missing': '尚未配置部署域名：OAuth 回调地址无法确定，连接会被拒绝。请在部署环境设置 ROKBOT_PUBLIC_URL（例如 https://bot.example.com）。',
  'deploy-domain-is-loopback': '当前回调地址是本机地址：授权服务通常不接受，请配置公网部署域名 ROKBOT_PUBLIC_URL。',
};

export function createOAuthAppsEditor(context) {
  const { api, toast, act } = context;
  const host = node('section', 'section'), root = node('div');
  host.append(root);
  ($('[data-panel=apps] #oauth-apps-host') ?? $('[data-panel=apps]')).append(host);
  const tokenDialog = dialog(node('dialog', 'dialog'));
  host.innerHTML = html(`<div class="section-head"><h2 class="section-title">应用目录</h2><p class="section-hint">与官方客户端一致的连接应用。添加不等于已连接：授权成功后才会显示“已连接”；写操作默认关闭，只读优先。</p></div>
    <p id="oauth-apps-domain" class="error" role="alert" hidden></p>
    <p id="oauth-apps-error" class="error" role="alert" hidden></p>
    <div id="oauth-apps-filter" class="chips" role="tablist"></div>
    <div id="oauth-apps-list" class="card" aria-live="polite"></div>
    <dialog id="oauth-client-dialog" class="dialog"><form id="oauth-client-form">
      <div class="dialog-head"><h2 id="oauth-client-title">填写 OAuth 客户端</h2><button class="icon-btn" type="button" data-close aria-label="关闭">${icon('close')}</button></div>
      <div class="dialog-body">
        <p id="oauth-client-hint" class="hint"></p>
        <label class="field">OAuth Client ID<input id="oauth-client-id" type="text" autocomplete="off" spellcheck="false" required data-private /></label>
        <label class="field">OAuth Client Secret（公共客户端可留空）<input id="oauth-client-secret" type="password" autocomplete="new-password" data-private /></label>
        <p id="oauth-client-error" class="error" role="alert" hidden></p>
      </div>
      <div class="dialog-foot"><button type="button" class="btn" data-close>取消</button><button type="submit" class="btn btn-primary">保存</button></div>
    </form></dialog>
    <dialog id="oauth-account-dialog" class="dialog"><form id="oauth-account-form">
      <div class="dialog-head"><h2 id="oauth-account-title">账号标签</h2><button class="icon-btn" type="button" data-close aria-label="关闭">${icon('close')}</button></div>
      <div class="dialog-body"><label class="field">标签（例如“工作 Notion”）<input id="oauth-account-label" type="text" maxlength="40" autocomplete="off" /></label>
        <p id="oauth-account-error" class="error" role="alert" hidden></p></div>
      <div class="dialog-foot"><button type="button" class="btn" data-close>取消</button><button type="submit" class="btn btn-primary">保存</button></div>
    </form></dialog>`);
  const clientDialog = dialog($('#oauth-client-dialog'));
  const accountDialog = dialog($('#oauth-account-dialog'));
  let directory = null, categories = [], deploy = null, filter = 'all', pendingClient = null, pendingAccount = null;

  const rpc = (method, args = {}) => api('/admin/api/connectors', { method: 'POST', body: { method, args } });

  function renderFilters() {
    const groups = [{ id: 'all', name: '全部' }, ...categories];
    $('#oauth-apps-filter').replaceChildren(...groups.map(group => {
      const chip = button(copy(group.name), { size: 'sm', variant: filter === group.id ? 'primary' : undefined });
      chip.dataset.category = group.id;
      chip.setAttribute('aria-pressed', String(filter === group.id));
      chip.onclick = () => { filter = group.id; render(); };
      return chip;
    }));
  }
  function note() {
    const warning = $('#oauth-apps-domain');
    const name = deployNames[deploy?.hint ?? 'ready'];
    warning.textContent = name || '';
    warning.hidden = !name;
    if (deploy?.ready) warning.hidden = true;
  }
  function toolsRow(entry) {
    const details = node('details', 'connector-tools');
    details.append(node('summary', '', t('工具（{0}）', entry.tools.length)));
    const list = node('ul');
    const disabled = new Set(entry.disabledTools ?? []);
    for (const tool of entry.tools) {
      const line = node('li', 'oauth-tool');
      const input = toggle(!disabled.has(tool.name), `${copy(entry.name)} · ${tool.name}`);
      input.onchange = () => act(input, async () => {
        await rpc('setOAuthAppTool', { appId: entry.id, toolName: tool.name, enabled: input.checked });
        toast(t('工具权限已更新')); await load();
      });
      const label = node('span', '', `${tool.name}${tool.tier === 'write' ? t('（写操作）') : ''}`), desc = node('span', 'hint', copy(tool.description));
      line.append(input, label, desc); list.append(line);
    }
    details.append(list);
    details.append(node('p', 'hint', t('写操作默认关闭；开启后重新授权会额外申请对应权限。')));
    return details;
  }
  function entryRow(entry) {
    const name = copy(entry.name);
    const productManaged = entry.state === 'product_managed' || entry.productManaged;
    const status = productManaged ? 'product_managed' : entry.added ? (entry.authorizationStatus === 'connected' ? 'connected' : 'needs_auth') : 'not_added';
    const badges = [badge(t(stateNames[status]), status === 'connected' ? 'success' : status === 'needs_auth' ? 'warn' : '')];
    if (entry.added && status !== 'connected') badges.push(badge(t('已添加未授权'), 'warn'));
    const actions = [];
    if (!entry.added) {
      const add = button(t('添加'), { variant: 'primary', size: 'sm' });
      add.onclick = () => act(add, async () => { await rpc('addOAuthApp', { appId: entry.id }); toast(t('已添加，接下来去授权')); await load(); });
      actions.push(add);
    } else {
      const needsClient = entry.requiresClient && !entry.clientConfigured;
      const authorize = button(t(needsClient ? '填写 OAuth 客户端' : entry.authorizationStatus === 'connected' ? '再添加一个账号' : '去授权'), { variant: 'primary', size: 'sm' });
      authorize.disabled = !deploy?.ready && !productManaged;
      authorize.onclick = () => act(authorize, async () => {
        if (productManaged) throw new Error(t('此应用由官方客户端负责授权，RokBot Host 暂不能代为完成连接'));
        if (needsClient) return openClient(entry);
        await startConsent(entry);
      });
      const more = [];
      if (entry.accounts?.length) {
        for (const account of entry.accounts) {
          more.push({ label: `“${account.label || account.key}” · ${t('设为当前账号')}`, run: () => act(authorize, () => rpc('setOAuthAppActiveAccount', { appId: entry.id, accountKey: account.key }).then(load)) });
          more.push({ label: `“${account.label || account.key}” · ${t('重命名')}`, run: () => openAccount(entry, account) });
          more.push({ label: `“${account.label || account.key}” · ${t('断开')}`, danger: true, run: () => act(authorize, () => rpc('removeOAuthAppAccount', { appId: entry.id, accountKey: account.key }).then(load)) });
        }
      }
      more.push({ label: t(entry.requiresClient ? '更新 OAuth 客户端' : '设置'), run: () => exitOrConfigure(entry) });
      more.push({ label: t('移除'), danger: true, run: () => act(authorize, async () => {
        if (!await confirmAction({ title: t('从目录移除“{0}”？', name), action: t('移除') })) return;
        await rpc('removeOAuthApp', { appId: entry.id }); await load();
      }) });
      if (entry.accounts?.length) more.push({ label: t('填写访问令牌'), run: () => openToken(entry) });
      actions.push(authorize, menu(t('{0} 的更多操作', name), more));
    }
    const meta = [t('已连接 {0} 个账号', entry.accounts?.length ?? 0), entry.notice ? copy(entry.notice) : ''].filter(Boolean);
    const element = node('div', 'item connector-row');
    const heading = node('div', 'item-title'); heading.append(node('span', '', name), ...badges);
    const body = node('div', 'item-copy'); body.append(heading, node('p', 'item-desc', copy(entry.reauthDescription)), node('p', 'item-meta', meta.join(' · ')));
    if (entry.scopes?.read?.length) body.append(node('p', 'item-meta', t('授权范围：{0}', [...entry.scopes.read, ...(entry.scopes.write ?? [])].join(', '))));
    if (entry.accounts?.length) {
      const list = node('ul', 'oauth-accounts');
      for (const account of entry.accounts) list.append(node('li', '', `${account.label || account.key}${account.connected ? t(' · 已授权') : t(' · 待完成')}`));
      body.append(list);
    }
    if (entry.tools?.length) body.append(toolsRow(entry));
    const trailing = node('div', 'item-actions'); trailing.append(...actions);
    const lead = node('span', 'item-icon'); lead.textContent = [...name][0]?.toUpperCase() ?? '·';
    element.append(lead, body, trailing);
    element.dataset.appId = entry.id;
    return element;
  }
  function exitOrConfigure(entry) {
    if (entry.requiresClient) return openClient(entry);
    if (entry.discovery) return toast(t('此应用使用动态客户端注册，无需填写 Client ID'));
    return openClient(entry);
  }
  function openClient(entry) {
    pendingClient = entry;
    $('#oauth-client-title').textContent = t('填写 {0} 的 OAuth 客户端', copy(entry.name));
    $('#oauth-client-hint').textContent = t('在 {0} 创建应用，回调地址填 {1}', entry.registration || t('服务商控制台'), entry.redirectUri || t('（需先配置部署域名）'));
    $('#oauth-client-id').value = '';
    $('#oauth-client-secret').value = '';
    $('#oauth-client-error').hidden = true;
    clientDialog.showModal();
  }
  /** Some providers (for example GitHub) only issue a token from an OAuth App; accept it here. */
  function openToken(entry) {
    tokenDialog.innerHTML = html(`<form><div class="dialog-head"><h2>${t('填写 {0} 的访问令牌', copy(entry.name))}</h2><button class="icon-btn" type="button" data-close aria-label="关闭">关闭</button></div>
      <div class="dialog-body"><p class="hint">${t('令牌只会保存在本机 Host，用于代替浏览器授权。')}</p>
      <label class="field">${t('访问令牌')}<input name="token" type="password" required autocomplete="new-password" data-private /></label>
      <p class="error" role="alert" hidden></p></div>
      <div class="dialog-foot"><button type="button" class="btn" data-close>${t('取消')}</button><button type="submit" class="btn btn-primary">${t('保存')}</button></div></form>`);
    tokenDialog.showModal();
    const form = tokenDialog.querySelector('form');
    form.addEventListener('submit', event => {
      event.preventDefault(); event.stopImmediatePropagation();
      act(event.submitter, async () => {
        try {
          await rpc('setOAuthAppToken', { appId: entry.id, token: form.elements.token.value });
          tokenDialog.close(); toast(t('访问令牌已保存')); await load();
        } catch (error) { errorText(form.querySelector('.error'), error); }
      });
    }, { once: true });
  }
  function openAccount(entry, account) {
    pendingAccount = { entry, account };
    $('#oauth-account-title').textContent = t('账号标签');
    $('#oauth-account-label').value = account.label ?? '';
    $('#oauth-account-error').hidden = true;
    accountDialog.showModal();
  }
  async function startConsent(entry) {
    const result = await rpc('authenticateMcpServer', { serverId: entry.id, forceReauth: true });
    if (result.status !== 'started' || !result.authorizationUrl) throw new Error(t('无法开始授权，请检查 OAuth 客户端和部署域名'));
    const url = new URL(result.authorizationUrl);
    if (!['http:', 'https:'].includes(url.protocol)) throw new Error(t('授权地址无效'));
    location.assign(url.href);
  }
  function render() {
    renderFilters(); note();
    const entries = (directory ?? []).flatMap(group => group.entries ?? [])
      .filter(entry => filter === 'all' || entry.category === filter);
    const items = entries.map(entryRow);
    $('#oauth-apps-list').replaceChildren(...items);
  }
  async function load() {
    try {
      const result = await api('/admin/api/connectors');
      directory = result.oauthApps ?? [];
      categories = result.categories ?? [];
      deploy = result.deploy ?? null;
      $('#oauth-apps-error').hidden = true;
      render();
    } catch (error) { errorText('#oauth-apps-error', error); }
  }
  $('#oauth-client-form').addEventListener('submit', event => {
    event.preventDefault();
    act(event.submitter, async () => {
      try {
        await rpc('setOAuthAppClient', { appId: pendingClient.id, clientId: $('#oauth-client-id').value.trim(), clientSecret: $('#oauth-client-secret').value });
        clientDialog.close();
        toast(t('OAuth 客户端已保存（仅保存在本机 Host）'));
        await startConsent(pendingClient);
      } catch (error) { errorText('#oauth-client-error', error); }
    });
  });
  $('#oauth-account-form').addEventListener('submit', event => {
    event.preventDefault();
    act(event.submitter, async () => {
      try {
        await rpc('renameOAuthAppAccount', { appId: pendingAccount.entry.id, accountKey: pendingAccount.account.key, label: $('#oauth-account-label').value });
        accountDialog.close(); await load();
      } catch (error) { errorText('#oauth-account-error', error); }
    });
  });
  return { load, reset() { tokenDialog.close(); directory = null; categories = []; filter = 'all'; clientDialog.close(); accountDialog.close(); $('#oauth-apps-list').replaceChildren(); } };
}
