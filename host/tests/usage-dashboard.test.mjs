import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import {
  bucketLabel, calendarWeeks, changeTone, defaultRangeFor, dimensionLabel, formatChange, formatCost, formatDuration, formatPercent, formatSpan,
  kindLabel, mountUsageDashboard, NONE, rowOutputTps, seriesOf, sortUsageRows, tokenParts, usageQuery,
} from '../server/public/usage-dashboard.js';

test('durations, percentages, changes and costs', () => {
  assert.equal(formatDuration(null, 'zh-CN'), null);
  assert.equal(formatDuration(850, 'zh-CN'), '850 毫秒');
  assert.equal(formatDuration(4249, 'zh-CN'), '4.2 秒');
  assert.equal(formatDuration(12_400, 'zh-CN'), '12 秒');
  assert.equal(formatDuration(65_000, 'zh-CN'), '1 分 05 秒');
  assert.equal(formatDuration(65_000, 'en'), '1m 5s');
  assert.equal(formatPercent(0.0342, 'zh-CN'), '3.4%');
  assert.equal(formatPercent(0.62, 'zh-CN'), '62%');
  assert.equal(formatPercent(0.0000001, 'zh-CN'), '<0.1%');
  assert.equal(formatPercent(null, 'zh-CN'), null);
  assert.deepEqual(formatChange(0.123, 'zh-CN'), { text: '+12%', direction: 'up' });
  assert.deepEqual(formatChange(-0.047, 'zh-CN'), { text: '−4.7%', direction: 'down' });
  assert.deepEqual(formatChange(0.0001, 'zh-CN'), { text: '0%', direction: 'flat' });
  assert.deepEqual(formatChange(25, 'zh-CN'), { text: '+999+%', direction: 'up' });
  assert.equal(formatChange(null), null);
  assert.equal(changeTone('avgDurationMs', 'up'), 'bad');
  assert.equal(changeTone('failureRate', 'down'), 'good');
  assert.equal(changeTone('total', 'up'), 'neutral');
  assert.equal(formatCost(12.345, 'CNY', 'zh-CN'), '¥12.35');
  assert.equal(formatCost(0.00421, 'USD', 'en'), '$0.0042');
  assert.equal(formatCost(3, null, 'en'), '3.00');
  assert.equal(formatCost(null, 'USD', 'en'), null);
});

test('names: scenes, missing values and statuses', () => {
  assert.equal(kindLabel('suggestions', 'zh-CN'), '输入建议');
  assert.equal(kindLabel('completion', 'zh-CN'), '输入补全');
  assert.equal(kindLabel('title', 'en'), 'Titles');
  assert.equal(kindLabel('custom-kind', 'zh-CN'), 'custom-kind');
  assert.equal(kindLabel(null, 'zh-CN'), '未记录');
  assert.equal(dimensionLabel('agent', { key: NONE, label: null }, 'zh-CN'), '未记录');
  assert.equal(dimensionLabel('agent', { key: 'a', label: '写作助手' }, 'zh-CN'), '写作助手');
  assert.equal(dimensionLabel('kind', { key: 'chat', label: 'chat' }, 'zh-CN'), '对话');
  assert.equal(dimensionLabel('status', { key: 'error' }, 'zh-CN'), '失败');
});

test('sorting keeps rows without a value last in either direction', () => {
  const rows = [{ key: 'a', label: 'b', total: 5, avgDurationMs: null }, { key: 'b', label: 'a', total: 9, avgDurationMs: 300 },
    { key: NONE, label: null, total: 7, avgDurationMs: 100 }];
  assert.deepEqual(sortUsageRows(rows).map(row => row.key), ['b', NONE, 'a']);
  assert.deepEqual(sortUsageRows(rows, 'avgDurationMs', 'asc').map(row => row.key), [NONE, 'b', 'a']);
  assert.deepEqual(sortUsageRows(rows, 'avgDurationMs', 'desc').map(row => row.key), ['b', NONE, 'a']);
  assert.deepEqual(sortUsageRows(rows, 'name', 'asc').map(row => row.key), ['b', 'a', NONE]);
});

