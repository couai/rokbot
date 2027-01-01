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

基於 `@rokbot/host` 內建可重現基準套件（`origin/main` `26e53b5e`，`2027-01-01`；`pnpm bench:host`、`pnpm bench:arch` 與 `pnpm bench:competitor`）的實測數據：

### 確定性 Host 協定與不變量回歸門檻（`bench:host`，63 項確定性用例）

> **口徑說明：** `bench:host` 屬於**確定性協定與不變量回歸門檻**——其中的 loopback mock TTFT 與估算 KV 命中率用於衡量 Host 自身開銷與前綴連續性，**不代表真實 LLM 品質或終端使用者實際延遲**。純行程內用例排除了 `null` 延遲，不再套用人工 `60` 分懲罰。

| 指標 | 實測結果 | 說明 |
| :--- | :---: | :--- |
| **綜合總分與通過率** | **`86.39 / 100`** · **`63 / 63`** | `100.0%` 全部通過 · 5 大維度 **`P0 = 0、P1 = 0`** |
| **跨輪 KV 連續性** | **`94.5%` `warmAppendRatio`** | `241/255` 熱追加命中 · **估算平均 KV 命中 `95.8%`**（`long-context-100k-cache-cliff` 在 `maxPromptTokens=24,819` 下：`93.1`、續寫命中 `99.5%`、`0/0/0` 斷裂；`memory-retrieval-quality-recall`：`91.5`、`11` 次成對工具呼叫） |
| **TTFT 與 Host 開銷（mock loopback）** | **`50 ms` P50 TTFT** · **`9 ms` / `36 ms` P50/P95** | 基於確定性 loopback mock 測得的 Host 自身開銷 |
| **五維度明細** | 任務 `88.71`（`13/13`）· 響應 `80.54`（`10/10`）· 快取 `83.06`（`13/13`） | 產品細節 `93.57`（`8/8`）· 健壯與安全 `89.99`（`19/19`） |
| **架構與長駐記憶體檢查（`bench:arch`）** | **`6` / `0` 循環 SCC** | `6` 靜態 / `0` 動態循環 SCC · 5 連線 WAL 競爭 `p50=0.0138ms` · 100 輪長駐記憶體 `Δ 0.0227 MiB` |

### 5 家多輪同場競品比較（`bench:competitor`，`full11`，`--runs 3`，`PARITY=MATCH`）

同一模型（`codex/gpt-6.3-astra`）、同一閘道與同一執行參數（`PARITY=MATCH (MIXED_API_FORMATS: anthropic, openai, openai-responses)`，`--runs 3`，`--warmup`，`--schedule interleaved`，`--concurrency 5`，`--timeout-ms 120000`，`2026-12-31`）下 11 項程式設計、重構、大庫檢索、安全防注入與多輪場景橫評：

> **完整揭露：** RokBot 使用 `--rokbot-single-host`、生產預設 `streamingReplies: false` 與受限檔案工具集（允許 `10` 個工具，停用 shell；所有 runner 皆由獨立驗證器執行測試）。面向使用者的 `First ms` 剔除了隱藏 `tool-progress` 心跳；`Post-Init First` 對 CLI 扣除了 `cliInitMs`（RokBot 不含 Host 啟動時間）。`Ref. USD` 對全部 5 家統一套用同一份示例標準 API 費率表（每百萬 tokens：未快取輸入 `$8` / 快取讀取 `$0.40` / 寫入 `$10` / 輸出 `$40`，OpenCode 將 `reasoningTokens` 計入輸出；Claude 累計續跑差值後的自報 0.5× 表格為總計 `$1.262`）。`重複呼叫` 在全部 5 家之間按相同口徑統計完全重複的工具呼叫。

| Runner | 協定 | 通過 | 通過中位耗時 *(單輪 p50 / IQR；總計)* | E2E 首動 / Post-Init / TTFT | 單輪輸入 *(總計)* | KV 命中率中位 *(warm `fkv`)* | 輸出 | 單輪 Ref. USD *(總計 · 單通過)* | 重複呼叫 |
| :--- | :---: | :---: | ---: | ---: | ---: | ---: | ---: | ---: | :---: |
| **RokBot** | `openai` | **33/33** *(100.0%)* | **11.8s** *(138.6s IQR 5.9s；424.4s)* | **2.77s** / 2.18s / 4.73s | **304,691** *(924,679)* | 87.66% *(87.09% 彙總；95.55% warm)* | 10,496 | **$0.550** *($1.697 · **$0.0514/pass**)* | **0** |
| **Codex CLI** | `openai-responses` | **33/33** *(100.0%)* | 18.3s *(228.5s IQR 6.4s；696.8s)* | 4.06s / 3.08s / 4.06s | 771,269 *(2,334,957)* | 80.60% *(80.55% 彙總)* | 13,651 | $1.625 *($4.931 · $0.1494/pass)* | **0** |
| **Claude Code** | `anthropic` | 32/33 *(97.0%，1 失敗)* | 25.7s *(260.1s IQR 10.8s；782.8s)* | 3.28s / 2.81s / **3.28s** | 416,724 *(1,284,530)* | **94.90%** *(89.48% 彙總；94.53% warm)* | 24,598 | $0.704 *($2.524 · $0.0789/pass)* | **0** |
| **OpenCode** | `openai` | 32/33 *(97.0%，1 失敗)* | 52.8s *(584.0s IQR 188.9s；1,490.9s)* | 7.42s / **1.93s** / 7.42s | 568,339 *(1,672,853)* | 80.61% *(80.88% 彙總；96.51% warm)* | 17,533 | $1.283 *($3.804 · $0.1189/pass)* | 7 |
| **Oh My Pi (`omp`)** | `openai` | 17/33 *(51.5%，1 失敗，15 逾時)* | 27.3s *(746.7s IQR 5.8s；2,251.0s)* | 8.05s / 7.37s / 8.39s | 860,955 *(2,534,575)* | 83.51% *(82.74% 彙總；96.75% warm)* | 23,640 | $1.742 *($5.284 · $0.3108/pass)* | **0** |

