#!/usr/bin/env node
/**
 * Captures high-resolution real @rokbot/web-ui feature scenes (Desktop + Mobile, ZH + EN)
 * from site/demo/ using headless Chrome CDP, plus crisp 1920x1080 launch film posters.
 */
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(SCRIPT_DIR, '..');
const SITE_DIR = path.join(REPO, 'site');
const CHROME = process.env.CHROME_BIN || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const SCRATCH = process.argv[2];
if (!SCRATCH) throw new Error('Usage: node capture-demo-scenes.mjs <scratchDir>');
const FRAMES_DIR = path.join(SCRATCH, 'frames');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.mp4': 'video/mp4',
};

function startStaticServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const cleanUrl = (req.url || '/').split('?')[0];
      let filePath = path.join(SITE_DIR, decodeURIComponent(cleanUrl));
      if (cleanUrl.endsWith('/') || (fs.existsSync(filePath) && fs.statSync(filePath).isDirectory())) {
        filePath = path.join(filePath, 'index.html');
      }
      if (!filePath.startsWith(SITE_DIR) || !fs.existsSync(filePath)) {
        res.writeHead(404);
        res.end('Not found');
        return;
      }
      const ext = path.extname(filePath).toLowerCase();
      res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
      fs.createReadStream(filePath).pipe(res);
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, port: addr.port });
    });
  });
}

class CDP {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.seq = 0;
    this.pending = new Map();
  }
  async connect() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((res, rej) => {
      this.ws.addEventListener('open', res, { once: true });
      this.ws.addEventListener('error', rej, { once: true });
    });
    this.ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(JSON.stringify(msg.error)));
        else resolve(msg.result);
      }
    });
  }
  send(method, params = {}) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expr) {
    const r = await this.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    return r.result ? r.result.value : undefined;
  }
  async close() {
    try { this.ws.close(); } catch {}
  }
}

async function waitForHttp(url, timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const r = await fetch(url);
      if (r.ok) return;
    } catch {}
    await sleep(250);
  }
  throw new Error(`Timed out waiting for ${url}`);
}

async function capturePng(cdp, outPath) {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const res = await cdp.send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(outPath, Buffer.from(res.data, 'base64'));
}

