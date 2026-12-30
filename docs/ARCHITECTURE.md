# 系统架构说明 (Architecture)

RokBot 是一个完全自研的多 Bot 协作 AI 工作空间，由共享协议层、设计令牌层、自托管 Host 服务端、沙箱云电脑 Box 与四端原生客户端组成。

## 整体架构

```mermaid
flowchart TB
  subgraph Shared["共享基础包"]
    Proto["@rokbot/protocol<br/>Zod / JSON Schema / HTTP & SSE SDK"]
    Tokens["@rokbot/design-tokens<br/>CSS / Kotlin / Swift 令牌 & 资源"]
  end

  subgraph Backend["服务端与执行环境"]
    Host["@rokbot/host<br/>Node.js + TS + SQLite"]
    Box["box (boxd)<br/>Linux 桌面 + Xvfb + noVNC"]
  end

  subgraph Clients["客户端"]
    Web["@rokbot/web-ui (React 19)"]
    Desktop["@rokbot/desktop (Electron)"]
    Android["android (Compose)"]
    iOS["ios (SwiftUI)"]
  end

  CDN["Cloudflare Workers + R2<br/>全端分发 & RBDELTA1 增量更新"]

  Proto --> Host & Web & Desktop
  Tokens --> Web & Desktop & Android & iOS
  Web --> Desktop
  Web & Desktop & Android & iOS <-->|"REST / SSE / WS"| Host
  Host <-->|"rokbot-box/v1"| Box
  Desktop & Android & iOS -.->|"Manifest / Delta / APK"| CDN
```

## 分层职责

### 1. `@rokbot/protocol`
- 定义所有前后端共享的 TypeScript 类型、Zod 运行时校验 Schema 和 JSON Schema 产物。
- 提供 `HostHttpClient`、`SseStreamClient` 与 `rokbot://` / `rokbot-local://` / `sand://` 深链解析器。

### 2. `@rokbot/design-tokens`
- 单一真相源 `tokens.json`，自动生成 Web CSS 变量、Android Jetpack Compose `Theme` 常量与 iOS SwiftUI `Color`/`Token` 常量。
- 统一管理 RokBot 品牌图标、托盘图标与通知提示音效。

### 3. `@rokbot/host`
- **HTTP / SSE / WebSocket 服务**：提供 `/local/*`、`/api/*`、`/aiserver.v1.RokBotService/*`、`/events` SSE 与 `/local/voice/realtime` 实时语音通道。
- **存储层**：SQLite 数据库 + 每 Bot 磁盘记忆（`agents/<id>/memory/profile.md`，同步至 SQLite `memory_items` / `agent_memory` 并支持 FTS5 检索；旧版 `log/*.md` 仅在迁移时读取合并）与附件存储。
- **模型路由**：支持多 Provider、API Key 与 OAuth 凭证、Bot 专属路由热生效与完整用量账本。
- **插件引擎**：内置 `agy-remote` 等官方插件，支持外部插件市场、UI Ticket 鉴权与隔离命令转发。

### 4. `box` (`boxd`)
- 独立容器化 Linux 桌面环境，实现 `rokbot-box/v1` 协议（参见 `box/PROTOCOL.md`）。
- 端口分工：`1337`（exec/fs）、`1339`（窗口与 GUI 控制）、`6080/6081`（noVNC 画面流）、`14001+`（多开 Fork 实例）。

### 5. 客户端矩阵
- **Web (`@rokbot/web-ui`)**：React 19 + Vite + Zustand，支持桌面与移动端响应式布局。
- **Desktop (`@rokbot/desktop`)**：Electron 封装 Web UI，集成系统托盘、全局快捷键、Tailcat 隧道、本地 CUA 驱动与自动增量更新。
- **Android (`android`)**：Kotlin + Jetpack Compose，原生消息流、手势返回、语音通话、noVNC 云电脑查看器、`RBDELTA1` 增量更新与 Tailcat 穿透。
- **iOS (`ios`)**：SwiftUI 原生客户端，与 Android 对齐的对话、富文本、语音通话、插件市场与账户管理体验。

### 6. 增量更新分发 (`cloudflare/updates-cdn`)
- 使用 `scripts/publish-cf-release.mjs` 构建并验证 `RBDELTA1` 差分补丁，上传至 Cloudflare R2。
- Workers CDN 提供 Range `206` 断点续传与边缘缓存，各端通过 `/android.json`、`/mac.json`、`/win.json`、`/ios.json`、`/host.json` 检测更新。
