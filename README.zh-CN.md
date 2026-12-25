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
    <a href="LICENSE"><img src="https://img.shields.io/badge/License-AGPL--3.0--or--later%20%2B%20No%20Claude-111111?style=flat-square" alt="License" /></a>
    <a href="LICENSE#no-claude-exclusion-rider"><img src="https://img.shields.io/badge/Rider-No%20Claude-DC2626?style=flat-square" alt="No Claude Rider" /></a>
    <img src="https://img.shields.io/badge/Node-%3E%3D24.22.1-339933?style=flat-square" alt="Node.js" />
    <img src="https://img.shields.io/badge/pnpm-%3E%3D12.16.1-F69220?style=flat-square" alt="pnpm" />
    <img src="https://img.shields.io/badge/Platforms-Web%20%7C%20macOS%20%7C%20Windows%20%7C%20Linux%20%7C%20iOS%20%7C%20Android-0A84FF?style=flat-square" alt="Platforms" />
    <img src="https://img.shields.io/badge/Updates-RBDELTA1%20OTA-6366F1?style=flat-square" alt="Delta OTA" />
  </p>
</div>

<h3 align="center">把一支「长在自己服务器上的 AI 团队」装进口袋——会思考、会动手、自带云电脑、全端原生丝滑。</h3>

**RokBot** 不是又一个聊天壳子，而是一套完整自研、可私有部署的 **多 Bot 协作 AI 操作系统**。给每个 Bot 分配独立身份、持久化的 Markdown 记忆、专属大模型路由（支持 **API Key + OAuth 免重启热切 + 最多 12 级备用**）与按需选配的 Linux 沙箱云电脑——然后用打磨到 **Grok Bot 水准**的 **Web、macOS、Windows、Linux、iOS（SwiftUI）与 Android（Jetpack Compose）** 原生六端，随时随地协作、语音通话、接管屏幕、审批高危操作。