async function captureLocaleScenes(baseUrl, lang, tag, cdpPort) {
  const outDir = path.join(FRAMES_DIR, tag);
  fs.mkdirSync(outDir, { recursive: true });
  const profileDir = `/tmp/rokbot-demo-rec-${tag}-${process.pid}`;
  fs.rmSync(profileDir, { recursive: true, force: true });
  const chromeProc = spawn(CHROME, [
    '--headless=new',
    '--disable-gpu',
    '--no-sandbox',
    '--hide-scrollbars',
    `--user-data-dir=${profileDir}`,
    `--remote-debugging-port=${cdpPort}`,
    'about:blank',
  ], { stdio: 'ignore' });

  let cdp;
  try {
    await waitForHttp(`http://127.0.0.1:${cdpPort}/json/version`, 15000);
    const tabs = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json();
    const pageTab = tabs.find((t) => t.type === 'page') || tabs[0];
    cdp = new CDP(pageTab.webSocketDebuggerUrl);
    await cdp.connect();
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');

    const nav = async (query, width = 1440, height = 900, mobile = false, waitMs = 2000) => {
      await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile });
      await cdp.send('Page.navigate', { url: `${baseUrl}/demo/index.html?${query}` });
      await sleep(waitMs);
    };

    const qBase = `lang=${lang}&theme=light`;

    console.log(`[${tag}] 01_open (Nova workspace + Canvas card)...`);
    await nav(`${qBase}&view=desktop&bot=nova&rightPanel=0`, 1440, 900, false, 2300);
    await capturePng(cdp, path.join(outDir, '01_open.png'));

    console.log(`[${tag}] 02_canvas (Canvas viewer modal)...`);
    await cdp.eval(`document.querySelector('[data-testid="canvas-preview-card"]')?.click()`);
    await sleep(1100);
    await capturePng(cdp, path.join(outDir, '02_canvas.png'));

    console.log(`[${tag}] 03_group (Multi-bot Group Chat)...`);
    await nav(`${qBase}&view=desktop&bot=squad&rightPanel=0`, 1440, 900, false, 1900);
    await capturePng(cdp, path.join(outDir, '03_group.png'));

    console.log(`[${tag}] 04_computer (Cloud Computer modal + boxd)...`);
    await nav(`${qBase}&view=desktop&bot=atlas&openPanel=computer`, 1440, 900, false, 2400);
    await capturePng(cdp, path.join(outDir, '04_computer.png'));

    console.log(`[${tag}] 05_voice (Expanded Voice Call Receipt + Model Route)...`);
    await nav(`${qBase}&view=desktop&bot=echo&rightPanel=1`, 1440, 900, false, 2200);
    await cdp.eval(`(() => {
      const btn = Array.from(document.querySelectorAll('button')).find(b => /1:17|01:17|1 分 17|1m|voice call|语音通话/i.test(b.textContent || ''));
      if (btn) btn.click();
    })()`);
    await sleep(800);
    await capturePng(cdp, path.join(outDir, '05_voice.png'));

    console.log(`[${tag}] 06_usage (Usage Analytics settings)...`);
    await nav(`${qBase}&view=desktop&bot=nova&openPanel=usage`, 1440, 900, false, 2300);
    await capturePng(cdp, path.join(outDir, '06_usage.png'));

    console.log(`[${tag}] 07_context (Context Window Inspector)...`);
    await nav(`${qBase}&view=desktop&bot=nova&rightPanel=1`, 1440, 900, false, 2200);
    await cdp.eval(`(() => {
      const track = document.querySelector('[data-testid="detail-context-track"]');
      if (track) {
        const clickable = track.closest('button') || track;
        clickable.click();
        return true;
      }
      return false;
    })()`);
    await sleep(1100);
    await capturePng(cdp, path.join(outDir, '07_context.png'));

    console.log(`[${tag}] 08_proactive (Proactive Care settings)...`);
    await nav(`${qBase}&view=desktop&bot=nova&openPanel=proactive`, 1440, 900, false, 2100);
    await capturePng(cdp, path.join(outDir, '08_proactive.png'));

    console.log(`[${tag}] 09_close (Antigravity Remote Workbench)...`);
    await nav(`${qBase}&view=desktop&bot=forge&openPanel=workbench`, 1440, 900, false, 2200);
    await capturePng(cdp, path.join(outDir, '09_close.png'));

    // Mobile scenes (390x844)
    console.log(`[${tag}] mobile_list...`);
    await nav(`${qBase}&view=mobile&bot=nova&mobileView=list`, 390, 844, true, 1800);
    await capturePng(cdp, path.join(outDir, 'mobile_list.png'));

    console.log(`[${tag}] mobile_chat...`);
    await nav(`${qBase}&view=mobile&bot=nova&mobileView=chat`, 390, 844, true, 1800);
    await capturePng(cdp, path.join(outDir, 'mobile_chat.png'));

    console.log(`[${tag}] mobile_voice...`);
    await nav(`${qBase}&view=mobile&bot=echo&mobileView=chat`, 390, 844, true, 1800);
    await capturePng(cdp, path.join(outDir, 'mobile_voice.png'));

    console.log(`[${tag}] mobile_detail...`);
    await nav(`${qBase}&view=mobile&bot=nova&mobileView=detail`, 390, 844, true, 1800);
    await capturePng(cdp, path.join(outDir, 'mobile_detail.png'));
  } finally {
    if (cdp) await cdp.close();
    chromeProc.kill('SIGTERM');
    await sleep(400);
    fs.rmSync(profileDir, { recursive: true, force: true });
  }
}

