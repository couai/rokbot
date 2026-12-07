#!/usr/bin/env node
/**
 * Generates the static English page `site/en/index.html` from `site/index.html`.
 * Uses a balanced <span> tag depth scanner so nested spans inside <span lang="zh">
 * (such as <span class="grad-text">) are removed cleanly without corrupting HTML.
 *
 * Usage:
 *   node scripts/site/generate-en.mjs          # write site/en/index.html
 *   node scripts/site/generate-en.mjs --check  # exit non-zero if out of sync
 */
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const srcPath = resolve(root, 'site/index.html');
const outPath = resolve(root, 'site/en/index.html');
const srcChangelogPath = resolve(root, 'site/changelog/index.html');
const outChangelogPath = resolve(root, 'site/en/changelog/index.html');

const SITE_URL = 'https://rokbot.cosfoc.com';

const EN_TITLE = 'RokBot · Self-Hosted AI Bot Team, Linux Cloud Desktop & 6 Native Clients';
const EN_DESC = 'RokBot is a self-hosted private AI Bot team on your own server: Docker Host and Linux execution desktop (box) with live VNC takeover, bring-your-own OpenAI / Anthropic-compatible models with 7 per-scenario routes and up to 8 fallbacks, streaming sentence-chunked voice calls, task progress capsule and proactive check-ins, multi-user isolation, built-in Tailcat networking, zero telemetry, and native clients for macOS, Windows, Linux, Android, iOS, and Web.';
const EN_KEYWORDS = 'RokBot, self-hosted AI assistant, private AI Bot, Bot Host, Docker cloud desktop, noVNC, OpenAI, Anthropic, per-scenario model routing, Tailcat, Android, iOS, macOS, Windows, Linux';
const EN_CHANGELOG_TITLE = 'Changelog · RokBot';
const EN_CHANGELOG_DESC = 'Chronological changelog and interactive highlights for RokBot Host and all 6 clients, covering v2026.12.07 (1.7.5, experimental plugin host, CUA Driver & in-chat coding drawer), v2026.12.06, v2026.12.05, v2026.12.03, v2026.12.01, and v2026.11.27.';
const EN_CHANGELOG_KEYWORDS = 'RokBot Changelog, RokBot Release Notes, 1.7.5, 1.27.0-rokbot.12, Experimental Plugins, CUA Driver, Orca Workbench';

