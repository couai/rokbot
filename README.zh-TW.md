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
    <a href="https://testflight.apple.com/join/fkxkCeAz"><img src="https://img.shields.io/badge/TestFlight-iOS%20公測-0A84FF?style=flat-square" alt="iOS TestFlight 公測" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/License-AGPL--3.0--or--later%20%2B%20No%20Claude-111111?style=flat-square" alt="License" /></a>
    <a href="LICENSE#no-claude-exclusion-rider"><img src="https://img.shields.io/badge/Rider-No%20Claude-DC2626?style=flat-square" alt="No Claude Rider" /></a>
    <img src="https://img.shields.io/badge/Platforms-Web%20%7C%20macOS%20%7C%20Windows%20%7C%20Linux%20%7C%20iOS%20%7C%20Android-0A84FF?style=flat-square" alt="Platforms" />
  </p>
</div>

<h3 align="center">把一支「跑在自己伺服器上的 AI 團隊」裝進口袋——會思考、會動手、自帶雲端電腦、六端原生絲滑。</h3>

**RokBot** 不是又一個聊天外殼，而是一套完整自研、可私有部署的 **多 Bot 協作 AI 作業系統**。替每個 Bot 賦予獨立身分、持久化 Markdown 記憶、專屬模型路由（支援 **API Key + OAuth 免重啟熱切換 + 最多 12 級備援**）以及按需選配的 Linux 沙盒雲端電腦——再透過打磨至 **Grok Bot 水準**的 **Web、macOS、Windows、Linux、原生 iOS（SwiftUI）與原生 Android（Jetpack Compose）**，隨時隨地協作、語音通話、接管畫面與審批高風險操作。