> **3 种方式立刻体验**
> - 🌐 **零安装在线交互演示**：打开 [rokbot.cosfoc.com](https://rokbot.cosfoc.com) 直接体验真实 `@rokbot/web-ui` 桌面端与移动端工作台
> - ⚡ **一行命令全屏 TUI 部署**：运行 `npx rokbot`（零依赖，向导式管理部署、模型、Bot、Box 模式与 Tailcat）
> - 🐳 **Docker Compose 一键全功能栈**：`cd box && docker compose up -d --build`（Host + 完整 Linux 桌面沙箱）

---

## 产品介绍视频

<div align="center">
  <a href="docs/assets/rokbot-intro-zh.mp4">
    <img src="docs/assets/intro-poster-zh.png" alt="观看 RokBot 中文 1080p 旗舰发布片（2:16 · 配音、BGM、SFX 与中文字幕）" width="90%" />
  </a>
  <p><sub>点击封面观看 <strong>1080p HD 科技发布会中文宣传片《RokBot · 你的私有全能 AI 团队》</strong>（2:16 · 真实 Electron 桌面端 + 安卓实机录制 · 中文配音、BGM、UI 音效与中文字幕 · 四幕 + Bento Grid 总览：双端同步与 Tailcat、Markdown 记忆与上下文压缩、群聊协作、交互表单与 Canvas、VMPrint 矢量 PDF、Oasis/boxd/CUA 三级操控、手机审批与 Vault、Plugin Platform v2、编码工作台与 AGY Remote、OAuth 多模型路由及 <code>npx rokbot</code> 一行部署）— <a href="docs/assets/rokbot-intro-zh.mp4">中文版 (rokbot-intro-zh.mp4, 2:16)</a> · <a href="docs/assets/rokbot-intro.mp4">English Version (rokbot-intro.mp4, 1:42)</a></sub></p>
</div>

## 实机动态演示

| 桌面端工作台 | 移动端原生体验 |
| :---: | :---: |
| <img src="docs/assets/demo.webp" alt="RokBot 桌面端演示：多 Bot 列表、交互表单卡片、代码高亮、OAuth 模型路由与插件市场" width="540" /> | <img src="docs/assets/demo-mobile.webp" alt="RokBot 原生 Android 客户端实机录屏（Jetpack Compose）：Bot 列表、Nova 对话与交互画布卡片、Bot 详情、用量统计图表与 Atlas 代码对话" width="215" /> |

*基于实机环境录制：展示多个角色 Bot（`Nova`、`Atlas`、`Pixel`、`Scout`）切换、交互式部署表单卡片、语法高亮代码块、API/OAuth 实时热重载路由及统一插件市场。*

---

## 为什么你会爱上 RokBot？

- **🤖 真正会协作的多 Bot 团队与持久记忆**：每个 Bot 拥有灵动有机轮廓头像、独立角色设定与人类可读的 **Markdown 记忆（`profile.md` + `log/*.md`）**；支持群聊 `@mention` 任务委派与协作记录抽屉、子 Agent、定时例程、主动关怀提醒、长任务接力，以及 **无损上下文压缩 + 可视化窗口占比分析**。
- **🖥️ 有手有眼，真能干活的沙箱云电脑（`boxd`）**：内置隔离的 Debian Linux 桌面容器（Xvfb + Openbox + TigerVNC/noVNC、Chromium + Playwright MCP + CDP 浏览器工具、Node.js、Python 3、中文字体），支持最多 **8 个并发 Fork 桌面**与全端触控友好的 **noVNC 实时接管**；敏感操作自带 **审批卡片、保险箱密钥隔离与模型辅助自动审查（Auto-Review）**。
- **📄 进程内 VMPrint 矢量排版 & Oasis 零截图浏览器**：内置 Apache-2.0 **VMPrint** 引擎（`render_pdf`），在进程内直接将 Markdown、Canvas 或结构化 JSON 编译为出版级中英文矢量 PDF 并直发聊天，**无需云电脑（No-Box 模式同样开箱即用）**；配置可选 **Oasis**（`ROKBOT_OASIS_URL` / `ROKBOT_OASIS_LOCAL=1`）即可解锁 **L1 零截图空间浏览器**（带版本锁 `@eN` 句柄的 `oasis_browse` / `oasis_act`，0 视觉 Token）及网页/HTML 矢量 PDF/PNG 输出，按「搜索 → **Oasis (L1)** → 云电脑 Chromium (L2) → 桌面 GUI (L3)」自动分级调度。
- **🔀 任意大模型，OAuth 免重启热切 + 12 级容灾备用**：同时支持 API Key 与 **OAuth 直接登录**（OpenAI、Claude、Gemini、GitHub Copilot、Qwen 及任意 OpenAI/Anthropic 兼容端点）。可按 Bot 精细绑定主模型与 **最多 12 个备用模型**，切换即时生效**无需重启 Host**，并内置完整 Token 与费用统计看板。
- **📱 全六端真正原生打磨，不只是能用**：告别粗糙的网页套壳——**Web**（React 19 + Vite）、**Desktop**（Electron）、**原生 iOS（SwiftUI）** 与 **原生 Android（Kotlin + Jetpack Compose）** 共享统一类型协议与设计令牌，内置 **38 种语言**、震动反馈、丝滑手势、原生滑图看图灯箱，以及基于 Cloudflare R2 CDN 的 **`RBDELTA1` 二进制增量 OTA 更新**（Host 与 Box 也支持一键云端升级）。
- **🎙️ 实时语音、交互式画布与代码工作台**：低延迟 VAD 实时语音通话、流式听写、气泡内就地展开转写与自动连播；对话内实时渲染可分享的 **HTML/JS 交互式画布（Canvas）**；内置 **Coding Workbench**（Codex / Claude Code 会话与 Git Diff 审阅）。
- **🧩 热插拔插件平台 v2 & `agy-remote` 深度对话融合**：完整 **API v2 热插拔体系**，支持第三方远程注册表、免重启热重载与版本升级、**热覆盖内置插件（一键恢复内置）**、按启用状态动态注入系统提示词、通用 `/plugins/<id>/*` HTTP/WS 代理分发、**跨插件事件触发器（自动唤醒指定 Bot）** 以及带 `fs.watch` 热重载与细粒度权限的 **Desktop Plugin SDK v2**。官方标杆插件 **`agy-remote` v1.2** 可自动发现并通过局域网 / Tailcat 桥接本机 Antigravity 桌面端，让 Bot 直接在对话内通过 Connect RPC 查询项目与会话、发起/继续/取消任务、审批交互，并在任务完成或等待确认时自动唤醒指定 Bot 提醒。
- **🔐 零公网暴露 Tailcat 穿透 + 全屏终端管理**：原生集成加密 **Tailcat P2P 内网穿透**（扫码配对，无需公网 IP 或端口映射），搭配零依赖 `npx rokbot` 全屏 TUI，在一个终端里搞定初始化、模型路由、Bot 配置、Box 模式切换、外部 Tailcat 管理与自检诊断。

---

## 核心特色亮点

### VMPrint 矢量排版 & Oasis 零截图浏览器

| 能力 | 启用方式 | 自动触发场景 |
| :--- | :--- | :--- |
| **VMPrint**（`render_pdf`） | **默认开启**（`No-Box` 模式同样可用） | 正式/多页中英文 PDF（报告、合同、简历、手册、学术论文）、结构化 JSON 排版与 Canvas 导出 PDF，直发聊天 |
| **Oasis**（`oasis_*`） | 配置 `ROKBOT_OASIS_URL` 或 `ROKBOT_OASIS_LOCAL=1` | L1 零截图浏览、填表、点击与结构化提取（`@eN` SDL 句柄，0 视觉 Token），以及网页 / HTML / Canvas 矢量 PDF 与 PNG 输出 |
| **自动分级调度** | 内置路由策略 | `WebSearch / WebFetch` → **Oasis (L1)** → 云电脑 Chromium `box_browser_*`（**L2**，复杂 SPA / 登录调试）→ 桌面 GUI（**L3**，原生弹窗） |

### 热插拔插件平台 v2 & `agy-remote` v1.2

- **完整热插拔生命周期**：支持第三方 HTTPS 注册表、免重启热重载与 semver 升级、**热覆盖内置插件（一键恢复内置）**、按启用状态动态注入 `promptInstructions`、通用 `/plugins/<id>/*` HTTP/WS 代理分发，以及带 `fs.watch` 热重载与细粒度权限的 **Desktop Plugin SDK v2**。
- **跨插件事件触发器**：可订阅任意插件事件（支持 `*` 通配、冷却去重、`oneShot` 与多租户隔离），自动发送通知或**唤醒指定 Bot 处理**。
- **`agy-remote` v1.2 深度对话融合**：通过局域网 / Tailcat 桥接本机 Antigravity 桌面端，提供 16 个对话工具（`projects`、`conversations`、`read_conversation`、`start_task`、`send_message`、`cancel_task`、`respond_interaction`、`update_conversation`、`watch`、`triggers` 等），在聊天里直接操控 Antigravity，并在 `task_done` / `waiting_for_user` 时自动唤醒 Bot 提醒。

---

## 部署方式对比：资源占用与能力说明

RokBot 的控制面（`@rokbot/host`）与执行面（`box`）彻底解耦，提供 **4 种弹性部署模式**，从 1C512M 轻量小鸡到多机算力集群都能优雅运行。**所有核心 AI 能力（多 Bot 群聊、记忆、OAuth 路由、语音、画布、进程内 VMPrint 矢量 PDF 排版、热插拔插件与 Bot 唤醒触发器、审批、桌面端本地工具授权）在 4 种模式下 100% 完整可用。**

| 部署模式 | 环境变量 `ROKBOT_BOX_MODE` | 架构组成 | 最低资源 | 推荐资源 | Shell 与文件系统 | 桌面 GUI / 浏览器 / noVNC | 隔离级别 | 适用场景 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **容器 Box**（默认推荐） | `local` | Docker Compose 运行 `host` + 隔离 `boxd` 桌面容器 | **2 vCPU / 4 GB RAM**<br/>约 6–10 GB 磁盘 | **4 vCPU / 8 GB RAM**<br/>20 GB+ 磁盘 | 完整隔离 Linux Shell + 独立工作区 | 完整 Linux GUI + Chromium/Playwright CDP + 全端 noVNC + 最多 8 个 Fork 桌面 | **强隔离**（独立容器） | 大多数个人自托管与团队生产环境，兼顾完整能力与安全边界 |
| **宿主机模式** | `host` | 无 Docker，Host 直跑（`HostLocalBoxClient`），部署机即 Box | **1 vCPU / 512 MB–1 GB RAM**<br/>约 300–500 MB 磁盘 | **2 vCPU / 2 GB+ RAM** | 直连宿主机工具链（Git / Node / Python / Xcode / GPU） | 可选：需宿主机有图形会话并开启 `hostGuiEnabled`；noVNC 需自备 `hostVncUrl` | 进程级约束（无容器隔离） | Mac mini / 闲置笔记本 / 无 Docker 环境，想让 Bot 直接协作本地开发环境 |
| **远程 Box 池** | `remote` | 轻量 Host 常驻 VPS/NAS，通过内网 / HTTPS / Tailcat 调度一台或多台远程 `boxd` | Host：**1C / 512 MB–1 GB**<br/>每台 Box：**2C / 4 GB** | Host：**1C / 1 GB**<br/>每台 Box：**4C / 8 GB+** | 与容器 Box 100% 一致（可配多台独立 Box） | 与容器 Box 100% 一致（GUI / CDP / noVNC / Fork 桌面） | **强隔离**（物理/主机级分离） | 低价小 VPS 常驻 Host + 家里高性能主机算力，或**多租户/多 Bot 独立沙箱** |
| **No-Box 模式** | `none` | 仅运行 `@rokbot/host`，关闭服务端云电脑 | **1 vCPU / 512 MB RAM**<br/>约 300 MB 磁盘 | **1 vCPU / 1 GB RAM** | 关闭服务端云 Shell/FS（返回 `E_NO_BOX`） | 关闭服务端云浏览器与 noVNC | 最高（零服务端命令执行） | 1C512M/1G 超低配服务器、纯对话/记忆/语音/画布协作，或严禁服务端执行命令的场景 |

> **关键说明与安全细节**
> - **实测/典型内存参考**：`none` 模式常驻约 **100–200 MB**；`host` 模式常驻约 **120–250 MB**（任务执行直接消耗宿主机内存）；`local` 容器 Box 组合空载约 **550–900 MB**，Chromium / Playwright 并发自动化峰值约 **1.5–3 GB**（`docker-compose.yml` 默认配置 `shm_size: 1gb`）。Host 内置配额预设为 `standard: 2C4G` 与 `high: 4C8G`。
> - **宿主机模式安全护栏**：`host` 模式默认限定工作目录白名单（`hostWorkspaceDir` + `hostAllowedRoots`）、自动剥离敏感环境变量（`ROKBOT_ADMIN_PASSWORD`、`ROKBOT_VAULT_MASTER_KEY`、`ROKBOT_BOX_TOKEN`），并拦截 `/proc`、`/sys`、`/etc/shadow` 等系统路径；完整文件系统访问（`hostFullFs`）与 GUI 控制（`hostGuiEnabled`）均需显式开启。
> - **No-Box 同样能操控你的电脑**：关闭服务端 Box 后，仍可通过已配对的 **RokBot 桌面端** 在你显式授权的本地目录内安全执行命令与读写文件。
> - **支持按 Bot / 按用户混搭切换**：无需重装，在管理后台 `/admin/` 或 `rokbot` TUI 中即可将 4 种模式自由组合——例如「开发 Bot」绑定 **4C8G 远程 Box**、「运维 Bot」走 **宿主机模式**、「日常助理 Bot」走 **No-Box 模式**，实时热切换生效。

---

## 同类产品对比

基于公开文档与产品定位，以下是 RokBot 与主流 AI Agent 工作空间的客观对比（截至 2026 年 12 月）：

| 维度 | **RokBot** | **Grok Bot** | **Rakazo** | **OpenBot** *(CopilotKit)* | **OpenClaw** |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **部署与数据主权** | 自托管（**4 种弹性部署模式**） | 云端 SaaS（仅托管） | 自托管（Docker）或官方云 | 本机 / Docker / K8s 或云 | 自托管（本机 / VPS） |
| **多 Bot 团队与记忆** | 支持 — 独立角色、群聊与 Markdown 记忆 | 支持 — 多 Bot 并行与任务委派 | 支持 — 角色模板与共享记忆 | 支持 — 结构化团队与频道 | 会话路由与 Markdown 工作流 |
| **沙箱云电脑** | 支持 — `boxd` + GUI + **noVNC** + **8 Fork 桌面** | 支持 — 持久云端虚拟机 | 支持 — Docker / E2B / Daytona | 支持 — 沙箱浏览器与 Shell | 宿主机 / 容器 Shell（自管安全） |
| **交互打磨与流畅度** | **深度打磨，对齐 Grok Bot 一致体验** — 灵动头像、顺滑手势、零抖动滚动 | 消费级标杆体验 | 偏开发者工具风格 | 偏企业看板风格 | CLI / 聊天软件原生 |
| **移动端完成度** | **成熟原生 SwiftUI & Compose** — 全功能对齐、震动反馈、手势、原生看图 | 成熟原生移动端 | 移动端体验仍较粗糙 | 移动端体验仍较粗糙 | 依赖第三方聊天软件 |
| **原生客户端覆盖** | Web、macOS、Win、Linux、**iOS & Android** | Web、桌面端、移动端、Slack/Teams/X | Web、桌面端、iOS & Android | Web、桌面端、iOS & Android | 聊天软件（WhatsApp/Telegram/Discord 等）+ Web/CLI |
| **实时语音与转写** | 支持 — 通话 + 气泡内转写与连播 | 支持 — 原生端到端语音 | 支持 — 可插拔 TTS/STT | 多模态语音支持 | 依赖聊天渠道 / 插件 |
| **模型灵活性与 OAuth** | API Key + **OAuth 热重载 + 最多 12 级备用** | 封闭（仅限 xAI 模型） | BYOM（API Key + Ollama / LM Studio） | BYOM + 现有 AI 订阅 + AG-UI | BYOM（API Key + Ollama） |
| **交互画布 / GenUI** | 支持 — 实时 HTML/JS 画布 + 分享链接 | 有限 | Artifacts / Markdown 例程 | 支持 — 生成式 UI 组件 | 以文本 / 附件为主 |
| **矢量 PDF 排版 & 零截图浏览器** | **支持 — 进程内 VMPrint（No-Box 可用）+ 可选 Oasis L1 零截图浏览器（`@eN` SDL → L2 Chromium）** | 云端沙箱导出 / 视觉浏览器 | Markdown 导出 / 沙箱浏览器 | 常规浏览器 / 聊天附件 | 依赖外部脚本 / 浏览器技能 |
| **内置内网穿透** | **支持 — 集成 Tailcat + 扫码配对** | 不适用（云端托管） | 用户自配 / 官方云 | 用户自配 / 官方云 | 用户自配 / VPS |
| **热插拔插件与事件触发** | **插件平台 v2 — 热重载、热覆盖内置、唤醒 Bot 触发器、UI 插槽与 `agy-remote` 深度 RPC 操控** | 闭源集成 | MCP 与应用连接器 | MCP、Composio 与 AG-UI | 20+ 消息渠道与技能 |
| **增量 OTA 更新** | **支持 — `RBDELTA1` + Cloudflare CDN** | 厂商托管更新 | 常规发版 | 常规发版 | 手动 / 镜像拉取 |
| **定价模式** | 免费自托管（AGPLv3）/ 商业授权 | 付费订阅 | 自托管免费 / 云端 `$15–$199+/月` | 核心免费 / 云端 `~$5/月` 起 + 企业版 | 自托管免费（仅付模型/服务器费用） |
| **许可证** | `AGPL-3.0-or-later + No Claude`（支持商业授权） | 闭源专有 | Apache-2.0 | MIT（核心模板） | 开源 |

---

## 界面预览

| 桌面端工作台 | 移动端对话 | 移动端 Bot 列表 |
| :---: | :---: | :---: |
| <img src="docs/assets/screenshots/zh-CN/desktop-chat.webp" width="380" alt="桌面端工作台（简体中文）" /> | <img src="docs/assets/screenshots/zh-CN/mobile-chat.webp" width="175" alt="移动端对话（简体中文）" /> | <img src="docs/assets/screenshots/zh-CN/mobile-workspace.webp" width="175" alt="移动端 Bot 列表（简体中文）" /> |

| 交互式画布 | 模型用量分析 | 插件市场 |
| :---: | :---: | :---: |
| <img src="docs/assets/screenshots/zh-CN/canvas-share.webp" width="260" alt="交互式画布（简体中文）" /> | <img src="docs/assets/screenshots/zh-CN/usage-analytics.webp" width="260" alt="模型用量分析（简体中文）" /> | <img src="docs/assets/screenshots/zh-CN/plugins-marketplace.webp" width="260" alt="插件市场（简体中文）" /> |

---

## 系统架构

```mermaid
flowchart LR
  subgraph Clients["全端原生客户端"]
    Web["Web UI (React 19)"]
    Desktop["Desktop (Electron)"]
    Android["Android (Compose)"]
    iOS["iOS (SwiftUI)"]
  end

  subgraph Core["自托管控制面"]
    Host["@rokbot/host<br/>(HTTP / SSE / WS / SQLite)"]
  end

  subgraph Exec["弹性执行后端（可按 Bot 混搭）"]
    LocalBox["local: 容器 boxd<br/>(GUI / CDP / noVNC / 8 Fork)"]
    HostMode["host: 宿主机直跑<br/>(免 Docker / 白名单)"]
    RemoteBox["remote: 远程 Box 池<br/>(多机解耦 / 多租户)"]
    NoBox["none: No-Box<br/>(超轻量 / 纯 AI 协作)"]
  end

  CDN["Cloudflare R2 + CDN<br/>(RBDELTA1 增量更新)"]

  Web & Desktop & Android & iOS <-->|"REST / SSE / WebSocket / Tailcat"| Host
  Host <-->|"rokbot-box/v1"| LocalBox
  Host <-->|"HostLocalBoxClient"| HostMode
  Host <-->|"HTTPS / Tailcat"| RemoteBox
  Host -.->|"禁用云电脑"| NoBox
  Desktop & Android & iOS -.->|"检查更新 / 差分补丁"| CDN
```

---

## 快速开始

> **安装包与下载**
> - **官方网站 & 在线演示**：[https://rokbot.cosfoc.com](https://rokbot.cosfoc.com)
> - **全平台完整安装包（GitHub Releases）**：[https://github.com/hongfaqiu/rokbot/releases/latest](https://github.com/hongfaqiu/rokbot/releases/latest)
> - **Cloudflare R2 CDN 与增量更新站**：[https://updates.rokbot.cosfoc.com/](https://updates.rokbot.cosfoc.com/)

### 方式一：零克隆 `npx rokbot` 全屏 TUI（最省心）

```bash
# 直接打开全屏交互式终端控制台（支持 Node.js >= 20，零运行时依赖）
npx rokbot

# 或一行命令初始化并启动指定模式：
# 1) 宿主机模式（免 Docker，推荐 Mac mini / 个人电脑）
npx rokbot init --mode native --box-mode host --start

# 2) 超轻量 No-Box 模式（推荐 1C512M–1G VPS）
npx rokbot init --mode native --box-mode none --start

# 3) Docker 全功能容器 Box 模式（推荐 2C4G+ 服务器）
npx rokbot init --mode docker --box-mode local --start
```

### 方式二：Docker Compose 一键部署（Host + Box）

```bash
cd box
docker compose up -d --build
```

默认端口：
- **Host Web 与 API**：`http://127.0.0.1:18990`（工作台 `/web/`，管理面板 `/admin/`）
- **Box Exec / Window**：`127.0.0.1:13370` / `127.0.0.1:13390`
- **Box noVNC**：`127.0.0.1:16080` / `127.0.0.1:16081`

环境变量、远程 Box 注册、Tailcat 穿透与备份说明见 [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)。

### 方式三：本地源码开发与移动端构建

环境要求：**Node.js ≥ 24.22.1**、**pnpm ≥ 12.16.1**

```bash
pnpm install
pnpm --filter @rokbot/protocol build && pnpm --filter @rokbot/protocol test
pnpm --filter @rokbot/design-tokens build
pnpm --filter @rokbot/host build && pnpm --filter @rokbot/host test
pnpm --filter @rokbot/web-ui build && pnpm --filter @rokbot/web-ui test
pnpm --filter @rokbot/desktop build && pnpm --filter @rokbot/desktop test
```

- **Android**：`cd android && ./gradlew :app:testDebugUnitTest`（发行包：`:app:assembleRelease`）
- **iOS**：使用 Xcode 打开 `ios/` 或运行 `swift test`

完整签名与打包说明见 [docs/CLIENTS.md](docs/CLIENTS.md)。

---

## 文档导航

- [系统架构说明](docs/ARCHITECTURE.md)
- [服务端部署与运维指南（含 4 种模式详配）](docs/DEPLOYMENT.md)
- [全端客户端构建与签名](docs/CLIENTS.md)
- [插件系统与开发指南](docs/PLUGINS.md)
- [API 契约规范](spec/API_CONTRACT.md) · [交互设计规范](spec/UX_SPEC.md)
- [安全政策](SECURITY.md) · [贡献指南](CONTRIBUTING.md)

---

## 许可证

Copyright © 2026 RokBot contributors.

本项目基于 **[GNU AGPL-3.0-or-later + No Claude Exclusion Rider](LICENSE)**（`LicenseRef-AGPL-3.0-or-later-NoClaude`，[GNU AGPLv3](https://www.gnu.org/licenses/agpl-3.0.en.html)）发布，允许免费使用、自托管（含团队与企业内部自用）、修改与分享；分发或通过网络对外提供修改后的服务时，须按相同条款（含 No Claude Exclusion Rider）开源对应源码。如需免除 AGPL 传染义务的商业授权（如闭源集成、OEM/白标分发等），请通过仓库主页联系版权人。

> **分支说明：** 当前 `main` 分支代码为 100% 自研并适用上述许可协议；历史归档分支 `legacy-main` 仍保留其原有历史协议。