const ALT_MAP = new Map([
  ['RokBot 桌面客户端与 Bot 实时 VNC 云电脑画面', 'RokBot Desktop client with Bot live VNC cloud desktop view'],
  ['RokBot Android 原生客户端四组会话列表', 'RokBot Android native client four-group chat list'],
  ['Android 新建群组：顶部 To 收件人栏已选择 3 个 Bot', 'Android New Group: 3 Bots selected in the top To bar'],
  ['Android 新建群组深色界面', 'Android New Group dark mode UI'],
  ['管理页场景模型下拉菜单（浅色）', 'Admin Console scenario model picker (light theme)'],
  ['管理页场景模型下拉菜单（深色）', 'Admin Console scenario model picker (dark theme)'],
  ['Android 模型档案底部选择面板（浅色）', 'Android model profile bottom-sheet picker (light theme)'],
  ['Android 模型档案底部选择面板（深色）', 'Android model profile bottom-sheet picker (dark theme)'],
  ['桌面端对话与 Bot 共享云电脑实时画面', 'Desktop chat alongside Bot live VNC Linux cloud desktop'],
  ['Android 原生会话列表分组', 'Android native grouped conversation list'],
  ['Android 对话中的原生选项问题卡片', 'Android native multiple-choice question card in chat'],
  ['管理页对话模型、服务商与备用链配置', 'Admin Console chat models, providers and fallback chain settings'],
  ['管理页图片与视频服务商配置', 'Admin Console image and video generation provider settings'],
  ['管理页语音识别与语音通话配置', 'Admin Console speech recognition and live voice call settings'],
  ['管理页概览与按小时 Token 用量图表', 'Admin Console overview and hourly token usage chart'],
  ['Android 客户端用量统计页面', 'Android client token usage ledger'],
  ['Android 连接 Host 页面：Tailcat、局域网扫描与 6 位配对码', 'Android Connect Host page: Tailcat, LAN scan and 6-digit pairing code'],
  ['Android 连接与诊断页面', 'Android connection log and diagnostics page'],
  ['Android 原生会话列表：待处理、进行中、未读、已读四组', 'Android native conversation list grouped by Needs attention, In progress, Unread, and Read'],
  ['Android 新建群组页面，顶部 To 收件人栏', 'Android New Group screen with top To recipient bar'],
  ['Android 场景模型的底部选择面板', 'Android scenario model bottom-sheet picker'],
  ['Android 对话中的原生操作审批卡片', 'Android native action approval card in chat'],
  ['Android 对话中的选项问题卡片', 'Android multiple-choice question card in chat'],
  ['Android 对话中生成的 16:9 海边日落图片', 'Generated 16:9 sunset poster attachment in Android chat'],
  ['Android Bot 详情页：例行任务、资料库与电脑', 'Android Bot details page: routines, library and cloud desktop'],
  ['Android 用量统计页：按小时 Token 与缓存命中率', 'Android usage statistics: hourly tokens and cache hit rate'],
  ['Android 模型设置页：服务商与模型档案', 'Android model settings: providers and model profiles'],
  ['Android 设置页：用量、时区、Bot 电脑与通知', 'Android settings: usage, timezone, Bot computer and notifications'],
  ['Android 连接 Host 页面：局域网扫描与 6 位配对码', 'Android Connect Host page: LAN scan and 6-digit pairing code'],
  ['Android 系统分享面板发送到指定 Bot', 'Android native system share sheet sending to a Bot'],
  ['Android 关于与更新页面', 'Android About and self-hosted delta update page'],
  ['Android 对话顶部 Muse 风格任务进度胶囊与语音通话入口', 'Android header Muse-style task progress capsule and voice-call entry'],
  ['Android 主动互动设置、静默时段与单 Bot 人格规则', 'Android proactive settings, quiet hours, and per-Bot persona rules'],
  ['Android 7 个场景模型路由配置页面', 'Android 7 per-scenario model routes settings page'],
  ['网页版对话顶部 Muse 风格任务进度胶囊与实时活动摘要', 'Web header Muse-style task progress capsule and live activity summary'],
  ['网页版通话栏齿轮实时切换当前 Bot 音色与语速', 'Web call-bar gear switching per-Bot voice and speaking speed live'],
  ['网页版主动互动设置、免打扰时段与历史记录', 'Web proactive settings, quiet hours, and check-in history'],
  ['桌面端 1.7.0 Bot 详情、任务进度与主动互动入口', 'Desktop 1.7.0 Bot details with task progress and proactive entries'],
  ['网页版输入框上方的常用语与 AI 生成建议', 'Web client quick phrases and AI-generated suggestions above the composer'],
  ['设置中的输入建议开关与常用语编辑', 'Settings for suggestion switches and custom quick phrases'],
  ['RokBot 桌面端会话分组与运维助手巡检表格', 'RokBot Desktop grouped sidebar and structured ops inspection table'],
  ['RokBot 桌面端与 Bot 共享云电脑实时 VNC', 'RokBot Desktop live VNC cloud desktop view'],
  ['Host 管理页概览与运行状态', 'Host Admin Console overview and runtime status'],
  ['Host 管理页对话模型与档案', 'Host Admin Console chat models and profiles'],
  ['Host 管理页图片与视频生成配置', 'Host Admin Console image and video generation settings'],
  ['Host 管理页语音识别与语音通话配置', 'Host Admin Console speech recognition and voice call settings'],
  ['Host 管理页用户列表及每用户 Box 状态（浅色）', 'Host Admin Console user list and per-user Box status (light theme)'],
  ['Host 管理页用户列表及每用户 Box 状态（深色）', 'Host Admin Console user list and per-user Box status (dark theme)'],
  ['Host 管理页 Box 三档分配模式弹窗（浅色）', 'Host Admin Console three-tier Box allocation dialog (light theme)'],
  ['Host 管理页 Box 三档分配模式弹窗（深色）', 'Host Admin Console three-tier Box allocation dialog (dark theme)'],
  ['Host 管理页单用户 Box 配额与运行状态（浅色）', 'Host Admin Console per-user Box quota and running state (light theme)'],
  ['Host 管理页单用户 Box 配额与运行状态（深色）', 'Host Admin Console per-user Box quota and running state (dark theme)'],
  ['Host 管理页执行环境 Instabox 一键接入与多 Box 列表（浅色）', 'Host Admin Console execution environment Instabox onboarding and multi-Box list (light theme)'],
  ['Host 管理页执行环境 Instabox 一键接入与多 Box 列表（深色）', 'Host Admin Console execution environment Instabox onboarding and multi-Box list (dark theme)'],
  ['Host 管理页远程访问外部 Tailcat 节点（浅色）', 'Host Admin Console external native Tailcat node in Remote Access (light theme)'],
  ['Host 管理页远程访问外部 Tailcat 节点（深色）', 'Host Admin Console external native Tailcat node in Remote Access (dark theme)'],
  ['RokBot 产品宣传片动态预览', 'RokBot product walkthrough animated preview'],
  ['移动端深色聊天页内编码浮动抽屉', 'Mobile dark in-chat floating coding drawer'],
  ['移动端浅色聊天页内编码浮动抽屉 Diff 视图', 'Mobile light in-chat floating coding drawer Diff view'],
  ['聊天页内嵌 Orca 编码会话卡片（实验性质）', 'In-chat Orca coding session card (Experimental)'],
  ['桌面端聊天页内浮动编码抽屉（浅色）', 'Desktop in-chat floating coding drawer (light theme)'],
  ['桌面端聊天页内浮动编码抽屉（深色）', 'Desktop in-chat floating coding drawer (dark theme)'],
  ['页内编码抽屉 Diff 审阅与提交操作', 'In-chat coding drawer Diff review and commit actions'],
  ['独立 Orca 编码工作台（浅色，实验性质）', 'Standalone Orca coding workbench (light theme, Experimental)'],
  ['独立 Orca 编码工作台（深色，实验性质）', 'Standalone Orca coding workbench (dark theme, Experimental)'],
]);

