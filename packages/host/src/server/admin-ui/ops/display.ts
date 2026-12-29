export const ADMIN_UI_OPS_DISPLAY_JS = `
  function opsSvgIcon(kind, color, size) {
    var sz = size || 16;
    var st = color ? ' style="color:' + color + ';flex-shrink:0"' : ' style="flex-shrink:0"';
    if (kind === 'check') {
      return '<svg viewBox="0 0 24 24" width="' + sz + '" height="' + sz + '" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"' + st + ' aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M8.5 12.2l2.3 2.3 4.7-4.8"/></svg>';
    }
    if (kind === 'warn') {
      return '<svg viewBox="0 0 24 24" width="' + sz + '" height="' + sz + '" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"' + st + ' aria-hidden="true"><path d="M12 3L2.8 19a1.4 1.4 0 0 0 1.2 2h16a1.4 1.4 0 0 0 1.2-2L12 3z"/><line x1="12" y1="9" x2="12" y2="13.5"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>';
    }
    if (kind === 'error') {
      return '<svg viewBox="0 0 24 24" width="' + sz + '" height="' + sz + '" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"' + st + ' aria-hidden="true"><circle cx="12" cy="12" r="9"/><line x1="15" y1="9" x2="9" y2="15"/><line x1="9" y1="9" x2="15" y2="15"/></svg>';
    }
    if (kind === 'box-none') {
      return '<svg viewBox="0 0 24 24" width="' + sz + '" height="' + sz + '" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"' + st + ' aria-hidden="true"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>';
    }
    if (kind === 'box-host') {
      return '<svg viewBox="0 0 24 24" width="' + sz + '" height="' + sz + '" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"' + st + ' aria-hidden="true"><rect x="3" y="4" width="18" height="12" rx="2"/><line x1="8" y1="20" x2="16" y2="20"/><line x1="12" y1="16" x2="12" y2="20"/><polyline points="8 9 10.5 11 8 13"/><line x1="12.5" y1="13" x2="16" y2="13"/></svg>';
    }
    if (kind === 'box-remote') {
      return '<svg viewBox="0 0 24 24" width="' + sz + '" height="' + sz + '" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"' + st + ' aria-hidden="true"><path d="M12 2l8.5 4.9v9.8L12 21.6 3.5 16.7V6.9L12 2z"/><polyline points="3.5 6.9 12 11.8 20.5 6.9"/><line x1="12" y1="11.8" x2="12" y2="21.6"/></svg>';
    }
    if (kind === 'info') {
      return '<svg viewBox="0 0 24 24" width="' + sz + '" height="' + sz + '" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"' + st + ' aria-hidden="true"><circle cx="12" cy="12" r="9"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/></svg>';
    }
    return RokBotSvg.icon(kind, sz);
  }

  function opsFmtBytes(bytes) {
    var n = Number(bytes || 0);
    if (!isFinite(n) || n <= 0) return '-';
    if (n >= 1073741824) return (n / 1073741824).toFixed(1) + ' GB';
    if (n >= 1048576) return (n / 1048576).toFixed(1) + ' MB';
    if (n >= 1024) return Math.round(n / 1024) + ' KB';
    return Math.round(n) + ' B';
  }

  function opsRenderQrSafe(primaryText, fallbackText, size) {
    var sz = size || 148;
    try {
      if (RokBotSvg && typeof RokBotSvg.qrSvg === 'function') {
        var svg = RokBotSvg.qrSvg(primaryText, sz);
        if (svg) return svg;
      }
    } catch (e) {}
    try {
      if (fallbackText && RokBotSvg && typeof RokBotSvg.qrSvg === 'function') {
        var svg2 = RokBotSvg.qrSvg(fallbackText, sz);
        if (svg2) return svg2;
      }
    } catch (e2) {}
    return '<div style="width:' + sz + 'px;height:' + sz + 'px;display:flex;align-items:center;justify-content:center;text-align:center;font-size:11.5px;color:var(--text-muted);padding:10px">' + t('地址过长，请直接复制链接', 'URL too long for QR; copy link instead') + '</div>';
  }
`;
