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
  <table>
    <tr>
      <th align="center" colspan="2">RokBot 0.3 發布宣傳片（最新主片）</th>
    </tr>
    <tr>
      <td align="center" colspan="2">
        <a href="https://rokbot.cosfoc.com/media/rokbot-intro-zh.mp4?v=0.3.0">
          <img src="docs/assets/intro-poster-zh.png" alt="點擊播放 RokBot 0.3 1080p 中文發布宣傳片（1:38）" width="88%" />
        </a><br />
        <a href="https://rokbot.cosfoc.com/media/rokbot-intro-zh.mp4?v=0.3.0">中文版 (1:38)</a> · <a href="https://rokbot.cosfoc.com/media/rokbot-intro.mp4?v=0.3.0">English (1:40)</a>
      </td>
    </tr>
    <tr>
      <th align="center">RokBot 0.2 宣傳片（歸檔）</th>
      <th align="center">RokBot 0.1 基礎介紹片（歸檔）</th>
    </tr>
    <tr>
      <td align="center" width="50%">
        <a href="https://rokbot.cosfoc.com/media/rokbot-intro-v02-zh.mp4?v=0.2.0">
          <img src="docs/assets/intro-poster-v02-zh.png" alt="點擊播放 RokBot 0.2 1080p 中文產品宣傳片（1:22）" width="100%" />
        </a><br />
        <a href="https://rokbot.cosfoc.com/media/rokbot-intro-v02-zh.mp4?v=0.2.0">中文版 (1:22)</a> · <a href="https://rokbot.cosfoc.com/media/rokbot-intro-v02.mp4?v=0.2.0">English (1:24)</a>
      </td>
      <td align="center" width="50%">
        <a href="https://rokbot.cosfoc.com/media/rokbot-intro-v1-zh.mp4?v=1.0">
          <img src="docs/assets/intro-poster-v1-zh.png" alt="點擊播放 RokBot 0.1 1080p 中文基礎介紹片（1:31）" width="100%" />
        </a><br />
        <a href="https://rokbot.cosfoc.com/media/rokbot-intro-v1-zh.mp4?v=1.0">中文版 (1:31)</a> · <a href="https://rokbot.cosfoc.com/media/rokbot-intro-v1.mp4?v=1.0">English (1:32)</a>
      </td>
    </tr>
  </table>
  <p><strong>▶ 點擊任意封面播放 1080p 宣傳片</strong> — 或前往 <a href="https://rokbot.cosfoc.com/#video">官網播放頁觀看全部三部影片</a></p>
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

- **📞 主動語音來電 & 搶話不斷句**：Bot 可在授權後主動打來語音電話（桌面/手機雙端接聽）；支援即時搶話打斷並保留完整開場詞，獨立語音 Worker 避免背景重任務拖慢通話；搭配頂部穿透 **CallBar**、語音喊停、斷線重撥、iOS 硬體回音消除與串流聽寫。
- **⚡ 背景 Worker 不堵塞 & 穩態任務膠囊**：透過背景 Worker（`DispatchWorkerTask` / `spawn_subagent`）執行重工具，主聊始終保持秒回；約 200ms 完成 4 路執行中插話分流（繼續/改向/暫停/回答），並配備不閃爍的 **任務膠囊** 控制彈層隨時查看進度。
- **🎓 邊講邊畫教學 & 看屏記憶**：同一次操作同時錄製螢幕、語音口述與畫筆圈選箭頭，自動整理成可儲存試跑的技能草稿；通話中的看屏記憶會記住你剛才瀏覽過的網頁與數據。
- **🧩 智慧輪換小工具 & 動態島即時狀態**：**iOS WidgetKit** 與 **Android Glance** 提供 4×2 / 2×2 智慧輪換桌面小工具；背景進度與高風險審批同步顯示於 **iOS 動態島** 與 **Android 即時更新通知**。
- **💻 統一編碼工作台 & MCP 橋接**：桌面端與手機遠端統一接管程式設計工作階段（即時終端串流、Diff 審查與 ACP 協定），並提供 **統一 MCP Bridge** 設定面板，一處設定多端共享工具。
- **🖱️ 背景不搶滑鼠 CUA & 分機獨立授權**：基於 `trycua cua-driver`（`axPress`）在背景視窗直接點擊、填表與送出，不搶走滑鼠游標；配套依電腦獨立授權、`cua_batch` 急停卡與透明懸浮審批卡片。
- **🧠 99% KV 快取、多執行緒上下文 & Memory v2**：跨輪次前綴複用約 99%、本地首字延遲約 0.3 秒；主聊與背景工作執行緒採用獨立上下文視窗並支援依範圍壓縮，搭配 **Memory v2 與加密 Vault**、群聊 `@mention` 委派與 Markdown 記憶（`agents/<id>/memory/profile.md`，同步至 SQLite `memory_items` / `agent_memory` 並支援 FTS5 檢索；舊版 `log/*.md` 僅在遷移時合併）。
- **🎯 指點快問、沙盒雲端電腦 & 共享瀏覽器**：桌角常駐透明穿透懸浮 Bot（`Option + Space` 框選、`Tab` 秒切 Bot）；`boxd` 隔離 Linux 桌面內建 LibreOffice 與反偵測 Chromium，支援 **8 並行 Fork**、**noVNC 接管**、**共享瀏覽器**登入狀態同步與 Instabox **閒置 30 分鐘自動休眠**。
- **📄 畫布圖釘批註、7 檔定時 & 嚴格多租戶隔離**：區域/劃詞圖釘批註回傳改稿，內建 **VMPrint** 向量 PDF 與可選 **Oasis** 零截圖瀏覽，全六端 **7 檔視覺化定時任務**（告別手寫 Cron），附 `Cmd/Ctrl+L` 劃詞引用、FTS5 全文檢索、取消 25MB 上傳上限及資料面/控制面嚴格多租戶隔離。
- **🔀 OAuth 2.1 熱切換、六端真原生 & 增量 OTA**：混用 API Key 與 **OAuth 2.1 DCR**（最多 12 級備援與即時費用統計）；**Web**、**Electron 桌面端**、**原生 SwiftUI iOS**（TestFlight 公測）與 **原生 Jetpack Compose Android** 共享 **38 種語言**、背景秒重連、Tailcat 掃碼穿透、外掛平台 v2 與 Cloudflare R2 **`RBDELTA1` 增量 OTA**。

