// The composer assist in a real browser (headless Chromium): the strip is not generated while a
// turn runs, is generated once after it, again when a reply quote is added, and inline completion
// is not requested for a /command or during IME composition.
// Opt-in: ROKBOT_TEST_PLAYWRIGHT_CORE=/path/to/node_modules/playwright-core [ROKBOT_TEST_CHROMIUM=/path/to/chrome] node --test web/tests/composer-suggest-scenes.browser.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const PW = process.env.ROKBOT_TEST_PLAYWRIGHT_CORE;

const PAGE = `<!doctype html><html lang="zh-CN"><body>
<div class="sand-agents-sidebar"><div class="sand-agent-item" data-agent-id="rokbot" aria-current="page">RokBot</div></div>
<div class="sand-virtual-transcript">
  <div data-entry-id="u1" data-role="user">跑一下 e2e</div>
  <div data-entry-id="a1" data-role="assistant">e2e 挂了 2 个：upload.spec 和 lint。</div>
</div>
<div id="composer"><form class="sand-prompt-form"><div contenteditable="true" id="input"></div>
<button type="submit" aria-label="Send">send</button></form></div>
</body></html>`;

function installScript() {
  window.requests = [];
  window.RokBotComposerAssist.installComposerSuggestions({
    installSettings: false,
    getViewingAgentId: () => 'rokbot',
    request: async (path, body) => {
      window.requests.push({ path, body: body ? JSON.parse(JSON.stringify(body)) : null });
      if (path === '/local/suggestions/settings') return { enabled: true, aiEnabled: true, completionEnabled: true, quickPhrases: [{ id: 'p1', text: '继续' }] };
      if (path === '/local/suggestions') {
        return { source: 'model', enabled: true, aiEnabled: true, agentId: body.agentId, requestId: body.requestId,
          quickPhrases: [{ id: 'p1', text: '继续' }], aiSuggestions: [`建议${window.requests.length}`] };
      }
      if (path === '/local/suggestions/complete') return { enabled: true, completion: '', source: 'model' };
      return {};
    },
  });
}