const ATTR_MAP = new Map([
  ['aria-label="主导航 Main navigation"', 'aria-label="Main navigation"'],
  ['aria-label="外观 Appearance"', 'aria-label="Appearance"'],
  ['title="跟随系统 · System"', 'title="System"'],
  ['title="浅色 · Light"', 'title="Light"'],
  ['title="深色 · Dark"', 'title="Dark"'],
  ['aria-label="打开导航菜单 Menu"', 'aria-label="Open navigation menu"'],
  ['aria-label="开始之前 Before you start"', 'aria-label="Before you start"'],
  ['aria-label="复制命令 Copy"', 'aria-label="Copy command"'],
  ['aria-label="部署命令 Deploy commands"', 'aria-label="Deploy commands"'],
  ['aria-label="后台 5 组 24 页导航预览"', 'aria-label="5-group 24-page admin navigation preview"'],
  ['aria-label="后台分组"', 'aria-label="Admin groups"'],
  ['aria-label="多 Box 路由切换演示"', 'aria-label="Multi-Box routing demo"'],
  ['aria-label="图片压缩与前缀复用对比"', 'aria-label="Image compression and prefix KV reuse comparison"'],
  ['aria-label="上下文模式"', 'aria-label="Context mode"'],
  ['aria-label="容器提示与客户端修复"', 'aria-label="Container hint and client fixes"'],
  ['aria-label="自动放行规则模式演示"', 'aria-label="Auto-approve rule mode demo"'],
  ['aria-label="生图交付链路演示"', 'aria-label="Image delivery pipeline demo"'],
  ['aria-label="用量翻页缓存演示"', 'aria-label="Usage pagination cache demo"'],
  ['aria-label="运行诊断与配置快照切换"', 'aria-label="Runtime diagnostics and config snapshot toggle"'],
  ['aria-label="流式语音通话分句合成演示"', 'aria-label="Streaming sentence-chunked voice call synthesis demo"'],
  ['aria-label="任务进度胶囊与主动互动状态演示"', 'aria-label="Task progress capsule and proactive check-in state demo"'],
  ['aria-label="1.7.0 各端升级要点切换"', 'aria-label="1.7.0 client platform highlights toggle"'],
  ['aria-label="按用户权限与模型策略演示"', 'aria-label="Per-user permissions and model policy demo"'],
  ['aria-label="交互演示 Demos"', 'aria-label="Interactive demos"'],
  ['placeholder="点击「接管操作」后可在此输入命令..."', 'placeholder="Click Take over to run commands here..."'],
  ['aria-label="向左滚动 Scroll left"', 'aria-label="Scroll left"'],
  ['aria-label="向右滚动 Scroll right"', 'aria-label="Scroll right"'],
  ['aria-label="播放 93 秒产品宣传片 Play 93s product video"', 'aria-label="Play 93s product walkthrough video"'],
  ['aria-label="客户端平台 Client platforms"', 'aria-label="Client platforms"'],
  ['aria-label="多端会话接力 Multi-device session relay"', 'aria-label="Multi-device session relay"'],
  ['aria-label="自有 Host 本地状态 Self-hosted Host state"', 'aria-label="Self-hosted Host state"'],
  ['aria-label="补丁命令平台 Patch platforms"', 'aria-label="Patch platforms"'],
  ['aria-label="复制 Copy"', 'aria-label="Copy"'],
  ['aria-label="服务器配置与资源实测 Server sizing"', 'aria-label="Server sizing and measured footprint"'],
  ['aria-label="页脚 Footer"', 'aria-label="Footer"'],
  ['aria-label="截图预览 Screenshot preview"', 'aria-label="Screenshot preview"'],
  ['aria-label="关闭 Close"', 'aria-label="Close"'],
  ['aria-label="上一张 Previous"', 'aria-label="Previous"'],
  ['aria-label="下一张 Next"', 'aria-label="Next"'],
  ['aria-label="聊天页内编码浮动抽屉动态演示"', 'aria-label="In-chat floating coding drawer interactive demo"'],
  ['aria-label="收起抽屉"', 'aria-label="Collapse drawer"'],
  ['aria-label="插件宿主与 CUA 驱动模式切换"', 'aria-label="Plugin host and CUA Driver mode toggle"'],
  ['aria-label="任务同步与群聊续跑演示"', 'aria-label="Task sync and group relay demo"'],
  ['aria-label="1.7.5 图片护栏与稳定性切换"', 'aria-label="1.7.5 image guardrail and stability toggle"'],
  ['aria-label="页内编码会话抽屉演示"', 'aria-label="In-chat coding session drawer demo"'],
  ['aria-label="关闭抽屉"', 'aria-label="Close drawer"'],
  ['aria-label="编码抽屉子页"', 'aria-label="Coding drawer tabs"'],
  ['aria-label="切换引擎"', 'aria-label="Switch engine"'],
  ['aria-label="添加行级批注"', 'aria-label="Add inline review comment"'],
  ['aria-label="版本时间线跳转 Release timeline"', 'aria-label="Release timeline"'],
]);