---

## 4 種彈性部署模式

RokBot 將控制面（`@rokbot/host`）與執行面（`box`）徹底解耦，從 1C512M 輕量主機到多機算力叢集皆能優雅運作。**所有核心 AI 能力在 4 種模式下皆 100% 可用**，並支援依 Bot 即時混搭切換。

| 模式（`ROKBOT_BOX_MODE`） | 最低 / 推薦規格 | 執行能力 | 適用場景 |
| :--- | :--- | :--- | :--- |
| **容器 Box**（`local`，預設） | `2C/4G` · 推薦 `4C/8G+` | 完整隔離 Linux Shell、GUI、Chromium/Playwright、noVNC、最多 8 個 Fork 桌面 | 大多數個人自託管與團隊環境 |
| **主機模式**（`host`） | `1C/512M–1G` · 推薦 `2C/2G+` | 直連主機工具鏈（免 Docker，預設工作區白名單與環境變數脫敏） | Mac mini / 閒置筆電 / 免 Docker 環境 |
| **遠端 Box 池**（`remote`） | Host `1C/512M` + Box `2C/4G+` | 透過內網 / Tailcat 調度 1 台或多台遠端 `boxd` / Instabox（支援**閒置 30 分鐘自動休眠**） | 低價 VPS 常駐 + 高效能主機 / 多租戶 |
| **No-Box 模式**（`none`） | `1C/512M` · 推薦 `1C/1G` | 停用服務端雲端執行；已配對的 RokBot 桌面端仍可執行授權本地工具 | 超低配 VPS / 純對話、語音與畫布協作 |

> **即時環境自適應：** 切換部署模式或從舊版 Host 遷移後，Bot 系統提示詞與可用工具集會自動即時適配目前執行環境。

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
| **指點快問與即時看屏** | **指點快問**、**懸浮 Bot**、**即時看屏通話條** & **共享瀏覽器** | 指點快問 & 通話條 | Web / 桌面端 | 桌面聊天 | CLI / 第三方應用 |
| **語音、畫布與向量 PDF** | 即時語音、**畫布圖釘批註**、**7 檔視覺化定時**、**行程內 VMPrint PDF** 與可選 **Oasis** | 原生語音、畫布批註、雲端匯出 | 可插拔 TTS/STT、Artifacts、MD 匯出 | 多模態語音、GenUI、一般瀏覽器 | 依賴通路 / 外掛 / 腳本 |
| **熱插拔外掛與觸發器** | **外掛平台 v2** — 熱重載、熱覆蓋、喚醒 Bot 觸發器與 `agy-remote` RPC | 閉源整合 | MCP 與應用連接器 | MCP、Composio 與 AG-UI | 20+ 訊息通路與技能 |
| **內網穿透與 OTA** | **Tailcat 掃碼穿透** & **`RBDELTA1` 增量 OTA**（Cloudflare CDN） | 雲端託管與自動更新 | 使用者自配 / 一般發版 | 使用者自配 / 一般發版 | 使用者自配 / 手動拉取 |
| **定價與授權** | 免費自託管（`AGPL-3.0-or-later + No Claude`）/ 可選商業授權 | 付費訂閱（閉源） | 免費自託管 / 雲端 `$15–$199+/月`（Apache-2.0） | 核心免費 / 雲端 `~$5/月起`（MIT） | 免費自託管（開源） |

---

## 工程基準評測（Benchmarks）

