// Web ships the 1.7.0 desktop recipes (web/patchers/patch.mjs -> applyReleaseRecipes) and the Host
// migration wizard: their 「完成」 / submit paths never end in a silent no-op.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = rel => fs.readFileSync(path.join(REPO, rel), 'utf8');

test('web: connection / account dialogs submit on click even after an IME composition, and always show an error', () => {
  assert.match(read('web/patchers/patch.mjs'), /applyReleaseRecipes\(unpacked, recipes\)/, 'web uses the desktop recipes');
  const account = read('windows/tools/desktop-recipes/extensions/account-section.js');
  assert.doesNotMatch(account, /if \(composing\.current \|\| submitting\.current/);
  assert.doesNotMatch(account, /isComposing \|\| composing\.current/);
  assert.match(account, /throw new Error\(result\??\.error \|\| \w+Text\('连接失败/);
  assert.match(account, /setError\(failure\?\.message \|\| \w+Text\('操作失败，请重试。'/);
  assert.match(account, /onClick: \(\) => setOpen\(false\), variant: 'primary', children: \w+Text\('完成', 'Done'\)/, '完成 closes the dialog');
});

test('web: general-pane and bridge expose force-apply pending model reload UI and API', () => {
  const pane = read('windows/tools/desktop-recipes/extensions/general-pane.js');
  const bridge = read('web/client/bridge.js');
  assert.match(bridge, /forceReloadModel:\s*payload => modelBridge\.forceReloadModel\(payload\)/);
  assert.match(pane, /立即强制应用/);
  assert.match(pane, /Force apply now/);
  assert.match(pane, /这会中断当前正在运行的任务并重启 Host，被中断的会话会自动恢复。确定立即应用吗？/);
  assert.match(pane, /已保存。当前有 \$\{running\} 个会话在运行，空闲后自动应用。/);
});

test('web: the migration wizard shows the import report (and 完成) before refreshing the list', () => {
  const wizard = read('host/server/public/migrate-wizard.js');
  assert.equal(wizard, read('mac/clients/desktop/migrate-wizard.js'));
  const at = wizard.indexOf("const report = await adapter.import(preview.id, selection);");
  const report = wizard.indexOf("[button('完成', { primary: true, onClick: closeModal })]", at);
  const refresh = wizard.indexOf('try { await refresh(); } catch (error) { toast(', at);
  assert.ok(at > 0 && report > at && refresh > report, 'report first, refresh failure reported separately');
});
