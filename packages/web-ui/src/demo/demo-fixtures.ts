import type {
  AgentSummary,
  HostSettings,
  ModelSummaryResponse,
  NotificationItem,
  TolerantTranscriptEntry,
  UsageReportResponse,
} from '@rokbot/protocol';
import type {
  ActivityInboxItem,
  ContextOverviewItem,
  InstalledPluginRecord,
  MarketplacePluginItem,
  PluginRuntimePayload,
  PluginWorkbenchTabItem,
  RoutineRunRecord,
  VoiceCallRecordPayload,
  WebhookRecord,
} from '@/transport/api-client';

export type DemoLang = 'zh-CN' | 'en';

export interface DemoCanvasAnnotation {
  id: string;
  canvasId: string;
  userId: string;
  xPct: number;
  yPct: number;
  selector: string;
  comment: string;
  status: 'open' | 'resolved';
  createdAtMs: number;
}

export interface DemoAutomationRecord {
  id: string;
  agentId: string;
  name: string;
  triggerType: 'cron' | 'webhook' | 'event' | 'manual';
  cron?: string;
  timeZone?: string;
  prompt: string;
  enabled: boolean;
  unattendedPolicy?: 'ask' | 'allow-read-only' | 'allow-all' | 'skip';
  schedule?: { kind: 'cron' | 'webhook' | 'event' | 'manual'; cron?: string; timeZone?: string };
  lastRunAtMs?: number | null;
  lastRunStatus?: 'ok' | 'error' | null;
  createdAtMs: number;
  updatedAtMs: number;
  webhook?: {
    id: string;
    targetUrl: string;
    headers: Record<string, string>;
    secret: string;
    secretPreview: string;
  } | null;
}

