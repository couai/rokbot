<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/screenshots/ja/banner-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/screenshots/ja/banner-light.png" />
    <img src="docs/assets/screenshots/ja/banner-light.png" alt="RokBot — プライベート マルチ Bot AI ワークスペース" width="100%" />
  </picture>

  <p>
    <a href="README.md">English</a> ·
    <a href="README.zh-CN.md">简体中文</a> ·
    <a href="README.zh-TW.md">繁體中文</a> ·
    <strong>日本語</strong> ·
    <a href="README.ko.md">한국어</a>
  </p>

  <p>
    <a href="https://rokbot.cosfoc.com"><img src="https://img.shields.io/badge/Website-rokbot.cosfoc.com-0A84FF?style=flat-square" alt="公式サイト" /></a>
    <a href="https://github.com/hongfaqiu/rokbot/releases/latest"><img src="https://img.shields.io/badge/Releases-フルインストーラー-111111?style=flat-square" alt="GitHub Releases" /></a>
    <a href="https://testflight.apple.com/join/fkxkCeAz"><img src="https://img.shields.io/badge/TestFlight-iOS%20公開ベータ-0A84FF?style=flat-square" alt="iOS TestFlight" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/License-AGPL--3.0--or--later%20%2B%20No%20Claude-111111?style=flat-square" alt="License" /></a>
    <a href="LICENSE#no-claude-exclusion-rider"><img src="https://img.shields.io/badge/Rider-No%20Claude-DC2626?style=flat-square" alt="No Claude Rider" /></a>
    <img src="https://img.shields.io/badge/Platforms-Web%20%7C%20macOS%20%7C%20Windows%20%7C%20Linux%20%7C%20iOS%20%7C%20Android-0A84FF?style=flat-square" alt="Platforms" />
  </p>
</div>

<h3 align="center">自分のサーバー上で常時動く AI チームをポケットに——実コンピュータ・最高水準の UX・6 プラットフォーム完全ネイティブ。</h3>

**RokBot** は単なるチャットラッパーではなく、ゼロから自社開発されたセルフホスト型 **マルチ Bot AI オペレーティングシステム** です。各 Bot に役割・永続 Markdown メモリ・専用モデルルーティング（**API キー + OAuth ホットリロード + 最大 12 段フォールバック**）・サンドボックス Linux コンピュータを与え、**Web / macOS / Windows / Linux / ネイティブ iOS (SwiftUI) / ネイティブ Android (Jetpack Compose)** の 6 環境で、**Grok Bot 水準の洗練された操作感**で協働できます。

