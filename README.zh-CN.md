<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/screenshots/zh-CN/banner-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/screenshots/zh-CN/banner-light.png" />
    <img src="docs/assets/screenshots/zh-CN/banner-light.png" alt="RokBot — 私有化多 Bot 协作 AI 工作空间" width="100%" />
  </picture>

  <p>
    <a href="README.md">English</a> ·
    <strong>简体中文</strong> ·
    <a href="README.zh-TW.md">繁體中文</a> ·
    <a href="README.ja.md">日本語</a> ·
    <a href="README.ko.md">한국어</a>
  </p>

  <p>
    <a href="https://rokbot.cosfoc.com"><img src="https://img.shields.io/badge/Website-rokbot.cosfoc.com-0A84FF?style=flat-square" alt="官方网站" /></a>
    <a href="https://github.com/hongfaqiu/rokbot/releases/latest"><img src="https://img.shields.io/badge/Releases-完整安装包-111111?style=flat-square" alt="GitHub Releases" /></a>
    <a href="https://testflight.apple.com/join/fkxkCeAz"><img src="https://img.shields.io/badge/TestFlight-iOS%20公测-0A84FF?style=flat-square" alt="iOS TestFlight 公测" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/License-AGPL--3.0--or--later%20%2B%20No%20Claude-111111?style=flat-square" alt="License" /></a>
    <a href="LICENSE#no-claude-exclusion-rider"><img src="https://img.shields.io/badge/Rider-No%20Claude-DC2626?style=flat-square" alt="No Claude Rider" /></a>
    <img src="https://img.shields.io/badge/Platforms-Web%20%7C%20macOS%20%7C%20Windows%20%7C%20Linux%20%7C%20iOS%20%7C%20Android-0A84FF?style=flat-square" alt="Platforms" />
  </p>
</div>

<h3 align="center">把一支「长在自己服务器上的 AI 团队」装进口袋——会思考、会动手、自带云电脑、全端原生丝滑。</h3>

**RokBot** 不是又一个聊天壳子，而是一套完整自研、可私有部署的 **多 Bot 协作 AI 操作系统**。给每个 Bot 分配独立身份、持久化的 Markdown 记忆、专属大模型路由（支持 **API Key + OAuth 免重启热切 + 最多 12 级备用**）与按需选配的 Linux 沙箱云电脑——然后用打磨到 **Grok Bot 水准**的 **Web、macOS、Windows、Linux、iOS（SwiftUI）与 Android（Jetpack Compose）** 原生六端，随时随地协作、语音通话、接管屏幕、审批高危操作。

