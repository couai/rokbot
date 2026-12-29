export const ADMIN_UI_CORE_MODALS_JS = `
  /* ==================== PARTIAL RENDER & MODALS ==================== */
  function renderPartial(targetId, html, bindFn) {
    if (!targetId) {
      if (typeof render === 'function') render();
      return true;
    }
    var node = document.getElementById(targetId);
    if (!node) return false;
    closeAllCustomSelects();
    node.innerHTML = html;
    enhanceCustomControls(node);
    if (typeof bindFn === 'function') bindFn(node);
    return true;
  }

  var _bodyScrollLockCount = 0;
  var _prevBodyOverflow = '';
  function acquireBodyScrollLock() {
    if (typeof document === 'undefined' || !document.body || !document.body.style) return;
    if (_bodyScrollLockCount === 0) {
      _prevBodyOverflow = document.body.style.overflow || '';
      document.body.style.overflow = 'hidden';
    }
    _bodyScrollLockCount += 1;
  }
  function releaseBodyScrollLock() {
    if (typeof document === 'undefined' || !document.body || !document.body.style) return;
    if (_bodyScrollLockCount <= 0) return;
    _bodyScrollLockCount -= 1;
    if (_bodyScrollLockCount === 0) {
      document.body.style.overflow = _prevBodyOverflow;
      _prevBodyOverflow = '';
    }
  }

  function bindModalBackdropClose(backdrop, onClose) {
    if (!backdrop || typeof onClose !== 'function') return;
    var downOnBackdrop = false;
    backdrop.onmousedown = function (e) {
      downOnBackdrop = Boolean(e && e.target && e.target.id === 'modalBackdrop');
    };
    backdrop.ontouchstart = function (e) {
      downOnBackdrop = Boolean(e && e.target && e.target.id === 'modalBackdrop');
    };
    backdrop.onclick = function (e) {
      var shouldClose = downOnBackdrop && Boolean(e && e.target && e.target.id === 'modalBackdrop');
      downOnBackdrop = false;
      if (shouldClose) onClose();
    };
  }

  function openModal(title, bodyHtml, onMount, opts) {
    closeAllCustomSelects();
    if (typeof closeModelPickerPopover === 'function') closeModelPickerPopover();
    if (state.modalEscHandler) {
      document.removeEventListener('keydown', state.modalEscHandler);
      state.modalEscHandler = null;
    }
    var root = document.getElementById('modalRoot');
    if (!root) return;
    var modalOpts = opts || {};
    var wideCls = modalOpts.wide ? ' modal-card-wide' : '';
    var headerContent = modalOpts.titleHtml
      ? modalOpts.titleHtml
      : ('<strong style="font-size:16px">' + esc(title) + '</strong>');
    root.innerHTML =
      '<div class="modal-backdrop" id="modalBackdrop">' +
      '<div class="modal-card' + wideCls + '" role="dialog" aria-modal="true">' +
      '<div class="row modal-header-row" style="margin-bottom:14px;gap:10px;align-items:center;flex-wrap:nowrap">' +
      headerContent +
      (modalOpts.titleHtml ? '' : '<span class="spacer"></span>') +
      '<button type="button" class="btn btn-ghost btn-sm" id="modalCloseBtn" aria-label="Close" style="flex-shrink:0">&times;</button>' +
      '</div>' +
      '<div id="modalBody">' + bodyHtml + '</div>' +
      '</div>' +
      '</div>';
    root.classList.remove('hidden');
    acquireBodyScrollLock();
    enhanceCustomControls(root);

    var modalClosed = false;
    var close = function () {
      if (modalClosed) return;
      modalClosed = true;
      if (typeof closeModelPickerPopover === 'function') closeModelPickerPopover();
      if (state.modalEscHandler) {
        document.removeEventListener('keydown', state.modalEscHandler);
        state.modalEscHandler = null;
      }
      closeAllCustomSelects();
      releaseBodyScrollLock();
      if (typeof modalOpts.onClose === 'function') {
        try { modalOpts.onClose(); } catch (e) {}
      }
      root.classList.add('hidden');
      root.innerHTML = '';
    };

    var escHandler = function (ev) {
      if (ev.key === 'Escape') {
        if (activeCustomSelectCleanup || activeModelPickerCleanup) return;
        close();
      }
    };
    state.modalEscHandler = escHandler;
    document.addEventListener('keydown', escHandler);

    var closeBtn = document.getElementById('modalCloseBtn');
    if (closeBtn) closeBtn.onclick = close;
    var backdrop = document.getElementById('modalBackdrop');
    bindModalBackdropClose(backdrop, close);
    if (onMount) onMount(close);
  }

  function confirmModal(optsOrTitle, posBodyHtml, posOnConfirm, posOpts) {
    var title, contentHtml, confirmLabel, cancelLabel, danger, onConfirm;
    if (typeof optsOrTitle === 'string') {
      var extra = posOpts || {};
      title = optsOrTitle || t('请确认操作', 'Confirm Action');
      contentHtml = String(posBodyHtml == null ? '' : posBodyHtml);
      confirmLabel = extra.confirmLabel || t('确认', 'Confirm');
      cancelLabel = extra.cancelLabel || t('取消', 'Cancel');
      danger = Boolean(extra.danger);
      onConfirm = posOnConfirm;
    } else {
      var opts = optsOrTitle || {};
      title = opts.title || t('请确认操作', 'Confirm Action');
      contentHtml = opts.bodyHtml != null ? String(opts.bodyHtml) : esc(opts.message || '');
      confirmLabel = opts.confirmLabel || t('确认', 'Confirm');
      cancelLabel = opts.cancelLabel || t('取消', 'Cancel');
      danger = Boolean(opts.danger);
      onConfirm = opts.onConfirm;
    }
    var bodyHtml =
      '<div class="confirm-modal-body">' + contentHtml + '</div>' +
      '<div class="confirm-modal-actions">' +
      '<button type="button" class="btn btn-secondary btn-pill" id="confirmCancelBtn">' + esc(cancelLabel) + '</button>' +
      '<button type="button" class="btn btn-pill ' + (danger ? 'btn-danger-solid' : '') + '" id="confirmOkBtn">' + esc(confirmLabel) + '</button>' +
      '</div>';
    openModal(title, bodyHtml, function (close) {
      var cancelBtn = document.getElementById('confirmCancelBtn');
      var okBtn = document.getElementById('confirmOkBtn');
      if (cancelBtn) cancelBtn.onclick = close;
      if (okBtn) okBtn.onclick = async function () {
        okBtn.disabled = true;
        try {
          if (typeof onConfirm === 'function') {
            await onConfirm();
          }
          close();
        } catch (err) {
          okBtn.disabled = false;
          toast((err && err.message) || t('操作失败', 'Action failed'), 'danger');
        }
      };
    });
  }
`;