test('query strings, labels, token parts, series and the calendar', () => {
  assert.equal(defaultRangeFor(), 'today');
  assert.equal(usageQuery(), 'range=today&offset=0&limit=20');
  assert.equal(usageQuery({ timeZone: 'Asia/Shanghai', range: 'custom', from: '2026-11-01', to: '2026-11-07', filters: { agent: 'a b', model: '' }, offset: 20 }),
    'timeZone=Asia%2FShanghai&range=custom&from=2026-11-01&to=2026-11-07&agent=a+b&offset=20&limit=20');
  assert.equal(usageQuery({ range: '7d', exportCsv: true }), 'range=7d&export=csv');
  assert.deepEqual(bucketLabel('2026-11-25T13', 'hour', 'zh-CN'), { axis: '13:00', title: '11月25日 13:00–14:00' });
  assert.deepEqual(bucketLabel('2026-11-25', 'day', 'zh-CN'), { axis: '11/25', title: '11月25日' });
  assert.deepEqual(bucketLabel('2026-03', 'month', 'zh-CN'), { axis: '3月', title: '2026年3月' });
  assert.equal(formatSpan('2025-12-30', '2026-01-02', 'zh-CN', '2026'), '2025年12月30日 – 1月2日');
  assert.equal(formatSpan('2026-11-25', '2026-11-25', 'en', '2026'), 'Nov 25');
  assert.deepEqual(tokenParts({ input: 100, cached: 60, output: 50, reasoning: 20 }).map(part => [part.key, part.value, part.share]),
    [['uncached', 40, 40 / 150], ['cached', 60, 60 / 150], ['output', 30, 30 / 150], ['reasoning', 20, 20 / 150]]);
  const series = seriesOf({ series: ['m1', 'm2'] });
  assert.deepEqual([series('m1'), series('m2'), series('m3')], [1, 2, 0]);
  const weeks = calendarWeeks(2026, 11); // 1 November 2026 is a Sunday
  assert.deepEqual(weeks[0], [null, null, null, null, null, null, '2026-11-01']);
  assert.equal(weeks.at(-1)[0], '2026-11-30');
  assert.ok(weeks.every(week => week.length === 7));
});