基於 `@rokbot/host` 內建可重現基準套件（`pnpm bench:host` 與 `pnpm bench:competitor`）的實測數據：

### Host 工程與 KV 快取基準（`bench:host`，61 項確定性用例）

| 指標 | 實測結果 | 說明 |
| :--- | :---: | :--- |
| **綜合總分與通過率** | **`89.41 / 100`** · **`61 / 61`** | `100.0%` 全部通過 · 5 大維度 **`P0 = 0、P1 = 0`** |
| **跨輪 KV 連續性** | **`97.3%` `warmAppendRatio`** | `214/220` 熱追加命中 · **平均 KV 命中 `95.4%`**（100K+ 續寫 `100.0%`、100K 懸崖 `99.4%`） |
| **TTFT 與 Host 開銷** | **`54 ms` P50 TTFT** · **`7 ms` P50 開銷** | `P95 TTFT = 519 ms` · `P95 Host 開銷 = 21 ms` · 16 輪長對話斜率 `0.00 ms/turn` |
| **五維度明細** | 任務 `89.34` · 響應 `89.94` · 快取 `85.51` | 產品細節 `93.76`（`8/8`）· 健壯與安全 `89.54`（`19/19`） |

### 5 家同場編碼基準比較（`bench:competitor`，`full11`，`PARITY=MATCH`）

統一模型與統一閘道端點（`codex/gpt-6.3-astra`，`--rokbot-single-host`，`Repo=OK`、`Canary=OK`）下 11 項程式設計、重構、大庫檢索、安全防注入與多輪場景橫評：

| Runner | 協定 | 通過 | 總耗時 (Wall) | 首動 / TTFT | 輸入 Tokens | KV 命中率 | 未快取輸入 | 輸出 | 實報費用 | 重複呼叫 |
| :--- | :---: | :---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :---: |
| **RokBot** | `openai` | **11/11** | **207.7s** *(10/11 最快)* | 4.45s / 7.85s *(**4.65s** #592後)* | **369,039** | 89.61% *(**92.06%** #592後)* | 38,336 | **3,912** | — | **0** |
| **Codex CLI** | `openai` | 11/11 | 290.9s | 1.69s / 6.83s | 753,980 | 79.16% | 157,094 | 4,559 | — | 0 |
| **Claude Code** | `anthropic` | 11/11 | 313.2s | 4.09s / 4.10s | 421,894 | **94.92%** | **21,453** | 8,153 | $0.438 | 0 |
| **OpenCode** | `openai` | 11/11 | 535.7s | 6.59s / 6.65s | 547,858 | 80.96% | 104,338 | 5,654 | — | 2 |
| **Oh My Pi (`omp`)** | `openai` | 7/11 *(4 逾時)* | 1,273.9s | 13.50s / 13.86s | 916,232 | 83.19% | 154,048 | 8,284 | $1.869 | 0 |

- **#592 前導文字即時推送優化（`codex/gpt-6.3-astra`，`full11`）**：RokBot 維持 **`11/11`** 全過，TTFT 降低 **40.7%**（`7,847 ms → 4,653 ms`），KV 命中率提升至 **`92.06%`**（未快取輸入降至 `32,264`）。
- **同費率參考成本比較（`auto/deepseek-v4.1-flash`，`full11`，`PARITY=MATCH`）**：5 家皆 `11/11` 通過；RokBot TTFT 全場最低（**`7,693 ms`** vs `8,227–40,938 ms`），統一參考成本 **`$0.0437`（`$0.00398/pass`）**，低於 Codex（`$0.0598` / `$0.00544`）、OpenCode（`$0.0478` / `$0.00435`）與 Claude（`$0.0444` / `$0.00403`），`omp` 為 `$0.0236`（`$0.00214/pass`）。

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

## 社群交流與友情連結

- **RokBot QQ 交流群**：群號 **`750656288`** · [點擊加入交流群](https://qun.qq.com/universal-share/share?ac=1&authKey=gORH354lqrMiX3k04g8qfJKAcWpikn%2Bn%2BFC2gFXSgbvjV2QpYHlCqdU%2F%2F7KKCPKi&busi_data=eyJncm91cENvZGUiOiI3NTA2NTYyODgiLCJ0b2tlbiI6IlQrSjYzME85UnM1THFvNDYwUWdqdnRwMUpoNjJiUjJwUkRLcUFzd1dQRlFndWpoNGNyQU9mc2dKb3R1YTZub0kiLCJ1aW4iOiI5NTEwNDI5MDUifQ%3D%3D&data=gfg-oBITsknPF-YGFRgYXqLusdSEzBcz82-x0usZYd87aXQUHN5MlGAuhy5Hknqk59wKpgzCjjygwwZsPLtpQA&svctype=4&tempid=h5_group_info) — 歡迎加入交流部署、使用問題與功能建議
- [**LINUX DO**](https://linux.do) — 新的理想型技術社群