test('composer assist in a browser: idle-only generation, quote trigger, completion gates', { skip: !PW && 'set ROKBOT_TEST_PLAYWRIGHT_CORE' }, async t => {
  const { chromium } = createRequire(import.meta.url)(PW);
  // ROKBOT_TEST_CHROMIUM: a Chromium / headless shell binary when the bundled revision is not installed.
  const browser = await chromium.launch(process.env.ROKBOT_TEST_CHROMIUM ? { executablePath: process.env.ROKBOT_TEST_CHROMIUM } : {});
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent(PAGE);
  await page.addScriptTag({ content: fs.readFileSync(path.join(REPO, 'mac/clients/desktop/composer-assist.cjs'), 'utf8') });
  await page.evaluate(installScript);
  const generations = () => page.evaluate(() => window.requests.filter(r => r.path === '/local/suggestions'));
  const completions = () => page.evaluate(() => window.requests.filter(r => r.path === '/local/suggestions/complete').length);
  const chips = () => page.evaluate(() => [...document.querySelectorAll('.rokbot-suggestions:not([hidden]) .rokbot-suggestions__chip')].map(el => el.textContent));
  const skeleton = () => page.evaluate(() => document.querySelectorAll('.rokbot-suggestions:not([hidden]) .rokbot-suggestions__skeleton').length);

  // The chat opens idle: prepared once in the background.
  await page.waitForTimeout(900);
  assert.equal((await generations()).length, 1);

  // A turn: the Stop button shows, rows stream in, a tool call follows, the Stop button blinks.
  await page.evaluate(() => {
    const form = document.querySelector('.sand-prompt-form');
    const stop = document.createElement('button');
    stop.id = 'stop'; stop.setAttribute('aria-label', 'Stop'); form.appendChild(stop);
    document.querySelector('.sand-virtual-transcript').insertAdjacentHTML('beforeend', '<div data-entry-id="u2" data-role="user">先修 upload.spec</div>');
  });
  await page.focus('#input');
  for (let i = 0; i < 8; i++) {
    await page.evaluate(i => {
      const tr = document.querySelector('.sand-virtual-transcript');
      tr.insertAdjacentHTML('beforeend', `<div data-entry-id="s${i}" data-role="assistant">正在处理第 ${i} 步</div>`);
      if (i === 4) document.getElementById('stop').remove();          // between two steps
      if (i === 5) {                                                   // the turn goes on
        const stop = document.createElement('button');
        stop.id = 'stop'; stop.setAttribute('aria-label', 'Stop');
        document.querySelector('.sand-prompt-form').appendChild(stop);
      }
    }, i);
    await page.waitForTimeout(250);
    assert.equal(await skeleton(), 0, 'no placeholders while the turn runs');
    assert.ok((await chips()).every(text => text === '继续'), 'only the quick phrases while busy');
  }
  assert.equal((await generations()).length, 1, 'nothing generated during the turn');

  // The turn ends: quiet for the settle time, then generated exactly once.
  await page.evaluate(() => {
    document.getElementById('stop').remove();
    document.querySelector('.sand-virtual-transcript').insertAdjacentHTML('beforeend', '<div data-entry-id="a2" data-role="assistant">upload.spec 修好了。</div>');
  });
  await page.waitForTimeout(600);
  assert.equal((await generations()).length, 1, 'still settling');
  await page.waitForTimeout(2_000);
  const afterTurn = await generations();
  assert.equal(afterTurn.length, 2, 'generated once after the turn');
  assert.equal(afterTurn[1].body.lastEntryId, 'a2');
  assert.deepEqual(await chips(), ['继续', '建议' + (await page.evaluate(() => window.requests.findLastIndex(r => r.path === '/local/suggestions') + 1))]);

  // A reply quote is added to the composer: generated again with it (after the per-Bot interval).
  await page.evaluate(() => {
    document.getElementById('composer').insertAdjacentHTML('afterbegin',
      '<div class="sand-prompt-reply-pill" role="region"><span class="sand-reply-quote__body">upload.spec 修好了。</span></div>');
  });
  await page.waitForTimeout(4_800);
  const quoted = await generations();
  assert.equal(quoted.length, 3, 'a quote added is a new trigger');
  assert.deepEqual(quoted[2].body.quotes, [{ text: 'upload.spec 修好了。' }]);
  // Removed again: the answer of that state is reused, nothing new is asked.
  await page.evaluate(() => document.querySelector('.sand-prompt-reply-pill').remove());
  await page.waitForTimeout(1_000);
  assert.equal((await generations()).length, 3);

  // Inline completion: nothing for a /command, nothing during IME composition, asked for a plain draft.
  await page.focus('#input');
  await page.keyboard.type('/mod');
  await page.waitForTimeout(600);
  assert.equal(await completions(), 0, 'no completion for a /command');
  await page.evaluate(() => { document.getElementById('input').textContent = ''; });
  await page.evaluate(() => {
    const input = document.getElementById('input');
    input.dispatchEvent(new CompositionEvent('compositionstart'));
    input.textContent = '帮我kan';
    const range = document.createRange(); range.selectNodeContents(input); range.collapse(false);
    getSelection().removeAllRanges(); getSelection().addRange(range);
    input.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: true }));
  });
  await page.waitForTimeout(600);
  assert.equal(await completions(), 0, 'no completion while composing');
  await page.evaluate(() => {
    const input = document.getElementById('input');
    input.textContent = '帮我看下';
    const range = document.createRange(); range.selectNodeContents(input); range.collapse(false);
    getSelection().removeAllRanges(); getSelection().addRange(range);
    input.dispatchEvent(new CompositionEvent('compositionend'));
    input.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: false }));
  });
  await page.waitForTimeout(700);
  assert.equal(await completions(), 1, 'asked once the composition is committed');
  // Caret moved to the start: no new request for the same draft, and none when it changes there.
  await page.evaluate(() => {
    const input = document.getElementById('input');
    const range = document.createRange(); range.setStart(input.firstChild, 0); range.collapse(true);
    getSelection().removeAllRanges(); getSelection().addRange(range);
    input.firstChild.textContent = '请帮我看下';
    range.setStart(input.firstChild, 1); range.collapse(true);
    getSelection().removeAllRanges(); getSelection().addRange(range);
    input.dispatchEvent(new InputEvent('input', { bubbles: true }));
  });
  await page.waitForTimeout(700);
  assert.equal(await completions(), 1, 'caret not at the end: no completion');
});

// The main page of the 1.3.0 renderer (measured in the unpacked bundle): rows carry data-row-key,
// timestamp separators are rows too, a message banner carries data-find-skip, the reply pill is
// rendered INSIDE the form, and neither data-entry-id nor data-transcript-row exist.
const PAGE_130 = `<!doctype html><html lang="zh-CN"><body>
<div class="sand-agents-sidebar"><div class="sand-agent-item" data-agent-id="demo" aria-current="page">Demo Bot</div></div>
<main class="sand-chat">
<div class="sand-virtual-transcript" role="log" aria-label="对话记录">
  <div class="sand-virtual-transcript__row sand-transcript-row" data-row-key="demo-1@1:timestamp" data-index="0"><div class="sand-row-content"><time class="sand-transcript-time-separator">1月1日周四 0:00</time></div></div>
  <div class="sand-virtual-transcript__row sand-transcript-row" data-row-key="demo-1@1" data-index="1" role="article">
    <div class="sand-row-content"><div class="sand-message-block">
      <div class="sand-message sand-message-action-anchor" role="article" data-role="assistant">
        <span data-find-skip data-copy-skip>Demo Bot</span>
        <div class="sand-message-prose"><p>Here is the screenshot.</p></div>
      </div>
    </div></div>
  </div>
</div>
<div class="sand-jp7ctv" id="dock"><form class="sand-prompt-form">
  <div class="sand-kit-message-input-frame sand-prompt-shell"><div class="sand-prompt-pad"><div class="sand-prompt-content">
    <div class="sand-prompt-field-host"><div contenteditable="true" role="textbox" id="input"><p><br></p></div></div>
  </div></div></div>
  <div class="sand-prompt-actions-row"><button type="submit" aria-label="发送">send</button></div>
</form></div>
</main></body></html>`;

