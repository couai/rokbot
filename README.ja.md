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

`@rokbot/host` 組み込みの再現可能なベンチマーク（`pnpm bench:host` / `pnpm bench:competitor`）の実測結果：

### Host エンジニアリング & KV キャッシュ（`bench:host`、61 決定論的ケース）

| 指標 | 結果 | ハイライト |
| :--- | :---: | :--- |
| **総合スコア & 合格率** | **`89.41 / 100`** · **`61 / 61`** | `100.0%` 合格 · 全 5 軸で **`P0 = 0, P1 = 0`** |
| **ターン間 KV 連続性** | **`97.3%` `warmAppendRatio`** | `214/220` warm append · **平均 KV ヒット `95.4%`**（100K 超継続 `100.0%`） |
| **TTFT & Host オーバーヘッド** | **`54 ms` P50 TTFT** · **`7 ms` P50 負荷** | `P95 TTFT = 519 ms` · `P95 Host 負荷 = 21 ms` · 16 ターン傾き `0.00 ms/turn` |
| **5 軸内訳** | 完了 `89.34` · 応答 `89.94` · KV `85.51` | 製品品質 `93.76`（`8/8`）· 堅牢性/安全 `89.54`（`19/19`） |

### 5 者同条件コーディング比較（`bench:competitor`、`full11`、`PARITY=MATCH`）

同一モデル・同一エンドポイント（`codex/gpt-6.3-astra`、`--rokbot-single-host`、`Repo=OK`、`Canary=OK`）での 11 シナリオ比較：

| Runner | 形式 | 合格 | 合計 Wall 時間 | 初動 / TTFT | 入力 Tokens | KV ヒット | 非キャッシュ入力 | 出力 | 実測 USD | 重複 |
| :--- | :---: | :---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :---: |
| **RokBot** | `openai` | **11/11** | **207.7s** *(10/11 最速)* | 4.45s / 7.85s *(**4.65s** #592後)* | **369,039** | 89.61% *(**92.06%** #592後)* | 38,336 | **3,912** | — | **0** |
| **Codex CLI** | `openai` | 11/11 | 290.9s | 1.69s / 6.83s | 753,980 | 79.16% | 157,094 | 4,559 | — | 0 |
| **Claude Code** | `anthropic` | 11/11 | 313.2s | 4.09s / 4.10s | 421,894 | **94.92%** | **21,453** | 8,153 | $0.438 | 0 |
| **OpenCode** | `openai` | 11/11 | 535.7s | 6.59s / 6.65s | 547,858 | 80.96% | 104,338 | 5,654 | — | 2 |
| **Oh My Pi (`omp`)** | `openai` | 7/11 *(4 TO)* | 1,273.9s | 13.50s / 13.86s | 916,232 | 83.19% | 154,048 | 8,284 | $1.869 | 0 |

- **#592 ツール前テキスト即時フラッシュ（`codex/gpt-6.3-astra`、`full11`）**：RokBot は **`11/11`** を維持しつつ TTFT を **40.7% 短縮**（`7,847 ms → 4,653 ms`）、KV ヒット率 **`92.06%`** を達成。
- **統一参照コスト比較（`auto/deepseek-v4.1-flash`、`full11`、`PARITY=MATCH`）**：全 5 者が `11/11` 合格。RokBot は最速 TTFT（**`7,693 ms`** vs `8,227–40,938 ms`）・参照コスト **`$0.0437`（`$0.00398/pass`）** を記録（Codex `$0.0598`、OpenCode `$0.0478`、Claude `$0.0444`、`omp` `$0.0236`）。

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
