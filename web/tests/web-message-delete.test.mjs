import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const repoRoot = path.resolve(import.meta.dirname, '../..');

test('Web bridge.js, layout.js, and patch.mjs wire shared message-delete.cjs for Web & mobile web', () => {
  const patchSrc = fs.readFileSync(path.join(repoRoot, 'web/patchers/patch.mjs'), 'utf8');
  const bridgeSrc = fs.readFileSync(path.join(repoRoot, 'web/client/bridge.js'), 'utf8');
  const layoutSrc = fs.readFileSync(path.join(repoRoot, 'web/client/layout.js'), 'utf8');

  assert.ok(patchSrc.includes("'message-delete.cjs'"), 'patch.mjs must package message-delete.cjs into client/desktop/');
  assert.ok(!patchSrc.includes("'conversation-delete.cjs'"), 'old conversation-delete.cjs must be absent');
  assert.ok(bridgeSrc.includes("import './desktop/message-delete.js';"));
  assert.ok(bridgeSrc.includes('RokBotMessageDelete?.installMessageDelete'));
  assert.ok(bridgeSrc.includes("'/local/messages/list'"));
  assert.ok(bridgeSrc.includes("'/local/messages/delete'"));
  assert.ok(bridgeSrc.includes('messageDeleteController?.handleBack'));
  assert.ok(layoutSrc.includes('__rokbotMessageDeleteBack'));
  assert.ok(layoutSrc.includes('rokbot-msg-selecting'));
});
