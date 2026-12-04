// RokBot Multi-Select Batch Image Download (Desktop + Web).
// Tracks image attachments resolved in the active conversation and integrates into the Media Viewer
// so users can select multiple images (chat header button or Media Viewer) and download them to a folder (Desktop) or as a ZIP (Desktop/Web).

const ROK_BATCH_IMG_CSS = `
/* Media Viewer entry: a square icon chip in the viewer chrome, with a small count badge. */
.rok-batch-mv-btn {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 40px;
  height: 40px;
  padding: 0;
  border-radius: 999px;
  border: 1px solid rgba(255, 255, 255, 0.16);
  background: rgba(28, 28, 32, 0.72);
  color: #ffffff;
  cursor: pointer;
  -webkit-backdrop-filter: blur(10px);
  backdrop-filter: blur(10px);
  transition: background 120ms ease, border-color 120ms ease;
}
.rok-batch-mv-btn:hover { background: rgba(52, 52, 58, 0.9); border-color: rgba(255, 255, 255, 0.28); }
.rok-batch-mv-btn:focus-visible { outline: 2px solid #2563eb; outline-offset: 2px; }
.rok-batch-mv-btn--embedded { width: 30px; height: 30px; border-color: rgba(128, 128, 128, 0.28); background: transparent; }
.rok-batch-mv-btn-count {
  position: absolute;
  top: -4px;
  right: -4px;
  min-width: 16px;
  height: 16px;
  padding: 0 4px;
  border-radius: 999px;
  background: #2563eb;
  color: #ffffff;
  font-size: 10px;
  font-weight: 600;
  line-height: 16px;
  text-align: center;
  font-variant-numeric: tabular-nums;
}
/* Lightbox */
.rok-batch-backdrop {
  position: fixed;
  inset: 0;
  z-index: 2200;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
  background: rgba(8, 8, 10, 0.72);
  -webkit-backdrop-filter: blur(6px);
  backdrop-filter: blur(6px);
}
.rok-batch-dialog {
  width: min(1180px, 100%);
  height: min(860px, 100%);
  display: flex;
  flex-direction: column;
  border-radius: 18px;
  background: #131316;
  color: #f4f4f5;
  border: 1px solid rgba(255, 255, 255, 0.1);
  box-shadow: 0 30px 80px rgba(0, 0, 0, 0.5);
  overflow: hidden;
}
.rok-batch-dialog--lightbox { background: #0b0b0d; }
.rok-batch-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  min-height: 54px;
  padding: 0 10px 0 18px;
  border-bottom: 1px solid rgba(255, 255, 255, 0.08);
}
.rok-batch-title-group { display: flex; align-items: center; gap: 10px; min-width: 0; flex: 1; }
.rok-batch-title { margin: 0; font-size: 15px; font-weight: 600; white-space: nowrap; }
.rok-batch-pos { color: rgba(255, 255, 255, 0.56); font-size: 13px; font-variant-numeric: tabular-nums; }
.rok-batch-header-actions { display: flex; align-items: center; gap: 6px; }
.rok-batch-stage {
  position: relative;
  flex: 1;
  min-height: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 34px 76px;
  background: radial-gradient(120% 120% at 50% 0%, rgba(255, 255, 255, 0.05), transparent 60%), #0b0b0d;
}
.rok-batch-stage-img {
  max-width: 100%;
  max-height: 100%;
  object-fit: contain;
  border-radius: 6px;
  box-shadow: 0 10px 34px rgba(0, 0, 0, 0.55);
  user-select: none;
  -webkit-user-drag: none;
}
.rok-batch-stage-empty { color: rgba(255, 255, 255, 0.56); font-size: 13px; }
.rok-batch-nav {
  position: absolute;
  top: 50%;
  transform: translateY(-50%);
  width: 44px;
  height: 44px;
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: 999px;
  border: 1px solid rgba(255, 255, 255, 0.14);
  background: rgba(24, 24, 28, 0.78);
  color: #ffffff;
  cursor: pointer;
}
.rok-batch-nav:hover:not(:disabled) { background: rgba(52, 52, 58, 0.95); }
.rok-batch-nav:disabled { opacity: 0.3; cursor: default; }
.rok-batch-nav--prev { left: 16px; }
.rok-batch-nav--next { right: 16px; }
.rok-batch-strip {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 10px 18px;
  overflow-x: auto;
  border-top: 1px solid rgba(255, 255, 255, 0.08);
}
.rok-batch-thumb {
  position: relative;
  flex: 0 0 auto;
  width: 64px;
  height: 64px;
  padding: 0;
  border-radius: 8px;
  overflow: hidden;
  border: 2px solid transparent;
  background: rgba(255, 255, 255, 0.06);
  cursor: pointer;
}
.rok-batch-thumb img { width: 100%; height: 100%; object-fit: cover; display: block; }
.rok-batch-thumb--active { border-color: #2563eb; }
.rok-batch-thumb--off { opacity: 0.42; }
.rok-batch-thumb-check {
  position: absolute;
  top: 3px;
  right: 3px;
  width: 17px;
  height: 17px;
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: 999px;
  border: 1.5px solid rgba(255, 255, 255, 0.92);
  background: rgba(0, 0, 0, 0.5);
  color: #ffffff;
}
.rok-batch-thumb--on .rok-batch-thumb-check { background: #2563eb; border-color: #2563eb; }
.rok-batch-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
  padding: 8px 18px;
  border-top: 1px solid rgba(255, 255, 255, 0.08);
}
.rok-batch-toolbar-btns { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.rok-batch-hint { font-size: 12px; color: rgba(255, 255, 255, 0.5); }
.rok-batch-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  height: 32px;
  padding: 0 12px;
  border-radius: 8px;
  border: 1px solid rgba(255, 255, 255, 0.16);
  background: transparent;
  color: inherit;
  font-size: 12.5px;
  font-weight: 500;
  cursor: pointer;
}
.rok-batch-btn:hover:not(:disabled) { background: rgba(255, 255, 255, 0.08); }
.rok-batch-btn:disabled { opacity: 0.45; cursor: not-allowed; }
.rok-batch-btn--primary { background: #2563eb; border-color: #2563eb; color: #ffffff; }
.rok-batch-btn--primary:hover:not(:disabled) { background: #1d4ed8; }
.rok-batch-btn--icon { width: 32px; padding: 0; border-radius: 999px; }
.rok-batch-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 10px;
  padding: 12px 18px;
  border-top: 1px solid rgba(255, 255, 255, 0.08);
}
.rok-batch-status { font-size: 12.5px; color: rgba(255, 255, 255, 0.68); min-height: 18px; }
.rok-batch-status--error { color: #f87171; }
.rok-batch-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
/* Right-click menu */
.rok-imgmenu {
  position: fixed;
  z-index: 2300;
  min-width: 188px;
  padding: 6px;
  border-radius: 10px;
  background: #1e1e23;
  color: #f4f4f5;
  border: 1px solid rgba(255, 255, 255, 0.12);
  box-shadow: 0 14px 40px rgba(0, 0, 0, 0.45);
  font-size: 13px;
}
.rok-imgmenu-item {
  display: flex;
  align-items: center;
  gap: 9px;
  width: 100%;
  height: 32px;
  padding: 0 10px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.rok-imgmenu-item:hover { background: rgba(255, 255, 255, 0.09); }
`;

