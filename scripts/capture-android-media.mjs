#!/usr/bin/env node
/**
 * Captures genuine mobile screenshots (all 5 README locales) and a real native
 * Android Jetpack Compose screen recording (docs/assets/demo-mobile.webp) from
 * RokBot Android running on the local Android emulator, then re-renders all
 * derived banners, site/og.png, and video posters.
 */
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(SCRIPT_DIR, '..');
const ADB = process.env.ADB_BIN || path.join(os.homedir(), 'Library/Android/sdk/platform-tools/adb');
const CHROME = process.env.CHROME_BIN || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const HOST_CLI = path.join(REPO, 'packages/host/dist/cli.standalone.mjs');
const WEB_DIST = path.join(REPO, 'packages/web-ui/dist');
const LOGO_PNG = path.join(REPO, 'packages/design-tokens/assets/logo/rokbot-icon-512.png');
const OUT_ROOT = path.join(REPO, 'docs/assets/screenshots');
const SITE_OG_PATH = path.join(REPO, 'site/og.png');
const SOCIAL_PREVIEW_PATH = path.join(REPO, 'docs/assets/social-preview.png');
const DEMO_MOBILE_WEBP = path.join(REPO, 'docs/assets/demo-mobile.webp');
const PKG = 'dev.rokbot.app';
const PW = 'ShotPass2026!';
const DEFAULT_SCRATCH = process.env.ANDROID_MEDIA_SCRATCH
  || '/Users/hongfaqiu/.gemini/antigravity/brain/683ce164-0a61-4ef2-9fde-0d1df0e375e0/scratch/android-media';
