import { rokText as text } from './i18n.mjs';
import { normalizePairingCode } from './pairing-code.mjs';
const server = document.querySelector('#server');
const tailcat = document.querySelector('#tailcat');
const key = document.querySelector('#key');
const username = document.querySelector('#username');
const password = document.querySelector('#password');
const keyGroup = document.querySelector('#key-group');
const passwordGroup = document.querySelector('#password-group');
const toggleCode = document.querySelector('#toggle-code');
const authHint = document.querySelector('#auth-hint');
const status = document.querySelector('#status');
const connect = document.querySelector('#connect');
const disconnect = document.querySelector('#disconnect');
let saved = null;
let authMode = 'password';
const canRetry = () => Boolean(saved && server.value === saved.server && tailcat.checked === (saved.preferTailcat ?? saved.tailcat === true));
document.documentElement.lang = /^zh/i.test(window.connection.locale) ? 'zh-CN' : 'en';
document.title = text('连接 RokBot', 'Connect RokBot');
document.querySelector('h1').textContent = text('连接你的 RokBot', 'Connect your RokBot');
document.querySelector('[for=server]').textContent = text('Host 公网地址', 'Host address');
const tailcatLabel = document.querySelector('#tailcat-label');
if (tailcatLabel) tailcatLabel.textContent = text('尝试 Tailcat 直连（失败自动回退公网地址）', 'Try Tailcat direct (auto-fallback to public URL)');
tailcat.checked = true;
server.type = 'text';
server.placeholder = 'https://bot.example.com';
document.querySelector('[for=key]').textContent = text('配对码', 'Pairing code');
document.querySelector('[for=username]').textContent = text('用户名', 'Username');
document.querySelector('[for=password]').textContent = text('密码', 'Password');
if (toggleCode) toggleCode.textContent = text('改用设备码配对', 'Use a pairing code instead');
key.placeholder = text('配对码', 'Pairing code');
username.placeholder = text('用户名（默认管理员可留空）', 'Username (optional for admin)');
password.placeholder = text('密码', 'Password');
connect.textContent = text('连接', 'Connect');
const updateRetry = () => {
  const retry = canRetry();
  key.required = authMode === 'code' && !retry;
  password.required = authMode === 'password' && !retry;
  key.placeholder = authMode === 'code' && retry ? text('可留空以重新连接', 'Leave blank to reconnect') : text('配对码', 'Pairing code');
  password.placeholder = authMode === 'password' && retry ? text('可留空以重新连接', 'Leave blank to reconnect') : text('密码', 'Password');
  if (saved) {
    const emptyCred = authMode === 'password' ? (!password.value && !username.value) : !key.value;
    connect.textContent = retry && emptyCred ? text('重新连接', 'Reconnect') : text('重新配对', 'Pair again');
  }
};
// Account/password is the primary path; pairing code hides behind a collapsible link (kept, never removed).
const setAuthMode = nextMode => {
  authMode = nextMode === 'code' ? 'code' : 'password';
  const isPassword = authMode === 'password';
  keyGroup.hidden = isPassword;
  passwordGroup.hidden = !isPassword;
  key.disabled = isPassword;
  username.disabled = !isPassword;
  password.disabled = !isPassword;
  if (authHint) {
    authHint.hidden = false;
    authHint.textContent = isPassword
      ? text('输入 Host 地址和账号密码登录（默认管理员可留空用户名）', 'Sign in with the Host address and your account (username optional for the admin)')
      : text('输入 Host 地址和 6 位设备配对码完成配对', 'Sign in with the Host address and a 6-digit pairing code');
  }
  if (toggleCode) {
    toggleCode.textContent = isPassword
      ? text('改用设备码配对', 'Use a pairing code instead')
      : text('改用账号密码登录', 'Use account sign-in instead');
    toggleCode.setAttribute?.('aria-expanded', String(!isPassword));
  }
  updateRetry();
};
setAuthMode('password');
toggleCode?.addEventListener('click', () => {
  if (connect.disabled) return;
  const next = authMode === 'password' ? 'code' : 'password';
  setAuthMode(next);
  (next === 'code' ? key : username).focus?.();
});
tailcat.onchange = () => {
  server.type = 'text';
  server.placeholder = 'https://bot.example.com';
  updateRetry();
};
server.addEventListener('input', updateRetry);
username.addEventListener('input', updateRetry);
password.addEventListener('input', updateRetry);
const tidyKey = () => { key.value = normalizePairingCode(key.value); updateRetry(); };
key.addEventListener('input', event => { if (!event.isComposing) tidyKey(); });
key.addEventListener('compositionend', tidyKey);
disconnect.textContent = text('退出连接', 'Disconnect');
const setStatus = (message, tone = 'error') => {
  status.textContent = message;
  if (typeof status.setAttribute === 'function') {
    if (message) status.setAttribute('data-tone', tone);
    else status.removeAttribute?.('data-tone');
  }
};
window.connection.status().then(result => {
  saved = result.paired && !result.connected ? result : null;
  server.value = result.publicServer || result.server || '';
  tailcat.checked = result.preferTailcat !== undefined ? result.preferTailcat === true : (result.paired ? result.tailcat === true : true);
  tailcat.onchange();
  disconnect.hidden = !result.paired;
  if (result.error) setStatus(result.error, 'error');
  if (result.connected) connect.textContent = text('重新配对', 'Pair again');
}).catch(error => { setStatus(error.message, 'error'); });
const setBusy = busy => {
  connect.disabled = busy;
  disconnect.disabled = busy;
  if (toggleCode) toggleCode.disabled = busy;
  if (busy) document.body?.setAttribute?.('aria-busy', 'true');
  else document.body?.removeAttribute?.('aria-busy');
};
document.querySelector('#form').addEventListener('submit', async event => {
  event.preventDefault();
  if (connect.disabled) return;
  setBusy(true);
  setStatus(text('正在连接…', 'Connecting…'), 'info');
  try {
    const trimmedUsername = username.value.trim();
    const isPasswordRetry = authMode === 'password' && canRetry() && !password.value && !trimmedUsername;
    const result = authMode === 'password'
      ? await window.connection.pair(server.value, password.value, tailcat.checked, isPasswordRetry, 'password', trimmedUsername)
      : await window.connection.pair(server.value, key.value, tailcat.checked, canRetry() && !key.value, 'code');
    if (!result.ok) throw new Error(result.error || text('连接失败，请检查地址和凭证后重试。', 'Could not connect. Check the address and credentials, then try again.'));
    key.value = ''; password.value = ''; setStatus(text('已连接', 'Connected'), 'ok');
  } catch (error) { setStatus(error?.message || text('连接失败，请重试。', 'Could not connect. Try again.'), 'error'); }
  finally { setBusy(false); }
});
disconnect.addEventListener('click', async () => {
  if (disconnect.disabled) return;
  setBusy(true);
  try {
    await window.connection.disconnect(); key.value = ''; username.value = ''; password.value = ''; disconnect.hidden = true; saved = null; updateRetry();
    connect.textContent = text('连接', 'Connect'); setStatus(text('已断开', 'Disconnected'), 'info');
  } catch (error) { setStatus(error?.message || text('连接失败，请重试。', 'Could not connect. Try again.'), 'error'); }
  finally { setBusy(false); }
});

