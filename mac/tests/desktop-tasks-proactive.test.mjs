import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const tasksProactive = require('../clients/desktop/tasks-proactive.cjs');
const settingsNav = require('../clients/desktop/settings-nav.cjs');

test('tasks-proactive.cjs pure helpers format durations, personas, statuses, and progress chips', () => {
  assert.equal(tasksProactive.formatDuration(45_000, true), '45秒');
  assert.equal(tasksProactive.formatDuration(125_000, false), '2m 5s');

  assert.equal(tasksProactive.archetypeMeta('companion', true).label, '温暖伙伴');
  assert.equal(tasksProactive.archetypeMeta('researcher', false).label, 'Research Analyst');
  assert.equal(tasksProactive.statusLabel('for_review', true), '待确认');

  const chip = tasksProactive.formatProgressChip({ summary: '调研竞品', phase: 'working', done: 2, total: 4 }, true);
  assert.equal(chip.text, '2/4 · 调研竞品');
  assert.equal(chip.phase, 'working');
  assert.equal(tasksProactive.formatProgressChip(null, true), null);
});

test('tasks-proactive.cjs runs cleanly in a pure browser context without Node globals', () => {
  const code = fs.readFileSync(path.join(ROOT, 'mac/clients/desktop/tasks-proactive.cjs'), 'utf8');
  const sandbox = { globalThis: {} };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(code, sandbox);
  assert.equal(typeof sandbox.RokBotTasksProactive?.installTasksProactive, 'function');
  assert.equal(sandbox.RokBotTasksProactive.formatDuration(10_000, false), '10s');
});

test('settings-nav.cjs groups proactive-interaction under notifications', () => {
  assert.equal(settingsNav.groupOf('proactive-interaction'), 'notifications');
  const grouped = settingsNav.catalog([
    { key: 'general', text: 'General' },
    { key: 'notifications', text: 'Notifications' },
    { key: 'proactive-interaction', text: '主动互动' },
  ]);
  const notifGroup = grouped.find((g) => g.group === 'notifications');
  assert.ok(notifGroup);
  assert.deepEqual(notifGroup.rows, ['notifications', 'proactive-interaction']);
});

test('Desktop preload, main.mjs, Web patcher, and Web bridge wire tasks-proactive cleanly', () => {
  const preload = fs.readFileSync(path.join(ROOT, 'mac/clients/desktop/preload.cjs'), 'utf8');
  const main = fs.readFileSync(path.join(ROOT, 'mac/clients/desktop/main.mjs'), 'utf8');
  const patch = fs.readFileSync(path.join(ROOT, 'web/patchers/patch.mjs'), 'utf8');
  const bridge = fs.readFileSync(path.join(ROOT, 'web/client/bridge.js'), 'utf8');
  const routes = fs.readFileSync(path.join(ROOT, 'host/server/web-routes.mjs'), 'utf8');

  assert.ok(preload.includes("require('./tasks-proactive-loader.cjs')"));
  assert.ok(preload.includes('tasksOverview:'));
  assert.ok(preload.includes('proactiveTrigger:'));
  assert.ok(main.includes("ipcMain.handle('rokbot-local:tasks-overview'"));
  assert.ok(main.includes("ipcMain.handle('rokbot-local:proactive-trigger'"));
  assert.ok(main.includes("'rokbot-local:task-progress'"));
  assert.ok(patch.includes("'tasks-proactive.cjs'"));
  assert.ok(bridge.includes("import './desktop/tasks-proactive.js'"));
  assert.ok(bridge.includes('RokBotTasksProactive?.installTasksProactive'));
  assert.ok(routes.includes('tasks(') && routes.includes('proactive('));
});