function renderPoster(tag) {
  const isZh = tag === 'zh';
  const deskPath = path.join(FRAMES_DIR, tag, '01_open.png');
  const mobPath = path.join(FRAMES_DIR, tag, 'mobile_list.png');
  const deskUri = `data:image/png;base64,${fs.readFileSync(deskPath).toString('base64')}`;
  const mobUri = `data:image/png;base64,${fs.readFileSync(mobPath).toString('base64')}`;
  const outPng = path.join(REPO, 'docs/assets', isZh ? 'intro-poster-zh.png' : 'intro-poster.png');
  const sitePng = path.join(REPO, 'site/img', isZh ? 'intro-poster-zh.png' : 'intro-poster.png');

  const html = `<!doctype html>
<html><head><meta charset="utf-8" /><style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    width: 1920px; height: 1080px; overflow: hidden; position: relative;
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Display", "PingFang SC", sans-serif;
    background:
      radial-gradient(circle at 18% 22%, rgba(56,189,248,0.28), transparent 46%),
      radial-gradient(circle at 82% 76%, rgba(16,185,129,0.22), transparent 48%),
      linear-gradient(145deg, #090c14 0%, #111827 52%, #070910 100%);
    color: #f8fafc;
  }
  .left { position: absolute; left: 88px; top: 185px; width: 650px; }
  .eyebrow {
    display: inline-flex; align-items: center; gap: 10px;
    padding: 8px 18px; border-radius: 999px;
    border: 1px solid rgba(56,189,248,0.38); background: rgba(56,189,248,0.12);
    color: #7dd3fc; font-size: 18px; font-weight: 700; letter-spacing: 0.06em;
    margin-bottom: 28px;
  }
  .dot { width: 10px; height: 10px; border-radius: 50%; background: #38bdf8; }
  h1 { font-size: 74px; line-height: 1.06; font-weight: 800; letter-spacing: -0.03em; margin-bottom: 24px; }
  p { font-size: 27px; line-height: 1.5; color: #cbd5e1; margin-bottom: 36px; }
  .pills { display: flex; flex-wrap: wrap; gap: 12px; }
  .pill {
    padding: 10px 18px; border-radius: 999px; font-size: 18px; font-weight: 600;
    background: rgba(255,255,255,0.08); border: 1px solid rgba(255,255,255,0.14); color: #e2e8f0;
  }
  .desk {
    position: absolute; right: 110px; top: 150px; width: 980px; border-radius: 22px; overflow: hidden;
    border: 1px solid rgba(255,255,255,0.16);
    box-shadow: 0 40px 100px rgba(0,0,0,0.68);
    transform: perspective(1800px) rotateY(-6deg) rotateX(2deg);
    background: #141821;
  }
  .bar { height: 34px; background: #1c2230; display: flex; align-items: center; gap: 8px; padding: 0 14px; }
  .bar span { width: 11px; height: 11px; border-radius: 50%; }
  .desk img { width: 100%; display: block; }
  .mob {
    position: absolute; right: 64px; bottom: 84px; width: 270px; border-radius: 38px; padding: 9px;
    background: linear-gradient(155deg, #2e3442, #0d1016);
    box-shadow: 0 36px 80px rgba(0,0,0,0.75); border: 1px solid rgba(255,255,255,0.18);
  }
  .mob img { width: 100%; border-radius: 30px; display: block; }
  .play {
    position: absolute; left: 50%; top: 50%; transform: translate(-50%, -50%);
    width: 112px; height: 112px; border-radius: 50%;
    background: rgba(15,23,42,0.72); border: 2px solid rgba(255,255,255,0.7);
    backdrop-filter: blur(12px);
    display: grid; place-items: center;
    box-shadow: 0 24px 60px rgba(0,0,0,0.55);
  }
  .tri { width: 0; height: 0; margin-left: 8px; border-left: 32px solid #fff; border-top: 20px solid transparent; border-bottom: 20px solid transparent; }
</style></head><body>
  <div class="left">
    <div class="eyebrow"><span class="dot"></span>ROKBOT v0.1.22 · 1080P HD</div>
    <h1>${isZh ? '私有化多 Bot<br/>AI 工作空间' : 'Your Private<br/>Multi-Bot Workspace'}</h1>
    <p>${isZh ? '九幕实机演示：交互画布、多 Bot 群聊、boxd 云电脑、实时语音、用量与上下文统计、主动关怀与插件工作台。' : '9-act real UI film: Interactive Canvas, Group Chat, boxd Cloud PC, Realtime Voice, Usage & Context Analytics, Proactive Care & Plugins.'}</p>
    <div class="pills">
      ${(isZh ? ['六端原生', '语音通话', '交互画布', '云电脑审批', '用量 & 上下文', '主动关怀'] : ['6 Native Apps', 'Voice Calls', 'Live Canvas', 'boxd Sandbox', 'Usage & Context', 'Proactive Care']).map((x) => `<span class="pill">${x}</span>`).join('')}
    </div>
  </div>
  <div class="desk">
    <div class="bar"><span style="background:#ff5f57"></span><span style="background:#febc2e"></span><span style="background:#28c840"></span></div>
    <img src="${deskUri}" />
  </div>
  <div class="mob"><img src="${mobUri}" /></div>
  <div class="play"><div class="tri"></div></div>
</body></html>`;

  const tmpHtml = path.join(SCRATCH, `poster-${tag}.html`);
  fs.writeFileSync(tmpHtml, html, 'utf8');
  execFileSync(CHROME, [
    '--headless=new',
    '--disable-gpu',
    '--no-sandbox',
    '--window-size=1920,1080',
    `--screenshot=${outPng}`,
    `file://${tmpHtml}`,
  ], { stdio: 'ignore' });
  fs.copyFileSync(outPng, sitePng);
  console.log(`Saved poster ${outPng} & ${sitePng}`);
}

async function main() {
  const { server, port } = await startStaticServer();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    await captureLocaleScenes(baseUrl, 'zh-CN', 'zh', 9410);
    await captureLocaleScenes(baseUrl, 'en', 'en', 9411);
    renderPoster('zh');
    renderPoster('en');
  } finally {
    server.close();
  }
  console.log('All demo scenes & posters captured.');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
