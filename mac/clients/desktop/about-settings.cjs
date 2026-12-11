// Shared "About & Disclaimer" settings module for Desktop (macOS, Windows, Linux) and Web.
// Mounts inside the active Updates/About settings pane when one exists, or injects a standalone
// "About" settings nav item + page when no official Updates/About tab is present.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module && module.exports) module.exports = api;
  if (root && typeof root === 'object') root.RokBotAboutSettings = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const ABOUT_LINKS = Object.freeze([
    {
      id: 'github',
      zhTitle: 'GitHub 仓库',
      enTitle: 'GitHub Repository',
      zhDesc: '源代码、发布记录与文档',
      enDesc: 'Source code, releases, and documentation',
      display: 'github.com/hongfaqiu/rokbot',
      url: 'https://github.com/hongfaqiu/rokbot',
    },
    {
      id: 'issues',
      zhTitle: '问题反馈',
      enTitle: 'Issues & Feedback',
      zhDesc: '提交 Bug 报告或功能建议',
      enDesc: 'Report bugs or request features',
      display: 'github.com/hongfaqiu/rokbot/issues',
      url: 'https://github.com/hongfaqiu/rokbot/issues',
    },
    {
      id: 'website',
      zhTitle: '官方网站',
      enTitle: 'Website',
      zhDesc: '项目介绍与在线演示',
      enDesc: 'Project overview and live demo',
      display: 'rokbot.cosfoc.com',
      url: 'https://rokbot.cosfoc.com',
    },
    {
      id: 'license',
      zhTitle: '开源许可',
      enTitle: 'License',
      zhDesc: '仅限个人、自托管与非商业使用',
      enDesc: 'Personal, self-hosted, noncommercial use only',
      display: 'RokBot Noncommercial License 1.0',
      url: 'https://github.com/hongfaqiu/rokbot/blob/main/LICENSE',
    },
    {
      id: 'security',
      zhTitle: '安全报告',
      enTitle: 'Security',
      zhDesc: '漏洞请通过安全说明私下报告',
      enDesc: 'Report vulnerabilities privately via SECURITY.md',
      display: 'SECURITY.md',
      url: 'https://github.com/hongfaqiu/rokbot/blob/main/SECURITY.md',
    },
  ]);

  const SUMMARY = Object.freeze({
    zh: '部署在你自己服务器上的私有 AI 助手：数据留在本地，模型自主选择，多端随时接力。',
    en: 'A self-hosted private AI assistant: your data stays local, you choose your own models, and all clients stay in sync.',
  });

  const DISCLAIMER = Object.freeze({
    zh: [
      'RokBot 是独立的开源项目，与 xAI、官方 Grok Bot 及 Cursor / Anysphere 没有任何关联，也未获得其认可；Grok、Grok Bot 及相关名称和标志归各自的权利人所有。',
      '本软件按「现状」（AS IS）提供，不作任何明示或默示担保。本软件仅限个人学习、自托管与非商业用途，使用前请遵守适用法律法规及所接入模型服务商的使用条款。',
    ],
    en: [
      'RokBot is an independent open-source project and is not affiliated with or endorsed by xAI, official Grok Bot, or Cursor / Anysphere. Grok, Grok Bot, and related names and marks belong to their respective owners.',
      'This software is provided "as is", without warranty of any kind. It is intended for personal, self-hosted, and noncommercial use only. Please comply with applicable laws and your model provider\'s terms of service.',
    ],
  });

  const NAV_ICON_SVG = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" '
    + 'stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
    + '<circle cx="12" cy="12" r="9"/><path d="M12 11v5"/><path d="M12 8h.01"/></svg>';
  const EXTERNAL_ICON_SVG = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" '
    + 'stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
    + '<path d="M14 5h5v5"/><path d="M10 14L19 5"/><path d="M19 14v5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h5"/></svg>';

  function isZhLocale(locale) {
    return /^zh\b/i.test(String(locale || ''));
  }

  function composedText(el) {
    return String(el?.textContent || '').replace(/\s+/g, ' ').trim();
  }

  function isUpdatesOrAboutNavItem(el) {
    if (!el) return false;
    if (el.getAttribute?.('data-rokbot-about-nav') === '1') return false;
    const navKey = el.dataset?.rokbotNavKey || '';
    if (/^(updates?|about|bot-updates)$/i.test(navKey)) return true;
    const controls = el.getAttribute?.('aria-controls') || '';
    if (/^sand-settings-panel-(updates?|about|.*-updates)$/i.test(controls)) return true;
    const label = composedText(el);
    return /^(更新|应用更新|检查更新|关于|關於|updates?|app updates?|check for updates|about)$/i.test(label);
  }

  function isActiveNavItem(el) {
    return el?.getAttribute?.('aria-current') === 'page'
      || el?.getAttribute?.('data-active') === 'true'
      || el?.getAttribute?.('aria-selected') === 'true';
  }

  function isUpdatesOrAboutPane(panel, nav) {
    if (!panel) return false;
    if (panel.classList?.contains('rokbot-sug-page-open')
      || panel.classList?.contains('rokbot-about-page-open')
      || panel.classList?.contains('rokbot-proactive-page-open')
      || panel.classList?.contains('rokbot-plugins-page-open')) {
      return false;
    }
    if (nav) {
      const items = [...nav.querySelectorAll(':scope > .sand-settings-nav__item')];
      const active = items.find(isActiveNavItem);
      if (active) return isUpdatesOrAboutNavItem(active);
    }
    if (panel.querySelector?.('[data-setting-anchor="rokbot-updates"], [data-setting-anchor="update-status"], [data-setting-anchor="grok-bot-updates"]')) {
      return true;
    }
    const titleEl = panel.querySelector?.('.sand-settings-pane-header h2, header h2, h2');
    const title = composedText(titleEl);
    return /^(更新|应用更新|检查更新|关于|關於|updates?|app updates?|check for updates|about)$/i.test(title);
  }

  function buildAboutContent({ document: doc = globalThis.document, locale = '', version = '', look = {} } = {}) {
    const zh = isZhLocale(locale);
    const tr = (zhText, enText) => (zh ? zhText : enText);

    const root = doc.createElement('div');
    root.className = 'rokbot-about-settings';
    root.setAttribute('data-rokbot-about-settings', '1');
    root.setAttribute('data-rokbot-preserve-brand', '1');
    root.setAttribute('data-rokbot-about-locale', zh ? 'zh' : 'en');
    root.setAttribute('data-setting-anchor', 'rokbot-about');

    const makeSection = (headingText, ...cardChildren) => {
      const sec = doc.createElement('section');
      sec.className = `${look?.section || ''} rokbot-sug-settings__section`.trim();
      let heading;
      if (look?.title && typeof look.title.cloneNode === 'function') {
        heading = look.title.cloneNode(true);
        heading.querySelectorAll?.('button, input, select, a, svg').forEach(el => el.remove?.());
        const leaves = [...(heading.querySelectorAll?.('*') || [])].filter(
          el => (el.children?.length || 0) === 0 && composedText(el),
        );
        if (leaves.length) {
          leaves[0].textContent = headingText;
          leaves.slice(1).forEach(el => el.remove?.());
        } else {
          heading.textContent = headingText;
        }
        heading.classList?.add('rokbot-sug-settings__title-row');
      } else {
        heading = doc.createElement('h3');
        heading.className = typeof look?.title === 'string' && look.title.trim()
          ? `${look.title.trim()} rokbot-sug-settings__heading`
          : 'rokbot-sug-settings__heading';
        heading.textContent = headingText;
      }
      const card = doc.createElement('div');
      card.className = 'rokbot-sug-settings__card';
      if (look?.card) {
        card.classList.add('rokbot-sug-settings__card--official', ...String(look.card).split(/\s+/).filter(Boolean));
      }
      card.append(...cardChildren);
      sec.append(heading, card);
      return sec;
    };

    // Section 1: About RokBot & Links
    const summaryRow = doc.createElement('div');
    summaryRow.className = 'rokbot-sug-settings__row rokbot-about-summary';
    const summaryCopy = doc.createElement('div');
    summaryCopy.className = 'rokbot-sug-settings__copy';
    const summaryTitle = doc.createElement('div');
    summaryTitle.className = 'rokbot-sug-settings__label';
    summaryTitle.textContent = version ? `RokBot ${version}` : 'RokBot';
    const summaryDesc = doc.createElement('div');
    summaryDesc.className = 'rokbot-sug-settings__desc';
    summaryDesc.textContent = zh ? SUMMARY.zh : SUMMARY.en;
    summaryCopy.append(summaryTitle, summaryDesc);
    summaryRow.appendChild(summaryCopy);

    const linkRows = ABOUT_LINKS.map(item => {
      const link = doc.createElement('a');
      link.className = 'rokbot-sug-settings__row rokbot-about-link';
      link.setAttribute('href', item.url);
      link.setAttribute('target', '_blank');
      link.setAttribute('rel', 'noopener noreferrer');
      link.setAttribute('data-rokbot-about-link', item.id);

      const copy = doc.createElement('div');
      copy.className = 'rokbot-sug-settings__copy';
      const title = doc.createElement('div');
      title.className = 'rokbot-sug-settings__label';
      title.textContent = zh ? item.zhTitle : item.enTitle;
      const desc = doc.createElement('div');
      desc.className = 'rokbot-sug-settings__desc';
      desc.textContent = zh ? item.zhDesc : item.enDesc;
      copy.append(title, desc);

      const meta = doc.createElement('span');
      meta.className = 'rokbot-about-link__meta';
      const valueText = doc.createElement('span');
      valueText.className = 'rokbot-about-link__value';
      valueText.textContent = item.display;
      const extIcon = doc.createElement('span');
      extIcon.className = 'rokbot-about-link__icon';
      extIcon.innerHTML = EXTERNAL_ICON_SVG;
      meta.append(valueText, extIcon);

      link.append(copy, meta);
      return link;
    });

    const aboutSection = makeSection(tr('关于 RokBot', 'About RokBot'), summaryRow, ...linkRows);

    // Section 2: Disclaimer
    const disclaimerBody = doc.createElement('div');
    disclaimerBody.className = 'rokbot-about-disclaimer';
    for (const line of (zh ? DISCLAIMER.zh : DISCLAIMER.en)) {
      const p = doc.createElement('p');
      p.className = 'rokbot-about-disclaimer__p';
      p.textContent = line;
      disclaimerBody.appendChild(p);
    }
    const disclaimerSection = makeSection(tr('免责声明', 'Disclaimer'), disclaimerBody);

    root.append(aboutSection, disclaimerSection);
    return root;
  }

  function installAboutSettings({ document: doc = globalThis.document, window: win = globalThis.window, locale: initialLocale = '', version = '' } = {}) {
    if (!doc) {
      return { sync() {}, setLocale() {}, destroy() {} };
    }
    let locale = typeof initialLocale === 'string' ? initialLocale : '';
    let destroyed = false;
    let navButton = null;
    let page = null;
    let open = false;
    let swapped = null;
    let look = {};
    let observer = null;
    let syncing = false;

    const zh = () => isZhLocale(locale || doc.documentElement?.lang || win?.navigator?.language || '');
    const tr = (zhText, enText) => (zh() ? zhText : enText);
    const navItems = nav => [...(nav?.querySelectorAll?.(':scope > .sand-settings-nav__item') || [])]
      .filter(el => el !== navButton && el.getAttribute?.('data-rokbot-about-nav') !== '1');
    const isInjectedPage = el => Boolean(
      el === page
      || el?.classList?.contains('rokbot-about-page')
      || el?.classList?.contains('rokbot-sug-page')
      || el?.classList?.contains('rokbot-proactive-page')
      || el?.classList?.contains('rokbot-plugins-page'),
    );
    const findOfficialParts = panel => {
      const children = [...(panel?.children || [])].filter(el => !isInjectedPage(el));
      const officialHeader = children.find(el =>
        el.classList?.contains('sand-settings-pane-header')
        || String(el.tagName || '').toUpperCase() === 'HEADER'
        || (String(el.tagName || '').toUpperCase() === 'DIV' && [...(el.children || [])].some(c => String(c.tagName || '').toUpperCase() === 'H2')),
      ) || null;
      const officialBody = children.find(el => el.classList?.contains('sand-settings-panel__body')) || null;
      const officialPane = officialBody?.querySelector?.('.sand-settings-pane') || null;
      return { officialHeader, officialBody, officialPane };
    };
    const extractLook = officialPane => {
      if (!officialPane) return {};
      const sections = [...(officialPane.querySelectorAll?.('section') || [])];
      const officialSection = sections.find(sec => !sec.closest?.('[data-rokbot-about-settings="1"]')) || null;
      return {
        pane: officialPane.getAttribute?.('class') ?? '',
        section: officialSection?.getAttribute?.('class') ?? '',
        title: officialSection?.children?.length >= 2 ? officialSection.children[0] : null,
        card: officialSection?.children?.length >= 2 ? officialSection.children[1].getAttribute?.('class') : '',
      };
    };

    function buildNavButton(nav) {
      const items = navItems(nav);
      const template = items.find(el => !isActiveNavItem(el)) || items[0];
      const btn = doc.createElement('button');
      btn.type = 'button';
      btn.className = template?.className || 'sand-settings-nav__item';
      btn.setAttribute('data-rokbot-about-nav', '1');
      const iconWrap = doc.createElement('span');
      iconWrap.className = 'rokbot-sug-nav__icon';
      iconWrap.innerHTML = NAV_ICON_SVG;
      const svgEl = iconWrap.firstChild;
      const templateIcon = template?.querySelector?.('svg');
      if (svgEl && templateIcon?.getAttribute?.('class')) {
        svgEl.setAttribute('class', templateIcon.getAttribute('class'));
      }
      const label = doc.createElement('span');
      label.textContent = tr('关于', 'About');
      btn.append(svgEl || iconWrap, label);
      btn.addEventListener('click', () => openPage());
      return btn;
    }

    function renderPageContent() {
      if (!page) return;
      const titleEl = page.querySelector?.('[data-rokbot-about-title="1"]');
      if (titleEl) titleEl.textContent = tr('关于与免责声明', 'About & Disclaimer');
      page.setAttribute('aria-label', tr('关于与免责声明', 'About & Disclaimer'));
      const pane = page.querySelector?.('[data-rokbot-about-body="1"]');
      if (!pane) return;
      pane.textContent = '';
      pane.appendChild(buildAboutContent({ document: doc, locale: zh() ? 'zh-CN' : 'en-US', version, look }));
    }

    function mountPage(panel) {
      if (!panel) return;
      panel.classList?.add('rokbot-about-page-open');
      if (page && page.isConnected && page.parentElement === panel) {
        renderPageContent();
        return;
      }
      page?.remove?.();
      page = doc.createElement('div');
      page.className = 'rokbot-about-page';
      page.setAttribute('data-rokbot-about-page', '1');
      page.setAttribute('role', 'region');

      const { officialHeader, officialBody, officialPane } = findOfficialParts(panel);
      look = extractLook(officialPane);

      let header;
      if (officialHeader && typeof officialHeader.cloneNode === 'function') {
        header = officialHeader.cloneNode(true);
        header.querySelectorAll?.('button, input, select, a').forEach(el => el.remove?.());
        header.removeAttribute?.('id');
        const h2 = header.querySelector?.('h2') || header;
        h2.removeAttribute?.('id');
        h2.setAttribute('data-rokbot-about-title', '1');
        h2.textContent = '';
      } else {
        header = doc.createElement('div');
        header.className = 'rokbot-about-page__header';
        const h2 = doc.createElement('h2');
        h2.setAttribute('data-rokbot-about-title', '1');
        header.appendChild(h2);
      }
      header.classList?.add('rokbot-about-page__header');

      const body = doc.createElement('div');
      body.className = officialBody?.className || 'sand-settings-panel__body';
      body.classList?.add('rokbot-about-page__body');

      const pane = doc.createElement('div');
      pane.className = `${look.pane || 'sand-settings-pane'} rokbot-sug-settings`;
      pane.setAttribute('data-rokbot-about-body', '1');
      body.appendChild(pane);

      page.append(header, body);
      const first = panel.firstElementChild;
      if (first && first.tagName === 'BUTTON' && typeof first.after === 'function') {
        first.after(page);
      } else if (typeof panel.prepend === 'function') {
        panel.prepend(page);
      } else {
        panel.appendChild(page);
      }
      renderPageContent();
    }

    function openPage() {
      const layout = navButton?.closest?.('.sand-settings-layout') || doc.querySelector?.('.sand-settings-layout');
      const panel = layout?.querySelector?.('.sand-settings-panel');
      if (!layout || !panel) return;
      open = true;
      const nav = navButton?.parentElement;
      const official = nav ? navItems(nav).find(isActiveNavItem) : null;
      if (official && !swapped) {
        swapped = {
          el: official,
          className: official.className,
          ariaCurrent: official.getAttribute?.('aria-current') ?? null,
          dataActive: official.getAttribute?.('data-active') ?? null,
          activeIcon: official.querySelector?.('svg')?.getAttribute?.('class') ?? null,
        };
        const inactive = navItems(nav).find(el => el !== official && !isActiveNavItem(el));
        if (navButton) navButton.className = official.className;
        if (inactive) official.className = inactive.className;
        official.removeAttribute?.('aria-current');
        official.removeAttribute?.('data-active');
        const ownIcon = navButton?.querySelector?.('svg');
        const inactiveIcon = inactive?.querySelector?.('svg')?.getAttribute?.('class');
        if (ownIcon && swapped.activeIcon) ownIcon.setAttribute('class', swapped.activeIcon);
        if (inactiveIcon) official.querySelector?.('svg')?.setAttribute?.('class', inactiveIcon);
      }
      navButton?.setAttribute?.('aria-current', 'page');
      navButton?.setAttribute?.('data-active', 'true');
      mountPage(panel);
    }

    function closePage() {
      if (!open && !page) return;
      open = false;
      if (swapped?.el?.isConnected) {
        const nav = navButton?.parentElement;
        const inactive = nav ? navItems(nav).find(el => el !== swapped.el && !isActiveNavItem(el)) : null;
        swapped.el.className = swapped.className;
        if (swapped.ariaCurrent !== null) swapped.el.setAttribute('aria-current', swapped.ariaCurrent);
        if (swapped.dataActive !== null) swapped.el.setAttribute('data-active', swapped.dataActive);
        if (swapped.activeIcon) swapped.el.querySelector?.('svg')?.setAttribute?.('class', swapped.activeIcon);
        if (navButton && inactive) {
          navButton.className = inactive.className;
          const inactiveIcon = inactive.querySelector?.('svg')?.getAttribute?.('class');
          if (inactiveIcon) navButton.querySelector?.('svg')?.setAttribute?.('class', inactiveIcon);
        }
      }
      swapped = null;
      navButton?.removeAttribute?.('aria-current');
      navButton?.removeAttribute?.('data-active');
      page?.closest?.('.sand-settings-panel')?.classList?.remove('rokbot-about-page-open');
      page?.remove?.();
      page = null;
    }

    function removeInlineAbout() {
      for (const el of doc.querySelectorAll?.('[data-rokbot-about-settings="1"]') || []) {
        if (!el.closest?.('[data-rokbot-about-page="1"]')) el.remove?.();
      }
    }

    function sync() {
      if (destroyed || syncing) return;
      syncing = true;
      try {
        const layout = doc.querySelector?.('.sand-settings-layout');
        const nav = layout?.querySelector?.('.sand-settings-nav');
        const panel = layout?.querySelector?.('.sand-settings-panel');
        if (!layout || !nav || !panel) {
          open = false;
          swapped = null;
          page?.remove?.();
          page = null;
          navButton?.remove?.();
          navButton = null;
          removeInlineAbout();
          return;
        }

        const hasOfficialUpdates = navItems(nav).some(isUpdatesOrAboutNavItem);
        if (hasOfficialUpdates) {
          closePage();
          navButton?.remove?.();
          navButton = null;
          if (isUpdatesOrAboutPane(panel, nav)) {
            const { officialBody, officialPane } = findOfficialParts(panel);
            const container = officialPane || officialBody || panel;
            const currentLocale = zh() ? 'zh' : 'en';
            const existing = container.querySelector?.('[data-rokbot-about-settings="1"]');
            if (existing && existing.getAttribute?.('data-rokbot-about-locale') === currentLocale) {
              return;
            }
            removeInlineAbout();
            const inlineLook = extractLook(officialPane);
            container.appendChild(buildAboutContent({ document: doc, locale: zh() ? 'zh-CN' : 'en-US', version, look: inlineLook }));
          } else {
            removeInlineAbout();
          }
          return;
        }

        // No official Updates/About tab: mount standalone About nav item + page.
        removeInlineAbout();
        if (!navButton || !navButton.isConnected || navButton.parentElement !== nav) {
          navButton?.remove?.();
          navButton = buildNavButton(nav);
          nav.appendChild(navButton);
        } else {
          const span = navButton.querySelector?.('span:last-child');
          const nextLabel = tr('关于', 'About');
          if (span && span.textContent !== nextLabel) span.textContent = nextLabel;
        }
        if (open) {
          if (!page || !page.isConnected) mountPage(panel);
          if (swapped?.el?.isConnected && isActiveNavItem(swapped.el)) {
            swapped.el.removeAttribute?.('aria-current');
            swapped.el.removeAttribute?.('data-active');
          }
        }
      } finally {
        observer?.takeRecords?.();
        syncing = false;
      }
    }

    const onNavClick = ev => {
      const target = ev?.target;
      if (!target || typeof target.closest !== 'function') return;
      const item = target.closest('.sand-settings-nav__item');
      if (item) {
        if (item === navButton || item.closest?.('[data-rokbot-about-nav]')) return;
        closePage();
        Promise.resolve().then(sync);
        return;
      }
      const row = target.closest('.rokbot-settings-nav-list__row');
      if (row) {
        if (row.getAttribute?.('data-rokbot-settings-row') === 'about') return;
        closePage();
        Promise.resolve().then(sync);
        return;
      }
      const groupBtn = target.closest('.rokbot-settings-nav-list__group');
      if (groupBtn) {
        const section = groupBtn.closest('.rokbot-settings-nav-list__section');
        const ownRow = section?.querySelector?.('[data-rokbot-settings-row="about"]');
        const firstRow = section?.querySelector?.('.rokbot-settings-nav-list__row');
        if (!ownRow || (firstRow && firstRow !== ownRow)) {
          closePage();
          Promise.resolve().then(sync);
        }
      }
    };
    doc.addEventListener?.('click', onNavClick, true);

    const isOwnMutation = m => {
      const target = m?.target;
      if (!target || typeof target.closest !== 'function') return false;
      return Boolean(
        target.closest('[data-rokbot-about-settings]')
        || target.closest('[data-rokbot-about-page]')
        || target.closest('[data-rokbot-about-nav]')
        || target.closest('[data-rokbot-plugins-page]')
        || target.closest('[data-rokbot-plugins-nav]')
        || target.closest('[data-rokbot-plugin-settings]')
        || target.closest('[data-rokbot-coding-entry]')
        || target.closest('[data-rokbot-coding-card]')
        || target.closest('.rokbot-settings-nav-host')
        || target.closest('[data-rokbot-proactive-page]')
        || target.closest('[data-rokbot-proactive-nav]')
        || target.closest('[data-rokbot-settings-pane]')
        || target.closest('[data-rokbot-suggestions-page]')
        || target.closest('[data-rokbot-suggestions-nav]')
      );
    };

    let syncRaf = 0;
    const scheduleSync = () => {
      if (destroyed) return;
      const raf = win?.requestAnimationFrame || globalThis.requestAnimationFrame;
      if (typeof raf !== 'function') {
        sync();
        return;
      }
      if (syncRaf) return;
      syncRaf = raf(() => {
        syncRaf = 0;
        if (!destroyed) sync();
      });
    };

    const MO = win?.MutationObserver || globalThis.MutationObserver;
    if (typeof MO === 'function' && doc.documentElement) {
      observer = new MO(mutations => {
        if (mutations.every(isOwnMutation)) return;
        scheduleSync();
      });
      observer.observe(doc.documentElement, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['aria-current', 'aria-selected', 'data-active', 'class'],
      });
    }
    sync();

    return {
      sync,
      openPage,
      closePage,
      setLocale(next) {
        if (typeof next !== 'string' || next === locale) return;
        locale = next;
        if (open && page) renderPageContent();
        sync();
      },
      destroy() {
        destroyed = true;
        if (syncRaf) {
          (win?.cancelAnimationFrame || globalThis.cancelAnimationFrame)?.(syncRaf);
          syncRaf = 0;
        }
        observer?.disconnect?.();
        doc.removeEventListener?.('click', onNavClick, true);
        closePage();
        removeInlineAbout();
        navButton?.remove?.();
        navButton = null;
      },
    };
  }

  return {
    ABOUT_LINKS,
    SUMMARY,
    DISCLAIMER,
    buildAboutContent,
    installAboutSettings,
  };
});