function buildEnglishJsonLd() {
  return {
    '@context': 'https://schema.org',
    '@graph': [
      {
        '@type': 'WebSite',
        '@id': `${SITE_URL}/#website`,
        url: `${SITE_URL}/`,
        name: 'RokBot',
        description: 'Self-hosted AI Bot team, Docker Host, shared Linux cloud desktop, and six native client platforms',
        inLanguage: ['zh-CN', 'en'],
      },
      {
        '@type': 'Organization',
        '@id': `${SITE_URL}/#organization`,
        name: 'RokBot',
        url: `${SITE_URL}/`,
        logo: {
          '@type': 'ImageObject',
          url: `${SITE_URL}/img/icon.png`,
          width: 512,
          height: 512,
        },
        sameAs: [
          'https://github.com/hongfaqiu/rokbot',
          'https://www.npmjs.com/package/rokbot',
        ],
      },
      {
        '@type': 'WebPage',
        '@id': `${SITE_URL}/en/#webpage`,
        url: `${SITE_URL}/en/`,
        name: EN_TITLE,
        description: EN_DESC,
        isPartOf: { '@id': `${SITE_URL}/#website` },
        about: { '@id': `${SITE_URL}/#software` },
        primaryImageOfPage: {
          '@type': 'ImageObject',
          url: `${SITE_URL}/og.png`,
          width: 1200,
          height: 630,
        },
        inLanguage: 'en',
        datePublished: '2026-11-27',
        dateModified: '2026-12-07',
      },
      {
        '@type': 'SoftwareApplication',
        '@id': `${SITE_URL}/#software`,
        name: 'RokBot',
        applicationCategory: 'DeveloperApplication',
        applicationSubCategory: 'Self-Hosted AI Assistant',
        operatingSystem: 'Linux (Docker amd64/arm64), macOS, Windows, Linux Desktop, Android, iOS, Web',
        softwareVersion: '1.7.5 / Android 1.27.0-rokbot.12',
        softwareRequirements: 'Docker Engine 26.0+, Docker Compose v2.26+, Python 3.9+, Node.js 22.12+ (20+ for CLI)',
        memoryRequirements: '4 GB RAM minimum, 8 GB RAM recommended',
        storageRequirements: '20 GB free disk minimum, 40 GB recommended',
        url: `${SITE_URL}/en/`,
        image: `${SITE_URL}/og.png`,
        screenshot: [
          `${SITE_URL}/img/desktop-live-vnc.webp`,
          `${SITE_URL}/img/coding-drawer-dark.webp`,
          `${SITE_URL}/img/android-bot-list.webp`,
          `${SITE_URL}/img/admin-overview.webp`,
        ],
        codeRepository: 'https://github.com/hongfaqiu/rokbot',
        license: 'https://github.com/hongfaqiu/rokbot/blob/main/LICENSE',
        releaseNotes: 'https://github.com/hongfaqiu/rokbot/blob/main/docs/releases/2026-12-07.md',
        publisher: { '@id': `${SITE_URL}/#organization` },
        offers: {
          '@type': 'Offer',
          price: '0',
          priceCurrency: 'USD',
          availability: 'https://schema.org/InStock',
        },
        featureList: [
          'Docker Bot Host and isolated Linux execution cloud desktop (box) with live noVNC takeover',
          'Full support for OpenAI Chat Completions, OpenAI Responses, and Anthropic Messages APIs',
          '7 per-scenario model routes (incl. proactive check-ins) with up to 8 pre-stream fallback models',
          'Experimental desktop plugin host with CUA GUI Driver and Local Coding Agents (Codex / Claude Code / Antigravity, Worktree isolation, Orca workbench & in-chat floating drawer)',
          'Sentence-chunked streaming TTS voice calls, responsive barge-in, ASR tag cleanup, and click-to-replay',
          'Muse-style task progress capsule, humanized shell activity, and persona-adaptive proactive check-ins',
          'Multi-Box registry, per-Bot execution routing, and No-Box local execution mode',
          'Native clients for macOS, Windows, Linux, Android, iOS, and Web with real-time handoff',
          'Multi-user isolation with per-user policies, 3-tier Box quotas, built-in Tailcat networking, and zero telemetry',
        ],
        description: EN_DESC,
      },
      {
        '@type': 'VideoObject',
        '@id': `${SITE_URL}/en/#promo-video`,
        name: 'RokBot 93-second product walkthrough',
        description: 'Covers 7-scene model routing, streaming voice calls with barge-in and replay, Muse-style task capsule and proactive check-ins, Instabox cloud desktop, multi-user isolation, multi-Bot group chat, local Canvas, 1.7.1 6-platform handoff, and 5-group admin console (Chinese narration with ZH/EN subtitles).',
        thumbnailUrl: `${SITE_URL}/img/video-poster.webp`,
        contentUrl: `${SITE_URL}/media/rokbot-promo.mp4`,
        uploadDate: '2026-12-05',
        duration: 'PT1M33S',
        inLanguage: 'en',
      },
      {
        '@type': 'HowTo',
        '@id': `${SITE_URL}/en/#quickstart-howto`,
        name: 'Deploy self-hosted RokBot Host and Web client in 3 steps',
        description: 'Use host/deploy.py to launch the Docker Host and Linux execution desktop, configure admin credentials and a model provider, and upload the web client bundle.',
        totalTime: 'PT15M',
        supply: [
          { '@type': 'HowToSupply', name: 'Linux (amd64) or macOS server (4C8G recommended)' },
          { '@type': 'HowToSupply', name: 'OpenAI- or Anthropic-compatible model API key' },
        ],
        tool: [
          { '@type': 'HowToTool', name: 'Docker Engine 26.0+ & Compose v2.26+' },
          { '@type': 'HowToTool', name: 'git, Python 3.9+, Node.js 22.12+' },
        ],
        step: [
          {
            '@type': 'HowToStep',
            position: 1,
            name: 'Deploy the Host & box',
            text: 'Clone the repository and run python3 deploy.py doctor, init, up, and setup-key to verify the environment, write config, build and start containers, and print the setup key.',
            url: `${SITE_URL}/en/#quickstart`,
          },
          {
            '@type': 'HowToStep',
            position: 2,
            name: 'Set the admin & add a model',
            text: 'Open http://127.0.0.1:18080/admin, enter the setup key, set a 12-128 character admin password, then add an OpenAI Chat, OpenAI Responses, or Anthropic provider under Models & clients -> Models.',
            url: `${SITE_URL}/en/#quickstart`,
          },
          {
            '@type': 'HowToStep',
            position: 3,
            name: 'Open the web client & chat',
            text: 'From the repo root run node web/patchers/patch.mjs --upload http://127.0.0.1:18080, then open Web client in Admin and click Open in this browser to create a Bot and chat.',
            url: `${SITE_URL}/en/#quickstart`,
          },
        ],
      },
      {
        '@type': 'FAQPage',
        '@id': `${SITE_URL}/en/#faq`,
        mainEntity: [
          {
            '@type': 'Question',
            name: 'What is RokBot, and how does it differ from official Grok Bot, ProkBot, and prokbot-plus?',
            acceptedAnswer: {
              '@type': 'Answer',
              text: 'RokBot is a self-hosted private AI Bot team derived from ProkBot and prokbot-plus. Compared with official cloud-only clients, RokBot keeps all chats, files, and API keys on your own server with zero telemetry; compared with ProkBot and prokbot-plus, it adds Linux desktop and native Android support across 6 platforms (Desktop & Web 1.7.1, Android 1.27), 7 per-scenario model routes (incl. proactive) with up to 8 fallbacks, streaming sentence-chunked TTS voice calls (with barge-in and click-to-replay), Muse-style task progress capsule, multi-Box per-Bot routing, multi-user isolation with per-user policies, inline Tab completion, local Canvas, and a 5-group 24-page admin console.',
            },
          },
          {
            '@type': 'Question',
            name: 'Which LLM providers and API protocols does RokBot support?',
            acceptedAnswer: {
              '@type': 'Answer',
              text: 'RokBot supports OpenAI Chat Completions, OpenAI Responses, and Anthropic Messages APIs, so you can connect Claude, GPT, DeepSeek, or any compatible local or hosted endpoint (with force model reload). Image and video generation support OpenAI-compatible APIs, WaveSpeed, and custom HTTP JSON, while voice supports Fish Audio, OpenAI-compatible STT, local Mac models, sentence-chunked streaming TTS, and mic AGC.',
            },
          },
          {
            '@type': 'Question',
            name: 'What server specs does RokBot require, and does it support multi-user isolation?',
            acceptedAnswer: {
              '@type': 'Answer',
              text: 'Minimum is 2 cores, 4 GB RAM, and 20 GB free disk; 4 cores, 8 GB RAM, and 40 GB free disk are recommended (measured Host peak ~0.9 GB RAM, Box ~1.7 GB RAM, combined images ~13 GB). Multi-user mode isolates each member’s Bots, memories, chats, and devices, with per-user permissions, model bindings, and shared, per-user, and advanced Box allocation tiers.',
            },
          },
          {
            '@type': 'Question',
            name: 'How do I connect remotely without a public IP?',
            acceptedAnswer: {
              '@type': 'Answer',
              text: 'Enable built-in Tailcat encrypted networking under Remote access (no Tailscale account required), or use Tailscale, VPN, or an HTTPS reverse proxy. Never expose the admin port directly to the public internet; see SECURITY.md.',
            },
          },
          {
            '@type': 'Question',
            name: 'Where are API keys stored?',
            acceptedAnswer: {
              '@type': 'Answer',
              text: 'All keys are stored write-only inside your Host volume at /data/model.env. Neither the admin API nor any client can read plaintext keys back.',
            },
          },
          {
            '@type': 'Question',
            name: 'Can I deploy on an ARM server?',
            acceptedAnswer: {
              '@type': 'Answer',
              text: 'Yes. Host supports both linux/amd64 and linux/arm64. The box desktop image is linux/amd64 (runs via binfmt/QEMU or Rosetta, or deploy box on a separate x86 node).',
            },
          },
          {
            '@type': 'Question',
            name: 'Is there a file size limit?',
            acceptedAnswer: {
              '@type': 'Answer',
              text: 'Not by default. Copies between your computer and the Bot workspace stream in chunks; set ROKBOT_MAX_TRANSFER_BYTES on the Host to impose a cap.',
            },
          },
          {
            '@type': 'Question',
            name: 'Will an Android upgrade wipe my data?',
            acceptedAnswer: {
              '@type': 'Answer',
              text: 'No. Release builds share the RokBot signing certificate, so the current 1.27.0-rokbot.8 installs over the previous version; mismatched builds are rejected at build time.',
            },
          },
          {
            '@type': 'Question',
            name: 'Do I have to approve every card myself?',
            acceptedAnswer: {
              '@type': 'Answer',
              text: 'No. Auto-review can settle cards by rule — matching surface, tool kind, decision and target — in off, log-only or apply mode, and every automatic settlement goes into an audit log. “Always allow” covers one exact action on one Bot and lapses after 24 hours.',
            },
          },
          {
            '@type': 'Question',
            name: 'How do I back up and restore data?',
            acceptedAnswer: {
              '@type': 'Answer',
              text: 'All state lives in host-data, box-home, and box-workspace Docker volumes. Run python3 host/deploy.py backup to archive them, and avoid docker compose down -v.',
            },
          },
        ],
      },
    ],
  };
}

