// Runtime UI chrome text normalizer for the desktop (macOS, Windows, Linux) and Web clients.
// Rewrites upstream "Grok Bot" / "GrokBot" UI copy to "RokBot" while strictly preserving
// migration wizard wording, real user data/messages, code blocks, editable inputs, and
// protocol/model identifiers.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module && module.exports) module.exports = api;
  if (root && typeof root === 'object') root.RokBotBrandText = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const COMBINED_BRAND_RE = /\bGrok\s*Build(?:-\s*|\s+)(?:and|&|和|与|ve|et|y|e|und|og|och|en|ja|a|i|in|da|và|va|na)\s+(?:de\s+|da\s+)?SpaceX(?:SI|AI)?\b/giu;
  const BRAND_RE = /\bGrok\s*(?:Bot|Build)\b/g;
  const SPACEX_RE = /\bSpaceX(?:SI|AI)?\b/g;
  const CURSOR_BRAND_RE = /\bCursor(?=(?:'s|’s|\s+(?:account|needs|couldn't|couldn’t|deletes|joined|reached|stops|team|checks|keeps|asked|can no longer|in Slack|to see|first|App|Bot|Pro|Business|Enterprise)\b)|(?:\s*[\u4e00-\u9fff]))/g;
  const PRESERVE_PHRASE_RE = /(?:从\s*Grok\s*Bot\s*迁移|Migrate from Grok\s*Bot|Grok\s*Bot\s*(?:数据目录|聊天记录|账号|云端|数据|Local|data folder|Bots)|让\s*Grok\s*Bot\s*导出|发给\s*Grok\s*Bot|so Grok\s*Bot exports|your Grok\s*Bot|Application Support[\\/]Grok\s*Bot|%APPDATA%[\\/]Grok\s*Bot|\.config[\\/]Grok\s*Bot|Grok\s*Bot\.(?:app|exe))/i;
  const SKIP_TAG_NAMES = new Set([
    'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEXTAREA', 'INPUT', 'SELECT', 'OPTION', 'PRE', 'CODE', 'KBD', 'SAMP', 'SVG',
  ]);
  const SKIP_SELECTOR = [
    '[data-rokbot-preserve-brand]',
    '[data-rokbot-migrate-settings]',
    '#migrate-root',
    '.sand-message',
    '.sand-message-list',
    '.sand-transcript',
    '.sand-chat-messages',
    '[data-message-id]',
    '[data-entry-id]',
    '.sand-markdown',
    '.markdown',
    'article',
    'pre',
    'code',
    'textarea',
    'input',
    '[contenteditable]',
    '[role="textbox"]',
  ].join(', ');
  const ATTR_NAMES = ['aria-label', 'title', 'placeholder'];

  function testRe(re, text) {
    re.lastIndex = 0;
    const hit = re.test(text);
    re.lastIndex = 0;
    return hit;
  }

  function hasBrandText(text) {
    return (
      testRe(COMBINED_BRAND_RE, text) ||
      testRe(BRAND_RE, text) ||
      testRe(SPACEX_RE, text) ||
      testRe(CURSOR_BRAND_RE, text)
    );
  }

  function rebrandUiText(text) {
    if (typeof text !== 'string' || !hasBrandText(text)) return text;
    if (PRESERVE_PHRASE_RE.test(text)) return text;
    return text
      .replace(COMBINED_BRAND_RE, 'RokBot')
      .replace(BRAND_RE, 'RokBot')
      .replace(SPACEX_RE, 'RokBot')
      .replace(CURSOR_BRAND_RE, 'RokBot');
  }

  function shouldSkipElement(el) {
    if (!el || typeof el !== 'object') return true;
    const tag = typeof el.tagName === 'string' ? el.tagName.toUpperCase() : '';
    if (tag && SKIP_TAG_NAMES.has(tag)) return true;
    if (el.isContentEditable === true) return true;
    if (typeof el.getAttribute === 'function') {
      const ce = el.getAttribute('contenteditable');
      if (ce !== null && ce !== undefined && String(ce).toLowerCase() !== 'false') return true;
      const role = el.getAttribute('role');
      if (typeof role === 'string' && role.toLowerCase() === 'textbox') return true;
      if (el.getAttribute('data-rokbot-preserve-brand') !== null && el.getAttribute('data-rokbot-preserve-brand') !== undefined) return true;
    }
    if (typeof el.closest === 'function') {
      try {
        if (el.closest(SKIP_SELECTOR)) return true;
      } catch {
        // Ignore selector errors on partial DOM stubs.
      }
    }
    let cur = el;
    while (cur && typeof cur === 'object') {
      const cTag = typeof cur.tagName === 'string' ? cur.tagName.toUpperCase() : '';
      if (cTag && SKIP_TAG_NAMES.has(cTag)) return true;
      if (cur.isContentEditable === true) return true;
      if (typeof cur.getAttribute === 'function') {
        if (cur.getAttribute('data-rokbot-preserve-brand') !== null && cur.getAttribute('data-rokbot-preserve-brand') !== undefined) return true;
        if (cur.getAttribute('data-rokbot-migrate-settings') !== null && cur.getAttribute('data-rokbot-migrate-settings') !== undefined) return true;
        if (cur.getAttribute('id') === 'migrate-root') return true;
      }
      if (cur.id === 'migrate-root') return true;
      cur = cur.parentElement || cur.parentNode || null;
    }
    return false;
  }

  function rebrandElementAttributes(el) {
    if (!el || typeof el.getAttribute !== 'function' || typeof el.setAttribute !== 'function') return 0;
    let count = 0;
    for (const attr of ATTR_NAMES) {
      const val = el.getAttribute(attr);
      if (typeof val !== 'string' || !val) continue;
      const next = rebrandUiText(val);
      if (next !== val) {
        el.setAttribute(attr, next);
        count++;
      }
    }
    return count;
  }

  function rebrandSubtree(root) {
    if (!root || typeof root !== 'object') return 0;
    let count = 0;
    const visit = node => {
      if (!node || typeof node !== 'object') return;
      if (node.nodeType === 3) {
        const parent = node.parentElement || node.parentNode || null;
        if (!parent || !shouldSkipElement(parent)) {
          const val = node.nodeValue;
          const next = rebrandUiText(val);
          if (next !== val) {
            node.nodeValue = next;
            count++;
          }
        }
        return;
      }
      if (node.nodeType === 1 || node.tagName) {
        if (shouldSkipElement(node)) return;
        count += rebrandElementAttributes(node);
      }
      const children = node.childNodes;
      if (children && typeof children.length === 'number') {
        for (let i = 0; i < children.length; i++) visit(children[i]);
      }
    };
    visit(root);
    return count;
  }

  function rebrandDocumentTitle(doc) {
    if (!doc || typeof doc.title !== 'string') return false;
    const next = rebrandUiText(doc.title);
    if (next !== doc.title) {
      doc.title = next;
      return true;
    }
    return false;
  }

  function installBrandTextRebrand({ document: doc, MutationObserver: MO = globalThis.MutationObserver } = {}) {
    if (!doc || !doc.documentElement) return { sync: () => 0, disconnect: () => {} };
    if (doc.getElementById?.('migrate-root')) return { sync: () => 0, disconnect: () => {} };

    let syncing = false;
    let observer = null;
    let flushRaf = 0;
    let disconnected = false;
    const pendingTargets = new Set();

    const shouldSkipNodeQuick = node => {
      if (!node || typeof node !== 'object') return true;
      if (node.nodeType === 3) {
        const parent = node.parentElement || node.parentNode || null;
        return Boolean(parent && shouldSkipElement(parent));
      }
      return shouldSkipElement(node);
    };

    const sync = targets => {
      if (syncing || disconnected) return 0;
      syncing = true;
      let total = 0;
      try {
        if (rebrandDocumentTitle(doc)) total++;
        const list = Array.isArray(targets) && targets.length ? targets : [doc.documentElement];
        for (const target of list) {
          if (!target) continue;
          if (target.nodeType === 3) {
            const parent = target.parentElement || target.parentNode || null;
            if (!parent || !shouldSkipElement(parent)) {
              const next = rebrandUiText(target.nodeValue);
              if (next !== target.nodeValue) {
                target.nodeValue = next;
                total++;
              }
            }
          } else {
            total += rebrandSubtree(target);
          }
        }
      } finally {
        observer?.takeRecords?.();
        syncing = false;
      }
      return total;
    };

    const flushPending = () => {
      flushRaf = 0;
      if (disconnected || pendingTargets.size === 0) {
        pendingTargets.clear();
        return;
      }
      const list = [...pendingTargets];
      pendingTargets.clear();
      sync(list);
    };

    if (typeof MO === 'function') {
      observer = new MO(mutations => {
        if (syncing || disconnected) return;
        const targets = [];
        for (const m of mutations || []) {
          if (m.type === 'characterData' || m.type === 'attributes') {
            if (m.target && !shouldSkipNodeQuick(m.target)) targets.push(m.target);
          } else if (m.addedNodes && m.addedNodes.length) {
            for (let i = 0; i < m.addedNodes.length; i++) {
              const added = m.addedNodes[i];
              if (added && !shouldSkipNodeQuick(added)) targets.push(added);
            }
          } else if (m.target && !shouldSkipNodeQuick(m.target)) {
            targets.push(m.target);
          }
        }
        if (!targets.length) return;
        const raf = globalThis.requestAnimationFrame;
        if (typeof raf !== 'function') {
          sync(targets);
          return;
        }
        for (const t of targets) pendingTargets.add(t);
        if (!flushRaf) flushRaf = raf(flushPending);
      });
      observer.observe(doc.documentElement, {
        childList: true,
        subtree: true,
        characterData: true,
        attributes: true,
        attributeFilter: ATTR_NAMES,
      });
    }

    sync([doc.documentElement]);
    return {
      sync,
      disconnect: () => {
        disconnected = true;
        if (flushRaf) {
          globalThis.cancelAnimationFrame?.(flushRaf);
          flushRaf = 0;
        }
        pendingTargets.clear();
        observer?.disconnect?.();
      },
    };
  }

  return {
    rebrandUiText,
    shouldSkipElement,
    rebrandSubtree,
    rebrandDocumentTitle,
    installBrandTextRebrand,
  };
});