// Minimal DOM harness so mountUsageDashboard() can be exercised in Node without a browser.
class FakeElement {
  constructor(document, tag, namespace = null) {
    Object.assign(this, { ownerDocument: document, tagName: tag, namespaceURI: namespace, childNodes: [], parentNode: null, attributes: new Map(), listeners: new Map(), textValue: '', _width: 800 });
    this.style = { setProperty: (name, value) => { this.style[name] = value; } };
    this.dataset = new Proxy({}, {
      get: (_, key) => this.getAttribute(`data-${String(key).replace(/[A-Z]/g, c => `-${c.toLowerCase()}`)}`) ?? undefined,
      set: (_, key, value) => { this.setAttribute(`data-${String(key).replace(/[A-Z]/g, c => `-${c.toLowerCase()}`)}`, value); return true; },
    });
  }
  get isConnected() { return Boolean(this.parentNode); }
  get className() { return this.getAttribute('class') ?? ''; }
  set className(value) { this.setAttribute('class', value); }
  get classList() {
    const tokens = () => this.className.split(/\s+/).filter(Boolean);
    return {
      contains: name => tokens().includes(name),
      add: name => { const list = tokens(); if (!list.includes(name)) this.className = [...list, name].join(' '); },
      remove: name => { this.className = tokens().filter(item => item !== name).join(' '); },
      toggle: (name, force) => {
        const has = tokens().includes(name), next = force === undefined ? !has : Boolean(force);
        if (next && !has) this.classList.add(name);
        else if (!next && has) this.classList.remove(name);
        return next;
      },
    };
  }
  get textContent() { return this.textValue + this.childNodes.map(child => child.textContent).join(''); }
  set textContent(value) { this.childNodes = []; this.textValue = String(value); }
  get clientWidth() { return this._width; }
  get offsetWidth() { return 180; }
  setAttribute(name, value) { this.attributes.set(name, String(value)); }
  getAttribute(name) { return this.attributes.get(name) ?? null; }
  removeAttribute(name) { this.attributes.delete(name); }
  hasAttribute(name) { return this.attributes.has(name); }
  closest(selector) {
    let cur = this;
    while (cur) {
      if (typeof cur.matches === 'function' && cur.matches(selector)) return cur;
      cur = cur.parentNode;
    }
    return null;
  }
  getBoundingClientRect() {
    return { top: 40, left: 60, right: 180, bottom: 72, width: 120, height: 32 };
  }
  focus() {}
  append(...children) {
    for (const child of children) {
      if (child === null || child === undefined) continue;
      child.parentNode = this;
      this.childNodes.push(child);
    }
  }
  replaceChildren(...children) {
    for (const child of this.childNodes) child.parentNode = null;
    this.childNodes = [];
    this.textValue = '';
    this.append(...children);
  }
  replaceWith(node) {
    if (!this.parentNode) return;
    const index = this.parentNode.childNodes.indexOf(this);
    if (index >= 0) {
      node.parentNode = this.parentNode;
      this.parentNode.childNodes[index] = node;
      this.parentNode = null;
    }
  }
  remove() { if (this.parentNode) this.parentNode.childNodes = this.parentNode.childNodes.filter(child => child !== this); this.parentNode = null; }
  matches(selector) {
    return selector.split(',').some(part => {
      const trimmed = part.trim();
      const tagMatch = trimmed.match(/^([a-z][\w-]*)/i);
      const classes = [...trimmed.matchAll(/\.([\w-]+)/g)].map(match => match[1]);
      const attrs = [...trimmed.matchAll(/\[([\w-]+)(?:="([^"]*)")?\]/g)];
      if (tagMatch && this.tagName.toLowerCase() !== tagMatch[1].toLowerCase()) return false;
      if (classes.some(cls => !this.classList.contains(cls))) return false;
      if (attrs.some(([, name, value]) => value === undefined ? !this.hasAttribute(name) : this.getAttribute(name) !== value)) return false;
      return Boolean(tagMatch || classes.length || attrs.length);
    });
  }
  querySelectorAll(selector) {
    const parts = selector.trim().split(/\s+/);
    const search = (root, token) => root.childNodes.flatMap(child => child instanceof FakeElement ? [...(child.matches(token) ? [child] : []), ...search(child, token)] : []);
    let current = [this];
    for (const part of parts) current = current.flatMap(node => search(node, part));
    return current;
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
  addEventListener(type, listener) { this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]); }
  removeEventListener(type, listener) { this.listeners.set(type, (this.listeners.get(type) ?? []).filter(entry => entry !== listener)); }
  click() { for (const listener of this.listeners.get('click') ?? []) listener({ type: 'click', target: this, stopPropagation() {}, preventDefault() {} }); }
}
class FakeText { constructor(value) { this.textContent = String(value); } }
function fakeEnv(width = 800) {
  let resizeCallback = null;
  const window = {
    innerWidth: width, innerHeight: 900,
    ResizeObserver: class {
      constructor(cb) { resizeCallback = cb; }
      observe() {}
      disconnect() {}
    },
    addEventListener() {}, removeEventListener() {},
  };
  const document = {
    defaultView: window,
    createElement: tag => { const node = new FakeElement(document, tag); node._width = width; return node; },
    createElementNS: (ns, tag) => new FakeElement(document, tag, ns),
    createTextNode: value => new FakeText(value),
    addEventListener() {}, removeEventListener() {},
  };
  document.body = document.createElement('body');
  const root = document.createElement('div');
  document.body.append(root);
  return { root, triggerResize: nextWidth => { root.childNodes[0]._width = nextWidth; resizeCallback?.(); } };
}
function sampleReport(rangeId = 'today') {
  const isToday = rangeId === 'today';
  const buckets = isToday
    ? Array.from({ length: 24 }, (_, hour) => ({ start: `2026-12-02T${String(hour).padStart(2, '0')}`, requests: hour === 9 ? 12 : 0, total: hour === 9 ? 15000 : 0, input: hour === 9 ? 10000 : 0, output: hour === 9 ? 5000 : 0, cached: hour === 9 ? 6000 : 0, cacheWrite: 0, reasoning: hour === 9 ? 1000 : 0, failed: hour === 9 ? 1 : 0, avgDurationMs: 1200, cost: 0.42, models: hour === 9 ? [{ model: 'gpt-5', total: 15000 }] : [] }))
    : Array.from({ length: 7 }, (_, index) => ({ start: `2026-11-${26 + index}`, requests: 12, total: 15000, input: 10000, output: 5000, cached: 6000, cacheWrite: 0, reasoning: 1000, failed: 1, avgDurationMs: 1200, cost: 0.42, models: [{ model: 'gpt-5', total: 15000 }] }));
  return {
    version: 2, timeZone: 'Asia/Shanghai', today: '2026-12-02',
    range: isToday ? { id: 'today', from: '2026-12-02', to: '2026-12-02', days: 1, unit: 'hour' } : { id: '7d', from: '2026-11-26', to: '2026-12-02', days: 7, unit: 'day' },
    previous: isToday ? { from: '2026-12-01', to: '2026-12-01' } : { from: '2026-11-19', to: '2026-11-25' },
    filters: {}, priced: true, currency: 'USD',
    totals: { requests: 42, total: 15000, input: 10000, output: 5000, cached: 6000, cacheWrite: 0, reasoning: 1000, failed: 1, cancelled: 0, statusRecorded: 42, durationRecorded: 42, avgDurationMs: 1200, failureRate: 1 / 42, cacheHitRate: 0.6, cost: 0.42, costRecorded: 42 },
    previousTotals: { requests: 30, total: 12000, cost: 0.3, avgDurationMs: 1500, failureRate: 0.05 },
    changes: { requests: 0.4, total: 0.25, cost: 0.4, avgDurationMs: -0.2, failureRate: -0.5 },
    series: ['gpt-5'], buckets,
    dimensions: {
      model: [{ key: 'gpt-5', label: 'gpt-5', total: 15000, requests: 42, avgDurationMs: 1200, failureRate: 1 / 42, cost: 0.42, share: 1 }],
      provider: [], profile: [], kind: [], agent: [],
    },
    options: { model: [{ key: 'gpt-5', label: 'gpt-5', requests: 42 }], provider: [], profile: [], kind: [], agent: [], status: [] },
    recorded: {},
    requests: { total: 1, offset: 0, limit: 20, items: [{ at: '2026-12-02T01:00:00Z', agent: 'bot-1', kind: 'chat', model: 'gpt-5', total: 15000, input: 10000, output: 5000, cached: 6000, reasoning: 1000, durationMs: 1200, status: 'ok' }] },
  };
}

test('mountUsageDashboard opens on today with a Magpie-style totals hero and slim token mix', async () => {
  const { root, triggerResize } = fakeEnv(800);
  const queries = [];
  let resolveFirst;
  const firstPending = new Promise(resolve => { resolveFirst = resolve; });
  const dashboard = mountUsageDashboard(root, {
    locale: 'zh-CN',
    load: async query => {
      queries.push(query);
      if (queries.length === 1) await firstPending;
      return sampleReport(query.range);
    },
  });
  const view = root.querySelector('.rud');
  assert.equal(view.dataset.state, 'loading');
  assert.equal(queries[0].range, 'today');
  // Skeleton uses a hero bone instead of the deleted 6-card grid.
  assert.ok(view.querySelector('.rud-hero.rud-skeleton'));
  assert.equal(view.querySelector('.rud-cards'), null);
  assert.equal(view.querySelector('[role="radiogroup"] [data-range="today"]').getAttribute('aria-checked'), 'true');
  assert.equal(view.querySelector('[role="radiogroup"] [data-range="7d"]').getAttribute('aria-checked'), 'false');

  resolveFirst();
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(view.dataset.state, 'ready');
  const body = view.querySelector('.rud-body');
  assert.ok(body.classList.contains('rud-enter'));
  assert.equal(view.querySelector('.rud-cards'), null);
  // Hero covers requests primary + all five secondary metrics + range footer.
  const hero = view.querySelector('.rud-hero');
  assert.equal(hero.querySelector('.rud-hero-value').textContent, '42');
  assert.equal(hero.querySelector('.rud-hero-figure .rud-change').textContent, '+40%');
  assert.deepEqual(hero.querySelectorAll('.rud-hero-stat').map(node => node.getAttribute('data-stat')), ['total', 'cost', 'latency', 'failure', 'hit', 'throughput']);
  const rangeText = hero.querySelector('.rud-range').textContent;
  assert.match(rangeText, /今天/);
  assert.match(rangeText, /12月2日/);
  assert.match(rangeText, /Asia\/Shanghai/);
  // Trend is per-hour for today, and the slim mix band sits directly below it.
  assert.match(view.querySelector('.rud-trend .rud-block-title').textContent, /按小时/);
  const bodyChildren = body.childNodes.map(node => node.className);
  const trendIndex = bodyChildren.findIndex(cls => cls.includes('rud-trend'));
  const mixIndex = bodyChildren.findIndex(cls => cls.includes('rud-mix'));
  assert.equal(mixIndex, trendIndex + 1);
  assert.equal(view.querySelector('.rud-mix').classList.contains('rud-block'), false);
  assert.ok(view.querySelector('.rud-mix .rud-mix-bar[role="img"]'));
  assert.ok(view.querySelector('.rud-mix .rud-mix-legend'));

  // Clicking a breakdown row applies a filter chip above the hero.
  view.querySelector('.rud-table-row').click();
  await new Promise(resolve => setImmediate(resolve));
  const filteredChildren = view.querySelector('.rud-body').childNodes.map(node => node.className);
  assert.ok(filteredChildren.indexOf('rud-chips') >= 0 && filteredChildren.indexOf('rud-chips') < filteredChildren.indexOf('rud-hero'));

  // Switching to 7d updates the trend title to per-day.
  view.querySelector('[data-range="7d"]').click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(queries.at(-1).range, '7d');
  assert.match(view.querySelector('.rud-trend .rud-block-title').textContent, /按天/);

  // Narrow containers toggle rud-narrow.
  triggerResize(520);
  assert.equal(view.classList.contains('rud-narrow'), true);
  triggerResize(800);
  assert.equal(view.classList.contains('rud-narrow'), false);
  dashboard.destroy();
});

test('mountUsageDashboard opens Filter and Custom range popovers inside Base UI dialog popup and renders cache hit rate, throughput and latency metrics', async () => {
  const { root } = fakeEnv(800);
  const dialogPopup = root.ownerDocument.createElement('div');
  dialogPopup.setAttribute('data-component', 'base-dialog-popup');
  const mountNode = root.ownerDocument.createElement('div');
  dialogPopup.append(mountNode);
  root.append(dialogPopup);

  const report = sampleReport('today');
  report.totals.outputTokensPerSec = 125;
  report.totals.avgTtftMs = 1400;
  report.totals.p50DurationMs = 950;
  report.totals.p95DurationMs = 2400;
  report.dimensions.model[0].outputTokensPerSec = 125;
  report.dimensions.model[0].cacheHitRate = 0.6;
  report.requests.items[0].outputTokensPerSec = 150;
  report.requests.items[0].cacheHitRate = 0.6;

  assert.equal(rowOutputTps({ status: 'ok', output: 200, durationMs: 4000, generationMs: 1000 }), 200);
  assert.equal(rowOutputTps({ status: 'cancelled', output: 200, durationMs: 4000, generationMs: 1000 }), null);
  assert.equal(rowOutputTps({ status: 'error', output: 0, durationMs: 4000 }), null);

  const queries = [];
  const dashboard = mountUsageDashboard(mountNode, {
    locale: 'zh-CN',
    load: async query => { queries.push(query); return report; },
  });
  await new Promise(resolve => setImmediate(resolve));

  const filterBtn = mountNode.querySelector('.rud-actions .rud-button');
  filterBtn.click();
  const menuInsideDialog = dialogPopup.querySelector('.rud-menu');
  assert.ok(menuInsideDialog, 'filter popover must mount inside base-dialog-popup');
  assert.equal(root.ownerDocument.body.querySelector('.rud-menu'), menuInsideDialog, 'only one menu rendered inside popup');

  const customBtn = mountNode.querySelector('[data-range="custom"]');
  customBtn.click();
  const pickerInsideDialog = dialogPopup.querySelector('.rud-picker');
  assert.ok(pickerInsideDialog, 'custom date picker must mount inside base-dialog-popup');

  assert.match(mountNode.querySelector('.rud-hero').textContent, /tok\/s/);
  assert.match(mountNode.querySelector('.rud-hero').textContent, /首字 1\.4 秒/);
  assert.match(mountNode.querySelector('.rud-hero').textContent, /P50/);
  assert.match(mountNode.querySelector('.rud-table-row').textContent, /60%|125/);
  assert.match(mountNode.querySelectorAll('.rud-req')[1].textContent, /150 tok\/s/);
  dashboard.destroy();
});

test('usage-dashboard.css defines roomier padding, hero tokens and dark theme selectors', async () => {
  const css = await readFile(new URL('../server/public/usage-dashboard.css', import.meta.url), 'utf8');
  assert.match(css, /--rud-gap:\s*16px/);
  assert.match(css, /--rud-hero-value:\s*42px/);
  assert.match(css, /\.rud-block\s*\{[^}]*gap:\s*16px;[^}]*padding:\s*22px 24px 24px;/);
  assert.match(css, /\.rud-table-row\s*\{[^}]*min-height:\s*46px;/);
  assert.match(css, /\.rud-mix-bar\s*\{[^}]*height:\s*14px;/);
  assert.match(css, /\.rud-breakdown-body\s*\{[^}]*gap:\s*20px 28px;/);
  assert.match(css, /@container \(max-width: 640px\)/);
  assert.match(css, /:root\[data-theme="dark"\][^}]*:root\[data-theme="cursor-dark"\][^}]*\.theme-dark/);
  assert.doesNotMatch(css, /url\(|@import|https?:/);
});

