<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/screenshots/zh-TW/banner-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/screenshots/zh-TW/banner-light.png" />
    <img src="docs/assets/screenshots/zh-TW/banner-light.png" alt="RokBot — 私有化多 Bot 協作 AI 工作空間" width="100%" />
  </picture>

  <p>
    <a href="README.md">English</a> ·
    <a href="README.zh-CN.md">简体中文</a> ·
    <strong>繁體中文</strong> ·
    <a href="README.ja.md">日本語</a> ·
    <a href="README.ko.md">한국어</a>
  </p>

  <p>
    <a href="https://rokbot.cosfoc.com"><img src="https://img.shields.io/badge/Website-rokbot.cosfoc.com-0A84FF?style=flat-square" alt="官方網站" /></a>
    <a href="https://github.com/hongfaqiu/rokbot/releases/latest"><img src="https://img.shields.io/badge/Releases-完整安裝檔-111111?style=flat-square" alt="GitHub Releases" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/License-AGPL--3.0--or--later%20%2B%20No%20Claude-111111?style=flat-square" alt="License" /></a>
    <a href="LICENSE#no-claude-exclusion-rider"><img src="https://img.shields.io/badge/Rider-No%20Claude-DC2626?style=flat-square" alt="No Claude Rider" /></a>
    <img src="https://img.shields.io/badge/Node-%3E%3D24.22.1-339933?style=flat-square" alt="Node.js" />
    <img src="https://img.shields.io/badge/pnpm-%3E%3D12.16.1-F69220?style=flat-square" alt="pnpm" />
    <img src="https://img.shields.io/badge/Platforms-Web%20%7C%20macOS%20%7C%20Windows%20%7C%20Linux%20%7C%20iOS%20%7C%20Android-0A84FF?style=flat-square" alt="Platforms" />
    <img src="https://img.shields.io/badge/Updates-RBDELTA1%20OTA-6366F1?style=flat-square" alt="Delta OTA" />
  </p>
</div>

<h3 align="center">把一支「跑在自己伺服器上的 AI 團隊」裝進口袋——會思考、會動手、自帶雲端電腦、六端原生絲滑。</h3>

**RokBot** 不是又一個聊天外殼，而是一套完整自研、可私有部署的 **多 Bot 協作 AI 作業系統**。替每個 Bot 賦予獨立身分、持久化 Markdown 記憶、專屬模型路由（支援 **API Key + OAuth 免重啟熱切換 + 最多 12 級備援**）以及按需選配的 Linux 沙盒雲端電腦——再透過打磨至 **Grok Bot 水準**的 **Web、macOS、Windows、Linux、原生 iOS（SwiftUI）與原生 Android（Jetpack Compose）**，隨時隨地協作、語音通話、接管畫面與審批高風險操作。