/**
 * Removes every `<span lang="zh">...</span>` element using a balanced `<span>`
 * depth scanner so nested `<span>` elements inside it are removed cleanly.
 */
function stripLangZhSpans(html) {
  const openTarget = '<span lang="zh">';
  let out = '';
  let i = 0;

  while (i < html.length) {
    const start = html.indexOf(openTarget, i);
    if (start === -1) {
      out += html.slice(i);
      break;
    }
    out += html.slice(i, start);

    let depth = 1;
    let pos = start + openTarget.length;
    while (pos < html.length && depth > 0) {
      const nextOpen = html.indexOf('<span', pos);
      const nextClose = html.indexOf('</span>', pos);
      if (nextClose === -1) {
        throw new Error(`Unclosed <span lang="zh"> starting near index ${start}`);
      }
      if (nextOpen !== -1 && nextOpen < nextClose) {
        depth += 1;
        pos = nextOpen + 5;
      } else {
        depth -= 1;
        pos = nextClose + 7;
      }
    }
    if (depth !== 0) {
      throw new Error(`Failed to balance <span lang="zh"> at index ${start}`);
    }
    i = pos;
  }

  return out;
}

function applyCommonEnglishTransforms(html) {
  // Localize static anchor hrefs carrying data-href-en
  html = html.replace(
    /(<a\b[^>]*?)\shref="([^"]*)"([^>]*?\sdata-href-en="([^"]*)"[^>]*>)/g,
    '$1 href="$4"$3',
  );

  // Footer language switch link points back to Chinese route
  html = html.replace(
    '<a href="/en/" data-lang-link="en">English</a>',
    '<a href="/" data-lang-link="zh">简体中文</a>',
  );
  html = html.replace(
    '<a href="/en/changelog/" data-lang-link="en">English</a>',
    '<a href="/changelog/" data-lang-link="zh">简体中文</a>',
  );

  // Localize image alt attributes and interactive widget aria/placeholder/title attributes
  for (const [zhAlt, enAlt] of ALT_MAP.entries()) {
    html = html.replaceAll(`alt="${zhAlt}"`, `alt="${enAlt}"`);
  }
  for (const [zhAttr, enAttr] of ATTR_MAP.entries()) {
    html = html.replaceAll(zhAttr, enAttr);
  }

  // Initial UI strings controlled by demos.js (before hydration)
  html = html.replace(
    '<span id="demoToggleTxt">暂停演示</span>',
    '<span id="demoToggleTxt">Pause demo</span>',
  );
  html = html.replace(
    '<span class="vnc-status-badge" id="vncModeBadge"><i></i><span>Bot 自主操作中</span></span>',
    '<span class="vnc-status-badge" id="vncModeBadge"><i></i><span>Bot operating autonomously</span></span>',
  );
  html = html.replace(
    '<button class="sim-btn is-amber" id="vncTakeBtn" type="button">接管操作</button>',
    '<button class="sim-btn is-amber" id="vncTakeBtn" type="button">Take over</button>',
  );
  html = html.replace(
    '<strong id="androidPreviewName">代码审查</strong>',
    '<strong id="androidPreviewName">Code Review</strong>',
  );
  html = html.replace(
    '<span class="sim-group-tag g-pending" id="androidPreviewGroup">待处理</span>',
    '<span class="sim-group-tag g-pending" id="androidPreviewGroup">Needs attention</span>',
  );
  html = html.replaceAll('<span class="chain-status">就绪</span>', '<span class="chain-status">Ready</span>');
  html = html.replaceAll('<span class="cron-pill">等待</span>', '<span class="cron-pill">Pending</span>');

  return html;
}

