import { VNC_EMBED_STYLE } from './style.js';
import { BOOTSTRAP_JS } from './bootstrap.js';
import { VIEWPORT_JS } from './viewport.js';
import { CONNECTION_STATE_JS, MESSAGING_JS } from './messaging.js';
import { CLIPBOARD_SYNC_JS, CLIPBOARD_COMMANDS_JS, CLIPBOARD_OBSERVER_JS } from './clipboard.js';
import { KEYBOARD_JS, TEXT_AND_POINTER_JS } from './input.js';
import { GESTURES_JS } from './gestures.js';
import { COMMANDS_JS } from './commands.js';
import { LIFECYCLE_JS } from './lifecycle.js';

// The fragments share one browser scope. Each starts with a newline, and
// joining them adds the blank lines between sections of the original script.
const body = [
  BOOTSTRAP_JS,
  VIEWPORT_JS,
  CONNECTION_STATE_JS,
  CLIPBOARD_SYNC_JS,
  MESSAGING_JS,
  KEYBOARD_JS,
  CLIPBOARD_COMMANDS_JS,
  TEXT_AND_POINTER_JS,
  CLIPBOARD_OBSERVER_JS,
  GESTURES_JS,
  COMMANDS_JS,
  LIFECYCLE_JS,
].join('\n');

const payload = `${VNC_EMBED_STYLE}
<script id="rokbot-vnc-embed-bridge">
(function () {${body}
})();
</script>`;

export function injectVncEmbedBridge(html: string): string {
  if (/<\/head>/i.test(html)) {
    return html.replace(/<\/head>/i, (match) => `${payload}\n${match}`);
  }
  return `${payload}\n${html}`;
}
