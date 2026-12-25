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
    <a href="LICENSE"><img src="https://img.shields.io/badge/License-AGPL--3.0--or--later%20%2B%20No%20Claude-111111?style=flat-square" alt="License" /></a>
    <a href="LICENSE#no-claude-exclusion-rider"><img src="https://img.shields.io/badge/Rider-No%20Claude-DC2626?style=flat-square" alt="No Claude Rider" /></a>
    <img src="https://img.shields.io/badge/Node-%3E%3D24.22.1-339933?style=flat-square" alt="Node.js" />
    <img src="https://img.shields.io/badge/pnpm-%3E%3D12.16.1-F69220?style=flat-square" alt="pnpm" />
    <img src="https://img.shields.io/badge/Platforms-Web%20%7C%20macOS%20%7C%20Windows%20%7C%20Linux%20%7C%20iOS%20%7C%20Android-0A84FF?style=flat-square" alt="Platforms" />
    <img src="https://img.shields.io/badge/Updates-RBDELTA1%20OTA-6366F1?style=flat-square" alt="Delta OTA" />
  </p>
</div>

<h3 align="center">自分のサーバー上で常時動く AI チームをポケットに——実コンピュータ・最高水準の UX・6 プラットフォーム完全ネイティブ。</h3>

**RokBot** は単なるチャットラッパーではなく、ゼロから自社開発されたセルフホスト型 **マルチ Bot AI オペレーティングシステム** です。各 Bot に役割・永続 Markdown メモリ・専用モデルルーティング（**API キー + OAuth ホットリロード + 最大 12 段フォールバック**）・サンドボックス Linux コンピュータを与え、**Web / macOS / Windows / Linux / ネイティブ iOS (SwiftUI) / ネイティブ Android (Jetpack Compose)** の 6 環境で、**Grok Bot 水準の洗練された操作感**で協働できます。