> **3 种方式立刻体验**
> - 🌐 **零安装在线演示**：[rokbot.cosfoc.com](https://rokbot.cosfoc.com) 直接体验真实桌面端与移动端工作台
> - ⚡ **一行命令全屏 TUI**：`npx rokbot`（零依赖，向导式管理部署、模型、Bot、Box 模式与 Tailcat）
> - 🐳 **Docker Compose 一键部署**：`cd box && docker compose pull && docker compose up -d`（预构建 GHCR 镜像；源码本地构建请使用 `docker compose up -d --build`）

---

## 产品演示

<div align="center">
  <table>
    <tr>
      <th align="center" colspan="2">RokBot 0.3 发布宣传片（最新主片）</th>
    </tr>
    <tr>
      <td align="center" colspan="2">
        <a href="https://rokbot.cosfoc.com/media/rokbot-intro-zh.mp4?v=0.3.0">
          <img src="docs/assets/intro-poster-zh.png" alt="点击播放 RokBot 0.3 1080p 中文发布宣传片（1:38）" width="88%" />
        </a><br />
        <a href="https://rokbot.cosfoc.com/media/rokbot-intro-zh.mp4?v=0.3.0">中文版 (1:38)</a> · <a href="https://rokbot.cosfoc.com/media/rokbot-intro.mp4?v=0.3.0">English (1:40)</a>
      </td>
    </tr>
    <tr>
      <th align="center">RokBot 0.2 宣传片（归档）</th>
      <th align="center">RokBot 0.1 基础介绍片（归档）</th>
    </tr>
    <tr>
      <td align="center" width="50%">
        <a href="https://rokbot.cosfoc.com/media/rokbot-intro-v02-zh.mp4?v=0.2.0">
          <img src="docs/assets/intro-poster-v02-zh.png" alt="点击播放 RokBot 0.2 1080p 中文产品宣传片（1:22）" width="100%" />
        </a><br />
        <a href="https://rokbot.cosfoc.com/media/rokbot-intro-v02-zh.mp4?v=0.2.0">中文版 (1:22)</a> · <a href="https://rokbot.cosfoc.com/media/rokbot-intro-v02.mp4?v=0.2.0">English (1:24)</a>
      </td>
      <td align="center" width="50%">
        <a href="https://rokbot.cosfoc.com/media/rokbot-intro-v1-zh.mp4?v=1.0">
          <img src="docs/assets/intro-poster-v1-zh.png" alt="点击播放 RokBot 0.1 1080p 中文基础介绍片（1:31）" width="100%" />
        </a><br />
        <a href="https://rokbot.cosfoc.com/media/rokbot-intro-v1-zh.mp4?v=1.0">中文版 (1:31)</a> · <a href="https://rokbot.cosfoc.com/media/rokbot-intro-v1.mp4?v=1.0">English (1:32)</a>
      </td>
    </tr>
  </table>
  <p><strong>▶ 点击任意封面播放 1080p 宣传片</strong> — 或前往 <a href="https://rokbot.cosfoc.com/#video">官网播放页观看全部三部影片</a></p>
</div>

| 桌面端工作台 | 移动端原生体验 |
| :---: | :---: |
| <img src="docs/assets/demo.webp" alt="RokBot 桌面端演示" width="540" /> | <img src="docs/assets/demo-mobile.webp" alt="RokBot 移动端演示" width="215" /> |

*实机录制：多角色 Bot（`Nova`、`Atlas`、`Pixel`、`Scout`）、交互表单卡片、代码高亮、OAuth 模型路由与统一插件市场。*

<details>
<summary>更多界面截图（桌面端、移动端、画布、用量分析与插件市场）</summary>

| 桌面端工作台 | 移动端对话 | 移动端 Bot 列表 |
| :---: | :---: | :---: |
| <img src="docs/assets/screenshots/zh-CN/desktop-chat.webp" width="380" alt="桌面端工作台（简体中文）" /> | <img src="docs/assets/screenshots/zh-CN/mobile-chat.webp" width="175" alt="移动端对话（简体中文）" /> | <img src="docs/assets/screenshots/zh-CN/mobile-workspace.webp" width="175" alt="移动端 Bot 列表（简体中文）" /> |

| 交互式画布 | 模型用量分析 | 插件市场 |
| :---: | :---: | :---: |
| <img src="docs/assets/screenshots/zh-CN/canvas-share.webp" width="260" alt="交互式画布（简体中文）" /> | <img src="docs/assets/screenshots/zh-CN/usage-analytics.webp" width="260" alt="模型用量分析（简体中文）" /> | <img src="docs/assets/screenshots/zh-CN/plugins-marketplace.webp" width="260" alt="插件市场（简体中文）" /> |

| 指点快问与搜索切 Bot | 实时看屏悬浮通话条 | 桌面快捷独立菜单 | 透明悬浮审批卡片 |
| :---: | :---: | :---: | :---: |
| <img src="docs/assets/screenshots/zh-CN/spotlight-quick-ask.png" width="220" alt="全局指点快问与可搜索 Bot 切换" /> | <img src="docs/assets/screenshots/zh-CN/callbar-live-vision.png" width="180" alt="顶部穿透语音通话悬浮条与历史记录" /> | <img src="docs/assets/screenshots/zh-CN/desktop-quick-access.png" width="220" alt="桌面快捷与悬浮窗独立一级设置菜单" /> | <img src="docs/assets/screenshots/zh-CN/floating-approval.png" width="200" alt="干净透明穿透悬浮审批卡片" /> |

</details>

---

## 为什么你会爱上 RokBot？

- **📞 主动语音来电 & 抢话不断句**：Bot 可在授权后主动打来语音电话（桌面/手机双端接听）；支持实时抢话打断并保留完整开场词，独立语音 Worker 避免后台重任务拖卡通话；搭配顶部穿透 **CallBar**、语音喊停、断线重拨、iOS 硬件回声消除与流式听写。
- **⚡ 后台 Worker 不堵塞 & 稳态任务胶囊**：通过后台 Worker（`DispatchWorkerTask` / `spawn_subagent`）执行重工具，主聊始终保持秒回；约 200ms 完成 4 路运行中插话分流（继续/改向/暂停/回答），并配备不闪烁的 **任务胶囊** 控制弹层随时查看进度。
- **🎓 边讲边画教学 & 看屏记忆**：同一次操作同时录制屏幕、语音口述与画笔圈选箭头，自动整理成可保存试跑的技能草稿；通话中的看屏记忆会记住你刚才翻看过的网页和数据。
- **🧩 智能轮换小组件 & 灵动岛实时状态**：**iOS WidgetKit** 与 **Android Glance** 提供 4×2 / 2×2 智能轮换桌面组件；后台进度与高危审批同步显示在 **iOS 灵动岛** 与 **Android 实时更新通知** 上。
- **💻 统一编码工作台 & MCP 桥接**：桌面端与手机远程统一接管编程会话（实时终端流、Diff 审查与 ACP 协议），并提供 **统一 MCP Bridge** 设置面板，一处配置多端共享工具。
- **🖱️ 后台不抢鼠标 CUA & 分机独立授权**：基于 `trycua cua-driver`（`axPress`）在后台窗口直接点击、填表与提交，不抢走鼠标指针；配套按电脑独立授权、`cua_batch` 急停卡与透明悬浮审批卡片。
- **🧠 99% KV 缓存、多线程上下文 & Memory v2**：跨轮次前缀复用约 99%、本地首字延迟约 0.3 秒；主聊与后台工作线程采用独立上下文窗口并支持按范围压缩，搭配 **Memory v2 与加密 Vault**、群聊 `@mention` 委派与 Markdown 记忆（`agents/<id>/memory/profile.md`，同步至 SQLite `memory_items` / `agent_memory` 并支持 FTS5 检索；旧版 `log/*.md` 仅在迁移时合并）。
- **🎯 指点快问、沙箱云电脑 & 共享浏览器**：桌角常驻透明穿透悬浮 Bot（`Option + Space` 框选、`Tab` 秒切 Bot）；`boxd` 隔离 Linux 桌面内置 LibreOffice 与反检测 Chromium，支持 **8 并发 Fork**、**noVNC 接管**、**共享浏览器**登录态同步与 Instabox **闲置 30 分钟自动休眠**。
- **📄 画布图钉批注、7 档定时 & 严格多租户隔离**：区域/划词图钉批注回传改稿，内置 **VMPrint** 矢量 PDF 与可选 **Oasis** 零截图浏览，全六端 **7 档可视化定时任务**（告别手写 Cron），附 `Cmd/Ctrl+L` 划词引用、FTS5 全文检索、取消 25MB 上传上限及数据面/控制面严格多租户隔离。
- **🔀 OAuth 2.1 热切、六端真原生 & 增量 OTA**：混用 API Key 与 **OAuth 2.1 DCR**（最多 12 级备用与实时费用统计）；**Web**、**Electron 桌面端**、**原生 SwiftUI iOS**（TestFlight 公测）与 **原生 Jetpack Compose Android** 共享 **38 种语言**、后台秒重连、Tailcat 扫码穿透、插件平台 v2 与 Cloudflare R2 **`RBDELTA1` 增量 OTA**。

---

## 4 种弹性部署模式

RokBot 的控制面（`@rokbot/host`）与执行面（`box`）彻底解耦，从 1C512M 轻量小鸡到多机算力集群都能优雅运行。**所有核心 AI 能力在 4 种模式下 100% 完整可用**，并支持按 Bot 实时混搭切换。

| 模式（`ROKBOT_BOX_MODE`） | 最低 / 推荐配置 | 执行能力 | 适用场景 |
| :--- | :--- | :--- | :--- |
| **容器 Box**（`local`，默认） | `2C/4G` · 推荐 `4C/8G+` | 完整隔离 Linux Shell、GUI、Chromium/Playwright、noVNC、最多 8 个 Fork 桌面 | 大多数个人自托管与团队环境 |
| **宿主机模式**（`host`） | `1C/512M–1G` · 推荐 `2C/2G+` | 直连宿主机工具链（免 Docker，默认工作区白名单与环境变量脱敏） | Mac mini / 闲置电脑 / 免 Docker 环境 |
| **远程 Box 池**（`remote`） | Host `1C/512M` + Box `2C/4G+` | 通过内网 / Tailcat 调度 1 台或多台远程 `boxd` / Instabox（支持**闲置 30 分钟自动休眠**） | 低价 VPS 常驻 + 高性能主力机 / 多租户 |
| **No-Box 模式**（`none`） | `1C/512M` · 推荐 `1C/1G` | 关闭服务端云端执行；已配对的 RokBot 桌面端仍可执行授权本地工具 | 超低配 VPS / 纯对话、语音与画布协作 |

> **实时环境自适应：** 切换部署模式或从旧版 Host 迁移后，Bot 系统提示词与可用工具集会自动实时适配当前执行环境。

内存参考、安全护栏、环境变量与远程 Box 注册详见 [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)。

---

## 同类产品对比

基于公开文档与产品定位的客观对比（截至 2026 年 12 月）：

| 维度 | **RokBot** | **Grok Bot** | **Rakazo** | **OpenBot** *(CopilotKit)* | **OpenClaw** |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **部署与数据主权** | 自托管（**4 种弹性模式**） | 仅云端 SaaS | 自托管（Docker）/ 云端 | 本机 / Docker / K8s / 云端 | 自托管（本机 / VPS） |
| **多 Bot 与记忆** | 独立角色、群聊与 Markdown 记忆 | 多 Bot 并行与委派 | 角色模板与共享记忆 | 结构化团队与频道 | 会话路由与 Markdown |
| **沙箱云电脑** | `boxd` Linux GUI + **noVNC** + **8 Fork** | 持久云端虚拟机 | Docker / E2B / Daytona | 沙箱浏览器与 Shell | 宿主机 / 容器 Shell |
| **全端原生与体验打磨** | **六端真原生** · **对齐 Grok Bot 水准** · **成熟 SwiftUI & Compose** | 消费级标杆 + Slack/Teams/X | 移动端体验仍较粗糙 | 移动端体验仍较粗糙 | 依赖第三方聊天软件 + Web/CLI |
| **模型路由与 OAuth** | API Key + **OAuth 热切 + 12 级备用** | 封闭（仅 xAI） | BYOM（API Key + Ollama） | BYOM + 订阅接入 + AG-UI | BYOM（API Key + Ollama） |
| **指点快问与实时看屏** | **指点快问**、**悬浮 Bot**、**实时看屏通话条** & **共享浏览器** | 指点快问 & 通话条 | Web / 桌面端 | 桌面聊天 | CLI / 第三方应用 |
| **语音、画布与矢量 PDF** | 实时语音、**画布图钉批注**、**7 档可视化定时**、**进程内 VMPrint PDF** 与可选 **Oasis** | 原生语音、画布批注、云端导出 | 可插拔 TTS/STT、Artifacts、MD 导出 | 多模态语音、GenUI、常规浏览器 | 依赖渠道 / 插件 / 脚本 |
| **热插拔插件与触发器** | **插件平台 v2** — 热重载、热覆盖、唤醒 Bot 触发器与 `agy-remote` RPC | 闭源集成 | MCP 与应用连接器 | MCP、Composio 与 AG-UI | 20+ 消息渠道与技能 |
| **内网穿透与 OTA** | **Tailcat 扫码穿透** & **`RBDELTA1` 增量 OTA**（Cloudflare CDN） | 云端托管与自动更新 | 用户自配 / 常规发版 | 用户自配 / 常规发版 | 用户自配 / 手动拉取 |
| **定价与许可证** | 免费自托管（`AGPL-3.0-or-later + No Claude`）/ 可选商业授权 | 付费订阅（闭源） | 免费自托管 / 云端 `$15–$199+/月`（Apache-2.0） | 核心免费 / 云端 `~$5/月起`（MIT） | 免费自托管（开源） |

---

## 工程基准评测（Benchmarks）

基于 `@rokbot/host` 内置可复现基准套件（`origin/main` `26e53b5e`，`2027-01-01`；`pnpm bench:host`、`pnpm bench:arch` 与 `pnpm bench:competitor`）的实测数据：

### 确定性 Host 协议与不变量回归门禁（`bench:host`，63 项确定性用例）

> **口径说明：** `bench:host` 属于**确定性协议与不变量回归门禁**——其中的 loopback mock TTFT 与估算 KV 命中率用于衡量 Host 自身开销与前缀连续性，**不代表真实 LLM 质量或终端用户实际延迟**。纯进程内用例排除了 `null` 延迟，不再套用人工 `60` 分惩罚。

| 指标 | 实测结果 | 说明 |
| :--- | :---: | :--- |
| **综合总分与通过率** | **`86.39 / 100`** · **`63 / 63`** | `100.0%` 全部通过 · 5 大维度 **`P0 = 0、P1 = 0`** |
| **跨轮 KV 连续性** | **`94.5%` `warmAppendRatio`** | `241/255` 热追加命中 · **估算平均 KV 命中 `95.8%`**（`long-context-100k-cache-cliff` 在 `maxPromptTokens=24,819` 下：`93.1`、续写命中 `99.5%`、`0/0/0` 断裂；`memory-retrieval-quality-recall`：`91.5`、`11` 次成对工具调用） |
| **TTFT 与 Host 开销（mock loopback）** | **`50 ms` P50 TTFT** · **`9 ms` / `36 ms` P50/P95** | 基于确定性 loopback mock 测得的 Host 自身开销 |
| **五维度明细** | 任务 `88.71`（`13/13`）· 响应 `80.54`（`10/10`）· 缓存 `83.06`（`13/13`） | 产品细节 `93.57`（`8/8`）· 健壮与安全 `89.99`（`19/19`） |
| **架构与长寿内存检查（`bench:arch`）** | **`6` / `0` 循环 SCC** | `6` 静态 / `0` 动态循环 SCC · 5 连接 WAL 竞争 `p50=0.0138ms` · 100 轮长驻内存 `Δ 0.0227 MiB` |

### 5 家多轮同场竞品对比（`bench:competitor`，`full11`，`--runs 3`，`PARITY=MATCH`）

同一模型（`codex/gpt-6.3-astra`）、同一网关与同一执行参数（`PARITY=MATCH (MIXED_API_FORMATS: anthropic, openai, openai-responses)`，`--runs 3`，`--warmup`，`--schedule interleaved`，`--concurrency 5`，`--timeout-ms 120000`，`2026-12-31`）下 11 项编程、重构、大库检索、安全防注入与多轮场景横评：

> **完整披露：** RokBot 使用 `--rokbot-single-host`、生产默认 `streamingReplies: false` 与受限文件工具集（允许 `10` 个工具，禁用 shell；所有 runner 均由独立校验器运行测试）。面向用户的 `First ms` 剔除了隐藏 `tool-progress` 心跳；`Post-Init First` 对 CLI 扣除了 `cliInitMs`（RokBot 不含 Host 启动时间）。`Ref. USD` 对全部 5 家统一套用同一份示例标准 API 费率表（每百万 tokens：未缓存输入 `$8` / 缓存读取 `$0.40` / 写入 `$10` / 输出 `$40`，OpenCode 将 `reasoningTokens` 计入输出；Claude 累计续跑差值后的自报 0.5× 表格为总计 `$1.262`）。`重复调用` 在全部 5 家之间按相同口径统计完全重复的工具调用。

| Runner | 协议 | 通过 | 通过中位耗时 *(单轮 p50 / IQR；总计)* | E2E 首动 / Post-Init / TTFT | 单轮输入 *(总计)* | KV 命中率中位 *(warm `fkv`)* | 输出 | 单轮 Ref. USD *(总计 · 单通过)* | 重复调用 |
| :--- | :---: | :---: | ---: | ---: | ---: | ---: | ---: | ---: | :---: |
| **RokBot** | `openai` | **33/33** *(100.0%)* | **11.8s** *(138.6s IQR 5.9s；424.4s)* | **2.77s** / 2.18s / 4.73s | **304,691** *(924,679)* | 87.66% *(87.09% 汇总；95.55% warm)* | 10,496 | **$0.550** *($1.697 · **$0.0514/pass**)* | **0** |
| **Codex CLI** | `openai-responses` | **33/33** *(100.0%)* | 18.3s *(228.5s IQR 6.4s；696.8s)* | 4.06s / 3.08s / 4.06s | 771,269 *(2,334,957)* | 80.60% *(80.55% 汇总)* | 13,651 | $1.625 *($4.931 · $0.1494/pass)* | **0** |
| **Claude Code** | `anthropic` | 32/33 *(97.0%，1 失败)* | 25.7s *(260.1s IQR 10.8s；782.8s)* | 3.28s / 2.81s / **3.28s** | 416,724 *(1,284,530)* | **94.90%** *(89.48% 汇总；94.53% warm)* | 24,598 | $0.704 *($2.524 · $0.0789/pass)* | **0** |
| **OpenCode** | `openai` | 32/33 *(97.0%，1 失败)* | 52.8s *(584.0s IQR 188.9s；1,490.9s)* | 7.42s / **1.93s** / 7.42s | 568,339 *(1,672,853)* | 80.61% *(80.88% 汇总；96.51% warm)* | 17,533 | $1.283 *($3.804 · $0.1189/pass)* | 7 |
| **Oh My Pi (`omp`)** | `openai` | 17/33 *(51.5%，1 失败，15 超时)* | 27.3s *(746.7s IQR 5.8s；2,251.0s)* | 8.05s / 7.37s / 8.39s | 860,955 *(2,534,575)* | 83.51% *(82.74% 汇总；96.75% warm)* | 23,640 | $1.742 *($5.284 · $0.3108/pass)* | **0** |

- **核心结论：** 按统一 `Ref. USD` 计算，RokBot 比 Claude **便宜 32.8%**（`$1.697` vs `$2.524`），比 Codex **便宜 65.6%**，比 OpenCode **便宜 55.4%**，并在 11/11 项场景取得最快耗时、在 10/11 项场景取得最低输入；Claude 在对话 TTFT（`3.28s` vs `4.73s`）与汇总 KV 命中率（`89.48%` vs `87.09%`）上领先。OpenCode 的 CLI 启动耗时约占其 E2E 首动时间的 `~74%`（`7.42s` vs `1.93s` Post-Init）。

### 5 家留出集多语言基准（`bench:competitor`，`realworld`，`--runs 2`，`--seed 2026`，`PARITY=MATCH`）

6 项带随机种子的任务（每家共 12 次尝试）：严格 TypeScript 联合类型迁移、Python 3 CSV/Decimal 流水线（三层沙盒校验）、5 次提交的 Git 回归二分定位、中英双语规范结账修复、异步/`AbortSignal` 并发调试以及 BOM/截断 JSONL 堆栈排障。

| Runner | 协议 | 通过 | 通过中位耗时 *(单轮)* | 单轮输入 | Ref. USD 总计 *(单通过)* | 重复调用 |
| :--- | :---: | :---: | ---: | ---: | ---: | :---: |
| **RokBot** | `openai` | **10/12** *(83.3%)* | **23.3s** *(142.9s)* | **157,839** | **$1.057** *(**$0.1057/pass**)* | **0** |
| **Claude Code** | `anthropic` | **10/12** *(83.3%)* | 61.2s *(426.8s)* | 400,911 | $1.986 *($0.1986/pass)* | 9 |
| **OpenCode** | `openai` | **10/12** *(83.3%)* | 80.4s *(468.1s)* | 319,936 | $1.917 *($0.1917/pass)* | 2 |
| **Codex CLI** | `openai-responses` | 8/12 *(66.7%)* | 39.4s *(237.6s)* | 425,098 | $2.092 *($0.2615/pass)* | **0** |
| **Oh My Pi (`omp`)** | `openai` | 4/12 *(33.3%，8 超时)* | 76.7s *(754.7s)* | 515,490 | $2.497 *($0.6242/pass)* | **0** |

- 全部 5 家在 `rw-noisy-stacktrace-recovery` 上均为 `0/2`（未见堆栈解析格式触发 `TRIAGE_MISMATCH`）；在其余 5 项多语言任务上，RokBot **`10/10`** 全过，5 项均排名最快且输入最少，按 `Ref. USD` 比 Claude **节省 46.8%**。
- **DeepSeek 同模型横评（`auto/deepseek-v4.1-flash`，`full11`，`--runs 3`，`PARITY=MATCH`，`2027-01-01`）：** RokBot 以 **`33/33`**（`100.0%`）并列通过率第一（Claude、Codex 与 OpenCode 同为 `33/33`，`omp` 为 `32/33`），并拿下 E2E 首动（**`1,111 ms`** vs `1,452–4,899 ms`）、对话 TTFT（**`3,128 ms`** vs `6,013–26,922 ms`）、最低总输入（**`712,104`** vs `853,147–2,232,795`，未命中 `58,920`）与最低统一 `Ref. USD` 成本（**`$0.0635`** / **`$0.00192/pass`**，对比 `omp` `$0.0716` / `$0.00224/pass`、Claude `$0.0959` / `$0.00291/pass`、OpenCode `$0.1288` / `$0.00390/pass`、Codex `$0.1749` / `$0.00530/pass`）四项第一，汇总 KV 命中率达 **`91.73%`** 且 **`0` 重复调用**。Claude 取得最快通过中位耗时（**`7.3s`** vs RokBot `8.5s`、`omp` `9.7s`、Codex `10.2s`、OpenCode `29.5s`），`omp` 取得最高汇总 KV 命中（**`95.93%`**）。

---

## 快速开始

**下载与入口**：[官方网站与在线演示](https://rokbot.cosfoc.com) · [GitHub Releases 安装包](https://github.com/hongfaqiu/rokbot/releases/latest) · [iOS TestFlight 公测](https://testflight.apple.com/join/fkxkCeAz) · [Cloudflare R2 增量更新站](https://updates.rokbot.cosfoc.com/)

### 方式一：零克隆 `npx rokbot` 全屏 TUI（推荐）

```bash
npx rokbot                                               # 打开交互式全屏 TUI
npx rokbot init --mode native --box-mode host --start    # 宿主机模式（免 Docker）
npx rokbot init --mode native --box-mode none --start    # 超轻量 No-Box（1C/512M–1G）
npx rokbot init --mode docker --box-mode local --start   # Docker 全功能容器 Box
```

### 方式二：Docker Compose 一键部署（Host + Box）

```bash
# 使用 GHCR 预构建多架构镜像（最快，推荐）
cd box && docker compose pull && docker compose up -d

# 或直接从当前源码本地构建（无需预先手动执行 pnpm build）
cd box && docker compose up -d --build
```

默认工作台与管理后台：`http://127.0.0.1:18990`（`/web/`、`/admin/`）。从旧版 Docker / 离线备份包零停机迁移见 [docs/MIGRATION.md](docs/MIGRATION.md)。

端口、环境变量、Tailcat 与远程 Box 配置见 [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)；源码构建与客户端签名见 [docs/CLIENTS.md](docs/CLIENTS.md)。

---

## 文档导航

- [系统架构说明](docs/ARCHITECTURE.md) · [服务端部署与运维（4 种模式）](docs/DEPLOYMENT.md) · [旧版 Host 迁移指南](docs/MIGRATION.md)
- [全端客户端构建与签名](docs/CLIENTS.md) · [插件系统与开发指南](docs/PLUGINS.md)
- [API 契约规范](spec/API_CONTRACT.md) · [交互设计规范](spec/UX_SPEC.md)
- [安全政策](SECURITY.md) · [贡献指南](CONTRIBUTING.md)

---

## 许可证

Copyright © 2026 RokBot contributors.

本项目基于 **[GNU AGPL-3.0-or-later + No Claude Exclusion Rider](LICENSE)**（`LicenseRef-AGPL-3.0-or-later-NoClaude`，[GNU AGPLv3](https://www.gnu.org/licenses/agpl-3.0.en.html)）发布，允许免费使用、自托管（含团队与企业内部自用）、修改与分享；分发或对外提供网络服务时，须按相同条款（含 No Claude Exclusion Rider）开源对应源码。如需免除 AGPL 传染义务的商业授权，请通过仓库主页联系版权人。

> **分支说明：** 当前 `main` 分支代码为 100% 自研并适用上述协议；归档分支 `legacy-main` 保留其原有历史协议。

---

## 社区交流与友情链接

- **RokBot QQ 交流群**：群号 **`750656288`** · [点击加入交流群](https://qun.qq.com/universal-share/share?ac=1&authKey=gORH354lqrMiX3k04g8qfJKAcWpikn%2Bn%2BFC2gFXSgbvjV2QpYHlCqdU%2F%2F7KKCPKi&busi_data=eyJncm91cENvZGUiOiI3NTA2NTYyODgiLCJ0b2tlbiI6IlQrSjYzME85UnM1THFvNDYwUWdqdnRwMUpoNjJiUjJwUkRLcUFzd1dQRlFndWpoNGNyQU9mc2dKb3R1YTZub0kiLCJ1aW4iOiI5NTEwNDI5MDUifQ%3D%3D&data=gfg-oBITsknPF-YGFRgYXqLusdSEzBcz82-x0usZYd87aXQUHN5MlGAuhy5Hknqk59wKpgzCjjygwwZsPLtpQA&svctype=4&tempid=h5_group_info) — 欢迎加入交流部署、使用问题与功能建议
- [**LINUX DO**](https://linux.do) — 新的理想型技术社区
