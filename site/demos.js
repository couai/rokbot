// RokBot Interactive Product Demos Engine
// 5 real HTML/CSS/JS interactive simulations with fake pointer autoplay,
// instant visitor takeover, IntersectionObserver viewport pause/resume,
// bilingual zh/en reactivity, and prefers-reduced-motion support.
(function () {
  'use strict';
  var $ = function (s, r) { return (r || document).querySelector(s); };
  var $$ = function (s, r) { return Array.prototype.slice.call((r || document).querySelectorAll(s)); };
  var root = document.documentElement;
  var stage = $('#demoStage');
  if (!stage) return;

  var reduceMQ = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : { matches: false };
  var motionOK = function () { return !reduceMQ.matches; };
  var lang = function () { return root.dataset.lang === 'en' ? 'en' : 'zh'; };
  var icoSvg = function (name, cls) {
    return '<svg class="ico ' + (cls || 'ico-14') + '" aria-hidden="true"><use href="#i-' + name + '"></use></svg>';
  };

  // ---------- Copy Dictionary ----------
  var COPY = {
    zh: {
      pause: '暂停演示',
      resume: '继续演示',
      captions: {
        android: 'Android 原生会话列表按「待处理、进行中、未读、已读」四组折叠。点击分组可折叠/展开，点击任意 Bot 查看状态或标记已读，新消息会自动置顶弹入。',
        chat: 'Bot 边打字流式回复，遇到风险操作自动弹出原生审批卡片。你可以直接点击「本次允许」看它执行并生成 16:9 图片，或点「拒绝」取消操作。',
        vnc: 'Host 内置 Linux 执行桌面（rokbot-box）。观察 Bot 自主移动鼠标和输入命令，点击「接管操作」即可亲自在沙盒终端里敲命令或点击浏览器。',
        models: '切换主模型与思考强度，点击「模拟 429 限流」体验主模型在首字输出前无感切换至备用链，已输出内容后绝不重复调用工具。',
        auto: 'Host 内置本地 cron 计时器按时间轴触发例行巡检，同时支持 HMAC-SHA256 签名校验（±5 分钟）的 Webhook 外部触发入口。',
        coding: '【实验性质】在 Bot 对话卡片直接展开页内 Orca 浮动抽屉，不离开主对话即可审批工具、审阅 Diff 行级批注、切换 Codex/Claude/Antigravity 或操作 Worktree 终端。'
      },
      groups: { pending: '待处理', working: '进行中', unread: '未读', read: '已读' },
      bots: {
        deploy: { name: '部署助手', msg: '要现在把 host 部署到 mini 吗？', detail: '等待你在选项卡片中确认发布目标节点。' },
        review: { name: '代码审查', msg: '需要你允许运行 git push', detail: '自动审查已拦截 git push origin fix/list，等待批准。' },
        data: { name: '数据整理', msg: '正在整理 11 月的报表...', detail: '正在沙盒中运行 pandas 汇总脚本（第 3/4 步）。' },
        crawl: { name: '网页抓取', msg: '抓取第 7/10 页', detail: '正在提取价格变动并写入 /workspace/prices.csv。' },
        daily: { name: '日报', msg: '今天的日报已经写好了', detail: '已整理 10 条技术动态与 3 项跟进事项。' },
        travel: { name: '旅行规划', msg: '东京 5 日行程已更新', detail: '已按预算更新交通换乘与酒店清单。' },
        ops: { name: '运维助手', msg: 'NAS 磁盘占用 61%，备份正常', detail: '最近一次巡检 03:00 完成，无异常告警。' }
      },
      evDone: '已完成并移入「未读」',
      evRead: '已阅读并移入「已读」',
      evNew: '新审批请求弹入「待处理」',
      evReset: '已重置四组初始状态',
      chatUser: '把 fix/list 分支推到远端，再帮我画一张 16:9 的海边日落发布海报。',
      chatThink: '好的，我先检查当前分支并准备推送到远端仓库 origin/fix/list。',
      chatApproved: '已允许执行 · Exit code: 0 (pushed 3 commits to fix/list)',
      chatDenied: '已拒绝 git push · 已取消远端推送，保留本地改动。',
      chatImgText: '推送已完成！接下来为你生成 16:9 海边日落主题海报：',
      chatDenyFollow: '已按你的要求取消推送。需要我先生成海报，还是先查看 diff？',
      allowBtn: '本次允许',
      denyBtn: '拒绝',
      vncBotMode: 'Bot 自主操作中',
      vncHumanMode: '你正在接管桌面',
      vncTakeBtn: '接管操作',
      vncHandBtn: '交还给 Bot',
      vncReady: '人工接管已开启：可以直接在下方终端输入命令（如 ls、uptime、uname -a）按回车，或点击浏览器刷新图表。',
      vncBack: '已交还控制权：Bot 光标恢复自动巡检。',
      modelIdle: '就绪',
      modelTrying: '请求中...',
      modelErr: '429 限流 (0 tok)',
      modelOk: '200 OK · 流式输出',
      modelStreamOk: '主模型首字前 429，12ms 内无感切换至备用模型 #1，已锁定本轮输出防止重复工具调用。',
      cronWait: '等待',
      cronRun: '运行中',
      cronDone: '已完成',
      whReady: '等待触发',
      whPass: '通过'
    },
    en: {
      pause: 'Pause demo',
      resume: 'Resume demo',
      captions: {
        android: 'Native Android bot list collapses into 4 live groups: Needs attention, In progress, Unread, and Read. Click headers to fold, click any Bot to inspect or mark read.',
        chat: 'Watch the Bot stream a reply, trigger a native Approval Card for a risky shell command (try clicking Allow once or Deny!), and return a generated 16:9 image attachment.',
        vnc: 'Live view of the Linux execution desktop (rokbot-box). Watch the Bot move its cursor and type shell commands — click Take Over to type in the terminal yourself.',
        models: 'Pick a primary model and reasoning effort, then click Simulate 429 to watch zero-token pre-stream failover cascade cleanly to Fallback #1 without duplicate tool calls.',
        auto: 'Built-in local cron scheduler fires Bot routines on time with single-flight locking, paired with HMAC-SHA256 (±5 min) signed Webhook triggers.',
        coding: '[Experimental] Click the inline session card in chat to slide open the floating Orca drawer without leaving the conversation — approve commands, review diffs inline, switch engines, or run terminal checks.'
      },
      groups: { pending: 'Needs attention', working: 'In progress', unread: 'Unread', read: 'Read' },
      bots: {
        deploy: { name: 'Deploy Bot', msg: 'Deploy host to mini now?', detail: 'Waiting for your confirmation on target deployment node.' },
        review: { name: 'Code Review', msg: 'Needs approval for git push', detail: 'Auto-review paused git push origin fix/list for your decision.' },
        data: { name: 'Data Prep', msg: 'Compiling November report...', detail: 'Running pandas aggregation inside /workspace (step 3/4).' },
        crawl: { name: 'Price Watch', msg: 'Fetching page 7/10...', detail: 'Extracting pricing deltas into /workspace/prices.csv.' },
        daily: { name: 'Daily Brief', msg: 'Today’s digest is ready', detail: 'Summarized 10 engineering updates and 3 action items.' },
        travel: { name: 'Trip Planner', msg: 'Tokyo 5-day itinerary updated', detail: 'Transit passes and hotel comparisons refreshed.' },
        ops: { name: 'Ops Monitor', msg: 'NAS disk 61%, backup OK', detail: 'Latest routine check finished at 03:00 with zero alerts.' }
      },
      evDone: 'finished → moved to Unread',
      evRead: 'opened → moved to Read',
      evNew: 'new alert popped into Needs attention',
      evReset: 'reset all 4 groups',
      chatUser: 'Push fix/list to origin, then generate a 16:9 seaside sunset poster.',
      chatThink: 'Sure — checking local commits and preparing to push branch fix/list to origin.',
      chatApproved: 'Allowed once · Exit code: 0 (pushed 3 commits to fix/list)',
      chatDenied: 'Denied · Cancelled git push, local branch untouched.',
      chatImgText: 'Push succeeded! Here is your generated 16:9 seaside sunset visual:',
      chatDenyFollow: 'Push cancelled as requested. Want me to generate the poster anyway or inspect the diff?',
      allowBtn: 'Allow once',
      denyBtn: 'Deny',
      vncBotMode: 'Bot autonomous',
      vncHumanMode: 'Human takeover active',
      vncTakeBtn: 'Take over',
      vncHandBtn: 'Hand back to Bot',
      vncReady: 'Takeover active: type a command in the terminal below (try ls, uptime, uname -a) or click Refresh in the browser.',
      vncBack: 'Control returned: Bot cursor resumed autonomous run.',
      modelIdle: 'Standby',
      modelTrying: 'Calling...',
      modelErr: '429 Rate Limit (0 tok)',
      modelOk: '200 OK · Streaming',
      modelStreamOk: 'Primary hit 429 before first token; switched to Fallback #1 in 12ms and locked mid-stream.',
      cronWait: 'Scheduled',
      cronRun: 'Running',
      cronDone: 'Done',
      whReady: 'Waiting',
      whPass: 'OK'
    }
  };
  var t = function (k) { return COPY[lang()][k]; };

  // ---------- Stage Tabs & Runner ----------
  var activeTab = 'android';
  var tabs = $$('#demoTabs [role="tab"]');
  var panes = $$('.demo-pane[data-demo-pane]');
  var captionEl = $('#demoCaption');
  var toggleBtn = $('#demoToggle');
  var toggleTxt = $('#demoToggleTxt');
  var pointerEl = $('#demoPointer');

  var STOP = {};
  var sleep = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };

  var stageVisible = false;
  var runner = (function () {
    var gen = 0, running = false, hovered = false, held = false, resumeTimer = null;
    var r = {
      paused: false,
      active: function () { return stageVisible && !hovered && !held && !r.paused && !document.hidden && motionOK(); },
      wait: function (ms, g) {
        return (async function () {
          var left = ms, last = performance.now();
          while (left > 0) {
            if (g !== gen) throw STOP;
            await sleep(Math.min(50, left));
            var now = performance.now();
            if (r.active()) left -= (now - last);
            last = now;
          }
          if (g !== gen) throw STOP;
        })();
      },
      start: function () {
        if (running || !r.active()) return;
        running = true;
        var g = ++gen;
        (async function () {
          try {
            for (;;) await playCurrentTab(g);
          } catch (err) {
            if (err !== STOP) console.error(err);
          } finally {
            if (g === gen) running = false;
            pointer.hide();
          }
        })();
      },
      stop: function () { gen += 1; running = false; pointer.hide(); },
      interrupt: function () {
        if (!motionOK()) return;
        r.stop();
        held = true;
        clearTimeout(resumeTimer);
        resumeTimer = setTimeout(function () { held = false; r.start(); }, 14000);
      },
      setHover: function (h) { hovered = h; if (!h) setTimeout(r.start, 600); },
      toggle: function () {
        r.paused = !r.paused;
        if (r.paused) r.stop();
        else { held = false; r.start(); }
        paintToggle();
      }
    };
    return r;
  })();

  var pointer = {
    hide: function () { if (pointerEl) pointerEl.classList.remove('is-on'); },
    move: async function (el, g, ms) {
      if (!pointerEl || !el || !el.getClientRects().length) return;
      var sb = stage.getBoundingClientRect();
      var rc = el.getBoundingClientRect();
      var x = rc.left - sb.left + rc.width * 0.5;
      var y = rc.top - sb.top + rc.height * 0.55;
      pointerEl.classList.add('is-on');
      pointerEl.style.transform = 'translate(' + x.toFixed(1) + 'px,' + y.toFixed(1) + 'px)';
      await runner.wait(ms || 720, g);
    },
    click: async function (el, g) {
      if (!el || !el.getClientRects().length) return;
      await pointer.move(el, g);
      pointerEl.classList.remove('is-click');
      void pointerEl.offsetWidth;
      pointerEl.classList.add('is-click');
      el.classList.add('is-pressed');
      await runner.wait(170, g);
      el.classList.remove('is-pressed');
      el.click();
      await runner.wait(260, g);
    }
  };

  function paintToggle() {
    if (!toggleBtn || !toggleTxt) return;
    toggleBtn.hidden = !motionOK();
    toggleBtn.setAttribute('aria-pressed', String(runner.paused));
    toggleTxt.textContent = t(runner.paused ? 'resume' : 'pause');
  }

  function selectTab(id, fromUser) {
    activeTab = id;
    tabs.forEach(function (btn) {
      var on = btn.dataset.demoTab === id;
      btn.setAttribute('aria-selected', String(on));
      btn.tabIndex = on ? 0 : -1;
    });
    panes.forEach(function (pane) {
      pane.classList.toggle('is-active', pane.dataset.demoPane === id);
    });
    if (captionEl) captionEl.textContent = COPY[lang()].captions[id];
    if (fromUser) {
      runner.stop();
      setTimeout(function () { if (!runner.paused) runner.start(); }, 1800);
    }
  }

  tabs.forEach(function (btn) {
    btn.addEventListener('click', function (e) {
      selectTab(btn.dataset.demoTab, e.isTrusted);
    });
  });

  // ==========================================================
  // DEMO 1: Android Native 4-Group Bot List
  // ==========================================================
  var A_INIT = [
    { id: 'deploy', group: 'pending', color: 'c-blue', time: '5:08 PM' },
    { id: 'review', group: 'pending', color: 'c-green', time: '4:31 PM' },
    { id: 'data', group: 'working', color: 'c-amber', time: '5:10 PM' },
    { id: 'crawl', group: 'working', color: 'c-orange', time: '4:46 PM' },
    { id: 'daily', group: 'unread', color: 'c-coral', time: '5:03 PM' },
    { id: 'travel', group: 'read', color: 'c-teal', time: '3:11 PM' },
    { id: 'ops', group: 'read', color: 'c-indigo', time: '1:20 PM' }
  ];
  var aBots = A_INIT.map(function (b) { return Object.assign({}, b); });
  var aCollapsed = { pending: false, working: false, unread: false, read: false };
  var aSelected = 'review';
  var aEvents = [];
  var aLastNewId = null;

  function nowClock() {
    var d = new Date();
    return ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2);
  }
  function pushAndroidEvent(text) {
    aEvents.unshift({ t: nowClock(), text: text });
    if (aEvents.length > 5) aEvents.pop();
  }

  function renderAndroid() {
    var scroll = $('#androidBotScroll');
    if (!scroll) return;
    var G = ['pending', 'working', 'unread', 'read'];
    var L = COPY[lang()];
    scroll.innerHTML = '';

    var pendingCount = aBots.filter(function (b) { return b.group === 'pending'; }).length;
    var badge = $('#androidBellBadge');
    if (badge) {
      badge.textContent = String(pendingCount);
      badge.hidden = pendingCount === 0;
    }

    G.forEach(function (gk) {
      var list = aBots.filter(function (b) { return b.group === gk; });
      var wrap = document.createElement('div');
      wrap.className = 'bot-group' + (aCollapsed[gk] ? ' is-collapsed' : '');
      wrap.dataset.group = gk;

      var head = document.createElement('button');
      head.type = 'button';
      head.className = 'bot-group-head';
      head.dataset.groupToggle = gk;
      head.innerHTML = '<span>' + L.groups[gk] + '</span><span class="bot-group-chev">' + icoSvg('chevron-down', 'ico-12') + '</span><span class="bot-group-cnt">' + list.length + '</span>';
      wrap.appendChild(head);

      var ul = document.createElement('div');
      ul.className = 'bot-group-list';
      list.forEach(function (b) {
        var meta = L.bots[b.id];
        var item = document.createElement('button');
        item.type = 'button';
        item.className = 'bot-item' + (aSelected === b.id ? ' is-selected' : '') + (aLastNewId === b.id ? ' is-entering' : '');
        item.dataset.botId = b.id;

        var statusDot = '';
        if (gk === 'working') statusDot = '<i class="bot-status-badge is-working"></i>';
        else if (gk === 'pending') statusDot = '<i class="bot-status-badge is-pending"></i>';

        var rightDot = '';
        if (gk === 'unread') rightDot = '<i class="bot-dot is-unread"></i>';
        else if (gk === 'pending') rightDot = '<i class="bot-dot is-pending"></i>';

        item.innerHTML =
          '<span class="bot-blob ' + b.color + '">' + statusDot + '</span>' +
          '<span class="bot-meta"><span class="bot-name">' + meta.name + '</span><span class="bot-msg">' + meta.msg + '</span></span>' +
          '<span class="bot-right"><span class="bot-time">' + b.time + '</span>' + rightDot + '</span>';
        ul.appendChild(item);
      });
      wrap.appendChild(ul);
      scroll.appendChild(wrap);
    });
    aLastNewId = null;

    // Render Inspector Preview
    var cur = aBots.find(function (b) { return b.id === aSelected; }) || aBots[0];
    var curMeta = L.bots[cur.id];
    var pvName = $('#androidPreviewName');
    var pvGroup = $('#androidPreviewGroup');
    var pvMsg = $('#androidPreviewMsg');
    var pvBlob = $('#androidPreviewBlob');
    if (pvName) pvName.textContent = curMeta.name;
    if (pvMsg) pvMsg.textContent = curMeta.detail;
    if (pvGroup) {
      pvGroup.textContent = L.groups[cur.group];
      pvGroup.className = 'sim-group-tag g-' + cur.group;
    }
    if (pvBlob) pvBlob.className = 'bot-blob ' + cur.color;

    var feed = $('#androidEventFeed');
    if (feed) {
      feed.innerHTML = aEvents.map(function (ev) {
        return '<li><span class="ev-t">' + ev.t + '</span><span>' + ev.text + '</span></li>';
      }).join('');
    }
  }

  function advanceAndroidStatus() {
    var L = COPY[lang()];
    var working = aBots.find(function (b) { return b.group === 'working'; });
    if (working) {
      working.group = 'unread';
      working.time = nowClock();
      aSelected = working.id;
      aLastNewId = working.id;
      aCollapsed.unread = false;
      pushAndroidEvent(L.bots[working.id].name + ' ' + L.evDone);
    } else {
      var readOne = aBots.find(function (b) { return b.group === 'read'; });
      if (readOne) {
        readOne.group = 'pending';
        readOne.time = nowClock();
        aSelected = readOne.id;
        aLastNewId = readOne.id;
        aCollapsed.pending = false;
        pushAndroidEvent(L.bots[readOne.id].name + ' ' + L.evNew);
      } else {
        aBots = A_INIT.map(function (b) { return Object.assign({}, b); });
        pushAndroidEvent(L.evReset);
      }
    }
    renderAndroid();
  }

  var aScrollEl = $('#androidBotScroll');
  if (aScrollEl) {
    aScrollEl.addEventListener('click', function (e) {
      var gh = e.target.closest('[data-group-toggle]');
      if (gh) {
        var gk = gh.dataset.groupToggle;
        aCollapsed[gk] = !aCollapsed[gk];
        renderAndroid();
        return;
      }
      var bi = e.target.closest('[data-bot-id]');
      if (bi) {
        var id = bi.dataset.botId;
        var b = aBots.find(function (x) { return x.id === id; });
        if (!b) return;
        aSelected = id;
        if (b.group === 'unread') {
          b.group = 'read';
          aLastNewId = id;
          pushAndroidEvent(COPY[lang()].bots[id].name + ' ' + COPY[lang()].evRead);
        }
        renderAndroid();
      }
    });
  }
  $('#androidSimEventBtn') && $('#androidSimEventBtn').addEventListener('click', advanceAndroidStatus);
  $('#androidResetBtn') && $('#androidResetBtn').addEventListener('click', function () {
    aBots = A_INIT.map(function (b) { return Object.assign({}, b); });
    aCollapsed = { pending: false, working: false, unread: false, read: false };
    aSelected = 'review';
    pushAndroidEvent(COPY[lang()].evReset);
    renderAndroid();
  });

  // ==========================================================
  // DEMO 2: Chat Streaming + Approval Card + Image Generation
  // ==========================================================
  var chatBody = $('#simChatBody');
  var chatSteps = $$('#simChatSteps .sim-step-item');
  var chatState = { stage: 'idle', decision: null };

  function setChatStep(idx) {
    chatSteps.forEach(function (el, i) {
      el.classList.toggle('is-done', i < idx);
      el.classList.toggle('is-now', i === idx);
    });
  }

  function buildApprovalCard() {
    var L = COPY[lang()];
    var card = document.createElement('div');
    card.className = 'approval-card';
    card.id = 'simApprovalCard';
    card.innerHTML =
      '<div class="approval-kicker">' + icoSvg('monitor', 'ico-15') + '<span>Computer · Your Desktop</span></div>' +
      '<div class="approval-title">' + (lang() === 'en' ? 'Shell command approval' : '等待确认终端命令') + '</div>' +
      '<div class="approval-sub">' + (lang() === 'en' ? 'Auto-review flagged a remote git push' : '自动审查拦截了远端推送操作，等待你确认') + '</div>' +
      '<div class="approval-cmd">git push origin fix/list</div>' +
      '<div class="approval-btns">' +
        '<button type="button" class="btn-deny" id="simDenyBtn">' + L.denyBtn + '</button>' +
        '<button type="button" class="btn-allow" id="simAllowBtn">' + L.allowBtn + '</button>' +
      '</div>';
    return card;
  }

  function buildSunsetCard() {
    var wrap = document.createElement('div');
    wrap.className = 'gen-img-card';
    wrap.innerHTML =
      '<div class="gen-sunset-canvas">' +
        '<div class="gen-sun"></div>' +
        '<svg class="gen-hills" viewBox="0 0 360 202" preserveAspectRatio="none" aria-hidden="true">' +
          '<path d="M0 150 Q70 118 145 142 T300 132 L360 144 L360 202 L0 202 Z" fill="#2C2C2E" opacity="0.82"/>' +
          '<path d="M0 166 Q95 140 190 158 T360 152 L360 202 L0 202 Z" fill="#1C1C1E"/>' +
          '<path d="M138 176 L222 176 L205 196 L155 196 Z" fill="rgba(255,255,255,0.18)"/>' +
        '</svg>' +
        '<span class="gen-badge">16:9 · 1536×1024</span>' +
      '</div>' +
      '<div class="gen-img-meta"><span>sunset-release-poster.webp</span><span>GenerateImage · 3.4s</span></div>';
    return wrap;
  }

  function handleApprovalDecision(approved) {
    if (chatState.decision) return;
    chatState.decision = approved ? 'allow' : 'deny';
    var card = $('#simApprovalCard');
    var L = COPY[lang()];
    if (card) {
      card.classList.add(approved ? 'is-approved' : 'is-denied');
      var btns = $('.approval-btns', card);
      if (btns) {
        btns.innerHTML = '<span class="approval-verdict ' + (approved ? 'ok' : 'no') + '">' + icoSvg(approved ? 'check-circle' : 'x-circle', 'ico-14') + '<span>' + (approved ? L.chatApproved : L.chatDenied) + '</span></span>';
      }
    }
    if (approved) {
      setChatStep(3);
      var b1 = document.createElement('div');
      b1.className = 'chat-bubble-bot';
      b1.textContent = L.chatImgText;
      chatBody.appendChild(b1);
      chatBody.appendChild(buildSunsetCard());
      chatBody.scrollTop = chatBody.scrollHeight;
      setTimeout(function () { setChatStep(4); }, 500);
    } else {
      setChatStep(4);
      var b2 = document.createElement('div');
      b2.className = 'chat-bubble-bot';
      b2.textContent = L.chatDenyFollow;
      chatBody.appendChild(b2);
      chatBody.scrollTop = chatBody.scrollHeight;
    }
  }

  function renderChatStaticFinal() {
    if (!chatBody) return;
    var L = COPY[lang()];
    chatState.decision = null;
    chatBody.innerHTML = '';
    var u = document.createElement('div');
    u.className = 'chat-bubble-user';
    u.textContent = L.chatUser;
    var b = document.createElement('div');
    b.className = 'chat-bubble-bot';
    b.textContent = L.chatThink;
    chatBody.appendChild(u);
    chatBody.appendChild(b);
    chatBody.appendChild(buildApprovalCard());
    wireApprovalButtons();
    setChatStep(2);
  }

  function wireApprovalButtons() {
    var allow = $('#simAllowBtn');
    var deny = $('#simDenyBtn');
    if (allow) allow.addEventListener('click', function () { handleApprovalDecision(true); });
    if (deny) deny.addEventListener('click', function () { handleApprovalDecision(false); });
  }

  async function runChatSequence(g, waitFn) {
    if (!chatBody) return;
    var L = COPY[lang()];
    chatState.decision = null;
    chatBody.innerHTML = '';
    setChatStep(0);

    var u = document.createElement('div');
    u.className = 'chat-bubble-user';
    u.textContent = L.chatUser;
    chatBody.appendChild(u);
    await waitFn(650, g);

    setChatStep(1);
    var b = document.createElement('div');
    b.className = 'chat-bubble-bot';
    chatBody.appendChild(b);
    var chars = Array.from(L.chatThink);
    for (var i = 0; i < chars.length; i += 2) {
      b.innerHTML = chars.slice(0, i + 2).join('') + '<span class="typing-caret"></span>';
      await waitFn(38, g);
    }
    b.textContent = L.chatThink;
    await waitFn(420, g);

    setChatStep(2);
    chatBody.appendChild(buildApprovalCard());
    wireApprovalButtons();
    chatBody.scrollTop = chatBody.scrollHeight;
    await waitFn(1400, g);

    var allowBtn = $('#simAllowBtn');
    if (allowBtn && !chatState.decision) {
      if (g !== null) await pointer.click(allowBtn, g);
      else handleApprovalDecision(true);
    }
    await waitFn(3600, g);
  }

  $('#chatReplayBtn') && $('#chatReplayBtn').addEventListener('click', function () {
    runner.interrupt();
    var localWait = function (ms) { return sleep(motionOK() ? ms : 0); };
    runChatSequence(null, localWait);
  });

  // ==========================================================
  // DEMO 3: Cloud Computer (Live VNC Desktop + Human Takeover)
  // ==========================================================
  var vncMonitor = $('#simVncMonitor');
  var vncBadge = $('#vncModeBadge');
  var vncTakeBtn = $('#vncTakeBtn');
  var vncCursor = $('#vncBotCursor');
  var vncTermBody = $('#vncTermBody');
  var vncTermInput = $('#vncTermInput');
  var vncLogList = $('#vncLogList');
  var vncBars = $$('#vncChartBars span');
  var vncRefreshBtn = $('#vncBrowserRefresh');
  var vncHuman = false;

  function appendVncTerm(cls, text, iconName) {
    if (!vncTermBody) return;
    var d = document.createElement('div');
    d.className = iconName ? cls + ' t-ok-ico' : cls;
    if (iconName) {
      d.innerHTML = icoSvg(iconName, 'ico-13') + '<span></span>';
      d.lastChild.textContent = text;
    } else {
      d.textContent = text;
    }
    vncTermBody.appendChild(d);
    while (vncTermBody.children.length > 10) vncTermBody.removeChild(vncTermBody.firstChild);
    vncTermBody.scrollTop = vncTermBody.scrollHeight;
  }

  function appendVncLog(title, desc) {
    if (!vncLogList) return;
    var li = document.createElement('li');
    li.innerHTML = '<strong>' + title + '</strong>' + desc;
    vncLogList.prepend(li);
    while (vncLogList.children.length > 5) vncLogList.lastElementChild.remove();
  }

  function randomizeVncBars() {
    vncBars.forEach(function (bar) {
      bar.style.height = (26 + Math.floor(Math.random() * 68)) + '%';
    });
  }

  function setVncHuman(on) {
    vncHuman = on;
    var L = COPY[lang()];
    if (vncMonitor) vncMonitor.classList.toggle('is-human', on);
    if (vncBadge) {
      vncBadge.classList.toggle('is-human', on);
      vncBadge.innerHTML = '<i></i><span>' + (on ? L.vncHumanMode : L.vncBotMode) + '</span>';
    }
    if (vncTakeBtn) {
      vncTakeBtn.textContent = on ? L.vncHandBtn : L.vncTakeBtn;
      vncTakeBtn.classList.toggle('is-amber', !on);
      vncTakeBtn.classList.toggle('is-primary', on);
    }
    if (vncCursor) vncCursor.classList.toggle('is-hidden', on);
    if (vncTermInput) {
      vncTermInput.disabled = !on;
      if (on) vncTermInput.focus();
    }
    appendVncLog(on ? L.vncHumanMode : L.vncBotMode, on ? L.vncReady : L.vncBack);
  }

  if (vncTakeBtn) {
    vncTakeBtn.addEventListener('click', function () {
      setVncHuman(!vncHuman);
    });
  }
  if (vncRefreshBtn) {
    vncRefreshBtn.addEventListener('click', function () {
      randomizeVncBars();
      appendVncTerm('t-ok', 'GET /report 200 OK — chart refreshed');
    });
  }
  if (vncTermInput) {
    vncTermInput.addEventListener('keydown', function (e) {
      if (e.key !== 'Enter') return;
      var cmd = vncTermInput.value.trim();
      if (!cmd) return;
      vncTermInput.value = '';
      appendVncTerm('t-cmd', 'box@rokbot:~/workspace$ ' + cmd);
      var out = 'command executed (exit 0)';
      if (cmd === 'ls' || cmd.indexOf('ls ') === 0) out = 'metrics.csv  render_chart.py  report.html  .rokbot-skills/';
      else if (cmd === 'uptime') out = 'up 14 days, 03:22, load average: 0.21, 0.18, 0.14';
      else if (cmd.indexOf('uname') === 0) out = 'Linux rokbot-box 6.8.0-117-generic x86_64 Debian 13';
      else if (cmd === 'pwd') out = '/workspace';
      else if (cmd === 'whoami') out = 'box (isolated container)';
      appendVncTerm('t-ok', out);
    });
  }

  // ==========================================================
  // DEMO 4: Model Routing & 8-Tier Fallback Chain
  // ==========================================================
  var modelSelect = $('#simModelSelect');
  var effortBtns = $$('#simEffortPills .effort-pill');
  var chainNodes = $$('#simFallbackChain .chain-node');
  var streamOut = $('#simModelStream');
  var simFailBtn = $('#simTriggerFailBtn');
  var selectedEffort = 'high';

  var MODEL_LABELS = {
    claude: ['claude-sonnet-4.6 (Anthropic)', 'gpt-5 (OpenAI Responses)', 'deepseek-v4 (OpenAI Chat)'],
    gpt5: ['gpt-5 (OpenAI Responses)', 'claude-sonnet-4.6 (Anthropic)', 'deepseek-v4 (OpenAI Chat)'],
    deepseek: ['deepseek-v4 (OpenAI Chat)', 'claude-sonnet-4.6 (Anthropic)', 'gpt-5 (OpenAI Responses)']
  };

  function resetModelChain() {
    var key = modelSelect ? modelSelect.value : 'claude';
    var order = MODEL_LABELS[key] || MODEL_LABELS.claude;
    var L = COPY[lang()];
    chainNodes.forEach(function (node, i) {
      node.classList.remove('is-err', 'is-ok', 'is-trying');
      var nm = $('.chain-name', node);
      var st = $('.chain-status', node);
      if (nm) nm.textContent = order[i];
      if (st) st.textContent = L.modelIdle;
    });
    if (streamOut) {
      streamOut.innerHTML =
        '<div class="stream-dim">route: default · effort: ' + selectedEffort + ' · fallbacks: up to 8</div>' +
        '<div class="stream-dim">primary: ' + order[0] + '</div>';
    }
  }

  async function runModelFailover(g, waitFn) {
    resetModelChain();
    var L = COPY[lang()];
    if (!chainNodes.length) return;
    chainNodes[0].classList.add('is-trying');
    $('.chain-status', chainNodes[0]).textContent = L.modelTrying;
    await waitFn(650, g);

    chainNodes[0].classList.remove('is-trying');
    chainNodes[0].classList.add('is-err');
    $('.chain-status', chainNodes[0]).textContent = L.modelErr;
    if (streamOut) {
      streamOut.innerHTML += '<div class="stream-err">HTTP 429 Too Many Requests (0 tokens emitted) → failing over...</div>';
    }
    await waitFn(520, g);

    chainNodes[1].classList.add('is-trying');
    $('.chain-status', chainNodes[1]).textContent = L.modelTrying;
    await waitFn(420, g);

    chainNodes[1].classList.remove('is-trying');
    chainNodes[1].classList.add('is-ok');
    $('.chain-status', chainNodes[1]).textContent = L.modelOk;
    if (streamOut) {
      streamOut.innerHTML += '<div class="stream-ok stream-line">' + icoSvg('check', 'ico-14') + '<span>' + L.modelStreamOk + '</span></div>';
    }
  }

  if (modelSelect) modelSelect.addEventListener('change', resetModelChain);
  effortBtns.forEach(function (btn) {
    btn.addEventListener('click', function () {
      selectedEffort = btn.dataset.effort;
      effortBtns.forEach(function (b) { b.classList.toggle('is-on', b === btn); });
      resetModelChain();
    });
  });
  if (simFailBtn) {
    simFailBtn.addEventListener('click', function () {
      runModelFailover(null, function (ms) { return sleep(motionOK() ? ms : 0); });
    });
  }

  // ==========================================================
  // DEMO 5: Cron Routines Timeline & HMAC Webhook Trigger
  // ==========================================================
  var cronClockEl = $('#simCronClock');
  var cronBarEl = $('#simCronBar');
  var cronRows = $$('#simCronList .cron-row');
  var whChecks = $$('#simWhChecks li');
  var whLogEl = $('#simWhDeliveries');
  var whFireBtn = $('#simWhFireBtn');
  var cronMinute = 460; // 07:40

  function paintCron() {
    var h = Math.floor(cronMinute / 60) % 24;
    var m = cronMinute % 60;
    if (cronClockEl) cronClockEl.textContent = ('0' + h).slice(-2) + ':' + ('0' + m).slice(-2);
    if (cronBarEl) cronBarEl.style.width = ((cronMinute / 1440) * 100).toFixed(1) + '%';
    var L = COPY[lang()];
    cronRows.forEach(function (row) {
      var target = Number(row.dataset.at || 0);
      var firing = Math.abs(cronMinute - target) < 35;
      var done = cronMinute >= target + 35;
      row.classList.toggle('is-firing', firing);
      var pill = $('.cron-pill', row);
      if (pill) pill.textContent = firing ? L.cronRun : (done ? L.cronDone : L.cronWait);
    });
  }

  async function fireWebhook(g, waitFn) {
    var L = COPY[lang()];
    whChecks.forEach(function (li) {
      li.classList.remove('is-pass');
      var ok = $('.wh-ok', li);
      if (ok) ok.innerHTML = icoSvg('loader', 'ico-13 ico-spin');
    });
    for (var i = 0; i < whChecks.length; i++) {
      await waitFn(220, g);
      whChecks[i].classList.add('is-pass');
      var ok = $('.wh-ok', whChecks[i]);
      if (ok) ok.innerHTML = icoSvg('check', 'ico-13') + '<span>' + L.whPass + '</span>';
    }
    if (whLogEl) {
      var li = document.createElement('li');
      var evs = ['github.release.published', 'alertmanager.firing', 'ci.build.failed', 'stripe.invoice.paid'];
      var ev = evs[Math.floor(Math.random() * evs.length)];
      li.innerHTML = '<span>' + nowClock() + ' · ' + ev + '</span><span class="stream-ok">202 Accepted</span>';
      whLogEl.prepend(li);
      while (whLogEl.children.length > 4) whLogEl.lastElementChild.remove();
    }
  }

  if (whFireBtn) {
    whFireBtn.addEventListener('click', function () {
      fireWebhook(null, function (ms) { return sleep(motionOK() ? ms : 0); });
    });
  }

  // ==========================================================
  // Autoplay Choreography Per Tab
  // ==========================================================
  async function playCurrentTab(g) {
    var w = function (ms) { return runner.wait(ms, g); };
    if (activeTab === 'android') {
      await w(900);
      var foldBtn = $('[data-group-toggle="read"]', stage);
      if (foldBtn) await pointer.click(foldBtn, g);
      await w(1100);
      if (foldBtn) await pointer.click(foldBtn, g);
      await w(900);
      var evBtn = $('#androidSimEventBtn');
      if (evBtn) await pointer.click(evBtn, g);
      await w(1600);
      var unreadItem = $('[data-group="unread"] .bot-item', stage);
      if (unreadItem) await pointer.click(unreadItem, g);
      await w(1800);
      if (evBtn) await pointer.click(evBtn, g);
      await w(2000);
    } else if (activeTab === 'chat') {
      await runChatSequence(g, runner.wait);
    } else if (activeTab === 'coding') {
      var cLayout = $('#simCodingLayout');
      var openBtn = $('#simOrcaOpenBtn');
      var appBtn = $('#simCdApproveBtn');
      var diffTabBtn = $('[data-cd-tab="diff"]', cLayout);
      var lineBtn = $('#simCdDiffLineBtn');
      var commitBtn = $('#simCdCommitBtn');
      var termTabBtn = $('[data-cd-tab="terminal"]', cLayout);
      var closeBtn = $('#simCdCloseBtn');
      var resetFn = window.__rokbotResetCodingDemo;
      if (resetFn) resetFn();
      await w(750);
      if (openBtn) await pointer.click(openBtn, g);
      await w(950);
      if (appBtn) await pointer.click(appBtn, g);
      await w(900);
      if (diffTabBtn) await pointer.click(diffTabBtn, g);
      await w(850);
      if (lineBtn) await pointer.click(lineBtn, g);
      await w(950);
      if (commitBtn) await pointer.click(commitBtn, g);
      await w(900);
      if (termTabBtn) await pointer.click(termTabBtn, g);
      await w(1400);
      if (closeBtn) await pointer.click(closeBtn, g);
      await w(1200);
    } else if (activeTab === 'vnc') {
      if (vncHuman) { await w(1500); return; }
      var cmds = [
        { cmd: 'uname -sr && nproc', out: 'Linux 6.8.0-117-generic · 8 cores' },
        { cmd: 'python3 render_chart.py --out /workspace', out: 'wrote report.html (142 ms)', icon: 'check' },
        { cmd: 'curl -s localhost:8080/health', out: '{"status":"healthy","box":"debian-13"}' }
      ];
      for (var c = 0; c < cmds.length; c++) {
        if (vncHuman) break;
        if (vncCursor) vncCursor.style.transform = 'translate(140px, 130px)';
        await w(850);
        appendVncTerm('t-cmd', 'box@rokbot:~/workspace$ ' + cmds[c].cmd);
        await w(650);
        appendVncTerm('t-ok', cmds[c].out, cmds[c].icon);
        await w(500);
        if (vncCursor) vncCursor.style.transform = 'translate(460px, 210px)';
        await w(750);
        randomizeVncBars();
        await w(1100);
      }
    } else if (activeTab === 'models') {
      await w(800);
      await pointer.click(simFailBtn, g);
      await runModelFailover(g, runner.wait);
      await w(2800);
    } else if (activeTab === 'auto') {
      for (var step = 0; step < 26; step++) {
        cronMinute = (cronMinute + 45) % 1440;
        paintCron();
        if (step === 6 || step === 18) {
          await fireWebhook(g, runner.wait);
        }
        await w(240);
      }
      await w(1200);
    }
  }

  // ---------- Wire Global Stage Listeners & Viewport Pause ----------
  stage.addEventListener('pointerenter', function (e) { if (e.pointerType === 'mouse') runner.setHover(true); });
  stage.addEventListener('pointerleave', function () { runner.setHover(false); });
  stage.addEventListener('pointerdown', function (e) { if (e.isTrusted) runner.interrupt(); }, true);
  if (toggleBtn) toggleBtn.addEventListener('click', runner.toggle);

  if ('IntersectionObserver' in window) {
    new IntersectionObserver(function (entries) {
      stageVisible = entries[0].isIntersecting;
      if (stageVisible) runner.start();
      else runner.stop();
    }, { threshold: 0.2 }).observe(stage);
  } else {
    stageVisible = true;
    runner.start();
  }

  document.addEventListener('visibilitychange', function () {
    if (document.hidden) runner.stop();
    else runner.start();
  });

  function refreshAllLanguage() {
    selectTab(activeTab, false);
    paintToggle();
    renderAndroid();
    renderChatStaticFinal();
    setVncHuman(vncHuman);
    resetModelChain();
    paintCron();
  }

  document.addEventListener('rokbot:lang', refreshAllLanguage);
  if (reduceMQ.addEventListener) {
    reduceMQ.addEventListener('change', function () {
      paintToggle();
      if (motionOK()) runner.start();
      else runner.stop();
    });
  }

  // Initial Hydrate
  pushAndroidEvent(COPY[lang()].bots.deploy.name + ' · ' + COPY[lang()].groups.pending);
  refreshAllLanguage();
  randomizeVncBars();
})();