export function transformToEnglish(srcHtml) {
  let html = stripLangZhSpans(srcHtml);

  // 1. Root attributes
  html = html.replace(
    '<html lang="zh-CN" data-lang="zh">',
    '<html lang="en" data-lang="en" data-page="en">',
  );

  // 2. Head metadata
  html = html.replace(/<title>[\s\S]*?<\/title>/, `<title>${EN_TITLE}</title>`);
  html = html.replace(
    /<meta name="description" content="[^"]*">/,
    `<meta name="description" content="${EN_DESC}">`,
  );
  html = html.replace(
    /<meta name="keywords" content="[^"]*">/,
    `<meta name="keywords" content="${EN_KEYWORDS}">`,
  );
  html = html.replace(
    /<link rel="canonical" href="[^"]*">/,
    `<link rel="canonical" href="${SITE_URL}/en/">`,
  );
  html = html.replace(
    /<meta property="og:title" content="[^"]*">/,
    `<meta property="og:title" content="RokBot · Your Bot team. On hardware you own.">`,
  );
  html = html.replace(
    /<meta property="og:description" content="[^"]*">/,
    `<meta property="og:description" content="${EN_DESC}">`,
  );
  html = html.replace(
    /<meta property="og:image:alt" content="[^"]*">/,
    `<meta property="og:image:alt" content="RokBot: self-hosted Bot Host, Linux cloud desktop and native clients">`,
  );
  html = html.replace(
    /<meta property="og:url" content="[^"]*">/,
    `<meta property="og:url" content="${SITE_URL}/en/">`,
  );
  html = html.replace(
    /<meta property="og:locale" content="zh_CN">/,
    `<meta property="og:locale" content="en_US">`,
  );
  html = html.replace(
    /<meta property="og:locale:alternate" content="en_US">/,
    `<meta property="og:locale:alternate" content="zh_CN">`,
  );
  html = html.replace(
    /<meta name="twitter:title" content="[^"]*">/,
    `<meta name="twitter:title" content="${EN_TITLE}">`,
  );
  html = html.replace(
    /<meta name="twitter:description" content="[^"]*">/,
    `<meta name="twitter:description" content="${EN_DESC}">`,
  );
  html = html.replace(
    /<meta name="twitter:image:alt" content="[^"]*">/,
    `<meta name="twitter:image:alt" content="RokBot: self-hosted Bot Host and six native clients">`,
  );

  // 3. Replace JSON-LD @graph
  const ldJson = JSON.stringify(buildEnglishJsonLd(), null, 2);
  html = html.replace(
    /<script type="application\/ld\+json">[\s\S]*?<\/script>/,
    `<script type="application/ld+json">${ldJson}</script>`,
  );

  return applyCommonEnglishTransforms(html);
}