const DEFAULT_VIDEO_FRAMES = process.env.DEMO_VIDEO_FRAMES_DIR
  || '/Users/hongfaqiu/.gemini/antigravity/brain/683ce164-0a61-4ef2-9fde-0d1df0e375e0/scratch/media-gen/frames';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const LOCALE_CONTENT = {
  en: {
    banner: {
      eyebrow: 'MULTI-BOT AI WORKSPACE',
      tagline: 'Your Private Multi-Bot AI Workspace',
      desc: 'Run specialized AI teammates with sandboxed computers, realtime voice, interactive Canvas, and native apps across desktop, web, iOS, and Android.',
      pills: ['Self-Hosted', 'Multi-Bot Teams', 'Bot Computers', 'Native Cross-Platform'],
    },
    canvas: {
      title: 'Q4 Release Readiness Board',
      subtitle: 'Live snapshot across desktop, web, and mobile builds',
      badge: 'Ready for Launch',
      metrics: [
        { label: 'Platforms', value: '6', note: 'Web · Desktop · Mobile' },
        { label: 'OTA Savings', value: '73%', note: 'RBDELTA1 binary diff' },
        { label: 'Unit Tests', value: '100%', note: 'All suites green' },
        { label: 'Uptime', value: '99.98%', note: 'Host & boxd cluster' },
      ],
      rowsTitle: 'Active Release Tracks',
      rows: [
        { name: 'Desktop (macOS / Win / Linux)', ver: 'v0.1.22', status: 'Live' },
        { name: 'Web Workspace', ver: 'v0.1.22', status: 'Live' },
        { name: 'Android Native (Compose)', ver: 'v0.1.61', status: 'Live' },
        { name: 'iOS Native (SwiftUI)', ver: 'v0.1.49', status: 'Live' },
      ],
    },
    bots: [
      {
        name: 'Nova',
        description: 'Chief of Staff — daily briefings, triage, and cross-bot coordination',
        avatarShape: 'blob',
        avatarColor: 'blue',
        pinned: true,
        prompt: 'Prepare a Q4 launch readiness summary with a status table and Canvas board.',
        reply: `Here is the **Q4 Launch Readiness** snapshot across all platforms:

| Platform | Status | Version | Update Mode |
| :--- | :---: | :---: | :---: |
| **Web Workspace** | Ready | \`v0.1.22\` | Instant |
| **Desktop** | Ready | \`v0.1.22\` | \`RBDELTA1\` |
| **Android Native** | Ready | \`v0.1.61\` | \`4.9 MB\` patch |
| **iOS Native** | Ready | \`v0.1.49\` | Signed OTA |

- All health checks pass across **Host** and **boxd** sandboxes.
- Open the interactive dashboard below: {{CANVAS_LINK}}`,
      },
      {
        name: 'Atlas',
        description: 'DevOps & SRE — Docker Compose, CI pipelines, and rollout safeguards',
        avatarShape: 'hex',
        avatarColor: 'green',
        pinned: false,
        prompt: 'Summarize our Docker Compose startup and rollback checklist.',
        reply: `Host and Box containers are healthy. Deploy with one command:

\`\`\`bash
cd box
docker compose up -d --build
\`\`\`

1. **Canary rollout** — ship desktop and mobile manifests independently.
2. **Delta OTA** — keep prior base packages pinned on Cloudflare R2.
3. **Hot-reload models** — switch OAuth/API routes without restarting Host.`,
      },
      {
        name: 'Pixel',
        description: 'Product Designer — tokens, motion polish, and interactive Canvas',
        avatarShape: 'flower',
        avatarColor: 'violet',
        pinned: false,
        prompt: 'Share the Warm Porcelain & Obsidian Ceramic token palette.',
        reply: `Updated the shared design tokens for Web, Desktop, iOS, and Android:

| Token | Light | Dark | Role |
| :--- | :---: | :---: | :--- |
| \`--rok-bg\` | \`#FAF9F6\` | \`#0B0D12\` | Workspace canvas |
| \`--rok-surface\` | \`#FFFFFF\` | \`#13161F\` | Cards & sheets |
| \`--rok-accent\` | \`#0A84FF\` | \`#38BDF8\` | Active indicator |`,
      },
      {
        name: 'Scout',
        description: 'Research Analyst — competitive briefs, specs, and deep dives',
        avatarShape: 'sparkle',
        avatarColor: 'orange',
        pinned: false,
        prompt: 'Give me a 3-bullet summary of self-hosted multi-bot advantages.',
        reply: `- **Data sovereignty**: credentials, memory, and browser sessions stay on your server.
- **Role specialization**: dedicated bots with isolated computers beat single-thread chat.
- **Native mobility**: realtime voice, gallery lightbox, and Tailcat work everywhere.`,
      },
    ],
  },
  'zh-CN': {
    banner: {
      eyebrow: '多 BOT AI 工作空间',
      tagline: '私有化多 Bot 协作 AI 工作空间',
      desc: '为每个 Bot 配备独立角色、沙箱云电脑、实时语音与交互画布，在桌面、Web、iOS 与 Android 获得一致原生体验。',
      pills: ['私有自托管', '多 Bot 协作', '沙箱云电脑', '六端原生客户端'],
    },
    canvas: {
      title: 'Q4 发布就绪看板',
      subtitle: '桌面端、Web 与移动端实时发布快照',
      badge: '已就绪',
      metrics: [
        { label: '覆盖平台', value: '6', note: 'Web · 桌面 · 移动' },
        { label: '增量省流量', value: '73%', note: 'RBDELTA1 二进制差分' },
        { label: '单元测试', value: '100%', note: '全套件通过' },
        { label: '可用性', value: '99.98%', note: 'Host & boxd 集群' },
      ],
      rowsTitle: '活跃发布通道',
      rows: [
        { name: '桌面端 (macOS / Win / Linux)', ver: 'v0.1.22', status: '已上线' },
        { name: 'Web 工作台', ver: 'v0.1.22', status: '已上线' },
        { name: 'Android 原生 (Compose)', ver: 'v0.1.61', status: '已上线' },
        { name: 'iOS 原生 (SwiftUI)', ver: 'v0.1.49', status: '已上线' },
      ],
    },
    bots: [
      {
        name: 'Nova',
        description: '总管助手 — 每日简报、任务分派与多 Bot 协同调度',
        avatarShape: 'blob',
        avatarColor: 'blue',
        pinned: true,
        prompt: '帮我整理 Q4 全端发布就绪状态表，并附上交互式看板。',
        reply: `以下是各平台的 **Q4 发布就绪状态** 汇总：

| 平台 | 状态 | 版本 | 更新方式 |
| :--- | :---: | :---: | :---: |
| **Web 工作台** | 已就绪 | \`v0.1.22\` | 即时生效 |
| **桌面端** | 已就绪 | \`v0.1.22\` | \`RBDELTA1\` |
| **Android 原生** | 已就绪 | \`v0.1.61\` | \`4.9 MB\` 差分 |
| **iOS 原生** | 已就绪 | \`v0.1.49\` | 签名 OTA |

- **Host** 与 **boxd** 云电脑健康检查全部通过。
- 点击下方卡片打开交互看板：{{CANVAS_LINK}}`,
      },
      {
        name: 'Atlas',
        description: '运维工程师 — Docker Compose、CI 流水线与灰度回滚',
        avatarShape: 'hex',
        avatarColor: 'green',
        pinned: false,
        prompt: '总结一下 Host 与云电脑的一键启动和发布要点。',
        reply: `服务状态健康，使用以下命令一键启动：

\`\`\`bash
cd box
docker compose up -d --build
\`\`\`

1. **分端发布**：桌面端与移动端清单独立更新。
2. **差分更新**：Cloudflare R2 保留基线包生成增量补丁。
3. **热切模型**：API 与 OAuth 路由切换无需重启 Host。`,
      },
      {
        name: 'Pixel',
        description: '产品设计师 — 设计令牌、动效打磨与画布原型',
        avatarShape: 'flower',
        avatarColor: 'violet',
        pinned: false,
        prompt: '分享一下暖瓷浅色与黑曜石深色的核心色板。',
        reply: `已同步 Web、桌面、iOS 与 Android 共享设计令牌：

| 令牌 | 浅色模式 | 深色模式 | 用途 |
| :--- | :---: | :---: | :--- |
| \`--rok-bg\` | \`#FAF9F6\` | \`#0B0D12\` | 工作区画布 |
| \`--rok-surface\` | \`#FFFFFF\` | \`#13161F\` | 卡片与面板 |
| \`--rok-accent\` | \`#0A84FF\` | \`#38BDF8\` | 状态高亮 |`,
      },
      {
        name: 'Scout',
        description: '研究分析 — 竞品洞察、方案调研与技术摘要',
        avatarShape: 'sparkle',
        avatarColor: 'orange',
        pinned: false,
        prompt: '用三条要点概括私有化多 Bot 工作空间的优势。',
        reply: `- **数据主权**：凭据、Markdown 记忆与浏览器会话全留本地。
- **角色分工**：专属 Bot 与隔离云电脑效率远超单窗口对话。
- **全端体验**：实时语音、看图合集与内置 Tailcat 随时随地可用。`,
      },
    ],
  },
  'zh-TW': {
    banner: {
      eyebrow: '多 BOT AI 工作空間',
      tagline: '私有化多 Bot 協作 AI 工作空間',
      desc: '為每個 Bot 配置獨立角色、沙盒雲端電腦、即時語音與互動畫布，在桌面、Web、iOS 與 Android 享有流暢原生體驗。',
      pills: ['私有自託管', '多 Bot 協作', '沙盒雲端電腦', '六端原生客戶端'],
    },
    canvas: {
      title: 'Q4 發佈就緒看板',
      subtitle: '桌面端、Web 與行動端即時發佈快照',
      badge: '已就緒',
      metrics: [
        { label: '支援平台', value: '6', note: 'Web · 桌面 · 行動' },
        { label: '增量省流量', value: '73%', note: 'RBDELTA1 二進位差分' },
        { label: '單元測試', value: '100%', note: '全套件通過' },
        { label: '可用性', value: '99.98%', note: 'Host & boxd 叢集' },
      ],
      rowsTitle: '活躍發佈通道',
      rows: [
        { name: '桌面端 (macOS / Win / Linux)', ver: 'v0.1.22', status: '已上線' },
        { name: 'Web 工作台', ver: 'v0.1.22', status: '已上線' },
        { name: 'Android 原生 (Compose)', ver: 'v0.1.61', status: '已上線' },
        { name: 'iOS 原生 (SwiftUI)', ver: 'v0.1.49', status: '已上線' },
      ],
    },
    bots: [
      {
        name: 'Nova',
        description: '總管助理 — 每日簡報、任務分派與多 Bot 協同調度',
        avatarShape: 'blob',
        avatarColor: 'blue',
        pinned: true,
        prompt: '請整理 Q4 全端發佈就緒狀態表，並附上互動式看板。',
        reply: `以下是各平台的 **Q4 發佈就緒狀態** 彙整：

| 平台 | 狀態 | 版本 | 更新方式 |
| :--- | :---: | :---: | :---: |
| **Web 工作台** | 已就緒 | \`v0.1.22\` | 即時生效 |
| **桌面端** | 已就緒 | \`v0.1.22\` | \`RBDELTA1\` |
| **Android 原生** | 已就緒 | \`v0.1.61\` | \`4.9 MB\` 差分 |
| **iOS 原生** | 已就緒 | \`v0.1.49\` | 簽名 OTA |

- **Host** 與 **boxd** 雲端電腦健康檢查全部通過。
- 點擊下方卡片開啟互動看板：{{CANVAS_LINK}}`,
      },
      {
        name: 'Atlas',
        description: '維運工程師 — Docker Compose、CI 流程與灰度回滾',
        avatarShape: 'hex',
        avatarColor: 'green',
        pinned: false,
        prompt: '整理 Host 與雲端電腦的一鍵啟動與發佈重點。',
        reply: `服務狀態健康，使用以下指令一鍵啟動：

\`\`\`bash
cd box
docker compose up -d --build
\`\`\`

1. **分端發佈**：桌面端與行動端清單獨立更新。
2. **差分更新**：Cloudflare R2 保留基線包產生增量修補程式。
3. **熱切模型**：API 與 OAuth 路由切換無需重啟 Host。`,
      },
      {
        name: 'Pixel',
        description: '產品設計師 — 設計權杖、動效打磨與畫布原型',
        avatarShape: 'flower',
        avatarColor: 'violet',
        pinned: false,
        prompt: '分享暖瓷淺色與黑曜石深色的核心色盤。',
        reply: `已同步 Web、桌面、iOS 與 Android 共享設計權杖：

| 權杖 | 淺色模式 | 深色模式 | 用途 |
| :--- | :---: | :---: | :--- |
| \`--rok-bg\` | \`#FAF9F6\` | \`#0B0D12\` | 工作區畫布 |
| \`--rok-surface\` | \`#FFFFFF\` | \`#13161F\` | 卡片與面板 |
| \`--rok-accent\` | \`#0A84FF\` | \`#38BDF8\` | 狀態醒目標記 |`,
      },
      {
        name: 'Scout',
        description: '研究分析 — 競品洞察、方案調研與技術摘要',
        avatarShape: 'sparkle',
        avatarColor: 'orange',
        pinned: false,
        prompt: '用三條要點概括私有化多 Bot 工作空間的優勢。',
        reply: `- **資料自主**：憑證、Markdown 記憶與瀏覽器工作階段全留本地。
- **角色分工**：專屬 Bot 與隔離雲端電腦效率遠勝單視窗對話。
- **全端體驗**：即時語音、圖片合集與內建 Tailcat 隨時隨地可用。`,
      },
    ],
  },
  ja: {
    banner: {
      eyebrow: 'マルチ BOT AI ワークスペース',
      tagline: 'プライベート マルチ Bot AI ワークスペース',
      desc: '役割別の AI チームメイトに仮想 PC、リアルタイム音声、対話型 Canvas を割り当て、Web・デスクトップ・iOS・Android で快適に協働。',
      pills: ['セルフホスト', 'マルチ Bot 連携', 'サンドボックス PC', 'ネイティブ 6 プラットフォーム'],
    },
    canvas: {
      title: 'Q4 リリース準備ボード',
      subtitle: 'デスクトップ・Web・モバイルのリアルタイム公開状況',
      badge: '公開準備完了',
      metrics: [
        { label: '対応環境', value: '6', note: 'Web · デスクトップ · モバイル' },
        { label: '差分削減率', value: '73%', note: 'RBDELTA1 バイナリ差分' },
        { label: 'テスト通過', value: '100%', note: '全スイート正常' },
        { label: '稼働率', value: '99.98%', note: 'Host & boxd 構成' },
      ],
      rowsTitle: 'アクティブリリース',
      rows: [
        { name: 'Desktop (macOS / Win / Linux)', ver: 'v0.1.22', status: '公開中' },
        { name: 'Web ワークスペース', ver: 'v0.1.22', status: '公開中' },
        { name: 'Android ネイティブ (Compose)', ver: 'v0.1.61', status: '公開中' },
        { name: 'iOS ネイティブ (SwiftUI)', ver: 'v0.1.49', status: '公開中' },
      ],
    },
    bots: [
      {
        name: 'Nova',
        description: 'チーフオブスタッフ — 日次ブリーフィング・タスク整理・Bot 連携',
        avatarShape: 'blob',
        avatarColor: 'blue',
        pinned: true,
        prompt: 'Q4 リリース準備状況の比較表と対話型ボードを作成してください。',
        reply: `全プラットフォームの **Q4 リリース準備状況** です：

| 環境 | 状態 | バージョン | 更新方式 |
| :--- | :---: | :---: | :---: |
| **Web ワークスペース** | 準備完了 | \`v0.1.22\` | 即時反映 |
| **デスクトップ** | 準備完了 | \`v0.1.22\` | \`RBDELTA1\` |
| **Android ネイティブ** | 準備完了 | \`v0.1.61\` | \`4.9 MB\` 差分 |
| **iOS ネイティブ** | 準備完了 | \`v0.1.49\` | 署名 OTA |

- **Host** と **boxd** 仮想 PC のヘルスチェックはすべて正常です。
- 下のカードからボードを開けます：{{CANVAS_LINK}}`,
      },
      {
        name: 'Atlas',
        description: 'DevOps / SRE — Docker Compose・CI・段階的ロールアウト',
        avatarShape: 'hex',
        avatarColor: 'green',
        pinned: false,
        prompt: 'Docker Compose 起動と運用のポイントをまとめてください。',
        reply: `全コンテナは正常です。次のコマンドで起動できます：

\`\`\`bash
cd box
docker compose up -d --build
\`\`\`

1. **段階リリース**：デスクトップとモバイルを個別に配信。
2. **差分 OTA**：Cloudflare R2 にベース版を保持し軽量更新。
3. **ホットリロード**：Host 再起動なしで OAuth / API モデル切替。`,
      },
      {
        name: 'Pixel',
        description: 'プロダクトデザイナー — トークン・モーション・Canvas 試作',
        avatarShape: 'flower',
        avatarColor: 'violet',
        pinned: false,
        prompt: 'ライト・ダーク共通のデザイントークンを共有してください。',
        reply: `Web・デスクトップ・iOS・Android の共通トークンを更新しました：

| トークン | ライト | ダーク | 用途 |
| :--- | :---: | :---: | :--- |
| \`--rok-bg\` | \`#FAF9F6\` | \`#0B0D12\` | 背景キャンバス |
| \`--rok-surface\` | \`#FFFFFF\` | \`#13161F\` | カード / パネル |
| \`--rok-accent\` | \`#0A84FF\` | \`#38BDF8\` | アクセント |`,
      },
      {
        name: 'Scout',
        description: 'リサーチ担当 — 競合調査・仕様整理・技術要約',
        avatarShape: 'sparkle',
        avatarColor: 'orange',
        pinned: false,
        prompt: 'セルフホスト型マルチ Bot 環境の利点を 3 点にまとめて。',
        reply: `- **データ主権**：認証情報・Markdown メモリ・ブラウザ環境を自前で管理。
- **役割特化**：専用 Bot と隔離仮想 PC により単一チャットより高効率。
- **ネイティブ体験**：リアルタイム音声・ギャラリー・Tailcat を全端末で活用。`,
      },
    ],
  },
  ko: {
    banner: {
      eyebrow: '멀티 BOT AI 워크스페이스',
      tagline: '프라이빗 멀티 Bot AI 워크스페이스',
      desc: '전문 AI 팀원에게 격리 클라우드 PC, 실시간 음성, 인터랙티브 Canvas를 연결하고 웹·데스크톱·iOS·Android에서 네이티브로 협업하세요.',
      pills: ['셀프 호스팅', '멀티 Bot 협업', '샌드박스 PC', '6개 플랫폼 네이티브'],
    },
    canvas: {
      title: 'Q4 릴리스 준비 보드',
      subtitle: '데스크톱·웹·모바일 실시간 배포 현황',
      badge: '출시 준비 완료',
      metrics: [
        { label: '지원 플랫폼', value: '6', note: '웹 · 데스크톱 · 모바일' },
        { label: '증분 절감률', value: '73%', note: 'RBDELTA1 바이너리 차분' },
        { label: '테스트 통과', value: '100%', note: '전체 스위트 정상' },
        { label: '가용성', value: '99.98%', note: 'Host & boxd 클러스터' },
      ],
      rowsTitle: '활성 릴리스 트랙',
      rows: [
        { name: 'Desktop (macOS / Win / Linux)', ver: 'v0.1.22', status: '배포됨' },
        { name: '웹 워크스페이스', ver: 'v0.1.22', status: '배포됨' },
        { name: 'Android 네이티브 (Compose)', ver: 'v0.1.61', status: '배포됨' },
        { name: 'iOS 네이티브 (SwiftUI)', ver: 'v0.1.49', status: '배포됨' },
      ],
    },
    bots: [
      {
        name: 'Nova',
        description: '총괄 어시스턴트 — 일일 브리핑, 작업 배정 및 멀티 Bot 조율',
        avatarShape: 'blob',
        avatarColor: 'blue',
        pinned: true,
        prompt: 'Q4 전 플랫폼 릴리스 준비 표와 인터랙티브 보드를 정리해 주세요.',
        reply: `전 플랫폼 **Q4 릴리스 준비 현황** 요약입니다:

| 플랫폼 | 상태 | 버전 | 업데이트 방식 |
| :--- | :---: | :---: | :---: |
| **웹 워크스페이스** | 준비 완료 | \`v0.1.22\` | 즉시 반영 |
| **데스크톱** | 준비 완료 | \`v0.1.22\` | \`RBDELTA1\` |
| **Android 네이티브** | 준비 완료 | \`v0.1.61\` | \`4.9 MB\` 패치 |
| **iOS 네이티브** | 준비 완료 | \`v0.1.49\` | 서명 OTA |

- **Host** 및 **boxd** 클라우드 PC 상태 점검을 모두 통과했습니다.
- 아래 카드에서 보드를 열어보세요: {{CANVAS_LINK}}`,
      },
      {
        name: 'Atlas',
        description: 'DevOps / SRE — Docker Compose, CI 파이프라인 및 롤백 관리',
        avatarShape: 'hex',
        avatarColor: 'green',
        pinned: false,
        prompt: 'Docker Compose 실행 및 배포 핵심 사항을 요약해 주세요.',
        reply: `컨테이너 상태가 정상입니다. 아래 명령어로 한 번에 시작합니다:

\`\`\`bash
cd box
docker compose up -d --build
\`\`\`

1. **독립 배포**: 데스크톱과 모바일 매니페스트를 개별 게시.
2. **차분 OTA**: Cloudflare R2 기준 패키지로 경량 패치 생성.
3. **핫 리로드**: Host 재시작 없이 OAuth / API 모델 즉시 전환.`,
      },
      {
        name: 'Pixel',
        description: '프로덕트 디자이너 — 디자인 토큰, 모션 및 Canvas 프로토타입',
        avatarShape: 'flower',
        avatarColor: 'violet',
        pinned: false,
        prompt: '라이트·다크 공통 디자인 토큰 표를 공유해 주세요.',
        reply: `웹·데스크톱·iOS·Android 공통 디자인 토큰을 동기화했습니다:

| 토큰 | 라이트 | 다크 | 용도 |
| :--- | :---: | :---: | :--- |
| \`--rok-bg\` | \`#FAF9F6\` | \`#0B0D12\` | 워크스페이스 배경 |
| \`--rok-surface\` | \`#FFFFFF\` | \`#13161F\` | 카드 / 패널 |
| \`--rok-accent\` | \`#0A84FF\` | \`#38BDF8\` | 활성 강조색 |`,
      },
      {
        name: 'Scout',
        description: '리서치 애널리스트 — 경쟁사 분석, 문서 및 기술 브리핑',
        avatarShape: 'sparkle',
        avatarColor: 'orange',
        pinned: false,
        prompt: '셀프 호스팅 멀티 Bot 워크스페이스의 장점을 3가지로 요약해 줘.',
        reply: `- **데이터 주권**: 자격 증명, Markdown 메모리, 브라우저 세션을 직접 보관.
- **역할 분담**: 전용 Bot과 격리 컴퓨터로 단일 채팅보다 뛰어난 생산성.
- **네이티브 경험**: 실시간 음성, 이미지 라이트박스, Tailcat을 어디서나 사용.`,
      },
    ],
  },
};