// ==========================================================
// Motion Sections Engine: Quickstart Terminal, Platform Array, Clients Session Relay
// Reuses the demos.js architecture: IntersectionObserver viewport pause,
// instant visitor takeover, rokbot:lang bilingual reactivity, and prefers-reduced-motion.
// ==========================================================
(function () {
  'use strict';
  var $ = function (s, r) { return (r || document).querySelector(s); };
  var $$ = function (s, r) { return Array.prototype.slice.call((r || document).querySelectorAll(s)); };
  var root = document.documentElement;
  var reduceMQ = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : { matches: false };
  var motionOK = function () { return !reduceMQ.matches; };
  var lang = function () { return root.dataset.lang === 'en' ? 'en' : 'zh'; };
  var STOP = {};
  var sleep = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };

  var perf = window.performance;
  function measureWork(name, fn) {
    if (!perf || !perf.mark || !perf.measure) return fn();
    var s = name + '-s', e = name + '-e';
    perf.mark(s);
    try {
      return fn();
    } finally {
      perf.mark(e);
      try { perf.measure(name, s, e); } catch (err) {}
    }
  }

  function icoSvg(name, cls) {
    return '<svg class="ico ' + (cls || 'ico-14') + '" aria-hidden="true"><use href="#i-' + name + '"></use></svg>';
  }

  function createSectionRunner(opts) {
    var gen = 0, running = false, visible = false, hovered = false;
    var labels = opts.labels || {
      zh: { pause: '暂停演示', resume: '继续演示' },
      en: { pause: 'Pause demo', resume: 'Resume demo' }
    };
    var r = {
      paused: false,
      active: function () { return visible && !hovered && !r.paused && !document.hidden && motionOK(); },
      paintToggle: function () {
        if (!opts.toggleBtn || !opts.toggleTxt) return;
        opts.toggleBtn.hidden = !motionOK();
        opts.toggleBtn.setAttribute('aria-pressed', String(r.paused));
        opts.toggleTxt.textContent = labels[lang()][r.paused ? 'resume' : 'pause'];
      },
      wait: function (ms, g) {
        return (async function () {
          var left = ms, last = performance.now();
          while (left > 0) {
            if (g !== gen) throw STOP;
            await sleep(Math.min(50, left));
            var now = performance.now();
            if (r.active()) left -= (now - last);
            last = now;
          }
          if (g !== gen) throw STOP;
        })();
      },
      start: function () {
        if (running || !r.active()) return;
        running = true;
        var g = ++gen;
        (async function () {
          try {
            for (;;) await opts.loop(g, r);
          } catch (err) {
            if (err !== STOP) console.error(err);
          } finally {
            if (g === gen) running = false;
            if (opts.onStop) opts.onStop();
          }
        })();
      },
      stop: function () {
        gen += 1;
        running = false;
        if (opts.onStop) opts.onStop();
      },
      takeover: function () {
        r.paused = true;
        r.stop();
        r.paintToggle();
      },
      toggle: function () {
        r.paused = !r.paused;
        hovered = false;
        if (r.paused) r.stop();
        else r.start();
        r.paintToggle();
      },
      isVisible: function () { return visible; }
    };

    if (opts.toggleBtn) {
      opts.toggleBtn.addEventListener('click', function () { r.toggle(); });
    }
    if (opts.hoverEl) {
      opts.hoverEl.addEventListener('pointerenter', function (e) {
        if (e.pointerType !== 'mouse') return;
        hovered = true;
      });
      opts.hoverEl.addEventListener('pointerleave', function () {
        hovered = false;
        if (r.active()) r.start();
      });
    }
    if ('IntersectionObserver' in window && opts.observeEl) {
      new IntersectionObserver(function (entries) {
        visible = entries[0].isIntersecting;
        if (visible) {
          if (motionOK()) r.start();
        } else {
          r.stop();
        }
      }, { threshold: 0.15 }).observe(opts.observeEl);
    } else {
      visible = true;
    }
    document.addEventListener('visibilitychange', function () {
      if (document.hidden) r.stop();
      else if (motionOK()) r.start();
    });
    if (reduceMQ.addEventListener) {
      reduceMQ.addEventListener('change', function () {
        r.paintToggle();
        if (motionOK()) {
          if (opts.onMotionRestore) opts.onMotionRestore();
          r.start();
        } else {
          r.stop();
          if (opts.onReduced) opts.onReduced();
        }
      });
    }
    r.paintToggle();
    return r;
  }

  function createFakePointer(stageEl, pointerEl) {
    return {
      hide: function () { if (pointerEl) pointerEl.classList.remove('is-on'); },
      move: async function (el, g, runner, ms) {
        if (!pointerEl || !stageEl || !el || !el.getClientRects().length) return;
        var sb = stageEl.getBoundingClientRect();
        var rc = el.getBoundingClientRect();
        var x = rc.left - sb.left + rc.width * 0.52;
        var y = rc.top - sb.top + rc.height * 0.56;
        pointerEl.classList.add('is-on');
        pointerEl.style.transform = 'translate(' + x.toFixed(1) + 'px,' + y.toFixed(1) + 'px)';
        await runner.wait(ms || 640, g);
      },
      click: async function (el, g, runner) {
        if (!el || !el.getClientRects().length) return;
        await this.move(el, g, runner);
        pointerEl.classList.remove('is-click');
        void pointerEl.offsetWidth;
        pointerEl.classList.add('is-click');
        el.classList.add('is-pressed');
        await runner.wait(160, g);
        el.classList.remove('is-pressed');
        el.click();
        await runner.wait(220, g);
      }
    };
  }

  function initQuickstartMotion() {
    var stage = $('#qsMotionStage');
    var termBody = $('#qsTermBody');
    if (!stage || !termBody) return;

    var stepCards = $$('.qs-step-card[data-qs-step]', stage);
    var stepBtns = $$('.qs-step-trigger[data-qs-jump]', stage);
    var cmdTabs = $$('#qsCmdTabs [data-qs-cmd]', stage);
    var noteEl = $('#qsTermNote');

    var QS_COPY = {
      zh: {
        running: '运行中',
        done: '已完成',
        queued: '待命',
        doctor1: '✓ Docker Engine 26+ & Compose v2.29.7 (--wait-timeout)',
        doctor2: '✓ linux/amd64 · desktop: native · memoryMounts: true',
        doctor3: '✓ 4 CPU · 8.0 GB RAM · ok: true',
        initHint: '→ 写入 ~/rokbot/.env（127.0.0.1:18080 · 网页端口 18081）',
        upWeb: 'Web client: http://127.0.0.1:18081/web/ (its own port and address; old /web/ links on the main address redirect there).',
        keyHint: '# 43 位一次性初始化密钥（/data/setup-key），粘贴到 http://127.0.0.1:18080/admin',
        notes: [
          '01 · doctor 检查 Docker、Compose、架构与内存挂载权限。',
          '01 · init 生成 ~/rokbot/.env，分别绑定管理端口 :18080 与网页版端口 :18081。',
          '01 · up 构建并拉起 box 与 host，健康检查通过后打印双端地址。',
          '02 · 读取一次性初始化密钥后打开 /admin 设密码、配置模型；随后在第 3 步安装网页版。'
        ]
      },
      en: {
        running: 'Running',
        done: 'Done',
        queued: 'Queued',
        doctor1: '✓ Docker Engine 26+ & Compose v2.29.7 (--wait-timeout)',
        doctor2: '✓ linux/amd64 · desktop: native · memoryMounts: true',
        doctor3: '✓ 4 CPU · 8.0 GB RAM · ok: true',
        initHint: '→ Wrote ~/rokbot/.env (127.0.0.1:18080 · web port 18081)',
        upWeb: 'Web client: http://127.0.0.1:18081/web/ (its own port and address; old /web/ links on the main address redirect there).',
        keyHint: '# 43-char one-time setup key (/data/setup-key) — paste at http://127.0.0.1:18080/admin',
        notes: [
          '01 · doctor verifies Docker, Compose, architecture, and memory mounts.',
          '01 · init writes ~/rokbot/.env, binding Admin on :18080 and Web on :18081.',
          '01 · up builds and starts box + host, then prints the Web client URL once healthy.',
          '02 · Read the one-time setup key, open /admin to set your password and model, then install Web in step 3.'
        ]
      }
    };

    function getCommands() {
      var C = QS_COPY[lang()];
      return [
        {
          cmd: 'python3 deploy.py doctor',
          step: 0,
          note: C.notes[0],
          lines: [
            { cls: 'qt-json', text: '{"ok": true, "project": "rokbot", "existingConfig": false, "hostPlatform": "linux/amd64", "memoryMounts": true, "composeVersion": "2.29.7", "desktop": "native"}' },
            { cls: 'qt-ok', text: C.doctor1 },
            { cls: 'qt-ok', text: C.doctor2 },
            { cls: 'qt-ok', text: C.doctor3 }
          ]
        },
        {
          cmd: 'python3 deploy.py init',
          step: 0,
          note: C.notes[1],
          lines: [
            { cls: 'qt-dim', text: C.initHint },
            { cls: 'qt-json', text: '{"configCreated": true, "publicUrl": "http://127.0.0.1:18080", "webClientUrl": "http://127.0.0.1:18081/web/"}' }
          ]
        },
        {
          cmd: 'python3 deploy.py up',
          step: 0,
          note: C.notes[2],
          lines: [
            { cls: 'qt-json', text: '{"image": "rokbot-host:local", "platform": "linux/amd64", "boxImage": "rokbot-box-input:7891cb0", "distribution": "local-only"}' },
            { cls: 'qt-url', text: C.upWeb },
            { cls: 'qt-dim', text: 'NAME           IMAGE                      STATUS' },
            { cls: 'qt-ok', text: 'rokbot-box-1   rokbot-box-input:7891cb0   Up 6s' },
            { cls: 'qt-ok', text: 'rokbot-host-1  rokbot-host:local          Up 5s (healthy)' }
          ]
        },
        {
          cmd: 'python3 deploy.py setup-key',
          step: 1,
          note: C.notes[3],
          lines: [
            { cls: 'qt-key', text: 'k9V2mN8xP4qR7tW1yB5cF0hJ3lS6uA9dE2gK8pM4vX0' },
            { cls: 'qt-dim', text: C.keyHint }
          ]
        }
      ];
    }

    var currentCmdIdx = 0;
    var currentStepIdx = 0;
    var renderedCmdCount = 1;

    function syncIndicators(cmdIdx, stepIdx) {
      currentCmdIdx = cmdIdx;
      currentStepIdx = stepIdx;
      var C = QS_COPY[lang()];
      stepCards.forEach(function (card) {
        var idx = Number(card.dataset.qsStep);
        var active = idx === stepIdx;
        var done = idx < stepIdx;
        card.classList.toggle('is-active', active);
        card.classList.toggle('is-done', done);
        var btn = $('.qs-step-trigger', card);
        if (btn) btn.setAttribute('aria-current', active ? 'step' : 'false');
        var badge = $('[data-qs-state]', card);
        if (badge) badge.textContent = active ? C.running : (done ? C.done : C.queued);
      });
      cmdTabs.forEach(function (tab) {
        var on = Number(tab.dataset.qsCmd) === cmdIdx;
        tab.setAttribute('aria-selected', String(on));
        tab.tabIndex = on ? 0 : -1;
      });
      if (noteEl) noteEl.textContent = getCommands()[cmdIdx].note;
    }

    function appendPromptBlock(cmdText) {
      var block = document.createElement('div');
      block.className = 'qt-block';
      var line = document.createElement('div');
      line.className = 'qt-cmd';
      line.innerHTML = '<span class="qt-ps">~/rokbot-src/host $</span> <span class="qt-typed"></span><span class="qt-caret" aria-hidden="true"></span>';
      block.appendChild(line);
      termBody.appendChild(block);
      if (cmdText) $('.qt-typed', line).textContent = cmdText;
      return block;
    }

    function appendOutputLine(block, item) {
      var div = document.createElement('div');
      div.className = 'qt-line ' + item.cls;
      div.textContent = item.text;
      block.appendChild(div);
      termBody.scrollTop = termBody.scrollHeight;
    }

    function renderStaticUpTo(cmdIdx, stepIdx) {
      measureWork('rokbot-qs-step', function () {
        var cmds = getCommands();
        renderedCmdCount = cmdIdx + 1;
        termBody.innerHTML = '';
        for (var i = 0; i <= cmdIdx; i++) {
          var block = appendPromptBlock(cmds[i].cmd);
          var caret = $('.qt-caret', block);
          if (caret) caret.remove();
          cmds[i].lines.forEach(function (ln) { appendOutputLine(block, ln); });
        }
        syncIndicators(cmdIdx, stepIdx);
      });
    }

    function renderFinalStatic() {
      renderStaticUpTo(3, 2);
    }

    var qsRunner = createSectionRunner({
      observeEl: stage,
      hoverEl: $('#qsTerminal'),
      toggleBtn: $('#qsToggle'),
      toggleTxt: $('#qsToggleTxt'),
      onReduced: renderFinalStatic,
      onMotionRestore: function () { renderStaticUpTo(currentCmdIdx, currentStepIdx); },
      loop: async function (g, r) {
        var cmds = getCommands();
        termBody.innerHTML = '';
        for (var i = 0; i < cmds.length; i++) {
          var item = cmds[i];
          renderedCmdCount = i + 1;
          syncIndicators(i, item.step);
          var block = appendPromptBlock('');
          var typedEl = $('.qt-typed', block);
          var caret = $('.qt-caret', block);
          for (var c = 1; c <= item.cmd.length; c++) {
            typedEl.textContent = item.cmd.slice(0, c);
            await r.wait(34, g);
          }
          if (caret) caret.remove();
          await r.wait(220, g);
          for (var l = 0; l < item.lines.length; l++) {
            appendOutputLine(block, item.lines[l]);
            await r.wait(280, g);
          }
          if (i === cmds.length - 1) {
            syncIndicators(3, 2);
            await r.wait(2400, g);
          } else {
            await r.wait(1100, g);
          }
        }
      }
    });

    cmdTabs.forEach(function (tab) {
      tab.addEventListener('click', function () {
        var idx = Number(tab.dataset.qsCmd);
        qsRunner.takeover();
        renderStaticUpTo(idx, getCommands()[idx].step);
      });
    });

    stepBtns.forEach(function (btn) {
      btn.addEventListener('click', function () {
        var s = Number(btn.dataset.qsJump);
        qsRunner.takeover();
        if (s === 0) renderStaticUpTo(0, 0);
        else if (s === 1) renderStaticUpTo(3, 1);
        else renderStaticUpTo(3, 2);
      });
    });

    document.addEventListener('rokbot:lang', function () {
      qsRunner.paintToggle();
      if (qsRunner.paused || !motionOK()) {
        renderStaticUpTo(currentCmdIdx, currentStepIdx);
      } else {
        qsRunner.stop();
        renderStaticUpTo(currentCmdIdx, currentStepIdx);
        qsRunner.start();
      }
    });

    if (!motionOK()) renderFinalStatic();
    else renderStaticUpTo(0, 0);
  }

  function initPlatformsMotion() {
    var stage = $('#platMotionStage');
    var detailEl = $('#platDetail');
    if (!stage || !detailEl) return;

    var cards = $$('#platCards .plat-card[data-plat]', stage);
    var ORDER = ['macos', 'windows', 'linux', 'android', 'ios', 'web'];

    var PLAT_DATA = {
      macos: {
        ico: 'plat-macos',
        name: { zh: 'macOS', en: 'macOS' },
        release: '1.7.1',
        pin: { zh: '官方原版 1.7.0（支持 1.6.0 / 1.3.0 / 1.2.3）', en: 'Official pin 1.7.0 (1.6.0 / 1.3.0 / 1.2.3)' },
        form: { zh: 'Apple Silicon 桌面客户端（.app）', en: 'Apple Silicon desktop app (.app)' },
        dist: { zh: '自行构建 / 从自己的 Host 获取', en: 'Build yourself / From your Host' },
        cmd: 'node mac/patchers/desktop/patch.mjs',
        docZh: 'https://github.com/hongfaqiu/rokbot/blob/main/mac/README.md',
        docEn: 'https://github.com/hongfaqiu/rokbot/blob/main/mac/README.en.md',
        caps: [
          { label: { zh: '本地执行', en: 'Local exec' }, val: { zh: 'GUI 控制（--identity auto）+ 本机命令', en: 'GUI control (--identity auto) + shell' }, ok: true },
          { label: { zh: '云电脑 VNC', en: 'Live VNC' }, val: { zh: '支持实时观察与人工接管', en: 'Live view & instant takeover' }, ok: true },
          { label: { zh: '图片与视频', en: 'Image & Video' }, val: { zh: '附件预览、多选下载、参考图修图', en: 'Attachments, batch download, edit' }, ok: true },
          { label: { zh: '语音能力', en: 'Voice' }, val: { zh: '流式分句语音通话、打断与通话气泡重播 + AGC', en: 'Streaming voice calls, barge-in & replay + AGC' }, ok: true },
          { label: { zh: '自动更新', en: 'Auto-update' }, val: { zh: 'Host ECDSA 签名 .rbdelta 增量更新', en: 'Signed Host .rbdelta updates' }, ok: true },
          { label: { zh: '登录方式', en: 'Auth' }, val: { zh: '账号密码 + 6 位配对码 + 多账号切换', en: 'Account login + 6-digit code + multi-account' }, ok: true }
        ]
      },
      windows: {
        ico: 'plat-windows',
        name: { zh: 'Windows', en: 'Windows' },
        release: '1.7.1',
        pin: { zh: '官方原版 1.7.0（支持 1.6.0 / 1.3.0 / 1.2.3）', en: 'Official pin 1.7.0 (1.6.0 / 1.3.0 / 1.2.3)' },
        form: { zh: 'x64 重设安装向导 Setup.exe & 便携 ZIP', en: 'x64 redesigned Setup.exe & portable ZIP' },
        dist: { zh: '自行构建 / 从自己的 Host 获取', en: 'Build yourself / From your Host' },
        cmd: 'node windows/patchers/desktop/patch.mjs',
        docZh: 'https://github.com/hongfaqiu/rokbot/blob/main/windows/README.md',
        docEn: 'https://github.com/hongfaqiu/rokbot/blob/main/windows/README.en.md',
        caps: [
          { label: { zh: '本地执行', en: 'Local exec' }, val: { zh: '本机命令、toast 置前唤醒与提示音', en: 'Local shell, toast focus-to-front & sound' }, ok: true },
          { label: { zh: '云电脑 VNC', en: 'Live VNC' }, val: { zh: '支持实时观察与人工接管', en: 'Live view & instant takeover' }, ok: true },
          { label: { zh: '图片与视频', en: 'Image & Video' }, val: { zh: '图片查看器右键菜单与批量导出', en: 'Viewer context menu & batch save' }, ok: true },
          { label: { zh: '语音能力', en: 'Voice' }, val: { zh: '流式语音通话、打断与气泡点击重播 + AGC', en: 'Streaming voice calls, barge-in & replay + AGC' }, ok: true },
          { label: { zh: '自动更新', en: 'Auto-update' }, val: { zh: 'Host 分发安装包与增量更新', en: 'Host installer & delta handoff' }, ok: true },
          { label: { zh: '登录方式', en: 'Auth' }, val: { zh: '账号密码 + 6 位配对码', en: 'Account login + 6-digit code' }, ok: true }
        ]
      },
      linux: {
        ico: 'plat-linux',
        name: { zh: 'Linux 桌面', en: 'Linux Desktop' },
        release: '1.7.1',
        pin: { zh: '官方原版 1.7.0（x64 / arm64）', en: 'Official pin 1.7.0 (x64 / arm64)' },
        form: { zh: '.deb、.tar.gz 与便携目录（支持跨平台打包）', en: '.deb, .tar.gz & portable (cross-buildable)' },
        dist: { zh: '自行构建 / 从自己的 Host 获取', en: 'Build yourself / From your Host' },
        cmd: 'node linux/patchers/desktop/patch.mjs --arch x64',
        docZh: 'https://github.com/hongfaqiu/rokbot/blob/main/linux/README.md',
        docEn: 'https://github.com/hongfaqiu/rokbot/blob/main/linux/README.en.md',
        caps: [
          { label: { zh: '本地执行', en: 'Local exec' }, val: { zh: '本机命令执行 + 已移除上游 apt 源', en: 'Local shell + upstream apt source stripped' }, ok: true },
          { label: { zh: '云电脑 VNC', en: 'Live VNC' }, val: { zh: '支持实时观察与人工接管', en: 'Live view & instant takeover' }, ok: true },
          { label: { zh: '图片与视频', en: 'Image & Video' }, val: { zh: '对话生图、参考图修图与视频预览', en: 'In-chat generation, editing & video' }, ok: true },
          { label: { zh: '语音能力', en: 'Voice' }, val: { zh: '流式语音通话、打断与气泡点击重播 + AGC', en: 'Streaming voice calls, barge-in & replay + AGC' }, ok: true },
          { label: { zh: '自动更新', en: 'Auto-update' }, val: { zh: 'Host ECDSA P-256 校验更新', en: 'ECDSA P-256 verified Host updates' }, ok: true },
          { label: { zh: '双架构打包', en: 'Architectures' }, val: { zh: 'x64 与 arm64 原生支持', en: 'Native x64 & arm64 packages' }, ok: true }
        ]
      },
      android: {
        ico: 'plat-android',
        name: { zh: 'Android', en: 'Android' },
        release: '1.27.0-rokbot.8',
        pin: { zh: '官方原版 1.27.0（build 3283）', en: 'Official pin 1.27.0 (build 3283)' },
        form: { zh: '16KB 对齐原生 APK（arm64-v8a）', en: '16KB-aligned native APK (arm64-v8a)' },
        dist: { zh: '自行构建 / 从自己的 Host 覆盖升级', en: 'Build yourself / In-place Host upgrade' },
        cmd: 'node android/release/patch-android.mjs --input-apk official-1.27.0.xapk --output-apk android/output/rokbot.apk',
        docZh: 'https://github.com/hongfaqiu/rokbot/blob/main/android/README.md',
        docEn: 'https://github.com/hongfaqiu/rokbot/blob/main/android/README.en.md',
        caps: [
          { label: { zh: '移动端交互', en: 'Mobile UX' }, val: { zh: '四组列表、任务进度胶囊与主动互动设置', en: '4-group list, task capsule & proactive settings' }, ok: true },
          { label: { zh: '云电脑 VNC', en: 'Live VNC' }, val: { zh: '内置 WebView 远程查看与接管', en: 'Built-in WebView live control' }, ok: true },
          { label: { zh: '图片与视频', en: 'Image & Video' }, val: { zh: '高清预览、保存与分块流式上传', en: 'Hi-res viewer, save & chunked upload' }, ok: true },
          { label: { zh: '语音能力', en: 'Voice' }, val: { zh: '原生通话齿轮调声、打断与通话气泡重播', en: 'Native call gear tuning, barge-in & replay' }, ok: true },
          { label: { zh: '安全升级', en: 'Safe upgrades' }, val: { zh: '校验签名证书一致性，保留配对数据', en: 'Verifies signing cert; keeps pairing' }, ok: true },
          { label: { zh: '远程组网', en: 'Tailcat' }, val: { zh: '内置 Tailcat 加密直连自有 Host', en: 'Built-in Tailcat mesh to your Host' }, ok: true }
        ]
      },
      ios: {
        ico: 'plat-ios',
        name: { zh: 'iOS', en: 'iOS' },
        release: '1.27.0',
        pin: { zh: '官方原版 1.27.0 (29519) · 1.26.0 · 1.16.0', en: 'Official pin 1.27.0 (29519) · 1.26.0 · 1.16.0' },
        form: { zh: 'arm64 注入补丁 IPA（自备砸壳包并重签）', en: 'Patched arm64 IPA (bring decrypted IPA & sign)' },
        dist: { zh: '自行构建并签名 / Host itms-services 分发', en: 'Build & sign / Host itms-services feed' },
        cmd: 'python3 ios/release/patch-ios.py --input decrypted.ipa --output ios/output/RokBot-Patched',
        docZh: 'https://github.com/hongfaqiu/rokbot/blob/main/ios/README.md',
        docEn: 'https://github.com/hongfaqiu/rokbot/blob/main/ios/README.en.md',
        caps: [
          { label: { zh: '移动端交互', en: 'Mobile UX' }, val: { zh: '原生对话、审批卡片与 3 个扩展', en: 'Native chat, approval cards & 3 extensions' }, ok: true },
          { label: { zh: '云电脑 VNC', en: 'Live VNC' }, val: { zh: '支持实时查看 Linux 执行桌面', en: 'Live view of Linux execution box' }, ok: true },
          { label: { zh: '图片与视频', en: 'Image & Video' }, val: { zh: '对话内生图、保存与参考图上传', en: 'In-chat generation, save & upload' }, ok: true },
          { label: { zh: '语音能力', en: 'Voice' }, val: { zh: '语音转写与实时通话（App 内开启）', en: 'Voice STT & live calls (in-app toggle)' }, ok: true },
          { label: { zh: '分发通道', en: 'Distribution' }, val: { zh: 'itms-services + AltStore / SideStore 源', en: 'itms-services + AltStore / SideStore' }, ok: true },
          { label: { zh: '消息推送', en: 'Push alerts' }, val: { zh: 'APNs 与 Bark 推送（Host 管理页配置）', en: 'APNs & Bark push via Host Admin' }, ok: true }
        ]
      },
      web: {
        ico: 'globe',
        name: { zh: 'Web 网页版', en: 'Web Client' },
        release: '1.7.1 UI',
        pin: { zh: '界面取自 Windows 1.7.0（支持 1.3.0 / 1.2.3 / 0.71.2）', en: 'UI from Windows 1.7.0 (1.3.0 / 1.2.3 / 0.71.2)' },
        form: { zh: '零安装浏览器应用（由 Host :18081 独立托管）', en: 'Zero-install browser app (served on Host :18081)' },
        dist: { zh: 'node web/patchers/patch.mjs --upload 上传至 Host', en: 'Upload bundle via patch.mjs --upload' },
        cmd: 'node web/patchers/patch.mjs --upload http://127.0.0.1:18080',
        docZh: 'https://github.com/hongfaqiu/rokbot/blob/main/web/README.md',
        docEn: 'https://github.com/hongfaqiu/rokbot/blob/main/web/README.en.md',
        caps: [
          { label: { zh: '多账号凭证', en: 'Multi-account' }, val: { zh: '内置多账号凭证库与统一连接切换', en: 'Multi-account vault & connection switcher' }, ok: true },
          { label: { zh: '云电脑 VNC', en: 'Live VNC' }, val: { zh: '浏览器内实时查看并接管桌面', en: 'In-browser live desktop takeover' }, ok: true },
          { label: { zh: '图片与视频', en: 'Image & Video' }, val: { zh: '生图/视频附件与大文件分块上传', en: 'Media attachments & chunked upload' }, ok: true },
          { label: { zh: '语音能力', en: 'Voice' }, val: { zh: '流式语音通话、打断与气泡点击重播 + AGC', en: 'Streaming voice calls, barge-in & replay + AGC' }, ok: true },
          { label: { zh: '升级方式', en: 'Updates' }, val: { zh: '管理页上传新界面包即刻生效', en: 'Instant update via Admin Web Client page' }, ok: true },
          { label: { zh: '自适应排版', en: 'Responsive' }, val: { zh: '移动端布局、手势导航与登录对齐安卓', en: 'Mobile layout, gestures & login match Android' }, ok: true }
        ]
      }
    };

    var activePlat = 'macos';

    function renderDetail(id, animate) {
      measureWork('rokbot-plat-switch', function () {
        activePlat = id;
        var L = lang();
        var d = PLAT_DATA[id];
        if (!d) return;

        cards.forEach(function (c) {
          var on = c.dataset.plat === id;
          c.classList.toggle('is-active', on);
          c.setAttribute('aria-selected', String(on));
          c.tabIndex = on ? 0 : -1;
        });

        var capHtml = d.caps.map(function (item) {
          return '<div class="pd-cap' + (item.ok ? '' : ' is-muted') + '">' +
            '<span class="pd-cap-ico">' + icoSvg(item.ok ? 'check' : 'info', 'ico-13') + '</span>' +
            '<div><div class="pd-cap-k">' + item.label[L] + '</div><div class="pd-cap-v">' + item.val[L] + '</div></div>' +
            '</div>';
        }).join('');

        var html =
          '<div class="pd-head">' +
            '<div class="pd-title-wrap">' +
              '<span class="pd-emblem">' + icoSvg(d.ico, 'ico-18') + '</span>' +
              '<div>' +
                '<h3 class="pd-title">' + d.name[L] + '</h3>' +
                '<p class="pd-sub">' + d.form[L] + '</p>' +
              '</div>' +
            '</div>' +
            '<div class="pd-badges">' +
              '<span class="pd-ver-pill mono">' + d.release + '</span>' +
              '<span class="pd-pin-pill">' + d.pin[L] + '</span>' +
            '</div>' +
          '</div>' +
          '<div class="pd-caps">' + capHtml + '</div>' +
          '<div class="pd-cmd-box">' +
            '<span class="pd-cmd-lbl">' + (L === 'zh' ? '构建命令' : 'Build cmd') + '</span>' +
            '<code class="mono">' + d.cmd + '</code>' +
          '</div>' +
          '<div class="pd-foot">' +
            '<span class="pd-dist">' + d.dist[L] + '</span>' +
            '<a class="plat-doc" href="' + (L === 'en' ? d.docEn : d.docZh) + '" rel="noopener">' +
              (L === 'zh' ? '查看平台文档' : 'Platform docs') + icoSvg('arrow-right', 'ico-14') +
            '</a>' +
          '</div>';

        if (animate && motionOK()) {
          detailEl.classList.remove('is-switching');
          void detailEl.offsetWidth;
          detailEl.innerHTML = html;
          detailEl.classList.add('is-switching');
        } else {
          detailEl.classList.remove('is-switching');
          detailEl.innerHTML = html;
        }
      });
    }

    var platRunner = createSectionRunner({
      observeEl: stage,
      toggleBtn: $('#platToggle'),
      toggleTxt: $('#platToggleTxt'),
      labels: {
        zh: { pause: '暂停轮播', resume: '继续轮播' },
        en: { pause: 'Pause cycle', resume: 'Resume cycle' }
      },
      onReduced: function () { renderDetail('macos', false); },
      onMotionRestore: function () { renderDetail(activePlat, false); },
      loop: async function (g, r) {
        await r.wait(3600, g);
        var next = ORDER[(ORDER.indexOf(activePlat) + 1) % ORDER.length];
        renderDetail(next, true);
      }
    });

    cards.forEach(function (card) {
      card.addEventListener('pointerenter', function (e) {
        if (e.pointerType !== 'mouse') return;
        platRunner.takeover();
        if (card.dataset.plat !== activePlat) renderDetail(card.dataset.plat, true);
      });
      card.addEventListener('click', function () {
        platRunner.takeover();
        renderDetail(card.dataset.plat, true);
      });
    });

    document.addEventListener('rokbot:lang', function () {
      platRunner.paintToggle();
      renderDetail(activePlat, false);
    });

    renderDetail('macos', false);
  }

  function initClientsRelayMotion() {
    var stage = $('#relayStage');
    var deviceWrap = $('#relayDeviceWrap');
    var hostCard = $('#relayHostCard');
    var captionEl = $('#relayCaption');
    if (!stage || !deviceWrap || !hostCard) return;

    var tabs = $$('#relayTabs [data-relay-tab]', stage);
    var pointer = createFakePointer(stage, $('#relayPointer'));
    var FRAMES = ['phone', 'desktop', 'web'];

    var RELAY_COPY = {
      zh: {
        captions: {
          phone: '01 · 在手机上随手发起任务：问题直接发往你自己的 Host，模型 Key 留在 /data/model.env，Bot 在工作区新建草稿。',
          desktop: '02 · 回到电脑打开桌面端：同一条会话与 /workspace/release-draft.md 完整延续，继续追问并生成架构图。',
          web: '03 · 临时借用浏览器打开网页版（:18081）：全部历史与 4 个工作区文件仍在原地，直接导出双语版并设定时提醒。'
        },
        botName: '发布助手',
        thread: '会话 #482 · Host 本地持久化',
        syncedMsgs: '已同步消息',
        activeEnd: '当前接入端',
        workspaceLbl: '工作区文件（box-workspace）',
        keysLbl: '模型 API Key（/data/model.env）',
        keysVal: '只写不读 · 永不下发客户端',
        hostTitle: '你的 RokBot Host',
        hostSub: '会话 · 文件 · API Key 全留在本机',
        clients: { phone: 'iOS / Android 客户端', desktop: 'macOS 桌面端', web: 'Web 网页版 (:18081)' },
        msgs: [
          { who: 'me', via: 'Phone', text: '帮我总结今天 host/server 的改动，先写入 /workspace/release-draft.md。' },
          { who: 'bot', via: 'Host', text: '已读取仓库提交记录，草稿已创建在 /workspace/release-draft.md（3 项要点）。' },
          { who: 'me', via: 'Desktop', text: '继续补充 5 组 24 页后台导航变更，再画一张精简架构图。' },
          { who: 'bot', via: 'Host', text: '已追加后台导航说明至第 2 版，并生成架构示意图 /workspace/arch-diagram.svg。', diagram: true },
          { who: 'me', via: 'Web', text: '导出中英双语 Markdown，并设定明早 09:00 本地 cron 提醒复核。' },
          { who: 'bot', via: 'Host', text: '已保存 release-zh.md 与 release-en.md，本地例程已排程 09:00 触发。' }
        ],
        files: ['release-draft.md', 'arch-diagram.svg', 'release-zh.md', 'release-en.md']
      },
      en: {
        captions: {
          phone: '01 · Start on your phone: prompt goes straight to your Host; API keys stay in /data/model.env while the Bot creates a workspace draft.',
          desktop: '02 · Pick up on Desktop: the same thread and /workspace/release-draft.md are already there — keep refining and render a diagram.',
          web: '03 · Finish in any browser via Web (:18081): full history and all 4 workspace files remain on your machine; export & schedule cron.'
        },
        botName: 'Release Bot',
        thread: 'Thread #482 · Persisted on Host',
        syncedMsgs: 'Synced messages',
        activeEnd: 'Active endpoint',
        workspaceLbl: 'Workspace files (box-workspace)',
        keysLbl: 'Model API Keys (/data/model.env)',
        keysVal: 'Write-only · Never sent to clients',
        hostTitle: 'Your RokBot Host',
        hostSub: 'Sessions, files & API keys stay on your hardware',
        clients: { phone: 'iOS / Android App', desktop: 'macOS Desktop', web: 'Web Client (:18081)' },
        msgs: [
          { who: 'me', via: 'Phone', text: 'Summarize today’s host/server changes into /workspace/release-draft.md.' },
          { who: 'bot', via: 'Host', text: 'Checked recent commits and wrote /workspace/release-draft.md (3 key items).' },
          { who: 'me', via: 'Desktop', text: 'Add the 5-group/24-page admin nav updates and render a clean architecture diagram.' },
          { who: 'bot', via: 'Host', text: 'Updated draft to v2 and saved diagram to /workspace/arch-diagram.svg.', diagram: true },
          { who: 'me', via: 'Web', text: 'Export bilingual Markdown files and schedule a 09:00 local cron check.' },
          { who: 'bot', via: 'Host', text: 'Saved release-zh.md & release-en.md; local cron armed for 09:00.' }
        ],
        files: ['release-draft.md', 'arch-diagram.svg', 'release-zh.md', 'release-en.md']
      }
    };

    var activeFrame = 'phone';

    function buildDiagramHtml() {
      return '<div class="relay-mini-arch">' +
        '<span>Clients</span>' + icoSvg('arrow-right', 'ico-13') +
        '<b>Host :18080</b>' + icoSvg('arrow-right', 'ico-13') +
        '<span>Box + Model</span>' +
        '</div>';
    }

    function buildMessagesHtml(count, L) {
      var C = RELAY_COPY[L];
      var slice = C.msgs.slice(0, count);
      return slice.map(function (m) {
        return '<div class="relay-msg is-' + m.who + '">' +
          '<div class="relay-msg-meta"><span class="mono">' + m.via + '</span></div>' +
          '<div class="relay-bubble">' + m.text + (m.diagram ? buildDiagramHtml() : '') + '</div>' +
          '</div>';
      }).join('');
    }

    function renderFrame(frameId, animate) {
      measureWork('rokbot-relay-frame', function () {
        activeFrame = frameId;
        var L = lang();
        var C = RELAY_COPY[L];
        var idx = FRAMES.indexOf(frameId);
        var msgCount = (idx + 1) * 2;
        var fileCount = idx === 0 ? 1 : (idx === 1 ? 2 : 4);

        tabs.forEach(function (tab) {
          var on = tab.dataset.relayTab === frameId;
          tab.setAttribute('aria-selected', String(on));
          tab.tabIndex = on ? 0 : -1;
        });

        if (captionEl) captionEl.textContent = C.captions[frameId];

        var msgsHtml = buildMessagesHtml(msgCount, L);
        var shellHtml = '';
        if (frameId === 'phone') {
          shellHtml =
            '<div class="relay-shell relay-shell-phone">' +
              '<div class="relay-phone-notch" aria-hidden="true"></div>' +
              '<div class="relay-shell-bar">' +
                '<span><b>' + C.botName + '</b> · ' + C.clients.phone + '</span>' +
                '<span class="mono relay-badge-live">127.0.0.1</span>' +
              '</div>' +
              '<div class="relay-thread">' + msgsHtml + '</div>' +
            '</div>';
        } else if (frameId === 'desktop') {
          shellHtml =
            '<div class="relay-shell relay-shell-desktop">' +
              '<div class="relay-shell-bar">' +
                '<div class="qs-term-dots" aria-hidden="true"><i></i><i></i><i></i></div>' +
                '<span><b>RokBot.app</b> · ' + C.botName + ' · ' + C.clients.desktop + '</span>' +
                '<span class="mono relay-badge-live">#482</span>' +
              '</div>' +
              '<div class="relay-desktop-split">' +
                '<div class="relay-desktop-side">' +
                  '<div class="relay-side-item is-on">' + icoSvg('bot', 'ico-13') + '<span>' + C.botName + '</span></div>' +
                  '<div class="relay-side-item">' + icoSvg('folder', 'ico-13') + '<span class="mono">release-draft.md</span></div>' +
                  '<div class="relay-side-item">' + icoSvg('image', 'ico-13') + '<span class="mono">arch-diagram.svg</span></div>' +
                '</div>' +
                '<div class="relay-thread">' + msgsHtml + '</div>' +
              '</div>' +
            '</div>';
        } else {
          shellHtml =
            '<div class="relay-shell relay-shell-web">' +
              '<div class="relay-shell-bar">' +
                '<div class="qs-term-dots" aria-hidden="true"><i></i><i></i><i></i></div>' +
                '<span class="relay-url-bar mono">http://127.0.0.1:18081/web/</span>' +
                '<span class="mono relay-badge-live">' + msgCount + '/6</span>' +
              '</div>' +
              '<div class="relay-thread">' + msgsHtml + '</div>' +
            '</div>';
        }

        var filesHtml = C.files.map(function (f, i) {
          var on = i < fileCount;
          return '<span class="relay-file-chip' + (on ? ' is-on' : '') + ' mono">' +
            icoSvg(on ? 'check' : 'file-text', 'ico-13') + f + '</span>';
        }).join('');

        var hostHtml =
          '<div class="rh-head">' +
            '<div>' +
              '<div class="rh-title">' + icoSvg('plat-docker', 'ico-16') + '<span>' + C.hostTitle + '</span></div>' +
              '<p class="rh-sub">' + C.hostSub + '</p>' +
            '</div>' +
            '<span class="rh-port mono">:18080</span>' +
          '</div>' +
          '<div class="rh-row">' +
            '<span class="rh-k">' + C.syncedMsgs + '</span>' +
            '<strong class="rh-v mono" id="relayMsgCount">' + msgCount + '</strong>' +
          '</div>' +
          '<div class="rh-row">' +
            '<span class="rh-k">' + C.activeEnd + '</span>' +
            '<span class="rh-pill">' + C.clients[frameId] + '</span>' +
          '</div>' +
          '<div class="rh-block">' +
            '<div class="rh-k">' + C.workspaceLbl + '</div>' +
            '<div class="rh-files">' + filesHtml + '</div>' +
          '</div>' +
          '<div class="rh-block rh-locked">' +
            '<div class="rh-k">' + icoSvg('lock', 'ico-13') + '<span>' + C.keysLbl + '</span></div>' +
            '<div class="rh-lock-val">' + C.keysVal + '</div>' +
          '</div>';

        if (animate && motionOK()) {
          deviceWrap.classList.remove('is-switching');
          void deviceWrap.offsetWidth;
          deviceWrap.innerHTML = shellHtml;
          deviceWrap.classList.add('is-switching');
        } else {
          deviceWrap.classList.remove('is-switching');
          deviceWrap.innerHTML = shellHtml;
        }
        var threadEl = $('.relay-thread', deviceWrap);
        if (threadEl) threadEl.scrollTop = threadEl.scrollHeight;
        hostCard.innerHTML = hostHtml;
      });
    }

    var relayRunner = createSectionRunner({
      observeEl: stage,
      hoverEl: stage,
      toggleBtn: $('#relayToggle'),
      toggleTxt: $('#relayToggleTxt'),
      onStop: function () { pointer.hide(); },
      onReduced: function () { renderFrame('web', false); },
      onMotionRestore: function () { renderFrame(activeFrame, false); },
      loop: async function (g, r) {
        await r.wait(3200, g);
        var next = FRAMES[(FRAMES.indexOf(activeFrame) + 1) % FRAMES.length];
        var nextTab = $('[data-relay-tab="' + next + '"]', stage);
        if (nextTab) {
          await pointer.click(nextTab, g, r);
        } else {
          renderFrame(next, true);
        }
        await r.wait(800, g);
      }
    });

    tabs.forEach(function (tab) {
      tab.addEventListener('click', function (e) {
        if (e.isTrusted) relayRunner.takeover();
        renderFrame(tab.dataset.relayTab, true);
      });
    });

    stage.addEventListener('pointerdown', function (e) {
      if (e.isTrusted && !e.target.closest('#relayToggle')) {
        relayRunner.takeover();
      }
    }, true);

    document.addEventListener('rokbot:lang', function () {
      relayRunner.paintToggle();
      renderFrame(activeFrame, false);
    });

    renderFrame(motionOK() ? 'phone' : 'web', false);
  }

  function initWhatsNewDemos() {
    var cycleTimers = [];
    function autoCycle(root, items, applyFn, delayMs) {
      if (!root || !items || items.length < 2) return;
      var stopped = false;
      var hovered = false;
      var visible = false;
      var idx = 0;
      var timer = null;

      function stopForever() {
        stopped = true;
        if (timer) { clearInterval(timer); timer = null; }
      }
      function tick() {
        if (stopped || hovered || !visible || document.hidden || !motionOK()) return;
        idx = (idx + 1) % items.length;
        applyFn(items[idx], false);
      }
      function start() {
        if (stopped || timer || !motionOK()) return;
        timer = setInterval(tick, delayMs || 3400);
      }
      root.addEventListener('pointerdown', function () { stopForever(); }, true);
      root.addEventListener('keydown', function (e) {
        if (e.key === 'Enter' || e.key === ' ') stopForever();
      }, true);
      root.addEventListener('pointerenter', function (e) {
        if (e.pointerType === 'mouse') hovered = true;
      });
      root.addEventListener('pointerleave', function () { hovered = false; });

      if ('IntersectionObserver' in window) {
        new IntersectionObserver(function (entries) {
          visible = entries[0].isIntersecting;
          if (visible && !stopped && motionOK()) start();
          else if (!visible && timer) { clearInterval(timer); timer = null; }
        }, { threshold: 0.15 }).observe(root);
      } else {
        visible = true;
        start();
      }
      document.addEventListener('visibilitychange', function () {
        if (document.hidden && timer) { clearInterval(timer); timer = null; }
        else if (!document.hidden && visible && !stopped && motionOK()) start();
      });
      cycleTimers.push(stopForever);
    }

    // 00. 12-07 A: In-chat Coding Card & Floating Drawer (Experimental)
    var drawerDemo = $('#wnDrawerDemo');
    if (drawerDemo) {
      var dStage = $('[data-wn-drawer-stage]', drawerDemo);
      var dBtns = $$('[data-wn-drawer]', drawerDemo);
      var dOpenBtn = $('[data-wn-drawer-open]', drawerDemo);
      var dCloseBtn = $('[data-wn-drawer-close]', drawerDemo);
      var dPanes = $$('[data-wn-drawer-pane]', drawerDemo);
      var setDrawerState = function (mode) {
        dBtns.forEach(function (b) {
          var on = b.dataset.wnDrawer === mode;
          b.classList.toggle('is-active', on);
          b.setAttribute('aria-pressed', on ? 'true' : 'false');
        });
        var isOpen = mode !== 'card';
        if (dStage) dStage.classList.toggle('is-open', isOpen);
        dPanes.forEach(function (p) {
          p.classList.toggle('is-active', p.dataset.wnDrawerPane === (isOpen ? mode : 'activity'));
        });
      };
      dBtns.forEach(function (b) {
        b.addEventListener('click', function () { setDrawerState(b.dataset.wnDrawer); });
      });
      if (dOpenBtn) dOpenBtn.addEventListener('click', function () { setDrawerState('activity'); });
      if (dCloseBtn) dCloseBtn.addEventListener('click', function () { setDrawerState('card'); });
      autoCycle(drawerDemo, ['card', 'activity', 'diff', 'terminal'], setDrawerState, 3000);
    }

    // 00b. 12-07 B: CUA Driver & Plugin Host (Experimental)
    var cuaDemo = $('#wnCuaDemo');
    if (cuaDemo) {
      var cuaBtns = $$('[data-wn-cua]', cuaDemo);
      var cuaPanes = $$('[data-wn-cua-pane]', cuaDemo);
      var setCua = function (id) {
        cuaBtns.forEach(function (b) {
          var on = b.dataset.wnCua === id;
          b.classList.toggle('is-active', on);
          b.setAttribute('aria-pressed', on ? 'true' : 'false');
        });
        cuaPanes.forEach(function (p) { p.classList.toggle('is-active', p.dataset.wnCuaPane === id); });
      };
      cuaBtns.forEach(function (b) { b.addEventListener('click', function () { setCua(b.dataset.wnCua); }); });
      autoCycle(cuaDemo, ['cua', 'native', 'hires'], setCua, 3200);
    }

    // 00c. 12-07 C: Task Sync, Shell Humanizer & Group/Box Relay
    var t1207Demo = $('#wnTasks1207Demo');
    if (t1207Demo) {
      var tBtns = $$('[data-wn-t1207]', t1207Demo);
      var tPanes = $$('[data-wn-t1207-pane]', t1207Demo);
      var setT1207 = function (id) {
        tBtns.forEach(function (b) {
          var on = b.dataset.wnT1207 === id;
          b.classList.toggle('is-active', on);
          b.setAttribute('aria-pressed', on ? 'true' : 'false');
        });
        tPanes.forEach(function (p) { p.classList.toggle('is-active', p.dataset.wnT1207Pane === id); });
      };
      tBtns.forEach(function (b) { b.addEventListener('click', function () { setT1207(b.dataset.wnT1207); }); });
      autoCycle(t1207Demo, ['shell', 'group', 'box'], setT1207, 3200);
    }

    // 00d. 12-07 D: Image Guardrail & 1.7.5 Polish
    var g1207Demo = $('#wnGuard1207Demo');
    if (g1207Demo) {
      var gBtns = $$('[data-wn-g1207]', g1207Demo);
      var gPanes = $$('[data-wn-g1207-pane]', g1207Demo);
      var setG1207 = function (id) {
        gBtns.forEach(function (b) {
          var on = b.dataset.wnG1207 === id;
          b.classList.toggle('is-active', on);
          b.setAttribute('aria-pressed', on ? 'true' : 'false');
        });
        gPanes.forEach(function (p) { p.classList.toggle('is-active', p.dataset.wnG1207Pane === id); });
      };
      gBtns.forEach(function (b) { b.addEventListener('click', function () { setG1207(b.dataset.wnG1207); }); });
      autoCycle(g1207Demo, ['guard', 'blink', 'preview'], setG1207, 3300);
    }

    // Interactive wiring for Playground Tab 06 (Plugins & In-Chat Floating Session Drawer)
    var cLayout = $('#simCodingLayout');
    if (cLayout) {
      var cdTabs = $$('[data-cd-tab]', cLayout);
      var cdPanes = $$('[data-cd-pane]', cLayout);
      var cdEngBtns = $$('[data-cd-eng]', cLayout);
      var cdEngLabel = $('#simCdEngineBadge');
      var cardEngLabel = $('#simOrcaEngineBadge');
      var openBtn = $('#simOrcaOpenBtn');
      var closeBtn = $('#simCdCloseBtn');
      var appBox = $('#simCdApprovalBox');
      var appBtn = $('#simCdApproveBtn');
      var appStat = $('#simCdApprovalStatus');
      var lineBtn = $('#simCdDiffLineBtn');
      var commentBox = $('#simCdCommentBox');
      var commitBtn = $('#simCdCommitBtn');
      var commitStat = $('#simCdCommitStatus');
      var termOut = $('#simCdTermOut');
      var termChips = $$('[data-cd-cmd]', cLayout);

      function selectCdTab(id) {
        cdTabs.forEach(function (b) { b.classList.toggle('is-active', b.dataset.cdTab === id); });
        cdPanes.forEach(function (p) { p.classList.toggle('is-active', p.dataset.cdPane === id); });
      }
      function setCdOpen(open) {
        cLayout.classList.toggle('is-drawer-open', Boolean(open));
      }
      function resetCodingDemo() {
        setCdOpen(false);
        selectCdTab('activity');
        if (appStat) {
          appStat.hidden = true;
        }
        if (appBox) appBox.classList.remove('is-done');
        if (appBtn) appBtn.disabled = false;
        if (commentBox) commentBox.hidden = true;
        if (commitStat) commitStat.hidden = true;
        if (commitBtn) commitBtn.disabled = false;
        if (termOut) termOut.textContent = '$ node --test  →  2 pass, 0 fail (feat/inpage-drawer)';
      }
      window.__rokbotResetCodingDemo = resetCodingDemo;

      if (openBtn) openBtn.addEventListener('click', function () { setCdOpen(true); });
      if (closeBtn) closeBtn.addEventListener('click', function () { setCdOpen(false); });
      cdTabs.forEach(function (b) {
        b.addEventListener('click', function () { selectCdTab(b.dataset.cdTab); });
      });
      cdEngBtns.forEach(function (b) {
        b.addEventListener('click', function () {
          var nm = b.dataset.cdEng;
          cdEngBtns.forEach(function (x) { x.classList.toggle('is-active', x === b); });
          if (cdEngLabel) cdEngLabel.textContent = nm;
          if (cardEngLabel) cardEngLabel.textContent = nm;
        });
      });
      if (appBtn) {
        appBtn.addEventListener('click', function () {
          appBtn.disabled = true;
          if (appStat) appStat.hidden = false;
        });
      }
      if (lineBtn && commentBox) {
        lineBtn.addEventListener('click', function () {
          commentBox.hidden = !commentBox.hidden;
        });
      }
      if (commitBtn && commitStat) {
        commitBtn.addEventListener('click', function () {
          commitBtn.disabled = true;
          commitStat.hidden = false;
        });
      }
      termChips.forEach(function (chip) {
        chip.addEventListener('click', function () {
          if (termOut) termOut.textContent = chip.dataset.cdOut || chip.dataset.cdCmd;
        });
      });
    }

    // 0. 12-05 A: Streaming voice calls
    var voiceDemo = $('#wnVoiceDemo');
    if (voiceDemo) {
      var voiceBtns = $$('[data-wn-voice]', voiceDemo);
      var voicePanes = $$('[data-wn-voice-pane]', voiceDemo);
      var voiceTarget = $('[data-wn-voice-target]', voiceDemo);
      var setVoice = function (id) {
        voiceBtns.forEach(function (b) {
          var on = b.dataset.wnVoice === id;
          b.classList.toggle('is-active', on);
          b.setAttribute('aria-pressed', on ? 'true' : 'false');
        });
        voicePanes.forEach(function (p) {
          p.classList.toggle('is-active', p.dataset.wnVoicePane === id);
        });
        if (voiceTarget) voiceTarget.textContent = id === 'batch' ? 'Wait Full Text' : '240 ms Jitter';
        voiceDemo.classList.toggle('is-batch', id === 'batch');
      };
      voiceBtns.forEach(function (b) {
        b.addEventListener('click', function () { setVoice(b.dataset.wnVoice); });
      });
      autoCycle(voiceDemo, ['stream', 'batch'], setVoice, 3400);
    }

    // 0b. 12-05 B: Task capsule & proactive check-ins
    var capDemo = $('#wnCapsuleDemo');
    if (capDemo) {
      var capBtns = $$('[data-wn-cap]', capDemo);
      var capPanes = $$('[data-wn-cap-pane]', capDemo);
      var capPill = $('[data-wn-cap-pill]', capDemo);
      var CAP_PILLS = { running: 'Capsule · ON', quiet: 'Quiet · DND', stopped: 'Cleared · 0' };
      var setCap = function (id) {
        capBtns.forEach(function (b) {
          var on = b.dataset.wnCap === id;
          b.classList.toggle('is-active', on);
          b.setAttribute('aria-pressed', on ? 'true' : 'false');
        });
        capPanes.forEach(function (p) {
          p.classList.toggle('is-active', p.dataset.wnCapPane === id);
        });
        if (capPill) capPill.textContent = CAP_PILLS[id] || id;
      };
      capBtns.forEach(function (b) {
        b.addEventListener('click', function () { setCap(b.dataset.wnCap); });
      });
      autoCycle(capDemo, ['running', 'quiet', 'stopped'], setCap, 3200);
    }

    // 0c. 12-05 C: 1.7.0 platform highlights
    var c170Demo = $('#wnClient170Demo');
    if (c170Demo) {
      var c170Btns = $$('[data-wn-c170]', c170Demo);
      var c170Panes = $$('[data-wn-c170-pane]', c170Demo);
      var setC170 = function (id) {
        c170Btns.forEach(function (b) {
          var on = b.dataset.wnC170 === id;
          b.classList.toggle('is-active', on);
          b.setAttribute('aria-pressed', on ? 'true' : 'false');
        });
        c170Panes.forEach(function (p) {
          p.classList.toggle('is-active', p.dataset.wnC170Pane === id);
        });
      };
      c170Btns.forEach(function (b) {
        b.addEventListener('click', function () { setC170(b.dataset.wnC170); });
      });
      autoCycle(c170Demo, ['desktop', 'web', 'android'], setC170, 3300);
    }

    // 0d. 12-05 D: Per-user policy presets
    var permDemo = $('#wnPermDemo');
    if (permDemo) {
      var permBtns = $$('[data-wn-perm]', permDemo);
      var permPanes = $$('[data-wn-perm-pane]', permDemo);
      var setPerm = function (id) {
        permBtns.forEach(function (b) {
          var on = b.dataset.wnPerm === id;
          b.classList.toggle('is-active', on);
          b.setAttribute('aria-pressed', on ? 'true' : 'false');
        });
        permPanes.forEach(function (p) {
          p.classList.toggle('is-active', p.dataset.wnPermPane === id);
        });
      };
      permBtns.forEach(function (b) {
        b.addEventListener('click', function () { setPerm(b.dataset.wnPerm); });
      });
      autoCycle(permDemo, ['admin', 'member', 'restricted'], setPerm, 3100);
    }

    // 1. 12-03 A: Admin 5-group nav
    var navDemo = $('#wnNavDemo');
    if (navDemo) {
      var navBtns = $$('[data-wn-nav]', navDemo);
      var navPanes = $$('[data-wn-nav-pane]', navDemo);
      var setNav = function (id) {
        navBtns.forEach(function (b) {
          var on = b.dataset.wnNav === id;
          b.classList.toggle('is-active', on);
          b.setAttribute('aria-selected', on ? 'true' : 'false');
        });
        navPanes.forEach(function (p) {
          p.classList.toggle('is-active', p.dataset.wnNavPane === id);
        });
      };
      navBtns.forEach(function (b) {
        b.addEventListener('click', function () { setNav(b.dataset.wnNav); });
      });
      autoCycle(navDemo, navBtns.map(function (b) { return b.dataset.wnNav; }), setNav, 3200);
    }

    // 2. 12-03 B: Multi-Box routing
    var boxDemo = $('#wnBoxDemo');
    if (boxDemo) {
      var boxBtns = $$('[data-wn-box]', boxDemo);
      var boxPanes = $$('[data-wn-box-pane]', boxDemo);
      var boxTarget = $('[data-wn-box-target]', boxDemo);
      var TARGET_NAMES = {
        local: 'local-box',
        instabox: 'instabox-cloud',
        none: 'host-local',
        offline: '503 unavailable'
      };
      var setBox = function (id) {
        boxBtns.forEach(function (b) {
          var on = b.dataset.wnBox === id;
          b.classList.toggle('is-active', on);
          b.setAttribute('aria-pressed', on ? 'true' : 'false');
        });
        boxPanes.forEach(function (p) {
          p.classList.toggle('is-active', p.dataset.wnBoxPane === id);
        });
        if (boxTarget) boxTarget.textContent = TARGET_NAMES[id] || id;
        boxDemo.classList.toggle('is-err', id === 'offline' || id === 'none');
      };
      boxBtns.forEach(function (b) {
        b.addEventListener('click', function () { setBox(b.dataset.wnBox); });
      });
      autoCycle(boxDemo, ['local', 'instabox', 'none', 'offline'], setBox, 3000);
    }

    // 3. 12-03 C: Image & context prefix reuse
    var ctxDemo = $('#wnCtxDemo');
    if (ctxDemo) {
      var ctxBtns = $$('[data-wn-ctx]', ctxDemo);
      var ctxPanes = $$('[data-wn-ctx-pane]', ctxDemo);
      var setCtx = function (id) {
        ctxBtns.forEach(function (b) {
          var on = b.dataset.wnCtx === id;
          b.classList.toggle('is-active', on);
          b.setAttribute('aria-pressed', on ? 'true' : 'false');
        });
        ctxPanes.forEach(function (p) {
          var on = p.dataset.wnCtxPane === id;
          p.classList.toggle('is-active', on);
          if (p.hasAttribute('data-active')) p.setAttribute('data-active', on ? 'true' : 'false');
        });
        ctxDemo.classList.toggle('is-raw', id === 'raw');
      };
      ctxBtns.forEach(function (b) {
        b.addEventListener('click', function () { setCtx(b.dataset.wnCtx); });
      });
      autoCycle(ctxDemo, ['opt', 'raw'], setCtx, 3600);
    }

    // 4. 12-03 D: Container hint disclosure
    var hintDemo = $('#wnHintDemo');
    if (hintDemo) {
      var hintBtn = $('.wn-hint-toggle', hintDemo);
      var hintBody = $('.wn-hint-body', hintDemo);
      if (hintBtn && hintBody) {
        hintBtn.addEventListener('click', function () {
          var next = hintBtn.getAttribute('aria-expanded') !== 'true';
          hintBtn.setAttribute('aria-expanded', next ? 'true' : 'false');
          hintBody.hidden = !next;
        });
      }
    }

    // 5. 12-01 A: Auto-approve rule modes
    var approveDemo = $('#wnApproveDemo');
    if (approveDemo) {
      var modeBtns = $$('[data-wn-mode]', approveDemo);
      var modePanes = $$('[data-wn-mode-pane]', approveDemo);
      var setMode = function (id) {
        modeBtns.forEach(function (b) {
          var on = b.dataset.wnMode === id;
          b.classList.toggle('is-active', on);
          b.setAttribute('aria-pressed', on ? 'true' : 'false');
        });
        modePanes.forEach(function (p) {
          p.classList.toggle('is-active', p.dataset.wnModePane === id);
        });
      };
      modeBtns.forEach(function (b) {
        b.addEventListener('click', function () { setMode(b.dataset.wnMode); });
      });
      autoCycle(approveDemo, ['apply', 'log', 'off'], setMode, 3200);
    }

    // 6. 12-01 B: Image delivery pipeline
    var imgDemo = $('#wnImgDemo');
    if (imgDemo) {
      var imgBtns = $$('[data-wn-img]', imgDemo);
      var imgPanes = $$('[data-wn-img-pane]', imgDemo);
      var stepAttach = $('[data-wn-img-attach]', imgDemo);
      var stepChat = $('[data-wn-img-chat]', imgDemo);
      var setImg = function (id) {
        imgBtns.forEach(function (b) {
          var on = b.dataset.wnImg === id;
          b.classList.toggle('is-active', on);
          b.setAttribute('aria-pressed', on ? 'true' : 'false');
        });
        imgPanes.forEach(function (p) {
          p.classList.toggle('is-active', p.dataset.wnImgPane === id);
        });
        if (stepAttach) {
          stepAttach.classList.toggle('is-ok', id === 'ok');
          stepAttach.classList.toggle('is-err', id === 'err');
        }
        if (stepChat) {
          stepChat.classList.toggle('is-ok', id === 'ok');
        }
      };
      setImg('ok');
      imgBtns.forEach(function (b) {
        b.addEventListener('click', function () { setImg(b.dataset.wnImg); });
      });
      autoCycle(imgDemo, ['ok', 'err'], setImg, 3400);
    }

    // 7. 12-01 D: Usage fold pagination
    var foldDemo = $('#wnFoldDemo');
    if (foldDemo) {
      var pageBtns = $$('[data-wn-page]', foldDemo);
      var pagePanes = $$('[data-wn-page-pane]', foldDemo);
      var foldPill = $('.wn-fold-pill', foldDemo);
      var setPage = function (id, flash) {
        pageBtns.forEach(function (b) {
          var on = b.dataset.wnPage === id;
          b.classList.toggle('is-active', on);
          b.setAttribute('aria-pressed', on ? 'true' : 'false');
        });
        pagePanes.forEach(function (p) {
          p.classList.toggle('is-active', p.dataset.wnPagePane === id);
        });
        if (flash && foldPill && motionOK()) {
          foldPill.classList.remove('is-flash');
          void foldPill.offsetWidth;
          foldPill.classList.add('is-flash');
        }
      };
      pageBtns.forEach(function (b) {
        b.addEventListener('click', function () { setPage(b.dataset.wnPage, true); });
      });
      autoCycle(foldDemo, ['1', '2', '3'], function (id) { setPage(id, true); }, 3100);
    }

    // 8. 12-01 E: Diagnostics & redacted backup
    var diagDemo = $('#wnDiagDemo');
    if (diagDemo) {
      var diagBtns = $$('[data-wn-diag]', diagDemo);
      var diagPanes = $$('[data-wn-diag-pane]', diagDemo);
      var setDiag = function (id) {
        diagBtns.forEach(function (b) {
          var on = b.dataset.wnDiag === id;
          b.classList.toggle('is-active', on);
          b.setAttribute('aria-pressed', on ? 'true' : 'false');
        });
        diagPanes.forEach(function (p) {
          p.classList.toggle('is-active', p.dataset.wnDiagPane === id);
        });
      };
      diagBtns.forEach(function (b) {
        b.addEventListener('click', function () { setDiag(b.dataset.wnDiag); });
      });
      autoCycle(diagDemo, ['health', 'backup'], setDiag, 3500);
    }
  }

  measureWork('rokbot-motion-init', function () {
    initQuickstartMotion();
    initPlatformsMotion();
    initClientsRelayMotion();
    initWhatsNewDemos();
  });
})();