const savedAccountsBox = document.querySelector('#saved-accounts');
const savedAccountsTitle = document.querySelector('#saved-accounts-title');
const savedAccountsList = document.querySelector('#saved-accounts-list');
if (savedAccountsTitle) savedAccountsTitle.textContent = text('已保存的账号（点击切换）', 'Saved accounts');

async function loadSavedAccounts() {
  if (typeof window.connection?.listAccounts !== 'function' || !savedAccountsBox || !savedAccountsList || typeof document.createElement !== 'function') return;
  try {
    const res = await window.connection.listAccounts();
    const accounts = Array.isArray(res?.accounts) ? res.accounts : [];
    savedAccountsBox.hidden = accounts.length === 0;
    if (typeof savedAccountsList.replaceChildren !== 'function') return;
    const rows = accounts.map(acc => {
      const row = document.createElement('div');
      row.className = 'saved-account-row';
      const meta = document.createElement('div');
      meta.className = 'saved-account-meta';
      const title = document.createElement('strong');
      const label = acc.user?.displayName || acc.user?.username || acc.deviceId;
      title.textContent = label;
      const sub = document.createElement('span');
      sub.textContent = acc.server || (acc.tailcat ? 'Tailcat' : '');
      meta.append(title, sub);
      const actions = document.createElement('div');
      actions.className = 'saved-account-actions';
      if (acc.active) {
        const badge = document.createElement('span');
        badge.className = 'account-badge';
        badge.textContent = text('当前', 'Active');
        actions.append(badge);
      } else {
        const switchBtn = document.createElement('button');
        switchBtn.type = 'button';
        switchBtn.textContent = text('切换', 'Switch');
        switchBtn.onclick = async () => {
          setStatus(text('正在切换账号…', 'Switching account…'), 'info');
          const switched = await window.connection.switchAccount(acc.id);
          if (!switched?.ok) { setStatus(switched?.error || text('切换失败', 'Switch failed'), 'error'); }
          else { setStatus(text('已切换', 'Switched'), 'ok'); void loadSavedAccounts(); }
        };
        actions.append(switchBtn);
      }
      const removeBtn = document.createElement('button');
      removeBtn.type = 'button';
      removeBtn.className = 'ghost account-remove';
      removeBtn.textContent = text('移除', 'Remove');
      removeBtn.onclick = async () => {
        await window.connection.removeAccount(acc.id);
        void loadSavedAccounts();
      };
      actions.append(removeBtn);
      row.append(meta, actions);
      return row;
    });
    savedAccountsList.replaceChildren(...rows);
  } catch {}
}
void loadSavedAccounts();