export interface DemoCanvasRecord {
  id: string;
  agentId: string;
  title: string;
  html: string;
  visibility: 'private' | 'public';
  version: number;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface DemoLibraryDoc {
  id: string;
  agentId: string;
  title: string;
  content: string;
  updatedAtMs: number;
}

export interface DemoDataset {
  lang: DemoLang;
  agents: AgentSummary[];
  transcripts: Record<string, TolerantTranscriptEntry[]>;
  canvases: Record<string, DemoCanvasRecord>;
  annotationsByCanvas: Record<string, DemoCanvasAnnotation[]>;
  automationsByAgent: Record<string, DemoAutomationRecord[]>;
  automationRunsById: Record<string, RoutineRunRecord[]>;
  webhooks: Array<WebhookRecord & { headers?: Record<string, string> }>;
  hostSettings: HostSettings;
  modelSummary: ModelSummaryResponse;
  contextByAgent: Record<string, ContextOverviewItem>;
  memoryByAgent: Record<string, string>;
  voiceCalls: Record<string, VoiceCallRecordPayload>;
  notifications: NotificationItem[];
  activityInbox: ActivityInboxItem[];
  plugins: InstalledPluginRecord[];
  marketplace: MarketplacePluginItem[];
  docs: DemoLibraryDoc[];
  filesByAgent: Record<string, Array<{ name: string; size: number; mimeType: string; content: string; updatedAtMs: number }>>;
}

export function buildUsageCanvasHtml(lang: DemoLang, version = 2): string {
  const isEn = lang === 'en';
  const isV2 = version >= 2;
  return `<!doctype html>
<html lang="${isEn ? 'en' : 'zh-CN'}">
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
      <div class="title">${isEn ? 'Multi-Model Token Analytics' : '多模型 Token 用量看板'}${isV2 ? `<span class="vbadge">v${version} · ${isEn ? 'Pin-Updated' : '图钉已修订'}</span>` : ''}</div>
      <div class="sub">${isEn ? 'Sandboxed Interactive Canvas · Click Annotate to pin changes' : '沙箱隔离交互画布 · 点击右上角「批注」可插图钉修订'}</div>
    </div>
    <div class="seg" role="tablist">
      <button type="button" class="active" data-range="today">${isEn ? 'Today' : '今日'}</button>
      <button type="button" data-range="7d">${isEn ? '7D' : '7 天'}</button>
      <button type="button" data-range="30d">${isEn ? '30D' : '30 天'}</button>
    </div>
  </div>
  <div class="kpis">
    <div class="kpi"><div class="kpi-label">${isEn ? 'Total Tokens' : '总 Token'}</div><div class="kpi-val" id="kTok">4.1M</div></div>
    <div class="kpi"><div class="kpi-label">${isEn ? 'Cache Hit' : '缓存命中'}</div><div class="kpi-val" id="kHit">78%</div></div>
    <div class="kpi"><div class="kpi-label">${isEn ? 'Requests' : '总调用'}</div><div class="kpi-val" id="kReq">342</div></div>
  </div>
  <div class="chart">
    <div class="bars">
      <div class="bar-col"><span class="bar-val" id="v0">1.6M</span><div class="bar" id="b0" style="height:88%;background:var(--c1)"></div></div>
      <div class="bar-col"><span class="bar-val" id="v1">${isV2 ? '1.2M ★' : '1.2M'}</span><div class="bar${isV2 ? ' bar-highlight' : ''}" id="b1" style="height:66%;background:var(--c2)"></div></div>
      <div class="bar-col"><span class="bar-val" id="v2">0.8M</span><div class="bar" id="b2" style="height:44%;background:var(--c3)"></div></div>
      <div class="bar-col"><span class="bar-val" id="v3">0.5M</span><div class="bar" id="b3" style="height:28%;background:var(--c4)"></div></div>
    </div>
    <div class="labels"><span>GPT-5.4</span><span>Gemini 3.1${isV2 ? ' · 79%' : ''}</span><span>DeepSeek</span><span>Qwen3</span></div>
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
</script>
</body>
</html>`;
}

export function createDemoDataset(lang: DemoLang = 'zh-CN'): DemoDataset {
  const isEn = lang === 'en';
  const now = Date.now();
  const min = 60_000;
  const hour = 3_600_000;

  const canvasId = 'cnv-demo-usage';
  const canvasTitle = isEn ? 'Token Analytics Canvas' : '用量分析交互画布';
  const canvasHtml = buildUsageCanvasHtml(lang, 2);
  const pinComment = isEn
    ? 'Highlight the Gemini 3.1 Pro bar and add a cache-hit comparison badge'
    : '把 Gemini 3.1 Pro 的柱状图高亮一下，并加上缓存命中率对比';

  const agents: AgentSummary[] = [
    {
      id: 'nova',
      name: 'Nova',
      title: isEn ? 'Canvas & Data Analyst' : '交互画布与数据分析',
      description: isEn
        ? 'Turns logs and metrics into shareable sandboxed interactive Canvas apps.'
        : '将指标与日志转化为可直接分享的沙箱交互式画布。',
      role: 'assistant',
      avatarDataUrl: null,
      avatarUrl: null,
      avatarShape: 'pill',
      avatarColor: 'blue',
      avatarStyle: 'orb',
      createdAtMs: now - 14 * 24 * hour,
      updatedAtMs: now - 2 * min,
      isActive: true,
      isRunning: false,
      isComposingMessage: false,
      hasUnread: false,
      unreadCount: 0,
      lastMessageAt: now - 2 * min,
      lastActivityAt: now - 2 * min,
      lastViewedAt: now - 1 * min,
      lastMessageAuthorId: 'nova',
      lastMessagePreview: isEn
        ? 'Updated Token Analytics Canvas to v2 from pin feedback'
        : '已根据画布图钉批注更新看板至 v2',
      notifyOnUpdates: true,
      isGroup: false,
      pinned: true,
    } as unknown as AgentSummary,
    {
      id: 'atlas',
      name: 'Atlas',
      title: isEn ? 'DevOps & Cloud Computer' : '云电脑与运维发布',
      description: isEn
        ? 'Manages sandboxed boxd Linux computers with approval-gated execution.'
        : '操控沙箱 Linux 云电脑（boxd），所有高风险命令均需人工审批。',
      role: 'assistant',
      avatarDataUrl: null,
      avatarUrl: null,
      avatarShape: 'shield',
      avatarColor: 'green',
      avatarStyle: 'orb',
      createdAtMs: now - 12 * 24 * hour,
      updatedAtMs: now - 6 * min,
      isActive: false,
      isRunning: false,
      isComposingMessage: false,
      hasUnread: true,
      unreadCount: 1,
      pendingAction: {
        kind: 'approval',
        since: now - 6 * min,
        entryId: 'atlas-approval-1',
      },
      lastMessageAt: now - 6 * min,
      lastActivityAt: now - 6 * min,
      lastViewedAt: now - 25 * min,
      lastMessageAuthorId: 'atlas',
      lastMessagePreview: isEn
        ? 'Approval needed: docker compose up -d --build'
        : '等待审批：docker compose up -d --build',
      notifyOnUpdates: true,
      isGroup: false,
      pinned: true,
    } as unknown as AgentSummary,
    {
      id: 'echo',
      name: 'Echo',
      title: isEn ? 'Voice & Model Routing' : '实时语音与模型热切',
      description: isEn
        ? 'Realtime voice transcripts, voice memo playback & zero-downtime model switching.'
        : '实时语音转写、通话小票回放与多模型路由热切换。',
      role: 'assistant',
      avatarDataUrl: null,
      avatarUrl: null,
      avatarShape: 'circle',
      avatarColor: 'purple',
      avatarStyle: 'orb',
      createdAtMs: now - 10 * 24 * hour,
      updatedAtMs: now - 18 * min,
      isActive: false,
      isRunning: false,
      isComposingMessage: false,
      hasUnread: true,
      unreadCount: 1,
      lastMessageAt: now - 18 * min,
      lastActivityAt: now - 18 * min,
      lastViewedAt: now - 60 * min,
      lastMessageAuthorId: 'echo',
      lastMessagePreview: isEn
        ? 'Voice call · 1m 17s · Transcript ready'
        : '语音通话 · 1 分 17 秒 · 已生成转写记录',
      notifyOnUpdates: true,
      isGroup: false,
      pinned: false,
    } as unknown as AgentSummary,
    {
      id: 'forge',
      name: 'Forge',
      title: isEn ? 'Plugins & Remote Dev' : '插件工作台与远程开发',
      description: isEn
        ? 'Coordinates Antigravity Remote tunnels, Tailcat ports & Coding Workbench.'
        : '托管反重力远程端口、Tailcat 隧道与编码工作台插件。',
      role: 'assistant',
      avatarDataUrl: null,
      avatarUrl: null,
      avatarShape: 'hex',
      avatarColor: 'amber',
      avatarStyle: 'orb',
      createdAtMs: now - 9 * 24 * hour,
      updatedAtMs: now - 45 * min,
      isActive: false,
      isRunning: false,
      isComposingMessage: false,
      hasUnread: false,
      unreadCount: 0,
      lastMessageAt: now - 45 * min,
      lastActivityAt: now - 45 * min,
      lastViewedAt: now - 30 * min,
      lastMessageAuthorId: 'forge',
      lastMessagePreview: isEn
        ? '3 local dev ports auto-discovered via Tailcat'
        : '已通过 Tailcat 自动发现 3 个本地端口',
      notifyOnUpdates: true,
      isGroup: false,
      pinned: false,
    } as unknown as AgentSummary,
    {
      id: 'squad',
      name: isEn ? 'Launch Squad' : '发布冲刺群',
      title: isEn ? 'Multi-Bot Group · 3 members' : '多 Bot 协作群 · 3 位成员',
      description: isEn
        ? 'Collaborate with @Nova, @Atlas & @Forge in one shared thread.'
        : '在同一会话内 @Nova、@Atlas、@Forge 协同发布。',
      role: 'group',
      avatarDataUrl: null,
      avatarUrl: null,
      avatarShape: 'pill',
      avatarColor: 'teal',
      avatarStyle: 'orb',
      createdAtMs: now - 7 * 24 * hour,
      updatedAtMs: now - 90 * min,
      isActive: false,
      isRunning: false,
      isComposingMessage: false,
      hasUnread: false,
      unreadCount: 0,
      lastMessageAt: now - 90 * min,
      lastActivityAt: now - 90 * min,
      lastViewedAt: now - 70 * min,
      lastMessageAuthorId: 'forge',
      lastMessagePreview: isEn
        ? 'Forge: All 7 OTA channels verified green.'
        : 'Forge：7 个平台 OTA 增量通道校验通过。',
      notifyOnUpdates: true,
      isGroup: true,
      memberIds: ['nova', 'atlas', 'forge'],
    } as unknown as AgentSummary,
  ];

  const voiceCallId = 'vc-demo-0117';
  const voiceTurns = isEn
    ? [
        {
          id: 'vt-1',
          speaker: 'user' as const,
          text: 'Echo, switch our default coding route to Gemini 3.1 Pro and keep GPT-5.4 as fallback.',
          timestampMs: now - 19 * min - 77_000,
          hasCachedAudio: false,
        },
        {
          id: 'vt-2',
          speaker: 'assistant' as const,
          text: 'Done. Default route updated to Gemini 3.1 Pro with GPT-5.4 fallback and zero downtime.',
          timestampMs: now - 19 * min - 58_000,
          hasCachedAudio: false,
        },
        {
          id: 'vt-3',
          speaker: 'user' as const,
          text: 'Also confirm whether Desktop and Mobile receive the same streaming reply toggle.',
          timestampMs: now - 19 * min - 32_000,
          hasCachedAudio: false,
        },
        {
          id: 'vt-4',
          speaker: 'assistant' as const,
          text: 'Yes, streaming replies stay synced via SSE across Web, macOS, Windows, Linux, iOS, and Android.',
          timestampMs: now - 19 * min - 8_000,
          hasCachedAudio: false,
        },
      ]
    : [
        {
          id: 'vt-1',
          speaker: 'user' as const,
          text: 'Echo，帮我把默认编码路由切到 Gemini 3.1 Pro，GPT-5.4 作为自动兜底。',
          timestampMs: now - 19 * min - 77_000,
          hasCachedAudio: false,
        },
        {
          id: 'vt-2',
          speaker: 'assistant' as const,
          text: '已热切换完成。当前主路由为 Gemini 3.1 Pro，异常时无感回落至 GPT-5.4，无需重启 Host。',
          timestampMs: now - 19 * min - 58_000,
          hasCachedAudio: false,
        },
        {
          id: 'vt-3',
          speaker: 'user' as const,
          text: '顺便确认一下桌面端和移动端是不是实时同步流式输出？',
          timestampMs: now - 19 * min - 32_000,
          hasCachedAudio: false,
        },
        {
          id: 'vt-4',
          speaker: 'assistant' as const,
          text: '是的，Web、macOS、Windows、Linux、iOS 与 Android 都通过同一套 SSE 事件流实时同步。',
          timestampMs: now - 19 * min - 8_000,
          hasCachedAudio: false,
        },
      ];

  const voiceCalls: Record<string, VoiceCallRecordPayload> = {
    [voiceCallId]: {
      callId: voiceCallId,
      id: voiceCallId,
      agentId: 'echo',
      startedAtMs: now - 19 * min - 77_000,
      endedAtMs: now - 19 * min,
      durationMs: 77_000,
      status: 'completed',
      ending: 'user_hangup',
      turnCount: voiceTurns.length,
      summary: isEn
        ? 'Switched default route to Gemini 3.1 Pro (GPT-5.4 fallback) and verified cross-device SSE sync.'
        : '已完成 Gemini 3.1 Pro 主路由热切换（GPT-5.4 兜底），并确认六端 SSE 实时同步。',
      turns: voiceTurns,
    } as VoiceCallRecordPayload,
  };

  const transcripts: Record<string, TolerantTranscriptEntry[]> = {
    nova: [
      {
        id: 'nova-u1',
        seq: 1,
        kind: 'message',
        role: 'user',
        content: isEn
          ? 'Summarize this week’s model usage and generate a shareable interactive Canvas.'
          : '帮我整理本周各模型调用量，生成一个可直接分享的交互式画布。',
        timestampMs: now - 5 * min,
      },
      {
        id: 'nova-a1',
        seq: 2,
        kind: 'message',
        role: 'assistant',
        content: isEn
          ? `Here is a sandboxed **Interactive Canvas** summarizing token volume and cache hit rates across all 4 routed models. Click **Open** to expand, toggle visibility, or download as HTML.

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
\`\`\``
          : `已为你生成安全沙箱隔离的**交互式画布**，汇总了 4 个路由模型的 Token 用量与缓存命中率。点击下方卡片右上角「打开」可全屏查看、切换公开权限或导出 HTML：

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
\`\`\``,
        timestampMs: now - 2 * min,
        canvas: {
          id: canvasId,
          title: canvasTitle,
          html: canvasHtml,
        },
        author: { id: 'nova', name: 'Nova' },
      } as TolerantTranscriptEntry,
      {
        id: 'nova-u2-pin',
        seq: 3,
        kind: 'message',
        role: 'user',
        content: `[Canvas Feedback] Canvas "${canvasTitle}" (${canvasId}) at selector "rect:26,52,44,32":\n[👎] ${pinComment}`,
        timestampMs: now - 95_000,
      },
      {
        id: 'nova-a2-pin',
        seq: 4,
        kind: 'message',
        role: 'assistant',
        content: isEn
          ? `Applied your pin annotation and upgraded **${canvasTitle}** to **v2** — Gemini 3.1 Pro is now highlighted with its \`79%\` cache-hit badge. Click **Open → Annotate** to drop another pin or drag a region!`
          : `已按你的图钉批注将**${canvasTitle}**更新至 **v2**：高亮了 Gemini 3.1 Pro 柱状图并补充 \`79%\` 缓存命中对比。点击卡片**打开 → 批注**即可继续插图钉或拖选区域！`,
        timestampMs: now - 60_000,
        author: { id: 'nova', name: 'Nova' },
      },
    ],

    atlas: [
      {
        id: 'atlas-u1',
        seq: 1,
        kind: 'message',
        role: 'user',
        content: isEn
          ? 'Verify the boxd cloud computer health, then rebuild and run smoke checks.'
          : '检查一下 boxd 云电脑状态，然后重新构建并跑一遍冒烟测试。',
        timestampMs: now - 10 * min,
      },
      {
        id: 'atlas-tc1',
        seq: 2,
        kind: 'tool-call',
        toolCallId: 'tc-boxd-1',
        toolName: 'boxd.status',
        args: { machine: 'boxd-ubuntu-24.04' },
        timestampMs: now - 9 * min,
      } as TolerantTranscriptEntry,
      {
        id: 'atlas-tr1',
        seq: 3,
        kind: 'tool-result',
        toolCallId: 'tc-boxd-1',
        toolName: 'boxd.status',
        status: 'ok',
        output: { state: 'running', cpu: '34%', memory: '1.3 / 4.0 GB', tunnel: 'Tailcat P2P 18ms' },
        timestampMs: now - 8 * min,
      } as TolerantTranscriptEntry,
      {
        id: 'atlas-a1',
        seq: 4,
        kind: 'message',
        role: 'assistant',
        content: isEn
          ? 'The **boxd** sandbox is healthy (34% CPU, 1.3 GB RAM). Click the **Computer** icon in the top bar to open the live desktop preview, or approve the rebuild command below:'
          : '**boxd** 云电脑运行正常（CPU 34%，内存 1.3 GB）。你可以点击右上角**电脑图标**体验远程桌面画面，或在下方审批重建命令：',
        timestampMs: now - 7 * min,
        author: { id: 'atlas', name: 'Atlas' },
      },
      {
        id: 'atlas-approval-1',
        seq: 5,
        kind: 'approval',
        requestId: 'req-atlas-docker-1',
        approvalType: 'auto-review-approval',
        status: 'pending',
        title: isEn ? 'Run container rebuild & smoke check' : '执行容器重建与冒烟校验',
        subtitle: isEn
          ? 'Executes inside isolated boxd sandbox (rokbot-host + rokbot-boxd)'
          : '将在隔离的 boxd 沙箱中执行（rokbot-host + rokbot-boxd）',
        command: 'docker compose -f box/docker-compose.yml up -d --build && ./scripts/smoke-check.sh',
        detail: 'docker compose -f box/docker-compose.yml up -d --build && ./scripts/smoke-check.sh',
        caution: isEn
          ? 'Restarts container services briefly (~4s). Active sessions auto-reconnect via SSE.'
          : '会短暂重启容器服务（约 4 秒），在线会话将通过 SSE 自动重连。',
        rulePreview: 'allow boxd shell: docker compose -f box/docker-compose.yml *',
        surface: 'boxd-ubuntu-24.04',
        timestampMs: now - 6 * min,
      } as TolerantTranscriptEntry,
    ],

    echo: [
      {
        id: 'echo-u1',
        seq: 1,
        kind: 'message',
        role: 'user',
        content: isEn
          ? 'Let’s do a quick voice call to switch the default route.'
          : '打个语音电话快速确认一下模型热切方案吧。',
        timestampMs: now - 22 * min,
      },
      {
        id: 'echo-vc1',
        seq: 2,
        kind: 'send-message',
        timestampMs: now - 19 * min,
        author: { id: 'echo', name: 'Echo' },
        message: {
          type: 'voice-call-receipt',
          callId: voiceCallId,
          startedAtMs: now - 19 * min - 77_000,
          endedAtMs: now - 19 * min,
          durationMs: 77_000,
          turnCount: voiceTurns.length,
          status: 'completed',
          ending: 'user_hangup',
          summary: isEn
            ? 'Switched default route to Gemini 3.1 Pro with GPT-5.4 fallback.'
            : '主路由已热切换至 Gemini 3.1 Pro（GPT-5.4 兜底）。',
          turns: voiceTurns,
        },
      } as TolerantTranscriptEntry,
      {
        id: 'echo-a1',
        seq: 3,
        kind: 'message',
        role: 'assistant',
        content: isEn
          ? 'Tap the **voice call card** above to expand the full transcript. You can also click the **Model** selector in the detail panel to hot-swap between `GPT-5.4`, `Gemini 3.1 Pro`, `DeepSeek V4`, and `Qwen3`.'
          : '点击上方**语音通话记录卡片**即可直接展开完整转写对话。你也可以在右侧详情面板切换 `GPT-5.4`、`Gemini 3.1 Pro`、`DeepSeek V4` 与 `Qwen3` 路由。',
        timestampMs: now - 18 * min,
        author: { id: 'echo', name: 'Echo' },
      },
    ],

    forge: [
      {
        id: 'forge-u1',
        seq: 1,
        kind: 'message',
        role: 'user',
        content: isEn
          ? 'How are Antigravity Remote and local ports integrated?'
          : '反重力远程和本地开发端口是怎么通过插件机制接入的？',
        timestampMs: now - 48 * min,
      },
      {
        id: 'forge-a1',
        seq: 2,
        kind: 'message',
        role: 'assistant',
        content: isEn
          ? `Strict opt-in plugins keep the workspace clean — **uninstalled or disabled plugins never appear**.

1. **Auto-discovery**: Detects local Antigravity IDE and Vite dev ports automatically.
2. **Tailcat P2P Tunnel**: Forwards ports over encrypted 18ms peer-to-peer links with short-lived UI tickets.
3. **Deep-link Notifications**: Clicking a push notification opens the exact remote session tab.

Click the **Workbench** button at the bottom of the sidebar to open the live \`Antigravity Remote\` panel!`
          : `严格按需插件化设计——**未安装或未启用的插件绝不出现在侧栏或工作台中**：

1. **自动发现端口**：自动探测本机 Antigravity IDE 与开发服务器端口。
2. **Tailcat P2P 转发**：使用短期隔离 UI Ticket 经由加密隧道安全托管。
3. **通知直达会话**：点击推送消息直接跳转至对应的远程工作台标签。

点击左侧栏底部的**工作台图标**即可体验实时 \`Antigravity Remote\` 面板！`,
        timestampMs: now - 45 * min,
        author: { id: 'forge', name: 'Forge' },
      },
    ],

    squad: [
      {
        id: 'squad-u1',
        seq: 1,
        kind: 'message',
        role: 'user',
        content: isEn
          ? '@Nova @Atlas @Forge Status check before tagging RokBot 0.3?'
          : '@Nova @Atlas @Forge 发布 RokBot 0.3 前同步一下各自状态？',
        timestampMs: now - 95 * min,
      },
      {
        id: 'squad-a1',
        seq: 2,
        kind: 'message',
        role: 'assistant',
        senderName: 'Nova',
        author: { id: 'nova', name: 'Nova' },
        content: isEn
          ? 'Usage Canvas & interactive docs are ready, tested in both light and dark themes.'
          : '用量看板画布与文档已就绪，深浅色模式校验通过。',
        timestampMs: now - 93 * min,
      },
      {
        id: 'squad-a2',
        seq: 3,
        kind: 'message',
        role: 'assistant',
        senderName: 'Atlas',
        author: { id: 'atlas', name: 'Atlas' },
        content: isEn
          ? 'macOS arm64 DMG is notarized; Windows, Linux x64/arm64, Android & iOS builds are signed.'
          : 'macOS arm64 已公证签名，Windows、Linux 双架构、Android 与 iOS 全部打包完成。',
        timestampMs: now - 91 * min,
      },
      {
        id: 'squad-a3',
        seq: 4,
        kind: 'message',
        role: 'assistant',
        senderName: 'Forge',
        author: { id: 'forge', name: 'Forge' },
        content: isEn
          ? 'All 7 OTA incremental channels verified green on Cloudflare R2 (`RBDELTA1` saving 73–99%).'
          : '7 个平台 OTA 增量更新通道已在 Cloudflare R2 验证通过（`RBDELTA1` 节省 73%–99% 流量）。',
        timestampMs: now - 90 * min,
      },
    ],
  };

  const hostSettings: HostSettings = {
    pinnedAgentIds: ['nova', 'atlas'],
    sidebarSections: [],
    notifications: { isEnabled: true },
    playNotificationSound: false,
    botColorInChatEnabled: false,
  } as HostSettings;

  const modelSummary: ModelSummaryResponse = {
    ok: true,
    configured: true,
    needsModel: false,
    revision: 'demo-rev-1',
    providers: [
      { id: 'openai', name: 'OpenAI', apiFormat: 'openai', authType: 'oauth', oauthStatus: 'connected' },
      { id: 'google', name: 'Google AI', apiFormat: 'openai', authType: 'oauth', oauthStatus: 'connected' },
      { id: 'deepseek', name: 'DeepSeek', apiFormat: 'openai', authType: 'api-key', hasApiKey: true },
      { id: 'qwen', name: 'Qwen', apiFormat: 'openai', authType: 'api-key', hasApiKey: true },
    ],
    profiles: [
      { id: 'gpt-5-4', name: 'GPT-5.4', providerId: 'openai', model: 'gpt-5.4', contextWindowTokens: 1_000_000, efforts: ['low', 'medium', 'high'] },
      { id: 'gemini-3-1-pro', name: 'Gemini 3.1 Pro', providerId: 'google', model: 'gemini-3.1-pro', contextWindowTokens: 2_000_000, efforts: ['low', 'medium', 'high'] },
      { id: 'deepseek-v4', name: 'DeepSeek V4', providerId: 'deepseek', model: 'deepseek-chat-v4', contextWindowTokens: 256_000, efforts: ['medium', 'high'] },
      { id: 'qwen-3', name: 'Qwen3 Coder', providerId: 'qwen', model: 'qwen3-coder-plus', contextWindowTokens: 128_000, efforts: ['low', 'medium'] },
    ],
    defaultRoute: { profileId: 'gpt-5-4', effort: 'medium', fallbacks: [{ profileId: 'gemini-3-1-pro', effort: 'medium' }] },
    botRoutes: {
      nova: { profileId: 'gpt-5-4', effort: 'high', fallbacks: [] },
      atlas: { profileId: 'gemini-3-1-pro', effort: 'high', fallbacks: [] },
      echo: { profileId: 'deepseek-v4', effort: 'medium', fallbacks: [] },
      forge: { profileId: 'qwen-3', effort: 'medium', fallbacks: [] },
    },
    scenarioRoutes: {},
  } as unknown as ModelSummaryResponse;

  const contextByAgent: Record<string, ContextOverviewItem> = {
    nova: {
      agentId: 'nova',
      usedTokens: 48_200,
      contextWindowTokens: 1_000_000,
      remainingTokens: 951_800,
      breakdown: { system: 12_400, memory: 6_800, tools: 9_200, history: 19_800 },
      items: [
        {
          id: 'ctx-sys-1',
          category: 'system',
          label: isEn ? 'System Prompt & Persona' : '系统指令与角色人设',
          tokens: 12_400,
          preview: isEn ? 'Nova analyst guidelines, Canvas sandbox rules, Markdown style' : 'Nova 分析规范、画布沙箱安全约束与 Markdown 排版规则',
        },
        {
          id: 'ctx-mem-1',
          category: 'memory',
          label: isEn ? 'Persistent Markdown Memory' : '持久化 Markdown 记忆',
          tokens: 6_800,
          preview: isEn ? 'Prefers crisp KPI cards & dual-theme contrast checks' : '偏好简洁 KPI 指标卡，并自动校验深浅色模式对比度',
        },
        {
          id: 'ctx-tool-1',
          category: 'tools',
          label: isEn ? 'Canvas & Analytics Tool Schemas' : '画布与分析工具定义',
          tokens: 9_200,
          preview: 'canvas.create, canvas.update, usage.report, library.writeDoc',
        },
        {
          id: 'ctx-hist-1',
          category: 'history',
          label: isEn ? 'Recent Conversation Turns (12 msgs)' : '近期对话上下文（12 条）',
          tokens: 19_800,
          preview: isEn ? 'Multi-model token usage summary & interactive chart spec' : '本周多模型 Token 调用汇总与交互图表生成记录',
        },
      ],
    },
    atlas: {
      agentId: 'atlas',
      usedTokens: 64_500,
      contextWindowTokens: 2_000_000,
      remainingTokens: 1_935_500,
      breakdown: { system: 14_000, memory: 8_200, tools: 18_400, history: 23_900 },
      items: [
        {
          id: 'ctx-atlas-sys',
          category: 'system',
          label: isEn ? 'System Prompt & Safety Policy' : '系统指令与安全策略',
          tokens: 14_000,
          preview: isEn ? 'Approval-gated shell execution rules for boxd sandboxes' : 'boxd 沙箱命令审批规则与回滚保护机制',
        },
        {
          id: 'ctx-atlas-mem',
          category: 'memory',
          label: isEn ? 'Infrastructure Memory' : '运维基础设施记忆',
          tokens: 8_200,
          preview: 'boxd-ubuntu-24.04 · Tailcat P2P 18ms · Cloudflare R2 OTA',
        },
        {
          id: 'ctx-atlas-tool',
          category: 'tools',
          label: isEn ? 'boxd & CUA Tool Schemas' : 'boxd 与桌面操控工具定义',
          tokens: 18_400,
          preview: 'boxd.status, boxd.exec, boxd.screenshot, cua.click',
        },
        {
          id: 'ctx-atlas-hist',
          category: 'history',
          label: isEn ? 'Session Transcript & Logs' : '会话与容器日志上下文',
          tokens: 23_900,
          preview: 'docker compose -f box/docker-compose.yml up -d --build',
        },
      ],
    },
    echo: {
      agentId: 'echo',
      usedTokens: 29_100,
      contextWindowTokens: 256_000,
      remainingTokens: 226_900,
      breakdown: { system: 9_600, memory: 4_100, tools: 5_000, history: 10_400 },
      items: [
        {
          id: 'ctx-echo-sys',
          category: 'system',
          label: isEn ? 'Voice & Routing Instructions' : '语音与路由控制指令',
          tokens: 9_600,
          preview: isEn ? 'Low-latency VAD call handling and model hot-switch rules' : '低延迟 VAD 语音通话与单 Bot 模型热切规则',
        },
        {
          id: 'ctx-echo-hist',
          category: 'history',
          label: isEn ? 'Call Transcript (1m 17s)' : '通话转写上下文（1 分 17 秒）',
          tokens: 10_400,
          preview: isEn ? 'Switched default route to Gemini 3.1 Pro' : '主路由切换至 Gemini 3.1 Pro（GPT-5.4 兜底）',
        },
      ],
    },
    forge: {
      agentId: 'forge',
      usedTokens: 35_400,
      contextWindowTokens: 128_000,
      remainingTokens: 92_600,
      breakdown: { system: 11_000, memory: 5_200, tools: 9_800, history: 9_400 },
    },
    squad: {
      agentId: 'squad',
      usedTokens: 18_900,
      contextWindowTokens: 1_000_000,
      remainingTokens: 981_100,
      breakdown: { system: 8_000, memory: 2_400, tools: 3_100, history: 5_400 },
    },
  };

  const memoryByAgent: Record<string, string> = {
    nova: isEn
      ? `# Nova Memory\n\n- Prefers crisp KPI cards & sandboxed interactive Canvas HTML.\n- Always verifies both Light & Dark theme contrast.\n- Default model: \`GPT-5.4\` (1M context).`
      : `# Nova 记忆\n\n- 偏好生成简洁 KPI 指标卡与沙箱隔离的交互式画布。\n- 每次输出前检查浅色与深色模式对比度。\n- 默认模型：\`GPT-5.4\`（1M 上下文）。`,
    atlas: isEn
      ? `# Atlas Memory\n\n- Manages \`boxd-ubuntu-24.04\` over Tailcat P2P.\n- Requires manual approval before restarting production containers.`
      : `# Atlas 记忆\n\n- 经由 Tailcat P2P 管理 \`boxd-ubuntu-24.04\` 沙箱。\n- 重启线上容器前必须发起人工审批卡片。`,
    echo: isEn
      ? `# Echo Memory\n\n- Voice preference: \`zh-CN-XiaoxiaoNeural\` / \`alloy\`, speed 1.0×.\n- Keeps fallback route ready on \`GPT-5.4\`.`
      : `# Echo 记忆\n\n- 默认音色：\`晓晓 · 女声\` / \`alloy\`，语速 1.0×。\n- 默认兜底路由：\`GPT-5.4\`。`,
    forge: isEn
      ? `# Forge Memory\n\n- Tracks local Antigravity IDE ports & Vite previews.\n- Strictly opt-in plugin UI gating.`
      : `# Forge 记忆\n\n- 自动跟踪本机 Antigravity IDE 端口与 Vite 预览。\n- 严格遵循按需插件化显示原则。`,
    squad: isEn
      ? `# Launch Squad Notes\n\n- All 7 OTA channels on Cloudflare R2 verified.`
      : `# 发布冲刺群备注\n\n- Cloudflare R2 七端增量更新源校验通过。`,
  };

  const notifications: NotificationItem[] = [
    {
      id: 'notif-1',
      agentId: 'atlas',
      type: 'approval',
      title: isEn ? 'Atlas · Approval Needed' : 'Atlas · 等待审批',
      body: isEn ? 'docker compose up -d --build' : 'docker compose up -d --build',
      createdAt: new Date(now - 6 * min).toISOString(),
      read: false,
    } as NotificationItem,
    {
      id: 'notif-2',
      agentId: 'echo',
      type: 'message',
      title: isEn ? 'Echo · Voice Call Saved' : 'Echo · 通话记录已保存',
      body: isEn ? '1m 17s call transcript ready' : '1 分 17 秒转写记录已就绪',
      createdAt: new Date(now - 18 * min).toISOString(),
      read: false,
    } as NotificationItem,
  ];

  const activityInbox: ActivityInboxItem[] = [
    {
      id: 'act-1',
      userId: 'u-demo',
      agentId: 'atlas',
      kind: 'approval',
      title: isEn ? 'Approval pending for boxd rebuild' : 'boxd 容器重建等待审批',
      body: 'docker compose -f box/docker-compose.yml up -d --build',
      status: 'unread',
      createdAtMs: now - 6 * min,
      updatedAtMs: now - 6 * min,
    },
  ];

  const agyTab: PluginWorkbenchTabItem = {
    id: 'agy-remote',
    pluginId: 'agy-remote',
    title: { zh: 'Antigravity 远程', en: 'Antigravity Remote' },
    icon: 'monitor',
    uiPath: './plugin-agy-demo.html',
    entryUrl: './plugin-agy-demo.html',
  } as PluginWorkbenchTabItem;

  const plugins: InstalledPluginRecord[] = [
    {
      id: 'agy-remote',
      name: 'Antigravity Remote',
      nameI18n: { zh: '反重力远程 (AGY Remote)', en: 'Antigravity Remote' },
      description: isEn
        ? 'Auto-discover local Antigravity IDE ports & forward over Tailcat P2P.'
        : '自动发现本机 Antigravity 端口并经由 Tailcat P2P 安全托管转发。',
      descriptionI18n: {
        zh: '自动发现本机 Antigravity 端口并经由 Tailcat P2P 安全托管转发。',
        en: 'Auto-discover local Antigravity IDE ports & forward over Tailcat P2P.',
      },
      icon: 'monitor',
      category: 'development',
      version: '1.1.0',
      author: 'RokBot',
      experimental: false,
      thirdParty: false,
      removable: true,
      enabled: true,
      available: true,
      running: true,
      hasUi: true,
      source: 'builtin',
      capabilities: ['workbench', 'ports', 'notifications'],
      permissions: ['network:tailcat'],
      config: { keepAwake: true },
      manifest: { workbenchTabs: [agyTab] },
      updatedAtMs: now - 2 * hour,
      createdAtMs: now - 7 * 24 * hour,
    },
    {
      id: 'coding-workbench',
      name: 'Coding Workbench',
      nameI18n: { zh: '编码工作台', en: 'Coding Workbench' },
      description: isEn
        ? 'Run parallel coding sessions with isolated Git worktrees & live diff views.'
        : '在独立 Git worktree 中并行驱动编码会话与实时 Diff 审阅。',
      descriptionI18n: {
        zh: '在独立 Git worktree 中并行驱动编码会话与实时 Diff 审阅。',
        en: 'Run parallel coding sessions with isolated Git worktrees & live diff views.',
      },
      icon: 'terminal',
      category: 'development',
      version: '1.0.0',
      author: 'RokBot',
      experimental: false,
      thirdParty: false,
      removable: true,
      enabled: false,
      available: true,
      running: false,
      hasUi: true,
      source: 'builtin',
      capabilities: ['workbench'],
      permissions: ['fs:workspace'],
      config: {},
      manifest: null,
      updatedAtMs: now - 5 * hour,
      createdAtMs: now - 7 * 24 * hour,
    },
  ];

  const marketplace: MarketplacePluginItem[] = plugins.map((p) => ({
    id: p.id,
    name: p.nameI18n ?? p.name,
    description: p.descriptionI18n ?? p.description,
    version: p.version,
    author: p.author,
    icon: p.icon,
    category: p.category,
    builtin: true,
    installed: true,
    enabled: p.enabled,
    hasUi: p.hasUi,
  }));

  const docs: DemoLibraryDoc[] = [
    {
      id: 'doc-1',
      agentId: 'nova',
      title: isEn ? 'Weekly Model Benchmarks' : '本周模型基准摘要',
      content: isEn
        ? '# Benchmarks\n- GPT-5.4: 82% cache hit\n- Gemini 3.1 Pro: 360ms avg latency'
        : '# 基准摘要\n- GPT-5.4：缓存命中 82%\n- Gemini 3.1 Pro：平均延迟 360ms',
      updatedAtMs: now - 15 * min,
    },
  ];

  const filesByAgent: DemoDataset['filesByAgent'] = {
    nova: [
      {
        name: 'usage-summary.json',
        size: 1842,
        mimeType: 'application/json',
        content: JSON.stringify({ totalTokens: 4_100_000, cacheHit: 0.78, requests: 342 }, null, 2),
        updatedAtMs: now - 10 * min,
      },
    ],
    atlas: [
      {
        name: 'docker-compose.yml',
        size: 924,
        mimeType: 'application/yaml',
        content: 'services:\n  host:\n    image: rokbot/host:0.1.24\n  boxd:\n    image: rokbot/boxd:0.1.24\n',
        updatedAtMs: now - 40 * min,
      },
    ],
  };

  const defaultTz = isEn ? 'America/Los_Angeles' : 'Asia/Shanghai';
  const annotationsByCanvas: Record<string, DemoCanvasAnnotation[]> = {
    [canvasId]: [
      {
        id: 'ann-demo-1',
        canvasId,
        userId: 'u-demo',
        xPct: 78,
        yPct: 18,
        selector: '',
        comment: isEn
          ? '[👍] Keep the Today / 7D / 30D segmented toggle — feels super crisp'
          : '[👍] 保留今日 / 7 天 / 30 天切换胶囊，交互很顺手',
        status: 'resolved',
        createdAtMs: now - 140_000,
      },
      {
        id: 'ann-demo-2',
        canvasId,
        userId: 'u-demo',
        xPct: 48,
        yPct: 68,
        selector: 'rect:26,52,44,32',
        comment: `[👎] ${pinComment}`,
        status: 'open',
        createdAtMs: now - 95_000,
      },
    ],
  };

  const automationsByAgent: Record<string, DemoAutomationRecord[]> = {
    nova: [
      {
        id: 'auto-nova-digest',
        agentId: 'nova',
        name: isEn ? 'Weekday Morning Digest' : '工作日早间简报',
        triggerType: 'cron',
        cron: '0 9 * * 1-5',
        timeZone: defaultTz,
        prompt: isEn
          ? 'Summarize yesterday token usage & cache hit rate and refresh the interactive Canvas.'
          : '汇总昨日多模型 Token 消耗、缓存命中率并刷新交互式画布。',
        enabled: true,
        schedule: { kind: 'cron', cron: '0 9 * * 1-5', timeZone: defaultTz },
        lastRunAtMs: now - 3 * hour,
        lastRunStatus: 'ok',
        createdAtMs: now - 5 * 24 * hour,
        updatedAtMs: now - 3 * hour,
      },
      {
        id: 'auto-nova-webhook',
        agentId: 'nova',
        name: isEn ? 'Release Webhook Digest' : '发布完成 Webhook 播报',
        triggerType: 'webhook',
        prompt: isEn
          ? 'Parse release webhook payload and post a formatted changelog card.'
          : '解析发版 Webhook 载荷并生成变更摘要卡片。',
        enabled: true,
        schedule: { kind: 'webhook' },
        lastRunAtMs: now - 11 * hour,
        lastRunStatus: 'ok',
        createdAtMs: now - 4 * 24 * hour,
        updatedAtMs: now - 11 * hour,
        webhook: {
          id: 'wh-nova-release',
          targetUrl: 'https://hooks.nova-store.test/deploy',
          headers: {
            'X-RokBot-Source': 'release-ci',
            'X-Env': 'production',
          },
          secret: 'rk_wh_demo_9f2a4c8e',
          secretPreview: 'rk_wh_••••9f2a',
        },
      },
    ],
    atlas: [
      {
        id: 'auto-atlas-health',
        agentId: 'atlas',
        name: isEn ? 'Daily boxd Health Check' : '每日云电脑巡检',
        triggerType: 'cron',
        cron: '30 8 * * *',
        timeZone: defaultTz,
        prompt: isEn
          ? 'Check boxd disk, RAM, and Tailcat latency; alert on anomalies.'
          : '检查 boxd 磁盘、内存与 Tailcat 延迟，异常时发起提醒。',
        enabled: true,
        schedule: { kind: 'cron', cron: '30 8 * * *', timeZone: defaultTz },
        lastRunAtMs: now - 5 * hour,
        lastRunStatus: 'ok',
        createdAtMs: now - 6 * 24 * hour,
        updatedAtMs: now - 5 * hour,
      },
    ],
  };

  const automationRunsById: Record<string, RoutineRunRecord[]> = {
    'auto-nova-digest': [
      {
        id: 'run-nova-1',
        automationId: 'auto-nova-digest',
        status: 'ok',
        trigger: 'schedule',
        startedAtMs: now - 3 * hour,
        finishedAtMs: now - 3 * hour + 1840,
        durationMs: 1840,
        summary: isEn
          ? 'Refreshed Token Analytics Canvas (4.1M tokens, 78% cache hit).'
          : '已刷新用量分析画布（4.1M Token，缓存命中 78%）。',
      },
      {
        id: 'run-nova-2',
        automationId: 'auto-nova-digest',
        status: 'ok',
        trigger: 'schedule',
        startedAtMs: now - 27 * hour,
        finishedAtMs: now - 27 * hour + 2110,
        durationMs: 2110,
        summary: isEn
          ? 'Delivered morning digest with 338 calls and 0 errors.'
          : '已发送早间简报：338 次调用，零错误。',
      },
    ],
    'auto-nova-webhook': [
      {
        id: 'run-wh-1',
        automationId: 'auto-nova-webhook',
        status: 'ok',
        trigger: 'webhook',
        startedAtMs: now - 11 * hour,
        finishedAtMs: now - 11 * hour + 760,
        durationMs: 760,
        summary: isEn
          ? 'Processed deploy event for RokBot 0.3.'
          : '已处理 RokBot 0.3 发版通知事件。',
      },
    ],
    'auto-atlas-health': [
      {
        id: 'run-atlas-1',
        automationId: 'auto-atlas-health',
        status: 'ok',
        trigger: 'schedule',
        startedAtMs: now - 5 * hour,
        finishedAtMs: now - 5 * hour + 1220,
        durationMs: 1220,
        summary: isEn
          ? 'Disk 17%, RAM 1.3/4.0 GB, Tailcat 18ms.'
          : '磁盘 17%，内存 1.3/4.0 GB，Tailcat 延迟 18ms。',
      },
    ],
  };

  const webhooks: DemoDataset['webhooks'] = [
    {
      id: 'wh-nova-release',
      agentId: 'nova',
      automationId: 'auto-nova-webhook',
      name: isEn ? 'Release CI Hook' : '发布流水线通知 Hook',
      direction: 'both',
      targetUrl: 'https://hooks.nova-store.test/deploy',
      events: ['release.published', 'routine.completed'],
      enabled: true,
      inboundUrl: 'https://demo.rokbot.local/hooks/auto-nova-webhook',
      lastDeliveryAtMs: now - 11 * hour,
      lastStatus: 200,
      createdAtMs: now - 4 * 24 * hour,
      headers: {
        'X-RokBot-Source': 'release-ci',
        'X-Env': 'production',
      },
    },
  ];

  return {
    lang,
    agents,
    transcripts,
    canvases: {
      [canvasId]: {
        id: canvasId,
        agentId: 'nova',
        title: canvasTitle,
        html: canvasHtml,
        visibility: 'private',
        version: 2,
        createdAtMs: now - 3 * min,
        updatedAtMs: now - 60_000,
      },
    },
    annotationsByCanvas,
    automationsByAgent,
    automationRunsById,
    webhooks,
    hostSettings,
    modelSummary,
    contextByAgent,
    memoryByAgent,
    voiceCalls,
    notifications,
    activityInbox,
    plugins,
    marketplace,
    docs,
    filesByAgent,
  };
}

export function buildDemoPluginRuntime(plugins: InstalledPluginRecord[]): PluginRuntimePayload {
  const workbenchTabs: PluginWorkbenchTabItem[] = [];
  for (const p of plugins) {
    if (!p.enabled) continue;
    if (p.id === 'agy-remote') {
      workbenchTabs.push({
        id: 'agy-remote',
        pluginId: 'agy-remote',
        title: { zh: 'Antigravity 远程', en: 'Antigravity Remote' },
        icon: 'monitor',
        uiPath: './plugin-agy-demo.html',
        entryUrl: './plugin-agy-demo.html',
      } as PluginWorkbenchTabItem);
    } else if (p.id === 'coding-workbench') {
      workbenchTabs.push({
        id: 'coding-workbench',
        pluginId: 'coding-workbench',
        title: { zh: '编码工作台', en: 'Coding Workbench' },
        icon: 'terminal',
        uiPath: 'builtin://coding-workbench',
        entryUrl: 'builtin://coding-workbench',
      } as PluginWorkbenchTabItem);
    }
  }
  return {
    ok: true,
    themeTokens: {},
    slots: {},
    workbenchTabs,
    slashCommands: [],
    tools: [],
    plugins,
  };
}

export function buildDemoUsageReport(
  range: string,
  agentFilter?: string | null,
): UsageReportResponse {
  const now = new Date();
  const today = now.toISOString().slice(0, 10);
  const scale = range === '30d' ? 24 : range === '7d' ? 6.5 : 1;
  const agentScale = agentFilter === 'nova' ? 0.39 : agentFilter === 'atlas' ? 0.29 : agentFilter === 'echo' ? 0.19 : agentFilter === 'forge' ? 0.13 : 1;
  const mult = scale * agentScale;

  const totalInput = Math.round(2_400_000 * mult);
  const totalCached = Math.round(1_860_000 * mult);
  const totalOutput = Math.round(1_240_000 * mult);
  const totalReasoning = Math.round(460_000 * mult);
  const totalTokens = totalInput + totalOutput;
  const totalReq = Math.max(4, Math.round(342 * mult));
  const unit: 'hour' | 'day' = range === 'today' ? 'hour' : 'day';
  const count = range === '30d' ? 14 : range === '7d' ? 7 : 12;

  const buckets = Array.from({ length: count }, (_, i) => {
    const wave = 0.65 + ((Math.sin(i * 1.1) + 1) / 2) * 0.7;
    const input = Math.round((totalInput / count) * wave);
    const output = Math.round((totalOutput / count) * wave);
    const cached = Math.round((totalCached / count) * wave);
    const reasoning = Math.round((totalReasoning / count) * wave);
    const d = new Date(now.getTime() - (count - 1 - i) * (unit === 'hour' ? 3_600_000 : 86_400_000));
    const label = unit === 'hour' ? `${String(d.getHours()).padStart(2, '0')}:00` : d.toISOString().slice(5, 10);
    return {
      start: d.toISOString(),
      end: new Date(d.getTime() + (unit === 'hour' ? 3_600_000 : 86_400_000)).toISOString(),
      label,
      requests: Math.max(1, Math.round((totalReq / count) * wave)),
      errors: 0,
      input,
      cached,
      cacheWrite: 0,
      output,
      reasoning,
      total: input + output,
      cost: Number(((input + output) * 0.0000018).toFixed(4)),
    };
  });

  return {
    version: 2,
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
    generatedAt: now.toISOString(),
    today,
    range: {
      id: (range === '30d' || range === '7d' || range === 'today' ? range : 'today') as UsageReportResponse['range']['id'],
      from: buckets[0]?.start ?? now.toISOString(),
      to: now.toISOString(),
      days: range === '30d' ? 30 : range === '7d' ? 7 : 1,
      unit,
    },
    previous: null,
    filters: agentFilter ? { agent: agentFilter } : {},
    priced: true,
    currency: 'USD',
    totals: {
      requests: totalReq,
      errors: 0,
      input: totalInput,
      cached: totalCached,
      cacheWrite: 0,
      output: totalOutput,
      reasoning: totalReasoning,
      total: totalTokens,
      cost: Number((totalTokens * 0.0000018).toFixed(4)),
      cacheHitRate: 0.991,
      avgDurationMs: 340,
      avgTtftMs: 300,
    },
    previousTotals: null,
    changes: null,
    series: ['gpt-5.4', 'gemini-3.1-pro', 'deepseek-chat-v4', 'qwen3-coder-plus'],
    buckets,
    dimensions: {
      agent: [
        { key: 'nova', label: 'Nova', requests: Math.round(totalReq * 0.39), input: Math.round(totalInput * 0.39), cached: Math.round(totalCached * 0.39), cacheWrite: 0, output: Math.round(totalOutput * 0.39), reasoning: Math.round(totalReasoning * 0.39), total: Math.round(totalTokens * 0.39), cost: null },
        { key: 'atlas', label: 'Atlas', requests: Math.round(totalReq * 0.29), input: Math.round(totalInput * 0.29), cached: Math.round(totalCached * 0.29), cacheWrite: 0, output: Math.round(totalOutput * 0.29), reasoning: Math.round(totalReasoning * 0.29), total: Math.round(totalTokens * 0.29), cost: null },
        { key: 'echo', label: 'Echo', requests: Math.round(totalReq * 0.19), input: Math.round(totalInput * 0.19), cached: Math.round(totalCached * 0.19), cacheWrite: 0, output: Math.round(totalOutput * 0.19), reasoning: Math.round(totalReasoning * 0.19), total: Math.round(totalTokens * 0.19), cost: null },
        { key: 'forge', label: 'Forge', requests: Math.round(totalReq * 0.13), input: Math.round(totalInput * 0.13), cached: Math.round(totalCached * 0.13), cacheWrite: 0, output: Math.round(totalOutput * 0.13), reasoning: Math.round(totalReasoning * 0.13), total: Math.round(totalTokens * 0.13), cost: null },
      ],
      model: [
        { key: 'gpt-5.4', label: 'GPT-5.4', requests: Math.round(totalReq * 0.4), input: Math.round(totalInput * 0.4), cached: Math.round(totalCached * 0.4), cacheWrite: 0, output: Math.round(totalOutput * 0.4), reasoning: Math.round(totalReasoning * 0.4), total: Math.round(totalTokens * 0.4), cost: null },
        { key: 'gemini-3.1-pro', label: 'Gemini 3.1 Pro', requests: Math.round(totalReq * 0.3), input: Math.round(totalInput * 0.3), cached: Math.round(totalCached * 0.3), cacheWrite: 0, output: Math.round(totalOutput * 0.3), reasoning: Math.round(totalReasoning * 0.3), total: Math.round(totalTokens * 0.3), cost: null },
      ],
      provider: [],
      profile: [],
      kind: [],
      user: [],
      status: [],
    },
    options: {
      agent: [
        { key: 'nova', label: 'Nova', requests: Math.round(totalReq * 0.39) },
        { key: 'atlas', label: 'Atlas', requests: Math.round(totalReq * 0.29) },
        { key: 'echo', label: 'Echo', requests: Math.round(totalReq * 0.19) },
        { key: 'forge', label: 'Forge', requests: Math.round(totalReq * 0.13) },
      ],
      model: [],
      provider: [],
      profile: [],
      kind: [],
      user: [],
      status: [],
    },
    recorded: {
      rows: totalReq,
      agent: totalReq,
      duration: totalReq,
      status: totalReq,
      profile: totalReq,
    },
    requests: {
      total: totalReq,
      offset: 0,
      limit: 20,
      items: [
        {
          id: 'demo-req-1',
          at: new Date(now.getTime() - 2 * 60_000).toISOString(),
          kind: 'chat',
          model: 'gpt-5.4',
          agentId: 'nova',
          agent: 'Nova',
          userId: 'u-demo',
          user: 'Alex',
          profileId: 'prof-gpt54',
          profile: 'GPT-5.4',
          providerId: 'openai',
          provider: 'OpenAI',
          effort: 'medium',
          input: 128_400,
          cached: 102_720,
          cacheWrite: 0,
          output: 3_860,
          reasoning: 640,
          total: 132_260,
          durationMs: 42_500,
          ttftMs: 420,
          generationMs: 42_080,
          cacheHitRate: 0.8,
          outputTokensPerSec: 91.7,
          totalTokensPerSec: 3143.1,
          status: 'ok',
          error: null,
          cost: 0.042,
          requestId: 'req-demo-1',
        },
        {
          id: 'demo-req-2',
          at: new Date(now.getTime() - 9 * 60_000).toISOString(),
          kind: 'chat',
          model: 'gemini-3.1-pro',
          agentId: 'atlas',
          agent: 'Atlas',
          userId: 'u-demo',
          user: 'Alex',
          profileId: 'prof-gemini',
          profile: 'Gemini 3.1 Pro',
          providerId: 'google',
          provider: 'Google',
          effort: 'high',
          input: 64_200,
          cached: 48_150,
          cacheWrite: 0,
          output: 2_140,
          reasoning: 320,
          total: 66_340,
          durationMs: 28_600,
          ttftMs: 310,
          generationMs: 28_290,
          cacheHitRate: 0.75,
          outputTokensPerSec: 75.6,
          totalTokensPerSec: 2345.0,
          status: 'ok',
          error: null,
          cost: 0.019,
          requestId: 'req-demo-2',
        },
        {
          id: 'demo-req-3',
          at: new Date(now.getTime() - 18 * 60_000).toISOString(),
          kind: 'suggestions',
          model: 'deepseek-chat-v4',
          agentId: 'echo',
          agent: 'Echo',
          userId: 'u-demo',
          user: 'Alex',
          profileId: 'prof-deepseek',
          profile: 'DeepSeek V4',
          providerId: 'deepseek',
          provider: 'DeepSeek',
          effort: 'low',
          input: 9_800,
          cached: 0,
          cacheWrite: 0,
          output: 420,
          reasoning: 0,
          total: 10_220,
          durationMs: 6_800,
          ttftMs: 540,
          generationMs: 6_260,
          cacheHitRate: 0,
          outputTokensPerSec: 67.1,
          totalTokensPerSec: 1632.6,
          status: 'ok',
          error: null,
          cost: 0.002,
          requestId: 'req-demo-3',
        },
        {
          id: 'demo-req-4',
          at: new Date(now.getTime() - 35 * 60_000).toISOString(),
          kind: 'automation',
          model: 'qwen3-coder-plus',
          agentId: 'forge',
          agent: 'Forge',
          userId: 'u-demo',
          user: 'Alex',
          profileId: 'prof-qwen',
          profile: 'Qwen3 Coder Plus',
          providerId: 'dashscope',
          provider: 'DashScope',
          effort: 'medium',
          input: 42_500,
          cached: 31_875,
          cacheWrite: 0,
          output: 1_580,
          reasoning: 210,
          total: 44_080,
          durationMs: 18_200,
          ttftMs: 390,
          generationMs: 17_810,
          cacheHitRate: 0.75,
          outputTokensPerSec: 88.7,
          totalTokensPerSec: 2475.0,
          status: 'ok',
          error: null,
          cost: 0.0085,
          requestId: 'req-demo-4',
        },
        {
          id: 'demo-req-5',
          at: new Date(now.getTime() - 52 * 60_000).toISOString(),
          kind: 'voice',
          model: 'gpt-5.4',
          agentId: 'nova',
          agent: 'Nova',
          userId: 'u-demo',
          user: 'Alex',
          profileId: 'prof-gpt54',
          profile: 'GPT-5.4',
          providerId: 'openai',
          provider: 'OpenAI',
          effort: 'low',
          input: 18_900,
          cached: 12_285,
          cacheWrite: 0,
          output: 760,
          reasoning: 0,
          total: 19_660,
          durationMs: 7_400,
          ttftMs: 240,
          generationMs: 7_160,
          cacheHitRate: 0.65,
          outputTokensPerSec: 106.1,
          totalTokensPerSec: 2745.8,
          status: 'ok',
          error: null,
          cost: 0.0062,
          requestId: 'req-demo-5',
        },
      ].filter((item) => !agentFilter || item.agentId === agentFilter),
    },
  } as unknown as UsageReportResponse;
}

/* ============================================================================
 * RokBot 0.3 Interactive Scenario Fixtures (100% Fictional, Zero PII)
 * ============================================================================ */

export interface DemoIncomingCallFixture {
  callId: string;
  agentId: string;
  agentNameZh: string;
  agentNameEn: string;
  agentTitleZh: string;
  agentTitleEn: string;
  avatarColor: string;
  urgent: boolean;
  reasonZh: string;
  reasonEn: string;
  botOpeningZh: string;
  botOpeningEn: string;
  userBargeInZh: string;
  userBargeInEn: string;
  zeroDroppedPillZh: string;
  zeroDroppedPillEn: string;
  workerId: string;
  workerTitleZh: string;
  workerTitleEn: string;
  workerSummaryZh: string;
  workerSummaryEn: string;
}

export const DEMO_INCOMING_CALL_030: DemoIncomingCallFixture = {
  callId: 'call-demo-030-cody',
  agentId: 'echo',
  agentNameZh: '研发助手',
  agentNameEn: 'Cody',
  agentTitleZh: '发布值班与语音协同',
  agentTitleEn: 'Release On-Call & Voice',
  avatarColor: '#FB7185',
  urgent: true,
  reasonZh: '支付回调超时，要先暂停发布吗？',
  reasonEn: 'Payment callback timed out — pause release?',
  botOpeningZh: '支付回调 p99 升到 4.8s，我建议先暂停灰—',
  botOpeningEn: 'Payment callback p99 spiked to 4.8s — I suggest pausing—',
  userBargeInZh: '先别发，跑完回归测试再说',
  userBargeInEn: 'Hold deploy — run regression tests first',
  zeroDroppedPillZh: '前几个字不漏',
  zeroDroppedPillEn: 'Zero dropped words',
  workerId: '#VW-104',
  workerTitleZh: '后台语音工单 #VW-104',
  workerTitleEn: 'Background Voice Worker #VW-104',
  workerSummaryZh: '已独立派发回归测试任务，主对话记录保持干净无刷屏。',
  workerSummaryEn: 'Dispatched regression suite in an isolated worker — main chat stays clean.',
};

export interface DemoDualBrainStep {
  labelZh: string;
  labelEn: string;
  progress: number;
}

export const DEMO_DUAL_BRAIN_030 = {
  projectZh: '星云商城 v3.0',
  projectEn: 'Nova Store v3.0',
  progressChipZh: '进展如何',
  progressChipEn: "How's it going?",
  casualChipZh: '顺便帮我拟个发布会标题',
  casualChipEn: 'Brainstorm a launch tagline',
  routingBadgeZh: '191ms 分流',
  routingBadgeEn: '191ms routing',
  routingMs: 191,
  steps: [
    { labelZh: '正在编译商品与结算组件…', labelEn: 'Bundling catalog & checkout UI…', progress: 38 },
    { labelZh: '正在校验支付回调路由…', labelEn: 'Verifying payment callback routes…', progress: 64 },
    { labelZh: '正在生成多端发布产物包…', labelEn: 'Packaging cross-platform build…', progress: 86 },
  ] as DemoDualBrainStep[],
};

export interface DemoTeachStep {
  step: number;
  titleZh: string;
  titleEn: string;
  detailZh: string;
  detailEn: string;
}

export const DEMO_TEACH_030 = {
  dashboardTitleZh: '星云商城 v3.0',
  dashboardTitleEn: 'Nova Store v3.0',
  filterLabelZh: '近 7 天',
  filterLabelEn: 'Last 7 days',
  exportLabelZh: '导出周报',
  exportLabelEn: 'Export report',
  narrationZh: '“点这筛近 7 天，再点导出周报”',
  narrationEn: '"Filter last 7 days, then export weekly report"',
  memoryRecallPct: '6.8%',
  memoryRecallZh: '同屏记忆召回 · 第 2 帧转化率 6.8%',
  memoryRecallEn: 'Screen Memory · Recalled 6.8% conversion from frame #2',
  skillTitleZh: '星云商城周报导出',
  skillTitleEn: 'Nova Store Weekly Report Export',
  steps: [
    {
      step: 1,
      titleZh: '打开数据看板',
      titleEn: 'Open Store Dashboard',
      detailZh: '定位到星云商城 v3.0 运营总览视图。',
      detailEn: 'Navigate to the Nova Store v3.0 analytics overview.',
    },
    {
      step: 2,
      titleZh: '筛选近 7 天',
      titleEn: 'Select Last 7 Days',
      detailZh: '点击右上角时间筛选器，锁定最近 7 天窗口。',
      detailEn: 'Click the top-right range pill to lock the 7-day window.',
    },
    {
      step: 3,
      titleZh: '导出周报 CSV',
      titleEn: 'Export Weekly Report',
      detailZh: '点击「导出周报」按钮并附带转化率摘要（6.8%）。',
      detailEn: 'Click Export report and attach the conversion summary (6.8%).',
    },
  ] as DemoTeachStep[],
};

export interface DemoThreadContext {
  id: 'main' | 'worker';
  labelZh: string;
  labelEn: string;
  usedTokens: number;
  windowTokens: number;
  breakdown: {
    system: number;
    memory: number;
    tools: number;
    history: number;
  };
  noteZh: string;
  noteEn: string;
}

export const DEMO_MULTI_THREAD_CONTEXT_030: Record<'main' | 'worker', DemoThreadContext> = {
  main: {
    id: 'main',
    labelZh: '主线程',
    labelEn: 'Main Thread',
    usedTokens: 42_600,
    windowTokens: 200_000,
    breakdown: {
      system: 9_800,
      memory: 6_400,
      tools: 7_200,
      history: 19_200,
    },
    noteZh: '仅承载前台对话与意图分流，长任务日志已完全隔离。',
    noteEn: 'Dedicated to instant frontdesk chat & routing; heavy tool logs stay isolated.',
  },
  worker: {
    id: 'worker',
    labelZh: '后台工作线程',
    labelEn: 'Background Worker',
    usedTokens: 96_400,
    windowTokens: 200_000,
    breakdown: {
      system: 8_200,
      memory: 4_800,
      tools: 21_400,
      history: 62_000,
    },
    noteZh: '运行星云商城 v3.0 构建与回归测试，可独立压缩不影响主线程。',
    noteEn: 'Runs Nova Store v3.0 build & tests; compacts independently without touching Main.',
  },
};

export const DEMO_USAGE_030 = {
  cacheHitRatePct: 99.1,
  ttftSeconds: 0.3,
  roles: [
    { key: 'main', labelZh: '主线程', labelEn: 'Main', pct: 54, color: '#2563EB' },
    { key: 'worker', labelZh: '后台工作', labelEn: 'Worker', pct: 38, color: '#10B981' },
    { key: 'routing', labelZh: '分流路由', labelEn: 'Routing', pct: 8, color: '#F97316' },
  ] as const,
};

export function buildDualBrainProgressReply(
  stepIdx: number,
  lang: DemoLang,
): string {
  const step =
    DEMO_DUAL_BRAIN_030.steps[stepIdx % DEMO_DUAL_BRAIN_030.steps.length] ??
    DEMO_DUAL_BRAIN_030.steps[0]!;
  if (lang === 'en') {
    return `**[191ms routing]** **${DEMO_DUAL_BRAIN_030.projectEn}** is **${step.progress}%** done — ${step.labelEn} Your chat stays completely unblocked.`;
  }
  return `**[191ms 分流]** **${DEMO_DUAL_BRAIN_030.projectZh}** 当前进度 **${step.progress}%** —— ${step.labelZh} 主对话完全不堵塞，你可以随时继续聊。`;
}

export function buildDualBrainCasualReply(prompt: string, lang: DemoLang): string {
  if (lang === 'en') {
    return `**[191ms routing]** While **${DEMO_DUAL_BRAIN_030.projectEn}** keeps building in the background, here are 3 launch taglines for "${prompt.slice(0, 32)}":\n\n1. **Ship smarter, never wait.**\n2. **Two brains. Zero lag.**\n3. **Talk, draw, delegate — live.**`;
  }
  return `**[191ms 分流]** **${DEMO_DUAL_BRAIN_030.projectZh}** 仍在后台并行构建中，先给你 3 个标题备选（针对「${prompt.slice(0, 24)}」）：\n\n1. **双脑并行，秒回不堵塞**\n2. **边讲边画，看一遍就学会**\n3. **随叫随到，有事直接来电**`;
}