> **3 種方式立刻體驗**
> - 🌐 **零安裝線上展示**：[rokbot.cosfoc.com](https://rokbot.cosfoc.com) 直接體驗真實桌面與行動工作台
> - ⚡ **一行指令全螢幕 TUI**：`npx rokbot`（零依賴，引導式管理部署、模型、Bot、Box 模式與 Tailcat）
> - 🐳 **Docker Compose 一鍵部署**：`cd box && docker compose up -d --build`（Host + Linux 桌面沙盒）

---

## 產品展示

<div align="center">
  <a href="https://rokbot.cosfoc.com/media/rokbot-intro-zh.mp4?v=0.1.25-studio2">
    <img src="docs/assets/intro-poster-zh.png" alt="點擊播放 RokBot 1080p 中文產品宣傳片（1:31）" width="90%" />
  </a>
  <p><strong>▶ 點擊上方封面立即播放 1080p 宣傳片</strong> — <a href="https://rokbot.cosfoc.com/media/rokbot-intro-zh.mp4?v=0.1.25-studio2">中文版 (1:31)</a> · <a href="https://rokbot.cosfoc.com/media/rokbot-intro.mp4?v=0.1.25-studio2">English (1:32)</a> · <a href="https://rokbot.cosfoc.com/#video">官網播放頁</a></p>
</div>

| 桌面端工作台 | 行動端原生體驗 |
| :---: | :---: |
| <img src="docs/assets/demo.webp" alt="RokBot 桌面端展示" width="540" /> | <img src="docs/assets/demo-mobile.webp" alt="RokBot 行動端展示" width="215" /> |

*實機錄製：多角色 Bot（`Nova`、`Atlas`、`Pixel`、`Scout`）、互動表單卡片、程式碼高亮、OAuth 模型路由與統一外掛市集。*

<details>
<summary>更多介面截圖（桌面端、行動端、畫布、用量分析與外掛市集）</summary>

| 桌面端工作台 | 行動端對話 | 行動端 Bot 清單 |
| :---: | :---: | :---: |
| <img src="docs/assets/screenshots/zh-TW/desktop-chat.webp" width="380" alt="桌面端工作台（繁體中文）" /> | <img src="docs/assets/screenshots/zh-TW/mobile-chat.webp" width="175" alt="行動端對話（繁體中文）" /> | <img src="docs/assets/screenshots/zh-TW/mobile-workspace.webp" width="175" alt="行動端 Bot 清單（繁體中文）" /> |

| 互動式畫布 | 模型用量分析 | 外掛市集 |
| :---: | :---: | :---: |
| <img src="docs/assets/screenshots/zh-TW/canvas-share.webp" width="260" alt="互動式畫布（繁體中文）" /> | <img src="docs/assets/screenshots/zh-TW/usage-analytics.webp" width="260" alt="模型用量分析（繁體中文）" /> | <img src="docs/assets/screenshots/zh-TW/plugins-marketplace.webp" width="260" alt="外掛市集（繁體中文）" /> |

</details>

---

## 為什麼你會愛上 RokBot？

- **🤖 真正會協作的多 Bot 團隊與持久記憶**：有機輪廓動態頭像、群聊 `@mention` 委派、人類可讀的 Markdown 記憶（`profile.md` + `log/*.md`）、主動關懷提醒與無損上下文壓縮。
- **🖥️ 有手有眼，真能做事的沙盒雲端電腦（`boxd`）**：隔離的 Debian Linux 桌面容器，內建 Chromium/Playwright、最多 **8 個並行 Fork 桌面**與全端觸控 **noVNC 即時接管**，搭配審批卡片、保險箱隔離與自動審查。
- **📄 行程內向量 PDF & 零截圖瀏覽器**：內建 **VMPrint** 直接生成出版級中英文向量 PDF（**No-Box 模式同樣可用**）；可選 **Oasis** 解鎖 L1 零截圖瀏覽（0 視覺 Token），依「搜尋 → Oasis → 雲端 Chromium → 桌面 GUI」自動升級排程。
- **🔀 任意模型，OAuth 免重啟熱切換 + 12 級備援**：混用 API Key 與 **OAuth 直接登入**（OpenAI、Claude、Gemini、GitHub Copilot、Qwen 與自訂端點），依 Bot **免重啟即時切換**並統計 Token 與費用。
- **📱 六端真正原生打磨，告別粗糙網頁套殼**：**Web**、**Electron 桌面端**、**原生 SwiftUI iOS** 與 **原生 Jetpack Compose Android** 共用統一協議與設計權杖，內建 **38 種語言**、震動回饋與 Cloudflare R2 CDN **`RBDELTA1` 增量 OTA**。
- **🎙️ 即時語音、互動畫布與程式碼工作台**：低延遲 VAD 語音通話與氣泡內轉寫、可分享的 HTML/JS **互動畫布（Canvas）**，以及內建 **Coding Workbench**（Codex / Claude Code + Git Diff）。
- **🧩 熱插拔外掛平台 v2 & `agy-remote`**：支援第三方 HTTPS 登錄檔、熱重載、**熱覆蓋內建外掛（一鍵還原）**與**跨外掛自動喚醒 Bot 觸發器**；官方 **`agy-remote`** 將本機 Antigravity 桌面端深度橋接到對話內。
- **🔐 零公網暴露 Tailcat 穿透 + `npx rokbot` TUI**：原生加密 P2P 內網穿透（掃碼配對，免公網 IP 與連接埠轉發），搭配零依賴全螢幕終端介面一站管理部署、模型、Bot 與診斷。

---

## 4 種彈性部署模式

RokBot 將控制面（`@rokbot/host`）與執行面（`box`）徹底解耦，從 1C512M 輕量主機到多機算力叢集皆能優雅運作。**所有核心 AI 能力在 4 種模式下皆 100% 可用**，並支援依 Bot 即時混搭切換。

| 模式（`ROKBOT_BOX_MODE`） | 最低 / 推薦規格 | 執行能力 | 適用場景 |
| :--- | :--- | :--- | :--- |
| **容器 Box**（`local`，預設） | `2C/4G` · 推薦 `4C/8G+` | 完整隔離 Linux Shell、GUI、Chromium/Playwright、noVNC、最多 8 個 Fork 桌面 | 大多數個人自託管與團隊環境 |
| **主機模式**（`host`） | `1C/512M–1G` · 推薦 `2C/2G+` | 直連主機工具鏈（免 Docker，預設工作區白名單與環境變數脫敏） | Mac mini / 閒置筆電 / 免 Docker 環境 |
| **遠端 Box 池**（`remote`） | Host `1C/512M` + Box `2C/4G+` | 透過內網 / Tailcat 調度 1 台或多台遠端 `boxd`，能力與容器 Box 一致 | 低價 VPS 常駐 + 高效能主機 / 多租戶 |
| **No-Box 模式**（`none`） | `1C/512M` · 推薦 `1C/1G` | 停用服務端雲端執行；已配對的 RokBot 桌面端仍可執行授權本地工具 | 超低配 VPS / 純對話、語音與畫布協作 |

記憶體參考、安全護欄、環境變數與遠端 Box 註冊詳見 [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)。

---

## 同類產品比較

依據公開文件與產品定位的客觀比較（截至 2026 年 12 月）：

| 項目 | **RokBot** | **Grok Bot** | **Rakazo** | **OpenBot** *(CopilotKit)* | **OpenClaw** |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **部署與資料自主** | 自託管（**4 種彈性模式**） | 僅雲端 SaaS | 自託管（Docker）/ 雲端 | 本機 / Docker / K8s / 雲端 | 自託管（本機 / VPS） |
| **多 Bot 與記憶** | 獨立角色、群聊與 Markdown 記憶 | 多 Bot 並行與委派 | 角色範本與共享記憶 | 結構化團隊與頻道 | 工作階段路由與 Markdown |
| **沙盒雲端電腦** | `boxd` Linux GUI + **noVNC** + **8 Fork** | 持久雲端虛擬機 | Docker / E2B / Daytona | 沙盒瀏覽器與 Shell | 主機 / 容器 Shell |
| **全端原生與體驗打磨** | **六端真原生** · **對齊 Grok Bot 水準** · **成熟 SwiftUI & Compose** | 消費級標竿 + Slack/Teams/X | 行動端體驗仍較粗糙 | 行動端體驗仍較粗糙 | 依賴第三方聊天軟體 + Web/CLI |
| **模型路由與 OAuth** | API Key + **OAuth 熱切換 + 12 級備援** | 封閉（僅 xAI） | BYOM（API Key + Ollama） | BYOM + 訂閱接入 + AG-UI | BYOM（API Key + Ollama） |
| **語音、畫布與向量 PDF** | 即時語音、互動畫布、**行程內 VMPrint PDF** 與可選 **Oasis** 零截圖 | 原生語音、有限畫布、雲端匯出 | 可插拔 TTS/STT、Artifacts、MD 匯出 | 多模態語音、GenUI、一般瀏覽器 | 依賴通路 / 外掛 / 腳本 |
| **熱插拔外掛與觸發器** | **外掛平台 v2** — 熱重載、熱覆蓋、喚醒 Bot 觸發器與 `agy-remote` RPC | 閉源整合 | MCP 與應用連接器 | MCP、Composio 與 AG-UI | 20+ 訊息通路與技能 |
| **內網穿透與 OTA** | **Tailcat 掃碼穿透** & **`RBDELTA1` 增量 OTA**（Cloudflare CDN） | 雲端託管與自動更新 | 使用者自配 / 一般發版 | 使用者自配 / 一般發版 | 使用者自配 / 手動拉取 |
| **定價與授權** | 免費自託管（`AGPL-3.0-or-later + No Claude`）/ 可選商業授權 | 付費訂閱（閉源） | 免費自託管 / 雲端 `$15–$199+/月`（Apache-2.0） | 核心免費 / 雲端 `~$5/月起`（MIT） | 免費自託管（開源） |

---

## 快速開始

**下載與入口**：[官方網站與線上展示](https://rokbot.cosfoc.com) · [GitHub Releases 安裝檔](https://github.com/hongfaqiu/rokbot/releases/latest) · [iOS TestFlight 公測](https://testflight.apple.com/join/fkxkCeAz) · [Cloudflare R2 增量更新站](https://updates.rokbot.cosfoc.com/)

### 方式一：零克隆 `npx rokbot` 全螢幕 TUI（推薦）

```bash
npx rokbot                                               # 開啟互動式全螢幕 TUI
npx rokbot init --mode native --box-mode host --start    # 主機模式（免 Docker）
npx rokbot init --mode native --box-mode none --start    # 超輕量 No-Box（1C/512M–1G）
npx rokbot init --mode docker --box-mode local --start   # Docker 全功能容器 Box
```

### 方式二：Docker Compose 一鍵部署（Host + Box）

```bash
cd box && docker compose up -d --build
```

預設工作台與管理後台：`http://127.0.0.1:18990`（`/web/`、`/admin/`）。

連接埠、環境變數、Tailcat 與遠端 Box 設定見 [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)；原始碼建置與客戶端簽章見 [docs/CLIENTS.md](docs/CLIENTS.md)。

---

## 文件導覽

- [系統架構說明](docs/ARCHITECTURE.md) · [服務端部署與維運（4 種模式）](docs/DEPLOYMENT.md) · [舊版 Host 遷移指南](docs/MIGRATION.md)
- [全端客戶端建置與簽章](docs/CLIENTS.md) · [外掛系統與開發指南](docs/PLUGINS.md)
- [API 契約規範](spec/API_CONTRACT.md) · [互動設計規範](spec/UX_SPEC.md)
- [安全政策](SECURITY.md) · [貢獻指南](CONTRIBUTING.md)

---

## 授權條款

Copyright © 2026 RokBot contributors.

本專案採用 **[GNU AGPL-3.0-or-later + No Claude Exclusion Rider](LICENSE)**（`LicenseRef-AGPL-3.0-or-later-NoClaude`，[GNU AGPLv3](https://www.gnu.org/licenses/agpl-3.0.en.html)）授權，允許免費使用、自託管（含團隊與企業內部自用）、修改與分享；散佈或對外提供網路服務時，須依相同條款（含 No Claude Exclusion Rider）開源對應原始碼。如需免除 AGPL 傳染義務的商業授權，請透過倉庫頁面聯繫著作權人。

> **分支說明：** 目前 `main` 分支程式碼為 100% 自研並適用上述授權條款；封存分支 `legacy-main` 保留其原有歷史授權。

---

## 友情連結

- [**LINUX DO**](https://linux.do) — 新的理想型技術社群
