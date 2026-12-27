const params = new URLSearchParams(location.search);
const themeParam = params.get('theme');
if (themeParam === 'dark' || themeParam === 'light') {
  document.documentElement.dataset.theme = themeParam;
}

const el = (id) => document.getElementById(id);
const state = {
  machineId: params.get('machine') || '',
  status: null,
};

function showBanner(msg) {
  const banner = el('error-banner');
  if (!msg) {
    banner.hidden = true;
    banner.textContent = '';
    return;
  }
  banner.textContent = msg;
  banner.hidden = false;
}

function showToast(msg) {
  const toast = el('action-toast');
  if (!msg) {
    toast.hidden = true;
    toast.textContent = '';
    return;
  }
  toast.textContent = msg;
  toast.hidden = false;
}

async function resolveMachineId() {
  if (state.machineId) return state.machineId;
  const res = await fetch('/local/plugins', { cache: 'no-store' });
  if (!res.ok) throw new Error(`获取设备列表失败 (HTTP ${res.status})`);
  const data = await res.json();
  const machines = Array.isArray(data?.machines) ? data.machines : [];
  const withPlugin =
    machines.find((m) => Array.isArray(m?.plugins) && m.plugins.some((p) => p?.id === 'coding-workbench' && p?.enabled !== false)) ||
    machines[0];
  if (!withPlugin?.machineId) throw new Error('未检测到在线的编码工作台设备');
  state.machineId = withPlugin.machineId;
  return state.machineId;
}

async function runCommand(command, args = {}) {
  const machineId = await resolveMachineId();
  const res = await fetch(`/local/plugins/${encodeURIComponent(machineId)}/coding-workbench/command`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ command, args }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data?.error || `命令 ${command} 失败 (HTTP ${res.status})`);
  return data?.result ?? data;
}

function renderStatus() {
  const s = state.status;
  const dot = el('status-dot');
  dot.classList.remove('is-online', 'is-offline');
  if (!s) return;
  dot.classList.add(s.online ? 'is-online' : 'is-offline');
  el('val-status').textContent = s.online ? '在线' : '离线';
  el('meta-status').textContent = s.online ? `v${s.version || '2.0.0'} · ${s.localUrl || ''}` : (s.error || '请确认桌面端或 Host 已启用工作台');
  const codexOk = Boolean(s.engines?.codex);
  const claudeOk = Boolean(s.engines?.claude);
  el('val-engines').textContent = `${codexOk ? 'Codex ✓' : 'Codex -'} / ${claudeOk ? 'Claude ✓' : 'Claude -'}`;
  el('meta-engines').textContent = codexOk || claudeOk ? '可执行编码任务' : '未检测到本地 CLI';
  el('val-threads').textContent = `${Number(s.runningCount || 0)} 运行中`;
  el('meta-threads').textContent = `${Number(s.waitingCount || 0)} 等待审批`;
  el('btn-open-lan').disabled = !s.lanUrl && !s.localUrl;
  el('subtitle').textContent = s.online ? '已就绪，可通过 RokBot 全端工作台访问' : '等待本机 Codex / Claude 服务连接';
}

async function refresh() {
  showBanner('');
  try {
    state.status = await runCommand('status');
    renderStatus();
  } catch (err) {
    showBanner(err?.message || String(err));
  }
}

el('btn-refresh').onclick = () => void refresh();
el('btn-open-console').onclick = () => window.open('/plugins/coding-workbench/', '_blank', 'noopener,noreferrer');
el('btn-open-tunnel').onclick = () => window.open('/plugins/coding-workbench/', '_blank', 'noopener,noreferrer');
el('btn-open-lan').onclick = () => {
  const url = state.status?.lanUrl || state.status?.localUrl;
  if (url) window.open(url, '_blank', 'noopener,noreferrer');
};
el('btn-redetect').onclick = async () => {
  try {
    await runCommand('detectEngines');
    showToast('已重新检测 CLI 环境');
    await refresh();
  } catch (err) {
    showBanner(err?.message || String(err));
  }
};
el('btn-test-push').onclick = async () => {
  try {
    await runCommand('testPush');
    showToast('已发送测试通知');
  } catch (err) {
    showBanner(err?.message || String(err));
  }
};

void refresh();
