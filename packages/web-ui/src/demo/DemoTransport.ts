import type {
  AgentSummary,
  HostSettings,
  HostSseEnvelope,
  NotificationItem,
  TolerantTranscriptEntry,
} from '@rokbot/protocol';
import type { HostConnectionState, Unsub } from '@/transport/desktop-bridge';
import {
  TransportError,
  type PairParams,
  type RokBotTransport,
  type TransportAccount,
  type TransportRequestOptions,
  type TransportResponse,
} from '@/transport/transport';
import {
  buildDemoPluginRuntime,
  buildDemoUsageReport,
  buildDualBrainCasualReply,
  buildDualBrainProgressReply,
  buildUsageCanvasHtml,
  createDemoDataset,
  DEMO_DUAL_BRAIN_030,
  DEMO_MULTI_THREAD_CONTEXT_030,
  type DemoAutomationRecord,
  type DemoCanvasAnnotation,
  type DemoDataset,
  type DemoLang,
  type DemoThreadContext,
} from './demo-fixtures';

const DEMO_CHANNEL_NAME = 'rokbot-website-demo-v1';
const DEMO_VERSION = typeof __ROKBOT_WEB_VERSION__ !== 'undefined' ? __ROKBOT_WEB_VERSION__ : '0.3.0';

declare const __ROKBOT_WEB_VERSION__: string | undefined;

interface EventSubscriber {
  onEvent: (env: HostSseEnvelope, id?: string) => void;
  onNotification?: (n: NotificationItem, id?: string) => void;
  onConnection?: (s: HostConnectionState) => void;
  onAuthError?: (status: number) => void;
}

type SyncMessage =
  | { type: 'sse'; senderId: string; env: HostSseEnvelope }
  | { type: 'dataset-patch'; senderId: string; agents?: AgentSummary[]; hostSettings?: HostSettings }
  | { type: 'reset'; senderId: string; lang: DemoLang }
  | { type: 'append-entry'; senderId: string; agentId: string; entry: TolerantTranscriptEntry }
  | { type: 'update-entry'; senderId: string; agentId: string; entry: TolerantTranscriptEntry }
  | { type: 'canvas-visibility'; senderId: string; canvasId: string; visibility: 'private' | 'public' };

function clone<T>(val: T): T {
  if (typeof structuredClone === 'function') {
    try {
      return structuredClone(val);
    } catch {
      // fall through
    }
  }
  return JSON.parse(JSON.stringify(val)) as T;
}

function makeAccount(): TransportAccount {
  return {
    id: 'demo-account',
    gatewayUrl: 'https://demo.rokbot.local',
    deviceId: 'demo-device',
    clientDeviceId: 'demo-client',
    label: 'Alex',
    user: {
      id: 'u-demo',
      username: 'alex',
      displayName: 'Alex',
      role: 'admin',
    },
    adminTrusted: true,
    pairedAt: Date.now() - 86_400_000,
  };
}

function parseUrlPath(rawPath: string): { pathname: string; params: URLSearchParams } {
  const qIdx = rawPath.indexOf('?');
  if (qIdx < 0) return { pathname: rawPath, params: new URLSearchParams() };
  return {
    pathname: rawPath.slice(0, qIdx),
    params: new URLSearchParams(rawPath.slice(qIdx + 1)),
  };
}

function pickContextualReply(
  agentId: string,
  prompt: string,
  lang: DemoLang,
  opts?: { dualBrainActive?: boolean; dualBrainStepIdx?: number },
): string {
  const p = prompt.toLowerCase();
  const isEn = lang === 'en';
  if (/进展如何|进度如何|how'?s it going|any update|build status/.test(p)) {
    return buildDualBrainProgressReply(opts?.dualBrainStepIdx ?? 0, lang);
  }
  if (/发布会标题|launch tagline|tagline|slogan/.test(p) || opts?.dualBrainActive) {
    return buildDualBrainCasualReply(prompt, lang);
  }
  if (/^\[canvas feedback\]/i.test(prompt.trim())) {
    return isEn
      ? `Applied your **Canvas pin annotation** and published the next version. Click **Open** on the card to inspect the updated layout or drop another pin.`
      : `已按你的**画布图钉批注**完成修改并发布新版本。点击卡片上的「打开」即可查看最新效果或继续插图钉修订。`;
  }
  if (/\[point & ask\]|screen-pick|指点屏幕|选中区域/.test(p)) {
    return isEn
      ? `Got your **Point & Ask** screen capture! In the real desktop app, \`Alt+Space\` lets you drag-pick any element or region, press \`Tab\` to switch Bots, and stream answers without leaving your current window.`
      : `已收到你的**指点屏幕快问**截图！在正式桌面端中，按 \`Alt+Space\` 可直接框选任意窗口区域、按 \`Tab\` 切换 Bot，在不离开当前应用的情况下流式获取回答。`;
  }
  if (/routine|cron|webhook|定时任务/.test(p)) {
    return isEn
      ? `Routines support **7 human-readable presets**, timezone grouping, custom **Webhook headers**, and one-click manual runs. Open the **Routines** tab in the right panel to create or run one now.`
      : `定时任务已支持 **7 种可视化时间预设**、分组时区选择、自定义 **Webhook 请求头** 与一键立即执行。可在右侧 **定时任务** 面板直接新建或试运行。`;
  }
  if (/cua|急停|emergency stop|桌面操控/.test(p)) {
    return isEn
      ? `Local **CUA** desktop control displays a live preview card above the composer with a one-click **Stop Now** emergency brake, plus approval-gated sensitive actions.`
      : `本机 **CUA 桌面操控** 会在输入框上方展示实时缩略图与进度条，并提供一键 **立即停止** 急停按钮，高风险动作全程受审批保护。`;
  }
  if (/callbar|看屏|screen vision|浮窗通话/.test(p)) {
    return isEn
      ? `The **Screen-Aware CallBar** stays compact at the top with live vision frames, a preserved multi-turn transcript, and mid-task cancellation.`
      : `**看屏语音浮窗**支持实时画面理解、多轮转写持续保留不清空，以及任务执行中随时一键取消。`;
  }
  if (/canvas|chart|dashboard|画布|图表|看板/.test(p)) {
    return isEn
      ? `Updated the **Interactive Canvas** view with live controls. Click **Open** on Nova's Canvas card to toggle Today / 7D / 30D, switch visibility between Private and Public, or download it as a standalone HTML file.`
      : `已同步更新**交互式画布**预览。点击 Nova 消息里的画布卡片右上角「打开」，即可实时切换今日 / 7 天 / 30 天周期、调整公开权限或导出独立 HTML 文件。`;
  }
  if (/computer|boxd|docker|vnc|云电脑|沙箱|审批/.test(p)) {
    return isEn
      ? `The **boxd** Ubuntu sandbox is healthy (CPU 34%, RAM 1.3 / 4.0 GB, Tailcat P2P 18ms). Open the **Computer** icon in Atlas's header to interact with the live desktop preview, or approve the command card in Atlas's thread.`
      : `**boxd** 沙箱云电脑运行正常（CPU 34%，内存 1.3 / 4.0 GB，Tailcat P2P 18ms）。点击 Atlas 顶部**电脑图标**即可体验桌面预览，或在会话中直接审批命令卡片。`;
  }
  if (/voice|call|audio|model|路由|语音|模型/.test(p)) {
    return isEn
      ? `All 4 routed models (**GPT-5.4**, **Gemini 3.1 Pro**, **DeepSeek V4**, **Qwen3**) are connected with hot-reload routing. In Echo's thread, tap the **1m 17s voice call card** to expand the full transcript.`
      : `当前 4 个路由模型（**GPT-5.4**、**Gemini 3.1 Pro**、**DeepSeek V4**、**Qwen3**）均已在线并支持无重启热切。可在 Echo 会话中点击 **1 分 17 秒语音通话卡片**直接展开完整转写记录。`;
  }
  if (/plugin|workbench|agy|remote|插件|工作台|反重力/.test(p)) {
    return isEn
      ? `Opt-in plugin gating is active: only enabled plugins render in the sidebar and workbench. Click the **Workbench** icon at the bottom-left to inspect the live **Antigravity Remote** panel with auto-discovered local ports.`
      : `严格按需插件化已启用：未安装或未启用的插件不会出现在界面中。点击左下角**工作台图标**即可体验 **Antigravity Remote** 实时端口转发面板。`;
  }
  const byAgent: Record<string, { zh: string; en: string }> = {
    nova: {
      zh: `收到：「${prompt.slice(0, 60)}」。这是一个运行在浏览器本地内存中的 **RokBot 原版 Web UI 实时演示**——你在桌面端和移动端任一侧发送的消息、切换的模型或审批操作，都会通过事件流在另一侧**毫秒级双向同步**。`,
      en: `Got it: "${prompt.slice(0, 60)}". This is the **real @rokbot/web-ui** running in-memory in your browser — every message, approval, and route change syncs live between Desktop and Mobile!`,
    },
    atlas: {
      zh: `已在隔离的 **boxd** 沙箱环境模拟处理：「${prompt.slice(0, 60)}」。所有高风险命令仍受人工审批保护。`,
      en: `Simulated in isolated **boxd** sandbox: "${prompt.slice(0, 60)}". High-risk shell actions remain approval-gated.`,
    },
    echo: {
      zh: `已收到并同步至语音与路由会话：「${prompt.slice(0, 60)}」。点击上方通话记录可随时查看完整转写。`,
      en: `Synced to the voice & routing thread: "${prompt.slice(0, 60)}". Tap the call receipt above to inspect turns.`,
    },
    forge: {
      zh: `已通过 **Antigravity Remote** 演示通道记录：「${prompt.slice(0, 60)}」。当前监听端口 \`58321\`、\`5173\`、\`18081\` 均在线。`,
      en: `Logged via **Antigravity Remote** demo tunnel: "${prompt.slice(0, 60)}". Ports \`58321\`, \`5173\`, and \`18081\` are online.`,
    },
    squad: {
      zh: `@Nova @Atlas @Forge 已收到协同指令：「${prompt.slice(0, 60)}」。群内各成员状态已实时同步。`,
      en: `@Nova @Atlas @Forge received: "${prompt.slice(0, 60)}". Group member states are live-synced.`,
    },
  };
  const chosen = byAgent[agentId] ?? byAgent.nova!;
  return isEn ? chosen.en : chosen.zh;
}