export function transformChangelogToEnglish(srcHtml) {
  let html = stripLangZhSpans(srcHtml);

  html = html.replace(
    '<html lang="zh-CN" data-lang="zh" data-page="changelog">',
    '<html lang="en" data-lang="en" data-page="en-changelog">',
  );
  html = html.replace(/<title>[\s\S]*?<\/title>/, `<title>${EN_CHANGELOG_TITLE}</title>`);
  html = html.replace(
    /<meta name="description" content="[^"]*">/,
    `<meta name="description" content="${EN_CHANGELOG_DESC}">`,
  );
  html = html.replace(
    /<meta name="keywords" content="[^"]*">/,
    `<meta name="keywords" content="${EN_CHANGELOG_KEYWORDS}">`,
  );
  html = html.replace(
    /<link rel="canonical" href="[^"]*">/,
    `<link rel="canonical" href="${SITE_URL}/en/changelog/">`,
  );
  html = html.replace(
    /<meta property="og:title" content="[^"]*">/,
    `<meta property="og:title" content="${EN_CHANGELOG_TITLE}">`,
  );
  html = html.replace(
    /<meta property="og:description" content="[^"]*">/,
    `<meta property="og:description" content="${EN_CHANGELOG_DESC}">`,
  );
  html = html.replace(
    /<meta property="og:url" content="[^"]*">/,
    `<meta property="og:url" content="${SITE_URL}/en/changelog/">`,
  );
  html = html.replace(
    /<meta property="og:locale" content="zh_CN">/,
    `<meta property="og:locale" content="en_US">`,
  );
  html = html.replace(
    /<meta property="og:locale:alternate" content="en_US">/,
    `<meta property="og:locale:alternate" content="zh_CN">`,
  );
  html = html.replace(
    /<meta name="twitter:title" content="[^"]*">/,
    `<meta name="twitter:title" content="${EN_CHANGELOG_TITLE}">`,
  );
  html = html.replace(
    /<meta name="twitter:description" content="[^"]*">/,
    `<meta name="twitter:description" content="${EN_CHANGELOG_DESC}">`,
  );

  const changelogLd = JSON.stringify({
    '@context': 'https://schema.org',
    '@type': 'CollectionPage',
    url: `${SITE_URL}/en/changelog/`,
    name: EN_CHANGELOG_TITLE,
    description: EN_CHANGELOG_DESC,
    inLanguage: 'en',
    datePublished: '2026-11-27',
    dateModified: '2026-12-07',
    isPartOf: { '@id': `${SITE_URL}/#website` },
  }, null, 2);
  html = html.replace(
    /<script type="application\/ld\+json">[\s\S]*?<\/script>/,
    `<script type="application/ld+json">${changelogLd}</script>`,
  );

  return applyCommonEnglishTransforms(html);
}

async function syncTarget(inFile, outFile, transformFn, checkMode, label) {
  const srcHtml = await readFile(inFile, 'utf8');
  const generated = transformFn(srcHtml);
  if (checkMode) {
    let existing = '';
    try {
      existing = await readFile(outFile, 'utf8');
    } catch {
      console.error(`${label} does not exist. Run: node scripts/site/generate-en.mjs`);
      process.exitCode = 1;
      return;
    }
    if (existing !== generated) {
      console.error(`${label} is out of sync. Run: node scripts/site/generate-en.mjs`);
      process.exitCode = 1;
      return;
    }
    console.log(`${label} is up to date.`);
    return;
  }
  await mkdir(dirname(outFile), { recursive: true });
  await writeFile(outFile, generated, 'utf8');
  console.log(`Generated ${label}`);
}

async function main() {
  const checkMode = process.argv.includes('--check');
  await syncTarget(srcPath, outPath, transformToEnglish, checkMode, 'site/en/index.html');
  await syncTarget(srcChangelogPath, outChangelogPath, transformChangelogToEnglish, checkMode, 'site/en/changelog/index.html');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