function rokBatchBaseName(source, caption, index) {
  const raw = String(source || '').split(/[?#]/)[0].split('/').filter(Boolean).pop() || '';
  if (raw && /\.[a-z0-9]{2,5}$/i.test(raw)) return raw;
  const cleanCaption = String(caption || '').trim().replace(/[/\\:*?"<>|]/g, '_').slice(0, 60);
  if (cleanCaption) return `${cleanCaption}.png`;
  return `image-${index + 1}.png`;
}

function rokBatchIsImageSource(source) {
  if (typeof source !== 'string' || !source.trim()) return false;
  if (/\.(?:mp4|m4v|mov|webm|ogv|aac|flac|m4a|mp3|oga|ogg|opus|wav|weba)$/i.test(source.split(/[?#]/)[0])) return false;
  return true;
}

function rokBatchImageStore() {
  if (globalThis.__rokBatchImageStore) return globalThis.__rokBatchImageStore;
  const byAgent = new Map();
  let activeAgentId = '__default__';
  let snapshot = { activeAgentId, items: [] };
  const listeners = new Set();

  const rebuild = () => {
    const map = byAgent.get(activeAgentId);
    snapshot = {
      activeAgentId,
      items: map ? [...map.values()] : [],
    };
    for (const fn of [...listeners]) {
      try { fn(); } catch {}
    }
  };

  const store = {
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    getSnapshot() {
      return snapshot;
    },
    setActiveAgent(agentId) {
      const next = typeof agentId === 'string' && agentId.trim() ? agentId.trim() : '__default__';
      if (next === activeAgentId) return;
      activeAgentId = next;
      rebuild();
    },
    record({ source, src, width = 0, height = 0, suggestedName = '', agentId = null }) {
      if (!rokBatchIsImageSource(source)) return;
      const bucketKey = typeof agentId === 'string' && agentId.trim() ? agentId.trim() : activeAgentId;
      let map = byAgent.get(bucketKey);
      if (!map) {
        map = new Map();
        byAgent.set(bucketKey, map);
      }
      const prev = map.get(source);
      const next = {
        source,
        src: src || prev?.src || '',
        width: width || prev?.width || 0,
        height: height || prev?.height || 0,
        suggestedName: suggestedName || prev?.suggestedName || rokBatchBaseName(source, '', map.size),
        seenAt: prev?.seenAt ?? Date.now(),
      };
      const changed = !prev || prev.src !== next.src || prev.suggestedName !== next.suggestedName;
      map.set(source, next);
      if (changed && bucketKey === activeAgentId) rebuild();
    },
    getCachedPreview(source) {
      for (const map of byAgent.values()) {
        const hit = map.get(source);
        if (hit?.src) return hit.src;
      }
      return '';
    },
    clearAgent(agentId) {
      const key = typeof agentId === 'string' && agentId.trim() ? agentId.trim() : activeAgentId;
      if (byAgent.delete(key) && key === activeAgentId) rebuild();
    },
  };
  globalThis.__rokBatchImageStore = store;
  return store;
}

function rokSetActiveAgentId(agentId) {
  try { rokBatchImageStore().setActiveAgent(agentId); } catch {}
}

function rokTrackResolvedMedia(request, promise) {
  const source = request?.source;
  if (typeof source === 'string' && promise && typeof promise.then === 'function') {
    promise.then(media => {
      if (media?.kind === 'image' && typeof media.src === 'string') {
        rokBatchImageStore().record({
          source,
          src: media.src,
          width: media.width || 0,
          height: media.height || 0,
        });
      }
    }, () => {});
  }
  return promise;
}

function RokBatchIconImages({ size = 15 }) {
  return Q.jsxs('svg', {
    width: size,
    height: size,
    viewBox: '0 0 16 16',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.5,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    'aria-hidden': true,
    children: [
      Q.jsx('rect', { x: 1.5, y: 2.5, width: 9.5, height: 8, rx: 1.5 }),
      Q.jsx('path', { d: 'M11 5.5h2a1.5 1.5 0 0 1 1.5 1.5v5a1.5 1.5 0 0 1-1.5 1.5H6.5A1.5 1.5 0 0 1 5 12v-1.5' }),
      Q.jsx('path', { d: 'M3.5 8.5l2-2 1.8 1.8 1.2-1.2 1 1.4' }),
    ],
  });
}

function RokBatchIconDownload({ size = 14 }) {
  return Q.jsxs('svg', {
    width: size,
    height: size,
    viewBox: '0 0 16 16',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.6,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    'aria-hidden': true,
    children: [
      Q.jsx('path', { d: 'M8 2.5v7.5' }),
      Q.jsx('path', { d: 'M5 7.5L8 10.5l3-3' }),
      Q.jsx('path', { d: 'M2.5 12.5h11' }),
    ],
  });
}

function RokBatchIconCheck({ size = 13 }) {
  return Q.jsx('svg', {
    width: size,
    height: size,
    viewBox: '0 0 16 16',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 2.2,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    'aria-hidden': true,
    children: Q.jsx('path', { d: 'M3.2 8.4l3.1 3.1 6.5-6.8' }),
  });
}

function RokBatchIconClose({ size = 15 }) {
  return Q.jsxs('svg', {
    width: size,
    height: size,
    viewBox: '0 0 16 16',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.7,
    strokeLinecap: 'round',
    'aria-hidden': true,
    children: [
      Q.jsx('path', { d: 'M4 4l8 8' }),
      Q.jsx('path', { d: 'M12 4l-8 8' }),
    ],
  });
}

function rokOpenBatchImageModal(items) {
  const list = Array.isArray(items) ? items : [];
  if (globalThis.window) {
    globalThis.window.__rokBatchImagesPending = list;
    globalThis.window.dispatchEvent?.(new Event('rokbot-local:batch-images-open'));
  }
}

function RokMediaViewerBatchButton({ sources, captions, embedded }) {
  const imageItems = Z.useMemo(() => {
    const arr = Array.isArray(sources) ? sources : [];
    const store = rokBatchImageStore();
    const out = [];
    const seen = new Set();
    for (let i = 0; i < arr.length; i++) {
      const source = arr[i];
      if (!rokBatchIsImageSource(source) || seen.has(source)) continue;
      seen.add(source);
      out.push({
        source,
        src: store.getCachedPreview(source),
        suggestedName: rokBatchBaseName(source, captions?.[i], out.length),
      });
    }
    return out;
  }, [sources, captions]);

  if (imageItems.length < 2) return null;
  const count = imageItems.length > 99 ? '99+' : String(imageItems.length);
  return Q.jsxs('button', {
    type: 'button',
    className: embedded ? 'rok-batch-mv-btn rok-batch-mv-btn--embedded' : 'rok-batch-mv-btn',
    'aria-label': grokText(`批量下载图片（${imageItems.length} 张）`, `Batch download images (${imageItems.length})`),
    title: grokText('浏览与批量保存图片', 'Browse and save images'),
    'data-rokbot-batch-download': 'media-viewer',
    onClick: e => {
      e?.stopPropagation?.();
      rokOpenBatchImageModal(imageItems);
    },
    children: [
      Q.jsx(RokBatchIconImages, { size: embedded ? 15 : 18 }),
      Q.jsx('span', { className: 'rok-batch-mv-btn-count', children: count }),
    ],
  });
}

function RokBatchImageModal({ items, onClose }) {
  const start = 0;
  const [cursor, setCursor] = Z.useState(start);
  const [selected, setSelected] = Z.useState(() => new Set(items.map(item => item.source)));
  const [previews, setPreviews] = Z.useState(() => {
    const init = {};
    const store = rokBatchImageStore();
    for (const item of items) {
      const src = item.src || store.getCachedPreview(item.source);
      if (src) init[item.source] = src;
    }
    return init;
  });
  const [status, setStatus] = Z.useState({ text: '', error: false });
  const lastClickedRef = Z.useRef(-1);
  globalThis.__rokBatchViewerItems = items;

  const current = items[Math.min(cursor, items.length - 1)] ?? null;
  const currentSrc = current ? (previews[current.source] || current.src || '') : '';

  Z.useEffect(() => {
    let alive = true;
    const resolve = globalThis.window?.desktop?.main?.resolveAttachmentMedia;
    // The image on screen first, then its neighbours, then the rest of the strip.
    const ordered = [...items.slice(cursor), ...items.slice(0, cursor)];
    if (typeof resolve !== 'function') return undefined;
    (async () => {
      for (const item of ordered) {
        if (!alive) return;
        if (previews[item.source]) continue;
        try {
          const media = await resolve({ source: item.source, rendition: item.rendition || 'preview' });
          if (alive && media?.kind === 'image' && media.src) {
            setPreviews(prev => (prev[item.source] ? prev : { ...prev, [item.source]: media.src }));
          }
        } catch {}
      }
    })();
    return () => { alive = false; };
  }, [items, cursor]);

  Z.useEffect(() => {
    const onKey = e => {
      if (e.key === 'Escape') { e.preventDefault(); onClose(); return; }
      if (e.key === 'ArrowRight') { e.preventDefault(); setCursor(c => Math.min(items.length - 1, c + 1)); return; }
      if (e.key === 'ArrowLeft') { e.preventDefault(); setCursor(c => Math.max(0, c - 1)); }
    };
    globalThis.window?.addEventListener?.('keydown', onKey);
    return () => {
      globalThis.window?.removeEventListener?.('keydown', onKey);
      if (globalThis.__rokBatchViewerItems === items) globalThis.__rokBatchViewerItems = null;
    };
  }, [items, onClose]);

  const toggleIndex = (index, shiftKey) => {
    setSelected(prev => {
      const next = new Set(prev);
      const target = items[index];
      if (!target) return next;
      if (shiftKey && lastClickedRef.current >= 0 && lastClickedRef.current < items.length) {
        const from = Math.min(lastClickedRef.current, index);
        const to = Math.max(lastClickedRef.current, index);
        const shouldSelect = !prev.has(target.source);
        for (let i = from; i <= to; i++) {
          if (shouldSelect) next.add(items[i].source);
          else next.delete(items[i].source);
        }
      } else if (next.has(target.source)) {
        next.delete(target.source);
      } else {
        next.add(target.source);
      }
      lastClickedRef.current = index;
      return next;
    });
  };

  const selectAll = () => setSelected(new Set(items.map(item => item.source)));
  const clearAll = () => setSelected(new Set());
  const invertSelection = () => setSelected(prev => new Set(items.filter(item => !prev.has(item.source)).map(item => item.source)));

  const chosen = items.filter(item => selected.has(item.source));
  const isWebClient = globalThis.window?.localBot?.platform === 'android' || globalThis.window?.__rokbotAndroidBoot?.client === 'web';
  const canSaveFolder = !isWebClient && typeof globalThis.window?.desktop?.main?.downloadAttachments === 'function';
  const canSaveZip = typeof globalThis.window?.localBot?.downloadAttachmentsZip === 'function'
    || typeof globalThis.window?.desktop?.main?.downloadAttachments === 'function';
  const [busy, setBusy] = Z.useState(false);

  const runDownload = async mode => {
    if (busy || chosen.length === 0) return;
    setBusy(true);
    setStatus({ text: grokText(`正在准备 ${chosen.length} 张图片…`, `Preparing ${chosen.length} images…`), error: false });
    try {
      const downloads = chosen.map((item, idx) => ({
        path: item.source,
        suggestedName: item.suggestedName || rokBatchBaseName(item.source, '', idx),
      }));
      let ok = false;
      if (mode === 'zip') {
        const zipName = `rokbot-images-${new Date().toISOString().slice(0, 10)}.zip`;
        if (typeof globalThis.window?.localBot?.downloadAttachmentsZip === 'function') {
          ok = await globalThis.window.localBot.downloadAttachmentsZip({ downloads, suggestedName: zipName });
        } else if (typeof globalThis.window?.desktop?.main?.downloadAttachments === 'function') {
          ok = await globalThis.window.desktop.main.downloadAttachments({ downloads, suggestedName: zipName });
        }
      } else if (downloads.length === 1 && typeof globalThis.window?.desktop?.main?.downloadAttachment === 'function') {
        ok = await globalThis.window.desktop.main.downloadAttachment(downloads[0]);
      } else if (typeof globalThis.window?.desktop?.main?.downloadAttachments === 'function') {
        ok = await globalThis.window.desktop.main.downloadAttachments({ downloads });
      }
      setStatus(ok
        ? { text: grokText(`已保存 ${chosen.length} 张图片`, `Saved ${chosen.length} images`), error: false }
        : { text: grokText('已取消或未完成下载', 'Download canceled or incomplete'), error: false });
    } catch (err) {
      setStatus({ text: err?.message || grokText('批量下载失败，请重试', 'Batch download failed. Try again.'), error: true });
    } finally {
      setBusy(false);
    }
  };

  const copyCurrent = async () => {
    const shot = current ? { source: current.source, src: currentSrc, name: current.suggestedName || rokBatchBaseName(current.source, '', cursor) } : null;
    if (!shot || !(await rokBatchCopyImage(shot))) {
      setStatus({ text: grokText('无法复制图片', 'Could not copy the image'), error: true });
      return;
    }
    setStatus({ text: grokText('已复制图片', 'Image copied'), error: false });
  };

  const tasks = items.map((item, idx) => item.source);
  const thumb = (item, idx, extraClass, click) => {
    const src = previews[item.source] || item.src || '';
    const on = selected.has(item.source);
    const label = item.suggestedName || rokBatchBaseName(item.source, '', idx);
    return Q.jsxs('button', {
      type: 'button',
      key: item.source,
      className: `rok-batch-thumb ${on ? 'rok-batch-thumb--on' : 'rok-batch-thumb--off'} ${extraClass || ''}`.trim(),
      'aria-pressed': on,
      'aria-label': label,
      'aria-current': extraClass === 'rok-batch-thumb--active' ? 'true' : undefined,
      title: label,
      'data-rokbot-batch-item': item.source,
      onClick: event => click(idx, event),
      children: [
        src ? Q.jsx('img', { src, alt: label, draggable: false, 'data-rokbot-batch-shot': item.source }) : null,
        Q.jsx('span', { className: 'rok-batch-thumb-check', children: on ? Q.jsx(RokBatchIconCheck, { size: 11 }) : null }),
      ],
    });
  };

  return Q.jsxs('div', {
    className: 'rok-batch-backdrop',
    'data-rokbot-batch-backdrop': '',
    onClick: e => { if (e.target === e.currentTarget) onClose(); },
    children: [
      Q.jsx('style', { children: ROK_BATCH_IMG_CSS }),
      Q.jsxs('div', {
        className: 'rok-batch-dialog rok-batch-dialog--lightbox',
        role: 'dialog',
        'aria-modal': 'true',
        'aria-label': grokText('批量下载图片', 'Batch download images'),
        onClick: e => e.stopPropagation(),
        children: [
          Q.jsxs('div', {
            className: 'rok-batch-header',
            children: [
              Q.jsxs('div', {
                className: 'rok-batch-title-group',
                children: [
                  Q.jsx(RokBatchIconImages, { size: 17 }),
                  Q.jsx('h2', { className: 'rok-batch-title', children: grokText('图片', 'Images') }),
                  Q.jsx('span', { className: 'rok-batch-pos', 'data-rokbot-batch-pos': '', children: `${cursor + 1} / ${items.length}` }),
                  Q.jsx('span', { className: 'rok-batch-pos', children: grokText(`已选 ${chosen.length}`, `${chosen.length} selected`) }),
                ],
              }),
              Q.jsxs('div', {
                className: 'rok-batch-header-actions',
                children: [
                  current && currentSrc && rokBatchDesktopMain() ? Q.jsx('button', {
                    type: 'button', className: 'rok-batch-btn rok-batch-btn--icon',
                    'aria-label': grokText('复制图片', 'Copy image'), title: grokText('复制图片', 'Copy image'),
                    onClick: () => void copyCurrent(),
                    children: Q.jsx(RokBatchIconCopy, { size: 15 }),
                  }) : null,
                  Q.jsx('button', {
                    type: 'button', className: 'rok-batch-btn rok-batch-btn--icon',
                    'aria-label': grokText('关闭', 'Close'), title: grokText('关闭', 'Close'),
                    onClick: onClose,
                    children: Q.jsx(RokBatchIconClose, { size: 15 }),
                  }),
                ],
              }),
            ],
          }),
          Q.jsxs('div', {
            className: 'rok-batch-stage',
            onClick: e => { if (e.target === e.currentTarget) onClose(); },
            children: [
              Q.jsx('button', {
                type: 'button', className: 'rok-batch-nav rok-batch-nav--prev',
                'aria-label': grokText('上一张', 'Previous'), disabled: cursor <= 0,
                onClick: () => setCursor(c => Math.max(0, c - 1)),
                children: Q.jsx(RokBatchIconChevron, { dir: 'left' }),
              }),
              currentSrc
                ? Q.jsx('img', {
                  className: 'rok-batch-stage-img',
                  src: currentSrc,
                  alt: current?.suggestedName || '',
                  draggable: false,
                  'data-rokbot-batch-shot': current?.source || '',
                })
                : Q.jsx('span', { className: 'rok-batch-stage-empty', children: grokText('正在加载…', 'Loading…') }),
              Q.jsx('button', {
                type: 'button', className: 'rok-batch-nav rok-batch-nav--next',
                'aria-label': grokText('下一张', 'Next'), disabled: cursor >= items.length - 1,
                onClick: () => setCursor(c => Math.min(items.length - 1, c + 1)),
                children: Q.jsx(RokBatchIconChevron, { dir: 'right' }),
              }),
            ],
          }),
          Q.jsx('div', {
            className: 'rok-batch-strip',
            'data-rokbot-batch-strip': '',
            children: tasks.map((_, idx) => thumb(items[idx], idx, idx === cursor ? 'rok-batch-thumb--active' : '', (i, event) => {
              setCursor(i);
              if (event?.shiftKey || (event?.metaKey || event?.ctrlKey)) toggleIndex(i, Boolean(event?.shiftKey));
            })),
          }),
          Q.jsxs('div', {
            className: 'rok-batch-toolbar',
            children: [
              Q.jsxs('div', {
                className: 'rok-batch-toolbar-btns',
                children: [
                  Q.jsx('button', { type: 'button', className: 'rok-batch-btn', disabled: busy, onClick: selectAll, children: grokText('全选', 'Select all') }),
                  Q.jsx('button', { type: 'button', className: 'rok-batch-btn', disabled: busy, onClick: invertSelection, children: grokText('反选', 'Invert') }),
                  Q.jsx('button', { type: 'button', className: 'rok-batch-btn', disabled: busy, onClick: clearAll, children: grokText('清空', 'Clear') }),
                ],
              }),
              Q.jsx('span', { className: 'rok-batch-hint', children: grokText('点击缩略图切换，Shift 连选；←/→ 翻页', 'Click a thumbnail to open it, Shift-click to select; ←/→ to page') }),
            ],
          }),
          Q.jsxs('div', {
            className: 'rok-batch-footer',
            children: [
              Q.jsx('span', {
                className: status.error ? 'rok-batch-status rok-batch-status--error' : 'rok-batch-status',
                role: 'status',
                children: status.text,
              }),
              Q.jsxs('div', {
                className: 'rok-batch-actions',
                children: [
                  canSaveZip && Q.jsxs('button', {
                    type: 'button',
                    className: canSaveFolder ? 'rok-batch-btn' : 'rok-batch-btn rok-batch-btn--primary',
                    disabled: busy || chosen.length === 0,
                    onClick: () => void runDownload('zip'),
                    children: [
                      Q.jsx(RokBatchIconDownload, { size: 14 }),
                      Q.jsx('span', { children: grokText(`打包为 ZIP (${chosen.length})`, `Download ZIP (${chosen.length})`) }),
                    ],
                  }),
                  canSaveFolder && Q.jsxs('button', {
                    type: 'button',
                    className: 'rok-batch-btn rok-batch-btn--primary',
                    disabled: busy || chosen.length === 0,
                    onClick: () => void runDownload('folder'),
                    children: [
                      Q.jsx(RokBatchIconDownload, { size: 14 }),
                      Q.jsx('span', { children: grokText(`保存到文件夹 (${chosen.length})`, `Save to folder (${chosen.length})`) }),
                    ],
                  }),
                ],
              }),
            ],
          }),
        ],
      }),
    ],
  });
}

function RokBatchIconChevron({ dir, size = 20 }) {
  return Q.jsx('svg', {
    width: size,
    height: size,
    viewBox: '0 0 16 16',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.8,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    'aria-hidden': true,
    children: Q.jsx('path', { d: dir === 'left' ? 'M10 3.5L5.5 8l4.5 4.5' : 'M6 3.5L10.5 8 6 12.5' }),
  });
}

function RokBatchIconCopy({ size = 15 }) {
  return Q.jsxs('svg', {
    width: size,
    height: size,
    viewBox: '0 0 16 16',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.5,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    'aria-hidden': true,
    children: [
      Q.jsx('rect', { x: 5.5, y: 5.5, width: 8, height: 8, rx: 1.5 }),
      Q.jsx('path', { d: 'M10.5 5.5v-1a1.5 1.5 0 0 0-1.5-1.5H4a1.5 1.5 0 0 0-1.5 1.5v5A1.5 1.5 0 0 0 4 11h1' }),
    ],
  });
}

function RokBatchIconSave({ size = 15 }) {
  return Q.jsxs('svg', {
    width: size,
    height: size,
    viewBox: '0 0 16 16',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.5,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    'aria-hidden': true,
    children: [
      Q.jsx('path', { d: 'M8 2v7' }),
      Q.jsx('path', { d: 'M5.2 6.4L8 9.2l2.8-2.8' }),
      Q.jsx('path', { d: 'M2.5 10.5v1A1.5 1.5 0 0 0 4 13h8a1.5 1.5 0 0 0 1.5-1.5v-1' }),
    ],
  });
}

// A desktop bridge call on the local client ("desktop.main"); the web client has none.
function rokBatchDesktopMain() {
  const main = globalThis.window?.desktop?.main;
  return main && typeof main === 'object' ? main : null;
}

// Where a right-clicked image comes from: the attachment source when it is known (the batch
// store), else the on-screen data: URL (the file-local viewer only shows data: URLs).
function rokBatchImageTarget(img) {
  const src = typeof img?.currentSrc === 'string' && img.currentSrc ? img.currentSrc : img?.getAttribute?.('src') || '';
  if (!/^data:image\//.test(src)) return null;
  const store = rokBatchImageStore();
  const shot = rokBatchShotForImage(img);
  let name = '';
  let source = shot?.source || '';
  for (const item of store.getSnapshot().items) {
    if (item.src === src || (source && item.source === source)) {
      name = item.suggestedName || '';
      source = source || item.source;
      break;
    }
  }
  const label = img?.getAttribute?.('alt') || '';
  return {
    src,
    source: source && rokBatchIsImageSource(source) ? source : '',
    name: name || (/^[^\s]+\.(?:png|jpe?g|webp|gif)$/i.test(label) ? label : `rokbot-image-${Date.now()}.png`),
  };
}

// Images the batch viewer itself drew ("rokbot-local:batch-shot" on the stage and strip).
function rokBatchShotForImage(img) {
  const holder = typeof img?.closest === 'function' ? img.closest('[data-rokbot-batch-shot]') : null;
  if (!holder) return null;
  const source = holder.getAttribute('data-rokbot-batch-shot') || '';
  const items = globalThis.__rokBatchViewerItems;
  const hit = Array.isArray(items) ? items.find(item => item.source === source) : null;
  return { source, name: hit?.suggestedName || '' };
}

async function rokBatchCopyImage(target) {
  const main = rokBatchDesktopMain();
  if (!main || typeof main.copyAttachmentImage !== 'function') return false;
  try {
    return await main.copyAttachmentImage({ path: target.source || '', dataUrl: target.src, suggestedName: target.name });
  } catch {
    return false;
  }
}

async function rokBatchSaveImage(target) {
  const main = rokBatchDesktopMain();
  if (!main) return false;
  try {
    if (target.source && typeof main.downloadAttachment === 'function') {
      return await main.downloadAttachment({ path: target.source, suggestedName: target.name });
    }
    return typeof main.saveImageData === 'function'
      ? await main.saveImageData({ dataUrl: target.src, suggestedName: target.name })
      : false;
  } catch {
    return false;
  }
}

let rokBatchMenuRelease = null;
function rokBatchHideImageMenu() {
  const close = rokBatchMenuRelease;
  rokBatchMenuRelease = null;
  if (typeof close === 'function') close();
}

// Right-click on a picture: the viewer's own context menu, matching the desktop app.
function rokBatchOpenImageMenu(x, y, target, onCopied) {
  const doc = globalThis.document;
  if (!doc?.body) return;
  rokBatchHideImageMenu();
  const main = rokBatchDesktopMain();
  const items = [];
  if (main && typeof main.copyAttachmentImage === 'function') items.push({
    label: grokText('复制图片', 'Copy image'), icon: RokBatchIconCopy,
    run: async () => { if (await rokBatchCopyImage(target)) onCopied?.(grokText('已复制图片', 'Image copied')); },
  });
  if (main && (target.source || typeof main.saveImageData === 'function')) items.push({
    label: grokText('图片另存为…', 'Save image as…'), icon: RokBatchIconSave,
    run: () => rokBatchSaveImage(target),
  });
  if (items.length === 0) return false;
  let left = x, top = y;
  const host = doc.createElement('div');
  host.className = 'rok-imgmenu';
  host.setAttribute('role', 'menu');
  const style = doc.createElement('style');
  style.textContent = ROK_BATCH_IMG_CSS;
  const buttons = items.map(item => {
    const button = doc.createElement('button');
    button.type = 'button';
    button.className = 'rok-imgmenu-item';
    button.setAttribute('role', 'menuitem');
    const glyph = doc.createElement('span');
    glyph.innerHTML = '<svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
      + (item.icon === RokBatchIconCopy
        ? '<rect x="5.5" y="5.5" width="8" height="8" rx="1.5"/><path d="M10.5 5.5v-1a1.5 1.5 0 0 0-1.5-1.5H4a1.5 1.5 0 0 0-1.5 1.5v5A1.5 1.5 0 0 0 4 11h1"/>'
        : '<path d="M8 2v7"/><path d="M5.2 6.4L8 9.2l2.8-2.8"/><path d="M2.5 10.5v1A1.5 1.5 0 0 0 4 13h8a1.5 1.5 0 0 0 1.5-1.5v-1"/>')
      + '</svg>';
    button.appendChild(glyph);
    button.appendChild(doc.createTextNode(item.label));
    button.addEventListener('click', event => {
      event.preventDefault();
      event.stopPropagation();
      rokBatchHideImageMenu();
      void item.run();
    });
    host.appendChild(button);
    return button;
  });
  host.appendChild(style);
  doc.body.appendChild(host);
  const rect = host.getBoundingClientRect();
  if (left + rect.width > globalThis.innerWidth - 8) left = Math.max(8, globalThis.innerWidth - rect.width - 8);
  if (top + rect.height > globalThis.innerHeight - 8) top = Math.max(8, globalThis.innerHeight - rect.height - 8);
  host.style.left = `${left}px`;
  host.style.top = `${top}px`;
  buttons[0]?.focus?.();
  const onPointer = event => { if (!host.contains(event.target)) rokBatchHideImageMenu(); };
  const onKey = event => { if (event.key === 'Escape') rokBatchHideImageMenu(); };
  // Defer so the contextmenu event that opened the menu does not close it at once.
  const timer = globalThis.setTimeout?.(() => {
    doc.addEventListener('pointerdown', onPointer, true);
    doc.addEventListener('contextmenu', onPointer, true);
    doc.addEventListener('keydown', onKey, true);
  }, 0);
  rokBatchMenuRelease = () => {
    globalThis.clearTimeout?.(timer);
    doc.removeEventListener('pointerdown', onPointer, true);
    doc.removeEventListener('contextmenu', onPointer, true);
    doc.removeEventListener('keydown', onKey, true);
    host.remove();
  };
  return true;
}

// One listener for the whole app: the renderer draws pictures in the media viewer and the
// batch viewer, and neither offers a copy action of its own.
function rokBatchInstallImageMenu() {
  const doc = globalThis.document;
  if (!doc || globalThis.__rokBatchImageMenuInstalled) return;
  globalThis.__rokBatchImageMenuInstalled = true;
  doc.addEventListener('contextmenu', event => {
    const node = event.target;
    const img = node?.closest?.('img.sand-media-viewer__image, img[data-rokbot-batch-shot]')
      ?? (node?.tagName === 'IMG' && node.dataset?.rokbotBatchShot != null ? node : null);
    if (!img) return;
    event.preventDefault();
    event.stopPropagation();
    const target = rokBatchImageTarget(img);
    if (target) rokBatchOpenImageMenu(event.clientX, event.clientY, target);
  }, true);
}

function RokBatchImageHost() {
  const [modalItems, setModalItems] = Z.useState(null);

  Z.useEffect(() => {
    rokBatchInstallImageMenu();
    const onOpen = () => {
      const pending = globalThis.window?.__rokBatchImagesPending;
      if (globalThis.window) globalThis.window.__rokBatchImagesPending = null;
      if (Array.isArray(pending) && pending.length > 0) {
        setModalItems(pending);
      } else {
        const current = rokBatchImageStore().getSnapshot().items;
        if (current.length > 0) setModalItems(current);
      }
    };
    globalThis.window?.addEventListener?.('rokbot-local:batch-images-open', onOpen);
    return () => globalThis.window?.removeEventListener?.('rokbot-local:batch-images-open', onOpen);
  }, []);

  return modalItems ? Q.jsx(RokBatchImageModal, { items: modalItems, onClose: () => setModalItems(null) }) : null;
}

// Chat header entry (next to the official header controls): shown only while the open
// conversation has at least two images, instead of an always-visible floating button.
function rokBatchHeaderItems(snap, agentId) {
  if (!snap || !Array.isArray(snap.items)) return [];
  const active = snap.activeAgentId;
  if (typeof agentId === 'string' && agentId && active && active !== '__default__' && active !== agentId) return [];
  return snap.items;
}

function RokChatHeaderBatchButton({ agentId }) {
  const store = rokBatchImageStore();
  const snap = Z.useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  const items = rokBatchHeaderItems(snap, agentId);
  if (items.length < 2) return null;
  const label = grokText(`批量下载图片（${items.length}）`, `Batch download images (${items.length})`);
  const button = Q.jsx(Wl, {
    'aria-label': label,
    'data-rokbot-batch-download': 'chat-header',
    glyph: Q.jsx(RokBatchIconImages, { size: 16 }),
    iconSize: 'md',
    shape: 'circle',
    type: 'button',
    onClick: () => rokOpenBatchImageModal(items),
  });
  return Q.jsx(Ym, { content: label, children: button });
}

try { globalThis.__rokTrackResolvedMedia = rokTrackResolvedMedia; globalThis.__rokSetActiveAgentId = rokSetActiveAgentId; } catch {}