test('composer assist in a browser: the Host says the Bot is still working, asked again after the turn', { skip: !PW && 'set ROKBOT_TEST_PLAYWRIGHT_CORE' }, async t => {
  const { chromium } = createRequire(import.meta.url)(PW);
  const browser = await chromium.launch(process.env.ROKBOT_TEST_CHROMIUM ? { executablePath: process.env.ROKBOT_TEST_CHROMIUM } : {});
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent(PAGE);
  await page.addScriptTag({ content: fs.readFileSync(path.join(REPO, 'mac/clients/desktop/composer-assist.cjs'), 'utf8') });
  await page.evaluate(() => {
    window.requests = [];
    window.RokBotComposerAssist.installComposerSuggestions({
      installSettings: false,
      getViewingAgentId: () => 'rokbot',
      request: async (path, body) => {
        window.requests.push({ path });
        if (path === '/local/suggestions/settings') return { enabled: true, aiEnabled: true, quickPhrases: [] };
        const n = window.requests.filter(r => r.path === '/local/suggestions').length;
        // The first answer: a tool call still runs on the Host although the screen looks idle.
        return n === 1
          ? { source: 'busy', enabled: true, aiEnabled: true, agentId: body.agentId, requestId: body.requestId, aiSuggestions: [] }
          : { source: 'model', enabled: true, aiEnabled: true, agentId: body.agentId, requestId: body.requestId, aiSuggestions: ['看下 lint'] };
      },
    });
  });
  const count = () => page.evaluate(() => window.requests.filter(r => r.path === '/local/suggestions').length);
  await page.waitForTimeout(900);
  assert.equal(await count(), 1);
  await page.waitForTimeout(2_500);
  assert.equal(await count(), 1, 'not polled right away');
  await page.waitForTimeout(3_500);
  assert.equal(await count(), 2, 'asked again once the turn should be over, without focus');
  await page.waitForTimeout(6_000);
  assert.equal(await count(), 2, 'and only once the answer came');
  // The prepared answer shows on focus without another request.
  await page.focus('#input');
  await page.waitForTimeout(400);
  assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll('.rokbot-suggestions:not([hidden]) .rokbot-suggestions__chip')].map(el => el.textContent)), ['看下 lint']);
  assert.equal(await count(), 2);
});