function adb(args, opts = {}) {
  return execFileSync(ADB, args, { encoding: opts.encoding ?? 'utf8', maxBuffer: 64 * 1024 * 1024, ...opts });
}

function adbShell(cmd) {
  return adb(['shell', cmd]).trim();
}

function capturePng(outPath) {
  const buf = execFileSync(ADB, ['exec-out', 'screencap', '-p'], { maxBuffer: 64 * 1024 * 1024 });
  if (outPath) fs.writeFileSync(outPath, buf);
  return buf;
}

function pngBufferToWebp(pngBuf, outPath, targetWidth = 780, quality = 88) {
  const tmpPng = `${outPath}.tmp.png`;
  fs.writeFileSync(tmpPng, pngBuf);
  const py = `
from PIL import Image
im = Image.open(${JSON.stringify(tmpPng)}).convert("RGB")
w = ${targetWidth}
if im.width > w:
    h = int(round(im.height * w / im.width))
    im = im.resize((w, h), Image.Resampling.LANCZOS)
im.save(${JSON.stringify(outPath)}, format="WEBP", quality=${quality}, method=4)
`;
  execFileSync('python3', ['-c', py], { stdio: 'inherit' });
  fs.rmSync(tmpPng, { force: true });
}

function dumpUiXml() {
  try {
    adbShell('uiautomator dump /sdcard/rokbot_ui.xml >/dev/null 2>&1');
    return adbShell('cat /sdcard/rokbot_ui.xml');
  } catch {
    return '';
  }
}

function parseBounds(boundsStr) {
  const m = String(boundsStr || '').match(/\[(\d+),(\d+)\]\[(\d+),(\d+)\]/);
  if (!m) return null;
  const [, x1, y1, x2, y2] = m.map(Number);
  return { x1, y1, x2, y2, cx: Math.round((x1 + x2) / 2), cy: Math.round((y1 + y2) / 2) };
}

function findNodeCenter(xml, predicate) {
  const nodeRe = /<node\s+([^>]+?)\/>/g;
  let m;
  while ((m = nodeRe.exec(xml)) !== null) {
    const attrs = m[1];
    const get = (k) => {
      const am = attrs.match(new RegExp(`${k}="([^"]*)"`));
      return am ? am[1] : '';
    };
    const node = {
      text: get('text'),
      desc: get('content-desc'),
      cls: get('class'),
      clickable: get('clickable') === 'true',
      bounds: parseBounds(get('bounds')),
    };
    if (node.bounds && predicate(node)) return node.bounds;
  }
  return null;
}

function getFfmpegExe() {
  return execFileSync('python3', ['-c', 'import imageio_ffmpeg; print(imageio_ffmpeg.get_ffmpeg_exe())'], { encoding: 'utf8' }).trim();
}