export interface DemoTransportOptions {
  lang?: DemoLang;
  theme?: 'light' | 'dark';
  enableBroadcastChannel?: boolean;
}

export class DemoTransport implements RokBotTransport {
  readonly mode = 'browser' as const;
  readonly routeType = 'direct' as const;
  private _lastEventId: string | undefined;
  private lang: DemoLang;
  private theme: 'light' | 'dark';
  private dataset: DemoDataset;
  private account: TransportAccount;
  private subscribers = new Set<EventSubscriber>();
  private seqCounter = 100;
  private senderId = `demo-${Math.random().toString(36).slice(2, 10)}`;
  private channel: BroadcastChannel | null = null;
  private activeTimers = new Set<ReturnType<typeof setTimeout>>();
  private dualBrainActive = false;
  private dualBrainStepIdx = 0;
  private threadContexts: Record<'main' | 'worker', DemoThreadContext> = clone(DEMO_MULTI_THREAD_CONTEXT_030);

  constructor(opts: DemoTransportOptions = {}) {
    this.lang = opts.lang === 'en' ? 'en' : 'zh-CN';
    this.theme = opts.theme === 'dark' ? 'dark' : 'light';
    this.dataset = createDemoDataset(this.lang);
    this.account = makeAccount();

    const wantBc = opts.enableBroadcastChannel !== false;
    if (wantBc && typeof BroadcastChannel !== 'undefined') {
      try {
        this.channel = new BroadcastChannel(DEMO_CHANNEL_NAME);
        this.channel.onmessage = (ev: MessageEvent<SyncMessage>) => {
          this.handleSyncMessage(ev.data);
        };
      } catch {
        this.channel = null;
      }
    }
  }

  get lastEventId(): string | undefined {
    return this._lastEventId;
  }

  setTheme(theme: 'light' | 'dark'): void {
    this.theme = theme;
  }

  setLang(lang: DemoLang): void {
    this.lang = lang;
    this.dataset.lang = lang;
  }

  setDualBrainActive(active: boolean): void {
    this.dualBrainActive = active;
    if (!active) this.dualBrainStepIdx = 0;
  }

  setDualBrainStep(stepIdx: number): void {
    this.dualBrainStepIdx = Math.max(0, stepIdx);
  }

  isDualBrainActive(): boolean {
    return this.dualBrainActive;
  }

  getThreadContexts(): Record<'main' | 'worker', DemoThreadContext> {
    return clone(this.threadContexts);
  }

  compactThreadContext(threadId: 'main' | 'worker'): DemoThreadContext {
    const cur = this.threadContexts[threadId];
    const nextHistory = Math.max(4_000, Math.round(cur.breakdown.history * 0.35));
    const nextBreakdown = { ...cur.breakdown, history: nextHistory };
    const usedTokens =
      nextBreakdown.system + nextBreakdown.memory + nextBreakdown.tools + nextBreakdown.history;
    this.threadContexts[threadId] = {
      ...cur,
      usedTokens,
      breakdown: nextBreakdown,
    };
    return clone(this.threadContexts[threadId]);
  }

  reset(opts?: { broadcast?: boolean }): void {
    for (const t of this.activeTimers) clearTimeout(t);
    this.activeTimers.clear();
    this.dualBrainActive = false;
    this.dualBrainStepIdx = 0;
    this.threadContexts = clone(DEMO_MULTI_THREAD_CONTEXT_030);
    this.dataset = createDemoDataset(this.lang);
    this.emit({ channel: 'agents', payload: { agents: clone(this.dataset.agents) } } as HostSseEnvelope, false);
    this.emit({ channel: 'host-settings', payload: clone(this.dataset.hostSettings) } as HostSseEnvelope, false);
    if (opts?.broadcast !== false) {
      this.postSync({ type: 'reset', senderId: this.senderId, lang: this.lang });
    }
  }

  dispose(): void {
    for (const t of this.activeTimers) clearTimeout(t);
    this.activeTimers.clear();
    if (this.channel) {
      this.channel.close();
      this.channel = null;
    }
    this.subscribers.clear();
  }

  private postSync(msg: SyncMessage): void {
    try {
      this.channel?.postMessage(msg);
    } catch {
      // ignore broadcast failures
    }
  }

  private handleSyncMessage(msg: SyncMessage | null | undefined): void {
    if (!msg || typeof msg !== 'object' || msg.senderId === this.senderId) return;
    if (msg.type === 'reset') {
      this.reset({ broadcast: false });
      return;
    }
    if (msg.type === 'dataset-patch') {
      if (Array.isArray(msg.agents)) {
        this.dataset.agents = clone(msg.agents);
      }
      if (msg.hostSettings) {
        this.dataset.hostSettings = clone(msg.hostSettings);
      }
      return;
    }
    if (msg.type === 'append-entry') {
      const list = (this.dataset.transcripts[msg.agentId] ??= []);
      if (!list.some((e) => e.id === msg.entry.id)) {
        list.push(clone(msg.entry));
      }
      return;
    }
    if (msg.type === 'update-entry') {
      const list = (this.dataset.transcripts[msg.agentId] ??= []);
      const idx = list.findIndex((e) => e.id === msg.entry.id);
      if (idx >= 0) list[idx] = clone(msg.entry);
      else list.push(clone(msg.entry));
      return;
    }
    if (msg.type === 'canvas-visibility') {
      const c = this.dataset.canvases[msg.canvasId];
      if (c) c.visibility = msg.visibility;
      return;
    }
    if (msg.type === 'sse') {
      this.emit(msg.env, false);
    }
  }

  private emit(env: HostSseEnvelope, broadcast = true): void {
    this._lastEventId = String(++this.seqCounter);
    for (const sub of this.subscribers) {
      try {
        sub.onEvent(clone(env), this._lastEventId);
      } catch {
        // ignore listener errors
      }
    }
    if (broadcast) {
      this.postSync({ type: 'sse', senderId: this.senderId, env });
    }
  }

  private schedule(fn: () => void, ms: number): void {
    const id = setTimeout(() => {
      this.activeTimers.delete(id);
      fn();
    }, ms);
    this.activeTimers.add(id);
  }

  private upsertAgent(agent: AgentSummary, broadcast = true): void {
    const idx = this.dataset.agents.findIndex((a) => a.id === agent.id);
    if (idx >= 0) this.dataset.agents[idx] = clone(agent);
    else this.dataset.agents.push(clone(agent));
    if (broadcast) {
      this.postSync({ type: 'dataset-patch', senderId: this.senderId, agents: this.dataset.agents });
    }
    this.emit({ channel: 'agent-upserted', payload: { agent: clone(agent) } } as HostSseEnvelope, broadcast);
  }

  private appendEntry(agentId: string, entry: TolerantTranscriptEntry, broadcast = true): void {
    const list = (this.dataset.transcripts[agentId] ??= []);
    list.push(clone(entry));
    if (broadcast) {
      this.postSync({ type: 'append-entry', senderId: this.senderId, agentId, entry });
    }
    this.emit(
      {
        channel: 'transcript',
        payload: { type: 'appended', agentId, entry: clone(entry) },
      } as HostSseEnvelope,
      broadcast,
    );
  }

  private updateEntry(agentId: string, entry: TolerantTranscriptEntry, broadcast = true): void {
    const list = (this.dataset.transcripts[agentId] ??= []);
    const idx = list.findIndex((e) => e.id === entry.id);
    if (idx >= 0) list[idx] = clone(entry);
    else list.push(clone(entry));
    if (broadcast) {
      this.postSync({ type: 'update-entry', senderId: this.senderId, agentId, entry });
    }
    this.emit(
      {
        channel: 'transcript',
        payload: { type: 'updated', agentId, entry: clone(entry) },
      } as HostSseEnvelope,
      broadcast,
    );
  }