test('composer assist in a browser: a quote while focused and empty is asked for; a new message drops the old answer', { skip: !PW && 'set ROKBOT_TEST_PLAYWRIGHT_CORE' }, async t => {
  const { chromium } = createRequire(import.meta.url)(PW);
  const browser = await chromium.launch(process.env.ROKBOT_TEST_CHROMIUM ? { executablePath: process.env.ROKBOT_TEST_CHROMIUM } : {});
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent(PAGE_130);
  await page.addScriptTag({ content: fs.readFileSync(path.join(REPO, 'mac/clients/desktop/composer-assist.cjs'), 'utf8') });
  await page.evaluate(() => {
    window.requests = [];
    window.RokBotComposerAssist.installComposerSuggestions({
      installSettings: false,
      getViewingAgentId: () => 'demo',
      request: async (path, body) => {
        window.requests.push({ path, body: body ? JSON.parse(JSON.stringify(body)) : null });
        if (path === '/local/suggestions/settings') return { enabled: true, aiEnabled: true, completionEnabled: true, quickPhrases: [{ id: 'p1', text: '继续' }] };
        if (path === '/local/suggestions') {
          const n = window.requests.filter(r => r.path === '/local/suggestions').length;
          return { source: 'model', enabled: true, aiEnabled: true, agentId: body.agentId, requestId: body.requestId, aiSuggestions: ['建议' + n] };
        }
        if (path === '/local/suggestions/complete') return { enabled: true, completion: '', source: 'model' };
        return {};
      },
    });
  });
  const generations = () => page.evaluate(() => window.requests.filter(r => r.path === '/local/suggestions'));
  const aiChips = () => page.evaluate(() => [...document.querySelectorAll('.rokbot-suggestions:not([hidden]) .rokbot-suggestions__chip--ai')].map(el => el.textContent));
  await page.waitForTimeout(1_800);                       // idle: prepared in the background
  await page.focus('#input');
  await page.waitForTimeout(600);                         // the focused round of the chat as opened
  assert.equal((await generations()).length, 1);
  // A reply quote inside the form, under .sand-prompt-pad > .sand-prompt-content (the 1.3.0
  // structure): a new state, asked for even though the composer is focused and empty and the first
  // round was a moment ago (the per-Bot interval waits instead of dropping the request).
  await page.evaluate(() => document.querySelector('.sand-prompt-pad > .sand-prompt-content').insertAdjacentHTML('beforeend',
    '<div class="sand-prompt-reply-pill" role="region"><button class="sand-reply-quote-pill"><div class="sand-reply-quote"><span class="sand-reply-quote__body">Here is the screenshot.</span></div></button></div>'));
  await page.waitForTimeout(4_800);
  const quoted = await generations();
  assert.equal(quoted.length, 2, 'the quote is asked for');
  assert.deepEqual(quoted[1].body.quotes, [{ text: 'Here is the screenshot.' }]);
  assert.equal(quoted[1].body.lastEntryId, 'demo-1@1');
  assert.ok((await aiChips()).length > 0);
  // The Bot answers (a new message): the old answer must go at once, only the quick phrases stay.
  await page.evaluate(() => {
    const tr = document.querySelector('.sand-virtual-transcript');
    tr.insertAdjacentHTML('beforeend', '<div class="sand-virtual-transcript__row sand-transcript-row" data-row-key="demo-1@1:run-1:reply" data-index="2" role="article">'
      + '<div class="sand-row-content"><div class="sand-message-block"><div class="sand-message" role="article" data-role="assistant">'
      + '<span data-find-skip data-copy-skip>Demo Bot</span><div class="sand-message-prose"><p>upload.spec 修好了。</p></div></div></div></div></div>');
  });
  await page.waitForTimeout(250);
  assert.deepEqual(await aiChips(), [], 'the stale answer is gone');
  // Once the turn has settled the new state is answered again.
  await page.waitForTimeout(5_000);
  assert.equal((await generations()).length, 3);
  assert.ok((await aiChips()).length > 0);
});

const FOCUS_SCRIPT = "const wait = ms => new Promise(resolve => setTimeout(resolve, ms));\n\n(async () => {\n  const input = document.querySelector('#input');\n  const bar = () => document.querySelector('.rokbot-suggestions');\n  const visible = () => bar() && !bar().hidden && !bar().classList.contains('rokbot-suggestions--leaving');\n  window.RokBotComposerAssist.installComposerSuggestions({\n    installSettings: false,\n    getViewingAgentId: () => 'demo',\n    request: async (path, body) => path.endsWith('/settings')\n      ? { enabled: true, aiEnabled: true, quickPhrases: [] }\n      : { source: 'model', agentId: body.agentId, requestId: body.requestId, aiSuggestions: ['查看进度'] },\n  });\n  input.focus();\n  for (let attempt = 0; attempt < 25 && !visible(); attempt++) await wait(100);\n  if (!visible()) throw new Error('Initial suggestions did not appear');\n  const transient = [];\n  for (let cycle = 0; cycle < 3; cycle++) {\n    input.blur();\n    await wait(40);\n    transient.push(visible());\n    input.focus();\n    await wait(250);\n    if (!visible()) throw new Error('Suggestions did not return after refocus');\n  }\n  input.blur();\n  await wait(650);\n  if (!bar().hidden) throw new Error('Suggestions remained visible after genuine blur');\n  document.body.dataset.transient = JSON.stringify(transient);\n  document.body.dataset.testResult = transient.every(Boolean) ? 'passed' : 'failed';\n})().catch(error => {\n  document.body.dataset.testResult = 'failed';\n  document.body.dataset.testError = error.message;\n});\n";


test('suggestions stay visible during brief composer focus loss', { skip: !PW && 'set ROKBOT_TEST_PLAYWRIGHT_CORE' }, async t => {
  const { chromium } = createRequire(import.meta.url)(PW);
  const browser = await chromium.launch({ executablePath: process.env.ROKBOT_TEST_CHROMIUM, args: ['--no-sandbox'] });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent(PAGE_130);
  await page.addScriptTag({ content: fs.readFileSync(path.join(REPO, 'mac/clients/desktop/composer-assist.cjs'), 'utf8') });
  await page.addScriptTag({ content: FOCUS_SCRIPT });
  await page.waitForFunction(() => document.body.dataset.testResult);
  const { transient, testError } = await page.evaluate(() => document.body.dataset);
  assert.equal(testError, undefined);
  assert.deepEqual(JSON.parse(transient), [true, true, true]);
});