test('mountUsageDashboard renders admin scope switcher and user dimension only when multi-user admin allows it', async () => {
  const { root } = fakeEnv(800);
  const queries = [];
  const report = {
    ...sampleReport('today'),
    scope: 'self',
    canViewAllUsers: true,
    multiUser: true,
    currentUserId: 'default',
    dimensions: {
      ...sampleReport('today').dimensions,
      user: [{ key: 'default', label: 'admin', total: 15000, requests: 42, avgDurationMs: 1200, failureRate: 0, cost: 0.42, share: 1 }],
    },
    options: {
      ...sampleReport('today').options,
      user: [{ key: 'default', label: 'admin', requests: 42 }],
    },
  };
  const dashboard = mountUsageDashboard(root, {
    locale: 'zh-CN',
    load: async query => { queries.push(query); return { ...report, scope: query.scope ?? 'self' }; },
  });
  await new Promise(resolve => setImmediate(resolve));

  const scopeGroup = root.querySelector('.rud-scope');
  assert.ok(scopeGroup, 'admin scope switcher must render when canViewAllUsers=true');
  assert.equal(scopeGroup.querySelector('[data-scope="self"]').getAttribute('aria-checked'), 'true');
  assert.equal(scopeGroup.querySelector('[data-scope="all"]').getAttribute('aria-checked'), 'false');
  assert.equal(root.querySelector('[data-dim="user"]'), null, 'user dimension tab stays hidden while scope=self');

  scopeGroup.querySelector('[data-scope="all"]').click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(queries.at(-1).scope, 'all');
  assert.equal(root.querySelector('[data-scope="all"]').getAttribute('aria-checked'), 'true');
  assert.ok(root.querySelector('[data-dim="user"]'), 'user dimension tab renders when scope=all in multi-user mode');
  dashboard.destroy();

  // Single-user / member view hides scope switcher and user dimension tab
  const { root: rootSingle } = fakeEnv(800);
  const singleReport = { ...sampleReport('today'), scope: 'self', canViewAllUsers: false, multiUser: false };
  const singleDash = mountUsageDashboard(rootSingle, {
    locale: 'zh-CN',
    load: async () => singleReport,
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(rootSingle.querySelector('.rud-scope'), null);
  assert.equal(rootSingle.querySelector('[data-dim="user"]'), null);
  singleDash.destroy();
});
