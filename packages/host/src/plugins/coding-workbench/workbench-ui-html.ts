import { WORKBENCH_CSS } from './ui/styles.js';
import { WORKBENCH_BODY, LAYOUT_JS } from './ui/layout.js';
import { RUNTIME_JS } from './ui/runtime.js';
import { RENDER_JS } from './ui/render.js';
import { THREAD_SYNC_JS } from './ui/thread-sync.js';
import { DIALOGS_JS } from './ui/dialogs.js';
import { THREAD_ACTIONS_JS } from './ui/thread-actions.js';
import { COMPOSER_JS } from './ui/composer.js';
import { DIFF_ACTIONS_JS } from './ui/diff-actions.js';
import { TERMINAL_JS } from './ui/terminal.js';

// These fragments run in a single browser closure, in registration order.
const WORKBENCH_JS = [
  RUNTIME_JS,
  RENDER_JS,
  THREAD_SYNC_JS,
  DIALOGS_JS,
  THREAD_ACTIONS_JS,
  COMPOSER_JS,
  DIFF_ACTIONS_JS,
  TERMINAL_JS,
  LAYOUT_JS,
].join('');

/**
 * Self-contained, zero-CDN, responsive T3 Code-style Web UI for RokBot Coding Workbench.
 * Works identically on loopback (`/`), behind Host reverse proxy (`/plugins/coding-workbench/`),
 * inside Desktop/Web iframes, and inside iOS/Android WebViews.
 */
export function buildWorkbenchUiHtml(opts?: {
  initialThreadId?: string;
  defaultLang?: 'zh' | 'en';
}): string {
  const initThread = JSON.stringify(opts?.initialThreadId ?? '');
  const defLang = JSON.stringify(opts?.defaultLang === 'en' ? 'en' : 'zh');
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,viewport-fit=cover" />
<title>RokBot Coding Workbench</title>
<style>${WORKBENCH_CSS}</style>
</head>
<body>${WORKBENCH_BODY}
<script>
(function(){
  const INITIAL_THREAD_ID = ${initThread};
  const DEFAULT_LANG = ${defLang};${WORKBENCH_JS}
  applyI18n();
  if (INITIAL_PROMPT) $('promptInput').value = INITIAL_PROMPT;
  void refreshSnapshot();
  startSse();
})();
</script>
</body>
</html>`;
}