> **今すぐ試す 3 つの方法**
> - 🌐 **インストール不要のライブデモ**: [rokbot.cosfoc.com](https://rokbot.cosfoc.com) で本物の `@rokbot/web-ui` をそのまま体験
> - ⚡ **クローン不要の全画面 TUI**: `npx rokbot`（ゼロ依存・セットアップ、モデル、Bot、Box モード、Tailcat を対話管理）
> - 🐳 **Docker Compose 一括起動**: `cd box && docker compose up -d --build`（Host + Linux デスクトップサンドボックス）

---

## 製品紹介動画

<div align="center">
  <a href="docs/assets/rokbot-intro.mp4">
    <img src="docs/assets/intro-poster.png" alt="RokBot 1080p 製品紹介動画を見る (1:42 · ナレーション・SFX・BGM)" width="90%" />
  </a>
  <p><sub>サムネイルをクリックして <strong>1080p HD 9 幕ローンチフィルム</strong>（1:42 · ナレーション・カスタム SFX &amp; BGM · インタラクティブ Canvas、グループチャット、<code>boxd</code> クラウド PC &amp; 承認、音声通話履歴 &amp; ルーティング、使用量分析、コンテキスト内訳、プロアクティブ通知、プラグインワークベンチ）を視聴 — <a href="docs/assets/rokbot-intro.mp4">English (rokbot-intro.mp4)</a> · <a href="docs/assets/rokbot-intro-zh.mp4">中国語キーノート版 (rokbot-intro-zh.mp4, 2:16 · 音声・BGM・SFX・字幕)</a></sub></p>
</div>

## ライブ製品デモ

| デスクトップワークスペース | モバイルネイティブ体験 |
| :---: | :---: |
| <img src="docs/assets/demo.webp" alt="RokBot デスクトップデモ：マルチ Bot、対話型フォームカード、コードハイライト、OAuth モデルルーティング、プラグインマーケット" width="540" /> | <img src="docs/assets/demo-mobile.webp" alt="RokBot モバイルデモ：Bot 一覧、インタラクティブフォームカード、Bot 詳細、OAuth モデル設定" width="215" /> |

*実環境で録画：専門 Bot（`Nova` / `Atlas` / `Pixel` / `Scout`）の切り替え、対話型デプロイカード、シンタックスハイライト、API/OAuth ホットリロード、統合プラグインマーケット。*

---

## RokBot が選ばれる理由

- **🤖 自律協働するマルチ Bot チーム & 永続メモリ**: 有機的アニメーションアバター、人間が読める **Markdown メモリ（`profile.md` + `log/*.md`）**、`@mention` 委任グループルーム、サブエージェント、定期ルーチン、プロアクティブ通知、**ロスレス圧縮とコンテキスト内訳可視化**。
- **🖥️ 手と目を備えたサンドボックスクラウド PC（`boxd`）**: 隔離された Debian Linux デスクトップコンテナ（Xvfb + Openbox + TigerVNC/noVNC、Chromium + Playwright MCP + CDP、Node.js、Python 3、CJK フォント）、最大 **8 つの同時 Fork デスクトップ**と全端タッチ対応 **noVNC ライブ操作**。承認カード・シークレット保管庫・AI 自動レビューで安全性を確保。
- **📄 プロセス内 VMPrint ベクター PDF & Oasis ゼロスクリーンショットブラウザ**: 内蔵 Apache-2.0 **VMPrint** エンジン（`render_pdf`）が Markdown・Canvas・構造化 JSON を出版品質の日中英ベクター PDF へ直接変換してチャットに送信し、**No-Box モードでもそのまま利用可能**。さらにオプションの **Oasis**（`ROKBOT_OASIS_URL` / `ROKBOT_OASIS_LOCAL=1`）を有効化すれば、**L1 ゼロスクリーンショット空間ブラウザ**（リビジョンロック付き `@eN` ハンドルによる `oasis_browse` / `oasis_act`、ビジョン Token 0）および Web / HTML のベクター PDF・PNG 出力を解放し、`WebSearch / WebFetch` → **Oasis (L1)** → クラウド Chromium (L2) → デスクトップ GUI (L3) の順で自動切替します。
- **🔀 任意モデル × OAuth ホットリロード × 最大 12 段フォールバック**: API キーと **OAuth ログイン**（OpenAI / Claude / Gemini / GitHub Copilot / Qwen / カスタム互換 API）を混在可能。**Host 再起動なし**で Bot 単位のモデル切替が即反映され、トークン・コスト分析も内蔵。
- **📱 6 プラットフォーム完全ネイティブ品質**: **Web** (React 19 + Vite)、**Desktop** (Electron)、**iOS (SwiftUI)**、**Android (Jetpack Compose)** が単一プロトコルとデザイントークンを共有。**38 言語**、触覚フィードバック、滑らかなジェスチャー、ネイティブメディアビューア、Cloudflare R2 CDN による **`RBDELTA1` 差分 OTA** に対応。
- **🎙️ リアルタイム音声・ライブ Canvas・コーディングワークベンチ**: 低遅延 VAD 通話、ストリーミング音声入力、インライン文字起こしと連続再生；共有リンク対応 **HTML/JS Canvas**；**Coding Workbench**（Codex / Claude Code + Git diff）。
- **🧩 ホットプラグ対応プラグイン基盤 v2 & `agy-remote` 深いチャット連携**: サードパーティ HTTPS レジストリ、再起動不要のホットリロードと semver アップグレード、**内蔵プラグインのホット上書き（ワンクリック復元）**、有効状態に応じたシステムプロンプト動的注入、汎用 `/plugins/<id>/*` HTTP/WS プロキシ、**任意の Bot を自動起動するクロスプラグイントリガー**、および `fs.watch` ホットリロード対応の **Desktop Plugin SDK v2** を統合。主力プラグイン **`agy-remote` v1.2** が LAN / Tailcat 経由でローカル Antigravity Desktop を自動検出し、チャット内から Connect RPC でプロジェクト・会話操作、タスク開始/継続/中断、承認応答を行い、完了・入力待ち時に指定 Bot を自動起動して通知します。
- **🔐 内蔵 Tailcat P2P 穿透 + `npx rokbot` 全画面 TUI**: ポート開放や VPN 不要の QR ペアリング暗号化接続と、ゼロ依存ターミナル管理画面を統合。

---

## 注目ハイライト

### VMPrint ベクター PDF & Oasis ゼロスクリーンショットブラウザ

| 機能 | 有効化 | 自動トリガー対象 |
| :--- | :--- | :--- |
| **VMPrint**（`render_pdf`） | **標準で有効**（`No-Box` モード対応） | 正式/複数ページの日中英 PDF（レポート・契約書・履歴書・論文）、構造化 JSON レイアウト、Canvas → PDF 出力をチャットへ直接送信 |
| **Oasis**（`oasis_*`） | `ROKBOT_OASIS_URL` または `ROKBOT_OASIS_LOCAL=1` で有効化 | L1 ゼロスクリーンショット閲覧・フォーム入力・構造化抽出（`@eN` SDL ハンドル、ビジョン Token 0）、Web / HTML / Canvas のベクター PDF・PNG 出力 |
| **自動エスカレーション** | 内蔵ルーター | `WebSearch / WebFetch` → **Oasis (L1)** → クラウド Chromium `box_browser_*`（**L2**、複雑な SPA / 認証デバッグ）→ デスクトップ GUI（**L3**、ネイティブダイアログ） |

### ホットプラグプラグイン基盤 v2 & `agy-remote` v1.2

- **完全ホットプラグ・ライフサイクル**: サードパーティ HTTPS レジストリ、ホットリロード、semver アップグレード、**内蔵プラグインのホット上書き（ワンクリック復元）**、`promptInstructions` の動的注入、汎用 `/plugins/<id>/*` HTTP/WS プロキシ、`fs.watch` 対応 **Desktop Plugin SDK v2**。
- **クロスプラグイントリガー**: 任意のプラグインイベントを購読（`*` ワイルドカード・クールダウン重複抑制・ワンショット・マルチテナント分離）し、通知または**対象 Bot の自動起動**を実行。
- **`agy-remote` v1.2 の深いチャット制御**: LAN / Tailcat 経由でローカル Antigravity Desktop に橋渡しし、16 個のチャットツール（`projects`、`conversations`、`read_conversation`、`start_task`、`send_message`、`cancel_task`、`respond_interaction`、`update_conversation`、`watch`、`triggers` など）で直接操作でき、`task_done` / `waiting_for_user` 時に Bot を自動起動します。

---

## デプロイ方式比較：リソース消費と機能

RokBot は制御面（`@rokbot/host`）と実行面（`box`）を完全に分離し、**4 つの柔軟なデプロイモード**を提供します。**すべてのコア AI 機能（マルチ Bot・メモリ・OAuth ルーティング・音声・Canvas・プロセス内 VMPrint ベクター PDF・ホットプラグプラグイン & Bot 起動トリガー・承認・デスクトップ端末のローカルツール連携）は全モードで 100% 利用可能です。**

| モード | `ROKBOT_BOX_MODE` | 構成 | 最小要件 | 推奨要件 | Shell / FS | GUI / ブラウザ / noVNC | 隔離レベル | 向いている用途 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **コンテナ Box**（推奨） | `local` | Docker Compose で `host` + 隔離 `boxd` コンテナを実行 | **2 vCPU / 4 GB RAM**<br/>約 6–10 GB ディスク | **4 vCPU / 8 GB RAM**<br/>20 GB+ ディスク | 完全隔離 Linux Shell & ワークスペース | Linux GUI + Chromium/Playwright CDP + noVNC + 最大 8 Fork | **高**（コンテナ隔離） | 一般的な個人セルフホスト・チーム本番運用 |
| **ホストマシン** | `host` | Docker 不要、`HostLocalBoxClient` でホスト上に直接実行 | **1 vCPU / 512 MB–1 GB RAM**<br/>約 300–500 MB ディスク | **2 vCPU / 2 GB+ RAM** | ホストのツール群（Git/Node/Python/Xcode/GPU）へ直接アクセス | 任意：`hostGuiEnabled` と GUI セッションが必要、noVNC は外部 `hostVncUrl` | プロセス制限（非コンテナ） | Mac mini / 遊休ノート / Docker なし環境でのローカル開発協働 |
| **リモート Box プール** | `remote` | 軽量 VPS/NAS の Host から LAN/HTTPS/Tailcat 経由で 1 台以上の `boxd` に接続 | Host：**1C / 512 MB–1 GB**<br/>Box 毎：**2C / 4 GB** | Host：**1C / 1 GB**<br/>Box 毎：**4C / 8 GB+** | コンテナ Box と 100% 同等（複数台対応） | コンテナ Box と 100% 同等（GUI/CDP/noVNC/Fork） | **高**（ホスト分離） | 低価格 VPS Host + 自宅高性能 PC、または**マルチテナント個別サンドボックス** |
| **No-Box** | `none` | `@rokbot/host` のみ起動し、サーバー側クラウド PC を無効化 | **1 vCPU / 512 MB RAM**<br/>約 300 MB ディスク | **1 vCPU / 1 GB RAM** | サーバー側 Shell/FS 無効（`E_NO_BOX`） | サーバー側ブラウザ / noVNC 無効 | 最高（サーバー実行ゼロ） | 1C512M–1G 超軽量 VPS、チャット/音声/Canvas 中心、コマンド実行禁止環境 |

> **補足**
> - **メモリ目安**: `none` 約 **100–200 MB**、`host` 約 **120–250 MB**、`local` アイドル時約 **550–900 MB**（Chromium/Playwright ピーク時 **~1.5–3 GB**、`shm_size: 1gb`）。内蔵クォータプリセットは `standard: 2C4G` / `high: 4C8G`。
> - **ホストモードの安全策**: ワークスペース許可リスト（`hostWorkspaceDir` + `hostAllowedRoots`）、機密環境変数除去、システムパス遮断を既定で有効化。`hostFullFs` と `hostGuiEnabled` はオプトイン。
> - **Bot / ユーザー単位で混在可能**: `/admin/` または `rokbot` TUI から再インストールなしで即座に切替可能。

---

## 他製品との比較

公開情報に基づく客観的な比較です（2026 年 12 月時点）：

| 項目 | **RokBot** | **Grok Bot** | **Rakazo** | **OpenBot** *(CopilotKit)* | **OpenClaw** |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **ホスティング & データ主権** | セルフホスト（**4 モード対応**） | クラウド SaaS 専用 | セルフホスト / Cloud | ローカル / Docker / K8s / Cloud | セルフホスト |
| **マルチ Bot & メモリ** | 対応 — 役割・ルーム・Markdown メモリ | 対応 — 並列 Bot・委任 | 対応 — テンプレート・共有学習 | 対応 — チーム・チャンネル | セッション・Markdown |
| **サンドボックス PC** | 対応 — `boxd` + GUI + **noVNC** + **8 Fork** | 対応 — 永続クラウド VM | 対応 — Docker / E2B / Daytona | 対応 — ブラウザ・Shell | ホスト / コンテナ Shell |
| **UX 完成度** | **Grok Bot 水準の洗練 UX** | 消費者向け基準 UX | 開発者ツール寄り | エンタープライズ寄り | CLI / チャットネイティブ |
| **モバイル完成度** | **成熟したネイティブ SwiftUI & Compose** | 高品質ネイティブ | まだ粗削り | まだ粗削り | 外部チャット依存 |
| **ネイティブアプリ** | Web, macOS, Win, Linux, **iOS & Android** | Web, Desktop, Mobile, Slack/Teams/X | Web, Desktop, iOS & Android | Web, Desktop, iOS & Android | チャットアプリ + Web/CLI |
| **リアルタイム音声** | 対応 — 通話 + 文字起こし・連続再生 | 対応 — ネイティブ音声 | 対応 — 差替可能 TTS/STT | マルチモーダル音声 | チャット / プラグイン |
| **モデル柔軟性 & OAuth** | API キー + **OAuth 熱切替 + 最大 12 予備** | クローズド（xAI のみ） | BYOM（API キー + Ollama / LM Studio） | BYOM + 既存サブスク + AG-UI | BYOM（API キー + Ollama） |
| **インタラクティブ Canvas** | 対応 — HTML/JS Canvas + 共有リンク | 限定的 | Artifacts / ルーチン | 対応 — Generative UI | テキスト / 添付中心 |
| **ベクター PDF & ゼロスクショブラウザ** | **対応 — プロセス内 VMPrint（No-Box 対応）+ 任意の Oasis L1（`@eN` SDL → L2 Chromium）** | クラウド出力 / 画像ブラウザ | Markdown 出力 / ブラウザ | 標準ブラウザ / 添付 | 外部スクリプト / スキル |
| **内蔵 NAT 越え** | **対応 — Tailcat + QR ペアリング** | 非該当（クラウド） | ユーザー設定 / Cloud | ユーザー設定 / Cloud | ユーザー設定 / VPS |
| **ホットプラグ & イベントトリガー** | **プラグイン基盤 v2 — ホットリロード・内蔵上書き・Bot 自動起動・UI スロット & `agy-remote` RPC** | クローズド連携 | MCP・コネクタ | MCP・Composio・AG-UI | 20+ 連携・スキル |
| **差分 OTA 更新** | **対応 — `RBDELTA1` + Cloudflare CDN** | ベンダー管理 | 通常リリース | 通常リリース | 手動 / イメージ更新 |
| **価格** | セルフホスト無料（AGPLv3）/ 商用ライセンス | 有料サブスク | セルフホスト無料 / Cloud `$15–$199+/月` | コア無料 / Cloud `~$5/月〜` + Enterprise | セルフホスト無料（API/VPS 実費のみ） |
| **ライセンス** | `AGPL-3.0-or-later + No Claude`（商用ライセンス別） | プロプライエタリ | Apache-2.0 | MIT（コアテンプレート） | オープンソース |

---

## スクリーンショット

| デスクトップ | モバイルチャット | モバイル Bot 一覧 |
| :---: | :---: | :---: |
| <img src="docs/assets/screenshots/ja/desktop-chat.webp" width="380" alt="デスクトップ画面（日本語）" /> | <img src="docs/assets/screenshots/ja/mobile-chat.webp" width="175" alt="モバイルチャット（日本語）" /> | <img src="docs/assets/screenshots/ja/mobile-workspace.webp" width="175" alt="モバイル Bot 一覧（日本語）" /> |

| インタラクティブ Canvas | トークン使用量分析 | プラグインマーケット |
| :---: | :---: | :---: |
| <img src="docs/assets/screenshots/ja/canvas-share.webp" width="260" alt="インタラクティブ Canvas（日本語）" /> | <img src="docs/assets/screenshots/ja/usage-analytics.webp" width="260" alt="トークン使用量分析（日本語）" /> | <img src="docs/assets/screenshots/ja/plugins-marketplace.webp" width="260" alt="プラグインマーケット（日本語）" /> |

---

## アーキテクチャ

```mermaid
flowchart LR
  subgraph Clients["ネイティブクライアント"]
    Web["Web UI (React 19)"]
    Desktop["Desktop (Electron)"]
    Android["Android (Compose)"]
    iOS["iOS (SwiftUI)"]
  end

  subgraph Core["セルフホスト制御面"]
    Host["@rokbot/host<br/>(HTTP / SSE / WS / SQLite)"]
  end

  subgraph Exec["柔軟な実行バックエンド（Bot 別に混在可）"]
    LocalBox["local: コンテナ boxd<br/>(GUI / CDP / noVNC / 8 Fork)"]
    HostMode["host: ホスト直実行<br/>(Docker 不要 / 許可リスト)"]
    RemoteBox["remote: リモート Box プール<br/>(分離 / マルチテナント)"]
    NoBox["none: No-Box<br/>(超軽量 / AI コア)"]
  end

  CDN["Cloudflare R2 + CDN<br/>(RBDELTA1 差分更新)"]

  Web & Desktop & Android & iOS <-->|"REST / SSE / WebSocket / Tailcat"| Host
  Host <-->|"rokbot-box/v1"| LocalBox
  Host <-->|"HostLocalBoxClient"| HostMode
  Host <-->|"HTTPS / Tailcat"| RemoteBox
  Host -.->|"クラウド実行無効"| NoBox
  Desktop & Android & iOS -.->|"更新確認 / 差分パッチ"| CDN
```

---

## クイックスタート

> **インストーラー・ダウンロード**
> - **公式サイト & ライブデモ**：[https://rokbot.cosfoc.com](https://rokbot.cosfoc.com)
> - **全プラットフォーム フルインストーラー（GitHub Releases）**：[https://github.com/hongfaqiu/rokbot/releases/latest](https://github.com/hongfaqiu/rokbot/releases/latest)
> - **Cloudflare R2 CDN & 差分 OTA ハブ**：[https://updates.rokbot.cosfoc.com/](https://updates.rokbot.cosfoc.com/)

### 方法 1：クローン不要 `npx rokbot` 全画面 TUI

```bash
npx rokbot

# モード指定ワンライナー起動：
npx rokbot init --mode native --box-mode host --start    # ホストモード（Docker 不要）
npx rokbot init --mode native --box-mode none --start    # 超軽量 No-Box（1C512M–1G）
npx rokbot init --mode docker --box-mode local --start   # Docker フル機能 Box
```

### 方法 2：Docker Compose で一括起動（Host + Box）

```bash
cd box
docker compose up -d --build
```

デフォルトエンドポイント：
- **Host Web UI & API**: `http://127.0.0.1:18990`（ワークスペース `/web/`、管理画面 `/admin/`）
- **Box Exec / Window**: `127.0.0.1:13370` / `127.0.0.1:13390`
- **Box noVNC**: `127.0.0.1:16080` / `127.0.0.1:16081`

詳細は [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) および [docs/CLIENTS.md](docs/CLIENTS.md) を参照してください。

---

## ドキュメント

- [アーキテクチャ概要](docs/ARCHITECTURE.md)
- [デプロイ・運用ガイド（4 モード詳解）](docs/DEPLOYMENT.md)
- [クライアントビルド・署名手順](docs/CLIENTS.md)
- [プラグイン開発ガイド](docs/PLUGINS.md)
- [API 契約](spec/API_CONTRACT.md) · [UX 仕様](spec/UX_SPEC.md)
- [セキュリティポリシー](SECURITY.md) · [コントリビューション](CONTRIBUTING.md)

---

## ライセンス

Copyright © 2026 RokBot contributors.

本プロジェクトは **[GNU AGPL-3.0-or-later + No Claude Exclusion Rider](LICENSE)**（`LicenseRef-AGPL-3.0-or-later-NoClaude`、[GNU AGPLv3](https://www.gnu.org/licenses/agpl-3.0.en.html)）の下で提供されます。個人・チーム・企業内部でのセルフホストや改変・共有は無料ですが、改変版の配布またはネットワーク越しのサービス提供には、No Claude Exclusion Rider を含む同一条項でのソース公開が必要です。AGPL のコピーレフト義務を伴わない商用ライセンス（クローズド統合・ホワイトラベル配布等）は、リポジトリページよりお問い合わせください。

> **ブランチ注記:** 現在の `main` ブランチは 100% 自社開発コードであり上記ライセンスが適用されます。アーカイブ済みの `legacy-main` ブランチは従来の履歴ライセンスを保持します。