  private streamAssistantReply(agentId: string, text: string, extraFields?: Record<string, unknown>): void {
    const agent = this.dataset.agents.find((a) => a.id === agentId);
    const entryId = `${agentId}-reply-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const now = Date.now();
    if (agent) {
      this.upsertAgent({ ...agent, isRunning: true, isComposingMessage: true, updatedAtMs: now });
    }
    this.emit({ channel: 'agent-state', payload: { agentId, status: 'thinking' } } as HostSseEnvelope);

    const baseEntry: TolerantTranscriptEntry = {
      id: entryId,
      seq: (this.dataset.transcripts[agentId]?.length ?? 0) + 1,
      kind: 'message',
      role: 'assistant',
      content: '',
      isStreaming: true,
      timestampMs: now,
      author: { id: agentId, name: agent?.name ?? agentId },
      ...(extraFields ?? {}),
    } as TolerantTranscriptEntry;

    this.schedule(() => {
      this.appendEntry(agentId, baseEntry);
      const stepCount = 5;
      const chunkLen = Math.max(8, Math.ceil(text.length / stepCount));
      for (let i = 1; i <= stepCount; i += 1) {
        const slice = text.slice(0, Math.min(text.length, i * chunkLen));
        const done = i === stepCount;
        this.schedule(() => {
          this.updateEntry(agentId, {
            ...baseEntry,
            content: done ? text : slice,
            isStreaming: !done,
          } as TolerantTranscriptEntry);
          if (done) {
            this.emit({ channel: 'agent-state', payload: { agentId, status: 'idle' } } as HostSseEnvelope);
            const cur = this.dataset.agents.find((a) => a.id === agentId);
            if (cur) {
              this.upsertAgent({
                ...cur,
                isRunning: false,
                isComposingMessage: false,
                lastMessageAt: Date.now(),
                lastActivityAt: Date.now(),
                lastMessageAuthorId: agentId,
                lastMessagePreview: text.replace(/[*`#]/g, '').replace(/\s+/g, ' ').trim().slice(0, 72),
                updatedAtMs: Date.now(),
              });
            }
          }
        }, i * 110);
      }
    }, 180);
  }

  async init(): Promise<TransportAccount | null> {
    return clone(this.account);
  }

  async listAccounts(): Promise<TransportAccount[]> {
    return [clone(this.account)];
  }

  async getActiveAccount(): Promise<TransportAccount | null> {
    return clone(this.account);
  }

  async pair(_params: PairParams): Promise<TransportAccount> {
    return clone(this.account);
  }

  async switchAccount(_id: string): Promise<TransportAccount> {
    return clone(this.account);
  }

  async removeAccount(_id: string): Promise<void> {
    // no-op in demo mode
  }

  setAdminPassword(_password: string | undefined): void {
    // no-op in demo mode
  }

  subscribeEvents(handlers: EventSubscriber): Unsub {
    this.subscribers.add(handlers);
    handlers.onConnection?.({ stream: 'events', state: 'open' });
    return () => {
      this.subscribers.delete(handlers);
    };
  }

  assetUrl(rawPath: string): string {
    if (!rawPath) return '';
    if (/^(?:data:|blob:|https?:\/\/|\.\/)/i.test(rawPath)) return rawPath;
    return rawPath;
  }

  private demoAssetBase(): string {
    if (typeof window !== 'undefined' && window.location?.pathname) {
      const dir = window.location.pathname.replace(/[^/]*$/, '');
      return dir || '/';
    }
    return './';
  }

  async resolveVncUrl(_rawPath: string): Promise<string> {
    return `${this.demoAssetBase()}vnc-demo.html?theme=${encodeURIComponent(this.theme)}&lang=${encodeURIComponent(this.lang)}`;
  }

  async resolvePluginUiUrl(_rawPath: string): Promise<string> {
    return `${this.demoAssetBase()}plugin-agy-demo.html?theme=${encodeURIComponent(this.theme)}&lang=${encodeURIComponent(this.lang)}`;
  }

  async saveFile(defaultName: string, data: Uint8Array, mimeType = 'application/octet-stream'): Promise<string | null> {
    if (typeof document === 'undefined' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
      return defaultName;
    }
    const copy = new Uint8Array(data.byteLength);
    copy.set(data);
    const blob = new Blob([copy], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = defaultName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    return defaultName;
  }

  async rpc<T = unknown>(method: string, rawArgs?: unknown): Promise<T> {
    const args = (rawArgs && typeof rawArgs === 'object' ? rawArgs : {}) as Record<string, unknown>;
    const agentId = String(args.id ?? args.agentId ?? '');

    switch (method) {
      case 'listAgents':
        return clone(this.dataset.agents) as T;

      case 'getAgent': {
        const hit = this.dataset.agents.find((a) => a.id === agentId);
        return (hit ? clone(hit) : null) as T;
      }

      case 'openAgentWindowed':
      case 'getAgentTranscriptWindow':
      case 'getAgentTranscriptTail':
      case 'getAgentTranscript': {
        const entries = this.dataset.transcripts[agentId] ?? [];
        return {
          entries: clone(entries),
          nextBeforeSeq: null,
          hasMore: false,
        } as T;
      }

      case 'markAgentRead':
      case 'markAgentViewed': {
        const hit = this.dataset.agents.find((a) => a.id === agentId);
        if (hit) {
          this.upsertAgent({
            ...hit,
            hasUnread: false,
            unreadCount: 0,
            lastViewedAt: Date.now(),
          });
        }
        return { ok: true } as T;
      }

      case 'setAgentUnread': {
        const hit = this.dataset.agents.find((a) => a.id === agentId);
        if (hit) {
          const unread = Boolean(args.unread ?? true);
          this.upsertAgent({
            ...hit,
            hasUnread: unread,
            unreadCount: unread ? 1 : 0,
          });
        }
        return { ok: true } as T;
      }

      case 'setWindowFocused':
        return null as T;

      case 'getHostSettings':
        return clone(this.dataset.hostSettings) as T;

      case 'setHostSettings': {
        const patch = (args.settings ?? args) as Partial<HostSettings> & {
          localToolPermissionMachineId?: string;
        };
        const machineId =
          typeof patch.localToolPermissionMachineId === 'string'
            ? patch.localToolPermissionMachineId.trim()
            : '';
        const { localToolPermissionMachineId: _dropMid, ...rest } = patch;
        if (
          machineId &&
          (rest.localToolPermission === 'ask' ||
            rest.localToolPermission === 'always' ||
            rest.localToolPermission === 'never')
        ) {
          this.dataset.hostSettings = {
            ...this.dataset.hostSettings,
            localToolPermissionByMachineId: {
              ...(this.dataset.hostSettings.localToolPermissionByMachineId ?? {}),
              [machineId]: rest.localToolPermission,
            },
          };
        } else {
          this.dataset.hostSettings = {
            ...this.dataset.hostSettings,
            ...rest,
          };
        }
        this.postSync({
          type: 'dataset-patch',
          senderId: this.senderId,
          hostSettings: this.dataset.hostSettings,
        });
        this.emit({ channel: 'host-settings', payload: clone(this.dataset.hostSettings) } as HostSseEnvelope);
        return clone(this.dataset.hostSettings) as T;
      }

      case 'getTrays':
      case 'getAgentWorkflows':
      case 'getSubagents':
        return [] as T;

      case 'getAgentAutomations':
        return clone(this.dataset.automationsByAgent[agentId] ?? []) as T;

      case 'createAgentAutomation': {
        const auto = (args.automation ?? args) as Partial<DemoAutomationRecord>;
        const now = Date.now();
        const triggerType = (auto.triggerType ?? auto.schedule?.kind ?? 'cron') as DemoAutomationRecord['triggerType'];
        const created: DemoAutomationRecord = {
          id: `auto-${now.toString(36)}`,
          agentId,
          name: String(auto.name ?? (this.lang === 'en' ? 'New Routine' : '新建定时任务')),
          triggerType,
          ...(auto.cron ?? auto.schedule?.cron ? { cron: String(auto.cron ?? auto.schedule?.cron) } : {}),
          timeZone: String(auto.timeZone ?? auto.schedule?.timeZone ?? (this.lang === 'en' ? 'America/Los_Angeles' : 'Asia/Shanghai')),
          prompt: String(auto.prompt ?? ''),
          enabled: auto.enabled !== false,
          unattendedPolicy: auto.unattendedPolicy ?? 'ask',
          schedule: auto.schedule ?? {
            kind: triggerType,
            ...(auto.cron ? { cron: String(auto.cron) } : {}),
            ...(auto.timeZone ? { timeZone: String(auto.timeZone) } : {}),
          },
          lastRunAtMs: null,
          lastRunStatus: null,
          createdAtMs: now,
          updatedAtMs: now,
          webhook:
            triggerType === 'webhook'
              ? {
                  id: `wh-${now.toString(36)}`,
                  targetUrl: 'https://hooks.nova-store.test/routine',
                  headers: { 'X-RokBot-Source': 'demo' },
                  secret: 'rk_wh_demo_created',
                  secretPreview: 'rk_wh_••••demo',
                }
              : null,
        };
        const list = (this.dataset.automationsByAgent[agentId] ??= []);
        list.unshift(created);
        this.dataset.automationRunsById[created.id] = [];
        return clone(created) as T;
      }

      case 'updateAgentAutomation': {
        const automationId = String(args.automationId ?? '');
        const patch = (args.automation ?? args) as Partial<DemoAutomationRecord>;
        const list = this.dataset.automationsByAgent[agentId] ?? [];
        const idx = list.findIndex((r) => r.id === automationId);
        if (idx < 0) return null as T;
        const next: DemoAutomationRecord = {
          ...list[idx]!,
          ...patch,
          id: list[idx]!.id,
          agentId: list[idx]!.agentId,
          updatedAtMs: Date.now(),
        };
        list[idx] = next;
        return clone(next) as T;
      }

      case 'deleteAgentAutomation': {
        const automationId = String(args.automationId ?? '');
        for (const key of Object.keys(this.dataset.automationsByAgent)) {
          this.dataset.automationsByAgent[key] = (this.dataset.automationsByAgent[key] ?? []).filter(
            (r) => r.id !== automationId,
          );
        }
        delete this.dataset.automationRunsById[automationId];
        return null as T;
      }

      case 'setAgentAutomationEnabled': {
        const automationId = String(args.automationId ?? '');
        const enabled = Boolean(args.enabled);
        for (const list of Object.values(this.dataset.automationsByAgent)) {
          const hit = list.find((r) => r.id === automationId);
          if (hit) {
            hit.enabled = enabled;
            hit.updatedAtMs = Date.now();
          }
        }
        return null as T;
      }

      case 'runAgentAutomationNow': {
        const automationId = String(args.automationId ?? '');
        let target: DemoAutomationRecord | undefined;
        for (const list of Object.values(this.dataset.automationsByAgent)) {
          target = list.find((r) => r.id === automationId);
          if (target) break;
        }
        const now = Date.now();
        const run = {
          id: `run-${now.toString(36)}`,
          automationId,
          status: 'ok',
          trigger: 'manual',
          startedAtMs: now,
          finishedAtMs: now + 980,
          durationMs: 980,
          summary:
            this.lang === 'en'
              ? `Executed "${target?.name ?? automationId}" successfully in 0.98s.`
              : `已手动执行「${target?.name ?? automationId}」，耗时 0.98s。`,
        };
        const runs = (this.dataset.automationRunsById[automationId] ??= []);
        runs.unshift(run);
        if (target) {
          target.lastRunAtMs = now;
          target.lastRunStatus = 'ok';
          this.streamAssistantReply(
            target.agentId,
            this.lang === 'en'
              ? `Routine **${target.name}** completed in \`0.98s\`.\n> ${run.summary}`
              : `定时任务 **${target.name}** 已在 \`0.98s\` 内执行完成：\n> ${run.summary}`,
          );
        }
        return null as T;
      }

      case 'getAutomationWebhookCredential': {
        const automationId = String(args.automationId ?? '');
        let target: DemoAutomationRecord | undefined;
        for (const list of Object.values(this.dataset.automationsByAgent)) {
          target = list.find((r) => r.id === automationId);
          if (target) break;
        }
        const wh = target?.webhook;
        return {
          automationId,
          webhookId: wh?.id ?? `wh-${automationId}`,
          url: `https://demo.rokbot.local/hooks/${automationId}`,
          webhookUrl: `https://demo.rokbot.local/hooks/${automationId}`,
          targetUrl: wh?.targetUrl ?? 'https://hooks.nova-store.test/deploy',
          headers: wh?.headers ?? { 'X-RokBot-Source': 'release-ci' },
          secret: wh?.secret ?? 'rk_wh_demo_9f2a4c8e',
          hasSecret: true,
        } as T;
      }

      case 'getAutomationRuns': {
        const automationId = String(args.automationId ?? '');
        return clone(this.dataset.automationRunsById[automationId] ?? []) as T;
      }

      case 'dismissTray':
        return null as T;

      case 'createAgent': {
        const now = Date.now();
        const newId = `bot-${now.toString(36)}`;
        const created = {
          id: newId,
          name: String(args.name ?? 'New Bot'),
          title: String(args.title ?? ''),
          description: String(args.description ?? ''),
          role: 'assistant',
          avatarDataUrl: null,
          avatarUrl: null,
          avatarShape: String(args.avatarShape ?? 'circle'),
          avatarColor: String(args.avatarColor ?? 'blue'),
          avatarStyle: String(args.avatarStyle ?? 'orb'),
          createdAtMs: now,
          updatedAtMs: now,
          isActive: false,
          isRunning: false,
          isComposingMessage: false,
          hasUnread: false,
          unreadCount: 0,
          lastMessageAt: now,
          lastActivityAt: now,
          lastViewedAt: now,
          lastMessagePreview: this.lang === 'en' ? 'Start a new conversation' : '开始新对话',
          notifyOnUpdates: true,
          isGroup: false,
        } as unknown as AgentSummary;
        this.dataset.transcripts[newId] = [];
        this.upsertAgent(created);
        return clone(created) as T;
      }

      case 'updateAgent': {
        const hit = this.dataset.agents.find((a) => a.id === agentId);
        if (!hit) return null as T;
        const patch = (args.patch ?? args) as Partial<AgentSummary>;
        const next = { ...hit, ...patch, id: hit.id, updatedAtMs: Date.now() };
        this.upsertAgent(next);
        return clone(next) as T;
      }

      case 'agents.setAvatarStyle': {
        const hit = this.dataset.agents.find((a) => a.id === agentId);
        if (!hit) return null as T;
        const next = { ...hit, avatarStyle: String(args.avatarStyle ?? 'orb'), updatedAtMs: Date.now() };
        this.upsertAgent(next);
        return clone(next) as T;
      }

      case 'deleteAgents': {
        const ids = Array.isArray(args.ids) ? args.ids.map(String) : agentId ? [agentId] : [];
        const idSet = new Set(ids);
        this.dataset.agents = this.dataset.agents.filter((a) => !idSet.has(a.id));
        this.postSync({ type: 'dataset-patch', senderId: this.senderId, agents: this.dataset.agents });
        for (const id of ids) {
          this.emit({ channel: 'agent-deleted', payload: { id } } as HostSseEnvelope);
        }
        return null as T;
      }

      case 'duplicateAgent': {
        const hit = this.dataset.agents.find((a) => a.id === agentId);
        if (!hit) return null as T;
        const now = Date.now();
        const copy: AgentSummary = {
          ...clone(hit),
          id: `${hit.id}-copy-${now.toString(36)}`,
          name: `${hit.name} Copy`,
          createdAtMs: now,
          updatedAtMs: now,
        };
        this.dataset.transcripts[copy.id] = [];
        this.upsertAgent(copy);
        return clone(copy) as T;
      }

      case 'getForeverBoxStatus':
      case 'ensureForeverBox': {
        const vncUrl = `${this.demoAssetBase()}vnc-demo.html?theme=${encodeURIComponent(this.theme)}&lang=${encodeURIComponent(this.lang)}`;
        return {
          ok: true,
          state: 'running',
          status: 'running',
          vncUrl,
          novncUrl: vncUrl,
          machineName: 'boxd-ubuntu-24.04',
          width: 1280,
          height: 720,
        } as T;
      }

      case 'handBackForeverBox':
        return null as T;

      case 'getVoiceCall': {
        const callId = String(args.callId ?? args.id ?? '');
        const rec = this.dataset.voiceCalls[callId] ?? Object.values(this.dataset.voiceCalls)[0];
        return (rec ? clone(rec) : null) as T;
      }

      case 'sendPrompt': {
        const targetId = String(args.id ?? args.agentId ?? 'nova');
        const prompt = String(args.prompt ?? args.text ?? args.content ?? '').trim();
        const clientNonce = typeof args.clientNonce === 'string' ? args.clientNonce : undefined;
        const now = Date.now();
        const userEntry: TolerantTranscriptEntry = {
          id: `u-${now}-${Math.random().toString(36).slice(2, 6)}`,
          seq: (this.dataset.transcripts[targetId]?.length ?? 0) + 1,
          kind: 'message',
          role: 'user',
          content: prompt,
          clientNonce,
          timestampMs: now,
        } as TolerantTranscriptEntry;
        this.appendEntry(targetId, userEntry);
        const replyText = pickContextualReply(targetId, prompt, this.lang, {
          dualBrainActive: this.dualBrainActive,
          dualBrainStepIdx: this.dualBrainStepIdx,
        });
        const isFastDualBrain =
          this.dualBrainActive ||
          /进展如何|进度如何|how'?s it going|any update|发布会标题|launch tagline/i.test(prompt);
        if (isFastDualBrain) {
          this.schedule(() => {
            this.appendEntry(targetId, {
              id: `${targetId}-sidecar-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
              seq: (this.dataset.transcripts[targetId]?.length ?? 0) + 1,
              kind: 'message',
              role: 'assistant',
              content: replyText,
              timestampMs: Date.now(),
              author: { id: targetId, name: this.dataset.agents.find((a) => a.id === targetId)?.name ?? targetId },
            } as TolerantTranscriptEntry);
          }, DEMO_DUAL_BRAIN_030.routingMs);
        } else {
          this.streamAssistantReply(targetId, replyText);
        }
        return { ok: true, accepted: true, entryId: userEntry.id } as T;
      }

      case 'respondIncomingCall':
        return { ok: true, callId: args.callId, decision: args.decision } as T;

      case 'promptAcceptanceStatus':
        return { ok: true, accepted: true, outcome: 'accepted' } as T;

      case 'resolveAutoReviewApproval':
      case 'resolveLocalToolPermission':
      case 'resolveConnectorGrant':
      case 'resolveVirtualCardApproval': {
        const targetId = String(args.agentId ?? 'atlas');
        const entryId = String(args.entryId ?? '');
        const rawDecision = String(args.decision ?? args.resolution ?? 'allow').toLowerCase();
        const denied = rawDecision.includes('deny') || rawDecision.includes('skip') || rawDecision.includes('reject');
        const always = rawDecision.includes('always');
        const mappedStatus = denied ? 'denied' : always ? 'always-allowed' : 'approved';

        const list = this.dataset.transcripts[targetId] ?? [];
        const target = list.find((e) => e.id === entryId && e.kind === 'approval');
        if (target && target.kind === 'approval') {
          this.updateEntry(targetId, {
            ...target,
            status: mappedStatus,
            decisionAtMs: Date.now(),
          } as TolerantTranscriptEntry);
        }

        const agent = this.dataset.agents.find((a) => a.id === targetId);
        if (agent) {
          this.upsertAgent({
            ...agent,
            pendingAction: null,
            hasUnread: false,
            unreadCount: 0,
            updatedAtMs: Date.now(),
          });
        }

        if (!denied) {
          const tcId = `tc-after-${Date.now()}`;
          this.schedule(() => {
            this.appendEntry(targetId, {
              id: tcId,
              seq: (this.dataset.transcripts[targetId]?.length ?? 0) + 1,
              kind: 'tool-call',
              toolCallId: tcId,
              toolName: 'boxd.exec',
              args: { command: 'docker compose -f box/docker-compose.yml up -d --build && ./scripts/smoke-check.sh' },
              timestampMs: Date.now(),
            } as TolerantTranscriptEntry);
          }, 260);
          this.schedule(() => {
            this.appendEntry(targetId, {
              id: `${tcId}-res`,
              seq: (this.dataset.transcripts[targetId]?.length ?? 0) + 1,
              kind: 'tool-result',
              toolCallId: tcId,
              toolName: 'boxd.exec',
              status: 'ok',
              output: { ok: true, durationMs: 1420, summary: 'rokbot-host healthy · rokbot-boxd healthy · 4/4 smoke checks passed' },
              timestampMs: Date.now(),
            } as TolerantTranscriptEntry);
            this.streamAssistantReply(
              targetId,
              this.lang === 'en'
                ? `Approved and completed! **rokbot-host** and **rokbot-boxd** restarted cleanly in \`1.4s\`, and all **4/4 smoke checks passed**.`
                : `已批准并执行完成！**rokbot-host** 与 **rokbot-boxd** 已在 \`1.4s\` 内平滑重启，**4/4 冒烟校验全部通过**。`,
            );
          }, 820);
        } else {
          this.streamAssistantReply(
            targetId,
            this.lang === 'en'
              ? `Command denied. Nothing was executed inside the **boxd** sandbox.`
              : `已拒绝执行，**boxd** 沙箱内未发生任何变更。`,
          );
        }
        return { ok: true, status: mappedStatus } as T;
      }

      case 'reactToMessage': {
        const targetId = String(args.agentId ?? '');
        const entryId = String(args.entryId ?? '');
        const emoji = String(args.emoji ?? '👍');
        const list = this.dataset.transcripts[targetId] ?? [];
        const entry = list.find((e) => e.id === entryId);
        if (entry) {
          const prev = { ...((entry.reactions ?? {}) as Record<string, string[]>) };
          const curUsers = new Set(prev[emoji] ?? []);
          if (curUsers.has('u-demo')) curUsers.delete('u-demo');
          else curUsers.add('u-demo');
          prev[emoji] = Array.from(curUsers);
          this.updateEntry(targetId, { ...entry, reactions: prev } as TolerantTranscriptEntry);
        }
        return { ok: true } as T;
      }

      case 'voteFeedback':
        return { ok: true } as T;

      case 'startFreshConversation': {
        if (agentId) {
          const hardDelete = args.hardDelete === true;
          const carrySummary = args.carrySummary === true;
          if (hardDelete) {
            this.dataset.transcripts[agentId] = [];
            this.emit({
              channel: 'transcript',
              payload: { type: 'snapshot', activeAgentId: agentId, entries: [] },
            } as HostSseEnvelope);
            return { ok: true, hardDeleted: true, topicEpoch: 0 } as T;
          }
          const existing = this.dataset.transcripts[agentId] ?? [];
          if (existing.length > 0) {
            const maxEpoch = existing.reduce((m, e) => {
              const ep = typeof (e as { topicEpoch?: number }).topicEpoch === 'number'
                ? (e as { topicEpoch: number }).topicEpoch
                : 0;
              return Math.max(m, ep);
            }, 0);
            const nextEpoch = maxEpoch + 1;
            const maxSeq = existing.reduce((m, e) => Math.max(m, Number(e.seq ?? 0)), 0);
            const divider = {
              id: `topic-${Date.now()}`,
              kind: 'topic-divider',
              epoch: nextEpoch,
              previousEpoch: maxEpoch,
              topicEpoch: nextEpoch,
              carrySummary,
              seq: maxSeq + 1,
              timestampMs: Date.now(),
            } as TolerantTranscriptEntry;
            const nextList = [...existing, divider];
            this.dataset.transcripts[agentId] = nextList;
            this.emit({
              channel: 'transcript',
              payload: { type: 'snapshot', activeAgentId: agentId, entries: nextList },
            } as HostSseEnvelope);
          }
        }
        return { ok: true, archived: true } as T;
      }

      case 'clearConversationHistory': {
        if (agentId) {
          this.dataset.transcripts[agentId] = [];
          this.emit({
            channel: 'transcript',
            payload: { type: 'snapshot', activeAgentId: agentId, entries: [] },
          } as HostSseEnvelope);
        }
        return { ok: true, hardDeleted: true, topicEpoch: 0 } as T;
      }

      case 'searchMessages':
      case 'searchConversation': {
        const query = String(args.query ?? '').trim().toLowerCase();
        const hits: Array<{ agentId: string; entryId: string; snippet: string; timestampMs: number }> = [];
        if (query) {
          for (const [aid, list] of Object.entries(this.dataset.transcripts)) {
            if (agentId && aid !== agentId) continue;
            for (const entry of list) {
              const content = String((entry as { content?: string }).content ?? '');
              if (content.toLowerCase().includes(query)) {
                hits.push({
                  agentId: aid,
                  entryId: String(entry.id ?? ''),
                  snippet: content.slice(0, 120),
                  timestampMs: Number(entry.timestampMs ?? Date.now()),
                });
              }
            }
          }
        }
        return { ok: true, items: hits, botHits: [], messageHits: hits } as T;
      }

      case 'readMainAgentContext':
        return {
          ok: true,
          memory: this.dataset.memoryByAgent[agentId] ?? '',
          entries: [],
        } as T;

      default:
        return { ok: true } as T;
    }
  }

  async request<T = unknown>(opts: TransportRequestOptions): Promise<TransportResponse<T>> {
    const { pathname, params } = parseUrlPath(opts.path);
    const method = opts.method.toUpperCase();
    const ok = <R>(data: R, status = 200): TransportResponse<R> => ({
      status,
      headers: { 'content-type': 'application/json' },
      data,
    });

    // Core status & account
    if (pathname === '/health') return ok({ ok: true, version: '0.1.24' } as T);
    if (pathname === '/connect/status') return ok({ ok: true, connected: true } as T);
    if (pathname === '/local/status') {
      return ok({
        ok: true,
        hostVersion: '0.1.24',
        needsModel: false,
        canConfigureModel: true,
        user: this.account.user,
      } as T);
    }
    if (pathname === '/local/profile') {
      return ok({
        id: 'u-demo',
        username: 'alex',
        displayName: 'Alex',
        role: 'admin',
        avatarDataUrl: null,
      } as T);
    }

    // Notifications, trays, inbox
    if (pathname === '/notifications') return ok(clone(this.dataset.notifications) as T);
    if (/^\/notifications\/[^/]+\/read$/.test(pathname)) return ok({ ok: true } as T);
    if (pathname === '/local/trays') return ok([] as T);
    if (pathname === '/local/activity-inbox') return ok(clone(this.dataset.activityInbox) as T);
    if (pathname === '/local/activity-inbox/read-all') {
      this.dataset.activityInbox = this.dataset.activityInbox.map((i) => ({ ...i, status: 'read' }));
      return ok({ ok: true } as T);
    }
    if (pathname === '/local/tasks/overview') {
      return ok({ ok: true, items: [], running: [], pending: [] } as T);
    }

    // Models
    if (pathname === '/local/model/summary') return ok(clone(this.dataset.modelSummary) as T);
    if (pathname === '/local/model') {
      return ok({
        ok: true,
        configured: true,
        needsModel: false,
        canConfigureModel: true,
        config: {
          version: 1,
          providers: (this.dataset.modelSummary as unknown as { providers?: unknown[] }).providers ?? [],
          profiles: this.dataset.modelSummary.profiles,
          defaultRoute: this.dataset.modelSummary.defaultRoute,
          botRoutes: this.dataset.modelSummary.botRoutes,
          scenarioRoutes: {},
        },
        reload: { revision: 'demo-rev-1', status: 'applied', error: null, updatedAt: new Date().toISOString() },
      } as T);
    }
    if (pathname === '/local/model/default-route' && (method === 'PUT' || method === 'POST')) {
      const body = (opts.body ?? {}) as { profileId?: string; effort?: string; fallbacks?: Array<{ profileId: string; effort?: string }> };
      if (body.profileId) {
        this.dataset.modelSummary = {
          ...this.dataset.modelSummary,
          defaultRoute: {
            profileId: body.profileId,
            effort: (body.effort ?? 'medium') as 'medium',
            fallbacks: (body.fallbacks ?? []).map((f) => ({ profileId: f.profileId, effort: (f.effort ?? 'medium') as 'medium' })),
          },
          revision: `demo-rev-${Date.now()}`,
        } as typeof this.dataset.modelSummary;
      }
      return ok({ ok: true, route: this.dataset.modelSummary.defaultRoute, revision: this.dataset.modelSummary.revision } as T);
    }
    const botRouteMatch = /^\/local\/agents\/([^/]+)\/model-route$/.exec(pathname);
    if (botRouteMatch && (method === 'PUT' || method === 'POST' || method === 'DELETE')) {
      const aid = decodeURIComponent(botRouteMatch[1]!);
      const body = (opts.body ?? {}) as { profileId?: string | null; effort?: string };
      const nextBotRoutes = { ...(this.dataset.modelSummary.botRoutes ?? {}) };
      if (method === 'DELETE' || body.profileId === null) {
        delete nextBotRoutes[aid];
      } else if (body.profileId) {
        nextBotRoutes[aid] = {
          profileId: body.profileId,
          effort: (body.effort ?? 'medium') as 'medium',
          fallbacks: [],
        };
      }
      this.dataset.modelSummary = {
        ...this.dataset.modelSummary,
        botRoutes: nextBotRoutes,
        revision: `demo-rev-${Date.now()}`,
      } as typeof this.dataset.modelSummary;
      return ok({ ok: true, route: nextBotRoutes[aid] ?? null, revision: this.dataset.modelSummary.revision } as T);
    }
    if (pathname === '/local/model/test') return ok({ ok: true, latencyMs: 185, message: 'OK (demo)' } as T);
    if (pathname === '/local/model/catalog') return ok({ ok: true, models: [] } as T);
    if (pathname === '/local/models/presets') return ok({ ok: true, presets: [] } as T);

    // Usage & Context
    if (pathname === '/local/usage/report' || pathname === '/local/usage') {
      const range = params.get('range') || 'today';
      const agent = params.get('agent');
      return ok(buildDemoUsageReport(range, agent) as T);
    }
    const ctxMatch = /^\/local\/context\/([^/]+)(\/compact)?$/.exec(pathname);
    if (ctxMatch) {
      const aid = decodeURIComponent(ctxMatch[1]!);
      const threadParam = params.get('thread');
      if (ctxMatch[2] === '/compact') {
        if (threadParam === 'main' || threadParam === 'worker') {
          const compacted = this.compactThreadContext(threadParam);
          return ok({ ok: true, compacted: true, thread: threadParam, context: compacted, threads: clone(this.threadContexts) } as T);
        }
        const cur = this.dataset.contextByAgent[aid];
        if (cur) {
          cur.usedTokens = Math.max(8_000, Math.round(cur.usedTokens * 0.48));
          cur.remainingTokens = cur.contextWindowTokens - cur.usedTokens;
        }
        return ok({ ok: true, compacted: true } as T);
      }
      const base = clone(this.dataset.contextByAgent[aid] ?? this.dataset.contextByAgent.nova);
      return ok({ ...base, threads: clone(this.threadContexts) } as T);
    }

    // Memory, Library, Files, Docs, Skills
    if (pathname === '/local/memory') {
      const aid = params.get('agentId') || ((opts.body as { agentId?: string } | undefined)?.agentId ?? 'nova');
      if (method === 'PUT' || method === 'POST') {
        const body = (opts.body ?? {}) as { content?: string; memory?: string };
        this.dataset.memoryByAgent[aid] = String(body.content ?? body.memory ?? '');
      }
      return ok({ ok: true, content: this.dataset.memoryByAgent[aid] ?? '', entries: [] } as T);
    }
    if (pathname === '/local/files') {
      const aid = params.get('agentId') || 'nova';
      const items = this.dataset.filesByAgent[aid] ?? [];
      return ok({ ok: true, files: items, items } as T);
    }
    if (pathname === '/local/files/content') {
      const aid = params.get('agentId') || 'nova';
      const name = params.get('name') || '';
      const hit = (this.dataset.filesByAgent[aid] ?? []).find((f) => f.name === name);
      return ok({ ok: true, name, content: hit?.content ?? '', mimeType: hit?.mimeType ?? 'text/plain' } as T);
    }
    if (pathname === '/local/docs') {
      const aid = params.get('agentId');
      const items = aid ? this.dataset.docs.filter((d) => d.agentId === aid) : this.dataset.docs;
      return ok({ ok: true, docs: items, items } as T);
    }
    if (pathname.startsWith('/local/library')) {
      return ok({ ok: true, items: [], links: [], pages: [], docs: [] } as T);
    }
    if (pathname.startsWith('/local/skills')) {
      return ok({ ok: true, skills: [], reviews: [] } as T);
    }
    if (pathname === '/local/threads') return ok({ ok: true, threads: [] } as T);
    if (pathname === '/local/secrets') return ok({ ok: true, secrets: [] } as T);
    if (pathname === '/local/templates') return ok({ ok: true, templates: [] } as T);
    if (pathname.startsWith('/local/suggestions')) {
      const isEn = this.lang === 'en';
      const dualChip = isEn
        ? DEMO_DUAL_BRAIN_030.progressChipEn
        : DEMO_DUAL_BRAIN_030.progressChipZh;
      const suggestions = this.dualBrainActive
        ? [{ id: 'sugg-dual-progress', text: dualChip, label: dualChip }]
        : [];
      return ok({
        ok: true,
        enabled: true,
        inlineEnabled: true,
        suggestions,
        phrases: [],
      } as T);
    }

    // Canvases & Annotations
    if (pathname === '/local/canvases') {
      const aid = params.get('agentId');
      const list = Object.values(this.dataset.canvases)
        .filter((c) => !aid || c.agentId === aid)
        .map((c) => ({ ...clone(c) }));
      return ok({ ok: true, canvases: list, items: list } as T);
    }
    const annItemMatch = /^\/local\/canvases\/([^/]+)\/annotations\/([^/]+)$/.exec(pathname);
    if (annItemMatch) {
      const cid = decodeURIComponent(annItemMatch[1]!);
      const aid = decodeURIComponent(annItemMatch[2]!);
      const list = (this.dataset.annotationsByCanvas[cid] ??= []);
      if (method === 'PATCH' || method === 'PUT') {
        const body = (opts.body ?? {}) as { status?: 'open' | 'resolved' };
        const hit = list.find((a) => a.id === aid);
        if (!hit) throw new TransportError('Annotation not found', 404);
        hit.status = body.status === 'resolved' ? 'resolved' : 'open';
        return ok({ ok: true, annotation: clone(hit) } as T);
      }
      if (method === 'DELETE') {
        this.dataset.annotationsByCanvas[cid] = list.filter((a) => a.id !== aid);
        return ok({ ok: true } as T);
      }
    }
    const annListMatch = /^\/local\/canvases\/([^/]+)\/annotations$/.exec(pathname);
    if (annListMatch) {
      const cid = decodeURIComponent(annListMatch[1]!);
      const rec = this.dataset.canvases[cid];
      if (!rec) throw new TransportError('Canvas not found', 404);
      const list = (this.dataset.annotationsByCanvas[cid] ??= []);
      if (method === 'GET') {
        return ok({ ok: true, annotations: clone(list) } as T);
      }
      if (method === 'POST') {
        const body = (opts.body ?? {}) as {
          xPct?: number;
          yPct?: number;
          selector?: string;
          comment?: string;
          sendToBot?: boolean;
        };
        const xPct = Number.isFinite(body.xPct) ? Number(body.xPct) : 50;
        const yPct = Number.isFinite(body.yPct) ? Number(body.yPct) : 50;
        const selector = typeof body.selector === 'string' ? body.selector.trim() : '';
        const comment = typeof body.comment === 'string' ? body.comment.trim() : '';
        const annotation: DemoCanvasAnnotation = {
          id: `ann-${Date.now().toString(36)}`,
          canvasId: cid,
          userId: 'u-demo',
          xPct,
          yPct,
          selector,
          comment,
          status: 'open',
          createdAtMs: Date.now(),
        };
        list.push(annotation);
        const sendToBot = body.sendToBot !== false;
        if (sendToBot) {
          const prompt = selector
            ? `[Canvas Feedback] Canvas "${rec.title}" (${cid}) at selector "${selector}":\n${comment}\n\nPlease update the canvas accordingly.`
            : `[Canvas Feedback] Canvas "${rec.title}" (${cid}) at position (${xPct.toFixed(1)}%, ${yPct.toFixed(1)}%):\n${comment}\n\nPlease update the canvas accordingly.`;
          this.appendEntry(rec.agentId, {
            id: `u-pin-${Date.now().toString(36)}`,
            seq: (this.dataset.transcripts[rec.agentId]?.length ?? 0) + 1,
            kind: 'message',
            role: 'user',
            content: prompt,
            timestampMs: Date.now(),
          } as TolerantTranscriptEntry);
          rec.version += 1;
          rec.html = buildUsageCanvasHtml(this.lang, rec.version);
          rec.updatedAtMs = Date.now();
          this.emit({
            channel: 'task-progress',
            payload: {
              agentId: rec.agentId,
              snapshot: { canvasId: cid, version: rec.version },
            },
          } as HostSseEnvelope);
          this.streamAssistantReply(
            rec.agentId,
            this.lang === 'en'
              ? `Updated **${rec.title}** to **v${rec.version}** from your pin annotation! Re-check the live preview inside Canvas.`
              : `已根据你的图钉批注将**${rec.title}**更新至 **v${rec.version}**！画布预览已自动刷新。`,
          );
        }
        return ok({ ok: true, sentToBot: sendToBot, annotation: clone(annotation) } as T);
      }
    }
    const canvasMatch = /^\/local\/canvases\/([^/]+)(\/visibility|\/frame)?$/.exec(pathname);
    if (canvasMatch) {
      const cid = decodeURIComponent(canvasMatch[1]!);
      const sub = canvasMatch[2];
      const rec = this.dataset.canvases[cid];
      if (!rec) throw new TransportError('Canvas not found', 404);
      if (sub === '/visibility' && (method === 'PUT' || method === 'POST' || method === 'PATCH')) {
        const body = (opts.body ?? {}) as { visibility?: 'private' | 'public' };
        rec.visibility = body.visibility === 'public' ? 'public' : 'private';
        rec.updatedAtMs = Date.now();
        this.postSync({
          type: 'canvas-visibility',
          senderId: this.senderId,
          canvasId: cid,
          visibility: rec.visibility,
        });
        return ok({
          ok: true,
          canvas: {
            ...clone(rec),
            publicUrl: rec.visibility === 'public' ? `https://demo.rokbot.local/canvas/share/${cid}` : null,
          },
        } as T);
      }
      if (sub === '/frame') {
        return ok(rec.html as T);
      }
      return ok({
        ok: true,
        canvas: {
          ...clone(rec),
          publicUrl: rec.visibility === 'public' ? `https://demo.rokbot.local/canvas/share/${cid}` : null,
        },
      } as T);
    }

    // Plugins & Workbench
    if (pathname === '/local/plugins') {
      return ok({
        ok: true,
        machines: [{ machineId: 'local', plugins: clone(this.dataset.plugins) }],
        plugins: clone(this.dataset.plugins),
      } as T);
    }
    if (pathname === '/local/plugins/runtime') {
      return ok(buildDemoPluginRuntime(clone(this.dataset.plugins)) as T);
    }
    if (pathname === '/local/plugins/marketplace') {
      const q = (params.get('q') || '').trim().toLowerCase();
      const items = this.dataset.marketplace.filter(
        (p) => !q || p.id.toLowerCase().includes(q) || JSON.stringify(p.name).toLowerCase().includes(q),
      );
      return ok({ ok: true, items: clone(items) } as T);
    }
    if (pathname === '/local/plugins/marketplace/toggle') {
      const body = (opts.body ?? {}) as { pluginId?: string; enabled?: boolean };
      const target = this.dataset.plugins.find((p) => p.id === body.pluginId);
      if (target) {
        target.enabled = Boolean(body.enabled);
        target.running = target.enabled;
        const m = this.dataset.marketplace.find((it) => it.id === body.pluginId);
        if (m) m.enabled = target.enabled;
      }
      return ok({ ok: true } as T);
    }
    if (pathname === '/local/plugins/marketplace/install' || pathname === '/local/plugins/marketplace/uninstall') {
      return ok({ ok: true } as T);
    }
    if (pathname === '/local/plugins/ui-ticket') {
      return ok({
        ok: true,
        ticket: 'demo-ui-ticket',
        uiUrl: `${this.demoAssetBase()}plugin-agy-demo.html?theme=${encodeURIComponent(this.theme)}&lang=${encodeURIComponent(this.lang)}`,
      } as T);
    }
    if (pathname === '/local/plugins/agy-remote/machines') {
      return ok({
        ok: true,
        machines: [
          {
            id: 'mbp-m4',
            name: 'MacBook Pro (M4 Max)',
            online: true,
            via: 'tailcat',
            latencyMs: 18,
            keepAwake: true,
            ports: [
              { port: 58321, title: 'Antigravity IDE', url: './plugin-agy-demo.html' },
              { port: 5173, title: 'Vite Dev Server', url: './plugin-agy-demo.html' },
            ],
          },
        ],
      } as T);
    }

    // Shared browser cookie sync (demo mock)
    const sharedExportMatch = /^\/local\/agents\/([^/]+)\/box\/shared-browser\/export$/.exec(pathname);
    if (sharedExportMatch && method === 'POST') {
      const body = (opts.body ?? {}) as { allowedHosts?: string[] };
      const allowedHosts = Array.isArray(body.allowedHosts) ? body.allowedHosts : ['demo.rokbot.local'];
      return ok({
        ok: true,
        allowedHosts,
        cookies: [
          {
            name: 'demo_session',
            value: 'rk_demo_tok_9f2a',
            domain: allowedHosts[0] || 'demo.rokbot.local',
            path: '/',
            secure: true,
            httpOnly: true,
          },
        ],
        exportedAtMs: Date.now(),
      } as T);
    }
    const sharedImportMatch = /^\/local\/agents\/([^/]+)\/box\/shared-browser\/import$/.exec(pathname);
    if (sharedImportMatch && method === 'POST') {
      const body = (opts.body ?? {}) as { allowedHosts?: string[]; cookies?: unknown[] };
      return ok({
        ok: true,
        importedCount: Array.isArray(body.cookies) ? body.cookies.length : 2,
        allowedHosts: Array.isArray(body.allowedHosts) ? body.allowedHosts : [],
      } as T);
    }

    // Automation runs & webhook patch
    const autoRunsMatch = /^\/local\/automations\/([^/]+)\/runs$/.exec(pathname);
    if (autoRunsMatch && method === 'GET') {
      const aid = decodeURIComponent(autoRunsMatch[1]!);
      const runs = this.dataset.automationRunsById[aid] ?? [];
      return ok({ ok: true, runs: clone(runs), items: clone(runs), nextCursor: null } as T);
    }
    const autoWhMatch = /^\/local\/automations\/([^/]+)\/webhook$/.exec(pathname);
    if (autoWhMatch && (method === 'PATCH' || method === 'PUT' || method === 'POST')) {
      const aid = decodeURIComponent(autoWhMatch[1]!);
      const body = (opts.body ?? {}) as {
        targetUrl?: string;
        headers?: Record<string, string>;
        rotateSecret?: boolean;
      };
      let target: DemoAutomationRecord | undefined;
      for (const list of Object.values(this.dataset.automationsByAgent)) {
        target = list.find((r) => r.id === aid);
        if (target) break;
      }
      if (target) {
        const prev = target.webhook ?? {
          id: `wh-${aid}`,
          targetUrl: 'https://hooks.nova-store.test/deploy',
          headers: {},
          secret: 'rk_wh_demo_9f2a4c8e',
          secretPreview: 'rk_wh_••••9f2a',
        };
        const nextSecret = body.rotateSecret
          ? `rk_wh_rot_${Date.now().toString(36).slice(-4)}`
          : prev.secret;
        target.webhook = {
          ...prev,
          ...(typeof body.targetUrl === 'string' ? { targetUrl: body.targetUrl } : {}),
          ...(body.headers ? { headers: { ...body.headers } } : {}),
          secret: nextSecret,
          secretPreview: `rk_wh_••••${nextSecret.slice(-4)}`,
        };
        return ok({
          ok: true,
          automationId: aid,
          webhookId: target.webhook.id,
          url: `https://demo.rokbot.local/hooks/${aid}`,
          webhookUrl: `https://demo.rokbot.local/hooks/${aid}`,
          targetUrl: target.webhook.targetUrl,
          headers: clone(target.webhook.headers),
          secret: target.webhook.secret,
          hasSecret: true,
        } as T);
      }
      return ok({ ok: true, automationId: aid, hasSecret: true } as T);
    }

    // Updates (match current version so no spurious update toast/banner pops up in demo)
    if (pathname.startsWith('/local/updates/')) {
      return ok({
        ok: true,
        version: DEMO_VERSION,
        versionName: DEMO_VERSION,
        hostVersion: '0.1.24',
        webVersion: DEMO_VERSION,
        canEdit: false,
      } as T);
    }

    // Voice
    if (pathname === '/local/voice/status') {
      return ok({ ok: true, available: true, configured: true } as T);
    }
    if (pathname === '/local/voice/options') {
      return ok({
        automatic: false,
        voices: [
          { id: 'zh-CN-XiaoxiaoNeural', name: '晓晓 · 女声', language: 'zh-CN' },
          { id: 'alloy', name: 'Alloy', language: 'en' },
          { id: 'nova', name: 'Nova', language: 'en' },
        ],
        speeds: [0.75, 1.0, 1.25, 1.5, 2.0],
        defaults: { voiceId: this.lang === 'en' ? 'alloy' : 'zh-CN-XiaoxiaoNeural', speed: 1.0 },
      } as T);
    }
    if (pathname === '/local/voice/session') {
      throw new TransportError(
        this.lang === 'en'
          ? 'Live microphone calls require a real Host. Expand Echo’s 1m 17s Voice Call card to explore transcripts!'
          : '实时麦克风通话需要连接真实 Host；你可以先在 Echo 会话中展开「1 分 17 秒语音通话记录」体验！',
        400,
      );
    }

    // Computers, Connectors, Webhooks, Proactive, Migrate
    if (pathname === '/local/computers') {
      const demoCompId = 'boxd-demo';
      const byMachine = this.dataset.hostSettings.localToolPermissionByMachineId;
      const perm = byMachine?.[demoCompId] ?? this.dataset.hostSettings.localToolPermission ?? 'ask';
      return ok({
        ok: true,
        available: true,
        computers: [
          {
            id: demoCompId,
            label: 'boxd-ubuntu-24.04',
            connected: true,
            platform: 'linux',
            hostname: 'boxd-ubuntu-24.04',
            arch: 'arm64',
            cuaEnabled: true,
            cuaReady: true,
            localToolPermission: perm,
          },
        ],
      } as T);
    }
    if (/^\/local\/computers\/[^/]+\/cua$/.test(pathname) && method === 'POST') {
      const svg =
        '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360" viewBox="0 0 640 360">' +
        '<rect width="640" height="360" rx="16" fill="#111827"/>' +
        '<rect x="24" y="24" width="592" height="28" rx="8" fill="#1f2937"/>' +
        '<circle cx="44" cy="38" r="5" fill="#ef4444"/><circle cx="62" cy="38" r="5" fill="#f59e0b"/><circle cx="80" cy="38" r="5" fill="#10b981"/>' +
        '<text x="320" y="185" text-anchor="middle" fill="#e5e7eb" font-family="sans-serif" font-size="22" font-weight="600">Demo Screen Preview</text>' +
        '<text x="320" y="216" text-anchor="middle" fill="#9ca3af" font-family="sans-serif" font-size="13">boxd-ubuntu-24.04 · 640×360</text>' +
        '</svg>';
      const encoded =
        typeof btoa === 'function' ? btoa(svg) : Buffer.from(svg, 'utf8').toString('base64');
      return ok({
        ok: true,
        action: 'cua_observe',
        width: 640,
        height: 360,
        mimeType: 'image/svg+xml',
        dataUrl: `data:image/svg+xml;base64,${encoded}`,
      } as T);
    }
    if (pathname.startsWith('/local/connectors')) {
      return ok({ ok: true, items: [], connectors: [], accounts: [] } as T);
    }
    if (pathname === '/local/webhooks' && method === 'GET') {
      const aid = params.get('agentId');
      const items = aid ? this.dataset.webhooks.filter((w) => w.agentId === aid) : this.dataset.webhooks;
      return ok({ ok: true, webhooks: clone(items), items: clone(items) } as T);
    }
    if (pathname === '/local/webhooks' && method === 'POST') {
      const body = (opts.body ?? {}) as Record<string, unknown>;
      const now = Date.now();
      const id = `wh-${now.toString(36)}`;
      const rec = {
        id,
        agentId: typeof body.agentId === 'string' ? body.agentId : null,
        automationId: null,
        name: String(body.name ?? 'Demo Webhook'),
        direction: String(body.direction ?? 'outbound'),
        targetUrl: String(body.targetUrl ?? 'https://hooks.nova-store.test/event'),
        events: Array.isArray(body.events) ? body.events.map(String) : ['message.completed'],
        enabled: body.enabled !== false,
        inboundUrl: `https://demo.rokbot.local/hooks/${id}`,
        lastDeliveryAtMs: null,
        lastStatus: null,
        createdAtMs: now,
        headers: (body.headers as Record<string, string> | undefined) ?? {},
      };
      this.dataset.webhooks.unshift(rec);
      return ok({ ok: true, id, secret: `rk_wh_${id}`, webhook: clone(rec) } as T);
    }
    const whTestMatch = /^\/local\/webhooks\/([^/]+)\/test$/.exec(pathname);
    if (whTestMatch && method === 'POST') {
      return ok({
        ok: true,
        delivery: { id: `del-${Date.now().toString(36)}`, status: 200, latencyMs: 142, ok: true },
      } as T);
    }
    const whItemMatch = /^\/local\/webhooks\/([^/]+)$/.exec(pathname);
    if (whItemMatch) {
      const wid = decodeURIComponent(whItemMatch[1]!);
      if (method === 'DELETE') {
        this.dataset.webhooks = this.dataset.webhooks.filter((w) => w.id !== wid);
        return ok({ ok: true } as T);
      }
      if (method === 'PATCH' || method === 'PUT') {
        const hit = this.dataset.webhooks.find((w) => w.id === wid);
        if (!hit) throw new TransportError('Webhook not found', 404);
        Object.assign(hit, opts.body ?? {});
        return ok({ ok: true, id: wid, webhook: clone(hit) } as T);
      }
    }
    if (pathname.startsWith('/local/webhooks')) return ok({ ok: true, webhooks: clone(this.dataset.webhooks), items: clone(this.dataset.webhooks) } as T);
    if (pathname === '/local/proactive/settings') {
      return ok({
        ok: true,
        enabled: true,
        isEnabled: true,
        intervalMinutes: 60,
        quietHoursEnabled: true,
        quietHoursStart: '23:00',
        quietHoursEnd: '08:00',
        allowCheckIns: true,
        allowSummaries: true,
        allowFollowUps: true,
        maxPerDay: 6,
      } as T);
    }
    if (pathname === '/local/proactive/history') {
      const now = Date.now();
      const isEn = this.lang === 'en';
      return ok({
        ok: true,
        items: [
          {
            id: 'pro-1',
            agentId: 'nova',
            agentName: 'Nova',
            kind: 'summary',
            title: isEn ? 'Morning Workspace Brief' : '早间工作空间简报',
            body: isEn
              ? 'Yesterday: 342 model calls, 78% cache hit rate, 0 failed runs.'
              : '昨日总调用 342 次，缓存命中率 78%，零异常任务。',
            createdAtMs: now - 3 * 3_600_000,
          },
          {
            id: 'pro-2',
            agentId: 'atlas',
            agentName: 'Atlas',
            kind: 'check-in',
            title: isEn ? 'boxd Sandbox Health Check' : 'boxd 云电脑健康提醒',
            body: isEn
              ? 'Disk usage is healthy (17%), Tailcat P2P tunnel latency 18ms.'
              : '沙箱磁盘占用 17% 运行健康，Tailcat P2P 隧道延迟 18ms。',
            createdAtMs: now - 9 * 3_600_000,
          },
          {
            id: 'pro-3',
            agentId: 'echo',
            agentName: 'Echo',
            kind: 'follow-up',
            title: isEn ? 'Follow-up on Route Optimization' : '模型路由优化跟进',
            body: isEn
              ? 'Gemini 3.1 Pro averaged 360ms TTFT — keep as primary coding route?'
              : 'Gemini 3.1 Pro 平均首字延迟 360ms，建议继续保留为编码主路由。',
            createdAtMs: now - 26 * 3_600_000,
          },
        ],
        history: [],
      } as T);
    }
    if (pathname.startsWith('/local/proactive')) return ok({ ok: true, enabled: true, history: [], items: [] } as T);
    if (pathname.startsWith('/local/migrate')) return ok({ ok: true, packages: [] } as T);

    // Safe fallback for any minor unenumerated endpoint
    return ok({ ok: true } as T);
  }
}
