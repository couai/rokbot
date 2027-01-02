import { buildAgyMountShimScript } from './browser-shim.js';
import { AGY_REMOTE_MOUNT_PREFIX } from './constants.js';

function appendMachineQuery(rawPath: string, machineId?: string | null): string {
  const m = typeof machineId === 'string' ? machineId.trim() : '';
  if (!m) return rawPath;
  const hashIdx = rawPath.indexOf('#');
  const basePart = hashIdx >= 0 ? rawPath.slice(0, hashIdx) : rawPath;
  const hashPart = hashIdx >= 0 ? rawPath.slice(hashIdx) : '';
  if (/[?&]machine=/.test(basePart)) return rawPath;
  return `${basePart}${basePart.includes('?') ? '&' : '?'}machine=${encodeURIComponent(m)}${hashPart}`;
}

export function rewriteAgyHtml(
  html: string,
  mountPrefix = AGY_REMOTE_MOUNT_PREFIX,
  defaultLang = 'zh',
  machineId?: string | null,
): string {
  const escapedPrefix = mountPrefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/^\\\//, '');
  const attrRe = new RegExp(`(\\b(?:src|href|action|poster|data-src)\\s*=\\s*)(["'])\\/(?!\\/|${escapedPrefix}\\/)([^"']*)\\2`, 'gi');
  let out = html.replace(attrRe, (_m, attr: string, quote: string, rest: string) => {
    return `${attr}${quote}${appendMachineQuery(`${mountPrefix}/${rest}`, machineId)}${quote}`;
  });
  out = out.replace(/url\((["']?)\/(?!\/|plugins\/agy-remote\/)([^)"']+)\1\)/gi, (_m, q: string, rest: string) => {
    return `url(${q}${appendMachineQuery(`${mountPrefix}/${rest}`, machineId)}${q})`;
  });
  const shim = buildAgyMountShimScript(mountPrefix, defaultLang, machineId);
  const headMatch = /<head[^>]*>/i.exec(out);
  if (headMatch) {
    const idx = headMatch.index + headMatch[0].length;
    out = out.slice(0, idx) + shim + out.slice(idx);
  } else {
    out = shim + out;
  }
  return out;
}

export function rewriteManifestJson(raw: string, mountPrefix = AGY_REMOTE_MOUNT_PREFIX, machineId?: string | null): string {
  try {
    const obj = JSON.parse(raw) as Record<string, unknown>;
    const fixPath = (val: unknown): unknown => {
      if (typeof val !== 'string' || !val.startsWith('/') || val.startsWith('//')) return val;
      if (val === mountPrefix || val.startsWith(`${mountPrefix}/`)) return appendMachineQuery(val, machineId);
      return appendMachineQuery(`${mountPrefix}${val}`, machineId);
    };
    if (obj.start_url !== undefined) obj.start_url = fixPath(obj.start_url);
    if (obj.scope !== undefined) obj.scope = `${mountPrefix}/`;
    if (Array.isArray(obj.icons)) {
      obj.icons = obj.icons.map((ic) => {
        if (ic && typeof ic === 'object') {
          const copy = { ...(ic as Record<string, unknown>) };
          if (copy.src !== undefined) copy.src = fixPath(copy.src);
          return copy;
        }
        return ic;
      });
    }
    return JSON.stringify(obj);
  } catch {
    return raw;
  }
}

export function renderAgyOfflineHtml(error?: string): string {
  const safeErr = error ? String(error).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;') : '';
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>反重力远程 · 未连接</title>
<style>
  :root{color-scheme:light dark}
  body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px;font:14px/1.6 -apple-system,BlinkMacSystemFont,'PingFang SC',sans-serif;background:#f5f5f7;color:#111}
  .card{max-width:420px;width:100%;background:#fff;border:1px solid #e5e5ea;border-radius:18px;padding:28px 24px;text-align:center}
  h1{margin:0 0 8px;font-size:18px}
  p{margin:0 0 16px;color:#666;font-size:13px}
  code{font-family:ui-monospace,Menlo,monospace;font-size:12px;background:#f0f0f3;padding:2px 6px;border-radius:6px}
  button{height:38px;padding:0 18px;border:none;border-radius:999px;background:#111;color:#fff;font-weight:600;cursor:pointer}
  @media (prefers-color-scheme:dark){
    body{background:#0c0c0e;color:#f5f5f7}
    .card{background:#16161a;border-color:#2a2a30}
    p{color:#9ca3af}
    code{background:#232329}
    button{background:#f5f5f7;color:#111}
  }
</style>
</head>
<body>
  <div class="card">
    <h1>未检测到在线的反重力托管端</h1>
    <p>RokBot 会自动发现被控电脑上的 Antigravity 端口，并通过 Tailcat 或现有 RokBot 连接转发。请确认电脑端 RokBot Desktop 与 Antigravity 桌面端已打开。</p>
    ${safeErr ? `<p style="font-size:12px;opacity:.75">${safeErr}</p>` : ''}
    <button onclick="(function(){var p=location.pathname||'/';if(p!=='/plugins/agy-remote'&&p.indexOf('/plugins/agy-remote/')!==0){location.replace('/plugins/agy-remote/'+(location.search||''));}else{location.reload();}})()">重新检测</button>
  </div>
</body>
</html>`;
}
