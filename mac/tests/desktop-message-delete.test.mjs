import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const repoRoot = path.resolve(import.meta.dirname, '../..');
const msgDel = require(path.join(repoRoot, 'mac/clients/desktop/message-delete.cjs'));

test('Desktop message-delete pure helpers resolve row keys, text matches, and bilingual confirmation', () => {
  const normalized = msgDel.normalizeMessages([
    { id: 'entry-1', kind: 'message', role: 'user', text: 'First hello message', timestampMs: 1000 },
    { id: 'entry-2', kind: 'send-message', role: 'assistant', text: 'Second assistant reply here', timestampMs: 2000 },
    { id: 'null', role: 'user', text: 'skip' },
    null,
  ]);
  assert.equal(normalized.length, 2);
  assert.equal(normalized[1].id, 'entry-2');

  assert.equal(msgDel.resolveMessageIdFromRow({ rowKey: 'entry-2', text: '' }, normalized)?.id, 'entry-2');
  assert.equal(msgDel.resolveMessageIdFromRow({ rowKey: 'send-message:entry-2', text: '' }, normalized)?.id, 'entry-2');
  assert.equal(msgDel.resolveMessageIdFromRow({ rowKey: 'virt-99', text: 'First hello message' }, normalized)?.id, 'entry-1');

  const zhSingle = msgDel.formatDeleteConfirmText({ count: 1, preview: '测试文本', isZh: true });
  assert.equal(zhSingle.title, '删除这条消息？');
  assert.ok(zhSingle.body.includes('测试文本'));
  const enMulti = msgDel.formatDeleteConfirmText({ count: 3, isZh: false });
  assert.equal(enMulti.title, 'Delete 3 selected messages?');
  assert.equal(enMulti.confirm, 'Delete (3)');
});

test('Desktop main.mjs, preload.cjs, and message-delete-loader.cjs wire message deletion cleanly', () => {
  const mainSrc = fs.readFileSync(path.join(repoRoot, 'mac/clients/desktop/main.mjs'), 'utf8');
  const preloadSrc = fs.readFileSync(path.join(repoRoot, 'mac/clients/desktop/preload.cjs'), 'utf8');
  const loaderSrc = fs.readFileSync(path.join(repoRoot, 'mac/clients/desktop/message-delete-loader.cjs'), 'utf8');
  assert.ok(mainSrc.includes("'rokbot-local:list-messages'"));
  assert.ok(mainSrc.includes("'rokbot-local:delete-messages'"));
  assert.ok(mainSrc.includes("'/local/messages/list'"));
  assert.ok(mainSrc.includes("'/local/messages/delete'"));
  assert.ok(preloadSrc.includes("require('./message-delete-loader.cjs')"));
  assert.ok(preloadSrc.includes('listMessages:'));
  assert.ok(preloadSrc.includes('deleteMessages:'));
  assert.ok(loaderSrc.includes("require('./message-delete.cjs')"));
  assert.ok(loaderSrc.includes("ipcRenderer.invoke('rokbot-local:delete-messages'"));
});