> **今すぐ試す 3 つの方法**
> - 🌐 **ライブデモ**：[rokbot.cosfoc.com](https://rokbot.cosfoc.com) でインストール不要のまま体験
> - ⚡ **クローン不要の全画面 TUI**：`npx rokbot`（ゼロ依存・セットアップ、モデル、Bot、Box モード、Tailcat を対話管理）
> - 🐳 **Docker Compose 一括起動**：`cd box && docker compose up -d --build`（Host + Linux サンドボックス）

---

## 製品デモ

<div align="center">
  <table>
    <tr>
      <th align="center" colspan="2">RokBot 0.3 Launch Film (Latest)</th>
    </tr>
    <tr>
      <td align="center" colspan="2">
        <a href="https://rokbot.cosfoc.com/media/rokbot-intro.mp4?v=0.3.0">
          <img src="docs/assets/intro-poster.png" alt="RokBot 0.3 1080p 製品紹介動画を再生 (1:40)" width="88%" />
        </a><br />
        <a href="https://rokbot.cosfoc.com/media/rokbot-intro.mp4?v=0.3.0">English (1:40)</a> · <a href="https://rokbot.cosfoc.com/media/rokbot-intro-zh.mp4?v=0.3.0">中文版 (1:38)</a>
      </td>
    </tr>
    <tr>
      <th align="center">RokBot 0.2 Film (Archive)</th>
      <th align="center">RokBot 0.1 Intro Film (Archive)</th>
    </tr>
    <tr>
      <td align="center" width="50%">
        <a href="https://rokbot.cosfoc.com/media/rokbot-intro-v02.mp4?v=0.2.0">
          <img src="docs/assets/intro-poster-v02.png" alt="RokBot 0.2 1080p 製品紹介動画を再生 (1:24)" width="100%" />
        </a><br />
        <a href="https://rokbot.cosfoc.com/media/rokbot-intro-v02.mp4?v=0.2.0">English (1:24)</a> · <a href="https://rokbot.cosfoc.com/media/rokbot-intro-v02-zh.mp4?v=0.2.0">中文版 (1:22)</a>
      </td>
      <td align="center" width="50%">
        <a href="https://rokbot.cosfoc.com/media/rokbot-intro-v1.mp4?v=1.0">
          <img src="docs/assets/intro-poster-v1.png" alt="RokBot 0.1 1080p 初版紹介動画を再生 (1:32)" width="100%" />
        </a><br />
        <a href="https://rokbot.cosfoc.com/media/rokbot-intro-v1.mp4?v=1.0">English (1:32)</a> · <a href="https://rokbot.cosfoc.com/media/rokbot-intro-v1-zh.mp4?v=1.0">中文版 (1:31)</a>
      </td>
    </tr>
  </table>
  <p><strong>▶ カバーをクリックして 1080p 動画を再生</strong> — <a href="https://rokbot.cosfoc.com/en/#video">公式サイトで全 3 本を視聴</a></p>
</div>

| デスクトップワークスペース | モバイルネイティブ体験 |
| :---: | :---: |
| <img src="docs/assets/demo.webp" alt="RokBot デスクトップデモ" width="540" /> | <img src="docs/assets/demo-mobile.webp" alt="RokBot モバイルデモ" width="215" /> |

*実環境で録画：専門 Bot（`Nova` / `Atlas` / `Pixel` / `Scout`）、対話型フォームカード、コードハイライト、OAuth ルーティング、プラグインマーケット。*

<details>
<summary>その他のスクリーンショット（デスクトップ・モバイル・Canvas・分析・プラグイン）</summary>

| デスクトップ | モバイルチャット | モバイル Bot 一覧 |
| :---: | :---: | :---: |
| <img src="docs/assets/screenshots/ja/desktop-chat.webp" width="380" alt="デスクトップ画面（日本語）" /> | <img src="docs/assets/screenshots/ja/mobile-chat.webp" width="175" alt="モバイルチャット（日本語）" /> | <img src="docs/assets/screenshots/ja/mobile-workspace.webp" width="175" alt="モバイル Bot 一覧（日本語）" /> |

| インタラクティブ Canvas | トークン使用量分析 | プラグインマーケット |
| :---: | :---: | :---: |
| <img src="docs/assets/screenshots/ja/canvas-share.webp" width="260" alt="インタラクティブ Canvas（日本語）" /> | <img src="docs/assets/screenshots/ja/usage-analytics.webp" width="260" alt="トークン使用量分析（日本語）" /> | <img src="docs/assets/screenshots/ja/plugins-marketplace.webp" width="260" alt="プラグインマーケット（日本語）" /> |

</details>

---

## RokBot が選ばれる理由

- **📞 能動的な音声着信 & 割り込み音声認識**：許可した Bot からデスクトップ/モバイルへ音声着信（オプトイン）。冒頭の言葉を欠かさない割り込み ASR と独立音声ワーカーで重作業中も通話が途切れず、透過 **CallBar**・通話中タスク停止・自動再接続・iOS ハードウェア AEC・ストリーミング音声入力にも対応。
- **⚡ 非ブロッキング背景ワーカー & タスクカプセル**：バックグラウンドワーカー（`DispatchWorkerTask` / `spawn_subagent`）で重作業を実行中もメインチャットは即返信。約 200ms の 4 方向割り込み振り分け（続行/方向転換/一時停止/回答）と、ちらつきのない **Task Capsule** コントロールを内蔵。
- **🎓 実演ティーチング & 画面視聴メモリ**：画面操作・音声説明・ペン描画/矢印注釈を同時録画し、保存・試走できるスキル下書きへ変換。通話中の画面視聴メモリで直前に確認したページや数値を覚えます。
- **🧩 スマート切替ウィジェット & ライブアクティビティ**：**iOS WidgetKit** / **Android Glance** の 4×2・2×2 切替ウィジェットを搭載。進行状況とワンタップ承認を **iOS Dynamic Island** と **Android Live Updates** に表示。
- **💻 統合 Coding Workbench & MCP Bridge**：デスクトップとモバイル遠隔から開発セッションを統一操作（ライブ端末ストリーム・差分レビュー・ACP 対応）。**Unified MCP Bridge** で一度設定したツールを複数クライアントで共有。
- **🖱️ バックグラウンド非干渉 CUA & コンピュータ別権限**：`trycua cua-driver`（`axPress`）でマウスカーソルを奪わず背面ウィンドウへ入力・送信。PC ごとの個別権限、`cua_batch` 停止カード、透過承認カード付き。
- **🧠 99% KV キャッシュ・マルチスレッド文脈 & Memory v2**：ターン間のプレフィックス再利用約 99%、ローカル TTFT 約 0.3 秒。メインとワーカーの独立スレッド＆範囲指定圧縮、**Memory v2 & 暗号化 Vault**、`@mention` 委任グループルーム、Markdown メモリ（`agents/<id>/memory/profile.md` を SQLite `memory_items` / `agent_memory` に同期・FTS5 検索対応。旧 `log/*.md` は移行時のみ統合）を統合。
- **🎯 Point & Chat・サンドボックス PC・共有ブラウザ**：透過浮遊 Bot（`Option + Space` 範囲選択、`Tab` 切替）。`boxd` 隔離 Linux に LibreOffice・ステルス Chromium・最大 **8 Fork**・**noVNC**・**共有ブラウザ**同期・Instabox **30 分アイドル自動スリープ**を搭載。
- **📄 Canvas ピン注釈・7 段階定時タスク・マルチテナント隔離**：ピン/領域/選択注釈の返送、内蔵 **VMPrint** ベクター PDF、任意の **Oasis** 閲覧、全 6 環境の **7 段階ビジュアル定時タスク**（Cron 不要）、`Cmd/Ctrl+L` 部分引用、FTS5 検索、25MB 制限廃止、データ面/制御面の厳格な隔離。
- **🔀 OAuth 2.1 ホットリロード・6 端完全ネイティブ・差分 OTA**：API キーと **OAuth 2.1 DCR**（最大 12 予備＆費用分析）、**38 言語**、高速再接続、Tailcat QR ペアリング、プラグイン基盤 v2、Cloudflare R2 **`RBDELTA1` 差分 OTA** に対応。

---

## 4 つの柔軟なデプロイモード

制御面（`@rokbot/host`）と実行面（`box`）を完全分離し、1C/512MB の超軽量 VPS から複数マシン構成まで柔軟に対応します。**すべてのコア AI 機能は全モードで 100% 利用可能**で、Bot 別にライブ混在できます。

| モード（`ROKBOT_BOX_MODE`） | 最小 / 推奨 | 実行機能 | 向いている用途 |
| :--- | :--- | :--- | :--- |
| **コンテナ Box**（`local`、推奨） | `2C/4G` · 推奨 `4C/8G+` | 隔離 Linux Shell、GUI、Chromium/Playwright、noVNC、最大 8 Fork デスクトップ | 一般的な個人セルフホスト・チーム運用 |
| **ホストマシン**（`host`） | `1C/512M–1G` · 推奨 `2C/2G+` | ホストのツール群を直接利用（Docker 不要、許可リスト & 環境変数除去） | Mac mini / 遊休ノート / Docker なし環境 |
| **リモート Box プール**（`remote`） | Host `1C/512M` + Box `2C/4G+` | LAN / Tailcat 経由で 1 台以上のリモート `boxd` / Instabox を接続（**30 分アイドル自動スリープ**） | 安価な VPS + 高性能 PC / マルチテナント |
| **No-Box**（`none`） | `1C/512M` · 推奨 `1C/1G` | サーバー側クラウド実行を無効化（ペアリング済み Desktop でローカル実行は可能） | 超軽量 VPS / チャット・音声・Canvas 中心 |

> **リアルタイム環境適応:** デプロイモードの切替や旧版 Host からの移行時、Bot のシステムプロンプトとツールセットは現在の実行環境にリアルタイムで自動適応します。

メモリ目安・安全策・環境変数・リモート Box 登録は [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) を参照してください。

---

## 他製品との比較

公開情報に基づく客観的な比較（2026 年 12 月時点）：

| 項目 | **RokBot** | **Grok Bot** | **Rakazo** | **OpenBot** *(CopilotKit)* | **OpenClaw** |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **ホスティング & データ主権** | セルフホスト（**4 モード対応**） | クラウド SaaS 専用 | セルフホスト / Cloud | ローカル / Docker / K8s / Cloud | セルフホスト |
| **マルチ Bot & メモリ** | 役割・ルーム・Markdown メモリ | 並列 Bot・委任 | テンプレート・共有学習 | チーム・チャンネル | セッション・Markdown |
| **サンドボックス PC** | `boxd` Linux GUI + **noVNC** + **8 Fork** | 永続クラウド VM | Docker / E2B / Daytona | ブラウザ・Shell | ホスト / コンテナ Shell |
| **ネイティブアプリ & UX** | **6 端真ネイティブ** · **Grok Bot 水準 UX** · **成熟した SwiftUI & Compose** | 消費者向け基準 + Slack/Teams/X | モバイルはまだ粗削り | モバイルはまだ粗削り | 外部チャット依存 + Web/CLI |
| **モデル柔軟性 & OAuth** | API キー + **OAuth 熱切替 + 12 予備** | クローズド（xAI のみ） | BYOM（API キー + Ollama） | BYOM + 既存サブスク + AG-UI | BYOM（API キー + Ollama） |
| **クイック質問 & 画面共有** | **Point & Chat**・**浮遊 Bot**・**画面共有 CallBar**・**共有ブラウザ** | Point & Chat・CallBar | Web / Desktop | Desktop チャット | CLI / 外部アプリ |
| **音声・Canvas・ベクター PDF** | リアルタイム音声、**Canvas ピン注釈**、**7 段階定時タスク**、**VMPrint PDF**、任意の **Oasis** | ネイティブ音声、Canvas 注釈、クラウド出力 | 差替 TTS/STT、Artifacts、MD 出力 | マルチモーダル音声、GenUI、標準ブラウザ | チャット / プラグイン / スクリプト |
| **プラグイン & トリガー** | **プラグイン基盤 v2** — ホットリロード・内蔵上書き・Bot 自動起動・`agy-remote` RPC | クローズド連携 | MCP・コネクタ | MCP・Composio・AG-UI | 20+ 連携・スキル |
| **リモート接続 & OTA** | **Tailcat + QR ペアリング** & **`RBDELTA1` 差分 OTA**（Cloudflare CDN） | ベンダー管理 | ユーザー設定 / 通常リリース | ユーザー設定 / 通常リリース | ユーザー設定 / 手動更新 |
| **価格 & ライセンス** | セルフホスト無料（`AGPL-3.0-or-later + No Claude`）/ 商用別 | 有料サブスク（プロプライエタリ） | 無料 / Cloud `$15–$199+/月`（Apache-2.0） | コア無料 / Cloud `~$5/月〜`（MIT） | 無料（オープンソース） |

---

## ベンチマーク（Benchmarks）

`@rokbot/host` 組み込みの再現可能なベンチマーク（`origin/main` `26e53b5e`、`2027-01-01`；`pnpm bench:host`、`pnpm bench:arch`、`pnpm bench:competitor`）の実測結果：

### 決定論的 Host プロトコル & 不変条件回帰ゲート（`bench:host`、63 ケース）

> **測定スコープ:** `bench:host` は**決定論的プロトコル & 不変条件回帰ゲート**です。ループバックモック TTFT と推定 KV ヒット率は Host オーバーヘッドとプレフィックス連続性を測定するものであり、**実 LLM の品質やエンドユーザー体感レイテンシではありません**。純粋なインプロセスケースでは、人工的な `60` 点ペナルティの代わりに `null` レイテンシを除外します。

| 指標 | 結果 | ハイライト |
| :--- | :---: | :--- |
| **総合スコア & 合格率** | **`86.39 / 100`** · **`63 / 63`** | `100.0%` 合格 · 全 5 軸で **`P0 = 0, P1 = 0`** |
| **ターン間 KV 連続性** | **`94.5%` `warmAppendRatio`** | `241/255` warm append · **推定平均 KV ヒット `95.8%`**（`long-context-100k-cache-cliff` / `maxPromptTokens=24,819`: `93.1`、後続ヒット `99.5%`、`0/0/0` breaks；`memory-retrieval-quality-recall`: `91.5`、`11` ペアツール呼び出し） |
| **TTFT & Host オーバーヘッド（モックループバック）** | **`50 ms` P50 TTFT** · **`9 ms` / `36 ms` P50/P95** | 決定論的ループバックモック上で計測された Host 負荷 |
| **5 軸内訳** | 完了 `88.71`（`13/13`）· 応答 `80.54`（`10/10`）· KV `83.06`（`13/13`） | 製品品質 `93.57`（`8/8`）· 堅牢性/安全 `89.99`（`19/19`） |
| **アーキテクチャ & 長時間メモリ（`bench:arch`）** | **`6` / `0` 循環 SCC** | 静的 `6` / 動的 `0` 循環 SCC · 5 接続 WAL 競合 `p50=0.0138ms` · 100 ターン常駐メモリ `Δ 0.0227 MiB` |

### 5 者マルチラン同条件比較（`bench:competitor`、`full11`、`--runs 3`、`PARITY=MATCH`）

同一モデル（`codex/gpt-6.3-astra`）・同一ゲートウェイ・同一実行パラメータ（`PARITY=MATCH (MIXED_API_FORMATS: anthropic, openai, openai-responses)`、`--runs 3`、`--warmup`、`--schedule interleaved`、`--concurrency 5`、`--timeout-ms 120000`、`2026-12-31`）での 11 シナリオ比較：

> **条件開示:** RokBot は `--rokbot-single-host`、本番既定の `streamingReplies: false`、スコープ制限付きファイルツール（許可 `10` ツール、shell 無効；全 runner のテストは独立検証器が実行）で計測しました。ユーザー向けの `First ms` からは非表示の `tool-progress` ping を除外しています。`Post-Init First` は CLI の `cliInitMs` を差し引いた値です（RokBot は Host 起動時間を除外）。`Ref. USD` は全 5 者に同一の例示 Standard API レート（100 万トークンあたり：非キャッシュ入力 `$8` / キャッシュ読取 `$0.40` / 書込 `$10` / 出力 `$40`；OpenCode は `reasoningTokens` を出力に加算；Claude の累積 resume 差分後の自己申告 0.5× 表では合計 `$1.262`）を適用しています。`重複` は全 5 者で同一の重複ツール呼び出しを統一集計しています。

| Runner | 形式 | 合格 | 合格中央値 Wall *(1 sweep p50 / IQR; 合計)* | E2E 初動 / Post-Init / TTFT | 入力 / Sweep *(合計)* | KV ヒット中央値 *(warm `fkv`)* | 出力 | Ref. USD / Sweep *(合計 · 1 合格)* | 重複 |
| :--- | :---: | :---: | ---: | ---: | ---: | ---: | ---: | ---: | :---: |
| **RokBot** | `openai` | **33/33** *(100.0%)* | **11.8s** *(138.6s IQR 5.9s; 424.4s)* | **2.77s** / 2.18s / 4.73s | **304,691** *(924,679)* | 87.66% *(87.09% 集計; 95.55% warm)* | 10,496 | **$0.550** *($1.697 · **$0.0514/pass**)* | **0** |
| **Codex CLI** | `openai-responses` | **33/33** *(100.0%)* | 18.3s *(228.5s IQR 6.4s; 696.8s)* | 4.06s / 3.08s / 4.06s | 771,269 *(2,334,957)* | 80.60% *(80.55% 集計)* | 13,651 | $1.625 *($4.931 · $0.1494/pass)* | **0** |
| **Claude Code** | `anthropic` | 32/33 *(97.0%, 1 失敗)* | 25.7s *(260.1s IQR 10.8s; 782.8s)* | 3.28s / 2.81s / **3.28s** | 416,724 *(1,284,530)* | **94.90%** *(89.48% 集計; 94.53% warm)* | 24,598 | $0.704 *($2.524 · $0.0789/pass)* | **0** |
| **OpenCode** | `openai` | 32/33 *(97.0%, 1 失敗)* | 52.8s *(584.0s IQR 188.9s; 1,490.9s)* | 7.42s / **1.93s** / 7.42s | 568,339 *(1,672,853)* | 80.61% *(80.88% 集計; 96.51% warm)* | 17,533 | $1.283 *($3.804 · $0.1189/pass)* | 7 |
| **Oh My Pi (`omp`)** | `openai` | 17/33 *(51.5%, 1 失敗, 15 TO)* | 27.3s *(746.7s IQR 5.8s; 2,251.0s)* | 8.05s / 7.37s / 8.39s | 860,955 *(2,534,575)* | 83.51% *(82.74% 集計; 96.75% warm)* | 23,640 | $1.742 *($5.284 · $0.3108/pass)* | **0** |

- **要点:** 統一 `Ref. USD` では、RokBot は Claude より **32.8% 安価**（`$1.697` vs `$2.524`）、Codex より **65.6% 安価**、OpenCode より **55.4% 安価**で、11/11 シナリオで最速、10/11 シナリオで最小入力を達成しました。Claude はチャット TTFT（`3.28s` vs `4.73s`）と集計 KV ヒット率（`89.48%` vs `87.09%`）で優勢でした。OpenCode の CLI 起動時間は E2E 初動の約 `~74%` を占めます（`7.42s` vs `1.93s` Post-Init）。

### 5 者ホールドアウト多言語スイート（`bench:competitor`、`realworld`、`--runs 2`、`--seed 2026`、`PARITY=MATCH`）

6 つのシード付きタスク（各 runner 12 試行）：厳格な TypeScript union 移行、Python 3 CSV/Decimal パイプライン（3 層サンドボックス検証）、5 コミット Git 回帰 bisect、中国語バイリンガル仕様チェックアウト修正、非同期/`AbortSignal` 並行性デバッグ、BOM/切り詰め JSONL スタックトレース調査。

| Runner | 形式 | 合格 | 合格中央値 Wall *(1 sweep)* | 入力 / Sweep | Ref. USD 合計 *(1 合格)* | 重複 |
| :--- | :---: | :---: | ---: | ---: | ---: | :---: |
| **RokBot** | `openai` | **10/12** *(83.3%)* | **23.3s** *(142.9s)* | **157,839** | **$1.057** *(**$0.1057/pass**)* | **0** |
| **Claude Code** | `anthropic` | **10/12** *(83.3%)* | 61.2s *(426.8s)* | 400,911 | $1.986 *($0.1986/pass)* | 9 |
| **OpenCode** | `openai` | **10/12** *(83.3%)* | 80.4s *(468.1s)* | 319,936 | $1.917 *($0.1917/pass)* | 2 |
| **Codex CLI** | `openai-responses` | 8/12 *(66.7%)* | 39.4s *(237.6s)* | 425,098 | $2.092 *($0.2615/pass)* | **0** |
| **Oh My Pi (`omp`)** | `openai` | 4/12 *(33.3%, 8 TO)* | 76.7s *(754.7s)* | 515,490 | $2.497 *($0.6242/pass)* | **0** |

- 全 5 者が `rw-noisy-stacktrace-recovery` で `0/2`（未知スタックトレース解析形式による `TRIAGE_MISMATCH`）でした。残り 5 つの多言語タスクでは RokBot が **`10/10`** 合格、全 5 タスクで最速・最小入力、Claude より **46.8% 安価**（`Ref. USD`）でした。
- **DeepSeek 同一モデル比較（`auto/deepseek-v4.1-flash`、`full11`、`--runs 3`、`PARITY=MATCH`、`2027-01-01`）:** RokBot は **`33/33`**（`100.0%`）で通過率トップタイ（Claude・Codex・OpenCode も `33/33`、`omp` は `32/33`）、さらに E2E First（**`1,111 ms`** vs `1,452–4,899 ms`）、チャット TTFT（**`3,128 ms`** vs `6,013–26,922 ms`）、最小総入力（**`712,104`** vs `853,147–2,232,795`、非キャッシュ `58,920`）、最小統一 `Ref. USD` コスト（**`$0.0635`** / **`$0.00192/pass`** vs `omp` `$0.0716` / `$0.00224/pass`、Claude `$0.0959` / `$0.00291/pass`、OpenCode `$0.1288` / `$0.00390/pass`、Codex `$0.1749` / `$0.00530/pass`）の 4 冠を達成し、集計 KV ヒット率 **`91.73%`**・重複 **`0`** を記録しました。通過中央値時間は Claude（**`7.3s`** vs RokBot `8.5s`、`omp` `9.7s`、Codex `10.2s`、OpenCode `29.5s`）、集計 KV ヒット率は `omp`（**`95.93%`**）が首位でした。

---

## クイックスタート

**ダウンロード**：[公式サイト & ライブデモ](https://rokbot.cosfoc.com) · [GitHub Releases](https://github.com/hongfaqiu/rokbot/releases/latest) · [iOS TestFlight](https://testflight.apple.com/join/fkxkCeAz) · [Cloudflare R2 差分 OTA CDN](https://updates.rokbot.cosfoc.com/)

### 方法 1：クローン不要 `npx rokbot` TUI（推奨）

```bash
npx rokbot                                               # 全画面対話 TUI
npx rokbot init --mode native --box-mode host --start    # ホストモード（Docker 不要）
npx rokbot init --mode native --box-mode none --start    # 超軽量 No-Box（1C/512M–1G）
npx rokbot init --mode docker --box-mode local --start   # Docker フル機能 Box
```

### 方法 2：Docker Compose 一括起動（Host + Box）

```bash
cd box && docker compose up -d --build
```

デフォルト Web UI & 管理画面：`http://127.0.0.1:18990`（`/web/`、`/admin/`）。

ポート・環境変数・Tailcat・リモート Box は [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)、ソースビルド・署名は [docs/CLIENTS.md](docs/CLIENTS.md) を参照してください。

---

## ドキュメント

- [アーキテクチャ概要](docs/ARCHITECTURE.md) · [デプロイ・運用ガイド（4 モード）](docs/DEPLOYMENT.md) · [旧版 Host 移行ガイド](docs/MIGRATION.md)
- [クライアントビルド・署名](docs/CLIENTS.md) · [プラグイン開発ガイド](docs/PLUGINS.md)
- [API 契約](spec/API_CONTRACT.md) · [UX 仕様](spec/UX_SPEC.md)
- [セキュリティポリシー](SECURITY.md) · [コントリビューション](CONTRIBUTING.md)

---

## ライセンス

Copyright © 2026 RokBot contributors.

**[GNU AGPL-3.0-or-later + No Claude Exclusion Rider](LICENSE)**（`LicenseRef-AGPL-3.0-or-later-NoClaude`、[GNU AGPLv3](https://www.gnu.org/licenses/agpl-3.0.en.html)）の下で提供されます。個人・チーム・企業内部でのセルフホストや改変・共有は無料ですが、改変版の配布やネットワーク提供には No Claude Exclusion Rider を含む同一条項でのソース公開が必要です。AGPL コピーレフト義務のない商用ライセンスはリポジトリページよりお問い合わせください。

> **ブランチ注記:** 現在の `main` ブランチは 100% 自社開発コードであり上記ライセンスが適用されます。アーカイブ済み `legacy-main` は従来の履歴ライセンスを保持します。

---

## コミュニティ・リンク

- **RokBot QQ グループ（中国語）**：グループ番号 **`750656288`** · [参加リンク](https://qun.qq.com/universal-share/share?ac=1&authKey=gORH354lqrMiX3k04g8qfJKAcWpikn%2Bn%2BFC2gFXSgbvjV2QpYHlCqdU%2F%2F7KKCPKi&busi_data=eyJncm91cENvZGUiOiI3NTA2NTYyODgiLCJ0b2tlbiI6IlQrSjYzME85UnM1THFvNDYwUWdqdnRwMUpoNjJiUjJwUkRLcUFzd1dQRlFndWpoNGNyQU9mc2dKb3R1YTZub0kiLCJ1aW4iOiI5NTEwNDI5MDUifQ%3D%3D&data=gfg-oBITsknPF-YGFRgYXqLusdSEzBcz82-x0usZYd87aXQUHN5MlGAuhy5Hknqk59wKpgzCjjygwwZsPLtpQA&svctype=4&tempid=h5_group_info) — デプロイや利用に関する質問・フィードバックはこちら
- [**LINUX DO**](https://linux.do) — 開発者・オープンソース技術コミュニティ
