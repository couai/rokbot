export const ADMIN_UI_CORE_CONTROLS_JS = `
  /* ==================== CUSTOM CONTROLS ==================== */
  var CHECK_SVG = '<svg viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="2.2 6.2 4.8 8.8 9.8 3.2"/></svg>';
  var CHEV_SVG = '<svg class="rok-select-chev" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="4 6 8 10 12 6"/></svg>';
  var activeCustomSelectCleanup = null;

  function closeAllCustomSelects() {
    if (activeCustomSelectCleanup) {
      var fn = activeCustomSelectCleanup;
      activeCustomSelectCleanup = null;
      fn();
    }
  }

  function syncCustomSelect(sel) {
    if (!sel) return;
    if (typeof sel._rokSyncLabel === 'function') {
      sel._rokSyncLabel();
      return;
    }
    var wrap = sel.parentNode;
    if (!wrap) return;
    var labelSpan = wrap.querySelector ? wrap.querySelector('.rok-select-label') : null;
    if (labelSpan && sel.options) {
      var opt = sel.options[sel.selectedIndex];
      labelSpan.textContent = opt ? opt.textContent : '';
    }
    var btn = wrap.querySelector ? wrap.querySelector('.rok-select-btn') : null;
    if (btn) btn.disabled = Boolean(sel.disabled);
  }
  window.__rokSyncSelect = syncCustomSelect;

  function enhanceCustomSelects(container) {
    var scope = container || document;
    var selects = scope.querySelectorAll('select.select:not([data-rok-enhanced])');
    for (var i = 0; i < selects.length; i++) {
      (function (sel) {
        sel.setAttribute('data-rok-enhanced', '1');
        var isPill = sel.getAttribute('data-select-pill') === '1' || (sel.style.borderRadius && sel.style.borderRadius.indexOf('999') !== -1);
        var isCompact = sel.getAttribute('data-select-compact') === '1';
        var wrap = document.createElement('div');
        wrap.className = 'rok-select' + (isPill ? ' rok-select-pill' : '') + (isCompact ? ' rok-select-compact' : '');
        if (sel.getAttribute('data-select-muted') === '1') {
          wrap.classList.add('is-inherit-muted');
        }
        var layoutProps = ['flex', 'width', 'minWidth', 'maxWidth'];
        for (var p = 0; p < layoutProps.length; p++) {
          var prop = layoutProps[p];
          if (sel.style[prop]) {
            wrap.style[prop] = sel.style[prop];
            sel.style[prop] = '';
          }
        }
        if (sel.parentNode) {
          sel.parentNode.insertBefore(wrap, sel);
        }
        wrap.appendChild(sel);
        sel.classList.add('rok-select-native');
        sel.setAttribute('tabindex', '-1');
        sel.setAttribute('aria-hidden', 'true');

        var btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'rok-select-btn';
        btn.setAttribute('aria-haspopup', 'listbox');
        btn.setAttribute('aria-expanded', 'false');
        if (sel.disabled) btn.disabled = true;

        var labelSpan = document.createElement('span');
        labelSpan.className = 'rok-select-label';
        btn.appendChild(labelSpan);
        btn.insertAdjacentHTML('beforeend', CHEV_SVG);
        wrap.appendChild(btn);

        var syncLabel = function () {
          var opt = sel.options[sel.selectedIndex];
          labelSpan.textContent = opt ? opt.textContent : '';
          btn.disabled = Boolean(sel.disabled);
        };
        sel._rokSyncLabel = syncLabel;
        syncLabel();
        sel.addEventListener('change', syncLabel);

        var openMenu = function () {
          if (sel.disabled) return;
          var alreadyOpen = btn.getAttribute('aria-expanded') === 'true';
          closeAllCustomSelects();
          if (alreadyOpen) return;

          var isMobile = (typeof window !== 'undefined' ? (window.innerWidth || 1024) : 1024) <= 640;
          var rect = btn.getBoundingClientRect();
          var menu = document.createElement('div');
          menu.className = 'rok-select-menu' + (isMobile ? ' is-mobile-sheet' : '');
          menu.setAttribute('role', 'listbox');
          var minW = Math.max(150, Math.round(rect.width));
          if (!isMobile) {
            menu.style.minWidth = minW + 'px';
            menu.style.maxWidth = Math.min(340, window.innerWidth - 16) + 'px';
          } else {
            var sheetHandle = document.createElement('div');
            sheetHandle.className = 'mp-sheet-handle';
            menu.appendChild(sheetHandle);
          }

          var totalOpts = sel.options.length;
          var searchInput = null;
          if (totalOpts >= 10) {
            searchInput = document.createElement('input');
            searchInput.type = 'text';
            searchInput.className = 'rok-select-search';
            searchInput.placeholder = t('搜索选项...', 'Search...');
            menu.appendChild(searchInput);
          }

          var listEl = document.createElement('div');
          listEl.className = 'rok-select-list';
          menu.appendChild(listEl);

          var activeIdx = -1;
          var navActive = false;
          var visibleBtns = [];

          var renderOpts = function (filter) {
            var q = String(filter || '').trim().toLowerCase();
            listEl.innerHTML = '';
            visibleBtns = [];
            activeIdx = -1;
            navActive = false;
            var curVal = sel.value;
            for (var k = 0; k < sel.options.length; k++) {
              (function (opt) {
                var txt = String(opt.textContent || '');
                if (q && txt.toLowerCase().indexOf(q) === -1 && String(opt.value || '').toLowerCase().indexOf(q) === -1) {
                  return;
                }
                var isSel = opt.value === curVal;
                var optBtn = document.createElement('button');
                optBtn.type = 'button';
                optBtn.className = 'rok-select-option' + (isSel ? ' is-selected' : '');
                optBtn.setAttribute('role', 'option');
                optBtn.setAttribute('aria-selected', isSel ? 'true' : 'false');
                if (opt.disabled) optBtn.disabled = true;

                var lbl = document.createElement('span');
                lbl.className = 'rok-select-option-label';
                lbl.textContent = txt;
                optBtn.appendChild(lbl);
                if (isSel) {
                  var chk = document.createElement('span');
                  chk.className = 'rok-select-check';
                  chk.innerHTML = CHECK_SVG;
                  optBtn.appendChild(chk);
                }
                optBtn.onclick = function (ev) {
                  ev.stopPropagation();
                  var changed = sel.value !== opt.value;
                  sel.value = opt.value;
                  syncLabel();
                  closeAllCustomSelects();
                  if (changed) {
                    sel.dispatchEvent(new Event('change', { bubbles: true }));
                  }
                  btn.focus();
                };
                listEl.appendChild(optBtn);
                if (isSel) activeIdx = visibleBtns.length;
                visibleBtns.push(optBtn);
              })(sel.options[k]);
            }
            if (visibleBtns.length === 0) {
              var empty = document.createElement('div');
              empty.className = 'rok-select-empty';
              empty.textContent = t('无匹配项', 'No matches');
              listEl.appendChild(empty);
            }
          };

          renderOpts('');
          var selectBackdrop = null;
          if (isMobile) {
            selectBackdrop = document.createElement('div');
            selectBackdrop.className = 'rok-select-backdrop';
            selectBackdrop.appendChild(menu);
            document.body.appendChild(selectBackdrop);
            acquireBodyScrollLock();
            var downOnSelBd = false;
            selectBackdrop.onmousedown = function (ev) {
              downOnSelBd = Boolean(ev && ev.target === selectBackdrop);
            };
            selectBackdrop.ontouchstart = function (ev) {
              downOnSelBd = Boolean(ev && ev.target === selectBackdrop);
            };
            selectBackdrop.onclick = function (ev) {
              if (ev && ev.target === selectBackdrop && (downOnSelBd || ev.detail === 0)) {
                closeAllCustomSelects();
              }
              downOnSelBd = false;
            };
          } else {
            document.body.appendChild(menu);
          }
          btn.setAttribute('aria-expanded', 'true');

          var positionMenu = function () {
            if (isMobile) return;
            var r = btn.getBoundingClientRect();
            var spaceBelow = window.innerHeight - r.bottom - 10;
            var spaceAbove = r.top - 10;
            var menuH = Math.min(310, menu.offsetHeight || 240);
            var menuW = Math.max(minW, menu.offsetWidth || minW);
            var left = r.left;
            if (left + menuW > window.innerWidth - 8) {
              left = Math.max(8, r.right - menuW);
            }
            menu.style.left = Math.round(left) + 'px';
            if (spaceBelow < Math.min(240, menuH) && spaceAbove > spaceBelow) {
              menu.style.top = 'auto';
              menu.style.bottom = Math.round(window.innerHeight - r.top + 6) + 'px';
              listEl.style.maxHeight = Math.max(120, Math.min(260, spaceAbove - 52)) + 'px';
            } else {
              menu.style.bottom = 'auto';
              menu.style.top = Math.round(r.bottom + 6) + 'px';
              listEl.style.maxHeight = Math.max(120, Math.min(260, spaceBelow - 52)) + 'px';
            }
          };
          positionMenu();

          var selectedEl = listEl.querySelector('.is-selected');
          if (selectedEl && typeof selectedEl.scrollIntoView === 'function') {
            selectedEl.scrollIntoView({ block: 'nearest' });
          }
          if (searchInput) {
            if (!isMobile) searchInput.focus();
            searchInput.oninput = function () {
              renderOpts(searchInput.value);
              positionMenu();
            };
          }

          var setActive = function (idx) {
            if (visibleBtns.length === 0) return;
            if (activeIdx >= 0 && visibleBtns[activeIdx]) visibleBtns[activeIdx].classList.remove('is-active');
            activeIdx = (idx + visibleBtns.length) % visibleBtns.length;
            navActive = true;
            var target = visibleBtns[activeIdx];
            target.classList.add('is-active');
            if (typeof target.scrollIntoView === 'function') target.scrollIntoView({ block: 'nearest' });
          };

          var onDocClick = function (ev) {
            if (!menu.contains(ev.target) && !wrap.contains(ev.target)) {
              closeAllCustomSelects();
            }
          };
          var onFocusIn = function (ev) {
            var target = ev && ev.target;
            if (target && !menu.contains(target) && !wrap.contains(target)) {
              closeAllCustomSelects();
            }
          };
          var onFocusOut = function (ev) {
            var next = ev && ev.relatedTarget;
            if (next && !menu.contains(next) && !wrap.contains(next)) {
              closeAllCustomSelects();
            }
          };
          var onKey = function (ev) {
            var activeEl = document.activeElement;
            var focusInside = Boolean(activeEl && (wrap.contains(activeEl) || menu.contains(activeEl)));
            if (ev.key === 'Escape') {
              ev.preventDefault();
              ev.stopPropagation();
              closeAllCustomSelects();
              if (focusInside) btn.focus();
            } else if (ev.key === 'Tab') {
              closeAllCustomSelects();
            } else if (!focusInside) {
              return;
            } else if (ev.key === 'ArrowDown') {
              ev.preventDefault();
              setActive(activeIdx + 1);
            } else if (ev.key === 'ArrowUp') {
              ev.preventDefault();
              setActive(activeIdx - 1);
            } else if (ev.key === 'Enter' && activeIdx >= 0 && visibleBtns[activeIdx]) {
              if (activeEl === searchInput || (activeEl === btn && navActive)) {
                ev.preventDefault();
                visibleBtns[activeIdx].click();
              }
            } else if (ev.key === ' ' && activeEl !== searchInput && activeEl !== btn && !menu.contains(activeEl)) {
              ev.preventDefault();
            }
          };
          var onResize = function () {
            if (!isMobile) closeAllCustomSelects();
          };
          var onScroll = function (ev) {
            if (isMobile) return;
            if (ev && menu.contains(ev.target)) return;
            positionMenu();
          };

          var closed = false;
          var docListenerAttached = false;
          var docListenerTimer = setTimeout(function () {
            docListenerTimer = null;
            var detached = typeof menu.isConnected === 'boolean' ? !menu.isConnected : !menu.parentNode;
            if (closed || detached) return;
            docListenerAttached = true;
            document.addEventListener('mousedown', onDocClick, true);
            document.addEventListener('touchstart', onDocClick, true);
          }, 0);
          document.addEventListener('focusin', onFocusIn, true);
          wrap.addEventListener('focusout', onFocusOut);
          menu.addEventListener('focusout', onFocusOut);
          document.addEventListener('keydown', onKey, true);
          window.addEventListener('resize', onResize);
          window.addEventListener('scroll', onScroll, true);

          activeCustomSelectCleanup = function () {
            closed = true;
            if (docListenerTimer !== null) {
              clearTimeout(docListenerTimer);
              docListenerTimer = null;
            }
            btn.setAttribute('aria-expanded', 'false');
            if (docListenerAttached) {
              docListenerAttached = false;
              document.removeEventListener('mousedown', onDocClick, true);
              document.removeEventListener('touchstart', onDocClick, true);
            }
            document.removeEventListener('focusin', onFocusIn, true);
            wrap.removeEventListener('focusout', onFocusOut);
            menu.removeEventListener('focusout', onFocusOut);
            document.removeEventListener('keydown', onKey, true);
            window.removeEventListener('resize', onResize);
            window.removeEventListener('scroll', onScroll, true);
            if (selectBackdrop) {
              releaseBodyScrollLock();
              if (selectBackdrop.parentNode) selectBackdrop.parentNode.removeChild(selectBackdrop);
            } else if (menu.parentNode) {
              menu.parentNode.removeChild(menu);
            }
          };
        };

        btn.onclick = function (ev) {
          ev.stopPropagation();
          openMenu();
        };
      })(selects[i]);
    }
  }

  function enhanceCustomFileInputs(container) {
    var scope = container || document;
    var inputs = scope.querySelectorAll('input[type="file"]:not([data-rok-enhanced]):not([data-no-enhance]):not(.hidden)');
    for (var i = 0; i < inputs.length; i++) {
      (function (inp) {
        inp.setAttribute('data-rok-enhanced', '1');
        var wrap = document.createElement('div');
        wrap.className = 'rok-file-picker';
        if (inp.style.flex) { wrap.style.flex = inp.style.flex; inp.style.flex = ''; }
        if (inp.style.marginBottom) { wrap.style.marginBottom = inp.style.marginBottom; inp.style.marginBottom = ''; }
        if (inp.style.width === '100%') { wrap.style.width = '100%'; inp.style.width = ''; }
        if (inp.parentNode) inp.parentNode.insertBefore(wrap, inp);
        inp.classList.add('rok-file-native');
        inp.setAttribute('tabindex', '-1');
        wrap.appendChild(inp);

        var btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'rok-file-btn';
        btn.textContent = t('选择文件', 'Choose file');
        btn.onclick = function () { inp.click(); };
        var nameEl = document.createElement('span');
        nameEl.className = 'rok-file-name';
        nameEl.textContent = t('未选择文件', 'No file selected');
        wrap.appendChild(btn);
        wrap.appendChild(nameEl);

        inp.addEventListener('change', function () {
          var files = inp.files;
          if (files && files.length > 0) {
            nameEl.textContent = files.length === 1 ? files[0].name : files.length + t(' 个文件', ' files');
          } else {
            nameEl.textContent = t('未选择文件', 'No file selected');
          }
        });
      })(inputs[i]);
    }
  }

  function checkboxHtml(id, checked, label, dataAttr, opts) {
    var o = opts || {};
    var isDis = Boolean(o.disabled) || (dataAttr && /\\bdisabled\\b/i.test(dataAttr));
    var cls = 'rok-check' + (o.card ? ' rok-check-card' : '') + (isDis ? ' is-disabled' : '');
    var disAttr = (o.disabled && (!dataAttr || !/\\bdisabled\\b/i.test(dataAttr))) ? ' disabled' : '';
    return (
      '<label class="' + cls + '">' +
      '<input type="checkbox" ' + (id ? 'id="' + esc(id) + '" ' : '') + (dataAttr || '') + (checked ? ' checked' : '') + disAttr + ' />' +
      '<span class="rok-check-box">' + CHECK_SVG + '</span>' +
      '<span>' + label + '</span>' +
      '</label>'
    );
  }

  var MINUS_SVG = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><line x1="3.5" y1="8" x2="12.5" y2="8"/></svg>';
  var PLUS_SVG = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><line x1="8" y1="3.5" x2="8" y2="12.5"/><line x1="3.5" y1="8" x2="12.5" y2="8"/></svg>';
  var AUDIO_PLAY_SVG = '<svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M4.5 3.2a.6.6 0 0 1 .9-.52l7.5 4.8a.6.6 0 0 1 0 1.04l-7.5 4.8a.6.6 0 0 1-.9-.52V3.2z"/></svg>';
  var AUDIO_PAUSE_SVG = '<svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><rect x="4" y="3" width="2.8" height="10" rx="1"/><rect x="9.2" y="3" width="2.8" height="10" rx="1"/></svg>';

  function enhanceCustomNumberInputs(container) {
    var scope = container || document;
    if (!scope || !scope.querySelectorAll) return;
    var inputs = scope.querySelectorAll('input[type="number"]');
    for (var i = 0; i < inputs.length; i++) {
      (function (inp) {
        if (inp.getAttribute('data-rok-enhanced') || inp.getAttribute('data-no-enhance') || (inp.classList && inp.classList.contains('hidden'))) return;
        inp.setAttribute('data-rok-enhanced', '1');
        inp.setAttribute('inputmode', 'decimal');

        var hPx = inp.style && inp.style.height ? parseInt(inp.style.height, 10) : 0;
        var sizeCls = (hPx > 0 && hPx <= 28) ? ' rok-number-xs' : ((hPx > 0 && hPx <= 34) || inp.getAttribute('data-number-compact') === '1' ? ' rok-number-compact' : '');
        var wrap = document.createElement('div');
        wrap.className = 'rok-number' + sizeCls + (inp.disabled ? ' is-disabled' : '');

        var layoutProps = ['flex', 'minWidth', 'maxWidth', 'marginTop', 'marginBottom', 'flexShrink'];
        for (var p = 0; p < layoutProps.length; p++) {
          var prop = layoutProps[p];
          if (inp.style && inp.style[prop]) {
            wrap.style[prop] = inp.style[prop];
            inp.style[prop] = '';
          }
        }
        if (inp.style && inp.style.width) {
          var wStr = String(inp.style.width);
          if (/^\\d+px$/.test(wStr)) {
            wrap.style.width = Math.max(parseInt(wStr, 10) + 34, 118) + 'px';
          } else {
            wrap.style.width = wStr;
          }
          inp.style.width = '';
        }
        if (inp.style) {
          inp.style.height = '';
          inp.style.padding = '';
        }

        if (inp.parentNode) inp.parentNode.insertBefore(wrap, inp);
        inp.classList.add('rok-number-input');

        var decBtn = document.createElement('button');
        decBtn.type = 'button';
        decBtn.className = 'rok-number-btn';
        decBtn.setAttribute('aria-label', t('减少', 'Decrease'));
        decBtn.innerHTML = MINUS_SVG;

        var incBtn = document.createElement('button');
        incBtn.type = 'button';
        incBtn.className = 'rok-number-btn';
        incBtn.setAttribute('aria-label', t('增加', 'Increase'));
        incBtn.innerHTML = PLUS_SVG;

        wrap.appendChild(decBtn);
        wrap.appendChild(inp);
        wrap.appendChild(incBtn);

        var parseBound = function (attr) {
          var raw = inp.getAttribute(attr);
          if (raw === null || raw === '') return null;
          var n = Number(raw);
          return isFinite(n) ? n : null;
        };
        var getStepVal = function () {
          var raw = inp.getAttribute('step');
          if (!raw) return 1;
          if (raw === 'any') return 0.1;
          var n = Number(raw);
          return isFinite(n) && n > 0 ? n : 1;
        };
        var syncBtns = function () {
          var dis = Boolean(inp.disabled || inp.readOnly);
          wrap.classList.toggle('is-disabled', Boolean(inp.disabled));
          var minV = parseBound('min');
          var maxV = parseBound('max');
          var cur = inp.value === '' ? null : Number(inp.value);
          decBtn.disabled = dis || (minV !== null && cur !== null && isFinite(cur) && cur <= minV);
          incBtn.disabled = dis || (maxV !== null && cur !== null && isFinite(cur) && cur >= maxV);
        };
        var decimalPlaces = function (raw) {
          var s = String(raw || '').trim().toLowerCase();
          if (!s) return 0;
          var expIdx = s.indexOf('e');
          if (expIdx !== -1) {
            var mantissa = s.slice(0, expIdx);
            var exp = parseInt(s.slice(expIdx + 1), 10) || 0;
            var mDot = mantissa.indexOf('.');
            var mDec = mDot === -1 ? 0 : mantissa.length - mDot - 1;
            return Math.max(0, mDec - exp);
          }
          var dot = s.indexOf('.');
          return dot === -1 ? 0 : s.length - dot - 1;
        };
        var stepBy = function (dir) {
          if (inp.disabled || inp.readOnly) return;
          var prevRaw = inp.value;
          var isAnyStep = inp.getAttribute('step') === 'any';
          var step = getStepVal();
          var minV = parseBound('min');
          var maxV = parseBound('max');
          var cur = Number(prevRaw);
          var usedMinDefault = false;
          if (!isFinite(cur) || prevRaw === '') {
            cur = minV !== null ? minV : 0;
            if (dir < 0 && minV !== null) cur = minV;
            usedMinDefault = minV !== null;
          } else {
            cur = cur + dir * step;
          }
          if (minV !== null && cur < minV) cur = minV;
          if (maxV !== null && cur > maxV) cur = maxV;
          var stepDec = decimalPlaces(step);
          var valDec = isAnyStep ? decimalPlaces(usedMinDefault ? minV : prevRaw) : 0;
          var dec = Math.min(10, Math.max(stepDec, valDec));
          cur = Number(cur.toFixed(dec));
          inp.value = String(cur);
          syncBtns();
          inp.dispatchEvent(new Event('input', { bubbles: true }));
          inp.dispatchEvent(new Event('change', { bubbles: true }));
        };

        decBtn.onclick = function () { stepBy(-1); };
        incBtn.onclick = function () { stepBy(1); };
        inp.addEventListener('input', syncBtns);
        inp.addEventListener('change', syncBtns);
        syncBtns();
      })(inputs[i]);
    }
  }

  function enhanceCustomComboboxes(container) {
    var scope = container || document;
    if (!scope || !scope.querySelectorAll) return;
    var inputs = scope.querySelectorAll('input[data-rok-combo]');
    for (var i = 0; i < inputs.length; i++) {
      (function (inp) {
        if (inp.getAttribute('data-rok-enhanced')) return;
        inp.setAttribute('data-rok-enhanced', '1');
        var rawOpts = inp.getAttribute('data-rok-combo-options') || '[]';
        var optsList = [];
        try { optsList = JSON.parse(rawOpts); } catch (e) { optsList = []; }
        if (!Array.isArray(optsList)) optsList = [];

        var wrap = document.createElement('div');
        wrap.className = 'rok-combo';
        var layoutProps = ['flex', 'minWidth', 'maxWidth', 'width'];
        for (var p = 0; p < layoutProps.length; p++) {
          var prop = layoutProps[p];
          if (inp.style && inp.style[prop]) {
            wrap.style[prop] = inp.style[prop];
            inp.style[prop] = '';
          }
        }
        if (inp.parentNode) inp.parentNode.insertBefore(wrap, inp);
        wrap.appendChild(inp);

        var btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'rok-combo-btn';
        btn.setAttribute('aria-haspopup', 'listbox');
        btn.setAttribute('aria-expanded', 'false');
        btn.setAttribute('aria-label', t('选择候选模型', 'Choose suggested model'));
        btn.innerHTML = CHEV_SVG;
        if (inp.disabled) btn.disabled = true;
        wrap.appendChild(btn);

        var openComboMenu = function () {
          if (inp.disabled) return;
          var already = btn.getAttribute('aria-expanded') === 'true';
          closeAllCustomSelects();
          if (already) return;
          var isMobile = (typeof window !== 'undefined' ? (window.innerWidth || 1024) : 1024) <= 640;
          var rect = wrap.getBoundingClientRect();
          var menu = document.createElement('div');
          menu.className = 'rok-select-menu' + (isMobile ? ' is-mobile-sheet' : '');
          menu.setAttribute('role', 'listbox');
          if (!isMobile) {
            menu.style.minWidth = Math.max(200, Math.round(rect.width)) + 'px';
            menu.style.maxWidth = Math.min(440, window.innerWidth - 16) + 'px';
          } else {
            var sheetHandle = document.createElement('div');
            sheetHandle.className = 'mp-sheet-handle';
            menu.appendChild(sheetHandle);
          }

          var searchIn = document.createElement('input');
          searchIn.type = 'text';
          searchIn.className = 'rok-select-search';
          searchIn.placeholder = t('筛选或直接输入...', 'Filter or type custom...');
          menu.appendChild(searchIn);

          var listEl = document.createElement('div');
          listEl.className = 'rok-select-list';
          menu.appendChild(listEl);

          var renderComboOpts = function (qText) {
            var q = String(qText || '').trim().toLowerCase();
            listEl.innerHTML = '';
            var curVal = inp.value;
            var count = 0;
            for (var k = 0; k < optsList.length; k++) {
              (function (entry) {
                var val = String((entry && entry.value) || '');
                var label = String((entry && entry.label) || val);
                if (q && label.toLowerCase().indexOf(q) === -1 && val.toLowerCase().indexOf(q) === -1) return;
                count++;
                var isSel = val === curVal;
                var optBtn = document.createElement('button');
                optBtn.type = 'button';
                optBtn.className = 'rok-select-option' + (isSel ? ' is-selected' : '');
                optBtn.setAttribute('role', 'option');
                optBtn.setAttribute('aria-selected', isSel ? 'true' : 'false');
                var lbl = document.createElement('span');
                lbl.className = 'rok-select-option-label';
                lbl.textContent = label;
                optBtn.appendChild(lbl);
                if (isSel) {
                  var chk = document.createElement('span');
                  chk.className = 'rok-select-check';
                  chk.innerHTML = CHECK_SVG;
                  optBtn.appendChild(chk);
                }
                optBtn.onclick = function (ev) {
                  ev.stopPropagation();
                  inp.value = val;
                  closeAllCustomSelects();
                  inp.dispatchEvent(new Event('input', { bubbles: true }));
                  inp.dispatchEvent(new Event('change', { bubbles: true }));
                  inp.focus();
                };
                listEl.appendChild(optBtn);
              })(optsList[k]);
            }
            if (count === 0) {
              var empty = document.createElement('div');
              empty.className = 'rok-select-empty';
              empty.textContent = t('无匹配项', 'No matches');
              listEl.appendChild(empty);
            }
          };

          renderComboOpts('');
          var selectBackdrop = null;
          if (isMobile) {
            selectBackdrop = document.createElement('div');
            selectBackdrop.className = 'rok-select-backdrop';
            selectBackdrop.appendChild(menu);
            document.body.appendChild(selectBackdrop);
            acquireBodyScrollLock();
            var downOnComboBd = false;
            selectBackdrop.onmousedown = function (ev) {
              downOnComboBd = Boolean(ev && ev.target === selectBackdrop);
            };
            selectBackdrop.ontouchstart = function (ev) {
              downOnComboBd = Boolean(ev && ev.target === selectBackdrop);
            };
            selectBackdrop.onclick = function (ev) {
              if (ev && ev.target === selectBackdrop && (downOnComboBd || ev.detail === 0)) {
                closeAllCustomSelects();
              }
              downOnComboBd = false;
            };
          } else {
            document.body.appendChild(menu);
            var left = rect.left;
            var menuW = Math.max(200, Math.round(rect.width));
            if (left + menuW > window.innerWidth - 8) left = Math.max(8, rect.right - menuW);
            menu.style.left = Math.round(left) + 'px';
            menu.style.top = Math.round(rect.bottom + 6) + 'px';
          }
          btn.setAttribute('aria-expanded', 'true');
          searchIn.oninput = function () { renderComboOpts(searchIn.value); };
          if (!isMobile) searchIn.focus();

          var onDocClick = function (ev) {
            if (!menu.contains(ev.target) && !wrap.contains(ev.target)) closeAllCustomSelects();
          };
          var onFocusIn = function (ev) {
            var target = ev && ev.target;
            if (target && !menu.contains(target) && !wrap.contains(target)) closeAllCustomSelects();
          };
          var onFocusOut = function (ev) {
            var next = ev && ev.relatedTarget;
            if (next && !menu.contains(next) && !wrap.contains(next)) closeAllCustomSelects();
          };
          var onKey = function (ev) {
            var activeEl = document.activeElement;
            var focusInside = Boolean(activeEl && (wrap.contains(activeEl) || menu.contains(activeEl)));
            if (ev.key === 'Escape') {
              ev.preventDefault();
              ev.stopPropagation();
              closeAllCustomSelects();
              if (focusInside) btn.focus();
            } else if (ev.key === 'Tab') {
              closeAllCustomSelects();
            }
          };
          var closed = false;
          var docListenerAttached = false;
          var docListenerTimer = setTimeout(function () {
            docListenerTimer = null;
            var detached = typeof menu.isConnected === 'boolean' ? !menu.isConnected : !menu.parentNode;
            if (closed || detached) return;
            docListenerAttached = true;
            document.addEventListener('mousedown', onDocClick, true);
            document.addEventListener('touchstart', onDocClick, true);
          }, 0);
          document.addEventListener('focusin', onFocusIn, true);
          wrap.addEventListener('focusout', onFocusOut);
          menu.addEventListener('focusout', onFocusOut);
          document.addEventListener('keydown', onKey, true);
          activeCustomSelectCleanup = function () {
            closed = true;
            if (docListenerTimer !== null) {
              clearTimeout(docListenerTimer);
              docListenerTimer = null;
            }
            btn.setAttribute('aria-expanded', 'false');
            if (docListenerAttached) {
              docListenerAttached = false;
              document.removeEventListener('mousedown', onDocClick, true);
              document.removeEventListener('touchstart', onDocClick, true);
            }
            document.removeEventListener('focusin', onFocusIn, true);
            wrap.removeEventListener('focusout', onFocusOut);
            menu.removeEventListener('focusout', onFocusOut);
            document.removeEventListener('keydown', onKey, true);
            if (selectBackdrop) {
              releaseBodyScrollLock();
              if (selectBackdrop.parentNode) selectBackdrop.parentNode.removeChild(selectBackdrop);
            } else if (menu.parentNode) {
              menu.parentNode.removeChild(menu);
            }
          };
        };

        btn.onclick = function (ev) { ev.stopPropagation(); openComboMenu(); };
      })(inputs[i]);
    }
  }

  function enhanceCustomAudioPlayers(container) {
    var scope = container || document;
    if (!scope || !scope.querySelectorAll) return;
    var players = scope.querySelectorAll('.rok-audio');
    for (var i = 0; i < players.length; i++) {
      (function (root) {
        if (root.getAttribute('data-rok-enhanced')) return;
        root.setAttribute('data-rok-enhanced', '1');
        var audio = root.querySelector('audio');
        var playBtn = root.querySelector('.rok-audio-play');
        var track = root.querySelector('.rok-audio-track');
        var fill = root.querySelector('.rok-audio-fill');
        var timeEl = root.querySelector('.rok-audio-time');
        if (!audio || !playBtn) return;

        var fmtClock = function (sec) {
          if (!isFinite(sec) || sec < 0) return '0:00';
          var s = Math.floor(sec);
          var m = Math.floor(s / 60);
          var r = s % 60;
          return m + ':' + (r < 10 ? '0' + r : String(r));
        };
        var syncUi = function () {
          var dur = isFinite(audio.duration) && audio.duration > 0 ? audio.duration : 0;
          var cur = isFinite(audio.currentTime) ? audio.currentTime : 0;
          var pct = dur > 0 ? Math.min(100, Math.max(0, (cur / dur) * 100)) : 0;
          if (fill) fill.style.width = pct.toFixed(1) + '%';
          if (timeEl) timeEl.textContent = fmtClock(cur) + ' / ' + fmtClock(dur);
          playBtn.innerHTML = audio.paused ? AUDIO_PLAY_SVG : AUDIO_PAUSE_SVG;
          playBtn.setAttribute('aria-label', audio.paused ? t('播放', 'Play') : t('暂停', 'Pause'));
        };

        playBtn.onclick = function () {
          if (audio.paused) {
            var p = audio.play();
            if (p && typeof p.catch === 'function') p.catch(function () {});
          } else {
            audio.pause();
          }
        };
        if (track) {
          track.onclick = function (ev) {
            var dur = isFinite(audio.duration) && audio.duration > 0 ? audio.duration : 0;
            if (!dur) return;
            var rect = track.getBoundingClientRect();
            if (!rect.width) return;
            var ratio = Math.min(1, Math.max(0, (ev.clientX - rect.left) / rect.width));
            audio.currentTime = ratio * dur;
            syncUi();
          };
        }
        audio.addEventListener('play', syncUi);
        audio.addEventListener('pause', syncUi);
        audio.addEventListener('ended', syncUi);
        audio.addEventListener('timeupdate', syncUi);
        audio.addEventListener('loadedmetadata', syncUi);
        syncUi();
      })(players[i]);
    }
  }

  function bindCollapsibleToggles(container) {
    var scope = container || document;
    if (!scope || !scope.querySelectorAll) return;
    var btns = scope.querySelectorAll('[data-rok-collapse-toggle]');
    for (var i = 0; i < btns.length; i++) {
      (function (btn) {
        if (btn.getAttribute('data-rok-enhanced')) return;
        btn.setAttribute('data-rok-enhanced', '1');
        btn.onclick = function (ev) {
          if (ev && ev.target && ev.target.closest && ev.target.closest('[data-nav-go]')) return;
          var targetId = btn.getAttribute('data-rok-collapse-toggle');
          var bodyEl = targetId ? document.getElementById(targetId) : null;
          var expanded = btn.getAttribute('aria-expanded') === 'true';
          var next = !expanded;
          btn.setAttribute('aria-expanded', next ? 'true' : 'false');
          if (bodyEl) bodyEl.classList.toggle('hidden', !next);
        };
      })(btns[i]);
    }
  }

  function enhanceCustomControls(container) {
    enhanceCustomSelects(container);
    enhanceCustomFileInputs(container);
    enhanceCustomNumberInputs(container);
    enhanceCustomComboboxes(container);
    enhanceCustomAudioPlayers(container);
    bindCollapsibleToggles(container);
  }
`;
