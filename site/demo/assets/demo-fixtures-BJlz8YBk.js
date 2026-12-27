function R(s,t=2){const e=s==="en",a=t>=2;return`<!doctype html>
<html lang="${e?"en":"zh-CN"}">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<style>
  :root {
    --bg: #ffffff;
    --surface: #f4f6f9;
    --line: rgba(15,23,42,0.09);
    --ink: #0f172a;
    --muted: #64748b;
    --c1: #2563eb;
    --c2: #10b981;
    --c3: #8b5cf6;
    --c4: #f59e0b;
  }
  @media (prefers-color-scheme: dark) {
    :root:not([data-theme="light"]) {
      --bg: #15171c;
      --surface: #1f232b;
      --line: rgba(255,255,255,0.09);
      --ink: #f8fafc;
      --muted: #94a3b8;
    }
  }
  html[data-theme="dark"] {
    --bg: #15171c;
    --surface: #1f232b;
    --line: rgba(255,255,255,0.09);
    --ink: #f8fafc;
    --muted: #94a3b8;
  }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", sans-serif;
    background: var(--bg);
    color: var(--ink);
    padding: 16px;
    -webkit-font-smoothing: antialiased;
  }
  .head { display: flex; justify-content: space-between; align-items: center; gap: 10px; margin-bottom: 12px; }
  .title { font-size: 14px; font-weight: 700; }
  .sub { font-size: 11px; color: var(--muted); }
  .seg { display: inline-flex; background: var(--surface); border-radius: 999px; padding: 2px; border: 1px solid var(--line); }
  .seg button {
    border: 0; background: transparent; color: var(--muted); font: 600 11px inherit;
    padding: 4px 10px; border-radius: 999px; cursor: pointer;
  }
  .seg button.active { background: var(--bg); color: var(--ink); box-shadow: 0 1px 4px rgba(0,0,0,0.12); }
  .kpis { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; margin-bottom: 12px; }
  .kpi { background: var(--surface); border: 1px solid var(--line); border-radius: 12px; padding: 9px 10px; }
  .kpi-label { font-size: 10px; color: var(--muted); }
  .kpi-val { font-size: 16px; font-weight: 700; font-variant-numeric: tabular-nums; margin-top: 2px; }
  .chart {
    height: 112px;
    background: var(--surface);
    border: 1px solid var(--line);
    border-radius: 12px;
    padding: 12px 12px 8px;
    display: flex;
    flex-direction: column;
    justify-content: flex-end;
  }
  .bars { height: 76px; display: grid; grid-template-columns: repeat(4, 1fr); gap: 12px; align-items: end; }
  .bar-col { display: flex; flex-direction: column; align-items: center; gap: 4px; height: 100%; justify-content: flex-end; }
  .bar-val { font-size: 10px; font-weight: 600; color: var(--muted); font-variant-numeric: tabular-nums; }
  .bar { width: 100%; max-width: 56px; border-radius: 7px 7px 3px 3px; transition: height 0.38s cubic-bezier(0.22,1,0.36,1); }
  .bar-highlight { box-shadow: 0 0 0 2px rgba(16,185,129,0.38), 0 6px 18px -6px rgba(16,185,129,0.55); }
  .vbadge { display: inline-flex; align-items: center; gap: 4px; margin-left: 6px; padding: 2px 7px; border-radius: 999px; font-size: 9.5px; font-weight: 700; background: rgba(16,185,129,0.14); color: #059669; vertical-align: middle; }
  html[data-theme="dark"] .vbadge { color: #34d399; }
  .labels { display: grid; grid-template-columns: repeat(4, 1fr); gap: 12px; text-align: center; font-size: 10.5px; color: var(--muted); margin-top: 6px; }
</style>
</head>
<body>
  <div class="head">
    <div>
      <div class="title">${e?"Multi-Model Token Analytics":"多模型 Token 用量看板"}${a?`<span class="vbadge">v${t} · ${e?"Pin-Updated":"图钉已修订"}</span>`:""}</div>
      <div class="sub">${e?"Sandboxed Interactive Canvas · Click Annotate to pin changes":"沙箱隔离交互画布 · 点击右上角「批注」可插图钉修订"}</div>
    </div>
    <div class="seg" role="tablist">
      <button type="button" class="active" data-range="today">${e?"Today":"今日"}</button>
      <button type="button" data-range="7d">${e?"7D":"7 天"}</button>
      <button type="button" data-range="30d">${e?"30D":"30 天"}</button>
    </div>
  </div>
  <div class="kpis">
    <div class="kpi"><div class="kpi-label">${e?"Total Tokens":"总 Token"}</div><div class="kpi-val" id="kTok">4.1M</div></div>
    <div class="kpi"><div class="kpi-label">${e?"Cache Hit":"缓存命中"}</div><div class="kpi-val" id="kHit">78%</div></div>
    <div class="kpi"><div class="kpi-label">${e?"Requests":"总调用"}</div><div class="kpi-val" id="kReq">342</div></div>
  </div>
  <div class="chart">
    <div class="bars">
      <div class="bar-col"><span class="bar-val" id="v0">1.6M</span><div class="bar" id="b0" style="height:88%;background:var(--c1)"></div></div>
      <div class="bar-col"><span class="bar-val" id="v1">${a?"1.2M ★":"1.2M"}</span><div class="bar${a?" bar-highlight":""}" id="b1" style="height:66%;background:var(--c2)"></div></div>
      <div class="bar-col"><span class="bar-val" id="v2">0.8M</span><div class="bar" id="b2" style="height:44%;background:var(--c3)"></div></div>
      <div class="bar-col"><span class="bar-val" id="v3">0.5M</span><div class="bar" id="b3" style="height:28%;background:var(--c4)"></div></div>
    </div>
    <div class="labels"><span>GPT-5.4</span><span>Gemini 3.1${a?" · 79%":""}</span><span>DeepSeek</span><span>Qwen3</span></div>
  </div>
<script>
  const DATA = {
    today: { tok: '4.1M', hit: '78%', req: '342', vals: ['1.6M','1.2M','0.8M','0.5M'], h: [88, 66, 44, 28] },
    '7d':  { tok: '26.8M', hit: '81%', req: '2,184', vals: ['10.2M','8.4M','5.1M','3.1M'], h: [94, 78, 49, 32] },
    '30d': { tok: '108M', hit: '83%', req: '9,410', vals: ['38.6M','31.2M','24.5M','13.7M'], h: [96, 76, 62, 36] }
  };
  document.querySelectorAll('[data-range]').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const key = btn.getAttribute('data-range');
      const d = DATA[key];
      if (!d) return;
      document.querySelectorAll('[data-range]').forEach(b => b.classList.toggle('active', b === btn));
      document.getElementById('kTok').textContent = d.tok;
      document.getElementById('kHit').textContent = d.hit;
      document.getElementById('kReq').textContent = d.req;
      d.vals.forEach((v, i) => {
        document.getElementById('v' + i).textContent = v;
        document.getElementById('b' + i).style.height = d.h[i] + '%';
      });
    });
  });
<\/script>
</body>
</html>`}function q(s="zh-CN"){const t=s==="en",e=Date.now(),a=6e4,o=36e5,h="cnv-demo-usage",l=t?"Token Analytics Canvas":"用量分析交互画布",d=R(s,2),c=t?"Highlight the Gemini 3.1 Pro bar and add a cache-hit comparison badge":"把 Gemini 3.1 Pro 的柱状图高亮一下，并加上缓存命中率对比",u=[{id:"nova",name:"Nova",title:t?"Canvas & Data Analyst":"交互画布与数据分析",description:t?"Turns logs and metrics into shareable sandboxed interactive Canvas apps.":"将指标与日志转化为可直接分享的沙箱交互式画布。",role:"assistant",avatarDataUrl:null,avatarUrl:null,avatarShape:"pill",avatarColor:"blue",avatarStyle:"orb",createdAtMs:e-336*o,updatedAtMs:e-2*a,isActive:!0,isRunning:!1,isComposingMessage:!1,hasUnread:!1,unreadCount:0,lastMessageAt:e-2*a,lastActivityAt:e-2*a,lastViewedAt:e-1*a,lastMessageAuthorId:"nova",lastMessagePreview:t?"Updated Token Analytics Canvas to v2 from pin feedback":"已根据画布图钉批注更新看板至 v2",notifyOnUpdates:!0,isGroup:!1,pinned:!0},{id:"atlas",name:"Atlas",title:t?"DevOps & Cloud Computer":"云电脑与运维发布",description:t?"Manages sandboxed boxd Linux computers with approval-gated execution.":"操控沙箱 Linux 云电脑（boxd），所有高风险命令均需人工审批。",role:"assistant",avatarDataUrl:null,avatarUrl:null,avatarShape:"shield",avatarColor:"green",avatarStyle:"orb",createdAtMs:e-288*o,updatedAtMs:e-6*a,isActive:!1,isRunning:!1,isComposingMessage:!1,hasUnread:!0,unreadCount:1,pendingAction:{kind:"approval",since:e-6*a,entryId:"atlas-approval-1"},lastMessageAt:e-6*a,lastActivityAt:e-6*a,lastViewedAt:e-25*a,lastMessageAuthorId:"atlas",lastMessagePreview:t?"Approval needed: docker compose up -d --build":"等待审批：docker compose up -d --build",notifyOnUpdates:!0,isGroup:!1,pinned:!0},{id:"echo",name:"Echo",title:t?"Voice & Model Routing":"实时语音与模型热切",description:t?"Realtime voice transcripts, voice memo playback & zero-downtime model switching.":"实时语音转写、通话小票回放与多模型路由热切换。",role:"assistant",avatarDataUrl:null,avatarUrl:null,avatarShape:"circle",avatarColor:"purple",avatarStyle:"orb",createdAtMs:e-240*o,updatedAtMs:e-18*a,isActive:!1,isRunning:!1,isComposingMessage:!1,hasUnread:!0,unreadCount:1,lastMessageAt:e-18*a,lastActivityAt:e-18*a,lastViewedAt:e-60*a,lastMessageAuthorId:"echo",lastMessagePreview:t?"Voice call · 1m 17s · Transcript ready":"语音通话 · 1 分 17 秒 · 已生成转写记录",notifyOnUpdates:!0,isGroup:!1,pinned:!1},{id:"forge",name:"Forge",title:t?"Plugins & Remote Dev":"插件工作台与远程开发",description:t?"Coordinates Antigravity Remote tunnels, Tailcat ports & Coding Workbench.":"托管反重力远程端口、Tailcat 隧道与编码工作台插件。",role:"assistant",avatarDataUrl:null,avatarUrl:null,avatarShape:"hex",avatarColor:"amber",avatarStyle:"orb",createdAtMs:e-216*o,updatedAtMs:e-45*a,isActive:!1,isRunning:!1,isComposingMessage:!1,hasUnread:!1,unreadCount:0,lastMessageAt:e-45*a,lastActivityAt:e-45*a,lastViewedAt:e-30*a,lastMessageAuthorId:"forge",lastMessagePreview:t?"3 local dev ports auto-discovered via Tailcat":"已通过 Tailcat 自动发现 3 个本地端口",notifyOnUpdates:!0,isGroup:!1,pinned:!1},{id:"squad",name:t?"Launch Squad":"发布冲刺群",title:t?"Multi-Bot Group · 3 members":"多 Bot 协作群 · 3 位成员",description:t?"Collaborate with @Nova, @Atlas & @Forge in one shared thread.":"在同一会话内 @Nova、@Atlas、@Forge 协同发布。",role:"group",avatarDataUrl:null,avatarUrl:null,avatarShape:"pill",avatarColor:"teal",avatarStyle:"orb",createdAtMs:e-168*o,updatedAtMs:e-90*a,isActive:!1,isRunning:!1,isComposingMessage:!1,hasUnread:!1,unreadCount:0,lastMessageAt:e-90*a,lastActivityAt:e-90*a,lastViewedAt:e-70*a,lastMessageAuthorId:"forge",lastMessagePreview:t?"Forge: All 7 OTA channels verified green.":"Forge：7 个平台 OTA 增量通道校验通过。",notifyOnUpdates:!0,isGroup:!0,memberIds:["nova","atlas","forge"]}],i="vc-demo-0117",r=t?[{id:"vt-1",speaker:"user",text:"Echo, switch our default coding route to Gemini 3.1 Pro and keep GPT-5.4 as fallback.",timestampMs:e-19*a-77e3,hasCachedAudio:!1},{id:"vt-2",speaker:"assistant",text:"Done. Default route updated to Gemini 3.1 Pro with GPT-5.4 fallback and zero downtime.",timestampMs:e-19*a-58e3,hasCachedAudio:!1},{id:"vt-3",speaker:"user",text:"Also confirm whether Desktop and Mobile receive the same streaming reply toggle.",timestampMs:e-19*a-32e3,hasCachedAudio:!1},{id:"vt-4",speaker:"assistant",text:"Yes, streaming replies stay synced via SSE across Web, macOS, Windows, Linux, iOS, and Android.",timestampMs:e-19*a-8e3,hasCachedAudio:!1}]:[{id:"vt-1",speaker:"user",text:"Echo，帮我把默认编码路由切到 Gemini 3.1 Pro，GPT-5.4 作为自动兜底。",timestampMs:e-19*a-77e3,hasCachedAudio:!1},{id:"vt-2",speaker:"assistant",text:"已热切换完成。当前主路由为 Gemini 3.1 Pro，异常时无感回落至 GPT-5.4，无需重启 Host。",timestampMs:e-19*a-58e3,hasCachedAudio:!1},{id:"vt-3",speaker:"user",text:"顺便确认一下桌面端和移动端是不是实时同步流式输出？",timestampMs:e-19*a-32e3,hasCachedAudio:!1},{id:"vt-4",speaker:"assistant",text:"是的，Web、macOS、Windows、Linux、iOS 与 Android 都通过同一套 SSE 事件流实时同步。",timestampMs:e-19*a-8e3,hasCachedAudio:!1}],n={[i]:{callId:i,id:i,agentId:"echo",startedAtMs:e-19*a-77e3,endedAtMs:e-19*a,durationMs:77e3,status:"completed",ending:"user_hangup",turnCount:r.length,summary:t?"Switched default route to Gemini 3.1 Pro (GPT-5.4 fallback) and verified cross-device SSE sync.":"已完成 Gemini 3.1 Pro 主路由热切换（GPT-5.4 兜底），并确认六端 SSE 实时同步。",turns:r}},b={nova:[{id:"nova-u1",seq:1,kind:"message",role:"user",content:t?"Summarize this week’s model usage and generate a shareable interactive Canvas.":"帮我整理本周各模型调用量，生成一个可直接分享的交互式画布。",timestampMs:e-5*a},{id:"nova-a1",seq:2,kind:"message",role:"assistant",content:t?`Here is a sandboxed **Interactive Canvas** summarizing token volume and cache hit rates across all 4 routed models. Click **Open** to expand, toggle visibility, or download as HTML.

| Model | Tokens | Cache Hit | Avg Latency |
| --- | ---: | ---: | ---: |
| GPT-5.4 | 1.6M | 82% | 420 ms |
| Gemini 3.1 Pro | 1.2M | 79% | 360 ms |
| DeepSeek V4 | 0.8M | 74% | 290 ms |
| Qwen3 | 0.5M | 71% | 240 ms |

\`\`\`ts
// Real-time route config synced across all 6 RokBot clients
export const modelRoute = {
  profileId: 'gemini-3-1-pro',
  effort: 'high',
  fallbacks: [{ profileId: 'gpt-5-4', effort: 'medium' }],
};
\`\`\``:`已为你生成安全沙箱隔离的**交互式画布**，汇总了 4 个路由模型的 Token 用量与缓存命中率。点击下方卡片右上角「打开」可全屏查看、切换公开权限或导出 HTML：

| 模型 | Token 用量 | 缓存命中 | 平均延迟 |
| --- | ---: | ---: | ---: |
| GPT-5.4 | 1.6M | 82% | 420 ms |
| Gemini 3.1 Pro | 1.2M | 79% | 360 ms |
| DeepSeek V4 | 0.8M | 74% | 290 ms |
| Qwen3 | 0.5M | 71% | 240 ms |

\`\`\`ts
// 六端实时同步的模型路由配置
export const modelRoute = {
  profileId: 'gemini-3-1-pro',
  effort: 'high',
  fallbacks: [{ profileId: 'gpt-5-4', effort: 'medium' }],
};
\`\`\``,timestampMs:e-2*a,canvas:{id:h,title:l,html:d},author:{id:"nova",name:"Nova"}},{id:"nova-u2-pin",seq:3,kind:"message",role:"user",content:`[Canvas Feedback] Canvas "${l}" (${h}) at selector "rect:26,52,44,32":
[👎] ${c}`,timestampMs:e-95e3},{id:"nova-a2-pin",seq:4,kind:"message",role:"assistant",content:t?`Applied your pin annotation and upgraded **${l}** to **v2** — Gemini 3.1 Pro is now highlighted with its \`79%\` cache-hit badge. Click **Open → Annotate** to drop another pin or drag a region!`:`已按你的图钉批注将**${l}**更新至 **v2**：高亮了 Gemini 3.1 Pro 柱状图并补充 \`79%\` 缓存命中对比。点击卡片**打开 → 批注**即可继续插图钉或拖选区域！`,timestampMs:e-6e4,author:{id:"nova",name:"Nova"}}],atlas:[{id:"atlas-u1",seq:1,kind:"message",role:"user",content:t?"Verify the boxd cloud computer health, then rebuild and run smoke checks.":"检查一下 boxd 云电脑状态，然后重新构建并跑一遍冒烟测试。",timestampMs:e-10*a},{id:"atlas-tc1",seq:2,kind:"tool-call",toolCallId:"tc-boxd-1",toolName:"boxd.status",args:{machine:"boxd-ubuntu-24.04"},timestampMs:e-9*a},{id:"atlas-tr1",seq:3,kind:"tool-result",toolCallId:"tc-boxd-1",toolName:"boxd.status",status:"ok",output:{state:"running",cpu:"34%",memory:"1.3 / 4.0 GB",tunnel:"Tailcat P2P 18ms"},timestampMs:e-8*a},{id:"atlas-a1",seq:4,kind:"message",role:"assistant",content:t?"The **boxd** sandbox is healthy (34% CPU, 1.3 GB RAM). Click the **Computer** icon in the top bar to open the live desktop preview, or approve the rebuild command below:":"**boxd** 云电脑运行正常（CPU 34%，内存 1.3 GB）。你可以点击右上角**电脑图标**体验远程桌面画面，或在下方审批重建命令：",timestampMs:e-7*a,author:{id:"atlas",name:"Atlas"}},{id:"atlas-approval-1",seq:5,kind:"approval",requestId:"req-atlas-docker-1",approvalType:"auto-review-approval",status:"pending",title:t?"Run container rebuild & smoke check":"执行容器重建与冒烟校验",subtitle:t?"Executes inside isolated boxd sandbox (rokbot-host + rokbot-boxd)":"将在隔离的 boxd 沙箱中执行（rokbot-host + rokbot-boxd）",command:"docker compose -f box/docker-compose.yml up -d --build && ./scripts/smoke-check.sh",detail:"docker compose -f box/docker-compose.yml up -d --build && ./scripts/smoke-check.sh",caution:t?"Restarts container services briefly (~4s). Active sessions auto-reconnect via SSE.":"会短暂重启容器服务（约 4 秒），在线会话将通过 SSE 自动重连。",rulePreview:"allow boxd shell: docker compose -f box/docker-compose.yml *",surface:"boxd-ubuntu-24.04",timestampMs:e-6*a}],echo:[{id:"echo-u1",seq:1,kind:"message",role:"user",content:t?"Let’s do a quick voice call to switch the default route.":"打个语音电话快速确认一下模型热切方案吧。",timestampMs:e-22*a},{id:"echo-vc1",seq:2,kind:"send-message",timestampMs:e-19*a,author:{id:"echo",name:"Echo"},message:{type:"voice-call-receipt",callId:i,startedAtMs:e-19*a-77e3,endedAtMs:e-19*a,durationMs:77e3,turnCount:r.length,status:"completed",ending:"user_hangup",summary:t?"Switched default route to Gemini 3.1 Pro with GPT-5.4 fallback.":"主路由已热切换至 Gemini 3.1 Pro（GPT-5.4 兜底）。",turns:r}},{id:"echo-a1",seq:3,kind:"message",role:"assistant",content:t?"Tap the **voice call card** above to expand the full transcript. You can also click the **Model** selector in the detail panel to hot-swap between `GPT-5.4`, `Gemini 3.1 Pro`, `DeepSeek V4`, and `Qwen3`.":"点击上方**语音通话记录卡片**即可直接展开完整转写对话。你也可以在右侧详情面板切换 `GPT-5.4`、`Gemini 3.1 Pro`、`DeepSeek V4` 与 `Qwen3` 路由。",timestampMs:e-18*a,author:{id:"echo",name:"Echo"}}],forge:[{id:"forge-u1",seq:1,kind:"message",role:"user",content:t?"How are Antigravity Remote and local ports integrated?":"反重力远程和本地开发端口是怎么通过插件机制接入的？",timestampMs:e-48*a},{id:"forge-a1",seq:2,kind:"message",role:"assistant",content:t?`Strict opt-in plugins keep the workspace clean — **uninstalled or disabled plugins never appear**.

1. **Auto-discovery**: Detects local Antigravity IDE and Vite dev ports automatically.
2. **Tailcat P2P Tunnel**: Forwards ports over encrypted 18ms peer-to-peer links with short-lived UI tickets.
3. **Deep-link Notifications**: Clicking a push notification opens the exact remote session tab.

Click the **Workbench** button at the bottom of the sidebar to open the live \`Antigravity Remote\` panel!`:`严格按需插件化设计——**未安装或未启用的插件绝不出现在侧栏或工作台中**：

1. **自动发现端口**：自动探测本机 Antigravity IDE 与开发服务器端口。
2. **Tailcat P2P 转发**：使用短期隔离 UI Ticket 经由加密隧道安全托管。
3. **通知直达会话**：点击推送消息直接跳转至对应的远程工作台标签。

点击左侧栏底部的**工作台图标**即可体验实时 \`Antigravity Remote\` 面板！`,timestampMs:e-45*a,author:{id:"forge",name:"Forge"}}],squad:[{id:"squad-u1",seq:1,kind:"message",role:"user",content:t?"@Nova @Atlas @Forge Status check before tagging RokBot 0.3?":"@Nova @Atlas @Forge 发布 RokBot 0.3 前同步一下各自状态？",timestampMs:e-95*a},{id:"squad-a1",seq:2,kind:"message",role:"assistant",senderName:"Nova",author:{id:"nova",name:"Nova"},content:t?"Usage Canvas & interactive docs are ready, tested in both light and dark themes.":"用量看板画布与文档已就绪，深浅色模式校验通过。",timestampMs:e-93*a},{id:"squad-a2",seq:3,kind:"message",role:"assistant",senderName:"Atlas",author:{id:"atlas",name:"Atlas"},content:t?"macOS arm64 DMG is notarized; Windows, Linux x64/arm64, Android & iOS builds are signed.":"macOS arm64 已公证签名，Windows、Linux 双架构、Android 与 iOS 全部打包完成。",timestampMs:e-91*a},{id:"squad-a3",seq:4,kind:"message",role:"assistant",senderName:"Forge",author:{id:"forge",name:"Forge"},content:t?"All 7 OTA incremental channels verified green on Cloudflare R2 (`RBDELTA1` saving 73–99%).":"7 个平台 OTA 增量更新通道已在 Cloudflare R2 验证通过（`RBDELTA1` 节省 73%–99% 流量）。",timestampMs:e-90*a}]},m={pinnedAgentIds:["nova","atlas"],sidebarSections:[],notifications:{isEnabled:!0},playNotificationSound:!1,botColorInChatEnabled:!1},y={ok:!0,configured:!0,needsModel:!1,revision:"demo-rev-1",providers:[{id:"openai",name:"OpenAI",apiFormat:"openai",authType:"oauth",oauthStatus:"connected"},{id:"google",name:"Google AI",apiFormat:"openai",authType:"oauth",oauthStatus:"connected"},{id:"deepseek",name:"DeepSeek",apiFormat:"openai",authType:"api-key",hasApiKey:!0},{id:"qwen",name:"Qwen",apiFormat:"openai",authType:"api-key",hasApiKey:!0}],profiles:[{id:"gpt-5-4",name:"GPT-5.4",providerId:"openai",model:"gpt-5.4",contextWindowTokens:1e6,efforts:["low","medium","high"]},{id:"gemini-3-1-pro",name:"Gemini 3.1 Pro",providerId:"google",model:"gemini-3.1-pro",contextWindowTokens:2e6,efforts:["low","medium","high"]},{id:"deepseek-v4",name:"DeepSeek V4",providerId:"deepseek",model:"deepseek-chat-v4",contextWindowTokens:256e3,efforts:["medium","high"]},{id:"qwen-3",name:"Qwen3 Coder",providerId:"qwen",model:"qwen3-coder-plus",contextWindowTokens:128e3,efforts:["low","medium"]}],defaultRoute:{profileId:"gpt-5-4",effort:"medium",fallbacks:[{profileId:"gemini-3-1-pro",effort:"medium"}]},botRoutes:{nova:{profileId:"gpt-5-4",effort:"high",fallbacks:[]},atlas:{profileId:"gemini-3-1-pro",effort:"high",fallbacks:[]},echo:{profileId:"deepseek-v4",effort:"medium",fallbacks:[]},forge:{profileId:"qwen-3",effort:"medium",fallbacks:[]}},scenarioRoutes:{}},M={nova:{agentId:"nova",usedTokens:48200,contextWindowTokens:1e6,remainingTokens:951800,breakdown:{system:12400,memory:6800,tools:9200,history:19800},items:[{id:"ctx-sys-1",category:"system",label:t?"System Prompt & Persona":"系统指令与角色人设",tokens:12400,preview:t?"Nova analyst guidelines, Canvas sandbox rules, Markdown style":"Nova 分析规范、画布沙箱安全约束与 Markdown 排版规则"},{id:"ctx-mem-1",category:"memory",label:t?"Persistent Markdown Memory":"持久化 Markdown 记忆",tokens:6800,preview:t?"Prefers crisp KPI cards & dual-theme contrast checks":"偏好简洁 KPI 指标卡，并自动校验深浅色模式对比度"},{id:"ctx-tool-1",category:"tools",label:t?"Canvas & Analytics Tool Schemas":"画布与分析工具定义",tokens:9200,preview:"canvas.create, canvas.update, usage.report, library.writeDoc"},{id:"ctx-hist-1",category:"history",label:t?"Recent Conversation Turns (12 msgs)":"近期对话上下文（12 条）",tokens:19800,preview:t?"Multi-model token usage summary & interactive chart spec":"本周多模型 Token 调用汇总与交互图表生成记录"}]},atlas:{agentId:"atlas",usedTokens:64500,contextWindowTokens:2e6,remainingTokens:1935500,breakdown:{system:14e3,memory:8200,tools:18400,history:23900},items:[{id:"ctx-atlas-sys",category:"system",label:t?"System Prompt & Safety Policy":"系统指令与安全策略",tokens:14e3,preview:t?"Approval-gated shell execution rules for boxd sandboxes":"boxd 沙箱命令审批规则与回滚保护机制"},{id:"ctx-atlas-mem",category:"memory",label:t?"Infrastructure Memory":"运维基础设施记忆",tokens:8200,preview:"boxd-ubuntu-24.04 · Tailcat P2P 18ms · Cloudflare R2 OTA"},{id:"ctx-atlas-tool",category:"tools",label:t?"boxd & CUA Tool Schemas":"boxd 与桌面操控工具定义",tokens:18400,preview:"boxd.status, boxd.exec, boxd.screenshot, cua.click"},{id:"ctx-atlas-hist",category:"history",label:t?"Session Transcript & Logs":"会话与容器日志上下文",tokens:23900,preview:"docker compose -f box/docker-compose.yml up -d --build"}]},echo:{agentId:"echo",usedTokens:29100,contextWindowTokens:256e3,remainingTokens:226900,breakdown:{system:9600,memory:4100,tools:5e3,history:10400},items:[{id:"ctx-echo-sys",category:"system",label:t?"Voice & Routing Instructions":"语音与路由控制指令",tokens:9600,preview:t?"Low-latency VAD call handling and model hot-switch rules":"低延迟 VAD 语音通话与单 Bot 模型热切规则"},{id:"ctx-echo-hist",category:"history",label:t?"Call Transcript (1m 17s)":"通话转写上下文（1 分 17 秒）",tokens:10400,preview:t?"Switched default route to Gemini 3.1 Pro":"主路由切换至 Gemini 3.1 Pro（GPT-5.4 兜底）"}]},forge:{agentId:"forge",usedTokens:35400,contextWindowTokens:128e3,remainingTokens:92600,breakdown:{system:11e3,memory:5200,tools:9800,history:9400}},squad:{agentId:"squad",usedTokens:18900,contextWindowTokens:1e6,remainingTokens:981100,breakdown:{system:8e3,memory:2400,tools:3100,history:5400}}},A={nova:t?`# Nova Memory

- Prefers crisp KPI cards & sandboxed interactive Canvas HTML.
- Always verifies both Light & Dark theme contrast.
- Default model: \`GPT-5.4\` (1M context).`:`# Nova 记忆

- 偏好生成简洁 KPI 指标卡与沙箱隔离的交互式画布。
- 每次输出前检查浅色与深色模式对比度。
- 默认模型：\`GPT-5.4\`（1M 上下文）。`,atlas:t?`# Atlas Memory

- Manages \`boxd-ubuntu-24.04\` over Tailcat P2P.
- Requires manual approval before restarting production containers.`:`# Atlas 记忆

- 经由 Tailcat P2P 管理 \`boxd-ubuntu-24.04\` 沙箱。
- 重启线上容器前必须发起人工审批卡片。`,echo:t?"# Echo Memory\n\n- Voice preference: `zh-CN-XiaoxiaoNeural` / `alloy`, speed 1.0×.\n- Keeps fallback route ready on `GPT-5.4`.":"# Echo 记忆\n\n- 默认音色：`晓晓 · 女声` / `alloy`，语速 1.0×。\n- 默认兜底路由：`GPT-5.4`。",forge:t?`# Forge Memory

- Tracks local Antigravity IDE ports & Vite previews.
- Strictly opt-in plugin UI gating.`:`# Forge 记忆

- 自动跟踪本机 Antigravity IDE 端口与 Vite 预览。
- 严格遵循按需插件化显示原则。`,squad:t?`# Launch Squad Notes

- All 7 OTA channels on Cloudflare R2 verified.`:`# 发布冲刺群备注

- Cloudflare R2 七端增量更新源校验通过。`},g=[{id:"notif-1",agentId:"atlas",type:"approval",title:t?"Atlas · Approval Needed":"Atlas · 等待审批",body:"docker compose up -d --build",createdAt:new Date(e-6*a).toISOString(),read:!1},{id:"notif-2",agentId:"echo",type:"message",title:t?"Echo · Voice Call Saved":"Echo · 通话记录已保存",body:t?"1m 17s call transcript ready":"1 分 17 秒转写记录已就绪",createdAt:new Date(e-18*a).toISOString(),read:!1}],f=[{id:"act-1",userId:"u-demo",agentId:"atlas",kind:"approval",title:t?"Approval pending for boxd rebuild":"boxd 容器重建等待审批",body:"docker compose -f box/docker-compose.yml up -d --build",status:"unread",createdAtMs:e-6*a,updatedAtMs:e-6*a}],x=[{id:"agy-remote",name:"Antigravity Remote",nameI18n:{zh:"反重力远程 (AGY Remote)",en:"Antigravity Remote"},description:t?"Auto-discover local Antigravity IDE ports & forward over Tailcat P2P.":"自动发现本机 Antigravity 端口并经由 Tailcat P2P 安全托管转发。",descriptionI18n:{zh:"自动发现本机 Antigravity 端口并经由 Tailcat P2P 安全托管转发。",en:"Auto-discover local Antigravity IDE ports & forward over Tailcat P2P."},icon:"monitor",category:"development",version:"1.1.0",author:"RokBot",experimental:!1,thirdParty:!1,removable:!0,enabled:!0,available:!0,running:!0,hasUi:!0,source:"builtin",capabilities:["workbench","ports","notifications"],permissions:["network:tailcat"],config:{keepAwake:!0},manifest:{workbenchTabs:[{id:"agy-remote",pluginId:"agy-remote",title:{zh:"Antigravity 远程",en:"Antigravity Remote"},icon:"monitor",uiPath:"./plugin-agy-demo.html",entryUrl:"./plugin-agy-demo.html"}]},updatedAtMs:e-2*o,createdAtMs:e-168*o},{id:"coding-workbench",name:"Coding Workbench",nameI18n:{zh:"编码工作台",en:"Coding Workbench"},description:t?"Run parallel coding sessions with isolated Git worktrees & live diff views.":"在独立 Git worktree 中并行驱动编码会话与实时 Diff 审阅。",descriptionI18n:{zh:"在独立 Git worktree 中并行驱动编码会话与实时 Diff 审阅。",en:"Run parallel coding sessions with isolated Git worktrees & live diff views."},icon:"terminal",category:"development",version:"1.0.0",author:"RokBot",experimental:!1,thirdParty:!1,removable:!0,enabled:!1,available:!0,running:!1,hasUi:!0,source:"builtin",capabilities:["workbench"],permissions:["fs:workspace"],config:{},manifest:null,updatedAtMs:e-5*o,createdAtMs:e-168*o}],I=x.map(p=>({id:p.id,name:p.nameI18n??p.name,description:p.descriptionI18n??p.description,version:p.version,author:p.author,icon:p.icon,category:p.category,builtin:!0,installed:!0,enabled:p.enabled,hasUi:p.hasUi})),k=[{id:"doc-1",agentId:"nova",title:t?"Weekly Model Benchmarks":"本周模型基准摘要",content:t?`# Benchmarks
- GPT-5.4: 82% cache hit
- Gemini 3.1 Pro: 360ms avg latency`:`# 基准摘要
- GPT-5.4：缓存命中 82%
- Gemini 3.1 Pro：平均延迟 360ms`,updatedAtMs:e-15*a}],S={nova:[{name:"usage-summary.json",size:1842,mimeType:"application/json",content:JSON.stringify({totalTokens:41e5,cacheHit:.78,requests:342},null,2),updatedAtMs:e-10*a}],atlas:[{name:"docker-compose.yml",size:924,mimeType:"application/yaml",content:`services:
  host:
    image: rokbot/host:0.1.24
  boxd:
    image: rokbot/boxd:0.1.24
`,updatedAtMs:e-40*a}]},T=t?"America/Los_Angeles":"Asia/Shanghai",P={[h]:[{id:"ann-demo-1",canvasId:h,userId:"u-demo",xPct:78,yPct:18,selector:"",comment:t?"[👍] Keep the Today / 7D / 30D segmented toggle — feels super crisp":"[👍] 保留今日 / 7 天 / 30 天切换胶囊，交互很顺手",status:"resolved",createdAtMs:e-14e4},{id:"ann-demo-2",canvasId:h,userId:"u-demo",xPct:48,yPct:68,selector:"rect:26,52,44,32",comment:`[👎] ${c}`,status:"open",createdAtMs:e-95e3}]},C={nova:[{id:"auto-nova-digest",agentId:"nova",name:t?"Weekday Morning Digest":"工作日早间简报",triggerType:"cron",cron:"0 9 * * 1-5",timeZone:T,prompt:t?"Summarize yesterday token usage & cache hit rate and refresh the interactive Canvas.":"汇总昨日多模型 Token 消耗、缓存命中率并刷新交互式画布。",enabled:!0,schedule:{kind:"cron",cron:"0 9 * * 1-5",timeZone:T},lastRunAtMs:e-3*o,lastRunStatus:"ok",createdAtMs:e-120*o,updatedAtMs:e-3*o},{id:"auto-nova-webhook",agentId:"nova",name:t?"Release Webhook Digest":"发布完成 Webhook 播报",triggerType:"webhook",prompt:t?"Parse release webhook payload and post a formatted changelog card.":"解析发版 Webhook 载荷并生成变更摘要卡片。",enabled:!0,schedule:{kind:"webhook"},lastRunAtMs:e-11*o,lastRunStatus:"ok",createdAtMs:e-96*o,updatedAtMs:e-11*o,webhook:{id:"wh-nova-release",targetUrl:"https://hooks.nova-store.test/deploy",headers:{"X-RokBot-Source":"release-ci","X-Env":"production"},secret:"rk_wh_demo_9f2a4c8e",secretPreview:"rk_wh_••••9f2a"}}],atlas:[{id:"auto-atlas-health",agentId:"atlas",name:t?"Daily boxd Health Check":"每日云电脑巡检",triggerType:"cron",cron:"30 8 * * *",timeZone:T,prompt:t?"Check boxd disk, RAM, and Tailcat latency; alert on anomalies.":"检查 boxd 磁盘、内存与 Tailcat 延迟，异常时发起提醒。",enabled:!0,schedule:{kind:"cron",cron:"30 8 * * *",timeZone:T},lastRunAtMs:e-5*o,lastRunStatus:"ok",createdAtMs:e-144*o,updatedAtMs:e-5*o}]},E={"auto-nova-digest":[{id:"run-nova-1",automationId:"auto-nova-digest",status:"ok",trigger:"schedule",startedAtMs:e-3*o,finishedAtMs:e-3*o+1840,durationMs:1840,summary:t?"Refreshed Token Analytics Canvas (4.1M tokens, 78% cache hit).":"已刷新用量分析画布（4.1M Token，缓存命中 78%）。"},{id:"run-nova-2",automationId:"auto-nova-digest",status:"ok",trigger:"schedule",startedAtMs:e-27*o,finishedAtMs:e-27*o+2110,durationMs:2110,summary:t?"Delivered morning digest with 338 calls and 0 errors.":"已发送早间简报：338 次调用，零错误。"}],"auto-nova-webhook":[{id:"run-wh-1",automationId:"auto-nova-webhook",status:"ok",trigger:"webhook",startedAtMs:e-11*o,finishedAtMs:e-11*o+760,durationMs:760,summary:t?"Processed deploy event for RokBot 0.3.":"已处理 RokBot 0.3 发版通知事件。"}],"auto-atlas-health":[{id:"run-atlas-1",automationId:"auto-atlas-health",status:"ok",trigger:"schedule",startedAtMs:e-5*o,finishedAtMs:e-5*o+1220,durationMs:1220,summary:t?"Disk 17%, RAM 1.3/4.0 GB, Tailcat 18ms.":"磁盘 17%，内存 1.3/4.0 GB，Tailcat 延迟 18ms。"}]},D=[{id:"wh-nova-release",agentId:"nova",automationId:"auto-nova-webhook",name:t?"Release CI Hook":"发布流水线通知 Hook",direction:"both",targetUrl:"https://hooks.nova-store.test/deploy",events:["release.published","routine.completed"],enabled:!0,inboundUrl:"https://demo.rokbot.local/hooks/auto-nova-webhook",lastDeliveryAtMs:e-11*o,lastStatus:200,createdAtMs:e-96*o,headers:{"X-RokBot-Source":"release-ci","X-Env":"production"}}];return{lang:s,agents:u,transcripts:b,canvases:{[h]:{id:h,agentId:"nova",title:l,html:d,visibility:"private",version:2,createdAtMs:e-3*a,updatedAtMs:e-6e4}},annotationsByCanvas:P,automationsByAgent:C,automationRunsById:E,webhooks:D,hostSettings:m,modelSummary:y,contextByAgent:M,memoryByAgent:A,voiceCalls:n,notifications:g,activityInbox:f,plugins:x,marketplace:I,docs:k,filesByAgent:S}}function G(s){const t=[];for(const e of s)e.enabled&&(e.id==="agy-remote"?t.push({id:"agy-remote",pluginId:"agy-remote",title:{zh:"Antigravity 远程",en:"Antigravity Remote"},icon:"monitor",uiPath:"./plugin-agy-demo.html",entryUrl:"./plugin-agy-demo.html"}):e.id==="coding-workbench"&&t.push({id:"coding-workbench",pluginId:"coding-workbench",title:{zh:"编码工作台",en:"Coding Workbench"},icon:"terminal",uiPath:"builtin://coding-workbench",entryUrl:"builtin://coding-workbench"}));return{ok:!0,themeTokens:{},slots:{},workbenchTabs:t,slashCommands:[],tools:[],plugins:s}}function O(s,t){const e=new Date,a=e.toISOString().slice(0,10),l=(s==="30d"?24:s==="7d"?6.5:1)*(t==="nova"?.39:t==="atlas"?.29:t==="echo"?.19:t==="forge"?.13:1),d=Math.round(24e5*l),c=Math.round(186e4*l),u=Math.round(124e4*l),i=Math.round(46e4*l),r=d+u,n=Math.max(4,Math.round(342*l)),b=s==="today"?"hour":"day",m=s==="30d"?14:s==="7d"?7:12,y=Array.from({length:m},(M,A)=>{const g=.65+(Math.sin(A*1.1)+1)/2*.7,f=Math.round(d/m*g),w=Math.round(u/m*g),x=Math.round(c/m*g),I=Math.round(i/m*g),k=new Date(e.getTime()-(m-1-A)*(b==="hour"?36e5:864e5)),S=b==="hour"?`${String(k.getHours()).padStart(2,"0")}:00`:k.toISOString().slice(5,10);return{start:k.toISOString(),end:new Date(k.getTime()+(b==="hour"?36e5:864e5)).toISOString(),label:S,requests:Math.max(1,Math.round(n/m*g)),errors:0,input:f,cached:x,cacheWrite:0,output:w,reasoning:I,total:f+w,cost:Number(((f+w)*18e-7).toFixed(4))}});return{version:2,timeZone:Intl.DateTimeFormat().resolvedOptions().timeZone||"UTC",generatedAt:e.toISOString(),today:a,range:{id:s==="30d"||s==="7d"||s==="today"?s:"today",from:y[0]?.start??e.toISOString(),to:e.toISOString(),days:s==="30d"?30:s==="7d"?7:1,unit:b},previous:null,filters:t?{agent:t}:{},priced:!0,currency:"USD",totals:{requests:n,errors:0,input:d,cached:c,cacheWrite:0,output:u,reasoning:i,total:r,cost:Number((r*18e-7).toFixed(4)),cacheHitRate:.991,avgDurationMs:340,avgTtftMs:300},previousTotals:null,changes:null,series:["gpt-5.4","gemini-3.1-pro","deepseek-chat-v4","qwen3-coder-plus"],buckets:y,dimensions:{agent:[{key:"nova",label:"Nova",requests:Math.round(n*.39),input:Math.round(d*.39),cached:Math.round(c*.39),cacheWrite:0,output:Math.round(u*.39),reasoning:Math.round(i*.39),total:Math.round(r*.39),cost:null},{key:"atlas",label:"Atlas",requests:Math.round(n*.29),input:Math.round(d*.29),cached:Math.round(c*.29),cacheWrite:0,output:Math.round(u*.29),reasoning:Math.round(i*.29),total:Math.round(r*.29),cost:null},{key:"echo",label:"Echo",requests:Math.round(n*.19),input:Math.round(d*.19),cached:Math.round(c*.19),cacheWrite:0,output:Math.round(u*.19),reasoning:Math.round(i*.19),total:Math.round(r*.19),cost:null},{key:"forge",label:"Forge",requests:Math.round(n*.13),input:Math.round(d*.13),cached:Math.round(c*.13),cacheWrite:0,output:Math.round(u*.13),reasoning:Math.round(i*.13),total:Math.round(r*.13),cost:null}],model:[{key:"gpt-5.4",label:"GPT-5.4",requests:Math.round(n*.4),input:Math.round(d*.4),cached:Math.round(c*.4),cacheWrite:0,output:Math.round(u*.4),reasoning:Math.round(i*.4),total:Math.round(r*.4),cost:null},{key:"gemini-3.1-pro",label:"Gemini 3.1 Pro",requests:Math.round(n*.3),input:Math.round(d*.3),cached:Math.round(c*.3),cacheWrite:0,output:Math.round(u*.3),reasoning:Math.round(i*.3),total:Math.round(r*.3),cost:null}],provider:[],profile:[],kind:[],user:[],status:[]},options:{agent:[{key:"nova",label:"Nova",requests:Math.round(n*.39)},{key:"atlas",label:"Atlas",requests:Math.round(n*.29)},{key:"echo",label:"Echo",requests:Math.round(n*.19)},{key:"forge",label:"Forge",requests:Math.round(n*.13)}],model:[],provider:[],profile:[],kind:[],user:[],status:[]},recorded:{rows:n,agent:n,duration:n,status:n,profile:n},requests:{total:n,offset:0,limit:20,items:[{id:"demo-req-1",at:new Date(e.getTime()-2*6e4).toISOString(),kind:"chat",model:"gpt-5.4",agentId:"nova",agent:"Nova",userId:"u-demo",user:"Alex",profileId:"prof-gpt54",profile:"GPT-5.4",providerId:"openai",provider:"OpenAI",effort:"medium",input:128400,cached:102720,cacheWrite:0,output:3860,reasoning:640,total:132260,durationMs:42500,ttftMs:420,generationMs:42080,cacheHitRate:.8,outputTokensPerSec:91.7,totalTokensPerSec:3143.1,status:"ok",error:null,cost:.042,requestId:"req-demo-1"},{id:"demo-req-2",at:new Date(e.getTime()-9*6e4).toISOString(),kind:"chat",model:"gemini-3.1-pro",agentId:"atlas",agent:"Atlas",userId:"u-demo",user:"Alex",profileId:"prof-gemini",profile:"Gemini 3.1 Pro",providerId:"google",provider:"Google",effort:"high",input:64200,cached:48150,cacheWrite:0,output:2140,reasoning:320,total:66340,durationMs:28600,ttftMs:310,generationMs:28290,cacheHitRate:.75,outputTokensPerSec:75.6,totalTokensPerSec:2345,status:"ok",error:null,cost:.019,requestId:"req-demo-2"},{id:"demo-req-3",at:new Date(e.getTime()-18*6e4).toISOString(),kind:"suggestions",model:"deepseek-chat-v4",agentId:"echo",agent:"Echo",userId:"u-demo",user:"Alex",profileId:"prof-deepseek",profile:"DeepSeek V4",providerId:"deepseek",provider:"DeepSeek",effort:"low",input:9800,cached:0,cacheWrite:0,output:420,reasoning:0,total:10220,durationMs:6800,ttftMs:540,generationMs:6260,cacheHitRate:0,outputTokensPerSec:67.1,totalTokensPerSec:1632.6,status:"ok",error:null,cost:.002,requestId:"req-demo-3"},{id:"demo-req-4",at:new Date(e.getTime()-35*6e4).toISOString(),kind:"automation",model:"qwen3-coder-plus",agentId:"forge",agent:"Forge",userId:"u-demo",user:"Alex",profileId:"prof-qwen",profile:"Qwen3 Coder Plus",providerId:"dashscope",provider:"DashScope",effort:"medium",input:42500,cached:31875,cacheWrite:0,output:1580,reasoning:210,total:44080,durationMs:18200,ttftMs:390,generationMs:17810,cacheHitRate:.75,outputTokensPerSec:88.7,totalTokensPerSec:2475,status:"ok",error:null,cost:.0085,requestId:"req-demo-4"},{id:"demo-req-5",at:new Date(e.getTime()-52*6e4).toISOString(),kind:"voice",model:"gpt-5.4",agentId:"nova",agent:"Nova",userId:"u-demo",user:"Alex",profileId:"prof-gpt54",profile:"GPT-5.4",providerId:"openai",provider:"OpenAI",effort:"low",input:18900,cached:12285,cacheWrite:0,output:760,reasoning:0,total:19660,durationMs:7400,ttftMs:240,generationMs:7160,cacheHitRate:.65,outputTokensPerSec:106.1,totalTokensPerSec:2745.8,status:"ok",error:null,cost:.0062,requestId:"req-demo-5"}].filter(M=>!t||M.agentId===t)}}}const U={callId:"call-demo-030-cody",agentNameZh:"研发助手",agentNameEn:"Cody",agentTitleZh:"发布值班与语音协同",agentTitleEn:"Release On-Call & Voice",avatarColor:"#FB7185",reasonZh:"支付回调超时，要先暂停发布吗？",reasonEn:"Payment callback timed out — pause release?",botOpeningZh:"支付回调 p99 升到 4.8s，我建议先暂停灰—",botOpeningEn:"Payment callback p99 spiked to 4.8s — I suggest pausing—",userBargeInZh:"先别发，跑完回归测试再说",userBargeInEn:"Hold deploy — run regression tests first",zeroDroppedPillZh:"前几个字不漏",zeroDroppedPillEn:"Zero dropped words",workerTitleZh:"后台语音工单 #VW-104",workerTitleEn:"Background Voice Worker #VW-104",workerSummaryZh:"已独立派发回归测试任务，主对话记录保持干净无刷屏。",workerSummaryEn:"Dispatched regression suite in an isolated worker — main chat stays clean."},v={projectZh:"星云商城 v3.0",projectEn:"Nova Store v3.0",progressChipZh:"进展如何",progressChipEn:"How's it going?",casualChipZh:"顺便帮我拟个发布会标题",casualChipEn:"Brainstorm a launch tagline",routingBadgeZh:"191ms 分流",routingBadgeEn:"191ms routing",routingMs:191,steps:[{labelZh:"正在编译商品与结算组件…",labelEn:"Bundling catalog & checkout UI…",progress:38},{labelZh:"正在校验支付回调路由…",labelEn:"Verifying payment callback routes…",progress:64},{labelZh:"正在生成多端发布产物包…",labelEn:"Packaging cross-platform build…",progress:86}]},B={dashboardTitleZh:"星云商城 v3.0",dashboardTitleEn:"Nova Store v3.0",filterLabelZh:"近 7 天",filterLabelEn:"Last 7 days",exportLabelZh:"导出周报",exportLabelEn:"Export report",narrationZh:"“点这筛近 7 天，再点导出周报”",narrationEn:'"Filter last 7 days, then export weekly report"',memoryRecallZh:"同屏记忆召回 · 第 2 帧转化率 6.8%",memoryRecallEn:"Screen Memory · Recalled 6.8% conversion from frame #2",skillTitleZh:"星云商城周报导出",skillTitleEn:"Nova Store Weekly Report Export",steps:[{step:1,titleZh:"打开数据看板",titleEn:"Open Store Dashboard",detailZh:"定位到星云商城 v3.0 运营总览视图。",detailEn:"Navigate to the Nova Store v3.0 analytics overview."},{step:2,titleZh:"筛选近 7 天",titleEn:"Select Last 7 Days",detailZh:"点击右上角时间筛选器，锁定最近 7 天窗口。",detailEn:"Click the top-right range pill to lock the 7-day window."},{step:3,titleZh:"导出周报 CSV",titleEn:"Export Weekly Report",detailZh:"点击「导出周报」按钮并附带转化率摘要（6.8%）。",detailEn:"Click Export report and attach the conversion summary (6.8%)."}]},W={main:{id:"main",labelZh:"主线程",labelEn:"Main Thread",usedTokens:42600,windowTokens:2e5,breakdown:{system:9800,memory:6400,tools:7200,history:19200},noteZh:"仅承载前台对话与意图分流，长任务日志已完全隔离。",noteEn:"Dedicated to instant frontdesk chat & routing; heavy tool logs stay isolated."},worker:{id:"worker",labelZh:"后台工作线程",labelEn:"Background Worker",usedTokens:96400,windowTokens:2e5,breakdown:{system:8200,memory:4800,tools:21400,history:62e3},noteZh:"运行星云商城 v3.0 构建与回归测试，可独立压缩不影响主线程。",noteEn:"Runs Nova Store v3.0 build & tests; compacts independently without touching Main."}},N={cacheHitRatePct:99.1,ttftSeconds:.3,roles:[{key:"main",labelZh:"主线程",labelEn:"Main",pct:54,color:"#2563EB"},{key:"worker",labelZh:"后台工作",labelEn:"Worker",pct:38,color:"#10B981"},{key:"routing",labelZh:"分流路由",labelEn:"Routing",pct:8,color:"#F97316"}]};function Z(s,t){const e=v.steps[s%v.steps.length]??v.steps[0];return t==="en"?`**[191ms routing]** **${v.projectEn}** is **${e.progress}%** done — ${e.labelEn} Your chat stays completely unblocked.`:`**[191ms 分流]** **${v.projectZh}** 当前进度 **${e.progress}%** —— ${e.labelZh} 主对话完全不堵塞，你可以随时继续聊。`}function $(s,t){return t==="en"?`**[191ms routing]** While **${v.projectEn}** keeps building in the background, here are 3 launch taglines for "${s.slice(0,32)}":

1. **Ship smarter, never wait.**
2. **Two brains. Zero lag.**
3. **Talk, draw, delegate — live.**`:`**[191ms 分流]** **${v.projectZh}** 仍在后台并行构建中，先给你 3 个标题备选（针对「${s.slice(0,24)}」）：

1. **双脑并行，秒回不堵塞**
2. **边讲边画，看一遍就学会**
3. **随叫随到，有事直接来电**`}export{v as D,R as a,O as b,q as c,G as d,Z as e,$ as f,W as g,N as h,U as i,B as j};
