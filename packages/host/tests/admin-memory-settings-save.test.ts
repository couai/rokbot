import { describe, expect, it } from 'vitest';
import { ADMIN_UI_CAP_WEBHOOKS_MEMORY_JS } from '../src/server/admin-ui/capabilities/webhooks-memory.js';

/**
 * Regression: the Memory settings "Save Config" button used to set `state.memorySaving = true`
 * and call `render()` BEFORE reading the form. `render()` rebuilds the whole admin page from
 * `state.memoryData` (the previously saved config), so the freshly toggled checkboxes / edited
 * numbers were wiped and `readMemoryFormPayload()` sent the old values back — users saw their
 * changes snap back to the two default-checked switches and couldn't save the rest.
 */
describe('admin memory settings save handler', () => {
  it('reads the form payload before any re-render happens', () => {
    const js = ADMIN_UI_CAP_WEBHOOKS_MEMORY_JS;
    const start = js.indexOf("getElementById('memSaveBtn')");
    expect(start).toBeGreaterThan(-1);
    const end = js.indexOf("getElementById('memTestProviderBtn')");
    expect(end).toBeGreaterThan(start);
    const saveHandler = js.slice(start, end);

    const readAt = saveHandler.indexOf('readMemoryFormPayload()');
    const busyAt = saveHandler.indexOf('state.memorySaving = true');
    expect(readAt).toBeGreaterThan(-1);
    expect(busyAt).toBeGreaterThan(-1);
    expect(readAt).toBeLessThan(busyAt);
  });

  it('sends every memory policy switch in the save payload', () => {
    const js = ADMIN_UI_CAP_WEBHOOKS_MEMORY_JS;
    const start = js.indexOf('function readMemoryFormPayload()');
    expect(start).toBeGreaterThan(-1);
    const payloadFn = js.slice(start, start + 2500);
    for (const field of [
      'writeGuardEnabled',
      'enabled',
      'fallbackToChatModel',
      'preCompactionFlush',
      'autoDreamEnabled',
      'extractFromCron',
      'extractFromGroupChat',
    ]) {
      expect(payloadFn).toContain(field + ':');
    }
  });
});
