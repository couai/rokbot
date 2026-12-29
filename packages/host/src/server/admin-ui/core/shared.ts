export const ADMIN_UI_CORE_SHARED_JS = `
  function toast(msg, kind) {
    var host = document.getElementById('toastHost');
    if (!host) return;
    var el = document.createElement('div');
    el.className = 'toast' + (kind ? ' ' + kind : '');
    el.textContent = msg;
    host.appendChild(el);
    setTimeout(function () {
      if (el.parentNode) el.parentNode.removeChild(el);
    }, 3200);
  }

  function switchHtml(id, checked, dataAttr) {
    return (
      '<label class="rok-switch">' +
      '<input type="checkbox" ' + (id ? 'id="' + esc(id) + '" ' : '') + (dataAttr || '') + (checked ? ' checked' : '') + ' />' +
      '<span class="rok-switch-track"><span class="rok-switch-thumb"></span></span>' +
      '</label>'
    );
  }

  function switchRowHtml(id, checked, labelHtml, dataAttr, opts) {
    var o = opts || {};
    var disabledAttr = o.disabled ? ' disabled' : '';
    var cls = o.inline ? 'rok-switch-inline' : 'rok-switch-row';
    if (o.disabled) cls += ' is-disabled';
    if (o.inline) {
      return (
        '<label class="' + cls + '">' +
        '<span class="rok-switch">' +
        '<input type="checkbox" ' + (id ? 'id="' + esc(id) + '" ' : '') + (dataAttr || '') + (checked ? ' checked' : '') + disabledAttr + ' />' +
        '<span class="rok-switch-track"><span class="rok-switch-thumb"></span></span>' +
        '</span>' +
        '<span>' + labelHtml + '</span>' +
        '</label>'
      );
    }
    return (
      '<label class="' + cls + '">' +
      '<span class="rok-switch-row-text">' + labelHtml + '</span>' +
      '<span class="rok-switch">' +
      '<input type="checkbox" ' + (id ? 'id="' + esc(id) + '" ' : '') + (dataAttr || '') + (checked ? ' checked' : '') + disabledAttr + ' />' +
      '<span class="rok-switch-track"><span class="rok-switch-thumb"></span></span>' +
      '</span>' +
      '</label>'
    );
  }

  function fmtTokens(n) {
    n = Number(n || 0);
    if (String(state.lang || '').toLowerCase().indexOf('zh') === 0) {
      if (n >= 100000000) return (n / 100000000).toFixed(2) + ' 亿';
      if (n >= 10000) return (n / 10000).toFixed(1) + ' 万';
      return n.toLocaleString();
    }
    if (n >= 1000000) return (n / 1000000).toFixed(2) + 'M';
    if (n >= 1000) return (n / 1000).toFixed(1) + 'K';
    return n.toLocaleString();
  }

  function fmtUptime(sec) {
    sec = Math.max(0, Number(sec || 0));
    var h = Math.floor(sec / 3600);
    var m = Math.floor((sec % 3600) / 60);
    var s = Math.floor(sec % 60);
    if (h > 0) return h + 'h ' + m + 'm';
    if (m > 0) return m + 'm ' + s + 's';
    return s + 's';
  }

  function fmtTime(ms) {
    if (!ms) return '-';
    try { return new Date(ms).toLocaleString(); } catch (e) { return String(ms); }
  }

  async function reqJson(fullPath, opts) {
    opts = opts || {};
    var res = await fetch(fullPath, {
      credentials: 'same-origin',
      headers: Object.assign(
        { 'Content-Type': 'application/json', 'x-rokbot-csrf': '1' },
        opts.headers || {}
      ),
      method: opts.method || 'GET',
      body: opts.body,
      signal: opts.signal
    });
    var data = await res.json().catch(function () { return {}; });
    if (!res.ok) {
      var err = new Error(data.error || data.message || ('HTTP ' + res.status));
      err.status = res.status;
      throw err;
    }
    return data;
  }

  function api(sub, opts) {
    return reqJson('/admin/api' + sub, opts);
  }

  function localApi(sub, opts) {
    return reqJson('/local' + sub, opts);
  }

  async function copyText(text) {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
      } else {
        var ta = document.createElement('textarea');
        ta.value = text;
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        document.body.removeChild(ta);
      }
      toast(t('已复制到剪贴板', 'Copied to clipboard'), 'success');
    } catch (e) {
      toast(t('复制失败', 'Copy failed'), 'danger');
    }
  }
`;