> **3 種方式立刻體驗**
> - 🌐 **零安裝線上互動展示**：開啟 [rokbot.cosfoc.com](https://rokbot.cosfoc.com) 直接體驗真實 `@rokbot/web-ui` 桌面與行動工作台
> - ⚡ **一行指令全螢幕 TUI 部署**：執行 `npx rokbot`（零依賴，引導式管理部署、模型、Bot、Box 模式與 Tailcat）
> - 🐳 **Docker Compose 一鍵全功能棧**：`cd box && docker compose up -d --build`（Host + 完整 Linux 桌面沙盒）

---

## 產品介紹影片

<div align="center">
  <a href="docs/assets/rokbot-intro-zh.mp4">
    <img src="docs/assets/intro-poster-zh.png" alt="觀看 RokBot 中文 1080p 旗艦發表片（2:16 · 配音、BGM、SFX 與中文字幕）" width="90%" />
  </a>
  <p><sub>點擊封面觀看 <strong>1080p HD 科技發表會中文宣傳片《RokBot · 你的私有全能 AI 團隊》</strong>（2:16 · 真實 Electron 桌面端 + 安卓實機錄製 · 中文配音、BGM、UI 音效與中文字幕 · 四幕 + Bento Grid 總覽：雙端同步與 Tailcat、Markdown 記憶與上下文壓縮、群聊協作、互動表單與 Canvas、VMPrint 向量 PDF、Oasis/boxd/CUA 三級操控、手機審批與 Vault、Plugin Platform v2、編碼工作台與 AGY Remote、OAuth 多模型路由及 <code>npx rokbot</code> 一行部署）— <a href="docs/assets/rokbot-intro-zh.mp4">中文版 (rokbot-intro-zh.mp4, 2:16)</a> · <a href="docs/assets/rokbot-intro.mp4">English Version (rokbot-intro.mp4, 1:42)</a></sub></p>
</div>

## 實機動態展示

| 桌面端工作台 | 行動端原生體驗 |
| :---: | :---: |
| <img src="docs/assets/demo.webp" alt="RokBot 桌面端展示：多 Bot 清單、互動表單卡片、程式碼高亮、OAuth 模型路由與外掛市集" width="540" /> | <img src="docs/assets/demo-mobile.webp" alt="RokBot 原生 Android 客戶端實機錄影（Jetpack Compose）：Bot 清單、Nova 對話與互動畫布卡片、Bot 詳情、用量統計圖表與 Atlas 程式碼對話" width="215" /> |

*基於實機環境錄製：展示多個角色 Bot（`Nova`、`Atlas`、`Pixel`、`Scout`）切換、互動式部署表單卡片、語法高亮程式碼區塊、API/OAuth 即時熱重載路由與統一外掛市集。*

---

## 為什麼你會愛上 RokBot？

- **🤖 真正會協作的多 Bot 團隊與持久記憶**：有機輪廓動態頭像、獨立角色與人類可讀的 **Markdown 記憶（`profile.md` + `log/*.md`）**；支援群聊 `@mention` 委派與協作紀錄抽屜、子 Agent、排程例程、主動關懷提醒、長任務接力，以及 **無損上下文壓縮與視窗佔比分析**。
- **🖥️ 有手有眼，真能做事的沙盒雲端電腦（`boxd`）**：隔離的 Debian Linux 桌面容器（Xvfb + Openbox + TigerVNC/noVNC、Chromium + Playwright MCP + CDP 瀏覽器工具、Node.js、Python 3、中文字型），支援最多 **8 個並行 Fork 桌面**與全端觸控友善 **noVNC 即時接管**；敏感操作內建 **審批卡片、保險箱金鑰隔離與模型輔助自動審查**。
- **📄 行程內 VMPrint 向量排版 & Oasis 零截圖瀏覽器**：內建 Apache-2.0 **VMPrint** 引擎（`render_pdf`），直接於行程內將 Markdown、Canvas 或結構化 JSON 編譯為出版級中英文向量 PDF 並直傳聊天，**無需雲端電腦（No-Box 模式同樣開箱即用）**；設定可選 **Oasis**（`ROKBOT_OASIS_URL` / `ROKBOT_OASIS_LOCAL=1`）即可解鎖 **L1 零截圖空間瀏覽器**（版本鎖定 `@eN` 控制代碼的 `oasis_browse` / `oasis_act`，0 視覺 Token）與網頁/HTML 向量 PDF/PNG 輸出，依「搜尋 → **Oasis (L1)** → 雲端 Chromium (L2) → 桌面 GUI (L3)」自動分級排程。
- **🔀 任意模型，OAuth 免重啟熱切換 + 12 級備援**：同時支援 API Key 與 **OAuth 直接登入**（OpenAI、Claude、Gemini、GitHub Copilot、Qwen 及自訂 OpenAI/Anthropic 端點）。可依 Bot 綁定主模型與 **最多 12 個備援模型**，切換即時生效**無需重啟 Host**，並提供完整 Token 與費用統計。
- **📱 六端真正原生打磨**：**Web**（React 19 + Vite）、**Desktop**（Electron）、**原生 iOS（SwiftUI）** 與 **原生 Android（Kotlin + Jetpack Compose）** 共用型別協議與設計權杖，內建 **38 種語言**、細膩震動回饋、流暢手勢、滑動看圖燈箱，以及基於 Cloudflare R2 CDN 的 **`RBDELTA1` 增量 OTA 更新**（Host 與 Box 也支援一鍵雲端升級）。
- **🎙️ 即時語音、互動畫布與程式碼工作台**：低延遲 VAD 語音通話、串流聽寫、氣泡內展開轉寫與連續播放；對話內即時渲染可分享的 **HTML/JS 互動畫布（Canvas）**；內建 **Coding Workbench**（Codex / Claude Code 工作階段與 Git Diff）。
- **🧩 熱插拔外掛平台 v2 & `agy-remote` 深度對話整合**：完整 **API v2 熱插拔架構**，支援第三方 HTTPS 登錄檔、免重啟熱重載與版本升級、**熱覆蓋內建外掛（一鍵還原內建）**、依啟用狀態動態注入系統提示詞、通用 `/plugins/<id>/*` HTTP/WS 代理分發、**跨外掛事件觸發器（自動喚醒指定 Bot）**，以及含 `fs.watch` 熱重載與細粒度權限的 **Desktop Plugin SDK v2**。官方標竿外掛 **`agy-remote` v1.2** 可自動探索並透過區域網路 / Tailcat 橋接本機 Antigravity 桌面端，讓 Bot 直接於對話內透過 Connect RPC 查詢專案與工作階段、啟動/繼續/取消任務、審批互動，並在任務完成或等待確認時自動喚醒 Bot 提醒。
- **🔐 零公網暴露 Tailcat 穿透 + 全螢幕終端管理**：內建加密 **Tailcat P2P 內網穿透**（掃碼配對，免公網 IP 或連接埠轉發），搭配零依賴 `npx rokbot` 全螢幕 TUI，一站管理部署、模型、Bot、Box 模式切換、外部 Tailcat 與診斷。

---

## 核心特色亮點

### VMPrint 向量排版 & Oasis 零截圖瀏覽器

| 能力 | 啟用方式 | 自動觸發場景 |
| :--- | :--- | :--- |
| **VMPrint**（`render_pdf`） | **預設開啟**（`No-Box` 模式同樣可用） | 正式/多頁中英文 PDF（報告、合約、履歷、手冊、學術論文）、結構化 JSON 排版與 Canvas 匯出 PDF，直傳聊天 |
| **Oasis**（`oasis_*`） | 設定 `ROKBOT_OASIS_URL` 或 `ROKBOT_OASIS_LOCAL=1` | L1 零截圖瀏覽、填表、點擊與結構化擷取（`@eN` SDL 控制代碼，0 視覺 Token），以及網頁 / HTML / Canvas 向量 PDF 與 PNG 輸出 |
| **自動分級排程** | 內建路由策略 | `WebSearch / WebFetch` → **Oasis (L1)** → 雲端 Chromium `box_browser_*`（**L2**，複雜 SPA / 登入除錯）→ 桌面 GUI（**L3**，原生對話框） |

### 熱插拔外掛平台 v2 & `agy-remote` v1.2

- **完整熱插拔生命週期**：支援第三方 HTTPS 登錄檔、免重啟熱重載與 semver 升級、**熱覆蓋內建外掛（一鍵還原內建）**、動態 `promptInstructions` 注入、通用 `/plugins/<id>/*` HTTP/WS 代理分發，以及含 `fs.watch` 熱重載與細粒度權限的 **Desktop Plugin SDK v2**。
- **跨外掛事件觸發器**：訂閱任意外掛事件（支援 `*` 萬用字元、冷卻去重、`oneShot` 與多租戶隔離），自動發送通知或**喚醒指定 Bot 處理**。
- **`agy-remote` v1.2 深度對話整合**：透過區域網路 / Tailcat 橋接本機 Antigravity 桌面端，提供 16 個對話工具（`projects`、`conversations`、`read_conversation`、`start_task`、`send_message`、`cancel_task`、`respond_interaction`、`update_conversation`、`watch`、`triggers` 等），在聊天內直接操控 Antigravity，並於 `task_done` / `waiting_for_user` 時自動喚醒 Bot 提醒。

---

## 部署方式比較：資源佔用與能力說明

RokBot 將控制面（`@rokbot/host`）與執行面（`box`）完全解耦，提供 **4 種彈性部署模式**。**所有核心 AI 能力（多 Bot 群聊、記憶、OAuth 路由、語音、畫布、行程內 VMPrint 向量 PDF 排版、熱插拔外掛與 Bot 喚醒觸發器、審批、桌面端本地工具授權）在 4 種模式下皆 100% 可用。**

| 部署模式 | `ROKBOT_BOX_MODE` | 架構組成 | 最低資源 | 推薦資源 | Shell 與檔案系統 | 桌面 GUI / 瀏覽器 / noVNC | 隔離級別 | 適用場景 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **容器 Box**（預設推薦） | `local` | Docker Compose 執行 `host` + 隔離 `boxd` 桌面容器 | **2 vCPU / 4 GB RAM**<br/>約 6–10 GB 磁碟 | **4 vCPU / 8 GB RAM**<br/>20 GB+ 磁碟 | 完整隔離 Linux Shell + 獨立工作區 | 完整 Linux GUI + Chromium/Playwright CDP + 全端 noVNC + 最多 8 個 Fork 桌面 | **強隔離**（獨立容器） | 大多數個人自託管與團隊正式環境 |
| **主機模式** | `host` | 免 Docker，Host 直跑（`HostLocalBoxClient`），部署機即 Box | **1 vCPU / 512 MB–1 GB RAM**<br/>約 300–500 MB 磁碟 | **2 vCPU / 2 GB+ RAM** | 直連主機工具鏈（Git / Node / Python / Xcode / GPU） | 選配：需主機圖形工作階段並開啟 `hostGuiEnabled`；noVNC 需自備 `hostVncUrl` | 行程級約束（無容器隔離） | Mac mini / 閒置筆電 / 免 Docker 環境，直接協作本地開發環境 |
| **遠端 Box 池** | `remote` | 輕量 Host 常駐 VPS/NAS，透過內網 / HTTPS / Tailcat 調度多台遠端 `boxd` | Host：**1C / 512 MB–1 GB**<br/>每台 Box：**2C / 4 GB** | Host：**1C / 1 GB**<br/>每台 Box：**4C / 8 GB+** | 與容器 Box 100% 一致（可接多台獨立 Box） | 與容器 Box 100% 一致（GUI / CDP / noVNC / Fork 桌面） | **強隔離**（主機級分離） | 低價小 VPS + 家中高效能主機算力，或**多租戶/多 Bot 獨立沙盒** |
| **No-Box 模式** | `none` | 僅執行 `@rokbot/host`，關閉服務端雲端電腦 | **1 vCPU / 512 MB RAM**<br/>約 300 MB 磁碟 | **1 vCPU / 1 GB RAM** | 關閉服務端雲端 Shell/FS（回傳 `E_NO_BOX`） | 關閉服務端雲端瀏覽器與 noVNC | 最高（零服務端命令執行） | 1C512M/1G 超低配主機、純對話/記憶/語音/畫布協作，或嚴禁服務端執行命令的環境 |

> **關鍵說明**
> - **典型記憶體參考**：`none` 常駐約 **100–200 MB**；`host` 常駐約 **120–250 MB**；`local` 容器 Box 組合空載約 **550–900 MB**，Chromium / Playwright 峰值約 **1.5–3 GB**（`docker-compose.yml` 預設 `shm_size: 1gb`）。內建配額預設為 `standard: 2C4G`、`high: 4C8G`。
> - **主機模式安全護欄**：預設限定工作目錄白名單（`hostWorkspaceDir` + `hostAllowedRoots`）、自動剝離敏感環境變數（`ROKBOT_ADMIN_PASSWORD`、`ROKBOT_VAULT_MASTER_KEY`、`ROKBOT_BOX_TOKEN`）並攔截 `/proc`、`/sys`、`/etc/shadow` 等系統路徑；`hostFullFs` 與 `hostGuiEnabled` 皆須手動開啟。
> - **No-Box 仍可操控你的電腦**：關閉服務端 Box 後，依然能透過已配對的 **RokBot 桌面端** 在你明確授權的本地資料夾中安全執行工具。
> - **支援依 Bot / 依使用者混搭**：無需重裝，於 `/admin/` 或 `rokbot` TUI 即可即時切換（例如開發 Bot → 4C8G 遠端 Box、維運 Bot → 主機模式、日常助理 → No-Box）。

---

## 同類產品比較

以下依據公開文件與產品定位，客觀比較 RokBot 與主流 AI Agent 工作空間（截至 2026 年 12 月）：

| 項目 | **RokBot** | **Grok Bot** | **Rakazo** | **OpenBot** *(CopilotKit)* | **OpenClaw** |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **部署與資料自主** | 自託管（**4 種彈性部署模式**） | 雲端 SaaS（僅託管） | 自託管（Docker）或官方雲 | 本機 / Docker / K8s 或雲端 | 自託管（本機 / VPS） |
| **多 Bot 團隊與記憶** | 支援 — 獨立角色、群聊與 Markdown 記憶 | 支援 — 多 Bot 並行與任務委派 | 支援 — 角色範本與共享記憶 | 支援 — 結構化團隊與頻道 | 工作階段路由與 Markdown 工作流 |
| **沙盒雲端電腦** | 支援 — `boxd` + GUI + **noVNC** + **8 Fork 桌面** | 支援 — 持久雲端虛擬機 | 支援 — Docker / E2B / Daytona | 支援 — 沙盒瀏覽器與 Shell | 主機 / 容器 Shell（自管安全） |
| **互動打磨與流暢度** | **深度打磨，對齊 Grok Bot 一致體驗** — 靈動頭像、順滑手勢、零抖動捲動 | 消費級標竿體驗 | 偏開發者工具風格 | 偏企業儀表板風格 | CLI / 聊天軟體原生 |
| **行動端成熟度** | **成熟原生 SwiftUI & Compose** — 全功能對齊、震動回饋、手勢、原生看圖 | 成熟原生行動端 | 行動端體驗仍較粗糙 | 行動端體驗仍較粗糙 | 依賴第三方聊天軟體 |
| **原生客戶端支援** | Web、macOS、Win、Linux、**iOS & Android** | Web、桌面端、行動端、Slack/Teams/X | Web、桌面端、iOS & Android | Web、桌面端、iOS & Android | 聊天軟體（WhatsApp/Telegram/Discord 等）+ Web/CLI |
| **即時語音與轉寫** | 支援 — 通話 + 氣泡內轉寫與連播 | 支援 — 原生端對端語音 | 支援 — 可插拔 TTS/STT | 多模態語音支援 | 依賴聊天通路 / 外掛 |
| **模型彈性與 OAuth** | API Key + **OAuth 熱重載 + 最多 12 級備援** | 封閉（僅限 xAI 模型） | BYOM（API Key + Ollama / LM Studio） | BYOM + 現有 AI 訂閱 + AG-UI | BYOM（API Key + Ollama） |
| **互動畫布 / GenUI** | 支援 — 即時 HTML/JS 畫布 + 分享連結 | 有限 | Artifacts / Markdown 例程 | 支援 — 生成式 UI 元件 | 以文字 / 附件為主 |
| **向量 PDF 排版 & 零截圖瀏覽器** | **支援 — 行程內 VMPrint（No-Box 可用）+ 可選 Oasis L1 零截圖瀏覽器（`@eN` SDL → L2 Chromium）** | 雲端沙盒匯出 / 視覺瀏覽器 | Markdown 匯出 / 沙盒瀏覽器 | 一般瀏覽器 / 聊天附件 | 依賴外部腳本 / 瀏覽器技能 |
| **內建內網穿透** | **支援 — 整合 Tailcat + 掃碼配對** | 不適用（雲端託管） | 使用者自配 / 官方雲 | 使用者自配 / 官方雲 | 使用者自配 / VPS |
| **熱插拔外掛與事件觸發** | **外掛平台 v2 — 熱重載、熱覆蓋內建、喚醒 Bot 觸發器、UI 插槽與 `agy-remote` 深度 RPC 操控** | 閉源整合 | MCP 與應用連接器 | MCP、Composio 與 AG-UI | 20+ 訊息通路與技能 |
| **增量 OTA 更新** | **支援 — `RBDELTA1` + Cloudflare CDN** | 廠商託管更新 | 一般發版 | 一般發版 | 手動 / 映像檔拉取 |
| **定價模式** | 免費自託管（AGPLv3）/ 商業授權 | 付費訂閱 | 自託管免費 / 雲端 `$15–$199+/月` | 核心免費 / 雲端 `~$5/月` 起 + 企業版 | 自託管免費（僅付模型/伺服器費用） |
| **授權條款** | `AGPL-3.0-or-later + No Claude`（提供商業授權） | 閉源專有 | Apache-2.0 | MIT（核心範本） | 開源 |

---

## 介面預覽

| 桌面端工作台 | 行動端對話 | 行動端 Bot 清單 |
| :---: | :---: | :---: |
| <img src="docs/assets/screenshots/zh-TW/desktop-chat.webp" width="380" alt="桌面端工作台（繁體中文）" /> | <img src="docs/assets/screenshots/zh-TW/mobile-chat.webp" width="175" alt="行動端對話（繁體中文）" /> | <img src="docs/assets/screenshots/zh-TW/mobile-workspace.webp" width="175" alt="行動端 Bot 清單（繁體中文）" /> |

| 互動式畫布 | 模型用量分析 | 外掛市集 |
| :---: | :---: | :---: |
| <img src="docs/assets/screenshots/zh-TW/canvas-share.webp" width="260" alt="互動式畫布（繁體中文）" /> | <img src="docs/assets/screenshots/zh-TW/usage-analytics.webp" width="260" alt="模型用量分析（繁體中文）" /> | <img src="docs/assets/screenshots/zh-TW/plugins-marketplace.webp" width="260" alt="外掛市集（繁體中文）" /> |

---

## 系統架構

```mermaid
flowchart LR
  subgraph Clients["全端原生客戶端"]
    Web["Web UI (React 19)"]
    Desktop["Desktop (Electron)"]
    Android["Android (Compose)"]
    iOS["iOS (SwiftUI)"]
  end

  subgraph Core["自託管控制面"]
    Host["@rokbot/host<br/>(HTTP / SSE / WS / SQLite)"]
  end

  subgraph Exec["彈性執行後端（可依 Bot 混搭）"]
    LocalBox["local: 容器 boxd<br/>(GUI / CDP / noVNC / 8 Fork)"]
    HostMode["host: 主機直跑<br/>(免 Docker / 白名單)"]
    RemoteBox["remote: 遠端 Box 池<br/>(多機解耦 / 多租戶)"]
    NoBox["none: No-Box<br/>(超輕量 / 純 AI 協作)"]
  end

  CDN["Cloudflare R2 + CDN<br/>(RBDELTA1 增量更新)"]

  Web & Desktop & Android & iOS <-->|"REST / SSE / WebSocket / Tailcat"| Host
  Host <-->|"rokbot-box/v1"| LocalBox
  Host <-->|"HostLocalBoxClient"| HostMode
  Host <-->|"HTTPS / Tailcat"| RemoteBox
  Host -.->|"停用雲端電腦"| NoBox
  Desktop & Android & iOS -.->|"檢查更新 / 差分修補"| CDN
```

---

## 快速開始

> **安裝檔與下載**
> - **官方網站 & 線上展示**：[https://rokbot.cosfoc.com](https://rokbot.cosfoc.com)
> - **全平台完整安裝檔（GitHub Releases）**：[https://github.com/hongfaqiu/rokbot/releases/latest](https://github.com/hongfaqiu/rokbot/releases/latest)
> - **Cloudflare R2 CDN 與增量更新站**：[https://updates.rokbot.cosfoc.com/](https://updates.rokbot.cosfoc.com/)

### 方式一：零克隆 `npx rokbot` 全螢幕 TUI

```bash
npx rokbot

# 或一行指令初始化並啟動指定模式：
npx rokbot init --mode native --box-mode host --start    # 主機模式（免 Docker）
npx rokbot init --mode native --box-mode none --start    # 超輕量 No-Box（1C512M–1G）
npx rokbot init --mode docker --box-mode local --start   # Docker 全功能容器 Box
```

### 方式二：Docker Compose 一鍵部署（Host + Box）

```bash
cd box
docker compose up -d --build
```

預設端點：
- **Host Web 與 API**：`http://127.0.0.1:18990`（工作台 `/web/`、管理後台 `/admin/`）
- **Box Exec / Window**：`127.0.0.1:13370` / `127.0.0.1:13390`
- **Box noVNC**：`127.0.0.1:16080` / `127.0.0.1:16081`

完整 4 模式設定與行動端建置請參考 [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) 與 [docs/CLIENTS.md](docs/CLIENTS.md)。

---

## 文件導覽

- [系統架構說明](docs/ARCHITECTURE.md)
- [服務端部署與維運指南（含 4 種模式詳配）](docs/DEPLOYMENT.md)
- [全端客戶端建置與簽章](docs/CLIENTS.md)
- [外掛系統與開發指南](docs/PLUGINS.md)
- [API 契約規範](spec/API_CONTRACT.md) · [互動設計規範](spec/UX_SPEC.md)
- [安全政策](SECURITY.md) · [貢獻指南](CONTRIBUTING.md)

---

## 授權條款

Copyright © 2026 RokBot contributors.

本專案採用 **[GNU AGPL-3.0-or-later + No Claude Exclusion Rider](LICENSE)**（`LicenseRef-AGPL-3.0-or-later-NoClaude`，[GNU AGPLv3](https://www.gnu.org/licenses/agpl-3.0.en.html)）授權，允許免費使用、自託管（含團隊與企業內部自用）、修改與分享；散佈或透過網路對外提供修改後的服務時，須依相同條款（含 No Claude Exclusion Rider）開源對應原始碼。如需免除 AGPL 傳染義務的商業授權（如閉源整合、白標散佈等），請透過倉庫頁面聯繫著作權人。

> **分支說明：** 目前 `main` 分支程式碼為 100% 自研並適用上述授權條款；歷史封存分支 `legacy-main` 仍保留其原有歷史授權。