- **核心結論：** 按統一 `Ref. USD` 計算，RokBot 比 Claude **便宜 32.8%**（`$1.697` vs `$2.524`），比 Codex **便宜 65.6%**，比 OpenCode **便宜 55.4%**，並在 11/11 項場景取得最快耗時、在 10/11 項場景取得最低輸入；Claude 在對話 TTFT（`3.28s` vs `4.73s`）與彙總 KV 命中率（`89.48%` vs `87.09%`）上領先。OpenCode 的 CLI 啟動耗時約佔其 E2E 首動時間的 `~74%`（`7.42s` vs `1.93s` Post-Init）。

### 5 家留出集多語言基準（`bench:competitor`，`realworld`，`--runs 2`，`--seed 2026`，`PARITY=MATCH`）

6 項帶隨機種子的任務（每家共 12 次嘗試）：嚴格 TypeScript 聯合型別遷移、Python 3 CSV/Decimal 管線（三層沙盒驗證）、5 次提交的 Git 回歸二分定位、中英雙語規範結帳修復、非同步/`AbortSignal` 並行除錯以及 BOM/截斷 JSONL 堆疊排障。

| Runner | 協定 | 通過 | 通過中位耗時 *(單輪)* | 單輪輸入 | Ref. USD 總計 *(單通過)* | 重複呼叫 |
| :--- | :---: | :---: | ---: | ---: | ---: | :---: |
| **RokBot** | `openai` | **10/12** *(83.3%)* | **23.3s** *(142.9s)* | **157,839** | **$1.057** *(**$0.1057/pass**)* | **0** |
| **Claude Code** | `anthropic` | **10/12** *(83.3%)* | 61.2s *(426.8s)* | 400,911 | $1.986 *($0.1986/pass)* | 9 |
| **OpenCode** | `openai` | **10/12** *(83.3%)* | 80.4s *(468.1s)* | 319,936 | $1.917 *($0.1917/pass)* | 2 |
| **Codex CLI** | `openai-responses` | 8/12 *(66.7%)* | 39.4s *(237.6s)* | 425,098 | $2.092 *($0.2615/pass)* | **0** |
| **Oh My Pi (`omp`)** | `openai` | 4/12 *(33.3%，8 逾時)* | 76.7s *(754.7s)* | 515,490 | $2.497 *($0.6242/pass)* | **0** |

- 全部 5 家在 `rw-noisy-stacktrace-recovery` 上皆為 `0/2`（未見堆疊解析格式觸發 `TRIAGE_MISMATCH`）；在其餘 5 項多語言任務上，RokBot **`10/10`** 全過，5 項均排名最快且輸入最少，按 `Ref. USD` 比 Claude **節省 46.8%**。
- **DeepSeek 同模型橫評（`auto/deepseek-v4.1-flash`，`full11`，`--runs 3`，`PARITY=MATCH`，`2027-01-01`）：** RokBot 以 **`33/33`**（`100.0%`）並列通過率第一（Claude、Codex 與 OpenCode 同為 `33/33`，`omp` 為 `32/33`），並拿下 E2E 首動（**`1,111 ms`** vs `1,452–4,899 ms`）、對話 TTFT（**`3,128 ms`** vs `6,013–26,922 ms`）、最低總輸入（**`712,104`** vs `853,147–2,232,795`，未命中 `58,920`）與最低統一 `Ref. USD` 成本（**`$0.0635`** / **`$0.00192/pass`**，對比 `omp` `$0.0716` / `$0.00224/pass`、Claude `$0.0959` / `$0.00291/pass`、OpenCode `$0.1288` / `$0.00390/pass`、Codex `$0.1749` / `$0.00530/pass`）四項第一，彙總 KV 命中率達 **`91.73%`** 且 **`0` 重複呼叫**。Claude 取得最快通過中位耗時（**`7.3s`** vs RokBot `8.5s`、`omp` `9.7s`、Codex `10.2s`、OpenCode `29.5s`），`omp` 取得最高彙總 KV 命中（**`95.93%`**）。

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