function buildCanvasHtml(spec) {
  const cards = spec.metrics.map((m) => `
    <div class="metric">
      <div class="m-label">${m.label}</div>
      <div class="m-val">${m.value}</div>
      <div class="m-note">${m.note}</div>
    </div>`).join('');
  const rows = spec.rows.map((r) => `
    <div class="row">
      <div class="r-name">${r.name}</div>
      <div class="r-right"><span class="ver">${r.ver}</span><span class="pill">${r.status}</span></div>
    </div>`).join('');
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "PingFang TC", "Hiragino Sans", "Apple SD Gothic Neo", sans-serif;
    background: #faf9f6; color: #111318; padding: 28px;
  }
  .top { display: flex; justify-content: space-between; align-items: flex-start; gap: 16px; margin-bottom: 22px; }
  h1 { font-size: 24px; font-weight: 700; letter-spacing: -0.02em; }
  .sub { font-size: 13px; color: #64748b; margin-top: 4px; }
  .badge { padding: 6px 12px; border-radius: 999px; background: rgba(16,185,129,0.12); color: #047857; font-size: 12px; font-weight: 600; white-space: nowrap; }
  .grid { display: grid; grid-template-columns: repeat(4, 1fr); gap: 14px; margin-bottom: 22px; }
  .metric { background: #fff; border: 1px solid rgba(15,23,42,0.08); border-radius: 16px; padding: 16px; }
  .m-label { font-size: 12px; color: #64748b; font-weight: 500; }
  .m-val { font-size: 28px; font-weight: 700; letter-spacing: -0.03em; margin: 6px 0 4px; color: #0f172a; }
  .m-note { font-size: 11.5px; color: #94a3b8; }
  .panel { background: #fff; border: 1px solid rgba(15,23,42,0.08); border-radius: 18px; overflow: hidden; }
  .panel-head { padding: 14px 18px; border-bottom: 1px solid rgba(15,23,42,0.06); font-size: 13px; font-weight: 600; color: #334155; }
  .row { display: flex; justify-content: space-between; align-items: center; padding: 13px 18px; border-bottom: 1px solid rgba(15,23,42,0.05); font-size: 13.5px; }
  .row:last-child { border-bottom: none; }
  .r-name { font-weight: 500; color: #0f172a; }
  .r-right { display: flex; align-items: center; gap: 10px; }
  .ver { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; color: #475569; background: #f1f5f9; padding: 3px 8px; border-radius: 6px; }
  .pill { font-size: 11.5px; font-weight: 600; color: #0369a1; background: rgba(10,132,255,0.10); padding: 3px 10px; border-radius: 999px; }
</style>
</head>
<body>
  <div class="top">
    <div><h1>${spec.title}</h1><div class="sub">${spec.subtitle}</div></div>
    <div class="badge">${spec.badge}</div>
  </div>
  <div class="grid">${cards}</div>
  <div class="panel">
    <div class="panel-head">${spec.rowsTitle}</div>
    ${rows}
  </div>
</body>
</html>`;
}

function buildBannerHtml(theme, locale, bannerSpec, desktopWebpPath, mobileWebpPath) {
  const isDark = theme === 'dark';
  const toDataUri = (p, mime) => `data:${mime};base64,${fs.readFileSync(p).toString('base64')}`;
  const logoUri = toDataUri(LOGO_PNG, 'image/png');
  const desktopUri = toDataUri(desktopWebpPath, 'image/webp');
  const mobileUri = toDataUri(mobileWebpPath, 'image/webp');
  const bg = isDark
    ? 'radial-gradient(ellipse 68% 95% at 78% 50%, rgba(10,132,255,0.22) 0%, rgba(10,132,255,0.04) 48%, transparent 72%), radial-gradient(ellipse 46% 70% at 14% 28%, rgba(250,247,239,0.07) 0%, transparent 65%), linear-gradient(135deg, #0b0d12 0%, #10131a 52%, #0c1018 100%)'
    : 'radial-gradient(ellipse 68% 95% at 78% 50%, rgba(10,132,255,0.14) 0%, rgba(10,132,255,0.03) 48%, transparent 72%), radial-gradient(ellipse 46% 70% at 14% 24%, rgba(232,225,210,0.65) 0%, transparent 68%), linear-gradient(135deg, #fbfaf6 0%, #f5f3ee 52%, #eef3fb 100%)';
  const borderCol = isDark ? 'rgba(255,255,255,0.09)' : 'rgba(15,23,42,0.09)';
  const fg = isDark ? '#f8fafc' : '#0f172a';
  const sub = isDark ? '#94a3b8' : '#475569';
  const pillBg = isDark ? 'rgba(255,255,255,0.06)' : 'rgba(255,255,255,0.86)';
  const pillBorder = isDark ? 'rgba(255,255,255,0.12)' : 'rgba(15,23,42,0.10)';
  const pillFg = isDark ? '#e2e8f0' : '#1e293b';
  const dotBg = isDark ? '#38bdf8' : '#0a84ff';
  const gridColor = isDark ? 'rgba(255,255,255,0.035)' : 'rgba(15,23,42,0.035)';
  const deviceBorder = isDark ? 'rgba(255,255,255,0.16)' : 'rgba(15,23,42,0.12)';
  const deviceShadow = isDark ? '0 32px 70px rgba(0,0,0,0.62)' : '0 28px 60px rgba(15,23,42,0.16)';
  const phoneShadow = isDark ? '0 24px 55px rgba(0,0,0,0.72)' : '0 22px 50px rgba(15,23,42,0.22)';
  const logoShadow = isDark ? '0 18px 44px rgba(0,0,0,0.55)' : '0 14px 32px rgba(15,23,42,0.14)';
  const eyebrowBg = isDark ? 'rgba(10,132,255,0.16)' : 'rgba(10,132,255,0.10)';
  const eyebrowBorder = isDark ? 'rgba(56,189,248,0.30)' : 'rgba(10,132,255,0.24)';
  const eyebrowFg = isDark ? '#7dd3fc' : '#0369a1';
  const chromeBarBg = isDark ? '#1c1f26' : '#f1f5f9';
  const phoneFrameBg = isDark ? '#0f1115' : '#18181b';
  const pillsHtml = bannerSpec.pills.map((p) => `<span class="pill"><i></i>${p}</span>`).join('');
  return `<!doctype html>
<html lang="${locale}">
<head><meta charset="utf-8" /><style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: 1600px; height: 480px; overflow: hidden; background: transparent;
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Display", "PingFang SC", "PingFang TC", "Hiragino Sans", "Apple SD Gothic Neo", "Segoe UI", sans-serif;
    -webkit-font-smoothing: antialiased;
  }
  .canvas { position: relative; width: 1600px; height: 480px; background: ${bg}; border-radius: 28px; border: 1.5px solid ${borderCol}; overflow: hidden; display: flex; align-items: center; padding: 0 72px; }
  .grid { position: absolute; inset: 0; background-image: linear-gradient(to right, ${gridColor} 1px, transparent 1px), linear-gradient(to bottom, ${gridColor} 1px, transparent 1px); background-size: 44px 44px; mask-image: radial-gradient(ellipse 85% 95% at 50% 50%, black 35%, transparent 100%); -webkit-mask-image: radial-gradient(ellipse 85% 95% at 50% 50%, black 35%, transparent 100%); }
  .left { position: relative; z-index: 2; width: 690px; display: flex; flex-direction: column; gap: 18px; }
  .brand-row { display: flex; align-items: center; gap: 24px; }
  .logo-wrap { width: 108px; height: 108px; border-radius: 26px; overflow: hidden; box-shadow: ${logoShadow}; flex-shrink: 0; }
  .logo-wrap img { width: 100%; height: 100%; display: block; }
  .title-block { display: flex; flex-direction: column; gap: 8px; }
  .eyebrow { display: inline-flex; align-items: center; gap: 8px; width: fit-content; padding: 5px 12px; border-radius: 999px; background: ${eyebrowBg}; border: 1px solid ${eyebrowBorder}; color: ${eyebrowFg}; font-size: 13px; font-weight: 700; letter-spacing: 0.04em; }
  .eyebrow .dot { width: 7px; height: 7px; border-radius: 999px; background: ${dotBg}; }
  h1 { font-size: 74px; font-weight: 800; letter-spacing: -0.04em; line-height: 0.98; color: ${fg}; }
  .tagline { font-size: 27px; font-weight: 650; letter-spacing: -0.02em; color: ${fg}; line-height: 1.25; }
  .desc { font-size: 16.5px; line-height: 1.5; color: ${sub}; max-width: 600px; }
  .pills { display: flex; flex-wrap: wrap; gap: 9px; margin-top: 2px; }
  .pill { display: inline-flex; align-items: center; gap: 7px; padding: 7px 14px; border-radius: 999px; background: ${pillBg}; border: 1px solid ${pillBorder}; color: ${pillFg}; font-size: 13.5px; font-weight: 600; }
  .pill i { width: 6px; height: 6px; border-radius: 999px; background: ${dotBg}; display: inline-block; }
  .right { position: relative; z-index: 2; flex: 1; height: 100%; }
  .desktop-frame { position: absolute; right: -44px; top: 52px; width: 690px; border-radius: 16px; overflow: hidden; border: 1px solid ${deviceBorder}; box-shadow: ${deviceShadow}; transform: perspective(1400px) rotateY(-8deg) rotateX(2deg); background: ${chromeBarBg}; }
  .chrome-bar { height: 26px; background: ${chromeBarBg}; display: flex; align-items: center; gap: 7px; padding: 0 12px; border-bottom: 1px solid ${deviceBorder}; }
  .chrome-dot { width: 9px; height: 9px; border-radius: 999px; }
  .desktop-frame img { width: 100%; height: 408px; object-fit: cover; object-position: top center; display: block; }
  .phone-frame { position: absolute; left: 22px; bottom: -36px; width: 210px; border-radius: 32px; padding: 8px; background: ${phoneFrameBg}; box-shadow: ${phoneShadow}; transform: perspective(1200px) rotateY(8deg) rotate(-3deg); z-index: 4; }
  .phone-frame img { width: 100%; height: 390px; object-fit: cover; object-position: top center; border-radius: 24px; display: block; }
</style></head>
<body>
  <div class="canvas">
    <div class="grid"></div>
    <div class="left">
      <div class="brand-row">
        <div class="logo-wrap"><img src="${logoUri}" alt="RokBot" /></div>
        <div class="title-block">
          <div class="eyebrow"><span class="dot"></span>${bannerSpec.eyebrow}</div>
          <h1>RokBot</h1>
        </div>
      </div>
      <div class="tagline">${bannerSpec.tagline}</div>
      <div class="desc">${bannerSpec.desc}</div>
      <div class="pills">${pillsHtml}</div>
    </div>
    <div class="right">
      <div class="desktop-frame">
        <div class="chrome-bar">
          <span class="chrome-dot" style="background:#ff5f57"></span>
          <span class="chrome-dot" style="background:#febc2e"></span>
          <span class="chrome-dot" style="background:#28c840"></span>
        </div>
        <img src="${desktopUri}" alt="Desktop" />
      </div>
      <div class="phone-frame"><img src="${mobileUri}" alt="Mobile" /></div>
    </div>
  </div>
</body></html>`;
}

function renderHtmlToPng(html, outPng, width, height) {
  const tmpHtml = `${outPng}.html`;
  fs.writeFileSync(tmpHtml, html);
  execFileSync(CHROME, [
    '--headless=new',
    '--disable-gpu',
    '--hide-scrollbars',
    '--no-first-run',
    `--window-size=${width},${height}`,
    '--default-background-color=00000000',
    `--screenshot=${outPng}`,
    `file://${tmpHtml}`,
  ], { stdio: 'ignore' });
  fs.rmSync(tmpHtml, { force: true });
}

function renderOgImage() {
  const toDataUri = (p, mime) => `data:${mime};base64,${fs.readFileSync(p).toString('base64')}`;
  const logoUri = toDataUri(LOGO_PNG, 'image/png');
  const enDesktop = toDataUri(path.join(OUT_ROOT, 'en/desktop-chat.webp'), 'image/webp');
  const enMobile = toDataUri(path.join(OUT_ROOT, 'en/mobile-chat.webp'), 'image/webp');
  const html = `<!doctype html><html><head><meta charset="utf-8" /><style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    html, body { width: 1200px; height: 630px; overflow: hidden; font-family: -apple-system, BlinkMacSystemFont, "SF Pro Display", "Segoe UI", sans-serif; background: radial-gradient(ellipse 65% 80% at 80% 45%, rgba(10,132,255,0.22), transparent 68%), linear-gradient(135deg, #0b0d12 0%, #10141d 100%); color: #f8fafc; }
    .wrap { width: 1200px; height: 630px; position: relative; padding: 64px; display: flex; flex-direction: column; justify-content: center; gap: 22px; }
    .grid { position: absolute; inset: 0; background-image: linear-gradient(to right, rgba(255,255,255,0.035) 1px, transparent 1px), linear-gradient(to bottom, rgba(255,255,255,0.035) 1px, transparent 1px); background-size: 40px 40px; }
    .left { position: relative; z-index: 2; width: 540px; display: flex; flex-direction: column; gap: 18px; }
    .brand { display: flex; align-items: center; gap: 20px; }
    .brand img { width: 84px; height: 84px; border-radius: 22px; box-shadow: 0 18px 44px rgba(0,0,0,0.5); }
    .brand h1 { font-size: 62px; font-weight: 800; letter-spacing: -0.04em; }
    h2 { font-size: 32px; font-weight: 650; line-height: 1.2; letter-spacing: -0.02em; }
    p { font-size: 18px; color: #94a3b8; line-height: 1.5; }
    .tags { display: flex; flex-wrap: wrap; gap: 8px; }
    .tag { padding: 7px 14px; border-radius: 999px; background: rgba(255,255,255,0.07); border: 1px solid rgba(255,255,255,0.14); font-size: 14px; font-weight: 600; color: #e2e8f0; }
    .desk { position: absolute; right: -60px; top: 88px; width: 620px; border-radius: 16px; overflow: hidden; border: 1px solid rgba(255,255,255,0.16); box-shadow: 0 36px 80px rgba(0,0,0,0.65); transform: perspective(1200px) rotateY(-8deg); z-index: 2; }
    .desk img { width: 100%; display: block; }
    .mob { position: absolute; right: 410px; bottom: -26px; width: 182px; border-radius: 28px; padding: 7px; background: #14171f; border: 1px solid rgba(255,255,255,0.18); box-shadow: 0 28px 60px rgba(0,0,0,0.72); transform: perspective(1000px) rotateY(8deg) rotate(-3deg); z-index: 3; }
    .mob img { width: 100%; border-radius: 22px; display: block; }
  </style></head><body><div class="wrap"><div class="grid"></div>
    <div class="left">
      <div class="brand"><img src="${logoUri}" alt="RokBot" /><h1>RokBot</h1></div>
      <h2>Your Private Multi-Bot AI Workspace</h2>
      <p>Self-hosted Host &amp; Linux cloud computers with native Web, macOS, Windows, Linux, iOS &amp; Android apps.</p>
      <div class="tags"><span class="tag">Self-Hosted</span><span class="tag">boxd Cloud PC</span><span class="tag">Tailcat</span><span class="tag">RBDELTA1 OTA</span></div>
    </div>
    <div class="desk"><img src="${enDesktop}" alt="Desktop" /></div>
    <div class="mob"><img src="${enMobile}" alt="Mobile" /></div>
  </div></body></html>`;
  fs.mkdirSync(path.dirname(SITE_OG_PATH), { recursive: true });
  renderHtmlToPng(html, SITE_OG_PATH, 1200, 630);
  console.log('Generated site/og.png');
}

function renderSocialPreview() {
  const toDataUri = (p, mime) => `data:${mime};base64,${fs.readFileSync(p).toString('base64')}`;
  const logoUri = toDataUri(LOGO_PNG, 'image/png');
  const enDesktop = toDataUri(path.join(OUT_ROOT, 'en/desktop-chat.webp'), 'image/webp');
  const enMobile = toDataUri(path.join(OUT_ROOT, 'en/mobile-chat.webp'), 'image/webp');
  const html = `<!doctype html><html><head><meta charset="utf-8" /><style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    html, body {
      width: 1280px; height: 640px; overflow: hidden;
      font-family: -apple-system, BlinkMacSystemFont, "SF Pro Display", "Segoe UI", sans-serif;
      -webkit-font-smoothing: antialiased;
      background:
        radial-gradient(ellipse 68% 95% at 78% 50%, rgba(10,132,255,0.16) 0%, rgba(10,132,255,0.03) 50%, transparent 74%),
        radial-gradient(ellipse 46% 72% at 14% 22%, rgba(232,225,210,0.68) 0%, transparent 70%),
        linear-gradient(135deg, #fbfaf6 0%, #f5f3ee 52%, #eef3fb 100%);
      color: #0f172a;
    }
    .canvas { position: relative; width: 1280px; height: 640px; overflow: hidden; display: flex; align-items: center; }
    .grid {
      position: absolute; inset: 0;
      background-image:
        linear-gradient(to right, rgba(15,23,42,0.04) 1px, transparent 1px),
        linear-gradient(to bottom, rgba(15,23,42,0.04) 1px, transparent 1px);
      background-size: 44px 44px;
      mask-image: radial-gradient(ellipse 92% 96% at 50% 50%, black 40%, transparent 100%);
      -webkit-mask-image: radial-gradient(ellipse 92% 96% at 50% 50%, black 40%, transparent 100%);
    }
    .left {
      position: relative; z-index: 2;
      margin-left: 64px; width: 520px;
      display: flex; flex-direction: column; gap: 22px;
    }
    .brand-row { display: flex; align-items: center; gap: 22px; }
    .logo-wrap {
      width: 112px; height: 112px; border-radius: 28px; overflow: hidden; flex-shrink: 0;
      box-shadow: 0 18px 40px rgba(15,23,42,0.16), 0 4px 12px rgba(15,23,42,0.08);
    }
    .logo-wrap img { width: 100%; height: 100%; display: block; }
    .title-block { display: flex; flex-direction: column; gap: 8px; }
    .eyebrow {
      display: inline-flex; align-items: center; gap: 8px; width: fit-content;
      padding: 6px 13px; border-radius: 999px;
      background: rgba(10,132,255,0.10); border: 1px solid rgba(10,132,255,0.24);
      color: #0369a1; font-size: 13px; font-weight: 700; letter-spacing: 0.05em;
    }
    .eyebrow .dot { width: 7px; height: 7px; border-radius: 999px; background: #0a84ff; }
    h1 { font-size: 76px; font-weight: 800; letter-spacing: -0.045em; line-height: 0.96; color: #0f172a; }
    .tagline { font-size: 29px; font-weight: 700; letter-spacing: -0.025em; line-height: 1.2; color: #0f172a; }
    .desc { font-size: 17.5px; line-height: 1.56; color: #475569; max-width: 500px; }
    .pills { display: flex; flex-wrap: wrap; gap: 10px; margin-top: 2px; max-width: 510px; }
    .pill {
      display: inline-flex; align-items: center; gap: 7px;
      padding: 8px 14px; border-radius: 999px;
      background: rgba(255,255,255,0.88); border: 1px solid rgba(15,23,42,0.10);
      box-shadow: 0 2px 8px rgba(15,23,42,0.04);
      color: #1e293b; font-size: 13.5px; font-weight: 600;
    }
    .pill i { width: 6px; height: 6px; border-radius: 999px; background: #0a84ff; display: inline-block; }
    .desk {
      position: absolute; right: -46px; top: 42px; width: 640px;
      border-radius: 18px; overflow: hidden;
      border: 1px solid rgba(15,23,42,0.13);
      box-shadow: 0 34px 74px rgba(15,23,42,0.18), 0 8px 20px rgba(15,23,42,0.08);
      transform: perspective(1400px) rotateY(-7deg) rotateX(1.5deg);
      background: #f1f5f9; z-index: 2;
    }
    .chrome-bar {
      height: 28px; background: #f1f5f9;
      display: flex; align-items: center; gap: 7px; padding: 0 13px;
      border-bottom: 1px solid rgba(15,23,42,0.10);
    }
    .chrome-dot { width: 9px; height: 9px; border-radius: 999px; }
    .desk img { width: 100%; height: 528px; object-fit: cover; object-position: top center; display: block; }
    .mob {
      position: absolute; right: 432px; bottom: -28px; width: 224px;
      border-radius: 34px; padding: 8px; background: #18181b;
      border: 1px solid rgba(255,255,255,0.14);
      box-shadow: 0 28px 60px rgba(15,23,42,0.28), 0 8px 20px rgba(15,23,42,0.16);
      transform: perspective(1200px) rotateY(7deg) rotate(-2.5deg);
      z-index: 4;
    }
    .mob img { width: 100%; height: 468px; object-fit: cover; object-position: top center; border-radius: 26px; display: block; }
  </style></head><body>
    <div class="canvas">
      <div class="grid"></div>
      <div class="left">
        <div class="brand-row">
          <div class="logo-wrap"><img src="${logoUri}" alt="RokBot" /></div>
          <div class="title-block">
            <div class="eyebrow"><span class="dot"></span>MULTI-BOT AI WORKSPACE</div>
            <h1>RokBot</h1>
          </div>
        </div>
        <div class="tagline">Your Private Multi-Bot AI Workspace</div>
        <div class="desc">Run specialized AI teammates with sandboxed computers, realtime voice, interactive Canvas, and native apps across desktop, web, iOS, and Android.</div>
        <div class="pills">
          <span class="pill"><i></i>Self-Hosted</span>
          <span class="pill"><i></i>Multi-Bot Teams</span>
          <span class="pill"><i></i>Bot Computers</span>
          <span class="pill"><i></i>Native Cross-Platform</span>
          <span class="pill"><i></i>Tailcat Remote</span>
          <span class="pill"><i></i>Realtime Voice</span>
        </div>
      </div>
      <div class="desk">
        <div class="chrome-bar">
          <span class="chrome-dot" style="background:#ff5f57"></span>
          <span class="chrome-dot" style="background:#febc2e"></span>
          <span class="chrome-dot" style="background:#28c840"></span>
        </div>
        <img src="${enDesktop}" alt="Desktop" />
      </div>
      <div class="mob"><img src="${enMobile}" alt="Mobile" /></div>
    </div>
  </body></html>`;
  fs.mkdirSync(path.dirname(SOCIAL_PREVIEW_PATH), { recursive: true });
  const tmpHtml = `${SOCIAL_PREVIEW_PATH}.html`;
  fs.writeFileSync(tmpHtml, html);
  execFileSync(CHROME, [
    '--headless=new',
    '--disable-gpu',
    '--hide-scrollbars',
    '--no-first-run',
    '--force-device-scale-factor=1',
    '--window-size=1280,640',
    '--default-background-color=00000000',
    `--screenshot=${SOCIAL_PREVIEW_PATH}`,
    `file://${tmpHtml}`,
  ], { stdio: 'ignore' });
  fs.rmSync(tmpHtml, { force: true });
  if (fs.statSync(SOCIAL_PREVIEW_PATH).size >= 950 * 1024) {
    const py = `
from PIL import Image
p = ${JSON.stringify(SOCIAL_PREVIEW_PATH)}
im = Image.open(p).convert("RGB")
im.save(p, format="PNG", optimize=True, compress_level=9)
`;
    execFileSync('python3', ['-c', py], { stdio: 'inherit' });
  }
  console.log('Generated docs/assets/social-preview.png');
}

function renderPoster(tag) {
  const isZh = tag === 'zh';
  const deskPath = path.join(DEFAULT_VIDEO_FRAMES, tag, '01_open.png');
  const mobPath = path.join(OUT_ROOT, isZh ? 'zh-CN/mobile-chat.webp' : 'en/mobile-chat.webp');
  if (!fs.existsSync(deskPath) || !fs.existsSync(mobPath)) {
    console.warn(`Skipping poster-${tag}: missing ${deskPath} or ${mobPath}`);
    return;
  }
  const deskUri = `data:image/png;base64,${fs.readFileSync(deskPath).toString('base64')}`;
  const mobUri = `data:image/webp;base64,${fs.readFileSync(mobPath).toString('base64')}`;
  const outPng = path.join(REPO, 'docs/assets', isZh ? 'intro-poster-zh.png' : 'intro-poster.png');
  const sitePng = path.join(REPO, 'site/img', isZh ? 'intro-poster-zh.png' : 'intro-poster.png');
  const html = `<!doctype html>
<html><head><meta charset="utf-8" /><style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    width: 1920px; height: 1080px; overflow: hidden; position: relative;
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Display", "PingFang SC", sans-serif;
    background:
      radial-gradient(circle at 18% 22%, rgba(56,189,248,0.28), transparent 46%),
      radial-gradient(circle at 82% 76%, rgba(16,185,129,0.22), transparent 48%),
      linear-gradient(145deg, #090c14 0%, #111827 52%, #070910 100%);
    color: #f8fafc;
  }
  .left { position: absolute; left: 88px; top: 185px; width: 650px; }
  .eyebrow {
    display: inline-flex; align-items: center; gap: 10px;
    padding: 8px 18px; border-radius: 999px;
    border: 1px solid rgba(56,189,248,0.38); background: rgba(56,189,248,0.12);
    color: #7dd3fc; font-size: 18px; font-weight: 700; letter-spacing: 0.06em;
    margin-bottom: 28px;
  }
  .dot { width: 10px; height: 10px; border-radius: 50%; background: #38bdf8; }
  h1 { font-size: 74px; line-height: 1.06; font-weight: 800; letter-spacing: -0.03em; margin-bottom: 24px; }
  p { font-size: 27px; line-height: 1.5; color: #cbd5e1; margin-bottom: 36px; }
  .pills { display: flex; flex-wrap: wrap; gap: 12px; }
  .pill {
    padding: 10px 18px; border-radius: 999px; font-size: 18px; font-weight: 600;
    background: rgba(255,255,255,0.08); border: 1px solid rgba(255,255,255,0.14); color: #e2e8f0;
  }
  .desk {
    position: absolute; right: 110px; top: 150px; width: 980px; border-radius: 22px; overflow: hidden;
    border: 1px solid rgba(255,255,255,0.16);
    box-shadow: 0 40px 100px rgba(0,0,0,0.68);
    transform: perspective(1800px) rotateY(-6deg) rotateX(2deg);
    background: #141821;
  }
  .bar { height: 34px; background: #1c2230; display: flex; align-items: center; gap: 8px; padding: 0 14px; }
  .bar span { width: 11px; height: 11px; border-radius: 50%; }
  .desk img { width: 100%; display: block; }
  .mob {
    position: absolute; right: 64px; bottom: 84px; width: 256px; border-radius: 36px; padding: 8px;
    background: linear-gradient(155deg, #2e3442, #0d1016);
    box-shadow: 0 36px 80px rgba(0,0,0,0.75); border: 1px solid rgba(255,255,255,0.18);
  }
  .mob img { width: 100%; max-height: 520px; object-fit: cover; object-position: top center; border-radius: 28px; display: block; }
  .play {
    position: absolute; left: 50%; top: 50%; transform: translate(-50%, -50%);
    width: 112px; height: 112px; border-radius: 50%;
    background: rgba(15,23,42,0.72); border: 2px solid rgba(255,255,255,0.7);
    backdrop-filter: blur(12px);
    display: grid; place-items: center;
    box-shadow: 0 24px 60px rgba(0,0,0,0.55);
  }
  .tri { width: 0; height: 0; margin-left: 8px; border-left: 32px solid #fff; border-top: 20px solid transparent; border-bottom: 20px solid transparent; }
</style></head><body>
  <div class="left">
    <div class="eyebrow"><span class="dot"></span>ROKBOT v0.1.22 · 1080P HD</div>
    <h1>${isZh ? '私有化多 Bot<br/>AI 工作空间' : 'Your Private<br/>Multi-Bot Workspace'}</h1>
    <p>${isZh ? '九幕实机演示：交互画布、多 Bot 群聊、boxd 云电脑、实时语音、用量与上下文统计、主动关怀与插件工作台。' : '9-act real UI film: Interactive Canvas, Group Chat, boxd Cloud PC, Realtime Voice, Usage & Context Analytics, Proactive Care & Plugins.'}</p>
    <div class="pills">
      ${(isZh ? ['六端原生', '语音通话', '交互画布', '云电脑审批', '用量 & 上下文', '主动关怀'] : ['6 Native Apps', 'Voice Calls', 'Live Canvas', 'boxd Sandbox', 'Usage & Context', 'Proactive Care']).map((x) => `<span class="pill">${x}</span>`).join('')}
    </div>
  </div>
  <div class="desk">
    <div class="bar"><span style="background:#ff5f57"></span><span style="background:#febc2e"></span><span style="background:#28c840"></span></div>
    <img src="${deskUri}" />
  </div>
  <div class="mob"><img src="${mobUri}" /></div>
  <div class="play"><div class="tri"></div></div>
</body></html>`;
  renderHtmlToPng(html, outPng, 1920, 1080);
  fs.copyFileSync(outPng, sitePng);
  console.log(`Saved poster ${outPng} & ${sitePng}`);
}

async function waitForHttp(url, timeoutMs = 20000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url);
      if (res.ok || res.status === 401 || res.status === 302) return res;
    } catch {}
    await sleep(250);
  }
  throw new Error(`Timed out waiting for ${url}`);
}

async function api(baseUrl, pathname, token, body) {
  const headers = { 'content-type': 'application/json' };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(`${baseUrl}${pathname}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body ?? {}),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, json, text };
}

function patchDbAndSeedUsage(dataDir, botReplies, userId, defaultAgentId) {
  const py = `
import glob, json, sqlite3, time, uuid

data_dir = ${JSON.stringify(dataDir)}
bot_replies = json.loads(${JSON.stringify(JSON.stringify(botReplies))})
user_id = ${JSON.stringify(userId)}
default_agent_id = ${JSON.stringify(defaultAgentId)}

dbs = sorted(glob.glob(data_dir + "/**/*.sqlite*", recursive=True) + glob.glob(data_dir + "/**/*.db*", recursive=True))
dbs = [d for d in dbs if not d.endswith(("-wal", "-shm"))]
for db_path in dbs:
    con = sqlite3.connect(db_path)
    cur = con.cursor()
    tables = [r[0] for r in cur.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()]
    if "transcript_entries" not in tables:
        con.close()
        continue

    def replace_demo(obj, new_text):
        changed = False
        if isinstance(obj, dict):
            for k, v in list(obj.items()):
                if isinstance(v, str) and ("Demo response from" in v or "Here is the Markdown summary table" in v):
                    obj[k] = new_text
                    changed = True
                elif isinstance(v, (dict, list)):
                    if replace_demo(v, new_text):
                        changed = True
        elif isinstance(obj, list):
            for i, v in enumerate(obj):
                if isinstance(v, str) and ("Demo response from" in v or "Here is the Markdown summary table" in v):
                    obj[i] = new_text
                    changed = True
                elif isinstance(v, (dict, list)):
                    if replace_demo(v, new_text):
                        changed = True
        return changed

    for agent_id, new_text in bot_replies.items():
        rows = cur.execute("SELECT id, payload_json FROM transcript_entries WHERE agent_id = ? ORDER BY seq ASC", (agent_id,)).fetchall()
        for row_id, pjson in rows:
            if "Demo response from" not in pjson and "Here is the Markdown summary table" not in pjson:
                continue
            try:
                payload = json.loads(pjson)
            except Exception:
                continue
            if replace_demo(payload, new_text):
                cur.execute("UPDATE transcript_entries SET payload_json = ? WHERE agent_id = ? AND id = ?", (json.dumps(payload), agent_id, row_id))
        cols = [r[1] for r in cur.execute("PRAGMA table_info(agents)").fetchall()]
        preview = new_text.replace("**", "").replace("\`", "").splitlines()[0][:80]
        for col in ("last_message_preview", "last_message_text", "preview"):
            if col in cols:
                cur.execute(f"UPDATE agents SET {col} = ? WHERE id = ?", (preview, agent_id))

    if "token_usage_events" in tables:
        real_uid = user_id
        if "users" in tables:
            urow = cur.execute("SELECT id FROM users LIMIT 1").fetchone()
            if urow and urow[0]:
                real_uid = urow[0]
        cols = [r[1] for r in cur.execute("PRAGMA table_info(token_usage_events)").fetchall()]
        now_ms = int(time.time() * 1000)
        models = [
            ("openai", "gpt-5.4", 0.020),
            ("google", "gemini-3.1-pro", 0.012),
            ("deepseek", "deepseek-v4", 0.006),
            ("qwen", "qwen3-coder-plus", 0.005),
        ]
        kinds = ["chat", "chat", "tool", "voice", "proactive"]
        agent_ids = list(bot_replies.keys()) or [default_agent_id]
        inserted = 0
        for i in range(18):
            provider_id, model, _ = models[i % len(models)]
            kind = kinds[i % len(kinds)]
            aid = agent_ids[i % len(agent_ids)]
            inp = 4200 + (i * 1150) % 9500
            out = 580 + (i * 290) % 2100
            cached = int(inp * (0.28 + (i % 4) * 0.14))
            reasoning = 210 + (i * 75) % 800 if i % 2 == 0 else 0
            latency = 1100 + (i * 380) % 3400
            ttft = 340 + (i * 95) % 620
            ts = now_ms - (18 - i) * 3200 * 1000
            row = {
                "id": f"usage-shot-{i}-{uuid.uuid4().hex[:6]}",
                "user_id": real_uid,
                "agent_id": aid,
                "provider_id": provider_id,
                "profile_id": f"prof-{provider_id}",
                "model": model,
                "kind": kind,
                "status": "ok",
                "input_tokens": inp,
                "output_tokens": out,
                "cached_tokens": cached,
                "reasoning_tokens": reasoning,
                "latency_ms": latency,
                "ttft_ms": ttft,
                "generation_ms": max(200, latency - ttft),
                "cost_usd": round(((inp - cached) * 0.000003 + cached * 0.0000003 + out * 0.000015) * (1.1 if i % 3 == 0 else 0.9), 5),
                "created_at_ms": ts,
            }
            use_cols = [c for c in cols if c in row]
            placeholders = ",".join("?" for _ in use_cols)
            cur.execute(
                f"INSERT INTO token_usage_events ({','.join(use_cols)}) VALUES ({placeholders})",
                tuple(row[c] for c in use_cols),
            )
            inserted += 1
        print(f"Seeded {inserted} usage rows for user_id={real_uid}")
    con.commit()
    con.close()
`;
  execFileSync('python3', ['-c', py], { stdio: 'inherit' });
}

async function dismissOnboardingIfNeeded() {
  for (let i = 0; i < 6; i++) {
    const xml = dumpUiXml();
    const isOnboarding = /Step 1\s*·|第 1 步\s*·|1\s*단계\s*·|ステップ\s*1|Your Personal AI Crew|打造你的专属 AI 团队|打造你的專屬 AI 團隊/i.test(xml);
    const hasNova = xml.includes('Nova');
    if (hasNova && !isOnboarding) return xml;
    if (isOnboarding) {
      const skip = findNodeCenter(xml, (n) => /^(skip|done|got it|not now|跳过|略過|スキップ|건너뛰기|開始使用|开始使用)$/i.test(n.text.trim()));
      if (skip) {
        adbShell(`input tap ${skip.cx} ${skip.cy}`);
      } else {
        adbShell('input keyevent KEYCODE_BACK');
      }
      await sleep(1400);
      continue;
    }
    await sleep(1200);
  }
  return dumpUiXml();
}

function transcodeToDemoWebp(mp4Path, outWebp) {
  const ffmpeg = getFfmpegExe();
  const attempts = [
    { fps: 10, width: 360, q: 78 },
    { fps: 9, width: 340, q: 72 },
    { fps: 8, width: 320, q: 66 },
  ];
  for (const a of attempts) {
    execFileSync(ffmpeg, [
      '-y', '-i', mp4Path,
      '-vf', `fps=${a.fps},scale=${a.width}:-2:flags=lanczos`,
      '-c:v', 'libwebp_anim',
      '-loop', '0',
      '-preset', 'picture',
      '-compression_level', '5',
      '-q:v', String(a.q),
      '-an',
      outWebp,
    ], { stdio: 'pipe' });
    const sz = fs.statSync(outWebp).size;
    console.log(`  transcoded demo-mobile.webp (${a.fps}fps, ${a.width}px, q=${a.q}) -> ${(sz / 1024).toFixed(1)} KB`);
    if (sz <= 2.4 * 1024 * 1024) return sz;
  }
  return fs.statSync(outWebp).size;
}

function extractKeyframes(videoPath, outDir, count = 6) {
  const ffmpeg = getFfmpegExe();
  fs.mkdirSync(outDir, { recursive: true });
  let dur = 15;
  try {
    execFileSync(ffmpeg, ['-i', videoPath], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) {
    const m = String(e.stderr || '').match(/Duration:\s*(\d+):(\d+):([\d.]+)/);
    if (m) dur = Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
  }
  console.log(`  video duration: ${dur.toFixed(2)}s`);
  for (let i = 0; i < count; i++) {
    const t = Math.max(0.2, Math.min(dur - 0.3, (dur * (i + 0.5)) / count));
    const out = path.join(outDir, `frame_${String(i + 1).padStart(2, '0')}.png`);
    execFileSync(ffmpeg, ['-y', '-ss', t.toFixed(2), '-i', videoPath, '-frames:v', '1', out], { stdio: 'pipe' });
  }
}

async function captureLocale(locale, idx, recordVideo) {
  const spec = LOCALE_CONTENT[locale];
  const port = 19310 + idx;
  const baseUrl = `http://127.0.0.1:${port}`;
  const dataDir = `/tmp/rokbot-android-shots-${locale}-${process.pid}`;
  const outDir = path.join(OUT_ROOT, locale);
  fs.rmSync(dataDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });

  console.log(`\n=== Android capture: ${locale} (port ${port}) ===`);
  const hostProc = spawn(process.execPath, [
    HOST_CLI,
    '--port', String(port),
    '--host', '127.0.0.1',
    '--data', dataDir,
    '--web-dist', WEB_DIST,
    '--admin-password', PW,
    '--demo',
  ], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, ROKBOT_UPDATES_URL: 'http://127.0.0.1:1' },
  });

  try {
    await waitForHttp(`${baseUrl}/web/`, 20000);
    const loginRes = await api(baseUrl, '/connect/login', null, { username: 'admin', password: PW, deviceName: `AndroidShot-${locale}` });
    const token = loginRes.json?.token;
    const userId = loginRes.json?.user?.id || 'admin';
    if (!token) throw new Error(`Login failed for ${locale}: ${loginRes.text}`);

    const botReplies = {};
    let novaId = null;
    let atlasId = null;
    for (const b of spec.bots) {
      const res = await api(baseUrl, '/api/createAgent', token, {
        name: b.name,
        description: b.description,
        avatarShape: b.avatarShape,
        avatarColor: b.avatarColor,
        pinned: b.pinned,
      });
      const agent = res.json?.agent || res.json;
      if (!agent?.id) continue;
      if (b.name === 'Nova') novaId = agent.id;
      if (b.name === 'Atlas') atlasId = agent.id;
      let reply = b.reply;
      if (b.name === 'Nova') {
        const cnvRes = await fetch(`${baseUrl}/local/canvases`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
          body: JSON.stringify({
            agentId: agent.id,
            title: spec.canvas.title,
            html: buildCanvasHtml(spec.canvas),
            visibility: 'private',
          }),
        });
        const cnvJson = await cnvRes.json();
        const canvasId = cnvJson?.canvas?.id;
        reply = reply.replace('{{CANVAS_LINK}}', canvasId ? `rokbot://app/v1/canvas/${canvasId}` : '');
      }
      botReplies[agent.id] = reply;
      await api(baseUrl, '/api/sendPrompt', token, {
        agentId: agent.id,
        clientNonce: `ashot-${locale}-${b.name}-${Date.now()}`,
        prompt: b.prompt,
      });
    }
    await sleep(2600);
    patchDbAndSeedUsage(dataDir, botReplies, userId, novaId || Object.keys(botReplies)[0]);

    adb(['reverse', `tcp:${port}`, `tcp:${port}`]);
    adbShell(`pm clear ${PKG}`);
    try { adbShell(`pm grant ${PKG} android.permission.POST_NOTIFICATIONS`); } catch {}
    adbShell(`cmd locale set-app-locales ${PKG} --locales ${locale}`);
    const actualLocale = adbShell(`cmd locale get-app-locales ${PKG}`);
    console.log(`  app locale set: ${actualLocale}`);

    const deepLink = `rokbot://connect?url=${encodeURIComponent(baseUrl)}&username=admin&password=${encodeURIComponent(PW)}&auto=1&theme=light`;
    adbShell(`am start -p ${PKG} -a android.intent.action.VIEW -d "${deepLink}"`);
    await sleep(5200);

    const homeXml = await dismissOnboardingIfNeeded();
    console.log(`  HomeScreen ready (${locale}), hasNova=${homeXml.includes('Nova')}, hasAtlas=${homeXml.includes('Atlas')}`);
    if (!homeXml.includes('Nova')) {
      console.warn(`  WARN: Nova not seen in HomeScreen XML for ${locale}. Waiting extra 3s...`);
      await sleep(3000);
    }
    await sleep(1200);

    // Capture mobile-workspace.webp (Home Bot Roster)
    const wsPng = capturePng(path.join(DEFAULT_SCRATCH, `${locale}-workspace.png`));
    pngBufferToWebp(wsPng, path.join(outDir, 'mobile-workspace.webp'), 780, 88);
    console.log(`  saved ${locale}/mobile-workspace.webp`);

    // Open Nova chat & capture mobile-chat.webp (explicit package avoids "Open with" chooser)
    if (novaId) {
      adbShell(`am start -p ${PKG} -a android.intent.action.VIEW -d "rokbot-local://agent/${encodeURIComponent(novaId)}"`);
    } else {
      const novaBtn = findNodeCenter(homeXml, (n) => n.text.includes('Nova'));
      if (novaBtn) adbShell(`input tap ${novaBtn.cx} ${novaBtn.cy}`);
    }
    await sleep(3200);

    let chatXml = dumpUiXml();
    // Dismiss any soft keyboard if open
    if (chatXml.includes('com.google.android.inputmethod')) {
      adbShell('input keyevent KEYCODE_BACK');
      await sleep(600);
      chatXml = dumpUiXml();
    }
    // Gently scroll down so both the Q4 table and Interactive Canvas preview card are framed cleanly
    adbShell('input swipe 540 1650 540 1000 380');
    await sleep(1400);
    chatXml = dumpUiXml();

    const chatPng = capturePng(path.join(DEFAULT_SCRATCH, `${locale}-chat.png`));
    pngBufferToWebp(chatPng, path.join(outDir, 'mobile-chat.webp'), 780, 88);
    console.log(`  saved ${locale}/mobile-chat.webp`);

    if (recordVideo && novaId && atlasId) {
      console.log('  recording real native Android walkthrough video...');
      // Pre-locate Bot Detail header tap target on Nova chat
      const headerTarget = findNodeCenter(chatXml, (n) => n.text === 'Nova' && n.bounds && n.bounds.cy < 320)
        || { cx: 480, cy: 175 };
      console.log(`  Nova header tap target: (${headerTarget.cx}, ${headerTarget.cy})`);

      // Return to Home first & locate Nova row
      adbShell(`am start -p ${PKG} -a android.intent.action.VIEW -d "rokbot://connect?tab=home"`);
      await sleep(1600);
      const homeRecXml = dumpUiXml();
      const novaRow = findNodeCenter(homeRecXml, (n) => n.text === 'Nova' && n.bounds && n.bounds.cy > 260)
        || { cx: 460, cy: 999 };
      console.log(`  Nova home row tap target: (${novaRow.cx}, ${novaRow.cy})`);

      const remoteMp4 = '/sdcard/rokbot-demo-mobile.mp4';
      const localMp4 = path.join(DEFAULT_SCRATCH, 'rokbot-demo-mobile.mp4');
      try { adbShell(`rm -f ${remoteMp4}`); } catch {}

      const recProc = spawn(ADB, ['shell', 'screenrecord', '--bit-rate', '8000000', '--time-limit', '24', remoteMp4], {
        stdio: 'ignore',
      });
      await sleep(400);

      // Act 1: Hold on Home Bot Roster
      await sleep(1800);
      // Act 2: Real tap on Nova -> slide into Chat
      adbShell(`input tap ${novaRow.cx} ${novaRow.cy}`);
      await sleep(2200);
      // Act 3: Smooth scroll to highlight Canvas card
      adbShell('input swipe 540 1650 540 1000 420');
      await sleep(1800);
      // Act 4: Tap Nova header -> native Bot Detail
      adbShell(`input tap ${headerTarget.cx} ${headerTarget.cy}`);
      await sleep(2100);
      // Act 5: Open native Usage Analytics & gently scroll to show trend/breakdown
      adbShell(`am start -p ${PKG} -a android.intent.action.VIEW -d "rokbot-local://settings/usage"`);
      await sleep(2000);
      adbShell('input swipe 540 1750 540 900 460');
      await sleep(1700);
      // Act 6: Open Atlas chat (bash code block + checklist)
      adbShell('input keyevent KEYCODE_BACK');
      await sleep(500);
      adbShell(`am start -p ${PKG} -a android.intent.action.VIEW -d "rokbot-local://agent/${encodeURIComponent(atlasId)}"`);
      await sleep(2200);
      adbShell('input swipe 540 1650 540 1150 380');
      await sleep(1400);
      // Act 7: Back to Home for smooth loop
      adbShell(`am start -p ${PKG} -a android.intent.action.VIEW -d "rokbot://connect?tab=home"`);
      await sleep(1300);

      // Stop screenrecord cleanly so MP4 moov atom is flushed
      try { adbShell('pkill -2 screenrecord'); } catch {}
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 3500);
        recProc.once('exit', () => { clearTimeout(timer); resolve(); });
      });
      await sleep(800);
      recProc.kill('SIGTERM');

      fs.mkdirSync(DEFAULT_SCRATCH, { recursive: true });
      adb(['pull', remoteMp4, localMp4]);
      const mp4Stat = fs.statSync(localMp4);
      console.log(`  pulled ${localMp4} (${(mp4Stat.size / 1024 / 1024).toFixed(2)} MB)`);
      transcodeToDemoWebp(localMp4, DEMO_MOBILE_WEBP);
      extractKeyframes(localMp4, path.join(DEFAULT_SCRATCH, 'keyframes'), 8);
    }
  } finally {
    try { adb(['reverse', '--remove', `tcp:${port}`]); } catch {}
    hostProc.kill('SIGTERM');
    await sleep(400);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

function regenerateDerived() {
  console.log('\n=== Regenerating banners, site/og.png, posters, and syncing site/img/ ===');
  for (const [locale, spec] of Object.entries(LOCALE_CONTENT)) {
    const dir = path.join(OUT_ROOT, locale);
    const desk = path.join(dir, 'desktop-chat.webp');
    const mob = path.join(dir, 'mobile-chat.webp');
    if (!fs.existsSync(desk) || !fs.existsSync(mob)) continue;
    renderHtmlToPng(buildBannerHtml('light', locale, spec.banner, desk, mob), path.join(dir, 'banner-light.png'), 1600, 480);
    renderHtmlToPng(buildBannerHtml('dark', locale, spec.banner, desk, mob), path.join(dir, 'banner-dark.png'), 1600, 480);
    console.log(`  re-rendered ${locale}/banner-{light,dark}.png`);
  }
  if (fs.existsSync(path.join(OUT_ROOT, 'en/banner-light.png'))) {
    fs.copyFileSync(path.join(OUT_ROOT, 'en/banner-light.png'), path.join(REPO, 'docs/assets/banner-light.png'));
    fs.copyFileSync(path.join(OUT_ROOT, 'en/banner-dark.png'), path.join(REPO, 'docs/assets/banner-dark.png'));
    renderOgImage();
    renderSocialPreview();
  }
  for (const [srcLocale, siteSub] of [['zh-CN', 'zh'], ['en', 'en']]) {
    for (const name of ['mobile-chat.webp', 'mobile-workspace.webp']) {
      const s = path.join(OUT_ROOT, srcLocale, name);
      const d = path.join(REPO, 'site/img', siteSub, name);
      if (fs.existsSync(s)) fs.copyFileSync(s, d);
    }
    console.log(`  synced ${srcLocale} mobile webps -> site/img/${siteSub}/`);
  }
  renderPoster('zh');
  renderPoster('en');
}

async function main() {
  fs.mkdirSync(DEFAULT_SCRATCH, { recursive: true });
  const args = process.argv.slice(2);
  const onlyDerived = args.includes('--only-derived');
  const noVideo = args.includes('--no-video');
  const onlyVideo = args.includes('--only-video');
  const locales = args.filter((a) => !a.startsWith('--'));
  const targetLocales = onlyVideo ? ['en'] : (locales.length > 0 ? locales : ['en', 'zh-CN', 'zh-TW', 'ja', 'ko']);

  if (!onlyDerived) {
    if (!fs.existsSync(HOST_CLI)) throw new Error(`Missing ${HOST_CLI}`);
    if (!fs.existsSync(path.join(WEB_DIST, 'index.html'))) throw new Error(`Missing ${WEB_DIST}/index.html`);
    for (let i = 0; i < targetLocales.length; i++) {
      const loc = targetLocales[i];
      if (!LOCALE_CONTENT[loc]) throw new Error(`Unsupported locale: ${loc}`);
      const shouldRecord = !noVideo && loc === 'en';
      await captureLocale(loc, i, shouldRecord);
    }
  }
  if (!onlyVideo) {
    regenerateDerived();
  }
  console.log('\nAndroid media capture completed.');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
